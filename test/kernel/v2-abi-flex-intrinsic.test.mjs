// ABI v2 flex container intrinsic width regression: inline-flex / out-of-flow flex
// containers compute max-content and min-content widths from their child rows
// (element items + HAS_TEXT text rows) instead of an always-empty inline table.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const WASM_PATH = path.join(AUDIT_DIR, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');

const V2_ABI_VERSION = 2;
const HEADER_FULL = 1;
const FONT_ASSET_NONE = 0xffffffff;
const NONE_TEXT_RUN = 0xffffffff;
const NAN32 = 0x7fc00000;

const OUTPUT_STRIDE = 136;
const OUT_OFF_RECT_BORDER = 8;
const OUT_OFF_EXTERNAL_NODE_ID = 132;

const ERR_OK = 0;

const W_DISPLAY = 1;
const W_POSITION = 2;
const W_WIDTH_UNIT = 7;
const W_WIDTH_VALUE = 8;
const W_HEIGHT_UNIT = 9;
const W_HEIGHT_VALUE = 10;
const W_LEFT_UNIT = 49;
const W_LEFT_VALUE = 50;
const W_FLEX_DIRECTION = 57;
const W_FLEX_SHRINK_KIND = 61;
const W_FLEX_SHRINK_VALUE = 62;
const W_FONT_SIZE_KIND = 75;
const W_FONT_SIZE_VALUE = 76;
const W_LINE_HEIGHT_KIND = 77;
const W_LINE_HEIGHT_VALUE = 78;
const W_WHITE_SPACE = 80;

const DISPLAY_BLOCK = 2;
const DISPLAY_INLINE_BLOCK = 4;
const DISPLAY_FLEX = 5;
const DISPLAY_INLINE_FLEX = 6;
const POSITION_RELATIVE = 2;
const POSITION_ABSOLUTE = 3;
const FLEX_DIRECTION_ROW = 1;
const LINE_HEIGHT_KIND_PX = 2;
const WHITE_SPACE_NORMAL = 1;
const UNIT_PX = 1;
const SCALAR_KIND_VALUE = 1;

const NODE_HAS_TEXT = 1 << 0;

async function instantiateKernel() {
  const { instance } = await WebAssembly.instantiate(readFileSync(WASM_PATH), {});
  return instance.exports;
}

function makeArena(api) {
  let pos = 0;
  const view = () => new DataView(api.memory.buffer);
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
    bytes(ptr, data) {
      new Uint8Array(api.memory.buffer, ptr, data.length).set(data);
    },
    u32(ptr, value) {
      view().setUint32(ptr, value >>> 0, true);
    },
    i32(ptr, value) {
      view().setInt32(ptr, value | 0, true);
    },
    u16(ptr, value) {
      view().setUint16(ptr, value, true);
    },
    f32(ptr, value) {
      view().setFloat32(ptr, value, true);
    },
  };
}

function writeHeader(arena, ptr, opts) {
  const {
    nodeCount,
    styleCount,
    textRunCount = 0,
    viewportW = 400,
    viewportH = 200,
    rootFontSize = 16,
  } = opts;
  arena.u32(ptr, V2_ABI_VERSION);
  arena.u32(ptr + 4, HEADER_FULL);
  arena.f32(ptr + 8, viewportW);
  arena.f32(ptr + 12, viewportH);
  arena.f32(ptr + 16, rootFontSize);
  arena.u32(ptr + 20, nodeCount);
  arena.u32(ptr + 24, styleCount);
  arena.u32(ptr + 28, textRunCount);
  arena.u32(ptr + 32, FONT_ASSET_NONE);
  arena.f32(ptr + 36, 0);
  arena.f32(ptr + 40, 0);
  arena.f32(ptr + 44, 1);
}

function styleBase(arena, ptr) {
  arena.zero(ptr, 512);
}

function setPx(arena, ptr, unitWord, valueWord, value) {
  arena.u32(ptr + unitWord * 4, UNIT_PX);
  arena.f32(ptr + valueWord * 4, value);
}

function styleBlock(arena, ptr, { width, height, position } = {}) {
  styleBase(arena, ptr);
  arena.u32(ptr + W_DISPLAY * 4, DISPLAY_BLOCK);
  if (position !== undefined) arena.u32(ptr + W_POSITION * 4, position);
  if (width !== undefined) setPx(arena, ptr, W_WIDTH_UNIT, W_WIDTH_VALUE, width);
  if (height !== undefined) setPx(arena, ptr, W_HEIGHT_UNIT, W_HEIGHT_VALUE, height);
}

function styleFlex(arena, ptr, { display = DISPLAY_FLEX, position, direction = FLEX_DIRECTION_ROW, left } = {}) {
  styleBase(arena, ptr);
  arena.u32(ptr + W_DISPLAY * 4, display);
  if (position !== undefined) arena.u32(ptr + W_POSITION * 4, position);
  arena.u32(ptr + W_FLEX_DIRECTION * 4, direction);
  if (left !== undefined) setPx(arena, ptr, W_LEFT_UNIT, W_LEFT_VALUE, left);
}

function styleTextRow(arena, ptr) {
  styleBase(arena, ptr);
  arena.u32(ptr + W_DISPLAY * 4, DISPLAY_INLINE_BLOCK);
  arena.u32(ptr + W_FONT_SIZE_KIND * 4, SCALAR_KIND_VALUE);
  arena.f32(ptr + W_FONT_SIZE_VALUE * 4, 16);
  arena.u32(ptr + W_LINE_HEIGHT_KIND * 4, LINE_HEIGHT_KIND_PX);
  arena.f32(ptr + W_LINE_HEIGHT_VALUE * 4, 20);
  arena.u32(ptr + W_WHITE_SPACE * 4, WHITE_SPACE_NORMAL);
}

function writeTextDesc(arena, ptr, opts) {
  const { runId = 0, textPtr, textLen, advancesPtr, advancesLen } = opts;
  arena.zero(ptr, 72);
  arena.u32(ptr, runId);
  arena.u32(ptr + 4, 0); // utf8
  arena.u32(ptr + 8, textPtr);
  arena.u32(ptr + 12, textLen);
  arena.u32(ptr + 16, FONT_ASSET_NONE);
  arena.u32(ptr + 20, NAN32); // fontSizePx
  arena.u32(ptr + 24, 1); // applyKerning
  arena.u32(ptr + 28, advancesPtr);
  arena.u32(ptr + 32, advancesLen);
  arena.u32(ptr + 36, 1); // metrics present
  arena.f32(ptr + 40, 12); // ascent
  arena.f32(ptr + 44, 4); // descent
  arena.f32(ptr + 48, 20); // normalLineHeight
  arena.f32(ptr + 52, 12); // lineAscent
  arena.f32(ptr + 56, 20); // lineBoxHeight
  arena.u32(ptr + 60, NAN32); // trimWidth
  arena.f32(ptr + 64, 8); // xHeight
  arena.u32(ptr + 68, 0);
}

function allocColumns(arena, rows) {
  const n = rows.length;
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
    const row = rows[i];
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

function buildSession(api, arena, { styles, rows, text = 'ABC DEF', advance = 8 }) {
  const n = rows.length;
  const header = arena.alloc(48);
  writeHeader(arena, header, {
    nodeCount: n,
    styleCount: styles.length,
    textRunCount: 1,
  });
  const cols = allocColumns(arena, rows);
  const styleTable = arena.alloc(styles.length * 512);
  for (let i = 0; i < styles.length; i += 1) styles[i](arena, styleTable + i * 512);
  const handle = api.air_layout_session_new();
  assert.notEqual(handle, 0);
  const rc = api.air_layout_set_tree(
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
    styleTable,
  );
  assert.equal(rc, ERR_OK, 'air_layout_set_tree succeeds');

  const chars = [...text].length;
  const textPtr = arena.alloc(chars);
  arena.bytes(textPtr, Buffer.from(text, 'utf8'));
  const advancesPtr = arena.alloc(chars * 4);
  for (let i = 0; i < chars; i += 1) arena.f32(advancesPtr + i * 4, advance);
  const desc = arena.alloc(72);
  writeTextDesc(arena, desc, { textPtr, textLen: chars, advancesPtr, advancesLen: chars });
  assert.equal(api.air_layout_stage_text_run(handle, desc), ERR_OK, 'text run stages');
  assert.equal(api.air_layout_relayout(handle, header, 0, 0), ERR_OK, 'relayout succeeds');
  return { handle, header, cols };
}

function readBoxes(api, handle, nodeCount) {
  assert.equal(api.air_layout_output_count(handle), nodeCount);
  const outPtr = api.air_layout_output_ptr(handle);
  const dv = new DataView(api.memory.buffer);
  const rows = new Map();
  for (let i = 0; i < nodeCount; i += 1) {
    const base = outPtr + i * OUTPUT_STRIDE;
    const external = dv.getUint32(base + OUT_OFF_EXTERNAL_NODE_ID, true);
    rows.set(external, [0, 1, 2, 3].map((k) => dv.getFloat32(base + OUT_OFF_RECT_BORDER + k * 4, true)));
  }
  return rows;
}

function near(actual, expected, tol, what) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tol,
    `${what}: expected ${expected} ± ${tol}, got ${actual}`,
  );
}

function makeItemStyle(arena) {
  return (a, p) => styleBlock(a, p, { width: 7, height: 7 });
}

test('inline-flex auto width sums element and text-row flex items (V2 tree flow)', async () => {
  const api = await instantiateKernel();
  const arena = makeArena(api);
  arena.reserve(16384);
  const session = buildSession(api, arena, {
    styles: [
      (a, p) => styleBlock(a, p), // block root
      (a, p) => styleFlex(a, p, { display: DISPLAY_INLINE_FLEX }),
      makeItemStyle(arena),
      (a, p) => styleTextRow(a, p),
    ],
    rows: [
      { parent: -1, style: 0, external: 100 },
      { parent: 0, style: 1, external: 101 },
      { parent: 1, style: 2, external: 102 },
      { parent: 1, style: 3, external: 103, flags: NODE_HAS_TEXT, textRunId: 0 },
    ],
  });
  try {
    const boxes = readBoxes(api, session.handle, 4);
    const flex = boxes.get(101);
    const item = boxes.get(102);
    const textRow = boxes.get(103);
    near(flex[2], 63, 0.01, 'inline-flex width (7 + 56)');
    assert.ok(flex[2] > 0, 'inline-flex container must not collapse to 0 width');
    near(item[2], 7, 0.01, 'fixed-width flex item width');
    near(textRow[2], 56, 0.01, 'text-row flex item width');
    assert.ok(item[2] > 0 && textRow[2] > 0, 'flex children must not collapse to 0');
    near(item[0], 0, 0.01, 'item x');
    near(textRow[0], 7, 0.01, 'text-row x after item');
  } finally {
    api.air_layout_session_free(session.handle);
  }
});

test('position:absolute flex container computes intrinsic width from child rows', async () => {
  const api = await instantiateKernel();
  const arena = makeArena(api);
  arena.reserve(16384);
  const session = buildSession(api, arena, {
    styles: [
      (a, p) => styleBlock(a, p, { width: 300, height: 100, position: POSITION_RELATIVE }),
      (a, p) => styleFlex(a, p, { display: DISPLAY_FLEX, position: POSITION_ABSOLUTE }),
      (a, p) => styleBlock(a, p, { width: 7, height: 7 }),
      (a, p) => styleTextRow(a, p),
    ],
    rows: [
      { parent: -1, style: 0, external: 200 },
      { parent: 0, style: 1, external: 201 },
      { parent: 1, style: 2, external: 202 },
      { parent: 1, style: 3, external: 203, flags: NODE_HAS_TEXT, textRunId: 0 },
    ],
  });
  try {
    const boxes = readBoxes(api, session.handle, 4);
    near(boxes.get(201)[2], 63, 0.01, 'absolute flex width');
    near(boxes.get(202)[2], 7, 0.01, 'absolute flex item width');
    near(boxes.get(203)[2], 56, 0.01, 'absolute flex text-row width');
  } finally {
    api.air_layout_session_free(session.handle);
  }
});

test('narrow absolute flex container honors min-content width for text and fixed items', async () => {
  const api = await instantiateKernel();
  const arena = makeArena(api);
  arena.reserve(16384);
  const session = buildSession(api, arena, {
    styles: [
      (a, p) => styleBlock(a, p, { width: 30, height: 100, position: POSITION_RELATIVE }),
      (a, p) => styleFlex(a, p, { display: DISPLAY_FLEX, position: POSITION_ABSOLUTE, left: 0 }),
      (a, p) => {
        styleBlock(a, p, { width: 7, height: 7 });
        a.u32(p + W_FLEX_SHRINK_KIND * 4, SCALAR_KIND_VALUE);
        a.f32(p + W_FLEX_SHRINK_VALUE * 4, 0);
      },
      (a, p) => styleTextRow(a, p),
    ],
    rows: [
      { parent: -1, style: 0, external: 300 },
      { parent: 0, style: 1, external: 301 },
      { parent: 1, style: 2, external: 302 },
      { parent: 1, style: 3, external: 303, flags: NODE_HAS_TEXT, textRunId: 0 },
    ],
  });
  try {
    const boxes = readBoxes(api, session.handle, 4);
    // min-content = 7 (fixed item) + 24 ("ABC") = 31, clamped against available 30.
    near(boxes.get(301)[2], 31, 0.01, 'narrow absolute flex min-content width');
    near(boxes.get(302)[2], 7, 0.01, 'fixed-width item stays 7');
    near(boxes.get(303)[2], 24, 0.01, 'text row keeps longest-word width');
    near(boxes.get(303)[3], 40, 0.01, 'text row wraps to two 20px lines');
  } finally {
    api.air_layout_session_free(session.handle);
  }
});
