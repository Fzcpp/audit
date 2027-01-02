import test from 'node:test';
import assert from 'node:assert/strict';

import { createGlyphAtlas, emitGlyphQuads } from '../../src/air-font/glyph-atlas.mjs';

// Independent naive reference emitter: resolves every glyph through the public
// getGlyph contract (one candidate at a time, no plan cache, no record cache,
// no fast record path) and rebuilds every quad field from scratch.
function refFontSpec(font) {
  const rawFamily = font.family ?? font.fontFamily ?? 'font';
  let familyText = '';
  if (typeof rawFamily === 'string') familyText = rawFamily.trim();
  else if (typeof rawFamily === 'number' || typeof rawFamily === 'boolean' || typeof rawFamily === 'bigint') familyText = String(rawFamily).trim();
  const family = familyText || 'font';
  let weight;
  if (typeof font.weight === 'string') {
    const w = font.weight.trim().toLowerCase();
    weight = w === 'normal' ? 400 : (w === 'bold' ? 700 : (Number.isFinite(Number(w)) && Number(w) > 0 ? Number(w) : 400));
  } else {
    const n = Number(font.weight);
    weight = Number.isFinite(n) && n > 0 ? n : 400;
  }
  const style = typeof font.style === 'string' && font.style.trim()
    ? font.style.trim().toLowerCase().split(/\s+/)[0]
    : 'normal';
  const rawSize = font.sizePx !== undefined ? font.sizePx : font.fontSizePx;
  const sizeNum = rawSize === undefined ? 16 : Number(rawSize);
  const sizePx = Number.isFinite(sizeNum) && sizeNum > 0 ? sizeNum : 16;
  return { family, weight, style, sizePx };
}

function refCandidates(font, cp, phaseSuffix) {
  const spec = refFontSpec(font);
  const out = [];
  if (font.keyPrefix !== undefined) {
    out.push(`${font.keyPrefix}|${cp}${phaseSuffix}`);
    out.push(`${font.keyPrefix}:${cp}${phaseSuffix}`);
  }
  if (font.cacheKey !== undefined) {
    out.push(`${font.cacheKey}|${cp}${phaseSuffix}`);
    out.push(`${font.cacheKey}:${cp}${phaseSuffix}`);
  }
  out.push(`${spec.family}|${spec.weight}|${spec.style}|${spec.sizePx}|${cp}${phaseSuffix}`);
  out.push(`${spec.family}:${spec.weight}:${spec.style}:${spec.sizePx}:${cp}${phaseSuffix}`);
  return out;
}

function refNormalizeCp(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    const cps = Array.from(value);
    if (cps.length !== 1) return null;
    const cp = cps[0].codePointAt(0);
    return cp === 0 ? 0 : cp;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0x10ffff) return null;
  return value === 0 ? 0 : value;
}

function refPhase(penX) {
  const n = Number(penX);
  if (!Number.isFinite(n)) return 0;
  const q = Math.round(n * 4);
  return ((q % 4) + 4) % 4;
}

function refLookup(atlas, font, cp, phaseSuffix) {
  if (font && typeof font === 'object') {
    for (const key of refCandidates(font, cp, phaseSuffix)) {
      const g = atlas.getGlyph(key);
      if (g) return g;
    }
    return null;
  }
  return null;
}

function refEmit({ lines, atlas, originX = 0, originY = 0, color = [1, 1, 1, 1], clipRect = null, font = null, phases = 1, skipMissing = true }) {
  const out = [];
  for (let li = 0; li < lines.length; li += 1) {
    const line = lines[li];
    const baselineScreenY = originY + Number(line.baselineY) || 0;
    const lineLeft = line.x !== undefined ? Number(line.x) || 0 : 0;
    for (const g of line.glyphs) {
      if (!g || typeof g !== 'object') continue;
      if (g.hidden === true || g.collapsed === true) continue;
      let cp;
      if (g.codePoint !== undefined) cp = refNormalizeCp(g.codePoint);
      else if (g.char) cp = refNormalizeCp(g.char);
      else cp = null;
      if (cp === 10 || cp === 13) continue;
      const x = g.x !== undefined ? Number(g.x) || 0 : 0;
      const hasPen = g.penX !== undefined && Number.isFinite(Number(g.penX));
      const penX = hasPen ? Number(g.penX) : null;
      let phaseSuffix = '';
      if (phases === 4) phaseSuffix = `|p${refPhase(penX !== null ? penX : x)}`;
      let rec = null;
      let resolvedKey;
      if (g.key !== undefined && g.key !== null) {
        resolvedKey = g.key;
        rec = atlas.getGlyph(resolvedKey);
      } else {
        rec = refLookup(atlas, font, cp, phaseSuffix);
        resolvedKey = rec ? rec.key : undefined;
      }
      if (!rec) {
        if (!skipMissing) {
          out.push({
            x: 0, y: 0, w: 0, h: 0, u0: 0, v0: 0, u1: 0, v1: 0,
            color: Array.isArray(color) ? color.slice() : color,
            clipRect: Array.isArray(clipRect) ? clipRect.slice() : clipRect,
            pageIndex: -1, key: resolvedKey !== undefined ? resolvedKey : cp, codePoint: cp, missing: true,
          });
        }
        continue;
      }
      const penScreenX = penX !== null ? originX + penX : (g.blockRelative === false ? originX + lineLeft + x : originX + x);
      const emitX = penScreenX + rec.penOffsetX;
      const emitY = baselineScreenY - rec.baselineY;
      const quad = {
        x: emitX, y: emitY, w: rec.width, h: rec.height,
        u0: rec.u0, v0: rec.v0, u1: rec.u1, v1: rec.v1,
        color: Array.isArray(color) ? color.slice() : color,
        clipRect: Array.isArray(clipRect) ? clipRect.slice() : clipRect,
        pageIndex: rec.pageIndex, key: rec.key, codePoint: cp,
      };
      out.push(quad);
    }
  }
  return out;
}

function snapshotQuad(q) {
  return {
    x: q.x, y: q.y, w: q.w, h: q.h,
    u0: q.u0, v0: q.v0, u1: q.u1, v1: q.v1,
    color: Array.isArray(q.color) ? Array.from(q.color) : q.color,
    clipRect: Array.isArray(q.clipRect) ? Array.from(q.clipRect) : q.clipRect,
    pageIndex: q.pageIndex, key: q.key, codePoint: q.codePoint,
    missing: q.missing === true ? true : undefined,
  };
}

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

const ALPHABET = [
  ...Array.from('The quick brown fox 0123456789 ABCDEFG abcdefg'),
  0x4e2d, 0x6587, 0x6d4b, 0x8bd5, 0x5b57, 0x7b26, 0x1f600, 0x1f680, 0x1f4a9,
  0x0301, 0x0308, 0x200d, 0x200b, 0x00e9, 0x0100, 0x0424, 0x03a9, 0x0000, 0x10ffff, 0x0e0001,
].map((c) => (typeof c === 'number' ? c : c.codePointAt(0))).filter((cp) => cp !== 32);

function randomText(rng, count) {
  const glyphs = [];
  let x = 0;
  for (let i = 0; i < count; i += 1) {
    const r = rng();
    const cp = ALPHABET[Math.floor(rng() * ALPHABET.length)];
    const glyph = { x, char: String.fromCodePoint(cp) };
    if (r < 0.8) glyph.codePoint = cp;
    if (r < 0.02) glyph.hidden = true;
    if (r < 0.03) glyph.collapsed = true;
    if (r > 0.5) glyph.penX = x + (rng() - 0.5) * 0.5;
    if (r < 0.04) delete glyph.codePoint; // char-only lookup
    glyphs.push(glyph);
    x += 7 + rng() * 6;
  }
  return glyphs;
}

test('M907 differential: random ASCII/CJK/emoji/combining texts match the naive reference field for field', () => {
  const rng = makeRng(0x5eed1234);
  // Font rotation larger than the atlas capacity triggers page eviction and refill.
  const atlas = createGlyphAtlas({ maxWidth: 32, maxHeight: 32, padding: 1, maxPages: 2, overflowPolicy: 'evict-lru' });
  const fonts = [
    { family: 'Sans', weight: 400, style: 'normal', sizePx: 16 },
    { family: 'Sans', weight: 700, style: 'italic', sizePx: 16, keyPrefix: 'sans-b' },
    { family: 'Mono', weight: 400, style: 'normal', sizePx: 20, keyPrefix: 'mono-p' },
    { family: 'Alt', weight: 400, style: 'normal', sizePx: 16, cacheKey: 'alt-cache' },
  ];
  // Populate a random subset of glyphs for each font descriptor (some missing on purpose).
  // Feed glyphs through the atlas one by one while emitting each round so the
  // 32x32 / 2-page capacity rotates pages (evict-lru) between fonts.
  for (const font of fonts) {
    for (const cp of ALPHABET) {
      if (rng() < 0.25) continue;
      const w = 6 + Math.floor(rng() * 6);
      const h = 8 + Math.floor(rng() * 6);
      const key = font.keyPrefix !== undefined
        ? `${font.keyPrefix}|${cp}`
        : (font.cacheKey !== undefined ? `${font.cacheKey}|${cp}` : `${font.family}|${font.weight}|${font.style}|${font.sizePx}|${cp}`);
      atlas.addGlyph({
        key, codePoint: cp, width: w, height: h,
        bearingX: Math.floor(rng() * 3), baselineY: h - 2, advancePx: w + 1,
      });
    }
  }
  let compared = 0;
  for (let round = 0; round < 30; round += 1) {
    const font = fonts[round % fonts.length];
    if (round % 3 === 2) {
      // Re-add a couple of glyphs under the current font so every rotation
      // refills slots the previous eviction cleared (both cycle states hit).
      for (let k = 0; k < 2; k += 1) {
        const cp = ALPHABET[(round * 5 + k) % ALPHABET.length];
        const key = font.keyPrefix !== undefined
          ? `${font.keyPrefix}|${cp}`
          : (font.cacheKey !== undefined ? `${font.cacheKey}|${cp}` : `${font.family}|${font.weight}|${font.style}|${font.sizePx}|${cp}`);
        atlas.addGlyph({ key, codePoint: cp, width: 9, height: 9, bearingX: 1, baselineY: 8, advancePx: 10 });
      }
    }
    const lines = [];
    const lineCount = 1 + Math.floor(rng() * 3);
    for (let l = 0; l < lineCount; l += 1) {
      lines.push({ baselineY: 12 + l * 18, x: l * 3, glyphs: randomText(rng, 10 + Math.floor(rng() * 20)) });
    }
    const originX = Math.floor(rng() * 40);
    const originY = Math.floor(rng() * 40);
    const color = [rng(), rng(), rng(), 1];
    const clipRect = [1, 2, 30, 40];
    const skipMissing = round % 3 !== 0;
    const actual = emitGlyphQuads({ lines, atlas, font, originX, originY, color, clipRect, skipMissing });
    const expected = refEmit({ lines, atlas, font, originX, originY, color, clipRect, skipMissing });
    assert.equal(actual.length, expected.length, `round ${round} quad count`);
    for (let i = 0; i < actual.length; i += 1) {
      assert.deepEqual(snapshotQuad(actual[i]), snapshotQuad(expected[i]), `round ${round} glyph ${i}`);
      if (!actual[i].missing) {
        assert.deepEqual(Object.keys(actual[i]), ['x', 'y', 'w', 'h', 'u0', 'v0', 'u1', 'v1', 'color', 'clipRect']);
      }
    }
    compared += actual.length;
  }
  assert.ok(compared > 300, `compared ${compared} quads`);
});

test('M907 differential: atlas pressure with evict-lru, clear and re-population stays exact', () => {
  const rng = makeRng(0xc0ffee);
  const atlas = createGlyphAtlas({ maxWidth: 32, maxHeight: 32, padding: 1, maxPages: 2, overflowPolicy: 'evict-lru' });
  const font = { family: 'Press', weight: 400, style: 'normal', sizePx: 16 };
  const keyOf = (cp) => `Press|400|normal|16|${cp}`;
  let expectedKeyed = 0;
  for (let step = 0; step < 40; step += 1) {
    const cp = ALPHABET[Math.floor(rng() * ALPHABET.length)];
    atlas.addGlyph({ key: keyOf(cp), codePoint: cp, width: 10, height: 12, bearingX: 1, baselineY: 10, advancePx: 11 });
    const lines = [{ baselineY: 20, glyphs: [{ codePoint: cp, x: 0 }, { codePoint: cp, x: 10 }] }];
    const actual = emitGlyphQuads({ lines, atlas, font, skipMissing: false });
    const expected = refEmit({ lines, atlas, font, skipMissing: false });
    assert.deepEqual(actual.map(snapshotQuad), expected.map(snapshotQuad), `step ${step}`);
    expectedKeyed += 1;
    if (step === 20) {
      atlas.clear();
      const afterClear = emitGlyphQuads({ lines, atlas, font });
      assert.deepEqual(afterClear, []);
      assert.deepEqual(refEmit({ lines, atlas, font }), []);
    }
  }
  assert.ok(expectedKeyed === 40);
});

test('M907 differential: four-phase keys and fallback font chains match the reference', () => {
  const rng = makeRng(0xfa11bac);
  const atlas = createGlyphAtlas({ maxWidth: 256, maxHeight: 256, padding: 1, maxPages: 8 });
  const primary = { family: 'Phase', weight: 400, style: 'normal', sizePx: 16 };
  for (const phase of [0, 1, 2, 3]) {
    for (const cp of [65, 66, 0x4e2d]) {
      atlas.addGlyph({
        key: `Phase|400|normal|16|${cp}|p${phase}`,
        codePoint: cp, width: 8 + phase, height: 10, bearingX: 1, baselineY: 9, advancePx: 9,
      });
    }
  }
  for (const cp of [0x4e2d, 0x6587]) {
    atlas.addGlyph({ key: `Fallback|400|normal|16|${cp}`, codePoint: cp, width: 12, height: 13, bearingX: 2, baselineY: 11, advancePx: 13 });
  }
  for (let round = 0; round < 10; round += 1) {
    const glyphs = [];
    for (let i = 0; i < 12; i += 1) {
      const cp = [65, 66, 0x4e2d, 0x6587][Math.floor(rng() * 4)];
      glyphs.push({ codePoint: cp, char: String.fromCodePoint(cp), x: i * 5 + rng(), penX: i * 5 + rng() });
    }
    const lines = [{ baselineY: 18, glyphs }];
    const actual = emitGlyphQuads({ lines, atlas, font: primary, phases: 4 });
    const expected = refEmit({ lines, atlas, font: primary, phases: 4 });
    assert.deepEqual(actual.map(snapshotQuad), expected.map(snapshotQuad), `phase round ${round}`);

    const fbLines = [{ baselineY: 18, glyphs: glyphs.filter((g) => g.codePoint > 0x2e80).map((g) => ({ codePoint: g.codePoint, char: g.char, x: g.x })) }];
    const actualFb = emitGlyphQuads({ lines: fbLines, atlas, font: { family: 'MissingPrimary', weight: 400, style: 'normal', sizePx: 16 }, fallbackFonts: ['Missing', 'Fallback'] });
    const refFb = refEmit({ lines: fbLines, atlas, font: { family: 'MissingPrimary', weight: 400, style: 'normal', sizePx: 16 } });
    // fallbackFonts are not part of the plain reference; verify the primary miss leaves only
    // ref-matching misses empty and every fallback quad resolves to the Fallback key with exact metrics.
    assert.equal(refFb.length, 0);
    for (const q of actualFb) {
      assert.equal(q.key, `Fallback|400|normal|16|${q.codePoint}`);
      const g = atlas.getGlyph(q.key);
      assert.equal(q.w, g.width);
      assert.equal(q.h, g.height);
      assert.equal(q.u0, g.u0);
      assert.equal(q.pageIndex, g.pageIndex);
    }
    assert.equal(actualFb.length, fbLines[0].glyphs.length);
  }
});

test('M907 plan-intern front cache keeps exact planInternHits/Misses counters and FIFO eviction', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 1 });
  const glyphKey = (font, cp) => `${font.family}|${font.weight}|${font.style}|${font.sizePx}|${cp}`;
  // 80 distinct descriptors exceed the 64-plan intern limit: every one is a miss.
  const fonts = [];
  for (let i = 0; i < 80; i += 1) {
    const f = { family: `PlanIntern${i}`, weight: 400, style: 'normal', sizePx: 16 };
    fonts.push(f);
    atlas.addGlyph({ key: glyphKey(f, 65), codePoint: 65, width: 6, height: 8, bearingX: 1, baselineY: 7, advancePx: 7 });
  }
  const line = [{ baselineY: 10, glyphs: [{ codePoint: 65, x: 0 }] }];
  // First fresh copy of PlanIntern79 compiles/inserts the plan (miss), then
  // repeated fresh copies must hit the intern front cache without misses.
  const firstFresh = emitGlyphQuads({ lines: line, atlas, font: { ...fonts[79] } });
  assert.equal(firstFresh.length, 1);
  assert.equal(firstFresh[0].key, glyphKey(fonts[79], 65));
  atlas._resetGlyphKeyCacheStats();
  for (let i = 0; i < 5; i += 1) {
    const fresh = { ...fonts[79] };
    const q = emitGlyphQuads({ lines: line, atlas, font: fresh });
    assert.equal(q.length, 1);
    assert.equal(q[0].key, glyphKey(fonts[79], 65));
  }
  let stats = atlas._glyphKeyCacheStats();
  assert.equal(stats.planInternHits, 5, JSON.stringify(stats));
  assert.equal(stats.planInternMisses, 0, JSON.stringify(stats));
  assert.ok(stats.planInternSize <= 64, `intern bounded: ${stats.planInternSize}`);
  // A never-compiled descriptor misses and inserts; FIFO keeps the table bounded.
  const newCopy = { ...fonts[0] };
  const q0 = emitGlyphQuads({ lines: line, atlas, font: newCopy });
  assert.equal(q0.length, 1);
  assert.equal(q0[0].key, glyphKey(fonts[0], 65));
  stats = atlas._glyphKeyCacheStats();
  assert.equal(stats.planInternMisses, 1, JSON.stringify(stats));
  assert.ok(stats.planInternSize <= 64, `intern bounded: ${stats.planInternSize}`);
  // And the newly inserted descriptor now hits via the intern Map / front cache.
  const qLast = emitGlyphQuads({ lines: line, atlas, font: { ...fonts[0] } });
  assert.equal(qLast.length, 1);
  assert.equal(qLast[0].key, glyphKey(fonts[0], 65));
  stats = atlas._glyphKeyCacheStats();
  assert.equal(stats.planInternHits, 6, JSON.stringify(stats));
  assert.equal(stats.planInternMisses, 1, JSON.stringify(stats));
});

test('M907 differential: throwing field getters and hostile glyph shapes are skipped identically', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 1 });
  const font = { family: 'F', weight: 400, style: 'normal', sizePx: 16 };
  atlas.addGlyph({ key: 'F|400|normal|16|97', codePoint: 97, width: 8, height: 9, bearingX: 1, baselineY: 8, advancePx: 8 });
  const throwX = { codePoint: 97 };
  Object.defineProperty(throwX, 'x', { get() { throw new Error('x'); } });
  const throwHidden = { codePoint: 97, x: 5 };
  Object.defineProperty(throwHidden, 'hidden', { get() { throw new Error('hidden'); } });
  const throwStroke = { codePoint: 97, x: 9 };
  Object.defineProperty(throwStroke, 'textStroke', { get() { throw new Error('stroke'); } });
  const lines = [{ baselineY: 10, glyphs: [throwX, throwHidden, throwStroke, { codePoint: 97, x: 20 }] }];
  const actual = emitGlyphQuads({ lines, atlas, font });
  const expected = refEmit({ lines: [{ baselineY: 10, glyphs: [{ codePoint: 97, x: 5 }, { codePoint: 97, x: 9 }, { codePoint: 97, x: 20 }] }], atlas, font });
  assert.deepEqual(actual.map(snapshotQuad), expected.map(snapshotQuad));
  assert.equal(actual.length, 3);
});
