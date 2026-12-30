/**
 * M441: StyleRecord v2 schema rev 3 (`background-clip: text` slot, word 126
 * bit 20 `EXTRAS_BACKGROUND_CLIP_TEXT`).
 *
 * Pins:
 *   - under AST1 TREE_FLAG_SCHEMA_REV3 (schemaRev 3) the kernel resolves the
 *     single-keyword `background-clip: text` with row error 0 and emits a rev3
 *     row: word 0 = 3, word 126 bit 20 set, word 127 textGradientRef;
 *   - kernel rev3 rows match the JS emitter (`emitStyleRecordV2ForNode`) for
 *     words 1..127 (word 0 is rev3 vs rev2/rev1 until the JS emit rev3 slice);
 *   - rev0/rev1/rev2 trees stay byte-identical: `background-clip: text` keeps
 *     failing closed with row error 2 and zeroed rows, and rev2 extras rows
 *     equal the JS emitter word-for-word;
 *   - rev3 validation: bit 20 decodes `background_clip_text`; clearing bit 20
 *     changes the decode; bit 21..31 fail closed (InvalidExtrasFlags); rev2
 *     records still reject bit 20; rev4+ stays UnsupportedSchemaRev;
 *   - AST1 header bit5 is TREE_FLAG_SCHEMA_REV3; bit6 stays an unknown flag
 *     (TREE_ERR_BAD_FLAG).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import {
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_SCHEMA_REV_V2,
  STYLE_RECORD_V2_SCHEMA_REV_V3,
  STYLE_V2_REV3_FLAG,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  createStyleRecordV2EmitContext,
  emitStyleRecordV2ForNode,
} from '../../src/air-style/style-record-v2-emit.mjs';
import { doc, el } from '../air-style/helpers.mjs';
import { encodeTree, elementNodeIndices } from './tree-encode.mjs';
import { runKernel } from './wasm.mjs';
import {
  REV1_WORD,
  REV2_WORD,
  REV3_FLAG,
  Rev1ValidationError,
  validateStyleRecord,
} from './rev1.mjs';

const VIEWPORT = Object.freeze({ width: 1000, height: 800 });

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
  return byNode;
}

const CLIP_RULES = [
  { selector: '.clip', declarations: { 'background-clip': 'text' } },
  { selector: '.clip-fill', declarations: { 'background-clip': 'text', 'text-fill-color': '#112233' } },
  { selector: '.clip-grad', declarations: { 'background-clip': 'text', 'text-gradient': 'linear-gradient(red, blue)' } },
  { selector: '.clip-upper', declarations: { 'background-clip': 'TEXT' } },
  { selector: '.plain', declarations: { color: '#445566' } },
];

const CLIP_CLASSES = ['clip', 'clip-fill', 'clip-grad', 'clip-upper', 'plain'];

test('M441 rev3 tree resolves background-clip:text into word 126 bit 20 and matches the JS emitter words 1..127', async () => {
  const nodes = CLIP_CLASSES.map((className) => el('div', { className }));
  const root = doc(nodes);
  const jsWords = jsWordsFor(CLIP_RULES, root);
  const run = await runKernel(rulesToApr1(CLIP_RULES), encodeTree(root, { viewport: VIEWPORT, schemaRev: 3 }));
  assert.equal(run.status, 0);
  assert.equal(run.treeStatus, 0, 'AST1 header bit5 (schema rev3) is accepted');
  const byClass = new Map();
  for (const { node, index } of elementNodeIndices(root)) byClass.set(node.className, index);
  const gradientCount = run.sideTables ? run.sideTables.gradients.length : 0;

  for (const className of CLIP_CLASSES) {
    const index = byClass.get(className);
    assert.equal(run.errors[index], 0, `${className}: resolves under rev3`);
    const actual = Array.from(run.records[index]);
    const expected = Array.from(jsWords.get(nodes[CLIP_CLASSES.indexOf(className)]));
    for (let word = 1; word < 128; word += 1) {
      if (word === REV2_WORD.EXTRAS_FLAGS) {
        // The JS emitter does not pack bit 20 yet (follow-up emit slice):
        // compare word 126 outside the rev3-only bit.
        assert.equal(
          (actual[word] & ~STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT) >>> 0,
          expected[word] >>> 0,
          `${className}: word 126 outside bit 20 parity with JS emitter`,
        );
        continue;
      }
      assert.equal(actual[word], expected[word], `${className}: word ${word} parity with JS emitter`);
    }
    const decoded = validateStyleRecord(actual, { gradientRegistrySize: gradientCount });
    assert.equal(decoded.schemaRev, actual[0]);
    if (className === 'plain') {
      assert.equal(actual[0], STYLE_RECORD_V2_SCHEMA_REV_V1, 'extras-free row stays rev1 under rev3');
      assert.equal(actual[REV2_WORD.EXTRAS_FLAGS], 0);
      assert.equal(actual[REV2_WORD.EXTRAS_REF], 0);
      assert.equal(decoded.backgroundClipText, false);
      continue;
    }
    assert.equal(actual[0], STYLE_RECORD_V2_SCHEMA_REV_V3, `${className}: clip row emits rev3`);
    assert.notEqual(
      actual[REV2_WORD.EXTRAS_FLAGS] & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT,
      0,
      `${className}: bit 20 set`,
    );
    assert.equal(decoded.backgroundClipText, true, `${className}: bit 20 decodes`);
    assert.equal(decoded.backgroundClipKeyword, 'text');
  }

  const clipFill = run.records[byClass.get('clip-fill')];
  assert.equal(clipFill[0], STYLE_RECORD_V2_SCHEMA_REV_V3);
  assert.equal(clipFill[REV2_WORD.EXTRAS_REF], 0, 'no text gradient ref on clip-fill');
  const clipGrad = run.records[byClass.get('clip-grad')];
  assert.notEqual(clipGrad[REV2_WORD.EXTRAS_REF], 0, 'text-gradient interns a gradients row');
  assert.notEqual(
    clipGrad[REV2_WORD.EXTRAS_FLAGS] & (1 << 10),
    0,
    'text gradient presence bit stays set alongside bit 20',
  );
  const decodedGrad = validateStyleRecord(clipGrad, { gradientRegistrySize: gradientCount });
  assert.equal(decodedGrad.backgroundClipText, true);
  assert.equal(decodedGrad.textGradientRef, clipGrad[REV2_WORD.EXTRAS_REF]);
  assert.equal(decodedGrad.schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V3);
});

test('M441 rev0/rev1/rev2 trees keep background-clip:text fail-closed and rev2 rows unchanged', async () => {
  const nodes = CLIP_CLASSES.map((className) => el('div', { className }));
  const root = doc(nodes);
  const rulesBytes = rulesToApr1(CLIP_RULES);
  const byClass = new Map();
  for (const { node, index } of elementNodeIndices(root)) byClass.set(node.className, index);
  for (const schemaRev of [0, 1, 2]) {
    const run = await runKernel(rulesBytes, encodeTree(root, { viewport: VIEWPORT, schemaRev }));
    assert.equal(run.status, 0, `rev${schemaRev}: resolve status`);
    assert.equal(run.treeStatus, 0, `rev${schemaRev}: tree status`);
    for (const className of ['clip', 'clip-fill', 'clip-grad', 'clip-upper']) {
      const index = byClass.get(className);
      assert.equal(run.errors[index], 2, `rev${schemaRev}: ${className} stays NODE_ERR_UNSUPPORTED`);
      assert.ok(run.records[index].every((word) => word === 0), `rev${schemaRev}: ${className} row zeroed`);
    }
    assert.equal(run.errors[byClass.get('plain')], 0, `rev${schemaRev}: plain resolves`);
    assert.equal(run.records[byClass.get('plain')][0], schemaRev >= 1 ? STYLE_RECORD_V2_SCHEMA_REV_V1 : 0);
  }

  // Rev2 extras rows stay byte-identical to the JS emitter (rev2 unchanged).
  const extrasRules = [
    { selector: '.blend', declarations: { 'mix-blend-mode': 'multiply' } },
    { selector: '.grad', declarations: { 'text-gradient': 'linear-gradient(red, blue)' } },
    { selector: '.plain', declarations: { color: '#112233' } },
  ];
  const extrasNodes = extrasRules.map((rule) => el('div', { className: rule.selector.slice(1) }));
  const extrasRoot = doc(extrasNodes);
  const jsWords = jsWordsFor(extrasRules, extrasRoot);
  const rev2Run = await runKernel(
    rulesToApr1(extrasRules),
    encodeTree(extrasRoot, { viewport: VIEWPORT, schemaRev: 2 }),
  );
  assert.equal(rev2Run.status, 0);
  const extrasByClass = new Map();
  for (const { node, index } of elementNodeIndices(extrasRoot)) extrasByClass.set(node.className, index);
  for (const node of extrasNodes) {
    const actual = Array.from(rev2Run.records[extrasByClass.get(node.className)]);
    const expected = Array.from(jsWords.get(node));
    assert.deepEqual(actual, expected, `${node.className}: rev2 row byte-identical to JS emitter`);
    assert.notEqual(actual[0], STYLE_RECORD_V2_SCHEMA_REV_V3, 'rev2 tree never emits rev3');
  }
});

test('M441 rev3 validation mutation teeth: bit 20 decode, unknown bits, rev2 rejects bit 20', async () => {
  const nodes = [el('div', { className: 'clip' })];
  const root = doc(nodes);
  const run = await runKernel(
    rulesToApr1([{ selector: '.clip', declarations: { 'background-clip': 'text' } }]),
    encodeTree(root, { viewport: VIEWPORT, schemaRev: 3 }),
  );
  assert.equal(run.status, 0);
  const ok = run.records[1];
  assert.equal(ok[0], STYLE_RECORD_V2_SCHEMA_REV_V3);
  assert.notEqual(ok[REV2_WORD.EXTRAS_FLAGS] & REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT, 0);
  assert.equal(validateStyleRecord(ok).backgroundClipText, true);

  // Mutation teeth: clearing bit 20 flips the decode.
  const cleared = ok.slice();
  cleared[REV2_WORD.EXTRAS_FLAGS] &= ~REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT;
  assert.equal(validateStyleRecord(cleared).backgroundClipText, false);

  // Unknown bits 21..31 fail closed.
  for (const bit of [21, 22, 31]) {
    const bad = ok.slice();
    bad[REV2_WORD.EXTRAS_FLAGS] |= 1 << bit;
    assert.throws(
      () => validateStyleRecord(bad),
      (err) => err instanceof Rev1ValidationError && err.code === 'InvalidExtrasFlags',
      `rev3 bit ${bit}`,
    );
  }

  // A rev2 record carrying bit 20 fails closed.
  const asRev2 = ok.slice();
  asRev2[0] = STYLE_RECORD_V2_SCHEMA_REV_V2;
  assert.throws(
    () => validateStyleRecord(asRev2),
    (err) => err instanceof Rev1ValidationError && err.code === 'InvalidExtrasFlags',
    'rev2 rejects bit 20',
  );

  // Unknown schema rev 4 fails closed.
  const asRev4 = ok.slice();
  asRev4[0] = 4;
  assert.throws(
    () => validateStyleRecord(asRev4),
    (err) => err instanceof Rev1ValidationError && err.code === 'UnsupportedSchemaRev',
  );

  // Rev3 keeps the rev2 textGradient presence/ref cross-word rule.
  const grad = ok.slice();
  grad[REV2_WORD.EXTRAS_FLAGS] |= 1 << 10;
  assert.throws(
    () => validateStyleRecord(grad),
    (err) => err instanceof Rev1ValidationError && err.code === 'ExtrasRefMismatch',
  );
  assert.equal(REV1_WORD.RESERVED_126, REV2_WORD.EXTRAS_FLAGS);
});

test('M441 AST1 header: bit5 is TREE_FLAG_SCHEMA_REV3, bit6 stays unknown', async () => {
  const rulesBytes = rulesToApr1([{ selector: '.plain', declarations: { color: '#112233' } }]);
  const nodes = [el('div', { className: 'plain' })];
  const root = doc(nodes);
  const good = encodeTree(root, { viewport: VIEWPORT, schemaRev: 3 });
  assert.notEqual(new DataView(good.buffer, good.byteOffset, good.byteLength).getUint32(36, true) & (1 << 5), 0);
  const okRun = await runKernel(rulesBytes, good);
  assert.equal(okRun.treeStatus, 0);
  assert.equal(okRun.status, 0);
  const unknown = good.slice();
  const view = new DataView(unknown.buffer, unknown.byteOffset, unknown.byteLength);
  view.setUint32(36, view.getUint32(36, true) | (1 << 6), true);
  const badRun = await runKernel(rulesBytes, unknown);
  assert.equal(badRun.treeStatus, 107, 'unknown header flag bit6 -> TREE_ERR_BAD_FLAG');
});
