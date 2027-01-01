// M244: render-plan core pre-scan must skip non-element DOM nodes (HTML
// comments nodeType 8, doctypes 10, fragments 11) that carry no StyleRecord
// v2 row, while element nodes (nodeType 1) keep the strict
// missing-style-record-v2 fail-closed contract.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  RENDER_PLAN_CORE_ERROR,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
} from '../../src/air-runtime/render-plan-core.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';

const V5_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));
const V5_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(V5_WASM), {});
const V5_CORE = { exports: V5_INSTANCE.exports, memory: V5_INSTANCE.exports.memory };
const VP = Object.freeze({ width: 400, height: 300, dpr: 1 });

function makeNode(nodeType, nodeId, tagName, extra = {}) {
  return {
    nodeType,
    nodeId,
    tagName,
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: '',
    attributes: {},
    style: {},
    flags: 0,
    ...extra,
  };
}

function appendChild(parent, child) {
  child.parentNode = parent;
  parent.childNodes.push(child);
  return child;
}

const TEXT_PROVIDER = () => ({
  runs: [{
    text: 'Hi',
    rect: [12, 24, 20, 16],
    color: [1, 1, 1, 1],
    glyphs: [
      { rect: [12, 24, 10, 12], uvs: [0, 0, 0.5, 0.5], color: [1, 1, 1, 1], textureRef: 2 },
      { rect: [22, 24, 10, 12], uvs: [0.5, 0, 1, 0.5], color: [1, 1, 1, 1], textureRef: 2 },
    ],
  }],
});

function makeTree() {
  const root = makeNode(1, 1, 'DIV', { className: 'root' });
  const comment = appendChild(root, makeNode(8, 2, '#comment', { data: ' a comment ' }));
  const doctype = appendChild(root, makeNode(10, 3, '#doctype'));
  const fragment = appendChild(root, makeNode(11, 4, '#fragment'));
  const card = appendChild(fragment, makeNode(1, 5, 'DIV', { className: 'card' }));
  const text = appendChild(card, makeNode(3, 6, '#TEXT', { textContent: 'Hi' }));
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [card, { x: 10, y: 20, width: 100, height: 40 }],
    [text, { x: 12, y: 24, width: 20, height: 16 }],
  ]);
  return { root, comment, doctype, fragment, card, text, boxes };
}

function buildWith(tree, options = {}) {
  const resolver = createKernelTestHarness(options.rules || []);
  const adapter = createRenderPlanCoreAdapter(V5_CORE);
  try {
    const resolved = resolver.resolveTree(tree.root, { viewport: VP });
    const skip = options.omitStyleFor || null;
    const rowFor = (node) => {
      if (node === skip) return null;
      return resolved.stylesV2.get(node) || null;
    };
    return adapter.buildPlan({
      root: tree.root,
      viewport: VP,
      styleOf: rowFor,
      styleRecordV2Of: rowFor,
      styleRecordV2SideTables: resolved.sideTablesV2,
      layoutOf: (node) => tree.boxes.get(node) || null,
      textRunsProvider: TEXT_PROVIDER,
    });
  } finally {
    adapter.dispose();
    resolver.dispose();
  }
}

test('M244 pre-scan walks past comment/doctype/fragment nodes without style records', () => {
  const tree = makeTree();
  const result = buildWith(tree, {
    rules: [
      { selector: '.root', declarations: { display: 'block', 'background-color': 'rgb(10, 20, 30)' } },
      { selector: '.card', declarations: { display: 'block', 'background-color': 'rgb(200, 100, 50)' } },
    ],
  });
  const plan = result.plan;
  assert.ok(plan, 'plan built despite comment/doctype/fragment siblings');
  const glyphs = plan.items.filter((item) => item.role === 'glyph');
  assert.equal(glyphs.length, 2, 'element descendants inside the fragment still paint their text');
  assert.ok(plan.items.some((item) => item.role === 'background'), 'element backgrounds staged');
  const boxes = plan.boxes.map((box) => box.nodeId).sort((a, b) => a - b);
  assert.deepEqual(boxes, [1, 5], 'only element nodes emit box items; comments never stage');
});

test('M244 fail-closed: an element node without a StyleRecord v2 row still throws missing-style-record-v2', () => {
  const tree = makeTree();
  assert.throws(
    () => buildWith(tree, { omitStyleFor: tree.card }),
    (err) => {
      assert.ok(err instanceof RenderPlanCoreError, `expected RenderPlanCoreError, got ${err && err.name}`);
      assert.equal(err.code, RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE);
      assert.equal(err.reason, 'missing-style-record-v2');
      assert.equal(err.nodeId, tree.card.nodeId);
      return true;
    },
  );
});
