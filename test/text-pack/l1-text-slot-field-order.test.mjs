import test from 'node:test';
import assert from 'node:assert/strict';
import { createTextSlotPacker } from '../../src/text-pack/l1-text-slot.mjs';
import { TEX_STRIDE, TEX_FLOATS, T_OFFSETS, T_INDEX } from '../../src/text-pack/glyph-atlas-index.mjs';

// Display-order field map read through T_INDEX (float index) and raw f32 array.
// Every vec4 offset is checked against the documented byte layout:
// RECT@0, UV_RECT@16, CLAMP@32, TINT@48, MAT_LINEAR@64, MAT_T_OP@80,
// PARAM@96, AUX_UV@112 (float index = byteOffset / 4).

const EPS = 1e-5;

function assertF32(actual, expected, label) {
  assert.ok(Number.isFinite(actual), `${label}: expected finite ${expected}, got ${actual}`);
  assert.ok(
    Math.abs(actual - Math.fround(expected)) <= EPS,
    `${label}: expected f32(${expected})=${Math.fround(expected)}, got ${actual}`,
  );
}

function makeGlyph(overrides = {}) {
  return {
    u0: 0.11, v0: 0.22, spanU: 0.33, spanV: 0.44,
    widthPx: 17.25, heightPx: 19.5,
    bearingX: 2.5, bearingY: -13.75,
    advance: 12.5,
    atlasPage: 7, texLayer: 7,
    texWidth: 512, texHeight: 256,
    texMode: 3, texSubFlags: 5,
    filterParamRow: 42.5,
    auxU: 0.61, auxV: 0.62,
    auxUv0: 0.71, auxUv1: 0.72, auxUv2: 0.73, auxUv3: 0.74,
    cx0: 11.1, cy0: 22.2, cx1: 33.3, cy1: 44.4,
    ...overrides,
  };
}

function makeProvider(glyphOrMap, extra = {}) {
  const byCp = typeof glyphOrMap === 'object' && glyphOrMap !== null && !('u0' in glyphOrMap)
    ? glyphOrMap
    : null;
  return {
    defaultFontKeyId: 1,
    getCharAdvance: (fk, cp) => (byCp && byCp[cp] ? byCp[cp].advance : 12.5),
    getGlyph: (fk, cp) => (byCp ? (byCp[cp] || null) : glyphOrMap),
    getKerning: () => 0,
    ...extra,
  };
}

function makePacker({ glyph, slotByteOffsetInPool = 128, ...opts } = {}) {
  const pool = new Float32Array(64 * TEX_FLOATS).fill(-999);
  const packer = createTextSlotPacker({
    slotByteOffsetInPool,
    fixedWidthPx: 400,
    fixedHeightPx: 80,
    maxGlyphs: 4,
    target: pool,
    glyphProvider: makeProvider(glyph || makeGlyph()),
    fontKeyId: 1,
    fontSizePx: 20,
    lineHeightPx: 24,
    x: 10.5,
    y: 30.25,
    color: [0.12, 0.34, 0.56, 0.78],
    opacity: 0.66,
    ...opts,
  });
  return { packer, pool, baseFloat: slotByteOffsetInPool / 4 };
}

test('full 32-float TexInstance round-trips every field at its documented offset with distinct sentinels', () => {
  const { packer, pool, baseFloat } = makePacker();
  const res = packer.update('5');
  assert.equal(res.count, 1);
  assert.equal(res.overflow, false);
  assert.equal(res.kernelSteps, 0);
  assert.equal(res.measureTextCalls, 0);

  // Neighbours of the written instance stay untouched.
  assert.equal(pool[baseFloat - 1], -999, 'float before slot untouched');
  assert.equal(pool[baseFloat + TEX_FLOATS], -999, 'float after first instance untouched');

  const at = (idx) => pool[baseFloat + idx];

  // T_RECT @ byte 0 = float 0..3: [x0, y0, x1, y1]
  // x0 = x(10.5) + bearingX(2.5) = 13; y0 = baseline(30.25) + bearingY(-13.75) = 16.5
  assertF32(at(T_INDEX.X0), 13, 'RECT.x0');
  assertF32(at(T_INDEX.Y0), 16.5, 'RECT.y0');
  assertF32(at(T_INDEX.X1), 30.25, 'RECT.x1 = x0 + widthPx');
  assertF32(at(T_INDEX.Y1), 36, 'RECT.y1 = y0 + heightPx');

  // T_UV_RECT @ byte 16 = float 4..7: [u, v, spanU, spanV]
  assertF32(at(T_INDEX.U), 0.11, 'UV_RECT.u');
  assertF32(at(T_INDEX.V), 0.22, 'UV_RECT.v');
  assertF32(at(T_INDEX.SPAN_U), 0.33, 'UV_RECT.spanU');
  assertF32(at(T_INDEX.SPAN_V), 0.44, 'UV_RECT.spanV');

  // T_CLAMP @ byte 32 = float 8..11: explicit [cx0, cy0, cx1, cy1] (all four provided)
  assertF32(at(T_INDEX.CX0), 11.1, 'CLAMP.cx0');
  assertF32(at(T_INDEX.CY0), 22.2, 'CLAMP.cy0');
  assertF32(at(T_INDEX.CX1), 33.3, 'CLAMP.cx1');
  assertF32(at(T_INDEX.CY1), 44.4, 'CLAMP.cy1');

  // T_TINT @ byte 48 = float 12..15: [r, g, b, a]
  assertF32(at(T_INDEX.R), 0.12, 'TINT.r');
  assertF32(at(T_INDEX.G), 0.34, 'TINT.g');
  assertF32(at(T_INDEX.B), 0.56, 'TINT.b');
  assertF32(at(T_INDEX.A), 0.78, 'TINT.a');

  // T_MAT_LINEAR @ byte 64 = float 16..19: identity (no input carries a matrix)
  assert.equal(at(T_INDEX.M0), 1, 'MAT_LINEAR.m0 identity');
  assert.equal(at(T_INDEX.M1), 0, 'MAT_LINEAR.m1 identity');
  assert.equal(at(T_INDEX.M2), 0, 'MAT_LINEAR.m2 identity');
  assert.equal(at(T_INDEX.M3), 1, 'MAT_LINEAR.m3 identity');

  // T_MAT_T_OP @ byte 80 = float 20..23: [cx, cy, opacity, texModeParam]
  assert.equal(at(T_INDEX.CX), 0, 'MAT_T_OP.cx');
  assert.equal(at(T_INDEX.CY), 0, 'MAT_T_OP.cy');
  assertF32(at(T_INDEX.OPACITY), 0.66, 'MAT_T_OP.opacity');
  assert.equal(at(T_INDEX.TEX_MODE_PARAM), 3 + 5 * 256, 'MAT_T_OP.texModeParam = texMode + texSubFlags*256');

  // T_PARAM @ byte 96 = float 24..27: [texLayer, filterParamRow, auxU, auxV]
  assert.equal(at(T_INDEX.TEX_LAYER), 7, 'PARAM.texLayer');
  assertF32(at(T_INDEX.FILTER_PARAM_ROW), 42.5, 'PARAM.filterParamRow');
  assertF32(at(T_INDEX.AUX_U), 0.61, 'PARAM.auxU');
  assertF32(at(T_INDEX.AUX_V), 0.62, 'PARAM.auxV');

  // T_AUX_UV @ byte 112 = float 28..31
  assertF32(at(T_INDEX.AUX_UV0), 0.71, 'AUX_UV[0]');
  assertF32(at(T_INDEX.AUX_UV1), 0.72, 'AUX_UV[1]');
  assertF32(at(T_INDEX.AUX_UV2), 0.73, 'AUX_UV[2]');
  assertF32(at(T_INDEX.AUX_UV3), 0.74, 'AUX_UV[3]');

  // Byte-offset view agrees with the float-index view for every vec4 group.
  assert.equal(T_OFFSETS.RECT, T_INDEX.X0 * 4);
  assert.equal(T_OFFSETS.UV_RECT, T_INDEX.U * 4);
  assert.equal(T_OFFSETS.CLAMP, T_INDEX.CX0 * 4);
  assert.equal(T_OFFSETS.TINT, T_INDEX.R * 4);
  assert.equal(T_OFFSETS.MAT_LINEAR, T_INDEX.M0 * 4);
  assert.equal(T_OFFSETS.MAT_T_OP, T_INDEX.CX * 4);
  assert.equal(T_OFFSETS.PARAM, T_INDEX.TEX_LAYER * 4);
  assert.equal(T_OFFSETS.AUX_UV, T_INDEX.AUX_UV0 * 4);
  assert.equal(TEX_STRIDE, TEX_FLOATS * 4);
});

test('dropping any single clamp component falls back to the texel-center formula (no partial explicit clamp)', () => {
  for (const dropped of ['cx0', 'cy0', 'cx1', 'cy1']) {
    const glyph = makeGlyph();
    delete glyph[dropped];
    const { packer, pool, baseFloat } = makePacker({ glyph });
    packer.update('5');
    const b = baseFloat;
    // tex 512x256, u0 .11 v0 .22 span .33/.44:
    // cx0line = 0.11*512=56.32, cx1line = 0.44*512=225.28
    // cy0line = 0.22*256=56.32, cy1line = 0.66*256=168.96
    assertF32(pool[b + T_INDEX.CX0], Math.min(56.32 + 0.5, 225.28 - 0.5), `drop ${dropped}: cx0 computed`);
    assertF32(pool[b + T_INDEX.CY0], Math.min(56.32 + 0.5, 168.96 - 0.5), `drop ${dropped}: cy0 computed`);
    assertF32(pool[b + T_INDEX.CX1], Math.max(225.28 - 0.5, 56.32 + 0.5), `drop ${dropped}: cx1 computed`);
    assertF32(pool[b + T_INDEX.CY1], Math.max(168.96 - 0.5, 56.32 + 0.5), `drop ${dropped}: cy1 computed`);
  }
});

test('fractional and negative coordinates round-trip through f32 with EPS tolerance', () => {
  const glyph = makeGlyph({ bearingX: 0.1, bearingY: -9.9, widthPx: 10.3, heightPx: 11.7 });
  const { packer, pool, baseFloat } = makePacker({ glyph, x: -3.7, y: 9.9 });
  packer.update('5');
  const b = baseFloat;
  assertF32(pool[b + T_INDEX.X0], -3.6, 'x0 = -3.7 + 0.1');
  assertF32(pool[b + T_INDEX.Y0], 0, 'y0 = 9.9 - 9.9');
  assertF32(pool[b + T_INDEX.X1], -3.6 + 10.3, 'x1 = x0 + widthPx');
  assertF32(pool[b + T_INDEX.Y1], 11.7, 'y1 = y0 + heightPx');
});

test('two instances in one slot keep per-glyph UV/rect fields in slot order (no cross-instance swap)', () => {
  const g5 = makeGlyph({ u0: 0.11, bearingX: 2.5, atlasPage: 7 });
  const g6 = makeGlyph({ u0: 0.55, bearingX: 4.5, atlasPage: 9, texLayer: 9, widthPx: 21.5 });
  const pool = new Float32Array(64 * TEX_FLOATS).fill(-999);
  const packer = createTextSlotPacker({
    slotByteOffsetInPool: 0,
    fixedWidthPx: 400,
    maxGlyphs: 4,
    target: pool,
    glyphProvider: makeProvider({ 53: g5, 54: g6 }),
    fontKeyId: 1,
    fontSizePx: 20,
    x: 10,
    y: 30,
    color: [0.12, 0.34, 0.56, 0.78],
  });
  const res = packer.update('56');
  assert.equal(res.count, 2);
  const b0 = 0;
  const b1 = TEX_FLOATS;
  assertF32(pool[b0 + T_INDEX.U], 0.11, 'inst0 u');
  assertF32(pool[b1 + T_INDEX.U], 0.55, 'inst1 u');
  assert.equal(pool[b0 + T_INDEX.TEX_LAYER], 7, 'inst0 layer');
  assert.equal(pool[b1 + T_INDEX.TEX_LAYER], 9, 'inst1 layer');
  assertF32(pool[b0 + T_INDEX.X0], 12.5, 'inst0 x0 = 10 + 2.5');
  // inst1 pen origin advances by inst0 advance (12.5): x0 = 10 + 12.5 + 4.5 = 27
  assertF32(pool[b1 + T_INDEX.X0], 27, 'inst1 x0 = pen + bearing');
  assertF32(pool[b1 + T_INDEX.X1], 27 + 21.5, 'inst1 x1 uses its own widthPx');
});

test('color channels land in TINT order for float, byte-range, string and object inputs', () => {
  const cases = [
    { color: [0.12, 0.34, 0.56, 0.78], expect: [0.12, 0.34, 0.56, 0.78], label: 'float array' },
    { color: [30, 90, 180, 200], expect: [30 / 255, 90 / 255, 180 / 255, 200 / 255], label: 'byte-range array scales by 1/255' },
    { color: '#1e5ab4', expect: [30 / 255, 90 / 255, 180 / 255, 1], label: 'hex string' },
    { color: { r: 0.12, g: 0.34, b: 0.56, a: 0.78 }, expect: [0.12, 0.34, 0.56, 0.78], label: 'object {r,g,b,a}' },
  ];
  for (const { color, expect, label } of cases) {
    const { packer, pool, baseFloat } = makePacker({ color });
    packer.update('5');
    const b = baseFloat;
    assertF32(pool[b + T_INDEX.R], expect[0], `${label}: R`);
    assertF32(pool[b + T_INDEX.G], expect[1], `${label}: G`);
    assertF32(pool[b + T_INDEX.B], expect[2], `${label}: B`);
    assertF32(pool[b + T_INDEX.A], expect[3], `${label}: A`);
  }
});

test('opacity is clamped to [0,1] at OPACITY and never written into TINT.a', () => {
  for (const [opacity, stored] of [[0.66, 0.66], [2, 1], [-1, 0], [0, 0]]) {
    const { packer, pool, baseFloat } = makePacker({ opacity });
    packer.update('5');
    assertF32(pool[baseFloat + T_INDEX.OPACITY], stored, `opacity=${opacity} stored`);
    assertF32(pool[baseFloat + T_INDEX.A], 0.78, `opacity=${opacity} leaves tint alpha at color alpha`);
  }
});

test('missing glyph writes the documented zeroed fallback instance (identity mat, layer=atlasPage, filter=-1)', () => {
  const pool = new Float32Array(64 * TEX_FLOATS).fill(-999);
  const packer = createTextSlotPacker({
    slotByteOffsetInPool: 0,
    fixedWidthPx: 400,
    maxGlyphs: 2,
    target: pool,
    glyphProvider: makeProvider(null),
    fontKeyId: 1,
    fontSizePx: 20,
    x: 5,
    y: 20,
    atlasPage: 9,
    color: [0.2, 0.3, 0.4, 0.5],
    opacity: 0.66,
  });
  const res = packer.update('5');
  assert.equal(res.count, 1);
  assert.equal(res.overflow, true);
  assert.equal(res.reason, 'glyph-uv-missing');
  assert.equal(pool[T_INDEX.M0], 1);
  assert.equal(pool[T_INDEX.M1], 0);
  assert.equal(pool[T_INDEX.M2], 0);
  assert.equal(pool[T_INDEX.M3], 1);
  assert.equal(pool[T_INDEX.R], 0, 'fallback tint is zeroed');
  assert.equal(pool[T_INDEX.A], 0, 'fallback alpha is zeroed');
  assert.equal(pool[T_INDEX.OPACITY], 0, 'fallback opacity is zeroed');
  assert.equal(pool[T_INDEX.TEX_MODE_PARAM], 1, 'fallback texModeParam = default WHITE_ALPHA_MASK');
  assert.equal(pool[T_INDEX.TEX_LAYER], 9, 'fallback layer = packer atlasPage');
  assert.equal(pool[T_INDEX.FILTER_PARAM_ROW], -1, 'fallback filterParamRow = -1');
});

function plainGlyphProvider(overrides = {}) {
  return {
    defaultFontKeyId: 1,
    getCharAdvance: () => 10,
    getGlyph: () => ({
      u0: 0, v0: 0, spanU: 0.1, spanV: 0.1,
      widthPx: 10, heightPx: 10, bearingX: 0, bearingY: -8,
      advance: 10, texWidth: 256, texHeight: 256,
      ...overrides,
    }),
    getKerning: () => 0,
  };
}

function texModeParamAfter({ glyphOverrides = {}, ctorOpts = {}, updateOpts } = {}) {
  const pool = new Float32Array(32 * TEX_FLOATS);
  const packer = createTextSlotPacker({
    slotByteOffsetInPool: 0,
    fixedWidthPx: 200,
    maxGlyphs: 2,
    target: pool,
    glyphProvider: plainGlyphProvider(glyphOverrides),
    fontKeyId: 1,
    fontSizePx: 20,
    y: 20,
    ...ctorOpts,
  });
  packer.update('5', updateOpts);
  return pool[T_INDEX.TEX_MODE_PARAM];
}

test('texModeParam packs texMode + texSubFlags*256 from the glyph record (exact integers)', () => {
  assert.equal(
    texModeParamAfter({ glyphOverrides: { texMode: 3, texSubFlags: 5 } }),
    3 + 5 * 256,
    'glyph texMode=3 texSubFlags=5',
  );
  assert.equal(
    texModeParamAfter({ glyphOverrides: { texMode: 0, texSubFlags: 0 } }),
    0,
    'explicit texMode=0 is preserved (not defaulted)',
  );
  assert.equal(
    texModeParamAfter({ glyphOverrides: { texMode: 2 } }),
    2,
    'texMode without subflags',
  );
});

test('packer-level texMode/texSubFlags supply the default only when the glyph record omits them', () => {
  assert.equal(
    texModeParamAfter({ ctorOpts: { texMode: 2 } }),
    2,
    'constructor texMode reaches glyphs that omit texMode',
  );
  assert.equal(
    texModeParamAfter({ updateOpts: { texMode: 4 } }),
    4,
    'update texMode reaches glyphs that omit texMode',
  );
  assert.equal(
    texModeParamAfter({ ctorOpts: { texMode: 2 }, updateOpts: { texMode: 4 } }),
    4,
    'update texMode overrides constructor texMode',
  );
  assert.equal(
    texModeParamAfter({ glyphOverrides: { texMode: 3 }, ctorOpts: { texMode: 2 }, updateOpts: { texMode: 4 } }),
    3,
    'glyph texMode wins over packer texMode',
  );
  assert.equal(
    texModeParamAfter({ ctorOpts: { texSubFlags: 5 } }),
    1 + 5 * 256,
    'constructor texSubFlags packs into high byte with default texMode',
  );
  assert.equal(
    texModeParamAfter({ updateOpts: { texSubFlags: 7 } }),
    1 + 7 * 256,
    'update texSubFlags packs into high byte',
  );
  assert.equal(
    texModeParamAfter({ glyphOverrides: { texMode: 3, texSubFlags: 5 }, ctorOpts: { texMode: 2, texSubFlags: 9 } }),
    3 + 5 * 256,
    'glyph texSubFlags wins over packer texSubFlags',
  );
});

test('changing texMode/texSubFlags via update re-packs the same text (signature busts the prebaked glyph cache)', () => {
  const pool = new Float32Array(32 * TEX_FLOATS);
  const packer = createTextSlotPacker({
    slotByteOffsetInPool: 0,
    fixedWidthPx: 200,
    maxGlyphs: 2,
    target: pool,
    glyphProvider: plainGlyphProvider(),
    fontKeyId: 1,
    fontSizePx: 20,
    y: 20,
  });
  packer.update('5');
  assert.equal(pool[T_INDEX.TEX_MODE_PARAM], 1, 'default texModeParam');
  const r2 = packer.update('5', { texMode: 4 });
  assert.equal(pool[T_INDEX.TEX_MODE_PARAM], 4, 'update texMode=4 re-packs same text');
  assert.equal(r2.changed, true, 'texMode change over identical text reports changed');
  const r3 = packer.update('5', { texMode: 4, texSubFlags: 3 });
  assert.equal(pool[T_INDEX.TEX_MODE_PARAM], 4 + 3 * 256, 'added texSubFlags re-packs');
  assert.equal(r3.changed, true);
  const same = packer.update('5', { texMode: 4, texSubFlags: 3 });
  assert.equal(same.changed, false, 'identical texMode/texSubFlags still short-circuits');
  assert.equal(pool[T_INDEX.TEX_MODE_PARAM], 4 + 3 * 256, 'short-circuit leaves packed params intact');
});

test('glyph texLayer/atlasPage wins over packer atlasPage; packer atlasPage is the fallback; result exposes atlasPagesView', () => {
  const withPage = makePacker({ glyph: makeGlyph({ atlasPage: 7, texLayer: 7 }), atlasPage: 3 });
  const res = withPage.packer.update('5');
  assert.equal(withPage.pool[withPage.baseFloat + T_INDEX.TEX_LAYER], 7, 'glyph page wins');
  assert.deepEqual(Array.from(res.pack.atlasPagesView), [7]);

  const noPage = makeGlyph({ atlasPage: 7, texLayer: 7 });
  delete noPage.atlasPage;
  delete noPage.texLayer;
  const fallback = makePacker({ glyph: noPage, atlasPage: 3 });
  const res2 = fallback.packer.update('5');
  assert.equal(fallback.pool[fallback.baseFloat + T_INDEX.TEX_LAYER], 3, 'packer atlasPage fallback');
  assert.deepEqual(Array.from(res2.pack.atlasPagesView), [3]);
});
