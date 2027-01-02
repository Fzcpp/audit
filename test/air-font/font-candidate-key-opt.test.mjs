/**
 * M945: pure-string candidate memo key derivation in font-engine.
 *
 * Locks:
 *   a) candidateMemoKey key composition is memoized by primitive string parts only; every
 *      family/weight/style combination (array / comma string / case / quote variants) queried
 *      repeatedly stays identical to a fresh engine running the uncached derivation;
 *   b) orderedCandidates entry order (revealed by the missing-glyph checkedAssetFamilies list),
 *      returned record freshness and candidate memo hit/miss counters behave exactly as before;
 *   c) the resolveFontFamilyList (fontFamilyStrId) full-key branch is also exact;
 *   d) pushing far more distinct descriptors than the 1024-entry key memo capacity never yields
 *      a stale key: every lookup still equals a fresh engine and the candidate memo stays bounded.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createAssemblyFontEngine,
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

function createEngine(extra = {}) {
  return createAssemblyFontEngine({
    fontAsset: { family: 'TestSans', asset: encodeFontAsset(assetFor()) },
    fontAssets: {
      AltSans: encodeFontAsset(assetFor({ fontHash: 0x11112222, advance: 500 })),
      BoldSans: encodeFontAsset(assetFor({ fontHash: 0x33334444, advance: 700 })),
    },
    fontFamily: 'TestSans',
    defaultFontSizePx: 20,
    ...extra,
  });
}

function createWeightedEngine() {
  const b400 = encodeFontAsset({ ...assetFor({ fontHash: 0x400001 }), fontHash: 0x400001 });
  const b700 = encodeFontAsset({ ...assetFor({ fontHash: 0x700001, advance: 800 }), fontHash: 0x700001 });
  return createAssemblyFontEngine({
    fontAsset: { asset: b400, family: 'Inter', weight: 400 },
    fontAssets: [{ asset: b700, family: 'Inter', weight: 700 }],
    fontFamily: 'Inter',
    defaultFontSizePx: 16,
  });
}

function baseFace(overrides = {}) {
  return { family: 'TestSans', sizePx: 20, weight: 400, style: 'normal', ...overrides };
}

function snapshot(provider, face) {
  const advance = provider.getAdvanceForCodePoint(face, 0x41);
  const advanceCjk = provider.getAdvanceForCodePoint(face, 0x4e2d);
  const kern = provider.getKern(face, 0x41, 0x56);
  const kern2 = provider.getKern(face, 0x41, 0x42);
  const fontId = provider.getFontId(face, 0x41);
  const resolved = provider.resolveForCodePoint(face, 0x56);
  const metrics = provider.getMetrics(face);
  return {
    advance: { ...advance },
    advanceCjk: { ...advanceCjk },
    kern,
    kern2,
    fontId,
    resolved: { ...resolved },
    metricsFamily: metrics.family,
    metricsFontHash: metrics.fontHash,
    metricsLineHeightPx: metrics.lineHeightPx,
  };
}

function orderSignature(provider, face) {
  try {
    provider.getAdvanceForCodePoint(face, 0x9999);
    return null;
  } catch (err) {
    return {
      code: err.code,
      codePoint: err.codePoint,
      requestedFamilies: [...(err.requestedFamilies || [])],
      checkedAssetFamilies: [...(err.checkedAssetFamilies || [])],
    };
  }
}

const FAMILY_VARIANTS = [
  'TestSans',
  'AltSans',
  'BoldSans',
  'TestSans, AltSans',
  '"TestSans", AltSans',
  "'AltSans', 'BoldSans'",
  ' testsans ',
  'TESTSANS, altsans',
  ['TestSans', 'AltSans'],
  ['AltSans', 'BoldSans', 'TestSans'],
  [' altsans ', 'TestSans'],
];

const WEIGHT_STYLE_VARIANTS = [
  { weight: 400, style: 'normal' },
  { weight: 700, style: 'normal' },
  { weight: 300, style: 'normal' },
  { weight: 400, style: 'italic' },
  { fontWeight: 'bold' },
  { fontStyle: 'oblique 10deg' },
];

test('M945 repeated family/weight/style queries match an uncached fresh engine and hit the candidate memo', () => {
  const warm = createEngine();
  const fresh = createEngine();
  try {
    resetFontEngineMemoStats();
    let queries = 0;
    for (let round = 0; round < 3; round += 1) {
      for (const familyInput of FAMILY_VARIANTS) {
        for (const ws of WEIGHT_STYLE_VARIANTS) {
          const face = { sizePx: 20, ...ws, family: undefined, ...(Array.isArray(familyInput)
            ? { familyList: familyInput.slice() }
            : { fontFamilyList: familyInput }) };
          if (Array.isArray(familyInput)) delete face.family;
          const got = snapshot(warm.metricsProvider, face);
          const expected = snapshot(fresh.metricsProvider, { ...face });
          assert.deepEqual(got, expected, `family=${JSON.stringify(familyInput)} ws=${JSON.stringify(ws)}`);
          const gotOrder = orderSignature(warm.metricsProvider, face);
          const expectedOrder = orderSignature(fresh.metricsProvider, { ...face });
          assert.deepEqual(gotOrder, expectedOrder, `order family=${JSON.stringify(familyInput)}`);
          queries += 1;
        }
      }
    }
    const stats = getFontEngineMemoStats().orderedCandidates;
    assert.ok(stats.hits >= queries, `repeated rounds hit the candidate memo, got ${stats.hits} hits for ${queries} queries`);
    assert.ok(stats.misses > 0 && stats.misses <= queries, `candidate builds happen once per distinct descriptor, got ${stats.misses}`);
    assert.ok(stats.size <= 512, `candidate memo bounded, got ${stats.size}`);
  } finally {
    warm.dispose();
    fresh.dispose();
  }
});

test('M945 array / comma-string / case / quote family differences derive the same ordered candidate list as the baseline', () => {
  const engine = createEngine();
  const fresh = createEngine();
  try {
    const equivalentGroups = [
      ['TestSans', 'testsans', ' TESTSANS ', '"TestSans"', ['TestSans'], [' testsans ']],
      ['AltSans, TestSans', ['AltSans', 'TestSans'], 'altsans, testsans', [' altsans ', 'TestSans']],
      ['"BoldSans", AltSans', ['BoldSans', 'AltSans'], "'boldSans', 'altsans'"],
    ];
    for (const group of equivalentGroups) {
      for (const input of group) {
        const face = Array.isArray(input)
          ? { familyList: input.slice(), sizePx: 20, weight: 400, style: 'normal' }
          : { fontFamilyList: input, sizePx: 20, weight: 400, style: 'normal' };
        const gotOrder = orderSignature(engine.metricsProvider, face);
        const expectedOrder = orderSignature(fresh.metricsProvider, { ...face });
        assert.deepEqual(gotOrder, expectedOrder, `order parity for ${JSON.stringify(input)}`);
        assert.deepEqual(
          snapshot(engine.metricsProvider, face),
          snapshot(fresh.metricsProvider, { ...face }),
          `result parity for ${JSON.stringify(input)}`,
        );
      }
    }
    // Every family name in the list resolves to the same ordered face list as its canonical form.
    const canonical = orderSignature(engine.metricsProvider, { fontFamilyList: 'AltSans, TestSans', sizePx: 20, weight: 400, style: 'normal' });
    assert.deepEqual(canonical.checkedAssetFamilies, ['AltSans', 'TestSans', 'BoldSans']);
    const arrayForm = orderSignature(engine.metricsProvider, { familyList: ['altsans', 'TESTSANS'], sizePx: 20, weight: 400, style: 'normal' });
    assert.deepEqual(arrayForm.checkedAssetFamilies, ['AltSans', 'TestSans', 'BoldSans']);
  } finally {
    engine.dispose();
    fresh.dispose();
  }
});

test('M945 orderedCandidates entries keep order and returned-record reference semantics across cached repeats', () => {
  const engine = createEngine();
  try {
    const face = baseFace({ familyList: ['AltSans', 'TestSans'] });
    const firstAdvance = engine.metricsProvider.getAdvanceForCodePoint(face, 0x41);
    const secondAdvance = engine.metricsProvider.getAdvanceForCodePoint(face, 0x41);
    assert.notEqual(firstAdvance, secondAdvance, 'each call returns a fresh result record');
    assert.deepEqual(firstAdvance, secondAdvance, 'record content is stable across cached hits');
    assert.equal(engine.metricsProvider.getFontId(face, 0x41), engine.metricsProvider.getFontId(face, 0x41));
    // Mutating a returned record must not affect later cached lookups.
    firstAdvance.advance = -12345;
    firstAdvance.fontId = 'polluted';
    // AltSans is first in the family list and carries the 500-unit advance; TestSans (620) is second.
    assert.equal(engine.metricsProvider.getAdvanceForCodePoint(face, 0x41).advance, 500 * (20 / 1000));
    assert.equal(engine.metricsProvider.getFontId(face, 0x41), 'AltSans|400|normal|0');

    const orderA = orderSignature(engine.metricsProvider, face);
    const orderB = orderSignature(engine.metricsProvider, face);
    assert.deepEqual(orderA, orderB, 'ordered candidate list stable across hits');
    assert.deepEqual(orderA.checkedAssetFamilies, ['AltSans', 'TestSans', 'BoldSans']);
  } finally {
    engine.dispose();
  }
});

test('M945 resolveFontFamilyList full-key branch stays exact across repeated fontFamilyStrId lookups', () => {
  const refs = new Map([
    [1, 'AltSans, TestSans'],
    [2, 'BoldSans, AltSans'],
    [3, 'TestSans'],
  ]);
  let hookCalls = 0;
  const resolveFontFamilyList = (ref) => {
    hookCalls += 1;
    return refs.has(ref) ? refs.get(ref) : null;
  };
  const warm = createEngine({ resolveFontFamilyList });
  const fresh = createEngine({ resolveFontFamilyList });
  try {
    const faces = [
      { fontFamilyStrId: 1, sizePx: 20, weight: 400, style: 'normal' },
      { fontFamilyStrId: 2, sizePx: 20, weight: 700, style: 'normal' },
      { fontFamilyStrId: 3, sizePx: 20, weight: 400, style: 'italic' },
      { fontFamilyStrId: 1, sizePx: 32, weight: 400, style: 'normal', fontFamilyList: ['BoldSans', 'TestSans'] },
      { familyList: ['AltSans', 'TestSans'], sizePx: 20, weight: 400, style: 'normal' },
      { fontFamilyList: 'AltSans, TestSans', sizePx: 20, weight: 400, style: 'normal' },
      { fontFamilyStrId: 0xffffffff, sizePx: 20, weight: 400, style: 'normal' },
    ];
    for (let round = 0; round < 3; round += 1) {
      for (const face of faces) {
        assert.deepEqual(
          snapshot(warm.metricsProvider, { ...face }),
          snapshot(fresh.metricsProvider, { ...face }),
          `hook parity face=${JSON.stringify(face)} round=${round}`,
        );
        assert.deepEqual(
          orderSignature(warm.metricsProvider, { ...face }),
          orderSignature(fresh.metricsProvider, { ...face }),
          `hook order parity face=${JSON.stringify(face)} round=${round}`,
        );
      }
    }
    assert.ok(hookCalls > 0, 'resolveFontFamilyList was consulted');
    // Without a hit memo (hook active) every call goes through the pure key derivation path and
    // still hits the orderedCandidates content memo by the memoized key string.
    const stats = getFontEngineMemoStats().orderedCandidates;
    assert.ok(stats.hits > 0, `content-keyed candidate hits expected, got ${stats.hits}`);
  } finally {
    warm.dispose();
    fresh.dispose();
  }
});

test('M945 multi-face mode suffix keeps weighted faces exact and never conflates candidateMemoKey caches', () => {
  const warm = createWeightedEngine();
  const fresh = createWeightedEngine();
  try {
    const variants = [
      { weight: 400 }, { weight: 700 }, { weight: 600 }, { weight: 450 }, { weight: 'bold' }, { weight: 'normal' },
      { weight: 700, style: 'italic' }, { weight: 400, style: 'italic' },
    ];
    for (let round = 0; round < 3; round += 1) {
      for (const v of variants) {
        const face = { family: 'Inter', sizePx: 16, style: 'normal', ...v };
        assert.deepEqual(
          snapshot(warm.metricsProvider, face),
          snapshot(fresh.metricsProvider, { ...face }),
          `weighted face=${JSON.stringify(v)} round=${round}`,
        );
        assert.deepEqual(
          orderSignature(warm.metricsProvider, face),
          orderSignature(fresh.metricsProvider, { ...face }),
          `weighted order face=${JSON.stringify(v)} round=${round}`,
        );
      }
    }
    const stats = getFontEngineMemoStats().orderedCandidates;
    assert.ok(stats.hits > 0, 'weighted repeated lookups hit the candidate memo');
  } finally {
    warm.dispose();
    fresh.dispose();
  }
});

test('M945 more distinct descriptors than the 1024-entry key memo capacity never produce a stale key', () => {
  const warm = createEngine();
  const fresh = createEngine();
  try {
    // Vary size/weight/family to push well past CANDIDATE_KEY_MEMO_LIMIT distinct key strings.
    for (let i = 0; i < 1300; i += 1) {
      const face = {
        family: i % 3 === 0 ? 'AltSans' : (i % 3 === 1 ? 'TestSans' : 'BoldSans'),
        sizePx: 10 + (i % 61),
        weight: 100 + (i % 9) * 100,
        style: i % 5 === 0 ? 'italic' : 'normal',
      };
      assert.deepEqual(
        snapshot(warm.metricsProvider, face),
        snapshot(fresh.metricsProvider, { ...face }),
        `eviction parity at ${i}`,
      );
      if (i % 97 === 0) {
        // Re-query an early key so both warm cache hits and post-eviction recomputes are checked.
        const early = { family: 'AltSans', sizePx: 10, weight: 100, style: 'italic' };
        assert.deepEqual(
          snapshot(warm.metricsProvider, early),
          snapshot(fresh.metricsProvider, { ...early }),
          `revisit parity at ${i}`,
        );
      }
    }
    const stats = getFontEngineMemoStats().orderedCandidates;
    assert.ok(stats.size <= 512, `candidate memo bounded, got ${stats.size}`);
  } finally {
    warm.dispose();
    fresh.dispose();
  }
});
