// Phase C ABI v2 driver wiring: sticky scroll solving, pseudo box expansion,
// FontAsset + font_run_bridge style metrics, clip_resolve output table, rich output columns.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const WASM_PATH = path.join(AUDIT_DIR, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');
const FAF1_FIXTURE_PATH = path.join(AUDIT_DIR, 'crates', 'audit-layout-kernel', 'tests', 'fixtures', 'font_asset_v1.faf1');

const V2_ABI_VERSION = 2;
const HEADER_FULL = 1;
const FONT_ASSET_NONE = 0xffffffff;
const NONE_TEXT_RUN = 0xffffffff;
const NAN32 = 0x7fc00000;

const OUTPUT_STRIDE = 136;
const LINE_STRIDE = 40;
const STICKY_STRIDE = 64;
const PSEUDO_STRIDE = 12;

const OUT_OFF_RECT_BORDER = 8;
const OUT_OFF_RECT_MARGIN = 40;
const OUT_OFF_BASELINE_Y = 96;
const OUT_OFF_LINE_START = 100;
const OUT_OFF_LINE_COUNT = 104;
const OUT_OFF_FLAGS_OUT = 116;
const OUT_OFF_STICKY_INDEX = 120;
const OUT_OFF_CLIP_RESOLVED = 128;
const OUT_OFF_EXTERNAL_NODE_ID = 132;

const LINE_OFF_NODE_ROW = 0;
const LINE_OFF_START_CHAR = 8;
const LINE_OFF_END_CHAR = 12;
const LINE_OFF_W = 24;
const LINE_OFF_H = 28;
const LINE_OFF_BASELINE_Y = 32;
const LINE_OFF_FLAGS = 36;

const FLAG_STICKY = 1 << 2;
const FLAG_PSEUDO = 1 << 3;
const FLAG_HAS_BASELINE = 1 << 8;
const FLAG_PSEUDO_BEFORE = 1 << 10;
const FLAG_PSEUDO_AFTER = 1 << 11;
const STICKY_FLAG_IS_STICKY = 1 << 0;
const STICKY_FLAG_SHIFTED_Y = 1 << 2;
const STICKY_INSET_TOP_OFF = 36;
const STICKY_MARGIN_BOX_OFF = 4;
const STICKY_FLAGS_OFF = 52;
const STICKY_NODE_INDEX_OFF = 0;
const PSEUDO_OFF_NODE_ROW = 0;
const PSEUDO_OFF_ORIGIN_ROW = 4;
const PSEUDO_OFF_PSEUDO_KIND = 8;
const NONE_EXTERNAL_NODE_ID = 0xffffffff;
const STICKY_AUTO_SENTINEL = -3.4028234663852886e38;

const ERR_OK = 0;
const ERR_INVALID_RECORD = 36;
const ERR_NULL_POINTER = 29;

// typed StyleRecord v2 word indices (crates/audit-layout-kernel/src/style.rs)
const W_DISPLAY = 1;
const W_POSITION = 2;
const W_WIDTH_UNIT = 7;
const W_WIDTH_VALUE = 8;
const W_HEIGHT_UNIT = 9;
const W_HEIGHT_VALUE = 10;
const W_TOP_UNIT = 43;
const W_TOP_VALUE = 44;
const W_FLEX_DIRECTION = 57;
const W_FONT_SIZE_KIND = 75;
const W_FONT_SIZE_VALUE = 76;
const W_LINE_HEIGHT_KIND = 77;
const W_LINE_HEIGHT_VALUE = 78;
const W_WHITE_SPACE = 80;
const W_LETTER_SPACING = 105;
const W_CLIP_SHAPE_REF = 111;

const DISPLAY_BLOCK = 2;
const DISPLAY_FLEX = 5;
const POSITION_STICKY = 5;
const FLEX_DIRECTION_COLUMN = 3;
const LINE_HEIGHT_KIND_PX = 2;
const WHITE_SPACE_NORMAL = 1;
const WHITE_SPACE_PRE = 3;
const UNIT_PX = 1;

async function instantiateKernel() {
  const { instance } = await WebAssembly.instantiate(readFileSync(WASM_PATH), {});
  return instance.exports;
}

function makeArena(api) {
  let pos = 0;
  return {
    api,
    reserve(bytes) {
      const base = api.air_layout_input_ensure_capacity(bytes + 64);
      assert.notEqual(base, 0);
      assert.equal(base % 4, 0);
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
    u32(ptr, value) {
      new DataView(api.memory.buffer).setUint32(ptr, value >>> 0, true);
    },
    i32(ptr, value) {
      new DataView(api.memory.buffer).setInt32(ptr, value | 0, true);
    },
    f32(ptr, value) {
      new DataView(api.memory.buffer).setFloat32(ptr, value, true);
    },
    u16(ptr, value) {
      new DataView(api.memory.buffer).setUint16(ptr, value, true);
    },
    bytes(ptr, data) {
      new Uint8Array(api.memory.buffer, ptr, data.length).set(data);
    },
  };
}

function writeHeader(arena, ptr, opts) {
  const {
    nodeCount,
    styleCount,
    textRunCount = 0,
    fontAssetId = FONT_ASSET_NONE,
    viewportW = 300,
    viewportH = 200,
    rootFontSize = 16,
    scrollX = 0,
    scrollY = 0,
  } = opts;
  arena.u32(ptr, V2_ABI_VERSION);
  arena.u32(ptr + 4, HEADER_FULL);
  arena.f32(ptr + 8, viewportW);
  arena.f32(ptr + 12, viewportH);
  arena.f32(ptr + 16, rootFontSize);
  arena.u32(ptr + 20, nodeCount);
  arena.u32(ptr + 24, styleCount);
  arena.u32(ptr + 28, textRunCount);
  arena.u32(ptr + 32, fontAssetId);
  arena.f32(ptr + 36, scrollX);
  arena.f32(ptr + 40, scrollY);
  arena.f32(ptr + 44, 1);
}

function styleBase(arena, ptr) {
  arena.zero(ptr, 512);
}

function styleBlock(arena, ptr, width, height) {
  styleBase(arena, ptr);
  arena.u32(ptr + W_DISPLAY * 4, DISPLAY_BLOCK);
  arena.u32(ptr + W_WIDTH_UNIT * 4, UNIT_PX);
  arena.f32(ptr + W_WIDTH_VALUE * 4, width);
  arena.u32(ptr + W_HEIGHT_UNIT * 4, UNIT_PX);
  arena.f32(ptr + W_HEIGHT_VALUE * 4, height);
}

function styleFlexColumn(arena, ptr, width, height) {
  styleBase(arena, ptr);
  arena.u32(ptr + W_DISPLAY * 4, DISPLAY_FLEX);
  arena.u32(ptr + W_FLEX_DIRECTION * 4, FLEX_DIRECTION_COLUMN);
  arena.u32(ptr + W_WIDTH_UNIT * 4, UNIT_PX);
  arena.f32(ptr + W_WIDTH_VALUE * 4, width);
  arena.u32(ptr + W_HEIGHT_UNIT * 4, UNIT_PX);
  arena.f32(ptr + W_HEIGHT_VALUE * 4, height);
}

function styleWordU32(arena, ptr, word, value) {
  arena.u32(ptr + word * 4, value);
}

function styleWordF32(arena, ptr, word, value) {
  arena.f32(ptr + word * 4, value);
}

function copyStyles(arena, stylePtrs) {
  const flatPtr = arena.alloc(stylePtrs.length * 512);
  for (let i = 0; i < stylePtrs.length; i += 1) {
    const src = new Uint8Array(arena.api.memory.buffer, stylePtrs[i], 512);
    new Uint8Array(arena.api.memory.buffer, flatPtr + i * 512, 512).set(src);
  }
  return flatPtr;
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

function setTree(api, handle, headerPtr, cols, flatStyles) {
  return api.air_layout_set_tree(
    handle,
    headerPtr,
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
  );
}

function writeTextDesc(arena, ptr, opts) {
  const {
    runId = 0,
    bytesPtr,
    bytesLen,
    fontAssetId = FONT_ASSET_NONE,
    advancesPtr = 0,
    advancesLen = 0,
    metrics = null,
  } = opts;
  arena.zero(ptr, 72);
  arena.u32(ptr, runId);
  arena.u32(ptr + 4, 0);
  arena.u32(ptr + 8, bytesPtr);
  arena.u32(ptr + 12, bytesLen);
  arena.u32(ptr + 16, fontAssetId);
  arena.u32(ptr + 20, NAN32);
  arena.u32(ptr + 24, 1);
  arena.u32(ptr + 28, advancesPtr);
  arena.u32(ptr + 32, advancesLen);
  arena.u32(ptr + 36, metrics ? 1 : 0);
  if (metrics) {
    arena.f32(ptr + 40, metrics.ascent);
    arena.f32(ptr + 44, metrics.descent);
    arena.f32(ptr + 48, metrics.normalLineHeight);
    arena.f32(ptr + 52, metrics.lineAscent);
    arena.f32(ptr + 56, metrics.lineBoxHeight);
    arena.u32(ptr + 60, NAN32);
    arena.f32(ptr + 64, metrics.xHeight);
  }
}

function rowAt(dv, outPtr, index) {
  const base = outPtr + index * OUTPUT_STRIDE;
  return {
    rectBorder: [0, 1, 2, 3].map((i) => dv.getFloat32(base + OUT_OFF_RECT_BORDER + i * 4, true)),
    rectMargin: [0, 1, 2, 3].map((i) => dv.getFloat32(base + OUT_OFF_RECT_MARGIN + i * 4, true)),
    baselineY: dv.getFloat32(base + OUT_OFF_BASELINE_Y, true),
    lineStart: dv.getUint32(base + OUT_OFF_LINE_START, true),
    lineCount: dv.getUint32(base + OUT_OFF_LINE_COUNT, true),
    flagsOut: dv.getUint32(base + OUT_OFF_FLAGS_OUT, true),
    stickyIndex: dv.getInt32(base + OUT_OFF_STICKY_INDEX, true),
    clipResolved: dv.getUint32(base + OUT_OFF_CLIP_RESOLVED, true),
    externalNodeId: dv.getUint32(base + OUT_OFF_EXTERNAL_NODE_ID, true),
  };
}

function lineAt(dv, linesPtr, index) {
  const base = linesPtr + index * LINE_STRIDE;
  return {
    nodeRow: dv.getUint32(base + LINE_OFF_NODE_ROW, true),
    startChar: dv.getUint32(base + LINE_OFF_START_CHAR, true),
    endChar: dv.getUint32(base + LINE_OFF_END_CHAR, true),
    w: dv.getFloat32(base + LINE_OFF_W, true),
    h: dv.getFloat32(base + LINE_OFF_H, true),
    baselineY: dv.getFloat32(base + LINE_OFF_BASELINE_Y, true),
    flags: dv.getUint32(base + LINE_OFF_FLAGS, true),
  };
}

function near(actual, expected, tol, what) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tol,
    `${what}: expected ${expected} ± ${tol}, got ${actual}`,
  );
}

test('v2 ABI sticky table: Header scroll_y drives sticky margin box and flags via air_layout_sticky_ptr/count', async () => {
  const api = await instantiateKernel();
  const arena = makeArena(api);
  arena.reserve(8192);
  const styles = [arena.alloc(512), arena.alloc(512)];
  styleBlock(arena, styles[0], 200, 100);
  styleBlock(arena, styles[1], 100, 30);
  styleWordU32(arena, styles[1], W_POSITION, POSITION_STICKY);
  styleWordU32(arena, styles[1], W_TOP_UNIT, UNIT_PX);
  styleWordF32(arena, styles[1], W_TOP_VALUE, 10);
  const flatStyles = copyStyles(arena, styles);
  const cols = allocColumns(arena, [
    { parent: -1, style: 0, external: 100 },
    { parent: 0, style: 1, external: 101, flags: 1 << 4 /* STICKY */ },
  ]);
  const header = arena.alloc(48);
  writeHeader(arena, header, { nodeCount: 2, styleCount: 2, viewportW: 400, viewportH: 300 });
  const handle = api.air_layout_session_new();
  assert.notEqual(handle, 0);
  try {
    assert.equal(setTree(api, handle, header, cols, flatStyles), ERR_OK);
    assert.equal(api.air_layout_relayout_viewport(handle, 0, 0, 400, 300, 0, 20, 1), ERR_OK);
    assert.equal(api.air_layout_sticky_count(handle), 1);
    const stickyPtr = api.air_layout_sticky_ptr(handle);
    assert.notEqual(stickyPtr, 0);
    let dv = new DataView(api.memory.buffer);
    assert.equal(dv.getUint32(stickyPtr + STICKY_NODE_INDEX_OFF, true), 1);
    // viewport_start_y = 20, sticky_start = 30 > static 0 → margin box y = 30
    near(dv.getFloat32(stickyPtr + STICKY_MARGIN_BOX_OFF + 4, true), 30, 1e-3, 'sticky margin y');
    near(dv.getFloat32(stickyPtr + STICKY_INSET_TOP_OFF, true), 10, 1e-3, 'sticky inset top');
    const flags = dv.getUint32(stickyPtr + STICKY_FLAGS_OFF, true);
    assert.equal(flags & STICKY_FLAG_IS_STICKY, STICKY_FLAG_IS_STICKY);
    assert.equal(flags & STICKY_FLAG_SHIFTED_Y, STICKY_FLAG_SHIFTED_Y);

    const outPtr = api.air_layout_output_ptr(handle);
    dv = new DataView(api.memory.buffer);
    const row1 = rowAt(dv, outPtr, 1);
    assert.equal(row1.stickyIndex, 0);
    assert.notEqual(row1.flagsOut & FLAG_STICKY, 0);
    assert.deepEqual(row1.rectBorder, [0, 0, 100, 30], 'static border box stays in flow');
    assert.deepEqual(row1.rectMargin, [0, 30, 100, 30], 'displaced sticky margin box');

    // Negative scroll: sticky_start = -40 < static 0 → no shift, flags IS_STICKY only.
    assert.equal(api.air_layout_relayout_viewport(handle, 0, 0, 400, 300, 0, -50, 1), ERR_OK);
    dv = new DataView(api.memory.buffer);
    const ptr2 = api.air_layout_sticky_ptr(handle);
    near(dv.getFloat32(ptr2 + STICKY_MARGIN_BOX_OFF + 4, true), 0, 1e-3, 'unshifted margin y');
    assert.equal(dv.getUint32(ptr2 + STICKY_FLAGS_OFF, true), STICKY_FLAG_IS_STICKY);
  } finally {
    api.air_layout_session_free(handle);
  }
});

test('v2 ABI pseudo specs: air_layout_set_pseudo_specs/air_layout_pseudo_* expose synthesized before/after rows and text', async () => {
  const api = await instantiateKernel();
  const arena = makeArena(api);
  arena.reserve(8192);
  const styles = [
    arena.alloc(512),
    arena.alloc(512),
    arena.alloc(512),
    arena.alloc(512),
  ];
  styleFlexColumn(arena, styles[0], 200, 100);
  styleFlexColumn(arena, styles[1], 200, 60);
  styleBlock(arena, styles[2], 100, 20);
  styleBlock(arena, styles[3], 100, 10);
  const flatStyles = copyStyles(arena, styles);
  const cols = allocColumns(arena, [
    { parent: -1, style: 0, external: 100 },
    { parent: 0, style: 1, external: 101 },
  ]);
  const header = arena.alloc(48);
  writeHeader(arena, header, { nodeCount: 2, styleCount: 4, textRunCount: 1, viewportW: 200, viewportH: 120 });
  const handle = api.air_layout_session_new();
  try {
    assert.equal(setTree(api, handle, header, cols, flatStyles), ERR_OK);
    const textPtr = arena.alloc(2);
    arena.bytes(textPtr, Buffer.from('ab', 'utf8'));
    const advancesPtr = arena.alloc(8);
    arena.f32(advancesPtr, 5);
    arena.f32(advancesPtr + 4, 5);
    const runDesc = arena.alloc(72);
    writeTextDesc(arena, runDesc, {
      bytesPtr: textPtr,
      bytesLen: 2,
      advancesPtr,
      advancesLen: 2,
      metrics: { ascent: 12, descent: 4, normalLineHeight: 20, lineAscent: 12, lineBoxHeight: 20, xHeight: 6 },
    });
    assert.equal(api.air_layout_stage_text_run(handle, runDesc), ERR_OK);

    const descs = arena.alloc(64);
    // origin row 1 ::before with text run 0
    arena.u32(descs + 0, 1);
    arena.u32(descs + 4, 1); // kind before
    arena.u32(descs + 8, 2); // style 2
    arena.u32(descs + 12, 0); // text run 0
    arena.u32(descs + 16, 0);
    arena.u32(descs + 20, 0);
    arena.f32(descs + 24, 0);
    arena.f32(descs + 28, 0);
    // origin row 1 ::after without text
    arena.u32(descs + 32, 1);
    arena.u32(descs + 36, 2);
    arena.u32(descs + 40, 3);
    arena.u32(descs + 44, NONE_TEXT_RUN);
    arena.u32(descs + 48, 0);
    arena.u32(descs + 52, 0);
    arena.f32(descs + 56, 0);
    arena.f32(descs + 60, 0);
    assert.equal(api.air_layout_set_pseudo_specs(handle, descs, 2), ERR_OK);
    assert.equal(api.air_layout_relayout_viewport(handle, 0, 0, 200, 120, 0, 0, 1), ERR_OK);
    assert.equal(api.air_layout_output_count(handle), 4);
    assert.equal(api.air_layout_pseudo_count(handle), 4);
    const outPtr = api.air_layout_output_ptr(handle);
    let dv = new DataView(api.memory.buffer);
    const rows = [0, 1, 2, 3].map((i) => rowAt(dv, outPtr, i));
    assert.equal(rows[0].externalNodeId, 100);
    assert.equal(rows[1].externalNodeId, 101);
    assert.equal(rows[2].externalNodeId, NONE_EXTERNAL_NODE_ID);
    assert.equal(rows[3].externalNodeId, NONE_EXTERNAL_NODE_ID);
    assert.equal(rows[2].flagsOut & FLAG_PSEUDO, FLAG_PSEUDO);
    assert.equal(rows[2].flagsOut & FLAG_PSEUDO_BEFORE, FLAG_PSEUDO_BEFORE);
    assert.equal(rows[3].flagsOut & FLAG_PSEUDO_AFTER, FLAG_PSEUDO_AFTER);
    assert.equal(rows[2].lineCount, 1);
    assert.equal(rows[2].rectBorder[2], 100);
    assert.equal(rows[2].rectBorder[3], 20);
    assert.equal(rows[3].rectBorder[1], 20);
    assert.equal(rows[3].rectBorder[3], 10);

    const pseudoPtr = api.air_layout_pseudo_ptr(handle);
    assert.notEqual(pseudoPtr, 0);
    const p = new DataView(api.memory.buffer, pseudoPtr, 4 * PSEUDO_STRIDE);
    assert.equal(p.getUint32(0 * PSEUDO_STRIDE + PSEUDO_OFF_NODE_ROW, true), 0);
    assert.equal(p.getUint32(0 * PSEUDO_STRIDE + PSEUDO_OFF_PSEUDO_KIND, true), 0);
    assert.equal(p.getUint32(2 * PSEUDO_STRIDE + PSEUDO_OFF_ORIGIN_ROW, true), 1);
    assert.equal(p.getUint32(2 * PSEUDO_STRIDE + PSEUDO_OFF_PSEUDO_KIND, true), 1);
    assert.equal(p.getUint32(3 * PSEUDO_STRIDE + PSEUDO_OFF_ORIGIN_ROW, true), 1);
    assert.equal(p.getUint32(3 * PSEUDO_STRIDE + PSEUDO_OFF_PSEUDO_KIND, true), 2);

    assert.equal(api.air_layout_lines_count(handle), 1);
    const line = lineAt(new DataView(api.memory.buffer), api.air_layout_lines_ptr(handle), 0);
    assert.equal(line.nodeRow, 2);
    assert.equal(line.endChar, 2);
    near(line.w, 10, 1e-4, 'pseudo text width');

    // invalid descriptor (origin out of range) rejected
    assert.equal(api.air_layout_set_pseudo_specs(handle, descs + 64 - 32, 1), ERR_OK); // valid re-set
    const bad = arena.alloc(32);
    arena.zero(bad, 32);
    arena.u32(bad, 9);
    arena.u32(bad + 4, 1);
    arena.u32(bad + 12, NONE_TEXT_RUN);
    assert.equal(api.air_layout_set_pseudo_specs(handle, bad, 1), ERR_INVALID_RECORD);

    // clear specs -> base rows restored
    assert.equal(api.air_layout_set_pseudo_specs(handle, 0, 0), ERR_OK);
    assert.equal(api.air_layout_relayout_viewport(handle, 0, 0, 200, 120, 0, 0, 1), ERR_OK);
    assert.equal(api.air_layout_output_count(handle), 2);
    assert.equal(api.air_layout_pseudo_count(handle), 2);
  } finally {
    api.air_layout_session_free(handle);
  }
  assert.equal(api.air_layout_pseudo_ptr(handle), 0);
  assert.equal(api.air_layout_sticky_count(handle), 0);
});

test('v2 ABI clip shapes: air_layout_set_clip_shapes feeds clip_resolve and air_layout_clip_ptr/count', async () => {
  const api = await instantiateKernel();
  const arena = makeArena(api);
  arena.reserve(8192);
  const style = arena.alloc(512);
  styleBlock(arena, style, 100, 50);
  styleWordU32(arena, style, W_CLIP_SHAPE_REF, 1);
  const flatStyles = copyStyles(arena, [style]);
  const cols = allocColumns(arena, [{ parent: -1, style: 0, external: 7 }]);
  const header = arena.alloc(48);
  writeHeader(arena, header, { nodeCount: 1, styleCount: 1, viewportW: 200, viewportH: 100 });
  const handle = api.air_layout_session_new();
  try {
    assert.equal(setTree(api, handle, header, cols, flatStyles), ERR_OK);
    // clipShapes word stream: 1 shape, circle(4), radius length px 25, position center/center.
    const words = new Uint32Array([
      1,
      4,
      0, 0, floatBits(25),
      0, 1,
      0, 1,
    ]);
    const wordsPtr = arena.alloc(words.byteLength);
    new Uint32Array(api.memory.buffer, wordsPtr, words.length).set(words);
    assert.equal(api.air_layout_set_clip_shapes(handle, wordsPtr, words.length), ERR_OK);
    assert.equal(api.air_layout_relayout(handle, header, 0, 0), ERR_OK);
    assert.equal(api.air_layout_clip_count(handle), 1);
    const clipPtr = api.air_layout_clip_ptr(handle);
    assert.notEqual(clipPtr, 0);
    const dv = new DataView(api.memory.buffer, clipPtr, 7 * 4);
    assert.equal(dv.getUint32(0, true), 0, 'node_row');
    assert.equal(dv.getUint32(4, true), 2, 'shape kind circle');
    assert.equal(dv.getUint32(8, true), 0, 'fill rule');
    assert.equal(dv.getUint32(12, true), 0, 'point count');
    near(dv.getFloat32(16, true), 50, 1e-3, 'circle cx');
    near(dv.getFloat32(20, true), 25, 1e-3, 'circle cy');
    near(dv.getFloat32(24, true), 25, 1e-3, 'circle r');
    const outPtr = api.air_layout_output_ptr(handle);
    const row = rowAt(new DataView(api.memory.buffer), outPtr, 0);
    assert.equal(row.clipResolved, 0);
    // trailing word rejected atomically
    const trailing = new Uint32Array(words.length + 1);
    trailing.set(words);
    trailing[words.length] = 9;
    const trailingPtr = arena.alloc(trailing.byteLength);
    new Uint32Array(api.memory.buffer, trailingPtr, trailing.length).set(trailing);
    assert.equal(api.air_layout_set_clip_shapes(handle, trailingPtr, trailing.length), ERR_INVALID_RECORD);
    assert.equal(api.air_layout_set_clip_shapes(handle, 0, 4), ERR_NULL_POINTER);
  } finally {
    api.air_layout_session_free(handle);
  }
});

function floatBits(value) {
  const buf = new ArrayBuffer(4);
  new Float32Array(buf)[0] = value;
  return new Uint32Array(buf)[0];
}

test('v2 ABI FontAsset + font_run_bridge: style font-size/line-height/letter-spacing/white-space drive lines and rich columns', async () => {
  const api = await instantiateKernel();
  const arena = makeArena(api);
  arena.reserve(65536);
  const faf1 = readFileSync(FAF1_FIXTURE_PATH);
  const fontPtr = arena.alloc(faf1.byteLength);
  arena.bytes(fontPtr, faf1);

  function run(whiteSpaceCode, fontSize, lineHeight, letterSpacing) {
    const styles = [arena.alloc(512), arena.alloc(512)];
    styleBlock(arena, styles[0], 300, 160);
    styleBlock(arena, styles[1], 300, 160);
    styleWordU32(arena, styles[1], W_FONT_SIZE_KIND, 1);
    styleWordF32(arena, styles[1], W_FONT_SIZE_VALUE, fontSize);
    styleWordU32(arena, styles[1], W_LINE_HEIGHT_KIND, LINE_HEIGHT_KIND_PX);
    styleWordF32(arena, styles[1], W_LINE_HEIGHT_VALUE, lineHeight);
    styleWordU32(arena, styles[1], W_WHITE_SPACE, whiteSpaceCode);
    styleWordF32(arena, styles[1], W_LETTER_SPACING, letterSpacing);
    const flatStyles = copyStyles(arena, styles);
    const cols = allocColumns(arena, [
      { parent: -1, style: 0, external: 1 },
      { parent: 0, style: 1, external: 2, flags: 1 /* HAS_TEXT */, textRunId: 0 },
    ]);
    const header = arena.alloc(48);
    writeHeader(arena, header, {
      nodeCount: 2,
      styleCount: 2,
      textRunCount: 1,
      fontAssetId: 1,
      viewportW: 300,
      viewportH: 160,
    });
    const handle = api.air_layout_session_new();
    assert.notEqual(handle, 0);
    assert.equal(api.air_layout_register_font_asset(handle, 1, fontPtr, faf1.byteLength), ERR_OK);
    assert.equal(setTree(api, handle, header, cols, flatStyles), ERR_OK);
    const textPtr = arena.alloc(4);
    arena.bytes(textPtr, Buffer.from('a  b', 'utf8'));
    const desc = arena.alloc(72);
    writeTextDesc(arena, desc, { bytesPtr: textPtr, bytesLen: 4, metrics: null });
    assert.equal(api.air_layout_stage_text_run(handle, desc), ERR_OK);
    assert.equal(api.air_layout_relayout(handle, header, 0, 0), ERR_OK);
    const outPtr = api.air_layout_output_ptr(handle);
    const linesPtr = api.air_layout_lines_ptr(handle);
    const dv = new DataView(api.memory.buffer);
    return {
      api,
      handle,
      row: rowAt(dv, outPtr, 1),
      line: lineAt(dv, linesPtr, 0),
      lineCount: api.air_layout_lines_count(handle),
    };
  }

  // normal collapses "a  b" → "a b" (3 chars); line-height 24px box; letter-spacing 2px.
  const normal = run(WHITE_SPACE_NORMAL, 16, 24, 2);
  try {
    assert.equal(normal.lineCount, 1);
    assert.equal(normal.line.endChar, 3, 'white-space normal collapses spaces');
    assert.equal(normal.line.h, 24);
    // ascent 12.796875, descent 3.203125 → half-leading (24-16)/2 + 12.796875
    near(normal.line.baselineY, 16.796875, 1e-3, 'normal baseline');
    assert.notEqual(normal.row.flagsOut & FLAG_HAS_BASELINE, 0);
    assert.equal(normal.row.lineCount, 1);
    assert.equal(normal.row.lineStart, 0);
    assert.ok(normal.line.w > 0);
  } finally {
    normal.api.air_layout_session_free(normal.handle);
  }

  // pre keeps both spaces (4 chars), scale 2 at font-size 32, line-height 48px.
  const pre = run(WHITE_SPACE_PRE, 32, 48, 0);
  try {
    assert.equal(pre.lineCount, 1);
    assert.equal(pre.line.endChar, 4, 'white-space pre preserves spaces');
    assert.equal(pre.line.h, 48);
    near(pre.line.baselineY, 33.59375, 1e-3, 'scaled pre baseline');
    assert.ok(pre.line.w > 0);
    const dv = new DataView(api.memory.buffer);
    const rowBytesPtr = api.air_layout_output_ptr(pre.handle);
    const lineBytesPtr = api.air_layout_lines_ptr(pre.handle);
    assert.notEqual(rowBytesPtr, 0);
    assert.notEqual(lineBytesPtr, 0);
    assert.equal(dv.getUint32(rowBytesPtr + 1 * OUTPUT_STRIDE + OUT_OFF_LINE_COUNT, true), 1);
    assert.equal(dv.getUint32(lineBytesPtr + LINE_OFF_NODE_ROW, true), 1);
  } finally {
    pre.api.air_layout_session_free(pre.handle);
  }
});
