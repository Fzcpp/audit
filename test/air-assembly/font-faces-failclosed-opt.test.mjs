import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createMultiFaceResolver,
  encodeFontFamilySideTableValue,
  faceUnicodeRangeRanges,
  filterFacesForCodePoint,
  fontFaceDescriptorFromCssRule,
  fontStyleFallbackOrder,
  matchBestFontFace,
  normalizeFaceFamilyKey,
  normalizeFaceStyle,
  normalizeFaceWeightRange,
  normalizeFontFaceOptions,
  normalizeStyleForMatch,
} from '../../src/air-assembly/font-faces.mjs';
import { AIR_ASSEMBLY_ERROR, AirAssemblyError } from '../../src/air-assembly/errors.mjs';
import { buildTestTtf } from './helpers.mjs';

const BASE_SHA = '8af3cab29f07f0321006cf95a27db8d51891a256';

const LATIN = buildTestTtf({ codePoints: [65, 86], advances: [600, 620] });
const CJK = buildTestTtf({ codePoints: [0x4e2d], advances: [1000] });

function expectTypedCode(error, code, cause) {
  assert.ok(error instanceof AirAssemblyError, `expected AirAssemblyError, got ${error && error.name}`);
  assert.equal(error.code, code);
  if (cause !== undefined) assert.equal(error.cause, cause);
  return true;
}

test('BASE_SHA pin and CSS Fonts L4 weight/style matching spec semantics remain intact', () => {
  assert.equal(BASE_SHA, '8af3cab29f07f0321006cf95a27db8d51891a256');
  const faces = [100, 300, 400, 500, 700, 900].map((weight) => ({ family: 'SpecSans', weight, style: 'normal' }));
  assert.equal(matchBestFontFace(faces, { family: 'SpecSans', weight: 450 }).weight, 500);
  assert.equal(matchBestFontFace(faces, { family: 'SpecSans', weight: 250 }).weight, 100);
  assert.equal(matchBestFontFace(faces, { family: 'SpecSans', weight: 600 }).weight, 700);
  assert.deepEqual(fontStyleFallbackOrder('italic'), ['italic', 'oblique', 'normal']);
  assert.equal(fontFaceDescriptorFromCssRule({ src: 'url(a.woff2)' }), null);
  assert.deepEqual(filterFacesForCodePoint(null, 65), []);
  assert.equal(matchBestFontFace([], { weight: 400 }), null);
});

test('mutation negative: throwing descriptor getters fail closed with cause and sibling fallback never runs', () => {
  const weightCause = new Error('hostile weight getter mutation');
  let siblingReads = 0;
  const sibling = {
    family: 'MutantSans',
    get weight() { siblingReads += 1; return 400; },
    weightMin: 400,
    weightMax: 400,
    style: 'normal',
  };
  const hostile = {
    family: 'MutantSans',
    style: 'normal',
    get weight() { throw weightCause; },
  };
  const opts = { family: 'MutantSans', weight: 400 };
  for (let i = 0; i < 2; i += 1) {
    assert.throws(
      () => matchBestFontFace([hostile, sibling], opts),
      (err) => expectTypedCode(err, AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, weightCause),
    );
  }
  assert.equal(siblingReads, 0, 'fallback sibling face must never be selected/read');

  let familyFallbackCalls = 0;
  const familyCause = new Error('family getter mutation');
  const hostileFamily = {
    get family() { throw familyCause; },
    weight: 400,
    style: 'normal',
    get weightMin() { familyFallbackCalls += 1; return 400; },
  };
  assert.throws(
    () => matchBestFontFace([hostileFamily, sibling], { family: 'MutantSans', weight: 400 }),
    (err) => expectTypedCode(err, AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, familyCause),
  );
  assert.equal(familyFallbackCalls, 0);

  const rangeCause = new Error('unicodeRange getter mutation');
  let otherFaceReads = 0;
  const rangeHostile = {
    family: 'MutantSans',
    weight: 400,
    style: 'normal',
    get unicodeRange() { throw rangeCause; },
  };
  const otherFace = {
    family: 'MutantSans',
    get weight() { otherFaceReads += 1; return 400; },
    unicodeRange: [[0, 0x7f]],
  };
  assert.throws(
    () => filterFacesForCodePoint([rangeHostile, otherFace], 65),
    (err) => expectTypedCode(err, AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, rangeCause),
  );
  assert.throws(
    () => faceUnicodeRangeRanges(rangeHostile),
    (err) => err === rangeCause,
  );
  assert.equal(otherFaceReads, 0);
});

test('options getter, bytesByUrl Map.get and kernel stack failures propagate typed errors with cause', () => {
  const optCause = new Error('options weight getter panic');
  assert.throws(
    () => matchBestFontFace([{ family: 'K', weight: 400, style: 'normal' }], {
      family: 'K',
      get weight() { throw optCause; },
    }),
    (err) => expectTypedCode(err, AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, optCause),
  );

  const mapCause = new Error('bytesByUrl Map.get backend failure');
  const hostileMap = new Map();
  hostileMap.get = () => { throw mapCause; };
  assert.throws(
    () => fontFaceDescriptorFromCssRule({ 'font-family': 'MapFont', src: 'url(map.woff2)' }, hostileMap),
    (err) => err === mapCause,
  );
  assert.throws(
    () => normalizeFontFaceOptions({
      fontFaces: [{ family: 'MapFont', src: 'url(map.woff2)' }],
      bytesByUrl: hostileMap,
    }),
    (err) => err === mapCause,
  );

  const config = normalizeFontFaceOptions({
    fontFaces: [{ family: 'LatinOnly', bytes: LATIN, unicodeRange: 'U+0000-007F' }],
  });
  const resolver = createMultiFaceResolver(config);
  const stackCause = new Error('kernel resolveChain boom');
  config.stack.resolveChain = () => { throw stackCause; };
  assert.throws(
    () => resolver.chainFor('LatinOnly', 400, 'normal'),
    (err) => expectTypedCode(err, AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, stackCause),
  );

  const cmapCause = new Error('kernel cmap probe exploded');
  const freshConfig = normalizeFontFaceOptions({
    fontFaces: [
      { family: 'LatinCov', bytes: LATIN, unicodeRange: 'U+0000-007F' },
      { family: 'CjkCov', bytes: CJK, unicodeRange: 'U+4E00-9FFF' },
    ],
  });
  const freshResolver = createMultiFaceResolver(freshConfig);
  freshConfig.stack.hasCodePoint = () => { throw cmapCause; };
  assert.throws(
    () => freshResolver.coverageOf(freshConfig.faces[0], 65),
    (err) => expectTypedCode(err, AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, cmapCause),
  );
  assert.throws(
    () => freshResolver.pickCovering([freshConfig.faces[0]], 65),
    (err) => expectTypedCode(err, AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, cmapCause),
  );
});

test('invalid style, weight range and family grammar fail closed instead of defaulting to normal/400/raw-trim', () => {
  assert.throws(() => normalizeStyleForMatch('slanted-nonsense'), (err) =>
    expectTypedCode(err, AIR_ASSEMBLY_ERROR.INVALID_OPTIONS));
  assert.throws(() => fontStyleFallbackOrder('weird-style'), (err) =>
    expectTypedCode(err, AIR_ASSEMBLY_ERROR.INVALID_OPTIONS));
  assert.throws(() => normalizeFaceStyle('weird', 'x'), (err) =>
    expectTypedCode(err, AIR_ASSEMBLY_ERROR.INVALID_OPTIONS));
  assert.throws(() => normalizeFaceWeightRange('900 100', 'x', 400), (err) =>
    expectTypedCode(err, AIR_ASSEMBLY_ERROR.INVALID_OPTIONS));

  assert.throws(() => matchBestFontFace([{ family: 'X', weight: 'garbage', style: 'normal' }], { weight: 400 }), (err) =>
    expectTypedCode(err, AIR_ASSEMBLY_ERROR.INVALID_OPTIONS));
  assert.throws(() => matchBestFontFace([{ family: 'X', weight: 400, style: 'garbage-style' }], { weight: 400 }), (err) =>
    expectTypedCode(err, AIR_ASSEMBLY_ERROR.INVALID_OPTIONS));
  assert.throws(() => matchBestFontFace([{ family: 'X', weight: 400, weightRange: '999 100' }], { weight: 400 }), (err) =>
    expectTypedCode(err, AIR_ASSEMBLY_ERROR.INVALID_OPTIONS), 'invalid weightRange must not fall through to single weight');

  assert.throws(() => normalizeFaceFamilyKey('"unclosed'), (err) => err && err.code === 'AIR_FONT_STACK_INVALID_CSS_VALUE');
  assert.throws(() => matchBestFontFace([{ family: 'X', weight: 400 }], { family: '"unclosed' }), (err) =>
    expectTypedCode(err, AIR_ASSEMBLY_ERROR.INVALID_OPTIONS));
  assert.throws(() => encodeFontFamilySideTableValue('"unclosed'), (err) => err && err.code === 'AIR_FONT_STACK_INVALID_CSS_VALUE');

  assert.throws(
    () => fontFaceDescriptorFromCssRule({ 'font-family': '"unclosed', src: 'url(a.woff2)' }),
    (err) => expectTypedCode(err, AIR_ASSEMBLY_ERROR.CSS_TEXT_INVALID),
  );

  const config = normalizeFontFaceOptions({ fontFaces: [{ family: 'GoodFam', bytes: LATIN }] });
  const resolver = createMultiFaceResolver(config);
  assert.throws(
    () => resolver.chainFor('"unclosed', 400, 'normal'),
    (err) => expectTypedCode(err, AIR_ASSEMBLY_ERROR.INVALID_OPTIONS),
  );
  assert.throws(
    () => resolver.chainFor(12345, 400, 'normal'),
    (err) => expectTypedCode(err, AIR_ASSEMBLY_ERROR.INVALID_OPTIONS),
  );
});
