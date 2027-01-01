import test from 'node:test';
import assert from 'node:assert/strict';
import { createGlyphAtlas, emitGlyphQuads } from '../../src/air-font/glyph-atlas.mjs';

const INFO_HIDDEN = ['key', 'bearingX', 'anchorX', 'anchorY', 'penOffsetX', 'baselineY', 'advancePx', 'advanceSource', 'codePoint', 'char', 'preset'];
const INFO_ENUM = ['pageIndex', 'x', 'y', 'u0', 'v0', 'u1', 'v1', 'width', 'height'];
const QUAD_ENUM = ['x', 'y', 'w', 'h', 'u0', 'v0', 'u1', 'v1', 'color', 'clipRect'];

function makeAtlas() {
  return createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 2, maxPages: 4 });
}

test('PERFGLYPH glyph info keeps the exact enumerable contract while hidden fields stay readable', () => {
  const atlas = makeAtlas();
  const info = atlas.addGlyph({
    key: 'A', codePoint: 65, width: 10, height: 12,
    bearingX: 1, baselineY: 10, advancePx: 11, advanceSource: 'explicit',
  });
  assert.deepEqual(Object.keys(info).sort(), INFO_ENUM.slice().sort());
  assert.deepEqual(Object.keys(info), INFO_ENUM);
  assert.equal(JSON.stringify(info).includes('bearingX'), false);
  assert.equal(JSON.stringify(info).includes('"key"'), false);
  const forIn = [];
  for (const k in info) forIn.push(k);
  assert.deepEqual(forIn.sort(), INFO_ENUM.slice().sort());
  assert.deepEqual({ ...info }, {
    pageIndex: info.pageIndex, x: info.x, y: info.y, u0: info.u0, v0: info.v0,
    u1: info.u1, v1: info.v1, width: info.width, height: info.height,
  });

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

  // Hidden metadata is writable per the historical defineHidden contract.
  info.advancePx = 99;
  info.key = 'A2';
  assert.equal(info.advancePx, 99);
  assert.equal(info.key, 'A2');
  assert.deepEqual(Object.keys(info).sort(), INFO_ENUM.slice().sort());

  // getGlyph returns an equal-shape object, not a shared mutable instance.
  const fetched = atlas.getGlyph('A');
  assert.deepEqual(Object.keys(fetched).sort(), INFO_ENUM.slice().sort());
  assert.equal(fetched.key, 'A');
  fetched.key = 'mutated';
  assert.equal(atlas.getGlyph('A').key, 'A');
  assert.notEqual(fetched, info);
});

test('PERFGLYPH quads keep the exact enumerable contract and per-quad stroke isolation', () => {
  const atlas = makeAtlas();
  atlas.addGlyph({ key: 'A', codePoint: 65, width: 10, height: 12, bearingX: 1, baselineY: 10, advancePx: 11 });
  const lines = [{ baselineY: 20, glyphs: [{ codePoint: 65, key: 'A', x: 3 }] }];

  const plain = emitGlyphQuads({ lines, atlas, originX: 10, originY: 5, color: [1, 0, 0, 1] });
  assert.equal(plain.length, 1);
  assert.deepEqual(Object.keys(plain[0]), QUAD_ENUM);
  assert.equal(plain[0].pageIndex, 0);
  assert.equal(plain[0].key, 'A');
  assert.equal(plain[0].codePoint, 65);
  assert.equal(JSON.stringify(plain[0]).includes('pageIndex'), false);
  assert.equal('textStroke' in plain[0], false);
  assert.equal(plain[0].strokeVisible, undefined);

  const stroked = emitGlyphQuads({
    lines, atlas, originX: 10, originY: 5, color: [1, 0, 0, 1],
    textStroke: { width: 2, color: { r: 1, g: 0, b: 0, a: 1 } },
  });
  assert.equal(stroked.length, 1);
  assert.deepEqual(Object.keys(stroked[0]), QUAD_ENUM);
  assert.equal(Object.prototype.propertyIsEnumerable.call(stroked[0], 'textStroke'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(stroked[0], 'textStroke'), true);
  const strokeDesc = Object.getOwnPropertyDescriptor(stroked[0], 'textStroke');
  assert.equal(strokeDesc.enumerable, false);
  assert.equal(strokeDesc.writable, true);
  assert.equal(strokeDesc.configurable, true);
  assert.deepEqual(stroked[0].textStroke, { width: 2, color: [1, 0, 0, 1] });
  assert.equal(stroked[0].strokeVisible, true);
  assert.equal(JSON.stringify(stroked[0]).includes('textStroke'), false);

  // Per-quad stroke objects are independent clones (mutating one cannot leak).
  const two = emitGlyphQuads({
    lines: [{ baselineY: 20, glyphs: [{ codePoint: 65, key: 'A', x: 3 }, { codePoint: 65, key: 'A', x: 20 }] }],
    atlas,
    textStroke: { width: 2, color: [0.5, 0.5, 0.5, 1] },
  });
  assert.equal(two.length, 2);
  two[0].textStroke.color[0] = 0.25;
  assert.equal(two[1].textStroke.color[0], 0.5);
});

test('PERFGLYPH page hooks stay non-enumerable and functional after single defineProperties', () => {
  const atlas = makeAtlas();
  const added = atlas.addGlyph({ key: 'a', codePoint: 97, width: 10, height: 10, data: new Uint8Array(100).fill(7) });
  assert.ok(added);
  const page = atlas.getPages()[0];
  assert.deepEqual(
    Object.keys(page).sort(),
    ['data', 'format', 'glyphCount', 'height', 'pageIndex', 'placements', 'preset', 'shelf', 'source', 'width'].sort(),
  );
  assert.equal(page.getPixels(), page.data);
  assert.equal(typeof page.getDirtyRects, 'function');
  assert.equal(typeof page.consumeDirtyRects, 'function');
  const rects = page.getDirtyRects();
  assert.ok(rects.length >= 1);
  assert.equal(page.consumeDirtyRects().length, rects.length);
  assert.deepEqual(page.getDirtyRects(), []);

  // Page hooks remain writable/configurable like the original defineHidden.
  const descriptor = Object.getOwnPropertyDescriptor(page, 'getPixels');
  assert.equal(descriptor.enumerable, false);
  assert.equal(descriptor.writable, true);
  assert.equal(descriptor.configurable, true);
});

test('PERFGLYPH hidden property descriptors match the historical writable/configurable contract', () => {
  const atlas = makeAtlas();
  const info = atlas.addGlyph({ key: 'k', codePoint: 107, width: 8, height: 8 });
  const infoDesc = Object.getOwnPropertyDescriptor(info, 'key');
  assert.equal(infoDesc, undefined, 'hidden metadata lives on the prototype, never as an own enumerable field');
  assert.equal(Object.prototype.hasOwnProperty.call(info, 'key'), false);
  const protoDesc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(info), 'key');
  assert.equal(typeof protoDesc.get, 'function');
  assert.equal(typeof protoDesc.set, 'function');
  assert.equal(protoDesc.enumerable, false);
  assert.equal(protoDesc.configurable, true);

  const quad = emitGlyphQuads({
    lines: [{ baselineY: 10, glyphs: [{ codePoint: 107, key: 'k', x: 0 }] }],
    atlas,
  })[0];
  const quadProtoDesc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(quad), 'pageIndex');
  assert.equal(typeof quadProtoDesc.get, 'function');
  assert.equal(quadProtoDesc.enumerable, false);
  assert.equal(quadProtoDesc.configurable, true);
  quad.pageIndex = 7;
  assert.equal(quad.pageIndex, 7);
  assert.deepEqual(Object.keys(quad), QUAD_ENUM);
});

test('PERFGLYPH repeated add/get of many glyphs keeps stable shapes and no per-call churn', () => {
  const atlas = createGlyphAtlas({ maxWidth: 256, maxHeight: 256, padding: 2, maxPages: 8 });
  const infos = [];
  for (let i = 0; i < 40; i += 1) {
    const info = atlas.addGlyph({ key: `g${i}`, codePoint: 0x61 + i, width: 12, height: 12 });
    assert.ok(info);
    infos.push(info);
  }
  const keysA = Object.keys(infos[0]);
  for (const info of infos) assert.deepEqual(Object.keys(info), keysA);
  assert.deepEqual(keysA, INFO_ENUM);

  // Repeated lookups allocate fresh public objects with the same shape; mutations
  // to one returned object never leak into the next lookup.
  const first = atlas.getGlyph('g0');
  first.bearingX = 12345;
  first.x = -1;
  const second = atlas.getGlyph('g0');
  assert.notEqual(second.bearingX, 12345);
  assert.notEqual(second.x, -1);
  assert.deepEqual(Object.keys(second), keysA);
  for (const field of INFO_HIDDEN) {
    assert.equal(Object.prototype.propertyIsEnumerable.call(second, field), false, `${field} stays non-enumerable`);
  }
});
