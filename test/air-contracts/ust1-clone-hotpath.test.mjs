import test from 'node:test';
import assert from 'node:assert/strict';

import {
  decodeUst1,
  decodeUst1Clearable,
  encodeUst1,
  validateUst1,
} from '../../src/air-contracts/ust1-codec.mjs';
import {
  createSideTables,
  SIDE_V2_FONT_STYLE,
  SIDE_V2_OVERFLOW_WRAP,
  SIDE_V2_WHITE_SPACE,
  SIDE_V2_WORD_BREAK,
} from '../../src/air-contracts/style-side-tables-core.mjs';

const GOLD = [0.957, 0.769, 0.302, 1].map(Math.fround);
const DIM = [0.957, 0.769, 0.302, 0.16];

function textExtrasRow(overrides = {}) {
  return {
    hasTextStroke: false,
    textStrokeWidth: 0,
    textStrokeColor: [0, 0, 0, 0],
    hasTextFillColor: false,
    textFillColor: [0, 0, 0, 0],
    fontVariantNumericMask: 0,
    fontFamilyId: 0,
    fontStyle: SIDE_V2_FONT_STYLE.normal,
    whiteSpace: SIDE_V2_WHITE_SPACE.normal,
    wordBreak: SIDE_V2_WORD_BREAK.normal,
    overflowWrap: SIDE_V2_OVERFLOW_WRAP.normal,
    flexBasisKind: 0,
    flexBasisValue: 0,
    flexBasisPxTerm: 0,
    ...overrides,
  };
}

function buildDoc() {
  const tables = createSideTables();
  tables.textExtras.push(textExtrasRow({ borderColors: [DIM, GOLD, DIM, DIM] }));
  tables.textExtras.push(textExtrasRow({ textStrokeWidth: 2, textStrokeColor: [0.1, 0.2, 0.3, 1] }));
  return { tables, strings: [], styleCount: 0 };
}

test('M806 decodeUst1 memo hit returns a fresh deep clone, not the cached frozen value', () => {
  const bytes = encodeUst1(buildDoc());
  const first = decodeUst1(bytes);
  const snapshot = structuredClone(first);
  assert.equal(first.tables.textExtras.length, 2);
  assert.deepEqual(first.tables.textExtras[0].borderColors[1], GOLD);

  const second = decodeUst1(bytes);
  assert.deepEqual(second, snapshot);
  assert.notEqual(second, first);
  assert.notEqual(second.header, first.header);
  assert.notEqual(second.directory, first.directory);
  assert.notEqual(second.directory[0], first.directory[0]);
  assert.notEqual(second.tables, first.tables);
  assert.notEqual(second.tables.textExtras, first.tables.textExtras);
  assert.notEqual(second.tables.textExtras[0], first.tables.textExtras[0]);
  assert.notEqual(second.tables.textExtras[0].borderColors, first.tables.textExtras[0].borderColors);
  assert.notEqual(second.tables.textExtras[0].borderColors[0], first.tables.textExtras[0].borderColors[0]);
  assert.notEqual(second.strings, first.strings);

  first.tables.textExtras[0].borderColors[0][0] = 0.5;
  first.tables.textExtras[0].borderColors.push([1, 1, 1, 1]);
  first.tables.textExtras[0].fontFamilyId = 99;
  first.tables.textExtras.pop();
  first.directory[0].fieldMaskLo = 0xffff;
  first.strings.push('mutated');
  first.styleCount = 7;

  const third = decodeUst1(bytes);
  assert.deepEqual(third, snapshot);
  assert.deepEqual(encodeUst1(third), encodeUst1(snapshot));
});

test('M806 decoded output never aliases the original encode input or other decode paths', () => {
  const doc = buildDoc();
  const before = structuredClone(doc);
  const bytes = encodeUst1(doc);

  const a = decodeUst1(bytes);
  a.tables.textExtras[0].borderColors[1][0] = 0.123;
  a.tables.textExtras[1].textStrokeColor[0] = 0.456;
  const b = decodeUst1(bytes);
  assert.deepEqual(doc, before);
  assert.deepEqual(b.tables.textExtras[0].borderColors[1], GOLD);
  assert.equal(b.tables.textExtras[1].textStrokeColor[0], Math.fround(0.1));
  assert.notEqual(a.tables.textExtras[0].borderColors[1], b.tables.textExtras[0].borderColors[1]);

  const c = decodeUst1Clearable(bytes);
  assert.deepEqual(c, b);
  c.tables.textExtras[0].borderColors[1][0] = 0.789;
  const v = validateUst1(bytes);
  assert.equal(v.valid, true);
  assert.deepEqual(v.decoded.tables.textExtras[0].borderColors[1], GOLD);
  assert.deepEqual(v.header, b.header);
  assert.deepEqual(decodeUst1(bytes), b);
});
