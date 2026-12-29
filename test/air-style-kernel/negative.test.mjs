/**
 * M15 fail-closed negative tests: unsupported features produce typed per-row
 * error codes (never silent defaults) and zeroed records, while supported
 * sibling nodes in the same table still resolve.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { doc, el } from '../air-style/helpers.mjs';
import { encodeTree, elementNodeIndices } from './tree-encode.mjs';
import { runKernel } from './wasm.mjs';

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
        media: null,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
}

test('M15 unsupported features yield NODE_ERR_UNSUPPORTED (2) per row without poisoning other rows', async () => {
  const rules = [
    { selector: '.ok', declarations: { color: '#ff0000', width: '10px' } },
    { selector: '.rot', declarations: { transform: 'rotate(30deg)' } },
    { selector: '.anim', declarations: { animation: 'spin 1s linear' } },
    { selector: '.gridt', declarations: { display: 'grid', 'grid-template-columns': '1fr 1fr' } },
    { selector: '.calc-env', declarations: { width: 'env(safe-area-inset-top)' } },
  ];
  const root = doc([
    el('div', { className: 'ok' }),
    el('div', { className: 'rot' }),
    el('div', { className: 'anim' }),
    el('div', { className: 'gridt' }),
    el('div', { className: 'calc-env' }),
  ]);
  const run = await runKernel(
    rulesToApr1(rules),
    encodeTree(root, { viewport: VIEWPORT }),
  );
  assert.equal(run.status, 0);
  const byClass = new Map();
  for (const { node, index } of elementNodeIndices(root)) {
    byClass.set(node.className, index);
  }
  const okIdx = byClass.get('ok');
  assert.equal(run.errors[okIdx], 0);
  // color #ff0000 -> color word 93 = 1.0f32 bits, width 10px -> px tag + 10.0f32 bits
  assert.equal(run.records[okIdx][93], 0x3f800000);
  assert.equal(run.records[okIdx][7], 1);
  assert.equal(run.records[okIdx][8], 0x41200000);
  for (const cls of ['rot', 'anim', 'gridt', 'calc-env']) {
    const idx = byClass.get(cls);
    assert.equal(run.errors[idx], 2, `${cls} must report NODE_ERR_UNSUPPORTED`);
    assert.ok(run.records[idx].every((w) => w === 0), `${cls} record must be zeroed`);
  }
});

test('M15 invalid APR1/tree inputs are rejected atomically (previous rules/tree kept)', async () => {
  const goodRules = rulesToApr1([{ selector: '.ok', declarations: { color: '#00ff00' } }]);
  const treeBytes = encodeTree(doc([el('div', { className: 'ok' })]), { viewport: VIEWPORT });
  const run = await runKernel(goodRules, treeBytes);
  assert.equal(run.rulesStatus, 0);
  assert.equal(run.status, 0);
  assert.equal(run.errors[0] === undefined ? 0 : run.errors[0], 0);

  // Bad tree magic -> 100 + TREE_ERR_MAGIC(1) = 101; bad rules magic -> 2.
  const badTree = treeBytes.slice();
  badTree[0] = 0x58;
  const badRun = await runKernel(goodRules, badTree);
  assert.equal(badRun.treeStatus, 101);
  assert.equal(badRun.rulesStatus, 0);
  assert.equal(badRun.status, 0);

  const badRules = goodRules.slice();
  badRules[0] = 0x58;
  const badRulesRun = await runKernel(badRules, treeBytes);
  assert.equal(badRulesRun.rulesStatus, 2);
  assert.equal(badRulesRun.treeStatus, 0);
  // resolve is not called when registration failed -> no output rows
  assert.equal(badRulesRun.nodeCount, 0);
});
