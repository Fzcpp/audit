import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createGlyphAtlas, emitGlyphQuads } from '../../src/air-font/glyph-atlas.mjs';

function addFontGlyphs(atlas, family, sizePx, glyphs) {
  const font = { family, weight: 400, style: 'normal', sizePx };
  for (const g of glyphs) {
    atlas.addGlyph({
      key: `${family}|400|normal|${sizePx}|${g.cp}`,
      codePoint: g.cp,
      width: g.w,
      height: g.h,
      bearingX: 1,
      baselineY: g.h,
      advancePx: g.w + 1,
    });
  }
  return font;
}

const LINE = (codes) => [{
  baselineY: 20,
  glyphs: codes.map((cp, i) => ({ codePoint: cp, char: String.fromCodePoint(cp), x: i * 10 })),
}];

test('hotpath memo: repeated emitGlyphQuads hits the persistent resolve memo and returns identical geometry', () => {
  const atlas = createGlyphAtlas({ maxWidth: 128, maxHeight: 128, padding: 1 });
  const font = addFontGlyphs(atlas, 'Memo', 16, [
    { cp: 65, w: 10, h: 12 },
    { cp: 66, w: 8, h: 9 },
  ]);

  const first = emitGlyphQuads({ lines: LINE([65, 66, 65, 66]), atlas, font, originX: 5, originY: 3, color: [1, 0, 0, 1] });
  assert.equal(first.length, 4);
  // Second call reads the atlas-persistent memo (same resolve signature + cp).
  const second = emitGlyphQuads({ lines: LINE([65, 66, 65, 66]), atlas, font, originX: 5, originY: 3, color: [1, 0, 0, 1] });
  assert.equal(second.length, 4);
  for (let i = 0; i < 4; i += 1) {
    assert.equal(second[i].x, first[i].x);
    assert.equal(second[i].y, first[i].y);
    assert.equal(second[i].w, first[i].w);
    assert.equal(second[i].u0, first[i].u0);
    assert.equal(second[i].key, first[i].key);
    assert.equal(second[i].pageIndex, first[i].pageIndex);
  }
  // Memoized records never leak mutable GlyphInfo objects: color arrays stay per-quad.
  second[0].color[0] = 0;
  assert.equal(second[1].color[0], 1);
  assert.equal(first[0].color[0], 1);
});

test('hotpath memo: negative cache sentinel is cleared when the glyph is added later', () => {
  const atlas = createGlyphAtlas({ maxWidth: 128, maxHeight: 128, padding: 1 });
  const font = { family: 'Neg', weight: 400, style: 'normal', sizePx: 16 };
  const keyA = 'Neg|400|normal|16|65';

  assert.equal(emitGlyphQuads({ lines: LINE([65, 65]), atlas, font }).length, 0);
  atlas.addGlyph({ key: keyA, codePoint: 65, width: 10, height: 12, bearingX: 1, baselineY: 12, advancePx: 11 });
  const quads = emitGlyphQuads({ lines: LINE([65, 65]), atlas, font });
  assert.equal(quads.length, 2);
  assert.equal(quads[0].key, keyA);
  assert.equal(quads[0].w, 10);
});

test('hotpath memo: atlas.clear() and re-add with different metrics never return stale geometry', () => {
  const atlas = createGlyphAtlas({ maxWidth: 128, maxHeight: 128, padding: 1 });
  const font = addFontGlyphs(atlas, 'Reset', 16, [{ cp: 97, w: 8, h: 9 }]);
  const before = emitGlyphQuads({ lines: LINE([97]), atlas, font });
  assert.equal(before[0].w, 8);

  atlas.clear();
  assert.equal(emitGlyphQuads({ lines: LINE([97]), atlas, font }).length, 0);

  addFontGlyphs(atlas, 'Reset', 16, [{ cp: 97, w: 14, h: 15 }]);
  const after = emitGlyphQuads({ lines: LINE([97]), atlas, font });
  assert.equal(after.length, 1);
  assert.equal(after[0].w, 14);
  assert.equal(after[0].h, 15);
  assert.equal(after[0].x, 1);
});

test('hotpath memo: LRU eviction invalidates cached resolves and picks the new cell', () => {
  const atlas = createGlyphAtlas({ maxWidth: 20, maxHeight: 20, padding: 1, maxPages: 1, overflowPolicy: 'evict-lru' });
  atlas.addGlyph({ key: 'Ev|400|normal|16|97', codePoint: 97, width: 14, height: 14, bearingX: 1, baselineY: 14, advancePx: 15 });
  const font = { family: 'Ev', weight: 400, style: 'normal', sizePx: 16 };
  const first = emitGlyphQuads({ lines: LINE([97]), atlas, font });
  assert.equal(first.length, 1);
  assert.equal(first[0].key, 'Ev|400|normal|16|97');

  // New glyph evicts the page: the old key disappears, the new one resolves.
  const second = atlas.addGlyph({ key: 'Ev|400|normal|16|98', codePoint: 98, width: 12, height: 13, bearingX: 2, baselineY: 13, advancePx: 13 });
  assert.ok(second);
  assert.equal(atlas.getGlyph(97), null);
  const stale = emitGlyphQuads({ lines: LINE([97]), atlas, font });
  assert.equal(stale.length, 0);
  const fresh = emitGlyphQuads({ lines: LINE([98]), atlas, font });
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].key, 'Ev|400|normal|16|98');
  assert.equal(fresh[0].w, 12);
  assert.equal(fresh[0].x, 2);
});

test('hotpath memo: scale/font signature keeps separate tables and font mutation rebuilds key prefixes', () => {
  const atlas = createGlyphAtlas({ maxWidth: 128, maxHeight: 128, padding: 1 });
  const font16 = addFontGlyphs(atlas, 'Sig', 16, [{ cp: 65, w: 10, h: 12 }]);
  const font32 = addFontGlyphs(atlas, 'Sig', 32, [{ cp: 65, w: 20, h: 24 }]);

  const q16 = emitGlyphQuads({ lines: LINE([65]), atlas, font: font16 });
  const q32 = emitGlyphQuads({ lines: LINE([65]), atlas, font: font32 });
  assert.equal(q16.length, 1);
  assert.equal(q32.length, 1);
  assert.equal(q16[0].w, 10);
  assert.equal(q32[0].w, 20);
  assert.equal(q16[0].key, 'Sig|400|normal|16|65');
  assert.equal(q32[0].key, 'Sig|400|normal|32|65');

  // In-place font mutation (sizePx 16 -> 32) must rebuild the cached key plan.
  font16.sizePx = 32;
  const mutated = emitGlyphQuads({ lines: LINE([65]), atlas, font: font16 });
  assert.equal(mutated.length, 1);
  assert.equal(mutated[0].key, 'Sig|400|normal|32|65');
  assert.equal(mutated[0].w, 20);
});

test('hotpath memo: fallback font chain is part of the signature and LRU touch order survives memo hits', () => {
  const atlas = createGlyphAtlas({ maxWidth: 128, maxHeight: 128, padding: 1 });
  atlas.addGlyph({ key: 'Fb|400|normal|16|65', codePoint: 65, width: 11, height: 12, bearingX: 1, baselineY: 10, advancePx: 11 });
  const primary = { family: 'Pm', weight: 400, style: 'normal', sizePx: 16 };
  const viaFallback = emitGlyphQuads({ lines: LINE([65]), atlas, font: primary, fallbackFonts: ['Fb'] });
  assert.equal(viaFallback.length, 1);
  assert.equal(viaFallback[0].w, 11);
  // Second call hits the fallback-signature memo and stays exact.
  const again = emitGlyphQuads({ lines: LINE([65]), atlas, font: primary, fallbackFonts: ['Fb'] });
  assert.equal(again.length, 1);
  assert.equal(again[0].key, 'Fb|400|normal|16|65');

  // LRU: a memoized hit on A must still touch A's page, so B (touched in
  // between via getGlyph) becomes the eviction victim instead of A.
  const lru = createGlyphAtlas({ maxWidth: 20, maxHeight: 20, padding: 1, maxPages: 2, overflowPolicy: 'evict-lru' });
  const lruFont = { family: 'LRU', weight: 400, style: 'normal', sizePx: 16 };
  lru.addGlyph({ key: 'LRU|400|normal|16|65', codePoint: 65, width: 14, height: 14, bearingX: 0, baselineY: 14, advancePx: 15 });
  lru.addGlyph({ key: 'B', width: 14, height: 14 });
  // First emit resolves through getRecord (touches page 0), B is touched after it.
  emitGlyphQuads({ lines: LINE([65]), atlas: lru, font: lruFont });
  assert.equal(lru.hasGlyph('B'), true);
  // Second emit hits the persistent memo: the hit must still bump page 0's lastUsed.
  emitGlyphQuads({ lines: LINE([65]), atlas: lru, font: lruFont });
  // Adding C evicts the LRU page: B (page 1) goes, the memo-hit glyph stays.
  const c = lru.addGlyph({ key: 'C', width: 14, height: 14 });
  assert.ok(c);
  assert.equal(lru.hasGlyph('B'), false);
  assert.equal(lru.hasGlyph('LRU|400|normal|16|65'), true);
  assert.equal(lru.hasGlyph('C'), true);
});

test('hotpath memo: getGlyph still returns fresh independent GlyphInfo objects after memoized emits', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 1 });
  const font = addFontGlyphs(atlas, 'Fresh', 16, [{ cp: 65, w: 10, h: 12 }]);
  emitGlyphQuads({ lines: LINE([65, 65]), atlas, font });
  const a = atlas.getGlyph('Fresh|400|normal|16|65');
  const b = atlas.getGlyph(65);
  assert.notEqual(a, b);
  a.advancePx = 999;
  a.x = -1;
  assert.equal(b.advancePx, 11);
  assert.equal(b.x, 1);
  assert.equal(atlas.getGlyph('Fresh|400|normal|16|65').advancePx, 11);
});
