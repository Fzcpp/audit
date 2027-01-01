import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createGlyphAtlas, emitGlyphQuads } from '../../src/air-font/glyph-atlas.mjs';

const ASCII_A = 0x41;
const CJK_ZHONG = 0x4e2d;
const CJK_WEN = 0x6587;

function makeAtlas() {
  return createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 1 });
}

function snapshot(glyph) {
  return {
    key: glyph.key,
    pageIndex: glyph.pageIndex,
    x: glyph.x, y: glyph.y,
    u0: glyph.u0, v0: glyph.v0, u1: glyph.u1, v1: glyph.v1,
    width: glyph.width, height: glyph.height,
    bearingX: glyph.bearingX, penOffsetX: glyph.penOffsetX,
    baselineY: glyph.baselineY, advancePx: glyph.advancePx,
    codePoint: glyph.codePoint,
  };
}

test('M807: repeated ASCII + CJK lookups stay stable across frames and memo hits', () => {
  const atlas = makeAtlas();
  atlas.addGlyph({ key: 'latin-A', codePoint: ASCII_A, width: 6, height: 6, advancePx: 7 });
  atlas.addGlyph({ key: 'cjk-zhong', codePoint: CJK_ZHONG, width: 12, height: 12, advancePx: 12 });
  atlas.addGlyph({ key: 'cp:6587', codePoint: CJK_WEN, width: 11, height: 11, advancePx: 11 });

  const firstA = snapshot(atlas.getGlyph(ASCII_A));
  const firstZhong = snapshot(atlas.getGlyph(CJK_ZHONG));
  // CJK char-string key resolves through cpIndex to the same record.
  assert.equal(atlas.getGlyph('\u4e2d').key, 'cjk-zhong');
  assert.equal(firstA.key, 'latin-A');
  assert.equal(firstZhong.key, 'cjk-zhong');

  for (let frame = 0; frame < 5; frame += 1) {
    assert.deepEqual(snapshot(atlas.getGlyph(ASCII_A)), firstA);
    assert.deepEqual(snapshot(atlas.getGlyph(CJK_ZHONG)), firstZhong);
    assert.equal(atlas.hasGlyph(ASCII_A), true);
    assert.equal(atlas.hasGlyph('\u6587'), true);
  }

  // Adding a new codepoint must not disturb earlier lookups or memo entries.
  atlas.addGlyph({ key: 'latin-B', codePoint: 0x42, width: 5, height: 5, advancePx: 6 });
  assert.equal(atlas.getGlyph(0x42).key, 'latin-B');
  assert.deepEqual(snapshot(atlas.getGlyph(ASCII_A)), firstA);
  assert.deepEqual(snapshot(atlas.getGlyph(CJK_ZHONG)), firstZhong);
});

test('M807: negative memo miss clears once the codepoint is added later', () => {
  const atlas = makeAtlas();
  assert.equal(atlas.getGlyph(CJK_WEN), null);
  assert.equal(atlas.getGlyph(CJK_WEN), null);
  assert.equal(atlas.hasGlyph(CJK_WEN), false);

  atlas.addGlyph({ key: 'cjk-wen', codePoint: CJK_WEN, width: 10, height: 10, advancePx: 10 });
  const hit = atlas.getGlyph(CJK_WEN);
  assert.equal(hit.key, 'cjk-wen');
  assert.equal(hit.advancePx, 10);
  assert.equal(atlas.getGlyph('\u6587').key, 'cjk-wen');
});

test('M807: emitGlyphQuads yields identical quads across frames for ASCII + CJK', () => {
  const atlas = makeAtlas();
  atlas.addGlyph({ key: 'latin-A', codePoint: ASCII_A, width: 6, height: 6, advancePx: 7, penOffsetX: 1, baselineY: 5 });
  atlas.addGlyph({ key: 'cjk-zhong', codePoint: CJK_ZHONG, width: 12, height: 12, advancePx: 12, penOffsetX: 0, baselineY: 10 });
  const lines = [{
    baselineY: 20,
    glyphs: [
      { codePoint: ASCII_A, x: 0 },
      { codePoint: CJK_ZHONG, x: 7 },
    ],
  }];
  const base = emitGlyphQuads({ atlas, lines, originX: 0, originY: 0, color: [1, 1, 1, 1] });
  assert.equal(base.length, 2);
  assert.equal(base[0].key, 'latin-A');
  assert.equal(base[1].key, 'cjk-zhong');
  for (let frame = 0; frame < 4; frame += 1) {
    assert.deepEqual(emitGlyphQuads({ atlas, lines, originX: 0, originY: 0, color: [1, 1, 1, 1] }), base);
  }
  // New codepoint does not corrupt earlier emitted quads or their lookup records.
  atlas.addGlyph({ key: 'latin-B', codePoint: 0x42, width: 5, height: 5, advancePx: 6 });
  assert.deepEqual(emitGlyphQuads({ atlas, lines, originX: 0, originY: 0, color: [1, 1, 1, 1] }), base);
  assert.equal(atlas.getGlyph(0x42).key, 'latin-B');
});

test('M807: font-key plan cache reuses plans and rebuilds on descriptor mutation', () => {
  const atlas = makeAtlas();
  const font = { family: 'F', sizePx: 16 };
  const rasterize = (cp) => ({ width: 4, height: 4, key: `raster|${cp}`, advancePx: 5 });
  const info = atlas.addGlyphFromPlatform(rasterize, 98, font);
  assert.equal(info.key, 'raster|98');
  const lines = [{ baselineY: 16, glyphs: [{ codePoint: 98, x: 0 }] }];
  const first = emitGlyphQuads({ atlas, lines, font, color: [1, 1, 1, 1] });
  assert.equal(first.length, 1);
  assert.equal(first[0].key, 'raster|98');
  assert.deepEqual(emitGlyphQuads({ atlas, lines, font, color: [1, 1, 1, 1] }), first);

  // Mutating sizePx invalidates the cached plan; the old key must not hit.
  font.sizePx = 20;
  assert.equal(emitGlyphQuads({ atlas, lines, font, color: [1, 1, 1, 1] }).length, 0);
  font.sizePx = 16;
  assert.deepEqual(emitGlyphQuads({ atlas, lines, font, color: [1, 1, 1, 1] }), first);
});
