import test from 'node:test';
import assert from 'node:assert/strict';
import {
  packTextRun,
  TEX_STRIDE,
  TEX_FLOATS,
  FLOATS_PER_INSTANCE,
  BYTES_PER_INSTANCE,
  T_OFFSETS,
  T_INDEX,
  TEX_MODE,
} from '../../src/text-pack/pack-text-slots.mjs';

function closeTo(actual, expected, eps = 1e-4, label = '') {
  assert.ok(
    typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= eps,
    `${label} expected ${expected} +/- ${eps}, got ${actual}`,
  );
}

function makeProvider({ advances = new Map(), kern = new Map(), glyphs = new Map(), fallbackGlyph = null } = {}) {
  return {
    getCharAdvance(fk, cp) {
      return advances.has(cp) ? advances.get(cp) : undefined;
    },
    getKerning(fk, left, right) {
      return kern.get(left * 0x110000 + right) || 0;
    },
    getGlyph(fk, cp) {
      if (glyphs.has(cp)) return glyphs.get(cp);
      return fallbackGlyph;
    },
  };
}

function glyph(overrides = {}) {
  return {
    u0: 0.125, v0: 0.25, spanU: 0.0625, spanV: 0.125,
    widthPx: 10, heightPx: 14, bearingX: 1.5, bearingY: -11, advance: 10,
    atlasPage: 0, texWidth: 256, texHeight: 256,
    ...overrides,
  };
}

function simpleGlyph(advance, overrides = {}) {
  return glyph({ advance, ...overrides });
}

test('stride layout: TEX_STRIDE/TEX_FLOATS and T_OFFSETS match T_INDEX*4 at every field', () => {
  assert.equal(TEX_STRIDE, 128);
  assert.equal(FLOATS_PER_INSTANCE, 32);
  assert.equal(TEX_FLOATS, 32);
  assert.equal(BYTES_PER_INSTANCE, 128);
  assert.deepEqual(T_OFFSETS, {
    RECT: 0,
    UV_RECT: 16,
    CLAMP: 32,
    TINT: 48,
    MAT_LINEAR: 64,
    MAT_T_OP: 80,
    PARAM: 96,
    AUX_UV: 112,
  });
  assert.equal(T_INDEX.X0 * 4, T_OFFSETS.RECT);
  assert.equal(T_INDEX.Y1 * 4 + 4, T_OFFSETS.UV_RECT);
  assert.equal(T_INDEX.U * 4, T_OFFSETS.UV_RECT);
  assert.equal(T_INDEX.SPAN_V * 4 + 4, T_OFFSETS.CLAMP);
  assert.equal(T_INDEX.CX0 * 4, T_OFFSETS.CLAMP);
  assert.equal(T_INDEX.R * 4, T_OFFSETS.TINT);
  assert.equal(T_INDEX.A * 4 + 4, T_OFFSETS.MAT_LINEAR);
  assert.equal(T_INDEX.M0 * 4, T_OFFSETS.MAT_LINEAR);
  assert.equal(T_INDEX.CX * 4, T_OFFSETS.MAT_T_OP);
  assert.equal(T_INDEX.TEX_MODE_PARAM * 4 + 4, T_OFFSETS.PARAM);
  assert.equal(T_INDEX.TEX_LAYER * 4, T_OFFSETS.PARAM);
  assert.equal(T_INDEX.AUX_UV0 * 4, T_OFFSETS.AUX_UV);
  assert.equal(T_INDEX.AUX_UV3 * 4 + 4, TEX_STRIDE);
});

test('each glyph field lands at its exact TexInstance stride offset (all 32 f32) at non-zero start index', () => {
  const richGlyph = glyph({
    u0: 0.125, v0: 0.25, spanU: 0.0625, spanV: 0.125,
    cx0: 32, cy0: 64, cx1: 40, cy1: 80,
    widthPx: 8, heightPx: 16, bearingX: 2, bearingY: -12, advance: 11,
    atlasPage: 3,
    texMode: TEX_MODE.COLORED_GLYPH_CELL,
    texSubFlags: 5,
    filterParamRow: 7,
    auxU: 0.5, auxV: 0.25, auxUv0: 1, auxUv1: 2, auxUv2: 3, auxUv3: 4,
  });
  const provider = makeProvider({
    advances: new Map([[65, 11]]),
    glyphs: new Map([[65, richGlyph]]),
  });
  const pool = new Float32Array(8 * TEX_FLOATS).fill(-999);
  const res = packTextRun(
    { text: 'A', x: 10, y: 40, color: [0.25, 0.5, 0.75, 0.5], opacity: 0.5, fontSizePx: 16 },
    provider,
    { targetF32: pool, startInstanceIndex: 2 },
  );
  assert.equal(res.count, 1);
  assert.equal(res.startFloatIndex, 2 * TEX_FLOATS);
  assert.equal(res.byteBase, 2 * TEX_STRIDE);

  const base = 2 * TEX_FLOATS;
  // Guards outside the single written instance remain untouched.
  assert.ok(pool.subarray(0, base).every((v) => v === -999), 'instances before start untouched');
  assert.ok(pool.subarray(base + TEX_FLOATS).every((v) => v === -999), 'instances after written glyph untouched');

  // RECT: x0 = x + penX(0) + bearingX(2), y0 = baselineY(40) + bearingY(-12).
  assert.equal(pool[base + T_INDEX.X0], 12);
  assert.equal(pool[base + T_INDEX.Y0], 28);
  assert.equal(pool[base + T_INDEX.X1], 20, 'x1 = x0 + widthPx(8)');
  assert.equal(pool[base + T_INDEX.Y1], 44, 'y1 = y0 + heightPx(16)');

  // UV_RECT
  assert.equal(pool[base + T_INDEX.U], 0.125);
  assert.equal(pool[base + T_INDEX.V], 0.25);
  assert.equal(pool[base + T_INDEX.SPAN_U], 0.0625);
  assert.equal(pool[base + T_INDEX.SPAN_V], 0.125);

  // CLAMP (explicit cx/cy)
  assert.equal(pool[base + T_INDEX.CX0], 32);
  assert.equal(pool[base + T_INDEX.CY0], 64);
  assert.equal(pool[base + T_INDEX.CX1], 40);
  assert.equal(pool[base + T_INDEX.CY1], 80);

  // TINT
  assert.equal(pool[base + T_INDEX.R], 0.25);
  assert.equal(pool[base + T_INDEX.G], 0.5);
  assert.equal(pool[base + T_INDEX.B], 0.75);
  assert.equal(pool[base + T_INDEX.A], 0.5);

  // MAT_LINEAR identity
  assert.equal(pool[base + T_INDEX.M0], 1);
  assert.equal(pool[base + T_INDEX.M1], 0);
  assert.equal(pool[base + T_INDEX.M2], 0);
  assert.equal(pool[base + T_INDEX.M3], 1);

  // MAT_T_OP: cx/cy zero, opacity, texMode + texSubFlags*256
  assert.equal(pool[base + T_INDEX.CX], 0);
  assert.equal(pool[base + T_INDEX.CY], 0);
  assert.equal(pool[base + T_INDEX.OPACITY], 0.5);
  assert.equal(pool[base + T_INDEX.TEX_MODE_PARAM], TEX_MODE.COLORED_GLYPH_CELL + 5 * 256);

  // PARAM: texLayer/atlasPage, filterParamRow, auxU, auxV
  assert.equal(pool[base + T_INDEX.TEX_LAYER], 3);
  assert.equal(pool[base + T_INDEX.FILTER_PARAM_ROW], 7);
  assert.equal(pool[base + T_INDEX.AUX_U], 0.5);
  assert.equal(pool[base + T_INDEX.AUX_V], 0.25);

  // AUX_UV0..3
  assert.equal(pool[base + T_INDEX.AUX_UV0], 1);
  assert.equal(pool[base + T_INDEX.AUX_UV1], 2);
  assert.equal(pool[base + T_INDEX.AUX_UV2], 3);
  assert.equal(pool[base + T_INDEX.AUX_UV3], 4);

  // Atlas page arrays reflect the same layer written into the instance.
  assert.deepEqual(Array.from(res.atlasPagesView), [3]);
  assert.equal(res.batchKeys[0].word2 & 0xffff, 3);
});

test('texel clamp falls back to min/max baseline formula when cx/cy are not supplied', () => {
  const provider = makeProvider({
    advances: new Map([[65, 10]]),
    glyphs: new Map([[65, glyph({ u0: 0.1, v0: 0.2, spanU: 0.1, spanV: 0.2, texWidth: 200, texHeight: 100 })]]),
  });
  const res = packTextRun({ text: 'A', x: 0, y: 20, fontSizePx: 12 }, provider);
  const f = res.view;
  closeTo(f[T_INDEX.CX0], 20.5, 1e-4, 'cx0 = min(u0*tw+0.5, (u0+spanU)*tw-0.5)');
  closeTo(f[T_INDEX.CY0], 20.5, 1e-4, 'cy0 = min(v0*th+0.5, (v0+spanV)*th-0.5)');
  closeTo(f[T_INDEX.CX1], 39.5, 1e-4, 'cx1 = max((u0+spanU)*tw-0.5, u0*tw+0.5)');
  closeTo(f[T_INDEX.CY1], 39.5, 1e-4, 'cy1 = max((v0+spanV)*th-0.5, v0*th+0.5)');
});

test('colored-glyph tint rule keeps RGB white and only carries color alpha into TINT', () => {
  const provider = makeProvider({
    advances: new Map([[65, 11]]),
    glyphs: new Map([[65, glyph({ texMode: TEX_MODE.COLORED_GLYPH_CELL, texSubFlags: 0 })]]),
  });
  const res = packTextRun(
    { text: 'A', x: 0, y: 20, color: [0.25, 0.5, 0.75, 0.5], fontSizePx: 12 },
    provider,
    { enforceColoredTintRule: true },
  );
  const f = res.view;
  assert.equal(f[T_INDEX.R], 1);
  assert.equal(f[T_INDEX.G], 1);
  assert.equal(f[T_INDEX.B], 1);
  assert.equal(f[T_INDEX.A], 0.5);
  assert.equal(f[T_INDEX.TEX_MODE_PARAM], TEX_MODE.COLORED_GLYPH_CELL);
});

test('x/pen accumulation: x0 = xBox + alignOffset + penX + bearingX with kern + letterSpacing, baseline y-down sign preserved', () => {
  const provider = makeProvider({
    advances: new Map([[65, 10], [86, 11], [84, 9]]),
    kern: new Map([
      [65 * 0x110000 + 86, -1.5],
    ]),
    glyphs: new Map([
      [65, simpleGlyph(10)],
      [86, simpleGlyph(11)],
      [84, simpleGlyph(9)],
    ]),
    fallbackGlyph: simpleGlyph(10),
  });
  const res = packTextRun({
    text: 'AV\nT',
    x: 20,
    y: 40,
    letterSpacingPx: 2,
    lineHeightPx: 20,
    fontSizePx: 16,
  }, provider);

  assert.equal(res.count, 3);
  assert.deepEqual(Array.from(res.codePointsView), [65, 86, 84]);
  assert.deepEqual(Array.from(res.lineBaselines), [40, 60]);
  // pen origins: A 0, V 10+2-1.5 = 10.5; second line T resets to line origin 0.
  assert.deepEqual(Array.from(res.pen.x), [20, 30.5, 20]);
  assert.deepEqual(Array.from(res.pen.baselines), [40, 40, 60]);

  // Glyph 0: A -> x0 = 20 + 0 + 1.5, y0 = 40 - 11
  assert.equal(res.view[T_INDEX.X0], 21.5);
  assert.equal(res.view[T_INDEX.Y0], 29);
  assert.equal(res.view[T_INDEX.X1], 31.5);
  assert.equal(res.view[T_INDEX.Y1], 43);

  // Glyph 1: V -> x0 = 20 + 10.5 + 1.5 = 32
  const b1 = TEX_FLOATS;
  assert.equal(res.view[b1 + T_INDEX.X0], 32);
  assert.equal(res.view[b1 + T_INDEX.Y0], 29);
  assert.equal(res.view[b1 + T_INDEX.X1], 42);
  assert.equal(res.view[b1 + T_INDEX.Y1], 43);

  // Glyph 2: T on line 2 -> x0 = 20 + 0 + 1.5, y0 = baseline 60 + bearingY(-11) = 49
  const b2 = 2 * TEX_FLOATS;
  assert.equal(res.view[b2 + T_INDEX.X0], 21.5);
  assert.equal(res.view[b2 + T_INDEX.Y0], 49);
  assert.equal(res.view[b2 + T_INDEX.X1], 31.5);
  assert.equal(res.view[b2 + T_INDEX.Y1], 63);
});

test('baseline contract: negative bearingY is above baseline, positive bearingY is below baseline, yIsBaseline:false uses y + ascent', () => {
  const provider = makeProvider({
    advances: new Map([[65, 10]]),
    glyphs: new Map([
      [65, simpleGlyph(10, { bearingY: -11, heightPx: 14 })],
      [66, simpleGlyph(10, { bearingY: 3, heightPx: 14 })],
    ]),
  });

  const above = packTextRun({ text: 'A', x: 0, y: 40, fontSizePx: 16 }, provider);
  assert.equal(above.view[T_INDEX.Y0], 29, 'y-down: negative bearingY places cell top above baseline');
  assert.equal(above.view[T_INDEX.Y1], 43, 'y1 = y0 + heightPx extends through the baseline');

  const below = packTextRun({ text: 'B', x: 0, y: 40, fontSizePx: 16 }, provider);
  assert.equal(below.view[T_INDEX.Y0], 43, 'positive bearingY places cell top below baseline (not negated)');

  const fromTopWithAscent = packTextRun(
    { text: 'A', x: 0, y: 5, yIsBaseline: false, ascent: 12, lineHeightPx: 20, fontSizePx: 16 },
    provider,
  );
  assert.equal(fromTopWithAscent.baseline, 17, 'first baseline = y + ascent');
  assert.equal(fromTopWithAscent.view[T_INDEX.Y0], 6, 'y0 = (5 + 12) + (-11)');

  const fromTopDefaultAscent = packTextRun(
    { text: 'A', x: 0, y: 5, yIsBaseline: false, lineHeightPx: 20, fontSizePx: 16 },
    provider,
  );
  assert.equal(fromTopDefaultAscent.baseline, Math.fround(5 + 20 * 0.8));
  assert.equal(fromTopDefaultAscent.view[T_INDEX.Y0], Math.fround(Math.fround(5 + 20 * 0.8) - 11));
});

test('packed arrays from call A are not overwritten by a later call B (no shared mutable default pool)', () => {
  const provider = makeProvider({
    advances: new Map([[65, 10], [66, 11], [67, 12], [68, 9], [69, 8]]),
    glyphs: new Map([
      [65, simpleGlyph(10, { atlasPage: 1 })],
      [66, simpleGlyph(11, { atlasPage: 1 })],
      [67, simpleGlyph(12, { atlasPage: 2 })],
      [68, simpleGlyph(9, { atlasPage: 2 })],
      [69, simpleGlyph(8, { atlasPage: 3 })],
    ]),
  });

  const A = packTextRun({ text: 'AB', x: 10, y: 30, fontSizePx: 16, color: [0.25, 0.5, 0.75, 0.5] }, provider);
  const aView = A.view.slice();
  const aSnapshot = A.valuesSnapshot.slice();
  const aCodes = Array.from(A.codePointsView);
  const aPages = Array.from(A.atlasPagesView);
  const aKeys = A.batchKeys.map((k) => ({ ...k }));
  const aDirty = A.dirtyRanges.map((r) => r.slice());
  const aPenX = A.pen.x.slice();
  const aLineWidths = A.lineWidths.slice();

  const B = packTextRun({ text: 'CDEFG', x: 90, y: 200, fontSizePx: 20, color: [1, 0, 0, 1] }, provider);
  assert.equal(B.count, 5);
  assert.notEqual(A.f32, B.f32, 'each target-less call owns its backing pool');
  assert.notEqual(A.view.buffer, B.view.buffer);
  assert.notEqual(A.valuesSnapshot.buffer, B.valuesSnapshot.buffer);
  assert.equal(A.f32, A.targetF32, 'result keeps its own pool reference');

  assert.deepEqual(Array.from(A.view), Array.from(aView), 'A.view unchanged after B');
  assert.deepEqual(Array.from(A.valuesSnapshot), Array.from(aSnapshot), 'A.valuesSnapshot unchanged after B');
  assert.deepEqual(Array.from(A.codePointsView), aCodes);
  assert.deepEqual(Array.from(A.atlasPagesView), aPages);
  assert.deepEqual(A.batchKeys.map((k) => ({ ...k })), aKeys, 'A.batchKeys unchanged after B');
  assert.deepEqual(A.dirtyRanges, aDirty);
  assert.deepEqual(Array.from(A.pen.x), Array.from(aPenX));
  assert.deepEqual(Array.from(A.lineWidths), Array.from(aLineWidths));

  // Shared-state leaks: B starts from a clean target state, not from A's tail/sequence.
  assert.equal(B.prevInstanceCount, 0);
  assert.equal(B._prevCountBefore, 0);
  assert.equal(B.hiddenTailCount, 0);
  assert.equal(B._packSeq, 1);
  assert.equal(A._packSeq, 1);
  assert.equal(B.dirtyRanges.length, 1, 'B writes its own 5 instances without touching A');
  assert.equal(B.dirtyRanges[0][0], 0);
  assert.equal(B.dirtyRanges[0][1], 5 * TEX_STRIDE);
});

test('shared target pool: call B updating atlas pages does not mutate call A batchKeys objects', () => {
  const mk = (pagesByCp, advances) => makeProvider({
    advances,
    glyphs: new Map(Object.entries(pagesByCp).map(([cp, page]) => [
      Number(cp),
      simpleGlyph(advances.get(Number(cp)), { atlasPage: page }),
    ])),
  });
  const adv = new Map([[65, 10], [66, 11]]);
  const pool = new Float32Array(16 * TEX_FLOATS);

  const A = packTextRun({ text: 'AB', x: 0, y: 10, fontSizePx: 12 }, mk({ 65: 1, 66: 1 }, adv), {
    targetF32: pool,
    startInstanceIndex: 1,
  });
  const aKeysSnapshot = JSON.parse(JSON.stringify(A.batchKeys));
  const aKeyObject = A.batchKeys[0];

  const B = packTextRun({ text: 'AB', x: 0, y: 10, fontSizePx: 12 }, mk({ 65: 2, 66: 3 }, adv), {
    targetF32: pool,
    startInstanceIndex: 1,
  });

  assert.deepEqual(JSON.parse(JSON.stringify(A.batchKeys)), aKeysSnapshot, 'A.batchKeys stays pinned to A pages');
  assert.equal(A.batchKeys[0].word2 & 0xffff, 1);
  assert.equal(A.batchKeys[1].word2 & 0xffff, 1);
  assert.equal(B.batchKeys[0].word2 & 0xffff, 2);
  assert.equal(B.batchKeys[1].word2 & 0xffff, 3);
  assert.notEqual(A.batchKeys[0], B.batchKeys[0], 'batchKeys objects are per-call, not pool-shared');
  assert.notEqual(A.batchKeys[0], A.batchKeys[1], 'batchKeys entries do not alias each other');
  assert.notEqual(aKeyObject, B.batchKeys[0]);
  assert.deepEqual(Array.from(A.atlasPagesView), [1, 1]);
  assert.deepEqual(Array.from(B.atlasPagesView), [2, 3]);
  // The supplied live pool itself is still shared by design.
  assert.equal(A.view.buffer, B.view.buffer);
});

test('space and zero-size glyphs keep subsequent glyphs in pen order with their correct positions', () => {
  const spaceGlyph = glyph({
    u0: 0, v0: 0, spanU: 0, spanV: 0,
    widthPx: 0, heightPx: 0, bearingX: 0, bearingY: 0, advance: 4,
  });
  const provider = makeProvider({
    advances: new Map([[65, 10], [32, 4], [66, 10]]),
    glyphs: new Map([
      [65, simpleGlyph(10, { bearingX: 1, bearingY: -8, widthPx: 8, heightPx: 10 })],
      [32, spaceGlyph],
      [66, simpleGlyph(10, { bearingX: 1, bearingY: -8, widthPx: 8, heightPx: 10, u0: 0.5 })],
    ]),
  });

  const res = packTextRun({ text: 'A B', x: 0, y: 10, fontSizePx: 12 }, provider);
  assert.equal(res.count, 3);
  assert.equal(res.overflow, false);
  assert.equal(res.reason, 'ok');
  assert.deepEqual(Array.from(res.codePointsView), [65, 32, 66]);

  // A: pen 0 -> x0 = 0 + 0 + 1 = 1
  assert.equal(res.view[T_INDEX.X0], 1);
  assert.equal(res.view[T_INDEX.X1], 9);
  // Space: pen 10, zero width, zero UV span, still occupies its slot.
  const sb = TEX_FLOATS;
  assert.equal(res.view[sb + T_INDEX.X0], 10);
  assert.equal(res.view[sb + T_INDEX.X1], 10);
  assert.equal(res.view[sb + T_INDEX.Y1], res.view[sb + T_INDEX.Y0]);
  assert.equal(res.view[sb + T_INDEX.SPAN_U], 0);
  assert.equal(res.view[sb + T_INDEX.SPAN_V], 0);
  assert.equal(res.view[sb + T_INDEX.A], 1);
  assert.equal(res.view[sb + T_INDEX.OPACITY], 1);
  // B: pen = A.advance(10) + space.advance(4) = 14 -> x0 = 14 + 1 = 15, not dropped.
  const bb = 2 * TEX_FLOATS;
  assert.equal(res.view[bb + T_INDEX.X0], 15);
  assert.equal(res.view[bb + T_INDEX.X1], 23);
  assert.equal(res.view[bb + T_INDEX.Y0], 2);
  assert.equal(res.view[bb + T_INDEX.SPAN_U], 0.0625);
  assert.equal(res.view[bb + T_INDEX.A], 1);
  assert.equal(res.view[bb + T_INDEX.OPACITY], 1);
});

test('space with zero advance and leading/consecutive spaces do not drop or shift later glyphs', () => {
  const zeroAdvSpace = glyph({
    u0: 0, v0: 0, spanU: 0, spanV: 0,
    widthPx: 0, heightPx: 0, bearingX: 0, bearingY: 0, advance: 0,
  });
  const provider = makeProvider({
    advances: new Map([[32, 0], [65, 10], [66, 10]]),
    glyphs: new Map([
      [32, zeroAdvSpace],
      [65, simpleGlyph(10, { bearingX: 1, bearingY: -8, widthPx: 8, heightPx: 10 })],
      [66, simpleGlyph(10, { bearingX: 1, bearingY: -8, widthPx: 8, heightPx: 10 })],
    ]),
  });

  const res = packTextRun({ text: '  A  B ', x: 5, y: 20, fontSizePx: 12 }, provider);
  assert.equal(res.count, 7);
  assert.deepEqual(Array.from(res.codePointsView), [32, 32, 65, 32, 32, 66, 32]);
  // A at pen 0 -> x0 = 5 + 0 + 1 = 6; B after A advance 10 -> x0 = 16.
  assert.equal(res.view[2 * TEX_FLOATS + T_INDEX.X0], 6);
  assert.equal(res.view[5 * TEX_FLOATS + T_INDEX.X0], 16);
  assert.equal(res.view[5 * TEX_FLOATS + T_INDEX.X1], 24);
  // Every space slot is emitted, not skipped, and none hide the following glyphs.
  for (const idx of [0, 1, 3, 4, 6]) {
    const b = idx * TEX_FLOATS;
    assert.equal(res.view[b + T_INDEX.X0], res.view[b + T_INDEX.X1], `space ${idx} zero width`);
    assert.equal(res.view[b + T_INDEX.OPACITY], 1);
  }
});

test('space glyph missing from provider still leaves later glyphs packed (missing slot zeroed, not dropped)', () => {
  const provider = makeProvider({
    advances: new Map([[32, 4], [65, 10], [66, 10]]),
    glyphs: new Map([
      [65, simpleGlyph(10, { bearingX: 1, bearingY: -8, widthPx: 8, heightPx: 10 })],
      [66, simpleGlyph(10, { bearingX: 1, bearingY: -8, widthPx: 8, heightPx: 10, u0: 0.5 })],
    ]),
  });

  const res = packTextRun({ text: 'A B', x: 0, y: 10, fontSizePx: 12 }, provider);
  assert.equal(res.count, 3);
  assert.equal(res.missingGlyph, true);
  assert.equal(res.overflow, true);
  assert.equal(res.reason, 'glyph-uv-missing');
  assert.deepEqual(Array.from(res.codePointsView), [65, 32, 66]);
  const sb = TEX_FLOATS;
  assert.equal(res.view[sb + T_INDEX.A], 0, 'missing space slot is zeroed (invisible)');
  const bb = 2 * TEX_FLOATS;
  assert.equal(res.view[bb + T_INDEX.X0], 15, 'B still placed at A.adv(10) + space.adv(4) + bearingX(1)');
  assert.equal(res.view[bb + T_INDEX.X1], 23);
  assert.equal(res.view[bb + T_INDEX.A], 1);
  assert.equal(res.view[bb + T_INDEX.SPAN_U], 0.0625);
});

test('space at end of line keeps the next line glyph at its line baseline and origin', () => {
  const spaceGlyph = glyph({
    u0: 0, v0: 0, spanU: 0, spanV: 0,
    widthPx: 0, heightPx: 0, bearingX: 0, bearingY: 0, advance: 4,
  });
  const provider = makeProvider({
    advances: new Map([[32, 4], [65, 10], [66, 10]]),
    glyphs: new Map([
      [32, spaceGlyph],
      [65, simpleGlyph(10, { bearingX: 1, bearingY: -8, widthPx: 8, heightPx: 10 })],
      [66, simpleGlyph(10, { bearingX: 1, bearingY: -8, widthPx: 8, heightPx: 10 })],
    ]),
  });

  const res = packTextRun({ text: 'A \nB', x: 3, y: 20, lineHeightPx: 24, fontSizePx: 12 }, provider);
  assert.equal(res.count, 3);
  assert.deepEqual(Array.from(res.codePointsView), [65, 32, 66]);
  assert.deepEqual(Array.from(res.lineBaselines), [20, 44]);
  // B on line 2: baseline 44 + bearingY(-8) = 36, x0 = 3 + 0 + 1 = 4.
  const bb = 2 * TEX_FLOATS;
  assert.equal(res.view[bb + T_INDEX.X0], 4);
  assert.equal(res.view[bb + T_INDEX.Y0], 36);
  assert.equal(res.view[bb + T_INDEX.Y1], 46);
  assert.equal(res.view[bb + T_INDEX.A], 1);
});

test('target-less pack with localByteOffset > 0 packs all glyphs at that offset (allocation includes the head)', () => {
  const provider = makeProvider({
    advances: new Map([[65, 10], [66, 11]]),
    glyphs: new Map([[65, simpleGlyph(10)], [66, simpleGlyph(11)]]),
  });

  // Regression: the per-call target-less allocation used only
  // startInstanceIndex (forced to 0 for an explicit byte offset), so a
  // 512-byte offset collapsed capacityByView to 0 and silently dropped
  // every glyph with overflow:'instance-capacity-exceeded'.
  const A = packTextRun({ text: 'AB', x: 0, y: 10, fontSizePx: 12 }, provider, { localByteOffset: 512 });
  assert.equal(A.count, 2, 'both glyphs packed, none dropped');
  assert.equal(A.overflow, false);
  assert.equal(A.reason, 'ok');
  assert.equal(A.startFloatIndex, 128, '512 bytes / 4 = 128 floats');
  assert.equal(A.byteBase, 512);
  assert.equal(A.view.length, 2 * TEX_FLOATS);
  assert.ok(A.f32.length >= 128 + 2 * TEX_FLOATS, 'pool covers head offset plus glyph capacity');
  assert.deepEqual(Array.from(A.codePointsView), [65, 66]);
  // A: x0 = 0 + pen(0) + bearingX(1.5); B: x0 = pen(10) + bearingX(1.5).
  assert.equal(A.view[T_INDEX.X0], 1.5);
  assert.equal(A.view[TEX_FLOATS + T_INDEX.X0], 11.5);
  assert.ok(A.f32.subarray(0, 128).every((v) => v === 0), 'head floats before the offset stay untouched');

  // The spec-field form of the same explicit offset takes the same head path.
  const viaSpec = packTextRun({ text: 'AB', x: 0, y: 10, localByteOffset: 512, fontSizePx: 12 }, provider);
  assert.equal(viaSpec.count, 2);
  assert.equal(viaSpec.overflow, false);
  assert.equal(viaSpec.view[TEX_FLOATS + T_INDEX.X0], 11.5);

  // A/B isolation still holds for offset calls: a later plain target-less
  // call owns a different pool and cannot overwrite A's returned arrays.
  const aView = A.view.slice();
  const aSnapshot = A.valuesSnapshot.slice();
  const B = packTextRun({ text: 'AB', x: 90, y: 200, fontSizePx: 12 }, provider);
  assert.equal(B.count, 2);
  assert.notEqual(A.f32, B.f32);
  assert.notEqual(A.view.buffer, B.view.buffer);
  assert.deepEqual(Array.from(A.view), Array.from(aView), 'A.view unchanged after B');
  assert.deepEqual(Array.from(A.valuesSnapshot), Array.from(aSnapshot), 'A.valuesSnapshot unchanged after B');
  assert.equal(A.view[T_INDEX.X0], 1.5);
});
