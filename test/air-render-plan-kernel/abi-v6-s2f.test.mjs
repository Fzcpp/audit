// M378: render ABI v6 S2f — conic gradients (kind 10), repeating tiled /
// clipped backgroundLayers branches (features 19 / 22 / 23 retired), unit /
// context resolution (em / rem / vw / vh via element font size, session root
// font size and viewport) and the background-layer info output table.
// Skips unless `out/abi-v6/audit_render_plan_kernel.wasm` is built.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import {
  buildRenderPlan,
  packRenderPlan,
  renderPlanItemToInstanceFields,
} from '../air-runtime/oracle/render-plan-oracle.mjs';
import {
  applyBackgroundGeometryToPlan,
  conicProceduralParams,
} from '../../src/air-assembly/background-geometry.mjs';
import {
  ITEM_OFF,
  ITEM_STRIDE_FLOATS,
  REPO_ROOT,
  STYLE_STRIDE_U32,
  SceneBuilder,
  assertParity,
  runKernelTables,
} from './helpers.mjs';

const ABI_V6_WASM_PATH = process.env.AUDIT_RENDER_ABI_V6_WASM
  || path.join(REPO_ROOT, 'out', 'abi-v6', 'audit_render_plan_kernel.wasm');

const ABI_V6_SKIP = existsSync(ABI_V6_WASM_PATH)
  ? false
  : `abi-v6 wasm not built at ${ABI_V6_WASM_PATH} (cargo build --offline --release --target wasm32-unknown-unknown --features abi-v6 --manifest-path crates/audit-render-plan-kernel/Cargo.toml, then copy to out/abi-v6/audit_render_plan_kernel.wasm)`;

function abiV6Test(name, fn) {
  test(name, { skip: ABI_V6_SKIP }, fn);
}

const STATUS_OK = 0;
const STATUS_UNSUPPORTED_FEATURE = 3;

const BG_INFO = Object.freeze({
  ITEM_INDEX: 0,
  NODE_ID: 1,
  LAYER_INDEX: 2,
  LAYER_COUNT: 3,
  PAINT: 4,
  REPEAT: 5,
  FALLBACK: 6,
  TILE_INDEX: 7,
  TILE_COUNT: 8,
  PSEUDO: 9,
  LAYER_TYPE: 10,
  RESERVED: 11,
});
const PAINT = Object.freeze({ SINGLE: 1, TILES: 2, FALLBACK: 3, SCALED: 4 });
const REPEAT = Object.freeze({ NONE: 0, SINGLE: 1, CLIPPED: 2, TILES: 3, FALLBACK: 4, SCALED: 5 });
const FALLBACK = Object.freeze({
  NONE: 0,
  LENGTH_STOP_UNRESOLVED: 1,
  ZERO_PERIOD: 2,
  CYCLE_PHASE: 3,
  ANGLED_REPEATING: 4,
  ROUNDED_CORNERS: 5,
  TILE_BUDGET: 6,
});

let kernelPromise = null;
function abiV6Kernel() {
  if (!kernelPromise) {
    const bytes = readFileSync(ABI_V6_WASM_PATH);
    const module = new WebAssembly.Module(bytes);
    kernelPromise = {
      bytes,
      module,
      exports: WebAssembly.Module.exports(module),
      wasm: new WebAssembly.Instance(module, {}).exports,
    };
  }
  return kernelPromise;
}

// ---------------------------------------------------------------------------
// UST1 fixtures
// ---------------------------------------------------------------------------

const len = (unit, value, pxTerm = 0) => ({ unit, value, pxTerm });
const unsetLen = () => len(0, 0, 0);
const unsetAxis = () => ({ kind: 0, keyword: 0, unit: 0, value: 0, pxTerm: 0 });
const stopPct = (pct, color) => ({ offset: len(2, pct), color });
const stopPx = (px, color) => ({ offset: len(1, px), color });
const stopUnit = (unit, value, color) => ({ offset: len(unit, value), color });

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

function conicRow(angleDeg, center, stops, kind = 3) {
  return {
    kind,
    angle: angleDeg === null ? unsetLen() : len(1, angleDeg),
    center: { x: center.x ?? unsetLen(), y: center.y ?? unsetLen() },
    end: { x: unsetLen(), y: unsetLen() },
    shape: 0,
    sizeKind: 0,
    sizeX: unsetLen(),
    sizeY: unsetLen(),
    stops,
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

function styleRowOffset(tables, styleRowIndex) {
  return styleRowIndex * STYLE_STRIDE_U32;
}

function freeHandle(kernel, result) {
  kernel.wasm.air_render_session_free(result.handle);
}

function readProtocolError(kernel, handle) {
  const length = kernel.wasm.air_render_protocol_error_len(handle);
  if (length === 0) return '';
  const ptr = kernel.wasm.air_render_protocol_error_ptr(handle);
  return new TextDecoder().decode(new Uint8Array(kernel.wasm.memory.buffer, ptr, length).slice());
}

function runScene(scene, doc, kernel, context) {
  const options = { ust1Words: encodeDoc(doc) };
  if (context) options.context = context;
  return runKernelTables(kernel, scene.viewport, scene.tables, options);
}

function itemRows(kernel, result) {
  const count = kernel.wasm.air_render_item_count(result.handle);
  if (count === 0) return [];
  const ptr = kernel.wasm.air_render_items_ptr(result.handle);
  const table = new Float32Array(kernel.wasm.memory.buffer, ptr, count * ITEM_STRIDE_FLOATS).slice();
  const out = [];
  for (let i = 0; i < count; i += 1) {
    out.push(table.subarray(i * ITEM_STRIDE_FLOATS, (i + 1) * ITEM_STRIDE_FLOATS));
  }
  return out;
}

function gradTableStops(kernel, result) {
  const count = kernel.wasm.air_render_grad_table_stop_count(result.handle);
  if (count === 0) return [];
  const lenFloats = kernel.wasm.air_render_grad_table_len(result.handle);
  const ptr = kernel.wasm.air_render_grad_table_ptr(result.handle);
  const data = new Float32Array(kernel.wasm.memory.buffer, ptr, lenFloats).slice();
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const base = i * 8;
    out.push({
      color: [data[base], data[base + 1], data[base + 2], data[base + 3]],
      offset: data[base + 4],
    });
  }
  return out;
}

function bgInfoRows(result) {
  const out = [];
  for (let i = 0; i < result.bgLayerInfoCount; i += 1) {
    const base = i * result.bgLayerInfoStride;
    out.push(Array.from(result.bgLayerInfo.subarray(base, base + result.bgLayerInfoStride)));
  }
  return out;
}

function f32Close(actual, expected, eps = 1e-4, msg) {
  assert.ok(Math.abs(actual - expected) <= eps, msg || `expected ${actual} ~= ${expected}`);
}

// ---------------------------------------------------------------------------
// 1. Export surface / stride probes
// ---------------------------------------------------------------------------

abiV6Test('abi-v6: export surface 77 functions / 80 exports and bg-layer-info stride 12', () => {
  const kernel = abiV6Kernel();
  assert.equal(kernel.exports.length, 80, 'total exports');
  const names = kernel.exports.map((e) => e.name);
  for (const required of [
    'air_render_set_context',
    'air_render_bg_layer_info_count',
    'air_render_bg_layer_info_ptr',
    'air_render_bg_layer_info_stride_floats',
  ]) {
    assert.ok(names.includes(required), `missing export ${required}`);
  }
  assert.equal(kernel.wasm.air_render_abi_version(), 3);
  assert.equal(kernel.wasm.air_render_bg_layer_info_stride_floats(), 12);
  const functionCount = kernel.exports.filter((e) => e.kind === 'function').length;
  assert.equal(functionCount, 77, 'function exports');
});

// ---------------------------------------------------------------------------
// 2. Conic gradient kind 10 parity vs the JS oracle
// ---------------------------------------------------------------------------

abiV6Test('abi-v6 parity: conic layer emits kind 10 item matching JS applyBackgroundGeometryToPlan', () => {
  const kernel = abiV6Kernel();
  const conicGrad = {
    type: 'conic',
    angle: -90,
    descriptor: null,
    stops: [
      { color: [1, 0, 0, 1], position: 0.4 },
      { color: [0, 0, 0, 0.14], position: 0 },
    ],
  };
  const b = new SceneBuilder({ width: 300, height: 200 });
  b.addElement({
    nodeId: 6,
    rect: [0, 0, 44, 44],
    style: {
      bgLayersRef: 0,
      backgroundLayers: [{ type: 'gradient', gradient: conicGrad }],
    },
  });
  const scene = b.buildJsScene();
  scene.tables.styles[styleRowOffset(scene.tables, 0) + 114] = 1;
  const doc = baseDoc();
  doc.tables.gradients = [conicRow(-90, {}, [
    stopPct(40, [1, 0, 0, 1]),
    stopPct(0, [0, 0, 0, 0.14]),
  ])];
  doc.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];

  const result = runScene(scene, doc, kernel);
  assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
  const rows = itemRows(kernel, result);
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row[ITEM_OFF.KIND], 10);
  assert.equal(row[ITEM_OFF.ROLE], 4);

  // JS oracle: runtime linear emission converted at the draw boundary.
  const plan = buildRenderPlan({
    root: scene.root,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    sideTables: scene.sideTables,
    viewport: scene.viewport,
  });
  const procedural = conicProceduralParams(conicGrad);
  assert.ok(procedural, 'conicProceduralParams');
  const info = new Map([['6|', { geometry: null, conic: new Map([[0, procedural]]), viewport: scene.viewport }]]);
  const applied = applyBackgroundGeometryToPlan(plan, info);
  assert.equal(applied.changed, true);
  const jsItem = applied.plan.items[0];
  assert.equal(jsItem.kind, 10);
  assert.deepEqual(Array.from(row.subarray(ITEM_OFF.EXTRA, ITEM_OFF.EXTRA + 4)), jsItem.extra.map(Math.fround));
  assert.deepEqual(Array.from(row.subarray(ITEM_OFF.RECT, ITEM_OFF.RECT + 4)), jsItem.rect.map(Math.fround));
  assert.equal(row[ITEM_OFF.FLAGS], jsItem.flags);
  assert.equal(row[ITEM_OFF.AUX_HANDLE], -1);
  // Kernel interned uvRect [stopBase, stopCount, 0, 0] equals the JS
  // [0, count, 0, 0] for the first interned stop group.
  assert.deepEqual(Array.from(row.subarray(ITEM_OFF.UV_RECT, ITEM_OFF.UV_RECT + 4)), jsItem.uvRect.map(Math.fround));
  // Gradient table stops equal the JS item stops (clamped [0.4, 0.4]).
  const stops = gradTableStops(kernel, result);
  assert.equal(stops.length, jsItem.gradient.stops.length);
  for (let i = 0; i < stops.length; i += 1) {
    f32Close(stops[i].offset, jsItem.gradient.stops[i].offset, 1e-6, `stop ${i} offset`);
    for (let c = 0; c < 4; c += 1) {
      f32Close(stops[i].color[c], jsItem.gradient.stops[i].color[c], 1e-6, `stop ${i} color ${c}`);
    }
  }
  // bg-layer-info row.
  const infoRows = bgInfoRows(result);
  assert.equal(infoRows.length, 1);
  assert.equal(infoRows[0][BG_INFO.ITEM_INDEX], 0);
  assert.equal(infoRows[0][BG_INFO.NODE_ID], 6);
  assert.equal(infoRows[0][BG_INFO.LAYER_INDEX], 0);
  assert.equal(infoRows[0][BG_INFO.LAYER_COUNT], 1);
  assert.equal(infoRows[0][BG_INFO.PAINT], PAINT.SINGLE);
  assert.equal(infoRows[0][BG_INFO.REPEAT], REPEAT.NONE);
  assert.equal(infoRows[0][BG_INFO.FALLBACK], FALLBACK.NONE);
  assert.equal(infoRows[0][BG_INFO.LAYER_TYPE], 1);
  assert.equal(infoRows[0][BG_INFO.RESERVED], 0);
  freeHandle(kernel, result);
});

abiV6Test('abi-v6: conic `at 30% 70%` center, em/rem/vw/vh/ch center units and repeating-conic single sweep', () => {
  const kernel = abiV6Kernel();
  const b = new SceneBuilder({ width: 300, height: 200 });
  b.addElement({
    nodeId: 6,
    rect: [0, 0, 44, 44],
    style: {
      fontSize: 20,
      bgLayersRef: 0,
      backgroundLayers: [{ type: 'gradient', gradient: { type: 'conic', angle: 45, descriptor: 'at 30% 70%', stops: [] } }],
    },
  });
  const scene = b.buildJsScene();
  scene.tables.styles[styleRowOffset(scene.tables, 0) + 114] = 1;

  // at 30% 70% of 44x44 -> 13.2, 30.8.
  let doc = baseDoc();
  doc.tables.gradients = [conicRow(45, { x: len(2, 30), y: len(2, 70) }, [
    stopPct(0, [1, 0, 0, 1]),
    stopPct(100, [0, 0, 1, 1]),
  ])];
  doc.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
  let result = runScene(scene, doc, kernel, { rootFontSize: 32, maxGradientRepeatTiles: 512 });
  assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
  let row = itemRows(kernel, result)[0];
  assert.equal(row[ITEM_OFF.KIND], 10);
  f32Close(row[ITEM_OFF.EXTRA + 0], 45);
  f32Close(row[ITEM_OFF.EXTRA + 1], 13.2);
  f32Close(row[ITEM_OFF.EXTRA + 2], 30.8);
  freeHandle(kernel, result);

  // Center unit matrix: em 2 x 20 = 40, rem 1 x 32 = 32, vw 10% of 300 = 30,
  // vh 10% of 200 = 20, ch 4 x 0.5 x 20 = 40, linear 10%*44+5 = 9.4.
  const cases = [
    [len(3, 2), len(3, 1), 40, 20],
    [len(4, 1), len(4, 0.5), 32, 16],
    [len(5, 10), len(6, 10), 30, 20],
    [len(9, 4), len(9, 2), 40, 20],
    [len(8, 10, 5), len(8, 50, 2), 9.4, 24],
  ];
  for (const [cx, cy, ex, ey] of cases) {
    doc = baseDoc();
    doc.tables.gradients = [conicRow(0, { x: cx, y: cy }, [stopPct(0, [1, 0, 0, 1]), stopPct(100, [0, 0, 1, 1])])];
    doc.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
    result = runScene(scene, doc, kernel, { rootFontSize: 32, maxGradientRepeatTiles: 512 });
    assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
    row = itemRows(kernel, result)[0];
    f32Close(row[ITEM_OFF.EXTRA + 1], ex, 1e-3, `cx unit ${cx.unit}`);
    f32Close(row[ITEM_OFF.EXTRA + 2], ey, 1e-3, `cy unit ${cy.unit}`);
    freeHandle(kernel, result);
  }

  // Repeating-conic (kind 6) paints one sweep: flags 0, one item.
  doc = baseDoc();
  doc.tables.gradients = [conicRow(45, {}, [stopPct(0, [1, 0, 0, 1]), stopPct(50, [0, 0, 1, 1])], 6)];
  doc.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
  result = runScene(scene, doc, kernel, { rootFontSize: 16, maxGradientRepeatTiles: 512 });
  assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
  const repeatRows = itemRows(kernel, result);
  assert.equal(repeatRows.length, 1);
  assert.equal(repeatRows[0][ITEM_OFF.KIND], 10);
  assert.equal(repeatRows[0][ITEM_OFF.FLAGS], 0);
  freeHandle(kernel, result);
});

// ---------------------------------------------------------------------------
// 3. Repeating tiled / clipped parity vs JS buildRenderPlan
// ---------------------------------------------------------------------------

function repeatScene(styleExtra, rect = [0, 0, 100, 100]) {
  const b = new SceneBuilder({ width: 300, height: 200 });
  b.addElement({
    nodeId: 6,
    rect,
    style: { bgLayersRef: 0, ...styleExtra },
  });
  const scene = b.buildJsScene();
  scene.tables.styles[styleRowOffset(scene.tables, 0) + 114] = 1;
  return scene;
}

abiV6Test('abi-v6 parity: repeating linear tiles (20%/60%, px 10/50, -20%/30%, 90%/130%) match JS', () => {
  const kernel = abiV6Kernel();
  const cases = [
    {
      label: 'red 20% blue 60%',
      grad: { kind: 'linear', angle: 90, repeating: true, stops: [
        { offset: 0.2, color: [1, 0, 0, 1] },
        { offset: 0.6, color: [0, 0, 1, 1] },
      ] },
      row: linearRow(90, [stopPct(20, [1, 0, 0, 1]), stopPct(60, [0, 0, 1, 1])], 4),
      expectedTiles: 3,
    },
    {
      label: 'red 10px blue 50px',
      grad: { kind: 'linear', angle: 90, repeating: true, stops: [
        { position: null, length: { value: 10, unit: 'px' }, color: [1, 0, 0, 1] },
        { position: null, length: { value: 50, unit: 'px' }, color: [0, 0, 1, 1] },
      ] },
      row: linearRow(90, [stopPx(10, [1, 0, 0, 1]), stopPx(50, [0, 0, 1, 1])], 4),
      expectedTiles: 4,
    },
    {
      label: 'red -20% blue 30%',
      grad: { kind: 'linear', angle: 90, repeating: true, stops: [
        { offset: -0.2, color: [1, 0, 0, 1] },
        { offset: 0.3, color: [0, 0, 1, 1] },
      ] },
      row: linearRow(90, [stopPct(-20, [1, 0, 0, 1]), stopPct(30, [0, 0, 1, 1])], 4),
      expectedTiles: 2,
    },
    {
      label: 'red 90% blue 130%',
      grad: { kind: 'linear', angle: 90, repeating: true, stops: [
        { offset: 0.9, color: [1, 0, 0, 1] },
        { offset: 1.3, color: [0, 0, 1, 1] },
      ] },
      row: linearRow(90, [stopPct(90, [1, 0, 0, 1]), stopPct(130, [0, 0, 1, 1])], 4),
      expectedTiles: 4,
    },
  ];
  for (const c of cases) {
    const scene = repeatScene({ backgroundLayers: [{ type: 'gradient', gradient: c.grad }] });
    const doc = baseDoc();
    doc.tables.gradients = [c.row];
    doc.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
    const result = runScene(scene, doc, kernel, { rootFontSize: 16, maxGradientRepeatTiles: 512 });
    assert.equal(result.status, STATUS_OK, `${c.label}: ${readProtocolError(kernel, result.handle)}`);
    assert.equal(kernel.wasm.air_render_item_count(result.handle), c.expectedTiles, `${c.label}: tiles`);
    assertParity(scene, result, `repeating tiled ${c.label}`);
    const infoRows = bgInfoRows(result);
    assert.equal(infoRows.length, c.expectedTiles, `${c.label}: info rows`);
    for (let i = 0; i < infoRows.length; i += 1) {
      assert.equal(infoRows[i][BG_INFO.PAINT], PAINT.TILES);
      assert.equal(infoRows[i][BG_INFO.REPEAT], REPEAT.TILES);
      assert.equal(infoRows[i][BG_INFO.TILE_INDEX], i);
      assert.equal(infoRows[i][BG_INFO.TILE_COUNT], c.expectedTiles);
    }
    freeHandle(kernel, result);
  }
});

abiV6Test('abi-v6 parity: repeating clipped ramp (red 50% blue 150%) and fallbacks match JS', () => {
  const kernel = abiV6Kernel();
  // Clipped: period 1 >= 1-eps -> one item flags 0 with the sliced ramp.
  {
    const grad = { kind: 'linear', angle: 90, repeating: true, stops: [
      { offset: 0.5, color: [1, 0, 0, 1] },
      { offset: 1.5, color: [0, 0, 1, 1] },
    ] };
    const scene = repeatScene({ backgroundLayers: [{ type: 'gradient', gradient: grad }] });
    const doc = baseDoc();
    doc.tables.gradients = [linearRow(90, [stopPct(50, [1, 0, 0, 1]), stopPct(150, [0, 0, 1, 1])], 4)];
    doc.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
    const result = runScene(scene, doc, kernel, { rootFontSize: 16, maxGradientRepeatTiles: 512 });
    assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
    assert.equal(kernel.wasm.air_render_item_count(result.handle), 1);
    assertParity(scene, result, 'repeating clipped 50%/150%');
    const infoRows = bgInfoRows(result);
    assert.equal(infoRows[0][BG_INFO.PAINT], PAINT.SINGLE);
    assert.equal(infoRows[0][BG_INFO.REPEAT], REPEAT.CLIPPED);
    freeHandle(kernel, result);
  }
  // Angled repeating -> fallback angled-repeating (flags 8).
  {
    const grad = { kind: 'linear', angle: 45, repeating: true, stops: [
      { offset: 0.2, color: [1, 0, 0, 1] },
      { offset: 0.6, color: [0, 0, 1, 1] },
    ] };
    const scene = repeatScene({ backgroundLayers: [{ type: 'gradient', gradient: grad }] });
    const doc = baseDoc();
    doc.tables.gradients = [linearRow(45, [stopPct(20, [1, 0, 0, 1]), stopPct(60, [0, 0, 1, 1])], 4)];
    doc.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
    const result = runScene(scene, doc, kernel, { rootFontSize: 16, maxGradientRepeatTiles: 512 });
    assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
    assertParity(scene, result, 'repeating angled fallback');
    assert.equal(bgInfoRows(result)[0][BG_INFO.FALLBACK], FALLBACK.ANGLED_REPEATING);
    freeHandle(kernel, result);
  }
  // Rounded corners -> fallback rounded-corners.
  {
    const grad = { kind: 'linear', angle: 90, repeating: true, stops: [
      { offset: 0.2, color: [1, 0, 0, 1] },
      { offset: 0.6, color: [0, 0, 1, 1] },
    ] };
    const scene = repeatScene({ radius: [6, 6, 6, 6], backgroundLayers: [{ type: 'gradient', gradient: grad }] });
    const doc = baseDoc();
    doc.tables.gradients = [linearRow(90, [stopPct(20, [1, 0, 0, 1]), stopPct(60, [0, 0, 1, 1])], 4)];
    doc.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
    const result = runScene(scene, doc, kernel, { rootFontSize: 16, maxGradientRepeatTiles: 512 });
    assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
    assertParity(scene, result, 'repeating rounded-corners fallback');
    assert.equal(bgInfoRows(result)[0][BG_INFO.FALLBACK], FALLBACK.ROUNDED_CORNERS);
    freeHandle(kernel, result);
  }
  // Tile budget -> fallback tile-budget (JS maxGradientRepeatTiles option).
  {
    const grad = { kind: 'linear', angle: 90, repeating: true, stops: [
      { offset: 0.2, color: [1, 0, 0, 1] },
      { offset: 0.6, color: [0, 0, 1, 1] },
    ] };
    const scene = repeatScene({ backgroundLayers: [{ type: 'gradient', gradient: grad }] });
    scene.maxGradientRepeatTiles = 2;
    const doc = baseDoc();
    doc.tables.gradients = [linearRow(90, [stopPct(20, [1, 0, 0, 1]), stopPct(60, [0, 0, 1, 1])], 4)];
    doc.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
    const result = runScene(scene, doc, kernel, { rootFontSize: 16, maxGradientRepeatTiles: 2 });
    assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
    assertParity(scene, result, 'repeating tile-budget fallback');
    assert.equal(bgInfoRows(result)[0][BG_INFO.FALLBACK], FALLBACK.TILE_BUDGET);
    freeHandle(kernel, result);
  }
  // Phased repeating radial -> cycle-phase fallback with period-scaled radii.
  {
    const grad = { kind: 'radial', repeating: true, stops: [
      { offset: 0.1, color: [1, 0, 0, 1] },
      { offset: 0.3, color: [0, 0, 1, 1] },
    ] };
    const scene = repeatScene({ backgroundLayers: [{ type: 'gradient', gradient: grad }] });
    const doc = baseDoc();
    doc.tables.gradients = [{
      kind: 5,
      angle: unsetLen(),
      center: { x: len(2, 50), y: len(2, 50) },
      end: { x: unsetLen(), y: unsetLen() },
      shape: 2,
      sizeKind: 4,
      sizeX: unsetLen(),
      sizeY: unsetLen(),
      stops: [stopPct(10, [1, 0, 0, 1]), stopPct(30, [0, 0, 1, 1])],
    }];
    doc.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
    const result = runScene(scene, doc, kernel, { rootFontSize: 16, maxGradientRepeatTiles: 512 });
    assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
    assertParity(scene, result, 'repeating radial cycle-phase fallback');
    assert.equal(bgInfoRows(result)[0][BG_INFO.FALLBACK], FALLBACK.CYCLE_PHASE);
    freeHandle(kernel, result);
  }
});

// ---------------------------------------------------------------------------
// 4. Unit / context resolution parity (em / rem / vw / vh; ch / linear unresolved)
// ---------------------------------------------------------------------------

abiV6Test('abi-v6 parity: em/rem/vw/vh stop lengths resolve via style fontSize, rootFontSize and viewport', () => {
  const kernel = abiV6Kernel();
  const cases = [
    { unit: 'em', value: 2, root: 16, expectedPx: 40 }, // 2 * fontSize 20
    { unit: 'rem', value: 1, root: 32, expectedPx: 32 },
    { unit: 'vw', value: 10, root: 16, expectedPx: 30 }, // 10% of 300
    { unit: 'vh', value: 10, root: 16, expectedPx: 20 }, // 10% of 200
  ];
  for (const c of cases) {
    const grad = { kind: 'linear', angle: 180, stops: [
      { position: null, length: { value: c.value, unit: c.unit }, color: [1, 0, 0, 1] },
      { offset: 1, color: [0, 0, 1, 1] },
    ] };
    const scene = repeatScene({ fontSize: 20, backgroundLayers: [{ type: 'gradient', gradient: grad }] });
    scene.rootFontSize = c.root;
    const doc = baseDoc();
    doc.tables.gradients = [linearRow(180, [stopUnit({ em: 3, rem: 4, vw: 5, vh: 6 }[c.unit], c.value, [1, 0, 0, 1]), stopPct(100, [0, 0, 1, 1])])];
    doc.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
    const result = runScene(scene, doc, kernel, { rootFontSize: c.root, maxGradientRepeatTiles: 512 });
    assert.equal(result.status, STATUS_OK, `${c.unit}: ${readProtocolError(kernel, result.handle)}`);
    assertParity(scene, result, `${c.unit} stop length`);
    const stops = gradTableStops(kernel, result);
    // 180deg on 100x100: lineLength = 100 -> offset = px / 100.
    f32Close(stops[0].offset, c.expectedPx / 100, 1e-4, `${c.unit} offset`);
    freeHandle(kernel, result);
  }
  // ch and linear (calc) stay unresolved: non-repeating -> first omitted (0),
  // last 100% (1); repeating -> length-stop-unresolved fallback flags 8.
  for (const [unitEnum, length] of [[9, { value: 2, unit: 'ch' }]]) {
    const grad = { kind: 'linear', angle: 180, stops: [
      { position: null, length, color: [1, 0, 0, 1] },
      { offset: 1, color: [0, 0, 1, 1] },
    ] };
    const scene = repeatScene({ fontSize: 20, backgroundLayers: [{ type: 'gradient', gradient: grad }] });
    const doc = baseDoc();
    doc.tables.gradients = [linearRow(180, [stopUnit(unitEnum, 2, [1, 0, 0, 1]), stopPct(100, [0, 0, 1, 1])])];
    doc.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
    const result = runScene(scene, doc, kernel, { rootFontSize: 16, maxGradientRepeatTiles: 512 });
    assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
    assertParity(scene, result, 'ch unresolved stop');
    const stops = gradTableStops(kernel, result);
    f32Close(stops[0].offset, 0, 1e-6, 'unresolved first stop -> 0');
    f32Close(stops[1].offset, 1, 1e-6);
    freeHandle(kernel, result);
  }
  // Repeating ch stop -> length-stop-unresolved fallback flags 8.
  {
    const grad = { kind: 'linear', angle: 90, repeating: true, stops: [
      { position: null, length: { value: 2, unit: 'ch' }, color: [1, 0, 0, 1] },
      { offset: 1, color: [0, 0, 1, 1] },
    ] };
    const scene = repeatScene({ fontSize: 20, backgroundLayers: [{ type: 'gradient', gradient: grad }] });
    const doc = baseDoc();
    doc.tables.gradients = [linearRow(90, [stopUnit(9, 2, [1, 0, 0, 1]), stopPct(100, [0, 0, 1, 1])], 4)];
    doc.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
    const result = runScene(scene, doc, kernel, { rootFontSize: 16, maxGradientRepeatTiles: 512 });
    assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
    assertParity(scene, result, 'repeating ch length-stop-unresolved fallback');
    const rows = itemRows(kernel, result);
    assert.equal(rows.length, 1);
    assert.equal(rows[0][ITEM_OFF.FLAGS], 8);
    assert.equal(bgInfoRows(result)[0][BG_INFO.FALLBACK], FALLBACK.LENGTH_STOP_UNRESOLVED);
    freeHandle(kernel, result);
  }
});

// ---------------------------------------------------------------------------
// 5. Negatives: retired feature codes, legacy word 108, invalid context
// ---------------------------------------------------------------------------

abiV6Test('abi-v6 negatives: conic/repeating no longer fail closed; legacy word 108 conic stays feature 1', () => {
  const kernel = abiV6Kernel();
  // Conic + tiled + clipped build successfully under abi-v6 (features 19/22/23
  // retired).
  const b = new SceneBuilder({ width: 300, height: 200 });
  b.addElement({
    nodeId: 6,
    rect: [0, 0, 100, 100],
    style: {
      bgLayersRef: 0,
      backgroundLayers: [
        { type: 'gradient', gradient: { type: 'conic', angle: 0, stops: [{ color: [1, 0, 0, 1], position: 0 }, { color: [0, 0, 1, 1], position: 1 }] } },
        { type: 'gradient', gradient: { kind: 'linear', angle: 90, repeating: true, stops: [{ offset: 0.2, color: [1, 0, 0, 1] }, { offset: 0.6, color: [0, 0, 1, 1] }] } },
      ],
    },
  });
  const scene = b.buildJsScene();
  scene.tables.styles[styleRowOffset(scene.tables, 0) + 114] = 1;
  const doc = baseDoc();
  doc.tables.gradients = [
    conicRow(0, {}, [stopPct(0, [1, 0, 0, 1]), stopPct(100, [0, 0, 1, 1])]),
    linearRow(90, [stopPct(20, [1, 0, 0, 1]), stopPct(60, [0, 0, 1, 1])], 4),
  ];
  doc.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 }), bgLayer({ gradientRef: 2 })] }];
  const result = runScene(scene, doc, kernel, { rootFontSize: 16, maxGradientRepeatTiles: 512 });
  assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
  const rows = itemRows(kernel, result);
  // Reverse layer order: tiled linear tiles (3) then the conic item.
  assert.equal(rows.length, 4);
  assert.equal(rows[3][ITEM_OFF.KIND], 10);
  freeHandle(kernel, result);

  // Conic angle in radians -> unsupported feature 7.
  const docRad = baseDoc();
  docRad.tables.gradients = [{
    ...conicRow(0, {}, [stopPct(0, [1, 0, 0, 1]), stopPct(100, [0, 0, 1, 1])]),
    angle: len(2, 1.5),
  }];
  docRad.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
  const r7 = runScene(scene, docRad, kernel, { rootFontSize: 16, maxGradientRepeatTiles: 512 });
  assert.equal(r7.status, STATUS_UNSUPPORTED_FEATURE);
  assert.equal(r7.unsupportedFeature, 7);
  freeHandle(kernel, r7);

  // Legacy word 108 conic row -> feature 1 (unchanged legacy path).
  const bLegacy = new SceneBuilder({ width: 300, height: 200 });
  bLegacy.addElement({ nodeId: 6, rect: [0, 0, 40, 40], style: { gradRef: 0 } });
  const legacyScene = bLegacy.buildJsScene();
  const docLegacy = baseDoc();
  docLegacy.tables.gradients = [conicRow(0, {}, [stopPct(0, [1, 0, 0, 1]), stopPct(100, [0, 0, 1, 1])])];
  const r1 = runScene(legacyScene, docLegacy, kernel, { rootFontSize: 16, maxGradientRepeatTiles: 512 });
  assert.equal(r1.status, STATUS_UNSUPPORTED_FEATURE);
  assert.equal(r1.unsupportedFeature, 1);
  freeHandle(kernel, r1);
});

abiV6Test('abi-v6 negatives: set_context rejects NaN/Inf/negative root font size and clamps tiles', () => {
  const kernel = abiV6Kernel();
  const handle = kernel.wasm.air_render_session_new();
  assert.equal(kernel.wasm.air_render_set_context(0, 16, 512), 1, 'invalid handle');
  assert.equal(kernel.wasm.air_render_set_context(handle, Number.NaN, 512), 4);
  assert.equal(kernel.wasm.air_render_set_context(handle, Infinity, 512), 4);
  assert.equal(kernel.wasm.air_render_set_context(handle, -1, 512), 4);
  assert.equal(kernel.wasm.air_render_set_context(handle, 32, 0), 0);
  assert.equal(kernel.wasm.air_render_set_context(handle, 0, 99999), 0);
  kernel.wasm.air_render_session_free(handle);
});

// ---------------------------------------------------------------------------
// 6. Packed instance parity for conic (aExtra / aUVRect / aParams)
// ---------------------------------------------------------------------------

abiV6Test('abi-v6: conic item packs to the same instance fields as the JS M900 conic item', () => {
  const kernel = abiV6Kernel();
  const conicGrad = {
    type: 'conic',
    angle: -90,
    descriptor: null,
    stops: [
      { color: [1, 0, 0, 1], position: 0.4 },
      { color: [0, 0, 0, 0.14], position: 0 },
    ],
  };
  const b = new SceneBuilder({ width: 300, height: 200 });
  b.addElement({ nodeId: 6, rect: [0, 0, 44, 44], style: { bgLayersRef: 0, backgroundLayers: [{ type: 'gradient', gradient: conicGrad }] } });
  const scene = b.buildJsScene();
  scene.tables.styles[styleRowOffset(scene.tables, 0) + 114] = 1;
  const doc = baseDoc();
  doc.tables.gradients = [conicRow(-90, {}, [stopPct(40, [1, 0, 0, 1]), stopPct(0, [0, 0, 0, 0.14])])];
  doc.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 })] }];
  const result = runScene(scene, doc, kernel, { rootFontSize: 16, maxGradientRepeatTiles: 512 });
  assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
  const instanceCount = kernel.wasm.air_render_instance_count(result.handle);
  assert.equal(instanceCount, 1);
  const ptr = kernel.wasm.air_render_instances_ptr(result.handle);
  const inst = new Float32Array(kernel.wasm.memory.buffer, ptr, instanceCount * 44).slice();
  assert.equal(inst[20], 10, 'aParams kind 10');
  assert.equal(inst[22], -1, 'aParams aux');
  assert.equal(inst[23], 0, 'aParams flags');
  assert.equal(inst[24], -90, 'aExtra fromAngleDeg');
  f32Close(inst[25], 22, 1e-4, 'aExtra centerX');
  f32Close(inst[26], 22, 1e-4, 'aExtra centerY');
  assert.equal(inst[27], 0, 'aExtra borderWidth');
  assert.equal(inst[36], 0, 'aUVRect stopBase');
  assert.equal(inst[37], 2, 'aUVRect stopCount');

  // Cross-check the JS M900 packing of the converted item yields the same
  // aExtra / aUVRect / aParams shape (stopBase 0 for the first interned group).
  const plan = buildRenderPlan({ root: scene.root, styleOf: scene.styleOf, layoutOf: scene.layoutOf, sideTables: scene.sideTables, viewport: scene.viewport });
  const info = new Map([['6|', { geometry: null, conic: new Map([[0, conicProceduralParams(conicGrad)]]), viewport: scene.viewport }]]);
  const jsItem = applyBackgroundGeometryToPlan(plan, info).plan.items[0];
  const jsFields = renderPlanItemToInstanceFields(jsItem);
  assert.deepEqual(jsFields.aParams, [10, 0, -1, 0]);
  assert.deepEqual(jsFields.aExtra, [-90, 22, 22, 0]);
  assert.deepEqual(jsFields.aUVRect, [0, 2, 0, 0]);
  freeHandle(kernel, result);
});
