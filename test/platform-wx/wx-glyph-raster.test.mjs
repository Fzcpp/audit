import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_GLYPH_PADDING,
  MAX_GLYPH_CELL,
  WX_GLYPH_ERROR_CODES,
  WX_GLYPH_FONT_DIR_NAME,
  WxGlyphRasterError,
  buildWxGlyphFontString,
  fnv1aHex,
  loadWxFontBytes,
  rasterizeWxGlyph,
  resolveWxRegisteredFamily,
  sanitizeFontFamilyForFile,
} from '../../src/platform/wx/wx-glyph-raster.mjs';
import { createWxEnv } from '../../src/platform/wx/wx-env.mjs';
import { createGlyphAtlas, emitGlyphQuads } from '../../src/air-font/glyph-atlas.mjs';

const FONT = { family: 'Noto Sans SC', weight: 400, style: 'normal', sizePx: 16 };

function createMockContext(options = {}) {
  const calls = [];
  const state = { font: '', textBaseline: '', textAlign: '', fillStyle: '' };
  const ctx = {
    calls,
    get font() { return state.font; },
    set font(v) { state.font = v; calls.push(['font', v]); },
    get textBaseline() { return state.textBaseline; },
    set textBaseline(v) { state.textBaseline = v; calls.push(['textBaseline', v]); },
    get textAlign() { return state.textAlign; },
    set textAlign(v) { state.textAlign = v; calls.push(['textAlign', v]); },
    get fillStyle() { return state.fillStyle; },
    set fillStyle(v) { state.fillStyle = v; calls.push(['fillStyle', v]); },
    _reset() {
      state.font = '';
      state.textBaseline = '';
      state.textAlign = '';
      state.fillStyle = '';
      calls.push(['reset']);
    },
    clearRect(x, y, w, h) { calls.push(['clearRect', x, y, w, h]); },
    fillText(text, x, y) { calls.push(['fillText', text, x, y]); },
    measureText(text) {
      calls.push(['measureText', text]);
      if (options.measureText) return options.measureText(text, ctx);
      const sizeMatch = /([0-9]+(?:\.[0-9]+)?)px/.exec(state.font || '');
      const size = sizeMatch ? Number(sizeMatch[1]) : 16;
      const width = text.length * 0.6 * size;
      return {
        width,
        actualBoundingBoxLeft: 0,
        actualBoundingBoxRight: width,
        actualBoundingBoxAscent: 0.8 * size,
        actualBoundingBoxDescent: 0.2 * size,
      };
    },
    getImageData(x, y, w, h) {
      calls.push(['getImageData', x, y, w, h]);
      if (typeof options.getImageData === 'function') return options.getImageData(x, y, w, h, ctx);
      const data = new Uint8ClampedArray(w * h * 4);
      const alphaAt = options.alphaAt || ((i) => (i * 7 + 3) & 0xff);
      for (let i = 0; i < w * h; i += 1) {
        data[i * 4] = 10;
        data[i * 4 + 1] = 20;
        data[i * 4 + 2] = 30;
        data[i * 4 + 3] = alphaAt(i, w, h) & 0xff;
      }
      return { width: w, height: h, data };
    },
  };
  if (options.noGetImageData) delete ctx.getImageData;
  return ctx;
}

function createMockCanvas(options = {}) {
  let ctx = null;
  let width = 0;
  let height = 0;
  const log = [];
  const canvas = {
    log,
    get width() { return width; },
    set width(v) {
      width = v;
      log.push(['resize', 'width', v]);
      if (ctx && !options.keepStateOnResize) ctx._reset();
    },
    get height() { return height; },
    set height(v) {
      height = v;
      log.push(['resize', 'height', v]);
      if (ctx && !options.keepStateOnResize) ctx._reset();
    },
    getContext(type) {
      log.push(['getContext', type]);
      if (type !== '2d') return null;
      if (options.no2d) return null;
      if (!ctx) ctx = createMockContext(options);
      return ctx;
    },
    get ctx() { return ctx; },
  };
  return canvas;
}

function bytesOf(data) {
  if (data instanceof ArrayBuffer) return [...new Uint8Array(data)];
  if (ArrayBuffer.isView(data)) return [...new Uint8Array(data.buffer, data.byteOffset, data.byteLength)];
  return data;
}

function createFontWxMock(overrides = {}) {
  const calls = { mkdir: [], write: [], writeAsync: [], loadFont: [] };
  const files = new Map();
  const fs = {
    mkdirSync(dir, recursive) {
      calls.mkdir.push([dir, recursive]);
      if (overrides.mkdirThrows) throw overrides.mkdirThrows;
    },
    writeFileSync(filePath, data) {
      if (overrides.writeThrows) throw overrides.writeThrows;
      const copy = new Uint8Array(ArrayBuffer.isView(data) ? data.byteLength : data.byteLength);
      copy.set(ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data));
      calls.write.push([filePath, data]);
      files.set(filePath, copy);
    },
  };
  if (overrides.noWriteFileSync) delete fs.writeFileSync;
  if (overrides.asyncWriteFile) {
    fs.writeFile = (opts) => {
      calls.writeAsync.push(opts);
      if (overrides.writeAsyncFails) {
        opts.fail(overrides.writeAsyncFails);
        return;
      }
      const view = ArrayBuffer.isView(opts.data) ? new Uint8Array(opts.data) : new Uint8Array(opts.data);
      files.set(opts.filePath, view.slice());
      opts.success({ errMsg: 'writeFile:ok' });
    };
  }
  let fontCounter = 0;
  const wx = {
    env: overrides.noEnv ? undefined : { USER_DATA_PATH: overrides.userDataPath || 'wxfile://usr' },
    getFileSystemManager() { return overrides.noFs ? null : fs; },
  };
  if (overrides.noLoadFont) {
    // wx.loadFont intentionally absent
  } else if (overrides.loadFontThrows) {
    wx.loadFont = () => { throw overrides.loadFontThrows; };
  } else {
    wx.loadFont = (p) => {
      calls.loadFont.push(p);
      if (Object.prototype.hasOwnProperty.call(overrides, 'loadFontReturns')) {
        return typeof overrides.loadFontReturns === 'function' ? overrides.loadFontReturns(p) : overrides.loadFontReturns;
      }
      if (!files.has(p)) return null;
      fontCounter += 1;
      return `WX-FONT-${fontCounter}`;
    };
  }
  return { wx, fs, files, calls };
}

// --- loadWxFontBytes -------------------------------------------------------

test('loadWxFontBytes writes a hash-named file under __audit_fonts and registers wx.loadFont family', async () => {
  const { wx, calls, files } = createFontWxMock();
  const bytes = Uint8Array.from([1, 2, 3, 4, 5, 6]);
  const res = await loadWxFontBytes(wx, 'Noto Sans SC', bytes);
  assert.deepEqual(res, { family: 'WX-FONT-1' });
  assert.equal(Object.isFrozen(res), true);
  const expectedDir = `wxfile://usr/${WX_GLYPH_FONT_DIR_NAME}`;
  const expectedPath = `${expectedDir}/Noto_Sans_SC-${fnv1aHex(bytes)}.ttf`;
  assert.deepEqual(calls.mkdir, [[expectedDir, true]]);
  assert.equal(calls.write.length, 1);
  assert.equal(calls.write[0][0], expectedPath);
  assert.deepEqual(bytesOf(calls.write[0][1]), [...bytes]);
  assert.deepEqual(calls.loadFont, [expectedPath]);
  assert.deepEqual([...files.get(expectedPath)], [...bytes]);
  assert.equal(resolveWxRegisteredFamily(wx, 'Noto Sans SC'), 'WX-FONT-1');
  assert.equal(resolveWxRegisteredFamily(wx, 'Unknown'), null);
});

test('loadWxFontBytes caches same family+bytes (no rewrite, no reload) and concurrent calls share one load', async () => {
  const { wx, calls } = createFontWxMock();
  const bytes = Uint8Array.from([9, 8, 7, 6]);
  const first = await loadWxFontBytes(wx, 'Noto Sans SC', bytes);
  const second = await loadWxFontBytes(wx, 'Noto Sans SC', bytes);
  assert.deepEqual(first, { family: 'WX-FONT-1' });
  assert.deepEqual(second, { family: 'WX-FONT-1' });
  assert.equal(calls.write.length, 1);
  assert.equal(calls.loadFont.length, 1);

  // Concurrent duplicate calls dedupe to one synchronous write/loadFont.
  const fresh = createFontWxMock();
  const pendingA = loadWxFontBytes(fresh.wx, 'Concurrent', bytes);
  const pendingB = loadWxFontBytes(fresh.wx, 'Concurrent', bytes);
  const [a, b] = await Promise.all([pendingA, pendingB]);
  assert.deepEqual(a, { family: 'WX-FONT-1' });
  assert.deepEqual(b, { family: 'WX-FONT-1' });
  assert.equal(fresh.calls.write.length, 1);
  assert.equal(fresh.calls.loadFont.length, 1);
});

test('loadWxFontBytes different bytes for same family write a new hash file and reload wx.loadFont', async () => {
  const { wx, calls } = createFontWxMock();
  const bytesA = Uint8Array.from([1, 1, 1]);
  const bytesB = Uint8Array.from([2, 2, 2]);
  const a = await loadWxFontBytes(wx, 'Noto Sans SC', bytesA);
  const b = await loadWxFontBytes(wx, 'Noto Sans SC', bytesB);
  assert.deepEqual(a, { family: 'WX-FONT-1' });
  assert.deepEqual(b, { family: 'WX-FONT-2' });
  assert.equal(calls.write.length, 2);
  assert.equal(calls.loadFont.length, 2);
  assert.notEqual(calls.write[0][0], calls.write[1][0]);
  assert.match(calls.write[0][0], new RegExp(`Noto_Sans_SC-${fnv1aHex(bytesA)}\\.ttf$`));
  assert.match(calls.write[1][0], new RegExp(`Noto_Sans_SC-${fnv1aHex(bytesB)}\\.ttf$`));
  assert.equal(resolveWxRegisteredFamily(wx, 'Noto Sans SC'), 'WX-FONT-2');
  // Cached entry for new bytes hits without a third load.
  const bAgain = await loadWxFontBytes(wx, 'Noto Sans SC', bytesB);
  assert.deepEqual(bAgain, { family: 'WX-FONT-2' });
  assert.equal(calls.loadFont.length, 2);
});

test('loadWxFontBytes sanitizes family names, supports fallbacks for base dir, and respects byte views', async () => {
  assert.equal(sanitizeFontFamilyForFile('Noto Sans SC'), 'Noto_Sans_SC');
  assert.equal(sanitizeFontFamilyForFile('  !!!  '), 'font');
  assert.equal(sanitizeFontFamilyForFile('A/B\\C:D*?"<>|').includes('_'), true);
  assert.ok(sanitizeFontFamilyForFile('x'.repeat(200)).length <= 48);

  // No wx.env -> "tmp" fallback base dir.
  const noEnv = createFontWxMock({ noEnv: true });
  const bytes = Uint8Array.from([5, 5, 5]);
  const res = await loadWxFontBytes(noEnv.wx, 'Font', bytes);
  assert.equal(res.family, 'WX-FONT-1');
  assert.equal(noEnv.calls.write[0][0], `tmp/${WX_GLYPH_FONT_DIR_NAME}/Font-${fnv1aHex(bytes)}.ttf`);

  // Explicit options.userDataPath override; base dir trailing slashes stripped.
  const override = createFontWxMock({ userDataPath: 'wxfile://custom///' });
  await loadWxFontBytes(override.wx, 'Font', bytes);
  assert.equal(override.calls.write[0][0], `wxfile://custom/${WX_GLYPH_FONT_DIR_NAME}/Font-${fnv1aHex(bytes)}.ttf`);

  // ArrayBuffer + subview with non-zero byteOffset write only the view bytes.
  const abMock = createFontWxMock();
  const abRes = await loadWxFontBytes(abMock.wx, 'Ab', bytes.slice().buffer);
  assert.equal(abRes.family, 'WX-FONT-1');
  assert.deepEqual(bytesOf(abMock.calls.write[0][1]), [...bytes]);

  const viewMock = createFontWxMock();
  const outer = Uint8Array.from([0xaa, 0xbb, 1, 2, 3, 4, 0xcc]);
  const view = outer.subarray(2, 6);
  await loadWxFontBytes(viewMock.wx, 'View', view);
  assert.deepEqual(bytesOf(viewMock.calls.write[0][1]), [1, 2, 3, 4]);
  assert.equal(viewMock.calls.write[0][0], `wxfile://usr/${WX_GLYPH_FONT_DIR_NAME}/View-${fnv1aHex(view)}.ttf`);
});

test('loadWxFontBytes validates family, bytes, options, and wx host', async () => {
  const { wx } = createFontWxMock();
  await assert.rejects(() => loadWxFontBytes(wx, '', Uint8Array.from([1])), TypeError);
  await assert.rejects(() => loadWxFontBytes(wx, '   ', Uint8Array.from([1])), TypeError);
  await assert.rejects(() => loadWxFontBytes(wx, 123, Uint8Array.from([1])), TypeError);
  await assert.rejects(() => loadWxFontBytes(wx, 'A', 'not-bytes'), TypeError);
  await assert.rejects(() => loadWxFontBytes(wx, 'A', null), TypeError);
  await assert.rejects(() => loadWxFontBytes(null, 'A', Uint8Array.from([1])), TypeError);
  await assert.rejects(() => loadWxFontBytes(wx, 'A', Uint8Array.from([1]), null), TypeError);
  await assert.rejects(() => loadWxFontBytes(wx, 'A', Uint8Array.from([1]), []), TypeError);
  await assert.rejects(
    () => loadWxFontBytes(wx, 'A', new Uint8Array(0)),
    (err) => err instanceof WxGlyphRasterError && err.code === WX_GLYPH_ERROR_CODES.EMPTY_BYTES,
  );
  const detached = new ArrayBuffer(4);
  structuredClone(detached, { transfer: [detached] });
  await assert.rejects(() => loadWxFontBytes(wx, 'A', detached), TypeError);
});

test('loadWxFontBytes write/mkdir failures and async writeFile fallback', async () => {
  const noFs = createFontWxMock({ noFs: true });
  await assert.rejects(
    () => loadWxFontBytes(noFs.wx, 'A', Uint8Array.from([1])),
    (err) => err instanceof WxGlyphRasterError && err.code === WX_GLYPH_ERROR_CODES.FS_UNAVAILABLE,
  );

  const noWriter = createFontWxMock({ noWriteFileSync: true });
  await assert.rejects(
    () => loadWxFontBytes(noWriter.wx, 'A', Uint8Array.from([1])),
    (err) => err instanceof WxGlyphRasterError && err.code === WX_GLYPH_ERROR_CODES.FS_UNAVAILABLE,
  );

  const throwing = createFontWxMock({ writeThrows: Object.assign(new Error('disk full'), { errCode: 1001 }) });
  const writeErr = await loadWxFontBytes(throwing.wx, 'A', Uint8Array.from([1])).catch((e) => e);
  assert.ok(writeErr instanceof WxGlyphRasterError);
  assert.equal(writeErr.code, WX_GLYPH_ERROR_CODES.WRITE_FAILED);
  assert.match(writeErr.message, /disk full/);
  assert.equal(throwing.calls.loadFont.length, 0);

  // mkdir failures (including "already exists" or EACCES) fail closed and never attempt write/loadFont.
  const mkdirExistsBoom = Object.assign(new Error('already exists'), { errCode: 'WX_SHIM_DIR_EXISTS' });
  const mkdirExists = createFontWxMock({ mkdirThrows: mkdirExistsBoom });
  await assert.rejects(
    () => loadWxFontBytes(mkdirExists.wx, 'A', Uint8Array.from([1])),
    (err) => err instanceof WxGlyphRasterError
      && err.code === WX_GLYPH_ERROR_CODES.WRITE_FAILED
      && err.cause === mkdirExistsBoom,
  );
  assert.equal(mkdirExists.calls.write.length, 0);
  assert.equal(mkdirExists.calls.loadFont.length, 0);

  const mkdirOtherBoom = new Error('EACCES');
  const mkdirOther = createFontWxMock({ mkdirThrows: mkdirOtherBoom });
  await assert.rejects(
    () => loadWxFontBytes(mkdirOther.wx, 'A', Uint8Array.from([1])),
    (err) => err instanceof WxGlyphRasterError
      && err.code === WX_GLYPH_ERROR_CODES.WRITE_FAILED
      && err.cause === mkdirOtherBoom,
  );
  assert.equal(mkdirOther.calls.write.length, 0);
  assert.equal(mkdirOther.calls.loadFont.length, 0);

  // Async writeFile fallback when writeFileSync is missing.
  const asyncOk = createFontWxMock({ noWriteFileSync: true, asyncWriteFile: true });
  const res = await loadWxFontBytes(asyncOk.wx, 'Async', Uint8Array.from([4, 4]));
  assert.equal(res.family, 'WX-FONT-1');
  assert.equal(asyncOk.calls.writeAsync.length, 1);
  assert.equal(asyncOk.calls.loadFont.length, 1);

  const asyncFail = createFontWxMock({
    noWriteFileSync: true,
    asyncWriteFile: true,
    writeAsyncFails: { errMsg: 'writeFile:fail no space' },
  });
  await assert.rejects(
    () => loadWxFontBytes(asyncFail.wx, 'Async', Uint8Array.from([4, 4])),
    (err) => err instanceof WxGlyphRasterError && err.code === WX_GLYPH_ERROR_CODES.WRITE_FAILED && /no space/.test(err.message),
  );
  assert.equal(asyncFail.calls.loadFont.length, 0);
});

test('loadWxFontBytes fails closed on wx.loadFont null/empty return, throwing, and missing API without family substitution', async () => {
  // wx.loadFont returns null -> LOADFONT_FAILED, never options.registeredFamily || family.
  const nullReturn = createFontWxMock({ loadFontReturns: null });
  await assert.rejects(
    () => loadWxFontBytes(nullReturn.wx, 'Requested', Uint8Array.from([1]), { registeredFamily: 'Registered From Host' }),
    (err) => err instanceof WxGlyphRasterError && err.code === WX_GLYPH_ERROR_CODES.LOADFONT_FAILED,
  );
  assert.equal(resolveWxRegisteredFamily(nullReturn.wx, 'Requested'), null);

  const nullPlain = createFontWxMock({ loadFontReturns: null });
  await assert.rejects(
    () => loadWxFontBytes(nullPlain.wx, 'Requested', Uint8Array.from([1])),
    (err) => err instanceof WxGlyphRasterError && err.code === WX_GLYPH_ERROR_CODES.LOADFONT_FAILED,
  );
  assert.equal(resolveWxRegisteredFamily(nullPlain.wx, 'Requested'), null);

  // Empty string return is a load failure too.
  const emptyReturn = createFontWxMock({ loadFontReturns: '' });
  await assert.rejects(
    () => loadWxFontBytes(emptyReturn.wx, 'Requested', Uint8Array.from([1])),
    (err) => err instanceof WxGlyphRasterError && err.code === WX_GLYPH_ERROR_CODES.LOADFONT_FAILED,
  );

  // Throwing wx.loadFont is a hard failure carrying cause.
  const loadBoom = new Error('loadFont boom');
  const throwMock = createFontWxMock({ loadFontThrows: loadBoom });
  await assert.rejects(
    () => loadWxFontBytes(throwMock.wx, 'A', Uint8Array.from([1])),
    (err) => err instanceof WxGlyphRasterError
      && err.code === WX_GLYPH_ERROR_CODES.LOADFONT_FAILED
      && err.cause === loadBoom
      && /loadFont boom/.test(err.message),
  );

  // Missing wx.loadFont fails closed even when options.registeredFamily is given.
  const noLoadFont = createFontWxMock({ noLoadFont: true });
  await assert.rejects(
    () => loadWxFontBytes(noLoadFont.wx, 'A', Uint8Array.from([1]), { registeredFamily: 'HostFamily' }),
    (err) => err instanceof WxGlyphRasterError && err.code === WX_GLYPH_ERROR_CODES.LOADFONT_UNAVAILABLE,
  );
  const noLoadFont2 = createFontWxMock({ noLoadFont: true });
  await assert.rejects(
    () => loadWxFontBytes(noLoadFont2.wx, 'A', Uint8Array.from([1])),
    (err) => err instanceof WxGlyphRasterError && err.code === WX_GLYPH_ERROR_CODES.LOADFONT_UNAVAILABLE,
  );
});

test('options.fontRegistry Map shares registered family names with rasterization/buildWxGlyphFontString', async () => {
  const { wx } = createFontWxMock();
  const registry = new Map();
  await loadWxFontBytes(wx, 'Noto Sans SC', Uint8Array.from([1, 2]), { fontRegistry: registry });
  assert.equal(registry.get('Noto Sans SC'), 'WX-FONT-1');
  assert.equal(buildWxGlyphFontString(FONT, { fontRegistry: registry }), 'normal 400 16px "WX-FONT-1"');
  assert.equal(buildWxGlyphFontString(FONT), 'normal 400 16px "Noto Sans SC"');
  assert.equal(
    buildWxGlyphFontString({ family: 'He said "hi"\\', weight: 700, style: 'italic', sizePx: 12 }),
    'italic 700 12px "He said \\"hi\\"\\\\"',
  );
  assert.equal(buildWxGlyphFontString(FONT, { registeredFamily: 'Direct Family' }), 'normal 400 16px "Direct Family"');
});

// --- rasterizeWxGlyph: core semantics --------------------------------------

test('rasterizeWxGlyph measures, resizes, re-applies font after resize, draws at the pen anchor, and extracts alpha', () => {
  const wx = {};
  const canvas = createMockCanvas();
  const glyph = rasterizeWxGlyph(wx, () => canvas, 0x41, FONT);

  const size = 16;
  const pad = DEFAULT_GLYPH_PADDING;
  const measureWidth = 0.6 * size; // 9.6
  const ascent = 0.8 * size; // 12.8
  const descent = 0.2 * size; // 3.2
  const expectedWidth = Math.ceil(0 + measureWidth + pad * 2); // 14
  const expectedHeight = Math.ceil(ascent + descent + pad * 2); // 20
  assert.equal(expectedWidth, 14);
  assert.equal(expectedHeight, 20);
  assert.equal(glyph.width, expectedWidth);
  assert.equal(glyph.height, expectedHeight);
  assert.equal(glyph.bearingX, pad);
  assert.equal(glyph.baselineY, pad + ascent);
  assert.equal(glyph.padding, pad);
  assert.equal(glyph.font, 'normal 400 16px "Noto Sans SC"');
  assert.equal(glyph.family, 'Noto Sans SC');
  assert.equal(glyph.wxFamily, 'Noto Sans SC');
  assert.equal(glyph.codePoint, 0x41);
  assert.equal(glyph.measureWidth, measureWidth);
  assert.equal(glyph.inkLeft, 0);
  assert.equal(glyph.inkRight, measureWidth);
  assert.equal(glyph.ascent, ascent);
  assert.equal(glyph.descent, descent);
  assert.equal(glyph.source, canvas);
  assert.equal(glyph.canvas, canvas);
  assert.equal(Object.isFrozen(glyph), true);
  // Bars that would silently override glyph-atlas metricsProvider / keyPrefix:
  assert.equal('advancePx' in glyph, false);
  assert.equal('advance' in glyph, false);
  assert.equal('key' in glyph, false);

  // Canvas sized to the tight bitmap; drawing happened with the anchor in-bitmap.
  assert.equal(canvas.width, expectedWidth);
  assert.equal(canvas.height, expectedHeight);
  const ctx = canvas.ctx;
  assert.equal(ctx.font, 'normal 400 16px "Noto Sans SC"');
  assert.equal(ctx.textBaseline, 'alphabetic');
  assert.equal(ctx.textAlign, 'left');
  assert.equal(ctx.fillStyle, '#ffffff');
  const resetIdx = ctx.calls.findIndex((c) => c[0] === 'reset');
  assert.ok(resetIdx >= 0, 'resize resets 2D context state');
  const lastFontIdx = ctx.calls.map((c) => c[0]).lastIndexOf('font');
  const lastFontCall = ctx.calls[lastFontIdx];
  assert.ok(lastFontIdx > resetIdx, 'ctx.font must be re-applied after canvas resize');
  assert.deepEqual(lastFontCall, ['font', 'normal 400 16px "Noto Sans SC"']);
  const fillCalls = ctx.calls.filter((c) => c[0] === 'fillText');
  assert.deepEqual(fillCalls, [['fillText', 'A', pad, pad + ascent]]);
  const clearCalls = ctx.calls.filter((c) => c[0] === 'clearRect');
  assert.deepEqual(clearCalls, [['clearRect', 0, 0, expectedWidth, expectedHeight]]);
  assert.ok(ctx.calls.some((c) => c[0] === 'getImageData' && c[3] === expectedWidth && c[4] === expectedHeight));

  // Alpha channel extracted as Uint8Array(width*height).
  assert.equal(glyph.data instanceof Uint8Array, true);
  assert.equal(glyph.data.length, expectedWidth * expectedHeight);
  for (let i = 0; i < glyph.data.length; i += 1) {
    assert.equal(glyph.data[i], (i * 7 + 3) & 0xff);
  }
  assert.equal('alphaData' in glyph, false);
});

test('rasterizeWxGlyph ink-box math handles negative/positive actualBoundingBoxLeft and fallbacks', () => {
  // Italic overhang: ink extends 1.5px LEFT of the pen origin.
  const overhang = createMockCanvas({
    measureText: () => ({
      width: 10,
      actualBoundingBoxLeft: 1.5,
      actualBoundingBoxRight: 10,
      actualBoundingBoxAscent: 11,
      actualBoundingBoxDescent: 2,
    }),
  });
  const g1 = rasterizeWxGlyph({}, () => overhang, 0x66, FONT);
  assert.equal(g1.bearingX, 3.5);
  assert.equal(g1.baselineY, 13);
  assert.equal(g1.width, Math.ceil(1.5 + 10 + 4));
  assert.equal(g1.height, Math.ceil(11 + 2 + 4));
  assert.equal(g1.inkLeft, -1.5);
  assert.deepEqual(overhang.ctx.calls.filter((c) => c[0] === 'fillText'), [['fillText', 'f', 3.5, 13]]);

  // Negative actualBoundingBoxLeft: ink starts right of the origin, so the pen
  // anchor stays at padding and the ink offset is positive.
  const inset = createMockCanvas({
    measureText: () => ({
      width: 8,
      actualBoundingBoxLeft: -0.5,
      actualBoundingBoxRight: 7,
      actualBoundingBoxAscent: 9,
      actualBoundingBoxDescent: 0,
    }),
  });
  const g2 = rasterizeWxGlyph({}, () => inset, 0x69, FONT);
  assert.equal(g2.bearingX, 2);
  assert.equal(g2.baselineY, 11);
  assert.equal(g2.inkLeft, 0.5);
  assert.equal(g2.width, Math.ceil(0 + 7 + 4));
  assert.equal(g2.height, Math.ceil(9 + 0 + 4));

  // fontBoundingBoxAscent fallback when actualBoundingBoxAscent is absent.
  const fontBox = createMockCanvas({
    measureText: () => ({
      width: 9,
      actualBoundingBoxLeft: 0,
      actualBoundingBoxRight: 9,
      fontBoundingBoxAscent: 14,
      fontBoundingBoxDescent: 4,
    }),
  });
  const g3 = rasterizeWxGlyph({}, () => fontBox, 0x41, FONT);
  assert.equal(g3.ascent, 14);
  assert.equal(g3.descent, 4);
  assert.equal(g3.baselineY, 16);

  // options.metrics fallback for ascent/descent when measureText only returns width.
  const widthOnly = createMockCanvas({
    measureText: () => ({ width: 12 }),
  });
  const g4 = rasterizeWxGlyph({}, () => widthOnly, 0x41, FONT, { metrics: { ascent: 10, descent: 2.5 } });
  assert.equal(g4.measureWidth, 12);
  assert.equal(g4.inkRight, 12);
  assert.equal(g4.ascent, 10);
  assert.equal(g4.descent, 2.5);
  assert.equal(g4.baselineY, 12);
  assert.equal(g4.height, Math.ceil(10 + 2.5 + 4));

  // Descent absent everywhere defaults to 0 (glyph sits on the baseline).
  const noDescent = createMockCanvas({
    measureText: () => ({ width: 8, actualBoundingBoxLeft: 0, actualBoundingBoxRight: 8, actualBoundingBoxAscent: 9 }),
  });
  const g5 = rasterizeWxGlyph({}, () => noDescent, 0x41, FONT);
  assert.equal(g5.descent, 0);
  assert.equal(g5.height, Math.ceil(9 + 0 + 4));
});

test('rasterizeWxGlyph refuses to fabricate width/ascent when measureText lacks them', () => {
  const wx = {};
  const badWidths = [NaN, undefined, Infinity, -1, '10', null];
  for (const width of badWidths) {
    const canvas = createMockCanvas({
      measureText: () => ({ width, actualBoundingBoxAscent: 10, actualBoundingBoxDescent: 2 }),
    });
    assert.throws(
      () => rasterizeWxGlyph(wx, () => canvas, 0x41, FONT),
      (err) => err instanceof WxGlyphRasterError
        && err.code === WX_GLYPH_ERROR_CODES.INVALID_MEASURE
        && /non-finite width/.test(err.message),
    );
  }

  const noMetrics = createMockCanvas({ measureText: () => null });
  assert.throws(
    () => rasterizeWxGlyph(wx, () => noMetrics, 0x41, FONT),
    (err) => err.code === WX_GLYPH_ERROR_CODES.INVALID_MEASURE,
  );

  const throwing = createMockCanvas({ measureText: () => { throw new Error('measure boom'); } });
  assert.throws(
    () => rasterizeWxGlyph(wx, () => throwing, 0x41, FONT),
    (err) => err instanceof WxGlyphRasterError
      && err.code === WX_GLYPH_ERROR_CODES.INVALID_MEASURE
      && /measure boom/.test(err.message)
      && err.cause instanceof Error,
  );

  const noAscent = createMockCanvas({ measureText: () => ({ width: 9, actualBoundingBoxLeft: 0, actualBoundingBoxRight: 9 }) });
  assert.throws(
    () => rasterizeWxGlyph(wx, () => noAscent, 0x41, FONT),
    (err) => err instanceof WxGlyphRasterError
      && err.code === WX_GLYPH_ERROR_CODES.INVALID_MEASURE
      && /ascent/.test(err.message),
  );
});

test('rasterizeWxGlyph supports astral code points, style/weight/padding/color and includeAlphaData', () => {
  const canvas = createMockCanvas();
  const astral = 0x1f600;
  const glyph = rasterizeWxGlyph({}, () => canvas, astral, { family: 'Emoji Font', weight: 700, style: 'italic', sizePx: 20 }, {
    padding: 3,
    color: '#ff0000',
    includeAlphaData: true,
  });
  const emoji = String.fromCodePoint(astral);
  assert.equal(emoji.length, 2);
  assert.deepEqual(canvas.ctx.calls.filter((c) => c[0] === 'measureText'), [['measureText', emoji]]);
  assert.equal(canvas.ctx.calls.filter((c) => c[0] === 'fillText')[0][1], emoji);
  assert.equal(glyph.font, 'italic 700 20px "Emoji Font"');
  assert.equal(glyph.bearingX, 3);
  assert.equal(glyph.baselineY, 3 + 0.8 * 20);
  assert.equal(glyph.width, Math.ceil(0.6 * 20 * 2 + 6));
  assert.equal(glyph.height, Math.ceil(0.8 * 20 + 0.2 * 20 + 6));
  assert.equal(canvas.ctx.fillStyle, '#ff0000');
  assert.ok(glyph.alphaData instanceof Uint8ClampedArray);
  assert.equal(glyph.alphaData.length, glyph.width * glyph.height * 4);
  assert.equal(glyph.alphaData[3], (0 * 7 + 3) & 0xff);
  assert.equal(glyph.alphaData[7], (1 * 7 + 3) & 0xff);

  const padZero = createMockCanvas();
  const g0 = rasterizeWxGlyph({}, () => padZero, 0x41, FONT, { padding: 0 });
  assert.equal(g0.bearingX, 0);
  assert.equal(g0.width, Math.ceil(9.6));
  assert.equal(g0.height, Math.ceil(12.8 + 3.2));
});

test('rasterizeWxGlyph applies the registered wx family mapping to ctx.font and reports wxFamily', async () => {
  const { wx } = createFontWxMock();
  await loadWxFontBytes(wx, 'Noto Sans SC', Uint8Array.from([1, 2, 3]));
  const canvas = createMockCanvas();
  const glyph = rasterizeWxGlyph(wx, () => canvas, 0x41, { family: 'Noto Sans SC', weight: 400, style: 'normal', sizePx: 16 });
  assert.equal(glyph.family, 'Noto Sans SC');
  assert.equal(glyph.wxFamily, 'WX-FONT-1');
  assert.equal(glyph.font, 'normal 400 16px "WX-FONT-1"');
  assert.equal(canvas.ctx.font, 'normal 400 16px "WX-FONT-1"');
});

test('rasterizeWxGlyph registers font mapping through options.fontRegistry too', () => {
  const canvas = createMockCanvas();
  const registry = new Map([['Custom', { registeredFamily: 'RegFamily' }]]);
  const glyph = rasterizeWxGlyph({}, () => canvas, 0x41, { family: 'Custom', sizePx: 12 }, { fontRegistry: registry });
  assert.equal(glyph.wxFamily, 'RegFamily');
  assert.equal(glyph.font, 'normal 400 12px "RegFamily"');
});

// --- rasterizeWxGlyph: canvas sourcing / reuse ------------------------------

test('rasterizeWxGlyph reuses one canvas by default, creates fresh ones with reuseCanvas:false, and accepts options.canvas', () => {
  let factoryCalls = 0;
  const canvas = createMockCanvas();
  const factory = () => { factoryCalls += 1; return canvas; };
  const g1 = rasterizeWxGlyph({}, factory, 0x41, FONT);
  const g2 = rasterizeWxGlyph({}, factory, 0x42, { ...FONT, sizePx: 24 });
  assert.equal(factoryCalls, 1);
  assert.equal(g1.source, canvas);
  assert.equal(g2.source, canvas);
  assert.equal(canvas.width, Math.ceil(0.6 * 24 + 4));
  assert.equal(canvas.height, Math.ceil(24 + 4));

  let freshCalls = 0;
  const freshFactory = () => { freshCalls += 1; return createMockCanvas(); };
  const f1 = rasterizeWxGlyph({}, freshFactory, 0x41, FONT, { reuseCanvas: false });
  const f2 = rasterizeWxGlyph({}, freshFactory, 0x42, FONT, { reuseCanvas: false });
  assert.equal(freshCalls, 2);
  assert.notEqual(f1.source, f2.source);

  const injected = createMockCanvas();
  const g3 = rasterizeWxGlyph({}, null, 0x41, FONT, { canvas: injected });
  assert.equal(g3.source, injected);
  assert.throws(
    () => rasterizeWxGlyph({}, factory, 0x41, FONT, { canvas: 'not-a-canvas' }),
    (err) => err instanceof WxGlyphRasterError && err.code === WX_GLYPH_ERROR_CODES.CANVAS_UNAVAILABLE,
  );

  // A factory that returns null is not cached: the next call retries it.
  let attempts = 0;
  const flaky = () => { attempts += 1; return attempts === 1 ? null : createMockCanvas(); };
  assert.throws(
    () => rasterizeWxGlyph({}, flaky, 0x41, FONT),
    (err) => err instanceof WxGlyphRasterError && err.code === WX_GLYPH_ERROR_CODES.CANVAS_UNAVAILABLE,
  );
  const recovered = rasterizeWxGlyph({}, flaky, 0x41, FONT);
  assert.ok(recovered.source);
  assert.equal(attempts, 2);
});

test('rasterizeWxGlyph uses wx.createCanvas() (never createOffscreenCanvas) when no factory is injected', () => {
  let createCanvasCalls = 0;
  let createOffscreenCalls = 0;
  const canvas = createMockCanvas();
  const wx = {
    createCanvas() { createCanvasCalls += 1; return canvas; },
    createOffscreenCanvas() { createOffscreenCalls += 1; throw new Error('must not be used'); },
  };
  const g1 = rasterizeWxGlyph(wx, null, 0x41, FONT);
  const g2 = rasterizeWxGlyph(wx, undefined, 0x42, FONT);
  assert.equal(g1.source, canvas);
  assert.equal(g2.source, canvas);
  assert.equal(createCanvasCalls, 1);
  assert.equal(createOffscreenCalls, 0);

  assert.throws(
    () => rasterizeWxGlyph({}, null, 0x41, FONT),
    (err) => err instanceof WxGlyphRasterError && err.code === WX_GLYPH_ERROR_CODES.CANVAS_UNAVAILABLE,
  );
});

// --- rasterizeWxGlyph: validation & failure paths --------------------------

test('rasterizeWxGlyph rejects invalid code points, font descriptors, padding, and options', () => {
  const canvas = createMockCanvas();
  const factory = () => canvas;
  for (const bad of [-1, 1.5, 0x110000, '65', null, undefined, NaN]) {
    assert.throws(() => rasterizeWxGlyph({}, factory, bad, FONT), RangeError);
  }
  for (const badFont of [null, undefined, [], 'font', {}]) {
    assert.throws(() => rasterizeWxGlyph({}, factory, 0x41, badFont), TypeError);
  }
  assert.throws(() => rasterizeWxGlyph({}, factory, 0x41, { family: '', sizePx: 12 }), TypeError);
  assert.throws(() => rasterizeWxGlyph({}, factory, 0x41, { family: 'A', sizePx: 12, weight: 0 }), TypeError);
  assert.throws(() => rasterizeWxGlyph({}, factory, 0x41, { family: 'A', sizePx: 12, weight: 'bold' }), TypeError);
  assert.throws(() => rasterizeWxGlyph({}, factory, 0x41, { family: 'A', sizePx: 12, style: '' }), TypeError);
  assert.throws(() => rasterizeWxGlyph({}, factory, 0x41, { family: 'A', sizePx: 0 }), RangeError);
  assert.throws(() => rasterizeWxGlyph({}, factory, 0x41, { family: 'A', sizePx: NaN }), RangeError);
  for (const badPad of [-1, 1.5, '2', NaN, null]) {
    assert.throws(() => rasterizeWxGlyph({}, factory, 0x41, FONT, { padding: badPad }), TypeError);
  }
  assert.throws(() => rasterizeWxGlyph({}, factory, 0x41, FONT, null), TypeError);
  assert.throws(() => rasterizeWxGlyph({}, factory, 0x41, FONT, []), TypeError);

  const huge = createMockCanvas();
  assert.throws(
    () => rasterizeWxGlyph({}, () => huge, 0x41, { family: 'A', sizePx: MAX_GLYPH_CELL + 10 }),
    RangeError,
  );
});

test('rasterizeWxGlyph fails loudly on canvas/context/pixel problems', () => {
  assert.throws(
    () => rasterizeWxGlyph({}, () => ({}), 0x41, FONT),
    (err) => err.code === WX_GLYPH_ERROR_CODES.CANVAS_UNAVAILABLE,
  );
  const no2d = createMockCanvas({ no2d: true });
  assert.throws(
    () => rasterizeWxGlyph({}, () => no2d, 0x41, FONT),
    (err) => err instanceof WxGlyphRasterError && err.code === WX_GLYPH_ERROR_CODES.CONTEXT_UNAVAILABLE,
  );

  const noPixels = createMockCanvas({ noGetImageData: true });
  assert.throws(
    () => rasterizeWxGlyph({}, () => noPixels, 0x41, FONT),
    (err) => err instanceof WxGlyphRasterError && err.code === WX_GLYPH_ERROR_CODES.INVALID_PIXELS,
  );

  const badDims = createMockCanvas({
    getImageData: (x, y, w, h) => ({ width: w + 1, height: h, data: new Uint8ClampedArray(w * h * 4) }),
  });
  assert.throws(
    () => rasterizeWxGlyph({}, () => badDims, 0x41, FONT),
    (err) => err.code === WX_GLYPH_ERROR_CODES.INVALID_PIXELS,
  );

  const shortBuffer = createMockCanvas({
    getImageData: (x, y, w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(4) }),
  });
  assert.throws(
    () => rasterizeWxGlyph({}, () => shortBuffer, 0x41, FONT),
    (err) => err.code === WX_GLYPH_ERROR_CODES.INVALID_PIXELS,
  );

  const throwingPixels = createMockCanvas({
    getImageData: () => { throw new Error('readback failed'); },
  });
  assert.throws(
    () => rasterizeWxGlyph({}, () => throwingPixels, 0x41, FONT),
    (err) => err.code === WX_GLYPH_ERROR_CODES.INVALID_PIXELS && /readback failed/.test(err.message),
  );
});

// --- shim + glyph-atlas integration ----------------------------------------

test('wx-env shim integration: rasterizeWxGlyph uses wx.createCanvas + shim 2D metrics without offscreen API', () => {
  const { wx } = createWxEnv({ systemInfo: { windowWidth: 390, windowHeight: 844 } });
  const glyph = rasterizeWxGlyph(wx, null, 0x41, FONT);
  assert.equal(glyph.width, 14);
  assert.equal(glyph.height, 20);
  assert.equal(glyph.bearingX, 2);
  assert.equal(glyph.baselineY, 14.8);
  assert.equal(glyph.data instanceof Uint8Array, true);
  assert.equal(glyph.data.length, 14 * 20);
  assert.equal(Object.isFrozen(glyph), true);
  assert.equal(glyph.source.width, 14);
  assert.equal(glyph.source.height, 20);
  const state = wx.__audit_getState();
  assert.equal(state.screenCanvasCreated, true);
});

test('glyph-atlas addGlyphFromPlatform consumes wx glyph alpha data and emitGlyphQuads anchor math holds', () => {
  const wx = {};
  const alphaAt = (i) => (i * 11 + 5) & 0xff;
  const canvas = createMockCanvas({ alphaAt });
  const factory = () => canvas;
  const raster = rasterizeWxGlyph(wx, factory, 0x41, FONT);
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 1, format: 'r8' });
  const info = atlas.addGlyphFromPlatform(
    (cp, f) => rasterizeWxGlyph(wx, factory, cp, f),
    0x41,
    FONT,
    { metricsProvider: { getAdvance: () => 9.6 } },
  );
  assert.ok(info);
  const key = 'Noto Sans SC|400|normal|16|65';
  assert.equal(info.width, raster.width);
  assert.equal(info.height, raster.height);
  assert.equal(info.anchorX, raster.bearingX);
  assert.equal(info.anchorY, raster.baselineY);
  assert.equal(info.penOffsetX, -raster.bearingX);
  assert.equal(info.advancePx, 9.6);
  assert.equal(info.advanceSource, 'metrics-provider');
  assert.equal(atlas.getSource(key), canvas);

  const page = atlas.getPages()[0];
  const placed = atlas.getGlyph(key);
  assert.ok(placed.x >= 1 && placed.y >= 1);
  assert.equal(page.data[placed.y * page.width + placed.x], raster.data[0]);
  assert.equal(page.data[placed.y * page.width + placed.x + 1], raster.data[1]);
  assert.equal(page.data[placed.y * page.width + placed.x + 2], raster.data[2]);

  const quads = emitGlyphQuads({
    lines: [{ baselineY: 20, glyphs: [{ codePoint: 0x41, x: 10 }] }],
    atlas,
    originX: 5,
    originY: 7,
    font: FONT,
  });
  assert.equal(quads.length, 1);
  assert.equal(quads[0].x + raster.bearingX, 5 + 10);
  assert.equal(quads[0].y + raster.baselineY, 7 + 20);
  assert.equal(quads[0].w, raster.width);
  assert.equal(quads[0].h, raster.height);
});
