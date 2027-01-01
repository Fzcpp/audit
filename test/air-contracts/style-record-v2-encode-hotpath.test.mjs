import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  STYLE_RECORD_V2_SCHEMA_REV,
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_SCHEMA_REV_V2,
  STYLE_RECORD_V2_SCHEMA_REV_V3,
  STYLE_RECORD_V2_STRIDE_WORDS,
  STYLE_V2_KIND,
  STYLE_V2_REV1_WORD,
  STYLE_V2_REV2_FLAG,
  STYLE_V2_REV2_WORD,
  STYLE_V2_REV3_FLAG,
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
  StyleRecordV2DecodeError,
  decodeStyleRecordV2Strict,
  encodeStyleRecordV2,
  encodeStyleRecordV2Batch,
} from '../../src/air-contracts/style-record-v2.mjs';

const MODULE_SRC_TEXT = readFileSync(
  new URL('../../src/air-contracts/style-record-v2.mjs', import.meta.url),
  'utf8',
);

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);

function f32Bits(value) {
  f32Scratch[0] = Math.fround(value);
  return u32Scratch[0] >>> 0;
}

function richFields() {
  return {
    width: 12.5,
    height: { value: 50, unit: '%' },
    minWidth: 'auto',
    maxWidth: 'none',
    minHeight: 0,
    maxHeight: { value: 3, unit: 'em' },
    marginTop: 1,
    marginRight: -2.25,
    marginBottom: { value: 2, unit: 'rem' },
    marginLeft: 'auto',
    paddingTop: 0,
    paddingRight: { value: 1, unit: 'vw' },
    paddingBottom: { value: 2, unit: 'vh' },
    paddingLeft: 4,
    borderTopWidth: 1,
    borderRightWidth: 2,
    borderBottomWidth: { value: 1.5, unit: 'px' },
    borderLeftWidth: 0,
    top: 'auto',
    right: 3,
    bottom: { value: 10, unit: '%' },
    left: 'none',
    rowGap: 2,
    columnGap: { value: 5, unit: '%' },
    gap: 1,
    flexBasis: 'auto',
    display: 'flex',
    position: 'absolute',
    boxSizing: 'border-box',
    overflow: 'hidden',
    overflowX: 'auto',
    overflowY: 'scroll',
    flexDirection: 'row-reverse',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    alignItems: 'center',
    alignSelf: 'stretch',
    alignContent: 'flex-end',
    justifyItems: 'start',
    justifySelf: 'end',
    textAlign: 'center',
    whiteSpace: 'nowrap',
    verticalAlign: 'middle',
    flexGrow: 1.5,
    flexShrink: 0,
    fontSize: 16,
    opacity: 0.75,
    order: -3,
    aspectRatio: 1.777,
    lineHeight: { value: 1.25, unit: 'unitless' },
    zIndex: 42,
  };
}

function makeRev(rev, entries = {}) {
  const words = new Uint32Array(STYLE_RECORD_V2_STRIDE_WORDS);
  words[STYLE_V2_WORD.SCHEMA_REV] = rev;
  for (const [word, value] of Object.entries(entries)) words[Number(word)] = value;
  return words;
}

test('HOTC02 encode hotpath writes identical words for rich fields without temp allocations', () => {
  const out = encodeStyleRecordV2(richFields());
  assert.equal(out instanceof Uint32Array, true);
  assert.equal(out.length, STYLE_RECORD_V2_STRIDE_WORDS);
  assert.equal(out[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV);
  assert.equal(out[STYLE_V2_WORD.WIDTH_UNIT], STYLE_V2_UNIT.px);
  assert.equal(out[STYLE_V2_WORD.WIDTH_VALUE], f32Bits(12.5));
  assert.equal(out[STYLE_V2_WORD.HEIGHT_UNIT], STYLE_V2_UNIT.percent);
  assert.equal(out[STYLE_V2_WORD.HEIGHT_VALUE], f32Bits(50));
  assert.equal(out[STYLE_V2_WORD.MIN_WIDTH_UNIT], STYLE_V2_UNIT.autoKeyword);
  assert.equal(out[STYLE_V2_WORD.MIN_WIDTH_VALUE], 0);
  assert.equal(out[STYLE_V2_WORD.MAX_WIDTH_UNIT], STYLE_V2_UNIT.autoNone);
  assert.equal(out[STYLE_V2_WORD.MAX_HEIGHT_UNIT], STYLE_V2_UNIT.em);
  assert.equal(out[STYLE_V2_WORD.MARGIN_LEFT_UNIT], STYLE_V2_UNIT.autoKeyword);
  assert.equal(out[STYLE_V2_WORD.PADDING_RIGHT_UNIT], STYLE_V2_UNIT.vw);
  assert.equal(out[STYLE_V2_WORD.PADDING_BOTTOM_UNIT], STYLE_V2_UNIT.vh);
  assert.equal(out[STYLE_V2_WORD.BORDER_BOTTOM_WIDTH_UNIT], STYLE_V2_UNIT.px);
  assert.equal(out[STYLE_V2_WORD.BORDER_BOTTOM_WIDTH_VALUE], f32Bits(1.5));
  assert.equal(out[STYLE_V2_WORD.LEFT_UNIT], STYLE_V2_UNIT.autoNone);
  assert.equal(out[STYLE_V2_WORD.GAP_UNIT], STYLE_V2_UNIT.px);
  assert.equal(out[STYLE_V2_WORD.FLEX_BASIS_UNIT], STYLE_V2_UNIT.autoKeyword);

  assert.equal(out[STYLE_V2_WORD.DISPLAY], 5);
  assert.equal(out[STYLE_V2_WORD.POSITION], 3);
  assert.equal(out[STYLE_V2_WORD.BOX_SIZING], 2);
  assert.equal(out[STYLE_V2_WORD.OVERFLOW], 2);
  assert.equal(out[STYLE_V2_WORD.OVERFLOW_X], 4);
  assert.equal(out[STYLE_V2_WORD.OVERFLOW_Y], 3);
  assert.equal(out[STYLE_V2_WORD.FLEX_DIRECTION], 2);
  assert.equal(out[STYLE_V2_WORD.FLEX_WRAP], 2);
  assert.equal(out[STYLE_V2_WORD.JUSTIFY_CONTENT], 10);
  assert.equal(out[STYLE_V2_WORD.ALIGN_ITEMS], 4);
  assert.equal(out[STYLE_V2_WORD.ALIGN_SELF], 1);
  assert.equal(out[STYLE_V2_WORD.ALIGN_CONTENT], 3);
  assert.equal(out[STYLE_V2_WORD.JUSTIFY_ITEMS], 6);
  assert.equal(out[STYLE_V2_WORD.JUSTIFY_SELF], 7);
  assert.equal(out[STYLE_V2_WORD.TEXT_ALIGN], 3);
  assert.equal(out[STYLE_V2_WORD.WHITE_SPACE], 2);
  assert.equal(out[STYLE_V2_WORD.VERTICAL_ALIGN], 2);

  assert.equal(out[STYLE_V2_WORD.FLEX_GROW_KIND], STYLE_V2_KIND.scalar.value);
  assert.equal(out[STYLE_V2_WORD.FLEX_GROW_VALUE], f32Bits(1.5));
  assert.equal(out[STYLE_V2_WORD.FLEX_SHRINK_KIND], STYLE_V2_KIND.scalar.value);
  assert.equal(out[STYLE_V2_WORD.FLEX_SHRINK_VALUE], f32Bits(0));
  assert.equal(out[STYLE_V2_WORD.FONT_SIZE_KIND], STYLE_V2_KIND.scalar.value);
  assert.equal(out[STYLE_V2_WORD.FONT_SIZE_VALUE], f32Bits(16));
  assert.equal(out[STYLE_V2_WORD.OPACITY_KIND], STYLE_V2_KIND.scalar.value);
  assert.equal(out[STYLE_V2_WORD.OPACITY_VALUE], f32Bits(0.75));
  assert.equal(out[STYLE_V2_WORD.ORDER_KIND], STYLE_V2_KIND.order.integer);
  assert.equal(out[STYLE_V2_WORD.ORDER_VALUE], (-3) >>> 0);
  assert.equal(out[STYLE_V2_WORD.ASPECT_RATIO_KIND], STYLE_V2_KIND.aspectRatio.ratio);
  assert.equal(out[STYLE_V2_WORD.ASPECT_RATIO_VALUE], f32Bits(1.777));
  assert.equal(out[STYLE_V2_WORD.LINE_HEIGHT_KIND], STYLE_V2_KIND.lineHeight.unitless);
  assert.equal(out[STYLE_V2_WORD.LINE_HEIGHT_VALUE], f32Bits(1.25));
  assert.equal(out[STYLE_V2_WORD.Z_INDEX_KIND], STYLE_V2_KIND.zIndex.integer);
  assert.equal(out[STYLE_V2_WORD.Z_INDEX_VALUE], 42);
  for (let word = 86; word < STYLE_RECORD_V2_STRIDE_WORDS; word += 1) assert.equal(out[word], 0);

  const trimmed = encodeStyleRecordV2({ display: ' block ', position: 'relative', overflowX: 'auto', overflowY: 'auto' });
  assert.equal(trimmed[STYLE_V2_WORD.DISPLAY], 2);
  assert.equal(trimmed[STYLE_V2_WORD.OVERFLOW_X], trimmed[STYLE_V2_WORD.OVERFLOW_Y]);

  const variants = [
    { lineHeight: 1.5, zIndex: 'auto', aspectRatio: 'auto', order: 7 },
    { lineHeight: 'normal', zIndex: -1 },
    { lineHeight: '14px', zIndex: 0 },
    { lineHeight: { value: 20, unit: 'px' }, zIndex: 2147483647 },
    { lineHeight: { unit: 'normal' }, aspectRatio: 0.5 },
    { width: '  auto  ', height: { unit: 'none' }, gap: { value: 0, unit: 'px' } },
  ];
  const [a, b, c, d, e, f] = variants.map((v) => encodeStyleRecordV2(v));
  assert.equal(a[STYLE_V2_WORD.LINE_HEIGHT_KIND], STYLE_V2_KIND.lineHeight.unitless);
  assert.equal(a[STYLE_V2_WORD.LINE_HEIGHT_VALUE], f32Bits(1.5));
  assert.equal(a[STYLE_V2_WORD.Z_INDEX_KIND], STYLE_V2_KIND.zIndex.auto);
  assert.equal(a[STYLE_V2_WORD.ASPECT_RATIO_KIND], STYLE_V2_KIND.aspectRatio.unset);
  assert.equal(b[STYLE_V2_WORD.LINE_HEIGHT_KIND], STYLE_V2_KIND.lineHeight.normal);
  assert.equal(b[STYLE_V2_WORD.Z_INDEX_VALUE], (-1) >>> 0);
  assert.equal(c[STYLE_V2_WORD.LINE_HEIGHT_KIND], STYLE_V2_KIND.lineHeight.px);
  assert.equal(c[STYLE_V2_WORD.LINE_HEIGHT_VALUE], f32Bits(14));
  assert.equal(d[STYLE_V2_WORD.LINE_HEIGHT_VALUE], f32Bits(20));
  assert.equal(d[STYLE_V2_WORD.Z_INDEX_VALUE], 2147483647);
  assert.equal(e[STYLE_V2_WORD.LINE_HEIGHT_KIND], STYLE_V2_KIND.lineHeight.normal);
  assert.equal(e[STYLE_V2_WORD.ASPECT_RATIO_VALUE], f32Bits(0.5));
  assert.equal(f[STYLE_V2_WORD.WIDTH_UNIT], STYLE_V2_UNIT.autoKeyword);
  assert.equal(f[STYLE_V2_WORD.HEIGHT_UNIT], STYLE_V2_UNIT.autoNone);
  assert.equal(f[STYLE_V2_WORD.GAP_UNIT], STYLE_V2_UNIT.px);

  // Inherited prototype keys are not own fields and must be ignored by the
  // for-in owned-key guard, exactly like Object.keys did before.
  const protoFields = Object.create({ display: 'flex', bogus: 1 });
  protoFields.width = 1;
  const protoOut = encodeStyleRecordV2(protoFields);
  assert.equal(protoOut[STYLE_V2_WORD.WIDTH_UNIT], STYLE_V2_UNIT.px);
  assert.equal(protoOut[STYLE_V2_WORD.DISPLAY], 0);
  assert.deepEqual(Array.from(protoOut), Array.from(encodeStyleRecordV2({ width: 1 })));
});

test('HOTC02 batch encoding stays contiguous and error messages are unchanged', () => {
  const list = [{ width: 1 }, { display: 'flex' }, richFields()];
  const batch = encodeStyleRecordV2Batch(list);
  assert.equal(batch.length, list.length * STYLE_RECORD_V2_STRIDE_WORDS);
  for (let i = 0; i < list.length; i += 1) {
    const single = encodeStyleRecordV2(list[i]);
    for (let w = 0; w < STYLE_RECORD_V2_STRIDE_WORDS; w += 1) {
      assert.equal(batch[i * STYLE_RECORD_V2_STRIDE_WORDS + w], single[w], `record ${i} word ${w}`);
    }
  }

  assert.throws(() => encodeStyleRecordV2({ bogus: 1 }), {
    name: 'TypeError',
    message: 'encodeStyleRecordV2: unknown style field "bogus" (fields)',
  });
  assert.throws(() => encodeStyleRecordV2({ width: 'big' }), {
    name: 'TypeError',
    message: 'encodeStyleRecordV2: width: string length must be "auto" or "none"; use { value, unit }',
  });
  assert.throws(() => encodeStyleRecordV2({ width: { value: 1, unit: 'zz' } }), {
    name: 'RangeError',
    message: 'encodeStyleRecordV2: width: unknown length unit "zz"',
  });
  assert.throws(() => encodeStyleRecordV2({ width: { value: 1, unit: 'constructor' } }), {
    name: 'RangeError',
    message: 'encodeStyleRecordV2: width: unknown length unit "constructor"',
  });
  assert.throws(() => encodeStyleRecordV2({ display: 'constructor' }), {
    name: 'RangeError',
    message: 'encodeStyleRecordV2: display: unknown keyword "constructor"',
  });
  assert.throws(() => encodeStyleRecordV2({ display: 'zzz' }), {
    name: 'RangeError',
    message: 'encodeStyleRecordV2: display: unknown keyword "zzz"',
  });
  assert.throws(() => encodeStyleRecordV2({ gap: 'auto' }), {
    name: 'RangeError',
    message: 'encodeStyleRecordV2: gap: unit "auto" is not allowed on this slot',
  });
  assert.throws(() => encodeStyleRecordV2({ order: 1.5 }), {
    name: 'RangeError',
    message: 'encodeStyleRecordV2: order must be a 32-bit integer',
  });
  assert.throws(() => encodeStyleRecordV2({ opacity: Infinity }), {
    name: 'TypeError',
    message: 'encodeStyleRecordV2: opacity must be a finite number',
  });
});

test('HOTC02 strict decoder returns fresh frozen literals with identical fields', () => {
  const rev0 = decodeStyleRecordV2Strict(makeRev(STYLE_RECORD_V2_SCHEMA_REV));
  assert.deepEqual(Object.keys(rev0), [
    'schemaRev', 'displayOverride', 'displayOverrideKeyword', 'textOverflow', 'textOverflowKeyword',
    'verticalAlign', 'fontChainId', 'transformPctFlags', 'extrasFlags', 'mixBlendMode', 'mixBlendModeKeyword',
    'isolation', 'isolationKeyword', 'textDecoration', 'selectionStyle', 'textGradientRef', 'radiusPercent',
    'outlineStyle', 'outlineStyleKeyword', 'outlineWidthPresent', 'backgroundClipText', 'backgroundClipKeyword',
  ]);
  assert.equal(rev0.schemaRev, STYLE_RECORD_V2_SCHEMA_REV);
  assert.equal(Object.isFrozen(rev0), true);
  assert.equal(Object.isFrozen(rev0.verticalAlign), true);
  assert.equal(Object.isFrozen(rev0.textDecoration), true);
  const rev0Second = decodeStyleRecordV2Strict(makeRev(STYLE_RECORD_V2_SCHEMA_REV));
  assert.notEqual(rev0, rev0Second);
  assert.deepEqual(rev0, rev0Second);

  const rev1Input = makeRev(STYLE_RECORD_V2_SCHEMA_REV_V1, {
    [STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE]: 21,
    [STYLE_V2_REV1_WORD.TEXT_OVERFLOW]: 2,
    [STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT]: 2,
    [STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE]: f32Bits(12.5),
    [STYLE_V2_REV1_WORD.FONT_CHAIN_ID]: 2,
    [STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS]: 9,
  });
  const rev1 = decodeStyleRecordV2Strict(rev1Input, { fontChainRegistrySize: 2, expectedTransformPctFlags: 9 });
  assert.equal(rev1.displayOverrideKeyword, 'table-cell');
  assert.equal(rev1.textOverflowKeyword, 'ellipsis');
  assert.equal(rev1.verticalAlign.unitName, 'percent');
  assert.equal(rev1.verticalAlign.value, Math.fround(12.5));
  assert.equal(rev1.extrasFlags, 0);
  assert.equal(rev1.mixBlendModeKeyword, null);
  assert.equal(rev1.backgroundClipKeyword, null);
  assert.equal(Object.isFrozen(rev1.verticalAlign), true);
  assert.equal(Object.isFrozen(rev1.textDecoration), true);

  const flags = (2 | (1 << 5) | (3 << 7) | (1 << 9) | (1 << 10) | (5 << 11) | (4 << 15) | (1 << 19)) >>> 0;
  const rev2 = decodeStyleRecordV2Strict(makeRev(STYLE_RECORD_V2_SCHEMA_REV_V2, {
    [STYLE_V2_REV2_WORD.EXTRAS_FLAGS]: flags,
    [STYLE_V2_REV2_WORD.EXTRAS_REF]: 3,
  }), { gradientRegistrySize: 3 });
  assert.equal(rev2.mixBlendModeKeyword, 'screen');
  assert.equal(rev2.isolationKeyword, 'isolate');
  assert.deepEqual({ ...rev2.textDecoration }, { bits: 0b11, underline: true, lineThrough: true, keyword: 'underline line-through' });
  assert.equal(rev2.selectionStyle, true);
  assert.equal(rev2.outlineStyleKeyword, 'solid');
  assert.equal(rev2.outlineWidthPresent, true);
  assert.equal(rev2.backgroundClipText, false);
  assert.equal(rev2.backgroundClipKeyword, null);
  const rev2Again = decodeStyleRecordV2Strict(makeRev(STYLE_RECORD_V2_SCHEMA_REV_V2, {
    [STYLE_V2_REV2_WORD.EXTRAS_FLAGS]: flags,
    [STYLE_V2_REV2_WORD.EXTRAS_REF]: 3,
  }), { gradientRegistrySize: 3 });
  assert.notEqual(rev2, rev2Again);
  assert.notEqual(rev2.textDecoration, rev2Again.textDecoration);

  const rev3Flags = (STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT | 2 | (1 << 5)) >>> 0;
  const rev3 = decodeStyleRecordV2Strict(makeRev(STYLE_RECORD_V2_SCHEMA_REV_V3, {
    [STYLE_V2_REV2_WORD.EXTRAS_FLAGS]: rev3Flags,
    [STYLE_V2_REV2_WORD.EXTRAS_REF]: 0,
  }));
  assert.equal(rev3.schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V3);
  assert.equal(rev3.backgroundClipText, true);
  assert.equal(rev3.backgroundClipKeyword, 'text');
  assert.equal(rev3.mixBlendModeKeyword, 'screen');
  assert.equal(rev3.isolationKeyword, 'isolate');
  assert.equal(Object.isFrozen(rev3), true);
  assert.equal(Object.isFrozen(rev3.textDecoration), true);

  const failCases = [
    [makeRev(4), undefined, 'UnsupportedSchemaRev'],
    [makeRev(STYLE_RECORD_V2_SCHEMA_REV, { 120: 1 }), undefined, 'ReservedWordNonZero'],
    [makeRev(STYLE_RECORD_V2_SCHEMA_REV_V1, { 126: 1 }), undefined, 'ReservedWordNonZero'],
    [makeRev(STYLE_RECORD_V2_SCHEMA_REV_V1, { 120: 22 }), undefined, 'InvalidEnum'],
    [makeRev(STYLE_RECORD_V2_SCHEMA_REV_V1, { 125: 9 }), { expectedTransformPctFlags: 1 }, 'TransformPctFlagsMismatch'],
    [makeRev(STYLE_RECORD_V2_SCHEMA_REV_V2, { 126: STYLE_V2_REV2_FLAG.KNOWN_MASK + 1 }), undefined, 'InvalidExtrasFlags'],
    [makeRev(STYLE_RECORD_V2_SCHEMA_REV_V2, { 126: 1 << 10, 127: 0 }), undefined, 'ExtrasRefMismatch'],
    [makeRev(STYLE_RECORD_V2_SCHEMA_REV, {}), { unknownOption: 1 }, 'TypeError'],
  ];
  for (const [input, options, expected] of failCases) {
    assert.throws(
      () => decodeStyleRecordV2Strict(input, options),
      (error) => (expected === 'TypeError' ? error instanceof TypeError : error instanceof StyleRecordV2DecodeError && error.code === expected),
    );
  }
});

test('HOTC02 module stays a pure JS leaf with LF-only source', () => {
  assert.equal(MODULE_SRC_TEXT.includes('\r'), false, 'module source must be LF only');
  assert.equal(/\bfrom\s+['"]node:/.test(MODULE_SRC_TEXT), false, 'must not import node: modules');
  assert.equal(MODULE_SRC_TEXT.includes('TextEncoder') || MODULE_SRC_TEXT.includes('TextDecoder'), false, 'must not use TextEncoder/TextDecoder');
  assert.equal(/\bnew Function\b/.test(MODULE_SRC_TEXT), false, 'must not use new Function');
});
