/**
 * M369 W3.5 S4b: StyleRecord v2 schema rev 2 extras-only slots (words 126/127).
 *
 * Pins:
 *   - the rev2 contract (STYLE_RECORD_V2_SCHEMA_REV_V2, STYLE_V2_REV2_WORD /
 *     STYLE_V2_REV2_FLAG / enum tables) and the strict decoder rules;
 *   - rev0 / rev1 records stay byte-identical: rev0 still rejects words
 *     120..127, rev1 still requires 126/127 zero, and a record without extras
 *     slots emits exactly the same rev1 bytes as before;
 *   - the JS emitter packs the extras payload from `resolved.extrasRev2`
 *     (pure `packStyleRecordV2Rev2Extras`) and interns an explicit
 *     `text-gradient` into the gradients side table (word 127 ref);
 *   - `emitStyleRecordV2ForNode` derives the pack from the resolver effective
 *     map (mix-blend-mode / isolation / text-decoration / outline / radius %
 *     / text-gradient / ::selection);
 *   - strict validation negatives: reserved bits, enum ranges, textGradient
 *     presence/ref mismatch, gradient ref range, unsupported schema rev.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  STYLE_RECORD_V2_SCHEMA_REV,
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_SCHEMA_REV_V2,
  STYLE_RECORD_V2_SCHEMA_REV_V3,
  STYLE_RECORD_V2_SUPPORTED_SCHEMA_REVS,
  STYLE_V2_REV2_BLEND,
  STYLE_V2_REV2_FLAG,
  STYLE_V2_REV2_ISOLATION,
  STYLE_V2_REV2_OUTLINE_STYLE,
  STYLE_V2_REV2_RADIUS_CORNER,
  STYLE_V2_REV2_TEXT_DECORATION,
  STYLE_V2_REV2_WORD,
  STYLE_V2_REV3_FLAG,
  STYLE_V2_REV3_WORD,
  StyleRecordV2DecodeError,
  decodeStyleRecordV2Strict,
} from '../../src/air-contracts/style-record-v2.mjs';
import { STYLE_V2_REV2_RECORD_FIELDS } from '../../src/air-contracts/style-side-tables-core.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  buildStyleRecordV2FromResolved,
  createStyleRecordV2EmitContext,
  emitStyleRecordV2ForNode,
  packStyleRecordV2Rev2Extras,
  rev2IsolationCode,
  rev2MixBlendModeCode,
  rev2RadiusPercentMask,
  rev2TextDecorationBits,
} from '../../src/air-style/style-record-v2-emit.mjs';
import { createStyleRecord } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { decodeSideTablesV2, encodeSideTablesV2 } from '../../src/air-contracts/style-side-tables.mjs';
import { doc, el } from './helpers.mjs';

const VP = Object.freeze({ width: 1000, height: 800 });

function baseSnapshot(overrides) {
  return {
    record: createStyleRecord(),
    computedBox: null,
    gridStyle: null,
    tableStyle: null,
    flexBasis: null,
    marginAuto: null,
    animationStyle: null,
    backgroundLayers: null,
    styleShadows: null,
    transformRecord: null,
    gradient: null,
    image: null,
    fontFamily: null,
    fontSize: 16,
    rootFontSize: 16,
    background: null,
    ...overrides,
  };
}

function rev2Words(flags, ref) {
  const words = new Uint32Array(128);
  words[0] = STYLE_RECORD_V2_SCHEMA_REV_V2;
  words[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] = flags >>> 0;
  words[STYLE_V2_REV2_WORD.EXTRAS_REF] = ref >>> 0;
  return words;
}

function packField(flags, shift, mask) {
  return (flags >>> shift) & mask;
}

test('M369 rev2 contract constants and tables (frozen, schema revs 0/1/2/3)', () => {
  assert.equal(STYLE_RECORD_V2_SCHEMA_REV, 0);
  assert.equal(STYLE_RECORD_V2_SCHEMA_REV_V1, 1);
  assert.equal(STYLE_RECORD_V2_SCHEMA_REV_V2, 2);
  assert.equal(STYLE_RECORD_V2_SCHEMA_REV_V3, 3);
  assert.deepEqual([...STYLE_RECORD_V2_SUPPORTED_SCHEMA_REVS], [0, 1, 2, 3]);
  assert.equal(Object.isFrozen(STYLE_V2_REV3_FLAG), true);
  assert.equal(STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_SHIFT, 20);
  assert.equal(STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT, 1 << 20);
  assert.equal(STYLE_V2_REV3_FLAG.KNOWN_MASK, 0x1fffff);
  assert.equal(STYLE_V2_REV3_WORD.EXTRAS_FLAGS, 126);
  assert.equal(STYLE_V2_REV3_WORD.EXTRAS_REF, 127);
  assert.equal(STYLE_V2_REV2_WORD.EXTRAS_FLAGS, 126);
  assert.equal(STYLE_V2_REV2_WORD.EXTRAS_REF, 127);
  assert.equal(Object.isFrozen(STYLE_V2_REV2_WORD), true);
  assert.equal(Object.isFrozen(STYLE_V2_REV2_FLAG), true);
  assert.equal(STYLE_V2_REV2_FLAG.KNOWN_MASK, 0xfffff);
  assert.equal(STYLE_V2_REV2_FLAG.MIX_BLEND_MASK, 0x1f);
  assert.equal(STYLE_V2_REV2_FLAG.ISOLATION_MASK, 0x3);
  assert.equal(STYLE_V2_REV2_FLAG.TEXT_DECORATION_SHIFT, 7);
  assert.equal(STYLE_V2_REV2_FLAG.SELECTION_STYLE_BIT, 1 << 9);
  assert.equal(STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT, 1 << 10);
  assert.equal(STYLE_V2_REV2_FLAG.RADIUS_PERCENT_SHIFT, 11);
  assert.equal(STYLE_V2_REV2_FLAG.OUTLINE_STYLE_SHIFT, 15);
  assert.equal(STYLE_V2_REV2_FLAG.OUTLINE_WIDTH_PRESENT_BIT, 1 << 19);
  // Enum tables mirror the render kernel BLEND_CODE_* order.
  assert.equal(STYLE_V2_REV2_BLEND.normal, 0);
  assert.equal(STYLE_V2_REV2_BLEND.multiply, 1);
  assert.equal(STYLE_V2_REV2_BLEND.luminosity, 15);
  assert.equal(STYLE_V2_REV2_BLEND['plus-lighter'], 16);
  assert.equal(STYLE_V2_REV2_ISOLATION.isolate, 1);
  assert.equal(STYLE_V2_REV2_TEXT_DECORATION.underline, 1);
  assert.equal(STYLE_V2_REV2_TEXT_DECORATION.lineThrough, 2);
  assert.equal(STYLE_V2_REV2_RADIUS_CORNER.bottomLeft, 8);
  assert.equal(STYLE_V2_REV2_OUTLINE_STYLE.solid, 4);
  assert.equal(STYLE_V2_REV2_OUTLINE_STYLE.outset, 9);
  assert.deepEqual([...STYLE_V2_REV2_RECORD_FIELDS], [
    'textDecoration', 'selectionStyle', 'textGradient', 'mixBlendMode',
    'isolation', 'radiusRaw', 'outline',
  ]);
});

test('M369 rev0/rev1 records keep their exact decode rules (rev2 is opt-in)', () => {
  const rev0 = new Uint32Array(128);
  for (let word = 120; word < 128; word += 1) {
    const bad = new Uint32Array(128);
    bad[word] = 1;
    assert.throws(
      () => decodeStyleRecordV2Strict(bad),
      (err) => err instanceof StyleRecordV2DecodeError && err.code === 'ReservedWordNonZero' && err.word === word,
      `rev0 word ${word}`,
    );
  }
  const rev1 = new Uint32Array(128);
  rev1[0] = STYLE_RECORD_V2_SCHEMA_REV_V1;
  const decoded = decodeStyleRecordV2Strict(rev1);
  assert.equal(decoded.schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V1);
  assert.equal(decoded.extrasFlags, 0);
  assert.equal(decoded.textGradientRef, 0);
  assert.equal(decoded.selectionStyle, false);
  for (const word of [126, 127]) {
    const bad = new Uint32Array(rev1);
    bad[word] = 1;
    assert.throws(
      () => decodeStyleRecordV2Strict(bad),
      (err) => err instanceof StyleRecordV2DecodeError && err.code === 'ReservedWordNonZero' && err.word === word,
      `rev1 reserved ${word}`,
    );
  }
  const unsupported = new Uint32Array(128);
  unsupported[0] = 4;
  assert.throws(
    () => decodeStyleRecordV2Strict(unsupported),
    (err) => err instanceof StyleRecordV2DecodeError && err.code === 'UnsupportedSchemaRev',
  );
  const rev0Decoded = decodeStyleRecordV2Strict(rev0);
  assert.equal(rev0Decoded.schemaRev, 0);
  assert.equal(rev0Decoded.extrasFlags, 0);
  assert.equal(rev0Decoded.backgroundClipText, false);
  assert.equal(rev0Decoded.backgroundClipKeyword, null);
});

test('M369 rev2 decoder accepts the packed extras payload and all-zero payload', () => {
  const empty = rev2Words(0, 0);
  const emptyDecoded = decodeStyleRecordV2Strict(empty);
  assert.equal(emptyDecoded.schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V2);
  assert.equal(emptyDecoded.extrasFlags, 0);
  assert.equal(emptyDecoded.mixBlendMode, 0);
  assert.equal(emptyDecoded.mixBlendModeKeyword, null);
  assert.equal(emptyDecoded.isolation, 0);
  assert.equal(emptyDecoded.textDecoration.keyword, null);
  assert.equal(emptyDecoded.selectionStyle, false);
  assert.equal(emptyDecoded.outlineStyle, 0);

  let flags = 0;
  flags |= STYLE_V2_REV2_BLEND.screen;
  flags |= STYLE_V2_REV2_ISOLATION.isolate << STYLE_V2_REV2_FLAG.ISOLATION_SHIFT;
  flags |= (STYLE_V2_REV2_TEXT_DECORATION.underline | STYLE_V2_REV2_TEXT_DECORATION.lineThrough)
    << STYLE_V2_REV2_FLAG.TEXT_DECORATION_SHIFT;
  flags |= STYLE_V2_REV2_FLAG.SELECTION_STYLE_BIT;
  flags |= STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT;
  flags |= (STYLE_V2_REV2_RADIUS_CORNER.topLeft | STYLE_V2_REV2_RADIUS_CORNER.bottomRight)
    << STYLE_V2_REV2_FLAG.RADIUS_PERCENT_SHIFT;
  flags |= STYLE_V2_REV2_OUTLINE_STYLE.dashed << STYLE_V2_REV2_FLAG.OUTLINE_STYLE_SHIFT;
  flags |= STYLE_V2_REV2_FLAG.OUTLINE_WIDTH_PRESENT_BIT;
  const decoded = decodeStyleRecordV2Strict(rev2Words(flags, 5), { gradientRegistrySize: 5 });
  assert.equal(decoded.schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V2);
  assert.equal(decoded.mixBlendMode, STYLE_V2_REV2_BLEND.screen);
  assert.equal(decoded.mixBlendModeKeyword, 'screen');
  assert.equal(decoded.isolation, 1);
  assert.equal(decoded.isolationKeyword, 'isolate');
  assert.deepEqual(
    { ...decoded.textDecoration },
    { bits: 3, underline: true, lineThrough: true, keyword: 'underline line-through' },
  );
  assert.equal(decoded.selectionStyle, true);
  assert.equal(decoded.textGradientRef, 5);
  assert.equal(decoded.radiusPercent, STYLE_V2_REV2_RADIUS_CORNER.topLeft | STYLE_V2_REV2_RADIUS_CORNER.bottomRight);
  assert.equal(decoded.outlineStyle, STYLE_V2_REV2_OUTLINE_STYLE.dashed);
  assert.equal(decoded.outlineStyleKeyword, 'dashed');
  assert.equal(decoded.outlineWidthPresent, true);
  // Rev1 payload words decode exactly like rev1.
  const withRev1 = rev2Words(0, 0);
  withRev1[121] = 2; // textOverflow ellipsis
  assert.equal(decodeStyleRecordV2Strict(withRev1).textOverflow, 2);
  // plus-lighter (code 16) is a valid rev2 code (render kernel BLEND_CODE_MAX).
  const plus = decodeStyleRecordV2Strict(rev2Words(STYLE_V2_REV2_BLEND['plus-lighter'], 0));
  assert.equal(plus.mixBlendMode, 16);
});

test('M369 rev2 decoder strict negatives (reserved bits, enums, refs, rev)', () => {
  const expectCode = (flags, ref, code, field, options) => {
    assert.throws(
      () => decodeStyleRecordV2Strict(rev2Words(flags, ref), options),
      (err) => {
        assert.equal(err instanceof StyleRecordV2DecodeError, true, `${code}: typed error`);
        assert.equal(err.code, code, `${code}: code`);
        if (field !== undefined) assert.equal(err.field, field, `${code}: field`);
        return true;
      },
      `${code}`,
    );
  };
  // Reserved bits 20..31.
  expectCode(1 << 20, 0, 'InvalidExtrasFlags', 'extrasFlags');
  // mixBlendMode 17..31.
  expectCode(17, 0, 'InvalidEnum', 'mixBlendMode');
  // isolation 2..3.
  expectCode(2 << STYLE_V2_REV2_FLAG.ISOLATION_SHIFT, 0, 'InvalidEnum', 'isolation');
  // outlineStyle 10..15.
  expectCode(10 << STYLE_V2_REV2_FLAG.OUTLINE_STYLE_SHIFT, 0, 'InvalidEnum', 'outlineStyle');
  // textGradient presence bit vs word 127, both directions.
  expectCode(STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT, 0, 'ExtrasRefMismatch', 'textGradient');
  expectCode(0, 4, 'ExtrasRefMismatch', 'textGradient');
  // Gradient registry bound when supplied.
  expectCode(STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT, 4, 'GradientRefOutOfRange', 'textGradientRef', { gradientRegistrySize: 3 });
  // Unknown schema rev.
  const bad = new Uint32Array(128);
  bad[0] = 4;
  assert.throws(
    () => decodeStyleRecordV2Strict(bad),
    (err) => err instanceof StyleRecordV2DecodeError && err.code === 'UnsupportedSchemaRev',
  );
});

test('M441 rev3 decoder: word 126 bit 20 background-clip:text, rev2 rejects it, unknown bits fail closed', () => {
  const rev3Words = (flags, ref) => {
    const words = rev2Words(flags, ref);
    words[0] = STYLE_RECORD_V2_SCHEMA_REV_V3;
    return words;
  };
  // Rev3 accepts bit 20 and keeps the rev2 payload decoding.
  let flags = STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT;
  flags |= STYLE_V2_REV2_BLEND.multiply;
  flags |= STYLE_V2_REV2_ISOLATION.isolate << STYLE_V2_REV2_FLAG.ISOLATION_SHIFT;
  flags |= STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT;
  const decoded = decodeStyleRecordV2Strict(rev3Words(flags, 2), { gradientRegistrySize: 2 });
  assert.equal(decoded.schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V3);
  assert.equal(decoded.backgroundClipText, true);
  assert.equal(decoded.backgroundClipKeyword, 'text');
  assert.equal(decoded.mixBlendModeKeyword, 'multiply');
  assert.equal(decoded.isolationKeyword, 'isolate');
  assert.equal(decoded.textGradientRef, 2);
  // Rev3 with bit 20 clear decodes backgroundClipText false.
  const plain = decodeStyleRecordV2Strict(rev3Words(0, 0));
  assert.equal(plain.schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V3);
  assert.equal(plain.backgroundClipText, false);
  assert.equal(plain.backgroundClipKeyword, null);
  // Rev2 still rejects bit 20 (InvalidExtrasFlags).
  assert.throws(
    () => decodeStyleRecordV2Strict(rev2Words(STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT, 0)),
    (err) => err instanceof StyleRecordV2DecodeError && err.code === 'InvalidExtrasFlags' && err.word === 126,
  );
  // Rev3 rejects reserved bits 21..31.
  for (const bit of [21, 22, 31]) {
    assert.throws(
      () => decodeStyleRecordV2Strict(rev3Words(1 << bit, 0)),
      (err) => err instanceof StyleRecordV2DecodeError && err.code === 'InvalidExtrasFlags',
      `rev3 bit ${bit}`,
    );
  }
  assert.throws(
    () => decodeStyleRecordV2Strict(rev3Words(0xffffffff, 0)),
    (err) => err instanceof StyleRecordV2DecodeError && err.code === 'InvalidExtrasFlags',
  );
  // Rev3 keeps the rev2 textGradient presence/ref cross-word rule.
  assert.throws(
    () => decodeStyleRecordV2Strict(rev3Words(STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT | STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT, 0)),
    (err) => err instanceof StyleRecordV2DecodeError && err.code === 'ExtrasRefMismatch',
  );
  // Rev4+ stays unsupported.
  const rev4 = rev2Words(0, 0);
  rev4[0] = 4;
  assert.throws(
    () => decodeStyleRecordV2Strict(rev4),
    (err) => err instanceof StyleRecordV2DecodeError && err.code === 'UnsupportedSchemaRev',
  );
});

test('M369 packStyleRecordV2Rev2Extras mirrors the rev2 word 126 layout', () => {
  assert.deepEqual(packStyleRecordV2Rev2Extras(null, 0), { flags: 0, textGradientRef: 0 });
  assert.deepEqual(
    packStyleRecordV2Rev2Extras({ mixBlendMode: 'normal', isolation: 'auto', textDecoration: 'none', outline: 'none' }, 0),
    { flags: 0, textGradientRef: 0 },
  );
  const pack = packStyleRecordV2Rev2Extras({
    mixBlendMode: 'color-dodge',
    isolation: 'isolate',
    textDecoration: 'underline line-through',
    selectionStyle: true,
    textGradient: 'linear-gradient(red, blue)',
    radiusCorners: ['50%', '4px', 'calc(10% + 2px)', '4px'],
    outline: '2px solid red',
  }, 7);
  assert.equal(pack.textGradientRef, 7);
  assert.equal(packField(pack.flags, STYLE_V2_REV2_FLAG.MIX_BLEND_SHIFT, STYLE_V2_REV2_FLAG.MIX_BLEND_MASK), STYLE_V2_REV2_BLEND['color-dodge']);
  assert.equal(packField(pack.flags, STYLE_V2_REV2_FLAG.ISOLATION_SHIFT, STYLE_V2_REV2_FLAG.ISOLATION_MASK), 1);
  assert.equal(packField(pack.flags, STYLE_V2_REV2_FLAG.TEXT_DECORATION_SHIFT, STYLE_V2_REV2_FLAG.TEXT_DECORATION_MASK), 3);
  assert.equal((pack.flags & STYLE_V2_REV2_FLAG.SELECTION_STYLE_BIT) !== 0, true);
  assert.equal((pack.flags & STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT) !== 0, true);
  assert.equal(packField(pack.flags, STYLE_V2_REV2_FLAG.RADIUS_PERCENT_SHIFT, STYLE_V2_REV2_FLAG.RADIUS_PERCENT_MASK), 0b0101);
  assert.equal(packField(pack.flags, STYLE_V2_REV2_FLAG.OUTLINE_STYLE_SHIFT, STYLE_V2_REV2_FLAG.OUTLINE_STYLE_MASK), STYLE_V2_REV2_OUTLINE_STYLE.solid);
  assert.equal((pack.flags & STYLE_V2_REV2_FLAG.OUTLINE_WIDTH_PRESENT_BIT) !== 0, true);
  // Invalid values drop to the default slot values (JS resolver parity).
  assert.equal(rev2MixBlendModeCode('bogus'), 0);
  assert.equal(rev2MixBlendModeCode('plus-lighter'), 0, 'plus-lighter is not a style cascade keyword');
  assert.equal(rev2IsolationCode('bogus'), 0);
  assert.equal(rev2TextDecorationBits('underline underline'), 0);
  assert.equal(rev2TextDecorationBits('wavy'), 0);
  assert.equal(rev2RadiusPercentMask(['4px', '4px', '4px', '4px']), 0);
  assert.equal(rev2RadiusPercentMask(['4px', '4px', '4px', '10%']), STYLE_V2_REV2_RADIUS_CORNER.bottomLeft);
  // Outline no-op / invalid values keep the flags word zero.
  assert.deepEqual(packStyleRecordV2Rev2Extras({ outline: 'none' }, 0), { flags: 0, textGradientRef: 0 });
  assert.deepEqual(packStyleRecordV2Rev2Extras({ outlineWidth: '0px' }, 0), { flags: 0, textGradientRef: 0 });
  assert.deepEqual(packStyleRecordV2Rev2Extras({ outline: 'bogus' }, 0), { flags: 0, textGradientRef: 0 });
});

test('M369 buildStyleRecordV2FromResolved emits rev2 only for non-zero extras and keeps rev1 bytes', () => {
  const context = createStyleRecordV2EmitContext({ viewport: VP });
  const plain = baseSnapshot();
  const plainWords = buildStyleRecordV2FromResolved(plain, context);
  assert.equal(plainWords[0], STYLE_RECORD_V2_SCHEMA_REV_V1);
  assert.equal(plainWords[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], 0);
  assert.equal(plainWords[STYLE_V2_REV2_WORD.EXTRAS_REF], 0);

  // All-default extras produce byte-identical rev1 words.
  const defaults = baseSnapshot({
    extrasRev2: {
      mixBlendMode: 'normal',
      isolation: 'auto',
      textDecoration: 'none',
      selectionStyle: false,
      textGradient: 'none',
      radiusCorners: ['4px', '4px', '4px', '4px'],
      outline: 'none',
    },
  });
  const defaultWords = buildStyleRecordV2FromResolved(defaults, context);
  assert.deepEqual(Array.from(defaultWords), Array.from(plainWords), 'default extras stay byte-identical rev1');

  // Non-default extras flip word 0 to rev2 and keep words 120..125 rev1-exact.
  const extras = baseSnapshot({
    extrasRev2: {
      mixBlendMode: 'multiply',
      isolation: 'isolate',
      textDecoration: 'underline',
      selectionStyle: false,
      textGradient: null,
      radiusCorners: ['50%', '4px', '4px', '4px'],
      outline: '2px solid red',
    },
  });
  const extraWords = buildStyleRecordV2FromResolved(extras, context);
  assert.equal(extraWords[0], STYLE_RECORD_V2_SCHEMA_REV_V2);
  for (let word = 120; word < 126; word += 1) {
    assert.equal(extraWords[word], plainWords[word], `rev2 word ${word} keeps the rev1 payload`);
  }
  const decoded = decodeStyleRecordV2Strict(extraWords, {
    expectedTransformPctFlags: plainWords[125],
    gradientRegistrySize: context.tables.gradients.length,
  });
  assert.equal(decoded.mixBlendModeKeyword, 'multiply');
  assert.equal(decoded.isolationKeyword, 'isolate');
  assert.equal(decoded.textDecoration.keyword, 'underline');
  assert.equal(decoded.radiusPercent, STYLE_V2_REV2_RADIUS_CORNER.topLeft);
  assert.equal(decoded.outlineStyle, STYLE_V2_REV2_OUTLINE_STYLE.solid);
  assert.equal(decoded.outlineWidthPresent, true);

  // An explicit text-gradient interns a gradients row and sets word 127.
  const gradientWords = buildStyleRecordV2FromResolved(baseSnapshot({
    extrasRev2: { textGradient: 'linear-gradient(red, blue)' },
  }), context);
  assert.equal(gradientWords[0], STYLE_RECORD_V2_SCHEMA_REV_V2);
  assert.notEqual(gradientWords[STYLE_V2_REV2_WORD.EXTRAS_REF], 0);
  assert.equal((gradientWords[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] & STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT) !== 0, true);
  const decodedGradient = decodeStyleRecordV2Strict(gradientWords, {
    gradientRegistrySize: context.tables.gradients.length,
  });
  assert.equal(decodedGradient.textGradientRef, gradientWords[STYLE_V2_REV2_WORD.EXTRAS_REF]);
  assert.equal(context.tables.gradients.length, 1, 'explicit text gradient interned one gradients row');

  // Invalid text-gradient drops like JS (no rev2 slot, record stays rev1).
  const invalidGradient = buildStyleRecordV2FromResolved(baseSnapshot({
    extrasRev2: { textGradient: 'not-a-gradient' },
  }), context);
  assert.equal(invalidGradient[0], STYLE_RECORD_V2_SCHEMA_REV_V1);
  assert.equal(invalidGradient[STYLE_V2_REV2_WORD.EXTRAS_REF], 0);
});

test('M369 emitStyleRecordV2ForNode derives rev2 slots from the resolver effective map', () => {
  const rules = [
    {
      selector: '.extras',
      declarations: {
        'mix-blend-mode': 'screen',
        isolation: 'isolate',
        'text-decoration': 'line-through',
        outline: '2px dashed red',
        'border-top-left-radius': '50%',
        'text-gradient': 'linear-gradient(red, blue)',
      },
    },
    { selector: '.plain', declarations: { 'min-height': '1px' } },
  ];
  const extras = el('div', { className: 'extras' });
  const plain = el('div', { className: 'plain' });
  const root = doc([extras, plain]);
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  resolver.resolveTree(root, { viewport: VP });
  const context = createStyleRecordV2EmitContext({ viewport: VP });

  const extrasWords = emitStyleRecordV2ForNode(resolver, extras, { viewport: VP, context });
  assert.equal(extrasWords[0], STYLE_RECORD_V2_SCHEMA_REV_V2);
  const decoded = decodeStyleRecordV2Strict(extrasWords, {
    gradientRegistrySize: context.tables.gradients.length,
  });
  assert.equal(decoded.mixBlendModeKeyword, 'screen');
  assert.equal(decoded.isolationKeyword, 'isolate');
  assert.equal(decoded.textDecoration.keyword, 'line-through');
  assert.equal(decoded.outlineStyle, STYLE_V2_REV2_OUTLINE_STYLE.dashed);
  assert.equal(decoded.outlineWidthPresent, true);
  assert.equal(decoded.radiusPercent, STYLE_V2_REV2_RADIUS_CORNER.topLeft);
  assert.notEqual(decoded.textGradientRef, 0);

  const plainWords = emitStyleRecordV2ForNode(resolver, plain, { viewport: VP, context });
  assert.equal(plainWords[0], STYLE_RECORD_V2_SCHEMA_REV_V1, 'plain node stays rev1');
  assert.equal(plainWords[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], 0);

  // M429: the runtime resolver path now emits rev2 extras rows too.
  const runtimeExtras = resolver.getStyleRecordV2(extras);
  assert.equal(runtimeExtras[0], STYLE_RECORD_V2_SCHEMA_REV_V2);
  assert.equal(runtimeExtras[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], extrasWords[STYLE_V2_REV2_WORD.EXTRAS_FLAGS]);
  assert.equal(runtimeExtras[STYLE_V2_REV2_WORD.EXTRAS_REF], extrasWords[STYLE_V2_REV2_WORD.EXTRAS_REF]);
  const runtimeDecoded = decodeStyleRecordV2Strict(runtimeExtras, {
    gradientRegistrySize: resolver.getStyleRecordV2SideTables().gradients.length,
  });
  assert.equal(runtimeDecoded.mixBlendModeKeyword, 'screen');
  assert.equal(runtimeDecoded.isolationKeyword, 'isolate');
  assert.equal(runtimeDecoded.textDecoration.keyword, 'line-through');
  assert.equal(runtimeDecoded.outlineStyle, STYLE_V2_REV2_OUTLINE_STYLE.dashed);
  assert.equal(runtimeDecoded.outlineWidthPresent, true);
  assert.equal(runtimeDecoded.radiusPercent, STYLE_V2_REV2_RADIUS_CORNER.topLeft);
  assert.notEqual(runtimeDecoded.textGradientRef, 0);
});

test('M369 ::selection pseudo rows carry the selectionStyle slot', () => {
  const rules = [
    { selector: '.sel', declarations: { color: '#0000ff' } },
    { selector: '.sel::selection', declarations: { color: '#ff0000', 'background-color': '#ffff00' } },
  ];
  const sel = el('div', { className: 'sel' });
  sel.__pseudoElements = ['::selection'];
  const root = doc([sel]);
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  resolver.resolveTree(root, { viewport: VP });
  const context = createStyleRecordV2EmitContext({ viewport: VP });
  const words = emitStyleRecordV2ForNode(resolver, sel, { viewport: VP, context, pseudoElement: '::selection' });
  assert.equal(words[0], STYLE_RECORD_V2_SCHEMA_REV_V2);
  const decoded = decodeStyleRecordV2Strict(words);
  assert.equal(decoded.selectionStyle, true);
  // The selection colors ride the normal paint words 89..96.
  const tables = decodeSideTablesV2(encodeSideTablesV2(context.tables));
  assert.ok(tables);
});
