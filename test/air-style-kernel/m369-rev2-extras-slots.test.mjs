/**
 * M369 W3.5 S4b: style kernel schema rev 2 extras-only slots (words 126/127).
 *
 * Pins:
 *   - under AST1 TREE_FLAG_SCHEMA_REV2 (schemaRev 2) the kernel emits schema
 *     rev 2 rows whose words 0..127 match the JS emitter
 *     (`emitStyleRecordV2ForNode`) for the same declarations, including the
 *     extras-only pack: mix-blend-mode, isolation, text-decoration, outline,
 *     percentage border-radius, text-gradient (gradients side-row ref) and
 *     ::selection selectionStyle;
 *   - rev0/rev1 remain byte-identical: schema rev 0/1 rows for a no-extras
 *     fixture equal the JS rev1 emitter output, and schema rev 0/1 keep the
 *     M309 S4a fail-closed row error 2 for extras-only declarations;
 *   - kernel rev2 rows pass the strict rev1/rev2 validator mirror
 *     (`validateStyleRecord`) and mutated rev2 payloads fail closed;
 *   - `::selection` pseudo rows resolve under rev2 (error 0 + selectionStyle
 *     bit) while rev1 keeps failing them closed.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { STYLE_RECORD_V2_SCHEMA_REV_V1, STYLE_RECORD_V2_SCHEMA_REV_V2 } from '../../src/air-contracts/style-record-v2.mjs';
import {
  createStyleRecordV2EmitContext,
  emitStyleRecordV2ForNode,
} from '../../src/air-style/style-record-v2-emit.mjs';
import { doc, el } from '../air-style/helpers.mjs';
import { encodeTree, elementNodeIndices, pseudoNodeIndices } from './tree-encode.mjs';
import { runKernel } from './wasm.mjs';
import {
  REV1_WORD,
  REV2_FLAG,
  REV2_WORD,
  Rev1ValidationError,
  validateStyleRecord,
} from './rev1.mjs';

const VIEWPORT = { width: 1000, height: 800 };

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

function jsWordsFor(rules, root) {
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  resolver.resolveTree(root, { viewport: VIEWPORT });
  const context = createStyleRecordV2EmitContext({ viewport: VIEWPORT });
  const byNode = new Map();
  for (const { node } of elementNodeIndices(root)) {
    byNode.set(node, emitStyleRecordV2ForNode(resolver, node, { viewport: VIEWPORT, context }));
  }
  for (const { node, pseudo } of pseudoNodeIndices(root)) {
    const key = `${node.nodeId}:${pseudo}`;
    byNode.set(key, emitStyleRecordV2ForNode(resolver, node, { viewport: VIEWPORT, context, pseudoElement: pseudo }));
  }
  return byNode;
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
    },
  },
  { selector: '.blend', declarations: { 'mix-blend-mode': 'color-burn' } },
  { selector: '.iso', declarations: { isolation: 'isolate' } },
  { selector: '.deco', declarations: { 'text-decoration': 'underline' } },
  { selector: '.outline', declarations: { outline: '3px dashed blue' } },
  { selector: '.outline-zero', declarations: { 'outline-width': '0px' } },
  { selector: '.radius', declarations: { 'border-radius': '10% 4px' } },
  { selector: '.grad', declarations: { 'text-gradient': 'linear-gradient(red, blue)' } },
  { selector: '.defaults', declarations: { 'mix-blend-mode': 'normal', isolation: 'auto', 'text-decoration': 'none', outline: 'none' } },
  { selector: '.invalid', declarations: { 'mix-blend-mode': 'bogus', isolation: 'bogus', 'text-decoration': 'wavy', outline: 'bogus' } },
  { selector: '.plain', declarations: { 'min-height': '1px' } },
];

const EXTRAS_CLASSES = [
  'all', 'blend', 'iso', 'deco', 'outline', 'outline-zero', 'radius', 'grad',
  'defaults', 'invalid', 'plain',
];

test('M369 kernel schema rev 2 matches the JS emitter for extras-only slots', async () => {
  const nodes = EXTRAS_CLASSES.map((className) => el('div', { className }));
  const root = doc(nodes);
  const jsWords = jsWordsFor(EXTRAS_RULES, root);
  const run = await runKernel(
    rulesToApr1(EXTRAS_RULES),
    encodeTree(root, { viewport: VIEWPORT, schemaRev: 2 }),
  );
  assert.equal(run.status, 0);
  assert.equal(run.treeStatus, 0);
  const byClass = new Map();
  for (const { node, index } of elementNodeIndices(root)) byClass.set(node.className, index);

  for (const className of EXTRAS_CLASSES) {
    const index = byClass.get(className);
    assert.equal(run.errors[index], 0, `${className}: resolves under rev2`);
    const actual = Array.from(run.records[index]);
    const expected = Array.from(jsWords.get(nodes[EXTRAS_CLASSES.indexOf(className)]));
    assert.deepEqual(actual, expected, `${className}: kernel rev2 row equals JS emitter row`);
    const usesRev2Slots = actual[REV2_WORD.EXTRAS_FLAGS] !== 0 || actual[REV2_WORD.EXTRAS_REF] !== 0;
    assert.equal(
      actual[0],
      usesRev2Slots ? STYLE_RECORD_V2_SCHEMA_REV_V2 : STYLE_RECORD_V2_SCHEMA_REV_V1,
      `${className}: rev2 word 0 only when extras slots are used (rev1 bytes otherwise)`,
    );
    const decoded = validateStyleRecord(actual, { gradientRegistrySize: run.sideTables ? run.sideTables.gradients.length : 0 });
    assert.equal(decoded.schemaRev, actual[0]);
  }

  const wordsOf = (className) => run.records[byClass.get(className)];
  const all = wordsOf('all');
  const decodedAll = validateStyleRecord(all);
  assert.equal(decodedAll.mixBlendModeKeyword, 'multiply');
  assert.equal(decodedAll.isolationKeyword, 'isolate');
  assert.equal(decodedAll.textDecorationBits, 3);
  assert.equal(decodedAll.radiusPercent, 0b0101);
  assert.equal(decodedAll.outlineStyle, 4);
  assert.equal(decodedAll.outlineWidthPresent, true);
  assert.equal((all[REV2_WORD.EXTRAS_FLAGS] & REV2_FLAG.TEXT_GRADIENT_BIT) !== 0, false);
  assert.equal(all[REV2_WORD.EXTRAS_REF], 0);

  // The defaults/invalid nodes carry no extras slots and no rev2 bits.
  for (const className of ['defaults', 'invalid', 'plain']) {
    assert.equal(wordsOf(className)[REV2_WORD.EXTRAS_FLAGS], 0, `${className}: no extras flags`);
    assert.equal(wordsOf(className)[REV2_WORD.EXTRAS_REF], 0, `${className}: no extras ref`);
  }

  // text-gradient interns a gradients row and sets word 127 + the presence bit.
  const grad = wordsOf('grad');
  assert.notEqual(grad[REV2_WORD.EXTRAS_REF], 0);
  assert.equal((grad[REV2_WORD.EXTRAS_FLAGS] & REV2_FLAG.TEXT_GRADIENT_BIT) !== 0, true);
  const decodedGrad = validateStyleRecord(grad, { gradientRegistrySize: run.sideTables.gradients.length });
  assert.equal(decodedGrad.textGradientRef, grad[REV2_WORD.EXTRAS_REF]);
  assert.ok(run.sideTables.gradients.length >= 1, 'text gradient row interned');
});

test('M369 kernel rev0/rev1 rows stay byte-identical and keep S4a fail-closed', async () => {
  const plainNodes = [el('div', { className: 'plain' }), el('div', { className: 'defaults' })];
  const plainRoot = doc(plainNodes);
  const plainRules = EXTRAS_RULES.filter((rule) => ['.plain', '.defaults'].includes(rule.selector));
  const jsWords = jsWordsFor(plainRules, plainRoot);

  for (const schemaRev of [0, 1]) {
    const run = await runKernel(
      rulesToApr1(plainRules),
      encodeTree(plainRoot, { viewport: VIEWPORT, schemaRev }),
    );
    assert.equal(run.status, 0);
    const byClass = new Map();
    for (const { node, index } of elementNodeIndices(plainRoot)) byClass.set(node.className, index);
    for (const node of plainNodes) {
      const words = run.records[byClass.get(node.className)];
      if (schemaRev === 1) {
        assert.deepEqual(Array.from(words), Array.from(jsWords.get(node)), `${node.className}: rev1 equals JS rev1`);
        assert.equal(words[0], STYLE_RECORD_V2_SCHEMA_REV_V1);
        assert.equal(words[126], 0);
        assert.equal(words[127], 0);
      } else {
        assert.equal(words[0], 0, 'rev0 word 0');
        for (let word = 120; word < 128; word += 1) assert.equal(words[word], 0, `rev0 word ${word}`);
      }
    }
  }

  // S4a fail-closed stays active for rev0/rev1 extras-only declarations.
  const extrasNodes = ['all', 'blend', 'iso', 'deco', 'outline', 'radius', 'grad'].map((className) => el('div', { className }));
  const extrasRoot = doc(extrasNodes);
  const extrasRules = EXTRAS_RULES.filter((rule) => rule.selector !== '.defaults' && rule.selector !== '.invalid' && rule.selector !== '.plain');
  for (const schemaRev of [0, 1]) {
    const run = await runKernel(
      rulesToApr1(extrasRules),
      encodeTree(extrasRoot, { viewport: VIEWPORT, schemaRev }),
    );
    const byClass = new Map();
    for (const { node, index } of elementNodeIndices(extrasRoot)) byClass.set(node.className, index);
    for (const node of extrasNodes) {
      const index = byClass.get(node.className);
      assert.equal(run.errors[index], 2, `${node.className}: S4a fail-closed under rev${schemaRev}`);
      assert.ok(run.records[index].every((word) => word === 0), `${node.className}: zeroed row`);
    }
  }
});

test('M369 kernel rev2 ::selection pseudo rows resolve with selectionStyle slot', async () => {
  const rules = [
    { selector: '.sel', declarations: { color: '#0000ff' } },
    { selector: '.sel::selection', declarations: { color: '#ff0000', 'background-color': '#ffff00' } },
    { selector: '.sel::before', declarations: { color: '#00ff00', content: '"x"' } },
  ];
  const sel = el('div', { className: 'sel' });
  sel.__pseudoElements = ['::selection', '::before'];
  const root = doc([sel]);

  const rev2 = await runKernel(rulesToApr1(rules), encodeTree(root, { viewport: VIEWPORT, schemaRev: 2 }));
  assert.equal(rev2.status, 0);
  const pseudoByKey = new Map();
  for (const entry of pseudoNodeIndices(root)) pseudoByKey.set(entry.pseudo, entry);
  const selection = pseudoByKey.get('::selection');
  const before = pseudoByKey.get('::before');
  assert.equal(rev2.errors[selection.index], 0, '::selection resolves under rev2');
  assert.equal(rev2.errors[before.index], 0, '::before resolves');
  const selectionWords = rev2.records[selection.index];
  assert.equal(selectionWords[0], STYLE_RECORD_V2_SCHEMA_REV_V2);
  assert.equal((selectionWords[REV2_WORD.EXTRAS_FLAGS] & REV2_FLAG.SELECTION_STYLE_BIT) !== 0, true);
  assert.equal((rev2.records[before.index][REV2_WORD.EXTRAS_FLAGS] & REV2_FLAG.SELECTION_STYLE_BIT) !== 0, false);
  // Selection colors ride the normal paint words (color R/G/B words 93..95,
  // background words 89..91) — red text / yellow background.
  assert.equal(selectionWords[93], 0x3f800000, 'selection color R = 1');
  assert.equal(selectionWords[94], 0, 'selection color G = 0');
  assert.equal(selectionWords[89], 0x3f800000, 'selection background R = 1');
  assert.equal(selectionWords[90], 0x3f800000, 'selection background G = 1');
  const decodedSelection = validateStyleRecord(selectionWords);
  assert.equal(decodedSelection.selectionStyle, true);

  // Rev1 keeps failing ::selection closed.
  const rev1 = await runKernel(rulesToApr1(rules), encodeTree(root, { viewport: VIEWPORT, schemaRev: 1 }));
  assert.equal(rev1.errors[selection.index], 2, '::selection fails closed under rev1');
  assert.equal(rev1.errors[before.index], 0, '::before still resolves under rev1');
});

test('M369 kernel rev2 payload mutations fail closed in the strict validator', async () => {
  const rules = [
    { selector: '.all', declarations: { 'mix-blend-mode': 'multiply', isolation: 'isolate', 'text-decoration': 'underline', outline: '2px solid red' } },
    { selector: '.grad', declarations: { 'text-gradient': 'linear-gradient(red, blue)' } },
  ];
  const nodes = [el('div', { className: 'all' }), el('div', { className: 'grad' })];
  const root = doc(nodes);
  const run = await runKernel(rulesToApr1(rules), encodeTree(root, { viewport: VIEWPORT, schemaRev: 2 }));
  assert.equal(run.status, 0);
  const byClass = new Map();
  for (const { node, index } of elementNodeIndices(root)) byClass.set(node.className, index);
  const all = run.records[byClass.get('all')];
  const grad = run.records[byClass.get('grad')];
  const expectCode = (words, code, options) => {
    assert.throws(
      () => validateStyleRecord(words, options),
      (err) => err instanceof Rev1ValidationError && err.code === code,
      `${code}`,
    );
  };
  // Reserved bits 20..31.
  let bad = all.slice();
  bad[REV2_WORD.EXTRAS_FLAGS] |= 1 << 20;
  expectCode(bad, 'InvalidExtrasFlags');
  // mixBlendMode > 16.
  bad = all.slice();
  bad[REV2_WORD.EXTRAS_FLAGS] = (bad[REV2_WORD.EXTRAS_FLAGS] & ~REV2_FLAG.MIX_BLEND_MASK) | 17;
  expectCode(bad, 'InvalidEnum');
  // isolation > 1.
  bad = all.slice();
  bad[REV2_WORD.EXTRAS_FLAGS] = (bad[REV2_WORD.EXTRAS_FLAGS] & ~(REV2_FLAG.ISOLATION_MASK << REV2_FLAG.ISOLATION_SHIFT)) | (2 << REV2_FLAG.ISOLATION_SHIFT);
  expectCode(bad, 'InvalidEnum');
  // outlineStyle > 9.
  bad = all.slice();
  bad[REV2_WORD.EXTRAS_FLAGS] = (bad[REV2_WORD.EXTRAS_FLAGS] & ~(REV2_FLAG.OUTLINE_STYLE_MASK << REV2_FLAG.OUTLINE_STYLE_SHIFT)) | (10 << REV2_FLAG.OUTLINE_STYLE_SHIFT);
  expectCode(bad, 'InvalidEnum');
  // textGradient presence / ref mismatch, both directions.
  bad = grad.slice();
  bad[REV2_WORD.EXTRAS_REF] = 0;
  expectCode(bad, 'ExtrasRefMismatch');
  bad = grad.slice();
  bad[REV2_WORD.EXTRAS_FLAGS] &= ~REV2_FLAG.TEXT_GRADIENT_BIT;
  expectCode(bad, 'ExtrasRefMismatch');
  // Gradient ref registry bound.
  expectCode(grad, 'GradientRefOutOfRange', { gradientRegistrySize: grad[REV2_WORD.EXTRAS_REF] - 1 });
  // The untouched emitted records validate cleanly.
  assert.equal(validateStyleRecord(all).schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V2);
  assert.equal(validateStyleRecord(grad, { gradientRegistrySize: run.sideTables.gradients.length }).schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V2);
  // Rev1 reserved-word rules are unchanged.
  const rev1 = all.slice();
  rev1[0] = STYLE_RECORD_V2_SCHEMA_REV_V1;
  expectCode(rev1, 'ReservedWordNonZero');
});
