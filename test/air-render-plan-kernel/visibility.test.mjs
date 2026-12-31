// M346 KG-vis: StyleRecord v2 word 87 visibility hidden / collapse kernel
// semantics through the committed feature-off dist wasm, with JS oracle
// (`buildRenderPlan`) parity on the covered slice.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildRenderPlan,
  packRenderPlan,
} from '../air-runtime/oracle/render-plan-oracle.mjs';
import { groupInstances } from '../../src/air-render/batch.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  ITEM_STRIDE_FLOATS,
  ITEM_MATRIX_STRIDE_FLOATS,
  SceneBuilder,
  STYLE_STRIDE_U32,
  decodeBatchRows,
  decodeItemMatrixRows,
  decodeItemRows,
  loadKernel,
  projectJsBatch,
  projectJsItem,
  projectJsItemMatrix,
  runKernelScene,
  runKernelTables,
} from './helpers.mjs';

const kernelPromise = loadKernel();

const STATUS_OK = 0;
const STATUS_UNSUPPORTED_FEATURE = 3;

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
    return;
  }
  assert.equal(kernel.gradTable.present, true, `${label}: grad table present`);
  assert.equal(kernel.gradTable.width, jsGradTable.width, `${label}: grad table width`);
  assert.equal(kernel.gradTable.stopCount, jsGradTable.stopCount, `${label}: grad table stopCount`);
  assert.equal(kernel.gradTable.usedTexels, jsGradTable.usedTexels, `${label}: grad table usedTexels`);
  assert.equal(kernel.gradTable.version, jsGradTable.version, `${label}: grad table version`);
  assert.equal(kernel.gradTable.len, jsGradTable.data.length, `${label}: grad table float length`);
  assert.deepEqual(
    Array.from(kernel.gradTable.data),
    Array.from(jsGradTable.data),
    `${label}: grad table data parity`,
  );
}

function assertParity(scene, kernel, label) {
  const { plan, packed, grouped } = buildReference(scene);
  assert.equal(
    kernel.status,
    0,
    `${label}: kernel build status ${kernel.status} (feature=${kernel.unsupportedFeature}, node=${kernel.unsupportedNode})`,
  );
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

function cloneTables(tables) {
  return {
    nodes: tables.nodes.slice(),
    children: tables.children.slice(),
    styles: tables.styles.slice(),
    runs: tables.runs.slice(),
    glyphs: tables.glyphs.slice(),
    gradients: tables.gradients.slice(),
    gradientStops: tables.gradientStops.slice(),
    transforms: tables.transforms.slice(),
  };
}

function styleRowOffset(tables, nodeIndex) {
  const styleRow = tables.nodes[nodeIndex * 12 + 4];
  return styleRow * STYLE_STRIDE_U32;
}

async function runScene(builder) {
  const kernel = await kernelPromise;
  const scene = builder.buildJsScene();
  return { scene, kernel: runKernelScene(kernel, scene) };
}

function textRun(rect = [5, 5, 20, 10]) {
  return {
    rect,
    glyphs: [{ rect: [rect[0], rect[1], 6, 8], uvs: [0, 0, 1, 1], textureRef: 1 }],
  };
}

test('visibility hidden/collapse: hidden element emits no own box, visible control parity', async () => {
  for (const visibility of ['hidden', 'collapse']) {
    const b = new SceneBuilder({ width: 120, height: 80 });
    b.addElement({
      nodeId: 1,
      rect: [0, 0, 120, 80],
      style: { bgColor: [1, 0, 0, 1], visibility },
    });
    const { scene, kernel } = await runScene(b);
    assert.equal(kernel.status, STATUS_OK);
    assert.equal(kernel.itemCount, 0, `${visibility}: hidden element emits no items`);
    const { plan } = assertParity(scene, kernel, `hidden root ${visibility}`);
    assert.equal(plan.items.length, 0);
  }

  // Positive visibility parity: explicit visible root still paints.
  const b = new SceneBuilder({ width: 120, height: 80 });
  b.addElement({
    nodeId: 1,
    rect: [0, 0, 120, 80],
    style: { bgColor: [0.2, 0.4, 0.6, 1], visibility: 'visible' },
  });
  const { scene, kernel } = await runScene(b);
  const { plan } = assertParity(scene, kernel, 'visible root');
  assert.equal(plan.items.length, 1);
  assert.equal(kernel.itemCount, 1);
});

test('visibility hidden ancestor: explicit visible child keeps ancestor clip and opacity', async () => {
  const b = new SceneBuilder({ width: 120, height: 80 });
  const root = b.addElement({
    nodeId: 1,
    rect: [0, 0, 100, 80],
    style: { bgColor: [1, 0, 0, 1], overflow: 'hidden', opacity: 0.5, visibility: 'hidden' },
  });
  // Plain descendant inherits hidden (computed row word 87 = 1).
  const plain = b.addElement({
    nodeId: 2,
    parent: root,
    rect: [10, 10, 30, 20],
    style: { bgColor: [0, 1, 0, 1] },
  });
  // Explicit visible descendant reappears with the hidden ancestor's clip +
  // opacity multiplier.
  b.addElement({
    nodeId: 3,
    parent: root,
    rect: [40, 10, 30, 20],
    style: { bgColor: [0, 0, 1, 1], visibility: 'visible' },
  });
  // Visible grandchild under the plain hidden child also reappears.
  b.addElement({
    nodeId: 4,
    parent: plain,
    rect: [15, 15, 10, 10],
    style: { bgColor: [1, 1, 0, 1], visibility: 'visible' },
  });
  const { scene, kernel } = await runScene(b);
  const { plan } = assertParity(scene, kernel, 'hidden ancestor + visible descendants');
  // Paint order: the plain hidden child is visited first, so its visible
  // grandchild (node 4) paints before the later visible sibling (node 3).
  assert.deepEqual(plan.items.map((i) => i.nodeId), [4, 3]);
  assert.deepEqual(plan.items.map((i) => i.opacity), [0.5, 0.5]);
  for (const item of plan.items) {
    assert.deepEqual(item.clipRect, [0, 0, 100, 80], 'hidden ancestor clip still applies');
  }
  assert.equal(kernel.itemCount, 2);
});

test('visibility hidden text suppressed; explicit visible text under hidden ancestor reappears', async () => {
  const b = new SceneBuilder({ width: 120, height: 80 });
  const root = b.addElement({
    nodeId: 1,
    rect: [0, 0, 120, 80],
    style: { visibility: 'hidden' },
  });
  // Shared parent row: computed hidden word 87 = 1 -> suppressed.
  b.addText({ nodeId: 2, parent: root, shareParentStyle: true, rect: [5, 5, 20, 10], runs: [textRun()] });
  // Own style row inherits hidden from the parent (computed row) -> suppressed.
  b.addText({ nodeId: 3, parent: root, style: { color: [1, 1, 1, 1] }, rect: [30, 5, 20, 10], runs: [textRun([30, 5, 20, 10])] });
  // Explicit visible text row reappears.
  b.addText({
    nodeId: 4,
    parent: root,
    style: { color: [1, 1, 1, 1], visibility: 'visible' },
    rect: [60, 5, 20, 10],
    runs: [textRun([60, 5, 20, 10])],
  });
  const { scene, kernel } = await runScene(b);
  const { plan } = assertParity(scene, kernel, 'hidden text');
  assert.deepEqual(plan.items.map((i) => i.nodeId), [4]);
  assert.equal(plan.textRuns.length, 1, 'only the visible text run is recorded');
});

test('visibility hidden pseudo suppressed; explicit visible pseudo under hidden origin paints', async () => {
  const b = new SceneBuilder({ width: 120, height: 80 });
  const root = b.addElement({
    nodeId: 1,
    rect: [0, 0, 120, 80],
    style: { bgColor: [1, 0, 0, 1], visibility: 'hidden' },
  });
  // Hidden computed pseudo row (inherits origin hidden) -> suppressed.
  b.addPseudo({
    nodeId: 1,
    parent: root,
    pseudo: '::before',
    style: { bgColor: [0, 1, 0, 1] },
    rect: [5, 5, 20, 20],
    content: 'X',
  });
  // Explicit visible pseudo row paints the pseudo-content placeholder.
  b.addPseudo({
    nodeId: 1,
    parent: root,
    pseudo: '::after',
    style: { bgColor: [0, 0, 1, 1], color: [1, 1, 1, 1], visibility: 'visible' },
    rect: [30, 5, 20, 20],
    content: 'Y',
  });
  const { scene, kernel } = await runScene(b);
  const { plan } = assertParity(scene, kernel, 'hidden pseudo');
  // The hidden ::before emits nothing; the visible ::after emits its own
  // background box + the pseudo-content placeholder box.
  assert.equal(plan.items.length, 2);
  assert.deepEqual(plan.items.map((i) => i.pseudo), ['::after', '::after']);
  assert.equal(plan.items.filter((i) => i.role === 'pseudo-content').length, 1);
  assert.equal(kernel.itemCount, 2);
});

test('visibility kernel fail-closed negatives and paint-only skip through the wasm ABI', async () => {
  const kernel = await kernelPromise;
  const b = new SceneBuilder({ width: 100, height: 80 });
  b.addElement({ nodeId: 1, rect: [0, 0, 100, 80], style: { bgColor: [0.2, 0.3, 0.4, 1] } });
  const viewport = { width: 100, height: 80, dpr: 1, scrollX: 0, scrollY: 0 };
  const base = b.encode();

  // Unknown visibility enum (> 2) fails closed as feature 14 (unknown enum).
  let tables = cloneTables(base);
  tables.styles[styleRowOffset(tables, 0) + 87] = 3;
  let r = runKernelTables(kernel, viewport, tables);
  assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE);
  assert.equal(r.unsupportedFeature, 14);
  assert.equal(r.unsupportedNode, 1);
  kernel.wasm.air_render_session_free(r.handle);

  // Hidden element with paint-only SideRef words 112/114/119 (and no staged
  // rows) emits nothing and does not fail; the visible control fails closed
  // with the mapped feature code (5/7/12).
  for (const [word, feature] of [[112, 5], [114, 7], [119, 12]]) {
    tables = cloneTables(base);
    tables.styles[styleRowOffset(tables, 0) + 87] = 1;
    tables.styles[styleRowOffset(tables, 0) + word] = 1;
    r = runKernelTables(kernel, viewport, tables);
    assert.equal(r.status, STATUS_OK, `hidden word ${word}: status ${r.status}`);
    assert.equal(r.itemCount, 0, `hidden word ${word}: no items`);
    kernel.wasm.air_render_session_free(r.handle);

    tables = cloneTables(base);
    tables.styles[styleRowOffset(tables, 0) + word] = 1;
    r = runKernelTables(kernel, viewport, tables);
    assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE, `visible word ${word}`);
    assert.equal(r.unsupportedFeature, feature, `visible word ${word}: feature`);
    assert.equal(r.unsupportedNode, 1);
    kernel.wasm.air_render_session_free(r.handle);
  }

  // Inherited-context word 109 (shadow) stays fail-closed even when hidden.
  tables = cloneTables(base);
  tables.styles[styleRowOffset(tables, 0) + 87] = 1;
  tables.styles[styleRowOffset(tables, 0) + 109] = 1;
  r = runKernelTables(kernel, viewport, tables);
  assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE);
  assert.equal(r.unsupportedFeature, 2);
  kernel.wasm.air_render_session_free(r.handle);

  // display:none still validates visibility during decode (word 87 = 3 fails
  // closed before the prune); display:none + hidden + word 112 prunes clean.
  tables = cloneTables(base);
  tables.styles[styleRowOffset(tables, 0) + 1] = 1;
  tables.styles[styleRowOffset(tables, 0) + 87] = 3;
  r = runKernelTables(kernel, viewport, tables);
  assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE);
  assert.equal(r.unsupportedFeature, 14);
  kernel.wasm.air_render_session_free(r.handle);

  tables = cloneTables(base);
  tables.styles[styleRowOffset(tables, 0) + 1] = 1;
  tables.styles[styleRowOffset(tables, 0) + 87] = 1;
  tables.styles[styleRowOffset(tables, 0) + 112] = 1;
  r = runKernelTables(kernel, viewport, tables);
  assert.equal(r.status, STATUS_OK);
  assert.equal(r.itemCount, 0);
  kernel.wasm.air_render_session_free(r.handle);
});

test('visibility hidden mixed SideRef words reject on first non-paint word', async () => {
  const kernel = await kernelPromise;
  const b = new SceneBuilder({ width: 100, height: 80 });
  b.addElement({ nodeId: 1, rect: [0, 0, 100, 80], style: { bgColor: [0.2, 0.3, 0.4, 1] } });
  const viewport = { width: 100, height: 80, dpr: 1, scrollX: 0, scrollY: 0 };
  const base = b.encode();
  const runWords = (hidden, words) => {
    const tables = cloneTables(base);
    if (hidden) tables.styles[styleRowOffset(tables, 0) + 87] = 1;
    for (const word of words) tables.styles[styleRowOffset(tables, 0) + word] = 1;
    return runKernelTables(kernel, viewport, tables);
  };

  // A paint-only word earlier in the row must never mask a later non-paint /
  // inherited-context word on a hidden element.
  let r = runWords(true, [114, 117]);
  assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE);
  assert.equal(r.unsupportedFeature, 10);
  assert.equal(r.unsupportedNode, 1);
  kernel.wasm.air_render_session_free(r.handle);

  r = runWords(true, [112, 115]);
  assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE);
  assert.equal(r.unsupportedFeature, 8);
  assert.equal(r.unsupportedNode, 1);
  kernel.wasm.air_render_session_free(r.handle);

  r = runWords(true, [113, 118]);
  assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE);
  assert.equal(r.unsupportedFeature, 11);
  assert.equal(r.unsupportedNode, 1);
  kernel.wasm.air_render_session_free(r.handle);

  // Both words paint-only (filters 112 + images 119) -> accepted, no items.
  r = runWords(true, [112, 119]);
  assert.equal(r.status, STATUS_OK);
  assert.equal(r.itemCount, 0);
  kernel.wasm.air_render_session_free(r.handle);

  // Visible control keeps first-word attribution unchanged: 114 + 117 -> 7.
  r = runWords(false, [114, 117]);
  assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE);
  assert.equal(r.unsupportedFeature, 7);
  assert.equal(r.unsupportedNode, 1);
  kernel.wasm.air_render_session_free(r.handle);
});

test('visibility hidden pseudo returns before pseudo subcase flags (decoration fails closed only when visible)', async () => {
  const kernel = await kernelPromise;
  const viewport = { width: 100, height: 80, dpr: 1, scrollX: 0, scrollY: 0 };

  const buildTables = (originVisibility, pseudoVisibility, pseudoFlags) => {
    const b = new SceneBuilder({ width: 100, height: 80 });
    const root = b.addElement({
      nodeId: 1,
      rect: [0, 0, 100, 80],
      style: { bgColor: [0.2, 0.3, 0.4, 1], visibility: originVisibility },
    });
    b.addPseudo({
      nodeId: 1,
      parent: root,
      pseudo: '::before',
      style: { color: [1, 1, 1, 1], visibility: pseudoVisibility },
      rect: [5, 5, 20, 20],
      content: 'X',
      flags: pseudoFlags,
    });
    return b.encode();
  };

  // Pseudo decoration flag bit 5 (32): hidden pseudo returns before the flag
  // check; visible pseudo fails closed with feature 25.
  let r = runKernelTables(kernel, viewport, buildTables('hidden', 'hidden', 32));
  assert.equal(r.status, STATUS_OK);
  assert.equal(r.itemCount, 0);
  kernel.wasm.air_render_session_free(r.handle);

  r = runKernelTables(kernel, viewport, buildTables('visible', 'visible', 32));
  assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE);
  assert.equal(r.unsupportedFeature, 25);
  kernel.wasm.air_render_session_free(r.handle);
});

test('visibility kernel item stride unchanged (72 f32) for visible items', async () => {
  const kernel = await kernelPromise;
  const b = new SceneBuilder({ width: 100, height: 80 });
  b.addElement({
    nodeId: 1,
    rect: [0, 0, 100, 80],
    style: { bgColor: [0.2, 0.3, 0.4, 1], visibility: 'visible' },
  });
  const { kernel: r } = await runScene(b);
  assert.equal(r.itemCount, 1);
  assert.equal(r.items.length, ITEM_STRIDE_FLOATS);
  assert.equal(r.instances.length, INSTANCE_STRIDE_FLOATS);
  kernel.wasm.air_render_session_free(r.handle);
});
