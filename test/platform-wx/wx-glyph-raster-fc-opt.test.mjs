// ADR-037 (M1255) / ADR-038 L1 fail-closed pins for src/platform/wx/wx-glyph-raster.mjs.
// Verifies that swallow catches and error-path fallbacks removed at BASE_SHA stay
// removed under hostile wx/canvas/metrics mutations: bridge failures surface
// WxGlyphRasterError carrying the exact `cause` and NEVER invoke fallback legs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_GLYPH_PADDING,
  MAX_GLYPH_CELL,
  WX_GLYPH_ERROR_CODES,
  WX_GLYPH_RASTER_EVIDENCE_LAYER,
  WX_GLYPH_FONT_DIR_NAME,
  WxGlyphRasterError,
  buildWxGlyphFontString,
  fnv1aHex,
  loadWxFontBytes,
  rasterizeWxGlyph,
  resolveWxRegisteredFamily,
  sanitizeFontFamilyForFile,
} from '../../src/platform/wx/wx-glyph-raster.mjs';

const BASE_SHA = 'ab8841a04ba8dea0a0abfa7f72010018c4ba61b2';
const SRC_URL = new URL('../../src/platform/wx/wx-glyph-raster.mjs', import.meta.url);
const SRC_PATH = fileURLToPath(SRC_URL);
const FONT = { family: 'Noto Sans SC', weight: 400, style: 'normal', sizePx: 16 };

function captureError(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail('expected function to throw, but it returned normally (fallback swallowed failure)');
}

function makeContext(overrides = {}) {
  return {
    font: '',
    textBaseline: '',
    textAlign: '',
    fillStyle: '',
    clearRect() {},
    fillText() {},
    measureText() {
      return {
        width: 10,
        actualBoundingBoxLeft: 0,
        actualBoundingBoxRight: 10,
        actualBoundingBoxAscent: 12,
        actualBoundingBoxDescent: 3,
      };
    },
    getImageData(x, y, w, h) {
      return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
    },
    ...overrides,
  };
}

function makeCanvas(ctx) {
  return { width: 0, height: 0, getContext: (type) => (type === '2d' ? ctx : null) };
}

function makeFontWx(overrides = {}) {
  const calls = { write: [], loadFont: [] };
  const wx = {
    env: { USER_DATA_PATH: 'wxfile://usr' },
    getFileSystemManager() {
      return {
        mkdirSync() {},
        writeFileSync(p, data) { calls.write.push([p, data]); },
      };
    },
    loadFont(p) {
      calls.loadFont.push(p);
      return 'WX-REG-1';
    },
  };
  if (overrides.wx) Object.assign(wx, overrides.wx);
  return { wx, calls };
}

test('ADR-037 static pins: pure LF, zero bare/swallow catches, zero node: imports or globalThis, BASE_SHA resolves', () => {
  const source = fs.readFileSync(SRC_PATH, 'utf8');
  assert.equal(source.includes('\r'), false, 'pure LF');
  assert.equal(/catch\s*\{/.test(source), false, 'no bare catch {} blocks');
  assert.equal(/from\s+['"]node:/.test(source), false, 'zero node: imports');
  assert.equal(source.includes('globalThis'), false, 'no globalThis token in ES2018 source');

  const baseSource = execFileSync('git', ['show', `${BASE_SHA}:src/platform/wx/wx-glyph-raster.mjs`], {
    encoding: 'utf8',
  });
  assert.ok(baseSource.length > 1000, `BASE_SHA ${BASE_SHA} resolves to baseline wx-glyph-raster.mjs`);
  assert.ok(baseSource.includes('export function rasterizeWxGlyph('));
  assert.ok(baseSource.includes('catch {'));
  assert.equal(execFileSync('git', ['cat-file', '-t', BASE_SHA], { encoding: 'utf8' }).trim(), 'commit');
});

test('public API export keys, constant values, and function arities match BASE_SHA contract', () => {
  assert.equal(WX_GLYPH_RASTER_EVIDENCE_LAYER, 'L1-static-host-shim');
  assert.equal(DEFAULT_GLYPH_PADDING, 2);
  assert.equal(MAX_GLYPH_CELL, 4096);
  assert.equal(WX_GLYPH_FONT_DIR_NAME, '__audit_fonts');
  assert.equal(fnv1aHex(Uint8Array.from([1, 2, 3])).length, 8);
  assert.equal(sanitizeFontFamilyForFile('Noto Sans SC'), 'Noto_Sans_SC');
  assert.equal(WxGlyphRasterError.length, 3);
  assert.equal(fnv1aHex.length, 1);
  assert.equal(sanitizeFontFamilyForFile.length, 1);
  assert.equal(resolveWxRegisteredFamily.length, 2);
  assert.equal(loadWxFontBytes.length, 3);
  assert.equal(buildWxGlyphFontString.length, 1);
  assert.equal(rasterizeWxGlyph.length, 4);
});

test('mutation negative: throwing fontRegistry.get fails closed with REGISTRY_FAILED cause and NEVER falls back to per-wx state or descriptor family', async () => {
  const { wx } = makeFontWx();
  await loadWxFontBytes(wx, 'Noto Sans SC', Uint8Array.from([1, 2, 3]));
  assert.equal(resolveWxRegisteredFamily(wx, 'Noto Sans SC'), 'WX-REG-1');

  const boom = new Error('fontRegistry.get exploded');
  let fallbackLookups = 0;
  const fontRegistry = {
    get() { throw boom; },
  };
  const font = { ...FONT };
  Object.defineProperty(font, 'family', {
    get() {
      fallbackLookups += 1;
      return 'Noto Sans SC';
    },
  });

  const err = captureError(() => buildWxGlyphFontString(font, { wx, fontRegistry }));
  assert.ok(err instanceof WxGlyphRasterError);
  assert.equal(err.code, WX_GLYPH_ERROR_CODES.REGISTRY_FAILED);
  assert.strictEqual(err.cause, boom);
  assert.equal(fallbackLookups, 1, 'only initial descriptor read; per-wx registry fallback NEVER consulted');
});

test('mutation negative: throwing measureText / throwing metric getter fails closed with INVALID_MEASURE cause and NEVER draws or fabricates width 0', () => {
  const measureBoom = new Error('measureText exploded');
  let fillTextCalls = 0;
  let getImageDataCalls = 0;
  const ctx = makeContext({
    measureText() { throw measureBoom; },
    fillText() { fillTextCalls += 1; },
    getImageData() { getImageDataCalls += 1; return { width: 1, height: 1, data: new Uint8ClampedArray(4) }; },
  });
  const err = captureError(() => rasterizeWxGlyph({}, null, 0x41, FONT, { canvas: makeCanvas(ctx) }));
  assert.ok(err instanceof WxGlyphRasterError);
  assert.equal(err.code, WX_GLYPH_ERROR_CODES.INVALID_MEASURE);
  assert.strictEqual(err.cause, measureBoom);
  assert.equal(fillTextCalls, 0, 'fillText fallback NEVER invoked after measureText throws');
  assert.equal(getImageDataCalls, 0, 'blank bitmap pixel fallback NEVER produced');

  const getterBoom = new Error('metrics.width getter exploded');
  const badMetrics = { actualBoundingBoxAscent: 12 };
  Object.defineProperty(badMetrics, 'width', { get() { throw getterBoom; } });
  const ctx2 = makeContext({ measureText: () => badMetrics });
  const err2 = captureError(() => rasterizeWxGlyph({}, null, 0x41, FONT, { canvas: makeCanvas(ctx2) }));
  assert.ok(err2 instanceof WxGlyphRasterError);
  assert.equal(err2.code, WX_GLYPH_ERROR_CODES.INVALID_MEASURE);
  assert.strictEqual(err2.cause, getterBoom);

  const nonFiniteCtx = makeContext({
    measureText: () => ({ width: Number.NaN, actualBoundingBoxAscent: 12 }),
  });
  const err3 = captureError(() => rasterizeWxGlyph({}, null, 0x41, FONT, { canvas: makeCanvas(nonFiniteCtx) }));
  assert.ok(err3 instanceof WxGlyphRasterError);
  assert.equal(err3.code, WX_GLYPH_ERROR_CODES.INVALID_MEASURE);
});

test('mutation negative: fillText / getImageData failures fail closed with cause and NEVER return a blank glyph bitmap', () => {
  const drawBoom = new Error('fillText exploded');
  let pixelsRead = 0;
  const drawCtx = makeContext({
    fillText() { throw drawBoom; },
    getImageData(x, y, w, h) {
      pixelsRead += 1;
      return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
    },
  });
  const drawErr = captureError(() => rasterizeWxGlyph({}, null, 0x41, FONT, { canvas: makeCanvas(drawCtx) }));
  assert.ok(drawErr instanceof WxGlyphRasterError);
  assert.equal(drawErr.code, WX_GLYPH_ERROR_CODES.DRAW_FAILED);
  assert.strictEqual(drawErr.cause, drawBoom);
  assert.equal(pixelsRead, 0, 'pixel readback NEVER runs after fillText fails');

  const readBoom = new Error('getImageData exploded');
  const readCtx = makeContext({ getImageData() { throw readBoom; } });
  const readErr = captureError(() => rasterizeWxGlyph({}, null, 0x41, FONT, { canvas: makeCanvas(readCtx) }));
  assert.ok(readErr instanceof WxGlyphRasterError);
  assert.equal(readErr.code, WX_GLYPH_ERROR_CODES.INVALID_PIXELS);
  assert.strictEqual(readErr.cause, readBoom);
});

test('mutation negative async: getFileSystemManager / mkdirSync failures fail closed with cause and NEVER reach writeFileSync or wx.loadFont', async () => {
  const fsBoom = new Error('getFileSystemManager exploded');
  let writeCalls = 0;
  let loadFontCalls = 0;
  const fsHost = {
    getFileSystemManager() { throw fsBoom; },
    loadFont() { loadFontCalls += 1; return 'SHOULD-NOT-LOAD'; },
  };
  await assert.rejects(
    () => loadWxFontBytes(fsHost, 'A', Uint8Array.from([1, 2]), { registeredFamily: 'FallbackFamily' }),
    (err) => err instanceof WxGlyphRasterError
      && err.code === WX_GLYPH_ERROR_CODES.FS_UNAVAILABLE
      && err.cause === fsBoom,
  );
  assert.equal(loadFontCalls, 0, 'wx.loadFont NEVER invoked after getFileSystemManager throws');

  const mkdirBoom = new Error('mkdirSync EACCES');
  const mkdirHost = {
    getFileSystemManager() {
      return {
        mkdirSync() { throw mkdirBoom; },
        writeFileSync() { writeCalls += 1; },
      };
    },
    loadFont() { loadFontCalls += 1; return 'SHOULD-NOT-LOAD'; },
  };
  await assert.rejects(
    () => loadWxFontBytes(mkdirHost, 'A', Uint8Array.from([1, 2]), { registeredFamily: 'FallbackFamily' }),
    (err) => err instanceof WxGlyphRasterError
      && err.code === WX_GLYPH_ERROR_CODES.WRITE_FAILED
      && err.cause === mkdirBoom,
  );
  assert.equal(writeCalls, 0, 'writeFileSync fallback NEVER runs after mkdirSync fails');
  assert.equal(loadFontCalls, 0, 'wx.loadFont NEVER runs after mkdirSync fails');
});

test('mutation negative async: wx.loadFont null return NEVER substitutes options.registeredFamily or requested family', async () => {
  let loadCalls = 0;
  const nullHost = {
    getFileSystemManager() {
      return { mkdirSync() {}, writeFileSync() {} };
    },
    loadFont() { loadCalls += 1; return null; },
  };
  await assert.rejects(
    () => loadWxFontBytes(nullHost, 'Requested', Uint8Array.from([4, 5]), { registeredFamily: 'RegisteredFallback' }),
    (err) => err instanceof WxGlyphRasterError && err.code === WX_GLYPH_ERROR_CODES.LOADFONT_FAILED,
  );
  assert.equal(loadCalls, 1);
  assert.equal(resolveWxRegisteredFamily(nullHost, 'Requested'), null, 'failed load NEVER records fallback registration');
});

test('L0 / bridge contract preserved: absent fields use spec defaults and unregistered family resolves to requested family without throwing', () => {
  assert.equal(resolveWxRegisteredFamily({}, 'Unregistered'), null);
  assert.equal(resolveWxRegisteredFamily(null, ''), null);
  assert.equal(buildWxGlyphFontString({ family: 'Plain', sizePx: 14 }), 'normal 400 14px "Plain"');

  const ctx = makeContext({
    measureText: () => ({ width: 8, actualBoundingBoxAscent: 10 }),
  });
  const glyph = rasterizeWxGlyph({}, null, 0x41, { family: 'Plain', sizePx: 14 }, { canvas: makeCanvas(ctx) });
  assert.equal(glyph.weight, 400);
  assert.equal(glyph.style, 'normal');
  assert.equal(glyph.padding, DEFAULT_GLYPH_PADDING);
  assert.equal(glyph.descent, 0, 'absent descent defaults to 0 on baseline per bridge contract');
  assert.equal(glyph.measureWidth, 8);
  assert.equal(glyph.data.length, glyph.width * glyph.height);
});
