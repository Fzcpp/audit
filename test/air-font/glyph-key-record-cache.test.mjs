import test from 'node:test';
import assert from 'node:assert/strict';

import * as glyphAtlasModule from '../../src/air-font/glyph-atlas.mjs';
import { createGlyphAtlas, emitGlyphQuads } from '../../src/air-font/glyph-atlas.mjs';

const BASELINE_EXPORT_KEYS = [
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

function cacheStatsOf(atlas) {
  return atlas._glyphKeyCacheStats();
}

const FONT_A = Object.freeze({ family: 'DengXian', weight: 400, style: 'normal', sizePx: 16 });
const FONT_B = Object.freeze({ family: 'DengXian', weight: 400, style: 'normal', sizePx: 20 });
const FONT_C = Object.freeze({ family: 'SimSun', weight: 700, style: 'normal', sizePx: 16 });

function keyOf(font, cp) {
  return `${font.family}|${font.weight}|${font.style}|${font.sizePx}|${cp}`;
}

function addFontGlyph(atlas, font, cp, opts = {}) {
  const width = opts.width ?? 10;
  const height = opts.height ?? 12;
  return atlas.addGlyph({
    key: keyOf(font, cp),
    codePoint: cp,
    width,
    height,
    bearingX: opts.bearingX ?? 1,
    baselineY: opts.baselineY ?? (height - 2),
    advancePx: opts.advancePx ?? (width + 1),
    data: opts.data,
  });
}

function linesOf(codes, baselineY = 20) {
  return [{
    baselineY,
    glyphs: codes.map((cp, i) => ({
      codePoint: cp,
      char: String.fromCodePoint(cp),
      x: i * 12,
    })),
  }];
}

function freshFont(base) {
  return { ...base, familyList: [base.family] };
}

test('GLYPHKEY repeated (fontKey, codePoint) lookups hit the bounded cache and stay deepEqual with fresh objects', () => {
  const atlas = createGlyphAtlas({ maxWidth: 128, maxHeight: 128, padding: 1 });
  addFontGlyph(atlas, FONT_A, 65, { width: 10, height: 12 });
  addFontGlyph(atlas, FONT_A, 66, { width: 8, height: 9 });
  const codes = [65, 66, 65, 66, 65, 66];
  const lines = linesOf(codes);
  const options = { lines, atlas, originX: 5, originY: 3, color: [0.5, 0.25, 1, 1], clipRect: [0, 0, 100, 100] };

  // First call populates the (fontKey, codePoint) cache; pass a fresh font descriptor each time
  // like runtime.mjs does so cache hits cannot depend on font object identity.
  const first = emitGlyphQuads({ ...options, font: freshFont(FONT_A) });
  assert.equal(first.length, codes.length);

  atlas._resetGlyphKeyCacheStats();
  for (let frame = 0; frame < 20; frame += 1) {
    const again = emitGlyphQuads({ ...options, font: freshFont(FONT_A) });
    assert.deepEqual(again, first, `frame ${frame} quads deepEqual first`);
    assert.notEqual(again[0], first[0], 'each emit returns fresh quad objects');
    assert.equal(Object.getOwnPropertySymbols(again[0]).length, 1);
    assert.equal(Object.getOwnPropertyDescriptor(again[0], Object.getOwnPropertySymbols(again[0])[0]).enumerable, false);
  }
  const stats = cacheStatsOf(atlas);
  assert.equal(stats.recordCacheMisses, 0, `steady-state frames must not re-resolve: ${JSON.stringify(stats)}`);
  assert.equal(stats.recordCacheHits, codes.length * 20, `every glyph lookup must hit the record cache: ${JSON.stringify(stats)}`);
  assert.equal(stats.planInternHits, 20, 'fresh font descriptors share the interned font key plan');
  // Per-instance observation hooks stay non-enumerable on the atlas API and
  // never leak into Object.keys(atlas).
  assert.equal(Object.keys(atlas).includes('_glyphKeyCacheStats'), false);
  assert.equal(Object.keys(atlas).includes('_resetGlyphKeyCacheStats'), false);
  assert.equal(Object.keys(atlas).includes('_pagesRef'), true);

  // Mutating returned quad fields / hidden metadata never poisons cached records.
  first[0].color[0] = 99;
  first[0].x = -12345;
  first[0].key = 'mutated-key';
  const afterMutate = emitGlyphQuads({ ...options, font: freshFont(FONT_A) });
  assert.notEqual(afterMutate[0].color[0], 99);
  assert.equal(afterMutate[0].x, 5 + 1);
  assert.equal(afterMutate[0].key, keyOf(FONT_A, 65));
});

test('GLYPHKEY different fonts, sizes, keyPrefixes and codePoints never cross-contaminate buckets', () => {
  const atlas = createGlyphAtlas({ maxWidth: 256, maxHeight: 256, padding: 2 });
  addFontGlyph(atlas, FONT_A, 65, { width: 10, height: 12 });
  addFontGlyph(atlas, FONT_B, 65, { width: 16, height: 20 });
  addFontGlyph(atlas, FONT_C, 65, { width: 14, height: 15 });
  addFontGlyph(atlas, FONT_A, 66, { width: 7, height: 8 });
  const prefixedFont = { family: 'AliasFam', keyPrefix: 'alias-key', weight: 400, style: 'normal', sizePx: 18 };
  atlas.addGlyph({ key: 'alias-key|65', codePoint: 65, width: 22, height: 24, bearingX: 2, baselineY: 20, advancePx: 23 });

  const lines = linesOf([65, 66]);
  const expectedByKey = (key) => atlas.getGlyph(key);
  for (let round = 0; round < 5; round += 1) {
    for (const font of [FONT_A, FONT_B, FONT_C, prefixedFont, FONT_A, FONT_B]) {
      const quads = emitGlyphQuads({ lines, atlas, font: freshFont(font) });
      const presentCps = font === FONT_A ? [65, 66] : [65];
      assert.equal(quads.length, presentCps.length, `round ${round} font ${font.family} size ${font.sizePx}`);
      for (let i = 0; i < presentCps.length; i += 1) {
        const cp = presentCps[i];
        const expectedKey = font.keyPrefix ? `${font.keyPrefix}|${cp}` : keyOf(font, cp);
        const info = expectedByKey(expectedKey);
        assert.equal(quads[i].key, expectedKey);
        assert.equal(quads[i].w, info.width);
        assert.equal(quads[i].h, info.height);
        assert.equal(quads[i].u0, info.u0);
        assert.equal(quads[i].u1, info.u1);
        assert.equal(quads[i].pageIndex, info.pageIndex);
      }
    }
  }
});

test('GLYPHKEY negative missing lookups are cached and invalidated when glyphs are added or aliases registered', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 1 });
  const font = { family: 'NegFont', weight: 400, style: 'normal', sizePx: 16 };
  const lines = linesOf([0x4e2d, 0x4e2d, 0x4e2d]);

  const miss0 = emitGlyphQuads({ lines, atlas, font: freshFont(font) });
  assert.deepEqual(miss0, []);
  const missPlaceholder = emitGlyphQuads({ lines: linesOf([0x4e2d]), atlas, font: freshFont(font), skipMissing: false });
  assert.equal(missPlaceholder.length, 1);
  assert.equal(missPlaceholder[0].missing, true);
  assert.equal(missPlaceholder[0].codePoint, 0x4e2d);

  atlas._resetGlyphKeyCacheStats();
  for (let i = 0; i < 10; i += 1) {
    assert.deepEqual(emitGlyphQuads({ lines, atlas, font: freshFont(font) }), []);
  }
  const negStats = cacheStatsOf(atlas);
  assert.equal(negStats.recordCacheHits, 30, 'negative hits must come from the cache');
  assert.equal(negStats.recordCacheMisses, 0, 'negative entries must not be recomputed while atlas is unchanged');

  // Adding the missing glyph invalidates the negative cache entry.
  addFontGlyph(atlas, font, 0x4e2d, { width: 13, height: 14, bearingX: 2, baselineY: 12 });
  const found = emitGlyphQuads({ lines, atlas, font: freshFont(font) });
  assert.equal(found.length, 3);
  assert.equal(found[0].w, 13);
  assert.equal(found[0].h, 14);

  // Alias resolution also invalidates cached misses (provisional key -> raster key).
  const font2 = { family: 'Plat', weight: 400, style: 'normal', sizePx: 16 };
  assert.equal(emitGlyphQuads({ lines: linesOf([97]), atlas, font: font2 }).length, 0);
  assert.equal(emitGlyphQuads({ lines: linesOf([97]), atlas, font: font2 }).length, 0);
  atlas.addGlyphFromPlatform(() => ({ width: 9, height: 10, key: 'raster|plat|97', advancePx: 10 }), 97, font2);
  const viaAlias = emitGlyphQuads({ lines: linesOf([97]), atlas, font: font2 });
  assert.equal(viaAlias.length, 1);
  assert.equal(viaAlias[0].key, 'raster|plat|97');
});

test('GLYPHKEY atlas pressure, page allocation and evict-lru never return stale slots or cross-assigned keys', () => {
  const atlas = createGlyphAtlas({ maxWidth: 32, maxHeight: 32, padding: 1, maxPages: 2, overflowPolicy: 'evict-lru' });
  const font = { family: 'Press', weight: 400, style: 'normal', sizePx: 16 };
  const keyA = keyOf(font, 97);
  const keyB = keyOf(font, 98);
  addFontGlyph(atlas, font, 97, { width: 20, height: 20, bearingX: 1, baselineY: 18 });
  addFontGlyph(atlas, font, 98, { width: 20, height: 20, bearingX: 1, baselineY: 18 });
  assert.equal(atlas.pageCount, 2);

  // Warm cache for A and B. Page 0 holds A, page 1 holds B.
  const warmA = emitGlyphQuads({ lines: linesOf([97]), atlas, font: freshFont(font) });
  const warmB = emitGlyphQuads({ lines: linesOf([98]), atlas, font: freshFont(font) });
  assert.equal(warmA.length, 1);
  assert.equal(warmB.length, 1);
  assert.equal(warmA[0].pageIndex, 0);
  assert.equal(warmB[0].pageIndex, 1);

  // Touch B so page 1 becomes most-recently-used and page 0 (A) becomes the LRU eviction victim.
  assert.equal(atlas.hasGlyph(keyB), true);
  atlas.addGlyph({ key: keyOf(font, 99), codePoint: 99, width: 20, height: 20, bearingX: 1, baselineY: 18 });
  assert.equal(atlas.getGlyph(keyA), null, 'page 0 glyph A must be evicted');
  assert.equal(atlas.pageCount, 2, 'eviction reuses an existing page rather than growing past maxPages');

  // Old key A must miss even though page 0 was refilled by another glyph on the same pageIndex.
  const afterEvictA = emitGlyphQuads({ lines: linesOf([97]), atlas, font: freshFont(font), skipMissing: false });
  assert.equal(afterEvictA.length, 1);
  assert.equal(afterEvictA[0].missing, true);
  assert.equal(afterEvictA[0].w, 0);

  // New glyph C shares pageIndex 0 with previously evicted A: C resolves C, A still misses.
  const keyC = keyOf(font, 99);
  const qC = emitGlyphQuads({ lines: linesOf([99]), atlas, font: freshFont(font) });
  assert.equal(qC.length, 1);
  assert.equal(qC[0].key, keyC);
  assert.equal(qC[0].pageIndex, 0);
  assert.equal(qC[0].w, 20);
  assert.deepEqual(emitGlyphQuads({ lines: linesOf([97]), atlas, font: freshFont(font) }), []);

  // Multi-page growth without eviction keeps distinct pageIndex values exact across cache hits.
  const multi = createGlyphAtlas({ maxWidth: 32, maxHeight: 32, padding: 1, maxPages: 8, overflowPolicy: 'fail' });
  for (let cp = 65; cp < 73; cp += 1) {
    addFontGlyph(multi, FONT_A, cp, { width: 22, height: 22 });
  }
  assert.ok(multi.pageCount >= 2);
  const cps = [65, 67, 69, 71, 72];
  const m1 = emitGlyphQuads({ lines: linesOf(cps), atlas: multi, font: freshFont(FONT_A) });
  for (let frame = 0; frame < 5; frame += 1) {
    assert.deepEqual(emitGlyphQuads({ lines: linesOf(cps), atlas: multi, font: freshFont(FONT_A) }), m1);
  }
  for (const q of m1) {
    const info = multi.getGlyph(q.key);
    assert.equal(q.pageIndex, info.pageIndex);
    assert.equal(q.u0, info.u0);
    assert.equal(q.v0, info.v0);
  }
});

test('GLYPHKEY clear() and re-population with identical keys never return stale records', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 1 });
  addFontGlyph(atlas, FONT_A, 97, { width: 8, height: 9, bearingX: 1, baselineY: 8 });
  const first = emitGlyphQuads({ lines: linesOf([97]), atlas, font: freshFont(FONT_A) });
  assert.equal(first[0].w, 8);
  assert.equal(emitGlyphQuads({ lines: linesOf([97]), atlas, font: freshFont(FONT_A) })[0].w, 8);

  atlas.clear();
  assert.deepEqual(emitGlyphQuads({ lines: linesOf([97]), atlas, font: freshFont(FONT_A) }), []);

  addFontGlyph(atlas, FONT_A, 97, { width: 15, height: 16, bearingX: 4, baselineY: 14, advancePx: 18 });
  const after = emitGlyphQuads({ lines: linesOf([97]), atlas, font: freshFont(FONT_A), originX: 10, originY: 20 });
  assert.equal(after.length, 1);
  assert.equal(after[0].w, 15);
  assert.equal(after[0].h, 16);
  assert.equal(after[0].x, 14);
  assert.equal(after[0].y, 20 + 20 - 14);
  assert.equal(after[0].key, keyOf(FONT_A, 97));
});

test('GLYPHKEY caches are bounded: bucket count, per-bucket entries and font-plan intern limits hold', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 1 });
  atlas._resetGlyphKeyCacheStats();

  // 1) Outer fontKey bucket bound (8 buckets): use 14 distinct font keys.
  const fonts = [];
  for (let i = 0; i < 14; i += 1) {
    const f = { family: `BoundF${i}`, weight: 400, style: 'normal', sizePx: 16 };
    fonts.push(f);
    addFontGlyph(atlas, f, 65, { width: 6 + i, height: 8 });
  }
  for (let round = 0; round < 2; round += 1) {
    for (let i = 0; i < fonts.length; i += 1) {
      const q = emitGlyphQuads({ lines: linesOf([65]), atlas, font: fonts[i] });
      assert.equal(q.length, 1);
      assert.equal(q[0].key, keyOf(fonts[i], 65));
      assert.equal(q[0].w, 6 + i, `round ${round} font ${i} exact width after bucket eviction`);
    }
  }
  assert.ok(cacheStatsOf(atlas).bucketEvictions >= 12, 'oldest fontKey buckets are evicted past 8 buckets');

  // 2) Inner per-bucket entry bound (8192 entries): miss-heavy codePoint sweep.
  atlas._resetGlyphKeyCacheStats();
  const sweepFont = { family: 'Sweep', weight: 400, style: 'normal', sizePx: 16 };
  const batchLines = (start) => [{
    baselineY: 10,
    glyphs: Array.from({ length: 1000 }, (_, i) => ({ codePoint: 0x20000 + start + i, x: i })),
  }];
  for (let b = 0; b < 9; b += 1) {
    const out = emitGlyphQuads({ lines: batchLines(b * 1000), atlas, font: sweepFont });
    assert.deepEqual(out, []);
  }
  assert.ok(cacheStatsOf(atlas).entryEvictions >= 1, 'bucket entries are cleared past 8192 entries');

  // 3) Font key plan intern bound (64 plans).
  for (let i = 0; i < 80; i += 1) {
    emitGlyphQuads({ lines: linesOf([65]), atlas, font: { family: `PlanIntern${i}`, sizePx: 16 } });
  }
  assert.ok(cacheStatsOf(atlas).planInternSize <= 64, `plan intern bounded: ${cacheStatsOf(atlas).planInternSize}`);

  // 4) Counters are per-instance: a second atlas starts at zero regardless of the first.
  const other = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 1 });
  assert.deepEqual(cacheStatsOf(other), {
    planInternHits: 0,
    planInternMisses: 0,
    planInternSize: cacheStatsOf(atlas).planInternSize,
    recordCacheHits: 0,
    recordCacheMisses: 0,
    bucketEvictions: 0,
    entryEvictions: 0,
  });
});

test('GLYPHKEY module export surface stays at the baseline 13 keys (no new public exports)', () => {
  assert.deepEqual(Object.keys(glyphAtlasModule).sort(), BASELINE_EXPORT_KEYS);
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 1 });
  assert.equal(typeof atlas._glyphKeyCacheStats, 'function');
  assert.equal(typeof atlas._resetGlyphKeyCacheStats, 'function');
  for (const hook of ['_glyphKeyCacheStats', '_resetGlyphKeyCacheStats']) {
    const desc = Object.getOwnPropertyDescriptor(atlas, hook);
    assert.equal(desc.enumerable, false, `${hook} stays non-enumerable`);
    assert.equal(desc.configurable, true);
    assert.equal(desc.writable, true);
  }
  assert.equal(Object.keys(atlas).includes('_glyphKeyCacheStats'), false);
  assert.equal(JSON.stringify(atlas).includes('_glyphKeyCacheStats'), false);
});

test('GLYPHKEY emit with font cache path matches keyResolver and foreign-atlas getGlyph paths byte for byte', () => {
  const atlas = createGlyphAtlas({ maxWidth: 128, maxHeight: 128, padding: 1 });
  addFontGlyph(atlas, FONT_A, 65, { width: 10, height: 12, bearingX: 2, baselineY: 10 });
  addFontGlyph(atlas, FONT_A, 66, { width: 7, height: 8, bearingX: 1, baselineY: 7 });
  const lines = linesOf([65, 66, 65]);

  const viaFont1 = emitGlyphQuads({ lines, atlas, font: freshFont(FONT_A), originX: 3, originY: 4 });
  const viaFont2 = emitGlyphQuads({ lines, atlas, font: freshFont(FONT_A), originX: 3, originY: 4 });
  const viaResolver = emitGlyphQuads({
    lines,
    atlas,
    font: freshFont(FONT_A),
    originX: 3,
    originY: 4,
    keyResolver: (g) => keyOf(FONT_A, g.codePoint),
  });
  const viaExplicitKey = emitGlyphQuads({
    lines: [{ baselineY: 20, glyphs: lines[0].glyphs.map((g) => ({ ...g, key: keyOf(FONT_A, g.codePoint) })) }],
    atlas,
    originX: 3,
    originY: 4,
  });

  assert.deepEqual(viaFont2, viaFont1);
  assert.deepEqual(viaResolver, viaFont1);
  assert.deepEqual(viaExplicitKey, viaFont1);
  assert.deepEqual(Object.keys(viaFont1[0]), ['x', 'y', 'w', 'h', 'u0', 'v0', 'u1', 'v1', 'color', 'clipRect']);
});
