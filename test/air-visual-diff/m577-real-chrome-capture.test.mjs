import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  capturePageInChrome,
  captureOriginalScreenshot,
  captureAirSampleScreenshot,
  filterDisallowedConsoleErrors,
  parseCaptureArgs,
  resolveGameDirForVisualDiff,
  resolveGamesRootForVisualDiff,
} from '../../tools/air-visual-diff/capture.mjs';
import {
  parseCompareArgs,
  runVisualDiffCompare,
  evaluateOriginalCapture,
  evaluateAirCapture,
} from '../../tools/air-visual-diff/compare.mjs';
import {
  createFakeChromeChild,
  createFakeCdpFactory,
  createFakeSlot,
  makeFakeCaptureResult,
  makeFakeAirCaptureResult,
  makeRealChrome159NavigateSequence,
  encodePng,
  makeOriginalTiny,
} from './fixtures.mjs';

function fastDeps(overrides = {}) {
  return {
    spawn: () => createFakeChromeChild(),
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159.0.8154.113' }) }),
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    WebSocket: class FakeWebSocket {},
    ...overrides,
  };
}

test('M577 capture: real Chrome 159 sequence ignores stale about:blank load replay with old loaderId', async () => {
  // Real trace (Chrome 159): Page.setLifecycleEventsEnabled replays the
  // about:blank `load` lifecycle on the SAME main frameId after Page.navigate
  // was sent but with the previous document's loaderId. It must NOT satisfy
  // the new document's load wait.
  const seq = makeRealChrome159NavigateSequence();
  const cdpFactory = createFakeCdpFactory({
    mainFrameId: seq.frameId,
    initialLoaderId: seq.oldLoaderId,
    navigateResult: seq.navigateResult,
    navigateEvents: [
      // Old loader replay arrives AFTER Page.navigate resolved on the wire.
      { event: 'Page.lifecycleEvent', params: { frameId: seq.frameId, loaderId: seq.oldLoaderId, name: 'load', timestamp: 781752.81 } },
      { event: 'Page.frameNavigated', params: { frame: { id: seq.frameId, loaderId: seq.newLoaderId, url: 'http://127.0.0.1:49319/' }, type: 'Navigation' } },
      // No loadEventFired and no new-loader lifecycle load ever arrives.
    ],
  });
  const t0 = Date.now();
  const result = await capturePageInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:49319/',
    timeoutMs: 150,
    settleMs: 0,
  }, fastDeps({
    cdpFactory,
    // An injected sleep that resolves immediately must NOT shorten the real
    // wall-clock load budget.
    sleep: () => Promise.resolve(),
  }));
  const elapsed = Date.now() - t0;
  assert.equal(result.timedOut, true, 'stale about:blank load must not count as the new document load');
  assert.ok(elapsed >= 100, `real wall-clock timeout expected (>=100ms), got ${elapsed}ms`);
});

test('M577 capture: real Chrome 159 sequence resolves load promptly on untagged loadEventFired and matching lifecycle load', async () => {
  const seq = makeRealChrome159NavigateSequence();
  const cdpFactory = createFakeCdpFactory({
    mainFrameId: seq.frameId,
    initialLoaderId: seq.oldLoaderId,
    navigateResult: seq.navigateResult,
    navigateEvents: seq.afterNavigateEvents,
  });
  const t0 = Date.now();
  const result = await capturePageInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:49319/',
    timeoutMs: 8000,
    settleMs: 0,
  }, fastDeps({
    cdpFactory,
    sleep: () => Promise.resolve(),
  }));
  const elapsed = Date.now() - t0;
  assert.equal(result.timedOut, false);
  assert.equal(result.mainFrameId, seq.frameId);
  assert.equal(result.loaderId, seq.newLoaderId);
  assert.ok(elapsed < 1500, `load should resolve from CDP events, took ${elapsed}ms`);
  assert.ok(result.screenshotBytes && result.screenshotBytes.byteLength > 0);
});

test('M577 capture: stale about:blank lifecycle load DURING Page.navigate (before navResult loaderId) does not satisfy load', async () => {
  // Real Chrome trace: Chrome emits the about:blank load lifecycle AFTER the
  // client sends Page.navigate, and BEFORE the Page.navigate response with the
  // new loaderId arrives back over WebSocket.
  const seq = makeRealChrome159NavigateSequence();
  const cdpFactory = createFakeCdpFactory({
    mainFrameId: seq.frameId,
    initialLoaderId: seq.oldLoaderId,
    onSend: (client, method, _params, sessionId) => {
      if (method === 'Page.navigate') {
        // Stale about:blank load fires synchronously BEFORE Page.navigate resolves.
        client.emit('Page.lifecycleEvent', { frameId: seq.frameId, loaderId: seq.oldLoaderId, name: 'load', timestamp: 781752.81 }, sessionId);
        // New document's loadEventFired only arrives 60ms later.
        setTimeout(() => {
          client.emit('Page.frameNavigated', { frame: { id: seq.frameId, loaderId: seq.newLoaderId, url: 'http://127.0.0.1:49319/' } }, sessionId);
          client.emit('Page.loadEventFired', { timestamp: 781752.88 }, sessionId);
        }, 60);
      }
    },
    navigateResult: seq.navigateResult,
  });
  const t0 = Date.now();
  const result = await capturePageInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:49319/',
    timeoutMs: 2000,
    settleMs: 0,
  }, fastDeps({ cdpFactory, sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 10))) }));
  const elapsed = Date.now() - t0;
  assert.equal(result.timedOut, false);
  assert.ok(elapsed >= 45, `stale in-flight load resolved load prematurely at ${elapsed}ms (<60ms new loadEventFired)`);
});

test('M577 capture: lifecycle load arriving before Page.navigate result matches by frameId+loaderId', async () => {
  const seq = makeRealChrome159NavigateSequence({ newLoaderId: 'PRE-RESOLVED-LOADER' });
  const cdpFactory = createFakeCdpFactory({
    mainFrameId: seq.frameId,
    initialLoaderId: seq.oldLoaderId,
    onSend: (client, method, _params, sessionId) => {
      if (method === 'Page.navigate') {
        // Lifecycle load for the NEW loader arrives before Page.navigate resolves.
        client.emit('Page.lifecycleEvent', { frameId: seq.frameId, loaderId: 'PRE-RESOLVED-LOADER', name: 'load', timestamp: 1 }, sessionId);
      }
    },
    navigateResult: { frameId: seq.frameId, loaderId: 'PRE-RESOLVED-LOADER', isDownload: false },
  });
  const result = await capturePageInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:49319/',
    timeoutMs: 200,
    settleMs: 0,
  }, fastDeps({ cdpFactory, sleep: () => Promise.resolve() }));
  assert.equal(result.timedOut, false);
  assert.equal(result.loaderId, 'PRE-RESOLVED-LOADER');
});

test('M577 capture: strict session attribution ignores browser-level (undefined sessionId) and foreign-session events', async () => {
  // Custom fake CDP that forwards exact sessionIds (including undefined, i.e. browser target).
  const listeners = new Map();
  const calls = [];
  const makeClient = () => ({
    calls,
    async connect() { return this; },
    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
    },
    close() {},
    async send(method, params = {}, sessionId) {
      calls.push({ method, params, sessionId });
      const fire = (ev, p, sid) => { for (const fn of listeners.get(ev) || []) fn(p, sid); };
      if (method === 'Target.getTargets') {
        return {
          targetInfos: [
            { targetId: 'worker-1', type: 'service_worker', url: 'chrome-extension://x/sw.js' },
            { targetId: 'page-1', type: 'page', url: 'about:blank' },
          ],
        };
      }
      if (method === 'Target.attachToTarget') {
        assert.equal(params.targetId, 'page-1', 'must attach to the about:blank page target, not service_worker');
        return { sessionId: 'sess-A' };
      }
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'MAIN', loaderId: 'L-OLD', url: 'about:blank' } } };
      }
      if (method === 'Page.navigate') {
        // Browser-level loadEventFired (sessionId undefined) and foreign session
        // loadEventFired must NOT satisfy our load wait.
        fire('Page.loadEventFired', { timestamp: 10 }, undefined);
        fire('Page.loadEventFired', { timestamp: 11 }, 'sess-B');
        fire('Runtime.consoleAPICalled', { type: 'error', args: [{ value: 'foreign session error' }] }, undefined);
        fire('Runtime.consoleAPICalled', { type: 'error', args: [{ value: 'other page session error' }] }, 'sess-B');
        fire('Runtime.exceptionThrown', { exceptionDetails: { text: 'foreign session error' } }, undefined);
        setTimeout(() => {
          fire('Page.loadEventFired', { timestamp: 12 }, 'sess-A');
          fire('Log.entryAdded', { entry: { source: 'network', level: 'error', text: 'Failed to load resource: the server responded with a status of 404 (Not Found)', url: 'http://127.0.0.1:1234/favicon.ico' } }, 'sess-A');
        }, 30);
        return { frameId: 'MAIN', loaderId: 'L-NEW' };
      }
      return {};
    },
  });

  const t0 = Date.now();
  const result = await capturePageInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:1234/',
    timeoutMs: 2000,
    settleMs: 0,
  }, {
    spawn: () => createFakeChromeChild(),
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159' }) }),
    cdpFactory: () => makeClient(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    WebSocket: class FakeWebSocket {},
  });
  const elapsed = Date.now() - t0;

  assert.equal(result.timedOut, false, 'untagged load from sess-A after 30ms must resolve load');
  assert.ok(elapsed >= 25, `foreign/browser-level loads resolved the wait prematurely (${elapsed}ms)`);
  assert.equal(result.consoleMessages.length, 1, 'only our session favicon log entry recorded');
  assert.match(result.consoleMessages[0].url, /favicon\.ico/);
  assert.equal(filterDisallowedConsoleErrors(result.consoleMessages).length, 0);
  assert.deepEqual(result.pageErrors, []);
  const captureCall = calls.find((c) => c.method === 'Page.captureScreenshot');
  assert.deepEqual(captureCall.params, { format: 'png', fromSurface: true, captureBeyondViewport: false });
  assert.equal(captureCall.sessionId, 'sess-A');
  assert.ok(calls.some((c) => c.method === 'Page.bringToFront' && c.sessionId === 'sess-A'));
});

test('M577 capture: real network 404 Log.entryAdded for favicon.ico is allowlisted; other 404s fail closed with URL', async () => {
  const makeFaviconFactory = (url) => createFakeCdpFactory({
    navigateResult: { frameId: 'F1', loaderId: 'L1' },
    navigateEvents: [
      { event: 'Page.frameNavigated', params: { frame: { id: 'F1', loaderId: 'L1' } } },
      { event: 'Page.loadEventFired', params: { timestamp: 1 } },
      { event: 'Log.entryAdded', params: { entry: { source: 'network', level: 'error', text: 'Failed to load resource: the server responded with a status of 404 (Not Found)', url, networkRequestId: '123.4' } } },
    ],
  });

  const faviconResult = await captureOriginalScreenshot({
    gameId: 'brick-breaker',
    gameDir: '/fake/games/brick-breaker/site',
    existsSync: () => true,
    statSync: () => ({ isFile: () => true }),
    timeoutMs: 500,
    settleMs: 0,
  }, {
    acquireBrowserSlot: async () => createFakeSlot(),
    startOriginalSiteServer: async () => ({ url: 'http://127.0.0.1:1234', close: async () => {} }),
    captureFn: (opts) => capturePageInChrome(opts, {
      ...fastDeps({ cdpFactory: makeFaviconFactory('http://127.0.0.1:1234/favicon.ico') }),
    }),
  });
  assert.equal(faviconResult.ok, true, `favicon 404 should be allowlisted, got: ${faviconResult.error}`);
  assert.equal(faviconResult.consoleMessages.length, 1);
  assert.match(faviconResult.consoleMessages[0].text, /favicon\.ico/);

  const missingImg = await captureOriginalScreenshot({
    gameId: 'brick-breaker',
    gameDir: '/fake/games/brick-breaker/site',
    existsSync: () => true,
    statSync: () => ({ isFile: () => true }),
    timeoutMs: 500,
    settleMs: 0,
  }, {
    acquireBrowserSlot: async () => createFakeSlot(),
    startOriginalSiteServer: async () => ({ url: 'http://127.0.0.1:1234', close: async () => {} }),
    captureFn: (opts) => capturePageInChrome(opts, {
      ...fastDeps({ cdpFactory: makeFaviconFactory('http://127.0.0.1:1234/missing-sprite.png') }),
    }),
  });
  assert.equal(missingImg.ok, false);
  assert.equal(missingImg.screenshotBytes, null);
  assert.match(missingImg.error, /console errors \(1\)/);
  assert.match(missingImg.error, /missing-sprite\.png/);

  // Custom string allowlist also matches entry.url; global regex lastIndex is reset (deterministic across calls).
  const filtered = filterDisallowedConsoleErrors([
    { type: 'error', text: 'Failed to load resource: 404', url: 'http://x/analytics.js' },
  ], ['analytics.js']);
  assert.deepEqual(filtered, []);
  const globalRe = /favicon\.ico/gi;
  for (let i = 0; i < 4; i += 1) {
    assert.equal(filterDisallowedConsoleErrors([
      { type: 'error', text: 'Failed to load resource: 404' },
      { type: 'error', text: 'Failed to load resource: 404', url: 'http://x/favicon.ico' },
    ], [globalRe]).length, 1, `global regex allowlist call ${i} must stay deterministic`);
  }
});

test('M577 capture: load timeout uses real wall-clock budget and resolves promptly when load fires first', async () => {
  // With deps.sleep returning immediately, the load wait must still resolve on
  // a load event fired at 30ms (not time out immediately), and must time out
  // only after ~timeoutMs when load never fires.
  const cdpFactory = createFakeCdpFactory({
    onSend: (client, method, _params, sessionId) => {
      if (method === 'Page.navigate') {
        setTimeout(() => {
          client.emit('Page.loadEventFired', { timestamp: 2 }, sessionId);
        }, 30);
      }
    },
  });
  const t0 = Date.now();
  const res = await capturePageInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:0/',
    timeoutMs: 5000,
    settleMs: 0,
  }, fastDeps({ cdpFactory, sleep: () => Promise.resolve() }));
  assert.equal(res.timedOut, false);
  assert.ok(Date.now() - t0 < 1000, 'resolved from load event, not the 5s timeout');
});

test('M577 capture: target without sessionId on attach fails closed with partial cleanup', async () => {
  await assert.rejects(
    () => capturePageInChrome({ chromePath: 'C:/fake/chrome.exe', url: 'http://127.0.0.1:0/', timeoutMs: 500, settleMs: 0 }, {
      ...fastDeps({
        cdpFactory: () => ({
          async connect() {},
          on() {},
          close() {},
          async send(method) {
            if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'p', type: 'page', url: 'about:blank' }] };
            if (method === 'Target.attachToTarget') return {};
            return {};
          },
        }),
      }),
    }),
    (err) => {
      assert.match(err.message, /no sessionId/);
      assert.ok(err.partial);
      return true;
    },
  );
});

test('M577 paths: resolveGameDirForVisualDiff honors explicit gameDir and finds main-checkout games from worktree', () => {
  const explicit = resolveGameDirForVisualDiff({ gameDir: '/custom/game/site', gamesRoot: '/custom/games' }, 'brick-breaker');
  assert.equal(explicit.gameDir, path.resolve('/custom/game/site'));
  assert.equal(explicit.explicitGameDir, true);

  const resolved = resolveGameDirForVisualDiff({}, 'brick-breaker');
  if (fs.existsSync(resolved.gameDir)) {
    assert.ok(path.basename(resolved.gameDir) === 'site');
    assert.ok(resolved.gameDir.includes('brick-breaker'));
  }
  const gr = resolveGamesRootForVisualDiff({ gamesRoot: '/explicit/games' }, 'brick-breaker');
  assert.equal(gr, path.resolve('/explicit/games'));

  for (const badId of ['../escape', 'a/b', 'a\\b', '', '..']) {
    assert.throws(() => resolveGameDirForVisualDiff({}, badId), /gameId must match/);
    assert.throws(() => resolveGamesRootForVisualDiff({}, badId), /gameId must match/);
  }
});

test('M577 paths: missing game site fails closed before slot acquisition or Chrome launch', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm577-missing-site-'));
  try {
    let slotCalled = false;
    let captureCalled = false;
    const res = await captureOriginalScreenshot({
      gameId: 'brick-breaker',
      gamesRoot: tmp,
      timeoutMs: 1000,
    }, {
      acquireBrowserSlot: async () => { slotCalled = true; return createFakeSlot(); },
      captureFn: async () => { captureCalled = true; return makeFakeCaptureResult(); },
    });
    assert.equal(res.ok, false);
    assert.match(res.error, /original game site not found/);
    assert.equal(slotCalled, false);
    assert.equal(captureCalled, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M577 paths: compare passes the SAME resolved gameDir to original capture and AIR runner, and forwards systemFonts/fontsDir', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm577-shared-dir-'));
  try {
    const gameDir = path.join(tmp, 'custom-game-site');
    fs.mkdirSync(gameDir, { recursive: true });
    fs.writeFileSync(path.join(gameDir, 'index.html'), '<!doctype html><title>x</title>', 'utf8');
    const outDir = path.join(tmp, 'out', 'compare');
    let originalOpts = null;
    let airOpts = null;
    const result = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      gameDir,
      outDir,
      systemFonts: true,
      fontsDir: 'C:/Windows/Fonts',
    }, {
      captureOriginalFn: async (opts) => { originalOpts = opts; return makeFakeCaptureResult(); },
      runSampleFn: async (opts) => {
        airOpts = opts;
        const shotPath = opts.screenshotPath;
        const bytes = encodePng(makeOriginalTiny());
        fs.mkdirSync(path.dirname(shotPath), { recursive: true });
        fs.writeFileSync(shotPath, bytes);
        return {
          exitCode: 0,
          screenshotPath: shotPath,
          reportPath: path.join(tmp, 'out', 'air-report.json'),
          report: { pass: true, screenshot: { present: true, byteLength: bytes.byteLength } },
        };
      },
    });
    assert.equal(result.exitCode, 0, JSON.stringify(result.report.reasons));
    assert.equal(originalOpts.gameDir, path.resolve(gameDir));
    assert.equal(airOpts.gameDir, path.resolve(gameDir));
    assert.equal(airOpts.systemFonts, true);
    assert.equal(airOpts.fontsDir, 'C:/Windows/Fonts');
    assert.equal(result.report.capture.air.systemFonts, true);
    assert.equal(result.report.windowValid, false);
    assert.equal(result.report.perfClaim, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M577 capture: captureAirSampleScreenshot catches runner usage refusal and fails closed without throwing', async () => {
  const res = await captureAirSampleScreenshot({
    gameId: 'brick-breaker',
    gameDir: '/fake/games/brick-breaker/site',
    screenshotPath: path.join(os.tmpdir(), 'm577-out', 'air.png'),
    systemFonts: true,
  }, {
    runSampleFn: async (opts) => {
      assert.equal(opts.systemFonts, true);
      const err = new Error('refusing to write sample report outside an out/ directory');
      err.exitCode = 2;
      throw err;
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.exitCode, 2);
  assert.equal(res.screenshotBytes, null);
  assert.match(res.error, /air sample runner threw/);
});

test('M577 report: failure reasons are non-duplicated and preserve root cause without bogus screenshot-missing text', () => {
  const evalOrig = evaluateOriginalCapture({
    ok: false,
    screenshotBytes: null,
    timedOut: false,
    pageErrors: [],
    consoleMessages: [{ type: 'error', text: 'Failed to load resource: 404 (http://127.0.0.1/x.png)' }],
    error: 'console errors (1): Failed to load resource: 404 (http://127.0.0.1/x.png)',
  });
  assert.equal(evalOrig.bytes, null);
  assert.deepEqual(evalOrig.problems, ['console errors (1): Failed to load resource: 404 (http://127.0.0.1/x.png)']);
  assert.ok(!evalOrig.meta.error.startsWith('capture not ok:'));
  assert.ok(!evalOrig.problems.some((p) => p.includes('screenshot missing')));

  // captureOriginalScreenshot fail-closed on console errors keeps root cause clear.
  const evalAir = evaluateAirCapture({
    ok: false,
    exitCode: 1,
    screenshotBytes: null,
    report: { pass: false, reasons: ['sample not ready: not ready'] },
    error: 'air sample runner failed (exit 1)',
  });
  assert.ok(evalAir.problems.some((p) => p.includes('air sample runner failed (exit 1)')));
  assert.ok(evalAir.problems.some((p) => p.includes('sample not ready')));
});

test('M577 args: --flag=value, empty inline value, duplicate --mask and deterministic parser output', () => {
  const opts = parseCompareArgs(['--game=brick-breaker', '--system-fonts', '--mask', '1,2,3,4', '--mask=5,6,7,8', '--top-regions', '0', '--label=']);
  assert.equal(opts.gameId, 'brick-breaker');
  assert.equal(opts.systemFonts, true);
  assert.deepEqual(opts.maskRegions, ['1,2,3,4', '5,6,7,8']);
  assert.equal(opts.topRegions, 0);
  assert.equal(opts.label, '');
  assert.equal(opts.waitForExpression, undefined);

  const capOpts = parseCaptureArgs(['--game=brick-breaker', '--width=800', '--wait-for=window.__ready']);
  assert.equal(capOpts.gameId, 'brick-breaker');
  assert.equal(capOpts.width, 800);
  assert.equal(capOpts.waitForExpression, 'window.__ready');
});

test('M577 bounded memory: 5000 irrelevant CDP events do not blow up load state or console buffers and capture stays fast', async () => {
  const cdpFactory = createFakeCdpFactory({
    navigateResult: { frameId: 'MAIN', loaderId: 'L1' },
    onSend: (client, method, _params, sessionId) => {
      if (method !== 'Page.navigate') return;
      for (let i = 0; i < 2000; i += 1) {
        // Subframe lifecycle loads (must never resolve or grow unbounded arrays).
        client.emit('Page.lifecycleEvent', { frameId: 'SUBFRAME', loaderId: `L-sub-${i}`, name: 'load' }, sessionId);
        client.emit('Runtime.consoleAPICalled', { type: 'log', args: [{ value: `noise ${i}` }] }, sessionId);
      }
      setTimeout(() => client.emit('Page.loadEventFired', { timestamp: 99 }, sessionId), 10);
    },
  });
  const t0 = Date.now();
  const res = await capturePageInChrome({ chromePath: 'C:/fake/chrome.exe', url: 'http://127.0.0.1:0/', timeoutMs: 2000, settleMs: 0 }, fastDeps({ cdpFactory }));
  assert.equal(res.timedOut, false);
  assert.equal(res.consoleMessages.length, 0);
  assert.ok(Date.now() - t0 < 1500, `5000-event capture took ${Date.now() - t0}ms`);
});
