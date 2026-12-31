// M522 Phase E v2 migration: per-line RichLineRow output tests
// (air_layout_lines_ptr/count/stride) against the v2-only wasm export surface.
// Row layout: 40 B (10 words) = node_row(u32), line_index(u32), start_char(u32),
// end_char(u32), x/y/w/h/baseline_y(f32), flags(u32 bit0=first, bit1=last).
// Covers: stride 40, count/ptr empty invariants, legacy audit_* export removal,
// Latin/CJK wrapping, start/end char indices, box lineStart/lineCount/baseline
// linkage, empty text, re-set tree updates, atomic failure retaining output and
// session_free clearing handles.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WASM_PATH = path.resolve(TEST_DIR, '..', '..', 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm');

const V2_ABI_VERSION = 2;
const HEADER_FULL = 1;
const FONT_ASSET_NONE = 0xffffffff;
const NONE_TEXT_RUN = 0xffffffff;
const NAN32 = 0x7fc00000;

const LINE_STRIDE = 40;
const OUTPUT_STRIDE = 136;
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
const LINE_FLAG_FIRST = 1;
const LINE_FLAG_LAST = 2;

const OUT_OFF_BASELINE_Y = 96;
const OUT_OFF_LINE_START = 100;
const OUT_OFF_LINE_COUNT = 104;
const OUT_OFF_EXTERNAL_NODE_ID = 132;

const ERR_OK = 0;
const ERR_INVALID_ABI_VERSION = 1;

const LATIN_TEXT = 'aa bb cc';
const LATIN_ADVANCES = [10, 10, 8, 10, 10, 8, 10, 10];
const CJK_TEXT = '中文测试换行';
const CJK_ADVANCES = [10, 10, 10, 10, 10, 10];
const METRICS = { ascent: 14, descent: 4, normalLineHeight: 20, lineAscent: 14, lineBoxHeight: 20, xHeight: 7 };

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
      const base = api.air_layout_input_ensure_capacity(bytes + 64) >>> 0;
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
    bytes(ptr, data) {
      new Uint8Array(api.memory.buffer, ptr, data.length).set(data);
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
    viewportW = 400,
    viewportH = 300,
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
  arena.u32(ptr + 1 * 4, 2); // display: block
  arena.u32(ptr + 7 * 4, 1); // width unit: px
  arena.f32(ptr + 8 * 4, width);
  arena.u32(ptr + 9 * 4, 1); // height unit: px
  arena.f32(ptr + 10 * 4, height);
}

function writeTextDesc(arena, ptr, opts) {
  const { runId = 0, textPtr, bytesLen, advancesPtr, advancesLen } = opts;
  arena.zero(ptr, 72);
  arena.u32(ptr, runId);
  arena.u32(ptr + 4, 0); // utf8
  arena.u32(ptr + 8, textPtr);
  arena.u32(ptr + 12, bytesLen);
  arena.u32(ptr + 16, FONT_ASSET_NONE);
  arena.u32(ptr + 20, NAN32); // font_size_px
  arena.u32(ptr + 24, 1); // apply kerning
  arena.u32(ptr + 28, advancesPtr);
  arena.u32(ptr + 32, advancesLen);
  arena.u32(ptr + 36, 1); // has_metrics
  arena.f32(ptr + 40, METRICS.ascent);
  arena.f32(ptr + 44, METRICS.descent);
  arena.f32(ptr + 48, METRICS.normalLineHeight);
  arena.f32(ptr + 52, METRICS.lineAscent);
  arena.f32(ptr + 56, METRICS.lineBoxHeight);
  arena.u32(ptr + 60, NAN32); // trim_width
  arena.f32(ptr + 64, METRICS.xHeight);
}

function allocColumns(arena, nodes) {
  const n = nodes.length;
  const parent = arena.alloc(n * 4);
  const styleId = arena.alloc(n * 4);
  const flags = arena.alloc(n * 4);
  const textRunId = arena.alloc(n * 4);
  const intrinsicW = arena.alloc(n * 4);
  const intrinsicH = arena.alloc(n * 4);
  const colSpan = arena.alloc(n * 2);
  const rowSpan = arena.alloc(n * 2);
  const externalId = arena.alloc(n * 4);
  for (let i = 0; i < n; i += 1) {
    const row = nodes[i];
    arena.i32(parent + i * 4, row.parent);
    arena.u32(styleId + i * 4, row.style);
    arena.u32(flags + i * 4, row.flags || 0);
    arena.u32(textRunId + i * 4, row.textRunId === undefined ? NONE_TEXT_RUN : row.textRunId);
    arena.f32(intrinsicW + i * 4, 0);
    arena.f32(intrinsicH + i * 4, 0);
    arena.u16(colSpan + i * 2, 1);
    arena.u16(rowSpan + i * 2, 1);
    arena.u32(externalId + i * 4, row.external);
  }
  return { parent, styleId, flags, textRunId, intrinsicW, intrinsicH, colSpan, rowSpan, externalId };
}

function setTree(api, handle, header, cols, flatStyles) {
  return api.air_layout_set_tree(
    handle,
    header,
    cols.parent,
    cols.styleId,
    cols.flags,
    cols.textRunId,
    cols.intrinsicW,
    cols.intrinsicH,
    cols.colSpan,
    cols.rowSpan,
    cols.externalId,
    flatStyles,
  ) >>> 0;
}

function readLine(dv, linesPtr, index) {
  const base = linesPtr + index * LINE_STRIDE;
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

function readLines(api, handle) {
  const count = api.air_layout_lines_count(handle) >>> 0;
  if (count === 0) return [];
  const ptr = api.air_layout_lines_ptr(handle) >>> 0;
  assert.notEqual(ptr, 0, 'non-empty line table must expose a non-null pointer');
  const dv = new DataView(api.memory.buffer);
  const rows = [];
  for (let i = 0; i < count; i += 1) rows.push(readLine(dv, ptr, i));
  return rows;
}

function readOutRow(dv, outPtr, index) {
  const base = outPtr + index * OUTPUT_STRIDE;
  return {
    baselineY: dv.getFloat32(base + OUT_OFF_BASELINE_Y, true),
    lineStart: dv.getUint32(base + OUT_OFF_LINE_START, true),
    lineCount: dv.getUint32(base + OUT_OFF_LINE_COUNT, true),
    externalNodeId: dv.getUint32(base + OUT_OFF_EXTERNAL_NODE_ID, true),
  };
}

function stageRun(api, arena, handle, runId, text, advances) {
  const textBytes = Buffer.from(text, 'utf8');
  const textPtr = arena.alloc(textBytes.length);
  arena.bytes(textPtr, textBytes);
  const advancesPtr = arena.alloc(advances.length * 4);
  for (let i = 0; i < advances.length; i += 1) arena.f32(advancesPtr + i * 4, advances[i]);
  const desc = arena.alloc(72);
  writeTextDesc(arena, desc, { runId, textPtr, bytesLen: textBytes.length, advancesPtr, advancesLen: advances.length });
  const rc = api.air_layout_stage_text_run(handle, desc) >>> 0;
  assert.equal(rc, ERR_OK, 'stage_text_run must succeed');
}

test('M522 v2 exports: air_layout_* namespace present (no legacy audit_*), line stride 40 and empty-at-start invariants', async () => {
  const bytes = wasmBytes();
  const module = new WebAssembly.Module(bytes);
  assert.equal(WebAssembly.Module.imports(module).length, 0, 'kernel wasm must stay import-free');
  const exportNames = WebAssembly.Module.exports(module).map((entry) => entry.name);
  const airLayout = exportNames.filter((name) => name.startsWith('air_layout_'));
  for (const name of [
    'air_layout_abi_version',
    'air_layout_lines_count',
    'air_layout_lines_ptr',
    'air_layout_lines_stride',
    'air_layout_session_new',
    'air_layout_session_free',
    'air_layout_set_tree',
    'air_layout_relayout',
    'air_layout_relayout_viewport',
    'air_layout_stage_text_run',
    'air_layout_input_ensure_capacity',
    'air_layout_input_capacity',
  ]) {
    assert.ok(airLayout.includes(name), `${name} must be exported`);
  }
  assert.equal(airLayout.length, 54, 'unified core exports the full 54-function air_layout_* namespace');
  assert.equal(exportNames.filter((name) => name.startsWith('audit_')).length, 0, 'legacy audit_* exports must be gone');
  assert.ok(exportNames.includes('memory'));
  assert.equal(exportNames.filter((name) => name === '__data_end' || name === '__heap_base').length, 0, 'linker globals are stripped from the unified core');

  const api = await instantiateKernel();
  assert.equal(api.air_layout_lines_stride(), LINE_STRIDE);
  assert.equal(api.air_layout_lines_count(0), 0);
  assert.equal(api.air_layout_lines_ptr(0), 0);

  const handle = api.air_layout_session_new() >>> 0;
  assert.notEqual(handle, 0);
  assert.equal(api.air_layout_lines_count(handle), 0);
  assert.equal(api.air_layout_lines_ptr(handle), 0);
  assert.equal(api.air_layout_output_count(handle), 0);
  assert.equal(api.air_layout_output_ptr(handle), 0);
  api.air_layout_session_free(handle);
});

test('M522 v2 multi-line rows: Latin/CJK start/end chars, widths, baselines, flags and box linkage', async () => {
  const api = await instantiateKernel();
  const arena = makeArena(api);
  arena.reserve(16384);
  const handle = api.air_layout_session_new() >>> 0;
  assert.notEqual(handle, 0);
  try {
    stageRun(api, arena, handle, 0, LATIN_TEXT, LATIN_ADVANCES);
    stageRun(api, arena, handle, 1, CJK_TEXT, CJK_ADVANCES);

    const header = arena.alloc(48);
    writeHeader(arena, header, { nodeCount: 3, styleCount: 3, textRunCount: 2 });
    const cols = allocColumns(arena, [
      { parent: -1, style: 0, external: 1 },
      { parent: 0, style: 1, flags: 1 /* HAS_TEXT */, textRunId: 0, external: 2 },
      { parent: 0, style: 2, flags: 1 /* HAS_TEXT */, textRunId: 1, external: 3 },
    ]);
    const styles = arena.alloc(3 * 512);
    writeBlockStyle(arena, styles, 400, 200);
    writeBlockStyle(arena, styles + 512, 50, 60);
    writeBlockStyle(arena, styles + 1024, 25, 60);

    assert.equal(setTree(api, handle, header, cols, styles), ERR_OK);
    assert.equal(api.air_layout_relayout(handle, header, 0, 0) >>> 0, ERR_OK);
    assert.equal(api.air_layout_output_count(handle) >>> 0, 3);
    assert.equal(api.air_layout_lines_count(handle) >>> 0, 5);

    const rows = readLines(api, handle);
    assert.deepEqual(rows.map((r) => [r.nodeRow, r.lineIndex]), [
      [1, 0],
      [1, 1],
      [2, 0],
      [2, 1],
      [2, 2],
    ]);

    // Latin "aa bb cc" at 50px -> "aa bb" (chars 0..5, 48px) + "cc" (6..8, 20px).
    const latin = rows.filter((r) => r.nodeRow === 1);
    assert.deepEqual(latin.map((r) => [r.startChar, r.endChar, r.w, r.flags]), [
      [0, 5, 48, LINE_FLAG_FIRST],
      [6, 8, 20, LINE_FLAG_LAST],
    ]);
    assert.equal(latin[0].h, 20);
    assert.equal(latin[0].baselineY, 14);
    assert.equal(latin[1].baselineY, 34, 'wrapped line advances by 20px line height');
    assert.equal(latin[0].x, 0);
    assert.equal(latin[0].y, 0);

    // CJK 6 chars at 10px advance in 25px box -> 2 chars per line, 3 lines.
    const cjk = rows.filter((r) => r.nodeRow === 2);
    assert.deepEqual(cjk.map((r) => [r.startChar, r.endChar, r.w, r.flags]), [
      [0, 2, 20, LINE_FLAG_FIRST],
      [2, 4, 20, 0],
      [4, 6, 20, LINE_FLAG_LAST],
    ]);
    assert.equal(cjk[0].h, 20);
    assert.equal(cjk[2].baselineY - cjk[1].baselineY, 20);

    // Box rows link to their line spans and expose matching baselines.
    const outPtr = api.air_layout_output_ptr(handle) >>> 0;
    const dv = new DataView(api.memory.buffer);
    const box0 = readOutRow(dv, outPtr, 0);
    const box1 = readOutRow(dv, outPtr, 1);
    const box2 = readOutRow(dv, outPtr, 2);
    assert.equal(box0.externalNodeId, 1);
    assert.equal(box0.lineCount, 0);
    assert.equal(box1.externalNodeId, 2);
    assert.deepEqual([box1.lineStart, box1.lineCount, box1.baselineY], [0, 2, 14]);
    assert.equal(latin[0].baselineY, box1.baselineY);
    assert.equal(box2.externalNodeId, 3);
    assert.deepEqual([box2.lineStart, box2.lineCount, box2.baselineY], [2, 3, 74]);
    assert.equal(cjk[0].baselineY, box2.baselineY);

    // Empty text node: valid box output with zero line rows.
    const emptyHandle = api.air_layout_session_new() >>> 0;
    try {
      const emptyHeader = arena.alloc(48);
      writeHeader(arena, emptyHeader, { nodeCount: 1, styleCount: 1 });
      const emptyCols = allocColumns(arena, [{ parent: -1, style: 0, external: 9 }]);
      const emptyStyles = arena.alloc(512);
      writeBlockStyle(arena, emptyStyles, 100, 20);
      assert.equal(setTree(api, emptyHandle, emptyHeader, emptyCols, emptyStyles), ERR_OK);
      assert.equal(api.air_layout_relayout(emptyHandle, emptyHeader, 0, 0) >>> 0, ERR_OK);
      assert.equal(api.air_layout_output_count(emptyHandle) >>> 0, 1);
      assert.equal(api.air_layout_lines_count(emptyHandle) >>> 0, 0);
      assert.equal(api.air_layout_lines_ptr(emptyHandle), 0);
    } finally {
      api.air_layout_session_free(emptyHandle);
    }
  } finally {
    api.air_layout_session_free(handle);
  }
});

test('M522 v2 re-set tree updates line rows: re-wrap, text replacement and widen via relayout_viewport', async () => {
  const api = await instantiateKernel();
  const arena = makeArena(api);
  arena.reserve(16384);
  const handle = api.air_layout_session_new() >>> 0;
  assert.notEqual(handle, 0);
  try {
    stageRun(api, arena, handle, 0, LATIN_TEXT, LATIN_ADVANCES);
    const header = arena.alloc(48);
    writeHeader(arena, header, { nodeCount: 1, styleCount: 1, textRunCount: 1 });
    const cols = allocColumns(arena, [{ parent: -1, style: 0, flags: 1, textRunId: 0, external: 1 }]);
    const style = arena.alloc(512);
    writeBlockStyle(arena, style, 100, 20);
    assert.equal(setTree(api, handle, header, cols, style), ERR_OK);
    assert.equal(api.air_layout_relayout(handle, header, 0, 0) >>> 0, ERR_OK);
    let rows = readLines(api, handle);
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].startChar, rows[0].endChar, rows[0].w, rows[0].flags], [0, 8, 76, LINE_FLAG_FIRST | LINE_FLAG_LAST]);

    // Narrow to 48px: wraps into two lines.
    writeBlockStyle(arena, style, 48, 40);
    const header2 = arena.alloc(48);
    writeHeader(arena, header2, { nodeCount: 1, styleCount: 1, textRunCount: 1 });
    const cols2 = allocColumns(arena, [{ parent: -1, style: 0, flags: 1, textRunId: 0, external: 1 }]);
    assert.equal(setTree(api, handle, header2, cols2, style), ERR_OK);
    assert.equal(api.air_layout_relayout_viewport(handle, 0, 0, 400, 300, 0, 0, 1) >>> 0, ERR_OK);
    rows = readLines(api, handle);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => [r.lineIndex, r.startChar, r.endChar, r.w]), [
      [0, 0, 5, 48],
      [1, 6, 8, 20],
    ]);
    assert.deepEqual(rows.map((r) => r.flags), [LINE_FLAG_FIRST, LINE_FLAG_LAST]);
    assert.ok(rows[1].baselineY > rows[0].baselineY);

    // Replace text "abcd efgh" at 48px: wraps into "abcd" / "efgh".
    stageRun(api, arena, handle, 0, 'abcd efgh', [10, 10, 10, 10, 8, 10, 10, 10, 10]);
    const header3 = arena.alloc(48);
    writeHeader(arena, header3, { nodeCount: 1, styleCount: 1, textRunCount: 1 });
    const cols3 = allocColumns(arena, [{ parent: -1, style: 0, flags: 1, textRunId: 0, external: 1 }]);
    assert.equal(setTree(api, handle, header3, cols3, style), ERR_OK);
    assert.equal(api.air_layout_relayout_viewport(handle, 0, 0, 400, 300, 0, 0, 1) >>> 0, ERR_OK);
    rows = readLines(api, handle);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => [r.lineIndex, r.startChar, r.endChar, r.w]), [
      [0, 0, 4, 40],
      [1, 5, 9, 40],
    ]);

    // Widen to 120px: back to a single line.
    writeBlockStyle(arena, style, 120, 20);
    const header4 = arena.alloc(48);
    writeHeader(arena, header4, { nodeCount: 1, styleCount: 1, textRunCount: 1 });
    const cols4 = allocColumns(arena, [{ parent: -1, style: 0, flags: 1, textRunId: 0, external: 1 }]);
    assert.equal(setTree(api, handle, header4, cols4, style), ERR_OK);
    assert.equal(api.air_layout_relayout(handle, header4, 0, 0) >>> 0, ERR_OK);
    rows = readLines(api, handle);
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].startChar, rows[0].endChar, rows[0].w, rows[0].flags], [0, 9, 88, LINE_FLAG_FIRST | LINE_FLAG_LAST]);
  } finally {
    api.air_layout_session_free(handle);
  }
});

test('M522 v2 failure atomicity and session_free: failed relayout keeps prior rows, free clears handle reads', async () => {
  const api = await instantiateKernel();
  const arena = makeArena(api);
  arena.reserve(8192);
  const handle = api.air_layout_session_new() >>> 0;
  assert.notEqual(handle, 0);
  try {
    stageRun(api, arena, handle, 0, LATIN_TEXT, LATIN_ADVANCES);
    const header = arena.alloc(48);
    writeHeader(arena, header, { nodeCount: 1, styleCount: 1, textRunCount: 1 });
    const cols = allocColumns(arena, [{ parent: -1, style: 0, flags: 1, textRunId: 0, external: 1 }]);
    const style = arena.alloc(512);
    writeBlockStyle(arena, style, 50, 60);
    assert.equal(setTree(api, handle, header, cols, style), ERR_OK);
    assert.equal(api.air_layout_relayout(handle, header, 0, 0) >>> 0, ERR_OK);
    const before = readLines(api, handle);
    assert.equal(before.length, 2);

    // Invalid ABI header: structured error, prior output untouched (atomic failure).
    const badHeader = arena.alloc(48);
    writeHeader(arena, badHeader, { abiVersion: 1, nodeCount: 1, styleCount: 1, textRunCount: 1 });
    assert.equal(api.air_layout_relayout(handle, badHeader, 0, 0) >>> 0, ERR_INVALID_ABI_VERSION);
    assert.equal(api.air_layout_lines_count(handle) >>> 0, 2);
    assert.deepEqual(readLines(api, handle), before);

    // Valid relayout still works after the rejected call.
    assert.equal(api.air_layout_relayout(handle, header, 0, 0) >>> 0, ERR_OK);
    assert.deepEqual(readLines(api, handle), before);

    // Unknown handle reads are empty and null (never trap).
    assert.equal(api.air_layout_lines_count(handle + 999), 0);
    assert.equal(api.air_layout_lines_ptr(handle + 999), 0);
    assert.equal(api.air_layout_output_ptr(handle + 999), 0);
  } finally {
    api.air_layout_session_free(handle);
  }
  assert.equal(api.air_layout_lines_count(handle), 0);
  assert.equal(api.air_layout_lines_ptr(handle), 0);
  assert.equal(api.air_layout_output_count(handle), 0);
  assert.equal(api.air_layout_output_ptr(handle), 0);
});
