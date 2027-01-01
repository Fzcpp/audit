import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chUnitAdvancePx,
  chLengthToPx,
  tabularNumericAdvancePx,
  isTabularNumeric,
  parseFontVariantNumericKeywords,
  fontNumericFeatureTag,
  fontVariantNumericFeatureSettings,
  FONT_VARIANT_NUMERIC_KEYWORDS,
} from '../../src/air-font/text-layout.mjs';
import * as textLayoutModule from '../../src/air-font/text-layout.mjs';

// M855 air-font follow-ups (M836 G19 `ch` dropped in style parsing, G12
// tabular-nums note): clean exported helpers for the zero-glyph advance and
// the font-variant-numeric tabular state.
// - chUnitAdvancePx: CSS 1ch = advance of U+0030 DIGIT ZERO. Provider form is
//   measured through layoutText's own face normalization + arity probing (so
//   fontVariantNumeric / fallback fields reach the provider unchanged);
//   metrics-bag form takes { chWidth } records (font-baker .fbm1 shape);
//   bare numbers pass through. Unusable input returns 0, never throws.
// - tabular-nums: the keyword layer normalizes here (aliases tnum/lnum/...,
//   conflicts, duplicates de-duped) with the same vocabulary as air-style's
//   parseFontVariantNumeric. The glyph effect itself comes from the provider
//   (Rust FontShaper currently returns raw hmtx advances; GSUB/fvar shaping
//   is upstream — see the M678 note in makeMetricReader), so
//   tabularNumericAdvancePx reports what the provider actually gives.

const DIGIT_ADVANCES = {
  0x30: 8, 0x31: 4, 0x32: 6, 0x33: 6, 0x34: 7,
  0x35: 6, 0x36: 7, 0x37: 7, 0x38: 8, 0x39: 7,
};

function makeProvider(overrides = {}) {
  const faces = [];
  const calls = [];
  return {
    faces,
    calls,
    getAdvance(face, cp) {
      faces.push(face);
      calls.push(cp);
      if (overrides.advance) return overrides.advance(face, cp);
      return DIGIT_ADVANCES[cp] !== undefined ? DIGIT_ADVANCES[cp] : 10;
    },
    getKern() { return 0; },
    getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
  };
}

test('M855: chUnitAdvancePx measures the U+0030 advance through the layout face path', () => {
  const p = makeProvider();
  assert.equal(chUnitAdvancePx(p, { family: 'Sans', sizePx: 16 }), 8);
  // Exactly one zero-glyph query (the metric reader clones the face per call).
  assert.deepEqual(p.calls, [0x30]);
  assert.ok(p.faces.length > 0);
  for (const face of p.faces) {
    assert.equal(face.family, 'Sans');
    assert.equal(face.sizePx, 16);
  }
  // Default face spec when none is given (bare `{ sizePx: 16 }` shape).
  const p2 = makeProvider();
  assert.equal(chUnitAdvancePx(p2), 8);
  assert.equal(p2.faces[0].sizePx, 16);
  // Solo-form provider (getAdvance(codePoint)) is honoured by the same probe.
  const solo = {
    getAdvance(cp) { return cp === 0x30 ? 11 : 5; },
    getMetrics() { return { ascent: 12, descent: 4 }; },
  };
  assert.equal(chUnitAdvancePx(solo, { sizePx: 16 }), 11);
});

test('M855: chUnitAdvancePx forwards fontVariantNumeric and fallback fields to the provider face', () => {
  const p = makeProvider();
  const numeric = ['tabular-nums', 'slashed-zero'];
  assert.equal(chUnitAdvancePx(p, {
    family: 'Sans',
    sizePx: 16,
    fontVariantNumeric: numeric,
    fallbackFamilies: ['Serif'],
    fontFeatureSettings: '"tnum" 1',
  }), 8);
  for (const face of p.faces) {
    assert.equal(face.fontVariantNumeric, numeric);
    assert.deepEqual(face.fallbackFamilies, ['Serif']);
    assert.equal(face.fontFeatureSettings, '"tnum" 1');
  }
});

test('M855: chUnitAdvancePx accepts metrics bags and bare numbers, returns 0 without throwing otherwise', () => {
  assert.equal(chUnitAdvancePx({ chWidth: 9.5 }), 9.5);
  assert.equal(chUnitAdvancePx({ chWidthPx: 7 }), 7);
  assert.equal(chUnitAdvancePx({ ch: 6 }), 6);
  assert.equal(chUnitAdvancePx(12.25), 12.25);
  assert.equal(chUnitAdvancePx(0), 0);
  assert.equal(chUnitAdvancePx(-3), 0);
  assert.equal(chUnitAdvancePx(Number.NaN), 0);
  assert.equal(chUnitAdvancePx({ chWidth: -1 }), 0);
  assert.equal(chUnitAdvancePx(null), 0);
  assert.equal(chUnitAdvancePx(undefined), 0);
  assert.equal(chUnitAdvancePx('8'), 0);
  assert.equal(chUnitAdvancePx({}), 0, 'no chWidth key, no provider: 0');
  // Provider-shaped bag with a chWidth key is measured, not short-circuited.
  const both = makeProvider();
  both.chWidth = 99;
  assert.equal(chUnitAdvancePx(both, { sizePx: 16 }), 8, 'provider wins over bag chWidth');
  // Throwing / incomplete providers degrade to 0 instead of propagating.
  const exploding = {
    getAdvance() { throw new Error('boom'); },
    getMetrics() { return { ascent: 1, descent: 1 }; },
  };
  assert.equal(chUnitAdvancePx(exploding, { sizePx: 16 }), 0);
  assert.equal(chUnitAdvancePx({ getAdvance(face, cp) { return 8; } }), 0, 'missing getMetrics: 0');
  // Object-returning provider advance ({ advance }) is unwrapped by the reader.
  const objectForm = {
    getAdvance(face, cp) { return { advance: cp === 0x30 ? 13 : 1 }; },
    getMetrics() { return { ascent: 12, descent: 4 }; },
  };
  assert.equal(chUnitAdvancePx(objectForm, { sizePx: 16 }), 13);
});

test('M855: tabularNumericAdvancePx reports the provider max digit advance under tabular-nums', () => {
  const p = makeProvider();
  assert.equal(tabularNumericAdvancePx(p, { sizePx: 16 }), 8, 'max(0..9) = 8');
  assert.equal(p.calls.filter((cp) => cp >= 0x30 && cp <= 0x39).length, 10, 'all ten digits measured');
  for (const face of p.faces) {
    assert.ok(Array.isArray(face.fontVariantNumeric)
      && face.fontVariantNumeric.includes('tabular-nums'),
      'tabular-nums reaches the provider face even when not requested');
  }
  // Already-tabular face: keyword is not duplicated.
  const p2 = makeProvider();
  assert.equal(tabularNumericAdvancePx(p2, { sizePx: 16, fontVariantNumeric: ['tabular-nums', 'slashed-zero'] }), 8);
  for (const face of p2.faces) {
    assert.deepEqual(face.fontVariantNumeric, ['tabular-nums', 'slashed-zero']);
  }
  // proportional-nums wins: tabular does not apply, plain zero advance.
  const p3 = makeProvider();
  assert.equal(tabularNumericAdvancePx(p3, { sizePx: 16, fontVariantNumeric: ['proportional-nums'] }), 8);
  assert.deepEqual(p3.calls, [0x30], 'no digit sweep on the proportional path');
  // Metrics bag and bare numbers still resolve (max digit advance unknown: ch fallback).
  assert.equal(tabularNumericAdvancePx({ chWidth: 9.5 }), 9.5);
  assert.equal(tabularNumericAdvancePx(7), 7);
  assert.equal(tabularNumericAdvancePx(null), 0);
  assert.equal(tabularNumericAdvancePx({}), 0);
});

test('M855: font-variant-numeric keyword normalization (aliases, conflicts, normal)', () => {
  assert.deepEqual(FONT_VARIANT_NUMERIC_KEYWORDS, [
    'normal', 'ordinal', 'slashed-zero', 'lining-nums', 'oldstyle-nums',
    'proportional-nums', 'tabular-nums', 'diagonal-fractions', 'stacked-fractions',
  ]);
  assert.deepEqual(parseFontVariantNumericKeywords('tabular-nums'), ['tabular-nums']);
  assert.deepEqual(parseFontVariantNumericKeywords('  TABULAR-NUMS  slashed-zero '), ['tabular-nums', 'slashed-zero']);
  assert.deepEqual(parseFontVariantNumericKeywords('tnum'), ['tabular-nums'], 'OpenType alias maps to the keyword');
  assert.deepEqual(parseFontVariantNumericKeywords(['lnum', 'zero']), ['lining-nums', 'slashed-zero']);
  assert.deepEqual(parseFontVariantNumericKeywords(['tabular-nums', 'tabular-nums']), ['tabular-nums'], 'duplicates de-duplicated');
  assert.deepEqual(parseFontVariantNumericKeywords('tabular-nums tabular-nums'), ['tabular-nums']);
  assert.deepEqual(parseFontVariantNumericKeywords('normal'), ['normal']);
  assert.deepEqual(parseFontVariantNumericKeywords(['normal']), ['normal']);
  assert.equal(parseFontVariantNumericKeywords('normal tabular-nums'), null, 'normal cannot combine');
  assert.equal(parseFontVariantNumericKeywords('tabular-nums proportional-nums'), null, 'conflicting pair');
  assert.equal(parseFontVariantNumericKeywords('lining-nums oldstyle-nums'), null, 'conflicting pair');
  assert.equal(parseFontVariantNumericKeywords('diagonal-fractions stacked-fractions'), null, 'conflicting pair');
  assert.equal(parseFontVariantNumericKeywords('bogus-nums'), null, 'unknown keyword');
  assert.equal(parseFontVariantNumericKeywords(''), null);
  assert.equal(parseFontVariantNumericKeywords('   '), null);
  assert.equal(parseFontVariantNumericKeywords(null), null);
  assert.equal(parseFontVariantNumericKeywords(42), null);
  assert.equal(parseFontVariantNumericKeywords(['tabular-nums', 42]), null, 'non-string item');
  assert.equal(parseFontVariantNumericKeywords('tabular-nums, slashed-zero'), null, 'comma form is not this grammar');
});

test('M855: isTabularNumeric, feature tags, and feature settings mapping', () => {
  assert.equal(isTabularNumeric('tabular-nums'), true);
  assert.equal(isTabularNumeric(['tnum']), true);
  assert.equal(isTabularNumeric('TABULAR-NUMS'), true);
  assert.equal(isTabularNumeric(['proportional-nums']), false);
  assert.equal(isTabularNumeric('normal'), false);
  assert.equal(isTabularNumeric('tabular-nums proportional-nums'), false, 'invalid combination is not tabular');
  assert.equal(isTabularNumeric(null), false);

  assert.equal(fontNumericFeatureTag('tabular-nums'), 'tnum');
  assert.equal(fontNumericFeatureTag('tnum'), 'tnum');
  assert.equal(fontNumericFeatureTag('slashed-zero'), 'zero');
  assert.equal(fontNumericFeatureTag('lining-nums'), 'lnum');
  assert.equal(fontNumericFeatureTag('oldstyle-nums'), 'onum');
  assert.equal(fontNumericFeatureTag('proportional-nums'), 'pnum');
  assert.equal(fontNumericFeatureTag('ordinal'), 'ordn');
  assert.equal(fontNumericFeatureTag('diagonal-fractions'), 'frac');
  assert.equal(fontNumericFeatureTag('stacked-fractions'), 'afrc');
  assert.equal(fontNumericFeatureTag('normal'), null);
  assert.equal(fontNumericFeatureTag('bogus'), null);
  assert.equal(fontNumericFeatureTag(null), null);

  assert.deepEqual(fontVariantNumericFeatureSettings(['tabular-nums', 'slashed-zero']),
    [{ tag: 'tnum', value: 1 }, { tag: 'zero', value: 1 }]);
  assert.deepEqual(fontVariantNumericFeatureSettings('tnum'), [{ tag: 'tnum', value: 1 }]);
  assert.deepEqual(fontVariantNumericFeatureSettings('normal'), []);
  assert.equal(fontVariantNumericFeatureSettings('tabular-nums proportional-nums'), null);
  assert.equal(fontVariantNumericFeatureSettings('bogus'), null);
});

test('M855: chLengthToPx resolves Nch/Npx/bare numbers and refuses unusable units', () => {
  assert.equal(chLengthToPx('3.5ch', 8), 28);
  assert.equal(chLengthToPx('10ch', 8), 80);
  assert.equal(chLengthToPx('-2ch', 8), -16);
  assert.equal(chLengthToPx('.5ch', 8), 4);
  assert.equal(chLengthToPx('40px', 8), 40, 'px needs no ch unit');
  assert.equal(chLengthToPx('12', 8), 12, 'unitless number is px');
  assert.equal(chLengthToPx(3, 8), 24, 'bare number is a ch amount');
  assert.equal(chLengthToPx(' 4ch ', 8), 32, 'surrounding whitespace trimmed');
  assert.equal(chLengthToPx('4CH', 8), 32, 'unit is case-insensitive');
  assert.equal(chLengthToPx('4ch', 0), null, 'zero ch unit cannot resolve ch, never invents 0');
  assert.equal(chLengthToPx('4ch', -8), null);
  assert.equal(chLengthToPx('2em', 8), null, 'other units stay with their own resolvers');
  assert.equal(chLengthToPx('2rem', 8), null);
  assert.equal(chLengthToPx('50%', 8), null);
  assert.equal(chLengthToPx('auto', 8), null);
  assert.equal(chLengthToPx('calc(2ch + 1px)', 8), null, 'calc stays with evaluateCalc');
  assert.equal(chLengthToPx('', 8), null);
  assert.equal(chLengthToPx(null, 8), null);
  assert.equal(chLengthToPx('4ch', 'x'), null);
  assert.equal(chLengthToPx(Number.NaN, 8), null);
});

test('M855 (rev-m855-r1 P2-1): tabularNumericAdvancePx normalizes the provider-visible face for every declared shape', () => {
  const cases = [
    // String 'proportional-nums' must take the documented fallback (no sweep,
    // face forwarded normalized) — the old code dropped it and injected tabular.
    { face: { fontVariantNumeric: 'proportional-nums' }, expected: ['proportional-nums'], calls: [0x30] },
    // String 'slashed-zero' must survive: tabular is measured *with* it applied.
    { face: { fontVariantNumeric: 'slashed-zero' }, expected: ['slashed-zero', 'tabular-nums'], sweep: true },
    // 'pnum' alias resolves to 'proportional-nums' so the fallback triggers.
    { face: { fontVariantNumeric: ['pnum'] }, expected: ['proportional-nums'], calls: [0x30] },
    { face: { fontVariantNumeric: 'pnum' }, expected: ['proportional-nums'], calls: [0x30] },
    // Resolver default ['normal'] is only valid alone: dropped before appending.
    { face: { fontVariantNumeric: ['normal'] }, expected: ['tabular-nums'], sweep: true },
    { face: { fontVariantNumeric: 'normal' }, expected: ['tabular-nums'], sweep: true },
    // Combined string and case variants forward the normalized array shape.
    { face: { fontVariantNumeric: 'tabular-nums slashed-zero' }, expected: ['tabular-nums', 'slashed-zero'], sweep: true },
    { face: { fontVariantNumeric: ['TABULAR-NUMS'] }, expected: ['tabular-nums'], sweep: true },
    { face: { fontVariantNumeric: 'tnum slashed-zero' }, expected: ['tabular-nums', 'slashed-zero'], sweep: true },
    { face: { fontVariantNumeric: ['slashed-zero'] }, expected: ['slashed-zero', 'tabular-nums'], sweep: true },
    // Undeclared face defaults to ['tabular-nums'].
    { face: {}, expected: ['tabular-nums'], sweep: true },
  ];
  for (const { face, expected, calls, sweep } of cases) {
    const p = makeProvider();
    const label = JSON.stringify(face.fontVariantNumeric);
    assert.equal(tabularNumericAdvancePx(p, { sizePx: 16, ...face }), 8, `${label}: max digit advance`);
    assert.ok(p.faces.length > 0, `${label}: provider was queried`);
    for (const seen of p.faces) {
      assert.deepEqual(seen.fontVariantNumeric, expected, `${label}: provider-visible face normalized`);
    }
    if (calls) assert.deepEqual(p.calls, calls, `${label}: proportional path measures only the zero glyph`);
    if (sweep) assert.equal(p.calls.filter((cp) => cp >= 0x30 && cp <= 0x39).length, 10, `${label}: full digit sweep`);
  }
  // Unparseable declarations degrade without discarding declared keywords:
  // raw array tokens survive (stringified) with 'tabular-nums' appended.
  const raw = makeProvider();
  assert.equal(tabularNumericAdvancePx(raw, { sizePx: 16, fontVariantNumeric: ['bogus-nums'] }), 8);
  for (const seen of raw.faces) {
    assert.deepEqual(seen.fontVariantNumeric, ['bogus-nums', 'tabular-nums']);
  }
  // Non-array unparseable declarations fall back to the plain ch advance.
  const plain = makeProvider();
  assert.equal(tabularNumericAdvancePx(plain, { sizePx: 16, fontVariantNumeric: 'bogus-nums' }), 8);
  assert.deepEqual(plain.calls, [0x30], 'no sweep on the unparseable-string fallback');
});

test('M855 (rev-m855-r1 P2-2): helpers never throw on hostile throwing getters', () => {
  // Throwing chWidth getter on a metrics bag (read sat outside the try/catch).
  const hostileBag = {};
  Object.defineProperty(hostileBag, 'chWidth', { get() { throw new Error('boom'); } });
  assert.equal(chUnitAdvancePx(hostileBag), 0);
  assert.equal(tabularNumericAdvancePx(hostileBag), 0);
  // Throwing getAdvance getter: provider detection must not propagate either.
  const hostileProvider = {};
  Object.defineProperty(hostileProvider, 'getAdvance', { get() { throw new Error('boom'); } });
  assert.equal(chUnitAdvancePx(hostileProvider, { sizePx: 16 }), 0);
  assert.equal(tabularNumericAdvancePx(hostileProvider, { sizePx: 16 }), 0);
  // Throwing fontVariantNumeric getter on the face.
  const hostileFace = {};
  Object.defineProperty(hostileFace, 'fontVariantNumeric', { get() { throw new Error('boom'); } });
  const p = makeProvider();
  assert.doesNotThrow(() => tabularNumericAdvancePx(p, hostileFace));
  assert.equal(tabularNumericAdvancePx(makeProvider(), hostileFace), 8, 'degrades to a plain tabular measurement');
  // Throwing sizePx getter on the face.
  const hostileSize = {};
  Object.defineProperty(hostileSize, 'sizePx', { get() { throw new Error('boom'); } });
  assert.equal(chUnitAdvancePx(makeProvider(), hostileSize), 8);
  assert.equal(tabularNumericAdvancePx(makeProvider(), hostileSize), 8);
});

test('M855 (rev-m855-rtp6 P2): enumerable throwing getters, hostile arrays and Symbol units never throw', () => {
  const boom = () => { throw new Error('boom'); };
  // Object-literal getters are enumerable — `{ ...face }` invokes them, which
  // is exactly how the round-1 tabular spread copies propagated (rev probe).
  const p = makeProvider();
  assert.equal(tabularNumericAdvancePx(p, { get fontVariantNumeric() { boom(); }, sizePx: 16 }), 8);
  assert.equal(tabularNumericAdvancePx(makeProvider(), { get fontSize() { boom(); }, sizePx: 16 }), 8);
  assert.equal(tabularNumericAdvancePx(makeProvider(), { get family() { boom(); }, sizePx: 16 }), 8);
  assert.equal(tabularNumericAdvancePx(7, { get family() { boom(); }, sizePx: 16 }), 7, 'bare number never touches the face');
  assert.equal(chUnitAdvancePx(makeProvider(), { get family() { boom(); }, sizePx: 16 }), 8);
  assert.equal(chUnitAdvancePx(makeProvider(), { get fontFamily() { boom(); }, sizePx: 16 }), 8);
  // Revoked-proxy face: key enumeration throws; degrades to the default face.
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  assert.equal(tabularNumericAdvancePx(makeProvider(), revoked.proxy), 8);
  assert.equal(chUnitAdvancePx(makeProvider(), revoked.proxy), 8);

  // Hostile array index getter in parse / isTabularNumeric / tabular.
  const hostileArray = ['tnum'];
  Object.defineProperty(hostileArray, '0', { get() { throw new Error('idx'); } });
  assert.equal(parseFontVariantNumericKeywords(hostileArray), null);
  assert.equal(isTabularNumeric(hostileArray), false);
  assert.equal(tabularNumericAdvancePx(makeProvider(), { sizePx: 16, fontVariantNumeric: hostileArray }), 8);
  const revokedArray = Proxy.revocable([], {});
  revokedArray.revoke();
  assert.equal(parseFontVariantNumericKeywords(revokedArray.proxy), null);
  assert.equal(isTabularNumeric(revokedArray.proxy), false);

  // Null-prototype unparseable token: String(token) throws; degrade to '' and
  // still append 'tabular-nums' in the provider-visible face.
  const nullProto = makeProvider();
  assert.equal(tabularNumericAdvancePx(nullProto, { sizePx: 16, fontVariantNumeric: [Object.create(null)] }), 8);
  for (const seen of nullProto.faces) {
    assert.deepEqual(seen.fontVariantNumeric, ['', 'tabular-nums']);
  }

  // Symbol / throwing valueOf / null-prototype numeric conversions.
  assert.equal(chLengthToPx('4ch', Symbol('u')), null);
  assert.equal(chLengthToPx('4ch', { valueOf() { boom(); } }), null);
  assert.equal(chLengthToPx('4ch', Object.create(null)), null);
  assert.equal(chLengthToPx(Symbol('v'), 8), null);
  assert.equal(chUnitAdvancePx({ chWidth: Symbol('w') }), 0);
  assert.equal(chUnitAdvancePx({ chWidth: Object.create(null) }), 0);
  assert.equal(chUnitAdvancePx(makeProvider(), { sizePx: Symbol('s') }), 8);
});

test('M855: chUnitAdvancePx honours the fontSize alias like layoutText does', () => {
  const sizes = [];
  const scaled = {
    getAdvance(face, cp) { sizes.push(face.sizePx); return face.sizePx; },
    getMetrics() { return { ascent: 12, descent: 4 }; },
  };
  assert.equal(chUnitAdvancePx(scaled, { fontSize: 20 }), 20, 'fontSize alias reaches the provider as sizePx');
  assert.equal(chUnitAdvancePx(scaled, { fontSize: '24px' }), 24);
  assert.equal(chUnitAdvancePx(scaled, { sizePx: 18, fontSize: 20 }), 18, 'sizePx wins over fontSize');
  assert.equal(tabularNumericAdvancePx(scaled, { fontSize: 22 }), 22);
  // The digit sweep queries the provider once per digit (plus reader probes),
  // so assert the observed sizes rather than an exact call sequence.
  assert.ok(sizes.length >= 4);
  assert.deepEqual(sizes.slice(0, 3), [20, 24, 18]);
  assert.ok(sizes.slice(3).every((s) => s === 22), 'tabular sweep measured at fontSize 22');
});

test('M855: helpers are exported from text-layout.mjs with the documented shapes', () => {
  for (const name of [
    'chUnitAdvancePx', 'chLengthToPx', 'tabularNumericAdvancePx',
    'isTabularNumeric', 'parseFontVariantNumericKeywords',
    'fontNumericFeatureTag', 'fontVariantNumericFeatureSettings',
    'FONT_VARIANT_NUMERIC_KEYWORDS',
  ]) {
    assert.ok(name in textLayoutModule, `${name} exported from text-layout.mjs`);
  }
  assert.equal(textLayoutModule.chUnitAdvancePx, chUnitAdvancePx);
  assert.equal(textLayoutModule.tabularNumericAdvancePx, tabularNumericAdvancePx);
  assert.equal(textLayoutModule.chLengthToPx, chLengthToPx);
  assert.equal(textLayoutModule.isTabularNumeric, isTabularNumeric);
  assert.equal(textLayoutModule.parseFontVariantNumericKeywords, parseFontVariantNumericKeywords);
  assert.equal(textLayoutModule.fontNumericFeatureTag, fontNumericFeatureTag);
  assert.equal(textLayoutModule.fontVariantNumericFeatureSettings, fontVariantNumericFeatureSettings);
  assert.deepEqual(textLayoutModule.FONT_VARIANT_NUMERIC_KEYWORDS, FONT_VARIANT_NUMERIC_KEYWORDS);
  assert.ok(Object.isFrozen(FONT_VARIANT_NUMERIC_KEYWORDS), 'keyword table is frozen');
  // Round trip: provider ch -> length resolution (the style-layer use case).
  const unit = chUnitAdvancePx(makeProvider(), { sizePx: 16 });
  assert.equal(chLengthToPx('12.5ch', unit), 100);
});
