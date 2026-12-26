// M371: pure-Node toothy tests for wiring the M356 page-error five-channel
// collector into tools/m2/optin-arm.mjs (runTrajectoryArm) and
// tools/m2/local-dual-run.mjs. No browser is launched, no Chrome is started,
// nothing is written under audit/reports/; temp out dirs are removed. Fake
// EventEmitter page/context/browser objects exercise the real collector
// end-to-end so every channel, ordering, favicon exception and fail-closed
// path is pinned without Playwright.

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  M2_OPTIN_PAGEERROR_CHANNELS,
  runTrajectoryArm,
  attachOptinArmPageErrorCollector,
  extractOptinArmPageErrorChannels,
  finalizeOptinArmPageErrorCollector,
  buildOptinUnavailableCollectorOutcome,
  buildOptinPageErrorCollectorMetadata,
} from '../../tools/m2/optin-arm.mjs';
import {
  LOCAL_DUAL_RUN_SCHEMA_VERSION,
  runLocalDualRun,
} from '../../tools/m2/local-dual-run.mjs';
import {
  M2_PAGEERROR_OPTIN_DUAL_RUN_RAW_SCHEMA_VERSION,
  buildM2PageErrorSection,
} from '../../tools/m2/pageerror-formal.mjs';
import {
  installUnhandledRejectionHookInPage,
  readUnhandledRejectionsInPage,
  whiteScreenProbeInPage,
} from '../../tools/m2/pageerror-collect.mjs';
import { M2_GAMES } from '../../tools/m2/trajectories.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..', '..');
const OPTIN_ARM_PATH = path.join(AUDIT_ROOT, 'tools', 'm2', 'optin-arm.mjs');
const LOCAL_RUN_PATH = path.join(AUDIT_ROOT, 'tools', 'm2', 'local-dual-run.mjs');
const BUNDLE = 'globalThis.__auditOptinReadback = () => ({ installed: true, tierCounts: { l1: 1 }, fallbackEventsByReason: { OTHER: 0 } });';
const SNAPSHOT_SCRIPT = 'function snapshotInPage(){return {};}';
const PAYLOAD_BASE = Object.freeze({
  snapshotScript: SNAPSHOT_SCRIPT,
  serverUrl: 'http://127.0.0.1:1',
  bundleScript: null,
  seed: 1592594996,
});

function tmpDir(t, prefix = 'm371-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return dir;
}

function contentProbe() {
  return {
    readyState: 'complete',
    hasRoot: true,
    hasBody: true,
    bodyTextLength: 12,
    rootTextLength: 12,
    contentElementCount: 3,
  };
}

function whiteProbe() {
  return {
    readyState: 'complete',
    hasRoot: true,
    hasBody: true,
    bodyTextLength: 0,
    rootTextLength: 0,
    contentElementCount: 0,
  };
}

function defaultTap() {
  return {
    installed: true,
    version: 'm2-event-tap/1',
    order: 2,
    dropped: 0,
    events: [
      { order: 1, kind: 'dispatch', type: 'click', target: 'button#start', currentTarget: 'button#start', defaultPrevented: false },
      { order: 2, kind: 'listener', type: 'click', target: 'button#start', currentTarget: 'button#start', defaultPrevented: false },
    ],
    error: null,
  };
}

function defaultSnapshot() {
  return {
    root: {
      node: 'element',
      tag: 'div',
      id: 'app',
      attrs: { class: 'state-0' },
      rect: { x: 0, y: 0, width: 390, height: 844 },
      children: [{ node: 'text', text: 'step-0' }],
    },
    screens: { '#screen-title': { hidden: false, childCount: 1 } },
    probes: {},
  };
}

function defaultOptInReadback(optIn) {
  if (optIn) {
    return {
      installed: true,
      installError: null,
      tierCounts: { l1: 2, l2: 0, l3: 0, kernelSteps: 0 },
      fallbackEventsByReason: { BRIDGE_REJECT: 0, CIRCUIT_OPEN: 0 },
      stats: { l1Writes: 2 },
    };
  }
  return { installed: false, installError: null, tierCounts: null, fallbackEventsByReason: null, stats: null };
}

class FakePage extends EventEmitter {
  constructor(options = {}) {
    super();
    this.eventLog = options.eventLog || [];
    this.behavior = options.behavior || {};
    this.initScripts = [];
    this.evalCalls = [];
  }

  async addInitScript(script) {
    const fnName = typeof script === 'function' ? script.name : '';
    const source = typeof script === 'string' ? script : '';
    let kind = 'other';
    if (fnName === 'installUnhandledRejectionHookInPage') kind = 'collector-unhandled-rejection';
    else if (source.includes('__m2SnapshotFn')) kind = 'snapshot';
    else if (source.includes('__m2EventTapState')) kind = 'event-tap';
    else if (source.includes('Math.random=function')) kind = 'seed';
    else if (source.includes('__auditOptinReadback')) kind = 'bundle';
    this.initScripts.push(kind);
    this.eventLog.push(`page.addInitScript:${kind}`);
  }

  off(event, handler) {
    this.eventLog.push(`page.off:${event}`);
    return super.off(event, handler);
  }

  emit(event, ...args) {
    this.eventLog.push(`page.emit:${event}`);
    return super.emit(event, ...args);
  }

  async goto(url) {
    this.eventLog.push('page.goto');
    if (this.behavior.gotoThrow) throw new Error(this.behavior.gotoThrow);
    if (typeof this.behavior.onGoto === 'function') this.behavior.onGoto(this);
  }

  async waitForTimeout() {
    this.eventLog.push('page.waitForTimeout');
  }

  async waitForSelector() {
    this.eventLog.push('page.waitForSelector');
  }

  locator(selector) {
    const page = this;
    return {
      first: () => ({
        async click() {
          page.eventLog.push(`page.click:${selector}`);
          if (page.behavior.clickThrow) throw new Error(page.behavior.clickThrow);
          if (typeof page.behavior.onClick === 'function') page.behavior.onClick(page);
        },
        async hover() {
          page.eventLog.push(`page.hover:${selector}`);
        },
      }),
    };
  }

  get keyboard() {
    return { async press(key) { /* no-op */ } };
  }

  get mouse() {
    return { async move() { /* no-op */ } };
  }

  async evaluate(fn, arg) {
    const fnName = fn && typeof fn === 'function' ? fn.name : '';
    this.evalCalls.push(fnName);
    this.eventLog.push(`page.evaluate:${fnName}`);
    if (fn === installUnhandledRejectionHookInPage || fnName === 'installUnhandledRejectionHookInPage') {
      if (this.behavior.installHookThrow) throw new Error(this.behavior.installHookThrow);
      return { installed: true, already: false };
    }
    if (fn === readUnhandledRejectionsInPage || fnName === 'readUnhandledRejectionsInPage') {
      if (this.behavior.readoutThrow) throw new Error(this.behavior.readoutThrow);
      return {
        installed: true,
        events: (this.behavior.rejections || []).map((item) => ({ ...item })),
      };
    }
    if (fn === whiteScreenProbeInPage || fnName === 'whiteScreenProbeInPage') {
      if (this.behavior.probeThrow) throw new Error(this.behavior.probeThrow);
      if (typeof this.behavior.probeResult === 'function') return this.behavior.probeResult();
      return this.behavior.whiteScreen ? whiteProbe() : contentProbe();
    }
    if (fnName === 'settleWaitInPage') return { settledAt: 1, timedOut: false, timedOutCount: 0 };
    if (fnName === 'seekInfiniteInPage') return { seeked: 0, committed: 0, frames: 0, pending: 0, ready: 0 };
    if (fnName === 'resumeInfiniteInPage') return 0;
    if (fnName === 'evaluateSnapshotInPage') return typeof this.behavior.snapshot === 'function'
      ? this.behavior.snapshot(arg)
      : (this.behavior.snapshot || defaultSnapshot());
    if (fnName === 'readEventTapInPage') return typeof this.behavior.eventTap === 'function'
      ? this.behavior.eventTap()
      : (this.behavior.eventTap || defaultTap());
    if (fnName === 'readOptinReadbackInPage') return typeof this.behavior.optinReadback === 'function'
      ? this.behavior.optinReadback()
      : (this.behavior.optinReadback || defaultOptInReadback(this.behavior.optIn === true));
    throw new Error(`unexpected evaluate ${fnName}`);
  }
}

class FakeContext extends EventEmitter {
  constructor(options = {}) {
    super();
    this.eventLog = options.eventLog || [];
    this.behavior = options.behavior || {};
    this.page = null;
    this.closeCalls = 0;
    this.listenerCountAtClose = null;
    this.contextIndex = options.contextIndex === undefined ? -1 : options.contextIndex;
  }

  off(event, handler) {
    this.eventLog.push(`context.off:${event}`);
    return super.off(event, handler);
  }

  async newPage() {
    this.eventLog.push('context.newPage');
    if (this.behavior.newPageThrow) throw new Error(this.behavior.newPageThrow);
    const page = new FakePage({ eventLog: this.eventLog, behavior: this.behavior });
    this.page = page;
    return page;
  }

  async close() {
    this.closeCalls += 1;
    this.listenerCountAtClose = this.listenerCount('close');
    this.eventLog.push('context.close');
    this.emit('close');
  }
}

function createFakeBrowser(config = {}) {
  const world = { contexts: [], eventLog: [], behaviors: [] };
  const browser = {
    async newContext(opts) {
      const index = world.contexts.length;
      const behavior = typeof config.behaviorForContext === 'function'
        ? (config.behaviorForContext(index, opts) || {})
        : (config.behavior || {});
      const context = new FakeContext({ eventLog: world.eventLog, behavior, contextIndex: index });
      world.contexts.push(context);
      world.behaviors.push(behavior);
      return context;
    },
    async close() {},
  };
  return { world, browser };
}

function tinyGame(id = 'clash-royale') {
  return {
    id,
    entry: 'game.html',
    readySelector: '#screen-title',
    probes: ['screens'],
    screenSelectors: ['#screen-title'],
    genericSelectors: [],
    steps: [
      { name: 'step-0-wait', action: 'waitFor', expect: '#screen-title' },
      { name: 'step-1-click', action: 'click', selector: '#start-battle' },
      { name: 'step-2-hover', action: 'hover', selector: '#start-battle' },
      { name: 'step-3-key', action: 'pressKey', key: 'Escape' },
      { name: 'step-4-waitms', action: 'waitMs', ms: 0 },
    ],
  };
}

function tinySpec(id = 'clash-royale') {
  return {
    id,
    entry: 'game.html',
    readySelector: '#screen-title',
    probes: ['screens'],
    screenSelectors: ['#screen-title'],
    genericSelectors: [],
    steps: tinyGame(id).steps,
  };
}

function armForContextIndex(index) {
  const armIndex = index % 4;
  if (armIndex === 0) return 'native';
  if (armIndex === 1) return 'opt-in';
  if (armIndex === 2) return 'opt-in-again';
  return 'native-again';
}

function emitAllFiveChannels(page, options = {}) {
  const prefix = options.prefix || 'http://127.0.0.1/clash-royale';
  if (options.pageError !== false) page.emit('pageerror', new Error('boom'));
  if (options.pageError !== false) page.emit('pageerror', new Error('boom-2'));
  if (options.faviconOnly) {
    page.emit('response', { status: () => 404, url: () => `${prefix}/favicon.ico` });
    page.emit('response', { status: () => 404, url: () => `${prefix}/assets/favicon-32x32.png` });
  } else {
    page.emit('response', { status: () => 404, url: () => `${prefix}/favicon.ico` });
    page.emit('response', { status: () => 404, url: () => `${prefix}/missing.png` });
  }
  page.emit('requestfailed', {
    url: () => `${prefix}/lost.png`,
    failure: () => ({ errorText: 'net::ERR_ABORTED' }),
  });
  if (options.crash) page.emit('crash');
}

// ---------------------------------------------------------------------------
// Exports / constants / pure-Node import safety
// ---------------------------------------------------------------------------

test('M371 exports: frozen five-channel list, helpers, and pure-Node import safety', () => {
  assert.deepEqual([...M2_OPTIN_PAGEERROR_CHANNELS], [
    'pageErrors',
    'http404s',
    'unhandledRejections',
    'whiteScreens',
    'crashes',
  ]);
  assert.equal(Object.isFrozen(M2_OPTIN_PAGEERROR_CHANNELS), true);
  for (const fn of [
    attachOptinArmPageErrorCollector,
    extractOptinArmPageErrorChannels,
    finalizeOptinArmPageErrorCollector,
    buildOptinUnavailableCollectorOutcome,
    buildOptinPageErrorCollectorMetadata,
  ]) {
    assert.equal(typeof fn, 'function');
  }
  const optinArmSrc = fs.readFileSync(OPTIN_ARM_PATH, 'utf8');
  assert.ok(optinArmSrc.includes("from './pageerror-collect.mjs'"), 'collector wired via relative import');
  assert.ok(!/from\s+['"]node:/.test(optinArmSrc), 'optin-arm.mjs stays pure Node/browser-free (no node: imports)');
  assert.ok(!/require\(['"]playwright['"]\)|chromium\.launch/.test(optinArmSrc), 'optin-arm.mjs never launches a browser');
  const localSrc = fs.readFileSync(LOCAL_RUN_PATH, 'utf8');
  assert.ok(localSrc.includes('buildOptinUnavailableCollectorOutcome'), 'local-dual-run uses the shared fail-closed collector helper');
  assert.ok(localSrc.includes('buildOptinPageErrorCollectorMetadata'), 'local-dual-run records pageErrorCollector metadata on arm crash');
});

// ---------------------------------------------------------------------------
// Normal arm: five channels, favicon exception, ordering, legacy fields
// ---------------------------------------------------------------------------

test('M371 normal arm: five channels land in trace, favicon 404 excluded, collect/detach happens BEFORE context.close', async () => {
  let pageRef = null;
  const { world, browser } = createFakeBrowser({
    behavior: {
      rejections: [{ message: 'rejected-token', name: 'TypeError' }],
      whiteScreen: true,
      onGoto: (page) => {
        pageRef = page;
        emitAllFiveChannels(page, { crash: true });
      },
    },
  });
  const trace = await runTrajectoryArm({
    arm: 'native',
    game: tinyGame(),
    browser,
    payload: { ...PAYLOAD_BASE, bundleScript: null },
  });
  const context = world.contexts[0];
  const page = pageRef;
  assert.ok(page, 'page created');

  // Five channels from the real collector; favicon 404 excluded.
  assert.equal(trace.pageErrors.length, 2, 'collector pageErrors override legacy list with bounded events');
  assert.deepEqual(trace.pageErrors, [
    { message: 'boom', name: 'Error' },
    { message: 'boom-2', name: 'Error' },
  ]);
  assert.deepEqual(trace.http404s, ['http://127.0.0.1/clash-royale/missing.png']);
  assert.deepEqual(trace.unhandledRejections, [{ message: 'rejected-token', name: 'TypeError' }]);
  assert.equal(trace.whiteScreens.length, 1);
  assert.equal(trace.whiteScreens[0].kind, 'white-screen');
  assert.equal(trace.whiteScreens[0].bodyTextLength, 0);
  assert.deepEqual(trace.crashes, [{ kind: 'page-crash' }], 'normal teardown close after detach must NOT add context-closed');

  // Metadata fail-closed shape.
  assert.equal(trace.pageErrorCollector.status, 'collected');
  assert.equal(trace.pageErrorCollector.schemaVersion, 'm2-pageerror-collector/1');
  assert.deepEqual(trace.pageErrorCollector.measuredChannels, [...M2_OPTIN_PAGEERROR_CHANNELS]);
  assert.deepEqual(trace.pageErrorCollector.unmeasuredChannels, []);
  assert.deepEqual(trace.pageErrorCollector.unmeasuredReasons, {});
  assert.deepEqual(trace.pageErrorCollector.errors, []);
  assert.equal(trace.pageErrorCollector.pageErrorsSource, 'collector');

  // Legacy M343 trace fields keep their names/semantics.
  assert.equal(trace.gameId, 'clash-royale');
  assert.equal(trace.arm, 'native');
  assert.equal(trace.role, 'native');
  assert.equal(trace.steps.length, 5);
  assert.equal(trace.completedArm, true);
  assert.equal(trace.expectedSteps, 5);
  assert.equal(trace.flowError, null);
  assert.deepEqual(trace.consoleErrors, []);
  assert.equal(trace.eventTap.installed, true);
  assert.equal(trace.optInReadback.installed, false);
  assert.equal(trace.optInInstall.installStatus, 'not-applicable');
  assert.equal(trace.optInArmOk, true);
  assert.equal(trace.installStatus, 'not-applicable');
  assert.equal(trace.installError, null);
  assert.equal(trace.optInStats, null);

  // Attach hook runs right after newPage and BEFORE any addInitScript; the
  // collector's own init script is first, followed by seed/tap/snapshot.
  assert.deepEqual(page.initScripts, [
    'collector-unhandled-rejection',
    'seed',
    'event-tap',
    'snapshot',
  ]);
  const log = world.eventLog;
  const idx = (needle) => log.indexOf(needle);
  assert.ok(idx('context.newPage') >= 0);
  assert.ok(idx('context.newPage') < idx('page.addInitScript:collector-unhandled-rejection'));
  assert.ok(idx('page.addInitScript:collector-unhandled-rejection') < idx('page.evaluate:installUnhandledRejectionHookInPage'));
  assert.ok(idx('page.evaluate:installUnhandledRejectionHookInPage') < idx('page.addInitScript:seed'));

  // Ordering: readbacks -> collect (rejections readout, white probe) -> detach -> close.
  const readoutAt = idx('page.evaluate:readUnhandledRejectionsInPage');
  const probeAt = idx('page.evaluate:whiteScreenProbeInPage');
  const closeAt = idx('context.close');
  assert.ok(idx('page.evaluate:readEventTapInPage') < readoutAt, 'event tap readback precedes collector collect');
  assert.ok(idx('page.evaluate:readOptinReadbackInPage') < readoutAt, 'opt-in readback precedes collector collect');
  assert.ok(readoutAt >= 0 && probeAt > readoutAt, 'collect() refreshes rejections before the white-screen probe');
  assert.ok(closeAt > probeAt, 'context.close happens AFTER collect evaluations');
  assert.ok(idx('page.off:pageerror') > probeAt && idx('page.off:pageerror') < closeAt, 'detach removes listeners before close');
  assert.equal(context.listenerCountAtClose, 0, 'collector detached before context.close()');
  assert.equal(page.listenerCount('pageerror'), 1, 'only the legacy runTrajectoryArm pageerror listener remains');
  assert.equal(page.listenerCount('response'), 0);
  assert.equal(page.listenerCount('requestfailed'), 0);
  assert.equal(page.listenerCount('crash'), 0);
  assert.equal(context.listenerCount('close'), 0);
  assert.equal(context.closeCalls, 1);
  assert.ok(trace.crashes.every((event) => event.kind !== 'context-closed'), 'no close-while-attached crash');
});

test('M371 favicon exception: favicon-only 404s yield measured empty http404s; non-favicon URLs count', async () => {
  const favOnly = createFakeBrowser({
    behavior: { onGoto: (page) => emitAllFiveChannels(page, { faviconOnly: true, pageError: false }) },
  });
  const clean = await runTrajectoryArm({
    arm: 'native',
    game: tinyGame(),
    browser: favOnly.browser,
    payload: { ...PAYLOAD_BASE, bundleScript: null },
  });
  assert.deepEqual(clean.http404s, [], 'favicon 404s are excluded by the M349 classifier');
  assert.equal(clean.pageErrorCollector.status, 'collected');
  assert.ok(clean.pageErrorCollector.measuredChannels.includes('http404s'));
  assert.equal(clean.pageErrorCollector.unmeasuredReasons.http404s, undefined);
  assert.deepEqual(clean.pageErrors, []);

  const other = createFakeBrowser({
    behavior: {
      onGoto: (page) => {
        page.emit('response', { status: () => 404, url: () => 'http://127.0.0.1/clash-royale/favicon.ico' });
        page.emit('response', { status: () => 404, url: () => 'http://127.0.0.1/clash-royale/favicon-other.js' });
      },
    },
  });
  const mixed = await runTrajectoryArm({
    arm: 'native',
    game: tinyGame(),
    browser: other.browser,
    payload: { ...PAYLOAD_BASE, bundleScript: null },
  });
  assert.deepEqual(mixed.http404s, ['http://127.0.0.1/clash-royale/favicon-other.js']);
  assert.equal(mixed.pageErrors.length, 0);
});

test('M371 exception path: goto failure still collects, detaches, closes in finally with no fake zero', async () => {
  const { world, browser } = createFakeBrowser({
    behavior: { gotoThrow: 'goto exploded' },
  });
  const trace = await runTrajectoryArm({
    arm: 'native',
    game: tinyGame(),
    browser,
    payload: { ...PAYLOAD_BASE, bundleScript: null },
  });
  const context = world.contexts[0];
  assert.match(trace.flowError, /goto exploded/);
  assert.equal(trace.completedArm, false);
  assert.equal(trace.steps.length, 0);
  assert.equal(context.closeCalls, 1, 'context still closed after flow error');
  assert.equal(context.listenerCountAtClose, 0, 'collector detached before context.close() on the exception path');
  const log = world.eventLog;
  const probeAt = log.indexOf('page.evaluate:whiteScreenProbeInPage');
  const closeAt = log.indexOf('context.close');
  assert.ok(probeAt >= 0 && closeAt > probeAt, 'collect runs before close even when goto threw');
  assert.equal(trace.pageErrorCollector.status, 'collected');
  assert.deepEqual(trace.pageErrorCollector.measuredChannels, [...M2_OPTIN_PAGEERROR_CHANNELS]);
  assert.deepEqual(trace.pageErrors, []);
  assert.deepEqual(trace.http404s, []);
  assert.deepEqual(trace.unhandledRejections, []);
  assert.deepEqual(trace.whiteScreens, []);
  assert.deepEqual(trace.crashes, [], 'close after detach records no context-closed crash');
});

// ---------------------------------------------------------------------------
// Fail-closed: attach failure / tainted channels / collect throwing
// ---------------------------------------------------------------------------

test('M371 attach failure: page without off/removeListener fails closed, legacy pageErrors kept, collector channels absent', async () => {
  // Minimal Playwright-ish page WITHOUT off/removeListener (like the M343 fake).
  const page = {
    listeners: {},
    initScripts: [],
    on(event, handler) { (this.listeners[event] || (this.listeners[event] = [])).push(handler); },
    emit(event, arg) { for (const h of this.listeners[event] || []) h(arg); },
    async addInitScript(script) { this.initScripts.push(String(script)); },
    async goto() {
      this.emit('pageerror', new Error('legacy-boom'));
      this.emit('response', { status: () => 404, url: () => 'http://127.0.0.1/clash-royale/missing.js' });
    },
    async waitForTimeout() {},
    async waitForSelector() {},
    locator() { return { first: () => ({ async click() {}, async hover() {} }) }; },
    keyboard: { async press() {} },
    mouse: { async move() {} },
    async evaluate(fn) {
      const name = fn && fn.name ? fn.name : '(anonymous)';
      if (name === 'settleWaitInPage') return { settledAt: 1, timedOut: false, timedOutCount: 0 };
      if (name === 'seekInfiniteInPage') return { seeked: 0, committed: 0, frames: 0, pending: 0, ready: 0 };
      if (name === 'resumeInfiniteInPage') return 0;
      if (name === 'evaluateSnapshotInPage') return defaultSnapshot();
      if (name === 'readEventTapInPage') return defaultTap();
      if (name === 'readOptinReadbackInPage') return defaultOptInReadback(false);
      throw new Error(`unexpected evaluate ${name}`);
    },
  };
  const context = {
    async newPage() { return page; },
    async close() { context.closed = true; },
    closed: false,
  };
  const browser = { async newContext() { return context; }, async close() {} };
  const trace = await runTrajectoryArm({
    arm: 'native',
    game: tinyGame(),
    browser,
    payload: { ...PAYLOAD_BASE, bundleScript: null },
  });
  assert.equal(context.closed, true);
  // Legacy pageErrors fallback survives with step attribution; no collector override.
  assert.deepEqual(trace.pageErrors, [{ message: 'legacy-boom', atStep: null }]);
  for (const name of ['http404s', 'unhandledRejections', 'whiteScreens', 'crashes']) {
    assert.equal(Object.prototype.hasOwnProperty.call(trace, name), false, `${name} must be absent when unmeasured`);
  }
  assert.equal(trace.pageErrorCollector.status, 'attach-failed');
  assert.deepEqual(trace.pageErrorCollector.measuredChannels, []);
  assert.deepEqual(trace.pageErrorCollector.unmeasuredChannels, [...M2_OPTIN_PAGEERROR_CHANNELS]);
  for (const name of M2_OPTIN_PAGEERROR_CHANNELS) {
    assert.equal(trace.pageErrorCollector.unmeasuredReasons[name], 'attach-failed');
  }
  assert.equal(trace.pageErrorCollector.errors[0].stage, 'attach');
  assert.equal(trace.pageErrorCollector.errors[0].code, 'invalid-page');
  assert.equal(trace.pageErrorCollector.pageErrorsSource, 'legacy');
  assert.ok(!JSON.stringify(trace).includes('"http404s":0'), 'no fabricated zero channel');
  assert.ok(!JSON.stringify(trace).includes('"unhandledRejections":[]'), 'no fabricated empty channel');
});

test('M371 attach failure: listener registration throwing records structured attach error and cleans up', async () => {
  const eventLog = [];
  const page = new FakePage({ eventLog });
  const originalOn = page.on.bind(page);
  page.on = (event, handler) => {
    if (event === 'crash') throw new Error('on(crash) boom');
    return originalOn(event, handler);
  };
  const context = new FakeContext({ eventLog });
  const attached = await attachOptinArmPageErrorCollector(page, context);
  assert.equal(attached.collector, null);
  assert.equal(attached.error.stage, 'attach');
  assert.equal(attached.error.code, 'attach-listener-failed');
  assert.match(attached.error.message, /on\(crash\) boom/);
  assert.equal(page.listenerCount('pageerror'), 0, 'already-registered listeners cleaned up on attach failure');
  assert.equal(page.listenerCount('response'), 0);
  assert.equal(page.listenerCount('requestfailed'), 0);
  assert.equal(context.listenerCount('close'), 0, 'context listener registered after crash is cleaned before it');
});

test('M371 tainted channels: real collector probe/readout errors omit only affected channels, never fake zeros', async () => {
  const { browser } = createFakeBrowser({
    behavior: {
      probeThrow: 'probe exploded',
      readoutThrow: 'readout exploded',
      onGoto: (page) => emitAllFiveChannels(page, { crash: true }),
    },
  });
  const trace = await runTrajectoryArm({
    arm: 'native',
    game: tinyGame(),
    browser,
    payload: { ...PAYLOAD_BASE, bundleScript: null },
  });
  assert.equal(trace.pageErrorCollector.status, 'collected');
  assert.deepEqual(trace.pageErrorCollector.measuredChannels, ['pageErrors', 'http404s', 'crashes']);
  assert.deepEqual(trace.pageErrorCollector.unmeasuredChannels, ['unhandledRejections', 'whiteScreens']);
  assert.equal(trace.pageErrorCollector.unmeasuredReasons.unhandledRejections, 'readout-failed');
  assert.equal(trace.pageErrorCollector.unmeasuredReasons.whiteScreens, 'probe-failed');
  assert.equal(Object.prototype.hasOwnProperty.call(trace, 'unhandledRejections'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(trace, 'whiteScreens'), false);
  assert.equal(trace.pageErrors.length, 2);
  assert.deepEqual(trace.http404s, ['http://127.0.0.1/clash-royale/missing.png']);
  assert.deepEqual(trace.crashes, [{ kind: 'page-crash' }]);
});

test('M371 collect throwing: finalize still detaches, omits every channel, records collect-failed metadata', async () => {
  let detachCalls = 0;
  const collector = {
    snapshot: () => ({ traceChannels: {} }),
    collect: async () => { throw new Error('collect boom'); },
    detach: () => {
      detachCalls += 1;
      return { detached: true, removedListeners: 5, cleanupErrors: [] };
    },
  };
  const outcome = await finalizeOptinArmPageErrorCollector(collector);
  assert.equal(detachCalls, 1, 'detach must run even when collect throws');
  assert.equal(outcome.status, 'collect-failed');
  assert.deepEqual(outcome.traceChannels, {});
  assert.deepEqual(outcome.measuredChannels, []);
  assert.deepEqual(outcome.unmeasuredChannels, [...M2_OPTIN_PAGEERROR_CHANNELS]);
  for (const name of M2_OPTIN_PAGEERROR_CHANNELS) {
    assert.equal(outcome.unmeasuredReasons[name], 'collect-failed');
  }
  assert.equal(outcome.errors[0].stage, 'collect');
  assert.equal(outcome.errors[0].code, 'collect-failed');
  assert.ok(outcome.errors[0].message.includes('collect boom'));
  assert.equal(outcome.pageErrorsSource, 'legacy');
  const metadata = buildOptinPageErrorCollectorMetadata(outcome);
  assert.equal(metadata.status, 'collect-failed');
  assert.deepEqual(metadata.measuredChannels, []);
  assert.deepEqual(metadata.unmeasuredChannels, [...M2_OPTIN_PAGEERROR_CHANNELS]);
  assert.deepEqual(metadata.errors.map((item) => [item.stage, item.code]), [['collect', 'collect-failed']]);
});

test('M371 finalize edge cases: malformed collector, null snapshot, detach throw, cleanup errors, copy isolation', async () => {
  // Malformed collector: no collect/detach/snapshot API, best-effort detach if present.
  let partialDetach = 0;
  const malformed = await finalizeOptinArmPageErrorCollector({ detach() { partialDetach += 1; } });
  assert.equal(partialDetach, 1);
  assert.equal(malformed.status, 'not-attached');
  assert.deepEqual(malformed.traceChannels, {});
  assert.deepEqual(malformed.measuredChannels, []);

  // collect resolves null -> collect-failed and detach still runs.
  let detachNull = 0;
  const nullOutcome = await finalizeOptinArmPageErrorCollector({
    collect: async () => null,
    detach: () => { detachNull += 1; return { cleanupErrors: [] }; },
    snapshot: () => ({}),
  });
  assert.equal(detachNull, 1);
  assert.equal(nullOutcome.status, 'collect-failed');
  assert.ok(nullOutcome.errors.some((item) => item.message.includes('未返回 snapshot')));

  // detach throwing after a good collect keeps measured channel data and records the detach error.
  const detachThrow = await finalizeOptinArmPageErrorCollector({
    collect: async () => ({
      schemaVersion: 'm2-pageerror-collector/1',
      traceChannels: { crashes: [{ kind: 'page-crash' }] },
      measured: { crashes: true },
    }),
    detach: () => { throw new Error('detach boom'); },
    snapshot: () => ({}),
  });
  assert.equal(detachThrow.status, 'collected');
  assert.deepEqual(detachThrow.traceChannels.crashes, [{ kind: 'page-crash' }]);
  assert.ok(detachThrow.errors.some((item) => item.stage === 'detach' && item.message.includes('detach boom')));

  // cleanupErrors from detach are recorded while collected data survives.
  const cleanup = await finalizeOptinArmPageErrorCollector({
    collect: async () => ({
      traceChannels: { http404s: [] },
      measured: { http404s: true },
    }),
    detach: () => ({ cleanupErrors: [{ event: 'response', message: 'remove failed' }] }),
    snapshot: () => ({}),
  });
  assert.equal(cleanup.status, 'collected');
  assert.deepEqual(cleanup.traceChannels.http404s, []);
  assert.ok(cleanup.errors.some((item) => item.stage === 'detach' && item.code === 'cleanup-errors'));

  // snapshot with channel errors marks status snapshot-invalid but keeps valid channels.
  const snapshotInvalid = await finalizeOptinArmPageErrorCollector({
    collect: async () => ({
      traceChannels: { http404s: 'not-an-array', crashes: [{ kind: 'page-crash' }] },
      measured: { http404s: true, crashes: true },
    }),
    detach: () => ({ cleanupErrors: [] }),
    snapshot: () => ({}),
  });
  assert.equal(snapshotInvalid.status, 'snapshot-invalid');
  assert.deepEqual(snapshotInvalid.traceChannels, { crashes: [{ kind: 'page-crash' }] });
  assert.equal(snapshotInvalid.unmeasuredReasons.http404s, 'invalid-channel');

  // Fresh copies: mutating metadata/outcome arrays never leaks back.
  const base = extractOptinArmPageErrorChannels({
    schemaVersion: 'm2-pageerror-collector/1',
    measured: { pageErrors: true, http404s: true, unhandledRejections: true, whiteScreens: true, crashes: true },
    traceChannels: {
      pageErrors: [{ message: 'm', name: 'Error' }],
      http404s: ['http://127.0.0.1/g/missing.js'],
      unhandledRejections: [],
      whiteScreens: [],
      crashes: [],
    },
  });
  const metadata = buildOptinPageErrorCollectorMetadata(base);
  metadata.measuredChannels.push('tampered');
  metadata.unmeasuredChannels.push('tampered');
  metadata.unmeasuredReasons.crashes = 'tampered';
  metadata.errors.push({ stage: 'x', code: 'y', message: 'z' });
  assert.equal(base.measuredChannels.includes('tampered'), false);
  assert.equal(base.unmeasuredChannels.includes('tampered'), false);
  assert.equal(base.unmeasuredReasons.crashes, undefined);
  assert.equal(base.errors.length, 0);
  assert.equal(base.pageErrorsSource, 'collector');
});

test('M371 malformed snapshots: measured map required, invalid channels/items omitted, inconsistent measured flagged', () => {
  const nonObject = extractOptinArmPageErrorChannels(null);
  assert.equal(nonObject.status, 'snapshot-invalid');
  assert.deepEqual(nonObject.measuredChannels, []);
  assert.deepEqual(nonObject.unmeasuredChannels, [...M2_OPTIN_PAGEERROR_CHANNELS]);
  for (const name of M2_OPTIN_PAGEERROR_CHANNELS) assert.equal(nonObject.unmeasuredReasons[name], 'invalid-snapshot');

  // M361 review regression: traceChannels present WITHOUT measured map must never be trusted as measured.
  const missingMeasured = extractOptinArmPageErrorChannels({
    traceChannels: { pageErrors: [], http404s: [] },
  });
  assert.equal(missingMeasured.status, 'snapshot-invalid');
  assert.deepEqual(missingMeasured.traceChannels, {});
  assert.deepEqual(missingMeasured.measuredChannels, []);
  assert.deepEqual(missingMeasured.unmeasuredChannels, [...M2_OPTIN_PAGEERROR_CHANNELS]);
  assert.equal(missingMeasured.pageErrorsSource, 'legacy');

  // Invalid channel shapes fail per channel; valid channels survive.
  const badShape = extractOptinArmPageErrorChannels({
    traceChannels: { http404s: 'not-an-array', crashes: [{ kind: 'page-crash' }] },
    measured: { http404s: true, crashes: true },
  });
  assert.deepEqual(badShape.measuredChannels, ['crashes']);
  assert.deepEqual(badShape.traceChannels, { crashes: [{ kind: 'page-crash' }] });
  assert.equal(badShape.unmeasuredReasons.http404s, 'invalid-channel');
  assert.ok(badShape.errors.some((item) => item.code === 'invalid-channel'));

  // Empty items / non-string http404s / empty event objects are rejected fail-closed.
  const badItems = extractOptinArmPageErrorChannels({
    traceChannels: {
      http404s: [''],
      pageErrors: [{}],
      unhandledRejections: [''],
      whiteScreens: ['ok-event'],
      crashes: [{ kind: 'page-crash', nested: { ok: true } }],
    },
    measured: { http404s: true, pageErrors: true, unhandledRejections: true, whiteScreens: true, crashes: true },
  });
  assert.deepEqual(badItems.measuredChannels, ['whiteScreens', 'crashes']);
  assert.deepEqual(badItems.traceChannels, {
    whiteScreens: ['ok-event'],
    crashes: [{ kind: 'page-crash', nested: { ok: true } }],
  });
  assert.equal(badItems.unmeasuredReasons.http404s, 'invalid-channel');
  assert.equal(badItems.unmeasuredReasons.pageErrors, 'invalid-channel');
  assert.equal(badItems.unmeasuredReasons.unhandledRejections, 'invalid-channel');

  // traceChannels entry but measured declared false -> omitted + channel-marked-unmeasured error.
  const inconsistent = extractOptinArmPageErrorChannels({
    traceChannels: { crashes: [{ kind: 'page-crash' }] },
    measured: { crashes: false },
    unmeasuredReasons: { crashes: 'no-context' },
  });
  assert.equal(inconsistent.status, 'collected');
  assert.deepEqual(inconsistent.traceChannels, {});
  assert.equal(inconsistent.unmeasuredReasons.crashes, 'no-context');
  assert.ok(inconsistent.errors.some((item) => item.code === 'channel-marked-unmeasured'));
});

// ---------------------------------------------------------------------------
// End-to-end local dual-run (injected fake browser, no Chrome) + M349
// ---------------------------------------------------------------------------

test('M371 local dual-run: 9-game raw traces carry five channels, M349 consumes m2-optin-dual-run-raw/1, legacy fields intact', async (t) => {
  const outDir = tmpDir(t, 'm371-out-');
  const allGames = [...M2_GAMES];
  const clashIndex = allGames.indexOf('clash-royale');
  assert.ok(clashIndex >= 0);
  const dirtyContextIndex = clashIndex * 4 + 1; // clash-royale opt-in arm
  const specs = allGames.map((id) => tinySpec(id));
  const { world, browser } = createFakeBrowser({
    behaviorForContext: (index) => {
      const arm = armForContextIndex(index);
      const optIn = arm === 'opt-in' || arm === 'opt-in-again';
      if (index === dirtyContextIndex) {
        return {
          optIn,
          rejections: [{ message: 'token-boom', name: 'TypeError' }],
          whiteScreen: true,
          onGoto: (page) => emitAllFiveChannels(page, { crash: true }),
        };
      }
      return { optIn };
    },
  });
  const report = await runLocalDualRun({
    games: allGames,
    bundleScript: BUNDLE,
    browser,
    gameSpecs: specs,
    outDir,
  });
  assert.equal(report.schemaVersion, LOCAL_DUAL_RUN_SCHEMA_VERSION);
  assert.equal(report.status, 'completed');
  assert.equal(report.slot.status, 'skipped-injected-driver', 'injected driver never takes a browser slot');
  assert.equal(report.slot.chromeLockHeld, false);
  assert.equal(report.environment.chromeLockHeld, false);
  assert.equal(world.contexts.length, allGames.length * 4);
  assert.equal(world.contexts.every((c) => c.closeCalls === 1 && c.listenerCountAtClose === 0), true, 'every arm collected, detached, then closed');
  assert.equal(world.contexts.every((c) => !c.listenerCountAtClose), true);

  const raw = JSON.parse(fs.readFileSync(path.join(outDir, 'raw-traces.json'), 'utf8'));
  assert.equal(raw.schemaVersion, M2_PAGEERROR_OPTIN_DUAL_RUN_RAW_SCHEMA_VERSION);
  assert.equal(raw.traces.length, allGames.length * 4);
  for (const trace of raw.traces) {
    // Existing M343 fields preserved.
    for (const key of [
      'gameId', 'arm', 'role', 'steps', 'pageErrors', 'consoleErrors', 'flowError',
      'completedArm', 'expectedSteps', 'eventTap', 'optInReadback', 'optInInstall',
      'optInStats', 'optInArmOk', 'installStatus', 'installError',
    ]) {
      assert.equal(Object.prototype.hasOwnProperty.call(trace, key), true, `${trace.gameId}/${trace.arm} lost legacy field ${key}`);
    }
    assert.equal(trace.completedArm, true);
    assert.equal(trace.flowError, null);
    assert.equal(trace.pageErrorCollector.status, 'collected');
    assert.deepEqual(trace.pageErrorCollector.measuredChannels, [...M2_OPTIN_PAGEERROR_CHANNELS]);
    assert.deepEqual(trace.pageErrorCollector.unmeasuredChannels, []);
    for (const channel of M2_OPTIN_PAGEERROR_CHANNELS) {
      assert.equal(Object.prototype.hasOwnProperty.call(trace, channel), true, `${trace.gameId}/${trace.arm} missing channel ${channel}`);
      assert.equal(Array.isArray(trace[channel]), true);
    }
  }
  const dirtyTrace = raw.traces.find((tr) => tr.gameId === 'clash-royale' && tr.arm === 'opt-in');
  assert.ok(dirtyTrace);
  assert.deepEqual(dirtyTrace.pageErrors, [
    { message: 'boom', name: 'Error' },
    { message: 'boom-2', name: 'Error' },
  ]);
  assert.deepEqual(dirtyTrace.http404s, ['http://127.0.0.1/clash-royale/missing.png'], 'favicon 404 excluded in local dual-run too');
  assert.deepEqual(dirtyTrace.unhandledRejections, [{ message: 'token-boom', name: 'TypeError' }]);
  assert.equal(dirtyTrace.whiteScreens.length, 1);
  assert.deepEqual(dirtyTrace.crashes, [{ kind: 'page-crash' }]);
  const cleanTrace = raw.traces.find((tr) => tr.gameId === 'clash-royale' && tr.arm === 'native');
  assert.deepEqual(cleanTrace.pageErrors, []);
  assert.deepEqual(cleanTrace.http404s, []);
  assert.deepEqual(cleanTrace.unhandledRejections, []);
  assert.deepEqual(cleanTrace.whiteScreens, []);
  assert.deepEqual(cleanTrace.crashes, []);

  // P0 correctly fails closed due to the dirty arm's pageErrors>0; other
  // fields stay intact (pageErrorsZero false, behavior unaffected).
  assert.equal(report.ok, false);
  assert.equal(report.p0.ok, false);
  const clashResult = report.p0.gameResults.find((g) => g.gameId === 'clash-royale');
  assert.equal(clashResult.pageErrors.optIn, 2);
  assert.equal(clashResult.pageErrorsZero, false);
  assert.equal(clashResult.p0Pass, false);

  // M349 formal builder accepts the raw-traces payload directly: all nine
  // games measured, the dirty arm contributes exactly one of each channel.
  const section = buildM2PageErrorSection({
    schemaVersion: M2_PAGEERROR_OPTIN_DUAL_RUN_RAW_SCHEMA_VERSION,
    traces: raw.traces,
  });
  assert.equal(section.ok, true, JSON.stringify(section.errors));
  assert.deepEqual(section.section.missingGames, []);
  assert.equal(section.section.allZero, false);
  assert.equal(section.section.pageErrorsTotal, 2);
  assert.equal(section.section.nonFavicon404Total, 1);
  assert.equal(section.section.unhandledRejectionsTotal, 1);
  assert.equal(section.section.whiteScreenCount, 1);
  assert.equal(section.section.crashCount, 1);
  const clashEntry = section.section.perGame.find((entry) => entry.gameId === 'clash-royale');
  assert.equal(clashEntry.measured, true);
  assert.deepEqual(
    {
      pageErrors: clashEntry.pageErrors,
      nonFavicon404: clashEntry.nonFavicon404,
      unhandledRejections: clashEntry.unhandledRejections,
      whiteScreens: clashEntry.whiteScreens,
      crashes: clashEntry.crashes,
    },
    { pageErrors: 2, nonFavicon404: 1, unhandledRejections: 1, whiteScreens: 1, crashes: 1 },
  );
  const boxEntry = section.section.perGame.find((entry) => entry.gameId === 'boxhead');
  assert.equal(boxEntry.measured, true);
  assert.equal(boxEntry.pageErrors + boxEntry.nonFavicon404 + boxEntry.unhandledRejections + boxEntry.whiteScreens + boxEntry.crashes, 0);
  assert.equal(report.p0.p0Projection.formalSchemaCompliant, false, 'P0 projection/AZ schema scope unchanged by M371 (no threshold relaxation)');
});

test('M371 local dual-run: clean 9-game run has all five measured channels zero and P0 passes', async (t) => {
  const outDir = tmpDir(t, 'm371-clean-');
  const allGames = [...M2_GAMES];
  const { browser } = createFakeBrowser({
    behaviorForContext: (index) => {
      const arm = armForContextIndex(index);
      return { optIn: arm === 'opt-in' || arm === 'opt-in-again' };
    },
  });
  const report = await runLocalDualRun({
    games: allGames,
    bundleScript: BUNDLE,
    browser,
    gameSpecs: allGames.map((id) => tinySpec(id)),
    outDir,
  });
  assert.equal(report.status, 'completed');
  assert.equal(report.ok, true);
  assert.equal(report.p0.stats.p0PassedGames, allGames.length);
  const raw = JSON.parse(fs.readFileSync(path.join(outDir, 'raw-traces.json'), 'utf8'));
  assert.equal(raw.traces.length, allGames.length * 4);
  const section = buildM2PageErrorSection({
    schemaVersion: M2_PAGEERROR_OPTIN_DUAL_RUN_RAW_SCHEMA_VERSION,
    traces: raw.traces,
  });
  assert.equal(section.ok, true, JSON.stringify(section.errors));
  assert.equal(section.section.allZero, true);
  assert.deepEqual(section.section.missingGames, []);
  assert.equal(section.section.pageErrorsTotal, 0);
  assert.equal(section.section.nonFavicon404Total, 0);
  assert.equal(section.section.unhandledRejectionsTotal, 0);
  assert.equal(section.section.whiteScreenCount, 0);
  assert.equal(section.section.crashCount, 0);
  for (const entry of section.section.perGame) assert.equal(entry.measured, true, `${entry.gameId} measured`);
});

test('M371 local dual-run arm-crash placeholder: all five channels unmeasured arm-crashed, legacy fields kept', async () => {
  const allGames = ['clash-royale'];
  let contextCalls = 0;
  const world = { contexts: [] };
  const browser = {
    async newContext() {
      contextCalls += 1;
      if (contextCalls === 2) throw new Error('context boom (arm crash)');
      const context = new FakeContext({
        eventLog: [],
        behavior: { optIn: contextCalls % 4 === 2 || contextCalls % 4 === 3, eventLog: [] },
      });
      world.contexts.push(context);
      return context;
    },
    async close() {},
  };
  const report = await runLocalDualRun({
    games: allGames,
    bundleScript: BUNDLE,
    browser,
    gameSpecs: [tinySpec('clash-royale')],
  });
  assert.equal(report.status, 'completed');
  assert.equal(report.ok, false, 'a crashed arm fails closed');
  assert.equal(world.contexts.length, 3, 'other arms still swept');
  const second = report.p0.gameResults[0].missingReasons;
  assert.ok(second.optIn !== null, 'opt-in arm is missing/incomplete due to the crash');
  const g = report.p0.gameResults[0];
  assert.equal(g.pageErrors.optIn, 0);
  assert.equal(g.pageErrorsZero, false, 'missing arm is never a measured zero');
  // Arm-crash placeholder trace shape (raw traces are written only with outDir;
  // inspect via a temp outDir in the dedicated run below).
});

test('M371 local dual-run arm-crash placeholder (raw trace): pageErrorCollector metadata recorded, no fabricated channels', async (t) => {
  const outDir = tmpDir(t, 'm371-crash-');
  let contextCalls = 0;
  const browser = {
    async newContext() {
      contextCalls += 1;
      if (contextCalls === 2) throw new Error('context boom (arm crash)');
      const optIn = contextCalls === 3 || contextCalls === 4;
      return new FakeContext({ eventLog: [], behavior: { optIn } });
    },
    async close() {},
  };
  const report = await runLocalDualRun({
    games: ['clash-royale'],
    bundleScript: BUNDLE,
    browser,
    gameSpecs: [tinySpec('clash-royale')],
    outDir,
  });
  assert.equal(report.ok, false);
  const raw = JSON.parse(fs.readFileSync(path.join(outDir, 'raw-traces.json'), 'utf8'));
  const crashed = raw.traces.find((tr) => tr.arm === 'opt-in');
  assert.ok(crashed);
  assert.equal(crashed.gameId, 'clash-royale');
  assert.equal(crashed.arm, 'opt-in');
  assert.equal(crashed.role, 'opt-in');
  assert.deepEqual(crashed.steps, []);
  assert.deepEqual(crashed.pageErrors, []);
  assert.deepEqual(crashed.consoleErrors, []);
  assert.match(crashed.flowError, /context boom \(arm crash\)/);
  assert.equal(crashed.completedArm, false);
  assert.equal(crashed.expectedSteps, 5);
  assert.equal(crashed.eventTap.installed, false);
  assert.equal(crashed.optInReadback.installed, false);
  assert.equal(crashed.optInInstall.installStatus, 'install-error');
  assert.equal(crashed.optInArmOk, false);
  assert.equal(crashed.installStatus, 'install-error');
  assert.equal(crashed.installError, crashed.flowError);
  for (const name of ['http404s', 'unhandledRejections', 'whiteScreens', 'crashes']) {
    assert.equal(Object.prototype.hasOwnProperty.call(crashed, name), false, `${name} must be absent from crash placeholder`);
  }
  assert.equal(crashed.pageErrorCollector.status, 'arm-crashed');
  assert.equal(crashed.pageErrorCollector.schemaVersion, null);
  assert.deepEqual(crashed.pageErrorCollector.measuredChannels, []);
  assert.deepEqual(crashed.pageErrorCollector.unmeasuredChannels, [...M2_OPTIN_PAGEERROR_CHANNELS]);
  for (const name of M2_OPTIN_PAGEERROR_CHANNELS) {
    assert.equal(crashed.pageErrorCollector.unmeasuredReasons[name], 'arm-crashed');
  }
  assert.deepEqual(crashed.pageErrorCollector.errors.map((item) => [item.stage, item.code]), [['arm', 'arm-crashed']]);
  assert.equal(crashed.pageErrorCollector.pageErrorsSource, null);
  assert.ok(!/"http404s":\s*0/.test(JSON.stringify(crashed)), 'no fabricated zero channel in crash placeholder');
});

test('M371 source wiring order: attach after newPage before init scripts; finalize before close; crash metadata in local runner', () => {
  const optinSrc = fs.readFileSync(OPTIN_ARM_PATH, 'utf8');
  const newPageAt = optinSrc.indexOf('page = await context.newPage();');
  const attachAt = optinSrc.indexOf('const attachedCollector = await attachOptinArmPageErrorCollector(page, context);');
  const seedInitAt = optinSrc.indexOf('if (payload.seed !== undefined && payload.seed !== null)');
  const finalizeAt = optinSrc.indexOf('finalizeOptinArmPageErrorCollector(collector),');
  const closeAt = optinSrc.indexOf('try { await context.close(); } catch { /* ignore */ }');
  const metadataAt = optinSrc.indexOf('trace.pageErrorCollector = buildOptinPageErrorCollectorMetadata(collectorResult);');
  assert.ok(newPageAt > 0 && attachAt > newPageAt, 'collector attaches right after newPage');
  assert.ok(seedInitAt > attachAt, 'collector attaches before any arm addInitScript');
  assert.ok(finalizeAt > 0 && closeAt > finalizeAt, 'collect/detach runs BEFORE context.close()');
  assert.ok(metadataAt > closeAt, 'trace metadata recorded after close');
  assert.ok(optinSrc.includes("collectorOutcome = buildOptinUnavailableCollectorOutcome('attach-failed'"), 'attach failure recorded fail-closed');
  const localSrc = fs.readFileSync(LOCAL_RUN_PATH, 'utf8');
  assert.ok(localSrc.includes('buildOptinUnavailableCollectorOutcome(') && localSrc.includes("'arm-crashed'"), 'arm crash placeholder uses arm-crashed outcome');
  assert.ok(localSrc.includes('pageErrorCollector: buildOptinPageErrorCollectorMetadata(collectorOutcome)'), 'arm crash placeholder records pageErrorCollector metadata');
});
