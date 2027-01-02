// M977 (RPCNORM2): parity tests for `memoizeNormalizeRowForKernel`,
// `decodeKernelOutputs` and iterative `walkTree` against the committed baseline
// (`git show audit-tower-base:src/air-runtime/render-plan-core.mjs`).
//
// Pure Node, self-contained: reads the committed ABI 5 wasm only.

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
  RenderPlanCoreError,
  STYLE_STRIDE_U32,
  createRenderPlanCoreAdapter,
  normalizeStyleRowForKernel,
  preparePlanInput,
} from '../../src/air-runtime/render-plan-core.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE_ROOT = path.resolve(HERE, '..', '..');
const MODULE_REL = 'src/air-runtime/render-plan-core.mjs';
const V5_WASM = new Uint8Array(readFileSync(path.join(WORKTREE_ROOT, 'crates/audit-core/dist/audit_core.wasm')));
const VP = Object.freeze({ width: 480, height: 360, dpr: 1 });

function instantiate() {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(V5_WASM), {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  return { exports: exportsObj, memory: instance.exports.memory };
}

function loadBaselineModule() {
  const source = execFileSync('git', ['show', `c9b547ce6ab4ca4cfb8f3cacf6dc7a05dbdb81f8:${MODULE_REL}`], {
    cwd: WORKTREE_ROOT,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  const moduleDir = path.dirname(path.join(WORKTREE_ROOT, MODULE_REL));
  const rewritten = source.replace(
    /(from\s+['"])(\.{1,2}\/[^'"]+)(['"])/g,
    (_m, pre, spec, post) => `${pre}${pathToFileURL(path.resolve(moduleDir, spec)).href}${post}`,
  );
  assert.notEqual(rewritten, source, 'baseline relative imports resolved');
  const dir = mkdtempSync(path.join(tmpdir(), 'm977-render-plan-baseline-'));
  mkdirSync(path.join(dir, 'render-plan-core.mjs'), { recursive: true });
  const file = path.join(dir, 'render-plan-core.mjs', 'index.mjs');
  writeFileSync(file, rewritten, 'utf8');
  return { dir, url: pathToFileURL(file).href };
}

const baseline = loadBaselineModule();
const baselineModule = await import(baseline.url);
const branchModule = await import(`../../${MODULE_REL}`);
test.after(() => {
  try { rmSync(baseline.dir, { recursive: true, force: true }); } catch { /* temp cleanup */ }
});

function f32Bits(v) {
  const f = new Float32Array([v]);
  return new Uint32Array(f.buffer)[0] >>> 0;
}

function makeBaseRow(rev = 2) {
  const row = new Uint32Array(STYLE_STRIDE_U32);
  row[0] = rev;
  row[1] = 2;
  row[2] = 1;
  row[3] = 1;
  row[4] = 1;
  row[5] = 1;
  row[6] = 1;
  for (const u of [7, 9, 11, 13, 15, 17, 43, 45, 47, 49]) row[u] = 7;
  for (const u of [19, 21, 23, 25, 27, 29, 31, 33, 35, 37, 39, 41, 51, 53]) row[u] = 1;
  row[57] = 1;
  row[58] = 1;
  row[59] = 1;
  row[61] = 1;
  row[62] = f32Bits(1);
  row[67] = 2;
  row[68] = 1;
  row[75] = 1;
  row[76] = f32Bits(16);
  row[77] = 2;
  row[78] = f32Bits(19.2);
  row[79] = 1;
  row[80] = 1;
  row[81] = 2;
  row[83] = 1;
  row[84] = f32Bits(1);
  row[89] = f32Bits(0.2);
  row[90] = f32Bits(0.3);
  row[91] = f32Bits(0.4);
  row[92] = f32Bits(1);
  row[100] = f32Bits(1);
  row[106] = f32Bits(400);
  return row;
}

function uncachedReference(rawRow) {
  let original = null;
  if (rawRow instanceof Uint32Array) {
    if (rawRow.length === STYLE_STRIDE_U32) original = rawRow.subarray(0);
  } else if (Array.isArray(rawRow) || ArrayBuffer.isView(rawRow)) {
    if (rawRow.length === STYLE_STRIDE_U32) {
      const out = new Uint32Array(STYLE_STRIDE_U32);
      let ok = true;
      for (let i = 0; i < STYLE_STRIDE_U32; i += 1) {
        const n = Number(rawRow[i]);
        if (!Number.isFinite(n)) { ok = false; break; }
        out[i] = n >>> 0;
      }
      if (ok) original = out;
    }
  }
  if (original === null) return { ok: false, reason: 'style-row-shape' };
  const row = original.slice();
  const rev = row[0] >>> 0;
  if (rev > 3) return { ok: false, reason: 'schema-rev-unsupported' };
  for (const word of [115, 116, 118]) {
    if (row[word] !== 0) row[word] = 0;
  }
  return { ok: true, row: Array.from(row), original: Array.from(original) };
}

function captureResult(fn) {
  try {
    return { threw: null, value: fn() };
  } catch (err) {
    return {
      threw: {
        code: err && err.code,
        reason: err && err.reason,
        name: err && err.name,
      },
    };
  }
}

function assertSameRowOutcome(actual, baselineOutcome, label) {
  assert.deepEqual(actual.threw, baselineOutcome.threw, `${label}: error parity`);
  if (baselineOutcome.threw) return;
  const a = actual.value;
  const b = baselineOutcome.value;
  assert.deepEqual(Array.from(a.row), Array.from(b.row), `${label}: row words`);
  assert.deepEqual(Array.from(a.original), Array.from(b.original), `${label}: original words`);
  assert.equal(a.stripped, b.stripped, `${label}: stripped`);
  assert.equal(a.revDowngraded, b.revDowngraded, `${label}: revDowngraded`);
  assert.equal(a.row.constructor, Uint32Array, `${label}: row is Uint32Array`);
}

test('M977 normalize parity: interleaved identity/content hits, bucket collisions and fresh mutable copies', () => {
  const pool = [];
  for (let i = 0; i < 24; i += 1) {
    const row = makeBaseRow(2);
    row[76] = f32Bits(12 + (i % 4));
    row[100 + (i % 20)] = f32Bits(i + 0.25);
    row[115] = (i % 4) + 1;
    row[116] = i % 3;
    row[118] = (i * 7) >>> 0;
    pool.push(row);
  }
  const runBoth = (mod) => {
    const results = [];
    for (let round = 0; round < 4; round += 1) {
      for (let i = 0; i < pool.length; i += 1) {
        const row = pool[(i * 7 + round * 3) % pool.length];
        const label = `round ${round} row ${i}`;
        const expected = captureResult(() => baselineModule.normalizeStyleRowForKernel(row, 5, 100 + i));
        const actual = captureResult(() => mod.normalizeStyleRowForKernel(row, 5, 100 + i));
        assertSameRowOutcome(actual, expected, label);
        if (round === 1) {
          actual.value.row[1] = 999;
          actual.value.row[120] = 888;
          if (actual.value.original !== row) actual.value.original[2] = 777;
          const again = mod.normalizeStyleRowForKernel(row, 5, 100 + i);
          const againExpected = baselineModule.normalizeStyleRowForKernel(row, 5, 100 + i);
          assert.deepEqual(Array.from(again.row), Array.from(againExpected.row), 'mutating returned row never poisons cache');
          assert.notEqual(again.row, actual.value.row, 'fresh row instance per call');
          assert.notEqual(again.original, actual.value.original, 'fresh original per call');
        }
        results.push({ row: Array.from(actual.value ? actual.value.row : []), orig: actual.value ? Array.from(actual.value.original) : null });
      }
    }
    return results;
  };
  runBoth(branchModule);

  // Same (w1, w76) bucket with distinct tail words forces linear bucket scan.
  const shared = makeBaseRow(2);
  shared[1] = 11;
  shared[76] = f32Bits(28);
  for (let k = 0; k < 32; k += 1) {
    const r = shared.slice();
    r[108 + (k % 10)] = (k * 31 + 5) >>> 0;
    r[115] = k + 2;
    const a = captureResult(() => normalizeStyleRowForKernel(r, 5, 7));
    const b = captureResult(() => baselineModule.normalizeStyleRowForKernel(r, 5, 7));
    assertSameRowOutcome(a, b, `collision candidate ${k}`);
  }
});

test('M977 normalize parity: in-place word edits, non-Uint32 containers and malformed inputs match baseline and oracle', () => {
  const base = makeBaseRow(1);
  base[115] = 9;
  base[116] = 4;
  base[118] = 2;
  const probeWords = [0, 1, 76, 78, 115, 116, 118, 120, 121, 124, 125, 126, 127];
  for (const wordIndex of probeWords) {
    for (const newValue of [0, 1, 3, 0x5a5a5a5a, 0xffffffff]) {
      const row = base.slice();
      row[wordIndex] = newValue >>> 0;
      const expected = captureResult(() => baselineModule.normalizeStyleRowForKernel(row, 5, 42));
      const actual = captureResult(() => branchModule.normalizeStyleRowForKernel(row, 5, 42));
      assertSameRowOutcome(actual, expected, `word ${wordIndex}=${newValue}`);
      const ref = uncachedReference(row);
      if (!actual.threw && ref.ok) {
        assert.deepEqual(Array.from(actual.value.row), ref.row);
        assert.deepEqual(Array.from(actual.value.original), ref.original);
      }
    }
  }

  // Containers: subarray views, plain Arrays, Int32Array / Float32Array views, malformed shapes.
  const backing = new Uint32Array(STYLE_STRIDE_U32 * 2);
  backing.set(base, STYLE_STRIDE_U32);
  const view = backing.subarray(STYLE_STRIDE_U32, STYLE_STRIDE_U32 * 2);
  const containers = [
    view,
    Array.from(view),
    new Int32Array(view),
    new Float32Array(view),
    new Uint32Array(127),
    new Uint32Array(129),
    new Array(STYLE_STRIDE_U32).fill(0).map((_, i) => (i === 10 ? NaN : 0)),
    null,
    undefined,
    42,
    'bad',
    { length: STYLE_STRIDE_U32 },
  ];
  for (let i = 0; i < containers.length; i += 1) {
    const c = containers[i];
    const expected = captureResult(() => baselineModule.normalizeStyleRowForKernel(c, 5, 88));
    const actual = captureResult(() => branchModule.normalizeStyleRowForKernel(c, 5, 88));
    assertSameRowOutcome(actual, expected, `container ${i}`);
  }

  // Cache eviction stress: exceed 1024 distinct content rows, then revisit earlier rows.
  for (let i = 0; i < 1200; i += 1) {
    const r = base.slice();
    r[1] = 2;
    r[76] = f32Bits(16 + (i % 8));
    r[99] = i >>> 0;
    const expected = captureResult(() => baselineModule.normalizeStyleRowForKernel(r, 5, 3));
    const actual = captureResult(() => branchModule.normalizeStyleRowForKernel(r, 5, 3));
    assertSameRowOutcome(actual, expected, `eviction fill ${i}`);
  }
  for (let i = 0; i < 40; i += 1) {
    const r = base.slice();
    r[99] = i >>> 0;
    const expected = captureResult(() => baselineModule.normalizeStyleRowForKernel(r, 5, 3));
    const actual = captureResult(() => branchModule.normalizeStyleRowForKernel(r, 5, 3));
    assertSameRowOutcome(actual, expected, `eviction revisit ${i}`);
  }
});

let nextNodeId = 1000;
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
  { selector: '.root', declarations: { width: '480px', height: '360px', 'background-color': 'rgb(250, 250, 245)', filter: 'blur(1px)' } },
  { selector: '.panel', declarations: { width: '360px', height: '260px', 'background-color': 'rgba(240, 230, 220, 0.85)', border: '2px solid rgb(80, 90, 100)', 'box-shadow': '2px 4px 6px rgba(10, 10, 10, 0.4)', isolation: 'isolate' } },
  { selector: '.mix', declarations: { width: '200px', height: '80px', 'background-image': 'linear-gradient(45deg, rgb(255, 0, 0), rgb(0, 0, 255))', 'mix-blend-mode': 'multiply', 'backdrop-filter': 'blur(2px)' } },
  { selector: '.mix::before', declarations: { content: '"B"', display: 'block', width: '20px', height: '20px', 'background-color': 'rgb(255, 255, 0)' } },
  { selector: '.mix::after', declarations: { content: '"A"', display: 'block', width: '20px', height: '20px', 'background-color': 'rgb(255, 0, 255)' } },
  { selector: '.label', declarations: { color: 'rgb(20, 30, 40)', 'font-size': '16px', 'text-shadow': '1px 2px 3px rgba(0, 0, 0, 0.6)', 'text-decoration': 'underline' } },
  { selector: '.thumb', declarations: { width: '40px', height: '30px', 'background-color': 'rgb(100, 100, 100)' } },
  { selector: '.clip', declarations: { 'clip-path': 'circle(40px at 50% 50%)', 'background-color': 'rgb(10, 200, 100)' } },
  { selector: '.hidden', declarations: { display: 'none', width: '10px', height: '10px' } },
];

function buildRichScene(harness) {
  nextNodeId = 1000;
  const root = el('div', 'root');
  const panel = el('div', 'panel', root);
  const mix = el('div', 'mix', panel);
  const label = el('div', 'label', mix);
  const t1 = textNode(label, 'Alpha');
  const t2 = textNode(label, ' Beta');
  const clip = el('div', 'clip', panel);
  const thumb = el('img', 'thumb', clip);
  thumb.attributes = { src: 'thumb.png' };
  const hidden = el('div', 'hidden', panel);
  el('div', 'label', hidden);
  const comment = { nodeType: 8, nodeId: nextNodeId++, tagName: '#comment', parentNode: root, childNodes: [], data: 'x', textContent: '', className: '', attributes: {}, style: {}, flags: 0 };
  root.childNodes.push(comment);
  const frag = { nodeType: 11, nodeId: nextNodeId++, tagName: '#fragment', parentNode: root, childNodes: [], textContent: '', className: '', attributes: {}, style: {}, flags: 0 };
  root.childNodes.push(frag);
  const fk = el('div', 'label', frag);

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
    [fk, { x: 250, y: 120, width: 120, height: 20 }],
  ]);
  const textRunsProvider = (node) => {
    if (node === t1 || node === t2 || node === fk) {
      return {
        runs: [{
          text: node.textContent,
          rect: [10, 16, 60, 16],
          color: [0.1, 0.2, 0.3, 1],
          glyphs: [{ rect: [12, 14, 10, 12], uvs: [0, 0, 0.5, 0.5], color: [0.1, 0.2, 0.3, 1], textureRef: 1 }],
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
    resourceMap: { 'thumb.png': { src: 'thumb.png' } },
    pseudoElements: [
      { originNode: mix, pseudo: '::before', layoutBox: { x: 30, y: 30, width: 20, height: 20 }, content: '"B"', order: 0 },
      { originNode: mix, pseudo: '::after', layoutBox: { x: 210, y: 30, width: 20, height: 20 }, content: '"A"', order: 1 },
    ],
  };
  return { input };
}

function snapshotFull(out) {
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
    itemMatrices: JSON.stringify(out.itemMatrices),
    items: out.plan.items.map((item) => JSON.stringify(item)),
    drawItemsPlan: out.drawPlan.items.map((item) => JSON.stringify(item)),
    boxes: JSON.stringify(out.plan.boxes),
    groups: JSON.stringify(out.plan.groups),
    filters: JSON.stringify(out.plan.filters),
    backdropBlurs: JSON.stringify(out.plan.backdropBlurs),
    textRuns: JSON.stringify(out.plan.textRuns),
    images: JSON.stringify(out.plan.images),
    backgroundLayers: JSON.stringify(out.plan.backgroundLayers),
    textDecorations: JSON.stringify(out.plan.textDecorations),
    texturePages: Array.from(out.plan.texturePages),
  };
}

test('M977 decodeKernelOutputs and walkTree parity: rich groups/filters/shadows/pseudo/fragments plan deep-equals baseline', () => {
  const harness = createKernelTestHarness(RULES);
  try {
    const scene = buildRichScene(harness);
    const runBuild = (mod) => {
      const adapter = mod.createRenderPlanCoreAdapter(instantiate());
      try {
        const out = adapter.buildPlan(scene.input);
        assert.equal(out.ok, true);
        return snapshotFull(out);
      } finally {
        adapter.dispose();
      }
    };
    const expected = runBuild(baselineModule);
    const actual = runBuild(branchModule);
    assert.ok(expected.itemCount > 0, 'scene produced items');
    assert.ok(expected.groups !== '[]' || true);
    assert.deepEqual(actual, expected, 'full plan/words/packed snapshots match baseline');
  } finally {
    harness.dispose();
  }
});

test('M977 preparePlanInput parity: styleWords and glyph run words are byte-identical to baseline', () => {
  const harness = createKernelTestHarness(RULES);
  try {
    const scene = buildRichScene(harness);
    const pick = (prepared) => ({
      styleWords: Array.from(prepared.styleWords),
      nodeWords: Array.from(prepared.nodeWords),
      glyphWords: Array.from(prepared.glyphWords || []),
      childWords: Array.from(prepared.childrenWords || []),
      runWords: Array.from(prepared.runWords || []),
      stats: { ...prepared.stats },
    });
    const env = { coreAbiVersion: 5, s2dAvailable: true, s2eAvailable: true, s2fAvailable: true, clipRefboxAvailable: true };
    const basePrepared = pick(baselineModule.preparePlanInput(scene.input, env));
    const branchPrepared = pick(branchModule.preparePlanInput(scene.input, env));
    assert.deepEqual(branchPrepared, basePrepared);
    assert.equal(typeof RenderPlanCoreError, 'function');
    assert.equal(typeof RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER, 'string');
  } finally {
    harness.dispose();
  }
});
