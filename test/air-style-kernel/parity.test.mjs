/**
 * M15 parity gate: Rust audit-style-kernel (APR1 decode + bucket-indexed
 * selector matching + cascade + StyleRecord v2 128-word rows + typed side
 * tables) vs the current JS `StyleResolver` + `style-record-v2-emit.mjs` +
 * `air-contracts` contracts on the documented corpus (`corpus.mjs`).
 *
 * The wasm artifact under test is the committed
 * `crates/audit-style-kernel/dist/audit_style_kernel.wasm` (0 imports).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import {
  encodePrecompiledRules,
  decodePrecompiledRules,
} from '../../tools/air-compiler/precompiled-rules.mjs';
import {
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_KIND,
} from '../../src/air-contracts/style-side-tables.mjs';
import {
  createStyleRecordV2EmitContext,
  decodeStyleRecordV2Fields,
  emitStyleRecordV2ForNode,
} from '../../src/air-style/style-record-v2-emit.mjs';
import { CORPUS_RULES, buildCorpus, VIEWPORT } from './corpus.mjs';
import { encodeTree, elementNodeIndices } from './tree-encode.mjs';
import { runKernel } from './wasm.mjs';

function rulesToApr1(rules) {
  const tableRules = rules.map((rule, index) => {
    const ast = parseSelectorList(rule.selector);
    const declarations = Object.entries(rule.declarations).map(([prop, value]) => ({
      prop,
      value: String(value),
      important: false,
    }));
    return {
      selector: ast,
      declarations,
      media: rule.media === undefined ? null : rule.media,
      specificity: ast.specificity,
      order: index,
    };
  });
  return encodePrecompiledRules({ version: 1, rules: tableRules });
}

function expectedFromJs(rulesBytes) {
  const decoded = decodePrecompiledRules(rulesBytes);
  const resolver = new StyleResolver();
  resolver.setRules(decoded.rules);
  const { root } = buildCorpus();
  const pseudoStates = (node) => node.__pseudoStates || [];
  resolver.resolveTree(root, { viewport: VIEWPORT, pseudoStates });
  const context = createStyleRecordV2EmitContext({ viewport: VIEWPORT });
  const indexed = elementNodeIndices(root);
  const records = new Map();
  for (const { node } of indexed) {
    const words = emitStyleRecordV2ForNode(resolver, node, {
      viewport: VIEWPORT,
      pseudoStates,
      context,
    });
    assert.ok(words instanceof Uint32Array, 'JS emitter must return a 128-word record');
    records.set(node, words);
  }
  return { root, indexed, records, tables: context.tables };
}

function assertRecordsParity(run, expected) {
  const { indexed, records } = expected;
  assert.ok(run.nodeCount >= indexed.length, 'node count covers all elements');
  for (const { node, index } of indexed) {
    if (run.errors[index] !== 0) {
      const label = describeNode(node);
      assert.fail(`rust row error ${run.errors[index]} for ${label}`);
    }
    const actual = Array.from(run.records[index]);
    const want = Array.from(records.get(node));
    assert.deepEqual(actual, want, `record mismatch for ${describeNode(node)}`);
  }
}

function describeNode(node) {
  const cls = node.className ? `.${String(node.className).split(/\s+/).join('.')}` : '';
  return `<${String(node.tagName || '?').toLowerCase()}${cls}${node.id ? `#${node.id}` : ''}>`;
}

test('M15 APR1 decode parity: valid table + corrupt/truncated battery (accept/reject + error kind)', async () => {
  // Small varied table (class / complex / attr / pseudo list / nth) so the
  // mutation battery stays fast while still covering every AST tag.
  const probeRules = [
    { selector: 'div.card > span.item + [data-kind^="r"]', declarations: { color: '#112233', width: '10px' } },
    { selector: '.item:not(.muted):nth-child(2n+1)', declarations: { opacity: '0.5' } },
    { selector: '.row:has(> .badge)', declarations: { display: 'flex' } },
    { selector: '.row:is(.active, .open)', media: { minWidth: 800 }, declarations: { padding: '1px 2px' } },
  ];
  const bytes = rulesToApr1(probeRules);
  const jsDecodeOk = () => {
    try {
      decodePrecompiledRules(bytes);
      return '';
    } catch (err) {
      return err.name;
    }
  };
  assert.equal(jsDecodeOk(), '');
  const { root } = buildCorpus();
  const treeBytes = encodeTree(root, { viewport: VIEWPORT });
  const clean = await runKernel(bytes, treeBytes);
  assert.equal(clean.rulesStatus, 0);
  assert.equal(clean.treeStatus, 0);
  assert.equal(clean.status, 0);

  const expectMatch = async (mutated, label, checkKind = false) => {
    let jsKind = '';
    try {
      decodePrecompiledRules(mutated);
    } catch (err) {
      jsKind = err.name;
    }
    const run = await runKernel(mutated, treeBytes);
    const rustOk = run.rulesStatus === 0;
    assert.equal(rustOk, jsKind === '', `accept/reject mismatch: ${label}`);
    if (checkKind && jsKind !== '') {
      // 6 = bad tag, 7 = bad value map to JS TypeError; the rest are RangeError.
      const rustKind = run.rulesStatus === 6 || run.rulesStatus === 7 ? 'TypeError' : 'RangeError';
      assert.equal(rustKind, jsKind, `error kind mismatch: ${label}`);
    }
  };

  // header/truncation/trailing corruptions
  for (const cut of [0, 1, 2, 3, 4, 7, 8, 12, 15, 16, 17, 32, bytes.length - 1]) {
    await expectMatch(bytes.slice(0, cut), `truncate@${cut}`, true);
  }
  {
    const bad = bytes.slice();
    bad[0] ^= 0xff;
    await expectMatch(bad, 'bad magic', true);
  }
  {
    const bad = bytes.slice();
    bad[4] = 2;
    await expectMatch(bad, 'bad version', true);
  }
  {
    const bad = bytes.slice();
    bad[8] = 0x04;
    await expectMatch(bad, 'unknown flag bit', true);
  }
  {
    const bad = Uint8Array.from([...bytes, 0]);
    await expectMatch(bad, 'trailing byte', true);
  }
  // deterministic single-byte mutations across the table body
  for (let i = 16; i < bytes.length; i += 1) {
    const bad = bytes.slice();
    bad[i] = bad[i] ^ 0x01;
    await expectMatch(bad, `flip@${i}`);
  }
});

test('M15 corpus parity: 128-word StyleRecord v2 rows + typed side tables (JS resolver vs Rust wasm)', async () => {
  const rulesBytes = rulesToApr1(CORPUS_RULES);
  const { root } = buildCorpus();
  const treeBytes = encodeTree(root, { viewport: VIEWPORT });
  const expected = expectedFromJs(rulesBytes);
  const run = await runKernel(rulesBytes, treeBytes);
  assert.equal(run.status, 0);
  assert.equal(run.treeStatus, 0);
  assert.equal(run.recomputedCount, expected.indexed.length);
  assert.equal(run.nodeCount, run.records.length);
  assert.equal(run.nodeCount, run.errors.length);
  assert.ok(run.errors.every((e) => e === 0), `rust row errors: ${run.errors.join(',')}`);
  assertRecordsParity(run, expected);

  // Raw side-table dump equality (row ids, row fields, row order, interned ids).
  assert.deepEqual(run.sideTables, expected.tables);

  // Decoded StyleRecord v2 field views agree per node.
  for (const { node, index } of expected.indexed) {
    const jsView = decodeStyleRecordV2Fields(expected.records.get(node), expected.tables);
    const rustView = decodeStyleRecordV2Fields(run.records[index], run.sideTables);
    assert.deepEqual(rustView, jsView, `decoded view mismatch for ${describeNode(node)}`);
  }

  // Corpus coverage: every implemented side table is exercised (non-vacuous),
  // and the out-of-slice tables stay empty.
  for (const kind of [
    'gradients', 'shadows', 'transforms', 'clipShapes', 'filters', 'backdropFilters',
    'backgroundLayers', 'textExtras', 'tableStyles', 'images',
  ]) {
    assert.ok(run.sideTables[kind].length > 0, `corpus must exercise side table ${kind}`);
  }
  assert.equal(run.sideTables.gridTracks.length, 0);
  assert.equal(run.sideTables.animations.length, 0);
  assert.deepEqual(
    SIDE_TABLE_KIND.filter((k) => !Object.prototype.hasOwnProperty.call(run.sideTables, k)),
    [],
    'SST1 decode must expose all 12 side-table kinds',
  );

  // Literal spot checks (independent of the parity comparison).
  const byIndex = new Map(expected.indexed.map(({ node, index }) => [describeNode(node), index]));
  const cardIdx = byIndex.get('<div.card.active#main>');
  assert.ok(cardIdx !== undefined);
  const card = run.records[cardIdx];
  assert.equal(card[STYLE_V2_WORD.DISPLAY], 5, 'display flex');
  assert.equal(card[STYLE_V2_WORD.POSITION], 2, 'position relative');
  assert.equal(card[STYLE_V2_WORD.WIDTH_UNIT], STYLE_V2_UNIT.px);
  assert.equal(card[STYLE_V2_WORD.WIDTH_VALUE], 0x43700000 /* 240.0f32 from #main .card */);
  assert.equal(card[STYLE_V2_WORD.Z_INDEX_KIND], 1);
  assert.equal(card[STYLE_V2_WORD.Z_INDEX_VALUE], 5, 'later [data-tags~="hot"] rule wins z-index');
  const cardDecoded = decodeStyleRecordV2Fields(card, run.sideTables);
  assert.deepEqual(cardDecoded.paint.color, [
    Math.fround(17 / 255),
    Math.fround(34 / 255),
    Math.fround(51 / 255),
    1,
  ]);

  // :has() and complex-selector state pseudos use the candidate/ancestor
  // node's own pseudo bits (P2-1 regression).
  const anchorIdx = byIndex.get('<div.anchor>');
  assert.ok(anchorIdx !== undefined, 'corpus must contain <div.anchor>');
  assert.equal(run.errors[anchorIdx], 0);
  const anchorWords = run.records[anchorIdx];
  assert.equal(anchorWords[93], 0x3f800000, '.anchor:has(.child:hover) color R = 1.0f32');
  assert.equal(anchorWords[94], 0, 'color G = 0');
  assert.equal(anchorWords[95], 0, 'color B = 0');
  assert.equal(anchorWords[96], 0x3f800000, 'color A = 1.0f32');
  const hostIdx = byIndex.get('<div.hover-host>');
  assert.ok(hostIdx !== undefined, 'corpus must contain <div.hover-host>');
  const guestIdx = byIndex.get('<div.hover-guest>');
  assert.ok(guestIdx !== undefined, 'corpus must contain <div.hover-guest>');
  assert.equal(run.errors[guestIdx], 0);
  // #0a0b0c -> r = 10/255
  const f32bits = (v) => new Uint32Array(new Float32Array([v]).buffer)[0];
  assert.equal(run.records[guestIdx][93], f32bits(10 / 255), '.hover-host:hover .hover-guest color R = 10/255');
});

test('M15 parity assertion has teeth: a single mutated word or rule change is detected', async () => {
  const rulesBytes = rulesToApr1(CORPUS_RULES);
  const { root } = buildCorpus();
  const treeBytes = encodeTree(root, { viewport: VIEWPORT });
  const expected = expectedFromJs(rulesBytes);
  const run = await runKernel(rulesBytes, treeBytes);
  assertRecordsParity(run, expected);

  // 1. mutate one expected word -> parity helper must throw
  const first = expected.indexed[0];
  const original = expected.records.get(first.node);
  const mutated = original.slice();
  mutated[STYLE_V2_WORD.WIDTH_VALUE] ^= 1;
  const mutatedExpected = { ...expected, records: new Map(expected.records) };
  mutatedExpected.records.set(first.node, mutated);
  assert.throws(() => assertRecordsParity(run, mutatedExpected), /record mismatch/);

  // 2. mutate one rule declaration on the JS side -> kernel output differs
  const mutatedRules = CORPUS_RULES.map((rule) =>
    rule.selector === '.unit'
      ? { ...rule, declarations: { ...rule.declarations, height: '3rem' } }
      : rule,
  );
  const mutatedBytes = rulesToApr1(mutatedRules);
  const mutatedRun = await runKernel(mutatedBytes, treeBytes);
  assert.equal(mutatedRun.status, 0);
  let differingNodes = 0;
  for (const { index } of expected.indexed) {
    const a = Array.from(run.records[index]);
    const b = Array.from(mutatedRun.records[index]);
    if (JSON.stringify(a) !== JSON.stringify(b)) differingNodes += 1;
  }
  assert.ok(differingNodes >= 1, 'changing height:2rem -> 3rem must change at least one record');
});

test('M15 determinism: repeated runs and fresh sessions produce identical bytes', async () => {
  const rulesBytes = rulesToApr1(CORPUS_RULES);
  const { root } = buildCorpus();
  const treeBytes = encodeTree(root, { viewport: VIEWPORT });
  const a = await runKernel(rulesBytes, treeBytes);
  const b = await runKernel(rulesBytes, treeBytes);
  assert.deepEqual(Array.from(a.sideBytes), Array.from(b.sideBytes));
  assert.equal(a.records.length, b.records.length);
  for (let i = 0; i < a.records.length; i += 1) {
    assert.deepEqual(Array.from(a.records[i]), Array.from(b.records[i]), `record ${i}`);
  }
});
