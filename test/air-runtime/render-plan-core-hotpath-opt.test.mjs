// M1078 RPCOREHOTPATH: differential parity for matchStageTreeInputs,
// matchRowOfTripleInline, and decodeKernelOutputs against a pinned git sha.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as prodMod from '../../src/air-runtime/render-plan-core.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';

const BASE_SHA = '1202bf096488fd98496b4f1bf36e58d7488f3a3c';
const MODULE_REL = 'src/air-runtime/render-plan-core.mjs';
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const OUT_DIR = path.join(REPO_ROOT, 'out');
fs.mkdirSync(OUT_DIR, { recursive: true });

const HOOK_EXPORTS = [
  'matchStageTreeInputs as __matchStageTreeInputs',
  'matchRowOfTripleInline as __matchRowOfTripleInline',
  'snapshotStageTreeInputs as __snapshotStageTreeInputs',
  'decodeKernelOutputs as __decodeKernelOutputs',
  'matchCoercedWordsInline as __matchCoercedWordsInline',
  'matchStageRectInline as __matchStageRectInline',
].join(', ');

const CAPTURE_HOOK = 'globalThis.__m1078LastDecodeOut = out;';
function instrumentDecode(source) {
  const needle = 'function decodeKernelOutputs(out) {';
  assert.ok(source.includes(needle), 'decodeKernelOutputs signature found');
  return source.replace(needle, `${needle} ${CAPTURE_HOOK}`);
}

function writeModuleMirror(mirrorSrcDir, relName, source) {
  const absFile = path.join(mirrorSrcDir, 'air-runtime', relName);
  fs.writeFileSync(absFile, source, 'utf8');
  return absFile;
}

const MIRROR_ROOT = fs.mkdtempSync(path.join(OUT_DIR, '.m1078-oracle-'));
const MIRROR_SRC = path.join(MIRROR_ROOT, 'src');
fs.cpSync(path.join(REPO_ROOT, 'src'), MIRROR_SRC, { recursive: true });

let cleanedUp = false;
function cleanup() {
  if (cleanedUp) return;
  cleanedUp = true;
  fs.rmSync(MIRROR_ROOT, { recursive: true, force: true });
}
after(cleanup);
process.on('exit', cleanup);

const baseSource = execFileSync('git', ['show', `${BASE_SHA}:${MODULE_REL}`], {
  cwd: REPO_ROOT,
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
});
const curSource = fs.readFileSync(path.join(REPO_ROOT, MODULE_REL), 'utf8');

const prefix = `export { ${HOOK_EXPORTS} };\n`;
const baseHookPath = writeModuleMirror(MIRROR_SRC, 'render-plan-core-m1078-base-hook.mjs', instrumentDecode(prefix + baseSource));
const baseProdPath = writeModuleMirror(MIRROR_SRC, 'render-plan-core-m1078-base-prod.mjs', baseSource);
const curHookPath = writeModuleMirror(MIRROR_SRC, 'render-plan-core-m1078-cur-hook.mjs', instrumentDecode(prefix + curSource));

const baseHookMod = await import(pathToFileURL(baseHookPath).href);
const baseProdMod = await import(pathToFileURL(baseProdPath).href);
const curHookMod = await import(pathToFileURL(curHookPath).href);

// Build a mutated module that deliberately skips the pseudo slots in matchRowOfTripleInline.
const origRowFnStart = curSource.indexOf('function matchRowOfTripleInline(');
const origRowFnEnd = curSource.indexOf('\nfunction matchStageTreeInputs(', origRowFnStart);
const mutatedRowFn = `function matchRowOfTripleInline(rowOf, node, prevTriple) {
  return true;
}
`;
const mutantSource = curSource.slice(0, origRowFnStart) + mutatedRowFn + curSource.slice(origRowFnEnd);
const mutantHookPath = writeModuleMirror(MIRROR_SRC, 'render-plan-core-m1078-mutant-hook.mjs', instrumentDecode(prefix + mutantSource));
const mutantMod = await import(pathToFileURL(mutantHookPath).href);

const WASM_BYTES = fs.readFileSync(path.join(REPO_ROOT, 'crates/audit-core/dist/audit_core.wasm'));
const WASM_MODULE = new WebAssembly.Module(WASM_BYTES);

function instantiateCore() {
  const instance = new WebAssembly.Instance(WASM_MODULE, {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

function makeRow(seed = 0, spec = {}) {
  const row = encodeStyleRecordV2({
    display: 'block',
    opacity: 1,
    fontSize: 16,
    width: 100 + (seed % 23),
    height: 24 + (seed % 11),
    borderTopWidth: seed % 3,
    ...spec,
  });
  row[89] = (seed * 37) & 255;
  row[90] = (seed * 53) & 255;
  row[91] = (seed * 71) & 255;
  row[92] = 255;
  row[93] = 20; row[94] = 30; row[95] = 40; row[96] = 255;
  return row;
}

function callOutcome(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (err) {
    return { ok: false, name: err && err.name, code: err && err.code, message: err && err.message };
  }
}

function collectNodes(root) {
  const out = [];
  const stack = [root];
  while (stack.length > 0) {
    const n = stack.pop();
    out.push(n);
    if (n && typeof n === 'object') {
      const kids = Array.isArray(n.childNodes) ? n.childNodes : (Array.isArray(n.children) ? n.children : null);
      if (kids) for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
    }
  }
  return out;
}

function makeTreeScenario(kind) {
  let nextId = 1;
  const mk = (parent, props = {}, kidsKey = 'childNodes') => {
    const n = { nodeId: nextId++, tagName: 'DIV', style: {}, attributes: {}, ...props };
    if (kidsKey) n[kidsKey] = [];
    if (parent) {
      if (Array.isArray(parent.childNodes)) parent.childNodes.push(n);
      else if (Array.isArray(parent.children)) parent.children.push(n);
    }
    return n;
  };
  let root;
  if (kind === 'clean') {
    root = mk(null, { nodeType: 1 });
    for (let i = 0; i < 30; i += 1) {
      const p = (i % 3 === 0 || root.childNodes.length === 0) ? root : root.childNodes[i % root.childNodes.length];
      const c = mk(p, { nodeType: 1 });
      if (i % 4 === 0) mk(c, { nodeType: 3, tagName: '#text', textContent: `t${i}` });
    }
  } else if (kind === 'dirty-branch') {
    root = mk(null, { nodeType: 1, childNodes: [], children: [] });
    for (let i = 0; i < 45; i += 1) {
      const parent = root;
      const targetArr = i % 3 === 0 ? parent.children : parent.childNodes;
      const n = {
        nodeId: nextId++,
        nodeType: i % 7 === 0 ? 3 : (i % 11 === 0 ? undefined : 1),
        tagName: 'SPAN',
        ...(i % 5 === 0 ? { childNodes: targetArr === parent.childNodes ? [] : 'not-array' } : {}),
        ...(i % 5 === 1 ? { children: [] } : {}),
      };
      targetArr.push(n);
      if (i % 6 === 0) targetArr.push(null, 42, 'junk', undefined);
    }
    root.childNodes.push(function fnNode() {});
    root.childNodes[root.childNodes.length - 1].nodeType = 3;
  } else if (kind === 'pseudo-deep') {
    root = mk(null, { nodeType: 1 });
    let cur = root;
    for (let d = 0; d < 180; d += 1) cur = mk(cur, { nodeType: d % 9 === 0 ? 3 : 1 });
    for (let b = 0; b < 12; b += 1) {
      const sib = mk(root, { nodeType: 1 });
      mk(sib, { nodeType: 3, textContent: `leaf-${b}` });
    }
  } else {
    throw new Error(`unknown scenario ${kind}`);
  }

  const nodes = collectNodes(root);
  const rows = new Map();
  const rects = new Map();
  const rowOfRows = new Map();
  const layoutModes = ['xywh', 'wh', 'arr', 'f64', 'u32view', 'leftTop', 'null', 'throw', 'nonfinite'];
  for (let i = 0; i < nodes.length; i += 1) {
    const n = nodes[i];
    const isElem = n && typeof n === 'object' && (n.nodeType === 1 || typeof n.nodeType !== 'number');
    rows.set(n, isElem ? makeRow(i) : null);
    const lm = layoutModes[i % layoutModes.length];
    if (lm === 'xywh') rects.set(n, { x: i, y: i * 2, width: 100, height: 20 });
    else if (lm === 'wh') rects.set(n, { x: i, y: i * 2, w: 90, h: 18 });
    else if (lm === 'arr') rects.set(n, [i, i * 2, 80, 16]);
    else if (lm === 'f64') rects.set(n, new Float64Array([i, i * 2, 70, 15]));
    else if (lm === 'u32view') rects.set(n, new Uint32Array([i, i * 2, 60, 12]));
    else if (lm === 'leftTop') rects.set(n, { left: i, top: i * 2, width: 50, height: 10 });
    else if (lm === 'null') rects.set(n, null);
    else if (lm === 'nonfinite') rects.set(n, { x: NaN, y: 0, width: 10, height: 10 });
    else rects.set(n, 'THROW');
    if (isElem && (i % 4 === 1)) {
      rowOfRows.set(n, { pseudo: i % 8 === 1 ? '::before' : '::after', row: i % 12 === 1 ? makeRow(i + 500) : null });
    }
  }

  const makeProviders = (calls, mut = {}) => ({
    styleRecordV2Of: (node, pseudo) => {
      calls.push(['styleRecordV2Of', nodes.indexOf(node), pseudo === undefined ? 'undef' : pseudo]);
      if (mut.throwStyleNode === node) throw new Error('style boom');
      const r = rows.get(node);
      if (!r) return mut.nullStyleNode === node ? null : r;
      if (mut.badStyleNode === node) return mut.badStyleValue;
      if (mut.plainStyleArrays) return Array.from(r);
      return r;
    },
    layoutOf: (node) => {
      calls.push(['layoutOf', nodes.indexOf(node)]);
      const v = rects.get(node);
      if (v === 'THROW') throw new Error('layout boom');
      if (mut.movedLayoutNode === node) return { x: 9999, y: 8888, width: 5, height: 5 };
      return v ?? null;
    },
  });

  const makeRowOf = (calls, mut = {}) => {
    if (mut.rowOfNullFn) return null;
    return (node, pseudo) => {
      calls.push(['rowOf', nodes.indexOf(node), pseudo === undefined ? 'undef' : pseudo]);
      if (mut.throwRowOfAt !== undefined && calls.filter((c) => c[0] === 'rowOf').length - 1 === mut.throwRowOfAt) {
        throw new Error('rowOf boom');
      }
      if (mut.rowOfMode === 'null-return') return null;
      const info = rowOfRows.get(node);
      if (!info || pseudo !== info.pseudo) {
        if (mut.rowOfExtraNode === node && pseudo === null) return makeRow(777);
        return null;
      }
      if (!info.row) return null;
      if (mut.rowOfMode === 'wrapper') return { row: info.row };
      if (mut.rowOfMode === 'plain') return Array.from(info.row);
      if (mut.rowOfMode === 'f64') return new Float64Array(info.row);
      return info.row;
    };
  };

  const snapCalls = [];
  const snapInput = makeProviders(snapCalls);
  const snapRowOf = kind === 'dirty-branch' ? makeRowOf(snapCalls, { rowOfMode: 'wrapper' }) : makeRowOf(snapCalls);
  const snap = baseHookMod.__snapshotStageTreeInputs(root, snapInput, snapRowOf);
  return { root, nodes, rows, rects, rowOfRows, makeProviders, makeRowOf, snap };
}

test('M1078 exports, fn.length, and baseline sha pin match', () => {
  const baseExportNames = Object.keys(baseProdMod).sort();
  const prodExportNames = Object.keys(prodMod).sort();
  assert.deepEqual(prodExportNames, baseExportNames, 'export name set matches pinned baseline');
  for (const key of baseExportNames) {
    if (typeof baseProdMod[key] === 'function') {
      assert.equal(prodMod[key].length, baseProdMod[key].length, `fn.length of ${key}`);
    }
  }
  assert.equal(prodMod.createRenderPlanCoreAdapter.length, 1);
  assert.equal(prodMod.preparePlanInput.length, 1);
  assert.equal(prodMod.normalizeStyleRowForKernel.length, 2);
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
});

test('M1078 matchRowOfTripleInline and matchStageRectInline match baseline across row/rect shapes and exceptions', () => {
  const baseRow = makeRow(7);
  const u32 = new Uint32Array(baseRow);
  const variants = [
    ['null', null], ['undefined', undefined], ['zero', 0], ['string', 'abc'],
    ['u32', u32], ['plain-arr', Array.from(u32)], ['f64', new Float64Array(u32)],
    ['wrap-u32', { row: u32 }], ['wrap-arr', { row: Array.from(u32) }],
    ['wrap-empty', {}], ['wrap-null', { row: null }], ['short-arr', [1, 2, 3]],
    ['long-arr', Array.from(u32).concat([0])], ['obj-len128', { length: 128 }],
    ['str-arr', Array.from(u32, (v) => String(v))], ['nan-arr', (() => { const a = Array.from(u32); a[5] = NaN; return a; })()],
    ['float-arr', (() => { const a = Array.from(u32); a[5] = 1.5; return a; })()],
  ];
  const prevTriples = [
    ['null', null], ['undef', undefined], ['all-null', [null, null, null]],
    ['p0-u32', [u32, null, null]], ['p1-u32', [null, u32, null]], ['p2-arr', [null, null, Array.from(u32)]],
  ];
  for (const [pLabel, prev] of prevTriples) {
    for (const [vLabel, v] of variants) {
      for (const pseudoFilter of ['all', 'null-only', 'before-only', 'after-only']) {
        const runWith = (mod) => {
          const calls = [];
          const rowOf = (node, pseudo) => {
            calls.push([node, pseudo]);
            if (pseudoFilter === 'null-only' && pseudo !== null) return null;
            if (pseudoFilter === 'before-only' && pseudo !== '::before') return null;
            if (pseudoFilter === 'after-only' && pseudo !== '::after') return null;
            return v;
          };
          const outcome = callOutcome(() => mod.__matchRowOfTripleInline(rowOf, { nodeType: 1 }, prev));
          return { outcome, calls };
        };
        const b = runWith(baseHookMod);
        const c = runWith(curHookMod);
        assert.deepEqual(c, b, `matchRowOfTripleInline prev=${pLabel} v=${vLabel} mode=${pseudoFilter}`);
      }
    }
  }

  const makeFakeProtoU32 = (source) => {
    const fake = Object.create(Uint32Array.prototype);
    Object.defineProperty(fake, 'length', { value: 128, enumerable: true });
    for (let i = 0; i < 128; i += 1) fake[i] = source[i];
    return fake;
  };
  assert.equal(ArrayBuffer.isView(makeFakeProtoU32(u32)), false);

  const exoticRawFactories = [
    ['proxy-u32-wrapped', (log) => ({
      row: new Proxy(u32, {
        get(t, k) { log.push(['proxy-get', String(k)]); return Reflect.get(t, k, t); },
      }),
    })],
    ['direct-proxy-u32', (log) => new Proxy(u32, {
      get(t, k) { log.push(['proxy-get', String(k)]); return Reflect.get(t, k, t); },
    })],
    ['proxy-length-128-lying', (log) => ({
      row: new Proxy(u32, {
        get(t, k) { log.push(['proxy-get', String(k)]); return k === 'length' ? 128 : Reflect.get(t, k, t); },
      }),
    })],
    ['fake-proto-u32-wrapped', () => ({ row: makeFakeProtoU32(u32) })],
    ['fake-proto-u32-direct', () => makeFakeProtoU32(u32)],
    ['array-proxy-wrapped', (log) => ({
      row: new Proxy(Array.from(u32), {
        get(t, k) { log.push(['arr-proxy-get', String(k)]); return Reflect.get(t, k); },
      }),
    })],
  ];
  const exoticPrevFactories = [
    ['prev-u32', () => [new Uint32Array(u32), null, null]],
    ['prev-null-triple', () => [null, null, null]],
    ['prev-proxy-u32', (log) => [new Proxy(u32, {
      get(t, k) { log.push(['prev-proxy-get', String(k)]); return Reflect.get(t, k, t); },
    }), null, null]],
    ['prev-fake-proto', () => [makeFakeProtoU32(u32), null, null]],
    ['prev-array', () => [Array.from(u32), null, null]],
  ];
  for (const [pLabel, makePrev] of exoticPrevFactories) {
    for (const [vLabel, makeVal] of exoticRawFactories) {
      const runExotic = (mod) => {
        const log = [];
        const prev = makePrev(log);
        const val = makeVal(log);
        const node = { nodeType: 1 };
        const calls = [];
        const rowOf = (n, pseudo) => {
          calls.push([pseudo]);
          return pseudo === null ? val : null;
        };
        const outcome = callOutcome(() => mod.__matchRowOfTripleInline(rowOf, node, prev));
        return { outcome, calls, log };
      };
      assert.deepEqual(runExotic(curHookMod), runExotic(baseHookMod), `exotic matchRowOfTripleInline prev=${pLabel} val=${vLabel}`);
    }
  }

  {
    const root = { nodeType: 1, nodeId: 1, childNodes: [{ nodeType: 1, nodeId: 2, childNodes: [] }] };
    const input = { styleRecordV2Of: () => u32, layoutOf: () => ({ x: 1, y: 2, width: 30, height: 40 }) };
    const snap = baseHookMod.__snapshotStageTreeInputs(root, input, () => Array.from(u32));
    assert.ok(snap !== null);
    for (const [label, makeVal] of exoticRawFactories) {
      const runTree = (mod) => {
        const log = [];
        const val = makeVal(log);
        const calls = [];
        const rowOf = (n, pseudo) => {
          calls.push([pseudo]);
          return pseudo === null && n === root.childNodes[0] ? val : null;
        };
        const outcome = callOutcome(() => mod.__matchStageTreeInputs(root, input, rowOf, snap));
        return { outcome, calls, log };
      };
      const b = runTree(baseHookMod);
      const c = runTree(curHookMod);
      assert.deepEqual(c, b, `matchStageTreeInputs exotic ${label}`);
      if (label !== 'array-proxy-wrapped') {
        assert.equal(b.outcome.value, false, `baseline rejects ${label} on matchStageTreeInputs`);
      }
    }
  }
  const throwRowOf = () => { throw new Error('rowOf throws'); };
  assert.deepEqual(
    callOutcome(() => curHookMod.__matchRowOfTripleInline(throwRowOf, {}, null)),
    callOutcome(() => baseHookMod.__matchRowOfTripleInline(throwRowOf, {}, null)),
  );

  const snapRects = new Float64Array([1, 10, 20, 30, 40, 0, 0, 0, 0, 0]);
  const rectInputs = [
    null, undefined, 0, false, 'str', [], [1, 2], [10, 20, 30, 40], ['10', '20', '30', '40'],
    new Float32Array([10, 20, 30, 40]), new Float64Array([10, 20, 30, 40]), new Uint32Array([10, 20, 30, 40]),
    new Uint8Array([10, 20, 30, 40]), new Int32Array([10, 20, 30, 40]), new Float64Array([NaN, 20, 30, 40]),
    new Float64Array([1, 2]), new DataView(new ArrayBuffer(32)),
    { x: 10, y: 20, width: 30, height: 40 }, { x: 10, y: 20, w: 30, h: 40 },
    { left: 10, top: 20, width: 30, height: 40 }, { left: 10, top: 20, w: 30, h: 40 },
    { x: 10, y: 20, width: undefined, height: 40, w: 30, h: 40 },
    { x: '10', y: '20', width: '30', height: '40' }, { x: 0, y: 0, w: 0, h: 0 },
  ];
  for (let i = 0; i < rectInputs.length; i += 1) {
    for (const base of [0, 5, 50]) {
      const a = callOutcome(() => curHookMod.__matchStageRectInline(rectInputs[i], snapRects, base));
      const b = callOutcome(() => baseHookMod.__matchStageRectInline(rectInputs[i], snapRects, base));
      assert.deepEqual(a, b, `rect #${i} @${base}`);
    }
  }
  const getterThrowRect = Object.defineProperty({}, 'x', { get() { throw new Error('x getter'); } });
  assert.deepEqual(
    callOutcome(() => curHookMod.__matchStageRectInline(getterThrowRect, snapRects, 0)),
    callOutcome(() => baseHookMod.__matchStageRectInline(getterThrowRect, snapRects, 0)),
  );
});

test('M1078 matchStageTreeInputs parity on clean/dirty/multi-branch/pseudo/deep trees, exceptions, and rowOf null', () => {
  const scenarios = ['clean', 'dirty-branch', 'pseudo-deep'];
  const variants = [
    ['clean', {}],
    ['plain-style-arrays', { plainStyleArrays: true }],
    ['rowof-plain', { rowOfMode: 'plain' }],
    ['rowof-wrapper', { rowOfMode: 'wrapper' }],
    ['rowof-f64', { rowOfMode: 'f64' }],
    ['rowof-null-fn', { rowOfNullFn: true }],
    ['rowof-null-return', { rowOfMode: 'null-return' }],
    ['rowof-extra', { rowOfExtraNode: 'firstElem' }],
    ['throw-rowof-0', { throwRowOfAt: 0 }],
    ['throw-rowof-8', { throwRowOfAt: 8 }],
    ['bad-style-len', { badStyleIdx: 1, badStyleValue: new Uint32Array(5) }],
    ['bad-style-obj', { badStyleIdx: 0, badStyleValue: { length: 128 } }],
    ['null-style-2', { nullStyleIdx: 2 }],
    ['throw-style-1', { throwStyleIdx: 1 }],
    ['moved-layout-2', { movedLayoutIdx: 2 }],
    ['bad-snap-type', { tamperSnapKind: true }],
    ['bad-snap-rects', { tamperSnapRects: true }],
  ];
  for (const sc of scenarios) {
    const s = makeTreeScenario(sc);
    const firstElem = s.nodes.find((n) => n && typeof n === 'object' && (n.nodeType === 1 || typeof n.nodeType !== 'number'));
    const elems = s.nodes.filter((n) => n && typeof n === 'object' && (n.nodeType === 1 || typeof n.nodeType !== 'number'));
    for (const [label, opts] of variants) {
      const runSide = (mod) => {
        const snapCopy = {
          ...s.snap,
          visited: s.snap.visited.slice(),
          visitedKind: new Uint8Array(s.snap.visitedKind),
          rowMap: new Map(s.snap.rowMap),
          elemRows: new Uint32Array(s.snap.elemRows),
          elemRects: new Float64Array(s.snap.elemRects),
        };
        if (opts.tamperSnapKind && snapCopy.visitedKind.length > 0) snapCopy.visitedKind[0] ^= 1;
        if (opts.tamperSnapRects && snapCopy.elemRects.length >= 2) snapCopy.elemRects[1] += 123;
        const calls = [];
        const m = {
          ...opts,
          rowOfExtraNode: opts.rowOfExtraNode === 'firstElem' ? firstElem : undefined,
          badStyleNode: opts.badStyleIdx !== undefined ? elems[opts.badStyleIdx] : undefined,
          nullStyleNode: opts.nullStyleIdx !== undefined ? elems[opts.nullStyleIdx] : undefined,
          throwStyleNode: opts.throwStyleIdx !== undefined ? elems[opts.throwStyleIdx] : undefined,
          movedLayoutNode: opts.movedLayoutIdx !== undefined ? elems[opts.movedLayoutIdx] : undefined,
        };
        const input = s.makeProviders(calls, m);
        const rowOf = s.makeRowOf(calls, m);
        const out = callOutcome(() => mod.__matchStageTreeInputs(s.root, input, rowOf, snapCopy));
        return { out, calls };
      };
      const b = runSide(baseHookMod);
      const c = runSide(curHookMod);
      assert.deepEqual(c, b, `${sc}/${label}: result + short-circuit call sequence`);
    }

    // Structural mutations against clean snapshot
    for (const mutation of ['swap-first-two', 'append-child', 'drop-first-child', 'change-nodeType']) {
      const runMut = (mod) => {
        const r = makeTreeScenario(sc);
        const kids = r.root.childNodes || r.root.children;
        if (mutation === 'swap-first-two' && kids.length >= 2) { const t = kids[0]; kids[0] = kids[1]; kids[1] = t; }
        if (mutation === 'append-child') kids.push({ nodeType: 1, nodeId: 99999 });
        if (mutation === 'drop-first-child' && kids.length > 0) kids.shift();
        if (mutation === 'change-nodeType' && kids.length > 0 && kids[0] && typeof kids[0] === 'object') kids[0].nodeType = 3;
        const calls = [];
        const input = r.makeProviders(calls);
        const rowOf = r.makeRowOf(calls);
        return { out: callOutcome(() => mod.__matchStageTreeInputs(r.root, input, rowOf, r.snap)), calls };
      };
      assert.deepEqual(runMut(curHookMod), runMut(baseHookMod), `${sc} structural mutation ${mutation}`);
    }

    // null root and malformed snap
    for (const badRoot of [null, undefined, 42, 'x']) {
      assert.deepEqual(
        callOutcome(() => curHookMod.__matchStageTreeInputs(badRoot, s.makeProviders([]), null, s.snap)),
        callOutcome(() => baseHookMod.__matchStageTreeInputs(badRoot, s.makeProviders([]), null, s.snap)),
      );
    }
  }
});

const jclone = (v) => (v === undefined ? null : JSON.parse(JSON.stringify(v)));

function summarizePlan(rawRes) {
  const res = rawRes && rawRes.result && rawRes.result.plan ? rawRes.result : rawRes;
  if (!res || !res.plan || res.ok !== true) {
    return { ok: res ? res.ok : res, status: res && res.status, code: res && res.code, message: res && res.message, unsupportedFeature: res && res.unsupportedFeature, hasResult: Boolean(rawRes && rawRes.result) };
  }
  const keys = [
    'ok', 'status', 'mode', 'planVersion', 'itemCount', 'instanceCount', 'batchCount',
    'drawItemCount', 'unsupportedFeature', 'unsupportedNode', 'protocolError',
    'filterStateCount', 'filterStepCount', 'filterFunctionCount', 'filterMatrixCount',
    'filterStepMatrixCount', 'groupCount', 'imageItemCount', 'bgLayerInfoCount',
    'bgGeometryCount', 'bgConicCount', 'itemInstanceRangeCount',
  ];
  const summary = {};
  for (const k of keys) summary[k] = res[k];
  summary.items = JSON.parse(JSON.stringify(res.items));
  summary.planItems = JSON.parse(JSON.stringify(res.plan.items));
  summary.drawPlanItems = JSON.parse(JSON.stringify(res.drawPlan.items));
  summary.boxes = JSON.parse(JSON.stringify(res.plan.boxes));
  summary.groups = JSON.parse(JSON.stringify(res.plan.groups));
  summary.filters = JSON.parse(JSON.stringify(res.plan.filters));
  summary.backdropBlurs = JSON.parse(JSON.stringify(res.plan.backdropBlurs));
  summary.backgroundLayers = JSON.parse(JSON.stringify(res.plan.backgroundLayers));
  summary.textDecorations = JSON.parse(JSON.stringify(res.plan.textDecorations));
  summary.selectionHighlights = JSON.parse(JSON.stringify(res.plan.selectionHighlights));
  summary.images = JSON.parse(JSON.stringify(res.plan.images));
  summary.texturePages = res.plan.texturePages;
  summary.drawBoxes = JSON.parse(JSON.stringify(res.drawPlan.boxes));
  summary.drawImages = JSON.parse(JSON.stringify(res.drawPlan.images));
  summary.drawBackgroundLayers = JSON.parse(JSON.stringify(res.drawPlan.backgroundLayers));
  summary.drawTextRuns = JSON.parse(JSON.stringify(res.drawPlan.textRuns));
  summary.itemWords = Array.from(res.itemWords || []);
  summary.itemMatrices = JSON.parse(JSON.stringify(res.itemMatrices));
  summary.instances = Array.from(res.instances || []);
  summary.drawInstances = Array.from(res.drawPacked ? res.drawPacked.buffer : []);
  summary.drawItems = Array.from(res.drawItems || []);
  summary.batches = JSON.parse(JSON.stringify(res.batches));
  summary.buildCount = res.buildCount;
  summary.packedBatches = JSON.parse(JSON.stringify(res.packed && res.packed.batches));
  return summary;
}

function makeDecodeRichScene(sceneSeed) {
  const sideTables = createSideTables();
  sideTables.filters.push({
    steps: [
      { kind: 1, value: 2.5, blur: 0, offsetX: 0, offsetY: 0, color: [0, 0, 0, 0], resourceId: 0, shadowRef: 0 },
      { kind: 2, value: 1.1, blur: 0, offsetX: 0, offsetY: 0, color: [0, 0, 0, 0], resourceId: 0, shadowRef: 0 },
    ],
  });
  sideTables.backdropFilters.push({
    steps: [{ kind: 1, value: 3, blur: 0, offsetX: 0, offsetY: 0, color: [0, 0, 0, 0], resourceId: 0, shadowRef: 0 }],
  });
  sideTables.gradients.push({
    kind: 1, angle: { unit: 1, value: 45 },
    center: { x: { unit: 0, value: 0 }, y: { unit: 0, value: 0 } },
    end: { x: { unit: 0, value: 0 }, y: { unit: 0, value: 0 } },
    shape: 0, sizeKind: 0, sizeX: { unit: 0, value: 0 }, sizeY: { unit: 0, value: 0 },
    stops: [
      { color: [1, 0, 0, 1], offset: { unit: 2, value: 0 } },
      { color: [0, 0, 1, 1], offset: { unit: 2, value: 100 } },
    ],
  });
  const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', parentNode: null, childNodes: [], style: {}, className: 'root', attributes: {}, flags: 0 };
  const rows = new Map();
  const boxes = new Map();
  const extras = new Map();
  const mkRow = (seed, opacity = 1) => {
    const r = makeRow(seed, { opacity });
    r[108] = seed % 3 === 0 ? 1 : 0;
    return r;
  };
  rows.set(root, mkRow(sceneSeed, 1));
  boxes.set(root, { x: 0, y: 0, width: 640, height: 480 });
  let nextId = 2;
  const all = [root];
  const specs = [
    { bg: [0.2, 0.4, 0.6, 1], iso: 'isolate', mix: 'multiply', grad: true },
    { filter: true },
    { backdropFilter: true },
    { textShadow: true },
    { border: true },
    { zIndex: 3, opacity: 0.7 },
  ];
  for (let i = 0; i < 28; i += 1) {
    const parent = i < 6 ? root : all[1 + (i % 6)];
    const node = {
      nodeType: 1, nodeId: nextId++, tagName: i % 9 === 0 ? 'IMG' : 'DIV',
      parentNode: parent, childNodes: [], style: {}, className: '', attributes: {}, flags: 0,
    };
    parent.childNodes.push(node);
    all.push(node);
    const spec = specs[i % specs.length];
    const r = encodeStyleRecordV2({
      display: 'block', opacity: spec.opacity ?? 0.95, zIndex: spec.zIndex ?? (i % 4),
      fontSize: 16, borderTopWidth: i % 2 ? 2 : 0, borderRightWidth: i % 2 ? 2 : 0,
      borderBottomWidth: i % 2 ? 2 : 0, borderLeftWidth: i % 2 ? 2 : 0,
    });
    const c = spec.bg || [0.1 * (i % 7), 0.3, 0.5, 1];
    const f32 = (v) => new Uint32Array(new Float32Array([v]).buffer)[0];
    for (let k = 0; k < 4; k += 1) { r[89 + k] = f32(c[k]); r[93 + k] = f32(0.1); }
    r[86] = i % 2 ? 1 : 0;
    if (spec.grad) r[108] = 1;
    if (spec.filter) r[112] = 1;
    if (spec.backdropFilter) r[113] = 1;
    if (spec.border) r[86] = 1;
    rows.set(node, r);
    boxes.set(node, { x: 10 + (i % 5) * 45, y: 10 + Math.floor(i / 5) * 35, width: 90, height: 50 });
    if (spec.textShadow) extras.set(node, { textShadow: [{ offsetX: 1, offsetY: 2, blur: 3, color: [0, 0, 0, 0.5] }] });
    if (i % 6 === 3) {
      const t = { nodeType: 3, nodeId: nextId++, tagName: '#text', parentNode: node, childNodes: [], textContent: `Txt${i}`, style: {}, attributes: {} };
      node.childNodes.push(t);
      rows.set(t, makeRow(i));
      boxes.set(t, { x: 12 + (i % 5) * 45, y: 12 + Math.floor(i / 5) * 35, width: 60, height: 16 });
      all.push(t);
    }
  }
  const textNodes = all.filter((n) => n.nodeType === 3);
  const input = {
    root,
    viewport: { width: 640, height: 480, dpr: 1, scrollX: sceneSeed % 3, scrollY: 0 },
    styleRecordV2Of: (node, pseudo) => {
      if (pseudo) {
        if (pseudo === '::before' && node.nodeId % 4 === 0) return makeRow(node.nodeId + 300);
        return null;
      }
      return rows.get(node) || null;
    },
    styleRecordV2SideTables: sideTables,
    layoutOf: (node) => boxes.get(node) || { x: 0, y: 0, width: 40, height: 20 },
    boxExtrasOf: (node) => extras.get(node) || null,
    textRunsProvider: (node) => {
      if (!textNodes.includes(node)) return null;
      const b = boxes.get(node);
      return {
        runs: [{
          text: node.textContent, rect: [b.x, b.y, b.width, b.height], color: [0.1, 0.2, 0.3, 1],
          glyphs: [{ rect: [b.x + 2, b.y + 2, 10, 12], uvs: [0, 0, 0.5, 0.5], color: [0.1, 0.2, 0.3, 1], textureRef: 1 }],
        }],
      };
    },
    resourceMap: { 'img.png': { src: 'img.png' } },
    pseudoElements: all.filter((n) => n.nodeType === 1 && n.nodeId % 4 === 0).slice(0, 5).map((n, idx) => ({
      originNode: n, pseudo: idx % 2 ? '::after' : '::before',
      styleRecordV2: makeRow(n.nodeId + 300), layoutBox: { x: 5 + idx * 30, y: 5, w: 18, h: 12 }, content: 'P',
    })),
  };
  return { input, root, rows, boxes, extras, all };
}

test('M1078 decodeKernelOutputs rich end-to-end parity and direct decodeKernelOutputs parity (groups, filters, shadows, clips, pseudos, draw map)', () => {
  const runScene = (mod, seed, mutateOut) => {
    const scene = makeDecodeRichScene(seed);
    const adapter = mod.createRenderPlanCoreAdapter(instantiateCore());
    try {
      const res = adapter.buildPlan(scene.input);
      let direct = null;
      if (mutateOut && globalThis.__m1078LastDecodeOut) {
        const outCopy = { ...globalThis.__m1078LastDecodeOut };
        mutateOut(outCopy);
        direct = callOutcome(() => summarizePlan(mod.__decodeKernelOutputs(outCopy)));
      }
      return { summary: summarizePlan(res), direct };
    } finally {
      adapter.dispose();
    }
  };
  for (const seed of [1, 4, 9]) {
    delete globalThis.__m1078LastDecodeOut;
    const c = runScene(curHookMod, seed, null);
    delete globalThis.__m1078LastDecodeOut;
    const b = runScene(baseHookMod, seed, null);
    assert.deepEqual(c.summary, b.summary, `rich scene seed=${seed} buildPlan summary deepStrictEqual`);

    // Direct decodeKernelOutputs on captured kernel output object
    const captured = [];
    globalThis.__m1078LastDecodeOut = null;
    runScene(baseHookMod, seed, null);
    const baseOut = globalThis.__m1078LastDecodeOut;
    assert.ok(baseOut && baseOut.prepared, 'captured kernel out object');

    const directBase = callOutcome(() => summarizePlan(baseHookMod.__decodeKernelOutputs(structuredCloneOut(baseOut))));
    const directCur = callOutcome(() => summarizePlan(curHookMod.__decodeKernelOutputs(structuredCloneOut(baseOut))));
    assert.deepEqual(directCur, directBase, `seed=${seed} direct decodeKernelOutputs deepStrictEqual`);
    captured.push(directBase);
  }

  // Malformed table / validation failure parity on direct decodeKernelOutputs
  runScene(baseHookMod, 2, null);
  const refOut = globalThis.__m1078LastDecodeOut;
  const mutations = [
    ['group-open-invalid', (o) => { if (o.groups && o.groups.length >= 16) o.groups[2] = 999999; }],
    ['group-blend-invalid', (o) => { if (o.groups && o.groups.length >= 16) o.groups[7] = 777; }],
    ['filter-matrix-unavailable', (o) => { o.filterMatrixAvailable = false; }],
    ['filter-step-matrix-unavailable', (o) => { o.filterStepMatrixAvailable = false; }],
    ['instance-range-mismatch', (o) => { if (o.s2iAvailable) o.itemInstanceRangeCount = (o.itemInstanceRangeCount || 0) + 1; }],
    ['null-pseudo-meta', (o) => { o.prepared = { ...o.prepared, pseudoItemMeta: null }; }],
  ];
  for (const [label, fn] of mutations) {
    const b = callOutcome(() => summarizePlan(baseHookMod.__decodeKernelOutputs(mutateClone(refOut, fn))));
    const c = callOutcome(() => summarizePlan(curHookMod.__decodeKernelOutputs(mutateClone(refOut, fn))));
    assert.deepEqual(c, b, `decodeKernelOutputs mutation ${label}`);
  }

  // Freshness: mutating one decode result must not affect later decodes
  runScene(curHookMod, 3, null);
  const out1 = curHookMod.__decodeKernelOutputs(mutateClone(refOut, () => {}));
  if (out1.ok && out1.items.length > 0) {
    out1.items[0].rect[0] = -12345;
    if (out1.items[0].matrix) out1.items[0].matrix[0] = -999;
  }
  out1.filterMatrices.push({ polluted: true });
  out1.bgGeometryRows.push({ polluted: true });
  const out2 = curHookMod.__decodeKernelOutputs(mutateClone(refOut, () => {}));
  const outBase2 = baseHookMod.__decodeKernelOutputs(mutateClone(refOut, () => {}));
  assert.deepEqual(summarizePlan(out2), summarizePlan(outBase2), 'fresh decode unaffected by prior result mutations');
});

function structuredCloneOut(out) {
  // Decode mutates decoded items and reads prepared/meta maps; shallow-copy arrays/typed arrays it reads.
  const copy = { ...out, prepared: { ...out.prepared } };
  for (const key of Object.keys(copy)) {
    const v = copy[key];
    if (ArrayBuffer.isView(v)) copy[key] = new v.constructor(v);
  }
  return copy;
}

function mutateClone(out, fn) {
  const copy = structuredCloneOut(out);
  fn(copy);
  return copy;
}

test('M1078 M900 tokenFastPath, M937 fallback, and uncredentialed staging reuse parity end-to-end', () => {
  const runSequence = (mod) => {
    const adapter = mod.createRenderPlanCoreAdapter(instantiateCore());
    const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', childNodes: [], style: {}, attributes: {} };
    const rows = new Map();
    const boxes = new Map();
    rows.set(root, makeRow(0));
    boxes.set(root, { x: 0, y: 0, width: 400, height: 300 });
    const nodes = [root];
    for (let i = 0; i < 14; i += 1) {
      const parent = nodes[i % nodes.length];
      const n = { nodeType: 1, nodeId: 2 + i, tagName: 'DIV', parentNode: parent, childNodes: [], style: {}, attributes: {} };
      parent.childNodes.push(n);
      nodes.push(n);
      rows.set(n, makeRow(i + 1));
      boxes.set(n, { x: i * 8, y: i * 4, width: 50, height: 20 });
    }
    const overrideNode = nodes[3];
    let overrideRow = makeRow(42);
    let ty = 0;
    let overridesApplied = 1;
    const steps = [
      { label: 'initial', reuse: false, overrides: 1 },
      { label: 'uncredentialed-reuse-hit', reuse: true, overrides: 1 },
      { label: 'clean-token-record-candidate', reuse: false, overrides: 0, token: true, noSampledOverrides: true, overridesApplied: 0 },
      { label: 'm900-token-fastpath', reuse: true, overrides: 0, token: true, noSampledOverrides: true, overridesApplied: 0 },
      { label: 'm937-overrides-gt0-falls-back-to-walk', reuse: true, overrides: 3, token: true, noSampledOverrides: true, overridesApplied: 3 },
      { label: 'mismatched-token-falls-back-to-walk', reuse: true, overrides: 0, token: true, tokenVersion: 'm1078-pv:other', noSampledOverrides: true, overridesApplied: 0 },
      { label: 'uncredentialed-reuse-miss-rowOf-changed', reuse: true, overrides: 1, before: () => { overrideRow = makeRow(99); } },
      { label: 'm937-style-mutation-with-overrides-rejected', reuse: true, overrides: 1, token: true, overridesApplied: 1, before: () => { boxes.get(nodes[2]).x += 25; } },
    ];
    const log = [];
    let v2Calls = 0, layoutCalls = 0, rowOfCalls = 0;
    const styleOfStable = () => null;
    const styleRecordV2Of = (node, pseudo) => {
      v2Calls += 1;
      return pseudo ? null : (rows.get(node) || null);
    };
    const layoutOf = (node) => { layoutCalls += 1; return boxes.get(node) || null; };
    const rowOfFn = (node, pseudo) => {
      rowOfCalls += 1;
      if (node === overrideNode && pseudo === '::before') return overrideRow;
      return null;
    };
    try {
      for (const step of steps) {
        if (step.before) step.before();
        overridesApplied = step.overridesApplied ?? step.overrides;
        v2Calls = 0; layoutCalls = 0; rowOfCalls = 0;
        const input = {
          root,
          viewport: { width: 400, height: 300, dpr: 1, scrollX: 0, scrollY: 0 },
          styleRecordV2Of,
          layoutOf,
          hostSampledAnimation: {
            active: true,
            rowOf: rowOfFn,
            sideTables: (() => {
              const st = createSideTables();
              st.transforms.push({
                matrix: [1, 0, 0, 1, 0, ty], originX: { unit: 0, value: 0 }, originY: { unit: 0, value: 0 }, originZ: { unit: 0, value: 0 },
                translatePercentX: 0, translatePercentY: 0, translatePercentCrossX: 0, translatePercentCrossY: 0, perspective: { unit: 0, value: 0 },
              });
              return st;
            })(),
            animationMeta: { count: 1, runningCount: 1, timeMs: 1000 },
            transitionMeta: null,
            stats: { visits: 20, sampled: 20, overridesApplied },
          },
          reuseStagingSideTablesOnly: step.reuse === true,
        };
        input.styleOf = styleOfStable;
        if (step.token) {
          input.stagingReuseToken = {
            schema: 'air-runtime.render-plan-staging-token/1',
            providerVersion: step.tokenVersion || 'm1078-pv:1',
            noSampledOverrides: step.noSampledOverrides === true,
            renderOnly: true,
          };
        }
        const res = adapter.tryBuild(input);
        log.push({ label: step.label, counts: { v2Calls, layoutCalls, rowOfCalls }, summary: summarizePlan(res) });
      }
    } finally {
      adapter.dispose();
    }
    return log;
  };
  const b = runSequence(baseProdMod);
  const c = runSequence(prodMod);
  assert.deepEqual(c, b, 'staging reuse sequence deepStrictEqual vs baseline');
  const byLabel = Object.fromEntries(c.map((e) => [e.label, e]));
  assert.ok(byLabel['uncredentialed-reuse-hit'].counts.v2Calls > 0, 'uncredentialed reuse must run conservative matchStageTreeInputs walk');
  assert.ok(byLabel['m937-overrides-gt0-falls-back-to-walk'].counts.v2Calls > 0, 'M937 overrides > 0 with token falls back to walk');
  assert.ok(byLabel['m937-overrides-gt0-falls-back-to-walk'].counts.rowOfCalls > 0, 'M937 fallback walk calls rowOf');
  assert.equal(byLabel['m900-token-fastpath'].counts.v2Calls, 0, 'M900 valid token + zero overrides takes fast path');

  const runProxyReuse = (mod, kind) => {
    const adapter = mod.createRenderPlanCoreAdapter(instantiateCore());
    const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', childNodes: [], style: {}, attributes: {} };
    const rows = new Map([[root, makeRow(0)]]);
    rows.set(root, makeRow(0));
    const overrideNode = { nodeType: 1, nodeId: 2, tagName: 'DIV', parentNode: root, childNodes: [], style: {}, attributes: {} };
    root.childNodes.push(overrideNode);
    const overrideBase = makeRow(42);
    rows.set(overrideNode, overrideBase);
    let mode = 'initial-array';
    let proxyGets = 0;
    let v2Calls = 0;
    const rowOf = (node, pseudo) => {
      if (node !== overrideNode || pseudo !== '::before') return null;
      if (mode === 'initial-array') return Array.from(overrideBase);
      if (kind === 'proxy') {
        const target = overrideBase;
        const proxy = new Proxy(target, {
          get(t, k) {
            proxyGets += 1;
            return Reflect.get(t, k, t);
          },
        });
        return { row: proxy };
      }
      const fake = Object.create(Uint32Array.prototype);
      Object.defineProperty(fake, 'length', { value: 128, enumerable: true });
      for (let i = 0; i < 128; i += 1) fake[i] = overrideBase[i];
      return { row: fake };
    };
    const styleRecordV2Of = (node, pseudo) => {
      v2Calls += 1;
      return pseudo ? null : (rows.get(node) || null);
    };
    const layoutOf = (node) => (node === root ? { x: 0, y: 0, width: 200, height: 100 } : { x: 10, y: 10, width: 50, height: 20 });
    const mkInput = (reuse) => ({
      root,
      viewport: { width: 200, height: 100, dpr: 1, scrollX: 0, scrollY: 0 },
      styleRecordV2Of,
      layoutOf,
      hostSampledAnimation: {
        active: true,
        rowOf,
        sideTables: createSideTables(),
        animationMeta: { count: 1, runningCount: 1, timeMs: 1000 },
        transitionMeta: null,
        stats: { visits: 2, sampled: 2, overridesApplied: 1 },
      },
      reuseStagingSideTablesOnly: reuse,
    });
    const out = [];
    try {
      const r0 = adapter.build(mkInput(false));
      out.push({ step: 'initial', summary: summarizePlan(r0), v2Calls });
      mode = 'proxy-like';
      proxyGets = 0; v2Calls = 0;
      const r1 = adapter.tryBuild(mkInput(true));
      out.push({ step: 'proxy-reuse', ok: r1.ok, summary: r1.result ? summarizePlan(r1.result) : null, v2Calls, proxyGets });
    } finally {
      adapter.dispose();
    }
    return out;
  };
  for (const kind of ['proxy', 'fake-proto']) {
    const b = runProxyReuse(baseProdMod, kind);
    const c = runProxyReuse(prodMod, kind);
    assert.deepEqual(c, b, `uncredentialed staging reuse rejects ${kind} rowOf identically to baseline`);
    const reuseStep = c[1];
    assert.ok(reuseStep.v2Calls > 0, `${kind}: uncredentialed reuse must run matchStageTreeInputs/full rebuild styleRecordV2Of calls, not token skip`);
    assert.equal(reuseStep.summary.buildCount, c[0].summary.buildCount + 1, `${kind}: rejected proxy/fake reuse triggers full rebuild (buildCount +1)`);
  }
});

test('M1078 mutation negative controls have teeth (differential harness catches semantic divergence)', () => {
  // 1. Mutant that accepts any rowOf triple is rejected by a pseudo-override fixture.
  const root = { nodeType: 1, nodeId: 1, childNodes: [{ nodeType: 1, nodeId: 2, childNodes: [] }] };
  const child = root.childNodes[0];
  const childRow = makeRow(5);
  const pseudoRow = makeRow(88);
  const input = {
    styleRecordV2Of: (n, pseudo) => (pseudo ? null : (n === child ? childRow : makeRow(1))),
    layoutOf: () => ({ x: 1, y: 2, width: 30, height: 40 }),
  };
  const snap = baseHookMod.__snapshotStageTreeInputs(root, input, () => null);
  assert.ok(snap !== null);
  const changedRowOf = (n, pseudo) => {
    if (n === child && pseudo === '::before') return { row: pseudoRow };
    return null;
  };
  const baseVerdict = baseHookMod.__matchStageTreeInputs(root, input, changedRowOf, snap);
  const curVerdict = curHookMod.__matchStageTreeInputs(root, input, changedRowOf, snap);
  const mutantVerdict = mutantMod.__matchStageTreeInputs(root, input, changedRowOf, snap);
  assert.equal(baseVerdict, false, 'baseline rejects added ::before rowOf override');
  assert.equal(curVerdict, false, 'optimized rejects added ::before rowOf override');
  assert.equal(mutantVerdict, true, 'mutant wrongly accepts added override (proves negative control bites)');

  // 2. Mutant decodeKernelOutputs that skips matrix application diverges from baseline.
  const baseDecodeSrc = instrumentDecode(prefix + baseSource).replace(
    'applyItemMatrixRows(items, out.itemMatrixWords);',
    'for (let i = 0; i < items.length; i += 1) items[i].matrix = [2, 0, 0, 2, 1, 1];',
  );
  const badDecodePath = writeModuleMirror(MIRROR_SRC, 'render-plan-core-m1078-bad-decode.mjs', baseDecodeSrc);
  return import(pathToFileURL(badDecodePath).href).then(async (badMod) => {
    const scene = makeDecodeRichScene(5);
    const runWith = (mod) => {
      const adapter = mod.createRenderPlanCoreAdapter(instantiateCore());
      try { return summarizePlan(adapter.buildPlan(scene.input)); } finally { adapter.dispose(); }
    };
    const expected = runWith(prodMod);
    const actual = runWith(badMod);
    assert.notDeepEqual(actual, expected, 'decode mutant is caught by summarizePlan deepStrictEqual');
  });
});
