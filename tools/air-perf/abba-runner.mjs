/**
 * M30: actual ABBA paired runner (executor for the M16 plan/reducer).
 *
 * Pairs two arms -- the DOM baseline ("orig") and AIR ("air") by default --
 * in a strict A B B A block repeated `pairs` times. `pairs` is the ABBA pair
 * block count n (every block samples each arm twice, so n>=15 yields >=30
 * rounds per arm) and is bounded to [ABBA_MIN_PAIRS=15, ABBA_PAIRS_CAP=1000]
 * so a formal ledger can never be built from a single shot or a truncated
 * fixture. The runner consumes M16's pure plan (`buildAbbaOrder`) and pure
 * reducer (`summarizeAbbaComparison`) without changing their API:
 *
 *   buildAbbaPairedSchedule(input) -> deterministic seeded schedule (pure)
 *   runAbbaPairedRunner(input, deps) -> executes the schedule via an injected
 *       arm executor and reduces the collected runs through the M16 reducer.
 *
 * Segmented metrics are exactly PHASE_TIMING_FIELDS
 * (frameMs/layoutMs/planMs/buildMs/glUploadMs/drawMs/backdropMs/wallToSettled).
 * A phase the executor did not publish (absent/null) stays unmeasured: the
 * reducer keeps it null with n=0 -- never a fabricated 0. Malformed values
 * (wrong type, NaN/Infinity, negative) and unknown keys fail closed.
 *
 * Deterministic seeded scheduling: the arm order is fixed ABBA (no seed can
 * reorder it); the seed (LCG 1664525/1013904223, same constants as the other
 * perf tools) deterministically derives each run's inter-run settle jitter in
 * [0, ABBA_SETTLE_JITTER_CAP_MS]. Same input + seed => identical schedule.
 *
 * Fail-closed: any invalid input, unknown input/dependency/record/timing key,
 * non-plain object (Date/Map/Set/RegExp/class instance/inherited prototype),
 * accessor or symbol key, arm count != 2 distinct labels, pairs outside
 * bounds, executor throw, a malformed run record (including a record without
 * an own `timings` key) or a run with zero measured phase samples across both
 * arms marks the whole run invalid (valid:false, windowValid:false,
 * comparison:null) -- no partial comparison is fabricated. The validated
 * input and the clean-window claim are snapshotted before any async work, so
 * mutating the caller's objects during execution cannot change the outcome.
 *
 * Honesty boundary: this module never launches a browser. The real arm
 * executor (Playwright / sample-runner) is supplied by the caller; numbers
 * only become windowValid when the caller also supplied `windowValid: true`
 * (the clean-window claim from the enclosing harness) AND every scheduled run
 * completed with at least one measured phase sample. Otherwise the comparison
 * is reference-only (numbers kept, claim not made). `comparison.formalGate`
 * stays false from the reducer.
 */

import {
  PHASE_TIMING_FIELDS,
  ABBA_PAIRS_CAP,
  buildAbbaOrder,
  summarizeAbbaComparison,
} from './pure-stats.mjs';

export const ABBA_MIN_PAIRS = 15;
export const ABBA_DEFAULT_SEED = 1592594996;
export const ABBA_SETTLE_JITTER_CAP_MS = 50;
export const ABBA_DEFAULT_ARMS = Object.freeze(['orig', 'air']);

export const ABBA_RUNNER_INPUT_KEYS = Object.freeze(['arms', 'pairs', 'seed', 'windowValid']);
export const ABBA_RUNNER_DEP_KEYS = Object.freeze(['executeRun', 'sleep']);
// `uploadMs` is the alias the reducer (and air-sample-runner) accept for glUploadMs.
export const ABBA_TIMINGS_KEYS = Object.freeze([...PHASE_TIMING_FIELDS, 'layoutRan', 'uploadMs']);
export const ABBA_RUN_RECORD_KEYS = Object.freeze(['timings']);

const UNMEASURED = Symbol('abba-unmeasured');

// Only a plain object -- prototype Object.prototype or null -- is accepted.
// Date/Map/Set/RegExp/class instances/arrays/custom prototypes fail closed.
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

function lcgNext(state) {
  return (Math.imul(state, 1664525) + 1013904223) >>> 0;
}

/**
 * Validate that `obj` is a plain object, reject symbol keys and accessor
 * (getter/setter) keys, and return a shallow null-prototype snapshot of its
 * own enumerable data properties. Any inspection failure (e.g. a Proxy trap)
 * is recorded as a reason and fails closed (returns null); getters are never
 * invoked because accessor descriptors are rejected before any read.
 */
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

function validateArms(arms, reasons) {
  if (!Array.isArray(arms) || arms.length !== 2) {
    reasons.push(`arms must be an array of exactly two non-empty arm labels (got ${show(arms)})`);
    return null;
  }
  let a;
  let b;
  try {
    a = arms[0];
    b = arms[1];
  } catch (err) {
    reasons.push(`arms could not be read: ${err && err.message ? err.message : String(err)}`);
    return null;
  }
  if (typeof a !== 'string' || a.length === 0 || typeof b !== 'string' || b.length === 0) {
    reasons.push('arms must be an array of exactly two non-empty string arm labels');
    return null;
  }
  if (a === b) {
    reasons.push(`arms must be two distinct arm labels (both are ${show(a)})`);
    return null;
  }
  return [a, b];
}

function validatePairs(pairs, reasons) {
  if (!Number.isInteger(pairs) || pairs < ABBA_MIN_PAIRS || pairs > ABBA_PAIRS_CAP) {
    reasons.push(`pairs (ABBA pair blocks; each arm is sampled 2*pairs times) must be an integer in [${ABBA_MIN_PAIRS}, ${ABBA_PAIRS_CAP}] (n>=${ABBA_MIN_PAIRS} required; got ${show(pairs)})`);
    return false;
  }
  return true;
}

function validateSeed(seed, reasons) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
    reasons.push(`seed must be an unsigned 32-bit integer in [0, 4294967295] (got ${show(seed)})`);
    return false;
  }
  return true;
}

function invalidSchedule(reasons) {
  return deepFreeze({
    valid: false,
    reasons: reasons.slice(),
    arms: null,
    pairs: null,
    seed: null,
    windowValid: false,
    block: null,
    order: [],
    runs: [],
  });
}

/**
 * M30: build the deterministic ABBA schedule for a paired run.
 * Input keys are exactly ABBA_RUNNER_INPUT_KEYS; unknown keys fail closed.
 * Defaults: arms ['orig','air'], pairs 15, seed 1592594996.
 * Returns a deep-frozen object; `runs[i]` is
 * `{ runIndex, pairIndex, positionInBlock, arm, settleJitterMs }` and
 * `runs[].arm` follows the M16 buildAbbaOrder order exactly (A B B A per pair).
 * `windowValid` snapshots the validated caller clean-window claim (true only
 * when the caller supplied boolean true), so mutating the caller's input
 * object after this call cannot change the claim during async execution.
 */
export function buildAbbaPairedSchedule(input = {}) {
  const reasons = [];
  const snap = snapshotPlainObject(input, 'input', reasons);
  if (snap === null) return invalidSchedule(reasons);
  checkUnknownKeys(snap, ABBA_RUNNER_INPUT_KEYS, 'input', reasons);

  const armsRaw = snap.arms === undefined ? ABBA_DEFAULT_ARMS : snap.arms;
  const arms = validateArms(armsRaw, reasons);
  const pairsRaw = snap.pairs === undefined ? ABBA_MIN_PAIRS : snap.pairs;
  validatePairs(pairsRaw, reasons);
  const seedRaw = snap.seed === undefined ? ABBA_DEFAULT_SEED : snap.seed;
  validateSeed(seedRaw, reasons);
  const windowValidRaw = snap.windowValid;
  if (windowValidRaw !== undefined && typeof windowValidRaw !== 'boolean') {
    reasons.push(`windowValid must be a boolean when provided (got ${show(windowValidRaw)})`);
  }
  if (reasons.length > 0) return invalidSchedule(reasons);

  const plan = buildAbbaOrder(arms, pairsRaw);
  if (!plan.valid) return invalidSchedule(plan.reasons.slice());

  let state = seedRaw >>> 0;
  const runs = [];
  let runIndex = 0;
  for (let pairIndex = 0; pairIndex < pairsRaw; pairIndex += 1) {
    for (let positionInBlock = 0; positionInBlock < 4; positionInBlock += 1) {
      state = lcgNext(state);
      const settleJitterMs = state % (ABBA_SETTLE_JITTER_CAP_MS + 1);
      runs.push({
        runIndex,
        pairIndex,
        positionInBlock,
        arm: plan.order[runIndex],
        settleJitterMs,
      });
      runIndex += 1;
    }
  }

  return deepFreeze({
    valid: true,
    reasons: [],
    arms: arms.slice(),
    pairs: pairsRaw,
    seed: seedRaw,
    windowValid: windowValidRaw === true,
    block: [arms[0], arms[1], arms[1], arms[0]],
    order: plan.order.slice(),
    runs,
  });
}

function validateTimingValue(key, value) {
  if (value === null || value === undefined) return { ok: true, value: UNMEASURED };
  if (key === 'layoutRan') {
    if (typeof value === 'boolean') return { ok: true, value };
    return { ok: false, problem: `timings.layoutRan must be a boolean or null (got ${show(value)})` };
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return { ok: false, problem: `timings.${key} must be a finite number >= 0 or null (unmeasured), got ${show(value)}` };
  }
  return { ok: true, value };
}

/**
 * Validate + snapshot one executor record and sanitize its timings to the
 * phase-timing allowlist. The record must be a plain object with an own
 * `timings` key; `timings` must be a plain object or explicit `null` (an
 * explicitly all-unmeasured run -- the runner still fails closed if no phase
 * sample was measured across the whole run). Absent/null phases are dropped
 * (the reducer then reports them as null / n=0); malformed values, non-plain
 * objects, accessor/symbol keys and unknown keys fail closed. Never throws:
 * inspection failures are reported as problems.
 */
function snapshotRunRecord(record) {
  const problems = [];
  const timings = {};
  const rec = snapshotPlainObject(record, 'executor result', problems);
  if (rec === null) return { ok: false, problems, timings };
  checkUnknownKeys(rec, ABBA_RUN_RECORD_KEYS, 'executor result', problems);
  if (!Object.prototype.hasOwnProperty.call(rec, 'timings')) {
    problems.push('executor result must have an own `timings` property ({ timings }); use timings: null only for an explicitly all-unmeasured run');
    return { ok: false, problems, timings };
  }
  const rawTimings = rec.timings;
  if (rawTimings === null) {
    return { ok: problems.length === 0, problems, timings };
  }
  const tim = snapshotPlainObject(rawTimings, 'timings', problems);
  if (tim === null) return { ok: false, problems, timings };
  checkUnknownKeys(tim, ABBA_TIMINGS_KEYS, 'timings', problems);
  for (const key of ABBA_TIMINGS_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(tim, key)) continue;
    const res = validateTimingValue(key, tim[key]);
    if (!res.ok) {
      problems.push(res.problem);
    } else if (res.value !== UNMEASURED) {
      timings[key] = res.value;
    }
  }
  return { ok: problems.length === 0, problems, timings };
}

// Count measured phase timing samples across all executed runs. Only the 8
// PHASE_TIMING_FIELDS count (`uploadMs` aliases glUploadMs); `layoutRan` is a
// boolean flag, not a phase timing, so it does not count as a sample.
function countMeasuredPhaseSamples(executedRuns) {
  let count = 0;
  for (const run of executedRuns) {
    for (const field of PHASE_TIMING_FIELDS) {
      if (field === 'glUploadMs') {
        if (run.timings.glUploadMs !== undefined || run.timings.uploadMs !== undefined) count += 1;
      } else if (run.timings[field] !== undefined) {
        count += 1;
      }
    }
  }
  return count;
}

function invalidRunnerResult(reasons, schedule = null, extra = {}) {
  return deepFreeze({
    valid: false,
    windowValid: false,
    schedule,
    plannedCount: schedule ? schedule.runs.length : 0,
    executedCount: 0,
    executedRuns: [],
    abbaRuns: [],
    comparison: null,
    reasons: reasons.slice(),
    ...extra,
  });
}

/**
 * M30: execute a paired ABBA run and reduce it with the M16 reducer.
 *
 * input: validated exactly like buildAbbaPairedSchedule (arms/pairs/seed/windowValid).
 * The input is snapshotted before any async work; the clean-window claim comes
 * from `schedule.windowValid` (never re-read from the mutable caller object).
 * deps.executeRun: async ({ run, arm, runIndex }) => { timings } -- required;
 *   one call per scheduled run, in schedule order. timings is lastFrame-shaped
 *   phase ms values (missing/null phase = unmeasured).
 * deps.sleep: optional (ms) => Promise; called with each run's deterministic
 *   settleJitterMs BEFORE that run executes (omit/zero jitter -> not called).
 *   Defaults to a real setTimeout; tests inject a no-op.
 *
 * The arm label passed to executeRun is taken from the plan, never from the
 * executor result, so an arm cannot relabel itself. Any invalid input/dep key,
 * executor throw, malformed record or a run with zero measured phase samples
 * across both arms fails the whole run closed (valid:false, windowValid:false,
 * comparison:null); no partial comparison is produced. On success `comparison`
 * is the M16 summarizeAbbaComparison output (median p50 + p95 per phase per
 * arm, honest nulls) with minPairs = pairs and windowValid only when the
 * caller claimed windowValid:true.
 */
export async function runAbbaPairedRunner(input = {}, deps = {}) {
  const schedule = buildAbbaPairedSchedule(input);
  if (!schedule.valid) return invalidRunnerResult(schedule.reasons, schedule);

  const depReasons = [];
  const depSnap = snapshotPlainObject(deps, 'deps', depReasons);
  if (depSnap === null) return invalidRunnerResult(depReasons, schedule);
  checkUnknownKeys(depSnap, ABBA_RUNNER_DEP_KEYS, 'deps', depReasons);
  const executeRun = depSnap.executeRun;
  const sleepDep = depSnap.sleep;
  if (typeof executeRun !== 'function') {
    depReasons.push('deps.executeRun must be a function ({ run, arm, runIndex }) => { timings }');
  }
  if (sleepDep !== undefined && typeof sleepDep !== 'function') {
    depReasons.push('deps.sleep must be a function (ms) => Promise when provided');
  }
  if (depReasons.length > 0) return invalidRunnerResult(depReasons, schedule);

  const sleep = typeof sleepDep === 'function' ? sleepDep : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const reasons = [];
  const executedRuns = [];

  for (const run of schedule.runs) {
    if (run.settleJitterMs > 0) await sleep(run.settleJitterMs);
    let record;
    try {
      record = await executeRun({ run, arm: run.arm, runIndex: run.runIndex });
    } catch (err) {
      reasons.push(`run ${run.runIndex} (arm ${show(run.arm)}) executor threw: ${err && err.message ? err.message : String(err)}`);
      break;
    }
    let snap;
    try {
      snap = snapshotRunRecord(record);
    } catch (err) {
      reasons.push(`run ${run.runIndex} (arm ${show(run.arm)}): record could not be snapshotted: ${err && err.message ? err.message : String(err)}`);
      break;
    }
    if (!snap.ok) {
      for (const p of snap.problems) reasons.push(`run ${run.runIndex} (arm ${show(run.arm)}): ${p}`);
      break;
    }
    executedRuns.push({ runIndex: run.runIndex, pairIndex: run.pairIndex, arm: run.arm, timings: snap.timings });
  }

  if (reasons.length > 0 || executedRuns.length !== schedule.runs.length) {
    if (reasons.length === 0) reasons.push(`executed ${executedRuns.length} of ${schedule.runs.length} planned runs`);
    return invalidRunnerResult(reasons, schedule, {
      executedCount: executedRuns.length,
      executedRuns: executedRuns.map((r) => ({ ...r, timings: { ...r.timings } })),
    });
  }

  const measuredPhaseSamples = countMeasuredPhaseSamples(executedRuns);
  if (measuredPhaseSamples === 0) {
    return invalidRunnerResult(
      ['zero measured phase samples across both arms: no phase timing was published, so an all-unmeasured comparison would be meaningless'],
      schedule,
      {
        executedCount: executedRuns.length,
        executedRuns: executedRuns.map((r) => ({ ...r, timings: { ...r.timings } })),
      },
    );
  }

  const abbaRuns = executedRuns.map((r) => ({ arm: r.arm, timings: r.timings }));
  const cleanWindowClaimed = schedule.windowValid === true;
  const comparison = summarizeAbbaComparison(abbaRuns, {
    windowValid: cleanWindowClaimed,
    minPairs: schedule.pairs,
  });
  const valid = comparison.valid === true && comparison.hasEnoughPairs === true;
  const windowValid = valid && comparison.windowValid === true;
  const outReasons = [];
  if (!cleanWindowClaimed) outReasons.push('reference-only: caller windowValid is not true (clean-window claim not made)');

  return deepFreeze({
    valid,
    windowValid,
    cleanWindowClaimed,
    measuredPhaseSamples,
    schedule,
    plannedCount: schedule.runs.length,
    executedCount: executedRuns.length,
    executedRuns,
    abbaRuns,
    comparison,
    reasons: outReasons,
  });
}
