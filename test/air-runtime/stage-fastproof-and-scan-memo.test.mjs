// M832 STAGEPROOFV2: randomized differential + mutation-sensitivity teeth tests
// for matchStageTreeInputs (render-plan-core.mjs) and the scanTextContents memo /
// duplicate-ref promotion contract (runtime.mjs). Pure Node + committed ABI 5 core.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

import { createRenderPlanCoreAdapter } from '../../src/air-runtime/render-plan-core.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';
import { createAirRuntime, createSegmentDrawPlan } from '../../src/air-runtime/runtime.mjs';

const V5_WASM = new Uint8Array(
  readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
const V5_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(V5_WASM), {});
const V5_BINDING = {
  exports: Object.fromEntries(Object.entries(V5_INSTANCE.exports)),
  memory: V5_INSTANCE.exports.memory,
};

const VP = Object.freeze({ width: 480, height: 360, dpr: 1 });

function f32Bits(value) {
  return new Uint32Array(new Float32Array([value]).buffer)[0];
}

function baseStyleRow() {
  const row = new Uint32Array(128);
  row[0] = 2;
  row[1] = 2;
  row[2] = 1;
  row[3] = 1;
  row[4] = 1;
  row[5] = 1;
  row[6] = 1;
  for (const u of [7, 9, 11, 13, 15, 43, 45, 47, 49]) row[u] = 7;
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
  row[90] = f32Bits(0.4);
  row[91] = f32Bits(0.6);
  row[92] = f32Bits(1);
  row[96] = f32Bits(1);
  row[100] = f32Bits(1);
  row[106] = 1137180672;
  return row;
}

function emptySideTables() {
  return {
    gradients: [], shadows: [], transforms: [], clipShapes: [], filters: [],
    backdropFilters: [], backgroundLayers: [], gridTracks: [], animations: [],
    textExtras: [], tableStyles: [], images: [],
  };
}

function transformRow(ty) {
  const unset = { unit: 0, value: 0 };
  return {
    matrix: [1, 0, 0, 1, 0, ty].map(Math.fround),
    originX: unset, originY: unset, originZ: unset,
    translatePercentX: 0, translatePercentY: 0, translatePercentCrossX: 0,
    translatePercentCrossY: 0, perspective: unset,
  };
}

function createRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeRect(x, y, w, h, shape) {
  if (shape === 'array') return [x, y, w, h];
  if (shape === 'f32') return new Float32Array([x, y, w, h]);
  if (shape === 'f64') return new Float64Array([x, y, w, h]);
  if (shape === 'wh') return { x, y, width: w, height: h };
  if (shape === 'left') return { left: x, top: y, w, h };
  if (shape === 'nullproto') return { __proto__: null, x, y, w, h };
  if (shape === 'index-obj') return { 0: x, 1: y, 2: w, 3: h };
  if (shape === 'short-array') return [x, y, w];
  return { x, y, w, h };
}

function createLargeScene(seed = 1, rectShape = 'wh', branchCount = 24) {
  const rng = createRng(seed);
  const shapes = ['wh', 'w/h', 'array', 'f32', 'left', 'nullproto'];
  let nextId = 1000;
  const rows = new Map();
  const boxes = new Map();
  const sampledRows = new Map();
  const allNodes = [];
  const elements = [];
  let extraSeq = 0;

  const addNode = (parent, nodeType) => {
    const node = {
      nodeType,
      nodeId: nextId++,
      tagName: nodeType === 3 ? '#TEXT' : (nodeType === 8 ? '#COMMENT' : 'DIV'),
      parentNode: parent,
      childNodes: [],
      textContent: nodeType === 3 ? 'txt-' + nextId : '',
    };
    if (nodeType === 1 || nodeType === undefined) {
      rows.set(node, baseStyleRow());
      const shape = shapes[Math.floor(rng() * shapes.length)];
      boxes.set(node, makeRect(10 + (node.nodeId % 31), 20 + (node.nodeId % 17), 40 + (node.nodeId % 23), 18 + (node.nodeId % 11), rectShape || shape));
      elements.push(node);
    }
    if (parent) parent.childNodes.push(node);
    allNodes.push(node);
    return node;
  };

  const root = addNode(null, 1);
  const branches = [];
  for (let b = 0; b < branchCount; b += 1) {
    const branch = addNode(root, 1);
    branches.push(branch);
    const kids = 16 + (b % 6);
    for (let k = 0; k < kids; k += 1) {
      const r = rng();
      if (r < 0.22) addNode(branch, 3);
      else if (r < 0.26) addNode(branch, 8);
      else if (r < 0.33) {
        const mid = addNode(branch, 1);
        for (let g = 0; g < 3; g += 1) addNode(mid, rng() < 0.5 ? 3 : 1);
      } else addNode(branch, 1);
    }
  }
  if (branchCount >= 24) {
    assert.ok(elements.length >= 350 && elements.length <= 520, `expected ~433 elements, got ${elements.length}`);
  }

  const scene = {
    root, branches, rows, boxes, sampledRows, elements, allNodes,
    textCalls: 0,
    styleRecordV2Of: null,
    layoutOf: null,
    layoutThrowNode: null,
    styleThrowNode: null,
    rowOfMode: 'normal',
    rowWrap: false,
    identityBumped: false,
  };
  scene.layoutOf = function layoutOf(node) {
    if (scene.layoutThrowNode !== null && node === scene.layoutThrowNode) throw new Error('layoutOf boom');
    return boxes.get(node) || null;
  };
  scene.styleRecordV2Of = function styleRecordV2Of(node) {
    if (scene.styleThrowNode !== null && node === scene.styleThrowNode) throw new Error('styleRecordV2Of boom');
    return rows.get(node) || null;
  };
  scene.textProvider = (node) => {
    if (!node || node.nodeType !== 3) return null;
    scene.textCalls += 1;
    return { runs: [{ text: node.textContent || 'TXT', rect: [10, 20, 40, 14] }] };
  };
  scene.rowOf = (node, pseudo) => {
    if (scene.rowOfMode === 'null') return null;
    if (scene.rowOfMode === 'throw' && pseudo === null) throw new Error('rowOf boom');
    const r = pseudo === null || pseudo === undefined ? sampledRows.get(node) || null : null;
    if (r === null) return null;
    return scene.rowWrap ? { row: r } : r;
  };
  const sideTables = emptySideTables();
  sideTables.transforms.push(transformRow(0));
  scene.makeHs = (ty, timeMs) => {
    const hsTables = emptySideTables();
    hsTables.transforms.push(transformRow(ty));
    return {
      active: true,
      rowOf: scene.rowOf,
      sideTables: hsTables,
      animationMeta: { count: 1, runningCount: 1, timeMs },
      transitionMeta: { count: 0, runningCount: 0, trackCount: 0, startedCount: 0, retargetedCount: 0, settledCount: 0, timeMs, originMs: 0 },
      stats: { visits: 1, sampled: 1 },
    };
  };
  scene.makeInput = (ty, timeMs, reuse) => {
    const input = {
      root: scene.root,
      viewport: { width: VP.width, height: VP.height, dpr: VP.dpr },
      layoutOf: scene.layoutOf,
      styleRecordV2Of: scene.styleRecordV2Of,
      styleRecordV2SideTables: sideTables,
      textRunsProvider: scene.textProvider,
      hostSampledAnimation: scene.makeHs(ty, timeMs),
    };
    if (reuse) input.reuseStagingSideTablesOnly = true;
    return input;
  };
  void extraSeq;
  return scene;
}

// Exact pre-M832 reference logic (from M821 snapshotStageTreeInputs + matchStageTreeInputs)
// used as an independent oracle for whether reuse is legal.
function refCoerceWords(value) {
  if (value instanceof Uint32Array) return value.length === 128 ? value.subarray(0) : null;
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    if (value.length !== 128) return null;
    const out = new Uint32Array(128);
    for (let i = 0; i < 128; i += 1) {
      const n = Number(value[i]);
      if (!Number.isFinite(n)) return null;
      out[i] = n >>> 0;
    }
    return out;
  }
  return null;
}

function refNormalizeRect(raw) {
  if (!raw) return null;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    if (raw.length < 4) return null;
    const x = Number(raw[0]); const y = Number(raw[1]);
    const w = Number(raw[2]); const h = Number(raw[3]);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return null;
    return { x, y, w, h };
  }
  if (typeof raw === 'object') {
    const x = raw.x !== undefined ? raw.x : (raw.left !== undefined ? raw.left : raw[0]);
    const y = raw.y !== undefined ? raw.y : (raw.top !== undefined ? raw.top : raw[1]);
    const w = raw.width !== undefined ? raw.width : (raw.w !== undefined ? raw.w : raw[2]);
    const h = raw.height !== undefined ? raw.height : (raw.h !== undefined ? raw.h : raw[3]);
    if (typeof x !== 'number' || typeof y !== 'number' || typeof w !== 'number' || typeof h !== 'number') return null;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return null;
    return { x, y, w, h };
  }
  return null;
}

function refChildrenOf(node) {
  if (Array.isArray(node.childNodes)) return node.childNodes;
  if (Array.isArray(node.children)) return node.children;
  return [];
}
function refSnapshot(root, input, rowOf) {
  const visited = [];
  const visitedKind = [];
  const rowMap = new Map();
  const elemRows = [];
  const elemRects = [];
  const stack = [root];
  let guard = 0;
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || (typeof node !== 'object' && typeof node !== 'function')) continue;
    guard += 1;
    if (guard > 200000) return null;
    visited.push(node);
    const triple = [null, null, null];
    let any = false;
    const pseudos = [null, '::before', '::after'];
    for (let p = 0; p < 3; p += 1) {
      let value;
      try { value = rowOf(node, pseudos[p]); } catch { return null; }
      if (value === undefined || value === null) continue;
      const raw = value !== null && typeof value === 'object' && !Array.isArray(value) ? value.row : value;
      if (raw === undefined || raw === null) continue;
      const words = refCoerceWords(raw);
      if (words === null) return null;
      triple[p] = Uint32Array.from(words, (w) => w >>> 0);
      any = true;
    }
    rowMap.set(node, any ? triple : null);
    const isElem = node.nodeType === 1 || typeof node.nodeType !== 'number';
    visitedKind.push(isElem ? 1 : 0);
    if (isElem) {
      const rawRow = input.styleRecordV2Of(node, null);
      const words = rawRow === null || rawRow === undefined ? null : refCoerceWords(rawRow);
      if (words === null) return null;
      for (let w = 0; w < 128; w += 1) elemRows.push(words[w] >>> 0);
      let rawLayout = null;
      try { rawLayout = input.layoutOf(node); } catch { rawLayout = null; }
      const rect = refNormalizeRect(rawLayout);
      if (rect === null || rect === undefined) elemRects.push(0, 0, 0, 0, 0);
      else elemRects.push(1, rect.x, rect.y, rect.w, rect.h);
    }
    const kids = refChildrenOf(node);
    for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
  }
  return { visited, visitedKind, rowMap, elemRows, elemRects };
}

function refMatchStageTreeInputs(root, input, rowOf, snap) {
  const stack = [root];
  let top = 1, guard = 0, vIdx = 0, elemIdx = 0;
  while (top > 0) {
    const node = stack[--top];
    if (!node || (typeof node !== 'object' && typeof node !== 'function')) continue;
    guard += 1;
    if (guard > 200000 || vIdx >= snap.visited.length) return false;
    if (snap.visited[vIdx] !== node) return false;
    const isElem = node.nodeType === 1 || typeof node.nodeType !== 'number';
    if ((isElem ? 1 : 0) !== snap.visitedKind[vIdx]) return false;
    vIdx += 1;
    if (rowOf !== null) {
      const prevT = snap.rowMap.get(node);
      for (let p = 0; p < 3; p += 1) {
        let value;
        try { value = rowOf(node, [null, '::before', '::after'][p]); } catch { return false; }
        if (value === undefined || value === null) {
          if (prevT !== null && prevT !== undefined && prevT[p] !== null) return false;
          continue;
        }
        const raw = value !== null && typeof value === 'object' && !Array.isArray(value) ? value.row : value;
        if (raw === undefined || raw === null) {
          if (prevT !== null && prevT !== undefined && prevT[p] !== null) return false;
          continue;
        }
        const prevRow = prevT === null || prevT === undefined ? null : prevT[p];
        if (prevRow === null || raw.length !== 128) return false;
        if (!Array.isArray(raw) && !ArrayBuffer.isView(raw)) return false;
        for (let w = 0; w < 128; w += 1) {
          const n = Number(raw[w]);
          if ((Number.isFinite(n) ? (n >>> 0) : -1) !== prevRow[w]) return false;
        }
      }
    } else {
      const prevT = snap.rowMap.get(node);
      if (prevT !== null && prevT !== undefined) return false;
    }
    if (isElem) {
      const baseW = elemIdx * 128;
      const rawRow = input.styleRecordV2Of(node, null);
      if (rawRow === null || rawRow === undefined || typeof rawRow !== 'object' || rawRow.length !== 128) return false;
      if (!Array.isArray(rawRow) && !ArrayBuffer.isView(rawRow)) return false;
      for (let w = 0; w < 128; w += 1) {
        const n = Number(rawRow[w]);
        if ((Number.isFinite(n) ? (n >>> 0) : -1) !== snap.elemRows[baseW + w]) return false;
      }
      let rawLayout = null;
      try { rawLayout = input.layoutOf(node); } catch { rawLayout = null; }
      const baseR = elemIdx * 5;
      let rectMatched = false;
      if (rawLayout !== null && typeof rawLayout === 'object') {
        if (Array.isArray(rawLayout)) {
          if (rawLayout.length >= 4) {
            const lx = Number(rawLayout[0]), ly = Number(rawLayout[1]), lw = Number(rawLayout[2]), lh = Number(rawLayout[3]);
            if (Number.isFinite(lx) && Number.isFinite(ly) && Number.isFinite(lw) && Number.isFinite(lh)) {
              rectMatched = true;
              if (snap.elemRects[baseR] !== 1 || snap.elemRects[baseR + 1] !== lx || snap.elemRects[baseR + 2] !== ly
                || snap.elemRects[baseR + 3] !== lw || snap.elemRects[baseR + 4] !== lh) return false;
            }
          }
        } else if (!ArrayBuffer.isView(rawLayout)) {
          const rx = rawLayout.x, ry = rawLayout.y;
          if (typeof rx === 'number' && typeof ry === 'number' && Number.isFinite(rx) && Number.isFinite(ry)) {
            const rwField = rawLayout.width, rhField = rawLayout.height;
            if (rwField !== undefined && rhField !== undefined) {
              if (typeof rwField === 'number' && typeof rhField === 'number' && Number.isFinite(rwField) && Number.isFinite(rhField)) {
                rectMatched = true;
                if (snap.elemRects[baseR] !== 1 || snap.elemRects[baseR + 1] !== rx || snap.elemRects[baseR + 2] !== ry
                  || snap.elemRects[baseR + 3] !== rwField || snap.elemRects[baseR + 4] !== rhField) return false;
              }
            } else if (rwField === undefined && rhField === undefined) {
              const wField = rawLayout.w, hField = rawLayout.h;
              if (typeof wField === 'number' && typeof hField === 'number' && Number.isFinite(wField) && Number.isFinite(hField)) {
                rectMatched = true;
                if (snap.elemRects[baseR] !== 1 || snap.elemRects[baseR + 1] !== rx || snap.elemRects[baseR + 2] !== ry
                  || snap.elemRects[baseR + 3] !== wField || snap.elemRects[baseR + 4] !== hField) return false;
              }
            }
          }
        }
      }
      if (!rectMatched) {
        const rect = refNormalizeRect(rawLayout);
        if (rect === null || rect === undefined) { if (snap.elemRects[baseR] !== 0) return false; }
        else if (snap.elemRects[baseR] !== 1 || snap.elemRects[baseR + 1] !== rect.x || snap.elemRects[baseR + 2] !== rect.y
          || snap.elemRects[baseR + 3] !== rect.w || snap.elemRects[baseR + 4] !== rect.h) return false;
      }
      elemIdx += 1;
    }
    const kids = refChildrenOf(node);
    for (let i = kids.length - 1; i >= 0; i -= 1) stack[top++] = kids[i];
  }
  return vIdx === snap.visited.length && elemIdx * 5 === snap.elemRects.length;
}

function outcomeOf(res) {
  if (res.ok) {
    return {
      ok: true,
      itemCount: res.result.itemCount,
      instanceCount: res.result.instanceCount,
      batchCount: res.result.batchCount,
      itemWords: Array.from(res.result.itemWords),
      instances: Array.from(res.result.instances),
      batchWords: Array.from(res.result.batchWords),
      animationMeta: res.result.animationMeta || null,
    };
  }
  const e = res.error || {};
  return {
    ok: false, code: e.code, message: e.message, reason: e.reason,
    normalizeCode: e.normalizeCode, normalizeField: e.normalizeField, field: e.field, nodeId: e.nodeId, feature: e.feature,
  };
}

const WEIRD_WORDS = [NaN, Infinity, -Infinity, -1, -0, 0, 1, 2.5, -3.75, 0xffffffff, 0x100000000, 4294967297, '42', '-7', 'abc', '', null, undefined, true, false, { valueOf: () => 9 }];

function pickRandom(arr, rng) {
  return arr[Math.floor(rng() * arr.length)];
}

function randomWordValue(rng) {
  const r = rng();
  if (r < 0.42) return WEIRD_WORDS[Math.floor(rng() * WEIRD_WORDS.length)];
  if (r < 0.65) return f32Bits((rng() - 0.5) * 2000);
  if (r < 0.85) return (rng() * 0xffffffff) >>> 0;
  return Math.floor(rng() * 8);
}

function randomRectValue(rng, node) {
  const shape = pickRandom(['wh', 'w/h', 'array', 'f32', 'f64', 'left', 'nullproto', 'index-obj', 'short-array'], rng);
  const bad = () => pickRandom([NaN, Infinity, '12', null, undefined, -3.5, 12], rng);
  const x = rng() < 0.7 ? Math.round(rng() * 400) : bad();
  const y = rng() < 0.7 ? Math.round(rng() * 300) : bad();
  const w = rng() < 0.7 ? 10 + Math.round(rng() * 100) : bad();
  const h = rng() < 0.7 ? 10 + Math.round(rng() * 60) : bad();
  void node;
  return makeRect(x, y, w, h, shape);
}

function applyRandomOp(scene, rng, iter, opIdx) {
  const nodeIdx = Math.floor(rng() * scene.elements.length);
  const node = scene.elements[nodeIdx] || scene.root;
  const branch = pickRandom(scene.branches, rng);
  const kind = Math.floor(rng() * 24);
  switch (kind) {
    case 0: { // style word change (u32 / float / string / NaN / negative)
      const row = scene.rows.get(node);
      if (row) {
        const w = Math.floor(rng() * 128);
        const v = randomWordValue(rng);
        if (row instanceof Uint32Array) {
          const replacement = Array.from(row);
          replacement[w] = v;
          scene.rows.set(node, rng() < 0.4 ? new Float64Array(replacement) : replacement);
        } else {
          row[w] = v;
        }
      }
      break;
    }
    case 1: { // fresh row container shape (Uint32Array vs Array vs Float64Array vs Int32Array)
      const row = scene.rows.get(node);
      if (row) {
        const arr = Array.from(row);
        const c = Math.floor(rng() * 4);
        scene.rows.set(node, c === 0 ? new Uint32Array(arr) : c === 1 ? arr : c === 2 ? new Float64Array(arr) : new Int32Array(arr));
      }
      break;
    }
    case 2: { // row removed or non-object returned
      if (rng() < 0.5) scene.rows.delete(node);
      else scene.rows.set(node, pickRandom([null, undefined, 123, 'not-a-row', { length: 128 }], rng));
      break;
    }
    case 3: { // in-place layout field edit
      const b = scene.boxes.get(node);
      if (b && Array.isArray(b)) b[Math.floor(rng() * 4)] = rng() * 100;
      else if (ArrayBuffer.isView(b)) b[Math.floor(rng() * 4)] = rng() * 100;
      else if (b && typeof b === 'object') {
        const k = pickRandom(['x', 'y', 'w', 'h', 'width', 'height', 'left', 'top'], rng);
        if (k in b) b[k] = rng() * 100;
      }
      break;
    }
    case 4: { // replace layout rect with new shape
      scene.boxes.set(node, randomRectValue(rng, node));
      break;
    }
    case 5: { // layout null / non-object / throwing
      const r = rng();
      if (r < 0.4) scene.boxes.set(node, null);
      else if (r < 0.7) scene.boxes.set(node, pickRandom([undefined, 42, 'rect', { x: NaN, y: 0, width: 1, height: 1 }], rng));
      else scene.layoutThrowNode = scene.layoutThrowNode === node ? null : node;
      break;
    }
    case 6: { // layout wrapper method / proxy shape changes on layoutOf
      const mode = Math.floor(rng() * 4);
      const origLayout = scene.layoutOf;
      if (mode === 0) { scene.layoutOf = (n) => origLayout(n); scene.identityBumped = true; }
      else if (mode === 1) { scene.layoutOf = new Proxy(origLayout, {}); scene.identityBumped = true; }
      break;
    }
    case 7: { // swap child order
      if (Array.isArray(branch.childNodes) && branch.childNodes.length >= 2) {
        const a = Math.floor(rng() * branch.childNodes.length);
        const c = Math.floor(rng() * branch.childNodes.length);
        const t = branch.childNodes[a];
        branch.childNodes[a] = branch.childNodes[c];
        branch.childNodes[c] = t;
      }
      break;
    }
    case 8: { // remove child
      if (Array.isArray(branch.childNodes) && branch.childNodes.length > 0) {
        branch.childNodes.splice(Math.floor(rng() * branch.childNodes.length), 1);
      }
      break;
    }
    case 9: { // insert new element or text node
      if (Array.isArray(branch.childNodes)) {
        const isText = rng() < 0.35;
        const n = {
          nodeType: isText ? 3 : 1,
          nodeId: 900000 + iter * 100 + opIdx,
          tagName: isText ? '#TEXT' : 'DIV',
          parentNode: branch,
          childNodes: [],
          textContent: 'new-' + iter + '-' + opIdx,
        };
        if (!isText) {
          scene.rows.set(n, baseStyleRow());
          scene.boxes.set(n, { x: 4, y: 8, width: 30, height: 16 });
          scene.elements.push(n);
        }
        branch.childNodes.splice(Math.floor(rng() * (branch.childNodes.length + 1)), 0, n);
      }
      break;
    }
    case 10: { // equal-content childNodes array copy or non-array childNodes
      if (rng() < 0.5) branch.childNodes = branch.childNodes.slice();
      else if (rng() < 0.3) branch.childNodes = null;
      else if (Array.isArray(branch.childNodes)) {
        const a = { length: branch.childNodes.length };
        branch.childNodes.forEach((c, i) => { a[i] = c; });
        branch.childNodes = a;
      }
      break;
    }
    case 11: { // nodeType flips between 1 / 3 / undefined
      node.nodeType = pickRandom([1, 3, 8, undefined, '1'], rng);
      break;
    }
    case 12: { // sampled rowOf word mutation (Uint32Array u32 words only — legal sampled rows)
      const r = scene.sampledRows.get(node);
      if (r) r[Math.floor(rng() * 128)] = f32Bits(rng() * 10);
      break;
    }
    case 13: { // add or remove sampled rowOf entry (null vs row)
      if (scene.sampledRows.has(node) && rng() < 0.5) scene.sampledRows.delete(node);
      else {
        const s = baseStyleRow();
        s[84] = f32Bits(rng() * 4);
        scene.sampledRows.set(node, s);
      }
      break;
    }
    case 14: { // sampled rowOf wrapper vs bare + null/throw mode
      scene.rowWrap = rng() < 0.5;
      scene.rowOfMode = pickRandom(['normal', 'normal', 'null', 'throw'], rng);
      break;
    }
    case 15: { // non-Uint32Array sampled row (equivalent u32 content in Array / Float64Array / Int32Array)
      const r = scene.sampledRows.get(node);
      if (r) {
        const arr = Array.from(r);
        scene.sampledRows.set(node, rng() < 0.5 ? arr : new Float64Array(arr));
      }
      break;
    }
    case 16: { // styleRecordV2Of wrapper replacement (changes input identity -> must fall back at gate)
      const prev = scene.styleRecordV2Of;
      scene.styleRecordV2Of = (n) => prev.call(scene, n);
      scene.identityBumped = true;
      break;
    }
    case 17: { // inert field mutation on node (cache-preserving)
      node.title = 'inert-' + iter + '-' + opIdx;
      break;
    }
    case 18: { // Proxy-wrapped plain Array row (isView=false, isArray=true; u32 contents identical)
      const r = scene.rows.get(node);
      if (r) scene.rows.set(node, new Proxy(Array.from(r, (w) => Number(w) >>> 0), {}));
      break;
    }
    case 19: { // sparse/plain object with length >= 128 and numeric indices
      const r = scene.rows.get(node);
      if (r) {
        const obj = { length: 128 };
        for (let i = 0; i < 128; i += 1) obj[i] = Number(r[i]);
        scene.rows.set(node, obj);
      }
      break;
    }
    case 20: { // Float32Array style row (length 128)
      const r = scene.rows.get(node);
      if (r && r.length === 128) scene.rows.set(node, new Float32Array(r));
      break;
    }
    case 21: { // duplicate a leaf child reference (both validators & walkers must behave identically)
      if (Array.isArray(branch.childNodes) && branch.childNodes.length > 0) {
        const leaf = branch.childNodes.find((c) => c && Array.isArray(c.childNodes) && c.childNodes.length === 0);
        if (leaf) branch.childNodes.push(leaf);
      }
      break;
    }
    case 22: { // layout string numeric fields or object width undefined with w defined
      scene.boxes.set(node, rng() < 0.5
        ? { x: '5', y: '6', width: 10, height: 20 }
        : { x: 5, y: 6, width: undefined, height: 20, w: 10, h: undefined });
      break;
    }
    default: { // two ops combined in one frame (cross-modality mutation)
      const row = scene.rows.get(node);
      if (row && typeof row.length === 'number') {
        const copy = Array.from(row);
        copy[63] = (copy[63] + 1) >>> 0;
        scene.rows.set(node, copy);
      }
      scene.boxes.set(node, makeRect(1, 2, 3, 4, 'array'));
      break;
    }
  }
}

test('M832 matchStageTreeInputs randomized differential fuzz vs pre-M832 oracle and full rebuild (260 cases)', () => {
  const rng = createRng(0x83202601);
  let cleanReuseHits = 0;
  let oraclePredictedFallbacks = 0;
  let oraclePredictedReuse = 0;
  let fullRebuildMatches = 0;

  for (let iter = 0; iter < 260; iter += 1) {
    const pairFast = createRenderPlanCoreAdapter(V5_BINDING);
    const pairRef = createRenderPlanCoreAdapter(V5_BINDING);
    try {
      const fastScene = createLargeScene(1000 + iter, ['wh', 'w/h', 'array'][iter % 3]);
      const refScene = createLargeScene(1000 + iter, ['wh', 'w/h', 'array'][iter % 3]);
      // Seed deterministic initial sampled rows on ~40 elements.
      for (let i = 0; i < 40; i += 1) {
        const r = baseStyleRow();
        r[84] = f32Bits(0.5 + i);
        fastScene.sampledRows.set(fastScene.elements[i], r);
        refScene.sampledRows.set(refScene.elements[i], r.slice());
      }

      const baseFast = pairFast.tryBuild(fastScene.makeInput(0, 1000, false));
      const baseRef = pairRef.tryBuild(refScene.makeInput(0, 1000, false));
      assert.equal(baseFast.ok, true, `iter ${iter} baseline fast ok: ${baseFast.error && baseFast.error.message}`);
      assert.equal(baseRef.ok, true, `iter ${iter} baseline ref ok`);
      assert.deepEqual(outcomeOf(baseFast), outcomeOf(baseRef), `iter ${iter} baseline parity`);

      // One clean reuse frame: oracle must predict true and runtime must actually reuse.
      const snapBefore = refSnapshot(fastScene.root, fastScene.makeInput(0, 1000, true), fastScene.rowOf);
      assert.ok(snapBefore !== null, `iter ${iter} reference snapshot valid`);
      const oracleClean = refMatchStageTreeInputs(fastScene.root, fastScene.makeInput(0, 1000, true), fastScene.rowOf, snapBefore);
      assert.equal(oracleClean, true, `iter ${iter} clean inputs must match snapshot in reference oracle`);

      const cleanInputFast = fastScene.makeInput(1.5, 1016, true);
      const cleanInputRef = refScene.makeInput(1.5, 1016, false);
      const textBeforeClean = fastScene.textCalls;
      const warmFast = outcomeOf(pairFast.tryBuild(cleanInputFast));
      const warmRef = outcomeOf(pairRef.tryBuild(cleanInputRef));
      assert.deepEqual(warmFast, warmRef, `iter ${iter} clean reuse output parity`);
      assert.equal(fastScene.textCalls, textBeforeClean, `iter ${iter} clean frame must hit stage reuse fast path`);
      cleanReuseHits += 1;

      // Apply 1..4 random ops identically to both twin scenes.
      // Re-draw all random parameters so twin trees (distinct identities) receive identical values.
      const opCount = 1 + Math.floor(rng() * 4);
      // Run applyRandomOp on a deterministic shared plan by recording rng draws:
      // simpler & exact: apply on fastScene with a fixed sub-seed, then replay same seed on refScene.
      const opSeed = (iter * 2654435761) >>> 0;
      const rngA = createRng(opSeed);
      for (let o = 0; o < opCount; o += 1) applyRandomOp(fastScene, rngA, iter, o);
      const rngB = createRng(opSeed);
      for (let o = 0; o < opCount; o += 1) applyRandomOp(refScene, rngB, iter, o);

      const fastMutInput = fastScene.makeInput(2.5, 1032, true);
      const oracleMatch = refMatchStageTreeInputs(fastScene.root, fastMutInput, fastScene.rowOf, snapBefore);

      // The reuse gate identity-compares `styleRecordV2Of` only; `layoutOf` and the
      // host sampler `rowOf` are compared by value inside the oracle matcher.
      const identitiesSame = fastMutInput.styleRecordV2Of === cleanInputFast.styleRecordV2Of;
      const expectedReuse = oracleMatch && identitiesSame;

      const textBeforeMut = fastScene.textCalls;
      const fOut = outcomeOf(pairFast.tryBuild(fastMutInput));
      const rOut = outcomeOf(pairRef.tryBuild(refScene.makeInput(2.5, 1032, false)));
      assert.deepEqual(fOut, rOut, `iter ${iter} mutated output must match full rebuild (expectedReuse=${expectedReuse})`);
      fullRebuildMatches += 1;

      if (expectedReuse) oraclePredictedReuse += 1;
      else oraclePredictedFallbacks += 1;
      if (fOut.ok) {
        const actuallyReused = fastScene.textCalls === textBeforeMut;
        assert.equal(actuallyReused, expectedReuse, `iter ${iter}: stage reuse decision must match pre-M832 oracle (expectedReuse=${expectedReuse})`);
      }
    } finally {
      pairFast.dispose();
      pairRef.dispose();
    }
  }

  assert.ok(cleanReuseHits === 260, `clean reuse must hit on all 260 baselines (got ${cleanReuseHits})`);
  assert.ok(oraclePredictedFallbacks >= 100, `fuzz must exercise fail-closed fallbacks (got ${oraclePredictedFallbacks})`);
  assert.ok(oraclePredictedReuse >= 20, `fuzz must exercise legitimate reuse hits (got ${oraclePredictedReuse})`);
  assert.ok(fullRebuildMatches === 260);
});

// ---- Reference text scan (pre-M832 scanTextContents semantics) ----
function refNodeTextContent(node) {
  if (!node || typeof node !== 'object') return '';
  try { if (typeof node.textContent === 'string') return node.textContent; } catch {}
  try { if (typeof node.data === 'string') return node.data; } catch {}
  try { if (typeof node.nodeValue === 'string') return node.nodeValue; } catch {}
  try { if (typeof node.text === 'string') return node.text; } catch {}
  return '';
}

function refChildNodesOf(node) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node.childNodes)) return node.childNodes;
  if (Array.isArray(node.children)) return node.children;
  return null;
}

function referenceScanTextContents(root) {
  const entries = [];
  let hasDuplicateTextRefs = false;
  if (!root || typeof root !== 'object') return { entries, hasDuplicateTextRefs };
  const stack = [root];
  const seen = new Set();
  const textSeen = new Set();
  let guard = 0;
  while (stack.length > 0 && guard <= 200000) {
    guard += 1;
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (node.nodeType === 3 || node.tagName === '#TEXT' || node.tagName === '#TEXT_NODE') {
      if (textSeen.has(node)) hasDuplicateTextRefs = true;
      else textSeen.add(node);
      entries.push(node, refNodeTextContent(node));
      continue;
    }
    if (seen.has(node)) continue;
    seen.add(node);
    const children = refChildNodesOf(node);
    if (children) for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  return { entries, hasDuplicateTextRefs };
}

function createTextRig(hooks = {}) {
  let nextId = 10;
  const mkText = (text, field = 'textContent') => {
    const n = { nodeType: 3, nodeId: nextId++, parentNode: null, childNodes: [] };
    n[field] = text;
    return n;
  };
  const mkEl = (tag, kids) => {
    const el = { nodeType: 1, nodeId: nextId++, tagName: tag, childNodes: kids, textContent: '' };
    for (const k of kids) if (k && typeof k === 'object') k.parentNode = el;
    return el;
  };
  const root = mkEl('DIV', []);
  const elA = mkEl('DIV', [mkText('Score 0'), mkText('分數 🚀 αβγ')]);
  const elB = mkEl('SPAN', [mkText('Timer 00:00')]);
  const elC = mkEl('DIV', []);
  root.childNodes = [elA, mkText('root-text'), elB, elC];
  for (const c of root.childNodes) c.parentNode = root;

  const rows = new Map();
  for (const n of [root, elA, elB, elC]) {
    rows.set(n, baseStyleRow());
  }
  const tables = createSideTables();
  const boxes = new Map();
  for (const [i, n] of [root, elA, elB, elC].entries()) {
    boxes.set(n, { x: 10, y: 10 + i * 30, width: 200, height: 24 });
  }

  const layoutDirtyOrders = [];
  const counts = { layoutTree: 0, resolveTree: 0, resolveDirty: 0 };
  const styleResolver = {
    styleOf: (n) => rows.get(n) || null,
    resolveTree() {
      counts.resolveTree += 1;
      return { styles: null, stylesV2: rows, sideTables: tables, sideTablesV2: tables };
    },
    resolveDirty(nodes) {
      counts.resolveDirty += 1;
      return {
        styles: null, stylesV2: rows, sideTables: tables, sideTablesV2: tables,
        recomputedNodes: Array.isArray(nodes) ? nodes.slice() : [...rows.keys()],
        recomputedCount: rows.size,
      };
    },
    getStyleRecordV2(node, pseudo) {
      if (pseudo !== undefined && pseudo !== null) return null;
      return rows.get(node) || null;
    },
    getStyleRecordV2SideTables() { return tables; },
  };
  const layoutEngine = {
    layoutTree(_root, options) {
      counts.layoutTree += 1;
      if (options && Array.isArray(options.dirtyNodes)) layoutDirtyOrders.push(options.dirtyNodes.slice());
      if (hooks.onLayoutTree) hooks.onLayoutTree(options, runtimeRef);
      return { layoutOf: (node) => boxes.get(node) || null, nodes: boxes };
    },
  };
  const fontEngine = {
    layoutTree() {},
    layoutText(node) {
      if (!node || node.nodeType !== 3) return null;
      const text = refNodeTextContent(node);
      if (!text) return null;
      return { runs: [{ text, rect: [12, 14, 60, 16] }] };
    },
  };
  const renderer = {
    beginFrame() {},
    drawPlan() { return { drawCalls: 1, instanceCount: 4, drawMs: 0.1, textureUploads: 0 }; },
    endFrame() {},
  };
  let clock = 1000;
  const runtimeRef = createAirRuntime({
    renderPlanCore: V5_BINDING,
    styleResolver,
    layoutEngine,
    fontEngine,
    renderer,
    viewport: { width: 320, height: 240, dpr: 1 },
    now: () => { clock += 1; return clock; },
  });
  runtimeRef.init({ root });

  function textField(n) {
    return refNodeTextContent(n);
  }
  function allTextNodes() {
    return referenceScanTextContents(root).entries.filter((_, i) => i % 2 === 0);
  }

  return {
    runtime: runtimeRef, root, elA, elB, elC, mkText, mkEl, boxes, layoutDirtyOrders, counts,
    textField, allTextNodes,
    setRootKids(kids) {
      root.childNodes = kids;
      for (const k of kids) if (k && typeof k === 'object') k.parentNode = root;
    },
  };
}

function renderedTexts(runtime) {
  return runtime.getDiagnostics().renderedRuns
    .filter((run) => run.kind === 'text')
    .map((run) => run.text);
}

test('M832 scanTextContents public behavior matches reference across text add/remove/reorder/duplicate/special-Unicode mutations', () => {
  const rng = createRng(0x83202);
  const rig = createTextRig();
  assert.equal(rig.runtime.renderFrame(16).rendered, true);
  let committedTexts = [];
  for (const [k, v] of scanEntriesAsMap(referenceScanTextContents(rig.root))) committedTexts.push([k, v]);
  let committedDup = false;
  const snapshotMap = new Map(committedTexts);

  for (let step = 0; step < 120; step += 1) {
    const kind = Math.floor(rng() * 11);
    const texts = ['Hello', 'Score 12', '中文 测试 🎮', 'a\u0000b', 'x\n\ry\tz', '', '  spaces  ', '🔥'.repeat(3), 'e\u0301'];
    if (kind <= 3) {
      const all = rig.allTextNodes();
      if (all.length > 0) {
        const n = all[Math.floor(rng() * all.length)];
        if (typeof n.textContent === 'string') n.textContent = texts[Math.floor(rng() * texts.length)];
        else n.data = texts[Math.floor(rng() * texts.length)];
      }
    } else if (kind === 4) {
      const field = ['textContent', 'data', 'nodeValue', 'text'][Math.floor(rng() * 4)];
      const n = rig.mkText(texts[Math.floor(rng() * texts.length)], field);
      const kids = Array.isArray(rig.root.childNodes) ? rig.root.childNodes.slice() : [];
      kids.splice(Math.floor(rng() * (kids.length + 1)), 0, n);
      rig.setRootKids(kids);
    } else if (kind === 5) {
      const kids = Array.isArray(rig.root.childNodes) ? rig.root.childNodes.slice() : [];
      const textIdxs = kids.map((k, i) => (k && k.nodeType === 3 ? i : -1)).filter((i) => i !== -1);
      if (textIdxs.length > 0) kids.splice(textIdxs[Math.floor(rng() * textIdxs.length)], 1);
      rig.setRootKids(kids);
    } else if (kind === 6) {
      const all = rig.allTextNodes();
      if (all.length > 0) {
        const n = all[Math.floor(rng() * all.length)];
        const kids = Array.isArray(rig.root.childNodes) ? rig.root.childNodes.slice() : [];
        kids.push(n);
        rig.setRootKids(kids);
      }
    } else if (kind === 7) {
      const seen = new Set();
      const kids = [];
      for (const k of rig.root.childNodes) {
        if (seen.has(k)) continue;
        seen.add(k); kids.push(k);
      }
      rig.setRootKids(kids);
    } else if (kind === 8) {
      const kids = rig.root.childNodes.slice();
      if (kids.length >= 2) {
        const a = Math.floor(rng() * kids.length), b = Math.floor(rng() * kids.length);
        const t = kids[a]; kids[a] = kids[b]; kids[b] = t;
      }
      rig.setRootKids(kids);
    } else if (kind === 9) {
      // move first child from elA to elB (pure topology move, same text strings)
      if (Array.isArray(rig.elA.childNodes) && rig.elA.childNodes.length > 0) {
        const c = rig.elA.childNodes.shift();
        c.parentNode = rig.elB;
        rig.elB.childNodes = Array.isArray(rig.elB.childNodes) ? rig.elB.childNodes : [];
        rig.elB.childNodes.push(c);
      }
    } else {
      // in-place text edit via ensureLayoutCurrent instead of renderFrame
      const all = rig.allTextNodes();
      if (all.length > 0) {
        const n = all[0];
        if (typeof n.textContent === 'string') n.textContent = 'ensured-' + step;
      }
      const refBefore = referenceScanTextContents(rig.root);
      const dirtyBefore = rig.layoutDirtyOrders.length;
      const out = rig.runtime.ensureLayoutCurrent(500 + step);
      // Compare dirty promotion against reference prediction:
      const predictedDirtyNodes = [];
      const predictedSet = new Set();
      let predictedDiffers = refBefore.hasDuplicateTextRefs || refBefore.entries.length !== snapshotMap.size * 2;
      for (let i = 0; i + 1 < refBefore.entries.length; i += 2) {
        const node = refBefore.entries[i], text = refBefore.entries[i + 1];
        if (snapshotMap.get(node) === text) continue;
        predictedDiffers = true;
        if (!predictedSet.has(node)) { predictedSet.add(node); predictedDirtyNodes.push(node); }
      }
      if (predictedDirtyNodes.length > 0) {
        assert.equal(out.updated, true, `step ${step}: ensureLayoutCurrent must promote changed text`);
        assert.equal(out.layoutRan, true);
        assert.deepEqual(rig.layoutDirtyOrders.at(-1), predictedDirtyNodes, `step ${step}: ensureLayoutCurrent dirty order matches reference DFS scan`);
      } else {
        assert.equal(out.layoutRan, false, `step ${step}: no new dirty text -> layout must not re-run`);
        if (!predictedDiffers) assert.equal(out.reason, 'clean');
      }
      if (predictedDiffers) {
        for (let i = 0; i + 1 < refBefore.entries.length; i += 2) snapshotMap.set(refBefore.entries[i], refBefore.entries[i + 1]);
      }
      assert.deepEqual(rig.runtime.ensureLayoutCurrent(600 + step).reason, 'clean', `step ${step}: after commit ensureLayoutCurrent must be clean`);
      void dirtyBefore;
      continue;
    }

    const ref = referenceScanTextContents(rig.root);
    const expectedDirtyNodes = [];
    const expectedSet = new Set();
    let predictedDiffers = ref.hasDuplicateTextRefs || ref.entries.length !== snapshotMap.size * 2;
    for (let i = 0; i + 1 < ref.entries.length; i += 2) {
      const node = ref.entries[i], text = ref.entries[i + 1];
      if (snapshotMap.get(node) === text) continue;
      predictedDiffers = true;
      if (!expectedSet.has(node)) { expectedSet.add(node); expectedDirtyNodes.push(node); }
    }

    const layoutsBefore = rig.layoutDirtyOrders.length;
    const res = rig.runtime.renderFrame(100 + step);
    const layoutsAfter = rig.layoutDirtyOrders.length;

    if (expectedDirtyNodes.length > 0) {
      assert.equal(res.rendered, true, `step ${step}: text content change must render, got ${JSON.stringify(res)}`);
      assert.ok(layoutsAfter > layoutsBefore, `step ${step}: text change must trigger layout`);
      assert.deepEqual(rig.layoutDirtyOrders.at(-1), expectedDirtyNodes, `step ${step}: dirty promotion DFS order must match reference`);
    } else if (!predictedDiffers) {
      assert.deepEqual(res, { rendered: false, reason: 'clean' }, `step ${step}: identical text set + no topology order delta -> clean shortcut`);
      assert.equal(layoutsAfter, layoutsBefore, `step ${step}: clean frame must not re-layout`);
    }

    // Next frame with zero mutations must ALWAYS settle clean (proves commitTextContents
    // wrote the exact entries produced by this scan and released/cleared buffers safely).
    const settle = rig.runtime.renderFrame(9000 + step);
    assert.deepEqual(settle, { rendered: false, reason: 'clean' }, `step ${step}: next unchanged frame must be clean (no stale buffer corruption)`);

    // Rebuild expected snapshotMap exactly as commitTextContents does (WeakMap semantics).
    snapshotMap.clear();
    for (let i = 0; i + 1 < ref.entries.length; i += 2) snapshotMap.set(ref.entries[i], ref.entries[i + 1]);
    committedDup = ref.hasDuplicateTextRefs;
    void committedDup;
  }
});

function scanEntriesAsMap(ref) {
  const m = new Map();
  for (let i = 0; i + 1 < ref.entries.length; i += 2) m.set(ref.entries[i], ref.entries[i + 1]);
  return m;
}


test('M832 duplicate-text-ref flag flips on/off and equal-count topology swaps never leave stale WeakMap keys', () => {
  const rig = createTextRig();
  const tA = rig.mkText('AAA');
  const tB = rig.mkText('BBB');
  const tC = rig.mkText('CCC');
  rig.setRootKids([tA, tB]);
  assert.equal(rig.runtime.renderFrame(16).rendered, true);
  assert.deepEqual(rig.runtime.renderFrame(32), { rendered: false, reason: 'clean' });

  // Step 1: [A, B] -> [A, A] with an external dirty mark (mirrors M50-r1's dirty frame).
  // `hasDuplicateTextRefs` is true so the collapsed snapshot commits, leaving the next frame clean.
  rig.setRootKids([tA, tA]);
  rig.runtime.handleDirty([{ node: rig.root }]);
  const dirtyFrame = rig.runtime.renderFrame(48);
  assert.equal(dirtyFrame.rendered, true, 'dirty duplicate frame renders');
  assert.equal(rig.runtime.renderFrame(64).reason, 'clean', 'after duplicate commit frame settles clean');

  // Step 2: [A, A] -> [A, B] silent (no dirty mark): B was collapsed out of snapshot, must promote.
  rig.setRootKids([tA, tB]);
  const restored = rig.runtime.renderFrame(80);
  assert.equal(restored.rendered, true, 're-added text node must be detected despite duplicate->normal');
  assert.equal(restored.renderOnly, false);
  assert.deepEqual(rig.layoutDirtyOrders.at(-1), [tB]);

  // Step 3: after committing [A, A, C] on a dirty frame, silent restoration to [A, B, C]
  // promotes only tB; repeating 10 times proves hasDuplicateTextRefs resets cleanly each scan.
  for (let cycle = 0; cycle < 10; cycle += 1) {
    rig.setRootKids([tA, tA, tC]);
    rig.runtime.handleDirty([{ node: rig.root }]);
    const r1 = rig.runtime.renderFrame(200 + cycle * 10);
    assert.equal(r1.rendered, true, `cycle ${cycle}: dirty duplicate frame renders`);
    assert.deepEqual(rig.runtime.renderFrame(205 + cycle * 10), { rendered: false, reason: 'clean' }, `cycle ${cycle}: collapsed duplicate snapshot committed`);

    rig.setRootKids([tA, tB, tC]);
    const r2 = rig.runtime.renderFrame(210 + cycle * 10);
    assert.equal(r2.rendered, true, `cycle ${cycle}: A -> B re-add must promote`);
    assert.deepEqual(rig.layoutDirtyOrders.at(-1), [tB]);
    assert.deepEqual(rig.runtime.renderFrame(215 + cycle * 10), { rendered: false, reason: 'clean' });
  }
});

test('M832 scanTextContents field precedence and getter failure fallback match reference nodeTextContent', () => {
  const rig = createTextRig();
  const t1 = { nodeType: 3, nodeId: 9001 };
  const t2 = { nodeType: 3, nodeId: 9002 };
  const t3 = { nodeType: 3, nodeId: 9003 };
  Object.defineProperties(t1, {
    textContent: { get() { throw new Error('boom tc'); } },
    data: { get() { return 'from-data-1'; } },
  });
  Object.defineProperties(t2, {
    textContent: { value: '', writable: true, configurable: true },
    data: { get() { return 'from-data-2'; }, configurable: true },
  });
  Object.defineProperties(t3, {
    textContent: { get() { return 123; }, configurable: true },
    data: { get() { throw new Error('boom data'); }, configurable: true },
    nodeValue: { get() { throw new Error('boom nv'); }, configurable: true },
    text: { get() { return 'from-text-3'; }, configurable: true },
  });
  rig.setRootKids([t1, t2, t3]);
  assert.equal(rig.runtime.renderFrame(16).rendered, true);
  assert.deepEqual(rig.runtime.renderFrame(32), { rendered: false, reason: 'clean' });

  // Mutate the winning field for each node in turn: each mutation must be detected.
  t3NodeValueSet(t3, 'text', 'from-text-3-updated');
  const r1 = rig.runtime.renderFrame(48);
  assert.equal(r1.rendered, true, 'mutating fallback `text` field must be detected');
  assert.deepEqual(rig.layoutDirtyOrders.at(-1), [t3]);

  t2.textContent = 'now-tc';
  const r2 = rig.runtime.renderFrame(64);
  assert.equal(r2.rendered, true, 'switching from data to textContent must be detected');
  assert.deepEqual(rig.layoutDirtyOrders.at(-1), [t2]);

  assert.deepEqual(rig.runtime.renderFrame(80), { rendered: false, reason: 'clean' });
});

function t3NodeValueSet(node, key, val) {
  Object.defineProperty(node, key, { get() { return val; }, configurable: true });
}

test('M832 textScan buffers survive interleaved ensureLayoutCurrent/renderFrame and nested layout callbacks mutating text', () => {
  let innerDone = false;
  const rig = createTextRig({
    onLayoutTree() {
      // Simulate user callback calling ensureLayoutCurrent mid-frame: must return reentrant
      // without touching frame's text scan or corrupting uncommitted text buffers.
      const reentrant = rig.runtime.ensureLayoutCurrent(999);
      assert.equal(reentrant.reentrant, true);
      innerDone = true;
    },
  });
  const tA = rig.mkText('init-A');
  const tB = rig.mkText('init-B');
  rig.setRootKids([tA, tB]);
  assert.equal(rig.runtime.renderFrame(16).rendered, true);
  assert.ok(innerDone);

  for (let i = 0; i < 40; i += 1) {
    tA.textContent = 'A-' + i;
    tB.textContent = 'B-' + i;
    const sync = rig.runtime.ensureLayoutCurrent(100 + i * 10);
    assert.equal(sync.updated, true, `iter ${i} sync update`);
    assert.equal(rig.runtime.ensureLayoutCurrent(101 + i * 10).reason, 'clean', `iter ${i} clean after sync`);
    // Silent mutation right after ensureLayoutCurrent (before next renderFrame)
    tB.textContent = 'B-post-' + i;
    const frame = rig.runtime.renderFrame(102 + i * 10);
    assert.equal(frame.rendered, true, `iter ${i} renderFrame after sync must detect post-sync edit`);
    assert.equal(rig.runtime.renderFrame(103 + i * 10).reason, 'clean', `iter ${i} settles clean`);
    assert.equal(rig.layoutDirtyOrders.at(-1)[0], tB, `iter ${i} only tB promoted on post-sync edit`);
  }
});

test('M832 createSegmentDrawPlan dense-LUT remap matches Map semantics for sparse and negative fullIndex values', () => {
  const plan = {
    items: Array.from({ length: 8 }, (_, i) => ({ nodeId: i, kind: 1, role: 'fill', texOrAtlasPage: i % 2 })),
    boxes: Array.from({ length: 10 }, (_, i) => ({ itemIndex: i, x: i, y: 0, w: 1, h: 1, keep: 'k' + i })),
    textRuns: Array.from({ length: 8 }, (_, i) => ({ instanceIndex: i, text: 't' + i })),
    images: [{ itemIndex: 3, src: 'a' }],
    backgroundLayers: [
      { itemIndex: 1, layers: [{ itemIndex: 1, c: 1 }] },
      { itemIndex: 99, layers: [{ itemIndex: 99, c: 2 }] },
    ],
    texturePages: [9],
    gradTable: { g: 1 },
    meta: [],
    batches: [1],
    batchesInfo: { b: 1 },
  };
  const dense = { drawItems: [0, 1, 2, 3].map((i) => ({ item: plan.items[i], fullIndex: i })), backdropItems: [], filterItems: [] };
  const sparse = {
    drawItems: [
      { item: plan.items[2], fullIndex: 5 },
      { item: plan.items[4], fullIndex: 10000000 }, // integer beyond small dense span
      { item: plan.items[6], fullIndex: -3 },
      { item: plan.items[7], fullIndex: 7.5 }, // non-integer fullIndex: excluded from ordinal map
    ],
    backdropItems: [],
    filterItems: [],
  };
  const segDense = createSegmentDrawPlan(plan, dense, null);
  assert.equal(segDense.itemCount, 4);
  assert.deepEqual(segDense.boxes.map((b) => [b.itemIndex, b.keep]), [[0, 'k0'], [1, 'k1'], [2, 'k2'], [3, 'k3']]);
  assert.deepEqual(segDense.textRuns.map((t) => t.instanceIndex), [0, 1, 2, 3]);
  assert.deepEqual(segDense.backgroundLayers.map((b) => [b.itemIndex, b.layers[0].itemIndex]), [[1, 1]]);
  assert.deepEqual(segDense.texturePages, [0, 1]);
  assert.equal(segDense.batches, undefined);
  assert.equal(segDense.meta, segDense.items);

  const segSparse = createSegmentDrawPlan(plan, sparse, null);
  // Sparse ordinal map: 5->0, 10000000->1, -3->2 (7.5 is non-integer and never remaps).
  assert.equal(segSparse.itemCount, 4);
  assert.deepEqual(segSparse.boxes.map((b) => b.itemIndex), [0]);
  assert.deepEqual(segSparse.textRuns.map((t) => t.instanceIndex), [0]);
  assert.deepEqual(segSparse.images.map((im) => im.itemIndex), []);
  assert.deepEqual(segSparse.backgroundLayers.map((b) => [b.itemIndex, b.layers[0].itemIndex]), []);
  assert.equal(segSparse.texturePages.length, 2);
});

// M832 P1-1 regression teeth: the clean-frame early return in renderFrame used to
// skip releasing the borrowed text-scan pool slot, permanently pinning both
// pooled buffers (and the removed text nodes they reference) after two clean
// frames. This test runs a short-lived child process with --expose-gc so a
// WeakRef to a detached text node must be collectable after N clean frames.
function buildScanPoolWeakrefScript(urls) {
  return `
const { createAirRuntime } = await import(${JSON.stringify(urls.runtime)});
const { createSideTables } = await import(${JSON.stringify(urls.sideTables)});
const { readFileSync } = await import('node:fs');

const V5_WASM = new Uint8Array(readFileSync(new URL(${JSON.stringify(urls.wasm)})));
const V5_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(V5_WASM), {});
const V5_BINDING = { exports: Object.fromEntries(Object.entries(V5_INSTANCE.exports)), memory: V5_INSTANCE.exports.memory };

function f32Bits(v) { return new Uint32Array(new Float32Array([v]).buffer)[0]; }
function baseStyleRow() {
  const row = new Uint32Array(128);
  row[0] = 2; row[1] = 2; row[2] = 1; row[3] = 1; row[4] = 1; row[5] = 1; row[6] = 1;
  for (const u of [7,9,11,13,15,43,45,47,49]) row[u] = 7;
  for (const u of [19,21,23,25,27,29,31,33,35,37,39,41,51,53]) row[u] = 1;
  row[57]=1;row[58]=1;row[59]=1;row[61]=1;row[62]=f32Bits(1);row[67]=2;row[68]=1;row[75]=1;row[76]=f32Bits(16);row[77]=2;row[78]=f32Bits(19.2);row[79]=1;row[80]=1;row[81]=2;row[83]=1;row[84]=f32Bits(1);row[89]=f32Bits(0.2);row[90]=f32Bits(0.4);row[91]=f32Bits(0.6);row[92]=f32Bits(1);row[96]=f32Bits(1);row[100]=f32Bits(1);row[106]=1137180672;
  return row;
}
function mkRig() {
  let nextId = 10;
  const rows = new Map();
  const boxes = new Map();
  const mkEl = (tag, kids) => { const el = { nodeType: 1, nodeId: nextId++, tagName: tag, childNodes: kids, textContent: '' }; for (const k of kids) k.parentNode = el; return el; };
  const t1 = { nodeType: 3, nodeId: nextId++, tagName: '#TEXT', childNodes: [], textContent: 'hello' };
  const el = mkEl('DIV', [t1]);
  const root = mkEl('DIV', [el]);
  t1.parentNode = el;
  for (const n of [root, el]) rows.set(n, baseStyleRow());
  const tables = createSideTables();
  boxes.set(root, { x: 0, y: 0, width: 320, height: 240 });
  boxes.set(el, { x: 5, y: 5, width: 100, height: 24 });
  boxes.set(t1, { x: 5, y: 5, width: 100, height: 24 });
  const styleResolver = {
    styleOf: (n) => rows.get(n) || null,
    resolveTree() { return { styles: null, stylesV2: rows, sideTables: tables, sideTablesV2: tables }; },
    resolveDirty(nodes) { return { styles: null, stylesV2: rows, sideTables: tables, sideTablesV2: tables, recomputedNodes: Array.isArray(nodes) ? nodes : [...rows.keys()], recomputedCount: rows.size }; },
    getStyleRecordV2(node, pseudo) { if (pseudo !== undefined && pseudo !== null) return null; return rows.get(node) || null; },
    getStyleRecordV2SideTables() { return tables; },
  };
  const layoutEngine = { layoutTree() { return { layoutOf: (n) => boxes.get(n) || null, nodes: boxes }; } };
  const fontEngine = { layoutTree() {}, layoutText(node) { if (!node || node.nodeType !== 3) return null; return { runs: [{ text: node.textContent, rect: [12, 14, 60, 16] }] }; } };
  const renderer = { beginFrame() {}, drawPlan() { return { drawCalls: 1, instanceCount: 2, drawMs: 0.1, textureUploads: 0 }; }, endFrame() {} };
  let clock = 1000;
  const runtime = createAirRuntime({ renderPlanCore: V5_BINDING, styleResolver, layoutEngine, fontEngine, renderer, viewport: { width: 320, height: 240, dpr: 1 }, now: () => { clock += 1; return clock; } });
  runtime.init({ root });
  return { runtime, root, el, t1, boxes };
}

function scenario(cleanFrames) {
  const rig = mkRig();
  const r0 = rig.runtime.renderFrame(16);
  if (!r0.rendered) throw new Error('baseline render failed: ' + JSON.stringify(r0));
  for (let i = 0; i < cleanFrames; i++) {
    const r = rig.runtime.renderFrame(32 + i * 16);
    if (r.reason !== 'clean') throw new Error('expected clean frame ' + i + ', got ' + JSON.stringify(r));
  }
  const elKids = rig.el.childNodes;
  const idx = elKids.indexOf(rig.t1);
  if (idx >= 0) elKids.splice(idx, 1);
  const wr = new WeakRef(rig.t1);
  rig.boxes.delete(rig.t1);
  rig.t1 = null;
  return { wr, rig };
}

const A = scenario(0);
const B = scenario(2);
const tick = () => new Promise((r) => setImmediate(r));
await tick();
for (let i = 0; i < 5; i++) { global.gc(); await tick(); }
const aAlive = A.wr.deref() !== undefined;
const bAlive = B.wr.deref() !== undefined;
console.log('A1 (0 clean frames) alive:', aAlive);
console.log('B1 (2 clean frames) alive:', bAlive);
// Touch rigs so the runtime closures stay live through the gc loop.
if (A.rig.root === null || B.rig.root === null) throw new Error('rig lost');
if (!aAlive && !bAlive) { console.log('PASS: detached text nodes collected'); process.exit(0); }
console.log('FAIL: pooled text scan slot leaked (text node pinned)');
process.exit(1);
`;
}

test('M832 P1-1 regression: clean renderFrame early return releases the text scan pool slot (detached text node collectable)', () => {
  const urls = {
    runtime: new URL('../../src/air-runtime/runtime.mjs', import.meta.url).href,
    sideTables: new URL('../../src/air-contracts/style-side-tables-core.mjs', import.meta.url).href,
    wasm: new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url).href,
  };
  const script = buildScanPoolWeakrefScript(urls);
  const child = spawnSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  assert.match(child.stdout, /A1 \(0 clean frames\) alive: false/);
  assert.match(child.stdout, /B1 \(2 clean frames\) alive: false/);
  assert.match(child.stdout, /PASS: detached text nodes collected/);
});
