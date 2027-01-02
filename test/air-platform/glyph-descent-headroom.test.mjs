import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_GLYPH_PADDING,
  MAX_GLYPH_METRIC_RATIO,
  MIN_GLYPH_DESCENT_RATIO,
  createGlyphRasterizer,
} from '../../src/air-platform/browser-glyph-rasterizer.mjs';
import { createGlyphAtlas, emitGlyphQuads } from '../../src/air-font/glyph-atlas.mjs';
import { createFakeEnv } from './helpers.mjs';

const CJK_40 = Object.freeze({ width: 40, actualBoundingBoxAscent: 36, actualBoundingBoxDescent: 5.2 });
const LATIN_G_40 = Object.freeze({ width: 22.23, actualBoundingBoxAscent: 29.2, actualBoundingBoxDescent: 8.2 });
const FONT_16 = Object.freeze({ family: 'Noto Sans SC', weight: 400, style: 'normal', sizePx: 16 });

function parseSizePx(font) {
  const match = /(\d+(?:\.\d+)?)px/.exec(String(font));
  return match ? Number(match[1]) : 16;
}

function createRecordingCtx(measureImpl, options = {}) {
  const state = {
    font: '',
    textBaseline: '',
    textAlign: '',
    fillStyle: '',
    clearCalls: [],
    fillTextCalls: [],
    getImageDataCalls: [],
    measureCalls: [],
    strokeTextCalls: [],
    resetCount: 0,
  };
  const ctx = {
    get font() { return state.font; },
    set font(value) { state.font = value; },
    get textBaseline() { return state.textBaseline; },
    set textBaseline(value) { state.textBaseline = value; },
    get textAlign() { return state.textAlign; },
    set textAlign(value) { state.textAlign = value; },
    get fillStyle() { return state.fillStyle; },
    set fillStyle(value) { state.fillStyle = value; },
    clearRect(...args) { state.clearCalls.push(args); },
    fillText(...args) {
      state.fillTextCalls.push({
        text: args[0],
        x: args[1],
        y: args[2],
        font: state.font,
        textBaseline: state.textBaseline,
        textAlign: state.textAlign,
      });
    },
    strokeText(...args) { state.strokeTextCalls.push(args); },
    getImageData(sx, sy, sw, sh) {
      state.getImageDataCalls.push([sx, sy, sw, sh]);
      const data = new Uint8ClampedArray(sw * sh * 4);
      return { width: sw, height: sh, data };
    },
  };
  if (options.noMeasureText) {
    delete ctx.measureText;
  } else {
    ctx.measureText = (text) => {
      state.measureCalls.push({
        text,
        font: state.font,
        textBaseline: state.textBaseline,
        textAlign: state.textAlign,
      });
      return measureImpl ? measureImpl(text, state, ctx) : { width: 10 };
    };
  }
  return { ctx, state };
}

function createMeasureEnv(measureImpl, options = {}) {
  const { ctx, state } = createRecordingCtx(measureImpl, options);
  const canvasRequests = [];
  let canvasWidth = 0;
  let canvasHeight = 0;
  const resetCtxState = () => {
    state.font = '';
    state.textBaseline = '';
    state.textAlign = '';
    state.fillStyle = '';
    state.resetCount += 1;
  };
  const canvas = {
    get width() { return canvasWidth; },
    set width(value) {
      if (value !== canvasWidth) {
        canvasWidth = value;
        if (options.resetOnResize) resetCtxState();
      }
    },
    get height() { return canvasHeight; },
    set height(value) {
      if (value !== canvasHeight) {
        canvasHeight = value;
        if (options.resetOnResize) resetCtxState();
      }
    },
    getContext(type) { return type === '2d' ? ctx : null; },
  };
  const env = {
    offscreenCanvasFactory(width, height) {
      canvasRequests.push({ width, height });
      return canvas;
    },
  };
  return { env, ctx, state, canvas, canvasRequests };
}

test('CJK 40px glyph keeps measured descent ink inside the canvas (bottom cliff fixed)', () => {
  const { env, state } = createMeasureEnv(() => CJK_40);
  const rasterizer = createGlyphRasterizer({ env });
  const font = { family: 'Noto Sans SC', weight: 700, style: 'normal', sizePx: 40 };
  const glyph = rasterizer.rasterizeGlyph(0x4e2d, font);

  const pad = DEFAULT_GLYPH_PADDING;
  const cell = Math.ceil(40);
  // Old geometry: height = 44, baselineY = height - padding = 42 -> only 2px below
  // baseline, so the 5.2px measured descent overflowed the bottom edge (42 + 6 > 44).
  const oldHeight = cell + 2 * pad;
  const oldBaselineY = oldHeight - pad;
  assert.ok(oldBaselineY + 6 > oldHeight);
  assert.ok(glyph.baselineY + 6 <= glyph.height);
  assert.equal(glyph.width, cell + pad * 2);
  assert.equal(glyph.bearingX, pad);
  assert.equal(glyph.baselineY, 40);
  assert.equal(glyph.height, 50);
  assert.equal(glyph.height - glyph.baselineY, 10);
  assert.ok(glyph.height - glyph.baselineY >= Math.ceil(40 * MIN_GLYPH_DESCENT_RATIO));
  assert.ok(glyph.height - (glyph.baselineY + CJK_40.actualBoundingBoxDescent) >= 1);
  assert.ok(glyph.baselineY >= CJK_40.actualBoundingBoxAscent + 1);

  // fillText draws at the returned anchor (bearingX, baselineY); glyph-atlas maps it
  // to quad.x = penX - bearingX, quad.y = baselineScreenY - baselineY.
  assert.equal(state.measureCalls.length, 1);
  assert.equal(state.measureCalls[0].text, '中');
  assert.equal(state.measureCalls[0].font, 'normal 700 40px "Noto Sans SC"');
  assert.equal(state.measureCalls[0].textBaseline, 'alphabetic');
  assert.equal(state.measureCalls[0].textAlign, 'left');
  assert.equal(state.fillTextCalls.length, 1);
  assert.equal(state.fillTextCalls[0].text, '中');
  assert.equal(state.fillTextCalls[0].x, glyph.bearingX);
  assert.equal(state.fillTextCalls[0].y, glyph.baselineY);
  assert.deepEqual(state.clearCalls, [[0, 0, glyph.width, glyph.height]]);
  assert.deepEqual(state.getImageDataCalls, [[0, 0, glyph.width, glyph.height]]);
});

test('Latin g at 40px gets >= 9.2px of descent room below the baseline (old cell had 2px)', () => {
  const { env, state } = createMeasureEnv(() => LATIN_G_40);
  const rasterizer = createGlyphRasterizer({ env });
  const glyph = rasterizer.rasterizeGlyph(0x67, { family: 'Inter', weight: 400, style: 'normal', sizePx: 40 });

  assert.ok(glyph.height - glyph.baselineY >= 9.2);
  assert.equal(glyph.height - glyph.baselineY, 10);
  assert.ok(glyph.height - glyph.baselineY >= Math.ceil(40 * MIN_GLYPH_DESCENT_RATIO));
  assert.ok(glyph.height - (glyph.baselineY + LATIN_G_40.actualBoundingBoxDescent) >= 1);
  assert.equal(state.fillTextCalls.length, 1);
  assert.equal(state.fillTextCalls[0].x, glyph.bearingX);
  assert.equal(state.fillTextCalls[0].y, glyph.baselineY);
});

test('zero-descent glyphs still reserve the minimum descent floor without inflating ascent', () => {
  const { env } = createMeasureEnv((text, state) => {
    const size = parseSizePx(state.font);
    return { width: size * 0.6, actualBoundingBoxAscent: size * 0.72, actualBoundingBoxDescent: 0 };
  });
  const rasterizer = createGlyphRasterizer({ env });
  const g40 = rasterizer.rasterizeGlyph(0x30, { family: 'Inter', weight: 400, style: 'normal', sizePx: 40 });
  assert.equal(g40.baselineY, 40);
  assert.equal(g40.height - g40.baselineY, Math.ceil(40 * MIN_GLYPH_DESCENT_RATIO));
  assert.equal(g40.height, 40 + Math.ceil(40 * MIN_GLYPH_DESCENT_RATIO));

  const g16 = rasterizer.rasterizeGlyph(0x31, { family: 'Inter', weight: 400, style: 'normal', sizePx: 16 });
  assert.equal(g16.baselineY, 16);
  assert.equal(g16.height, 16 + Math.ceil(16 * MIN_GLYPH_DESCENT_RATIO));
});

test('measured descent/ascent beyond the floor grows the canvas and re-applies context state after resize', () => {
  const tallDescent = { width: 22, actualBoundingBoxAscent: 29, actualBoundingBoxDescent: 9.2 };
  const measured = createMeasureEnv(() => tallDescent, { resetOnResize: true });
  const rasterizer = createGlyphRasterizer({ env: measured.env });
  const glyph = rasterizer.rasterizeGlyph(0x67, { family: 'Inter', weight: 400, style: 'normal', sizePx: 40 });

  // Base cell is 40 + 10 = 50; measured descent 9.2 needs ceil(9.2) + 1 = 11 below baseline.
  assert.equal(measured.canvasRequests.length, 2);
  assert.deepEqual(measured.canvasRequests[measured.canvasRequests.length - 1], { width: 44, height: 51 });
  assert.equal(glyph.baselineY, 40);
  assert.equal(glyph.height, 51);
  assert.equal(measured.canvas.height, 51);
  assert.equal(measured.canvas.width, 44);
  assert.ok(glyph.height - (glyph.baselineY + 9.2) >= 1);
  assert.ok(measured.state.resetCount >= 2);
  assert.equal(measured.state.fillTextCalls.length, 1);
  assert.equal(measured.state.fillTextCalls[0].font, 'normal 400 40px "Inter"');
  assert.equal(measured.state.fillTextCalls[0].textBaseline, 'alphabetic');
  assert.equal(measured.state.fillTextCalls[0].textAlign, 'left');
  assert.equal(measured.state.fillTextCalls[0].x, glyph.bearingX);
  assert.equal(measured.state.fillTextCalls[0].y, glyph.baselineY);
  assert.deepEqual(measured.state.clearCalls, [[0, 0, 44, 51]]);

  const tallAscent = { width: 40, actualBoundingBoxAscent: 40.5, actualBoundingBoxDescent: 5.2 };
  const ascentCase = createMeasureEnv(() => tallAscent);
  const rasterizer2 = createGlyphRasterizer({ env: ascentCase.env });
  const glyph2 = rasterizer2.rasterizeGlyph(0x4e2d, { family: 'Noto Sans SC', weight: 400, style: 'normal', sizePx: 40 });
  assert.equal(glyph2.baselineY, 42);
  assert.equal(glyph2.height, 52);
  assert.ok(glyph2.baselineY - 40.5 >= 1);
  assert.equal(ascentCase.state.fillTextCalls[0].y, glyph2.baselineY);
});

test('real glyph-atlas pipeline: taller cell keeps the screen anchor identical to the old non-clipped geometry', () => {
  const measured = createMeasureEnv(() => CJK_40);
  const rasterizer = createGlyphRasterizer({ env: measured.env });
  const font = { family: 'Noto Sans SC', weight: 700, style: 'normal', sizePx: 40 };
  const cp = 0x4e2d;
  const penX = 100;
  const baselineScreenY = 200;
  const raster = rasterizer.rasterizeGlyph(cp, font);

  // Old reference geometry: square ceil(40) + 2*padding cell, baselineY = height - padding.
  const pad = DEFAULT_GLYPH_PADDING;
  const oldWidth = Math.ceil(40) + 2 * pad;
  const oldHeight = Math.ceil(40) + 2 * pad;
  const oldBearingX = pad;
  const oldBaselineY = oldHeight - pad;
  const oldQuad = { x: penX - oldBearingX, y: baselineScreenY - oldBaselineY };
  assert.equal(raster.width, oldWidth);
  assert.ok(raster.height > oldHeight);
  assert.notEqual(raster.baselineY, oldBaselineY);

  const atlas = createGlyphAtlas({ maxWidth: 128, maxHeight: 128 });
  const info = atlas.addGlyphFromPlatform(rasterizer, cp, font, { advancePx: 40 });
  assert.ok(info);
  // addGlyphFromPlatform re-enters rasterizeGlyph with the canonical font and hits the cache.
  assert.equal(measured.canvasRequests.length, 2);
  assert.deepEqual(measured.canvasRequests[measured.canvasRequests.length - 1], { width: raster.width, height: raster.height });
  assert.equal(measured.state.fillTextCalls.length, 1);

  const quads = emitGlyphQuads({
    lines: [{ baselineY: baselineScreenY, glyphs: [{ codePoint: cp, x: penX }] }],
    atlas,
    font,
  });
  assert.equal(quads.length, 1);
  const quad = quads[0];
  assert.equal(quad.x, penX - raster.bearingX);
  assert.equal(quad.y, baselineScreenY - raster.baselineY);
  assert.ok(Math.abs(quad.x + raster.bearingX - penX) <= 0.5);
  assert.ok(Math.abs(quad.y + raster.baselineY - baselineScreenY) <= 0.5);
  assert.equal(quad.w, raster.width);
  assert.equal(quad.h, raster.height);

  // Any ink point (dx, dy) relative to the pen baseline lands on the same screen point
  // as it did on the old non-clipped geometry (<= 0.5px).
  const inkOffsets = [[0, 0], [8.3, -20.1], [-1.25, 4.7], [12.5, 5.2], [20.75, -35.5]];
  for (const [dx, dy] of inkOffsets) {
    const oldScreenX = oldQuad.x + oldBearingX + dx;
    const oldScreenY = oldQuad.y + oldBaselineY + dy;
    const newScreenX = quad.x + raster.bearingX + dx;
    const newScreenY = quad.y + raster.baselineY + dy;
    assert.ok(Math.abs(newScreenX - oldScreenX) <= 0.5, `x drift for (${dx}, ${dy})`);
    assert.ok(Math.abs(newScreenY - oldScreenY) <= 0.5, `y drift for (${dx}, ${dy})`);
  }

  // The recorded fillText pen maps to the same screen point through the quad.
  const fill = measured.state.fillTextCalls[0];
  assert.equal(fill.text, '中');
  assert.equal(fill.x, raster.bearingX);
  assert.equal(fill.y, raster.baselineY);
  assert.ok(Math.abs(quad.x + fill.x - penX) <= 0.5);
  assert.ok(Math.abs(quad.y + fill.y - baselineScreenY) <= 0.5);

  // Origin offsets preserve the same anchor relation.
  const shifted = emitGlyphQuads({
    lines: [{ baselineY: baselineScreenY, glyphs: [{ codePoint: cp, x: penX }] }],
    atlas,
    originX: 30,
    originY: 50,
    font,
  });
  assert.equal(shifted.length, 1);
  assert.ok(Math.abs(shifted[0].x + raster.bearingX - (30 + penX)) <= 0.5);
  assert.ok(Math.abs(shifted[0].y + raster.baselineY - (50 + baselineScreenY)) <= 0.5);
});

test('atlas shelf packing 20 mixed-size glyphs with taller cells yields non-overlapping rects', () => {
  const measured = createMeasureEnv((text, state) => {
    const size = parseSizePx(state.font);
    return {
      width: size * 0.9,
      actualBoundingBoxAscent: size * 0.88,
      actualBoundingBoxDescent: size * 0.22,
    };
  });
  const rasterizer = createGlyphRasterizer({ env: measured.env });
  const atlas = createGlyphAtlas({ maxWidth: 256, maxHeight: 256, maxPages: 8, padding: 2 });
  const sizes = [12, 16, 20, 24, 32, 40];
  const infos = [];
  for (let i = 0; i < 20; i += 1) {
    const sizePx = sizes[i % sizes.length];
    const font = { family: 'PackFont', weight: 400, style: 'normal', sizePx };
    const cp = 0x41 + i;
    const info = atlas.addGlyphFromPlatform(rasterizer, cp, font, { advancePx: sizePx });
    assert.ok(info, `glyph ${i} placed`);
    assert.equal(info.width, Math.ceil(sizePx) + 2 * 2);
    assert.ok(info.height > Math.ceil(sizePx), `cell ${info.height} taller than old square cell ${Math.ceil(sizePx)}`);
    assert.ok(info.height - info.baselineY >= Math.ceil(sizePx * MIN_GLYPH_DESCENT_RATIO));
    assert.ok(info.height - (info.baselineY + sizePx * 0.22) >= 1);
    infos.push(info);
  }
  assert.equal(atlas.getStats().glyphCount, 20);
  const pages = atlas.getPages();
  assert.ok(pages.length >= 1 && pages.length <= 8);
  for (const info of infos) {
    const page = pages[info.pageIndex];
    assert.ok(page);
    assert.ok(info.x >= 0 && info.y >= 0);
    assert.ok(info.x + info.width <= page.width, 'rect inside page horizontally');
    assert.ok(info.y + info.height <= page.height, 'rect inside page vertically');
  }
  for (let i = 0; i < infos.length; i += 1) {
    for (let j = i + 1; j < infos.length; j += 1) {
      const a = infos[i];
      const b = infos[j];
      if (a.pageIndex !== b.pageIndex) continue;
      const overlap = a.x < b.x + b.width && b.x < a.x + a.width
        && a.y < b.y + b.height && b.y < a.y + a.height;
      assert.equal(overlap, false, `glyphs ${i} and ${j} overlap`);
    }
  }
  assert.equal(measured.canvasRequests.length, 21);
  assert.deepEqual(measured.canvasRequests.slice(1), infos.map((info) => ({ width: info.width, height: info.height })));
  assert.equal(measured.state.fillTextCalls.length, 20);
});

test('unsupported stroke descriptor fields are ignored and never issue strokeText', () => {
  const { env, state } = createMeasureEnv(() => CJK_40);
  const rasterizer = createGlyphRasterizer({ env });
  const plain = rasterizer.rasterizeGlyph(0x4e2d, { family: 'Noto Sans SC', weight: 700, style: 'normal', sizePx: 40 });
  const strokeFont = {
    family: 'Noto Sans SC',
    weight: 700,
    style: 'normal',
    sizePx: 40,
    strokeWidth: 8,
    textStroke: { width: 8 },
  };
  const strokeGlyph = rasterizer.rasterizeGlyph(0x4e2f, strokeFont);
  assert.equal(state.strokeTextCalls.length, 0);
  // browser-glyph-rasterizer has no stroke mode: stroke fields never add cell room.
  assert.equal(strokeGlyph.width, plain.width);
  assert.equal(strokeGlyph.height, plain.height);
  assert.equal(strokeGlyph.baselineY, plain.baselineY);
  assert.equal(strokeGlyph.font, plain.font);
  assert.equal(state.fillTextCalls.length, 2);
  assert.equal(state.fillTextCalls[1].y, strokeGlyph.baselineY);
});

test('absurd sizePx still fails RangeError before allocating or caching (pre- and post-measure)', () => {
  const measured = createMeasureEnv(() => CJK_40);
  const rasterizer = createGlyphRasterizer({ env: measured.env });
  assert.throws(() => rasterizer.rasterizeGlyph(65, { family: 'A', sizePx: 1e9 }), RangeError);
  assert.throws(() => rasterizer.rasterizeGlyph(65, { family: 'A', sizePx: 1e9 }), /sizePx|canvas/);
  // 4000px fits the old square-cell cap but not the metrics-driven cell (4000 + 1000 > 4096).
  assert.throws(() => rasterizer.rasterizeGlyph(65, { family: 'A', sizePx: 4000 }), RangeError);
  assert.equal(measured.canvasRequests.length, 0);
  assert.equal(rasterizer.getCacheSize(), 0);
  assert.equal(rasterizer.getStats().failures, 3);

  // Post-measure cap: the clamped measurement pushes height past MAX_GLYPH_CELL.
  const overCap = createMeasureEnv(() => ({ width: 10, actualBoundingBoxAscent: 9999, actualBoundingBoxDescent: 0 }));
  const r2 = createGlyphRasterizer({ env: overCap.env });
  assert.throws(() => r2.rasterizeGlyph(65, { family: 'A', sizePx: 3000 }), RangeError);
  assert.equal(overCap.canvasRequests.length, 1);
  assert.equal(r2.getCacheSize(), 0);
  assert.equal(r2.getStats().failures, 1);
});

test('hostile measureText degrades to safe fallback dims and never yields NaN', () => {
  const sizePx = 40;
  const cell = Math.ceil(sizePx);
  const fallbackHeight = cell + Math.ceil(sizePx * MIN_GLYPH_DESCENT_RATIO);
  const cases = [
    () => { throw new Error('measure boom'); },
    () => null,
    () => undefined,
    () => 42,
    () => 'metrics',
    () => ({ width: 10 }),
    () => ({ width: NaN, actualBoundingBoxAscent: NaN, actualBoundingBoxDescent: Infinity }),
    () => ({ actualBoundingBoxAscent: -50, actualBoundingBoxDescent: -12.5 }),
    () => ({
      get actualBoundingBoxAscent() { throw new Error('getter boom'); },
      get actualBoundingBoxDescent() { throw new Error('getter boom'); },
    }),
  ];
  for (const impl of cases) {
    const { env, state } = createMeasureEnv(impl);
    const rasterizer = createGlyphRasterizer({ env });
    const glyph = rasterizer.rasterizeGlyph(0x4e2d, { family: 'A', weight: 400, style: 'normal', sizePx });
    assert.equal(glyph.width, cell + 2 * DEFAULT_GLYPH_PADDING);
    assert.equal(glyph.height, fallbackHeight);
    assert.equal(glyph.baselineY, cell);
    assert.equal(glyph.bearingX, DEFAULT_GLYPH_PADDING);
    assert.equal(Number.isFinite(glyph.height), true);
    assert.equal(Number.isFinite(glyph.width), true);
    assert.equal(Number.isFinite(glyph.baselineY), true);
    assert.equal(glyph.data.length, glyph.width * glyph.height);
    assert.equal(state.fillTextCalls.length, 1);
    assert.equal(state.fillTextCalls[0].y, glyph.baselineY);
    assert.equal(rasterizer.getStats().failures, 0);
  }
});

test('extreme but finite measured metrics are clamped to MAX_GLYPH_METRIC_RATIO * sizePx', () => {
  const sizePx = 40;
  const { env, state } = createMeasureEnv(() => ({
    width: 40,
    actualBoundingBoxAscent: 1e12,
    actualBoundingBoxDescent: 1e12,
  }));
  const rasterizer = createGlyphRasterizer({ env });
  const glyph = rasterizer.rasterizeGlyph(0x4e2d, { family: 'A', weight: 400, style: 'normal', sizePx });
  const room = Math.ceil(sizePx * MAX_GLYPH_METRIC_RATIO) + 1;
  assert.equal(glyph.baselineY, room);
  assert.equal(glyph.height, room * 2);
  assert.equal(Number.isFinite(glyph.height), true);
  assert.equal(Number.isFinite(glyph.baselineY), true);
  assert.equal(state.fillTextCalls[0].y, glyph.baselineY);
});

test('cache key stays family|weight|style|sizePx|codePoint and geometry is deterministic across clearCache', () => {
  const metricsByChar = {
    0x67: { width: 22, actualBoundingBoxAscent: 29.2, actualBoundingBoxDescent: 8.2 },
    0x61: { width: 21, actualBoundingBoxAscent: 29, actualBoundingBoxDescent: 9.2 },
  };
  const measured = createMeasureEnv((text) => metricsByChar[text.codePointAt(0)] || { width: 10 });
  const rasterizer = createGlyphRasterizer({ env: measured.env });
  const font = { family: 'Inter', weight: 400, style: 'normal', sizePx: 40 };
  const g = rasterizer.rasterizeGlyph(0x67, font);
  const a = rasterizer.rasterizeGlyph(0x61, font);
  assert.equal(g.key, 'Inter|400|normal|40|103');
  assert.equal(a.key, 'Inter|400|normal|40|97');
  assert.equal(g.height, 50);
  assert.equal(a.height, 51);
  assert.equal(g.height - g.baselineY, 10);
  assert.equal(a.height - a.baselineY, 11);

  const again = rasterizer.rasterizeGlyph(0x67, { ...font });
  assert.equal(again, g);
  assert.equal(measured.canvasRequests.length, 3);
  assert.deepEqual(measured.canvasRequests.slice(1), [
    { width: g.width, height: g.height },
    { width: a.width, height: a.height },
  ]);
  assert.equal(measured.state.fillTextCalls.length, 2);

  assert.equal(rasterizer.clearCache(), 2);
  const reg = rasterizer.rasterizeGlyph(0x67, font);
  assert.notEqual(reg, g);
  assert.equal(reg.width, g.width);
  assert.equal(reg.height, g.height);
  assert.equal(reg.baselineY, g.baselineY);
  assert.equal(measured.canvasRequests.length, 4);
  assert.deepEqual(measured.canvasRequests[measured.canvasRequests.length - 1], { width: reg.width, height: reg.height });
  assert.equal(measured.state.measureCalls.length, 3);
});

test('font loading failure stats are unchanged and measurement does not mask them', async () => {
  const env = createFakeEnv({ fontFaceLoadError: new Error('bad font data') });
  const rasterizer = createGlyphRasterizer({ env });
  await assert.rejects(() => rasterizer.loadFont('Bad', new Uint8Array([0])), /bad font data/);
  assert.equal(rasterizer.getStats().fontsLoaded, 0);
  assert.equal(rasterizer.getStats().failures, 1);

  const glyph = rasterizer.rasterizeGlyph(0x41, FONT_16);
  const stats = rasterizer.getStats();
  assert.equal(stats.failures, 1);
  assert.equal(stats.cacheMisses, 1);
  assert.equal(stats.fontsLoaded, 0);
  assert.equal(glyph.height, Math.ceil(16) + Math.ceil(16 * MIN_GLYPH_DESCENT_RATIO));
  assert.equal(glyph.baselineY, 16);
});
