import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  STYLE_RECORD_V2_LAYOUT_WORDS,
  STYLE_RECORD_V2_SCHEMA_REV,
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_STRIDE_WORDS,
  STYLE_RECORD_V2_SUPPORTED_SCHEMA_REVS,
  STYLE_V2_ENUM,
  STYLE_V2_REV0_RESERVED_WORDS,
  STYLE_V2_REV1_DISPLAY_OVERRIDE,
  STYLE_V2_REV1_RESERVED_WORDS,
  STYLE_V2_REV1_TEXT_OVERFLOW,
  STYLE_V2_REV1_TRANSFORM_PCT,
  STYLE_V2_REV1_VERTICAL_ALIGN_UNIT,
  STYLE_V2_REV1_WORD,
  STYLE_V2_SIDE_REF,
  STYLE_V2_WORD,
  StyleRecordV2DecodeError,
  decodeStyleRecordV2Strict,
  encodeStyleRecordV2,
  encodeStyleRecordV2Batch,
} from '../../src/air-contracts/style-record-v2.mjs';

const styleRsText = readFileSync(
  new URL('../../crates/audit-layout-kernel/src/style.rs', import.meta.url),
  'utf8',
).replace(/\r\n?/g, '\n');
const sideTablesRsText = readFileSync(
  new URL('../../crates/audit-layout-kernel/src/layout/side_tables.rs', import.meta.url),
  'utf8',
).replace(/\r\n?/g, '\n');
const richOutputRsText = readFileSync(
  new URL('../../crates/audit-layout-kernel/src/layout/rich_output.rs', import.meta.url),
  'utf8',
).replace(/\r\n?/g, '\n');

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);

function f32Bits(value) {
  f32Scratch[0] = value;
  return u32Scratch[0] >>> 0;
}

function bitsF32(bits) {
  u32Scratch[0] = bits >>> 0;
  return f32Scratch[0];
}

function applyRev1(record, fields = {}) {
  if (fields.displayOverride !== undefined) {
    record[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE] = fields.displayOverride;
  }
  if (fields.textOverflow !== undefined) {
    record[STYLE_V2_REV1_WORD.TEXT_OVERFLOW] = fields.textOverflow;
  }
  if (fields.verticalAlignUnit !== undefined) {
    record[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT] = fields.verticalAlignUnit;
  }
  if (fields.verticalAlignValueBits !== undefined) {
    record[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE] = fields.verticalAlignValueBits;
  }
  if (fields.fontChainId !== undefined) {
    record[STYLE_V2_REV1_WORD.FONT_CHAIN_ID] = fields.fontChainId;
  }
  if (fields.transformPctFlags !== undefined) {
    record[STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS] = fields.transformPctFlags;
  }
  if (fields.word126 !== undefined) record[126] = fields.word126;
  if (fields.word127 !== undefined) record[127] = fields.word127;
  return record;
}

function makeRev1Record(fields = {}) {
  const record = new Uint32Array(STYLE_RECORD_V2_STRIDE_WORDS);
  record[STYLE_V2_WORD.SCHEMA_REV] = STYLE_RECORD_V2_SCHEMA_REV_V1;
  return applyRev1(record, fields);
}

function expectDecodeError(fn, code, expected = {}) {
  let error;
  try {
    fn();
  } catch (thrown) {
    error = thrown;
  }
  assert.ok(error !== undefined, `expected decode error ${code}`);
  assert.ok(error instanceof StyleRecordV2DecodeError, `expected StyleRecordV2DecodeError, got ${error}`);
  assert.ok(error instanceof RangeError, 'decode errors must also be RangeError instances');
  assert.equal(error.name, 'StyleRecordV2DecodeError');
  assert.equal(error.code, code);
  if (expected.word !== undefined) assert.equal(error.word, expected.word);
  if (expected.value !== undefined) assert.equal(error.value, expected.value);
  if (expected.field !== undefined) assert.equal(error.field, expected.field);
  return error;
}

const FULL_REV0_FIELDS = {
  display: 'flex',
  position: 'absolute',
  boxSizing: 'border-box',
  overflow: 'hidden',
  width: { value: 120, unit: 'px' },
  height: 40,
  minWidth: 'auto',
  maxWidth: { value: 80, unit: '%' },
  marginTop: 4,
  marginRight: 'auto',
  paddingLeft: 2,
  borderTopWidth: 1,
  top: 0,
  left: 'auto',
  rowGap: 3,
  columnGap: { value: 5, unit: 'em' },
  gap: 6,
  flexBasis: 'auto',
  flexDirection: 'column',
  flexWrap: 'wrap',
  justifyContent: 'space-between',
  alignItems: 'center',
  alignSelf: 'stretch',
  alignContent: 'flex-start',
  justifyItems: 'center',
  justifySelf: 'end',
  flexGrow: 1,
  flexShrink: 0.5,
  order: -2,
  aspectRatio: 1.5,
  fontSize: 14,
  lineHeight: 1.5,
  textAlign: 'center',
  whiteSpace: 'pre-wrap',
  zIndex: 10,
  opacity: 0.75,
  verticalAlign: 'middle',
};

test('M136 rev1 constants: schema rev 1, words 120..125 and reserved words match Rust kernel constants', () => {
  assert.equal(STYLE_RECORD_V2_SCHEMA_REV, 0, 'rev0 constant must stay unchanged');
  assert.equal(STYLE_RECORD_V2_SCHEMA_REV_V1, 1);
  assert.deepEqual([...STYLE_RECORD_V2_SUPPORTED_SCHEMA_REVS], [0, 1]);
  assert.equal(Object.isFrozen(STYLE_RECORD_V2_SUPPORTED_SCHEMA_REVS), true);
  assert.equal(STYLE_RECORD_V2_STRIDE_WORDS, 128);
  assert.equal(STYLE_RECORD_V2_LAYOUT_WORDS, 86);
  assert.deepEqual([...STYLE_V2_REV0_RESERVED_WORDS], [120, 121, 122, 123, 124, 125, 126, 127]);
  assert.deepEqual([...STYLE_V2_REV1_RESERVED_WORDS], [126, 127]);
  assert.deepEqual({ ...STYLE_V2_REV1_WORD }, {
    DISPLAY_OVERRIDE: 120,
    TEXT_OVERFLOW: 121,
    VERTICAL_ALIGN_UNIT: 122,
    VERTICAL_ALIGN_VALUE: 123,
    FONT_CHAIN_ID: 124,
    TRANSFORM_PCT_FLAGS: 125,
  });

  const rev0Used = new Set([
    ...Object.values(STYLE_V2_WORD),
    ...Object.values(STYLE_V2_SIDE_REF).filter((word) => word !== null),
  ]);
  for (const [key, word] of Object.entries(STYLE_V2_REV1_WORD)) {
    assert.ok(Number.isInteger(word) && word >= 120 && word <= 125, `${key} must sit in rev1 words 120..125`);
    assert.equal(rev0Used.has(word), false, `${key} word ${word} must not collide with rev0 words/refs`);
  }
  assert.equal(Object.values(STYLE_V2_REV1_WORD).length, new Set(Object.values(STYLE_V2_REV1_WORD)).size);

  // Rust style.rs rev0 invariants the rev1 contract builds on.
  const strideMatch = /pub\s+const\s+TYPED_STYLE_STRIDE_WORDS\s*:\s*usize\s*=\s*(\d+)\s*;/.exec(styleRsText);
  assert.ok(strideMatch, 'style.rs must declare TYPED_STYLE_STRIDE_WORDS');
  assert.equal(Number(strideMatch[1]), STYLE_RECORD_V2_STRIDE_WORDS);
  const revMatch = /pub\s+const\s+TYPED_STYLE_SCHEMA_REV\s*:\s*u32\s*=\s*(\d+)\s*;/.exec(styleRsText);
  assert.ok(revMatch, 'style.rs must declare TYPED_STYLE_SCHEMA_REV');
  assert.equal(Number(revMatch[1]), STYLE_RECORD_V2_SCHEMA_REV);
  const rustReserved = [];
  for (const match of styleRsText.matchAll(/pub\s+const\s+TYPED_STYLE_WORD_RESERVED_([0-7])\s*:\s*usize\s*=\s*(\d+)\s*;/g)) {
    rustReserved[Number(match[1])] = Number(match[2]);
  }
  assert.deepEqual(rustReserved, [...STYLE_V2_REV0_RESERVED_WORDS]);
});

test('M136 rev1 enums: displayOverride/textOverflow/verticalAlign units/transform pct mirror side_tables.rs and rich_output.rs', () => {
  // displayOverride codes match SIDE_DISPLAY_* in side_tables.rs exactly.
  const rustDisplay = new Map();
  for (const match of sideTablesRsText.matchAll(/const\s+SIDE_DISPLAY_([A-Z_]+)\s*:\s*u32\s*=\s*(\d+)\s*;/g)) {
    rustDisplay.set(match[1].toLowerCase().replace(/_/g, '-'), Number(match[2]));
  }
  assert.equal(rustDisplay.size, 21, 'side_tables.rs must declare 21 SIDE_DISPLAY_* constants');
  const sortedJsDisplay = Object.entries(STYLE_V2_REV1_DISPLAY_OVERRIDE)
    .sort(([a], [b]) => a.localeCompare(b));
  const sortedRustDisplay = [...rustDisplay.entries()].sort(([a], [b]) => a.localeCompare(b));
  assert.deepEqual(sortedRustDisplay, sortedJsDisplay, 'STYLE_V2_REV1_DISPLAY_OVERRIDE must match SIDE_DISPLAY_*');
  assert.deepEqual(
    Object.values(STYLE_V2_REV1_DISPLAY_OVERRIDE).slice().sort((a, b) => a - b),
    Array.from({ length: 21 }, (_, index) => index + 1),
    'displayOverride codes must be contiguous 1..21',
  );
  assert.equal(Object.values(STYLE_V2_REV1_DISPLAY_OVERRIDE).length, new Set(Object.values(STYLE_V2_REV1_DISPLAY_OVERRIDE)).size);
  // Table-internal displays absent from the rev0 display enum live only in rev1.
  const rev1Only = Object.keys(STYLE_V2_REV1_DISPLAY_OVERRIDE)
    .filter((keyword) => !Object.prototype.hasOwnProperty.call(STYLE_V2_ENUM.display, keyword))
    .sort();
  assert.deepEqual(rev1Only, [
    'table-caption',
    'table-column',
    'table-column-group',
    'table-footer-group',
    'table-header-group',
    'table-row',
    'table-row-group',
  ]);
  assert.equal(STYLE_V2_REV1_DISPLAY_OVERRIDE['list-item'], 11);
  assert.equal(STYLE_V2_ENUM.display['list-item'], 10, 'rev0 display enum stays untouched');

  // textOverflow codes match SIDE_TEXT_OVERFLOW_*.
  assert.deepEqual({ ...STYLE_V2_REV1_TEXT_OVERFLOW }, { clip: 1, ellipsis: 2 });
  for (const [rustSuffix, jsKey, expected] of [['CLIP', 'clip', 1], ['ELLIPSIS', 'ellipsis', 2]]) {
    const match = new RegExp(`const\\s+SIDE_TEXT_OVERFLOW_${rustSuffix}\\s*:\\s*u32\\s*=\\s*(\\d+)\\s*;`).exec(sideTablesRsText);
    assert.ok(match, `side_tables.rs must declare SIDE_TEXT_OVERFLOW_${rustSuffix}`);
    assert.equal(Number(match[1]), expected);
    assert.equal(STYLE_V2_REV1_TEXT_OVERFLOW[jsKey], expected);
  }

  // verticalAlign unit tags match SIDE_UNIT_*; 0 = none is the unset sentinel.
  assert.deepEqual({ ...STYLE_V2_REV1_VERTICAL_ALIGN_UNIT }, {
    none: 0,
    px: 1,
    percent: 2,
    em: 3,
    rem: 4,
    vw: 5,
    vh: 6,
  });
  for (const [rustSuffix, jsKey, expected] of [
    ['PX', 'px', 1],
    ['PERCENT', 'percent', 2],
    ['EM', 'em', 3],
    ['REM', 'rem', 4],
    ['VW', 'vw', 5],
    ['VH', 'vh', 6],
  ]) {
    const match = new RegExp(`const\\s+SIDE_UNIT_${rustSuffix}\\s*:\\s*u32\\s*=\\s*(\\d+)\\s*;`).exec(sideTablesRsText);
    assert.ok(match, `side_tables.rs must declare SIDE_UNIT_${rustSuffix}`);
    assert.equal(Number(match[1]), expected);
    assert.equal(STYLE_V2_REV1_VERTICAL_ALIGN_UNIT[jsKey], expected);
  }

  // transformPctFlags bits match TRANSFORM_PCT_* in rich_output.rs.
  const rustPct = new Map();
  for (const match of richOutputRsText.matchAll(/const\s+TRANSFORM_PCT_(TRANSLATE_X|TRANSLATE_Y|SCALE_X|SCALE_Y)\s*:\s*u32\s*=\s*1\s*<<\s*(\d+)\s*;/g)) {
    rustPct.set(match[1], 1 << Number(match[2]));
  }
  assert.deepEqual([...rustPct.entries()].sort(), [
    ['SCALE_X', 4],
    ['SCALE_Y', 8],
    ['TRANSLATE_X', 1],
    ['TRANSLATE_Y', 2],
  ]);
  assert.deepEqual({ ...STYLE_V2_REV1_TRANSFORM_PCT }, {
    translateX: rustPct.get('TRANSLATE_X'),
    translateY: rustPct.get('TRANSLATE_Y'),
    scaleX: rustPct.get('SCALE_X'),
    scaleY: rustPct.get('SCALE_Y'),
    mask: 15,
  });
  assert.equal(
    STYLE_V2_REV1_TRANSFORM_PCT.mask,
    rustPct.get('TRANSLATE_X') | rustPct.get('TRANSLATE_Y') | rustPct.get('SCALE_X') | rustPct.get('SCALE_Y'),
  );
  const normalizedRich = richOutputRsText.replace(/\s+/g, ' ');
  assert.ok(
    normalizedRich.includes(
      'pub const TRANSFORM_PCT_MASK: u32 = TRANSFORM_PCT_TRANSLATE_X | TRANSFORM_PCT_TRANSLATE_Y | TRANSFORM_PCT_SCALE_X | TRANSFORM_PCT_SCALE_Y;',
    ),
    'TRANSFORM_PCT_MASK must OR the four transform pct bits',
  );
});

test('M136 exported rev1 tables are frozen and mutation attempts throw', () => {
  for (const [name, table] of [
    ['STYLE_V2_REV1_WORD', STYLE_V2_REV1_WORD],
    ['STYLE_V2_REV1_DISPLAY_OVERRIDE', STYLE_V2_REV1_DISPLAY_OVERRIDE],
    ['STYLE_V2_REV1_TEXT_OVERFLOW', STYLE_V2_REV1_TEXT_OVERFLOW],
    ['STYLE_V2_REV1_VERTICAL_ALIGN_UNIT', STYLE_V2_REV1_VERTICAL_ALIGN_UNIT],
    ['STYLE_V2_REV1_TRANSFORM_PCT', STYLE_V2_REV1_TRANSFORM_PCT],
    ['STYLE_V2_REV0_RESERVED_WORDS', STYLE_V2_REV0_RESERVED_WORDS],
    ['STYLE_V2_REV1_RESERVED_WORDS', STYLE_V2_REV1_RESERVED_WORDS],
  ]) {
    assert.equal(Object.isFrozen(table), true, `${name} must be frozen`);
  }
  assert.throws(() => { STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE = 99; }, TypeError);
  assert.throws(() => { STYLE_V2_REV1_DISPLAY_OVERRIDE.block = 99; }, TypeError);
  assert.throws(() => { STYLE_V2_REV1_TEXT_OVERFLOW.clip = 99; }, TypeError);
  assert.throws(() => { STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.px = 99; }, TypeError);
  assert.throws(() => { STYLE_V2_REV1_TRANSFORM_PCT.mask = 99; }, TypeError);
  assert.throws(() => { STYLE_V2_REV0_RESERVED_WORDS[0] = 1; }, TypeError);
  assert.throws(() => { STYLE_V2_REV1_RESERVED_WORDS[0] = 1; }, TypeError);
});

test('M136 rev0 encoder behavior is unchanged: rev0-only records, rev1 fields still rejected', () => {
  const empty = encodeStyleRecordV2({});
  assert.equal(empty[STYLE_V2_WORD.SCHEMA_REV], 0);
  for (let word = 0; word < STYLE_RECORD_V2_STRIDE_WORDS; word += 1) {
    assert.equal(empty[word], 0, `empty record word ${word}`);
  }
  const full = encodeStyleRecordV2(FULL_REV0_FIELDS);
  assert.equal(full[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV);
  for (let word = 86; word < STYLE_RECORD_V2_STRIDE_WORDS; word += 1) {
    assert.equal(full[word], 0, `rev0 encoder must keep word ${word} zero`);
  }
  for (const field of ['displayOverride', 'textOverflow', 'fontChainId', 'transformPctFlags', 'verticalAlignValue']) {
    assert.throws(
      () => encodeStyleRecordV2({ [field]: field === 'displayOverride' ? 'block' : 1 }),
      TypeError,
      `rev0 encoder must reject rev1 field ${field}`,
    );
  }
  for (const record of [empty, full]) {
    const decoded = decodeStyleRecordV2Strict(record);
    assert.equal(decoded.schemaRev, 0);
    assert.equal(decoded.displayOverride, 0);
    assert.equal(decoded.displayOverrideKeyword, null);
    assert.equal(decoded.textOverflow, 0);
    assert.equal(decoded.textOverflowKeyword, null);
    assert.deepEqual({ ...decoded.verticalAlign }, { unit: 0, unitName: 'none', valueBits: 0, value: 0 });
    assert.equal(decoded.fontChainId, 0);
    assert.equal(decoded.transformPctFlags, 0);
  }
  const batch = encodeStyleRecordV2Batch([FULL_REV0_FIELDS, {}, { display: 'grid' }]);
  for (let index = 0; index < 3; index += 1) {
    const slice = batch.subarray(index * STYLE_RECORD_V2_STRIDE_WORDS, (index + 1) * STYLE_RECORD_V2_STRIDE_WORDS);
    const decoded = decodeStyleRecordV2Strict(slice);
    assert.equal(decoded.schemaRev, 0);
  }
});

test('M136 strict decoder: rev0 rejects any nonzero word 120..127', () => {
  const rev0 = encodeStyleRecordV2(FULL_REV0_FIELDS);
  assert.equal(decodeStyleRecordV2Strict(rev0).schemaRev, 0);
  for (let word = 120; word < STYLE_RECORD_V2_STRIDE_WORDS; word += 1) {
    for (const value of [1, 2, 0x80000000, 0xffffffff, f32Bits(1.5)]) {
      const mutated = new Uint32Array(rev0);
      mutated[word] = value;
      expectDecodeError(
        () => decodeStyleRecordV2Strict(mutated),
        'ReservedWordNonZero',
        { word, value, field: null },
      );
    }
  }
  const allNonZero = new Uint32Array(rev0);
  for (let word = 120; word < STYLE_RECORD_V2_STRIDE_WORDS; word += 1) allNonZero[word] = word;
  expectDecodeError(
    () => decodeStyleRecordV2Strict(allNonZero),
    'ReservedWordNonZero',
    { word: 120, value: 120 },
  );
});

test('M136 strict decoder: input shape and options fail closed before payload checks', () => {
  for (const bad of [undefined, null, [], {}, 'x', 128, new Uint8Array(STYLE_RECORD_V2_STRIDE_WORDS), new Int32Array(STYLE_RECORD_V2_STRIDE_WORDS)]) {
    assert.throws(() => decodeStyleRecordV2Strict(bad), TypeError, `input ${String(bad)}`);
  }
  for (const length of [0, 127, 129]) {
    assert.throws(() => decodeStyleRecordV2Strict(new Uint32Array(length)), RangeError, `length ${length}`);
  }
  const valid = encodeStyleRecordV2({});
  for (const options of [null, [], 'x', 1, true]) {
    assert.throws(() => decodeStyleRecordV2Strict(valid, options), TypeError, `options ${String(options)}`);
  }
  assert.throws(() => decodeStyleRecordV2Strict(valid, { unknownOption: 1 }), TypeError);
  for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 0x100000000]) {
    assert.throws(
      () => decodeStyleRecordV2Strict(makeRev1Record(), { fontChainRegistrySize: bad }),
      RangeError,
      `fontChainRegistrySize ${String(bad)}`,
    );
  }
  for (const bad of ['3', true]) {
    assert.throws(
      () => decodeStyleRecordV2Strict(makeRev1Record(), { fontChainRegistrySize: bad }),
      TypeError,
      `fontChainRegistrySize ${String(bad)}`,
    );
  }
  for (const bad of [-1, 16, 1.5, Number.NaN]) {
    assert.throws(
      () => decodeStyleRecordV2Strict(makeRev1Record(), { expectedTransformPctFlags: bad }),
      RangeError,
      `expectedTransformPctFlags ${String(bad)}`,
    );
  }
  for (const bad of ['1', true]) {
    assert.throws(
      () => decodeStyleRecordV2Strict(makeRev1Record(), { expectedTransformPctFlags: bad }),
      TypeError,
      `expectedTransformPctFlags ${String(bad)}`,
    );
  }
  // null option values are treated like absent options.
  assert.equal(decodeStyleRecordV2Strict(makeRev1Record(), { fontChainRegistrySize: null }).schemaRev, 1);
  assert.equal(
    decodeStyleRecordV2Strict(makeRev1Record({ fontChainId: 9 }), { fontChainRegistrySize: null }).fontChainId,
    9,
  );
});

test('M136 rev1 decoder: displayOverride and textOverflow enum ranges round-trip', () => {
  const expectedKeywords = [
    null,
    'none', 'block', 'inline', 'inline-block', 'flex', 'inline-flex', 'grid', 'inline-grid',
    'table', 'inline-table', 'list-item', 'contents', 'flow-root',
    'table-row', 'table-row-group', 'table-header-group', 'table-footer-group', 'table-caption',
    'table-column', 'table-column-group', 'table-cell',
  ];
  for (let code = 1; code <= 21; code += 1) {
    const decoded = decodeStyleRecordV2Strict(makeRev1Record({ displayOverride: code }));
    assert.equal(decoded.schemaRev, 1);
    assert.equal(decoded.displayOverride, code);
    assert.equal(decoded.displayOverrideKeyword, expectedKeywords[code]);
    assert.equal(STYLE_V2_REV1_DISPLAY_OVERRIDE[expectedKeywords[code]], code);
  }
  const unsetDisplay = decodeStyleRecordV2Strict(makeRev1Record({ displayOverride: 0 }));
  assert.equal(unsetDisplay.displayOverride, 0);
  assert.equal(unsetDisplay.displayOverrideKeyword, null);
  for (const code of [22, 23, 127, 0xffffffff]) {
    expectDecodeError(
      () => decodeStyleRecordV2Strict(makeRev1Record({ displayOverride: code })),
      'InvalidEnum',
      { word: 120, value: code, field: 'displayOverride' },
    );
  }

  for (const [code, keyword] of [[0, null], [1, 'clip'], [2, 'ellipsis']]) {
    const decoded = decodeStyleRecordV2Strict(makeRev1Record({ textOverflow: code }));
    assert.equal(decoded.textOverflow, code);
    assert.equal(decoded.textOverflowKeyword, keyword);
  }
  for (const code of [3, 4, 0xffffffff]) {
    expectDecodeError(
      () => decodeStyleRecordV2Strict(makeRev1Record({ textOverflow: code })),
      'InvalidEnum',
      { word: 121, value: code, field: 'textOverflow' },
    );
  }
});

test('M136 rev1 decoder: verticalAlign unit/value consistency and finite f32 enforcement', () => {
  const unitNames = ['none', 'px', 'percent', 'em', 'rem', 'vw', 'vh'];
  const unset = decodeStyleRecordV2Strict(makeRev1Record({ verticalAlignUnit: 0, verticalAlignValueBits: 0 }));
  assert.deepEqual({ ...unset.verticalAlign }, { unit: 0, unitName: 'none', valueBits: 0, value: 0 });

  for (const bits of [1, 0x80000000, 0xffffffff, f32Bits(1.5)]) {
    expectDecodeError(
      () => decodeStyleRecordV2Strict(makeRev1Record({ verticalAlignUnit: 0, verticalAlignValueBits: bits })),
      'UnitValueMismatch',
      { word: 123, value: bits, field: 'verticalAlign' },
    );
  }
  for (const unit of [7, 8, 127, 0xffffffff]) {
    expectDecodeError(
      () => decodeStyleRecordV2Strict(makeRev1Record({ verticalAlignUnit: unit, verticalAlignValueBits: 0 })),
      'InvalidUnit',
      { word: 122, value: unit, field: 'verticalAlign' },
    );
  }
  for (let unit = 1; unit <= 6; unit += 1) {
    for (const bits of [f32Bits(12.5), f32Bits(-0.5), f32Bits(0), 0x00000001, 0x7f7fffff, 0x80000000]) {
      const decoded = decodeStyleRecordV2Strict(makeRev1Record({
        verticalAlignUnit: unit,
        verticalAlignValueBits: bits,
      }));
      assert.equal(decoded.verticalAlign.unit, unit);
      assert.equal(decoded.verticalAlign.unitName, unitNames[unit]);
      assert.equal(decoded.verticalAlign.valueBits, bits);
      assert.equal(Number.isFinite(decoded.verticalAlign.value), true);
      assert.equal(decoded.verticalAlign.value, bitsF32(bits));
    }
  }
  for (const bits of [0x7f800000, 0xff800000, 0x7fc00000, 0x7fffffff, 0xff800001]) {
    for (const unit of [1, 2, 6]) {
      expectDecodeError(
        () => decodeStyleRecordV2Strict(makeRev1Record({ verticalAlignUnit: unit, verticalAlignValueBits: bits })),
        'NonFiniteF32',
        { word: 123, value: bits, field: 'verticalAlign' },
      );
    }
  }
});

test('M136 rev1 decoder: fontChainId registry bound and transformPctFlags mask/expected derivation', () => {
  assert.equal(decodeStyleRecordV2Strict(makeRev1Record({ fontChainId: 0xffffffff })).fontChainId, 0xffffffff);
  assert.equal(
    decodeStyleRecordV2Strict(makeRev1Record({ fontChainId: 0xffffffff }), { fontChainRegistrySize: null }).fontChainId,
    0xffffffff,
  );
  const zeroRegistry = decodeStyleRecordV2Strict(makeRev1Record({ fontChainId: 0 }), { fontChainRegistrySize: 0 });
  assert.equal(zeroRegistry.fontChainId, 0);
  expectDecodeError(
    () => decodeStyleRecordV2Strict(makeRev1Record({ fontChainId: 1 }), { fontChainRegistrySize: 0 }),
    'FontChainOutOfRange',
    { word: 124, value: 1, field: 'fontChainId' },
  );
  for (const id of [0, 1, 2, 3]) {
    assert.equal(
      decodeStyleRecordV2Strict(makeRev1Record({ fontChainId: id }), { fontChainRegistrySize: 3 }).fontChainId,
      id,
    );
  }
  for (const id of [4, 100, 0xffffffff]) {
    expectDecodeError(
      () => decodeStyleRecordV2Strict(makeRev1Record({ fontChainId: id }), { fontChainRegistrySize: 3 }),
      'FontChainOutOfRange',
      { word: 124, value: id, field: 'fontChainId' },
    );
  }

  for (let flags = 0; flags <= 15; flags += 1) {
    const decoded = decodeStyleRecordV2Strict(
      makeRev1Record({ transformPctFlags: flags }),
      { expectedTransformPctFlags: flags },
    );
    assert.equal(decoded.transformPctFlags, flags);
  }
  for (const flags of [16, 17, 0x80000000, 0xffffffff]) {
    expectDecodeError(
      () => decodeStyleRecordV2Strict(makeRev1Record({ transformPctFlags: flags })),
      'InvalidTransformPctFlags',
      { word: 125, value: flags, field: 'transformPctFlags' },
    );
  }
  expectDecodeError(
    () => decodeStyleRecordV2Strict(
      makeRev1Record({ transformPctFlags: 9 }),
      { expectedTransformPctFlags: 1 },
    ),
    'TransformPctFlagsMismatch',
    { word: 125, value: 9, field: 'transformPctFlags' },
  );
  assert.equal(
    decodeStyleRecordV2Strict(makeRev1Record({ transformPctFlags: 0 }), { expectedTransformPctFlags: 0 }).transformPctFlags,
    0,
  );
  // Rev0 has no transformPctFlags word: expected 0 is fine, any nonzero expected contradicts it.
  const rev0 = encodeStyleRecordV2(FULL_REV0_FIELDS);
  assert.equal(decodeStyleRecordV2Strict(rev0, { expectedTransformPctFlags: 0 }).transformPctFlags, 0);
  expectDecodeError(
    () => decodeStyleRecordV2Strict(rev0, { expectedTransformPctFlags: 1 }),
    'TransformPctFlagsMismatch',
    { word: 125, value: 0, field: 'transformPctFlags' },
  );
});

test('M136 rev1 decoder: reserved words 126..127 must be zero and unknown revs are rejected', () => {
  const valid = makeRev1Record({
    displayOverride: 21,
    textOverflow: 2,
    verticalAlignUnit: 2,
    verticalAlignValueBits: f32Bits(12.5),
    fontChainId: 2,
    transformPctFlags: 9,
  });
  const decoded = decodeStyleRecordV2Strict(valid, { fontChainRegistrySize: 2, expectedTransformPctFlags: 9 });
  assert.equal(decoded.schemaRev, 1);
  assert.equal(decoded.displayOverrideKeyword, 'table-cell');
  assert.equal(decoded.textOverflowKeyword, 'ellipsis');
  assert.equal(decoded.verticalAlign.unit, 2);
  assert.equal(decoded.verticalAlign.unitName, 'percent');
  assert.equal(decoded.verticalAlign.value, Math.fround(12.5));
  assert.equal(decoded.fontChainId, 2);
  assert.equal(decoded.transformPctFlags, 9);

  for (const word of [126, 127]) {
    for (const value of [1, 0x80000000, 0xffffffff]) {
      const mutated = new Uint32Array(valid);
      mutated[word] = value;
      expectDecodeError(
        () => decodeStyleRecordV2Strict(mutated, { fontChainRegistrySize: 2, expectedTransformPctFlags: 9 }),
        'ReservedWordNonZero',
        { word, value, field: null },
      );
    }
  }
  for (const rev of [2, 3, 127, 0x80000000, 0xffffffff]) {
    const record = new Uint32Array(STYLE_RECORD_V2_STRIDE_WORDS);
    record[STYLE_V2_WORD.SCHEMA_REV] = rev;
    expectDecodeError(
      () => decodeStyleRecordV2Strict(record),
      'UnsupportedSchemaRev',
      { word: 0, value: rev, field: null },
    );
  }
});

test('M136 rev1 migration: rev0 words 0..119 stay byte-identical, rev1 overlay is frozen and input is untouched', () => {
  const rev0 = encodeStyleRecordV2(FULL_REV0_FIELDS);
  const rev0Snapshot = rev0.slice();
  const rev0Decoded = decodeStyleRecordV2Strict(rev0);
  assert.deepEqual(rev0, rev0Snapshot, 'decode must not mutate input');

  const migrated = new Uint32Array(rev0);
  migrated[STYLE_V2_WORD.SCHEMA_REV] = STYLE_RECORD_V2_SCHEMA_REV_V1;
  applyRev1(migrated, {
    displayOverride: STYLE_V2_REV1_DISPLAY_OVERRIDE['table-cell'],
    textOverflow: STYLE_V2_REV1_TEXT_OVERFLOW.ellipsis,
    verticalAlignUnit: STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.percent,
    verticalAlignValueBits: f32Bits(12.5),
    fontChainId: 2,
    transformPctFlags: STYLE_V2_REV1_TRANSFORM_PCT.translateX | STYLE_V2_REV1_TRANSFORM_PCT.scaleY,
  });
  const migratedSnapshot = migrated.slice();
  assert.deepEqual(
    migrated.subarray(1, 120),
    rev0.subarray(1, 120),
    'migration must preserve every rev0 word 1..119 exactly',
  );
  for (let word = 0; word < STYLE_RECORD_V2_STRIDE_WORDS; word += 1) {
    if (word === 0) continue;
    if (word >= 120 && word <= 125) continue;
    assert.equal(migrated[word], rev0[word], `migration changed untouched word ${word}`);
  }
  assert.equal(migrated[126], 0);
  assert.equal(migrated[127], 0);

  const decoded = decodeStyleRecordV2Strict(migrated, {
    fontChainRegistrySize: 2,
    expectedTransformPctFlags: 9,
  });
  assert.deepEqual(migrated, migratedSnapshot, 'decode must not mutate input');
  assert.equal(decoded.schemaRev, 1);
  assert.equal(decoded.displayOverrideKeyword, 'table-cell');
  assert.equal(decoded.textOverflowKeyword, 'ellipsis');
  assert.equal(decoded.verticalAlign.unitName, 'percent');
  assert.equal(decoded.verticalAlign.value, Math.fround(12.5));
  assert.equal(decoded.fontChainId, 2);
  assert.equal(decoded.transformPctFlags, 9);
  assert.equal(Object.isFrozen(decoded), true);
  assert.equal(Object.isFrozen(decoded.verticalAlign), true);
  const second = decodeStyleRecordV2Strict(migrated);
  assert.notEqual(decoded, second);
  assert.notEqual(decoded.verticalAlign, second.verticalAlign);

  // Dual-rev gate: rev1 words written into a rev0 record without bumping word 0 are rejected.
  const mixedRev = new Uint32Array(rev0);
  mixedRev[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE] = STYLE_V2_REV1_DISPLAY_OVERRIDE.block;
  expectDecodeError(
    () => decodeStyleRecordV2Strict(mixedRev),
    'ReservedWordNonZero',
    { word: 120, value: 2 },
  );

  // Zero rev1 overlay on a migrated rev0 payload decodes as the same defaults as rev0.
  const bareMigration = new Uint32Array(rev0);
  bareMigration[STYLE_V2_WORD.SCHEMA_REV] = STYLE_RECORD_V2_SCHEMA_REV_V1;
  const bareDecoded = decodeStyleRecordV2Strict(bareMigration);
  assert.equal(bareDecoded.schemaRev, 1);
  assert.deepEqual(bareDecoded.verticalAlign, rev0Decoded.verticalAlign);
  assert.equal(bareDecoded.displayOverride, rev0Decoded.displayOverride);
  assert.equal(bareDecoded.textOverflow, rev0Decoded.textOverflow);
  assert.equal(bareDecoded.fontChainId, rev0Decoded.fontChainId);
  assert.equal(bareDecoded.transformPctFlags, rev0Decoded.transformPctFlags);
});
