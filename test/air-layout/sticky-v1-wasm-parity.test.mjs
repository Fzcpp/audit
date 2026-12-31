// M423 STICKY-1: optional wasm-level parity test for the `sticky-v1` slice.
//
// Runs against a feature-built layout kernel wasm (env
// AUDIT_LAYOUT_STICKY_V1_WASM or out/sticky-v1/audit_layout_kernel.wasm, built
// with `cargo build --release --offline --locked --target wasm32-unknown-unknown
// --features sticky-v1`); M131 retired the standalone layout dist, so when no
// feature-built artifact is present the parity matrix runs against the
// committed unified core (`crates/audit-core/dist-v5/audit_core.wasm`), which
// links the 4 additive sticky exports.
//
// The oracle below is a JS f64 reimplementation of the CSS Position 3 sticky
// solver (`resolve_sticky_box_details` / `solve_sticky_tree` on the kernel side,
// `computeStickyDisplacement` / `stickyPaintLayoutOf` on the runtime side):
// per-row scroll/viewport inputs, margin-box lead/far/CB clamp, ancestor-or-self
// total composition and own STICKY_FLAG_* flags. Parity tolerance follows the
// documented f32-vs-f64 contract: max(1e-3 px, 1e-5 * |expected|).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const OUT_WASM = path.join(AUDIT_DIR, 'out', 'sticky-v1', 'audit_layout_kernel.wasm');
const UNIFIED_CORE_WASM = path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm');

const STICKY_EXPORTS = Object.freeze([
  'air_layout_sticky_set_scroll',
  'air_layout_sticky_disp_count',
  'air_layout_sticky_disp_ptr',
  'air_layout_sticky_disp_stride_u32',
]);

const OUTPUT_STRIDE = 136;
const STICKY_DISP_STRIDE_BYTES = 16;
const NODE_FLAG_STICKY = 1 << 4;

const FLAG_IS_STICKY = 1;
const FLAG_SHIFTED_X = 2;
const FLAG_SHIFTED_Y = 4;
const FLAG_CLAMPED_TOP = 8;
const FLAG_CLAMPED_BOTTOM = 16;
const FLAG_CLAMPED_LEFT = 32;
const FLAG_CLAMPED_RIGHT = 64;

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

  putBytes(bytes) {
    const ptr = this.alloc(bytes.length, 1);
    new Uint8Array(this.api.memory.buffer, ptr, bytes.length).set(bytes);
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
    view.setFloat32(ptr + 36, header.scroll.x, true);
    view.setFloat32(ptr + 40, header.scroll.y, true);
    view.setFloat32(ptr + 44, 1, true);
    return ptr;
  }
}

function approxEqual(actual, expected, label) {
  const bound = Math.max(1e-3, 1e-5 * Math.abs(expected));
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= bound,
    `${label}: expected ${expected}, got ${actual} (bound ${bound})`,
  );
}

async function loadFeatureApi() {
  const requested = process.env.AUDIT_LAYOUT_STICKY_V1_WASM || OUT_WASM;
  const unifiedCore = !existsSync(requested);
  const wasmPath = unifiedCore ? UNIFIED_CORE_WASM : requested;
  if (!existsSync(wasmPath)) return null;
  const bytes = readFileSync(wasmPath);
  const module = new WebAssembly.Module(bytes);
  assert.equal(WebAssembly.Module.imports(module).length, 0, 'sticky-v1 wasm must have 0 imports');
  const instance = await WebAssembly.instantiate(module, {});
  return { api: instance.exports, wasmPath, unifiedCore };
}

// ---------------------------------------------------------------------------
// JS f64 oracle: CSS Position 3 sticky solver (mirrors positioning.rs)
// ---------------------------------------------------------------------------

function solveAxis(staticStart, size, scrollOffset, cbStart, cbSize, viewStart, viewSize, startInset, endInset) {
  if (startInset === null && endInset === null) {
    return { shift: 0, clampedStart: false, clampedEnd: false };
  }
  const start = startInset ?? 0;
  const end = endInset ?? 0;
  const viewportStart = viewStart + scrollOffset;
  const viewportEnd = viewportStart + viewSize;
  const stickyStart = viewportStart + start;
  let stickyEnd = viewportEnd - end;
  if (stickyEnd - stickyStart < size) stickyEnd = stickyStart + size;
  let shift = 0;
  if (startInset !== null && staticStart < stickyStart) shift = stickyStart - staticStart;
  else if (endInset !== null && staticStart + size > stickyEnd) shift = stickyEnd - (staticStart + size);
  let clampedStart = false;
  let clampedEnd = false;
  if (shift > 0) {
    const maxForward = Math.max(0, (cbStart + cbSize) - (staticStart + size));
    if (maxForward < shift) {
      shift = maxForward;
      clampedEnd = true;
    }
  } else if (shift < 0) {
    const maxBackward = Math.min(0, cbStart - staticStart);
    if (shift < maxBackward) {
      shift = maxBackward;
      clampedStart = true;
    }
  }
  return { shift, clampedStart, clampedEnd };
}

function solveBox(meta, scroll, view) {
  const { box, margins, insets, cb } = meta;
  const marginBox = {
    x: box.x - margins.left,
    y: box.y - margins.top,
    w: box.w + margins.left + margins.right,
    h: box.h + margins.top + margins.bottom,
  };
  const x = solveAxis(
    marginBox.x, marginBox.w, scroll.x, cb.x, cb.w, view.x, view.w, insets.left, insets.right,
  );
  const y = solveAxis(
    marginBox.y, marginBox.h, scroll.y, cb.y, cb.h, view.y, view.h, insets.top, insets.bottom,
  );
  let flags = FLAG_IS_STICKY;
  if (x.shift !== 0) flags |= FLAG_SHIFTED_X;
  if (y.shift !== 0) flags |= FLAG_SHIFTED_Y;
  if (y.clampedStart) flags |= FLAG_CLAMPED_TOP;
  if (y.clampedEnd) flags |= FLAG_CLAMPED_BOTTOM;
  if (x.clampedStart) flags |= FLAG_CLAMPED_LEFT;
  if (x.clampedEnd) flags |= FLAG_CLAMPED_RIGHT;
  return { dx: x.shift, dy: y.shift, flags };
}

// ---------------------------------------------------------------------------
// ABI helpers
// ---------------------------------------------------------------------------

function stageTree(api, arena, scene) {
  const nodeCount = scene.nodes.length;
  const styleCount = scene.styles.length;
  const flat = new Uint32Array(styleCount * 128);
  scene.styles.forEach((fields, index) => {
    flat.set(encodeStyleRecordV2(fields), index * 128);
  });
  arena.reset(4096 + flat.length * 4 + nodeCount * 64);
  const header = {
    viewport: scene.viewport,
    scroll: scene.scroll,
    nodeCount,
    styleCount,
  };
  const headerPtr = arena.putHeader(header);
  const parentPtr = arena.putI32(scene.nodes.map((n) => n.parent));
  const stylePtr = arena.putU32(scene.nodes.map((n) => n.styleId));
  const flagsPtr = arena.putU32(scene.nodes.map((n) => n.flags || 0));
  const textRunPtr = arena.putU32(new Array(nodeCount).fill(0xffffffff));
  const intrinsicWPtr = arena.putF32(new Array(nodeCount).fill(0));
  const intrinsicHPtr = arena.putF32(new Array(nodeCount).fill(0));
  const colSpanPtr = arena.putU16(new Array(nodeCount).fill(1));
  const rowSpanPtr = arena.putU16(new Array(nodeCount).fill(1));
  const externalPtr = arena.putU32(scene.nodes.map((n) => n.external));
  const stylePtrTable = arena.putU32(flat);
  const status = api.air_layout_set_tree(
    scene.handle,
    headerPtr,
    parentPtr,
    stylePtr,
    flagsPtr,
    textRunPtr,
    intrinsicWPtr,
    intrinsicHPtr,
    colSpanPtr,
    rowSpanPtr,
    externalPtr,
    stylePtrTable,
  );
  assert.equal(status, 0, `${scene.name}: set_tree`);
  return { header, headerPtr };
}

function relayout(api, arena, handle, scene) {
  const nodeCount = scene.nodes.length;
  const header = {
    viewport: scene.viewport,
    scroll: scene.scroll,
    nodeCount,
    styleCount: scene.styles.length,
  };
  arena.reset(256);
  const headerPtr = arena.putHeader(header);
  const status = api.air_layout_relayout(handle, headerPtr, 0, 0);
  assert.equal(status, 0, `${scene.name}: relayout`);
}

function readOutputRows(api, handle) {
  const count = api.air_layout_output_count(handle) >>> 0;
  const ptr = api.air_layout_output_ptr(handle);
  assert.notEqual(ptr, 0, 'output rows pointer');
  const view = new DataView(api.memory.buffer);
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    const base = ptr + i * OUTPUT_STRIDE;
    const rectBorder = [
      view.getFloat32(base + 8, true),
      view.getFloat32(base + 12, true),
      view.getFloat32(base + 16, true),
      view.getFloat32(base + 20, true),
    ];
    const rectContent = [
      view.getFloat32(base + 24, true),
      view.getFloat32(base + 28, true),
      view.getFloat32(base + 32, true),
      view.getFloat32(base + 36, true),
    ];
    rows.push({
      rectBorder: { x: rectBorder[0], y: rectBorder[1], w: rectBorder[2], h: rectBorder[3] },
      rectContent: { x: rectContent[0], y: rectContent[1], w: rectContent[2], h: rectContent[3] },
      flagsOut: view.getUint32(base + 116, true),
      stickyIndex: view.getInt32(base + 120, true),
    });
  }
  return rows;
}

function readDisplacements(api, handle) {
  const count = api.air_layout_sticky_disp_count(handle) >>> 0;
  const ptr = api.air_layout_sticky_disp_ptr(handle);
  if (count === 0) {
    assert.equal(ptr, 0, 'empty displacement table must return null ptr');
    return [];
  }
  assert.notEqual(ptr, 0, 'displacement table pointer');
  const view = new DataView(api.memory.buffer);
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    const base = ptr + i * STICKY_DISP_STRIDE_BYTES;
    rows.push({
      nodeRow: view.getUint32(base + 0, true),
      dx: view.getFloat32(base + 4, true),
      dy: view.getFloat32(base + 8, true),
      flags: view.getUint32(base + 12, true),
    });
  }
  return rows;
}

function setScroll(api, arena, handle, rows) {
  if (rows.length === 0) {
    return api.air_layout_sticky_set_scroll(handle, 0, 0);
  }
  const words = [];
  for (const row of rows) {
    words.push(
      row.nodeRow,
      f32Bits(row.scroll.x),
      f32Bits(row.scroll.y),
      f32Bits(row.view.x),
      f32Bits(row.view.y),
      f32Bits(row.view.w),
      f32Bits(row.view.h),
      0,
    );
  }
  arena.reset(words.length * 4 + 64);
  const ptr = arena.putU32(words);
  return api.air_layout_sticky_set_scroll(handle, ptr, rows.length);
}

function f32Bits(value) {
  const buf = new ArrayBuffer(4);
  const view = new DataView(buf);
  view.setFloat32(0, value, true);
  return view.getUint32(0, true);
}

// Expected displacement rows from the oracle over the static layout output.
function expectedDisplacements(scene, outputRows, perRow) {
  const nodeCount = scene.nodes.length;
  const own = new Array(nodeCount).fill(null);
  for (let i = 0; i < nodeCount; i += 1) {
    const node = scene.nodes[i];
    if (!node.sticky) continue;
    const meta = {
      box: outputRows[i].rectBorder,
      margins: node.margins,
      insets: node.insets,
      cb: outputRows[node.parent].rectContent,
    };
    const input = perRow
      ? perRow[i]
      : {
          scroll: scene.scroll,
          view: { x: 0, y: 0, w: scene.viewport.w, h: scene.viewport.h },
        };
    own[i] = solveBox(meta, input.scroll, input.view);
  }
  const total = new Array(nodeCount).fill(null).map(() => ({ dx: 0, dy: 0 }));
  const rows = [];
  for (let i = 0; i < nodeCount; i += 1) {
    const parent = scene.nodes[i].parent;
    const parentDx = parent >= 0 ? total[parent].dx : 0;
    const parentDy = parent >= 0 ? total[parent].dy : 0;
    total[i] = {
      dx: (own[i] ? own[i].dx : 0) + parentDx,
      dy: (own[i] ? own[i].dy : 0) + parentDy,
    };
    rows.push({
      nodeRow: i,
      dx: total[i].dx,
      dy: total[i].dy,
      flags: own[i] ? own[i].flags : 0,
    });
  }
  return rows;
}

function compareDisplacements(actual, expected, label) {
  assert.equal(actual.length, expected.length, `${label}: row count`);
  for (let i = 0; i < expected.length; i += 1) {
    assert.equal(actual[i].nodeRow, expected[i].nodeRow, `${label}: row ${i} node_row`);
    approxEqual(actual[i].dx, expected[i].dx, `${label}: row ${i} dx`);
    approxEqual(actual[i].dy, expected[i].dy, `${label}: row ${i} dy`);
    assert.equal(actual[i].flags, expected[i].flags, `${label}: row ${i} flags`);
  }
}

// ---------------------------------------------------------------------------
// Scene corpus
// ---------------------------------------------------------------------------

const NO_MARGINS = { top: 0, right: 0, bottom: 0, left: 0 };
const NO_INSETS = { top: null, right: null, bottom: null, left: null };

function stickyNode(parent, styleId, external, insets = NO_INSETS, margins = NO_MARGINS) {
  return { parent, styleId, flags: NODE_FLAG_STICKY, external, sticky: true, insets, margins };
}

function plainNode(parent, styleId, external) {
  return { parent, styleId, flags: 0, external, sticky: false, insets: NO_INSETS, margins: NO_MARGINS };
}

function makeScene(name, viewport, scroll, styles, nodes) {
  return { name, viewport, scroll, styles, nodes };
}

const SCENES = [
  makeScene(
    'lead-stick',
    { w: 300, h: 200 },
    { x: 0, y: 20 },
    [
      { display: 'block', width: 300, height: 200 },
      { display: 'block', width: 100, height: 30, position: 'sticky', top: 10 },
      { display: 'block', width: 100, height: 20 },
    ],
    [
      plainNode(-1, 0, 100),
      stickyNode(0, 1, 101, { top: 10, right: null, bottom: null, left: null }),
      plainNode(0, 2, 102),
    ],
  ),
  makeScene(
    'bottom-stick-negative-shift',
    { w: 300, h: 200 },
    { x: 0, y: 0 },
    [
      { display: 'block', width: 300, height: 300 },
      { display: 'block', width: 300, height: 250 },
      { display: 'block', width: 100, height: 30, position: 'sticky', bottom: 10 },
    ],
    [
      plainNode(-1, 0, 100),
      plainNode(0, 1, 101),
      stickyNode(0, 2, 102, { top: null, right: null, bottom: 10, left: null }),
    ],
  ),
  makeScene(
    'cb-clamp-bottom',
    { w: 300, h: 200 },
    { x: 0, y: 200 },
    [
      { display: 'block', width: 300, height: 200 },
      { display: 'block', width: 300, height: 150 },
      { display: 'block', width: 100, height: 30, position: 'sticky', top: 0 },
    ],
    [
      plainNode(-1, 0, 100),
      plainNode(0, 1, 101),
      stickyNode(0, 2, 102, { top: 0, right: null, bottom: null, left: null }),
    ],
  ),
  makeScene(
    'horizontal-stick-and-clamp',
    { w: 300, h: 200 },
    { x: 500, y: 0 },
    [
      { display: 'block', width: 300, height: 200 },
      { display: 'block', width: 100, height: 30, position: 'sticky', left: 10 },
    ],
    [
      plainNode(-1, 0, 100),
      stickyNode(0, 1, 101, { top: null, right: null, bottom: null, left: 10 }),
    ],
  ),
  makeScene(
    'margins-and-no-inset-axis',
    { w: 300, h: 200 },
    { x: 0, y: 20 },
    [
      { display: 'block', width: 300, height: 200 },
      {
        display: 'block', width: 100, height: 30, position: 'sticky',
        top: 10, marginTop: 15, marginRight: 9, marginBottom: 4, marginLeft: 7,
      },
      { display: 'block', width: 100, height: 20, position: 'sticky' },
    ],
    [
      plainNode(-1, 0, 100),
      stickyNode(
        0, 1, 101,
        { top: 10, right: null, bottom: null, left: null },
        { top: 15, right: 9, bottom: 4, left: 7 },
      ),
      stickyNode(0, 2, 102),
    ],
  ),
  makeScene(
    'nested-composition',
    { w: 300, h: 200 },
    { x: 0, y: 200 },
    [
      { display: 'block', width: 300, height: 300 },
      { display: 'block', width: 300, height: 100 },
      { display: 'block', width: 300, height: 30, position: 'sticky', top: 0 },
      { display: 'block', width: 100, height: 10 },
      { display: 'block', width: 100, height: 20, position: 'sticky', top: 0 },
      { display: 'block', width: 300, height: 100 },
    ],
    [
      plainNode(-1, 0, 100),
      plainNode(0, 1, 101),
      stickyNode(0, 2, 102, { top: 0, right: null, bottom: null, left: null }),
      plainNode(2, 3, 103),
      stickyNode(2, 4, 104, { top: 0, right: null, bottom: null, left: null }),
      plainNode(0, 5, 105),
    ],
  ),
];

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('M423 sticky-v1 wasm surface exposes the 4 additive exports', async (t) => {
  const loaded = await loadFeatureApi();
  if (!loaded) {
    t.skip('sticky-v1 wasm artifact not built; run cargo build --release --target wasm32-unknown-unknown --features sticky-v1');
    return;
  }
  const { api, unifiedCore } = loaded;
  const names = Object.keys(api);
  const airLayout = names.filter((name) => name.startsWith('air_layout_'));
  if (unifiedCore) {
    // The unified core links sticky-v1 alongside the rest of the layout and
    // kernel namespaces (54 air_layout_* / 298 exports, 0 linker globals).
    assert.ok(airLayout.length >= 54, 'unified core links 54 air_layout_* exports');
    assert.ok(names.length >= 298, 'unified core exports at least 298 names');
  } else {
    assert.equal(airLayout.length, 38, '38 air_layout_* = 34 default + 4 sticky-v1');
    assert.equal(names.length, 41, '38 functions + memory + __data_end + __heap_base');
  }
  for (const name of STICKY_EXPORTS) {
    assert.equal(typeof api[name], 'function', `${name} exported`);
  }
  assert.equal(api.air_layout_abi_version(), 2);
  assert.equal(api.air_layout_sticky_disp_stride_u32(), 4);
});

test('M423 sticky-v1 displacement rows match JS f64 oracle across scene corpus', async (t) => {
  const loaded = await loadFeatureApi();
  if (!loaded) {
    t.skip('sticky-v1 wasm artifact not built; run cargo build --release --target wasm32-unknown-unknown --features sticky-v1');
    return;
  }
  const { api } = loaded;
  const arena = new Arena(api);
  const handle = api.air_layout_session_new();
  assert.notEqual(handle, 0, 'session_new');
  try {
    for (const scene of SCENES) {
      scene.handle = handle;
      stageTree(api, arena, scene);
      relayout(api, arena, handle, scene);
      const outputRows = readOutputRows(api, handle);
      assert.equal(outputRows.length, scene.nodes.length, `${scene.name}: output row count`);

      const expected = expectedDisplacements(scene, outputRows, null);
      const actual = readDisplacements(api, handle);
      compareDisplacements(actual, expected, `${scene.name} header scroll`);

      // Scroll-only override: per-row scroll/viewport rows must match the same oracle.
      const perRow = scene.nodes.map((_, index) => ({
        scroll: { x: index * 7 + 13, y: index * 11 + 25 },
        view: { x: 0, y: 0, w: scene.viewport.w, h: scene.viewport.h },
      }));
      const overrideRows = perRow.map((entry, index) => ({
        nodeRow: index,
        scroll: entry.scroll,
        view: entry.view,
      }));
      assert.equal(setScroll(api, arena, handle, overrideRows), 0, `${scene.name}: set_scroll`);
      const expectedOverride = expectedDisplacements(scene, outputRows, perRow);
      compareDisplacements(
        readDisplacements(api, handle),
        expectedOverride,
        `${scene.name} per-row scroll`,
      );

      // row_count == 0 clears overrides and restores the header scroll/viewport.
      assert.equal(setScroll(api, arena, handle, []), 0, `${scene.name}: clear scroll`);
      compareDisplacements(
        readDisplacements(api, handle),
        expected,
        `${scene.name} cleared overrides`,
      );
    }
  } finally {
    api.air_layout_session_free(handle);
  }
});

test('M423 sticky-v1 scroll-only solve keeps layout output bytes and statuses', async (t) => {
  const loaded = await loadFeatureApi();
  if (!loaded) {
    t.skip('sticky-v1 wasm artifact not built; run cargo build --release --target wasm32-unknown-unknown --features sticky-v1');
    return;
  }
  const { api } = loaded;
  const arena = new Arena(api);
  const handle = api.air_layout_session_new();
  const scene = { ...SCENES[0], handle };
  try {
    stageTree(api, arena, scene);
    relayout(api, arena, handle, scene);
    const outputCount = api.air_layout_output_count(handle) >>> 0;
    const outputPtr = api.air_layout_output_ptr(handle);
    const beforeOutput = new Uint8Array(api.memory.buffer, outputPtr, outputCount * OUTPUT_STRIDE).slice();
    const stickyCount = api.air_layout_sticky_count(handle) >>> 0;
    const stickyPtr = api.air_layout_sticky_ptr(handle);
    const beforeSticky = new Uint8Array(api.memory.buffer, stickyPtr, stickyCount * 64).slice();

    const rows = scene.nodes.map((_, index) => ({
      nodeRow: index,
      scroll: { x: 0, y: 100 },
      view: { x: 0, y: 0, w: 300, h: 200 },
    }));
    assert.equal(setScroll(api, arena, handle, rows), 0, 'set_scroll');
    const afterOutput = new Uint8Array(api.memory.buffer, api.air_layout_output_ptr(handle), outputCount * OUTPUT_STRIDE);
    const afterSticky = new Uint8Array(api.memory.buffer, api.air_layout_sticky_ptr(handle), stickyCount * 64);
    assert.deepEqual(Array.from(afterOutput), Array.from(beforeOutput), 'output rows unchanged');
    assert.deepEqual(Array.from(afterSticky), Array.from(beforeSticky), 'sticky table unchanged');
    assert.equal(api.air_layout_output_count(handle) >>> 0, outputCount);
    assert.equal(api.air_layout_sticky_count(handle) >>> 0, stickyCount);

    const disp = readDisplacements(api, handle);
    assert.equal(disp.length, scene.nodes.length);
    assert.equal(disp[1].flags, FLAG_IS_STICKY | FLAG_SHIFTED_Y);
    approxEqual(disp[1].dy, 110, 'scroll 100 -> dy 110');
  } finally {
    api.air_layout_session_free(handle);
  }
});

test('M423 sticky-v1 negative matrix returns structured statuses and keeps old state', async (t) => {
  const loaded = await loadFeatureApi();
  if (!loaded) {
    t.skip('sticky-v1 wasm artifact not built; run cargo build --release --target wasm32-unknown-unknown --features sticky-v1');
    return;
  }
  const { api } = loaded;
  const arena = new Arena(api);
  const handle = api.air_layout_session_new();
  const scene = { ...SCENES[0], handle };
  try {
    // Invalid handle.
    assert.equal(api.air_layout_sticky_set_scroll(0, 0, 0), 32);
    assert.equal(api.air_layout_sticky_disp_count(0), 0);
    assert.equal(api.air_layout_sticky_disp_ptr(0), 0);

    stageTree(api, arena, scene);
    relayout(api, arena, handle, scene);

    const good = scene.nodes.map((_, index) => ({
      nodeRow: index,
      scroll: { x: 0, y: 100 },
      view: { x: 0, y: 0, w: 300, h: 200 },
    }));
    assert.equal(setScroll(api, arena, handle, good), 0, 'valid override');
    const kept = readDisplacements(api, handle);

    // Null pointer with non-zero row count -> 29.
    assert.equal(api.air_layout_sticky_set_scroll(handle, 0, 1), 29);
    // Row count mismatch -> 36.
    arena.reset(256);
    const twoRows = arena.putU32(new Array(16).fill(0));
    assert.equal(api.air_layout_sticky_set_scroll(handle, twoRows, 2), 36);
    // Bad node_row / non-finite scroll / reserved flags -> 36.
    for (const mutate of [
      (words) => { words[0] = 7; },
      (words) => { words[1] = 0x7fc00000; },
      (words) => { words[7] = 1; },
    ]) {
      const words = [];
      good.forEach((row) => {
        words.push(row.nodeRow, f32Bits(row.scroll.x), f32Bits(row.scroll.y), 0, 0, f32Bits(row.view.w), f32Bits(row.view.h), 0);
      });
      mutate(words);
      arena.reset(words.length * 4 + 64);
      const ptr = arena.putU32(words);
      assert.equal(api.air_layout_sticky_set_scroll(handle, ptr, good.length), 36);
    }
    // Failed calls keep the previous displacement table (atomic keep-old).
    assert.deepEqual(readDisplacements(api, handle), kept, 'atomic keep-old');

    // Mutating exports invalidate the displacement table; relayout rebuilds it.
    assert.equal(api.air_layout_set_pseudo_specs(handle, 0, 0), 0);
    assert.equal(api.air_layout_sticky_disp_count(handle), 0);
    assert.equal(api.air_layout_sticky_disp_ptr(handle), 0);
    relayout(api, arena, handle, scene);
    assert.equal(api.air_layout_sticky_disp_count(handle) >>> 0, scene.nodes.length);
  } finally {
    api.air_layout_session_free(handle);
  }
});
