// M1026 MATCHSTAGEINPUTSOPT: differential equivalence tests for the optimized
// matchStageTreeInputs traversal and matchCoercedWordsInline word comparison.
// Compares directly against the pinned baseline module loaded from
// `git show 15dfd6254e47f2dc0de9a79fa06f02500441e309:src/air-runtime/render-plan-core.mjs`
// and end-to-end via public createRenderPlanCoreAdapter multi-frame staging reuse,
// asserting identical boolean results, short-circuit positions, and exact
// rowOf / styleRecordV2Of / layoutOf / textRunsProvider spy call sequences.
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

const BASE_COMMIT = '15dfd6254e47f2dc0de9a79fa06f02500441e309';
const MODULE_REL = 'src/air-runtime/render-plan-core.mjs';
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const BASE_DIR = path.join(REPO_ROOT, 'src', 'air-runtime');
const V5_WASM = new Uint8Array(fs.readFileSync(path.join(REPO_ROOT, 'crates/audit-core/dist/audit_core.wasm')));

function rewriteRelativeImports(source) {
  const normalized = source.replace(/\r\n?/g, '\n');
  return normalized.replace(/(from\s+)(['"])(\.[^'"]+)\2/g, (_m, kw, q, spec) => (
    `${kw}${q}${pathToFileURL(path.resolve(BASE_DIR, spec)).href}${q}`
  ));
}

async function loadHookedModule(source, hooks, tag) {
  const prefix = `export { ${hooks.join(', ')} };\n`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `m1026-${tag}-`));
  const file = path.join(tmpDir, 'render-plan-core-hooked.mjs');
  try {
    fs.writeFileSync(file, prefix + rewriteRelativeImports(source), 'utf8');
    return await import(pathToFileURL(file).href);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const HOOKS = [
  'matchStageTreeInputs as __matchStageTreeInputs',
  'matchCoercedWordsInline as __matchCoercedWordsInline',
  'snapshotStageTreeInputs as __snapshotStageTreeInputs',
];

const baselineGitSource = execFileSync('git', ['show', `${BASE_COMMIT}:${MODULE_REL}`], {
  cwd: REPO_ROOT,
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
});
const currentGitSource = fs.readFileSync(path.join(REPO_ROOT, MODULE_REL), 'utf8');
const baseMod = await loadHookedModule(baselineGitSource, HOOKS, 'base');
const curHookMod = await loadHookedModule(currentGitSource, HOOKS, 'cur');
const curProdMod = { createRenderPlanCoreAdapter };

function makeRow(seed = 0) {
  const row = encodeStyleRecordV2({ display: 'block', width: 120 + (seed % 17), height: 40 });
  row[5] = (row[5] + seed) >>> 0;
  row[62] = seed * 7;
  return row;
}

function instantiateCore() {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(V5_WASM), {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

function callOutcome(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (err) {
    return { ok: false, name: err && err.name, message: err && err.message };
  }
}

test('M1026 matchCoercedWordsInline matches baseline across numeric, coercible, NaN/Infinity and container shapes', () => {
  const specialValues = [
    0, -0, 1, -1, 42, 4294967295, 4294967296, 2147483648, -2147483648,
    3.75, -3.75, 0.5, NaN, Infinity, -Infinity,
    '0', '42', '-1', '4294967295', '4294967296', '', 'abc', ' 7 ',
    null, undefined, true, false,
    { valueOf() { return 42; } },
    { valueOf() { return NaN; } },
    { toString() { return '17'; } },
  ];
  const baseRow = makeRow(9);
  const snapRows = new Uint32Array(256);
  for (let i = 0; i < 128; i += 1) snapRows[i] = baseRow[i];
  for (let i = 0; i < 128; i += 1) snapRows[128 + i] = baseRow[i];

  const containers = [];
  const u32 = new Uint32Array(baseRow);
  containers.push(['u32', u32]);
  containers.push(['plain-u32', Array.from(u32)]);
  containers.push(['f64', new Float64Array(u32)]);
  containers.push(['i32', new Int32Array(u32)]);
  containers.push(['f32', new Float32Array(u32)]);
  containers.push(['i16', new Int16Array(u32)]);
  containers.push(['u8', new Uint8Array(128)]);

  for (let idx = 0; idx < specialValues.length; idx += 1) {
    const v = specialValues[idx];
    for (const pos of [0, 1, 7, 63, 64, 126, 127]) {
      const a = Array.from(u32);
      a[pos] = v;
      containers.push([`arr[${pos}]=special#${idx}`, a]);
      const f = new Float64Array(u32);
      if (typeof v === 'number') {
        f[pos] = v;
        containers.push([`f64[${pos}]=num#${idx}`, f]);
      }
    }
  }
  const sparse = Array.from(u32);
  delete sparse[3];
  delete sparse[64];
  containers.push(['sparse', sparse]);
  const big = new BigInt64Array(128);
  containers.push(['bigint64', big]);
  const allStr = Array.from(u32, (w) => String(w));
  containers.push(['numeric-strings', allStr]);

  for (const [label, raw] of containers) {
    for (const baseW of [0, 128]) {
      const b = callOutcome(() => baseMod.__matchCoercedWordsInline(raw, snapRows, baseW));
      const c = callOutcome(() => curHookMod.__matchCoercedWordsInline(raw, snapRows, baseW));
      assert.deepEqual(c, b, `${label} @ baseW=${baseW}`);
      assert.equal(typeof c.value === 'boolean' || !c.ok, true, 'returns boolean or throws identically');
    }
  }

  const symRow = Array.from(u32);
  symRow[10] = Symbol('x');
  assert.deepEqual(
    callOutcome(() => curHookMod.__matchCoercedWordsInline(symRow, snapRows, 0)),
    callOutcome(() => baseMod.__matchCoercedWordsInline(symRow, snapRows, 0)),
  );
});

function buildRichTree(opts = {}) {
  const nodes = [];
  let nextTag = 1;
  const mkElem = (parent, mode) => {
    const tag = nextTag++;
    const n = {
      nodeType: 1,
      nodeId: tag,
      tagName: tag % 3 === 0 ? 'SPAN' : 'DIV',
      style: {},
      attributes: {},
      textContent: '',
    };
    if (mode === 'childNodes') n.childNodes = [];
    else if (mode === 'children') n.children = [];
    else if (mode === 'both') { n.childNodes = []; n.children = [{ nodeType: 3, nodeId: 9000 + tag, textContent: 'decoy' }]; }
    else if (mode === 'nonarray-childNodes') { n.childNodes = 'nope'; n.children = []; }
    if (parent) {
      if (Array.isArray(parent.childNodes)) parent.childNodes.push(n);
      else if (Array.isArray(parent.children)) parent.children.push(n);
    }
    nodes.push(n);
    return n;
  };

  const root = mkElem(null, opts.rootKids || 'childNodes');
  const pool = [root];
  const total = opts.count || 60;
  for (let i = 1; i < total; i += 1) {
    const parent = pool[(i * 7) % pool.length];
    const mode = i % 5 === 0 ? 'neither' : (i % 4 === 0 ? 'children' : (i % 9 === 0 ? 'both' : (i % 11 === 0 ? 'nonarray-childNodes' : 'childNodes')));
    const child = mkElem(parent, mode);
    pool.push(child);
    if (i % 6 === 0) {
      const t = { nodeType: 3, nodeId: 1000 + i, textContent: `txt-${i}` };
      if (Array.isArray(child.childNodes)) child.childNodes.push(t);
      else if (Array.isArray(child.children)) child.children.push(t);
      nodes.push(t);
    }
    if (i % 13 === 0) {
      const untyped = { nodeId: 5000 + i, textContent: 'untyped' };
      if (Array.isArray(child.childNodes)) child.childNodes.push(untyped);
      nodes.push(untyped);
    }
  }
  if (opts.junk) {
    root.childNodes.push(null, undefined, 42, 'str', true);
  }
  return { root, nodes };
}

function rowValueVariant(kind, seedRow) {
  if (kind === 'u32') return seedRow;
  if (kind === 'arr') return Array.from(seedRow);
  if (kind === 'wrap-u32') return { row: seedRow };
  if (kind === 'wrap-arr') return { row: Array.from(seedRow) };
  if (kind === 'str-arr') return Array.from(seedRow, (w) => String(w));
  if (kind === 'f64') return new Float64Array(seedRow);
  return seedRow;
}

function makeDirectWalker(hooksMod, tree, behavior, isBase) {
  const calls = [];
  const rows = behavior.rows;
  const rects = behavior.rects;
  const tagOf = (n) => {
    const idx = tree.nodes.indexOf(n);
    return idx >= 0 ? idx : `obj:${n && n.nodeId !== undefined ? n.nodeId : String(n)}`;
  };
  const rowOf = behavior.rowOfMode === 'null-fn'
    ? null
    : (node, pseudo) => {
      calls.push(['rowOf', tagOf(node), pseudo]);
      if (behavior.throwRowOfAt !== undefined && calls.length - 1 === behavior.throwRowOfAt) throw new Error('rowOf boom');
      if (behavior.rowOfMode === 'null-return') return null;
      const base = rows.get(node) || makeRow(3);
      if (!behavior.includePseudos || pseudo === null) {
        if (behavior.rowOfMode === 'mixed') return rowValueVariant(['u32', 'arr', 'wrap-u32', 'wrap-arr'][tree.nodes.indexOf(node) % 4], base);
        return rowValueVariant(behavior.rowOfMode || 'u32', base);
      }
      if (pseudo === '::before' && tree.nodes.indexOf(node) % 4 === 1) {
        const r = makeRow(77);
        return behavior.pseudoPlain ? Array.from(r) : r;
      }
      if (pseudo === '::after' && tree.nodes.indexOf(node) % 6 === 2) return { row: makeRow(88) };
      return null;
    };
  const input = {
    styleRecordV2Of: (node, pseudo) => {
      calls.push(['styleRecordV2Of', tagOf(node), pseudo === undefined ? 'undef' : pseudo]);
      if (behavior.throwStyleAt !== undefined && calls.filter((c) => c[0] === 'styleRecordV2Of').length - 1 === behavior.throwStyleAt) {
        throw new Error('styleRecordV2Of boom');
      }
      const r = rows.get(node);
      if (r === undefined) return null;
      if (behavior.badRowNode === node) return behavior.badRowValue;
      if (behavior.plainElemRows) return Array.from(r);
      return r;
    },
    layoutOf: (node) => {
      calls.push(['layoutOf', tagOf(node)]);
      if (behavior.throwLayoutNodes && behavior.throwLayoutNodes.has(node)) throw new Error('layout boom');
      return rects.get(node) ?? null;
    },
  };
  return {
    calls,
    run: (snap) => hooksMod.__matchStageTreeInputs(tree.root, input, rowOf, snap),
  };
}

test('M1026 matchStageTreeInputs matches baseline result and exact spy call sequences across mutations and short-circuits', () => {
  const treeShapes = [
    { name: 'mixed-kids-clean', opts: { count: 80 }, rowOfMode: 'null-return', includePseudos: false },
    { name: 'junk-kids-pseudos', opts: { count: 90, junk: true, rootKids: 'both' }, rowOfMode: 'mixed', includePseudos: true, pseudoPlain: true },
    { name: 'plain-elem-rows', opts: { count: 50, rootKids: 'children' }, rowOfMode: 'arr', includePseudos: true, plainElemRows: true },
    { name: 'rowOf-null-mode', opts: { count: 40 }, rowOfMode: 'null-fn', includePseudos: false },
  ];

  for (const shape of treeShapes) {
    const tree = buildRichTree(shape.opts);
    const rows = new Map();
    const rects = new Map();
    const layouts = [
      (i) => ({ x: i, y: i + 1, width: 100, height: 20 }),
      (i) => ({ x: i, y: i + 1, w: 100, h: 20 }),
      (i) => [i, i + 1, 100, 20],
      (i) => new Float64Array([i, i + 1, 100, 20]),
      () => null,
      (i) => ({ left: i, top: i + 2, width: 90, height: 18 }),
    ];
    for (let i = 0; i < tree.nodes.length; i += 1) {
      rows.set(tree.nodes[i], makeRow(i + 1));
      rects.set(tree.nodes[i], layouts[i % layouts.length](i));
    }
    const throwLayoutNodes = new Set([tree.nodes[3]]);
    const baseBehavior = {
      rows,
      rects,
      rowOfMode: shape.rowOfMode,
      includePseudos: shape.includePseudos,
      pseudoPlain: shape.pseudoPlain,
      plainElemRows: shape.plainElemRows,
      throwLayoutNodes,
    };
    const snap = baseMod.__snapshotStageTreeInputs(
      tree.root,
      {
        styleRecordV2Of: (n) => (baseBehavior.plainElemRows && rows.get(n) ? Array.from(rows.get(n)) : (rows.get(n) || null)),
        layoutOf: (n) => {
          if (throwLayoutNodes.has(n)) throw new Error('layout boom');
          return rects.get(n) || null;
        },
      },
      shape.rowOfMode === 'null-fn' ? null : (node, pseudo) => {
        if (!shape.includePseudos || pseudo === null) {
          const base = rows.get(node) || makeRow(3);
          if (shape.rowOfMode === 'mixed') return rowValueVariant(['u32', 'arr', 'wrap-u32', 'wrap-arr'][tree.nodes.indexOf(node) % 4], base);
          return rowValueVariant(shape.rowOfMode || 'u32', base);
        }
        if (pseudo === '::before' && tree.nodes.indexOf(node) % 4 === 1) {
          const r = makeRow(77);
          return shape.pseudoPlain ? Array.from(r) : r;
        }
        if (pseudo === '::after' && tree.nodes.indexOf(node) % 6 === 2) return { row: makeRow(88) };
        return null;
      },
    );
    assert.notEqual(snap, null, `${shape.name}: snapshot must succeed`);

    const bWalker0 = makeDirectWalker(baseMod, tree, baseBehavior);
    const cWalker0 = makeDirectWalker(curHookMod, tree, baseBehavior);
    assert.equal(cWalker0.run(snap), bWalker0.run(snap), `${shape.name}: identical baseline match`);
    assert.equal(bWalker0.calls.length > 0, true);
    assert.deepEqual(cWalker0.calls, bWalker0.calls, `${shape.name}: identical baseline spy sequence`);

    const mutations = [
      ['none-recheck', () => {}],
      ['style-word-early', (b) => { const r = b.rows.get(tree.nodes.find((n) => n.nodeType === 1)); r[0] ^= 0x100; }],
      ['style-word-late', (b) => { const elems = tree.nodes.filter((n) => n.nodeType === 1 || typeof n.nodeType !== 'number'); const r = b.rows.get(elems[elems.length - 1]); r[127] ^= 1; }],
      ['style-fraction-word', (b) => { const r = b.rows.get(tree.nodes[0]); b.plainElemRows = true; const arr = Array.from(r); arr[9] = r[9] + 0.5; b.badRowNode = null; b.customArr = arr; }],
      ['rect-move-middle', (b) => { const r = b.rects.get(tree.nodes[10]); if (r && !Array.isArray(r) && !(r instanceof Float64Array)) r.x += 3; else b.rects.set(tree.nodes[10], { x: 999, y: 999, width: 1, height: 1 }); }],
      ['rowOf-override-added', (b) => { b.overrideExtra = true; }],
      ['rowOf-throw-at-0', (b) => { b.throwRowOfAt = 0; }],
      ['rowOf-throw-at-7', (b) => { b.throwRowOfAt = 7; }],
      ['bad-style-length', (b) => { b.badRowNode = tree.nodes[0]; b.badRowValue = new Uint32Array(12); }],
      ['bad-style-nonview', (b) => { const o = { length: 128 }; b.badRowNode = tree.nodes[0]; b.badRowValue = o; }],
      ['style-throw-at-2', (b) => { b.throwStyleAt = 2; }],
      ['swap-root-children', () => { const k = tree.root.childNodes || tree.root.children; if (k && k.length >= 2) { const t = k[0]; k[0] = k[1]; k[1] = t; } }],
      ['nodeType-flip', (b) => { const n = tree.nodes[5]; b.savedType = n.nodeType; n.nodeType = n.nodeType === 3 ? 1 : 3; }],
      ['detach-first-child', () => { const k = tree.root.childNodes || tree.root.children; if (k && k.length > 0) k.shift(); }],
    ];

    for (const [label, applyMut] of mutations) {
      const localRows = new Map(Array.from(rows.entries(), ([k, v]) => [k, new Uint32Array(v)]));
      const localRects = new Map(Array.from(rects.entries(), ([k, v]) => [k, (v && typeof v === 'object') ? (Array.isArray(v) ? v.slice() : (v instanceof Float64Array ? new Float64Array(v) : { ...v })) : v]));
      const b = {
        ...baseBehavior,
        rows: localRows,
        rects: localRects,
        throwLayoutNodes: new Set(throwLayoutNodes),
      };
      const savedType = tree.nodes[5].nodeType;
      const savedKids = (tree.root.childNodes || tree.root.children || []).slice();
      applyMut(b);
      if (label === 'rowOf-override-added') {
        b.rowOfMode = 'u32';
      }
      if (label === 'style-fraction-word') {
        const target = tree.nodes.find((n) => n.nodeType === 1);
        const frac = Array.from(localRows.get(target));
        frac[9] = Number(frac[9]) + 0.5;
        b.badRowNode = target;
        b.badRowValue = frac;
      }
      const bWalker = makeDirectWalker(baseMod, tree, b);
      const cWalker = makeDirectWalker(curHookMod, tree, b);
      const bRes = callOutcome(() => bWalker.run(snap));
      const cRes = callOutcome(() => cWalker.run(snap));
      assert.deepEqual(cRes, bRes, `${shape.name}/${label}: return value`);
      assert.deepEqual(cWalker.calls, bWalker.calls, `${shape.name}/${label}: spy sequence (short-circuit parity)`);
      tree.nodes[5].nodeType = savedType;
      const k = tree.root.childNodes || tree.root.children;
      if (k) { k.length = 0; k.push(...savedKids); }
    }
  }

  // Function nodes: isObjectLike is true for functions, but childrenOf skips non-'object'
  // values so a throwing childNodes getter on a function must never be invoked.
  const fnNode = function fakeFn() {};
  Object.defineProperty(fnNode, 'childNodes', { get() { throw new Error('must not read childNodes on function'); } });
  fnNode.nodeType = 3;
  const fnRoot = { nodeType: 1, childNodes: [fnNode] };
  const fnRow = makeRow(5);
  const fnInput = () => ({ styleRecordV2Of: () => fnRow, layoutOf: () => null });
  const fnSnap = baseMod.__snapshotStageTreeInputs(fnRoot, fnInput(), null);
  assert.notEqual(fnSnap, null);
  assert.equal(curHookMod.__matchStageTreeInputs(fnRoot, fnInput(), null, fnSnap), baseMod.__matchStageTreeInputs(fnRoot, fnInput(), null, fnSnap));

  // rowOf === null branch where snapshot rowMap contains non-null triples -> immediate false.
  const mixedTree = buildRichTree({ count: 10 });
  const rMap = new Map();
  for (const n of mixedTree.nodes) rMap.set(n, makeRow(2));
  const fakeSnap = {
    visited: mixedTree.nodes.slice(0, 1),
    visitedKind: new Uint8Array([1]),
    rowMap: new Map([[mixedTree.root, [new Uint32Array(128), null, null]]]),
    elemRows: new Uint32Array(rMap.get(mixedTree.root)),
    elemRects: new Float64Array([1, 0, 0, 100, 40]),
  };
  void fakeSnap.elemRows;
  const snapRow = rMap.get(mixedTree.root);
  fakeSnap.elemRows = new Uint32Array(snapRow);
  const mkInput = () => ({ styleRecordV2Of: () => snapRow, layoutOf: () => ({ x: 0, y: 0, width: 100, height: 40 }) });
  assert.equal(curHookMod.__matchStageTreeInputs(mixedTree.root, mkInput(), null, fakeSnap), baseMod.__matchStageTreeInputs(mixedTree.root, mkInput(), null, fakeSnap));
});

function snapshotPlanResult(res) {
  if (!res || res.ok !== true) {
    const err = res && res.error;
    return { ok: false, code: err && err.code, message: err && err.message };
  }
  const r = res.result || res;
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
    animationMeta: r.animationMeta || null,
    transitionMeta: r.transitionMeta || null,
    hostSamplerStats: r.hostSamplerStats || null,
    stats: r.stats ? JSON.parse(JSON.stringify(r.stats)) : null,
  };
}

function makeAdapterScene() {
  const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', childNodes: [], style: {}, attributes: {} };
  const rows = new Map();
  const boxes = new Map();
  rows.set(root, encodeStyleRecordV2({ display: 'block', width: 400, height: 300 }));
  boxes.set(root, { x: 0, y: 0, width: 400, height: 300 });
  const allNodes = [root];
  let id = 2;
  for (let i = 0; i < 12; i += 1) {
    const parent = allNodes[i % allNodes.length];
    const el = { nodeType: 1, nodeId: id++, tagName: 'DIV', parentNode: parent, childNodes: [], style: {}, attributes: {} };
    parent.childNodes.push(el);
    rows.set(el, encodeStyleRecordV2({ display: 'block', width: 60 + i, height: 20 + (i % 5) }));
    boxes.set(el, { x: i * 5, y: i * 3, width: 60 + i, height: 20 + (i % 5) });
    allNodes.push(el);
    if (i % 3 === 0) {
      const t = { nodeType: 3, nodeId: id++, textContent: `T${i}`, parentNode: el, childNodes: [] };
      el.childNodes.push(t);
      allNodes.push(t);
    }
  }
  const tables = createSideTables();
  const overrideRow = makeRow(31);
  const scene = {
    root,
    rows,
    boxes,
    tables,
    overrideRow,
    overrideNode: allNodes[2],
    useWrapper: false,
    usePlainRowOf: false,
    usePlainStyleV2: false,
    pseudoTarget: '::before',
    ty: 0,
  };
  scene.styleOf = () => null;
  scene.textRuns = { runs: [{ text: 'T0', rect: [0, 0, 40, 12], glyphs: [{ rect: [0, 0, 8, 12], uvs: [0, 0, 0.1, 1], textureRef: 1 }] }] };
  return scene;
}

function runAdapterSequence(mod, sceneTemplate, steps) {
  // Rebuild an identical fresh scene per module so mutable row/box edits never alias.
  const scene = makeAdapterScene();
  const core = instantiateCore();
  const adapter = mod.createRenderPlanCoreAdapter(core);
  const log = [];
  let callLog = [];
  const tagOf = (n) => n.nodeId;
  const styleV2 = (n, pseudo) => {
    callLog.push(['styleRecordV2Of', tagOf(n), pseudo === undefined ? 'undef' : pseudo]);
    const r = scene.rows.get(n) || null;
    return scene.usePlainStyleV2 && r ? Array.from(r) : r;
  };
  const layout = (n) => {
    callLog.push(['layoutOf', tagOf(n)]);
    return scene.boxes.get(n) || null;
  };
  const rowOf = (node, pseudo) => {
    callLog.push(['rowOf', tagOf(node), pseudo]);
    if (node === scene.overrideNode) {
      if (pseudo === scene.pseudoTarget || (scene.pseudoTarget === null && pseudo === undefined)) {
        return scene.useWrapper ? { row: scene.overrideRow } : (scene.usePlainRowOf ? Array.from(scene.overrideRow) : scene.overrideRow);
      }
      return null;
    }
    if (pseudo === '::before' && node.nodeId % 5 === 0) return null;
    return null;
  };
  const textProvider = (n) => {
    callLog.push(['textRunsProvider', tagOf(n)]);
    if (!n || n.nodeType !== 3) return null;
    return scene.textRuns;
  };
  try {
    for (let s = 0; s < steps.length; s += 1) {
      const step = steps[s];
      if (step.before) step.before(scene);
      callLog = [];
      const hsTables = createSideTables();
      hsTables.transforms.push({
        matrix: [1, 0, 0, 1, 0, Math.fround(step.ty || 0)],
        originX: { unit: 0, value: 0 }, originY: { unit: 0, value: 0 }, originZ: { unit: 0, value: 0 },
        translatePercentX: 0, translatePercentY: 0, translatePercentCrossX: 0, translatePercentCrossY: 0,
        perspective: { unit: 0, value: 0 },
      });
      const input = {
        root: scene.root,
        viewport: { width: 400, height: 300, dpr: 1, scrollX: 0, scrollY: 0 },
        styleOf: scene.styleOf,
        layoutOf: layout,
        styleRecordV2Of: styleV2,
        textRunsProvider: textProvider,
        hostSampledAnimation: {
          active: true,
          rowOf,
          sideTables: hsTables,
          animationMeta: { count: 1, runningCount: 1, timeMs: 1000 + s * 16 },
          transitionMeta: null,
          stats: { visits: 20, sampled: 20, overridesApplied: step.overrides ?? 1 },
        },
        reuseStagingSideTablesOnly: step.reuse === true,
      };
      if (step.token) {
        input.stagingReuseToken = {
          schema: 'air-runtime.render-plan-staging-token/1',
          providerVersion: step.tokenVersion || 'rpv-m1026:1',
          noSampledOverrides: step.noSampledOverrides !== false,
          renderOnly: step.renderOnly !== false,
        };
      }
      const res = adapter.tryBuild(input);
      log.push({
        label: step.label,
        calls: callLog,
        counts: {
          v2: callLog.filter((c) => c[0] === 'styleRecordV2Of').length,
          layout: callLog.filter((c) => c[0] === 'layoutOf').length,
          text: callLog.filter((c) => c[0] === 'textRunsProvider').length,
          rowOf: callLog.filter((c) => c[0] === 'rowOf').length,
        },
        result: snapshotPlanResult(res),
      });
    }
  } finally {
    adapter.dispose();
  }
  void sceneTemplate;
  return log;
}

test('M1026 end-to-end adapter staging reuse (token fast path + matchStageTreeInputs fallback + full rebuild) matches pinned baseline', () => {
  const steps = [
    { label: 'initial-full', reuse: false, overrides: 1, ty: 0 },
    { label: 'fallback-reuse-no-token', reuse: true, overrides: 1, ty: 1 },
    { label: 'fallback-reuse-wrapper-plain-rowof', reuse: true, overrides: 2, ty: 2, before: (s) => { s.useWrapper = true; s.usePlainRowOf = true; s.pseudoTarget = '::before'; } },
    { label: 'fallback-reuse-mismatch-rowOf-word', reuse: true, overrides: 2, ty: 3, before: (s) => { s.overrideRow[12] = (s.overrideRow[12] + 5) >>> 0; } },
    { label: 'fallback-reuse-restore-and-plain-stylev2', reuse: true, overrides: 1, ty: 4, before: (s) => { s.overrideRow[12] = (s.overrideRow[12] - 5) >>> 0; s.useWrapper = false; s.usePlainRowOf = false; s.usePlainStyleV2 = true; s.pseudoTarget = null; } },
    { label: 'clean-token-frame-records-clean-candidate', reuse: false, overrides: 0, token: true, tokenVersion: 'rpv-m1026:1', ty: 5, before: (s) => { s.usePlainStyleV2 = false; } },
    { label: 'clean-token-fast-path', reuse: true, overrides: 0, token: true, tokenVersion: 'rpv-m1026:1', ty: 6 },
    { label: 'clean-token-but-overrides-falls-back-to-walk', reuse: true, overrides: 3, token: true, tokenVersion: 'rpv-m1026:1', ty: 7 },
    { label: 'mismatched-token-falls-back-to-walk', reuse: true, overrides: 0, token: true, tokenVersion: 'rpv-m1026:2', ty: 8 },
    { label: 'renderOnly-false-falls-back-to-walk', reuse: true, overrides: 0, token: true, tokenVersion: 'rpv-m1026:1', renderOnly: false, ty: 9 },
    { label: 'layout-mutation-falls-back-to-full-build', reuse: true, overrides: 1, ty: 10, before: (s) => { s.boxes.get(s.root).width += 10; } },
    { label: 'layout-throw-node-returns-null-rect', reuse: true, overrides: 1, ty: 11, before: (s) => { s.boxes.set(s.root, { x: NaN, y: 0, width: 10, height: 10 }); } },
  ];

  const baseLog = runAdapterSequence(baseMod, null, steps);
  const curLog = runAdapterSequence(curProdMod, null, steps);
  assert.deepEqual(curLog, baseLog);

  for (const entry of curLog) {
    assert.equal(entry.result.ok, true, `${entry.label}: build should succeed (${entry.result.message || ''})`);
  }
  const byLabel = Object.fromEntries(curLog.map((e) => [e.label, e]));
  assert.equal(byLabel['fallback-reuse-no-token'].counts.text, 0, 'fallback matchStageTreeInputs reuse skips full text staging');
  assert.ok(byLabel['fallback-reuse-no-token'].counts.v2 > 0, 'fallback matchStageTreeInputs calls styleRecordV2Of');
  assert.ok(byLabel['fallback-reuse-no-token'].counts.rowOf > 0, 'fallback matchStageTreeInputs calls rowOf');
  assert.equal(byLabel['clean-token-fast-path'].counts.v2, 0, 'M900 tokenFastPath untouched: zero styleRecordV2Of calls');
  assert.equal(byLabel['clean-token-fast-path'].counts.rowOf, 0, 'M900 tokenFastPath untouched: zero rowOf calls');
  assert.equal(byLabel['clean-token-but-overrides-falls-back-to-walk'].counts.text, 0, 'M937 overrides>0 falls back to matchStageTreeInputs reuse');
  assert.ok(byLabel['clean-token-but-overrides-falls-back-to-walk'].counts.v2 > 0, 'fallback walk runs on overrides>0');
  assert.ok(byLabel['layout-mutation-falls-back-to-full-build'].counts.text > 0, 'layout mutation forces full rebuild');
});
