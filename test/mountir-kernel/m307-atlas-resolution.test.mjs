// M307: atlas raster resolution doubled (24px/16x36 -> 48px/32x72) to cut the
// vsChrome ink/inkMass residual at small preset font sizes. The bake-atlas
// glyph is drawn once per code point at ATLAS_FONT_SIZE and sampled into
// quads of Math.round(cell * fontSize/ATLAS_FONT_SIZE); at 16px the old bake
// downsampled 24->16 through the 0.5px UV inset stretch (cell/(cell-1) =
// 1.071x horizontally), widening strokes and lifting the ink top by ~1px
// (measured on wt-297 products: 16px ink dy -0.62 CSS px, inkMass worst
// rows all have have>want). Doubling the bake size keeps every preset quad
// size/step identical (cell ratio cell/fontSize unchanged: 2/3 and 3/2) while
// halving the inset stretch (32/31 = 1.032x) and the rasterization error.
// These tests pin both halves: the new absolute resolution AND the unchanged
// slot geometry, so reverting either half fails.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ATLAS_FONT_SIZE,
  ATLAS_CELL_W,
  ATLAS_CELL_H,
  ATLAS_COLS,
  ATLAS_ROWS,
  ATLAS_WIDTH,
  ATLAS_HEIGHT,
  ATLAS_FONT,
  ATLAS_BASELINE_OFFSET,
  ATLAS_RASTER_BASELINE,
  glyphQuadBaselineOffset,
  glyphCellOrigin,
  glyphUvRect,
  createFallbackGlyphMetrics,
  bakeGlyphsIntoAtlas,
} from '../../prototypes/mountir/text-atlas.mjs';
import { computeTextSlotGeometry } from '../../prototypes/mountir/draw-plan.mjs';

test('M307: atlas bake resolution is 48px in 32x72 cells (16 cols kept for the shader grid)', () => {
  assert.equal(ATLAS_FONT_SIZE, 48);
  assert.equal(ATLAS_CELL_W, 32);
  assert.equal(ATLAS_CELL_H, 72);
  // shaders.mjs indexes glyphs with mod(g, 16.0) / floor(g / 16.0); the column
  // count must stay 16 or the out-of-scope shader would sample wrong cells.
  assert.equal(ATLAS_COLS, 16);
  assert.equal(ATLAS_WIDTH, ATLAS_COLS * ATLAS_CELL_W);
  assert.equal(ATLAS_HEIGHT, ATLAS_ROWS * ATLAS_CELL_H);
  assert.match(ATLAS_FONT, /^bold 48px Consolas/);
});

test('M307: UV inset stretch and baseline offset shrink with the larger cell', () => {
  // Horizontal stretch of the sampled cell interior (cellW sampled over
  // cellW-1 texels after the 0.5px inset on both sides): 32/31 < 16/15.
  assert.ok(ATLAS_CELL_W / (ATLAS_CELL_W - 1) < 16 / 15, 'inset stretch must improve vs the 16px cell');
  assert.ok(ATLAS_CELL_H / (ATLAS_CELL_H - 1) < 36 / 35, 'vertical inset stretch must improve vs the 36px cell');
  // Bake baseline sits at cellH/2 + 0.35*fontSize below the cell top; with the
  // doubled cell this is 36 + 16.8 = 52.8 atlas px (26.4 at the old 24px bake).
  // M315: canvas 2D snaps that baseline to the integer row 53, so the bake uses
  // ATLAS_RASTER_BASELINE and the quad UV mapping references the same value.
  const baselineOffset = ATLAS_CELL_H / 2 + ATLAS_FONT_SIZE * 0.35;
  assert.ok(Math.abs(baselineOffset - 52.8) < 1e-9, `baseline offset ${baselineOffset}`);
  assert.equal(ATLAS_BASELINE_OFFSET, baselineOffset);
  assert.equal(ATLAS_RASTER_BASELINE, 53);
  // Rendered atlas baseline below a quad top through the shader's [0.5, cellH-0.5]
  // texel-center mapping: 24px quad (24 CSS px) maps 52.5/71 * 24 = 17.7465 CSS px.
  assert.ok(Math.abs(glyphQuadBaselineOffset(24) - (52.5 / 71) * 24) < 1e-12);
  // The glyph UV rect of slot 0 spans [0.5, cellW-0.5] x [0.5, cellH-0.5].
  const [u0, v0, u1, v1] = glyphUvRect(0);
  assert.ok(Math.abs(u0 - 0.5 / ATLAS_WIDTH) < 1e-12);
  assert.ok(v1 > v0 && u1 > u0);
});

test('M307: preset slot geometry is unchanged by the resolution doubling', () => {
  // quadW/quadH/stepX for every preset font size must match the M297-era
  // 24px/16x36 numbers exactly (cell/fontSize ratios 2/3 and 3/2 preserved).
  // M315: quadH is now fractional (the quad height absorbs the integer-CSS
  // baseline snap); designQuadH keeps the old resolution-derived value and
  // startY stays the design round plus the M315 integer snap shift.
  const metrics = createFallbackGlyphMetrics();
  const expected = new Map([
    [16, [11, 24, 11]],
    [18, [12, 27, 12]],
    [20, [13, 30, 13]],
    [22, [15, 33, 15]],
    [24, [16, 36, 16]],
  ]);
  for (const [fontSize, [quadW, designQuadH, stepX]] of expected) {
    const g = computeTextSlotGeometry(
      { fontSize, maxChars: 4, align: 'center', box: [0, 0, 100, 40] },
      metrics,
      [0, 0, 100, 40],
    );
    assert.equal(g.quadW, quadW, `fontSize ${fontSize} quadW`);
    assert.equal(g.designQuadH, designQuadH, `fontSize ${fontSize} designQuadH`);
    assert.equal(g.stepX, stepX, `fontSize ${fontSize} stepX`);
    assert.ok(Number.isInteger(g.startY), `fontSize ${fontSize} startY integer`);
    assert.equal(g.baselineY, Math.round(g.designBaseline), `fontSize ${fontSize} baselineY`);
    assert.ok(Math.abs(g.startY + glyphQuadBaselineOffset(g.quadH) - g.baselineY) < 1e-9, `fontSize ${fontSize} baseline snap`);
  }
});

test('M307: bake places glyphs centered at the doubled-cell baseline', () => {
  const calls = [];
  const ctx = {
    font: '',
    fillStyle: '',
    textBaseline: '',
    textAlign: '',
    measureText(ch) { return { width: 20 }; },
    fillText(ch, x, y) { calls.push({ ch, x, y }); },
  };
  const metrics = createFallbackGlyphMetrics();
  const res = bakeGlyphsIntoAtlas(ctx, metrics, [0x41]); // 'A'
  assert.deepEqual(res.bakedSlots, [0x41 - 0x20]);
  assert.equal(calls.length, 1);
  const origin = glyphCellOrigin(0x41 - 0x20);
  assert.equal(calls[0].x, origin.x + ATLAS_CELL_W / 2);
  // M315: explicit integer raster baseline (53); Chrome already rasterized 52.8 there.
  assert.equal(calls[0].y, origin.y + ATLAS_RASTER_BASELINE);
  assert.equal(calls[0].y, origin.y + 53);
  assert.equal(metrics.fontSize, 48);
  assert.equal(metrics.cellW, 32);
  assert.equal(metrics.cellH, 72);
});
