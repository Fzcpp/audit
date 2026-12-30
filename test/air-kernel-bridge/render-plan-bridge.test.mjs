import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  buildRenderPlan,
  packRenderPlan,
} from '../../src/air-runtime/render-plan.mjs';
import { groupInstances } from '../../src/air-render/batch.mjs';
import {
  INSTANCE_ATTRIBS,
  INSTANCE_STRIDE_BYTES as LAYOUT_INSTANCE_STRIDE_BYTES,
  INSTANCE_STRIDE_FLOATS as LAYOUT_INSTANCE_STRIDE_FLOATS,
} from '../../src/air-contracts/instance-layout.mjs';
import {
  BATCH_OFF,
  BATCH_STRIDE_U32,
  GLYPH_STRIDE_U32,
  GRADIENT_STOP_STRIDE_U32,
  GRADIENT_STRIDE_U32,
  INSTANCE_OFF,
  INSTANCE_STRIDE_BYTES,
  INSTANCE_STRIDE_FLOATS,
  ITEM_MATRIX_OFF,
  ITEM_MATRIX_STRIDE_FLOATS,
  ITEM_OFF,
  ITEM_STRIDE_FLOATS,
  NODE_STRIDE_U32,
  RENDER_PLAN_BRIDGE_ABI_VERSION,
  RENDER_PLAN_BRIDGE_CORE_ABI_VERSION,
  RENDER_PLAN_BRIDGE_CORE_CAPABILITY,
  RENDER_PLAN_BRIDGE_CORE_KNOWN_CAPABILITIES,
  RENDER_PLAN_BRIDGE_ERROR,
  RENDER_PLAN_BRIDGE_REQUIRED_FUNCTIONS,
  RENDER_PLAN_STATUS,
  RENDER_PLAN_WASM_RELATIVE_PATH,
  RenderPlanBridge,
  RenderPlanBridgeError,
  RUN_STRIDE_U32,
  STYLE_STRIDE_U32,
  TRANSFORM_FLAG_BAKED_SHIFT,
  TRANSFORM_FLAG_ORIGIN_PRESENT,
  TRANSFORM_OFF,
  TRANSFORM_STRIDE_U32,
  createRenderPlanBridge,
  createRenderPlanBridgeAsync,
  decodeBatchRows,
  decodeItemMatrixRows,
  decodeItemRows,
  encodeRenderPlanSnapshot,
} from '../../src/air-kernel-bridge/render-plan-bridge.mjs';
import {
  BATCH_OFF as HELPER_BATCH_OFF,
  ITEM_MATRIX_STRIDE_FLOATS as HELPER_ITEM_MATRIX_STRIDE_FLOATS,
  ITEM_OFF as HELPER_ITEM_OFF,
  SceneBuilder,
  TRANSFORM_FLAG_BAKED_SHIFT as HELPER_TRANSFORM_FLAG_BAKED_SHIFT,
  TRANSFORM_FLAG_ORIGIN_PRESENT as HELPER_TRANSFORM_FLAG_ORIGIN_PRESENT,
  TRANSFORM_OFF as HELPER_TRANSFORM_OFF,
  TRANSFORM_STRIDE_U32 as HELPER_TRANSFORM_STRIDE_U32,
  WASM_PATH,
  decodeBatchRows as helperDecodeBatchRows,
  decodeItemMatrixRows as helperDecodeItemMatrixRows,
  decodeItemRows as helperDecodeItemRows,
  loadKernel,
  projectJsBatch,
  projectJsItem,
  projectJsItemMatrix,
  runKernelScene,
} from '../air-render-plan-kernel/helpers.mjs';

const WASM_BYTES = new Uint8Array(readFileSync(WASM_PATH));

function splitInstanceExports() {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {});
  const funcs = {};
  for (const key of Object.keys(instance.exports)) {
    if (key === 'memory') continue;
    funcs[key] = instance.exports[key];
  }
  return { funcs, memory: instance.exports.memory };
}

function unifiedCoreExports(split, options = {}) {
  const abi = options.abi === undefined ? RENDER_PLAN_BRIDGE_CORE_ABI_VERSION : options.abi;
  const caps = options.caps === undefined
    ? (RENDER_PLAN_BRIDGE_CORE_CAPABILITY.RENDER | RENDER_PLAN_BRIDGE_CORE_CAPABILITY.SHARED_MEMORY)
    : options.caps;
  const out = { ...split.funcs };
  if (options.includeAbi !== false) out.air_core_abi_version = options.abiFn || (() => abi);
  if (options.includeCaps !== false) out.air_core_capabilities = options.capsFn || (() => caps);
  return out;
}

function expectBridgeError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(
      err instanceof RenderPlanBridgeError,
      `expected RenderPlanBridgeError(${code}), got ${err && err.name}: ${err && err.message}`,
    );
    assert.equal(err.code, code, `error code ${err.code} != ${code}: ${err.message}`);
    if (check) {
      const result = check(err);
      assert.notEqual(result, false, `extra check failed for ${code}: ${err.message}`);
    }
    return true;
  });
}

function styleRowOffset(tables, nodeIndex) {
  return tables.nodes[nodeIndex * NODE_STRIDE_U32 + 4] * STYLE_STRIDE_U32;
}

function buildReference(scene) {
  const plan = buildRenderPlan({
    root: scene.root,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    textRunsProvider: scene.textRunsProvider,
    sideTables: scene.sideTables,
    viewport: scene.viewport,
  });
  const packed = packRenderPlan(plan);
  const grouped = groupInstances(packed.buffer, packed.instanceCount);
  return { plan, packed, grouped };
}

function assertGradTableParity(actual, expected, label) {
  if (!expected) {
    assert.equal(actual, null, `${label}: gradTable absent`);
    return;
  }
  assert.ok(actual, `${label}: gradTable present`);
  assert.equal(actual.height, 1, `${label}: gradTable height`);
  assert.equal(actual.texelsPerStop, 2, `${label}: gradTable texelsPerStop`);
  assert.equal(actual.floatsPerStop, 8, `${label}: gradTable floatsPerStop`);
  assert.equal(actual.width, expected.width, `${label}: gradTable width`);
  assert.equal(actual.stopCount, expected.stopCount, `${label}: gradTable stopCount`);
  assert.equal(actual.usedTexels, expected.usedTexels, `${label}: gradTable usedTexels`);
  assert.equal(actual.version, expected.version, `${label}: gradTable version`);
  assert.equal(actual.len, expected.data.length, `${label}: gradTable len`);
  assert.equal(actual.len, actual.width * 4, `${label}: gradTable width*4 == len`);
  assert.equal(actual.usedTexels, actual.stopCount * 2, `${label}: gradTable stopCount*2 == usedTexels`);
  assert.deepEqual(Array.from(actual.data), Array.from(expected.data), `${label}: gradTable data`);
}

function assertParity(result, scene, label) {
  const { plan, packed, grouped } = buildReference(scene);
  assert.equal(result.ok, true, `${label}: ok`);
  assert.equal(result.status, RENDER_PLAN_STATUS.OK, `${label}: status`);
  assert.equal(result.itemCount, plan.items.length, `${label}: item count`);
  assert.equal(result.instanceCount, plan.items.length, `${label}: instance count`);
  const projected = plan.items.map(projectJsItem);
  assert.deepEqual(result.items, projected, `${label}: item row parity`);
  assert.deepEqual(result.clipRects, projected.map((it) => it.clipRect), `${label}: clipRects`);
  assert.equal(result.itemWords.length, result.itemCount * ITEM_STRIDE_FLOATS, `${label}: itemWords length`);
  assert.equal(result.itemMatrixWords.length, result.itemCount * ITEM_MATRIX_STRIDE_FLOATS, `${label}: itemMatrixWords length`);
  assert.equal(result.itemMatrices.length, result.itemCount, `${label}: itemMatrices length`);
  const expectedMatrices = plan.items.map((item) => {
    const row = projectJsItemMatrix(item);
    return { matrix: row.slice(0, 6), origin: row.slice(6, 8) };
  });
  assert.deepEqual(result.itemMatrices, expectedMatrices, `${label}: item matrix/origin parity`);
  const expectedBytes = new Uint8Array(
    packed.buffer.buffer,
    packed.buffer.byteOffset,
    packed.buffer.byteLength,
  );
  const actualBytes = new Uint8Array(
    result.instances.buffer,
    result.instances.byteOffset,
    result.instances.byteLength,
  );
  assert.equal(actualBytes.length, expectedBytes.length, `${label}: instance byte length`);
  assert.deepEqual(Array.from(actualBytes), Array.from(expectedBytes), `${label}: instance byte parity`);
  assert.deepEqual(result.batches, grouped.batches.map(projectJsBatch), `${label}: batch parity`);
  assertGradTableParity(result.gradTable, plan.gradTable, label);
  for (let i = 0; i < result.instanceCount; i += 1) {
    const base = i * INSTANCE_STRIDE_FLOATS;
    assert.deepEqual(
      result.instanceClipRects[i],
      Array.from(packed.buffer.subarray(base + INSTANCE_OFF.CLIP_RECT, base + INSTANCE_OFF.CLIP_RECT + 4)),
      `${label}: instance clip ${i}`,
    );
    if (!plan.items[i].clipRect) {
      assert.deepEqual(result.instanceClipRects[i], [0, 0, -1, 0], `${label}: NO_CLIP sentinel ${i}`);
    }
  }
  return { plan, packed, grouped };
}

function buildCorpus() {
  const scenes = [];

  {
    const b = new SceneBuilder({ width: 320, height: 240, dpr: 2, scrollX: 10, scrollY: 5 });
    const root = b.addElement({
      nodeId: 1,
      rect: [0, 0, 320, 240],
      style: { bgColor: [0.25, 0.5, 0.75, 1] },
    });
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
    b.addElement({
      nodeId: 3,
      parent: root,
      rect: [5, 5, 40, 30],
      style: { bgColor: [0, 1, 0, 1], zIndex: -1 },
    });
    b.addElement({
      nodeId: 4,
      parent: root,
      rect: [120, 10, 80, 40],
      style: { borderColor: [0, 1, 1, 1], borderWidths: [4, 4, 4, 4], borderStyle: 'dashed' },
    });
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
    b.addElement({
      nodeId: 6,
      parent: root,
      rect: [40, 100, 20, 20],
      style: { bgColor: [0, 0, 1, 1], radius: [15, 15, 15, 15] },
    });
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
            { rect: [32, 100, 10, 20], uvs: [0.5, 0, 1, 1], textureRef: 3 },
          ],
        },
      ],
    });
    b.addText({
      nodeId: 9,
      parent: textParent,
      style: { color: [0.2, 0.4, 0.6, 1], opacity: 0.5 },
      rect: [20, 150, 100, 20],
      runs: [
        {
          rect: [20, 150, 100, 20],
          glyphs: [{ rect: [20, 150, 10, 14], uvs: [0.25, 0.25, 0.75, 0.75] }],
        },
      ],
    });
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
    scenes.push({ label: 'comprehensive', builder: b });
  }

  {
    const b = new SceneBuilder({ width: 200, height: 120 });
    const root = b.addElement({
      nodeId: 1,
      rect: [0, 0, 200, 120],
      style: { bgColor: [0.1, 0.1, 0.1, 1] },
    });
    const linear = b.addGradient({
      type: 'linear',
      angle: 90,
      stops: [
        { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 },
        { color: { r: 0, g: 1, b: 0, a: 1 }, position: 0.5 },
        { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 },
      ],
    });
    const radial = b.addGradient({
      kind: 'radial',
      descriptor: 'circle closest-side at center',
      stops: [
        { color: { r: 1, g: 1, b: 0, a: 1 }, position: 0 },
        { color: { r: 0, g: 1, b: 1, a: 1 }, position: null },
      ],
    });
    const repeating = b.addGradient({
      kind: 'linear',
      angle: 45,
      repeating: true,
      stops: [[0, [1, 0, 0, 1]], [null, [0, 0, 1, 1]], [0.75, [0, 1, 0, 1]]],
    });
    b.addElement({
      nodeId: 2,
      parent: root,
      rect: [10, 10, 80, 40],
      style: {
        opacity: 0.5,
        gradRef: linear,
        borderWidths: [2, 2, 2, 2],
        borderStyle: 'solid',
        borderColor: [0, 0, 1, 1],
        bgColor: [1, 0, 0, 1],
      },
    });
    b.addElement({
      nodeId: 3,
      parent: root,
      rect: [100, 10, 80, 40],
      style: { gradRef: radial },
    });
    b.addElement({
      nodeId: 4,
      parent: root,
      rect: [10, 60, 80, 40],
      style: { gradRef: repeating, opacity: 0.75 },
    });
    scenes.push({ label: 'gradients', builder: b });
  }

  {
    const b = new SceneBuilder({ width: 200, height: 140 });
    const root = b.addElement({
      nodeId: 1,
      rect: [0, 0, 200, 140],
      style: { bgColor: [1, 1, 1, 1] },
    });
    b.addText({
      nodeId: 2,
      parent: root,
      style: { color: [1, 1, 1, 1] },
      rect: [10, 10, 150, 90],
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
          rect: [10, 30, 0, 20],
          glyphs: [{ rect: [10, 30, 8, 12], uvs: [0, 0, 1, 1] }],
        },
        { rect: [10, 50, 40, 12], glyphs: [] },
        {
          color: [0, 0, 1, 0.5],
          glyphs: [
            { rect: [40, 70, 6, 10], uvs: [0, 0, 1, 1], color: [0, 1, 0, 1] },
            {
              rect: [48, 72, 6, 10],
              uvs: [0, 0, 1, 1],
              stroke: { width: 1.5, color: [0.1, 0.1, 0.1, 0.8] },
            },
          ],
        },
      ],
    });
    scenes.push({ label: 'text-runs', builder: b });
  }

  {
    const b = new SceneBuilder({ width: 150, height: 120, scrollX: 13.5, scrollY: 7.25 });
    const root = b.addElement({
      nodeId: 1,
      rect: [0, 0, 150, 120],
      style: {
        overflow: 'hidden',
        borderWidths: [1, 2, 3, 4],
        bgColor: [0.2, 0.2, 0.2, 1],
      },
    });
    b.addElement({
      nodeId: 2,
      parent: root,
      rect: [10, 8, 60, 40],
      style: {
        bgColor: [0.9, 0.1, 0.1, 0.75],
        borderWidths: [1, 1, 1, 1],
        borderStyle: 'solid',
        borderColor: [1, 1, 1, 1],
      },
    });
    b.addText({
      nodeId: 3,
      parent: root,
      style: { color: [1, 1, 1, 1] },
      rect: [5, 5, 90, 20],
      runs: [
        {
          rect: [5, 5, 90, 20],
          glyphs: [
            { rect: [5, 5, 10, 12], uvs: [0, 0, 0.5, 1] },
            { rect: [20, 5, 10, 12], uvs: [0.5, 0, 1, 1], color: [1, 1, 0, 1] },
          ],
        },
      ],
    });
    scenes.push({ label: 'scroll-clip', builder: b });
  }

  {
    const b = new SceneBuilder({ width: 100, height: 100 });
    b.addElement({ nodeId: 1, rect: [0, 0, 100, 100], style: {} });
    scenes.push({ label: 'empty', builder: b });
  }

  {
    const b = new SceneBuilder({ width: 160, height: 120 });
    const root = b.addElement({
      nodeId: 1,
      rect: [0, 0, 160, 120],
      style: { bgColor: [0.1, 0.1, 0.1, 1] },
    });
    b.addElement({
      nodeId: 2,
      parent: root,
      rect: [10, 10, 30, 30],
      style: {
        bgColor: [0, 1, 0, 1],
        borderColor: [1, 1, 1, 1],
        borderWidths: [1, 1, 1, 1],
        borderStyle: 'solid',
        opacity: 0,
      },
    });
    const half = b.addElement({
      nodeId: 3,
      parent: root,
      rect: [60, 10, 40, 40],
      style: { bgColor: [0, 0, 1, 1], opacity: 0.5 },
    });
    b.addElement({
      nodeId: 4,
      parent: half,
      rect: [65, 15, 20, 20],
      style: {
        bgColor: [1, 0, 0, 0.8],
        borderColor: [1, 1, 1, 0.9],
        borderWidths: [2, 2, 2, 2],
        borderStyle: 'solid',
        opacity: 0.5,
      },
    });
    scenes.push({ label: 'opacity', builder: b });
  }

  {
    const b = new SceneBuilder({ width: 320, height: 240, dpr: 2, scrollX: 5, scrollY: 3 });
    const root = b.addElement({
      nodeId: 1,
      rect: [0, 0, 320, 240],
      style: { bgColor: [0.1, 0.1, 0.1, 1] },
    });
    // identity matrix + percent translate (tx=-50, ty=15), origin center [50, 30]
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
    // the identity matrix and zero origin slots.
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
    scenes.push({ label: 'transforms', builder: b });
  }

  {
    const b = new SceneBuilder({ width: 200, height: 150 });
    const root = b.addElement({
      nodeId: 1,
      rect: [0, 0, 200, 150],
      style: { overflow: 'hidden', bgColor: [0.1, 0.1, 0.1, 1] },
    });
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
    b.addElement({
      nodeId: 3,
      parent: bakedNode,
      rect: [37, 32, 20, 20],
      style: { bgColor: [0, 1, 0, 1] },
    });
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
    scenes.push({ label: 'baked-shift', builder: b });
  }

  return scenes;
}

function basicScene() {
  const b = new SceneBuilder({ width: 100, height: 80 });
  const root = b.addElement({
    nodeId: 1,
    rect: [0, 0, 100, 80],
    style: { bgColor: [0.2, 0.3, 0.4, 1] },
  });
  b.addText({
    nodeId: 2,
    parent: root,
    style: { color: [1, 1, 1, 1] },
    rect: [5, 5, 40, 12],
    runs: [
      {
        rect: [5, 5, 40, 12],
        glyphs: [{ rect: [5, 5, 8, 10], uvs: [0, 0, 1, 1], textureRef: 1 }],
      },
    ],
  });
  return {
    viewport: { width: 100, height: 80, dpr: 1, scrollX: 0, scrollY: 0 },
    tables: b.encode(),
  };
}

test('bridge: module shape, no Node imports, constants match contracts', () => {
  const source = readFileSync(
    fileURLToPath(new URL('../../src/air-kernel-bridge/render-plan-bridge.mjs', import.meta.url)),
    'utf8',
  );
  assert.equal(/\bfrom\s+['"]node:/.test(source), false, 'src adapter must not import node: modules');
  assert.equal(/\brequire\s*\(/.test(source), false, 'src adapter must not call require()');
  assert.equal(/\beval\s*\(/.test(source), false, 'src adapter must not call eval()');
  assert.equal(/\bnew Function\s*\(/.test(source), false, 'src adapter must not use new Function');
  assert.equal(RENDER_PLAN_BRIDGE_ABI_VERSION, 3);
  assert.equal(RENDER_PLAN_WASM_RELATIVE_PATH, 'crates/audit-render-plan-kernel/dist/audit_render_plan_kernel.wasm');
  assert.equal(ITEM_STRIDE_FLOATS, 72);
  assert.equal(ITEM_MATRIX_STRIDE_FLOATS, 8);
  assert.equal(ITEM_MATRIX_STRIDE_FLOATS, HELPER_ITEM_MATRIX_STRIDE_FLOATS);
  assert.equal(INSTANCE_STRIDE_FLOATS, 44);
  assert.equal(INSTANCE_STRIDE_BYTES, 176);
  assert.equal(BATCH_STRIDE_U32, 8);
  assert.equal(NODE_STRIDE_U32, 12);
  assert.equal(STYLE_STRIDE_U32, 128);
  assert.equal(RUN_STRIDE_U32, 16);
  assert.equal(GLYPH_STRIDE_U32, 20);
  assert.equal(GRADIENT_STRIDE_U32, 32);
  assert.equal(GRADIENT_STOP_STRIDE_U32, 8);
  assert.equal(TRANSFORM_STRIDE_U32, 20);
  assert.equal(TRANSFORM_STRIDE_U32, HELPER_TRANSFORM_STRIDE_U32);
  assert.deepEqual(ITEM_MATRIX_OFF, { MATRIX: 0, ORIGIN: 6 });
  assert.deepEqual(TRANSFORM_OFF, HELPER_TRANSFORM_OFF);
  assert.equal(TRANSFORM_FLAG_ORIGIN_PRESENT, 1);
  assert.equal(TRANSFORM_FLAG_ORIGIN_PRESENT, HELPER_TRANSFORM_FLAG_ORIGIN_PRESENT);
  assert.equal(TRANSFORM_FLAG_BAKED_SHIFT, 2);
  assert.equal(TRANSFORM_FLAG_BAKED_SHIFT, HELPER_TRANSFORM_FLAG_BAKED_SHIFT);
  assert.equal(INSTANCE_STRIDE_FLOATS, LAYOUT_INSTANCE_STRIDE_FLOATS);
  assert.equal(INSTANCE_STRIDE_BYTES, LAYOUT_INSTANCE_STRIDE_BYTES);
  assert.deepEqual(ITEM_OFF, HELPER_ITEM_OFF);
  assert.deepEqual(BATCH_OFF, HELPER_BATCH_OFF);
  assert.equal(INSTANCE_OFF.CLIP_RECT, 32);
  assert.equal(INSTANCE_OFF.CLIP_RECT, INSTANCE_ATTRIBS.find((a) => a.name === 'aClipRect').offsetFloats);
  assert.equal(INSTANCE_OFF.PARAMS, INSTANCE_ATTRIBS.find((a) => a.name === 'aParams').offsetFloats);
  assert.equal(INSTANCE_OFF.RADIUS_Y, INSTANCE_ATTRIBS.find((a) => a.name === 'aRadiusY').offsetFloats);
  assert.equal(INSTANCE_OFF.EXTRA, INSTANCE_ATTRIBS.find((a) => a.name === 'aExtra').offsetFloats);
});

test('bridge: loads wasm bytes, embeddedBytes, loadBytes, Module, exports, injected instantiate (sync + async), fails closed on bad sources', async () => {
  const sync = createRenderPlanBridge({ wasmBytes: WASM_BYTES });
  assert.ok(sync instanceof RenderPlanBridge);
  assert.equal(sync.abiVersion, 3);
  assert.equal(sync.disposed, false);
  assert.equal(sync.handle, 0);
  assert.equal(sync.buildCount, 0);
  assert.deepEqual(sync.strides, {
    itemFloats: 72,
    itemMatrixFloats: 8,
    instanceFloats: 44,
    batchU32: 8,
    nodeU32: 12,
    styleU32: 128,
    runU32: 16,
    glyphU32: 20,
    gradientU32: 32,
    gradientStopU32: 8,
    transformU32: 20,
  });
  sync.dispose();

  const fromArrayBuffer = createRenderPlanBridge({ wasmBytes: WASM_BYTES.buffer.slice(0) });
  fromArrayBuffer.dispose();
  const fromView = createRenderPlanBridge({ wasmBytes: new DataView(WASM_BYTES.buffer, WASM_BYTES.byteOffset, WASM_BYTES.byteLength) });
  fromView.dispose();
  const fromByteArray = createRenderPlanBridge({ wasmBytes: Array.from(WASM_BYTES) });
  fromByteArray.dispose();
  const viaLoadBytes = createRenderPlanBridge({ loadBytes: WASM_BYTES });
  viaLoadBytes.dispose();
  const viaEmbeddedBytes = createRenderPlanBridge({ embeddedBytes: WASM_BYTES });
  viaEmbeddedBytes.dispose();
  const viaLoadBytesFn = createRenderPlanBridge({ loadBytes: () => WASM_BYTES });
  viaLoadBytesFn.dispose();
  const viaLoadWasmBytesFn = createRenderPlanBridge({ loadWasmBytes: () => WASM_BYTES });
  viaLoadWasmBytesFn.dispose();

  const module = new WebAssembly.Module(WASM_BYTES);
  const fromModule = createRenderPlanBridge({ wasmModule: module });
  fromModule.dispose();
  const fromBytesModule = createRenderPlanBridge({ wasmBytes: module });
  fromBytesModule.dispose();
  const fromEmbeddedModule = createRenderPlanBridge({ embeddedBytes: module });
  fromEmbeddedModule.dispose();

  const instance = new WebAssembly.Instance(module, {});
  const fromExports = createRenderPlanBridge({ exports: instance.exports });
  fromExports.dispose();
  const fromInstance = createRenderPlanBridge({ instance });
  fromInstance.dispose();
  // injected { exports, memory } (unified-core shape): memory may be passed separately
  const funcsOnly = { ...instance.exports };
  delete funcsOnly.memory;
  const withMemory = createRenderPlanBridge({ exports: funcsOnly, memory: instance.exports.memory });
  const emptyBuild = withMemory.build({ viewport: { width: 10, height: 10 } });
  assert.equal(emptyBuild.ok, true);
  assert.equal(emptyBuild.itemCount, 0);
  withMemory.dispose();

  // every loader flavor produces a working bridge
  for (const candidate of [
    createRenderPlanBridge({ embeddedBytes: WASM_BYTES }),
    createRenderPlanBridge({ loadBytes: () => WASM_BYTES }),
  ]) {
    const build = candidate.build({ viewport: { width: 10, height: 10 } });
    assert.equal(build.ok, true);
    assert.equal(build.itemCount, 0);
    candidate.dispose();
  }

  let injectedCalls = 0;
  const fromInjected = createRenderPlanBridge({
    wasmBytes: WASM_BYTES,
    instantiate(input, imports) {
      injectedCalls += 1;
      assert.ok(input instanceof Uint8Array);
      return new WebAssembly.Instance(new WebAssembly.Module(input), imports);
    },
  });
  assert.equal(injectedCalls, 1);
  fromInjected.dispose();
  const fromInjectedModule = createRenderPlanBridge({
    wasmModule: module,
    instantiate(input, imports) {
      injectedCalls += 1;
      assert.equal(input, module);
      return new WebAssembly.Instance(input, imports);
    },
  });
  assert.equal(injectedCalls, 2);
  fromInjectedModule.dispose();

  const asyncFromBytes = await createRenderPlanBridgeAsync({ wasmBytes: WASM_BYTES });
  asyncFromBytes.dispose();
  const asyncFromPromise = await createRenderPlanBridgeAsync({ wasmBytes: Promise.resolve(WASM_BYTES) });
  asyncFromPromise.dispose();
  const asyncFromModule = await createRenderPlanBridgeAsync({ wasmBytes: module });
  asyncFromModule.dispose();
  const asyncFromEmbedded = await createRenderPlanBridgeAsync({ embeddedBytes: WASM_BYTES });
  asyncFromEmbedded.dispose();
  const asyncFromLoader = await createRenderPlanBridgeAsync({ loadBytes: () => WASM_BYTES });
  asyncFromLoader.dispose();
  const asyncFromAsyncLoader = await createRenderPlanBridgeAsync({ loadBytes: async () => WASM_BYTES });
  asyncFromAsyncLoader.dispose();
  const asyncFromLoaderPromise = await createRenderPlanBridgeAsync({ loadBytes: Promise.resolve(WASM_BYTES) });
  asyncFromLoaderPromise.dispose();
  const asyncFromInjected = await createRenderPlanBridgeAsync({
    wasmBytes: WASM_BYTES,
    instantiate: async (input, imports) => new WebAssembly.Instance(new WebAssembly.Module(input), imports),
  });
  asyncFromInjected.dispose();

  assert.throws(
    () => createRenderPlanBridge(),
    (err) => err instanceof RenderPlanBridgeError
      && err.code === RENDER_PLAN_BRIDGE_ERROR.INVALID_WASM_SOURCE
      && err.expectedPath === RENDER_PLAN_WASM_RELATIVE_PATH,
  );
  assert.throws(
    () => createRenderPlanBridge({ wasmBytes: Promise.resolve(WASM_BYTES) }),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.ASYNC_INSTANTIATE_REQUIRED,
  );
  assert.throws(
    () => createRenderPlanBridge({ loadBytes: async () => WASM_BYTES }),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.ASYNC_INSTANTIATE_REQUIRED,
  );
  assert.throws(
    () => createRenderPlanBridge({ loadBytes: Promise.resolve(WASM_BYTES) }),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.ASYNC_INSTANTIATE_REQUIRED,
  );
  assert.throws(
    () => createRenderPlanBridge({ loadBytes: () => Promise.resolve(WASM_BYTES) }),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.ASYNC_INSTANTIATE_REQUIRED,
  );
  assert.throws(
    () => createRenderPlanBridge({
      wasmBytes: WASM_BYTES,
      instantiate: async () => new WebAssembly.Instance(module, {}),
    }),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.ASYNC_INSTANTIATE_REQUIRED,
  );
  assert.throws(
    () => createRenderPlanBridge({ wasmBytes: new Uint8Array([0, 0, 0, 0]) }),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.WASM_COMPILE_FAILED,
  );
  assert.throws(
    () => createRenderPlanBridge({ wasmBytes: new Uint8Array(0) }),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.WASM_COMPILE_FAILED,
  );
  assert.throws(
    () => createRenderPlanBridge({ wasmBytes: 'not-bytes' }),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.INVALID_WASM_SOURCE,
  );
  assert.throws(
    () => createRenderPlanBridge({ embeddedBytes: 42 }),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.INVALID_WASM_SOURCE,
  );
  assert.throws(
    () => createRenderPlanBridge({ wasmBytes: [1, 2, 300] }),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.INVALID_WASM_SOURCE,
  );
  assert.throws(
    () => createRenderPlanBridge({ loadBytes: 42 }),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.INVALID_WASM_SOURCE,
  );
  assert.throws(
    () => createRenderPlanBridge({ loadBytes: () => 42 }),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.INVALID_WASM_SOURCE,
  );
  assert.throws(
    () => createRenderPlanBridge({ loadBytes: () => { throw new Error('boom'); } }),
    (err) => err instanceof RenderPlanBridgeError
      && err.code === RENDER_PLAN_BRIDGE_ERROR.INVALID_WASM_SOURCE
      && /boom/.test(err.message),
  );
  await assert.rejects(
    () => createRenderPlanBridgeAsync({ loadBytes: async () => { throw new Error('async-boom'); } }),
    (err) => err instanceof RenderPlanBridgeError
      && err.code === RENDER_PLAN_BRIDGE_ERROR.INVALID_WASM_SOURCE
      && /async-boom/.test(err.message),
  );
  await assert.rejects(
    () => createRenderPlanBridgeAsync({ wasmBytes: new Uint8Array([9, 9, 9, 9]) }),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.WASM_COMPILE_FAILED,
  );
  await assert.rejects(
    () => createRenderPlanBridgeAsync({}),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.INVALID_WASM_SOURCE,
  );
  assert.throws(
    () => createRenderPlanBridge({ instance: { exports: {} } }),
    (err) => {
      assert.ok(err instanceof RenderPlanBridgeError);
      assert.equal(err.code, RENDER_PLAN_BRIDGE_ERROR.MISSING_EXPORT);
      assert.ok(err.missing.includes('air_render_build'));
      assert.ok(err.missing.includes('air_render_session_new'));
      assert.ok(err.missing.includes('air_render_set_transforms'));
      assert.ok(err.missing.includes('air_render_item_matrices_ptr'));
      assert.ok(err.missing.includes('memory'));
      return true;
    },
  );
  assert.throws(
    () => createRenderPlanBridge({ exports: { ...instance.exports, air_render_abi_version: () => 2 } }),
    (err) => err instanceof RenderPlanBridgeError
      && err.code === RENDER_PLAN_BRIDGE_ERROR.ABI_VERSION_MISMATCH
      && err.abiVersion === 2
      && err.expected === 3,
  );
  assert.throws(
    () => createRenderPlanBridge({
      exports: { ...instance.exports, air_render_item_stride_floats: () => 70 },
    }),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.STRIDE_MISMATCH && err.stride === 'itemFloats',
  );
  assert.throws(
    () => createRenderPlanBridge({
      exports: { ...instance.exports, air_render_item_matrix_stride_floats: () => 6 },
    }),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.STRIDE_MISMATCH && err.stride === 'itemMatrixFloats',
  );
  assert.throws(
    () => createRenderPlanBridge({
      exports: { ...instance.exports, air_render_transform_stride_u32: () => 16 },
    }),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.STRIDE_MISMATCH && err.stride === 'transformU32',
  );
  assert.throws(
    () => createRenderPlanBridge('not-options'),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.INVALID_WASM_SOURCE,
  );
});

test('bridge: parity vs JS buildRenderPlan emitItem / packRenderPlan / groupInstances across corpus', () => {
  const bridge = createRenderPlanBridge({ wasmBytes: WASM_BYTES });
  const corpus = buildCorpus();
  const firstResults = new Map();
  let expectedVersion = 0;
  for (const { label, builder } of corpus) {
    const scene = builder.buildJsScene();
    const result = bridge.build(scene);
    expectedVersion += 1;
    assert.equal(result.planVersion, expectedVersion, `${label}: planVersion`);
    assertParity(result, scene, label);
    firstResults.set(label, result);
  }
  assert.equal(bridge.buildCount, corpus.length);

  const replayScene = corpus[0].builder.buildJsScene();
  const replay = bridge.build({ viewport: replayScene.viewport, tables: replayScene.tables });
  expectedVersion += 1;
  assert.equal(replay.planVersion, expectedVersion, 'replay: planVersion');
  assert.deepEqual(
    Array.from(replay.instances),
    Array.from(firstResults.get(corpus[0].label).instances),
    'deterministic rebuild: byte-identical instances',
  );
  assert.deepEqual(replay.items, firstResults.get(corpus[0].label).items, 'deterministic rebuild: identical items');
  assert.equal(bridge.buildCount, corpus.length + 1);
  assert.equal(bridge.dispose(), true);
});

test('bridge: outputs equal the raw ABI harness (items/instances/batches/gradTable)', async () => {
  const kernel = await loadKernel();
  const bridge = createRenderPlanBridge({ wasmBytes: kernel.bytes });
  for (const { label, builder } of buildCorpus()) {
    const scene = builder.buildJsScene();
    const raw = runKernelScene(kernel, scene);
    const result = bridge.build(scene);
    assert.equal(raw.status, RENDER_PLAN_STATUS.OK, `${label}: raw status`);
    assert.equal(result.itemCount, raw.itemCount, `${label}: itemCount vs raw`);
    assert.equal(result.instanceCount, raw.instanceCount, `${label}: instanceCount vs raw`);
    assert.equal(result.batchCount, raw.batchCount, `${label}: batchCount vs raw`);
    assert.deepEqual(result.items, helperDecodeItemRows(raw.items), `${label}: items vs raw`);
    assert.deepEqual(Array.from(result.itemWords), Array.from(raw.items), `${label}: itemWords vs raw`);
    assert.equal(result.itemMatrixWords.length, raw.itemMatrices.length, `${label}: itemMatrixWords length vs raw`);
    assert.deepEqual(Array.from(result.itemMatrixWords), Array.from(raw.itemMatrices), `${label}: itemMatrixWords vs raw`);
    assert.deepEqual(result.itemMatrices, helperDecodeItemMatrixRows(raw.itemMatrices), `${label}: itemMatrices vs raw`);
    assert.deepEqual(Array.from(result.instances), Array.from(raw.instances), `${label}: instances vs raw`);
    assert.deepEqual(result.batchWords, raw.batches, `${label}: batchWords vs raw`);
    assert.deepEqual(result.batches, helperDecodeBatchRows(raw.batches), `${label}: batches vs raw`);
    if (raw.gradTable.present) {
      assert.ok(result.gradTable, `${label}: gradTable present vs raw`);
      assert.equal(result.gradTable.width, raw.gradTable.width, `${label}: gradTable width vs raw`);
      assert.equal(result.gradTable.stopCount, raw.gradTable.stopCount, `${label}: gradTable stopCount vs raw`);
      assert.equal(result.gradTable.usedTexels, raw.gradTable.usedTexels, `${label}: gradTable usedTexels vs raw`);
      assert.equal(result.gradTable.version, raw.gradTable.version, `${label}: gradTable version vs raw`);
      assert.equal(result.gradTable.len, raw.gradTable.len, `${label}: gradTable len vs raw`);
      assert.deepEqual(Array.from(result.gradTable.data), Array.from(raw.gradTable.data), `${label}: gradTable data vs raw`);
    } else {
      assert.equal(result.gradTable, null, `${label}: gradTable absent vs raw`);
    }
    kernel.wasm.air_render_session_free(raw.handle);
  }
  bridge.dispose();
});

test('bridge: exposes clip rects, instance clip slices and batch byte ranges', () => {
  const bridge = createRenderPlanBridge({ wasmBytes: WASM_BYTES });
  let sawClipped = false;
  let sawGradientBatch = false;
  for (const { label, builder } of buildCorpus()) {
    const scene = builder.buildJsScene();
    const result = bridge.build(scene);
    assert.equal(result.clipRects.length, result.itemCount, `${label}: clipRects length`);
    assert.equal(result.instanceClipRects.length, result.instanceCount, `${label}: instanceClipRects length`);
    let nextFirst = 0;
    for (const batch of result.batches) {
      assert.equal(batch.firstInstance, nextFirst, `${label}: batch firstInstance contiguous`);
      assert.equal(batch.byteOffset, batch.firstInstance * INSTANCE_STRIDE_BYTES, `${label}: batch byteOffset`);
      assert.equal(batch.instanceCount * INSTANCE_STRIDE_BYTES, batch.byteLength, `${label}: batch byteLength`);
      assert.equal(typeof batch.hasGradient, 'boolean');
      assert.equal(typeof batch.hasClipPath, 'boolean');
      if (batch.hasGradient) sawGradientBatch = true;
      nextFirst += batch.instanceCount;
    }
    assert.equal(nextFirst, result.instanceCount, `${label}: batches cover all instances`);
    for (let i = 0; i < result.instanceCount; i += 1) {
      const clip = result.clipRects[i];
      assert.deepEqual(clip, result.items[i].clipRect, `${label}: clipRects mirrors item clipRect ${i}`);
      if (clip !== null) {
        sawClipped = true;
        assert.deepEqual(result.instanceClipRects[i], clip, `${label}: instance aClipRect equals item clipRect ${i}`);
      } else {
        assert.deepEqual(result.instanceClipRects[i], [0, 0, -1, 0], `${label}: NO_CLIP sentinel ${i}`);
      }
    }
  }
  assert.equal(sawClipped, true, 'corpus must exercise clipped items');
  assert.equal(sawGradientBatch, true, 'corpus must exercise gradient batches');
  bridge.dispose();
});

test('bridge: kernel protocol errors fail closed with status + protocol code and keep plan_version', () => {
  const bridge = createRenderPlanBridge({ wasmBytes: WASM_BYTES });
  const base = basicScene();
  const ok = bridge.build(base);
  assert.equal(ok.ok, true);
  assert.equal(ok.planVersion, 1);

  const badStyles = base.tables.styles.slice();
  badStyles[styleRowOffset(base.tables, 0) + 0] = 3; // schema rev != 0
  const bad = { viewport: base.viewport, tables: { ...base.tables, styles: badStyles } };
  let thrown;
  try {
    bridge.build(bad);
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown instanceof RenderPlanBridgeError, 'expected RenderPlanBridgeError');
  assert.equal(thrown.code, RENDER_PLAN_BRIDGE_ERROR.KERNEL_PROTOCOL_ERROR);
  assert.equal(thrown.status, RENDER_PLAN_STATUS.PROTOCOL_ERROR);
  assert.equal(thrown.statusName, 'PROTOCOL_ERROR');
  assert.equal(thrown.protocolError, 'style-record-invalid');
  assert.equal(thrown.stage, 'build');
  assert.equal(thrown.feature, 0);
  assert.equal(thrown.nodeId, -1);
  const tryResult = bridge.tryBuild(bad);
  assert.equal(tryResult.ok, false);
  assert.equal(tryResult.error.code, RENDER_PLAN_BRIDGE_ERROR.KERNEL_PROTOCOL_ERROR);
  assert.equal(tryResult.error.protocolError, 'style-record-invalid');

  const badNodes = base.tables.nodes.slice();
  badNodes[4] = 999; // node 0 style_row out of range
  assert.throws(
    () => bridge.build({ viewport: base.viewport, tables: { ...base.tables, nodes: badNodes } }),
    (err) => err instanceof RenderPlanBridgeError
      && err.code === RENDER_PLAN_BRIDGE_ERROR.KERNEL_PROTOCOL_ERROR
      && err.protocolError === 'style-row-out-of-range',
  );

  let vpErr;
  try {
    bridge.build({ viewport: { ...base.viewport, width: NaN }, tables: base.tables });
  } catch (err) {
    vpErr = err;
  }
  assert.ok(vpErr instanceof RenderPlanBridgeError);
  assert.equal(vpErr.code, RENDER_PLAN_BRIDGE_ERROR.KERNEL_PROTOCOL_ERROR);
  assert.equal(vpErr.protocolError, 'viewport-non-finite');

  // failed builds leave plan_version untouched; next success increments it
  const again = bridge.build(base);
  assert.equal(again.planVersion, 2);
  assert.equal(bridge.buildCount, 2);
  bridge.dispose();
});

test('bridge: input validation fails closed before touching the kernel', () => {
  const bridge = createRenderPlanBridge({ wasmBytes: WASM_BYTES });
  assert.throws(
    () => bridge.build(null),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
  );
  assert.throws(
    () => bridge.build({ tables: {} }),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.INVALID_VIEWPORT,
  );
  assert.throws(
    () => bridge.build({ viewport: { width: 'x', height: 10 } }),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.INVALID_VIEWPORT,
  );
  assert.throws(
    () => bridge.build({ viewport: { width: 10, height: 10 }, nodes: new Uint32Array(11) }),
    (err) => err instanceof RenderPlanBridgeError
      && err.code === RENDER_PLAN_BRIDGE_ERROR.TABLE_LENGTH_NOT_ALIGNED
      && err.table === 'nodes'
      && err.stride === NODE_STRIDE_U32,
  );
  assert.throws(
    () => bridge.build({ viewport: { width: 10, height: 10 }, styles: new Uint32Array(1) }),
    (err) => err instanceof RenderPlanBridgeError
      && err.code === RENDER_PLAN_BRIDGE_ERROR.TABLE_LENGTH_NOT_ALIGNED
      && err.table === 'styles',
  );
  assert.throws(
    () => bridge.build({ viewport: { width: 10, height: 10 }, nodes: ['x'] }),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
  );
  assert.throws(
    () => bridge.build({
      viewport: { width: 10, height: 10 },
      transforms: new Uint32Array(TRANSFORM_STRIDE_U32 - 1),
    }),
    (err) => err instanceof RenderPlanBridgeError
      && err.code === RENDER_PLAN_BRIDGE_ERROR.TABLE_LENGTH_NOT_ALIGNED
      && err.table === 'transforms'
      && err.stride === TRANSFORM_STRIDE_U32,
  );
  assert.throws(
    () => bridge.build({ viewport: { width: 10, height: 10 }, nodes: 5 }),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
  );

  // empty tables build cleanly to zero outputs (node_count == 0 -> OK)
  const empty = bridge.build({ viewport: { width: 10, height: 10 } });
  assert.equal(empty.ok, true);
  assert.equal(empty.itemCount, 0);
  assert.equal(empty.instanceCount, 0);
  assert.equal(empty.batchCount, 0);
  assert.equal(empty.gradTable, null);
  assert.equal(empty.items.length, 0);
  assert.equal(empty.instances.length, 0);
  assert.equal(empty.batches.length, 0);
  assert.equal(empty.clipRects.length, 0);
  assert.equal(empty.instanceClipRects.length, 0);
  assert.equal(bridge.disposed, false);
  bridge.dispose();
});

test('bridge: unsupported features fail closed with feature code, name, node and display:none prunes first', () => {
  const bridge = createRenderPlanBridge({ wasmBytes: WASM_BYTES });
  const base = basicScene();
  const withRootStyleWord = (word, value) => {
    const styles = base.tables.styles.slice();
    styles[styleRowOffset(base.tables, 0) + word] = value;
    return { viewport: base.viewport, tables: { ...base.tables, styles } };
  };
  const expectFeature = (input, feature, featureName, nodeId) => {
    const res = bridge.tryBuild(input);
    assert.equal(res.ok, false);
    assert.ok(res.error instanceof RenderPlanBridgeError);
    assert.equal(res.error.code, RENDER_PLAN_BRIDGE_ERROR.KERNEL_UNSUPPORTED_FEATURE);
    assert.equal(res.error.status, RENDER_PLAN_STATUS.UNSUPPORTED_FEATURE);
    assert.equal(res.error.statusName, 'UNSUPPORTED_FEATURE');
    assert.equal(res.error.feature, feature);
    assert.equal(res.error.featureName, featureName);
    assert.equal(res.error.nodeId, nodeId);
    assert.equal(res.error.protocolError, '');
  };

  expectFeature(withRootStyleWord(109, 1), 2, 'shadow-table', 1);
  expectFeature(withRootStyleWord(87, 1), 15, 'visibility', 1);
  expectFeature(withRootStyleWord(35, 2), 13, 'border-width-unit', 1);
  expectFeature(withRootStyleWord(108, 1), 1, 'gradient-ref-without-table', 1);
  expectFeature(withRootStyleWord(110, 1), 3, 'transform-table', 1);

  const textStyles = base.tables.styles.slice();
  textStyles[styleRowOffset(base.tables, 1) + 118] = 1; // text node own style SideRef
  expectFeature({ viewport: base.viewport, tables: { ...base.tables, styles: textStyles } }, 11, 'table-style', 2);

  // display:none prunes before the SideRef check: malformed subtree ignored
  const prunedStyles = base.tables.styles.slice();
  prunedStyles[styleRowOffset(base.tables, 0) + 1] = 1;
  prunedStyles[styleRowOffset(base.tables, 0) + 109] = 1;
  const pruned = bridge.build({ viewport: base.viewport, tables: { ...base.tables, styles: prunedStyles } });
  assert.equal(pruned.ok, true);
  assert.equal(pruned.itemCount, 0);
  assert.equal(pruned.planVersion, 1, 'failed builds did not consume a plan version');
  bridge.dispose();
});

test('bridge: transform refs resolve matrix/origin, AUX_NONE sentinel, and fail closed on malformed rows', () => {
  const bridge = createRenderPlanBridge({ wasmBytes: WASM_BYTES });
  const base = basicScene();
  const rowOffset = styleRowOffset(base.tables, 0);
  const withRootStyleWord = (word, value, extra = {}) => {
    const styles = base.tables.styles.slice();
    styles[rowOffset + word] = value;
    return { viewport: base.viewport, tables: { ...base.tables, styles, ...extra } };
  };
  const expectProtocol = (input, code) => {
    const res = bridge.tryBuild(input);
    assert.equal(res.ok, false);
    assert.ok(res.error instanceof RenderPlanBridgeError);
    assert.equal(res.error.code, RENDER_PLAN_BRIDGE_ERROR.KERNEL_PROTOCOL_ERROR);
    assert.equal(res.error.protocolError, code);
  };
  const floatBits = (v) => {
    const f = new Float32Array(1);
    const u = new Uint32Array(f.buffer);
    f[0] = v;
    return u[0];
  };
  const transformRow = () => {
    const row = new Array(TRANSFORM_STRIDE_U32).fill(0);
    row[TRANSFORM_OFF.MATRIX] = floatBits(1);
    row[TRANSFORM_OFF.MATRIX + 3] = floatBits(1);
    return row;
  };
  const identityItem = { matrix: [1, 0, 0, 1, 0, 0], origin: [0, 0] };

  // AUX_NONE sentinel (0xffffffff) behaves like 0: no transform, identity matrix.
  const noTransform = bridge.build(withRootStyleWord(110, 0xffffffff));
  assert.equal(noTransform.ok, true);
  assert.equal(noTransform.itemCount, 2);
  assert.deepEqual(noTransform.itemMatrices, [identityItem, identityItem]);

  // Valid transform: tx=12, ty=-4, origin center [50, 40] (root 100x80 box);
  // the text node's own style row has no transform ref -> identity.
  const trow = transformRow();
  trow[TRANSFORM_OFF.MATRIX + 4] = floatBits(12);
  trow[TRANSFORM_OFF.MATRIX + 5] = floatBits(-4);
  trow[TRANSFORM_OFF.FLAGS] = TRANSFORM_FLAG_ORIGIN_PRESENT;
  trow[TRANSFORM_OFF.ORIGIN_X_UNIT] = 3; // center
  trow[TRANSFORM_OFF.ORIGIN_Y_UNIT] = 3;
  const transforms = Uint32Array.from(trow);
  const ok = bridge.build(withRootStyleWord(110, 1, { transforms }));
  assert.equal(ok.ok, true);
  assert.equal(ok.itemCount, 2);
  assert.deepEqual(ok.itemMatrices[0], { matrix: [1, 0, 0, 1, 12, -4], origin: [50, 40] });
  assert.deepEqual(ok.itemMatrices[1], identityItem);

  // ref out of range once transform rows are staged
  expectProtocol(withRootStyleWord(110, 2, { transforms }), 'transform-ref-out-of-range');

  // malformed rows fail closed with their protocol code
  const badMatrix = transformRow();
  badMatrix[TRANSFORM_OFF.MATRIX] = 0x7fc00000; // NaN
  expectProtocol(withRootStyleWord(110, 1, { transforms: Uint32Array.from(badMatrix) }), 'transform-row-invalid');

  const badFlag = transformRow();
  badFlag[TRANSFORM_OFF.FLAGS] = 4;
  expectProtocol(withRootStyleWord(110, 1, { transforms: Uint32Array.from(badFlag) }), 'transform-row-invalid');

  const badOrigin = transformRow();
  badOrigin[TRANSFORM_OFF.FLAGS] = TRANSFORM_FLAG_ORIGIN_PRESENT;
  badOrigin[TRANSFORM_OFF.ORIGIN_X_UNIT] = 7;
  expectProtocol(withRootStyleWord(110, 1, { transforms: Uint32Array.from(badOrigin) }), 'transform-origin-invalid');

  const badBaked = transformRow();
  badBaked[TRANSFORM_OFF.MATRIX] = floatBits(2); // non-identity scale cannot be a baked pure translation
  badBaked[TRANSFORM_OFF.FLAGS] = TRANSFORM_FLAG_BAKED_SHIFT;
  badBaked[TRANSFORM_OFF.BAKED_X] = floatBits(10);
  expectProtocol(withRootStyleWord(110, 1, { transforms: Uint32Array.from(badBaked) }), 'transform-baked-shift-not-translation');

  // display:none prunes before transform row validation (malformed row ignored)
  const hiddenStyles = base.tables.styles.slice();
  hiddenStyles[rowOffset + 1] = 1; // display:none
  hiddenStyles[rowOffset + 110] = 1;
  const pruned = bridge.build({
    viewport: base.viewport,
    tables: { ...base.tables, styles: hiddenStyles, transforms: Uint32Array.from(badMatrix) },
  });
  assert.equal(pruned.ok, true);
  assert.equal(pruned.itemCount, 0);
  bridge.dispose();
});

test('bridge: structured JSON snapshot encoding matches JS parity (boxes + text + gradients)', () => {
  const bridge = createRenderPlanBridge({ wasmBytes: WASM_BYTES });

  {
    const b = new SceneBuilder({ width: 200, height: 120, dpr: 2, scrollX: 4, scrollY: 2 });
    const root = b.addElement({
      nodeId: 1,
      rect: [0, 0, 200, 120],
      style: {
        overflow: 'hidden',
        borderWidths: [2, 2, 2, 2],
        borderStyle: 'solid',
        borderColor: [1, 0, 0, 1],
        bgColor: [0.2, 0.3, 0.4, 1],
      },
    });
    b.addElement({
      nodeId: 2,
      parent: root,
      rect: [10, 10, 50, 30],
      style: { bgColor: [1, 1, 0, 0.5], radius: [6, 6, 6, 6], opacity: 0.5 },
    });
    b.addText({
      nodeId: 3,
      parent: root,
      style: { color: [1, 1, 1, 1] },
      rect: [10, 50, 120, 20],
      runs: [
        {
          rect: [10, 50, 120, 20],
          color: [0.5, 0.5, 0.5, 0.75],
          textureRef: 2,
          glyphs: [
            { rect: [10, 50, 10, 16], uvs: [0, 0, 0.5, 1], stroke: { width: 1.5, color: [0.25, 0.25, 0.25, 0.5] } },
            { rect: [22, 50, 10, 16], uvs: [0.5, 0, 1, 1], textureRef: 3 },
          ],
        },
        {
          rect: [10, 72, 60, 16],
          glyphs: [{ rect: [10, 72, 8, 12], uvs: [0, 0, 1, 1], color: [0, 1, 0, 1] }],
        },
      ],
    });
    const snapshot = {
      viewport: { width: 200, height: 120, dpr: 2, scrollX: 4, scrollY: 2 },
      nodes: [
        {
          nodeId: 1,
          rect: [0, 0, 200, 120],
          style: {
            overflow: 'hidden',
            borderWidths: [2, 2, 2, 2],
            borderStyle: 'solid',
            borderColor: [1, 0, 0, 1],
            bgColor: [0.2, 0.3, 0.4, 1],
          },
        },
        {
          nodeId: 2,
          parent: 0,
          rect: [10, 10, 50, 30],
          style: { bgColor: [1, 1, 0, 0.5], radius: [6, 6, 6, 6], opacity: 0.5 },
        },
        {
          nodeId: 3,
          parent: 0,
          kind: 'text',
          rect: [10, 50, 120, 20],
          style: { color: [1, 1, 1, 1] },
          runs: [
            {
              rect: [10, 50, 120, 20],
              color: [0.5, 0.5, 0.5, 0.75],
              textureRef: 2,
              glyphs: [
                { rect: [10, 50, 10, 16], uvs: [0, 0, 0.5, 1], stroke: { width: 1.5, color: [0.25, 0.25, 0.25, 0.5] } },
                { rect: [22, 50, 10, 16], uvs: [0.5, 0, 1, 1], textureRef: 3 },
              ],
            },
            {
              rect: [10, 72, 60, 16],
              glyphs: [{ rect: [10, 72, 8, 12], uvs: [0, 0, 1, 1], color: [0, 1, 0, 1] }],
            },
          ],
        },
      ],
    };
    const encoded = encodeRenderPlanSnapshot(snapshot);
    assert.equal(encoded.tables.nodes.length, 3 * NODE_STRIDE_U32);
    assert.equal(encoded.tables.styles.length, 3 * STYLE_STRIDE_U32);
    assert.equal(encoded.tables.children.length, 2);
    assert.equal(encoded.tables.runs.length, 2 * RUN_STRIDE_U32);
    assert.equal(encoded.tables.glyphs.length, 3 * GLYPH_STRIDE_U32);
    const scene = b.buildJsScene();
    const fromSnapshot = bridge.buildSnapshot(snapshot);
    assertParity(fromSnapshot, scene, 'json-snapshot-boxes-text');
    const fromRaw = bridge.build({ viewport: encoded.viewport, tables: encoded.tables });
    assert.deepEqual(Array.from(fromSnapshot.instances), Array.from(fromRaw.instances), 'snapshot vs encoded raw instances');
  }

  {
    const gradient = {
      type: 'linear',
      angle: 90,
      stops: [
        { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 },
        { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 },
      ],
    };
    const b = new SceneBuilder({ width: 120, height: 80 });
    const gHandle = b.addGradient(gradient);
    b.addElement({
      nodeId: 1,
      rect: [0, 0, 120, 80],
      style: {
        gradRef: gHandle,
        opacity: 0.5,
        borderWidths: [1, 1, 1, 1],
        borderStyle: 'solid',
        borderColor: [0, 1, 0, 1],
      },
    });
    const snapshot = {
      viewport: { width: 120, height: 80, dpr: 1, scrollX: 0, scrollY: 0 },
      nodes: [
        {
          nodeId: 1,
          rect: [0, 0, 120, 80],
          style: {
            gradRef: 0,
            opacity: 0.5,
            borderWidths: [1, 1, 1, 1],
            borderStyle: 'solid',
            borderColor: [0, 1, 0, 1],
          },
        },
      ],
      gradients: [gradient],
    };
    const encoded = encodeRenderPlanSnapshot(snapshot);
    assert.equal(encoded.tables.gradients.length, GRADIENT_STRIDE_U32);
    assert.equal(encoded.tables.gradientStops.length, 2 * GRADIENT_STOP_STRIDE_U32);
    const fromSnapshot = bridge.buildSnapshot(snapshot);
    assertParity(fromSnapshot, b.buildJsScene(), 'json-snapshot-gradient');
    assert.ok(fromSnapshot.gradTable, 'snapshot gradient interns stops');
  }

  // snapshot encoder fails closed on malformed snapshots
  assert.throws(
    () => encodeRenderPlanSnapshot(null),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
  );
  assert.throws(
    () => encodeRenderPlanSnapshot({ viewport: { width: 10, height: 10 } }),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
  );
  assert.throws(
    () => encodeRenderPlanSnapshot({
      viewport: { width: 10, height: 10 },
      nodes: [{ style: { bogusField: 1 } }],
    }),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
  );
  assert.throws(
    () => encodeRenderPlanSnapshot({
      viewport: { width: 10, height: 10 },
      nodes: [{ style: {} }, { parent: 5, style: {} }],
    }),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
  );
  assert.throws(
    () => encodeRenderPlanSnapshot({
      viewport: { width: 10, height: 10 },
      nodes: [{ style: {} }],
      gradients: [{ type: 'linear', descriptor: 'é', stops: [] }],
    }),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
  );
  assert.throws(
    () => encodeRenderPlanSnapshot({
      viewport: { width: 10, height: 10 },
      styles: [new Uint32Array(4)],
      nodes: [{ styleRow: 0 }],
    }),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
  );
  bridge.dispose();
});

test('bridge: structured JSON snapshot transforms (structured objects, raw rows, baked shift) match JS parity', () => {
  const bridge = createRenderPlanBridge({ wasmBytes: WASM_BYTES });

  {
    const b = new SceneBuilder({ width: 300, height: 200, dpr: 2, scrollX: 2, scrollY: 1 });
    const root = b.addElement({
      nodeId: 1,
      rect: [0, 0, 300, 200],
      style: { bgColor: [0.1, 0.1, 0.1, 1] },
    });
    const t1 = b.addTransform({
      matrix: [1, 0, 0, 1, 0, 0],
      pctW: [50, 0],
      pctH: [0, 25],
      origin: { x: 'center', y: 'center' },
    });
    b.addElement({
      nodeId: 2,
      parent: root,
      rect: [20, 10, 100, 60],
      style: {
        bgColor: [1, 0, 0, 0.5],
        transformRef: t1,
        transformOrigin: { x: 'center', y: 'center' },
      },
    });
    const t2 = b.addTransform({
      matrix: [0.8, 0.6, -0.6, 0.8, 10, -5],
      origin: 'left bottom',
    });
    b.addElement({
      nodeId: 3,
      parent: root,
      rect: [150, 10, 80, 40],
      style: {
        bgColor: [0, 1, 0, 1],
        transformRef: t2,
        transformOrigin: { x: 'left', y: 'bottom' },
      },
    });
    const gradient = {
      type: 'linear',
      angle: 45,
      stops: [
        { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 },
        { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 },
      ],
    };
    const gHandle = b.addGradient(gradient);
    const t3 = b.addTransform({
      matrix: [1, 0, 0.25, 1, 0, 0],
      pctW: [10, 0],
      origin: { x: 'right', y: 'top' },
    });
    b.addElement({
      nodeId: 4,
      parent: root,
      rect: [120, 100, 50, 50],
      style: {
        gradRef: gHandle,
        borderColor: [1, 1, 1, 1],
        borderWidths: [3, 3, 3, 3],
        borderStyle: 'solid',
        transformRef: t3,
        transformOrigin: { x: 'right', y: 'top' },
      },
    });

    const snapshot = {
      viewport: { width: 300, height: 200, dpr: 2, scrollX: 2, scrollY: 1 },
      nodes: [
        { nodeId: 1, rect: [0, 0, 300, 200], style: { bgColor: [0.1, 0.1, 0.1, 1] } },
        { nodeId: 2, parent: 0, rect: [20, 10, 100, 60], style: { bgColor: [1, 0, 0, 0.5], transformRef: 0 } },
        { nodeId: 3, parent: 0, rect: [150, 10, 80, 40], style: { bgColor: [0, 1, 0, 1], transformRef: 1 } },
        {
          nodeId: 4,
          parent: 0,
          rect: [120, 100, 50, 50],
          style: {
            gradRef: 0,
            borderColor: [1, 1, 1, 1],
            borderWidths: [3, 3, 3, 3],
            borderStyle: 'solid',
            transformRef: 2,
          },
        },
      ],
      gradients: [gradient],
      transforms: [
        { matrix: [1, 0, 0, 1, 0, 0], pctW: [50, 0], pctH: [0, 25], origin: { x: 'center', y: 'center' } },
        { matrix: [0.8, 0.6, -0.6, 0.8, 10, -5], origin: 'left bottom' },
        { matrix: [1, 0, 0.25, 1, 0, 0], pctW: [10, 0], origin: { x: 'right', y: 'top' } },
      ],
    };
    const encoded = encodeRenderPlanSnapshot(snapshot);
    assert.equal(encoded.tables.transforms.length, 3 * TRANSFORM_STRIDE_U32);
    const scene = b.buildJsScene();
    assert.deepEqual(
      Array.from(encoded.tables.transforms),
      Array.from(scene.tables.transforms),
      'snapshot transform rows equal the SceneBuilder reference rows',
    );
    const fromSnapshot = bridge.buildSnapshot(snapshot);
    assertParity(fromSnapshot, scene, 'json-snapshot-transforms');
    const fromRaw = bridge.build({ viewport: encoded.viewport, tables: encoded.tables });
    assert.deepEqual(Array.from(fromSnapshot.itemMatrices), Array.from(fromRaw.itemMatrices));

    // raw 20-word row branch round-trips the encoded table
    const rows = [];
    for (let i = 0; i < 3; i += 1) {
      rows.push(Array.from(encoded.tables.transforms.subarray(i * TRANSFORM_STRIDE_U32, (i + 1) * TRANSFORM_STRIDE_U32)));
    }
    const fromRows = encodeRenderPlanSnapshot({ ...snapshot, transforms: rows });
    assert.deepEqual(Array.from(fromRows.tables.transforms), Array.from(encoded.tables.transforms));
    const fromTypedRows = encodeRenderPlanSnapshot({
      ...snapshot,
      transforms: rows.map((row) => Uint32Array.from(row)),
    });
    assert.deepEqual(Array.from(fromTypedRows.tables.transforms), Array.from(encoded.tables.transforms));

    // legacy pctX/pctY + array origin equivalent to pctW/pctH + { x, y }
    const legacy = encodeRenderPlanSnapshot({
      ...snapshot,
      transforms: [
        { matrix: [1, 0, 0, 1, 0, 0], pctX: 50, pctY: 25, origin: ['center', 'center'] },
        snapshot.transforms[1],
        snapshot.transforms[2],
      ],
    });
    assert.deepEqual(
      Array.from(legacy.tables.transforms.subarray(0, TRANSFORM_STRIDE_U32)),
      Array.from(encoded.tables.transforms.subarray(0, TRANSFORM_STRIDE_U32)),
    );
  }

  {
    const b = new SceneBuilder({ width: 200, height: 150 });
    const root = b.addElement({
      nodeId: 1,
      rect: [0, 0, 200, 150],
      style: { overflow: 'hidden', bgColor: [0.1, 0.1, 0.1, 1] },
    });
    const baked = b.addTransform({
      matrix: [1, 0, 0, 1, 0, 0],
      pctW: [50, 0],
      pctH: [0, 50],
      bakedShift: [25, 20],
    });
    b.addElement({
      nodeId: 2,
      parent: root,
      rect: [35, 30, 50, 40],
      resolvedTransform: [1, 0, 0, 1, 25, 20],
      style: { bgColor: [1, 0, 0, 1], transformRef: baked },
    });
    const snapshot = {
      viewport: { width: 200, height: 150, dpr: 1, scrollX: 0, scrollY: 0 },
      nodes: [
        {
          nodeId: 1,
          rect: [0, 0, 200, 150],
          style: { overflow: 'hidden', bgColor: [0.1, 0.1, 0.1, 1] },
        },
        {
          nodeId: 2,
          parent: 0,
          rect: [35, 30, 50, 40],
          style: { bgColor: [1, 0, 0, 1], transformRef: 0 },
        },
      ],
      transforms: [
        { matrix: [1, 0, 0, 1, 0, 0], pctW: [50, 0], pctH: [0, 50], bakedShift: [25, 20] },
      ],
    };
    const scene = b.buildJsScene();
    const encoded = encodeRenderPlanSnapshot(snapshot);
    assert.equal(encoded.tables.transforms.length, TRANSFORM_STRIDE_U32);
    assert.equal(
      encoded.tables.transforms[TRANSFORM_OFF.FLAGS],
      TRANSFORM_FLAG_BAKED_SHIFT,
      'baked shift flag encoded',
    );
    assert.deepEqual(Array.from(encoded.tables.transforms), Array.from(scene.tables.transforms));
    const result = bridge.buildSnapshot(snapshot);
    assertParity(result, scene, 'json-snapshot-baked-shift');
  }

  // no transforms in snapshot -> empty transform table
  const emptyEncoded = encodeRenderPlanSnapshot({
    viewport: { width: 10, height: 10 },
    nodes: [{ style: {} }],
  });
  assert.equal(emptyEncoded.tables.transforms.length, 0);

  // malformed transform specs fail closed at encode time
  const baseSnapshot = {
    viewport: { width: 10, height: 10 },
    nodes: [{ style: { bgColor: [1, 0, 0, 1] } }],
  };
  for (const badTransforms of [
    [42],
    [{ matrix: [1, 2] }],
    [{ matrix: [1, 0, 0, 1, 0, NaN] }],
    [{ origin: '' }],
    [{ origin: { x: {} } }],
    [{ origin: 5 }],
    [{ pctW: [1] }],
    [{ pctX: 'x' }],
    [{ bakedShift: [1] }],
    [new Array(TRANSFORM_STRIDE_U32 - 1).fill(0)],
  ]) {
    assert.throws(
      () => encodeRenderPlanSnapshot({ ...baseSnapshot, transforms: badTransforms }),
      (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
      `expected INVALID_INPUT for transforms ${JSON.stringify(badTransforms)}`,
    );
  }
  for (const badRef of [-1, 1.5, 0xffffffff, 'x']) {
    assert.throws(
      () => encodeRenderPlanSnapshot({
        viewport: { width: 10, height: 10 },
        nodes: [{ style: { transformRef: badRef } }],
      }),
      (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
      `expected INVALID_INPUT for transformRef ${String(badRef)}`,
    );
  }
  assert.throws(
    () => encodeRenderPlanSnapshot({ ...baseSnapshot, transforms: 'not-an-array' }),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
  );
  bridge.dispose();
});

test('bridge: lifecycle (lazy session, rebuilds, failed build keeps version, dispose, independent bridges)', () => {
  const bridge = createRenderPlanBridge({ wasmBytes: WASM_BYTES });
  const scene = buildCorpus()[0].builder.buildJsScene();
  assert.equal(bridge.handle, 0);
  assert.equal(bridge.disposed, false);
  assert.equal(bridge.buildCount, 0);

  const r1 = bridge.build(scene);
  assert.equal(r1.planVersion, 1);
  assert.ok(bridge.handle > 0);
  assert.equal(bridge.buildCount, 1);

  const r2 = bridge.build(scene);
  assert.equal(r2.planVersion, 2);
  assert.equal(bridge.buildCount, 2);
  assert.deepEqual(Array.from(r2.instances), Array.from(r1.instances));
  assert.deepEqual(r2.items, r1.items);

  const badStyles = scene.tables.styles.slice();
  badStyles[0] = 9; // style row 0 schema rev invalid
  const failed = bridge.tryBuild({ viewport: scene.viewport, tables: { ...scene.tables, styles: badStyles } });
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, RENDER_PLAN_BRIDGE_ERROR.KERNEL_PROTOCOL_ERROR);
  assert.equal(bridge.buildCount, 2);

  const r3 = bridge.build(scene);
  assert.equal(r3.planVersion, 3);
  assert.equal(bridge.buildCount, 3);
  assert.deepEqual(Array.from(r3.instances), Array.from(r1.instances));

  assert.equal(bridge.dispose(), true);
  assert.equal(bridge.disposed, true);
  assert.equal(bridge.handle, 0);
  assert.equal(bridge.dispose(), false);
  assert.throws(
    () => bridge.build(scene),
    (err) => err instanceof RenderPlanBridgeError && err.code === RENDER_PLAN_BRIDGE_ERROR.DISPOSED,
  );
  const afterDispose = bridge.tryBuild(scene);
  assert.equal(afterDispose.ok, false);
  assert.equal(afterDispose.error.code, RENDER_PLAN_BRIDGE_ERROR.DISPOSED);

  const b1 = createRenderPlanBridge({ wasmBytes: WASM_BYTES });
  const b2 = createRenderPlanBridge({ wasmBytes: WASM_BYTES });
  const s1 = b1.build(scene);
  const s2 = b2.build(scene);
  assert.ok(b1.handle > 0 && b2.handle > 0);
  assert.deepEqual(Array.from(s1.instances), Array.from(s2.instances));
  assert.equal(b1.dispose(), true);
  // separate wasm instances keep independent sessions: disposing one leaves the other usable
  const s2Again = b2.build(scene);
  assert.equal(s2Again.planVersion, 2);
  assert.deepEqual(Array.from(s2Again.instances), Array.from(s1.instances));
  b2.dispose();
});

test('bridge: unified core {exports,memory} wrapper/instance bindings share memory and match standalone parity', async () => {
  const scene = basicScene();
  const standalone = createRenderPlanBridge({ wasmBytes: WASM_BYTES });
  const expected = standalone.build(scene);
  standalone.dispose();

  const buildAndCheck = (bridge, label, expectedCapabilities = 40) => {
    assert.ok(bridge instanceof RenderPlanBridge, `${label}: bridge instance`);
    assert.equal(bridge.abiVersion, 3, `${label}: render abi`);
    assert.equal(bridge.isUnifiedCore, true, `${label}: unified core detected`);
    assert.equal(bridge.coreAbiVersion, RENDER_PLAN_BRIDGE_CORE_ABI_VERSION, `${label}: core abi`);
    assert.equal(bridge.capabilities, expectedCapabilities, `${label}: capabilities`);
    const result = bridge.build(scene);
    assert.equal(result.ok, true, `${label}: build ok`);
    assert.equal(result.itemCount, expected.itemCount, `${label}: itemCount`);
    assert.deepEqual(result.items, expected.items, `${label}: items parity`);
    assert.deepEqual(Array.from(result.instances), Array.from(expected.instances), `${label}: instances parity`);
    assert.deepEqual(result.batches, expected.batches, `${label}: batches parity`);
    assert.equal(bridge.dispose(), true, `${label}: dispose`);
  };

  for (const key of ['core', 'unifiedCore', 'renderPlanCore']) {
    const split = splitInstanceExports();
    const exportsObj = unifiedCoreExports(split);
    buildAndCheck(
      createRenderPlanBridge({ [key]: { exports: exportsObj, memory: split.memory } }),
      `${key} wrapper`,
    );
  }

  {
    const split = splitInstanceExports();
    const exportsObj = unifiedCoreExports(split);
    const instanceLike = { exports: exportsObj, memory: split.memory };
    buildAndCheck(createRenderPlanBridge({ core: instanceLike }), 'instance-like wrapper');
  }

  for (const key of ['exports', 'wasmExports', 'coreExports']) {
    const split = splitInstanceExports();
    const exportsObj = unifiedCoreExports(split);
    buildAndCheck(
      createRenderPlanBridge({ [key]: { exports: exportsObj, memory: split.memory } }),
      `${key} wrapper`,
    );
  }

  {
    const split = splitInstanceExports();
    const exportsObj = unifiedCoreExports(split, { caps: RENDER_PLAN_BRIDGE_CORE_KNOWN_CAPABILITIES });
    buildAndCheck(
      createRenderPlanBridge({
        exports: exportsObj,
        memory: split.memory,
        capabilities: RENDER_PLAN_BRIDGE_CORE_KNOWN_CAPABILITIES,
      }),
      'options wrapper',
      RENDER_PLAN_BRIDGE_CORE_KNOWN_CAPABILITIES,
    );
  }

  {
    const split = splitInstanceExports();
    const coreExports = {
      ...unifiedCoreExports(split, { caps: RENDER_PLAN_BRIDGE_CORE_KNOWN_CAPABILITIES }),
      memory: split.memory,
    };
    const loaderResult = {
      exports: coreExports,
      memory: split.memory,
      capabilities: RENDER_PLAN_BRIDGE_CORE_KNOWN_CAPABILITIES,
    };
    buildAndCheck(
      createRenderPlanBridge(loaderResult),
      'loader result direct',
      RENDER_PLAN_BRIDGE_CORE_KNOWN_CAPABILITIES,
    );
  }

  {
    const split = splitInstanceExports();
    const raw = {
      ...unifiedCoreExports(split, { caps: RENDER_PLAN_BRIDGE_CORE_CAPABILITY.RENDER }),
      memory: split.memory,
    };
    buildAndCheck(
      createRenderPlanBridge({ core: raw }),
      'raw exports core',
      RENDER_PLAN_BRIDGE_CORE_CAPABILITY.RENDER,
    );
    buildAndCheck(
      createRenderPlanBridge({ core: { exports: raw } }),
      'wrapper with exports-only memory',
      RENDER_PLAN_BRIDGE_CORE_CAPABILITY.RENDER,
    );
  }

  {
    const split = splitInstanceExports();
    const exportsObj = unifiedCoreExports(split);
    buildAndCheck(
      await createRenderPlanBridgeAsync({ core: { exports: exportsObj, memory: split.memory } }),
      'async core wrapper',
    );
  }

  {
    const split = splitInstanceExports();
    const exportsObj = unifiedCoreExports(split);
    buildAndCheck(
      new RenderPlanBridge({ exports: exportsObj, memory: split.memory }),
      'constructor wrapper',
    );
  }

  {
    const split = splitInstanceExports();
    const boundExports = {
      ...split.funcs,
      _abi: RENDER_PLAN_BRIDGE_CORE_ABI_VERSION,
      _caps: RENDER_PLAN_BRIDGE_CORE_CAPABILITY.RENDER,
      air_core_abi_version() { return this._abi; },
      air_core_capabilities() { return this._caps; },
    };
    const bridge = createRenderPlanBridge({ core: { exports: boundExports, memory: split.memory } });
    assert.equal(bridge.isUnifiedCore, true);
    assert.equal(bridge.coreAbiVersion, RENDER_PLAN_BRIDGE_CORE_ABI_VERSION);
    assert.equal(bridge.capabilities, RENDER_PLAN_BRIDGE_CORE_CAPABILITY.RENDER);
    assert.equal(bridge.build(scene).ok, true);
    bridge.dispose();
  }
});

test('bridge: unified core contract validates air_render_* surface, core ABI and capability mask fail-closed', () => {
  assert.equal(RENDER_PLAN_BRIDGE_CORE_ABI_VERSION, 2);
  assert.equal(RENDER_PLAN_BRIDGE_CORE_KNOWN_CAPABILITIES, 0xffe);
  assert.deepEqual(RENDER_PLAN_BRIDGE_CORE_CAPABILITY, {
    RESERVED: 1,
    LAYOUT: 2,
    STYLE: 4,
    RENDER: 8,
    FONT: 16,
    SHARED_MEMORY: 32,
    ZERO_COPY_ARENA: 64,
  });
  assert.ok(
    RENDER_PLAN_BRIDGE_REQUIRED_FUNCTIONS.every((name) => name.startsWith('air_render_')),
    'required exports stay in the air_render_* namespace',
  );

  const split = splitInstanceExports();
  const baseExports = unifiedCoreExports(split);
  const wrap = (exportsObj, extra = {}) => ({
    core: { exports: exportsObj, memory: split.memory, ...extra },
  });

  for (const [key, value] of [
    ['air_layout_session_new', () => 0],
    ['air_style_rules_ptr', () => 0],
    ['fs_shape_glyph', () => 0],
  ]) {
    expectBridgeError(
      () => createRenderPlanBridge(wrap({ ...split.funcs, [key]: value })),
      RENDER_PLAN_BRIDGE_ERROR.CORE_PROBES_MISSING,
      (err) => err.missing.includes('air_core_abi_version') && err.missing.includes('air_core_capabilities'),
    );
  }
  expectBridgeError(
    () => createRenderPlanBridge({ core: { exports: split.funcs, memory: split.memory } }),
    RENDER_PLAN_BRIDGE_ERROR.CORE_PROBES_MISSING,
    (err) => err.explicitCore === true && err.missing.length === 2,
  );
  expectBridgeError(
    () => createRenderPlanBridge(wrap(unifiedCoreExports(split, { includeCaps: false }))),
    RENDER_PLAN_BRIDGE_ERROR.CORE_PROBES_MISSING,
    (err) => err.missing.length === 1 && err.missing[0] === 'air_core_capabilities',
  );
  expectBridgeError(
    () => createRenderPlanBridge(wrap(unifiedCoreExports(split, { includeAbi: false }))),
    RENDER_PLAN_BRIDGE_ERROR.CORE_PROBES_MISSING,
    (err) => err.missing.length === 1 && err.missing[0] === 'air_core_abi_version',
  );
  expectBridgeError(
    () => createRenderPlanBridge(wrap({ ...baseExports, air_core_abi_version: 1 })),
    RENDER_PLAN_BRIDGE_ERROR.CORE_PROBES_MISSING,
    (err) => err.missing.length === 1 && err.missing[0] === 'air_core_abi_version',
  );

  const missingRender = { ...baseExports };
  delete missingRender.air_render_build;
  expectBridgeError(
    () => createRenderPlanBridge(wrap(missingRender)),
    RENDER_PLAN_BRIDGE_ERROR.MISSING_EXPORT,
    (err) => err.missing.includes('air_render_build'),
  );
  expectBridgeError(
    () => createRenderPlanBridge(wrap({ ...baseExports, air_render_build: true })),
    RENDER_PLAN_BRIDGE_ERROR.MISSING_EXPORT,
    (err) => err.missing.includes('air_render_build'),
  );

  expectBridgeError(
    () => createRenderPlanBridge(wrap(unifiedCoreExports(split, { abi: 5 }))),
    RENDER_PLAN_BRIDGE_ERROR.CORE_ABI_VERSION_MISMATCH,
    (err) => err.abiVersion === 5 && err.expected === 2,
  );
  expectBridgeError(
    () => createRenderPlanBridge(wrap(unifiedCoreExports(split, {
      abiFn: () => { throw new Error('abi boom'); },
    }))),
    RENDER_PLAN_BRIDGE_ERROR.CORE_PROBE_FAILED,
    (err) => err.probe === 'air_core_abi_version',
  );
  expectBridgeError(
    () => createRenderPlanBridge(wrap(unifiedCoreExports(split, {
      capsFn: () => { throw new Error('caps boom'); },
    }))),
    RENDER_PLAN_BRIDGE_ERROR.CORE_PROBE_FAILED,
    (err) => err.probe === 'air_core_capabilities',
  );

  for (const bad of [NaN, -1, 1.5, 0x100000000, '8', {}, null, true, 8n]) {
    expectBridgeError(
      () => createRenderPlanBridge(wrap(unifiedCoreExports(split, { capsFn: () => bad }))),
      RENDER_PLAN_BRIDGE_ERROR.CAPABILITIES_INVALID,
      (err) => err.reason === 'not-u32',
    );
  }
  for (const mask of [RENDER_PLAN_BRIDGE_CORE_CAPABILITY.RESERVED, 0b1111111, 0xffffffff]) {
    expectBridgeError(
      () => createRenderPlanBridge(wrap(unifiedCoreExports(split, { caps: mask }))),
      RENDER_PLAN_BRIDGE_ERROR.CAPABILITIES_INVALID,
      (err) => err.reason === 'reserved-bit-set',
    );
  }
  for (const mask of [1 << 12, (1 << 12) | RENDER_PLAN_BRIDGE_CORE_CAPABILITY.RENDER, 0x80000000]) {
    expectBridgeError(
      () => createRenderPlanBridge(wrap(unifiedCoreExports(split, { caps: mask }))),
      RENDER_PLAN_BRIDGE_ERROR.CAPABILITIES_INVALID,
      (err) => err.reason === 'unknown-bits',
    );
  }
  for (const mask of [
    0,
    RENDER_PLAN_BRIDGE_CORE_CAPABILITY.LAYOUT
      | RENDER_PLAN_BRIDGE_CORE_CAPABILITY.STYLE
      | RENDER_PLAN_BRIDGE_CORE_CAPABILITY.FONT
      | RENDER_PLAN_BRIDGE_CORE_CAPABILITY.SHARED_MEMORY,
  ]) {
    expectBridgeError(
      () => createRenderPlanBridge(wrap(unifiedCoreExports(split, { caps: mask }))),
      RENDER_PLAN_BRIDGE_ERROR.CAPABILITY_UNSUPPORTED,
      (err) => err.namespace === 'render'
        && err.requiredBit === RENDER_PLAN_BRIDGE_CORE_CAPABILITY.RENDER
        && err.capabilities === mask,
    );
  }

  expectBridgeError(
    () => createRenderPlanBridge(wrap(baseExports, { capabilities: RENDER_PLAN_BRIDGE_CORE_KNOWN_CAPABILITIES })),
    RENDER_PLAN_BRIDGE_ERROR.CAPABILITIES_INVALID,
    (err) => err.reason === 'wrapper-mismatch'
      && err.wrapperMask === RENDER_PLAN_BRIDGE_CORE_KNOWN_CAPABILITIES
      && err.exportMask === 40,
  );
  expectBridgeError(
    () => createRenderPlanBridge(wrap(
      unifiedCoreExports(split, { caps: RENDER_PLAN_BRIDGE_CORE_CAPABILITY.RENDER }),
      { capabilities: 3 },
    )),
    RENDER_PLAN_BRIDGE_ERROR.CAPABILITIES_INVALID,
    (err) => err.reason === 'reserved-bit-set',
  );

  for (const mask of [
    RENDER_PLAN_BRIDGE_CORE_CAPABILITY.RENDER,
    RENDER_PLAN_BRIDGE_CORE_KNOWN_CAPABILITIES,
  ]) {
    const bridge = createRenderPlanBridge(wrap(unifiedCoreExports(split, { caps: mask })));
    assert.equal(bridge.capabilities, mask);
    bridge.dispose();
  }

  expectBridgeError(
    () => createRenderPlanBridge({
      core: { exports: baseExports, memory: split.memory },
      exports: baseExports,
    }),
    RENDER_PLAN_BRIDGE_ERROR.INVALID_WASM_SOURCE,
    (err) => Array.isArray(err.conflict)
      && err.conflict.includes('core')
      && err.conflict.includes('exports'),
  );
  expectBridgeError(
    () => createRenderPlanBridge({ core: 42 }),
    RENDER_PLAN_BRIDGE_ERROR.INVALID_WASM_SOURCE,
  );
});

test('bridge: unified core memory binding fails closed on missing, invalid and conflicting memory', async () => {
  const split = splitInstanceExports();
  const coreExports = unifiedCoreExports(split);
  const memA = split.memory;
  const memB = new WebAssembly.Memory({ initial: 1 });
  const coreWithMemory = { ...coreExports, memory: memA };

  expectBridgeError(
    () => createRenderPlanBridge({ core: { exports: coreExports } }),
    RENDER_PLAN_BRIDGE_ERROR.MEMORY_INVALID,
    (err) => err.reason === 'missing',
  );
  expectBridgeError(
    () => createRenderPlanBridge({ exports: coreExports }),
    RENDER_PLAN_BRIDGE_ERROR.MEMORY_INVALID,
    (err) => err.reason === 'missing',
  );
  expectBridgeError(
    () => createRenderPlanBridge({ unifiedCore: { exports: coreExports, memory: null } }),
    RENDER_PLAN_BRIDGE_ERROR.MEMORY_INVALID,
    (err) => err.reason === 'missing',
  );
  await assert.rejects(
    () => createRenderPlanBridgeAsync({ core: { exports: coreExports } }),
    (err) => err instanceof RenderPlanBridgeError
      && err.code === RENDER_PLAN_BRIDGE_ERROR.MEMORY_INVALID
      && err.reason === 'missing',
  );
  expectBridgeError(
    () => createRenderPlanBridge({ exports: { ...split.funcs } }),
    RENDER_PLAN_BRIDGE_ERROR.MISSING_EXPORT,
    (err) => err.missing.length === 1 && err.missing[0] === 'memory',
  );

  for (const [badMemory, reason] of [
    [new Uint8Array(8), 'not-memory'],
    [new ArrayBuffer(64), 'not-memory'],
    [{}, 'invalid-buffer'],
    [{ buffer: new ArrayBuffer(0) }, 'invalid-buffer'],
    [{ buffer: new Uint8Array(8) }, 'invalid-buffer'],
    ['not-a-memory', 'not-object'],
    [42, 'not-object'],
  ]) {
    expectBridgeError(
      () => createRenderPlanBridge({ core: { exports: coreExports, memory: badMemory } }),
      RENDER_PLAN_BRIDGE_ERROR.MEMORY_INVALID,
      (err) => err.reason === reason,
    );
  }
  const throwingBuffer = {};
  Object.defineProperty(throwingBuffer, 'buffer', {
    get() { throw new Error('memory buffer boom'); },
  });
  expectBridgeError(
    () => createRenderPlanBridge({ core: { exports: coreExports, memory: throwingBuffer } }),
    RENDER_PLAN_BRIDGE_ERROR.MEMORY_INVALID,
    (err) => err.reason === 'buffer-getter',
  );
  const throwingWrapperMemory = {
    exports: coreExports,
    get memory() { throw new Error('wrapper memory boom'); },
  };
  expectBridgeError(
    () => createRenderPlanBridge({ core: throwingWrapperMemory }),
    RENDER_PLAN_BRIDGE_ERROR.MEMORY_INVALID,
  );
  expectBridgeError(
    () => createRenderPlanBridge({
      core: { exports: coreWithMemory, memory: memA },
      get memory() { throw new Error('options memory boom'); },
    }),
    RENDER_PLAN_BRIDGE_ERROR.MEMORY_INVALID,
    (err) => err.reason === 'options-memory-getter',
  );

  expectBridgeError(
    () => createRenderPlanBridge({ core: { exports: coreExports, memory: memA }, memory: memB }),
    RENDER_PLAN_BRIDGE_ERROR.MEMORY_MISMATCH,
    (err) => err.sources.includes('binding.memory') && err.sources.includes('options.memory'),
  );
  expectBridgeError(
    () => createRenderPlanBridge({ core: { exports: coreWithMemory, memory: memB } }),
    RENDER_PLAN_BRIDGE_ERROR.MEMORY_MISMATCH,
    (err) => err.sources.includes('exports.memory') && err.sources.includes('binding.memory'),
  );
  expectBridgeError(
    () => createRenderPlanBridge({ exports: coreWithMemory, memory: memB }),
    RENDER_PLAN_BRIDGE_ERROR.MEMORY_MISMATCH,
  );
  expectBridgeError(
    () => createRenderPlanBridge({ core: { exports: coreExports, memory: memA }, sharedMemory: memB }),
    RENDER_PLAN_BRIDGE_ERROR.MEMORY_MISMATCH,
  );
  expectBridgeError(
    () => createRenderPlanBridge({ exports: coreWithMemory, memory: memA, wasmMemory: memB }),
    RENDER_PLAN_BRIDGE_ERROR.MEMORY_MISMATCH,
  );
  await assert.rejects(
    () => createRenderPlanBridgeAsync({ core: { exports: coreExports, memory: memA }, memory: memB }),
    (err) => err instanceof RenderPlanBridgeError
      && err.code === RENDER_PLAN_BRIDGE_ERROR.MEMORY_MISMATCH,
  );

  const same = createRenderPlanBridge({
    core: { exports: coreWithMemory, memory: memA },
    memory: memA,
    sharedMemory: memA,
    wasmMemory: memA,
    coreMemory: memA,
  });
  assert.equal(same.isUnifiedCore, true);
  assert.equal(same.build({ viewport: { width: 10, height: 10 } }).ok, true);
  same.dispose();
});

test('M376 bridge accepts core ABI v4 with caps 0x7ffe and keeps v3 at 0x1ffe', () => {
  const split = splitInstanceExports();
  const wrap = (exportsObj, extra = {}) => ({
    core: { exports: exportsObj, memory: split.memory, ...extra },
  });
  const bridge = createRenderPlanBridge(wrap(unifiedCoreExports(split, { abi: 4, caps: 0x7ffe }), { capabilities: 0x7ffe }));
  assert.equal(bridge.coreAbiVersion, 4);
  assert.equal(bridge.capabilities, 0x7ffe);
  assert.equal(bridge.isUnifiedCore, true);
  assert.equal(bridge.handoffAvailable, false);
  bridge.dispose();
  // v3 unchanged: 0x1ffe accepted, 0x7ffe rejected as unknown bits.
  const v3 = createRenderPlanBridge(wrap(unifiedCoreExports(split, { abi: 3, caps: 0x1ffe }), { capabilities: 0x1ffe }));
  assert.equal(v3.coreAbiVersion, 3);
  assert.equal(v3.capabilities, 0x1ffe);
  v3.dispose();
  expectBridgeError(
    () => createRenderPlanBridge(wrap(unifiedCoreExports(split, { abi: 3, caps: 0x7ffe }))),
    RENDER_PLAN_BRIDGE_ERROR.CAPABILITIES_INVALID,
    (err) => err.reason === 'unknown-bits' && err.unknownBits === 0x6000,
  );
  expectBridgeError(
    () => createRenderPlanBridge(wrap(unifiedCoreExports(split, { abi: 4, caps: 0xfffe }))),
    RENDER_PLAN_BRIDGE_ERROR.CAPABILITIES_INVALID,
    (err) => err.reason === 'unknown-bits' && err.unknownBits === 0x8000,
  );
});
