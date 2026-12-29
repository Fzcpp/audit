/**
 * Final-form structured perf report validator (pure JS, browser-safe).
 *
 * Validates the *form and claims* of the structured reports produced by the
 * final-form perf tooling before any number in them is trusted as evidence:
 *
 * - `air-sample-runner/1`    (tools/air-sample-runner/run-sample.mjs)
 * - `air-hardware-measure/1` (tools/air-perf/hardware-measure-runner.mjs)
 * - `air-abba-dual/1`        (tools/air-perf/run-abba-dual.mjs)
 * - `air-final-form-gate/1`  (tools/air-gate/final-form-gate.mjs)
 *
 * Fail-closed doctrine (mirrors evaluator.mjs / window-validator.mjs):
 * - The report is snapshotted first by descriptor-based cloning: accessor
 *   keys, symbol keys, cycles, non-plain objects and non-finite numbers are
 *   recorded as problems and never invoked/trusted. All checks below read
 *   only the acyclic snapshot, so hostile getters cannot throw through or
 *   drift between a first and a second read.
 * - `windowValid` / `perfClaim` are recomputed from enclosing evidence and
 *   AND-ed with the self-declared claims. The sample runner and the
 *   final-form gate are non-perf-window harnesses: any `true` claim there
 *   is forged evidence. For hardware-measure / abba-dual reports the top
 *   claim is only believed when the clean-window claim, the ABBA schedule,
 *   the executed runs and the reduced comparison all agree with an
 *   independent recomputation.
 * - Honest nulls stay null: a phase with no measured sample must report
 *   n=0 and null statistics; fabricated numbers (or a measured 0 erased to
 *   null) fail closed. `glUploadMs` and its alias `uploadMs` are one phase:
 *   two different measured values conflict and fail closed.
 * - ABBA metadata is recomputed, never believed: arm order must be the
 *   strict A B B A repetition for the declared pairs, executed runs must
 *   match the planned schedule position by position, and every per-phase
 *   per-arm summary (n/count/min/max/mean/p50/p95/p99) must match the
 *   statistics recomputed from the executed runs.
 * - No threshold can be relaxed here: there is deliberately no options
 *   surface. Bounds mirror the producers exactly (ABBA pairs in
 *   [15, 1000] per abba-runner.mjs, seed is an unsigned 32-bit integer,
 *   settle jitter in [0, 50] ms).
 *
 * Scope note: for hardware-measure reports this validator re-derives the
 * clean-window verdict from the published metrics block (chromeLockHeld,
 * measurementCompleted, CPU drift vs tolerance, 0 competing slots, 0
 * boot/page errors, hardware renderer under requireHardwareGpu -- the
 * air-perf protocol in pure-stats.mjs evaluateWindowValidity) and AND-s it
 * with the claimed verdict, so dirty metrics cannot wash green. It does not
 * re-run the raw windowMeta drift measurements, which live with the
 * producing tools. The perf-gate outerMeta protocol (window-validator.mjs)
 * is a different protocol and is not substituted.
 *
 * @module src/perf-gate/final-form-report-validator.mjs
 */

const READ_FAILED = Symbol('final-form-validator-read-failed');

function hasOwn(obj, key) {
  try {
    return Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

function isPlainObject(value) {
  try {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
  } catch {
    return false;
  }
}

function safeIsArray(value) {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function formatValue(value) {
  if (value === READ_FAILED) return '[unreadable]';
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
  if (value === undefined) return 'undefined';
  try {
    const text = JSON.stringify(value);
    return typeof text === 'string' ? text : String(value);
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

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number') {
    return Number.isFinite(a) && Number.isFinite(b) && a === b;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!hasOwn(b, key) || !deepEqual(a[key], b[key])) return false;
    }
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Snapshot cloning: descriptor-based, never invokes getters, cycle-safe.
// ---------------------------------------------------------------------------

const MAX_SNAPSHOT_DEPTH = 32;
const MAX_SNAPSHOT_NODES = 20000;

function cloneEvidence(value) {
  const problems = [];
  const state = { nodes: 0, depth: 0, tooMany: false };
  const cloned = cloneNode(value, 'report', state, problems, new Set());
  return { value: cloned, problems };
}

function cloneNode(value, label, state, problems, ancestors) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      problems.push(`${label} is a non-finite number (${String(value)}); recorded as null`);
      return null;
    }
    return value;
  }
  if (value === undefined) {
    problems.push(`${label} is undefined; recorded as null`);
    return null;
  }
  if (typeof value !== 'object') {
    problems.push(`${label} is a ${typeof value} (not plain JSON data); recorded as null`);
    return null;
  }
  if (ancestors.has(value)) {
    problems.push(`${label} contains a cycle; recorded as null`);
    return null;
  }
  if (state.nodes >= MAX_SNAPSHOT_NODES) {
    if (!state.tooMany) {
      problems.push(`report exceeds ${MAX_SNAPSHOT_NODES} snapshot nodes; truncated to null`);
      state.tooMany = true;
    }
    return null;
  }
  if (state.depth >= MAX_SNAPSHOT_DEPTH) {
    problems.push(`${label} exceeds max snapshot depth ${MAX_SNAPSHOT_DEPTH}; recorded as null`);
    return null;
  }
  state.nodes += 1;
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      let symbols = [];
      try {
        symbols = Object.getOwnPropertySymbols(value);
      } catch {
        symbols = [];
      }
      if (symbols.length > 0) problems.push(`${label} must not have symbol keys`);
      let names = [];
      try {
        names = Object.getOwnPropertyNames(value);
      } catch {
        names = [];
      }
      for (const key of names) {
        if (key === 'length') continue;
        if (/^\d+$/.test(key) && Number(key) < value.length) continue;
        problems.push(`${label} has an extra own property ${formatValue(key)} (not an array element); skipped`);
      }
      const out = [];
      for (let i = 0; i < value.length; i += 1) {
        let desc;
        try {
          desc = Object.getOwnPropertyDescriptor(value, i);
        } catch {
          desc = undefined;
        }
        if (!desc) {
          problems.push(`${label}[${i}] is a sparse array hole; recorded as null`);
          out.push(null);
          continue;
        }
        if (desc.get !== undefined || desc.set !== undefined) {
          problems.push(`${label}[${i}] is an accessor (getter/setter); recorded as null`);
          out.push(null);
          continue;
        }
        state.depth += 1;
        out.push(cloneNode(desc.value, `${label}[${i}]`, state, problems, ancestors));
        state.depth -= 1;
      }
      return out;
    }
    if (!isPlainObject(value)) {
      problems.push(`${label} is not a plain object/array; recorded as null`);
      return null;
    }
    let symbols = [];
    try {
      symbols = Object.getOwnPropertySymbols(value);
    } catch {
      symbols = [];
    }
    if (symbols.length > 0) problems.push(`${label} must not have symbol keys`);
    let names = [];
    try {
      names = Object.getOwnPropertyNames(value);
    } catch {
      names = [];
    }
    const out = {};
    for (const key of names) {
      let desc;
      try {
        desc = Object.getOwnPropertyDescriptor(value, key);
      } catch {
        continue;
      }
      if (!desc) continue;
      if (desc.get !== undefined || desc.set !== undefined) {
        problems.push(`${label}.${key} is an accessor (getter/setter); skipped`);
        continue;
      }
      if (!desc.enumerable) continue;
      state.depth += 1;
      const child = cloneNode(desc.value, `${label}.${key}`, state, problems, ancestors);
      state.depth -= 1;
      Object.defineProperty(out, key, {
        value: child,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  } catch (err) {
    problems.push(`${label} could not be cloned: ${err && err.message ? err.message : String(err)}`);
    return null;
  } finally {
    ancestors.delete(value);
  }
}

// ---------------------------------------------------------------------------
// Public constants (mirrors of the producing tools; no relaxation surface).
// ---------------------------------------------------------------------------

export const FINAL_FORM_PERF_SCHEMAS = deepFreeze({
  sample: 'air-sample-runner/1',
  hardwareMeasure: 'air-hardware-measure/1',
  abbaDual: 'air-abba-dual/1',
  finalFormGate: 'air-final-form-gate/1',
});

export const FINAL_FORM_PERF_PHASE_FIELDS = deepFreeze([
  'frameMs',
  'layoutMs',
  'planMs',
  'buildMs',
  'glUploadMs',
  'drawMs',
  'backdropMs',
  'wallToSettled',
]);

export const FINAL_FORM_ABBA_MIN_PAIRS = 15;
export const FINAL_FORM_ABBA_MAX_PAIRS = 1000;
export const FINAL_FORM_ABBA_SETTLE_JITTER_CAP_MS = 50;
// Mirror of pure-stats.mjs DEFAULT_CPU_DRIFT_TOLERANCE: the protocol default
// tolerance for hardware-measure clean-window CPU drift.
export const FINAL_FORM_CPU_DRIFT_TOLERANCE = 0.15;

export const FINAL_FORM_GATE_CHECK_IDS = deepFreeze([
  'config',
  'sample',
  'zero-dom',
  'mode',
  'diagnostics',
  'render-runs',
  'recall',
  'pixel',
]);

const TIMING_KEYS = deepFreeze([...FINAL_FORM_PERF_PHASE_FIELDS, 'uploadMs', 'layoutRan']);
const SUMMARY_KEYS = deepFreeze(['n', 'count', 'min', 'max', 'mean', 'p50', 'p95', 'p99']);

const SCHEMA_KIND = new Map([
  [FINAL_FORM_PERF_SCHEMAS.sample, 'sample'],
  [FINAL_FORM_PERF_SCHEMAS.hardwareMeasure, 'hardware-measure'],
  [FINAL_FORM_PERF_SCHEMAS.abbaDual, 'abba-dual'],
  [FINAL_FORM_PERF_SCHEMAS.finalFormGate, 'final-form-gate'],
]);

function isFiniteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isUint32(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

function own(obj, key) {
  if (!isPlainObject(obj) && !safeIsArray(obj)) return undefined;
  if (!hasOwn(obj, key)) return undefined;
  try {
    const value = obj[key];
    return value === undefined ? undefined : value;
  } catch {
    return READ_FAILED;
  }
}

function percentileFromSorted(sorted, p) {
  if (sorted.length === 0) return null;
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return sorted[lo];
  const value = sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
  return Number.isFinite(value) ? value : null;
}

function summarizeMeasured(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) {
    return { n: 0, count: 0, min: null, max: null, mean: null, p50: null, p95: null, p99: null };
  }
  let sum = 0;
  for (const value of sorted) sum += value;
  const mean = Number.isFinite(sum) ? sum / n : null;
  const median = percentileFromSorted(sorted, 50);
  return {
    n,
    count: n,
    min: sorted[0],
    max: sorted[n - 1],
    mean,
    p50: median,
    p95: percentileFromSorted(sorted, 95),
    p99: percentileFromSorted(sorted, 99),
  };
}

function statMatches(reported, expected) {
  if (expected === null) return reported === null;
  if (typeof reported !== 'number' || !Number.isFinite(reported)) return false;
  const tolerance = Math.max(1e-9, Math.abs(expected) * 1e-9);
  return Math.abs(reported - expected) <= tolerance;
}

// One measured phase value from a timings block. Returns null for honest
// unmeasured (absent/null). Junk is the caller's problem to record.
function measuredPhaseMs(timings, field) {
  if (!isPlainObject(timings)) return null;
  if (field === 'glUploadMs') {
    const direct = timings.glUploadMs;
    if (isFiniteNonNegative(direct)) return direct;
    const alias = timings.uploadMs;
    return isFiniteNonNegative(alias) ? alias : null;
  }
  const value = timings[field];
  return isFiniteNonNegative(value) ? value : null;
}

function timingsBlockProblems(timings, pathLabel, code, errors) {
  if (!isPlainObject(timings)) {
    errors.push({ code, path: pathLabel, message: `${pathLabel} must be a plain object or null (got ${formatValue(timings)})` });
    return false;
  }
  let ok = true;
  for (const key of Object.keys(timings)) {
    if (!TIMING_KEYS.includes(key)) {
      errors.push({ code, path: `${pathLabel}.${key}`, message: `${pathLabel} has unknown timing key ${formatValue(key)} (allowed: ${TIMING_KEYS.join(', ')})` });
      ok = false;
    }
  }
  for (const key of TIMING_KEYS) {
    if (!hasOwn(timings, key)) continue;
    const value = timings[key];
    if (value === null) continue;
    if (key === 'layoutRan') {
      if (typeof value !== 'boolean') {
        errors.push({ code, path: `${pathLabel}.layoutRan`, message: `${pathLabel}.layoutRan must be a boolean or null (got ${formatValue(value)})` });
        ok = false;
      }
      continue;
    }
    if (!isFiniteNonNegative(value)) {
      errors.push({ code, path: `${pathLabel}.${key}`, message: `${pathLabel}.${key} must be a finite number >= 0 or null (honest unmeasured), got ${formatValue(value)}` });
      ok = false;
    }
  }
  const glUploadMs = timings.glUploadMs;
  const uploadMs = timings.uploadMs;
  if (isFiniteNonNegative(glUploadMs) && isFiniteNonNegative(uploadMs) && glUploadMs !== uploadMs) {
    errors.push({
      code: 'timing-conflict',
      path: pathLabel,
      message: `${pathLabel} publishes conflicting glUploadMs (${glUploadMs}) and uploadMs (${uploadMs}) for the same phase; refusing to pick one`,
    });
    ok = false;
  }
  return ok;
}

function checkClaimFields(root, kind, errors) {
  const windowValid = own(root, 'windowValid');
  const perfClaim = own(root, 'perfClaim');
  const nonPerfKind = kind === 'sample' || kind === 'final-form-gate';
  if (windowValid === undefined) {
    if (kind !== 'unknown') {
      errors.push({ code: 'windowValid-missing', path: 'windowValid', message: 'windowValid is missing; a final-form perf report must declare it explicitly' });
    }
  } else if (typeof windowValid !== 'boolean') {
    errors.push({ code: 'windowValid-not-boolean', path: 'windowValid', message: `windowValid must be a boolean when present (got ${formatValue(windowValid)})` });
  } else if (nonPerfKind && windowValid === true) {
    errors.push({ code: 'claim-windowValid-forged', path: 'windowValid', message: 'this harness is a non-perf-window harness and never makes a windowValid claim; a true claim is forged/foreign evidence' });
  } else if (kind === 'unknown' && windowValid === true) {
    errors.push({ code: 'claim-windowValid-forged', path: 'windowValid', message: 'an unrecognized report schema cannot claim windowValid=true' });
  }
  if (perfClaim === undefined) {
    if (nonPerfKind) {
      errors.push({ code: 'perfClaim-missing', path: 'perfClaim', message: 'perfClaim is missing; this harness always declares perfClaim explicitly' });
    }
  } else if (typeof perfClaim !== 'boolean') {
    errors.push({ code: 'perfClaim-not-boolean', path: 'perfClaim', message: `perfClaim must be a boolean when present (got ${formatValue(perfClaim)})` });
  } else if (nonPerfKind && perfClaim === true) {
    errors.push({ code: 'claim-perfClaim-forged', path: 'perfClaim', message: 'this harness never makes a perfClaim; a true claim is forged/foreign evidence' });
  } else if (kind === 'unknown' && perfClaim === true) {
    errors.push({ code: 'claim-perfClaim-forged', path: 'perfClaim', message: 'an unrecognized report schema cannot claim perfClaim=true' });
  }
  return {
    claimedWindowValid: typeof windowValid === 'boolean' ? windowValid : null,
    claimedPerfClaim: typeof perfClaim === 'boolean' ? perfClaim : null,
  };
}

function checkFormalGate(root, pathLabel, errors) {
  const formalGate = own(root, pathLabel === 'report' ? 'formalGate' : pathLabel.split('.').pop());
  if (formalGate === undefined) return;
  if (typeof formalGate !== 'boolean') {
    errors.push({ code: 'formal-gate-claimed', path: pathLabel, message: `${pathLabel} must be a boolean when present (got ${formatValue(formalGate)})` });
    return;
  }
  if (formalGate === true) {
    errors.push({ code: 'formal-gate-claimed', path: pathLabel, message: `${pathLabel} claims formalGate=true; these reports are never formal milestone acceptance reports` });
  }
}

function validateArmsValue(value, pathLabel, errors) {
  if (!safeIsArray(value) || value.length !== 2) {
    errors.push({ code: 'abba-arms-invalid', path: pathLabel, message: `${pathLabel} must be an array of exactly two arm labels (got ${formatValue(value)})` });
    return null;
  }
  const a = value[0];
  const b = value[1];
  if (typeof a !== 'string' || a.length === 0 || typeof b !== 'string' || b.length === 0) {
    errors.push({ code: 'abba-arms-invalid', path: pathLabel, message: `${pathLabel} arms must be non-empty strings` });
    return null;
  }
  if (a === b) {
    errors.push({ code: 'abba-arms-invalid', path: pathLabel, message: `${pathLabel} arms must be distinct (both are ${formatValue(a)})` });
    return null;
  }
  return [a, b];
}

function validateSchedule(root, errors) {
  const schedule = own(root, 'schedule');
  const info = {
    present: schedule !== undefined,
    arms: null,
    pairs: null,
    seed: null,
    plannedCount: 0,
    orderOk: null,
  };
  if (schedule === undefined) {
    errors.push({ code: 'abba-schedule-missing', path: 'schedule', message: 'schedule is missing; ABBA metadata cannot be verified without the planned schedule' });
    return info;
  }
  if (!isPlainObject(schedule)) {
    errors.push({ code: 'abba-schedule-invalid', path: 'schedule', message: `schedule must be a plain object (got ${formatValue(schedule)})` });
    return info;
  }
  if (own(schedule, 'valid') !== true) {
    errors.push({ code: 'abba-schedule-invalid', path: 'schedule.valid', message: `schedule.valid must be true (got ${formatValue(own(schedule, 'valid'))})` });
  }
  info.arms = validateArmsValue(own(schedule, 'arms'), 'schedule.arms', errors);
  const rootArms = own(root, 'arms');
  if (info.arms && rootArms !== undefined && !deepEqual(rootArms, info.arms)) {
    errors.push({ code: 'abba-arms-invalid', path: 'arms', message: `report arms ${formatValue(rootArms)} disagree with schedule.arms ${formatValue(info.arms)}` });
  }
  const pairs = own(schedule, 'pairs');
  if (typeof pairs !== 'number' || !Number.isInteger(pairs) || pairs < FINAL_FORM_ABBA_MIN_PAIRS || pairs > FINAL_FORM_ABBA_MAX_PAIRS) {
    errors.push({
      code: 'abba-pairs-invalid',
      path: 'schedule.pairs',
      message: `schedule.pairs must be an integer in [${FINAL_FORM_ABBA_MIN_PAIRS}, ${FINAL_FORM_ABBA_MAX_PAIRS}] (got ${formatValue(pairs)})`,
    });
  } else {
    info.pairs = pairs;
  }
  const rootPairs = own(root, 'pairs');
  if (rootPairs !== undefined && rootPairs !== pairs) {
    errors.push({ code: 'abba-pairs-invalid', path: 'pairs', message: `report pairs ${formatValue(rootPairs)} disagrees with schedule.pairs ${formatValue(pairs)}` });
  }
  const seed = own(schedule, 'seed');
  if (!isUint32(seed)) {
    errors.push({ code: 'abba-seed-invalid', path: 'schedule.seed', message: `schedule.seed must be an unsigned 32-bit integer (got ${formatValue(seed)})` });
  } else {
    info.seed = seed;
  }
  const rootSeed = own(root, 'seed');
  if (rootSeed !== undefined && rootSeed !== seed) {
    errors.push({ code: 'abba-seed-invalid', path: 'seed', message: `report seed ${formatValue(rootSeed)} disagrees with schedule.seed ${formatValue(seed)}` });
  }
  if (info.arms && info.pairs !== null) {
    const [a, b] = info.arms;
    const block = own(schedule, 'block');
    if (block !== undefined && !deepEqual(block, [a, b, b, a])) {
      errors.push({ code: 'abba-block-invalid', path: 'schedule.block', message: `schedule.block must be [${JSON.stringify(a)}, ${JSON.stringify(b)}, ${JSON.stringify(b)}, ${JSON.stringify(a)}] (got ${formatValue(block)})` });
    }
    const expectedOrder = [];
    for (let i = 0; i < info.pairs; i += 1) expectedOrder.push(a, b, b, a);
    const order = own(schedule, 'order');
    info.orderOk = deepEqual(order, expectedOrder);
    if (!info.orderOk) {
      errors.push({ code: 'abba-order-invalid', path: 'schedule.order', message: 'schedule.order is not the strict ABBA repetition recomputed from arms and pairs' });
    }
    info.plannedCount = expectedOrder.length;
    const runs = own(schedule, 'runs');
    if (runs !== undefined) {
      if (!safeIsArray(runs) || runs.length !== expectedOrder.length) {
        errors.push({ code: 'abba-runs-invalid', path: 'schedule.runs', message: `schedule.runs must list ${expectedOrder.length} planned runs (got ${formatValue(safeIsArray(runs) ? `array of ${runs.length}` : runs)})` });
      } else {
        // Settle jitter is derived by the producer from a seeded LCG stream
        // (abba-runner.mjs: state = imul(state, 1664525) + 1013904223,
        // jitter = state % 51, advanced once per planned run in order).
        // Recompute the whole stream from schedule.seed and compare per run;
        // a range check alone would accept an all-zero rewritten schedule.
        let lcgState = info.seed !== null ? info.seed >>> 0 : null;
        for (let i = 0; i < runs.length; i += 1) {
          const run = runs[i];
          const runPath = `schedule.runs[${i}]`;
          if (!isPlainObject(run)) {
            errors.push({ code: 'abba-runs-invalid', path: runPath, message: `${runPath} must be a plain object` });
            continue;
          }
          if (own(run, 'runIndex') !== i) {
            errors.push({ code: 'abba-runs-invalid', path: `${runPath}.runIndex`, message: `${runPath}.runIndex must be ${i} (got ${formatValue(own(run, 'runIndex'))})` });
          }
          if (own(run, 'arm') !== expectedOrder[i]) {
            errors.push({ code: 'abba-runs-invalid', path: `${runPath}.arm`, message: `${runPath}.arm must be ${formatValue(expectedOrder[i])} in ABBA position ${i} (got ${formatValue(own(run, 'arm'))})` });
          }
          if (own(run, 'pairIndex') !== undefined && own(run, 'pairIndex') !== Math.floor(i / 4)) {
            errors.push({ code: 'abba-runs-invalid', path: `${runPath}.pairIndex`, message: `${runPath}.pairIndex must be ${Math.floor(i / 4)} (got ${formatValue(own(run, 'pairIndex'))})` });
          }
          if (own(run, 'positionInBlock') !== undefined && own(run, 'positionInBlock') !== i % 4) {
            errors.push({ code: 'abba-runs-invalid', path: `${runPath}.positionInBlock`, message: `${runPath}.positionInBlock must be ${i % 4} (got ${formatValue(own(run, 'positionInBlock'))})` });
          }
          const jitter = own(run, 'settleJitterMs');
          let expectedJitter = null;
          if (lcgState !== null) {
            lcgState = (Math.imul(lcgState, 1664525) + 1013904223) >>> 0;
            expectedJitter = lcgState % (FINAL_FORM_ABBA_SETTLE_JITTER_CAP_MS + 1);
          }
          if (jitter !== undefined
            && (!Number.isInteger(jitter) || jitter < 0 || jitter > FINAL_FORM_ABBA_SETTLE_JITTER_CAP_MS)) {
            errors.push({ code: 'abba-runs-invalid', path: `${runPath}.settleJitterMs`, message: `${runPath}.settleJitterMs must be an integer in [0, ${FINAL_FORM_ABBA_SETTLE_JITTER_CAP_MS}] (got ${formatValue(jitter)})` });
          } else if (jitter !== undefined && expectedJitter !== null && jitter !== expectedJitter) {
            errors.push({ code: 'abba-runs-invalid', path: `${runPath}.settleJitterMs`, message: `${runPath}.settleJitterMs ${jitter} disagrees with the seeded LCG derivation (expected ${expectedJitter} for seed ${formatValue(info.seed)} at run ${i}); settle jitter is recomputed, never believed` });
          } else if (jitter === undefined && expectedJitter !== null) {
            errors.push({ code: 'abba-runs-invalid', path: `${runPath}.settleJitterMs`, message: `${runPath}.settleJitterMs is missing; the producer schedule always derives it from the seed (expected ${expectedJitter})` });
          }
        }
      }
    }
    const plannedCount = own(root, 'plannedCount');
    if (plannedCount !== undefined && plannedCount !== expectedOrder.length) {
      errors.push({ code: 'abba-count-mismatch', path: 'plannedCount', message: `plannedCount ${formatValue(plannedCount)} disagrees with the recomputed schedule length ${expectedOrder.length}` });
    }
  }
  return info;
}

function validateExecutedRuns(root, scheduleInfo, errors) {
  const result = {
    present: false,
    runs: [],
    measuredPhaseSamples: null,
    unmeasuredPhases: [...FINAL_FORM_PERF_PHASE_FIELDS],
  };
  const rawRuns = own(root, 'executedRuns');
  if (rawRuns === undefined) return result;
  result.present = true;
  if (!safeIsArray(rawRuns)) {
    errors.push({ code: 'abba-runs-invalid', path: 'executedRuns', message: `executedRuns must be an array (got ${formatValue(rawRuns)})` });
    return result;
  }
  const arms = scheduleInfo.arms;
  const expectedOrder = [];
  if (arms && scheduleInfo.pairs !== null) {
    for (let i = 0; i < scheduleInfo.pairs; i += 1) expectedOrder.push(arms[0], arms[1], arms[1], arms[0]);
  }
  let measured = 0;
  const perPhaseMeasured = new Map(FINAL_FORM_PERF_PHASE_FIELDS.map((field) => [field, 0]));
  for (let i = 0; i < rawRuns.length; i += 1) {
    const entry = rawRuns[i];
    const runPath = `executedRuns[${i}]`;
    if (!isPlainObject(entry)) {
      errors.push({ code: 'abba-runs-invalid', path: runPath, message: `${runPath} must be a plain object` });
      continue;
    }
    const arm = own(entry, 'arm');
    if (typeof arm !== 'string' || arm.length === 0) {
      errors.push({ code: 'abba-runs-invalid', path: `${runPath}.arm`, message: `${runPath}.arm must be a non-empty arm label (got ${formatValue(arm)})` });
      continue;
    }
    if (arms && !arms.includes(arm)) {
      errors.push({ code: 'abba-runs-invalid', path: `${runPath}.arm`, message: `${runPath}.arm ${formatValue(arm)} is not one of the scheduled arms ${formatValue(arms)}` });
    }
    if (expectedOrder.length > 0 && i < expectedOrder.length && arm !== expectedOrder[i]) {
      errors.push({ code: 'abba-order-invalid', path: `${runPath}.arm`, message: `${runPath}.arm ${formatValue(arm)} breaks strict ABBA order at position ${i} (expected ${formatValue(expectedOrder[i])})` });
    }
    if (own(entry, 'runIndex') !== undefined && own(entry, 'runIndex') !== i) {
      errors.push({ code: 'abba-runs-invalid', path: `${runPath}.runIndex`, message: `${runPath}.runIndex must be ${i} (got ${formatValue(own(entry, 'runIndex'))})` });
    }
    const timings = own(entry, 'timings');
    if (timings === undefined) {
      errors.push({ code: 'abba-runs-invalid', path: `${runPath}.timings`, message: `${runPath} must carry its own timings (use timings: null only for an explicitly all-unmeasured run)` });
      continue;
    }
    if (timings === null) {
      result.runs.push({ arm, timings: null });
      continue;
    }
    if (!timingsBlockProblems(timings, `${runPath}.timings`, 'abba-runs-invalid', errors)) {
      // Still record the entry so counts stay aligned; values below only
      // count finite measured numbers, so junk cannot inflate statistics.
    }
    result.runs.push({ arm, timings });
    for (const field of FINAL_FORM_PERF_PHASE_FIELDS) {
      if (measuredPhaseMs(timings, field) !== null) {
        measured += 1;
        perPhaseMeasured.set(field, perPhaseMeasured.get(field) + 1);
      }
    }
  }
  result.measuredPhaseSamples = measured;
  result.unmeasuredPhases = FINAL_FORM_PERF_PHASE_FIELDS.filter((field) => perPhaseMeasured.get(field) === 0);
  const plannedCount = own(root, 'plannedCount');
  const executedCount = own(root, 'executedCount');
  if (executedCount !== undefined && executedCount !== rawRuns.length) {
    errors.push({ code: 'abba-count-mismatch', path: 'executedCount', message: `executedCount ${formatValue(executedCount)} disagrees with executedRuns length ${rawRuns.length}` });
  }
  if (scheduleInfo.plannedCount > 0 && plannedCount !== undefined && rawRuns.length !== scheduleInfo.plannedCount) {
    errors.push({ code: 'abba-count-mismatch', path: 'executedRuns', message: `executedRuns length ${rawRuns.length} disagrees with plannedCount ${scheduleInfo.plannedCount} (partial ABBA evidence cannot be trusted)` });
  }
  const reportedMeasured = own(root, 'measuredPhaseSamples');
  if (reportedMeasured !== undefined && reportedMeasured !== measured) {
    errors.push({ code: 'abba-count-mismatch', path: 'measuredPhaseSamples', message: `measuredPhaseSamples ${formatValue(reportedMeasured)} disagrees with the recomputed count ${measured}` });
  }
  return result;
}

function validateComparison(root, scheduleInfo, executed, errors) {
  const comparison = own(root, 'comparison');
  const info = {
    present: comparison !== undefined && comparison !== null,
    windowValidClaimed: null,
  };
  if (comparison === undefined || comparison === null) return info;
  if (!isPlainObject(comparison)) {
    errors.push({ code: 'abba-comparison-mismatch', path: 'comparison', message: `comparison must be a plain object or null (got ${formatValue(comparison)})` });
    return info;
  }
  checkFormalGate(comparison, 'comparison.formalGate', errors);
  const compWindowValid = own(comparison, 'windowValid');
  if (typeof compWindowValid === 'boolean') info.windowValidClaimed = compWindowValid;
  if (own(comparison, 'valid') !== true) {
    errors.push({ code: 'verdict-not-passed', path: 'comparison.valid', message: `comparison.valid must be true for a trusted ABBA report (got ${formatValue(own(comparison, 'valid'))})` });
  }
  const arms = scheduleInfo.arms;
  if (!executed.present) {
    errors.push({ code: 'abba-missing-executed-runs', path: 'comparison', message: 'comparison is present but executedRuns is missing; per-phase statistics cannot be recomputed, so the reduction cannot be trusted' });
    return info;
  }
  if (arms) {
    if (!deepEqual(own(comparison, 'arms'), arms)) {
      errors.push({ code: 'abba-comparison-mismatch', path: 'comparison.arms', message: `comparison.arms ${formatValue(own(comparison, 'arms'))} disagrees with the scheduled arms ${formatValue(arms)}` });
    }
    if (own(comparison, 'aArm') !== arms[0] || own(comparison, 'bArm') !== arms[1]) {
      errors.push({ code: 'abba-comparison-mismatch', path: 'comparison', message: `comparison aArm/bArm must be ${formatValue(arms[0])}/${formatValue(arms[1])} (got ${formatValue(own(comparison, 'aArm'))}/${formatValue(own(comparison, 'bArm'))})` });
    }
    const aRounds = executed.runs.filter((run) => run.arm === arms[0]).length;
    const bRounds = executed.runs.filter((run) => run.arm === arms[1]).length;
    if (own(comparison, 'aRounds') !== aRounds) {
      errors.push({ code: 'abba-comparison-mismatch', path: 'comparison.aRounds', message: `comparison.aRounds ${formatValue(own(comparison, 'aRounds'))} disagrees with executed runs for ${formatValue(arms[0])} (${aRounds})` });
    }
    if (own(comparison, 'bRounds') !== bRounds) {
      errors.push({ code: 'abba-comparison-mismatch', path: 'comparison.bRounds', message: `comparison.bRounds ${formatValue(own(comparison, 'bRounds'))} disagrees with executed runs for ${formatValue(arms[1])} (${bRounds})` });
    }
    const pairedRounds = Math.min(aRounds, bRounds);
    if (own(comparison, 'pairedRounds') !== pairedRounds) {
      errors.push({ code: 'abba-comparison-mismatch', path: 'comparison.pairedRounds', message: `comparison.pairedRounds ${formatValue(own(comparison, 'pairedRounds'))} disagrees with min(aRounds, bRounds) = ${pairedRounds}` });
    }
    const minPairs = own(comparison, 'minPairs');
    if (!Number.isInteger(minPairs) || minPairs < FINAL_FORM_ABBA_MIN_PAIRS || minPairs > FINAL_FORM_ABBA_MAX_PAIRS) {
      errors.push({ code: 'abba-comparison-mismatch', path: 'comparison.minPairs', message: `comparison.minPairs must be an integer in [${FINAL_FORM_ABBA_MIN_PAIRS}, ${FINAL_FORM_ABBA_MAX_PAIRS}] (got ${formatValue(minPairs)})` });
    } else if (scheduleInfo.pairs !== null && minPairs !== scheduleInfo.pairs) {
      // Producer invariant (abba-runner.mjs summarizeAbbaComparison):
      // minPairs is the scheduled pair count. A lowered minPairs would let a
      // report claim enough pairs on evidence the schedule never planned.
      errors.push({ code: 'abba-comparison-mismatch', path: 'comparison.minPairs', message: `comparison.minPairs ${minPairs} disagrees with schedule.pairs ${scheduleInfo.pairs}; the reduction must require the full scheduled pair count` });
    }
    if (Number.isInteger(minPairs) && minPairs >= FINAL_FORM_ABBA_MIN_PAIRS
      && own(comparison, 'hasEnoughPairs') !== (pairedRounds >= minPairs)) {
      errors.push({ code: 'abba-comparison-mismatch', path: 'comparison.hasEnoughPairs', message: `comparison.hasEnoughPairs must be ${pairedRounds >= minPairs} for pairedRounds=${pairedRounds} and minPairs=${minPairs} (got ${formatValue(own(comparison, 'hasEnoughPairs'))})` });
    }
    const phases = own(comparison, 'phases');
    if (!isPlainObject(phases)) {
      errors.push({ code: 'abba-comparison-mismatch', path: 'comparison.phases', message: 'comparison.phases must be a plain object keyed by phase timing field' });
    } else {
      for (const key of Object.keys(phases)) {
        if (!FINAL_FORM_PERF_PHASE_FIELDS.includes(key)) {
          errors.push({ code: 'abba-comparison-mismatch', path: `comparison.phases.${key}`, message: `comparison.phases has unknown phase ${formatValue(key)}` });
        }
      }
      for (const field of FINAL_FORM_PERF_PHASE_FIELDS) {
        const perArm = phases[field];
        const phasePath = `comparison.phases.${field}`;
        if (!isPlainObject(perArm)) {
          errors.push({ code: 'abba-comparison-mismatch', path: phasePath, message: `${phasePath} must be a plain object keyed by arm` });
          continue;
        }
        for (const arm of arms) {
          const armPath = `${phasePath}.${arm}`;
          const reported = perArm[arm];
          const values = [];
          for (const run of executed.runs) {
            if (run.arm !== arm || run.timings === null) continue;
            const ms = measuredPhaseMs(run.timings, field);
            if (ms !== null) values.push(ms);
          }
          const expected = summarizeMeasured(values);
          if (!isPlainObject(reported)) {
            errors.push({ code: 'abba-comparison-mismatch', path: armPath, message: `${armPath} must be a plain summary object` });
            continue;
          }
          for (const key of Object.keys(reported)) {
            if (!SUMMARY_KEYS.includes(key)) {
              errors.push({ code: 'abba-comparison-mismatch', path: `${armPath}.${key}`, message: `${armPath} has unknown summary key ${formatValue(key)}` });
            }
          }
          for (const key of SUMMARY_KEYS) {
            if (!hasOwn(reported, key)) {
              errors.push({ code: 'abba-comparison-mismatch', path: `${armPath}.${key}`, message: `${armPath}.${key} is missing from the reported summary` });
              continue;
            }
            const reportedValue = reported[key];
            const expectedValue = expected[key];
            if (key === 'n' || key === 'count') {
              if (reportedValue !== expectedValue) {
                const code = expected.n === 0 && typeof reportedValue === 'number' && reportedValue > 0
                  ? 'abba-unmeasured-phase-faked'
                  : 'abba-comparison-mismatch';
                errors.push({
                  code,
                  path: `${armPath}.${key}`,
                  message: expected.n === 0
                    ? `${armPath} reports ${key}=${formatValue(reportedValue)} but no run measured ${field} for arm ${formatValue(arm)}; honest nulls must stay n=0`
                    : `${armPath}.${key} ${formatValue(reportedValue)} disagrees with the recomputed value ${expectedValue} from executedRuns`,
                });
              }
              continue;
            }
            if (expected.n === 0) {
              if (reportedValue !== null) {
                errors.push({
                  code: 'abba-unmeasured-phase-faked',
                  path: `${armPath}.${key}`,
                  message: `${armPath}.${key} must be null (honest unmeasured) because no run measured ${field} for arm ${formatValue(arm)} (got ${formatValue(reportedValue)})`,
                });
              }
              continue;
            }
            if (!statMatches(reportedValue, expectedValue)) {
              errors.push({
                code: 'abba-comparison-mismatch',
                path: `${armPath}.${key}`,
                message: `${armPath}.${key} ${formatValue(reportedValue)} disagrees with the recomputed statistic ${expectedValue} from executedRuns`,
              });
            }
          }
        }
      }
    }
  }
  return info;
}

const SOFTWARE_RENDERER_PATTERN = /swiftshader|llvmpipe|software|basic render|lavapipe/i;

function isHardwareRendererName(renderer) {
  if (typeof renderer !== 'string') return false;
  const trimmed = renderer.trim();
  if (trimmed.length === 0) return false;
  if (trimmed === 'unknown' || trimmed === 'unavailable-webgl2') return false;
  return !SOFTWARE_RENDERER_PATTERN.test(trimmed);
}

function isFinitePositiveCpu(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function deriveCpuDrift(preMs, postMs) {
  if (!isFinitePositiveCpu(preMs)) return null;
  if (typeof postMs !== 'number' || !Number.isFinite(postMs) || postMs < 0) return null;
  if (postMs === 0) return 1;
  const drift = Math.abs(postMs - preMs) / preMs;
  return Number.isFinite(drift) ? drift : null;
}

function deriveCpuRatio(preMs, postMs) {
  if (!isFinitePositiveCpu(preMs)) return null;
  if (typeof postMs !== 'number' || !Number.isFinite(postMs) || postMs < 0) return null;
  const ratio = postMs / preMs;
  return Number.isFinite(ratio) ? ratio : null;
}

// Re-derive the air-perf clean-window verdict (pure-stats.mjs
// evaluateWindowValidity) from the published metrics block alone. The
// verdict is recomputed from the raw calibration numbers -- never believed
// from the claimed flag -- so dirty metrics cannot wash green.
function deriveCleanWindowFromMetrics(metrics) {
  const reasons = [];
  if (!isPlainObject(metrics)) {
    return { valid: false, reasons: ['metrics block is missing or not a plain object'] };
  }
  if (own(metrics, 'chromeLockHeld') !== true) {
    reasons.push('chromeLockHeld must be true');
  }
  if (own(metrics, 'measurementCompleted') !== true) {
    reasons.push('measurementCompleted must be true');
  }
  const preCpuMs = own(metrics, 'preCpuMs');
  const postCpuMs = own(metrics, 'postCpuMs');
  const preOk = isFinitePositiveCpu(preCpuMs);
  const postOk = isFinitePositiveCpu(postCpuMs);
  if (!preOk) reasons.push('preCpuMs must be a finite positive number');
  if (!postOk) reasons.push('postCpuMs must be a finite positive number');
  let tolerance = FINAL_FORM_CPU_DRIFT_TOLERANCE;
  const toleranceRaw = own(metrics, 'cpuDriftTolerance');
  if (toleranceRaw !== undefined) {
    if (typeof toleranceRaw === 'number' && Number.isFinite(toleranceRaw) && toleranceRaw >= 0) {
      tolerance = toleranceRaw;
    } else {
      reasons.push('cpuDriftTolerance must be a finite non-negative number');
      tolerance = null;
    }
  }
  const cpuDrift = preOk && postOk && tolerance !== null ? deriveCpuDrift(preCpuMs, postCpuMs) : null;
  if (preOk && postOk && tolerance !== null && !(cpuDrift <= tolerance)) {
    reasons.push(`CPU calibration drift ${cpuDrift} exceeds cpuDriftTolerance ${tolerance}`);
  }
  if (hasOwn(metrics, 'cpuDrift') && !statMatches(own(metrics, 'cpuDrift'), cpuDrift)) {
    reasons.push(`cpuDrift ${formatValue(own(metrics, 'cpuDrift'))} disagrees with the drift recomputed from preCpuMs/postCpuMs (${cpuDrift})`);
  }
  const cpuRatio = preOk && postOk ? deriveCpuRatio(preCpuMs, postCpuMs) : null;
  if (hasOwn(metrics, 'cpuRatio') && !statMatches(own(metrics, 'cpuRatio'), cpuRatio)) {
    reasons.push(`cpuRatio ${formatValue(own(metrics, 'cpuRatio'))} disagrees with the ratio recomputed from preCpuMs/postCpuMs (${cpuRatio})`);
  }
  if (own(metrics, 'competingSlotsBefore') !== 0) {
    reasons.push(`competingSlotsBefore must be 0 (got ${formatValue(own(metrics, 'competingSlotsBefore'))})`);
  }
  if (own(metrics, 'competingSlotsAfter') !== 0) {
    reasons.push(`competingSlotsAfter must be 0 (got ${formatValue(own(metrics, 'competingSlotsAfter'))})`);
  }
  const requireRaw = own(metrics, 'requireHardwareGpu');
  if (requireRaw !== undefined && typeof requireRaw !== 'boolean') {
    reasons.push('requireHardwareGpu must be a boolean when provided');
  }
  const requireHardwareGpu = requireRaw === undefined ? true : requireRaw === true;
  const gpuRenderer = own(metrics, 'gpuRenderer');
  const isHardware = isHardwareRendererName(gpuRenderer);
  if (requireHardwareGpu && !isHardware) {
    reasons.push(`gpuRenderer must be a non-empty hardware GPU renderer (no software/SwiftShader): actual=${formatValue(gpuRenderer)}`);
  }
  if (hasOwn(metrics, 'isHardwareGpu') && own(metrics, 'isHardwareGpu') !== isHardware) {
    reasons.push('isHardwareGpu disagrees with the gpuRenderer classification');
  }
  if (own(metrics, 'bootErrorCount') !== 0) {
    reasons.push(`bootErrorCount must be 0 (got ${formatValue(own(metrics, 'bootErrorCount'))})`);
  }
  if (own(metrics, 'pageErrorCount') !== 0) {
    reasons.push(`pageErrorCount must be 0 (got ${formatValue(own(metrics, 'pageErrorCount'))})`);
  }
  const prePageCpuMs = own(metrics, 'prePageCpuMs');
  const postPageCpuMs = own(metrics, 'postPageCpuMs');
  if (prePageCpuMs !== undefined || postPageCpuMs !== undefined) {
    const prePageOk = isFinitePositiveCpu(prePageCpuMs);
    const postPageOk = isFinitePositiveCpu(postPageCpuMs);
    const pageCpuDrift = prePageOk && postPageOk && tolerance !== null
      ? deriveCpuDrift(prePageCpuMs, postPageCpuMs)
      : null;
    if (!prePageOk || !postPageOk) {
      reasons.push('prePageCpuMs and postPageCpuMs must both be finite positive numbers when page calibration is provided');
    } else if (tolerance !== null && !(pageCpuDrift <= tolerance)) {
      reasons.push(`page CPU calibration drift ${pageCpuDrift} exceeds tolerance ${tolerance}`);
    }
    if (hasOwn(metrics, 'pageCpuDrift') && !statMatches(own(metrics, 'pageCpuDrift'), pageCpuDrift)) {
      reasons.push(`pageCpuDrift ${formatValue(own(metrics, 'pageCpuDrift'))} disagrees with the drift recomputed from prePageCpuMs/postPageCpuMs (${pageCpuDrift})`);
    }
  }
  return { valid: reasons.length === 0, reasons };
}

function validateAbbaReport(root, kind, errors, warnings) {
  checkFormalGate(root, 'report', errors);
  const mode = own(root, 'mode');
  const planOnly = mode === 'plan-only' || own(root, 'executed') === false;
  const scheduleInfo = validateSchedule(root, errors);
  let executed;
  let comparisonInfo;
  if (planOnly) {
    // Plan-only producers legitimately carry executedRuns: [] (hardware
    // measure) or omit it (abba dual), plannedCount > 0 with zero executed
    // runs and measuredPhaseSamples: null. Full executed-run count checks
    // must not fire here; only a non-empty executedRuns contradicts a plan.
    executed = {
      present: false,
      runs: [],
      measuredPhaseSamples: null,
      unmeasuredPhases: [...FINAL_FORM_PERF_PHASE_FIELDS],
    };
    const planRuns = own(root, 'executedRuns');
    if (planRuns !== undefined && !safeIsArray(planRuns)) {
      errors.push({ code: 'abba-runs-invalid', path: 'executedRuns', message: `executedRuns must be an array when present (got ${formatValue(planRuns)})` });
    } else if (safeIsArray(planRuns) && planRuns.length > 0) {
      errors.push({ code: 'abba-comparison-unexpected', path: 'executedRuns', message: 'a plan-only report executed no arm but carries executed runs; the plan-only claim contradicts its evidence' });
    }
    comparisonInfo = validateComparison(root, scheduleInfo, executed, errors);
  } else {
    executed = validateExecutedRuns(root, scheduleInfo, errors);
    comparisonInfo = validateComparison(root, scheduleInfo, executed, errors);
  }
  const reportValid = own(root, 'valid');

  if (planOnly) {
    if (own(root, 'windowValid') === true) {
      errors.push({ code: 'window-valid-mismatch', path: 'windowValid', message: 'a plan-only ABBA report executed no arm and can never claim a valid measurement window' });
    }
    if (comparisonInfo.present) {
      errors.push({ code: 'abba-comparison-unexpected', path: 'comparison', message: 'a plan-only ABBA report must carry comparison: null; a comparison without executed runs is fabricated' });
    }
    if (own(root, 'executedCount') !== undefined && own(root, 'executedCount') !== 0) {
      errors.push({ code: 'abba-count-mismatch', path: 'executedCount', message: `a plan-only report must declare executedCount 0 (got ${formatValue(own(root, 'executedCount'))})` });
    }
    if (own(root, 'measuredPhaseSamples') !== undefined && own(root, 'measuredPhaseSamples') !== null) {
      errors.push({ code: 'abba-count-mismatch', path: 'measuredPhaseSamples', message: 'a plan-only report must declare measuredPhaseSamples null (no phase was measured)' });
    }
    if (reportValid !== true) {
      errors.push({ code: 'verdict-not-passed', path: 'valid', message: `a plan-only report must declare valid=true for the built schedule (got ${formatValue(reportValid)})` });
    }
    if (kind === 'hardware-measure') {
      const cleanWindow = own(root, 'cleanWindow');
      if (cleanWindow !== undefined && cleanWindow !== null) {
        errors.push({ code: 'abba-comparison-unexpected', path: 'cleanWindow', message: 'a plan-only hardware-measure report must carry cleanWindow: null' });
      }
      if (own(root, 'cleanWindowClaimed') === true) {
        errors.push({ code: 'window-valid-mismatch', path: 'cleanWindowClaimed', message: 'a plan-only hardware-measure report cannot claim a clean window' });
      }
    }
    return {
      expectedTopWindowValid: false,
      abba: {
        present: true,
        arms: scheduleInfo.arms,
        pairs: scheduleInfo.pairs,
        seed: scheduleInfo.seed,
        plannedCount: scheduleInfo.plannedCount,
        executedCount: 0,
        orderOk: scheduleInfo.orderOk,
        measuredPhaseSamples: null,
        unmeasuredPhases: [...FINAL_FORM_PERF_PHASE_FIELDS],
        comparisonWindowValid: null,
      },
      unmeasuredPhases: [...FINAL_FORM_PERF_PHASE_FIELDS],
    };
  }

  if (reportValid !== true) {
    errors.push({ code: 'verdict-not-passed', path: 'valid', message: `report.valid must be true for a trusted executed ABBA report (got ${formatValue(reportValid)})` });
  }
  if (!executed.present) {
    errors.push({ code: 'abba-missing-executed-runs', path: 'executedRuns', message: 'executedRuns is missing; an executed ABBA report without its runs cannot be recomputed or trusted' });
  }
  if (executed.present && scheduleInfo.plannedCount > 0 && executed.runs.length !== scheduleInfo.plannedCount) {
    // Already recorded as abba-count-mismatch inside validateExecutedRuns
    // when lengths disagree; kept as a guard for the partial-evidence case.
    if (!errors.some((entry) => entry.code === 'abba-count-mismatch' && entry.path === 'executedRuns')) {
      errors.push({ code: 'abba-count-mismatch', path: 'executedRuns', message: `executedRuns length ${executed.runs.length} disagrees with plannedCount ${scheduleInfo.plannedCount}` });
    }
  }
  if (executed.present && scheduleInfo.plannedCount > 0 && !comparisonInfo.present) {
    errors.push({ code: 'abba-comparison-missing', path: 'comparison', message: 'an executed ABBA report must carry its reduced comparison; comparison: null with executed runs is incomplete evidence' });
  }

  let cleanWindowValid = false;
  let cleanWindowClaimed = false;
  if (kind === 'hardware-measure') {
    const cleanWindow = own(root, 'cleanWindow');
    if (!isPlainObject(cleanWindow)) {
      errors.push({ code: 'clean-window-missing', path: 'cleanWindow', message: 'an executed hardware-measure report must carry the evaluated cleanWindow block' });
      warnings.push({ code: 'clean-window-not-provided', path: 'cleanWindow', message: 'no clean-window evidence: numbers stay reference-only and no window claim can be made' });
    } else {
      const claimedCleanWindowValid = own(cleanWindow, 'windowValid') === true;
      if (own(cleanWindow, 'provided') === false) {
        warnings.push({ code: 'clean-window-not-provided', path: 'cleanWindow', message: 'clean-window metadata was not provided: numbers stay reference-only' });
      }
      if (typeof own(cleanWindow, 'windowValid') !== 'boolean') {
        errors.push({ code: 'clean-window-invalid', path: 'cleanWindow.windowValid', message: `cleanWindow.windowValid must be a boolean (got ${formatValue(own(cleanWindow, 'windowValid'))})` });
      }
      const gpu = own(root, 'gpu');
      const metrics = own(cleanWindow, 'metrics');
      const derived = deriveCleanWindowFromMetrics(metrics);
      cleanWindowValid = claimedCleanWindowValid && derived.valid;
      if (claimedCleanWindowValid && !derived.valid) {
        errors.push({
          code: 'clean-window-invalid',
          path: 'cleanWindow.windowValid',
          message: `cleanWindow claims a valid window but its published metrics are dirty (${derived.reasons.join('; ')})`,
        });
      } else if (!claimedCleanWindowValid && derived.valid) {
        errors.push({
          code: 'clean-window-invalid',
          path: 'cleanWindow.windowValid',
          message: 'cleanWindow.windowValid=false while every published metric satisfies the clean-window protocol; the evaluated block and its metrics disagree',
        });
      }
      if (isPlainObject(gpu) && own(gpu, 'requireHardwareGpu') === true && own(gpu, 'isHardwareGpu') === false && claimedCleanWindowValid) {
        errors.push({ code: 'clean-window-invalid', path: 'cleanWindow.windowValid', message: 'cleanWindow claims a valid window while the gpu block reports a software renderer under requireHardwareGpu=true' });
      }
      if (isPlainObject(gpu) && isPlainObject(metrics)) {
        const gpuRenderer = own(metrics, 'gpuRenderer');
        if (typeof gpuRenderer === 'string' && own(gpu, 'isHardwareGpu') !== undefined
          && own(gpu, 'isHardwareGpu') !== isHardwareRendererName(gpuRenderer)) {
          errors.push({ code: 'clean-window-invalid', path: 'gpu.isHardwareGpu', message: 'gpu.isHardwareGpu disagrees with the cleanWindow.metrics.gpuRenderer classification' });
        }
        if (own(gpu, 'requireHardwareGpu') !== undefined && own(metrics, 'requireHardwareGpu') !== undefined
          && own(gpu, 'requireHardwareGpu') !== own(metrics, 'requireHardwareGpu')) {
          errors.push({ code: 'clean-window-invalid', path: 'gpu.requireHardwareGpu', message: 'gpu.requireHardwareGpu disagrees with cleanWindow.metrics.requireHardwareGpu' });
        }
      }
      if (isPlainObject(gpu) && isPlainObject(metrics)
        && typeof own(gpu, 'renderer') === 'string' && typeof own(metrics, 'gpuRenderer') === 'string'
        && own(gpu, 'renderer') !== own(metrics, 'gpuRenderer')) {
        errors.push({ code: 'clean-window-invalid', path: 'gpu.renderer', message: 'gpu.renderer disagrees with cleanWindow.metrics.gpuRenderer' });
      }
    }
    const claimed = own(root, 'cleanWindowClaimed');
    cleanWindowClaimed = claimed === true;
    if (claimed !== undefined && typeof claimed !== 'boolean') {
      errors.push({ code: 'clean-window-invalid', path: 'cleanWindowClaimed', message: `cleanWindowClaimed must be a boolean when present (got ${formatValue(claimed)})` });
    } else if (claimed !== undefined && claimed !== cleanWindowValid) {
      errors.push({ code: 'clean-window-invalid', path: 'cleanWindowClaimed', message: 'cleanWindowClaimed disagrees with the evaluated cleanWindow block' });
    }
  } else {
    const claimed = own(root, 'cleanWindowClaimed');
    cleanWindowClaimed = claimed === true;
    if (claimed !== undefined && typeof claimed !== 'boolean') {
      errors.push({ code: 'clean-window-invalid', path: 'cleanWindowClaimed', message: `cleanWindowClaimed must be a boolean when present (got ${formatValue(claimed)})` });
    }
    cleanWindowValid = cleanWindowClaimed;
  }

  const comparison = own(root, 'comparison');
  const comparisonValid = isPlainObject(comparison) && own(comparison, 'valid') === true;
  const comparisonWindowValid = isPlainObject(comparison) && own(comparison, 'windowValid') === true;
  const hasEnoughPairs = isPlainObject(comparison) && own(comparison, 'hasEnoughPairs') === true;
  const expectedComparisonWindowValid = cleanWindowValid && comparisonValid && hasEnoughPairs;
  if (isPlainObject(comparison)) {
    if (typeof own(comparison, 'windowValid') !== 'boolean') {
      errors.push({ code: 'window-valid-mismatch', path: 'comparison.windowValid', message: `comparison.windowValid must be a boolean (got ${formatValue(own(comparison, 'windowValid'))})` });
    } else if (own(comparison, 'windowValid') !== expectedComparisonWindowValid) {
      errors.push({ code: 'window-valid-mismatch', path: 'comparison.windowValid', message: `comparison.windowValid=${own(comparison, 'windowValid')} disagrees with the recomputed claim ${expectedComparisonWindowValid} (clean window AND comparison validity AND enough pairs)` });
    }
  }
  const expectedTopWindowValid = reportValid === true && cleanWindowValid && expectedComparisonWindowValid;

  const unmeasured = own(root, 'unmeasuredPhases');
  if (kind === 'hardware-measure' && unmeasured !== undefined) {
    if (!deepEqual(unmeasured, executed.unmeasuredPhases)) {
      errors.push({ code: 'unmeasured-phases-mismatch', path: 'unmeasuredPhases', message: `unmeasuredPhases ${formatValue(unmeasured)} disagrees with the phases no executed run measured (${formatValue(executed.unmeasuredPhases)})` });
    }
  }
  if (!expectedComparisonWindowValid && comparisonWindowValid === false && isPlainObject(comparison)) {
    warnings.push({ code: 'abba-reference-only', path: 'comparison.windowValid', message: 'reference-only: the ABBA numbers are retained but no clean-window claim is made' });
  }

  return {
    expectedTopWindowValid,
    abba: {
      present: true,
      arms: scheduleInfo.arms,
      pairs: scheduleInfo.pairs,
      seed: scheduleInfo.seed,
      plannedCount: scheduleInfo.plannedCount,
      executedCount: executed.present ? executed.runs.length : 0,
      orderOk: scheduleInfo.orderOk,
      measuredPhaseSamples: executed.measuredPhaseSamples,
      unmeasuredPhases: executed.unmeasuredPhases.slice(),
      comparisonWindowValid: comparisonInfo.windowValidClaimed,
    },
    unmeasuredPhases: executed.unmeasuredPhases.slice(),
  };
}

function validateSampleReport(root, errors) {
  if (own(root, 'pass') !== true) {
    errors.push({ code: 'verdict-not-passed', path: 'pass', message: `sample report pass must be true for its timings to be trusted (got ${formatValue(own(root, 'pass'))}); a failed boot's timings are never paired` });
  }
  if (own(root, 'ok') !== undefined && own(root, 'ok') !== own(root, 'pass')) {
    errors.push({ code: 'verdict-not-passed', path: 'ok', message: `sample report ok ${formatValue(own(root, 'ok'))} disagrees with pass ${formatValue(own(root, 'pass'))}` });
  }
  const diagnostics = own(root, 'diagnostics');
  const diagTimings = isPlainObject(diagnostics) ? own(diagnostics, 'timings') : undefined;
  const timings = own(root, 'timings') !== undefined ? own(root, 'timings') : diagTimings;
  const timingsDetail = {};
  let measuredCount = 0;
  if (timings === undefined || timings === null) {
    errors.push({ code: 'timing-block-missing', path: 'timings', message: 'sample report carries no timings block; phase timings cannot be fabricated' });
  } else {
    timingsBlockProblems(timings, 'timings', 'timing-value-invalid', errors);
    for (const field of FINAL_FORM_PERF_PHASE_FIELDS) {
      const ms = measuredPhaseMs(timings, field);
      timingsDetail[field] = { measured: ms !== null, ms };
      if (ms !== null) measuredCount += 1;
    }
    if (isPlainObject(timings) && isPlainObject(diagTimings) && own(root, 'timings') !== undefined) {
      for (const key of TIMING_KEYS) {
        if (!hasOwn(timings, key) || !hasOwn(diagTimings, key)) continue;
        if (!deepEqual(timings[key], diagTimings[key])) {
          errors.push({ code: 'timing-conflict', path: `diagnostics.timings.${key}`, message: `diagnostics.timings.${key} ${formatValue(diagTimings[key])} disagrees with timings.${key} ${formatValue(timings[key])}` });
        }
      }
    }
  }
  const phaseTimings = own(root, 'phaseTimings');
  if (phaseTimings !== undefined && isPlainObject(phaseTimings) && isPlainObject(timings)) {
    const objectPhaseMap = [
      ['frameMs', 'frameMs'],
      ['layoutMs', 'layoutMs'],
      ['planMs', 'planMs'],
      ['glUploadMs', 'glUploadMs'],
      ['drawMs', 'drawMs'],
      ['backdropMs', 'backdropMs'],
      ['wallToSettledMs', 'wallToSettled'],
    ];
    for (const [summaryKey, timingKey] of objectPhaseMap) {
      const summary = phaseTimings[summaryKey];
      if (summary === undefined) continue;
      const ms = measuredPhaseMs(timings, timingKey);
      if (!isPlainObject(summary)) {
        errors.push({ code: 'timing-conflict', path: `phaseTimings.${summaryKey}`, message: `phaseTimings.${summaryKey} must be a {ms, measured} object` });
        continue;
      }
      if (own(summary, 'measured') !== (ms !== null) || own(summary, 'ms') !== ms) {
        errors.push({ code: 'timing-conflict', path: `phaseTimings.${summaryKey}`, message: `phaseTimings.${summaryKey} {ms: ${formatValue(own(summary, 'ms'))}, measured: ${formatValue(own(summary, 'measured'))}} disagrees with timings.${timingKey} (${formatValue(ms)}); honest nulls must stay null with measured=false` });
      }
    }
    if (phaseTimings.buildMs !== undefined) {
      const buildMs = isFiniteNonNegative(timings.buildMs) ? timings.buildMs : null;
      if (phaseTimings.buildMs !== buildMs) {
        errors.push({ code: 'timing-conflict', path: 'phaseTimings.buildMs', message: `phaseTimings.buildMs ${formatValue(phaseTimings.buildMs)} disagrees with timings.buildMs ${formatValue(buildMs)}` });
      }
    }
    if (phaseTimings.layoutRan !== undefined) {
      const layoutRan = typeof timings.layoutRan === 'boolean' ? timings.layoutRan : null;
      if (phaseTimings.layoutRan !== layoutRan) {
        errors.push({ code: 'timing-conflict', path: 'phaseTimings.layoutRan', message: `phaseTimings.layoutRan ${formatValue(phaseTimings.layoutRan)} disagrees with timings.layoutRan ${formatValue(layoutRan)}` });
      }
    }
    const frameMs = measuredPhaseMs(timings, 'frameMs');
    const shareChecks = [
      ['layoutShareOfFramePct', 'layoutMs'],
      ['drawShareOfFramePct', 'drawMs'],
      ['planShareOfFramePct', 'planMs'],
      ['glUploadShareOfFramePct', 'glUploadMs'],
      ['backdropShareOfFramePct', 'backdropMs'],
    ];
    for (const [shareKey, timingKey] of shareChecks) {
      if (phaseTimings[shareKey] === undefined) continue;
      const numerator = measuredPhaseMs(timings, timingKey);
      const expectedShare = numerator !== null && frameMs !== null && frameMs > 0
        ? (numerator / frameMs) * 100
        : null;
      const reportedShare = phaseTimings[shareKey];
      const matches = expectedShare === null
        ? reportedShare === null
        : statMatches(reportedShare, expectedShare);
      if (!matches) {
        errors.push({ code: 'timing-conflict', path: `phaseTimings.${shareKey}`, message: `phaseTimings.${shareKey} ${formatValue(reportedShare)} disagrees with the recomputed share ${formatValue(expectedShare)}` });
      }
    }
  }
  const unmeasuredPhases = FINAL_FORM_PERF_PHASE_FIELDS
    .filter((field) => timingsDetail[field] && !timingsDetail[field].measured);
  return {
    expectedTopWindowValid: false,
    timings: timingsDetail,
    measuredPhaseCount: measuredCount,
    unmeasuredPhases,
  };
}

function validateFinalFormGateReport(root, errors) {
  if (own(root, 'schemaVersion') !== 1) {
    errors.push({ code: 'schema-version-mismatch', path: 'schemaVersion', message: `schemaVersion must be 1 for ${FINAL_FORM_PERF_SCHEMAS.finalFormGate} (got ${formatValue(own(root, 'schemaVersion'))})` });
  }
  if (own(root, 'pass') !== true || own(root, 'ok') !== true) {
    errors.push({ code: 'verdict-not-passed', path: 'pass', message: `final-form gate pass/ok must both be true for a trusted report (got pass=${formatValue(own(root, 'pass'))}, ok=${formatValue(own(root, 'ok'))})` });
  }
  const checks = own(root, 'checks');
  const failedFromChecks = [];
  if (!isPlainObject(checks)) {
    errors.push({ code: 'final-form-checks-invalid', path: 'checks', message: 'checks must be a plain object keyed by the canonical final-form check ids' });
  } else {
    for (const key of Object.keys(checks)) {
      if (!FINAL_FORM_GATE_CHECK_IDS.includes(key)) {
        errors.push({ code: 'final-form-checks-invalid', path: `checks.${key}`, message: `checks has unknown check id ${formatValue(key)}` });
      }
    }
    for (const id of FINAL_FORM_GATE_CHECK_IDS) {
      const check = checks[id];
      const checkPath = `checks.${id}`;
      if (!isPlainObject(check)) {
        errors.push({ code: 'final-form-checks-invalid', path: checkPath, message: `${checkPath} is missing or not a plain object` });
        failedFromChecks.push(id);
        continue;
      }
      if (own(check, 'id') !== id) {
        errors.push({ code: 'final-form-checks-invalid', path: `${checkPath}.id`, message: `${checkPath}.id must be ${formatValue(id)} (got ${formatValue(own(check, 'id'))})` });
      }
      if (typeof own(check, 'pass') !== 'boolean') {
        errors.push({ code: 'final-form-checks-invalid', path: `${checkPath}.pass`, message: `${checkPath}.pass must be a boolean (got ${formatValue(own(check, 'pass'))})` });
        failedFromChecks.push(id);
        continue;
      }
      if (own(check, 'status') !== undefined && own(check, 'status') !== 'evaluated') {
        errors.push({ code: 'final-form-checks-invalid', path: `${checkPath}.status`, message: `${checkPath}.status must be 'evaluated' when present (got ${formatValue(own(check, 'status'))}); a skipped check cannot support a pass` });
      }
      const checkReasons = own(check, 'reasons');
      if (!safeIsArray(checkReasons) || checkReasons.some((reason) => typeof reason !== 'string')) {
        errors.push({ code: 'final-form-checks-invalid', path: `${checkPath}.reasons`, message: `${checkPath}.reasons must be an array of strings` });
      }
      if (own(check, 'pass') === true && safeIsArray(checkReasons) && checkReasons.length > 0) {
        errors.push({ code: 'final-form-checks-invalid', path: `${checkPath}.reasons`, message: `${checkPath} passes but carries ${checkReasons.length} reason(s); a passing check must carry none` });
      }
      if (own(check, 'pass') !== true) failedFromChecks.push(id);
    }
  }
  const failedChecks = own(root, 'failedChecks');
  if (!safeIsArray(failedChecks) || failedChecks.some((entry) => typeof entry !== 'string')) {
    errors.push({ code: 'final-form-failed-checks-mismatch', path: 'failedChecks', message: 'failedChecks must be an array of check-id strings' });
  } else {
    const seen = new Set();
    for (const entry of failedChecks) {
      if (seen.has(entry)) {
        errors.push({ code: 'final-form-failed-checks-mismatch', path: 'failedChecks', message: `failedChecks contains duplicate ${formatValue(entry)}` });
      }
      seen.add(entry);
    }
    const expected = FINAL_FORM_GATE_CHECK_IDS.filter((id) => failedFromChecks.includes(id));
    if (!deepEqual(failedChecks, expected)) {
      errors.push({ code: 'final-form-failed-checks-mismatch', path: 'failedChecks', message: `failedChecks ${formatValue(failedChecks)} disagrees with the failing checks recomputed from checks (${formatValue(expected)})` });
    }
  }
  const reasons = own(root, 'reasons');
  if (!safeIsArray(reasons) || reasons.some((reason) => typeof reason !== 'string')) {
    errors.push({ code: 'final-form-reasons-mismatch', path: 'reasons', message: 'reasons must be an array of strings' });
  } else if (own(root, 'pass') === true && reasons.length !== 0) {
    errors.push({ code: 'final-form-reasons-mismatch', path: 'reasons', message: `a passing final-form report must carry reasons: [] (got ${reasons.length} reason(s))` });
  }
  if (!isPlainObject(own(root, 'thresholds'))) {
    errors.push({ code: 'final-form-checks-invalid', path: 'thresholds', message: 'thresholds must be a plain object recording the thresholds that were applied' });
  }
  return { expectedTopWindowValid: false };
}

/**
 * Validate a final-form structured perf report. Never throws.
 *
 * @param {*} report  Parsed structured report (plain JSON data expected).
 * @returns {{
 *   valid: boolean,
 *   schema: string|null,
 *   kind: 'sample'|'hardware-measure'|'abba-dual'|'final-form-gate'|'unknown',
 *   windowValid: boolean,
 *   perfClaim: boolean,
 *   claimedWindowValid: boolean|null,
 *   claimedPerfClaim: boolean|null,
 *   errors: Array<{code: string, path: string, message: string}>,
 *   warnings: Array<{code: string, path: string, message: string}>,
 *   abba: null|object,
 *   timings: null|object,
 *   unmeasuredPhases: string[],
 * }}
 * `valid` means form-valid, verdict-passed and claim-coherent with zero
 * errors (warnings allowed). Reported `windowValid`/`perfClaim` are the
 * effective recomputed claims: false unless the enclosing evidence proves
 * them and the whole report is error-free.
 */
export function validateFinalFormPerfReport(report) {
  const errors = [];
  const warnings = [];
  const snapshot = cloneEvidence(report);
  if (snapshot.problems.length > 0) {
    errors.push({
      code: 'report-malformed',
      path: 'report',
      message: `report is not clean plain JSON data (${snapshot.problems.length} problem(s)); first: ${snapshot.problems[0]}`,
    });
  }
  const root = snapshot.value;
  const base = {
    valid: false,
    schema: null,
    kind: 'unknown',
    windowValid: false,
    perfClaim: false,
    claimedWindowValid: null,
    claimedPerfClaim: null,
    errors,
    warnings,
    abba: null,
    timings: null,
    unmeasuredPhases: [],
  };
  if (!isPlainObject(root)) {
    errors.push({ code: 'report-not-object', path: 'report', message: `report must be a plain object (got ${formatValue(root)})` });
    return deepFreeze(base);
  }

  const schemaValue = own(root, 'schema');
  const schema = typeof schemaValue === 'string' ? schemaValue : null;
  base.schema = schema;
  if (schema === null) {
    errors.push({ code: 'report-schema-missing', path: 'schema', message: `schema is missing or not a string (got ${formatValue(schemaValue)})` });
  }
  const kind = schema !== null && SCHEMA_KIND.has(schema) ? SCHEMA_KIND.get(schema) : 'unknown';
  base.kind = kind;
  if (kind === 'unknown' && schema !== null) {
    errors.push({
      code: 'report-schema-unknown',
      path: 'schema',
      message: `unrecognized report schema ${formatValue(schema)} (allowed: ${[...SCHEMA_KIND.keys()].join(', ')})`,
    });
  }

  const claims = checkClaimFields(root, kind, errors);
  base.claimedWindowValid = claims.claimedWindowValid;
  base.claimedPerfClaim = claims.claimedPerfClaim;

  let expectedTopWindowValid = false;
  if (kind === 'sample') {
    const sampleResult = validateSampleReport(root, errors);
    base.timings = sampleResult.timings;
    base.unmeasuredPhases = sampleResult.unmeasuredPhases;
    if (sampleResult.measuredPhaseCount === 0 && isPlainObject(own(root, 'timings'))) {
      warnings.push({ code: 'timings-all-unmeasured', path: 'timings', message: 'every phase timing is honest null; the report carries no measured phase evidence' });
    }
  } else if (kind === 'hardware-measure' || kind === 'abba-dual') {
    const abbaResult = validateAbbaReport(root, kind, errors, warnings);
    expectedTopWindowValid = abbaResult.expectedTopWindowValid;
    base.abba = abbaResult.abba;
    base.unmeasuredPhases = abbaResult.unmeasuredPhases;
    if (claims.claimedWindowValid !== null && claims.claimedWindowValid !== expectedTopWindowValid) {
      errors.push({
        code: 'window-valid-mismatch',
        path: 'windowValid',
        message: `self-declared windowValid=${claims.claimedWindowValid} disagrees with the recomputed claim ${expectedTopWindowValid} (self-declared and measured evidence are AND-ed; neither can wash the other green)`,
      });
    }
    if (claims.claimedPerfClaim !== null && claims.claimedPerfClaim !== expectedTopWindowValid) {
      errors.push({
        code: 'perf-claim-mismatch',
        path: 'perfClaim',
        message: `self-declared perfClaim=${claims.claimedPerfClaim} disagrees with the recomputed claim ${expectedTopWindowValid}; a perf claim requires a proven clean window`,
      });
    }
  } else if (kind === 'final-form-gate') {
    validateFinalFormGateReport(root, errors);
  }

  base.valid = errors.length === 0;
  base.windowValid = expectedTopWindowValid && base.valid;
  base.perfClaim = (kind === 'hardware-measure' || kind === 'abba-dual')
    ? base.windowValid
    : false;
  return deepFreeze(base);
}
