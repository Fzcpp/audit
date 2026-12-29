/**
 * M65: hardware-GPU clean-window measurement runner + report path.
 *
 * Drives the M30 ABBA paired runner and the M47 sample-runner executor adapter
 * inside an enclosing clean window. The caller supplies (a) an injected
 * `executeRun` driver (in production: createSampleRunnerExecuteRun +
 * createArmDispatchExecuteRun; in tests: a mock) and (b) raw clean-window
 * metadata (`input.windowMeta`) collected by the enclosing hardware-GPU
 * measurement harness. This module never launches a browser and never acquires
 * the chrome.lock itself.
 *
 * windowValid propagation (never fabricated):
 * - Raw window metadata is snapshotted (plain JSON data only: accessors,
 *   symbol keys, functions, cycles, non-plain objects and non-finite numbers
 *   are recorded as problems and fail the window closed; the JSON-safe
 *   snapshot is kept in the report for raw evidence).
 * - The snapshot is evaluated with the shared air-perf window-validity
 *   protocol (`evaluateWindowValidity` in pure-stats.mjs): exclusive lock
 *   held, measurement completed, pre/post CPU calibration drift within
 *   tolerance, zero competing slots before/after, hardware GPU renderer
 *   (required by default; software/SwiftShader refused), no boot/page errors.
 *   Missing/invalid fields fail closed with explicit reasons. A
 *   `cpuDriftTolerance` inside the raw metadata is ignored: the tolerance is
 *   only accepted via the explicit caller option (programmatic
 *   `input.cpuDriftTolerance`), otherwise the protocol default 0.15 applies.
 * - That evaluated boolean is the ONLY clean-window claim passed to
 *   `runAbbaPairedRunner` (`windowValid`), and the report's `windowValid` is
 *   the AND of the evaluated window, the ABBA runner result validity and the
 *   reducer's comparison validity. A sample report's own `windowValid` is
 *   never consulted (the M47 adapter refuses a sample report claiming true).
 *
 * Honest nulls: phases the driver did not publish stay null with n=0 in the
 * comparison (never a fabricated 0); measured 0 survives; missing window
 * metadata fields remain null in `windowMeta` / `cleanWindow.metrics` and are
 * listed in the report reasons. `formalGate` stays false.
 *
 * Fail-closed on invalid input: unknown input/deps keys, non-plain objects,
 * accessor/symbol keys, arms != two distinct non-empty labels, pairs outside
 * [ABBA_MIN_PAIRS=15, ABBA_PAIRS_CAP=1000], invalid seed, non-boolean
 * requireHardwareGpu, invalid cpuDriftTolerance, a missing/non-function
 * executeRun, an executor throw, a malformed run record or a run with zero
 * measured phase samples yields a frozen report with valid:false,
 * windowValid:false and comparison:null -- no partial comparison is produced.
 *
 * Public surface:
 *   HARDWARE_MEASURE_REPORT_SCHEMA  'air-hardware-measure/1'
 *   snapshotWindowMeta(rawMeta)     plain-data snapshot + problems
 *   evaluateCleanWindowMetadata(rawMeta, { requireHardwareGpu, cpuDriftTolerance })
 *   runHardwareMeasurement(input, deps) -> Promise<frozen report>
 */

import {
  PHASE_TIMING_FIELDS,
  evaluateWindowValidity,
} from './pure-stats.mjs';
import {
  ABBA_DEFAULT_ARMS,
  ABBA_DEFAULT_SEED,
  ABBA_MIN_PAIRS,
  buildAbbaPairedSchedule,
  runAbbaPairedRunner,
} from './abba-runner.mjs';

export const HARDWARE_MEASURE_REPORT_SCHEMA = 'air-hardware-measure/1';
export const HARDWARE_MEASURE_INPUT_KEYS = Object.freeze([
  'arms',
  'pairs',
  'seed',
  'windowMeta',
  'requireHardwareGpu',
  'cpuDriftTolerance',
]);
export const HARDWARE_MEASURE_DEP_KEYS = Object.freeze(['executeRun', 'sleep', 'now']);
export const HARDWARE_MEASURE_FORMAL_GATE_NOTE = 'formalGate=false marks this report as NOT a formal milestone acceptance report; windowValid reflects whether the enclosing hardware-GPU clean window was valid per the air-perf window protocol (evaluated from raw windowMeta; a cpuDriftTolerance field inside windowMeta is ignored) AND the ABBA comparison had enough paired rounds.';

const MAX_METADATA_DEPTH = 32;
const MAX_METADATA_NODES = 20000;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function show(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value);
  } catch {
    try {
      return String(value);
    } catch {
      return '[unprintable]';
    }
  }
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

function snapshotPlainObject(obj, subject, reasons) {
  if (!isPlainObject(obj)) {
    reasons.push(`${subject} must be a plain object (Object.prototype or null prototype; got ${show(obj)})`);
    return null;
  }
  try {
    const symbols = Object.getOwnPropertySymbols(obj);
    if (symbols.length > 0) {
      reasons.push(`${subject} must not have symbol keys (got ${symbols.map((s) => String(s)).join(', ')})`);
      return null;
    }
    const accessors = [];
    for (const key of Object.getOwnPropertyNames(obj)) {
      const desc = Object.getOwnPropertyDescriptor(obj, key);
      if (desc && (desc.get !== undefined || desc.set !== undefined)) accessors.push(key);
    }
    if (accessors.length > 0) {
      reasons.push(`${subject} must not have accessor (getter/setter) keys (got ${accessors.join(', ')})`);
      return null;
    }
    const snap = Object.create(null);
    for (const key of Object.keys(obj)) snap[key] = obj[key];
    return snap;
  } catch (err) {
    reasons.push(`${subject} could not be inspected: ${err && err.message ? err.message : String(err)}`);
    return null;
  }
}

function checkUnknownKeys(obj, allowed, subject, reasons) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      reasons.push(`${subject} has unknown key ${show(key)} (allowed: ${allowed.join(', ')})`);
    }
  }
}

function clonePlainData(value, pathLabel, state, ancestors) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      state.problems.push(`${pathLabel} is a non-finite number (${String(value)}); recorded as null`);
      return null;
    }
    return value;
  }
  if (value === undefined) {
    state.problems.push(`${pathLabel} is undefined; recorded as null`);
    return null;
  }
  if (typeof value !== 'object') {
    state.problems.push(`${pathLabel} is a ${typeof value} (not plain JSON data); recorded as null`);
    return null;
  }
  if (ancestors.has(value)) {
    state.problems.push(`${pathLabel} contains a cycle; recorded as null`);
    return null;
  }
  if (state.nodes >= MAX_METADATA_NODES) {
    if (!state.tooMany) {
      state.problems.push(`windowMeta exceeds ${MAX_METADATA_NODES} nodes; truncated to null`);
      state.tooMany = true;
    }
    return null;
  }
  if (state.depth >= MAX_METADATA_DEPTH) {
    state.problems.push(`${pathLabel} exceeds max metadata depth ${MAX_METADATA_DEPTH}; recorded as null`);
    return null;
  }
  state.nodes += 1;
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const symbols = Object.getOwnPropertySymbols(value);
      if (symbols.length > 0) {
        state.problems.push(`${pathLabel} must not have symbol keys (got ${symbols.map((s) => String(s)).join(', ')})`);
      }
      // Non-index own properties (accessors or data) on an array are never
      // copied into the JSON-safe snapshot; record them as problems.
      for (const key of Object.getOwnPropertyNames(value)) {
        if (key === 'length') continue;
        if (/^\d+$/.test(key) && Number(key) < value.length) continue;
        const extraDesc = Object.getOwnPropertyDescriptor(value, key);
        if (extraDesc && (extraDesc.get !== undefined || extraDesc.set !== undefined)) {
          state.problems.push(`${pathLabel}.${key} is an accessor (getter/setter); skipped`);
        } else {
          state.problems.push(`${pathLabel} has an extra own property ${show(key)} (not an array element); skipped`);
        }
      }
      const out = [];
      for (let i = 0; i < value.length; i += 1) {
        const desc = Object.getOwnPropertyDescriptor(value, i);
        if (!desc) {
          state.problems.push(`${pathLabel}[${i}] is a sparse array hole; recorded as null`);
          out.push(null);
          continue;
        }
        if (desc.get !== undefined || desc.set !== undefined) {
          state.problems.push(`${pathLabel}[${i}] is an accessor (getter/setter); recorded as null`);
          out.push(null);
          continue;
        }
        state.depth += 1;
        out.push(clonePlainData(desc.value, `${pathLabel}[${i}]`, state, ancestors));
        state.depth -= 1;
      }
      return out;
    }
    if (!isPlainObject(value)) {
      state.problems.push(`${pathLabel} is not a plain object/array (got ${show(value)}); recorded as null`);
      return null;
    }
    const symbols = Object.getOwnPropertySymbols(value);
    if (symbols.length > 0) {
      state.problems.push(`${pathLabel} must not have symbol keys (got ${symbols.map((s) => String(s)).join(', ')})`);
    }
    const out = {};
    for (const key of Object.getOwnPropertyNames(value)) {
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc) continue;
      if (desc.get !== undefined || desc.set !== undefined) {
        state.problems.push(`${pathLabel}.${key} is an accessor (getter/setter); skipped`);
        continue;
      }
      if (!desc.enumerable) continue;
      state.depth += 1;
      // defineProperty (not assignment) so an own `__proto__` key stays a data
      // property instead of mutating the clone's prototype.
      Object.defineProperty(out, key, {
        value: clonePlainData(desc.value, `${pathLabel}.${key}`, state, ancestors),
        enumerable: true,
        writable: true,
        configurable: true,
      });
      state.depth -= 1;
    }
    return out;
  } catch (err) {
    state.problems.push(`${pathLabel} could not be cloned: ${err && err.message ? err.message : String(err)}`);
    return null;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Snapshot raw clean-window metadata into JSON-safe plain data. Never invokes
 * getters; records accessors, symbol keys, functions, non-plain objects,
 * cycles, depth/size truncation, sparse holes and non-finite numbers as
 * problems (which fail the window closed downstream). Returns
 * `{ provided, value, problems }`; `value` is null when not provided.
 */
export function snapshotWindowMeta(rawMeta) {
  if (rawMeta === undefined || rawMeta === null) {
    return { provided: false, value: null, problems: [] };
  }
  if (!isPlainObject(rawMeta)) {
    return {
      provided: true,
      value: null,
      problems: [`windowMeta must be a plain object (Object.prototype or null prototype; got ${show(rawMeta)})`],
    };
  }
  const state = { problems: [], nodes: 0, depth: 0, tooMany: false };
  const value = clonePlainData(rawMeta, 'windowMeta', state, new Set());
  return { provided: true, value, problems: state.problems.slice() };
}

/**
 * Evaluate raw clean-window metadata against the shared air-perf window
 * validity protocol. Only the snapshot is trusted; malformed metadata fails
 * closed even if the remaining fields look valid. `requireHardwareGpu`
 * defaults to true. `cpuDriftTolerance` is accepted ONLY via this explicit
 * caller option; a `cpuDriftTolerance` field inside the raw metadata JSON is
 * ignored (never consumed as the protocol tolerance), so the evidence file
 * alone can never loosen the CPU-drift gate -- the protocol default 0.15
 * applies unless the caller explicitly overrides it.
 */
export function evaluateCleanWindowMetadata(rawMeta, options = {}) {
  const opts = options !== null && typeof options === 'object' ? options : {};
  const requireHardwareGpu = opts.requireHardwareGpu === undefined ? true : opts.requireHardwareGpu;
  const snap = snapshotWindowMeta(rawMeta);
  const problems = snap.problems.slice();
  const validityInput = snap.value !== null ? { ...snap.value } : {};
  const metadataSuppliedTolerance = Object.prototype.hasOwnProperty.call(validityInput, 'cpuDriftTolerance');
  delete validityInput.cpuDriftTolerance;
  validityInput.requireHardwareGpu = requireHardwareGpu;
  if (opts.cpuDriftTolerance !== undefined) validityInput.cpuDriftTolerance = opts.cpuDriftTolerance;
  const evaluation = evaluateWindowValidity(validityInput);
  const reasons = evaluation.reasons.slice();
  if (metadataSuppliedTolerance) {
    reasons.push('windowMeta.cpuDriftTolerance is ignored (cpu drift tolerance is only accepted via the explicit caller option; the protocol default 0.15 applies otherwise)');
  }
  if (problems.length > 0) {
    reasons.push(`window metadata is malformed (${problems.length} problem${problems.length === 1 ? '' : 's'}): ${problems[0]}`);
  }
  const windowValid = evaluation.windowValid === true && problems.length === 0;
  return {
    provided: snap.provided,
    windowValid,
    reasons,
    metrics: evaluation.metrics,
    snapshot: snap.value,
    problems,
  };
}

function computeUnmeasuredPhases(comparison) {
  const out = [];
  if (!comparison || typeof comparison !== 'object' || comparison.valid !== true) return out;
  const phases = comparison.phases;
  if (!phases || typeof phases !== 'object') return out;
  for (const field of PHASE_TIMING_FIELDS) {
    const perArm = phases[field];
    if (!perArm || typeof perArm !== 'object') continue;
    let total = 0;
    for (const arm of Object.keys(perArm)) {
      const summary = perArm[arm];
      total += summary && typeof summary.n === 'number' ? summary.n : 0;
    }
    if (total === 0) out.push(field);
  }
  return out;
}

function safeIsoFromNow(depSnap) {
  let ms = null;
  try {
    if (depSnap && typeof depSnap.now === 'function') ms = depSnap.now();
    else if (depSnap) ms = Date.now();
  } catch {
    ms = null;
  }
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  try {
    return new Date(ms).toISOString();
  } catch {
    return null;
  }
}

function buildMeasurementReport({
  mode = 'executed',
  valid,
  windowValid,
  cleanWindow,
  schedule,
  abbaResult,
  reasons,
  generatedAt,
  requireHardwareGpu,
}) {
  const cleanWindowBlock = cleanWindow === null || cleanWindow === undefined ? null : {
    provided: cleanWindow.provided === true,
    windowValid: cleanWindow.windowValid === true,
    reasons: Array.isArray(cleanWindow.reasons) ? cleanWindow.reasons.slice() : [],
    metrics: cleanWindow.metrics && typeof cleanWindow.metrics === 'object' ? { ...cleanWindow.metrics } : null,
  };
  const metrics = cleanWindowBlock && cleanWindowBlock.metrics ? cleanWindowBlock.metrics : {};
  const scheduleValid = schedule && schedule.valid === true;
  const comparison = abbaResult && abbaResult.comparison !== null && abbaResult.comparison !== undefined
    ? abbaResult.comparison
    : null;
  const report = {
    schema: HARDWARE_MEASURE_REPORT_SCHEMA,
    tool: 'air-hardware-measure',
    mode,
    valid: valid === true,
    windowValid: windowValid === true,
    formalGate: false,
    formalGateNote: HARDWARE_MEASURE_FORMAL_GATE_NOTE,
    cleanWindowClaimed: cleanWindowBlock ? cleanWindowBlock.windowValid === true : false,
    generatedAt: typeof generatedAt === 'string' ? generatedAt : null,
    arms: scheduleValid ? schedule.arms.slice() : null,
    pairs: scheduleValid ? schedule.pairs : null,
    seed: scheduleValid ? schedule.seed : null,
    plannedCount: schedule && Array.isArray(schedule.runs) ? schedule.runs.length : 0,
    executedCount: abbaResult && typeof abbaResult.executedCount === 'number' ? abbaResult.executedCount : 0,
    measuredPhaseSamples: abbaResult && typeof abbaResult.measuredPhaseSamples === 'number' ? abbaResult.measuredPhaseSamples : null,
    schedule: schedule || null,
    cleanWindow: cleanWindowBlock,
    windowMeta: cleanWindow && cleanWindow.snapshot !== undefined ? cleanWindow.snapshot : null,
    windowMetaProblems: cleanWindow && Array.isArray(cleanWindow.problems) ? cleanWindow.problems.slice() : [],
    gpu: {
      renderer: typeof metrics.gpuRenderer === 'string' ? metrics.gpuRenderer : null,
      isHardwareGpu: typeof metrics.isHardwareGpu === 'boolean' ? metrics.isHardwareGpu : null,
      requireHardwareGpu: requireHardwareGpu === true,
    },
    comparison,
    executedRuns: abbaResult && Array.isArray(abbaResult.executedRuns) ? abbaResult.executedRuns : [],
    unmeasuredPhases: computeUnmeasuredPhases(comparison),
    reasons: Array.isArray(reasons) ? reasons.slice() : [],
  };
  return deepFreeze(report);
}

/**
 * Run one hardware-GPU clean-window ABBA measurement with an injected driver.
 *
 * input keys (HARDWARE_MEASURE_INPUT_KEYS; unknown keys fail closed):
 *   arms       two distinct non-empty arm labels (default ['orig','air'])
 *   pairs      ABBA pair blocks integer in [15, 1000] (default 15; each arm
 *              is sampled 2*pairs times)
 *   seed       unsigned 32-bit scheduling seed (default 1592594996)
 *   windowMeta raw clean-window metadata object evaluated via
 *              evaluateCleanWindowMetadata (missing/incomplete => windowValid
 *              false with reasons; numbers stay reference-only)
 *   requireHardwareGpu boolean (default true)
 *   cpuDriftTolerance  optional finite number >= 0 overriding the protocol
 *              CPU-drift tolerance (default 0.15); a cpuDriftTolerance
 *              field in windowMeta is ignored, never consumed
 *
 * deps keys (HARDWARE_MEASURE_DEP_KEYS):
 *   executeRun async ({ run, arm, runIndex }) => { timings } -- required
 *   sleep      optional (ms) => Promise (defaults to the M30 runner's timer)
 *   now        optional () => epoch ms for report.generatedAt
 *
 * Returns a deep-frozen report (schema air-hardware-measure/1). Never throws
 * for invalid inputs/driver failures -- failures produce valid:false,
 * windowValid:false, comparison:null with explicit reasons.
 */
export async function runHardwareMeasurement(input = {}, deps = {}) {
  const reasons = [];
  const inputSnap = snapshotPlainObject(input, 'input', reasons);
  if (inputSnap !== null) checkUnknownKeys(inputSnap, HARDWARE_MEASURE_INPUT_KEYS, 'input', reasons);

  let schedule = null;
  let requireHardwareGpu = true;
  let cpuDriftTolerance;
  const requireHardwareGpuRaw = inputSnap !== null ? inputSnap.requireHardwareGpu : undefined;
  const cpuDriftToleranceRaw = inputSnap !== null ? inputSnap.cpuDriftTolerance : undefined;
  if (inputSnap !== null) {
    if (requireHardwareGpuRaw !== undefined) {
      if (typeof requireHardwareGpuRaw !== 'boolean') {
        reasons.push(`input.requireHardwareGpu must be a boolean when provided (got ${show(requireHardwareGpuRaw)})`);
      } else {
        requireHardwareGpu = requireHardwareGpuRaw;
      }
    }
    if (cpuDriftToleranceRaw !== undefined) {
      if (typeof cpuDriftToleranceRaw !== 'number' || !Number.isFinite(cpuDriftToleranceRaw) || cpuDriftToleranceRaw < 0) {
        reasons.push(`input.cpuDriftTolerance must be a finite number >= 0 when provided (got ${show(cpuDriftToleranceRaw)})`);
      } else {
        cpuDriftTolerance = cpuDriftToleranceRaw;
      }
    }
    const armsRaw = inputSnap.arms === undefined ? ABBA_DEFAULT_ARMS : inputSnap.arms;
    const pairsRaw = inputSnap.pairs === undefined ? ABBA_MIN_PAIRS : inputSnap.pairs;
    const seedRaw = inputSnap.seed === undefined ? ABBA_DEFAULT_SEED : inputSnap.seed;
    schedule = buildAbbaPairedSchedule({ arms: armsRaw, pairs: pairsRaw, seed: seedRaw });
    if (!schedule.valid) {
      for (const r of schedule.reasons) reasons.push(r);
    }
  }

  const depReasons = [];
  const depSnap = snapshotPlainObject(deps, 'deps', depReasons);
  if (depSnap !== null) {
    checkUnknownKeys(depSnap, HARDWARE_MEASURE_DEP_KEYS, 'deps', depReasons);
    if (typeof depSnap.executeRun !== 'function') {
      depReasons.push('deps.executeRun must be a function ({ run, arm, runIndex }) => { timings }');
    }
    if (depSnap.sleep !== undefined && typeof depSnap.sleep !== 'function') {
      depReasons.push('deps.sleep must be a function (ms) => Promise when provided');
    }
    if (depSnap.now !== undefined && typeof depSnap.now !== 'function') {
      depReasons.push('deps.now must be a function () => epoch ms when provided');
    }
  }
  for (const r of depReasons) reasons.push(r);

  const generatedAt = safeIsoFromNow(depSnap);
  const windowMetaRaw = inputSnap !== null && inputSnap.windowMeta !== undefined ? inputSnap.windowMeta : null;
  const cleanWindow = evaluateCleanWindowMetadata(windowMetaRaw, { requireHardwareGpu, cpuDriftTolerance });

  if (reasons.length > 0) {
    for (const r of cleanWindow.reasons) reasons.push(`clean window: ${r}`);
    return buildMeasurementReport({
      valid: false,
      windowValid: false,
      cleanWindow,
      schedule,
      abbaResult: null,
      reasons,
      generatedAt,
      requireHardwareGpu,
    });
  }

  const runnerDeps = { executeRun: depSnap.executeRun };
  if (typeof depSnap.sleep === 'function') runnerDeps.sleep = depSnap.sleep;

  let abbaResult;
  try {
    abbaResult = await runAbbaPairedRunner(
      {
        arms: schedule.arms,
        pairs: schedule.pairs,
        seed: schedule.seed,
        windowValid: cleanWindow.windowValid === true,
      },
      runnerDeps,
    );
  } catch (err) {
    const outReasons = [`ABBA runner threw: ${err && err.message ? err.message : String(err)}`];
    for (const r of cleanWindow.reasons) outReasons.push(`clean window: ${r}`);
    return buildMeasurementReport({
      valid: false,
      windowValid: false,
      cleanWindow,
      schedule,
      abbaResult: null,
      reasons: outReasons,
      generatedAt,
      requireHardwareGpu,
    });
  }

  const valid = abbaResult.valid === true;
  const windowValid = valid && cleanWindow.windowValid === true && abbaResult.windowValid === true;
  const outReasons = [];
  for (const r of cleanWindow.reasons) outReasons.push(`clean window: ${r}`);
  for (const r of abbaResult.reasons) outReasons.push(r);
  if (!cleanWindow.provided) {
    outReasons.push('window metadata not provided: clean-window claim not made (reference-only)');
  }
  if (valid && !windowValid && cleanWindow.windowValid === true) {
    outReasons.push('window valid but ABBA comparison is not windowValid (see comparison.reasons)');
  }

  return buildMeasurementReport({
    valid,
    windowValid,
    cleanWindow,
    schedule,
    abbaResult,
    reasons: outReasons,
    generatedAt,
    requireHardwareGpu,
  });
}
