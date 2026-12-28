// ABI v2 side-table feed (air_layout_set_side_tables) wasm-level checks:
// numeric word stream → grid tracks/auto-flow, table display override + table styles,
// flex align-content, cache invalidation on side-table change, and fail-closed guards.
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
const ERR_OK = 0;
const ERR_NULL_POINTER = 29;
const ERR_MISALIGNED_POINTER = 30;
const ERR_INVALID_HANDLE = 32;
const ERR_INVALID_RECORD = 36;
const OUTPUT_STRIDE = 136;
const OUT_OFF_RECT_BORDER = 8;
const OUT_OFF_EXTERNAL_NODE_ID = 132;

const W_DISPLAY = 1;
const W_WIDTH_UNIT = 7;
const W_WIDTH_VALUE = 8;
const W_HEIGHT_UNIT = 9;
const W_HEIGHT_VALUE = 10;
const W_ROW_GAP_UNIT = 51;
const W_ROW_GAP_VALUE = 52;
const W_COLUMN_GAP_UNIT = 53;
const W_COLUMN_GAP_VALUE = 54;
const W_FLEX_DIRECTION = 57;
const W_FLEX_WRAP = 58;
const W_ALIGN_ITEMS = 68;
const W_ALIGN_CONTENT = 70;
const UNIT_PX = 1;
const DISPLAY_BLOCK = 2;
const DISPLAY_FLEX = 5;
const DISPLAY_GRID = 7;
const DISPLAY_TABLE = 9;
const DISPLAY_TABLE_CELL = 13;
const FLEX_DIRECTION_ROW = 1;
const FLEX_WRAP_WRAP = 2;
const ALIGN_FLEX_START = 2;
const ALIGN_SPACE_BETWEEN = 10;

const SIDE_MAGIC = 0x41495253;
const SIDE_VERSION = 1;
const F_DISPLAY_OVERRIDE = 1;
const F_GRID_TEMPLATE_COLUMNS = 2;
const F_GRID_AUTO_FLOW = 6;
const F_TABLE_LAYOUT = 13;
const F_BORDER_SPACING = 15;
const D_TABLE_ROW = 14;
const T_LENGTH = 2;
const T_FR = 3;
const U_PX = 1;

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
    words(ptr, list) {
      const view = new DataView(api.memory.buffer);
      for (let i = 0; i < list.length; i += 1) view.setUint32(ptr + i * 4, list[i] >>> 0, true);
    },
  };
}

function writeHeader(arena, ptr, { nodeCount, styleCount, viewportW = 300, viewportH = 600 }) {
  arena.u32(ptr, V2_ABI_VERSION);
  arena.u32(ptr + 4, HEADER_FULL);
  arena.f32(ptr + 8, viewportW);
  arena.f32(ptr + 12, viewportH);
  arena.f32(ptr + 16, 16);
  arena.u32(ptr + 20, nodeCount);
  arena.u32(ptr + 24, styleCount);
  arena.u32(ptr + 28, 0);
  arena.u32(ptr + 32, FONT_ASSET_NONE);
  arena.f32(ptr + 36, 0);
  arena.f32(ptr + 40, 0);
  arena.f32(ptr + 44, 1);
}

function styleBase(arena, ptr) {
  arena.zero(ptr, 512);
}

function styleBlock(arena, ptr, width, height) {
  styleBase(arena, ptr);
  arena.u32(ptr + W_DISPLAY * 4, DISPLAY_BLOCK);
  if (width !== undefined && width !== null) {
    arena.u32(ptr + W_WIDTH_UNIT * 4, UNIT_PX);
    arena.f32(ptr + W_WIDTH_VALUE * 4, width);
  }
  if (height !== undefined && height !== null) {
    arena.u32(ptr + W_HEIGHT_UNIT * 4, UNIT_PX);
    arena.f32(ptr + W_HEIGHT_VALUE * 4, height);
  }
}

function styleDisplay(arena, ptr, display) {
  styleBase(arena, ptr);
  arena.u32(ptr + W_DISPLAY * 4, display);
}

function sideStream(records) {
  const out = [SIDE_MAGIC, SIDE_VERSION, records.length];
  for (const [styleId, fields] of records) {
    out.push(styleId, fields.length);
    for (const [fieldId, payload] of fields) {
      out.push(fieldId, payload.length, ...payload);
    }
  }
  return out;
}

function trackLength(px) {
  return [T_LENGTH, U_PX, f32Bits(px)];
}

function trackFr(fr) {
  return [T_FR, f32Bits(fr)];
}

function f32Bits(value) {
  const buf = new ArrayBuffer(4);
  new Float32Array(buf)[0] = value;
  return new Uint32Array(buf)[0];
}

function writeSideWords(arena, list) {
  const ptr = arena.alloc(list.length * 4);
  arena.words(ptr, list);
  return ptr;
}

function writeSession(api, arena, { styles, nodes }) {
  const n = nodes.length;
  const header = arena.alloc(48);
  writeHeader(arena, header, { nodeCount: n, styleCount: styles.length });
  const parent = arena.alloc(Math.max(1, n) * 4);
  const styleId = arena.alloc(Math.max(1, n) * 4);
  const flags = arena.alloc(Math.max(1, n) * 4);
  const textRunId = arena.alloc(Math.max(1, n) * 4);
  const intrinsicW = arena.alloc(Math.max(1, n) * 4);
  const intrinsicH = arena.alloc(Math.max(1, n) * 4);
  const colSpan = arena.alloc(Math.max(1, n) * 2);
  const rowSpan = arena.alloc(Math.max(1, n) * 2);
  const external = arena.alloc(Math.max(1, n) * 4);
  for (let i = 0; i < n; i += 1) {
    const node = nodes[i];
    arena.i32(parent + i * 4, node.parent);
    arena.u32(styleId + i * 4, node.style);
    arena.u32(flags + i * 4, 0);
    arena.u32(textRunId + i * 4, NONE_TEXT_RUN);
    arena.f32(intrinsicW + i * 4, 0);
    arena.f32(intrinsicH + i * 4, 0);
    arena.u16(colSpan + i * 2, 1);
    arena.u16(rowSpan + i * 2, 1);
    arena.u32(external + i * 4, node.external);
  }
  const styleTable = arena.alloc(styles.length * 512);
  for (let i = 0; i < styles.length; i += 1) {
    styles[i](arena, styleTable + i * 512);
  }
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
    external,
    styleTable,
  );
  assert.equal(rc, ERR_OK, 'set_tree succeeds');
  return { handle, header };
}

function readBoxes(api, handle, nodeCount) {
  const rows = new Map();
  const count = api.air_layout_output_count(handle);
  assert.equal(count, nodeCount);
  const outPtr = api.air_layout_output_ptr(handle);
  assert.notEqual(outPtr, 0);
  const dv = new DataView(api.memory.buffer);
  for (let i = 0; i < count; i += 1) {
    const base = outPtr + i * OUTPUT_STRIDE;
    const external = dv.getUint32(base + OUT_OFF_EXTERNAL_NODE_ID, true);
    rows.set(external, [0, 1, 2, 3].map((k) => dv.getFloat32(base + OUT_OFF_RECT_BORDER + k * 4, true)));
  }
  return rows;
}

function relayout(api, session) {
  const rc = api.air_layout_relayout(session.handle, session.header, 0, 0);
  assert.equal(rc, ERR_OK, 'relayout succeeds');
}

function assertRect(actual, expected, label, eps = 1e-3) {
  assert.ok(actual, `${label} box exists`);
  for (let i = 0; i < 4; i += 1) {
    assert.ok(
      Math.abs(actual[i] - expected[i]) <= eps,
      `${label}[${i}]: expected ${expected[i]}, got ${actual[i]}`,
    );
  }
}

test('air_layout_set_side_tables feeds grid tracks/auto-flow through wasm and rejects malformed streams', async () => {
  const api = await instantiateKernel();
  const arena = makeArena(api);
  arena.reserve(8192);

  const styles = [
    (a, p) => {
      styleBase(a, p);
      a.u32(p + W_DISPLAY * 4, DISPLAY_GRID);
      a.u32(p + W_WIDTH_UNIT * 4, UNIT_PX);
      a.f32(p + W_WIDTH_VALUE * 4, 300);
      a.u32(p + W_COLUMN_GAP_UNIT * 4, UNIT_PX);
      a.f32(p + W_COLUMN_GAP_VALUE * 4, 10);
      a.u32(p + W_ROW_GAP_UNIT * 4, UNIT_PX);
      a.f32(p + W_ROW_GAP_VALUE * 4, 4);
    },
    (a, p) => styleBlock(a, p, null, 20),
  ];
  const nodes = [
    { parent: -1, style: 0, external: 10 },
    { parent: 0, style: 1, external: 11 },
    { parent: 0, style: 1, external: 12 },
    { parent: 0, style: 1, external: 13 },
  ];
  const session = writeSession(api, arena, { styles, nodes });
  const columns = [2, ...trackLength(100), ...trackFr(1)];
  const stream = sideStream([[0, [[F_GRID_TEMPLATE_COLUMNS, columns], [F_GRID_AUTO_FLOW, [0]]]]]);
  const sidePtr = writeSideWords(arena, stream);
  assert.equal(api.air_layout_set_side_tables(session.handle, sidePtr, stream.length), ERR_OK);
  relayout(api, session);
  let boxes = readBoxes(api, session.handle, 4);
  assertRect(boxes.get(11), [0, 0, 100, 20], 'grid a');
  assertRect(boxes.get(12), [110, 0, 190, 20], 'grid b');
  assertRect(boxes.get(13), [0, 24, 100, 20], 'grid c');

  // Pointer guards and malformed record rejection.
  assert.equal(api.air_layout_set_side_tables(0, 0, 0), ERR_INVALID_HANDLE);
  assert.equal(api.air_layout_set_side_tables(session.handle, 0, 1), ERR_NULL_POINTER);
  assert.equal(api.air_layout_set_side_tables(session.handle, sidePtr + 1, 1), ERR_MISALIGNED_POINTER);
  const badPtr = writeSideWords(arena, [0x12345678, 1, 0]);
  const stateBefore = boxes.get(11);
  assert.equal(api.air_layout_set_side_tables(session.handle, badPtr, 3), ERR_INVALID_RECORD);
  // Failed update is atomic: a fresh relayout keeps the previously registered grid geometry.
  relayout(api, session);
  boxes = readBoxes(api, session.handle, 4);
  assertRect(boxes.get(11), stateBefore, 'grid a after rejected update');

  // Empty word slice clears the side table; layout remains valid (grid degrades).
  assert.equal(api.air_layout_set_side_tables(session.handle, 0, 0), ERR_OK);
  relayout(api, session);
  boxes = readBoxes(api, session.handle, 4);
  assert.equal(boxes.size, 4);
  api.air_layout_session_free(session.handle);
});

test('air_layout_set_side_tables feeds table row display override and table styles through wasm', async () => {
  const api = await instantiateKernel();
  const arena = makeArena(api);
  arena.reserve(8192);

  const styles = [
    (a, p) => styleBlock(a, p, 300, null),
    (a, p) => {
      styleBase(a, p);
      a.u32(p + W_DISPLAY * 4, DISPLAY_TABLE);
      a.u32(p + W_WIDTH_UNIT * 4, UNIT_PX);
      a.f32(p + W_WIDTH_VALUE * 4, 200);
    },
    (a, p) => styleDisplay(a, p, DISPLAY_BLOCK), // resolver-degraded table-row
    (a, p) => {
      styleBase(a, p);
      a.u32(p + W_DISPLAY * 4, DISPLAY_TABLE_CELL);
      a.u32(p + W_WIDTH_UNIT * 4, UNIT_PX);
      a.f32(p + W_WIDTH_VALUE * 4, 100);
      a.u32(p + W_HEIGHT_UNIT * 4, UNIT_PX);
      a.f32(p + W_HEIGHT_VALUE * 4, 10);
    },
    (a, p) => {
      styleBase(a, p);
      a.u32(p + W_DISPLAY * 4, DISPLAY_TABLE_CELL);
      a.u32(p + W_WIDTH_UNIT * 4, UNIT_PX);
      a.f32(p + W_WIDTH_VALUE * 4, 80);
      a.u32(p + W_HEIGHT_UNIT * 4, UNIT_PX);
      a.f32(p + W_HEIGHT_VALUE * 4, 15);
    },
  ];
  const nodes = [
    { parent: -1, style: 0, external: 20 },
    { parent: 0, style: 1, external: 21 },
    { parent: 1, style: 2, external: 22 },
    { parent: 2, style: 3, external: 23 },
    { parent: 2, style: 4, external: 24 },
  ];
  const session = writeSession(api, arena, { styles, nodes });
  const streamAuto = sideStream([[2, [[F_DISPLAY_OVERRIDE, [D_TABLE_ROW]]]]]);
  const ptrAuto = writeSideWords(arena, streamAuto);
  assert.equal(api.air_layout_set_side_tables(session.handle, ptrAuto, streamAuto.length), ERR_OK);
  relayout(api, session);
  let boxes = readBoxes(api, session.handle, 5);
  assertRect(boxes.get(23), [0, 0, (100 * 200) / 180, 15], 'table td1 auto');
  assertRect(boxes.get(24), [(100 * 200) / 180, 0, (80 * 200) / 180, 15], 'table td2 auto');

  // Update side table to fixed layout + border-spacing; geometry must refresh (driver cache invalidated).
  const streamFixed = sideStream([
    [2, [[F_DISPLAY_OVERRIDE, [D_TABLE_ROW]]]],
    [1, [[F_TABLE_LAYOUT, [2]], [F_BORDER_SPACING, [2, U_PX, f32Bits(5), U_PX, f32Bits(3)]]]],
  ]);
  const ptrFixed = writeSideWords(arena, streamFixed);
  assert.equal(api.air_layout_set_side_tables(session.handle, ptrFixed, streamFixed.length), ERR_OK);
  relayout(api, session);
  boxes = readBoxes(api, session.handle, 5);
  assertRect(boxes.get(23), [5, 3, 100, 15], 'table td1 fixed+spacing');
  assertRect(boxes.get(24), [110, 3, 80, 15], 'table td2 fixed+spacing');
  api.air_layout_session_free(session.handle);
});

test('flex align-content from typed style words reaches wasm layout', async () => {
  const api = await instantiateKernel();
  const arena = makeArena(api);
  arena.reserve(4096);

  const styles = [
    (a, p) => {
      styleBase(a, p);
      a.u32(p + W_DISPLAY * 4, DISPLAY_FLEX);
      a.u32(p + W_FLEX_DIRECTION * 4, FLEX_DIRECTION_ROW);
      a.u32(p + W_FLEX_WRAP * 4, FLEX_WRAP_WRAP);
      a.u32(p + W_ALIGN_ITEMS * 4, ALIGN_FLEX_START);
      a.u32(p + W_ALIGN_CONTENT * 4, ALIGN_SPACE_BETWEEN);
      a.u32(p + W_WIDTH_UNIT * 4, UNIT_PX);
      a.f32(p + W_WIDTH_VALUE * 4, 100);
      a.u32(p + W_HEIGHT_UNIT * 4, UNIT_PX);
      a.f32(p + W_HEIGHT_VALUE * 4, 100);
    },
    (a, p) => styleBlock(a, p, 60, 20),
  ];
  const nodes = [
    { parent: -1, style: 0, external: 30 },
    { parent: 0, style: 1, external: 31 },
    { parent: 0, style: 1, external: 32 },
  ];
  const session = writeSession(api, arena, { styles, nodes });
  relayout(api, session);
  const boxes = readBoxes(api, session.handle, 3);
  assertRect(boxes.get(31), [0, 0, 60, 20], 'flex item a');
  assertRect(boxes.get(32), [0, 80, 60, 20], 'flex item b');
  api.air_layout_session_free(session.handle);
});
