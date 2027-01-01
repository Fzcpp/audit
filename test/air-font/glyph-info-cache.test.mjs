import test from 'node:test';
import assert from 'node:assert/strict';
import { createGlyphAtlas, emitGlyphQuads } from '../../src/air-font/glyph-atlas.mjs';

const INFO_ENUM = ['pageIndex', 'x', 'y', 'u0', 'v0', 'u1', 'v1', 'width', 'height'];
const META_FIELDS = ['key', 'bearingX', 'anchorX', 'anchorY', 'penOffsetX', 'baselineY', 'advancePx', 'advanceSource', 'codePoint', 'char', 'preset'];

function makeAtlas() {
  return createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 2, maxPages: 4 });
}

function addSample(atlas) {
  return atlas.addGlyph({
    key: 'A', codePoint: 65, width: 10, height: 12,
    bearingX: 1, baselineY: 10, advancePx: 11, advanceSource: 'explicit',
  });
}

test('GLYPHINFO keeps exactly the 9 location keys as the enumerable contract', () => {
  const atlas = makeAtlas();
  const info = addSample(atlas);
  assert.deepEqual(Object.keys(info), INFO_ENUM);
  assert.deepEqual(Object.getOwnPropertyNames(info), INFO_ENUM);
  const forIn = [];
  for (const k in info) forIn.push(k);
  assert.deepEqual(forIn, INFO_ENUM);
  assert.deepEqual({ ...info }, {
    pageIndex: info.pageIndex, x: info.x, y: info.y, u0: info.u0, v0: info.v0,
    u1: info.u1, v1: info.v1, width: info.width, height: info.height,
  });
  assert.equal(JSON.stringify(info).includes('bearingX'), false);
  assert.equal(JSON.stringify(info).includes('"key"'), false);
  for (const field of META_FIELDS) {
    assert.equal(Object.prototype.hasOwnProperty.call(info, field), false, `${field} stays off the own shape`);
  }
});

test('GLYPHINFO metadata rides on prototype accessors over one hidden non-enumerable slot', () => {
  const atlas = makeAtlas();
  const info = addSample(atlas);
  const proto = Object.getPrototypeOf(info);
  for (const field of META_FIELDS) {
    const desc = Object.getOwnPropertyDescriptor(proto, field);
    assert.equal(typeof desc.get, 'function', `${field} getter on prototype`);
    assert.equal(typeof desc.set, 'function', `${field} setter on prototype`);
    assert.equal(desc.enumerable, false);
    assert.equal(desc.configurable, true);
  }
  const symbols = Object.getOwnPropertySymbols(info);
  assert.equal(symbols.length, 1, 'one hidden metadata slot per instance');
  const slotDesc = Object.getOwnPropertyDescriptor(info, symbols[0]);
  assert.equal(slotDesc.enumerable, false);
  assert.equal(slotDesc.writable, true);
  assert.equal(slotDesc.configurable, true);
});

test('GLYPHINFO metadata reads and writes work and stay per-instance', () => {
  const atlas = makeAtlas();
  const info = addSample(atlas);
  assert.equal(info.key, 'A');
  assert.equal(info.codePoint, 65);
  assert.equal(info.char, 'A');
  assert.equal(info.bearingX, 1);
  assert.equal(info.anchorX, -1);
  assert.equal(info.anchorY, 10);
  assert.equal(info.penOffsetX, 1);
  assert.equal(info.baselineY, 10);
  assert.equal(info.advancePx, 11);
  assert.equal(info.advanceSource, 'explicit');
  assert.equal(info.preset, false);

  info.advancePx = 99;
  info.key = 'A2';
  info.preset = true;
  assert.equal(info.advancePx, 99);
  assert.equal(info.key, 'A2');
  assert.equal(info.preset, true);
  assert.deepEqual(Object.keys(info), INFO_ENUM);

  // A second fetch is a fresh object: mutating one never leaks into the other
  // or into the atlas record.
  const fetched = atlas.getGlyph('A');
  assert.notEqual(fetched, info);
  assert.equal(fetched.key, 'A');
  assert.equal(fetched.advancePx, 11);
  assert.equal(fetched.preset, false);
  fetched.key = 'mutated';
  fetched.bearingX = 12345;
  fetched.x = -1;
  const again = atlas.getGlyph('A');
  assert.equal(again.key, 'A');
  assert.equal(again.bearingX, 1);
  assert.notEqual(again.x, -1);
  assert.equal(atlas.getGlyph('A').key, 'A');
  assert.deepEqual(Object.keys(again), INFO_ENUM);
});

test('GLYPHINFO construction does not run per-instance Object.defineProperties', () => {
  const atlas = makeAtlas();
  addSample(atlas);
  atlas.getGlyph('A');

  const origDefineProperties = Object.defineProperties;
  const origDefineProperty = Object.defineProperty;
  let definePropertiesCalls = 0;
  let definePropertyCalls = 0;
  Object.defineProperties = function (target, descriptors) {
    definePropertiesCalls += 1;
    return origDefineProperties.call(Object, target, descriptors);
  };
  Object.defineProperty = function (target, key, descriptor) {
    definePropertyCalls += 1;
    return origDefineProperty.call(Object, target, key, descriptor);
  };
  try {
    for (let i = 0; i < 50; i += 1) {
      const g = atlas.getGlyph('A');
      assert.equal(g.key, 'A');
      assert.equal(Object.keys(g).length, 9);
    }
  } finally {
    Object.defineProperties = origDefineProperties;
    Object.defineProperty = origDefineProperty;
  }
  assert.equal(definePropertiesCalls, 0, 'getGlyph must not install descriptors via defineProperties');
  assert.ok(definePropertyCalls <= 50, `at most one defineProperty per GlyphInfo, got ${definePropertyCalls}`);
});

test('GLYPHINFO hidden metadata keeps working for quads after single-slot refactor', () => {
  const atlas = makeAtlas();
  addSample(atlas);
  const quads = emitGlyphQuads({
    lines: [{ baselineY: 20, glyphs: [{ codePoint: 65, key: 'A', x: 3 }] }],
    atlas,
    originX: 10,
    originY: 5,
    color: [1, 0, 0, 1],
  });
  assert.equal(quads.length, 1);
  assert.deepEqual(Object.keys(quads[0]), ['x', 'y', 'w', 'h', 'u0', 'v0', 'u1', 'v1', 'color', 'clipRect']);
  assert.equal(quads[0].key, 'A');
  assert.equal(quads[0].codePoint, 65);
  assert.equal(quads[0].pageIndex, 0);
  const symbols = Object.getOwnPropertySymbols(quads[0]);
  assert.equal(symbols.length, 1);
  assert.equal(Object.getOwnPropertyDescriptor(quads[0], symbols[0]).enumerable, false);
});
