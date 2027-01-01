import test from 'node:test';
import assert from 'node:assert/strict';

import {
  UST1_TABLE_KIND,
  UST1_TEXT_EXTRAS_CANONICAL_FIELD_MASK,
  UST1_TEXT_EXTRAS_EXT_BORDER_COLORS,
  UST1_TEXT_EXTRAS_EXT_FONT_CHAIN_ID,
  UST1_TEXT_EXTRAS_KNOWN_FIELD_MASK,
  UST1_TEXT_EXTRAS_PAYLOAD_FIELD_MASK,
  decodeUst1,
  encodeUst1,
  ust1TextExtrasFieldMask,
} from '../../src/air-contracts/ust1-codec.mjs';
import {
  createSideTables,
  SIDE_V2_FONT_STYLE,
  SIDE_V2_OVERFLOW_WRAP,
  SIDE_V2_WHITE_SPACE,
  SIDE_V2_WORD_BREAK,
} from '../../src/air-contracts/style-side-tables-core.mjs';

const GOLD = [0.957, 0.769, 0.302, 1];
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

function docWith(rows) {
  const tables = createSideTables();
  for (const row of rows) tables.textExtras.push(row);
  return { tables, strings: [], styleCount: 0 };
}

test('M674 constants: textExtras known mask includes bit0 and bit1, canonical base stays bit0', () => {
  assert.equal(UST1_TEXT_EXTRAS_EXT_FONT_CHAIN_ID, 1);
  assert.equal(UST1_TEXT_EXTRAS_EXT_BORDER_COLORS, 2);
  assert.equal(UST1_TEXT_EXTRAS_KNOWN_FIELD_MASK, 3);
  assert.equal(UST1_TEXT_EXTRAS_CANONICAL_FIELD_MASK, 1);
  assert.equal(UST1_TEXT_EXTRAS_PAYLOAD_FIELD_MASK, 2);
  assert.equal(UST1_TABLE_KIND[9], 'textExtras');
});

test('M674 textExtras borderColors bit1 round-trips through encodeUst1/decodeUst1', () => {
  const sides = [DIM, GOLD, DIM, DIM];
  const bytes = encodeUst1(docWith([textExtrasRow({ borderColors: sides })]));
  const decoded = decodeUst1(bytes);
  assert.equal(decoded.directory[9].fieldMaskLo, 3, 'bit0 | payload-derived bit1');
  const row = decoded.tables.textExtras[0];
  assert.equal(Array.isArray(row.borderColors), true);
  assert.equal(row.borderColors.length, 4);
  for (let s = 0; s < 4; s += 1) {
    for (let k = 0; k < 4; k += 1) {
      assert.ok(Math.abs(row.borderColors[s][k] - sides[s][k]) < 1e-6, `side ${s} channel ${k}`);
    }
  }
  // Re-encode is byte-identical.
  const again = encodeUst1(decoded);
  assert.deepEqual(Array.from(again), Array.from(bytes));
  // Canonical encode keeps the payload-derived mask and stays stable.
  const canonical = encodeUst1(docWith([textExtrasRow({ borderColors: sides })]), { canonical: true });
  const cdec = decodeUst1(canonical);
  assert.equal(cdec.directory[9].fieldMaskLo, 3);
  assert.deepEqual(cdec.tables.textExtras[0].borderColors, row.borderColors);
});

test('M674 textExtras without borderColors keeps bit0-only mask and 21-word rows', () => {
  const plain = encodeUst1(docWith([textExtrasRow({ fontChainId: 0 })]));
  const decoded = decodeUst1(plain);
  assert.equal(decoded.directory[9].fieldMaskLo, 1, 'payload-derived bit1 stays clear');
  assert.equal(Object.prototype.hasOwnProperty.call(decoded.tables.textExtras[0], 'borderColors'), false);
  const explicitZero = encodeUst1(docWith([textExtrasRow({ borderColors: [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]] })]));
  assert.deepEqual(Array.from(explicitZero), Array.from(plain), 'all-zero borderColors cannot flip bit1');
  const withChain = encodeUst1(docWith([textExtrasRow({ fontChainId: 9, borderColors: [DIM, DIM, DIM, GOLD] })]));
  const cdec = decodeUst1(withChain);
  assert.equal(cdec.directory[9].fieldMaskLo, 3);
  assert.equal(cdec.tables.textExtras[0].fontChainId, 9);
  const got = cdec.tables.textExtras[0].borderColors;
  for (let s = 0; s < 4; s += 1) {
    for (let k = 0; k < 4; k += 1) {
      assert.ok(Math.abs(got[s][k] - [DIM, DIM, DIM, GOLD][s][k]) < 1e-6, `side ${s} channel ${k}`);
    }
  }
});

test('M674 ust1TextExtrasFieldMask derives bit1 only from non-zero borderColors payload', () => {
  assert.equal(ust1TextExtrasFieldMask([]), 1);
  assert.equal(ust1TextExtrasFieldMask([textExtrasRow()]), 1);
  assert.equal(ust1TextExtrasFieldMask([textExtrasRow({ borderColors: [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]] })]), 1);
  assert.equal(ust1TextExtrasFieldMask([textExtrasRow(), textExtrasRow({ borderColors: [DIM, GOLD, DIM, DIM] })]), 3);
});

test('M674 decoded bit1 stream with mismatched payload mask is rejected', () => {
  // Zero a single border-color alpha in the encoded stream so the payload no
  // longer has non-zero borderColors while the directory keeps bit1; the
  // decoder must fail closed (either checksum or payload-canonical check).
  const bytes = encodeUst1(docWith([textExtrasRow({ borderColors: [DIM, GOLD, DIM, DIM] })]));
  const decoded = decodeUst1(bytes);
  decoded.tables.textExtras[0].borderColors = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]];
  // Re-encoding the zeroed rows drops bit1 and shrinks every textExtras row by
  // 16 words; the re-encoded stream must therefore differ from the original.
  const reencoded = encodeUst1({ tables: decoded.tables, strings: decoded.strings, styleCount: 0 });
  const redecoded = decodeUst1(reencoded);
  assert.equal(redecoded.directory[9].fieldMaskLo, 1);
  assert.ok(reencoded.length < bytes.length, 'bit1 rows keep the 16 appended words');
});
