import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createMultiFaceResolver,
  filterFacesForCodePoint,
  matchBestFontFace,
  normalizeUnicodeRange,
  normalizeFontFaceOptions,
  parseUnicodeRangeDescriptor,
  unicodeRangeIncludes,
} from '../../src/air-assembly/font-faces.mjs';
import { buildTestTtf } from './helpers.mjs';

const DIGITS = buildTestTtf({ codePoints: [0x30, 0x31, 0x32], advances: [500, 520, 540] });
const ONLY_ZERO = buildTestTtf({ codePoints: [0x30], advances: [500] });
const CJK = buildTestTtf({ codePoints: [0x4e2d, 0x5b57], advances: [1000, 1000] });
const LATIN = buildTestTtf({ codePoints: [65, 86], advances: [600, 620] });

function rangeFace(extra = {}) {
  return { family: 'SubsetSans', weight: 400, style: 'normal', unicodeRange: 'U+0030-0039', ...extra };
}

function configWith(fontFaces, extra = {}) {
  return normalizeFontFaceOptions({ fontFaces, ...extra });
}

test('M1038 unicode-range: U+0025-00FF inclusive bounds, lowercase u+, comma list, wildcard', () => {
  assert.deepEqual(normalizeUnicodeRange('U+0025-00FF'), [[0x25, 0xff]]);
  assert.equal(unicodeRangeIncludes(normalizeUnicodeRange('U+0025-00FF'), 0x25), true, 'lo bound inclusive');
  assert.equal(unicodeRangeIncludes(normalizeUnicodeRange('U+0025-00FF'), 0xff), true, 'hi bound inclusive');
  assert.equal(unicodeRangeIncludes(normalizeUnicodeRange('U+0025-00FF'), 0x24), false);
  assert.equal(unicodeRangeIncludes(normalizeUnicodeRange('U+0025-00FF'), 0x100), false);
  assert.equal(unicodeRangeIncludes(normalizeUnicodeRange('U+0025-00FF'), 0x5b57), false, 'CJK char not in Latin subset');

  assert.deepEqual(normalizeUnicodeRange('u+30-39'), [[0x30, 0x39]], 'case-insensitive u+ prefix');
  assert.deepEqual(normalizeUnicodeRange('U+30-39, U+4E00-9FFF'), [[0x30, 0x39], [0x4e00, 0x9fff]]);
  assert.deepEqual(normalizeUnicodeRange('U+4??'), [[0x400, 0x4ff]], 'each ? expands a 0..F nibble');
  assert.equal(unicodeRangeIncludes(normalizeUnicodeRange('U+4??'), 0x4ff), true);
  assert.equal(unicodeRangeIncludes(normalizeUnicodeRange('U+4??'), 0x500), false);
  assert.deepEqual(normalizeUnicodeRange('U+1F6??'), [[0x1f600, 0x1f6ff]]);
  assert.deepEqual(parseUnicodeRangeDescriptor('U+4??'), { ranges: [[0x400, 0x4ff]], invalid: false });
  assert.equal(parseUnicodeRangeDescriptor('U+??????').invalid, true, 'wildcard covering beyond U+10FFFF is invalid');
  assert.equal(parseUnicodeRangeDescriptor('U+110000').invalid, true);
  assert.equal(parseUnicodeRangeDescriptor('U+4?2').invalid, true, 'hex after ? is not a valid wildcard');
});

test('M1038 unicode-range is per code point: CJK-first face is skipped for digits', () => {
  const cjkFirst = { family: 'SubsetSans', weight: 400, style: 'normal', unicodeRange: 'U+4E00-9FFF' };
  const latinSecond = rangeFace({ unicodeRange: 'U+0000-00FF' });
  const faces = [cjkFirst, latinSecond];
  assert.deepEqual(filterFacesForCodePoint(faces, 0x35), [latinSecond], 'digit 5 must not use the CJK-only face');
  assert.deepEqual(filterFacesForCodePoint(faces, 0x5b57), [cjkFirst], 'CJK char must use the CJK face even though it is first');
  assert.equal(
    matchBestFontFace(faces, { family: 'SubsetSans', weight: 400, style: 'normal', codePoint: 0x35 }),
    latinSecond,
  );
  assert.equal(
    matchBestFontFace(faces, { family: 'SubsetSans', weight: 400, style: 'normal', codePoint: 0x5b57 }),
    cjkFirst,
  );
  const digitsFirst = [latinSecond, cjkFirst];
  assert.equal(
    matchBestFontFace(digitsFirst, { family: 'SubsetSans', weight: 400, codePoint: 0x5b57 }),
    cjkFirst,
    'later CJK face still wins for a CJK code point (not a whole-run filter)',
  );
  assert.equal(
    matchBestFontFace(digitsFirst, { family: 'SubsetSans', weight: 400, codePoint: 0x30 }),
    latinSecond,
  );
});

test('M1038 same-family subset faces: digits face vs CJK face via resolver', () => {
  const config = configWith([
    { family: 'SubsetSans', bytes: DIGITS, unicodeRange: 'U+0030-0039', weight: 400 },
    { family: 'SubsetSans', bytes: CJK, unicodeRange: 'U+4E00-9FFF', weight: 400 },
  ]);
  const digitsFace = config.faces[0];
  const cjkFace = config.faces[1];
  const resolver = createMultiFaceResolver(config);

  assert.deepEqual(
    resolver.chainFor('SubsetSans', 400, 'normal'),
    [digitsFace, cjkFace],
    'chain keeps both same-family subset faces, not just the stack-collapsed best',
  );
  assert.equal(resolver.faceForCodePoint('SubsetSans', { weight: 400, style: 'normal' }, 0x31), digitsFace);
  assert.equal(resolver.faceForCodePoint('SubsetSans', { weight: 400, style: 'normal' }, 0x5b57), cjkFace);
  assert.equal(resolver.pickBestFace('SubsetSans', { weight: 400, style: 'normal', codePoint: 0x39 }), digitsFace);
  assert.equal(resolver.pickBestFace('SubsetSans', { weight: 400, style: 'normal', codePoint: 0x4e2d }), cjkFace);
  assert.equal(
    resolver.pickBestFace('SubsetSans', { weight: 400, style: 'normal', codePoint: 0x1f600 }),
    null,
    'no configured face covers emoji via unicode-range: pickBestFace fails closed',
  );
  assert.deepEqual(
    resolver.filterForCodePoint(resolver.chainFor('SubsetSans', 400, 'normal'), 0x5b57),
    [cjkFace],
  );

  const reversed = configWith([
    { family: 'SubsetSans', bytes: CJK, unicodeRange: 'U+4E00-9FFF', weight: 400 },
    { family: 'SubsetSans', bytes: DIGITS, unicodeRange: 'U+0030-0039', weight: 400 },
  ]);
  const r2 = createMultiFaceResolver(reversed);
  assert.equal(r2.faceForCodePoint('SubsetSans', { weight: 400 }, 0x30), reversed.faces[1]);
  assert.equal(r2.faceForCodePoint('SubsetSans', { weight: 400 }, 0x5b57), reversed.faces[0]);
});

test('M1038 cross-family fallback: Latin primary does not steal CJK, CJK later in stack still selected', () => {
  const config = configWith([
    { family: 'LatinWave', bytes: LATIN, unicodeRange: 'U+0000-00FF', weight: 400 },
    { family: 'CjkWave', bytes: CJK, unicodeRange: 'U+4E00-9FFF', weight: 400 },
  ], { fontFamilies: [{ family: 'LatinWave', fallback: ['CjkWave'] }] });
  const resolver = createMultiFaceResolver(config);
  assert.equal(resolver.faceForCodePoint('LatinWave', { weight: 400 }, 65).family, 'LatinWave');
  assert.equal(resolver.faceForCodePoint('LatinWave', { weight: 400 }, 0x30).family, 'LatinWave');
  assert.equal(resolver.faceForCodePoint('LatinWave', { weight: 400 }, 0x5b57).family, 'CjkWave');
  assert.equal(resolver.pickBestFace('LatinWave', { weight: 400, codePoint: 0x5b57 }).family, 'CjkWave');
  assert.equal(resolver.pickBestFace('LatinWave', { weight: 400, codePoint: 0x1f600 }), null);
  assert.equal(resolver.faceForCodePoint('Mystery, LatinWave', { weight: 400 }, 0x5b57).family, 'CjkWave');
  assert.equal(resolver.faceForCodePoint('Mystery, LatinWave', { weight: 400 }, 65).family, 'LatinWave');
});

test('M1038 cmap coverage still gates inside the unicode-range-eligible set', () => {
  const config = configWith([
    { family: 'SubsetSans', bytes: ONLY_ZERO, unicodeRange: 'U+0030-0039', weight: 400 },
    { family: 'SubsetSans', bytes: DIGITS, unicodeRange: 'U+0030-0039', weight: 400 },
  ]);
  const resolver = createMultiFaceResolver(config);
  assert.equal(resolver.coverageOf(config.faces[0], 0x31), false, 'first bytes lack digit 1 in cmap');
  assert.equal(resolver.coverageOf(config.faces[1], 0x31), true);
  assert.equal(
    resolver.faceForCodePoint('SubsetSans', { weight: 400 }, 0x31),
    config.faces[1],
    'unicode-range alone does not override a cmap miss when a later eligible face covers',
  );
  assert.equal(resolver.faceForCodePoint('SubsetSans', { weight: 400 }, 0x30), config.faces[0]);
});

test('M1038 weight range interval: 100 900 covers 700 inside a subset match, single 400 does not', () => {
  const config = configWith([
    { family: 'SubsetSans', bytes: DIGITS, unicodeRange: 'U+0030-0039', weight: '100 900' },
    { family: 'SubsetSans', bytes: DIGITS, unicodeRange: 'U+0030-0039', weight: 700 },
    { family: 'SubsetSans', bytes: CJK, unicodeRange: 'U+4E00-9FFF', weight: 400 },
  ]);
  const rangeDigit = config.faces[0];
  assert.equal(rangeDigit.weightMin, 100);
  assert.equal(rangeDigit.weightMax, 900);
  const resolver = createMultiFaceResolver(config);
  assert.equal(
    resolver.pickBestFace('SubsetSans', { weight: 700, codePoint: 0x35 }),
    rangeDigit,
    'requested 700 is strictly inside the 100..900 interval',
  );
  assert.equal(resolver.pickBestFace('SubsetSans', { weight: 600, codePoint: 0x35 }), rangeDigit);
  assert.equal(resolver.pickBestFace('SubsetSans', { weight: 950, codePoint: 0x35 }), rangeDigit,
    '950 is outside the interval but the range face is still nearest-below vs 700 below-distance tie order');
  assert.equal(resolver.pickBestFace('SubsetSans', { weight: 700, codePoint: 0x5b57 }), config.faces[2],
    'weight matching never pulls a CJK code point onto the digits-range face');

  const singleOnly = configWith([
    { family: 'SubsetSans', bytes: DIGITS, unicodeRange: 'U+0030-0039', weight: 400 },
  ]);
  const rSingle = createMultiFaceResolver(singleOnly);
  assert.equal(rSingle.pickBestFace('SubsetSans', { weight: 700, codePoint: 0x35 }), singleOnly.faces[0],
    'a lone 400 face is still the fallback for 700 (nothing better exists)');

  const no700 = configWith([
    { family: 'SubsetSans', bytes: DIGITS, unicodeRange: 'U+0030-0039', weight: 400 },
    { family: 'SubsetSans', bytes: DIGITS, unicodeRange: 'U+0030-0039', weight: '100 900' },
  ]);
  const rNo700 = createMultiFaceResolver(no700);
  assert.equal(
    rNo700.pickBestFace('SubsetSans', { weight: 700, codePoint: 0x35 }),
    no700.faces[1],
    'interval face beats single 400 for request 700 (single 400 does not cover 700)',
  );
});

test('M1038 style matching stays inside the unicode-range subset', () => {
  const config = configWith([
    { family: 'SubsetSans', bytes: DIGITS, unicodeRange: 'U+0030-0039', style: 'normal' },
    { family: 'SubsetSans', bytes: DIGITS, unicodeRange: 'U+0030-0039', style: 'italic' },
    { family: 'SubsetSans', bytes: CJK, unicodeRange: 'U+4E00-9FFF', style: 'italic' },
  ]);
  const resolver = createMultiFaceResolver(config);
  assert.equal(resolver.pickBestFace('SubsetSans', { weight: 400, style: 'italic', codePoint: 0x31 }), config.faces[1]);
  assert.equal(resolver.pickBestFace('SubsetSans', { weight: 400, style: 'normal', codePoint: 0x31 }), config.faces[0]);
  assert.equal(resolver.pickBestFace('SubsetSans', { weight: 400, style: 'italic', codePoint: 0x5b57 }), config.faces[2]);
  assert.equal(
    resolver.pickBestFace('SubsetSans', { weight: 400, style: 'normal', codePoint: 0x5b57 }),
    config.faces[2],
    'normal request falls back to the only CJK-range face (italic) instead of a normal digits face',
  );
});

test('M1038 omitted/descriptor unicode-range: default covers all, explicit pairs and aliases work', () => {
  const noRange = configWith([{ family: 'AnySans', bytes: LATIN, weight: 400 }]);
  assert.deepEqual(noRange.faces[0].unicodeRange, [[0, 0x10ffff]]);
  assert.equal(unicodeRangeIncludes(noRange.faces[0].unicodeRange, 0x5b57), true);
  assert.equal(unicodeRangeIncludes(noRange.faces[0].unicodeRange, 0x1f600), true);

  const pairList = configWith([
    { family: 'PairSans', bytes: DIGITS, weight: 400, unicodeRange: [[0x30, 0x39], [0x4e00, 0x9fff]] },
  ]);
  assert.deepEqual(pairList.faces[0].unicodeRange, [[0x30, 0x39], [0x4e00, 0x9fff]]);
  assert.equal(unicodeRangeIncludes(pairList.faces[0].unicodeRange, 0x35), true);
  assert.equal(unicodeRangeIncludes(pairList.faces[0].unicodeRange, 0x5b57), true);
  assert.equal(unicodeRangeIncludes(pairList.faces[0].unicodeRange, 65), false);

  const alias = configWith([
    { family: 'AliasSans', bytes: DIGITS, weight: 400, 'unicode-range': 'U+0030-0039' },
  ]);
  assert.deepEqual(alias.faces[0].unicodeRange, [[0x30, 0x39]]);
  const aliasResolver = createMultiFaceResolver(alias);
  assert.equal(aliasResolver.pickBestFace('AliasSans', { weight: 400, codePoint: 0x35 }), alias.faces[0]);
  assert.equal(aliasResolver.pickBestFace('AliasSans', { weight: 400, codePoint: 0x5b57 }), null);

  assert.throws(
    () => configWith([{ family: 'BadSans', bytes: DIGITS, unicodeRange: 'U+110000' }]),
    /unicodeRange/,
  );
});

test('M1038 hostile family getter: resolver fails closed with typed error and cause', () => {
  const config = configWith([
    { family: 'SubsetSans', bytes: DIGITS, unicodeRange: 'U+0030-0039', weight: 400 },
  ]);
  const subFace = config.faces[0];
  const familyBoom = new Error('hostile family getter');
  let subFaceReads = 0;
  const trackedSubFace = {
    ...subFace,
    get family() {
      subFaceReads += 1;
      return subFace.family;
    },
  };
  const hostile = { weight: 400, style: 'normal' };
  Object.defineProperty(hostile, 'family', {
    get() { throw familyBoom; },
  });
  config.faces = [hostile, trackedSubFace];
  const origResolveChain = config.stack.resolveChain;
  config.stack.resolveChain = () => [];
  try {
    const resolver = createMultiFaceResolver(config);
    const isTypedChainError = (err) => err
      && err.name === 'AirAssemblyError'
      && err.code === 'AIR_ASSEMBLY_INVALID_OPTIONS'
      && err.message.includes('chainFor: hostile family getter')
      && err.cause === familyBoom;
    assert.throws(() => resolver.chainFor('SubsetSans', 400, 'normal'), isTypedChainError);
    assert.equal(subFaceReads, 0, 'sibling face is never used as a fallback once a hostile getter throws');
  } finally {
    config.stack.resolveChain = origResolveChain;
  }

  const resolver = createMultiFaceResolver(config);
  assert.throws(
    () => resolver.faceForCodePoint('SubsetSans', { weight: 400, style: 'normal' }, 0x31),
    (err) => Boolean(err && err.cause === familyBoom),
  );
  assert.throws(
    () => resolver.pickBestFace('SubsetSans', { weight: 400, style: 'normal', codePoint: 0x31 }),
    (err) => Boolean(err && err.cause === familyBoom),
  );
});

test('M1038 late-throwing family getter: sort comparator path fails closed with cause', () => {
  const config = configWith([
    { family: 'SubsetSans', bytes: DIGITS, unicodeRange: 'U+0030-0039', weight: 400 },
  ]);
  const subFace = config.faces[0];
  let reads = 0;
  const lateBoom = new Error('late hostile family getter');
  const hostile = { weight: 400, style: 'normal' };
  Object.defineProperty(hostile, 'family', {
    get() {
      reads += 1;
      if (reads > 3) throw lateBoom;
      return 'SubsetSans';
    },
  });
  config.faces = [hostile, subFace];
  const origResolveChain = config.stack.resolveChain;
  config.stack.resolveChain = () => [];
  try {
    const resolver = createMultiFaceResolver(config);
    assert.throws(
      () => resolver.faceForCodePoint('SubsetSans', { weight: 400, style: 'normal' }, 0x31),
      (err) => {
        assert.equal(err, lateBoom, 'late family getter fault propagates to caller instead of skipping face');
        return true;
      },
    );
  } finally {
    config.stack.resolveChain = origResolveChain;
  }

  reads = 0;
  const pickConfig = configWith([
    { family: 'SubsetSans', bytes: DIGITS, unicodeRange: 'U+0030-0039', weight: 400 },
  ]);
  pickConfig.faces = [hostile, pickConfig.faces[0]];
  const pickResolver = createMultiFaceResolver(pickConfig);
  assert.throws(
    () => pickResolver.pickBestFace('SubsetSans', { weight: 400, style: 'normal', codePoint: 0x31 }),
    (err) => {
      assert.ok(err instanceof Error);
      assert.ok(/hostile family getter/.test(err.message) || err.cause === lateBoom);
      return true;
    },
  );
});
