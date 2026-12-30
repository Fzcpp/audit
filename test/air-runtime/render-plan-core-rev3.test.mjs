// M447: StyleRecord v2 schema rev 3 (M441 background-clip:text slot)
// consumption parity tests.
//
// Covers:
//   - contract decode: rev3 word 126 bit 20 decodes to backgroundClipText /
//     backgroundClipKeyword 'text'; rev2 still rejects bit 20; rev3 rejects
//     bits 21..31; rev4 rejected;
//   - normalizeStyleRowForKernel rev3 acceptance on Core ABI 3 / 4 / 5:
//     zero-extras and bit-20 rev3 rows validate through decodeStyleRecordV2Strict
//     and stage unchanged (words 120..127 preserved); host-owned words
//     115/116/118 still stripped, paint words 108..114/117/119 kept;
//   - fail-closed: rev > 3 -> schema-rev-unsupported; invalid rev3 payload ->
//     rev3-payload-invalid (reserved bits 21..31, enum overflow, textGradient
//     presence/ref mismatch, rev1 payload word out of range); rev3 on Core
//     ABI 2 -> schema-rev-unsupported (never downgraded); rev1 on Core ABI 2
//     still downgrades to rev0 (unchanged);
//   - style-record-v2-normalize: rev3 zero-extras normalizes like rev2; bit 20
//     surfaces backgroundClip 'text' (null when clear); rev2 extras fields
//     decode on rev3 rows; gradientRegistrySize / expectedTransformPctFlags
//     decode options apply to rev3;
//   - render-plan.mjs mixed path (v2WordsConsistentWithRecord) accepts rev3:
//     zero-extras rev3 equals the legacy record, rev2 extras + bit 20 apply,
//     invalid rev3 payload / mismatched record fall back to the legacy record.

import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  RENDER_PLAN_CORE_ERROR,
  RenderPlanCoreError,
  normalizeStyleRowForKernel,
} from '../../src/air-runtime/render-plan-core.mjs';
import { normalizeStyle } from '../../src/air-runtime/render-plan.mjs';
import {
  StyleRecordV2NormalizeError,
  normalizeStyleRecordV2Only,
  v2Rev2ExtrasStyleFields,
} from '../../src/air-runtime/style-record-v2-normalize.mjs';
import {
  STYLE_RECORD_V2_SCHEMA_REV_V2,
  STYLE_RECORD_V2_SCHEMA_REV_V3,
  STYLE_V2_REV1_TEXT_OVERFLOW,
  STYLE_V2_REV2_BLEND,
  STYLE_V2_REV2_BLEND_MAX,
  STYLE_V2_REV2_FLAG,
  STYLE_V2_REV2_ISOLATION,
  STYLE_V2_REV2_ISOLATION_MAX,
  STYLE_V2_REV2_OUTLINE_STYLE,
  STYLE_V2_REV2_OUTLINE_STYLE_MAX,
  STYLE_V2_REV2_WORD,
  STYLE_V2_REV3_FLAG,
  STYLE_V2_REV3_WORD,
  STYLE_V2_WORD,
  decodeStyleRecordV2Strict,
} from '../../src/air-contracts/style-record-v2.mjs';

const VP = Object.freeze({ width: 400, height: 300, dpr: 1 });
const F32 = Math.fround;

const scratchF32 = new Float32Array(1);
const scratchU32 = new Uint32Array(scratchF32.buffer);
function f32Bits(value) {
  scratchF32[0] = F32(value);
  return scratchU32[0] >>> 0;
}

let nextNodeId = 1;
function el(tag, cls) {
  return {
    nodeType: 1,
    nodeId: nextNodeId++,
    tagName: tag.toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: cls || '',
    attributes: {},
    style: {},
    flags: 0,
  };
}

function syntheticRow(overrides = {}) {
  const row = new Uint32Array(128);
  row[1] = 2; // STYLE_V2_ENUM.display.block
  row[92] = f32Bits(1); // background-color alpha 1
  for (const [index, value] of Object.entries(overrides)) row[Number(index)] = value >>> 0;
  return row;
}

function rev3ExtrasFlags(extra = 0) {
  return (
    STYLE_V2_REV2_BLEND.multiply
    | (STYLE_V2_REV2_ISOLATION.isolate << STYLE_V2_REV2_FLAG.ISOLATION_SHIFT)
    | STYLE_V2_REV2_FLAG.SELECTION_STYLE_BIT
    | (STYLE_V2_REV2_OUTLINE_STYLE.solid << STYLE_V2_REV2_FLAG.OUTLINE_STYLE_SHIFT)
    | STYLE_V2_REV2_FLAG.OUTLINE_WIDTH_PRESENT_BIT
    | extra
  ) >>> 0;
}

function rev3Row(flags = 0, extrasRef = 0, extra = {}) {
  return syntheticRow({
    0: STYLE_RECORD_V2_SCHEMA_REV_V3,
    [STYLE_V2_REV3_WORD.EXTRAS_FLAGS]: flags,
    [STYLE_V2_REV3_WORD.EXTRAS_REF]: extrasRef,
    ...extra,
  });
}

function expectCoreError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof RenderPlanCoreError, `expected RenderPlanCoreError(${code}), got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.name, 'RenderPlanCoreError');
    assert.equal(err.code, code, `error code ${err.code} != ${code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `extra check failed for ${code}: ${err.message}`);
    return true;
  });
}

function hasV2Meta(style) {
  return Object.getOwnPropertySymbols(style).length > 0;
}

function buildFixture() {
  nextNodeId = 1;
  const root = el('div', 'root');
  const card = el('div', 'card');
  root.childNodes.push(card);
  card.parentNode = root;
  const resolver = new StyleResolver();
  resolver.setRules([{
    selector: '.card',
    declarations: {
      'background-color': 'rgb(9, 9, 9)',
      color: 'rgb(200, 100, 50)',
      'border-radius': '4px',
      'text-overflow': 'ellipsis',
    },
  }]);
  const res = resolver.resolveTree(root, { viewport: VP });
  return { root, card, resolver, res };
}

function rev3WordsFor(card, res, overrides = {}) {
  const words = new Uint32Array(res.stylesV2.get(card));
  words[0] = STYLE_RECORD_V2_SCHEMA_REV_V3;
  words[STYLE_V2_REV3_WORD.EXTRAS_FLAGS] = 0;
  words[STYLE_V2_REV3_WORD.EXTRAS_REF] = 0;
  for (const [index, value] of Object.entries(overrides)) {
    words[Number(index)] = value >>> 0;
  }
  return words;
}

test('M447 contract: rev3 decodes background-clip:text bit; rev2 rejects bit 20; rev4 rejected', () => {
  const rev3Clip = rev3Row(rev3ExtrasFlags(STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT));
  const decoded = decodeStyleRecordV2Strict(rev3Clip);
  assert.equal(decoded.schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V3);
  assert.equal(decoded.backgroundClipText, true);
  assert.equal(decoded.backgroundClipKeyword, 'text');
  assert.equal(decoded.mixBlendModeKeyword, 'multiply');
  assert.equal(decoded.isolationKeyword, 'isolate');
  assert.equal(decoded.selectionStyle, true);
  assert.equal(decoded.outlineStyleKeyword, 'solid');
  assert.equal(decoded.outlineWidthPresent, true);

  // Zero-extras rev3 row keeps the clip bit clear.
  const rev3Clear = decodeStyleRecordV2Strict(rev3Row());
  assert.equal(rev3Clear.schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V3);
  assert.equal(rev3Clear.backgroundClipText, false);
  assert.equal(rev3Clear.backgroundClipKeyword, null);

  // Rev2 still rejects bit 20.
  const rev2Bit20 = syntheticRow({
    0: STYLE_RECORD_V2_SCHEMA_REV_V2,
    [STYLE_V2_REV2_WORD.EXTRAS_FLAGS]: STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT,
  });
  assert.throws(
    () => decodeStyleRecordV2Strict(rev2Bit20),
    (err) => err.code === 'InvalidExtrasFlags',
  );

  // Rev3 rejects bits 21..31 and rev 4+.
  for (let bit = 21; bit < 32; bit += 1) {
    assert.throws(
      () => decodeStyleRecordV2Strict(rev3Row(1 << bit)),
      (err) => err.code === 'InvalidExtrasFlags',
      `rev3 bit ${bit}`,
    );
  }
  for (const rev of [4, 7, 0xffffffff]) {
    assert.throws(
      () => decodeStyleRecordV2Strict(syntheticRow({ 0: rev })),
      (err) => err.code === 'UnsupportedSchemaRev',
      `rev ${rev}`,
    );
  }
});

test('M447 normalizeStyleRowForKernel rev3 acceptance: Core ABI 3 / 4 / 5 stage rev3 rows unchanged', () => {
  const rev3Zero = syntheticRow({ 0: STYLE_RECORD_V2_SCHEMA_REV_V3 });
  for (const abi of [3, 4, 5]) {
    const staged = normalizeStyleRowForKernel(rev3Zero, abi, 9);
    assert.equal(staged.revDowngraded, false, `Core ABI ${abi} never downgrades rev3`);
    assert.equal(staged.row[0], STYLE_RECORD_V2_SCHEMA_REV_V3);
    assert.equal(staged.stripped, 0);
    assert.deepEqual([...staged.row.subarray(120, 128)], [0, 0, 0, 0, 0, 0, 0, 0]);
  }

  // Rev3 row with the background-clip:text bit + rev2 extras payload and
  // rev1 payload words: staged byte-identical on Core ABI 3 / 4 / 5.
  const flags = rev3ExtrasFlags(STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT);
  const rev3Extras = rev3Row(flags, 0, {
    120: 2, // rev1 displayOverride block
    121: STYLE_V2_REV1_TEXT_OVERFLOW.ellipsis,
    125: 15, // rev1 transformPctFlags mask
  });
  const decoded = decodeStyleRecordV2Strict(rev3Extras);
  assert.equal(decoded.schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V3);
  assert.equal(decoded.backgroundClipText, true);
  assert.equal(decoded.mixBlendModeKeyword, 'multiply');
  for (const abi of [3, 4, 5]) {
    const staged = normalizeStyleRowForKernel(rev3Extras, abi, 4);
    assert.equal(staged.revDowngraded, false);
    assert.equal(staged.row[0], STYLE_RECORD_V2_SCHEMA_REV_V3);
    assert.equal(staged.row[STYLE_V2_REV3_WORD.EXTRAS_FLAGS], flags >>> 0);
    assert.equal(staged.row[STYLE_V2_REV3_WORD.EXTRAS_REF], 0);
    assert.equal(staged.row[120], 2);
    assert.equal(staged.row[121], STYLE_V2_REV1_TEXT_OVERFLOW.ellipsis);
    assert.equal(staged.row[125], 15);
    assert.equal(staged.stripped, 0);
  }

  // Host-owned words 115/116/118 are still stripped on rev3 rows; paint words
  // 108..114/117/119 are kept untouched.
  const hostOwnedRev3 = rev3Row(0, 0, {
    108: 4,
    115: 1,
    116: 2,
    118: 3,
    119: 5,
  });
  for (const abi of [3, 4, 5]) {
    const staged = normalizeStyleRowForKernel(hostOwnedRev3, abi, 6);
    assert.equal(staged.stripped, 3);
    assert.equal(staged.row[115], 0);
    assert.equal(staged.row[116], 0);
    assert.equal(staged.row[118], 0);
    assert.equal(staged.row[108], 4);
    assert.equal(staged.row[119], 5);
    assert.equal(staged.row[0], STYLE_RECORD_V2_SCHEMA_REV_V3);
    assert.equal(staged.revDowngraded, false);
  }
});

test('M447 normalizeStyleRowForKernel rev3 fail-closed: rev > 3, invalid rev3 payload, rev3 on Core ABI 2', () => {
  // Schema rev > 3 is rejected (typed code + nodeId + schemaRev).
  for (const rev of [4, 7, 0xffffffff]) {
    expectCoreError(
      () => normalizeStyleRowForKernel(syntheticRow({ 0: rev }), 3, 5),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.reason === 'schema-rev-unsupported' && err.nodeId === 5 && err.schemaRev === rev,
    );
  }
  // Invalid rev3 payloads are validated through decodeStyleRecordV2Strict.
  const invalidPayloads = [
    ['reserved extras flag bit 21', rev3Row(1 << 21)],
    ['mixBlendMode out of range', rev3Row(STYLE_V2_REV2_BLEND_MAX + 1)],
    ['isolation out of range', rev3Row((STYLE_V2_REV2_ISOLATION_MAX + 1) << STYLE_V2_REV2_FLAG.ISOLATION_SHIFT)],
    ['outlineStyle out of range', rev3Row((STYLE_V2_REV2_OUTLINE_STYLE_MAX + 1) << STYLE_V2_REV2_FLAG.OUTLINE_STYLE_SHIFT)],
    ['textGradient presence without ref', rev3Row(STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT, 0)],
    ['textGradient ref without presence bit', rev3Row(0, 1)],
    ['rev1 payload word out of range', rev3Row(0, 0, { 120: 99 })],
  ];
  for (const [label, row] of invalidPayloads) {
    for (const abi of [3, 4, 5]) {
      expectCoreError(
        () => normalizeStyleRowForKernel(row, abi, 8),
        RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
        (err) => err.reason === 'rev3-payload-invalid'
          && err.nodeId === 8
          && err.schemaRev === STYLE_RECORD_V2_SCHEMA_REV_V3,
      );
    }
    assert.ok(label);
  }
  // Rev3 rows are never downgraded: Core ABI 2 fails closed.
  expectCoreError(
    () => normalizeStyleRowForKernel(syntheticRow({ 0: STYLE_RECORD_V2_SCHEMA_REV_V3 }), 2, 3),
    RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
    (err) => err.reason === 'schema-rev-unsupported' && err.nodeId === 3 && err.schemaRev === STYLE_RECORD_V2_SCHEMA_REV_V3,
  );
  // Rev1 on Core ABI 2 still downgrades to rev0 (unchanged lower-ABI behavior).
  const rev1 = syntheticRow({ 0: 1, 121: STYLE_V2_REV1_TEXT_OVERFLOW.ellipsis });
  const stagedRev1 = normalizeStyleRowForKernel(rev1, 2, 2);
  assert.equal(stagedRev1.revDowngraded, true);
  assert.equal(stagedRev1.row[0], 0);
});

test('M447 style-record-v2-normalize: rev3 decodes backgroundClipText and rev2 extras parity', () => {
  const { card, res } = buildFixture();
  const tables = res.sideTablesV2;

  // Zero-extras rev3 row normalizes identically to its rev2 counterpart.
  const rev2Words = rev3WordsFor(card, res, { 0: STYLE_RECORD_V2_SCHEMA_REV_V2 });
  const rev3Words = rev3WordsFor(card, res);
  const rev2Style = normalizeStyle(null, null, null, { styleRecordV2: rev2Words, sideTablesV2: tables });
  const rev3Style = normalizeStyle(null, null, null, { styleRecordV2: rev3Words, sideTablesV2: tables });
  assert.deepEqual(rev3Style, rev2Style, 'zero-extras rev3 normalizes like rev2');
  assert.equal(rev3Style.backgroundClip, null, 'rev3 bit clear keeps backgroundClip null');
  assert.deepEqual(
    normalizeStyleRecordV2Only({ words: rev3Words, tables }),
    rev3Style,
    'direct v2-only entry equals normalizeStyle for rev3',
  );

  // Rev3 word 126 bit 20 surfaces backgroundClip 'text' and keeps the rev2
  // extras decoding (blend / isolation / selection / outline).
  const flags = rev3ExtrasFlags(STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT);
  const rev3Extras = rev3WordsFor(card, res, {
    [STYLE_V2_REV3_WORD.EXTRAS_FLAGS]: flags,
    [STYLE_V2_REV3_WORD.EXTRAS_REF]: 0,
  });
  const extrasStyle = normalizeStyle(null, null, null, { styleRecordV2: rev3Extras, sideTablesV2: tables });
  assert.equal(extrasStyle.backgroundClip, 'text', 'rev3 bit 20 -> backgroundClip text');
  assert.equal(extrasStyle.mixBlendMode, 'multiply');
  assert.equal(extrasStyle.isolation, 'isolate');
  assert.deepEqual(extrasStyle.selectionStyle, {
    backgroundColor: extrasStyle.bgColor.slice(),
    color: extrasStyle.color.slice(),
  });
  assert.equal(extrasStyle.outlineStyle, 'solid');
  assert.equal(extrasStyle.outlineWidthPresent, true);
  assert.equal(extrasStyle.textOverflow, 'ellipsis', 'rev1 payload words still drive textOverflow');
  assert.deepEqual(
    normalizeStyleRecordV2Only({ words: rev3Extras, tables }),
    extrasStyle,
    'direct v2-only entry equals normalizeStyle for rev3 extras',
  );

  // v2Rev2ExtrasStyleFields decodes rev3 directly.
  const decodedRev3 = decodeStyleRecordV2Strict(rev3Extras);
  const fields = v2Rev2ExtrasStyleFields(decodedRev3, tables, {
    bgColor: extrasStyle.bgColor,
    color: extrasStyle.color,
    radius: extrasStyle.radius,
  });
  assert.equal(fields.backgroundClipText, true);
  assert.equal(fields.mixBlendMode, 'multiply');
  const fieldsRev2 = v2Rev2ExtrasStyleFields(
    decodeStyleRecordV2Strict(rev2Words),
    tables,
    { bgColor: rev2Style.bgColor, color: rev2Style.color, radius: rev2Style.radius },
  );
  assert.equal(fieldsRev2.backgroundClipText, false);

  // gradientRegistrySize bounds rev3 word 127 exactly like rev2.
  const rev3Gradient = rev3WordsFor(card, res, {
    [STYLE_V2_REV3_WORD.EXTRAS_FLAGS]: STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT,
    [STYLE_V2_REV3_WORD.EXTRAS_REF]: 1,
  });
  assert.throws(
    () => normalizeStyleRecordV2Only({ words: rev3Gradient, tables: { ...tables, gradients: [] } }),
    (err) => err instanceof StyleRecordV2NormalizeError
      && err.code === 'INVALID_STYLE_RECORD_V2'
      && err.causeCode === 'GradientRefOutOfRange',
  );
});

test('M447 render-plan mixed path: v2WordsConsistentWithRecord accepts rev3 (extras + background-clip:text)', () => {
  const { card, res } = buildFixture();
  const record = res.styles.get(card);
  const tables = res.sideTablesV2;
  const legacy = normalizeStyle(record, null, null, null);

  // Zero-extras rev3 row: accepted (v2 meta kept) and equal to legacy.
  const rev3Zero = rev3WordsFor(card, res);
  const rev3Style = normalizeStyle(record, null, null, { styleRecordV2: rev3Zero, sideTablesV2: tables });
  assert.equal(hasV2Meta(rev3Style), true, 'mixed path accepts rev3 words');
  assert.deepEqual(rev3Style, legacy, 'zero-extras rev3 mixed path equals legacy record');

  // Rev3 extras + bit 20: rev2 extras apply and backgroundClip becomes 'text'.
  const flags = rev3ExtrasFlags(STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT);
  const rev3Extras = rev3WordsFor(card, res, {
    [STYLE_V2_REV3_WORD.EXTRAS_FLAGS]: flags,
    [STYLE_V2_REV3_WORD.EXTRAS_REF]: 0,
  });
  const extrasStyle = normalizeStyle(record, null, null, { styleRecordV2: rev3Extras, sideTablesV2: tables });
  assert.equal(hasV2Meta(extrasStyle), true, 'rev3 extras row keeps the v2 meta');
  assert.equal(extrasStyle.backgroundClip, 'text', 'rev3 bit 20 wins over absent extras');
  assert.equal(extrasStyle.mixBlendMode, 'multiply');
  assert.equal(extrasStyle.isolation, 'isolate');
  assert.equal(extrasStyle.selectionStyle !== null, true);

  // Rev3 bit clear with extras backgroundClip stays on the legacy fallback.
  const withExtras = normalizeStyle(record, null, { backgroundClip: 'text' }, {
    styleRecordV2: rev3Zero,
    sideTablesV2: tables,
  });
  assert.equal(hasV2Meta(withExtras), true);
  assert.equal(withExtras.backgroundClip, 'text', 'legacy extras fallback stays when rev3 bit is clear');

  // Invalid rev3 payload (reserved bit 21) falls back to the legacy record.
  const badRev3 = rev3WordsFor(card, res, {
    [STYLE_V2_REV3_WORD.EXTRAS_FLAGS]: 1 << 21,
  });
  const badStyle = normalizeStyle(record, null, null, { styleRecordV2: badRev3, sideTablesV2: tables });
  assert.equal(hasV2Meta(badStyle), false, 'invalid rev3 payload falls back to legacy');
  assert.deepEqual(badStyle, legacy);

  // Mismatched legacy record (word 92 alpha differs) falls back to legacy.
  const mismatched = rev3WordsFor(card, res, {
    [STYLE_V2_REV3_WORD.EXTRAS_FLAGS]: flags,
    [STYLE_V2_REV3_WORD.EXTRAS_REF]: 0,
    92: f32Bits(0.25),
  });
  const mismatchedStyle = normalizeStyle(record, null, null, { styleRecordV2: mismatched, sideTablesV2: tables });
  assert.equal(hasV2Meta(mismatchedStyle), false, 'rev3 row disagreeing with the record falls back');
  assert.deepEqual(mismatchedStyle, legacy);
});
