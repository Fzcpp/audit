// M344: M2 formal-gate cold-deck timing arm harness (pure Node, fail-closed).
//
// Scope: the cold-deck trajectory (title -> deck, clickSel `[data-action="play"]`
// -> `#screen-deck`, see tools/bench-baseline/page-hooks.mjs BLOCK_SPECS) measured
// on two arms -- the audit engine arm ('audit', a timing arm only; the retired
// opt-in bundle arm no longer exists) and the native (original Chrome) arm --
// under the docs/06 caliber:
//   - dual caliber, never mixed: peak frameMs (caliber A) and click-to-settled
//     wall clock wallToSettled (caliber B, >=3 clean rAF + gl.finish checkpoint,
//     click -> settled), plus syncMs / rowT disclosure (SS2.3/SS3 trap #7/#8);
//   - interval ruling on worst = max(median, p95): frameMs target 20 / upper 25,
//     wallToSettled target 40 / upper 50 (SS2.3). worst <= target -> target-pass;
//     target < worst <= upper -> upper-edge (needs explicit upper-edge-pass with
//     approver + decision ref); worst > upper -> no-go, never accepted;
//   - strict ABBA interleaving per SS4.4 (per-pair fresh context on the real
//     driver), native arm n >= max(8, ceil(nPairs / 2)) -- never a single shot;
//   - clean-window outerMeta (SS4.3, 27 required fields) is consumed as raw
//     evidence: every field is type/value checked like the M2 formal schema
//     (bool fields strictly boolean, foreignAccountingConsistent /
//     preLockProbeRequired strictly true, counts non-negative integers,
//     postSlotsBeforeRelease / outerLockMissingCount === 0, probe shapes), then
//     recomputed via perf-gate evaluateCleanWindow. Self-reported windowValid /
//     exclusiveWindow are ANDed with the recomputation: a false or non-boolean
//     self-report is a hard conflict, and a self-reported windowValid===true
//     contradicted by recomputation is a hard conflict.
//
// Honesty boundaries:
//   - This module is pure Node statistics/validation. It never launches a
//     browser; the browser driver below is an interface whose real wiring
//     (Playwright launch + page-hooks install) is supplied by the caller and
//     was NOT exercised here. Numbers produced without a windowValid=true
//     outerMeta are diagnostic only and ok stays false.
//   - Statistics are computed on unrounded values; rounding a boundary value
//     (e.g. 25.0004 -> 25) must never flip a ruling, so no roundTo is applied
//     before classification. Quantiles use linear interpolation
//     (PERCENTILE.INC, same caliber as bench-baseline stats.quantile).
//   - Every input record is snapshotted exactly once (own properties only,
//     camelCase keys only). Inherited properties, snake_case aliases, values
//     behind throwing getters, NaN/Infinity and string numbers are all treated
//     as missing/invalid and fail closed -- never coerced, never trusted.
//     Snapshots refuse nesting deeper than MAX_SNAPSHOT_DEPTH (64, same as the
//     M2 formal schema) as a structured failure instead of recursing until the
//     stack overflows.
//   - No wallMs/cap window is ever accepted as wallToSettled; a sample without
//     a settled wallToSettled value is excluded and breaks ok.

import { evaluateCleanWindow } from '../../src/perf-gate/window-validator.mjs';
import { M1_FORMAL_REQUIRED_OUTER_META_FIELDS } from '../m1/formal-gate-schema.mjs';

export const COLD_DECK_SCHEMA_VERSION = 'audit-m2-cold-deck-timing/1';
export const COLD_DECK_BLOCK = 'cold-deck';
export const COLD_DECK_ARMS = Object.freeze(['audit', 'native']);
export const COLD_DECK_MIN_PER_ARM = 8;
export const COLD_DECK_MIN_NATIVE = 8;
export const COLD_DECK_DEFAULT_MAX_LOAD_PCT = 60;

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

export const COLD_DECK_THRESHOLDS = deepFreeze({
  frameMs: { target: 20, upper: 25 },
  wallToSettled: { target: 40, upper: 50 },
});

export const COLD_DECK_INTERVAL_ZONES = Object.freeze({
  targetPass: 'target-pass',
  upperEdge: 'upper-edge',
  noGo: 'no-go',
});

// The 27 SS4.3 outerMeta evidence fields, single-sourced from the M1 formal
// schema so the cold-deck arm can never drift from the clean-window wrapper.
export const COLD_DECK_REQUIRED_OUTER_META_FIELDS = Object.freeze([
  ...M1_FORMAL_REQUIRED_OUTER_META_FIELDS,
]);

// Trajectory spec, aligned with bench-baseline page-hooks BLOCK_SPECS.cold-deck.
export const COLD_DECK_TRAJECTORY = deepFreeze({
  block: COLD_DECK_BLOCK,
  clickSel: '[data-action="play"]',
  targetSel: '#screen-deck',
  targetScreen: 'deck',
  capFrames: 60,
  capMs: 2400,
  settle: {
    // SS2.3 settled endpoint: business assertion true + box within 0.5px +
    // >=3 clean rAF with no new layout / re-bake, then one gl.finish().
    minCleanRaf: 3,
    glFinishCheckpoint: true,
  },
  arms: COLD_DECK_ARMS,
});

// ---------------------------------------------------------------------------
// Safe single-read accessors (own properties only; getters read exactly once)
// ---------------------------------------------------------------------------

const READ_FAILED = Symbol('cold-deck-read-failed');

function hasOwn(obj, key) {
  try {
    return Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

function safeGet(obj, key) {
  try {
    return obj[key];
  } catch {
    return READ_FAILED;
  }
}

function ownProp(obj, key) {
  if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) return undefined;
  if (!hasOwn(obj, key)) return undefined;
  return safeGet(obj, key);
}

function isPlainObject(value) {
  try {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  } catch {
    return false;
  }
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegativeFinite(value) {
  return isFiniteNumber(value) && value >= 0;
}

function normZero(value) {
  return value === 0 ? 0 : value;
}

function safeShow(value) {
  try {
    return String(value);
  } catch {
    return '[unprintable]';
  }
}

const MAX_SNAPSHOT_DEPTH = 64;

// Deep plain snapshot for outerMeta evidence: copies own enumerable data from
// plain objects/arrays exactly once per key; any throwing getter marks the
// subtree unreadable, and nesting beyond MAX_SNAPSHOT_DEPTH fails closed
// instead of overflowing the stack. Returns { value, ok, reason? }.
function snapshotPlain(value, seen = new Set(), depth = 0) {
  if (value === null || typeof value !== 'object') {
    return { value, ok: true };
  }
  if (depth > MAX_SNAPSHOT_DEPTH) return { value: null, ok: false, reason: 'too-deep' };
  if (seen.has(value)) return { value: null, ok: false, reason: 'circular' };
  seen.add(value);
  try {
    let isArr;
    try {
      isArr = Array.isArray(value);
    } catch {
      return { value: null, ok: false, reason: 'unreadable' };
    }
    if (isArr) {
      const out = [];
      let len;
      try {
        len = value.length;
      } catch {
        return { value: null, ok: false, reason: 'unreadable' };
      }
      if (typeof len !== 'number' || !Number.isInteger(len) || len < 0) {
        return { value: null, ok: false, reason: 'invalid-length' };
      }
      for (let i = 0; i < len; i += 1) {
        const item = safeGet(value, i);
        if (item === READ_FAILED) return { value: null, ok: false, reason: 'unreadable' };
        const sub = snapshotPlain(item, seen, depth + 1);
        if (!sub.ok) return sub;
        out.push(sub.value);
      }
      return { value: out, ok: true };
    }
    const out = {};
    let keys;
    try {
      keys = Object.keys(value);
    } catch {
      return { value: null, ok: false, reason: 'unreadable' };
    }
    for (const key of keys) {
      const item = safeGet(value, key);
      if (item === READ_FAILED) return { value: null, ok: false, reason: 'unreadable' };
      const sub = snapshotPlain(item, seen, depth + 1);
      if (!sub.ok) return sub;
      // defineProperty (not assignment) so a '__proto__' key stays inert data.
      Object.defineProperty(out, key, {
        value: sub.value, enumerable: true, writable: true, configurable: true,
      });
    }
    return { value: out, ok: true };
  } finally {
    seen.delete(value);
  }
}

// ---------------------------------------------------------------------------
// Statistics (strict: finite numbers only, no coercion, unrounded results)
// ---------------------------------------------------------------------------

function snapshotFiniteValues(values, name) {
  if (!Array.isArray(values)) throw new TypeError(`${name} must be an array`);
  const out = [];
  for (let i = 0; i < values.length; i += 1) {
    const v = safeGet(values, i);
    if (v === READ_FAILED || !isFiniteNumber(v)) {
      throw new TypeError(`${name}[${i}] must be a finite number, got ${v === READ_FAILED ? '[unreadable]' : safeShow(v)}`);
    }
    out.push(normZero(v));
  }
  return out;
}

function quantileOf(sorted, q) {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/**
 * median/p95/min/max/mean/worst for one metric. Empty input yields all-null
 * statistics (never 0-as-data); worst = max(median, p95).
 */
export function summarizeColdDeckMetric(values) {
  const vals = snapshotFiniteValues(values, 'values');
  if (!vals.length) {
    return { n: 0, median: null, p95: null, min: null, max: null, mean: null, worst: null };
  }
  const sorted = vals.slice().sort((a, b) => a - b);
  const median = quantileOf(sorted, 0.5);
  const p95 = quantileOf(sorted, 0.95);
  const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
  return {
    n: vals.length,
    median,
    p95,
    min: sorted[0],
    max: sorted[sorted.length - 1],
    mean,
    worst: Math.max(median, p95),
  };
}

// ---------------------------------------------------------------------------
// Thresholds: tighten-only resolution (custom values may only get stricter)
// ---------------------------------------------------------------------------

function resolveMetricThreshold(metric, raw) {
  const def = COLD_DECK_THRESHOLDS[metric];
  const defaults = { target: def.target, upper: def.upper };
  if (raw === undefined) return { applied: defaults, clamped: false };
  if (!isPlainObject(raw)) return { applied: defaults, clamped: true };
  const rawTarget = ownProp(raw, 'target');
  const rawUpper = ownProp(raw, 'upper');
  let clamped = false;
  let target = def.target;
  let upper = def.upper;
  if (rawTarget !== undefined) {
    if (isFiniteNumber(rawTarget) && rawTarget > 0) {
      target = Math.min(def.target, rawTarget);
      if (target !== rawTarget) clamped = true;
    } else clamped = true;
  }
  if (rawUpper !== undefined) {
    if (isFiniteNumber(rawUpper) && rawUpper > 0) {
      upper = Math.min(def.upper, rawUpper);
      if (upper !== rawUpper) clamped = true;
    } else clamped = true;
  }
  if (!(target > 0 && upper > target)) {
    // A tightening that collapses the interval falls back to the defaults.
    return { applied: defaults, clamped: true };
  }
  return { applied: { target, upper }, clamped };
}

export function resolveColdDeckThresholds(rawInput) {
  const raw = isPlainObject(rawInput) ? rawInput : {};
  const frame = resolveMetricThreshold('frameMs', ownProp(raw, 'frameMs'));
  const wall = resolveMetricThreshold('wallToSettled', ownProp(raw, 'wallToSettled'));
  const clampedKeys = [];
  if (frame.clamped) clampedKeys.push('frameMs');
  if (wall.clamped) clampedKeys.push('wallToSettled');
  return deepFreeze({
    thresholds: { frameMs: frame.applied, wallToSettled: wall.applied },
    clampedKeys,
  });
}

export function classifyColdDeckZone(worst, metric) {
  if (!Object.prototype.hasOwnProperty.call(COLD_DECK_THRESHOLDS, metric)) {
    throw new RangeError(`unknown cold-deck metric: ${safeShow(metric)}`);
  }
  if (!isFiniteNumber(worst)) {
    throw new TypeError(`worst must be a finite number, got ${safeShow(worst)}`);
  }
  const { target, upper } = COLD_DECK_THRESHOLDS[metric];
  if (worst <= target) return COLD_DECK_INTERVAL_ZONES.targetPass;
  if (worst <= upper) return COLD_DECK_INTERVAL_ZONES.upperEdge;
  return COLD_DECK_INTERVAL_ZONES.noGo;
}

function validApproval(section) {
  if (!isPlainObject(section)) return { ok: false, approvedBy: null, decisionRef: null };
  const approvedBy = ownProp(section, 'approvedBy');
  const decisionRef = ownProp(section, 'decisionRef');
  const ok = typeof approvedBy === 'string' && approvedBy.trim().length > 0
    && typeof decisionRef === 'string' && decisionRef.trim().length > 0;
  return {
    ok,
    approvedBy: typeof approvedBy === 'string' ? approvedBy : null,
    decisionRef: typeof decisionRef === 'string' ? decisionRef : null,
  };
}

/**
 * Build the SS2.3 interval ruling input for one arm's distributions.
 * distributions: { frameMs: {median, p95}, wallToSettled: {median, p95} }
 * options: { approvals: {frameMs:{approvedBy,decisionRef}, wallToSettled:{...}},
 *            thresholds: tighten-only override }
 * Pure and fail-closed: missing/non-finite statistics rule 'invalid' and are
 * never accepted; an upper-edge zone without a complete approval is rejected.
 */
export function buildColdDeckIntervalRuling(distributions, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const { thresholds, clampedKeys } = resolveColdDeckThresholds(ownProp(opts, 'thresholds'));
  const approvals = ownProp(opts, 'approvals');
  const dist = isPlainObject(distributions) ? distributions : {};
  const ruling = {};
  let acceptedAll = true;
  const problems = [];
  for (const metric of ['frameMs', 'wallToSettled']) {
    const { target, upper } = thresholds[metric];
    const section = ownProp(dist, metric);
    const median = isPlainObject(section) ? ownProp(section, 'median') : undefined;
    const p95 = isPlainObject(section) ? ownProp(section, 'p95') : undefined;
    const approval = validApproval(isPlainObject(approvals) ? ownProp(approvals, metric) : undefined);
    let entry;
    if (!isFiniteNumber(median) || !isFiniteNumber(p95)) {
      entry = {
        zone: null, status: 'invalid', worst: null, median: null, p95: null,
        target, upper, upperEdgePass: false,
        approvedBy: approval.approvedBy, decisionRef: approval.decisionRef,
        accepted: false,
        reason: 'missing-or-nonfinite-statistics',
      };
      problems.push(`${metric}: missing-or-nonfinite-statistics`);
    } else {
      const worst = Math.max(median, p95);
      const zone = worst <= target
        ? COLD_DECK_INTERVAL_ZONES.targetPass
        : worst <= upper
          ? COLD_DECK_INTERVAL_ZONES.upperEdge
          : COLD_DECK_INTERVAL_ZONES.noGo;
      const accepted = zone === COLD_DECK_INTERVAL_ZONES.targetPass
        ? true
        : zone === COLD_DECK_INTERVAL_ZONES.upperEdge
          ? approval.ok
          : false;
      entry = {
        zone,
        status: accepted ? 'pass' : zone === COLD_DECK_INTERVAL_ZONES.upperEdge ? 'upper-edge-not-approved' : 'no-go',
        worst, median, p95, target, upper,
        upperEdgePass: zone === COLD_DECK_INTERVAL_ZONES.upperEdge && approval.ok,
        approvedBy: approval.approvedBy, decisionRef: approval.decisionRef,
        accepted,
        reason: accepted ? 'ok' : zone === COLD_DECK_INTERVAL_ZONES.upperEdge ? 'upper-edge-not-approved' : 'no-go',
      };
      if (!accepted) problems.push(`${metric}: ${entry.reason} (worst=${worst}, zone=${zone})`);
    }
    if (!entry.accepted) acceptedAll = false;
    ruling[metric] = entry;
  }
  return deepFreeze({
    thresholds,
    clampedThresholdKeys: clampedKeys.slice(),
    frameMs: ruling.frameMs,
    wallToSettled: ruling.wallToSettled,
    accepted: acceptedAll,
    problems,
  });
}

// ---------------------------------------------------------------------------
// ABBA sequence (SS4.4): per 4-run superblock ABBA then BAAB (A=audit, B=native)
// ---------------------------------------------------------------------------

export function expectedColdDeckOrder(runCount) {
  const n = Number.isInteger(runCount) && runCount >= 0 ? runCount : -1;
  if (n < 0) throw new RangeError(`runCount must be a non-negative integer, got ${safeShow(runCount)}`);
  const out = [];
  for (let base = 0; base < n; base += 4) {
    const pattern = ((base / 4) % 2 === 0)
      ? ['audit', 'native', 'native', 'audit']
      : ['native', 'audit', 'audit', 'native'];
    for (let i = 0; i < 4 && base + i < n; i += 1) out.push(pattern[i]);
  }
  return out;
}

/**
 * Validate kept samples against the strict ABBA order + pair completeness.
 * Samples carry {arm, pairIndex, runOrder}; pair k must occupy runOrder
 * positions 2k and 2k+1 (adjacent, fresh context per run on the driver).
 */
export function validateColdDeckAbba(samples, options = {}) {
  const list = Array.isArray(samples) ? samples : [];
  const requireRunOrder = !isPlainObject(options) || ownProp(options, 'requireRunOrder') !== false;
  const problems = [];
  const byPair = new Map();
  const seenOrder = new Set();
  let pairs = 0;
  for (const s of list) {
    const arm = isPlainObject(s) ? ownProp(s, 'arm') : undefined;
    const pairIndex = isPlainObject(s) ? ownProp(s, 'pairIndex') : undefined;
    const runOrder = isPlainObject(s) ? ownProp(s, 'runOrder') : undefined;
    if (!COLD_DECK_ARMS.includes(arm)) { problems.push(`invalid-arm:${safeShow(arm)}`); continue; }
    if (!Number.isInteger(pairIndex) || pairIndex < 0) { problems.push(`invalid-pairIndex:${safeShow(pairIndex)}`); continue; }
    if (!byPair.has(pairIndex)) byPair.set(pairIndex, {});
    const slot = byPair.get(pairIndex);
    if (slot[arm] !== undefined) problems.push(`pair ${pairIndex}: duplicate arm ${arm}`);
    slot[arm] = s;
    if (requireRunOrder) {
      if (!Number.isInteger(runOrder) || runOrder < 0) {
        problems.push(`missing-runOrder arm=${arm} pair=${pairIndex}`);
      } else if (seenOrder.has(runOrder)) {
        problems.push(`duplicate-runOrder:${runOrder}`);
      } else {
        seenOrder.add(runOrder);
      }
    }
  }
  const pairKeys = [...byPair.keys()].sort((a, b) => a - b);
  pairs = pairKeys.length;
  for (let i = 0; i < pairKeys.length; i += 1) {
    if (pairKeys[i] !== i) problems.push(`pairIndex gap: expected ${i}, got ${pairKeys[i]}`);
    const slot = byPair.get(pairKeys[i]);
    if (slot.audit === undefined || slot.native === undefined) {
      problems.push(`pair ${pairKeys[i]} incomplete (audit=${slot.audit !== undefined}, native=${slot.native !== undefined})`);
    }
  }
  let orderOk = true;
  let actualOrder = null;
  if (requireRunOrder && list.length > 0) {
    const sorted = list.slice().sort((a, b) => {
      const ra = ownProp(a, 'runOrder');
      const rb = ownProp(b, 'runOrder');
      return (Number.isInteger(ra) ? ra : 0) - (Number.isInteger(rb) ? rb : 0);
    });
    actualOrder = sorted.map((s) => ownProp(s, 'arm'));
    const expected = expectedColdDeckOrder(sorted.length);
    for (let i = 0; i < expected.length; i += 1) {
      if (actualOrder[i] !== expected[i]) {
        orderOk = false;
        problems.push(`abba order mismatch at seq ${i}: got ${safeShow(actualOrder[i])}, expected ${expected[i]}`);
        break;
      }
    }
    // Pair adjacency: the two runs of pair k sit at seq 2k and 2k+1.
    sorted.forEach((s, seq) => {
      const pairIndex = ownProp(s, 'pairIndex');
      if (Number.isInteger(pairIndex) && Math.floor(seq / 2) !== pairIndex) {
        orderOk = false;
        problems.push(`pair ${pairIndex} not adjacent at seq ${seq}`);
      }
    });
  } else if (requireRunOrder) {
    orderOk = false;
    problems.push('no samples to validate ABBA order against');
  }
  return deepFreeze({
    ok: problems.length === 0 && orderOk,
    orderOk,
    pairs,
    actualOrder,
    expectedOrder: actualOrder ? expectedColdDeckOrder(actualOrder.length) : null,
    problems,
  });
}

// ---------------------------------------------------------------------------
// Sample partitioning (mirrors bench-baseline aggregate.partitionSamples rules,
// plus settled/wall/sync/rowT completeness for the cold-deck arm)
// ---------------------------------------------------------------------------

function resolveMaxLoadPct(raw) {
  if (isNonNegativeFinite(raw)) return Math.min(raw, COLD_DECK_DEFAULT_MAX_LOAD_PCT);
  return COLD_DECK_DEFAULT_MAX_LOAD_PCT;
}

function snapshotSample(record) {
  // Returns {snap} with every field read exactly once, or {unreadable:[keys]}.
  const unreadable = [];
  const read = (key) => {
    const v = ownProp(record, key);
    if (v === READ_FAILED) unreadable.push(key);
    return v;
  };
  const peakRaw = read('peak');
  let peakFrameMs;
  if (isPlainObject(peakRaw)) {
    peakFrameMs = ownProp(peakRaw, 'frameMs');
    if (peakFrameMs === READ_FAILED) {
      unreadable.push('peak.frameMs');
      peakFrameMs = undefined;
    }
  }
  const snap = {
    arm: read('arm'),
    pairIndex: read('pairIndex'),
    runOrder: read('runOrder'),
    sampleId: read('sampleId'),
    block: read('block'),
    syncMs: read('syncMs'),
    rowT: read('rowT'),
    wallToSettled: read('wallToSettled'),
    assertOk: read('assertOk'),
    targetVisibleEnd: read('targetVisibleEnd'),
    settled: read('settled'),
    cappedOut: read('cappedOut'),
    excluded: read('excluded'),
    excludeReason: read('excludeReason'),
    loadPct: read('loadPct'),
    frameMs: peakFrameMs,
  };
  return unreadable.length ? { unreadable } : { snap };
}

/**
 * Split raw trajectory records into kept sanitized copies and excluded entries
 * with machine-readable reasons. Kept copies are fresh plain objects holding
 * only the snapshotted primitives, so later mutation of the input (or a
 * getter that changes its answer) cannot alter a computed report.
 */
export function partitionColdDeckSamples(samples, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const maxLoadPct = resolveMaxLoadPct(ownProp(opts, 'maxLoadPct'));
  const list = Array.isArray(samples) ? samples : null;
  const kept = [];
  const excluded = [];
  if (!list) {
    return deepFreeze({ kept, excluded: [{ index: -1, sampleId: null, arm: null, reasons: ['samples-not-an-array'] }], maxLoadPct });
  }
  for (let index = 0; index < list.length; index += 1) {
    const record = safeGet(list, index);
    const reasons = [];
    let sampleId = null;
    let armLabel = null;
    if (record === READ_FAILED || !isPlainObject(record)) {
      excluded.push({ index, sampleId: null, arm: null, reasons: ['record-not-object-or-unreadable'] });
      continue;
    }
    const { snap, unreadable } = snapshotSample(record);
    if (unreadable) {
      excluded.push({ index, sampleId: null, arm: null, reasons: [`unreadable:${unreadable.join(',')}`] });
      continue;
    }
    sampleId = typeof snap.sampleId === 'string' ? snap.sampleId : null;
    armLabel = COLD_DECK_ARMS.includes(snap.arm) ? snap.arm : null;
    if (snap.block !== COLD_DECK_BLOCK) reasons.push(`unknown-block:${safeShow(snap.block)}`);
    if (!armLabel) reasons.push(`unknown-arm:${safeShow(snap.arm)}`);
    if (snap.excluded === true) reasons.push(`explicit-excluded:${typeof snap.excludeReason === 'string' ? snap.excludeReason : 'unspecified'}`);
    if (snap.assertOk !== true) reasons.push('assertOk-false');
    if (snap.targetVisibleEnd !== true) reasons.push('targetVisibleEnd-false');
    if (snap.settled !== true) reasons.push('not-settled');
    if (snap.cappedOut === true) reasons.push('capped-out');
    if (!isNonNegativeFinite(snap.frameMs)) reasons.push('peak-frameMs-missing-or-invalid');
    if (!isNonNegativeFinite(snap.wallToSettled)) reasons.push('wallToSettled-missing-or-invalid');
    if (!isNonNegativeFinite(snap.syncMs)) reasons.push('syncMs-missing-or-invalid');
    if (!isNonNegativeFinite(snap.rowT)) reasons.push('rowT-missing-or-invalid');
    const loadPct = snap.loadPct;
    if (loadPct !== null && loadPct !== undefined) {
      if (!isNonNegativeFinite(loadPct)) reasons.push('loadPct-invalid');
      else if (loadPct >= maxLoadPct) reasons.push(`loadPct>=${maxLoadPct}`);
    }
    if (reasons.length) {
      excluded.push({ index, sampleId, arm: armLabel, reasons });
    } else {
      kept.push({
        index,
        arm: snap.arm,
        pairIndex: snap.pairIndex,
        runOrder: snap.runOrder,
        sampleId,
        block: COLD_DECK_BLOCK,
        frameMs: normZero(snap.frameMs),
        syncMs: normZero(snap.syncMs),
        rowT: normZero(snap.rowT),
        wallToSettled: normZero(snap.wallToSettled),
        loadPct: isNonNegativeFinite(loadPct) ? normZero(loadPct) : null,
      });
    }
  }
  return deepFreeze({ kept, excluded, maxLoadPct });
}

function pairedStats(kept, valueOf) {
  const byPair = new Map();
  for (const s of kept) {
    if (!Number.isInteger(s.pairIndex) || s.pairIndex < 0) continue;
    if (!byPair.has(s.pairIndex)) byPair.set(s.pairIndex, {});
    byPair.get(s.pairIndex)[s.arm] = s;
  }
  const diffs = [];
  const ratios = [];
  let winsAudit = 0;
  let winsNative = 0;
  let ties = 0;
  for (const slot of byPair.values()) {
    if (!slot.audit || !slot.native) continue;
    const a = valueOf(slot.audit);
    const b = valueOf(slot.native);
    diffs.push(a - b);
    if (b !== 0) ratios.push(a / b);
    if (a < b) winsAudit += 1;
    else if (a > b) winsNative += 1;
    else ties += 1;
  }
  // SS4.4 requires the paired sample interval next to the median and win rate:
  // bench-baseline stats.pairedRatioSummary reports minRatio/maxRatio, so the
  // paired diffs carry the matching minDiff/maxDiff (unrounded, like every
  // other statistic in this module).
  const diffSummary = diffs.length ? summarizeColdDeckMetric(diffs) : null;
  const ratioSummary = ratios.length ? summarizeColdDeckMetric(ratios) : null;
  return {
    n: diffs.length,
    medianDiff: diffSummary ? diffSummary.median : null,
    minDiff: diffSummary ? diffSummary.min : null,
    maxDiff: diffSummary ? diffSummary.max : null,
    medianRatio: ratioSummary ? ratioSummary.median : null,
    minRatio: ratioSummary ? ratioSummary.min : null,
    maxRatio: ratioSummary ? ratioSummary.max : null,
    ratioN: ratios.length,
    winsAudit,
    winsNative,
    ties,
  };
}

// ---------------------------------------------------------------------------
// outerMeta consumption (SS4.3): structure + recomputation, never self-trust
// ---------------------------------------------------------------------------

const OUTER_META_REQUIRED_SET = new Set(COLD_DECK_REQUIRED_OUTER_META_FIELDS);
const SAMPLE_COUNT_BLOCKS = Object.freeze(['cold-deck', 'cold-battle', 'steady-deck', 'steady-battle']);
const OUTER_META_OPTIONAL_FIELDS = Object.freeze([
  'inLockPostDriftRatio',
  'outerPostDriftRatio',
  'postDriftRatio',
  'lockHeldThroughoutOuterRun',
  'windowValid',
  'exclusiveWindow',
]);
// Same field classes as M339 tools/m2/formal-gate-schema.mjs validateOuterMeta.
const OUTER_META_BOOLEAN_FIELDS = Object.freeze([
  'drainTimedOut',
  'lockCreatedByWrapper',
  'lockReleased',
  'lockExistsAfterRelease',
  'contextTrackingValid',
  'functionalPass',
  'probesPass',
  'allLoadsOk',
]);
const OUTER_META_REQUIRED_TRUE_FIELDS = Object.freeze([
  'foreignAccountingConsistent',
  'preLockProbeRequired',
]);
const OUTER_META_STRICT_TRUE_BOOLEAN_FIELDS = Object.freeze(['probesPass', 'allLoadsOk']);
const OUTER_META_COUNT_FIELDS = Object.freeze([
  'slotsBeforeLock',
  'preSlotsBeforeLock',
  'preChromeCount',
  'postChromeCount',
  'lockMissingDuringRunCount',
  'foreignChromeMax',
  'scriptExitCode',
  'pageErrorsTotal',
  'contextsOpenAtEnd',
  'openContextsAfterClose',
  'contextLeakMax',
]);
const OUTER_META_ZERO_COUNT_FIELDS = Object.freeze([
  'postSlotsBeforeRelease',
  'outerLockMissingCount',
]);
const OUTER_META_DRIFT_FIELDS = Object.freeze([
  'inLockPostDriftRatio',
  'outerPostDriftRatio',
]);

function isNonNegativeInteger(value) {
  return isFiniteNumber(value) && Number.isInteger(value) && value >= 0;
}

function describeValue(value) {
  if (value === READ_FAILED) return '[unreadable]';
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'number') return Number.isNaN(value) ? 'NaN' : String(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function validateProbeShape(probes, key, problems, { requirePass, requireMaxDeviationPct = false } = {}) {
  const path = `outerMeta.probes.${key}`;
  if (!hasOwn(probes, key)) {
    problems.push(`${path} missing: required probe evidence`);
    return;
  }
  const probe = ownProp(probes, key);
  if (!isPlainObject(probe)) {
    problems.push(`${path} must be an object, got ${describeValue(probe)}`);
    return;
  }
  if (requirePass || hasOwn(probe, 'pass')) {
    const pass = hasOwn(probe, 'pass') ? ownProp(probe, 'pass') : undefined;
    if (typeof pass !== 'boolean') {
      problems.push(`${path}.pass must be boolean, got ${describeValue(pass)}`);
    }
  }
  if (requireMaxDeviationPct) {
    const maxDeviationPct = hasOwn(probe, 'maxDeviationPct') ? ownProp(probe, 'maxDeviationPct') : undefined;
    if (!isFiniteNumber(maxDeviationPct)) {
      problems.push(`${path}.maxDeviationPct must be a finite number, got ${describeValue(maxDeviationPct)}`);
    }
  }
  const ratioValues = hasOwn(probe, 'ratioValues') ? ownProp(probe, 'ratioValues') : undefined;
  if (!Array.isArray(ratioValues)) {
    problems.push(`${path}.ratioValues must be a non-empty finite-number array, got ${describeValue(ratioValues)}`);
    return;
  }
  if (ratioValues.length === 0) {
    problems.push(`${path}.ratioValues must not be empty`);
    return;
  }
  for (let i = 0; i < ratioValues.length; i += 1) {
    const r = ownProp(ratioValues, i);
    if (!isFiniteNumber(r)) {
      problems.push(`${path}.ratioValues[${i}] must be a finite number, got ${describeValue(r)}`);
      return;
    }
  }
}

function validateOuterMetaShape(snapshot, problems, sampleCountProblems, expectedColdSamples) {
  for (const field of OUTER_META_BOOLEAN_FIELDS) {
    if (!hasOwn(snapshot, field)) continue;
    const v = ownProp(snapshot, field);
    if (typeof v !== 'boolean') {
      problems.push(`outerMeta.${field} must be boolean, got ${describeValue(v)}`);
    } else if (OUTER_META_STRICT_TRUE_BOOLEAN_FIELDS.includes(field) && v !== true) {
      problems.push(`outerMeta.${field} must be true, got false`);
    }
  }
  for (const field of OUTER_META_REQUIRED_TRUE_FIELDS) {
    if (!hasOwn(snapshot, field)) continue;
    const v = ownProp(snapshot, field);
    if (typeof v !== 'boolean') {
      problems.push(`outerMeta.${field} must be boolean, got ${describeValue(v)}`);
    } else if (v !== true) {
      problems.push(`outerMeta.${field} must be true, got false`);
    }
  }
  for (const field of OUTER_META_COUNT_FIELDS) {
    if (!hasOwn(snapshot, field)) continue;
    const v = ownProp(snapshot, field);
    if (!isNonNegativeInteger(v)) {
      problems.push(`outerMeta.${field} must be a non-negative integer, got ${describeValue(v)}`);
    }
  }
  for (const field of OUTER_META_ZERO_COUNT_FIELDS) {
    if (!hasOwn(snapshot, field)) continue;
    const v = ownProp(snapshot, field);
    if (!isNonNegativeInteger(v)) {
      problems.push(`outerMeta.${field} must be a non-negative integer, got ${describeValue(v)}`);
    } else if (v !== 0) {
      problems.push(`outerMeta.${field} must be 0, got ${v}`);
    }
  }
  if (hasOwn(snapshot, 'maxLoadPctObserved')) {
    const v = ownProp(snapshot, 'maxLoadPctObserved');
    if (!isNonNegativeFinite(v)) {
      problems.push(`outerMeta.maxLoadPctObserved must be a non-negative finite number, got ${describeValue(v)}`);
    }
  }
  for (const field of ['lockHeldThroughout', 'lockHeldThroughoutOuterRun']) {
    if (!hasOwn(snapshot, field)) continue;
    const v = ownProp(snapshot, field);
    if (typeof v !== 'boolean') {
      problems.push(`outerMeta.${field} must be boolean, got ${describeValue(v)}`);
    }
  }
  const driftValid = {};
  for (const field of ['postDriftRatio', ...OUTER_META_DRIFT_FIELDS]) {
    if (!hasOwn(snapshot, field)) { driftValid[field] = false; continue; }
    const v = ownProp(snapshot, field);
    if (isFiniteNumber(v) && v > 0) {
      driftValid[field] = true;
    } else {
      driftValid[field] = false;
      problems.push(`outerMeta.${field} must be a positive finite number, got ${describeValue(v)}`);
    }
  }
  if (!driftValid.postDriftRatio) {
    for (const field of OUTER_META_DRIFT_FIELDS) {
      if (!hasOwn(snapshot, field)) problems.push(`outerMeta.${field} missing (or postDriftRatio)`);
    }
  }
  if (!hasOwn(snapshot, 'sampleCounts')) {
    sampleCountProblems.push('sampleCounts.cold-deck missing-or-invalid');
  } else {
    const counts = ownProp(snapshot, 'sampleCounts');
    if (!isPlainObject(counts)) {
      sampleCountProblems.push(`sampleCounts must be an object, got ${describeValue(counts)}`);
    } else {
      for (const block of SAMPLE_COUNT_BLOCKS) {
        const v = hasOwn(counts, block) ? ownProp(counts, block) : undefined;
        if (!isNonNegativeInteger(v)) {
          sampleCountProblems.push(`sampleCounts.${block} must be a non-negative integer, got ${describeValue(v)}`);
        }
      }
      const coldCount = hasOwn(counts, 'cold-deck') ? ownProp(counts, 'cold-deck') : undefined;
      if (isNonNegativeInteger(coldCount) && expectedColdSamples !== undefined && coldCount !== expectedColdSamples) {
        sampleCountProblems.push(`sampleCounts.cold-deck=${coldCount} != expectedColdSamples=${safeShow(expectedColdSamples)}`);
      }
    }
  }
  if (hasOwn(snapshot, 'probes')) {
    const probes = ownProp(snapshot, 'probes');
    if (!isPlainObject(probes)) {
      problems.push(`outerMeta.probes must be an object, got ${describeValue(probes)}`);
    } else {
      validateProbeShape(probes, 'preWindow', problems, { requirePass: true });
      validateProbeShape(probes, 'postWindow', problems, { requirePass: true });
      validateProbeShape(probes, 'preLock', problems, { requirePass: false, requireMaxDeviationPct: true });
    }
  }
}

/**
 * Validate a clean-window outerMeta for the cold-deck arm.
 * - All 27 required fields must be present as own properties (single-read
 *   snapshot; a throwing getter, a cycle or nesting deeper than
 *   MAX_SNAPSHOT_DEPTH is a structural failure, never an exception).
 * - Every field is type/value checked like the M2 formal schema
 *   (formal-gate-schema.mjs validateOuterMeta): 8 boolean fields strictly
 *   boolean, foreignAccountingConsistent / preLockProbeRequired strictly true,
 *   count fields non-negative integers, postSlotsBeforeRelease /
 *   outerLockMissingCount exactly 0, maxLoadPctObserved non-negative finite,
 *   post-drift ratios positive finite, sampleCounts four-block non-negative
 *   integers, and probe shapes (preWindow/postWindow pass + ratioValues,
 *   preLock pass/maxDeviationPct/ratioValues). Any mismatch is a problem and
 *   makes structOk/windowValid false.
 * - sampleCounts['cold-deck'] must equal options.expectedColdSamples when given.
 * - windowValid / exclusiveWindow are recomputed with evaluateCleanWindow on
 *   the snapshot and ANDed with structural validity and with any self-reported
 *   windowValid / exclusiveWindow boolean in outerMeta (M339 semantics): a
 *   self-reported false or non-boolean rejects the window and records a
 *   self-report problem; a self-reported windowValid===true contradicted by
 *   recomputation is a 'self-report-conflict' problem.
 */
export function validateColdDeckOuterMeta(outerMeta, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const problems = [];
  const missingFields = [];
  const snapshotFailures = [];
  if (!isPlainObject(outerMeta)) {
    return deepFreeze({
      structOk: false, windowValid: false, exclusiveWindow: false,
      failedChecks: ['outerMeta-not-object'], checks: {},
      missingFields: COLD_DECK_REQUIRED_OUTER_META_FIELDS.slice(),
      snapshotFailures: ['outerMeta-not-object'],
      problems: ['outerMeta-not-object'],
    });
  }
  const present = new Set();
  const snapshot = {};
  for (const field of COLD_DECK_REQUIRED_OUTER_META_FIELDS) {
    if (!hasOwn(outerMeta, field)) missingFields.push(field);
  }
  // Optional evidence: drift ratios and lockHeldThroughoutOuterRun are read by
  // evaluateCleanWindow; windowValid/exclusiveWindow are the wrapper's
  // self-report and must be snapshotted once like every other own field.
  for (const field of [...COLD_DECK_REQUIRED_OUTER_META_FIELDS, ...OUTER_META_OPTIONAL_FIELDS]) {
    if (!hasOwn(outerMeta, field)) continue;
    present.add(field);
    const raw = safeGet(outerMeta, field);
    if (raw === READ_FAILED) {
      snapshotFailures.push(`${field}:unreadable`);
      if (OUTER_META_REQUIRED_SET.has(field)) missingFields.push(field);
      continue;
    }
    const sub = snapshotPlain(raw, new Set(), 0);
    if (!sub.ok) {
      snapshotFailures.push(`${field}:${sub.reason || 'unreadable'}`);
      if (OUTER_META_REQUIRED_SET.has(field)) missingFields.push(field);
      continue;
    }
    Object.defineProperty(snapshot, field, {
      value: sub.value, enumerable: true, writable: true, configurable: true,
    });
  }
  if (missingFields.length) problems.push(`missing-fields:${missingFields.join(',')}`);
  if (snapshotFailures.length) problems.push(`snapshot-failed:${snapshotFailures.join(',')}`);

  const shapeProblems = [];
  const sampleCountProblems = [];
  validateOuterMetaShape(snapshot, shapeProblems, sampleCountProblems, ownProp(opts, 'expectedColdSamples'));
  for (const p of shapeProblems) problems.push(p);
  for (const p of sampleCountProblems) problems.push(p);

  let recomputed = { windowValid: false, exclusiveWindow: false, failedChecks: ['recomputation-failed'], checks: {} };
  let recomputationThrew = false;
  try {
    const res = evaluateCleanWindow({ outerMeta: snapshot });
    recomputed = {
      windowValid: res.windowValid === true,
      exclusiveWindow: res.exclusiveWindow === true,
      failedChecks: Array.isArray(res.failedChecks) ? res.failedChecks.slice() : [],
      checks: isPlainObject(res.checks) ? { ...res.checks } : {},
    };
  } catch {
    recomputationThrew = true;
    problems.push('recomputation-threw');
  }
  if (!recomputationThrew && !recomputed.windowValid) {
    problems.push(`recomputation-window-invalid: failedChecks=${recomputed.failedChecks.join(',') || 'unknown'}`);
  }

  const readSelfReport = (field) => {
    if (!present.has(field)) return { reported: false, invalid: false, isFalse: false, value: undefined };
    if (!hasOwn(snapshot, field)) return { reported: true, invalid: true, isFalse: false, value: READ_FAILED };
    const value = ownProp(snapshot, field);
    if (typeof value !== 'boolean') return { reported: true, invalid: true, isFalse: false, value };
    return { reported: true, invalid: false, isFalse: value === false, value };
  };
  const selfWin = readSelfReport('windowValid');
  const selfExcl = readSelfReport('exclusiveWindow');
  let selfReportInvalid = false;
  if (selfWin.reported) {
    if (selfWin.invalid) {
      selfReportInvalid = true;
      problems.push(`self-report-invalid: outerMeta.windowValid must be boolean, got ${describeValue(selfWin.value)}`);
    } else if (selfWin.value === false) {
      problems.push(
        recomputed.windowValid
          ? 'self-report-conflict: outerMeta.windowValid=false contradicts recomputed windowValid=true'
          : 'self-report-conflict: outerMeta.windowValid=false rejects the window (recomputed.windowValid=false)',
      );
    } else if (!recomputed.windowValid) {
      problems.push('self-report-conflict: windowValid=true contradicted by outerMeta recomputation');
    }
  }
  if (selfExcl.reported) {
    if (selfExcl.invalid) {
      selfReportInvalid = true;
      problems.push(`self-report-invalid: outerMeta.exclusiveWindow must be boolean, got ${describeValue(selfExcl.value)}`);
    } else if (selfExcl.value === false) {
      problems.push(
        recomputed.exclusiveWindow
          ? 'self-report-conflict: outerMeta.exclusiveWindow=false contradicts recomputed exclusiveWindow=true'
          : 'self-report-conflict: outerMeta.exclusiveWindow=false rejects the window (recomputed.exclusiveWindow=false)',
      );
    } else if (!recomputed.exclusiveWindow) {
      problems.push('self-report-conflict: exclusiveWindow=true contradicted by outerMeta recomputation');
    }
  }

  const structOk = missingFields.length === 0
    && snapshotFailures.length === 0
    && shapeProblems.length === 0
    && sampleCountProblems.length === 0
    && !selfReportInvalid;
  const exclusiveWindow = structOk
    && recomputed.exclusiveWindow
    && !selfExcl.isFalse
    && !selfExcl.invalid;
  const windowValid = exclusiveWindow
    && recomputed.windowValid
    && !selfWin.isFalse
    && !selfWin.invalid;
  return deepFreeze({
    structOk,
    windowValid,
    exclusiveWindow,
    failedChecks: recomputed.failedChecks,
    checks: recomputed.checks,
    missingFields,
    snapshotFailures,
    problems,
  });
}

// ---------------------------------------------------------------------------
// Top-level report builder
// ---------------------------------------------------------------------------

function armSummary(kept, arm) {
  const list = kept.filter((s) => s.arm === arm);
  const dist = (key) => summarizeColdDeckMetric(list.map((s) => s[key]));
  return {
    n: list.length,
    sampleIds: list.map((s) => s.sampleId),
    frameMs: dist('frameMs'),
    wallToSettled: dist('wallToSettled'),
    syncMs: dist('syncMs'),
    rowT: dist('rowT'),
  };
}

/**
 * Build the cold-deck timing report for the audit + native arms.
 * input: { samples, outerMeta?, approvals?, thresholds?, maxLoadPct?,
 *          requireOuterMeta? (default true), requireRunOrder? (default true),
 *          generatedAt? }
 * ok is true only when: no sample was excluded, both arms reach
 * COLD_DECK_MIN_PER_ARM, native reaches max(8, ceil(nPairs/2)), ABBA order and
 * pair completeness hold, the interval ruling accepts the audit arm, and
 * (when required) outerMeta recomputes to windowValid=true. The returned
 * report is deep-frozen and built entirely from single-read snapshots.
 */
export function buildColdDeckTimingReport(input = {}) {
  const spec = isPlainObject(input) ? input : {};
  const samples = ownProp(spec, 'samples');
  const outerMeta = ownProp(spec, 'outerMeta');
  const requireOuterMeta = ownProp(spec, 'requireOuterMeta') !== false;
  const requireRunOrder = ownProp(spec, 'requireRunOrder') !== false;
  const problems = [];

  const { kept, excluded, maxLoadPct } = partitionColdDeckSamples(samples, {
    maxLoadPct: ownProp(spec, 'maxLoadPct'),
  });
  if (!Array.isArray(samples)) problems.push('samples-not-an-array');
  if (excluded.length) problems.push(`excluded-samples-present:${excluded.length}`);

  const arms = {
    audit: armSummary(kept, 'audit'),
    native: armSummary(kept, 'native'),
  };
  for (const arm of COLD_DECK_ARMS) {
    if (arms[arm].n < COLD_DECK_MIN_PER_ARM) {
      problems.push(`arm ${arm} n=${arms[arm].n} < minimum ${COLD_DECK_MIN_PER_ARM}`);
    }
  }

  const abba = validateColdDeckAbba(kept, { requireRunOrder });
  for (const p of abba.problems) problems.push(`abba: ${p}`);

  const nPairs = abba.pairs;
  const requiredNative = Math.max(COLD_DECK_MIN_NATIVE, Math.ceil(nPairs / 2));
  const nativeCheck = {
    nNative: arms.native.n,
    requiredNative,
    nPairs,
    ok: arms.native.n >= requiredNative,
  };
  if (!nativeCheck.ok) {
    problems.push(`native n=${arms.native.n} < required ${requiredNative} (SS4.4)`);
  }

  const pairs = {
    frameMs: pairedStats(kept, (s) => s.frameMs),
    wallToSettled: pairedStats(kept, (s) => s.wallToSettled),
  };
  if (pairs.frameMs.n !== nPairs) {
    problems.push(`paired frameMs n=${pairs.frameMs.n} != nPairs=${nPairs}`);
  }

  const intervalRuling = buildColdDeckIntervalRuling(
    { frameMs: arms.audit.frameMs, wallToSettled: arms.audit.wallToSettled },
    { approvals: ownProp(spec, 'approvals'), thresholds: ownProp(spec, 'thresholds') },
  );
  for (const p of intervalRuling.problems) problems.push(`interval: ${p}`);

  let outerMetaCheck = null;
  if (outerMeta !== undefined && outerMeta !== null) {
    outerMetaCheck = validateColdDeckOuterMeta(outerMeta, {
      expectedColdSamples: kept.length,
    });
    for (const p of outerMetaCheck.problems) problems.push(`outerMeta: ${p}`);
    if (!outerMetaCheck.windowValid) {
      problems.push(`outerMeta windowValid=false (failedChecks=${outerMetaCheck.failedChecks.join(',') || 'unknown'})`);
    }
  } else if (requireOuterMeta) {
    problems.push('outerMeta-missing: formal cold-deck timing requires clean-window evidence');
  }

  const generatedAt = ownProp(spec, 'generatedAt');
  const ok = problems.length === 0;
  return deepFreeze({
    schemaVersion: COLD_DECK_SCHEMA_VERSION,
    block: COLD_DECK_BLOCK,
    generatedAt: typeof generatedAt === 'string' && generatedAt.length > 0 ? generatedAt : null,
    maxLoadPct,
    totalRecordsInput: Array.isArray(samples) ? samples.length : 0,
    keptSamples: kept.length,
    excludedCount: excluded.length,
    excludedSamples: excluded,
    arms,
    pairs,
    abba,
    nativeCheck,
    intervalRuling,
    outerMetaCheck,
    ok,
    accepted: ok && intervalRuling.accepted,
    problems,
  });
}

// ---------------------------------------------------------------------------
// Browser driver interface (NOT exercised against a real browser here).
// The caller supplies Playwright wiring: newContext() must return a fresh
// context per run (SS4.4) and measure(ctx, step) must return one cold-deck
// trajectory record (page-hooks buildResult shape). Arm/pairIndex/runOrder
// are stamped from the plan, never trusted from the measurement payload.
// ---------------------------------------------------------------------------

export function buildColdDeckRunPlan(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const pairs = ownProp(opts, 'pairs');
  if (!Number.isInteger(pairs) || pairs < 1) {
    throw new RangeError(`pairs must be a positive integer, got ${safeShow(pairs)}`);
  }
  const order = expectedColdDeckOrder(pairs * 2);
  const steps = order.map((arm, seq) => ({
    seq,
    arm,
    pairIndex: Math.floor(seq / 2),
    block: COLD_DECK_BLOCK,
    clickSel: COLD_DECK_TRAJECTORY.clickSel,
    targetSel: COLD_DECK_TRAJECTORY.targetSel,
    freshContext: true,
  }));
  return deepFreeze({ block: COLD_DECK_BLOCK, pairs, steps });
}

export function createColdDeckBrowserDriver(deps) {
  const d = isPlainObject(deps) ? deps : {};
  const newContext = ownProp(d, 'newContext');
  const measure = ownProp(d, 'measure');
  const wired = typeof newContext === 'function' && typeof measure === 'function';
  return Object.freeze({
    wired,
    async runPlan(plan) {
      if (!wired) {
        throw new Error('cold-deck browser driver not wired: supply { newContext, measure } (real browser execution is caller-provided and unverified in pure-Node tests)');
      }
      if (!isPlainObject(plan) || !Array.isArray(plan.steps)) {
        throw new TypeError('plan must be a cold-deck run plan from buildColdDeckRunPlan');
      }
      const records = [];
      for (const step of plan.steps) {
        const ctx = await newContext(step);
        try {
          const raw = await measure(ctx, step);
          records.push({
            ...(isPlainObject(raw) ? raw : {}),
            arm: step.arm,
            pairIndex: step.pairIndex,
            runOrder: step.seq,
            block: COLD_DECK_BLOCK,
          });
        } finally {
          if (ctx && typeof ctx.close === 'function') await ctx.close();
        }
      }
      return records;
    },
  });
}
