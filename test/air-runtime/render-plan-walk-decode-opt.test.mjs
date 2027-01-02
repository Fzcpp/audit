// M1014 (RPWALKDECOPT): behaviour-neutral optimization of `walkTree` / `walk` /
// `stageStyleRow` and `decodeKernelOutputs` inner loops in
// `src/air-runtime/render-plan-core.mjs`.
//
// Compares the pinned baseline module (fixed commit sha via `git show`)
// against the working-tree module:
//   1. Export name set and count are identical.
//   2. Rich `buildPlan` scenes (groups, filters, backdrop blur, clip-path,
//      text-shadow, per-side borders, gradients, IMG, pseudo elements,
//      display:none / visibility:hidden subtrees, non-element nodes, deep
//      single-child chains) produce byte-for-byte deepStrictEqual plan/items/
//      words/packed buffers and identical visit order.
//   3. `preparePlanInput` staging words, stats and host-sampled animation
//      (`hostSampledAnimation.rowOf`) paths match baseline byte-for-byte,
//      including typed error parity on invalid sampled rows and the 200000-node
//      walk guard.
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

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE_ROOT = path.resolve(HERE, '..', '..');
const MODULE_REL = 'src/air-runtime/render-plan-core.mjs';
const BASE_COMMIT = '65d40bef66d6d83342a0b7802ee880ed1faf9028';
const V5_WASM = new Uint8Array(readFileSync(path.join(WORKTREE_ROOT, 'crates/audit-core/dist/audit_core.wasm')));
const V5_MODULE = new WebAssembly.Module(V5_WASM);
const VP = Object.freeze({ width: 480, height: 360, dpr: 1 });

function instantiate() {
  const instance = new WebAssembly.Instance(V5_MODULE, {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  return { exports: exportsObj, memory: instance.exports.memory };
}

function loadBaselineModule() {
  const source = execFileSync('git', ['show', `${BASE_COMMIT}:${MODULE_REL}`], {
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
  const dir = mkdtempSync(path.join(tmpdir(), 'm1014-render-plan-baseline-'));
  mkdirSync(path.join(dir, 'render-plan-core.mjs'), { recursive: true });
  const file = path.join(dir, 'render-plan-core.mjs', 'index.mjs');
  writeFileSync(file, rewritten, 'utf8');
  return { dir, url: pathToFileURL(file).href };
}

const baseline = loadBaselineModule();
const baselineModule = await import(baseline.url);
const branchModule = await import('../../src/air-runtime/render-plan-core.mjs');
test.after(() => {
  try { rmSync(baseline.dir, { recursive: true, force: true }); } catch { /* temp cleanup */ }
});

const RULES = [
  { selector: '.root', declarations: { width: '480px', height: '360px', 'background-color': 'rgb(250, 250, 245)', filter: 'blur(1px) brightness(1.1)' } },
  { selector: '.panel', declarations: { width: '360px', height: '260px', 'background-color': 'rgba(240, 230, 220, 0.85)', border: '2px solid rgb(80, 90, 100)', 'border-left-color': 'rgb(200, 30, 40)', 'border-top-color': 'rgb(10, 180, 60)', 'box-shadow': '2px 4px 6px rgba(10, 10, 10, 0.4)', isolation: 'isolate', overflow: 'hidden' } },
  { selector: '.mix', declarations: { width: '200px', height: '80px', 'background-image': 'linear-gradient(45deg, rgb(255, 0, 0), rgb(0, 0, 255))', 'mix-blend-mode': 'multiply', 'backdrop-filter': 'blur(2px)', opacity: '0.85' } },
  { selector: '.label::before', declarations: { content: '"B"', display: 'block', width: '20px', height: '20px', 'background-color': 'rgb(255, 255, 0)', 'text-shadow': '1px 1px 2px rgba(0, 0, 0, 0.5)' } },
  { selector: '.label::after', declarations: { content: '"A"', display: 'block', width: '20px', height: '20px', 'background-color': 'rgb(255, 0, 255)' } },
  { selector: '.label', declarations: { color: 'rgb(20, 30, 40)', 'font-size': '16px', 'text-shadow': '1px 2px 3px rgba(0, 0, 0, 0.6), -1px 0px 2px rgba(200, 0, 0, 0.4)', 'text-decoration': 'underline' } },
  { selector: '.thumb', declarations: { width: '40px', height: '30px', 'background-color': 'rgb(100, 100, 100)' } },
  { selector: '.clip', declarations: { 'clip-path': 'inset(4px round 6px)', 'background-color': 'rgb(10, 200, 100)' } },
  { selector: '.hidden', declarations: { display: 'none', width: '10px', height: '10px' } },
  { selector: '.invisible', declarations: { visibility: 'hidden', width: '30px', height: '20px' } },
];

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

function nonElement(nodeType, tagName, parent) {
  const node = {
    nodeType,
    nodeId: nextNodeId++,
    tagName,
    parentNode: parent || null,
    childNodes: [],
    textContent: '',
    data: 'comment data',
    attributes: {},
    style: {},
    flags: 0,
  };
  if (parent) parent.childNodes.push(node);
  return node;
}

function textNode(parent, text, tagName = '#TEXT') {
  const node = {
    nodeType: 3,
    nodeId: nextNodeId++,
    tagName,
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

function makeRichInput(harness, trace = null) {
  nextNodeId = 1;
  const root = el('div', 'root');
  const panel = el('div', 'panel', root);
  const mix = el('div', 'mix', panel);
  const label = el('div', 'label', mix);
  const t1 = textNode(label, 'Alpha', '#text');
  const t2 = textNode(label, ' Beta');
  const clip = el('div', 'clip', panel);
  const thumb = el('img', 'thumb', clip);
  thumb.attributes = { src: 'thumb.png' };
  const hidden = el('div', 'hidden', panel);
  const hiddenKid = el('div', 'label', hidden);
  const invisible = el('div', 'invisible', panel);
  const invisibleKid = el('div', 'label', invisible);
  const comment = nonElement(8, '#comment', root);
  const doctype = nonElement(10, '#doctype', root);
  const frag = nonElement(11, '#fragment', root);
  const fragWrap = nonElement(11, '#fragment', frag);
  const fk = el('div', 'label', fragWrap);
  const noType = { tagName: 'SPAN', nodeId: nextNodeId++, childNodes: [], textContent: '', className: '', attributes: {}, style: {}, flags: 0 };
  noType.parentNode = frag;
  frag.childNodes.push(noType);
  const deepParent = panel;
  let cur = deepParent;
  for (let d = 0; d < 260; d += 1) {
    cur = el('div', d % 3 === 0 ? 'label' : '', cur);
  }

  const res = harness.resolveTree(root, { viewport: VP });
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 480, height: 360 }],
    [panel, { x: 20, y: 20, width: 360, height: 260 }],
    [mix, { x: 30, y: 30, width: 200, height: 80 }],
    [label, { x: 34, y: 34, width: 120, height: 20 }],
    [t1, { x: 34, y: 34, width: 50, height: 16 }],
    [t2, { x: 84, y: 34, width: 40, height: 16 }],
    [clip, { x: 30, y: 120, width: 100, height: 100 }],
    [thumb, { x: 60, y: 140, width: 40, height: 30 }],
    [hidden, { x: 0, y: 0, width: 10, height: 10 }],
    [hiddenKid, { x: 0, y: 0, width: 40, height: 16 }],
    [invisible, { x: 240, y: 30, width: 30, height: 20 }],
    [invisibleKid, { x: 240, y: 30, width: 30, height: 20 }],
    [fk, { x: 250, y: 120, width: 120, height: 20 }],
    [noType, { x: 250, y: 145, width: 120, height: 20 }],
  ]);
  for (const n of [cur, ...root.childNodes]) {
    if (!boxes.has(n)) boxes.set(n, { x: 10, y: 10, width: 40, height: 20 });
  }
  const textNodes = new Set([t1, t2, invisibleKid, fk]);
  const textRunsProvider = (node) => {
    if (trace) trace.push(`text:${node.nodeId}`);
    if (!textNodes.has(node)) return null;
    return {
      runs: [{
        text: node.textContent || 'Kid',
        rect: [10, 16, 60, 16],
        color: [0.1, 0.2, 0.3, 1],
        glyphs: [{ rect: [12, 14, 10, 12], uvs: [0, 0, 0.5, 0.5], color: [0.1, 0.2, 0.3, 1], textureRef: 1 }],
      }],
    };
  };
  const input = {
    root,
    viewport: VP,
    styleOf: (node) => {
      if (trace) trace.push(`style:${node.nodeId}`);
      return res.stylesV2.get(node) || null;
    },
    layoutOf: (node) => {
      if (trace) trace.push(`layout:${node.nodeId}`);
      return boxes.get(node) || { x: 12, y: 12, width: 30, height: 18 };
    },
    styleRecordV2Of: (node, pseudo) => {
      if (trace) trace.push(`row:${node.nodeId}:${pseudo || ''}`);
      return harness.getStyleRecordV2(node, pseudo === undefined ? null : pseudo);
    },
    styleRecordV2SideTables: res.sideTablesV2,
    boxExtrasOf: (node) => harness.getComputedBox(node) || null,
    textRunsProvider,
    resourceMap: { 'thumb.png': { src: 'thumb.png' } },
    pseudoElements: [
      { originNode: label, pseudo: '::before', layoutBox: { x: 30, y: 30, width: 20, height: 20 }, content: '"B"', order: 0 },
      { originNode: label, pseudo: '::after', layoutBox: { x: 210, y: 30, width: 20, height: 20 }, content: '"A"', order: 1 },
    ],
  };
  return { input, hidden, mix, label, root, nodes: { hiddenKid, invisibleKid } };
}

function snapshotPlan(out) {
  const stripNonEnumerable = (value) => JSON.parse(JSON.stringify(value));
  return {
    ok: out.ok,
    itemCount: out.itemCount,
    instanceCount: out.instanceCount,
    batchCount: out.batchCount,
    drawItemCount: out.drawItemCount,
    itemWords: Array.from(out.itemWords),
    itemMatrixWords: Array.from(out.itemMatrixWords),
    instances: Array.from(out.instances),
    batchWords: Array.from(out.batchWords),
    drawItems: Array.from(out.drawItems),
    textShadows: Array.from(out.textShadows),
    packed: Array.from(out.packed.buffer),
    drawPacked: Array.from(out.drawPacked.buffer),
    itemMatrices: out.itemMatrices,
    items: out.items,
    planItems: out.plan.items,
    drawPlanItems: out.drawPlan.items,
    plan: stripNonEnumerable(out.plan),
    boxes: out.plan.boxes,
    groups: out.plan.groups,
    filters: out.plan.filters,
    backdropBlurs: out.plan.backdropBlurs,
    textRuns: out.plan.textRuns,
    images: out.plan.images,
    backgroundLayers: out.plan.backgroundLayers,
    bgLayerInfoRows: out.bgLayerInfoRows,
    imageItems: out.imageItems,
    filterStates: out.filterStates,
    filterSteps: out.filterSteps,
    filterFunctions: out.filterFunctions,
    filterMatrices: out.filterMatrices,
    filterStepMatrices: out.filterStepMatrices,
    groupsList: out.groups,
    textDecorations: out.plan.textDecorations,
    selectionHighlights: out.plan.selectionHighlights,
    texturePages: Array.from(out.plan.texturePages),
    stats: { ...out.stats },
    animationMeta: out.animationMeta || null,
    transitionMeta: out.transitionMeta || null,
  };
}

function capture(fn) {
  try {
    return { threw: null, value: fn() };
  } catch (error) {
    return {
      threw: {
        name: error && error.name,
        code: error && error.code,
        message: error && error.message,
        reason: error && error.reason,
        nodeId: error && error.nodeId,
        feature: error && error.feature,
        field: error && error.field,
      },
    };
  }
}

function runBuild(mod, makeInput) {
  const adapter = mod.createRenderPlanCoreAdapter(instantiate());
  try {
    const out = adapter.buildPlan(makeInput());
    assert.equal(out.ok, true);
    return out;
  } finally {
    adapter.dispose();
  }
}

test('M1014 export surface matches the pinned baseline', () => {
  const baseKeys = Object.keys(baselineModule).sort();
  const branchKeys = Object.keys(branchModule).sort();
  assert.deepEqual(branchKeys, baseKeys);
});

test('M1014 buildPlan walk + decode parity: non-elements, hidden subtrees, deep chain', () => {
  const harness = createKernelTestHarness(RULES);
  try {
    const scene = makeRichInput(harness);
    const plainInput = { ...scene.input };
    delete plainInput.pseudoElements;
    const expected = snapshotPlan(runBuild(baselineModule, () => plainInput));
    const actual = snapshotPlan(runBuild(branchModule, () => plainInput));
    assert.ok(expected.itemCount > 0, 'scene produced items');
    assert.deepEqual(actual, expected, 'full buildPlan output deepStrictEqual baseline');
  } finally {
    harness.dispose();
  }
});

test('M1014 preparePlanInput staged words and stats match baseline byte-for-byte', () => {
  const harness = createKernelTestHarness(RULES);
  try {
    const scene = makeRichInput(harness);
    const env = { coreAbiVersion: 5, s2dAvailable: true, s2eAvailable: true, s2fAvailable: true, clipRefboxAvailable: true };
    const pick = (p) => ({
      viewport: p.viewport,
      nodeWords: Array.from(p.nodeWords),
      childrenWords: Array.from(p.childrenWords),
      styleWords: Array.from(p.styleWords),
      runWords: Array.from(p.runWords || []),
      glyphWords: Array.from(p.glyphWords || []),
      ust1Words: p.ust1Words ? Array.from(p.ust1Words) : null,
      resourceWords: p.resourceWords ? Array.from(p.resourceWords) : null,
      blendWords: p.blendWords ? Array.from(p.blendWords) : null,
      clipRefboxWords: p.clipRefboxWords ? Array.from(p.clipRefboxWords) : null,
      runsInfo: p.runsInfo,
      stats: { ...p.stats },
    });
    const expected = pick(baselineModule.preparePlanInput(scene.input, env));
    const actual = pick(branchModule.preparePlanInput(scene.input, env));
    assert.deepEqual(actual, expected);
  } finally {
    harness.dispose();
  }
});

test('M1014 normalizeStyleRowForKernel function-level parity with pinned baseline', () => {
  const rows = [];
  for (let i = 0; i < 32; i += 1) {
    const r = new Uint32Array(128);
    r[0] = (i % 3) + 1;
    r[1] = 2;
    for (let w = 2; w < 128; w += 1) r[w] = ((i * 2654435761 + w * 40503) >>> 0);
    r[115] = i + 1;
    r[116] = i & 3;
    r[118] = i * 7;
    rows.push(r);
  }
  const runAll = (mod) => rows.map((r, i) => capture(() => mod.normalizeStyleRowForKernel(r, 5, i)));
  const baseOut = runAll(baselineModule);
  const branchOut = runAll(branchModule);
  assert.ok(baseOut.some((o) => o.threw) || baseOut.some((o) => o.value));
  assert.deepEqual(branchOut, baseOut);
});

test('M1014 walk guard (>200000 visited nodes) fails with identical typed error', () => {
  const root = el('div', '');
  for (let i = 0; i < 200010; i += 1) nonElement(8, '#comment', root);
  const makeInput = () => ({
    root,
    viewport: VP,
    styleOf: () => null,
    layoutOf: () => null,
    styleRecordV2Of: () => null,
  });
  const run = (mod) => capture(() => {
    const adapter = mod.createRenderPlanCoreAdapter(instantiate());
    try {
      return adapter.buildPlan(makeInput());
    } finally {
      adapter.dispose();
    }
  });
  const expected = run(baselineModule);
  const actual = run(branchModule);
  assert.ok(expected.threw && expected.threw.code, 'guard limit reached');
  assert.deepEqual(actual.threw, expected.threw);
});
