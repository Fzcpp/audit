import test from 'node:test';
import assert from 'node:assert/strict';

import {
  STYLE_RECORD_V2_SCHEMA_REV,
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_SCHEMA_REV_V2,
  STYLE_RECORD_V2_SCHEMA_REV_V3,
  STYLE_RECORD_V2_STRIDE_WORDS,
  STYLE_V2_REV0_RESERVED_WORDS,
  STYLE_V2_REV1_DISPLAY_OVERRIDE,
  STYLE_V2_REV1_RESERVED_WORDS,
  STYLE_V2_REV1_TEXT_OVERFLOW,
  STYLE_V2_REV1_TRANSFORM_PCT,
  STYLE_V2_REV1_VERTICAL_ALIGN_UNIT,
  STYLE_V2_REV1_WORD,
  STYLE_V2_REV2_BLEND,
  STYLE_V2_REV2_FLAG,
  STYLE_V2_REV2_ISOLATION,
  STYLE_V2_REV2_OUTLINE_STYLE,
  STYLE_V2_REV2_RADIUS_CORNER,
  STYLE_V2_REV2_TEXT_DECORATION,
  STYLE_V2_REV2_WORD,
  STYLE_V2_REV3_FLAG,
  STYLE_V2_WORD,
  StyleRecordV2DecodeError,
  decodeStyleRecordV2Strict,
  encodeStyleRecordV2,
} from '../../src/air-contracts/style-record-v2.mjs';

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);

function f32Bits(value) {
  f32Scratch[0] = value;
  return u32Scratch[0] >>> 0;
}

function makeRev0Record() {
  return encodeStyleRecordV2({});
}

function makeRev1Record(fields = {}) {
  const record = new Uint32Array(STYLE_RECORD_V2_STRIDE_WORDS);
  record[STYLE_V2_WORD.SCHEMA_REV] = STYLE_RECORD_V2_SCHEMA_REV_V1;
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
  if (fields.word126 !== undefined) record[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] = fields.word126;
  if (fields.word127 !== undefined) record[STYLE_V2_REV2_WORD.EXTRAS_REF] = fields.word127;
  return record;
}

function makeRev2Record(fields = {}) {
  const record = makeRev1Record(fields);
  record[STYLE_V2_WORD.SCHEMA_REV] = STYLE_RECORD_V2_SCHEMA_REV_V2;
  return record;
}

function makeRev3Record(fields = {}) {
  const record = makeRev2Record(fields);
  record[STYLE_V2_WORD.SCHEMA_REV] = STYLE_RECORD_V2_SCHEMA_REV_V3;
  return record;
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

test('M470 strict decoder accepts valid rev0/rev1/rev2/rev3 records', () => {
  const rev0 = decodeStyleRecordV2Strict(makeRev0Record());
  assert.equal(rev0.schemaRev, STYLE_RECORD_V2_SCHEMA_REV);
  assert.equal(rev0.displayOverride, 0);
  assert.equal(rev0.textOverflow, 0);
  assert.deepEqual({ ...rev0.verticalAlign }, { unit: 0, unitName: 'none', valueBits: 0, value: 0 });
  assert.equal(rev0.fontChainId, 0);
  assert.equal(rev0.transformPctFlags, 0);
  assert.equal(rev0.extrasFlags, 0);
  assert.equal(rev0.mixBlendModeKeyword, null);
  assert.equal(rev0.backgroundClipText, false);
  assert.equal(Object.isFrozen(rev0), true);
  assert.equal(Object.isFrozen(rev0.verticalAlign), true);
  assert.equal(Object.isFrozen(rev0.textDecoration), true);
  assert.equal(decodeStyleRecordV2Strict(makeRev0Record(), { expectedTransformPctFlags: 0 }).schemaRev, 0);

  const rev1Input = makeRev1Record({
    displayOverride: STYLE_V2_REV1_DISPLAY_OVERRIDE['table-cell'],
    textOverflow: STYLE_V2_REV1_TEXT_OVERFLOW.ellipsis,
    verticalAlignUnit: STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.percent,
    verticalAlignValueBits: f32Bits(12.5),
    fontChainId: 2,
    transformPctFlags: STYLE_V2_REV1_TRANSFORM_PCT.translateX | STYLE_V2_REV1_TRANSFORM_PCT.scaleY,
  });
  const rev1Snapshot = rev1Input.slice();
  const rev1 = decodeStyleRecordV2Strict(rev1Input, {
    fontChainRegistrySize: 2,
    expectedTransformPctFlags: 9,
  });
  assert.deepEqual(rev1Input, rev1Snapshot, 'decode must not mutate the rev1 input');
  assert.equal(rev1.schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V1);
  assert.equal(rev1.displayOverride, STYLE_V2_REV1_DISPLAY_OVERRIDE['table-cell']);
  assert.equal(rev1.displayOverrideKeyword, 'table-cell');
  assert.equal(rev1.textOverflow, STYLE_V2_REV1_TEXT_OVERFLOW.ellipsis);
  assert.equal(rev1.textOverflowKeyword, 'ellipsis');
  assert.equal(rev1.verticalAlign.unit, STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.percent);
  assert.equal(rev1.verticalAlign.unitName, 'percent');
  assert.equal(rev1.verticalAlign.valueBits, f32Bits(12.5));
  assert.equal(rev1.verticalAlign.value, Math.fround(12.5));
  assert.equal(rev1.fontChainId, 2);
  assert.equal(rev1.transformPctFlags, 9);
  assert.equal(rev1.extrasFlags, 0);
  assert.equal(rev1.textGradientRef, 0);
  assert.equal(Object.isFrozen(rev1), true);
  assert.equal(Object.isFrozen(rev1.verticalAlign), true);
  assert.equal(Object.isFrozen(rev1.textDecoration), true);

  const rev2Flags = (STYLE_V2_REV2_BLEND.screen << STYLE_V2_REV2_FLAG.MIX_BLEND_SHIFT)
    | (STYLE_V2_REV2_ISOLATION.isolate << STYLE_V2_REV2_FLAG.ISOLATION_SHIFT)
    | ((STYLE_V2_REV2_TEXT_DECORATION.underline | STYLE_V2_REV2_TEXT_DECORATION.lineThrough)
      << STYLE_V2_REV2_FLAG.TEXT_DECORATION_SHIFT)
    | STYLE_V2_REV2_FLAG.SELECTION_STYLE_BIT
    | STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT
    | ((STYLE_V2_REV2_RADIUS_CORNER.topLeft | STYLE_V2_REV2_RADIUS_CORNER.bottomRight)
      << STYLE_V2_REV2_FLAG.RADIUS_PERCENT_SHIFT)
    | (STYLE_V2_REV2_OUTLINE_STYLE.dashed << STYLE_V2_REV2_FLAG.OUTLINE_STYLE_SHIFT)
    | STYLE_V2_REV2_FLAG.OUTLINE_WIDTH_PRESENT_BIT;
  const rev2Input = makeRev2Record({ word126: rev2Flags >>> 0, word127: 5 });
  const rev2Snapshot = rev2Input.slice();
  const rev2 = decodeStyleRecordV2Strict(rev2Input, {
    expectedTransformPctFlags: 0,
    gradientRegistrySize: 5,
  });
  assert.deepEqual(rev2Input, rev2Snapshot, 'decode must not mutate the rev2 input');
  assert.equal(rev2.schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V2);
  assert.equal(rev2.extrasFlags, rev2Flags >>> 0);
  assert.equal(rev2.mixBlendMode, STYLE_V2_REV2_BLEND.screen);
  assert.equal(rev2.mixBlendModeKeyword, 'screen');
  assert.equal(rev2.isolation, STYLE_V2_REV2_ISOLATION.isolate);
  assert.equal(rev2.isolationKeyword, 'isolate');
  assert.deepEqual({ ...rev2.textDecoration }, {
    bits: 0b11,
    underline: true,
    lineThrough: true,
    keyword: 'underline line-through',
  });
  assert.equal(rev2.selectionStyle, true);
  assert.equal(rev2.textGradientRef, 5);
  assert.equal(rev2.radiusPercent, STYLE_V2_REV2_RADIUS_CORNER.topLeft | STYLE_V2_REV2_RADIUS_CORNER.bottomRight);
  assert.equal(rev2.outlineStyle, STYLE_V2_REV2_OUTLINE_STYLE.dashed);
  assert.equal(rev2.outlineStyleKeyword, 'dashed');
  assert.equal(rev2.outlineWidthPresent, true);
  assert.equal(rev2.backgroundClipText, false);
  assert.equal(rev2.backgroundClipKeyword, null);
  assert.equal(Object.isFrozen(rev2), true);
  assert.equal(Object.isFrozen(rev2.textDecoration), true);

  const rev3Input = makeRev3Record({ word126: STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT, word127: 0 });
  const rev3 = decodeStyleRecordV2Strict(rev3Input);
  assert.equal(rev3.schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V3);
  assert.equal(rev3.backgroundClipText, true);
  assert.equal(rev3.backgroundClipKeyword, 'text');
  assert.equal(rev3.extrasFlags, STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT);
  assert.equal(Object.isFrozen(rev3), true);
  const rev3Combined = decodeStyleRecordV2Strict(makeRev3Record({
    word126: (rev2Flags | STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT) >>> 0,
    word127: 1,
  }));
  assert.equal(rev3Combined.backgroundClipText, true);
  assert.equal(rev3Combined.mixBlendModeKeyword, 'screen');
  assert.equal(rev3Combined.textGradientRef, 1);
});

test('M470 strict decoder keeps fail-closed error codes for invalid inputs', () => {
  const rev0 = makeRev0Record();
  const rev1 = makeRev1Record();

  // 1. Input shape failures.
  for (const bad of [undefined, null, [], {}, 'x', 128, new Uint8Array(STYLE_RECORD_V2_STRIDE_WORDS), new Int32Array(STYLE_RECORD_V2_STRIDE_WORDS)]) {
    assert.throws(() => decodeStyleRecordV2Strict(bad), TypeError, `input ${String(bad)}`);
  }
  for (const length of [0, 127, 129]) {
    assert.throws(() => decodeStyleRecordV2Strict(new Uint32Array(length)), RangeError, `length ${length}`);
  }

  // 2. Unsupported schema rev and reserved words stay rejected.
  const unsupported = new Uint32Array(rev0);
  unsupported[STYLE_V2_WORD.SCHEMA_REV] = 4;
  expectDecodeError(
    () => decodeStyleRecordV2Strict(unsupported),
    'UnsupportedSchemaRev',
    { word: STYLE_V2_WORD.SCHEMA_REV, value: 4 },
  );
  for (const word of STYLE_V2_REV0_RESERVED_WORDS) {
    const mutated = new Uint32Array(rev0);
    mutated[word] = 1;
    expectDecodeError(
      () => decodeStyleRecordV2Strict(mutated),
      'ReservedWordNonZero',
      { word, value: 1 },
    );
  }
  for (const word of STYLE_V2_REV1_RESERVED_WORDS) {
    const mutated = makeRev1Record();
    mutated[word] = 1;
    expectDecodeError(
      () => decodeStyleRecordV2Strict(mutated),
      'ReservedWordNonZero',
      { word, value: 1 },
    );
  }

  // 3. Rev1 enum/unit/mask/range failures keep their exact codes and fields.
  expectDecodeError(
    () => decodeStyleRecordV2Strict(makeRev1Record({ displayOverride: 22 })),
    'InvalidEnum',
    { word: STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE, value: 22, field: 'displayOverride' },
  );
  expectDecodeError(
    () => decodeStyleRecordV2Strict(makeRev1Record({ textOverflow: 3 })),
    'InvalidEnum',
    { word: STYLE_V2_REV1_WORD.TEXT_OVERFLOW, value: 3, field: 'textOverflow' },
  );
  expectDecodeError(
    () => decodeStyleRecordV2Strict(makeRev1Record({ verticalAlignUnit: 7 })),
    'InvalidUnit',
    { word: STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT, value: 7, field: 'verticalAlign' },
  );
  expectDecodeError(
    () => decodeStyleRecordV2Strict(makeRev1Record({ verticalAlignUnit: 0, verticalAlignValueBits: f32Bits(1.5) })),
    'UnitValueMismatch',
    { word: STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE, field: 'verticalAlign' },
  );
  expectDecodeError(
    () => decodeStyleRecordV2Strict(makeRev1Record({ transformPctFlags: STYLE_V2_REV1_TRANSFORM_PCT.mask + 1 })),
    'InvalidTransformPctFlags',
    { word: STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS, value: 16, field: 'transformPctFlags' },
  );
  expectDecodeError(
    () => decodeStyleRecordV2Strict(makeRev1Record({ transformPctFlags: 9 }), { expectedTransformPctFlags: 1 }),
    'TransformPctFlagsMismatch',
    { word: STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS, value: 9, field: 'transformPctFlags' },
  );
  expectDecodeError(
    () => decodeStyleRecordV2Strict(makeRev1Record({ fontChainId: 4 }), { fontChainRegistrySize: 3 }),
    'FontChainOutOfRange',
    { word: STYLE_V2_REV1_WORD.FONT_CHAIN_ID, value: 4, field: 'fontChainId' },
  );
  expectDecodeError(
    () => decodeStyleRecordV2Strict(makeRev0Record(), { expectedTransformPctFlags: 1 }),
    'TransformPctFlagsMismatch',
    { word: STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS, value: 0, field: 'transformPctFlags' },
  );

  // 4. Rev2/rev3 extras reserved bits, enum bounds, ref coupling, and registry bounds.
  expectDecodeError(
    () => decodeStyleRecordV2Strict(makeRev2Record({ word126: 1 << 20 })),
    'InvalidExtrasFlags',
    { word: STYLE_V2_REV2_WORD.EXTRAS_FLAGS, value: 1 << 20, field: 'extrasFlags' },
  );
  expectDecodeError(
    () => decodeStyleRecordV2Strict(makeRev2Record({ word126: 1 << 21 })),
    'InvalidExtrasFlags',
    { word: STYLE_V2_REV2_WORD.EXTRAS_FLAGS, value: 1 << 21, field: 'extrasFlags' },
  );
  expectDecodeError(
    () => decodeStyleRecordV2Strict(makeRev3Record({ word126: 1 << 21 })),
    'InvalidExtrasFlags',
    { word: STYLE_V2_REV2_WORD.EXTRAS_FLAGS, value: 1 << 21, field: 'extrasFlags' },
  );
  expectDecodeError(
    () => decodeStyleRecordV2Strict(makeRev2Record({ word126: 17 })),
    'InvalidEnum',
    { word: STYLE_V2_REV2_WORD.EXTRAS_FLAGS, value: 17, field: 'mixBlendMode' },
  );
  expectDecodeError(
    () => decodeStyleRecordV2Strict(makeRev2Record({ word126: STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT, word127: 0 })),
    'ExtrasRefMismatch',
    { word: STYLE_V2_REV2_WORD.EXTRAS_REF, value: 0, field: 'textGradient' },
  );
  expectDecodeError(
    () => decodeStyleRecordV2Strict(makeRev2Record({ word126: 0, word127: 4 })),
    'ExtrasRefMismatch',
    { word: STYLE_V2_REV2_WORD.EXTRAS_REF, value: 4, field: 'textGradient' },
  );
  expectDecodeError(
    () => decodeStyleRecordV2Strict(makeRev2Record({ word126: STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT, word127: 4 }), { gradientRegistrySize: 3 }),
    'GradientRefOutOfRange',
    { word: STYLE_V2_REV2_WORD.EXTRAS_REF, value: 4, field: 'textGradientRef' },
  );

  // 5. Options validation stays fail-closed before payload checks.
  for (const options of [null, [], 'x', 1, true]) {
    assert.throws(() => decodeStyleRecordV2Strict(rev0, options), TypeError, `options ${String(options)}`);
  }
  assert.throws(() => decodeStyleRecordV2Strict(rev0, { unknownOption: 1 }), TypeError);
  for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 0x100000000]) {
    assert.throws(() => decodeStyleRecordV2Strict(rev1, { fontChainRegistrySize: bad }), RangeError);
    assert.throws(() => decodeStyleRecordV2Strict(rev1, { gradientRegistrySize: bad }), RangeError);
  }
  for (const bad of [-1, 1.5, Number.NaN, STYLE_V2_REV1_TRANSFORM_PCT.mask + 1]) {
    assert.throws(() => decodeStyleRecordV2Strict(rev1, { expectedTransformPctFlags: bad }), RangeError);
  }
});

test('M470 default-options fast path does not share mutable state or stale results', () => {
  const rev0Input = makeRev0Record();
  const rev1Input = makeRev1Record({
    displayOverride: STYLE_V2_REV1_DISPLAY_OVERRIDE.block,
    textOverflow: STYLE_V2_REV1_TEXT_OVERFLOW.clip,
    verticalAlignUnit: STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.px,
    verticalAlignValueBits: f32Bits(3.5),
    fontChainId: 0xffffffff,
    transformPctFlags: STYLE_V2_REV1_TRANSFORM_PCT.mask,
  });

  // The shared default options object must not retain bounds from earlier calls.
  const bounded = decodeStyleRecordV2Strict(rev1Input, {
    fontChainRegistrySize: 0xffffffff,
    expectedTransformPctFlags: STYLE_V2_REV1_TRANSFORM_PCT.mask,
    gradientRegistrySize: 7,
  });
  assert.equal(bounded.fontChainId, 0xffffffff);
  const unbounded = decodeStyleRecordV2Strict(rev1Input);
  assert.equal(unbounded.fontChainId, 0xffffffff);
  assert.equal(unbounded.transformPctFlags, STYLE_V2_REV1_TRANSFORM_PCT.mask);
  assert.equal(decodeStyleRecordV2Strict(rev1Input).fontChainId, 0xffffffff);

  // Every decode returns a fresh frozen view (no cached/shared record object).
  const first = decodeStyleRecordV2Strict(rev0Input);
  const second = decodeStyleRecordV2Strict(rev0Input);
  assert.notEqual(first, second);
  assert.deepEqual(first, second);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.verticalAlign), true);
  assert.equal(Object.isFrozen(first.textDecoration), true);
  assert.equal(Object.isFrozen(second.verticalAlign), true);
  const firstRev1 = decodeStyleRecordV2Strict(rev1Input);
  const secondRev1 = decodeStyleRecordV2Strict(rev1Input);
  assert.notEqual(firstRev1, secondRev1);
  assert.notEqual(firstRev1.verticalAlign, secondRev1.verticalAlign);
  assert.deepEqual(firstRev1, secondRev1);

  // Mutating a caller options object after decoding cannot affect later decodes.
  const options = { fontChainRegistrySize: 1, expectedTransformPctFlags: 0 };
  expectDecodeError(
    () => decodeStyleRecordV2Strict(rev1Input, options),
    'FontChainOutOfRange',
  );
  options.fontChainRegistrySize = 0xffffffff;
  options.expectedTransformPctFlags = STYLE_V2_REV1_TRANSFORM_PCT.mask;
  assert.equal(decodeStyleRecordV2Strict(rev1Input, options).fontChainId, 0xffffffff);

  // Repeated undefined-options decodes remain consistent across many calls.
  const baseline = decodeStyleRecordV2Strict(rev1Input);
  for (let i = 0; i < 2000; i += 1) {
    const decoded = decodeStyleRecordV2Strict(rev1Input);
    assert.equal(decoded.schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V1);
    assert.equal(decoded.fontChainId, 0xffffffff);
    assert.equal(decoded.displayOverrideKeyword, 'block');
    assert.equal(decoded.transformPctFlags, STYLE_V2_REV1_TRANSFORM_PCT.mask);
    assert.deepEqual(decoded, baseline);
  }
});
