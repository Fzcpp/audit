import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  REPO_ROOT,
  STYLE_STRIDE_U32,
  SceneBuilder,
  assertParity,
  runKernelTables,
} from './helpers.mjs';

const ABI_V2_WASM_PATH = process.env.AUDIT_RENDER_ABI_V2_WASM
  || path.join(REPO_ROOT, 'out', 'abi-v2', 'audit_render_plan_kernel.wasm');

const ABI_V2_SKIP = existsSync(ABI_V2_WASM_PATH)
  ? false
  : `abi-v2 wasm not built at ${ABI_V2_WASM_PATH} (cargo build --offline --release --target wasm32-unknown-unknown --features abi-v2 --manifest-path crates/audit-render-plan-kernel/Cargo.toml, then copy to out/abi-v2/audit_render_plan_kernel.wasm)`;

function abiV2Test(name, fn) {
  test(name, { skip: ABI_V2_SKIP }, fn);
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

function runScene(scene, doc, kernel) {
  const ust1Words = doc ? encodeDoc(doc) : undefined;
  return runKernelTables(kernel, scene.viewport, scene.tables, ust1Words ? { ust1Words } : {});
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
  assertParity(scene, result, 'box-shadow layers');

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
  assertParity(scene, result, 'legacy gradient + shadows');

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
  assertParity(scene, result, 'shadow + shared-style text child');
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
  assertParity(scene, result, 'multi-layer backgroundLayers');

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
  assertParity(scene, result, 'single-layer backgroundLayers');

  const itemCount = kernel.wasm.air_render_item_count(result.handle);
  assert.equal(itemCount, 1);
  const itemsPtr = kernel.wasm.air_render_items_ptr(result.handle);
  const items = new Float32Array(kernel.wasm.memory.buffer, itemsPtr, 72).slice();
  assert.equal(items[0], 2); // LINEAR_GRAD
  assert.equal(items[37], gradHandle); // single-layer aux = numericHandle(style.gradRef)
  assert.equal(items[38], 0); // non-repeating layer flags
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
  assertParity(scene, result, 'backgroundLayers px length stops');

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
  assertParity(scene, result, 'layers + dashed border');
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

abiV2Test('abi-v2 negatives: backgroundLayers refs fail closed on empty table, out-of-range and unsupported layers', async () => {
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
  const unsupportedDocs = [
    {
      label: 'image layer',
      feature: 20,
      doc: (d) => {
        d.tables.shadows = [shadowRow([{ x: 0, y: 0, blur: 1, spread: 0, color: [0, 0, 0, 1] }])];
        d.tables.images = [{
          resourceId: 0,
          intrinsicWidth: 10,
          intrinsicHeight: 10,
          objectFit: 0,
          objectPositionX: unsetAxis(),
          objectPositionY: unsetAxis(),
        }];
        d.tables.backgroundLayers = [{
          layers: [bgLayer({ kind: 3, gradientRef: 0, imageRef: 1 })],
        }];
      },
    },
    {
      label: 'color layer',
      feature: 21,
      doc: (d) => {
        d.tables.backgroundLayers = [{ layers: [bgLayer({ kind: 1, gradientRef: 0 })] }];
      },
    },
    {
      label: 'conic gradient layer',
      feature: 19,
      doc: (d) => {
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
      },
    },
    {
      label: 'repeating tiled linear layer',
      feature: 22,
      doc: (d) => {
        d.tables.gradients = [{
          ...linearRow(90, [stopPct(25, [1, 0, 0, 1]), stopPct(75, [0, 0, 1, 1])]),
          kind: 4,
        }];
        d.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
      },
    },
    {
      label: 'repeating clipped linear layer',
      feature: 23,
      doc: (d) => {
        d.tables.gradients = [{
          ...linearRow(90, [stopPct(-50, [1, 0, 0, 1]), stopPct(150, [0, 0, 1, 1])]),
          kind: 4,
        }];
        d.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
      },
    },
    {
      label: 'non-default radial layer',
      feature: 7,
      doc: (d) => {
        d.tables.gradients = [{
          ...radialRow([stopPct(0, [1, 0, 0, 1]), stopPct(100, [0, 0, 1, 1])], 2),
          shape: 1,
        }];
        d.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
      },
    },
    {
      label: 'em length stop',
      feature: 7,
      doc: (d) => {
        d.tables.gradients = [linearRow(180, [
          { offset: len(3, 2), color: [1, 0, 0, 1] },
          stopPct(100, [0, 0, 1, 1]),
        ])];
        d.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
      },
    },
    {
      label: 'linear calc length stop',
      feature: 7,
      doc: (d) => {
        d.tables.gradients = [linearRow(180, [
          { offset: len(8, 50), color: [1, 0, 0, 1] },
          stopPct(100, [0, 0, 1, 1]),
        ])];
        d.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
      },
    },
  ];
  for (const { label, doc: mutate, feature } of unsupportedDocs) {
    const { scene, doc } = elementScene({ bgLayersRef: 0 }, mutate);
    const r = runScene(scene, doc, kernel);
    assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE, `${label}: status`);
    assert.equal(r.unsupportedFeature, feature, `${label}: feature`);
    assert.equal(r.unsupportedNode, 41, `${label}: node`);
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

abiV2Test('abi-v2 negatives: filters/backdropFilters unsupported functions fail closed with distinct codes', async () => {
  const kernel = abiV2Kernel();
  const cases = [
    { kind: 10, value: 0, feature: 16, resourceId: 1, strings: ['https://example.invalid/f.svg'] },
    { kind: 11, value: 0, feature: 17 },
    { kind: 2, value: 2, feature: 18 },
    { kind: 3, value: 2, feature: 18 },
    { kind: 4, value: 0.5, feature: 18 },
    { kind: 5, value: 0.5, feature: 18 },
    { kind: 6, value: 0.5, feature: 18 },
    { kind: 7, value: 2, feature: 18 },
    { kind: 8, value: 0.5, feature: 18 },
    { kind: 9, value: 45, feature: 18 },
  ];
  for (const c of cases) {
    for (const [word, table] of [[112, 'filters'], [113, 'backdropFilters']]) {
      const { scene, doc } = elementScene({}, (d) => {
        const step = {
          kind: c.kind,
          value: c.value,
          resourceId: c.resourceId ?? 0,
          shadowRef: 0,
          offsetX: 2,
          offsetY: 3,
          blur: 4,
          color: [0, 0, 1, 1],
        };
        d.tables[table] = [{ steps: [step] }];
        if (c.strings) d.strings = c.strings.slice();
      });
      scene.tables.styles[styleRowOffset(scene.tables, 0) + word] = 1;
      const r = runScene(scene, doc, kernel);
      assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE, `kind ${c.kind} word ${word} status`);
      assert.equal(r.unsupportedFeature, c.feature, `kind ${c.kind} word ${word} feature`);
      assert.equal(r.unsupportedNode, 41, `kind ${c.kind} word ${word} node`);
      freeHandle(kernel, r);
    }
  }
  // Blur-only chains now build successfully with composite items (negative
  // control for the matrix above).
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
  assertParity(scene, result, 'shadow + backgroundLayers packing');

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
  assertParity(scene, result, 'multi-node shadow order');
  freeHandle(kernel, result);
});
