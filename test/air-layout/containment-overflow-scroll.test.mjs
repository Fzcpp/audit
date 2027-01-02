// KT12: containment overflow hidden/scroll verification against the committed
// unified-core wasm `crates/audit-core/dist/audit_core.wasm` in this worktree.
//
// Two public paths are exercised without the retired JS style resolver:
//   1. direct `air_layout_*` ABI v2 exports (arena staging + 136 B rich output
//      rows + resolved clip word table), and
//   2. `createLayoutEngine({ layoutCore: { exports, memory } })` /
//      `createRustLayout(...)` adapter boxes reconstructed from the same
//      kernel output.
// Expected numbers are computed from CSS box-model / overflow containment
// semantics (padding-box clip intersection, border-box geometry, scrollable
// overflow width/height) and asserted as literals with f32 tolerance 1e-4.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { createRustLayout, RustLayoutError } from '../../src/air-layout/rust-layout.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const MANIFEST_URL = new URL('../../crates/audit-core/dist/wasm-core-pack.manifest.json', import.meta.url);
const SELF_URL = new URL(import.meta.url);

const WASM_BYTES = new Uint8Array(readFileSync(CORE_WASM_URL));
const WASM_MODULE = new WebAssembly.Module(WASM_BYTES);
const REAL_EXPORTS = new WebAssembly.Instance(WASM_MODULE, {}).exports;

const OUTPUT_STRIDE = 136;
const OUT_OFF_RECT_BORDER = 8;
const OUT_OFF_RECT_CONTENT = 24;
const OUT_OFF_CLIP_RECT = 56;
const OUT_OFF_SCROLL_W = 108;
const OUT_OFF_SCROLL_H = 112;
const OUT_OFF_FLAGS_OUT = 116;
const OUT_OFF_CLIP_RESOLVED = 128;

const FLAG_CLIPPED = 1 << 0;
const FLAG_FIXED = 1 << 1;
const FLAG_FIXED_CLIP_ESCAPED = 1 << 9;
const CLIP_RESOLVED_NONE = 0xffffffff;

const W_CLIP_SHAPE_REF = 111;
const EPS = 1e-4;

function assertClose(actual, expected, message) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= EPS,
    `${message}: expected ${expected}, got ${actual} (delta ${actual - expected})`,
  );
}

function assertRectClose(actual, expected, message) {
  assert.equal(actual.length, expected.length, `${message}: rect length`);
  for (let i = 0; i < expected.length; i += 1) {
    assertClose(actual[i], expected[i], `${message}[${i}]`);
  }
}

function f32Bits(value) {
  const buf = new ArrayBuffer(4);
  new Float32Array(buf)[0] = value;
  return new Uint32Array(buf)[0] >>> 0;
}

// ---------------------------------------------------------------------------
// Raw ABI v2 harness: shared layout input arena + SoA tree columns.
// Memory views are rebuilt from `api.memory.buffer` after every call that may
// grow memory (`air_layout_input_ensure_capacity`).
// ---------------------------------------------------------------------------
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

  putHeader({ vw, vh, n, s, abi = 2, flags = 1, rfs = 16, dpr = 1 }) {
    const ptr = this.alloc(48, 4);
    const view = new DataView(this.api.memory.buffer);
    view.setUint32(ptr + 0, abi >>> 0, true);
    view.setUint32(ptr + 4, flags >>> 0, true);
    view.setFloat32(ptr + 8, vw, true);
    view.setFloat32(ptr + 12, vh, true);
    view.setFloat32(ptr + 16, rfs, true);
    view.setUint32(ptr + 20, n >>> 0, true);
    view.setUint32(ptr + 24, s >>> 0, true);
    view.setUint32(ptr + 28, 0, true);
    view.setUint32(ptr + 32, 0xffffffff, true);
    view.setFloat32(ptr + 36, 0, true);
    view.setFloat32(ptr + 40, 0, true);
    view.setFloat32(ptr + 44, dpr, true);
    return ptr;
  }
}

function stageScene(api, scene) {
  const arena = new Arena(api);
  const nodeCount = scene.nodes.length;
  const styleCount = scene.styles.length;
  const flat = new Uint32Array(styleCount * 128);
  scene.styles.forEach((fields, index) => {
    const words = fields instanceof Uint32Array ? fields : encodeStyleRecordV2(fields);
    flat.set(words, index * 128);
  });
  arena.reset(131072 + flat.length * 4 + nodeCount * 128);
  const headerPtr = arena.putHeader({
    vw: scene.viewport.width,
    vh: scene.viewport.height,
    n: nodeCount,
    s: styleCount,
  });
  const columns = {
    parent: arena.putI32(scene.nodes.map((node) => node.parent)),
    style: arena.putU32(scene.nodes.map((node) => node.style)),
    flags: arena.putU32(scene.nodes.map((node) => node.flags || 0)),
    textRun: arena.putU32(new Array(nodeCount).fill(0xffffffff)),
    intrinsicW: arena.putF32(new Array(nodeCount).fill(0)),
    intrinsicH: arena.putF32(new Array(nodeCount).fill(0)),
    colSpan: arena.putU16(new Array(nodeCount).fill(1)),
    rowSpan: arena.putU16(new Array(nodeCount).fill(1)),
    external: arena.putU32(scene.nodes.map((node, index) => (node.external === undefined ? index : node.external))),
    styleTable: arena.putU32(flat),
  };
  return { arena, headerPtr, columns, nodeCount, styleCount };
}

function setTreeRaw(api, handle, staged, headerOverride = null) {
  const headerPtr = headerOverride === null
    ? staged.headerPtr
    : staged.arena.putHeader({
      vw: 600,
      vh: 400,
      n: staged.nodeCount,
      s: staged.styleCount,
      ...headerOverride,
    });
  const c = staged.columns;
  return api.air_layout_set_tree(
    handle,
    headerPtr,
    c.parent,
    c.style,
    c.flags,
    c.textRun,
    c.intrinsicW,
    c.intrinsicH,
    c.colSpan,
    c.rowSpan,
    c.external,
    c.styleTable,
  ) >>> 0;
}

function readOutputRows(api, handle) {
  const count = api.air_layout_output_count(handle) >>> 0;
  const ptr = api.air_layout_output_ptr(handle) >>> 0;
  if (count === 0) {
    assert.equal(ptr, 0, 'empty output table must return a null pointer');
    return [];
  }
  assert.notEqual(ptr, 0, 'output table pointer');
  const view = new DataView(api.memory.buffer);
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    const base = ptr + i * OUTPUT_STRIDE;
    const f = (offset) => view.getFloat32(base + offset, true);
    rows.push({
      border: [f(OUT_OFF_RECT_BORDER), f(OUT_OFF_RECT_BORDER + 4), f(OUT_OFF_RECT_BORDER + 8), f(OUT_OFF_RECT_BORDER + 12)],
      content: [f(OUT_OFF_RECT_CONTENT), f(OUT_OFF_RECT_CONTENT + 4), f(OUT_OFF_RECT_CONTENT + 8), f(OUT_OFF_RECT_CONTENT + 12)],
      clip: [f(OUT_OFF_CLIP_RECT), f(OUT_OFF_CLIP_RECT + 4), f(OUT_OFF_CLIP_RECT + 8), f(OUT_OFF_CLIP_RECT + 12)],
      scrollW: f(OUT_OFF_SCROLL_W),
      scrollH: f(OUT_OFF_SCROLL_H),
      flags: view.getUint32(base + OUT_OFF_FLAGS_OUT, true),
      clipResolved: view.getUint32(base + OUT_OFF_CLIP_RESOLVED, true),
    });
  }
  return rows;
}

function runSceneRaw(scene, options = {}) {
  const api = options.api || REAL_EXPORTS;
  const staged = stageScene(api, scene);
  const handle = api.air_layout_session_new() >>> 0;
  assert.notEqual(handle, 0, 'session handle');
  try {
    const setStatus = setTreeRaw(api, handle, staged);
    assert.equal(setStatus, 0, 'air_layout_set_tree status');
    const relayoutStatus = api.air_layout_relayout(handle, staged.headerPtr, 0, 0) >>> 0;
    assert.equal(relayoutStatus, 0, 'air_layout_relayout status');
    return readOutputRows(api, handle);
  } finally {
    api.air_layout_session_free(handle);
  }
}

// ---------------------------------------------------------------------------
// Adapter harness: unified-core injection path (no default standalone loader).
// ---------------------------------------------------------------------------
function v2Node(fields, children = [], flags = 0) {
  const words = fields instanceof Uint32Array ? fields : encodeStyleRecordV2(fields);
  return {
    tag: 'DIV',
    nodeType: 1,
    childNodes: children,
    children,
    styleRecordV2: words,
    flags,
  };
}

function createInjectedEngine(exportsOverride = null, memory = undefined) {
  const exportsObj = exportsOverride || REAL_EXPORTS;
  return createLayoutEngine({
    layoutCore: { exports: exportsObj, memory: memory === undefined ? REAL_EXPORTS.memory : memory },
  });
}

function layoutWithAdapter(root, viewport = { width: 600, height: 400 }, engineOptions = null) {
  const engine = engineOptions === null
    ? createInjectedEngine()
    : createLayoutEngine(engineOptions);
  try {
    const result = engine.layoutTree(root, { viewport });
    assert.equal(result.source, 'wasm');
    return result;
  } finally {
    engine.dispose();
  }
}

function expectRustLayoutError(fn, code, check) {
  let thrown = null;
  try {
    fn();
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown, `expected RustLayoutError(${code})`);
  assert.ok(thrown instanceof RustLayoutError, `expected RustLayoutError, got ${thrown.name}: ${thrown.message}`);
  assert.equal(thrown.code, code, `error code ${thrown.code} !== ${code}: ${thrown.message}`);
  if (check) check(thrown);
  return thrown;
}

// ---------------------------------------------------------------------------
// 1. Committed dist surface pin (exports checked before use).
// ---------------------------------------------------------------------------
test('KT12 dist core: ABI 5, caps 0x7ffffffe, 325 exports (324 fn + 1 memory), layout namespace present', () => {
  const names = WebAssembly.Module.exports(WASM_MODULE).map((entry) => entry.name);
  assert.equal(names.length, 325, 'committed dist export count');
  assert.equal(WebAssembly.Module.imports(WASM_MODULE).length, 0, 'dist core has zero imports');
  for (const required of [
    'air_core_abi_version',
    'air_core_capabilities',
    'air_layout_abi_version',
    'air_layout_session_new',
    'air_layout_session_free',
    'air_layout_input_ensure_capacity',
    'air_layout_input_capacity',
    'air_layout_set_tree',
    'air_layout_relayout',
    'air_layout_output_ptr',
    'air_layout_output_count',
    'air_layout_output_stride',
    'air_layout_lines_stride',
    'air_layout_clip_ptr',
    'air_layout_clip_count',
    'air_layout_set_clip_shapes',
    'air_layout_sticky_ptr',
    'air_layout_sticky_count',
    'air_layout_pseudo_ptr',
    'air_layout_pseudo_count',
  ]) {
    assert.ok(names.includes(required), `missing export ${required}`);
  }
  assert.ok(names.some((name) => name.startsWith('air_style_extras_')), 'M591 air_style_extras_* exports present');
  assert.equal(REAL_EXPORTS.air_core_abi_version() >>> 0, 5, 'core ABI version');
  assert.equal(REAL_EXPORTS.air_core_capabilities() >>> 0, 0x7ffffffe, 'core capability mask');
  assert.equal(REAL_EXPORTS.air_layout_abi_version() >>> 0, 2, 'layout ABI version');
  assert.equal(REAL_EXPORTS.air_layout_output_stride() >>> 0, 136, 'rich output row stride');
  assert.equal(REAL_EXPORTS.air_layout_lines_stride() >>> 0, 40, 'line row stride');

  const manifest = JSON.parse(readFileSync(MANIFEST_URL, 'utf8'));
  const digest = createHash('sha256').update(WASM_BYTES).digest('hex');
  assert.equal(digest, manifest.files[0].sha256, 'dist wasm sha256 matches wasm-core-pack.manifest.json');
  assert.equal(manifest.files[0].originalBytes, WASM_BYTES.byteLength, 'manifest originalBytes matches file size');
});

// ---------------------------------------------------------------------------
// 2. overflow:hidden clips descendants at the padding box; kernel clip/scroll
//    columns and adapter boxes agree on literals.
// ---------------------------------------------------------------------------
test('KT12 overflow:hidden: child clipped to ancestor padding box, kernel scroll_w/h and adapter boxes match literals', () => {
  const scene = {
    viewport: { width: 600, height: 400 },
    nodes: [{ parent: -1, style: 0 }, { parent: 0, style: 1 }],
    styles: [
      {
        display: 'block', boxSizing: 'content-box', width: 300, height: 200, overflow: 'hidden',
        borderLeftWidth: 4, borderRightWidth: 4, borderTopWidth: 4, borderBottomWidth: 4,
        paddingLeft: 10, paddingRight: 10, paddingTop: 10, paddingBottom: 10,
      },
      { display: 'block', boxSizing: 'content-box', width: 400, height: 50, marginTop: 10, marginLeft: 20 },
    ],
  };
  const rows = runSceneRaw(scene);
  assert.equal(rows.length, 2);
  // Root border box = 300 + 2*10 + 2*4 = 328 x 228; content box at (14,14).
  assertRectClose(rows[0].border, [0, 0, 328, 228], 'root border');
  assertRectClose(rows[0].content, [14, 14, 300, 200], 'root content');
  assertRectClose(rows[0].clip, [0, 0, 328, 228], 'root clip (viewport)');
  assert.equal(rows[0].flags, 0, 'root not clipped');
  // Padding box [4,4,320,220]; child right edge 434 overflows -> 434 - 4 + paddingRight 10 = 440.
  assertClose(rows[0].scrollW, 440, 'root scroll_w');
  assertClose(rows[0].scrollH, 220, 'root scroll_h (fits vertically)');
  // Child border box at (14+20, 14+10) = (34,24), clipped to padding box right 324 / bottom 224.
  assertRectClose(rows[1].border, [34, 24, 400, 50], 'child border');
  assertRectClose(rows[1].clip, [34, 24, 290, 50], 'child clip');
  assert.equal(rows[1].flags & FLAG_CLIPPED, FLAG_CLIPPED, 'child flagged clipped');

  const child = v2Node(scene.styles[1]);
  const clip = v2Node(scene.styles[0], [child]);
  const result = layoutWithAdapter(clip);
  const rootBox = result.nodes.get(clip);
  const childBox = result.nodes.get(child);
  assertRectClose([rootBox.x, rootBox.y, rootBox.w, rootBox.h], [0, 0, 328, 228], 'adapter root border box');
  assertRectClose([rootBox.contentX, rootBox.contentY, rootBox.contentW, rootBox.contentH], [14, 14, 300, 200], 'adapter root content box');
  assert.equal(rootBox.clipRect, null, 'adapter: element is not clipped by its own overflow');
  assertRectClose([childBox.x, childBox.y, childBox.w, childBox.h], [34, 24, 400, 50], 'adapter child border box');
  assertRectClose(childBox.clipRect, [4, 4, 320, 220], 'adapter child clipRect = ancestor padding box');
});

// ---------------------------------------------------------------------------
// 3. overflow:scroll clips at padding box and reports overflow scroll_w/h.
// ---------------------------------------------------------------------------
test('KT12 overflow:scroll: padding-box clip and scroll_w/h from overflowing child', () => {
  const scene = {
    viewport: { width: 600, height: 400 },
    nodes: [{ parent: -1, style: 0 }, { parent: 0, style: 1 }],
    styles: [
      {
        display: 'block', boxSizing: 'border-box', width: 200, height: 100, overflow: 'scroll',
        borderLeftWidth: 2, borderRightWidth: 2, borderTopWidth: 2, borderBottomWidth: 2,
        paddingLeft: 5, paddingRight: 5, paddingTop: 5, paddingBottom: 5,
      },
      { display: 'block', boxSizing: 'content-box', width: 260, height: 40 },
    ],
  };
  const rows = runSceneRaw(scene);
  assertRectClose(rows[0].border, [0, 0, 200, 100], 'root border');
  assertRectClose(rows[0].content, [7, 7, 186, 86], 'root content');
  assertRectClose(rows[0].clip, [0, 0, 200, 100], 'root clip');
  assert.equal(rows[0].flags, 0, 'root not clipped');
  // Padding box [2,2,196,96]; child right 267 overflows -> 267 - 2 + 5 = 270; height fits -> 96.
  assertClose(rows[0].scrollW, 270, 'scroll_w');
  assertClose(rows[0].scrollH, 96, 'scroll_h');
  assertRectClose(rows[1].border, [7, 7, 260, 40], 'child border');
  assertRectClose(rows[1].clip, [7, 7, 191, 40], 'child clip');
  assert.equal(rows[1].flags & FLAG_CLIPPED, FLAG_CLIPPED, 'child clipped');

  const child = v2Node(scene.styles[1]);
  const root = v2Node(scene.styles[0], [child]);
  const result = layoutWithAdapter(root);
  const rootBox = result.nodes.get(root);
  const childBox = result.nodes.get(child);
  assertRectClose([rootBox.x, rootBox.y, rootBox.w, rootBox.h], [0, 0, 200, 100], 'adapter root box');
  assertRectClose([rootBox.contentX, rootBox.contentY, rootBox.contentW, rootBox.contentH], [7, 7, 186, 86], 'adapter root content');
  assertRectClose([childBox.x, childBox.y, childBox.w, childBox.h], [7, 7, 260, 40], 'adapter child box');
  assertRectClose(childBox.clipRect, [2, 2, 196, 96], 'adapter child clipRect');
});

// ---------------------------------------------------------------------------
// 4. Overflow keyword matrix: hidden/scroll/auto/clip clip; visible does not.
// ---------------------------------------------------------------------------
test('KT12 overflow keyword matrix: hidden/scroll/auto/clip clip at padding box, visible does not', () => {
  const base = { display: 'block', boxSizing: 'border-box', width: 100, height: 80 };
  const childStyle = { display: 'block', boxSizing: 'content-box', width: 160, height: 30 };
  for (const overflow of ['hidden', 'scroll', 'auto', 'clip']) {
    const scene = {
      viewport: { width: 600, height: 400 },
      nodes: [{ parent: -1, style: 0 }, { parent: 0, style: 1 }],
      styles: [{ ...base, overflow }, childStyle],
    };
    const rows = runSceneRaw(scene);
    assertRectClose(rows[0].border, [0, 0, 100, 80], `${overflow}: root border`);
    assertRectClose(rows[0].clip, [0, 0, 100, 80], `${overflow}: root clip`);
    assertClose(rows[0].scrollW, 160, `${overflow}: scroll_w = child right 160`);
    assertClose(rows[0].scrollH, 80, `${overflow}: scroll_h = padding box 80`);
    assertRectClose(rows[1].clip, [0, 0, 100, 30], `${overflow}: child clipped at padding box (border ∩ padding box)`);
    assert.equal(rows[1].flags & FLAG_CLIPPED, FLAG_CLIPPED, `${overflow}: child clipped flag`);

    const child = v2Node(childStyle);
    const root = v2Node({ ...base, overflow }, [child]);
    const result = layoutWithAdapter(root);
    assertRectClose(result.nodes.get(child).clipRect, [0, 0, 100, 80], `${overflow}: adapter child clipRect`);
  }

  const visibleScene = {
    viewport: { width: 600, height: 400 },
    nodes: [{ parent: -1, style: 0 }, { parent: 0, style: 1 }],
    styles: [{ ...base, overflow: 'visible' }, childStyle],
  };
  const visibleRows = runSceneRaw(visibleScene);
  assertClose(visibleRows[0].scrollW, 160, 'visible: scroll_w from descendant border box');
  assertRectClose(visibleRows[1].border, [0, 0, 160, 30], 'visible: child border');
  assertRectClose(visibleRows[1].clip, [0, 0, 160, 30], 'visible: child clip = own border ∩ viewport');
  assert.equal(visibleRows[1].flags & FLAG_CLIPPED, 0, 'visible: child not clipped');
  const visibleChild = v2Node(childStyle);
  const visibleRoot = v2Node({ ...base, overflow: 'visible' }, [visibleChild]);
  const visibleResult = layoutWithAdapter(visibleRoot);
  assert.equal(visibleResult.nodes.get(visibleChild).clipRect, null, 'visible: adapter clipRect null');
});

// ---------------------------------------------------------------------------
// 5. Per-axis overflow: one non-visible axis forces clipping on both axes
//    (CSS Overflow 3 §3.1: visible computes to auto when the other axis clips).
// ---------------------------------------------------------------------------
test('KT12 per-axis overflow: overflowX:hidden + overflowY:visible clips both axes at padding box', () => {
  const axes = [
    { overflowX: 'hidden', overflowY: 'visible' },
    { overflowX: 'visible', overflowY: 'hidden' },
    { overflowX: 'clip', overflowY: 'visible' },
  ];
  for (const axis of axes) {
    const scene = {
      viewport: { width: 600, height: 400 },
      nodes: [{ parent: -1, style: 0 }, { parent: 0, style: 1 }],
      styles: [
        { display: 'block', boxSizing: 'border-box', width: 100, height: 80, ...axis },
        { display: 'block', boxSizing: 'content-box', width: 160, height: 120 },
      ],
    };
    const rows = runSceneRaw(scene);
    assertRectClose(rows[1].clip, [0, 0, 100, 80], `${axis.overflowX}/${axis.overflowY}: both axes clipped`);
    assert.equal(rows[1].flags & FLAG_CLIPPED, FLAG_CLIPPED, `${axis.overflowX}/${axis.overflowY}: clipped flag`);
    assertClose(rows[0].scrollW, 160, `${axis.overflowX}/${axis.overflowY}: scroll_w`);
    assertClose(rows[0].scrollH, 120, `${axis.overflowX}/${axis.overflowY}: scroll_h`);

    const child = v2Node({ display: 'block', boxSizing: 'content-box', width: 160, height: 120 });
    const root = v2Node({ display: 'block', boxSizing: 'border-box', width: 100, height: 80, ...axis }, [child]);
    const result = layoutWithAdapter(root);
    assertRectClose(result.nodes.get(child).clipRect, [0, 0, 100, 80], `${axis.overflowX}/${axis.overflowY}: adapter clipRect`);
  }
});

// ---------------------------------------------------------------------------
// 6. Nested overflow:hidden ancestors intersect clip rects across 3 levels.
// ---------------------------------------------------------------------------
test('KT12 nested overflow:hidden: 3-level clip intersection and scroll extents', () => {
  const scene = {
    viewport: { width: 800, height: 600 },
    nodes: [
      { parent: -1, style: 0 },
      { parent: 0, style: 1 },
      { parent: 1, style: 2 },
      { parent: 2, style: 3 },
    ],
    styles: [
      {
        display: 'block', boxSizing: 'border-box', width: 200, height: 200, overflow: 'hidden',
        borderLeftWidth: 2, borderRightWidth: 2, borderTopWidth: 2, borderBottomWidth: 2,
        paddingLeft: 10, paddingRight: 10, paddingTop: 10, paddingBottom: 10,
      },
      {
        display: 'block', boxSizing: 'border-box', width: 150, height: 150, overflow: 'hidden',
        marginTop: 20, marginLeft: 30,
        borderLeftWidth: 3, borderRightWidth: 3, borderTopWidth: 3, borderBottomWidth: 3,
        paddingLeft: 5, paddingRight: 5, paddingTop: 5, paddingBottom: 5,
      },
      { display: 'block', boxSizing: 'content-box', width: 180, height: 180, marginTop: 10, marginLeft: 10 },
      { display: 'block', boxSizing: 'content-box', width: 100, height: 100 },
    ],
  };
  const rows = runSceneRaw(scene);
  // Root padding box [2,2,196,196]; inner border box at (12+30, 12+20) = (42,32) 150x150.
  assertRectClose(rows[0].border, [0, 0, 200, 200], 'root border');
  assertRectClose(rows[0].content, [12, 12, 176, 176], 'root content');
  assertRectClose(rows[0].clip, [0, 0, 200, 200], 'root clip');
  assertClose(rows[0].scrollW, 248, 'root scroll_w: grandchild right 240 - pb.x 2 + padRight 10');
  assertClose(rows[0].scrollH, 238, 'root scroll_h: grandchild bottom 230 - pb.y 2 + padBottom 10');

  assertRectClose(rows[1].border, [42, 32, 150, 150], 'inner border');
  assertRectClose(rows[1].content, [50, 40, 134, 134], 'inner content');
  assertRectClose(rows[1].clip, [42, 32, 150, 150], 'inner clip (inside root padding box)');
  assert.equal(rows[1].flags, 0, 'inner not clipped by root');
  assertClose(rows[1].scrollW, 200, 'inner scroll_w: grandchild right 240 - pb.x 45 + padRight 5');
  assertClose(rows[1].scrollH, 200, 'inner scroll_h: grandchild bottom 230 - pb.y 35 + padBottom 5');

  // Grandchild border box at (50+10, 40+10) = (60,50) 180x180; inner padding box [45,35,144,144].
  assertRectClose(rows[2].border, [60, 50, 180, 180], 'grandchild border');
  assertRectClose(rows[2].clip, [60, 50, 129, 129], 'grandchild clip = border ∩ inner padding box');
  assert.equal(rows[2].flags & FLAG_CLIPPED, FLAG_CLIPPED, 'grandchild clipped flag');
  assertRectClose(rows[3].border, [60, 50, 100, 100], 'deep border');
  assertRectClose(rows[3].clip, [60, 50, 100, 100], 'deep clip inherits grandchild incoming clip');
  assert.equal(rows[3].flags, 0, 'deep fully inside clip');

  const deep = v2Node(scene.styles[3]);
  const grand = v2Node(scene.styles[2], [deep]);
  const inner = v2Node(scene.styles[1], [grand]);
  const root = v2Node(scene.styles[0], [inner]);
  const result = layoutWithAdapter(root, scene.viewport);
  assert.equal(result.nodes.get(root).clipRect, null, 'adapter root clipRect null');
  assertRectClose(result.nodes.get(inner).clipRect, [2, 2, 196, 196], 'adapter inner clipRect = root padding box');
  assertRectClose(result.nodes.get(grand).clipRect, [45, 35, 144, 144], 'adapter grand clipRect = inner padding box');
  assertRectClose(result.nodes.get(deep).clipRect, [45, 35, 144, 144], 'adapter deep clipRect');
});

// ---------------------------------------------------------------------------
// 7. position:fixed escapes ancestor overflow clip; viewport clamps clip_rect
//    and fixed descendants never inflate ancestor scroll extents.
// ---------------------------------------------------------------------------
test('KT12 position:fixed escapes overflow clip; viewport clamp; fixed excluded from scroll size', () => {
  const scene = {
    viewport: { width: 600, height: 400 },
    nodes: [
      { parent: -1, style: 0 },
      { parent: 0, style: 1 },
      { parent: 0, style: 2, flags: 4 },
      { parent: 0, style: 3, flags: 4 },
    ],
    styles: [
      {
        display: 'block', boxSizing: 'border-box', width: 300, height: 200, overflow: 'hidden',
        borderLeftWidth: 2, borderRightWidth: 2, borderTopWidth: 2, borderBottomWidth: 2,
        paddingLeft: 6, paddingRight: 6, paddingTop: 6, paddingBottom: 6,
      },
      { display: 'block', boxSizing: 'content-box', width: 120, height: 40 },
      { display: 'block', boxSizing: 'border-box', position: 'fixed', width: 100, height: 50, left: 500, top: 10 },
      { display: 'block', boxSizing: 'border-box', position: 'fixed', width: 100, height: 50, left: 550, top: 380 },
    ],
  };
  const rows = runSceneRaw(scene);
  assertRectClose(rows[0].border, [0, 0, 300, 200], 'root border');
  assertRectClose(rows[0].content, [8, 8, 284, 184], 'root content');
  assertClose(rows[0].scrollW, 296, 'root scroll_w excludes fixed descendants (padding box 296)');
  assertClose(rows[0].scrollH, 196, 'root scroll_h excludes fixed descendants (padding box 196)');

  assertRectClose(rows[1].border, [8, 8, 120, 40], 'in-flow child border');
  assertRectClose(rows[1].clip, [8, 8, 120, 40], 'in-flow child clip');
  assert.equal(rows[1].flags & FLAG_CLIPPED, 0, 'in-flow child fits');

  assertRectClose(rows[2].border, [500, 10, 100, 50], 'fixed child 1 border');
  assertRectClose(rows[2].clip, [500, 10, 100, 50], 'fixed child 1 clip = border ∩ viewport');
  assert.equal(rows[2].flags, FLAG_FIXED | FLAG_FIXED_CLIP_ESCAPED, 'fixed child 1 flags: fixed + escaped, not clipped');
  assert.equal(rows[2].flags & FLAG_CLIPPED, 0, 'fixed child 1 inside viewport');

  assertRectClose(rows[3].border, [550, 380, 100, 50], 'fixed child 2 border');
  assertRectClose(rows[3].clip, [550, 380, 50, 20], 'fixed child 2 clip clamped by 600x400 viewport');
  assert.equal(
    rows[3].flags,
    FLAG_FIXED | FLAG_FIXED_CLIP_ESCAPED | FLAG_CLIPPED,
    'fixed child 2 flags: fixed + escaped + viewport clipped',
  );

  const inflow = v2Node(scene.styles[1]);
  const fixed1 = v2Node(scene.styles[2], [], 4);
  const fixed2 = v2Node(scene.styles[3], [], 4);
  const root = v2Node(scene.styles[0], [inflow, fixed1, fixed2]);
  const result = layoutWithAdapter(root);
  assertRectClose([result.nodes.get(fixed1).x, result.nodes.get(fixed1).y], [500, 10], 'adapter fixed 1 position');
  assertRectClose([result.nodes.get(fixed2).x, result.nodes.get(fixed2).y], [550, 380], 'adapter fixed 2 position');
  assert.equal(result.nodes.get(fixed1).clipRect, null, 'adapter fixed 1 clipRect null (escapes overflow)');
  assert.equal(result.nodes.get(fixed2).clipRect, null, 'adapter fixed 2 clipRect null (escapes overflow)');
  assertRectClose(result.nodes.get(inflow).clipRect, [2, 2, 296, 196], 'adapter in-flow clipRect = root padding box');
});

// ---------------------------------------------------------------------------
// 8. clip_shapes side table resolves circle/inset against the border box and
//    indexes the compact resolved clip word table from clip_resolved.
// ---------------------------------------------------------------------------
function clipShapeScene(shapeWords) {
  const styleWords = encodeStyleRecordV2({
    display: 'block', boxSizing: 'border-box', width: 100, height: 50, overflow: 'hidden',
  });
  styleWords[W_CLIP_SHAPE_REF] = 1;
  const arena = new Arena(REAL_EXPORTS);
  arena.reset(65536);
  const flat = new Uint32Array(128);
  flat.set(styleWords);
  const headerPtr = arena.putHeader({ vw: 600, vh: 400, n: 1, s: 1 });
  const handle = REAL_EXPORTS.air_layout_session_new() >>> 0;
  assert.notEqual(handle, 0);
  try {
    const setStatus = REAL_EXPORTS.air_layout_set_tree(
      handle,
      headerPtr,
      arena.putI32([-1]),
      arena.putU32([0]),
      arena.putU32([0]),
      arena.putU32([0xffffffff]),
      arena.putF32([0]),
      arena.putF32([0]),
      arena.putU16([1]),
      arena.putU16([1]),
      arena.putU32([0]),
      arena.putU32(flat),
    ) >>> 0;
    assert.equal(setStatus, 0, 'set_tree with clipShapeRef');
    const wordsPtr = arena.alloc(shapeWords.length * 4, 4);
    new Uint32Array(REAL_EXPORTS.memory.buffer, wordsPtr, shapeWords.length).set(shapeWords);
    const shapesStatus = REAL_EXPORTS.air_layout_set_clip_shapes(handle, wordsPtr, shapeWords.length) >>> 0;
    const relayoutStatus = shapesStatus === 0
      ? REAL_EXPORTS.air_layout_relayout(handle, headerPtr, 0, 0) >>> 0
      : -1;
    const clipCount = REAL_EXPORTS.air_layout_clip_count(handle) >>> 0;
    const clipPtr = REAL_EXPORTS.air_layout_clip_ptr(handle) >>> 0;
    let clipWords = null;
    let clipFloats = null;
    if (clipPtr !== 0) {
      const view = new DataView(REAL_EXPORTS.memory.buffer);
      clipWords = Array.from({ length: 12 }, (_, i) => view.getUint32(clipPtr + i * 4, true));
      clipFloats = Array.from({ length: 5 }, (_, i) => view.getFloat32(clipPtr + 16 + i * 4, true));
    }
    return {
      shapesStatus,
      relayoutStatus,
      clipCount,
      clipPtr,
      clipWords,
      clipFloats,
      rows: readOutputRows(REAL_EXPORTS, handle),
    };
  } finally {
    REAL_EXPORTS.air_layout_session_free(handle);
  }
}

test('KT12 clip_shapes: circle resolves against border box; resolved table words and clip_resolved index', () => {
  // circle(radius px 25, position center/center) on a 100x50 border box -> center (50,25).
  const result = clipShapeScene(new Uint32Array([1, 4, 0, 0, f32Bits(25), 0, 1, 0, 1]));
  assert.equal(result.shapesStatus, 0, 'set_clip_shapes status');
  assert.equal(result.relayoutStatus, 0, 'relayout status');
  assert.equal(result.clipCount, 1, 'one resolved clip record');
  assert.notEqual(result.clipPtr, 0, 'clip table pointer');
  assert.deepEqual(result.clipWords.slice(0, 4), [0, 2, 0, 0], 'node_row 0, resolved kind circle (2), fill 0, point count 0');
  assertClose(result.clipFloats[0], 50, 'circle cx');
  assertClose(result.clipFloats[1], 25, 'circle cy');
  assertClose(result.clipFloats[2], 25, 'circle radius');
  assert.equal(result.rows[0].clipResolved, 0, 'clip_resolved column indexes compact table entry 0');
});

test('KT12 clip_shapes: inset(10px 20px 30px 40px) resolves rect against border box', () => {
  // count=1, kind=1 (inset), top(0,10), right(0,20), bottom(0,30), left(0,40), round=0.
  const words = new Uint32Array([1, 1, 0, f32Bits(10), 0, f32Bits(20), 0, f32Bits(30), 0, f32Bits(40), 0]);
  const result = clipShapeScene(words);
  assert.equal(result.shapesStatus, 0, 'set_clip_shapes status');
  assert.equal(result.relayoutStatus, 0, 'relayout status');
  assert.equal(result.clipCount, 1, 'one resolved clip record');
  assert.notEqual(result.clipPtr, 0, 'clip table pointer');
  assert.deepEqual(
    result.clipWords.slice(0, 4),
    [0, 1, 0, 0],
    'node_row 0, resolved kind inset (1), fill 0, point count 0',
  );
  // 100x50 border box inset by top 10 / right 20 / bottom 30 / left 40 -> x=40,y=10,w=40,h=10.
  assertClose(result.clipFloats[0], 40, 'inset rect x');
  assertClose(result.clipFloats[1], 10, 'inset rect y');
  assertClose(result.clipFloats[2], 40, 'inset rect w');
  assertClose(result.clipFloats[3], 10, 'inset rect h');
  assert.equal(result.clipWords[8], 0, 'round radii absent flag');
  assert.equal(result.rows[0].clipResolved, 0, 'clip_resolved column indexes compact table entry 0');
});

// ---------------------------------------------------------------------------
// 9. Viewport clamping with no overflow ancestor (kernel clip_rect vs adapter).
// ---------------------------------------------------------------------------
test('KT12 viewport clamp: kernel clip_rect = border ∩ viewport with FLAG_CLIPPED; adapter keeps ancestor-only clipRect', () => {
  const scene = {
    viewport: { width: 200, height: 100 },
    nodes: [{ parent: -1, style: 0 }, { parent: 0, style: 1 }],
    styles: [
      { display: 'block', boxSizing: 'content-box', width: 300, height: 100 },
      { display: 'block', boxSizing: 'content-box', width: 50, height: 30 },
    ],
  };
  const rows = runSceneRaw(scene);
  assertRectClose(rows[0].border, [0, 0, 300, 100], 'root border');
  assertRectClose(rows[0].clip, [0, 0, 200, 100], 'root clip clamped by viewport width');
  assert.equal(rows[0].flags & FLAG_CLIPPED, FLAG_CLIPPED, 'root flagged clipped');
  assertClose(rows[0].scrollW, 300, 'root scroll_w = padding box width 300');
  assertClose(rows[0].scrollH, 100, 'root scroll_h');
  assertRectClose(rows[1].clip, [0, 0, 50, 30], 'child fully inside viewport');
  assert.equal(rows[1].flags, 0, 'child not clipped');

  const child = v2Node(scene.styles[1]);
  const root = v2Node(scene.styles[0], [child]);
  const result = layoutWithAdapter(root, scene.viewport);
  assertRectClose([result.nodes.get(root).x, result.nodes.get(root).y, result.nodes.get(root).w, result.nodes.get(root).h], [0, 0, 300, 100], 'adapter root box keeps 300px width');
  assert.equal(result.nodes.get(root).clipRect, null, 'adapter root clipRect null without overflow ancestor');
  assert.equal(result.nodes.get(child).clipRect, null, 'adapter child clipRect null without overflow ancestor');
});

// ---------------------------------------------------------------------------
// 10. Padding-box scroll size fallbacks and asymmetric border/padding.
// ---------------------------------------------------------------------------
test('KT12 scroll size: padding-box fallback when content fits; vertical overflow uses paddingBottom; asymmetric borders', () => {
  const rootStyle = {
    display: 'block', boxSizing: 'border-box', width: 100, height: 50, overflow: 'hidden',
    borderLeftWidth: 5, borderRightWidth: 7, borderTopWidth: 3, borderBottomWidth: 9,
    paddingLeft: 10, paddingRight: 11, paddingTop: 12, paddingBottom: 13,
  };
  // Content box: x = 5+10 = 15, y = 3+12 = 15, w = 100-12-21 = 67, h = 50-12-25 = 13.
  // Padding box: [5,3,88,38].
  const leaf = runSceneRaw({
    viewport: { width: 600, height: 400 },
    nodes: [{ parent: -1, style: 0 }],
    styles: [rootStyle],
  });
  assertRectClose(leaf[0].border, [0, 0, 100, 50], 'leaf border');
  assertRectClose(leaf[0].content, [15, 15, 67, 13], 'leaf content');
  assertClose(leaf[0].scrollW, 88, 'leaf scroll_w = padding box width 88');
  assertClose(leaf[0].scrollH, 38, 'leaf scroll_h = padding box height 38');

  const fit = runSceneRaw({
    viewport: { width: 600, height: 400 },
    nodes: [{ parent: -1, style: 0 }, { parent: 0, style: 1 }],
    styles: [rootStyle, { display: 'block', boxSizing: 'content-box', width: 20, height: 10 }],
  });
  assertClose(fit[0].scrollW, 88, 'fitting child: scroll_w stays padding box 88');
  assertClose(fit[0].scrollH, 38, 'fitting child: scroll_h stays padding box 38');
  assertRectClose(fit[1].border, [15, 15, 20, 10], 'fitting child border');
  assertRectClose(fit[1].clip, [15, 15, 20, 10], 'fitting child clip');
  assert.equal(fit[1].flags, 0, 'fitting child not clipped');

  const vertical = runSceneRaw({
    viewport: { width: 600, height: 400 },
    nodes: [{ parent: -1, style: 0 }, { parent: 0, style: 1 }],
    styles: [rootStyle, { display: 'block', boxSizing: 'content-box', width: 20, height: 100 }],
  });
  // Child bottom 115 > padding bottom 41 -> scroll_h = 115 - 3 + 13 = 125; width fits -> 88.
  assertClose(vertical[0].scrollW, 88, 'vertical overflow: scroll_w stays 88');
  assertClose(vertical[0].scrollH, 125, 'vertical overflow: scroll_h = child bottom - pb.y + padBottom');
  assertRectClose(vertical[1].clip, [15, 15, 20, 26], 'vertical overflow child clip height = pb bottom 41 - 15');
  assert.equal(vertical[1].flags & FLAG_CLIPPED, FLAG_CLIPPED, 'vertical overflow child clipped');

  // Equal border and padding 4: padding box [4,4,192,92]; child right 268 overflows.
  const equal = runSceneRaw({
    viewport: { width: 600, height: 400 },
    nodes: [{ parent: -1, style: 0 }, { parent: 0, style: 1 }],
    styles: [
      {
        display: 'block', boxSizing: 'border-box', width: 200, height: 100, overflow: 'hidden',
        borderLeftWidth: 4, borderRightWidth: 4, borderTopWidth: 4, borderBottomWidth: 4,
        paddingLeft: 4, paddingRight: 4, paddingTop: 4, paddingBottom: 4,
      },
      { display: 'block', boxSizing: 'content-box', width: 260, height: 40 },
    ],
  });
  assertRectClose(equal[0].content, [8, 8, 184, 84], 'equal border/padding content');
  assertClose(equal[0].scrollW, 268, 'equal border/padding scroll_w = 268 - 4 + 4');
  assertClose(equal[0].scrollH, 92, 'equal border/padding scroll_h = padding box 92');
  assertRectClose(equal[1].clip, [8, 8, 188, 40], 'equal border/padding child clip');
});

// ---------------------------------------------------------------------------
// 11. Subpixel f32 geometry stays within 1e-4 of exact arithmetic.
// ---------------------------------------------------------------------------
test('KT12 fractional geometry: subpixel border/padding/margin/size stay within f32 tolerance', () => {
  const scene = {
    viewport: { width: 600, height: 400 },
    nodes: [{ parent: -1, style: 0 }, { parent: 0, style: 1 }],
    styles: [
      {
        display: 'block', boxSizing: 'border-box', width: 100.1, height: 50.3, overflow: 'hidden',
        borderLeftWidth: 1.25, borderRightWidth: 2.75, borderTopWidth: 0.5, borderBottomWidth: 1.5,
        paddingLeft: 2.5, paddingRight: 3.5, paddingTop: 1.5, paddingBottom: 2.5,
      },
      { display: 'block', boxSizing: 'content-box', width: 130.7, height: 40.9, marginLeft: 4.25, marginTop: 3.75 },
    ],
  };
  const rows = runSceneRaw(scene);
  // content x = 1.25+2.5 = 3.75, y = 0.5+1.5 = 2; w = 100.1-4-6 = 90.1, h = 50.3-2-5 = 43.3.
  assertRectClose(rows[0].border, [0, 0, 100.1, 50.3], 'fractional root border');
  assertRectClose(rows[0].content, [3.75, 2, 90.1, 44.3], 'fractional root content');
  assertClose(rows[0].scrollW, 140.95, 'fractional scroll_w = child right 138.7 - pb.x 1.25 + padRight 3.5');
  assertClose(rows[0].scrollH, 48.3, 'fractional scroll_h = padding box height 48.3');
  // Child border at (3.75+4.25, 2+3.75) = (8, 5.75); padding box right 97.35 -> clip w 89.35.
  assertRectClose(rows[1].border, [8, 5.75, 130.7, 40.9], 'fractional child border');
  assertRectClose(rows[1].clip, [8, 5.75, 89.35, 40.9], 'fractional child clip');
  assert.equal(rows[1].flags & FLAG_CLIPPED, FLAG_CLIPPED, 'fractional child clipped');

  const child = v2Node(scene.styles[1]);
  const root = v2Node(scene.styles[0], [child]);
  const result = layoutWithAdapter(root);
  const rootBox = result.nodes.get(root);
  const childBox = result.nodes.get(child);
  assertClose(rootBox.contentX, 3.75, 'adapter contentX');
  assertClose(rootBox.contentY, 2, 'adapter contentY');
  assertClose(rootBox.contentW, 90.1, 'adapter contentW');
  assertClose(rootBox.contentH, 44.3, 'adapter contentH');
  assertClose(childBox.x, 8, 'adapter child x');
  assertClose(childBox.y, 5.75, 'adapter child y');
  assertRectClose(childBox.clipRect, [1.25, 0.5, 96.1, 48.3], 'adapter child clipRect = root padding box');
});

// ---------------------------------------------------------------------------
// 12. Negative ABI statuses fail closed (typed non-zero status, atomic keep-old).
// ---------------------------------------------------------------------------
test('KT12 ABI fail-closed: malformed headers/trees/styles return typed non-zero statuses and keep old output', () => {
  const goodStyle = { display: 'block', boxSizing: 'border-box', width: 100, height: 50, overflow: 'hidden' };
  const childStyle = { display: 'block', boxSizing: 'content-box', width: 20, height: 10 };
  const validScene = {
    viewport: { width: 600, height: 400 },
    nodes: [{ parent: -1, style: 0 }, { parent: 0, style: 1 }],
    styles: [goodStyle, childStyle],
  };

  {
    const staged = stageScene(REAL_EXPORTS, validScene);
    const handle = REAL_EXPORTS.air_layout_session_new() >>> 0;
    try {
      assert.equal(setTreeRaw(REAL_EXPORTS, handle, staged, { abi: 3 }), 1, 'bad ABI version -> 1');
      assert.equal(setTreeRaw(REAL_EXPORTS, handle, staged, { flags: 4 }), 2, 'unknown header flags -> 2');
      assert.equal(setTreeRaw(REAL_EXPORTS, handle, staged, { vw: 0 }), 4, 'zero viewport width -> 4');
      assert.equal(setTreeRaw(REAL_EXPORTS, handle, staged, { vw: NaN }), 4, 'NaN viewport width -> 4');
      assert.equal(setTreeRaw(REAL_EXPORTS, handle, staged, { rfs: 0 }), 5, 'zero root font size -> 5');
      assert.equal(setTreeRaw(REAL_EXPORTS, handle, staged, { dpr: 0 }), 6, 'zero dpr -> 6');
      const c = staged.columns;
      assert.equal(
        REAL_EXPORTS.air_layout_set_tree(handle, staged.headerPtr, 0, c.style, c.flags, c.textRun, c.intrinsicW, c.intrinsicH, c.colSpan, c.rowSpan, c.external, c.styleTable) >>> 0,
        29,
        'null parent column pointer -> 29',
      );
      assert.equal(
        REAL_EXPORTS.air_layout_set_tree(handle, staged.headerPtr, c.parent + 2, c.style, c.flags, c.textRun, c.intrinsicW, c.intrinsicH, c.colSpan, c.rowSpan, c.external, c.styleTable) >>> 0,
        30,
        'misaligned parent column pointer -> 30',
      );
      assert.equal(
        REAL_EXPORTS.air_layout_set_tree(handle, staged.headerPtr, c.parent, c.style, c.flags, c.textRun, c.intrinsicW, c.intrinsicH, c.colSpan, c.rowSpan, c.external, 0) >>> 0,
        29,
        'null style table pointer -> 29',
      );
      assert.equal(
        REAL_EXPORTS.air_layout_set_tree(handle, 0, staged.columns.parent, staged.columns.style, staged.columns.flags, staged.columns.textRun, staged.columns.intrinsicW, staged.columns.intrinsicH, staged.columns.colSpan, staged.columns.rowSpan, staged.columns.external, staged.columns.styleTable) >>> 0,
        29,
        'null header -> 29',
      );
      assert.equal(
        REAL_EXPORTS.air_layout_set_tree(handle, staged.headerPtr + 2, staged.columns.parent, staged.columns.style, staged.columns.flags, staged.columns.textRun, staged.columns.intrinsicW, staged.columns.intrinsicH, staged.columns.colSpan, staged.columns.rowSpan, staged.columns.external, staged.columns.styleTable) >>> 0,
        30,
        'misaligned header -> 30',
      );
      assert.equal(REAL_EXPORTS.air_layout_output_count(handle) >>> 0, 0, 'failed set_tree leaves no output rows');
      assert.equal(REAL_EXPORTS.air_layout_output_ptr(handle) >>> 0, 0, 'failed set_tree leaves null output pointer');
      assert.equal(REAL_EXPORTS.air_layout_clip_count(handle) >>> 0, 0, 'no clip records');
      assert.equal(REAL_EXPORTS.air_layout_clip_ptr(handle) >>> 0, 0, 'null clip pointer');
    } finally {
      REAL_EXPORTS.air_layout_session_free(handle);
    }
  }

  // Fresh session relayout before any tree submission -> header count mismatch (8), no output.
  {
    const staged = stageScene(REAL_EXPORTS, validScene);
    const handle = REAL_EXPORTS.air_layout_session_new() >>> 0;
    try {
      assert.equal(REAL_EXPORTS.air_layout_relayout(handle, staged.headerPtr, 0, 0) >>> 0, 8, 'relayout before set_tree -> 8');
      assert.equal(REAL_EXPORTS.air_layout_output_count(handle) >>> 0, 0, 'no output after failed relayout');
    } finally {
      REAL_EXPORTS.air_layout_session_free(handle);
    }
  }

  // Parent out of range and parent cycle both fail as TREE (10).
  for (const nodes of [
    [{ parent: 5, style: 0 }],
    [{ parent: 1, style: 0 }, { parent: 0, style: 1 }],
  ]) {
    const staged = stageScene(REAL_EXPORTS, {
      viewport: { width: 600, height: 400 },
      nodes,
      styles: [goodStyle, goodStyle],
    });
    const handle = REAL_EXPORTS.air_layout_session_new() >>> 0;
    try {
      assert.equal(setTreeRaw(REAL_EXPORTS, handle, staged), 10, 'invalid parent graph -> 10');
      assert.equal(REAL_EXPORTS.air_layout_output_count(handle) >>> 0, 0, 'no output after TREE error');
    } finally {
      REAL_EXPORTS.air_layout_session_free(handle);
    }
  }

  // Malformed style schema rev 4 -> STYLE_DECODE (11).
  {
    const badStyle = encodeStyleRecordV2(goodStyle);
    badStyle[0] = 4;
    const staged = stageScene(REAL_EXPORTS, {
      viewport: { width: 600, height: 400 },
      nodes: [{ parent: -1, style: 0 }],
      styles: [badStyle],
    });
    const handle = REAL_EXPORTS.air_layout_session_new() >>> 0;
    try {
      assert.equal(setTreeRaw(REAL_EXPORTS, handle, staged), 11, 'rev4 style row -> 11');
      assert.equal(REAL_EXPORTS.air_layout_output_count(handle) >>> 0, 0, 'no output after style decode error');
    } finally {
      REAL_EXPORTS.air_layout_session_free(handle);
    }
  }

  // Invalid handle 0 / freed handle -> 32 (INVALID_HANDLE); null-ish reads stay 0/null.
  {
    const staged = stageScene(REAL_EXPORTS, validScene);
    const c = staged.columns;
    assert.equal(
      REAL_EXPORTS.air_layout_set_tree(0, staged.headerPtr, c.parent, c.style, c.flags, c.textRun, c.intrinsicW, c.intrinsicH, c.colSpan, c.rowSpan, c.external, c.styleTable) >>> 0,
      32,
      'set_tree on handle 0 -> 32',
    );
    assert.equal(REAL_EXPORTS.air_layout_relayout(0, staged.headerPtr, 0, 0) >>> 0, 32, 'relayout on handle 0 -> 32');
    assert.equal(REAL_EXPORTS.air_layout_output_count(0) >>> 0, 0, 'output_count on handle 0 -> 0');
    assert.equal(REAL_EXPORTS.air_layout_output_ptr(0) >>> 0, 0, 'output_ptr on handle 0 -> null');
    assert.equal(REAL_EXPORTS.air_layout_clip_ptr(0) >>> 0, 0, 'clip_ptr on handle 0 -> null');
    assert.equal(REAL_EXPORTS.air_layout_clip_count(0) >>> 0, 0, 'clip_count on handle 0 -> 0');
    assert.equal(REAL_EXPORTS.air_layout_sticky_count(0) >>> 0, 0, 'sticky_count on handle 0 -> 0');
    assert.equal(REAL_EXPORTS.air_layout_pseudo_count(0) >>> 0, 0, 'pseudo_count on handle 0 -> 0');
    REAL_EXPORTS.air_layout_session_free(0);
    const handle = REAL_EXPORTS.air_layout_session_new() >>> 0;
    REAL_EXPORTS.air_layout_session_free(handle);
    assert.equal(REAL_EXPORTS.air_layout_relayout(handle, staged.headerPtr, 0, 0) >>> 0, 32, 'relayout on freed handle -> 32');
  }

  // Atomic keep-old: a failed relayout leaves the previous output bytes untouched.
  {
    const staged = stageScene(REAL_EXPORTS, validScene);
    const handle = REAL_EXPORTS.air_layout_session_new() >>> 0;
    try {
      assert.equal(setTreeRaw(REAL_EXPORTS, handle, staged), 0, 'valid set_tree');
      assert.equal(REAL_EXPORTS.air_layout_relayout(handle, staged.headerPtr, 0, 0) >>> 0, 0, 'valid relayout');
      const beforePtr = REAL_EXPORTS.air_layout_output_ptr(handle) >>> 0;
      const before = new Uint8Array(REAL_EXPORTS.memory.buffer, beforePtr, 2 * OUTPUT_STRIDE).slice();
      const badHeader = staged.arena.putHeader({ vw: 0, vh: 400, n: 2, s: 2 });
      assert.equal(REAL_EXPORTS.air_layout_relayout(handle, badHeader, 0, 0) >>> 0, 4, 'failed relayout viewport -> 4');
      assert.equal(REAL_EXPORTS.air_layout_output_count(handle) >>> 0, 2, 'output row count preserved');
      const afterPtr = REAL_EXPORTS.air_layout_output_ptr(handle) >>> 0;
      const after = new Uint8Array(REAL_EXPORTS.memory.buffer, afterPtr, 2 * OUTPUT_STRIDE);
      assert.deepEqual(Buffer.from(after), Buffer.from(before), 'previous output bytes preserved atomically');
    } finally {
      REAL_EXPORTS.air_layout_session_free(handle);
    }
  }

  // Malformed clip shape streams fail closed with INVALID_RECORD (36); zero count clears.
  for (const [label, words] of [
    ['bad kind', [1, 9, 0, 0, 0, 0]],
    ['trailing words', [1, 0, 9]],
    ['bad length unit', [1, 1, 2, f32Bits(10), 0, f32Bits(20), 0, f32Bits(30), 0, f32Bits(40), 0]],
    ['bad round kind', [1, 1, 0, f32Bits(10), 0, f32Bits(20), 0, f32Bits(30), 0, f32Bits(40), 3]],
  ]) {
    const result = clipShapeScene(new Uint32Array(words));
    assert.equal(result.shapesStatus, 36, `${label}: set_clip_shapes -> 36`);
    assert.equal(result.relayoutStatus, -1, `${label}: relayout skipped after failed shapes`);
    assert.equal(result.clipCount, 0, `${label}: no clip records`);
    assert.equal(result.clipPtr, 0, `${label}: null clip pointer`);
  }
  {
    const cleared = clipShapeScene(new Uint32Array([0]));
    assert.equal(cleared.shapesStatus, 0, 'empty clip shape stream clears');
    assert.equal(cleared.clipCount, 0, 'cleared clip table empty');
    assert.equal(cleared.clipPtr, 0, 'cleared clip pointer null');
  }

  // Input arena hard cap: requests above 64 MiB return 0 and keep capacity unchanged.
  {
    const fresh = new WebAssembly.Instance(WASM_MODULE, {}).exports;
    const capPtr = fresh.air_layout_input_ensure_capacity(4096) >>> 0;
    assert.notEqual(capPtr, 0, 'small ensure succeeds');
    const capAfterSmall = fresh.air_layout_input_capacity() >>> 0;
    assert.ok(capAfterSmall >= 4096, 'capacity covers request');
    assert.equal(fresh.air_layout_input_ensure_capacity(64 * 1024 * 1024 + 64) >>> 0, 0, 'over-cap request returns 0');
    assert.equal(fresh.air_layout_input_capacity() >>> 0, capAfterSmall, 'over-cap request leaves capacity unchanged');
  }
});

// ---------------------------------------------------------------------------
// 13. Fault-injected export wrappers fail closed through the adapter.
// ---------------------------------------------------------------------------
test('KT12 fault injection: wrapped exports fail closed with typed errors and never silently succeed', () => {
  const root = () => v2Node(
    { display: 'block', boxSizing: 'border-box', width: 100, height: 50, overflow: 'hidden' },
    [v2Node({ display: 'block', boxSizing: 'content-box', width: 200, height: 10 })],
  );
  // WebAssembly exports are non-writable/non-configurable: overrides must be a plain object copy.
  const relayoutDesc = Object.getOwnPropertyDescriptor(REAL_EXPORTS, 'air_layout_relayout');
  assert.equal(relayoutDesc.writable, false, 'wasm export binding is non-writable');
  assert.equal(relayoutDesc.configurable, false, 'wasm export binding is non-configurable');
  assert.equal(Object.getOwnPropertyDescriptor(REAL_EXPORTS, 'memory').writable, false, 'wasm memory export is non-writable');

  {
    const wrapped = { ...REAL_EXPORTS, memory: REAL_EXPORTS.memory, air_layout_relayout: () => 29 };
    const engine = createInjectedEngine(wrapped);
    try {
      expectRustLayoutError(
        () => engine.layoutTree(root(), { viewport: { width: 600, height: 400 } }),
        'AIR_LAYOUT_NULL_POINTER',
        (err) => {
          assert.equal(err.status, 29, 'status 29');
          assert.equal(err.stage, 'relayout', 'stage relayout');
          assert.equal(err.call, 'air_layout_relayout', 'failing export name');
        },
      );
    } finally {
      engine.dispose();
    }
  }
  {
    const wrapped = { ...REAL_EXPORTS, memory: REAL_EXPORTS.memory, air_layout_set_tree: () => 36 };
    const engine = createInjectedEngine(wrapped);
    try {
      expectRustLayoutError(
        () => engine.layoutTree(root(), { viewport: { width: 600, height: 400 } }),
        'AIR_LAYOUT_INVALID_RECORD',
        (err) => {
          assert.equal(err.status, 36, 'status 36');
          assert.equal(err.call, 'air_layout_set_tree', 'failing export name');
        },
      );
    } finally {
      engine.dispose();
    }
  }
  {
    const wrapped = { ...REAL_EXPORTS, memory: REAL_EXPORTS.memory, air_layout_abi_version: () => 3 };
    const engine = createInjectedEngine(wrapped);
    try {
      expectRustLayoutError(
        () => engine.layoutTree(root(), { viewport: { width: 600, height: 400 } }),
        'AIR_LAYOUT_ABI_VERSION',
        (err) => {
          assert.equal(err.details.expected, 2, 'expected layout ABI 2');
          assert.equal(err.details.actual, 3, 'actual layout ABI 3');
        },
      );
      const caps = engine.getCapabilities();
      assert.equal(caps.wasm.available, false, 'capabilities report unavailable');
      assert.equal(caps.wasm.error.code, 'AIR_LAYOUT_ABI_VERSION', 'capabilities surface the ABI error');
    } finally {
      engine.dispose();
    }
  }
  {
    const missing = { ...REAL_EXPORTS, memory: REAL_EXPORTS.memory };
    delete missing.air_layout_relayout;
    const engine = createInjectedEngine(missing);
    try {
      expectRustLayoutError(
        () => engine.layoutTree(root(), { viewport: { width: 600, height: 400 } }),
        'AIR_LAYOUT_WASM_INCOMPLETE',
        (err) => assert.deepEqual(err.details.missing, ['air_layout_relayout'], 'missing export listed'),
      );
      const caps = engine.getCapabilities();
      assert.equal(caps.wasm.available, false, 'missing export -> unavailable');
      assert.equal(caps.wasm.missingExports.includes('air_layout_relayout'), true, 'missingExports lists the export');
    } finally {
      engine.dispose();
    }
  }
  {
    const engine = createLayoutEngine({ layoutCore: { exports: REAL_EXPORTS, memory: {} } });
    try {
      expectRustLayoutError(
        () => engine.layoutTree(root(), { viewport: { width: 600, height: 400 } }),
        'AIR_LAYOUT_MEMORY_INVALID',
        (err) => assert.equal(err.details.source, 'injected.memory', 'invalid memory source'),
      );
    } finally {
      engine.dispose();
    }
  }
  {
    const otherMemory = new WebAssembly.Memory({ initial: 1 });
    const engine = createLayoutEngine({
      layoutCore: { exports: REAL_EXPORTS, memory: REAL_EXPORTS.memory },
      memory: otherMemory,
    });
    try {
      expectRustLayoutError(
        () => engine.layoutTree(root(), { viewport: { width: 600, height: 400 } }),
        'AIR_LAYOUT_MEMORY_CONFLICT',
        (err) => assert.deepEqual(err.details.sources, ['exports.memory', 'options.memory'], 'conflicting memory sources'),
      );
    } finally {
      engine.dispose();
    }
  }
  {
    const engine = createInjectedEngine();
    engine.dispose();
    expectRustLayoutError(
      () => engine.layoutTree(root(), { viewport: { width: 600, height: 400 } }),
      'AIR_LAYOUT_DISPOSED',
    );
  }
  {
    const engine = createInjectedEngine();
    try {
      assert.throws(
        () => engine.layoutTree(null, { viewport: { width: 600, height: 400 } }),
        (err) => err instanceof TypeError && err.message.includes('rootNode must be an object'),
        'null root -> TypeError',
      );
    } finally {
      engine.dispose();
    }
  }
  {
    const wrapped = {
      ...REAL_EXPORTS,
      memory: REAL_EXPORTS.memory,
      air_layout_set_tree: () => {
        throw new Error('injected set_tree boom');
      },
    };
    const engine = createInjectedEngine(wrapped);
    try {
      assert.throws(
        () => engine.layoutTree(root(), { viewport: { width: 600, height: 400 } }),
        (err) => err instanceof Error
          && err.name === 'LayoutEngineError'
          && err.code === 'LAYOUT_ENGINE_FAILURE'
          && err.cause instanceof Error
          && err.cause.message === 'injected set_tree boom',
        'throwing export wrapper fails closed with typed LayoutEngineError carrying original cause',
      );
    } finally {
      engine.dispose();
    }
  }

  // Real exports stay untampered after all wrapper runs.
  const realRoot = root();
  const realResult = layoutWithAdapter(realRoot);
  assert.equal(realResult.source, 'wasm');
  assert.equal(realResult.nodes.get(realRoot).w, 100, 'real exports still lay out after fault injection');
  assertRectClose(realResult.nodes.get(realRoot.childNodes[0]).clipRect, [0, 0, 100, 50], 'real child clipRect present');
});

// ---------------------------------------------------------------------------
// 14. Hygiene and determinism.
// ---------------------------------------------------------------------------
test('KT12 hygiene: test source is LF-only, uses no retired JS resolver imports, and layout is deterministic', () => {
  const source = readFileSync(fileURLToPath(SELF_URL), 'utf8');
  assert.equal(source.includes('\r'), false, 'test source contains 0 CR bytes (LF only)');
  const importSpecifiers = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.ok(importSpecifiers.length >= 5, 'test file imports its public modules');
  const forbiddenValues = `values${'.mjs'}`;
  const forbiddenResolver = `resolver${'.mjs'}`;
  const forbiddenClass = `Style${'Resolver'}`;
  for (const specifier of importSpecifiers) {
    assert.equal(specifier.endsWith(forbiddenValues), false, `must not import ${forbiddenValues}: ${specifier}`);
    assert.equal(specifier.endsWith(forbiddenResolver), false, `must not import ${forbiddenResolver}: ${specifier}`);
  }
  assert.equal(source.includes(forbiddenClass), false, `must not reference ${forbiddenClass}`);
  const randomCall = ['Math', 'random'].join('.');
  const clockCall = ['Date', 'now'].join('.');
  assert.equal(source.includes(randomCall), false, 'no random values in deterministic test');
  assert.equal(source.includes(clockCall), false, 'no wall-clock values in deterministic test');

  // Deterministic raw ABI: two independent sessions produce identical bytes.
  const scene = {
    viewport: { width: 600, height: 400 },
    nodes: [{ parent: -1, style: 0 }, { parent: 0, style: 1 }],
    styles: [
      {
        display: 'block', boxSizing: 'border-box', width: 150, height: 80, overflow: 'hidden',
        borderLeftWidth: 2, borderRightWidth: 2, borderTopWidth: 2, borderBottomWidth: 2,
        paddingLeft: 8, paddingRight: 8, paddingTop: 8, paddingBottom: 8,
      },
      { display: 'block', boxSizing: 'content-box', width: 200, height: 30, marginLeft: 12, marginTop: 5 },
    ],
  };
  const first = runSceneRaw(scene);
  const second = runSceneRaw(scene);
  assert.deepEqual(second, first, 'two fresh sessions produce identical rows');
  // Child border at (2+8+12, 2+8+5) = (22,15) 200x30; padding box [2,2,146,76] -> clip [22,15,126,30].
  assertRectClose(first[1].clip, [22, 15, 126, 30], 'clip = child border ∩ padding box [2,2,146,76]');

  // Adapter determinism + cache reuse: second identical call returns cached result.
  const child = v2Node(scene.styles[1]);
  const root = v2Node(scene.styles[0], [child]);
  const engine = createInjectedEngine();
  try {
    const pass1 = engine.layoutTree(root, { viewport: scene.viewport });
    const pass2 = engine.layoutTree(root, { viewport: scene.viewport });
    assert.equal(pass2, pass1, 'identical input returns cached result object');
    const stats = engine.getStats();
    assert.equal(stats.layoutPasses, 1, 'cache hit does not run another kernel pass');
    assert.equal(stats.cacheHits, 1, 'cacheHits incremented');
    assert.equal(stats.cacheMisses, 1, 'cacheMisses counted once');
    assertRectClose(pass1.nodes.get(child).clipRect, [2, 2, 146, 76], 'adapter child clipRect deterministic');
  } finally {
    engine.dispose();
  }

  // Facade parity: createRustLayout over the same injected dist exports.
  const rust = createRustLayout({ layoutCore: { exports: REAL_EXPORTS, memory: REAL_EXPORTS.memory } });
  try {
    const facadeResult = rust.layoutTree(root, { viewport: scene.viewport });
    const caps = rust.getCapabilities();
    assert.equal(caps.wasm.available, true, 'facade reports wasm available');
    assert.equal(caps.wasm.injected, true, 'facade reports injected binding');
    assert.deepEqual(caps.wasm.missingExports, [], 'facade sees no missing exports');
    assertRectClose(facadeResult.nodes.get(child).clipRect, [2, 2, 146, 76], 'facade child clipRect matches');
  } finally {
    rust.dispose();
  }
});
