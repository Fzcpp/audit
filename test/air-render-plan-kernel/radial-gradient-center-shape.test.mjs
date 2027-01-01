// M281: radial-gradient center/shape gate lift. Non-default radial centers and
// circle/ellipse shapes resolve to CSS Images 3 geometry from the UST1
// gradients row on both the legacy GRAD_REF (word 108) and backgroundLayers
// (word 114) paths.
import test from 'node:test';
import assert from 'node:assert/strict';

import { encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import {
  SceneBuilder,
  assertParity,
  decodeItemRows,
  loadKernel,
  runKernelTables,
} from './helpers.mjs';

const kernelPromise = loadKernel();

const STATUS_OK = 0;
const STATUS_UNSUPPORTED_FEATURE = 3;
const KIND_LINEAR_GRAD = 2;
const KIND_RADIAL_GRAD = 3;
const ROLE_GRADIENT = 4;

const len = (unit, value, pxTerm = 0) => ({ unit, value, pxTerm });
const unsetLen = () => len(0, 0, 0);
const unsetAxis = () => ({ kind: 0, keyword: 0, unit: 0, value: 0, pxTerm: 0 });
const stopPct = (pct, color) => ({ offset: len(2, pct), color });

const COLOR_AMBER = [1, 176 / 255, 58 / 255, 0.1];
const COLOR_TRANSPARENT = [0, 0, 0, 0];
const COLOR_RED = [1, 0, 0, 1];
const COLOR_BLUE = [0, 0, 1, 1];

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
  assertParity(scene, result, 'radial circle at 80% 24%');
  const rows = decodeItemRows(result.items);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, KIND_RADIAL_GRAD);
  assert.equal(rows[0].role, ROLE_GRADIENT);
  const expected = expectedCircle(80, 40, 80, 24);
  f32Close(rows[0].extra[0], expected.rx, 1e-3, 'circle rx');
  f32Close(rows[0].extra[1], expected.ry, 1e-3, 'circle ry');
  f32Close(rows[0].extra[2], expected.cx, 1e-3, 'circle cx');
  f32Close(rows[0].extra[3], expected.cy, 1e-3, 'circle cy');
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
  assertParity(scene, result, 'radial ellipse at 50% 34%');
  const rows = decodeItemRows(result.items);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, KIND_RADIAL_GRAD);
  const expected = expectedEllipse(80, 40, 50, 34);
  f32Close(rows[0].extra[0], expected.rx, 1e-3, 'ellipse rx');
  f32Close(rows[0].extra[1], expected.ry, 1e-3, 'ellipse ry');
  f32Close(rows[0].extra[2], expected.cx, 1e-3, 'ellipse cx');
  f32Close(rows[0].extra[3], expected.cy, 1e-3, 'ellipse cy');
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
  assertParity(scene, result, 'linear + radial ellipse at 50% 55%');
  const rows = decodeItemRows(result.items);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].kind, KIND_RADIAL_GRAD);
  assert.equal(rows[1].kind, KIND_LINEAR_GRAD);
  const expected = expectedEllipse(140, 90, 50, 55);
  f32Close(rows[0].extra[0], expected.rx, 1e-3, 'layer ellipse rx');
  f32Close(rows[0].extra[1], expected.ry, 1e-3, 'layer ellipse ry');
  f32Close(rows[0].extra[2], expected.cx, 1e-3, 'layer ellipse cx');
  f32Close(rows[0].extra[3], expected.cy, 1e-3, 'layer ellipse cy');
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
  assertParity(scene, result, 'radial px/% center + explicit size');
  const rows = decodeItemRows(result.items);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, KIND_RADIAL_GRAD);
  // Explicit sizes bypass farthest-corner: rx = 50% of 100, ry = 12px.
  f32Close(rows[0].extra[0], 50, 1e-4, 'explicit rx');
  f32Close(rows[0].extra[1], 12, 1e-4, 'explicit ry');
  // Center: 20px from left on a 100px box -> cx = -30; 34% of 80px -> cy = -12.8.
  f32Close(rows[0].extra[2], -30, 1e-4, 'px center cx');
  f32Close(rows[0].extra[3], -12.8, 1e-4, 'percent center cy');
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
  assertParity(scene, result, 'radial explicit 75% 70%');
  const rows = decodeItemRows(result.items);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, KIND_RADIAL_GRAD);
  f32Close(rows[0].extra[0], 0.75 * 120, 1e-4, 'explicit rx 75% of width');
  f32Close(rows[0].extra[1], 0.7 * 80, 1e-4, 'explicit ry 70% of height');
  f32Close(rows[0].extra[2], 0, 1e-4, 'explicit cx');
  f32Close(rows[0].extra[3], 0, 1e-4, 'explicit cy');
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
  assertParity(scene, result, 'radial explicit 120% 90% at 50% 38%');
  const rows = decodeItemRows(result.items);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, KIND_RADIAL_GRAD);
  f32Close(rows[0].extra[0], 1.2 * 120, 1e-4, 'explicit rx 120% of width');
  f32Close(rows[0].extra[1], 0.9 * 80, 1e-4, 'explicit ry 90% of height');
  f32Close(rows[0].extra[2], 0, 1e-4, 'explicit cx');
  f32Close(rows[0].extra[3], (0.38 - 0.5) * 80, 1e-4, 'explicit cy');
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
