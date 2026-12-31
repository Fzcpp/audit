/**
 * M466 S6-3: StyleRecord v2 (128-word rows) parity for
 * src/air-assembly/pseudo-elements.mjs.
 *
 * Covers the origin-inheritance paint/font reads (color/fontSize/fontWeight),
 * the pseudo `display: inline` default clone for rev0..rev3 v2 rows and the v1
 * record path, and proves a v2 row is never read through v1 slots.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createStyleRecord,
  writeStyleF32,
  writeStyleU32,
  STYLE_U32,
  DISPLAY,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import {
  STYLE_RECORD_V2_SCHEMA_REV,
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_SCHEMA_REV_V2,
  STYLE_RECORD_V2_SCHEMA_REV_V3,
  STYLE_RECORD_V2_STRIDE_WORDS,
  STYLE_V2_ENUM,
  STYLE_V2_KIND,
  STYLE_V2_REV1_DISPLAY_OVERRIDE,
  STYLE_V2_REV1_WORD,
  STYLE_V2_REV2_WORD,
  STYLE_V2_WORD,
} from '../../src/air-contracts/style-record-v2.mjs';
import { STYLE_V2_PAINT_WORD } from '../../src/air-style/style-record-v2-emit.mjs';
import { createPseudoElementsFromLayout } from '../../src/air-assembly/pseudo-elements.mjs';

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
function writeV2F32(words, index, value) {
  f32Scratch[0] = value;
  words[index] = u32Scratch[0];
}
function readV2F32(words, index) {
  u32Scratch[0] = words[index] >>> 0;
  return f32Scratch[0];
}

function makeV1Record(options = {}) {
  const rec = createStyleRecord();
  const color = options.color || [0, 0, 0, 1];
  writeStyleF32(rec, STYLE_U32.COLOR_R, color[0]);
  writeStyleF32(rec, STYLE_U32.COLOR_G, color[1]);
  writeStyleF32(rec, STYLE_U32.COLOR_B, color[2]);
  writeStyleF32(rec, STYLE_U32.COLOR_A, color[3]);
  writeStyleF32(rec, STYLE_U32.FONT_SIZE, options.fontSize === undefined ? 16 : options.fontSize);
  writeStyleF32(rec, STYLE_U32.FONT_WEIGHT, options.fontWeight === undefined ? 400 : options.fontWeight);
  if (options.display !== undefined) writeStyleU32(rec, STYLE_U32.DISPLAY, options.display);
  return rec;
}

function makeV2Row(options = {}) {
  const words = new Uint32Array(STYLE_RECORD_V2_STRIDE_WORDS);
  const rev = options.rev === undefined ? STYLE_RECORD_V2_SCHEMA_REV : options.rev;
  words[STYLE_V2_WORD.SCHEMA_REV] = rev;
  const color = options.color || [0, 0, 0, 1];
  writeV2F32(words, STYLE_V2_PAINT_WORD.COLOR_R, color[0]);
  writeV2F32(words, STYLE_V2_PAINT_WORD.COLOR_G, color[1]);
  writeV2F32(words, STYLE_V2_PAINT_WORD.COLOR_B, color[2]);
  writeV2F32(words, STYLE_V2_PAINT_WORD.COLOR_A, color[3]);
  words[STYLE_V2_WORD.FONT_SIZE_KIND] = options.fontSizeKind === undefined
    ? STYLE_V2_KIND.scalar.value
    : options.fontSizeKind;
  if (words[STYLE_V2_WORD.FONT_SIZE_KIND] === STYLE_V2_KIND.scalar.value) {
    writeV2F32(words, STYLE_V2_WORD.FONT_SIZE_VALUE, options.fontSize === undefined ? 16 : options.fontSize);
  }
  writeV2F32(words, STYLE_V2_PAINT_WORD.FONT_WEIGHT, options.fontWeight === undefined ? 400 : options.fontWeight);
  if (options.display !== undefined) words[STYLE_V2_WORD.DISPLAY] = options.display;
  if (options.displayOverride !== undefined) {
    words[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE] = options.displayOverride;
  }
  if (options.extrasFlags !== undefined) words[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] = options.extrasFlags;
  if (options.extrasRef !== undefined) words[STYLE_V2_REV2_WORD.EXTRAS_REF] = options.extrasRef;
  return words;
}

function makeOrigin() {
  return { nodeType: 1, childNodes: [] };
}

function layoutMapFor(origin, pseudo = '::before') {
  return new Map([[origin, new Map([[pseudo, { x: 0, y: 0, w: 10, h: 10 }]])]]);
}

test('M466 pseudo origin inheritance reads v2 paint/font words identically to v1 slots', () => {
  const origin = makeOrigin();
  const layoutPseudos = layoutMapFor(origin);
  const color = [0.25, 0.5, 0.75, 1];
  const v1 = makeV1Record({ color, fontSize: 22, fontWeight: 700 });
  const v2 = makeV2Row({ color, fontSize: 22, fontWeight: 700 });
  // Poison the v1 slot positions inside the v2 row (word 0 = schema rev,
  // word 40..43 = v1 COLOR, word 60 = v1 FONT_SIZE, word 63 = v1 FONT_WEIGHT).
  // A v1-slot read on this row would inherit garbage instead of the v2 words.
  v2[STYLE_U32.COLOR_R] = 0x3f800000;
  v2[STYLE_U32.COLOR_G] = 0x3f800000;
  v2[STYLE_U32.COLOR_B] = 0x3f800000;
  v2[STYLE_U32.COLOR_A] = 0x3f800000;
  writeV2F32(v2, STYLE_U32.FONT_SIZE, 999);
  writeV2F32(v2, STYLE_U32.FONT_WEIGHT, 123);

  function descriptorFor(record) {
    const resolver = {
      resolveNode: () => record,
      resolvePseudo: () => ({ display: 'block' }),
      getPseudoContent: () => null,
    };
    const descriptors = createPseudoElementsFromLayout({
      root: origin,
      layoutPseudos,
      styleResolver: resolver,
    });
    assert.ok(Array.isArray(descriptors) && descriptors.length === 1);
    return descriptors[0];
  }

  const fromV1 = descriptorFor(v1);
  const fromV2 = descriptorFor(v2);
  assert.deepEqual(fromV2.style.color, fromV1.style.color);
  assert.deepEqual(fromV2.style.color, color);
  assert.equal(fromV2.style.fontSize, 22);
  assert.equal(fromV2.style.fontWeight, 700);
  assert.equal(fromV2.style.display, 'block');
  assert.equal(fromV2.style.color[0], 0.25, 'v2 color must come from paint words, not v1 slots');
});

test('M466 v2 pseudo display inline default clones rev1/rev2/rev3 rows and preserves schema rev + extras', () => {
  const origin = makeOrigin();
  const layoutPseudos = layoutMapFor(origin);
  const cases = [
    { rev: STYLE_RECORD_V2_SCHEMA_REV, hasOverride: false },
    { rev: STYLE_RECORD_V2_SCHEMA_REV_V1, hasOverride: true },
    { rev: STYLE_RECORD_V2_SCHEMA_REV_V2, hasOverride: true },
    { rev: STYLE_RECORD_V2_SCHEMA_REV_V3, hasOverride: true },
  ];
  for (const { rev, hasOverride } of cases) {
    const row = makeV2Row({
      rev,
      display: STYLE_V2_ENUM.display.block,
      displayOverride: hasOverride ? STYLE_V2_ENUM.display.block : 0,
      extrasFlags: rev >= STYLE_RECORD_V2_SCHEMA_REV_V2 ? 0x1234 : 0,
      extrasRef: rev >= STYLE_RECORD_V2_SCHEMA_REV_V2 ? 0x5678 : 0,
    });
    const resolver = {
      // effective map without `display`: the pseudo rule does not declare it,
      // so the CSS initial `display: inline` default must be patched in.
      _lookupSideEntry: () => ({ effective: new Map([['color', 'red']]) }),
      resolvePseudo: () => row,
      getPseudoContent: () => null,
    };
    const descriptors = createPseudoElementsFromLayout({
      root: origin,
      layoutPseudos,
      styleResolver: resolver,
    });
    assert.ok(Array.isArray(descriptors) && descriptors.length === 1, `rev ${rev}`);
    const descriptor = descriptors[0];
    const style = descriptor.style;
    assert.ok(style instanceof Uint32Array, `rev ${rev}: cloned v2 row`);
    assert.notEqual(style, row, `rev ${rev}: clone is a fresh row`);
    assert.equal(style[STYLE_V2_WORD.SCHEMA_REV], rev, `rev ${rev}: schema rev preserved`);
    assert.equal(style[STYLE_V2_WORD.DISPLAY], STYLE_V2_ENUM.display.inline, `rev ${rev}: word 1 inline`);
    if (hasOverride) {
      assert.equal(
        style[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE],
        STYLE_V2_REV1_DISPLAY_OVERRIDE.inline,
        `rev ${rev}: word 120 displayOverride inline`,
      );
    } else {
      assert.equal(style[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE], 0, 'rev 0 keeps words 120..127 zero');
    }
    if (rev >= STYLE_RECORD_V2_SCHEMA_REV_V2) {
      assert.equal(style[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], 0x1234, `rev ${rev}: rev2 extras flags kept`);
      assert.equal(style[STYLE_V2_REV2_WORD.EXTRAS_REF], 0x5678, `rev ${rev}: rev2 extras ref kept`);
    }
    assert.equal(row[STYLE_V2_WORD.DISPLAY], STYLE_V2_ENUM.display.block, `rev ${rev}: input row not mutated`);
    assert.equal(descriptor.styleRecordV2, style, `rev ${rev}: descriptor carries the normalized v2 row`);
  }
});

test('M466 v2 pseudo row already inline is returned unchanged (no clone)', () => {
  const origin = makeOrigin();
  const layoutPseudos = layoutMapFor(origin);
  const row = makeV2Row({
    rev: STYLE_RECORD_V2_SCHEMA_REV_V3,
    display: STYLE_V2_ENUM.display.inline,
    displayOverride: STYLE_V2_REV1_DISPLAY_OVERRIDE.inline,
  });
  const resolver = {
    _lookupSideEntry: () => ({ effective: new Map() }),
    resolvePseudo: () => row,
    getPseudoContent: () => null,
  };
  const descriptors = createPseudoElementsFromLayout({
    root: origin,
    layoutPseudos,
    styleResolver: resolver,
  });
  assert.equal(descriptors.length, 1);
  assert.equal(descriptors[0].style, row);
  assert.equal(descriptors[0].styleRecordV2, row);
});

test('M466 v1 record display inline default clone is unchanged', () => {
  const origin = makeOrigin();
  const layoutPseudos = layoutMapFor(origin);
  const record = makeV1Record({ display: DISPLAY.BLOCK });
  const resolver = {
    _lookupSideEntry: () => ({ effective: new Map() }),
    resolvePseudo: () => record,
    getPseudoContent: () => null,
  };
  const descriptors = createPseudoElementsFromLayout({
    root: origin,
    layoutPseudos,
    styleResolver: resolver,
  });
  assert.equal(descriptors.length, 1);
  const style = descriptors[0].style;
  assert.notEqual(style, record);
  assert.equal(style.u32[STYLE_U32.DISPLAY], DISPLAY.INLINE);
  assert.equal(record.u32[STYLE_U32.DISPLAY], DISPLAY.BLOCK, 'v1 record input not mutated');

  const inlineRecord = makeV1Record({ display: DISPLAY.INLINE });
  const inlineResolver = {
    _lookupSideEntry: () => ({ effective: new Map() }),
    resolvePseudo: () => inlineRecord,
    getPseudoContent: () => null,
  };
  const inlineDescriptors = createPseudoElementsFromLayout({
    root: origin,
    layoutPseudos,
    styleResolver: inlineResolver,
  });
  assert.equal(inlineDescriptors.length, 1);
  assert.equal(inlineDescriptors[0].style, inlineRecord);
});

test('M466 v2 row with unset font-size kind does not inherit a v1 font-size slot', () => {
  const origin = makeOrigin();
  const layoutPseudos = layoutMapFor(origin);
  const row = makeV2Row({
    color: [0, 0, 0, 1],
    fontSizeKind: STYLE_V2_KIND.scalar.unset,
    fontWeight: 400,
  });
  // v1 FONT_SIZE slot (word 60) carries a huge value; it must be ignored.
  writeV2F32(row, STYLE_U32.FONT_SIZE, 999);
  const resolver = {
    resolveNode: () => row,
    resolvePseudo: () => ({}),
    getPseudoContent: () => null,
  };
  const descriptors = createPseudoElementsFromLayout({
    root: origin,
    layoutPseudos,
    styleResolver: resolver,
  });
  assert.equal(descriptors.length, 1);
  assert.equal(descriptors[0].style.fontSize, undefined);
  assert.equal(descriptors[0].style.fontWeight, 400);
  assert.equal(readV2F32(row, STYLE_V2_WORD.FONT_SIZE_VALUE), 0);
});
