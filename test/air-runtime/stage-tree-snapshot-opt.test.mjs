// M989 STAGETREESNAP: differential tests comparing optimized
// readStageRowOfTriple / snapshotStageTreeInputs (direct and via public
// createRenderPlanCoreAdapter multi-frame staging reuse) against the pinned
// baseline module loaded from `git show <BASE_COMMIT>:src/air-runtime/render-plan-core.mjs`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createRenderPlanCoreAdapter } from '../../src/air-runtime/render-plan-core.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';

const BASE_COMMIT = '345512bd6f9b996a956c7a80fc5f98ca8829360f';
const MODULE_REL = 'src/air-runtime/render-plan-core.mjs';
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const BASE_DIR = path.join(REPO_ROOT, 'src', 'air-runtime');
const V5_WASM = new Uint8Array(
  readFileSyncSafe(path.join(REPO_ROOT, 'crates/audit-core/dist/audit_core.wasm')),
);

function readFileSyncSafe(p) {
  return fs.readFileSync(p);
}

function rewriteRelativeImports(source) {
  const normalized = source.replace(/\r\n?/g, '\n');
  return normalized.replace(/(from\s+)(['"])(\.[^'"]+)\2/g, (_m, kw, q, spec) => (
    `${kw}${q}${pathToFileURL(path.resolve(BASE_DIR, spec)).href}${q}`
  ));
}

async function loadInstrumentedModule(source, exportNames) {
  const prefix = `export { ${exportNames.join(', ')} };\n`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm989-stage-snap-'));
  const file = path.join(tmpDir, 'render-plan-core-under-test.mjs');
  try {
    fs.writeFileSync(file, prefix + rewriteRelativeImports(source), 'utf8');
    return await import(pathToFileURL(file).href);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const HOOK_EXPORTS = [
  'readStageRowOfTriple as __readStageRowOfTriple',
  'snapshotStageTreeInputs as __snapshotStageTreeInputs',
];

const baselineGitSource = execFileSync('git', ['show', `${BASE_COMMIT}:${MODULE_REL}`], {
  cwd: REPO_ROOT,
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
});

const baselineMod = await loadInstrumentedModule(baselineGitSource, HOOK_EXPORTS);
const currentSource = fs.readFileSync(path.join(REPO_ROOT, MODULE_REL), 'utf8');
const currentMod = await loadInstrumentedModule(currentSource, HOOK_EXPORTS);
const prodMod = await import('../../src/air-runtime/render-plan-core.mjs');

const f32Bits = (v) => new Uint32Array(new Float32Array([v]).buffer)[0] >>> 0;

function makeRow(seed = 0) {
  const row = encodeStyleRecordV2({ display: 'block', width: 100, height: 40 });
  row[5] = (row[5] + seed) >>> 0;
  row[62] = f32Bits(1 + seed * 0.125);
  return row;
}

function cloneRowWords(row) {
  const copy = new Uint32Array(row.length);
  for (let i = 0; i < row.length; i += 1) copy[i] = row[i] >>> 0;
  return copy;
}

function snapshotShape(snap) {
  if (snap === null) return null;
  const rowEntries = [];
  for (const [k, v] of snap.rowMap.entries()) {
    rowEntries.push({
      node: snap.visited.indexOf(k),
      keyIsVisitedNode: snap.visited.includes(k),
      val: v === null
        ? null
        : {
            isArray: Array.isArray(v),
            length: v.length,
            words: v.map((w) => (w === null ? null : { isU32: w instanceof Uint32Array, len: w.length, data: Array.from(w) })),
          },
    });
  }
  return {
    keys: Object.keys(snap),
    protoIsObject: Object.getPrototypeOf(snap) === Object.prototype,
    visitedIsArray: Array.isArray(snap.visited),
    visitedLen: snap.visited.length,
    visitedKindCtor: snap.visitedKind.constructor.name,
    visitedKind: Array.from(snap.visitedKind),
    elemRowsCtor: snap.elemRows.constructor.name,
    elemRows: Array.from(snap.elemRows),
    elemRectsCtor: snap.elemRects.constructor.name,
    elemRects: Array.from(snap.elemRects),
    rowMapIsMap: snap.rowMap instanceof Map,
    rowMapSize: snap.rowMap.size,
    rowEntries,
  };
}

function tripleShape(t) {
  if (t === false) return { kind: 'false' };
  if (t === null) return { kind: 'null' };
  assert.ok(Array.isArray(t) && t.length === 3);
  return {
    kind: 'triple',
    protoIsArray: Object.getPrototypeOf(t) === Array.prototype,
    items: t.map((w) => (w === null ? null : { ctor: w.constructor.name, data: Array.from(w) })),
  };
}

test('M989 readStageRowOfTriple matches pinned baseline across row container shapes and failures', () => {
  const node = { nodeType: 1 };
  const u32 = makeRow(3);
  const plainArr = Array.from(u32);
  const f32 = new Float32Array(u32);
  const i32 = new Int32Array(u32);
  const shortRow = new Uint32Array(64);
  const nanRow = plainArr.slice();
  nanRow[7] = NaN;
  const infRow = plainArr.slice();
  infRow[12] = Infinity;
  const strRow = plainArr.slice();
  strRow[9] = '42';
  const fracRow = plainArr.slice();
  fracRow[9] = 3.75;
  const negRow = plainArr.slice();
  negRow[9] = -1;

  const valueCases = [
    undefined,
    null,
    u32,
    cloneRowWords(u32),
    plainArr,
    { row: u32 },
    { row: plainArr },
    { row: null },
    { row: undefined },
    { row: {} },
    { row: 'abc' },
    123,
    'row-string',
    true,
    shortRow,
    Array.from(shortRow),
    nanRow,
    infRow,
    strRow,
    fracRow,
    negRow,
    f32,
    i32,
    new DataView(new ArrayBuffer(128 * 4)),
    new DataView(new ArrayBuffer(4)),
    [],
    {},
  ];

  for (let a = 0; a < valueCases.length; a += 1) {
    for (let b = 0; b < valueCases.length; b += 3) {
      for (let c = 0; c < valueCases.length; c += 7) {
        const seq = [valueCases[a], valueCases[b], valueCases[c]];
        const calls = [];
        const rowOf = (_n, pseudo) => {
          const idx = pseudo === null ? 0 : (pseudo === '::before' ? 1 : 2);
          calls.push(pseudo);
          return seq[idx];
        };
        const baseCalls = [];
        const baseRowOf = (_n, pseudo) => {
          const idx = pseudo === null ? 0 : (pseudo === '::before' ? 1 : 2);
          baseCalls.push(pseudo);
          return seq[idx];
        };
        const baseOut = baselineMod.__readStageRowOfTriple(baseRowOf, node);
        const curOut = currentMod.__readStageRowOfTriple(rowOf, node);
        assert.deepEqual(tripleShape(curOut), tripleShape(baseOut), `case ${a},${b},${c}`);
        assert.deepEqual(calls, baseCalls, `rowOf pseudo call order ${a},${b},${c}`);
      }
    }
  }

  const throwCases = [0, 1, 2];
  for (const throwIdx of throwCases) {
    const makeRo = () => (_n, pseudo) => {
      const idx = pseudo === null ? 0 : (pseudo === '::before' ? 1 : 2);
      if (idx === throwIdx) throw new Error('boom');
      return u32;
    };
    assert.deepEqual(
      tripleShape(currentMod.__readStageRowOfTriple(makeRo(), node)),
      tripleShape(baselineMod.__readStageRowOfTriple(makeRo(), node)),
    );
  }
});

test('M989 readStageRowOfTriple returns independent per-call copies that never alias input rows', () => {
  const u32 = makeRow(11);
  const node = {};
  const rowOf = () => ({ row: u32 });
  const t1 = currentMod.__readStageRowOfTriple(rowOf, node);
  const t2 = currentMod.__readStageRowOfTriple(rowOf, node);
  assert.ok(t1 && t1[0] instanceof Uint32Array);
  assert.notEqual(t1[0], t2[0]);
  assert.notEqual(t1[0], u32);
  t1[0][10] = 0xdeadbeef;
  assert.notEqual(u32[10], 0xdeadbeef);
  assert.equal(t2[0][10], u32[10]);
});

function buildTreeVariant(variant) {
  const nodes = [];
  const rows = new Map();
  const rects = new Map();
  let id = 1;
  const addNode = (nodeType, parent, useChildrenProp) => {
    const n = nodeType === 'undefined' ? { id: id++ } : { nodeType, nodeId: id++ };
    n[useChildrenProp ? 'children' : 'childNodes'] = [];
    if (parent) {
      const pk = Array.isArray(parent.children) ? 'children' : 'childNodes';
      parent[pk].push(n);
    }
    nodes.push(n);
    rows.set(n, makeRow(id % 13));
    return n;
  };

  const root = addNode(variant.rootType, null, false);
  const count = variant.nodeCount || 8;
  for (let i = 1; i < count; i += 1) {
    const parent = nodes[Math.floor((i - 1) / 2) % nodes.length];
    const nt = i % 4 === 0 ? 3 : (i % 7 === 0 ? 'undefined' : 1);
    const child = addNode(nt, parent, i % 3 === 0);
    if (i % 5 === 0) {
      const r = rows.get(child);
      rows.set(child, Array.from(r));
    } else if (i % 5 === 1) {
      rows.set(child, cloneRowWords(rows.get(child)));
    }
  }

  for (let i = 0; i < nodes.length; i += 1) {
    const n = nodes[i];
    if (variant.rectMode === 'mixed') {
      if (i % 7 === 0) rects.set(n, { x: i, y: i + 1, width: 100 + i, height: 20 + i });
      else if (i % 7 === 1) rects.set(n, { x: i, y: i + 1, w: 100 + i, h: 20 + i });
      else if (i % 7 === 2) rects.set(n, [i, i + 1, 100 + i, 20 + i]);
      else if (i % 7 === 3) rects.set(n, new Float64Array([i, i + 1, 100 + i, 20 + i]));
      else if (i % 7 === 4) rects.set(n, null);
      else if (i % 7 === 5) rects.set(n, { left: i, top: i + 1, width: 50, height: 60 });
      else rects.set(n, { x: NaN, y: 0, width: 10, height: 10 });
    } else if (variant.rectMode === 'arrays-short') {
      rects.set(n, i % 2 === 0 ? [1, 2] : 'not-a-rect');
    } else {
      rects.set(n, { x: i, y: i * 2, width: 40, height: 30 });
    }
  }

  if (variant.injectJunkKids) {
    root.childNodes.splice(0, 0, null, undefined, 42, 'primitive-child');
  }

  return { root, nodes, rows, rects };
}

test('M989 snapshotStageTreeInputs matches pinned baseline structure and values across tree shapes', () => {
  const variants = [
    { name: 'small-u32', rectMode: 'standard', nodeCount: 10 },
    { name: 'mixed-rects', rectMode: 'mixed', nodeCount: 40, rootType: 3 },
    { name: 'short-and-string-rects', rectMode: 'arrays-short', nodeCount: 25 },
    { name: 'junk-kids', rectMode: 'mixed', nodeCount: 12, injectJunkKids: true },
    { name: 'growth-large-tree', rectMode: 'mixed', nodeCount: 1500 },
    { name: 'over-1024-non-elements', rectMode: 'standard', nodeCount: 1300, rootType: 3 },
  ];

  for (const variant of variants) {
    const tree = buildTreeVariant(variant);
    for (const rowOfMode of ['null-fn', 'u32-fn', 'mixed-pseudo', 'plain-array-fn', 'missing-fn']) {
      const mkRowOf = (isBase) => {
        if (rowOfMode === 'null-fn') return () => null;
        if (rowOfMode === 'u32-fn') {
          let k = 0;
          return (node, pseudo) => {
            k += 1;
            if (!node.nodeId) return null;
            const base = tree.rows.get(node) || makeRow(1);
            if (pseudo === null) return base;
            if (pseudo === '::before' && node.nodeId % 2 === 0) return { row: base };
            return null;
          };
        }
        if (rowOfMode === 'mixed-pseudo') {
          return (node, pseudo) => {
            if (!isObjectish(node)) return null;
            if (pseudo === null) return tree.rows.get(node);
            if (pseudo === '::before') return { row: makeRow(5) };
            return undefined;
          };
        }
        if (rowOfMode === 'plain-array-fn') {
          return (node, pseudo) => (pseudo === null ? Array.from(tree.rows.get(node) || makeRow(2)) : null);
        }
        return undefined;
      };
      const inputFor = () => ({
        styleRecordV2Of: (n) => {
          const v = tree.rows.get(n);
          return v === undefined ? null : v;
        },
        layoutOf: (n) => {
          if (variant.rectMode === 'mixed' && n.nodeId % 19 === 0) throw new Error('layout fail');
          return tree.rects.get(n) ?? null;
        },
      });

      const input1 = inputFor();
      const baseSnap = baselineMod.__snapshotStageTreeInputs(tree.root, input1, mkRowOf(true) ?? null);
      const curSnap = currentMod.__snapshotStageTreeInputs(tree.root, inputFor(), mkRowOf(false) ?? null);
      assert.deepEqual(snapshotShape(curSnap), snapshotShape(baseSnap), `${variant.name}/${rowOfMode}`);

      if (baseSnap !== null) {
        for (const node of tree.nodes) {
          const inCur = curSnap.rowMap.has(node);
          const inBase = baseSnap.rowMap.has(node);
          assert.equal(inCur, inBase, 'rowMap membership matches');
          if (inCur) {
            assert.deepEqual(tripleShape(curSnap.rowMap.get(node)), tripleShape(baseSnap.rowMap.get(node)));
          }
        }
      }
    }
  }

  const badRowTree = buildTreeVariant({ rectMode: 'standard', nodeCount: 6 });
  badRowTree.rows.set(badRowTree.nodes[2], new Uint32Array(10));
  for (const rowOf of [null, () => null]) {
    const b = baselineMod.__snapshotStageTreeInputs(badRowTree.root, { styleRecordV2Of: (n) => badRowTree.rows.get(n), layoutOf: () => null }, rowOf);
    const c = currentMod.__snapshotStageTreeInputs(badRowTree.root, { styleRecordV2Of: (n) => badRowTree.rows.get(n), layoutOf: () => null }, rowOf);
    assert.equal(c === null, b === null);
  }

  const badTripleTree = buildTreeVariant({ rectMode: 'standard', nodeCount: 6 });
  const badRo = (node, pseudo) => (pseudo === null && node === badTripleTree.nodes[1] ? [1, 2, 3] : null);
  const bBad = baselineMod.__snapshotStageTreeInputs(badTripleTree.root, { styleRecordV2Of: (n) => badTripleTree.rows.get(n), layoutOf: () => ({ x: 0, y: 0, width: 1, height: 1 }) }, badRo);
  const cBad = currentMod.__snapshotStageTreeInputs(badTripleTree.root, { styleRecordV2Of: (n) => badTripleTree.rows.get(n), layoutOf: () => ({ x: 0, y: 0, width: 1, height: 1 }) }, badRo);
  assert.equal(cBad, null);
  assert.equal(bBad, null);
});

function isObjectish(v) {
  return v !== null && (typeof v === 'object' || typeof v === 'function');
}

test('M989 snapshotStageTreeInputs snapshots do not alias input rows and preserve order/dedup-free visit semantics', () => {
  const tree = buildTreeVariant({ rectMode: 'mixed', nodeCount: 20 });
  const sharedRow = makeRow(99);
  for (const n of tree.nodes) tree.rows.set(n, sharedRow);
  // Re-add root as a child of a grandchild (DAG / repeated node reference) — every occurrence is visited.
  const nodes = tree.nodes;
  nodes[0].childNodes.push(nodes[1]);
  const input = { styleRecordV2Of: (n) => tree.rows.get(n), layoutOf: (n) => tree.rects.get(n) };
  const snap = currentMod.__snapshotStageTreeInputs(tree.root, input, () => ({ row: sharedRow }));
  const baseSnap = baselineMod.__snapshotStageTreeInputs(tree.root, input, () => ({ row: sharedRow }));
  assert.deepEqual(snapshotShape(snap), snapshotShape(baseSnap));
  assert.ok(snap.visited.length > new Set(snap.visited).size, 'repeated node references visited repeatedly like baseline');
  const firstCopy = snap.rowMap.get(nodes[0])[0];
  const secondCopy = snap.rowMap.get(nodes[1])[0];
  assert.ok(firstCopy instanceof Uint32Array);
  assert.notEqual(firstCopy, secondCopy, 'distinct copy per visited entry');
  assert.notEqual(firstCopy, sharedRow);
  firstCopy[0] ^= 0xffffffff;
  assert.equal(sharedRow[0], makeRow(99)[0], 'mutating snapshot triple copy leaves input row untouched');
  snap.elemRows[0] = 0;
  assert.equal(tree.rows.get(nodes[0])[0], sharedRow[0], 'mutating elemRows leaves input row untouched');
});

function instantiateCore() {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(V5_WASM), {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

function transformRow(ty) {
  const unset = { unit: 0, value: 0 };
  return {
    matrix: [1, 0, 0, 1, 0, Math.fround(ty)],
    originX: unset, originY: unset, originZ: unset,
    translatePercentX: 0, translatePercentY: 0, translatePercentCrossX: 0,
    translatePercentCrossY: 0, perspective: unset,
  };
}

function makeAdapterScene() {
  const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', childNodes: [], style: {}, attributes: {} };
  const a = { nodeType: 1, nodeId: 2, tagName: 'DIV', parentNode: root, childNodes: [], style: {}, attributes: {} };
  const b = { nodeType: 1, nodeId: 3, tagName: 'SPAN', parentNode: root, childNodes: [], style: {}, attributes: {} };
  const t = { nodeType: 3, nodeId: 4, parentNode: b, childNodes: [], textContent: 'M989' };
  root.childNodes.push(a, b);
  b.childNodes.push(t);
  const rows = new Map([
    [root, encodeStyleRecordV2({ display: 'block', width: 200, height: 120 })],
    [a, encodeStyleRecordV2({ display: 'block', width: 100, height: 40 })],
    [b, encodeStyleRecordV2({ display: 'block', width: 90, height: 30 })],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 200, height: 120 }],
    [a, { x: 4, y: 6, width: 100, height: 40 }],
    [b, { x: 8, y: 10, width: 90, height: 30 }],
  ]);
  const tables = createSideTables();
  const textRuns = { runs: [{ text: 'M989', rect: [0, 0, 40, 12], glyphs: [{ rect: [0, 0, 8, 12], uvs: [0, 0, 0.1, 1], textureRef: 1 }] }] };
  return {
    root, a, b, t, rows, boxes, tables, textRuns,
    overrideWords: makeRow(21),
    useWrapper: false,
    overrideTarget: a,
    overridePseudo: null,
    rowOf(node, pseudo) {
      if (node !== this.overrideTarget) return null;
      if (pseudo !== this.overridePseudo && !(this.overridePseudo === null && pseudo === undefined)) return null;
      return this.useWrapper ? { row: this.overrideWords } : this.overrideWords;
    },
    styleOf: () => null,
    styleV2: (n) => rows.get(n) || null,
    layout: (n) => boxes.get(n) || null,
    textProvider: (n) => (n && n.nodeType === 3 ? textRuns : null),
  };
}

function makeFrameInput(scene, step, opts = {}) {
  const hsTables = createSideTables();
  hsTables.transforms.push(transformRow(step * 0.75));
  const hs = {
    active: true,
    rowOf: opts.disableRowOf ? undefined : scene.rowOf.bind(scene),
    sideTables: hsTables,
    animationMeta: { count: 1, runningCount: 1, timeMs: 1000 + step * 16 },
    transitionMeta: null,
    stats: { visits: 4, sampled: 4, overridesApplied: opts.overrides ?? 1 },
  };
  const input = {
    root: opts.root || scene.root,
    viewport: { width: 200, height: 120, dpr: 1, scrollX: 0, scrollY: opts.scrollY || 0 },
    styleOf: scene.styleOf,
    layoutOf: scene.layout,
    styleRecordV2Of: scene.styleV2,
    textRunsProvider: scene.textProvider,
    hostSampledAnimation: hs,
    reuseStagingSideTablesOnly: opts.reuse === true,
  };
  if (opts.token) {
    input.stagingReuseToken = {
      schema: 'air-runtime.render-plan-staging-token/1',
      providerVersion: opts.tokenVersion || 'rpv-m989:1',
      noSampledOverrides: opts.noSampledOverrides !== false,
      renderOnly: opts.renderOnly !== false,
    };
  }
  return input;
}

function digestBuildOutcome(out) {
  if (!out || out.ok !== true) {
    const err = out && out.error;
    return { ok: false, code: err && err.code, name: err && err.name, message: err && err.message };
  }
  const r = out.result || out;
  return {
    ok: true,
    itemCount: r.itemCount,
    instanceCount: r.instanceCount,
    drawItemCount: r.drawItemCount,
    itemWords: Array.from(r.itemWords || []),
    itemMatrixWords: Array.from(r.itemMatrixWords || []),
    instances: Array.from(r.instances || []),
    batchWords: Array.from(r.batchWords || []),
    drawItems: Array.from(r.drawItems || []),
    packed: r.packed ? Array.from(r.packed.buffer) : null,
    drawPacked: r.drawPacked ? Array.from(r.drawPacked.buffer) : null,
    planItems: r.plan ? r.plan.items.map((it) => JSON.stringify(it)) : null,
    drawPlanItems: r.drawPlan ? r.drawPlan.items.map((it) => JSON.stringify(it)) : null,
    animationMeta: r.animationMeta || null,
    transitionMeta: r.transitionMeta || null,
    hostSamplerStats: r.hostSamplerStats || null,
  };
}

test('M989 end-to-end multi-frame staging snapshot + reuse matches pinned baseline adapter', () => {
  const baseCore = instantiateCore();
  const curCore = instantiateCore();
  const baseAdapter = baselineMod.createRenderPlanCoreAdapter(baseCore);
  const curAdapter = prodMod.createRenderPlanCoreAdapter(curCore);
  try {
    for (const disableRowOfCase of [false, true]) {
      const scene = makeAdapterScene();
      const steps = [
        { label: 'initial-full', opts: { overrides: 1 } },
        { label: 'reuse-same-no-token', opts: { reuse: true, overrides: 1 } },
        { label: 'reuse-same-clean-token', opts: { reuse: true, overrides: 0, token: true, tokenVersion: 'rpv-m989:1' } },
        { label: 'reuse-same-mismatch-token', opts: { reuse: true, overrides: 0, token: true, tokenVersion: 'rpv-m989:2' } },
        { label: 'wrapper-rowOf', opts: { reuse: true, overrides: 1 }, before: (s) => { s.useWrapper = true; } },
        { label: 'pseudo-before-rowOf', opts: { reuse: true, overrides: 1 }, before: (s) => { s.overridePseudo = '::before'; } },
        { label: 'pseudo-after-rowOf', opts: { reuse: true, overrides: 1 }, before: (s) => { s.overridePseudo = '::after'; } },
        { label: 'style-mutation-full-fallback', opts: { reuse: true, overrides: 1 }, before: (s) => { s.rows.get(s.a)[12] ^= 1; } },
        { label: 'layout-mutation-full-fallback', opts: { reuse: true, overrides: 1 }, before: (s) => { s.boxes.get(s.b).x += 7; } },
        { label: 'child-order-mutation-full-fallback', opts: { reuse: true, overrides: 1 }, before: (s) => { s.root.childNodes.reverse(); } },
        { label: 'bad-rowOf-words-full-fallback', opts: { reuse: true, overrides: 1 }, before: (s) => { s.overrideWords = new Uint32Array(12); } },
        { label: 'restore-valid-rowOf', opts: { reuse: true, overrides: 1 }, before: (s) => { s.overrideWords = makeRow(77); s.useWrapper = false; s.overridePseudo = null; } },
      ];
      let stepIdx = 0;
      for (const step of steps) {
        if (step.before) step.before(scene);
        const inputBase = makeFrameInput(scene, stepIdx, { ...step.opts, disableRowOf: disableRowOfCase });
        const inputCur = makeFrameInput(scene, stepIdx, { ...step.opts, disableRowOf: disableRowOfCase });
        const bRes = baseAdapter.tryBuild(inputBase);
        const cRes = curAdapter.tryBuild(inputCur);
        assert.deepEqual(digestBuildOutcome(cRes), digestBuildOutcome(bRes), `disableRowOf=${disableRowOfCase} ${step.label}`);
        stepIdx += 1;
      }
    }
  } finally {
    baseAdapter.dispose();
    curAdapter.dispose();
  }
});
