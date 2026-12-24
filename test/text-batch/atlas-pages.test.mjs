import test from 'node:test';
import assert from 'node:assert/strict';

import { GlyphAtlas, glyphCacheKey } from '../../prototypes/text-batch/atlas.mjs';
import { PREBAKED_CHARS } from '../../prototypes/text-batch/text-packer.mjs';

// Minimal mock 2D canvas context that tracks fillText / measureText through wrapper counters
// installed by GlyphAtlas and implements save/restore/translate/scale/transform.
function createMockCanvasFactory(width, height) {
  const stateStack = [];
  const state = { font: '', fillStyle: '#000', textAlign: 'left', textBaseline: 'alphabetic', letterSpacing: '0px' };
  const ctx = {
    canvas: null,
    fillTexts: [],
    measureCalls: [],
    save() { stateStack.push({ ...state }); },
    restore() { Object.assign(state, stateStack.pop() || {}); },
    translate() {},
    scale() {},
    setTransform() {},
    clearRect() {},
    fillText(text, x, y) { this.fillTexts.push({ text, x, y, font: state.font }); },
    measureText(text) {
      this.measureCalls.push({ text, font: state.font });
      const px = Number.parseFloat(state.font.match(/(\d+(?:\.\d+)?)px/)?.[1] || '16');
      const isAscii = text.codePointAt(0) < 128;
      const isHg = text === 'Hg中';
      return {
        width: isHg ? px * 2.2 : text.length * (isAscii ? px * 0.55 : px),
        actualBoundingBoxLeft: 1,
        actualBoundingBoxRight: isAscii ? px * 0.5 : px * 0.95,
        actualBoundingBoxAscent: isHg ? px * 0.88 : px * 0.8,
        actualBoundingBoxDescent: isHg ? px * 0.12 : px * 0.1,
        fontBoundingBoxAscent: px * 0.88,
        fontBoundingBoxDescent: px * 0.12,
      };
    },
    get font() { return state.font; },
    set font(v) { state.font = v; },
    get fillStyle() { return state.fillStyle; },
    set fillStyle(v) { state.fillStyle = v; },
    get textAlign() { return state.textAlign; },
    set textAlign(v) { state.textAlign = v; },
    get textBaseline() { return state.textBaseline; },
    set textBaseline(v) { state.textBaseline = v; },
    get letterSpacing() { return state.letterSpacing; },
    set letterSpacing(v) { state.letterSpacing = v; },
  };
  const canvas = { width, height, _mockCtx: ctx };
  ctx.canvas = canvas;
  canvas.getContext = (kind) => (kind === '2d' ? ctx : null);
  return canvas;
}

test('GlyphAtlas 64x64 cells with 2px padding prebake 0-9 . : % + - onto page 0', () => {
  const atlas = new GlyphAtlas({
    cellSize: 64,
    padding: 2,
    pageSize: 256, // 4x4 = 16 cells per page
    fontFamily: 'sans-serif',
    fontPx: 16,
    fontWeight: 700,
    canvasFactory: (w, h) => createMockCanvasFactory(w, h),
  });

  assert.equal(atlas.cellSize, 64);
  assert.equal(atlas.padding, 2);
  assert.equal(atlas.perPageCapacity, 16);
  for (const ch of PREBAKED_CHARS) {
    const g = atlas.getGlyph(ch, 16, 700);
    assert.ok(g, `prebaked glyph ${ch} exists`);
    assert.equal(g.atlasPage, 0, `prebaked ${ch} lives on page 0`);
    assert.ok(g.u0 >= 0 && g.u1 <= 1 && g.v0 >= 0 && g.v1 <= 1);
    assert.ok(g.u1 > g.u0 && g.v1 > g.v0);
    assert.ok(g.w > 0 && g.h > 0 && Number.isFinite(g.advance) && Number.isFinite(g.bearingX) && Number.isFinite(g.bearingY));
  }
  // 15 prebaked chars used 15 cells on page 0 -> 1 free cell left.
  assert.equal(atlas.pages[0].cellCount, PREBAKED_CHARS.length);
  assert.equal(atlas.pages.length, 1);
  assert.ok(atlas.stats.prebakeMeasureTextCalls > 0);
});

test('ensureGlyphs calls measureText/fillText only for cache misses; cached digits cause 0 measureText delta', () => {
  const atlas = new GlyphAtlas({
    cellSize: 64,
    padding: 2,
    pageSize: 1024,
    fontPx: 16,
    fontWeight: 700,
    prebake: [
      { fontPx: 16, fontWeight: 700 },
      { fontPx: 32, fontWeight: 700 },
    ],
    canvasFactory: (w, h) => createMockCanvasFactory(w, h),
  });

  // L1 pure digit + punctuation changes: prebaked for 32px/700 -> 0 measureText, 0 fillText
  for (const text of ['01:23', '98.7%', '12+3-4', '00:05', '9:59']) {
    const res = atlas.ensureGlyphs(text, { fontPx: 32, fontWeight: 700 });
    assert.equal(res.measureTextDelta, 0, `L1 digit string ${text} must not call measureText`);
    assert.equal(res.fillTextDelta, 0, `L1 digit string ${text} must not call fillText`);
    assert.equal(res.misses, 0);
  }

  // Mixed L1 numeric string at default fontPx/weight
  const mBefore = atlas.stats.measureTextCalls;
  atlas.ensureGlyphs('0123456789.:%+-', 16, 700);
  assert.equal(atlas.stats.measureTextCalls - mBefore, 0);

  // New CJK chars miss once, then hit cache with 0 measureText/fillText on subsequent updates
  const r1 = atlas.ensureGlyphs('圣水消耗骑士', 16, 700);
  assert.equal(r1.misses, 6);
  assert.ok(r1.measureTextDelta >= 6); // 6 glyphs (+ possible font metric probe once)
  assert.equal(r1.fillTextDelta, 6);

  const r2 = atlas.ensureGlyphs('骑士圣水', 16, 700);
  assert.equal(r2.misses, 0);
  assert.equal(r2.measureTextDelta, 0);
  assert.equal(r2.fillTextDelta, 0);
});

test('multi-page overflow opens new page and keeps page 0 prebaked glyphs bound to page 0', () => {
  const atlas = new GlyphAtlas({
    cellSize: 64,
    padding: 2,
    pageSize: 128, // 2x2 = 4 cells per page! 15 prebaked chars fill page 0 and pages 1..3
    fontPx: 16,
    fontWeight: 400,
    maxPages: 8,
    canvasFactory: (w, h) => createMockCanvasFactory(w, h),
  });

  assert.ok(atlas.pages.length > 1, 'prebake overflow must open extra pages');
  // Every prebaked char requested at (16,400) fills from page 0; first 4 on page 0.
  const digit = atlas.getGlyph('0', 16, 400);
  assert.equal(digit.atlasPage, 0);

  // Explicitly rasterize known glyphs with pageSize 512 (8x8 = 64 per page) for exact page check
  const atlas2 = new GlyphAtlas({
    cellSize: 64,
    padding: 2,
    pageSize: 512, // 64 cells per page
    fontPx: 16,
    fontWeight: 400,
    prebake: [{ fontPx: 16, fontWeight: 400 }],
    canvasFactory: (w, h) => createMockCanvasFactory(w, h),
  });
  assert.equal(atlas2.perPageCapacity, 64);
  const digit0 = atlas2.getGlyph('0', 16, 400);
  assert.equal(digit0.atlasPage, 0);
  const cjkChars = [];
  for (let i = 0; i < 80; i += 1) cjkChars.push(String.fromCodePoint(0x4e00 + i));
  atlas2.ensureGlyphs(cjkChars.join(''), 16, 400);
  assert.equal(atlas2.pages.length, 2, '64 capacity - 15 prebaked = 49 free on page 0, 80 misses open page 1');
  assert.equal(atlas2.getGlyph(cjkChars[50], 16, 400).atlasPage, 1);
  // Prebaked digit remains on page 0 and 0 measureText on L1
  const before = atlas2.stats.measureTextCalls;
  atlas2.ensureGlyphs('0123456789', 16, 400);
  assert.equal(atlas2.stats.measureTextCalls - before, 0);
  assert.equal(atlas2.getGlyph('0', 16, 400).atlasPage, 0);

  assert.equal(glyphCacheKey('A', 16, 400), 'A\u000016\u0000400');
});

test('atlas exposes page dirty rects and clears them only after upload acknowledgment', () => {
  const atlas = new GlyphAtlas({
    cellSize: 64,
    padding: 2,
    pageSize: 256,
    fontPx: 16,
    fontWeight: 400,
    canvasFactory: (w, h) => createMockCanvasFactory(w, h),
  });
  // Constructor prebake leaves dirty rects on page 0
  const initialDirty = atlas.getPageDirtyRects(0);
  assert.ok(initialDirty.length >= 1);
  atlas.clearPageDirtyRects(0);
  assert.deepEqual(atlas.getPageDirtyRects(0), []);

  // Cache-hit ensureGlyphs adds no dirty rects
  atlas.ensureGlyphs('0123456789', 16, 400);
  assert.deepEqual(atlas.getPageDirtyRects(0), []);
  const drainedClean = atlas.drainDirtyPages();
  assert.equal(drainedClean.length, 0);

  // A cache miss marks its cell dirty
  atlas.ensureGlyphs('骑', 16, 400);
  assert.equal(atlas.getPageDirtyRects(0).length, 1);
  const drainedDirty = atlas.drainDirtyPages();
  assert.equal(drainedDirty.length, 1);
  assert.deepEqual(atlas.getPageDirtyRects(0), []);
});
