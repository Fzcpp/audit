#!/usr/bin/env node
/**
 * M124: CLI driver for the core-vs-legacy ABBA measurement.
 *
 * Compares the unified persistent core (`crates/audit-core/dist-v5/
 * audit_core.wasm`, ABI 5, ADR-030; arm `core`) against the legacy per-kernel
 * artifacts (arm `legacy`) in a strict A B B A paired schedule. Arm A is
 * always `legacy` and arm B is always `core`: swapped or custom labels
 * are refused (exit 2).
 *
 * By default this CLI is PLAN-ONLY: it validates the arm configuration and
 * the unified-core artifact metadata (`--core-artifact <file.json>`,
 * required in both modes), builds and prints the deterministic ABBA
 * schedule and writes a plan result JSON (schema `air-core-vs-legacy/1`);
 * it launches no browser and executes no arm. Execution requires the
 * explicit `--execute` flag AND one sample-options JSON file per arm
 * (`--arm-a-options <file.json>` / `--arm-b-options <file.json>`);
 * `--execute` without either file refuses (exit 2). Raw clean-window
 * metadata is supplied with `--window-meta <file.json>` (optional with
 * --execute; without it the report is reference-only `windowValid:false`
 * with its numbers retained).
 *
 * Artifact validation is fail-closed and happens before any execution:
 * malformed/forged metadata (exportCount not equal to the live ABI 5 total
 * export count, importCount != 0, memoryCount != 1, capabilities not equal
 * to the live `air_core_capabilities()` mask 0x7ffffffe, non-positive raw/br
 * sizes, brBytes > rawBytes, a malformed sha256 or label, unknown keys)
 * refuses with exit 2 and `executeRun` is never called. Validation is
 * metadata-only (`verification: 'metadata-only'` in the report);
 * byte-level proof stays with `tools/air-core-gate/core-gate.mjs`.
 *
 * `windowValid` is never fabricated: it is true only when the artifact
 * metadata is valid AND the evaluated clean window is valid AND the ABBA
 * comparison had enough paired rounds. `formalGate` and `perfClaim`
 * stay false in every report.
 *
 * Per-run sample reports land under `<out-dir>/runs/run-<NNNN>-<arm>/
 * report.json`; the structured report JSON is written to
 * `--out <file.json>` (default:
 * `<audit>/out/air-perf/core-vs-legacy/<timestamp>.json`). Output paths
 * under any `reports/` segment are refused (case-insensitive). No
 * browser is launched in unit tests: execution goes through the injected
 * `runSampleFn` mock seam of the M47 sample-runner executor adapter.
 *
 * Exit codes:
 *   0 = plan printed, or executed with a valid result (and windowValid
 *       when --require-valid-window is set)
 *   1 = executed result invalid / fatal execution error / not
 *       windowValid with --require-valid-window
 *   2 = argument or configuration refusal (unknown flag, missing value,
 *       bad number, invalid/swapped arms, missing or invalid
 *       --core-artifact metadata, --execute without both arm files, bad
 *       JSON input file, refused --out path, ...)
 *
 * Usage:
 *   node tools/air-perf/run-core-vs-legacy.mjs --core-artifact <core.json>
 *     [--pairs <n>] [--seed <n>] [--abba-a legacy] [--abba-b core]
 *     [--out <file.json>] [--require-valid-window]
 *   node tools/air-perf/run-core-vs-legacy.mjs --execute
 *     --core-artifact <core.json>
 *     --arm-a-options <a.json> --arm-b-options <b.json>
 *     [--window-meta <window.json>] [--out <file.json>]
 *     [--pairs <n>] [--seed <n>] [--require-valid-window]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ABBA_DEFAULT_SEED,
  ABBA_MIN_PAIRS,
} from './abba-runner.mjs';
import { ABBA_PAIRS_CAP } from './pure-stats.mjs';
import {
  createArmDispatchExecuteRun,
  createSampleRunnerExecuteRun,
} from './abba-sample-executor.mjs';
import {
  CORE_VS_LEGACY_ARMS,
  CORE_VS_LEGACY_SCHEMA,
  EXPECTED_CORE_CAPABILITIES,
  EXPECTED_CORE_FUNCTION_EXPORT_COUNT,
  buildCoreVsLegacyPlan,
  runCoreVsLegacyMeasurement,
  validateCoreArtifactMetadata,
  validateCoreVsLegacyConfig,
} from './core-artifact.mjs';

export const CORE_VS_LEGACY_CLI_EXIT = Object.freeze({
  OK: 0,
  INVALID_RESULT: 1,
  INVALID_ARGUMENTS: 2,
});

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_AUDIT_DIR = path.resolve(HERE, '..', '..');
export const CORE_VS_LEGACY_DEFAULT_OUT_DIR = path.join(DEFAULT_AUDIT_DIR, 'out', 'air-perf', 'core-vs-legacy');

export class CoreVsLegacyCliArgumentError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CoreVsLegacyCliArgumentError';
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
    throw new CoreVsLegacyCliArgumentError(`Option ${flag} requires a non-empty value`);
  }
  return next;
}

function parseUnsignedInt(raw, flag, { min, max }) {
  if (typeof raw !== 'string' || !/^-?\d+$/.test(raw)) {
    throw new CoreVsLegacyCliArgumentError(`Option ${flag} expects an integer, got ${JSON.stringify(raw)}`);
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new CoreVsLegacyCliArgumentError(`Option ${flag} out of range [${min}, ${max}]: ${raw}`);
  }
  return n;
}

export function isReportsPath(targetPath) {
  if (typeof targetPath !== 'string' || targetPath.length === 0) return false;
  return path.resolve(targetPath).split(/[\\/]+/).some((segment) => segment.toLowerCase() === 'reports');
}

export function resolveCoreVsLegacyOutPath(outArg, nowMs = Date.now(), auditDir = DEFAULT_AUDIT_DIR) {
  if (!outArg) {
    const candidate = path.join(
      auditDir,
      'out',
      'air-perf',
      'core-vs-legacy',
      `${new Date(nowMs).toISOString().replace(/[:.]/g, '-')}.json`,
    );
    if (isReportsPath(candidate)) throw new CoreVsLegacyCliArgumentError(`Refusing to write under reports/: ${candidate}`);
    return candidate;
  }
  const abs = path.resolve(String(outArg));
  if (isReportsPath(abs)) {
    throw new CoreVsLegacyCliArgumentError(`Refusing to write core-vs-legacy result under a reports/ directory (case-insensitive): ${abs}`);
  }
  if (/\.json$/i.test(abs)) return abs;
  return path.join(abs, 'core-vs-legacy-result.json');
}

export function parseCoreVsLegacyArgs(argv) {
  if (!Array.isArray(argv)) throw new CoreVsLegacyCliArgumentError('argv must be an array');
  const args = {
    execute: false,
    pairs: ABBA_MIN_PAIRS,
    seed: ABBA_DEFAULT_SEED,
    abbaA: CORE_VS_LEGACY_ARMS[0],
    abbaB: CORE_VS_LEGACY_ARMS[1],
    coreArtifactPath: null,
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
      case '--core-artifact': args.coreArtifactPath = requireValue(argv, i, a); i += 1; break;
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
        throw new CoreVsLegacyCliArgumentError(`Unknown argument: ${String(a)}`);
    }
  }

  if (args.help) return args;
  const configCheck = validateCoreVsLegacyConfig({ arms: [args.abbaA, args.abbaB], pairs: args.pairs, seed: args.seed });
  if (!configCheck.valid) {
    throw new CoreVsLegacyCliArgumentError(configCheck.reasons.join('; '));
  }
  if (!args.coreArtifactPath) {
    throw new CoreVsLegacyCliArgumentError('--core-artifact <file.json> is required in both plan-only and --execute modes (unified-core artifact metadata must be validated before any core-vs-legacy run)');
  }
  if (!args.execute && (args.armAOptionsPath || args.armBOptionsPath || args.windowMetaPath)) {
    throw new CoreVsLegacyCliArgumentError('--arm-a-options/--arm-b-options/--window-meta require --execute (the default mode is plan-only and executes no arm)');
  }
  if (args.execute && (!args.armAOptionsPath || !args.armBOptionsPath)) {
    throw new CoreVsLegacyCliArgumentError('--execute requires both --arm-a-options <file.json> and --arm-b-options <file.json> (one sample-options JSON per arm)');
  }
  if (args.out && isReportsPath(args.out)) {
    throw new CoreVsLegacyCliArgumentError(`Refusing to write --out under a reports/ directory (case-insensitive): ${path.resolve(args.out)}`);
  }
  return args;
}

export function formatCoreVsLegacyUsage() {
  return [
    'Usage:',
    `  node tools/air-perf/run-core-vs-legacy.mjs --core-artifact <core.json> [--pairs <${ABBA_MIN_PAIRS}..${ABBA_PAIRS_CAP}>] [--seed ${ABBA_DEFAULT_SEED}] [--abba-a legacy] [--abba-b core] (plan-only: prints the ABBA schedule, executes nothing)`,
    '  node tools/air-perf/run-core-vs-legacy.mjs --execute --core-artifact <core.json> --arm-a-options <a.json> --arm-b-options <b.json> [--window-meta <window.json>] [--out <file.json>] [--pairs <n>] [--seed <n>] [--require-valid-window]',
    '',
    `  --core-artifact <f>    Unified-core artifact metadata JSON (required; exportCount/importCount/memoryCount/capabilities must match the live ABI 5 core wasm contract: ${EXPECTED_CORE_FUNCTION_EXPORT_COUNT} functions + memory, 0 imports, capabilities=0x${EXPECTED_CORE_CAPABILITIES.toString(16)}; plus rawBytes/brBytes, sha256, label; malformed/forged metadata refuses fail-closed)`,
    '  --execute              Run legacy (A) vs core (B) through the sample runner (default: plan-only, no browser launched)',
    '  --arm-a-options <f>    Sample-options JSON for the legacy arm (--execute only)',
    '  --arm-b-options <f>    Sample-options JSON for the core arm (--execute only)',
    '  --window-meta <f>      Raw clean-window metadata JSON evaluated via the air-perf window protocol (--execute only; without it the report is reference-only windowValid=false)',
    '  --out <file.json>      Result JSON path (default: out/air-perf/core-vs-legacy/<timestamp>.json; reports/ refused). Per-run sample reports land under <out-dir>/runs/',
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
    throw new CoreVsLegacyCliArgumentError(`cannot read ${flagLabel} file ${filePath}: ${err && err.message ? err.message : String(err)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(String(text));
  } catch (err) {
    throw new CoreVsLegacyCliArgumentError(`invalid JSON in ${flagLabel} file ${filePath}: ${err && err.message ? err.message : String(err)}`);
  }
  if (!isPlainObject(parsed)) {
    throw new CoreVsLegacyCliArgumentError(`${flagLabel} file ${filePath} must contain a plain JSON object`);
  }
  return parsed;
}

function readValidatedCoreArtifact(filePath, readFileSync) {
  const meta = readJsonObjectFile(filePath, readFileSync, '--core-artifact');
  const validation = validateCoreArtifactMetadata(meta);
  if (!validation.valid) {
    throw new CoreVsLegacyCliArgumentError(`invalid --core-artifact metadata (refusing to run a core-vs-legacy measurement against a malformed/forged unified-core artifact): ${validation.reasons.map((r) => `coreArtifact: ${r}`).join('; ')}`);
  }
  return validation.artifact;
}

function buildPlanResult(args, outPath, coreArtifact) {
  const plan = buildCoreVsLegacyPlan({
    arms: [args.abbaA, args.abbaB],
    pairs: args.pairs,
    seed: args.seed,
    coreArtifact,
  });
  if (!plan.valid) {
    throw new CoreVsLegacyCliArgumentError(`invalid core-vs-legacy plan: ${plan.reasons.join('; ')}`);
  }
  const runsOutDir = path.join(path.dirname(outPath), 'runs');
  return {
    ...plan,
    executed: false,
    runsOutDir,
  };
}

async function executeMeasurement(args, outPath, deps, coreArtifact) {
  const readFileSync = typeof deps.readFileSync === 'function' ? deps.readFileSync : fs.readFileSync;
  const armAOptions = readJsonObjectFile(args.armAOptionsPath, readFileSync, '--arm-a-options');
  const armBOptions = readJsonObjectFile(args.armBOptionsPath, readFileSync, '--arm-b-options');
  const windowMeta = args.windowMetaPath
    ? readJsonObjectFile(args.windowMetaPath, readFileSync, '--window-meta')
    : null;
  const runsOutDir = path.join(path.dirname(outPath), 'runs');

  // Executor construction fails fast (ABBA_SAMPLE_EXECUTOR_CONFIG_INVALID)
  // on refused option keys such as reportPath/outDir inside the arm JSON
  // files; main() maps that to exit 2 before any run executes.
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
  const runMeasurement = typeof deps.runMeasurement === 'function' ? deps.runMeasurement : runCoreVsLegacyMeasurement;
  const result = await runMeasurement(
    {
      arms: [args.abbaA, args.abbaB],
      pairs: args.pairs,
      seed: args.seed,
      coreArtifact,
      windowMeta,
    },
    runnerDeps,
  );
  return {
    ...result,
    schema: CORE_VS_LEGACY_SCHEMA,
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
    process.stderr.write('[core-vs-legacy] argument error: deps.stdout/deps.stderr must be functions when provided\n');
    return CORE_VS_LEGACY_CLI_EXIT.INVALID_ARGUMENTS;
  }
  const nowImpl = typeof deps.nowImpl === 'function' ? deps.nowImpl : () => Date.now();
  if (deps.runSampleFn !== undefined && typeof deps.runSampleFn !== 'function') {
    stderr('[core-vs-legacy] argument error: deps.runSampleFn must be a function when provided');
    return CORE_VS_LEGACY_CLI_EXIT.INVALID_ARGUMENTS;
  }
  if (deps.importModuleFn !== undefined && typeof deps.importModuleFn !== 'function') {
    stderr('[core-vs-legacy] argument error: deps.importModuleFn must be a function when provided');
    return CORE_VS_LEGACY_CLI_EXIT.INVALID_ARGUMENTS;
  }
  if (deps.runMeasurement !== undefined && typeof deps.runMeasurement !== 'function') {
    stderr('[core-vs-legacy] argument error: deps.runMeasurement must be a function when provided');
    return CORE_VS_LEGACY_CLI_EXIT.INVALID_ARGUMENTS;
  }

  let args;
  let outPath;
  try {
    args = parseCoreVsLegacyArgs(argv);
    if (args.help) {
      stdout(formatCoreVsLegacyUsage());
      return CORE_VS_LEGACY_CLI_EXIT.OK;
    }
    outPath = resolveCoreVsLegacyOutPath(args.out, nowImpl(), deps.auditDir || DEFAULT_AUDIT_DIR);
  } catch (err) {
    stderr(`[core-vs-legacy] argument error: ${err && err.message ? err.message : String(err)}`);
    return CORE_VS_LEGACY_CLI_EXIT.INVALID_ARGUMENTS;
  }

  let measureResult;
  try {
    const readFileSync = typeof deps.readFileSync === 'function' ? deps.readFileSync : fs.readFileSync;
    // Artifact metadata is validated before plan/execute dispatch, so a
    // forged core artifact can never reach an executor in either mode.
    const coreArtifact = readValidatedCoreArtifact(args.coreArtifactPath, readFileSync);
    if (args.execute) {
      measureResult = await executeMeasurement(args, outPath, deps, coreArtifact);
    } else {
      measureResult = buildPlanResult(args, outPath, coreArtifact);
    }
  } catch (err) {
    if (err && (err instanceof CoreVsLegacyCliArgumentError || err.code === 'ABBA_SAMPLE_EXECUTOR_CONFIG_INVALID')) {
      stderr(`[core-vs-legacy] argument error: ${err && err.message ? err.message : String(err)}`);
      return CORE_VS_LEGACY_CLI_EXIT.INVALID_ARGUMENTS;
    }
    stderr(`[core-vs-legacy] execution error: ${err && err.message ? err.message : String(err)}`);
    return CORE_VS_LEGACY_CLI_EXIT.INVALID_RESULT;
  }

  const writeFileSync = typeof deps.writeFileSync === 'function' ? deps.writeFileSync : fs.writeFileSync;
  const mkdirSync = typeof deps.mkdirSync === 'function' ? deps.mkdirSync : fs.mkdirSync;
  try {
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(measureResult, null, 2) + '\n', 'utf8');
  } catch (err) {
    stderr(`[core-vs-legacy] failed to write result JSON: ${err && err.message ? err.message : String(err)}`);
    return CORE_VS_LEGACY_CLI_EXIT.INVALID_RESULT;
  }

  if (args.execute) {
    stdout(`[core-vs-legacy] result: ${outPath}`);
    stdout(`[core-vs-legacy] valid=${measureResult.valid} windowValid=${measureResult.windowValid} executed=${measureResult.executedCount}/${measureResult.plannedCount} measuredPhaseSamples=${measureResult.measuredPhaseSamples} runsOutDir=${measureResult.runsOutDir}`);
    stdout(`[core-vs-legacy] coreArtifact.valid=${measureResult.coreArtifact ? measureResult.coreArtifact.valid : null} verification=${measureResult.coreArtifact ? measureResult.coreArtifact.verification : null} capabilities=${measureResult.coreArtifact && measureResult.coreArtifact.actual ? measureResult.coreArtifact.actual.capabilities : null}`);
    for (const reason of measureResult.reasons || []) stdout(`[core-vs-legacy] reason: ${reason}`);
  } else {
    stdout(`[core-vs-legacy] plan-only result: ${outPath}`);
    stdout(`[core-vs-legacy] planned=${measureResult.plannedCount} pairs=${measureResult.pairs} arms=${JSON.stringify(measureResult.arms)} runsOutDir=${measureResult.runsOutDir}`);
    stdout('[core-vs-legacy] no arm executed and no browser launched (pass --execute with --arm-a-options/--arm-b-options to run)');
  }

  if (args.execute && measureResult.valid !== true) {
    return CORE_VS_LEGACY_CLI_EXIT.INVALID_RESULT;
  }
  if (args.requireValidWindow && measureResult.windowValid !== true) {
    return CORE_VS_LEGACY_CLI_EXIT.INVALID_RESULT;
  }
  return CORE_VS_LEGACY_CLI_EXIT.OK;
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invokedPath && import.meta.url === invokedPath) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    process.stderr.write(`[core-vs-legacy] fatal: ${err && err.message ? err.message : String(err)}\n`);
    process.exitCode = 2;
  });
}
