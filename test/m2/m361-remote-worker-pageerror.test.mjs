// M361: pure-Node toothy tests for wiring the M356 page-error four-channel
// collector into tools/m2/remote-worker.mjs and staging its dependency tree
// from tools/m2/run-m2-dual.mjs. No browser is launched, no Chrome is
// started, nothing is written under audit/reports/ or audit/out/. Fake
// EventEmitter page/context objects exercise the real collector and the
// exported pure wiring helpers end-to-end into M349 buildM2PageErrorSection.

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  M2_REMOTE_PAGEERROR_CHANNELS,
  M2_REMOTE_PAGEERROR_COLLECTOR_SPECIFIERS,
  attachArmPageErrorCollector,
  finalizeArmPageErrorCollector,
  extractArmPageErrorChannels,
  buildArmTrace,
  buildArmCrashPlaceholder,
  buildUnavailableCollectorOutcome,
} from '../../tools/m2/remote-worker.mjs';
import {
  M2_PAGEERROR_COLLECTOR_STAGING_FILES,
  copyPageErrorCollectorStagingFiles,
} from '../../tools/m2/run-m2-dual.mjs';
import {
  M2_PAGEERROR_FORMAL_GAMES,
  buildM2PageErrorSection,
} from '../../tools/m2/pageerror-formal.mjs';
import {
  whiteScreenProbeInPage,
  installUnhandledRejectionHookInPage,
  readUnhandledRejectionsInPage,
} from '../../tools/m2/pageerror-collect.mjs';

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const NINE = [...M2_PAGEERROR_FORMAL_GAMES];
const SWEEP_ARMS = Object.freeze(['native', 'native-again', 'bridge-guard']);

// ---------------------------------------------------------------------------
// Fake Playwright-shaped page/context (EventEmitter, no browser)
// ---------------------------------------------------------------------------

function notWhiteProbe(overrides = {}) {
  return {
    readyState: 'complete',
    hasRoot: true,
    hasBody: true,
    bodyTextLength: 12,
    rootTextLength: 12,
    contentElementCount: 3,
    ...overrides,
  };
}

function whiteProbe(overrides = {}) {
  return {
    readyState: 'complete',
    hasRoot: true,
    hasBody: true,
    bodyTextLength: 0,
    rootTextLength: 0,
    contentElementCount: 0,
    ...overrides,
  };
}

class FakePage extends EventEmitter {
  constructor(options = {}) {
    super();
    this.eventLog = options.eventLog || [];
    this.probeResult = options.probeResult || notWhiteProbe();
    this.probeError = options.probeError || null;
    this.readoutError = options.readoutError || null;
    this.installError = options.installError || null;
    this.rejections = options.rejections || [];
    this.addInitScriptCalls = [];
    this.evaluateCalls = [];
  }

  async addInitScript(fn) {
    this.addInitScriptCalls.push(fn);
    this.eventLog.push('page.addInitScript');
  }

  async evaluate(fn) {
    this.evaluateCalls.push(fn);
    // Match by function name too: the staged-layout test imports a second
    // copy of pageerror-collect.mjs, so identity across module instances
    // differs while Playwright would still serialize the same function.
    const fnName = fn && typeof fn === 'function' ? fn.name : '';
    if (fn === installUnhandledRejectionHookInPage || fnName === 'installUnhandledRejectionHookInPage') {
      this.eventLog.push('page.evaluate(installHook)');
      if (this.installError) throw this.installError;
      return { installed: true, already: false };
    }
    if (fn === readUnhandledRejectionsInPage || fnName === 'readUnhandledRejectionsInPage') {
      this.eventLog.push('page.evaluate(readUnhandledRejections)');
      if (this.readoutError) throw this.readoutError;
      return { installed: true, events: this.rejections.map((item) => ({ ...item })) };
    }
    if (fn === whiteScreenProbeInPage || fnName === 'whiteScreenProbeInPage') {
      this.eventLog.push('page.evaluate(whiteScreenProbe)');
      if (this.probeError) throw this.probeError;
      return typeof this.probeResult === 'function' ? this.probeResult() : this.probeResult;
    }
    this.eventLog.push('page.evaluate(other)');
    return null;
  }
}

class FakeContext extends EventEmitter {
  constructor(options = {}) {
    super();
    this.eventLog = options.eventLog || [];
    this.closeCalls = 0;
    this.listenerCountAtClose = null;
  }

  async close() {
    this.closeCalls += 1;
    this.listenerCountAtClose = this.listenerCount('close');
    this.eventLog.push('context.close');
    this.emit('close');
  }
}

function baseTraceInput(gameId, arm, collectorOutcome, overrides = {}) {
  return {
    gameId,
    arm,
    steps: [{ index: 0, name: 's0', action: 'waitMs', ok: true }],
    pageErrors: [],
    consoleErrors: [],
    flowError: null,
    bridgeStats: null,
    installStatus: 'not-applicable',
    installError: null,
    bridgeArmOk: true,
    expectedSteps: 1,
    collectorOutcome,
    ...overrides,
  };
}

async function runZeroArm(gameId, arm) {
  const eventLog = [];
  const page = new FakePage({ eventLog });
  const context = new FakeContext({ eventLog });
  const attached = await attachArmPageErrorCollector(page, context);
  assert.equal(attached.error, null, `attach failed: ${JSON.stringify(attached.error)}`);
  const outcome = await finalizeArmPageErrorCollector(attached.collector);
  await context.close();
  return { trace: buildArmTrace(baseTraceInput(gameId, arm, outcome)), outcome, page, context, eventLog };
}

function sweepTracesExcept(overrides = new Map()) {
  // Synchronous zero-trace factory: outcomes built via extract from a
  // synthetic all-measured all-zero snapshot (no collector needed).
  const zeroOutcome = extractArmPageErrorChannels({
    schemaVersion: 'm2-pageerror-collector/1',
    measured: {
      pageErrors: true,
      http404s: true,
      unhandledRejections: true,
      whiteScreens: true,
      crashes: true,
    },
    traceChannels: {
      pageErrors: [],
      http404s: [],
      unhandledRejections: [],
      whiteScreens: [],
      crashes: [],
    },
    unmeasured: [],
    unmeasuredReasons: {},
  });
  const traces = [];
  for (const gameId of NINE) {
    for (const arm of SWEEP_ARMS) {
      const key = `${gameId}::${arm}`;
      const override = overrides.get(key) || null;
      traces.push(buildArmTrace(baseTraceInput(gameId, arm, override ? override.outcome : zeroOutcome, override ? override.overrides : {})));
    }
  }
  return traces;
}

// ---------------------------------------------------------------------------
// Exports / module import safety
// ---------------------------------------------------------------------------

test('M361 exports: frozen channel/specifier constants and helper functions', () => {
  assert.deepEqual([...M2_REMOTE_PAGEERROR_CHANNELS], [
    'pageErrors',
    'http404s',
    'unhandledRejections',
    'whiteScreens',
    'crashes',
  ]);
  assert.equal(Object.isFrozen(M2_REMOTE_PAGEERROR_CHANNELS), true);
  assert.deepEqual([...M2_REMOTE_PAGEERROR_COLLECTOR_SPECIFIERS], [
    './pageerror-collect.mjs',
    './tools/m2/pageerror-collect.mjs',
  ]);
  assert.equal(Object.isFrozen(M2_REMOTE_PAGEERROR_COLLECTOR_SPECIFIERS), true);
  for (const fn of [
    attachArmPageErrorCollector,
    finalizeArmPageErrorCollector,
    extractArmPageErrorChannels,
    buildArmTrace,
    buildArmCrashPlaceholder,
    buildUnavailableCollectorOutcome,
  ]) {
    assert.equal(typeof fn, 'function');
  }
  // Importing remote-worker.mjs succeeded without playwright being installed
  // (lazy require) and without executing main().
  const src = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'm2', 'remote-worker.mjs'), 'utf8');
  assert.ok(!src.includes("from './pageerror-collect.mjs'"), 'collector must be loaded dynamically, never statically imported');
  assert.ok(src.includes('M2_REMOTE_PAGEERROR_COLLECTOR_SPECIFIERS'), 'dynamic loader tries both repo and staged specifiers');
  assert.ok(
    src.includes('process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))'),
    'main() must be guarded so importing the worker cannot start a browser sweep',
  );
});

// ---------------------------------------------------------------------------
// Normal arm: five channels, legacy fields, collect/detach before close
// ---------------------------------------------------------------------------

test('M361 normal arm: collector attaches with context, five channels land in trace, legacy fields survive', async () => {
  const eventLog = [];
  const page = new FakePage({
    eventLog,
    rejections: [{ message: 'rejected-token', name: 'TypeError' }],
  });
  const context = new FakeContext({ eventLog });

  const attached = await attachArmPageErrorCollector(page, context);
  assert.equal(attached.error, null);
  assert.ok(attached.collector, 'collector must attach to a valid fake page/context');
  // Attach really passed the context (crash channel needs context.on('close')).
  assert.equal(context.listenerCount('close'), 1);
  assert.equal(page.listenerCount('pageerror'), 1);
  assert.equal(page.listenerCount('response'), 1);
  assert.equal(page.listenerCount('requestfailed'), 1);
  assert.equal(page.listenerCount('crash'), 1);

  page.emit('pageerror', new Error('boom'));
  page.emit('response', { status: () => 404, url: () => 'http://127.0.0.1/boxhead/app.js' });
  page.emit('response', { status: () => 404, url: () => 'http://127.0.0.1/boxhead/favicon.ico' });
  page.emit('response', { status: () => 200, url: () => 'http://127.0.0.1/boxhead/ok.js' });
  page.emit('requestfailed', {
    url: () => 'http://127.0.0.1/boxhead/lost.png',
    failure: () => ({ errorText: 'net::ERR_ABORTED' }),
  });

  const outcome = await finalizeArmPageErrorCollector(attached.collector);
  assert.equal(context.listenerCount('close'), 0, 'detach must remove the context close listener before close');
  assert.equal(page.listenerCount('pageerror'), 0);
  assert.equal(page.listenerCount('response'), 0);
  assert.equal(page.listenerCount('requestfailed'), 0);
  assert.equal(page.listenerCount('crash'), 0);

  const readoutAt = eventLog.indexOf('page.evaluate(readUnhandledRejections)');
  const probeAt = eventLog.indexOf('page.evaluate(whiteScreenProbe)');
  assert.ok(readoutAt >= 0 && probeAt > readoutAt, 'collect() refreshes rejections before the white-screen probe');

  await context.close();
  assert.equal(context.closeCalls, 1);
  assert.equal(context.listenerCountAtClose, 0, 'detach happened before context.close()');
  const closeAt = eventLog.indexOf('context.close');
  assert.ok(closeAt > probeAt, 'context.close must happen AFTER collect evaluations (order: collect -> detach -> close)');

  const trace = buildArmTrace(baseTraceInput('boxhead', 'native', outcome, {
    pageErrors: [{ message: 'legacy-boom' }],
    consoleErrors: [{ message: 'console-oops' }],
    bridgeStats: { installed: true, styleWrites: 3 },
    installStatus: 'not-applicable',
  }));

  // Legacy fields keep their semantics and values.
  assert.equal(trace.gameId, 'boxhead');
  assert.equal(trace.arm, 'native');
  assert.equal(trace.steps.length, 1);
  assert.equal(trace.completedArm, true);
  assert.equal(trace.expectedSteps, 1);
  assert.equal(trace.flowError, null);
  assert.deepEqual(trace.consoleErrors, [{ message: 'console-oops' }]);
  assert.deepEqual(trace.bridgeStats, { installed: true, styleWrites: 3 });
  assert.equal(trace.installStatus, 'not-applicable');
  assert.equal(trace.bridgeArmOk, true);

  // Collector's measured pageErrors overrides the legacy bounded list with
  // {message,name} records (still a pageerror event array).
  assert.deepEqual(trace.pageErrors, [{ message: 'boom', name: 'Error' }]);
  assert.deepEqual(trace.http404s, ['http://127.0.0.1/boxhead/app.js']);
  assert.deepEqual(trace.unhandledRejections, [{ message: 'rejected-token', name: 'TypeError' }]);
  assert.deepEqual(trace.whiteScreens, []);
  assert.deepEqual(trace.crashes, [], 'normal teardown close after detach must NOT be recorded as a crash');

  assert.equal(outcome.status, 'collected');
  assert.deepEqual(outcome.measuredChannels, [...M2_REMOTE_PAGEERROR_CHANNELS]);
  assert.deepEqual(outcome.unmeasuredChannels, []);
  assert.deepEqual(outcome.errors, []);
  assert.equal(trace.pageErrorCollector.status, 'collected');
  assert.equal(trace.pageErrorCollector.schemaVersion, 'm2-pageerror-collector/1');
  assert.deepEqual(trace.pageErrorCollector.measuredChannels, [...M2_REMOTE_PAGEERROR_CHANNELS]);
  assert.deepEqual(trace.pageErrorCollector.unmeasuredChannels, []);
  assert.deepEqual(trace.pageErrorCollector.unmeasuredReasons, {});
  assert.deepEqual(trace.pageErrorCollector.errors, []);
  assert.equal(trace.pageErrorCollector.pageErrorsSource, 'collector');
});

test('M361 ordering teeth: closing the context while still attached records a context-closed crash', async () => {
  const eventLog = [];
  const page = new FakePage({ eventLog });
  const context = new FakeContext({ eventLog });
  const attached = await attachArmPageErrorCollector(page, context);
  assert.equal(attached.error, null);

  // Deliberately wrong order (the pre-M361 teardown): close first.
  await context.close();
  assert.equal(context.listenerCountAtClose, 1, 'still attached at close → collector must see the close');
  const outcome = await finalizeArmPageErrorCollector(attached.collector);
  const closeAt = eventLog.indexOf('context.close');
  const readoutAt = eventLog.indexOf('page.evaluate(readUnhandledRejections)');
  assert.ok(closeAt >= 0 && readoutAt > closeAt, 'wrong order: close precedes collect readout');
  assert.deepEqual(outcome.traceChannels.crashes, [{ kind: 'context-closed' }]);
  const trace = buildArmTrace(baseTraceInput('boxhead', 'native', outcome));
  assert.deepEqual(trace.crashes, [{ kind: 'context-closed' }], 'close-while-attached must surface as a crash (fail-closed)');
});

// ---------------------------------------------------------------------------
// Favicon 404 exception + M349 end-to-end
// ---------------------------------------------------------------------------

test('M361 favicon 404 exception: favicon URLs are excluded, non-favicon 404s and /favicon-other.js count', async () => {
  // Arm 1: only favicon 404s → http404s stays [].
  const page1 = new FakePage();
  const context1 = new FakeContext();
  const attached1 = await attachArmPageErrorCollector(page1, context1);
  page1.emit('response', { status: () => 404, url: () => 'http://127.0.0.1/boxhead/favicon.ico' });
  page1.emit('response', { status: () => 404, url: () => 'http://127.0.0.1/boxhead/assets/favicon-32x32.png' });
  const outcome1 = await finalizeArmPageErrorCollector(attached1.collector);
  await context1.close();
  const trace1 = buildArmTrace(baseTraceInput('boxhead', 'native', outcome1));
  assert.deepEqual(trace1.http404s, []);

  // Arm 2: favicon plus /favicon-other.js (NOT a favicon per M349) → only the other URL counts.
  const page2 = new FakePage();
  const context2 = new FakeContext();
  const attached2 = await attachArmPageErrorCollector(page2, context2);
  page2.emit('response', { status: () => 404, url: () => 'http://127.0.0.1/boxhead/favicon.ico' });
  page2.emit('response', { status: () => 404, url: () => 'http://127.0.0.1/boxhead/favicon-other.js' });
  const outcome2 = await finalizeArmPageErrorCollector(attached2.collector);
  await context2.close();
  const trace2 = buildArmTrace(baseTraceInput('boxhead', 'native', outcome2));
  assert.deepEqual(trace2.http404s, ['http://127.0.0.1/boxhead/favicon-other.js']);
});

test('M361 M349 end-to-end: 27 collector-wired zero traces → allZero true; any channel non-zero → totals and allZero false', async () => {
  const clean = [];
  for (const gameId of NINE) {
    for (const arm of SWEEP_ARMS) {
      clean.push((await runZeroArm(gameId, arm)).trace);
    }
  }
  const cleanSection = buildM2PageErrorSection({ schemaVersion: 'm2-pageerror-sweep/1', traces: clean });
  assert.equal(cleanSection.ok, true, JSON.stringify(cleanSection.errors));
  assert.equal(cleanSection.section.allZero, true);
  assert.deepEqual(cleanSection.section.missingGames, []);
  assert.equal(cleanSection.section.pageErrorsTotal, 0);
  assert.equal(cleanSection.section.nonFavicon404Total, 0);
  assert.equal(cleanSection.section.unhandledRejectionsTotal, 0);
  assert.equal(cleanSection.section.whiteScreenCount, 0);
  assert.equal(cleanSection.section.crashCount, 0);
  assert.equal(cleanSection.section.perGame.length, NINE.length);
  for (const entry of cleanSection.section.perGame) {
    assert.equal(entry.measured, true, `${entry.gameId} must be measured once all five channels are recorded`);
  }

  // One arm carries all five non-zero channels.
  const eventLog = [];
  const page = new FakePage({ eventLog, probeResult: whiteProbe(), rejections: [{ message: 'token-boom', name: 'TypeError' }] });
  const context = new FakeContext({ eventLog });
  const attached = await attachArmPageErrorCollector(page, context);
  assert.equal(attached.error, null);
  page.emit('pageerror', new Error('page-boom'));
  page.emit('response', { status: () => 404, url: () => 'http://127.0.0.1/clash-royale/missing.png' });
  page.emit('crash');
  const outcome = await finalizeArmPageErrorCollector(attached.collector);
  await context.close();
  const dirtyTrace = buildArmTrace(baseTraceInput('clash-royale', 'native', outcome));
  assert.deepEqual(dirtyTrace.pageErrors, [{ message: 'page-boom', name: 'Error' }]);
  assert.deepEqual(dirtyTrace.http404s, ['http://127.0.0.1/clash-royale/missing.png']);
  assert.deepEqual(dirtyTrace.unhandledRejections, [{ message: 'token-boom', name: 'TypeError' }]);
  assert.equal(dirtyTrace.whiteScreens.length, 1);
  assert.equal(dirtyTrace.whiteScreens[0].kind, 'white-screen');
  assert.equal(dirtyTrace.whiteScreens[0].bodyTextLength, 0);
  assert.deepEqual(dirtyTrace.crashes, [{ kind: 'page-crash' }]);

  const dirty = sweepTracesExcept(new Map([['clash-royale::native', { outcome }]]));
  const dirtySection = buildM2PageErrorSection(dirty);
  assert.equal(dirtySection.ok, true, JSON.stringify(dirtySection.errors));
  assert.equal(dirtySection.section.allZero, false);
  assert.deepEqual(dirtySection.section.missingGames, []);
  assert.equal(dirtySection.section.pageErrorsTotal, 1);
  assert.equal(dirtySection.section.nonFavicon404Total, 1);
  assert.equal(dirtySection.section.unhandledRejectionsTotal, 1);
  assert.equal(dirtySection.section.whiteScreenCount, 1);
  assert.equal(dirtySection.section.crashCount, 1);
  const clash = dirtySection.section.perGame.find((entry) => entry.gameId === 'clash-royale');
  assert.deepEqual(
    { pageErrors: clash.pageErrors, nonFavicon404: clash.nonFavicon404, unhandledRejections: clash.unhandledRejections, whiteScreens: clash.whiteScreens, crashes: clash.crashes },
    { pageErrors: 1, nonFavicon404: 1, unhandledRejections: 1, whiteScreens: 1, crashes: 1 },
  );
});

// ---------------------------------------------------------------------------
// Fail-closed: collector unavailable / attach throws / collect throws
// ---------------------------------------------------------------------------

test('M361 fail-closed: missing collector module leaves four channels absent (no fake 0), legacy pageErrors kept', async () => {
  const page = new FakePage();
  const context = new FakeContext();
  const attached = await attachArmPageErrorCollector(page, context, {
    loadCollector: async () => { throw new Error('Cannot find module pageerror-collect.mjs (not staged)'); },
  });
  assert.equal(attached.collector, null);
  assert.equal(attached.error.stage, 'load');
  assert.equal(attached.error.code, 'collector-unavailable');
  assert.ok(attached.error.message.includes('not staged'));

  const outcome = buildUnavailableCollectorOutcome('attach-failed', attached.error, 'legacy');
  const trace = buildArmTrace(baseTraceInput('boxhead', 'native', outcome, {
    pageErrors: [{ message: 'legacy-error' }],
    consoleErrors: [{ message: 'legacy-console' }],
  }));
  // Existing field semantics preserved as fallback.
  assert.deepEqual(trace.pageErrors, [{ message: 'legacy-error' }]);
  assert.deepEqual(trace.consoleErrors, [{ message: 'legacy-console' }]);
  assert.equal(trace.completedArm, true);
  assert.equal(trace.expectedSteps, 1);
  // Unmeasured channels are ABSENT — never fabricated as 0 / [].
  for (const name of ['http404s', 'unhandledRejections', 'whiteScreens', 'crashes']) {
    assert.equal(Object.prototype.hasOwnProperty.call(trace, name), false, `${name} must be absent when unmeasured`);
  }
  assert.equal(trace.pageErrorCollector.status, 'attach-failed');
  assert.deepEqual(trace.pageErrorCollector.measuredChannels, []);
  assert.deepEqual(trace.pageErrorCollector.unmeasuredChannels, [...M2_REMOTE_PAGEERROR_CHANNELS]);
  assert.deepEqual(trace.pageErrorCollector.unmeasuredReasons, {
    pageErrors: 'attach-failed',
    http404s: 'attach-failed',
    unhandledRejections: 'attach-failed',
    whiteScreens: 'attach-failed',
    crashes: 'attach-failed',
  });
  assert.deepEqual(trace.pageErrorCollector.errors.map((item) => [item.stage, item.code]), [['load', 'collector-unavailable']]);
  assert.equal(trace.pageErrorCollector.pageErrorsSource, 'legacy');
  assert.ok(!JSON.stringify(trace).includes('"http404s":0'), 'no fabricated zero channel');

  // M349 must treat every game as unknown, never a green zero.
  const traces = sweepTracesExcept(new Map());
  const noCollectorTraces = traces.map((item) => buildArmTrace(baseTraceInput(item.gameId, item.arm, outcome, {
    pageErrors: [{ message: 'legacy-error' }],
  })));
  const section = buildM2PageErrorSection(noCollectorTraces);
  assert.equal(section.ok, true, JSON.stringify(section.errors));
  assert.equal(section.section.allZero, false);
  assert.deepEqual(section.section.missingGames, NINE);
  for (const entry of section.section.perGame) {
    assert.equal(entry.measured, false, `${entry.gameId} must be measured=false without the four channels`);
  }
  const boxReasons = section.section.missingReasons['boxhead'];
  assert.ok(boxReasons.includes('native:unmeasured:nonFavicon404'));
  assert.ok(boxReasons.includes('native:unmeasured:unhandledRejections'));
  assert.ok(boxReasons.includes('native:unmeasured:whiteScreens'));
  assert.ok(boxReasons.includes('native:unmeasured:crashes'));
});

test('M361 fail-closed: attach throws / returns malformed collector / propagates structured error code', async () => {
  const page = new FakePage();
  const context = new FakeContext();

  const throwing = await attachArmPageErrorCollector(page, context, {
    attach: async () => { throw new Error('attach kaboom'); },
  });
  assert.equal(throwing.collector, null);
  assert.equal(throwing.error.stage, 'attach');
  assert.equal(throwing.error.code, 'attach-failed');
  assert.ok(throwing.error.message.includes('attach kaboom'));

  const structured = await attachArmPageErrorCollector(page, context, {
    attach: async () => {
      const err = new Error('bad page shape');
      err.code = 'invalid-page';
      throw err;
    },
  });
  assert.equal(structured.collector, null);
  assert.equal(structured.error.stage, 'attach');
  assert.equal(structured.error.code, 'invalid-page');

  const malformed = await attachArmPageErrorCollector(page, context, {
    attach: async () => ({ snapshot: () => ({}) }),
  });
  assert.equal(malformed.collector, null);
  assert.equal(malformed.error.stage, 'attach');
  assert.equal(malformed.error.code, 'attach-failed');
  assert.ok(malformed.error.message.includes('collect/detach/snapshot'));

  let detachedMalformed = 0;
  const partial = await attachArmPageErrorCollector(page, context, {
    attach: async () => ({
      detach() { detachedMalformed += 1; },
    }),
  });
  assert.equal(partial.collector, null);
  assert.equal(partial.error.code, 'attach-failed');
  assert.equal(detachedMalformed, 1, 'malformed collector with a detach method is cleaned up best-effort');
});

test('M361 fail-closed: collect() throwing still detaches and omits every collector channel', async () => {
  let detachCalls = 0;
  const collector = {
    snapshot: () => ({ traceChannels: {} }),
    collect: async () => { throw new Error('collect boom'); },
    detach: () => {
      detachCalls += 1;
      return { detached: true, removedListeners: 5, cleanupErrors: [] };
    },
  };
  const outcome = await finalizeArmPageErrorCollector(collector);
  assert.equal(detachCalls, 1, 'detach must run even when collect throws');
  assert.equal(outcome.status, 'collect-failed');
  assert.deepEqual(outcome.traceChannels, {});
  assert.deepEqual(outcome.measuredChannels, []);
  assert.deepEqual(outcome.unmeasuredChannels, [...M2_REMOTE_PAGEERROR_CHANNELS]);
  for (const name of M2_REMOTE_PAGEERROR_CHANNELS) {
    assert.equal(outcome.unmeasuredReasons[name], 'collect-failed');
  }
  assert.equal(outcome.errors[0].stage, 'collect');
  assert.equal(outcome.errors[0].code, 'collect-failed');
  assert.ok(outcome.errors[0].message.includes('collect boom'));

  const trace = buildArmTrace(baseTraceInput('boxhead', 'native', outcome, {
    pageErrors: [{ message: 'legacy-still-here' }],
  }));
  assert.deepEqual(trace.pageErrors, [{ message: 'legacy-still-here' }], 'legacy pageErrors survives collector failure');
  for (const name of ['http404s', 'unhandledRejections', 'whiteScreens', 'crashes']) {
    assert.equal(Object.prototype.hasOwnProperty.call(trace, name), false);
  }
  assert.equal(trace.pageErrorCollector.status, 'collect-failed');
});

test('M361 fail-closed: malformed snapshots and inconsistent measured flags omit channels, never fake zeros', async () => {
  // Non-object snapshot → snapshot-invalid, all channels unmeasured.
  const nonObject = extractArmPageErrorChannels(null);
  assert.equal(nonObject.status, 'snapshot-invalid');
  assert.deepEqual(nonObject.traceChannels, {});
  assert.deepEqual(nonObject.unmeasuredChannels, [...M2_REMOTE_PAGEERROR_CHANNELS]);
  assert.equal(nonObject.errors[0].code, 'invalid-snapshot');
  for (const name of M2_REMOTE_PAGEERROR_CHANNELS) {
    assert.equal(nonObject.unmeasuredReasons[name], 'invalid-snapshot');
  }

  // Missing measured field (foreign/malformed snapshot) → snapshot-invalid,
  // all channels unmeasured; present traceChannels are never accepted as
  // measured just because they exist (no fabricated zeros for M349).
  const missingMeasured = extractArmPageErrorChannels({
    traceChannels: { http404s: [], pageErrors: [] },
  });
  assert.equal(missingMeasured.status, 'snapshot-invalid');
  assert.deepEqual(missingMeasured.traceChannels, {});
  assert.deepEqual(missingMeasured.measuredChannels, []);
  assert.deepEqual(missingMeasured.unmeasuredChannels, [...M2_REMOTE_PAGEERROR_CHANNELS]);
  assert.deepEqual(missingMeasured.unmeasuredReasons, {
    pageErrors: 'invalid-snapshot',
    http404s: 'invalid-snapshot',
    unhandledRejections: 'invalid-snapshot',
    whiteScreens: 'invalid-snapshot',
    crashes: 'invalid-snapshot',
  });
  assert.ok(missingMeasured.errors.some((item) => item.code === 'invalid-snapshot'));
  assert.equal(missingMeasured.pageErrorsSource, 'legacy');
  const missingMeasuredTrace = buildArmTrace(baseTraceInput('boxhead', 'native', missingMeasured, {
    pageErrors: [{ message: 'legacy-error' }],
  }));
  // pageErrors is the legacy field (always present); the four collector
  // channels must be absent — never the fabricated [] the old loose parse
  // spread in from traceChannels.
  assert.equal(Object.prototype.hasOwnProperty.call(missingMeasuredTrace, 'pageErrors'), true);
  for (const name of ['http404s', 'unhandledRejections', 'whiteScreens', 'crashes']) {
    assert.equal(Object.prototype.hasOwnProperty.call(missingMeasuredTrace, name), false, `${name} must be absent when measured is missing`);
  }
  assert.deepEqual(missingMeasuredTrace.pageErrors, [{ message: 'legacy-error' }]);
  assert.equal(missingMeasuredTrace.pageErrorCollector.status, 'snapshot-invalid');
  assert.deepEqual(missingMeasuredTrace.pageErrorCollector.measuredChannels, []);
  assert.equal(missingMeasuredTrace.pageErrorCollector.pageErrorsSource, 'legacy');

  // Malformed measured map → invalid-snapshot, nothing trusted.
  const badMeasured = extractArmPageErrorChannels({
    traceChannels: { crashes: [{ kind: 'page-crash' }] },
    measured: 'yes',
  });
  assert.equal(badMeasured.status, 'snapshot-invalid');
  assert.deepEqual(badMeasured.traceChannels, {});
  assert.deepEqual(badMeasured.unmeasuredChannels, [...M2_REMOTE_PAGEERROR_CHANNELS]);
  assert.equal(badMeasured.unmeasuredReasons.crashes, 'invalid-snapshot');

  // Invalid channel shape → only that channel dropped, reason records it.
  const badShape = extractArmPageErrorChannels({
    traceChannels: { http404s: 'not-an-array', crashes: [{ kind: 'page-crash' }] },
    measured: { http404s: true, crashes: true },
  });
  assert.deepEqual(badShape.measuredChannels, ['crashes']);
  assert.deepEqual(badShape.traceChannels.crashes, [{ kind: 'page-crash' }]);
  assert.equal(Object.prototype.hasOwnProperty.call(badShape.traceChannels, 'http404s'), false);
  assert.ok(badShape.unmeasuredChannels.includes('http404s'));
  assert.equal(badShape.unmeasuredReasons.http404s, 'invalid-channel');
  assert.ok(badShape.errors.some((item) => item.code === 'invalid-channel'));

  // Malformed channel items (empty string / empty object) are rejected fail-closed.
  const badItems = extractArmPageErrorChannels({
    traceChannels: { pageErrors: [{}], unhandledRejections: [''], whiteScreens: ['ok-event'] },
    measured: { pageErrors: true, unhandledRejections: true, whiteScreens: true },
  });
  assert.deepEqual(badItems.measuredChannels, ['whiteScreens']);
  assert.deepEqual(badItems.traceChannels, { whiteScreens: ['ok-event'] });
  assert.equal(badItems.unmeasuredReasons.pageErrors, 'invalid-channel');
  assert.equal(badItems.unmeasuredReasons.unhandledRejections, 'invalid-channel');

  // traceChannels entry but measured declared false → fail-closed omission + error.
  let collectCalls = 0;
  let detachCalls = 0;
  const inconsistent = {
    collect: async () => {
      collectCalls += 1;
      return {
        schemaVersion: 'm2-pageerror-collector/1',
        traceChannels: { crashes: [{ kind: 'page-crash' }] },
        measured: { crashes: false },
        unmeasuredReasons: { crashes: 'no-context' },
      };
    },
    detach: () => {
      detachCalls += 1;
      return { cleanupErrors: [] };
    },
    snapshot: () => ({}),
  };
  const outcome = await finalizeArmPageErrorCollector(inconsistent);
  assert.equal(collectCalls, 1);
  assert.equal(detachCalls, 1);
  assert.equal(outcome.status, 'snapshot-invalid');
  assert.deepEqual(outcome.traceChannels, {});
  assert.equal(outcome.unmeasuredReasons.crashes, 'no-context');
  assert.ok(outcome.errors.some((item) => item.code === 'channel-marked-unmeasured'));

  // collect() resolving null → collect-failed, detach still runs.
  let detachNull = 0;
  const nullCollector = {
    collect: async () => null,
    detach: () => { detachNull += 1; return { cleanupErrors: [] }; },
    snapshot: () => ({}),
  };
  const nullOutcome = await finalizeArmPageErrorCollector(nullCollector);
  assert.equal(detachNull, 1);
  assert.equal(nullOutcome.status, 'collect-failed');
  assert.ok(nullOutcome.errors.some((item) => item.message.includes('未返回 snapshot')));

  // detach throwing after a good collect: channel data kept, detach failure recorded.
  const detachThrow = {
    collect: async () => ({
      schemaVersion: 'm2-pageerror-collector/1',
      traceChannels: { crashes: [{ kind: 'page-crash' }] },
      measured: { crashes: true },
    }),
    detach: () => { throw new Error('detach boom'); },
    snapshot: () => ({}),
  };
  const detachOutcome = await finalizeArmPageErrorCollector(detachThrow);
  assert.equal(detachOutcome.status, 'collected');
  assert.deepEqual(detachOutcome.traceChannels.crashes, [{ kind: 'page-crash' }]);
  assert.ok(detachOutcome.errors.some((item) => item.stage === 'detach' && item.message.includes('detach boom')));
});

test('M361 fail-closed: real collector tainted readout/probe channels are omitted while measured channels survive', async () => {
  const eventLog = [];
  const page = new FakePage({
    eventLog,
    probeError: new Error('probe exploded'),
    readoutError: new Error('readout exploded'),
  });
  const context = new FakeContext({ eventLog });
  const attached = await attachArmPageErrorCollector(page, context);
  assert.equal(attached.error, null);
  const outcome = await finalizeArmPageErrorCollector(attached.collector);
  await context.close();

  assert.equal(outcome.status, 'collected');
  assert.deepEqual(outcome.measuredChannels, ['pageErrors', 'http404s', 'crashes']);
  assert.deepEqual(outcome.unmeasuredChannels, ['unhandledRejections', 'whiteScreens']);
  assert.equal(outcome.unmeasuredReasons.unhandledRejections, 'readout-failed');
  assert.equal(outcome.unmeasuredReasons.whiteScreens, 'probe-failed');

  const trace = buildArmTrace(baseTraceInput('boxhead', 'native', outcome));
  assert.deepEqual(trace.pageErrors, []);
  assert.deepEqual(trace.http404s, []);
  assert.deepEqual(trace.crashes, []);
  assert.equal(Object.prototype.hasOwnProperty.call(trace, 'unhandledRejections'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(trace, 'whiteScreens'), false);
  assert.equal(trace.pageErrorCollector.status, 'collected');
  assert.deepEqual(trace.pageErrorCollector.unmeasuredChannels, ['unhandledRejections', 'whiteScreens']);

  // M349 sees the absent channels and marks the arm/game unmeasured (unknown).
  const traces = sweepTracesExcept(new Map([['boxhead::native', { outcome }]]));
  const section = buildM2PageErrorSection(traces);
  assert.equal(section.ok, true, JSON.stringify(section.errors));
  assert.equal(section.section.allZero, false);
  assert.ok(section.section.missingGames.includes('boxhead'));
  assert.ok(section.section.missingReasons.boxhead.includes('native:unmeasured:unhandledRejections'));
  assert.ok(section.section.missingReasons.boxhead.includes('native:unmeasured:whiteScreens'));
});

// ---------------------------------------------------------------------------
// Crash placeholder: no fabricated zeros
// ---------------------------------------------------------------------------

test('M361 crash placeholder: keeps legacy placeholder fields, adds no channel zeros, M349 reads missing', () => {
  const game = { id: 'boxhead', steps: new Array(20).fill(null).map((_, i) => ({ name: `step-${i}` })) };
  const placeholder = buildArmCrashPlaceholder(game, 'bridge-guard', new Error('context crashed mid-arm'));

  assert.equal(placeholder.gameId, 'boxhead');
  assert.equal(placeholder.arm, 'bridge-guard');
  assert.deepEqual(placeholder.steps, []);
  assert.deepEqual(placeholder.pageErrors, []);
  assert.deepEqual(placeholder.consoleErrors, []);
  assert.equal(placeholder.flowError, 'context crashed mid-arm');
  assert.equal(placeholder.bridgeStats, null);
  assert.equal(placeholder.installStatus, 'missing-stats');
  assert.equal(placeholder.installError, null);
  assert.equal(placeholder.bridgeArmOk, false);
  assert.equal(placeholder.completedArm, false);
  assert.equal(placeholder.expectedSteps, 20);

  for (const name of ['http404s', 'unhandledRejections', 'whiteScreens', 'crashes']) {
    assert.equal(Object.prototype.hasOwnProperty.call(placeholder, name), false, `${name} must be absent from placeholder`);
  }
  assert.equal(placeholder.pageErrorCollector.status, 'arm-crashed');
  assert.deepEqual(placeholder.pageErrorCollector.measuredChannels, []);
  assert.deepEqual(placeholder.pageErrorCollector.unmeasuredChannels, [...M2_REMOTE_PAGEERROR_CHANNELS]);
  for (const name of M2_REMOTE_PAGEERROR_CHANNELS) {
    assert.equal(placeholder.pageErrorCollector.unmeasuredReasons[name], 'arm-crashed');
  }
  assert.equal(placeholder.pageErrorCollector.pageErrorsSource, null);
  assert.deepEqual(placeholder.pageErrorCollector.errors.map((item) => [item.stage, item.code]), [['arm', 'arm-crashed']]);
  assert.ok(!/"http404s":\s*0/.test(JSON.stringify(placeholder)), 'no fabricated 0 channel in placeholder');

  assert.equal(buildArmCrashPlaceholder(game, 'native', new Error('x')).bridgeArmOk, true);

  // M349 consumes the placeholder as missing/unknown, never as a green zero.
  const traces = sweepTracesExcept();
  const replaced = traces.map((trace) => (trace.gameId === 'boxhead' && trace.arm === 'bridge-guard' ? placeholder : trace));
  const section = buildM2PageErrorSection(replaced);
  assert.equal(section.ok, true, JSON.stringify(section.errors));
  assert.equal(section.section.allZero, false);
  assert.ok(section.section.missingGames.includes('boxhead'));
  const reasons = section.section.missingReasons.boxhead;
  assert.ok(reasons.includes('bridge-guard:no-steps'));
  assert.ok(reasons.includes('bridge-guard:arm-not-completed'));
  assert.ok(reasons.includes('bridge-guard:expected-steps-mismatch'));
  assert.ok(reasons.includes('bridge-guard:unmeasured:nonFavicon404'));
  assert.ok(reasons.includes('bridge-guard:unmeasured:unhandledRejections'));
  assert.ok(reasons.includes('bridge-guard:unmeasured:whiteScreens'));
  assert.ok(reasons.includes('bridge-guard:unmeasured:crashes'));
});

// ---------------------------------------------------------------------------
// buildArmTrace legacy semantics, copies, edge cases
// ---------------------------------------------------------------------------

test('M361 buildArmTrace: legacy fields, completedArm rules, legacy pageErrors fallback, fresh copies', () => {
  const outcome = extractArmPageErrorChannels({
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
  const stepsInput = [
    { index: 0, name: 'a', action: 'waitMs', ok: true },
    { index: 1, name: 'b', action: 'waitMs', ok: true },
  ];
  const legacyPageErrors = [{ message: 'legacy' }];
  const legacyConsoleErrors = [{ message: 'c' }];
  const trace = buildArmTrace({
    gameId: 'boxhead',
    arm: 'native',
    steps: stepsInput,
    pageErrors: legacyPageErrors,
    consoleErrors: legacyConsoleErrors,
    flowError: null,
    bridgeStats: null,
    installStatus: 'not-applicable',
    installError: null,
    bridgeArmOk: true,
    expectedSteps: 2,
    collectorOutcome: outcome,
  });
  assert.equal(trace.completedArm, true);
  assert.equal(trace.expectedSteps, 2);
  // Fresh copies: mutating inputs/outputs never leaks across the boundary.
  stepsInput.push({ index: 2, name: 'mutated', action: 'waitMs', ok: true });
  legacyPageErrors.push({ message: 'mutated' });
  legacyConsoleErrors.push({ message: 'mutated' });
  assert.equal(trace.steps.length, 2);
  assert.deepEqual(trace.consoleErrors, [{ message: 'c' }]);
  trace.http404s.push('http://127.0.0.1/g/mutated.js');
  assert.deepEqual(outcome.traceChannels.http404s, ['http://127.0.0.1/g/missing.js']);
  const traceAgain = buildArmTrace(baseTraceInput('boxhead', 'native', outcome));
  assert.notEqual(traceAgain.pageErrors, trace.pageErrors);
  assert.notEqual(traceAgain.http404s, trace.http404s);
  trace.pageErrorCollector.unmeasuredChannels.push('tampered');
  assert.deepEqual(outcome.unmeasuredChannels, []);
  assert.deepEqual(traceAgain.pageErrorCollector.unmeasuredChannels, []);

  // completedArm rules mirror the legacy inline expression.
  const flow = buildArmTrace(baseTraceInput('boxhead', 'native', outcome, {
    steps: [{ index: 0, name: 'a', action: 'waitMs', ok: true }],
    flowError: 'goto failed',
    expectedSteps: 1,
  }));
  assert.equal(flow.completedArm, false);
  const short = buildArmTrace(baseTraceInput('boxhead', 'native', outcome, {
    steps: [],
    flowError: null,
    expectedSteps: 1,
  }));
  assert.equal(short.completedArm, false);

  // Legacy pageErrors fallback when the collector did not measure pageErrors.
  const noPageErrors = extractArmPageErrorChannels({
    traceChannels: { http404s: [] },
    measured: { pageErrors: false, http404s: true },
    unmeasuredReasons: { pageErrors: 'tainted' },
  });
  assert.equal(noPageErrors.pageErrorsSource, 'legacy');
  const fallback = buildArmTrace(baseTraceInput('boxhead', 'native', noPageErrors, {
    pageErrors: [{ message: 'legacy-kept' }],
  }));
  assert.deepEqual(fallback.pageErrors, [{ message: 'legacy-kept' }]);
  assert.deepEqual(fallback.http404s, []);
  assert.equal(fallback.pageErrorCollector.pageErrorsSource, 'legacy');
  assert.equal(fallback.pageErrorCollector.unmeasuredReasons.pageErrors, 'tainted');
});

// ---------------------------------------------------------------------------
// Staging plan / remote layout (run-m2-dual.mjs)
// ---------------------------------------------------------------------------

const EXPECTED_STAGING = Object.freeze([
  'tools/m2/pageerror-collect.mjs',
  'tools/m2/pageerror-formal.mjs',
  'tools/m2/formal-gate-schema.mjs',
  'tools/m2/trajectories.mjs',
  'tools/m1/formal-gate-schema.mjs',
  'tools/m1/boot-prewarm-disclosure.mjs',
  'tools/mountir/boot-prewarm-manifest.mjs',
  'src/perf-gate/evaluator.mjs',
  'src/perf-gate/window-validator.mjs',
]);

function relativeImportsOfSource(src) {
  const specs = [];
  for (const m of src.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)) specs.push(m[1]);
  for (const m of src.matchAll(/import\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) specs.push(m[1]);
  return specs;
}

test('M361 staging plan matches the exact transitive import closure of pageerror-collect.mjs', () => {
  assert.equal(Object.isFrozen(M2_PAGEERROR_COLLECTOR_STAGING_FILES), true);
  assert.deepEqual([...M2_PAGEERROR_COLLECTOR_STAGING_FILES], [...EXPECTED_STAGING]);

  // Walk the real import graph from the collector entry.
  const reachable = new Set();
  const queue = ['tools/m2/pageerror-collect.mjs'];
  while (queue.length > 0) {
    const rel = queue.shift();
    if (reachable.has(rel)) continue;
    reachable.add(rel);
    const abs = path.join(AUDIT_ROOT, rel);
    assert.ok(fs.existsSync(abs), `${rel} must exist in the repo`);
    const src = fs.readFileSync(abs, 'utf8').replace(/\r\n?/g, '\n');
    for (const spec of relativeImportsOfSource(src)) {
      assert.ok(spec.startsWith('.'), `${rel} must not import non-relative specifier ${spec}`);
      const targetAbs = path.resolve(path.dirname(abs), spec);
      const targetRel = path.relative(AUDIT_ROOT, targetAbs).split(path.sep).join('/');
      assert.ok(fs.existsSync(targetAbs), `${rel} imports missing ${spec} (${targetRel})`);
      queue.push(targetRel);
    }
  }
  assert.deepEqual([...reachable].sort(), [...EXPECTED_STAGING].sort(), 'staging list must equal the full transitive import closure (no missing, no extra)');
  for (const rel of EXPECTED_STAGING) assert.ok(fs.existsSync(path.join(AUDIT_ROOT, rel)), `${rel} must be staged from the repo`);
});

test('M361 staging: copied tree resolves in a flat remote worker layout (fallback specifier ./tools/m2/pageerror-collect.mjs)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm361-stage-'));
  try {
    const copied = copyPageErrorCollectorStagingFiles(tmp);
    assert.deepEqual(copied, [...EXPECTED_STAGING]);
    for (const rel of EXPECTED_STAGING) {
      const staged = path.join(tmp, rel);
      assert.equal(fs.existsSync(staged), true, `${rel} must be copied preserving its relative path`);
      assert.deepEqual(fs.readFileSync(staged), fs.readFileSync(path.join(AUDIT_ROOT, rel)), `${rel} bytes must match the repo source`);
    }
    // Simulate the remote temp dir: worker + flat bridge/settle at root,
    // collector dependency tree under tools/ and src/.
    for (const flat of ['remote-worker.mjs', 'bridge-verdict.mjs', 'settle-wait.mjs']) {
      fs.copyFileSync(path.join(AUDIT_ROOT, 'tools', 'm2', flat), path.join(tmp, flat));
    }
    const stagedCollector = await import(pathToFileURL(path.join(tmp, 'tools', 'm2', 'pageerror-collect.mjs')).href);
    assert.equal(typeof stagedCollector.attachPageErrorCollector, 'function', 'staged collector must import with its transitive deps');
    const stagedWorker = await import(pathToFileURL(path.join(tmp, 'remote-worker.mjs')).href);
    assert.equal(typeof stagedWorker.attachArmPageErrorCollector, 'function');
    assert.equal(fs.existsSync(path.join(tmp, 'pageerror-collect.mjs')), false, 'flat root collector must NOT exist (forces fallback specifier)');
    const page = new FakePage();
    const context = new FakeContext();
    const attached = await stagedWorker.attachArmPageErrorCollector(page, context);
    assert.equal(attached.error, null, `flat staged worker must load ./tools/m2/pageerror-collect.mjs: ${JSON.stringify(attached.error)}`);
    const outcome = await stagedWorker.finalizeArmPageErrorCollector(attached.collector);
    assert.equal(context.listenerCount('close'), 0);
    assert.deepEqual(outcome.measuredChannels, [...M2_REMOTE_PAGEERROR_CHANNELS]);
    assert.deepEqual(outcome.traceChannels.crashes, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M361 staging: run-m2-dual tars the collector tree, scps it, and untars preserving tools/ and src/ layout', () => {
  const src = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'm2', 'run-m2-dual.mjs'), 'utf8');
  assert.ok(src.includes('copyPageErrorCollectorStagingFiles(tmpRoot)'), 'orchestrator must copy the collector dependency tree into staging');
  assert.ok(src.includes('M2_PAGEERROR_COLLECTOR_STAGING_FILES.map((rel) => shellQuote(rel))'), 'tar arguments must come from the staging plan');
  assert.ok(src.includes('collector-stage.tgz'), 'collector tree must be shipped as a tarball');
  assert.ok(src.includes("tar -xzf '${remoteTmpDir}/collector-stage.tgz' -C '${remoteTmpDir}'"), 'remote untar must land under the remote temp dir root');
  // Existing flat worker imports stay staged alongside (coexist).
  assert.ok(src.includes("path.join(HERE, 'bridge-verdict.mjs')"));
  assert.ok(src.includes("path.join(HERE, 'settle-wait.mjs')"));
  assert.ok(src.includes("path.join(HERE, 'remote-worker.mjs')"));
  assert.ok(src.includes("'bridge-verdict.mjs'") && src.includes("'settle-wait.mjs'"));
  // M301 existing staging assertions keep matching.
  assert.ok(src.includes("path.join(HERE, 'settle-wait.mjs')"));
});

// ---------------------------------------------------------------------------
// Source wiring order in remote-worker.mjs
// ---------------------------------------------------------------------------

test('M361 worker source: attach after newPage, finalize before context.close, placeholder in fault isolation', () => {
  const src = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'm2', 'remote-worker.mjs'), 'utf8');
  const newPageAt = src.indexOf('page = await context.newPage();');
  const attachAt = src.indexOf('const attachedCollector = await attachArmPageErrorCollector(page, context);');
  const bundleInitAt = src.indexOf('await page.addInitScript(payload.bundleScript);');
  const finalizeAt = src.indexOf('collectorOutcome = await finalizeArmPageErrorCollector(collector);');
  const closeAt = src.indexOf('await context.close().catch(() => {});');
  const buildTraceAt = src.indexOf('return buildArmTrace({');
  assert.ok(newPageAt > 0, 'worker opens the arm page');
  assert.ok(attachAt > newPageAt, 'collector attaches right after newPage');
  assert.ok(bundleInitAt > attachAt, 'collector attaches before any arm init script');
  assert.ok(finalizeAt > 0, 'worker finalizes the collector in finally');
  assert.ok(closeAt > finalizeAt, 'collect/detach must happen BEFORE context.close()');
  assert.ok(buildTraceAt > closeAt, 'trace is assembled after close from the collector outcome');
  assert.ok(src.includes('trace = buildArmCrashPlaceholder(game, arm, err);'), 'fault-isolation placeholder uses the no-fake-zero builder');
  assert.ok(src.includes('buildUnavailableCollectorOutcome(\'attach-failed\''), 'attach failure is recorded fail-closed');
});
