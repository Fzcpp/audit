import test from 'node:test';
import assert from 'node:assert/strict';

import {
  capturePageInChrome,
  captureOriginalScreenshot,
  derivePageLoadWaitMs,
  DEFAULT_CAPTURE_TIMEOUT_MS,
} from '../../tools/air-visual-diff/capture.mjs';
import {
  createFakeChromeChild,
  createFakeCdpFactory,
  createFakeSlot,
  makeSpecLoadEvents,
} from './fixtures.mjs';

function fastDeps(overrides = {}) {
  return {
    spawn: () => createFakeChromeChild(),
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159.0' }) }),
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    WebSocket: class FakeWebSocket {},
    ...overrides,
  };
}

test('M892 derivePageLoadWaitMs: caller timeoutMs passes through unchanged (no 10s cap)', () => {
  // Regression pin for the M875 failure: --timeout-ms 120000 used to be capped
  // to min(120000, 10000) = 10000 and spuriously fail closed.
  assert.equal(derivePageLoadWaitMs(120000), 120000);
  assert.equal(derivePageLoadWaitMs(10001), 10001);
  assert.equal(derivePageLoadWaitMs(10000), 10000);
  assert.equal(derivePageLoadWaitMs(30000), 30000);
  assert.equal(derivePageLoadWaitMs(1), 1);
  assert.equal(derivePageLoadWaitMs(200), 200);
});

test('M892 derivePageLoadWaitMs: invalid input falls back to the default budget', () => {
  assert.equal(derivePageLoadWaitMs(undefined), DEFAULT_CAPTURE_TIMEOUT_MS);
  assert.equal(derivePageLoadWaitMs(null), DEFAULT_CAPTURE_TIMEOUT_MS);
  assert.equal(derivePageLoadWaitMs(0), DEFAULT_CAPTURE_TIMEOUT_MS);
  assert.equal(derivePageLoadWaitMs(-5), DEFAULT_CAPTURE_TIMEOUT_MS);
  assert.equal(derivePageLoadWaitMs(1.5), DEFAULT_CAPTURE_TIMEOUT_MS);
  assert.equal(derivePageLoadWaitMs('nope'), DEFAULT_CAPTURE_TIMEOUT_MS);
  assert.equal(derivePageLoadWaitMs(NaN), DEFAULT_CAPTURE_TIMEOUT_MS);
  assert.equal(derivePageLoadWaitMs(undefined, 7777), 7777);
  assert.equal(derivePageLoadWaitMs('bad', 7777), 7777);
  assert.equal(derivePageLoadWaitMs('bad', 'also-bad'), DEFAULT_CAPTURE_TIMEOUT_MS);
  assert.equal(derivePageLoadWaitMs(4242, 7777), 4242);
});

test('M892 capture: load signal arriving after the old 10s cap still resolves when timeoutMs is larger', async () => {
  // The wall-clock load wait must honour the caller's budget: a load event
  // fired at ~150ms (well past a small caller budget would-be cap in the old
  // min(timeoutMs,10000) world, but here the caller asks for 5000ms) resolves
  // without timing out. (A real >10s wait is not exercised; the derivation
  // pin above covers the 120000ms case deterministically.)
  const cdpFactory = createFakeCdpFactory({
    navigateResult: { frameId: 'frame-main', loaderId: 'L1' },
    onSend: (client, method, _params, sessionId) => {
      if (method === 'Page.navigate') {
        setTimeout(() => {
          client.emit('Page.frameNavigated', { frame: { id: 'frame-main', loaderId: 'L1', url: 'http://127.0.0.1:0/' } }, sessionId);
          client.emit('Page.loadEventFired', { timestamp: 1 }, sessionId);
        }, 150);
      }
    },
  });
  const t0 = Date.now();
  const result = await capturePageInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:0/',
    timeoutMs: 5000,
    settleMs: 0,
  }, fastDeps({ cdpFactory, sleep: () => Promise.resolve() }));
  const elapsed = Date.now() - t0;
  assert.equal(result.timedOut, false);
  assert.ok(elapsed >= 140, `load at 150ms must be awaited, got ${elapsed}ms`);
  assert.ok(result.screenshotBytes && result.screenshotBytes.byteLength > 0);
});

test('M892 capture: missing load still fails closed once the caller budget expires', async () => {
  const cdpFactory = createFakeCdpFactory({
    navigateResult: { frameId: 'frame-main', loaderId: 'L1' },
    // No load events at all: the wait must expire at the caller budget
    // (300ms here) and report timedOut rather than hang or silently succeed.
    navigateEvents: [],
  });
  const t0 = Date.now();
  const result = await capturePageInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:0/',
    timeoutMs: 300,
    settleMs: 0,
  }, fastDeps({ cdpFactory, sleep: () => Promise.resolve() }));
  const elapsed = Date.now() - t0;
  assert.equal(result.timedOut, true);
  assert.ok(elapsed >= 250, `caller budget of 300ms must be honoured before failing closed, got ${elapsed}ms`);
});

test('M892 captureOriginalScreenshot: slow-but-in-budget load succeeds end-to-end (fail-closed preserved)', async () => {
  // Same slow load through the original-capture wrapper: with the caller
  // budget honoured, the capture succeeds; the wrapper's fail-closed logic
  // (timedOut → ok:false) is untouched by this change.
  const cdpFactory = createFakeCdpFactory({
    navigateResult: { frameId: 'FRAME1', loaderId: 'L1' },
    onSend: (client, method, _params, sessionId) => {
      if (method === 'Page.navigate') {
        setTimeout(() => {
          client.emit('Page.frameNavigated', { frame: { id: 'FRAME1', loaderId: 'L1', url: 'http://127.0.0.1:0/' } }, sessionId);
          client.emit('Page.loadEventFired', { timestamp: 1 }, sessionId);
        }, 120);
      }
    },
  });
  const result = await captureOriginalScreenshot({
    gameId: 'brick-breaker',
    gameDir: '/fake/games/brick-breaker/site',
    width: 8,
    height: 8,
    timeoutMs: 5000,
    settleMs: 0,
    existsSync: () => true,
    statSync: () => ({ isFile: () => true }),
    env: {},
  }, {
    acquireBrowserSlot: async () => createFakeSlot(),
    startOriginalSiteServer: async () => ({ url: 'http://127.0.0.1:0', close: async () => {} }),
    captureFn: (opts) => capturePageInChrome(opts, fastDeps({
      cdpFactory,
      sleep: () => Promise.resolve(),
    })),
  });
  assert.equal(result.ok, true, result.error || 'expected ok');
  assert.equal(result.timedOut, false);
  assert.ok(result.screenshotBytes && result.screenshotBytes.byteLength > 0);
});

test('M892 capture: prompt load still resolves promptly (no regression on the fast path)', async () => {
  const cdpFactory = createFakeCdpFactory({
    navigateResult: { frameId: 'frame-main', loaderId: 'L1' },
    navigateEvents: makeSpecLoadEvents('frame-main', 'L1'),
  });
  const t0 = Date.now();
  const result = await capturePageInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:0/',
    timeoutMs: 120000,
    settleMs: 0,
  }, fastDeps({ cdpFactory, sleep: () => Promise.resolve() }));
  assert.equal(result.timedOut, false);
  assert.ok(Date.now() - t0 < 1000, 'prompt load must not wait out the 120s budget');
  assert.ok(result.screenshotBytes && result.screenshotBytes.byteLength > 0);
});
