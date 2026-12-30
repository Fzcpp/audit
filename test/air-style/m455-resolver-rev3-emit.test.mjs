// M455: JS resolver / emitter StyleRecord v2 rev 3 (`background-clip: text`,
// word 126 bit 20) full-path emission parity with the style kernel rev3 rows.
//
// Pins:
//   - the runtime resolver path (`resolveTree` -> `getStyleRecordV2`) emits
//     schema rev 3 for the single keyword `background-clip: text` (trimmed /
//     case-insensitive), with word 126 bit 20 set and rev2 extras preserved;
//   - `emitStyleRecordV2ForNode` and the runtime row are word-for-word equal;
//   - rows without `background-clip: text` stay rev 1 / rev 2 (bit 20 clear);
//     comma-list forms do not set bit 20 (single-keyword rule);
//   - JS emitted rev3 rows equal kernel rev3 rows word-for-word (0..127);
//   - `packStyleRecordV2Rev2Extras` packs bit 20 only for the `text` keyword.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import {
  createStyleRecordV2EmitContext,
  emitStyleRecordV2ForNode,
  extrasRev2FromEffective,
  packStyleRecordV2Rev2Extras,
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

const WASM_PATH = fileURLToPath(new URL('../../crates/audit-style-kernel/dist/audit_style_kernel.wasm', import.meta.url));
const VIEWPORT = Object.freeze({ width: 1000, height: 800 });

const RULES = [
  { selector: '.clip', declarations: { 'background-clip': 'text', width: '123px', height: '45px' } },
  { selector: '.clip-fill', declarations: { 'background-clip': 'text', 'text-fill-color': '#112233' } },
  { selector: '.clip-grad', declarations: { 'background-clip': 'text', 'text-gradient': 'linear-gradient(red, blue)' } },
  { selector: '.clip-upper', declarations: { 'background-clip': 'TEXT' } },
  {
    selector: '.clip-extra',
    declarations: {
      'background-clip': 'text',
      'mix-blend-mode': 'multiply',
      isolation: 'isolate',
      'text-decoration': 'underline',
    },
  },
  { selector: '.rev2', declarations: { 'mix-blend-mode': 'multiply' } },
  { selector: '.plain', declarations: { color: '#445566' } },
];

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
        media: null,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
}

const CLASSES = ['clip', 'clip-fill', 'clip-grad', 'clip-upper', 'clip-extra', 'rev2', 'plain'];

test('M455 runtime resolver emits rev3 for background-clip:text and matches emitStyleRecordV2ForNode', () => {
  const resolver = new StyleResolver({ defaultFontSize: 16, uaDefaults: true });
  resolver.setRules(RULES);
  const nodes = CLASSES.map((className) => el('div', { className }));
  const root = doc(nodes);
  const res = resolver.resolveTree(root, { viewport: VIEWPORT });
  const context = createStyleRecordV2EmitContext({ viewport: VIEWPORT });
  const tables = resolver.getStyleRecordV2SideTables();
  const gradientCount = Array.isArray(tables.gradients) ? tables.gradients.length : 0;

  for (const node of nodes) {
    const runtimeRow = resolver.getStyleRecordV2(node);
    assert.ok(runtimeRow instanceof Uint32Array, `${node.className}: runtime row`);
    assert.equal(resolver.getStyleRecordV2Error(node), null, `${node.className}: no emit error`);
    assert.deepEqual(
      Array.from(runtimeRow),
      Array.from(res.stylesV2.get(node)),
      `${node.className}: resolveTree stylesV2 equals getStyleRecordV2`,
    );
    const emitterRow = emitStyleRecordV2ForNode(resolver, node, { viewport: VIEWPORT, context });
    assert.deepEqual(
      Array.from(runtimeRow),
      Array.from(emitterRow),
      `${node.className}: runtime row equals emitStyleRecordV2ForNode`,
    );
    const decoded = decodeStyleRecordV2Strict(runtimeRow, { gradientRegistrySize: gradientCount });
    assert.equal(decoded.schemaRev, runtimeRow[STYLE_V2_WORD.SCHEMA_REV]);
    if (node.className.startsWith('clip')) {
      assert.equal(runtimeRow[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V3, `${node.className}: rev3`);
      assert.notEqual(
        runtimeRow[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT,
        0,
        `${node.className}: word 126 bit 20 set`,
      );
      assert.equal(decoded.backgroundClipText, true, `${node.className}: bit 20 decodes`);
      assert.equal(decoded.backgroundClipKeyword, 'text');
    } else {
      assert.notEqual(runtimeRow[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V3, `${node.className}: no rev3`);
      assert.equal(
        runtimeRow[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT,
        0,
        `${node.className}: bit 20 clear`,
      );
      assert.equal(decoded.backgroundClipText, false);
    }
  }

  const byClass = new Map(nodes.map((node) => [node.className, resolver.getStyleRecordV2(node)]));
  assert.equal(byClass.get('plain')[0], STYLE_RECORD_V2_SCHEMA_REV_V1, 'extras-free row stays rev1');
  assert.equal(byClass.get('rev2')[0], STYLE_RECORD_V2_SCHEMA_REV_V2, 'extras-only row stays rev2');
  assert.notEqual(byClass.get('clip-grad')[STYLE_V2_REV2_WORD.EXTRAS_REF], 0, 'clip-grad interns a gradient row');
  assert.notEqual(
    byClass.get('clip-grad')[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] & STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT,
    0,
    'text gradient presence bit stays set alongside bit 20',
  );
  const extra = decodeStyleRecordV2Strict(byClass.get('clip-extra'));
  assert.equal(extra.mixBlendModeKeyword, 'multiply');
  assert.equal(extra.isolationKeyword, 'isolate');
  assert.equal(extra.textDecoration.underline, true);
  assert.equal(extra.backgroundClipText, true);
});

test('M455 JS emitted rev3 rows equal kernel rev3 rows word-for-word', () => {
  const rulesBytes = rulesToApr1(RULES);
  const facade = createStyleKernelResolver({
    wasmBytes: new Uint8Array(readFileSync(WASM_PATH)),
    precompiledRules: rulesBytes,
  });
  assert.equal(facade.report().schemaRev, 3, 'standalone style kernel negotiates rev3');

  const resolver = new StyleResolver({ defaultFontSize: 16, uaDefaults: true });
  resolver.setRules(RULES);
  const nodes = CLASSES.map((className) => el('div', { className }));
  const root = doc(nodes);
  resolver.resolveTree(root, { viewport: VIEWPORT });
  const result = facade.resolveTree(root, { viewport: VIEWPORT });
  assert.equal(result.nodeErrors.length, 0, 'no kernel row errors');
  const sideTables = facade.getStyleRecordV2SideTables();
  const gradientCount = Array.isArray(sideTables.gradients) ? sideTables.gradients.length : 0;

  for (const node of nodes) {
    const jsRow = resolver.getStyleRecordV2(node);
    const kernelRow = result.stylesV2.get(node);
    assert.ok(kernelRow instanceof Uint32Array, `${node.className}: kernel row`);
    for (let word = 1; word < 128; word += 1) {
      assert.equal(kernelRow[word], jsRow[word], `${node.className}: word ${word} kernel/JS parity`);
    }
    if (node.className.startsWith('clip') || node.className === 'plain') {
      assert.equal(
        kernelRow[STYLE_V2_WORD.SCHEMA_REV],
        jsRow[STYLE_V2_WORD.SCHEMA_REV],
        `${node.className}: schema rev parity (rev3 clip / rev1 plain)`,
      );
    } else {
      // Extras-only rows under a rev3 kernel tree carry rev3 word 0 from the
      // tree, while the JS emitter has no tree schema input and keeps rev2
      // (rev2-tree parity stays byte-identical). Words 1..127 agree.
      assert.equal(kernelRow[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V3);
      assert.equal(jsRow[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V2);
    }
    decodeStyleRecordV2Strict(kernelRow, { gradientRegistrySize: gradientCount });
  }
});

test('M455 single-keyword rule: list background-clip forms never set bit 20', () => {
  const resolver = new StyleResolver({ defaultFontSize: 16, uaDefaults: true });
  resolver.setRules([
    { selector: '.list', declarations: { 'background-clip': 'border-box, text' } },
    { selector: '.padded', declarations: { 'background-clip': '  TEXT  ' } },
  ]);
  const listNode = el('div', { className: 'list' });
  const paddedNode = el('div', { className: 'padded' });
  const root = doc([listNode, paddedNode]);
  resolver.resolveTree(root, { viewport: VIEWPORT });
  const listRow = resolver.getStyleRecordV2(listNode);
  const paddedRow = resolver.getStyleRecordV2(paddedNode);
  assert.ok(listRow instanceof Uint32Array, 'list row still emits');
  assert.equal(
    listRow[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT,
    0,
    'comma-list form does not set bit 20',
  );
  assert.notEqual(listRow[0], STYLE_RECORD_V2_SCHEMA_REV_V3, 'list form stays non-rev3');
  assert.equal(paddedRow[0], STYLE_RECORD_V2_SCHEMA_REV_V3, 'trimmed upper-case TEXT emits rev3');
  assert.notEqual(
    paddedRow[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT,
    0,
    'trimmed TEXT sets bit 20',
  );
});

test('M455 packStyleRecordV2Rev2Extras packs bit 20 only for the text keyword', () => {
  const none = packStyleRecordV2Rev2Extras({ backgroundClip: 'border-box' }, 0);
  assert.equal(none.flags & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT, 0);
  const text = packStyleRecordV2Rev2Extras({ backgroundClip: ' Text ' }, 0);
  assert.notEqual(text.flags & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT, 0);
  const list = packStyleRecordV2Rev2Extras({ backgroundClip: 'border-box, text' }, 0);
  assert.equal(list.flags & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT, 0);
  const combined = packStyleRecordV2Rev2Extras({
    backgroundClip: 'text',
    mixBlendMode: 'multiply',
    textDecoration: 'underline',
  }, 2);
  assert.equal(combined.flags & 0x1f, 1, 'mixBlendMode multiply preserved');
  assert.equal(combined.flags & (1 << 10), 1 << 10, 'textGradient presence preserved');
  assert.equal(combined.textGradientRef, 2);
  assert.notEqual(combined.flags & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT, 0);
  const effective = {
    get(prop) {
      if (prop === 'background-clip') return 'text';
      return undefined;
    },
  };
  assert.equal(extrasRev2FromEffective(effective, false).backgroundClip, 'text');
});
