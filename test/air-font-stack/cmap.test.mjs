import test from 'node:test';
import assert from 'node:assert/strict';

import {
  FONT_STACK_ERROR,
  FontStackError,
  fontHasCodePoint,
} from '../../src/air-font-stack/index.mjs';
import {
  buildCmapFont,
  buildFormat0Subtable,
  buildFormat4Map,
  buildFormat4Subtable,
  buildFormat6Subtable,
  buildFormat12Subtable,
  buildFormat13Subtable,
  buildSfnt,
  buildTtc,
} from './font-fixtures.mjs';

function assertStackError(fn, code, message) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof FontStackError, `${message ?? ''}: expected FontStackError, got ${err && err.name}`);
    assert.equal(err.name, 'FontStackError');
    assert.equal(err.code, code);
    assert.equal(err.errorCode, code);
    return true;
  }, message);
}

test('fontHasCodePoint reads cmap format 4 idDelta segments', () => {
  const font = buildCmapFont([{
    platform: 3,
    encoding: 1,
    data: buildFormat4Map({ 0x41: 1, 0x42: 2, 0x4E2D: 5 }),
  }]);
  assert.equal(fontHasCodePoint(font, 0x41), true);
  assert.equal(fontHasCodePoint(font, 0x42), true);
  assert.equal(fontHasCodePoint(font, 0x43), false);
  assert.equal(fontHasCodePoint(font, 0x4E2D), true);
  assert.equal(fontHasCodePoint(font, 0x4E2E), false);
  assert.equal(fontHasCodePoint(font, 0xFFFF), false);
  assert.equal(fontHasCodePoint(font, 0x1F600), false);
});

test('fontHasCodePoint reads cmap format 4 idRangeOffset glyphIdArray segments', () => {
  const data = buildFormat4Subtable({
    segments: [{ start: 0x41, end: 0x43, glyphs: [1, 0, 2] }],
  });
  const font = buildCmapFont([{ platform: 3, encoding: 1, data }]);
  assert.equal(fontHasCodePoint(font, 0x41), true);
  assert.equal(fontHasCodePoint(font, 0x42), false);
  assert.equal(fontHasCodePoint(font, 0x43), true);
  assert.equal(fontHasCodePoint(font, 0x44), false);
  assert.equal(fontHasCodePoint(font, 0x30), false);
  assert.equal(fontHasCodePoint(font, 0xFFFF), false);
});

test('fontHasCodePoint reads cmap format 0 and format 6 subtables', () => {
  const format0 = buildCmapFont([{
    platform: 0,
    encoding: 3,
    data: buildFormat0Subtable({ 0x41: 1, 0x42: 0, 0x100: 3 }),
  }]);
  assert.equal(fontHasCodePoint(format0, 0x41), true);
  assert.equal(fontHasCodePoint(format0, 0x42), false);
  assert.equal(fontHasCodePoint(format0, 0x43), false);
  assert.equal(fontHasCodePoint(format0, 0x100), false);
  assert.equal(fontHasCodePoint(format0, 0x1F600), false);

  const format6 = buildCmapFont([{
    platform: 3,
    encoding: 1,
    data: buildFormat6Subtable(0x30, [3, 0, 4]),
  }]);
  assert.equal(fontHasCodePoint(format6, 0x30), true);
  assert.equal(fontHasCodePoint(format6, 0x31), false);
  assert.equal(fontHasCodePoint(format6, 0x32), true);
  assert.equal(fontHasCodePoint(format6, 0x2F), false);
  assert.equal(fontHasCodePoint(format6, 0x33), false);
});

test('fontHasCodePoint reads cmap format 12 and format 13 group subtables', () => {
  const format12 = buildCmapFont([{
    platform: 3,
    encoding: 10,
    data: buildFormat12Subtable([
      { start: 0x41, end: 0x5A, startGlyph: 1 },
      { start: 0x1F600, end: 0x1F64F, startGlyph: 10 },
    ]),
  }]);
  assert.equal(fontHasCodePoint(format12, 0x41), true);
  assert.equal(fontHasCodePoint(format12, 0x5A), true);
  assert.equal(fontHasCodePoint(format12, 0x5B), false);
  assert.equal(fontHasCodePoint(format12, 0x1F600), true);
  assert.equal(fontHasCodePoint(format12, 0x1F64F), true);
  assert.equal(fontHasCodePoint(format12, 0x1F650), false);
  assert.equal(fontHasCodePoint(format12, 0x4E2D), false);

  const format13 = buildCmapFont([{
    platform: 3,
    encoding: 10,
    data: buildFormat13Subtable([
      { start: 0xE000, end: 0xE0FF, startGlyph: 0 },
      { start: 0xF000, end: 0xF0FF, startGlyph: 7 },
    ]),
  }]);
  assert.equal(fontHasCodePoint(format13, 0xE000), false);
  assert.equal(fontHasCodePoint(format13, 0xF000), true);
  assert.equal(fontHasCodePoint(format13, 0xF0FF), true);
  assert.equal(fontHasCodePoint(format13, 0xF100), false);
});

test('fontHasCodePoint prefers format 12 over format 4 regardless of record order', () => {
  const font = buildCmapFont([
    { platform: 3, encoding: 1, data: buildFormat4Map({ 0x41: 1 }) },
    { platform: 3, encoding: 10, data: buildFormat12Subtable([{ start: 0x1F600, end: 0x1F64F, startGlyph: 3 }]) },
  ]);
  assert.equal(fontHasCodePoint(font, 0x1F600), true);
  assert.equal(fontHasCodePoint(font, 0x41), false);

  const unicodeFirst = buildCmapFont([
    { platform: 0, encoding: 4, data: buildFormat12Subtable([{ start: 0x4E2D, end: 0x4E2D, startGlyph: 8 }]) },
    { platform: 3, encoding: 1, data: buildFormat4Map({ 0x41: 1, 0x4E2D: 2 }) },
  ]);
  assert.equal(fontHasCodePoint(unicodeFirst, 0x4E2D), true);
  assert.equal(fontHasCodePoint(unicodeFirst, 0x41), false);
});

test('fontHasCodePoint reads TTC collection faces selected by faceIndex', () => {
  const face0 = buildCmapFont([{ platform: 3, encoding: 1, data: buildFormat4Map({ 0x41: 1 }) }]);
  const face1 = buildCmapFont([{ platform: 3, encoding: 1, data: buildFormat4Map({ 0x41: 1, 0x4E2D: 9 }) }]);
  const ttc = buildTtc([face0, face1]);
  assert.equal(fontHasCodePoint(ttc, 0x41, 0), true);
  assert.equal(fontHasCodePoint(ttc, 0x4E2D, 0), false);
  assert.equal(fontHasCodePoint(ttc, 0x41, 1), true);
  assert.equal(fontHasCodePoint(ttc, 0x4E2D, 1), true);
  assert.equal(fontHasCodePoint(ttc, 0x4E2E, 1), false);
});

test('fontHasCodePoint rejects out-of-range and non-integer faceIndex values', () => {
  const single = buildCmapFont([{ platform: 3, encoding: 1, data: buildFormat4Map({ 0x41: 1 }) }]);
  const ttc = buildTtc([
    buildCmapFont([{ platform: 3, encoding: 1, data: buildFormat4Map({ 0x41: 1 }) }]),
    buildCmapFont([{ platform: 3, encoding: 1, data: buildFormat4Map({ 0x42: 1 }) }]),
  ]);
  assertStackError(() => fontHasCodePoint(single, 0x41, 1), FONT_STACK_ERROR.INVALID_FACE_INDEX);
  assertStackError(() => fontHasCodePoint(ttc, 0x41, 2), FONT_STACK_ERROR.INVALID_FACE_INDEX);
  for (const faceIndex of [-1, 0.5, NaN, Infinity, '0', null]) {
    assertStackError(() => fontHasCodePoint(ttc, 0x41, faceIndex), FONT_STACK_ERROR.INVALID_FACE_INDEX, String(faceIndex));
  }
});

test('fontHasCodePoint rejects non-binary and truncated font bytes', () => {
  for (const bytes of ['font', null, undefined, 42, {}, []]) {
    assertStackError(() => fontHasCodePoint(bytes, 0x41), FONT_STACK_ERROR.INVALID_FONT_BYTES);
  }
  for (const bytes of [new Uint8Array(0), new Uint8Array(4), new Uint8Array(11), new Uint8Array(12)]) {
    assertStackError(() => fontHasCodePoint(bytes, 0x41), FONT_STACK_ERROR.INVALID_FONT_BYTES);
  }
  const nameless = buildSfnt([{ tag: 'name', data: new Uint8Array(8) }]);
  assertStackError(() => fontHasCodePoint(nameless, 0x41), FONT_STACK_ERROR.INVALID_FONT_BYTES);

  const font = buildCmapFont([{ platform: 3, encoding: 1, data: buildFormat4Map({ 0x41: 1 }) }]);
  assertStackError(() => fontHasCodePoint(font.slice(0, 30), 0x41), FONT_STACK_ERROR.INVALID_FONT_BYTES);

  const truncated = font.slice(0, font.length - 8);
  assertStackError(() => fontHasCodePoint(truncated, 0x41), FONT_STACK_ERROR.INVALID_FONT_BYTES);

  const format12 = buildCmapFont([{
    platform: 3,
    encoding: 10,
    data: buildFormat12Subtable([{ start: 0x1F600, end: 0x1F64F, startGlyph: 3 }]),
  }]);
  assertStackError(() => fontHasCodePoint(format12.slice(0, format12.length - 6), 0x1F600), FONT_STACK_ERROR.INVALID_FONT_BYTES);
});

test('fontHasCodePoint rejects malformed cmap format 4 segment tables', () => {
  const zero = buildFormat4Map({ 0x41: 1 });
  zero[6] = 0;
  zero[7] = 0;
  const zeroFont = buildCmapFont([{ platform: 3, encoding: 1, data: zero }]);
  assertStackError(() => fontHasCodePoint(zeroFont, 0x41), FONT_STACK_ERROR.INVALID_FONT_BYTES);

  const odd = buildFormat4Map({ 0x41: 1 });
  odd[7] = 1;
  const oddFont = buildCmapFont([{ platform: 3, encoding: 1, data: odd }]);
  assertStackError(() => fontHasCodePoint(oddFont, 0x41), FONT_STACK_ERROR.INVALID_FONT_BYTES);
});

test('fontHasCodePoint rejects malformed TTC headers', () => {
  const single = buildCmapFont([{ platform: 3, encoding: 1, data: buildFormat4Map({ 0x41: 1 }) }]);
  const ttc = buildTtc([single, single]);
  assertStackError(() => fontHasCodePoint(ttc.slice(0, 16), 0x41, 0), FONT_STACK_ERROR.INVALID_FONT_BYTES);
  assertStackError(() => fontHasCodePoint(buildTtc([]), 0x41, 0), FONT_STACK_ERROR.INVALID_FONT_BYTES);
});

test('fontHasCodePoint throws UNSUPPORTED_CMAP when no supported subtable exists', () => {
  const format2 = buildCmapFont([{
    platform: 0,
    encoding: 3,
    data: new Uint8Array([0, 2, 0, 6, 0, 0]),
  }]);
  assertStackError(() => fontHasCodePoint(format2, 0x41), FONT_STACK_ERROR.UNSUPPORTED_CMAP);
  const emptyCmap = buildCmapFont([]);
  assertStackError(() => fontHasCodePoint(emptyCmap, 0x41), FONT_STACK_ERROR.UNSUPPORTED_CMAP);
});

test('fontHasCodePoint accepts ArrayBuffer, offset views and OTTO/true sfnt versions', () => {
  const font = buildCmapFont([{ platform: 3, encoding: 1, data: buildFormat4Map({ 0x41: 1 }) }]);
  assert.equal(fontHasCodePoint(font, 0x41), true);
  assert.equal(fontHasCodePoint(font.buffer, 0x41), true);
  const padded = new Uint8Array(font.length + 8);
  padded.set(font, 4);
  assert.equal(fontHasCodePoint(new Uint8Array(padded.buffer, 4, font.length), 0x41), true);
  assert.equal(fontHasCodePoint(new DataView(padded.buffer, 4, font.length), 0x41), true);
  assert.equal(fontHasCodePoint(new Uint8Array(padded.buffer, 4, font.length + 4), 0x41), true);

  const otto = font.slice();
  otto.set([0x4F, 0x54, 0x54, 0x4F], 0);
  assert.equal(fontHasCodePoint(otto, 0x41), true);
  const trueType = font.slice();
  trueType.set([0x74, 0x72, 0x75, 0x65], 0);
  assert.equal(fontHasCodePoint(trueType, 0x41), true);
});

test('fontHasCodePoint decodes code point boundaries 0 and 0x10FFFF', () => {
  const font = buildCmapFont([{
    platform: 3,
    encoding: 10,
    data: buildFormat12Subtable([
      { start: 0, end: 0, startGlyph: 1 },
      { start: 0x10FFFE, end: 0x10FFFF, startGlyph: 2 },
    ]),
  }]);
  assert.equal(fontHasCodePoint(font, 0), true);
  assert.equal(fontHasCodePoint(font, 1), false);
  assert.equal(fontHasCodePoint(font, 0x10FFFD), false);
  assert.equal(fontHasCodePoint(font, 0x10FFFE), true);
  assert.equal(fontHasCodePoint(font, 0x10FFFF), true);
});

test('fontHasCodePoint rejects invalid code points', () => {
  const font = buildCmapFont([{ platform: 3, encoding: 1, data: buildFormat4Map({ 0x41: 1 }) }]);
  const invalid = [-1, 0x110000, 1.5, NaN, Infinity, '0x41', null, undefined, 0xD800, 0xDFFF];
  for (const cp of invalid) {
    assertStackError(() => fontHasCodePoint(font, cp), FONT_STACK_ERROR.INVALID_CODE_POINT, String(cp));
  }
});
