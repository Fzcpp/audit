import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_GLYPH_PADDING,
  MIN_GLYPH_DESCENT_RATIO,
  buildGlyphFontString,
  createGlyphRasterizer,
} from '../../src/air-platform/browser-glyph-rasterizer.mjs';
import { createFake2dContext, createFakeEnv } from './helpers.mjs';

const FONT = { family: 'Noto Sans SC', weight: 700, style: 'italic', sizePx: 16 };

test('buildGlyphFontString emits style weight sizePx px and a quoted family', () => {
  assert.equal(buildGlyphFontString(FONT), 'italic 700 16px "Noto Sans SC"');
  assert.equal(
    buildGlyphFontString({ family: 'He said "hi"\\', weight: 400, style: 'normal', sizePx: 12 }),
    'normal 400 12px "He said \\"hi\\"\\\\"',
  );
});

test('loadFont registers bytes through env.FontFace and realDocument.fonts.add', async () => {
  const env = createFakeEnv();
  const rasterizer = createGlyphRasterizer({ env });
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const res = await rasterizer.loadFont('Noto Sans SC', bytes);
  assert.deepEqual(res, { family: 'Noto Sans SC' });
  assert.equal(env.__record.fontFaceCtorCalls.length, 1);
  assert.equal(env.__record.fontFaceCtorCalls[0].family, 'Noto Sans SC');
  assert.equal(env.__record.fontFaceCtorCalls[0].source, bytes);
  assert.equal(env.__record.fontsAdded.length, 1);
  assert.equal(env.__record.fontsAdded[0].family, 'Noto Sans SC');
  assert.equal(env.__record.fontsAdded[0].loadCalls, 1);
  assert.equal(rasterizer.hasFamily('Noto Sans SC'), true);
  assert.equal(rasterizer.getStats().fontsLoaded, 1);
});

test('loadFont rejects invalid arguments and missing FontFace / fonts.add', async () => {
  const env = createFakeEnv();
  const rasterizer = createGlyphRasterizer({ env });
  await assert.rejects(() => rasterizer.loadFont('', new Uint8Array([1])), TypeError);
  await assert.rejects(() => rasterizer.loadFont('A', 'not-bytes'), TypeError);

  const noFace = createFakeEnv({ noFontFace: true });
  await assert.rejects(() => createGlyphRasterizer({ env: noFace }).loadFont('A', new Uint8Array([1])), /env\.FontFace/);

  const brokenEnv = createFakeEnv();
  brokenEnv.realDocument = { fonts: null };
  await assert.rejects(() => createGlyphRasterizer({ env: brokenEnv }).loadFont('A', new Uint8Array([1])), /fonts\.add/);

  const loadErrEnv = createFakeEnv({ fontFaceLoadError: new Error('bad font data') });
  const r2 = createGlyphRasterizer({ env: loadErrEnv });
  await assert.rejects(() => r2.loadFont('Bad', new Uint8Array([0])), /bad font data/);
  assert.equal(r2.getStats().fontsLoaded, 0);
  assert.equal(r2.getStats().failures, 1);
  assert.equal(loadErrEnv.__record.fontsAdded.length, 0);
});

test('rasterizeGlyph sets font string, draws at the returned anchor and reserves descent headroom', () => {
  const env = createFakeEnv();
  const rasterizer = createGlyphRasterizer({ env });
  const glyph = rasterizer.rasterizeGlyph(0x41, FONT);

  const cell = Math.ceil(16);
  const pad = DEFAULT_GLYPH_PADDING;
  assert.equal(glyph.width, cell + pad * 2);
  assert.equal(glyph.bearingX, pad);
  assert.equal(glyph.baselineY, cell);
  assert.equal(glyph.height, cell + Math.ceil(16 * MIN_GLYPH_DESCENT_RATIO));
  assert.ok(glyph.height - glyph.baselineY >= Math.ceil(16 * MIN_GLYPH_DESCENT_RATIO));
  assert.equal(glyph.font, 'italic 700 16px "Noto Sans SC"');
  assert.equal(glyph.key, 'Noto Sans SC|700|italic|16|65');
  assert.equal(glyph.codePoint, 0x41);
  const outputEntry = env.__record.glyphCanvases[env.__record.glyphCanvases.length - 1];
  assert.equal(glyph.source, outputEntry.canvas);
  assert.equal(glyph.data instanceof Uint8Array, true);
  assert.equal(glyph.data.length, glyph.width * glyph.height);

  const req = env.__record.glyphCanvasRequests[env.__record.glyphCanvasRequests.length - 1];
  assert.deepEqual(req, { width: glyph.width, height: glyph.height });

  const ctx = outputEntry.ctx;
  assert.equal(ctx.font, 'italic 700 16px "Noto Sans SC"');
  assert.equal(ctx.textBaseline, 'alphabetic');
  assert.equal(ctx.textAlign, 'left');
  assert.deepEqual(ctx.calls[0], ['clearRect', 0, 0, glyph.width, glyph.height]);
  assert.deepEqual(ctx.calls[1], ['fillText', 'A', pad, glyph.baselineY]);
  assert.deepEqual(ctx.calls[2], ['getImageData', 0, 0, glyph.width, glyph.height]);
});

test('rasterizeGlyph extracts the alpha channel into Uint8Array', () => {
  const alphaAt = (i) => (i === 0 ? 255 : i === 1 ? 128 : i === 2 ? 0 : i);
  const env = createFakeEnv({ glyphCtxFactory: () => createFake2dContext({ alphaAt }) });
  const rasterizer = createGlyphRasterizer({ env, padding: 1 });
  const glyph = rasterizer.rasterizeGlyph(0x2603, { family: 'Test', weight: 400, style: 'normal', sizePx: 4 });
  assert.equal(glyph.width, 6);
  assert.equal(glyph.bearingX, 1);
  assert.equal(glyph.baselineY, 4);
  assert.equal(glyph.height, 4 + Math.ceil(4 * MIN_GLYPH_DESCENT_RATIO));
  assert.ok(glyph.height - glyph.baselineY >= Math.ceil(4 * MIN_GLYPH_DESCENT_RATIO));
  assert.equal(glyph.data[0], 255);
  assert.equal(glyph.data[1], 128);
  assert.equal(glyph.data[2], 0);
  assert.equal(glyph.data[3], 3);
  assert.equal(glyph.data.length, glyph.width * glyph.height);
});

test('rasterizeGlyph caches by family|weight|style|sizePx|codePoint', () => {
  const env = createFakeEnv();
  const rasterizer = createGlyphRasterizer({ env });
  const first = rasterizer.rasterizeGlyph(0x41, FONT);
  const second = rasterizer.rasterizeGlyph(0x41, { ...FONT });
  assert.equal(second, first);
  assert.equal(env.__record.glyphCanvasRequests.length, 2);
  assert.equal(rasterizer.getCacheSize(), 1);

  const otherSize = rasterizer.rasterizeGlyph(0x41, { ...FONT, sizePx: 24 });
  const otherCode = rasterizer.rasterizeGlyph(0x42, FONT);
  const otherWeight = rasterizer.rasterizeGlyph(0x41, { ...FONT, weight: 400 });
  const otherStyle = rasterizer.rasterizeGlyph(0x41, { ...FONT, style: 'normal' });
  const otherFamily = rasterizer.rasterizeGlyph(0x41, { ...FONT, family: 'Arial' });
  assert.notEqual(otherSize, first);
  assert.notEqual(otherCode, first);
  assert.notEqual(otherWeight, first);
  assert.notEqual(otherStyle, first);
  assert.notEqual(otherFamily, first);
  assert.equal(env.__record.glyphCanvasRequests.length, 7);
  assert.equal(rasterizer.getCacheSize(), 6);

  const stats = rasterizer.getStats();
  assert.equal(stats.cacheHits, 1);
  assert.equal(stats.cacheMisses, 6);
  assert.equal(stats.rasterizeCalls, 7);
});

test('rasterizeGlyph fills defaults and supports partial font descriptors', () => {
  const env = createFakeEnv();
  const rasterizer = createGlyphRasterizer({ env });
  const glyph = rasterizer.rasterizeGlyph(0x30, { family: 'Mono', sizePx: 10, weight: 300 });
  assert.equal(glyph.font, 'normal 300 10px "Mono"');
  assert.equal(glyph.width, 14);
  const glyph2 = rasterizer.rasterizeGlyph(0x31, { family: 'Mono', sizePx: 10 });
  assert.equal(glyph2.font, 'normal 400 10px "Mono"');
});

test('rasterizeGlyph rejects invalid codePoint, descriptor, and sizePx', () => {
  const rasterizer = createGlyphRasterizer({ env: createFakeEnv() });
  assert.throws(() => rasterizer.rasterizeGlyph(-1, FONT), RangeError);
  assert.throws(() => rasterizer.rasterizeGlyph(1.5, FONT), RangeError);
  assert.throws(() => rasterizer.rasterizeGlyph(0x110000, FONT), RangeError);
  assert.throws(() => rasterizer.rasterizeGlyph(65, null), TypeError);
  assert.throws(() => rasterizer.rasterizeGlyph(65, { family: '', sizePx: 12 }), TypeError);
  assert.throws(() => rasterizer.rasterizeGlyph(65, { family: 'A', sizePx: 0 }), RangeError);
  assert.throws(() => rasterizer.rasterizeGlyph(65, { family: 'A', sizePx: NaN }), RangeError);
});

test('rasterizeGlyph fails loudly when 2d context or getImageData is unavailable', () => {
  const no2d = createFakeEnv({ glyphNo2d: true });
  const r1 = createGlyphRasterizer({ env: no2d });
  assert.throws(() => r1.rasterizeGlyph(65, FONT), /2D context unavailable/);
  assert.equal(r1.getStats().failures, 1);
  assert.equal(r1.getCacheSize(), 0);

  const badPixels = createFakeEnv({ glyphCtxFactory: () => createFake2dContext({ invalidImageData: true }) });
  const r2 = createGlyphRasterizer({ env: badPixels });
  assert.throws(() => r2.rasterizeGlyph(65, FONT), /getImageData/);
  assert.equal(r2.getCacheSize(), 0);
});

test('rasterizeGlyph prefers env.offscreenCanvasFactory and never touches realDocument.createElement', () => {
  const env = createFakeEnv();
  const rasterizer = createGlyphRasterizer({ env });
  rasterizer.rasterizeGlyph(65, FONT);
  assert.equal(env.__record.createdTags.length, 0);
  assert.equal(env.__record.glyphCanvasRequests.length, 2);
});

test('rasterizeGlyph uses realDocument.createElement("canvas") host binding when no offscreen factory is configured', () => {
  const env = createFakeEnv({ noOffscreenFactory: true });
  const ctx = createFake2dContext({});
  const created = [];
  env.realDocument = {
    fonts: { add() {} },
    createElement(tag) {
      created.push(tag);
      return {
        width: 0,
        height: 0,
        getContext(type) {
          return type === '2d' ? ctx : null;
        },
      };
    },
  };
  const rasterizer = createGlyphRasterizer({ env });
  const glyph = rasterizer.rasterizeGlyph(65, FONT);
  assert.deepEqual(created, ['canvas', 'canvas']);
  assert.equal(glyph.width, 20);
  assert.equal(glyph.height, 20);
  assert.equal(env.__record.appended.length, 0);
});

test('clearCache drops cached glyphs and stats reflect the reset', () => {
  const env = createFakeEnv();
  const rasterizer = createGlyphRasterizer({ env });
  rasterizer.rasterizeGlyph(65, FONT);
  assert.equal(rasterizer.getCacheSize(), 1);
  const cleared = rasterizer.clearCache();
  assert.equal(cleared, 1);
  assert.equal(rasterizer.getCacheSize(), 0);
  const again = rasterizer.rasterizeGlyph(65, FONT);
  assert.ok(again);
  assert.equal(env.__record.glyphCanvasRequests.length, 3);
});

test('createGlyphRasterizer validates env option', () => {
  assert.throws(() => createGlyphRasterizer(), TypeError);
  assert.throws(() => createGlyphRasterizer({}), TypeError);
});

test('ADR-037 fail-closed: throwing measureText propagates with cause and never degrades to floor metrics', () => {
  const boom = new Error('measureText boom');
  let fillTextCalls = 0;
  const ctx = createFake2dContext({});
  ctx.measureText = () => {
    throw boom;
  };
  const baseFill = ctx.fillText.bind(ctx);
  ctx.fillText = (...args) => {
    fillTextCalls += 1;
    return baseFill(...args);
  };
  const env = createFakeEnv();
  env.offscreenCanvasFactory = (width, height) => ({
    width,
    height,
    getContext: (type) => (type === '2d' ? ctx : null),
  });
  const rasterizer = createGlyphRasterizer({ env });
  let caught = null;
  try {
    rasterizer.rasterizeGlyph(65, FONT);
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error);
  assert.equal(caught.cause, boom);
  assert.equal(fillTextCalls, 0);
  assert.equal(rasterizer.getCacheSize(), 0);
  assert.equal(rasterizer.getStats().failures, 1);
});
