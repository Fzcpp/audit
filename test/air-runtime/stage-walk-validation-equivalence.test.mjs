// M821 STAGEWALKOPT: fail-closed equivalence and mutation-sensitivity tests for
// per-frame stage tree validators (`matchStageTreeInputs` in render-plan-core.mjs
// and `walkEntryMatches` in scene-pass-graph.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  STYLE_V2_REV2_FLAG,
  STYLE_V2_REV2_WORD,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  createRenderPlanCoreAdapter,
} from '../../src/air-runtime/render-plan-core.mjs';

const {
  resetScenePassWalkStats,
  scenePassWalkOrder,
  scenePassWalkStats,
  walkRank,
} = await import('../../src/air-web-boot/scene-pass-graph.mjs');

const V5_WASM = new Uint8Array(
  readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
const V5_MODULE = new WebAssembly.Module(V5_WASM);
const V5_INSTANCE = new WebAssembly.Instance(V5_MODULE, {});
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
    gradients: [],
    shadows: [],
    transforms: [],
    clipShapes: [],
    filters: [],
    backdropFilters: [],
    backgroundLayers: [],
    gridTracks: [],
    animations: [],
    textExtras: [],
    tableStyles: [],
    images: [],
  };
}

function transformRow(ty, scale = 1) {
  const unset = { unit: 0, value: 0 };
  return {
    matrix: [scale, 0, 0, scale, 0, ty].map(Math.fround),
    originX: unset,
    originY: unset,
    originZ: unset,
    translatePercentX: 0,
    translatePercentY: 0,
    translatePercentCrossX: 0,
    translatePercentCrossY: 0,
    perspective: unset,
  };
}

function gradientRow(id) {
  return {
    kind: 1,
    angle: { unit: 1, value: 45 },
    center: { x: { unit: 2, value: 50 }, y: { unit: 2, value: 50 } },
    end: { x: { unit: 0, value: 0 }, y: { unit: 0, value: 0 } },
    shape: 0,
    sizeKind: 0,
    sizeX: { unit: 0, value: 0 },
    sizeY: { unit: 0, value: 0 },
    stops: [
      { color: [1, 0, 0, 1], offset: { unit: 2, value: 0 } },
      { color: [0, 0, 1, 1], offset: { unit: 2, value: 100 } },
    ],
    id,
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

function randInt(rng, n) {
  return Math.floor(rng() * n);
}

function makeRect(x, y, w, h, shape) {
  if (shape === 'array') return [x, y, w, h];
  if (shape === 'f32') return new Float32Array([x, y, w, h]);
  if (shape === 'wh') return { x, y, width: w, height: h };
  if (shape === 'left') return { left: x, top: y, w, h };
  return { x, y, w, h };
}

function makeElementScene(options = {}) {
  let nextId = 1000;
  const rows = new Map();
  const boxes = new Map();
  const sampledRows = new Map();
  const sampledBeforeRows = new Map();
  const elements = [];
  const allNodes = [];

  const addEl = (parent, w, h, opts = {}) => {
    const node = {
      nodeType: opts.nodeType === undefined ? 1 : opts.nodeType,
      nodeId: nextId++,
      tagName: 'DIV',
      parentNode: parent,
      childNodes: [],
      textContent: '',
      attributes: {},
      style: {},
      flags: 0,
    };
    const row = baseStyleRow();
    const x = 10 + (node.nodeId % 13) * 9;
    const y = 12 + (node.nodeId % 17) * 7;
    rows.set(node, row);
    boxes.set(node, makeRect(x, y, w, h, opts.rectShape || 'wh'));
    if (parent) parent.childNodes.push(node);
    allNodes.push(node);
    if (node.nodeType === 1 || node.nodeType === undefined) elements.push(node);
    return node;
  };

  const addText = (parent, text) => {
    const node = {
      nodeType: 3,
      nodeId: nextId++,
      tagName: '#TEXT',
      parentNode: parent,
      childNodes: [],
      textContent: text,
    };
    if (parent) parent.childNodes.push(node);
    allNodes.push(node);
    return node;
  };

  const root = addEl(null, 480, 360, { rectShape: options.rectShape || 'wh' });
  const branchCount = options.branchCount || 4;
  const branches = [];
  for (let b = 0; b < branchCount; b += 1) {
    const branch = addEl(root, 100, 80, { rectShape: options.rectShape || 'wh' });
    branches.push(branch);
    addText(branch, 'TEXT_' + b);
    const leafCount = 2 + (b % 3);
    for (let k = 0; k < leafCount; k += 1) {
      addEl(branch, 40 + k * 5, 24 + k * 3, { rectShape: options.rectShape || 'wh' });
    }
  }
  const comment = { nodeType: 8, nodeId: nextId++, tagName: '#COMMENT', parentNode: root, childNodes: [], textContent: 'c' };
  root.childNodes.splice(2, 0, comment);
  allNodes.push(comment);

  const sideTables = emptySideTables();
  sideTables.transforms.push(transformRow(0));
  for (let g = 0; g < 256; g += 1) sideTables.gradients.push(gradientRow(g + 1));

  const scene = {
    root,
    branches,
    elements,
    allNodes,
    rows,
    boxes,
    sampledRows,
    sampledBeforeRows,
    sideTables,
    textCalls: 0,
    layoutThrowNode: null,
    rowOfNull: false,
  };
  scene.textProvider = (node) => {
    if (!node || node.nodeType !== 3) return null;
    scene.textCalls += 1;
    return { runs: [{ text: node.textContent || 'TXT', rect: [10, 20, 40, 14] }] };
  };
  scene.layoutOf = (node) => {
    if (scene.layoutThrowNode !== null && node === scene.layoutThrowNode) throw new Error('layoutOf boom');
    return boxes.get(node) || null;
  };
  scene.styleRecordV2Of = (node) => rows.get(node) || null;
  scene.styleOf = () => null;
  scene.rowOf = (node, pseudo) => {
    if (scene.rowOfNull) return null;
    if (pseudo === null) return sampledRows.get(node) || null;
    if (pseudo === '::before') return sampledBeforeRows.get(node) || null;
    return null;
  };
  scene.sideTablesRef = sideTables;
  scene.makeHs = (ty, timeMs) => {
    const hsTables = emptySideTables();
    hsTables.transforms.push(transformRow(ty, 1 + ty * 0.01));
    return {
      active: true,
      rowOf: scene.rowOf,
      sideTables: hsTables,
      animationMeta: { count: 1, runningCount: 1, timeMs },
      transitionMeta: {
        count: 0,
        runningCount: 0,
        trackCount: 0,
        startedCount: 0,
        retargetedCount: 0,
        settledCount: 0,
        timeMs,
        originMs: 0,
      },
      stats: { visits: 1, sampled: 1 },
    };
  };
  scene.makeInput = (ty, timeMs, reuse) => {
    const input = {
      root: scene.root,
      viewport: { width: VP.width, height: VP.height, dpr: VP.dpr },
      styleOf: scene.styleOf,
      layoutOf: scene.layoutOf,
      styleRecordV2Of: scene.styleRecordV2Of,
      styleRecordV2SideTables: scene.sideTablesRef,
      textRunsProvider: scene.textProvider,
      hostSampledAnimation: scene.makeHs(ty, timeMs),
    };
    if (reuse) input.reuseStagingSideTablesOnly = true;
    return input;
  };
  return scene;
}

function snapshotResult(result) {
  return {
    itemCount: result.itemCount,
    instanceCount: result.instanceCount,
    batchCount: result.batchCount,
    drawItemCount: result.drawItemCount,
    itemWords: Array.from(result.itemWords),
    itemMatrixWords: Array.from(result.itemMatrixWords),
    instances: Array.from(result.instances),
    batchWords: Array.from(result.batchWords),
    planItems: result.plan.items.map((item) => JSON.stringify(item)),
    drawPlanItems: result.drawPlan.items.map((item) => JSON.stringify(item)),
    animationMeta: result.animationMeta || null,
  };
}

function outcomeOf(res) {
  if (res.ok) return { ok: true, snap: snapshotResult(res.result) };
  const e = res.error;
  return {
    ok: false,
    code: e && e.code,
    message: e && e.message,
    reason: e && e.reason,
    normalizeCode: e && e.normalizeCode,
    normalizeField: e && e.normalizeField,
    field: e && e.field,
    nodeId: e && e.nodeId,
    feature: e && e.feature,
  };
}

function assertOutcomeEqual(actual, expected, label) {
  assert.deepStrictEqual(actual, expected, label);
}

function runBaseline(fastAdapter, refAdapter, fastScene, refScene, label) {
  const r0 = fastAdapter.tryBuild(fastScene.makeInput(0, 1000, false));
  const rr0 = refAdapter.tryBuild(refScene.makeInput(0, 1000, false));
  assert.equal(r0.ok, true, label + ': fast baseline ok');
  assertOutcomeEqual(outcomeOf(r0), outcomeOf(rr0), label + ': baseline parity');
}

function createAdapterPair() {
  return {
    fast: createRenderPlanCoreAdapter(V5_BINDING),
    ref: createRenderPlanCoreAdapter(V5_BINDING),
  };
}

function disposePair(pair) {
  pair.fast.dispose();
  pair.ref.dispose();
}

test('M812 side-table-only staging reuse hits on animation-only frames and matches full rebuild bit-for-bit', () => {
  for (const rectShape of ['wh', 'w/h', 'array']) {
    const pair = createAdapterPair();
    try {
      const fastScene = makeElementScene({ rectShape });
      const refScene = makeElementScene({ rectShape });
      const sampledA = baseStyleRow();
      sampledA[110] = 1;
      const sampledB = baseStyleRow();
      sampledB[110] = 1;
      for (const s of [fastScene, refScene]) {
        s.sampledRows.set(s.elements[1], sampledA);
        s.sampledRows.set(s.elements[2], sampledB);
      }
      runBaseline(pair.fast, pair.ref, fastScene, refScene, rectShape);

      for (let f = 1; f <= 20; f += 1) {
        const beforeText = fastScene.textCalls;
        const ty = Math.sin(f * 0.37) * 6;
        const fastRes = pair.fast.tryBuild(fastScene.makeInput(ty, 1000 + f * 16, true));
        const refRes = pair.ref.tryBuild(refScene.makeInput(ty, 1000 + f * 16, false));
        assert.equal(fastScene.textCalls, beforeText, `${rectShape} frame ${f}: fast path must hit without tree walk`);
        assertOutcomeEqual(outcomeOf(fastRes), outcomeOf(refRes), `${rectShape} frame ${f} parity`);
        assert.ok(fastRes.result.itemCount > 0, `${rectShape} frame ${f} scene paints items`);
      }
    } finally {
      disposePair(pair);
    }
  }
});

test('M812 stage tree validator falls back on targeted styleRecordV2, layout, and DOM mutations with full parity', () => {
  const cases = [];
  for (const word of [0, 17, 63, 127]) {
    cases.push({
      name: `styleRecordV2 word ${word} changed on deep element`,
      mutate(scene) {
        const node = scene.elements[5];
        const row = scene.rows.get(node);
        if (word === 0) row[0] = 3;
        else if (word === 17) row[17] = row[17] === 7 ? 1 : 7;
        else if (word === 63) row[63] = row[63] === 0 ? 2 : 0;
        else {
          row[STYLE_V2_REV2_WORD.EXTRAS_REF] = row[STYLE_V2_REV2_WORD.EXTRAS_REF] === 7 ? 19 : 7;
          row[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] |= STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT;
        }
      },
      expectFallback: true,
    });
    cases.push({
      name: `styleRecordV2 word ${word} changed on root element`,
      mutate(scene) {
        const row = scene.rows.get(scene.root);
        if (word === 0) row[0] = 1;
        else if (word === 17) row[17] = 3;
        else if (word === 63) row[63] = 4;
        else {
          row[STYLE_V2_REV2_WORD.EXTRAS_REF] = 33;
          row[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] |= STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT;
        }
      },
      expectFallback: true,
    });
  }

  cases.push(
    {
      name: 'styleRecordV2 word 0 invalid schema rev fails closed identically',
      mutate(scene) {
        scene.rows.get(scene.elements[3])[0] = 9;
      },
      expectFallback: false,
    },
    {
      name: 'styleRecordV2 word 127 mismatched gradient flag fails closed identically',
      mutate(scene) {
        scene.rows.get(scene.elements[3])[STYLE_V2_REV2_WORD.EXTRAS_REF] = 1;
      },
      expectFallback: false,
    },
    {
      name: 'styleRecordV2 row removed returns null -> reject stale reuse',
      mutate(scene) {
        scene.rows.delete(scene.elements[4]);
      },
      expectFallback: false,
    },
    {
      name: 'layout x changed',
      mutate(scene) { scene.boxes.get(scene.elements[2]).x += 7; },
      expectFallback: true,
    },
    {
      name: 'layout y changed',
      mutate(scene) { scene.boxes.get(scene.elements[4]).y -= 11; },
      expectFallback: true,
    },
    {
      name: 'layout width/w changed',
      mutate(scene) {
        const b = scene.boxes.get(scene.elements[1]);
        if (b.width !== undefined) b.width += 13;
        else b.w += 13;
      },
      expectFallback: true,
    },
    {
      name: 'layout height/h changed',
      mutate(scene) {
        const b = scene.boxes.get(scene.elements[6]);
        if (b.height !== undefined) b.height += 17;
        else b.h += 17;
      },
      expectFallback: true,
    },
    {
      name: 'layout array element changed',
      mutate(scene) { scene.boxes.set(scene.elements[2], [33, 44, 55, 66]); },
      expectFallback: true,
    },
    {
      name: 'layoutOf returns null',
      mutate(scene) { scene.boxes.delete(scene.elements[3]); },
      expectFallback: true,
    },
    {
      name: 'layoutOf returns NaN x',
      mutate(scene) {
        const b = scene.boxes.get(scene.elements[3]);
        b.x = NaN;
      },
      expectFallback: true,
    },
    {
      name: 'layoutOf returns NaN height',
      mutate(scene) {
        const b = scene.boxes.get(scene.elements[3]);
        if (b.height !== undefined) b.height = NaN;
        else b.h = NaN;
      },
      expectFallback: true,
    },
    {
      name: 'layoutOf throws for a node',
      mutate(scene) { scene.layoutThrowNode = scene.elements[4]; },
      expectFallback: true,
    },
    {
      name: 'insert child in middle of childNodes',
      mutate(scene) {
        const parent = scene.branches[1];
        const fresh = {
          nodeType: 1,
          nodeId: 9001,
          tagName: 'DIV',
          parentNode: parent,
          childNodes: [],
          textContent: '',
          attributes: {},
          style: {},
          flags: 0,
        };
        parent.childNodes.splice(1, 0, fresh);
        scene.rows.set(fresh, baseStyleRow());
        scene.boxes.set(fresh, { x: 5, y: 6, width: 30, height: 20 });
      },
      expectFallback: true,
    },
    {
      name: 'append child at end of childNodes',
      mutate(scene) {
        const parent = scene.branches[scene.branches.length - 1];
        const fresh = {
          nodeType: 1,
          nodeId: 9002,
          tagName: 'DIV',
          parentNode: parent,
          childNodes: [],
          textContent: '',
          attributes: {},
          style: {},
          flags: 0,
        };
        parent.childNodes.push(fresh);
        scene.rows.set(fresh, baseStyleRow());
        scene.boxes.set(fresh, { x: 12, y: 9, width: 25, height: 18 });
      },
      expectFallback: true,
    },
    {
      name: 'delete child from middle of childNodes',
      mutate(scene) { scene.branches[0].childNodes.splice(1, 1); },
      expectFallback: true,
    },
    {
      name: 'pop last child from root childNodes',
      mutate(scene) { scene.root.childNodes.pop(); },
      expectFallback: true,
    },
    {
      name: 'swap two sibling nodes in place',
      mutate(scene) {
        const kids = scene.branches[0].childNodes;
        const tmp = kids[0];
        kids[0] = kids[1];
        kids[1] = tmp;
      },
      expectFallback: true,
    },
    {
      name: 'replace childNodes with equal-content new array',
      mutate(scene) { scene.branches[2].childNodes = scene.branches[2].childNodes.slice(); },
      expectFallback: false,
    },
    {
      name: 'replace childNodes with reordered new array',
      mutate(scene) {
        const c = scene.branches[2].childNodes.slice();
        c.reverse();
        scene.branches[2].childNodes = c;
      },
      expectFallback: true,
    },
    {
      name: 'set childNodes to null on a branch',
      mutate(scene) { scene.branches[1].childNodes = null; },
      expectFallback: true,
    },
    {
      name: 'add node at tail to change visited count',
      mutate(scene) {
        const leaves = scene.elements.filter((n) => n !== scene.root && n.childNodes.length === 0);
        const last = leaves[leaves.length - 1];
        const extra = {
          nodeType: 1,
          nodeId: 9010,
          tagName: 'SPAN',
          parentNode: last,
          childNodes: [],
          textContent: '',
          attributes: {},
          style: {},
          flags: 0,
        };
        last.childNodes.push(extra);
        scene.rows.set(extra, baseStyleRow());
        scene.boxes.set(extra, { x: 40, y: 50, width: 20, height: 10 });
      },
      expectFallback: true,
    },
    {
      name: 'rowOf sampled row content changed',
      mutate(scene) {
        const r = scene.sampledRows.get(scene.elements[1]);
        r[84] = f32Bits(0.37);
      },
      setup(scene) {
        const r = baseStyleRow();
        r[110] = 1;
        scene.sampledRows.set(scene.elements[1], r);
      },
      expectFallback: true,
    },
    {
      name: 'rowOf ::before triple changed from null to row',
      mutate(scene) {
        const r = baseStyleRow();
        r[83] = 1;
        r[84] = f32Bits(0.5);
        scene.sampledBeforeRows.set(scene.elements[2], r);
      },
      expectFallback: true,
    },
    {
      name: 'element nodeType changed to comment (isElem flip)',
      mutate(scene) {
        const leaf = scene.elements.find((n) => n !== scene.root && n.childNodes.length === 0);
        leaf.nodeType = 8;
      },
      expectFallback: true,
    },
  );

  for (const tc of cases) {
    const pair = createAdapterPair();
    try {
      const fastScene = makeElementScene({ rectShape: 'wh' });
      const refScene = makeElementScene({ rectShape: 'wh' });
      if (tc.setup) {
        tc.setup(fastScene);
        tc.setup(refScene);
      }
      runBaseline(pair.fast, pair.ref, fastScene, refScene, tc.name);
      tc.mutate(fastScene);
      tc.mutate(refScene);
      const fastOut = outcomeOf(pair.fast.tryBuild(fastScene.makeInput(-2.5, 1033, true)));
      const refOut = outcomeOf(pair.ref.tryBuild(refScene.makeInput(-2.5, 1033, false)));
      assertOutcomeEqual(fastOut, refOut, tc.name + ': outcome matches full rebuild');
      if (tc.expectFallback && fastOut.ok) {
        assert.ok(
          fastScene.textCalls > 0,
          `${tc.name}: validator must reject cache and run full walk (no stale reuse)`,
        );
      }
    } finally {
      disposePair(pair);
    }
  }
});

test('M812 stage tree validator randomized equivalence fuzz against full rebuild', () => {
  const rng = createRng(0x8212027);
  let reusedCount = 0;
  let fallbackCount = 0;
  let errorCount = 0;

  for (let iter = 0; iter < 90; iter += 1) {
    const rectShape = ['wh', 'w/h', 'array', 'f32', 'left'][iter % 5];
    const pair = createAdapterPair();
    try {
      const fastScene = makeElementScene({ rectShape, branchCount: 3 + (iter % 3) });
      const refScene = makeElementScene({ rectShape, branchCount: 3 + (iter % 3) });
      runBaseline(pair.fast, pair.ref, fastScene, refScene, `iter ${iter} baseline`);

      // One clean reuse frame to confirm hits are still possible before mutating.
      const preText = fastScene.textCalls;
      const warmFast = outcomeOf(pair.fast.tryBuild(fastScene.makeInput(-1, 1016, true)));
      const warmRef = outcomeOf(pair.ref.tryBuild(refScene.makeInput(-1, 1016, false)));
      assertOutcomeEqual(warmFast, warmRef, `iter ${iter} warm reuse parity`);
      assert.equal(fastScene.textCalls, preText, `iter ${iter} clean frame must reuse`);

      const ops = 1 + randInt(rng, 3);
      const cachePreservingIter = iter % 4 === 0;
      for (let o = 0; o < ops; o += 1) {
        // Draw all random parameters once so both twin scenes receive the identical mutation.
        // Every 4th iteration picks only cache-preserving mutations (inert field,
        // equal-content childNodes copy, integer-identical rect) to prove the
        // validator keeps taking the reuse fast path when nothing paint-relevant moved.
        const kind = cachePreservingIter
          ? [8, 13, 14][randInt(rng, 3)]
          : (o > 0 && cachePreservingIter ? 13 : randInt(rng, 16));
        const elCount = fastScene.elements.length;
        const nodeIdx = randInt(rng, elCount);
        const wordChoice = [0, 17, 63, 127, 84, 92][randInt(rng, 6)];
        const valuePick = randInt(rng, 4);
        const refPick = 1 + randInt(rng, 200);
        const opFloat = 0.2 + rng() * 0.7;
        const deltaPick = 1 + randInt(rng, 3);
        const geomIdx = randInt(rng, 4);
        const rectPick = [1 + randInt(rng, 50), 2 + randInt(rng, 50), ['wh', 'array', 'left'][randInt(rng, 3)], randInt(rng, 2)];
        const branchIdx = randInt(rng, fastScene.branches.length);
        const rectIdx = randInt(rng, fastScene.branches[branchIdx].childNodes.length + 1);
        const swapPick = randInt(rng, 1000);
        const setNull = randInt(rng, 2) === 0;
        const scaleFloat = f32Bits(rng() * 2);
        const titleTag = 'hover-' + iter + '-' + o;

        const applyTo = (scene) => {
          const els = scene.elements;
          const node = els[nodeIdx];
          if (kind === 0) {
            const row = scene.rows.get(node);
            if (row) {
              if (wordChoice === 0) row[0] = [0, 1, 2, 3][valuePick];
              else if (wordChoice === 127) {
                row[127] = refPick;
                row[126] |= STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT;
              } else if (wordChoice === 84) row[84] = f32Bits(opFloat);
              else row[wordChoice] = (row[wordChoice] + deltaPick) >>> 0;
            }
          } else if (kind === 1) {
            const b = scene.boxes.get(node);
            if (b && Array.isArray(b)) b[geomIdx % 4] += 3;
            else if (b instanceof Float32Array) b[geomIdx % 4] += 2;
            else if (b && b.width !== undefined) b.width += 5;
            else if (b) b.w += 5;
          } else if (kind === 2) {
            scene.boxes.set(node, makeRect(rectPick[0], rectPick[1], 30, 20, rectPick[2]));
          } else if (kind === 3) {
            scene.boxes.set(node, null);
          } else if (kind === 4) {
            const b = scene.boxes.get(node);
            if (b && typeof b === 'object' && !Array.isArray(b) && !(b instanceof Float32Array)) {
              b.x = setNull ? NaN : Infinity;
            }
          } else if (kind === 5) {
            const p = scene.branches[branchIdx];
            if (Array.isArray(p.childNodes) && p.childNodes.length >= 2) {
              const a = swapPick % p.childNodes.length;
              let c = (swapPick + 1) % p.childNodes.length;
              if (c === a) c = (a + 1) % p.childNodes.length;
              const tmp = p.childNodes[a];
              p.childNodes[a] = p.childNodes[c];
              p.childNodes[c] = tmp;
            }
          } else if (kind === 6) {
            const parent = scene.branches[branchIdx];
            if (Array.isArray(parent.childNodes) && parent.childNodes.length > 0) {
              parent.childNodes.splice(swapPick % parent.childNodes.length, 1);
            }
          } else if (kind === 7) {
            const parent = scene.branches[branchIdx];
            if (Array.isArray(parent.childNodes)) {
              const fresh = {
                nodeType: 1,
                nodeId: 50000 + iter * 100 + o,
                tagName: 'DIV',
                parentNode: parent,
                childNodes: [],
                textContent: '',
                attributes: {},
                style: {},
                flags: 0,
              };
              scene.rows.set(fresh, baseStyleRow());
              scene.boxes.set(fresh, { x: 3, y: 4, w: 20, h: 15 });
              parent.childNodes.splice(rectIdx % (parent.childNodes.length + 1), 0, fresh);
            }
          } else if (kind === 8) {
            const parent = scene.branches[branchIdx];
            if (Array.isArray(parent.childNodes)) parent.childNodes = parent.childNodes.slice();
          } else if (kind === 9) {
            const r = scene.sampledRows.get(node) || baseStyleRow();
            r[62] = scaleFloat;
            scene.sampledRows.set(node, r);
          } else if (kind === 10) {
            scene.layoutThrowNode = setNull ? null : node;
          } else if (kind === 11) {
            if (Array.isArray(node.childNodes) && node.childNodes.length > 0) {
              node.childNodes = node.childNodes.slice(0, node.childNodes.length - 1);
            }
          } else if (kind === 12) {
            if (node.nodeType === 1 && scene.rows.has(node)) scene.rows.delete(node);
          } else if (kind === 13) {
            // Inert field mutation (not styleRecordV2 / layout / structure): should still reuse.
            node.title = titleTag;
          } else if (kind === 14) {
            const b = scene.boxes.get(node);
            if (b && !Array.isArray(b) && !(b instanceof Float32Array)
              && typeof b.x === 'number' && typeof b.y === 'number') {
              const rx = Math.round(b.x);
              const ry = Math.round(b.y);
              if (rx !== b.x || ry !== b.y) {
                b.x = rx;
                b.y = ry;
              }
            }
          } else {
            scene.rowOfNull = setNull;
          }
        };
        applyTo(fastScene);
        applyTo(refScene);
      }

      const beforeMutatedText = fastScene.textCalls;
      const fOut = outcomeOf(pair.fast.tryBuild(fastScene.makeInput(-4, 1050, true)));
      const rOut = outcomeOf(pair.ref.tryBuild(refScene.makeInput(-4, 1050, false)));
      assertOutcomeEqual(fOut, rOut, `iter ${iter} mutated parity (ops=${ops})`);
      if (!fOut.ok) {
        errorCount += 1;
        if (cachePreservingIter) {
          assert.equal(fastScene.textCalls, beforeMutatedText,
            `iter ${iter}: cache-preserving mutation must still reuse even when the kernel rejects the tree`);
        }
      } else if (fastScene.textCalls === beforeMutatedText) {
        if (!cachePreservingIter) reusedCount += 1;
      } else {
        fallbackCount += 1;
        assert.ok(!cachePreservingIter, `iter ${iter}: cache-preserving mutation must not fall back (textCalls +${fastScene.textCalls - beforeMutatedText})`);
      }
    } finally {
      disposePair(pair);
    }
  }

  assert.ok(fallbackCount >= 30, `fuzz must exercise fallback path (got ${fallbackCount})`);
  assert.ok(errorCount >= 1, `fuzz must exercise fail-closed rejections (got ${errorCount})`);
  void reusedCount;
});

function refWalkOrder(root) {
  const out = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    out.push(node);
    const kids = Array.isArray(node.childNodes) ? node.childNodes : null;
    if (kids) {
      for (let i = 0; i < kids.length; i += 1) visit(kids[i]);
    }
  };
  visit(root);
  return out;
}

function assertWalkMatchesReference(root, label) {
  const expected = refWalkOrder(root);
  const actualOrder = scenePassWalkOrder(root);
  assert.deepStrictEqual(actualOrder, expected, `${label}: scenePassWalkOrder deepStrictEqual`);
  assert.equal(actualOrder.length, expected.length, `${label}: length`);
  for (let i = 0; i < expected.length; i += 1) {
    assert.equal(actualOrder[i], expected[i], `${label}: identity at ${i}`);
  }
  const visited = [];
  walkRank(root, (node) => visited.push(node));
  assert.deepStrictEqual(visited, expected, `${label}: walkRank deepStrictEqual`);
}

function randomTree(rng, targetNodes) {
  let nextId = 1;
  const pool = [];
  const newNode = () => {
    const n = {
      nodeId: rng() < 0.9 ? nextId++ : undefined,
      childNodes: [],
    };
    if (n.nodeId === undefined) {
      if (rng() < 0.5) n.id = nextId++;
      delete n.nodeId;
    } else if (rng() < 0.15) {
      n.nodeId = 1 + randInt(rng, Math.max(1, nextId));
    }
    pool.push(n);
    return n;
  };
  const root = newNode();
  while (pool.length < targetNodes) {
    const parent = pool[randInt(rng, pool.length)];
    const child = newNode();
    if (rng() < 0.9) {
      if (!Array.isArray(parent.childNodes)) parent.childNodes = [];
      parent.childNodes.push(child);
    } else {
      // Non-array leaf that is never given children in tree construction; keep child attached via array.
      parent.childNodes = parent.childNodes && Array.isArray(parent.childNodes) ? parent.childNodes : [];
      parent.childNodes.push(child);
    }
  }
  for (const n of pool) {
    const r = rng();
    if (r < 0.2 && n.childNodes.length === 0) n.childNodes = null;
    else if (r < 0.3 && n.childNodes.length === 0) n.childNodes = undefined;
    else if (r < 0.35 && n.childNodes.length === 0) delete n.childNodes;
    else if (r < 0.38 && n.childNodes.length === 0) n.childNodes = 'leaf-str';
  }
  return { root, pool };
}

test('scene-pass-graph walkRank and scenePassWalkOrder match plain DFS reference across random trees and mutations', () => {
  const rng = createRng(0x5c3e7a1);
  const nonArrayValues = [null, undefined, 'non-array', { length: 2 }, 42];

  for (let t = 0; t < 25; t += 1) {
    const { root, pool } = randomTree(rng, 25 + randInt(rng, 80));
    resetScenePassWalkStats();
    assertWalkMatchesReference(root, `tree ${t} initial`);
    const buildsAfterWarm = scenePassWalkStats().builds;
    assertWalkMatchesReference(root, `tree ${t} cached`);
    assert.equal(scenePassWalkStats().builds, buildsAfterWarm, `tree ${t}: unchanged tree must hit cache`);

    for (let step = 0; step < 35; step += 1) {
      const node = pool[randInt(rng, pool.length)];
      const kind = randInt(rng, 14);
      if (kind === 0 && Array.isArray(node.childNodes)) {
        const fresh = { nodeId: 10000 + t * 100 + step, childNodes: [] };
        pool.push(fresh);
        node.childNodes.push(fresh);
      } else if (kind === 1 && Array.isArray(node.childNodes) && node.childNodes.length > 0) {
        node.childNodes.pop();
      } else if (kind === 2 && Array.isArray(node.childNodes)) {
        const fresh = { nodeId: 20000 + t * 100 + step, childNodes: [] };
        pool.push(fresh);
        node.childNodes.splice(randInt(rng, node.childNodes.length + 1), 0, fresh);
      } else if (kind === 3 && Array.isArray(node.childNodes) && node.childNodes.length > 0) {
        node.childNodes.splice(randInt(rng, node.childNodes.length), 1);
      } else if (kind === 4 && Array.isArray(node.childNodes) && node.childNodes.length >= 2) {
        const kids = node.childNodes;
        const i = randInt(rng, kids.length);
        let j = randInt(rng, kids.length - 1);
        if (j >= i) j += 1;
        const tmp = kids[i];
        kids[i] = kids[j];
        kids[j] = tmp;
      } else if (kind === 5 && Array.isArray(node.childNodes) && node.childNodes.length > 0) {
        const fresh = { nodeId: 30000 + t * 100 + step, childNodes: [] };
        pool.push(fresh);
        node.childNodes[randInt(rng, node.childNodes.length)] = fresh;
      } else if (kind === 6 && Array.isArray(node.childNodes)) {
        node.childNodes.reverse();
      } else if (kind === 7) {
        node.childNodes = Array.isArray(node.childNodes) ? node.childNodes.slice() : [];
      } else if (kind === 8) {
        const existing = pool[randInt(rng, pool.length)];
        // Avoid cycles: only attach leaf nodes or nodes that do not contain `node` in their subtree.
        const sub = refWalkOrder(existing);
        if (existing !== node && !sub.includes(node) && existing !== root) {
          if (!Array.isArray(node.childNodes)) node.childNodes = [];
          node.childNodes.push(existing);
        }
      } else if (kind === 9) {
        node.childNodes = nonArrayValues[randInt(rng, nonArrayValues.length)];
      } else if (kind === 10) {
        node.childNodes = [];
      } else if (kind === 11 && Array.isArray(node.childNodes) && node.childNodes.length > 0) {
        // Move a child to another node.
        const moved = node.childNodes.pop();
        if (moved && typeof moved === 'object' && moved !== node && moved !== root) {
          const others = pool.filter((p) => p !== moved && p !== root);
          const target = others[randInt(rng, others.length)];
          if (target && !refWalkOrder(moved).includes(target)) {
            if (!Array.isArray(target.childNodes)) target.childNodes = [];
            target.childNodes.push(moved);
          }
        }
      } else if (kind === 12) {
        // Non-array to another non-array value keeps the leaf snapshot valid.
        node.childNodes = nonArrayValues[randInt(rng, nonArrayValues.length)];
      } else {
        node.nodeId = 500 + randInt(rng, 50);
      }
      // Guard against accidental cycles from repeated moves of shared subtrees:
      // verify by bounded iterative reference with guard and bail out if guard tripped.
      const expected = refWalkOrderBounded(root, 200000);
      assert.ok(expected !== null, `tree ${t} step ${step}: tree remained cycle-free`);
      assertWalkMatchesReference(root, `tree ${t} step ${step} kind ${kind}`);
    }
  }
});

function refWalkOrderBounded(root, limit) {
  const out = [];
  const stack = [root];
  while (stack.length > 0 && out.length < limit) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    out.push(node);
    const kids = Array.isArray(node.childNodes) ? node.childNodes : null;
    if (kids) for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
  }
  return out.length < limit ? out : null;
}
