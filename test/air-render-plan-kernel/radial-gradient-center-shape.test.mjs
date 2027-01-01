// M281: radial-gradient center/shape gate lift. Non-default radial centers and
// circle/ellipse shapes resolve to CSS Images 3 geometry from the UST1
// gradients row on both the legacy GRAD_REF (word 108) and backgroundLayers
// (word 114) paths.
import test from 'node:test';
import assert from 'node:assert/strict';

import { encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  ITEM_STRIDE_FLOATS,
  SceneBuilder,
  decodeItemRows,
  fround,
  loadKernel,
  runKernelTables,
} from './helpers.mjs';

const kernelPromise = loadKernel();

const STATUS_OK = 0;
const STATUS_UNSUPPORTED_FEATURE = 3;
const KIND_LINEAR_GRAD = 2;
const KIND_RADIAL_GRAD = 3;
const ROLE_GRADIENT = 4;
const GRAD_TABLE_INITIAL_TEXELS = 16;
const GRAD_TABLE_INITIAL_FLOATS = GRAD_TABLE_INITIAL_TEXELS * 4;
const MATRIX_IDENTITY = [1, 0, 0, 1, 0, 0, 0, 0];

const len = (unit, value, pxTerm = 0) => ({ unit, value, pxTerm });
const unsetLen = () => len(0, 0, 0);
const unsetAxis = () => ({ kind: 0, keyword: 0, unit: 0, value: 0, pxTerm: 0 });
const stopPct = (pct, color) => ({ offset: len(2, pct), color });

const COLOR_AMBER = [1, 176 / 255, 58 / 255, 0.1];
const COLOR_TRANSPARENT = [0, 0, 0, 0];
const COLOR_RED = [1, 0, 0, 1];
const COLOR_BLUE = [0, 0, 1, 1];
const AMBER_F32 = COLOR_AMBER.map((v) => fround(v));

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

function radialRow(stops, overrides = {}) {
  return {
    kind: 2,
    angle: unsetLen(),
    center: { x: len(2, 50), y: len(2, 50) },
    end: { x: unsetLen(), y: unsetLen() },
    shape: 2,
    sizeKind: 4,
    sizeX: unsetLen(),
    sizeY: unsetLen(),
    stops,
    ...overrides,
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

function freeHandle(kernel, result) {
  kernel.wasm.air_render_session_free(result.handle);
}

function f32Close(actual, expected, eps = 1e-3, label = '') {
  assert.ok(Number.isFinite(actual), `${label}: non-finite ${actual}`);
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${label}: got ${actual} expected ${expected}`,
  );
}

function boxAxis(w, h, cxPct, cyPct) {
  const cx = (cxPct / 100) * w - w / 2;
  const cy = (cyPct / 100) * h - h / 2;
  const dxLeft = Math.max(0, w / 2 + cx);
  const dxRight = Math.max(0, w / 2 - cx);
  const dyTop = Math.max(0, h / 2 + cy);
  const dyBottom = Math.max(0, h / 2 - cy);
  return { cx, cy, dxLeft, dxRight, dyTop, dyBottom };
}

// CSS Images 3 radial ending-shape math (circle / ellipse, farthest-corner).
function expectedCircle(w, h, cxPct, cyPct) {
  const { cx, cy, dxLeft, dxRight, dyTop, dyBottom } = boxAxis(w, h, cxPct, cyPct);
  const r = Math.max(
    Math.hypot(dxLeft, dyTop),
    Math.hypot(dxLeft, dyBottom),
    Math.hypot(dxRight, dyTop),
    Math.hypot(dxRight, dyBottom),
  );
  return { rx: r, ry: r, cx, cy };
}

function expectedEllipse(w, h, cxPct, cyPct) {
  const { cx, cy, dxLeft, dxRight, dyTop, dyBottom } = boxAxis(w, h, cxPct, cyPct);
  const baseRx = Math.max(dxLeft, dxRight);
  const baseRy = Math.max(dyTop, dyBottom);
  const sRx = baseRx > 0 ? baseRx : 1;
  const sRy = baseRy > 0 ? baseRy : 1;
  const k = Math.max(
    Math.hypot(dxLeft / sRx, dyTop / sRy),
    Math.hypot(dxLeft / sRx, dyBottom / sRy),
    Math.hypot(dxRight / sRx, dyTop / sRy),
    Math.hypot(dxRight / sRx, dyBottom / sRy),
  );
  return { rx: baseRx * k, ry: baseRy * k, cx, cy };
}

function instanceRow(result, index) {
  const base = index * INSTANCE_STRIDE_FLOATS;
  return Array.from(result.instances.slice(base, base + INSTANCE_STRIDE_FLOATS));
}

function assertPlanShape(result, { label, itemCount, batches, ranges }) {
  assert.equal(result.status, STATUS_OK, `${label}: status`);
  assert.equal(result.planVersion, 1, `${label}: plan version`);
  assert.equal(result.itemCount, itemCount, `${label}: item count`);
  assert.equal(result.instanceCount, itemCount, `${label}: instance count`);
  assert.equal(result.batchCount, batches.length / 8, `${label}: batch count`);
  assert.equal(result.items.length, itemCount * ITEM_STRIDE_FLOATS, `${label}: item table length`);
  assert.equal(result.itemMatrices.length, itemCount * 8, `${label}: item matrix table length`);
  assert.equal(result.itemInstanceRanges.length, itemCount * 2, `${label}: range table length`);
  assert.deepEqual(
    Array.from(result.itemMatrices),
    Array.from({ length: itemCount }, () => MATRIX_IDENTITY).flat(),
    `${label}: identity item matrices`,
  );
  assert.deepEqual(Array.from(result.itemInstanceRanges), ranges, `${label}: item instance ranges`);
  assert.deepEqual(Array.from(result.batches), batches, `${label}: batches`);
}

// The uGradTable stores 2 texels / 8 floats per stop as
// [r, g, b, a, offset, 0, 0, 0] over the initial 16-texel capacity.
function assertKernelGradTable(result, stops, label) {
  const g = result.gradTable;
  assert.equal(g.present, true, `${label}: grad table present`);
  assert.equal(g.version, 1, `${label}: grad table version`);
  assert.equal(g.width, GRAD_TABLE_INITIAL_TEXELS, `${label}: grad table initial width`);
  assert.equal(g.len, GRAD_TABLE_INITIAL_FLOATS, `${label}: grad table float length`);
  assert.equal(g.len, g.width * 4, `${label}: width * 4 == len`);
  assert.equal(g.stopCount, stops.length, `${label}: grad table stopCount`);
  assert.equal(g.usedTexels, stops.length * 2, `${label}: grad table usedTexels`);
  assert.equal(g.usedTexels, g.stopCount * 2, `${label}: stopCount * 2 == usedTexels`);
  const expected = new Array(GRAD_TABLE_INITIAL_FLOATS).fill(0);
  for (let i = 0; i < stops.length; i += 1) {
    const { offset, color } = stops[i];
    const base = i * 8;
    expected[base] = fround(color[0]);
    expected[base + 1] = fround(color[1]);
    expected[base + 2] = fround(color[2]);
    expected[base + 3] = fround(color[3]);
    expected[base + 4] = fround(offset);
  }
  assert.deepEqual(Array.from(g.data), expected, `${label}: grad table data`);
}

function assertRadialInstance(result, index, row, label) {
  const inst = instanceRow(result, index);
  assert.deepEqual(inst.slice(0, 4), row.rect, `${label}: instance ${index} rect`);
  assert.deepEqual(inst.slice(16, 20), row.color, `${label}: instance ${index} color`);
  assert.equal(inst[20], row.kind, `${label}: instance ${index} kind`);
  assert.equal(inst[22], row.auxHandle, `${label}: instance ${index} aux`);
  assert.equal(inst[23], row.flags, `${label}: instance ${index} flags`);
  assert.deepEqual(inst.slice(24, 28), row.extra, `${label}: instance ${index} radial geometry`);
  assert.deepEqual(inst.slice(36, 40), row.uvRect, `${label}: instance ${index} grad table slice`);
}

test('radial center/shape: circle at 80% 24% resolves farthest-corner geometry (legacy GRAD_REF)', async () => {
  const kernel = await kernelPromise;
  const b = new SceneBuilder({ width: 300, height: 200 });
  const grad = {
    kind: 'radial',
    descriptor: 'circle at 80% 24%',
    stops: [
      { offset: 0, color: COLOR_AMBER },
      { offset: 0.4, color: COLOR_TRANSPARENT },
    ],
  };
  const gradHandle = b.addGradient(grad);
  b.addElement({
    nodeId: 71,
    rect: [10, 10, 80, 40],
    style: { gradRef: gradHandle },
  });
  const scene = b.buildJsScene();
  const doc = baseDoc();
  doc.tables.gradients = [radialRow(
    [stopPct(0, COLOR_AMBER), stopPct(40, COLOR_TRANSPARENT)],
    { center: { x: len(2, 80), y: len(2, 24) }, shape: 1 },
  )];
  const result = runKernelTables(kernel, scene.viewport, scene.tables, {
    ust1Words: encodeDoc(doc),
  });
  assert.equal(
    result.status,
    STATUS_OK,
    `status (feature=${result.unsupportedFeature}, node=${result.unsupportedNode}, error=${result.protocolError})`,
  );
  assertPlanShape(result, {
    label: 'radial circle at 80% 24%',
    itemCount: 1,
    batches: [0, 1, KIND_RADIAL_GRAD, 0, 1, 0, 0, 176],
    ranges: [0, 1],
  });
  assertKernelGradTable(result, [
    { offset: 0, color: COLOR_AMBER },
    { offset: 0.4, color: COLOR_TRANSPARENT },
  ], 'radial circle at 80% 24%');
  const rows = decodeItemRows(result.items);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, KIND_RADIAL_GRAD);
  assert.equal(rows[0].role, ROLE_GRADIENT);
  assert.equal(rows[0].nodeId, 71);
  assert.deepEqual(rows[0].rect, [10, 10, 80, 40]);
  assert.equal(rows[0].auxHandle, 0);
  assert.deepEqual(rows[0].color, AMBER_F32);
  assert.deepEqual(rows[0].uvRect, [0, 2, 0, 0]);
  assert.deepEqual(rows[0].radius, [0, 0, 0, 0]);
  const expected = expectedCircle(80, 40, 80, 24);
  f32Close(rows[0].extra[0], expected.rx, 1e-3, 'circle rx');
  f32Close(rows[0].extra[1], expected.ry, 1e-3, 'circle ry');
  f32Close(rows[0].extra[2], expected.cx, 1e-3, 'circle cx');
  f32Close(rows[0].extra[3], expected.cy, 1e-3, 'circle cy');
  assertRadialInstance(result, 0, rows[0], 'radial circle at 80% 24%');
  freeHandle(kernel, result);
});

test('radial center/shape: ellipse at 50% 34% resolves non-default vertical center (legacy GRAD_REF)', async () => {
  const kernel = await kernelPromise;
  const b = new SceneBuilder({ width: 300, height: 200 });
  const grad = {
    kind: 'radial',
    descriptor: 'ellipse at 50% 34%',
    stops: [
      { offset: 0, color: COLOR_RED },
      { offset: 1, color: COLOR_BLUE },
    ],
  };
  const gradHandle = b.addGradient(grad);
  b.addElement({
    nodeId: 72,
    rect: [10, 10, 80, 40],
    style: { gradRef: gradHandle },
  });
  const scene = b.buildJsScene();
  const doc = baseDoc();
  doc.tables.gradients = [radialRow(
    [stopPct(0, COLOR_RED), stopPct(100, COLOR_BLUE)],
    { center: { x: len(2, 50), y: len(2, 34) }, shape: 2 },
  )];
  const result = runKernelTables(kernel, scene.viewport, scene.tables, {
    ust1Words: encodeDoc(doc),
  });
  assert.equal(
    result.status,
    STATUS_OK,
    `status (feature=${result.unsupportedFeature}, node=${result.unsupportedNode}, error=${result.protocolError})`,
  );
  assertPlanShape(result, {
    label: 'radial ellipse at 50% 34%',
    itemCount: 1,
    batches: [0, 1, KIND_RADIAL_GRAD, 0, 1, 0, 0, 176],
    ranges: [0, 1],
  });
  assertKernelGradTable(result, [
    { offset: 0, color: COLOR_RED },
    { offset: 1, color: COLOR_BLUE },
  ], 'radial ellipse at 50% 34%');
  const rows = decodeItemRows(result.items);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, KIND_RADIAL_GRAD);
  assert.equal(rows[0].role, ROLE_GRADIENT);
  assert.equal(rows[0].nodeId, 72);
  assert.deepEqual(rows[0].rect, [10, 10, 80, 40]);
  assert.equal(rows[0].auxHandle, 0);
  assert.deepEqual(rows[0].color, [1, 0, 0, 1]);
  assert.deepEqual(rows[0].uvRect, [0, 2, 0, 0]);
  const expected = expectedEllipse(80, 40, 50, 34);
  f32Close(rows[0].extra[0], expected.rx, 1e-3, 'ellipse rx');
  f32Close(rows[0].extra[1], expected.ry, 1e-3, 'ellipse ry');
  f32Close(rows[0].extra[2], expected.cx, 1e-3, 'ellipse cx');
  f32Close(rows[0].extra[3], expected.cy, 1e-3, 'ellipse cy');
  assertRadialInstance(result, 0, rows[0], 'radial ellipse at 50% 34%');
  freeHandle(kernel, result);
});

test('radial center/shape: ellipse at 50% 55% inside 2-layer linear+radial background', async () => {
  const kernel = await kernelPromise;
  const b = new SceneBuilder({ width: 300, height: 200 });
  const linearGrad = {
    kind: 'linear',
    angle: 90,
    stops: [
      { offset: 0, color: COLOR_RED },
      { offset: 1, color: COLOR_BLUE },
    ],
  };
  const radialGrad = {
    kind: 'radial',
    descriptor: 'ellipse at 50% 55%',
    stops: [
      { offset: 0, color: COLOR_AMBER },
      { offset: 1, color: COLOR_TRANSPARENT },
    ],
  };
  b.addGradient(linearGrad);
  b.addGradient(radialGrad);
  b.addElement({
    nodeId: 73,
    rect: [20, 10, 140, 90],
    style: {
      bgLayersRef: 0,
      backgroundLayers: [
        { type: 'gradient', gradient: linearGrad },
        { type: 'gradient', gradient: radialGrad },
      ],
    },
  });
  const scene = b.buildJsScene();
  const doc = baseDoc();
  doc.tables.gradients = [
    linearRow(90, [stopPct(0, COLOR_RED), stopPct(100, COLOR_BLUE)]),
    radialRow(
      [stopPct(0, COLOR_AMBER), stopPct(100, COLOR_TRANSPARENT)],
      { center: { x: len(2, 50), y: len(2, 55) }, shape: 2 },
    ),
  ];
  doc.tables.backgroundLayers = [{
    layers: [bgLayer({ gradientRef: 1 }), bgLayer({ gradientRef: 2 })],
  }];
  const result = runKernelTables(kernel, scene.viewport, scene.tables, {
    ust1Words: encodeDoc(doc),
  });
  assert.equal(
    result.status,
    STATUS_OK,
    `status (feature=${result.unsupportedFeature}, node=${result.unsupportedNode}, error=${result.protocolError})`,
  );
  assertPlanShape(result, {
    label: 'linear + radial ellipse at 50% 55%',
    itemCount: 2,
    batches: [0, 2, 0xFFFFFFFF, 0, 1, 0, 0, 352],
    ranges: [0, 1, 1, 1],
  });
  // Background layers emit back-to-front: the radial layer (index 1) is item 0
  // and interns its stops first, the linear layer is item 1 at stopBase 2.
  assertKernelGradTable(result, [
    { offset: 0, color: COLOR_AMBER },
    { offset: 1, color: COLOR_TRANSPARENT },
    { offset: 0, color: COLOR_RED },
    { offset: 1, color: COLOR_BLUE },
  ], 'linear + radial ellipse at 50% 55%');
  const rows = decodeItemRows(result.items);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].kind, KIND_RADIAL_GRAD);
  assert.equal(rows[1].kind, KIND_LINEAR_GRAD);
  assert.equal(rows[0].role, ROLE_GRADIENT);
  assert.equal(rows[1].role, ROLE_GRADIENT);
  assert.deepEqual(rows.map((row) => row.nodeId), [73, 73]);
  assert.deepEqual(rows.map((row) => row.rect), [
    [20, 10, 140, 90],
    [20, 10, 140, 90],
  ]);
  assert.deepEqual(rows[0].color, AMBER_F32);
  assert.deepEqual(rows[1].color, [1, 0, 0, 1]);
  assert.equal(rows[0].auxHandle, -1);
  assert.equal(rows[1].auxHandle, -1);
  assert.deepEqual(rows[0].uvRect, [0, 2, 0, 0]);
  assert.equal(rows[1].uvRect, null);
  assert.deepEqual(rows[1].extra, [90, 2, 2, 0]);
  const expected = expectedEllipse(140, 90, 50, 55);
  f32Close(rows[0].extra[0], expected.rx, 1e-3, 'layer ellipse rx');
  f32Close(rows[0].extra[1], expected.ry, 1e-3, 'layer ellipse ry');
  f32Close(rows[0].extra[2], expected.cx, 1e-3, 'layer ellipse cx');
  f32Close(rows[0].extra[3], expected.cy, 1e-3, 'layer ellipse cy');
  assertRadialInstance(result, 0, rows[0], 'linear + radial ellipse at 50% 55%');
  const linearInst = instanceRow(result, 1);
  assert.deepEqual(linearInst.slice(0, 4), [20, 10, 140, 90]);
  assert.deepEqual(linearInst.slice(16, 20), [1, 0, 0, 1]);
  assert.equal(linearInst[20], KIND_LINEAR_GRAD);
  assert.equal(linearInst[22], -1);
  assert.equal(linearInst[23], 0);
  assert.deepEqual(linearInst.slice(24, 28), [90, 2, 2, 0]);
  freeHandle(kernel, result);
});

test('radial center/shape: px/% centers and explicit size kind resolve exact radii', async () => {
  const kernel = await kernelPromise;
  const b = new SceneBuilder({ width: 300, height: 200 });
  const grad = {
    kind: 'radial',
    descriptor: 'ellipse 50% 12px at 20px 34%',
    stops: [
      { offset: 0, color: COLOR_AMBER },
      { offset: 1, color: COLOR_TRANSPARENT },
    ],
  };
  const gradHandle = b.addGradient(grad);
  b.addElement({
    nodeId: 74,
    rect: [0, 0, 100, 80],
    style: { gradRef: gradHandle },
  });
  const scene = b.buildJsScene();
  const doc = baseDoc();
  doc.tables.gradients = [radialRow(
    [stopPct(0, COLOR_AMBER), stopPct(100, COLOR_TRANSPARENT)],
    {
      center: { x: len(1, 20), y: len(2, 34) },
      shape: 2,
      sizeKind: 5,
      sizeX: len(2, 50),
      sizeY: len(1, 12),
    },
  )];
  const result = runKernelTables(kernel, scene.viewport, scene.tables, {
    ust1Words: encodeDoc(doc),
  });
  assert.equal(
    result.status,
    STATUS_OK,
    `status (feature=${result.unsupportedFeature}, node=${result.unsupportedNode}, error=${result.protocolError})`,
  );
  assertPlanShape(result, {
    label: 'radial px/% center + explicit size',
    itemCount: 1,
    batches: [0, 1, KIND_RADIAL_GRAD, 0, 1, 0, 0, 176],
    ranges: [0, 1],
  });
  assertKernelGradTable(result, [
    { offset: 0, color: COLOR_AMBER },
    { offset: 1, color: COLOR_TRANSPARENT },
  ], 'radial px/% center + explicit size');
  const rows = decodeItemRows(result.items);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, KIND_RADIAL_GRAD);
  assert.equal(rows[0].role, ROLE_GRADIENT);
  assert.equal(rows[0].nodeId, 74);
  assert.deepEqual(rows[0].rect, [0, 0, 100, 80]);
  assert.equal(rows[0].auxHandle, 0);
  assert.deepEqual(rows[0].color, AMBER_F32);
  assert.deepEqual(rows[0].uvRect, [0, 2, 0, 0]);
  // Explicit sizes bypass farthest-corner: rx = 50% of 100, ry = 12px.
  f32Close(rows[0].extra[0], 50, 1e-4, 'explicit rx');
  f32Close(rows[0].extra[1], 12, 1e-4, 'explicit ry');
  // Center: 20px from left on a 100px box -> cx = -30; 34% of 80px -> cy = -12.8.
  f32Close(rows[0].extra[2], -30, 1e-4, 'px center cx');
  f32Close(rows[0].extra[3], -12.8, 1e-4, 'percent center cy');
  assertRadialInstance(result, 0, rows[0], 'radial px/% center + explicit size');
  freeHandle(kernel, result);
});

test('radial center/shape: explicit percent sizes 75% 70% resolve box-relative radii', async () => {
  const kernel = await kernelPromise;
  const b = new SceneBuilder({ width: 300, height: 200 });
  const grad = {
    kind: 'radial',
    descriptor: 'ellipse 75% 70% at 50% 50%',
    stops: [
      { offset: 0, color: COLOR_AMBER },
      { offset: 1, color: COLOR_TRANSPARENT },
    ],
  };
  const gradHandle = b.addGradient(grad);
  b.addElement({
    nodeId: 76,
    rect: [0, 0, 120, 80],
    style: { gradRef: gradHandle },
  });
  const scene = b.buildJsScene();
  const doc = baseDoc();
  doc.tables.gradients = [radialRow(
    [stopPct(0, COLOR_AMBER), stopPct(100, COLOR_TRANSPARENT)],
    {
      center: { x: len(2, 50), y: len(2, 50) },
      shape: 2,
      sizeKind: 5,
      sizeX: len(2, 75),
      sizeY: len(2, 70),
    },
  )];
  const result = runKernelTables(kernel, scene.viewport, scene.tables, {
    ust1Words: encodeDoc(doc),
  });
  assert.equal(
    result.status,
    STATUS_OK,
    `status (feature=${result.unsupportedFeature}, node=${result.unsupportedNode}, error=${result.protocolError})`,
  );
  assertPlanShape(result, {
    label: 'radial explicit 75% 70%',
    itemCount: 1,
    batches: [0, 1, KIND_RADIAL_GRAD, 0, 1, 0, 0, 176],
    ranges: [0, 1],
  });
  assertKernelGradTable(result, [
    { offset: 0, color: COLOR_AMBER },
    { offset: 1, color: COLOR_TRANSPARENT },
  ], 'radial explicit 75% 70%');
  const rows = decodeItemRows(result.items);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, KIND_RADIAL_GRAD);
  assert.equal(rows[0].role, ROLE_GRADIENT);
  assert.equal(rows[0].nodeId, 76);
  assert.deepEqual(rows[0].rect, [0, 0, 120, 80]);
  assert.equal(rows[0].auxHandle, 0);
  assert.deepEqual(rows[0].color, AMBER_F32);
  assert.deepEqual(rows[0].uvRect, [0, 2, 0, 0]);
  f32Close(rows[0].extra[0], 0.75 * 120, 1e-4, 'explicit rx 75% of width');
  f32Close(rows[0].extra[1], 0.7 * 80, 1e-4, 'explicit ry 70% of height');
  f32Close(rows[0].extra[2], 0, 1e-4, 'explicit cx');
  f32Close(rows[0].extra[3], 0, 1e-4, 'explicit cy');
  assertRadialInstance(result, 0, rows[0], 'radial explicit 75% 70%');
  freeHandle(kernel, result);
});

test('radial center/shape: explicit 120% 90% sizes at 50% 38% resolve box-relative radii', async () => {
  const kernel = await kernelPromise;
  const b = new SceneBuilder({ width: 300, height: 200 });
  const grad = {
    kind: 'radial',
    descriptor: 'ellipse 120% 90% at 50% 38%',
    stops: [
      { offset: 0, color: COLOR_AMBER },
      { offset: 1, color: COLOR_TRANSPARENT },
    ],
  };
  const gradHandle = b.addGradient(grad);
  b.addElement({
    nodeId: 77,
    rect: [0, 0, 120, 80],
    style: { gradRef: gradHandle },
  });
  const scene = b.buildJsScene();
  const doc = baseDoc();
  doc.tables.gradients = [radialRow(
    [stopPct(0, COLOR_AMBER), stopPct(100, COLOR_TRANSPARENT)],
    {
      center: { x: len(2, 50), y: len(2, 38) },
      shape: 2,
      sizeKind: 5,
      sizeX: len(2, 120),
      sizeY: len(2, 90),
    },
  )];
  const result = runKernelTables(kernel, scene.viewport, scene.tables, {
    ust1Words: encodeDoc(doc),
  });
  assert.equal(
    result.status,
    STATUS_OK,
    `status (feature=${result.unsupportedFeature}, node=${result.unsupportedNode}, error=${result.protocolError})`,
  );
  assertPlanShape(result, {
    label: 'radial explicit 120% 90% at 50% 38%',
    itemCount: 1,
    batches: [0, 1, KIND_RADIAL_GRAD, 0, 1, 0, 0, 176],
    ranges: [0, 1],
  });
  assertKernelGradTable(result, [
    { offset: 0, color: COLOR_AMBER },
    { offset: 1, color: COLOR_TRANSPARENT },
  ], 'radial explicit 120% 90% at 50% 38%');
  const rows = decodeItemRows(result.items);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, KIND_RADIAL_GRAD);
  assert.equal(rows[0].role, ROLE_GRADIENT);
  assert.equal(rows[0].nodeId, 77);
  assert.deepEqual(rows[0].rect, [0, 0, 120, 80]);
  assert.equal(rows[0].auxHandle, 0);
  assert.deepEqual(rows[0].color, AMBER_F32);
  assert.deepEqual(rows[0].uvRect, [0, 2, 0, 0]);
  f32Close(rows[0].extra[0], 1.2 * 120, 1e-4, 'explicit rx 120% of width');
  f32Close(rows[0].extra[1], 0.9 * 80, 1e-4, 'explicit ry 90% of height');
  f32Close(rows[0].extra[2], 0, 1e-4, 'explicit cx');
  f32Close(rows[0].extra[3], (0.38 - 0.5) * 80, 1e-4, 'explicit cy');
  assertRadialInstance(result, 0, rows[0], 'radial explicit 120% 90% at 50% 38%');
  freeHandle(kernel, result);
});

test('radial center/shape: unsupported center/size units stay fail-closed feature 7', async () => {
  const kernel = await kernelPromise;
  const cases = [
    {
      label: 'em center unit',
      row: radialRow(
        [stopPct(0, COLOR_RED), stopPct(100, COLOR_BLUE)],
        { center: { x: len(3, 2), y: len(2, 50) }, shape: 1 },
      ),
    },
    {
      label: 'em explicit size unit',
      row: radialRow(
        [stopPct(0, COLOR_RED), stopPct(100, COLOR_BLUE)],
        {
          center: { x: len(2, 50), y: len(2, 50) },
          shape: 2,
          sizeKind: 5,
          sizeX: len(3, 4),
          sizeY: unsetLen(),
        },
      ),
    },
  ];
  for (const { label, row } of cases) {
    const b = new SceneBuilder({ width: 200, height: 120 });
    b.addElement({ nodeId: 75, rect: [10, 10, 80, 40], style: { bgLayersRef: 0 } });
    const scene = b.buildJsScene();
    const doc = baseDoc();
    doc.tables.gradients = [row];
    doc.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
    const result = runKernelTables(kernel, scene.viewport, scene.tables, {
      ust1Words: encodeDoc(doc),
    });
    assert.equal(result.status, STATUS_UNSUPPORTED_FEATURE, `${label}: status`);
    assert.equal(result.unsupportedFeature, 7, `${label}: feature`);
    assert.equal(result.unsupportedNode, 75, `${label}: node`);
    freeHandle(kernel, result);
  }
});
