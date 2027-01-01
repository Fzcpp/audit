/**
 * M844: per-glyph advance/kern memo coverage for fontDescriptorFromStyle and orderedCandidates.
 *
 * Locks that:
 *   a) repeated getAdvanceForCodePoint / getKern on the same style hit the bounded memos and
 *      equal the first (uncached) result;
 *   b) mutating returned records (advance/kern/results) never poisons later lookups;
 *   c) changing any style input field (family, fontSize, fontWeight, fontStyle, lineHeight,
 *      shorthand `font`, family list) yields the same result as a brand-new engine instance;
 *   d) pushing more distinct styles than the cache capacity keeps every lookup exact
 *      (eviction never produces a stale hit).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createAssemblyFontEngine,
  fontDescriptorFromStyle,
  getFontEngineMemoStats,
  resetFontEngineMemoStats,
} from '../../src/air-assembly/font-engine.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';

function assetFor({ fontHash = 0x0badf00d, advance = 620, size = 1000 } = {}) {
  return {
    unitsPerEm: 1000,
    fontSizePx: size,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 40,
    xHeightUnits: 500,
    faceIndex: 0,
    fontHash,
    codePoints: [0x20, 0x41, 0x42, 0x56, 0x4e2d],
    advancesUnits: [250, advance, advance, advance, advance],
    kernPairsUnits: [[0x41, 0x56, -80], [0x41, 0x42, -40]],
    coverageIntervals: [{ start: 0x20, end: 0x7e }, { start: 0x4e00, end: 0x4e2d }],
  };
}

function createEngine({ fontFamily = 'TestSans', defaultFontSizePx = 20 } = {}) {
  return createAssemblyFontEngine({
    fontAsset: { family: 'TestSans', asset: encodeFontAsset(assetFor()) },
    fontAssets: {
      AltSans: encodeFontAsset(assetFor({ fontHash: 0x11112222, advance: 500 })),
      BoldSans: encodeFontAsset(assetFor({ fontHash: 0x33334444, advance: 700 })),
    },
    fontFamily,
    defaultFontSizePx,
  });
}

function baseFace(overrides = {}) {
  return { family: 'TestSans', sizePx: 20, weight: 400, style: 'normal', ...overrides };
}

test('M844 repeated getAdvanceForCodePoint/getKern hit the memos and equal the single-call result', () => {
  const engine = createEngine();
  try {
    const provider = engine.metricsProvider;
    const face = baseFace();
    const firstAdvance = provider.getAdvanceForCodePoint(face, 0x41);
    const firstKern = provider.getKern(face, 0x41, 0x56);
    resetFontEngineMemoStats();

    for (let i = 0; i < 1000; i += 1) {
      const perCallFace = baseFace();
      const adv = provider.getAdvanceForCodePoint(perCallFace, 0x41);
      const kern = provider.getKern(perCallFace, 0x41, 0x56);
      assert.deepEqual(adv, firstAdvance, `advance stable at iteration ${i}`);
      assert.equal(kern, firstKern, `kern stable at iteration ${i}`);
      assert.notEqual(adv, provider.getAdvanceForCodePoint(baseFace(), 0x41), 'advance result is a fresh record');
    }
    const stats = getFontEngineMemoStats();
    assert.ok(stats.descriptor.hits >= 1000, `descriptor memo hits expected, got ${stats.descriptor.hits}`);
    assert.ok(stats.orderedCandidates.hits >= 999, `candidate memo hits expected, got ${stats.orderedCandidates.hits}`);
    assert.ok(stats.orderedCandidates.misses <= 1, `candidate memo computed once, got ${stats.orderedCandidates.misses}`);
  } finally {
    engine.dispose();
  }
});

test('M844 mutating returned results or public descriptors never poisons memoized lookups', () => {
  const engine = createEngine();
  try {
    const provider = engine.metricsProvider;
    const face = baseFace();
    const advance = provider.getAdvanceForCodePoint(face, 0x41);
    const kern = provider.getKern(face, 0x41, 0x56);
    advance.advance = 99999;
    advance.face = 'Polluted';
    advance.fontId = 'polluted';
    const afterAdvance = provider.getAdvanceForCodePoint(baseFace(), 0x41);
    assert.notEqual(afterAdvance.advance, 99999);
    assert.equal(afterAdvance.face, 'TestSans');
    assert.equal(afterAdvance.advance, 620 * (20 / 1000));

    // Kern remains exact after the tampered record.
    assert.equal(provider.getKern(baseFace(), 0x41, 0x56), -80 * (20 / 1000));

    // Public fontDescriptorFromStyle keeps returning unfrozen copies even when the internal
    // template is cached and frozen.
    const style = { fontFamilyList: 'TestSans, AltSans', fontSize: 20, fontWeight: 700 };
    const pub1 = fontDescriptorFromStyle(style, 'font', 16);
    const pub2 = fontDescriptorFromStyle({ ...style }, 'font', 16);
    assert.notEqual(pub1, pub2);
    assert.equal(Object.isFrozen(pub1), false);
    assert.equal(Object.isFrozen(pub1.familyList), false);
    pub1.familyList.push('Polluted');
    pub1.sizePx = 999;
    const pub3 = fontDescriptorFromStyle({ ...style }, 'font', 16);
    assert.deepEqual(pub3.familyList, ['TestSans', 'AltSans']);
    assert.equal(pub3.sizePx, 20);
    assert.equal(pub3.weight, 700);
  } finally {
    engine.dispose();
  }
});

test('M844 mutating any style input field matches a fresh engine instance (no stale key)', () => {
  const engine = createEngine();
  const fresh = createEngine();
  try {
    const base = baseFace();
    const fields = [
      { family: 'AltSans' },
      { family: 'BoldSans' },
      { fontFamily: 'AltSans' },
      { sizePx: 40 },
      { fontSize: 40 },
      { fontSizePx: 40 },
      { weight: 700 },
      { fontWeight: 'bold' },
      { fontWeight: 300 },
      { style: 'italic' },
      { fontStyle: 'oblique 10deg' },
      { lineHeight: 30 },
      { lineHeightPx: 46 },
      { font: '700 26px TestSans' },
      { fontFamilyList: 'AltSans, TestSans' },
      { fontFamilyCss: 'BoldSans, TestSans' },
    ];
    for (const patch of fields) {
      const label = JSON.stringify(patch);
      const mutated = baseFace(patch);
      for (const fn of ['getAdvanceForCodePoint', 'getKern']) {
        const args = fn === 'getKern' ? [0x41, 0x56] : [0x41];
        const got = engine.metricsProvider[fn](mutated, ...args);
        const expected = fresh.metricsProvider[fn](baseFace(patch), ...args);
        assert.deepEqual(got, expected, `${fn} matches fresh engine for ${label}`);
      }
    }
  } finally {
    engine.dispose();
    fresh.dispose();
  }
});

test('M844 exceeding descriptor and candidate memo capacities never yields a stale hit', () => {
  const engine = createEngine();
  const fresh = createEngine();
  try {
    // Descriptor memo limit is 2048, candidate memo limit is 512; push past both.
    for (let i = 0; i < 2200; i += 1) {
      const patch = { sizePx: 10 + (i % 97), weight: 100 + (i % 9) * 100, family: i % 2 === 0 ? 'TestSans' : 'AltSans' };
      const gotAdvance = engine.metricsProvider.getAdvanceForCodePoint(baseFace(patch), 0x41);
      const expectedAdvance = fresh.metricsProvider.getAdvanceForCodePoint(baseFace(patch), 0x41);
      assert.deepEqual(gotAdvance, expectedAdvance, `advance exact after eviction at ${i}`);
      if (i % 11 === 0) {
        const gotKern = engine.metricsProvider.getKern(baseFace(patch), 0x41, 0x56);
        const expectedKern = fresh.metricsProvider.getKern(baseFace(patch), 0x41, 0x56);
        assert.equal(gotKern, expectedKern, `kern exact after eviction at ${i}`);
      }
    }
    const stats = getFontEngineMemoStats();
    assert.ok(stats.descriptor.size <= 2048, `descriptor memo bounded, got ${stats.descriptor.size}`);
    assert.ok(stats.orderedCandidates.size <= 512, `candidate memo bounded, got ${stats.orderedCandidates.size}`);
  } finally {
    engine.dispose();
    fresh.dispose();
  }
});

test('M844 glyph hit and kern memos stay exact across style changes and never cache throws', () => {
  const engine = createEngine();
  const fresh = createEngine();
  try {
    // Same face key repeated across distinct code points and pairs: results match a fresh engine.
    for (const cp of [0x41, 0x42, 0x56, 0x20]) {
      const got = engine.metricsProvider.getAdvanceForCodePoint(baseFace(), cp);
      const expected = fresh.metricsProvider.getAdvanceForCodePoint(baseFace(), cp);
      assert.deepEqual(got, expected, `advance for U+${cp.toString(16)}`);
    }
    assert.equal(engine.metricsProvider.getKern(baseFace(), 0x41, 0x56), -80 * (20 / 1000));
    assert.equal(engine.metricsProvider.getKern(baseFace(), 0x56, 0x41), 0);
    assert.equal(engine.metricsProvider.getKern(baseFace(), 0x41, 0x42), -40 * (20 / 1000));

    // Missing code point: throw path is not memoized as a fake hit; repeat throws identically.
    for (let i = 0; i < 3; i += 1) {
      assert.throws(
        () => engine.metricsProvider.getAdvanceForCodePoint(baseFace(), 0x9999),
        (err) => err.code === 'AIR_FONT_ASSET_MISSING_ADVANCE' && err.codePoint === 0x9999,
        `missing code point throws on attempt ${i}`,
      );
    }
    // Unknown left/right kern throws the same error as a fresh engine.
    assert.throws(
      () => engine.metricsProvider.getKern(baseFace(), 0x9999, 0x41),
      (err) => err.code === 'AIR_FONT_ASSET_MISSING_ADVANCE' && err.codePoint === 0x9999,
    );
    assert.throws(
      () => engine.metricsProvider.getKern(baseFace(), 0x41, 0x9999),
      (err) => err.code === 'AIR_FONT_ASSET_MISSING_ADVANCE' && err.codePoint === 0x9999,
    );

    // Style variation must key the glyph/kern memos: bold/size 40 vs regular/size 20 differ.
    const bold = baseFace({ weight: 700, family: 'BoldSans' });
    const boldGot = engine.metricsProvider.getAdvanceForCodePoint(bold, 0x41);
    const boldExpected = fresh.metricsProvider.getAdvanceForCodePoint(bold, 0x41);
    assert.deepEqual(boldGot, boldExpected);
    assert.notDeepEqual(boldGot, engine.metricsProvider.getAdvanceForCodePoint(baseFace(), 0x41));
    assert.equal(engine.metricsProvider.getKern(bold, 0x41, 0x56), fresh.metricsProvider.getKern(bold, 0x41, 0x56));

    // getFontId / resolveForCodePoint reuse the same memo and return identical fontId strings.
    assert.equal(
      engine.metricsProvider.getFontId(baseFace(), 0x41),
      fresh.metricsProvider.getFontId(baseFace(), 0x41),
    );
    assert.deepEqual(
      engine.metricsProvider.resolveForCodePoint(baseFace(), 0x56),
      fresh.metricsProvider.resolveForCodePoint(baseFace(), 0x56),
    );
    // Mutating a returned fontId/advance record cannot affect the memoized value.
    const tampered = engine.metricsProvider.getAdvanceForCodePoint(baseFace(), 0x41);
    tampered.advance = -1;
    tampered.fontId = 'tampered';
    assert.equal(engine.metricsProvider.getAdvanceForCodePoint(baseFace(), 0x41).advance, 620 * (20 / 1000));
    assert.equal(
      engine.metricsProvider.getFontId(baseFace(), 0x41),
      fresh.metricsProvider.getFontId(baseFace(), 0x41),
    );
  } finally {
    engine.dispose();
    fresh.dispose();
  }
});
