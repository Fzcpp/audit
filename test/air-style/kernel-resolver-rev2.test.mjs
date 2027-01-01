/**
 * M420 s3b-b2 kernel rev2 wiring + M441 rev3 negotiation: the style-kernel
 * resolver facade prefers schema rev 3 (`STYLE_KERNEL_RESOLVER_SCHEMA_REV = 3`,
 * AST1 header `TREE_FLAG_SCHEMA_REV1 | TREE_FLAG_SCHEMA_REV2 |
 * TREE_FLAG_SCHEMA_REV3`) and negotiates down to rev 2 when the kernel binding
 * rejects AST1 bit5. With the unified core binding it emits rev3 rows
 * (rev2 extras payload words 126/127 plus word 126 bit 20 background-clip:text)
 * so extras-only declarations and `background-clip: text` resolve instead of
 * failing closed.
 *
 * Pins (all expected values are CSS-spec literals / contract word codes):
 *   - resolver report/constant schema rev 3 (negotiated) and full 128-word
 *     rev3 extras rows for extras-only declarations;
 *   - extras-free rows stay rev1 (word 0 = 1, words 126/127 = 0);
 *   - `::selection` resolves with the rev2 selectionStyle bit under rev3;
 *   - `background-clip: text` resolves with word 126 bit 20 under rev3.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  STYLE_KERNEL_RESOLVER_SCHEMA_REV,
  createStyleKernelResolver,
} from '../../src/air-style/kernel-resolver.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import {
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_SCHEMA_REV_V3,
  STYLE_V2_REV2_FLAG,
  STYLE_V2_REV2_WORD,
  STYLE_V2_REV3_FLAG,
  STYLE_V2_WORD,
  decodeStyleRecordV2Strict,
} from '../../src/air-contracts/style-record-v2.mjs';
import { doc, el } from './helpers.mjs';

const WASM_PATH = fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const VIEWPORT = Object.freeze({ width: 1000, height: 800 });

let cachedCoreModule = null;
function coreBinding() {
  if (cachedCoreModule === null) cachedCoreModule = new WebAssembly.Module(new Uint8Array(readFileSync(WASM_PATH)));
  const instance = new WebAssembly.Instance(cachedCoreModule, {});
  return { exports: instance.exports, memory: instance.exports.memory };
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
  return createStyleKernelResolver({ core: coreBinding(), precompiledRules: apr1FromRules(rules) });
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

test('M441 resolver negotiates schema rev 3 and emits rev3 extras rows', () => {
  assert.equal(STYLE_KERNEL_RESOLVER_SCHEMA_REV, 3);
  const facade = makeFacade(EXTRAS_RULES);
  assert.equal(facade.report().schemaRev, 3);

  const nodes = [...EXTRAS_CLASSES, 'plain'].map((className) => el('div', { className }));
  const sel = el('div', { className: 'sel' });
  const root = doc([...nodes, sel]);
  const result = facade.resolveTree(root, { viewport: VIEWPORT });

  assert.equal(result.nodeErrors.length, 0, 'extras-only declarations no longer fail closed under rev3');
  assert.equal(result.stylesV2.size, nodes.length + 1);
  const sideTables = facade.getStyleRecordV2SideTables();
  const gradientCount = Array.isArray(sideTables.gradients) ? sideTables.gradients.length : 0;

  for (const node of [...nodes, sel]) {
    const facadeRow = result.stylesV2.get(node);
    assert.ok(facadeRow instanceof Uint32Array, `${node.className}: row`);
    const decoded = decodeStyleRecordV2Strict(facadeRow, { gradientRegistrySize: gradientCount });
    assert.equal(decoded.schemaRev, facadeRow[STYLE_V2_WORD.SCHEMA_REV]);
    if (EXTRAS_CLASSES.includes(node.className)) {
      assert.equal(facadeRow[0], STYLE_RECORD_V2_SCHEMA_REV_V3, `${node.className}: extras row is rev3`);
      assert.equal(
        facadeRow[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] !== 0 || facadeRow[STYLE_V2_REV2_WORD.EXTRAS_REF] !== 0,
        true,
        `${node.className}: rev2 extras words carry the payload`,
      );
    } else {
      assert.equal(facadeRow[0], STYLE_RECORD_V2_SCHEMA_REV_V1, `${node.className}: extras-free row stays rev1`);
      assert.equal(facadeRow[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], 0);
      assert.equal(facadeRow[STYLE_V2_REV2_WORD.EXTRAS_REF], 0);
    }
  }

  const byClass = new Map(nodes.map((node) => [node.className, result.stylesV2.get(node)]));
  const all = decodeStyleRecordV2Strict(byClass.get('all'), { gradientRegistrySize: gradientCount });
  assert.equal(all.mixBlendModeKeyword, 'multiply');
  assert.equal(all.isolationKeyword, 'isolate');
  assert.equal(all.textDecoration.bits, 3);
  assert.equal(all.textDecoration.underline, true);
  assert.equal(all.textDecoration.lineThrough, true);
  assert.equal(all.radiusPercent, 0b0101, 'border-top-left and border-bottom-right are percentage radii');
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
  const facade = makeFacade(EXTRAS_RULES);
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
});

test('M441 background-clip:text resolves under negotiated rev3 with word 126 bit 20', () => {
  const facade = makeFacade([{ selector: '.clip', declarations: { 'background-clip': 'text' } }]);
  const clip = el('div', { className: 'clip' });
  const root = doc([clip]);
  assert.equal(facade.report().schemaRev, 3, 'unified core kernel negotiates rev3');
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
