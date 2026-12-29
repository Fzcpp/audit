// M209: layout kernel inputs are parsed zero-copy from borrowed slices of the
// shared audit-arena Layout slot. FFI pointers are validated against the slot
// window fail-closed (null / misaligned / oversized / truncated / out-of-slot /
// stale relocation, error code 43 = ARENA_POINTER), while valid arena-staged
// inputs keep byte-identical layout semantics and atomic failure behavior.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WASM_PATH = path.join(
  TEST_DIR,
  '..',
  '..',
  'crates',
  'audit-layout-kernel',
  'dist',
  'audit_layout_kernel.wasm',
);
const FAF1_PATH = path.join(
  TEST_DIR,
  '..',
  '..',
  'crates',
  'audit-layout-kernel',
  'tests',
  'fixtures',
  'font_asset_v1.faf1',
);

const V2_VERSION = 2;
const HEADER_FULL = 1;
const HEADER_BYTES = 48;
const FONT_ASSET_NONE = 0xffffffff;
const NONE_TEXT_RUN = 0xffffffff;
const OUTPUT_STRIDE = 136;
const LINE_STRIDE = 40;
const MAX_NODES = 1 << 20;
const SLOT_ALIGN = 64;
const STYLE_BYTES = 512;

const OUT_RECT_BORDER = 8;
const OUT_EXTERNAL_NODE_ID = 132;
const LINE_END_CHAR = 12;
const LINE_W = 24;
const LINE_H = 28;

const ERR_OK = 0;
const ERR_NULL_POINTER = 29;
const ERR_MISALIGNED_POINTER = 30;
const ERR_CAPACITY_EXCEEDED = 31;
const ERR_INVALID_RECORD = 36;
const ERR_ARENA_POINTER = 43;

const W_DISPLAY = 1;
const W_WIDTH_UNIT = 7;
const W_WIDTH_VALUE = 8;
const W_HEIGHT_UNIT = 9;
const W_HEIGHT_VALUE = 10;
const DISPLAY_BLOCK = 2;
const UNIT_PX = 1;
const F32_NAN_BITS = 0x7fc00000;

async function instantiateKernel() {
  const { instance } = await WebAssembly.instantiate(readFileSync(WASM_PATH), {});
  return instance.exports;
}

function makeArena(api, requested) {
  const base = api.air_layout_input_ensure_capacity(requested) >>> 0;
  assert.notEqual(base, 0, 'ensure_capacity returned null');
  const capacity = api.air_layout_input_capacity() >>> 0;
  assert.ok(capacity >= requested, `capacity ${capacity} < requested ${requested}`);
  let pos = base;
  const end = base + capacity;
  return {
    base,
    capacity,
    pos() {
      return pos;
    },
    alloc(bytes, align = 4) {
      pos = (pos + align - 1) & ~(align - 1);
      assert.ok(pos + bytes <= end, `arena overflow ${pos}+${bytes} > ${end}`);
      const p = pos;
      pos += Math.max(1, bytes);
      return p >>> 0;
    },
    dv() {
      return new DataView(api.memory.buffer);
    },
    u32(p, v) {
      new DataView(api.memory.buffer).setUint32(p, v >>> 0, true);
    },
    i32(p, v) {
      new DataView(api.memory.buffer).setInt32(p, v | 0, true);
    },
    f32(p, v) {
      new DataView(api.memory.buffer).setFloat32(p, v, true);
    },
    u16(p, v) {
      new DataView(api.memory.buffer).setUint16(p, v & 0xffff, true);
    },
    bytes(p, data) {
      new Uint8Array(api.memory.buffer, p, data.length).set(data);
    },
  };
}

function writeHeader(arena, ptr, opts) {
  arena.u32(ptr, V2_VERSION);
  arena.u32(ptr + 4, HEADER_FULL);
  arena.f32(ptr + 8, opts.viewportW ?? 300);
  arena.f32(ptr + 12, opts.viewportH ?? 200);
  arena.f32(ptr + 16, 16);
  arena.u32(ptr + 20, opts.nodeCount);
  arena.u32(ptr + 24, opts.styleCount);
  arena.u32(ptr + 28, opts.textRunCount ?? 0);
  arena.u32(ptr + 32, opts.fontAssetId ?? FONT_ASSET_NONE);
  arena.f32(ptr + 36, 0);
  arena.f32(ptr + 40, 0);
  arena.f32(ptr + 44, 1);
}

function writeBlockStyle(arena, ptr, width, height) {
  arena.bytes(ptr, new Uint8Array(STYLE_BYTES));
  arena.u32(ptr + W_DISPLAY * 4, DISPLAY_BLOCK);
  arena.u32(ptr + W_WIDTH_UNIT * 4, UNIT_PX);
  arena.f32(ptr + W_WIDTH_VALUE * 4, width);
  arena.u32(ptr + W_HEIGHT_UNIT * 4, UNIT_PX);
  arena.f32(ptr + W_HEIGHT_VALUE * 4, height);
}

function writeNode(arena, ptrs, opts) {
  arena.i32(ptrs.parent, -1);
  arena.u32(ptrs.styleId, 0);
  arena.u32(ptrs.flags, opts.flags ?? 0);
  arena.u32(ptrs.textRunId, opts.textRunId ?? NONE_TEXT_RUN);
  arena.f32(ptrs.intrinsicW, 0);
  arena.f32(ptrs.intrinsicH, 0);
  arena.u16(ptrs.colSpan, 1);
  arena.u16(ptrs.rowSpan, 1);
  arena.u32(ptrs.externalId, opts.external);
}

function stageSingleNodeTree(api, opts) {
  const arena = makeArena(api, 1024);
  const header = arena.alloc(HEADER_BYTES, 4);
  writeHeader(arena, header, {
    viewportW: opts.viewportW ?? 300,
    viewportH: opts.viewportH ?? 200,
    nodeCount: 1,
    styleCount: 1,
    textRunCount: opts.textRunCount ?? 0,
    fontAssetId: opts.fontAssetId,
  });
  const ptrs = {
    parent: arena.alloc(4, 4),
    styleId: arena.alloc(4, 4),
    flags: arena.alloc(4, 4),
    textRunId: arena.alloc(4, 4),
    intrinsicW: arena.alloc(4, 4),
    intrinsicH: arena.alloc(4, 4),
    colSpan: arena.alloc(2, 2),
    rowSpan: arena.alloc(2, 2),
    externalId: arena.alloc(4, 4),
  };
  writeNode(arena, ptrs, opts);
  const styleTable = arena.alloc(STYLE_BYTES, 4);
  writeBlockStyle(arena, styleTable, opts.width, opts.height);
  const status = api.air_layout_set_tree(
    opts.handle,
    header,
    ptrs.parent,
    ptrs.styleId,
    ptrs.flags,
    ptrs.textRunId,
    ptrs.intrinsicW,
    ptrs.intrinsicH,
    ptrs.colSpan,
    ptrs.rowSpan,
    ptrs.externalId,
    styleTable,
  ) >>> 0;
  return { arena, header, status };
}

function outputBytes(api, handle) {
  const count = api.air_layout_output_count(handle) >>> 0;
  if (count === 0) return new Uint8Array(0);
  const ptr = api.air_layout_output_ptr(handle) >>> 0;
  assert.notEqual(ptr, 0);
  return new Uint8Array(api.memory.buffer, ptr, count * OUTPUT_STRIDE).slice();
}

function outRow(api, handle, index = 0) {
  const ptr = api.air_layout_output_ptr(handle) >>> 0;
  assert.notEqual(ptr, 0);
  const dv = new DataView(api.memory.buffer);
  const base = ptr + index * OUTPUT_STRIDE;
  return {
    x: dv.getFloat32(base + OUT_RECT_BORDER, true),
    y: dv.getFloat32(base + OUT_RECT_BORDER + 4, true),
    w: dv.getFloat32(base + OUT_RECT_BORDER + 8, true),
    h: dv.getFloat32(base + OUT_RECT_BORDER + 12, true),
    external: dv.getUint32(base + OUT_EXTERNAL_NODE_ID, true),
  };
}

function lineRow(api, handle, index = 0) {
  const ptr = api.air_layout_lines_ptr(handle) >>> 0;
  assert.notEqual(ptr, 0);
  const dv = new DataView(api.memory.buffer);
  const base = ptr + index * LINE_STRIDE;
  return {
    endChar: dv.getUint32(base + LINE_END_CHAR, true),
    w: dv.getFloat32(base + LINE_W, true),
    h: dv.getFloat32(base + LINE_H, true),
  };
}

function stageTextRunDesc(api, handle, text, advances) {
  const arena = makeArena(api, 1024);
  const desc = arena.alloc(72, 4);
  const textBytes = new TextEncoder().encode(text);
  const bytesPtr = arena.alloc(textBytes.length, 1);
  arena.bytes(bytesPtr, textBytes);
  const advPtr = arena.alloc(advances.length * 4, 4);
  for (let i = 0; i < advances.length; i += 1) arena.f32(advPtr + i * 4, advances[i]);
  arena.u32(desc + 0, 0);
  arena.u32(desc + 4, 0);
  arena.u32(desc + 8, bytesPtr);
  arena.u32(desc + 12, textBytes.length);
  arena.u32(desc + 16, FONT_ASSET_NONE);
  arena.u32(desc + 20, F32_NAN_BITS);
  arena.u32(desc + 24, 1);
  arena.u32(desc + 28, advPtr);
  arena.u32(desc + 32, advances.length);
  arena.u32(desc + 36, 1);
  arena.f32(desc + 40, 12);
  arena.f32(desc + 44, 4);
  arena.f32(desc + 48, 20);
  arena.f32(desc + 52, 12);
  arena.f32(desc + 56, 20);
  arena.u32(desc + 60, F32_NAN_BITS);
  arena.f32(desc + 64, 6);
  arena.u32(desc + 68, 0);
  return { descPtr: desc, status: api.air_layout_stage_text_run(handle, desc) >>> 0 };
}

function stageDeltaDesc(api, handle, mutate) {
  const arena = makeArena(api, 512);
  const desc = arena.alloc(116, 4);
  arena.bytes(desc, new Uint8Array(116));
  mutate(arena, desc);
  return api.air_layout_apply_delta(handle, desc) >>> 0;
}

async function buildTextSession(api, handle) {
  const tree = stageSingleNodeTree(api, {
    handle,
    width: 200,
    height: 100,
    viewportW: 200,
    viewportH: 100,
    external: 8,
    flags: 1,
    textRunId: 0,
    textRunCount: 1,
  });
  assert.equal(tree.status, ERR_OK);
  const run = stageTextRunDesc(api, handle, 'ab', [10, 20]);
  assert.equal(run.status, ERR_OK);
  // Staging the text run reset the arena cursor over the earlier header, so
  // relayout through the scalar viewport entry (counts come from the session).
  assert.equal(
    api.air_layout_relayout_viewport(handle, 0, 0, 200, 100, 0, 0, 1) >>> 0,
    ERR_OK,
  );
}

test('M209 arena-staged inputs are parsed zero-copy; bad pointers fail closed with code 43', async () => {
  const api = await instantiateKernel();
  const handle = api.air_layout_session_new();
  assert.notEqual(handle, 0);

  const tree = stageSingleNodeTree(api, { handle, width: 120, height: 40, external: 7 });
  assert.equal(tree.status, ERR_OK);
  assert.equal(api.air_layout_relayout(handle, tree.header, 0, 0) >>> 0, ERR_OK);
  assert.equal(api.air_layout_output_count(handle) >>> 0, 1);
  assert.deepEqual(outRow(api, handle, 0), { x: 0, y: 0, w: 120, h: 40, external: 7 });
  const before = outputBytes(api, handle);

  // Stage a fresh small window and probe boundaries.
  const probeBase = api.air_layout_input_ensure_capacity(256) >>> 0;
  assert.notEqual(probeBase, 0);
  const capacity = api.air_layout_input_capacity() >>> 0;
  assert.equal(capacity % SLOT_ALIGN, 0);

  // Out-of-slot above the window.
  const afterWindow = (probeBase + capacity) >>> 0;
  assert.equal(
    api.air_layout_set_tree(handle, afterWindow, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0) >>> 0,
    ERR_ARENA_POINTER,
  );
  // Out-of-slot below the window (when the slot base allows a lower address).
  if (probeBase >= 64) {
    assert.equal(
      api.air_layout_set_tree(handle, (probeBase - 64) >>> 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0) >>> 0,
      ERR_ARENA_POINTER,
    );
  }
  // Truncated header: starts inside the window, record crosses the slot end.
  const truncatedHeader = (probeBase + capacity - 8) >>> 0;
  assert.equal(
    api.air_layout_set_tree(handle, truncatedHeader, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0) >>> 0,
    ERR_ARENA_POINTER,
  );
  // Truncated u32 slice via relayout dirty rows.
  const dv = new DataView(api.memory.buffer);
  writeHeader(
    {
      u32: (p, v) => dv.setUint32(p, v >>> 0, true),
      f32: (p, v) => dv.setFloat32(p, v, true),
    },
    probeBase,
    { nodeCount: 1, styleCount: 1, textRunCount: 0 },
  );
  const truncatedDirty = (probeBase + capacity - 4) >>> 0;
  assert.equal(
    api.air_layout_relayout(handle, probeBase, truncatedDirty, 2) >>> 0,
    ERR_ARENA_POINTER,
  );
  // Misaligned header and column pointers.
  assert.equal(
    api.air_layout_set_tree(handle, (probeBase + 1) >>> 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0) >>> 0,
    ERR_MISALIGNED_POINTER,
  );
  assert.equal(
    api.air_layout_set_tree(
      handle,
      probeBase,
      (probeBase + 2) >>> 0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
    ) >>> 0,
    ERR_MISALIGNED_POINTER,
  );
  // Null pointer with non-zero length; zero length never touches the pointer.
  assert.equal(api.air_layout_apply_delta(handle, 0) >>> 0, ERR_NULL_POINTER);
  assert.equal(api.air_layout_register_font_asset(handle, 1, 0, 1) >>> 0, ERR_NULL_POINTER);
  assert.equal(api.air_layout_relayout(handle, probeBase, 0, 1) >>> 0, ERR_NULL_POINTER);
  assert.equal(api.air_layout_set_side_tables(handle, 0, 0) >>> 0, ERR_OK);
  assert.equal(api.air_layout_set_clip_shapes(handle, 0, 0) >>> 0, ERR_OK);
  assert.equal(api.air_layout_set_pseudo_specs(handle, 0, 0) >>> 0, ERR_OK);

  // Oversized counts / lengths fail closed before touching memory.
  writeHeader(
    {
      u32: (p, v) => dv.setUint32(p, v >>> 0, true),
      f32: (p, v) => dv.setFloat32(p, v, true),
    },
    probeBase,
    { nodeCount: MAX_NODES + 1, styleCount: 0, textRunCount: 0 },
  );
  assert.equal(
    api.air_layout_set_tree(
      handle,
      probeBase,
      probeBase,
      probeBase,
      probeBase,
      probeBase,
      probeBase,
      probeBase,
      probeBase,
      probeBase,
      probeBase,
      0,
    ) >>> 0,
    ERR_CAPACITY_EXCEEDED,
  );
  assert.equal(
    api.air_layout_register_font_asset(handle, 1, probeBase, 0xffffffff) >>> 0,
    ERR_CAPACITY_EXCEEDED,
  );
  assert.equal(api.air_layout_relayout(handle, probeBase, probeBase, 0xffffffff) >>> 0, ERR_CAPACITY_EXCEEDED);

  // Failed probes left the committed output byte-identical.
  assert.equal(api.air_layout_output_count(handle) >>> 0, 1);
  assert.deepEqual(outputBytes(api, handle), before);

  // Re-staging the exact same tree after the probes still works.
  const again = stageSingleNodeTree(api, { handle, width: 120, height: 40, external: 7 });
  assert.equal(again.status, ERR_OK);
  assert.equal(api.air_layout_relayout(handle, again.header, 0, 0) >>> 0, ERR_OK);
  assert.deepEqual(outputBytes(api, handle), before);

  api.air_layout_session_free(handle);
});

test('M209 relocation rejects stale pointers; multi-session isolation and delta/text-run staging hold', async () => {
  const api = await instantiateKernel();
  const h1 = api.air_layout_session_new();
  const h2 = api.air_layout_session_new();
  assert.notEqual(h1, 0);
  assert.notEqual(h2, 0);
  assert.notEqual(h1, h2);

  const t1 = stageSingleNodeTree(api, { handle: h1, width: 120, height: 40, external: 7 });
  assert.equal(t1.status, ERR_OK);
  assert.equal(api.air_layout_relayout(h1, t1.header, 0, 0) >>> 0, ERR_OK);
  const t2 = stageSingleNodeTree(api, { handle: h2, width: 50, height: 20, external: 8 });
  assert.equal(t2.status, ERR_OK);
  assert.equal(api.air_layout_relayout(h2, t2.header, 0, 0) >>> 0, ERR_OK);
  const o1 = outputBytes(api, h1);
  const o2 = outputBytes(api, h2);
  assert.notDeepEqual(o1, o2);
  assert.equal(outRow(api, h1, 0).w, 120);
  assert.equal(outRow(api, h2, 0).w, 50);

  // Failed delta on h1 leaves both sessions untouched.
  const badDelta = stageDeltaDesc(api, h1, (arena, desc) => {
    const patch = arena.alloc(52, 4);
    arena.u32(patch + 0, 9);
    arena.u32(patch + 4, 1);
    arena.u32(patch + 8, 0);
    arena.u32(desc + 36, patch);
    arena.u32(desc + 76, 1);
  });
  assert.equal(badDelta, ERR_INVALID_RECORD);
  assert.deepEqual(outputBytes(api, h1), o1);
  assert.deepEqual(outputBytes(api, h2), o2);

  // Grow the arena: old staged pointers become stale and fail closed.
  const oldBase = api.air_layout_input_ptr() >>> 0;
  const grown = api.air_layout_input_ensure_capacity(1 << 16) >>> 0;
  assert.notEqual(grown, 0);
  assert.equal(grown, api.air_layout_input_ptr() >>> 0);
  assert.notEqual(grown, oldBase);
  assert.equal(
    api.air_layout_set_tree(h1, t1.header, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0) >>> 0,
    ERR_ARENA_POINTER,
  );
  assert.deepEqual(outputBytes(api, h1), o1);
  assert.deepEqual(outputBytes(api, h2), o2);

  // h1 still applies an append delta and relayouts independently of h2.
  const appendStatus = stageDeltaDesc(api, h1, (arena, desc) => {
    const row = arena.alloc(36, 4);
    arena.i32(row + 0, 0);
    arena.u32(row + 4, 0);
    arena.u32(row + 8, 0);
    arena.u32(row + 12, NONE_TEXT_RUN);
    arena.f32(row + 16, 0);
    arena.f32(row + 20, 0);
    arena.u32(row + 24, 1);
    arena.u32(row + 28, 1);
    arena.u32(row + 32, 99);
    arena.u32(desc + 40, row);
    arena.u32(desc + 80, 1);
  });
  assert.equal(appendStatus, ERR_OK);
  assert.equal(api.air_layout_relayout_viewport(h1, 0, 0, 300, 200, 0, 0, 1) >>> 0, ERR_OK);
  assert.equal(api.air_layout_output_count(h1) >>> 0, 2);
  assert.equal(outRow(api, h1, 1).external, 99);
  assert.equal(api.air_layout_output_count(h2) >>> 0, 1);
  assert.deepEqual(outputBytes(api, h2), o2);

  // Text run staging from arena slices + delta text update.
  const h3 = api.air_layout_session_new();
  await buildTextSession(api, h3);
  assert.equal(api.air_layout_lines_count(h3) >>> 0, 1);
  assert.equal(lineRow(api, h3, 0).endChar, 2);
  assert.equal(lineRow(api, h3, 0).w, 30);

  const updateStatus = stageDeltaDesc(api, h3, (arena, desc) => {
    const td = arena.alloc(72, 4);
    const bytes = arena.alloc(3, 1);
    arena.bytes(bytes, new TextEncoder().encode('abc'));
    const adv = arena.alloc(12, 4);
    for (let i = 0; i < 3; i += 1) arena.f32(adv + i * 4, 5);
    arena.u32(td + 0, 0);
    arena.u32(td + 4, 0);
    arena.u32(td + 8, bytes);
    arena.u32(td + 12, 3);
    arena.u32(td + 16, FONT_ASSET_NONE);
    arena.u32(td + 20, F32_NAN_BITS);
    arena.u32(td + 24, 1);
    arena.u32(td + 28, adv);
    arena.u32(td + 32, 3);
    arena.u32(td + 36, 1);
    arena.f32(td + 40, 12);
    arena.f32(td + 44, 4);
    arena.f32(td + 48, 20);
    arena.f32(td + 52, 12);
    arena.f32(td + 56, 20);
    arena.u32(td + 60, F32_NAN_BITS);
    arena.f32(td + 64, 6);
    arena.u32(td + 68, 0);
    arena.u32(desc + 60, td);
    arena.u32(desc + 96, 1);
    arena.u32(desc + 100, 1);
    arena.u32(desc + 104, 1);
  });
  assert.equal(updateStatus, ERR_OK);
  assert.equal(api.air_layout_relayout_viewport(h3, 0, 0, 200, 100, 0, 0, 1) >>> 0, ERR_OK);
  assert.equal(lineRow(api, h3, 0).endChar, 3);
  assert.equal(lineRow(api, h3, 0).w, 15);

  // Font asset bytes register zero-copy from the arena; bad bytes still decode-fail.
  const fontBytes = readFileSync(FAF1_PATH);
  const fontArena = makeArena(api, 4096);
  const fontPtr = fontArena.alloc(fontBytes.length, 1);
  fontArena.bytes(fontPtr, fontBytes);
  assert.equal(
    api.air_layout_register_font_asset(h3, 1, fontPtr, fontBytes.length) >>> 0,
    ERR_OK,
  );
  const badArena = makeArena(api, 64);
  const badPtr = badArena.alloc(16, 1);
  badArena.bytes(badPtr, new Uint8Array(16));
  assert.equal(api.air_layout_register_font_asset(h3, 2, badPtr, 16) >>> 0, 24);

  api.air_layout_session_free(h1);
  api.air_layout_session_free(h2);
  api.air_layout_session_free(h3);
});
