import test from 'node:test';
import assert from 'node:assert/strict';

import {
  captureSampleScreenshot,
  decodePngDataUrl,
  buildCanvasDataUrlExpression,
  DEFAULT_SCREEN_CANVAS_ID,
  DEFAULT_SCREENSHOT_WAIT_EXPRESSION,
  DEFAULT_STAGE_SETTLE_EXPRESSION,
} from '../../tools/air-sample-runner/screenshot.mjs';

// M738: the stage settle poll runs before the first capture by default. These
// M566 tests pin capture sequencing/errors exactly, so they opt out of the
// settle and keep their recorded-error counts on the capture paths alone.
const NO_SETTLE = { settleExpression: false };
import {
  buildRunnerUrl,
  buildSampleReport,
  captureSampleInChrome,
} from '../../tools/air-sample-runner/run-sample.mjs';
import {
  renderRunnerPage,
  resolveRunnerConfig,
} from '../../tools/air-sample-runner/runner-page.mjs';
import { bootSampleInPage } from '../../tools/air-sample-runner/browser-boot.mjs';
import {
  createFakeBootFactory,
  createFakeCdpFactory,
  createFakeChromeChild,
  createFakePageGlobals,
  makePassingProbe,
  makePassingSample,
} from './fixtures.mjs';

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 8, 9]);
const PNG_B64 = Buffer.from(PNG_BYTES).toString('base64');
const PNG_DATA_URL = `data:image/png;base64,${PNG_B64}`;

function createScreenshotCdp(handlers = {}) {
  const calls = [];
  let captureIndex = 0;
  const cdp = {
    calls,
    async send(method, params = {}, sessionId) {
      calls.push({ method, params, sessionId });
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression || '');
        if (typeof handlers.evaluate === 'function') return handlers.evaluate(expr, params, calls);
        if (expr.includes('requestAnimationFrame')) return { result: { value: true } };
        return { result: { value: null } };
      }
      if (method === 'Page.captureScreenshot') {
        captureIndex += 1;
        if (typeof handlers.capture === 'function') return handlers.capture(captureIndex, params);
        return { data: PNG_B64 };
      }
      return {};
    },
  };
  return cdp;
}

async function drainFakeBoot(promise, drainRaf) {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 50 && !settled; i += 1) {
    drainRaf(1000 + i);
    await new Promise((r) => setTimeout(r, 0));
  }
  return promise;
}

// ---------------------------------------------------------------------------
// Pure screenshot helpers
// ---------------------------------------------------------------------------

test('m566 screenshot: decodePngDataUrl accepts PNG data URLs and rejects other prefixes or empty payloads', () => {
  const bytes = decodePngDataUrl(PNG_DATA_URL);
  assert.ok(bytes instanceof Uint8Array);
  assert.deepEqual([...bytes], [...PNG_BYTES]);
  assert.equal(decodePngDataUrl('data:image/jpeg;base64,AAAA'), null);
  assert.equal(decodePngDataUrl('data:image/png;base64,'), null);
  assert.equal(decodePngDataUrl('not-a-data-url'), null);
  assert.equal(decodePngDataUrl(null), null);
});

test('m566 screenshot: buildCanvasDataUrlExpression targets the AIR screen canvas and toDataURL png', () => {
  const expr = buildCanvasDataUrlExpression();
  assert.ok(expr.includes(DEFAULT_SCREEN_CANVAS_ID));
  assert.ok(expr.includes('toDataURL'));
  assert.ok(expr.includes('image/png'));
  const custom = buildCanvasDataUrlExpression('other-canvas');
  assert.ok(custom.includes('other-canvas'));
});

test('m566 screenshot: captureSampleScreenshot waits double rAF then returns CDP png bytes', async () => {
  const cdp = createScreenshotCdp();
  const result = await captureSampleScreenshot(cdp, 'session-1', NO_SETTLE);
  assert.equal(result.via, 'cdp');
  assert.equal(result.attempts, 1);
  assert.deepEqual([...result.bytes], [...PNG_BYTES]);
  assert.deepEqual(result.errors, []);
  assert.equal(cdp.calls[0].method, 'Runtime.evaluate');
  assert.equal(cdp.calls[0].params.expression, DEFAULT_SCREENSHOT_WAIT_EXPRESSION);
  assert.equal(cdp.calls[0].params.awaitPromise, true);
  assert.equal(cdp.calls[0].sessionId, 'session-1');
  assert.equal(cdp.calls[1].method, 'Page.captureScreenshot');
  assert.equal(cdp.calls[1].params.format, 'png');
  assert.equal(cdp.calls[1].params.fromSurface, true);
  assert.equal(cdp.calls[1].params.captureBeyondViewport, false);
});

test('m566 screenshot: retries Page.captureScreenshot after another presented frame when data is empty', async () => {
  const cdp = createScreenshotCdp({
    capture(index) {
      return index === 1 ? { data: '' } : { data: PNG_B64 };
    },
  });
  const result = await captureSampleScreenshot(cdp, 's', NO_SETTLE);
  assert.equal(result.via, 'cdp');
  assert.equal(result.attempts, 2);
  assert.deepEqual([...result.bytes], [...PNG_BYTES]);
  const waitCalls = cdp.calls.filter((c) => c.method === 'Runtime.evaluate' && c.params.expression === DEFAULT_SCREENSHOT_WAIT_EXPRESSION);
  const captureCalls = cdp.calls.filter((c) => c.method === 'Page.captureScreenshot');
  assert.equal(waitCalls.length, 2, 'waits for presented frames before the first attempt and before the retry');
  assert.equal(captureCalls.length, 2);
  assert.match(result.errors[0], /no data/);
});

test('m566 screenshot: retries Page.captureScreenshot when the CDP call throws', async () => {
  const cdp = createScreenshotCdp({
    capture(index) {
      if (index === 1) throw new Error('Unable to capture screenshot');
      return { data: PNG_B64 };
    },
  });
  const result = await captureSampleScreenshot(cdp, 's', NO_SETTLE);
  assert.equal(result.via, 'cdp');
  assert.equal(result.attempts, 2);
  assert.deepEqual([...result.bytes], [...PNG_BYTES]);
  assert.match(result.errors[0], /Unable to capture screenshot/);
});

test('m566 screenshot: falls back to canvas toDataURL when CDP capture keeps returning empty data', async () => {
  let fallbackExpression = null;
  const cdp = createScreenshotCdp({
    capture() { return { data: '' }; },
    evaluate(expr) {
      if (expr.includes('requestAnimationFrame')) return { result: { value: true } };
      if (expr.includes('toDataURL')) {
        fallbackExpression = expr;
        return { result: { value: JSON.stringify({ ok: true, dataUrl: PNG_DATA_URL }) } };
      }
      return { result: { value: null } };
    },
  });
  const result = await captureSampleScreenshot(cdp, 's', NO_SETTLE);
  assert.equal(result.via, 'canvas-toDataURL');
  assert.equal(result.attempts, 2);
  assert.deepEqual([...result.bytes], [...PNG_BYTES]);
  assert.ok(fallbackExpression);
  assert.ok(fallbackExpression.includes(DEFAULT_SCREEN_CANVAS_ID));
  assert.equal(cdp.calls.filter((c) => c.method === 'Page.captureScreenshot').length, 2);
  assert.equal(result.errors.length, 2);
});

test('m566 screenshot: returns null bytes with recorded errors when CDP and canvas fallback both fail', async () => {
  const cdp = createScreenshotCdp({
    capture() { return { data: '' }; },
    evaluate(expr) {
      if (expr.includes('requestAnimationFrame')) return { result: { value: true } };
      if (expr.includes('toDataURL')) {
        return { result: { value: JSON.stringify({ ok: false, error: 'no-canvas' }) } };
      }
      return { result: { value: null } };
    },
  });
  const result = await captureSampleScreenshot(cdp, 's', NO_SETTLE);
  assert.equal(result.bytes, null);
  assert.equal(result.via, null);
  assert.equal(result.attempts, 2);
  assert.equal(result.errors.length, 3);
  assert.match(result.errors.join(' | '), /no-canvas/);
});

test('m566 screenshot: maxAttempts=1 and canvasFallback=false stop after a single capture attempt', async () => {
  const cdp = createScreenshotCdp({ capture: () => ({ data: '' }) });
  const result = await captureSampleScreenshot(cdp, 's', { maxAttempts: 1, canvasFallback: false, ...NO_SETTLE });
  assert.equal(result.bytes, null);
  assert.equal(result.attempts, 1);
  assert.equal(cdp.calls.filter((c) => c.method === 'Page.captureScreenshot').length, 1);
  assert.equal(cdp.calls.filter((c) => c.method === 'Runtime.evaluate').length, 1);
});

// ---------------------------------------------------------------------------
// captureSampleInChrome integration with fake CDP (no Chrome)
// ---------------------------------------------------------------------------

function createInterceptingCdpFactory(shotHandler, canvasResponse = null) {
  const base = createFakeCdpFactory({});
  return (wsUrl, opts) => {
    const client = base(wsUrl, opts);
    const originalSend = client.send;
    let shotCount = 0;
    client.send = async function send(method, params = {}, sessionId) {
      if (method === 'Page.captureScreenshot') {
        client.calls.push({ method, params, sessionId });
        shotCount += 1;
        return shotHandler(shotCount, params);
      }
      if (method === 'Runtime.evaluate' && String(params.expression || '').includes('toDataURL')) {
        client.calls.push({ method, params, sessionId });
        return canvasResponse !== null ? canvasResponse : { result: { value: null } };
      }
      return originalSend.call(this, method, params, sessionId);
    };
    return client;
  };
}

async function captureWithFakeChrome(cdpFactory) {
  const child = createFakeChromeChild();
  return captureSampleInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:0/runner?game=brick-breaker',
    timeoutMs: 5000,
    width: 1000,
    height: 900,
  }, {
    spawn: () => child,
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159.0' }) }),
    cdpFactory,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 2))),
  });
}

test('m566 screenshot: captureSampleInChrome retries an empty screenshot and returns the retried PNG bytes', async () => {
  const cdpFactory = createInterceptingCdpFactory((index) => (index === 1 ? { data: '' } : { data: PNG_B64 }));
  const result = await captureWithFakeChrome(cdpFactory);
  assert.ok(result.screenshotBytes instanceof Uint8Array);
  assert.deepEqual([...result.screenshotBytes], [...PNG_BYTES]);
  assert.equal(result.screenshot.via, 'cdp');
  assert.equal(result.screenshot.attempts, 2);
  assert.equal(result.screenshot.errors.length >= 1, true);
  const report = buildSampleReport({
    gameId: 'brick-breaker',
    sample: result.sample,
    probe: result.probe,
    screenshotBytes: result.screenshotBytes,
    screenshot: result.screenshot,
    consoleMessages: result.consoleMessages,
    pageErrors: result.pageErrors,
  }, { minFrames: 3 });
  assert.equal(report.screenshot.via, 'cdp');
  assert.equal(report.screenshot.attempts, 2);
  assert.equal(report.screenshot.errors.length >= 1, true);
});

test('m566 screenshot: captureSampleInChrome uses the canvas toDataURL fallback when CDP capture stays empty', async () => {
  const cdpFactory = createInterceptingCdpFactory(
    () => ({ data: '' }),
    { result: { value: JSON.stringify({ ok: true, dataUrl: PNG_DATA_URL }) } },
  );
  const result = await captureWithFakeChrome(cdpFactory);
  assert.ok(result.screenshotBytes instanceof Uint8Array);
  assert.deepEqual([...result.screenshotBytes], [...PNG_BYTES]);
  assert.equal(result.screenshot.via, 'canvas-toDataURL', 'fallback rescue is recorded in the capture result');
  assert.equal(result.screenshot.attempts, 2);
  assert.equal(result.screenshot.errors.length >= 2, true);
  const report = buildSampleReport({
    gameId: 'brick-breaker',
    sample: result.sample,
    probe: result.probe,
    screenshotBytes: result.screenshotBytes,
    screenshot: result.screenshot,
    consoleMessages: result.consoleMessages,
    pageErrors: result.pageErrors,
  }, { minFrames: 3 });
  assert.equal(report.screenshot.via, 'canvas-toDataURL');
  assert.equal(report.screenshot.attempts, 2);
  assert.equal(report.screenshot.errors.length >= 2, true);
});

test('m566 screenshot: captureSampleInChrome leaves screenshotBytes null and the report fails closed when every path fails', async () => {
  const cdpFactory = createInterceptingCdpFactory(() => ({ data: '' }));
  const result = await captureWithFakeChrome(cdpFactory);
  assert.equal(result.screenshotBytes, null);
  assert.equal(result.screenshot.via, null);
  assert.equal(result.screenshot.attempts, 2);
  assert.equal(result.screenshot.errors.length >= 3, true, 'both CDP attempts and the canvas fallback errors are recorded');
  const report = buildSampleReport({
    gameId: 'brick-breaker',
    sample: result.sample,
    probe: result.probe,
    screenshotBytes: result.screenshotBytes,
    screenshot: result.screenshot,
    consoleMessages: result.consoleMessages,
    pageErrors: result.pageErrors,
    timedOut: result.timedOut,
  }, { minFrames: 3 });
  assert.equal(report.pass, false);
  assert.ok(report.failedChecks.includes('screenshot'));
  assert.ok(report.reasons.some((reason) => /screenshot missing or empty/.test(reason)));
  assert.equal(report.screenshot.via, null);
  assert.equal(report.screenshot.attempts, 2);
  assert.equal(report.screenshot.errors.length >= 3, true);
});

test('m566 screenshot: buildSampleReport defaults screenshot provenance when only bytes are supplied', () => {
  const report = buildSampleReport({
    gameId: 'brick-breaker',
    sample: makePassingSample(),
    probe: makePassingProbe(),
    screenshotBytes: PNG_BYTES,
    consoleMessages: [],
    pageErrors: [],
  }, { minFrames: 1 });
  assert.equal(report.screenshot.present, true);
  assert.equal(report.screenshot.via, null);
  assert.equal(report.screenshot.attempts, 0);
  assert.deepEqual(report.screenshot.errors, []);
});

// ---------------------------------------------------------------------------
// preserveDrawingBuffer request plumbing (runner page -> browser boot -> host)
// ---------------------------------------------------------------------------

test('m566 runner-page: preserve-drawing-buffer defaults on and query can disable it', () => {
  const base = { gameId: 'brick-breaker', baseUrl: 'http://127.0.0.1:1', query: {} };
  assert.equal(resolveRunnerConfig(base).preserveDrawingBuffer, true);
  assert.equal(resolveRunnerConfig({ ...base, query: { 'preserve-drawing-buffer': '1' } }).preserveDrawingBuffer, true);
  for (const off of ['0', 'false', 'off', 'no', ' OFF ']) {
    assert.equal(
      resolveRunnerConfig({ ...base, query: { 'preserve-drawing-buffer': off } }).preserveDrawingBuffer,
      false,
      `query value ${JSON.stringify(off)} disables preserveDrawingBuffer`,
    );
  }
  const html = renderRunnerPage(base);
  assert.ok(html.includes('"preserveDrawingBuffer":true'));
  const offHtml = renderRunnerPage({ ...base, query: { 'preserve-drawing-buffer': '0' } });
  assert.ok(offHtml.includes('"preserveDrawingBuffer":false'));
});

test('m566 runner: buildRunnerUrl requests preserve-drawing-buffer=1 unless disabled', () => {
  const enabled = new URL(buildRunnerUrl('http://127.0.0.1:4321/', { gameId: 'brick-breaker', minFrames: 3, timeoutMs: 9000 }));
  assert.equal(enabled.searchParams.get('preserve-drawing-buffer'), '1');
  assert.equal(enabled.pathname, '/runner');
  const disabled = new URL(buildRunnerUrl('http://127.0.0.1:4321/', { gameId: 'brick-breaker', preserveDrawingBuffer: false }));
  assert.equal(disabled.searchParams.get('preserve-drawing-buffer'), '0');
});

test('m566 browser-boot: bootSampleInPage merges preserveDrawingBuffer into ctx attributes, keeping caller attrs', async () => {
  const { globals, drainRaf } = createFakePageGlobals();
  const createBoot = createFakeBootFactory({ frames: 5, mode: 'webgl2-3d' });
  const promise = bootSampleInPage({
    globals,
    baseUrl: 'http://127.0.0.1:9/game/boxhead/',
    createBoot,
    shaperWasmBytes: new Uint8Array([1, 2, 3]),
    preserveDrawingBuffer: true,
    bootOptions: { contextAttributes: { depth: true, antialias: false }, mode: 'webgl2-3d' },
    minFrames: 3,
    timeoutMs: 5000,
  });
  const { sample } = await drainFakeBoot(promise, drainRaf);
  assert.equal(sample.ready, true);
  assert.equal(createBoot.calls.length, 1);
  assert.deepEqual(createBoot.calls[0].options.contextAttributes, {
    depth: true,
    antialias: false,
    preserveDrawingBuffer: true,
  });
});

test('m566 browser-boot: bootSampleInPage without preserveDrawingBuffer leaves caller contextAttributes untouched', async () => {
  const { globals, drainRaf } = createFakePageGlobals();
  const createBoot = createFakeBootFactory({ frames: 5, mode: 'canvas2d' });
  const promise = bootSampleInPage({
    globals,
    baseUrl: 'http://127.0.0.1:9/game/brick-breaker/',
    createBoot,
    shaperWasmBytes: new Uint8Array([1]),
    bootOptions: { contextAttributes: { depth: true } },
    minFrames: 3,
    timeoutMs: 5000,
  });
  await drainFakeBoot(promise, drainRaf);
  assert.deepEqual(createBoot.calls[0].options.contextAttributes, { depth: true });

  const secondGlobals = createFakePageGlobals();
  const secondBoot = createFakeBootFactory({ frames: 5 });
  const secondPromise = bootSampleInPage({
    globals: secondGlobals.globals,
    baseUrl: 'http://127.0.0.1:9/game/brick-breaker/',
    createBoot: secondBoot,
    shaperWasmBytes: new Uint8Array([1]),
    preserveDrawingBuffer: true,
    minFrames: 3,
    timeoutMs: 5000,
  });
  await drainFakeBoot(secondPromise, secondGlobals.drainRaf);
  assert.deepEqual(secondBoot.calls[0].options.contextAttributes, { preserveDrawingBuffer: true });
});
