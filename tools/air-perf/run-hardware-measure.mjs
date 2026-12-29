#!/usr/bin/env node
/**
 * M65: CLI driver for the hardware-GPU clean-window ABBA measurement runner.
 *
 * By default this CLI is PLAN-ONLY: it validates arms/pairs/seed bounds
 * (fail-closed; --pairs must lie in [ABBA_MIN_PAIRS=15, ABBA_PAIRS_CAP=1000]
 * in both plan-only and --execute mode), builds and prints the deterministic
 * ABBA schedule (`buildAbbaPairedSchedule`) and writes a plan result JSON; it
 * launches no browser and executes no arm. Execution requires the explicit
 * `--execute` flag AND one sample-options JSON file per arm (`--arm-a-options
 * <file.json>` / `--arm-b-options <file.json>`); `--execute` without either
 * file refuses (exit 2). Raw clean-window metadata is supplied with
 * `--window-meta <file.json>` (optional with --execute; refused without it).
 *
 * windowValid propagation: the `--window-meta` JSON is the raw metadata of
 * the enclosing hardware-GPU clean window (top-level gate fields consumed by
 * the shared air-perf window protocol: chromeLockHeld, measurementCompleted,
 * preCpuMs, postCpuMs, competingSlotsBefore, competingSlotsAfter, gpuRenderer,
 * bootErrors, pageErrors, optional prePageCpuMs/postPageCpuMs; any extra
 * fields are preserved verbatim in the report's `windowMeta`). A
 * cpuDriftTolerance field inside the metadata JSON is ignored -- the window
 * protocol default 0.15 applies and the CLI exposes no tolerance override, so
 * the evidence file alone cannot relax the CPU-drift gate. Without metadata
 * (or with incomplete/software-GPU metadata) the report is reference-only:
 * `windowValid:false` with explicit reasons, numbers retained.
 * `--require-valid-window` additionally fails (exit 1) unless the report is
 * `windowValid:true`.
 *
 * Per-run sample reports land under `<out-dir>/runs/run-<NNNN>-<arm>/report.json`
 * and the structured report JSON (schema `air-hardware-measure/1`) is written
 * to `--out <file.json>` (default:
 * `<audit>/out/air-perf/hardware-measure/<timestamp>.json`). Output paths
 * under any `reports/` segment are refused (case-insensitive). No browser is
 * launched in unit tests: execution goes through the injected `runSampleFn`
 * mock seam of the M47 sample-runner executor adapter.
 *
 * Exit codes:
 *   0 = plan printed, or executed with a valid result (and windowValid when
 *       --require-valid-window is set)
 *   1 = executed result invalid / fatal execution error / not windowValid
 *       with --require-valid-window
 *   2 = argument or configuration refusal (unknown flag, missing value, bad
 *       number, invalid arms/bounds, --execute without both arm files, bad
 *       JSON input file, refused --out path, ...)
 *
 * Usage:
 *   node tools/air-perf/run-hardware-measure.mjs [--pairs <n>] [--seed <n>]
 *     [--abba-a <label>] [--abba-b <label>] [--out <file.json>]
 *     [--require-valid-window]
 *   node tools/air-perf/run-hardware-measure.mjs --execute
 *     --arm-a-options <a.json> --arm-b-options <b.json>
 *     [--window-meta <window.json>] [--out <file.json>]
 *     [--pairs <n>] [--seed <n>] [--require-valid-window]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ABBA_DEFAULT_ARMS,
  ABBA_DEFAULT_SEED,
  ABBA_MIN_PAIRS,
  buildAbbaPairedSchedule,
} from './abba-runner.mjs';
import { ABBA_PAIRS_CAP } from './pure-stats.mjs';
import {
  createArmDispatchExecuteRun,
  createSampleRunnerExecuteRun,
} from './abba-sample-executor.mjs';
import {
  HARDWARE_MEASURE_REPORT_SCHEMA,
  HARDWARE_MEASURE_FORMAL_GATE_NOTE,
  runHardwareMeasurement,
} from './hardware-measure-runner.mjs';

export const HARDWARE_MEASURE_CLI_EXIT = Object.freeze({
  OK: 0,
  INVALID_RESULT: 1,
  INVALID_ARGUMENTS: 2,
});

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_AUDIT_DIR = path.resolve(HERE, '..', '..');
export const HARDWARE_MEASURE_DEFAULT_OUT_DIR = path.join(DEFAULT_AUDIT_DIR, 'out', 'air-perf', 'hardware-measure');

export class HardwareMeasureCliArgumentError extends Error {
  constructor(message) {
    super(message);
    this.name = 'HardwareMeasureCliArgumentError';
    this.exitCode = 2;
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function requireValue(argv, index, flag) {
  const next = argv[index + 1];
  if (next === undefined || typeof next !== 'string' || next.length === 0 || next.startsWith('--')) {
    throw new HardwareMeasureCliArgumentError(`Option ${flag} requires a non-empty value`);
  }
  return next;
}

function parseUnsignedInt(raw, flag, { min, max }) {
  if (typeof raw !== 'string' || !/^-?\d+$/.test(raw)) {
    throw new HardwareMeasureCliArgumentError(`Option ${flag} expects an integer, got ${JSON.stringify(raw)}`);
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new HardwareMeasureCliArgumentError(`Option ${flag} out of range [${min}, ${max}]: ${raw}`);
  }
  return n;
}

export function isReportsPath(targetPath) {
  if (typeof targetPath !== 'string' || targetPath.length === 0) return false;
  return path.resolve(targetPath).split(/[\\/]+/).some((segment) => segment.toLowerCase() === 'reports');
}

export function resolveHardwareMeasureOutPath(outArg, nowMs = Date.now(), auditDir = DEFAULT_AUDIT_DIR) {
  if (!outArg) {
    const candidate = path.join(
      auditDir,
      'out',
      'air-perf',
      'hardware-measure',
      `${new Date(nowMs).toISOString().replace(/[:.]/g, '-')}.json`,
    );
    if (isReportsPath(candidate)) throw new HardwareMeasureCliArgumentError(`Refusing to write under reports/: ${candidate}`);
    return candidate;
  }
  const abs = path.resolve(String(outArg));
  if (isReportsPath(abs)) {
    throw new HardwareMeasureCliArgumentError(`Refusing to write hardware measurement result under a reports/ directory (case-insensitive): ${abs}`);
  }
  if (/\.json$/i.test(abs)) return abs;
  return path.join(abs, 'hardware-measure-result.json');
}

export function parseHardwareMeasureArgs(argv) {
  if (!Array.isArray(argv)) throw new HardwareMeasureCliArgumentError('argv must be an array');
  const args = {
    execute: false,
    pairs: ABBA_MIN_PAIRS,
    seed: ABBA_DEFAULT_SEED,
    abbaA: ABBA_DEFAULT_ARMS[0],
    abbaB: ABBA_DEFAULT_ARMS[1],
    armAOptionsPath: null,
    armBOptionsPath: null,
    windowMetaPath: null,
    out: null,
    requireValidWindow: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    switch (a) {
      case '--execute': args.execute = true; break;
      case '--pairs': args.pairs = parseUnsignedInt(requireValue(argv, i, a), a, { min: ABBA_MIN_PAIRS, max: ABBA_PAIRS_CAP }); i += 1; break;
      case '--seed': args.seed = parseUnsignedInt(requireValue(argv, i, a), a, { min: 0, max: 0xffffffff }); i += 1; break;
      case '--abba-a': args.abbaA = requireValue(argv, i, a); i += 1; break;
      case '--abba-b': args.abbaB = requireValue(argv, i, a); i += 1; break;
      case '--arm-a-options': args.armAOptionsPath = requireValue(argv, i, a); i += 1; break;
      case '--arm-b-options': args.armBOptionsPath = requireValue(argv, i, a); i += 1; break;
      case '--window-meta': args.windowMetaPath = requireValue(argv, i, a); i += 1; break;
      case '--out': args.out = requireValue(argv, i, a); i += 1; break;
      case '--require-valid-window': args.requireValidWindow = true; break;
      case '--help':
      case '-h':
        args.help = true;
        break;
      default:
        throw new HardwareMeasureCliArgumentError(`Unknown argument: ${String(a)}`);
    }
  }

  if (args.help) return args;
  if (args.abbaA === args.abbaB) {
    throw new HardwareMeasureCliArgumentError('--abba-a and --abba-b must be distinct arm labels');
  }
  if (!args.execute && (args.armAOptionsPath || args.armBOptionsPath || args.windowMetaPath)) {
    throw new HardwareMeasureCliArgumentError('--arm-a-options/--arm-b-options/--window-meta require --execute (the default mode is plan-only and executes no arm)');
  }
  if (args.execute && (!args.armAOptionsPath || !args.armBOptionsPath)) {
    throw new HardwareMeasureCliArgumentError('--execute requires both --arm-a-options <file.json> and --arm-b-options <file.json> (one sample-options JSON per arm)');
  }
  if (args.out && isReportsPath(args.out)) {
    throw new HardwareMeasureCliArgumentError(`Refusing to write --out under a reports/ directory (case-insensitive): ${path.resolve(args.out)}`);
  }
  return args;
}

export function formatHardwareMeasureUsage() {
  return [
    'Usage:',
    `  node tools/air-perf/run-hardware-measure.mjs [--pairs <${ABBA_MIN_PAIRS}..${ABBA_PAIRS_CAP}>] [--seed ${ABBA_DEFAULT_SEED}] [--abba-a orig] [--abba-b air] (plan-only: prints the ABBA schedule, executes nothing)`,
    '  node tools/air-perf/run-hardware-measure.mjs --execute --arm-a-options <a.json> --arm-b-options <b.json> [--window-meta <window.json>] [--out <file.json>] [--pairs <n>] [--seed <n>] [--require-valid-window]',
    '',
    '  --execute              Run both arms through the sample runner (default: plan-only, no browser launched)',
    '  --arm-a-options <f>    Sample-options JSON for the A arm (--execute only)',
    '  --arm-b-options <f>    Sample-options JSON for the B arm (--execute only)',
    '  --window-meta <f>      Raw clean-window metadata JSON evaluated via the air-perf window protocol (--execute only; without it the report is reference-only windowValid=false)',
    '  --out <file.json>      Result JSON path (default: out/air-perf/hardware-measure/<timestamp>.json; reports/ refused). Per-run sample reports land under <out-dir>/runs/',
    '  --require-valid-window Exit 1 unless the report is windowValid:true',
    '',
    'Exit codes: 0=planned/executed-valid, 1=executed-invalid (or not windowValid with --require-valid-window), 2=argument/configuration refusal.',
  ].join('\n');
}

function readJsonObjectFile(filePath, readFileSync, flagLabel) {
  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new HardwareMeasureCliArgumentError(`cannot read ${flagLabel} file ${filePath}: ${err && err.message ? err.message : String(err)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(String(text));
  } catch (err) {
    throw new HardwareMeasureCliArgumentError(`invalid JSON in ${flagLabel} file ${filePath}: ${err && err.message ? err.message : String(err)}`);
  }
  if (!isPlainObject(parsed)) {
    throw new HardwareMeasureCliArgumentError(`${flagLabel} file ${filePath} must contain a plain JSON object`);
  }
  return parsed;
}

function buildPlanResult(args, outPath, nowMs) {
  const schedule = buildAbbaPairedSchedule({
    arms: [args.abbaA, args.abbaB],
    pairs: args.pairs,
    seed: args.seed,
  });
  if (!schedule.valid) {
    throw new HardwareMeasureCliArgumentError(`invalid ABBA plan: ${schedule.reasons.join('; ')}`);
  }
  const runsOutDir = path.join(path.dirname(outPath), 'runs');
  const generatedAt = typeof nowMs === 'number' && Number.isFinite(nowMs) ? new Date(nowMs).toISOString() : null;
  return {
    schema: HARDWARE_MEASURE_REPORT_SCHEMA,
    tool: 'air-hardware-measure',
    mode: 'plan-only',
    executed: false,
    valid: true,
    windowValid: false,
    cleanWindowClaimed: false,
    formalGate: false,
    formalGateNote: HARDWARE_MEASURE_FORMAL_GATE_NOTE,
    generatedAt,
    arms: schedule.arms.slice(),
    pairs: schedule.pairs,
    seed: schedule.seed,
    plannedCount: schedule.runs.length,
    executedCount: 0,
    measuredPhaseSamples: null,
    runsOutDir,
    schedule,
    cleanWindow: null,
    windowMeta: null,
    windowMetaProblems: [],
    gpu: { renderer: null, isHardwareGpu: null, requireHardwareGpu: true },
    comparison: null,
    executedRuns: [],
    unmeasuredPhases: [],
    reasons: [
      'plan-only: no arm was executed and no browser was launched; pass --execute with --arm-a-options/--arm-b-options (and --window-meta for a clean-window claim) to run both arms',
      'reference-only: caller windowValid is not true (clean-window claim not made)',
    ],
  };
}

async function executeMeasurement(args, outPath, deps) {
  const readFileSync = typeof deps.readFileSync === 'function' ? deps.readFileSync : fs.readFileSync;
  const armAOptions = readJsonObjectFile(args.armAOptionsPath, readFileSync, '--arm-a-options');
  const armBOptions = readJsonObjectFile(args.armBOptionsPath, readFileSync, '--arm-b-options');
  const windowMeta = args.windowMetaPath
    ? readJsonObjectFile(args.windowMetaPath, readFileSync, '--window-meta')
    : null;
  const runsOutDir = path.join(path.dirname(outPath), 'runs');

  // Executor construction fails fast (ABBA_SAMPLE_EXECUTOR_CONFIG_INVALID) on
  // refused option keys such as reportPath/outDir inside the arm JSON files;
  // main() maps that to exit 2 before any run executes.
  const executorA = createSampleRunnerExecuteRun(
    { outDir: runsOutDir, baseOptions: armAOptions },
    { runSampleFn: deps.runSampleFn, importModuleFn: deps.importModuleFn, moduleUrl: deps.moduleUrl },
  );
  const executorB = createSampleRunnerExecuteRun(
    { outDir: runsOutDir, baseOptions: armBOptions },
    { runSampleFn: deps.runSampleFn, importModuleFn: deps.importModuleFn, moduleUrl: deps.moduleUrl },
  );
  const dispatch = createArmDispatchExecuteRun({
    [args.abbaA]: executorA.executeRun,
    [args.abbaB]: executorB.executeRun,
  });
  const runnerDeps = { executeRun: dispatch.executeRun };
  if (typeof deps.sleep === 'function') runnerDeps.sleep = deps.sleep;
  if (typeof deps.nowImpl === 'function') runnerDeps.now = deps.nowImpl;
  const runMeasurement = typeof deps.runMeasurement === 'function' ? deps.runMeasurement : runHardwareMeasurement;
  const result = await runMeasurement(
    { arms: [args.abbaA, args.abbaB], pairs: args.pairs, seed: args.seed, windowMeta },
    runnerDeps,
  );
  return {
    ...result,
    executed: true,
    runsOutDir,
    evidence: {
      armA: executorA.records.slice(),
      armB: executorB.records.slice(),
      dispatched: dispatch.records.slice(),
    },
  };
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const stdout = typeof deps.stdout === 'function' ? deps.stdout : (deps.stdout === undefined ? (line) => process.stdout.write(String(line) + '\n') : null);
  const stderr = typeof deps.stderr === 'function' ? deps.stderr : (deps.stderr === undefined ? (line) => process.stderr.write(String(line) + '\n') : null);
  if (stdout === null || stderr === null) {
    process.stderr.write('[air-hardware-measure] argument error: deps.stdout/deps.stderr must be functions when provided\n');
    return HARDWARE_MEASURE_CLI_EXIT.INVALID_ARGUMENTS;
  }
  const nowImpl = typeof deps.nowImpl === 'function' ? deps.nowImpl : () => Date.now();
  if (deps.runSampleFn !== undefined && typeof deps.runSampleFn !== 'function') {
    stderr('[air-hardware-measure] argument error: deps.runSampleFn must be a function when provided');
    return HARDWARE_MEASURE_CLI_EXIT.INVALID_ARGUMENTS;
  }
  if (deps.importModuleFn !== undefined && typeof deps.importModuleFn !== 'function') {
    stderr('[air-hardware-measure] argument error: deps.importModuleFn must be a function when provided');
    return HARDWARE_MEASURE_CLI_EXIT.INVALID_ARGUMENTS;
  }
  if (deps.runMeasurement !== undefined && typeof deps.runMeasurement !== 'function') {
    stderr('[air-hardware-measure] argument error: deps.runMeasurement must be a function when provided');
    return HARDWARE_MEASURE_CLI_EXIT.INVALID_ARGUMENTS;
  }

  let args;
  let outPath;
  try {
    args = parseHardwareMeasureArgs(argv);
    if (args.help) {
      stdout(formatHardwareMeasureUsage());
      return HARDWARE_MEASURE_CLI_EXIT.OK;
    }
    outPath = resolveHardwareMeasureOutPath(args.out, nowImpl(), deps.auditDir || DEFAULT_AUDIT_DIR);
  } catch (err) {
    stderr(`[air-hardware-measure] argument error: ${err && err.message ? err.message : String(err)}`);
    return HARDWARE_MEASURE_CLI_EXIT.INVALID_ARGUMENTS;
  }

  let measureResult;
  try {
    if (args.execute) {
      measureResult = await executeMeasurement(args, outPath, deps);
    } else {
      measureResult = buildPlanResult(args, outPath, nowImpl());
    }
  } catch (err) {
    if (err && (err instanceof HardwareMeasureCliArgumentError || err.code === 'ABBA_SAMPLE_EXECUTOR_CONFIG_INVALID')) {
      stderr(`[air-hardware-measure] argument error: ${err && err.message ? err.message : String(err)}`);
      return HARDWARE_MEASURE_CLI_EXIT.INVALID_ARGUMENTS;
    }
    stderr(`[air-hardware-measure] execution error: ${err && err.message ? err.message : String(err)}`);
    return HARDWARE_MEASURE_CLI_EXIT.INVALID_RESULT;
  }

  const writeFileSync = typeof deps.writeFileSync === 'function' ? deps.writeFileSync : fs.writeFileSync;
  const mkdirSync = typeof deps.mkdirSync === 'function' ? deps.mkdirSync : fs.mkdirSync;
  try {
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(measureResult, null, 2) + '\n', 'utf8');
  } catch (err) {
    stderr(`[air-hardware-measure] failed to write result JSON: ${err && err.message ? err.message : String(err)}`);
    return HARDWARE_MEASURE_CLI_EXIT.INVALID_RESULT;
  }

  if (args.execute) {
    stdout(`[air-hardware-measure] result: ${outPath}`);
    stdout(`[air-hardware-measure] valid=${measureResult.valid} windowValid=${measureResult.windowValid} executed=${measureResult.executedCount}/${measureResult.plannedCount} measuredPhaseSamples=${measureResult.measuredPhaseSamples} runsOutDir=${measureResult.runsOutDir}`);
    stdout(`[air-hardware-measure] gpu.renderer=${measureResult.gpu ? measureResult.gpu.renderer : null} gpu.isHardwareGpu=${measureResult.gpu ? measureResult.gpu.isHardwareGpu : null} gpu.requireHardwareGpu=${measureResult.gpu ? measureResult.gpu.requireHardwareGpu : null}`);
    for (const reason of measureResult.reasons || []) stdout(`[air-hardware-measure] reason: ${reason}`);
  } else {
    stdout(`[air-hardware-measure] plan-only result: ${outPath}`);
    stdout(`[air-hardware-measure] planned=${measureResult.plannedCount} pairs=${measureResult.pairs} arms=${JSON.stringify(measureResult.arms)} runsOutDir=${measureResult.runsOutDir}`);
    stdout('[air-hardware-measure] no arm executed and no browser launched (pass --execute with --arm-a-options/--arm-b-options to run)');
  }

  if (args.execute && measureResult.valid !== true) {
    return HARDWARE_MEASURE_CLI_EXIT.INVALID_RESULT;
  }
  if (args.requireValidWindow && measureResult.windowValid !== true) {
    return HARDWARE_MEASURE_CLI_EXIT.INVALID_RESULT;
  }
  return HARDWARE_MEASURE_CLI_EXIT.OK;
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invokedPath && import.meta.url === invokedPath) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    process.stderr.write(`[air-hardware-measure] fatal: ${err && err.message ? err.message : String(err)}\n`);
    process.exitCode = 2;
  });
}
