/**
 * M30: actual ABBA paired runner (executor for the M16 plan/reducer stub).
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
 * arm count != 2 distinct labels, pairs outside bounds, executor throw or a
 * malformed run record marks the whole run invalid (valid:false,
 * windowValid:false, comparison:null) -- no partial comparison is fabricated.
 *
 * Honesty boundary: this module never launches a browser. The real arm
 * executor (Playwright / sample-runner) is supplied by the caller; numbers
 * only become windowValid when the caller also supplies `windowValid: true`
 * (the clean-window claim from the enclosing harness) AND every scheduled run
 * completed. Otherwise the comparison is reference-only (numbers kept, claim
 * not made). `comparison.formalGate` stays false from the reducer.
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

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function show(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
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
  if (typeof arms[0] !== 'string' || arms[0].length === 0 || typeof arms[1] !== 'string' || arms[1].length === 0) {
    reasons.push('arms must be an array of exactly two non-empty string arm labels');
    return null;
  }
  if (arms[0] === arms[1]) {
    reasons.push(`arms must be two distinct arm labels (both are ${show(arms[0])})`);
    return null;
  }
  return [arms[0], arms[1]];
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
 */
export function buildAbbaPairedSchedule(input = {}) {
  const reasons = [];
  if (!isPlainObject(input)) {
    return invalidSchedule(['input must be a plain object']);
  }
  checkUnknownKeys(input, ABBA_RUNNER_INPUT_KEYS, 'input', reasons);

  const armsRaw = input.arms === undefined ? ABBA_DEFAULT_ARMS : input.arms;
  const arms = validateArms(armsRaw, reasons);
  const pairsRaw = input.pairs === undefined ? ABBA_MIN_PAIRS : input.pairs;
  validatePairs(pairsRaw, reasons);
  const seedRaw = input.seed === undefined ? ABBA_DEFAULT_SEED : input.seed;
  validateSeed(seedRaw, reasons);
  if (input.windowValid !== undefined && typeof input.windowValid !== 'boolean') {
    reasons.push(`windowValid must be a boolean when provided (got ${show(input.windowValid)})`);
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
 * phase-timing allowlist. Absent/null phases are dropped (the reducer then
 * reports them as null / n=0); malformed values and unknown keys fail closed.
 */
function snapshotRunRecord(record) {
  const problems = [];
  const timings = {};
  if (!isPlainObject(record)) {
    return { ok: false, problems: ['executor result must be a plain object { timings }'] };
  }
  checkUnknownKeys(record, ABBA_RUN_RECORD_KEYS, 'executor result', problems);
  const rawTimings = record.timings;
  if (rawTimings === undefined || rawTimings === null) {
    return { ok: problems.length === 0, problems, timings };
  }
  if (!isPlainObject(rawTimings)) {
    problems.push(`timings must be a plain object or null (got ${show(rawTimings)})`);
    return { ok: false, problems, timings };
  }
  checkUnknownKeys(rawTimings, ABBA_TIMINGS_KEYS, 'timings', problems);
  for (const key of ABBA_TIMINGS_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(rawTimings, key)) continue;
    const res = validateTimingValue(key, rawTimings[key]);
    if (!res.ok) {
      problems.push(res.problem);
    } else if (res.value !== UNMEASURED) {
      timings[key] = res.value;
    }
  }
  return { ok: problems.length === 0, problems, timings };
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
 * deps.executeRun: async ({ run, arm, runIndex }) => { timings } -- required;
 *   one call per scheduled run, in schedule order. timings is lastFrame-shaped
 *   phase ms values (missing/null phase = unmeasured).
 * deps.sleep: optional (ms) => Promise; called with each run's deterministic
 *   settleJitterMs BEFORE that run executes (omit/zero jitter -> not called).
 *   Defaults to a real setTimeout; tests inject a no-op.
 *
 * The arm label passed to executeRun is taken from the plan, never from the
 * executor result, so an arm cannot relabel itself. Any invalid input/dep key,
 * executor throw or malformed record fails the whole run closed
 * (valid:false, windowValid:false, comparison:null); no partial comparison is
 * produced. On success `comparison` is the M16 summarizeAbbaComparison output
 * (median p50 + p95 per phase per arm, honest nulls) with minPairs = pairs and
 * windowValid only when the caller claimed windowValid:true.
 */
export async function runAbbaPairedRunner(input = {}, deps = {}) {
  const schedule = buildAbbaPairedSchedule(input);
  if (!schedule.valid) return invalidRunnerResult(schedule.reasons, schedule);

  const depReasons = [];
  if (!isPlainObject(deps)) {
    return invalidRunnerResult(['deps must be a plain object { executeRun, sleep? }'], schedule);
  }
  checkUnknownKeys(deps, ABBA_RUNNER_DEP_KEYS, 'deps', depReasons);
  if (typeof deps.executeRun !== 'function') {
    depReasons.push('deps.executeRun must be a function ({ run, arm, runIndex }) => { timings }');
  }
  if (deps.sleep !== undefined && typeof deps.sleep !== 'function') {
    depReasons.push('deps.sleep must be a function (ms) => Promise when provided');
  }
  if (depReasons.length > 0) return invalidRunnerResult(depReasons, schedule);

  const executeRun = deps.executeRun;
  const sleep = typeof deps.sleep === 'function' ? deps.sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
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
    const snap = snapshotRunRecord(record);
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

  const abbaRuns = executedRuns.map((r) => ({ arm: r.arm, timings: r.timings }));
  const cleanWindowClaimed = input.windowValid === true;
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
    schedule,
    plannedCount: schedule.runs.length,
    executedCount: executedRuns.length,
    executedRuns,
    abbaRuns,
    comparison,
    reasons: outReasons,
  });
}
