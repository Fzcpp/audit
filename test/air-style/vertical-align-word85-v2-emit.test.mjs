/**
 * M504: StyleRecord v2 word 85 (`STYLE_V2_WORD.VERTICAL_ALIGN`) keyword emission.
 *
 * Pins:
 *   - `buildStyleRecordV2FromComputed` emits the `vertical-align` keyword code
 *     on word 85 (STYLE_V2_ENUM.verticalAlign: baseline 1, middle 2, top 3,
 *     bottom 4, text-top 5, text-bottom 6, sub 7, super 8) for every CSS
 *     keyword, matching the Rust style kernel (`V2_VERTICAL_ALIGN` in
 *     `crates/audit-style-kernel/src/contract.rs`, `clean_css_keyword` +
 *     lookup in `emit.rs`) — cross-checked against the committed unified core
 *     `crates/audit-core/dist-v5/audit_core.wasm` kernel rows;
 *   - numeric values (px/%/em/rem/vw/vh, plain zero) keep word 85 == 0 and
 *     ride the rev1 numeric words 122/123 exactly as before;
 *   - `decodeStyleRecordV2Strict`, `decodeStyleRecordV2Fields().enums` and
 *     `normalizeStyleRecordV2Only` accept the emitted rows (the keyword stays
 *     off the rev1 unit/value words, so strict rev1 decoding stays 0/0).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import {
  STYLE_V2_EMIT_ERROR,
  StyleRecordV2EmitError,
  buildStyleRecordV2FromComputed,
  createComputedFieldBag,
  createStyleRecordV2EmitContext,
  decodeStyleRecordV2Fields,
} from '../../src/air-style/style-record-v2-emit.mjs';
import {
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_V2_ENUM,
  STYLE_V2_REV1_VERTICAL_ALIGN_UNIT,
  STYLE_V2_REV1_WORD,
  STYLE_V2_WORD,
  decodeStyleRecordV2Strict,
} from '../../src/air-contracts/style-record-v2.mjs';
import { normalizeStyleRecordV2Only } from '../../src/air-runtime/style-record-v2-normalize.mjs';
import { doc, el } from './helpers.mjs';

const VIEWPORT = Object.freeze({ width: 1000, height: 800 });

// Kernel `V2_VERTICAL_ALIGN` table pinned from
// crates/audit-style-kernel/src/contract.rs (identical order to the layout
// kernel `TYPED_STYLE_VERTICAL_ALIGN_KEYWORDS` and STYLE_V2_ENUM.verticalAlign).
const KERNEL_VERTICAL_ALIGN = Object.freeze({
  baseline: 1,
  middle: 2,
  top: 3,
  bottom: 4,
  'text-top': 5,
  'text-bottom': 6,
  sub: 7,
  super: 8,
});

const f32bits = (value) => new Uint32Array(new Float32Array([value]).buffer)[0] >>> 0;

function bagWithVerticalAlign(raw) {
  const bag = createComputedFieldBag();
  bag.verticalAlign = raw;
  bag.viewport = VIEWPORT;
  return bag;
}

test('M504 word 85: every vertical-align keyword emits its STYLE_V2_ENUM.verticalAlign code', () => {
  for (const [keyword, code] of Object.entries(KERNEL_VERTICAL_ALIGN)) {
    assert.equal(STYLE_V2_ENUM.verticalAlign[keyword], code, `${keyword}: JS enum table matches kernel table`);
    const ctx = createStyleRecordV2EmitContext({ viewport: VIEWPORT });
    const words = buildStyleRecordV2FromComputed(bagWithVerticalAlign(keyword), ctx);
    assert.equal(words[STYLE_V2_WORD.VERTICAL_ALIGN], code, `${keyword}: word 85 code`);
    assert.equal(words[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V1, `${keyword}: rev1`);
    // Keywords leave the rev1 numeric words unset.
    assert.equal(words[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT], 0, `${keyword}: rev1 unit stays 0`);
    assert.equal(words[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE], 0, `${keyword}: rev1 value stays 0`);

    const strict = decodeStyleRecordV2Strict(words, { expectedTransformPctFlags: 0 });
    assert.equal(strict.schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V1, `${keyword}: strict decode`);
    assert.deepEqual(
      { ...strict.verticalAlign },
      { unit: 0, unitName: 'none', valueBits: 0, value: 0 },
      `${keyword}: strict rev1 verticalAlign stays unset`,
    );
    const fields = decodeStyleRecordV2Fields(words, ctx.tables);
    assert.equal(fields.enums.verticalAlign, code, `${keyword}: decodeStyleRecordV2Fields enum code`);
    // normalizeStyleRecordV2Only accepts the row and exposes no verticalAlign
    // field today (word 85 is a layout word with no normalizer slot).
    const normalized = normalizeStyleRecordV2Only({ words, tables: ctx.tables });
    assert.equal(normalized.verticalAlign, undefined, `${keyword}: normalizer has no verticalAlign slot`);
    assert.equal(normalized.display, 1, `${keyword}: normalizer still decodes the row (legacy display block = 1)`);
  }
});

test('M504 word 85: case, whitespace and !important normalize like the Rust clean_css_keyword', () => {
  const cases = [
    ['MIDDLE', 'middle', 2],
    ['  middle  ', 'middle', 2],
    ['text-top !important', 'text-top', 5],
    ['SUPER', 'super', 8],
    ['Text-Bottom', 'text-bottom', 6],
  ];
  for (const [raw, keyword, code] of cases) {
    const ctx = createStyleRecordV2EmitContext({ viewport: VIEWPORT });
    const words = buildStyleRecordV2FromComputed(bagWithVerticalAlign(raw), ctx);
    assert.equal(words[STYLE_V2_WORD.VERTICAL_ALIGN], code, `${raw}: word 85 code (${keyword})`);
    assert.equal(words[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT], 0, `${raw}: rev1 unit stays 0`);
  }
});

test('M504 word 85: numeric / invalid vertical-align stays off word 85 and keeps rev1 122/123', () => {
  const cases = [
    // [raw, expected word 85, rev1 unit, rev1 value bits]
    ['2px', 0, STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.px, f32bits(2)],
    ['-2px', 0, STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.px, f32bits(-2)],
    ['0', 0, STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.px, 0],
    ['-10%', 0, STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.percent, f32bits(-10)],
    ['50%', 0, STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.percent, f32bits(50)],
    ['0.5em', 0, STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.em, f32bits(0.5)],
    ['2.5rem', 0, STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.rem, f32bits(2.5)],
    ['3vw', 0, STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.vw, f32bits(3)],
    ['-4vh', 0, STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.vh, f32bits(-4)],
    ['2ch', 0, 0, 0],
    ['calc(1px + 2px)', 0, 0, 0],
    ['bogus', 0, 0, 0],
    ['0.5', 0, 0, 0],
    [undefined, 0, 0, 0],
    [null, 0, 0, 0],
    ['', 0, 0, 0],
  ];
  for (const [raw, word85, unit, valueBits] of cases) {
    const ctx = createStyleRecordV2EmitContext({ viewport: VIEWPORT });
    const words = buildStyleRecordV2FromComputed(bagWithVerticalAlign(raw), ctx);
    assert.equal(words[STYLE_V2_WORD.VERTICAL_ALIGN], word85, `${String(raw)}: word 85`);
    assert.equal(words[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT], unit, `${String(raw)}: rev1 unit`);
    assert.equal(words[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE], valueBits, `${String(raw)}: rev1 value bits`);
    const strict = decodeStyleRecordV2Strict(words, { expectedTransformPctFlags: 0 });
    assert.equal(strict.verticalAlign.unit, unit, `${String(raw)}: strict unit`);
    assert.equal(strict.verticalAlign.valueBits, valueBits, `${String(raw)}: strict value bits`);
  }
});

test('M504 word 85: kernel runtime rows match the pinned Rust kernel table for every vertical-align value', () => {
  const cases = [
    ['baseline', 'baseline', 1, 0, 0],
    ['middle', 'middle', 2, 0, 0],
    ['top', 'top', 3, 0, 0],
    ['bottom', 'bottom', 4, 0, 0],
    ['text-top', 'text-top', 5, 0, 0],
    ['text-bottom', 'text-bottom', 6, 0, 0],
    ['sub', 'sub', 7, 0, 0],
    ['super', 'super', 8, 0, 0],
    ['px', '2px', 0, STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.px, f32bits(2)],
    ['pct', '-10%', 0, STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.percent, f32bits(-10)],
    ['em', '1.5em', 0, STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.em, f32bits(1.5)],
    ['zero', '0', 0, STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.px, 0],
    ['ch', '2ch', 0, 0, 0],
    ['calc', 'calc(1px + 2px)', 0, 0, 0],
    ['upper', 'MIDDLE', 2, 0, 0],
    ['bogus', 'bogus', 0, 0, 0],
  ];
  const rules = cases.map(([cls, value]) => ({
    selector: `.va-${cls}`,
    declarations: { 'vertical-align': value },
  }));
  rules.push({ selector: '.va-plain', declarations: { color: 'rgb(1, 2, 3)' } });
  const classes = cases.map(([cls]) => `va-${cls}`).concat('va-plain');
  const nodes = classes.map((cls) => el('div', { className: cls }));
  const root = doc(nodes);

  const h = createKernelTestHarness(rules);
  try {
    h.resolveTree(root, { viewport: VIEWPORT });
    for (const [cls, value, word85, unit, valueBits] of cases) {
      const node = nodes[classes.indexOf(`va-${cls}`)];
      const row = h.getStyleRecordV2(node);
      assert.ok(row && row.length === 128, `va-${cls}: kernel row present`);
      assert.equal(row[STYLE_V2_WORD.VERTICAL_ALIGN], word85, `va-${cls} (${value}): word 85`);
      assert.equal(row[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT], unit, `va-${cls} (${value}): rev1 unit word 122`);
      assert.equal(row[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE], valueBits, `va-${cls} (${value}): rev1 value word 123`);
    }
    const plain = h.getStyleRecordV2(nodes[classes.length - 1]);
    assert.equal(plain[STYLE_V2_WORD.VERTICAL_ALIGN], 0, 'undeclared vertical-align stays off word 85');
  } finally {
    h.dispose();
  }

  // Independent literal spot checks from the pinned KERNEL_VERTICAL_ALIGN table.
  for (const [keyword, code] of Object.entries(KERNEL_VERTICAL_ALIGN)) {
    const entry = cases.find(([cls]) => cls === keyword);
    assert.ok(entry, `${keyword}: case present`);
    assert.equal(entry[2], code, `${keyword}: literal word 85 code`);
  }
});

test('M504 word 85: vertical-align: inherit copies the parent keyword into word 85', () => {
  const parent = el('div', { className: 'va-parent' });
  const child = el('div', { className: 'va-child' });
  parent.childNodes.push(child);
  child.parentNode = parent;
  const root = doc([parent]);
  const h = createKernelTestHarness([
    { selector: '.va-parent', declarations: { 'vertical-align': 'middle' } },
    { selector: '.va-child', declarations: { 'vertical-align': 'inherit' } },
  ]);
  try {
    h.resolveTree(root, { viewport: VIEWPORT });
    assert.equal(h.getStyleRecordV2(parent)[STYLE_V2_WORD.VERTICAL_ALIGN], 2, 'parent middle');
    assert.equal(h.getStyleRecordV2(child)[STYLE_V2_WORD.VERTICAL_ALIGN], 2, 'child inherits middle');
  } finally {
    h.dispose();
  }
});

test('M504 word 85: buildStyleRecordV2FromComputed still fails closed on non-bag input', () => {
  assert.throws(
    () => buildStyleRecordV2FromComputed(null),
    (err) => err instanceof TypeError,
  );
  const ctx = createStyleRecordV2EmitContext({ viewport: VIEWPORT });
  assert.equal(
    STYLE_V2_EMIT_ERROR.COMPUTED_BAG_MISSING,
    'STYLE_V2_EMIT_COMPUTED_BAG_MISSING',
  );
  assert.ok(new StyleRecordV2EmitError(STYLE_V2_EMIT_ERROR.COMPUTED_BAG_MISSING, 'x') instanceof TypeError);
  const words = buildStyleRecordV2FromComputed(createComputedFieldBag(), ctx);
  assert.equal(words[STYLE_V2_WORD.VERTICAL_ALIGN], 0, 'default bag leaves word 85 unset');
});
