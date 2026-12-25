// M340 M2 circuit-breaker negative drill (docs/06 §8 / §8.2).
//
// What this pins down, end to end, in pure Node (no browser by default):
//   1. A deliberately failing component records L3 fallbacks with a
//      forced reason code; the 6th event inside the 1000ms sliding
//      window pins it to L3 (L3_PIN_THRESHOLD=5, events > 5), events
//      1..5 never pin, and events spread outside the window never pin.
//   2. While pinned, further updates make ZERO further IR attempts:
//      neither runtime.slotUpdates (L1 writes) nor tierController.
//      recordTier is invoked — every update is answered
//      blocked/circuit-open instead. The guard is a counting wrapper
//      around the real TierController, so a drill that "forgot" to
//      check the pin would move the counter and fail.
//   3. Offscreen / dispose (detach) unpins and clears the window;
//      remounting recovers normal L1 routing.
//   4. tierCounts / fallbackEventsByReason are emitted from the real
//      createMetrics() snapshot, never recomputed by hand.
//   5. O(|changed slots|) probe evidence: 0 / 100 / 1000 changed slots
//      against a 2048-slot layout. The PRIMARY evidence is the
//      deterministic visit counter (DirtyProbeLayout.stats:
//      strideVisits / emittedSlots), which is machine-independent.
//      Wall-clock timings are reported alongside as secondary,
//      explicitly noisy evidence — a verdict never rests on them
//      alone (see probe.timingCaliber).
//
// The browser-driven arm is wired to tools/m2/circuit-drill-browser.mjs
// (M352): lazily imported when a driver is requested, it runs the REAL
// runtime modules in a real browser page on performance.now(), leases
// one .team/slots slot by atomic wx create + rename release, and fails
// closed to `not-run` when no browser driver is resolvable. The pure-Node
// fake-clock drill stays the primary evidence; `--browser` adds the real
// browser negative drill. Default tests never start Chrome. This tool
// never writes reports/ and never relaxes a hard-gate threshold; its
// verdicts are its own.
//
// CLI exit codes: 0 = every check passed (with --browser, the browser arm
// must also be `driven` and all-green), 1 = drill ran and failed
// (including --skip-probe, which deliberately fails closed, and a
// `--browser` request that cannot resolve/launch a browser — honest
// non-zero, never a fake pass), 2 = bad arguments (unknown flag,
// missing/invalid option value). A `not-run` browser arm is never a pass.

import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import {
  TierController,
  L3_WINDOW_MS,
  L3_PIN_THRESHOLD,
  L3_RING_SIZE,
} from '../../src/runtime/fallback.mjs';
import {
  createMetrics,
  FALLBACK_REASON_CODES,
  FALLBACK_REASON_COUNT,
  FALLBACK_REASON_KEYS,
} from '../../src/runtime/metrics.mjs';
import {
  createRuntime,
  updateProgressSlot,
  fallbackToL3,
} from '../../src/runtime/slots-update.mjs';
import { createDirtyProbeLayout } from '../../src/fallback-policy/circuit/delta-probe.mjs';

export const CIRCUIT_DRILL_SCHEMA_VERSION = 'circuit-drill/1';

export const DEFAULT_DRILL = Object.freeze({
  windowMs: L3_WINDOW_MS,
  pinThreshold: L3_PIN_THRESHOLD,
  // §8.2 acceptance shape: 8 forced L3 fallbacks inside 1s.
  forcedL3Count: 8,
  stepMs: 20,
  forcedReasonCode: FALLBACK_REASON_CODES.BRIDGE_REJECT,
  pinnedProbeUpdates: 14,
  // Display label only: echoed as config.slotIdLabel. The mounted
  // handle's slotId is assigned by InstanceStore (sequential from 1)
  // and TierController keys state by THAT value; report.drill.slotId
  // carries the real id. Never correlate slotIdLabel with controller
  // state.
  slotIdLabel: 340001,
  totalProbeSlots: 2048,
  probeChangedCounts: Object.freeze([0, 100, 1000]),
  probeRepeats: 5,
});

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const AUDIT_ROOT = path.resolve(HERE, '..', '..');

function isPlainishObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function toFiniteNumber(v, fallback) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function normalizeDrillOptions(options) {
  const o = isPlainishObject(options) ? options : {};
  // Read each relevant key exactly once, by plain property access
  // (inherited values are honoured — see tests; getter reads are
  // single-shot so a hostile getter cannot flip a value mid-check).
  const readOnce = (key) => o[key];
  const forcedReasonCodeRaw = readOnce('forcedReasonCode');
  const forcedReasonCodeSnake = readOnce('forced_reason_code');
  const forcedL3Count = readOnce('forcedL3Count');
  const stepMs = readOnce('stepMs');
  const pinnedProbeUpdates = readOnce('pinnedProbeUpdates');
  const slotIdLabelRaw = readOnce('slotIdLabel');
  const slotIdLegacy = readOnce('slotId');
  const totalProbeSlots = readOnce('totalProbeSlots');
  const probeChangedCounts = readOnce('probeChangedCounts');
  const probeRepeats = readOnce('probeRepeats');
  const skipProbe = readOnce('skipProbe') === true;
  const pick = (value, fallback) => (value !== undefined ? value : fallback);
  // Code 0 (OK) is rejected: TierController.recordTier maps L3 reason
  // 0 to OTHER internally, so a "forced OK" drill could never pass
  // its own by-reason check. Fail loudly here instead.
  const forcedReasonCode = forcedReasonCodeRaw !== undefined
    ? forcedReasonCodeRaw
    : (forcedReasonCodeSnake !== undefined ? forcedReasonCodeSnake : DEFAULT_DRILL.forcedReasonCode);
  if (!Number.isInteger(forcedReasonCode)
    || forcedReasonCode < 1
    || forcedReasonCode >= FALLBACK_REASON_COUNT) {
    throw new RangeError(
      `circuit-drill: forcedReasonCode must be an integer in [1, ${FALLBACK_REASON_COUNT - 1}] (0=OK is not a forced fallback; TierController maps it to OTHER), got ${String(forcedReasonCode)}`,
    );
  }
  const merged = {
    windowMs: L3_WINDOW_MS,
    pinThreshold: L3_PIN_THRESHOLD,
    forcedL3Count: pick(forcedL3Count, DEFAULT_DRILL.forcedL3Count),
    stepMs: pick(stepMs, DEFAULT_DRILL.stepMs),
    forcedReasonCode,
    pinnedProbeUpdates: pick(pinnedProbeUpdates, DEFAULT_DRILL.pinnedProbeUpdates),
    slotIdLabel: pick(slotIdLabelRaw !== undefined ? slotIdLabelRaw : slotIdLegacy, DEFAULT_DRILL.slotIdLabel),
    totalProbeSlots: pick(totalProbeSlots, DEFAULT_DRILL.totalProbeSlots),
    probeChangedCounts: pick(probeChangedCounts, DEFAULT_DRILL.probeChangedCounts),
    probeRepeats: pick(probeRepeats, DEFAULT_DRILL.probeRepeats),
    skipProbe,
  };
  if (!Number.isInteger(merged.forcedL3Count) || merged.forcedL3Count < 1) {
    throw new RangeError(`circuit-drill: forcedL3Count must be a positive integer, got ${String(merged.forcedL3Count)}`);
  }
  if (typeof merged.stepMs !== 'number' || !Number.isFinite(merged.stepMs) || merged.stepMs < 0) {
    throw new RangeError(`circuit-drill: stepMs must be a finite number >= 0, got ${String(merged.stepMs)}`);
  }
  if (!Number.isInteger(merged.pinnedProbeUpdates) || merged.pinnedProbeUpdates < 0) {
    throw new RangeError(`circuit-drill: pinnedProbeUpdates must be a non-negative integer, got ${String(merged.pinnedProbeUpdates)}`);
  }
  if (!Number.isInteger(merged.slotIdLabel) || merged.slotIdLabel <= 0) {
    throw new RangeError(`circuit-drill: slotIdLabel must be a positive integer, got ${String(merged.slotIdLabel)}`);
  }
  if (!Number.isInteger(merged.totalProbeSlots) || merged.totalProbeSlots < 1) {
    throw new RangeError(`circuit-drill: totalProbeSlots must be a positive integer, got ${String(merged.totalProbeSlots)}`);
  }
  if (!Array.isArray(merged.probeChangedCounts) || merged.probeChangedCounts.length === 0
    || merged.probeChangedCounts.some((n) => !Number.isInteger(n) || n < 0 || n > merged.totalProbeSlots)) {
    throw new RangeError('circuit-drill: probeChangedCounts must be a non-empty array of integers in [0, totalProbeSlots]');
  }
  if (!Number.isInteger(merged.probeRepeats) || merged.probeRepeats < 1) {
    throw new RangeError(`circuit-drill: probeRepeats must be a positive integer, got ${String(merged.probeRepeats)}`);
  }
  return merged;
}

function makeFakeClock(start = 0) {
  let now = start;
  return {
    clock: () => now,
    now: () => now,
    advance(ms) { now += ms; return now; },
    set(ms) { now = ms; return now; },
  };
}

// Counting guard over the REAL TierController. Delegates everything
// faithfully; only observes. `recordTierAttempts` counts tier 1/2
// recordings (the IR-path attempts the spec says must stay at zero
// while pinned). Blocked recordings route through recordBlocked,
// which is the correct pinned behaviour and is counted separately —
// conflating them would hide a real regression.
export function createCountingTierController(inner) {
  if (!inner || typeof inner.recordTier !== 'function') {
    throw new TypeError('createCountingTierController: inner TierController is required');
  }
  const counts = { recordTier: 0, recordTierIrAttempts: 0, recordBlocked: 0, detach: 0, isPinned: 0 };
  const guard = {
    inner,
    counts,
    snapshotCounts() { return { ...counts }; },
    resetCounts() {
      counts.recordTier = 0;
      counts.recordTierIrAttempts = 0;
      counts.recordBlocked = 0;
      counts.detach = 0;
      counts.isPinned = 0;
      return guard.snapshotCounts();
    },
    recordTier(handle, tier, reasonCode) {
      counts.recordTier += 1;
      if (tier === 1 || tier === 2) counts.recordTierIrAttempts += 1;
      return inner.recordTier(handle, tier, reasonCode);
    },
    recordBlocked(handle) {
      counts.recordBlocked += 1;
      return inner.recordBlocked(handle);
    },
    isPinned(handle) {
      counts.isPinned += 1;
      return inner.isPinned(handle);
    },
    attach(handle) { return inner.attach(handle); },
    getState(handle) { return inner.getState(handle); },
    detach(handle) {
      counts.detach += 1;
      return inner.detach(handle);
    },
    get pinnedCount() { return inner.pinnedCount; },
  };
  return guard;
}

function buildDrillRuntime(clock, tierController) {
  return createRuntime({
    clock,
    tierController,
    advanceProvider: () => 40,
    templates: [{
      templateId: 'circuit-drill-hud',
      componentShapeKey: 'circuit-drill-hud',
      skeletonElementCount: 1,
      fields: [
        { name: 'progressValue', type: 'f32', offset: 0, default: 0 },
        { name: 'labelWidth', type: 'f32', offset: 4, default: 40 },
        { name: 'labelContent', type: 'u32', offset: 0, default: 0 },
        { name: 'visibleFlag', type: 'u16', offset: 0, default: 1 },
      ],
      slots: [
        { name: 'bar', type: 'progress', fieldName: 'progressValue' },
        { name: 'vis', type: 'visibility', fieldName: 'visibleFlag' },
      ],
    }],
  });
}

function fallbackEventsByReason(metrics) {
  const snap = metrics.snapshot();
  const counts = snap.fallbackCounts;
  const out = {};
  for (let i = 0; i < FALLBACK_REASON_KEYS.length; i += 1) {
    out[FALLBACK_REASON_KEYS[i]] = counts[i] || 0;
  }
  return out;
}

function medianOf(values) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function makeUniformProbeLayout(totalSlots) {
  const slots = new Array(totalSlots);
  for (let i = 0; i < totalSlots; i += 1) {
    slots[i] = { slotId: i, blockOffset: i * 4, size: 4 };
  }
  return createDirtyProbeLayout({ slots });
}

function changedRangesFor(count, totalSlots) {
  if (count === 0) return [];
  const ranges = [];
  for (let i = 0; i < count; i += 1) {
    const slotIdx = Math.floor((i * totalSlots) / count);
    ranges.push([slotIdx * 4, slotIdx * 4 + 4]);
  }
  return ranges;
}

export function measureProbeComplexity(options = {}) {
  const o = isPlainishObject(options) ? options : {};
  const totalSlots = o.totalProbeSlots !== undefined ? o.totalProbeSlots : DEFAULT_DRILL.totalProbeSlots;
  const counts = Array.isArray(o.probeChangedCounts) ? o.probeChangedCounts : DEFAULT_DRILL.probeChangedCounts;
  const repeats = Number.isInteger(o.probeRepeats) && o.probeRepeats >= 1 ? o.probeRepeats : DEFAULT_DRILL.probeRepeats;
  const layout = makeUniformProbeLayout(totalSlots);
  const rows = counts.map((changed) => {
    const ranges = changedRangesFor(changed, totalSlots);
    layout.resetStats();
    const emitted = layout.collectFromDirtyRanges(ranges, []);
    const statsAfterOne = { ...layout.stats };
    const visitCounts = [];
    const times = [];
    for (let r = 0; r < repeats; r += 1) {
      const t0 = performance.now();
      const got = layout.collectFromDirtyRanges(ranges, []);
      times.push(performance.now() - t0);
      visitCounts.push(got.length);
      if (got.length !== changed) {
        throw new Error(`circuit-drill probe: changed=${changed} emitted ${got.length} slots`);
      }
    }
    return {
      changedSlots: changed,
      totalSlots,
      emittedSlots: emitted.length,
      strideVisitsPerCall: statsAfterOne.strideVisits,
      emittedPerCall: statsAfterOne.emittedSlots,
      binarySearchStepsPerCall: statsAfterOne.binarySearchSteps,
      repeats,
      medianMsPerCall: medianOf(times),
      timingsMs: times,
      visitCounts,
    };
  });
  const byChanged = new Map(rows.map((r) => [r.changedSlots, r]));
  const zero = byChanged.get(0) || null;
  const hundred = byChanged.get(100) || null;
  const thousand = byChanged.get(1000) || null;
  const maxChanged = counts.length ? Math.max(...counts) : 0;
  const ratios = {};
  if (hundred && zero) {
    ratios.visits100over0 = zero.strideVisitsPerCall === 0 ? null : hundred.strideVisitsPerCall / zero.strideVisitsPerCall;
  }
  if (thousand && hundred && hundred.strideVisitsPerCall > 0) {
    ratios.visits1000over100 = thousand.strideVisitsPerCall / hundred.strideVisitsPerCall;
  }
  const staticIncrementZero = zero ? zero.strideVisitsPerCall === 0 && zero.emittedPerCall === 0 : false;
  return {
    totalSlots,
    rows,
    ratios,
    maxChangedSlots: maxChanged,
    staticChangedSlotsZeroVisits: staticIncrementZero,
    timingCaliber: 'performance.now() wall clock per probe call, median of repeats; host-noise sensitive, secondary evidence only — the verdict rests on deterministic strideVisits/emittedSlots counters, never on timings alone',
  };
}

function probeSkippedResult(reason) {
  return {
    status: 'skipped',
    skipped: true,
    reason: String(reason),
    totalSlots: null,
    rows: [],
    ratios: {},
    maxChangedSlots: null,
    staticChangedSlotsZeroVisits: false,
    timingCaliber: 'probe not measured (--skip-probe); no O(slots) evidence claimed',
  };
}

function probeComplexityChecks(probe) {
  const checks = [];
  if (probe && probe.skipped === true) {
    checks.push({
      id: 'probe-static-zero-visits',
      ok: false,
      detail: `probe skipped (${probe.reason || 'requested'}): fail-closed, no O(slots) evidence`,
    });
    checks.push({
      id: 'probe-emitted-equals-changed',
      ok: false,
      detail: 'probe skipped: fail-closed',
    });
    checks.push({
      id: 'probe-linear-visits',
      ok: false,
      detail: 'probe skipped: fail-closed',
    });
    return checks;
  }
  const rows = (probe && probe.rows) || [];
  const zero = rows.find((r) => r.changedSlots === 0) || null;
  const hundred = rows.find((r) => r.changedSlots === 100) || null;
  const thousand = rows.find((r) => r.changedSlots === 1000) || null;
  checks.push({
    id: 'probe-static-zero-visits',
    ok: Boolean(zero && zero.strideVisitsPerCall === 0 && zero.emittedPerCall === 0 && zero.emittedSlots === 0),
    detail: zero
      ? `0 changed slots -> strideVisits=${zero.strideVisitsPerCall} emitted=${zero.emittedPerCall} (must be exactly 0)`
      : 'missing 0-changed-slots row',
  });
  checks.push({
    id: 'probe-emitted-equals-changed',
    ok: rows.length > 0 && rows.every((r) => r.emittedSlots === r.changedSlots && r.emittedPerCall === r.changedSlots),
    detail: rows.map((r) => `${r.changedSlots}->${r.emittedSlots}`).join(', '),
  });
  // Linear-band check on deterministic counters: visits must grow
  // roughly proportionally to changed slots. Wide band (0.5x..2x of
  // the ideal ratio) absorbs merge/binary-search constants while
  // still catching O(N)-independent-of-K and O(K^2) regressions.
  let linearOk = false;
  let linearDetail = 'insufficient rows for linearity check';
  if (hundred && thousand && hundred.strideVisitsPerCall > 0) {
    const ratio = thousand.strideVisitsPerCall / hundred.strideVisitsPerCall;
    linearOk = ratio >= 5 && ratio <= 20;
    linearDetail = `strideVisits 100->1000 ratio=${ratio.toFixed(3)} (ideal 10, accept [5, 20])`;
  } else if (rows.length >= 2) {
    const sorted = rows.slice().sort((a, b) => a.changedSlots - b.changedSlots);
    const lo = sorted[0];
    const hi = sorted[sorted.length - 1];
    if (hi.changedSlots > 0 && lo.strideVisitsPerCall > 0) {
      const ratio = hi.strideVisitsPerCall / lo.strideVisitsPerCall;
      const ideal = hi.changedSlots / Math.max(1, lo.changedSlots);
      linearOk = ratio >= ideal * 0.5 && ratio <= Math.max(2, ideal * 2);
      linearDetail = `strideVisits ${lo.changedSlots}->${hi.changedSlots} ratio=${ratio.toFixed(3)} (ideal ${ideal.toFixed(3)})`;
    }
  }
  checks.push({ id: 'probe-linear-visits', ok: linearOk, detail: linearDetail });
  return checks;
}

// Core pure-Node drill. Drives the REAL TierController + metrics
// through the REAL runtime entry points (fallbackToL3 /
// updateProgressSlot) under a fake clock. Every assertion that the
// M2 formal gate needs is recorded as a named check with ok/detail,
// so a consumer can diff check ids instead of re-deriving semantics.
export function runNodeCircuitDrill(options = {}) {
  const opts = normalizeDrillOptions(options);
  const clockCtl = makeFakeClock(0);
  const metrics = createMetrics();
  const innerTc = new TierController({ clock: clockCtl.clock, metrics });
  const guard = createCountingTierController(innerTc);
  const runtime = buildDrillRuntime(clockCtl.clock, guard);
  const handle = runtime.mountInstance('circuit-drill-hud');
  // InstanceStore assigns handle.slotId sequentially (1, 2, ...);
  // TierController keys state by that value. opts.slotIdLabel is a
  // display label only and is NOT applied here — report.drill.slotId
  // carries the real mounted id.
  const drillHandle = handle;

  const events = [];
  const checks = [];
  const addCheck = (id, ok, detail) => { checks.push({ id, ok: ok === true, detail: String(detail) }); };

  const forced = [];
  for (let i = 1; i <= opts.forcedL3Count; i += 1) {
    clockCtl.advance(opts.stepMs);
    const res = fallbackToL3(runtime, drillHandle, opts.forcedReasonCode);
    const state = guard.getState(drillHandle);
    forced.push({
      index: i,
      atMs: clockCtl.now(),
      tier: res.tier,
      reasonCode: res.reasonCode,
      pinnedL3: res.pinnedL3 === true,
      circuitOpened: res.circuitOpened === true,
      blocked: res.blocked === true,
      l3EventsInWindow: typeof res.l3EventsInWindow === 'number' ? res.l3EventsInWindow : (state ? state.l3EventsInWindow : null),
    });
    events.push({ step: `forced-l3-${i}`, atMs: clockCtl.now(), pinnedL3: res.pinnedL3 === true });
  }

  const firstPinnedIndex = (() => {
    const f = forced.find((r) => r.pinnedL3);
    return f ? f.index : null;
  })();
  const stateAtPin = guard.getState(drillHandle);
  addCheck(
    'pin-at-sixth',
    firstPinnedIndex === L3_PIN_THRESHOLD + 1 && forced.slice(0, L3_PIN_THRESHOLD).every((r) => !r.pinnedL3),
    `first pinned index=${firstPinnedIndex} (expected ${L3_PIN_THRESHOLD + 1}); pre-pin indices=${forced.slice(0, L3_PIN_THRESHOLD).map((r) => r.pinnedL3).join(',')}`,
  );
  addCheck(
    'threshold-boundary-five-not-pinned',
    forced.length >= L3_PIN_THRESHOLD && forced[L3_PIN_THRESHOLD - 1].pinnedL3 === false,
    `event #${L3_PIN_THRESHOLD} pinnedL3=${forced[L3_PIN_THRESHOLD - 1] ? forced[L3_PIN_THRESHOLD - 1].pinnedL3 : 'n/a'} (must be false)`,
  );
  const pinEvents = forced.filter((r) => r.circuitOpened);
  addCheck(
    'circuit-opened-once',
    pinEvents.length === 1 && pinEvents[0].index === L3_PIN_THRESHOLD + 1,
    `circuitOpened at indices=${pinEvents.map((r) => r.index).join(',') || 'none'} (expected exactly #${L3_PIN_THRESHOLD + 1})`,
  );
  addCheck(
    'window-count-at-pin',
    Boolean(stateAtPin && stateAtPin.l3EventsInWindow >= L3_PIN_THRESHOLD + 1),
    `l3EventsInWindow=${stateAtPin ? stateAtPin.l3EventsInWindow : 'n/a'} (must be > ${L3_PIN_THRESHOLD})`,
  );

  // Pinned phase: freeze the IR-attempt counters, then issue updates
  // through the real runtime. Each must come back blocked and move
  // neither recordTier(IR) nor the L1 slot value.
  const beforePinned = guard.snapshotCounts();
  const progressBefore = runtime.readField(drillHandle, 'progressValue');
  let pinnedBlockedCount = 0;
  let pinnedL1Writes = 0;
  for (let n = 0; n < opts.pinnedProbeUpdates; n += 1) {
    clockCtl.advance(10);
    const u = updateProgressSlot(runtime, drillHandle, 'bar', 0.5);
    if (u.blocked === true) pinnedBlockedCount += 1;
    if (u.changed === true) pinnedL1Writes += 1;
  }
  const afterPinned = guard.snapshotCounts();
  const irAttemptsDelta = afterPinned.recordTierIrAttempts - beforePinned.recordTierIrAttempts;
  const recordTierDelta = afterPinned.recordTier - beforePinned.recordTier;
  const blockedDelta = afterPinned.recordBlocked - beforePinned.recordBlocked;
  const progressAfter = runtime.readField(drillHandle, 'progressValue');
  addCheck(
    'pinned-zero-ir-attempts',
    irAttemptsDelta === 0 && recordTierDelta === 0,
    `while pinned: recordTier(IR L1/L2) delta=${irAttemptsDelta}, recordTier(all) delta=${recordTierDelta} (both must be 0)`,
  );
  addCheck(
    'pinned-updates-blocked',
    pinnedBlockedCount === opts.pinnedProbeUpdates && pinnedL1Writes === 0 && blockedDelta === opts.pinnedProbeUpdates,
    `blocked=${pinnedBlockedCount}/${opts.pinnedProbeUpdates} l1Writes=${pinnedL1Writes} recordBlocked delta=${blockedDelta}`,
  );
  addCheck(
    'pinned-no-l1-mutation',
    progressAfter === progressBefore,
    `progressValue before=${progressBefore} after=${progressAfter} (must be equal)`,
  );
  addCheck(
    'pinned-sticky',
    guard.isPinned(drillHandle) === true,
    `isPinned=${guard.isPinned(drillHandle)} after ${opts.pinnedProbeUpdates} probe updates (must stay pinned)`,
  );

  const metricsWhilePinned = metrics.snapshot();
  const pinnedCountWhile = guard.pinnedCount;
  const circuitOpenedTotal = metricsWhilePinned.tierCounts.circuitOpened;
  addCheck('pinned-components-count', pinnedCountWhile === 1, `pinnedComponents=${pinnedCountWhile} tierCounts.circuitOpened=${circuitOpenedTotal} (expected 1/1)`);
  addCheck(
    'circuit-opened-metric-once',
    circuitOpenedTotal === 1 && metricsWhilePinned.tierCounts.pinnedComponents === 1,
    `tierCounts.circuitOpened=${circuitOpenedTotal} pinnedComponents=${metricsWhilePinned.tierCounts.pinnedComponents} (expected 1/1)`,
  );

  // Offscreen/dispose: detach is the TierController unpin path
  // (coordinator offscreen funnels into it). Verify pin + window +
  // counters reset, and that reconstructing state starts clean.
  const detachResult = guard.detach(drillHandle);
  const stateAfterDetach = guard.getState(drillHandle);
  addCheck(
    'offscreen-detach-unpins',
    detachResult === true && guard.isPinned(drillHandle) === false && stateAfterDetach === null,
    `detach=${detachResult} isPinned=${guard.isPinned(drillHandle)} state=${stateAfterDetach === null ? 'null' : 'present'} (must be true/false/null)`,
  );
  const metricsAfterDetach = metrics.snapshot();
  addCheck(
    'offscreen-metrics-reset',
    metricsAfterDetach.tierCounts.pinnedComponents === 0 && metricsAfterDetach.tierCounts.circuitResets === 1,
    `pinnedComponents=${metricsAfterDetach.tierCounts.pinnedComponents} circuitResets=${metricsAfterDetach.tierCounts.circuitResets} (expected 0/1)`,
  );

  // Remount recovery: a fresh mount on the same runtime must route
  // L1 normally again (proves detach truly reset the window, not
  // just the boolean).
  const remounted = runtime.mountInstance('circuit-drill-hud');
  const remountUpdate = updateProgressSlot(runtime, remounted, 'bar', 0.75);
  addCheck(
    'remount-recovers-l1',
    remountUpdate.tier === 1 && remountUpdate.changed === true && guard.isPinned(remounted) === false,
    `tier=${remountUpdate.tier} changed=${remountUpdate.changed} pinned=${guard.isPinned(remounted)} (expected 1/true/false)`,
  );
  const remountState = guard.getState(remounted);
  addCheck(
    'remount-window-clean',
    Boolean(remountState && remountState.l3FallbackCount === 0 && remountState.l3EventsInWindow === 0),
    `l3FallbackCount=${remountState ? remountState.l3FallbackCount : 'n/a'} l3EventsInWindow=${remountState ? remountState.l3EventsInWindow : 'n/a'} (expected 0/0)`,
  );

  const probe = opts.skipProbe
    ? probeSkippedResult('--skip-probe requested: intentionally omitting the O(slots) probe; the drill fails closed rather than claiming unmeasured evidence')
    : measureProbeComplexity(opts);
  checks.push(...probeComplexityChecks(probe));

  const finalMetrics = metrics.snapshot();
  const byReason = fallbackEventsByReason(metrics);
  const expectedForcedReason = byReason[FALLBACK_REASON_KEYS[opts.forcedReasonCode]] || 0;
  addCheck(
    'fallback-events-by-reason',
    expectedForcedReason >= Math.min(opts.forcedL3Count, L3_PIN_THRESHOLD + 1),
    `fallbackEventsByReason[${FALLBACK_REASON_KEYS[opts.forcedReasonCode]}]=${expectedForcedReason} (forced L3 events before pin=${Math.min(opts.forcedL3Count, L3_PIN_THRESHOLD + 1)})`,
  );

  const ok = checks.every((c) => c.ok);
  return {
    schemaVersion: CIRCUIT_DRILL_SCHEMA_VERSION,
    mode: 'node-fake-clock',
    ok,
    generatedAt: new Date().toISOString(),
    config: {
      windowMs: opts.windowMs,
      pinThreshold: opts.pinThreshold,
      forcedL3Count: opts.forcedL3Count,
      stepMs: opts.stepMs,
      forcedReasonCode: opts.forcedReasonCode,
      forcedReasonKey: FALLBACK_REASON_KEYS[opts.forcedReasonCode],
      pinnedProbeUpdates: opts.pinnedProbeUpdates,
      slotIdLabel: opts.slotIdLabel,
      skipProbe: opts.skipProbe === true,
      totalProbeSlots: opts.totalProbeSlots,
      probeChangedCounts: opts.probeChangedCounts.slice(),
      probeRepeats: opts.probeRepeats,
      ringSize: L3_RING_SIZE,
    },
    drill: {
      // Real id assigned by InstanceStore.mountInstance; the value
      // TierController keys state by. Distinct from config.slotIdLabel.
      slotId: drillHandle.slotId,
      forcedL3Events: forced,
      firstPinnedIndex,
      pinnedPhase: {
        irAttemptsDelta,
        recordTierDelta,
        blockedDelta,
        blockedUpdates: pinnedBlockedCount,
        l1Writes: pinnedL1Writes,
      },
      offscreen: { detachResult, stateAfterDetachNull: stateAfterDetach === null },
      remount: { tier: remountUpdate.tier, changed: remountUpdate.changed === true },
      events,
    },
    metrics: {
      tierCounts: finalMetrics.tierCounts,
      fallbackEventsByReason: byReason,
      // Spec-named aliases (docs/06 §8.2 acceptance metrics).
      l3FallbackEventsTotal: finalMetrics.tierCounts.l3,
      l3PinnedComponentsCount: finalMetrics.tierCounts.pinnedComponents,
      circuitOpened: finalMetrics.tierCounts.circuitOpened,
      circuitResets: finalMetrics.tierCounts.circuitResets,
    },
    probe,
    checks,
    browser: browserArmNotRun('node drill does not launch a browser; pass --browser to request the real browser driver arm (tools/m2/circuit-drill-browser.mjs)'),
  };
}

// Window-reset drill (separate component): failures spaced outside
// the 1000ms window must never pin, and the exact-boundary event
// (age == 1000ms) must expire. Kept separate from the main drill so
// its window timestamps cannot contaminate the pin-index evidence.
export function runWindowResetDrill(options = {}) {
  const o = isPlainishObject(options) ? options : {};
  // Same validation contract as runNodeCircuitDrill: read once, and a
  // non-integer / out-of-range / zero (OK) code is a RangeError rather
  // than a silent fallback to the default.
  const rawReason = o.forcedReasonCode;
  const reasonCode = rawReason !== undefined ? rawReason : DEFAULT_DRILL.forcedReasonCode;
  if (!Number.isInteger(reasonCode)
    || reasonCode < 1
    || reasonCode >= FALLBACK_REASON_COUNT) {
    throw new RangeError(
      `circuit-drill: forcedReasonCode must be an integer in [1, ${FALLBACK_REASON_COUNT - 1}] (0=OK is not a forced fallback; TierController maps it to OTHER), got ${String(reasonCode)}`,
    );
  }
  const clockCtl = makeFakeClock(0);
  const metrics = createMetrics();
  const guard = createCountingTierController(new TierController({ clock: clockCtl.clock, metrics }));
  const runtime = buildDrillRuntime(clockCtl.clock, guard);
  const handle = runtime.mountInstance('circuit-drill-hud');
  const checks = [];
  const addCheck = (id, ok, detail) => { checks.push({ id, ok: ok === true, detail: String(detail) }); };

  // 5 events at t=0,50,100,150,200 — count 5, no pin.
  for (const t of [0, 50, 100, 150, 200]) {
    clockCtl.set(t);
    fallbackToL3(runtime, handle, reasonCode);
  }
  addCheck('window-five-no-pin', guard.isPinned(handle) === false, `after 5 events isPinned=${guard.isPinned(handle)} (must be false)`);
  // 6th at t=1000 exact: t=0 event age == 1000 -> expired -> count 5 -> no pin.
  clockCtl.set(1000);
  const atBoundary = fallbackToL3(runtime, handle, reasonCode);
  addCheck(
    'window-exact-1000-expires',
    atBoundary.pinnedL3 === false && atBoundary.l3EventsInWindow === L3_PIN_THRESHOLD,
    `at t=1000 pinnedL3=${atBoundary.pinnedL3} inWindow=${atBoundary.l3EventsInWindow} (expected false/${L3_PIN_THRESHOLD})`,
  );
  // One more at same timestamp: window holds 50,100,150,200,1000,1000 -> 6 -> pin.
  const next = fallbackToL3(runtime, handle, reasonCode);
  addCheck(
    'window-sixth-inside-pins',
    next.pinnedL3 === true && next.l3EventsInWindow === L3_PIN_THRESHOLD + 1,
    `second t=1000 event pinnedL3=${next.pinnedL3} inWindow=${next.l3EventsInWindow} (expected true/${L3_PIN_THRESHOLD + 1})`,
  );
  // Spaced failures on a fresh component never pin.
  const spaced = runtime.mountInstance('circuit-drill-hud');
  let spacedPinned = false;
  let spacedMaxInWindow = 0;
  for (let i = 0; i < 12; i += 1) {
    clockCtl.set(2000 + i * 600);
    const r = fallbackToL3(runtime, spaced, reasonCode);
    spacedPinned = spacedPinned || r.pinnedL3 === true;
    spacedMaxInWindow = Math.max(spacedMaxInWindow, r.l3EventsInWindow || 0);
  }
  addCheck(
    'window-spaced-never-pins',
    spacedPinned === false && guard.isPinned(spaced) === false,
    `12 spaced events (600ms apart) pinned=${spacedPinned} maxInWindow=${spacedMaxInWindow} (must never pin)`,
  );
  const ok = checks.every((c) => c.ok);
  return {
    schemaVersion: CIRCUIT_DRILL_SCHEMA_VERSION,
    mode: 'node-fake-clock-window',
    ok,
    checks,
    metrics: {
      tierCounts: metrics.snapshot().tierCounts,
      fallbackEventsByReason: fallbackEventsByReason(metrics),
    },
  };
}

function browserArmNotRun(reason) {
  return {
    schemaVersion: CIRCUIT_DRILL_SCHEMA_VERSION,
    mode: 'browser',
    ok: false,
    status: 'not-run',
    requested: false,
    reason: String(reason),
    checks: [],
    note: 'browser arm is fail-closed: a not-run state is never a pass; the real browser driver lives in tools/m2/circuit-drill-browser.mjs and is requested via --browser or an explicit driver',
  };
}

function isPlainishRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function browserArmRequested(o) {
  if (!isPlainishRecord(o)) return false;
  if (o.realBrowser === true) return true;
  if (o.browser !== undefined && o.browser !== null) return true;
  if (o.browserDriver !== undefined && o.browserDriver !== null) return true;
  if (o.chromium !== undefined && o.chromium !== null) return true;
  if (typeof o.launchBrowser === 'function') return true;
  if (typeof o.loadChromium === 'function') return true;
  if (isPlainishRecord(o.slot) && typeof o.slot.teamDir === 'string' && o.slot.teamDir) return true;
  if (typeof o.teamDir === 'string' && o.teamDir) return true;
  if (typeof o.typoraRoot === 'string' && o.typoraRoot) return true;
  return false;
}

// Browser arm. Fail-closed by construction:
//   - `{ drivePage }` keeps the original injectable callback interface
//     (caller supplies drivePage({ TierController, metrics, clock }) and the
//     returned `{ checks }` are validated fail-closed);
//   - `{ realBrowser: true }` (used by CLI --browser) or an injected
//     browser/chromium/slot/typoraRoot delegates to tools/m2/circuit-drill-browser.mjs,
//     which lazily resolves a real browser driver, leases one .team/slots slot
//     (atomic wx create, rename release, never chrome.lock), closes
//     context/browser in finally, and reports not-run / driver-error /
//     invalid-result with ok=false when it cannot genuinely run;
//   - with neither, this function refuses to launch anything and reports
//     not-run (never a pass). Default tests never call the real path.
export async function runBrowserCircuitDrill(options = {}) {
  const o = isPlainishObject(options) ? options : {};
  const drivePage = typeof o.drivePage === 'function' ? o.drivePage : null;
  if (!drivePage) {
    if (browserArmRequested(o)) {
      const mod = await import('./circuit-drill-browser.mjs');
      return mod.runCircuitDrillBrowserDriver(o);
    }
    return {
      schemaVersion: CIRCUIT_DRILL_SCHEMA_VERSION,
      mode: 'browser',
      ok: false,
      status: 'not-run',
      requested: false,
      reason: 'no page driver supplied (pass { drivePage }, or { realBrowser: true } / { browser } / --browser); refusing to launch a browser implicitly',
      checks: [{ id: 'browser-driven', ok: false, detail: 'not-run: no drivePage callback supplied' }],
    };
  }
  const clockCtl = makeFakeClock(0);
  const metrics = createMetrics();
  const tc = new TierController({ clock: clockCtl.clock, metrics });
  const raw = await drivePage({ TierController: tc, metrics, clock: clockCtl.clock, clockCtl });
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.checks)) {
    return {
      schemaVersion: CIRCUIT_DRILL_SCHEMA_VERSION,
      mode: 'browser',
      ok: false,
      status: 'invalid-result',
      requested: true,
      reason: 'page driver returned no { checks: [...] } result (fail-closed)',
      checks: [{ id: 'browser-driven', ok: false, detail: 'page driver result missing checks array' }],
    };
  }
  const checks = raw.checks.map((c) => ({
    id: c && c.id ? String(c.id) : 'unknown',
    ok: Boolean(c && c.ok === true),
    detail: c && c.detail !== undefined ? String(c.detail) : '',
  }));
  return {
    schemaVersion: CIRCUIT_DRILL_SCHEMA_VERSION,
    mode: 'browser',
    ok: checks.length > 0 && checks.every((c) => c.ok),
    status: 'driven',
    requested: true,
    checks,
    raw: { ...raw, checks: undefined },
  };
}

// Assemble the formal-report section. Field names are generic and
// stable by design (M339 designs the formal schema in parallel; this
// section is the merge target, so `circuitDrill` nests the node
// drill + window drill + browser status without inventing gate
// thresholds of its own).
export function buildCircuitDrillSection(nodeResult, windowResult, browserResult) {
  if (!nodeResult || typeof nodeResult !== 'object' || !Array.isArray(nodeResult.checks)) {
    throw new TypeError('buildCircuitDrillSection: node drill result with checks[] is required (fail-closed on missing data)');
  }
  const win = windowResult && typeof windowResult === 'object' && Array.isArray(windowResult.checks)
    ? windowResult
    : { ok: false, checks: [{ id: 'window-drill', ok: false, detail: 'window drill result missing (fail-closed)' }] };
  const browser = browserResult && typeof browserResult === 'object'
    ? browserResult
    : browserArmNotRun('no browser result supplied');
  const browserChecks = Array.isArray(browser.checks)
    ? browser.checks.map((c) => ({
        id: c && c.id ? String(c.id) : 'unknown',
        ok: Boolean(c && c.ok === true),
        detail: c && c.detail !== undefined ? String(c.detail) : '',
      }))
    : [];
  const browserRequested = browser.requested === true;
  const browserStatus = browser.status || 'not-run';
  // Defense-in-depth: browserOk is true only when the arm actually ran
  // (status === 'driven'), reported ok, and carries a non-empty all-green
  // check list. A contradictory { status: 'not-run', ok: true } arm can
  // never leak browserOk/overallOk.
  const browserOk = browserStatus === 'driven'
    && browser.ok === true
    && browserChecks.length > 0
    && browserChecks.every((c) => c.ok === true);
  const nodeOk = nodeResult.ok === true;
  const windowOk = win.ok === true;
  const summaryOk = nodeOk && windowOk;
  const overallOk = summaryOk && (!browserRequested || browserOk);
  const browserOut = {
    status: browserStatus,
    ok: browserOk,
    requested: browserRequested,
    reason: browser.reason || null,
    checks: browserChecks,
  };
  for (const key of ['stage', 'driver', 'schemaVersion', 'slot', 'cleanup', 'environment', 'pageErrors', 'consoleErrors', 'readback', 'metrics', 'probe', 'drill', 'raw']) {
    if (browser[key] !== undefined) browserOut[key] = browser[key];
  }
  const allChecks = [
    ...nodeResult.checks.map((c) => ({ id: c.id, ok: c.ok === true, detail: c.detail, source: 'node' })),
    ...win.checks.map((c) => ({ id: c.id, ok: c.ok === true, detail: c.detail, source: 'window' })),
  ];
  return {
    schemaVersion: CIRCUIT_DRILL_SCHEMA_VERSION,
    summary: {
      ok: summaryOk,
      nodeOk,
      windowOk,
      browserStatus,
      browserRequested,
      browserOk,
      overallOk,
      probeSkipped: Boolean(nodeResult.probe && nodeResult.probe.skipped === true),
      checkCount: allChecks.length,
      failedChecks: allChecks.filter((c) => !c.ok).map((c) => c.id),
    },
    config: nodeResult.config || null,
    drill: nodeResult.drill || null,
    metrics: nodeResult.metrics || null,
    probe: nodeResult.probe || null,
    windowDrill: { ok: win.ok === true, checks: win.checks },
    browser: browserOut,
    checks: allChecks,
    fieldNotes: {
      'drill.forcedL3Events': 'per-event {index, atMs, tier, reasonCode, pinnedL3, circuitOpened, blocked, l3EventsInWindow} from the real runtime fallbackToL3 path under a fake clock',
      'metrics.fallbackEventsByReason': 'reason-key -> count from createMetrics().snapshot().fallbackCounts (never hand-counted)',
      'metrics.l3FallbackEventsTotal / l3PinnedComponentsCount': 'spec-named aliases of tierCounts.l3 / tierCounts.pinnedComponents (docs/06 §8.2)',
      'probe.rows[].strideVisitsPerCall': 'deterministic DirtyProbeLayout visit counter — primary O(slots) evidence, machine-independent',
      'probe.rows[].medianMsPerCall': 'wall-clock median, secondary/noisy evidence only; verdicts never rest on timings alone',
      'config.slotIdLabel vs drill.slotId': 'slotIdLabel is a display label only (DEFAULT_DRILL.slotIdLabel); drill.slotId is the real InstanceStore-assigned id TierController keys state by — do not correlate the label with controller state',
      'probe.status/skipped': 'when --skip-probe is passed the probe is not measured, probe checks fail closed and summary.ok is false; summary.probeSkipped mirrors this',
      'browser.status': 'not-run unless a real browser driver actually ran and produced a valid readback; not-run is never a pass; --browser without a resolvable browser exits 1 (fail-closed, honest non-zero), never a pass',
      'browser.checks': 'browser-* checks are re-evaluated in Node from raw page observations + readback hook; browser.ok is true only when status=driven and every check is ok',
      'browser.raw/probe': 'raw in-page observations from the real runtime modules on performance.now(); probe deterministic counters are primary evidence, timings secondary only',
      'summary.browserRequested/browserOk/overallOk': 'overallOk = nodeOk && windowOk && (!browserRequested || browserOk); browserOk requires browserStatus === driven, browser.ok === true and a non-empty all-green browserChecks list; CLI exit 0 requires overallOk',
    },
  };
}

export function parseArgs(argv = process.argv.slice(2)) {
  const opts = {
    out: null,
    json: false,
    browser: false,
    help: false,
    stepMs: DEFAULT_DRILL.stepMs,
    forcedReasonCode: DEFAULT_DRILL.forcedReasonCode,
    skipProbe: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const eq = raw.indexOf('=');
    const flag = eq >= 0 ? raw.slice(0, eq) : raw;
    const take = () => {
      if (eq >= 0) return raw.slice(eq + 1);
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
      i += 1;
      return argv[i];
    };
    if (flag === '--help' || flag === '-h') opts.help = true;
    else if (flag === '--json') opts.json = true;
    else if (flag === '--browser') opts.browser = true;
    else if (flag === '--skip-probe') opts.skipProbe = true;
    else if (flag === '--out') opts.out = path.resolve(take());
    else if (flag === '--step-ms') opts.stepMs = Number(take());
    else if (flag === '--reason-code') opts.forcedReasonCode = Number(take());
    else if (flag === '--forced-reason-code') opts.forcedReasonCode = Number(take());
    else throw new Error(`Unknown argument: ${raw}`);
  }
  return opts;
}

export const CIRCUIT_DRILL_USAGE = 'Usage: node tools/m2/circuit-drill.mjs [--json] [--out <file>] [--step-ms <n>] [--reason-code <n>] [--skip-probe] [--browser]';

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  (async () => {
    let opts;
    try {
      opts = parseArgs(process.argv.slice(2));
    } catch (err) {
      console.error(err && err.message ? err.message : String(err));
      process.exit(2);
    }
    if (opts.help) {
      console.log(CIRCUIT_DRILL_USAGE);
      process.exit(0);
    }
    try {
      const drillOptions = {
        stepMs: opts.stepMs,
        forcedReasonCode: opts.forcedReasonCode,
        skipProbe: opts.skipProbe,
      };
      const nodeResult = runNodeCircuitDrill(drillOptions);
      const windowResult = runWindowResetDrill({ forcedReasonCode: opts.forcedReasonCode });
      let browserResult;
      if (opts.browser) {
        // Real browser arm (M352): lazy driver module; unavailable browser /
        // slot / driver failure yields not-run or driver-error with ok=false
        // and exit 1 (honest non-zero, never a fabricated pass).
        browserResult = await runBrowserCircuitDrill({
          realBrowser: true,
          drillOptions: {
            forcedReasonCode: opts.forcedReasonCode,
            skipProbe: opts.skipProbe,
          },
        });
      } else {
        browserResult = browserArmNotRun('browser arm not requested (--browser not passed)');
      }
      const section = buildCircuitDrillSection(nodeResult, windowResult, browserResult);
      const report = { circuitDrill: section };
      const text = JSON.stringify(report, null, 2);
      if (opts.out) {
        fs.mkdirSync(path.dirname(opts.out), { recursive: true });
        const tmp = `${opts.out}.tmp`;
        fs.writeFileSync(tmp, `${text}\n`, 'utf8');
        fs.renameSync(tmp, opts.out);
      } else {
        console.log(text);
      }
      process.exit(section.summary.overallOk ? 0 : 1);
    } catch (err) {
      // Invalid option values (RangeError from normalizeDrillOptions)
      // are usage errors: exit 2, matching the documented contract.
      if (err instanceof RangeError) {
        console.error(err.message);
        process.exit(2);
      }
      console.error(err && err.stack ? err.stack : String(err));
      process.exit(1);
    }
  })();
}
