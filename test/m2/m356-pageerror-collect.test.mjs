// M356: pure-Node toothy tests for the M2 Playwright page-error four-channel
// collector. No browser is launched, no Chrome is started, nothing is written
// under audit/reports/ or audit/out/. Fake EventEmitter page/context objects
// and injected evaluate stubs exercise every channel and fail-closed corner.

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import {
  M2_PAGEERROR_COLLECTOR_SCHEMA_VERSION,
  M2_PAGEERROR_COLLECTOR_CHANNELS,
  M2_PAGEERROR_COLLECTOR_WHITE_SCREEN_DEFAULTS,
  M2_PAGEERROR_COLLECTOR_DEFAULT_MAX_EVENTS,
  M2_PAGEERROR_COLLECTOR_UNHANDLED_REJECTIONS_KEY,
  attachPageErrorCollector,
  classifyWhiteScreen,
  whiteScreenProbeInPage,
  installUnhandledRejectionHookInPage,
  readUnhandledRejectionsInPage,
} from '../../tools/m2/pageerror-collect.mjs';
import {
  M2_PAGEERROR_FORMAL_GAMES,
  isFavicon404Url,
  buildM2PageErrorSection,
} from '../../tools/m2/pageerror-formal.mjs';

const NINE = [...M2_PAGEERROR_FORMAL_GAMES];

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

class FakePlaywrightPage extends EventEmitter {
  constructor() {
    super();
    this.evaluateCalls = [];
    this.addInitScriptCalls = [];
    this.rejections = [];
    this.probeResult = notWhiteProbe();
    this.probeError = null;
    this.installError = null;
    this.installResult = { installed: true, already: false };
    this.addInitScriptError = null;
    this.readoutError = null;
    this.readoutOverride = undefined;
  }

  async addInitScript(fn) {
    this.addInitScriptCalls.push(fn);
    if (this.addInitScriptError) throw this.addInitScriptError;
  }

  async evaluate(fn) {
    this.evaluateCalls.push(fn);
    if (fn === installUnhandledRejectionHookInPage) {
      if (this.installError) throw this.installError;
      return this.installResult;
    }
    if (fn === readUnhandledRejectionsInPage) {
      if (this.readoutError) throw this.readoutError;
      if (this.readoutOverride !== undefined) return this.readoutOverride;
      return { installed: true, events: this.rejections.map((item) => ({ ...item })) };
    }
    if (fn === whiteScreenProbeInPage) {
      if (this.probeError) throw this.probeError;
      if (typeof this.probeResult === 'function') return this.probeResult();
      return this.probeResult;
    }
    throw new Error('unexpected evaluate fn');
  }
}

class BarePage extends EventEmitter {}

class FakeContext extends EventEmitter {}

function makeInjectedEvaluate({ probeResult = notWhiteProbe(), rejections = [] } = {}) {
  const state = { probeResult, rejections, installResult: { installed: true, already: false }, installError: null };
  function evaluate(fn) {
    if (fn === installUnhandledRejectionHookInPage) {
      if (state.installError) return Promise.reject(state.installError);
      return Promise.resolve(state.installResult);
    }
    if (fn === readUnhandledRejectionsInPage) {
      return Promise.resolve({ installed: true, events: state.rejections.map((item) => ({ ...item })) });
    }
    if (fn === whiteScreenProbeInPage) return Promise.resolve(state.probeResult);
    return Promise.reject(new Error('unexpected evaluate fn'));
  }
  return { evaluate, state };
}

function traceFromSnapshot(gameId, arm, snapshot) {
  return {
    gameId,
    arm,
    steps: [{ index: 0, name: 's0', action: 'waitMs', ok: true }],
    flowError: null,
    completedArm: true,
    expectedSteps: 1,
    ...snapshot.traceChannels,
  };
}

async function buildFakeTrace(gameId, arm = 'native', options = {}) {
  const page = new FakePlaywrightPage();
  const context = options.contextProvided === false ? undefined : new FakeContext();
  const collector = await attachPageErrorCollector(page, context ? { context } : undefined);
  if (typeof options.beforeCollect === 'function') {
    await options.beforeCollect({ page, context, collector });
  }
  const snapshot = options.skipCollect === true ? collector.snapshot() : await collector.collect();
  collector.detach();
  return { trace: traceFromSnapshot(gameId, arm, snapshot), snapshot };
}

function assertDeepFrozen(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, '返回值必须深冻结');
  if (Array.isArray(value)) {
    for (const item of value) assertDeepFrozen(item, seen);
    return;
  }
  for (const key of Object.keys(value)) assertDeepFrozen(value[key], seen);
}

function assertNoUnderscoreKeys(value, path = '$', seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) assertNoUnderscoreKeys(value[i], `${path}[${i}]`, seen);
    return;
  }
  for (const key of Object.keys(value)) {
    assert.equal(key.includes('_'), false, `${path}.${key} 不得为 snake_case/下划线键`);
    assert.notEqual(key, '__proto__');
    assertNoUnderscoreKeys(value[key], `${path}.${key}`, seen);
  }
}

async function expectRejectCode(fn, code) {
  let caught = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `期望拒绝（${code}），实际未抛错`);
  assert.equal(caught.code, code, `期望错误码 ${code}，实际 ${caught.code}: ${caught.message}`);
  return caught;
}

function withFakeDocument(doc, fn) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'document');
  const prev = globalThis.document;
  globalThis.document = doc;
  try {
    return fn();
  } finally {
    if (had) globalThis.document = prev;
    else delete globalThis.document;
  }
}

// ---------------------------------------------------------------------------
// Constants / exports
// ---------------------------------------------------------------------------

test('exports: frozen schema/channel/threshold constants', () => {
  assert.equal(M2_PAGEERROR_COLLECTOR_SCHEMA_VERSION, 'm2-pageerror-collector/1');
  assert.deepEqual([...M2_PAGEERROR_COLLECTOR_CHANNELS], [
    'pageErrors',
    'http404s',
    'unhandledRejections',
    'whiteScreens',
    'crashes',
  ]);
  assert.equal(Object.isFrozen(M2_PAGEERROR_COLLECTOR_CHANNELS), true);
  assert.deepEqual(M2_PAGEERROR_COLLECTOR_WHITE_SCREEN_DEFAULTS, { minTextChars: 1, minElementCount: 1 });
  assert.equal(Object.isFrozen(M2_PAGEERROR_COLLECTOR_WHITE_SCREEN_DEFAULTS), true);
  assert.equal(M2_PAGEERROR_COLLECTOR_DEFAULT_MAX_EVENTS, 1000);
  assert.equal(M2_PAGEERROR_COLLECTOR_UNHANDLED_REJECTIONS_KEY, '__m2PageErrorCollectorRejections');
});

// ---------------------------------------------------------------------------
// Attach lifecycle, initialization, frozen copies
// ---------------------------------------------------------------------------

test('attach: hooks registered, immediate channels start at 0/[], probe/readout channels are unmeasured not fake 0', async () => {
  const page = new FakePlaywrightPage();
  const context = new FakeContext();
  const collector = await attachPageErrorCollector(page, { context });

  assert.equal(page.listenerCount('pageerror'), 1);
  assert.equal(page.listenerCount('response'), 1);
  assert.equal(page.listenerCount('requestfailed'), 1);
  assert.equal(page.listenerCount('crash'), 1);
  assert.equal(context.listenerCount('close'), 1);
  assert.equal(page.addInitScriptCalls.length, 1);

  const snap = collector.snapshot();
  assertDeepFrozen(snap);
  assertNoUnderscoreKeys(snap);
  assert.equal(snap.schemaVersion, M2_PAGEERROR_COLLECTOR_SCHEMA_VERSION);
  assert.equal(snap.attached, true);
  assert.equal(snap.detached, false);
  assert.deepEqual(Object.keys(snap.channels), [...M2_PAGEERROR_COLLECTOR_CHANNELS]);

  assert.equal(snap.channels.pageErrors.measured, true);
  assert.equal(snap.channels.pageErrors.count, 0);
  assert.deepEqual(snap.channels.pageErrors.events, []);
  assert.equal(snap.channels.http404s.measured, true);
  assert.equal(snap.channels.http404s.count, 0);
  assert.deepEqual(snap.channels.http404s.events, []);
  assert.deepEqual(snap.channels.http404s.urls, []);
  assert.equal(snap.channels.crashes.measured, true);
  assert.equal(snap.channels.crashes.count, 0);
  assert.deepEqual(snap.channels.crashes.events, []);

  assert.equal(snap.channels.unhandledRejections.measured, false);
  assert.equal(snap.channels.unhandledRejections.count, null);
  assert.equal(snap.channels.unhandledRejections.reason, 'readout-not-run');
  assert.equal(snap.channels.whiteScreens.measured, false);
  assert.equal(snap.channels.whiteScreens.count, null);
  assert.equal(snap.channels.whiteScreens.reason, 'probe-not-run');

  assert.deepEqual(snap.measured, {
    pageErrors: true,
    http404s: true,
    unhandledRejections: false,
    whiteScreens: false,
    crashes: true,
  });
  assert.deepEqual(snap.unmeasured, ['unhandledRejections', 'whiteScreens']);
  assert.deepEqual(snap.unmeasuredReasons, {
    unhandledRejections: 'readout-not-run',
    whiteScreens: 'probe-not-run',
  });
  assert.deepEqual(snap.traceChannels, { pageErrors: [], http404s: [], crashes: [] });

  // Fresh deep-frozen copies: mutating output throws and snapshots are independent.
  assert.throws(() => { snap.channels.pageErrors.events.push('x'); }, TypeError);
  assert.throws(() => { snap.traceChannels.pageErrors.push('x'); }, TypeError);
  assert.throws(() => { snap.unmeasured.push('x'); }, TypeError);
  assert.throws(() => { snap.ok = false; }, TypeError);
  const snap2 = collector.snapshot();
  assert.notEqual(snap, snap2);
  assert.deepEqual(snap, snap2);

  const detachSummary = collector.detach();
  assertDeepFrozen(detachSummary);
  assert.equal(detachSummary.detached, true);
  assert.equal(detachSummary.removedListeners, 5);
  assert.deepEqual(detachSummary.cleanupErrors, []);
  assert.equal(page.listenerCount('pageerror'), 0);
  assert.equal(page.listenerCount('response'), 0);
  assert.equal(page.listenerCount('requestfailed'), 0);
  assert.equal(page.listenerCount('crash'), 0);
  assert.equal(context.listenerCount('close'), 0);

  const after = collector.snapshot();
  assert.equal(after.attached, false);
  assert.equal(after.detached, true);
  assert.deepEqual(after.traceChannels, snap.traceChannels);
  assert.equal(collector.detach(), detachSummary, 'detach 必须幂等');
});

test('collect(): refreshes rejections and runs the white probe, then all five trace channels are arrays', async () => {
  const page = new FakePlaywrightPage();
  const context = new FakeContext();
  const collector = await attachPageErrorCollector(page, { context });
  const collected = await collector.collect();
  assertDeepFrozen(collected);
  assertNoUnderscoreKeys(collected);
  for (const name of M2_PAGEERROR_COLLECTOR_CHANNELS) {
    assert.equal(collected.channels[name].measured, true, name);
    assert.equal(collected.channels[name].count, 0, name);
    assert.deepEqual(collected.channels[name].events, [], name);
    assert.deepEqual(collected.traceChannels[name], [], name);
  }
  assert.deepEqual(collected.unmeasured, []);
  assert.deepEqual(collected.hooks, {
    pageErrors: true,
    response: true,
    requestfailed: true,
    crash: true,
    contextClose: true,
    unhandledRejectionInitScript: true,
    unhandledRejectionCurrentDocument: true,
    evaluate: true,
  });
  collector.detach();
});

// ---------------------------------------------------------------------------
// Channel triggers / accumulation
// ---------------------------------------------------------------------------

test('channels: pageErrors / 404 / requestfailed / crashes / unhandledRejections accumulate with bounds', async () => {
  const page = new FakePlaywrightPage();
  const context = new FakeContext();
  const collector = await attachPageErrorCollector(page, { context });

  page.emit('pageerror', new Error('boom'));
  page.emit('pageerror', 'plain-string');
  const unprintable = { get message() { throw new Error('message getter'); }, toString() { throw new Error('toString'); } };
  page.emit('pageerror', unprintable);
  let snap = collector.snapshot();
  assert.equal(snap.channels.pageErrors.count, 3);
  assert.deepEqual(snap.channels.pageErrors.events.map((e) => e.message), ['boom', 'plain-string', '[unprintable pageerror]']);
  assert.deepEqual(snap.channels.pageErrors.events.map((e) => e.name), ['Error', 'Error', 'Error']);

  page.emit('response', { status: () => 200, url: () => 'http://127.0.0.1/boxhead/game.js' });
  page.emit('response', { status: () => 404, url: () => 'http://127.0.0.1/boxhead/game.js' });
  page.emit('response', { status: () => 404, url: () => 'http://127.0.0.1/boxhead/favicon.ico' });
  page.emit('requestfailed', {
    url: () => 'http://127.0.0.1/boxhead/missing.png',
    failure: () => ({ errorText: 'net::ERR_HTTP_RESPONSE_CODE_FAILURE 404' }),
  });
  page.emit('requestfailed', {
    url: () => 'http://127.0.0.1/boxhead/net.js',
    failure: () => ({ errorText: 'net::ERR_ABORTED' }),
  });
  page.emit('requestfailed', { url: () => 'http://127.0.0.1/boxhead/no-failure.js', failure: () => null });
  snap = collector.snapshot();
  assert.equal(snap.channels.http404s.count, 2);
  assert.deepEqual(snap.channels.http404s.events, [
    'http://127.0.0.1/boxhead/game.js',
    'http://127.0.0.1/boxhead/missing.png',
  ]);
  assert.deepEqual(snap.channels.http404s.urls, snap.channels.http404s.events);
  assert.deepEqual(snap.diagnostics.favicon404s, ['http://127.0.0.1/boxhead/favicon.ico']);
  assert.equal(snap.diagnostics.requestFailures.length, 3);
  assert.equal(snap.diagnostics.requestFailures[2].errorText, '');

  page.emit('crash');
  context.emit('close');
  snap = collector.snapshot();
  assert.equal(snap.channels.crashes.count, 2);
  assert.deepEqual(snap.channels.crashes.events.map((e) => e.kind), ['page-crash', 'context-closed']);

  page.rejections = [
    { message: 'rej-1', name: 'Error' },
    { message: 'rej-2', name: 'TypeError' },
  ];
  let refreshed = await collector.refreshUnhandledRejections();
  assert.equal(refreshed.channels.unhandledRejections.measured, true);
  assert.equal(refreshed.channels.unhandledRejections.reason, undefined);
  assert.equal(refreshed.channels.unhandledRejections.count, 2);
  await collector.refreshUnhandledRejections();
  page.rejections.push({ message: 'rej-3', name: 'Error' });
  refreshed = await collector.refreshUnhandledRejections();
  assert.deepEqual(
    refreshed.channels.unhandledRejections.events.map((e) => e.message),
    ['rej-1', 'rej-2', 'rej-3'],
  );
  assert.equal(refreshed.channels.unhandledRejections.count, 3);

  // A new document (shorter page-side buffer) resets the cursor without losing Node-side events.
  page.rejections = [{ message: 'after-nav', name: 'Error' }];
  refreshed = await collector.refreshUnhandledRejections();
  assert.deepEqual(
    refreshed.channels.unhandledRejections.events.map((e) => e.message),
    ['rej-1', 'rej-2', 'rej-3', 'after-nav'],
  );

  page.rejections.push({ message: 'rej-5', name: 'RangeError' });
  const collected = await collector.collect();
  assert.equal(collected.channels.unhandledRejections.count, 5);
  assert.equal(collected.channels.whiteScreens.measured, true);
  assert.equal(collected.channels.whiteScreens.count, 0);
  assert.equal(collected.pageErrors, undefined, 'snapshot 不直接混入脱离 channels 的裸字段');
  assert.deepEqual(
    Object.keys(collected.traceChannels).sort(),
    [...M2_PAGEERROR_COLLECTOR_CHANNELS].sort(),
  );
  collector.detach();
});

test('channels: maxEvents caps stored events while keeping the channel measured/red', async () => {
  const page = new FakePlaywrightPage();
  const context = new FakeContext();
  const collector = await attachPageErrorCollector(page, { context, maxEvents: 2 });
  for (let i = 0; i < 5; i += 1) page.emit('pageerror', new Error(`e${i}`));
  for (let i = 0; i < 5; i += 1) page.emit('response', { status: () => 404, url: () => `/x/${i}.png` });
  const snap = collector.snapshot();
  assert.equal(snap.maxEvents, 2);
  assert.equal(snap.channels.pageErrors.events.length, 2);
  assert.equal(snap.channels.pageErrors.count, 2);
  assert.equal(snap.channels.pageErrors.truncated, true);
  assert.equal(snap.channels.pageErrors.dropped, 3);
  assert.equal(snap.channels.http404s.events.length, 2);
  assert.equal(snap.channels.http404s.dropped, 3);
  assert.equal(snap.traceChannels.pageErrors.length, 2);
  assert.equal(snap.traceChannels.http404s.length, 2);
  collector.detach();
});

test('favicon 404 classification matches M349 isFavicon404Url exactly', async () => {
  const urls = [
    '/favicon.ico',
    '/favicon.svg',
    '/favicon.png',
    '/favicon',
    '/assets/favicon-32x32.png',
    '/boxhead/favicon.ico?x=1#h',
    '/assets/FAVICON-16X16.PNG',
    '//cdn.example.test/favicon.ico',
    'favicon.ico',
    '/favicon-other.js',
    '/favicon-maker/game.js',
    '/favicon.ico.bak',
    '/favicon.ico2',
    '/myfavicon.ico',
    '/faviconish.png',
    '/boxhead/game.js',
    '/favicon/x.png',
    '/favicon.jpg',
    '/favicon.ico/',
  ];
  const page = new FakePlaywrightPage();
  const context = new FakeContext();
  const collector = await attachPageErrorCollector(page, { context });
  for (const url of urls) {
    page.emit('response', { status: () => 404, url: () => `http://127.0.0.1${url.startsWith('/') ? '' : '/'}${url}` });
  }
  const snap = collector.snapshot();
  const expectedFavicons = urls
    .map((u) => `http://127.0.0.1${u.startsWith('/') ? '' : '/'}${u}`)
    .filter((u) => isFavicon404Url(u));
  const expectedNonFavicons = urls
    .map((u) => `http://127.0.0.1${u.startsWith('/') ? '' : '/'}${u}`)
    .filter((u) => !isFavicon404Url(u));
  assert.deepEqual(snap.diagnostics.favicon404s, expectedFavicons);
  assert.deepEqual(snap.channels.http404s.events, expectedNonFavicons);
  assert.equal(snap.channels.http404s.count, expectedNonFavicons.length);
  assert.ok(expectedFavicons.length > 0 && expectedNonFavicons.length > 0);
  for (const lookalike of ['/favicon-other.js', '/favicon-maker/game.js', '/favicon.ico.bak', '/favicon.ico2']) {
    assert.equal(isFavicon404Url(lookalike), false);
    assert.ok(snap.channels.http404s.events.includes(`http://127.0.0.1${lookalike}`));
  }
  collector.detach();
});

// ---------------------------------------------------------------------------
// White-screen probe
// ---------------------------------------------------------------------------

test('whiteScreenProbeInPage + classifyWhiteScreen: extraction, positive/negative, thresholds, loading, malformed', () => {
  const blankDoc = {
    readyState: 'complete',
    documentElement: { innerText: ' \n\t', textContent: 'ignored when innerText exists' },
    body: {
      innerText: '   ',
      textContent: 'script text must not count',
      querySelectorAll: () => [
        { tagName: 'SCRIPT' },
        { tagName: 'STYLE' },
        { tagName: 'NOSCRIPT' },
        { tagName: 'TEMPLATE' },
        { tagName: 'LINK' },
        { tagName: 'META' },
      ],
    },
  };
  const blankRaw = withFakeDocument(blankDoc, () => whiteScreenProbeInPage());
  assert.deepEqual(blankRaw, {
    readyState: 'complete',
    hasRoot: true,
    hasBody: true,
    bodyTextLength: 0,
    rootTextLength: 0,
    contentElementCount: 0,
  });
  const blank = classifyWhiteScreen(blankRaw);
  assertDeepFrozen(blank);
  assert.equal(blank.ok, true);
  assert.equal(blank.judged, true);
  assert.equal(blank.white, true);
  assert.equal(blank.reason, 'blank-document');

  const textDoc = {
    readyState: 'complete',
    documentElement: { innerText: '游戏标题' },
    body: { innerText: '  游戏标题  ', querySelectorAll: () => [{ tagName: 'DIV' }] },
  };
  const textVerdict = classifyWhiteScreen(withFakeDocument(textDoc, () => whiteScreenProbeInPage()));
  assert.equal(textVerdict.ok, true);
  assert.equal(textVerdict.judged, true);
  assert.equal(textVerdict.white, false);
  assert.equal(textVerdict.reason, 'content-present');

  const elementDoc = {
    readyState: 'interactive',
    documentElement: { innerText: '' },
    body: { innerText: '', querySelectorAll: () => [{ tagName: 'CANVAS' }] },
  };
  const elementRaw = withFakeDocument(elementDoc, () => whiteScreenProbeInPage());
  assert.equal(elementRaw.contentElementCount, 1);
  assert.equal(classifyWhiteScreen(elementRaw).white, false, '1 个 canvas 元素满足默认阈值 1');
  assert.equal(classifyWhiteScreen(elementRaw, { minElementCount: 2 }).white, true, '阈值 2 时 1 个元素不足');

  // Empty containers do not count as content; non-empty text elements and media do.
  const emptyShellDoc = {
    readyState: 'complete',
    documentElement: { innerText: '' },
    body: {
      innerText: '',
      querySelectorAll: () => [
        { tagName: 'DIV', innerText: '  ', textContent: '' },
        { tagName: 'SPAN', innerText: '', textContent: '   ' },
        { tagName: 'DIV', innerText: '', childElementCount: 1 },
      ],
    },
  };
  const emptyShellRaw = withFakeDocument(emptyShellDoc, () => whiteScreenProbeInPage());
  assert.equal(emptyShellRaw.contentElementCount, 0);
  assert.equal(classifyWhiteScreen(emptyShellRaw).white, true, '空 DOM 壳（空 div/span）必须判白屏');
  const mixedDoc = {
    readyState: 'complete',
    documentElement: { innerText: 'Play' },
    body: {
      innerText: 'Play',
      querySelectorAll: () => [
        { tagName: 'DIV', innerText: 'Play' },
        { tagName: 'BUTTON', innerText: '' },
        { tagName: 'SPAN', innerText: '', textContent: '  ' },
      ],
    },
  };
  const mixedRaw = withFakeDocument(mixedDoc, () => whiteScreenProbeInPage());
  assert.equal(mixedRaw.contentElementCount, 2, '文本元素 + button 计入，空 span 不计');
  assert.equal(classifyWhiteScreen(mixedRaw).white, false);

  const fallbackDoc = {
    readyState: 'complete',
    documentElement: { textContent: 'root text' },
    body: { textContent: 'abc', querySelectorAll: () => [] },
  };
  const fallbackRaw = withFakeDocument(fallbackDoc, () => whiteScreenProbeInPage());
  assert.equal(fallbackRaw.bodyTextLength, 3);
  assert.equal(fallbackRaw.rootTextLength, 9);
  assert.equal(classifyWhiteScreen(fallbackRaw).white, false);

  const shortTextRaw = {
    readyState: 'complete',
    hasRoot: true,
    hasBody: true,
    bodyTextLength: 2,
    rootTextLength: 2,
    contentElementCount: 0,
  };
  assert.equal(classifyWhiteScreen(shortTextRaw).white, false, '2 >= minTextChars 1');
  assert.equal(classifyWhiteScreen(shortTextRaw, { minTextChars: 3 }).white, true, '2 < minTextChars 3');

  const loading = classifyWhiteScreen({ ...shortTextRaw, readyState: 'loading', bodyTextLength: 0, rootTextLength: 0 });
  assert.equal(loading.ok, true);
  assert.equal(loading.judged, false);
  assert.equal(loading.white, false);
  assert.equal(loading.reason, 'document-loading');

  const malformedProbes = [
    null,
    undefined,
    [],
    'x',
    { ...shortTextRaw, readyState: 'weird' },
    { ...shortTextRaw, readyState: '' },
    { ...shortTextRaw, bodyTextLength: -1 },
    { ...shortTextRaw, bodyTextLength: NaN },
    { ...shortTextRaw, bodyTextLength: Infinity },
    { ...shortTextRaw, contentElementCount: 1.5 },
    { ...shortTextRaw, hasBody: 'yes' },
    { ...shortTextRaw, extra_field: 1 },
    { ...shortTextRaw, extra: 1 },
    { ...shortTextRaw, missingField: undefined },
  ];
  for (const bad of malformedProbes) {
    const verdict = classifyWhiteScreen(bad);
    assert.equal(verdict.ok, false, `畸形探针必须拒绝：${JSON.stringify(bad)}`);
    assert.equal(verdict.white, false);
    assert.equal(verdict.judged, false);
    assert.equal(verdict.reason, 'invalid-probe');
  }
  const getterProbe = { ...shortTextRaw };
  Object.defineProperty(getterProbe, 'rootTextLength', { enumerable: true, get() { throw new Error('getter'); } });
  assert.equal(classifyWhiteScreen(getterProbe).ok, false);
  const protoProbe = Object.assign(Object.create(null), shortTextRaw);
  assert.equal(classifyWhiteScreen(protoProbe).ok, true);
  const classProbe = new (class Probe { constructor() { Object.assign(this, shortTextRaw); } })();
  assert.equal(classifyWhiteScreen(classProbe).ok, false);

  // No document at all -> probe yields empty readyState -> classification refuses (unmeasured, never white).
  const noDoc = withFakeDocument(undefined, () => whiteScreenProbeInPage());
  assert.equal(noDoc.readyState, '');
  assert.equal(classifyWhiteScreen(noDoc).ok, false);
});

test('collector probeWhiteScreen: positive, negative, thresholds, loading indeterminate, failures taint fail-closed', async () => {
  const page = new FakePlaywrightPage();
  const context = new FakeContext();
  const collector = await attachPageErrorCollector(page, { context, whiteScreen: { minTextChars: 2, minElementCount: 2 } });
  const initial = collector.snapshot();
  assert.equal(initial.channels.whiteScreens.measured, false);
  assert.equal(initial.channels.whiteScreens.reason, 'probe-not-run');
  assert.deepEqual(initial.whiteScreenThresholds, { minTextChars: 2, minElementCount: 2 });

  // Negative: content present.
  let verdict = await collector.probeWhiteScreen();
  assertDeepFrozen(verdict);
  assert.equal(verdict.ok, true);
  assert.equal(verdict.white, false);
  assert.equal(verdict.judged, true);
  let snap = collector.snapshot();
  assert.equal(snap.channels.whiteScreens.measured, true);
  assert.equal(snap.channels.whiteScreens.count, 0);
  assert.deepEqual(snap.traceChannels.whiteScreens, []);

  // White screen positive (elements 1 < 2, no text).
  page.probeResult = whiteProbe({ contentElementCount: 1 });
  verdict = await collector.probeWhiteScreen();
  assert.equal(verdict.white, true);
  snap = collector.snapshot();
  assert.equal(snap.channels.whiteScreens.measured, true);
  assert.equal(snap.channels.whiteScreens.count, 1);
  assert.equal(snap.channels.whiteScreens.events.length, 1);
  assert.equal(snap.channels.whiteScreens.events[0].kind, 'white-screen');
  assert.equal(snap.traceChannels.whiteScreens.length, 1);
  assert.equal(snap.diagnostics.whiteScreenProbe.contentElementCount, 1);

  // Loading is indeterminate: does not add an event and does not unmeasure an already measured channel.
  page.probeResult = whiteProbe({ readyState: 'loading' });
  verdict = await collector.probeWhiteScreen();
  assert.equal(verdict.ok, true);
  assert.equal(verdict.judged, false);
  assert.equal(verdict.white, false);
  snap = collector.snapshot();
  assert.equal(snap.channels.whiteScreens.measured, true);
  assert.equal(snap.channels.whiteScreens.count, 1);

  // Evaluate throws -> tainted unmeasured, never fake 0.
  page.probeError = new Error('evaluate exploded');
  verdict = await collector.probeWhiteScreen();
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, 'probe-failed');
  snap = collector.snapshot();
  assert.equal(snap.channels.whiteScreens.measured, false);
  assert.equal(snap.channels.whiteScreens.count, null);
  assert.equal(snap.channels.whiteScreens.tainted, true);
  assert.equal(snap.channels.whiteScreens.reason, 'probe-failed');
  assert.equal(snap.unmeasured.includes('whiteScreens'), true);
  assert.equal('whiteScreens' in snap.traceChannels, false);
  assert.ok(snap.diagnostics.errors.some((e) => e.channel === 'whiteScreens' && e.code === 'probe-failed'));

  // Taint is permanent fail-closed: a later valid probe cannot restore measured=true.
  page.probeError = null;
  page.probeResult = notWhiteProbe();
  verdict = await collector.probeWhiteScreen();
  assert.equal(verdict.ok, false);
  snap = collector.snapshot();
  assert.equal(snap.channels.whiteScreens.measured, false);
  collector.detach();
});

test('collector probeWhiteScreen: loading-only page stays unmeasured; malformed probe taints', async () => {
  const page = new FakePlaywrightPage();
  const context = new FakeContext();
  page.probeResult = whiteProbe({ readyState: 'loading' });
  const collector = await attachPageErrorCollector(page, { context });
  const loaded = await collector.collect();
  assert.equal(loaded.channels.whiteScreens.measured, false);
  assert.equal(loaded.channels.whiteScreens.count, null);
  assert.equal(loaded.channels.whiteScreens.reason, 'probe-indeterminate');
  assert.equal(loaded.channels.unhandledRejections.measured, true, '同一 collect 中 rejection 读回仍应成立');
  collector.detach();

  for (const badProbe of [
    undefined,
    null,
    { ...notWhiteProbe(), extra_field: 1 },
    { ...notWhiteProbe(), bodyTextLength: -3 },
    { ...notWhiteProbe(), readyState: 'bogus' },
  ]) {
    const p = new FakePlaywrightPage();
    const c = new FakeContext();
    p.probeResult = badProbe;
    const col = await attachPageErrorCollector(p, { context: c });
    const collected = await col.collect();
    assert.equal(collected.channels.whiteScreens.measured, false, JSON.stringify(badProbe));
    assert.equal(collected.channels.whiteScreens.count, null);
    assert.equal(collected.channels.whiteScreens.tainted, true);
    assert.equal(collected.channels.whiteScreens.reason, 'probe-invalid');
    assert.equal('whiteScreens' in collected.traceChannels, false);
    col.detach();
  }
});

// ---------------------------------------------------------------------------
// Unmeasured hook semantics (not fake 0)
// ---------------------------------------------------------------------------

test('unmeasured hooks: missing context leaves crashes unmeasured even when a crash is seen; no evaluate leaves two channels unmeasured', async () => {
  const page = new FakePlaywrightPage();
  const collector = await attachPageErrorCollector(page);
  const snap0 = collector.snapshot();
  assert.equal(snap0.channels.crashes.measured, false);
  assert.equal(snap0.channels.crashes.count, null);
  assert.equal(snap0.channels.crashes.reason, 'no-context');
  assert.equal(snap0.hooks.crash, true);
  assert.equal(snap0.hooks.contextClose, false);
  assert.equal('crashes' in snap0.traceChannels, false);
  page.emit('crash');
  const snap1 = collector.snapshot();
  assert.equal(snap1.channels.crashes.measured, false);
  assert.equal(snap1.channels.crashes.count, null);
  assert.equal(snap1.channels.crashes.events.length, 1);
  assert.equal('crashes' in snap1.traceChannels, false);
  const collected = await collector.collect();
  assert.equal(collected.channels.crashes.measured, false);
  collector.detach();

  const barePage = new BarePage();
  const context = new FakeContext();
  const bare = await attachPageErrorCollector(barePage, { context });
  const bareSnap = bare.snapshot();
  assert.deepEqual(bareSnap.hooks, {
    pageErrors: true,
    response: true,
    requestfailed: true,
    crash: true,
    contextClose: true,
    unhandledRejectionInitScript: false,
    unhandledRejectionCurrentDocument: false,
    evaluate: false,
  });
  assert.equal(bareSnap.channels.unhandledRejections.measured, false);
  assert.equal(bareSnap.channels.unhandledRejections.reason, 'no-evaluate');
  assert.equal(bareSnap.channels.unhandledRejections.count, null);
  assert.equal(bareSnap.channels.whiteScreens.measured, false);
  assert.equal(bareSnap.channels.whiteScreens.reason, 'no-evaluate');
  assert.equal(bareSnap.channels.whiteScreens.count, null);
  const bareCollected = await bare.collect();
  assert.equal(bareCollected.channels.unhandledRejections.measured, false);
  assert.equal(bareCollected.channels.whiteScreens.measured, false);
  assert.deepEqual(Object.keys(bareCollected.traceChannels).sort(), ['crashes', 'http404s', 'pageErrors']);
  const probe = await bare.probeWhiteScreen();
  assert.equal(probe.ok, false);
  assert.equal(probe.reason, 'no-evaluate');
  bare.detach();
});

test('injected evaluate option works on a bare EventEmitter page and overrides page.evaluate', async () => {
  const page = new BarePage();
  const context = new FakeContext();
  const { evaluate, state } = makeInjectedEvaluate({ rejections: [{ message: 'injected-rej', name: 'Error' }] });
  const collector = await attachPageErrorCollector(page, { context, evaluate });
  const collected = await collector.collect();
  assert.equal(collected.hooks.evaluate, true);
  assert.equal(collected.channels.unhandledRejections.measured, true);
  assert.equal(collected.channels.unhandledRejections.count, 1);
  assert.equal(collected.channels.unhandledRejections.events[0].message, 'injected-rej');
  assert.equal(collected.channels.whiteScreens.measured, true);
  assert.equal(collected.channels.whiteScreens.count, 0);
  state.probeResult = whiteProbe();
  const again = await collector.collect();
  assert.equal(again.channels.whiteScreens.count, 1);
  collector.detach();

  // options.evaluate takes precedence over page.evaluate.
  const p2 = new FakePlaywrightPage();
  const c2 = new FakeContext();
  const injected = makeInjectedEvaluate({ probeResult: whiteProbe() });
  const col2 = await attachPageErrorCollector(p2, { context: c2, evaluate: injected.evaluate });
  assert.equal(p2.evaluateCalls.length, 0, 'page.evaluate 不得被调用');
  const snap2 = await col2.collect();
  assert.equal(snap2.channels.whiteScreens.count, 1);
  col2.detach();
});

test('unhandledrejection hook install/readout failure modes stay unmeasured and taint fail-closed', async () => {
  // addInitScript succeeds, current-document evaluate install throws -> still installed for future navigation.
  const page = new FakePlaywrightPage();
  const context = new FakeContext();
  page.installError = new Error('current doc install failed');
  page.rejections = [{ message: 'late-rej', name: 'Error' }];
  const collector = await attachPageErrorCollector(page, { context });
  const snap = collector.snapshot();
  assert.equal(snap.hooks.unhandledRejectionInitScript, true);
  assert.equal(snap.hooks.unhandledRejectionCurrentDocument, false);
  assert.equal(snap.channels.unhandledRejections.measured, false);
  assert.equal(snap.channels.unhandledRejections.reason, 'readout-not-run');
  const collected = await collector.collect();
  assert.equal(collected.channels.unhandledRejections.measured, true);
  assert.equal(collected.channels.unhandledRejections.count, 1);
  collector.detach();

  // addInitScript throws + current-document install fails -> hook-install-failed, explicit error.
  const pFailInstall = new FakePlaywrightPage();
  pFailInstall.addInitScriptError = new Error('addInitScript denied');
  pFailInstall.installResult = { installed: false, reason: 'no-addEventListener' };
  const colFailInstall = await attachPageErrorCollector(pFailInstall, { context: new FakeContext() });
  const snapFailInstall = colFailInstall.snapshot();
  assert.equal(snapFailInstall.channels.unhandledRejections.measured, false);
  assert.equal(snapFailInstall.channels.unhandledRejections.reason, 'hook-install-failed');
  assert.ok(snapFailInstall.diagnostics.errors.some((e) => e.code === 'hook-install-failed'));
  const colFailInstallAfter = await colFailInstall.collect();
  assert.equal(colFailInstallAfter.channels.unhandledRejections.measured, false);
  assert.equal('unhandledRejections' in colFailInstallAfter.traceChannels, false);
  colFailInstall.detach();

  // Readout says hook missing in page -> taint.
  const pNotInstalled = new FakePlaywrightPage();
  pNotInstalled.readoutOverride = { installed: false, events: [] };
  const colNotInstalled = await attachPageErrorCollector(pNotInstalled, { context: new FakeContext() });
  const snapNotInstalled = await colNotInstalled.collect();
  assert.equal(snapNotInstalled.channels.unhandledRejections.measured, false);
  assert.equal(snapNotInstalled.channels.unhandledRejections.tainted, true);
  assert.equal(snapNotInstalled.channels.unhandledRejections.reason, 'hook-not-installed-in-page');
  colNotInstalled.detach();

  // Readout throws -> probe-failed style taint.
  const pReadoutThrow = new FakePlaywrightPage();
  pReadoutThrow.readoutError = new Error('readout refused');
  const colReadoutThrow = await attachPageErrorCollector(pReadoutThrow, { context: new FakeContext() });
  const snapReadoutThrow = await colReadoutThrow.collect();
  assert.equal(snapReadoutThrow.channels.unhandledRejections.measured, false);
  assert.equal(snapReadoutThrow.channels.unhandledRejections.reason, 'readout-failed');
  assert.equal(snapReadoutThrow.channels.unhandledRejections.tainted, true);
  colReadoutThrow.detach();

  // Malformed readout shapes -> readout-invalid taint (never count 0).
  const badReadouts = [
    null,
    [],
    'x',
    { installed: true },
    { installed: 'yes', events: [] },
    { installed: true, events: 'nope' },
    { installed: true, events: [{ message: '', name: 'Error' }] },
    { installed: true, events: [{ message: 'm' }] },
    { installed: true, events: [{ message: 'm', name: 'Error', extra_field: 1 }] },
    { installed: true, events: [{ message: 'm', name: 'Error', extra: 1 }] },
    { installed: true, events: [null] },
    { installed: true, events: [], extra: 1 },
  ];
  for (const bad of badReadouts) {
    const p = new FakePlaywrightPage();
    p.readoutOverride = bad;
    const col = await attachPageErrorCollector(p, { context: new FakeContext() });
    const s = await col.collect();
    assert.equal(s.channels.unhandledRejections.measured, false, JSON.stringify(bad));
    assert.equal(s.channels.unhandledRejections.count, null);
    assert.equal(s.channels.unhandledRejections.tainted, true);
    assert.equal(s.channels.unhandledRejections.reason, 'readout-invalid');
    assert.equal('unhandledRejections' in s.traceChannels, false);
    col.detach();
  }
});

test('unhandledrejection page-side hook: install idempotent, captures reason shapes, bounds at 1000, readout missing store', () => {
  const key = M2_PAGEERROR_COLLECTOR_UNHANDLED_REJECTIONS_KEY;
  const prevKeyDesc = Object.getOwnPropertyDescriptor(globalThis, key);
  const prevAddDesc = Object.getOwnPropertyDescriptor(globalThis, 'addEventListener');
  const listeners = [];
  try {
    delete globalThis[key];
    globalThis.addEventListener = (type, fn) => {
      listeners.push({ type, fn });
    };
    const first = installUnhandledRejectionHookInPage();
    assert.deepEqual(first, { installed: true, already: false });
    const second = installUnhandledRejectionHookInPage();
    assert.deepEqual(second, { installed: true, already: true });
    assert.equal(listeners.length, 1);
    assert.equal(listeners[0].type, 'unhandledrejection');
    const fire = listeners[0].fn;
    fire({ reason: new Error('boom') });
    fire({ reason: 'plain' });
    fire({ reason: { message: 'obj-msg', name: 'Custom' } });
    fire({});
    fire(null);
    const read = readUnhandledRejectionsInPage();
    assert.deepEqual(read, {
      installed: true,
      events: [
        { message: 'boom', name: 'Error' },
        { message: 'plain', name: 'Error' },
        { message: 'obj-msg', name: 'Custom' },
        { message: 'undefined', name: 'Error' },
        { message: 'undefined', name: 'Error' },
      ],
    });
    for (let i = 0; i < 1005; i += 1) fire({ reason: `cap-${i}` });
    assert.equal(readUnhandledRejectionsInPage().events.length, 1000);

    delete globalThis[key];
    assert.deepEqual(readUnhandledRejectionsInPage(), { installed: false, events: [] });
    globalThis.addEventListener = undefined;
    const noListener = installUnhandledRejectionHookInPage();
    assert.equal(noListener.installed, false);
    assert.equal(noListener.reason, 'no-addEventListener');
  } finally {
    if (prevKeyDesc) Object.defineProperty(globalThis, key, prevKeyDesc);
    else delete globalThis[key];
    if (prevAddDesc) Object.defineProperty(globalThis, 'addEventListener', prevAddDesc);
    else delete globalThis.addEventListener;
  }
});

// ---------------------------------------------------------------------------
// Runtime malformed events: fail-closed taint
// ---------------------------------------------------------------------------

test('malformed runtime events taint their channel (never fake 0) and drop the raw trace field', async () => {
  const responseCases = [
    ['null response', null, 'response-handler-failed'],
    ['missing status', { url: () => '/x' }, 'response-handler-failed'],
    ['status throws', { status() { throw new Error('status boom'); }, url: () => '/x' }, 'response-handler-failed'],
    ['status getter throws', { get status() { throw new Error('getter boom'); }, url: () => '/x' }, 'response-handler-failed'],
    ['status NaN', { status: () => NaN, url: () => '/x' }, 'response-handler-failed'],
    ['status string', { status: () => '404', url: () => '/x' }, 'response-handler-failed'],
    ['status fractional', { status: () => 404.5, url: () => '/x' }, 'response-handler-failed'],
    ['missing url', { status: () => 404 }, 'response-handler-failed'],
    ['url throws', { status: () => 404, url() { throw new Error('url boom'); } }, 'response-handler-failed'],
    ['url empty', { status: () => 404, url: () => '   ' }, 'response-handler-failed'],
    ['url not string', { status: () => 404, url: () => 42 }, 'response-handler-failed'],
  ];
  for (const [label, event, code] of responseCases) {
    const page = new FakePlaywrightPage();
    const context = new FakeContext();
    const collector = await attachPageErrorCollector(page, { context });
    page.emit('response', event);
    const snap = collector.snapshot();
    assert.equal(snap.channels.http404s.measured, false, label);
    assert.equal(snap.channels.http404s.count, null, label);
    assert.equal(snap.channels.http404s.tainted, true, label);
    assert.equal(snap.channels.http404s.reason, code, label);
    assert.equal('http404s' in snap.traceChannels, false, label);
    assert.ok(snap.diagnostics.errors.some((e) => e.channel === 'http404s' && e.code === code), label);
    // A subsequent valid 404 still records diagnostics but the channel stays unmeasured.
    page.emit('response', { status: () => 404, url: () => '/after-taint.png' });
    const snapAfter = collector.snapshot();
    assert.equal(snapAfter.channels.http404s.measured, false, label);
    assert.equal('http404s' in snapAfter.traceChannels, false, label);
    collector.detach();
  }

  const requestCases = [
    ['null request', null, 'requestfailed-handler-failed'],
    ['missing url', { failure: () => null }, 'requestfailed-handler-failed'],
    ['url throws', { url() { throw new Error('x'); } }, 'requestfailed-handler-failed'],
    ['url empty', { url: () => '' }, 'requestfailed-handler-failed'],
    ['failure not fn', { url: () => '/x', failure: 5 }, 'requestfailed-handler-failed'],
    ['failure non-object', { url: () => '/x', failure: () => 'nope' }, 'requestfailed-handler-failed'],
    ['failure errorText non-string', { url: () => '/x', failure: () => ({ errorText: 404 }) }, 'requestfailed-handler-failed'],
    ['failure errorText getter throws', { url: () => '/x', failure: () => ({ get errorText() { throw new Error('x'); } }) }, 'requestfailed-handler-failed'],
  ];
  for (const [label, event, code] of requestCases) {
    const page = new FakePlaywrightPage();
    const context = new FakeContext();
    const collector = await attachPageErrorCollector(page, { context });
    page.emit('requestfailed', event);
    const snap = collector.snapshot();
    assert.equal(snap.channels.http404s.measured, false, label);
    assert.equal(snap.channels.http404s.count, null, label);
    assert.equal(snap.channels.http404s.tainted, true, label);
    assert.equal(snap.channels.http404s.reason, code, label);
    assert.ok(snap.diagnostics.errors.some((e) => e.channel === 'http404s' && e.code === code), label);
    collector.detach();
  }
});

// ---------------------------------------------------------------------------
// Detach / duplicate attach / listener cleanup
// ---------------------------------------------------------------------------

test('detach removes listeners, ignores later events, blocks duplicate attach while live, allows re-attach after detach', async () => {
  const page = new FakePlaywrightPage();
  const context = new FakeContext();
  const collector = await attachPageErrorCollector(page, { context });
  await expectRejectCode(() => attachPageErrorCollector(page, { context }), 'double-attach');
  assert.equal(page.listenerCount('pageerror'), 1, '重复 attach 不得重复注册 listener');

  page.emit('pageerror', new Error('before-detach'));
  const before = collector.snapshot();
  assert.equal(before.channels.pageErrors.count, 1);

  const summary = collector.detach();
  assert.equal(summary.detached, true);
  assert.equal(page.listenerCount('pageerror'), 0);
  assert.equal(page.listenerCount('response'), 0);
  assert.equal(page.listenerCount('requestfailed'), 0);
  assert.equal(page.listenerCount('crash'), 0);
  assert.equal(context.listenerCount('close'), 0);

  page.emit('pageerror', new Error('after-detach'));
  page.emit('response', { status: () => 404, url: () => '/after.png' });
  context.emit('close');
  const after = collector.snapshot();
  assert.equal(after.detached, true);
  assert.equal(after.channels.pageErrors.count, 1, 'detach 后不再收集事件');
  assert.equal(after.channels.http404s.count, 0);
  assert.equal(after.channels.crashes.count, 0);

  await expectRejectCode(() => collector.collect(), 'collector-detached');
  await expectRejectCode(() => collector.probeWhiteScreen(), 'collector-detached');
  await expectRejectCode(() => collector.refreshUnhandledRejections(), 'collector-detached');

  // Re-attach after a clean detach is allowed.
  const again = await attachPageErrorCollector(page, { context });
  assert.equal(page.listenerCount('pageerror'), 1);
  const snapAgain = again.snapshot();
  assert.equal(snapAgain.attached, true);
  assert.equal(snapAgain.channels.pageErrors.count, 0);
  again.detach();
  assert.equal(page.listenerCount('pageerror'), 0);
});

test('detach during an in-flight collect rejects fail-closed instead of writing post-detach state', async () => {
  const page = new FakePlaywrightPage();
  const context = new FakeContext();
  const collector = await attachPageErrorCollector(page, { context });
  let resolveReadout;
  page.readoutOverride = new Promise((resolve) => { resolveReadout = resolve; });
  const pending = collector.collect();
  collector.detach();
  resolveReadout({ installed: true, events: [{ message: 'post-detach-rej', name: 'Error' }] });
  await expectRejectCode(() => pending, 'collector-detached');
  const snap = collector.snapshot();
  assert.equal(snap.detached, true);
  assert.equal(snap.channels.unhandledRejections.events.length, 0);
  assert.equal(snap.channels.unhandledRejections.measured, false);
});

test('removeListener fallback is used for attach cleanup when off is absent', async () => {
  const pageEmitter = new EventEmitter();
  const ctxEmitter = new EventEmitter();
  const page = {
    on: (event, handler) => pageEmitter.on(event, handler),
    removeListener: (event, handler) => pageEmitter.removeListener(event, handler),
  };
  const context = {
    on: (event, handler) => ctxEmitter.on(event, handler),
    removeListener: (event, handler) => ctxEmitter.removeListener(event, handler),
  };
  const collector = await attachPageErrorCollector(page, { context });
  assert.equal(pageEmitter.listenerCount('pageerror'), 1);
  assert.equal(pageEmitter.listenerCount('response'), 1);
  assert.equal(pageEmitter.listenerCount('crash'), 1);
  assert.equal(ctxEmitter.listenerCount('close'), 1);
  const det = collector.detach();
  assert.equal(det.removedListeners, 5);
  assert.deepEqual(det.cleanupErrors, []);
  assert.equal(pageEmitter.listenerCount('pageerror'), 0);
  assert.equal(pageEmitter.listenerCount('response'), 0);
  assert.equal(pageEmitter.listenerCount('requestfailed'), 0);
  assert.equal(pageEmitter.listenerCount('crash'), 0);
  assert.equal(ctxEmitter.listenerCount('close'), 0);
});

test('attach is atomic: a listener registration failure cleans up and releases the page; cleanup failure is reported', async () => {
  const context = new FakeContext();
  class ExplodingResponsePage extends FakePlaywrightPage {
    on(event, handler) {
      if (event === 'response') throw new Error('response on boom');
      return super.on(event, handler);
    }
  }
  const page = new ExplodingResponsePage();
  await expectRejectCode(() => attachPageErrorCollector(page, { context }), 'attach-listener-failed');
  assert.equal(page.listenerCount('pageerror'), 0, '已注册 listener 必须回滚清理');
  assert.equal(page.listenerCount('requestfailed'), 0);
  assert.equal(page.listenerCount('crash'), 0);
  assert.equal(context.listenerCount('close'), 0);

  // After restoring the page API, attach is allowed (WeakSet reservation released).
  const fixed = new FakePlaywrightPage();
  const colFixed = await attachPageErrorCollector(fixed, { context: new FakeContext() });
  colFixed.detach();

  class BrokenOffPage extends FakePlaywrightPage {
    off() {
      throw new Error('off broken');
    }
  }
  const broken = new BrokenOffPage();
  const colBroken = await attachPageErrorCollector(broken, { context: new FakeContext() });
  const detachResult = colBroken.detach();
  assert.equal(detachResult.detached, true);
  assert.equal(detachResult.removedListeners, 1, 'context close listener 使用正常 off 仍可卸载');
  assert.equal(detachResult.cleanupErrors.length, 4, 'page 的 4 个 listener 卸载失败必须如实报告');
  assert.ok(detachResult.cleanupErrors.every((e) => e.message.includes('off broken')));
  assertDeepFrozen(detachResult);
  await expectRejectCode(() => attachPageErrorCollector(broken, { context: new FakeContext() }), 'double-attach');
});

// ---------------------------------------------------------------------------
// Malformed options / page / context rejection
// ---------------------------------------------------------------------------

test('malformed page/context/options are rejected fail-closed with structured codes', async () => {
  const context = new FakeContext();
  const badPages = [
    null,
    undefined,
    42,
    'page',
    [],
    {},
    { on() {} },
    { on() {}, off: 1 },
  ];
  for (const bad of badPages) {
    await expectRejectCode(() => attachPageErrorCollector(bad, { context }), 'invalid-page');
  }
  // Throwing member getters reject as unreadable-member (fail-closed).
  await expectRejectCode(
    () => attachPageErrorCollector({ get on() { throw new Error('x'); }, off() {} }),
    'unreadable-member',
  );
  await expectRejectCode(
    () => attachPageErrorCollector({ on() {}, off() {}, get evaluate() { throw new Error('x'); } }),
    'unreadable-member',
  );

  const page = new FakePlaywrightPage();
  const badOptions = [
    ['options null', null, 'invalid-options'],
    ['options array', [], 'invalid-options'],
    ['options string', 'x', 'invalid-options'],
    ['options class instance', new (class Opts { constructor() { this.maxEvents = 5; } })(), 'invalid-options'],
    ['options inherited prototype', Object.create({ maxEvents: 5 }), 'invalid-options'],
    ['snake_case option', { max_events: 5 }, 'snake-case-key'],
    ['unknown option', { bogus: 1 }, 'unknown-option'],
    ['forbidden __proto__ own key', JSON.parse('{"__proto__": 1}'), 'forbidden-key'],
    ['evaluate non-function', { evaluate: 5 }, 'invalid-option'],
    ['maxEvents zero', { maxEvents: 0 }, 'invalid-option'],
    ['maxEvents negative', { maxEvents: -1 }, 'invalid-option'],
    ['maxEvents -0', { maxEvents: -0 }, 'invalid-option'],
    ['maxEvents fractional', { maxEvents: 1.5 }, 'invalid-option'],
    ['maxEvents NaN', { maxEvents: NaN }, 'invalid-option'],
    ['maxEvents Infinity', { maxEvents: Infinity }, 'invalid-option'],
    ['maxEvents string', { maxEvents: '10' }, 'invalid-option'],
    ['whiteScreen non-object', { whiteScreen: 5 }, 'invalid-option'],
    ['whiteScreen snake_case', { whiteScreen: { min_text_chars: 1 } }, 'snake-case-key'],
    ['whiteScreen unknown', { whiteScreen: { unknownKey: 1 } }, 'unknown-option'],
    ['whiteScreen negative', { whiteScreen: { minTextChars: -1 } }, 'invalid-option'],
    ['whiteScreen NaN', { whiteScreen: { minTextChars: NaN } }, 'invalid-option'],
    ['whiteScreen Infinity', { whiteScreen: { minElementCount: Infinity } }, 'invalid-option'],
    ['whiteScreen fractional', { whiteScreen: { minElementCount: 1.2 } }, 'invalid-option'],
    ['whiteScreen string', { whiteScreen: { minTextChars: '1' } }, 'invalid-option'],
    ['context null', { context: null }, 'invalid-context'],
    ['context primitive', { context: 42 }, 'invalid-context'],
    ['context array', { context: [] }, 'invalid-context'],
    ['context missing on', { context: {} }, 'invalid-context'],
    ['context missing remover', { context: { on() {} } }, 'invalid-context'],
    ['context on non-function', { context: { on: 5, off() {} } }, 'invalid-context'],
  ];
  for (const [label, opts, code] of badOptions) {
    await expectRejectCode(() => attachPageErrorCollector(page, opts), code);
  }
  assert.equal(page.listenerCount('pageerror'), 0, '所有被拒 attach 不得留下 listener');

  const throwingGetterOpts = {};
  Object.defineProperty(throwingGetterOpts, 'maxEvents', { enumerable: true, get() { throw new Error('opt getter'); } });
  await expectRejectCode(() => attachPageErrorCollector(page, throwingGetterOpts), 'unreadable-option');
  const throwingWhiteOpts = { whiteScreen: {} };
  Object.defineProperty(throwingWhiteOpts.whiteScreen, 'minTextChars', { enumerable: true, get() { throw new Error('white getter'); } });
  await expectRejectCode(() => attachPageErrorCollector(page, throwingWhiteOpts), 'unreadable-option');
  const throwingContext = { get on() { throw new Error('ctx getter'); }, off() {} };
  await expectRejectCode(() => attachPageErrorCollector(page, { context: throwingContext }), 'unreadable-member');

  // Object.create(null) options accepted; -0 thresholds normalized to 0.
  const nullProtoOpts = Object.create(null);
  nullProtoOpts.context = context;
  nullProtoOpts.maxEvents = 3;
  nullProtoOpts.whiteScreen = { minTextChars: -0, minElementCount: -0 };
  const collector = await attachPageErrorCollector(page, nullProtoOpts);
  const snap = collector.snapshot();
  assert.equal(snap.maxEvents, 3);
  assert.equal(Object.is(snap.whiteScreenThresholds.minTextChars, 0), true);
  assert.equal(Object.is(snap.whiteScreenThresholds.minElementCount, 0), true);
  collector.detach();
});

// ---------------------------------------------------------------------------
// End-to-end with M349 buildM2PageErrorSection
// ---------------------------------------------------------------------------

test('M349 end-to-end: 9 collector-built fake traces all zero -> allZero true; inject 404/rejection/white/crash/pageerror -> allZero false', async () => {
  // Build all 9 traces from real collector snapshots (not hand-written stub fields).
  const baseline = [];
  for (const gameId of NINE) {
    const { trace, snapshot } = await buildFakeTrace(gameId, 'native');
    assert.deepEqual(snapshot.unmeasured, [], `${gameId} 应五通道均 measured`);
    assert.equal(snapshot.traceChannels !== undefined, true);
    baseline.push(trace);
  }
  const zeroResult = buildM2PageErrorSection(baseline);
  assert.equal(zeroResult.ok, true, JSON.stringify(zeroResult.errors));
  assert.deepEqual(zeroResult.errors, []);
  assert.deepEqual(zeroResult.warnings, []);
  assert.equal(zeroResult.section.allZero, true);
  assert.deepEqual(zeroResult.section.missingGames, []);
  assert.deepEqual(zeroResult.section.pageErrorsTotal, 0);
  assert.deepEqual(zeroResult.section.nonFavicon404Total, 0);
  assert.deepEqual(zeroResult.section.unhandledRejectionsTotal, 0);
  assert.deepEqual(zeroResult.section.whiteScreenCount, 0);
  assert.deepEqual(zeroResult.section.crashCount, 0);
  assert.equal(zeroResult.section.perGame.every((g) => g.measured === true), true);

  // Inject one non-favicon 404.
  const with404 = await buildFakeTrace('boxhead', 'native', {
    beforeCollect: ({ page }) => {
      page.emit('response', { status: () => 404, url: () => 'http://127.0.0.1/boxhead/assets/missing.png' });
    },
  });
  assert.deepEqual(with404.trace.http404s, ['http://127.0.0.1/boxhead/assets/missing.png']);
  const traces404 = baseline.map((t) => (t.gameId === 'boxhead' ? with404.trace : t));
  const result404 = buildM2PageErrorSection(traces404);
  assert.equal(result404.ok, true, JSON.stringify(result404.errors));
  assert.equal(result404.section.allZero, false);
  assert.equal(result404.section.nonFavicon404Total, 1);
  assert.deepEqual(result404.section.missingGames, []);
  assert.equal(result404.section.perGame.find((g) => g.gameId === 'boxhead').nonFavicon404, 1);
  assert.equal(result404.section.perGame.find((g) => g.gameId === 'boxhead').measured, true);

  // Inject one unhandled rejection.
  const withRejection = await buildFakeTrace('clash-royale', 'native', {
    beforeCollect: ({ page }) => {
      page.rejections = [{ message: 'Uncaught (in promise) boom', name: 'Error' }];
    },
  });
  assert.equal(withRejection.trace.unhandledRejections.length, 1);
  const tracesRej = baseline.map((t) => (t.gameId === 'clash-royale' ? withRejection.trace : t));
  const resultRej = buildM2PageErrorSection(tracesRej);
  assert.equal(resultRej.ok, true, JSON.stringify(resultRej.errors));
  assert.equal(resultRej.section.allZero, false);
  assert.equal(resultRej.section.unhandledRejectionsTotal, 1);
  assert.deepEqual(resultRej.section.missingGames, []);

  // Inject a white screen.
  const withWhite = await buildFakeTrace('metro-dash', 'native', {
    beforeCollect: ({ page }) => {
      page.probeResult = whiteProbe();
    },
  });
  assert.equal(withWhite.trace.whiteScreens.length, 1);
  const tracesWhite = baseline.map((t) => (t.gameId === 'metro-dash' ? withWhite.trace : t));
  const resultWhite = buildM2PageErrorSection(tracesWhite);
  assert.equal(resultWhite.ok, true, JSON.stringify(resultWhite.errors));
  assert.equal(resultWhite.section.allZero, false);
  assert.equal(resultWhite.section.whiteScreenCount, 1);

  // Inject a crash and a pageerror.
  const withCrash = await buildFakeTrace('fruit-ninja', 'native', {
    beforeCollect: ({ page }) => { page.emit('crash'); },
  });
  const tracesCrash = baseline.map((t) => (t.gameId === 'fruit-ninja' ? withCrash.trace : t));
  const resultCrash = buildM2PageErrorSection(tracesCrash);
  assert.equal(resultCrash.section.allZero, false);
  assert.equal(resultCrash.section.crashCount, 1);

  const withPageError = await buildFakeTrace('brick-breaker', 'native', {
    beforeCollect: ({ page }) => { page.emit('pageerror', new Error('boom')); },
  });
  const tracesPageError = baseline.map((t) => (t.gameId === 'brick-breaker' ? withPageError.trace : t));
  const resultPageError = buildM2PageErrorSection(tracesPageError);
  assert.equal(resultPageError.section.allZero, false);
  assert.equal(resultPageError.section.pageErrorsTotal, 1);

  // Favicon-only 404 is excluded end-to-end -> still allZero true.
  const withFavicon = await buildFakeTrace('crossy-road', 'native', {
    beforeCollect: ({ page }) => {
      page.emit('response', { status: () => 404, url: () => 'http://127.0.0.1/crossy-road/favicon.ico' });
    },
  });
  assert.deepEqual(withFavicon.trace.http404s, []);
  assert.deepEqual(withFavicon.snapshot.diagnostics.favicon404s, ['http://127.0.0.1/crossy-road/favicon.ico']);
  const tracesFavicon = baseline.map((t) => (t.gameId === 'crossy-road' ? withFavicon.trace : t));
  const resultFavicon = buildM2PageErrorSection(tracesFavicon);
  assert.equal(resultFavicon.ok, true, JSON.stringify(resultFavicon.errors));
  assert.equal(resultFavicon.section.allZero, true);
  assert.deepEqual(resultFavicon.section.missingGames, []);
});

test('M349 end-to-end: unmeasured collector channels are absent from the trace and fail M349 measured=false (never green 0)', async () => {
  const baseline = [];
  for (const gameId of NINE) {
    const { trace } = await buildFakeTrace(gameId, 'native');
    baseline.push(trace);
  }

  // No collect(): unhandledRejections + whiteScreens are unmeasured and omitted.
  const uncollected = await buildFakeTrace('sheep-sheep', 'native', { skipCollect: true });
  assert.equal('unhandledRejections' in uncollected.trace, false);
  assert.equal('whiteScreens' in uncollected.trace, false);
  const tracesUncollected = baseline.map((t) => (t.gameId === 'sheep-sheep' ? uncollected.trace : t));
  const resultUncollected = buildM2PageErrorSection(tracesUncollected);
  assert.equal(resultUncollected.ok, true, JSON.stringify(resultUncollected.errors));
  assert.equal(resultUncollected.section.allZero, false);
  assert.deepEqual(resultUncollected.section.missingGames, ['sheep-sheep']);
  const reasonsUncollected = resultUncollected.section.missingReasons['sheep-sheep'];
  assert.ok(reasonsUncollected.includes('native:unmeasured:unhandledRejections'), JSON.stringify(reasonsUncollected));
  assert.ok(reasonsUncollected.includes('native:unmeasured:whiteScreens'), JSON.stringify(reasonsUncollected));

  // Missing context: crashes is unmeasured and omitted.
  const noContext = await buildFakeTrace('flippy-knife', 'native', { contextProvided: false });
  assert.equal('crashes' in noContext.trace, false);
  const tracesNoContext = baseline.map((t) => (t.gameId === 'flippy-knife' ? noContext.trace : t));
  const resultNoContext = buildM2PageErrorSection(tracesNoContext);
  assert.equal(resultNoContext.ok, true, JSON.stringify(resultNoContext.errors));
  assert.equal(resultNoContext.section.allZero, false);
  assert.deepEqual(resultNoContext.section.missingGames, ['flippy-knife']);
  assert.ok(resultNoContext.section.missingReasons['flippy-knife'].includes('native:unmeasured:crashes'));

  // Tainted http404s (malformed response) is omitted -> M349 flags nonFavicon404 unmeasured.
  const tainted = await buildFakeTrace('random-dice', 'native', {
    beforeCollect: ({ page }) => { page.emit('response', null); },
  });
  assert.equal('http404s' in tainted.trace, false);
  const tracesTainted = baseline.map((t) => (t.gameId === 'random-dice' ? tainted.trace : t));
  const resultTainted = buildM2PageErrorSection(tracesTainted);
  assert.equal(resultTainted.ok, true, JSON.stringify(resultTainted.errors));
  assert.equal(resultTainted.section.allZero, false);
  assert.deepEqual(resultTainted.section.missingGames, ['random-dice']);
  assert.ok(resultTainted.section.missingReasons['random-dice'].includes('native:unmeasured:nonFavicon404'));
});

// ---------------------------------------------------------------------------
// Static guard: this collector is pure Node, no browser/fs imports
// ---------------------------------------------------------------------------

test('M349 shape guard: snapshot traceChannels are schema-safe (no snake_case) and deep-frozen across all channels', async () => {
  const page = new FakePlaywrightPage();
  const context = new FakeContext();
  const collector = await attachPageErrorCollector(page, { context });
  page.emit('pageerror', new Error('boom'));
  page.emit('response', { status: () => 404, url: () => '/x/y.png' });
  page.rejections = [{ message: 'rej', name: 'Error' }];
  page.probeResult = whiteProbe();
  const snap = await collector.collect();
  assertDeepFrozen(snap);
  assertNoUnderscoreKeys(snap);
  // The raw trace channels derived from it must satisfy M349 normalizeTrace
  // with a complete arm wrapper (single game accepted? M349 requires 9 games,
  // so assert directly that each channel array is valid raw-trace shape).
  assert.equal(Array.isArray(snap.traceChannels.pageErrors), true);
  assert.equal(snap.traceChannels.pageErrors.length, 1);
  assert.equal(snap.traceChannels.http404s.length, 1);
  assert.equal(snap.traceChannels.unhandledRejections.length, 1);
  assert.equal(snap.traceChannels.whiteScreens.length, 1);
  assert.equal(typeof snap.traceChannels.whiteScreens[0].kind, 'string');
  for (const name of M2_PAGEERROR_COLLECTOR_CHANNELS) {
    const events = snap.traceChannels[name];
    assert.equal(Array.isArray(events), true, name);
    for (const item of events) {
      assert.equal(typeof item === 'string' || (item !== null && typeof item === 'object'), true, name);
    }
  }
  collector.detach();
});
