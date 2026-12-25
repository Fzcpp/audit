// M352: real-browser negative drill driver for the M2 circuit breaker
// (docs/06 §8.2, M338 G7; companion to the pure-Node M340 fake-clock drill).
//
// What this module does
// ---------------------
// 1. Builds a self-contained in-page harness by bundling the REAL audit
//    runtime modules (src/runtime/fallback.mjs TierController,
//    src/runtime/metrics.mjs createMetrics, src/runtime/slots-update.mjs
//    createRuntime, src/fallback-policy/circuit/delta-probe.mjs
//    createDirtyProbeLayout) with the tooling bundler and installing
//    globalThis.__auditCircuitDrill. The page runs the same negative component
//    drill as M340, but on the browser's REAL performance.now() clock:
//      - 8 forced L3 fallbacks for one mounted component, issued in one
//        synchronous task (therefore inside the 1000ms sliding window);
//      - the 6th event must pin (firstPinnedIndex === 6), events 1..5 must
//        not pin, and the circuit opens exactly once;
//      - while pinned, updates through the real updateProgressSlot entry point
//        go through a counting guard around the real TierController:
//        irAttemptsDelta === 0, recordTierDelta === 0, every update blocked,
//        the progress field unchanged;
//      - offscreen/dispose via runtime.unmountInstance detaches the pinned
//        handle (pinnedComponents 1->0, circuitResets 0->1, state null,
//        isPinned false); a fresh mount recovers L1 with a clean window;
//      - O(changed slots) probe on a 2048-slot DirtyProbeLayout with changed
//        counts [0, 100, 200, 400, 800]: deterministic strideVisits/emitted
//        counters are the primary evidence (0 changed => 0 visits; doubling
//        changed counts gives ~2x visits); performance.now() medians ride
//        along as secondary, explicitly noisy evidence only.
// 2. Reads back tierCounts / fallbackEventsByReason through an opt-in-shaped
//    readback hook (globalThis.__auditCircuitDrill.readback(), evaluated from
//    Node via page.evaluate(readCircuitDrillReadbackInPage)) and cross-checks
//    it against the raw metrics snapshot from the same page run — missing,
//    partial or mismatched readback fails closed.
// 3. Resolves a browser driver lazily (read-only reuse of the locked
//    typora-wt-audit checkout via tools/m0b/lib/playwright-resolver.mjs; no
//    npm install is ever attempted) and drives one browser per run under the
//    .team/slots protocol: ONE slot created atomically with fs.openSync('wx')
//    in the MAIN checkout's .team/slots (never the worktree), refuses when
//    chrome.lock exists / 2 slots are active / this owner already holds one,
//    never creates or touches chrome.lock, releases ONLY by rename to
//    released-<name>-<ts>.lock in finally (never unlink/Remove-Item), and
//    closes context + browser in finally. An explicit AUDIT_TYPORA_ROOT /
//    typoraRoot is authoritative (a bad explicit root fails closed instead of
//    falling through to other checkouts), so tests can pin "browser
//    unavailable" deterministically without launching Chrome.
// 4. Injectables: `browser` (Playwright-shaped { newContext() }), `chromium`
//    ({ launch() }), `launchBrowser({...})` or `loadChromium({...})` let
//    pure-Node tests drive the whole orchestration with fake objects — no
//    Chrome is launched and the real .team/slots lease is skipped unless an
//    explicit `slot: { teamDir, ... }` / `teamDir` is configured. Injected
//    drivers never claim a formal window.
//
// Fail-closed honesty
// -------------------
//   status 'not-run'       : the browser arm never executed (not requested, no
//                            resolvable browser driver, no chrome binary /
//                            launch failed, slot unavailable). ok=false; a
//                            not-run state is never a pass.
//   status 'driver-error'  : the injected or real driver threw while creating
//                            context/page or evaluating. ok=false.
//   status 'invalid-result': the page returned no valid installed harness
//                            result (missing raw / installed=true / schema).
//   status 'driven'        : raw + readback obtained; ok=true ONLY when every
//                            browser-* check passes (pin at 6th, zero IR
//                            retries while pinned, offscreen unpin, remount L1,
//                            probe static-zero + emitted==changed + doubling
//                            linearity, exact metrics tier/fallback counts,
//                            readback present and equal to raw metrics, and
//                            zero page errors).
// No verdict rests on wall-clock probe timings alone. This module never writes
// reports/ and never relaxes any hard-gate threshold or threshold constant.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadPlaywright, resolveChromeExecutable } from '../m0b/lib/playwright-resolver.mjs';
import { bundleModules } from '../dom-p0-verify/bundle.mjs';
import {
  acquireLocalSlot,
  releaseLocalSlot,
  resolveMainCheckoutRoot,
  summarizeSlotHandle,
} from './local-dual-run.mjs';
import {
  L3_WINDOW_MS,
  L3_PIN_THRESHOLD,
  L3_RING_SIZE,
} from '../../src/runtime/fallback.mjs';
import {
  FALLBACK_REASON_CODES,
  FALLBACK_REASON_KEYS,
  FALLBACK_REASON_COUNT,
} from '../../src/runtime/metrics.mjs';

export const CIRCUIT_DRILL_BROWSER_SCHEMA_VERSION = 'circuit-drill-browser/1';
export const BROWSER_DRILL_MODULES_GLOBAL = '__CircuitDrillModules';
export const BROWSER_DRILL_RUNTIME_ENTRIES = Object.freeze([
  'src/runtime/fallback.mjs',
  'src/runtime/metrics.mjs',
  'src/runtime/slots-update.mjs',
  'src/fallback-policy/circuit/delta-probe.mjs',
]);

export const DEFAULT_BROWSER_DRILL = Object.freeze({
  windowMs: L3_WINDOW_MS,
  pinThreshold: L3_PIN_THRESHOLD,
  forcedL3Count: 8,
  forcedReasonCode: FALLBACK_REASON_CODES.BRIDGE_REJECT,
  pinnedProbeUpdates: 14,
  slotIdLabel: 352001,
  totalProbeSlots: 2048,
  probeChangedCounts: Object.freeze([0, 100, 200, 400, 800]),
  probeRepeats: 5,
  skipProbe: false,
});

export const DEFAULT_SLOT_OWNER = 'w-m352';
export const DEFAULT_SLOT_TASK = 'M352-circuit-drill-browser';
export const DEFAULT_BROWSER_VIEWPORT = Object.freeze({ width: 800, height: 600 });

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const AUDIT_ROOT = path.resolve(HERE, '..', '..');

const PIN_ORDINAL = L3_PIN_THRESHOLD + 1;
const PROBE_LINEAR_MIN_RATIO = 1.5;
const PROBE_LINEAR_MAX_RATIO = 3.0;

function isObj(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sGet(obj, key) {
  if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) return undefined;
  try { return obj[key]; } catch { return undefined; }
}

function clipMessage(value, max = 400) {
  let text;
  try {
    text = value && typeof value === 'object' && value.message !== undefined
      ? String(value.message)
      : String(value);
  } catch {
    text = '[unprintable]';
  }
  return text.length > max ? text.slice(0, max) : text;
}

function safeCopy(value, depth = 0, seen = new Set()) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'number') return Number.isFinite(value) ? (value === 0 ? 0 : value) : null;
  if (type === 'bigint') return String(value);
  if (type === 'undefined' || type === 'function' || type === 'symbol') return undefined;
  if (depth > 32) return '[max-depth]';
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const out = [];
      for (let i = 0; i < value.length; i += 1) {
        let item;
        try { item = value[i]; } catch { out.push(null); continue; }
        const copied = safeCopy(item, depth + 1, seen);
        out.push(copied === undefined ? null : copied);
      }
      return out;
    }
    const out = {};
    let keys;
    try { keys = Object.keys(value); } catch { return undefined; }
    for (const key of keys) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      let item;
      try { item = value[key]; } catch { continue; }
      const copied = safeCopy(item, depth + 1, seen);
      if (copied !== undefined) {
        Object.defineProperty(out, key, { value: copied, enumerable: true, writable: true, configurable: true });
      }
    }
    return out;
  } catch {
    return undefined;
  } finally {
    seen.delete(value);
  }
}

// ---------------------------------------------------------------------------
// Drill option normalization (same contract as the M340 node drill)
// ---------------------------------------------------------------------------

export function normalizeBrowserDrillOptions(options = {}) {
  const o = isObj(options) ? options : {};
  const drill = isObj(o.drillOptions) ? o.drillOptions : null;
  const readKey = (key) => {
    const fromDrill = drill ? sGet(drill, key) : undefined;
    if (fromDrill !== undefined) return fromDrill;
    return sGet(o, key);
  };
  const forcedReasonRaw = readKey('forcedReasonCode');
  const forcedReasonSnake = readKey('forced_reason_code');
  const forcedL3Count = readKey('forcedL3Count');
  const pinnedProbeUpdates = readKey('pinnedProbeUpdates');
  const slotIdLabelRaw = readKey('slotIdLabel');
  const slotIdLegacy = readKey('slotId');
  const totalProbeSlots = readKey('totalProbeSlots');
  const probeChangedCounts = readKey('probeChangedCounts');
  const probeRepeats = readKey('probeRepeats');
  const skipProbeRaw = readKey('skipProbe');
  const pick = (value, fallback) => (value !== undefined ? value : fallback);

  const forcedReasonCode = forcedReasonRaw !== undefined
    ? forcedReasonRaw
    : (forcedReasonSnake !== undefined ? forcedReasonSnake : DEFAULT_BROWSER_DRILL.forcedReasonCode);
  if (!Number.isInteger(forcedReasonCode)
    || forcedReasonCode < 1
    || forcedReasonCode >= FALLBACK_REASON_COUNT) {
    throw new RangeError(
      `circuit-drill-browser: forcedReasonCode must be an integer in [1, ${FALLBACK_REASON_COUNT - 1}] (0=OK is not a forced fallback; TierController maps it to OTHER), got ${String(forcedReasonCode)}`,
    );
  }
  const merged = {
    windowMs: L3_WINDOW_MS,
    pinThreshold: L3_PIN_THRESHOLD,
    ringSize: L3_RING_SIZE,
    forcedL3Count: pick(forcedL3Count, DEFAULT_BROWSER_DRILL.forcedL3Count),
    forcedReasonCode,
    forcedReasonKey: FALLBACK_REASON_KEYS[forcedReasonCode] || null,
    pinnedProbeUpdates: pick(pinnedProbeUpdates, DEFAULT_BROWSER_DRILL.pinnedProbeUpdates),
    slotIdLabel: pick(slotIdLabelRaw !== undefined ? slotIdLabelRaw : slotIdLegacy, DEFAULT_BROWSER_DRILL.slotIdLabel),
    totalProbeSlots: pick(totalProbeSlots, DEFAULT_BROWSER_DRILL.totalProbeSlots),
    probeChangedCounts: pick(probeChangedCounts, DEFAULT_BROWSER_DRILL.probeChangedCounts),
    probeRepeats: pick(probeRepeats, DEFAULT_BROWSER_DRILL.probeRepeats),
    skipProbe: skipProbeRaw === true,
  };
  if (!Number.isInteger(merged.forcedL3Count) || merged.forcedL3Count < 1) {
    throw new RangeError(`circuit-drill-browser: forcedL3Count must be a positive integer, got ${String(merged.forcedL3Count)}`);
  }
  if (!Number.isInteger(merged.pinnedProbeUpdates) || merged.pinnedProbeUpdates < 0) {
    throw new RangeError(`circuit-drill-browser: pinnedProbeUpdates must be a non-negative integer, got ${String(merged.pinnedProbeUpdates)}`);
  }
  if (!Number.isInteger(merged.slotIdLabel) || merged.slotIdLabel <= 0) {
    throw new RangeError(`circuit-drill-browser: slotIdLabel must be a positive integer, got ${String(merged.slotIdLabel)}`);
  }
  if (!Number.isInteger(merged.totalProbeSlots) || merged.totalProbeSlots < 1) {
    throw new RangeError(`circuit-drill-browser: totalProbeSlots must be a positive integer, got ${String(merged.totalProbeSlots)}`);
  }
  if (!Array.isArray(merged.probeChangedCounts) || merged.probeChangedCounts.length === 0
    || merged.probeChangedCounts.some((n) => !Number.isInteger(n) || n < 0 || n > merged.totalProbeSlots)) {
    throw new RangeError('circuit-drill-browser: probeChangedCounts must be a non-empty array of integers in [0, totalProbeSlots]');
  }
  if (!Number.isInteger(merged.probeRepeats) || merged.probeRepeats < 1) {
    throw new RangeError(`circuit-drill-browser: probeRepeats must be a positive integer, got ${String(merged.probeRepeats)}`);
  }
  return {
    ...merged,
    probeChangedCounts: merged.probeChangedCounts.slice(),
  };
}

// ---------------------------------------------------------------------------
// In-page harness: executed inside the browser (serialized via String(fn));
// reads only globalThis + its config argument so it is safe to embed.
// ---------------------------------------------------------------------------

export function runCircuitDrillCore(config) {
  const g = typeof globalThis !== 'undefined' ? globalThis : {};
  const schemaVersion = 'circuit-drill-browser/1';
  const base = { installed: false, schemaVersion, error: null, config: null, environment: null };
  try {
    const mods = g.__CircuitDrillModules;
    if (!mods || typeof mods.__load !== 'function') {
      return { ...base, error: 'bundled runtime modules not loaded (globalThis.__CircuitDrillModules.__load missing)' };
    }
    const fallbackMod = mods.__load('src/runtime/fallback.mjs');
    const metricsMod = mods.__load('src/runtime/metrics.mjs');
    const slotsMod = mods.__load('src/runtime/slots-update.mjs');
    const probeMod = mods.__load('src/fallback-policy/circuit/delta-probe.mjs');
    const TierController = fallbackMod.TierController;
    const L3_WINDOW_G = fallbackMod.L3_WINDOW_MS;
    const L3_PIN_G = fallbackMod.L3_PIN_THRESHOLD;
    const L3_RING_G = fallbackMod.L3_RING_SIZE;
    const createMetrics = metricsMod.createMetrics;
    const FALLBACK_REASON_CODES_G = metricsMod.FALLBACK_REASON_CODES;
    const FALLBACK_REASON_KEYS_G = metricsMod.FALLBACK_REASON_KEYS;
    const FALLBACK_REASON_COUNT_G = metricsMod.FALLBACK_REASON_COUNT;
    const createRuntime = slotsMod.createRuntime;
    const updateProgressSlot = slotsMod.updateProgressSlot;
    const fallbackToL3 = slotsMod.fallbackToL3;
    const createDirtyProbeLayout = probeMod.createDirtyProbeLayout;
    const perf = g.performance && typeof g.performance.now === 'function' ? g.performance : null;
    if (!perf) return { ...base, error: 'performance.now unavailable in page; real-clock browser drill requires it' };
    if (typeof TierController !== 'function' || typeof createMetrics !== 'function'
      || typeof createRuntime !== 'function' || typeof createDirtyProbeLayout !== 'function'
      || typeof updateProgressSlot !== 'function' || typeof fallbackToL3 !== 'function') {
      return { ...base, error: 'bundled runtime modules missing expected exports' };
    }
    const cfg = config && typeof config === 'object' ? config : {};
    const forcedL3Count = Number.isInteger(cfg.forcedL3Count) && cfg.forcedL3Count >= 1 ? cfg.forcedL3Count : 8;
    const forcedReasonCode = Number.isInteger(cfg.forcedReasonCode) && cfg.forcedReasonCode >= 1 && cfg.forcedReasonCode < FALLBACK_REASON_COUNT_G
      ? cfg.forcedReasonCode
      : FALLBACK_REASON_CODES_G.BRIDGE_REJECT;
    const pinnedProbeUpdates = Number.isInteger(cfg.pinnedProbeUpdates) && cfg.pinnedProbeUpdates >= 0 ? cfg.pinnedProbeUpdates : 14;
    const slotIdLabel = Number.isInteger(cfg.slotIdLabel) && cfg.slotIdLabel > 0 ? cfg.slotIdLabel : 352001;
    const totalProbeSlots = Number.isInteger(cfg.totalProbeSlots) && cfg.totalProbeSlots >= 1 ? cfg.totalProbeSlots : 2048;
    let probeChangedCounts = Array.isArray(cfg.probeChangedCounts)
      ? cfg.probeChangedCounts.filter((n) => Number.isInteger(n) && n >= 0 && n <= totalProbeSlots)
      : [];
    if (probeChangedCounts.length === 0) {
      probeChangedCounts = [0, 100, 200, 400, 800].filter((n) => n <= totalProbeSlots);
    }
    const probeRepeats = Number.isInteger(cfg.probeRepeats) && cfg.probeRepeats >= 1 ? cfg.probeRepeats : 5;
    const skipProbe = cfg.skipProbe === true;

    // Real clock: sample performance.now() once per drill action and feed that
    // exact value to TierController so event timestamps match the recorded ones.
    let clockNow = perf.now();
    const clockFn = () => clockNow;
    const startedAtMs = clockNow;

    // Counting guard over the REAL TierController (same contract as M340).
    const counts = { recordTier: 0, recordTierIrAttempts: 0, recordBlocked: 0, detach: 0, isPinned: 0 };
    const metrics = createMetrics();
    const innerTc = new TierController({ clock: clockFn, metrics });
    const guard = {
      snapshotCounts() {
        return {
          recordTier: counts.recordTier,
          recordTierIrAttempts: counts.recordTierIrAttempts,
          recordBlocked: counts.recordBlocked,
          detach: counts.detach,
          isPinned: counts.isPinned,
        };
      },
      recordTier(handle, tier, reasonCode) {
        counts.recordTier += 1;
        if (tier === 1 || tier === 2) counts.recordTierIrAttempts += 1;
        return innerTc.recordTier(handle, tier, reasonCode);
      },
      recordBlocked(handle) {
        counts.recordBlocked += 1;
        return innerTc.recordBlocked(handle);
      },
      isPinned(handle) {
        counts.isPinned += 1;
        return innerTc.isPinned(handle);
      },
      attach(handle) { return innerTc.attach(handle); },
      getState(handle) { return innerTc.getState(handle); },
      detach(handle) {
        counts.detach += 1;
        return innerTc.detach(handle);
      },
      get pinnedCount() { return innerTc.pinnedCount; },
    };

    const runtime = createRuntime({
      clock: clockFn,
      tierController: guard,
      metrics,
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
    const drillHandle = runtime.mountInstance('circuit-drill-hud');

    // Phase 1: 8 forced L3 fallbacks inside one synchronous task (< 1000ms).
    const events = [];
    for (let i = 1; i <= forcedL3Count; i += 1) {
      clockNow = perf.now();
      const atMs = clockNow;
      const res = fallbackToL3(runtime, drillHandle, forcedReasonCode);
      const state = guard.getState(drillHandle);
      events.push({
        index: i,
        atMs,
        tier: res && typeof res.tier === 'number' ? res.tier : null,
        reasonCode: res && typeof res.reasonCode === 'number' ? res.reasonCode : null,
        pinnedL3: Boolean(res && res.pinnedL3 === true),
        circuitOpened: Boolean(res && res.circuitOpened === true),
        blocked: Boolean(res && res.blocked === true),
        l3EventsInWindow: res && typeof res.l3EventsInWindow === 'number'
          ? res.l3EventsInWindow
          : (state ? state.l3EventsInWindow : null),
      });
    }
    const spanMs = events.length ? events[events.length - 1].atMs - events[0].atMs : 0;
    let firstPinnedIndex = null;
    for (let i = 0; i < events.length; i += 1) {
      if (events[i].pinnedL3) { firstPinnedIndex = events[i].index; break; }
    }
    clockNow = perf.now();
    const stPin = guard.getState(drillHandle);
    const stateAtPin = stPin ? {
      currentTier: stPin.currentTier,
      pinned: stPin.pinned === true,
      pinnedL3: stPin.pinnedL3 === true,
      pinnedAt: stPin.pinnedAt,
      l3FallbackCount: stPin.l3FallbackCount,
      l3EventsInWindow: stPin.l3EventsInWindow,
      blockedAttempts: stPin.blockedAttempts,
    } : null;

    // Phase 2: pinned updates through the real runtime entry point.
    const beforePinned = guard.snapshotCounts();
    const progressBefore = runtime.readField(drillHandle, 'progressValue');
    let pinnedBlockedCount = 0;
    let pinnedL1Writes = 0;
    for (let n = 0; n < pinnedProbeUpdates; n += 1) {
      clockNow = perf.now();
      const u = updateProgressSlot(runtime, drillHandle, 'bar', 0.5);
      if (u && u.blocked === true) pinnedBlockedCount += 1;
      if (u && u.changed === true) pinnedL1Writes += 1;
    }
    clockNow = perf.now();
    const afterPinned = guard.snapshotCounts();
    const progressAfter = runtime.readField(drillHandle, 'progressValue');
    const isPinnedAfterProbe = guard.isPinned(drillHandle) === true;
    const pinnedCountWhile = guard.pinnedCount;
    const metricsWhilePinned = metrics.snapshot();

    // Phase 3: offscreen/dispose -> runtime.unmountInstance -> TierController.detach.
    const detachBefore = guard.snapshotCounts().detach;
    let unmountInfo = null;
    let unmountError = null;
    try {
      unmountInfo = runtime.unmountInstance(drillHandle);
    } catch (err) {
      unmountError = String(err && err.message ? err.message : err);
    }
    const detachAfter = guard.snapshotCounts().detach;
    const stateAfterDetach = guard.getState(drillHandle);
    const isPinnedAfterDetach = guard.isPinned(drillHandle) === true;
    const metricsAfterDetach = metrics.snapshot();

    // Phase 4: fresh mount recovers L1 with a clean window.
    clockNow = perf.now();
    const remounted = runtime.mountInstance('circuit-drill-hud');
    const remountUpdate = updateProgressSlot(runtime, remounted, 'bar', 0.75);
    const remountState = guard.getState(remounted);
    const remount = {
      slotId: remounted.slotId,
      tier: remountUpdate && typeof remountUpdate.tier === 'number' ? remountUpdate.tier : null,
      reason: remountUpdate && typeof remountUpdate.reason === 'string' ? remountUpdate.reason : null,
      changed: Boolean(remountUpdate && remountUpdate.changed === true),
      blocked: Boolean(remountUpdate && remountUpdate.blocked === true),
      pinned: guard.isPinned(remounted) === true,
      l3FallbackCount: remountState ? remountState.l3FallbackCount : null,
      l3EventsInWindow: remountState ? remountState.l3EventsInWindow : null,
    };

    // Phase 5: O(changed slots) probe (deterministic counters primary).
    let probe;
    if (skipProbe) {
      probe = {
        status: 'skipped',
        skipped: true,
        reason: 'skipProbe requested: intentionally omitting the O(slots) probe; fail-closed',
        totalSlots: totalProbeSlots,
        rows: [],
        ratios: {},
        doublingRatios: [],
        maxChangedSlots: null,
        staticChangedSlotsZeroVisits: false,
        timingCaliber: 'probe not measured (skipProbe); no O(slots) evidence claimed',
      };
    } else {
      const slots = new Array(totalProbeSlots);
      for (let i = 0; i < totalProbeSlots; i += 1) {
        slots[i] = { slotId: i, blockOffset: i * 4, size: 4 };
      }
      const layout = createDirtyProbeLayout({ slots });
      const medianOf = (values) => {
        if (!values.length) return null;
        const sorted = values.slice().sort((a, b) => a - b);
        return sorted[Math.floor(sorted.length / 2)];
      };
      const rows = probeChangedCounts.map((changed) => {
        const ranges = [];
        for (let i = 0; i < changed; i += 1) {
          const slotIdx = Math.floor((i * totalProbeSlots) / changed);
          ranges.push([slotIdx * 4, slotIdx * 4 + 4]);
        }
        layout.resetStats();
        const emitted = layout.collectFromDirtyRanges(ranges, []);
        const statsAfterOne = {
          strideVisits: layout.stats.strideVisits,
          emittedSlots: layout.stats.emittedSlots,
          binarySearchSteps: layout.stats.binarySearchSteps,
        };
        const visitCounts = [];
        const times = [];
        for (let r = 0; r < probeRepeats; r += 1) {
          const t0 = perf.now();
          const got = layout.collectFromDirtyRanges(ranges, []);
          times.push(perf.now() - t0);
          visitCounts.push(got.length);
        }
        return {
          changedSlots: changed,
          totalSlots: totalProbeSlots,
          emittedSlots: emitted.length,
          strideVisitsPerCall: statsAfterOne.strideVisits,
          emittedPerCall: statsAfterOne.emittedSlots,
          binarySearchStepsPerCall: statsAfterOne.binarySearchSteps,
          repeats: probeRepeats,
          medianMsPerCall: medianOf(times),
          timingsMs: times,
          visitCounts,
        };
      });
      const byChanged = new Map(rows.map((r) => [r.changedSlots, r]));
      const ratios = {};
      const hundred = byChanged.get(100) || null;
      const thousand = byChanged.get(1000) || null;
      if (hundred && thousand && hundred.strideVisitsPerCall > 0) {
        ratios.visits1000over100 = thousand.strideVisitsPerCall / hundred.strideVisitsPerCall;
      }
      const doublingRatios = [];
      for (let i = 0; i < rows.length; i += 1) {
        const a = rows[i];
        if (!a || a.changedSlots <= 0) continue;
        const b = byChanged.get(a.changedSlots * 2);
        if (!b) continue;
        doublingRatios.push({
          from: a.changedSlots,
          to: b.changedSlots,
          ratio: a.strideVisitsPerCall > 0 ? b.strideVisitsPerCall / a.strideVisitsPerCall : null,
        });
      }
      const zeroRow = byChanged.get(0) || null;
      const staticZero = Boolean(zeroRow
        && zeroRow.strideVisitsPerCall === 0
        && zeroRow.emittedPerCall === 0
        && zeroRow.emittedSlots === 0);
      probe = {
        status: 'measured',
        skipped: false,
        totalSlots: totalProbeSlots,
        rows,
        ratios,
        doublingRatios,
        maxChangedSlots: probeChangedCounts.length ? Math.max(...probeChangedCounts) : null,
        staticChangedSlotsZeroVisits: staticZero,
        timingCaliber: 'performance.now() wall clock per probe call, median of repeats; host-noise sensitive, secondary evidence only — the verdict rests on deterministic strideVisits/emittedSlots counters, never on timings alone',
      };
    }

    clockNow = perf.now();
    const finalMetrics = metrics.snapshot();
    const fallbackEventsByReason = {};
    for (let i = 0; i < FALLBACK_REASON_KEYS_G.length; i += 1) {
      fallbackEventsByReason[FALLBACK_REASON_KEYS_G[i]] = finalMetrics.fallbackCounts[i] || 0;
    }
    const guardCounts = guard.snapshotCounts();
    const finishedAtMs = perf.now();
    const environment = {
      userAgent: g.navigator && typeof g.navigator.userAgent === 'string' ? g.navigator.userAgent : null,
      hardwareConcurrency: g.navigator && typeof g.navigator.hardwareConcurrency === 'number' ? g.navigator.hardwareConcurrency : null,
      locationHref: g.location && typeof g.location.href === 'string' ? g.location.href : null,
      clockSource: 'performance.now',
      realClock: true,
      startedAtMs,
      finishedAtMs,
      elapsedMs: finishedAtMs - startedAtMs,
    };
    const metricsSnapshotOut = {
      tierCounts: finalMetrics.tierCounts,
      fallbackEventsByReason,
      l3FallbackEventsTotal: finalMetrics.tierCounts.l3,
      l3PinnedComponentsCount: finalMetrics.tierCounts.pinnedComponents,
      circuitOpened: finalMetrics.tierCounts.circuitOpened,
      circuitResets: finalMetrics.tierCounts.circuitResets,
      slotWrites: finalMetrics.slotWrites,
    };
    const raw = {
      installed: true,
      schemaVersion,
      error: null,
      config: {
        windowMs: L3_WINDOW_G,
        pinThreshold: L3_PIN_G,
        ringSize: L3_RING_G,
        forcedL3Count,
        forcedReasonCode,
        forcedReasonKey: FALLBACK_REASON_KEYS_G[forcedReasonCode] || null,
        pinnedProbeUpdates,
        slotIdLabel,
        totalProbeSlots,
        probeChangedCounts: probeChangedCounts.slice(),
        probeRepeats,
        skipProbe,
        clockMode: 'real-performance-now',
      },
      environment,
      drill: {
        slotId: drillHandle.slotId,
        spanMs,
        forcedL3Events: events,
        firstPinnedIndex,
        stateAtPin,
        pinnedPhase: {
          irAttemptsDelta: afterPinned.recordTierIrAttempts - beforePinned.recordTierIrAttempts,
          recordTierDelta: afterPinned.recordTier - beforePinned.recordTier,
          blockedDelta: afterPinned.recordBlocked - beforePinned.recordBlocked,
          blockedUpdates: pinnedBlockedCount,
          l1Writes: pinnedL1Writes,
          progressBefore,
          progressAfter,
          isPinnedAfterProbe,
          pinnedCountWhile,
          metricsWhilePinned: { tierCounts: metricsWhilePinned.tierCounts },
        },
        offscreen: {
          method: 'runtime.unmountInstance',
          detachGuardDelta: detachAfter - detachBefore,
          unmountOk: unmountError === null && unmountInfo !== null,
          unmountError,
          unmountInfo: unmountInfo && typeof unmountInfo === 'object'
            ? { slotId: unmountInfo.slotId, slotIndex: unmountInfo.slotIndex }
            : null,
          stateAfterDetachNull: stateAfterDetach === null,
          isPinnedAfterDetach,
          metricsAfterDetach: { tierCounts: metricsAfterDetach.tierCounts },
        },
        remount,
        probe,
      },
      metrics: metricsSnapshotOut,
      guardCounts,
    };
    g.__auditCircuitDrillState = {
      installed: true,
      schemaVersion,
      metricsSnapshot: {
        tierCounts: finalMetrics.tierCounts,
        fallbackEventsByReason,
        l3FallbackEventsTotal: finalMetrics.tierCounts.l3,
        l3PinnedComponentsCount: finalMetrics.tierCounts.pinnedComponents,
        circuitOpened: finalMetrics.tierCounts.circuitOpened,
        circuitResets: finalMetrics.tierCounts.circuitResets,
      },
      stats: {
        forcedL3Count,
        firstPinnedIndex,
        spanMs,
        pinnedProbeUpdates,
        probeSkipped: skipProbe === true,
        slotId: drillHandle.slotId,
        remountSlotId: remounted.slotId,
      },
    };
    return raw;
  } catch (err) {
    const message = String(err && err.stack ? err.stack : err).slice(0, 1600);
    try { g.__auditCircuitDrillInstallError = message; } catch { /* ignore */ }
    return { ...base, error: message };
  }
}

export function readCircuitDrillReadbackRaw() {
  const g = typeof globalThis !== 'undefined' ? globalThis : {};
  const state = g.__auditCircuitDrillState;
  const copyCounts = (src) => {
    const out = {};
    if (src && typeof src === 'object') {
      const keys = Object.keys(src);
      for (let i = 0; i < keys.length; i += 1) {
        const k = keys[i];
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        out[k] = src[k];
      }
    }
    return out;
  };
  if (!state || state.installed !== true || !state.metricsSnapshot || typeof state.metricsSnapshot !== 'object') {
    const err = g.__auditCircuitDrillInstallError;
    return {
      installed: false,
      installError: err !== undefined && err !== null && err !== '' ? String(err).slice(0, 800) : 'circuit drill state missing (drill has not completed)',
      schemaVersion: null,
      tierCounts: null,
      fallbackEventsByReason: null,
      l3FallbackEventsTotal: null,
      l3PinnedComponentsCount: null,
      circuitOpened: null,
      circuitResets: null,
      stats: null,
      source: 'circuit-drill-state',
    };
  }
  const snap = state.metricsSnapshot;
  return {
    installed: true,
    installError: null,
    schemaVersion: state.schemaVersion || null,
    tierCounts: copyCounts(snap.tierCounts),
    fallbackEventsByReason: copyCounts(snap.fallbackEventsByReason),
    l3FallbackEventsTotal: snap.l3FallbackEventsTotal,
    l3PinnedComponentsCount: snap.l3PinnedComponentsCount,
    circuitOpened: snap.circuitOpened,
    circuitResets: snap.circuitResets,
    stats: copyCounts(state.stats),
    source: 'circuit-drill-state',
  };
}

export async function invokeCircuitDrillInPage(config) {
  const g = typeof globalThis !== 'undefined' ? globalThis : {};
  try {
    const api = g.__auditCircuitDrill;
    if (!api || api.installed !== true || typeof api.run !== 'function') {
      const err = g.__auditCircuitDrillInstallError;
      return {
        installed: false,
        schemaVersion: null,
        error: err !== undefined && err !== null && err !== '' ? String(err).slice(0, 1600) : 'circuit drill harness not installed in page',
        config: config && typeof config === 'object' ? config : null,
      };
    }
    return await api.run(config);
  } catch (err) {
    return {
      installed: false,
      schemaVersion: null,
      error: String(err && err.stack ? err.stack : err).slice(0, 1600),
      config: config && typeof config === 'object' ? config : null,
    };
  }
}

export function readCircuitDrillReadbackInPage() {
  const out = {
    installed: false,
    installError: null,
    schemaVersion: null,
    tierCounts: null,
    fallbackEventsByReason: null,
    l3FallbackEventsTotal: null,
    l3PinnedComponentsCount: null,
    circuitOpened: null,
    circuitResets: null,
    stats: null,
    source: null,
  };
  const g = typeof globalThis !== 'undefined' ? globalThis : {};
  try {
    const err = g.__auditCircuitDrillInstallError;
    if (err !== undefined && err !== null && err !== '') out.installError = String(err).slice(0, 800);
    const api = g.__auditCircuitDrill;
    if (api && api.installed === true && typeof api.readback === 'function') {
      out.source = 'circuit-drill-readback-hook';
      const raw = api.readback();
      if (raw && typeof raw === 'object') {
        if (raw.installError !== undefined && raw.installError !== null && raw.installError !== '') {
          out.installError = String(raw.installError).slice(0, 800);
        }
        if (raw.schemaVersion !== undefined) out.schemaVersion = raw.schemaVersion;
        if (raw.tierCounts !== undefined) out.tierCounts = raw.tierCounts;
        if (raw.fallbackEventsByReason !== undefined) out.fallbackEventsByReason = raw.fallbackEventsByReason;
        if (raw.l3FallbackEventsTotal !== undefined) out.l3FallbackEventsTotal = raw.l3FallbackEventsTotal;
        if (raw.l3PinnedComponentsCount !== undefined) out.l3PinnedComponentsCount = raw.l3PinnedComponentsCount;
        if (raw.circuitOpened !== undefined) out.circuitOpened = raw.circuitOpened;
        if (raw.circuitResets !== undefined) out.circuitResets = raw.circuitResets;
        if (raw.stats !== undefined) out.stats = raw.stats;
        out.installed = raw.installed === undefined ? out.installError === null : raw.installed === true;
      }
    }
  } catch (err) {
    out.installError = String(err && err.stack ? err.stack : err).slice(0, 800);
    out.installed = false;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Harness / page source builders
// ---------------------------------------------------------------------------

export function buildCircuitDrillBundleSource(auditRoot = AUDIT_ROOT) {
  return bundleModules(auditRoot, BROWSER_DRILL_RUNTIME_ENTRIES, BROWSER_DRILL_MODULES_GLOBAL);
}

export function buildCircuitDrillHarnessSource(auditRoot = AUDIT_ROOT) {
  const bundle = buildCircuitDrillBundleSource(auditRoot);
  const tail = [
    ';(function(){',
    '  try {',
    `    var runFn = (${String(runCircuitDrillCore)});`,
    `    var readbackFn = (${String(readCircuitDrillReadbackRaw)});`,
    '    globalThis.__auditCircuitDrill = {',
    '      installed: true,',
    `      schemaVersion: ${JSON.stringify(CIRCUIT_DRILL_BROWSER_SCHEMA_VERSION)},`,
    '      run: runFn,',
    '      readback: readbackFn',
    '    };',
    '  } catch (e) {',
    '    try { globalThis.__auditCircuitDrillInstallError = String(e && e.stack ? e.stack : e); } catch (e2) {}',
    '  }',
    '})();',
  ].join('\n');
  return `${bundle}\n${tail}`;
}

export function buildCircuitDrillHtml(auditRoot = AUDIT_ROOT) {
  const harness = buildCircuitDrillHarnessSource(auditRoot);
  const safeHarness = harness.replace(/<\/script/gi, '<\\/script');
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head><meta charset="utf-8"><title>circuit-drill-browser</title></head>',
    '<body>',
    '<div id="circuit-drill-root" data-drill="m352-circuit-drill-browser"></div>',
    `<script>${safeHarness}</script>`,
    '</body>',
    '</html>',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Node-side evaluation of the page result (pure, fail-closed)
// ---------------------------------------------------------------------------

function countMapProblem(value, label) {
  if (!isObj(value)) return `${label} is not an object`;
  let keys;
  try { keys = Object.keys(value); } catch { return `${label} keys unreadable`; }
  if (keys.length === 0) return `${label} is empty`;
  for (const key of keys) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') return `${label} has forbidden key ${key}`;
    const v = sGet(value, key);
    if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v) || v < 0) {
      return `${label}.${key} is not a non-negative integer (${String(v)})`;
    }
  }
  return null;
}

export function evaluateCircuitDrillBrowserChecks(input = {}) {
  const o = isObj(input) ? input : {};
  const raw = isObj(o.raw) ? o.raw : null;
  const readback = isObj(o.readback) ? o.readback : null;
  const pageErrors = Array.isArray(o.pageErrors) ? o.pageErrors : [];
  const cfg = isObj(o.config) ? o.config : DEFAULT_BROWSER_DRILL;
  const checks = [];
  const addCheck = (id, ok, detail) => { checks.push({ id, ok: ok === true, detail: String(detail) }); };
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const show = (v) => (v === undefined ? 'undefined' : (v === null ? 'null' : String(v)));

  const harnessOk = Boolean(raw
    && raw.installed === true
    && (raw.error === null || raw.error === undefined)
    && raw.schemaVersion === CIRCUIT_DRILL_BROWSER_SCHEMA_VERSION);
  addCheck(
    'browser-harness-installed',
    harnessOk,
    raw
      ? `installed=${show(raw.installed)} schemaVersion=${show(raw.schemaVersion)} error=${raw.error ? clipMessage(raw.error, 200) : 'none'}`
      : 'no raw result from page',
  );

  addCheck(
    'browser-no-page-errors',
    pageErrors.length === 0,
    `pageErrors=${pageErrors.length}${pageErrors.length ? ` first=${clipMessage(pageErrors[0] && (pageErrors[0].message || pageErrors[0]), 200)}` : ''} (must be 0)`,
  );

  const drill = raw ? sGet(raw, 'drill') : null;
  const eventsRaw = drill ? sGet(drill, 'forcedL3Events') : null;
  const events = Array.isArray(eventsRaw) ? eventsRaw : [];
  const firstPinnedIndex = drill ? sGet(drill, 'firstPinnedIndex') : undefined;
  const prePin = events.slice(0, L3_PIN_THRESHOLD);
  const fifth = events[L3_PIN_THRESHOLD - 1] || null;
  const sixth = events[PIN_ORDINAL - 1] || null;
  const pinEvents = events.filter((e) => e && sGet(e, 'circuitOpened') === true);
  const pinOk = Boolean(raw
    && events.length === cfg.forcedL3Count
    && events.length >= PIN_ORDINAL
    && firstPinnedIndex === PIN_ORDINAL
    && prePin.length === L3_PIN_THRESHOLD && prePin.every((e) => e && sGet(e, 'pinnedL3') === false)
    && sixth && sGet(sixth, 'index') === PIN_ORDINAL
    && sGet(sixth, 'pinnedL3') === true
    && sGet(sixth, 'circuitOpened') === true
    && sGet(sixth, 'blocked') !== true
    && pinEvents.length === 1 && sGet(pinEvents[0], 'index') === PIN_ORDINAL);
  addCheck(
    'browser-pin-at-sixth',
    pinOk,
    `events=${events.length}/${cfg.forcedL3Count} firstPinnedIndex=${show(firstPinnedIndex)} prePinPinned=${prePin.map((e) => e && sGet(e, 'pinnedL3')).join(',') || 'none'} circuitOpenedAt=${pinEvents.map((e) => e && sGet(e, 'index')).join(',') || 'none'} (expected first pin #${PIN_ORDINAL}, circuitOpened exactly once)`,
  );

  const fifthOk = Boolean(fifth
    && sGet(fifth, 'index') === L3_PIN_THRESHOLD
    && sGet(fifth, 'pinnedL3') === false
    && sGet(fifth, 'circuitOpened') === false);
  addCheck(
    'browser-threshold-boundary-five-not-pinned',
    fifthOk,
    `event #${L3_PIN_THRESHOLD} pinnedL3=${fifth ? show(sGet(fifth, 'pinnedL3')) : 'n/a'} circuitOpened=${fifth ? show(sGet(fifth, 'circuitOpened')) : 'n/a'} (must be false/false)`,
  );

  const stateAtPin = drill && isObj(sGet(drill, 'stateAtPin')) ? sGet(drill, 'stateAtPin') : null;
  const inWinAtPin = stateAtPin ? num(sGet(stateAtPin, 'l3EventsInWindow')) : null;
  const sixthInWin = sixth ? num(sGet(sixth, 'l3EventsInWindow')) : null;
  const windowCountOk = Boolean(stateAtPin
    && sGet(stateAtPin, 'pinned') === true
    && inWinAtPin !== null && inWinAtPin >= PIN_ORDINAL
    && sixthInWin !== null && sixthInWin >= PIN_ORDINAL);
  addCheck(
    'browser-window-count-at-pin',
    windowCountOk,
    `stateAtPin.l3EventsInWindow=${show(inWinAtPin)} sixth.l3EventsInWindow=${show(sixthInWin)} stateAtPin.pinned=${stateAtPin ? show(sGet(stateAtPin, 'pinned')) : 'n/a'} (expected >= ${PIN_ORDINAL})`,
  );

  const atMs = events.map((e) => (e && num(sGet(e, 'atMs')) !== null ? sGet(e, 'atMs') : null));
  const allTimes = events.length > 0 && atMs.every((v) => v !== null);
  let monotonic = allTimes;
  for (let i = 1; monotonic && i < atMs.length; i += 1) {
    if (atMs[i] < atMs[i - 1]) monotonic = false;
  }
  const span = allTimes ? atMs[atMs.length - 1] - atMs[0] : null;
  const spanToSixth = allTimes && atMs.length >= PIN_ORDINAL ? atMs[PIN_ORDINAL - 1] - atMs[0] : null;
  const reportedSpan = drill ? num(sGet(drill, 'spanMs')) : null;
  const spanOk = Boolean(allTimes
    && monotonic
    && span !== null && span >= 0 && span < L3_WINDOW_MS
    && spanToSixth !== null && spanToSixth >= 0 && spanToSixth < L3_WINDOW_MS
    && reportedSpan !== null && Math.abs(reportedSpan - span) < 1e-6);
  addCheck(
    'browser-forced-span-within-window',
    spanOk,
    `real-clock span=${show(span)}ms toSixth=${show(spanToSixth)}ms reportedSpanMs=${show(reportedSpan)} (monotonic and < ${L3_WINDOW_MS}ms)`,
  );

  const postPin = events.slice(PIN_ORDINAL);
  const postPinOk = postPin.length === Math.max(0, cfg.forcedL3Count - PIN_ORDINAL)
    && postPin.every((e) => e
      && sGet(e, 'blocked') === true
      && sGet(e, 'reasonCode') === FALLBACK_REASON_CODES.CIRCUIT_OPEN
      && sGet(e, 'pinnedL3') === true
      && sGet(e, 'circuitOpened') !== true
      && sGet(e, 'tier') === 3);
  addCheck(
    'browser-post-pin-forced-blocked',
    postPinOk,
    `postPin count=${postPin.length} blocked=${postPin.filter((e) => e && sGet(e, 'blocked') === true).length} reasonCodes=${postPin.map((e) => e && sGet(e, 'reasonCode')).join(',') || 'none'} (all must be blocked/CIRCUIT_OPEN)`,
  );

  const metrics = raw ? sGet(raw, 'metrics') : null;
  const tierCounts = metrics ? sGet(metrics, 'tierCounts') : null;
  const pinnedPhase = drill ? sGet(drill, 'pinnedPhase') : null;
  const metricsWhilePinned = pinnedPhase ? sGet(pinnedPhase, 'metricsWhilePinned') : null;
  const tcWhile = metricsWhilePinned ? sGet(metricsWhilePinned, 'tierCounts') : null;
  const circuitOnceOk = Boolean(pinEvents.length === 1
    && tierCounts && sGet(tierCounts, 'circuitOpened') === 1
    && sGet(tierCounts, 'pinnedComponents') === 0
    && stateAtPin && sGet(stateAtPin, 'pinned') === true
    && pinnedPhase && sGet(pinnedPhase, 'pinnedCountWhile') === 1
    && tcWhile && sGet(tcWhile, 'circuitOpened') === 1 && sGet(tcWhile, 'pinnedComponents') === 1);
  addCheck(
    'browser-circuit-opened-once',
    circuitOnceOk,
    `circuitOpenedEvents=${pinEvents.length} final.tierCounts.circuitOpened=${tierCounts ? show(sGet(tierCounts, 'circuitOpened')) : 'n/a'} pinnedCountWhile=${pinnedPhase ? show(sGet(pinnedPhase, 'pinnedCountWhile')) : 'n/a'} whilePinned.circuitOpened=${tcWhile ? show(sGet(tcWhile, 'circuitOpened')) : 'n/a'} (expected 1, pinnedComponents 1->0)`,
  );

  const irDelta = pinnedPhase ? num(sGet(pinnedPhase, 'irAttemptsDelta')) : null;
  const recordTierDelta = pinnedPhase ? num(sGet(pinnedPhase, 'recordTierDelta')) : null;
  addCheck(
    'browser-pinned-zero-ir-attempts',
    irDelta === 0 && recordTierDelta === 0,
    `while pinned: irAttemptsDelta=${show(irDelta)} recordTierDelta=${show(recordTierDelta)} (both must be 0)`,
  );

  const blockedUpdates = pinnedPhase ? num(sGet(pinnedPhase, 'blockedUpdates')) : null;
  const blockedDelta = pinnedPhase ? num(sGet(pinnedPhase, 'blockedDelta')) : null;
  const l1Writes = pinnedPhase ? num(sGet(pinnedPhase, 'l1Writes')) : null;
  const expectedUpdates = cfg.pinnedProbeUpdates;
  addCheck(
    'browser-pinned-updates-blocked',
    blockedUpdates === expectedUpdates && blockedDelta === expectedUpdates && l1Writes === 0,
    `blocked=${show(blockedUpdates)}/${expectedUpdates} l1Writes=${show(l1Writes)} recordBlocked delta=${show(blockedDelta)} (expected all blocked, 0 L1 writes)`,
  );

  const progressBefore = pinnedPhase ? num(sGet(pinnedPhase, 'progressBefore')) : null;
  const progressAfter = pinnedPhase ? num(sGet(pinnedPhase, 'progressAfter')) : null;
  addCheck(
    'browser-pinned-no-l1-mutation',
    progressBefore !== null && progressAfter !== null && progressBefore === progressAfter,
    `progressValue before=${show(progressBefore)} after=${show(progressAfter)} (must be equal)`,
  );

  addCheck(
    'browser-pinned-sticky',
    Boolean(pinnedPhase && sGet(pinnedPhase, 'isPinnedAfterProbe') === true),
    `isPinnedAfterProbe=${pinnedPhase ? show(sGet(pinnedPhase, 'isPinnedAfterProbe')) : 'n/a'} after ${expectedUpdates} probe updates (must stay true)`,
  );

  const offscreen = drill ? sGet(drill, 'offscreen') : null;
  const offscreenOk = Boolean(offscreen
    && sGet(offscreen, 'method') === 'runtime.unmountInstance'
    && sGet(offscreen, 'detachGuardDelta') === 1
    && sGet(offscreen, 'unmountOk') === true
    && (sGet(offscreen, 'unmountError') === null || sGet(offscreen, 'unmountError') === undefined)
    && sGet(offscreen, 'stateAfterDetachNull') === true
    && sGet(offscreen, 'isPinnedAfterDetach') === false);
  addCheck(
    'browser-offscreen-unpins',
    offscreenOk,
    `method=${offscreen ? show(sGet(offscreen, 'method')) : 'n/a'} detachGuardDelta=${offscreen ? show(sGet(offscreen, 'detachGuardDelta')) : 'n/a'} unmountOk=${offscreen ? show(sGet(offscreen, 'unmountOk')) : 'n/a'} stateAfterDetachNull=${offscreen ? show(sGet(offscreen, 'stateAfterDetachNull')) : 'n/a'} isPinnedAfterDetach=${offscreen ? show(sGet(offscreen, 'isPinnedAfterDetach')) : 'n/a'}`,
  );

  const afterDetachWrap = offscreen ? sGet(offscreen, 'metricsAfterDetach') : null;
  const afterTc = afterDetachWrap ? sGet(afterDetachWrap, 'tierCounts') : null;
  addCheck(
    'browser-offscreen-metrics-reset',
    Boolean(afterTc
      && sGet(afterTc, 'pinnedComponents') === 0
      && sGet(afterTc, 'circuitResets') === 1
      && sGet(afterTc, 'circuitOpened') === 1),
    `afterDetach tierCounts.pinnedComponents=${afterTc ? show(sGet(afterTc, 'pinnedComponents')) : 'n/a'} circuitResets=${afterTc ? show(sGet(afterTc, 'circuitResets')) : 'n/a'} circuitOpened=${afterTc ? show(sGet(afterTc, 'circuitOpened')) : 'n/a'} (expected 0/1/1)`,
  );

  const remount = drill ? sGet(drill, 'remount') : null;
  const remountOk = Boolean(remount
    && sGet(remount, 'tier') === 1
    && sGet(remount, 'changed') === true
    && sGet(remount, 'blocked') !== true
    && sGet(remount, 'pinned') === false
    && Number.isInteger(sGet(remount, 'slotId')) && sGet(remount, 'slotId') > 0
    && sGet(remount, 'l3FallbackCount') === 0
    && sGet(remount, 'l3EventsInWindow') === 0);
  addCheck(
    'browser-remount-recovers-l1',
    remountOk,
    `remount tier=${remount ? show(sGet(remount, 'tier')) : 'n/a'} changed=${remount ? show(sGet(remount, 'changed')) : 'n/a'} blocked=${remount ? show(sGet(remount, 'blocked')) : 'n/a'} pinned=${remount ? show(sGet(remount, 'pinned')) : 'n/a'} window=${remount ? `${show(sGet(remount, 'l3FallbackCount'))}/${show(sGet(remount, 'l3EventsInWindow'))}` : 'n/a'} (expected 1/true/false/false, window 0/0)`,
  );

  const probe = drill ? sGet(drill, 'probe') : null;
  const probeRows = probe && Array.isArray(sGet(probe, 'rows')) ? sGet(probe, 'rows') : [];
  const probeSkipped = cfg.skipProbe === true
    || Boolean(probe && (sGet(probe, 'skipped') === true || sGet(probe, 'status') === 'skipped'));
  const zeroRow = probeRows.find((r) => r && sGet(r, 'changedSlots') === 0) || null;
  const zeroVisits = zeroRow && Array.isArray(sGet(zeroRow, 'visitCounts')) ? sGet(zeroRow, 'visitCounts') : null;
  const staticZeroOk = Boolean(!probeSkipped
    && zeroRow
    && sGet(zeroRow, 'strideVisitsPerCall') === 0
    && sGet(zeroRow, 'emittedPerCall') === 0
    && sGet(zeroRow, 'emittedSlots') === 0
    && zeroVisits && zeroVisits.length > 0 && zeroVisits.every((v) => v === 0));
  addCheck(
    'browser-probe-static-zero',
    staticZeroOk,
    probeSkipped
      ? 'probe skipped (fail-closed): no O(slots) static-zero evidence'
      : (zeroRow
        ? `0 changed slots -> strideVisits=${show(sGet(zeroRow, 'strideVisitsPerCall'))} emitted=${show(sGet(zeroRow, 'emittedPerCall'))} emittedSlots=${show(sGet(zeroRow, 'emittedSlots'))} visitCounts=${zeroVisits ? zeroVisits.join(',') : 'n/a'} (all must be 0)`
        : 'missing 0-changed-slots probe row'),
  );

  const emittedOk = Boolean(!probeSkipped
    && probeRows.length > 0
    && probeRows.every((r) => {
      if (!r) return false;
      const changed = sGet(r, 'changedSlots');
      const visits = sGet(r, 'visitCounts');
      return Number.isInteger(changed) && changed >= 0
        && sGet(r, 'emittedSlots') === changed
        && sGet(r, 'emittedPerCall') === changed
        && Array.isArray(visits) && visits.length > 0 && visits.every((v) => v === changed);
    }));
  addCheck(
    'browser-probe-emitted-equals-changed',
    emittedOk,
    probeSkipped
      ? 'probe skipped (fail-closed): no emitted==changed evidence'
      : probeRows.map((r) => `${r && show(sGet(r, 'changedSlots'))}->${r && show(sGet(r, 'emittedSlots'))}`).join(', ') || 'no probe rows',
  );

  const sortedRows = probeRows.filter((r) => r && Number.isInteger(sGet(r, 'changedSlots')))
    .slice()
    .sort((a, b) => sGet(a, 'changedSlots') - sGet(b, 'changedSlots'));
  const doublingPairs = [];
  for (const a of sortedRows) {
    const aChanged = sGet(a, 'changedSlots');
    if (!Number.isInteger(aChanged) || aChanged <= 0) continue;
    const b = sortedRows.find((r) => r && sGet(r, 'changedSlots') === aChanged * 2);
    if (!b) continue;
    const aVisits = num(sGet(a, 'strideVisitsPerCall'));
    const bVisits = num(sGet(b, 'strideVisitsPerCall'));
    if (aVisits === null || bVisits === null || aVisits <= 0) continue;
    doublingPairs.push({ from: aChanged, to: aChanged * 2, aVisits, bVisits, ratio: bVisits / aVisits });
  }
  const linearOk = Boolean(!probeSkipped
    && doublingPairs.length >= 2
    && doublingPairs.every((p) => p.ratio >= PROBE_LINEAR_MIN_RATIO && p.ratio <= PROBE_LINEAR_MAX_RATIO));
  addCheck(
    'browser-probe-linear-doubling',
    linearOk,
    probeSkipped
      ? 'probe skipped (fail-closed): no O(slots) linearity evidence'
      : `doubling pairs=${doublingPairs.length} ratios=${doublingPairs.map((p) => `${p.from}->${p.to}:${p.ratio.toFixed(3)}`).join(', ') || 'none'} (ideal 2.000, accept [${PROBE_LINEAR_MIN_RATIO}, ${PROBE_LINEAR_MAX_RATIO}], at least 2 pairs)`,
  );

  const timingsOk = Boolean(!probeSkipped
    && probeRows.length > 0
    && probeRows.every((r) => {
      if (!r) return false;
      const med = num(sGet(r, 'medianMsPerCall'));
      const times = sGet(r, 'timingsMs');
      return med !== null && med >= 0
        && Array.isArray(times) && times.length > 0 && times.every((t) => typeof t === 'number' && Number.isFinite(t) && t >= 0);
    }));
  addCheck(
    'browser-probe-timings-secondary-valid',
    timingsOk,
    probeSkipped
      ? 'probe skipped (fail-closed): timings not measured'
      : `rows=${probeRows.length} mediansMs=${probeRows.map((r) => (r ? show(sGet(r, 'medianMsPerCall')) : 'n/a')).join(',')} (presence/finiteness only; secondary evidence)`,
  );

  // Exact metrics expectation for the deterministic drill shape.
  const expectedPrePin = Math.min(cfg.forcedL3Count, PIN_ORDINAL);
  const expectedBlocked = Math.max(0, cfg.forcedL3Count - PIN_ORDINAL) + cfg.pinnedProbeUpdates;
  const expectedL3 = expectedPrePin + expectedBlocked;
  const tierCountsOk = Boolean(tierCounts
    && sGet(tierCounts, 'l1') === 1
    && sGet(tierCounts, 'l2') === 0
    && sGet(tierCounts, 'l3') === expectedL3
    && sGet(tierCounts, 'circuitOpened') === 1
    && sGet(tierCounts, 'pinnedComponents') === 0
    && sGet(tierCounts, 'circuitResets') === 1
    && sGet(tierCounts, 'l1ToL3') === 1
    && metrics
    && sGet(metrics, 'l3FallbackEventsTotal') === expectedL3
    && sGet(metrics, 'l3PinnedComponentsCount') === 0
    && sGet(metrics, 'circuitOpened') === 1
    && sGet(metrics, 'circuitResets') === 1);
  addCheck(
    'browser-metrics-tier-counts',
    tierCountsOk,
    `tierCounts l1=${tierCounts ? show(sGet(tierCounts, 'l1')) : 'n/a'} l2=${tierCounts ? show(sGet(tierCounts, 'l2')) : 'n/a'} l3=${tierCounts ? show(sGet(tierCounts, 'l3')) : 'n/a'} circuitOpened=${tierCounts ? show(sGet(tierCounts, 'circuitOpened')) : 'n/a'} pinnedComponents=${tierCounts ? show(sGet(tierCounts, 'pinnedComponents')) : 'n/a'} circuitResets=${tierCounts ? show(sGet(tierCounts, 'circuitResets')) : 'n/a'} l1ToL3=${tierCounts ? show(sGet(tierCounts, 'l1ToL3')) : 'n/a'} (expected l1=1,l2=0,l3=${expectedL3},circuitOpened=1,pinnedComponents=0,circuitResets=1,l1ToL3=1)`,
  );

  const byReason = metrics ? sGet(metrics, 'fallbackEventsByReason') : null;
  const expectedByReason = {};
  for (const key of FALLBACK_REASON_KEYS) expectedByReason[key] = 0;
  const forcedKey = FALLBACK_REASON_KEYS[cfg.forcedReasonCode];
  if (forcedKey) expectedByReason[forcedKey] += expectedPrePin;
  expectedByReason.CIRCUIT_OPEN += expectedBlocked;
  const reasonProblems = [];
  if (!isObj(byReason)) {
    reasonProblems.push('fallbackEventsByReason missing');
  } else {
    const keys = Object.keys(expectedByReason);
    for (const key of keys) {
      if (sGet(byReason, key) !== expectedByReason[key]) {
        reasonProblems.push(`${key}=${show(sGet(byReason, key))} (expected ${expectedByReason[key]})`);
      }
    }
    let extra = 0;
    try { extra = Object.keys(byReason).length - keys.length; } catch { extra = -1; }
    if (extra !== 0) reasonProblems.push(`unexpected key count delta ${extra}`);
  }
  addCheck(
    'browser-metrics-fallback-by-reason',
    reasonProblems.length === 0,
    reasonProblems.length === 0
      ? `forced reason ${forcedKey}=${expectedPrePin}, CIRCUIT_OPEN=${expectedBlocked}, all other reason keys 0 (exact match)`
      : reasonProblems.slice(0, 8).join('; '),
  );

  const rbTier = readback ? sGet(readback, 'tierCounts') : null;
  const rbReason = readback ? sGet(readback, 'fallbackEventsByReason') : null;
  const rbTierProblem = countMapProblem(rbTier, 'readback.tierCounts');
  const rbReasonProblem = countMapProblem(rbReason, 'readback.fallbackEventsByReason');
  const rbInstallError = readback ? sGet(readback, 'installError') : undefined;
  const rbPresentOk = Boolean(readback
    && sGet(readback, 'installed') === true
    && (rbInstallError === null || rbInstallError === undefined || rbInstallError === '')
    && rbTierProblem === null
    && rbReasonProblem === null
    && Number.isInteger(sGet(rbTier, 'l3'))
    && Number.isInteger(sGet(rbTier, 'circuitOpened'))
    && Number.isInteger(sGet(rbTier, 'pinnedComponents'))
    && Number.isInteger(sGet(rbTier, 'circuitResets')));
  addCheck(
    'browser-readback-present',
    rbPresentOk,
    `readback installed=${readback ? show(sGet(readback, 'installed')) : 'null'} source=${readback ? show(sGet(readback, 'source')) : 'null'} installError=${rbInstallError ? clipMessage(rbInstallError, 200) : 'none'} tierCountsProblem=${rbTierProblem || 'none'} fallbackProblem=${rbReasonProblem || 'none'}`,
  );

  const rbProblems = [];
  if (!rbPresentOk) {
    rbProblems.push('readback missing/invalid');
  } else {
    if (isObj(tierCounts)) {
      let tierKeys = [];
      let rbKeys = [];
      try { tierKeys = Object.keys(tierCounts); } catch { tierKeys = []; }
      try { rbKeys = Object.keys(rbTier); } catch { rbKeys = []; }
      for (const key of tierKeys) {
        if (sGet(rbTier, key) !== sGet(tierCounts, key)) rbProblems.push(`tierCounts.${key} raw=${show(sGet(tierCounts, key))} readback=${show(sGet(rbTier, key))}`);
      }
      for (const key of rbKeys) {
        if (!Object.prototype.hasOwnProperty.call(tierCounts, key)) rbProblems.push(`tierCounts.${key} only in readback`);
      }
      for (const key of FALLBACK_REASON_KEYS) {
        if (sGet(rbReason, key) !== sGet(byReason, key)) rbProblems.push(`fallbackEventsByReason.${key} raw=${show(sGet(byReason, key))} readback=${show(sGet(rbReason, key))}`);
      }
      if (metrics) {
        for (const key of ['l3FallbackEventsTotal', 'l3PinnedComponentsCount', 'circuitOpened', 'circuitResets']) {
          if (readback && sGet(readback, key) !== sGet(metrics, key)) {
            rbProblems.push(`${key} raw=${show(sGet(metrics, key))} readback=${show(sGet(readback, key))}`);
          }
        }
      }
    } else {
      rbProblems.push('raw metrics missing');
    }
  }
  addCheck(
    'browser-readback-matches-raw',
    rbProblems.length === 0,
    rbProblems.length === 0
      ? 'readback tierCounts/fallbackEventsByReason/aliases equal raw metrics snapshot'
      : rbProblems.slice(0, 8).join('; '),
  );

  return {
    ok: checks.length > 0 && checks.every((c) => c.ok === true),
    checks,
  };
}

// ---------------------------------------------------------------------------
// Lazy driver resolution (read-only reuse of the locked typora checkout)
// ---------------------------------------------------------------------------

export function resolveCircuitDrillPlaywright(options = {}) {
  const o = isObj(options) ? options : {};
  const env = isObj(o.env) ? o.env : process.env;
  const envRoot = env && typeof env.AUDIT_TYPORA_ROOT === 'string' && env.AUDIT_TYPORA_ROOT
    ? path.resolve(env.AUDIT_TYPORA_ROOT)
    : null;
  const explicitOpt = typeof o.typoraRoot === 'string' && o.typoraRoot ? path.resolve(o.typoraRoot) : null;
  const explicit = explicitOpt || envRoot;
  const candidates = [];
  if (explicit) {
    // An explicit root is authoritative: a bad explicit root must fail closed
    // (never silently fall through to another checkout / Chrome launch).
    candidates.push(explicit);
  } else {
    const mainRoot = resolveMainCheckoutRoot(o.cwd || process.cwd());
    if (mainRoot) {
      candidates.push(path.resolve(mainRoot, 'typora-wt-audit'));
      candidates.push(path.resolve(mainRoot, 'typora'));
    }
    candidates.push(path.resolve(AUDIT_ROOT, '..', 'typora-wt-audit'));
    candidates.push(path.resolve(AUDIT_ROOT, '..', 'typora'));
  }
  const tried = [];
  const seen = new Set();
  for (const root of candidates) {
    if (seen.has(root)) continue;
    seen.add(root);
    if (!fs.existsSync(path.join(root, 'package.json'))) {
      tried.push(`${root}: no package.json`);
      continue;
    }
    try {
      const pw = loadPlaywright({ typoraRoot: root });
      const chromium = pw && pw.playwright ? pw.playwright.chromium : null;
      if (!chromium || typeof chromium.launch !== 'function') {
        tried.push(`${root}: chromium.launch missing`);
        continue;
      }
      return {
        ok: true,
        chromium,
        info: {
          typoraRoot: root,
          playwrightVersion: pw.version || null,
          resolvedFrom: 'read-only typora checkout reuse (no npm install)',
        },
        tried,
      };
    } catch (err) {
      tried.push(`${root}: ${clipMessage(err, 200)}`);
    }
  }
  return {
    ok: false,
    chromium: null,
    info: null,
    reason: `browser driver unavailable (no npm install attempted). Tried: ${tried.join(' | ') || '(no candidates)'}`,
    tried,
  };
}

// ---------------------------------------------------------------------------
// Main driver
// ---------------------------------------------------------------------------

function isBrowserArmRequested(o) {
  if (!isObj(o)) return false;
  if (o.realBrowser === true) return true;
  if (o.browser !== undefined && o.browser !== null) return true;
  if (o.browserDriver !== undefined && o.browserDriver !== null) return true;
  if (o.chromium !== undefined && o.chromium !== null) return true;
  if (typeof o.launchBrowser === 'function') return true;
  if (typeof o.loadChromium === 'function') return true;
  if (isObj(o.slot) && typeof o.slot.teamDir === 'string' && o.slot.teamDir) return true;
  if (typeof o.teamDir === 'string' && o.teamDir) return true;
  if (typeof o.typoraRoot === 'string' && o.typoraRoot) return true;
  return false;
}

function attachPageListeners(page, pageErrors, consoleErrors) {
  if (!page || typeof page.on !== 'function') return;
  try {
    page.on('pageerror', (err) => {
      if (pageErrors.length < 50) pageErrors.push({ message: clipMessage(err, 400) });
    });
  } catch { /* ignore */ }
  try {
    page.on('console', (msg) => {
      try {
        if (msg && typeof msg.type === 'function' && msg.type() === 'error' && consoleErrors.length < 50) {
          consoleErrors.push({ message: clipMessage(typeof msg.text === 'function' ? msg.text() : '', 400) });
        }
      } catch { /* ignore */ }
    });
  } catch { /* ignore */ }
}

export async function runCircuitDrillBrowserDriver(options = {}) {
  const o = isObj(options) ? options : {};
  if (!isBrowserArmRequested(o)) {
    return {
      schemaVersion: CIRCUIT_DRILL_BROWSER_SCHEMA_VERSION,
      mode: 'browser',
      requested: false,
      ok: false,
      status: 'not-run',
      reason: 'browser arm not requested (pass realBrowser: true, a slot/teamDir config, or an injected browser/chromium driver)',
      stage: null,
      driver: null,
      checks: [{ id: 'browser-driven', ok: false, detail: 'not-run: browser arm not requested' }],
      slot: { status: 'not-acquired', chromeLockHeld: false },
      cleanup: { contextClosed: false, browserClosed: false, slotReleased: false },
      pageErrors: [],
      consoleErrors: [],
      readback: null,
      metrics: null,
      probe: null,
      drill: null,
      raw: null,
      environment: null,
    };
  }

  const config = normalizeBrowserDrillOptions(o);
  const startedAtMs = Date.now();
  const env = isObj(o.env) ? o.env : process.env;
  const auditRoot = typeof o.auditRoot === 'string' && o.auditRoot ? path.resolve(o.auditRoot) : AUDIT_ROOT;
  const log = typeof o.log === 'function' ? o.log : () => {};
  const timeoutMs = typeof o.timeoutMs === 'number' && Number.isFinite(o.timeoutMs) && o.timeoutMs > 0 ? Math.floor(o.timeoutMs) : 60000;
  const cwd = typeof o.cwd === 'string' && o.cwd ? o.cwd : process.cwd();
  const viewportRaw = isObj(o.viewport) ? o.viewport : DEFAULT_BROWSER_VIEWPORT;
  const viewport = {
    width: Number.isInteger(viewportRaw.width) && viewportRaw.width > 0 ? viewportRaw.width : DEFAULT_BROWSER_VIEWPORT.width,
    height: Number.isInteger(viewportRaw.height) && viewportRaw.height > 0 ? viewportRaw.height : DEFAULT_BROWSER_VIEWPORT.height,
    deviceScaleFactor: typeof viewportRaw.deviceScaleFactor === 'number' && Number.isFinite(viewportRaw.deviceScaleFactor) && viewportRaw.deviceScaleFactor > 0
      ? viewportRaw.deviceScaleFactor
      : 1,
  };

  const injectedBrowser = o.browser !== undefined && o.browser !== null
    ? o.browser
    : (o.browserDriver !== undefined && o.browserDriver !== null ? o.browserDriver : null);
  const injectedChromium = o.chromium !== undefined && o.chromium !== null ? o.chromium : null;
  const injectedLoadChromium = typeof o.loadChromium === 'function' ? o.loadChromium : null;
  const injectedLaunchBrowser = typeof o.launchBrowser === 'function' ? o.launchBrowser : null;
  const injectedLauncher = Boolean(injectedBrowser || injectedChromium || injectedLoadChromium || injectedLaunchBrowser);
  if (injectedBrowser && typeof injectedBrowser.newContext !== 'function') {
    throw new TypeError('runCircuitDrillBrowserDriver: injected browser must provide newContext()');
  }
  if (injectedChromium && typeof injectedChromium.launch !== 'function') {
    throw new TypeError('runCircuitDrillBrowserDriver: injected chromium must provide launch()');
  }

  const slotCfg = isObj(o.slot) ? o.slot : null;
  const explicitSlot = Boolean((slotCfg && typeof slotCfg.teamDir === 'string' && slotCfg.teamDir)
    || (typeof o.teamDir === 'string' && o.teamDir));
  const shouldLeaseSlot = explicitSlot || !injectedLauncher;
  const configPayload = {
    windowMs: config.windowMs,
    pinThreshold: config.pinThreshold,
    ringSize: config.ringSize,
    forcedL3Count: config.forcedL3Count,
    forcedReasonCode: config.forcedReasonCode,
    pinnedProbeUpdates: config.pinnedProbeUpdates,
    slotIdLabel: config.slotIdLabel,
    totalProbeSlots: config.totalProbeSlots,
    probeChangedCounts: config.probeChangedCounts.slice(),
    probeRepeats: config.probeRepeats,
    skipProbe: config.skipProbe,
  };

  const pageErrors = [];
  const consoleErrors = [];
  const cleanup = { contextClosed: false, browserClosed: false, slotReleased: false };
  let slotHandle = null;
  let slotStatus = {
    status: shouldLeaseSlot ? 'not-acquired' : 'skipped-injected-driver',
    chromeLockHeld: false,
  };
  let browser = injectedBrowser;
  let chromium = injectedChromium;
  let playwrightInfo = null;
  let chromePath = null;
  let launchedByRunner = false;
  let context = null;
  let page = null;
  let failure = null;
  let result = null;
  const fail = (status, stage, reason, extra = null) => {
    if (!failure) failure = { status, stage, reason: String(reason), extra };
  };
  const driverKind = injectedLauncher ? 'injected' : 'playwright';

  try {
    // 1. Resolve a browser driver (no browser launched, no slot leased yet).
    if (!browser && !injectedLaunchBrowser) {
      if (chromium) {
        if (typeof chromium.launch !== 'function') {
          fail('not-run', 'browser', 'injected chromium has no launch()');
        }
      } else if (injectedLoadChromium) {
        let resolved = null;
        try {
          resolved = await injectedLoadChromium({ env, typoraRoot: o.typoraRoot, cwd });
        } catch (err) {
          fail('not-run', 'browser', `browser driver unavailable: ${clipMessage(err, 400)}`);
        }
        if (!failure) {
          if (!resolved || resolved.ok !== true || !resolved.chromium || typeof resolved.chromium.launch !== 'function') {
            fail('not-run', 'browser', (resolved && resolved.reason) || 'browser driver unavailable (no chromium.launch)');
          } else {
            chromium = resolved.chromium;
            playwrightInfo = resolved.info || null;
          }
        }
      } else {
        const resolved = resolveCircuitDrillPlaywright({ env, typoraRoot: o.typoraRoot, cwd });
        if (!resolved.ok) {
          fail('not-run', 'browser', resolved.reason);
        } else {
          chromium = resolved.chromium;
          playwrightInfo = resolved.info || null;
        }
      }
    }

    // 2. .team/slots lease (ONE slot, atomic wx create; never touches chrome.lock).
    if (!failure && shouldLeaseSlot) {
      const teamDir = slotCfg && typeof slotCfg.teamDir === 'string' && slotCfg.teamDir
        ? slotCfg.teamDir
        : (typeof o.teamDir === 'string' && o.teamDir ? o.teamDir : resolveMainCheckoutRoot(cwd));
      if (!teamDir) {
        fail('not-run', 'slot', 'unable to locate main checkout .team/ (pass slot/teamDir or run from the repo)');
      } else {
        const owner = (slotCfg && typeof slotCfg.owner === 'string' && slotCfg.owner)
          || (typeof o.slotOwner === 'string' && o.slotOwner)
          || DEFAULT_SLOT_OWNER;
        const task = (slotCfg && typeof slotCfg.task === 'string' && slotCfg.task)
          || (typeof o.slotTask === 'string' && o.slotTask)
          || DEFAULT_SLOT_TASK;
        const pidRaw = slotCfg && slotCfg.pid !== undefined ? slotCfg.pid : o.slotPid;
        const pid = Number.isInteger(pidRaw) && pidRaw > 0 ? pidRaw : undefined;
        const nowFn = typeof o.now === 'function' ? o.now : undefined;
        slotHandle = acquireLocalSlot({ teamDir, owner, task, pid, now: nowFn });
        slotStatus = summarizeSlotHandle(slotHandle);
        if (!slotHandle.ok) {
          fail('not-run', 'slot', `slot unavailable: ${slotHandle.reason || 'unknown'}`);
        } else {
          log(`[circuit-drill-browser] slot acquired: ${slotHandle.slotFile}`);
        }
      }
    }

    // 3. Launch the browser if the caller did not inject one.
    if (!failure && !browser) {
      if (injectedLaunchBrowser) {
        try {
          browser = await injectedLaunchBrowser({ env, chromePath: typeof o.chromePath === 'string' ? o.chromePath : null, headless: o.headless !== false, auditRoot, log });
          launchedByRunner = true;
        } catch (err) {
          fail('not-run', 'launch', `browser launch failed: ${clipMessage(err, 400)}`);
        }
      } else {
        chromePath = typeof o.chromePath === 'string' && o.chromePath ? o.chromePath : resolveChromeExecutable(env);
        try {
          browser = await chromium.launch({
            executablePath: chromePath || undefined,
            headless: o.headless !== false,
            args: ['--no-sandbox'],
          });
          launchedByRunner = true;
        } catch (err) {
          fail('not-run', 'launch', `browser launch failed: ${clipMessage(err, 400)}`);
        }
      }
    }

    // 4. Context -> page.
    if (!failure) {
      if (!browser || typeof browser.newContext !== 'function') {
        fail('driver-error', 'browser', 'browser object has no newContext()');
      }
    }
    if (!failure) {
      try {
        context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height }, deviceScaleFactor: viewport.deviceScaleFactor });
      } catch (err) {
        fail('driver-error', 'context', `browser.newContext failed: ${clipMessage(err, 400)}`);
      }
    }
    if (!failure) {
      if (!context || typeof context.newPage !== 'function') {
        fail('driver-error', 'context', 'newContext() returned no newPage()');
      }
    }
    if (!failure) {
      try {
        page = await context.newPage();
        attachPageListeners(page, pageErrors, consoleErrors);
      } catch (err) {
        fail('driver-error', 'page', `newPage failed: ${clipMessage(err, 400)}`);
      }
    }

    // 5. Load the self-contained drill page (real runtime bundle inline).
    if (!failure) {
      if (!page || typeof page.setContent !== 'function') {
        fail('driver-error', 'page', 'page.setContent unavailable');
      } else {
        let html = null;
        try {
          html = buildCircuitDrillHtml(auditRoot);
        } catch (err) {
          fail('driver-error', 'harness', `failed to build drill page: ${clipMessage(err, 400)}`);
        }
        if (!failure) {
          try {
            await page.setContent(html, { waitUntil: 'load', timeout: timeoutMs });
          } catch (err) {
            fail('driver-error', 'page', `page.setContent failed: ${clipMessage(err, 400)}`);
          }
        }
      }
    }

    // 6. Evaluate the in-page drill + readback hook, then evaluate checks.
    let raw = null;
    if (!failure) {
      try {
        raw = await page.evaluate(invokeCircuitDrillInPage, configPayload);
      } catch (err) {
        fail('driver-error', 'evaluate', `page drill evaluate failed: ${clipMessage(err, 500)}`);
      }
    }
    if (!failure) {
      let readback = null;
      try {
        readback = await page.evaluate(readCircuitDrillReadbackInPage);
      } catch (err) {
        readback = {
          installed: false,
          installError: `readback evaluate failed: ${clipMessage(err, 400)}`,
          schemaVersion: null,
          tierCounts: null,
          fallbackEventsByReason: null,
          stats: null,
          source: null,
        };
      }
      const rawObj = isObj(raw) ? raw : null;
      const rawInstalledOk = Boolean(rawObj
        && rawObj.installed === true
        && (rawObj.error === null || rawObj.error === undefined)
        && rawObj.schemaVersion === CIRCUIT_DRILL_BROWSER_SCHEMA_VERSION);
      const evaluated = evaluateCircuitDrillBrowserChecks({
        raw: rawObj,
        readback: isObj(readback) ? readback : null,
        pageErrors: pageErrors.slice(),
        config,
      });
      if (!rawInstalledOk) {
        failure = {
          status: 'invalid-result',
          stage: 'evaluate',
          reason: rawObj && rawObj.error
            ? `page drill returned error: ${clipMessage(rawObj.error, 500)}`
            : 'page drill returned invalid result (missing installed=true/schemaVersion)',
          extra: { checks: evaluated.checks, raw: rawObj, readback: isObj(readback) ? readback : null },
        };
      } else {
        result = {
          status: 'driven',
          ok: evaluated.ok === true,
          reason: null,
          stage: null,
          checks: evaluated.checks,
          raw: rawObj,
          readback: isObj(readback) ? readback : null,
        };
      }
    }
  } catch (err) {
    fail('driver-error', 'driver', `unexpected driver error: ${clipMessage(err && err.stack ? err.stack : err, 500)}`);
  } finally {
    if (context) {
      try { await context.close(); cleanup.contextClosed = true; } catch (err) { cleanup.contextCloseError = clipMessage(err, 200); }
    }
    if (launchedByRunner && browser) {
      try { await browser.close(); cleanup.browserClosed = true; } catch (err) { cleanup.browserCloseError = clipMessage(err, 200); }
    }
    if (slotHandle && slotHandle.ok) {
      try {
        const rel = releaseLocalSlot({
          slotPath: slotHandle.slotPath,
          owner: slotHandle.owner,
          pid: slotHandle.pid,
          now: typeof o.now === 'function' ? o.now : undefined,
        });
        slotStatus = {
          ...slotStatus,
          released: rel.released === true,
          releaseOk: rel.ok === true,
          releasedTo: rel.releasedToBasename || null,
          lockExistsAfterRelease: rel.lockExistsAfterRelease === true,
          releaseReason: rel.reason || null,
        };
        cleanup.slotReleased = rel.released === true;
        log(`[circuit-drill-browser] slot release: ${rel.ok ? `renamed to ${rel.releasedToBasename}` : rel.reason}`);
      } catch (err) {
        slotStatus = { ...slotStatus, released: false, releaseOk: false, releaseReason: `release threw: ${clipMessage(err, 200)}` };
      }
    }
  }

  const final = failure
    ? {
        status: failure.status,
        ok: false,
        reason: failure.reason,
        stage: failure.stage,
        checks: failure.extra && Array.isArray(failure.extra.checks)
          ? failure.extra.checks
          : [{ id: 'browser-driven', ok: false, detail: `${failure.status}${failure.stage ? `/${failure.stage}` : ''}: ${failure.reason}` }],
        raw: failure.extra && failure.extra.raw !== undefined ? failure.extra.raw : null,
        readback: failure.extra && failure.extra.readback !== undefined ? failure.extra.readback : null,
      }
    : {
        status: result ? result.status : 'not-run',
        ok: result ? result.ok === true : false,
        reason: result ? result.reason : 'no result produced',
        stage: result ? result.stage : null,
        checks: result && Array.isArray(result.checks) ? result.checks : [],
        raw: result ? result.raw : null,
        readback: result ? result.readback : null,
      };

  const rawCopy = final.raw ? safeCopy(final.raw) : null;
  const readbackCopy = final.readback ? safeCopy(final.readback) : null;
  const checks = (Array.isArray(final.checks) ? final.checks : []).map((c) => ({
    id: c && c.id ? String(c.id) : 'unknown',
    ok: Boolean(c && c.ok === true),
    detail: c && c.detail !== undefined ? String(c.detail) : '',
  }));
  const ok = final.ok === true && checks.length > 0 && checks.every((c) => c.ok === true);
  const drill = rawCopy && isObj(rawCopy.drill) ? rawCopy.drill : null;
  const metrics = rawCopy && isObj(rawCopy.metrics) ? rawCopy.metrics : null;
  const probe = drill && isObj(drill.probe) ? drill.probe : null;

  return {
    schemaVersion: CIRCUIT_DRILL_BROWSER_SCHEMA_VERSION,
    mode: 'browser',
    requested: true,
    ok,
    status: final.status,
    reason: final.reason || null,
    stage: final.stage || null,
    driver: driverKind,
    checks,
    slot: safeCopy(slotStatus),
    cleanup: { ...cleanup },
    pageErrors: pageErrors.slice(),
    consoleErrors: consoleErrors.slice(),
    readback: readbackCopy,
    metrics,
    probe,
    drill,
    raw: rawCopy,
    environment: safeCopy({
      runner: 'tools/m2/circuit-drill-browser.mjs (M352)',
      nodeVersion: process.version,
      platform: `${process.platform}-${process.arch}`,
      driver: driverKind,
      playwright: playwrightInfo,
      chromePath: chromePath || null,
      headless: o.headless !== false,
      auditRoot,
      viewport,
      clockMode: 'real-performance-now',
      formalWindow: false,
      timingMeasured: false,
      chromeLockHeld: false,
      startedAt: new Date(startedAtMs).toISOString(),
      durationMs: Math.max(0, Date.now() - startedAtMs),
    }),
  };
}
