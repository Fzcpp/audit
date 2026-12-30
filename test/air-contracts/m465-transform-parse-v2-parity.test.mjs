// M465 S6-2: v2 128-word StyleRecord reader parity for transform-parse.
// readCssStyleTransform must read the v2 transform side-table ref (word 110,
// 1-based) off 128-word rows while keeping the v1 80-word TRANSFORM_REF slot
// and plain-object fallbacks unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  readCssStyleTransform,
} from '../../src/air-contracts/transform-parse.mjs';
import {
  AUX_NONE, STYLE_U32, createStyleRecord, writeStyleU32,
} from '../../src/air-contracts/style-contract.mjs';
import {
  STYLE_RECORD_V2_STRIDE_WORDS, STYLE_V2_SIDE_REF, STYLE_V2_WORD,
} from '../../src/air-contracts/style-record-v2.mjs';

const MATRIX_A = Object.freeze([1, 0, 0, 1, 10, 20]);
const MATRIX_B = Object.freeze([2, 0, 0, 2, 3, 4]);

function v2Row(refWord110) {
  const row = new Uint32Array(STYLE_RECORD_V2_STRIDE_WORDS);
  row[STYLE_V2_SIDE_REF.transformTableId] = refWord110 >>> 0;
  return row;
}

test('M465 transform-parse: v2 word 110 (1-based ref) resolves the same matrix as v1 TRANSFORM_REF (0-based)', () => {
  const v1 = createStyleRecord();
  writeStyleU32(v1, STYLE_U32.TRANSFORM_REF, 0);
  const v1Side = { transforms: [MATRIX_A, MATRIX_B] };
  const v1Out = readCssStyleTransform(v1, v1Side, { boxWidth: 100, boxHeight: 50 });
  assert.deepEqual(v1Out.matrix, [...MATRIX_A]);

  const v2 = v2Row(1);
  const v2Side = { transforms: [{ matrix: [...MATRIX_A] }, { matrix: [...MATRIX_B] }] };
  const v2Out = readCssStyleTransform(v2, v2Side, { boxWidth: 100, boxHeight: 50 });
  assert.deepEqual(v2Out.matrix, v1Out.matrix, 'v2 ref 1 == v1 ref 0');

  const v2Second = readCssStyleTransform(v2Row(2), v2Side, { boxWidth: 100, boxHeight: 50 });
  assert.deepEqual(v2Second.matrix, [...MATRIX_B], 'v2 ref 2 -> second row');
});

test('M465 transform-parse: v2 transform row percent fields become matrix input coefficients', () => {
  const row = {
    matrix: [1, 0, 0, 1, 0, 0],
    translatePercentX: 50,
    translatePercentY: 25,
    translatePercentCrossX: 0,
    translatePercentCrossY: 0,
  };
  const out = readCssStyleTransform(v2Row(1), { transforms: [row] }, { boxWidth: 200, boxHeight: 100 });
  assert.ok(out && out.matrix, 'matrix resolved');
  // translate(50%, 25%) over a 200x100 box = tx 100, ty 25
  assert.deepEqual(out.matrix, [1, 0, 0, 1, 100, 25]);
});

test('M465 transform-parse: v2 word 110 == 0 means no transform (not a first-table handle)', () => {
  const side = { transforms: [{ matrix: [...MATRIX_A] }] };
  assert.equal(readCssStyleTransform(v2Row(0), side, { boxWidth: 100, boxHeight: 50 }), null);
  // v1 ref 0 is a valid handle; v2 ref 0 is the "none" sentinel.
  const v1 = createStyleRecord();
  writeStyleU32(v1, STYLE_U32.TRANSFORM_REF, 0);
  assert.deepEqual(readCssStyleTransform(v1, { transforms: [MATRIX_A] }, { boxWidth: 100, boxHeight: 50 }).matrix, [...MATRIX_A]);
});

test('M465 transform-parse: v1 AUX_NONE sentinel and v2 0/0xffffffff stay transform-free', () => {
  const v1 = createStyleRecord();
  writeStyleU32(v1, STYLE_U32.TRANSFORM_REF, AUX_NONE);
  assert.equal(readCssStyleTransform(v1, { transforms: [MATRIX_A] }, { boxWidth: 100, boxHeight: 50 }), null);
  assert.equal(readCssStyleTransform(v2Row(0xffffffff), { transforms: [{ matrix: [...MATRIX_A] }] }, { boxWidth: 100, boxHeight: 50 }), null);
  // The v1 80-word record's word 76 is FONT_SIZE_VALUE in a v2 row: a v2 row
  // with only word 76 set must not be treated as a v1 transform ref.
  const v2 = new Uint32Array(STYLE_RECORD_V2_STRIDE_WORDS);
  v2[STYLE_U32.TRANSFORM_REF] = 0;
  assert.equal(readCssStyleTransform(v2, { transforms: [MATRIX_A] }, { boxWidth: 100, boxHeight: 50 }), null);
});

test('M465 transform-parse: v2 row missing side tables / row falls back to direct fields and plain objects still work', () => {
  assert.equal(readCssStyleTransform(v2Row(1), null, { boxWidth: 100, boxHeight: 50 }), null);
  assert.equal(readCssStyleTransform(v2Row(3), { transforms: [{ matrix: [...MATRIX_A] }] }, { boxWidth: 100, boxHeight: 50 }), null);
  const direct = readCssStyleTransform({ transform: [1, 0, 0, 1, 7, 8] });
  assert.deepEqual(direct.matrix, [1, 0, 0, 1, 7, 8]);
  const viaRef = readCssStyleTransform({ transformRef: 1 }, { transforms: [MATRIX_A, MATRIX_B] });
  assert.deepEqual(viaRef.matrix, [...MATRIX_B]);
});

test('M465 transform-parse: v2 row view shapes (Uint32Array / ArrayBuffer / {u32}) all read word 110', () => {
  const row = v2Row(1);
  const side = { transforms: [{ matrix: [...MATRIX_A] }] };
  const opts = { boxWidth: 100, boxHeight: 50 };
  const fromTyped = readCssStyleTransform(row, side, opts);
  const fromBuffer = readCssStyleTransform(row.buffer, side, opts);
  const fromWrapper = readCssStyleTransform({ u32: row }, side, opts);
  const expected = [...MATRIX_A];
  assert.deepEqual(fromTyped.matrix, expected);
  assert.deepEqual(fromBuffer.matrix, expected);
  assert.deepEqual(fromWrapper.matrix, expected);
  assert.equal(row[STYLE_V2_WORD.SCHEMA_REV], 0);
});
