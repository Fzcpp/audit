import test from 'node:test';
import assert from 'node:assert/strict';

import { createBrowserHost } from '../../src/air-platform/browser-host.mjs';
import { createGlyphRasterizer } from '../../src/air-platform/browser-glyph-rasterizer.mjs';
import { createFake2dContext, createFakeEnv, createMockGl } from './helpers.mjs';

const FONT = { family: 'Noto Sans SC', weight: 400, sizePx: 16, style: 'normal' };

function bareEnv(wx) {
  // No document/window/fetch/rAF/ResizeObserver/createImageBitmap — a wx-style host
  // where only the wx surface and a screen-canvas factory exist.
  return { wx };
}

test('M619 requestFrame/cancelFrame fall back to wx.requestAnimationFrame when globals are absent', () => {
  const rafCalls = [];
  const cafCalls = [];
  const wx = {
    requestAnimationFrame(cb) { rafCalls.push(cb); return 42; },
    cancelAnimationFrame(id) { cafCalls.push(id); },
  };
  const host = createBrowserHost(bareEnv(wx));
  let seen = null;
  const id = host.requestFrame((ts) => { seen = ts; });
  assert.equal(id, 42);
  assert.equal(rafCalls.length, 1);
  rafCalls[0](16.7);
  assert.equal(seen, 16.7);
  host.cancelFrame(42);
  assert.deepEqual(cafCalls, [42]);
});

test('M619 browser rAF still wins over wx rAF when both exist', () => {
  const env = createFakeEnv();
  let wxRafCalls = 0;
  env.wx = {
    requestAnimationFrame() { wxRafCalls += 1; return 999; },
    cancelAnimationFrame() { wxRafCalls += 100; },
  };
  const host = createBrowserHost(env);
  const id = host.requestFrame(() => {});
  assert.equal(id, 10);
  assert.equal(wxRafCalls, 0);
  host.cancelFrame(id);
  assert.equal(wxRafCalls, 0);
});

test('M619 getViewport uses wx.getWindowInfo then getSystemInfoSync and fails closed on wx info errors', () => {
  const hostA = createBrowserHost(bareEnv({
    getWindowInfo: () => ({ windowWidth: 390, windowHeight: 844, pixelRatio: 3 }),
  }));
  assert.deepEqual(hostA.getViewport(), { width: 390, height: 844, dpr: 3 });

  const hostB = createBrowserHost(bareEnv({
    getSystemInfoSync: () => ({ windowWidth: 375, windowHeight: 812, pixelRatio: 2 }),
  }));
  assert.deepEqual(hostB.getViewport(), { width: 375, height: 812, dpr: 2 });

  const cause = new Error('no info');
  let legacyInfoCalls = 0;
  const hostC = createBrowserHost(bareEnv({
    getWindowInfo() { throw cause; },
    getSystemInfoSync() {
      legacyInfoCalls += 1;
      return { windowWidth: 375, windowHeight: 812, pixelRatio: 2 };
    },
  }));
  assert.throws(
    () => hostC.getViewport(),
    (err) => err instanceof Error
      && err.code === 'BROWSER_HOST_VIEWPORT_INFO_FAILED'
      && err.cause === cause
      && err.cause.message === 'no info',
  );
  assert.equal(legacyInfoCalls, 0, 'getSystemInfoSync fallback must not run after getWindowInfo throws');
});

test('M619 getViewport keeps browser innerWidth when window exists (wx info ignored)', () => {
  const env = createFakeEnv();
  env.wx = { getWindowInfo: () => ({ windowWidth: 1, windowHeight: 1, pixelRatio: 9 }) };
  assert.deepEqual(createBrowserHost(env).getViewport(), { width: 800, height: 600, dpr: 2 });
});

test('M619 fetchBytes reads package files via wx filesystem when env.fetch is absent', async () => {
  const wx = {
    getFileSystemManager: () => ({
      readFileSync(path) {
        assert.equal(path, 'pkg.bin');
        return new Uint8Array([5, 6, 7]).buffer;
      },
    }),
  };
  const bytes = await createBrowserHost(bareEnv(wx)).fetchBytes('pkg.bin');
  assert.deepEqual([...bytes], [5, 6, 7]);

  const missing = await createBrowserHost(bareEnv({
    getFileSystemManager: () => ({ readFileSync() { throw new Error('no such file'); } }),
  })).fetchBytes('pkg.bin').catch((e) => e);
  assert.match(missing.message, /fetch failed for pkg\.bin: no such file/);

  // Still fail-fast when neither fetch nor wx filesystem exists.
  await assert.rejects(() => createBrowserHost(bareEnv({})).fetchBytes('pkg.bin'), /requires env\.fetch/);
});

test('M619 decodeImage(url) decodes via wx.createImage when createImageBitmap is absent', async () => {
  const seenSrc = [];
  const wx = {
    createImage() {
      const img = { width: 0, height: 0, _src: '' };
      Object.defineProperty(img, 'src', {
        get() { return this._src; },
        set(v) {
          seenSrc.push(v);
          this._src = v;
          this.width = 48;
          this.height = 24;
          queueMicrotask(() => { if (typeof this.onload === 'function') this.onload({ type: 'load' }); });
        },
      });
      return img;
    },
  };
  const decoded = await createBrowserHost(bareEnv(wx)).decodeImage('/hero.png');
  assert.equal(decoded.width, 48);
  assert.equal(decoded.height, 24);
  assert.deepEqual(seenSrc, ['hero.png']);
});

test('M619 decodeImage(url) rejects when wx.createImage errors, and binary input still fails fast', async () => {
  const wxErr = {
    createImage() {
      const img = {};
      Object.defineProperty(img, 'src', {
        set() { queueMicrotask(() => { if (typeof this.onerror === 'function') this.onerror({ type: 'error' }); }); },
      });
      return img;
    },
  };
  await assert.rejects(
    () => createBrowserHost(bareEnv(wxErr)).decodeImage('gone.png'),
    /wx\.createImage failed for gone\.png/,
  );
  await assert.rejects(
    () => createBrowserHost(bareEnv(wxErr)).decodeImage(new Uint8Array([1, 2])),
    /env\.createImageBitmap or env\.decodeImage/,
  );
});

test('M619 onResize subscribes wx.onWindowResize and unsubscribes via wx.offWindowResize', () => {
  const handlers = [];
  const offCalls = [];
  const wx = {
    getWindowInfo: () => ({ windowWidth: 390, windowHeight: 844, pixelRatio: 2 }),
    onWindowResize(fn) { handlers.push(fn); },
    offWindowResize(fn) { offCalls.push(fn); },
  };
  const seen = [];
  const off = createBrowserHost(bareEnv(wx)).onResize((vp) => seen.push(vp));
  assert.equal(handlers.length, 1);
  handlers[0]({ windowWidth: 400, windowHeight: 800, pixelRatio: 3 });
  assert.deepEqual(seen, [{ width: 400, height: 800, dpr: 3 }]);
  handlers[0]({});
  assert.deepEqual(seen[1], { width: 390, height: 844, dpr: 2 });
  off();
  assert.equal(offCalls.length, 1);
  handlers[0]({ windowWidth: 1, windowHeight: 1 });
  assert.equal(seen.length, 2);
});

test('M619 glyph rasterizer prefers wx.createOffscreenCanvas over wx.createCanvas (screen isolation)', () => {
  const ctx = createFake2dContext({});
  const screenCanvas = { width: 300, height: 150, getContext: () => createMockGl() };
  const offscreen = {
    width: 0,
    height: 0,
    getContext(type) { return type === '2d' ? ctx : null; },
  };
  let offscreenArgs = null;
  let createCanvasCalls = 0;
  const env = bareEnv({
    createCanvas() { createCanvasCalls += 1; return screenCanvas; },
    createOffscreenCanvas(opts) { offscreenArgs = opts; return offscreen; },
  });
  const glyph = createGlyphRasterizer({ env }).rasterizeGlyph(0x41, FONT);
  assert.equal(glyph.source, offscreen);
  assert.deepEqual(offscreenArgs, { width: 20, height: 20 });
  assert.equal(createCanvasCalls, 0);
});

test('M619 glyph rasterizer still falls back to wx.createCanvas without createOffscreenCanvas', () => {
  const ctx = createFake2dContext({});
  const fallbackCanvas = {
    width: 0,
    height: 0,
    getContext(type) { return type === '2d' ? ctx : null; },
  };
  const env = bareEnv({ createCanvas: () => fallbackCanvas });
  const glyph = createGlyphRasterizer({ env }).rasterizeGlyph(0x41, FONT);
  assert.equal(glyph.source, fallbackCanvas);
  assert.equal(glyph.width, 20);
});

test('M619 1000 wx-resize payloads stay linear (no quadratic scan)', () => {
  let handler = null;
  const wx = {
    onWindowResize(fn) { handler = fn; },
  };
  const seen = [];
  createBrowserHost(bareEnv(wx)).onResize((vp) => seen.push(vp));
  const start = Date.now();
  for (let i = 0; i < 1000; i += 1) {
    handler({ windowWidth: 100 + i, windowHeight: 200, pixelRatio: 2 });
  }
  assert.equal(seen.length, 1000);
  assert.ok(Date.now() - start < 5000);
});
