import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import { createDrawRenderPlan } from '../air-runtime/oracle/render-plan-oracle.mjs';
import {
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
const STATUS_UNSUPPORTED_FEATURE = 3;

const ROLE_BACKGROUND = 1;
const ROLE_SHADOW = 5;
const ROLE_BACKDROP_BLUR = 6;
const ROLE_FILTER = 7;
const KIND_LINEAR_GRAD = 2;
const KIND_BACKDROP_BLUR = 8;
const KIND_LAYER_QUAD = 9;
const FLAG_GRADIENT_REPEAT = 8;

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

const stopPct = (pct, color) => ({ offset: len(2, pct), color });

function linearRow(angleDeg, stops, kind = 1) {
  return {
    kind,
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
      spread: layer.spread ?? 0,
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

function filterStep(overrides) {
  return {
    kind: 1,
    value: 0,
    resourceId: 0,
    shadowRef: 0,
    offsetX: 0,
    offsetY: 0,
    blur: 0,
    color: [0, 0, 0, 1],
    ...overrides,
  };
}

function textExtrasRow(overrides = {}) {
  return {
    hasTextStroke: false,
    textStrokeWidth: 0,
    textStrokeColor: [0, 0, 0, 0],
    hasTextFillColor: false,
    textFillColor: [0, 0, 0, 0],
    fontVariantNumericMask: 0,
    fontFamilyId: 0,
    fontStyle: 0,
    whiteSpace: 0,
    wordBreak: 0,
    overflowWrap: 0,
    flexBasisKind: 0,
    flexBasisValue: 0,
    flexBasisPxTerm: 0,
    fontChainId: 0,
    ...overrides,
  };
}

function styleRowOffset(tables, styleRowIndex) {
  return styleRowIndex * STYLE_STRIDE_U32;
}

function freeHandle(kernel, result) {
  kernel.wasm.air_render_session_free(result.handle);
}

function projectJsTextShadows(plan) {
  const rows = [];
  plan.items.forEach((item, itemIndex) => {
    if (!Array.isArray(item.textShadow)) return;
    for (const layer of item.textShadow) {
      rows.push(
        itemIndex,
        layer.x,
        layer.y,
        layer.blur,
        layer.color[0],
        layer.color[1],
        layer.color[2],
        layer.color[3],
      );
    }
  });
  return rows.map((v) => {
    const f = Math.fround(v);
    return f === 0 ? 0 : f;
  });
}

function assertTextShadowParity(result, plan, label) {
  assert.deepEqual(
    Array.from(result.textShadows),
    projectJsTextShadows(plan),
    `${label}: text-shadow table parity`,
  );
  assert.equal(
    result.textShadowCount * 8,
    result.textShadows.length,
    `${label}: text-shadow table length`,
  );
}

function assertDrawMapParity(result, plan, label) {
  const expected = [];
  plan.items.forEach((item, index) => {
    if (item.kind === KIND_BACKDROP_BLUR) return;
    if (item.kind === KIND_LAYER_QUAD && item.role === 'filter') return;
    expected.push(index);
  });
  assert.deepEqual(Array.from(result.drawItems), expected, `${label}: draw map indices`);
  const jsDraw = createDrawRenderPlan(plan).items;
  assert.equal(jsDraw.length, expected.length, `${label}: draw item count`);
  for (let i = 0; i < jsDraw.length; i += 1) {
    assert.equal(jsDraw[i], plan.items[expected[i]], `${label}: draw item ${i} identity`);
  }
}

// ---------------------------------------------------------------------------
// filters / backdropFilters (words 112 / 113, UST1 tables 4 / 5)
// ---------------------------------------------------------------------------

abiV2Test('abi-v2 parity: blur filter chain emits LAYER_QUAD filter item matching JS', async () => {
  const kernel = abiV2Kernel();
  const b = new SceneBuilder({ width: 300, height: 200 });
  const transformHandle = b.addTransform({ matrix: [1, 0, 0, 1, 10, 5] });
  const shadowHandle = b.addShadow([
    { x: 2, y: 2, blur: 4, spread: 0, color: [0, 0, 0, 0.5] },
  ]);
  const filterChain = [{ type: 'blur', value: 2 }, { type: 'blur', value: 3 }];
  b.addElement({
    nodeId: 71,
    rect: [15, 25, 120, 70],
    style: {
      bgColor: [0.2, 0.4, 0.6, 0.9],
      borderWidths: [2, 2, 2, 2],
      borderStyle: 'solid',
      borderColor: [1, 1, 1, 1],
      radius: [6, 6, 6, 6],
      transformRef: transformHandle,
      shadowRef: shadowHandle,
      filterRef: 0,
      filter: filterChain,
    },
  });
  const doc = baseDoc();
  doc.tables.filters = [{ steps: [filterStep({ value: 2 }), filterStep({ value: 3 })] }];
  doc.tables.shadows = [shadowRow([{ x: 2, y: 2, blur: 4, spread: 0, color: [0, 0, 0, 0.5] }])];
  doc.tables.transforms = [{
    matrix: [1, 0, 0, 1, 10, 5],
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
  const { plan } = assertParity(scene, result, 'blur filter chain');

  // Order: outer shadow, background+border box, filter composite item last.
  assert.equal(result.itemCount, 3);
  assert.equal(result.items[0 * 72 + 1], ROLE_SHADOW);
  assert.equal(result.items[1 * 72 + 1], ROLE_BACKGROUND);
  const filterRow = result.items.subarray(2 * 72, 3 * 72);
  assert.equal(filterRow[0], KIND_LAYER_QUAD);
  assert.equal(filterRow[1], ROLE_FILTER);
  assert.deepEqual(Array.from(filterRow.subarray(40, 44)), [5, 0, 0, 0]);
  assert.deepEqual(Array.from(filterRow.subarray(33, 37)), [0, 0, 1, 1]);
  assert.deepEqual(Array.from(filterRow.subarray(11, 15)), [1, 1, 1, 1]);
  // Resolved transform matrix travels on the composite item; no origin token.
  const matrixRow = result.itemMatrices.subarray(2 * 8, 3 * 8);
  assert.deepEqual(Array.from(matrixRow), [1, 0, 0, 1, 10, 5, 0, 0]);
  assertDrawMapParity(result, plan, 'blur filter chain');
  freeHandle(kernel, result);
});

abiV2Test('abi-v2 parity: identity filter steps emit no item, identity + blur does', async () => {
  const kernel = abiV2Kernel();
  const b = new SceneBuilder({ width: 300, height: 200 });
  const parent = b.addElement({
    nodeId: 72,
    rect: [0, 0, 150, 100],
    style: {
      bgColor: [0.1, 0.1, 0.1, 1],
      filterRef: 0,
      filter: [{ type: 'brightness', value: 1 }, { type: 'blur', value: 2 }],
    },
  });
  b.addElement({
    nodeId: 73,
    parent,
    rect: [160, 0, 100, 100],
    style: {
      bgColor: [0.3, 0.3, 0.3, 1],
      filterRef: 1,
      filter: [{ type: 'grayscale', value: 0 }, { type: 'opacity', value: 1 }],
    },
  });
  const doc = baseDoc();
  doc.tables.filters = [
    { steps: [filterStep({ kind: 2, value: 1 }), filterStep({ value: 2 })] },
    { steps: [filterStep({ kind: 4, value: 0 }), filterStep({ kind: 6, value: 1 })] },
  ];
  const scene = b.buildJsScene();
  const result = runScene(scene, doc, kernel);
  const { plan } = assertParity(scene, result, 'identity filter steps');
  // parent box + parent filter item + child box (child filter chain is
  // identity-only -> no item).
  assert.equal(result.itemCount, 3);
  assert.equal(result.items[2 * 72 + 1], ROLE_BACKGROUND);
  assertDrawMapParity(result, plan, 'identity filter steps');
  freeHandle(kernel, result);
});

abiV2Test('abi-v2 parity: backdropFilters blur RSS emits BACKDROP_BLUR item before own paint', async () => {
  const kernel = abiV2Kernel();
  const b = new SceneBuilder({ width: 300, height: 200 });
  const shadowHandle = b.addShadow([
    { x: 3, y: 4, blur: 5, spread: 1, color: [0, 0, 0, 0.5] },
  ]);
  const backdropChain = [{ type: 'blur', value: 2 }, { type: 'blur', value: 3 }];
  b.addElement({
    nodeId: 74,
    rect: [20, 30, 100, 60],
    style: {
      bgColor: [0.25, 0.5, 0.75, 0.8],
      borderWidths: [2, 2, 2, 2],
      borderStyle: 'solid',
      borderColor: [0, 0, 0, 1],
      radius: [5, 5, 5, 5],
      backdropFilterRef: 0,
      backdropFilter: backdropChain,
      backdropBlur: Math.fround(Math.sqrt(13)),
      shadowRef: shadowHandle,
    },
  });
  const doc = baseDoc();
  doc.tables.backdropFilters = [{
    steps: [filterStep({ value: 2 }), filterStep({ value: 3 })],
  }];
  doc.tables.shadows = [shadowRow([{ x: 3, y: 4, blur: 5, spread: 1, color: [0, 0, 0, 0.5] }])];
  const scene = b.buildJsScene();
  const result = runScene(scene, doc, kernel);
  const { plan } = assertParity(scene, result, 'backdrop blur');

  // Order: BACKDROP_BLUR item first, then outer shadow, then background+border.
  assert.equal(result.itemCount, 3);
  const backdropRow = result.items.subarray(0, 72);
  assert.equal(backdropRow[0], KIND_BACKDROP_BLUR);
  assert.equal(backdropRow[1], ROLE_BACKDROP_BLUR);
  const blur = backdropRow[40];
  assert.ok(Math.abs(blur - Math.sqrt(13)) < 1e-6, `rss blur ${blur}`);
  assert.equal(result.items[1 * 72 + 1], ROLE_SHADOW);
  assert.equal(result.items[2 * 72 + 1], ROLE_BACKGROUND);
  assertDrawMapParity(result, plan, 'backdrop blur');
  freeHandle(kernel, result);
});

// ---------------------------------------------------------------------------
// text-shadow targets 2 / 3 (shadows table 1) + textExtras table 9 (word 117)
// ---------------------------------------------------------------------------

abiV2Test('abi-v2 parity: text-shadow target 2 and 3 layers match JS glyph item.textShadow', async () => {
  const kernel = abiV2Kernel();
  const b = new SceneBuilder({ width: 400, height: 200 });
  const textLayerA = { x: 0, y: 1, blur: 2, color: [0, 0, 0, 1] };
  const textLayerB = { x: 1, y: 2, blur: 3, color: [1, 0.5, 0, 0.75] };
  const boxLayer = { x: 2, y: 3, blur: 4, spread: 1, color: [0, 0, 1, 0.5] };
  const shadowHandle = b.addShadow([boxLayer]);
  const parent = b.addElement({
    nodeId: 80,
    rect: [0, 0, 120, 80],
    style: { bgColor: [0.2, 0.2, 0.2, 1], shadowRef: shadowHandle },
  });
  b.addText({
    nodeId: 81,
    parent,
    style: { textShadowRef: [textLayerA, textLayerB], opacity: 0.8 },
    rect: [5, 5, 80, 20],
    runs: [{
      text: 'Hi',
      rect: [5, 5, 60, 20],
      glyphs: [{ rect: [5, 5, 20, 20], uvs: [0, 0, 0.5, 1] }],
    }],
  });
  // Second element: target 2 text-only row referenced by word 109, text child
  // shares the parent style row. The JS plain-style oracle carries the text
  // half on textShadowRef (no box shadow ref).
  const parent2 = b.addElement({
    nodeId: 82,
    parent: 0,
    rect: [140, 0, 120, 80],
    style: { bgColor: [0.3, 0.1, 0.1, 1], textShadowRef: [textLayerA, textLayerB] },
  });
  b.addText({
    nodeId: 83,
    parent: parent2,
    shareParentStyle: true,
    rect: [145, 5, 80, 20],
    runs: [{
      text: 'X',
      rect: [145, 5, 20, 20],
      glyphs: [{ rect: [145, 5, 20, 20], uvs: [0, 0, 0.5, 1] }],
    }],
  });
  const doc = baseDoc();
  doc.tables.shadows = [
    shadowRow([boxLayer], { target: 1 }),
    shadowRow([textLayerA, textLayerB], { target: 2 }),
  ];
  // Parent 1: combined target 3 row in slot 0 (box + text layers).
  doc.tables.shadows[0] = shadowRow([boxLayer, textLayerA, textLayerB], {
    target: 3,
    boxLayers: 1,
    textLayers: 2,
  });
  const scene = b.buildJsScene();
  // Parent 2 references slot 1 (target 2 text-only); node 81's own style row
  // (row 1) also references the target 2 slot for its glyph text shadow.
  scene.tables.styles[styleRowOffset(scene.tables, 1) + 109] = 2;
  scene.tables.styles[styleRowOffset(scene.tables, 2) + 109] = 2;
  const result = runScene(scene, doc, kernel);
  const { plan } = assertParity(scene, result, 'text-shadow targets 2/3');

  // Paint order: parent1 outer shadow, parent1 background, text child 81
  // glyph, parent2 background (no box shadow), text child 83 glyph.
  assert.equal(result.itemCount, 5);
  assert.equal(result.items[0 * 72 + 1], ROLE_SHADOW);
  assert.equal(result.items[1 * 72 + 1], ROLE_BACKGROUND);
  assert.equal(result.items[2 * 72 + 1], 3); // glyph child 81
  assert.equal(result.items[3 * 72 + 1], ROLE_BACKGROUND);
  assert.equal(result.items[4 * 72 + 1], 3); // glyph child 83
  assertTextShadowParity(result, plan, 'text-shadow targets 2/3');
  assert.ok(result.textShadowCount > 0);
  freeHandle(kernel, result);
});

abiV2Test('abi-v2 parity: textExtras row supplies glyph textStroke and textFillColor', async () => {
  const kernel = abiV2Kernel();
  const b = new SceneBuilder({ width: 400, height: 200 });
  const stroke = { width: 2, color: [1, 0, 0, 1] };
  const fill = [0, 0.8, 0.2, 0.9];
  // Parent with textExtras: shared-style text child inherits stroke + fill.
  const parent = b.addElement({
    nodeId: 85,
    rect: [0, 0, 150, 80],
    style: { bgColor: [0.1, 0.1, 0.1, 1], textExtrasRef: 0, textStroke: stroke, textFillColor: fill },
  });
  b.addText({
    nodeId: 86,
    parent,
    shareParentStyle: true,
    rect: [5, 5, 80, 20],
    runs: [{
      text: 'A',
      rect: [5, 5, 20, 20],
      glyphs: [{ rect: [5, 5, 20, 20], uvs: [0, 0, 1, 1], color: [0, 0, 1, 1] }],
    }],
  });
  // Distinct own-style text child without word 117 inherits via the walk
  // context (parent element textExtras).
  b.addText({
    nodeId: 87,
    parent,
    style: {},
    rect: [90, 5, 80, 20],
    runs: [{
      text: 'B',
      rect: [90, 5, 20, 20],
      glyphs: [{ rect: [90, 5, 20, 20], uvs: [0, 0, 1, 1] }],
    }],
  });
  // Glyph-row stroke wins over the style-level textExtras stroke; glyph fill
  // color is still overridden by the style textFillColor (JS glyphFill wins
  // over glyph.color).
  const parent2 = b.addElement({
    nodeId: 88,
    parent: 0,
    rect: [160, 0, 150, 80],
    style: { bgColor: [0.2, 0.2, 0.2, 1], textExtrasRef: 0, textStroke: stroke, textFillColor: fill },
  });
  b.addText({
    nodeId: 89,
    parent: parent2,
    shareParentStyle: true,
    rect: [165, 5, 80, 20],
    runs: [{
      text: 'C',
      rect: [165, 5, 20, 20],
      glyphs: [{
        rect: [165, 5, 20, 20],
        uvs: [0, 0, 1, 1],
        color: [1, 1, 0, 1],
        stroke: { width: 3, color: [0, 0, 1, 1] },
      }],
    }],
  });
  const doc = baseDoc();
  doc.tables.textExtras = [textExtrasRow({
    hasTextStroke: true,
    textStrokeWidth: 2,
    textStrokeColor: [1, 0, 0, 1],
    hasTextFillColor: true,
    textFillColor: [0, 0.8, 0.2, 0.9],
  })];
  const scene = b.buildJsScene();
  const result = runScene(scene, doc, kernel);
  assertParity(scene, result, 'textExtras stroke/fill');
  freeHandle(kernel, result);
});

abiV2Test('abi-v2 negatives: textExtras ref without rows fails closed feature 10, out-of-range protocol', async () => {
  const kernel = abiV2Kernel();
  const b = new SceneBuilder({ width: 200, height: 120 });
  b.addElement({ nodeId: 90, rect: [0, 0, 100, 60], style: { bgColor: [0.2, 0.2, 0.2, 1] } });
  const scene = b.buildJsScene();
  scene.tables.styles[styleRowOffset(scene.tables, 0) + 117] = 1;
  const r = runScene(scene, baseDoc(), kernel);
  assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE);
  assert.equal(r.unsupportedFeature, 10);
  assert.equal(r.unsupportedNode, 90);
  freeHandle(kernel, r);

  const doc = baseDoc();
  doc.tables.textExtras = [textExtrasRow()];
  scene.tables.styles[styleRowOffset(scene.tables, 0) + 117] = 2;
  const r2 = runScene(scene, doc, kernel);
  assert.equal(r2.status, 2);
  freeHandle(kernel, r2);
});

// ---------------------------------------------------------------------------
// repeating backgroundLayers single-item branches
// ---------------------------------------------------------------------------

abiV2Test('abi-v2 parity: repeating backgroundLayers single-item branches match JS', async () => {
  const kernel = abiV2Kernel();
  const b = new SceneBuilder({ width: 500, height: 120 });
  const red = [1, 0, 0, 1];
  const blue = [0, 0, 1, 1];
  const cases = [
    {
      nodeId: 91,
      rect: [0, 0, 100, 100],
      radius: [0, 0, 0, 0],
      jsGrad: { kind: 'linear', angle: 90, repeating: true, stops: [
        { offset: 0, color: red }, { offset: 1, color: blue },
      ] },
      gradRow: linearRow(90, [stopPct(0, red), stopPct(100, blue)], 4),
      flags: FLAG_GRADIENT_REPEAT,
    },
    {
      nodeId: 92,
      rect: [110, 0, 100, 100],
      radius: [0, 0, 0, 0],
      jsGrad: { kind: 'linear', angle: 45, repeating: true, stops: [
        { offset: 0.1, color: red }, { offset: 0.6, color: blue },
      ] },
      gradRow: linearRow(45, [stopPct(10, red), stopPct(60, blue)], 4),
      flags: FLAG_GRADIENT_REPEAT,
    },
    {
      nodeId: 93,
      rect: [220, 0, 100, 100],
      radius: [0, 0, 0, 0],
      jsGrad: { kind: 'radial', repeating: true, stops: [
        { offset: 0.2, color: red }, { offset: 0.7, color: blue },
      ] },
      gradRow: radialRow([stopPct(20, red), stopPct(70, blue)], 5),
      flags: FLAG_GRADIENT_REPEAT,
    },
    {
      nodeId: 94,
      rect: [330, 0, 100, 100],
      radius: [8, 8, 8, 8],
      jsGrad: { kind: 'linear', angle: 90, repeating: true, stops: [
        { offset: 0.1, color: red }, { offset: 0.6, color: blue },
      ] },
      gradRow: linearRow(90, [stopPct(10, red), stopPct(60, blue)], 4),
      flags: FLAG_GRADIENT_REPEAT,
    },
    {
      nodeId: 95,
      rect: [10, 110, 100, 100],
      radius: [0, 0, 0, 0],
      jsGrad: { kind: 'linear', angle: 90, repeating: true, stops: [
        { offset: 0.5, color: red },
      ] },
      gradRow: linearRow(90, [stopPct(50, red)], 4),
      flags: FLAG_GRADIENT_REPEAT,
    },
  ];
  const doc = baseDoc();
  cases.forEach((c, index) => {
    b.addElement({
      nodeId: c.nodeId,
      parent: index === 0 ? -1 : 0,
      rect: c.rect,
      style: {
        radius: c.radius,
        bgLayersRef: index,
        backgroundLayers: [{ type: 'gradient', gradient: c.jsGrad }],
      },
    });
    doc.tables.gradients.push(c.gradRow);
    doc.tables.backgroundLayers.push({ layers: [bgLayer({ gradientRef: index + 1 })] });
  });
  const scene = b.buildJsScene();
  const result = runScene(scene, doc, kernel);
  const { plan } = assertParity(scene, result, 'repeating backgroundLayers');

  assert.equal(result.itemCount, cases.length);
  for (let i = 0; i < cases.length; i += 1) {
    const row = result.items.subarray(i * 72, (i + 1) * 72);
    assert.equal(row[0], cases[i].nodeId === 93 ? 3 : KIND_LINEAR_GRAD, `case ${i}: kind`);
    assert.equal(row[38], cases[i].flags, `case ${i}: repeat flag`);
  }
  // Scaled radial geometry: default 100x100 radial rx=50*sqrt(2), period 0.5.
  const radialExtra = result.items.subarray(2 * 72 + 40, 2 * 72 + 44);
  const expectedRx = Math.fround(50 * Math.sqrt(2) * 0.5);
  assert.ok(Math.abs(radialExtra[0] - expectedRx) < 1e-4, 'scaled radial rx');
  assert.ok(Math.abs(radialExtra[1] - expectedRx) < 1e-4, 'scaled radial ry');
  // Gradient table: 5 distinct stop lists (scaled radial dedupes to [0,1]).
  assert.equal(result.gradTable.stopCount, 5);
  freeHandle(kernel, result);
});

abiV2Test('abi-v2 negatives: opacity < 1 with filter isolation fails closed feature 24', async () => {
  const kernel = abiV2Kernel();
  const b = new SceneBuilder({ width: 200, height: 120 });
  b.addElement({
    nodeId: 96,
    rect: [0, 0, 100, 60],
    style: { bgColor: [0.2, 0.2, 0.2, 1], opacity: 0.5 },
  });
  const scene = b.buildJsScene();
  scene.tables.styles[styleRowOffset(scene.tables, 0) + 112] = 1;
  const doc = baseDoc();
  doc.tables.filters = [{ steps: [filterStep({ value: 2 })] }];
  const r = runScene(scene, doc, kernel);
  assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE);
  assert.equal(r.unsupportedFeature, 24);
  assert.equal(r.unsupportedNode, 96);
  freeHandle(kernel, r);
});
