import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import {
  createFontStack,
  fontHasCodePoint,
} from '../../src/air-font-stack/index.mjs';
import { buildCmapFont, buildFormat12Subtable } from './font-fixtures.mjs';

// M913 review round 1 (rev-m913-vcb6):
// P1-2 — segmentRuns resolves each grapheme cluster by its BASE code
//   point (combining marks / VS / ZWJ / skin tones / RI pairs never tear
//   from their base across faces).
// P1-3 — segmentRuns is iterative: 20,000 code points must not overflow
//   the call stack (sync and async paths).

function buildFontWithCmap(map) {
  const groups = [...map.entries()]
    .map(([cp, glyph]) => ({ start: cp, end: cp, startGlyph: glyph }))
    .sort((a, b) => a.start - b.start);
  return buildCmapFont([{ platform: 3, encoding: 10, data: buildFormat12Subtable(groups) }]);
}

// Latin face: ASCII + combining acute + VS16 + ZWJ + skin tone + RI +
// airplane U+2708 + woman U+1F469. Deliberately lacks CJK and laptop U+1F4BB.
// CJK face: CJK ideographs + laptop U+1F4BB. Deliberately lacks marks.
function fakeFaces() {
  const latinBytes = buildFontWithCmap(new Map([
    [0x41, 1], [0x61, 1], [0x20, 1], [0x301, 1], [0xfe0f, 1], [0x200d, 1],
    [0x1f3fd, 1], [0x1f1fa, 1], [0x1f1f8, 1], [0x2708, 1], [0x1f469, 1],
  ]));
  const cjkBytes = buildFontWithCmap(new Map([
    [0x6700, 1], [0x4e2d, 1], [0x1f4bb, 1],
  ]));
  const latin = { family: 'LatinFake', bytes: latinBytes, weight: 400, style: 'normal', faceIndex: 0 };
  const cjk = { family: 'Microsoft YaHei', bytes: cjkBytes, weight: 400, style: 'normal', faceIndex: 0 };
  return { latinBytes, cjkBytes, latin, cjk };
}

test('M913 review P1-2 segmentRuns: combining mark follows CJK base, not Latin face', () => {
  const { latin, cjk } = fakeFaces();
  const stack = createFontStack({ faces: [latin, cjk] });
  // The mark IS covered by the Latin face only; per-code-point grouping
  // would tear it away from the CJK base.
  assert.equal(stack.hasCodePoint(latin, 0x301), true);
  assert.equal(stack.hasCodePoint(cjk, 0x301), false);

  const runs = stack.segmentRuns('LatinFake', {}, 'a\u6700\u0301');
  assert.deepEqual(runs.map((r) => r.text), ['a', '\u6700\u0301']);
  assert.deepEqual(runs.map((r) => r.fontId), ['LatinFake|400|normal|0', 'Microsoft YaHei|400|normal|0']);
  assert.deepEqual(runs[1].codePoints, [0x6700, 0x301]);
  assert.equal(runs[1].start, 1);
  assert.equal(runs[1].end, 3);
  assert.equal(runs[1].covered, true);
});

test('M913 review P1-2 segmentRuns: VS16 follows its base, ZWJ sequence never splits', () => {
  const { latin, cjk } = fakeFaces();
  const stack = createFontStack({ faces: [latin, cjk] });
  // VS16 (U+FE0F) is Latin-only; the airplane base is Latin too — one run.
  assert.equal(stack.hasCodePoint(latin, 0xfe0f), true);
  assert.equal(stack.hasCodePoint(cjk, 0xfe0f), false);
  const vs = stack.segmentRuns('LatinFake', {}, '\u2708\uFE0Fa');
  assert.deepEqual(vs.map((r) => r.text), ['\u2708\uFE0Fa']);
  assert.deepEqual(vs[0].codePoints, [0x2708, 0xfe0f, 0x61]);

  // ZWJ sequence: woman (Latin) + ZWJ (Latin) + laptop (CJK only). The
  // whole cluster resolves by its base (woman) to the Latin face.
  assert.equal(stack.hasCodePoint(latin, 0x1f469), true);
  assert.equal(stack.hasCodePoint(latin, 0x1f4bb), false);
  assert.equal(stack.hasCodePoint(cjk, 0x1f4bb), true);
  const zwj = stack.segmentRuns('LatinFake', {}, '\u{1F469}\u200D\u{1F4BB}a');
  assert.deepEqual(zwj.map((r) => r.text), ['\u{1F469}\u200D\u{1F4BB}a']);
  assert.deepEqual(zwj[0].codePoints, [0x1f469, 0x200d, 0x1f4bb, 0x61]);
});

test('M913 review P1-2 segmentRuns: skin-tone modifier and RI flag pair stay with base', () => {
  const { latin, cjk } = fakeFaces();
  const stack = createFontStack({ faces: [latin, cjk] });
  const skin = stack.segmentRuns('LatinFake', {}, '\u{1F469}\u{1F3FD}a');
  assert.deepEqual(skin.map((r) => r.text), ['\u{1F469}\u{1F3FD}a']);
  assert.deepEqual(skin[0].codePoints, [0x1f469, 0x1f3fd, 0x61]);

  const flag = stack.segmentRuns('LatinFake', {}, '\u{1F1FA}\u{1F1F8}a');
  assert.deepEqual(flag.map((r) => r.text), ['\u{1F1FA}\u{1F1F8}a']);
  assert.deepEqual(flag[0].codePoints, [0x1f1fa, 0x1f1f8, 0x61]);
});

test('M913 review P1-3 segmentRuns: 20,000 code points iterative, exact merging', () => {
  const { latin, cjk } = fakeFaces();
  const stack = createFontStack({ faces: [latin, cjk] });
  const text = 'a\u6700'.repeat(10000); // 20,000 code points
  assert.equal([...text].length, 20000);
  const runs = stack.segmentRuns('LatinFake', {}, text);
  assert.equal(runs.length, 20000);
  assert.equal(runs[0].text, 'a');
  assert.equal(runs[0].fontId, 'LatinFake|400|normal|0');
  assert.equal(runs[1].text, '\u6700');
  assert.equal(runs[1].fontId, 'Microsoft YaHei|400|normal|0');
  assert.equal(runs[19999].text, '\u6700');
  assert.equal(runs[19999].fontId, 'Microsoft YaHei|400|normal|0');
  assert.equal(runs[19999].end, 20000);
  assert.equal(runs.map((r) => r.text).join(''), text);
});

test('M913 review P1-3 segmentRuns async: 20,000 code points chunked, no overflow', async () => {
  const { latinBytes, cjkBytes, latin, cjk } = fakeFaces();
  const bytesOf = new Map([[latin, latinBytes], [cjk, cjkBytes]]);
  const stack = createFontStack({
    faces: [latin, cjk],
    loadFontBytes: async (face) => bytesOf.get(face),
  });
  const text = 'a\u6700'.repeat(10000); // 20,000 code points
  const runs = await stack.segmentRuns('LatinFake', {}, text);
  assert.equal(Array.isArray(runs), true);
  assert.equal(runs.length, 20000);
  assert.equal(runs[0].fontId, 'LatinFake|400|normal|0');
  assert.equal(runs[1].fontId, 'Microsoft YaHei|400|normal|0');
  assert.equal(runs[19999].end, 20000);
  assert.equal(runs.map((r) => r.text).join(''), text);
});

const SEG_PATH = 'C:/Windows/Fonts/segoeui.ttf';
const MSYH_PATH = 'C:/Windows/Fonts/msyh.ttc';
const hasRealFonts = existsSync(SEG_PATH) && existsSync(MSYH_PATH);

test('M913 review P1-2 real fonts: CJK combining cluster stays on YaHei', { skip: !hasRealFonts }, () => {
  const seg = new Uint8Array(readFileSync(SEG_PATH));
  const msyh = new Uint8Array(readFileSync(MSYH_PATH));
  assert.equal(fontHasCodePoint(seg, 0x6700), false);
  assert.equal(fontHasCodePoint(msyh, 0x6700, 0), true);
  const faces = [
    { family: 'Segoe UI', bytes: seg, weight: 400, style: 'normal', faceIndex: 0 },
    { family: 'Microsoft YaHei', bytes: msyh, weight: 400, style: 'normal', faceIndex: 0 },
  ];
  const stack = createFontStack({ faces });
  const runs = stack.segmentRuns('Segoe UI', {}, 'a\u6700\u0301');
  assert.deepEqual(runs.map((r) => r.text), ['a', '\u6700\u0301']);
  assert.equal(runs[1].fontId, 'Microsoft YaHei|400|normal|0');
  assert.deepEqual(runs[1].codePoints, [0x6700, 0x301]);
});
