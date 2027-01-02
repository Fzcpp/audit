// M1044 STAGESNAPBUFOPT: differential equivalence and scratch-alias safety tests
// for snapshotStageTreeInputs against the pinned baseline module loaded from
// `git show d39dfa9687a49506a441e89b5069280196041ea5:src/air-runtime/render-plan-core.mjs`.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createRenderPlanCoreAdapter } from '../../src/air-runtime/render-plan-core.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';

const BASE_COMMIT = 'd39dfa9687a49506a441e89b5069280196041ea5';
const MODULE_REL = 'src/air-runtime/render-plan-core.mjs';
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const V5_WASM = new Uint8Array(fs.readFileSync(path.join(REPO_ROOT, 'crates/audit-core/dist/audit_core.wasm')));

const OUT_DIR = path.join(REPO_ROOT, 'out');
fs.mkdirSync(OUT_DIR, { recursive: true });
const MIRROR_ROOT = fs.mkdtempSync(path.join(OUT_DIR, '.m1044-oracle-'));
const MIRROR_SRC = path.join(MIRROR_ROOT, 'src');
fs.cpSync(path.join(REPO_ROOT, 'src'), MIRROR_SRC, { recursive: true });

let cleanedUp = false;
function cleanupMirror() {
  if (cleanedUp) return;
  cleanedUp = true;
  fs.rmSync(MIRROR_ROOT, { recursive: true, force: true });
}
after(cleanupMirror);
process.on('exit', cleanupMirror);

const HOOK_EXPORTS = [
  'snapshotStageTreeInputs as __snapshotStageTreeInputs',
  'matchStageTreeInputs as __matchStageTreeInputs',
  'readStageRowOfTriple as __readStageRowOfTriple',
].join(', ');

const baseGitSource = execFileSync('git', ['show', `${BASE_COMMIT}:${MODULE_REL}`], {
  cwd: REPO_ROOT,
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
});
const curDiskSource = fs.readFileSync(path.join(REPO_ROOT, MODULE_REL), 'utf8');

const baseFile = path.join(MIRROR_SRC, 'air-runtime', 'render-plan-core-base-hook.mjs');
const baseProdFile = path.join(MIRROR_SRC, 'air-runtime', 'render-plan-core.mjs');
const curHookFile = path.join(MIRROR_SRC, 'air-runtime', 'render-plan-core-cur-hook.mjs');

fs.writeFileSync(baseFile, `export { ${HOOK_EXPORTS} };\n${baseGitSource}`, 'utf8');
fs.writeFileSync(baseProdFile, baseGitSource, 'utf8');
fs.writeFileSync(curHookFile, `export { ${HOOK_EXPORTS} };\n${curDiskSource}`, 'utf8');

const baseHookMod = await import(pathToFileURL(baseFile).href);
const baseProdMod = await import(pathToFileURL(baseProdFile).href);
const curHookMod = await import(pathToFileURL(curHookFile).href);
const curProdMod = { createRenderPlanCoreAdapter };

function instantiateCore() {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(V5_WASM), {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

function makeRow(seed = 0) {
  const row = encodeStyleRecordV2({ display: 'block', width: 100 + (seed % 31), height: 40 + (seed % 7) });
  row[5] = (row[5] + seed) >>> 0;
  row[62] = (seed * 2654435761) >>> 0;
  return row;
}

function buildLargeTree(elemCount, seed = 1) {
  const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', style: {}, attributes: {}, childNodes: [] };
  const elements = [root];
  const allNodes = [root];
  const rows = new Map();
  const rects = new Map();
  const overrides = new Map();
  rows.set(root, makeRow(seed));
  rects.set(root, { x: 0, y: 0, width: 400, height: 300 });
  let id = 2;
  for (let i = 1; i < elemCount; i += 1) {
    const parent = elements[Math.floor(i / 4)];
    const el = {
      nodeType: 1,
      nodeId: id++,
      tagName: i % 3 === 0 ? 'SPAN' : 'DIV',
      style: {},
      attributes: {},
      childNodes: [],
    };
    parent.childNodes.push(el);
    elements.push(el);
    allNodes.push(el);
    rows.set(el, makeRow(seed + i));

    const mode = i % 7;
    if (mode === 0) rects.set(el, { x: i * 0.5, y: i + 0.25, width: 50 + (i % 13), height: 20 });
    else if (mode === 1) rects.set(el, { left: i, top: -i, w: 40, h: 18 });
    else if (mode === 2) rects.set(el, [i, i + 1, 30, 10, 999]);
    else if (mode === 3) rects.set(el, new Float64Array([i, i * 2, 12, 34]));
    else if (mode === 4) rects.set(el, null);
    else if (mode === 5) rects.set(el, { x: NaN, y: 1, width: 10, height: 10 });
    else rects.set(el, { x: i, y: i, w: Infinity, h: 5 });

    if (i % 11 === 0) {
      const r = makeRow(seed + i + 5000);
      overrides.set(el, i % 22 === 0 ? { row: r } : r);
    }
    if (i % 4 === 0) {
      const t = { nodeType: 3, nodeId: id++, textContent: `txt-${i}`, childNodes: [] };
      el.childNodes.push(t);
      allNodes.push(t);
    }
  }
  return {
    root,
    elements,
    allNodes,
    nodeSet: new Set(allNodes),
    rows,
    rects,
    overrides,
  };
}

function rowVariant(row, mode, idx) {
  if (mode === 'u32') return row;
  if (mode === 'arr') return Array.from(row);
  if (mode === 'mixed') {
    const k = idx % 5;
    if (k === 0) return row;
    if (k === 1) return Array.from(row);
    if (k === 2) return new Float64Array(row);
    if (k === 3) {
      const arr = Array.from(row, (w) => String(w));
      arr[9] = 3.75;
      arr[10] = -1;
      return arr;
    }
    return new Int32Array(row);
  }
  return row;
}

function makeSnapshotWalker(tree, opts = {}) {
  const calls = [];
  const tagOf = (n) => {
    const idx = tree.allNodes.indexOf(n);
    return idx >= 0 ? idx : -999;
  };
  const badStyleNode = opts.badStyleNode || null;
  const badRowOfNode = opts.badRowOfNode || null;
  const throwStyleNode = opts.throwStyleNode || null;
  const rowOf = opts.rowOfNull
    ? null
    : (node, pseudo) => {
      calls.push(['rowOf', tagOf(node), pseudo]);
      if (badRowOfNode && node === badRowOfNode && pseudo === '::before') {
        return new Uint32Array(64);
      }
      const ovr = tree.overrides.get(node);
      if (ovr !== undefined) {
        if (pseudo === null) return ovr;
        if (pseudo === '::before' && node.nodeId % 3 === 0) return { row: makeRow(node.nodeId + 99) };
        if (pseudo === '::after' && node.nodeId % 5 === 0) return Array.from(makeRow(node.nodeId + 123));
      }
      if (opts.rowOfPlain && pseudo === null) return Array.from(tree.rows.get(node) || makeRow(5));
      return null;
    };
  const input = {
    styleRecordV2Of: (node, pseudo) => {
      calls.push(['styleRecordV2Of', tagOf(node), pseudo === undefined ? 'undef' : pseudo]);
      if (opts.onStyle) opts.onStyle(node, tagOf(node));
      if (node === throwStyleNode) throw new Error('styleRecordV2Of forced throw');
      if (node === badStyleNode) return opts.badStyleValue !== undefined ? opts.badStyleValue : new Uint32Array(10);
      const r = tree.rows.get(node);
      if (!r) return null;
      return rowVariant(r, opts.rowMode || 'u32', tagOf(node));
    },
    layoutOf: (node) => {
      calls.push(['layoutOf', tagOf(node)]);
      if (opts.onLayout) opts.onLayout(node, tagOf(node));
      const l = tree.rects.get(node);
      return l === undefined ? null : l;
    },
  };
  return { calls, input, rowOf };
}

function assertListEqual(actualList, expectedList, label) {
  assert.equal(actualList.length, expectedList.length, `${label}: length`);
  for (let i = 0; i < expectedList.length; i += 1) {
    assert.equal(actualList[i], expectedList[i], `${label}: index ${i}`);
  }
}

function assertCallsEqual(actualCalls, expectedCalls, label) {
  assert.equal(actualCalls.length, expectedCalls.length, `${label}: call count`);
  for (let i = 0; i < expectedCalls.length; i += 1) {
    const a = actualCalls[i];
    const b = expectedCalls[i];
    assert.equal(a[0], b[0], `${label}: call[${i}][0]`);
    assert.equal(a[1], b[1], `${label}: call[${i}][1]`);
    assert.equal(a[2], b[2], `${label}: call[${i}][2]`);
  }
}

function summarizeSnap(snap) {
  if (snap === null) return null;
  assert.deepEqual(Object.keys(snap).sort(), ['elemRects', 'elemRows', 'rowMap', 'visited', 'visitedKind']);
  assert.ok(Array.isArray(snap.visited), 'visited must be a plain Array');
  assert.ok(snap.visitedKind instanceof Uint8Array, 'visitedKind must be Uint8Array');
  assert.ok(snap.rowMap instanceof Map, 'rowMap must be Map');
  assert.ok(snap.elemRows instanceof Uint32Array, 'elemRows must be Uint32Array');
  assert.ok(snap.elemRects instanceof Float64Array, 'elemRects must be Float64Array');

  let elemCount = 0;
  for (let i = 0; i < snap.visitedKind.length; i += 1) elemCount += snap.visitedKind[i];
  assert.equal(snap.visitedKind.length, snap.visited.length);
  assert.equal(snap.rowMap.size, snap.visited.length);
  assert.equal(snap.elemRows.length, elemCount * 128);
  assert.equal(snap.elemRects.length, elemCount * 5);

  const indexByNode = new Map();
  for (let i = 0; i < snap.visited.length; i += 1) indexByNode.set(snap.visited[i], i);
  const rowEntries = [];
  for (const [k, v] of snap.rowMap.entries()) {
    assert.ok(indexByNode.has(k), 'rowMap key is one of visited nodes');
    rowEntries.push([
      indexByNode.get(k),
      v === null
        ? null
        : v.map((w) => (w === null ? null : (assert.ok(w instanceof Uint32Array), { len: w.length, data: Array.from(w) }))),
    ]);
  }
  return {
    visitedKind: Array.from(snap.visitedKind),
    elemRows: Array.from(snap.elemRows),
    elemRects: Array.from(snap.elemRects),
    rowEntries,
  };
}

function assertSnapMatches(curSnap, baseSnap, tree, label) {
  if (baseSnap === null) {
    assert.equal(curSnap, null, `${label}: both null`);
    return;
  }
  assert.notEqual(curSnap, null, `${label}: cur not null`);
  assert.equal(curSnap.visited.length, baseSnap.visited.length, `${label}: visited length`);
  for (let i = 0; i < baseSnap.visited.length; i += 1) {
    assert.equal(curSnap.visited[i], baseSnap.visited[i], `${label}: visited[${i}] node identity`);
  }
  for (const n of curSnap.visited) {
    if (tree) assert.ok(tree.nodeSet.has(n), `${label}: visited node belongs to tree`);
  }
  const cs = summarizeSnap(curSnap);
  const bs = summarizeSnap(baseSnap);
  assertListEqual(cs.visitedKind, bs.visitedKind, `${label} visitedKind`);
  assertListEqual(cs.elemRows, bs.elemRows, `${label} elemRows`);
  assertListEqual(cs.elemRects, bs.elemRects, `${label} elemRects`);
  assert.equal(cs.rowEntries.length, bs.rowEntries.length, `${label} rowEntries count`);
  for (let i = 0; i < bs.rowEntries.length; i += 1) {
    const ce = cs.rowEntries[i];
    const be = bs.rowEntries[i];
    assert.equal(ce[0], be[0], `${label} rowEntries[${i}] node idx`);
    assert.equal(ce[1] === null, be[1] === null, `${label} rowEntries[${i}] null`);
    if (be[1] !== null) {
      for (let p = 0; p < 3; p += 1) {
        assert.equal(ce[1][p] === null, be[1][p] === null, `${label} triple[${i}][${p}] null`);
        if (be[1][p] !== null) {
          assert.equal(ce[1][p].len, be[1][p].len, `${label} word len`);
          assertListEqual(ce[1][p].data, be[1][p].data, `${label} rowMap[${i}][${p}] words`);
        }
      }
    }
  }
}

function callOutcome(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (err) {
    return { ok: false, name: err && err.name, message: err && err.message };
  }
}

test('M1044 large trees (>256 and >1024 elements) and failure short-circuits match pinned baseline exactly', () => {
  const big = buildLargeTree(1500, 3);
  const configs = [
    { label: 'u32-rows-with-rowOf', rowMode: 'u32' },
    { label: 'mixed-rows-with-rowOf', rowMode: 'mixed' },
    { label: 'u32-rows-rowOf-null', rowMode: 'u32', rowOfNull: true },
    { label: 'rowOf-plain-arrays', rowMode: 'u32', rowOfPlain: true },
  ];
  for (const cfg of configs) {
    const bw = makeSnapshotWalker(big, cfg);
    const cw = makeSnapshotWalker(big, cfg);
    const b = callOutcome(() => baseHookMod.__snapshotStageTreeInputs(big.root, bw.input, bw.rowOf));
    const c = callOutcome(() => curHookMod.__snapshotStageTreeInputs(big.root, cw.input, cw.rowOf));
    assert.equal(c.ok, b.ok, `${cfg.label}: ok flag`);
    assertCallsEqual(cw.calls, bw.calls, `${cfg.label}: exact rowOf/style/layout spy sequence`);
    assertSnapMatches(c.value, b.value, big, cfg.label);
    assert.equal(c.value !== null && c.value.visited.length > 1024, true, `${cfg.label}: exceeded kindCap=1024`);
  }

  const failures = [
    { label: 'bad-style-length-late', opts: { rowMode: 'u32', badStyleNode: big.elements[1200], badStyleValue: new Uint32Array(64) } },
    { label: 'bad-style-nonview-mid', opts: { rowMode: 'mixed', badStyleNode: big.elements[300], badStyleValue: { length: 128 } } },
    {
      label: 'bad-style-NaN-late',
      opts: {
        rowMode: 'arr',
        badStyleNode: big.elements[1100],
        badStyleValue: (() => { const a = Array.from(makeRow(4)); a[17] = NaN; return a; })(),
      },
    },
    { label: 'bad-rowOf-short-triple', opts: { rowMode: 'u32', badRowOfNode: big.elements[777] } },
    { label: 'style-throw-mid', opts: { rowMode: 'u32', throwStyleNode: big.elements[640] } },
  ];
  for (const f of failures) {
    const bw = makeSnapshotWalker(big, f.opts);
    const cw = makeSnapshotWalker(big, f.opts);
    const b = callOutcome(() => baseHookMod.__snapshotStageTreeInputs(big.root, bw.input, bw.rowOf));
    const c = callOutcome(() => curHookMod.__snapshotStageTreeInputs(big.root, cw.input, cw.rowOf));
    assert.deepEqual({ ok: c.ok, name: c.name, message: c.message }, { ok: b.ok, name: b.name, message: b.message }, `${f.label}: outcome`);
    assertCallsEqual(cw.calls, bw.calls, `${f.label}: exact short-circuit spy sequence`);
    if (b.ok) assertSnapMatches(c.value, b.value, big, f.label);

    const bw2 = makeSnapshotWalker(big, { rowMode: 'u32' });
    const cw2 = makeSnapshotWalker(big, { rowMode: 'u32' });
    const b2 = baseHookMod.__snapshotStageTreeInputs(big.root, bw2.input, bw2.rowOf);
    const c2 = curHookMod.__snapshotStageTreeInputs(big.root, cw2.input, cw2.rowOf);
    assertCallsEqual(cw2.calls, bw2.calls, `${f.label}: post-failure calls unaffected`);
    assertSnapMatches(c2, b2, big, `${f.label}: post-failure snapshot clean`);
  }
});

test('M1044 scratch buffers never alias returned snapshots across consecutive builds, early nulls and caller mutations', () => {
  const treeA = buildLargeTree(1500, 11);
  const treeB = buildLargeTree(900, 77);
  const treeC = buildLargeTree(2600, 123);
  const treeSmall = buildLargeTree(5, 999);

  const aw = makeSnapshotWalker(treeA, { rowMode: 'u32' });
  const snapA1 = curHookMod.__snapshotStageTreeInputs(treeA.root, aw.input, aw.rowOf);
  const bwA = makeSnapshotWalker(treeA, { rowMode: 'u32' });
  const baseA1 = baseHookMod.__snapshotStageTreeInputs(treeA.root, bwA.input, bwA.rowOf);
  assertSnapMatches(snapA1, baseA1, treeA, 'initial A');
  const frozenA = summarizeSnap(snapA1);
  const visitedRefsA = snapA1.visited.slice();
  const rowsRefA = snapA1.elemRows;
  const rectsRefA = snapA1.elemRects;
  const kindRefA = snapA1.visitedKind;
  const mapRefA = snapA1.rowMap;

  const seq = [
    [treeB, { rowMode: 'mixed' }],
    [treeSmall, { rowMode: 'u32' }],
    [treeC, { rowMode: 'u32', badRowOfNode: treeC.elements[400] }],
    [treeC, { rowMode: 'u32', badStyleNode: treeC.elements[10] }],
    [treeB, { rowMode: 'u32' }],
  ];
  for (let i = 0; i < seq.length; i += 1) {
    const [t, cfg] = seq[i];
    const w = makeSnapshotWalker(t, cfg);
    curHookMod.__snapshotStageTreeInputs(t.root, w.input, w.rowOf);
    assertSnapMatches(snapA1, baseA1, treeA, `snapA1 unchanged after interleaved call #${i}`);
    assert.equal(snapA1.visited.length, visitedRefsA.length);
    for (let k = 0; k < visitedRefsA.length; k += 1) {
      assert.equal(snapA1.visited[k], visitedRefsA[k], `snapA1.visited[${k}] after call #${i}`);
    }
    assert.equal(snapA1.elemRows, rowsRefA);
    assert.equal(snapA1.elemRects, rectsRefA);
    assert.equal(snapA1.visitedKind, kindRefA);
    assert.equal(snapA1.rowMap, mapRefA);

    const mwCur = makeSnapshotWalker(treeA, { rowMode: 'u32' });
    const mwBase = makeSnapshotWalker(treeA, { rowMode: 'u32' });
    assert.equal(
      curHookMod.__matchStageTreeInputs(treeA.root, mwCur.input, mwCur.rowOf, snapA1),
      baseHookMod.__matchStageTreeInputs(treeA.root, mwBase.input, mwBase.rowOf, baseA1),
      `cached snapA1 still matches treeA after interleaved call #${i}`,
    );
    const mwCur2 = makeSnapshotWalker(treeA, { rowMode: 'u32' });
    assert.equal(
      curHookMod.__matchStageTreeInputs(treeA.root, mwCur2.input, mwCur2.rowOf, snapA1),
      true,
      `cached snapA1 positively matches unchanged treeA after call #${i}`,
    );
    assertCallsEqual(mwCur2.calls, mwBase.calls, `second match walker calls #${i}`);
    assertCallsEqual(mwCur.calls, mwBase.calls, `match walker calls #${i}`);
  }

  const w2 = makeSnapshotWalker(treeA, { rowMode: 'u32' });
  const snapA2 = curHookMod.__snapshotStageTreeInputs(treeA.root, w2.input, w2.rowOf);
  assert.notEqual(snapA2.elemRows, snapA1.elemRows);
  assert.notEqual(snapA2.elemRects, snapA1.elemRects);
  assert.notEqual(snapA2.visitedKind, snapA1.visitedKind);
  assert.notEqual(snapA2.visited, snapA1.visited);
  assert.notEqual(snapA2.rowMap, snapA1.rowMap);

  snapA1.visitedKind[0] = 0;
  snapA1.elemRows.fill(0xdeadbeef);
  snapA1.elemRects.fill(-123);
  snapA1.visited[0] = { marker: true };
  snapA1.rowMap.clear();
  assertSnapMatches(snapA2, baseA1, treeA, 'mutating snapA1 does not touch snapA2');
  assert.equal(curHookMod.__matchStageTreeInputs(treeA.root, w2.input, w2.rowOf, snapA2), true);
});

test('M1044 reentrant snapshot calls from styleRecordV2Of, layoutOf and rowOf match baseline interleaving', () => {
  for (const hookPoint of ['styleRecordV2Of', 'layoutOf', 'rowOf']) {
    const outer = buildLargeTree(1500, 31);
    const innerA = buildLargeTree(1300, 5000);
    const innerB = buildLargeTree(40, 9000);
    const runScenario = (mod) => {
      const log = [];
      const tagOf = (scope, n) => {
        const list = scope === 'outer' ? outer.allNodes : scope === 'A' ? innerA.allNodes : innerB.allNodes;
        return `${scope}:${list.indexOf(n)}`;
      };
      let innerCount = 0;
      const innerResults = [];

      const runInner = (tree, label, makeBad) => {
        const scope = label;
        const w = makeSnapshotWalker(tree, { rowMode: 'mixed' });
        const input = {
          styleRecordV2Of: (n, p) => { log.push(['style', tagOf(scope, n), p ?? null]); return w.input.styleRecordV2Of(n, p); },
          layoutOf: (n) => { log.push(['layout', tagOf(scope, n)]); return w.input.layoutOf(n); },
        };
        const rowOf = (n, p) => { log.push(['rowOf', tagOf(scope, n), p]); return w.rowOf(n, p); };
        const snap = mod.__snapshotStageTreeInputs(tree.root, input, rowOf);
        assert.notEqual(snap, null, `inner ${label} snapshot must not be null`);
        innerResults.push({ label, snap });
      };

      const outerW = makeSnapshotWalker(outer, { rowMode: 'u32' });
      const outerInput = {
        styleRecordV2Of: (n, p) => {
          log.push(['style', tagOf('outer', n), p ?? null]);
          const outerIdx = outer.allNodes.indexOf(n);
          if (hookPoint === 'styleRecordV2Of' && (outerIdx === 0 || outerIdx === 4 || outerIdx === 900)) {
            const which = innerCount++;
            log.push(['enter-inner', which, hookPoint]);
            runInner(which % 2 === 0 ? innerA : innerB, which % 2 === 0 ? 'A' : 'B', false);
            log.push(['leave-inner', which]);
          }
          return outerW.input.styleRecordV2Of(n, p);
        },
        layoutOf: (n) => {
          log.push(['layout', tagOf('outer', n)]);
          const outerIdx = outer.allNodes.indexOf(n);
          if (hookPoint === 'layoutOf' && (outerIdx === 1 || outerIdx === 750)) {
            const which = innerCount++;
            log.push(['enter-inner', which, hookPoint]);
            runInner(which % 2 === 0 ? innerA : innerB, which % 2 === 0 ? 'A' : 'B', false);
            log.push(['leave-inner', which]);
          }
          return outerW.input.layoutOf(n);
        },
      };
      const outerRowOf = (n, p) => {
        log.push(['rowOf', tagOf('outer', n), p]);
        const outerIdx = outer.allNodes.indexOf(n);
        if (hookPoint === 'rowOf' && p === null && (outerIdx === 2 || outerIdx === 1100)) {
          const which = innerCount++;
          log.push(['enter-inner', which, hookPoint]);
          runInner(which % 2 === 0 ? innerA : innerB, which % 2 === 0 ? 'A' : 'B', false);
          log.push(['leave-inner', which]);
        }
        return outerW.rowOf(n, p);
      };

      const outerSnap = mod.__snapshotStageTreeInputs(outer.root, outerInput, outerRowOf);
      return { log, outerSnap, innerResults, outer };
    };

    const b = runScenario(baseHookMod);
    const c = runScenario(curHookMod);
    assertCallsEqual(c.log, b.log, `${hookPoint}: exact interleaved callback order`);
    assert.equal(c.innerResults.length, b.innerResults.length);
    for (let i = 0; i < b.innerResults.length; i += 1) {
      assert.equal(c.innerResults[i].label, b.innerResults[i].label);
      assertSnapMatches(c.innerResults[i].snap, b.innerResults[i].snap, null, `${hookPoint} inner #${i}`);
    }
    assertSnapMatches(c.outerSnap, b.outerSnap, c.outer, `${hookPoint} outer snapshot`);
  }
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
    itemCountInPlan: r.plan && Array.isArray(r.plan.items) ? r.plan.items.length : -1,
    packedLen: r.packed ? r.packed.byteLength : 0,
    buildCount: r.buildCount,
  };
}

function makeAdapterRow(seed) {
  return encodeStyleRecordV2({ display: 'block', width: 100 + (seed % 31), height: 40 + (seed % 7) });
}

function makeAdapterFixture(elemCount, seed) {
  const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', style: {}, attributes: {}, childNodes: [] };
  const rows = new Map([[root, makeAdapterRow(seed)]]);
  const boxes = new Map([[root, { x: 0, y: 0, width: 400, height: 300 }]]);
  const elems = [root];
  let id = 2;
  for (let i = 1; i < elemCount; i += 1) {
    const parent = elems[Math.floor(i / 4)];
    const el = { nodeType: 1, nodeId: id++, tagName: 'DIV', style: {}, attributes: {}, childNodes: [] };
    parent.childNodes.push(el);
    elems.push(el);
    rows.set(el, makeAdapterRow(seed + i));
    boxes.set(el, { x: (i % 40) * 10, y: Math.floor(i / 40) * 20, width: 50, height: 18 });
    if (i % 5 === 0) {
      const t = { nodeType: 3, nodeId: id++, textContent: `T${i}`, childNodes: [] };
      el.childNodes.push(t);
    }
  }
  return {
    root,
    elems,
    rows,
    boxes,
    overrideNode: elems[7],
    overrideRow: makeAdapterRow(seed + 777),
    pseudoTarget: '::before',
    styleOf: () => null,
    textRuns: {
      runs: [{
        text: 'T',
        rect: [0, 0, 20, 12],
        glyphs: [{ rect: [0, 0, 8, 12], uvs: [0, 0, 0.1, 1], textureRef: 1 }],
      }],
    },
  };
}

function runAdapterScenario(mod, withReentrantInner) {
  const adapterA = mod.createRenderPlanCoreAdapter(instantiateCore());
  const adapterB = mod.createRenderPlanCoreAdapter(instantiateCore());
  const adapterInner = mod.createRenderPlanCoreAdapter(instantiateCore());
  const fixtures = {
    A: makeAdapterFixture(360, 10),
    B: makeAdapterFixture(950, 800),
    inner: makeAdapterFixture(24, 4000),
  };
  const log = [];
  const allCalls = [];
  let activeTag = 'init';
  let reenterGuard = false;
  let reenterBudget = 0;
  let innerCounter = 0;

  const makeCallbacks = (fx, tag) => ({
    styleOf: fx.styleOf,
    styleV2: (n, pseudo) => {
      allCalls.push(['styleRecordV2Of', activeTag, tag, n.nodeId, pseudo === undefined ? 'undef' : pseudo]);
      const r = fx.rows.get(n) || null;
      return r ? new Uint32Array(r) : null;
    },
    layout: (n) => {
      allCalls.push(['layoutOf', activeTag, tag, n.nodeId, null]);
      return fx.boxes.get(n) || null;
    },
    rowOf: (node, pseudo) => {
      allCalls.push(['rowOf', activeTag, tag, node.nodeId, pseudo]);
      if (activeTag.startsWith('A-outer-reentrant') && node === fx.overrideNode && pseudo === null
        && withReentrantInner && !reenterGuard && reenterBudget > 0) {
        reenterGuard = true;
        reenterBudget -= 1;
        try {
          innerCounter += 1;
          const innerTag = `inner-${innerCounter}`;
          const prevTag = activeTag;
          activeTag = innerTag;
          let innerInput;
          try {
            innerInput = buildInput(fixtures.inner, innerTag, { reuse: false, ty: innerCounter, overrides: 1 }, 'inner');
          } finally {
            activeTag = prevTag;
          }
          const innerRes = adapterInner.tryBuild(innerInput);
          log.push({ kind: 'inner-build', innerCounter, result: snapshotPlanResult(innerRes) });
        } finally {
          reenterGuard = false;
        }
      }
      if (node === fx.overrideNode && pseudo === fx.pseudoTarget) return fx.overrideRow;
      return null;
    },
    textProvider: (n) => {
      allCalls.push(['textRunsProvider', activeTag, tag, n.nodeId, null]);
      return n && n.nodeType === 3 ? fx.textRuns : null;
    },
  });

  const cbs = {
    A: makeCallbacks(fixtures.A, 'A'),
    B: makeCallbacks(fixtures.B, 'B'),
    inner: makeCallbacks(fixtures.inner, 'inner'),
  };

  function buildInput(fx, activeLabel, step, key) {
    activeTag = activeLabel;
    const cb = cbs[key];
    const hsTables = createSideTables();
    hsTables.transforms.push({
      matrix: [1, 0, 0, 1, 0, Math.fround(step.ty || 0)],
      originX: { unit: 0, value: 0 }, originY: { unit: 0, value: 0 }, originZ: { unit: 0, value: 0 },
      translatePercentX: 0, translatePercentY: 0, translatePercentCrossX: 0, translatePercentCrossY: 0,
      perspective: { unit: 0, value: 0 },
    });
    return {
      root: fx.root,
      viewport: { width: 400, height: 300, dpr: 1, scrollX: 0, scrollY: 0 },
      styleOf: cb.styleOf,
      layoutOf: cb.layout,
      styleRecordV2Of: cb.styleV2,
      textRunsProvider: cb.textProvider,
      hostSampledAnimation: {
        active: true,
        rowOf: cb.rowOf,
        sideTables: hsTables,
        animationMeta: { count: 1, runningCount: 1, timeMs: 1000 + (step.ty || 0) * 16 },
        transitionMeta: null,
        stats: { visits: 20, sampled: 20, overridesApplied: step.overrides ?? 1 },
      },
      reuseStagingSideTablesOnly: step.reuse === true,
    };
  }

  const steps = [
    { label: 'A-initial-full', which: 'A', reuse: false, overrides: 1, ty: 0 },
    { label: 'A-fallback-reuse-hit', which: 'A', reuse: true, overrides: 1, ty: 1 },
    { label: 'B-full-build-larger-tree', which: 'B', reuse: false, overrides: 1, ty: 2 },
    { label: 'B-fallback-reuse-hit', which: 'B', reuse: true, overrides: 1, ty: 3 },
    { label: 'A-revisit-after-B-overwrote-scratch', which: 'A', reuse: true, overrides: 1, ty: 4 },
    { label: 'A-layout-mutation-forces-full-rebuild', which: 'A', reuse: true, overrides: 1, ty: 5, mutateBox: true },
    { label: 'A-reuse-after-rebuild', which: 'A', reuse: true, overrides: 1, ty: 6 },
    { label: 'A-outer-reentrant-full', which: 'A', reuse: false, overrides: 1, ty: 7, reenterBudget: 3 },
    { label: 'A-reuse-after-reentrant-outer', which: 'A', reuse: true, overrides: 1, ty: 8 },
    { label: 'B-reuse-after-A-rebuilds', which: 'B', reuse: true, overrides: 1, ty: 9 },
  ];

  try {
    for (const step of steps) {
      const fx = fixtures[step.which];
      if (step.mutateBox) {
        const b = fx.boxes.get(fx.elems[20]);
        fx.boxes.set(fx.elems[20], { ...b, width: b.width + 13 });
      }
      const prevCallStart = allCalls.length;
      const prevInnerLen = log.length;
      reenterBudget = step.reenterBudget || 0;
      const input = buildInput(fx, step.label, step, step.which);
      const adapter = step.which === 'A' ? adapterA : adapterB;
      let res;
      try {
        res = adapter.tryBuild(input);
      } finally {
        reenterBudget = 0;
      }
      const perFrame = [];
      for (let i = prevCallStart; i < allCalls.length; i += 1) {
        const c = allCalls[i];
        if (c[1] === step.label) perFrame.push([c[0], c[2], c[3], c[4]]);
      }
      log.push({
        kind: 'frame',
        label: step.label,
        hadInner: log.length > prevInnerLen,
        counts: {
          text: perFrame.filter((c) => c[0] === 'textRunsProvider').length,
          style: perFrame.filter((c) => c[0] === 'styleRecordV2Of').length,
          layout: perFrame.filter((c) => c[0] === 'layoutOf').length,
          rowOf: perFrame.filter((c) => c[0] === 'rowOf').length,
        },
        calls: perFrame,
        result: snapshotPlanResult(res),
      });
    }
  } finally {
    adapterA.dispose();
    adapterB.dispose();
    adapterInner.dispose();
  }
  return log;
}

function assertAdapterLogsEqual(curLog, baseLog, label) {
  assert.equal(curLog.length, baseLog.length, label + ': log length');
  for (let i = 0; i < baseLog.length; i += 1) {
    const c = curLog[i];
    const b = baseLog[i];
    assert.equal(c.kind, b.kind, label + ': entry kind');
    assert.deepEqual(c.result, b.result, label + ': entry ' + i + ' result');
    if (b.kind === 'frame') {
      assert.equal(c.label, b.label);
      assert.equal(c.hadInner, b.hadInner, label + '[' + i + '] hadInner');
      assert.equal(c.counts.text, b.counts.text, label + '[' + i + '] text calls');
      assert.equal(c.counts.style, b.counts.style, label + '[' + i + '] style calls');
      assert.equal(c.counts.layout, b.counts.layout, label + '[' + i + '] layout calls');
      assert.equal(c.counts.rowOf, b.counts.rowOf, label + '[' + i + '] rowOf calls');
      assertCallsEqual(c.calls, b.calls, label + '[' + i + '] call sequence');
    } else {
      assert.equal(c.innerCounter, b.innerCounter, label + '[' + i + '] innerCounter');
    }
  }
}

test('M1044 public adapter staging cache stays independent across trees and public reentrant builds', () => {
  const baseLog = runAdapterScenario(baseProdMod, true);
  const curLog = runAdapterScenario(curProdMod, true);
  assertAdapterLogsEqual(curLog, baseLog, 'public adapter scenario');

  const frames = Object.fromEntries(curLog.filter((e) => e.kind === 'frame').map((e) => [e.label, e]));
  for (const [label, f] of Object.entries(frames)) {
    assert.equal(f.result.ok, true, label + ': build must succeed (' + (f.result.message || '') + ')');
  }
  assert.equal(frames['A-fallback-reuse-hit'].counts.text, 0, 'A reuse walks snapshot and skips full text restage');
  assert.ok(frames['A-fallback-reuse-hit'].counts.style > 0 && frames['A-fallback-reuse-hit'].counts.rowOf > 0, 'A reuse ran matchStageTreeInputs');
  assert.equal(frames['B-fallback-reuse-hit'].counts.text, 0, 'B reuse hits its own cache');
  assert.equal(frames['A-revisit-after-B-overwrote-scratch'].counts.text, 0, 'A cache still matches after B larger tree build overwrote scratch');
  assert.ok(frames['A-layout-mutation-forces-full-rebuild'].counts.text > 0, 'mutated A rect breaks snapshot match and restages text');
  assert.equal(frames['A-reuse-after-rebuild'].counts.text, 0, 'A re-recorded snapshot matches next frame');
  const reentrantFrame = frames['A-outer-reentrant-full'];
  assert.equal(reentrantFrame.hadInner, true, 'inner public build ran from outer rowOf during snapshot');
  assert.ok(curLog.some((e) => e.kind === 'inner-build'), 'inner build logged');
  assert.equal(frames['A-reuse-after-reentrant-outer'].counts.text, 0, 'A outer cache intact after reentrant inner build');
  assert.equal(frames['B-reuse-after-A-rebuilds'].counts.text, 0, 'B cache untouched by A rebuilds and inner builds');

  const noReenterBase = runAdapterScenario(baseProdMod, false);
  const noReenterCur = runAdapterScenario(curProdMod, false);
  assertAdapterLogsEqual(noReenterCur, noReenterBase, 'no-reenter adapter scenario');
});
