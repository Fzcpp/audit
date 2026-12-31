// M488 COMP-1b: abi-v12 conic procedural-params table — for every conic
// `backgroundLayers` layer (UST1 gradient kinds 3 / 6) the kernel computes the
// JS `conicProceduralParams` shape from the staged `backgroundLayers` /
// `gradients` side tables and exposes it through
// `air_render_bg_conic_count` / `_ptr` / `_stride_floats` (header stride 16
// f32: `[nodeId, layerIndex, layerCount, gradientKind, flags, fromAngleDeg,
// angleDeg, centerX unit/value/pxTerm/0, centerY unit/value/pxTerm/0,
// stopCount]`, followed by `stopCount` 8-float stop rows `[offset, r, g, b, a,
// flags, 0, 0]`).
//
// The committed feature-off `dist/` structure checks never skip. The feature
// wasm checks skip unless `out/abi-v12/audit_render_plan_kernel.wasm` is built
// (same pattern as the abi-v10 / abi-v11 suites).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import { conicProceduralParams } from '../../src/air-assembly/background-geometry.mjs';
import { REPO_ROOT, SceneBuilder, runKernelTables } from './helpers.mjs';

const ABI_V12_WASM_PATH = process.env.AUDIT_RENDER_ABI_V12_WASM
  || path.join(REPO_ROOT, 'out', 'abi-v12', 'audit_render_plan_kernel.wasm');
const ABI_V12_SKIP = existsSync(ABI_V12_WASM_PATH)
  ? false
  : `abi-v12 wasm not built at ${ABI_V12_WASM_PATH} (cargo build --offline --locked --release --target wasm32-unknown-unknown --features abi-v12 --manifest-path crates/audit-render-plan-kernel/Cargo.toml, then copy to out/abi-v12/audit_render_plan_kernel.wasm)`;

const COMMITTED_DIST_PATH = path.join(
  REPO_ROOT, 'crates', 'audit-render-plan-kernel', 'dist', 'audit_render_plan_kernel.wasm',
);

function abiV12Test(name, fn) {
  test(name, { skip: ABI_V12_SKIP }, fn);
}

const STATUS_OK = 0;
const BG_CONIC_STRIDE_FLOATS = 16;
const BG_CONIC_STOP_STRIDE_FLOATS = 8;
const BG_CONIC_OFF = Object.freeze({
  NODE_ID: 0,
  LAYER_INDEX: 1,
  LAYER_COUNT: 2,
  KIND: 3,
  FLAGS: 4,
  FROM_ANGLE_DEG: 5,
  ANGLE_DEG: 6,
  CENTER_X: 7,
  CENTER_Y: 11,
  STOP_COUNT: 15,
});
const BG_CONIC_STOP_OFF = Object.freeze({
  OFFSET: 0,
  COLOR: 1,
  FLAGS: 5,
});
const BG_CONIC_FLAG = Object.freeze({
  REPEATING: 1 << 0,
  FROM_ANGLE_NULL: 1 << 1,
  CENTER_X_FALLBACK: 1 << 2,
  CENTER_Y_FALLBACK: 1 << 3,
});
const BG_CONIC_STOP_FLAG = Object.freeze({
  OFFSET_UNRESOLVED: 1 << 0,
});

let kernelPromise = null;
function abiV12Kernel() {
  if (!kernelPromise) {
    const bytes = readFileSync(ABI_V12_WASM_PATH);
    const module = new WebAssembly.Module(bytes);
    kernelPromise = {
      bytes,
      module,
      imports: WebAssembly.Module.imports(module),
      exports: WebAssembly.Module.exports(module),
      wasm: new WebAssembly.Instance(module, {}).exports,
    };
  }
  return kernelPromise;
}

const len = (unit, value, pxTerm = 0) => ({ unit, value, pxTerm });
const unsetLen = () => len(0, 0, 0);
const unsetAxis = () => ({ kind: 0, keyword: 0, unit: 0, value: 0, pxTerm: 0 });
const stopPct = (pct, color) => ({ offset: len(2, pct), color });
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

function readProtocolError(kernel, handle) {
  const length = kernel.wasm.air_render_protocol_error_len(handle);
  if (length === 0) return '';
  const ptr = kernel.wasm.air_render_protocol_error_ptr(handle);
  return new TextDecoder().decode(new Uint8Array(kernel.wasm.memory.buffer, ptr, length).slice());
}

/**
 * Walk the flat conic table: `count` headers, each followed by its
 * `stopCount` 8-float stop rows. The wasm has no byte-length export, so the
 * payload size is derived by walking headers.
 */
function readConicTable(kernel, handle) {
  const e = kernel.wasm;
  const count = e.air_render_bg_conic_count(handle) >>> 0;
  if (count === 0) return [];
  const base = e.air_render_bg_conic_ptr(handle) >>> 0;
  const all = new Float32Array(e.memory.buffer, base);
  let offset = 0;
  const headers = [];
  for (let h = 0; h < count; h += 1) {
    const header = Array.from(all.subarray(offset, offset + BG_CONIC_STRIDE_FLOATS));
    offset += BG_CONIC_STRIDE_FLOATS;
    const stopCount = Math.round(header[BG_CONIC_OFF.STOP_COUNT]);
    const stops = [];
    for (let s = 0; s < stopCount; s += 1) {
      stops.push(Array.from(all.subarray(offset, offset + BG_CONIC_STOP_STRIDE_FLOATS)));
      offset += BG_CONIC_STOP_STRIDE_FLOATS;
    }
    headers.push({ header, stops });
  }
  return headers;
}

function f32Close(actual, expected, eps = 1e-4, label = '') {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${label}: got ${actual} expected ${expected} (|diff| ${Math.abs(actual - expected)})`,
  );
}

function runConic(kernel, grad, layerOverrides = {}) {
  const b = new SceneBuilder({ width: 300, height: 200 });
  b.addElement({ nodeId: 41, rect: [10, 20, 100, 80], style: { bgLayersRef: 0 } });
  const scene = b.buildJsScene();
  scene.tables.styles[114] = 1;
  const doc = baseDoc();
  doc.tables.gradients = [grad];
  doc.tables.backgroundLayers = [{ layers: [bgLayer(layerOverrides)] }];
  const result = runKernelTables(kernel, scene.viewport, scene.tables, {
    ust1Words: encodeDoc(doc),
  });
  return result;
}

// ---------------------------------------------------------------------------
// Committed feature-off dist structure (never skips)
// ---------------------------------------------------------------------------

test('abi-v12: committed feature-off dist stays 46 exports / 43 functions / 0 imports (no abi-v12 exports)', () => {
  const bytes = readFileSync(COMMITTED_DIST_PATH);
  const module = new WebAssembly.Module(bytes);
  const exports = WebAssembly.Module.exports(module);
  const imports = WebAssembly.Module.imports(module);
  const functions = exports.filter((e) => e.kind === 'function').map((e) => e.name);
  assert.equal(imports.length, 0, '0 imports');
  assert.equal(functions.length, 43, '43 function exports');
  assert.equal(exports.length, 46, '46 total exports');
  for (const name of [
    'air_render_bg_conic_count',
    'air_render_bg_conic_ptr',
    'air_render_bg_conic_stride_floats',
  ]) {
    assert.ok(!functions.includes(name), `feature-off dist must not export ${name}`);
  }
  const wasm = new WebAssembly.Instance(module, {}).exports;
  assert.equal(wasm.air_render_abi_version(), 3, 'abi version 3');
  assert.equal(wasm.air_render_item_stride_floats(), 72);
  assert.equal(wasm.air_render_instance_stride_floats(), 44);
  assert.equal(wasm.air_render_batch_stride_u32(), 8);
});

// ---------------------------------------------------------------------------
// Export surface / stride probes (feature wasm)
// ---------------------------------------------------------------------------

abiV12Test('abi-v12 surface: 94 functions / 97 exports, 0 imports, stride 16, abi version 3', () => {
  const kernel = abiV12Kernel();
  assert.equal(kernel.imports.length, 0);
  const funcExports = kernel.exports.filter((e) => e.kind === 'function').map((e) => e.name);
  assert.equal(funcExports.length, 94);
  assert.equal(kernel.exports.length, 97);
  for (const name of [
    'air_render_bg_conic_count',
    'air_render_bg_conic_ptr',
    'air_render_bg_conic_stride_floats',
  ]) {
    assert.ok(funcExports.includes(name), `missing export ${name}`);
  }
  // Lower-profile exports stay present.
  for (const name of [
    'air_render_bg_geometry_count',
    'air_render_bg_geometry_ptr',
    'air_render_bg_geometry_stride_floats',
    'air_render_filter_step_matrix_count',
    'air_render_filter_step_matrix_ptr',
    'air_render_filter_step_matrix_stride_floats',
    'air_render_bg_layer_info_count',
    'air_render_bg_layer_info_ptr',
    'air_render_bg_layer_info_stride_floats',
    'air_render_set_context',
    'air_render_abi_version',
  ]) {
    assert.ok(funcExports.includes(name), `missing lower-profile export ${name}`);
  }
  const e = kernel.wasm;
  assert.equal(e.air_render_abi_version(), 3);
  assert.equal(e.air_render_bg_conic_stride_floats(), BG_CONIC_STRIDE_FLOATS);
  // Existing table strides untouched.
  assert.equal(e.air_render_bg_geometry_stride_floats(), 24);
  assert.equal(e.air_render_bg_layer_info_stride_floats(), 12);
  assert.equal(e.air_render_filter_step_matrix_stride_floats(), 16);
  assert.equal(e.air_render_item_stride_floats(), 72);
  assert.equal(e.air_render_instance_stride_floats(), 44);
  assert.equal(e.air_render_batch_stride_u32(), 8);
  // Invalid handles fail closed.
  assert.equal(e.air_render_bg_conic_count(0), 0);
  assert.equal(e.air_render_bg_conic_count(999), 0);
  assert.equal(e.air_render_bg_conic_ptr(0), 0);
  assert.equal(e.air_render_bg_conic_ptr(999), 0);
});

// ---------------------------------------------------------------------------
// Conic procedural-params parity
// ---------------------------------------------------------------------------

abiV12Test('abi-v12 parity: conic layer emits header + stop rows matching conicProceduralParams', () => {
  const kernel = abiV12Kernel();
  const grad = conicRow(45, { x: len(2, 30), y: len(2, 70) }, [
    stopPct(0, [1, 0, 0, 1]),
    stopPct(100, [0, 0, 1, 1]),
  ]);
  const result = runConic(kernel, grad);
  assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
  const table = readConicTable(kernel, result.handle);
  assert.equal(table.length, 1, 'one conic header');
  const { header, stops } = table[0];
  assert.equal(header[BG_CONIC_OFF.NODE_ID], 41);
  assert.equal(header[BG_CONIC_OFF.LAYER_INDEX], 0);
  assert.equal(header[BG_CONIC_OFF.LAYER_COUNT], 1);
  assert.equal(header[BG_CONIC_OFF.KIND], 3);
  assert.equal(header[BG_CONIC_OFF.FLAGS], 0);
  f32Close(header[BG_CONIC_OFF.FROM_ANGLE_DEG], 45, 1e-6, 'fromAngleDeg');
  f32Close(header[BG_CONIC_OFF.ANGLE_DEG], 45, 1e-6, 'angleDeg');
  assert.equal(header[BG_CONIC_OFF.CENTER_X], 2, 'centerX % unit');
  f32Close(header[BG_CONIC_OFF.CENTER_X + 1], 30, 1e-6, 'centerX value');
  assert.equal(header[BG_CONIC_OFF.CENTER_X + 2], 0, 'centerX pxTerm');
  assert.equal(header[BG_CONIC_OFF.CENTER_Y], 2, 'centerY % unit');
  f32Close(header[BG_CONIC_OFF.CENTER_Y + 1], 70, 1e-6, 'centerY value');
  assert.equal(header[BG_CONIC_OFF.STOP_COUNT], 2);
  assert.equal(stops.length, 2);
  f32Close(stops[0][BG_CONIC_STOP_OFF.OFFSET], 0, 1e-6, 'stop0 offset');
  f32Close(stops[1][BG_CONIC_STOP_OFF.OFFSET], 1, 1e-6, 'stop1 offset');
  assert.deepEqual(stops[0].slice(BG_CONIC_STOP_OFF.COLOR, BG_CONIC_STOP_OFF.COLOR + 4), [1, 0, 0, 1]);
  assert.deepEqual(stops[1].slice(BG_CONIC_STOP_OFF.COLOR, BG_CONIC_STOP_OFF.COLOR + 4), [0, 0, 1, 1]);
  for (const stop of stops) assert.equal(stop[BG_CONIC_STOP_OFF.FLAGS], 0, 'no stop flags');
  kernel.wasm.air_render_session_free(result.handle);
});

abiV12Test('abi-v12: omitted from angle + repeating kind 6 set flags; negative angle wraps', () => {
  const kernel = abiV12Kernel();
  {
    const grad = conicRow(6, {}, [
      stopPct(10, [1, 0, 0, 1]),
      stopPct(20, [0, 0, 1, 1]),
    ], 6);
    grad.angle = unsetLen();
    const result = runConic(kernel, grad);
    assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
    const { header, stops } = readConicTable(kernel, result.handle)[0];
    assert.equal(header[BG_CONIC_OFF.KIND], 6);
    const flags = header[BG_CONIC_OFF.FLAGS];
    assert.notEqual(flags & BG_CONIC_FLAG.REPEATING, 0, 'repeating flag');
    assert.notEqual(flags & BG_CONIC_FLAG.FROM_ANGLE_NULL, 0, 'from-angle null flag');
    assert.notEqual(flags & BG_CONIC_FLAG.CENTER_X_FALLBACK, 0, 'centerX fallback');
    assert.notEqual(flags & BG_CONIC_FLAG.CENTER_Y_FALLBACK, 0, 'centerY fallback');
    assert.equal(header[BG_CONIC_OFF.FROM_ANGLE_DEG], 0);
    assert.equal(header[BG_CONIC_OFF.ANGLE_DEG], 0);
    assert.equal(header[BG_CONIC_OFF.CENTER_X], 0, 'fallback centerX unit');
    assert.equal(header[BG_CONIC_OFF.CENTER_Y], 0, 'fallback centerY unit');
    f32Close(stops[0][BG_CONIC_STOP_OFF.OFFSET], 0.1, 1e-6, 'stop0 10%');
    f32Close(stops[1][BG_CONIC_STOP_OFF.OFFSET], 0.2, 1e-6, 'stop1 20%');
    kernel.wasm.air_render_session_free(result.handle);
  }
  {
    const grad = conicRow(-90, { x: len(3, 2), y: len(4, 1.5) }, [
      stopPct(0, [1, 0, 0, 1]),
      stopPct(100, [0, 0, 1, 1]),
    ]);
    const result = runConic(kernel, grad);
    assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
    const { header } = readConicTable(kernel, result.handle)[0];
    f32Close(header[BG_CONIC_OFF.FROM_ANGLE_DEG], -90, 1e-6, 'raw from angle');
    f32Close(header[BG_CONIC_OFF.ANGLE_DEG], 270, 1e-6, 'wrapped angle');
    assert.equal(header[BG_CONIC_OFF.CENTER_X], 3, 'em unit');
    f32Close(header[BG_CONIC_OFF.CENTER_X + 1], 2, 1e-6, 'em value');
    assert.equal(header[BG_CONIC_OFF.CENTER_Y], 4, 'rem unit');
    f32Close(header[BG_CONIC_OFF.CENTER_Y + 1], 1.5, 1e-6, 'rem value');
    kernel.wasm.air_render_session_free(result.handle);
  }
});

abiV12Test('abi-v12: stop fixup mirrors JS fixupConicStops (length stops unresolved, omitted spread, clamp)', () => {
  const kernel = abiV12Kernel();
  const grad = conicRow(0, {}, [
    stopPct(40, [1, 0, 0, 1]),
    stopUnit(1, 10, [0, 1, 0, 1]),
    stopUnit(0, 0, [0, 0, 1, 1]),
    stopPct(20, [1, 1, 0, 1]),
  ]);
  const result = runConic(kernel, grad);
  assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
  const { header, stops } = readConicTable(kernel, result.handle)[0];
  assert.equal(header[BG_CONIC_OFF.STOP_COUNT], 4);
  f32Close(stops[0][BG_CONIC_STOP_OFF.OFFSET], 0.4, 1e-6, 'stop0 40%');
  assert.equal(stops[1][BG_CONIC_STOP_OFF.FLAGS], BG_CONIC_STOP_FLAG.OFFSET_UNRESOLVED, 'length stop unresolved');
  assert.equal(stops[1][BG_CONIC_STOP_OFF.OFFSET], 0);
  // JS fixupConicStops: omitted stop2 spreads between before=0.4 and
  // after=0.2 -> 0.2, then the clamp pass lifts it (and stop3) to 0.4.
  f32Close(stops[2][BG_CONIC_STOP_OFF.OFFSET], 0.4, 1e-6, 'stop2 spread+clamp');
  f32Close(stops[3][BG_CONIC_STOP_OFF.OFFSET], 0.4, 1e-6, 'stop3 clamp');
  assert.equal(stops[2][BG_CONIC_STOP_OFF.FLAGS], 0);
  kernel.wasm.air_render_session_free(result.handle);
});

abiV12Test('abi-v12: only conic layers emit rows; linear layer emits none; empty/failed builds clear the table', () => {
  const kernel = abiV12Kernel();
  // Linear gradient layer -> no conic rows.
  {
    const grad = conicRow(90, {}, [
      stopPct(0, [1, 0, 0, 1]),
      stopPct(100, [0, 0, 1, 1]),
    ], 1);
    const result = runConic(kernel, grad);
    assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
    assert.equal(kernel.wasm.air_render_bg_conic_count(result.handle), 0);
    kernel.wasm.air_render_session_free(result.handle);
  }
  // No backgroundLayers row at all -> empty.
  {
    const b = new SceneBuilder({ width: 200, height: 120 });
    b.addElement({ nodeId: 1, rect: [0, 0, 100, 60], style: { bgColor: [1, 0, 0, 1] } });
    const scene = b.buildJsScene();
    const result = runKernelTables(kernel, scene.viewport, scene.tables, {});
    assert.equal(result.status, STATUS_OK);
    assert.equal(kernel.wasm.air_render_bg_conic_count(result.handle), 0);
    kernel.wasm.air_render_session_free(result.handle);
  }
  // Build then fail on a NaN viewport: table cleared.
  {
    const grad = conicRow(45, { x: len(2, 50), y: len(2, 50) }, [
      stopPct(0, [1, 0, 0, 1]),
      stopPct(100, [0, 0, 1, 1]),
    ]);
    const result = runConic(kernel, grad);
    assert.equal(result.status, STATUS_OK);
    assert.equal(kernel.wasm.air_render_bg_conic_count(result.handle), 1);
    assert.equal(kernel.wasm.air_render_set_viewport(result.handle, Number.NaN, 200, 1, 0, 0), STATUS_OK);
    assert.notEqual(kernel.wasm.air_render_build(result.handle), STATUS_OK);
    assert.equal(kernel.wasm.air_render_bg_conic_count(result.handle), 0);
    kernel.wasm.air_render_session_free(result.handle);
  }
});

abiV12Test('abi-v12 fail-closed: unsupported angle unit / auto stop unit reject as feature 7', () => {
  const kernel = abiV12Kernel();
  // Radian angle unit (2) is not a rev-0 conic angle unit -> feature 7.
  {
    const grad = conicRow(0, {}, [
      stopPct(0, [1, 0, 0, 1]),
      stopPct(100, [0, 0, 1, 1]),
    ]);
    grad.angle = len(2, 1);
    const result = runConic(kernel, grad);
    assert.equal(result.status, 3, 'STATUS_UNSUPPORTED_FEATURE');
    assert.equal(kernel.wasm.air_render_unsupported_feature(result.handle), 7, 'feature 7 background layers');
    assert.equal(kernel.wasm.air_render_bg_conic_count(result.handle), 0);
    kernel.wasm.air_render_session_free(result.handle);
  }
  // Auto keyword (7) stop unit -> feature 7.
  {
    const grad = conicRow(0, {}, [
      stopUnit(7, 0, [1, 0, 0, 1]),
      stopPct(100, [0, 0, 1, 1]),
    ]);
    const result = runConic(kernel, grad);
    assert.equal(result.status, 3, 'STATUS_UNSUPPORTED_FEATURE');
    assert.equal(kernel.wasm.air_render_unsupported_feature(result.handle), 7, 'feature 7 background layers');
    kernel.wasm.air_render_session_free(result.handle);
  }
});

abiV12Test('abi-v12 parity: omitted-endpoint stop fixup matches JS conicProceduralParams (review r1 P1)', () => {
  const kernel = abiV12Kernel();
  const color = { r: 1, g: 0, b: 0, a: 1 };
  const pct = (p) => ({ color, position: p });
  const omit = () => ({ color, position: null });
  const lengthStop = () => ({ color, position: null, length: { value: 10, unit: 'px' } });
  // Each case: JS oracle stop list (resolver shape), matching UST1 stops,
  // and the expected fixed-up offsets (`null` = unresolved length stop).
  const cases = [
    {
      label: 'omitted, omitted',
      jsStops: [omit(), omit()],
      ust1Stops: [stopUnit(0, 0, [1, 0, 0, 1]), stopUnit(0, 0, [1, 0, 0, 1])],
      expected: [0, 1],
    },
    {
      label: 'omitted, 40%',
      jsStops: [omit(), pct(0.4)],
      ust1Stops: [stopUnit(0, 0, [1, 0, 0, 1]), stopPct(40, [1, 0, 0, 1])],
      expected: [0, 0.4],
    },
    {
      label: '40%, omitted, omitted',
      jsStops: [pct(0.4), omit(), omit()],
      ust1Stops: [stopPct(40, [1, 0, 0, 1]), stopUnit(0, 0, [1, 0, 0, 1]), stopUnit(0, 0, [1, 0, 0, 1])],
      expected: [0.4, 0.7, 1],
    },
    {
      label: 'omitted, 40%, omitted',
      jsStops: [omit(), pct(0.4), omit()],
      ust1Stops: [stopUnit(0, 0, [1, 0, 0, 1]), stopPct(40, [1, 0, 0, 1]), stopUnit(0, 0, [1, 0, 0, 1])],
      expected: [0, 0.4, 1],
    },
    {
      label: 'length, omitted',
      jsStops: [lengthStop(), omit()],
      ust1Stops: [stopUnit(1, 10, [1, 0, 0, 1]), stopUnit(0, 0, [1, 0, 0, 1])],
      expected: [null, 1],
    },
  ];
  for (const c of cases) {
    // JS oracle: real conicProceduralParams -> fixupConicStops.
    const oracle = conicProceduralParams({ type: 'conic', angle: 0, descriptor: null, stops: c.jsStops });
    assert.ok(oracle, `${c.label}: JS oracle params`);
    assert.deepEqual(
      oracle.stops.map((s) => s.offset),
      c.expected,
      `${c.label}: JS oracle offsets`,
    );
    // Kernel table parity.
    const grad = conicRow(0, {}, c.ust1Stops);
    const result = runConic(kernel, grad);
    assert.equal(result.status, STATUS_OK, `${c.label}: ${readProtocolError(kernel, result.handle)}`);
    const { stops } = readConicTable(kernel, result.handle)[0];
    assert.equal(stops.length, c.expected.length, `${c.label}: kernel stop count`);
    for (let i = 0; i < c.expected.length; i += 1) {
      const want = c.expected[i];
      const flags = stops[i][BG_CONIC_STOP_OFF.FLAGS];
      if (want === null) {
        assert.equal(flags, BG_CONIC_STOP_FLAG.OFFSET_UNRESOLVED, `${c.label}: stop ${i} unresolved flag`);
        assert.equal(stops[i][BG_CONIC_STOP_OFF.OFFSET], 0, `${c.label}: stop ${i} unresolved offset word`);
      } else {
        assert.equal(flags, 0, `${c.label}: stop ${i} resolved flag`);
        f32Close(stops[i][BG_CONIC_STOP_OFF.OFFSET], want, 1e-6, `${c.label}: stop ${i} offset`);
      }
    }
    kernel.wasm.air_render_session_free(result.handle);
  }
});

abiV12Test('abi-v12: multiple layers keep layerIndex/layerCount and linear (calc) center carries pxTerm', () => {
  const kernel = abiV12Kernel();
  const b = new SceneBuilder({ width: 300, height: 200 });
  b.addElement({ nodeId: 41, rect: [10, 20, 100, 80], style: { bgLayersRef: 0 } });
  const scene = b.buildJsScene();
  scene.tables.styles[114] = 1;
  const doc = baseDoc();
  doc.tables.gradients = [
    conicRow(90, {}, [stopPct(0, [1, 0, 0, 1]), stopPct(100, [0, 0, 1, 1])], 1),
    conicRow(30, { x: len(8, 10, 2), y: len(2, 30) }, [
      stopPct(0, [0, 1, 0, 1]),
      stopPct(100, [0, 0, 1, 1]),
    ]),
  ];
  doc.tables.backgroundLayers = [{ layers: [bgLayer({ gradientRef: 1 }), bgLayer({ gradientRef: 2 })] }];
  const result = runKernelTables(kernel, scene.viewport, scene.tables, {
    ust1Words: encodeDoc(doc),
  });
  assert.equal(result.status, STATUS_OK, readProtocolError(kernel, result.handle));
  const table = readConicTable(kernel, result.handle);
  assert.equal(table.length, 1, 'only the conic layer (index 1) emits a row');
  const { header } = table[0];
  assert.equal(header[BG_CONIC_OFF.LAYER_INDEX], 1);
  assert.equal(header[BG_CONIC_OFF.LAYER_COUNT], 2);
  assert.equal(header[BG_CONIC_OFF.KIND], 3);
  f32Close(header[BG_CONIC_OFF.FROM_ANGLE_DEG], 30, 1e-6, 'from angle');
  assert.equal(header[BG_CONIC_OFF.CENTER_X], 8, 'linear unit code');
  f32Close(header[BG_CONIC_OFF.CENTER_X + 1], 10, 1e-6, 'pct coefficient');
  f32Close(header[BG_CONIC_OFF.CENTER_X + 2], 2, 1e-6, 'pxTerm');
  assert.equal(header[BG_CONIC_OFF.CENTER_Y], 2);
  f32Close(header[BG_CONIC_OFF.CENTER_Y + 1], 30, 1e-6, 'centerY %');
  kernel.wasm.air_render_session_free(result.handle);
});
