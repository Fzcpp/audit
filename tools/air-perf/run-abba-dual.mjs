#!/usr/bin/env node
/**
 * M47: CLI driver for the M30 ABBA paired runner over real sample-runner arms.
 *
 * This is the CLI dual-arm driver the M30 runner never had. By default it is
 * PLAN-ONLY: it builds and prints the deterministic ABBA schedule
 * (`buildAbbaPairedSchedule`) and the per-run output layout, launches no
 * browser and executes no arm. Execution requires the explicit `--execute`
 * flag AND one sample-options JSON file per arm (`--arm-a-options
 * <file.json>` / `--arm-b-options <file.json>`); `--execute` without either
 * file refuses (exit 2). Per-run sample reports land under
 * `<out>/runs/run-<NNNN>-<arm>/report.json` and the reduced comparison under
 * `--out <file.json>` (defaults: `<audit>/out/air-perf/abba-dual/<timestamp>.json`).
 *
 * `windowValid` is never derived from a sample report (the sample runner is
 * a non-perf-window harness and its reports always carry
 * `windowValid:false`). `--window-valid` is an explicit caller claim that the
 * enclosing measurement ran inside a valid clean window; without it the
 * comparison is reference-only (numbers kept, claim not made) exactly like
 * the programmatic runner. `--require-valid-window` additionally fails
 * (exit 1) unless the reduced result is `windowValid:true`.
 *
 * Arm sample options JSON: a plain object of `runSample` options
 * (`gameId`, `gameDir`, `timeoutMs`, `width`, ...). Output-path keys
 * (`reportPath`, `screenshotPath`, `outDir`, `positional`) are refused --
 * per-run paths are derived by the executor.
 *
 * Exit codes:
 *   0 = plan printed, or executed with a valid result (and windowValid when
 *       --require-valid-window is set)
 *   1 = executed result invalid / not windowValid with --require-valid-window
 *   2 = argument or configuration refusal (unknown flag, missing value, bad
 *       number, --execute without both arm files, refused --out path, ...)
 *
 * Usage:
 *   node tools/air-perf/run-abba-dual.mjs [--pairs <n>] [--seed <n>]
 *     [--abba-a <label>] [--abba-b <label>] [--out <file.json>]
 *     [--window-valid] [--require-valid-window]
 *   node tools/air-perf/run-abba-dual.mjs --execute
 *     --arm-a-options <a.json> --arm-b-options <b.json> [--out <file.json>]
 *     [--pairs <n>] [--seed <n>] [--window-valid] [--require-valid-window]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ABBA_DEFAULT_ARMS,
  ABBA_DEFAULT_SEED,
  ABBA_MIN_PAIRS,
  buildAbbaPairedSchedule,
  runAbbaPairedRunner,
} from './abba-runner.mjs';
import {
  createArmDispatchExecuteRun,
  createSampleRunnerExecuteRun,
  ABBA_SAMPLE_EXECUTOR_DEP_KEYS,
} from './abba-sample-executor.mjs';

export const ABBA_DUAL_CLI_EXIT = Object.freeze({
  OK: 0,
  INVALID_RESULT: 1,
  INVALID_ARGUMENTS: 2,
});

export const ABBA_DUAL_RESULT_SCHEMA = 'air-abba-dual/1';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_AUDIT_DIR = path.resolve(HERE, '..', '..');
export const ABBA_DUAL_DEFAULT_OUT_DIR = path.join(DEFAULT_AUDIT_DIR, 'out', 'air-perf', 'abba-dual');

export class AbbaDualCliArgumentError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AbbaDualCliArgumentError';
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
    throw new AbbaDualCliArgumentError(`Option ${flag} requires a non-empty value`);
  }
  return next;
}

function parseUnsignedInt(raw, flag, { min, max }) {
  if (typeof raw !== 'string' || !/^-?\d+$/.test(raw)) {
    throw new AbbaDualCliArgumentError(`Option ${flag} expects an integer, got ${JSON.stringify(raw)}`);
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new AbbaDualCliArgumentError(`Option ${flag} out of range [${min}, ${max}]: ${raw}`);
  }
  return n;
}

export function isReportsPath(targetPath) {
  if (typeof targetPath !== 'string' || targetPath.length === 0) return false;
  return path.resolve(targetPath).split(/[\\/]+/).some((segment) => segment.toLowerCase() === 'reports');
}

export function resolveAbbaDualOutPath(outArg, nowMs = Date.now(), auditDir = DEFAULT_AUDIT_DIR) {
  if (!outArg) {
    const candidate = path.join(auditDir, 'out', 'air-perf', 'abba-dual', `${new Date(nowMs).toISOString().replace(/[:.]/g, '-')}.json`);
    if (isReportsPath(candidate)) throw new AbbaDualCliArgumentError(`Refusing to write under reports/: ${candidate}`);
    return candidate;
  }
  const abs = path.resolve(String(outArg));
  if (isReportsPath(abs)) {
    throw new AbbaDualCliArgumentError(`Refusing to write ABBA dual result under a reports/ directory (case-insensitive): ${abs}`);
  }
  if (/\.json$/i.test(abs)) return abs;
  return path.join(abs, 'abba-dual-result.json');
}

export function parseAbbaDualArgs(argv) {
  if (!Array.isArray(argv)) throw new AbbaDualCliArgumentError('argv must be an array');
  const args = {
    execute: false,
    pairs: ABBA_MIN_PAIRS,
    seed: ABBA_DEFAULT_SEED,
    abbaA: ABBA_DEFAULT_ARMS[0],
    abbaB: ABBA_DEFAULT_ARMS[1],
    armAOptionsPath: null,
    armBOptionsPath: null,
    out: null,
    windowValid: false,
    requireValidWindow: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    switch (a) {
      case '--execute': args.execute = true; break;
      case '--pairs': args.pairs = parseUnsignedInt(requireValue(argv, i, a), a, { min: 1, max: 1000000 }); i += 1; break;
      case '--seed': args.seed = parseUnsignedInt(requireValue(argv, i, a), a, { min: 0, max: 0xffffffff }); i += 1; break;
      case '--abba-a': args.abbaA = requireValue(argv, i, a); i += 1; break;
      case '--abba-b': args.abbaB = requireValue(argv, i, a); i += 1; break;
      case '--arm-a-options': args.armAOptionsPath = requireValue(argv, i, a); i += 1; break;
      case '--arm-b-options': args.armBOptionsPath = requireValue(argv, i, a); i += 1; break;
      case '--out': args.out = requireValue(argv, i, a); i += 1; break;
      case '--window-valid': args.windowValid = true; break;
      case '--require-valid-window': args.requireValidWindow = true; break;
      case '--help':
      case '-h':
        args.help = true;
        break;
      default:
        throw new AbbaDualCliArgumentError(`Unknown argument: ${String(a)}`);
    }
  }

  if (args.help) return args;
  if (args.abbaA === args.abbaB) {
    throw new AbbaDualCliArgumentError('--abba-a and --abba-b must be distinct arm labels');
  }
  if (!args.execute && (args.armAOptionsPath || args.armBOptionsPath)) {
    throw new AbbaDualCliArgumentError('--arm-a-options/--arm-b-options require --execute (the default mode is plan-only and executes no arm)');
  }
  if (args.execute && (!args.armAOptionsPath || !args.armBOptionsPath)) {
    throw new AbbaDualCliArgumentError('--execute requires both --arm-a-options <file.json> and --arm-b-options <file.json> (one sample-options JSON per arm)');
  }
  if (args.out && isReportsPath(args.out)) {
    throw new AbbaDualCliArgumentError(`Refusing to write --out under a reports/ directory (case-insensitive): ${path.resolve(args.out)}`);
  }
  return args;
}

export function formatAbbaDualUsage() {
  return [
    'Usage:',
    `  node tools/air-perf/run-abba-dual.mjs [--pairs ${ABBA_MIN_PAIRS}] [--seed ${ABBA_DEFAULT_SEED}] [--abba-a orig] [--abba-b air] (plan-only: prints the ABBA schedule, executes nothing)`,
    '  node tools/air-perf/run-abba-dual.mjs --execute --arm-a-options <a.json> --arm-b-options <b.json> [--out <file.json>] [--window-valid] [--require-valid-window]',
    '',
    '  --execute              Run both arms through the sample runner (default: plan-only, no browser launched)',
    '  --arm-a-options <f>    Sample-options JSON for the A arm (--execute only)',
    '  --arm-b-options <f>    Sample-options JSON for the B arm (--execute only)',
    '  --out <file.json>      Result JSON path (default: out/air-perf/abba-dual/<timestamp>.json; reports/ refused). Per-run sample reports land under <out-dir>/runs/',
    '  --window-valid         Explicit clean-window claim for the enclosing measurement (never derived from a sample report)',
    '  --require-valid-window Exit 1 unless the reduced result is windowValid:true',
    '',
    'Exit codes: 0=planned/executed-valid, 1=executed-invalid (or not windowValid with --require-valid-window), 2=argument/configuration refusal.',
  ].join('\n');
}

function readArmOptionsFile(filePath, readFileSync, flagLabel) {
  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new AbbaDualCliArgumentError(`cannot read ${flagLabel} file ${filePath}: ${err && err.message ? err.message : String(err)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(String(text));
  } catch (err) {
    throw new AbbaDualCliArgumentError(`invalid JSON in ${flagLabel} file ${filePath}: ${err && err.message ? err.message : String(err)}`);
  }
  if (!isPlainObject(parsed)) {
    throw new AbbaDualCliArgumentError(`${flagLabel} file ${filePath} must contain a plain JSON object of sample options`);
  }
  return parsed;
}

function buildPlanResult(args, outPath) {
  const schedule = buildAbbaPairedSchedule({
    arms: [args.abbaA, args.abbaB],
    pairs: args.pairs,
    seed: args.seed,
    windowValid: args.windowValid,
  });
  if (!schedule.valid) {
    throw new AbbaDualCliArgumentError(`invalid ABBA plan: ${schedule.reasons.join('; ')}`);
  }
  const runsOutDir = path.join(path.dirname(outPath), 'runs');
  return {
    schema: ABBA_DUAL_RESULT_SCHEMA,
    mode: 'plan-only',
    valid: true,
    executed: false,
    windowValid: false,
    cleanWindowClaimed: args.windowValid,
    arms: schedule.arms.slice(),
    pairs: schedule.pairs,
    seed: schedule.seed,
    plannedCount: schedule.runs.length,
    runsOutDir,
    schedule,
    comparison: null,
    reasons: [
      'plan-only: no arm was executed and no browser was launched; pass --execute with --arm-a-options/--arm-b-options to run both arms',
      args.windowValid
        ? 'windowValid claim recorded for the plan; the comparison (if executed) still requires --execute'
        : 'reference-only: caller windowValid is not true (clean-window claim not made)',
    ],
  };
}

async function executeDual(args, outPath, deps) {
  const readFileSync = typeof deps.readFileSync === 'function' ? deps.readFileSync : fs.readFileSync;
  const armAOptions = readArmOptionsFile(args.armAOptionsPath, readFileSync, '--arm-a-options');
  const armBOptions = readArmOptionsFile(args.armBOptionsPath, readFileSync, '--arm-b-options');
  const runsOutDir = path.join(path.dirname(outPath), 'runs');

  // Executor construction fails fast (TypeError) on refused option keys such
  // as reportPath/outDir inside the arm JSON files; main() maps that to
  // exit 2 before any run executes.
  const executorA = createSampleRunnerExecuteRun(
    { outDir: runsOutDir, baseOptions: armAOptions },
    { runSampleFn: deps.runSampleFn, importModuleFn: deps.importModuleFn, moduleUrl: deps.moduleUrl },
  );
  const executorB = createSampleRunnerExecuteRun(
    { outDir: runsOutDir, baseOptions: armBOptions },
    { runSampleFn: deps.runSampleFn, importModuleFn: deps.importModuleFn, moduleUrl: deps.moduleUrl },
  );
  const { executeRun } = createArmDispatchExecuteRun({
    [args.abbaA]: executorA.executeRun,
    [args.abbaB]: executorB.executeRun,
  });
  const sleep = typeof deps.sleep === 'function' ? deps.sleep : undefined;

  const result = await runAbbaPairedRunner(
    { arms: [args.abbaA, args.abbaB], pairs: args.pairs, seed: args.seed, windowValid: args.windowValid },
    sleep ? { executeRun, sleep } : { executeRun },
  );

  return {
    schema: ABBA_DUAL_RESULT_SCHEMA,
    mode: 'executed',
    executed: true,
    valid: result.valid,
    windowValid: result.windowValid,
    cleanWindowClaimed: result.cleanWindowClaimed === true,
    arms: [args.abbaA, args.abbaB],
    pairs: args.pairs,
    seed: args.seed,
    plannedCount: result.plannedCount,
    executedCount: result.executedCount,
    measuredPhaseSamples: typeof result.measuredPhaseSamples === 'number' ? result.measuredPhaseSamples : null,
    runsOutDir,
    schedule: result.schedule,
    executedRuns: result.executedRuns,
    comparison: result.comparison,
    reasons: result.reasons.slice(),
  };
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const stdout = typeof deps.stdout === 'function' ? deps.stdout : (deps.stdout === undefined ? (line) => process.stdout.write(String(line) + '\n') : null);
  const stderr = typeof deps.stderr === 'function' ? deps.stderr : (deps.stderr === undefined ? (line) => process.stderr.write(String(line) + '\n') : null);
  if (stdout === null || stderr === null) {
    // Injected non-function output sinks are caller bugs; surface them on the
    // real stderr and refuse rather than silently dropping diagnostics.
    process.stderr.write('[air-abba-dual] argument error: deps.stdout/deps.stderr must be functions when provided\n');
    return ABBA_DUAL_CLI_EXIT.INVALID_ARGUMENTS;
  }
  const nowImpl = typeof deps.nowImpl === 'function' ? deps.nowImpl : () => Date.now();
  // deps.runAbbaPairedRunner is accepted for tests but the CLI always tracks
  // the real runner semantics; an injected runner must be a function.
  if (deps.runAbbaPairedRunner !== undefined && typeof deps.runAbbaPairedRunner !== 'function') {
    stderr(`[air-abba-dual] argument error: deps.runAbbaPairedRunner must be a function when provided`);
    return ABBA_DUAL_CLI_EXIT.INVALID_ARGUMENTS;
  }
  if (deps.runSampleFn !== undefined && typeof deps.runSampleFn !== 'function') {
    stderr(`[air-abba-dual] argument error: deps.runSampleFn must be a function when provided`);
    return ABBA_DUAL_CLI_EXIT.INVALID_ARGUMENTS;
  }
  if (deps.importModuleFn !== undefined && typeof deps.importModuleFn !== 'function') {
    stderr(`[air-abba-dual] argument error: deps.importModuleFn must be a function when provided`);
    return ABBA_DUAL_CLI_EXIT.INVALID_ARGUMENTS;
  }
  void ABBA_SAMPLE_EXECUTOR_DEP_KEYS;

  let args;
  let outPath;
  try {
    args = parseAbbaDualArgs(argv);
    if (args.help) {
      stdout(formatAbbaDualUsage());
      return ABBA_DUAL_CLI_EXIT.OK;
    }
    outPath = resolveAbbaDualOutPath(args.out, nowImpl(), deps.auditDir || DEFAULT_AUDIT_DIR);
  } catch (err) {
    stderr(`[air-abba-dual] argument error: ${err && err.message ? err.message : String(err)}`);
    return ABBA_DUAL_CLI_EXIT.INVALID_ARGUMENTS;
  }

  let dualResult;
  try {
    if (args.execute) {
      dualResult = await executeDual(args, outPath, deps);
    } else {
      dualResult = buildPlanResult(args, outPath);
    }
  } catch (err) {
    if (err && (err instanceof AbbaDualCliArgumentError || err.code === 'ABBA_SAMPLE_EXECUTOR_CONFIG_INVALID')) {
      stderr(`[air-abba-dual] argument error: ${err && err.message ? err.message : String(err)}`);
      return ABBA_DUAL_CLI_EXIT.INVALID_ARGUMENTS;
    }
    stderr(`[air-abba-dual] execution error: ${err && err.message ? err.message : String(err)}`);
    return ABBA_DUAL_CLI_EXIT.INVALID_RESULT;
  }

  const writeFileSync = typeof deps.writeFileSync === 'function' ? deps.writeFileSync : fs.writeFileSync;
  const mkdirSync = typeof deps.mkdirSync === 'function' ? deps.mkdirSync : fs.mkdirSync;
  try {
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(dualResult, null, 2) + '\n', 'utf8');
  } catch (err) {
    stderr(`[air-abba-dual] failed to write result JSON: ${err && err.message ? err.message : String(err)}`);
    return ABBA_DUAL_CLI_EXIT.INVALID_RESULT;
  }

  if (args.execute) {
    stdout(`[air-abba-dual] result: ${outPath}`);
    stdout(`[air-abba-dual] valid=${dualResult.valid} windowValid=${dualResult.windowValid} executed=${dualResult.executedCount}/${dualResult.plannedCount} runsOutDir=${dualResult.runsOutDir}`);
    for (const reason of dualResult.reasons) stdout(`[air-abba-dual] reason: ${reason}`);
  } else {
    stdout(`[air-abba-dual] plan-only result: ${outPath}`);
    stdout(`[air-abba-dual] planned=${dualResult.plannedCount} pairs=${dualResult.pairs} arms=${JSON.stringify(dualResult.arms)} runsOutDir=${dualResult.runsOutDir}`);
    stdout('[air-abba-dual] no arm executed and no browser launched (pass --execute with --arm-a-options/--arm-b-options to run)');
  }

  if (args.execute && dualResult.valid !== true) {
    return ABBA_DUAL_CLI_EXIT.INVALID_RESULT;
  }
  if (args.requireValidWindow && dualResult.windowValid !== true) {
    return ABBA_DUAL_CLI_EXIT.INVALID_RESULT;
  }
  return ABBA_DUAL_CLI_EXIT.OK;
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invokedPath && import.meta.url === invokedPath) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    process.stderr.write(`[air-abba-dual] fatal: ${err && err.message ? err.message : String(err)}\n`);
    process.exitCode = 2;
  });
}
