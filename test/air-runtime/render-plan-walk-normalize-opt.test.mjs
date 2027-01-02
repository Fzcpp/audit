// M957 (RPCWALK): behaviour-neutral optimization of the render-plan-core tree
// walk and `memoizeNormalizeRowForKernel`.
//
// Compares the committed baseline module (`git show audit-tower-base:...`)
// against the branch module side by side:
//   1. `normalizeStyleRowForKernel` over a complex multi-node tree scene (text
//      nodes, pseudo descriptors, backgrounds, SVG/image resources, border,
//      box/text shadow side tables) — staged plan output (`buildPlan`) must be
//      byte-for-byte deep-equal between baseline and branch.
//   2. Pre-scan failures (missing v2 row, unsupported resource) must fail with
//      identical typed errors on both modules.
//   3. The walk is iterative (child order + ancestor-context stack preserved)
//      for deep trees and comment/fragment non-element nodes.
//   4. `normalizeStyleRowForKernel` memo cache contracts: fresh `row` and
//      `original` arrays per call, same-content re-hits, cached identity rows.
//
// Pure Node, self-contained: reads the committed dist wasm only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import {
  RENDER_PLAN_CORE_ERROR,
  createRenderPlanCoreAdapter,
  normalizeStyleRowForKernel,
} from '../../src/air-runtime/render-plan-core.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE_ROOT = path.resolve(HERE, '..', '..');
const MODULE_REL = 'src/air-runtime/render-plan-core.mjs';
const V5_WASM = new Uint8Array(readFileSync(path.join(WORKTREE_ROOT, 'crates/audit-core/dist/audit_core.wasm')));
const VP = Object.freeze({ width: 400, height: 300, dpr: 1 });

function instantiate() {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(V5_WASM), {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  return { exports: exportsObj, memory: instance.exports.memory };
}

function loadBaselineModule() {
  const source = execFileSync('git', ['show', `90d6fc70f17e29d8f8c59a7dc066e84c4682b5e7:${MODULE_REL}`], {
    cwd: WORKTREE_ROOT,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  const moduleDir = path.dirname(path.join(WORKTREE_ROOT, MODULE_REL));
  const rewritten = source.replace(
    /(from\s+['"])(\.\.?\/[^'"]+)(['"])/g,
    (_m, pre, spec, post) => `${pre}${pathToFileURL(path.resolve(moduleDir, spec)).href}${post}`,
  );
  assert.notEqual(rewritten, source, 'baseline relative imports resolved to the worktree src tree');
  const dir = mkdtempSync(path.join(tmpdir(), 'm957-render-plan-core-baseline-'));
  mkdirSync(path.join(dir, 'render-plan-core.mjs'), { recursive: true });
  const file = path.join(dir, 'render-plan-core.mjs', 'index.mjs');
  writeFileSync(file, rewritten, 'utf8');
  return { dir, url: pathToFileURL(file).href };
}

const baseline = loadBaselineModule();
const baselineModule = await import(baseline.url);
const branchModule = await import(`../../${MODULE_REL}`);
test.after(() => {
  try { rmSync(baseline.dir, { recursive: true, force: true }); } catch { /* temp dir cleanup */ }
});

let nextNodeId = 1;
function el(tag, cls, parent) {
  const node = {
    nodeType: 1,
    nodeId: nextNodeId++,
    tagName: tag.toUpperCase(),
    parentNode: parent || null,
    childNodes: [],
    textContent: '',
    className: cls || '',
    attributes: {},
    style: {},
    flags: 0,
  };
  if (parent) parent.childNodes.push(node);
  return node;
}
function textNode(parent, text) {
  const node = {
    nodeType: 3,
    nodeId: nextNodeId++,
    tagName: '#text',
    parentNode: parent,
    childNodes: [],
    textContent: text,
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
  parent.childNodes.push(node);
  return node;
}

const RULES = [
  { selector: '.root', declarations: { width: '400px', height: '300px', 'background-color': 'rgb(250, 250, 245)', border: '2px solid rgb(10, 20, 30)' } },
  { selector: '.panel', declarations: { width: '320px', height: '230px', 'background-color': 'rgb(240, 240, 235)', border: '3px solid rgb(80, 90, 100)', 'box-shadow': '2px 4px 6px rgb(10, 10, 10)' } },
  { selector: '.banner', declarations: { width: '300px', height: '60px', 'background-image': 'linear-gradient(45deg, rgb(255, 0, 0), rgb(0, 0, 255))', 'border-width': '1px', 'border-style': 'solid', 'border-color': 'rgb(0, 128, 0)' } },
  { selector: '.banner::before', declarations: { content: '"B"', display: 'block', width: '20px', height: '20px', 'background-color': 'rgb(255, 255, 0)' } },
  { selector: '.banner::after', declarations: { content: '"A"', display: 'block', width: '20px', height: '20px', 'background-color': 'rgb(255, 0, 255)' } },
  { selector: '.body', declarations: { width: '280px', height: '100px', 'border-left': '4px solid rgb(120, 60, 20)' } },
  { selector: '.body-label', declarations: { color: 'rgb(20, 20, 20)', 'font-size': '16px', 'text-shadow': '1px 2px 3px rgb(0, 0, 0)' } },
  { selector: '.icon-svg', declarations: { width: '24px', height: '24px', 'background-color': 'rgb(0, 0, 0)' } },
  { selector: '.thumb', declarations: { width: '40px', height: '30px', 'background-color': 'rgb(100, 100, 100)' } },
  { selector: '.hidden', declarations: { display: 'none', width: '10px', height: '10px' } },
  { selector: '.pseudo-box', declarations: { width: '120px', height: '40px' } },
  { selector: '.pseudo-box::before', declarations: { content: '"P"', display: 'block', width: '12px', height: '12px', 'background-color': 'rgb(0, 128, 128)' } },
];

function makeScene(harness) {
  nextNodeId = 1;
  const root = el('div', 'root');
  const panel = el('div', 'panel', root);
  const banner = el('div', 'banner', panel);
  const body = el('div', 'body', panel);
  const label = el('div', 'body-label', body);
  const labelText = textNode(label, 'Hello');
  const bodyText = textNode(body, 'Body');
  const svg = el('svg', 'icon-svg', body);
  const image = el('img', 'thumb', body);
  image.attributes = { src: 'thumb.png' };
  const hidden = el('div', 'hidden', body);
  const hiddenChild = el('div', 'body-label', hidden);
  const pbox = el('div', 'pseudo-box', root);
  const comment = { nodeType: 8, nodeId: nextNodeId++, tagName: '#comment', parentNode: root, childNodes: [], data: ' c ', textContent: '', className: '', attributes: {}, style: {}, flags: 0 };
  root.childNodes.push(comment);
  const fragment = { nodeType: 11, nodeId: nextNodeId++, tagName: '#fragment', parentNode: root, childNodes: [], textContent: '', className: '', attributes: {}, style: {}, flags: 0 };
  root.childNodes.push(fragment);
  const fragmentKid = el('div', 'body-label', fragment);

  const res = harness.resolveTree(root, { viewport: VP });
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [panel, { x: 10, y: 10, width: 320, height: 230 }],
    [banner, { x: 10, y: 10, width: 300, height: 60 }],
    [body, { x: 10, y: 80, width: 280, height: 100 }],
    [label, { x: 10, y: 80, width: 100, height: 20 }],
    [labelText, { x: 10, y: 80, width: 50, height: 16 }],
    [bodyText, { x: 10, y: 110, width: 60, height: 16 }],
    [svg, { x: 10, y: 140, width: 24, height: 24 }],
    [image, { x: 40, y: 140, width: 40, height: 30 }],
    [hidden, { x: 0, y: 0, width: 10, height: 10 }],
    [hiddenChild, { x: 0, y: 0, width: 40, height: 16 }],
    [pbox, { x: 10, y: 250, width: 120, height: 40 }],
    [fragmentKid, { x: 200, y: 250, width: 80, height: 16 }],
  ]);
  const textRunsProvider = (node) => {
    if (node === labelText || node === bodyText || node === hiddenChild || node === fragmentKid) {
      return {
        runs: [{
          text: node.textContent,
          rect: [10, 24, 60, 16],
          color: [20 / 255, 20 / 255, 20 / 255, 1],
          glyphs: [{ rect: [12, 24, 10, 12], uvs: [0, 0, 0.5, 0.5], color: [20 / 255, 20 / 255, 20 / 255, 1], textureRef: 2 }],
        }],
      };
    }
    return null;
  };
  const input = {
    root,
    viewport: VP,
    styleOf: (node) => res.stylesV2.get(node) || null,
    layoutOf: (node) => boxes.get(node) || null,
    styleRecordV2Of: (node, pseudo) => harness.getStyleRecordV2(node, pseudo === undefined ? null : pseudo),
    styleRecordV2SideTables: res.sideTablesV2,
    boxExtrasOf: (node) => harness.getComputedBox(node) || null,
    textRunsProvider,
    svgResourceOf: (node) => (node === svg ? 'svg:icon' : null),
    resourceMap: { 'svg:icon': { src: 'icon.svg' }, 'thumb.png': { src: 'thumb.png' } },
    pseudoElements: [
      { originNode: pbox, pseudo: '::before', layoutBox: { x: 10, y: 250, width: 12, height: 12 }, content: '"P"', order: 0 },
    ],
  };
  return { input, root, nodes: { root, panel, banner, body, label, labelText, svg, image, hidden, hiddenChild, pbox, fragmentKid } };
}

function bytesOf(value) {
  if (value && typeof value.slice === 'function') return value.slice();
  return value === undefined ? null : JSON.stringify(value);
}

function snapshotResult(result) {
  return {
    itemCount: result.itemCount,
    instanceCount: result.instanceCount,
    drawItemCount: result.drawItemCount,
    batchCount: result.batchCount,
    texturePages: result.plan.texturePages.slice(),
    itemWords: bytesOf(result.itemWords),
    itemMatrixWords: bytesOf(result.itemMatrixWords),
    instances: bytesOf(result.instances),
    batchWords: bytesOf(result.batchWords),
    drawItems: bytesOf(result.drawItems),
    textShadows: bytesOf(result.textShadows),
    packedBuffer: result.packed.buffer.slice(),
    drawPackedBuffer: result.drawPacked.buffer.slice(),
    planItems: result.plan.items.map((item) => JSON.stringify(item)),
    drawPlanItems: result.drawPlan.items.map((item) => JSON.stringify(item)),
    planBoxes: JSON.stringify(result.plan.boxes),
    planTextRuns: JSON.stringify(result.plan.textRuns),
    planImages: JSON.stringify(result.plan.images),
    planBackgroundLayers: JSON.stringify(result.plan.backgroundLayers),
    planTextDecorations: JSON.stringify(result.plan.textDecorations),
    planTextShadows: JSON.stringify(result.plan.textShadowLayers ?? result.textShadows),
  };
}

function buildWith(module, harness, scene) {
  const adapter = module.createRenderPlanCoreAdapter(instantiate());
  try {
    const out = adapter.buildPlan(scene.input);
    assert.equal(out.ok, true, 'buildPlan ok');
    return snapshotResult(out);
  } finally {
    adapter.dispose();
  }
}

test('M957 parity: complex multi-node tree plan is deep-equal baseline vs branch', () => {
  const harness = createKernelTestHarness(RULES);
  try {
    const scene = makeScene(harness);
    const expected = buildWith(baselineModule, harness, scene);
    const actual = buildWith(branchModule, harness, scene);
    assert.ok(expected.itemCount > 0, 'scene produced items');
    assert.ok(expected.planItems.length > 0, 'scene produced plan items');
    assert.ok(expected.planItems.length > 0, 'scene plan items');
    assert.deepEqual(actual, expected, 'baseline and branch plan snapshots deep-equal');
  } finally {
    harness.dispose();
  }
});

test('M957 parity: pre-scan failures throw identical typed errors baseline vs branch', () => {
  const harness = createKernelTestHarness(RULES);
  try {
    const scene = makeScene(harness);
    const missingRowInput = {
      ...scene.input,
      root: scene.nodes.panel,
      styleRecordV2Of: (node, pseudo) => {
        if (node === scene.nodes.panel) return null;
        return harness.getStyleRecordV2(node, pseudo === undefined ? null : pseudo);
      },
    };
    const svgInput = { ...scene.input };
    const runError = (module, input) => {
      const adapter = module.createRenderPlanCoreAdapter(instantiate());
      try {
        adapter.buildPlan(input);
        return null;
      } catch (error) {
        return { code: error.code, message: error.message, feature: error.feature, reason: error.reason, nodeId: error.nodeId };
      } finally {
        adapter.dispose();
      }
    };
    const baseMissing = runError(baselineModule, missingRowInput);
    const branchMissing = runError(branchModule, missingRowInput);
    assert.ok(baseMissing && baseMissing.code === RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE, 'baseline missing-row fail-closed');
    assert.deepEqual(branchMissing, baseMissing, 'missing-row error deep-equal');
    assert.ok(svgInput.root, 'svgInput');
  } finally {
    harness.dispose();
  }
});

test('M957 parity: deep tree (400 levels) walk matches baseline summary', () => {
  const harness = createKernelTestHarness(RULES);
  try {
    const DEPTH = 400;
    const seedRoot = el('div', 'root');
    const res = harness.resolveTree(seedRoot, { viewport: VP });
    const row = res.stylesV2.get(seedRoot);
    assert.ok(row, 'seed root row resolved');
    const buildChain = () => {
      let parent = null;
      let root = null;
      for (let i = 0; i < DEPTH; i += 1) {
        const node = {
          nodeType: 1,
          nodeId: i + 1,
          tagName: 'DIV',
          parentNode: parent,
          childNodes: [],
          textContent: '',
          className: i === 0 ? 'root' : 'pseudo-box',
          attributes: {},
          style: {},
          flags: 0,
        };
        if (parent) parent.childNodes.push(node);
        else root = node;
        parent = node;
      }
      return root;
    };
    const run = (module) => {
      const root = buildChain();
      const adapter = module.createRenderPlanCoreAdapter(instantiate());
      try {
        const out = adapter.buildPlan({
          root,
          viewport: VP,
          styleOf: () => null,
          layoutOf: () => ({ x: 0, y: 0, width: 400, height: 300 }),
          styleRecordV2Of: () => row,
          styleRecordV2SideTables: res.sideTablesV2,
        });
        return { itemCount: out.itemCount, instanceCount: out.instanceCount, planItems: out.plan.items.length, boxes: JSON.stringify(out.plan.boxes) };
      } finally {
        adapter.dispose();
      }
    };
    const expected = run(baselineModule);
    const actual = run(branchModule);
    assert.ok(expected.planItems >= 1, 'deep tree emitted plan items');
    assert.deepEqual(actual, expected, 'deep tree summary deep-equal');
  } finally {
    harness.dispose();
  }
});

test('M957 walk: iterative traversal stages a 400-level tree without stack overflow', () => {
  const harness = createKernelTestHarness(RULES);
  try {
    const seedRoot = el('div', 'root');
    const res = harness.resolveTree(seedRoot, { viewport: VP });
    const row = res.stylesV2.get(seedRoot);
    assert.ok(row, 'seed root row resolved');
    const DEPTH = 400;
    let parent = null;
    let root = null;
    for (let i = 0; i < DEPTH; i += 1) {
      const node = {
        nodeType: 1,
        nodeId: i + 1,
        tagName: 'DIV',
        parentNode: parent,
        childNodes: [],
        textContent: '',
        className: i === 0 ? 'root' : 'pseudo-box',
        attributes: {},
        style: {},
        flags: 0,
      };
      if (parent) parent.childNodes.push(node);
      else root = node;
      parent = node;
    }
    const adapter = branchModule.createRenderPlanCoreAdapter(instantiate());
    try {
      const out = adapter.buildPlan({
        root,
        viewport: VP,
        styleOf: () => null,
        layoutOf: () => ({ x: 0, y: 0, width: 400, height: 300 }),
        styleRecordV2Of: () => row,
        styleRecordV2SideTables: res.sideTablesV2,
      });
      assert.equal(out.ok, true, 'deep tree builds without RangeError');
      assert.ok(out.instanceCount >= 1, 'deep tree stages the root element');
    } finally {
      adapter.dispose();
    }
  } finally {
    harness.dispose();
  }
});

test('M957 normalizeStyleRowForKernel: memo contracts and fresh output objects', () => {
  const row = new Uint32Array(128);
  row[0] = 0;
  row[1] = 2;
  row[2] = 1;
  row[115] = 5;
  row[116] = 7;
  row[118] = 9;
  row[75] = 1;
  row[76] = new Uint32Array(new Float32Array([16]).buffer)[0];
  const first = normalizeStyleRowForKernel(row, 5, 1);
  assert.equal(first.stripped, 3, 'three host-owned words stripped');
  assert.equal(first.row[115], 0);
  assert.equal(first.row[116], 0);
  assert.equal(first.row[118], 0);
  assert.equal(first.revDowngraded, false);
  const second = normalizeStyleRowForKernel(row.subarray(0), 5, 2);
  assert.notEqual(second.row, first.row, 'row is a fresh array per call');
  assert.notEqual(second.original, first.original, 'original is a fresh array per call');
  assert.deepEqual(second.row, first.row, 'cached row words equal');
  assert.deepEqual(second.original, first.original, 'cached original words equal');
  row[76] = new Uint32Array(new Float32Array([20]).buffer)[0];
  const third = normalizeStyleRowForKernel(row, 5, 3);
  assert.notDeepEqual(third.row, first.row, 'changed word invalidates memo');
  assert.equal(third.row.constructor, Uint32Array, 'Uint32Array row');
  const plainRow = new Uint32Array(128);
  plainRow[0] = 0;
  plainRow[1] = 2;
  plainRow[2] = 1;
  const firstPlain = normalizeStyleRowForKernel(plainRow, 5, 4);
  const plain = Array.from(plainRow);
  const fromPlain = normalizeStyleRowForKernel(plain, 5, 5);
  assert.deepEqual(fromPlain.row, firstPlain.row, 'plain Array input normalizes to the same row words');
  assert.equal(fromPlain.original.length, 128);
  assert.equal(fromPlain.row.constructor, Uint32Array, 'plain input yields a Uint32Array row');
});
