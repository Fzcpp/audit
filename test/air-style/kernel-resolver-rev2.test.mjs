/**
 * M420 s3b-b2 kernel rev2 wiring + M441 rev3 negotiation: the style-kernel
 * resolver facade prefers schema rev 3 (`STYLE_KERNEL_RESOLVER_SCHEMA_REV = 3`,
 * AST1 header `TREE_FLAG_SCHEMA_REV1 | TREE_FLAG_SCHEMA_REV2 |
 * TREE_FLAG_SCHEMA_REV3`) and negotiates down to rev 2 when the kernel binding
 * rejects AST1 bit5. With the rebuilt standalone kernel it emits rev3 rows
 * (rev2 extras payload words 126/127 plus word 126 bit 20 background-clip:text)
 * so extras-only declarations and `background-clip: text` resolve instead of
 * failing closed.
 *
 * Pins:
 *   - resolver report/constant schema rev 3 (negotiated) and full 128-word
 *     parity with the JS emitter (`emitStyleRecordV2ForNode`) for every
 *     extras-only field except word 0 (kernel emits rev3, JS emitter still
 *     emits rev2 until the JS emit slice lands);
 *   - extras-free rows stay byte-identical rev1 (word 0 = 1, words 126/127 = 0);
 *   - `::selection` resolves with the rev2 selectionStyle bit under rev3;
 *   - `background-clip: text` resolves with word 126 bit 20 under rev3 and
 *     stays fail-closed on rev0/rev1/rev2 kernel trees (air-style-kernel).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  STYLE_KERNEL_RESOLVER_SCHEMA_REV,
  createStyleKernelResolver,
} from '../../src/air-style/kernel-resolver.mjs';
import { STYLE_KERNEL_RESOLVER_ERROR } from '../../src/air-style/kernel-common.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules, decodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { BASE_HIDE_RULES } from '../../src/air-assembly/css-text.mjs';
import {
  createStyleRecordV2EmitContext,
  emitStyleRecordV2ForNode,
} from '../../src/air-style/style-record-v2-emit.mjs';
import {
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_SCHEMA_REV_V2,
  STYLE_RECORD_V2_SCHEMA_REV_V3,
  STYLE_V2_REV2_FLAG,
  STYLE_V2_REV2_WORD,
  STYLE_V2_REV3_FLAG,
  STYLE_V2_WORD,
  decodeStyleRecordV2Strict,
} from '../../src/air-contracts/style-record-v2.mjs';
import { doc, el } from './helpers.mjs';
import { applyGapWords } from '../air-style-kernel/gap-oracle.mjs';

const WASM_PATH = fileURLToPath(new URL('../../crates/audit-style-kernel/dist/audit_style_kernel.wasm', import.meta.url));
const VIEWPORT = Object.freeze({ width: 1000, height: 800 });

let cachedWasmBytes = null;
function wasmBytes() {
  if (cachedWasmBytes === null) cachedWasmBytes = new Uint8Array(readFileSync(WASM_PATH));
  return cachedWasmBytes;
}

function apr1FromRules(rules) {
  return encodePrecompiledRules({
    version: 1,
    rules: rules.map((rule, index) => {
      const ast = typeof rule.selector === 'string' ? parseSelectorList(rule.selector) : rule.selector;
      const declarations = Array.isArray(rule.declarations)
        ? rule.declarations.map((decl) => ({ prop: decl.prop, value: String(decl.value), important: decl.important === true }))
        : Object.entries(rule.declarations).map(([prop, value]) => ({ prop, value: String(value), important: false }));
      return { selector: ast, declarations, media: null, specificity: ast.specificity, order: index };
    }),
  });
}

function makeFacade(rules) {
  return createStyleKernelResolver({ wasmBytes: wasmBytes(), precompiledRules: apr1FromRules(rules) });
}

function jsResolverFor(rulesBytes) {
  const decoded = decodePrecompiledRules(rulesBytes);
  const resolver = new StyleResolver({ defaultFontSize: 16, uaDefaults: true });
  const base = BASE_HIDE_RULES.map((rule) => ({
    selector: rule.selector,
    declarations: rule.declarations.map((decl) => ({ ...decl })),
    media: rule.media === null ? null : rule.media,
    order: rule.order,
  }));
  resolver.setRules([...base, ...decoded.rules]);
  return resolver;
}

function jsRowFor(jsResolver, node, context, pseudoElement) {
  const options = pseudoElement === undefined
    ? { viewport: VIEWPORT, context }
    : { viewport: VIEWPORT, pseudoElement, context };
  const words = emitStyleRecordV2ForNode(jsResolver, node, options);
  if (!words) return null;
  const entry = typeof jsResolver._lookupSideEntry === 'function'
    ? jsResolver._lookupSideEntry(node, pseudoElement)
    : null;
  applyGapWords(words, entry && entry.effective);
  return words;
}

const EXTRAS_RULES = [
  {
    selector: '.all',
    declarations: {
      'mix-blend-mode': 'multiply',
      isolation: 'isolate',
      'text-decoration': 'underline line-through',
      outline: '2px solid red',
      'border-top-left-radius': '50%',
      'border-bottom-right-radius': '10%',
      'text-gradient': 'linear-gradient(red, blue)',
    },
  },
  { selector: '.deco', declarations: { 'text-decoration': 'underline' } },
  { selector: '.blend', declarations: { 'mix-blend-mode': 'color-burn' } },
  { selector: '.iso', declarations: { isolation: 'isolate' } },
  { selector: '.outline', declarations: { outline: '3px dashed blue' } },
  { selector: '.radius', declarations: { 'border-radius': '10% 4px' } },
  { selector: '.grad', declarations: { 'text-gradient': 'linear-gradient(red, blue)' } },
  { selector: '.plain', declarations: { color: '#112233' } },
  { selector: '.sel::selection', declarations: { color: '#ff0000', 'background-color': '#ffff00' } },
];

const EXTRAS_CLASSES = ['all', 'deco', 'blend', 'iso', 'outline', 'radius', 'grad'];

test('M441 resolver negotiates schema rev 3 and rev3 rows match the JS emitter outside word 0', () => {
  assert.equal(STYLE_KERNEL_RESOLVER_SCHEMA_REV, 3);
  const rulesBytes = apr1FromRules(EXTRAS_RULES);
  const facade = createStyleKernelResolver({ wasmBytes: wasmBytes(), precompiledRules: rulesBytes });
  assert.equal(facade.report().schemaRev, 3);

  const nodes = [...EXTRAS_CLASSES, 'plain'].map((className) => el('div', { className }));
  const sel = el('div', { className: 'sel' });
  const root = doc([...nodes, sel]);
  const jsResolver = jsResolverFor(rulesBytes);
  jsResolver.resolveTree(root, { viewport: VIEWPORT });
  const context = createStyleRecordV2EmitContext({ viewport: VIEWPORT });
  const result = facade.resolveTree(root, { viewport: VIEWPORT });

  assert.equal(result.nodeErrors.length, 0, 'extras-only declarations no longer fail closed under rev3');
  assert.equal(result.stylesV2.size, nodes.length + 1);
  const sideTables = facade.getStyleRecordV2SideTables();
  const gradientCount = Array.isArray(sideTables.gradients) ? sideTables.gradients.length : 0;

  for (const node of [...nodes, sel]) {
    const facadeRow = result.stylesV2.get(node);
    assert.ok(facadeRow instanceof Uint32Array, `${node.className}: row`);
    const jsRow = jsRowFor(jsResolver, node, context);
    assert.ok(jsRow instanceof Uint32Array, `${node.className}: JS row`);
    const decoded = decodeStyleRecordV2Strict(facadeRow, { gradientRegistrySize: gradientCount });
    assert.equal(decoded.schemaRev, facadeRow[STYLE_V2_WORD.SCHEMA_REV]);
    if (EXTRAS_CLASSES.includes(node.className)) {
      assert.equal(facadeRow[0], STYLE_RECORD_V2_SCHEMA_REV_V3, `${node.className}: extras row is rev3`);
      assert.equal(
        facadeRow[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] !== 0 || facadeRow[STYLE_V2_REV2_WORD.EXTRAS_REF] !== 0,
        true,
        `${node.className}: rev2 extras words carry the payload`,
      );
      // Words 1..127 equal the JS emitter row (rev2); word 0 is rev3 vs rev2
      // until the JS emit rev3 slice lands.
      assert.equal(jsRow[0], STYLE_RECORD_V2_SCHEMA_REV_V2, `${node.className}: JS emitter still rev2`);
      for (let word = 1; word < 128; word += 1) {
        assert.equal(facadeRow[word], jsRow[word], `${node.className}: word ${word} parity with JS emitter`);
      }
    } else {
      assert.equal(facadeRow[0], STYLE_RECORD_V2_SCHEMA_REV_V1, `${node.className}: extras-free row stays rev1`);
      assert.equal(facadeRow[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], 0);
      assert.equal(facadeRow[STYLE_V2_REV2_WORD.EXTRAS_REF], 0);
      assert.deepEqual(Array.from(facadeRow), Array.from(jsRow), `${node.className}: rev1 row parity`);
    }
  }

  const byClass = new Map(nodes.map((node) => [node.className, result.stylesV2.get(node)]));
  const all = decodeStyleRecordV2Strict(byClass.get('all'), { gradientRegistrySize: gradientCount });
  assert.equal(all.mixBlendModeKeyword, 'multiply');
  assert.equal(all.isolationKeyword, 'isolate');
  assert.equal(all.textDecoration.bits, 3);
  assert.equal(all.textDecoration.underline, true);
  assert.equal(all.textDecoration.lineThrough, true);
  assert.equal(all.radiusPercent, 0b0101);
  assert.equal(all.outlineStyleKeyword, 'solid');
  assert.equal(all.outlineWidthPresent, true);
  assert.notEqual(all.textGradientRef, 0);

  const deco = decodeStyleRecordV2Strict(byClass.get('deco'));
  assert.equal(deco.textDecoration.underline, true);
  assert.equal(deco.textDecoration.lineThrough, false);
  const blend = decodeStyleRecordV2Strict(byClass.get('blend'));
  assert.equal(blend.mixBlendModeKeyword, 'color-burn');
  const iso = decodeStyleRecordV2Strict(byClass.get('iso'));
  assert.equal(iso.isolationKeyword, 'isolate');
  const outline = decodeStyleRecordV2Strict(byClass.get('outline'));
  assert.equal(outline.outlineStyleKeyword, 'dashed');
  assert.equal(outline.outlineWidthPresent, true);
  const radius = decodeStyleRecordV2Strict(byClass.get('radius'));
  assert.equal(radius.radiusPercent, 0b0101);
  const grad = decodeStyleRecordV2Strict(byClass.get('grad'), { gradientRegistrySize: gradientCount });
  assert.notEqual(grad.textGradientRef, 0);
  assert.equal((byClass.get('grad')[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] & STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT) !== 0, true);
});

test('M420 ::selection pseudo row resolves with the selectionStyle bit under negotiated rev3', () => {
  const rulesBytes = apr1FromRules(EXTRAS_RULES);
  const facade = createStyleKernelResolver({ wasmBytes: wasmBytes(), precompiledRules: rulesBytes });
  assert.deepEqual(facade.pseudoElementNames, ['::selection']);
  const sel = el('div', { className: 'sel' });
  const root = doc([sel]);
  const result = facade.resolveTree(root, { viewport: VIEWPORT });
  assert.equal(result.nodeErrors.length, 0, '::selection resolves under rev3');
  const row = facade.getStyleRecordV2(sel, '::selection');
  assert.ok(row instanceof Uint32Array, '::selection row present');
  assert.equal(row[0], STYLE_RECORD_V2_SCHEMA_REV_V3);
  assert.equal((row[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] & STYLE_V2_REV2_FLAG.SELECTION_STYLE_BIT) !== 0, true);
  assert.equal(facade.getStyleRecordV2Error(sel, '::selection'), null);
  const decoded = decodeStyleRecordV2Strict(row, {
    gradientRegistrySize: facade.getStyleRecordV2SideTables().gradients.length,
  });
  assert.equal(decoded.selectionStyle, true);
  assert.equal(decoded.backgroundClipText, false);
  // Selection colors ride the normal paint words: red text / yellow background.
  assert.equal(row[93], 0x3f800000, 'selection color R = 1');
  assert.equal(row[89], 0x3f800000, 'selection background R = 1');

  // Row parity with the JS emitter pseudo row outside word 0 (rev3 vs rev2).
  const jsResolver = jsResolverFor(rulesBytes);
  jsResolver.resolveTree(root, { viewport: VIEWPORT });
  const context = createStyleRecordV2EmitContext({ viewport: VIEWPORT });
  const jsRow = jsRowFor(jsResolver, sel, context, '::selection');
  assert.equal(jsRow[0], STYLE_RECORD_V2_SCHEMA_REV_V2);
  for (let word = 1; word < 128; word += 1) {
    assert.equal(row[word], jsRow[word], `::selection word ${word} parity with JS emitter`);
  }
});

test('M441 background-clip:text resolves under negotiated rev3 with word 126 bit 20', () => {
  const facade = makeFacade([{ selector: '.clip', declarations: { 'background-clip': 'text' } }]);
  const clip = el('div', { className: 'clip' });
  const root = doc([clip]);
  assert.equal(facade.report().schemaRev, 3, 'standalone kernel negotiates rev3');
  const result = facade.resolveTree(root, { viewport: VIEWPORT });
  assert.equal(result.nodeErrors.length, 0, 'background-clip:text resolves under rev3');
  const row = facade.getStyleRecordV2(clip);
  assert.ok(row instanceof Uint32Array, 'clip row present');
  assert.equal(row[0], STYLE_RECORD_V2_SCHEMA_REV_V3);
  assert.equal((row[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT) !== 0, true);
  assert.equal(facade.getStyleRecordV2Error(clip), null);
  const decoded = decodeStyleRecordV2Strict(row);
  assert.equal(decoded.backgroundClipText, true);
  assert.equal(decoded.backgroundClipKeyword, 'text');
  assert.equal(facade.getComputedBox(clip).backgroundClip, 'text');
  // Non-clip nodes keep the computed box shape without backgroundClip.
  const plainFacade = makeFacade([{ selector: '.plain', declarations: { color: '#112233' } }]);
  const plain = el('div', { className: 'plain' });
  plainFacade.resolveTree(doc([plain]), { viewport: VIEWPORT });
  assert.equal('backgroundClip' in plainFacade.getComputedBox(plain), false);
});
