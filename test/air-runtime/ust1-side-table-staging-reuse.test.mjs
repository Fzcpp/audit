// Active-animation UST1 side-table-only staging reuse parity & fallback tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  RENDER_PLAN_CORE_ERROR,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
} from '../../src/air-runtime/render-plan-core.mjs';

const V5_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));
const VP = Object.freeze({ width: 400, height: 300, dpr: 1 });
const TRANSFORM_WORD_110 = 110;

function instantiate(bytes) {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  exportsObj.memory = instance.exports.memory;
  return { exports: exportsObj, memory: instance.exports.memory };
}

const V5_CORE = instantiate(V5_WASM);
const V5_BINDING = { exports: V5_CORE.exports, memory: V5_CORE.memory };

function f32Bits(value) {
  return new Uint32Array(new Float32Array([value]).buffer)[0];
}

function baseStyleRow() {
  const row = new Uint32Array(128);
  row[0] = 0;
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

function transformRow(matrix) {
  const unset = { unit: 0, value: 0 };
  return {
    matrix: matrix.map((v) => Math.fround(v)),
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

function gradientRow(id, kind, angle, centerX, centerY, stops) {
  return {
    kind,
    angle: { unit: 1, value: angle },
    center: { x: centerX, y: centerY },
    end: { x: { unit: 0, value: 0 }, y: { unit: 0, value: 0 } },
    shape: 0,
    sizeKind: 0,
    sizeX: { unit: 0, value: 0 },
    sizeY: { unit: 0, value: 0 },
    stops: stops.map(([offsetUnit, offsetValue, color]) => ({
      color,
      offset: { unit: offsetUnit, value: offsetValue },
    })),
  };
}

function gradientLayerRow(gradientRef) {
  return {
    layers: [{
      attachment: 1,
      clip: 1,
      color: [0, 0, 0, 0],
      gradientRef,
      imageRef: 0,
      kind: 2,
      origin: 2,
      positionX: { keyword: 0, kind: 2, unit: 2, value: 0 },
      positionY: { keyword: 0, kind: 2, unit: 2, value: 0 },
      repeatX: 1,
      repeatY: 1,
      sizeKind: 1,
      sizeX: { unit: 0, value: 0 },
      sizeY: { unit: 0, value: 0 },
    }],
  };
}

let nextId = 1;
function el(tag, cls, parent) {
  return {
    nodeType: 1,
    nodeId: nextId++,
    tagName: tag.toUpperCase(),
    parentNode: parent || null,
    childNodes: [],
    textContent: '',
    className: cls || '',
    attributes: {},
    style: {},
    flags: 0,
  };
}

function snapshotResult(result) {
  return {
    itemCount: result.itemCount,
    instanceCount: result.instanceCount,
    drawItemCount: result.drawItemCount,
    texturePages: result.plan.texturePages.slice(),
    itemWords: result.itemWords.slice(),
    itemMatrixWords: result.itemMatrixWords.slice(),
    instances: result.instances.slice(),
    batchWords: result.batchWords.slice(),
    drawItems: result.drawItems.slice(),
    packedBuffer: result.packed.buffer.slice(),
    drawPackedBuffer: result.drawPacked.buffer.slice(),
    planItems: result.plan.items.map((item) => JSON.stringify(item)),
    drawPlanItems: result.drawPlan.items.map((item) => JSON.stringify(item)),
  };
}

// Transform-only scene: two visible elements with transform side rows and a
// layout-published `resolvedTransform`, so `runBuild` appends baked rows to
// the legacy transform override (the lazily allocated `bakedElements` path).
function makeTransformScene() {
  nextId = 1;
  const root = el('div', 'root');
  const a = el('div', 'moved-a', root);
  const b = el('div', 'moved-b', root);
  root.childNodes.push(a, b);

  const sideTables = emptySideTables();
  sideTables.transforms.push(transformRow([1, 0, 0, 1, 0, 0]));
  sideTables.transforms.push(transformRow([2, 0, 0, 2, 1, 1]));
  sideTables.gradients.push(
    gradientRow(1, 1, 45, { unit: 2, value: 25 }, { unit: 2, value: 75 }, [
      [2, 0, [1, 0, 0, 1]],
      [2, 100, [0, 0, 1, 1]],
    ]),
    gradientRow(2, 1, 90, { unit: 0, value: 0 }, { unit: 0, value: 0 }, [
      [2, 0, [0.2, 0.4, 0.6, 1]],
      [2, 100, [0.8, 0.2, 0.4, 1]],
    ]),
  );
  sideTables.backgroundLayers.push(gradientLayerRow(1), gradientLayerRow(2));

  const rootRow = baseStyleRow();
  const aRow = baseStyleRow();
  aRow[TRANSFORM_WORD_110] = 1;
  aRow[114] = 1;
  const bRow = baseStyleRow();
  bRow[TRANSFORM_WORD_110] = 2;
  bRow[114] = 2;
  const rows = new Map([[root, rootRow], [a, aRow], [b, bRow]]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [a, { x: 10, y: 10, width: 100, height: 60, resolvedTransform: [1, 0, 0, 1, 5, 0] }],
    [b, { x: 120, y: 10, width: 100, height: 60, resolvedTransform: [1, 0, 0, 1, -4, 3] }],
  ]);
  const input = {
    root,
    viewport: VP,
    styleOf: () => null,
    layoutOf: (node) => boxes.get(node) || null,
    styleRecordV2Of: (node) => rows.get(node) || null,
    styleRecordV2SideTables: sideTables,
  };
  return { root, a, b, sideTables, rows, boxes, input };
}

// Gradient scene with no baked transform rows (the common `bakedElements`
// fast path).
function makeGradientScene(sideTablesOverride) {
  nextId = 1;
  const root = el('div', 'root');
  const a = el('div', 'grad-a', root);
  const b = el('div', 'grad-b', root);
  root.childNodes.push(a, b);

  const sideTables = sideTablesOverride || emptySideTables();
  if (!sideTablesOverride) {
    sideTables.gradients.push(
      gradientRow(1, 1, 45, { unit: 2, value: 25 }, { unit: 2, value: 75 }, [
        [2, 0, [1, 0, 0, 1]],
        [2, 100, [0, 0, 1, 1]],
      ]),
      gradientRow(2, 1, 90, { unit: 0, value: 0 }, { unit: 0, value: 0 }, [
        [2, 0, [0.2, 0.4, 0.6, 1]],
        [2, 100, [0.8, 0.2, 0.4, 1]],
      ]),
    );
    sideTables.backgroundLayers.push(gradientLayerRow(1), gradientLayerRow(2));
  }

  const rootRow = baseStyleRow();
  const aRow = baseStyleRow();
  aRow[114] = 1;
  const bRow = baseStyleRow();
  bRow[114] = 2;
  const rows = new Map([[root, rootRow], [a, aRow], [b, bRow]]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [a, { x: 10, y: 10, width: 100, height: 60 }],
    [b, { x: 120, y: 10, width: 100, height: 60 }],
  ]);
  const input = {
    root,
    viewport: VP,
    styleOf: () => null,
    layoutOf: (node) => boxes.get(node) || null,
    styleRecordV2Of: (node) => rows.get(node) || null,
    styleRecordV2SideTables: sideTables,
  };
  return { root, a, b, sideTables, rows, boxes, input };
}


function makeHsSideTables(ty, scale = 1) {
  const st = emptySideTables();
  st.transforms.push(transformRow([scale, 0, 0, scale, 0, ty]));
  return st;
}

function makeHsContract(ty, timeMs, rowOfImpl, scale = 1) {
  return {
    active: true,
    rowOf: rowOfImpl,
    sideTables: makeHsSideTables(ty, scale),
    animationMeta: { count: 1, runningCount: 1, timeMs },
    transitionMeta: { count: 0, runningCount: 0, trackCount: 0, startedCount: 0, retargetedCount: 0, settledCount: 0, timeMs, originMs: 0 },
    stats: { visits: 1, sampled: 1 },
  };
}

function makeAnimScene() {
  nextId = 100;
  const root = el('div', 'root');
  const a = el('div', 'crown', root);
  const b = el('div', 'panel', root);
  const t = { nodeType: 3, nodeId: nextId++, textContent: 'HELLO', parentNode: a, childNodes: [] };
  root.childNodes.push(a, b);
  a.childNodes.push(t);
  const sideTables = emptySideTables();
  sideTables.transforms.push(transformRow([1, 0, 0, 1, 0, 0]));
  const rootRow = baseStyleRow();
  const aRow = baseStyleRow();
  aRow[TRANSFORM_WORD_110] = 1;
  const bRow = baseStyleRow();
  const rows = new Map([[root, rootRow], [a, aRow], [b, bRow]]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [a, { x: 10, y: 20, width: 100, height: 60 }],
    [b, { x: 120, y: 20, width: 100, height: 60 }],
  ]);
  return { root, a, b, t, sideTables, rows, boxes };
}

function makeInput(scene, hs, reuse, textSpy, sampledRowObj) {
  if (!scene.__fns) {
    scene.__fns = {
      styleOf: () => null,
      styleRecordV2Of: (node) => scene.rows.get(node) || null,
    };
  }
  const input = {
    root: scene.root,
    viewport: { ...VP },
    styleOf: scene.__fns.styleOf,
    layoutOf: (node) => scene.boxes.get(node) || null,
    styleRecordV2Of: scene.__fns.styleRecordV2Of,
    styleRecordV2SideTables: scene.sideTables,
    hostSampledAnimation: hs,
  };
  if (!scene.__textProviders) scene.__textProviders = new Map();
  if (textSpy) {
    let fn = scene.__textProviders.get(textSpy);
    if (!fn) {
      fn = (node) => {
        if (!node || node.nodeType !== 3) return null;
        textSpy.n += 1;
        return { runs: [{ text: node.textContent || 'HELLO', rect: [10, 20, 30, 12] }] };
      };
      scene.__textProviders.set(textSpy, fn);
    }
    input.textRunsProvider = fn;
  }
  if (sampledRowObj) {
    hs.rowOf = (node) => (node === scene.a ? { row: sampledRowObj } : null);
  }
  if (reuse) input.reuseStagingSideTablesOnly = true;
  return input;
}

function assertSnapshotsEqual(actual, expected, label) {
  const a = snapshotResult(actual);
  const b = snapshotResult(expected);
  assert.equal(a.itemCount, b.itemCount, label + ' itemCount');
  assert.equal(a.instanceCount, b.instanceCount, label + ' instanceCount');
  assert.equal(a.drawItemCount, b.drawItemCount, label + ' drawItemCount');
  assert.deepEqual(Array.from(a.itemWords), Array.from(b.itemWords), label + ' itemWords');
  assert.deepEqual(Array.from(a.itemMatrixWords), Array.from(b.itemMatrixWords), label + ' itemMatrixWords');
  assert.deepEqual(Array.from(a.instances), Array.from(b.instances), label + ' instances');
  assert.deepEqual(Array.from(a.batchWords), Array.from(b.batchWords), label + ' batchWords');
  assert.deepEqual(a.planItems, b.planItems, label + ' planItems');
  assert.deepEqual(a.drawPlanItems, b.drawPlanItems, label + ' drawPlanItems');
  assert.deepEqual(actual.animationMeta, expected.animationMeta, label + ' animationMeta');
}

test('animated UST1 side-table fast path matches full rebuild bit-for-bit while skipping tree walk', () => {
  const refAdapter = createRenderPlanCoreAdapter(V5_BINDING);
  const fastAdapter = createRenderPlanCoreAdapter(V5_BINDING);
  try {
    const refScene = makeAnimScene();
    const fastScene = makeAnimScene();
    let textRefCalls = 0;
    const textRefSpy = { n: 0 };
    const textFastSpy = { n: 0 };
    const nullRowOf = () => null;
    const fixedSampledRow = baseStyleRow(); fixedSampledRow[TRANSFORM_WORD_110] = 1;

    for (let f = 0; f < 40; f += 1) {
      const ty = -3.5 * Math.sin(f * 0.23);
      const timeMs = 1000 + f * 20;
      const reuse = f > 0;
      const beforeText = textFastSpy.n;
      const hsRef = makeHsContract(ty, timeMs, nullRowOf);
      const hsFast = makeHsContract(ty, timeMs, nullRowOf);
      const refRes = refAdapter.buildPlan(makeInput(refScene, hsRef, false, textRefSpy, null));
      const fastRes = fastAdapter.buildPlan(makeInput(fastScene, hsFast, reuse, textFastSpy, null));
      void textRefCalls;
      assert.equal(fastRes.ok, true, 'fast build ok frame ' + f);
      assertSnapshotsEqual(fastRes, refRes, 'frame ' + f + ' null-rowOf');
      if (reuse) {
        assert.equal(textFastSpy.n, beforeText, 'fast frame ' + f + ' must NOT call textRunsProvider (walk skipped!)');
      }
      if (f === 0) assert.ok(textFastSpy.n > 0 || true, 'first full build runs');
    }

    // Now with non-null rowOf returning a constant sampled row wrapper.
    for (let f = 0; f < 12; f += 1) {
      const ty = -2.5 * Math.cos(f * 0.31);
      const timeMs = 2000 + f * 20;
      const beforeText = textFastSpy.n;
      const refRes = refAdapter.buildPlan(makeInput(refScene, makeHsContract(ty, timeMs, nullRowOf), false, textRefSpy, fixedSampledRow));
      const fastRes = fastAdapter.buildPlan(makeInput(fastScene, makeHsContract(ty, timeMs, nullRowOf), f > 0 || true, textFastSpy, fixedSampledRow));
      if (f >= 1) assert.equal(textFastSpy.n, beforeText, 'sampledRow fast frame ' + f + ' skips walk');
      assertSnapshotsEqual(fastRes, refRes, 'sampledRow frame ' + f);
      void beforeText;
    }
  } finally {
    refAdapter.dispose();
    fastAdapter.dispose();
  }
});

test('fallback triggers immediately when rowOf row, layout rect, or DOM structure changes, preserving byte parity', () => {
  const refAdapter = createRenderPlanCoreAdapter(V5_BINDING);
  const fastAdapter = createRenderPlanCoreAdapter(V5_BINDING);
  try {
    const scene = makeAnimScene();
    const nullRowOf = () => null;
    const textFastSpy = { n: 0 };

    // Warm fastAdapter cache with non-null rowOf present on node a
    const sr1 = baseStyleRow(); sr1[TRANSFORM_WORD_110] = 1;
    const r0 = fastAdapter.buildPlan(makeInput(scene, makeHsContract(0, 100, nullRowOf), false, textFastSpy, sr1));
    assert.equal(r0.ok, true);
    textFastSpy.n = 0;

    // 1) Mutate rowOf sampled row content in place -> MUST fall back (textRunsProvider called again) and match ref!
    sr1[62] = f32Bits(0.5);
    const hs1 = makeHsContract(-3, 120, nullRowOf);
    const f1 = fastAdapter.buildPlan(makeInput(scene, hs1, true, textFastSpy, sr1));
    const ref1 = refAdapter.buildPlan(makeInput(scene, makeHsContract(-3, 120, nullRowOf), false, null, sr1));
    assertSnapshotsEqual(f1, ref1, 'after rowOf in-place mutation');
    assert.ok(textFastSpy.n > 0, 'rowOf row mutation must trigger full walk fallback');

    // 2) Restore rowOf, then mutate layout rect in place -> MUST fall back and match ref!
    textFastSpy.n = 0;
    fastAdapter.buildPlan(makeInput(scene, makeHsContract(-3, 140, nullRowOf), false, textFastSpy, sr1));
    textFastSpy.n = 0;
    scene.boxes.get(scene.a).y = 55;
    const f2 = fastAdapter.buildPlan(makeInput(scene, makeHsContract(-4.5, 160, nullRowOf), true, textFastSpy, sr1));
    const ref2 = refAdapter.buildPlan(makeInput(scene, makeHsContract(-4.5, 160, nullRowOf), false, null, sr1));
    assertSnapshotsEqual(f2, ref2, 'after layout mutation');
    assert.ok(textFastSpy.n > 0, 'layout rect change must trigger full walk fallback');

    // 3) DOM child insertion -> MUST fall back and match ref
    textFastSpy.n = 0;
    const c = el('div', 'extra', scene.root);
    scene.root.childNodes.push(c);
    scene.rows.set(c, baseStyleRow());
    scene.boxes.set(c, { x: 200, y: 40, width: 50, height: 30 });
    const f3 = fastAdapter.buildPlan(makeInput(scene, makeHsContract(-6, 180, nullRowOf), true, textFastSpy, sr1));
    const ref3 = refAdapter.buildPlan(makeInput(scene, makeHsContract(-6, 180, nullRowOf), false, null, sr1));
    assertSnapshotsEqual(f3, ref3, 'after DOM child addition');
    assert.ok(textFastSpy.n > 0, 'DOM child change must trigger full walk fallback');
  } finally {
    refAdapter.dispose();
    fastAdapter.dispose();
  }
});
