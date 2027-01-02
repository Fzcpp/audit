import test from 'node:test';
import assert from 'node:assert/strict';

import {
  clampFontWeight,
  createMultiFaceResolver,
  filterFacesForCodePoint,
  fontStyleFallbackOrder,
  FONT_STYLE_FALLBACK_ORDER,
  matchBestFontFace,
  normalizeFaceFamilyKey,
  normalizeFaceWeight,
  normalizeFaceWeightRange,
  normalizeUnicodeRange,
  parseUnicodeRangeDescriptor,
  unicodeRangeIncludes,
  normalizeFontFaceOptions,
} from '../../src/air-assembly/font-faces.mjs';
import { buildTestTtf } from './helpers.mjs';

const LATIN = buildTestTtf({ codePoints: [65, 86], advances: [600, 620] });
const CJK = buildTestTtf({ codePoints: [0x4e2d], advances: [1000] });

function face(weight, extra = {}) {
  return { family: 'WaveSans', weight, style: 'normal', ...extra };
}

function match(faces, weight, style = 'normal', extra = {}) {
  return matchBestFontFace(faces, { family: 'WaveSans', weight, style, ...extra });
}

test('clampFontWeight clamps to [1,1000] and maps keywords/garbage', () => {
  assert.equal(clampFontWeight(0), 1);
  assert.equal(clampFontWeight(-50), 1);
  assert.equal(clampFontWeight(2000), 1000);
  assert.equal(clampFontWeight(600), 600);
  assert.equal(clampFontWeight('bold'), 700);
  assert.equal(clampFontWeight('normal'), 400);
  assert.equal(clampFontWeight('450'), 450);
  assert.equal(clampFontWeight(undefined), 400);
  assert.equal(clampFontWeight(null), 400);
  assert.equal(clampFontWeight(Number.NaN), 400);
  assert.equal(clampFontWeight('heavy'), 400);
});

test('normalizeFaceWeightRange parses single values, strings, arrays and rejects inverted ranges', () => {
  assert.deepEqual(normalizeFaceWeightRange(600, 'x', 400), { min: 600, max: 600 });
  assert.deepEqual(normalizeFaceWeightRange('600', 'x', 400), { min: 600, max: 600 });
  assert.deepEqual(normalizeFaceWeightRange('bold', 'x', 400), { min: 700, max: 700 });
  assert.deepEqual(normalizeFaceWeightRange('100 900', 'x', 400), { min: 100, max: 900 });
  assert.deepEqual(normalizeFaceWeightRange([100, 900], 'x', 400), { min: 100, max: 900 });
  assert.deepEqual(normalizeFaceWeightRange(undefined, 'x', 400), { min: 400, max: 400 });
  assert.deepEqual(normalizeFaceWeightRange(undefined, 'x', { min: 100, max: 900 }), { min: 100, max: 900 });
  assert.throws(() => normalizeFaceWeightRange('900 100', 'x', 400), /exceeds/);
  assert.throws(() => normalizeFaceWeightRange([900, 100], 'x', 400), /exceeds/);
  assert.throws(() => normalizeFaceWeightRange('heavy', 'x', 400), /weight/);
  assert.throws(() => normalizeFaceWeightRange('1 2 3', 'x', 400), /weight/);
  assert.throws(() => normalizeFaceWeightRange([500], 'x', 400), /two bounds/);
});

test('weight range faces match any requested weight inside the range and beat outside fallbacks', () => {
  const rangeFace = face(100, { weightMin: 100, weightMax: 900 });
  const regular = face(400);
  const bold = face(700);
  const faces = [regular, rangeFace, bold];
  assert.equal(match(faces, 600), rangeFace);
  assert.equal(match(faces, 100), rangeFace);
  assert.equal(match(faces, 900), rangeFace);
  assert.equal(match(faces, 450), rangeFace);
  assert.equal(match(faces, 2000), rangeFace, 'requested weight clamps to 1000, still inside 100..900? no: 1000 outside, range is nearest below');
});

test('weight range via string descriptor matches through matchBestFontFace', () => {
  const stringRange = face('100 900');
  const regular = face(400);
  assert.equal(match([regular, stringRange], 600), stringRange);
  assert.equal(match([regular, stringRange], 450), stringRange);
  const arrayRange = face([100, 900]);
  assert.equal(match([regular, arrayRange], 350), arrayRange);
});

test('exact weight wins over fallback for every probe weight', () => {
  const faces = [100, 300, 400, 500, 700, 900].map((w) => face(w));
  for (const w of [100, 300, 400, 500, 700, 900]) {
    assert.equal(match(faces, w).weight, w, `exact ${w}`);
  }
});

test('CSS Fonts L4 fallback: w < 400 descends below then ascends above', () => {
  const faces = [100, 300, 400, 500, 700, 900].map((w) => face(w));
  assert.equal(match(faces, 350).weight, 300);
  assert.equal(match(faces, 100).weight, 100);
  assert.equal(match(faces, 250).weight, 100, '250 descends to 100 before ascending to 300');
  const sparse = [400, 700].map((w) => face(w));
  assert.equal(match(sparse, 100).weight, 400, 'no weight below 100, nearest above wins');
  assert.equal(match(sparse, 350).weight, 400);
});

test('CSS Fonts L4 fallback: 400 <= w <= 500 ascends to 500, then descends, then above 500', () => {
  const faces = [100, 300, 400, 500, 700, 900].map((w) => face(w));
  assert.equal(match(faces, 400).weight, 400);
  assert.equal(match(faces, 450).weight, 500);
  assert.equal(match(faces, 500).weight, 500);
  const noMid = [100, 300, 700, 900].map((w) => face(w));
  assert.equal(match(noMid, 400).weight, 300, '400: nothing in [400,500], descend below');
  assert.equal(match(noMid, 450).weight, 300, '450: nothing in [450,500], descend before 700');
  assert.equal(match(noMid, 500).weight, 300);
  const onlyAbove = [700, 900].map((w) => face(w));
  assert.equal(match(onlyAbove, 450).weight, 700, '450 falls through to above-500 ascending');
  const order = [300, 400, 700].map((w) => face(w));
  assert.equal(match(order, 450).weight, 400, '450 prefers descending 400 over ascending above-500 700 when [450,500] empty');
});

test('CSS Fonts L4 fallback: w > 500 ascends at or above w then descends', () => {
  const faces = [100, 300, 400, 500, 700, 900].map((w) => face(w));
  assert.equal(match(faces, 600).weight, 700);
  assert.equal(match(faces, 900).weight, 900);
  assert.equal(match(faces, 501).weight, 700);
  const sparse = [100, 400, 500].map((w) => face(w));
  assert.equal(match(sparse, 600).weight, 500, 'nothing at/above 600, nearest below wins');
  assert.equal(match(sparse, 900).weight, 500);
});

test('weight 600 picks 700 over 400 (the documented wrong-face case)', () => {
  const regular = face(400);
  const bold = face(700);
  assert.equal(match([regular, bold], 600), bold);
  assert.equal(match([bold, regular], 600), bold, 'document order does not override weight rank');
});

test('style fallback order per CSS Fonts for all three requested styles', () => {
  assert.deepEqual(fontStyleFallbackOrder('normal'), ['normal', 'oblique', 'italic']);
  assert.deepEqual(fontStyleFallbackOrder('italic'), ['italic', 'oblique', 'normal']);
  assert.deepEqual(fontStyleFallbackOrder('oblique'), ['oblique', 'italic', 'normal']);
  assert.deepEqual(FONT_STYLE_FALLBACK_ORDER.normal, ['normal', 'oblique', 'italic']);

  const normal = face(400, { style: 'normal' });
  const italic = face(400, { style: 'italic' });
  const oblique = face(400, { style: 'oblique' });
  assert.equal(match([italic, oblique, normal], 400, 'normal'), normal);
  assert.equal(match([italic, oblique], 400, 'normal'), oblique, 'normal request: oblique before italic');
  assert.equal(match([normal, oblique], 400, 'italic'), oblique, 'italic request: oblique before normal');
  assert.equal(match([normal, italic], 400, 'oblique'), italic, 'oblique request: italic before normal');
  assert.equal(match([oblique, normal], 400, 'italic'), oblique);
  assert.equal(match([normal], 400, 'italic'), normal, 'single style falls back to whatever exists');
});

test('oblique angle descriptors normalize to oblique style group', () => {
  const config = normalizeFontFaceOptions({
    fontFaces: [
      { family: 'WaveSans', bytes: LATIN, style: 'oblique 10deg' },
      { family: 'WaveSans', bytes: LATIN, style: 'normal' },
    ],
  });
  assert.equal(config.faces[0].style, 'oblique');
  assert.equal(config.faces[0].styleAngle, 10);
  assert.equal(config.faces[1].style, 'normal');
  const obliqueFace = { family: 'WaveSans', weight: 400, style: 'oblique 20deg' };
  const normalFace = face(400);
  assert.equal(match([normalFace, obliqueFace], 400, 'italic'), obliqueFace);
});

test('unicode-range parsing covers single, range, wildcard and comma lists', () => {
  assert.deepEqual(parseUnicodeRangeDescriptor('U+4E2D'), { ranges: [[0x4e2d, 0x4e2d]], invalid: false });
  assert.deepEqual(parseUnicodeRangeDescriptor('U+4E00-9FFF'), { ranges: [[0x4e00, 0x9fff]], invalid: false });
  assert.deepEqual(parseUnicodeRangeDescriptor('U+4??'), { ranges: [[0x400, 0x4ff]], invalid: false });
  assert.deepEqual(parseUnicodeRangeDescriptor('U+00-FF, U+4E00-9FFF'), {
    ranges: [[0x00, 0xff], [0x4e00, 0x9fff]],
    invalid: false,
  });
  assert.deepEqual(parseUnicodeRangeDescriptor(undefined), { ranges: [[0, 0x10ffff]], invalid: false });
  assert.equal(parseUnicodeRangeDescriptor('bogus').invalid, true);
  assert.equal(parseUnicodeRangeDescriptor('U+9FFF-4E00').invalid, true);
  assert.deepEqual(normalizeUnicodeRange('U+0041'), [[0x41, 0x41]]);
  assert.throws(() => normalizeUnicodeRange('bogus'), /unicode-range/);
  assert.throws(() => normalizeUnicodeRange(42), /unicode-range/);
});

test('unicodeRangeIncludes honors parsed ranges and the default range', () => {
  const cjk = normalizeUnicodeRange('U+4E00-9FFF');
  assert.equal(unicodeRangeIncludes(cjk, 0x4e2d), true);
  assert.equal(unicodeRangeIncludes(cjk, 65), false);
  const single = normalizeUnicodeRange('U+4E2D');
  assert.equal(unicodeRangeIncludes(single, 0x4e2d), true);
  assert.equal(unicodeRangeIncludes(single, 0x4e2e), false);
  const wild = normalizeUnicodeRange('U+4??');
  assert.equal(unicodeRangeIncludes(wild, 0x400), true);
  assert.equal(unicodeRangeIncludes(wild, 0x4ff), true);
  assert.equal(unicodeRangeIncludes(wild, 0x500), false);
  assert.equal(unicodeRangeIncludes(null, 0x10ffff), true);
  assert.equal(unicodeRangeIncludes(undefined, 65), true);
  assert.equal(unicodeRangeIncludes(null, -1), false);
  assert.equal(unicodeRangeIncludes(null, 0x110000), false);
  assert.equal(unicodeRangeIncludes(null, 65.5), false);
});

test('missing unicode-range descriptor defaults to U+0-10FFFF on normalized faces', () => {
  const config = normalizeFontFaceOptions({
    fontFaces: [{ family: 'WaveSans', bytes: LATIN }],
  });
  assert.deepEqual(config.faces[0].unicodeRange, [[0, 0x10ffff]]);
  assert.equal(unicodeRangeIncludes(config.faces[0].unicodeRange, 0x4e2d), true);
  assert.equal(unicodeRangeIncludes(config.faces[0].unicodeRange, 0x10ffff), true);
});

test('code point matching excludes faces whose unicode-range excludes the code point', () => {
  const latinOnly = face(400, { unicodeRange: 'U+0000-00FF' });
  const cjkOnly = face(400, { unicodeRange: 'U+4E00-9FFF' });
  const faces = [latinOnly, cjkOnly];
  assert.deepEqual(filterFacesForCodePoint(faces, 65), [latinOnly]);
  assert.deepEqual(filterFacesForCodePoint(faces, 0x4e2d), [cjkOnly]);
  assert.deepEqual(filterFacesForCodePoint(faces, 0x1f600), []);
  assert.equal(match(faces, 400, 'normal', { codePoint: 0x4e2d }), cjkOnly);
  assert.equal(match(faces, 400, 'normal', { codePoint: 65 }), latinOnly);
  assert.equal(match(faces, 400), latinOnly, 'without a code point the first face in order wins the tie');
});

test('family normalization is case-insensitive and strips quotes', () => {
  assert.equal(normalizeFaceFamilyKey('WaveSans'), 'wavesans');
  assert.equal(normalizeFaceFamilyKey('"WaveSans"'), 'wavesans');
  assert.equal(normalizeFaceFamilyKey("'Wave Sans'"), 'wave sans');
  assert.equal(normalizeFaceFamilyKey('  "WAVESANS"  '), 'wavesans');
  assert.equal(normalizeFaceFamilyKey(42), '');
  const quoted = { family: '"WaveSans"', weight: 400, style: 'normal' };
  const plain = face(400);
  assert.equal(matchBestFontFace([quoted], { family: 'wavesans', weight: 400, style: 'normal' }), quoted);
  assert.equal(matchBestFontFace([plain], { family: '"WAVESANS"', weight: 400, style: 'normal' }), plain);
  assert.equal(matchBestFontFace([plain], { family: 'OtherSans', weight: 400, style: 'normal' }), null);
});

test('normalizeFontFaceOptions stores weight ranges, oblique angles and unicode ranges', () => {
  const config = normalizeFontFaceOptions({
    fontFaces: [
      { family: 'WaveSans', bytes: LATIN, weight: '100 900', unicodeRange: 'U+4E00-9FFF, U+0041' },
      { family: 'WaveSans', bytes: LATIN, weight: 400, style: 'oblique 14deg', stretch: 'condensed' },
    ],
  });
  const rangeFace = config.faces[0];
  assert.equal(rangeFace.weight, 100, 'legacy weight keeps the range minimum');
  assert.equal(rangeFace.weightMin, 100);
  assert.equal(rangeFace.weightMax, 900);
  assert.equal(rangeFace.weightRange, '100 900');
  assert.deepEqual(rangeFace.unicodeRange, [[0x41, 0x41], [0x4e00, 0x9fff]]);
  const obliqueFace = config.faces[1];
  assert.equal(obliqueFace.weight, 400);
  assert.equal(obliqueFace.weightMin, 400);
  assert.equal(obliqueFace.weightMax, 400);
  assert.equal(obliqueFace.style, 'oblique');
  assert.equal(obliqueFace.styleAngle, 14);
  assert.equal(obliqueFace.stretch, 'condensed');
  assert.equal(config.matchBestFace({ family: 'WAVESANS', weight: 600, style: 'normal' }), rangeFace,
    'config helper honors the weight range over the oblique 400 face');
});

test('normalizeFontFaceOptions rejects malformed weight ranges and unicode ranges', () => {
  assert.throws(
    () => normalizeFontFaceOptions({ fontFaces: [{ family: 'X', bytes: LATIN, weight: '900 100' }] }),
    /exceeds/,
  );
  assert.throws(
    () => normalizeFontFaceOptions({ fontFaces: [{ family: 'X', bytes: LATIN, weight: 0 }] }),
    /weight/,
  );
  assert.throws(
    () => normalizeFontFaceOptions({ fontFaces: [{ family: 'X', bytes: LATIN, unicodeRange: 'nope' }] }),
    /unicodeRange/,
  );
  assert.throws(
    () => normalizeFontFaceOptions({ fontFaces: [{ family: 'X', bytes: LATIN, style: 'slanted' }] }),
    /style/,
  );
});

test('multi-face resolver excludes unicode-range-incompatible faces per code point', () => {
  const config = normalizeFontFaceOptions({
    fontFaces: [
      { family: 'LatinWave', bytes: LATIN, unicodeRange: 'U+0000-00FF' },
      { family: 'CjkWave', bytes: CJK, unicodeRange: 'U+4E00-9FFF' },
    ],
    fontFamilies: [{ family: 'LatinWave', fallback: ['CjkWave'] }],
  });
  const resolver = createMultiFaceResolver(config);
  assert.equal(resolver.faceForCodePoint('LatinWave', { weight: 400, style: 'normal' }, 65).family, 'LatinWave');
  assert.equal(resolver.faceForCodePoint('LatinWave', { weight: 400, style: 'normal' }, 0x4e2d).family, 'CjkWave');
  assert.equal(resolver.pickBestFace('LatinWave', { weight: 400, style: 'normal', codePoint: 0x4e2d }).family, 'CjkWave');
  assert.equal(resolver.pickBestFace('LatinWave', { weight: 400, style: 'normal', codePoint: 0x1f600 }), null,
    'pickBestFace fails closed when no chain face covers the code point range');
  assert.deepEqual(
    resolver.filterForCodePoint(resolver.chainFor('LatinWave', 400, 'normal'), 0x4e2d).map((f) => f.family),
    ['CjkWave'],
  );
  assert.equal(
    resolver.faceForCodePoint('LatinWave', { weight: 400, style: 'normal' }, 0x1f600).family,
    'LatinWave',
    'faceForCodePoint keeps the legacy chain-head fallback when nothing covers the code point',
  );
});

test('matchBestFontFace and filterFacesForCodePoint fail closed on throwing getters', () => {
  const hostileCause = new Error('hostile weight');
  const hostile = {
    family: 'WaveSans',
    style: 'normal',
    get weight() { throw hostileCause; },
  };
  const good = face(400);
  assert.throws(() => match([hostile, good], 400), (err) => {
    assert.equal(err.code, 'AIR_ASSEMBLY_INVALID_OPTIONS');
    assert.equal(err.cause, hostileCause);
    return true;
  });

  const familyCause = new Error('hostile family');
  const hostileFamily = {
    weight: 400,
    get family() { throw familyCause; },
  };
  assert.throws(() => matchBestFontFace([hostileFamily], { family: 'WaveSans', weight: 400 }), (err) => {
    assert.equal(err.code, 'AIR_ASSEMBLY_INVALID_OPTIONS');
    assert.equal(err.cause, familyCause);
    return true;
  });

  const rangeCause = new Error('hostile range');
  const hostileRange = {
    family: 'WaveSans',
    weight: 400,
    style: 'normal',
    get unicodeRange() { throw rangeCause; },
  };
  assert.throws(() => filterFacesForCodePoint([hostileRange], 65), (err) => {
    assert.equal(err.code, 'AIR_ASSEMBLY_INVALID_OPTIONS');
    assert.equal(err.cause, rangeCause);
    return true;
  });
  assert.throws(() => match(facesWith(hostileRange), 400, 'normal', { codePoint: 65 }), (err) => {
    assert.equal(err.code, 'AIR_ASSEMBLY_INVALID_OPTIONS');
    assert.equal(err.cause, rangeCause);
    return true;
  });

  assert.equal(matchBestFontFace(null, { weight: 400 }), null);
  assert.equal(matchBestFontFace([], { weight: 400 }), null);
  assert.equal(matchBestFontFace([null, 42, 'x'], { weight: 400 }), null);
  assert.deepEqual(filterFacesForCodePoint(null, 65), []);

  const optCause = new Error('hostile options');
  const hostileOptions = { get weight() { throw optCause; } };
  assert.throws(() => matchBestFontFace([good], hostileOptions), (err) => {
    assert.equal(err.code, 'AIR_ASSEMBLY_INVALID_OPTIONS');
    assert.equal(err.cause, optCause);
    return true;
  });
});

function facesWith(...items) {
  return items;
}

test('normalizeFaceWeight legacy export stays single-value compatible', () => {
  assert.equal(normalizeFaceWeight(700, 'x', 400), 700);
  assert.equal(normalizeFaceWeight('bold', 'x', 400), 700);
  assert.equal(normalizeFaceWeight(undefined, 'x', 400), 400);
  assert.throws(() => normalizeFaceWeight('100 900', 'x', 400), /weight/);
});
