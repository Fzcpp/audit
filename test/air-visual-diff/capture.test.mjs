import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  captureOriginalScreenshot,
  capturePageInChrome,
  captureAirSampleScreenshot,
  parseCaptureArgs,
  formatCaptureHelp,
  assertVisualDiffPathAllowed,
  startOriginalSiteServer,
  resolveOriginalEntryFile,
  applyCaptureDprToChromeArgs,
} from '../../tools/air-visual-diff/capture.mjs';
import { encodePng, decodePng } from '../../tools/air-gate/png-diff.mjs';
import {
  createFakeChromeChild,
  createFakeCdpFactory,
  createFakeSlot,
  makeFakeCaptureResult,
  makeOriginalTiny,
  makePngBytes,
  makeSpecLoadEvents,
} from './fixtures.mjs';

function fastDeps(overrides = {}) {
  return {
    spawn: () => createFakeChromeChild(),
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159.0' }) }),
    cdpFactory: createFakeCdpFactory(),
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    WebSocket: class FakeWebSocket {},
    ...overrides,
  };
}

test('capture: parseCaptureArgs covers flags and rejects unknowns', () => {
  const opts = parseCaptureArgs([
    '--game', 'fruit-ninja',
    '--out', 'out/x/original.png',
    '--width', '800',
    '--height', '600',
    '--dpr', '2',
    '--timeout-ms', '1234',
    '--settle-ms', '10',
  ]);
  assert.equal(opts.gameId, 'fruit-ninja');
  assert.equal(opts.screenshotPath, 'out/x/original.png');
  assert.equal(opts.width, 800);
  assert.equal(opts.dpr, 2);
  assert.equal(opts.settleMs, 10);
  assert.throws(() => parseCaptureArgs(['--bogus']), /unknown argument/);
  assert.ok(formatCaptureHelp().includes('--game'));
});

test('capture: applyCaptureDprToChromeArgs swaps the scale factor exactly once', () => {
  const out = applyCaptureDprToChromeArgs(['--force-device-scale-factor=1', '--headless=new'], 2);
  assert.deepEqual(out.filter((a) => a.startsWith('--force-device-scale-factor=')), ['--force-device-scale-factor=2']);
});

test('capture: assertVisualDiffPathAllowed refuses reports/ (any case) and non-out paths', () => {
  assert.throws(() => assertVisualDiffPathAllowed('C:/x/reports/shot.png'), /reports/);
  assert.throws(() => assertVisualDiffPathAllowed('C:/x/REPORTS/shot.png'), /reports/);
  assert.throws(() => assertVisualDiffPathAllowed('C:/x/a/Reports/b.png'), /reports/);
  assert.throws(() => assertVisualDiffPathAllowed('C:/any-dir/shot.png'), /outside an out\/ directory/);
  assert.equal(assertVisualDiffPathAllowed('C:/x/out/shot.png').endsWith('shot.png'), true);
});

test('capture: assertVisualDiffPathAllowed refuses protected inputs (game site, audit tools/src)', () => {
  const gamesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'air-visual-diff-games-'));
  try {
    const siteDir = path.join(gamesRoot, 'brick-breaker', 'site');
    fs.mkdirSync(siteDir, { recursive: true });
    assert.throws(
      () => assertVisualDiffPathAllowed(path.join(siteDir, 'out', 'shot.png'), { gameId: 'brick-breaker', gamesRoot }),
      /overwrite|protected/,
    );
    assert.throws(
      () => assertVisualDiffPathAllowed(path.join(gamesRoot, 'other', 'out', 'shot.png'), { gameId: 'brick-breaker', gamesRoot }),
      /overwrite|protected/,
    );
  } finally {
    fs.rmSync(gamesRoot, { recursive: true, force: true });
  }
});

test('capture: capturePageInChrome drives fake CDP end-to-end (navigate → screenshot)', async () => {
  const child = createFakeChromeChild();
  const cdpFactory = createFakeCdpFactory({
    navigateResult: { frameId: 'frame-main', loaderId: 'L1' },
    navigateEvents: makeSpecLoadEvents('frame-main', 'L1'),
  });
  const result = await capturePageInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:0/',
    timeoutMs: 5000,
    settleMs: 0,
    width: 800,
    height: 600,
    dpr: 2,
  }, {
    spawn: () => child,
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159.0' }) }),
    cdpFactory,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    WebSocket: class FakeWebSocket {},
  });

  assert.ok(result.screenshotBytes && result.screenshotBytes.byteLength > 0);
  assert.equal(result.timedOut, false);
  assert.equal(result.mainFrameId, 'frame-main');
  assert.equal(result.chromeVersion, 'Chrome/159.0');
  assert.equal(result.url, 'http://127.0.0.1:0/');
  const client = cdpFactory.created[0];
  assert.equal(client.closed, true);
  const methods = client.calls.map((c) => c.method);
  assert.ok(methods.includes('Target.getTargets'));
  assert.ok(methods.includes('Page.navigate'));
  assert.ok(methods.includes('Page.captureScreenshot'));
  const emulation = client.calls.find((c) => c.method === 'Emulation.setDeviceMetricsOverride');
  assert.deepEqual(emulation.params, { width: 800, height: 600, deviceScaleFactor: 2, mobile: false });
});

test('capture: capturePageInChrome collects console/page errors through CDP events', async () => {
  const cdpFactory = createFakeCdpFactory({
    navigateResult: { frameId: 'frame-main', loaderId: 'L1' },
    // Emitted after Page.navigate resolves, like real Chrome.
    navigateEvents: [
      {
        event: 'Runtime.consoleAPICalled',
        params: { type: 'error', args: [{ value: 'synthetic console error' }] },
      },
      {
        event: 'Runtime.exceptionThrown',
        params: { exceptionDetails: { text: 'Uncaught synthetic', exception: { description: 'TypeError: synthetic boom' } } },
      },
      // Events from another session must not leak into this page's evidence.
      {
        event: 'Runtime.consoleAPICalled',
        params: { type: 'error', args: [{ value: 'other session error' }] },
        sessionId: 'other-session',
      },
      {
        event: 'Runtime.exceptionThrown',
        params: { exceptionDetails: { text: 'other', exception: { description: 'TypeError: other session' } } },
        sessionId: 'other-session',
      },
      {
        event: 'Log.entryAdded',
        params: { entry: { level: 'error', text: 'other log error' } },
        sessionId: 'other-session',
      },
      ...makeSpecLoadEvents('frame-main', 'L1'),
    ],
  });
  const result = await capturePageInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:0/',
    timeoutMs: 5000,
    settleMs: 0,
  }, {
    spawn: () => createFakeChromeChild(),
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159.0' }) }),
    cdpFactory,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    WebSocket: class FakeWebSocket {},
  });
  assert.equal(result.timedOut, false);
  assert.deepEqual(result.consoleMessages.map((m) => m.text), ['synthetic console error']);
  assert.equal(result.pageErrors.length, 1);
  assert.equal(result.pageErrors[0].text, 'TypeError: synthetic boom');
});

test('capture: capturePageInChrome preserves partial evidence when a CDP step fails', async () => {
  const failingFactory = () => {
    const client = createFakeCdpFactory()('ws://fake', {});
    const originalSend = client.send.bind(client);
    client.send = async (method, params, sessionId) => {
      if (method === 'Page.navigate') throw new Error('navigate exploded');
      return originalSend(method, params, sessionId);
    };
    return client;
  };
  await assert.rejects(
    () => capturePageInChrome({
      chromePath: 'C:/fake/chrome.exe',
      url: 'http://127.0.0.1:0/',
      timeoutMs: 5000,
      settleMs: 0,
    }, {
      spawn: () => createFakeChromeChild(),
      fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159.0' }) }),
      cdpFactory: failingFactory,
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
      WebSocket: class FakeWebSocket {},
    }),
    (err) => {
      assert.match(err.message, /navigate exploded/);
      assert.ok(err.partial && typeof err.partial === 'object');
      assert.ok(Array.isArray(err.partial.consoleMessages));
      return true;
    },
  );
});

test('capture: captureOriginalScreenshot succeeds via injected capture + slot + server fakes', async () => {
  const slot = createFakeSlot();
  let serverClosed = 0;
  const result = await captureOriginalScreenshot({
    gameId: 'brick-breaker',
    gameDir: '/fake/games/brick-breaker/site',
    width: 8,
    height: 8,
    existsSync: () => true,
    statSync: () => ({ isFile: () => true }),
    env: {},
  }, {
    acquireBrowserSlot: async () => slot,
    startOriginalSiteServer: async () => ({
      url: 'http://127.0.0.1:0',
      close: async () => { serverClosed += 1; },
    }),
    captureFn: async (opts) => {
      assert.equal(opts.url, 'http://127.0.0.1:0/');
      assert.equal(opts.width, 8);
      return makeFakeCaptureResult();
    },
  });
  assert.equal(result.ok, true);
  assert.ok(result.screenshotBytes.byteLength > 0);
  assert.equal(slot.state.released, 1);
  assert.equal(serverClosed, 1);
});

test('capture: captureOriginalScreenshot fails closed on slot refusal and missing screenshot', async () => {
  const refused = await captureOriginalScreenshot({
    gameId: 'brick-breaker',
    existsSync: () => true,
    statSync: () => ({ isFile: () => true }),
    env: {},
  }, {
    acquireBrowserSlot: async () => createFakeSlot({ ok: false, reason: 'chrome.lock exists' }),
    captureFn: async () => { throw new Error('must not be called'); },
  });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /browser-slot-guard-refused/);

  const empty = await captureOriginalScreenshot({
    gameId: 'brick-breaker',
    existsSync: () => true,
    statSync: () => ({ isFile: () => true }),
    env: {},
  }, {
    acquireBrowserSlot: async () => createFakeSlot(),
    captureFn: async () => ({ ...makeFakeCaptureResult(), screenshotBytes: new Uint8Array(0) }),
  });
  assert.equal(empty.ok, false);
  assert.match(empty.error, /screenshot missing/);
});

test('capture: captureAirSampleScreenshot reads runner screenshot bytes from disk', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'air-visual-diff-air-'));
  try {
    const shotPath = path.join(tmpDir, 'out', 'air-sample-runner', 'screenshot.png');
    fs.mkdirSync(path.dirname(shotPath), { recursive: true });
    const bytes = encodePng(makeOriginalTiny());
    fs.writeFileSync(shotPath, bytes);
    const result = await captureAirSampleScreenshot({
      gameId: 'brick-breaker',
      existsSync: () => true,
      statSync: () => ({ isFile: () => true }),
      env: {},
    }, {
      runSampleFn: async (opts) => {
        assert.equal(opts.gameId, 'brick-breaker');
        return {
          exitCode: 0,
          screenshotPath: shotPath,
          reportPath: path.join(tmpDir, 'out', 'report.json'),
          report: { pass: true, ok: true, screenshot: { present: true, byteLength: bytes.byteLength } },
        };
      },
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.screenshotBytes, bytes);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('capture: captureAirSampleScreenshot fails closed when the runner screenshot is missing', async () => {
  const result = await captureAirSampleScreenshot({
    gameId: 'brick-breaker',
  }, {
    runSampleFn: async () => ({
      exitCode: 0,
      screenshotPath: '/definitely/missing/screenshot.png',
      reportPath: '/fake/report.json',
      report: { pass: true, screenshot: { present: false } },
    }),
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /missing/);
});

test('capture: startOriginalSiteServer serves the entry and blocks traversal', async () => {
  const siteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'air-visual-diff-site-'));
  const server = await startOriginalSiteServer({ gameDir: siteDir });
  try {
    fs.writeFileSync(path.join(siteDir, 'index.html'), '<!doctype html><title>x</title>', 'utf8');
    fs.writeFileSync(path.join(siteDir, 'game.js'), 'globalThis.__x = 1;', 'utf8');
    const home = await fetch(`${server.url}/`);
    assert.equal(home.status, 200);
    assert.match(await home.text(), /title/);
    const literalIndex = await fetch(`${server.url}/index.html`);
    assert.equal(literalIndex.status, 200);
    assert.match(await literalIndex.text(), /title/);
    const script = await fetch(`${server.url}/game.js`);
    assert.equal(script.status, 200);
    assert.match(await script.text(), /__x/);
    const traversal = await fetch(`${server.url}/%2e%2e/secret.txt`);
    assert.notEqual(traversal.status, 200);
    const post = await fetch(`${server.url}/`, { method: 'POST' });
    assert.equal(post.status, 405);
  } finally {
    await server.close();
    fs.rmSync(siteDir, { recursive: true, force: true });
  }
});

test('capture: startOriginalSiteServer serves /index.html literally and resolves directory root via entry file', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'air-visual-diff-index-'));
  const gameDir = path.join(root, 'brick-breaker', 'site');
  fs.mkdirSync(gameDir, { recursive: true });
  fs.writeFileSync(path.join(root, 'brick-breaker', 'lowpoly.json'), JSON.stringify({ entry: 'game.html' }), 'utf8');
  fs.writeFileSync(path.join(gameDir, 'game.html'), '<!doctype html><title>GAME-ENTRY</title>', 'utf8');
  fs.writeFileSync(path.join(gameDir, 'index.html'), '<!doctype html><title>LITERAL-INDEX</title>', 'utf8');
  // Explicit entryFile forces the entry to game.html while /index.html stays literal.
  const server = await startOriginalSiteServer({ gameDir, entryFile: path.join(gameDir, 'game.html') });
  try {
    const rootRes = await fetch(`${server.url}/`);
    assert.equal(rootRes.status, 200);
    assert.match(await rootRes.text(), /GAME-ENTRY/);
    const indexRes = await fetch(`${server.url}/index.html`);
    assert.equal(indexRes.status, 200);
    assert.match(await indexRes.text(), /LITERAL-INDEX/);
  } finally {
    await server.close();
  }
  fs.rmSync(path.join(gameDir, 'index.html'));
  const server2 = await startOriginalSiteServer({ gameDir });
  try {
    const indexRes = await fetch(`${server2.url}/index.html`);
    assert.equal(indexRes.status, 404);
    const rootRes = await fetch(`${server2.url}/`);
    assert.equal(rootRes.status, 200);
    assert.match(await rootRes.text(), /GAME-ENTRY/);
  } finally {
    await server2.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('capture: resolveOriginalEntryFile prefers index.html, then lowpoly entry, then game.html', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'air-visual-diff-entry-'));
  try {
    const gameDir = path.join(root, 'brick-breaker', 'site');
    fs.mkdirSync(gameDir, { recursive: true });
    fs.writeFileSync(path.join(root, 'brick-breaker', 'lowpoly.json'), JSON.stringify({ entry: 'game.html' }), 'utf8');
    fs.writeFileSync(path.join(gameDir, 'game.html'), '<html></html>', 'utf8');
    assert.equal(resolveOriginalEntryFile(gameDir), path.join(gameDir, 'game.html'));
    fs.writeFileSync(path.join(gameDir, 'index.html'), '<html></html>', 'utf8');
    assert.equal(resolveOriginalEntryFile(gameDir), path.join(gameDir, 'index.html'));
    fs.rmSync(path.join(gameDir, 'index.html'));
    fs.rmSync(path.join(gameDir, 'game.html'));
    assert.equal(resolveOriginalEntryFile(gameDir), path.join(gameDir, 'index.html'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('capture: capturePageInChrome rejects Page.navigate errorText instead of screenshotting an error page', async () => {
  const cdpFactory = createFakeCdpFactory({
    navigateResult: { frameId: 'frame-main', errorText: 'net::ERR_CONNECTION_REFUSED' },
  });
  await assert.rejects(
    () => capturePageInChrome({
      chromePath: 'C:/fake/chrome.exe',
      url: 'http://127.0.0.1:9/',
      timeoutMs: 5000,
      settleMs: 0,
    }, fastDeps({ cdpFactory })),
    (err) => {
      assert.match(err.message, /net::ERR_CONNECTION_REFUSED/);
      assert.equal(err.code, 'NAVIGATION_ERROR');
      assert.ok(err.partial && typeof err.partial === 'object');
      return true;
    },
  );
});

test('capture: captureOriginalScreenshot fails closed on Page.navigate errorText through real capturePageInChrome', async () => {
  const cdpFactory = createFakeCdpFactory({
    navigateResult: { frameId: 'frame-main', errorText: 'net::ERR_CONNECTION_REFUSED' },
  });
  const result = await captureOriginalScreenshot({
    gameId: 'brick-breaker',
    gameDir: '/fake/games/brick-breaker/site',
    width: 8,
    height: 8,
    existsSync: () => true,
    statSync: () => ({ isFile: () => true }),
    env: {},
  }, {
    acquireBrowserSlot: async () => createFakeSlot(),
    startOriginalSiteServer: async () => ({ url: 'http://127.0.0.1:0', close: async () => {} }),
    captureFn: (opts) => capturePageInChrome(opts, {
      spawn: () => createFakeChromeChild(),
      fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159.0' }) }),
      cdpFactory,
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
      WebSocket: class FakeWebSocket {},
    }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.screenshotBytes, null);
  assert.match(result.error, /navigation failed: net::ERR_CONNECTION_REFUSED/);
});

test('capture: capturePageInChrome attributes load events to this page session and main frame', async () => {
  // Sub-frame lifecycle loads, sub-frame frameNavigated and other-session
  // loadEventFired must not satisfy the main-frame wait (post-navigate,
  // spec-shaped payloads).
  const cdpFactory = createFakeCdpFactory({
    navigateResult: { frameId: 'frame-main', loaderId: 'L1' },
    navigateEvents: [
      { event: 'Page.frameNavigated', params: { frame: { id: 'frame-child', parentId: 'frame-main', loaderId: 'L2' } } },
      { event: 'Page.lifecycleEvent', params: { frameId: 'frame-child', loaderId: 'L2', name: 'load', timestamp: 1 } },
      { event: 'Page.loadEventFired', params: { timestamp: 1 }, sessionId: 'other-session' },
    ],
  });
  const result = await capturePageInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:0/',
    timeoutMs: 200,
    settleMs: 0,
  }, fastDeps({ cdpFactory }));
  assert.equal(result.timedOut, true);
  assert.equal(result.mainFrameId, 'frame-main');

  // Spec-shaped Page.loadEventFired ({ timestamp } only, no frameId — emitted
  // after Page.navigate resolves and Page.frameNavigated) resolves promptly.
  const cdpFactory2 = createFakeCdpFactory({
    navigateResult: { frameId: 'frame-main', loaderId: 'L1' },
    navigateEvents: makeSpecLoadEvents('frame-main', 'L1'),
  });
  const result2 = await capturePageInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:0/',
    timeoutMs: 200,
    settleMs: 0,
  }, fastDeps({ cdpFactory: cdpFactory2 }));
  assert.equal(result2.timedOut, false);
  assert.equal(result2.mainFrameId, 'frame-main');
  assert.ok(result2.screenshotBytes && result2.screenshotBytes.byteLength > 0);

  // Frame-tagged main-frame Page.lifecycleEvent name=load also resolves,
  // including when it arrives before the navigate result supplies frameId;
  // a sub-frame lifecycle load emitted first is ignored.
  const cdpFactory3 = createFakeCdpFactory({
    navigateResult: { frameId: 'frame-main', loaderId: 'L1' },
    onSend: (client, method, params, sessionId) => {
      if (method === 'Page.navigate') {
        client.emit('Page.lifecycleEvent', { frameId: 'frame-child', name: 'load' }, sessionId);
        client.emit('Page.lifecycleEvent', { frameId: 'frame-main', name: 'load' }, sessionId);
      }
    },
  });
  const result3 = await capturePageInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:0/',
    timeoutMs: 200,
    settleMs: 0,
  }, fastDeps({ cdpFactory: cdpFactory3 }));
  assert.equal(result3.timedOut, false);
  assert.equal(result3.mainFrameId, 'frame-main');
});

test('capture: captureOriginalScreenshot resolves on spec-shaped post-navigate loadEventFired without frameId', async () => {
  const cdpFactory = createFakeCdpFactory({
    navigateResult: { frameId: 'FRAME1', loaderId: 'L1' },
    // Real Chrome ordering: navigate result -> frameNavigated -> loadEventFired
    // with only { timestamp } (CDP loadEventFired has no frameId parameter).
    navigateEvents: makeSpecLoadEvents('FRAME1', 'L1'),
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
    captureFn: (opts) => capturePageInChrome(opts, {
      spawn: () => createFakeChromeChild(),
      fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159.0' }) }),
      cdpFactory,
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
      WebSocket: class FakeWebSocket {},
    }),
  });
  assert.equal(result.ok, true);
  assert.equal(result.timedOut, false);
  assert.equal(result.error, null);
  assert.ok(result.screenshotBytes && result.screenshotBytes.byteLength > 0);
  assert.equal(cdpFactory.created[0].calls.some((c) => c.method === 'Page.captureScreenshot'), true);
});

test('capture: capturePageInChrome ignores load events fired before navigation starts', async () => {
  const cdpFactory = createFakeCdpFactory({
    onSend: (client, method) => {
      if (method === 'Emulation.setDeviceMetricsOverride') {
        client.emit('Page.loadEventFired', { timestamp: 1 }, 'fake-session-1');
      }
    },
  });
  const result = await capturePageInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:0/',
    timeoutMs: 200,
    settleMs: 0,
  }, fastDeps({ cdpFactory }));
  assert.equal(result.timedOut, true);
});

test('capture: captureOriginalScreenshot fails closed on page errors, timeout, console errors, or capture not ok', async () => {
  const base = {
    gameId: 'brick-breaker',
    gameDir: '/fake/games/brick-breaker/site',
    width: 8,
    height: 8,
    existsSync: () => true,
    statSync: () => ({ isFile: () => true }),
    env: {},
  };
  const fakeDepsFor = (captureResult) => ({
    acquireBrowserSlot: async () => createFakeSlot(),
    startOriginalSiteServer: async () => ({ url: 'http://127.0.0.1:0', close: async () => {} }),
    captureFn: async () => captureResult,
  });

  const pageErrors = await captureOriginalScreenshot(base, fakeDepsFor({
    ...makeFakeCaptureResult(),
    pageErrors: [{ text: 'TypeError: boom' }],
  }));
  assert.equal(pageErrors.ok, false);
  assert.equal(pageErrors.screenshotBytes, null);
  assert.match(pageErrors.error, /page errors/);
  assert.equal(pageErrors.pageErrors.length, 1);

  const timedOut = await captureOriginalScreenshot(base, fakeDepsFor({
    ...makeFakeCaptureResult(),
    timedOut: true,
  }));
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.screenshotBytes, null);
  assert.match(timedOut.error, /timed out/);
  assert.equal(timedOut.timedOut, true);

  const consoleError = await captureOriginalScreenshot(base, fakeDepsFor({
    ...makeFakeCaptureResult(),
    consoleMessages: [{ type: 'error', text: 'Uncaught ReferenceError: nope' }],
  }));
  assert.equal(consoleError.ok, false);
  assert.equal(consoleError.screenshotBytes, null);
  assert.match(consoleError.error, /console errors/);

  const allowlisted = await captureOriginalScreenshot(base, fakeDepsFor({
    ...makeFakeCaptureResult(),
    consoleMessages: [{ type: 'error', text: 'Failed to load resource: 404 favicon.ico' }],
  }));
  assert.equal(allowlisted.ok, true);

  const notOk = await captureOriginalScreenshot(base, fakeDepsFor({
    ...makeFakeCaptureResult(),
    ok: false,
    error: 'CDP crashed mid-way',
  }));
  assert.equal(notOk.ok, false);
  assert.equal(notOk.screenshotBytes, null);
  assert.match(notOk.error, /CDP crashed mid-way/);
});

test('capture: captureAirSampleScreenshot deletes stale screenshot and rejects failed runs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'air-visual-diff-air-'));
  try {
    const shotPath = path.join(tmpDir, 'out', 'air', 'air.png');
    const reportPath = path.join(tmpDir, 'out', 'air', 'report.json');
    fs.mkdirSync(path.dirname(shotPath), { recursive: true });
    const staleBytes = makePngBytes(8, 8, () => [255, 0, 255, 255]);
    fs.writeFileSync(shotPath, staleBytes);

    const refused = await captureAirSampleScreenshot({
      gameId: 'brick-breaker',
      screenshotPath: shotPath,
    }, {
      runSampleFn: async () => ({
        exitCode: 1,
        screenshotPath: shotPath,
        reportPath,
        report: { pass: false, screenshot: { present: false, byteLength: 0 } },
      }),
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.screenshotBytes, null);
    assert.match(refused.error, /exit 1/);
    // Stale bytes from an earlier run were removed before the runner started.
    assert.equal(fs.existsSync(shotPath), false);

    const bytes = encodePng(makeOriginalTiny());
    const passFalse = await captureAirSampleScreenshot({
      gameId: 'brick-breaker',
      screenshotPath: shotPath,
    }, {
      runSampleFn: async () => {
        fs.writeFileSync(shotPath, bytes);
        return {
          exitCode: 0,
          screenshotPath: shotPath,
          reportPath,
          report: { pass: false, screenshot: { present: true, byteLength: bytes.byteLength } },
        };
      },
    });
    assert.equal(passFalse.ok, false);
    assert.equal(passFalse.screenshotBytes, null);
    assert.match(passFalse.error, /pass !== true/);

    const mismatch = await captureAirSampleScreenshot({
      gameId: 'brick-breaker',
      screenshotPath: shotPath,
    }, {
      runSampleFn: async () => {
        fs.writeFileSync(shotPath, bytes);
        return {
          exitCode: 0,
          screenshotPath: shotPath,
          reportPath,
          report: { pass: true, screenshot: { present: true, byteLength: bytes.byteLength + 7 } },
        };
      },
    });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.screenshotBytes, null);
    assert.match(mismatch.error, /byteLength mismatch/);

    const otherShot = path.join(tmpDir, 'out', 'air', 'other.png');
    fs.writeFileSync(otherShot, bytes);
    const wrongPath = await captureAirSampleScreenshot({
      gameId: 'brick-breaker',
      screenshotPath: shotPath,
    }, {
      runSampleFn: async () => ({
        exitCode: 0,
        screenshotPath: otherShot,
        reportPath,
        report: { pass: true, screenshot: { present: true, byteLength: bytes.byteLength } },
      }),
    });
    assert.equal(wrongPath.ok, false);
    assert.equal(wrongPath.screenshotBytes, null);
    assert.match(wrongPath.error, /path mismatch/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('capture: capturePageInChrome returns the exact screenshot bytes served by CDP', async () => {
  const customBytes = makePngBytes(8, 8, (x, y) => [x * 8, y * 8, 77, 255]);
  const cdpFactory = createFakeCdpFactory({
    screenshotBytes: customBytes,
    navigateResult: { frameId: 'frame-main', loaderId: 'L1' },
    navigateEvents: makeSpecLoadEvents('frame-main', 'L1'),
  });
  const result = await capturePageInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:0/',
    timeoutMs: 5000,
    settleMs: 0,
  }, fastDeps({ cdpFactory }));
  assert.equal(result.ok, true);
  assert.equal(result.timedOut, false);
  assert.deepEqual(result.screenshotBytes, customBytes);
  const decoded = decodePng(result.screenshotBytes);
  assert.equal(decoded.width, 8);
  // Pixel (1,1) encodes [8, 8, 77, 255].
  const at = (1 * 8 + 1) * 4;
  assert.equal(decoded.data[at], 8);
  assert.equal(decoded.data[at + 2], 77);
});

test('capture: captureAirSampleScreenshot forwards caller timeout budgets to the runner', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'air-visual-diff-air-'));
  try {
    const shotPath = path.join(tmpDir, 'out', 'air-sample-runner', 'screenshot.png');
    fs.mkdirSync(path.dirname(shotPath), { recursive: true });
    const bytes = encodePng(makeOriginalTiny());
    fs.writeFileSync(shotPath, bytes);
    let seenOpts = null;
    const result = await captureAirSampleScreenshot({
      gameId: 'brick-breaker',
      timeoutMs: 123456,
      stepsTimeoutMs: 7777,
      cdpTimeoutMs: 4242,
      existsSync: () => true,
      statSync: () => ({ isFile: () => true }),
      env: {},
    }, {
      runSampleFn: async (opts) => {
        seenOpts = opts;
        return {
          exitCode: 0,
          screenshotPath: shotPath,
          reportPath: path.join(tmpDir, 'out', 'report.json'),
          report: { pass: true, ok: true, screenshot: { present: true, byteLength: bytes.byteLength } },
        };
      },
    });
    assert.equal(result.ok, true);
    assert.equal(seenOpts.timeoutMs, 123456);
    assert.equal(seenOpts.stepsTimeoutMs, 7777);
    assert.equal(seenOpts.cdpTimeoutMs, 4242);

    // Absent budgets stay absent (runner defaults unchanged).
    let seenDefault = null;
    await captureAirSampleScreenshot({
      gameId: 'brick-breaker',
      existsSync: () => true,
      statSync: () => ({ isFile: () => true }),
      env: {},
    }, {
      runSampleFn: async (opts) => {
        seenDefault = opts;
        return {
          exitCode: 0,
          screenshotPath: shotPath,
          reportPath: path.join(tmpDir, 'out', 'report.json'),
          report: { pass: true, ok: true, screenshot: { present: true, byteLength: bytes.byteLength } },
        };
      },
    });
    assert.equal('timeoutMs' in seenDefault, false);
    assert.equal('stepsTimeoutMs' in seenDefault, false);
    assert.equal('cdpTimeoutMs' in seenDefault, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('capture: captureAirSampleScreenshot preserves err.partial diagnostics from a throwing runner', async () => {
  const thrown = new Error('chrome died mid-boot');
  thrown.partial = {
    sample: { ready: false, frameCount: 2 },
    probe: { canvasCount: 1 },
    consoleMessages: [{ type: 'error', text: 'boom' }],
    pageErrors: [],
    stderrTail: 'DevTools listening boom tail',
    timedOut: true,
  };
  const result = await captureAirSampleScreenshot({
    gameId: 'brick-breaker',
  }, {
    runSampleFn: async () => { throw thrown; },
  });
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 1);
  assert.match(result.error, /chrome died mid-boot/);
  assert.deepEqual(result.partial, thrown.partial);
  assert.equal(result.stderrTail, 'DevTools listening boom tail');
  assert.equal(result.partial.sample.frameCount, 2);
});

test('capture: captureOriginalScreenshot preserves partial stderrTail on capture throw', async () => {
  const thrown = new Error('navigation failed: net::ERR');
  thrown.code = 'NAVIGATION_ERROR';
  thrown.partial = {
    url: 'http://127.0.0.1:0/',
    consoleMessages: [],
    pageErrors: [{ text: 'early boom' }],
    stderrTail: 'nav failure tail',
    timedOut: false,
  };
  const result = await captureOriginalScreenshot({
    gameId: 'brick-breaker',
    gameDir: '/fake/games/brick-breaker/site',
    existsSync: () => true,
    statSync: () => ({ isFile: () => true }),
    env: {},
  }, {
    acquireBrowserSlot: async () => createFakeSlot(),
    startOriginalSiteServer: async () => ({ url: 'http://127.0.0.1:0', close: async () => {} }),
    captureFn: async () => { throw thrown; },
  });
  assert.equal(result.ok, false);
  assert.equal(result.screenshotBytes, null);
  assert.equal(result.stderrTail, 'nav failure tail');
  assert.deepEqual(result.partial, thrown.partial);
  assert.equal(result.pageErrors.length, 1);
});
