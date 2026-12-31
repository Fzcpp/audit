import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildRenderPlan,
  packRenderPlan,
} from '../air-runtime/oracle/render-plan-oracle.mjs';
import { groupInstances } from '../../src/air-render/batch.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
} from '../../src/air-contracts/instance-layout.mjs';
import {
  ITEM_MATRIX_STRIDE_FLOATS,
  SceneBuilder,
  decodeBatchRows,
  decodeItemMatrixRows,
  decodeItemRows,
  loadKernel,
  projectJsBatch,
  projectJsItem,
  projectJsItemMatrix,
  runKernelScene,
} from './helpers.mjs';

const kernelPromise = loadKernel();

function buildReference(scene) {
  const plan = buildRenderPlan({
    root: scene.root,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    textRunsProvider: scene.textRunsProvider,
    sideTables: scene.sideTables,
    viewport: scene.viewport,
    ...(scene.pseudoElements ? { pseudoElements: scene.pseudoElements } : {}),
  });
  const packed = packRenderPlan(plan);
  const grouped = groupInstances(packed.buffer, packed.instanceCount);
  return { plan, packed, grouped };
}

function assertGradTableParity(kernel, jsGradTable, label) {
  if (!jsGradTable) {
    assert.equal(kernel.gradTable.present, false, `${label}: grad table absent`);
    assert.equal(kernel.gradTable.len, 0, `${label}: grad table len 0`);
    assert.equal(kernel.gradTable.width, 0, `${label}: grad table width 0`);
    assert.equal(kernel.gradTable.stopCount, 0, `${label}: grad table stopCount 0`);
    assert.equal(kernel.gradTable.usedTexels, 0, `${label}: grad table usedTexels 0`);
    assert.equal(kernel.gradTable.version, 0, `${label}: grad table version 0`);
    return;
  }
  assert.equal(kernel.gradTable.present, true, `${label}: grad table present`);
  assert.equal(jsGradTable.height, 1, `${label}: JS grad table height`);
  assert.equal(jsGradTable.texelsPerStop, 2, `${label}: JS grad table texelsPerStop`);
  assert.equal(jsGradTable.floatsPerStop, 8, `${label}: JS grad table floatsPerStop`);
  assert.equal(kernel.gradTable.width, jsGradTable.width, `${label}: grad table width`);
  assert.equal(kernel.gradTable.stopCount, jsGradTable.stopCount, `${label}: grad table stopCount`);
  assert.equal(kernel.gradTable.usedTexels, jsGradTable.usedTexels, `${label}: grad table usedTexels`);
  assert.equal(kernel.gradTable.version, jsGradTable.version, `${label}: grad table version`);
  assert.equal(kernel.gradTable.len, jsGradTable.data.length, `${label}: grad table float length`);
  assert.equal(kernel.gradTable.len, kernel.gradTable.width * 4, `${label}: width*4 == len`);
  assert.equal(kernel.gradTable.usedTexels, kernel.gradTable.stopCount * 2, `${label}: stopCount*2 == usedTexels`);
  assert.deepEqual(
    Array.from(kernel.gradTable.data),
    Array.from(jsGradTable.data),
    `${label}: grad table data parity`,
  );
}

function assertParity(scene, kernel, label) {
  const { plan, packed, grouped } = buildReference(scene);
  assert.equal(kernel.status, 0, `${label}: kernel build status ${kernel.status} (feature=${kernel.unsupportedFeature}, node=${kernel.unsupportedNode})`);
  assert.equal(kernel.itemCount, plan.items.length, `${label}: item count`);
  assert.equal(kernel.instanceCount, plan.items.length, `${label}: instance count`);
  assert.deepEqual(
    decodeItemRows(kernel.items),
    plan.items.map(projectJsItem),
    `${label}: item row parity`,
  );
  assert.equal(
    kernel.itemMatrices.length,
    plan.items.length * ITEM_MATRIX_STRIDE_FLOATS,
    `${label}: item matrix table length`,
  );
  assert.deepEqual(
    decodeItemMatrixRows(kernel.itemMatrices),
    plan.items.map((item) => {
      const row = projectJsItemMatrix(item);
      return { matrix: row.slice(0, 6), origin: row.slice(6, 8) };
    }),
    `${label}: item matrix / origin table parity`,
  );
  const expectedInstances = new Uint8Array(
    packed.buffer.buffer,
    packed.buffer.byteOffset,
    packed.buffer.byteLength,
  );
  const actualInstances = new Uint8Array(
    kernel.instances.buffer,
    kernel.instances.byteOffset,
    kernel.instances.byteLength,
  );
  assert.equal(actualInstances.length, expectedInstances.length, `${label}: instance byte length`);
  assert.deepEqual(
    Array.from(actualInstances),
    Array.from(expectedInstances),
    `${label}: instance buffer byte parity`,
  );
  assert.deepEqual(
    decodeBatchRows(kernel.batches),
    grouped.batches.map(projectJsBatch),
    `${label}: batch parity`,
  );
  assertGradTableParity(kernel, plan.gradTable, label);
  return { plan, packed, grouped, kernel };
}

async function runScene(builder) {
  const kernel = await kernelPromise;
  const scene = builder.buildJsScene();
  const result = runKernelScene(kernel, scene);
  return { scene, kernel: result };
}

test('parity: boxes + text slice matches JS emitItem / packRenderPlan / groupInstances', async () => {
  const b = new SceneBuilder({ width: 320, height: 240, dpr: 2, scrollX: 10, scrollY: 5 });
  // root background box
  const root = b.addElement({
    nodeId: 1,
    rect: [0, 0, 320, 240],
    style: { bgColor: [0.25, 0.5, 0.75, 1] },
  });
  // positive z sibling at array index 1
  b.addElement({
    nodeId: 2,
    parent: root,
    rect: [20, 10, 100, 60],
    style: {
      bgColor: [1, 0, 0, 0.5],
      borderColor: [0, 0, 1, 1],
      borderWidths: [2, 2, 2, 2],
      borderStyle: 'solid',
      radius: [8, 8, 8, 8],
      opacity: 0.5,
      zIndex: 2,
    },
  });
  // negative z sibling paints first
  b.addElement({
    nodeId: 3,
    parent: root,
    rect: [5, 5, 40, 30],
    style: { bgColor: [0, 1, 0, 1], zIndex: -1 },
  });
  // border-only dashed uniform
  b.addElement({
    nodeId: 4,
    parent: root,
    rect: [120, 10, 80, 40],
    style: {
      borderColor: [0, 1, 1, 1],
      borderWidths: [4, 4, 4, 4],
      borderStyle: 'dashed',
    },
  });
  // dotted non-uniform border widths + radius
  b.addElement({
    nodeId: 5,
    parent: root,
    rect: [220, 10, 60, 60],
    style: {
      bgColor: [1, 1, 0, 1],
      borderColor: [1, 0, 1, 1],
      borderWidths: [1, 2, 3, 4],
      borderStyle: 'dotted',
      radius: [10, 10, 10, 10],
    },
  });
  // radius overlap scaling (15+15 > 20 => f = 20/30)
  b.addElement({
    nodeId: 6,
    parent: root,
    rect: [40, 100, 20, 20],
    style: { bgColor: [0, 0, 1, 1], radius: [15, 15, 15, 15] },
  });
  // text parent box with opacity + white color
  const textParent = b.addElement({
    nodeId: 7,
    parent: root,
    rect: [20, 100, 180, 40],
    style: { color: [1, 1, 1, 1], opacity: 0.5 },
  });
  b.addText({
    nodeId: 8,
    parent: textParent,
    shareParentStyle: true,
    rect: [20, 100, 180, 40],
    runs: [
      {
        rect: [20, 100, 180, 40],
        color: [0.5, 0.5, 0.5, 0.75],
        textureRef: 2,
        glyphs: [
          {
            rect: [20, 100, 10, 20],
            uvs: [0, 0, 0.5, 1],
            color: [1, 0, 0, 1],
            stroke: { width: 2, color: [0.25, 0.25, 0.25, 0.5] },
          },
          {
            rect: [32, 100, 10, 20],
            uvs: [0.5, 0, 1, 1],
            textureRef: 3,
          },
        ],
      },
    ],
  });
  // own-style text node (distinctOwn true, own opacity multiplies)
  b.addText({
    nodeId: 9,
    parent: textParent,
    style: { color: [0.2, 0.4, 0.6, 1], opacity: 0.5 },
    rect: [20, 150, 100, 20],
    runs: [
      {
        rect: [20, 150, 100, 20],
        glyphs: [
          { rect: [20, 150, 10, 14], uvs: [0.25, 0.25, 0.75, 0.75] },
        ],
      },
    ],
  });
  // display:none subtree must be pruned
  const hidden = b.addElement({
    nodeId: 10,
    parent: root,
    rect: [0, 0, 50, 50],
    style: { bgColor: [1, 1, 1, 1], display: 'none' },
  });
  b.addElement({
    nodeId: 11,
    parent: hidden,
    rect: [0, 0, 10, 10],
    style: { bgColor: [1, 1, 1, 1] },
  });
  // overflow:hidden clip container with border widths -> padding-box clip
  const clipper = b.addElement({
    nodeId: 12,
    parent: root,
    rect: [200, 120, 80, 80],
    style: {
      overflow: 'hidden',
      borderWidths: [2, 3, 4, 5],
      bgColor: [0.5, 0.5, 0.5, 0.5],
    },
  });
  b.addElement({
    nodeId: 13,
    parent: clipper,
    rect: [190, 110, 100, 100],
    style: { bgColor: [1, 0, 1, 1] },
  });
  b.addElement({
    nodeId: 14,
    parent: clipper,
    rect: [500, 500, 20, 20],
    style: { bgColor: [1, 0, 1, 1] },
  });
  b.addText({
    nodeId: 15,
    parent: clipper,
    shareParentStyle: true,
    rect: [200, 180, 40, 15],
    runs: [
      {
        rect: [200, 180, 40, 15],
        glyphs: [
          { rect: [200, 180, 8, 10], uvs: [0, 0, 0.5, 0.5], textureRef: 4 },
          { rect: [200, 198, 8, 10], uvs: [0, 0, 0.5, 0.5], textureRef: 4 },
        ],
      },
    ],
  });

  const { scene, kernel } = await runScene(b);
  assertParity(scene, kernel, 'comprehensive');
});

test('parity: empty scene yields zero items, zero instances, zero batches', async () => {
  const b = new SceneBuilder({ width: 100, height: 100 });
  b.addElement({ nodeId: 1, rect: [0, 0, 100, 100], style: {} });
  const { scene, kernel } = await runScene(b);
  const { plan, packed, grouped } = buildReference(scene);
  assert.equal(kernel.status, 0);
  assert.equal(plan.items.length, 0);
  assert.equal(kernel.itemCount, 0);
  assert.equal(kernel.instanceCount, 0);
  assert.equal(kernel.batchCount, 0);
  assert.equal(packed.buffer.length, 0);
  assert.equal(grouped.batches.length, 0);
});

test('parity: batch grouping merges same-page runs and splits on texture page change (mixed kind)', async () => {
  const b = new SceneBuilder({ width: 200, height: 200 });
  const root = b.addElement({
    nodeId: 1,
    rect: [0, 0, 200, 200],
    style: { bgColor: [0.1, 0.2, 0.3, 1] },
  });
  const text = b.addText({
    nodeId: 2,
    parent: root,
    style: { color: [1, 1, 1, 1] },
    rect: [10, 10, 80, 20],
    runs: [
      {
        rect: [10, 10, 80, 20],
        glyphs: [
          { rect: [10, 10, 8, 12], uvs: [0, 0, 1, 1], textureRef: 0 },
          { rect: [20, 10, 8, 12], uvs: [0, 0, 1, 1], textureRef: 0 },
          { rect: [30, 10, 8, 12], uvs: [0, 0, 1, 1], textureRef: 5 },
        ],
      },
    ],
  });
  const root2 = b.addElement({
    nodeId: 3,
    parent: root,
    rect: [10, 60, 30, 30],
    style: { bgColor: [1, 0, 0, 1] },
  });
  b.addElement({
    nodeId: 4,
    parent: root2,
    rect: [50, 60, 30, 30],
    style: { bgColor: [0, 1, 0, 1] },
  });
  // root box (page 0), glyph(page 0)x2 should merge with box into mixed kind=-1;
  // then glyph(page 5) splits; then box children (page 0) split and merge.
  void text;
  const { scene, kernel } = await runScene(b);
  assertParity(scene, kernel, 'batch-grouping');
  const { grouped } = buildReference(scene);
  assert.ok(grouped.batches.length >= 3, 'expected multiple batches across page changes');
});

test('parity: scroll offset shifts item rects and clip rects identically', async () => {
  const b = new SceneBuilder({ width: 150, height: 120, scrollX: 13.5, scrollY: 7.25 });
  const root = b.addElement({
    nodeId: 1,
    rect: [0, 0, 150, 120],
    style: { overflow: 'hidden', borderWidths: [1, 2, 3, 4], bgColor: [0.2, 0.2, 0.2, 1] },
  });
  b.addElement({
    nodeId: 2,
    parent: root,
    rect: [10, 8, 60, 40],
    style: { bgColor: [0.9, 0.1, 0.1, 0.75], borderWidths: [1, 1, 1, 1], borderStyle: 'solid', borderColor: [1, 1, 1, 1] },
  });
  const { scene, kernel } = await runScene(b);
  assertParity(scene, kernel, 'scroll');
});

test('parity: root/body degenerate overflow clip rescues subtree extent (M710)', async () => {
  const b = new SceneBuilder({ width: 120, height: 80 });
  const root = b.addElement({
    nodeId: 1,
    rect: [0, 0, 120, 0],
    style: { overflow: 'hidden', bgColor: [0.5, 0.5, 0.5, 1] },
  });
  b.addElement({
    nodeId: 2,
    parent: root,
    rect: [10, 5, 40, 20],
    style: { bgColor: [1, 0, 0, 1] },
  });
  const { scene, kernel } = await runScene(b);
  const { plan } = assertParity(scene, kernel, 'degenerate-clip-rescue');
  assert.equal(plan.items.length, 1, 'root box (zero height) skipped; rescued child paints');
});

test('parity: clip collapse rules and opacity zero/accumulation', async () => {
  const b = new SceneBuilder({ width: 160, height: 120 });
  const root = b.addElement({
    nodeId: 1,
    rect: [0, 0, 160, 120],
    style: { bgColor: [0.1, 0.1, 0.1, 1] },
  });
  // depth-2 overflow clip with zero-area padding box: clips both axes off
  // (no M710 rescue past depth 1) so the child is culled.
  const wrapper = b.addElement({
    nodeId: 20,
    parent: root,
    rect: [20, 20, 10, 10],
    style: { bgColor: [0.3, 0.3, 0.3, 1] },
  });
  const clipper = b.addElement({
    nodeId: 2,
    parent: wrapper,
    rect: [20, 20, 10, 10],
    style: { overflow: 'hidden', borderWidths: [5, 5, 5, 5] },
  });
  b.addElement({
    nodeId: 3,
    parent: clipper,
    rect: [20, 20, 10, 10],
    style: { bgColor: [1, 0, 0, 1] },
  });
  // zero-opacity box is still emitted (style alpha decides visibility, not opacity)
  b.addElement({
    nodeId: 4,
    parent: root,
    rect: [50, 10, 30, 30],
    style: { bgColor: [0, 1, 0, 1], borderColor: [1, 1, 1, 1], borderWidths: [1, 1, 1, 1], borderStyle: 'solid', opacity: 0 },
  });
  // nested opacity accumulation clamps and multiplies
  const half = b.addElement({
    nodeId: 5,
    parent: root,
    rect: [90, 10, 40, 40],
    style: { bgColor: [0, 0, 1, 1], opacity: 0.5 },
  });
  b.addElement({
    nodeId: 6,
    parent: half,
    rect: [95, 15, 20, 20],
    style: { bgColor: [1, 0, 0, 0.8], borderColor: [1, 1, 1, 0.9], borderWidths: [2, 2, 2, 2], borderStyle: 'solid', opacity: 0.5 },
  });
  const { scene, kernel } = await runScene(b);
  const { plan } = assertParity(scene, kernel, 'clip-collapse-opacity');
  const clipperItems = plan.items.filter((it) => it.nodeId === 2);
  assert.equal(clipperItems.length, 1, 'clipper emits its own border box');
  const clipperWrapped = plan.items.some((it) => it.nodeId === 20);
  assert.equal(clipperWrapped, true, 'wrapper box paints');
  assert.equal(plan.items.filter((it) => it.nodeId === 3).length, 0, 'zero-area clip past depth 1 culls child');
});

test('parity: solid border-only non-uniform widths and dashed non-uniform uv encoding', async () => {
  const b = new SceneBuilder({ width: 200, height: 120 });
  const root = b.addElement({
    nodeId: 1,
    rect: [0, 0, 200, 120],
    style: { bgColor: [0.2, 0.2, 0.2, 1] },
  });
  b.addElement({
    nodeId: 2,
    parent: root,
    rect: [10, 10, 50, 50],
    style: { borderColor: [1, 0, 0, 0.8], borderWidths: [1, 2, 3, 4], borderStyle: 'solid' },
  });
  b.addElement({
    nodeId: 3,
    parent: root,
    rect: [80, 10, 50, 50],
    style: { borderColor: [0, 1, 0, 1], borderWidths: [2, 4, 2, 4], borderStyle: 'dashed' },
  });
  b.addElement({
    nodeId: 4,
    parent: root,
    rect: [140, 10, 50, 50],
    style: { bgColor: [0, 0, 1, 0.5], borderColor: [1, 1, 0, 1], borderWidths: [3, 3, 3, 3], borderStyle: 'dashed', radius: [6, 6, 6, 6] },
  });
  const { scene, kernel } = await runScene(b);
  assertParity(scene, kernel, 'border-encodings');
});

test('parity: multi-run text node paints every chained run in order', async () => {
  const b = new SceneBuilder({ width: 200, height: 120 });
  const root = b.addElement({
    nodeId: 1,
    rect: [0, 0, 200, 120],
    style: { bgColor: [1, 1, 1, 1] },
  });
  b.addText({
    nodeId: 2,
    parent: root,
    style: { color: [1, 1, 1, 1] },
    rect: [10, 10, 150, 60],
    runs: [
      {
        rect: [10, 10, 150, 20],
        color: [1, 0, 0, 1],
        textureRef: 1,
        glyphs: [
          { rect: [10, 10, 8, 12], uvs: [0, 0, 0.5, 1] },
          { rect: [20, 10, 8, 12], uvs: [0.5, 0, 1, 1] },
        ],
      },
      {
        rect: [10, 30, 150, 20],
        color: [0, 0, 1, 0.5],
        glyphs: [
          { rect: [10, 30, 8, 12], uvs: [0, 0, 0.25, 0.5], color: [0, 1, 0, 1] },
          { rect: [22, 30, 8, 12], uvs: [0.25, 0, 0.5, 0.5], textureRef: 2 },
        ],
      },
      {
        // no explicit rect: glyph-bounds fallback must resolve the run rect
        color: [0.2, 0.2, 0.2, 1],
        glyphs: [
          { rect: [40, 50, 6, 10], uvs: [0, 0, 1, 1] },
          { rect: [48, 52, 6, 10], uvs: [0, 0, 1, 1] },
        ],
      },
    ],
  });
  const { scene, kernel } = await runScene(b);
  const { plan } = assertParity(scene, kernel, 'multi-run');
  assert.equal(plan.items.filter((it) => it.nodeId === 2).length, 6);
  assert.deepEqual(
    plan.items.filter((it) => it.nodeId === 2).map((it) => it.rect[1]),
    [10, 10, 30, 30, 50, 52],
  );
});

test('parity: explicit non-positive run rect drops the run; absent rect uses glyph bounds', async () => {
  const b = new SceneBuilder({ width: 120, height: 80 });
  const root = b.addElement({
    nodeId: 1,
    rect: [0, 0, 120, 80],
    style: { bgColor: [0.5, 0.5, 0.5, 1] },
  });
  b.addText({
    nodeId: 2,
    parent: root,
    style: { color: [1, 1, 1, 1] },
    rect: [0, 0, 120, 80],
    runs: [
      // explicit zero width: dropped even though the glyph is positive
      { rect: [10, 10, 0, 12], glyphs: [{ rect: [10, 10, 8, 12], uvs: [0, 0, 1, 1] }] },
      // explicit negative height: dropped
      { rect: [10, 30, 10, -4], glyphs: [{ rect: [10, 30, 8, 12], uvs: [0, 0, 1, 1] }] },
      // explicit positive rect: painted
      { rect: [10, 50, 20, 12], glyphs: [{ rect: [10, 50, 8, 12], uvs: [0, 0, 1, 1] }] },
      // no rect: glyph-bounds fallback keeps the run
      { glyphs: [{ rect: [40, 60, 6, 10], uvs: [0, 0, 1, 1] }] },
    ],
  });
  const { scene, kernel } = await runScene(b);
  const { plan } = assertParity(scene, kernel, 'run-rect-drop');
  assert.equal(plan.items.filter((it) => it.nodeId === 2).length, 2);
});

test('parity: run with zero glyphs emits nothing and later chained runs still paint', async () => {
  const b = new SceneBuilder({ width: 120, height: 80 });
  const root = b.addElement({
    nodeId: 1,
    rect: [0, 0, 120, 80],
    style: {},
  });
  b.addText({
    nodeId: 2,
    parent: root,
    style: { color: [1, 1, 1, 1] },
    rect: [0, 0, 120, 80],
    runs: [
      { rect: [10, 10, 50, 12], glyphs: [] },
      { rect: [10, 30, 50, 12], glyphs: [{ rect: [10, 30, 8, 12], uvs: [0, 0, 1, 1] }] },
    ],
  });
  const { scene, kernel } = await runScene(b);
  const { plan } = assertParity(scene, kernel, 'empty-run-chain');
  assert.equal(plan.items.length, 1);
});

function close(actual, expected, tolerance, label) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
    `${label}: expected ${expected} ± ${tolerance}, got ${actual}`,
  );
}

function closeArray(actual, expected, tolerance, label) {
  assert.equal(actual.length, expected.length, `${label}: length`);
  for (let i = 0; i < expected.length; i += 1) {
    close(actual[i], expected[i], tolerance, `${label}[${i}]`);
  }
}

test('parity: legacy linear gradient replaces the background box, border box follows, opacity scales stop alpha', async () => {
  const b = new SceneBuilder({ width: 100, height: 100 });
  const grad = b.addGradient({
    type: 'linear',
    angle: 90,
    stops: [
      { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 },
      { color: { r: 0, g: 1, b: 0, a: 1 }, position: 1 },
    ],
  });
  const root = b.addElement({
    nodeId: 1,
    rect: [0, 0, 100, 100],
    style: {
      opacity: 0.5,
      gradRef: grad,
      borderWidths: [2, 2, 2, 2],
      borderStyle: 'solid',
      borderColor: [0, 0, 1, 1],
      bgColor: [1, 0, 0, 1],
    },
  });
  b.addElement({
    nodeId: 2,
    parent: root,
    rect: [0, 0, 30, 30],
    style: { opacity: 0.5, bgColor: [1, 1, 1, 1] },
  });
  // gradient-only element: no background color, no border -> only the gradient item
  b.addElement({
    nodeId: 3,
    parent: root,
    rect: [40, 40, 20, 20],
    style: { gradRef: grad },
  });
  const { scene, kernel } = await runScene(b);
  const { plan } = assertParity(scene, kernel, 'linear-gradient-order');
  assert.deepEqual(
    plan.items.map((i) => [i.kind, i.role, i.nodeId]),
    [
      [2, 'gradient', 1],
      [1, 'border', 1],
      [1, 'background', 2],
      [2, 'gradient', 3],
    ],
  );
  close(plan.items[0].color[3], 0.5, 1e-6, 'gradient color alpha scaled by opacity');
  close(plan.items[1].borderColor[3], 0.5, 1e-6, 'border alpha scaled by opacity');
  close(plan.items[2].color[3], 0.25, 1e-6, 'child opacity accumulates');
  assert.equal(plan.gradTable.stopCount, 2, 'deduped stops shared by both gradient nodes');
  assert.equal(kernel.gradTable.width, 16);
  assert.deepEqual(Array.from(kernel.gradTable.data.slice(0, 16)), [
    1, 0, 0, 0.5, 0, 0, 0, 0,
    0, 1, 0, 0.5, 1, 0, 0, 0,
  ]);
});

test('parity: gradient stop offsets normalize with CSS even distribution, clamping and single-stop defaults', async () => {
  const b = new SceneBuilder({ width: 200, height: 120 });
  const root = b.addElement({ nodeId: 1, rect: [0, 0, 200, 120], style: {} });
  const red = { r: 1, g: 0, b: 0, a: 1 };
  const green = { r: 0, g: 1, b: 0, a: 1 };
  const blue = { r: 0, g: 0, b: 1, a: 1 };
  const cases = [
    { type: 'linear', angle: 90, stops: [{ color: red, position: null }, { color: blue, position: null }] },
    {
      type: 'linear',
      angle: 90,
      stops: [
        { color: red, position: null },
        { color: green, position: 0.25 },
        { color: blue, position: null },
        { color: red, position: null },
        { color: blue, position: 0.75 },
        { color: green, position: null },
      ],
    },
    {
      type: 'linear',
      stops: [
        { color: red, position: 0.5 },
        { color: green, position: 0.2 },
        { color: blue, position: 0.8 },
        { color: red, offset: null },
      ],
    },
    { type: 'linear', stops: [{ color: red, position: null }] },
    { kind: 'radial', radius: 8, stops: [{ color: red }, { color: blue }] },
    // tuple-form stops with a null position (adapter normalizes to a NaN word)
    { kind: 'linear', stops: [[null, [1, 0, 0, 1]], [0.4, [0, 0, 1, 1]], [null, [0, 1, 0, 1]]] },
  ];
  cases.forEach((gradient, index) => {
    const handle = b.addGradient(gradient);
    b.addElement({
      nodeId: 10 + index,
      parent: root,
      rect: [10, 10 + index * 15, 60, 12],
      style: { gradRef: handle },
    });
  });
  const { scene, kernel } = await runScene(b);
  const { plan } = assertParity(scene, kernel, 'gradient-stop-offsets');
  // case 14 (radial red->blue [0,1]) dedupes with case 10's identical stop group
  assert.equal(plan.gradTable.stopCount, 16);
  const offsets = (nodeId) => {
    const item = plan.items.find((it) => it.nodeId === nodeId && it.kind >= 2);
    const base = item.uvRect ? item.uvRect[0] : item.extra[1];
    const count = item.uvRect ? item.uvRect[1] : item.extra[2];
    const out = [];
    for (let k = 0; k < count; k += 1) out.push(plan.gradTable.data[(base + k) * 8 + 4]);
    return out;
  };
  assert.deepEqual(offsets(10), [0, 1]);
  close(offsets(11)[0], 0, 1e-6, 'mixed[0]');
  close(offsets(11)[1], 0.25, 1e-6, 'mixed[1]');
  close(offsets(11)[2], 0.25 + 0.5 / 3, 1e-6, 'mixed[2]');
  close(offsets(11)[3], 0.25 + 1.0 / 3, 1e-6, 'mixed[3]');
  close(offsets(11)[4], 0.75, 1e-6, 'mixed[4]');
  close(offsets(11)[5], 1, 1e-6, 'mixed[5]');
  assert.deepEqual(offsets(12), [0.5, 0.5, Math.fround(0.8), 1]);
  assert.deepEqual(offsets(13), [0]);
  assert.deepEqual(offsets(14), [0, 1]);
  assert.deepEqual(offsets(15), [0, Math.fround(0.4), 1]);
});

test('parity: radial gradients resolve explicit fields and CSS descriptors identically', async () => {
  const b = new SceneBuilder({ width: 200, height: 200 });
  const root = b.addElement({ nodeId: 1, rect: [0, 0, 200, 200], style: {} });
  const red = { r: 1, g: 0, b: 0, a: 1 };
  const blue = { r: 0, g: 0, b: 1, a: 1 };
  const stops = [{ color: red, position: 0 }, { color: blue, position: 1 }];
  const cases = [
    { kind: 'radial', rx: 30, ry: 10, centerX: 5, centerY: -5, stops }, // explicit fields
    { kind: 'radial', stops }, // default ellipse farthest-corner at center
    { type: 'radial', descriptor: 'circle closest-side at center', stops },
    { type: 'radial', descriptor: 'ellipse farthest-corner at left top', stops },
    { type: 'radial', descriptor: 'circle at 25% 75%', stops },
    { type: 'radial', descriptor: 'circle 20px at 10px 5px', stops },
    { kind: 'radial', radius: 12, stops }, // explicit radius circle
    { kind: 'linear', angle: 45, repeating: true, stops }, // repeating linear flag
  ];
  cases.forEach((gradient, index) => {
    const handle = b.addGradient(gradient);
    b.addElement({
      nodeId: 20 + index,
      parent: root,
      rect: [10 + (index % 4) * 45, 10 + Math.floor(index / 4) * 50, 40, 30],
      style: { gradRef: handle },
    });
  });
  const { scene, kernel } = await runScene(b);
  const { plan } = assertParity(scene, kernel, 'radial-geometry');
  const extraOf = (nodeId) => plan.items.find((it) => it.nodeId === nodeId).extra;
  const rectOf = (index) => [10 + (index % 4) * 45, 10 + Math.floor(index / 4) * 50, 40, 30];
  // explicit rx/ry/centerX/centerY (f32-exact)
  assert.deepEqual(extraOf(20), [30, 10, 5, -5]);
  // 40x30 box, default ellipse farthest-corner: hypot(20,15) * [1, 0.75] ratio
  const w = rectOf(1)[2];
  const h = rectOf(1)[3];
  closeArray(extraOf(21), [w * Math.SQRT1_2, h * Math.SQRT1_2, 0, 0], 1e-4, 'default radial');
  assert.deepEqual(extraOf(22), [15, 15, 0, 0], 'circle closest-side = min(20, 15)');
  closeArray(extraOf(23), [w * Math.SQRT2, h * Math.SQRT2, -w / 2, -h / 2], 1e-4, 'farthest-corner at left top');
  const w4 = rectOf(4)[2];
  const h4 = rectOf(4)[3];
  const dx = w4 * 0.75;
  const dy = h4 * 0.75;
  closeArray(extraOf(24), [Math.hypot(dx, dy), Math.hypot(dx, dy), -w4 / 4, h4 / 4], 1e-4, 'circle at 25% 75%');
  assert.deepEqual(extraOf(25), [20, 20, 10 - w / 2, 5 - h / 2], 'explicit px size and position');
  assert.deepEqual(extraOf(26), [12, 12, 0, 0], 'explicit radius circle');
  assert.equal(plan.items.find((it) => it.nodeId === 27).flags, 8, 'repeating flag');
  assert.deepEqual(extraOf(27), [45, 0, 2, 0], 'repeating linear extra [angle, stopBase, stopCount, 0]');
});

test('parity: gradient table dedupes shared stops, separates opacity-scaled stops and grows capacity', async () => {
  // shared gradient across six children -> one 3-stop group
  const shared = {
    type: 'linear',
    angle: 90,
    stops: [0, 1, 2].map((k) => ({ color: { r: 0.125, g: k / 2, b: 0.5, a: 1 }, position: k / 2 })),
  };
  const b = new SceneBuilder({ width: 200, height: 200 });
  const root = b.addElement({ nodeId: 1, rect: [0, 0, 200, 200], style: {} });
  const sharedHandle = b.addGradient(shared);
  for (let i = 0; i < 6; i += 1) {
    b.addElement({
      nodeId: 20 + i,
      parent: root,
      rect: [0, i * 20, 50, 20],
      style: { gradRef: sharedHandle },
    });
  }
  const { scene, kernel } = await runScene(b);
  const sharedParity = assertParity(scene, kernel, 'gradient-dedupe');
  assert.equal(sharedParity.plan.gradTable.stopCount, 3);
  assert.deepEqual(
    sharedParity.plan.items.map((i) => i.extra.slice(1, 3)),
    [[0, 3], [0, 3], [0, 3], [0, 3], [0, 3], [0, 3]],
  );

  // six distinct gradients -> 18 stops, table grows from 16 to 64 texels
  const b2 = new SceneBuilder({ width: 200, height: 200 });
  const root2 = b2.addElement({ nodeId: 1, rect: [0, 0, 200, 200], style: {} });
  for (let i = 0; i < 6; i += 1) {
    const handle = b2.addGradient({
      type: 'linear',
      angle: 90 + i,
      stops: [0, 1, 2].map((k) => ({
        color: { r: 0.125 + i * 0.125, g: k / 2, b: 0.5, a: 1 },
        position: k / 2,
      })),
    });
    b2.addElement({
      nodeId: 30 + i,
      parent: root2,
      rect: [0, i * 20, 50, 20],
      style: { gradRef: handle },
    });
  }
  const grow = await runScene(b2);
  const grown = assertParity(grow.scene, grow.kernel, 'gradient-growth');
  assert.deepEqual(grown.plan.items.map((i) => i.extra.slice(0, 3)), [
    [90, 0, 3], [91, 3, 3], [92, 6, 3], [93, 9, 3], [94, 12, 3], [95, 15, 3],
  ]);
  assert.equal(grown.plan.gradTable.stopCount, 18);
  assert.equal(grown.plan.gradTable.usedTexels, 36);
  assert.equal(grown.plan.gradTable.width, 64);
  assert.equal(grown.plan.gradTable.data.length, 256);
  assert.equal(grow.kernel.gradTable.width, 64);
  assert.equal(grow.kernel.gradTable.len, 256);
  assert.deepEqual(Array.from(grow.kernel.gradTable.data.slice(0, 8)), [0.125, 0, 0.5, 1, 0, 0, 0, 0]);
  assert.deepEqual(Array.from(grow.kernel.gradTable.data.slice(136, 144)), [0.75, 1, 0.5, 1, 1, 0, 0, 0]);

  // opacity-scaled stops dedupe per (opacity-scaled) stop list, not per raw gradient
  const b3 = new SceneBuilder({ width: 200, height: 60 });
  const sharedStops = {
    type: 'linear',
    angle: 90,
    stops: [{ color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 }, { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 }],
  };
  const root3 = b3.addElement({ nodeId: 1, rect: [0, 0, 200, 60], style: { opacity: 0.5 } });
  const h3 = b3.addGradient(sharedStops);
  b3.addElement({ nodeId: 2, parent: root3, rect: [0, 0, 50, 20], style: { gradRef: h3 } });
  b3.addElement({ nodeId: 3, parent: root3, rect: [0, 20, 50, 20], style: { gradRef: h3, opacity: 0.5 } });
  b3.addElement({ nodeId: 4, parent: root3, rect: [0, 40, 50, 20], style: { gradRef: h3, opacity: 0 } });
  const opacityRun = await runScene(b3);
  const opacityParity = assertParity(opacityRun.scene, opacityRun.kernel, 'gradient-opacity-dedupe');
  const gradItems = opacityParity.plan.items.filter((i) => i.kind === 2);
  assert.deepEqual(gradItems.map((i) => i.extra.slice(1, 3)), [[0, 2], [2, 2], [4, 2]]);
  assert.equal(opacityParity.plan.gradTable.stopCount, 6);
  assert.deepEqual(Array.from(opacityRun.kernel.gradTable.data.slice(0, 16)), [
    1, 0, 0, 0.5, 0, 0, 0, 0,
    0, 0, 1, 0.5, 1, 0, 0, 0,
  ]);
  closeArray(gradItems[0].color, [1, 0, 0, 0.5], 1e-6, 'opacity item color');
  closeArray(gradItems[1].color, [1, 0, 0, 0.25], 1e-6, 'opacity item color 2');
  closeArray(gradItems[2].color, [1, 0, 0, 0], 1e-6, 'opacity item color 3');
});

test('parity: gradient batches carry hasGradient and mix kinds on the shared page', async () => {
  const b = new SceneBuilder({ width: 120, height: 80 });
  const root = b.addElement({
    nodeId: 1,
    rect: [0, 0, 120, 80],
    style: { bgColor: [0.2, 0.2, 0.2, 1] },
  });
  const lin = b.addGradient({
    kind: 'linear',
    stops: [[0, [1, 0, 0, 1]], [1, [0, 0, 1, 1]]],
  });
  const rad = b.addGradient({
    kind: 'radial',
    radius: 10,
    stops: [[0, [1, 1, 0, 1]], [1, [0, 1, 1, 1]]],
  });
  b.addElement({ nodeId: 2, parent: root, rect: [10, 10, 30, 20], style: { gradRef: lin } });
  b.addElement({ nodeId: 3, parent: root, rect: [50, 10, 30, 20], style: { gradRef: rad } });
  b.addText({
    nodeId: 4,
    parent: root,
    style: { color: [1, 1, 1, 1] },
    rect: [10, 40, 80, 20],
    runs: [
      {
        rect: [10, 40, 80, 20],
        glyphs: [
          { rect: [10, 40, 8, 12], uvs: [0, 0, 1, 1], textureRef: 0 },
          { rect: [20, 40, 8, 12], uvs: [0, 0, 1, 1], textureRef: 2 },
        ],
      },
    ],
  });
  const { scene, kernel } = await runScene(b);
  const { grouped } = assertParity(scene, kernel, 'gradient-batches');
  assert.ok(grouped.batches.length >= 2, 'glyph page 2 splits the shared page 0 run');
  const page0 = grouped.batches.filter((batch) => batch.texturePage === 0);
  assert.ok(page0.length >= 1);
  assert.ok(page0.every((batch) => batch.hasGradient === true), 'page 0 batches carry hasGradient');
  assert.ok(page0.some((batch) => batch.kind === -1), 'mixed box/gradient/glyph run reports kind -1');
  assert.ok(grouped.batches.some((batch) => batch.texturePage === 2 && batch.hasGradient === false));
});

test('parity: text child sharing a gradient parent style row still paints; culled gradients intern no stops', async () => {
  const b = new SceneBuilder({ width: 160, height: 120 });
  const grad = b.addGradient({
    type: 'linear',
    angle: 180,
    stops: [{ color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 }, { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 }],
  });
  const root = b.addElement({
    nodeId: 1,
    rect: [0, 0, 160, 120],
    style: { gradRef: grad, color: [1, 1, 1, 1] },
  });
  b.addText({
    nodeId: 2,
    parent: root,
    shareParentStyle: true,
    rect: [10, 10, 80, 20],
    runs: [
      {
        rect: [10, 10, 80, 20],
        glyphs: [{ rect: [10, 10, 8, 12], uvs: [0, 0, 1, 1] }],
      },
    ],
  });
  const { scene, kernel } = await runScene(b);
  const { plan } = assertParity(scene, kernel, 'gradient-text-child');
  assert.deepEqual(plan.items.map((i) => [i.kind, i.nodeId]), [[2, 1], [5, 2]]);

  // gradient node culled by an overflow clip (and one with a zero rect) must
  // not intern stops: the JS reference only calls addStops inside paintBoxSurface.
  const b2 = new SceneBuilder({ width: 100, height: 100 });
  const grad2 = b2.addGradient({ type: 'linear', stops: [[0, [1, 0, 0, 1]], [1, [0, 1, 0, 1]]] });
  const clipper = b2.addElement({
    nodeId: 1,
    rect: [0, 0, 50, 50],
    style: { overflow: 'hidden', bgColor: [0.1, 0.1, 0.1, 1] },
  });
  b2.addElement({ nodeId: 2, parent: clipper, rect: [200, 200, 30, 30], style: { gradRef: grad2 } });
  b2.addElement({ nodeId: 3, parent: clipper, rect: [10, 10, 0, 30], style: { gradRef: grad2 } });
  const culled = await runScene(b2);
  const culledParity = assertParity(culled.scene, culled.kernel, 'gradient-culled');
  assert.equal(culledParity.plan.gradTable, null, 'JS reference interns no stops for culled gradients');
  assert.equal(culled.kernel.gradTable.present, false);
  assert.equal(culled.kernel.gradTable.len, 0);
});

test('parity: element transforms, percent translate, origin resolution and gradient/border items match JS', async () => {
  const b = new SceneBuilder({ width: 320, height: 240, dpr: 2, scrollX: 5, scrollY: 3 });
  const root = b.addElement({
    nodeId: 1,
    rect: [0, 0, 320, 240],
    style: { bgColor: [0.1, 0.1, 0.1, 1] },
  });

  // identity matrix + percent translate: tx = (-50*100 + 0*60)/100 = -50,
  // ty = (0*100 + 25*60)/100 = 15; origin center = [50, 30].
  const pctTranslate = b.addTransform({
    matrix: [1, 0, 0, 1, 0, 0],
    pctW: [-50, 0],
    pctH: [0, 25],
    origin: { x: 'center', y: 'center' },
  });
  const pctNode = b.addElement({
    nodeId: 2,
    parent: root,
    rect: [20, 10, 100, 60],
    style: {
      bgColor: [1, 0, 0, 0.5],
      borderColor: [0, 0, 1, 1],
      borderWidths: [2, 2, 2, 2],
      borderStyle: 'solid',
      radius: [8, 8, 8, 8],
      transformRef: pctTranslate,
      transformOrigin: { x: 'center', y: 'center' },
    },
  });

  // rotation/skew matrix with keyword origin (left / bottom -> [0, 40]).
  const rotate = b.addTransform({
    matrix: [0.8, 0.6, -0.6, 0.8, 10, -5],
    origin: { x: 'left', y: 'bottom' },
  });
  b.addElement({
    nodeId: 3,
    parent: root,
    rect: [150, 10, 80, 40],
    style: {
      bgColor: [0, 1, 0, 1],
      transformRef: rotate,
      transformOrigin: { x: 'left', y: 'bottom' },
    },
  });

  // scale matrix with string shorthand origin '10px 20%' -> [10, 6].
  const scale = b.addTransform({
    matrix: [1.5, 0, 0, 2, 0, 0],
    origin: '10px 20%',
  });
  b.addElement({
    nodeId: 4,
    parent: root,
    rect: [30, 100, 60, 30],
    style: {
      bgColor: [0, 0, 1, 1],
      transformRef: scale,
      transformOrigin: '10px 20%',
    },
  });

  // legacy gradient + visible border with skew matrix, percent x translate
  // and right/top origin -> [w, 0].
  const grad = b.addGradient({
    type: 'linear',
    angle: 45,
    stops: [
      { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 },
      { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 },
    ],
  });
  const skew = b.addTransform({
    matrix: [1, 0, 0.25, 1, 0, 0],
    pctW: [10, 0],
    origin: { x: 'right', y: 'top' },
  });
  b.addElement({
    nodeId: 5,
    parent: root,
    rect: [120, 100, 50, 50],
    style: {
      gradRef: grad,
      borderColor: [1, 1, 1, 1],
      borderWidths: [3, 3, 3, 3],
      borderStyle: 'solid',
      transformRef: skew,
      transformOrigin: { x: 'right', y: 'top' },
    },
  });

  // numeric + unresolved length origin ('2em' resolves to 0 in JS) -> [0, 12].
  const numeric = b.addTransform({
    matrix: [1, 0, 0, 1, -4, 6],
    origin: { x: '2em', y: 12 },
  });
  b.addElement({
    nodeId: 6,
    parent: root,
    rect: [200, 100, 40, 30],
    style: {
      bgColor: [1, 1, 0, 1],
      transformRef: numeric,
      transformOrigin: { x: '2em', y: 12 },
    },
  });

  // wrong-axis keywords resolve to 0 on both axes -> [0, 0].
  const wrongAxis = b.addTransform({
    matrix: [1, 0, 0, 1, 0, 0],
    origin: { x: 'bottom', y: 'left' },
  });
  b.addElement({
    nodeId: 7,
    parent: root,
    rect: [200, 140, 40, 30],
    style: {
      bgColor: [0, 1, 1, 1],
      transformRef: wrongAxis,
      transformOrigin: { x: 'bottom', y: 'left' },
    },
  });

  // identity matrix row carries an origin-only declaration (center/center).
  const identityOrigin = b.addTransform({
    matrix: [1, 0, 0, 1, 0, 0],
    origin: { x: 'center', y: 'center' },
  });
  b.addElement({
    nodeId: 8,
    parent: root,
    rect: [20, 150, 40, 20],
    style: {
      bgColor: [0.5, 0.5, 0.5, 1],
      transformRef: identityOrigin,
      transformOrigin: { x: 'center', y: 'center' },
    },
  });

  // text child sharing the transformed parent's style row: glyph items keep
  // the identity matrix and zero origin slots (JS emitItem excludes GLYPH).
  b.addText({
    nodeId: 9,
    parent: pctNode,
    shareParentStyle: true,
    rect: [40, 30, 60, 16],
    runs: [
      {
        rect: [40, 30, 60, 16],
        glyphs: [
          { rect: [40, 30, 8, 12], uvs: [0, 0, 0.5, 1] },
          { rect: [50, 30, 8, 12], uvs: [0.5, 0, 1, 1] },
        ],
      },
    ],
  });

  const { scene, kernel } = await runScene(b);
  const { plan } = assertParity(scene, kernel, 'transforms');
  const itemOf = (nodeId) => plan.items.filter((it) => it.nodeId === nodeId);
  assert.deepEqual(itemOf(2)[0].matrix, [1, 0, 0, 1, -50, 15]);
  assert.deepEqual(itemOf(2)[0].transformOrigin, { x: 'center', y: 'center' });
  assert.deepEqual(decodeItemMatrixRows(kernel.itemMatrices).filter((_, i) => plan.items[i].nodeId === 2)[0], {
    matrix: [1, 0, 0, 1, -50, 15],
    origin: [50, 30],
  });
  assert.equal(itemOf(3)[0].matrix[0], Math.fround(0.8));
  assert.deepEqual(decodeItemMatrixRows(kernel.itemMatrices).filter((_, i) => plan.items[i].nodeId === 3)[0].origin, [0, 40]);
  assert.deepEqual(decodeItemMatrixRows(kernel.itemMatrices).filter((_, i) => plan.items[i].nodeId === 4)[0].origin, [10, 6]);
  // gradient item and its border item both carry the skew matrix/origin
  assert.equal(itemOf(5).length, 2);
  assert.deepEqual(itemOf(5).map((it) => it.kind), [2, 1]);
  for (const index of [0, 1]) {
    const pos = plan.items.findIndex((it) => it.nodeId === 5 && it.kind === (index === 0 ? 2 : 1));
    assert.deepEqual(decodeItemMatrixRows(kernel.itemMatrices)[pos].origin, [50, 0]);
  }
  assert.deepEqual(decodeItemMatrixRows(kernel.itemMatrices).filter((_, i) => plan.items[i].nodeId === 6)[0].origin, [0, 12]);
  assert.deepEqual(decodeItemMatrixRows(kernel.itemMatrices).filter((_, i) => plan.items[i].nodeId === 7)[0].origin, [0, 0]);
  assert.deepEqual(decodeItemMatrixRows(kernel.itemMatrices).filter((_, i) => plan.items[i].nodeId === 8)[0], {
    matrix: [1, 0, 0, 1, 0, 0],
    origin: [20, 10],
  });
  for (const index of plan.items.map((it, i) => (it.nodeId === 9 ? i : -1)).filter((i) => i >= 0)) {
    assert.deepEqual(decodeItemMatrixRows(kernel.itemMatrices)[index], {
      matrix: [1, 0, 0, 1, 0, 0],
      origin: [0, 0],
    });
  }
});

test('parity: M947 layout-baked pure-translation transforms pair resolved matrix with pre-bake paint rect', async () => {
  const b = new SceneBuilder({ width: 200, height: 150 });
  const root = b.addElement({
    nodeId: 1,
    rect: [0, 0, 200, 150],
    style: { overflow: 'hidden', bgColor: [0.1, 0.1, 0.1, 1] },
  });

  // Layout baked a pure-translation percent transform (+50%, +50% of 50x40
  // = +25, +20) into the node's layout rect: rect [10, 10] -> [35, 30].
  // The paint rect restores the pre-bake box [10, 10, 50, 40] while the item
  // matrix carries the resolved translation [1, 0, 0, 1, 25, 20].
  const bakedPct = b.addTransform({
    matrix: [1, 0, 0, 1, 0, 0],
    pctW: [50, 0],
    pctH: [0, 50],
    bakedShift: [25, 20],
  });
  const bakedNode = b.addElement({
    nodeId: 2,
    parent: root,
    rect: [35, 30, 50, 40],
    resolvedTransform: [1, 0, 0, 1, 25, 20],
    style: {
      bgColor: [1, 0, 0, 1],
      borderColor: [1, 1, 1, 1],
      borderWidths: [2, 2, 2, 2],
      borderStyle: 'solid',
      overflow: 'hidden',
      transformRef: bakedPct,
    },
  });
  // Child keeps its own layout rect and is clipped by the post-bake parent
  // padding box (matching JS, which builds child clips from the original rect).
  b.addElement({
    nodeId: 3,
    parent: bakedNode,
    rect: [37, 32, 20, 20],
    style: { bgColor: [0, 1, 0, 1] },
  });

  // Original rect intersects the clip, painted (pre-bake) rect leaves it:
  // culling tests the original rect so the item is still emitted.
  const bigShift = b.addTransform({
    matrix: [1, 0, 0, 1, 150, 0],
    bakedShift: [150, 0],
  });
  b.addElement({
    nodeId: 4,
    parent: root,
    rect: [10, 10, 30, 30],
    resolvedTransform: [1, 0, 0, 1, 150, 0],
    style: {
      bgColor: [0, 0, 1, 1],
      transformRef: bigShift,
    },
  });

  // Original rect outside the clip is culled even though the pre-bake rect
  // would fall inside it (layout rect 220 - 100 = 120).
  const negShift = b.addTransform({
    matrix: [1, 0, 0, 1, 100, 0],
    bakedShift: [100, 0],
  });
  b.addElement({
    nodeId: 5,
    parent: root,
    rect: [220, 10, 30, 30],
    resolvedTransform: [1, 0, 0, 1, 100, 0],
    style: {
      bgColor: [1, 0, 1, 1],
      transformRef: negShift,
    },
  });

  // Zero baked shift leaves the paint rect untouched (JS skips the shift).
  const zeroShift = b.addTransform({
    matrix: [1, 0, 0, 1, 0, 0],
    bakedShift: [0, 0],
  });
  b.addElement({
    nodeId: 6,
    parent: root,
    rect: [10, 80, 30, 30],
    resolvedTransform: [1, 0, 0, 1, 0, 0],
    style: {
      bgColor: [0, 1, 1, 1],
      transformRef: zeroShift,
    },
  });

  const { scene, kernel } = await runScene(b);
  const { plan } = assertParity(scene, kernel, 'baked-shift');
  const baked = plan.items.find((it) => it.nodeId === 2);
  assert.deepEqual(baked.rect, [10, 10, 50, 40]);
  assert.deepEqual(baked.matrix, [1, 0, 0, 1, 25, 20]);
  const shifted = plan.items.find((it) => it.nodeId === 4);
  assert.deepEqual(shifted.rect, [-140, 10, 30, 30]);
  assert.equal(shifted.clipRect !== null, true);
  assert.equal(plan.items.some((it) => it.nodeId === 5), false, 'post-bake rect outside clip culls the node');
  assert.deepEqual(plan.items.find((it) => it.nodeId === 6).rect, [10, 80, 30, 30]);
});
