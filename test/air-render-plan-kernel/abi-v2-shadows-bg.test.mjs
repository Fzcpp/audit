import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  ITEM_MATRIX_STRIDE_FLOATS,
  ITEM_STRIDE_FLOATS,
  REPO_ROOT,
  STYLE_STRIDE_U32,
  SceneBuilder,
  decodeBatchRows,
  decodeItemMatrixRows,
  decodeItemRows,
  runKernelTables,
} from './helpers.mjs';

// Unified core wasm links abi-v2..v13, so the shadows/background-layer surface
// runs unconditionally against the committed artifact.
const ABI_V2_WASM_PATH = process.env.AUDIT_RENDER_ABI_V2_WASM
  || path.join(REPO_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm');

function abiV2Test(name, fn) {
  test(name, fn);
}

const STATUS_OK = 0;
const STATUS_PROTOCOL_ERROR = 2;
const STATUS_UNSUPPORTED_FEATURE = 3;

const ROLE_SHADOW = 5;
const FLAG_OUTER_SHADOW = 1;
const FLAG_INSET_SHADOW = 2;

let kernelPromise = null;
function abiV2Kernel() {
  if (!kernelPromise) {
    const bytes = readFileSync(ABI_V2_WASM_PATH);
    const module = new WebAssembly.Module(bytes);
    kernelPromise = {
      bytes,
      module,
      wasm: new WebAssembly.Instance(module, {}).exports,
    };
  }
  return kernelPromise;
}

// ---------------------------------------------------------------------------
// UST1 fixture helpers (field names mirror src/air-contracts/ust1-codec.mjs)
// ---------------------------------------------------------------------------

const len = (unit, value, pxTerm = 0) => ({ unit, value, pxTerm });
const unsetLen = () => len(0, 0, 0);
const unsetAxis = () => ({ kind: 0, keyword: 0, unit: 0, value: 0, pxTerm: 0 });

function baseDoc() {
  return {
    tables: {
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
    },
    strings: [],
  };
}

const stopPct = (pct, color) => ({ offset: len(2, pct), color });
const stopPx = (px, color) => ({ offset: len(1, px), color });

function linearRow(angleDeg, stops) {
  return {
    kind: 1,
    angle: len(1, angleDeg),
    center: { x: unsetLen(), y: unsetLen() },
    end: { x: unsetLen(), y: unsetLen() },
    shape: 0,
    sizeKind: 0,
    sizeX: unsetLen(),
    sizeY: unsetLen(),
    stops,
  };
}

function radialRow(stops, kind = 2) {
  return {
    kind,
    angle: unsetLen(),
    center: { x: len(2, 50), y: len(2, 50) },
    end: { x: unsetLen(), y: unsetLen() },
    shape: 2,
    sizeKind: 4,
    sizeX: unsetLen(),
    sizeY: unsetLen(),
    stops,
  };
}

function shadowRow(layers, { target = 1, boxLayers = 0, textLayers = 0 } = {}) {
  return {
    target,
    boxLayers,
    textLayers,
    layers: layers.map((layer) => ({
      offsetX: layer.x,
      offsetY: layer.y,
      blur: layer.blur,
      spread: layer.spread,
      color: layer.color,
      inset: layer.inset === true,
    })),
  };
}

function bgLayer(overrides = {}) {
  return {
    kind: 2,
    color: [0, 0, 0, 0],
    gradientRef: 1,
    imageRef: 0,
    sizeKind: 0,
    sizeX: unsetLen(),
    sizeY: unsetLen(),
    positionX: unsetAxis(),
    positionY: unsetAxis(),
    repeatX: 0,
    repeatY: 0,
    clip: 0,
    origin: 0,
    attachment: 0,
    ...overrides,
  };
}

function bytesToWords(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const words = new Uint32Array(bytes.length / 4);
  for (let i = 0; i < words.length; i += 1) words[i] = dv.getUint32(i * 4, true);
  return words;
}

function encodeDoc(doc) {
  return bytesToWords(encodeUst1(doc));
}

function runScene(scene, doc, kernel, extraOptions = {}) {
  const ust1Words = doc ? encodeDoc(doc) : undefined;
  return runKernelTables(kernel, scene.viewport, scene.tables, {
    ...(ust1Words ? { ust1Words } : {}),
    ...extraOptions,
  });
}

function styleRowOffset(tables, styleRowIndex) {
  return styleRowIndex * STYLE_STRIDE_U32;
}

function readProtocolError(kernel, handle) {
  const length = kernel.wasm.air_render_protocol_error_len(handle);
  if (length === 0) return '';
  const ptr = kernel.wasm.air_render_protocol_error_ptr(handle);
  return new TextDecoder().decode(new Uint8Array(kernel.wasm.memory.buffer, ptr, length).slice());
}

function freeHandle(kernel, result) {
  kernel.wasm.air_render_session_free(result.handle);
}

function assertArrayClose(actual, expected, label, tolerance = 1e-4) {
  assert.equal(actual.length, expected.length, `${label}: length`);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(
      Math.abs(actual[i] - expected[i]) <= tolerance,
      `${label}[${i}]: expected ${expected[i]}, got ${actual[i]}`,
    );
  }
}

const gradStop = (result, index) => Array.from(
  result.gradTable.data.subarray(index * 8, index * 8 + 8),
);

function assertKernelPlanIntegrity(result, expectedItemCount, label) {
  assert.equal(
    result.status,
    STATUS_OK,
    `${label}: kernel build status ${result.status} (feature=${result.unsupportedFeature}, node=${result.unsupportedNode}, error=${result.protocolError})`,
  );
  assert.equal(result.itemCount, expectedItemCount, `${label}: item count`);
  assert.equal(result.instanceCount, result.itemCount, `${label}: instance count`);
  assert.equal(result.items.length, result.itemCount * ITEM_STRIDE_FLOATS, `${label}: item table length`);
  assert.equal(
    result.itemMatrices.length,
    result.itemCount * ITEM_MATRIX_STRIDE_FLOATS,
    `${label}: item matrix table length`,
  );
  assert.equal(
    result.instances.length,
    result.itemCount * INSTANCE_STRIDE_FLOATS,
    `${label}: instance buffer length`,
  );
  assert.equal(result.drawItemCount, result.itemCount, `${label}: draw map length`);
  assert.deepEqual(
    Array.from(result.drawItems),
    Array.from({ length: result.itemCount }, (_, i) => i),
    `${label}: identity draw map`,
  );
  for (const value of result.items) assert.ok(Number.isFinite(value), `${label}: item float finite`);
  for (const value of result.itemMatrices) assert.ok(Number.isFinite(value), `${label}: matrix float finite`);
  for (const value of result.instances) assert.ok(Number.isFinite(value), `${label}: instance float finite`);
  const batches = decodeBatchRows(result.batches);
  let nextInstance = 0;
  for (const batch of batches) {
    assert.equal(batch.firstInstance, nextInstance, `${label}: batch firstInstance`);
    assert.equal(
      batch.byteOffset,
      batch.firstInstance * INSTANCE_STRIDE_FLOATS * 4,
      `${label}: batch byteOffset`,
    );
    assert.equal(
      batch.byteLength,
      batch.instanceCount * INSTANCE_STRIDE_FLOATS * 4,
      `${label}: batch byteLength`,
    );
    nextInstance += batch.instanceCount;
  }
  assert.equal(nextInstance, result.instanceCount, `${label}: batches cover every instance`);
  const grad = result.gradTable;
  assert.equal(grad.present, grad.stopCount > 0, `${label}: grad table presence`);
  assert.equal(grad.len, grad.width * 4, `${label}: grad table width*4`);
  assert.equal(grad.usedTexels, grad.stopCount * 2, `${label}: grad table used texels`);
  if (grad.present) {
    assert.equal(grad.version, 1, `${label}: grad table version`);
    assert.ok(grad.width >= grad.usedTexels, `${label}: grad table capacity`);
  } else {
    assert.equal(grad.len, 0, `${label}: absent grad table len`);
    assert.equal(grad.version, 0, `${label}: absent grad table version`);
  }
  for (const value of grad.data) assert.ok(Number.isFinite(value), `${label}: grad table float finite`);
}

// ---------------------------------------------------------------------------
// Shadow parity (box-shadow layer lists: outer/inset, spread, blur, color)
// ---------------------------------------------------------------------------

abiV2Test('abi-v2 parity: box-shadow layers emit outer/inset shadow items matching JS', async () => {
  const kernel = abiV2Kernel();
  const b = new SceneBuilder({ width: 300, height: 200 });
  const shadowLayers = [
    { x: 4, y: 6, blur: 8, spread: 2, color: [1, 0, 0, 0.5] },
    { x: 1, y: 1, blur: 2, spread: 0, color: [0, 1, 0, 1], inset: true },
    { x: -2, y: 3, blur: 4, spread: 1, color: [0, 0, 1, 0.75], inset: true },
  ];
  const shadowHandle = b.addShadow(shadowLayers);
  b.addElement({
    nodeId: 11,
    rect: [20, 30, 120, 80],
    style: {
      bgColor: [0.25, 0.5, 0.75, 0.8],
      borderWidths: [3, 3, 3, 3],
      borderStyle: 'solid',
      borderColor: [1, 0, 0, 0.9],
      radius: [6, 6, 6, 6],
      opacity: 0.5,
      shadowRef: shadowHandle,
    },
  });
  const doc = baseDoc();
  doc.tables.shadows = [shadowRow(shadowLayers)];
  const scene = b.buildJsScene();
  const result = runScene(scene, doc, kernel);
  assertKernelPlanIntegrity(result, 4, 'box-shadow layers');

  // Item order: outer shadow(s), background+border box, inset shadows.
  const itemCount = kernel.wasm.air_render_item_count(result.handle);
  assert.equal(itemCount, 4);
  const itemsPtr = kernel.wasm.air_render_items_ptr(result.handle);
  const items = new Float32Array(kernel.wasm.memory.buffer, itemsPtr, itemCount * 72).slice();
  const row = (i) => items.subarray(i * 72, (i + 1) * 72);
  assert.equal(row(0)[0], 1); // BOX
  assert.equal(row(0)[1], ROLE_SHADOW);
  assert.equal(row(0)[38], FLAG_OUTER_SHADOW);
  assert.deepEqual(Array.from(row(0).subarray(40, 44)), [8, 2, 4, 6]);
  assert.equal(row(0)[37], shadowHandle); // auxHandle = row handle
  assert.equal(row(1)[1], 1); // background
  assert.equal(row(2)[1], ROLE_SHADOW);
  assert.equal(row(2)[38], FLAG_INSET_SHADOW);
  assert.deepEqual(Array.from(row(2).subarray(40, 44)), [2, 0, 1, 1]);
  assert.equal(row(3)[1], ROLE_SHADOW);
  assert.equal(row(3)[38], FLAG_INSET_SHADOW);
  assert.deepEqual(Array.from(row(3).subarray(40, 44)), [4, 1, -2, 3]);

  // Shadow paint colors carry the authored rgba with alpha scaled by the 0.5
  // element opacity; the shadow rect matches the element box and radius.
  const decoded = decodeItemRows(result.items);
  assertArrayClose(decoded[0].color, [1, 0, 0, 0.25], 'outer shadow color');
  assertArrayClose(decoded[0].rect, [20, 30, 120, 80], 'outer shadow rect');
  assertArrayClose(decoded[0].radius, [6, 6, 6, 6], 'outer shadow radius');
  assert.equal(decoded[0].opacity, 0.5, 'outer shadow item opacity');
  assertArrayClose(decoded[1].color, [0.25, 0.5, 0.75, 0.4], 'background color');
  assertArrayClose(decoded[1].borderColor, [1, 0, 0, 0.45], 'background border color');
  assert.equal(decoded[1].borderWidth, 3, 'background border width');
  assert.equal(decoded[1].auxHandle, -1, 'background box has no aux handle');
  assertArrayClose(decoded[2].color, [0, 1, 0, 0.5], 'first inset shadow color');
  assertArrayClose(decoded[3].color, [0, 0, 1, 0.375], 'second inset shadow color');
  freeHandle(kernel, result);
});

abiV2Test('abi-v2 parity: legacy gradient keeps inset shadows before the gradient item', async () => {
  const kernel = abiV2Kernel();
  const b = new SceneBuilder({ width: 300, height: 200 });
  const grad = {
    kind: 'linear',
    angle: 90,
    stops: [
      { offset: 0, color: [1, 0, 0, 1] },
      { offset: 1, color: [0, 0, 1, 1] },
    ],
  };
  const gradHandle = b.addGradient(grad);
  const shadowLayers = [
    { x: 2, y: 2, blur: 4, spread: 0, color: [0, 0, 0, 0.5] },
    { x: 0, y: 1, blur: 3, spread: 0, color: [1, 1, 1, 0.25], inset: true },
  ];
  const shadowHandle = b.addShadow(shadowLayers);
  b.addElement({
    nodeId: 12,
    rect: [10, 20, 100, 60],
    style: {
      gradRef: gradHandle,
      shadowRef: shadowHandle,
      borderWidths: [2, 2, 2, 2],
      borderStyle: 'solid',
      borderColor: [0, 1, 0, 1],
    },
  });
  const doc = baseDoc();
  doc.tables.gradients = [
    linearRow(90, [stopPct(0, [1, 0, 0, 1]), stopPct(100, [0, 0, 1, 1])]),
  ];
  doc.tables.shadows = [shadowRow(shadowLayers)];
  const scene = b.buildJsScene();
  const result = runScene(scene, doc, kernel);
  assertKernelPlanIntegrity(result, 4, 'legacy gradient + shadows');

  // Order: outer shadow, inset shadow (legacy pre-gradient slot), gradient, border.
  const itemCount = kernel.wasm.air_render_item_count(result.handle);
  assert.equal(itemCount, 4);
  const itemsPtr = kernel.wasm.air_render_items_ptr(result.handle);
  const items = new Float32Array(kernel.wasm.memory.buffer, itemsPtr, itemCount * 72).slice();
  const role = (i) => items[i * 72 + 1];
  const flags = (i) => items[i * 72 + 38];
  assert.equal(role(0), ROLE_SHADOW);
  assert.equal(flags(0), FLAG_OUTER_SHADOW);
  assert.equal(role(1), ROLE_SHADOW);
  assert.equal(flags(1), FLAG_INSET_SHADOW);
  assert.equal(role(2), 4); // gradient
  assert.equal(role(3), 2); // border

  const decoded = decodeItemRows(result.items);
  assert.deepEqual(decoded[0].extra, [4, 0, 2, 2], 'outer shadow extra [blur, spread, x, y]');
  assert.deepEqual(decoded[1].extra, [3, 0, 0, 1], 'inset shadow extra [blur, spread, x, y]');
  assertArrayClose(decoded[0].color, [0, 0, 0, 0.5], 'outer shadow color');
  assertArrayClose(decoded[1].color, [1, 1, 1, 0.25], 'inset shadow color');
  assert.equal(decoded[2].kind, 2, 'legacy gradient LINEAR_GRAD');
  assert.equal(decoded[2].extra[0], 90, 'legacy gradient angle');
  assert.equal(decoded[2].extra[2], 2, 'legacy gradient stop count');
  assert.equal(result.gradTable.stopCount, 2, 'legacy gradient table stops');
  assertArrayClose(gradStop(result, 0), [1, 0, 0, 1, 0, 0, 0, 0], 'legacy gradient stop 0');
  assertArrayClose(gradStop(result, 1), [0, 0, 1, 1, 1, 0, 0, 0], 'legacy gradient stop 1');
  assertArrayClose(decoded[3].borderColor, [0, 1, 0, 1], 'border color');
  assert.equal(decoded[3].borderWidth, 2, 'border width');
  freeHandle(kernel, result);
});

abiV2Test('abi-v2 parity: box shadow + text child sharing parent style row', async () => {
  const kernel = abiV2Kernel();
  const b = new SceneBuilder({ width: 200, height: 120 });
  const shadowLayers = [{ x: 3, y: 4, blur: 5, spread: 1, color: [0, 0, 0, 0.5] }];
  const shadowHandle = b.addShadow(shadowLayers);
  const parent = b.addElement({
    nodeId: 20,
    rect: [0, 0, 100, 60],
    style: { bgColor: [0.2, 0.2, 0.2, 1], shadowRef: shadowHandle },
  });
  b.addText({
    nodeId: 21,
    parent,
    shareParentStyle: true,
    rect: [5, 5, 80, 20],
    runs: [{
      text: 'Hi',
      rect: [5, 5, 40, 20],
      glyphs: [{ rect: [5, 5, 10, 20], uvs: [0, 0, 0.5, 1] }],
    }],
  });
  const doc = baseDoc();
  doc.tables.shadows = [shadowRow(shadowLayers)];
  const scene = b.buildJsScene();
  const result = runScene(scene, doc, kernel);
  assertKernelPlanIntegrity(result, 3, 'shadow + shared-style text child');

  // Paint order: parent outer shadow, parent background box, child glyph. The
  // shared style row must not duplicate the parent's shadow for the text node.
  const decoded = decodeItemRows(result.items);
  assert.deepEqual(decoded.map((item) => [item.kind, item.role, item.nodeId]), [
    [1, ROLE_SHADOW, 20],
    [1, 1, 20],
    [5, 3, 21],
  ], 'shadow + text child paint order');
  assert.deepEqual(decoded[0].extra, [5, 1, 3, 4], 'shadow extra [blur, spread, x, y]');
  assertArrayClose(decoded[0].color, [0, 0, 0, 0.5], 'shadow color');
  assertArrayClose(decoded[0].rect, [0, 0, 100, 60], 'shadow rect');
  assertArrayClose(decoded[1].color, [0.2, 0.2, 0.2, 1], 'parent background color');
  assert.deepEqual(decoded[2].rect, [5, 5, 10, 20], 'glyph rect');
  assert.deepEqual(decoded[2].glyphUvs, [0, 0, 0.5, 1], 'glyph uvs');
  assert.equal(result.textShadowCount, 0, 'box-only shadow row emits no text shadow');
  freeHandle(kernel, result);
});

// ---------------------------------------------------------------------------
// backgroundLayers parity (multi-layer gradients, color box, border, shadows)
// ---------------------------------------------------------------------------

abiV2Test('abi-v2 parity: multi-layer backgroundLayers expands bg color, layers bottom-to-top, border, inset shadow', async () => {
  const kernel = abiV2Kernel();
  const b = new SceneBuilder({ width: 300, height: 200 });
  const linearGrad = {
    kind: 'linear',
    angle: 90,
    stops: [
      { offset: 0, color: [1, 0, 0, 1] },
      { offset: 1, color: [0, 0, 1, 1] },
    ],
  };
  const radialGrad = {
    kind: 'radial',
    stops: [
      { offset: 0, color: [0, 1, 0, 1] },
      { offset: 1, color: [0, 0, 0, 1] },
    ],
  };
  b.addGradient(linearGrad);
  b.addGradient(radialGrad);
  const shadowLayers = [{ x: 2, y: 2, blur: 3, spread: 0, color: [0, 0, 0, 1], inset: true }];
  const shadowHandle = b.addShadow(shadowLayers);
  b.addElement({
    nodeId: 31,
    rect: [10, 15, 140, 90],
    style: {
      bgColor: [0.1, 0.2, 0.3, 0.6],
      borderWidths: [2, 2, 2, 2],
      borderStyle: 'solid',
      borderColor: [1, 1, 0, 1],
      radius: [8, 8, 8, 8],
      opacity: 0.75,
      bgLayersRef: 0,
      shadowRef: shadowHandle,
      backgroundLayers: [
        { type: 'gradient', gradient: linearGrad },
        { type: 'gradient', gradient: radialGrad },
      ],
    },
  });
  const doc = baseDoc();
  doc.tables.gradients = [
    linearRow(90, [stopPct(0, [1, 0, 0, 1]), stopPct(100, [0, 0, 1, 1])]),
    radialRow([stopPct(0, [0, 1, 0, 1]), stopPct(100, [0, 0, 0, 1])]),
  ];
  doc.tables.backgroundLayers = [{
    layers: [
      bgLayer({ gradientRef: 1 }),
      bgLayer({ gradientRef: 2 }),
    ],
  }];
  doc.tables.shadows = [shadowRow(shadowLayers)];
  const scene = b.buildJsScene();
  const result = runScene(scene, doc, kernel);
  assertKernelPlanIntegrity(result, 5, 'multi-layer backgroundLayers');

  // Order: background color box, radial (last listed), linear (topmost), border, inset shadow.
  const itemCount = kernel.wasm.air_render_item_count(result.handle);
  assert.equal(itemCount, 5);
  const itemsPtr = kernel.wasm.air_render_items_ptr(result.handle);
  const items = new Float32Array(kernel.wasm.memory.buffer, itemsPtr, itemCount * 72).slice();
  const row = (i) => items.subarray(i * 72, (i + 1) * 72);
  assert.equal(row(0)[0], 1);
  assert.equal(row(0)[1], 1); // background color box
  assert.equal(row(1)[0], 3); // RADIAL_GRAD
  assert.equal(row(1)[1], 4);
  assert.equal(row(1)[37], -1); // multi-layer aux handle -1
  assert.equal(row(2)[0], 2); // LINEAR_GRAD
  assert.equal(row(2)[1], 4);
  assert.equal(row(2)[37], -1);
  assert.equal(row(3)[1], 2); // border-only box
  assert.equal(row(4)[1], ROLE_SHADOW);
  assert.equal(row(4)[38], FLAG_INSET_SHADOW);

  // 140x90 default radial ellipse farthest-corner: rx = 70*sqrt(2),
  // ry = 45*sqrt(2); the linear layer carries angle 90 with its 2-stop slice.
  const decoded = decodeItemRows(result.items);
  assert.deepEqual(decoded[0].rect, [10, 15, 140, 90], 'background box rect');
  assert.deepEqual(decoded[0].radius, [8, 8, 8, 8], 'background box radius');
  assertArrayClose(decoded[0].color, [0.1, 0.2, 0.3, 0.45], 'bg color scaled by 0.75 opacity');
  assert.equal(decoded[0].opacity, 0.75, 'background box opacity');
  assertArrayClose(decoded[1].extra, [70 * Math.SQRT2, 45 * Math.SQRT2, 0, 0], 'radial geometry');
  assert.deepEqual(decoded[1].uvRect, [0, 2, 0, 0], 'radial stop slice');
  assertArrayClose(decoded[1].color, [0, 1, 0, 0.75], 'radial first stop scaled by opacity');
  assert.deepEqual(decoded[2].extra, [90, 2, 2, 0], 'linear angle + stop slice');
  assertArrayClose(decoded[2].color, [1, 0, 0, 0.75], 'linear first stop scaled by opacity');
  assertArrayClose(decoded[3].borderColor, [1, 1, 0, 0.75], 'border color scaled by opacity');
  assert.equal(decoded[3].borderWidth, 2, 'border width');
  assert.deepEqual(decoded[4].extra, [3, 0, 2, 2], 'inset shadow extra');
  assertArrayClose(decoded[4].color, [0, 0, 0, 0.75], 'inset shadow color scaled by opacity');
  assert.equal(result.gradTable.stopCount, 4, 'two layers x two stops');
  assertArrayClose(gradStop(result, 0), [0, 1, 0, 0.75, 0, 0, 0, 0], 'radial stop 0');
  assertArrayClose(gradStop(result, 1), [0, 0, 0, 0.75, 1, 0, 0, 0], 'radial stop 1');
  assertArrayClose(gradStop(result, 2), [1, 0, 0, 0.75, 0, 0, 0, 0], 'linear stop 0');
  assertArrayClose(gradStop(result, 3), [0, 0, 1, 0.75, 1, 0, 0, 0], 'linear stop 1');
  freeHandle(kernel, result);
});

abiV2Test('abi-v2 parity: single-layer backgroundLayers keeps the gradient ref aux handle', async () => {
  const kernel = abiV2Kernel();
  const b = new SceneBuilder({ width: 200, height: 120 });
  const grad = {
    kind: 'linear',
    angle: 45,
    stops: [
      { offset: 0, color: [0.5, 0.25, 0.1, 1] },
      { offset: 1, color: [0, 0, 0, 1] },
    ],
  };
  const gradHandle = b.addGradient(grad);
  b.addElement({
    nodeId: 32,
    rect: [20, 10, 100, 50],
    style: {
      gradRef: gradHandle,
      bgLayersRef: 0,
      backgroundLayers: [{ type: 'gradient', gradient: grad }],
    },
  });
  const doc = baseDoc();
  doc.tables.gradients = [
    linearRow(45, [stopPct(0, [0.5, 0.25, 0.1, 1]), stopPct(100, [0, 0, 0, 1])]),
  ];
  doc.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
  const scene = b.buildJsScene();
  const result = runScene(scene, doc, kernel);
  assertKernelPlanIntegrity(result, 1, 'single-layer backgroundLayers');

  const itemCount = kernel.wasm.air_render_item_count(result.handle);
  assert.equal(itemCount, 1);
  const itemsPtr = kernel.wasm.air_render_items_ptr(result.handle);
  const items = new Float32Array(kernel.wasm.memory.buffer, itemsPtr, 72).slice();
  assert.equal(items[0], 2); // LINEAR_GRAD
  assert.equal(items[37], gradHandle); // single-layer aux = numericHandle(style.gradRef)
  assert.equal(items[38], 0); // non-repeating layer flags

  const decoded = decodeItemRows(result.items);
  assert.deepEqual(decoded[0].rect, [20, 10, 100, 50], 'gradient item rect');
  assert.deepEqual(decoded[0].extra, [45, 0, 2, 0], 'linear angle 45 + stop slice');
  assertArrayClose(decoded[0].color, [0.5, 0.25, 0.1, 1], 'first stop color');
  assert.equal(result.gradTable.stopCount, 2, 'single gradient stop count');
  assertArrayClose(gradStop(result, 0), [0.5, 0.25, 0.1, 1, 0, 0, 0, 0], 'gradient stop 0');
  assertArrayClose(gradStop(result, 1), [0, 0, 0, 1, 1, 0, 0, 0], 'gradient stop 1');
  freeHandle(kernel, result);
});

abiV2Test('abi-v2 parity: backgroundLayers px-length stops scale like normalizeLayerGradient', async () => {
  const kernel = abiV2Kernel();

  const b = new SceneBuilder({ width: 300, height: 200 });
  const linearLengthGrad = {
    kind: 'linear',
    angle: 180,
    stops: [
      { position: null, length: { value: 10, unit: 'px' }, color: [1, 0, 0, 1] },
      { position: null, length: { value: 50, unit: 'px' }, color: [0, 0, 1, 1] },
    ],
  };
  const radialLengthGrad = {
    kind: 'radial',
    stops: [
      { position: null, length: { value: 10, unit: 'px' }, color: [0, 1, 0, 1] },
      { position: null, length: { value: 70, unit: 'px' }, color: [0, 0, 0, 1] },
    ],
  };
  const parent = b.addElement({
    nodeId: 34,
    rect: [0, 0, 100, 100],
    style: {
      bgLayersRef: 0,
      backgroundLayers: [{ type: 'gradient', gradient: linearLengthGrad }],
    },
  });
  b.addElement({
    nodeId: 35,
    parent,
    rect: [120, 0, 100, 100],
    style: {
      bgLayersRef: 1,
      backgroundLayers: [{ type: 'gradient', gradient: radialLengthGrad }],
    },
  });
  const doc = baseDoc();
  doc.tables.gradients = [
    linearRow(180, [stopPx(10, [1, 0, 0, 1]), stopPx(50, [0, 0, 1, 1])]),
    radialRow([stopPx(10, [0, 1, 0, 1]), stopPx(70, [0, 0, 0, 1])]),
  ];
  doc.tables.backgroundLayers = [
    { layers: [bgLayer({ gradientRef: 1 })] },
    { layers: [bgLayer({ gradientRef: 2 })] },
  ];
  const scene = b.buildJsScene();
  const result = runScene(scene, doc, kernel);
  assertKernelPlanIntegrity(result, 2, 'backgroundLayers px length stops');

  // 100x100 linear 180deg: line length 100 -> stops [0.1, 0.5].
  // 100x100 default radial: rx = 50*sqrt(2) -> stops [10/rx, 70/rx].
  const grad = result.gradTable;
  assert.equal(grad.stopCount, 4);
  const offset = (i) => grad.data[i * 8 + 4];
  assert.ok(Math.abs(offset(0) - 0.1) < 1e-6);
  assert.ok(Math.abs(offset(1) - 0.5) < 1e-6);
  const rx = 50 * Math.sqrt(2);
  assert.ok(Math.abs(offset(2) - 10 / rx) < 1e-6);
  assert.ok(Math.abs(offset(3) - 70 / rx) < 1e-6);

  const decoded = decodeItemRows(result.items);
  assert.equal(decoded[0].kind, 2, 'first node LINEAR_GRAD');
  assert.deepEqual(decoded[0].extra, [180, 0, 2, 0], 'linear 180deg stop slice');
  assertArrayClose(decoded[0].color, [1, 0, 0, 1], 'linear first stop color');
  assert.equal(decoded[1].kind, 3, 'second node RADIAL_GRAD');
  assert.deepEqual(decoded[1].uvRect, [2, 2, 0, 0], 'radial stop slice');
  assertArrayClose(decoded[1].extra, [rx, rx, 0, 0], 'radial geometry 50*sqrt(2)');
  assertArrayClose(decoded[1].color, [0, 1, 0, 1], 'radial first stop color');
  assertArrayClose(gradStop(result, 0), [1, 0, 0, 1, 0.1, 0, 0, 0], 'linear stop 0');
  assertArrayClose(gradStop(result, 1), [0, 0, 1, 1, 0.5, 0, 0, 0], 'linear stop 1');
  assertArrayClose(gradStop(result, 2), [0, 1, 0, 1, 10 / rx, 0, 0, 0], 'radial stop 0');
  assertArrayClose(gradStop(result, 3), [0, 0, 0, 1, 70 / rx, 0, 0, 0], 'radial stop 1');
  freeHandle(kernel, result);
});

abiV2Test('abi-v2 parity: backgroundLayers with no bg color paints layers then border-only box', async () => {
  const kernel = abiV2Kernel();
  const b = new SceneBuilder({ width: 200, height: 120 });
  const grad = {
    kind: 'linear',
    angle: 180,
    stops: [
      { offset: 0, color: [1, 1, 1, 1] },
      { offset: 1, color: [0.2, 0.2, 0.2, 1] },
    ],
  };
  b.addGradient(grad);
  b.addElement({
    nodeId: 33,
    rect: [5, 5, 60, 40],
    style: {
      borderWidths: [4, 4, 4, 4],
      borderStyle: 'dashed',
      borderColor: [1, 0, 0, 1],
      bgLayersRef: 0,
      backgroundLayers: [{ type: 'gradient', gradient: grad }],
    },
  });
  const doc = baseDoc();
  doc.tables.gradients = [
    linearRow(180, [stopPct(0, [1, 1, 1, 1]), stopPct(100, [0.2, 0.2, 0.2, 1])]),
  ];
  doc.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
  const scene = b.buildJsScene();
  const result = runScene(scene, doc, kernel);
  assertKernelPlanIntegrity(result, 2, 'layers + dashed border');

  // No background color: the gradient layer paints first, then the border-only
  // box. Dashed border carries pattern code 2 and packs into aExtra/uvRect.
  const decoded = decodeItemRows(result.items);
  assert.deepEqual(decoded.map((item) => [item.kind, item.role]), [[2, 4], [1, 2]], 'gradient then border');
  assert.deepEqual(decoded[0].rect, [5, 5, 60, 40], 'gradient rect');
  assert.deepEqual(decoded[0].extra, [180, 0, 2, 0], 'linear 180deg stop slice');
  assert.equal(decoded[0].auxHandle, -1, 'multi-layer style aux handle -1');
  assert.equal(decoded[0].uvRect, null, 'linear gradient has no uvRect');
  assertArrayClose(decoded[0].color, [1, 1, 1, 1], 'first stop color');
  assert.equal(result.gradTable.stopCount, 2, 'gradient stop count');
  assertArrayClose(gradStop(result, 0), [1, 1, 1, 1, 0, 0, 0, 0], 'gradient stop 0');
  assertArrayClose(gradStop(result, 1), [0.2, 0.2, 0.2, 1, 1, 0, 0, 0], 'gradient stop 1');
  assert.deepEqual(decoded[1].rect, [5, 5, 60, 40], 'border rect');
  assertArrayClose(decoded[1].color, [0, 0, 0, 0], 'border-only box has transparent fill');
  assertArrayClose(decoded[1].borderColor, [1, 0, 0, 1], 'dashed border color');
  assert.equal(decoded[1].borderWidth, 4, 'dashed border width');
  assert.equal(decoded[1].borderStyle, 2, 'dashed border style code');
  assert.deepEqual(decoded[1].aExtra, [4, 2, 0, 0], 'dashed pattern packed into aExtra');
  assert.deepEqual(decoded[1].uvRect, [0, 0, 0, 0], 'uniform border widths collapse uvRect');
  freeHandle(kernel, result);
});

// ---------------------------------------------------------------------------
// Negative matrix: fail-closed subcases and typed protocol errors
// ---------------------------------------------------------------------------

function elementScene(styleExtra, docMutator) {
  const b = new SceneBuilder({ width: 200, height: 120 });
  b.addElement({ nodeId: 41, rect: [10, 10, 80, 40], style: { bgColor: [0.2, 0.2, 0.2, 1], ...styleExtra } });
  const doc = baseDoc();
  if (docMutator) docMutator(doc);
  return { scene: b.buildJsScene(), doc };
}

abiV2Test('abi-v2 negatives: shadow refs fail closed on empty table, out-of-range and text layers', async () => {
  const kernel = abiV2Kernel();
  // Empty shadows table + word 109 -> feature 2
  {
    const { scene, doc } = elementScene({ shadowRef: 0 });
    const r = runScene(scene, doc, kernel);
    assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE);
    assert.equal(r.unsupportedFeature, 2);
    assert.equal(r.unsupportedNode, 41);
    freeHandle(kernel, r);
  }
  // Out-of-range ref (row 2 with one staged row) -> protocol error
  {
    const layers = [{ x: 1, y: 1, blur: 1, spread: 0, color: [0, 0, 0, 1] }];
    const b = new SceneBuilder({ width: 200, height: 120 });
    b.addElement({ nodeId: 41, rect: [10, 10, 80, 40], style: { bgColor: [0.2, 0.2, 0.2, 1] } });
    const scene = b.buildJsScene();
    scene.tables.styles[styleRowOffset(scene.tables, 0) + 109] = 2;
    const doc = baseDoc();
    doc.tables.shadows = [shadowRow(layers)];
    const r = runScene(scene, doc, kernel);
    assert.equal(r.status, STATUS_PROTOCOL_ERROR);
    assert.equal(readProtocolError(kernel, r.handle), 'shadow-ref-out-of-range');
    freeHandle(kernel, r);
  }
  // text-only shadow row resolves for elements: no box-shadow item, only the
  // background box paints.
  {
    const { scene, doc } = elementScene({ shadowRef: 0 }, (d) => {
      d.tables.shadows = [shadowRow(
        [{ x: 0, y: 0, blur: 2, spread: 0, color: [0, 0, 0, 1] }],
        { target: 2 },
      )];
    });
    const r = runScene(scene, doc, kernel);
    assert.equal(r.status, STATUS_OK);
    assert.equal(r.itemCount, 1, 'only the background box');
    freeHandle(kernel, r);
  }
  // combined box+text shadow row resolves: its box half paints a shadow item,
  // its text half rides the element's text children.
  {
    const { scene, doc } = elementScene({ shadowRef: 0 }, (d) => {
      d.tables.shadows = [shadowRow(
        [
          { x: 1, y: 1, blur: 1, spread: 0, color: [0, 0, 0, 1] },
          { x: 0, y: 0, blur: 1, spread: 0, color: [0, 0, 0, 1] },
        ],
        { target: 3, boxLayers: 1, textLayers: 1 },
      )];
    });
    const r = runScene(scene, doc, kernel);
    assert.equal(r.status, STATUS_OK);
    assert.equal(r.itemCount, 2, 'box shadow + background box');
    freeHandle(kernel, r);
  }
  // No staged side tables at all + word 109 -> feature 2
  {
    const { scene } = elementScene({ shadowRef: 0 });
    const r = runKernelTables(kernel, scene.viewport, scene.tables);
    assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE);
    assert.equal(r.unsupportedFeature, 2);
    freeHandle(kernel, r);
  }
});

abiV2Test('abi-v2/unified-core: backgroundLayers capabilities succeed and invalid refs fail closed', async () => {
  const kernel = abiV2Kernel();
  // Empty backgroundLayers table + word 114 -> feature 7
  {
    const { scene, doc } = elementScene({ bgLayersRef: 0 });
    const r = runScene(scene, doc, kernel);
    assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE);
    assert.equal(r.unsupportedFeature, 7);
    assert.equal(r.unsupportedNode, 41);
    freeHandle(kernel, r);
  }
  // Out-of-range ref -> protocol error
  {
    const b = new SceneBuilder({ width: 200, height: 120 });
    b.addElement({ nodeId: 41, rect: [10, 10, 80, 40], style: { bgColor: [0.2, 0.2, 0.2, 1] } });
    const scene = b.buildJsScene();
    scene.tables.styles[styleRowOffset(scene.tables, 0) + 114] = 2;
    const doc = baseDoc();
    doc.tables.gradients = [linearRow(90, [stopPct(0, [1, 0, 0, 1]), stopPct(100, [0, 0, 1, 1])])];
    doc.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
    const r = runScene(scene, doc, kernel);
    assert.equal(r.status, STATUS_PROTOCOL_ERROR);
    assert.equal(readProtocolError(kernel, r.handle), 'background-layers-ref-out-of-range');
    freeHandle(kernel, r);
  }
  // Unified core links abi-v6..v13, so the layer families that abi-v2 alone
  // rejected (image layer 20, conic 19, repeating 22/23, em/calc length stops 7)
  // now build successfully. Each case asserts concrete emitted results.
  const ctx = { rootFontSize: 16, maxGradientRepeatTiles: 512 };
  const runLayers = (mutate) => {
    const { scene, doc } = elementScene({ bgLayersRef: 0 }, mutate);
    return { scene, doc, result: runScene(scene, doc, kernel, ctx) };
  };
  const itemsOf = (result) => {
    const ptr = kernel.wasm.air_render_items_ptr(result.handle);
    const raw = new Float32Array(kernel.wasm.memory.buffer, ptr, result.itemCount * 72).slice();
    const rows = [];
    for (let i = 0; i < result.itemCount; i += 1) {
      const row = raw.subarray(i * 72, (i + 1) * 72);
      rows.push({ kind: row[0], role: row[1], flags: row[38], extra: Array.from(row.subarray(40, 44)) });
    }
    return rows;
  };
  const gradOffsets = (result) => Array.from(
    { length: result.gradTable.stopCount },
    (_, i) => result.gradTable.data[i * 8 + 4],
  );

  // Image layer (UST1 layer kind 3) -> background box + TEXTURE_QUAD background-image.
  {
    const b = new SceneBuilder({ width: 300, height: 200 });
    b.setStrings(['https://example.invalid/a.png']);
    b.addResource({ resourceId: 1, nodeId: -1, quadKind: 0, naturalWidth: 10, naturalHeight: 10 });
    b.addElement({
      nodeId: 41,
      rect: [10, 20, 100, 80],
      style: {
        bgColor: [0.2, 0.2, 0.2, 1],
        bgLayersRef: 0,
        backgroundLayers: [{ type: 'url', url: 'https://example.invalid/a.png' }],
      },
    });
    const scene = b.buildJsScene();
    const doc = baseDoc();
    doc.strings = ['https://example.invalid/a.png'];
    doc.tables.images = [{
      resourceId: 1,
      intrinsicWidth: 10,
      intrinsicHeight: 10,
      objectFit: 0,
      objectPositionX: unsetAxis(),
      objectPositionY: unsetAxis(),
    }];
    doc.tables.backgroundLayers = [{ layers: [bgLayer({ kind: 3, gradientRef: 0, imageRef: 1 })] }];
    const result = runKernelTables(kernel, scene.viewport, scene.tables, {
      ust1Words: encodeDoc(doc),
      resourcesWords: scene.resourcesWords,
      context: ctx,
    });
    assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
    assert.equal(result.itemCount, 2, 'background color box + background-image quad');
    const rows = itemsOf(result);
    assert.equal(rows[0].kind, 1);
    assert.equal(rows[0].role, 1); // background
    assert.equal(rows[1].kind, 4); // TEXTURE_QUAD
    assert.equal(rows[1].role, 13); // background-image
    freeHandle(kernel, result);
  }

  // Conic gradient layer (UST1 gradient kind 3) -> conic item kind 10.
  {
    const { result } = runLayers((d) => {
      d.tables.gradients = [{
        kind: 3,
        angle: len(1, 90),
        center: { x: unsetLen(), y: unsetLen() },
        end: { x: unsetLen(), y: unsetLen() },
        shape: 0,
        sizeKind: 0,
        sizeX: unsetLen(),
        sizeY: unsetLen(),
        stops: [stopPct(0, [1, 0, 0, 1]), stopPct(100, [0, 0, 1, 1])],
      }];
      d.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
    });
    assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
    assert.equal(result.itemCount, 2, 'background color box + conic gradient');
    const rows = itemsOf(result);
    assert.equal(rows[0].role, 1);
    assert.equal(rows[1].kind, 10); // CONIC_GRAD
    assert.equal(rows[1].role, 4); // gradient
    assert.equal(rows[1].extra[0], 90); // fromAngleDeg
    assert.equal(kernel.wasm.air_render_bg_conic_count(result.handle), 1, 'one conic procedural-params header');
    assert.equal(result.gradTable.stopCount, 2);
    assert.deepEqual(gradOffsets(result), [0, 1]);
    freeHandle(kernel, result);
  }

  // Repeating tiled linear layer (UST1 gradient kind 4, stops inside 0..1)
  // -> one tiled LINEAR_GRAD item per repeat tile.
  {
    const { result } = runLayers((d) => {
      d.tables.gradients = [{
        ...linearRow(90, [stopPct(25, [1, 0, 0, 1]), stopPct(75, [0, 0, 1, 1])]),
        kind: 4,
      }];
      d.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
    });
    assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
    assert.ok(result.itemCount > 2, 'background box + tiled gradient items');
    const rows = itemsOf(result);
    assert.equal(rows[0].role, 1);
    const tiles = rows.slice(1);
    assert.ok(tiles.length >= 2, 'tiled repeat emits multiple gradient items');
    for (const tile of tiles) {
      assert.equal(tile.kind, 2); // LINEAR_GRAD
      assert.equal(tile.role, 4);
      assert.equal(tile.extra[0], 90);
      assert.equal(tile.extra[2], 2, 'each tile carries its 2-stop slice');
    }
    assert.equal(result.gradTable.stopCount, tiles.length * 2);
    freeHandle(kernel, result);
  }

  // Repeating clipped linear layer (UST1 gradient kind 4, stops outside 0..1)
  // -> single clipped LINEAR_GRAD item.
  {
    const { result } = runLayers((d) => {
      d.tables.gradients = [{
        ...linearRow(90, [stopPct(-50, [1, 0, 0, 1]), stopPct(150, [0, 0, 1, 1])]),
        kind: 4,
      }];
      d.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
    });
    assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
    assert.equal(result.itemCount, 2, 'background color box + clipped repeating gradient');
    const rows = itemsOf(result);
    assert.equal(rows[1].kind, 2);
    assert.equal(rows[1].role, 4);
    assert.equal(rows[1].extra[0], 90);
    assert.equal(rows[1].extra[2], 2);
    assert.deepEqual(gradOffsets(result), [0, 1]);
    freeHandle(kernel, result);
  }

  // em length stop (unit 3) resolves against the element font size.
  {
    const { result } = runLayers((d) => {
      d.tables.gradients = [linearRow(180, [
        { offset: len(3, 2), color: [1, 0, 0, 1] },
        stopPct(100, [0, 0, 1, 1]),
      ])];
      d.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
    });
    assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
    assert.equal(result.itemCount, 2);
    const rows = itemsOf(result);
    assert.equal(rows[1].kind, 2);
    assert.equal(rows[1].extra[0], 180);
    assert.equal(rows[1].extra[2], 2);
    assert.equal(result.gradTable.stopCount, 2);
    // 2em at default 16px = 32px over the 40px line -> 0.8.
    const offsets = gradOffsets(result);
    assert.ok(Math.abs(offsets[0] - 0.8) < 1e-6, `em stop offset ${offsets[0]}`);
    assert.ok(Math.abs(offsets[1] - 1) < 1e-6, `end stop offset ${offsets[1]}`);
    freeHandle(kernel, result);
  }

  // Decomposed calc length stop (unit 8): unified core accepts the row and
  // emits the gradient item; like JS `resolveGradientLengthPx` (null for
  // calc) the stop resolves through the unresolved-offset fixup -> 0.
  {
    const { result } = runLayers((d) => {
      d.tables.gradients = [linearRow(180, [
        { offset: len(8, 50, 5), color: [1, 0, 0, 1] },
        stopPct(100, [0, 0, 1, 1]),
      ])];
      d.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
    });
    assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
    assert.equal(result.itemCount, 2);
    const rows = itemsOf(result);
    assert.equal(rows[1].kind, 2);
    assert.equal(rows[1].role, 4);
    assert.equal(rows[1].extra[0], 180);
    assert.equal(rows[1].extra[2], 2);
    assert.equal(result.gradTable.stopCount, 2);
    assert.deepEqual(gradOffsets(result), [0, 1], 'unresolved calc stop falls back to 0');
    freeHandle(kernel, result);
  }

  // Fail-closed teeth on truly invalid input: a colour layer (kind 1) is still
  // outside the kernel slice (feature 21), and an auto-keyword stop unit (7)
  // fails closed with the backgroundLayers feature code.
  {
    const { result } = runLayers((d) => {
      d.tables.backgroundLayers = [{ layers: [bgLayer({ kind: 1, gradientRef: 0 })] }];
    });
    assert.equal(result.status, STATUS_UNSUPPORTED_FEATURE, 'color layer status');
    assert.equal(result.unsupportedFeature, 21, 'color layer feature');
    assert.equal(result.unsupportedNode, 41);
    freeHandle(kernel, result);
  }
  {
    const { result } = runLayers((d) => {
      d.tables.gradients = [linearRow(180, [
        { offset: len(7, 0), color: [1, 0, 0, 1] },
        stopPct(100, [0, 0, 1, 1]),
      ])];
      d.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
    });
    assert.equal(result.status, STATUS_UNSUPPORTED_FEATURE, 'auto stop unit status');
    assert.equal(result.unsupportedFeature, 7, 'auto stop unit feature');
    assert.equal(result.unsupportedNode, 41);
    freeHandle(kernel, result);
  }
  // Malformed side-table stream: a checksum-corrupted UST1 payload is rejected
  // by air_render_set_side_tables and the build fails closed.
  {
    const b = new SceneBuilder({ width: 200, height: 120 });
    b.addElement({ nodeId: 41, rect: [10, 10, 80, 40], style: { bgColor: [0.2, 0.2, 0.2, 1], bgLayersRef: 0 } });
    const scene = b.buildJsScene();
    const doc = baseDoc();
    doc.tables.gradients = [linearRow(90, [stopPct(0, [1, 0, 0, 1]), stopPct(100, [0, 0, 1, 1])])];
    doc.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
    const words = encodeDoc(doc);
    words[words.length - 1] ^= 0x1;
    const r = runKernelTables(kernel, scene.viewport, scene.tables, { ust1Words: words });
    assert.equal(r.statuses.sideTables, STATUS_PROTOCOL_ERROR, 'corrupt UST1 rejected at staging');
    assert.notEqual(r.status, STATUS_OK, 'build fails closed without side tables');
    freeHandle(kernel, r);
  }
  // No staged side tables at all + word 114 -> feature 7
  {
    const { scene } = elementScene({ bgLayersRef: 0 });
    const r = runKernelTables(kernel, scene.viewport, scene.tables);
    assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE);
    assert.equal(r.unsupportedFeature, 7);
    freeHandle(kernel, r);
  }
});

abiV2Test('abi-v2/unified-core: filters/backdropFilters build positive state and invalid refs fail closed', async () => {
  const kernel = abiV2Kernel();
  const readItems = (result) => {
    if (result.itemCount === 0) return [];
    const ptr = kernel.wasm.air_render_items_ptr(result.handle);
    const raw = new Float32Array(kernel.wasm.memory.buffer, ptr, result.itemCount * 72).slice();
    const rows = [];
    for (let i = 0; i < result.itemCount; i += 1) {
      const row = raw.subarray(i * 72, (i + 1) * 72);
      rows.push({ kind: row[0], role: row[1], flags: row[38], extra: Array.from(row.subarray(40, 44)) });
    }
    return rows;
  };
  const FILTER_KINDS = [
    { kind: 1, value: 4, name: 'blur' },
    { kind: 2, value: 2, name: 'brightness' },
    { kind: 3, value: 2, name: 'contrast' },
    { kind: 4, value: 0.5, name: 'grayscale' },
    { kind: 5, value: 0.5, name: 'invert' },
    { kind: 6, value: 0.5, name: 'opacity' },
    { kind: 7, value: 2, name: 'saturate' },
    { kind: 8, value: 0.5, name: 'sepia' },
    { kind: 9, value: 45, name: 'hue-rotate' },
    { kind: 10, value: 0, name: 'url' },
    { kind: 11, value: 0, name: 'drop-shadow' },
  ];
  const buildFilterScene = (word, kind, value, { resourceId = 0, strings = null } = {}) => {
    const { scene, doc } = elementScene({}, (d) => {
      d.tables[word === 112 ? 'filters' : 'backdropFilters'] = [{
        steps: [{
          kind,
          value,
          resourceId,
          shadowRef: 0,
          offsetX: 2,
          offsetY: 3,
          blur: 4,
          color: [0, 0, 1, 1],
        }],
      }];
      if (strings) d.strings = strings.slice();
    });
    scene.tables.styles[styleRowOffset(scene.tables, 0) + word] = 1;
    return { scene, doc };
  };

  // Unified core links abi-v4..v13: every filter function now resolves to a
  // concrete item/state instead of failing closed with feature 16/17/18.
  for (const c of FILTER_KINDS) {
    for (const [word, table] of [[112, 'filters'], [113, 'backdropFilters']]) {
      const isFilter = word === 112;
      const { scene, doc } = buildFilterScene(word, c.kind, c.value, {
        resourceId: c.kind === 10 ? 1 : 0,
        strings: c.kind === 10 ? ['https://example.invalid/f.svg'] : null,
      });
      const r = runScene(scene, doc, kernel);
      assert.equal(r.status, STATUS_OK, `${table} kind ${c.kind} (${c.name}): status`);
      const rows = readItems(r);
      if (isFilter) {
        if (c.kind === 10) {
          // url() has no paint work in the v4 filter state -> only the bg box.
          assert.equal(r.itemCount, 1, 'url filter emits only the background box');
          assert.equal(rows[0].role, 1);
          assert.equal(r.filterStateCount, 0, 'url filter state emits no item');
        } else {
          assert.equal(r.itemCount, 2, `filters kind ${c.kind}: background box + filter composite`);
          assert.equal(rows[0].kind, 1);
          assert.equal(rows[0].role, 1);
          assert.equal(rows[1].kind, 9, `filters kind ${c.kind}: LAYER_QUAD`);
          assert.equal(rows[1].role, 7, `filters kind ${c.kind}: filter role`);
          assert.equal(r.filterStateCount, 1, `filters kind ${c.kind}: one state row`);
          assert.equal(r.filterStates[0], 1, 'state itemIndex points at the filter item');
          const blurPx = r.filterStates[3];
          const alpha = r.filterStates[4];
          if (c.kind === 1) {
            assert.equal(rows[1].extra[0], 4, 'blur filter packs blurPx into extra[0]');
            assert.equal(blurPx, 4, 'blur state blurPx');
          }
          if (c.kind === 6) {
            assert.equal(alpha, 0.5, 'opacity filter folds into filterAlpha');
            assert.equal(r.filterStepCount, 0, 'opacity consumes no colour step');
          }
          if (c.kind === 11) {
            assert.equal(r.filterFunctionCount, 1, 'drop-shadow function row');
            const fn = Array.from(r.filterFunctions.subarray(0, r.filterFunctionStride));
            assert.equal(fn[2], 11, 'function kind drop-shadow');
            assert.equal(fn[4], 2, 'drop-shadow offsetX');
            assert.equal(fn[5], 3, 'drop-shadow offsetY');
            assert.equal(fn[6], 4, 'drop-shadow blur');
          }
          if ([2, 3, 4, 5, 7, 8, 9].includes(c.kind)) {
            assert.equal(r.filterStepCount, 1, `filters kind ${c.kind}: one colour step`);
            const step = Array.from(r.filterSteps.subarray(0, r.filterStepStride));
            assert.equal(step[2], c.kind, `filters kind ${c.kind}: step kind`);
            assert.ok(Math.abs(step[3] - c.value) < 1e-6, `filters kind ${c.kind}: step value`);
          }
        }
      } else if (c.kind === 1) {
        // backdrop-filter blur -> BACKDROP_BLUR composite before the bg box.
        assert.equal(r.itemCount, 2, 'backdrop blur: composite + background box');
        assert.equal(rows[0].kind, 8, 'BACKDROP_BLUR');
        assert.equal(rows[0].role, 6, 'backdrop-blur role');
        assert.equal(rows[0].extra[0], 4, 'backdrop blur radius in extra[0]');
        assert.equal(rows[1].kind, 1);
        assert.equal(rows[1].role, 1);
      } else {
        // Non-blur backdrop steps contribute no blur radius -> only the bg box.
        assert.equal(r.itemCount, 1, `backdropFilters kind ${c.kind}: only background box`);
        assert.equal(rows[0].kind, 1);
        assert.equal(rows[0].role, 1);
      }
      freeHandle(kernel, r);
    }
  }

  // Blur-only chains build composite items (explicit positive control for
  // both words, matching the pre-migration negative control).
  for (const [word, table] of [[112, 'filters'], [113, 'backdropFilters']]) {
    const { scene, doc } = elementScene({}, (d) => {
      d.tables[table] = [{
        steps: [{
          kind: 1,
          value: 4,
          resourceId: 0,
          shadowRef: 0,
          offsetX: 0,
          offsetY: 0,
          blur: 0,
          color: [0, 0, 0, 1],
        }],
      }];
    });
    scene.tables.styles[styleRowOffset(scene.tables, 0) + word] = 1;
    const r = runScene(scene, doc, kernel);
    assert.equal(r.status, STATUS_OK, `blur word ${word} status`);
    assert.equal(r.itemCount, 2, `blur word ${word} items (background + composite)`);
    freeHandle(kernel, r);
  }

  // Fail-closed negatives on truly invalid inputs.
  // Empty filters table + word 112 -> feature 5
  {
    const { scene, doc } = elementScene({});
    scene.tables.styles[styleRowOffset(scene.tables, 0) + 112] = 1;
    const r = runScene(scene, doc, kernel);
    assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE, 'empty filters table status');
    assert.equal(r.unsupportedFeature, 5, 'empty filters table feature');
    assert.equal(r.unsupportedNode, 41);
    freeHandle(kernel, r);
  }
  // Empty backdropFilters table + word 113 -> feature 6
  {
    const { scene, doc } = elementScene({});
    scene.tables.styles[styleRowOffset(scene.tables, 0) + 113] = 1;
    const r = runScene(scene, doc, kernel);
    assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE, 'empty backdropFilters table status');
    assert.equal(r.unsupportedFeature, 6, 'empty backdropFilters table feature');
    assert.equal(r.unsupportedNode, 41);
    freeHandle(kernel, r);
  }
  // Out-of-range filter ref -> protocol error
  for (const [word, table, expectedError] of [
    [112, 'filters', 'filter-ref-out-of-range'],
    [113, 'backdropFilters', 'backdrop-filter-ref-out-of-range'],
  ]) {
    const { scene, doc } = elementScene({}, (d) => {
      d.tables[table] = [{
        steps: [{
          kind: 1,
          value: 4,
          resourceId: 0,
          shadowRef: 0,
          offsetX: 0,
          offsetY: 0,
          blur: 0,
          color: [0, 0, 0, 1],
        }],
      }];
    });
    scene.tables.styles[styleRowOffset(scene.tables, 0) + word] = 2;
    const r = runScene(scene, doc, kernel);
    assert.equal(r.status, STATUS_PROTOCOL_ERROR, `${table} out-of-range status`);
    assert.equal(readProtocolError(kernel, r.handle), expectedError, `${table} protocol error`);
    freeHandle(kernel, r);
  }
  // No staged side tables at all + words 112/113 -> features 5/6
  for (const [word, feature] of [[112, 5], [113, 6]]) {
    const { scene } = elementScene({});
    scene.tables.styles[styleRowOffset(scene.tables, 0) + word] = 1;
    const r = runKernelTables(kernel, scene.viewport, scene.tables);
    assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE, `no side tables word ${word} status`);
    assert.equal(r.unsupportedFeature, feature, `no side tables word ${word} feature`);
    freeHandle(kernel, r);
  }
  // Malformed UST1 stream (corrupted checksum) is rejected at staging and the
  // build fails closed.
  {
    const { scene, doc } = elementScene({}, (d) => {
      d.tables.filters = [{
        steps: [{
          kind: 1,
          value: 4,
          resourceId: 0,
          shadowRef: 0,
          offsetX: 0,
          offsetY: 0,
          blur: 0,
          color: [0, 0, 0, 1],
        }],
      }];
    });
    scene.tables.styles[styleRowOffset(scene.tables, 0) + 112] = 1;
    const words = encodeDoc(doc);
    words[words.length - 1] ^= 0x1;
    const r = runKernelTables(kernel, scene.viewport, scene.tables, { ust1Words: words });
    assert.equal(r.statuses.sideTables, STATUS_PROTOCOL_ERROR, 'corrupt UST1 rejected');
    assert.notEqual(r.status, STATUS_OK, 'build fails closed on corrupt UST1');
    freeHandle(kernel, r);
  }
});

abiV2Test('abi-v2 negatives: text-node own style rows ignore 114 but validate own 109 shadow rows', async () => {
  const kernel = abiV2Kernel();
  const buildTextScene = (word, value, docMutator) => {
    const b = new SceneBuilder({ width: 200, height: 120 });
    const parent = b.addElement({ nodeId: 50, rect: [0, 0, 100, 60], style: { bgColor: [0.2, 0.2, 0.2, 1] } });
    b.addText({
      nodeId: 51,
      parent,
      rect: [5, 5, 80, 20],
      runs: [{
        text: 'A',
        rect: [5, 5, 20, 20],
        glyphs: [{ rect: [5, 5, 10, 20], uvs: [0, 0, 1, 1] }],
      }],
    });
    const scene = b.buildJsScene();
    scene.tables.styles[styleRowOffset(scene.tables, 1) + word] = value;
    const doc = baseDoc();
    if (docMutator) docMutator(doc);
    return { scene, doc };
  };

  // word 114 on a text node's own style row is ignored (JS visitTextNode never reads backgroundLayers)
  {
    const { scene, doc } = buildTextScene(114, 1, (d) => {
      d.tables.gradients = [linearRow(90, [stopPct(0, [1, 0, 0, 1]), stopPct(100, [0, 0, 1, 1])])];
      d.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
    });
    const r = runScene(scene, doc, kernel);
    assert.equal(r.status, STATUS_OK);
    assert.equal(r.itemCount, 2, 'parent box + glyph');
    freeHandle(kernel, r);
  }
  // word 109 on a text node's own style row resolving a box shadow row is validated and ignored
  {
    const { scene, doc } = buildTextScene(109, 1, (d) => {
      d.tables.shadows = [shadowRow([{ x: 1, y: 1, blur: 1, spread: 0, color: [0, 0, 0, 1] }])];
    });
    const r = runScene(scene, doc, kernel);
    assert.equal(r.status, STATUS_OK);
    assert.equal(r.itemCount, 2, 'parent box + glyph (text-shadow metadata not in slice)');
    freeHandle(kernel, r);
  }
  // word 109 on a text node's own style row referencing a text shadow row
  // resolves into the text-shadow output table.
  {
    const { scene, doc } = buildTextScene(109, 1, (d) => {
      d.tables.shadows = [shadowRow(
        [{ x: 0, y: 1, blur: 2, spread: 0, color: [0, 0, 0, 1] }],
        { target: 2 },
      )];
    });
    const r = runScene(scene, doc, kernel);
    assert.equal(r.status, STATUS_OK);
    assert.equal(r.itemCount, 2, 'parent box + glyph');
    assert.equal(r.textShadowCount, 1);
    assert.deepEqual(
      Array.from(r.textShadows).map(Math.fround),
      [1, 0, 1, 2, 0, 0, 0, 1],
      'text shadow row [itemIndex, x, y, blur, r, g, b, a]',
    );
    freeHandle(kernel, r);
  }
  // word 109 on a text node with no staged side tables fails closed feature 2
  {
    const { scene } = buildTextScene(109, 1);
    const r = runKernelTables(kernel, scene.viewport, scene.tables);
    assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE);
    assert.equal(r.unsupportedFeature, 2);
    freeHandle(kernel, r);
  }
});

abiV2Test('abi-v2: shadow/backgroundLayers items stay in the identity draw map and instance packing', async () => {
  const kernel = abiV2Kernel();
  const b = new SceneBuilder({ width: 300, height: 200 });
  const grad = {
    kind: 'linear',
    angle: 90,
    stops: [
      { offset: 0, color: [1, 0, 0, 1] },
      { offset: 1, color: [0, 0, 1, 1] },
    ],
  };
  b.addGradient(grad);
  const shadowLayers = [{ x: 3, y: 4, blur: 5, spread: 1, color: [0, 0, 0, 0.5] }];
  const shadowHandle = b.addShadow(shadowLayers);
  b.addElement({
    nodeId: 60,
    rect: [30, 40, 100, 50],
    style: {
      shadowRef: shadowHandle,
      bgLayersRef: 0,
      bgColor: [0.1, 0.1, 0.1, 1],
      borderWidths: [2, 2, 2, 2],
      borderStyle: 'solid',
      borderColor: [1, 1, 1, 1],
      backgroundLayers: [{ type: 'gradient', gradient: grad }],
    },
  });
  const doc = baseDoc();
  doc.tables.gradients = [
    linearRow(90, [stopPct(0, [1, 0, 0, 1]), stopPct(100, [0, 0, 1, 1])]),
  ];
  doc.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
  doc.tables.shadows = [shadowRow(shadowLayers)];
  const scene = b.buildJsScene();
  const result = runScene(scene, doc, kernel);
  assertKernelPlanIntegrity(result, 4, 'shadow + backgroundLayers packing');

  const e = kernel.wasm;
  const itemCount = e.air_render_item_count(result.handle);
  assert.equal(itemCount, 4); // shadow, bg color box, gradient, border
  assert.equal(result.instanceCount, itemCount);
  assert.equal(result.instances.length, itemCount * INSTANCE_STRIDE_FLOATS);
  const drawCount = e.air_render_draw_item_count(result.handle);
  assert.equal(drawCount, itemCount);
  const drawMap = new Uint32Array(
    e.memory.buffer,
    e.air_render_draw_items_ptr(result.handle),
    drawCount,
  ).slice();
  assert.deepEqual(Array.from(drawMap), [0, 1, 2, 3]);
  // Shadow instance keeps kind BOX, aux handle, outer shadow flag and aExtra slots.
  const shadowInst = result.instances.subarray(0, INSTANCE_STRIDE_FLOATS);
  assert.equal(shadowInst[20], 1); // aParams.kind BOX
  assert.equal(shadowInst[22], shadowHandle); // auxHandle
  assert.equal(shadowInst[23], FLAG_OUTER_SHADOW);
  assert.deepEqual(Array.from(shadowInst.subarray(24, 28)), [5, 1, 3, 4]);

  // Plan-level ordering and field checks for the same four items.
  const decoded = decodeItemRows(result.items);
  assert.deepEqual(decoded.map((item) => [item.kind, item.role]), [
    [1, ROLE_SHADOW],
    [1, 1],
    [2, 4],
    [1, 2],
  ], 'shadow, background box, gradient, border order');
  assert.deepEqual(decoded[0].extra, [5, 1, 3, 4], 'shadow extra [blur, spread, x, y]');
  assertArrayClose(decoded[0].color, [0, 0, 0, 0.5], 'shadow color');
  assertArrayClose(decoded[1].color, [0.1, 0.1, 0.1, 1], 'background box color');
  assert.deepEqual(decoded[2].extra, [90, 0, 2, 0], 'gradient angle + stop slice');
  assertArrayClose(decoded[2].color, [1, 0, 0, 1], 'gradient first stop color');
  assert.equal(result.gradTable.stopCount, 2, 'gradient stop count');
  assertArrayClose(gradStop(result, 0), [1, 0, 0, 1, 0, 0, 0, 0], 'gradient stop 0');
  assertArrayClose(gradStop(result, 1), [0, 0, 1, 1, 1, 0, 0, 0], 'gradient stop 1');
  assertArrayClose(decoded[3].borderColor, [1, 1, 1, 1], 'border color');
  assert.equal(decoded[3].borderWidth, 2, 'border width');
  // Shadow item occupies instance 0 with the element rect; all matrices identity.
  assertArrayClose(Array.from(shadowInst.subarray(0, 4)), [30, 40, 100, 50], 'shadow instance rect');
  for (const row of decodeItemMatrixRows(result.itemMatrices)) {
    assert.deepEqual(row.matrix, [1, 0, 0, 1, 0, 0], 'identity item matrix');
    assert.deepEqual(row.origin, [0, 0], 'zero transform origin');
  }
  freeHandle(kernel, result);
});

abiV2Test('abi-v2: box shadow row with explicit node count matches JS for multi-node paint order', async () => {
  const kernel = abiV2Kernel();
  const b = new SceneBuilder({ width: 300, height: 200 });
  const shadowLayers = [
    { x: 2, y: 2, blur: 4, spread: 1, color: [0.5, 0.5, 0.5, 0.75] },
    { x: 0, y: 0, blur: 2, spread: 0, color: [1, 0, 0, 0.5], inset: true },
  ];
  const shadowHandle = b.addShadow(shadowLayers);
  const transformHandle = b.addTransform({ matrix: [1, 0, 0, 1, 5, 5] });
  const parent = b.addElement({
    nodeId: 70,
    rect: [0, 0, 200, 150],
    style: {
      bgColor: [1, 1, 1, 1],
      overflow: 'hidden',
      shadowRef: shadowHandle,
      borderWidths: [1, 1, 1, 1],
      borderStyle: 'solid',
      borderColor: [0, 0, 0, 1],
    },
  });
  b.addElement({
    nodeId: 71,
    parent,
    rect: [20, 20, 80, 60],
    style: { bgColor: [0.2, 0.4, 0.6, 1], transformRef: transformHandle },
  });
  const doc = baseDoc();
  doc.tables.shadows = [shadowRow(shadowLayers)];
  doc.tables.transforms = [{
    matrix: [1, 0, 0, 1, 5, 5],
    originX: unsetLen(),
    originY: unsetLen(),
    originZ: unsetLen(),
    translatePercentX: 0,
    translatePercentY: 0,
    translatePercentCrossX: 0,
    translatePercentCrossY: 0,
    perspective: unsetLen(),
  }];
  const scene = b.buildJsScene();
  const result = runScene(scene, doc, kernel);
  assertKernelPlanIntegrity(result, 4, 'multi-node shadow order');

  // Parent paints outer shadow, background+border box, inset shadow; the child
  // then paints inside the parent's overflow-hidden clip with its translation.
  const decoded = decodeItemRows(result.items);
  assert.deepEqual(decoded.map((item) => [item.kind, item.role, item.nodeId]), [
    [1, ROLE_SHADOW, 70],
    [1, 1, 70],
    [1, ROLE_SHADOW, 70],
    [1, 1, 71],
  ], 'multi-node paint order');
  assert.equal(decoded[0].flags, FLAG_OUTER_SHADOW, 'parent outer shadow flag');
  assert.deepEqual(decoded[0].extra, [4, 1, 2, 2], 'parent outer shadow extra');
  assertArrayClose(decoded[0].color, [0.5, 0.5, 0.5, 0.75], 'parent outer shadow color');
  assertArrayClose(decoded[1].color, [1, 1, 1, 1], 'parent background color');
  assertArrayClose(decoded[1].borderColor, [0, 0, 0, 1], 'parent border color');
  assert.equal(decoded[1].borderWidth, 1, 'parent border width');
  assert.equal(decoded[2].flags, FLAG_INSET_SHADOW, 'parent inset shadow flag');
  assert.deepEqual(decoded[2].extra, [2, 0, 0, 0], 'parent inset shadow extra');
  assertArrayClose(decoded[2].color, [1, 0, 0, 0.5], 'parent inset shadow color');
  assert.deepEqual(decoded[3].rect, [20, 20, 80, 60], 'child rect');
  assertArrayClose(decoded[3].color, [0.2, 0.4, 0.6, 1], 'child background color');
  // Parent overflow:hidden with 1px border clips the child to the padding box.
  assert.deepEqual(decoded[3].clipRect, [1, 1, 198, 148], 'child clip rect');
  assert.equal(decoded[0].clipRect, null, 'parent items unclipped');
  assert.equal(decoded[1].clipRect, null, 'parent background unclipped');
  // Only the transformed child carries the 5x5 translation matrix.
  const matrices = decodeItemMatrixRows(result.itemMatrices);
  assert.deepEqual(matrices.map((row) => row.matrix), [
    [1, 0, 0, 1, 0, 0],
    [1, 0, 0, 1, 0, 0],
    [1, 0, 0, 1, 0, 0],
    [1, 0, 0, 1, 5, 5],
  ], 'item matrices: only the child is translated');
  assert.deepEqual(matrices.map((row) => row.origin), [
    [0, 0], [0, 0], [0, 0], [0, 0],
  ], 'transform origins');
  assert.equal(result.gradTable.present, false, 'no gradients in this scene');
  freeHandle(kernel, result);
});
