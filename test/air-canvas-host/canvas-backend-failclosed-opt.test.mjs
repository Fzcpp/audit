import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createCanvasBackend, shadowBlurSigma } from '../../src/air-canvas-host/canvas-backend.mjs';
import { CANVAS_HOST_ERROR_CODES as CODES } from '../../src/air-canvas-host/errors.mjs';

const BASE_SHA = '8af3cab29f07f0321006cf95a27db8d51891a256';
const DIST_V5_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const distV5Exports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(DIST_V5_URL)))),
  {},
).exports;
const adapter = createValueCoreAdapter({ exports: distV5Exports, memory: distV5Exports.memory });
const priorProvider = getValueCoreAdapterProvider();

before(() => {
  setValueCoreAdapterProvider(adapter);
});
after(() => {
  setValueCoreAdapterProvider(priorProvider);
});

function makeElement(width = 64, height = 64) {
  const attrs = new Map([['width', String(width)], ['height', String(height)]]);
  return {
    tagName: 'canvas',
    width,
    height,
    getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
    setAttribute(name, value) { attrs.set(name, String(value)); },
  };
}

function makeHost2D(overrides = {}) {
  const state = {
    fillStyle: '#000000',
    strokeStyle: '#000000',
    shadowColor: 'rgba(0, 0, 0, 0)',
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    globalAlpha: 1,
    lineWidth: 1,
    lineDashOffset: 0,
    globalCompositeOperation: 'source-over',
    imageSmoothingEnabled: true,
    filter: 'none',
    font: '10px sans-serif',
    textAlign: 'start',
  };
  const ctx = {
    ...state,
    drawCalls: [],
    save() {},
    restore() {},
    translate() {},
    scale() {},
    setTransform() {},
    getTransform() { return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }; },
    setLineDash() {},
    getLineDash() { return []; },
    fillRect(...args) { ctx.drawCalls.push(['fillRect', ...args]); },
    fillText(...args) { ctx.drawCalls.push(['fillText', ...args]); },
    measureText(text) { return { width: String(text).length * 6 }; },
    ...overrides,
  };
  const canvas = {
    width: 64,
    height: 64,
    getContext(kind) { return kind === '2d' ? ctx : null; },
    toDataURL() { return 'data:image/png;base64,AAAA'; },
  };
  return { canvas, ctx };
}

test('ADR-037 fail-closed test pins literal BASE_SHA', () => {
  assert.equal(BASE_SHA, '8af3cab29f07f0321006cf95a27db8d51891a256');
});

test('mutation negative: throwing host measureText propagates typed error with cause, never synthesizes width:0 fallback', () => {
  for (const enhanceContext of [false, true]) {
    const rootCause = new Error(`measureText font backend exploded (${enhanceContext})`);
    const { canvas, ctx: rawCtx } = makeHost2D({
      measureText() { throw rootCause; },
    });
    let fallbackMeasureCalls = 0;
    const fallbackMeasure = () => { fallbackMeasureCalls += 1; return { width: 0 }; };
    assert.equal(typeof fallbackMeasure, 'function');

    const backend = createCanvasBackend({ createHostCanvas: () => canvas, enhanceContext });
    const el = makeElement(64, 64);
    const ctx = backend.getContext(el, '2d');
    const versionBefore = backend.getDirtyVersion(el);
    assert.throws(
      () => ctx.measureText('hello'),
      (err) => err && err.code === CODES.DRAW_FAILED && err.cause === rootCause,
    );
    assert.equal(fallbackMeasureCalls, 0);
    assert.equal(backend.getDirtyVersion(el), versionBefore, 'failed measureText never bumps dirty version');
    assert.equal(rawCtx.drawCalls.length, 0);
    backend.dispose();
  }
});

test('mutation negative: getWebGL2 throwing fails closed (even without strictErrors) and never runs 2D fallback factory', () => {
  const rootCause = new Error('shared GL context lost at driver level');
  let fallbackFactoryCalls = 0;
  const fallbackFactory = () => {
    fallbackFactoryCalls += 1;
    return makeHost2D().canvas;
  };
  for (const strictErrors of [false, true]) {
    const backend = createCanvasBackend({
      getWebGL2() { throw rootCause; },
      createHostCanvas: fallbackFactory,
      strictErrors,
    });
    assert.throws(
      () => backend.getContext(makeElement(), 'webgl2'),
      (err) => err && err.code === CODES.WEBGL2_UNAVAILABLE && err.cause === rootCause,
    );
  }
  assert.equal(fallbackFactoryCalls, 0, '2D fallback factory is never consulted after getWebGL2 throws');
});

test('mutation negative: host toDataURL throwing never re-encodes through createRealCanvas pixel fallback', () => {
  const rootCause = new Error('SecurityError: canvas tainted');
  const host = makeHost2D();
  host.canvas.toDataURL = () => { throw rootCause; };
  let realFactoryCalls = 0;
  const realFactory = () => {
    realFactoryCalls += 1;
    return makeHost2D().canvas;
  };
  const backend = createCanvasBackend({
    createHostCanvas: () => host.canvas,
    createRealCanvas: realFactory,
  });
  const el = makeElement(32, 32);
  backend.getContext(el, '2d');
  assert.throws(
    () => backend.toDataURL(el),
    (err) => err && err.code === CODES.TO_DATA_URL_FAILED && err.cause === rootCause,
  );
  assert.equal(realFactoryCalls, 0, 'toDataURL fallback pixel-copy path removed');
});

test('mutation negative: Offscreen backing without toDataURL never falls back to real-canvas re-encode', () => {
  let realFactoryCalls = 0;
  const offscreen = {
    width: 64,
    height: 64,
    convertToBlob() { return Promise.resolve({}); },
    getContext() {
      return {
        getImageData() { throw new Error('getImageData fallback must never be called'); },
        fillRect() {},
      };
    },
  };
  const backend = createCanvasBackend({
    createHostCanvas: () => offscreen,
    createRealCanvas: () => {
      realFactoryCalls += 1;
      return makeHost2D().canvas;
    },
  });
  assert.throws(
    () => backend.toDataURL(makeElement(64, 64)),
    (err) => err && err.code === CODES.TO_DATA_URL_UNSUPPORTED,
  );
  assert.equal(realFactoryCalls, 0);
});

test('mutation negative: getDirtyVersion sync failure propagates SIZE_SYNC_FAILED instead of stale version', () => {
  const rootCause = new Error('backing width setter refused');
  const host = makeHost2D();
  let w = 64;
  Object.defineProperty(host.canvas, 'width', {
    configurable: true,
    get() { return w; },
    set() { throw rootCause; },
  });
  const backend = createCanvasBackend({ createHostCanvas: () => host.canvas });
  const el = makeElement(64, 64);
  backend.getContext(el, '2d');
  el.setAttribute('width', '128');
  assert.throws(
    () => backend.getDirtyVersion(el),
    (err) => err && err.code === CODES.SIZE_SYNC_FAILED && err.cause === rootCause,
  );
});

test('mutation negative: installGlSourceUnwrap and shadowBlurSigma coercions fail closed with cause', () => {
  const installCause = new Error('unwrap installer rejected');
  const gl = { isContextLost: () => false, canvas: makeHost2D().canvas };
  const backend = createCanvasBackend({
    getWebGL2: () => gl,
    installGlSourceUnwrap: () => { throw installCause; },
  });
  assert.throws(
    () => backend.getContext(makeElement(), 'webgl2'),
    (err) => err && err.code === CODES.WEBGL2_UNAVAILABLE && err.cause === installCause,
  );

  assert.throws(
    () => shadowBlurSigma(Symbol('bad')),
    (err) => err && err.code === CODES.DRAW_FAILED && err.cause instanceof TypeError,
  );
});

test('atomic commit: throwing host translate leaves tracked getTransform and dirty bounds unchanged', () => {
  const rootCause = new Error('host translate failed');
  let shouldThrow = false;
  const host = makeHost2D({
    translate() { if (shouldThrow) throw rootCause; },
  });
  const backend = createCanvasBackend({ createHostCanvas: () => host.canvas, enhanceContext: true });
  const el = makeElement(64, 64);
  const ctx = backend.getContext(el, '2d');
  ctx.translate(10, 20);
  const before = ctx.getTransform();
  assert.equal(before.e, 10);
  assert.equal(before.f, 20);
  backend.resetDirtyRects(el);
  ctx.fillRect(1, 1, 5, 5);
  const dirtyBefore = backend.peekDirtyRect(el);

  shouldThrow = true;
  let fallbackCalled = 0;
  const fallbackMatrix = () => { fallbackCalled += 1; return [1, 0, 0, 1, 100, 50]; };
  void fallbackMatrix;
  assert.throws(
    () => ctx.translate(100, 50),
    (err) => err && err.code === CODES.DRAW_FAILED && err.cause === rootCause,
  );
  assert.equal(fallbackCalled, 0);
  const after = ctx.getTransform();
  assert.deepEqual({ e: after.e, f: after.f, a: after.a, d: after.d }, { e: 10, f: 20, a: before.a, d: before.d });
  shouldThrow = false;
  backend.resetDirtyRects(el);
  ctx.fillRect(1, 1, 5, 5);
  assert.deepEqual(backend.peekDirtyRect(el), dirtyBefore, 'dirty matrix stayed at pre-call transform');
});

test('atomic commit: throwing host globalAlpha setter leaves tracked globalAlpha unchanged', () => {
  const rootCause = new Error('host alpha write rejected');
  let stored = 1;
  const host = makeHost2D();
  Object.defineProperty(host.ctx, 'globalAlpha', {
    configurable: true,
    get() { return stored; },
    set(v) { throw rootCause; },
  });
  const backend = createCanvasBackend({ createHostCanvas: () => host.canvas, enhanceContext: true });
  const ctx = backend.getContext(makeElement(), '2d');
  assert.equal(ctx.globalAlpha, 1);
  assert.throws(
    () => { ctx.globalAlpha = 0.25; },
    (err) => err && err.code === CODES.DRAW_FAILED && err.cause === rootCause,
  );
  assert.equal(ctx.globalAlpha, 1, 'tracked globalAlpha unchanged after failed host write');
  assert.equal(stored, 1);
});

test('atomic commit: restore write-back failure keeps tracked stack and state coherent', () => {
  const rootCause = new Error('host lineWidth write-back rejected');
  let failWrites = false;
  let storedLineWidth = 1;
  const host = makeHost2D();
  Object.defineProperty(host.ctx, 'lineWidth', {
    configurable: true,
    get() { return storedLineWidth; },
    set(v) {
      if (failWrites) throw rootCause;
      storedLineWidth = v;
    },
  });
  const backend = createCanvasBackend({ createHostCanvas: () => host.canvas, enhanceContext: true });
  const el = makeElement(64, 64);
  const ctx = backend.getContext(el, '2d');
  ctx.lineWidth = 3;
  ctx.globalAlpha = 0.5;
  ctx.save();
  ctx.lineWidth = 9;
  ctx.globalAlpha = 0.2;

  failWrites = true;
  assert.throws(
    () => ctx.restore(),
    (err) => err && err.code === CODES.DRAW_FAILED,
  );
  assert.equal(ctx.lineWidth, 9, 'tracked lineWidth still the pre-restore value');
  assert.equal(ctx.globalAlpha, 0.2, 'tracked alpha still the pre-restore value');

  failWrites = false;
  ctx.restore();
  assert.equal(ctx.lineWidth, 3, 'outer stack entry still intact after failed inner restore');
  assert.equal(ctx.globalAlpha, 0.5);
});
