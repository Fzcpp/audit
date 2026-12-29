import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildRenderPlan,
  packRenderPlan,
} from '../../src/air-runtime/render-plan.mjs';
import { groupInstances } from '../../src/air-render/batch.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
} from '../../src/air-contracts/instance-layout.mjs';
import {
  SceneBuilder,
  decodeBatchRows,
  decodeItemRows,
  loadKernel,
  projectJsBatch,
  projectJsItem,
  runKernelScene,
} from './helpers.mjs';

const kernelPromise = loadKernel();

function buildReference(scene) {
  const plan = buildRenderPlan({
    root: scene.root,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    textRunsProvider: scene.textRunsProvider,
    viewport: scene.viewport,
  });
  const packed = packRenderPlan(plan);
  const grouped = groupInstances(packed.buffer, packed.instanceCount);
  return { plan, packed, grouped };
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
