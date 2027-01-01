/**
 * M369 W3.5 S4b: StyleRecord v2 schema rev 2 extras-only slots (words 126/127).
 *
 * Pins:
 *   - the rev2 contract (STYLE_RECORD_V2_SCHEMA_REV_V2, STYLE_V2_REV2_WORD /
 *     STYLE_V2_REV2_FLAG / enum tables) and the strict decoder rules;
 *   - rev0 / rev1 records keep their exact decode rules (rev0 rejects words
 *     120..127, rev1 requires 126/127 zero, a record without extras slots
 *     emits the same rev1 bytes);
 *   - the emitter packs the extras payload from `computedBag.extrasRev2`
 *     (pure `packStyleRecordV2Rev2Extras`) and interns an explicit
 *     `text-gradient` into the gradients side table (word 127 ref);
 *   - kernel-resolved rows decode the rev2 extras payload (mix-blend-mode /
 *     isolation / text-decoration / outline / radius % / text-gradient);
 *   - strict validation negatives: reserved bits, enum ranges, textGradient
 *     presence/ref mismatch, gradient ref range, unsupported schema rev.
 */

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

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
import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import { decodeSideTablesV2, encodeSideTablesV2 } from '../../src/air-contracts/style-side-tables.mjs';
import { SIDE_TABLE_KIND } from '../../src/air-contracts/style-side-tables-core.mjs';
import { doc, el } from './helpers.mjs';

const VP = Object.freeze({ width: 1000, height: 800 });

// M160 VALCUT VC1: value parsing evaluates through the bound value core
// adapter (no JS fallback). Bind the real unified core wasm for these tests
// and restore the previous provider afterwards.
const wasmModule = new WebAssembly.Module(
  new Uint8Array(readFileSync(fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
);
const wasmInstance = new WebAssembly.Instance(wasmModule, {});
const valueCoreAdapter = createValueCoreAdapter({
  exports: wasmInstance.exports,
  memory: wasmInstance.exports.memory,
});
const initialValueCoreProvider = getValueCoreAdapterProvider();
before(() => {
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});
after(() => {
  setValueCoreAdapterProvider(initialValueCoreProvider);
});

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

function asv2Of(tables) {
  const out = {};
  for (const kind of SIDE_TABLE_KIND) out[kind] = tables[kind] || [];
  return out;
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

test('M369 kernel-resolved rows carry the rev2/rev3 extras payload (words 126/127)', () => {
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
  const harness = createKernelTestHarness(rules);
  try {
    const root = doc([extras, plain]);
    harness.resolveTree(root, { viewport: VP });
    const tables = harness.getStyleRecordV2SideTables();
    const gradCount = Array.isArray(tables.gradients) ? tables.gradients.length : 0;

    const extrasWords = harness.getStyleRecordV2(extras);
    assert.equal(extrasWords[0], STYLE_RECORD_V2_SCHEMA_REV_V3, 'extras row carries the rev3 tree rev');
    assert.equal((extrasWords[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT), 0);
    const decoded = decodeStyleRecordV2Strict(extrasWords, { gradientRegistrySize: gradCount });
    assert.equal(decoded.mixBlendModeKeyword, 'screen');
    assert.equal(decoded.isolationKeyword, 'isolate');
    assert.equal(decoded.textDecoration.keyword, 'line-through');
    assert.equal(decoded.outlineStyle, STYLE_V2_REV2_OUTLINE_STYLE.dashed);
    assert.equal(decoded.outlineWidthPresent, true);
    assert.equal(decoded.radiusPercent, STYLE_V2_REV2_RADIUS_CORNER.topLeft);
    assert.notEqual(decoded.textGradientRef, 0);

    const plainWords = harness.getStyleRecordV2(plain);
    assert.equal(plainWords[0], STYLE_RECORD_V2_SCHEMA_REV_V1, 'plain node stays rev1');
    assert.equal(plainWords[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], 0);
    assert.equal(plainWords[STYLE_V2_REV2_WORD.EXTRAS_REF], 0);

    // Side tables round-trip through the ASV2 codec.
    const roundTripped = decodeSideTablesV2(encodeSideTablesV2(asv2Of(tables)));
    assert.equal(roundTripped.gradients.length, gradCount);
  } finally {
    harness.dispose();
  }
});

test('M369 ::selection pseudo rows carry the selectionStyle slot', () => {
  const rules = [
    { selector: '.sel', declarations: { color: '#0000ff' } },
    { selector: '.sel::selection', declarations: { color: '#ff0000', 'background-color': '#ffff00' } },
  ];
  const sel = el('div', { className: 'sel' });
  sel.__pseudoElements = ['::selection'];
  const harness = createKernelTestHarness(rules);
  try {
    harness.resolveTree(doc([sel]), { viewport: VP });
    const words = harness.getStyleRecordV2(sel, '::selection');
    assert.ok(words instanceof Uint32Array, '::selection row resolves');
    assert.equal(words[0], STYLE_RECORD_V2_SCHEMA_REV_V3);
    const decoded = decodeStyleRecordV2Strict(words);
    assert.equal(decoded.selectionStyle, true);
    // The selection colors ride the normal paint words 89..96.
    const fields = harness.getStyleRecordV2SideTables();
    assert.ok(fields);
    const tables = decodeSideTablesV2(encodeSideTablesV2(asv2Of(fields)));
    assert.ok(tables);
  } finally {
    harness.dispose();
  }
});
