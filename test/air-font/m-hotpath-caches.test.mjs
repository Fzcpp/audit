import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutText } from '../../src/air-font/text-layout.mjs';
import { createGlyphAtlas, emitGlyphQuads } from '../../src/air-font/glyph-atlas.mjs';
import {
  createGraphemeTracker,
  splitGraphemeClusters,
  graphemeClusterBoundaries,
} from '../../src/air-font/grapheme-break.mjs';
import {
  advanceForCodePoint,
  kernForPair,
  codePointInIntervals,
} from '../../src/air-font/font-asset.mjs';
import { AirFontShaper, FONT_SHAPER_ERROR } from '../../src/air-font/font-shaper.mjs';

function makeMockShaperExports() {
  return {
    memory: { buffer: new ArrayBuffer(1024) },
    fs_input_capacity: () => 1024,
    fs_input_ensure_capacity: () => 256,
    fs_input_ptr: () => 256,
    fs_parse_face: () => 0,
    fs_units_per_em: () => 1000,
    fs_font_hash: () => 0x12345678,
    fs_ascender_px: () => 800,
    fs_descender_px: () => -200,
    fs_line_height_px: () => 1100,
    fs_advance_of: () => 12,
    fs_kern_of: () => 0,
    fs_output_ptr: () => 0,
    fs_fill_advances: () => 0,
    fs_check_shaping: () => 0,
  };
}

function makeAdvanceProvider(scale) {
  return {
    getAdvance(face, cp) {
      if (cp === 32) return 4 * scale;
      return (cp > 0x2e80 ? 16 : 10) * scale;
    },
    getKern(face, a, b) {
      return a === 65 && b === 86 ? -2 * scale : 0;
    },
    getMetrics() {
      return { ascent: 12, descent: 4, lineGap: 0 };
    },
  };
}

// ---------- grapheme tracker memo ----------

test('hotpath: grapheme tracker memo is order-independent and survives cache churn', () => {
  const samples = [
    'Hello, World! 123',
    'a\u0301e\u0308\u0301i\u0302',
    '中文字符测试，标点。',
    '👍🏽👨‍👩‍👧‍👦🇨🇳🇺🇸',
    '\u1100\u1161\u11a8\uAC00\uD7A3',
    'क्‍ष क्षि',
    'A\u200B\u0301B',
    '\uD83D\u0301 lone \uD800 surrogate',
    '\r\n\n\r',
    'ｱｲｳｴｵｶﾞｷﾟ',
  ];
  const first = samples.map((s) => splitGraphemeClusters(s));
  const firstBounds = samples.map((s) => graphemeClusterBoundaries(s));
  const firstJoins = samples.map((s) => {
    const feed = createGraphemeTracker();
    const joins = [];
    for (const ch of s) joins.push(feed(ch.codePointAt(0)));
    return joins;
  });
  // Churn the fixed-size memo with thousands of distinct code points so the
  // slots holding the sample code points are overwritten many times.
  for (let i = 0; i < 4000; i += 1) {
    const feed = createGraphemeTracker();
    feed(0x1f300 + (i % 700));
    feed(0x0900 + (i % 0x300));
    feed(0x41 + (i % 26));
    feed(0x301);
  }
  samples.forEach((s, i) => {
    assert.deepEqual(splitGraphemeClusters(s), first[i], `clusters stable for sample ${i}`);
    assert.deepEqual(graphemeClusterBoundaries(s), firstBounds[i], `boundaries stable for sample ${i}`);
    const feed = createGraphemeTracker();
    const joins = [];
    for (const ch of s) joins.push(feed(ch.codePointAt(0)));
    assert.deepEqual(joins, firstJoins[i], `joins stable for sample ${i}`);
  });
  // Code points colliding in the same memo slot keep distinct classes:
  // 'A' (U+0041) and Cyrillic 'ф' (U+0441) share (cp & 1023).
  const t = createGraphemeTracker();
  assert.equal(t(0x41), false);
  assert.equal(t(0x301), true);
  assert.equal(t(0x0441), false);
  assert.equal(t(0x301), true);
  assert.equal(t(0x1f1e6), false);
  assert.equal(t(0x1f1e7), true); // paired regional indicators form one cluster
});

// ---------- layoutText structural plan cache ----------

test('hotpath: layoutText plan cache re-measures advances/kern/spacing per call and isolates outputs', () => {
  const text = 'Hello 你好 AVAV 世界，测试。';
  const base = { text, font: { family: 'F', sizePx: 16 }, maxWidth: 90, lineHeightPx: 20 };
  const r1 = layoutText({ ...base, metricsProvider: makeAdvanceProvider(1) });
  const r1Again = layoutText({ ...base, metricsProvider: makeAdvanceProvider(1) });
  assert.deepEqual(r1Again, r1, 'cache hit produces identical layout');

  // Same text, different metrics: cached plan must not pin advances.
  const r2 = layoutText({ ...base, metricsProvider: makeAdvanceProvider(2) });
  assert.equal(r1.lines[0].glyphs[0].advancePx, 10);
  assert.equal(r2.lines[0].glyphs[0].advancePx, 20);
  assert.ok(r2.lines[0].width > r1.lines[0].width);

  // Mutating a returned result must not leak into the next call.
  r1.lines[0].glyphs[0].advancePx = 999;
  r1.lines[0].text = 'mutated';
  const r3 = layoutText({ ...base, metricsProvider: makeAdvanceProvider(1) });
  assert.equal(r3.lines[0].glyphs[0].advancePx, 10);
  assert.notEqual(r3.lines[0].text, 'mutated');

  // letterSpacing / wordSpacing are per-call on the same cached text.
  const plain = layoutText({ ...base, text: 'ab cd', maxWidth: Infinity, metricsProvider: makeAdvanceProvider(1) });
  const spaced = layoutText({ ...base, text: 'ab cd', maxWidth: Infinity, letterSpacing: 3, wordSpacing: 5, metricsProvider: makeAdvanceProvider(1) });
  assert.equal(plain.lines[0].width, 44);
  assert.equal(spaced.lines[0].width, 44 + 5 * 3 + 5);
  const plainAgain = layoutText({ ...base, text: 'ab cd', maxWidth: Infinity, metricsProvider: makeAdvanceProvider(1) });
  assert.equal(plainAgain.lines[0].width, 44);

  // Tab stops and white-space mode are per-call; pre keeps the tab char.
  const tab40 = layoutText({ ...base, text: 'a\tb', maxWidth: Infinity, whiteSpace: 'pre', tabSize: 40, metricsProvider: makeAdvanceProvider(1) });
  const tab80 = layoutText({ ...base, text: 'a\tb', maxWidth: Infinity, whiteSpace: 'pre', tabSize: 80, metricsProvider: makeAdvanceProvider(1) });
  assert.equal(tab40.lines[0].width, 40 + 10);
  assert.equal(tab80.lines[0].width, 80 + 10);
  assert.deepEqual(tab40.lines[0].glyphs.map((g) => g.codePoint), [97, 9, 98]);
  const collapsed = layoutText({ ...base, text: 'a\tb', maxWidth: Infinity, whiteSpace: 'normal', metricsProvider: makeAdvanceProvider(1) });
  assert.deepEqual(collapsed.lines[0].glyphs.map((g) => g.codePoint), [97, 32, 98]);

  // tabular-nums is per-call on the same cached text.
  const digitProvider = {
    getAdvance(face, cp) {
      if (cp >= 0x30 && cp <= 0x39) return 5 + (cp - 0x30);
      return 10;
    },
    getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
  };
  const prop = layoutText({ ...base, text: '111', maxWidth: Infinity, font: { family: 'F', sizePx: 16 }, metricsProvider: digitProvider });
  const tab = layoutText({ ...base, text: '111', maxWidth: Infinity, font: { family: 'F', sizePx: 16, fontVariantNumeric: 'tabular-nums' }, metricsProvider: digitProvider });
  const propAgain = layoutText({ ...base, text: '111', maxWidth: Infinity, font: { family: 'F', sizePx: 16 }, metricsProvider: digitProvider });
  assert.deepEqual(prop.lines[0].glyphs.map((g) => g.advancePx), [6, 6, 6]);
  assert.deepEqual(tab.lines[0].glyphs.map((g) => g.advancePx), [14, 14, 14]);
  assert.deepEqual(propAgain.lines[0].glyphs.map((g) => g.advancePx), [6, 6, 6]);
});

test('hotpath: layoutText plan cache evicts beyond its bound and stays correct', () => {
  const provider = makeAdvanceProvider(1);
  const first = layoutText({ text: 'plan-cache-text-0', font: { sizePx: 16 }, maxWidth: 100, metricsProvider: provider });
  for (let i = 1; i < 90; i += 1) {
    const r = layoutText({ text: `plan-cache-text-${i}`, font: { sizePx: 16 }, maxWidth: 100, metricsProvider: provider });
    assert.equal(r.lines.map((l) => l.text).join(''), `plan-cache-text-${i}`);
  }
  const firstAgain = layoutText({ text: 'plan-cache-text-0', font: { sizePx: 16 }, maxWidth: 100, metricsProvider: provider });
  assert.deepEqual(firstAgain, first, 'evicted plan recomputes identically');
});

// ---------- glyph atlas fast path / memo ----------

test('hotpath: emitGlyphQuads fast path matches getGlyph-derived geometry and keeps contract shapes', () => {
  const atlas = createGlyphAtlas({ maxWidth: 128, maxHeight: 128 });
  const font = { family: 'Sans', weight: 700, style: 'normal', sizePx: 16 };
  const keyA = `Sans|700|normal|16|${65}`;
  const keyB = `Sans|700|normal|16|${66}`;
  const ga = atlas.addGlyph({ key: keyA, codePoint: 65, width: 10, height: 12, bearingX: 2, baselineY: 10, advancePx: 11 });
  const gb = atlas.addGlyph({ key: keyB, codePoint: 66, width: 8, height: 9, bearingX: 1, baselineY: 8, advancePx: 9 });
  const lines = [{
    baselineY: 20,
    glyphs: [
      { codePoint: 65, char: 'A', x: 0 },
      { codePoint: 66, char: 'B', x: 11 },
      { codePoint: 65, char: 'A', x: 22 },
    ],
  }];
  const quads = emitGlyphQuads({ lines, atlas, originX: 100, originY: 50, color: [0.2, 0.4, 0.6, 1], font });
  assert.equal(quads.length, 3);
  assert.equal(quads[0].x, 100 + 0 + 2);
  assert.equal(quads[0].y, 50 + 20 - 10);
  assert.equal(quads[0].w, 10);
  assert.equal(quads[0].u0, ga.u0);
  assert.equal(quads[0].key, keyA);
  assert.equal(quads[0].pageIndex, ga.pageIndex);
  assert.equal(quads[1].x, 100 + 11 + 1);
  assert.equal(quads[1].w, 8);
  assert.equal(quads[1].key, keyB);
  // repeated glyph (memo hit) resolves to the same cell with fresh geometry
  assert.equal(quads[2].x, 100 + 22 + 2);
  assert.equal(quads[2].key, keyA);
  assert.equal(quads[2].u0, ga.u0);
  assert.deepEqual(Object.keys(quads[0]).sort(), ['clipRect', 'color', 'h', 'u0', 'u1', 'v0', 'v1', 'w', 'x', 'y'].sort());
  // color arrays are independent per quad
  quads[0].color[0] = 0;
  assert.equal(quads[2].color[0], 0.2);
});

test('hotpath: emitGlyphQuads lookup memo invalidates on atlas mutation (clear, add, mid-emit add)', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64 });
  const font = { family: 'Sans', sizePx: 16 };
  const key = `Sans|400|normal|16|${97}`;
  atlas.addGlyph({ key, codePoint: 97, width: 8, height: 9, bearingX: 1, baselineY: 8, advancePx: 8 });
  const line = () => [{ baselineY: 10, glyphs: [{ codePoint: 97, x: 0 }] }];
  const first = emitGlyphQuads({ lines: line(), atlas, font });
  assert.equal(first.length, 1);
  assert.equal(first[0].w, 8);

  // clear + re-add a different cell under the same key: cached hit must be dropped.
  atlas.clear();
  atlas.addGlyph({ key, codePoint: 97, width: 12, height: 13, bearingX: 2, baselineY: 12, advancePx: 12 });
  const second = emitGlyphQuads({ lines: line(), atlas, font });
  assert.equal(second.length, 1);
  assert.equal(second[0].w, 12);
  assert.equal(second[0].x, 2);

  // A glyph missing on the first emit is found once added.
  const missingFont = { family: 'Sans', sizePx: 24 };
  const missingKey = `Sans|400|normal|24|${98}`;
  assert.equal(emitGlyphQuads({ lines: [{ baselineY: 10, glyphs: [{ codePoint: 98, x: 0 }] }], atlas, font: missingFont }).length, 0);
  atlas.addGlyph({ key: missingKey, codePoint: 98, width: 9, height: 9, bearingX: 1, baselineY: 8, advancePx: 9 });
  const nowFound = emitGlyphQuads({ lines: [{ baselineY: 10, glyphs: [{ codePoint: 98, x: 0 }] }], atlas, font: missingFont });
  assert.equal(nowFound.length, 1);
  assert.equal(nowFound[0].w, 9);

  // Mid-emit mutation via keyResolver: an explicit-key miss memoized earlier in
  // the same emit call must not survive a glyph added by the resolver.
  const midAtlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64 });
  let resolverCalls = 0;
  const keyResolver = () => {
    resolverCalls += 1;
    midAtlas.addGlyph({ key: 'late', width: 7, height: 7, bearingX: 1, baselineY: 6, advancePx: 7 });
    return 'other-missing';
  };
  const midQuads = emitGlyphQuads({
    lines: [{
      baselineY: 10,
      glyphs: [
        { key: 'late', x: 0 },
        { codePoint: 97, x: 10 },
        { key: 'late', x: 20 },
      ],
    }],
    atlas: midAtlas,
    keyResolver,
  });
  assert.equal(resolverCalls, 1);
  assert.equal(midQuads.length, 1);
  assert.equal(midQuads[0].key, 'late');
  assert.equal(midQuads[0].x, 20 + 1);
});

test('hotpath: emitGlyphQuads LRU touch semantics survive the lookup memo (eviction order)', () => {
  const atlas = createGlyphAtlas({ maxWidth: 20, maxHeight: 20, padding: 1, maxPages: 2, overflowPolicy: 'evict-lru' });
  const a = atlas.addGlyph({ key: 'A', width: 14, height: 14 });
  const b = atlas.addGlyph({ key: 'B', width: 14, height: 14 });
  assert.ok(a && b);
  assert.equal(a.pageIndex, 0);
  assert.equal(b.pageIndex, 1);
  // Emitting A touches its page after B was added: page 1 (B) becomes the LRU victim.
  const quads = emitGlyphQuads({ lines: [{ baselineY: 10, glyphs: [{ key: 'A', x: 0 }, { key: 'A', x: 15 }] }], atlas });
  assert.equal(quads.length, 2);
  const c = atlas.addGlyph({ key: 'C', width: 14, height: 14 });
  assert.ok(c);
  assert.equal(atlas.hasGlyph('A'), true);
  assert.equal(atlas.hasGlyph('B'), false);
  assert.equal(atlas.hasGlyph('C'), true);
});

test('hotpath: emitGlyphQuads fallback fonts, four-phase keys and foreign atlases stay exact', () => {
  const atlas = createGlyphAtlas({ maxWidth: 256, maxHeight: 256 });
  // Primary missing, fallback present.
  atlas.addGlyph({ key: 'Fallback|400|normal|16|65', codePoint: 65, width: 11, height: 12, bearingX: 1, baselineY: 10, advancePx: 11 });
  const viaFallback = emitGlyphQuads({
    lines: [{ baselineY: 10, glyphs: [{ codePoint: 65, x: 0 }] }],
    atlas,
    font: { family: 'Primary', sizePx: 16 },
    fallbackFonts: ['', { family: 'Missing' }, 'Fallback'],
  });
  assert.equal(viaFallback.length, 1);
  assert.equal(viaFallback[0].w, 11);

  // Four-phase keys: glyphs at different pen phases pick their own baked cell.
  const phaseFont = { family: 'Phase', sizePx: 16 };
  for (const phase of [0, 1, 2, 3]) {
    atlas.addGlyph({
      key: `Phase|400|normal|16|65|p${phase}`,
      codePoint: 65,
      width: 10 + phase,
      height: 12,
      bearingX: 1,
      baselineY: 10,
      advancePx: 10,
    });
  }
  const phased = emitGlyphQuads({
    lines: [{
      baselineY: 10,
      glyphs: [
        { codePoint: 65, x: 0.25 },
        { codePoint: 65, x: 0.5 },
        { codePoint: 65, x: 0.75 },
        { codePoint: 65, x: 1.0 },
      ],
    }],
    atlas,
    font: phaseFont,
    phases: 4,
  });
  assert.deepEqual(phased.map((q) => q.w), [11, 12, 13, 10]);

  // Foreign atlas mock (getGlyph only, no internal hook) keeps the public path.
  const fakeAtlas = {
    getGlyph(key) {
      if (key !== 'mock-key') return null;
      return {
        pageIndex: 0, x: 4, y: 6, u0: 0.1, v0: 0.2, u1: 0.3, v1: 0.4, width: 9, height: 10,
        key: 'mock-key', penOffsetX: 1, baselineY: 8,
      };
    },
  };
  const foreign = emitGlyphQuads({
    lines: [{ baselineY: 20, glyphs: [{ key: 'mock-key', x: 5 }, { key: 'mock-key', x: 15 }] }],
    atlas: fakeAtlas,
    originX: 3,
    originY: 7,
  });
  assert.equal(foreign.length, 2);
  assert.equal(foreign[0].x, 3 + 5 + 1);
  assert.equal(foreign[0].y, 7 + 20 - 8);
  assert.equal(foreign[0].w, 9);
  assert.equal(foreign[0].pageIndex, 0);
  assert.equal(foreign[0].key, 'mock-key');
  assert.equal(foreign[1].x, 3 + 15 + 1);
});

// ---------- font-asset lookup memos ----------

test('hotpath: font-asset lookup memos match binary search and invalidate on table swap', () => {
  const asset = {
    codePoints: [32, 65, 0x4e2d, 0x1f600],
    advances: [4, 10, 16, 20],
    kernPairs: [
      { left: 65, right: 86, value: -2 },
      { left: 65, right: 87, value: -1 },
      { left: 0x4e2d, right: 65, value: 3 },
    ],
  };
  for (const cp of [32, 65, 86, 0x4e2d, 0x1f600, 0x10ffff]) {
    const idx = asset.codePoints.indexOf(cp);
    const expected = idx >= 0 ? asset.advances[idx] : undefined;
    assert.equal(advanceForCodePoint(asset, cp), expected, `advance ${cp} first`);
    assert.equal(advanceForCodePoint(asset, cp), expected, `advance ${cp} memo hit`);
  }
  assert.equal(advanceForCodePoint(asset, 65.5), undefined);
  assert.equal(advanceForCodePoint(asset, 'A'), undefined);

  assert.equal(kernForPair(asset, 65, 86), -2);
  assert.equal(kernForPair(asset, 65, 87), -1);
  assert.equal(kernForPair(asset, 65, 88), 0);
  assert.equal(kernForPair(asset, 65, 86), -2);
  const tupleAsset = { kernPairs: [[65, 86, -2], [65, 87, -1], [0x4e2d, 65, 3]] };
  assert.equal(kernForPair(tupleAsset, 65, 86), -2);
  assert.equal(kernForPair(tupleAsset, 65, 87), -1);
  assert.equal(kernForPair(tupleAsset, 0x4e2d, 65), 3);
  assert.equal(kernForPair(tupleAsset, 66, 65), 0);
  assert.equal(kernForPair(tupleAsset, 65, 86), -2);

  // Swapping the parallel arrays invalidates the advance memo.
  asset.codePoints = [65];
  asset.advances = [7];
  assert.equal(advanceForCodePoint(asset, 65), 7);
  assert.equal(advanceForCodePoint(asset, 32), undefined);
  // Replacing the kern table invalidates the kern memo.
  tupleAsset.kernPairs = [{ left: 65, right: 86, value: 5 }];
  assert.equal(kernForPair(tupleAsset, 65, 86), 5);
  assert.equal(kernForPair(tupleAsset, 65, 87), 0);

  // Intervals (object and tuple forms) with a length change invalidating the memo.
  const objIntervals = [{ start: 0x30, end: 0x39 }, { start: 0x41, end: 0x5a }];
  assert.equal(codePointInIntervals(objIntervals, 0x35), true);
  assert.equal(codePointInIntervals(objIntervals, 0x62), false);
  assert.equal(codePointInIntervals(objIntervals, 0x35), true);
  objIntervals.push({ start: 0x61, end: 0x7a });
  assert.equal(codePointInIntervals(objIntervals, 0x62), true);
  assert.equal(codePointInIntervals(objIntervals, 0x7b), false);
  const tupleIntervals = [[0x30, 0x39], [0x41, 0x5a]];
  assert.equal(codePointInIntervals(tupleIntervals, 0x41), true);
  assert.equal(codePointInIntervals(tupleIntervals, 0x40), false);
  assert.equal(codePointInIntervals(tupleIntervals, 0x41), true);
});

// ---------- font-shaper resolution / provider caches ----------

test('hotpath: shaper _resolveFace cache is value-keyed and invalidates on openFace/dispose', () => {
  const shaper = new AirFontShaper(makeMockShaperExports());
  shaper.openFace(new Uint8Array(16), { family: 'Alpha', sizePx: 16, weight: 400, style: 'normal' });
  shaper.openFace(new Uint8Array(16), { family: 'Alpha', sizePx: 16, weight: 700, style: 'italic' });
  shaper.openFace(new Uint8Array(16), { family: 'FallbackFam', sizePx: 16, weight: 700, style: 'normal' });

  // Fallback resolution is cached, and opening the primary family later must win.
  const before = shaper.getMetrics({ family: 'Gamma', fallbackFamilies: 'FallbackFam', sizePx: 16 });
  assert.equal(before.weight, 700);
  assert.equal(before.sizePx, 16);
  shaper.openFace(new Uint8Array(16), { family: 'Gamma', sizePx: 16, weight: 400, style: 'normal' });
  const after = shaper.getMetrics({ family: 'Gamma', fallbackFamilies: 'FallbackFam', sizePx: 16 });
  assert.equal(after.weight, 400);

  // Descriptor values (size, weight, style) stay part of the resolution key.
  assert.equal(shaper.getMetrics({ family: 'Alpha', sizePx: 16, weight: 400, style: 'normal' }).weight, 400);
  assert.equal(shaper.getMetrics({ family: 'Alpha', sizePx: 16, weight: 700, style: 'italic' }).weight, 700);
  assert.equal(shaper.getMetrics({ family: 'Alpha', sizePx: 16, weight: 700, style: 'italic' }).style, 'italic');
  assert.equal(shaper.getMetrics({ family: 'Alpha', sizePx: 32, weight: 400, style: 'normal' }).sizePx, 32);
  assert.equal(shaper.getMetrics({ family: 'Alpha', sizePx: 16, weight: 400, style: 'normal' }).sizePx, 16);
  assert.equal(shaper.getAdvance({ family: 'Alpha', sizePx: 16, weight: 700, style: 'italic' }, 65), 12);
  assert.equal(shaper.getAdvance({ family: 'Alpha', sizePx: 16, weight: 400, style: 'normal' }, 65), 12);

  // Per-call variations bypass the static resolution memo (keys stay distinct).
  const v900 = shaper.getMetrics({ family: 'Alpha', sizePx: 16, variations: [{ tag: 'wght', value: 900 }] });
  const v400 = shaper.getMetrics({ family: 'Alpha', sizePx: 16, variations: [{ tag: 'wght', value: 400 }] });
  assert.equal(v900.variationKey, 'wght=900');
  assert.equal(v400.variationKey, 'wght=400');
  assert.deepEqual(v900.variations, [{ tag: 'wght', value: 900 }]);

  shaper.dispose();
  assert.throws(() => shaper.getMetrics({ family: 'Alpha', sizePx: 16 }), (e) => e.code === FONT_SHAPER_ERROR.DISPOSED);
});

test('hotpath: toMetricsProvider memoizes targets per face bag but honors mutations and defaults', () => {
  const shaper = new AirFontShaper(makeMockShaperExports());
  shaper.openFace(new Uint8Array(16), { family: 'ChainA', sizePx: 16, weight: 500 });
  shaper.openFace(new Uint8Array(16), { family: 'ChainB', sizePx: 16, weight: 600 });
  shaper.openFace(new Uint8Array(16), { family: 'ChainC', sizePx: 16, weight: 700 });

  const provider = shaper.toMetricsProvider();
  const face = { family: 'Missing', fallbackFamilies: ['ChainA', 'ChainB'], sizePx: 16 };
  assert.equal(provider.getMetrics(face).weight, 500);
  assert.equal(provider.getMetrics(face).weight, 500);
  // Mutating the same face bag invalidates the cached target.
  face.fallbackFamilies = ['ChainB', 'ChainA'];
  assert.equal(provider.getMetrics(face).weight, 600);
  face.sizePx = 32;
  assert.equal(provider.getMetrics(face).sizePx, 32);
  assert.equal(provider.getAdvance(face, 65), 12);

  // Default chain merges caller chain first, then configured defaults.
  const withDefaults = shaper.toMetricsProvider({ family: 'Missing2', fallbackFamilies: ['ChainC'], sizePx: 16 });
  const callerFace = { family: 'Missing2', fallbackFamilies: ['ChainA'], sizePx: 16 };
  assert.equal(withDefaults.getMetrics(callerFace).weight, 500);
  assert.equal(withDefaults.getMetrics({ family: 'Missing2', fallbackFamilies: ['Missing3'], sizePx: 16 }).weight, 700);

  // No-face default target is built once and stays correct across calls.
  const defaulted = shaper.toMetricsProvider({ family: 'ChainA', sizePx: 20 });
  assert.equal(defaulted.getMetrics(undefined).family, 'ChainA');
  assert.equal(defaulted.getMetrics(undefined).sizePx, 20);
  assert.equal(defaulted.getMetrics(null).sizePx, 20);
  assert.equal(defaulted.getAdvance(undefined, 65), 12);
  assert.equal(defaulted.getKern(undefined, 65, 86), 0);
});

test('hotpath: provider memos honor in-place mutation of fallback-chain arrays (P2-1 regression)', () => {
  const shaper = new AirFontShaper(makeMockShaperExports());
  shaper.openFace(new Uint8Array(16), { family: 'ChainA', sizePx: 16, weight: 500 });
  shaper.openFace(new Uint8Array(16), { family: 'ChainB', sizePx: 16, weight: 600 });
  shaper.openFace(new Uint8Array(16), { family: 'ChainC', sizePx: 16, weight: 700 });

  // toMetricsProvider target memo: same-reference element writes and pushes
  // on fallbacks / familyList / fallbackFamilies must re-resolve, matching
  // the base behavior where the target was rebuilt on every call.
  const provider = shaper.toMetricsProvider();
  const face = { family: 'Missing', fallbacks: ['ChainA'], sizePx: 16 };
  assert.equal(provider.getMetrics(face).weight, 500);
  face.fallbacks[0] = 'ChainB';
  assert.equal(provider.getMetrics(face).weight, 600);
  face.fallbacks.push('ChainC');
  face.fallbacks[0] = 'Missing2';
  assert.equal(provider.getMetrics(face).weight, 700);
  face.fallbacks.length = 0;
  face.familyList = ['ChainA'];
  assert.equal(provider.getMetrics(face).weight, 500);
  face.familyList[0] = 'ChainB';
  assert.equal(provider.getMetrics(face).weight, 600);
  face.familyList.push('ChainC');
  face.familyList[0] = 'Missing';
  assert.equal(provider.getMetrics(face).weight, 700);
  const ff = { family: 'Missing', fallbackFamilies: ['ChainA'], sizePx: 16 };
  assert.equal(provider.getMetrics(ff).weight, 500);
  ff.fallbackFamilies[0] = 'ChainB';
  assert.equal(provider.getMetrics(ff).weight, 600);

  // toFallbackMetricsProvider record-entry memo: same in-place writes on
  // fallbacks / familyList must re-resolve the chain instead of reusing it.
  const fbProvider = shaper.toFallbackMetricsProvider({
    coverage: { hasCodePoint: (_descriptor, cp) => cp === 65 },
  });
  const fbFace = { family: 'Missing', fallbacks: ['ChainA'], sizePx: 16 };
  assert.equal(fbProvider.getMetrics(fbFace).family, 'ChainA');
  fbFace.fallbacks[0] = 'ChainB';
  assert.equal(fbProvider.getMetrics(fbFace).family, 'ChainB');
  const fbList = { family: 'Missing', familyList: ['ChainA'], sizePx: 16 };
  assert.equal(fbProvider.getMetrics(fbList).family, 'ChainA');
  fbList.familyList.push('ChainB');
  fbList.familyList[0] = 'Missing';
  assert.equal(fbProvider.getMetrics(fbList).family, 'ChainB');
});

test('hotpath: provider target memo honors defaults-chain mutation and fingerprint delimiters (P2-1 residual)', () => {
  const shaper = new AirFontShaper(makeMockShaperExports());
  shaper.openFace(new Uint8Array(16), { family: 'ChainA', sizePx: 16, weight: 500 });
  shaper.openFace(new Uint8Array(16), { family: 'ChainB', sizePx: 16, weight: 600 });
  shaper.openFace(new Uint8Array(16), { family: 'ChainC', sizePx: 16, weight: 700 });

  // The defaults fallback chain is merged by computeTarget on every call in
  // the base code, so in-place mutation of the defaults array passed at
  // construction must re-resolve a memoized per-face target.
  const defaults = { fallbackFamilies: ['ChainA'] };
  const provider = shaper.toMetricsProvider(defaults);
  const face = { family: 'Missing', sizePx: 16 };
  assert.equal(provider.getMetrics(face).weight, 500);
  defaults.fallbackFamilies[0] = 'ChainB';
  assert.equal(provider.getMetrics(face).weight, 600);
  defaults.fallbackFamilies.push('ChainC');
  defaults.fallbackFamilies[0] = 'Missing2';
  assert.equal(provider.getMetrics(face).weight, 700);
  defaults.fallbackFamilies.length = 0;
  assert.throws(
    () => provider.getMetrics(face),
    (e) => e.code === FONT_SHAPER_ERROR.FACE_NOT_FOUND,
  );
  defaults.fallbackFamilies.push('ChainA');
  assert.equal(provider.getMetrics(face).weight, 500);

  // String-level defaults (fallbackFamily) mutate by reassignment on the
  // defaults bag after construction.
  const strDefaults = { fallbackFamily: 'ChainA' };
  const strProvider = shaper.toMetricsProvider(strDefaults);
  const strFace = { family: 'Missing', sizePx: 16 };
  assert.equal(strProvider.getMetrics(strFace).weight, 500);
  strDefaults.fallbackFamily = 'ChainB';
  assert.equal(strProvider.getMetrics(strFace).weight, 600);

  // Length-prefixed fingerprint: an element embedding the old \x00 delimiter
  // plus a forged index segment must not alias a multi-element chain. The
  // forged single-name chain resolves to no registered face (FACE_NOT_FOUND),
  // exactly like the base code with no memo.
  const plain = shaper.toMetricsProvider();
  const crafted = { family: 'Missing', fallbacks: ['ChainA', 'ChainB'], sizePx: 16 };
  assert.equal(plain.getMetrics(crafted).weight, 500);
  crafted.fallbacks = ['ChainA\x001:string:ChainB'];
  assert.throws(
    () => plain.getMetrics(crafted),
    (e) => e.code === FONT_SHAPER_ERROR.FACE_NOT_FOUND,
  );
  const craftedFb = shaper.toFallbackMetricsProvider({
    coverage: { hasCodePoint: (_descriptor, cp) => cp === 65 },
    autoChain: false,
  });
  const craftedFace = { family: 'Missing', fallbacks: ['ChainA', 'ChainB'], sizePx: 16 };
  assert.equal(craftedFb.getMetrics(craftedFace).family, 'ChainA');
  craftedFace.fallbacks = ['ChainA\x001:string:ChainB'];
  assert.equal(craftedFace.fallbacks.length, 1);
  assert.throws(
    () => craftedFb.getMetrics(craftedFace),
    (e) => e.code === FONT_SHAPER_ERROR.FACE_NOT_FOUND,
  );
});

test('hotpath: provider memos honor object-descriptor chain in-place mutation (P2-1 object chains)', () => {
  const shaper = new AirFontShaper(makeMockShaperExports());
  shaper.openFace(new Uint8Array(16), { family: 'ChainA', sizePx: 16, weight: 500 });
  shaper.openFace(new Uint8Array(16), { family: 'ChainB', sizePx: 16, weight: 600 });

  // Object-valued chain fields are a supported fallbackFamilyList shape
  // ({family:...}, {families:[...]}, ...). Mutating the descriptor's own
  // properties in place (same object reference) must miss both provider
  // memos and re-resolve, exactly like the pre-memo base code.
  const plain = shaper.toMetricsProvider();
  const descFace = { family: 'Missing', fallbacks: { family: 'ChainA' }, sizePx: 16 };
  assert.equal(plain.getMetrics(descFace).weight, 500);
  descFace.fallbacks.family = 'ChainB';
  assert.equal(plain.getMetrics(descFace).weight, 600);
  assert.equal(plain.getMetrics(descFace).weight, 600);

  const arrDescFace = { family: 'Missing', fallbacks: { families: ['ChainA'] }, sizePx: 16 };
  assert.equal(plain.getMetrics(arrDescFace).weight, 500);
  arrDescFace.fallbacks.families[0] = 'ChainB';
  assert.equal(plain.getMetrics(arrDescFace).weight, 600);

  const listDescFace = { family: 'Missing', familyList: { families: ['ChainA'] }, sizePx: 16 };
  assert.equal(plain.getMetrics(listDescFace).weight, 500);
  listDescFace.familyList.families.push('ChainB');
  listDescFace.familyList.families[0] = 'Missing2';
  assert.equal(plain.getMetrics(listDescFace).weight, 600);

  // Defaults chain merged by computeTarget: object descriptor mutation on
  // the defaults bag must re-resolve the memoized per-face target.
  const defaults = { fallbackFamilies: { family: 'ChainA' } };
  const defaulted = shaper.toMetricsProvider(defaults);
  const plainFace = { family: 'Missing', sizePx: 16 };
  assert.equal(defaulted.getMetrics(plainFace).weight, 500);
  defaults.fallbackFamilies.family = 'ChainB';
  assert.equal(defaulted.getMetrics(plainFace).weight, 600);

  const arrDefaults = { fallbacks: { families: ['ChainA'] } };
  const arrDefaulted = shaper.toMetricsProvider(arrDefaults);
  const arrPlainFace = { family: 'Missing', sizePx: 16 };
  assert.equal(arrDefaulted.getMetrics(arrPlainFace).weight, 500);
  arrDefaults.fallbacks.families[0] = 'ChainB';
  assert.equal(arrDefaulted.getMetrics(arrPlainFace).weight, 600);

  // Fallback provider record-entry memo: same object-chain mutation
  // contract (autoChain:false so the registered-face chain cannot mask it).
  const fb = shaper.toFallbackMetricsProvider({
    coverage: { hasCodePoint: (_descriptor, cp) => cp === 65 },
    autoChain: false,
  });
  const fbDescFace = { family: 'Missing', fallbacks: { family: 'ChainA' }, sizePx: 16 };
  assert.equal(fb.getMetrics(fbDescFace).family, 'ChainA');
  fbDescFace.fallbacks.family = 'ChainB';
  assert.equal(fb.getMetrics(fbDescFace).family, 'ChainB');
  assert.equal(fb.getMetrics(fbDescFace).family, 'ChainB');

  const fbArrFace = { family: 'Missing', fallbackFamilies: { families: ['ChainA'] }, sizePx: 16 };
  assert.equal(fb.getMetrics(fbArrFace).family, 'ChainA');
  fbArrFace.fallbackFamilies.families[0] = 'ChainB';
  assert.equal(fb.getMetrics(fbArrFace).family, 'ChainB');
});

test('hotpath: toFallbackMetricsProvider caches chain/resolution/descriptors and invalidates correctly', () => {
  const shaper = new AirFontShaper(makeMockShaperExports());
  shaper.openFace(new Uint8Array(16), { family: 'Latin', sizePx: 16 });
  shaper.openFace(new Uint8Array(16), { family: 'CJK', sizePx: 16 });

  const seen = [];
  let extraCovered = false;
  const coverage = {
    hasCodePoint(descriptor, cp) {
      seen.push([descriptor.family, descriptor.sizePx, cp]);
      if (descriptor.family === 'CJK' && cp === 0x4e2d) return true;
      if (descriptor.family === 'Extra' && cp === 0x41) return extraCovered;
      return false;
    },
  };
  const provider = shaper.toFallbackMetricsProvider({ coverage });
  const face = { family: 'Latin', sizePx: 16 };
  const first = provider.resolveForCodePoint(face, 0x4e2d);
  assert.equal(first.face.family, 'CJK');
  assert.equal(first.covered, true);
  assert.ok(first.fontId.startsWith('CJK|'));
  assert.ok(seen.some(([family, sizePx, cp]) => family === 'CJK' && sizePx === 16 && cp === 0x4e2d));
  const seenAfterFirst = seen.length;

  // Same face bag + cp: resolution is memoized (coverage not re-queried).
  const second = provider.resolveForCodePoint(face, 0x4e2d);
  assert.equal(second.face.family, 'CJK');
  assert.equal(seen.length, seenAfterFirst);

  // Mutating the face size invalidates the cached descriptors/entry.
  face.sizePx = 24;
  const sized = provider.resolveForCodePoint(face, 0x4e2d);
  assert.equal(sized.face.family, 'CJK');
  assert.ok(seen.some(([family, sizePx]) => family === 'CJK' && sizePx === 24));

  // Opening a new face after the provider was built is visible (autoChain + epoch).
  extraCovered = true;
  shaper.openFace(new Uint8Array(16), { family: 'Extra', sizePx: 16 });
  const routed = provider.resolveForCodePoint(face, 0x41);
  assert.equal(routed.face.family, 'Extra');
  assert.equal(routed.covered, true);

  // Standard provider methods keep working through the cached descriptors.
  assert.equal(provider.getAdvance({ family: 'Latin', sizePx: 16 }, 65), 12);
  assert.equal(provider.getKern({ family: 'Latin', sizePx: 16 }, 65, 86), 0);
  assert.equal(provider.getMetrics({ family: 'Latin', sizePx: 16 }).family, 'Latin');
  const chain = provider.resolveChainFaces({ family: 'Latin', sizePx: 16 });
  assert.ok(chain.length >= 3);
  assert.equal(chain[0].fontId, provider.resolveForCodePoint({ family: 'Latin', sizePx: 16 }, 0x62).fontId);

  // mustCover still throws for uncovered code points.
  const strict = shaper.toFallbackMetricsProvider({ coverage, mustCover: true });
  assert.throws(
    () => strict.getAdvance({ family: 'Latin', sizePx: 16 }, 0x61),
    (e) => e.code === FONT_SHAPER_ERROR.FACE_NOT_FOUND,
  );
});
