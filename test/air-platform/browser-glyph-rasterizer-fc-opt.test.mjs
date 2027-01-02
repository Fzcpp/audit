import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  DEFAULT_GLYPH_PADDING,
  MIN_GLYPH_DESCENT_RATIO,
  MAX_GLYPH_METRIC_RATIO,
  buildGlyphFontString,
  createGlyphRasterizer,
} from '../../src/air-platform/browser-glyph-rasterizer.mjs';
import { createFake2dContext, createFakeEnv } from './helpers.mjs';

const BASE_SHA = '9a13f2dc8c5ef134ff2f798d10a7a800abb351c1';
const SRC_PATH = new URL('../../src/air-platform/browser-glyph-rasterizer.mjs', import.meta.url);
const SRC_TEXT = readFileSync(SRC_PATH, 'utf8');
const FONT = { family: 'Noto Sans SC', weight: 700, style: 'normal', sizePx: 16 };

function envWithCtx(ctx) {
  const env = createFakeEnv();
  env.offscreenCanvasFactory = (width, height) => ({
    width,
    height,
    getContext(type) {
      return type === '2d' ? ctx : null;
    },
  });
  return env;
}

function assertTypedErrorWithCause(fn, Ctor, cause) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Ctor, `expected ${Ctor.name}, got ${caught && caught.constructor && caught.constructor.name}`);
  assert.equal(caught.cause, cause, 'typed error must carry original failure as cause');
  return caught;
}

test('M1252 provenance: BASE_SHA and source slice pin fail-closed single path', () => {
  assert.equal(BASE_SHA, '9a13f2dc8c5ef134ff2f798d10a7a800abb351c1');
  assert.equal(BASE_SHA.length, 40);
  const start = SRC_TEXT.indexOf('function measureVerticalCell(');
  const end = SRC_TEXT.indexOf('function isDetachedBuffer(');
  assert.ok(start >= 0 && end > start, 'source slice boundaries present');
  const slice = SRC_TEXT.slice(start, end);
  assert.equal(slice.includes('catch {'), false, 'no bare catch in measurement/context-state slice');
  assert.equal(/catch\s*\{/.test(slice), false);
  const isDetachedSlice = SRC_TEXT.slice(end, SRC_TEXT.indexOf('function validateFontBytes(', end));
  assert.equal(isDetachedSlice.includes('catch'), false, 'isDetachedBuffer probes without try/catch');
  assert.equal(SRC_TEXT.includes('node:'), false, 'source must not import node builtins');
  assert.equal(SRC_TEXT.includes('\r'), false, 'source must use LF line endings');
});

test('loadFont detached buffer probe rejects detached ArrayBuffer and Uint8Array and accepts live views', async () => {
  const env = createFakeEnv();
  const rasterizer = createGlyphRasterizer({ env });

  const rawAb = new ArrayBuffer(16);
  structuredClone(rawAb, { transfer: [rawAb] });
  assert.equal(rawAb.detached, true);
  await assert.rejects(() => rasterizer.loadFont('DetachedAB', rawAb), TypeError);

  const viewBuf = new ArrayBuffer(32);
  const detachedView = new Uint8Array(viewBuf, 8, 4);
  structuredClone(viewBuf, { transfer: [viewBuf] });
  assert.equal(viewBuf.detached, true);
  await assert.rejects(() => rasterizer.loadFont('DetachedView', detachedView), TypeError);
  assert.equal(rasterizer.hasFamily('DetachedAB'), false);
  assert.equal(rasterizer.hasFamily('DetachedView'), false);

  const liveBuf = new ArrayBuffer(32);
  const liveView = new Uint8Array(liveBuf, 16, 0);
  assert.equal(liveView.byteLength, 0);
  assert.deepEqual(await rasterizer.loadFont('LiveZeroLenView', liveView), { family: 'LiveZeroLenView' });
  assert.deepEqual(await rasterizer.loadFont('LiveAB', new ArrayBuffer(0)), { family: 'LiveAB' });
});

test('export surface and fn.length stay unchanged and healthy rasterization preserves invariants', () => {
  assert.equal(DEFAULT_GLYPH_PADDING, 2);
  assert.equal(MIN_GLYPH_DESCENT_RATIO, 0.25);
  assert.equal(MAX_GLYPH_METRIC_RATIO, 1.4);
  assert.equal(typeof buildGlyphFontString, 'function');
  assert.equal(buildGlyphFontString.length, 1);
  assert.equal(typeof createGlyphRasterizer, 'function');
  assert.equal(createGlyphRasterizer.length, 0);

  const ctx = createFake2dContext({});
  ctx.measureText = () => ({ actualBoundingBoxAscent: 15, actualBoundingBoxDescent: 4 });
  const rasterizer = createGlyphRasterizer({ env: envWithCtx(ctx) });
  const glyph = rasterizer.rasterizeGlyph(0x67, FONT);
  assert.ok(Object.isFrozen(glyph));
  assert.equal(glyph.data instanceof Uint8Array, true);
  assert.equal(glyph.data.length, glyph.width * glyph.height);
  assert.equal(glyph.width, Math.ceil(16) + 2 * glyph.padding);
  assert.ok(glyph.baselineY >= 15 + 1);
  assert.ok(glyph.height - glyph.baselineY >= Math.ceil(16 * MIN_GLYPH_DESCENT_RATIO));
  assert.ok(glyph.width <= 4096 && glyph.height <= 4096);
});

test('mutation negative: throwing measureText fails closed with cause and never fabricates blank/floor bitmap', () => {
  const boom = new Error('measureText host failure');
  let measureCalls = 0;
  let fillTextCalls = 0;
  let getImageDataCalls = 0;
  const ctx = createFake2dContext({});
  ctx.measureText = () => {
    measureCalls += 1;
    throw boom;
  };
  const baseFill = ctx.fillText.bind(ctx);
  ctx.fillText = (...args) => {
    fillTextCalls += 1;
    return baseFill(...args);
  };
  const baseGetImageData = ctx.getImageData.bind(ctx);
  ctx.getImageData = (...args) => {
    getImageDataCalls += 1;
    return baseGetImageData(...args);
  };
  const rasterizer = createGlyphRasterizer({ env: envWithCtx(ctx) });
  assertTypedErrorWithCause(() => rasterizer.rasterizeGlyph(65, FONT), Error, boom);
  assert.equal(measureCalls, 1);
  assert.equal(fillTextCalls, 0, 'fallback draw leg must never run after measureText failure');
  assert.equal(getImageDataCalls, 0, 'fallback pixel readback must never run after measureText failure');
  assert.equal(rasterizer.getCacheSize(), 0);
  assert.equal(rasterizer.getStats().failures, 1);
});

test('mutation negative: throwing metric getter and invalid metric values fail closed without fallback', () => {
  const getterBoom = new Error('metric getter boom');
  const ctx1 = createFake2dContext({});
  ctx1.measureText = () => {
    const m = {};
    Object.defineProperty(m, 'actualBoundingBoxAscent', {
      get() {
        throw getterBoom;
      },
    });
    return m;
  };
  const r1 = createGlyphRasterizer({ env: envWithCtx(ctx1) });
  assert.throws(() => r1.rasterizeGlyph(65, FONT), (err) => err === getterBoom || err.cause === getterBoom);
  assert.equal(r1.getCacheSize(), 0);

  for (const bad of [-1, NaN, Infinity, '12', {}]) {
    const ctx = createFake2dContext({});
    ctx.measureText = () => ({ actualBoundingBoxDescent: bad });
    const rasterizer = createGlyphRasterizer({ env: envWithCtx(ctx) });
    assert.throws(() => rasterizer.rasterizeGlyph(65, FONT), TypeError);
    assert.equal(rasterizer.getCacheSize(), 0);
    assert.equal(rasterizer.getStats().failures, 1);
  }
});

test('mutation negative: throwing ctx.font getter and non-callable fillText fail closed instead of fallback', () => {
  const fontBoom = new Error('font getter boom');
  const ctx1 = createFake2dContext({});
  Object.defineProperty(ctx1, 'font', {
    configurable: true,
    get() {
      throw fontBoom;
    },
    set() {},
  });
  const r1 = createGlyphRasterizer({ env: envWithCtx(ctx1) });
  assert.throws(() => r1.rasterizeGlyph(65, FONT), (err) => err === fontBoom);
  assert.equal(r1.getCacheSize(), 0);

  const ctx2 = createFake2dContext({});
  ctx2.fillText = undefined;
  const r2 = createGlyphRasterizer({ env: envWithCtx(ctx2) });
  assert.throws(() => r2.rasterizeGlyph(65, FONT), /fillText/);
  assert.equal(r2.getCacheSize(), 0);
});

test('mutation negative: loadFont throwing FontFace and document getters wrap cause without family fallback', async () => {
  const faceBoom = new Error('FontFace getter boom');
  const env1 = createFakeEnv();
  Object.defineProperty(env1, 'FontFace', {
    configurable: true,
    get() {
      throw faceBoom;
    },
  });
  const r1 = createGlyphRasterizer({ env: env1 });
  await assert.rejects(() => r1.loadFont('A', new Uint8Array([1])), (err) => {
    assert.equal(err.cause, faceBoom);
    return /FontFace/.test(err.message);
  });
  assert.equal(r1.hasFamily('A'), false);
  assert.equal(r1.getStats().fontsLoaded, 0);
  assert.equal(r1.getStats().failures, 1);

  const docBoom = new Error('document getter boom');
  const env2 = createFakeEnv();
  Object.defineProperty(env2, 'realDocument', {
    configurable: true,
    get() {
      throw docBoom;
    },
  });
  Object.defineProperty(env2, 'document', {
    configurable: true,
    get() {
      throw docBoom;
    },
  });
  const r2 = createGlyphRasterizer({ env: env2 });
  await assert.rejects(() => r2.loadFont('B', new Uint8Array([1])), (err) => {
    assert.equal(err.cause, docBoom);
    return /fonts\.add/.test(err.message);
  });
  assert.equal(r2.hasFamily('B'), false);
});
