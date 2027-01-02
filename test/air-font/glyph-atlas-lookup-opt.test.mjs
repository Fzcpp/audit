import { test } from 'node:test';
import assert from 'node:assert/strict';

import * as glyphAtlasModule from '../../src/air-font/glyph-atlas.mjs';

const { createGlyphAtlas } = glyphAtlasModule;

const EXPECTED_EXPORTS = [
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

const INFO_ENUM = ['pageIndex', 'x', 'y', 'u0', 'v0', 'u1', 'v1', 'width', 'height'];
const INFO_ACCESSORS = [
  'key',
  'bearingX',
  'anchorX',
  'anchorY',
  'penOffsetX',
  'baselineY',
  'advancePx',
  'advanceSource',
  'codePoint',
  'char',
  'preset',
];

test('M951: module export surface and count are unchanged', () => {
  assert.deepEqual(Object.keys(glyphAtlasModule).sort(), EXPECTED_EXPORTS.slice().sort());
  assert.equal(glyphAtlasModule.default, glyphAtlasModule.createGlyphAtlas);
});

test('M951: GlyphInfo hidden slot has exact descriptor flags, prototype accessors, and non-enumerable metadata', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 1 });
  const info = atlas.addGlyph({
    key: 'glyph-a',
    codePoint: 97,
    width: 8,
    height: 10,
    bearingX: 2,
    advancePx: 9,
    advanceSource: 'explicit',
  });

  assert.deepEqual(Object.keys(info), INFO_ENUM);
  const symbols = Object.getOwnPropertySymbols(info);
  assert.equal(symbols.length, 1);
  const slotDesc = Object.getOwnPropertyDescriptor(info, symbols[0]);
  assert.equal(slotDesc.writable, true);
  assert.equal(slotDesc.enumerable, false);
  assert.equal(slotDesc.configurable, true);
  assert.equal(typeof slotDesc.value, 'object');
  assert.equal(info[symbols[0]], slotDesc.value);
  assert.equal(slotDesc.value.key, 'glyph-a');

  const proto = Object.getPrototypeOf(info);
  for (const name of INFO_ACCESSORS) {
    const desc = Object.getOwnPropertyDescriptor(proto, name);
    assert.equal(typeof desc.get, 'function', `${name} getter`);
    assert.equal(typeof desc.set, 'function', `${name} setter`);
    assert.equal(desc.enumerable, false);
    assert.equal(desc.configurable, true);
  }

  assert.equal(info.key, 'glyph-a');
  assert.equal(info.bearingX, 2);
  assert.equal(info.advancePx, 9);
  info.key = 'mutated-key';
  info.advancePx = 123;
  assert.equal(info[symbols[0]].key, 'mutated-key');
  assert.equal(info[symbols[0]].advancePx, 123);
  assert.equal(info.key, 'mutated-key');
  assert.equal(info.advancePx, 123);

  assert.deepEqual(Object.keys(info), INFO_ENUM);
  assert.deepEqual(Object.values(info), INFO_ENUM.map((k) => info[k]));
  const forInKeys = [];
  for (const k in info) forInKeys.push(k);
  assert.deepEqual(forInKeys.sort(), INFO_ENUM.slice().sort());
  const spread = { ...info };
  assert.deepEqual(Object.keys(spread), INFO_ENUM);
  assert.equal(Object.getOwnPropertySymbols(spread).length, 0);
  const json = JSON.parse(JSON.stringify(info));
  assert.deepEqual(Object.keys(json), INFO_ENUM);
  assert.equal(JSON.stringify(info).includes('glyph-a'), false);

  slotDesc.value.bearingX = 77;
  assert.equal(info.bearingX, 77);
  info[symbols[0]] = { key: 'replaced-slot' };
  assert.equal(info.key, 'replaced-slot');
  assert.equal(delete info[symbols[0]], true);
  assert.equal(Object.getOwnPropertySymbols(info).length, 0);

  const fetched1 = atlas.getGlyph('glyph-a');
  const fetched2 = atlas.getGlyph('glyph-a');
  assert.notEqual(fetched1, fetched2);
  assert.notEqual(Object.getOwnPropertySymbols(fetched1)[0] && fetched1[Object.getOwnPropertySymbols(fetched1)[0]], fetched2[Object.getOwnPropertySymbols(fetched2)[0]]);
  fetched1.key = 'local-only';
  assert.equal(fetched2.key, 'glyph-a');
  assert.equal(atlas.getGlyph('glyph-a').key, 'glyph-a');
});

test('M951: fallbackKeyMemo evicts oldest single entry FIFO instead of clearing at 4096 limit', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 1 });
  const origClear = Map.prototype.clear;
  const origDelete = Map.prototype.delete;
  const deletedKeys = [];
  const deleteSizes = [];
  let clearCalls = 0;

  Map.prototype.clear = function wrappedClear(...args) {
    clearCalls += 1;
    return origClear.apply(this, args);
  };
  Map.prototype.delete = function wrappedDelete(key, ...rest) {
    deleteSizes.push(this.size);
    deletedKeys.push(key);
    return origDelete.call(this, key, ...rest);
  };

  try {
    for (let i = 0; i < 4096; i += 1) {
      assert.equal(atlas.getGlyph(0x10000 + i), null);
    }
    assert.equal(deletedKeys.length, 0);

    for (let i = 0; i < 5000; i += 1) {
      assert.equal(atlas.getGlyph(0x20000 + i), null);
    }
  } finally {
    Map.prototype.clear = origClear;
    Map.prototype.delete = origDelete;
  }

  assert.equal(clearCalls, 0);
  assert.equal(deletedKeys.length, 5000);
  const expectedEvicted = [];
  for (let i = 0; i < 4096; i += 1) expectedEvicted.push(0x10000 + i);
  for (let i = 0; i < 904; i += 1) expectedEvicted.push(0x20000 + i);
  assert.deepEqual(deletedKeys, expectedEvicted);
  assert.deepEqual(deleteSizes, new Array(5000).fill(4096));
});

test('M951: fallback memo hits and misses preserve resolution order, freshness, and invalidation', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 1 });
  atlas.addGlyph({ key: 'first', codePoint: 97, width: 4, height: 4, advancePx: 5 });
  atlas.addGlyph({ key: 'second', codePoint: 97, width: 6, height: 6, advancePx: 7 });

  assert.equal(atlas.getGlyph(97).key, 'first');
  assert.equal(atlas.getGlyph('a').key, 'first');
  assert.equal(atlas.getGlyph('first').key, 'first');
  assert.equal(atlas.getGlyph('second').key, 'second');
  assert.equal(atlas.getGlyph('z'), null);
  assert.equal(atlas.getGlyph('zz'), null);
  assert.equal(atlas.getGlyph(''), null);
  assert.equal(atlas.getGlyph(0), null);
  assert.equal(atlas.getGlyph(Symbol('s')), null);
  assert.equal(atlas.getGlyph({}), null);

  atlas.clear();
  atlas.addGlyph({ key: 'second', codePoint: 97, width: 9, height: 10, advancePx: 11 });
  atlas.addGlyph({ key: 'first', codePoint: 97, width: 4, height: 4, advancePx: 5 });
  assert.equal(atlas.getGlyph(97).key, 'second');
  assert.equal(atlas.getGlyph(97).width, 9);
  assert.equal(atlas.getGlyph('a').advancePx, 11);

  const font = { family: 'F', sizePx: 16 };
  const rasterize = (cp) => ({ width: 12, height: 12, key: `raster|${cp}`, advancePx: 8 });
  assert.equal(atlas.getGlyph('F|400|normal|16|98'), null);
  const viaPlatform = atlas.addGlyphFromPlatform(rasterize, 98, font);
  assert.equal(viaPlatform.key, 'raster|98');
  const provisional = 'F|400|normal|16|98';
  assert.equal(atlas.getGlyph(provisional).key, 'raster|98');
  assert.equal(atlas.getGlyph(provisional).key, 'raster|98');
  assert.equal(atlas.getGlyph(98).key, 'raster|98');
  assert.equal(atlas.getGlyph('b').key, 'raster|98');
  assert.equal(atlas.getSource(provisional) !== undefined, true);

  const numericKeyAtlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 1 });
  numericKeyAtlas.addGlyph({ key: 65, codePoint: 66, width: 5, height: 5, advancePx: 6 });
  assert.equal(numericKeyAtlas.getGlyph(65).codePoint, 66);
  assert.equal(numericKeyAtlas.getGlyph(65).key, 65);
  numericKeyAtlas.addGlyph({ key: 0, width: 3, height: 3 });
  assert.equal(numericKeyAtlas.getGlyph(0).key, 0);
});

test('M951: lastUsed-based LRU eviction is unchanged for direct, alias, and codePoint memo hits', () => {
  const atlas = createGlyphAtlas({ maxWidth: 16, maxHeight: 16, padding: 1, maxPages: 2, overflowPolicy: 'evict-lru' });
  atlas.addGlyph({ key: 'keep', codePoint: 97, width: 14, height: 14 });
  atlas.addGlyph({ key: 'drop', codePoint: 98, width: 14, height: 14 });
  assert.equal(atlas.getGlyph(97).key, 'keep');
  assert.equal(atlas.getGlyph(97).key, 'keep');
  assert.equal(atlas.hasGlyph('a'), true);

  assert.equal(atlas.addGlyph({ key: 'incoming', codePoint: 99, width: 14, height: 14 }).key, 'incoming');
  assert.equal(atlas.getGlyph('keep').key, 'keep');
  assert.equal(atlas.getGlyph(97).key, 'keep');
  assert.equal(atlas.getGlyph('drop'), null);
  assert.equal(atlas.getGlyph(98), null);
  assert.equal(atlas.getGlyph('incoming').key, 'incoming');

  assert.equal(atlas.getGlyph(99).key, 'incoming');
  assert.equal(atlas.getGlyph(99).key, 'incoming');
  assert.equal(atlas.addGlyph({ key: 'next', codePoint: 100, width: 14, height: 14 }).key, 'next');
  assert.equal(atlas.getGlyph('keep'), null);
  assert.equal(atlas.getGlyph('incoming').key, 'incoming');
  assert.equal(atlas.getGlyph('next').key, 'next');
});
