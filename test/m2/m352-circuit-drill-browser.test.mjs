// M352: pure-Node toothy tests for tools/m2/circuit-drill-browser.mjs and its
// wiring into tools/m2/circuit-drill.mjs.
// No Chrome/Playwright is launched: a Playwright-shaped fake browser drives the
// whole orchestration, and the in-page harness is exercised for real by running
// the serialized functions in Node/vm against the real runtime modules.
// Slot tests use temp `.team/slots` directories only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  CIRCUIT_DRILL_BROWSER_SCHEMA_VERSION,
  BROWSER_DRILL_MODULES_GLOBAL,
  BROWSER_DRILL_RUNTIME_ENTRIES,
  DEFAULT_BROWSER_DRILL,
  normalizeBrowserDrillOptions,
  runCircuitDrillCore,
  readCircuitDrillReadbackRaw,
  invokeCircuitDrillInPage,
  readCircuitDrillReadbackInPage,
  evaluateCircuitDrillBrowserChecks,
  buildCircuitDrillBundleSource,
  buildCircuitDrillHarnessSource,
  buildCircuitDrillHtml,
  resolveCircuitDrillPlaywright,
  runCircuitDrillBrowserDriver,
} from '../../tools/m2/circuit-drill-browser.mjs';
import {
  runNodeCircuitDrill,
  runWindowResetDrill,
  buildCircuitDrillSection,
  runBrowserCircuitDrill,
} from '../../tools/m2/circuit-drill.mjs';
import { FALLBACK_REASON_CODES } from '../../src/runtime/metrics.mjs';
import { L3_WINDOW_MS, L3_PIN_THRESHOLD } from '../../src/runtime/fallback.mjs';
import { inspectTeamSlots } from '../../tools/m2/local-dual-run.mjs';
import * as fallbackModule from '../../src/runtime/fallback.mjs';
import * as metricsModule from '../../src/runtime/metrics.mjs';
import * as slotsUpdateModule from '../../src/runtime/slots-update.mjs';
import * as deltaProbeModule from '../../src/fallback-policy/circuit/delta-probe.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..', '..');
const BROWSER_MODULE_PATH = path.join(AUDIT_ROOT, 'tools', 'm2', 'circuit-drill-browser.mjs');
const MODULE_MAP = Object.freeze({
  'src/runtime/fallback.mjs': fallbackModule,
  'src/runtime/metrics.mjs': metricsModule,
  'src/runtime/slots-update.mjs': slotsUpdateModule,
  'src/fallback-policy/circuit/delta-probe.mjs': deltaProbeModule,
});

const EXPECTED_CHECK_IDS = Object.freeze([
  'browser-harness-installed',
  'browser-no-page-errors',
  'browser-pin-at-sixth',
  'browser-threshold-boundary-five-not-pinned',
  'browser-window-count-at-pin',
  'browser-forced-span-within-window',
  'browser-post-pin-forced-blocked',
  'browser-circuit-opened-once',
  'browser-pinned-zero-ir-attempts',
  'browser-pinned-updates-blocked',
  'browser-pinned-no-l1-mutation',
  'browser-pinned-sticky',
  'browser-offscreen-unpins',
  'browser-offscreen-metrics-reset',
  'browser-remount-recovers-l1',
  'browser-probe-static-zero',
  'browser-probe-emitted-equals-changed',
  'browser-probe-linear-doubling',
  'browser-probe-timings-secondary-valid',
  'browser-metrics-tier-counts',
  'browser-metrics-fallback-by-reason',
  'browser-readback-present',
  'browser-readback-matches-raw',
]);

function tmpDir(t, prefix = 'm352-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  return dir;
}

function makeTeamDir(t) {
  const root = tmpDir(t, 'm352-team-');
  fs.mkdirSync(path.join(root, '.team', 'slots'), { recursive: true });
  return root;
}

function checkById(result, id) {
  const c = (result.checks || []).find((x) => x.id === id);
  assert.ok(c, `expected check ${id} to exist (got ${(result.checks || []).map((x) => x.id).join(', ')})`);
  return c;
}

function failedCheckIds(result) {
  return (result.checks || []).filter((c) => c.ok !== true).map((c) => c.id);
}

// ---------------------------------------------------------------------------
// Real in-page harness globals (Node replay; same code the browser executes)
// ---------------------------------------------------------------------------

function installRealHarnessGlobals() {
  const has = (k) => Object.prototype.hasOwnProperty.call(globalThis, k);
  const saved = [
    ['__CircuitDrillModules', has('__CircuitDrillModules'), globalThis.__CircuitDrillModules],
    ['__auditCircuitDrill', has('__auditCircuitDrill'), globalThis.__auditCircuitDrill],
    ['__auditCircuitDrillState', has('__auditCircuitDrillState'), globalThis.__auditCircuitDrillState],
    ['__auditCircuitDrillInstallError', has('__auditCircuitDrillInstallError'), globalThis.__auditCircuitDrillInstallError],
  ];
  globalThis.__CircuitDrillModules = {
    __load(id) {
      const mod = MODULE_MAP[id];
      if (!mod) throw new Error(`unknown bundled module: ${id}`);
      return mod;
    },
  };
  globalThis.__auditCircuitDrill = {
    installed: true,
    schemaVersion: CIRCUIT_DRILL_BROWSER_SCHEMA_VERSION,
    run: runCircuitDrillCore,
    readback: readCircuitDrillReadbackRaw,
  };
  delete globalThis.__auditCircuitDrillState;
  delete globalThis.__auditCircuitDrillInstallError;
  return function restore() {
    for (const [key, had, value] of saved) {
      if (had) globalThis[key] = value; else delete globalThis[key];
    }
  };
}

async function withRealHarness(fn) {
  const restore = installRealHarnessGlobals();
  try {
    return await fn();
  } finally {
    restore();
  }
}

function runCoreInNode(options = {}) {
  const config = normalizeBrowserDrillOptions(options);
  const restore = installRealHarnessGlobals();
  try {
    const raw = runCircuitDrillCore(config);
    const readback = readCircuitDrillReadbackRaw();
    return { config, raw, readback };
  } finally {
    restore();
  }
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

// ---------------------------------------------------------------------------
// Playwright-shaped fake browser (records ops; runs the real in-page core)
// ---------------------------------------------------------------------------

async function defaultPageEvaluate(fn, arg) {
  if (fn === invokeCircuitDrillInPage) return fn(arg);
  if (fn === readCircuitDrillReadbackInPage) return fn();
  throw new Error(`fake page: unexpected evaluate ${fn && fn.name}`);
}

function createFakeBrowser(config = {}) {
  const state = {
    config,
    contexts: [],
    pages: [],
    evaluateCalls: [],
    setContentCalls: [],
    newContextCalls: [],
    closed: false,
    closedEvents: [],
  };
  function makePage(context) {
    const page = {
      listeners: Object.create(null),
      context,
      on(event, handler) {
        if (!page.listeners[event]) page.listeners[event] = [];
        page.listeners[event].push(handler);
      },
      emit(event, arg) {
        for (const h of page.listeners[event] || []) h(arg);
      },
      async setContent(html, opts) {
        state.setContentCalls.push({ html, opts });
        if (typeof state.config.setContent === 'function') return state.config.setContent(html, opts, page, state);
        if (state.config.setContentThrows) throw new Error(state.config.setContentThrows);
      },
      async evaluate(fn, arg) {
        const name = fn && fn.name;
        state.evaluateCalls.push({ name, arg });
        const defaultResult = async () => {
          if (typeof state.config.defaultEvaluate === 'function') return state.config.defaultEvaluate(fn, arg, page, state);
          return defaultPageEvaluate(fn, arg);
        };
        if (typeof state.config.onEvaluate === 'function') {
          return state.config.onEvaluate({ fn, name, arg, page, state, defaultResult });
        }
        return defaultResult();
      },
    };
    return page;
  }
  const browser = {
    async newContext(opts) {
      state.newContextCalls.push(opts);
      if (typeof state.config.newContext === 'function') return state.config.newContext(opts, state);
      if (state.config.newContextThrows) throw new Error(state.config.newContextThrows);
      const context = {
        id: state.contexts.length + 1,
        opts,
        closed: false,
        async newPage() {
          if (state.config.newPageThrows) throw new Error(state.config.newPageThrows);
          const page = makePage(context);
          state.pages.push(page);
          return page;
        },
        async close() {
          if (context.closed) return;
          context.closed = true;
          state.closedEvents.push('context.close');
          if (state.config.contextCloseThrows) throw new Error(state.config.contextCloseThrows);
        },
      };
      state.contexts.push(context);
      return context;
    },
    async close() {
      state.closed = true;
      state.closedEvents.push('browser.close');
      if (state.config.browserCloseThrows) throw new Error(state.config.browserCloseThrows);
    },
  };
  return { browser, state };
}

function createFakeChromium(target, launchLog = []) {
  return {
    async launch(opts) {
      launchLog.push(opts);
      if (typeof target === 'function') return target(opts);
      if (target instanceof Error) throw target;
      return target;
    },
  };
}

// ---------------------------------------------------------------------------
// Happy path: real runtime drill through a fake Playwright-shaped browser
// ---------------------------------------------------------------------------

test('M352 teeth: real in-page drill via injected fake browser passes all 23 checks without launching Chrome', async () => {
  const { browser, state } = createFakeBrowser();
  const result = await withRealHarness(() => runCircuitDrillBrowserDriver({
    browser,
    // A broken explicit browser root must NOT be consulted when a browser is
    // injected: proves the driver resolves Playwright lazily only when needed.
    env: { AUDIT_TYPORA_ROOT: path.join(os.tmpdir(), `m352-unused-${process.pid}`) },
  }));

  assert.equal(result.ok, true, `failed: ${JSON.stringify(result.checks.filter((c) => !c.ok))}`);
  assert.equal(result.status, 'driven');
  assert.equal(result.requested, true);
  assert.equal(result.driver, 'injected');
  assert.equal(result.schemaVersion, CIRCUIT_DRILL_BROWSER_SCHEMA_VERSION);
  assert.equal(result.checks.length, EXPECTED_CHECK_IDS.length);
  assert.deepEqual(result.checks.map((c) => c.id), EXPECTED_CHECK_IDS);
  assert.equal(result.checks.every((c) => c.ok === true), true);

  // No Chrome: one fake context/page, closed in finally; injected browser is
  // caller-owned so the driver must not close it, and no slot was leased.
  assert.equal(state.newContextCalls.length, 1);
  assert.equal(state.contexts.length, 1);
  assert.equal(state.contexts[0].closed, true);
  assert.equal(state.closed, false);
  assert.deepEqual(state.closedEvents, ['context.close']);
  assert.equal(result.slot.status, 'skipped-injected-driver');
  assert.equal(result.slot.chromeLockHeld, false);
  assert.equal(result.cleanup.contextClosed, true);
  assert.equal(result.cleanup.browserClosed, false);
  assert.equal(result.cleanup.slotReleased, false);
  assert.equal(result.environment.formalWindow, false);
  assert.equal(result.environment.timingMeasured, false);
  assert.equal(result.environment.chromeLockHeld, false);
  assert.equal(result.environment.clockMode, 'real-performance-now');
  assert.equal(state.evaluateCalls.map((c) => c.name).join(','), 'invokeCircuitDrillInPage,readCircuitDrillReadbackInPage');

  // The drill page is self-contained (real bundle + harness), no node: require.
  assert.equal(state.setContentCalls.length, 1);
  const html = state.setContentCalls[0].html;
  assert.ok(html.includes(BROWSER_DRILL_MODULES_GLOBAL));
  assert.ok(html.includes('__auditCircuitDrill'));
  assert.ok(html.includes('data-drill="m352-circuit-drill-browser"'));
  assert.ok(!/require\(\s*['"]node:/.test(html), 'page harness must not require node: builtins');

  // Raw observations from the real runtime.
  const raw = result.raw;
  assert.equal(raw.installed, true);
  assert.equal(raw.error, null);
  assert.equal(raw.config.clockMode, 'real-performance-now');
  assert.equal(raw.config.windowMs, L3_WINDOW_MS);
  assert.equal(raw.config.pinThreshold, L3_PIN_THRESHOLD);
  assert.equal(raw.drill.slotId, 1);
  assert.deepEqual(raw.drill.forcedL3Events.map((e) => e.pinnedL3), [false, false, false, false, false, true, true, true]);
  assert.deepEqual(raw.drill.forcedL3Events.map((e) => e.circuitOpened), [false, false, false, false, false, true, false, false]);
  assert.deepEqual(raw.drill.forcedL3Events.slice(5).map((e) => e.l3EventsInWindow), [6, 6, 6]);
  assert.deepEqual(raw.drill.forcedL3Events.slice(6).map((e) => [e.blocked, e.reasonCode]), [[true, FALLBACK_REASON_CODES.CIRCUIT_OPEN], [true, FALLBACK_REASON_CODES.CIRCUIT_OPEN]]);
  assert.equal(raw.drill.firstPinnedIndex, 6);
  assert.ok(raw.drill.spanMs >= 0 && raw.drill.spanMs < L3_WINDOW_MS, 'real-clock span stays inside the 1s window');

  // Pinned phase: zero IR attempts, every update blocked, no L1 mutation.
  assert.equal(raw.drill.pinnedPhase.irAttemptsDelta, 0);
  assert.equal(raw.drill.pinnedPhase.recordTierDelta, 0);
  assert.equal(raw.drill.pinnedPhase.blockedUpdates, 14);
  assert.equal(raw.drill.pinnedPhase.blockedDelta, 14);
  assert.equal(raw.drill.pinnedPhase.l1Writes, 0);
  assert.equal(raw.drill.pinnedPhase.progressBefore, raw.drill.pinnedPhase.progressAfter);
  assert.equal(raw.drill.pinnedPhase.isPinnedAfterProbe, true);

  // Offscreen/dispose via runtime.unmountInstance unpins; remount recovers L1.
  assert.equal(raw.drill.offscreen.method, 'runtime.unmountInstance');
  assert.equal(raw.drill.offscreen.detachGuardDelta, 1);
  assert.equal(raw.drill.offscreen.unmountOk, true);
  assert.equal(raw.drill.offscreen.stateAfterDetachNull, true);
  assert.equal(raw.drill.offscreen.isPinnedAfterDetach, false);
  assert.equal(raw.drill.offscreen.metricsAfterDetach.tierCounts.pinnedComponents, 0);
  assert.equal(raw.drill.offscreen.metricsAfterDetach.tierCounts.circuitResets, 1);
  assert.equal(raw.drill.remount.tier, 1);
  assert.equal(raw.drill.remount.changed, true);
  assert.equal(raw.drill.remount.pinned, false);
  assert.equal(raw.drill.remount.l3FallbackCount, 0);
  assert.equal(raw.drill.remount.l3EventsInWindow, 0);

  // Probe: exact deterministic counters, static zero, near-linear doubling.
  const rows = new Map(raw.drill.probe.rows.map((r) => [r.changedSlots, r]));
  assert.deepEqual(raw.drill.probe.rows.map((r) => r.changedSlots), [0, 100, 200, 400, 800]);
  assert.equal(rows.get(0).strideVisitsPerCall, 0);
  assert.equal(rows.get(0).emittedPerCall, 0);
  assert.deepEqual(rows.get(0).visitCounts, [0, 0, 0, 0, 0]);
  for (const n of [100, 200, 400, 800]) {
    assert.equal(rows.get(n).strideVisitsPerCall, n);
    assert.equal(rows.get(n).emittedSlots, n);
    assert.deepEqual(rows.get(n).visitCounts, [n, n, n, n, n]);
    assert.equal(typeof rows.get(n).medianMsPerCall, 'number');
    assert.ok(Number.isFinite(rows.get(n).medianMsPerCall) && rows.get(n).medianMsPerCall >= 0);
  }
  assert.deepEqual(
    raw.drill.probe.doublingRatios.map((d) => [d.from, d.to, d.ratio]),
    [[100, 200, 2], [200, 400, 2], [400, 800, 2]],
  );
  assert.match(raw.drill.probe.timingCaliber, /secondary/);

  // Metrics readback.
  assert.equal(raw.metrics.tierCounts.l1, 1);
  assert.equal(raw.metrics.tierCounts.l3, 22);
  assert.equal(raw.metrics.tierCounts.circuitOpened, 1);
  assert.equal(raw.metrics.tierCounts.pinnedComponents, 0);
  assert.equal(raw.metrics.tierCounts.circuitResets, 1);
  assert.equal(raw.metrics.fallbackEventsByReason[FALLBACK_REASON_KEYS_BY_CODE[7]], 6);
  assert.equal(raw.metrics.fallbackEventsByReason.CIRCUIT_OPEN, 16);
  assert.equal(result.readback.installed, true);
  assert.deepEqual(result.readback.tierCounts, raw.metrics.tierCounts);
  assert.deepEqual(result.readback.fallbackEventsByReason, raw.metrics.fallbackEventsByReason);
  assert.equal(result.metrics.l3FallbackEventsTotal, 22);
  assert.equal(result.probe.rows.length, 5);
  assert.equal(result.drill.firstPinnedIndex, 6);
});

const FALLBACK_REASON_KEYS_BY_CODE = Object.freeze({
  [FALLBACK_REASON_CODES.OK]: 'OK',
  [FALLBACK_REASON_CODES.L1_ADMISSION_FAIL]: 'L1_ADMISSION_FAIL',
  [FALLBACK_REASON_CODES.EXTRA_KEY_CHANGE]: 'EXTRA_KEY_CHANGE',
  [FALLBACK_REASON_CODES.CONTEXT_FINGERPRINT_MISS]: 'CONTEXT_FINGERPRINT_MISS',
  [FALLBACK_REASON_CODES.FONT_NOT_VERIFIED_OR_CHAR_MISS]: 'FONT_NOT_VERIFIED_OR_CHAR_MISS',
  [FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED]: 'BOX_TOLERANCE_EXCEEDED',
  [FALLBACK_REASON_CODES.SELF_HEAL_FULL_FAILED]: 'SELF_HEAL_FULL_FAILED',
  [FALLBACK_REASON_CODES.BRIDGE_REJECT]: 'BRIDGE_REJECT',
  [FALLBACK_REASON_CODES.UNSUPPORTED_CSS_OR_TREE]: 'UNSUPPORTED_CSS_OR_TREE',
  [FALLBACK_REASON_CODES.GLOBAL_EPOCH_CHANGED]: 'GLOBAL_EPOCH_CHANGED',
  [FALLBACK_REASON_CODES.CIRCUIT_OPEN]: 'CIRCUIT_OPEN',
  [FALLBACK_REASON_CODES.OTHER]: 'OTHER',
});

// ---------------------------------------------------------------------------
// Options normalization
// ---------------------------------------------------------------------------

test('M352 teeth: option normalization defaults, aliases, nested drillOptions and fail-closed malformed values', () => {
  const cfg = normalizeBrowserDrillOptions({});
  assert.equal(cfg.windowMs, 1000);
  assert.equal(cfg.pinThreshold, 5);
  assert.equal(cfg.forcedL3Count, 8);
  assert.equal(cfg.forcedReasonCode, FALLBACK_REASON_CODES.BRIDGE_REJECT);
  assert.equal(cfg.forcedReasonKey, 'BRIDGE_REJECT');
  assert.equal(cfg.pinnedProbeUpdates, 14);
  assert.equal(cfg.totalProbeSlots, 2048);
  assert.deepEqual(cfg.probeChangedCounts, [0, 100, 200, 400, 800]);
  assert.equal(cfg.probeRepeats, 5);
  assert.equal(cfg.skipProbe, false);
  cfg.probeChangedCounts.push(9999);
  assert.deepEqual(DEFAULT_BROWSER_DRILL.probeChangedCounts, [0, 100, 200, 400, 800], 'normalized arrays are copies');
  assert.throws(() => { DEFAULT_BROWSER_DRILL.forcedL3Count = 1; }, TypeError);
  assert.equal(DEFAULT_BROWSER_DRILL.forcedL3Count, 8);

  const snake = normalizeBrowserDrillOptions({ forced_reason_code: FALLBACK_REASON_CODES.OTHER });
  assert.equal(snake.forcedReasonKey, 'OTHER');
  const nested = normalizeBrowserDrillOptions({ realBrowser: true, drillOptions: { forcedReasonCode: FALLBACK_REASON_CODES.EXTRA_KEY_CHANGE, skipProbe: true } });
  assert.equal(nested.forcedReasonKey, 'EXTRA_KEY_CHANGE');
  assert.equal(nested.skipProbe, true);
  assert.equal(nested.forcedL3Count, 8);

  let reads = 0;
  const tricky = {};
  Object.defineProperty(tricky, 'forcedReasonCode', {
    enumerable: true,
    get() { reads += 1; return FALLBACK_REASON_CODES.BRIDGE_REJECT; },
  });
  assert.equal(normalizeBrowserDrillOptions(tricky).forcedReasonKey, 'BRIDGE_REJECT');
  assert.equal(reads, 1, 'forcedReasonCode getter must be read exactly once');

  assert.throws(() => normalizeBrowserDrillOptions({ forcedReasonCode: 0 }), RangeError);
  assert.throws(() => normalizeBrowserDrillOptions({ forcedReasonCode: 99 }), RangeError);
  assert.throws(() => normalizeBrowserDrillOptions({ forcedReasonCode: 1.5 }), RangeError);
  assert.throws(() => normalizeBrowserDrillOptions({ forcedL3Count: 0 }), RangeError);
  assert.throws(() => normalizeBrowserDrillOptions({ pinnedProbeUpdates: -1 }), RangeError);
  assert.throws(() => normalizeBrowserDrillOptions({ slotIdLabel: 0 }), RangeError);
  assert.throws(() => normalizeBrowserDrillOptions({ totalProbeSlots: 0 }), RangeError);
  assert.throws(() => normalizeBrowserDrillOptions({ probeChangedCounts: [] }), RangeError);
  assert.throws(() => normalizeBrowserDrillOptions({ probeChangedCounts: [0, 99999] }), RangeError);
  assert.throws(() => normalizeBrowserDrillOptions({ probeRepeats: 0 }), RangeError);
  // null / non-object options degrade to defaults (no prototype assumptions).
  const nullCfg = normalizeBrowserDrillOptions(null);
  assert.equal(nullCfg.forcedL3Count, 8);
  const nullProto = Object.create(null);
  nullProto.forcedReasonCode = FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED;
  assert.equal(normalizeBrowserDrillOptions(nullProto).forcedReasonKey, 'BOX_TOLERANCE_EXCEEDED');
});

test('M352 teeth: driver rejects malformed injected drivers and invalid config loudly (TypeError/RangeError)', async () => {
  await assert.rejects(() => runCircuitDrillBrowserDriver({ browser: {} }), TypeError);
  await assert.rejects(() => runCircuitDrillBrowserDriver({ chromium: {} }), TypeError);
  await assert.rejects(() => runCircuitDrillBrowserDriver({ browser: createFakeBrowser().browser, forcedReasonCode: 0 }), RangeError);
  const notRequested = await runCircuitDrillBrowserDriver({});
  assert.equal(notRequested.status, 'not-run');
  assert.equal(notRequested.ok, false);
  assert.equal(notRequested.requested, false);
  assert.equal(notRequested.checks.every((c) => c.ok === false), true);
  const nullResult = await runCircuitDrillBrowserDriver(null);
  assert.equal(nullResult.status, 'not-run');
  assert.equal(nullResult.ok, false);
});

// ---------------------------------------------------------------------------
// Teeth: pin timing, zero IR retries, unpin, probe, metrics/readback
// ---------------------------------------------------------------------------

test('M352 teeth: pin-at-sixth teeth — shifted pin ordinal, boundary-5 pin, late span, unblocked post-pin event all fail', async () => {
  const base = runCoreInNode();
  assert.equal(evaluateCircuitDrillBrowserChecks({ raw: base.raw, readback: base.readback, pageErrors: [], config: base.config }).ok, true);

  const shifted = cloneJson(base.raw);
  shifted.drill.firstPinnedIndex = 7;
  let ev = evaluateCircuitDrillBrowserChecks({ raw: shifted, readback: base.readback, pageErrors: [], config: base.config });
  assert.equal(ev.ok, false);
  assert.equal(ev.checks.find((c) => c.id === 'browser-pin-at-sixth').ok, false);

  const earlyPin = cloneJson(base.raw);
  earlyPin.drill.forcedL3Events[4].pinnedL3 = true;
  ev = evaluateCircuitDrillBrowserChecks({ raw: earlyPin, readback: base.readback, pageErrors: [], config: base.config });
  assert.equal(ev.checks.find((c) => c.id === 'browser-threshold-boundary-five-not-pinned').ok, false);
  assert.equal(ev.checks.find((c) => c.id === 'browser-pin-at-sixth').ok, false);

  const lateSpan = cloneJson(base.raw);
  const t0 = lateSpan.drill.forcedL3Events[0].atMs;
  lateSpan.drill.forcedL3Events[5].atMs = t0 + L3_WINDOW_MS + 1;
  lateSpan.drill.spanMs = lateSpan.drill.forcedL3Events[7].atMs - t0;
  if (lateSpan.drill.spanMs < L3_WINDOW_MS) lateSpan.drill.spanMs = lateSpan.drill.forcedL3Events[5].atMs - t0;
  ev = evaluateCircuitDrillBrowserChecks({ raw: lateSpan, readback: base.readback, pageErrors: [], config: base.config });
  assert.equal(ev.checks.find((c) => c.id === 'browser-forced-span-within-window').ok, false);

  const notBlocked = cloneJson(base.raw);
  notBlocked.drill.forcedL3Events[6].blocked = false;
  ev = evaluateCircuitDrillBrowserChecks({ raw: notBlocked, readback: base.readback, pageErrors: [], config: base.config });
  assert.equal(ev.checks.find((c) => c.id === 'browser-post-pin-forced-blocked').ok, false);

  const doubleOpen = cloneJson(base.raw);
  doubleOpen.drill.forcedL3Events[6].circuitOpened = true;
  ev = evaluateCircuitDrillBrowserChecks({ raw: doubleOpen, readback: base.readback, pageErrors: [], config: base.config });
  assert.equal(ev.checks.find((c) => c.id === 'browser-circuit-opened-once').ok, false);
  assert.equal(ev.checks.find((c) => c.id === 'browser-pin-at-sixth').ok, false);
});

test('M352 teeth: zero IR retry teeth — any recordTier(IR) delta, L1 write, unblocked update or changed progress fails', async () => {
  const base = runCoreInNode();
  const mutations = [
    ['browser-pinned-zero-ir-attempts', (r) => { r.drill.pinnedPhase.irAttemptsDelta = 1; }],
    ['browser-pinned-zero-ir-attempts', (r) => { r.drill.pinnedPhase.recordTierDelta = 1; }],
    ['browser-pinned-updates-blocked', (r) => { r.drill.pinnedPhase.blockedUpdates = 13; }],
    ['browser-pinned-updates-blocked', (r) => { r.drill.pinnedPhase.blockedDelta = 13; }],
    ['browser-pinned-updates-blocked', (r) => { r.drill.pinnedPhase.l1Writes = 1; }],
    ['browser-pinned-no-l1-mutation', (r) => { r.drill.pinnedPhase.progressAfter = 0.5; }],
    ['browser-pinned-sticky', (r) => { r.drill.pinnedPhase.isPinnedAfterProbe = false; }],
    ['browser-circuit-opened-once', (r) => { r.drill.pinnedPhase.pinnedCountWhile = 0; }],
    ['browser-circuit-opened-once', (r) => { r.metrics.tierCounts.pinnedComponents = 1; }],
  ];
  for (const [checkId, mutate] of mutations) {
    const raw = cloneJson(base.raw);
    mutate(raw);
    const ev = evaluateCircuitDrillBrowserChecks({ raw, readback: base.readback, pageErrors: [], config: base.config });
    assert.equal(ev.ok, false, `expected red after mutating ${checkId}`);
    assert.equal(ev.checks.find((c) => c.id === checkId).ok, false, `expected ${checkId} false`);
  }
});

test('M352 teeth: offscreen/dispose unpin + remount teeth — failed detach, lingering pin, dirty remount window fail', async () => {
  const base = runCoreInNode();
  const mutations = [
    ['browser-offscreen-unpins', (r) => { r.drill.offscreen.detachGuardDelta = 0; }],
    ['browser-offscreen-unpins', (r) => { r.drill.offscreen.unmountOk = false; }],
    ['browser-offscreen-unpins', (r) => { r.drill.offscreen.stateAfterDetachNull = false; }],
    ['browser-offscreen-unpins', (r) => { r.drill.offscreen.isPinnedAfterDetach = true; }],
    ['browser-offscreen-unpins', (r) => { r.drill.offscreen.method = 'manual'; }],
    ['browser-offscreen-metrics-reset', (r) => { r.drill.offscreen.metricsAfterDetach.tierCounts.pinnedComponents = 1; }],
    ['browser-offscreen-metrics-reset', (r) => { r.drill.offscreen.metricsAfterDetach.tierCounts.circuitResets = 0; }],
    ['browser-remount-recovers-l1', (r) => { r.drill.remount.tier = 2; }],
    ['browser-remount-recovers-l1', (r) => { r.drill.remount.changed = false; }],
    ['browser-remount-recovers-l1', (r) => { r.drill.remount.pinned = true; }],
    ['browser-remount-recovers-l1', (r) => { r.drill.remount.l3FallbackCount = 1; }],
    ['browser-remount-recovers-l1', (r) => { r.drill.remount.l3EventsInWindow = 1; }],
    ['browser-remount-recovers-l1', (r) => { r.drill.remount.blocked = true; }],
  ];
  for (const [checkId, mutate] of mutations) {
    const raw = cloneJson(base.raw);
    mutate(raw);
    const ev = evaluateCircuitDrillBrowserChecks({ raw, readback: base.readback, pageErrors: [], config: base.config });
    assert.equal(ev.ok, false);
    assert.equal(ev.checks.find((c) => c.id === checkId).ok, false, `expected ${checkId} false`);
  }
});

test('M352 teeth: O(changed slots) probe teeth — static zero, emitted==changed, near-linear doubling, secondary timings, skipProbe', async () => {
  const base = runCoreInNode();
  const probe = base.raw.drill.probe;
  assert.equal(probe.skipped, false);
  assert.equal(probe.staticChangedSlotsZeroVisits, true);
  assert.equal(probe.rows.length, 5);

  const mutateRow = (changed, fn) => {
    const raw = cloneJson(base.raw);
    const row = raw.drill.probe.rows.find((r) => r.changedSlots === changed);
    fn(row, raw);
    return evaluateCircuitDrillBrowserChecks({ raw, readback: base.readback, pageErrors: [], config: base.config });
  };
  const mutateAllPositiveRows = (fn) => {
    const raw = cloneJson(base.raw);
    for (const row of raw.drill.probe.rows) {
      if (row.changedSlots > 0) fn(row, raw);
    }
    return evaluateCircuitDrillBrowserChecks({ raw, readback: base.readback, pageErrors: [], config: base.config });
  };

  // 0-changed row must do exactly zero work.
  let ev = mutateRow(0, (row) => { row.strideVisitsPerCall = 1; });
  assert.equal(ev.ok, false);
  assert.equal(ev.checks.find((c) => c.id === 'browser-probe-static-zero').ok, false);
  ev = mutateRow(0, (row) => { row.emittedPerCall = 1; });
  assert.equal(ev.checks.find((c) => c.id === 'browser-probe-static-zero').ok, false);
  ev = mutateRow(0, (row) => { row.visitCounts = [0, 0, 1, 0, 0]; });
  assert.equal(ev.checks.find((c) => c.id === 'browser-probe-static-zero').ok, false);

  // emitted must equal changed for every row.
  ev = mutateRow(100, (row) => { row.emittedSlots = 99; });
  assert.equal(ev.checks.find((c) => c.id === 'browser-probe-emitted-equals-changed').ok, false);

  // Doubling changed slots must stay near-linear. Each bound is isolated so a
  // single-bound weakening cannot hide behind the other bound failing on the
  // same fixture.
  // Pure upper-bound violation: only 400->800 jumps to 4x (pairs 2, 2, 4).
  ev = mutateRow(800, (row) => { row.strideVisitsPerCall = 1600; });
  assert.equal(ev.ok, false);
  let linear = ev.checks.find((c) => c.id === 'browser-probe-linear-doubling');
  assert.equal(linear.ok, false);
  assert.match(linear.detail, /400->800:4\.000/);
  assert.doesNotMatch(linear.detail, /:1\.000/, 'pure-4x case must not also trip the lower bound');

  // Pure lower-bound violation: flat O(1) visits (all positive rows do 100
  // visits) make every ratio 1.000 with no upper-bound violation present.
  ev = mutateAllPositiveRows((row) => { row.strideVisitsPerCall = 100; });
  assert.equal(ev.ok, false);
  linear = ev.checks.find((c) => c.id === 'browser-probe-linear-doubling');
  assert.equal(linear.ok, false);
  assert.match(linear.detail, /100->200:1\.000, 200->400:1\.000, 400->800:1\.000/);
  assert.doesNotMatch(linear.detail, /:4\.000/, 'flat case must not also trip the upper bound');

  // At least two doubling pairs are required: [0,100,200] gives a single valid
  // 2.000 pair, which is not enough evidence for linear scaling.
  const onePair = runCoreInNode({ probeChangedCounts: [0, 100, 200] });
  assert.deepEqual(onePair.raw.drill.probe.rows.map((r) => r.changedSlots), [0, 100, 200]);
  const onePairEval = evaluateCircuitDrillBrowserChecks({ raw: onePair.raw, readback: onePair.readback, pageErrors: [], config: onePair.config });
  const onePairLinear = onePairEval.checks.find((c) => c.id === 'browser-probe-linear-doubling');
  assert.equal(onePairLinear.ok, false);
  assert.match(onePairLinear.detail, /doubling pairs=1 ratios=100->200:2\.000/);
  assert.equal(onePairEval.ok, false);
  assert.equal(onePairEval.checks.find((c) => c.id === 'browser-probe-static-zero').ok, true, 'single-pair fixture itself is well-formed');
  assert.equal(onePairEval.checks.find((c) => c.id === 'browser-probe-emitted-equals-changed').ok, true, 'single-pair fixture itself is well-formed');

  // Timings are secondary but must be present/finite when the probe ran.
  ev = mutateRow(100, (row) => { row.medianMsPerCall = 'not-a-number'; });
  assert.equal(ev.checks.find((c) => c.id === 'browser-probe-timings-secondary-valid').ok, false);
  ev = mutateRow(100, (row) => { row.timingsMs = []; });
  assert.equal(ev.checks.find((c) => c.id === 'browser-probe-timings-secondary-valid').ok, false);

  // Custom counts without at least two doubling pairs fail closed (no linearity evidence).
  const sparse = runCoreInNode({ probeChangedCounts: [0, 100, 1000] });
  const sparseEval = evaluateCircuitDrillBrowserChecks({ raw: sparse.raw, readback: sparse.readback, pageErrors: [], config: sparse.config });
  assert.equal(sparseEval.ok, false);
  assert.equal(sparseEval.checks.find((c) => c.id === 'browser-probe-linear-doubling').ok, false);
  assert.equal(sparseEval.checks.find((c) => c.id === 'browser-probe-static-zero').ok, true);

  // skipProbe is honoured fail-closed.
  const skipped = runCoreInNode({ skipProbe: true });
  assert.equal(skipped.raw.drill.probe.skipped, true);
  const skippedEval = evaluateCircuitDrillBrowserChecks({ raw: skipped.raw, readback: skipped.readback, pageErrors: [], config: skipped.config });
  assert.equal(skippedEval.ok, false);
  for (const id of ['browser-probe-static-zero', 'browser-probe-emitted-equals-changed', 'browser-probe-linear-doubling', 'browser-probe-timings-secondary-valid']) {
    assert.equal(skippedEval.checks.find((c) => c.id === id).ok, false, `${id} must fail closed when skipped`);
  }
  assert.equal(skippedEval.checks.find((c) => c.id === 'browser-pin-at-sixth').ok, true, 'non-probe checks stay green');
});

test('M352 teeth: metrics + readback teeth — exact tierCounts/fallbackEventsByReason, readback present and equal to raw', async () => {
  const base = runCoreInNode();
  const ev0 = evaluateCircuitDrillBrowserChecks({ raw: base.raw, readback: base.readback, pageErrors: [], config: base.config });
  assert.equal(ev0.ok, true);
  const tc = base.raw.metrics.tierCounts;
  assert.equal(tc.l1, 1);
  assert.equal(tc.l2, 0);
  assert.equal(tc.l3, 22);
  assert.equal(tc.l1ToL3, 1);
  assert.equal(tc.circuitOpened, 1);
  assert.equal(tc.pinnedComponents, 0);
  assert.equal(tc.circuitResets, 1);
  assert.equal(base.raw.metrics.fallbackEventsByReason.BRIDGE_REJECT, 6);
  assert.equal(base.raw.metrics.fallbackEventsByReason.CIRCUIT_OPEN, 16);
  assert.equal(base.raw.metrics.l3FallbackEventsTotal, 22);
  assert.equal(base.raw.metrics.l3PinnedComponentsCount, 0);
  assert.equal(base.readback.l3FallbackEventsTotal, 22);
  assert.equal(base.readback.circuitOpened, 1);
  assert.equal(base.readback.circuitResets, 1);
  assert.equal(base.readback.source, 'circuit-drill-state');

  // raw metrics mutations fail exact checks.
  let raw = cloneJson(base.raw);
  raw.metrics.tierCounts.l3 = 21;
  let ev = evaluateCircuitDrillBrowserChecks({ raw, readback: base.readback, pageErrors: [], config: base.config });
  assert.equal(ev.checks.find((c) => c.id === 'browser-metrics-tier-counts').ok, false);
  raw = cloneJson(base.raw);
  raw.metrics.fallbackEventsByReason.CIRCUIT_OPEN = 15;
  ev = evaluateCircuitDrillBrowserChecks({ raw, readback: base.readback, pageErrors: [], config: base.config });
  assert.equal(ev.checks.find((c) => c.id === 'browser-metrics-fallback-by-reason').ok, false);
  raw = cloneJson(base.raw);
  raw.metrics.fallbackEventsByReason.EXTRA_KEY_CHANGE = 1;
  ev = evaluateCircuitDrillBrowserChecks({ raw, readback: base.readback, pageErrors: [], config: base.config });
  assert.equal(ev.checks.find((c) => c.id === 'browser-metrics-fallback-by-reason').ok, false);

  // readback mismatches / invalid types / missing readback fail closed.
  let rb = cloneJson(base.readback);
  rb.tierCounts.l3 = 99;
  ev = evaluateCircuitDrillBrowserChecks({ raw: base.raw, readback: rb, pageErrors: [], config: base.config });
  assert.equal(ev.ok, false);
  assert.equal(ev.checks.find((c) => c.id === 'browser-readback-present').ok, true);
  assert.equal(ev.checks.find((c) => c.id === 'browser-readback-matches-raw').ok, false);

  rb = cloneJson(base.readback);
  rb.fallbackEventsByReason.OTHER = 1;
  ev = evaluateCircuitDrillBrowserChecks({ raw: base.raw, readback: rb, pageErrors: [], config: base.config });
  assert.equal(ev.checks.find((c) => c.id === 'browser-readback-matches-raw').ok, false);

  rb = cloneJson(base.readback);
  rb.tierCounts.l3 = '22';
  ev = evaluateCircuitDrillBrowserChecks({ raw: base.raw, readback: rb, pageErrors: [], config: base.config });
  assert.equal(ev.checks.find((c) => c.id === 'browser-readback-present').ok, false);
  assert.equal(ev.checks.find((c) => c.id === 'browser-readback-matches-raw').ok, false);

  rb = cloneJson(base.readback);
  rb.tierCounts = null;
  ev = evaluateCircuitDrillBrowserChecks({ raw: base.raw, readback: rb, pageErrors: [], config: base.config });
  assert.equal(ev.checks.find((c) => c.id === 'browser-readback-present').ok, false);

  rb = cloneJson(base.readback);
  rb.fallbackEventsByReason = {};
  ev = evaluateCircuitDrillBrowserChecks({ raw: base.raw, readback: rb, pageErrors: [], config: base.config });
  assert.equal(ev.checks.find((c) => c.id === 'browser-readback-present').ok, false);

  rb = cloneJson(base.readback);
  rb.installed = false;
  ev = evaluateCircuitDrillBrowserChecks({ raw: base.raw, readback: rb, pageErrors: [], config: base.config });
  assert.equal(ev.checks.find((c) => c.id === 'browser-readback-present').ok, false);

  ev = evaluateCircuitDrillBrowserChecks({ raw: base.raw, readback: null, pageErrors: [], config: base.config });
  assert.equal(ev.ok, false);
  assert.equal(ev.checks.find((c) => c.id === 'browser-readback-present').ok, false);
  assert.equal(ev.checks.find((c) => c.id === 'browser-readback-matches-raw').ok, false);

  // page errors fail closed.
  ev = evaluateCircuitDrillBrowserChecks({ raw: base.raw, readback: base.readback, pageErrors: [{ message: 'page boom' }], config: base.config });
  assert.equal(ev.ok, false);
  assert.equal(ev.checks.find((c) => c.id === 'browser-no-page-errors').ok, false);

  // Malformed raw fails all harness-dependent checks closed (no throw).
  const missing = evaluateCircuitDrillBrowserChecks({ raw: null, readback: base.readback, pageErrors: [], config: base.config });
  assert.equal(missing.ok, false);
  assert.equal(missing.checks.length, EXPECTED_CHECK_IDS.length);
  assert.equal(missing.checks.find((c) => c.id === 'browser-harness-installed').ok, false);
  assert.equal(missing.checks.find((c) => c.id === 'browser-pin-at-sixth').ok, false);
});

test('M352 teeth: custom forced reason codes flow through (EXTRA_KEY_CHANGE and CIRCUIT_OPEN edge merge)', async () => {
  const extra = runCoreInNode({ forcedReasonCode: FALLBACK_REASON_CODES.EXTRA_KEY_CHANGE });
  let ev = evaluateCircuitDrillBrowserChecks({ raw: extra.raw, readback: extra.readback, pageErrors: [], config: extra.config });
  assert.equal(ev.ok, true, JSON.stringify(ev.checks.filter((c) => !c.ok)));
  assert.equal(extra.raw.config.forcedReasonKey, 'EXTRA_KEY_CHANGE');
  assert.equal(extra.raw.metrics.fallbackEventsByReason.EXTRA_KEY_CHANGE, 6);
  assert.equal(extra.raw.metrics.fallbackEventsByReason.BRIDGE_REJECT, 0);
  assert.equal(extra.raw.drill.forcedL3Events[0].reasonCode, FALLBACK_REASON_CODES.EXTRA_KEY_CHANGE);

  // CIRCUIT_OPEN as the forced reason: pre-pin 6 + blocked 16 land in the same key.
  const circuitOpen = runCoreInNode({ forcedReasonCode: FALLBACK_REASON_CODES.CIRCUIT_OPEN });
  ev = evaluateCircuitDrillBrowserChecks({ raw: circuitOpen.raw, readback: circuitOpen.readback, pageErrors: [], config: circuitOpen.config });
  assert.equal(ev.ok, true, JSON.stringify(ev.checks.filter((c) => !c.ok)));
  assert.equal(circuitOpen.raw.metrics.fallbackEventsByReason.CIRCUIT_OPEN, 22);
});

// ---------------------------------------------------------------------------
// Driver-level negatives through the fake browser
// ---------------------------------------------------------------------------

test('M352 teeth: driver surfaces page mutations, pageerrors, readback loss and evaluate failures as ok=false', async () => {
  // 1) mutated raw pin ordinal -> driven but red.
  {
    const { browser } = createFakeBrowser({
      onEvaluate: async ({ name, defaultResult }) => {
        if (name === 'invokeCircuitDrillInPage') {
          const raw = await defaultResult();
          raw.drill.firstPinnedIndex = 7;
          return raw;
        }
        return defaultResult();
      },
    });
    const result = await withRealHarness(() => runCircuitDrillBrowserDriver({ browser }));
    assert.equal(result.status, 'driven');
    assert.equal(result.ok, false);
    assert.equal(checkById(result, 'browser-pin-at-sixth').ok, false);
    assert.equal(result.raw.drill.firstPinnedIndex, 7);
  }

  // 2) readback mismatch -> driven but red.
  {
    const { browser } = createFakeBrowser({
      onEvaluate: async ({ name, defaultResult }) => {
        const out = await defaultResult();
        if (name === 'readCircuitDrillReadbackInPage') out.tierCounts.l3 = 77;
        return out;
      },
    });
    const result = await withRealHarness(() => runCircuitDrillBrowserDriver({ browser }));
    assert.equal(result.status, 'driven');
    assert.equal(result.ok, false);
    assert.equal(checkById(result, 'browser-readback-present').ok, true);
    assert.equal(checkById(result, 'browser-readback-matches-raw').ok, false);
  }

  // 3) readback evaluate throws -> readback missing fails closed (driven red).
  {
    const { browser } = createFakeBrowser({
      onEvaluate: async ({ name, defaultResult }) => {
        if (name === 'readCircuitDrillReadbackInPage') throw new Error('readback boom');
        return defaultResult();
      },
    });
    const result = await withRealHarness(() => runCircuitDrillBrowserDriver({ browser }));
    assert.equal(result.status, 'driven');
    assert.equal(result.ok, false);
    const c = checkById(result, 'browser-readback-present');
    assert.equal(c.ok, false);
    assert.match(c.detail, /installError=readback evaluate failed: readback boom/);
  }

  // 4) pageerror emitted during the drill -> no-page-errors check red.
  {
    const { browser } = createFakeBrowser({
      onEvaluate: async ({ name, page, defaultResult }) => {
        if (name === 'invokeCircuitDrillInPage') {
          page.emit('pageerror', new Error('uncaught page boom'));
          return defaultResult();
        }
        return defaultResult();
      },
    });
    const result = await withRealHarness(() => runCircuitDrillBrowserDriver({ browser }));
    assert.equal(result.status, 'driven');
    assert.equal(result.ok, false);
    assert.equal(result.pageErrors.length, 1);
    assert.match(result.pageErrors[0].message, /uncaught page boom/);
    assert.equal(checkById(result, 'browser-no-page-errors').ok, false);
  }

  // 5) page evaluate throws -> driver-error stage evaluate, context closed.
  {
    const { browser, state } = createFakeBrowser({
      onEvaluate: async ({ name, defaultResult }) => {
        if (name === 'invokeCircuitDrillInPage') throw new Error('evaluate exploded');
        return defaultResult();
      },
    });
    const result = await withRealHarness(() => runCircuitDrillBrowserDriver({ browser }));
    assert.equal(result.status, 'driver-error');
    assert.equal(result.ok, false);
    assert.equal(result.stage, 'evaluate');
    assert.match(result.reason, /evaluate exploded/);
    assert.equal(result.checks.length, 1);
    assert.equal(result.checks[0].id, 'browser-driven');
    assert.equal(result.checks[0].ok, false);
    assert.equal(state.contexts[0].closed, true);
    assert.equal(result.cleanup.contextClosed, true);
  }

  // 6) page returns invalid harness result -> invalid-result with detailed checks.
  {
    const { browser } = createFakeBrowser({
      onEvaluate: async ({ name, defaultResult }) => {
        if (name === 'invokeCircuitDrillInPage') return { installed: false, schemaVersion: null, error: 'harness install boom' };
        return defaultResult();
      },
    });
    const result = await runCircuitDrillBrowserDriver({ browser });
    assert.equal(result.status, 'invalid-result');
    assert.equal(result.ok, false);
    assert.equal(result.stage, 'evaluate');
    assert.match(result.reason, /harness install boom/);
    assert.equal(checkById(result, 'browser-harness-installed').ok, false);
  }

  // 7) page returns null -> invalid-result fail-closed.
  {
    const { browser } = createFakeBrowser({
      onEvaluate: async ({ name, defaultResult }) => {
        if (name === 'invokeCircuitDrillInPage') return null;
        return defaultResult();
      },
    });
    const result = await runCircuitDrillBrowserDriver({ browser });
    assert.equal(result.status, 'invalid-result');
    assert.equal(result.ok, false);
    assert.equal(checkById(result, 'browser-harness-installed').ok, false);
  }
});

// ---------------------------------------------------------------------------
// Fail-closed not-run paths
// ---------------------------------------------------------------------------

test('M352 teeth: unavailable browser fails closed to not-run without touching real slots or launching anything', async (t) => {
  const missingRoot = path.join(tmpDir(t, 'm352-missing-'), 'no-such-typora-root');

  // explicit missing root is authoritative for the resolver (no fallthrough).
  const resolved = resolveCircuitDrillPlaywright({ typoraRoot: missingRoot });
  assert.equal(resolved.ok, false);
  assert.equal(resolved.chromium, null);
  assert.equal(resolved.tried.length, 1);
  assert.equal(resolved.tried[0].includes('no-such-typora-root'), true);

  // realBrowser request with an unresolvable driver -> not-run, slot never acquired.
  const notRun = await runCircuitDrillBrowserDriver({ realBrowser: true, env: { AUDIT_TYPORA_ROOT: missingRoot } });
  assert.equal(notRun.status, 'not-run');
  assert.equal(notRun.ok, false);
  assert.equal(notRun.stage, 'browser');
  assert.equal(notRun.requested, true);
  assert.match(notRun.reason, /browser driver unavailable/);
  assert.equal(notRun.slot.status, 'not-acquired');
  assert.equal(notRun.checks.length, 1);
  assert.equal(notRun.checks[0].ok, false);
  assert.equal(notRun.raw, null);

  // loadChromium injection throwing -> not-run stage browser, no slot lease.
  const loadThrows = await runCircuitDrillBrowserDriver({
    realBrowser: true,
    loadChromium: async () => { throw new Error('loader boom'); },
  });
  assert.equal(loadThrows.status, 'not-run');
  assert.equal(loadThrows.ok, false);
  assert.match(loadThrows.reason, /loader boom/);
  assert.equal(loadThrows.slot.status, 'skipped-injected-driver');

  // loadChromium reporting unavailable -> not-run echoing its reason.
  const loadMissing = await runCircuitDrillBrowserDriver({
    realBrowser: true,
    loadChromium: async () => ({ ok: false, reason: 'custom browser unavailable' }),
  });
  assert.equal(loadMissing.status, 'not-run');
  assert.match(loadMissing.reason, /custom browser unavailable/);

  // loadChromium resolving a bogus chromium (no launch) -> not-run.
  const loadBogus = await runCircuitDrillBrowserDriver({
    realBrowser: true,
    loadChromium: async () => ({ ok: true, chromium: {}, info: null }),
  });
  assert.equal(loadBogus.status, 'not-run');
  assert.match(loadBogus.reason, /no chromium\.launch/);

  // launch failure with an explicit temp slot: not-run + slot released by rename.
  const teamDir = makeTeamDir(t);
  {
    const launchLog = [];
    const result = await runCircuitDrillBrowserDriver({
      chromium: createFakeChromium(new Error('launch kaboom'), launchLog),
      slot: { teamDir, owner: 'w-m352', task: 'launchfail', pid: 4321 },
      now: () => 9001,
    });
    assert.equal(result.status, 'not-run');
    assert.equal(result.ok, false);
    assert.equal(result.stage, 'launch');
    assert.match(result.reason, /launch kaboom/);
    assert.equal(launchLog.length, 1);
    assert.equal(launchLog[0].headless, true);
    assert.deepEqual(launchLog[0].args, ['--no-sandbox']);
    assert.equal(result.cleanup.contextClosed, false);
    assert.equal(result.cleanup.browserClosed, false);
    assert.equal(result.slot.status, 'acquired');
    assert.equal(result.slot.released, true);
    assert.equal(result.slot.lockExistsAfterRelease, false);
    assert.match(result.slot.releasedTo, /^released-slot-w-m352-launchfail-4321-9001/);
    assert.deepEqual(inspectTeamSlots(teamDir).activeSlots, []);
    assert.ok(fs.readdirSync(path.join(teamDir, '.team', 'slots')).some((n) => n.startsWith('released-slot-w-m352-launchfail-4321-9001')));
    assert.equal(result.cleanup.slotReleased, true);
    assert.equal(result.driver, 'injected');
  }
});

// ---------------------------------------------------------------------------
// Slot protocol: atomic wx create, rename release, refusals, cleanup
// ---------------------------------------------------------------------------

test('M352 teeth: slot lease acquires via atomic wx, releases by rename only, never touches chrome.lock', async (t) => {
  const teamDir = makeTeamDir(t);
  {
    const slotsDir = path.join(teamDir, '.team', 'slots');
    const lockPath = path.join(teamDir, '.team', 'chrome.lock');
    const { browser, state } = createFakeBrowser();
    const result = await withRealHarness(() => runCircuitDrillBrowserDriver({
      browser,
      slot: { teamDir, owner: 'w-m352', task: 'unit', pid: 4242 },
      now: () => 7777,
    }));
    assert.equal(result.ok, true, JSON.stringify(result.checks.filter((c) => !c.ok)));
    assert.equal(result.slot.status, 'acquired');
    assert.equal(result.slot.ok, true);
    assert.equal(result.slot.chromeLockHeld, false);
    assert.equal(result.slot.released, true);
    assert.equal(result.slot.releaseOk, true);
    assert.equal(result.slot.lockExistsAfterRelease, false);
    assert.match(result.slot.releasedTo, /^released-slot-w-m352-unit-4242-7777/);
    assert.equal(result.cleanup.slotReleased, true);
    assert.equal(state.contexts[0].closed, true);
    assert.deepEqual(inspectTeamSlots(teamDir).activeSlots, []);
    const releasedName = fs.readdirSync(slotsDir).find((n) => n.startsWith('released-slot-w-m352-unit-4242-7777'));
    assert.ok(releasedName, 'released slot file kept via rename');
    assert.match(fs.readFileSync(path.join(slotsDir, releasedName), 'utf8'), /owner=w-m352\ntask=unit\npid=4242\nstart=/);
    assert.equal(fs.existsSync(lockPath), false, 'slot lease never creates chrome.lock');

    // Atomic non-clobber: a pre-existing same-name slot owned by someone else
    // is never overwritten; acquire falls back to a suffixed file.
    const { browser: browser2 } = createFakeBrowser();
    fs.writeFileSync(path.join(slotsDir, 'slot-w-m352-unit-4242.lock'), 'owner=other\ntask=other\npid=1\nstart=x\n', 'utf8');
    const result2 = await withRealHarness(() => runCircuitDrillBrowserDriver({
      browser: browser2,
      slot: { teamDir, owner: 'w-m352', task: 'unit', pid: 4242 },
      now: () => 8888,
    }));
    assert.equal(result2.ok, true);
    assert.match(result2.slot.slotFile, /^slot-w-m352-unit-4242-1\.lock$/);
    assert.equal(fs.readFileSync(path.join(slotsDir, 'slot-w-m352-unit-4242.lock'), 'utf8'), 'owner=other\ntask=other\npid=1\nstart=x\n', 'pre-existing slot content untouched');
    assert.deepEqual(inspectTeamSlots(teamDir).activeSlots, ['slot-w-m352-unit-4242.lock']);
    fs.renameSync(path.join(slotsDir, 'slot-w-m352-unit-4242.lock'), path.join(slotsDir, 'released-slot-other.lock'));
    assert.deepEqual(inspectTeamSlots(teamDir).activeSlots, []);
  }
});

test('M352 teeth: slot refusals (chrome.lock / 2 active / owner-held) fail closed to not-run and never launch', async (t) => {
  const teamDir = makeTeamDir(t);
  {
    const slotsDir = path.join(teamDir, '.team', 'slots');
    const lockPath = path.join(teamDir, '.team', 'chrome.lock');
    const { browser, state } = createFakeBrowser();

    // chrome.lock present -> refuse, create nothing, never rename/delete the lock.
    fs.writeFileSync(lockPath, 'owner=timing; task=window; quiet=1', 'utf8');
    let result = await runCircuitDrillBrowserDriver({ browser, slot: { teamDir, owner: 'w-m352', task: 'blocked', pid: 5001 } });
    assert.equal(result.status, 'not-run');
    assert.equal(result.ok, false);
    assert.equal(result.stage, 'slot');
    assert.match(result.reason, /chrome\.lock present/);
    assert.equal(result.slot.status, 'unavailable');
    assert.equal(result.slot.chromeLockHeld, false);
    assert.equal(state.newContextCalls.length, 0, 'no browser launched/context created when slot unavailable');
    assert.equal(fs.existsSync(lockPath), true);
    assert.equal(fs.readFileSync(lockPath, 'utf8'), 'owner=timing; task=window; quiet=1');
    assert.deepEqual(inspectTeamSlots(teamDir).activeSlots, []);
    fs.renameSync(lockPath, path.join(teamDir, '.team', 'chrome.lock.released-test-1'));

    // 2 active other-owner slots -> refuse, leave existing files untouched.
    fs.writeFileSync(path.join(slotsDir, 'slot-a.lock'), 'owner=other-a\npid=1\n', 'utf8');
    fs.writeFileSync(path.join(slotsDir, 'slot-b.lock'), 'owner=other-b\npid=2\n', 'utf8');
    result = await runCircuitDrillBrowserDriver({ browser, slot: { teamDir, owner: 'w-m352', task: 'blocked2', pid: 5002 } });
    assert.equal(result.status, 'not-run');
    assert.equal(result.ok, false);
    assert.equal(result.stage, 'slot');
    assert.match(result.reason, /active slots = 2/);
    assert.equal(state.newContextCalls.length, 0);
    assert.deepEqual(inspectTeamSlots(teamDir).activeSlots, ['slot-a.lock', 'slot-b.lock']);
    fs.renameSync(path.join(slotsDir, 'slot-a.lock'), path.join(slotsDir, 'released-slot-a.lock'));
    fs.renameSync(path.join(slotsDir, 'slot-b.lock'), path.join(slotsDir, 'released-slot-b.lock'));

    // same owner already holds an active slot -> refused.
    fs.writeFileSync(path.join(slotsDir, 'slot-w-m352-old.lock'), 'owner=w-m352\ntask=old\npid=9\n', 'utf8');
    result = await runCircuitDrillBrowserDriver({ browser, slot: { teamDir, owner: 'w-m352', task: 'blocked3', pid: 5003 } });
    assert.equal(result.status, 'not-run');
    assert.equal(result.stage, 'slot');
    assert.match(result.reason, /already holds an active slot/);
    assert.equal(state.newContextCalls.length, 0);
    assert.deepEqual(inspectTeamSlots(teamDir).activeSlots, ['slot-w-m352-old.lock']);
    fs.renameSync(path.join(slotsDir, 'slot-w-m352-old.lock'), path.join(slotsDir, 'released-slot-w-m352-old.lock'));
  }
});

test('M352 teeth: error paths close context/browser in finally and release the slot by rename (rollback cleanup)', async (t) => {
  const teamDir = makeTeamDir(t);
  {
    const slotsDir = path.join(teamDir, '.team', 'slots');
    const lockPath = path.join(teamDir, '.team', 'chrome.lock');

    // 1) setContent throws -> driver-error, context closed, slot released.
    {
      const { browser, state } = createFakeBrowser({ setContentThrows: 'setContent boom' });
      const result = await runCircuitDrillBrowserDriver({
        browser,
        slot: { teamDir, owner: 'w-m352', task: 'err-page', pid: 6001 },
        now: () => 10001,
      });
      assert.equal(result.status, 'driver-error');
      assert.equal(result.ok, false);
      assert.equal(result.stage, 'page');
      assert.match(result.reason, /setContent boom/);
      assert.equal(state.contexts.length, 1);
      assert.equal(state.contexts[0].closed, true);
      assert.equal(result.cleanup.contextClosed, true);
      assert.equal(result.slot.released, true);
      assert.equal(result.slot.lockExistsAfterRelease, false);
      assert.deepEqual(inspectTeamSlots(teamDir).activeSlots, []);
      assert.ok(fs.readdirSync(slotsDir).some((n) => n.startsWith('released-slot-w-m352-err-page-6001-10001')));
      assert.equal(fs.existsSync(lockPath), false);
    }

    // 2) newContext throws -> driver-error stage context; slot released.
    {
      const { browser } = createFakeBrowser({ newContextThrows: 'context boom' });
      const result = await runCircuitDrillBrowserDriver({
        browser,
        slot: { teamDir, owner: 'w-m352', task: 'err-ctx', pid: 6002 },
        now: () => 10002,
      });
      assert.equal(result.status, 'driver-error');
      assert.equal(result.ok, false);
      assert.equal(result.stage, 'context');
      assert.match(result.reason, /context boom/);
      assert.equal(result.slot.released, true);
      assert.deepEqual(inspectTeamSlots(teamDir).activeSlots, []);
    }

    // 3) newContext returns no newPage -> driver-error stage context.
    {
      const { browser } = createFakeBrowser({ newContext: async () => ({}) });
      const result = await runCircuitDrillBrowserDriver({ browser });
      assert.equal(result.status, 'driver-error');
      assert.equal(result.stage, 'context');
      assert.match(result.reason, /no newPage/);
      assert.equal(result.slot.status, 'skipped-injected-driver');
    }

    // 4) newPage throws -> driver-error stage page, context still closed.
    {
      const { browser, state } = createFakeBrowser({ newPageThrows: 'newPage boom' });
      const result = await runCircuitDrillBrowserDriver({ browser });
      assert.equal(result.status, 'driver-error');
      assert.equal(result.stage, 'page');
      assert.match(result.reason, /newPage boom/);
      assert.equal(state.contexts[0].closed, true);
    }

    // 5) launched-by-runner browser: evaluate throws, finally closes context then browser and releases slot.
    {
      const { browser, state } = createFakeBrowser({
        onEvaluate: async ({ name, defaultResult }) => {
          if (name === 'invokeCircuitDrillInPage') throw new Error('evaluate boom');
          return defaultResult();
        },
      });
      const launchLog = [];
      const result = await runCircuitDrillBrowserDriver({
        chromium: createFakeChromium(browser, launchLog),
        chromePath: 'C:/fake/chrome.exe',
        slot: { teamDir, owner: 'w-m352', task: 'err-launch', pid: 6003 },
        now: () => 10003,
      });
      assert.equal(result.status, 'driver-error');
      assert.equal(result.ok, false);
      assert.equal(result.stage, 'evaluate');
      assert.equal(launchLog.length, 1);
      assert.equal(launchLog[0].executablePath, 'C:/fake/chrome.exe');
      assert.equal(result.driver, 'injected');
      assert.deepEqual(state.closedEvents, ['context.close', 'browser.close']);
      assert.equal(state.closed, true);
      assert.equal(result.cleanup.contextClosed, true);
      assert.equal(result.cleanup.browserClosed, true);
      assert.equal(result.slot.released, true);
      assert.deepEqual(inspectTeamSlots(teamDir).activeSlots, []);
      assert.ok(fs.readdirSync(slotsDir).some((n) => n.startsWith('released-slot-w-m352-err-launch-6003-10003')));
    }

    // 6) close errors are recorded without masking cleanup of the rest.
    {
      const { browser, state } = createFakeBrowser({ contextCloseThrows: 'context close boom', browserCloseThrows: 'browser close boom' });
      const result = await withRealHarness(() => runCircuitDrillBrowserDriver({
        chromium: createFakeChromium(browser),
        slot: { teamDir, owner: 'w-m352', task: 'err-close', pid: 6004 },
        now: () => 10004,
      }));
      assert.equal(result.ok, true, 'close errors do not turn a passing drill red');
      assert.equal(result.cleanup.contextClosed, false);
      assert.equal(result.cleanup.browserClosed, false);
      assert.match(result.cleanup.contextCloseError, /context close boom/);
      assert.match(result.cleanup.browserCloseError, /browser close boom/);
      assert.equal(state.closed, true);
      assert.equal(result.slot.released, true, 'slot still released even if close threw');
      assert.deepEqual(inspectTeamSlots(teamDir).activeSlots, []);
    }
  }
});

// ---------------------------------------------------------------------------
// Harness self-containment (isolated vm = no Node globals shared)
// ---------------------------------------------------------------------------

test('M352 teeth: serialized page harness + bundle install and run the real runtime inside an isolated vm context', async () => {
  const harness = buildCircuitDrillHarnessSource(AUDIT_ROOT);
  assert.ok(harness.includes(BROWSER_DRILL_MODULES_GLOBAL));
  assert.ok(harness.includes('__auditCircuitDrill'));
  for (const entry of BROWSER_DRILL_RUNTIME_ENTRIES) assert.ok(harness.includes(entry), `bundle mentions ${entry}`);
  assert.ok(!/require\(\s*['"]node:/.test(harness));
  assert.ok(!/from\s+['"]node:/.test(harness));
  const bundle = buildCircuitDrillBundleSource(AUDIT_ROOT);
  assert.ok(bundle.length > 100000);
  assert.ok(harness.length > bundle.length);

  const html = buildCircuitDrillHtml(AUDIT_ROOT);
  assert.ok(html.includes('<script>'));
  assert.ok(html.includes('</script>'));
  assert.equal(html.split('</script').length, 2, 'only the closing tag of the single harness script');

  // Run the actual inline script inside an isolated vm realm (browser-like).
  const sandbox = {
    performance,
    console,
    navigator: { userAgent: 'm352-vm-fake', hardwareConcurrency: 2 },
    location: { href: 'about:blank' },
  };
  const ctx = vm.createContext(sandbox);
  new vm.Script(harness, { filename: 'circuit-drill-harness.js' }).runInContext(ctx);
  const apiInfo = vm.runInContext('({ installed: globalThis.__auditCircuitDrill.installed, schemaVersion: globalThis.__auditCircuitDrill.schemaVersion, hasRun: typeof globalThis.__auditCircuitDrill.run === "function", hasReadback: typeof globalThis.__auditCircuitDrill.readback === "function" })', ctx);
  assert.equal(apiInfo.installed, true);
  assert.equal(apiInfo.schemaVersion, CIRCUIT_DRILL_BROWSER_SCHEMA_VERSION);
  assert.equal(apiInfo.hasRun, true);
  assert.equal(apiInfo.hasReadback, true);

  const cfg = normalizeBrowserDrillOptions({});
  const raw = await vm.runInContext(`globalThis.__auditCircuitDrill.run(${JSON.stringify(cfg)})`, ctx);
  assert.equal(raw.installed, true, raw.error || '');
  assert.equal(raw.error, null);
  assert.equal(raw.drill.firstPinnedIndex, 6);
  assert.equal(raw.drill.probe.rows.length, 5);
  assert.equal(raw.environment.userAgent, 'm352-vm-fake');
  assert.equal(raw.environment.clockSource, 'performance.now');
  assert.equal(raw.environment.realClock, true);

  const readbackInVm = await vm.runInContext(`(${String(readCircuitDrillReadbackInPage)})()`, ctx);
  assert.equal(readbackInVm.installed, true);
  assert.equal(readbackInVm.source, 'circuit-drill-readback-hook');
  assert.equal(readbackInVm.tierCounts.l3, 22);
  assert.equal(readbackInVm.fallbackEventsByReason.BRIDGE_REJECT, 6);
  assert.equal(readbackInVm.fallbackEventsByReason.CIRCUIT_OPEN, 16);

  const invokedInVm = await vm.runInContext(`(${String(invokeCircuitDrillInPage)})(${JSON.stringify(cfg)})`, ctx);
  assert.equal(invokedInVm.installed, true);
  assert.equal(invokedInVm.drill.firstPinnedIndex, 6);

  const ev = evaluateCircuitDrillBrowserChecks({ raw, readback: readbackInVm, pageErrors: [], config: cfg });
  assert.equal(ev.ok, true, JSON.stringify(ev.checks.filter((c) => !c.ok)));

  // Fresh vm realm without the harness: fail-closed not-installed result.
  const bareCtx = vm.createContext({ performance, console });
  const bare = await vm.runInContext(`(${String(invokeCircuitDrillInPage)})(${JSON.stringify(cfg)})`, bareCtx);
  assert.equal(bare.installed, false);
  assert.match(bare.error, /circuit drill harness not installed in page/);
  const bareReadback = vm.runInContext(`(${String(readCircuitDrillReadbackInPage)})()`, bareCtx);
  assert.equal(bareReadback.installed, false);
  const bareEval = evaluateCircuitDrillBrowserChecks({ raw: bare, readback: bareReadback, pageErrors: [], config: cfg });
  assert.equal(bareEval.ok, false);
  assert.equal(bareEval.checks.find((c) => c.id === 'browser-harness-installed').ok, false);
  assert.equal(bareEval.checks.find((c) => c.id === 'browser-readback-present').ok, false);
});

// ---------------------------------------------------------------------------
// Snapshot / return-copy discipline
// ---------------------------------------------------------------------------

test('M352 teeth: driver result is a snapshot — mutating it cannot corrupt later runs or captured page data', async () => {
  const captured = [];
  const { browser } = createFakeBrowser({
    onEvaluate: async ({ name, defaultResult }) => {
      const out = await defaultResult();
      if (name === 'invokeCircuitDrillInPage') captured.push(out);
      return out;
    },
  });
  const first = await withRealHarness(() => runCircuitDrillBrowserDriver({ browser }));
  assert.equal(first.ok, true);
  assert.equal(captured.length, 1);
  const pageRaw = captured[0];
  assert.equal(pageRaw.drill.firstPinnedIndex, 6);

  // Mutate the returned result deeply: safeCopy must isolate it from the page object.
  first.checks[0].ok = false;
  first.raw.drill.firstPinnedIndex = 99;
  first.metrics.tierCounts.l3 = 5;
  first.probe.rows.length = 0;
  first.readback.tierCounts.l3 = 1;
  first.slot.status = 'tampered';
  assert.equal(pageRaw.drill.firstPinnedIndex, 6, 'page raw object was deep-copied, not shared with result.raw');
  assert.equal(pageRaw.metrics.tierCounts.l3, 22);
  assert.equal(pageRaw.drill.probe.rows.length, 5);

  const second = await withRealHarness(() => runCircuitDrillBrowserDriver({ browser }));
  assert.equal(second.ok, true);
  assert.equal(second.checks[0].ok, true);
  assert.equal(second.raw.drill.firstPinnedIndex, 6);
  assert.equal(second.metrics.tierCounts.l3, 22);
  assert.equal(second.probe.rows.length, 5);
  assert.equal(second.readback.tierCounts.l3, 22);
  assert.equal(second.slot.status, 'skipped-injected-driver');

  // Driver-level skipProbe is honoured fail-closed: driven but red.
  const skipProbeResult = await withRealHarness(() => runCircuitDrillBrowserDriver({
    browser: createFakeBrowser().browser,
    skipProbe: true,
  }));
  assert.equal(skipProbeResult.status, 'driven');
  assert.equal(skipProbeResult.ok, false);
  assert.equal(skipProbeResult.raw.drill.probe.skipped, true);
  assert.equal(checkById(skipProbeResult, 'browser-probe-static-zero').ok, false);
  assert.equal(checkById(skipProbeResult, 'browser-pin-at-sixth').ok, true);
});

// ---------------------------------------------------------------------------
// Wiring into circuit-drill.mjs + formal section
// ---------------------------------------------------------------------------

test('M352 teeth: circuit-drill wiring routes real/fake browsers to the new driver and folds browser ok into overallOk', async () => {
  const { browser } = createFakeBrowser();
  const driven = await withRealHarness(() => runBrowserCircuitDrill({ browser }));
  assert.equal(driven.status, 'driven');
  assert.equal(driven.ok, true);
  assert.equal(driven.requested, true);
  assert.equal(driven.schemaVersion, CIRCUIT_DRILL_BROWSER_SCHEMA_VERSION);
  assert.equal(driven.checks.length, EXPECTED_CHECK_IDS.length);
  assert.equal(driven.readback.tierCounts.l3, 22);
  assert.equal(driven.probe.rows.length, 5);

  const node = runNodeCircuitDrill();
  const win = runWindowResetDrill();
  const section = buildCircuitDrillSection(node, win, driven);
  assert.equal(section.summary.ok, true);
  assert.equal(section.summary.nodeOk, true);
  assert.equal(section.summary.windowOk, true);
  assert.equal(section.summary.browserStatus, 'driven');
  assert.equal(section.summary.browserRequested, true);
  assert.equal(section.summary.browserOk, true);
  assert.equal(section.summary.overallOk, true);
  assert.equal(section.browser.status, 'driven');
  assert.equal(section.browser.ok, true);
  assert.equal(section.browser.requested, true);
  assert.equal(section.browser.checks.length, EXPECTED_CHECK_IDS.length);
  assert.equal(section.browser.driver, 'injected');
  assert.equal(section.browser.readback.tierCounts.l3, 22);
  assert.equal(section.browser.metrics.l3FallbackEventsTotal, 22);
  assert.equal(section.browser.probe.rows.length, 5);
  assert.equal(section.browser.drill.firstPinnedIndex, 6);
  assert.equal(section.browser.slot.status, 'skipped-injected-driver');
  assert.match(section.fieldNotes['browser.status'], /never a pass/);
  assert.ok(section.fieldNotes['browser.checks']);
  assert.ok(section.fieldNotes['summary.browserRequested/browserOk/overallOk']);

  // Unavailable real browser: node+window stay green, browser not-run, overallOk false.
  const missingRoot = path.join(os.tmpdir(), `m352-no-such-typora-root-${process.pid}`);
  const notRun = await runBrowserCircuitDrill({ realBrowser: true, typoraRoot: missingRoot });
  assert.equal(notRun.status, 'not-run');
  assert.equal(notRun.ok, false);
  assert.equal(notRun.requested, true);
  assert.match(notRun.reason, /browser driver unavailable/);
  const section2 = buildCircuitDrillSection(node, win, notRun);
  assert.equal(section2.summary.ok, true);
  assert.equal(section2.summary.browserStatus, 'not-run');
  assert.equal(section2.summary.browserRequested, true);
  assert.equal(section2.summary.browserOk, false);
  assert.equal(section2.summary.overallOk, false);
  assert.equal(section2.browser.ok, false);

  // Default (no driver, not requested) remains not-run and does not count against overallOk.
  const none = await runBrowserCircuitDrill({});
  assert.equal(none.status, 'not-run');
  assert.equal(none.requested, false);
  assert.equal(none.ok, false);
  const section3 = buildCircuitDrillSection(node, win, none);
  assert.equal(section3.summary.browserRequested, false);
  assert.equal(section3.summary.overallOk, true);
  assert.equal(section3.browser.status, 'not-run');
  assert.equal(section3.browser.ok, false);
});

test('M352 teeth: section summary fails closed on contradictory browser arms and the node-drill browser reason names the real driver', async () => {
  const node = runNodeCircuitDrill();
  const win = runWindowResetDrill();

  // P2-2: the embedded not-run arm in runNodeCircuitDrill must describe the
  // real M352 driver, not the retired interface-only arm.
  assert.equal(node.browser.status, 'not-run');
  assert.equal(node.browser.ok, false);
  assert.equal(node.browser.requested, false);
  assert.match(node.browser.reason, /tools\/m2\/circuit-drill-browser\.mjs/);
  assert.doesNotMatch(node.browser.reason, /interface-only/);
  assert.match(node.browser.note, /never a pass/);

  // P2-3: ok=true on a non-driven or contradictory arm must never count as
  // browserOk/overallOk, regardless of what the caller supplies.
  const contradictory = [
    { status: 'not-run', ok: true, requested: true, checks: [] },
    { status: 'not-run', ok: true, requested: true },
    { status: 'driver-error', ok: true, requested: true, checks: [{ id: 'browser-driven', ok: true, detail: '' }] },
    { status: 'invalid-result', ok: true, requested: true, checks: [{ id: 'browser-driven', ok: true, detail: '' }] },
    { ok: true, requested: true, checks: [{ id: 'browser-driven', ok: true, detail: '' }] },
    { status: 'driven', ok: true, requested: true, checks: [] },
    { status: 'driven', ok: true, requested: true },
    { status: 'driven', ok: true, requested: true, checks: [{ id: 'browser-driven', ok: 'true', detail: '' }] },
    { status: 'driven', ok: true, requested: true, checks: [{ id: 'browser-driven', ok: false, detail: 'fail' }, { id: 'browser-other', ok: true, detail: 'ok' }] },
    { status: 'driven', ok: false, requested: true, checks: [{ id: 'browser-driven', ok: true, detail: 'ok' }] },
  ];
  for (const arm of contradictory) {
    const section = buildCircuitDrillSection(node, win, arm);
    const label = JSON.stringify(arm);
    assert.equal(section.summary.ok, true, `node+window stay green: ${label}`);
    assert.equal(section.summary.browserRequested, true, label);
    assert.equal(section.summary.browserStatus, arm.status || 'not-run', label);
    assert.equal(section.summary.browserOk, false, `contradictory arm must not be browserOk: ${label}`);
    assert.equal(section.summary.overallOk, false, `contradictory arm must not yield overallOk: ${label}`);
    assert.equal(section.browser.ok, false, `contradictory arm must not report browser.ok: ${label}`);
  }
  // A non-requested arm with ok=true stays browserOk=false and does not gate overallOk.
  const notRequested = buildCircuitDrillSection(node, win, { status: 'not-run', ok: true, requested: false, checks: [] });
  assert.equal(notRequested.summary.browserOk, false);
  assert.equal(notRequested.summary.overallOk, true);
  assert.equal(notRequested.browser.ok, false);

  // Control: a genuinely driven arm with ok=true and non-empty all-green checks counts.
  const good = buildCircuitDrillSection(node, win, {
    status: 'driven',
    ok: true,
    requested: true,
    checks: [{ id: 'browser-driven', ok: true, detail: 'ok' }],
  });
  assert.equal(good.summary.browserStatus, 'driven');
  assert.equal(good.summary.browserOk, true);
  assert.equal(good.summary.overallOk, true);
  assert.equal(good.browser.ok, true);
});

// ---------------------------------------------------------------------------
// Source hygiene
// ---------------------------------------------------------------------------

test('M352 teeth: source hygiene — pure LF, rename-only slot release, no chrome.lock writes, lazy resolver reuse, no reports/', () => {
  const src = fs.readFileSync(BROWSER_MODULE_PATH, 'utf8');
  assert.equal(src.includes('\r'), false, 'circuit-drill-browser.mjs must be pure LF');
  const codeOnly = src.split(/\r?\n/).filter((line) => !/^\s*\/\//.test(line)).join('\n');
  assert.ok(!/\bunlink|rmSync|rmdirSync|Remove-Item/.test(codeOnly), 'module code must never delete files (rename-release only)');
  assert.ok(!/writeFileSync\([^)]*chromeLockPath/.test(codeOnly), 'must never write chrome.lock');
  assert.ok(codeOnly.includes('acquireLocalSlot('), 'slot acquisition reused from the M343 slot protocol helper');
  assert.ok(codeOnly.includes('releaseLocalSlot('), 'slot release reused from the M343 slot protocol helper');
  assert.ok(/renameSync\(slotPath, target\)/.test(fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'm2', 'local-dual-run.mjs'), 'utf8')), 'release helper renames the slot');
  assert.ok(!/require\(['"]playwright['"]\)|from\s+['"]playwright['"]/.test(src), 'playwright must be resolved lazily via the read-only resolver only');
  assert.ok(src.includes("from '../m0b/lib/playwright-resolver.mjs'"), 'uses the repo playwright resolver');
  assert.ok(src.includes('buildCircuitDrillHtml('), 'page HTML built from the real runtime bundle');
  assert.ok(src.includes('runCircuitDrillCore'), 'in-page drill core is the real runtime drill');
  assert.ok(src.includes('evaluateCircuitDrillBrowserChecks'), 'Node re-evaluates checks from raw observations');
  assert.ok(!codeOnly.includes("path.join(AUDIT_ROOT, 'reports'") && !codeOnly.includes('"reports/"'), 'module must never write reports/');
  assert.ok(!/\bexecSync\b|\bspawnSync\b|\bexecFileSync\b/.test(codeOnly), 'driver must not shell out');
});
