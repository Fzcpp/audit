// M462 HOOKS-1 phase A: optional wasm-level parity test for the `hooks-v1` slice.
//
// Runs against a feature-built layout kernel wasm (env
// AUDIT_LAYOUT_HOOKS_V1_WASM or out/hooks-v1/audit_layout_kernel.wasm, built
// with `cargo build --release --offline --locked --target wasm32-unknown-unknown
// --features hooks-v1`); skips cleanly on a checkout without the artifact.
//
// Covers:
// - 36 `air_layout_*` exports (34 default + 2 hooks-v1) and 0 imports;
// - stride constant 16 u32 words and `air_layout_set_layout_extras` accepting
//   the JS `encodeLayoutExtrasStream` word stream;
// - extras-driven margin-auto centering and math decomposition;
// - atomic keep-old on malformed streams;
// - layout-output parity between the committed default dist and the hooks-v1
//   artifact on a scene without extras.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import {
  encodeLayoutExtrasStream,
  LAYOUT_EXTRAS_F32_UNSET,
  LAYOUT_EXTRAS_FLAG,
  LAYOUT_EXTRAS_MARGIN_BIT,
  LAYOUT_EXTRAS_MATH_PROPS,
  LAYOUT_EXTRAS_MATH_TYPES,
  LAYOUT_EXTRAS_STRIDE_U32,
} from '../../src/air-assembly/layout-options.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const OUT_WASM = path.join(AUDIT_DIR, 'out', 'hooks-v1', 'audit_layout_kernel.wasm');
const DEFAULT_WASM = path.join(AUDIT_DIR, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');

const HOOKS_EXPORTS = Object.freeze([
  'air_layout_layout_extras_stride_u32',
  'air_layout_set_layout_extras',
]);
const OUTPUT_STRIDE = 136;
const OUT_OFF_RECT_BORDER = 8;
const OUT_OFF_EXTERNAL = 132;

const STYLE_STRIDE = 128;

function f32Bits(value) {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setFloat32(0, value, true);
  return new DataView(buf).getUint32(0, true);
}

class Arena {
  constructor(api) {
    this.api = api;
    this.base = 0;
    this.cursor = 0;
    this.capacity = 0;
  }

  reset(bytes) {
    this.base = this.api.air_layout_input_ensure_capacity(bytes) >>> 0;
    assert.notEqual(this.base, 0, 'air_layout_input_ensure_capacity returned 0');
    this.capacity = this.api.air_layout_input_capacity() >>> 0;
    assert.ok(this.capacity >= bytes, `capacity ${this.capacity} < requested ${bytes}`);
    this.cursor = 0;
  }

  alloc(bytes, align = 4) {
    const a = Math.max(1, align);
    this.cursor = Math.ceil(this.cursor / a) * a;
    assert.ok(this.cursor + bytes <= this.capacity, `arena overflow ${this.cursor} + ${bytes} > ${this.capacity}`);
    const ptr = this.base + this.cursor;
    this.cursor += Math.max(bytes, 1);
    return ptr;
  }

  putU32(values) {
    const ptr = this.alloc(values.length * 4, 4);
    const view = new DataView(this.api.memory.buffer);
    for (let i = 0; i < values.length; i += 1) view.setUint32(ptr + i * 4, values[i] >>> 0, true);
    return ptr;
  }

  putI32(values) {
    const ptr = this.alloc(values.length * 4, 4);
    const view = new DataView(this.api.memory.buffer);
    for (let i = 0; i < values.length; i += 1) view.setInt32(ptr + i * 4, values[i] | 0, true);
    return ptr;
  }

  putF32(values) {
    const ptr = this.alloc(values.length * 4, 4);
    const view = new DataView(this.api.memory.buffer);
    for (let i = 0; i < values.length; i += 1) view.setFloat32(ptr + i * 4, values[i], true);
    return ptr;
  }

  putU16(values) {
    const ptr = this.alloc(values.length * 2, 2);
    const view = new DataView(this.api.memory.buffer);
    for (let i = 0; i < values.length; i += 1) view.setUint16(ptr + i * 2, values[i], true);
    return ptr;
  }

  putHeader(header) {
    const ptr = this.alloc(48, 4);
    const view = new DataView(this.api.memory.buffer);
    view.setUint32(ptr + 0, 2, true);
    view.setUint32(ptr + 4, 1, true);
    view.setFloat32(ptr + 8, header.viewport.w, true);
    view.setFloat32(ptr + 12, header.viewport.h, true);
    view.setFloat32(ptr + 16, 16, true);
    view.setUint32(ptr + 20, header.nodeCount, true);
    view.setUint32(ptr + 24, header.styleCount, true);
    view.setUint32(ptr + 28, 0, true);
    view.setUint32(ptr + 32, 0xffffffff, true);
    view.setFloat32(ptr + 36, 0, true);
    view.setFloat32(ptr + 40, 0, true);
    view.setFloat32(ptr + 44, 1, true);
    return ptr;
  }
}

async function loadApi(wasmPath) {
  if (!existsSync(wasmPath)) return null;
  const bytes = readFileSync(wasmPath);
  const module = new WebAssembly.Module(bytes);
  assert.equal(WebAssembly.Module.imports(module).length, 0, 'layout wasm must have 0 imports');
  const instance = await WebAssembly.instantiate(module, {});
  return instance.exports;
}

async function loadHooksApi() {
  return loadApi(process.env.AUDIT_LAYOUT_HOOKS_V1_WASM || OUT_WASM);
}

function styleBlock(width, zeroMargins) {
  const fields = { display: 'block' };
  if (width !== null) fields.width = { value: width, unit: 'px' };
  if (zeroMargins) {
    fields.marginTop = { value: 0, unit: 'px' };
    fields.marginRight = { value: 0, unit: 'px' };
    fields.marginBottom = { value: 0, unit: 'px' };
    fields.marginLeft = { value: 0, unit: 'px' };
  }
  return encodeStyleRecordV2(fields);
}

function stageSession(api, arena, { viewport, widths, zeroMargins }) {
  const handle = api.air_layout_session_new() >>> 0;
  assert.notEqual(handle, 0, 'session handle');
  const nodeCount = widths.length;
  const flat = new Uint32Array(nodeCount * STYLE_STRIDE);
  widths.forEach((width, index) => {
    flat.set(styleBlock(width, zeroMargins[index]), index * STYLE_STRIDE);
  });
  arena.reset(4096 + flat.length * 4 + nodeCount * 64);
  const headerPtr = arena.putHeader({ viewport, nodeCount, styleCount: nodeCount });
  const parentPtr = arena.putI32(Array.from({ length: nodeCount }, (_, row) => (row === 0 ? -1 : 0)));
  const stylePtr = arena.putU32(Array.from({ length: nodeCount }, (_, row) => row));
  const flagsPtr = arena.putU32(new Array(nodeCount).fill(0));
  const textRunPtr = arena.putU32(new Array(nodeCount).fill(0xffffffff));
  const intrinsicWPtr = arena.putF32(new Array(nodeCount).fill(0));
  const intrinsicHPtr = arena.putF32(new Array(nodeCount).fill(0));
  const colSpanPtr = arena.putU16(new Array(nodeCount).fill(1));
  const rowSpanPtr = arena.putU16(new Array(nodeCount).fill(1));
  const externalPtr = arena.putU32(Array.from({ length: nodeCount }, (_, row) => row));
  const styleTablePtr = arena.putU32(flat);
  const status = api.air_layout_set_tree(
    handle, headerPtr, parentPtr, stylePtr, flagsPtr, textRunPtr, intrinsicWPtr, intrinsicHPtr,
    colSpanPtr, rowSpanPtr, externalPtr, styleTablePtr,
  ) >>> 0;
  assert.equal(status, 0, 'set_tree status');
  return handle;
}

function relayout(api, arena, handle, { viewport, nodeCount }) {
  arena.reset(256);
  const headerPtr = arena.putHeader({ viewport, nodeCount, styleCount: nodeCount });
  const status = api.air_layout_relayout(handle, headerPtr, 0, 0) >>> 0;
  assert.equal(status, 0, 'relayout status');
}

function outputRows(api, handle) {
  const count = api.air_layout_output_count(handle) >>> 0;
  const ptr = api.air_layout_output_ptr(handle);
  assert.notEqual(ptr, 0, 'output ptr');
  const view = new DataView(api.memory.buffer);
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    const base = ptr + i * OUTPUT_STRIDE;
    rows.push({
      external: view.getUint32(base + OUT_OFF_EXTERNAL, true),
      x: view.getFloat32(base + OUT_OFF_RECT_BORDER, true),
      y: view.getFloat32(base + OUT_OFF_RECT_BORDER + 4, true),
      w: view.getFloat32(base + OUT_OFF_RECT_BORDER + 8, true),
      h: view.getFloat32(base + OUT_OFF_RECT_BORDER + 12, true),
    });
  }
  return rows;
}

function boxOf(rows, external) {
  const row = rows.find((entry) => entry.external === external);
  assert.ok(row, `output row ${external} missing`);
  return row;
}

function setExtras(api, arena, handle, rows) {
  if (rows.length === 0) return api.air_layout_set_layout_extras(handle, 0, 0) >>> 0;
  const words = encodeLayoutExtrasStream(rows);
  arena.reset(words.length * 4 + 64);
  const ptr = arena.putU32(words);
  return api.air_layout_set_layout_extras(handle, ptr, rows.length) >>> 0;
}

function emptyExtrasRow() {
  return { marginAuto: 0, tableSpanCol: 0, tableSpanRow: 0, textStyle: 0, lineHeightBits: 0, math: [], pseudoBefore: null, pseudoAfter: null };
}

test('M462 hooks-v1 wasm surface: 36 air_layout_* exports, stride 16, 0 imports', async (t) => {
  const api = await loadHooksApi();
  if (!api) {
    t.skip('hooks-v1 wasm artifact not built; run cargo build --release --target wasm32-unknown-unknown --features hooks-v1');
    return;
  }
  const airLayout = Object.keys(api).filter((name) => name.startsWith('air_layout_'));
  assert.equal(airLayout.length, 36, '36 air_layout_* = 34 default + 2 hooks-v1');
  for (const name of HOOKS_EXPORTS) assert.ok(airLayout.includes(name), `missing export ${name}`);
  assert.equal(api.air_layout_layout_extras_stride_u32() >>> 0, 16);
  assert.equal(LAYOUT_EXTRAS_STRIDE_U32, 16);
  assert.equal(Object.keys(api).filter((name) => name.startsWith('air_layout_')).length, 36);
});

test('M462 hooks-v1 wasm: extras drive margin-auto centering, math decomposition, and atomic keep-old', async (t) => {
  const api = await loadHooksApi();
  if (!api) {
    t.skip('hooks-v1 wasm artifact not built');
    return;
  }
  const arena = new Arena(api);
  const viewport = { w: 400, h: 300 };
  const handle = stageSession(api, arena, {
    viewport,
    widths: [200, 50],
    zeroMargins: [false, true],
  });
  relayout(api, arena, handle, { viewport, nodeCount: 2 });
  let rows = outputRows(api, handle);
  assert.ok(Math.abs(boxOf(rows, 1).x) < 0.01, `baseline child x=${boxOf(rows, 1).x}`);

  // margin-auto via extras (left+right auto on the 50px child inside 200px root).
  const marginRow = emptyExtrasRow();
  marginRow.marginAuto = LAYOUT_EXTRAS_MARGIN_BIT.LEFT | LAYOUT_EXTRAS_MARGIN_BIT.RIGHT;
  assert.equal(setExtras(api, arena, handle, [emptyExtrasRow(), marginRow]), 0, 'set extras status');
  relayout(api, arena, handle, { viewport, nodeCount: 2 });
  rows = outputRows(api, handle);
  assert.ok(Math.abs(boxOf(rows, 1).x - 75) < 0.01, `extras margin-auto child x=${boxOf(rows, 1).x}`);

  // Malformed stream (row_count mismatch) -> status 36 and old extras kept.
  const words = encodeLayoutExtrasStream([marginRow, marginRow]);
  arena.reset(words.length * 4 + 64);
  const ptr = arena.putU32(words);
  assert.equal(api.air_layout_set_layout_extras(handle, ptr, 1) >>> 0, 36);
  relayout(api, arena, handle, { viewport, nodeCount: 2 });
  rows = outputRows(api, handle);
  assert.ok(Math.abs(boxOf(rows, 1).x - 75) < 0.01, 'failed set keeps old extras');

  // Clear (row_count 0) restores x=0.
  assert.equal(setExtras(api, arena, handle, []), 0);
  relayout(api, arena, handle, { viewport, nodeCount: 2 });
  rows = outputRows(api, handle);
  assert.ok(Math.abs(boxOf(rows, 1).x) < 0.01, `cleared extras child x=${boxOf(rows, 1).x}`);
  api.air_layout_session_free(handle);

  // Math decomposition via extras: child width 10px -> min(50%, 300px) = 200px in 400px root.
  const mathHandle = stageSession(api, arena, {
    viewport,
    widths: [400, 10],
    zeroMargins: [false, false],
  });
  relayout(api, arena, mathHandle, { viewport, nodeCount: 2 });
  rows = outputRows(api, mathHandle);
  assert.ok(Math.abs(boxOf(rows, 1).w - 10) < 0.01, `baseline child w=${boxOf(rows, 1).w}`);
  const mathRow = emptyExtrasRow();
  mathRow.math = [{
    prop: LAYOUT_EXTRAS_MATH_PROPS.width,
    kind: LAYOUT_EXTRAS_MATH_TYPES.min,
    pxWord: LAYOUT_EXTRAS_F32_UNSET,
    pctWord: LAYOUT_EXTRAS_F32_UNSET,
    branches: [[f32Bits(10), f32Bits(50)], [f32Bits(300), f32Bits(0)]],
  }];
  assert.equal(setExtras(api, arena, mathHandle, [emptyExtrasRow(), mathRow]), 0);
  relayout(api, arena, mathHandle, { viewport, nodeCount: 2 });
  rows = outputRows(api, mathHandle);
  // min(calc(50% + 10px), 300px) over a 400px containing block = 210px.
  assert.ok(Math.abs(boxOf(rows, 1).w - 210) < 0.01, `extras math child w=${boxOf(rows, 1).w}`);
  api.air_layout_session_free(mathHandle);
});

test('M462 hooks-v1 wasm: layout output parity with the committed default dist (no extras)', async (t) => {
  const hooksApi = await loadHooksApi();
  if (!hooksApi) {
    t.skip('hooks-v1 wasm artifact not built');
    return;
  }
  const defaultApi = await loadApi(DEFAULT_WASM);
  assert.ok(defaultApi, 'committed default layout dist missing');
  assert.equal(typeof defaultApi.air_layout_set_layout_extras, 'undefined', 'default dist must not expose hooks-v1 exports');
  const viewport = { w: 400, h: 300 };
  const scene = { viewport, widths: [400, 120, 60], zeroMargins: [false, true, false] };
  const run = (api) => {
    const arena = new Arena(api);
    const handle = stageSession(api, arena, scene);
    relayout(api, arena, handle, { viewport, nodeCount: 3 });
    const rows = outputRows(api, handle);
    api.air_layout_session_free(handle);
    return rows;
  };
  assert.deepEqual(run(hooksApi), run(defaultApi), 'hooks-v1 kernel without extras must match default output');
});
