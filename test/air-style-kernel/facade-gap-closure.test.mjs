/**
 * M272 kernel-side gap closure (existing StyleRecord v2 words + existing UST1
 * side tables, frozen export surface):
 *   - order words 65/66, align-content word 70, aspect-ratio words 73/74 and
 *     vertical-align keyword word 85 follow CSS literal semantics;
 *   - auto-margin markers stay in the margin unit words (U2_AUTO);
 *   - structured getter data is reconstructable from existing outputs:
 *     getGridStyle, getBackgroundLayers, getStyleShadows, getAnimationStyle,
 *     getTextStyle and the representable computedBox subset.
 */

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { createResolverLayoutHooks } from '../../src/air-assembly/layout-options.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  STYLE_V2_ENUM,
  STYLE_V2_KIND,
  STYLE_V2_REV1_WORD,
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  SIDE_V2_GRID_AXIS,
  SIDE_V2_GRID_AUTO_FLOW,
  SIDE_TABLE_REF_WORD,
  STYLE_V2_PAINT_WORD,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import { normalizePseudoElement } from '../../src/air-style/selector.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { doc, el } from '../air-style/helpers.mjs';
import { encodeTree, elementNodeIndices, pseudoNodeIndices } from './tree-encode.mjs';
import { runKernel } from './wasm.mjs';

const VIEWPORT = Object.freeze({ width: 1000, height: 800 });

function reverseKeywordTable(table) {
  const out = {};
  for (const [keyword, code] of Object.entries(table)) out[code] = keyword;
  return Object.freeze(out);
}

const ALIGNMENT_KEYWORD_BY_CODE = reverseKeywordTable(STYLE_V2_ENUM.alignment);
const TEXT_ALIGN_KEYWORD_BY_CODE = reverseKeywordTable(STYLE_V2_ENUM.textAlign);
const WHITE_SPACE_KEYWORD_BY_CODE = reverseKeywordTable(STYLE_V2_ENUM.whiteSpace);
const VERTICAL_ALIGN_KEYWORD_BY_CODE = reverseKeywordTable(STYLE_V2_ENUM.verticalAlign);

const F32_SCRATCH = new Float32Array(1);
const U32_SCRATCH = new Uint32Array(F32_SCRATCH.buffer);

function f32Bits(value) {
  F32_SCRATCH[0] = Math.fround(value);
  return U32_SCRATCH[0] >>> 0;
}

function f32FromBits(bits) {
  F32_SCRATCH[0] = 0;
  U32_SCRATCH[0] = bits >>> 0;
  return F32_SCRATCH[0];
}

// The layout-options text getters parse font-style through the value kernel
// only, so bind a value core adapter from the dist unified core for this
// suite (restoring any prior provider afterwards).
const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const valueCoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_URL))),
  {},
);
const initialValueProvider = getValueCoreAdapterProvider();
before(() => {
  setValueCoreAdapterProvider(createValueCoreAdapter({
    exports: valueCoreInstance.exports,
    memory: valueCoreInstance.exports.memory,
  }));
});
after(() => {
  setValueCoreAdapterProvider(initialValueProvider);
});

function rulesToApr1(rules) {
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
        media: rule.media === undefined ? null : rule.media,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
}

function f32RoundDeep(value) {
  if (typeof value === 'number') {
    const rounded = Math.fround(value);
    return rounded === 0 ? 0 : rounded;
  }
  if (Array.isArray(value)) return value.map(f32RoundDeep);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = f32RoundDeep(value[key]);
    return out;
  }
  return value;
}

function indexByClass(root) {
  const map = new Map();
  for (const { node, index } of elementNodeIndices(root)) {
    map.set(String(node.className || ''), index);
  }
  return map;
}

const GAP_RULES = [
  { selector: '.order-pos', declarations: { order: '3' } },
  { selector: '.order-neg', declarations: { order: '-2' } },
  { selector: '.order-float', declarations: { order: '2.9' } },
  { selector: '.order-imp', declarations: { order: '1 !important', 'order-x': 'ignored' } },
  { selector: '.align-center', declarations: { 'align-content': 'center' } },
  { selector: '.align-space', declarations: { 'align-content': 'space-between' } },
  { selector: '.align-flex-end', declarations: { 'align-content': 'flex-end' } },
  { selector: '.align-self-center', declarations: { 'align-self': 'center' } },
  { selector: '.align-self-auto', declarations: { 'align-self': 'auto' } },
  { selector: '.ar-slash', declarations: { 'aspect-ratio': '16 / 9' } },
  { selector: '.ar-number', declarations: { 'aspect-ratio': '2' } },
  { selector: '.ar-and', declarations: { 'aspect-ratio': 'auto && 3 / 4' } },
  { selector: '.ar-auto', declarations: { 'aspect-ratio': 'auto' } },
  { selector: '.ar-zero', declarations: { 'aspect-ratio': '16 / 0' } },
  { selector: '.ar-neg', declarations: { 'aspect-ratio': '-1' } },
  { selector: '.ar-bad', declarations: { 'aspect-ratio': 'bogus' } },
  { selector: '.va-baseline', declarations: { 'vertical-align': 'baseline' } },
  { selector: '.va-middle', declarations: { 'vertical-align': 'middle' } },
  { selector: '.va-top', declarations: { 'vertical-align': 'top' } },
  { selector: '.va-bottom', declarations: { 'vertical-align': 'bottom' } },
  { selector: '.va-text-top', declarations: { 'vertical-align': 'text-top' } },
  { selector: '.va-text-bottom', declarations: { 'vertical-align': 'text-bottom' } },
  { selector: '.va-sub', declarations: { 'vertical-align': 'sub' } },
  { selector: '.va-super', declarations: { 'vertical-align': 'super' } },
  { selector: '.va-px', declarations: { 'vertical-align': '2px' } },
  { selector: '.va-pct', declarations: { 'vertical-align': '-10%' } },
  { selector: '.va-em', declarations: { 'vertical-align': '0.5em' } },
  { selector: '.va-vw', declarations: { 'vertical-align': '2vw' } },
  { selector: '.va-zero', declarations: { 'vertical-align': '0' } },
  { selector: '.va-bad', declarations: { 'vertical-align': 'bogus' } },
  { selector: '.va-ch', declarations: { 'vertical-align': '2ch' } },
  { selector: '.va-calc', declarations: { 'vertical-align': 'calc(1px + 1px)' } },
  { selector: '.va-parent', declarations: { 'vertical-align': 'middle' } },
  { selector: '.va-inherit', declarations: { 'vertical-align': 'inherit' } },
  { selector: '.flex-all', declarations: { 'align-self': 'end', 'align-content': 'space-around', order: '5' } },
];

function gapTree() {
  const parent = el('div', { className: 'va-parent' });
  const child = el('div', { className: 'va-inherit' });
  parent.childNodes.push(child);
  child.parentNode = parent;
  const topLevel = GAP_RULES.map((rule) => el('div', { className: rule.selector.slice(1) }));
  return doc([...topLevel, parent]);
}

function reconstructFlex(row) {
  const out = {};
  const alignSelfCode = row[STYLE_V2_WORD.ALIGN_SELF] >>> 0;
  if (alignSelfCode !== 0 && alignSelfCode !== STYLE_V2_ENUM.alignment.auto) {
    out.alignSelf = ALIGNMENT_KEYWORD_BY_CODE[alignSelfCode];
  }
  const alignContentCode = row[STYLE_V2_WORD.ALIGN_CONTENT] >>> 0;
  if (alignContentCode !== 0) out.alignContent = ALIGNMENT_KEYWORD_BY_CODE[alignContentCode];
  if ((row[STYLE_V2_WORD.ORDER_KIND] >>> 0) === STYLE_V2_KIND.order.integer) {
    out.order = row[STYLE_V2_WORD.ORDER_VALUE] | 0;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

// Explicit CSS spec expectations per fixture class. Each field maps a CSS
// declaration in GAP_RULES to the StyleRecord v2 contract word values the Rust
// style kernel must emit: order kind/value (65/66), align-self (69),
// align-content (70), aspect-ratio kind/value (73/74), vertical-align keyword
// (85) and the rev1 numeric vertical-align unit/value pair (122/123).
const GAP_EXPECTATIONS = Object.freeze({
  'order-pos': { order: 3 },
  'order-neg': { order: -2 },
  'order-float': { order: 2 },
  'order-imp': { order: 1 },
  'align-center': { alignContent: 'center' },
  'align-space': { alignContent: 'space-between' },
  'align-flex-end': { alignContent: 'flex-end' },
  'align-self-center': { alignSelfWord: 'center' },
  'align-self-auto': { alignSelfWord: 'auto' },
  'ar-slash': { aspectRatio: 16 / 9 },
  'ar-number': { aspectRatio: 2 },
  'ar-and': { aspectRatio: 3 / 4 },
  'ar-auto': {},
  'ar-zero': {},
  'ar-neg': {},
  'ar-bad': {},
  'va-baseline': { verticalAlign: 'baseline' },
  'va-middle': { verticalAlign: 'middle' },
  'va-top': { verticalAlign: 'top' },
  'va-bottom': { verticalAlign: 'bottom' },
  'va-text-top': { verticalAlign: 'text-top' },
  'va-text-bottom': { verticalAlign: 'text-bottom' },
  'va-sub': { verticalAlign: 'sub' },
  'va-super': { verticalAlign: 'super' },
  'va-px': { verticalAlignNumeric: { unit: 1, value: 2 } },
  'va-pct': { verticalAlignNumeric: { unit: 2, value: -10 } },
  'va-em': { verticalAlignNumeric: { unit: 3, value: 0.5 } },
  'va-vw': { verticalAlignNumeric: { unit: 5, value: 2 } },
  'va-zero': { verticalAlignNumeric: { unit: 1, value: 0 } },
  'va-bad': {},
  'va-ch': {},
  'va-calc': {},
  'va-parent': { verticalAlign: 'middle' },
  'flex-all': { alignSelfWord: 'end', alignContent: 'space-around', order: 5 },
});

// `.va-inherit` appears twice in the fixture: a top-level node (no parent, so
// `inherit` yields no value) and the child of `.va-parent` (inherits `middle`).
function gapExpectationFor(node, className) {
  if (className === 'va-inherit') {
    return node.parentNode && String(node.parentNode.className) === 'va-parent'
      ? { verticalAlign: 'middle' }
      : {};
  }
  return GAP_EXPECTATIONS[className];
}

const VERTICAL_ALIGN_UNIT_SUFFIX = Object.freeze({
  1: 'px', 2: '%', 3: 'em', 4: 'rem', 5: 'vw', 6: 'vh',
});

function expectedVerticalAlignAnswer(expectation) {
  if (expectation.verticalAlign !== undefined) {
    return { kind: 'keyword', keyword: expectation.verticalAlign };
  }
  if (expectation.verticalAlignNumeric !== undefined) {
    const { unit, value } = expectation.verticalAlignNumeric;
    const rounded = Math.fround(value);
    return { kind: 'numeric', unit, value: rounded === 0 ? 0 : rounded };
  }
  return null;
}

function reconstructVerticalAlign(row) {
  const keywordCode = row[STYLE_V2_WORD.VERTICAL_ALIGN] >>> 0;
  if (keywordCode !== 0) {
    const keyword = VERTICAL_ALIGN_KEYWORD_BY_CODE[keywordCode];
    return keyword === undefined ? null : { kind: 'keyword', keyword };
  }
  const unit = row[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT] >>> 0;
  if (unit === 0) return null;
  const value = f32FromBits(row[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE]);
  return { kind: 'numeric', unit, value: value === 0 ? 0 : value };
}

test('M272 gap words follow CSS literal semantics and match the kernel layout hooks', async () => {
  const rulesBytes = rulesToApr1(GAP_RULES);
  const root = gapTree();
  const treeBytes = encodeTree(root, { viewport: VIEWPORT, schemaRev: 1 });
  const run = await runKernel(rulesBytes, treeBytes);
  assert.equal(run.status, 0);
  assert.equal(run.treeStatus, 0);

  const byClass = indexByClass(root);
  const harness = createKernelTestHarness({ rules: GAP_RULES });
  try {
    harness.resolveTree(root, { viewport: VIEWPORT });
    const hooks = createResolverLayoutHooks(harness.kernel, { viewport: VIEWPORT });
    for (const { node, index } of elementNodeIndices(root)) {
      const className = String(node.className || '');
      assert.equal(run.errors[index], 0, `${className} row error`);
      const row = run.records[index];
      const expected = gapExpectationFor(node, className);
      assert.ok(expected !== undefined, `${className} has an explicit CSS expectation`);

      // Order words 65/66: CSS `order` integer truncated toward zero.
      if (expected.order === undefined) {
        assert.equal(row[STYLE_V2_WORD.ORDER_KIND] >>> 0, STYLE_V2_KIND.order.unset, `${className} order kind unset`);
        assert.equal(row[STYLE_V2_WORD.ORDER_VALUE] >>> 0, 0, `${className} order value unset`);
      } else {
        assert.equal(row[STYLE_V2_WORD.ORDER_KIND] >>> 0, STYLE_V2_KIND.order.integer, `${className} order kind integer`);
        assert.equal(row[STYLE_V2_WORD.ORDER_VALUE] | 0, expected.order, `${className} order value`);
      }

      // Align-content word 70: CSS keyword -> canonical alignment enum code.
      if (expected.alignContent === undefined) {
        assert.equal(row[STYLE_V2_WORD.ALIGN_CONTENT] >>> 0, 0, `${className} align-content unset`);
      } else {
        assert.equal(
          row[STYLE_V2_WORD.ALIGN_CONTENT] >>> 0,
          STYLE_V2_ENUM.alignment[expected.alignContent],
          `${className} align-content ${expected.alignContent}`,
        );
      }

      // Align-self word 69: CSS keyword -> canonical alignment enum code.
      if (expected.alignSelfWord === undefined) {
        assert.equal(row[STYLE_V2_WORD.ALIGN_SELF] >>> 0, 0, `${className} align-self unset`);
      } else {
        assert.equal(
          row[STYLE_V2_WORD.ALIGN_SELF] >>> 0,
          STYLE_V2_ENUM.alignment[expected.alignSelfWord],
          `${className} align-self ${expected.alignSelfWord}`,
        );
      }

      // Aspect-ratio words 73/74: CSS <ratio> -> kind 1 + f32 width/height.
      if (expected.aspectRatio === undefined) {
        assert.equal(row[STYLE_V2_WORD.ASPECT_RATIO_KIND] >>> 0, STYLE_V2_KIND.aspectRatio.unset, `${className} aspect-ratio kind unset`);
        assert.equal(row[STYLE_V2_WORD.ASPECT_RATIO_VALUE] >>> 0, 0, `${className} aspect-ratio value unset`);
      } else {
        assert.equal(row[STYLE_V2_WORD.ASPECT_RATIO_KIND] >>> 0, STYLE_V2_KIND.aspectRatio.ratio, `${className} aspect-ratio kind ratio`);
        assert.equal(
          row[STYLE_V2_WORD.ASPECT_RATIO_VALUE] >>> 0,
          f32Bits(expected.aspectRatio),
          `${className} aspect-ratio value bits`,
        );
      }

      // Vertical-align: keywords stay on word 85, numeric lengths/percentages
      // on rev1 words 122/123, invalid / non-representable inputs stay unset.
      if (expected.verticalAlign !== undefined) {
        assert.equal(
          row[STYLE_V2_WORD.VERTICAL_ALIGN] >>> 0,
          STYLE_V2_ENUM.verticalAlign[expected.verticalAlign],
          `${className} vertical-align keyword ${expected.verticalAlign}`,
        );
        assert.equal(row[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT] >>> 0, 0, `${className} keyword leaves rev1 unit unset`);
        assert.equal(row[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE] >>> 0, 0, `${className} keyword leaves rev1 value unset`);
      } else if (expected.verticalAlignNumeric !== undefined) {
        const { unit, value } = expected.verticalAlignNumeric;
        assert.equal(row[STYLE_V2_WORD.VERTICAL_ALIGN] >>> 0, 0, `${className} numeric vertical-align stays off word 85`);
        assert.equal(row[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT] >>> 0, unit, `${className} vertical-align unit`);
        assert.equal(
          row[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE] >>> 0,
          value === 0 ? 0 : f32Bits(value),
          `${className} vertical-align value bits`,
        );
      } else {
        assert.equal(row[STYLE_V2_WORD.VERTICAL_ALIGN] >>> 0, 0, `${className} vertical-align keyword unset`);
        assert.equal(row[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT] >>> 0, 0, `${className} vertical-align unit unset`);
        assert.equal(row[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE] >>> 0, 0, `${className} vertical-align value unset`);
      }

      // Kernel facade getters reconstruct exactly from the same row words.
      const flex = reconstructFlex(row);
      assert.deepEqual(flex, harness.getFlexStyle(node), `${className} getFlexStyle reconstruction`);
      const flexOrEmpty = flex || {};
      assert.equal(flexOrEmpty.alignSelf, harness.getAlignSelf(node), `${className} getAlignSelf reconstruction`);
      assert.equal(flexOrEmpty.alignContent, harness.getAlignContent(node), `${className} getAlignContent reconstruction`);
      assert.equal(flexOrEmpty.order, harness.getFlexOrder(node), `${className} getFlexOrder reconstruction`);

      const ratioRaw = harness.getAspectRatio(node);
      if (expected.aspectRatio === undefined) {
        assert.equal(ratioRaw, undefined, `${className} getAspectRatio unset`);
      } else {
        assert.equal(
          Math.fround(Number(ratioRaw)),
          f32FromBits(f32Bits(expected.aspectRatio)),
          `${className} getAspectRatio value`,
        );
      }

      assert.deepEqual(
        reconstructVerticalAlign(row),
        expectedVerticalAlignAnswer(expected),
        `${className} getVerticalAlign reconstruction`,
      );
      if (expected.verticalAlign !== undefined) {
        assert.equal(harness.getVerticalAlign(node), expected.verticalAlign, `${className} getVerticalAlign keyword`);
      } else if (expected.verticalAlignNumeric !== undefined) {
        const { unit, value } = expected.verticalAlignNumeric;
        assert.equal(
          harness.getVerticalAlign(node),
          `${value}${VERTICAL_ALIGN_UNIT_SUFFIX[unit]}`,
          `${className} getVerticalAlign numeric`,
        );
      } else {
        assert.equal(harness.getVerticalAlign(node), undefined, `${className} getVerticalAlign unset`);
      }

      // Kernel word 85 carries all 8 layout keywords: the kernel facade
      // returns them verbatim, while the layout-options normalizer only lists
      // 6 and drops sub/super.
      if (expected.verticalAlign === 'sub' || expected.verticalAlign === 'super') {
        assert.equal(hooks.getVerticalAlign(node), undefined, `${className} JS wide keyword drop`);
      } else if (expected.verticalAlign !== undefined) {
        assert.equal(hooks.getVerticalAlign(node), expected.verticalAlign, `${className} hooks.getVerticalAlign keyword`);
      }
    }
  } finally {
    harness.dispose();
  }

  // Spot checks independent from any oracle: explicit inherit keyword and
  // numeric vertical-align remain on rev1 words while keyword stays on word 85.
  const vaMiddle = run.records[byClass.get('va-middle')];
  assert.equal(vaMiddle[STYLE_V2_WORD.VERTICAL_ALIGN], 2, 'middle keyword code');
  assert.equal(vaMiddle[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT], 0, 'keyword leaves rev1 unit unset');
  assert.equal(vaMiddle[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE], 0, 'keyword leaves rev1 value unset');
  const vaSub = run.records[byClass.get('va-sub')];
  assert.equal(vaSub[STYLE_V2_WORD.VERTICAL_ALIGN], 7, 'sub keyword code');
  const vaPx = run.records[byClass.get('va-px')];
  assert.equal(vaPx[STYLE_V2_WORD.VERTICAL_ALIGN], 0, 'numeric vertical-align stays off word 85');
  assert.equal(vaPx[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT], 1, 'numeric unit px');
  assert.equal(vaPx[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE], 0x40000000, '2px bits');
  assert.equal(run.records[byClass.get('va-inherit')][STYLE_V2_WORD.VERTICAL_ALIGN], 2, 'vertical-align inherit copies parent middle keyword');
  const orderPos = run.records[byClass.get('order-pos')];
  assert.equal(orderPos[STYLE_V2_WORD.ORDER_KIND] >>> 0, 1, 'positive order kind integer');
  assert.equal(orderPos[STYLE_V2_WORD.ORDER_VALUE] | 0, 3, 'positive order value');
  const orderFloat = run.records[byClass.get('order-float')];
  assert.equal(orderFloat[STYLE_V2_WORD.ORDER_VALUE] | 0, 2, 'float order truncated to 2');
  const orderImp = run.records[byClass.get('order-imp')];
  assert.equal(orderImp[STYLE_V2_WORD.ORDER_VALUE] | 0, 1, '!important order 1');
  const orderNeg = run.records[byClass.get('order-neg')];
  assert.equal(orderNeg[STYLE_V2_WORD.ORDER_KIND] >>> 0, 1, 'negative order kind integer');
  assert.equal(orderNeg[STYLE_V2_WORD.ORDER_VALUE] | 0, -2, 'negative order value');
  const arAnd = run.records[byClass.get('ar-and')];
  assert.equal(arAnd[STYLE_V2_WORD.ASPECT_RATIO_KIND] >>> 0, 1);
  assert.equal(f32FromBits(arAnd[STYLE_V2_WORD.ASPECT_RATIO_VALUE]), 0.75, 'auto && 3 / 4 ratio');
  assert.equal(run.records[byClass.get('ar-slash')][STYLE_V2_WORD.ASPECT_RATIO_KIND] >>> 0, 1);
  assert.equal(f32FromBits(run.records[byClass.get('ar-slash')][STYLE_V2_WORD.ASPECT_RATIO_VALUE]), Math.fround(16 / 9));
  assert.equal(run.records[byClass.get('align-center')][STYLE_V2_WORD.ALIGN_CONTENT], STYLE_V2_ENUM.alignment.center);
  assert.equal(run.records[byClass.get('align-space')][STYLE_V2_WORD.ALIGN_CONTENT], STYLE_V2_ENUM.alignment['space-between']);
  assert.equal(run.records[byClass.get('align-flex-end')][STYLE_V2_WORD.ALIGN_CONTENT], STYLE_V2_ENUM.alignment['flex-end']);
  assert.equal(run.records[byClass.get('align-self-center')][STYLE_V2_WORD.ALIGN_SELF], STYLE_V2_ENUM.alignment.center);
  assert.equal(run.records[byClass.get('flex-all')][STYLE_V2_WORD.ALIGN_CONTENT], STYLE_V2_ENUM.alignment['space-around']);
  assert.equal(run.records[byClass.get('flex-all')][STYLE_V2_WORD.ALIGN_SELF], STYLE_V2_ENUM.alignment.end);
  assert.equal(run.records[byClass.get('flex-all')][STYLE_V2_WORD.ORDER_VALUE] | 0, 5);
});

test('M272 gap words are identical in rev0/rev1 trees; invalid/non-representable inputs stay fail-closed', async () => {
  const rulesBytes = rulesToApr1(GAP_RULES);
  const root = gapTree();
  const rev0 = await runKernel(rulesBytes, encodeTree(root, { viewport: VIEWPORT }));
  const rev1 = await runKernel(rulesBytes, encodeTree(root, { viewport: VIEWPORT, schemaRev: 1 }));
  assert.equal(rev0.status, 0);
  assert.equal(rev1.status, 0);
  assert.deepEqual(rev0.errors, rev1.errors);
  assert.deepEqual(Array.from(rev0.sideBytes), Array.from(rev1.sideBytes), 'gap words do not change side tables');
  for (let i = 0; i < rev0.records.length; i += 1) {
    for (let word = 1; word < 120; word += 1) {
      assert.equal(rev1.records[i][word], rev0.records[i][word], `word ${word} identical across revs on row ${i}`);
    }
  }

  const byClass = indexByClass(root);
  const expectZero = (className, words) => {
    const row = rev1.records[byClass.get(className)];
    for (const word of words) {
      assert.equal(row[word] >>> 0, 0, `${className} word ${word} must stay unset`);
    }
  };
  expectZero('align-self-auto', [STYLE_V2_WORD.ALIGN_CONTENT]);
  expectZero('ar-auto', [STYLE_V2_WORD.ASPECT_RATIO_KIND, STYLE_V2_WORD.ASPECT_RATIO_VALUE]);
  expectZero('ar-zero', [STYLE_V2_WORD.ASPECT_RATIO_KIND, STYLE_V2_WORD.ASPECT_RATIO_VALUE]);
  expectZero('ar-neg', [STYLE_V2_WORD.ASPECT_RATIO_KIND, STYLE_V2_WORD.ASPECT_RATIO_VALUE]);
  expectZero('ar-bad', [STYLE_V2_WORD.ASPECT_RATIO_KIND, STYLE_V2_WORD.ASPECT_RATIO_VALUE]);
  expectZero('va-bad', [STYLE_V2_WORD.VERTICAL_ALIGN, STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT, STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE]);
  expectZero('va-ch', [STYLE_V2_WORD.VERTICAL_ALIGN, STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT, STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE]);
  expectZero('va-calc', [STYLE_V2_WORD.VERTICAL_ALIGN, STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT, STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE]);

  // Baseline grid alignment keywords map to the append-only V2 alignment
  // codes 23/24, while a representable grid alignment still maps its words.
  const gridRules = rulesToApr1([
    { selector: '.grid-baseline', declarations: { display: 'grid', 'justify-items': 'first baseline', 'align-self': 'last baseline', 'align-content': 'flex-end' } },
    { selector: '.grid-valid', declarations: { display: 'grid', 'justify-items': 'center', 'align-self': 'end', 'justify-self': 'start', 'align-content': 'flex-end' } },
    { selector: '.block-baseline', declarations: { 'align-self': 'last baseline' } },
    { selector: '.over-ratio', declarations: { 'aspect-ratio': '1e39' } },
    { selector: '.over-order', declarations: { order: '99999999999999999999' } },
    { selector: '.exp-order', declarations: { order: '1e2' } },
  ]);
  const gridRoot = doc([
    el('div', { className: 'grid-baseline' }),
    el('div', { className: 'grid-valid' }),
    el('div', { className: 'block-baseline' }),
    el('div', { className: 'over-ratio' }),
    el('div', { className: 'over-order' }),
    el('div', { className: 'exp-order' }),
  ]);
  const gridRun = await runKernel(gridRules, encodeTree(gridRoot, { viewport: VIEWPORT, schemaRev: 1 }));
  assert.equal(gridRun.status, 0);
  const gridIdx = indexByClass(gridRoot);
  assert.equal(gridRun.errors[gridIdx.get('grid-baseline')], 0, 'first/last baseline grid alignment resolves');
  const baselineGridRow = gridRun.records[gridIdx.get('grid-baseline')];
  assert.equal(baselineGridRow[STYLE_V2_WORD.JUSTIFY_ITEMS] >>> 0, 23, 'justify-items first baseline -> V2 code 23');
  assert.equal(baselineGridRow[STYLE_V2_WORD.ALIGN_SELF] >>> 0, 24, 'align-self last baseline -> V2 code 24');
  assert.equal(baselineGridRow[STYLE_V2_WORD.ALIGN_CONTENT] >>> 0, STYLE_V2_ENUM.alignment['flex-end'], 'align-content flex-end');
  assert.equal(gridRun.errors[gridIdx.get('block-baseline')], 0, 'block align-self: last baseline resolves');
  assert.equal(gridRun.records[gridIdx.get('block-baseline')][STYLE_V2_WORD.ALIGN_SELF] >>> 0, 24, 'block align-self last baseline -> V2 code 24');
  const validGridRow = gridRun.records[gridIdx.get('grid-valid')];
  assert.equal(gridRun.errors[gridIdx.get('grid-valid')], 0, 'representable grid alignment resolves');
  assert.equal(validGridRow[STYLE_V2_WORD.JUSTIFY_ITEMS] >>> 0, STYLE_V2_ENUM.alignment.center, 'justify-items center');
  assert.equal(validGridRow[STYLE_V2_WORD.ALIGN_SELF] >>> 0, STYLE_V2_ENUM.alignment.end, 'align-self end');
  assert.equal(validGridRow[STYLE_V2_WORD.JUSTIFY_SELF] >>> 0, STYLE_V2_ENUM.alignment.start, 'justify-self start');
  assert.equal(validGridRow[STYLE_V2_WORD.ALIGN_CONTENT] >>> 0, STYLE_V2_ENUM.alignment['flex-end'], 'align-content flex-end');
  // A ratio that overflows f32 is non-representable in the existing record.
  assert.equal(gridRun.errors[gridIdx.get('over-ratio')], 1, 'f32-overflowing aspect ratio fails closed');
  assert.ok(gridRun.records[gridIdx.get('over-ratio')].every((w) => w === 0), 'errored row stays zeroed');
  // Out-of-i32 order and exponent syntax are not representable / not accepted.
  assert.equal(gridRun.errors[gridIdx.get('over-order')], 0);
  assert.equal(gridRun.records[gridIdx.get('over-order')][STYLE_V2_WORD.ORDER_KIND] >>> 0, 0);
  assert.equal(gridRun.errors[gridIdx.get('exp-order')], 0);
  assert.equal(gridRun.records[gridIdx.get('exp-order')][STYLE_V2_WORD.ORDER_KIND] >>> 0, 0);
});

test('M272 auto-margin markers stay in the margin unit words (elements + pseudo)', async () => {
  const rules = [
    { selector: '.ma-all', declarations: { margin: 'auto' } },
    { selector: '.ma-shorthand', declarations: { margin: '0 auto 1px auto' } },
    { selector: '.ma-parent', declarations: { 'margin-left': 'auto', 'margin-top': 'auto' } },
    { selector: '.ma-child', declarations: { margin: 'inherit' } },
    { selector: '.ma-initial', declarations: { margin: 'initial' } },
    { selector: '.ma-var', declarations: { '--m': 'auto', 'margin-top': 'var(--m)' } },
    { selector: '.ma-override', declarations: { 'margin-right': 'auto', 'margin-right': '4px' } },
    { selector: '.ma-invalid', declarations: { 'margin-top': '5px', 'margin-top': 'bogus' } },
    { selector: '.p', declarations: { margin: 'auto', display: 'block' } },
    { selector: '.p::before', declarations: { content: '"x"', margin: 'inherit' } },
    { selector: '.q::before', declarations: { content: '"y"', 'margin-left': 'auto' } },
  ];
  const rulesBytes = rulesToApr1(rules);
  const maParent = el('div', { className: 'ma-parent', children: [el('div', { className: 'ma-child' })] });
  const p = el('div', { className: 'p' });
  p.__pseudoElements = ['::before'];
  const q = el('div', { className: 'q' });
  q.__pseudoElements = ['::before'];
  const root = doc([
    el('div', { className: 'ma-all' }),
    el('div', { className: 'ma-shorthand' }),
    maParent,
    el('div', { className: 'ma-initial' }),
    el('div', { className: 'ma-var' }),
    el('div', { className: 'ma-override' }),
    el('div', { className: 'ma-invalid' }),
    p,
    q,
  ]);
  const run = await runKernel(rulesBytes, encodeTree(root, { viewport: VIEWPORT, schemaRev: 1 }));
  assert.equal(run.status, 0);

  const marginWords = [
    STYLE_V2_WORD.MARGIN_TOP_UNIT,
    STYLE_V2_WORD.MARGIN_RIGHT_UNIT,
    STYLE_V2_WORD.MARGIN_BOTTOM_UNIT,
    STYLE_V2_WORD.MARGIN_LEFT_UNIT,
  ];
  const marginAutoFromRow = (row) => {
    const units = marginWords.map((word) => (row[word] >>> 0) === STYLE_V2_UNIT.autoKeyword);
    return { top: units[0], right: units[1], bottom: units[2], left: units[3] };
  };
  for (const { node, index } of elementNodeIndices(root)) {
    assert.equal(run.errors[index], 0, `${node.className} row error`);
  }
  const pseudoEntries = pseudoNodeIndices(root);
  assert.equal(pseudoEntries.length, 2, 'both pseudo nodes encoded');
  for (const entry of pseudoEntries) {
    const className = String(entry.node.className);
    const normalized = normalizePseudoElement(entry.pseudo);
    assert.equal(run.errors[entry.index], 0, `${className}::before row error`);
  }
  // Independent expectations: inherit copies parent auto flags; initial and
  // invalid declarations clear them; !important override clears right.
  const byClass = indexByClass(root);
  assert.deepEqual(marginAutoFromRow(run.records[byClass.get('ma-all')]), { top: true, right: true, bottom: true, left: true });
  assert.deepEqual(marginAutoFromRow(run.records[byClass.get('ma-shorthand')]), { top: false, right: true, bottom: false, left: true });
  assert.deepEqual(marginAutoFromRow(run.records[byClass.get('ma-parent')]), { top: true, right: false, bottom: false, left: true });
  assert.deepEqual(marginAutoFromRow(run.records[byClass.get('ma-child')]), { top: true, right: false, bottom: false, left: true });
  assert.deepEqual(marginAutoFromRow(run.records[byClass.get('ma-initial')]), { top: false, right: false, bottom: false, left: false });
  assert.deepEqual(marginAutoFromRow(run.records[byClass.get('ma-var')]), { top: true, right: false, bottom: false, left: false });
  assert.deepEqual(marginAutoFromRow(run.records[byClass.get('ma-override')]), { top: false, right: false, bottom: false, left: false });
  assert.deepEqual(marginAutoFromRow(run.records[byClass.get('ma-invalid')]), { top: false, right: false, bottom: false, left: false });
  assert.deepEqual(marginAutoFromRow(run.records[pseudoEntries[0].index]), { top: true, right: true, bottom: true, left: true });
  assert.deepEqual(marginAutoFromRow(run.records[pseudoEntries[1].index]), { top: false, right: false, bottom: false, left: true });
});

const SHADOW_RULES = [
  {
    selector: '.shadow',
    declarations: {
      'box-shadow': '2px 3px 4px rgba(0, 0, 0, 0.5), inset -1px -2px 0 5px red',
      'text-shadow': '0 1px 2px #00ff00',
    },
  },
  { selector: '.plain', declarations: { color: '#112233' } },
];

function reconstructShadowLayers(row) {
  return row.layers.map((layer) => ({
    offsetX: layer.offsetX,
    offsetY: layer.offsetY,
    blur: layer.blur,
    spread: layer.spread,
    color: { r: layer.color[0], g: layer.color[1], b: layer.color[2], a: layer.color[3] },
    inset: layer.inset,
  }));
}

function reconstructShadows(run, row) {
  const ref = row[SIDE_TABLE_REF_WORD.shadows] >>> 0;
  if (ref === 0) return { boxShadow: [], textShadow: [] };
  const shadowRow = run.sideTables.shadows[ref - 1];
  const all = reconstructShadowLayers(shadowRow);
  if ((shadowRow.target >>> 0) === 1) return { boxShadow: all, textShadow: [] };
  if ((shadowRow.target >>> 0) === 2) return { boxShadow: [], textShadow: all };
  const boxCount = shadowRow.boxLayers >>> 0;
  return { boxShadow: all.slice(0, boxCount), textShadow: all.slice(boxCount) };
}

const ANIMATION_RULES = [
  {
    selector: '.anim',
    declarations: {
      animation: 'fade 200ms ease-in 100ms 2 alternate both paused',
      transition: 'opacity 0.3s ease, transform 200ms linear 50ms',
    },
  },
  { selector: '.anim-none', declarations: { animation: 'none' } },
  { selector: '.anim-bezier', declarations: { animation: 'z 1s cubic-bezier(0.1, 0.7, 1, 0.1) 2s 3 reverse forwards running' } },
  { selector: '.anim-steps', declarations: { animation: 'blink 1s steps(4, jump-end) infinite' } },
  { selector: '.anim-dur-only', declarations: { 'animation-duration': '2s' } },
];

const EASING_KEYWORD_BY_CODE = Object.freeze({
  1: 'linear',
  2: 'ease',
  3: 'ease-in',
  4: 'ease-out',
  5: 'ease-in-out',
  6: 'step-start',
  7: 'step-end',
});
const STEPS_POSITION_BY_CODE = Object.freeze({
  1: 'jump-start',
  2: 'jump-end',
  3: 'jump-none',
  4: 'jump-both',
  5: 'start',
  6: 'end',
});
const ANIMATION_DIRECTION_BY_CODE = Object.freeze({
  1: 'normal',
  2: 'reverse',
  3: 'alternate',
  4: 'alternate-reverse',
});
const FILL_MODE_BY_CODE = Object.freeze({ 1: 'none', 2: 'forwards', 3: 'backwards', 4: 'both' });
const PLAY_STATE_BY_CODE = Object.freeze({ 1: 'running', 2: 'paused' });

function timingFromEntryRow(entry) {
  const kind = entry.easingKind >>> 0;
  if (kind === 1) return { kind: 'keyword', keyword: EASING_KEYWORD_BY_CODE[entry.easingKeyword] };
  if (kind === 2) return { kind: 'bezier', values: [entry.bezierX1, entry.bezierY1, entry.bezierX2, entry.bezierY2] };
  if (kind === 3) return { kind: 'steps', count: entry.stepsCount, position: STEPS_POSITION_BY_CODE[entry.stepsPosition] };
  if (kind === 4) return { kind: 'linearStops', values: entry.easingStops.slice() };
  return { kind: 'unset' };
}

function reconstructAnimationStyle(run, row) {
  const ref = row[SIDE_TABLE_REF_WORD.animations] >>> 0;
  if (ref === 0) return { animations: null, transitions: null };
  const entries = run.sideTables.animations[ref - 1].entries;
  const tables = run.sideTables;
  const animations = [];
  const transitions = [];
  for (const entry of entries) {
    const kind = entry.entryKind >>> 0;
    const timingFunction = timingFromEntryRow(entry);
    if (kind === 1) {
      animations.push({
        name: entry.keyframesRef === 0 ? null : tables.keyframes[entry.keyframesRef - 1],
        duration: entry.duration,
        delay: entry.delay,
        timingFunction,
        iterationCount: (entry.iterationKind >>> 0) === 2 ? 'infinite' : entry.iterationCount,
        direction: ANIMATION_DIRECTION_BY_CODE[entry.direction],
        fillMode: FILL_MODE_BY_CODE[entry.fillMode],
        playState: PLAY_STATE_BY_CODE[entry.playState],
      });
    } else {
      transitions.push({
        property: entry.propertyId === 0 ? null : tables.properties[entry.propertyId - 1],
        duration: entry.duration,
        delay: entry.delay,
        timingFunction,
      });
    }
  }
  return {
    animations: animations.length > 0 ? animations : null,
    transitions: transitions.length > 0 ? transitions : null,
  };
}

const BG_RULES = [
  {
    selector: '.bg',
    declarations: {
      'background-image': 'linear-gradient(90deg, #ff0000 0%, #00ff00 100%), url("a.png")',
    },
  },
  { selector: '.bg-undeclared', declarations: { color: '#112233' } },
];

const GRADIENT_TYPE_BY_KIND = Object.freeze({ 1: 'linear', 2: 'radial', 3: 'conic', 4: 'linear', 5: 'radial', 6: 'conic' });
const LENGTH_UNIT_NAME = Object.freeze({ 1: 'px', 2: '%', 3: 'em', 4: 'rem', 5: 'vw', 6: 'vh', 9: 'ch' });

function reconstructGradient(gradientRow) {
  const kind = gradientRow.kind >>> 0;
  const type = GRADIENT_TYPE_BY_KIND[kind];
  const out = { type };
  if (kind > 3) out.repeating = true;
  if (type === 'linear') out.angle = (gradientRow.angle.unit >>> 0) === 1 ? gradientRow.angle.value : null;
  out.stops = gradientRow.stops.map((stop) => {
    const offset = stop.offset;
    const stopOut = {
      color: { r: stop.color[0], g: stop.color[1], b: stop.color[2], a: stop.color[3] },
    };
    if ((offset.unit >>> 0) === 2) stopOut.position = offset.value / 100;
    else if ((offset.unit >>> 0) === 1) stopOut.length = { value: offset.value, unit: 'px' };
    return stopOut;
  });
  return out;
}

function reconstructBackgroundLayers(run, row) {
  const ref = row[SIDE_TABLE_REF_WORD.backgroundLayers] >>> 0;
  if (ref === 0) return null;
  const layersRow = run.sideTables.backgroundLayers[ref - 1];
  return layersRow.layers.map((layer) => {
    const kind = layer.kind >>> 0;
    if (kind === 2) {
      return { type: 'gradient', gradient: reconstructGradient(run.sideTables.gradients[layer.gradientRef - 1]) };
    }
    if (kind === 3) {
      const imagesRow = run.sideTables.images[layer.imageRef - 1];
      const url = imagesRow.resourceId === 0 ? '' : run.sideTables.resources[imagesRow.resourceId - 1];
      return { type: 'url', url };
    }
    return { type: 'unknown', kind };
  });
}

const TEXT_RULES = [
  {
    selector: '.text',
    declarations: {
      'font-size': '18px',
      'line-height': '1.5',
      'letter-spacing': '2px',
      'font-weight': '600',
      'text-align': 'center',
      'white-space': 'nowrap',
      'word-break': 'break-all',
      'overflow-wrap': 'anywhere',
      'font-style': 'italic',
      'word-spacing': '3px',
    },
  },
];

const FONT_STYLE_BY_CODE = Object.freeze({ 1: 'normal', 2: 'italic', 3: 'oblique' });
const WORD_BREAK_BY_CODE = Object.freeze({ 1: 'normal', 2: 'break-all', 3: 'keep-all', 4: 'break-word' });
const OVERFLOW_WRAP_BY_CODE = Object.freeze({ 1: 'normal', 2: 'break-word', 3: 'anywhere' });

function reconstructTextStyle(run, row) {
  const out = {
    fontSize: f32FromBits(row[STYLE_V2_WORD.FONT_SIZE_VALUE]),
    lineHeight: f32FromBits(row[STYLE_V2_WORD.LINE_HEIGHT_VALUE]),
    lineHeightPx: f32FromBits(row[STYLE_V2_WORD.LINE_HEIGHT_VALUE]),
    letterSpacing: f32FromBits(row[STYLE_V2_PAINT_WORD.LETTER_SPACING]),
    fontWeight: f32FromBits(row[STYLE_V2_PAINT_WORD.FONT_WEIGHT]),
    textAlign: TEXT_ALIGN_KEYWORD_BY_CODE[row[STYLE_V2_WORD.TEXT_ALIGN] >>> 0],
    whiteSpace: WHITE_SPACE_KEYWORD_BY_CODE[row[STYLE_V2_WORD.WHITE_SPACE] >>> 0],
  };
  const ref = row[SIDE_TABLE_REF_WORD.textExtras] >>> 0;
  if (ref !== 0) {
    const extras = run.sideTables.textExtras[ref - 1];
    out.fontStyle = FONT_STYLE_BY_CODE[extras.fontStyle];
    out.whiteSpace = WHITE_SPACE_KEYWORD_BY_CODE[extras.whiteSpace] || out.whiteSpace;
    out.wordBreak = WORD_BREAK_BY_CODE[extras.wordBreak];
    out.overflowWrap = OVERFLOW_WRAP_BY_CODE[extras.overflowWrap];
  }
  return out;
}

const GRID_RULES = [
  {
    selector: '.g',
    declarations: {
      display: 'grid',
      'grid-template-columns': '1fr 2fr',
      'grid-template-rows': '10px',
      'grid-auto-flow': 'column dense',
      'grid-column-start': '2',
      'grid-auto-columns': '40px',
      'row-gap': '5px',
      'column-gap': '6px',
      'justify-items': 'center',
      'align-items': 'end',
      'align-self': 'stretch',
      'justify-self': 'start',
    },
  },
  { selector: '.g-trackless', declarations: { 'grid-auto-flow': 'column' } },
];

function trackFromRow(node) {
  const kind = node.kind >>> 0;
  switch (kind) {
    case 1:
      return { type: 'auto' };
    case 2:
      return { type: 'length', unit: LENGTH_UNIT_NAME[node.unit >>> 0], value: node.value };
    case 3:
      return { type: 'fr', value: node.value };
    case 4:
      return { type: 'min-content' };
    case 5:
      return { type: 'max-content' };
    case 6:
      return { type: 'minmax', min: trackFromRow(node.min), max: trackFromRow(node.max) };
    case 7:
      return { type: 'fit-content', value: trackFromRow(node.fitValue) };
    case 8:
      return { type: 'repeat', count: node.count, tracks: node.tracks.map(trackFromRow) };
    default:
      throw new Error(`unsupported track kind ${kind}`);
  }
}

function gridLineFromRow(line) {
  if (!line || (line.kind >>> 0) === 0) return 'auto';
  const kind = line.kind >>> 0;
  if (kind === 1) return String(line.value | 0);
  throw new Error(`unsupported grid line kind ${kind}`);
}

function reconstructGridStyle(run, row) {
  const ref = row[SIDE_TABLE_REF_WORD.gridTracks] >>> 0;
  if (ref === 0) return null;
  const gridRow = run.sideTables.gridTracks[ref - 1];
  const axis = gridRow.axis >>> 0;
  const templateColumns = axis === SIDE_V2_GRID_AXIS.rows
    ? []
    : (axis === SIDE_V2_GRID_AXIS.both ? gridRow.columnTracks : gridRow.tracks).map(trackFromRow);
  const templateRows = axis === SIDE_V2_GRID_AXIS.columns
    ? []
    : (axis === SIDE_V2_GRID_AXIS.both ? gridRow.rowTracks : gridRow.tracks).map(trackFromRow);
  const autoFlowBits = gridRow.autoFlow >>> 0;
  let autoFlow = 'row';
  if (autoFlowBits !== 0) {
    const parts = [];
    parts.push((autoFlowBits & SIDE_V2_GRID_AUTO_FLOW.column) !== 0 ? 'column' : 'row');
    if ((autoFlowBits & SIDE_V2_GRID_AUTO_FLOW.dense) !== 0) parts.push('dense');
    autoFlow = parts.join(' ');
  }
  const autoColumns = gridRow.autoColumns ? gridRow.autoColumns.map(trackFromRow) : [{ type: 'auto' }];
  const autoRows = gridRow.autoRows ? gridRow.autoRows.map(trackFromRow) : [{ type: 'auto' }];
  const rowGap = (row[STYLE_V2_WORD.ROW_GAP_UNIT] >>> 0) === STYLE_V2_UNIT.px
    ? f32FromBits(row[STYLE_V2_WORD.ROW_GAP_VALUE])
    : 0;
  const columnGap = (row[STYLE_V2_WORD.COLUMN_GAP_UNIT] >>> 0) === STYLE_V2_UNIT.px
    ? f32FromBits(row[STYLE_V2_WORD.COLUMN_GAP_VALUE])
    : 0;
  return {
    templateColumns,
    templateRows,
    autoRows,
    autoColumns,
    autoFlow,
    columnGap,
    rowGap,
    justifyItems: ALIGNMENT_KEYWORD_BY_CODE[row[STYLE_V2_WORD.JUSTIFY_ITEMS] >>> 0],
    alignItems: ALIGNMENT_KEYWORD_BY_CODE[row[STYLE_V2_WORD.ALIGN_ITEMS] >>> 0],
    alignSelf: ALIGNMENT_KEYWORD_BY_CODE[row[STYLE_V2_WORD.ALIGN_SELF] >>> 0],
    justifySelf: ALIGNMENT_KEYWORD_BY_CODE[row[STYLE_V2_WORD.JUSTIFY_SELF] >>> 0],
    columnStart: gridLineFromRow(gridRow.columnStart),
    columnEnd: gridLineFromRow(gridRow.columnEnd),
    rowStart: gridLineFromRow(gridRow.rowStart),
    rowEnd: gridLineFromRow(gridRow.rowEnd),
  };
}

const BOX_RULES = [
  {
    selector: '.box',
    declarations: {
      'object-fit': 'cover',
      'object-position': '25% 75%',
      'clip-path': 'polygon(0 0, 100% 0, 100% 50%, 0 100%)',
      filter: 'blur(2px) brightness(120%)',
      'backdrop-filter': 'blur(4px)',
      'font-variant-numeric': 'tabular-nums',
      'font-style': 'italic',
      'white-space': 'nowrap',
      'word-break': 'break-all',
      'overflow-wrap': 'anywhere',
      '-webkit-text-stroke': '1px #ff0000',
      transform: 'translate(10px, 20px)',
      'transform-origin': '25% 75%',
    },
  },
];

const OBJECT_FIT_BY_CODE = Object.freeze({ 1: 'fill', 2: 'contain', 3: 'cover', 4: 'none', 5: 'scale-down' });
const CLIP_TYPE_BY_KIND = Object.freeze({ 1: 'polygon', 2: 'inset', 3: 'circle', 4: 'ellipse' });
const CLIP_FILL_RULE_BY_CODE = Object.freeze({ 1: 'nonzero', 2: 'evenodd' });
const FILTER_TYPE_BY_KIND = Object.freeze({
  1: 'blur', 2: 'brightness', 3: 'contrast', 4: 'grayscale', 5: 'invert',
  6: 'opacity', 7: 'saturate', 8: 'sepia', 9: 'hue-rotate', 10: 'url', 11: 'drop-shadow',
});
const FONT_VARIANT_BITS = Object.freeze([
  [1, 'normal'],
  [2, 'lining-nums'],
  [4, 'oldstyle-nums'],
  [8, 'proportional-nums'],
  [16, 'tabular-nums'],
  [32, 'diagonal-fractions'],
  [64, 'stacked-fractions'],
  [128, 'ordinal'],
  [256, 'slashed-zero'],
]);

function lengthToCss(len) {
  const unit = lengthUnitCodeToName(len.unit >>> 0);
  const value = len.value;
  return `${value}${unit}`;
}

function lengthUnitCodeToName(code) {
  switch (code) {
    case 1: return 'px';
    case 2: return '%';
    case 3: return 'em';
    case 4: return 'rem';
    case 5: return 'vw';
    case 6: return 'vh';
    case 9: return 'ch';
    default: return '';
  }
}

function axisToCss(axis) {
  const kind = axis.kind >>> 0;
  if (kind === 0) return null;
  if (kind === 1) {
    const keywordByCode = { 1: 'left', 2: 'right', 3: 'top', 4: 'bottom', 5: 'center' };
    return keywordByCode[axis.keyword >>> 0];
  }
  if (kind === 2) return lengthToCss(axis);
  if (kind === 3) {
    const keywordByCode = { 1: 'left', 2: 'right', 3: 'top', 4: 'bottom', 5: 'center' };
    return `${keywordByCode[axis.keyword >>> 0]} ${lengthToCss(axis)}`;
  }
  return null;
}

function clipLength(token) {
  return { type: 'length', value: token.value, unit: lengthUnitCodeToName(token.unit >>> 0) };
}

function reconstructClipPath(clipRow) {
  if (!clipRow) return null;
  const kind = clipRow.kind >>> 0;
  const out = { type: CLIP_TYPE_BY_KIND[kind], fillRule: CLIP_FILL_RULE_BY_CODE[clipRow.fillRule >>> 0] };
  if (kind === 1) {
    out.points = clipRow.points.map((point) => ({ x: clipLength(point.x), y: clipLength(point.y) }));
  }
  return out;
}

function reconstructFilterSteps(filterRow) {
  if (!filterRow) return [];
  return filterRow.steps.map((step) => ({
    type: FILTER_TYPE_BY_KIND[step.kind >>> 0],
    value: step.value,
  }));
}

function reconstructComputedBoxRepresentable(run, row) {
  const out = {};
  const imageRef = row[SIDE_TABLE_REF_WORD.images] >>> 0;
  if (imageRef !== 0) {
    const imageRow = run.sideTables.images[imageRef - 1];
    out.objectFit = OBJECT_FIT_BY_CODE[imageRow.objectFit >>> 0] || 'fill';
    const x = axisToCss(imageRow.objectPositionX);
    const y = axisToCss(imageRow.objectPositionY);
    out.objectPosition = x === null || y === null ? '50% 50%' : `${x} ${y}`;
  } else {
    out.objectFit = 'fill';
    out.objectPosition = '50% 50%';
  }
  const clipRef = row[SIDE_TABLE_REF_WORD.clipShapes] >>> 0;
  out.clipPath = clipRef === 0 ? null : reconstructClipPath(run.sideTables.clipShapes[clipRef - 1]);
  const filterRef = row[SIDE_TABLE_REF_WORD.filters] >>> 0;
  out.filter = filterRef === 0 ? [] : reconstructFilterSteps(run.sideTables.filters[filterRef - 1]);
  const backdropRef = row[SIDE_TABLE_REF_WORD.backdropFilters] >>> 0;
  out.backdropFilter = backdropRef === 0 ? [] : reconstructFilterSteps(run.sideTables.backdropFilters[backdropRef - 1]);
  const transformRef = row[SIDE_TABLE_REF_WORD.transforms] >>> 0;
  if (transformRef !== 0) {
    const transformRow = run.sideTables.transforms[transformRef - 1];
    const x = (transformRow.originX.unit >>> 0) === 0 ? null : lengthToCss(transformRow.originX);
    const y = (transformRow.originY.unit >>> 0) === 0 ? null : lengthToCss(transformRow.originY);
    const z = (transformRow.originZ.unit >>> 0) === 0 ? null : lengthToCss(transformRow.originZ);
    out.transformOrigin = x === null && y === null ? null : { x, y, z };
  } else {
    out.transformOrigin = null;
  }
  const extrasRef = row[SIDE_TABLE_REF_WORD.textExtras] >>> 0;
  if (extrasRef !== 0) {
    const extras = run.sideTables.textExtras[extrasRef - 1];
    out.fontVariantNumeric = [];
    const mask = extras.fontVariantNumericMask >>> 0;
    for (const [bit, keyword] of FONT_VARIANT_BITS) {
      if ((mask & bit) !== 0) out.fontVariantNumeric.push(keyword);
    }
    if (out.fontVariantNumeric.length === 0) out.fontVariantNumeric.push('normal');
    out.fontStyle = FONT_STYLE_BY_CODE[extras.fontStyle];
    out.whiteSpace = WHITE_SPACE_KEYWORD_BY_CODE[extras.whiteSpace];
    out.wordBreak = WORD_BREAK_BY_CODE[extras.wordBreak];
    out.overflowWrap = OVERFLOW_WRAP_BY_CODE[extras.overflowWrap];
    out.textStroke = extras.hasTextStroke
      ? {
        width: extras.textStrokeWidth,
        color: {
          r: extras.textStrokeColor[0],
          g: extras.textStrokeColor[1],
          b: extras.textStrokeColor[2],
          a: extras.textStrokeColor[3],
        },
      }
      : null;
  }
  const shadowRef = row[SIDE_TABLE_REF_WORD.shadows] >>> 0;
  const shadows = shadowRef === 0 ? { boxShadow: [], textShadow: [] } : reconstructShadows(run, row);
  out.boxShadow = shadows.boxShadow;
  out.textShadow = shadows.textShadow;
  out.backgroundLayers = reconstructBackgroundLayers(run, row);
  return out;
}

test('M272 structured getter data is reconstructable from existing outputs (shadows, animations, background layers, text style, grid style, computedBox subset)', async () => {
  const rulesBytes = rulesToApr1([
    ...SHADOW_RULES,
    ...ANIMATION_RULES,
    ...BG_RULES,
    ...TEXT_RULES,
    ...GRID_RULES,
    ...BOX_RULES,
  ]);
  const root = doc([
    el('div', { className: 'shadow' }),
    el('div', { className: 'plain' }),
    el('div', { className: 'anim' }),
    el('div', { className: 'anim-none' }),
    el('div', { className: 'anim-bezier' }),
    el('div', { className: 'anim-steps' }),
    el('div', { className: 'anim-dur-only' }),
    el('div', { className: 'bg' }),
    el('div', { className: 'bg-undeclared' }),
    el('div', { className: 'text' }),
    el('div', { className: 'g' }),
    el('div', { className: 'g-trackless' }),
    el('div', { className: 'box' }),
  ]);
  const run = await runKernel(rulesBytes, encodeTree(root, { viewport: VIEWPORT, schemaRev: 1 }));
  assert.equal(run.status, 0);
  const byClass = new Map();
  for (const { node, index } of elementNodeIndices(root)) byClass.set(String(node.className), { node, index });
  const rowOf = (className) => run.records[byClass.get(className).index];

  const h = createKernelTestHarness({
    rules: [
      ...SHADOW_RULES,
      ...ANIMATION_RULES,
      ...BG_RULES,
      ...TEXT_RULES,
      ...GRID_RULES,
      ...BOX_RULES,
    ],
  });
  try {
    h.resolveTree(root, { viewport: VIEWPORT });
    const hooks = createResolverLayoutHooks(h.kernel, { viewport: VIEWPORT });

    // getStyleShadows: {boxShadow, textShadow} reconstructs exactly (f32 projection).
    for (const className of ['shadow', 'plain']) {
      const { node } = byClass.get(className);
      const kernelShadows = h.getStyleShadows(node);
      const reconstructed = reconstructShadows(run, rowOf(className));
      assert.deepEqual(
        f32RoundDeep(reconstructed),
        f32RoundDeep({ boxShadow: kernelShadows.boxShadow, textShadow: kernelShadows.textShadow }),
        `${className} getStyleShadows reconstruction`,
      );
    }
    assert.equal(rowOf('plain')[SIDE_TABLE_REF_WORD.shadows] >>> 0, 0, 'plain node has no shadow row');
    // Literal shadow layers from the fixture declaration.
    assert.deepEqual(reconstructShadows(run, rowOf('shadow')), {
      boxShadow: [
        { offsetX: 2, offsetY: 3, blur: 4, spread: 0, color: { r: 0, g: 0, b: 0, a: 0.5 }, inset: false },
        { offsetX: -1, offsetY: -2, blur: 0, spread: 5, color: { r: 1, g: 0, b: 0, a: 1 }, inset: true },
      ],
      textShadow: [
        { offsetX: 0, offsetY: 1, blur: 2, spread: 0, color: { r: 0, g: 1, b: 0, a: 1 }, inset: false },
      ],
    });

    // getAnimationStyle: structured animations/transitions reconstruct exactly.
    for (const className of ['anim', 'anim-none', 'anim-bezier', 'anim-steps', 'anim-dur-only']) {
      const { node } = byClass.get(className);
      assert.deepEqual(
        f32RoundDeep(reconstructAnimationStyle(run, rowOf(className))),
        f32RoundDeep(normalizeKernelAnimation(h.getAnimationStyle(node))),
        `${className} getAnimationStyle reconstruction`,
      );
    }
    // Literal animation timing/values.
    const anim = reconstructAnimationStyle(run, rowOf('anim'));
    assert.equal(anim.animations[0].name, 'fade');
    assert.equal(Math.fround(anim.animations[0].duration), Math.fround(0.2));
    assert.equal(Math.fround(anim.animations[0].delay), Math.fround(0.1));
    assert.deepEqual(anim.animations[0].timingFunction, { kind: 'keyword', keyword: 'ease-in' });
    assert.equal(anim.animations[0].iterationCount, 2);
    assert.equal(anim.animations[0].direction, 'alternate');
    assert.equal(anim.animations[0].fillMode, 'both');
    assert.equal(anim.animations[0].playState, 'paused');
    assert.deepEqual(anim.transitions.map((t) => t.property), ['opacity', 'transform']);
    assert.equal(Math.fround(anim.transitions[0].duration), Math.fround(0.3));
    assert.equal(Math.fround(anim.transitions[1].delay), Math.fround(0.05));
    assert.deepEqual(reconstructAnimationStyle(run, rowOf('anim-steps')).animations[0].timingFunction, {
      kind: 'steps', count: 4, position: 'jump-end',
    });
    assert.equal(reconstructAnimationStyle(run, rowOf('anim-steps')).animations[0].iterationCount, 'infinite');

    // getBackgroundLayers: parsed gradient/url layers reconstruct exactly.
    {
      const { node } = byClass.get('bg');
      assert.deepEqual(
        f32RoundDeep(reconstructBackgroundLayers(run, rowOf('bg'))),
        f32RoundDeep(h.getBackgroundLayers(node)),
        'bg getBackgroundLayers reconstruction',
      );
      assert.deepEqual(reconstructBackgroundLayers(run, rowOf('bg')), [
        {
          type: 'gradient',
          gradient: {
            type: 'linear',
            angle: 90,
            stops: [
              { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 },
              { color: { r: 0, g: 1, b: 0, a: 1 }, position: 1 },
            ],
          },
        },
        { type: 'url', url: 'a.png' },
      ]);
    }
    assert.equal(rowOf('bg-undeclared')[SIDE_TABLE_REF_WORD.backgroundLayers] >>> 0, 0, 'undeclared background has no row');

    // getTextStyle: all kernel-representable fields reconstruct; word-spacing
    // remains a documented residual (no existing record/side slot).
    {
      const { node } = byClass.get('text');
      const hooksText = f32RoundDeep(hooks.getTextStyle(node));
      const kernelText = f32RoundDeep(h.getTextStyle(node));
      const reconstructed = f32RoundDeep(reconstructTextStyle(run, rowOf('text')));
      for (const key of [
        'fontSize', 'lineHeight', 'lineHeightPx', 'letterSpacing', 'fontWeight',
        'textAlign', 'whiteSpace', 'wordBreak', 'overflowWrap', 'fontStyle',
      ]) {
        assert.deepEqual(reconstructed[key], hooksText[key], `text getTextStyle ${key} reconstruction`);
        assert.deepEqual(reconstructed[key], kernelText[key], `text getTextStyle ${key} kernel parity`);
      }
      assert.equal('wordSpacing' in reconstructed, false, 'word-spacing has no existing kernel output slot');
      assert.equal(reconstructed.fontSize, 18);
      assert.equal(reconstructed.lineHeight, 27, 'line-height 1.5 x 18px');
      assert.equal(reconstructed.letterSpacing, 2);
      assert.equal(reconstructed.fontWeight, 600);
      assert.equal(reconstructed.textAlign, 'center');
      assert.equal(reconstructed.whiteSpace, 'nowrap');
      assert.equal(reconstructed.wordBreak, 'break-all');
      assert.equal(reconstructed.overflowWrap, 'anywhere');
      assert.equal(reconstructed.fontStyle, 'italic');
    }

    // getGridStyle: tracks, plan/auto tracks, gaps, placements and alignment
    // words reconstruct exactly when a template track list exists.
    {
      const { node } = byClass.get('g');
      assert.deepEqual(
        f32RoundDeep(reconstructGridStyle(run, rowOf('g'))),
        f32RoundDeep(h.getGridStyle(node)),
        'g getGridStyle reconstruction',
      );
      assert.deepEqual(reconstructGridStyle(run, rowOf('g')), {
        templateColumns: [{ type: 'fr', value: 1 }, { type: 'fr', value: 2 }],
        templateRows: [{ type: 'length', unit: 'px', value: 10 }],
        autoRows: [{ type: 'auto' }],
        autoColumns: [{ type: 'length', unit: 'px', value: 40 }],
        autoFlow: 'column dense',
        columnGap: 6,
        rowGap: 5,
        justifyItems: 'center',
        alignItems: 'end',
        alignSelf: 'stretch',
        justifySelf: 'start',
        columnStart: '2',
        columnEnd: 'auto',
        rowStart: 'auto',
        rowEnd: 'auto',
      });
    }
    // A grid-auto-flow declaration without template tracks is placement/auto-flow
    // payload: the kernel emits a 1-auto-track gridTracks row so the structured
    // gridStyle record stays non-null and reconstructs from the row.
    {
      const { node } = byClass.get('g-trackless');
      const ref = rowOf('g-trackless')[SIDE_TABLE_REF_WORD.gridTracks] >>> 0;
      assert.notEqual(ref, 0, 'kernel emits a gridTracks row for grid-auto-flow payload');
      const trackless = h.getGridStyle(node);
      assert.ok(trackless !== null, 'kernel gridStyle is non-null with a payload row');
      assert.equal(trackless.autoFlow, 'column', 'autoFlow reconstructs from the autoFlow bits');
      assert.deepEqual(trackless.templateColumns, [{ type: 'auto' }], 'implicit auto track fills the track list');
      const reconstructed = reconstructGridStyle(run, rowOf('g-trackless'));
      assert.ok(reconstructed !== null, 'reconstructGridStyle decodes the payload row');
      assert.equal(reconstructed.autoFlow, 'column', 'reconstructed autoFlow matches the kernel record');
    }

    // computedBox representable subset reconstructs from record words + rows.
    {
      const { node } = byClass.get('box');
      const computedBox = h.getComputedBox(node);
      const reconstructed = f32RoundDeep(reconstructComputedBoxRepresentable(run, rowOf('box')));
      const expected = f32RoundDeep({
        objectFit: computedBox.objectFit,
        objectPosition: computedBox.objectPosition,
        clipPath: computedBox.clipPath,
        filter: computedBox.filter,
        backdropFilter: computedBox.backdropFilter,
        transformOrigin: computedBox.transformOrigin,
        fontVariantNumeric: computedBox.fontVariantNumeric,
        fontStyle: computedBox.fontStyle,
        whiteSpace: computedBox.whiteSpace,
        wordBreak: computedBox.wordBreak,
        overflowWrap: computedBox.overflowWrap,
        textStroke: computedBox.textStroke,
        boxShadow: computedBox.boxShadow || [],
        textShadow: computedBox.textShadow || [],
        backgroundLayers: computedBox.backgroundLayers || null,
      });
      assert.deepEqual(reconstructed, expected, 'box computedBox representable subset reconstruction');
      // Literal values from the fixture declaration.
      assert.equal(reconstructed.objectFit, 'cover');
      assert.equal(reconstructed.objectPosition, '25% 75%');
      assert.deepEqual(reconstructed.clipPath, {
        type: 'polygon',
        fillRule: 'nonzero',
        points: [
          { x: { type: 'length', value: 0, unit: 'px' }, y: { type: 'length', value: 0, unit: 'px' } },
          { x: { type: 'length', value: 100, unit: '%' }, y: { type: 'length', value: 0, unit: 'px' } },
          { x: { type: 'length', value: 100, unit: '%' }, y: { type: 'length', value: 50, unit: '%' } },
          { x: { type: 'length', value: 0, unit: 'px' }, y: { type: 'length', value: 100, unit: '%' } },
        ],
      });
      assert.deepEqual(reconstructed.filter, [
        { type: 'blur', value: 2 },
        { type: 'brightness', value: Math.fround(1.2) },
      ]);
      assert.deepEqual(reconstructed.backdropFilter, [{ type: 'blur', value: 4 }]);
      assert.deepEqual(reconstructed.transformOrigin, { x: '25%', y: '75%', z: null });
      assert.deepEqual(reconstructed.fontVariantNumeric, ['tabular-nums']);
      assert.deepEqual(reconstructed.textStroke, { width: 1, color: { r: 1, g: 0, b: 0, a: 1 } });
      // Documented residual: backgroundClip / composed animation/transition
      // shorthand strings have no existing kernel output slot.
      assert.equal('backgroundClip' in reconstructed, false);
    }
  } finally {
    h.dispose();
  }
});

// Normalize the kernel getAnimationStyle result (single object or array, string
// timing functions) to the reconstruction shape.
function normalizeKernelAnimation(style) {
  if (style === null || style === undefined) return { animations: null, transitions: null };
  const listOf = (side) => {
    if (side === null || side === undefined) return null;
    return Array.isArray(side) ? side : [side];
  };
  const parseTiming = (raw) => {
    if (typeof raw !== 'string') return { kind: 'unset' };
    const low = raw.trim().toLowerCase();
    if (Object.values(EASING_KEYWORD_BY_CODE).includes(low)) return { kind: 'keyword', keyword: low };
    let match = /^cubic-bezier\(([^)]*)\)$/.exec(low);
    if (match) {
      return { kind: 'bezier', values: match[1].split(',').map((part) => Math.fround(Number(part.trim()))) };
    }
    match = /^steps\(\s*([^,)]+?)\s*(?:,\s*([^)]+?)\s*)?\)$/.exec(low);
    if (match) return { kind: 'steps', count: Number(match[1]), position: (match[2] || 'end').trim() };
    return { kind: 'raw', raw: low };
  };
  const animations = listOf(style.animations);
  const transitions = listOf(style.transitions);
  return {
    animations: animations === null ? null : animations.map((rec) => ({
      name: rec.name === undefined ? null : rec.name,
      duration: rec.duration,
      delay: rec.delay,
      timingFunction: parseTiming(rec.timingFunction),
      iterationCount: rec.iterationCount === 'infinite' ? 'infinite' : rec.iterationCount,
      direction: rec.direction,
      fillMode: rec.fillMode,
      playState: rec.playState,
    })),
    transitions: transitions === null ? null : transitions.map((rec) => ({
      property: rec.property,
      duration: rec.duration,
      delay: rec.delay,
      timingFunction: parseTiming(rec.timingFunction),
    })),
  };
}
