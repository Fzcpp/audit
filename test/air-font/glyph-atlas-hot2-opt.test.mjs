import test from 'node:test';
import assert from 'node:assert/strict';

import * as glyphAtlasModule from '../../src/air-font/glyph-atlas.mjs';

const { createGlyphAtlas, emitGlyphQuads } = glyphAtlasModule;
const INFO_ENUM = ['pageIndex', 'x', 'y', 'u0', 'v0', 'u1', 'v1', 'width', 'height'];
const QUAD_ENUM = ['x', 'y', 'w', 'h', 'u0', 'v0', 'u1', 'v1', 'color', 'clipRect'];
const BASE_EXPORTS = [
  'ATLAS_ADD_ERROR',
  'ATLAS_DEFAULTS',
  'ATLAS_FORMAT_BYTES_PER_PIXEL',
  'GLYPH_ATLAS_PLAN_BACKEND',
  'createGlyphAtlas',
  'default',
  'detectAtlasPlanKernel',
  'emitGlyphQuads',
  'getAtlasPlanKernelProvider',
  'hasAtlasPlanKernelOption',
  'normalizeTextStrokeInput',
  'planGlyphAtlas',
  'setAtlasPlanKernelProvider',
];

function recordOnPresetPage(atlas, entry) {
  return atlas.loadPresetPage({
    width: 16,
    height: 16,
    data: new Uint8Array(16 * 16),
    glyphs: [{ x: 1, y: 1, width: 4, height: 4, advancePx: 5, ...entry }],
  });
}

test('M973: module export surface unchanged and GlyphInfo/Quad symbols stay non-enumerable and independent', () => {
  assert.deepEqual(Object.keys(glyphAtlasModule).sort(), BASE_EXPORTS.slice().sort());
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 1 });
  const info = atlas.addGlyph({
    key: 'k', codePoint: 107, width: 8, height: 9, bearingX: 1, baselineY: 9, advancePx: 10,
  });
  assert.deepEqual(Object.keys(info), INFO_ENUM);
  const syms = Object.getOwnPropertySymbols(info);
  assert.equal(syms.length, 1);
  const desc = Object.getOwnPropertyDescriptor(info, syms[0]);
  assert.equal(desc.enumerable, false);
  assert.equal(desc.writable, true);
  assert.equal(desc.configurable, true);
  assert.equal(Object.getOwnPropertySymbols({ ...info }).length, 0);
  assert.equal(Object.getOwnPropertySymbols(Object.assign({}, info)).length, 0);
  assert.equal(JSON.stringify(info).includes('"key"'), false);

  info.key = 'local-mut';
  info.bearingX = 777;
  const again = atlas.getGlyph('k');
  assert.notEqual(again.key, 'local-mut');
  assert.equal(again.key, 'k');
  assert.equal(again.bearingX, 1);
  assert.notEqual(info[Object.getOwnPropertySymbols(info)[0]], again[Object.getOwnPropertySymbols(again)[0]]);

  const quads = emitGlyphQuads({
    lines: [{ baselineY: 20, glyphs: [{ codePoint: 107, key: 'k', x: 0 }, { codePoint: 107, key: 'k', x: 10 }] }],
    atlas,
  });
  assert.equal(quads.length, 2);
  assert.deepEqual(Object.keys(quads[0]), QUAD_ENUM);
  const qsyms = Object.getOwnPropertySymbols(quads[0]);
  assert.equal(qsyms.length, 1);
  assert.equal(Object.getOwnPropertyDescriptor(quads[0], qsyms[0]).enumerable, false);
  quads[0].key = 'mutated-quad';
  quads[0].pageIndex = 99;
  assert.equal(quads[1].key, 'k');
  assert.equal(quads[1].pageIndex, 0);
});

test('M973: codePoint fallback tracks minimum original keyOrder across cp changes and clear()', () => {
  const atlas = createGlyphAtlas({ maxWidth: 32, maxHeight: 32, padding: 1, maxPages: 32 });
  assert.ok(recordOnPresetPage(atlas, { key: 'kA', codePoint: 97 }));
  assert.ok(recordOnPresetPage(atlas, { key: 'kB', codePoint: 98 }));
  assert.ok(recordOnPresetPage(atlas, { key: 'kC', codePoint: 97 }));

  // keyOrder: kA=1, kB=2, kC=3. Initial cp=97 candidates: kA (order 1), kC (order 3) -> kA.
  assert.equal(atlas.getGlyph(97).key, 'kA');
  assert.equal(atlas.getGlyph('a').key, 'kA');

  // Re-record kB with codePoint 97 (same key keeps keyOrder 2): kA (order 1) still wins.
  assert.ok(recordOnPresetPage(atlas, { key: 'kB', codePoint: 97 }));
  assert.equal(atlas.getGlyph(97).key, 'kA');
  assert.equal(atlas.getGlyph('kB').codePoint, 97);

  // Move kA to 99: cp=97 loses its first key and must recompute to kB (order 2), which entered
  // the cp=97 set AFTER kC but has smaller original keyOrder (2 < 3).
  assert.ok(recordOnPresetPage(atlas, { key: 'kA', codePoint: 99 }));
  assert.equal(atlas.getGlyph(97).key, 'kB');
  assert.equal(atlas.getGlyph('a').key, 'kB');
  assert.equal(atlas.getGlyph(99).key, 'kA');

  // Adding brand-new kD (order 4) must not displace kB (order 2).
  assert.ok(recordOnPresetPage(atlas, { key: 'kD', codePoint: 97 }));
  assert.equal(atlas.getGlyph(97).key, 'kB');

  // Move kB away: cp=97 recomputes to kC (order 3) ahead of kD (order 4).
  assert.ok(recordOnPresetPage(atlas, { key: 'kB', codePoint: 98 }));
  assert.equal(atlas.getGlyph(97).key, 'kC');
  assert.equal(atlas.getGlyph('a').key, 'kC');

  // Move kC away: kD wins; move kD away: negative memo caches miss, re-adding repopulates.
  assert.ok(recordOnPresetPage(atlas, { key: 'kC', codePoint: 100 }));
  assert.equal(atlas.getGlyph(97).key, 'kD');
  assert.ok(recordOnPresetPage(atlas, { key: 'kD', codePoint: 101 }));
  assert.equal(atlas.getGlyph(97), null);
  assert.equal(atlas.getGlyph('a'), null);
  assert.ok(recordOnPresetPage(atlas, { key: 'kNew', codePoint: 97 }));
  assert.equal(atlas.getGlyph(97).key, 'kNew');
  assert.equal(atlas.getGlyph('a').key, 'kNew');

  // clear() resets both indexes, negative memos and keyOrder sequence.
  atlas.clear();
  assert.equal(atlas.getGlyph(97), null);
  assert.equal(atlas.getGlyph('a'), null);
  assert.ok(recordOnPresetPage(atlas, { key: 'kD', codePoint: 97 }));
  assert.ok(recordOnPresetPage(atlas, { key: 'kC', codePoint: 97 }));
  assert.equal(atlas.getGlyph(97).key, 'kD');
  assert.equal(atlas.getGlyph('a').key, 'kD');
});

test('M973: evict-lru page eviction drops cpFirstKey entries and invalidates memos, survivors recompute', () => {
  // Two pages: page0 holds kFirst (cp=97, inserted first). Page1 holds kSecond (cp=97, inserted second).
  const atlas = createGlyphAtlas({ maxWidth: 16, maxHeight: 16, padding: 1, maxPages: 2, overflowPolicy: 'evict-lru' });
  assert.ok(atlas.addGlyph({ key: 'kFirst', codePoint: 97, width: 14, height: 14 }));
  assert.equal(atlas.getGlyph(97).key, 'kFirst');
  assert.ok(atlas.addGlyph({ key: 'kSecond', codePoint: 97, width: 14, height: 14 }));
  assert.equal(atlas.getGlyph(97).key, 'kFirst');
  assert.equal(atlas.getGlyph('a').key, 'kFirst');

  // Touch kSecond so page1 has the freshest lastUsed and page0 is the LRU victim.
  assert.equal(atlas.getGlyph('kSecond').key, 'kSecond');
  assert.ok(atlas.addGlyph({ key: 'kThird', codePoint: 66, width: 14, height: 14 }));
  assert.equal(atlas.getGlyph('kFirst'), null, 'evicted page0 key must be gone');
  assert.equal(atlas.getGlyph(97).key, 'kSecond', 'cp=97 falls back to surviving kSecond after kFirst eviction');
  assert.equal(atlas.getGlyph('a').key, 'kSecond');

  // Evict page1 as well; no cp=97 glyph remains -> negative memo must cache miss, then repopulate.
  for (let i = 0; i < 3; i += 1) atlas.getGlyph('kThird');
  assert.ok(atlas.addGlyph({ key: 'kFourth', codePoint: 67, width: 14, height: 14 }));
  assert.equal(atlas.getGlyph(97), null);
  assert.equal(atlas.getGlyph('a'), null);
  assert.ok(atlas.addGlyph({ key: 'kReborn', codePoint: 97, width: 14, height: 14 }));
  assert.equal(atlas.getGlyph(97).key, 'kReborn');
  assert.equal(atlas.getGlyph('a').key, 'kReborn');
});

test('M973: numeric key, alias, direct identity and non-string/number keys keep exact resolution precedence', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 1 });
  atlas.addGlyph({ key: 65, codePoint: 66, width: 5, height: 5, advancePx: 6 });
  atlas.addGlyph({ key: 'has-cp-65', codePoint: 65, width: 6, height: 6, advancePx: 7 });
  assert.equal(atlas.getGlyph(65).key, 65);
  assert.equal(atlas.getGlyph(65).codePoint, 66);
  assert.equal(atlas.getGlyph('A').key, 'has-cp-65');

  const font = { family: 'F', sizePx: 16 };
  const rasterize = (cp) => ({ width: 12, height: 12, key: `raster|${cp}`, advancePx: 8 });
  const viaPlatform = atlas.addGlyphFromPlatform(rasterize, 98, font);
  assert.equal(viaPlatform.key, 'raster|98');
  const provisional = 'F|400|normal|16|98';
  assert.equal(atlas.getGlyph(provisional).key, 'raster|98');
  assert.equal(atlas.getGlyph(provisional).key, 'raster|98');
  assert.equal(atlas.getGlyph(98).key, 'raster|98');
  assert.equal(atlas.getGlyph('b').key, 'raster|98');

  const objKey = { id: 1 };
  atlas.addGlyph({ key: objKey, codePoint: 201, width: 4, height: 4 });
  assert.equal(atlas.getGlyph(objKey).key, objKey);
  assert.equal(atlas.getGlyph({ id: 1 }), null);
  assert.equal(atlas.getGlyph(Symbol('s')), null);
  assert.equal(atlas.getGlyph('mm'), null);
  assert.equal(atlas.getGlyph(''), null);
});

test('M973: fallbackKeyMemo FIFO eviction keeps single-entry deletion at 4096 capacity', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 1 });
  atlas.addGlyph({ key: 'first', codePoint: 97, width: 4, height: 4, advancePx: 5 });
  const origClear = Map.prototype.clear;
  const origDelete = Map.prototype.delete;
  const deletedKeys = [];
  let clearCalls = 0;
  Map.prototype.clear = function wrappedClear(...args) {
    clearCalls += 1;
    return origClear.apply(this, args);
  };
  Map.prototype.delete = function wrappedDelete(key, ...rest) {
    if (typeof key === 'number') deletedKeys.push(key);
    return origDelete.call(this, key, ...rest);
  };
  try {
    for (let i = 0; i < 4096; i += 1) assert.equal(atlas.getGlyph(0x10000 + i), null);
    assert.equal(deletedKeys.length, 0);
    for (let i = 0; i < 10; i += 1) assert.equal(atlas.getGlyph(0x20000 + i), null);
  } finally {
    Map.prototype.clear = origClear;
    Map.prototype.delete = origDelete;
  }
  assert.equal(clearCalls, 0);
  assert.deepEqual(deletedKeys, Array.from({ length: 10 }, (_, i) => 0x10000 + i));
  assert.equal(atlas.getGlyph(97).key, 'first');
  assert.equal(atlas.getGlyph('a').key, 'first');
});
