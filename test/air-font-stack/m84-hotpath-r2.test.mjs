import test from 'node:test';
import assert from 'node:assert/strict';

import {
  FONT_STACK_ERROR,
  FontStackError,
  parseFontFamilyList,
  resolveGenericFamily,
  isCjkCodePoint,
  matchFontFace,
  fontHasCodePoint,
  createFontStack,
  facesFromCatalog,
  WINDOWS_FONT_CATALOG,
} from '../../src/air-font-stack/index.mjs';
import { buildCmapFont, buildFormat12Subtable, buildFormat4Subtable } from './font-fixtures.mjs';

// M84 round 2: the range-table / bulk-run / memo optimizations must be
// behavior-transparent — same parses, same generic resolutions, same
// CJK verdicts, same grapheme joins, same cmap verdicts and same error
// codes as the unoptimized predicates.

test('M84 parse bulk runs keep exact quoted/unquoted semantics', () => {
  assert.deepEqual(parseFontFamilyList('"Segoe UI", "Microsoft YaHei", sans-serif'), ['Segoe UI', 'Microsoft YaHei', 'sans-serif']);
  assert.deepEqual(parseFontFamilyList("'Times New Roman', serif"), ['Times New Roman', 'serif']);
  assert.deepEqual(parseFontFamilyList('Arial Black, Helvetica Neue, sans-serif'), ['Arial Black', 'Helvetica Neue', 'sans-serif']);
  // Escapes inside/around runs still decode exactly.
  assert.deepEqual(parseFontFamilyList('"A\\42 C", X'), ['ABC', 'X']);
  assert.deepEqual(parseFontFamilyList('A\\42 C, X'), ['ABC', 'X']);
  assert.deepEqual(parseFontFamilyList('"a\\\nb", X'), ['ab', 'X']);
  assert.deepEqual(parseFontFamilyList('S\\65 goe UI, Arial'), ['Segoe UI', 'Arial']);
  // Long plain runs (multiple bulk chunks worth of characters).
  const longQuoted = 'Q'.repeat(64);
  const longIdent = 'A'.repeat(64);
  assert.deepEqual(parseFontFamilyList(`"${longQuoted}", Arial`), [longQuoted, 'Arial']);
  assert.deepEqual(parseFontFamilyList(`${longIdent}, Arial`), [longIdent, 'Arial']);
  // Errors still fail closed at the same class of input.
  for (const bad of ['"unterminated', 'Arial,', '', '9lives, Arial', '"a\nb"', 'Arial,,Segoe']) {
    assert.throws(
      () => parseFontFamilyList(bad),
      (err) => err instanceof FontStackError && err.code === FONT_STACK_ERROR.INVALID_CSS_VALUE,
      `expected INVALID_CSS_VALUE for ${JSON.stringify(bad)}`,
    );
  }
  // CSS-wide keywords still rejected unquoted, allowed quoted.
  assert.throws(() => parseFontFamilyList('inherit, Arial'), (err) => err.code === FONT_STACK_ERROR.INVALID_CSS_VALUE);
  assert.deepEqual(parseFontFamilyList('"inherit", Arial'), ['inherit', 'Arial']);
});

test('M84 resolveGenericFamily direct lookup keeps inherited-key safety', () => {
  assert.equal(resolveGenericFamily('sans-serif'), 'Arial');
  assert.equal(resolveGenericFamily(' SERIF '), 'Times New Roman');
  assert.equal(resolveGenericFamily('system-ui'), 'Segoe UI');
  assert.equal(resolveGenericFamily('fangsong'), 'FangSong');
  // Prototype-chain names must not resolve (the old hasOwnProperty guard).
  assert.equal(resolveGenericFamily('constructor'), null);
  assert.equal(resolveGenericFamily('toString'), null);
  assert.equal(resolveGenericFamily('__proto__'), null);
  assert.equal(resolveGenericFamily('Arial'), null);
  assert.equal(resolveGenericFamily(''), null);
  assert.equal(resolveGenericFamily('   '), null);
  assert.throws(
    () => resolveGenericFamily(42),
    (err) => err instanceof FontStackError && err.code === FONT_STACK_ERROR.INVALID_CSS_VALUE,
  );
});

test('M84 isCjkCodePoint verdicts match the range boundaries exactly', () => {
  // Inside each range (lo, hi, mid) and just outside both ends.
  const ranges = [
    [0x2e80, 0x2fff], [0x3000, 0x303f], [0x3040, 0x30ff], [0x3100, 0x312f],
    [0x31a0, 0x31ff], [0x3300, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff],
    [0xa000, 0xa4cf], [0xa960, 0xa97f], [0xac00, 0xd7a3], [0xf900, 0xfaff],
    [0xfe10, 0xfe1f], [0xfe30, 0xfe4f], [0xfe50, 0xfe6f], [0xff00, 0xff65],
    [0x16fe0, 0x16fff], [0x17000, 0x18aff], [0x1b000, 0x1b2fb],
    [0x20000, 0x2fa1f], [0x30000, 0x323af],
  ];
  for (let i = 0; i < ranges.length; i += 1) {
    const [lo, hi] = ranges[i];
    assert.equal(isCjkCodePoint(lo), true, `lo 0x${lo.toString(16)}`);
    assert.equal(isCjkCodePoint(hi), true, `hi 0x${hi.toString(16)}`);
    // Boundary-adjacent values are only asserted false when the previous
    // range does not end right there (several ranges are contiguous).
    const prevHi = i > 0 ? ranges[i - 1][1] : -2;
    if (prevHi !== lo - 1) assert.equal(isCjkCodePoint(lo - 1), false, `lo-1 0x${(lo - 1).toString(16)}`);
    const nextLo = i + 1 < ranges.length ? ranges[i + 1][0] : -2;
    if (nextLo !== hi + 1) assert.equal(isCjkCodePoint(hi + 1), false, `hi+1 0x${(hi + 1).toString(16)}`);
  }
  // Invalid inputs never throw and never match.
  for (const bad of [-1, 0x110000, 1.5, NaN, Infinity, 'a', null, undefined, 0xd800, 0xdfff]) {
    assert.equal(isCjkCodePoint(bad), false, `invalid ${String(bad)}`);
  }
  assert.equal(isCjkCodePoint(0x61), false);
  assert.equal(isCjkCodePoint(0x1f600), false);
});

function fakeFaces() {
  const groups = [
    0x41, 0x61, 0x20, 0x301, 0xfe0f, 0x200d, 0x1f3fd, 0x2708, 0x1f469,
    0x1f600, 0x2600, 0xd7ff,
  ].map((cp) => ({ start: cp, end: cp, startGlyph: 1 }))
    .sort((a, b) => a.start - b.start);
  const latinBytes = buildCmapFont([{ platform: 3, encoding: 10, data: buildFormat12Subtable(groups) }]);
  const cjkGroups = [0x6700, 0x4e2d, 0x1f4bb]
    .map((cp) => ({ start: cp, end: cp, startGlyph: 1 }))
    .sort((a, b) => a.start - b.start);
  const cjkBytes = buildCmapFont([{ platform: 3, encoding: 10, data: buildFormat12Subtable(cjkGroups) }]);
  const latin = { family: 'LatinFake', bytes: latinBytes, weight: 400, style: 'normal', faceIndex: 0 };
  const cjk = { family: 'Microsoft YaHei', bytes: cjkBytes, weight: 400, style: 'normal', faceIndex: 0 };
  return { latinBytes, cjkBytes, latin, cjk };
}

test('M84 segmentRuns grapheme joins unchanged (marks, VS, ZWJ, skin tone, RI)', () => {
  const { latin, cjk } = fakeFaces();
  const stack = createFontStack({ faces: [latin, cjk] });
  // Combining acute follows its CJK base onto the CJK face.
  const mark = stack.segmentRuns('LatinFake', {}, 'a\u6700\u0301');
  assert.deepEqual(mark.map((r) => r.text), ['a', '\u6700\u0301']);
  assert.deepEqual(mark.map((r) => r.fontId), ['LatinFake|400|normal|0', 'Microsoft YaHei|400|normal|0']);
  // VS16 + ZWJ sequence stay in one run on the base face.
  const vs = stack.segmentRuns('LatinFake', {}, '\u2708\uFE0Fa');
  assert.deepEqual(vs.map((r) => r.text), ['\u2708\uFE0Fa']);
  assert.deepEqual(vs[0].codePoints, [0x2708, 0xfe0f, 0x61]);
  const zwj = stack.segmentRuns('LatinFake', {}, '\u{1F469}\u200D\u{1F4BB}a');
  assert.deepEqual(zwj.map((r) => r.text), ['\u{1F469}\u200D\u{1F4BB}a']);
  // Skin-tone modifier (U+1F3FD) follows its base.
  const skin = stack.segmentRuns('LatinFake', {}, '\u{1F469}\u{1F3FD}a');
  assert.deepEqual(skin.map((r) => r.text), ['\u{1F469}\u{1F3FD}a']);
  // BMP pictographic after ZWJ joins (0x2600 sun); astral non-pictographic does not.
  const sun = stack.segmentRuns('LatinFake', {}, '\u{1F600}\u200D\u2600x');
  assert.deepEqual(sun.map((r) => r.text), ['\u{1F600}\u200D\u2600', 'x']);
  // Merged runs still report correct text/start/end/codePoints.
  const merged = stack.segmentRuns('LatinFake', {}, 'aaa\u6700\u6700a');
  assert.deepEqual(merged.map((r) => r.text), ['aaa', '\u6700\u6700', 'a']);
  assert.deepEqual(merged.map((r) => [r.start, r.end]), [[0, 3], [3, 5], [5, 6]]);
  assert.equal(merged.map((r) => r.text).join(''), 'aaa\u6700\u6700a');
});

test('M84 fontHasCodePoint subtable memo keeps verdicts and errors exact', () => {
  const { latinBytes } = fakeFaces();
  // Repeated calls over the same bytes instance take the memoized path.
  assert.equal(fontHasCodePoint(latinBytes, 0x41), true);
  assert.equal(fontHasCodePoint(latinBytes, 0x41), true);
  assert.equal(fontHasCodePoint(latinBytes, 0x42), false);
  assert.equal(fontHasCodePoint(latinBytes, 0x1f600), true);
  assert.equal(fontHasCodePoint(latinBytes, 0x1f601), false);
  // A distinct copy of the same content resolves independently, same verdicts.
  const copy = latinBytes.slice();
  assert.equal(fontHasCodePoint(copy, 0x41), true);
  assert.equal(fontHasCodePoint(copy, 0x42), false);
  // Format 4 path through the memo as well.
  const f4 = buildCmapFont([{ platform: 3, encoding: 1, data: buildFormat4Subtable({
    segments: [
      { start: 0x41, end: 0x43, delta: 1 },
      { start: 0x4e2d, end: 0x4e2d, delta: 1 },
    ],
  }) }]);
  assert.equal(fontHasCodePoint(f4, 0x42), true);
  assert.equal(fontHasCodePoint(f4, 0x42), true);
  assert.equal(fontHasCodePoint(f4, 0x44), false);
  assert.equal(fontHasCodePoint(f4, 0x4e2d), true);
  // Error paths are never cached as successes: bad faceIndex / bad cp throw
  // on every call, and a truncated font keeps throwing.
  for (let i = 0; i < 2; i += 1) {
    assert.throws(() => fontHasCodePoint(latinBytes, 0x41, -1), (err) => err.code === FONT_STACK_ERROR.INVALID_FACE_INDEX);
    assert.throws(() => fontHasCodePoint(latinBytes, 0xd800), (err) => err.code === FONT_STACK_ERROR.INVALID_CODE_POINT);
    assert.throws(() => fontHasCodePoint(new Uint8Array([0, 1]), 0x41), (err) => err.code === FONT_STACK_ERROR.INVALID_FONT_BYTES);
    assert.throws(() => fontHasCodePoint(latinBytes, 0x41, 7), (err) => err.code === FONT_STACK_ERROR.INVALID_FACE_INDEX);
  }
});

test('M84 coverageChain memo keeps css/noCjk/weight/style shapes separate', () => {
  const { latin, cjk } = fakeFaces();
  const stack = createFontStack({ faces: [latin, cjk] });
  // Default coverage chain appends the CJK fallback face at the end.
  const full = stack.forCodePoint('LatinFake', {}, 0x6700);
  assert.equal(full, cjk);
  // noCjkAutoFallback restricts to the CSS list: CJK cp uncovered -> null.
  assert.equal(stack.forCodePoint('LatinFake', { noCjkAutoFallback: true }, 0x6700), null);
  assert.equal(stack.forCodePoint('LatinFake', {}, 0x6700), cjk);
  // Weight/style still select within the family (memo key includes them).
  const boldFaces = [
    { family: 'MemoFake', weight: 400, style: 'normal', bytes: latin.bytes, faceIndex: 0 },
    { family: 'MemoFake', weight: 700, style: 'normal', bytes: latin.bytes, faceIndex: 0 },
  ];
  const s2 = createFontStack({ faces: boldFaces, cjkAutoFallback: false });
  assert.equal(s2.forCodePoint('MemoFake', { weight: 400 }, 0x41), boldFaces[0]);
  assert.equal(s2.forCodePoint('MemoFake', { weight: 700 }, 0x41), boldFaces[1]);
  assert.equal(s2.forCodePoint('MemoFake', { weight: 400 }, 0x41), boldFaces[0]);
  // Overflow the bounded chain memo: earlier strings still resolve correctly.
  for (let i = 0; i < 400; i += 1) {
    assert.equal(s2.forCodePoint(`MemoFake, "Nope ${i}"`, { weight: 700 }, 0x41), boldFaces[1]);
  }
  assert.equal(s2.forCodePoint('MemoFake', { weight: 700 }, 0x41), boldFaces[1]);
  assert.equal(s2.forCodePoint('MemoFake', { weight: 400 }, 0x41), boldFaces[0]);
  // segmentRuns over the memoized chain keeps exact runs.
  const runs = stack.segmentRuns('LatinFake', {}, 'a\u6700b');
  assert.deepEqual(runs.map((r) => r.text), ['a', '\u6700', 'b']);
  assert.deepEqual(runs.map((r) => r.fontId), [
    'LatinFake|400|normal|0',
    'Microsoft YaHei|400|normal|0',
    'LatinFake|400|normal|0',
  ]);
});

test('M84 matchFontFace and facesFromCatalog stay exact after side optimizations', () => {
  const faces = [
    { weight: 300, style: 'normal' },
    { weight: 400, style: 'normal' },
    { weight: 700, style: 'italic' },
    { weight: 700, style: 'normal' },
  ];
  assert.equal(matchFontFace(faces, { weight: 400, style: 'normal' }), faces[1]);
  assert.equal(matchFontFace(faces, { weight: 700, style: 'italic' }), faces[2]);
  assert.equal(matchFontFace(faces, { weight: 500, style: 'normal' }), faces[1]);
  assert.equal(matchFontFace(faces, { weight: 600, style: 'normal' }), faces[3]);
  assert.equal(matchFontFace([], {}), null);
  // Default catalog flattening count is unchanged and copies stay fresh.
  const all = facesFromCatalog(WINDOWS_FONT_CATALOG);
  assert.equal(all.length, 31);
  all.pop();
  assert.equal(facesFromCatalog().length, 31);
  assert.equal(facesFromCatalog()[0], facesFromCatalog()[0]);
});
