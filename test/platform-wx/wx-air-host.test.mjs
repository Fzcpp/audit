import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  WX_AIR_HOST_DEFAULT_GL_ATTRIBUTES,
  WX_AIR_HOST_ERROR_CODES,
  WX_AIR_HOST_WEBGL2_REQUIRED_MESSAGE,
  WxAirHostError,
  createWxAirHost,
} from '../../src/platform/wx/wx-air-host.mjs';
import { PLATFORM_METHODS, validatePlatform } from '../../src/air-contracts/platform-contract.mjs';
import { createWxEnv } from '../../src/platform/wx/wx-env.mjs';
import { fnv1aHex } from '../../src/platform/wx/wx-glyph-raster.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { createAirInputBridge } from '../../src/air-input/bridge.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const CORE_WASM_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm');

async function loadCoreHandle() {
  const bytes = fs.readFileSync(CORE_WASM_PATH);
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const ex = instance.exports;
  return { exports: ex, memory: ex.memory, capabilities: ex.air_core_capabilities() };
}

function makeGl2(extra = {}) {
  return {
    isContextLost: () => false,
    texStorage2D: () => {},
    drawArraysInstanced: () => {},
    ...extra,
  };
}

function createMock2d() {
  const calls = [];
  let font = '';
  let textBaseline = '';
  let textAlign = '';
  let fillStyle = '';
  return {
    calls,
    get font() { return font; },
    set font(v) { font = v; },
    get textBaseline() { return textBaseline; },
    set textBaseline(v) { textBaseline = v; },
    get textAlign() { return textAlign; },
    set textAlign(v) { textAlign = v; },
    get fillStyle() { return fillStyle; },
    set fillStyle(v) { fillStyle = v; },
    measureText(text) {
      const m = /([0-9.]+)px/.exec(font);
      const size = m ? Number(m[1]) : 16;
      const width = text.length * 0.6 * size;
      return {
        width,
        actualBoundingBoxLeft: 0,
        actualBoundingBoxRight: width,
        actualBoundingBoxAscent: 0.8 * size,
        actualBoundingBoxDescent: 0.2 * size,
      };
    },
    clearRect() {},
    fillText(text, x, y) { calls.push(['fillText', text, x, y]); },
    getImageData(x, y, w, h) {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h; i += 1) data[i * 4 + 3] = (i * 3 + 1) & 0xff;
      return { width: w, height: h, data };
    },
  };
}

function createFixedTypeCanvas() {
  // WeChat-style canvas: the first getContext(type) call permanently binds the
  // canvas context type; requesting a different type afterwards returns null.
  let boundType = null;
  const calls = [];
  const ctx2d = createMock2d();
  const gl2 = makeGl2();
  const canvas = {
    width: 300,
    height: 150,
    calls,
    get boundType() { return boundType; },
    getContext(type) {
      calls.push(type);
      if (boundType === null) boundType = type;
      if (type !== boundType) return null;
      if (type === '2d') return ctx2d;
      if (type === 'webgl2') return gl2;
      return null;
    },
  };
  return { canvas, ctx2d, gl2, calls };
}

function createGlyphCanvas2d() {
  const ctx = createMock2d();
  return {
    width: 0,
    height: 0,
    ctx,
    getContext(type) { return type === '2d' ? ctx : null; },
  };
}

function createTouchWx() {
  const handlers = { touchstart: [], touchmove: [], touchend: [], touchcancel: [] };
  const offCalls = [];
  const map = {
    onTouchStart: 'touchstart',
    onTouchMove: 'touchmove',
    onTouchEnd: 'touchend',
    onTouchCancel: 'touchcancel',
  };
  const wx = {};
  for (const [onName, key] of Object.entries(map)) {
    const offName = onName.replace('on', 'off');
    wx[onName] = (fn) => { handlers[key].push(fn); };
    wx[offName] = (fn) => {
      offCalls.push([key, fn]);
      const arr = handlers[key];
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    };
  }
  return {
    wx,
    handlers,
    offCalls,
    dispatch(key, payload) {
      let n = 0;
      for (const fn of [...handlers[key]]) {
        fn(payload);
        n += 1;
      }
      return n;
    },
    listenerCount(key) { return handlers[key].length; },
  };
}

// --- contract / construction -----------------------------------------------

test('createWxAirHost implements all 13 PLATFORM_METHODS and passes validatePlatform', () => {
  const host = createWxAirHost({ wx: {} });
  assert.deepEqual(validatePlatform(host), { ok: true, missing: [] });
  for (const name of PLATFORM_METHODS) {
    assert.equal(typeof host[name], 'function', `missing method ${name}`);
  }
  assert.equal(typeof host.dispose, 'function');
});

test('createWxAirHost validates options, wx host, canvas injection, and glAttributes', () => {
  assert.throws(() => createWxAirHost(), TypeError);
  assert.throws(() => createWxAirHost(null), TypeError);
  assert.throws(() => createWxAirHost([]), TypeError);
  assert.throws(() => createWxAirHost({}), TypeError);
  assert.throws(() => createWxAirHost({ wx: 'not-object' }), TypeError);
  assert.throws(() => createWxAirHost({ wx: {}, glAttributes: 'bad' }), TypeError);
  assert.throws(() => createWxAirHost({ wx: {}, glAttributes: [] }), TypeError);
  assert.throws(() => createWxAirHost({ wx: {}, screenCanvas: 5 }), TypeError);
  assert.throws(() => createWxAirHost({ wx: {}, canvas: null }), TypeError);
  const a = { width: 1, height: 1 };
  const b = { width: 2, height: 2 };
  assert.throws(() => createWxAirHost({ wx: {}, screenCanvas: a, canvas: b }), TypeError);
  assert.equal(createWxAirHost({ wx: {}, screenCanvas: a, canvas: a }).getScreenCanvas(), a);
});

// --- getScreenCanvas -------------------------------------------------------

test('getScreenCanvas creates the wx.createCanvas singleton once and reuses it', () => {
  let calls = 0;
  const created = { width: 300, height: 150 };
  const wx = { createCanvas() { calls += 1; return created; } };
  const host = createWxAirHost({ wx });
  assert.equal(host.getScreenCanvas(), created);
  assert.equal(host.getScreenCanvas(), created);
  assert.equal(calls, 1);
});

test('getScreenCanvas honors injected screenCanvas/options.canvas without calling wx.createCanvas', () => {
  let calls = 0;
  const injected = { width: 390, height: 844 };
  const wx = { createCanvas() { calls += 1; return { width: 1, height: 1 }; } };
  const hostA = createWxAirHost({ wx, screenCanvas: injected });
  assert.equal(hostA.getScreenCanvas(), injected);
  assert.equal(calls, 0);

  const alias = { width: 10, height: 20 };
  const hostB = createWxAirHost({ wx, canvas: alias });
  assert.equal(hostB.getScreenCanvas(), alias);
  assert.equal(calls, 0);
});

test('getScreenCanvas fails fast when no canvas source exists or wx.createCanvas misbehaves', () => {
  assert.throws(
    () => createWxAirHost({ wx: {} }).getScreenCanvas(),
    (err) => err instanceof WxAirHostError && err.code === WX_AIR_HOST_ERROR_CODES.CANVAS_UNAVAILABLE,
  );
  assert.throws(
    () => createWxAirHost({ wx: { createCanvas: () => null } }).getScreenCanvas(),
    (err) => err.code === WX_AIR_HOST_ERROR_CODES.CANVAS_UNAVAILABLE && /invalid canvas/.test(err.message),
  );
  assert.throws(
    () => createWxAirHost({ wx: { createCanvas: () => { throw new Error('canvas boom'); } } }).getScreenCanvas(),
    (err) => err.code === WX_AIR_HOST_ERROR_CODES.CANVAS_UNAVAILABLE && /canvas boom/.test(err.message) && err.cause instanceof Error,
  );
});

// --- getWebGL2Context ------------------------------------------------------

test('getWebGL2Context requests webgl2 with default attrs, caches ctx, and honors glAttributes', () => {
  const gl = makeGl2();
  const calls = [];
  const canvas = {
    getContext(type, attrs) {
      calls.push([type, attrs]);
      return type === 'webgl2' ? gl : null;
    },
  };
  const host = createWxAirHost({ wx: {}, screenCanvas: canvas });
  assert.equal(host.getWebGL2Context(), gl);
  assert.equal(host.getWebGL2Context(), gl);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ['webgl2', { alpha: false, antialias: true, preserveDrawingBuffer: false }]);
  assert.deepEqual({ ...WX_AIR_HOST_DEFAULT_GL_ATTRIBUTES }, { alpha: false, antialias: true, preserveDrawingBuffer: false });
  assert.equal(Object.isFrozen(WX_AIR_HOST_DEFAULT_GL_ATTRIBUTES), true);

  const customAttrs = { alpha: true, depth: true, antialias: false };
  const customCalls = [];
  const customGl = makeGl2();
  const customCanvas = {
    getContext(type, attrs) {
      customCalls.push([type, attrs]);
      return type === 'webgl2' ? customGl : null;
    },
  };
  const hostCustom = createWxAirHost({ wx: {}, screenCanvas: customCanvas, glAttributes: customAttrs });
  customAttrs.alpha = false; // host copied attrs at creation
  assert.equal(hostCustom.getWebGL2Context(), customGl);
  assert.deepEqual(customCalls[0], ['webgl2', { alpha: true, depth: true, antialias: false }]);
});

test('getWebGL2Context fails fast on null webgl2 and never falls back to webgl/experimental-webgl/2d', () => {
  const fakeGl1 = { getParameter() {}, drawArrays() {} };
  const calls = [];
  const canvas = {
    getContext(type, attrs) {
      calls.push([type, attrs]);
      if (type === 'webgl2') return null;
      if (type === 'webgl' || type === 'experimental-webgl' || type === '2d') return fakeGl1;
      return null;
    },
  };
  const host = createWxAirHost({ wx: {}, screenCanvas: canvas });
  let firstError = null;
  try {
    host.getWebGL2Context();
  } catch (err) {
    firstError = err;
  }
  assert.ok(firstError instanceof WxAirHostError);
  assert.equal(firstError.code, WX_AIR_HOST_ERROR_CODES.WEBGL2_REQUIRED);
  assert.match(firstError.message, /WebGL2 required: no fallback/);
  assert.match(firstError.message, /returned null/);
  assert.ok(firstError.message.startsWith(WX_AIR_HOST_WEBGL2_REQUIRED_MESSAGE));
  assert.deepEqual(calls.map((c) => c[0]), ['webgl2']);

  // Cached error: repeated call never touches getContext again.
  let secondError = null;
  try {
    host.getWebGL2Context();
  } catch (err) {
    secondError = err;
  }
  assert.equal(secondError, firstError);
  assert.equal(calls.length, 1);
});

test('getWebGL2Context rejects WebGL1-shaped contexts lacking WebGL2-only methods', () => {
  const calls = [];
  const webgl1Like = { isContextLost: () => false, drawArrays() {}, createBuffer() {} };
  const canvas = {
    getContext(type, attrs) {
      calls.push([type, attrs]);
      return webgl1Like;
    },
  };
  const host = createWxAirHost({ wx: {}, screenCanvas: canvas });
  const err = (() => { try { host.getWebGL2Context(); return null; } catch (e) { return e; } })();
  assert.ok(err instanceof WxAirHostError);
  assert.equal(err.code, WX_AIR_HOST_ERROR_CODES.WEBGL2_REQUIRED);
  assert.match(err.message, /texStorage2D/);
  assert.match(err.message, /drawArraysInstanced\|drawElementsInstanced\|createVertexArray/);
  assert.deepEqual(calls.map((c) => c[0]), ['webgl2']);

  const texOnly = { isContextLost: () => false, texStorage2D: () => {} };
  const host2 = createWxAirHost({ wx: {}, screenCanvas: { getContext: () => texOnly } });
  assert.throws(
    () => host2.getWebGL2Context(),
    (e) => e.code === WX_AIR_HOST_ERROR_CODES.WEBGL2_REQUIRED && /drawArraysInstanced/.test(e.message),
  );

  // texStorage2D + createVertexArray satisfies the WebGL2-only signature check.
  const vaoGl = { isContextLost: () => false, texStorage2D: () => {}, createVertexArray: () => ({}) };
  const host3 = createWxAirHost({ wx: {}, screenCanvas: { getContext: () => vaoGl } });
  assert.equal(host3.getWebGL2Context(), vaoGl);

  // drawElementsInstanced also satisfies the instanced arm.
  const deiGl = { isContextLost: () => false, texStorage2D: () => {}, drawElementsInstanced: () => {} };
  const host4 = createWxAirHost({ wx: {}, screenCanvas: { getContext: () => deiGl } });
  assert.equal(host4.getWebGL2Context(), deiGl);
});

test('getWebGL2Context wraps getContext throws, rejects lost contexts, and requires getContext on canvas', () => {
  const throwingBoom = new Error('gl boom');
  const throwingCanvas = { getContext() { throw throwingBoom; } };
  const hostThrow = createWxAirHost({ wx: {}, screenCanvas: throwingCanvas });
  const err = (() => { try { hostThrow.getWebGL2Context(); return null; } catch (e) { return e; } })();
  assert.ok(err instanceof WxAirHostError);
  assert.equal(err.code, WX_AIR_HOST_ERROR_CODES.WEBGL2_REQUIRED);
  assert.equal(err.cause, throwingBoom);
  assert.match(err.message, /gl boom/);

  const lostGl = makeGl2({ isContextLost: () => true });
  const hostLost = createWxAirHost({ wx: {}, screenCanvas: { getContext: () => lostGl } });
  assert.throws(
    () => hostLost.getWebGL2Context(),
    (e) => e.code === WX_AIR_HOST_ERROR_CODES.WEBGL2_REQUIRED && /lost/.test(e.message),
  );

  const hostNoGetContext = createWxAirHost({ wx: {}, screenCanvas: {} });
  assert.throws(
    () => hostNoGetContext.getWebGL2Context(),
    (e) => e.code === WX_AIR_HOST_ERROR_CODES.WEBGL2_REQUIRED && /no getContext/.test(e.message),
  );
});

// --- getViewport / now -----------------------------------------------------

test('getViewport reads live wx.getWindowInfo (else getSystemInfoSync) and reflects updates', () => {
  let info = { windowWidth: 390, windowHeight: 844, pixelRatio: 3 };
  const wx = { getWindowInfo: () => ({ ...info }) };
  const host = createWxAirHost({ wx });
  assert.deepEqual(host.getViewport(), { width: 390, height: 844, dpr: 3 });
  info = { windowWidth: 800, windowHeight: 600, pixelRatio: 1.5 };
  assert.deepEqual(host.getViewport(), { width: 800, height: 600, dpr: 1.5 });

  const hostSys = createWxAirHost({ wx: { getSystemInfoSync: () => ({ windowWidth: 320, windowHeight: 480 }) } });
  assert.deepEqual(hostSys.getViewport(), { width: 320, height: 480, dpr: 1 });

  const hostBoth = createWxAirHost({
    wx: {
      getWindowInfo: () => ({ windowWidth: 1, windowHeight: 2, pixelRatio: 2 }),
      getSystemInfoSync: () => ({ windowWidth: 9, windowHeight: 9, pixelRatio: 9 }),
    },
  });
  assert.deepEqual(hostBoth.getViewport(), { width: 1, height: 2, dpr: 2 });

  assert.deepEqual(
    createWxAirHost({ wx: { getWindowInfo: () => ({ windowWidth: 10, windowHeight: 20, pixelRatio: 0 }) } }).getViewport(),
    { width: 10, height: 20, dpr: 1 },
  );
  const infoBoom = new Error('no info');
  assert.throws(
    () => createWxAirHost({ wx: { getWindowInfo() { throw infoBoom; } } }).getViewport(),
    (err) => err instanceof WxAirHostError
      && err.code === 'WX_AIR_HOST_VIEWPORT_UNAVAILABLE'
      && err.cause === infoBoom,
  );
  assert.throws(
    () => createWxAirHost({ wx: {} }).getViewport(),
    (err) => err instanceof WxAirHostError && err.code === 'WX_AIR_HOST_VIEWPORT_UNAVAILABLE',
  );
  assert.throws(
    () => createWxAirHost({ wx: { getWindowInfo: () => ({ windowWidth: NaN, windowHeight: 20 }) } }).getViewport(),
    (err) => err instanceof WxAirHostError && err.code === 'WX_AIR_HOST_VIEWPORT_UNAVAILABLE',
  );
});

test('getViewport reflects resize updates on the wx-env shim', () => {
  const { wx } = createWxEnv({ systemInfo: { windowWidth: 390, windowHeight: 844, pixelRatio: 2 } });
  const host = createWxAirHost({ wx });
  assert.deepEqual(host.getViewport(), { width: 390, height: 844, dpr: 2 });
  wx.__audit_dispatchResize({ windowWidth: 400, windowHeight: 800 });
  assert.deepEqual(host.getViewport(), { width: 400, height: 800, dpr: 2 });
  wx.__audit_dispatchResize({ windowWidth: 500, windowHeight: 700 });
  assert.deepEqual(host.getViewport(), { width: 500, height: 700, dpr: 2 });
});

test('now is monotonic non-decreasing and fails closed on invalid/throwing clocks instead of falling back', () => {
  const sequence = [100, 90, 105, NaN, 105.5];
  let idx = 0;
  const host = createWxAirHost({ wx: {}, now: () => sequence[idx++] });
  assert.equal(host.now(), 100);
  assert.equal(host.now(), 100);
  assert.equal(host.now(), 105);
  assert.throws(
    () => host.now(),
    (err) => err instanceof WxAirHostError && err.code === 'WX_AIR_HOST_CLOCK_FAILED',
  );
  assert.ok(host.now() >= 105);

  const clockBoom = new Error('clock boom');
  const hostThrows = createWxAirHost({ wx: {}, now: () => { throw clockBoom; } });
  assert.throws(
    () => hostThrows.now(),
    (err) => err instanceof WxAirHostError
      && err.code === 'WX_AIR_HOST_CLOCK_FAILED'
      && err.cause === clockBoom,
  );

  const hostDefault = createWxAirHost({ wx: {} });
  let prev = hostDefault.now();
  assert.ok(Number.isFinite(prev));
  for (let i = 0; i < 20; i += 1) {
    const cur = hostDefault.now();
    assert.ok(Number.isFinite(cur));
    assert.ok(cur >= prev);
    prev = cur;
  }
});

// --- requestFrame / cancelFrame --------------------------------------------

test('requestFrame prefers screen canvas rAF and cancelFrame uses the canvas cancel', () => {
  const rafCalls = [];
  const cafCalls = [];
  let wxRafCalls = 0;
  const canvas = {
    requestAnimationFrame(cb) { rafCalls.push(cb); return 77; },
    cancelAnimationFrame(id) { cafCalls.push(id); },
  };
  const wx = {
    createCanvas: () => canvas,
    requestAnimationFrame: () => { wxRafCalls += 1; return 1; },
    cancelAnimationFrame: () => {},
  };
  const host = createWxAirHost({ wx });
  let seen = null;
  const id = host.requestFrame((ts) => { seen = ts; });
  assert.equal(id, 77);
  assert.equal(rafCalls.length, 1);
  assert.equal(wxRafCalls, 0);
  rafCalls[0](12.5);
  assert.equal(seen, 12.5);
  host.cancelFrame(77);
  assert.deepEqual(cafCalls, [77]);
  assert.throws(() => host.requestFrame('not-a-function'), TypeError);
});

test('requestFrame falls back to wx.requestAnimationFrame when the canvas has no rAF', () => {
  const rafCbs = [];
  const cafIds = [];
  const canvas = { width: 300, height: 150 };
  const wx = {
    createCanvas: () => canvas,
    requestAnimationFrame(cb) { rafCbs.push(cb); return 55; },
    cancelAnimationFrame(id) { cafIds.push(id); },
  };
  const host = createWxAirHost({ wx });
  const id = host.requestFrame(() => {});
  assert.equal(id, 55);
  assert.equal(rafCbs.length, 1);
  host.cancelFrame(55);
  assert.deepEqual(cafIds, [55]);
});

test('requestFrame fails fast when no canvas/wx/global rAF exists', () => {
  const host = createWxAirHost({ wx: { createCanvas: () => ({ width: 1, height: 1 }) } });
  assert.throws(
    () => host.requestFrame(() => {}),
    (err) => err instanceof WxAirHostError && err.code === WX_AIR_HOST_ERROR_CODES.RAF_UNAVAILABLE,
  );
});

test('wx-env shim rAF integration: queued frame runs, cancelled frame does not', async () => {
  const { wx } = createWxEnv();
  const host = createWxAirHost({ wx });
  let cancelledRan = false;
  const cancelledId = host.requestFrame(() => { cancelledRan = true; });
  host.cancelFrame(cancelledId);
  await Promise.resolve();
  assert.equal(cancelledRan, false);

  const seen = [];
  host.requestFrame((ts) => seen.push(ts));
  await Promise.resolve();
  assert.equal(seen.length, 1);
  assert.equal(typeof seen[0], 'number');
});

// --- loadFont / rasterizeGlyph / decodeImage --------------------------------

test('loadFont and rasterizeGlyph delegate to wx glyph modules with synchronous rasterizeGlyph return', async () => {
  const ctx = createMock2d();
  const glyphCanvas = { width: 0, height: 0, getContext: (type) => (type === '2d' ? ctx : null) };
  const files = new Map();
  const loadCalls = [];
  let glyphFactoryCalls = 0;
  const wx = {
    env: { USER_DATA_PATH: 'wxfile://usr' },
    getFileSystemManager: () => ({
      mkdirSync() {},
      writeFileSync(filePath, data) { files.set(filePath, new Uint8Array(data)); },
    }),
    loadFont(filePath) { loadCalls.push(filePath); return 'HOST-FONT-1'; },
  };
  const host = createWxAirHost({
    wx,
    glyphCanvasFactory: () => { glyphFactoryCalls += 1; return glyphCanvas; },
  });
  const bytes = Uint8Array.from([1, 2, 3, 4]);
  const loaded = await host.loadFont('Noto Sans SC', bytes);
  assert.deepEqual(loaded, { family: 'HOST-FONT-1' });
  const expectedPath = `wxfile://usr/__audit_fonts/Noto_Sans_SC-${fnv1aHex(bytes)}.ttf`;
  assert.deepEqual(loadCalls, [expectedPath]);
  assert.equal(files.has(expectedPath), true);

  const glyph = host.rasterizeGlyph(0x41, { family: 'Noto Sans SC', weight: 400, style: 'normal', sizePx: 16 });
  assert.equal(glyph && typeof glyph.then, 'undefined', 'platform.rasterizeGlyph must be synchronous');
  assert.equal(glyph.width, 14);
  assert.equal(glyph.height, 20);
  assert.equal(glyph.bearingX, 2);
  assert.equal(glyph.baselineY, 14.8);
  assert.equal(glyph.font, 'normal 400 16px "HOST-FONT-1"');
  assert.equal(glyph.data.length, 14 * 20);
  assert.equal(glyph.source, glyphCanvas);
  assert.equal(glyphFactoryCalls, 1);

  // Second glyph reuses the host's stable factory -> cached glyph canvas.
  host.rasterizeGlyph(0x42, { family: 'Noto Sans SC', weight: 400, style: 'normal', sizePx: 16 });
  assert.equal(glyphFactoryCalls, 1);
});

test('default glyph factory creates the screen canvas first and reuses one offscreen glyph canvas (wx-env shim)', () => {
  const { wx } = createWxEnv({ systemInfo: { windowWidth: 390, windowHeight: 844 } });
  const originalCreateCanvas = wx.createCanvas.bind(wx);
  let createCalls = 0;
  wx.createCanvas = () => { createCalls += 1; return originalCreateCanvas(); };
  const host = createWxAirHost({ wx });
  const screen = host.getScreenCanvas();
  assert.equal(createCalls, 1);
  const screenWidth = screen.width;
  const screenHeight = screen.height;

  const font = { family: 'Noto Sans SC', weight: 400, style: 'normal', sizePx: 16 };
  const g1 = host.rasterizeGlyph(0x41, font);
  assert.equal(createCalls, 2);
  assert.notEqual(g1.source, screen);
  assert.equal(screen.width, screenWidth, 'screen canvas must not be resized by glyph rasterization');
  assert.equal(screen.height, screenHeight);
  assert.equal(g1.width, 14);
  assert.equal(g1.height, 20);
  assert.equal(g1.data.length, 14 * 20);
  const g2 = host.rasterizeGlyph(0x42, font);
  assert.equal(createCalls, 2, 'glyph canvas reused across rasterizeGlyph calls');
  assert.equal(g2.source, g1.source);

  // rasterizeGlyph before any getScreenCanvas call still leaves the screen
  // canvas as the first wx.createCanvas() result.
  const env2 = createWxEnv({ systemInfo: { windowWidth: 390, windowHeight: 844 } });
  const orig2 = env2.wx.createCanvas.bind(env2.wx);
  let createCalls2 = 0;
  env2.wx.createCanvas = () => { createCalls2 += 1; return orig2(); };
  const host2 = createWxAirHost({ wx: env2.wx });
  const g3 = host2.rasterizeGlyph(0x41, font);
  assert.equal(createCalls2, 2);
  const screen2 = host2.getScreenCanvas();
  assert.notEqual(g3.source, screen2);
  assert.equal(screen2.width, 390);
  assert.equal(screen2.height, 844);
});

test('P1 regression: options.canvas screen-canvas alias is never used as the glyph raster canvas', () => {
  const { canvas: screen, ctx2d, gl2, calls } = createFixedTypeCanvas();
  const glyphCanvas = createGlyphCanvas2d();
  let createCanvasCalls = 0;
  const wx = { createCanvas() { createCanvasCalls += 1; return glyphCanvas; } };
  const host = createWxAirHost({ wx, canvas: screen });
  assert.equal(host.getScreenCanvas(), screen);

  const glyph = host.rasterizeGlyph(0x41, { family: 'Noto Sans SC', weight: 400, style: 'normal', sizePx: 16 });
  assert.equal(glyph.source, glyphCanvas);
  assert.notEqual(glyph.source, screen);
  assert.equal(createCanvasCalls, 1, 'glyph canvas comes from wx.createCanvas(), not the screen canvas alias');
  assert.equal(screen.width, 300, 'screen canvas dimensions must stay untouched');
  assert.equal(screen.height, 150);
  assert.deepEqual(calls, [], 'screen canvas getContext must not be touched by rasterizeGlyph');
  assert.equal(ctx2d.calls.length, 0, 'no 2d drawing on the screen canvas context');
  assert.equal(screen.boundType, null);

  // Normal startup order (rasterize text before creating the GL context): the
  // screen canvas stays unbound so the first screen context is WebGL2.
  const gl = host.getWebGL2Context();
  assert.equal(gl, gl2);
  assert.deepEqual(calls, ['webgl2']);
  assert.equal(screen.boundType, 'webgl2');
});

test('P1 regression: options.canvas alias also stays isolated when getWebGL2Context runs first or glyphCanvasFactory is injected', () => {
  // GL first, then glyph rasterization: the 2D context request must never hit
  // the already-webgl2-bound screen canvas (fixed-type canvas returns null).
  const { canvas: screen, calls } = createFixedTypeCanvas();
  const glyphCanvas = createGlyphCanvas2d();
  const wx = { createCanvas: () => glyphCanvas };
  const host = createWxAirHost({ wx, canvas: screen });
  assert.ok(host.getWebGL2Context());
  const glyph = host.rasterizeGlyph(0x41, { family: 'Noto Sans SC', weight: 400, style: 'normal', sizePx: 16 });
  assert.equal(glyph.source, glyphCanvas);
  assert.deepEqual(calls, ['webgl2']);
  assert.equal(screen.width, 300);
  assert.equal(screen.height, 150);

  // screenCanvas + canvas same reference + injected glyphCanvasFactory.
  const { canvas: screen2, calls: calls2 } = createFixedTypeCanvas();
  const factoryCanvas = createGlyphCanvas2d();
  let createCanvasCalls = 0;
  const hostFactory = createWxAirHost({
    wx: { createCanvas() { createCanvasCalls += 1; return screen2; } },
    screenCanvas: screen2,
    canvas: screen2,
    glyphCanvasFactory: () => factoryCanvas,
  });
  const g1 = hostFactory.rasterizeGlyph(0x41, { family: 'Noto Sans SC', weight: 400, style: 'normal', sizePx: 16 });
  assert.equal(g1.source, factoryCanvas);
  assert.equal(createCanvasCalls, 0);
  assert.deepEqual(calls2, []);
  assert.equal(screen2.width, 300);
  assert.equal(screen2.height, 150);

  // screenCanvas injection alone (previously working mode) stays isolated and
  // uses the default wx.createCanvas() glyph canvas.
  const { canvas: screen3, calls: calls3 } = createFixedTypeCanvas();
  const offscreen3 = createGlyphCanvas2d();
  let createCalls3 = 0;
  const hostScreen = createWxAirHost({
    wx: { createCanvas() { createCalls3 += 1; return offscreen3; } },
    screenCanvas: screen3,
  });
  const g2 = hostScreen.rasterizeGlyph(0x41, { family: 'Noto Sans SC', weight: 400, style: 'normal', sizePx: 16 });
  assert.equal(g2.source, offscreen3);
  assert.equal(createCalls3, 1);
  assert.deepEqual(calls3, []);
  assert.equal(screen3.width, 300);
  assert.equal(screen3.height, 150);
});

test('P1 edge: options.canvas alias with no wx.createCanvas fails glyph rasterization instead of drawing into the screen canvas', () => {
  const { canvas: screen, calls, ctx2d } = createFixedTypeCanvas();
  const host = createWxAirHost({ wx: {}, canvas: screen });
  assert.throws(
    () => host.rasterizeGlyph(0x41, { family: 'Noto Sans SC', sizePx: 16 }),
    (err) => err && /wx\.createCanvas is unavailable/.test(err.message)
      && err.cause instanceof WxAirHostError
      && err.cause.code === WX_AIR_HOST_ERROR_CODES.CANVAS_UNAVAILABLE,
  );
  assert.deepEqual(calls, [], 'screen canvas getContext must never be called as glyph fallback');
  assert.equal(ctx2d.calls.length, 0);
  assert.equal(screen.width, 300);
  assert.equal(screen.height, 150);
});

test('rasterizeGlyph still forwards non-canvas glyph options (padding, color, fontRegistry) after host-key stripping', () => {
  const { canvas: screen, calls } = createFixedTypeCanvas();
  const glyphCanvas = createGlyphCanvas2d();
  const registry = new Map([['Noto Sans SC', 'REG-FAMILY']]);
  const host = createWxAirHost({
    wx: { createCanvas: () => glyphCanvas },
    canvas: screen,
    glyphCanvasFactory: () => glyphCanvas,
    padding: 3,
    color: '#123456',
    fontRegistry: registry,
  });
  const glyph = host.rasterizeGlyph(0x41, { family: 'Noto Sans SC', weight: 400, style: 'normal', sizePx: 16 });
  assert.equal(glyph.source, glyphCanvas);
  assert.equal(glyph.padding, 3);
  assert.equal(glyph.bearingX, 3);
  assert.equal(glyph.font, 'normal 400 16px "REG-FAMILY"');
  assert.equal(glyphCanvas.ctx.fillStyle, '#123456');
  assert.deepEqual(calls, []);
  assert.equal(screen.width, 300);
  assert.equal(screen.height, 150);
});

test('decodeImage delegates to the wx image decoder (string and byte inputs)', async () => {
  const srcs = [];
  const wx = {
    createImage() {
      const img = {
        width: 0, height: 0, naturalWidth: 0, naturalHeight: 0, complete: false, onload: null, onerror: null,
      };
      Object.defineProperty(img, 'src', {
        set(v) {
          srcs.push(v);
          queueMicrotask(() => {
            img.width = 20;
            img.height = 10;
            img.naturalWidth = 20;
            img.naturalHeight = 10;
            if (typeof img.onload === 'function') img.onload({ type: 'load' });
          });
        },
      });
      return img;
    },
  };
  const host = createWxAirHost({ wx, timeoutMs: 0, writeTempFile: false });
  const decoded = await host.decodeImage('hero.png');
  assert.equal(decoded.width, 20);
  assert.equal(decoded.height, 10);
  assert.deepEqual(srcs, ['hero.png']);

  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  await assert.rejects(host.decodeImage(png), (err) => {
    assert.equal(err.code, 'WX_IMAGE_LOAD_FAILED');
    assert.ok(err.cause, 'missing USER_DATA_PATH fails closed with cause, never silently falls back to data URI');
    return true;
  });
  const hostBase64 = createWxAirHost({ wx, timeoutMs: 0, writeTempFile: false });
  const decodedBytes = await hostBase64.decodeImage(png);
  assert.equal(decodedBytes.width, 20);
  assert.ok(srcs[1].startsWith('data:image/png;base64,'));
});

// --- fetchBytes ------------------------------------------------------------

test('fetchBytes reads local/package files via readFileSync and copies typed subviews respecting byteOffset', async () => {
  const buffer = Uint8Array.from([1, 2, 3]).buffer;
  const host = createWxAirHost({
    wx: { getFileSystemManager: () => ({ readFileSync(p) { assert.equal(p, 'pkg/air2.bin'); return buffer; } }) },
  });
  const bytes = await host.fetchBytes('pkg/air2.bin');
  assert.ok(bytes instanceof Uint8Array);
  assert.deepEqual([...bytes], [1, 2, 3]);

  const backing = Uint8Array.from([9, 9, 1, 2, 3, 4, 9, 9]);
  const subview = backing.subarray(2, 6); // byteOffset 2, byteLength 4
  const hostView = createWxAirHost({ wx: { getFileSystemManager: () => ({ readFileSync: () => subview }) } });
  const viewBytes = await hostView.fetchBytes('view.bin');
  assert.deepEqual([...viewBytes], [1, 2, 3, 4]);
  assert.equal(viewBytes.byteLength, 4);

  const dv = new DataView(backing.buffer, 3, 3);
  const hostDataView = createWxAirHost({ wx: { getFileSystemManager: () => ({ readFileSync: () => dv }) } });
  assert.deepEqual([...(await hostDataView.fetchBytes('dv.bin'))], [2, 3, 4]);

  const hostBad = createWxAirHost({ wx: { getFileSystemManager: () => ({ readFileSync: () => 'text-not-bytes' }) } });
  await assert.rejects(
    () => hostBad.fetchBytes('bad.bin'),
    (err) => err instanceof WxAirHostError && err.code === WX_AIR_HOST_ERROR_CODES.INVALID_BYTES,
  );
});

test('fetchBytes wraps readFileSync/readFile failures and supports the async readFile leg', async () => {
  const hostThrow = createWxAirHost({
    wx: { getFileSystemManager: () => ({ readFileSync() { throw Object.assign(new Error('readFileSync:fail no such file'), { errCode: 10001 }); } }) },
  });
  const err = await hostThrow.fetchBytes('missing.bin').catch((e) => e);
  assert.ok(err instanceof WxAirHostError);
  assert.equal(err.code, WX_AIR_HOST_ERROR_CODES.FETCH_FAILED);
  assert.match(err.message, /readFileSync failed for missing\.bin/);
  assert.match(err.message, /no such file/);
  assert.ok(err.cause);

  const hostAsync = createWxAirHost({
    wx: {
      getFileSystemManager: () => ({
        readFile(opts) {
          assert.equal(opts.filePath, 'async.bin');
          opts.success({ data: Uint8Array.from([7, 8, 9]).buffer });
        },
      }),
    },
  });
  assert.deepEqual([...(await hostAsync.fetchBytes('async.bin'))], [7, 8, 9]);

  const hostAsyncFail = createWxAirHost({
    wx: { getFileSystemManager: () => ({ readFile(opts) { opts.fail({ errMsg: 'readFile:fail no such file', errCode: 10001 }); } }) },
  });
  await assert.rejects(
    () => hostAsyncFail.fetchBytes('gone.bin'),
    (e) => e instanceof WxAirHostError && e.code === WX_AIR_HOST_ERROR_CODES.FETCH_FAILED && /no such file/.test(e.message),
  );

  const hostNoFs = createWxAirHost({ wx: {} });
  await assert.rejects(
    () => hostNoFs.fetchBytes('pkg.bin'),
    (e) => e instanceof WxAirHostError && e.code === WX_AIR_HOST_ERROR_CODES.FETCH_FAILED && /getFileSystemManager/.test(e.message),
  );
});

test('fetchBytes http(s) URLs use wx.request arraybuffer and require statusCode 200..299', async () => {
  const requestCalls = [];
  const wx = {
    request(opts) {
      requestCalls.push(opts);
      if (opts.url.endsWith('ok.bin')) {
        opts.success({ statusCode: 200, data: Uint8Array.from([1, 2, 3, 4]).buffer });
      } else if (opts.url.endsWith('view.bin')) {
        opts.success({ statusCode: 206, data: Uint8Array.from([9, 9, 5, 6, 7, 9]).subarray(2, 5) });
      } else if (opts.url.endsWith('404.bin')) {
        opts.success({ statusCode: 404, data: new ArrayBuffer(0) });
      } else if (opts.url.endsWith('nostatus.bin')) {
        opts.success({ data: new ArrayBuffer(0) });
      } else if (opts.url.endsWith('fail.bin')) {
        opts.fail({ errMsg: 'request:fail timeout', errCode: 600001 });
      } else if (opts.url.endsWith('throw.bin')) {
        throw new Error('request boom');
      }
    },
  };
  const host = createWxAirHost({ wx });
  const bytes = await host.fetchBytes('https://example.com/ok.bin');
  assert.deepEqual([...bytes], [1, 2, 3, 4]);
  assert.equal(requestCalls[0].url, 'https://example.com/ok.bin');
  assert.equal(requestCalls[0].method, 'GET');
  assert.equal(requestCalls[0].responseType, 'arraybuffer');

  const viewBytes = await host.fetchBytes('http://example.com/view.bin');
  assert.deepEqual([...viewBytes], [5, 6, 7]);

  await assert.rejects(
    () => host.fetchBytes('https://example.com/404.bin'),
    (e) => e instanceof WxAirHostError && e.code === WX_AIR_HOST_ERROR_CODES.HTTP_STATUS && /HTTP 404/.test(e.message),
  );
  await assert.rejects(
    () => host.fetchBytes('https://example.com/nostatus.bin'),
    (e) => e.code === WX_AIR_HOST_ERROR_CODES.HTTP_STATUS && /HTTP unknown/.test(e.message),
  );
  await assert.rejects(
    () => host.fetchBytes('https://example.com/fail.bin'),
    (e) => e.code === WX_AIR_HOST_ERROR_CODES.FETCH_FAILED && /timeout/.test(e.message) && Boolean(e.cause),
  );
  await assert.rejects(
    () => host.fetchBytes('https://example.com/throw.bin'),
    (e) => e.code === WX_AIR_HOST_ERROR_CODES.FETCH_FAILED && /request boom/.test(e.message),
  );

  const hostNoRequest = createWxAirHost({ wx: {} });
  await assert.rejects(
    () => hostNoRequest.fetchBytes('https://example.com/x.bin'),
    (e) => e.code === WX_AIR_HOST_ERROR_CODES.FETCH_FAILED && /wx\.request is unavailable/.test(e.message),
  );
});

test('fetchBytes supports options.fetchImpl (bytes, subviews, Response-like, failures)', async () => {
  const backing = Uint8Array.from([0, 1, 2, 3, 4, 0]);
  const host = createWxAirHost({
    wx: {},
    fetchImpl: async (url) => {
      if (url === 'view') return backing.subarray(2, 5);
      if (url === 'resp') return { ok: true, status: 200, arrayBuffer: async () => Uint8Array.from([5, 6, 7]).buffer };
      if (url === 'missing-ok-false') return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
      if (url === 'missing-status') return { ok: true, status: 500, arrayBuffer: async () => new ArrayBuffer(0) };
      if (url === 'reject') throw new Error('net down');
      if (url === 'invalid') return 42;
      return null;
    },
  });
  assert.deepEqual([...(await host.fetchBytes('view'))], [2, 3, 4]);
  assert.deepEqual([...(await host.fetchBytes('resp'))], [5, 6, 7]);
  await assert.rejects(
    () => host.fetchBytes('missing-ok-false'),
    (e) => e.code === WX_AIR_HOST_ERROR_CODES.HTTP_STATUS && /404/.test(e.message),
  );
  await assert.rejects(
    () => host.fetchBytes('missing-status'),
    (e) => e.code === WX_AIR_HOST_ERROR_CODES.HTTP_STATUS && /500/.test(e.message),
  );
  await assert.rejects(
    () => host.fetchBytes('reject'),
    (e) => e.code === WX_AIR_HOST_ERROR_CODES.FETCH_FAILED && /net down/.test(e.message),
  );
  await assert.rejects(
    () => host.fetchBytes('invalid'),
    (e) => e.code === WX_AIR_HOST_ERROR_CODES.INVALID_BYTES,
  );
  await assert.rejects(
    () => host.fetchBytes('null'),
    (e) => e.code === WX_AIR_HOST_ERROR_CODES.INVALID_BYTES,
  );
  await assert.rejects(() => host.fetchBytes(''), TypeError);
  await assert.rejects(() => host.fetchBytes(null), TypeError);
});

// --- onInput ---------------------------------------------------------------

test('onInput maps wx touch events to pointerdown/move/up/cancel HostInputEvents', () => {
  const touch = createTouchWx();
  const host = createWxAirHost({ wx: touch.wx, now: () => 1234 });
  const events = [];
  const off = host.onInput((ev) => events.push(ev));
  assert.equal(touch.listenerCount('touchstart'), 1);
  assert.equal(touch.listenerCount('touchmove'), 1);
  assert.equal(touch.listenerCount('touchend'), 1);
  assert.equal(touch.listenerCount('touchcancel'), 1);

  touch.dispatch('touchstart', { changedTouches: [{ identifier: 0, clientX: 100, clientY: 200 }] });
  touch.dispatch('touchmove', { changedTouches: [{ identifier: 0, clientX: 110, clientY: 210 }] });
  touch.dispatch('touchend', { changedTouches: [{ identifier: 0, clientX: 110, clientY: 210 }] });
  touch.dispatch('touchcancel', { changedTouches: [{ identifier: 0, clientX: 112, clientY: 212 }] });

  assert.equal(events.length, 4);
  assert.deepEqual(events[0], {
    type: 'pointerdown', x: 100, y: 200, button: 0, buttons: 1, pointerId: 0, pointerType: 'touch', timeStamp: 1234,
  });
  assert.deepEqual(events[1], {
    type: 'pointermove', x: 110, y: 210, button: 0, buttons: 1, pointerId: 0, pointerType: 'touch', timeStamp: 1234,
  });
  assert.deepEqual(events[2], {
    type: 'pointerup', x: 110, y: 210, button: 0, buttons: 0, pointerId: 0, pointerType: 'touch', timeStamp: 1234,
  });
  assert.deepEqual(events[3], {
    type: 'pointercancel', x: 112, y: 212, button: 0, buttons: 0, pointerId: 0, pointerType: 'touch', timeStamp: 1234,
  });

  off();
  assert.equal(touch.offCalls.length, 4);
  assert.equal(touch.listenerCount('touchstart'), 0);
  assert.equal(touch.listenerCount('touchmove'), 0);
  assert.equal(touch.listenerCount('touchend'), 0);
  assert.equal(touch.listenerCount('touchcancel'), 0);
  const before = events.length;
  touch.dispatch('touchstart', { changedTouches: [{ identifier: 0, clientX: 1, clientY: 1 }] });
  assert.equal(events.length, before);
  off();
  assert.equal(touch.offCalls.length, 4, 'second unsubscribe is a no-op');
});

test('onInput expands multi-touch changedTouches one pointer event per touch with identifier pointerIds', () => {
  const touch = createTouchWx();
  const host = createWxAirHost({ wx: touch.wx, now: () => 500 });
  const events = [];
  host.onInput((ev) => events.push(ev));

  touch.dispatch('touchstart', {
    changedTouches: [
      { identifier: 0, clientX: 10, clientY: 20 },
      { identifier: 1, clientX: 30, clientY: 40 },
    ],
  });
  assert.deepEqual(events, [
    { type: 'pointerdown', x: 10, y: 20, button: 0, buttons: 1, pointerId: 0, pointerType: 'touch', timeStamp: 500 },
    { type: 'pointerdown', x: 30, y: 40, button: 0, buttons: 1, pointerId: 1, pointerType: 'touch', timeStamp: 500 },
  ]);

  events.length = 0;
  touch.dispatch('touchend', {
    changedTouches: [
      { identifier: 5, clientX: 11, clientY: 21 },
      { identifier: 6, clientX: 31, clientY: 41 },
    ],
  });
  assert.deepEqual(events, [
    { type: 'pointerup', x: 11, y: 21, button: 0, buttons: 0, pointerId: 5, pointerType: 'touch', timeStamp: 500 },
    { type: 'pointerup', x: 31, y: 41, button: 0, buttons: 0, pointerId: 6, pointerType: 'touch', timeStamp: 500 },
  ]);
});

test('onInput touch coordinate fallbacks, no DPR scaling, identifier fallback, and defensive payload handling', () => {
  const touch = createTouchWx();
  const host = createWxAirHost({
    wx: {
      ...touch.wx,
      getWindowInfo: () => ({ windowWidth: 390, windowHeight: 844, pixelRatio: 3 }),
    },
    now: () => 42,
  });
  const events = [];
  host.onInput((ev) => events.push(ev));

  // clientX/clientY are logical CSS px: pixelRatio 3 must NOT scale them.
  touch.dispatch('touchstart', { changedTouches: [{ identifier: 0, clientX: 100, clientY: 50 }] });
  assert.equal(events[0].x, 100);
  assert.equal(events[0].y, 50);

  // pageX/pageY fallback when clientX/clientY are absent; x/y fallback next.
  events.length = 0;
  touch.dispatch('touchmove', { changedTouches: [{ identifier: 2, pageX: 7, pageY: 8 }] });
  assert.equal(events[0].x, 7);
  assert.equal(events[0].y, 8);
  assert.equal(events[0].pointerId, 2);

  events.length = 0;
  touch.dispatch('touchmove', { changedTouches: [{ x: 3, y: 4 }] });
  assert.equal(events[0].x, 3);
  assert.equal(events[0].y, 4);
  assert.equal(events[0].pointerId, 0, 'missing identifier falls back to changed-touch index');

  // touches[0] fallback when changedTouches is absent/empty.
  events.length = 0;
  touch.dispatch('touchmove', { changedTouches: [], touches: [{ identifier: 4, clientX: 9, clientY: 10 }] });
  assert.equal(events.length, 1);
  assert.equal(events[0].pointerId, 4);
  assert.equal(events[0].x, 9);

  // Top-level coordinate fallback when neither list exists.
  events.length = 0;
  touch.dispatch('touchstart', { clientX: 21, clientY: 22 });
  assert.equal(events.length, 1);
  assert.equal(events[0].x, 21);
  assert.equal(events[0].y, 22);

  // Empty payloads never throw and emit nothing.
  events.length = 0;
  touch.dispatch('touchend', {});
  touch.dispatch('touchcancel', undefined);
  touch.dispatch('touchmove', { changedTouches: [{ identifier: 0 }] });
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'pointermove');
  assert.equal(events[0].x, 0);
  assert.equal(events[0].y, 0);

  assert.throws(() => host.onInput('not-a-function'), TypeError);
});

test('onInput wx-env shim integration and unsubscribe removes listeners', () => {
  const { wx } = createWxEnv({ systemInfo: { windowWidth: 390, windowHeight: 844, pixelRatio: 2 } });
  const host = createWxAirHost({ wx });
  const events = [];
  const off = host.onInput((ev) => events.push(ev));
  wx.__audit_dispatchTouch('start', { changedTouches: [{ identifier: 0, clientX: 12, clientY: 34 }] });
  wx.__audit_dispatchTouch('move', { changedTouches: [{ identifier: 0, clientX: 13, clientY: 35 }] });
  wx.__audit_dispatchTouch('end', { changedTouches: [{ identifier: 0, clientX: 13, clientY: 35 }] });
  assert.equal(events.length, 3);
  assert.equal(events[0].type, 'pointerdown');
  assert.equal(events[0].x, 12);
  assert.equal(events[0].y, 34);
  assert.equal(events[0].button, 0);
  assert.equal(events[0].buttons, 1);
  assert.equal(events[0].pointerId, 0);
  assert.equal(events[0].pointerType, 'touch');
  assert.equal(typeof events[0].timeStamp, 'number');
  assert.equal(events[1].type, 'pointermove');
  assert.equal(events[2].type, 'pointerup');
  assert.equal(events[2].buttons, 0);

  off();
  const listeners = wx.__audit_getState().listeners;
  assert.equal(listeners.some((l) => l.event.startsWith('touch')), false);
  const countBefore = events.length;
  wx.__audit_dispatchTouch('start', { changedTouches: [{ identifier: 0, clientX: 1, clientY: 1 }] });
  assert.equal(events.length, countBefore);
});

test('onInput touch sequence drives the air-input bridge: tap synthesizes click with no compat mouse events', async () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<button id="tap">Tap</button>';
  const button = doc.getElementById('tap');
  const layout = new Map([[button, { x: 0, y: 0, width: 200, height: 100 }]]);
  const touch = createTouchWx();
  const host = createWxAirHost({ wx: touch.wx, now: () => 1000 });
  const log = [];
  for (const type of ['pointerdown', 'pointerup', 'click', 'mousedown', 'mouseup', 'touchstart', 'touchend']) {
    button.addEventListener(type, (ev) => log.push({
      type,
      pointerType: ev.pointerType,
      pointerId: ev.pointerId,
      x: ev.x,
      y: ev.y,
    }));
  }
  const core = await loadCoreHandle();
  const bridge = createAirInputBridge({
    doc,
    platform: host,
    getLayoutOf: (node) => layout.get(node) || null,
    getViewport: () => ({ width: 390, height: 844, dpr: 2 }),
    core,
  });
  assert.equal(bridge.connect(), true);
  touch.dispatch('touchstart', { changedTouches: [{ identifier: 3, clientX: 50, clientY: 40 }] });
  touch.dispatch('touchend', { changedTouches: [{ identifier: 3, clientX: 51, clientY: 41 }] });

  assert.deepEqual(log.map((e) => e.type), ['pointerdown', 'pointerup', 'click']);
  assert.equal(log[0].pointerType, 'touch');
  assert.equal(log[0].pointerId, 3);
  assert.equal(log[0].x, 50);
  assert.equal(log[0].y, 40);
  assert.equal(log[2].x, 51);
  assert.equal(log[2].y, 41);
  assert.equal(bridge.getState().stats.clicks, 1);
  assert.equal(bridge.getState().stats.compatMouse, 0);
  assert.equal(bridge.getState().stats.hits, 2);
  assert.equal(bridge.getState().stats.hitTestErrors, 0);

  assert.equal(bridge.disconnect(), true);
  const before = log.length;
  touch.dispatch('touchstart', { changedTouches: [{ identifier: 3, clientX: 50, clientY: 40 }] });
  assert.equal(log.length, before, 'bridge.disconnect() unsubscribes through the host unsubscribe');
});

test('M232 air-input bridge hit tests fail closed without a core or without CAP_HIT_TEST', async () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<button id="tap">Tap</button>';
  const button = doc.getElementById('tap');
  const layout = new Map([[button, { x: 0, y: 0, width: 200, height: 100 }]]);
  const touch = createTouchWx();
  const host = createWxAirHost({ wx: touch.wx, now: () => 1000 });
  const log = [];
  for (const type of ['pointerdown', 'pointerup', 'click']) {
    button.addEventListener(type, (ev) => log.push({ type, x: ev.x, y: ev.y }));
  }

  // No core at all: hit tests fail closed (no events dispatched, error counter increments).
  const noCoreBridge = createAirInputBridge({
    doc,
    platform: host,
    getLayoutOf: (node) => layout.get(node) || null,
    getViewport: () => ({ width: 390, height: 844, dpr: 2 }),
  });
  assert.equal(noCoreBridge.connect(), true);
  touch.dispatch('touchstart', { changedTouches: [{ identifier: 1, clientX: 50, clientY: 40 }] });
  touch.dispatch('touchend', { changedTouches: [{ identifier: 1, clientX: 51, clientY: 41 }] });
  assert.deepEqual(log, [], 'missing core must not dispatch pointer events or clicks');
  assert.equal(noCoreBridge.getState().stats.hits, 0);
  assert.ok(noCoreBridge.getState().stats.hitTestErrors >= 1, 'missing core increments hitTestErrors');
  noCoreBridge.disconnect();

  // A core without CAP_HIT_TEST (0x100) is rejected eagerly fail-closed.
  const core = await loadCoreHandle();
  const noHitCore = {
    exports: { ...core.exports, air_core_capabilities: () => 0x1e },
    memory: core.memory,
    capabilities: 0x1e,
  };
  assert.throws(
    () => createAirInputBridge({
      doc,
      platform: host,
      getLayoutOf: (node) => layout.get(node) || null,
      getViewport: () => ({ width: 390, height: 844, dpr: 2 }),
      core: noHitCore,
    }),
    (e) => e && e.code === 'HIT_CORE_ADAPTER_CAPABILITY_MISSING',
  );

  // A wrong core ABI version (v1) is rejected eagerly fail-closed.
  const v1Core = {
    exports: { ...core.exports, air_core_abi_version: () => 1 },
    memory: core.memory,
  };
  assert.throws(
    () => createAirInputBridge({
      doc,
      platform: host,
      getLayoutOf: (node) => layout.get(node) || null,
      getViewport: () => ({ width: 390, height: 844, dpr: 2 }),
      core: v1Core,
    }),
    (e) => e && e.code === 'HIT_CORE_ADAPTER_CORE_ABI_VERSION_MISMATCH',
  );
});

test('onInput falls back to screen canvas pointer listeners when wx touch APIs are absent', () => {
  const listeners = new Map();
  const addCalls = [];
  const removeCalls = [];
  const canvas = {
    getBoundingClientRect: () => ({ left: 10, top: 5, width: 300, height: 150 }),
    addEventListener(type, fn) {
      addCalls.push([type, fn]);
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      removeCalls.push([type, fn]);
      const arr = listeners.get(type) || [];
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
  };
  const host = createWxAirHost({ wx: {}, screenCanvas: canvas, now: () => 9 });
  const events = [];
  const off = host.onInput((ev) => events.push(ev));
  assert.deepEqual(addCalls.map((c) => c[0]), ['pointerdown', 'pointermove', 'pointerup', 'pointercancel']);

  for (const fn of listeners.get('pointerdown')) {
    fn({ clientX: 50, clientY: 60, pointerId: 7, pointerType: 'mouse', button: 0, buttons: 1 });
  }
  assert.deepEqual(events, [{
    type: 'pointerdown', x: 40, y: 55, button: 0, buttons: 1, pointerId: 7, pointerType: 'mouse', timeStamp: 9,
  }]);
  for (const fn of listeners.get('pointerup')) {
    fn({ x: 20, y: 30, pointerId: 7 });
  }
  assert.deepEqual(events[1], {
    type: 'pointerup', x: 20, y: 30, button: 0, buttons: 0, pointerId: 7, pointerType: 'touch', timeStamp: 9,
  });

  off();
  assert.equal(removeCalls.length, 4);
  assert.equal((listeners.get('pointerdown') || []).length, 0);

  const hostNoInput = createWxAirHost({ wx: {}, screenCanvas: {} });
  assert.throws(
    () => hostNoInput.onInput(() => {}),
    (err) => err instanceof WxAirHostError && err.code === WX_AIR_HOST_ERROR_CODES.INPUT_UNAVAILABLE,
  );
});

// --- onResize --------------------------------------------------------------

test('onResize subscribes wx.onWindowResize, reports payload/live viewports, and unsubscribes via offWindowResize', () => {
  let info = { windowWidth: 390, windowHeight: 844, pixelRatio: 2 };
  const handlers = [];
  const offCalls = [];
  const wx = {
    getWindowInfo: () => ({ ...info }),
    onWindowResize(fn) { handlers.push(fn); },
    offWindowResize(fn) { offCalls.push(fn); },
  };
  const host = createWxAirHost({ wx });
  const seen = [];
  const off = host.onResize((vp) => seen.push(vp));
  assert.equal(handlers.length, 1);

  handlers[0]({ windowWidth: 400, windowHeight: 800, pixelRatio: 3 });
  assert.deepEqual(seen[0], { width: 400, height: 800, dpr: 3 });

  handlers[0]({ windowWidth: 410, windowHeight: 810 });
  assert.deepEqual(seen[1], { width: 410, height: 810, dpr: 2 }, 'payload without pixelRatio keeps live dpr');

  handlers[0]({});
  assert.deepEqual(seen[2], { width: 390, height: 844, dpr: 2 }, 'missing payload dimensions use live viewport');

  off();
  assert.deepEqual(offCalls, [handlers[0]]);
  handlers[0]({ windowWidth: 1, windowHeight: 1 });
  assert.equal(seen.length, 3);

  assert.throws(() => host.onResize('nope'), TypeError);
  const hostNoResize = createWxAirHost({ wx: {} });
  assert.throws(
    () => hostNoResize.onResize(() => {}),
    (err) => err instanceof WxAirHostError && err.code === WX_AIR_HOST_ERROR_CODES.RESIZE_UNAVAILABLE,
  );
});

test('onResize wx-env shim integration updates getViewport and cleans up listeners', () => {
  const { wx } = createWxEnv({ systemInfo: { windowWidth: 390, windowHeight: 844, pixelRatio: 2 } });
  const host = createWxAirHost({ wx });
  const seen = [];
  const off = host.onResize((vp) => seen.push(vp));
  wx.__audit_dispatchResize({ windowWidth: 500, windowHeight: 900 });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], { width: 500, height: 900, dpr: 2 });
  assert.deepEqual(host.getViewport(), { width: 500, height: 900, dpr: 2 });

  off();
  assert.equal(wx.__audit_getState().listeners.some((l) => l.event === 'windowresize'), false);
  wx.__audit_dispatchResize({ windowWidth: 600, windowHeight: 1000 });
  assert.equal(seen.length, 1);
  assert.deepEqual(host.getViewport(), { width: 600, height: 1000, dpr: 2 });
});

// --- createDocumentShim ----------------------------------------------------

test('createDocumentShim delegates to a supplied factory and fails fast with a descriptive error otherwise', () => {
  const host = createWxAirHost({ wx: {} });
  const err = (() => { try { host.createDocumentShim(); return null; } catch (e) { return e; } })();
  assert.ok(err instanceof WxAirHostError);
  assert.equal(err.code, WX_AIR_HOST_ERROR_CODES.DOCUMENT_SHIM_UNAVAILABLE);
  assert.match(err.message, /VirtualDocument/);
  assert.match(err.message, /options\.doc/);
  assert.match(err.message, /options\.createDocumentShim/);
  assert.throws(() => host.createDocumentShim('not-a-function'), (e) => e.code === WX_AIR_HOST_ERROR_CODES.DOCUMENT_SHIM_UNAVAILABLE);

  const seenHosts = [];
  const optionsFactory = (h) => { seenHosts.push(h); return { docFrom: 'options' }; };
  const hostWithFactory = createWxAirHost({ wx: {}, createDocumentShim: optionsFactory });
  assert.deepEqual(hostWithFactory.createDocumentShim(), { docFrom: 'options' });
  assert.equal(seenHosts[0], hostWithFactory);

  const argFactory = (h) => { seenHosts.push(h); return { docFrom: 'arg' }; };
  assert.deepEqual(hostWithFactory.createDocumentShim(argFactory), { docFrom: 'arg' });
  assert.equal(seenHosts[1], hostWithFactory);
});

// --- dispose ---------------------------------------------------------------

test('dispose cancels pending frames, unsubscribes input/resize, is idempotent, and fails closed afterwards', () => {
  const touch = createTouchWx();
  const rafCbs = [];
  const cafIds = [];
  const resizeHandlers = [];
  const resizeOffs = [];
  const canvas = {
    requestAnimationFrame(cb) { rafCbs.push(cb); return 88; },
    cancelAnimationFrame(id) { cafIds.push(id); },
  };
  const wx = {
    ...touch.wx,
    createCanvas: () => canvas,
    onWindowResize(fn) { resizeHandlers.push(fn); },
    offWindowResize(fn) { resizeOffs.push(fn); },
  };
  const host = createWxAirHost({ wx });
  const inputEvents = [];
  const resizeEvents = [];
  host.onInput((ev) => inputEvents.push(ev));
  host.onResize((vp) => resizeEvents.push(vp));
  host.requestFrame(() => {});

  const first = host.dispose();
  assert.deepEqual(first, { disposed: true, alreadyDisposed: false });
  assert.deepEqual(cafIds, [88]);
  assert.equal(touch.offCalls.length, 4);
  assert.equal(resizeOffs.length, 1);
  assert.deepEqual(host.dispose(), { disposed: true, alreadyDisposed: true });
  assert.equal(touch.offCalls.length, 4, 'second dispose does not double-unsubscribe');

  touch.dispatch('touchstart', { changedTouches: [{ identifier: 0, clientX: 1, clientY: 1 }] });
  assert.equal(inputEvents.length, 0);
  resizeHandlers[0]({ windowWidth: 1, windowHeight: 1 });
  assert.equal(resizeEvents.length, 0);

  assert.throws(
    () => host.requestFrame(() => {}),
    (err) => err instanceof WxAirHostError && err.code === WX_AIR_HOST_ERROR_CODES.DISPOSED,
  );
  assert.throws(
    () => host.onInput(() => {}),
    (err) => err.code === WX_AIR_HOST_ERROR_CODES.DISPOSED,
  );
  assert.throws(
    () => host.onResize(() => {}),
    (err) => err.code === WX_AIR_HOST_ERROR_CODES.DISPOSED,
  );
});

// --- JSVM / runtime hygiene ------------------------------------------------

test('wx air host source modules contain no eval/new Function/node: imports/TextEncoder-TextDecoder/DOM globals', () => {
  const sources = [
    'src/platform/wx/wx-air-host.mjs',
    'src/platform/wx/wx-glyph-raster.mjs',
    'src/platform/wx/wx-image-decode.mjs',
  ];
  for (const rel of sources) {
    const filePath = path.join(AUDIT_ROOT, rel);
    const source = fs.readFileSync(filePath, 'utf8');
    assert.equal(/\beval\s*\(/.test(source), false, `${rel}: eval() is banned in WeChat JSVM`);
    assert.equal(/new\s+Function/.test(source), false, `${rel}: new Function is banned in WeChat JSVM`);
    assert.equal(/\bFunction\s*\(/.test(source), false, `${rel}: Function constructor calls are banned`);
    assert.equal(/from\s+['"]node:/.test(source), false, `${rel}: node: imports are forbidden in src/`);
    assert.equal(/import\s*\(\s*['"]node:/.test(source), false, `${rel}: dynamic node: imports are forbidden`);
    assert.equal(/\brequire\s*\(/.test(source), false, `${rel}: require() is forbidden in src/`);
    assert.equal(/\bnew\s+Text(?:En|De)coder\b/.test(source), false, `${rel}: TextEncoder/TextDecoder must not be required`);
    assert.equal(/\bText(?:En|De)coder\s*\(/.test(source), false, `${rel}: TextEncoder/TextDecoder calls are forbidden`);
    assert.equal(/\bText(?:En|De)coder\s*\./.test(source), false, `${rel}: static TextEncoder/TextDecoder access is forbidden`);
    assert.equal(source.includes('\r'), false, `${rel}: must use LF line endings`);
  }
  const hostSource = fs.readFileSync(path.join(AUDIT_ROOT, sources[0]), 'utf8');
  for (const name of PLATFORM_METHODS) {
    assert.ok(hostSource.includes(name), `wx-air-host.mjs must reference ${name}`);
  }
  assert.ok(hostSource.includes('export function createWxAirHost'));
  const glyphSource = fs.readFileSync(path.join(AUDIT_ROOT, sources[1]), 'utf8');
  assert.ok(glyphSource.includes('export async function loadWxFontBytes'));
  assert.ok(glyphSource.includes('export function rasterizeWxGlyph'));
  const imageSource = fs.readFileSync(path.join(AUDIT_ROOT, sources[2]), 'utf8');
  assert.ok(imageSource.includes('export async function decodeWxImage'));
});
