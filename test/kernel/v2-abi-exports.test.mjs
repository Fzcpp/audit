import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import {
  CORE_FUNCTION_EXPORT_COUNT_V5,
  CORE_REQUIRED_EXPORTS_V5,
} from '../../src/air-kernel-core/core-loader.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const WASM_PATH = path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm');
const FAF1_FIXTURE_PATH = path.join(AUDIT_DIR, 'crates', 'audit-layout-kernel', 'tests', 'fixtures', 'font_asset_v1.faf1');

const V2_ABI_VERSION = 2;
const HEADER_FULL = 1;
const FONT_ASSET_NONE = 0xffffffff;
const NONE_TEXT_RUN = 0xffffffff;
const NAN32 = 0x7fc00000;

const OUTPUT_STRIDE = 136;
const LINE_STRIDE = 40;
const TOUCHED_STRIDE = 4;
const TOUCHED_RANGE_STRIDE = 8;

const OUT_OFF_RECT_BORDER = 8;
const OUT_OFF_BASELINE_Y = 96;
const OUT_OFF_LINE_START = 100;
const OUT_OFF_LINE_COUNT = 104;
const OUT_OFF_FLAGS_OUT = 116;
const OUT_OFF_EXTERNAL_NODE_ID = 132;

const LINE_OFF_NODE_ROW = 0;
const LINE_OFF_LINE_INDEX = 4;
const LINE_OFF_START_CHAR = 8;
const LINE_OFF_END_CHAR = 12;
const LINE_OFF_X = 16;
const LINE_OFF_Y = 20;
const LINE_OFF_W = 24;
const LINE_OFF_H = 28;
const LINE_OFF_BASELINE_Y = 32;
const LINE_OFF_FLAGS = 36;

const PATCH_PARENT_INDEX = 1 << 0;
const PATCH_STYLE_ID = 1 << 1;
const PATCH_FLAGS = 1 << 2;
const PATCH_TEXT_RUN_ID = 1 << 3;
const PATCH_INTRINSIC_W = 1 << 4;
const PATCH_INTRINSIC_H = 1 << 5;
const PATCH_COL_SPAN = 1 << 6;
const PATCH_ROW_SPAN = 1 << 7;
const PATCH_EXTERNAL_NODE_ID = 1 << 8;

const SELECTOR_ROW = 0;
const SELECTOR_EXTERNAL = 1;

const ERR_OK = 0;
const ERR_INVALID_ABI_VERSION = 1;
const ERR_HEADER_FLAG_MODE = 3;
const ERR_INVALID_VIEWPORT = 4;
const ERR_TREE = 10;
const ERR_STYLE_DECODE = 11;
const ERR_STYLE_DELETE_UNSUPPORTED = 13;
const ERR_INVALID_TEXT_ENCODING = 15;
const ERR_INVALID_FONT_ASSET_ID = 22;
const ERR_FONT_ASSET_DECODE = 24;
const ERR_NULL_POINTER = 29;
const ERR_MISALIGNED_POINTER = 30;
const ERR_INVALID_HANDLE = 32;
const ERR_SESSION_NOT_READY = 33;
const ERR_INVALID_RECORD = 36;

const AIR_LAYOUT_EXPORTS = Object.freeze([
  'air_layout_abi_version',
  'air_layout_apply_delta',
  'air_layout_clip_count',
  'air_layout_clip_ptr',
  'air_layout_input_capacity',
  'air_layout_input_ensure_capacity',
  'air_layout_input_ptr',
  'air_layout_lines_count',
  'air_layout_lines_ptr',
  'air_layout_lines_stride',
  'air_layout_output_count',
  'air_layout_output_ptr',
  'air_layout_output_stride',
  'air_layout_pseudo_count',
  'air_layout_pseudo_ptr',
  'air_layout_register_font_asset',
  'air_layout_relayout',
  'air_layout_relayout_viewport',
  'air_layout_session_free',
  'air_layout_session_new',
  'air_layout_set_clip_shapes',
  'air_layout_set_pseudo_specs',
  'air_layout_set_side_tables',
  'air_layout_set_tree',
  'air_layout_set_tree_flat_styles',
  'air_layout_stage_text_run',
  'air_layout_sticky_count',
  'air_layout_sticky_ptr',
  'air_layout_touched_count',
  'air_layout_touched_ptr',
  'air_layout_touched_range_count',
  'air_layout_touched_range_stride',
  'air_layout_touched_ranges_ptr',
  'air_layout_touched_stride',
]);

function wasmBytes() {
  return readFileSync(WASM_PATH);
}

async function instantiateKernel() {
  const { instance } = await WebAssembly.instantiate(wasmBytes(), {});
  return instance.exports;
}

function makeArena(api) {
  let pos = 0;
  const view = () => new DataView(api.memory.buffer);
  return {
    reserve(bytes) {
      const base = api.air_layout_input_ensure_capacity(bytes + 64);
      assert.notEqual(base, 0, 'input scratch pointer must be non-null');
      assert.equal(base % 4, 0, 'input scratch pointer must be 4-byte aligned');
      pos = base;
    },
    alloc(bytes) {
      pos = (pos + 3) & ~3;
      const ptr = pos;
      pos += bytes;
      return ptr;
    },
    zero(ptr, bytes) {
      new Uint8Array(api.memory.buffer, ptr, bytes).fill(0);
    },
    writeBytes(ptr, bytes) {
      new Uint8Array(api.memory.buffer, ptr, bytes.length).set(bytes);
    },
    u32(ptr, value) {
      view().setUint32(ptr, value >>> 0, true);
    },
    i32(ptr, value) {
      view().setInt32(ptr, value | 0, true);
    },
    f32(ptr, value) {
      view().setFloat32(ptr, value, true);
    },
    u16(ptr, value) {
      view().setUint16(ptr, value, true);
    },
  };
}

function writeHeader(arena, ptr, opts) {
  const {
    abiVersion = V2_ABI_VERSION,
    flags = HEADER_FULL,
    viewportW = 300,
    viewportH = 200,
    rootFontSize = 16,
    nodeCount,
    styleCount,
    textRunCount = 0,
    fontAssetId = FONT_ASSET_NONE,
    scrollX = 0,
    scrollY = 0,
    dpr = 1,
  } = opts;
  arena.u32(ptr, abiVersion);
  arena.u32(ptr + 4, flags);
  arena.f32(ptr + 8, viewportW);
  arena.f32(ptr + 12, viewportH);
  arena.f32(ptr + 16, rootFontSize);
  arena.u32(ptr + 20, nodeCount);
  arena.u32(ptr + 24, styleCount);
  arena.u32(ptr + 28, textRunCount);
  arena.u32(ptr + 32, fontAssetId);
  arena.f32(ptr + 36, scrollX);
  arena.f32(ptr + 40, scrollY);
  arena.f32(ptr + 44, dpr);
}

function writeBlockStyle(arena, ptr, width, height) {
  arena.zero(ptr, 512);
  arena.u32(ptr + 1 * 4, 2); // word 1 display = block
  arena.u32(ptr + 7 * 4, 1); // word 7 width unit = px
  arena.f32(ptr + 8 * 4, width);
  arena.u32(ptr + 9 * 4, 1); // word 9 height unit = px
  arena.f32(ptr + 10 * 4, height);
}

function writeTextRunDesc(arena, ptr, opts) {
  const {
    runId = 0,
    encoding = 0,
    bytesPtr = 0,
    bytesLen = 0,
    fontAssetId = FONT_ASSET_NONE,
    fontSizePx = Number.NaN,
    applyKerning = 1,
    advancesPtr = 0,
    advancesLen = 0,
    metrics = null,
    reserved = 0,
  } = opts;
  arena.zero(ptr, 72);
  arena.u32(ptr, runId);
  arena.u32(ptr + 4, encoding);
  arena.u32(ptr + 8, bytesPtr);
  arena.u32(ptr + 12, bytesLen);
  arena.u32(ptr + 16, fontAssetId);
  if (Number.isNaN(fontSizePx)) arena.u32(ptr + 20, NAN32);
  else arena.f32(ptr + 20, fontSizePx);
  arena.u32(ptr + 24, applyKerning);
  arena.u32(ptr + 28, advancesPtr);
  arena.u32(ptr + 32, advancesLen);
  arena.u32(ptr + 36, metrics ? 1 : 0);
  if (metrics) {
    arena.f32(ptr + 40, metrics.ascent);
    arena.f32(ptr + 44, metrics.descent);
    arena.f32(ptr + 48, metrics.normalLineHeight);
    if (metrics.lineAscent === undefined || metrics.lineAscent === null) arena.u32(ptr + 52, NAN32);
    else arena.f32(ptr + 52, metrics.lineAscent);
    if (metrics.lineBoxHeight === undefined || metrics.lineBoxHeight === null) arena.u32(ptr + 56, NAN32);
    else arena.f32(ptr + 56, metrics.lineBoxHeight);
    if (metrics.trimWidth === undefined || metrics.trimWidth === null) arena.u32(ptr + 60, NAN32);
    else arena.f32(ptr + 60, metrics.trimWidth);
    if (metrics.xHeight === undefined || metrics.xHeight === null) arena.u32(ptr + 64, NAN32);
    else arena.f32(ptr + 64, metrics.xHeight);
  }
  arena.u32(ptr + 68, reserved);
}

function writeDeltaDesc(arena, ptr) {
  arena.zero(ptr, 116);
  return ptr;
}

function readRow(dv, outPtr, rowIndex) {
  const base = outPtr + rowIndex * OUTPUT_STRIDE;
  return {
    rectBorder: [0, 1, 2, 3].map((i) => dv.getFloat32(base + OUT_OFF_RECT_BORDER + i * 4, true)),
    baselineY: dv.getFloat32(base + OUT_OFF_BASELINE_Y, true),
    lineStart: dv.getUint32(base + OUT_OFF_LINE_START, true),
    lineCount: dv.getUint32(base + OUT_OFF_LINE_COUNT, true),
    flagsOut: dv.getUint32(base + OUT_OFF_FLAGS_OUT, true),
    externalNodeId: dv.getUint32(base + OUT_OFF_EXTERNAL_NODE_ID, true),
  };
}

function readLine(dv, linesPtr, lineIndex) {
  const base = linesPtr + lineIndex * LINE_STRIDE;
  return {
    nodeRow: dv.getUint32(base + LINE_OFF_NODE_ROW, true),
    lineIndex: dv.getUint32(base + LINE_OFF_LINE_INDEX, true),
    startChar: dv.getUint32(base + LINE_OFF_START_CHAR, true),
    endChar: dv.getUint32(base + LINE_OFF_END_CHAR, true),
    x: dv.getFloat32(base + LINE_OFF_X, true),
    y: dv.getFloat32(base + LINE_OFF_Y, true),
    w: dv.getFloat32(base + LINE_OFF_W, true),
    h: dv.getFloat32(base + LINE_OFF_H, true),
    baselineY: dv.getFloat32(base + LINE_OFF_BASELINE_Y, true),
    flags: dv.getUint32(base + LINE_OFF_FLAGS, true),
  };
}

async function buildSingleBlockSession(api) {
  const arena = makeArena(api);
  arena.reserve(2048);
  const header = arena.alloc(48);
  writeHeader(arena, header, { nodeCount: 1, styleCount: 1 });
  const parent = arena.alloc(4);
  arena.i32(parent, -1);
  const styleId = arena.alloc(4);
  arena.u32(styleId, 0);
  const flags = arena.alloc(4);
  arena.u32(flags, 0);
  const textRunId = arena.alloc(4);
  arena.u32(textRunId, NONE_TEXT_RUN);
  const intrinsicW = arena.alloc(4);
  arena.f32(intrinsicW, 0);
  const intrinsicH = arena.alloc(4);
  arena.f32(intrinsicH, 0);
  const colSpan = arena.alloc(2);
  arena.u16(colSpan, 1);
  const rowSpan = arena.alloc(2);
  arena.u16(rowSpan, 1);
  const externalId = arena.alloc(4);
  arena.u32(externalId, 7);
  const styleTable = arena.alloc(512);
  writeBlockStyle(arena, styleTable, 120, 40);
  const handle = api.air_layout_session_new();
  assert.notEqual(handle, 0);
  const rc = api.air_layout_set_tree(
    handle,
    header,
    parent,
    styleId,
    flags,
    textRunId,
    intrinsicW,
    intrinsicH,
    colSpan,
    rowSpan,
    externalId,
    styleTable,
  );
  assert.equal(rc, ERR_OK, 'minimal set_tree must succeed');
  return { arena, handle, header };
}

test('wasm exports the air_layout_* ABI v2 surface with zero imports and locked strides', async () => {
  const bytes = wasmBytes();
  const module = new WebAssembly.Module(bytes);
  assert.equal(WebAssembly.Module.imports(module).length, 0, 'kernel wasm must stay import-free');
  const exportNames = WebAssembly.Module.exports(module).map((entry) => entry.name);
  for (const name of AIR_LAYOUT_EXPORTS) {
    assert.ok(exportNames.includes(name), `${name} must be exported`);
  }
  assert.ok(exportNames.includes('memory'), 'memory must be exported');
  for (const name of exportNames) {
    assert.equal(name.startsWith('audit_'), false, `legacy v1 export ${name} must be removed`);
  }
  const airExports = exportNames.filter((name) => name.startsWith('air_layout_')).sort();
  assert.equal(airExports.length, 54, 'unified core exports the full 54-function air_layout_* namespace');
  for (const name of AIR_LAYOUT_EXPORTS) {
    assert.ok(airExports.includes(name), `${name} must be present in the unified core layout namespace`);
  }
  assert.equal(exportNames.length, CORE_REQUIRED_EXPORTS_V5.length, 'unified core exports the live required surface (functions + memory)');
  assert.equal(
    exportNames.filter((name) => name !== 'memory').length,
    CORE_FUNCTION_EXPORT_COUNT_V5,
    'unified core exports the live function count (linker globals stripped)',
  );
  assert.equal(new Set(exportNames).size, exportNames.length);

  const api = await WebAssembly.instantiate(bytes, {});
  const ex = api.instance.exports;
  assert.equal(ex.air_layout_abi_version(), V2_ABI_VERSION);
  assert.equal(ex.air_layout_output_stride(), OUTPUT_STRIDE);
  assert.equal(ex.air_layout_lines_stride(), LINE_STRIDE);
  assert.equal(ex.air_layout_touched_stride(), TOUCHED_STRIDE);
  assert.equal(ex.air_layout_touched_range_stride(), TOUCHED_RANGE_STRIDE);
  assert.equal(ex.air_layout_output_count(0), 0);
  assert.equal(ex.air_layout_output_ptr(0), 0);
  assert.equal(ex.air_layout_lines_count(0), 0);
  assert.equal(ex.air_layout_lines_ptr(0), 0);
  assert.equal(ex.air_layout_sticky_count(0), 0);
  assert.equal(ex.air_layout_sticky_ptr(0), 0);
  assert.equal(ex.air_layout_clip_count(0), 0);
  assert.equal(ex.air_layout_clip_ptr(0), 0);
  assert.equal(ex.air_layout_touched_count(0), 0);
  assert.equal(ex.air_layout_touched_ptr(0), 0);
  assert.equal(ex.air_layout_touched_range_count(0), 0);
  assert.equal(ex.air_layout_touched_ranges_ptr(0), 0);
});

test('air_layout handles, pointer guards and structured error codes never trap', async () => {
  const api = await instantiateKernel();
  const arena = makeArena(api);
  arena.reserve(1024);
  const header = arena.alloc(48);
  writeHeader(arena, header, { nodeCount: 1, styleCount: 0 });

  const h1 = api.air_layout_session_new();
  const h2 = api.air_layout_session_new();
  assert.notEqual(h1, 0);
  assert.notEqual(h2, 0);
  assert.notEqual(h1, h2, 'handle table must hand out distinct live handles');

  assert.equal(api.air_layout_set_tree(h1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0), ERR_NULL_POINTER);
  assert.equal(api.air_layout_set_tree(h1, header + 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0), ERR_MISALIGNED_POINTER);
  assert.equal(api.air_layout_relayout(h1, 0, 0, 0), ERR_NULL_POINTER);
  assert.equal(api.air_layout_relayout_viewport(h1, 0, 0, 0, 0, 0, 0, 1), ERR_SESSION_NOT_READY);
  assert.equal(api.air_layout_stage_text_run(h1, 0), ERR_NULL_POINTER);
  assert.equal(api.air_layout_apply_delta(h1, 0), ERR_NULL_POINTER);
  assert.equal(api.air_layout_register_font_asset(h1, 1, 0, 1), ERR_NULL_POINTER);
  assert.equal(api.air_layout_register_font_asset(h1, FONT_ASSET_NONE, 0, 0), ERR_INVALID_FONT_ASSET_ID);

  assert.equal(api.air_layout_apply_delta(0, 0), ERR_INVALID_HANDLE);
  assert.equal(api.air_layout_set_tree(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0), ERR_INVALID_HANDLE);
  assert.equal(api.air_layout_relayout(0, 0, 0, 0), ERR_INVALID_HANDLE);

  // Header validation errors surface as stable codes before any session mutation.
  writeHeader(arena, header, { abiVersion: 1, nodeCount: 1, styleCount: 0 });
  assert.equal(api.air_layout_set_tree(h1, header, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0), ERR_INVALID_ABI_VERSION);
  writeHeader(arena, header, { flags: 2, nodeCount: 1, styleCount: 0 });
  assert.equal(api.air_layout_set_tree(h1, header, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0), ERR_HEADER_FLAG_MODE);
  writeHeader(arena, header, { viewportW: 0, nodeCount: 1, styleCount: 0 });
  assert.equal(api.air_layout_set_tree(h1, header, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0), ERR_INVALID_VIEWPORT);

  // Zero-node style table with a referenced style_id is a tree error, not a trap.
  writeHeader(arena, header, { nodeCount: 0, styleCount: 0 });
  assert.equal(api.air_layout_set_tree(h1, header, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0), ERR_TREE);

  // StyleTable pointer is required when style_count > 0.
  writeHeader(arena, header, { nodeCount: 1, styleCount: 1 });
  const parent = arena.alloc(4);
  arena.i32(parent, -1);
  const styleId = arena.alloc(4);
  arena.u32(styleId, 0);
  const flags = arena.alloc(4);
  arena.u32(flags, 0);
  const textRunId = arena.alloc(4);
  arena.u32(textRunId, NONE_TEXT_RUN);
  const iw = arena.alloc(4);
  arena.f32(iw, 0);
  const ih = arena.alloc(4);
  arena.f32(ih, 0);
  const cs = arena.alloc(2);
  arena.u16(cs, 1);
  const rs = arena.alloc(2);
  arena.u16(rs, 1);
  const ext = arena.alloc(4);
  arena.u32(ext, 1);
  assert.equal(
    api.air_layout_set_tree(h1, header, parent, styleId, flags, textRunId, iw, ih, cs, rs, ext, 0),
    ERR_NULL_POINTER,
  );

  // Input staging: shared audit-arena Layout slot, capacity rounds to 64 B,
  // the pointer is the slot base, and anything above the 64 MiB cap fails
  // closed with a null pointer instead of silently clamping.
  const capacityBefore = api.air_layout_input_capacity() >>> 0;
  assert.equal(capacityBefore % 64, 0);

  const p1 = api.air_layout_input_ensure_capacity(37);
  assert.notEqual(p1, 0);
  assert.equal(p1 % 64, 0);
  assert.ok(api.air_layout_input_capacity() >= 37);
  const p2 = api.air_layout_input_ptr();
  assert.equal(p2, p1);
  assert.equal(p2 % 64, 0);

  // Growth rounds capacity up to the next 64-byte boundary.
  const p3 = api.air_layout_input_ensure_capacity(capacityBefore + 1);
  assert.notEqual(p3, 0);
  assert.equal(p3 % 64, 0);
  assert.equal(api.air_layout_input_capacity(), capacityBefore + 64);
  assert.equal(api.air_layout_input_ptr(), p3);

  // Smaller re-stage reuses the slot (same base, capacity unchanged).
  const p4 = api.air_layout_input_ensure_capacity(16);
  assert.equal(p4, p3);
  assert.equal(api.air_layout_input_capacity(), capacityBefore + 64);

  // Above the 64 MiB arena cap: null pointer, no silent clamp, slot untouched.
  assert.equal(api.air_layout_input_ensure_capacity(64 * 1024 * 1024 + 1) >>> 0, 0);
  assert.equal(api.air_layout_input_capacity(), capacityBefore + 64);
  assert.equal(api.air_layout_input_ptr(), p3);

  api.air_layout_session_free(h1);
  api.air_layout_session_free(h2);
  api.air_layout_session_free(h2); // double free is a no-op
  assert.equal(api.air_layout_output_count(h1), 0);
  assert.equal(api.air_layout_apply_delta(h1, 0), ERR_INVALID_HANDLE);
});

test('air_layout set_tree/relayout/read outputs and touched ranges; flat-styles alias matches', async () => {
  const api = await instantiateKernel();
  const { arena, handle, header } = await buildSingleBlockSession(api);
  try {
    assert.equal(api.air_layout_output_count(handle), 0, 'set_tree clears old output');
    assert.equal(api.air_layout_relayout(handle, header, 0, 0), ERR_OK);
    assert.equal(api.air_layout_output_count(handle), 1);
    const outPtr = api.air_layout_output_ptr(handle);
    assert.notEqual(outPtr, 0);
    let dv = new DataView(api.memory.buffer);
    const row = readRow(dv, outPtr, 0);
    assert.deepEqual(row.rectBorder, [0, 0, 120, 40]);
    assert.equal(row.externalNodeId, 7);
    assert.equal(row.lineCount, 0);
    assert.ok(row.flagsOut !== undefined);

    assert.equal(api.air_layout_lines_count(handle), 0);
    assert.equal(api.air_layout_lines_ptr(handle), 0);
    assert.equal(api.air_layout_sticky_count(handle), 0);
    assert.equal(api.air_layout_sticky_ptr(handle), 0);
    assert.equal(api.air_layout_clip_count(handle), 0);
    assert.equal(api.air_layout_clip_ptr(handle), 0);

    assert.equal(api.air_layout_touched_count(handle), 1);
    const touchedPtr = api.air_layout_touched_ptr(handle);
    assert.notEqual(touchedPtr, 0);
    dv = new DataView(api.memory.buffer);
    assert.equal(dv.getUint32(touchedPtr, true), 0);
    assert.equal(api.air_layout_touched_range_count(handle), 1);
    const rangesPtr = api.air_layout_touched_ranges_ptr(handle);
    assert.notEqual(rangesPtr, 0);
    dv = new DataView(api.memory.buffer);
    assert.equal(dv.getUint32(rangesPtr, true), 0);
    assert.equal(dv.getUint32(rangesPtr + 4, true), 1);

    // Failed set_tree preserves the committed tree and its output (atomic).
    arena.reserve(2048);
    const badHeader = arena.alloc(48);
    writeHeader(arena, badHeader, { nodeCount: 1, styleCount: 1 });
    const parent = arena.alloc(4);
    arena.i32(parent, -1);
    const styleId = arena.alloc(4);
    arena.u32(styleId, 0);
    const flags = arena.alloc(4);
    arena.u32(flags, 0);
    const textRunId = arena.alloc(4);
    arena.u32(textRunId, NONE_TEXT_RUN);
    const iw = arena.alloc(4);
    arena.f32(iw, 0);
    const ih = arena.alloc(4);
    arena.f32(ih, 0);
    const cs = arena.alloc(2);
    arena.u16(cs, 1);
    const rs = arena.alloc(2);
    arena.u16(rs, 1);
    const ext = arena.alloc(4);
    arena.u32(ext, 7);
    const badStyle = arena.alloc(512);
    writeBlockStyle(arena, badStyle, 120, 40);
    arena.u32(badStyle + 120 * 4, 7); // reserved word must be 0
    assert.equal(
      api.air_layout_set_tree(handle, badHeader, parent, styleId, flags, textRunId, iw, ih, cs, rs, ext, badStyle),
      ERR_STYLE_DECODE,
    );
    assert.equal(api.air_layout_output_count(handle), 1, 'failed set_tree keeps previous output');

    // Explicit flat-styles alias re-commits the same tree and clears output until relayout.
    assert.equal(
      api.air_layout_set_tree_flat_styles(handle, header, parent, styleId, flags, textRunId, iw, ih, cs, rs, ext, badStyle),
      ERR_STYLE_DECODE,
    );
    arena.u32(badStyle + 120 * 4, 0);
    assert.equal(
      api.air_layout_set_tree_flat_styles(handle, header, parent, styleId, flags, textRunId, iw, ih, cs, rs, ext, badStyle),
      ERR_OK,
    );
    assert.equal(api.air_layout_output_count(handle), 0);
    assert.equal(api.air_layout_relayout(handle, header, 0, 0), ERR_OK);
    assert.equal(api.air_layout_output_count(handle), 1);
  } finally {
    api.air_layout_session_free(handle);
  }
});

test('air_layout apply_delta covers appends, patches and style upserts with relayout_viewport', async () => {
  const api = await instantiateKernel();
  const { handle } = await buildSingleBlockSession(api);
  try {
    const arena = makeArena(api);
    arena.reserve(4096);

    // Delta 1: append one child row (parent_index=0, style 0, external 99).
    const delta = writeDeltaDesc(arena, arena.alloc(116));
    const append = arena.alloc(36);
    arena.zero(append, 36);
    arena.i32(append + 0, 0);
    arena.u32(append + 4, 0);
    arena.u32(append + 8, 0);
    arena.u32(append + 12, NONE_TEXT_RUN);
    arena.f32(append + 16, 0);
    arena.f32(append + 20, 0);
    arena.u32(append + 24, 1);
    arena.u32(append + 28, 1);
    arena.u32(append + 32, 99);
    arena.u32(delta + 40, append); // appends ptr offset 40
    arena.u32(delta + 80, 1); // append_count offset 80
    assert.equal(api.air_layout_apply_delta(handle, delta), ERR_OK);
    assert.equal(api.air_layout_output_count(handle), 0, 'delta clears output until relayout');
    assert.equal(api.air_layout_relayout_viewport(handle, 0, 0, 300, 200, 0, 0, 1), ERR_OK);
    assert.equal(api.air_layout_output_count(handle), 2);
    let outPtr = api.air_layout_output_ptr(handle);
    let dv = new DataView(api.memory.buffer);
    let row1 = readRow(dv, outPtr, 1);
    assert.equal(row1.externalNodeId, 99);
    assert.deepEqual(row1.rectBorder, [0, 0, 120, 40]);

    // Delta 2: patch row 1 external_node_id -> 42 through field_mask bit.
    arena.reserve(4096);
    const delta2 = writeDeltaDesc(arena, arena.alloc(116));
    const patch = arena.alloc(52);
    arena.zero(patch, 52);
    arena.u32(patch + 0, SELECTOR_ROW);
    arena.u32(patch + 4, 1);
    arena.u32(patch + 8, PATCH_EXTERNAL_NODE_ID);
    arena.u32(patch + 44, 42);
    arena.u32(delta2 + 36, patch); // patches ptr offset 36
    arena.u32(delta2 + 76, 1); // patch_count offset 76
    assert.equal(api.air_layout_apply_delta(handle, delta2), ERR_OK);
    assert.equal(api.air_layout_relayout_viewport(handle, 0, 0, 300, 200, 0, 0, 1), ERR_OK);
    outPtr = api.air_layout_output_ptr(handle);
    dv = new DataView(api.memory.buffer);
    assert.equal(readRow(dv, outPtr, 1).externalNodeId, 42);

    // Delta 3: style upsert id 0 -> block 140x40 (both rows reference style 0).
    arena.reserve(4096);
    const delta3 = writeDeltaDesc(arena, arena.alloc(116));
    const styleIds = arena.alloc(4);
    arena.u32(styleIds, 0);
    const styleWords = arena.alloc(512);
    writeBlockStyle(arena, styleWords, 140, 40);
    arena.u32(delta3 + 48, styleIds); // style_upsert_ids offset 48
    arena.u32(delta3 + 52, styleWords); // style_upsert_words offset 52
    arena.u32(delta3 + 88, 1); // style_upsert_count offset 88
    assert.equal(api.air_layout_apply_delta(handle, delta3), ERR_OK);
    assert.equal(api.air_layout_relayout_viewport(handle, 0, 0, 300, 200, 0, 0, 1), ERR_OK);
    outPtr = api.air_layout_output_ptr(handle);
    dv = new DataView(api.memory.buffer);
    assert.deepEqual(readRow(dv, outPtr, 0).rectBorder, [0, 0, 140, 40]);
    assert.deepEqual(readRow(dv, outPtr, 1).rectBorder, [0, 0, 140, 40]);

    // Malformed delta descriptors return structured codes and never mutate the session.
    arena.reserve(4096);
    const bad = writeDeltaDesc(arena, arena.alloc(116));
    const badPatch = arena.alloc(52);
    arena.zero(badPatch, 52);
    arena.u32(badPatch + 0, 9); // unknown selector kind
    arena.u32(bad + 36, badPatch);
    arena.u32(bad + 76, 1);
    assert.equal(api.air_layout_apply_delta(handle, bad), ERR_INVALID_RECORD);

    const badMask = writeDeltaDesc(arena, arena.alloc(116));
    const maskPatch = arena.alloc(52);
    arena.zero(maskPatch, 52);
    arena.u32(maskPatch + 0, SELECTOR_ROW);
    arena.u32(maskPatch + 8, 1 << 20); // unknown mask bit
    arena.u32(badMask + 36, maskPatch);
    arena.u32(badMask + 76, 1);
    assert.equal(api.air_layout_apply_delta(handle, badMask), ERR_INVALID_RECORD);

    const badSpan = writeDeltaDesc(arena, arena.alloc(116));
    const spanPatch = arena.alloc(52);
    arena.zero(spanPatch, 52);
    arena.u32(spanPatch + 0, SELECTOR_ROW);
    arena.u32(spanPatch + 8, PATCH_COL_SPAN);
    arena.u32(spanPatch + 36, 70000); // > u16::MAX
    arena.u32(badSpan + 36, spanPatch);
    arena.u32(badSpan + 76, 1);
    assert.equal(api.air_layout_apply_delta(handle, badSpan), ERR_INVALID_RECORD);

    const badReserved = writeDeltaDesc(arena, arena.alloc(116));
    arena.u32(badReserved + 112, 1); // delta._reserved must be 0
    assert.equal(api.air_layout_apply_delta(handle, badReserved), ERR_INVALID_RECORD);

    const badReplace = writeDeltaDesc(arena, arena.alloc(116));
    arena.u32(badReplace + 68, 0); // has_replace_tree = 0
    arena.u32(badReplace + 72, 1); // replace_node_count must then be 0
    assert.equal(api.air_layout_apply_delta(handle, badReplace), ERR_INVALID_RECORD);

    const delStyle = writeDeltaDesc(arena, arena.alloc(116));
    const delIds = arena.alloc(4);
    arena.u32(delIds, 0);
    arena.u32(delStyle + 56, delIds);
    arena.u32(delStyle + 92, 1);
    assert.equal(api.air_layout_apply_delta(handle, delStyle), ERR_STYLE_DELETE_UNSUPPORTED);

    const badStyleDelta = writeDeltaDesc(arena, arena.alloc(116));
    const upsertIds = arena.alloc(4);
    arena.u32(upsertIds, 0);
    const badWords = arena.alloc(512);
    writeBlockStyle(arena, badWords, 100, 40);
    arena.u32(badWords + 120 * 4, 3);
    arena.u32(badStyleDelta + 48, upsertIds);
    arena.u32(badStyleDelta + 52, badWords);
    arena.u32(badStyleDelta + 88, 1);
    assert.equal(api.air_layout_apply_delta(handle, badStyleDelta), ERR_STYLE_DECODE);
    assert.equal(api.air_layout_output_count(handle), 2, 'failed delta keeps previous output');
  } finally {
    api.air_layout_session_free(handle);
  }
});

test('air_layout text runs + FAF1 FontAsset feed lines; delta text updates rerun layout', async () => {
  const api = await instantiateKernel();
  const arena = makeArena(api);
  arena.reserve(8192);

  const faf1 = readFileSync(FAF1_FIXTURE_PATH);
  const fontPtr = arena.alloc(faf1.byteLength);
  arena.writeBytes(fontPtr, faf1);
  const badFontPtr = arena.alloc(16);
  arena.zero(badFontPtr, 16);

  const handle = api.air_layout_session_new();
  try {
    assert.equal(api.air_layout_register_font_asset(handle, 5, badFontPtr, 16), ERR_FONT_ASSET_DECODE);
    assert.equal(api.air_layout_register_font_asset(handle, 5, fontPtr, faf1.byteLength), ERR_OK);
    assert.equal(api.air_layout_register_font_asset(handle, FONT_ASSET_NONE, fontPtr, faf1.byteLength), ERR_INVALID_FONT_ASSET_ID);

    const textPtr = arena.alloc(2);
    arena.writeBytes(textPtr, Buffer.from('ab', 'utf8'));
    const advancesPtr = arena.alloc(8);
    arena.f32(advancesPtr, 10);
    arena.f32(advancesPtr + 4, 20);

    // Descriptor validation errors.
    const badDesc = arena.alloc(72);
    writeTextRunDesc(arena, badDesc, { bytesPtr: textPtr, bytesLen: 2, encoding: 9 });
    assert.equal(api.air_layout_stage_text_run(handle, badDesc), ERR_INVALID_TEXT_ENCODING);
    writeTextRunDesc(arena, badDesc, { bytesPtr: textPtr, bytesLen: 2, applyKerning: 2 });
    assert.equal(api.air_layout_stage_text_run(handle, badDesc), ERR_INVALID_RECORD);
    writeTextRunDesc(arena, badDesc, { bytesPtr: textPtr, bytesLen: 2, metrics: {}, reserved: 1 });
    assert.equal(api.air_layout_stage_text_run(handle, badDesc), ERR_INVALID_RECORD);
    writeTextRunDesc(arena, badDesc, { bytesPtr: textPtr, bytesLen: 2, advancesPtr: 0, advancesLen: 2 });
    assert.equal(api.air_layout_stage_text_run(handle, badDesc), ERR_NULL_POINTER);
    writeTextRunDesc(arena, badDesc, {
      bytesPtr: textPtr,
      bytesLen: 2,
      metrics: { ascent: Number.NaN, descent: 4, normalLineHeight: 20, lineAscent: 12, lineBoxHeight: 20 },
    });
    assert.equal(api.air_layout_stage_text_run(handle, badDesc), 20);

    const metrics = { ascent: 12, descent: 4, normalLineHeight: 20, lineAscent: 12, lineBoxHeight: 20, xHeight: 6 };
    const desc = arena.alloc(72);
    writeTextRunDesc(arena, desc, {
      runId: 0,
      bytesPtr: textPtr,
      bytesLen: 2,
      advancesPtr,
      advancesLen: 2,
      metrics,
    });
    assert.equal(api.air_layout_stage_text_run(handle, desc), ERR_OK);

    const header = arena.alloc(48);
    writeHeader(arena, header, { nodeCount: 1, styleCount: 1, textRunCount: 1, fontAssetId: FONT_ASSET_NONE });
    const parent = arena.alloc(4);
    arena.i32(parent, -1);
    const styleId = arena.alloc(4);
    arena.u32(styleId, 0);
    const flags = arena.alloc(4);
    arena.u32(flags, 1); // HAS_TEXT
    const textRunId = arena.alloc(4);
    arena.u32(textRunId, 0);
    const iw = arena.alloc(4);
    arena.f32(iw, 0);
    const ih = arena.alloc(4);
    arena.f32(ih, 0);
    const cs = arena.alloc(2);
    arena.u16(cs, 1);
    const rs = arena.alloc(2);
    arena.u16(rs, 1);
    const ext = arena.alloc(4);
    arena.u32(ext, 8);
    const styleTable = arena.alloc(512);
    writeBlockStyle(arena, styleTable, 200, 100);

    assert.equal(
      api.air_layout_set_tree(handle, header, parent, styleId, flags, textRunId, iw, ih, cs, rs, ext, styleTable),
      ERR_OK,
    );
    assert.equal(api.air_layout_relayout(handle, header, 0, 0), ERR_OK);
    assert.equal(api.air_layout_output_count(handle), 1);
    assert.equal(api.air_layout_lines_count(handle), 1);
    const linesPtr = api.air_layout_lines_ptr(handle);
    assert.notEqual(linesPtr, 0);
    let dv = new DataView(api.memory.buffer);
    const line = readLine(dv, linesPtr, 0);
    assert.equal(line.nodeRow, 0);
    assert.equal(line.lineIndex, 0);
    assert.equal(line.startChar, 0);
    assert.equal(line.endChar, 2);
    assert.equal(line.x, 0);
    assert.equal(line.y, 0);
    assert.equal(line.w, 30, 'explicit advances 10 + 20 must drive line width');
    assert.equal(line.h, 20);
    assert.equal(line.baselineY, 12);
    assert.equal(line.flags, 3, 'single line is FIRST|LAST');
    const outPtr = api.air_layout_output_ptr(handle);
    const row = readRow(dv, outPtr, 0);
    assert.equal(row.lineStart, 0);
    assert.equal(row.lineCount, 1);
    assert.equal(row.baselineY, 12);
    assert.ok((row.flagsOut & 256) !== 0, 'HAS_BASELINE bit set on text row');

    // Delta text update: replace run 0 text with "abc" and advances [5,5,5].
    arena.reserve(4096);
    const text2Ptr = arena.alloc(3);
    arena.writeBytes(text2Ptr, Buffer.from('abc', 'utf8'));
    const advances2Ptr = arena.alloc(12);
    arena.f32(advances2Ptr, 5);
    arena.f32(advances2Ptr + 4, 5);
    arena.f32(advances2Ptr + 8, 5);
    const updateDesc = arena.alloc(72);
    writeTextRunDesc(arena, updateDesc, {
      runId: 0,
      bytesPtr: text2Ptr,
      bytesLen: 3,
      advancesPtr: advances2Ptr,
      advancesLen: 3,
      metrics,
    });
    const delta = writeDeltaDesc(arena, arena.alloc(116));
    arena.u32(delta + 60, updateDesc); // text_run_updates offset 60
    arena.u32(delta + 96, 1); // has_text_run_count
    arena.u32(delta + 100, 1); // text_run_count
    arena.u32(delta + 104, 1); // text_run_update_count
    assert.equal(api.air_layout_apply_delta(handle, delta), ERR_OK);
    assert.equal(api.air_layout_relayout_viewport(handle, 0, 0, 200, 100, 0, 0, 1), ERR_OK);
    assert.equal(api.air_layout_lines_count(handle), 1);
    dv = new DataView(api.memory.buffer);
    const line2 = readLine(dv, api.air_layout_lines_ptr(handle), 0);
    assert.equal(line2.endChar, 3);
    assert.equal(line2.w, 15);
    const out2 = api.air_layout_output_ptr(handle);
    assert.equal(readRow(dv, out2, 0).lineCount, 1);

    // Bad text update inside delta is rejected atomically with structured code.
    arena.reserve(4096);
    const badUpdate = arena.alloc(72);
    writeTextRunDesc(arena, badUpdate, { runId: 0, bytesPtr: text2Ptr, bytesLen: 3, encoding: 7 });
    const badDelta = writeDeltaDesc(arena, arena.alloc(116));
    arena.u32(badDelta + 60, badUpdate);
    arena.u32(badDelta + 96, 1);
    arena.u32(badDelta + 100, 1);
    arena.u32(badDelta + 104, 1);
    assert.equal(api.air_layout_apply_delta(handle, badDelta), ERR_INVALID_TEXT_ENCODING);
    assert.equal(api.air_layout_output_count(handle), 1, 'failed delta keeps previous output');
  } finally {
    api.air_layout_session_free(handle);
  }

  // FontAsset-only text run (no oracle advances/metrics) derives metrics and advances from FAF1.
  arena.reserve(4096);
  const handle2 = api.air_layout_session_new();
  try {
    const fontPtr2 = arena.alloc(faf1.byteLength);
    arena.writeBytes(fontPtr2, faf1);
    assert.equal(api.air_layout_register_font_asset(handle2, 5, fontPtr2, faf1.byteLength), ERR_OK);
    const textPtr2 = arena.alloc(2);
    arena.writeBytes(textPtr2, Buffer.from('ab', 'utf8'));
    const fontDesc = arena.alloc(72);
    writeTextRunDesc(arena, fontDesc, { runId: 0, bytesPtr: textPtr2, bytesLen: 2, fontAssetId: 5 });
    assert.equal(api.air_layout_stage_text_run(handle2, fontDesc), ERR_OK);
    const h2 = arena.alloc(48);
    writeHeader(arena, h2, { nodeCount: 1, styleCount: 1, textRunCount: 1, fontAssetId: 5 });
    const parent = arena.alloc(4);
    arena.i32(parent, -1);
    const styleId = arena.alloc(4);
    arena.u32(styleId, 0);
    const flags = arena.alloc(4);
    arena.u32(flags, 1);
    const textRunId = arena.alloc(4);
    arena.u32(textRunId, 0);
    const iw = arena.alloc(4);
    arena.f32(iw, 0);
    const ih = arena.alloc(4);
    arena.f32(ih, 0);
    const cs = arena.alloc(2);
    arena.u16(cs, 1);
    const rs = arena.alloc(2);
    arena.u16(rs, 1);
    const ext = arena.alloc(4);
    arena.u32(ext, 9);
    const styleTable2 = arena.alloc(512);
    writeBlockStyle(arena, styleTable2, 200, 100);
    assert.equal(
      api.air_layout_set_tree(handle2, h2, parent, styleId, flags, textRunId, iw, ih, cs, rs, ext, styleTable2),
      ERR_OK,
    );
    assert.equal(api.air_layout_relayout(handle2, h2, 0, 0), ERR_OK);
    assert.equal(api.air_layout_lines_count(handle2), 1);
    const dv2 = new DataView(api.memory.buffer);
    const line = readLine(dv2, api.air_layout_lines_ptr(handle2), 0);
    assert.equal(line.nodeRow, 0);
    assert.equal(line.startChar, 0);
    assert.equal(line.endChar, 2);
    assert.ok(Number.isFinite(line.w) && line.w > 0, 'FontAsset advances must be finite and positive');
    assert.ok(Number.isFinite(line.baselineY) && line.baselineY > 0, 'FontAsset metrics derive baseline');
    assert.equal(line.flags, 3);
  } finally {
    api.air_layout_session_free(handle2);
  }
});

function readHexFile(relPath) {
  const clean = readFileSync(path.join(AUDIT_DIR, relPath), 'utf8').replace(/\s+/g, '');
  assert.equal(clean.length % 2, 0, `${relPath}: even hex length`);
  return Buffer.from(clean, 'hex');
}

test('M158 FAF1 v2 bytes register through air_layout_register_font_asset and drive layout from canonical units', async () => {
  const api = await instantiateKernel();
  const arena = makeArena(api);
  arena.reserve(16384);

  const richBytes = readHexFile('crates/audit-font-metrics/tests/golden/faf1_v2_m140_rich.hex');
  const basicBytes = readHexFile('crates/audit-font-metrics/tests/golden/faf1_v2_basic.hex');
  const v1Bytes = readFileSync(FAF1_FIXTURE_PATH);
  assert.equal(richBytes.byteLength, 312);
  assert.equal(basicBytes.byteLength, 232);

  // Negative decode paths through the wasm ABI return ERR_FONT_ASSET_DECODE.
  const badChecksum = Buffer.from(richBytes);
  badChecksum[104] ^= 0x01;
  for (const [label, bytes] of [
    ['bad checksum', badChecksum],
    ['truncated', richBytes.subarray(0, richBytes.byteLength - 1)],
    ['short header', richBytes.subarray(0, 16)],
  ]) {
    arena.reserve(4096);
    const ptr = arena.alloc(bytes.byteLength);
    arena.writeBytes(ptr, bytes);
    const handle = api.air_layout_session_new();
    assert.notEqual(handle, 0);
    try {
      assert.equal(
        api.air_layout_register_font_asset(handle, 5, ptr, bytes.byteLength),
        ERR_FONT_ASSET_DECODE,
        `${label}: corrupt v2 bytes must fail closed`,
      );
    } finally {
      api.air_layout_session_free(handle);
    }
  }

  const layoutWithV2 = (bytes, fontAssetId, text, rootFontSize) => {
    arena.reserve(16384);
    const fontPtr = arena.alloc(bytes.byteLength);
    arena.writeBytes(fontPtr, bytes);
    const textBuf = Buffer.from(text, 'utf8');
    const textPtr = arena.alloc(textBuf.byteLength);
    arena.writeBytes(textPtr, textBuf);
    const header = arena.alloc(48);
    writeHeader(arena, header, { nodeCount: 1, styleCount: 1, textRunCount: 1, fontAssetId, rootFontSize });
    const parent = arena.alloc(4);
    arena.i32(parent, -1);
    const styleId = arena.alloc(4);
    arena.u32(styleId, 0);
    const flags = arena.alloc(4);
    arena.u32(flags, 1); // HAS_TEXT
    const textRunId = arena.alloc(4);
    arena.u32(textRunId, 0);
    const iw = arena.alloc(4);
    arena.f32(iw, 0);
    const ih = arena.alloc(4);
    arena.f32(ih, 0);
    const cs = arena.alloc(2);
    arena.u16(cs, 1);
    const rs = arena.alloc(2);
    arena.u16(rs, 1);
    const ext = arena.alloc(4);
    arena.u32(ext, 9);
    const styleTable = arena.alloc(512);
    writeBlockStyle(arena, styleTable, 300, 160);
    const desc = arena.alloc(72);
    writeTextRunDesc(arena, desc, { runId: 0, bytesPtr: textPtr, bytesLen: textBuf.byteLength, fontAssetId });

    const handle = api.air_layout_session_new();
    assert.notEqual(handle, 0);
    try {
      assert.equal(api.air_layout_register_font_asset(handle, fontAssetId, fontPtr, bytes.byteLength), ERR_OK);
      assert.equal(api.air_layout_stage_text_run(handle, desc), ERR_OK);
      assert.equal(
        api.air_layout_set_tree(handle, header, parent, styleId, flags, textRunId, iw, ih, cs, rs, ext, styleTable),
        ERR_OK,
      );
      assert.equal(api.air_layout_relayout(handle, header, 0, 0), ERR_OK);
      assert.equal(api.air_layout_lines_count(handle), 1);
      const dv = new DataView(api.memory.buffer);
      return {
        line: readLine(dv, api.air_layout_lines_ptr(handle), 0),
        row: readRow(dv, api.air_layout_output_ptr(handle), 0),
      };
    } finally {
      api.air_layout_session_free(handle);
    }
  };

  // Basic golden (upem 1000, bake 16) at 24px exercises canonical units_to_px
  // rounding: 600*24/1000 == 14.399999618530273 (0x41666666), whereas scaling
  // baked px 9.6 by 24/16 gives 0x41666667.
  const basic24 = layoutWithV2(basicBytes, 6, 'A', 24);
  assert.equal(basic24.line.endChar, 1);
  assert.equal(basic24.line.w, 14.399999618530273);
  assert.notEqual(basic24.line.w, Math.fround(Math.fround(600 * 16 / 1000) * (24 / 16)));
  assert.equal(basic24.line.baselineY, Math.fround(Math.fround(800 * 24) / 1000));
  assert.equal(basic24.line.baselineY, 19.200000762939453);
  const asc = Math.fround(Math.fround(800 * 24) / 1000);
  const desc = Math.fround(Math.fround(200 * 24) / 1000);
  const gap = Math.fround(Math.fround(-50 * 24) / 1000);
  const natural = Math.fround(Math.fround(asc + desc) + gap);
  assert.equal(natural, 22.799999237060547);
  assert.equal(basic24.line.h, natural);
  assert.equal(basic24.row.flagsOut & 256, 256, 'HAS_BASELINE flag set');

  // Rich golden (upem 2048) at 32px: A=21, V=22 + kern -2.5 => 40.5; metrics from units.
  const rich32 = layoutWithV2(richBytes, 5, 'AV', 32);
  assert.equal(rich32.line.endChar, 2);
  assert.equal(rich32.line.w, 40.5);
  assert.equal(rich32.line.baselineY, 25.59375);
  assert.equal(rich32.line.h, 33.046875);
  assert.equal(rich32.row.baselineY, 25.59375);

  // JS M140 encoder bytes (version 2 opt-in) decode and lay out identically.
  const jsEncoded = encodeFontAsset(
    {
      version: 2,
      unitsPerEm: 2000,
      fontSizePx: 16,
      ascenderUnits: 1600,
      descenderUnits: 400,
      lineGapUnits: 100,
      faceIndex: 1,
      fontHash: 0x11223344,
      codePoints: [0x41, 0x56],
      advancesUnits: [1000, 500],
      kernPairsUnits: [[0x41, 0x56, -100]],
      coverageIntervals: [[0x41, 0x56]],
    },
    { version: 2 },
  );
  const jsBytes = Buffer.from(jsEncoded.buffer, jsEncoded.byteOffset, jsEncoded.byteLength);
  const jsLayout = layoutWithV2(jsBytes, 8, 'AV', 20);
  // A = 1000*20/2000 = 10; V = 500*20/2000 = 5 + kern -100*20/2000 = -1 => 4; width 14.
  assert.equal(jsLayout.line.w, 14);
  assert.equal(jsLayout.line.baselineY, 16);
  assert.equal(jsLayout.line.h, 21);

  // v1 fixture still registers alongside v2 bytes and drives layout.
  const v1Layout = layoutWithV2(v1Bytes, 7, 'AV', 16);
  assert.equal(v1Layout.line.endChar, 2);
  assert.equal(v1Layout.line.w, 19.5);
  assert.equal(v1Layout.line.baselineY, 12.796875);
});
