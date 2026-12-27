import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import {
  createFontStack,
  fontHasCodePoint,
  isCjkCodePoint,
  CJK_FALLBACK_FAMILIES,
  FONT_STACK_ERROR,
  FontStackError,
  WINDOWS_FONT_CATALOG,
} from '../../src/air-font-stack/index.mjs';
import { buildCmapFont, buildFormat12Subtable } from './font-fixtures.mjs';

// Format-12 groups (buildFormat4Map's delta encoding is unreliable for
// single-glyph segments in this fixture set, so use explicit groups).
function buildFontWithCmap(map) {
  const groups = [...map.entries()]
    .map(([cp, glyph]) => ({ start: cp, end: cp, startGlyph: glyph }))
    .sort((a, b) => a.start - b.start);
  return buildCmapFont([{ platform: 3, encoding: 10, data: buildFormat12Subtable(groups) }]);
}

// M913: deterministic cmap fixtures + CJK order/ranges; real Windows fonts
// run only when present (fs.existsSync) so CI without fonts skips cleanly.

function assertStackError(fn, code, label) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof FontStackError, `${label}: expected FontStackError, got ${err && err.name}`);
    assert.equal(err.code, code);
    assert.equal(err.errorCode, code);
    return true;
  }, label);
}

const SEG_PATH = 'C:/Windows/Fonts/segoeui.ttf';
const MSYH_PATH = 'C:/Windows/Fonts/msyh.ttc';
const hasRealFonts = existsSync(SEG_PATH) && existsSync(MSYH_PATH);

test('M913 CJK order: YaHei first, Noto/PingFang present, all in catalog', () => {
  assert.deepEqual(CJK_FALLBACK_FAMILIES.slice(0, 5), [
    'Microsoft YaHei', 'Microsoft YaHei UI', 'Noto Sans CJK SC', 'Noto Sans SC', 'PingFang SC',
  ]);
  for (const family of CJK_FALLBACK_FAMILIES) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(WINDOWS_FONT_CATALOG, family),
      `${family} must exist in WINDOWS_FONT_CATALOG`,
    );
  }
  assert.ok(Object.isFrozen(CJK_FALLBACK_FAMILIES));
});

test('M913 isCjkCodePoint: ranges and invalid inputs never throw', () => {
  for (const cp of [0x4e00, 0x9fff, 0x3000, 0x303f, 0xff00, 0xff65, 0x3042, 0xac00, 0x20000]) {
    assert.equal(isCjkCodePoint(cp), true, cp.toString(16));
  }
  for (const cp of [0x41, 0x20, 0x1f600, -1, 0x110000, 0xd800, NaN, '中', null]) {
    assert.equal(isCjkCodePoint(cp), false, String(cp));
  }
});

test('M913 invalid cjkCodePointRanges throw INVALID_RANGES', () => {
  const face = { family: 'F', weight: 400, file: 'f.ttf' };
  assertStackError(
    () => createFontStack({ faces: [face], cjkCodePointRanges: [[0x4e00, 0x9fff], [0x5000, 0x6000]] }),
    FONT_STACK_ERROR.INVALID_RANGES, 'overlap',
  );
  assertStackError(
    () => createFontStack({ faces: [face], cjkCodePointRanges: [[0x9fff, 0x4e00]] }),
    FONT_STACK_ERROR.INVALID_RANGES, 'lo>hi',
  );
  assertStackError(
    () => createFontStack({ faces: [face], cjkCodePointRanges: [[0x4e00]] }),
    FONT_STACK_ERROR.INVALID_RANGES, 'short pair',
  );
  assertStackError(
    () => createFontStack({ faces: [face], cjkCodePointRanges: 'nope' }),
    FONT_STACK_ERROR.INVALID_RANGES, 'non-array',
  );
  assertStackError(
    () => createFontStack({ faces: [face], cjkCodePointRanges: [[0xd800, 0xdfff]] }),
    FONT_STACK_ERROR.INVALID_CODE_POINT, 'surrogate range',
  );
  // Adjacent (touching) ranges are allowed; only true overlap is rejected.
  const ok = createFontStack({ faces: [face], cjkCodePointRanges: [[0x4e00, 0x4fff], [0x5000, 0x9fff]] });
  assert.ok(ok);
});

test('M913 fake cmap: latin face lacks CJK, cjk face covers it', () => {
  const latinBytes = buildFontWithCmap(new Map([[0x41, 1], [0x20, 1], [0x31, 1]]));
  const cjkBytes = buildFontWithCmap(new Map([[0x4e2d, 1], [0x6587, 1], [0x41, 1]]));
  const latin = { family: 'LatinFake', bytes: latinBytes, weight: 400, style: 'normal', faceIndex: 0 };
  const cjk = { family: 'Microsoft YaHei', bytes: cjkBytes, weight: 400, style: 'normal', faceIndex: 0 };
  const stack = createFontStack({ faces: [latin, cjk] });
  assert.equal(fontHasCodePoint(latinBytes, 0x4e2d), false);
  assert.equal(fontHasCodePoint(cjkBytes, 0x4e2d), true);
  assert.equal(stack.hasCodePoint(latin, 0x41), true);
  assert.equal(stack.hasCodePoint(latin, 0x4e2d), false);
  // Coverage chain appends the CJK order over the Latin-only CSS list.
  assert.equal(stack.forCodePoint('LatinFake', {}, 0x4e2d).family, 'Microsoft YaHei');
  assert.equal(stack.forCodePoint('LatinFake', {}, 0x41).family, 'LatinFake');
  assert.deepEqual(stack.resolveChain('LatinFake', {}).map((f) => f.family), ['LatinFake']);
  const runs = stack.segmentRuns('LatinFake', {}, 'A中文A');
  assert.deepEqual(runs.map((r) => r.text), ['A', '中文', 'A']);
  assert.deepEqual(runs.map((r) => r.fontId), [
    'LatinFake|400|normal|0', 'Microsoft YaHei|400|normal|0', 'LatinFake|400|normal|0',
  ]);
  assert.equal(runs[1].covered, true);
  assert.equal(runs[1].cjk, true);
  assert.equal(runs[0].cjk, false);
  // resolve returns null without fallback, chain head with it.
  assert.equal(stack.resolve('LatinFake', {}, 0x10ffff), null);
  assert.equal(stack.resolve('LatinFake', {}, 0x10ffff, { fallback: true }).family, 'LatinFake');
  // Disabling auto fallback restricts coverage to the CSS list.
  const plain = createFontStack({ faces: [latin, cjk], cjkAutoFallback: false });
  assert.equal(plain.forCodePoint('LatinFake', {}, 0x4e2d), null);
  assert.equal(stack.forCodePoint('LatinFake', { noCjkAutoFallback: true }, 0x4e2d), null);
});

test('M913 no-CJK pool: uncovered runs stay on chain head with covered=false', () => {
  const latinBytes = buildFontWithCmap(new Map([[0x41, 1]]));
  const latin = { family: 'LatinFake', bytes: latinBytes, weight: 400, style: 'normal', faceIndex: 0 };
  const stack = createFontStack({ faces: [latin] });
  assert.equal(stack.resolve('LatinFake', {}, 0x4e2d), null);
  const runs = stack.segmentRuns('LatinFake', {}, 'A最');
  // Uncovered code points are emitted per code point (never merged away).
  assert.deepEqual(runs.map((r) => r.text), ['A', '最']);
  assert.equal(runs[1].covered, false);
  assert.equal(runs[1].fontId, 'LatinFake|400|normal|0');
  assert.equal(runs[1].face, latin);
});

test('M913 segmentRuns rejects lone surrogates and non-string text', () => {
  const latinBytes = buildFontWithCmap(new Map([[0x41, 1]]));
  const latin = { family: 'LatinFake', bytes: latinBytes, weight: 400, style: 'normal', faceIndex: 0 };
  const stack = createFontStack({ faces: [latin] });
  assertStackError(() => stack.segmentRuns('LatinFake', {}, '\uD800x'), FONT_STACK_ERROR.INVALID_TEXT, 'high lone');
  assertStackError(() => stack.segmentRuns('LatinFake', {}, 'x\uDC00'), FONT_STACK_ERROR.INVALID_TEXT, 'low lone');
  assertStackError(() => stack.segmentRuns('LatinFake', {}, 42), FONT_STACK_ERROR.INVALID_TEXT, 'non-string');
  assert.deepEqual(stack.segmentRuns('LatinFake', {}, ''), []);
});

test('M913 real fonts (skipped without Windows fonts): Seg UI + YaHei segmentation', { skip: !hasRealFonts }, () => {
  const seg = new Uint8Array(readFileSync(SEG_PATH));
  const msyh = new Uint8Array(readFileSync(MSYH_PATH));
  assert.equal(fontHasCodePoint(seg, 0x6700), false);
  assert.equal(fontHasCodePoint(msyh, 0x6700, 0), true);
  const faces = [
    { family: 'Segoe UI', bytes: seg, weight: 400, style: 'normal', faceIndex: 0 },
    { family: 'Microsoft YaHei', bytes: msyh, weight: 400, style: 'normal', faceIndex: 0 },
  ];
  const stack = createFontStack({ faces });
  assert.equal(stack.forCodePoint('Segoe UI', {}, 0x6700).family, 'Microsoft YaHei');
  assert.equal(stack.forCodePoint('Segoe UI', {}, 0x52).family, 'Segoe UI');
  assert.equal(stack.resolve('Segoe UI', {}, 0x6700).family, 'Microsoft YaHei');
  const runs = stack.segmentRuns('Segoe UI', {}, 'Record 最高分 123');
  assert.deepEqual(runs.map((r) => r.text), ['Record ', '最高分', ' 123']);
  assert.deepEqual(runs.map((r) => r.fontId), [
    'Segoe UI|400|normal|0', 'Microsoft YaHei|400|normal|0', 'Segoe UI|400|normal|0',
  ]);
  assert.ok(runs.every((r) => r.covered));
  // Fullwidth punctuation routes to the CJK face too.
  assert.equal(stack.forCodePoint('Segoe UI', {}, 0xff01).family, 'Microsoft YaHei');
  const punct = stack.segmentRuns('Segoe UI', {}, 'a！b');
  assert.deepEqual(punct.map((r) => r.text), ['a', '！', 'b']);
});
