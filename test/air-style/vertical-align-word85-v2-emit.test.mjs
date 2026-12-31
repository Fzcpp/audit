/**
 * M504: StyleRecord v2 word 85 (`STYLE_V2_WORD.VERTICAL_ALIGN`) keyword emission.
 *
 * Pins:
 *   - `buildStyleRecordV2FromComputed` emits the `vertical-align` keyword code
 *     on word 85 (STYLE_V2_ENUM.verticalAlign: baseline 1, middle 2, top 3,
 *     bottom 4, text-top 5, text-bottom 6, sub 7, super 8) for every CSS
 *     keyword, matching the Rust style kernel (`V2_VERTICAL_ALIGN` in
 *     `crates/audit-style-kernel/src/contract.rs`, `clean_css_keyword` +
 *     lookup in `emit.rs`) — cross-checked against the committed
 *     `crates/audit-style-kernel/dist/audit_style_kernel.wasm` kernel rows;
 *   - numeric values (px/%/em/rem/vw/vh, plain zero) keep word 85 == 0 and
 *     ride the rev1 numeric words 122/123 exactly as before;
 *   - `decodeStyleRecordV2Strict`, `decodeStyleRecordV2Fields().enums` and
 *     `normalizeStyleRecordV2Only` accept the emitted rows (the keyword stays
 *     off the rev1 unit/value words, so strict rev1 decoding stays 0/0).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import {
  STYLE_V2_EMIT_ERROR,
  StyleRecordV2EmitError,
  buildStyleRecordV2FromComputed,
  createComputedFieldBag,
  createStyleRecordV2EmitContext,
  decodeStyleRecordV2Fields,
  emitStyleRecordV2ForNode,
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
const WASM_PATH = fileURLToPath(new URL('../../crates/audit-style-kernel/dist/audit_style_kernel.wasm', import.meta.url));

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

function apr1FromRules(rules) {
  return encodePrecompiledRules({
    version: 1,
    rules: rules.map((rule, index) => {
      const ast = parseSelectorList(rule.selector);
      return {
        selector: ast,
        declarations: Object.entries(rule.declarations).map(([prop, value]) => ({
          prop,
          value: String(value),
          important: false,
        })),
        media: null,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
}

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

test('M504 word 85: resolver runtime rows match the committed Rust kernel wasm for every vertical-align value', () => {
  const cases = [
    ['baseline', 'baseline'],
    ['middle', 'middle'],
    ['top', 'top'],
    ['bottom', 'bottom'],
    ['text-top', 'text-top'],
    ['text-bottom', 'text-bottom'],
    ['sub', 'sub'],
    ['super', 'super'],
    ['px', '2px'],
    ['pct', '-10%'],
    ['em', '1.5em'],
    ['zero', '0'],
    ['ch', '2ch'],
    ['calc', 'calc(1px + 2px)'],
    ['upper', 'MIDDLE'],
    ['bogus', 'bogus'],
  ];
  const rules = cases.map(([cls, value]) => ({
    selector: `.va-${cls}`,
    declarations: { 'vertical-align': value },
  }));
  rules.push({ selector: '.va-plain', declarations: { color: 'rgb(1, 2, 3)' } });
  const classes = cases.map(([cls]) => `va-${cls}`).concat('va-plain');
  const nodes = classes.map((cls) => el('div', { className: cls }));
  const root = doc(nodes);

  const jsResolver = new StyleResolver();
  jsResolver.setRules(rules);
  jsResolver.resolveTree(root, { viewport: VIEWPORT });

  const facade = createStyleKernelResolver({
    wasmBytes: new Uint8Array(readFileSync(WASM_PATH)),
    precompiledRules: apr1FromRules(rules),
  });
  const kernelResult = facade.resolveTree(root, { viewport: VIEWPORT });
  const context = createStyleRecordV2EmitContext({ viewport: VIEWPORT });

  for (const cls of classes) {
    const node = nodes[classes.indexOf(cls)];
    const jsWords = jsResolver.getStyleRecordV2(node);
    assert.equal(jsResolver.getStyleRecordV2Error(node), null, `${cls}: no emitter error`);
    const emitted = emitStyleRecordV2ForNode(jsResolver, node, { viewport: VIEWPORT, context });
    assert.deepEqual(Array.from(jsWords), Array.from(emitted), `${cls}: runtime and standalone rows agree`);

    const kernelWords = kernelResult.stylesV2.get(node);
    assert.equal(
      jsWords[STYLE_V2_WORD.VERTICAL_ALIGN],
      kernelWords[STYLE_V2_WORD.VERTICAL_ALIGN],
      `${cls}: word 85 matches the Rust kernel row`,
    );
    assert.equal(
      jsWords[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT],
      kernelWords[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT],
      `${cls}: rev1 unit word 122 matches the Rust kernel row`,
    );
    assert.equal(
      jsWords[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE],
      kernelWords[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE],
      `${cls}: rev1 value word 123 matches the Rust kernel row`,
    );
  }

  // Independent literal spot checks (not derived from either side).
  const byClass = new Map(classes.map((cls, i) => [cls, nodes[i]]));
  const word85 = (cls) => jsResolver.getStyleRecordV2(byClass.get(cls))[STYLE_V2_WORD.VERTICAL_ALIGN];
  for (const [keyword, code] of Object.entries(KERNEL_VERTICAL_ALIGN)) {
    assert.equal(word85(`va-${keyword}`), code, `${keyword}: resolver row word 85`);
  }
  assert.equal(word85('va-upper'), 2, 'MIDDLE keyword code');
  assert.equal(word85('va-px'), 0, 'numeric vertical-align stays off word 85');
  assert.equal(word85('va-pct'), 0, 'percentage vertical-align stays off word 85');
  assert.equal(word85('va-ch'), 0, 'ch unit stays off word 85');
  assert.equal(word85('va-calc'), 0, 'calc() stays off word 85');
  assert.equal(word85('va-bogus'), 0, 'invalid keyword stays off word 85');
  assert.equal(word85('va-plain'), 0, 'undeclared vertical-align stays off word 85');
});

test('M504 word 85: vertical-align: inherit copies the parent keyword into word 85', () => {
  const parent = el('div', { className: 'va-parent' });
  const child = el('div', { className: 'va-child' });
  parent.childNodes.push(child);
  child.parentNode = parent;
  const root = doc([parent]);
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '.va-parent', declarations: { 'vertical-align': 'middle' } },
    { selector: '.va-child', declarations: { 'vertical-align': 'inherit' } },
  ]);
  resolver.resolveTree(root, { viewport: VIEWPORT });
  assert.equal(resolver.getStyleRecordV2(parent)[STYLE_V2_WORD.VERTICAL_ALIGN], 2, 'parent middle');
  assert.equal(resolver.getStyleRecordV2(child)[STYLE_V2_WORD.VERTICAL_ALIGN], 2, 'child inherits middle');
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
