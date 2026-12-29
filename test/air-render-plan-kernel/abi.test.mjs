import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BATCH_STRIDE_U32,
  GLYPH_STRIDE_U32,
  INSTANCE_STRIDE_FLOATS,
  ITEM_STRIDE_FLOATS,
  NODE_STRIDE_U32,
  RUN_STRIDE_U32,
  SceneBuilder,
  STYLE_STRIDE_U32,
  WASM_PATH,
  loadKernel,
  runKernelTables,
} from './helpers.mjs';

const kernelPromise = loadKernel();

const STATUS_OK = 0;
const STATUS_INVALID_HANDLE = 1;
const STATUS_PROTOCOL_ERROR = 2;
const STATUS_UNSUPPORTED_FEATURE = 3;
const STATUS_INVALID_ARGUMENT = 4;

const EXPECTED_FUNCTION_EXPORTS = [
  'air_render_abi_version',
  'air_render_batch_count',
  'air_render_batch_stride_u32',
  'air_render_batches_ptr',
  'air_render_build',
  'air_render_glyph_stride_u32',
  'air_render_input_capacity_u32',
  'air_render_input_ensure_capacity',
  'air_render_instance_count',
  'air_render_instance_stride_floats',
  'air_render_instances_ptr',
  'air_render_item_count',
  'air_render_item_stride_floats',
  'air_render_items_ptr',
  'air_render_last_status',
  'air_render_node_stride_u32',
  'air_render_plan_version',
  'air_render_protocol_error_len',
  'air_render_protocol_error_ptr',
  'air_render_run_stride_u32',
  'air_render_session_free',
  'air_render_session_new',
  'air_render_set_styles',
  'air_render_set_text',
  'air_render_set_tree',
  'air_render_set_viewport',
  'air_render_style_stride_u32',
  'air_render_unsupported_feature',
  'air_render_unsupported_node',
];

function cloneTables(tables) {
  return {
    nodes: tables.nodes.slice(),
    children: tables.children.slice(),
    styles: tables.styles.slice(),
    runs: tables.runs.slice(),
    glyphs: tables.glyphs.slice(),
  };
}

function styleRowOffset(tables, nodeIndex) {
  const styleRow = tables.nodes[nodeIndex * NODE_STRIDE_U32 + 4];
  return styleRow * STYLE_STRIDE_U32;
}

function basicScene() {
  const b = new SceneBuilder({ width: 100, height: 80 });
  const root = b.addElement({
    nodeId: 1,
    rect: [0, 0, 100, 80],
    style: { bgColor: [0.2, 0.3, 0.4, 1] },
  });
  b.addText({
    nodeId: 2,
    parent: root,
    style: { color: [1, 1, 1, 1] },
    rect: [5, 5, 40, 12],
    runs: [
      {
        rect: [5, 5, 40, 12],
        glyphs: [{ rect: [5, 5, 8, 10], uvs: [0, 0, 1, 1], textureRef: 1 }],
      },
    ],
  });
  const viewport = { width: 100, height: 80, dpr: 1, scrollX: 0, scrollY: 0 };
  return { viewport, tables: b.encode() };
}

test('wasm module shape: 0 imports, exact export list, small PoC artifact', async () => {
  const kernel = await kernelPromise;
  assert.equal(kernel.imports.length, 0, 'wasm must have zero imports');
  const functions = kernel.exports.filter((e) => e.kind === 'function').map((e) => e.name).sort();
  assert.deepEqual(functions, EXPECTED_FUNCTION_EXPORTS);
  const globals = kernel.exports.filter((e) => e.kind === 'global').map((e) => e.name).sort();
  assert.deepEqual(globals, ['__data_end', '__heap_base']);
  assert.ok(kernel.exports.some((e) => e.kind === 'memory' && e.name === 'memory'));
  assert.equal(kernel.bytes[0], 0x00);
  assert.equal(kernel.bytes[1], 0x61);
  assert.equal(kernel.bytes[2], 0x73);
  assert.equal(kernel.bytes[3], 0x6d);
  assert.ok(kernel.bytes.length > 1024 && kernel.bytes.length < 512 * 1024, `unexpected wasm size ${kernel.bytes.length}`);
  assert.ok(WASM_PATH.endsWith('audit_render_plan_kernel.wasm'));
});

test('abi version and stride exports match helper contract constants', async () => {
  const { wasm } = await kernelPromise;
  assert.equal(wasm.air_render_abi_version(), 1);
  assert.equal(wasm.air_render_item_stride_floats(), ITEM_STRIDE_FLOATS);
  assert.equal(wasm.air_render_instance_stride_floats(), INSTANCE_STRIDE_FLOATS);
  assert.equal(wasm.air_render_batch_stride_u32(), BATCH_STRIDE_U32);
  assert.equal(wasm.air_render_node_stride_u32(), NODE_STRIDE_U32);
  assert.equal(wasm.air_render_style_stride_u32(), STYLE_STRIDE_U32);
  assert.equal(wasm.air_render_run_stride_u32(), RUN_STRIDE_U32);
  assert.equal(wasm.air_render_glyph_stride_u32(), GLYPH_STRIDE_U32);
  assert.equal(ITEM_STRIDE_FLOATS, 72);
  assert.equal(INSTANCE_STRIDE_FLOATS, 44);
  assert.equal(NODE_STRIDE_U32, 12);
  assert.equal(STYLE_STRIDE_U32, 128);
});

test('session lifecycle and invalid handle statuses', async () => {
  const { wasm } = await kernelPromise;
  const h1 = wasm.air_render_session_new();
  const h2 = wasm.air_render_session_new();
  assert.ok(h1 > 0 && h2 > 0 && h1 !== h2);
  assert.equal(wasm.air_render_session_free(h1), 1);
  assert.equal(wasm.air_render_session_free(h1), 0);

  assert.equal(wasm.air_render_set_viewport(h1, 10, 10, 1, 0, 0), STATUS_INVALID_HANDLE);
  assert.equal(wasm.air_render_set_tree(h1, 0, 0, 0, 0), STATUS_INVALID_HANDLE);
  assert.equal(wasm.air_render_set_styles(h1, 0, 0), STATUS_INVALID_HANDLE);
  assert.equal(wasm.air_render_set_text(h1, 0, 0, 0, 0), STATUS_INVALID_HANDLE);
  assert.equal(wasm.air_render_build(h1), STATUS_INVALID_HANDLE);
  assert.equal(wasm.air_render_item_count(h1), 0);
  assert.equal(wasm.air_render_instance_count(h1), 0);
  assert.equal(wasm.air_render_batch_count(h1), 0);
  assert.equal(wasm.air_render_items_ptr(h1), 0);
  assert.equal(wasm.air_render_instances_ptr(h1), 0);
  assert.equal(wasm.air_render_batches_ptr(h1), 0);
  assert.equal(wasm.air_render_plan_version(h1), 0);
  assert.equal(wasm.air_render_last_status(h1), STATUS_INVALID_HANDLE);
  assert.equal(wasm.air_render_protocol_error_len(h1), 0);
  assert.equal(wasm.air_render_protocol_error_ptr(h1), 0);

  for (const bad of [0, 9999]) {
    assert.equal(wasm.air_render_session_free(bad), 0);
    assert.equal(wasm.air_render_build(bad), STATUS_INVALID_HANDLE);
    assert.equal(wasm.air_render_set_viewport(bad, 1, 1, 1, 0, 0), STATUS_INVALID_HANDLE);
    assert.equal(wasm.air_render_items_ptr(bad), 0);
    assert.equal(wasm.air_render_unsupported_node(bad), -1);
  }
  assert.equal(wasm.air_render_session_free(h2), 1);
});

test('input setters reject malformed counts, null and misaligned pointers', async () => {
  const { wasm } = await kernelPromise;
  const h = wasm.air_render_session_new();
  assert.equal(wasm.air_render_set_tree(h, 0, 11, 0, 0), STATUS_INVALID_ARGUMENT);
  assert.equal(wasm.air_render_set_tree(h, 0, NODE_STRIDE_U32, 0, 0), STATUS_INVALID_ARGUMENT);
  assert.equal(wasm.air_render_set_tree(h, 0, 0, 0, 1), STATUS_INVALID_ARGUMENT);
  assert.equal(wasm.air_render_set_styles(h, 0, STYLE_STRIDE_U32), STATUS_INVALID_ARGUMENT);
  assert.equal(wasm.air_render_set_styles(h, 0, 1), STATUS_INVALID_ARGUMENT);
  const ptr = wasm.air_render_input_ensure_capacity(128 * 4);
  assert.notEqual(ptr, 0);
  assert.equal(ptr % 4, 0);
  assert.ok(wasm.air_render_input_capacity_u32() >= 128);
  assert.equal(wasm.air_render_set_styles(h, ptr + 1, STYLE_STRIDE_U32), STATUS_INVALID_ARGUMENT);
  assert.equal(wasm.air_render_set_text(h, 0, 15, 0, 0), STATUS_INVALID_ARGUMENT);
  assert.equal(wasm.air_render_set_text(h, 0, 0, 0, 19), STATUS_INVALID_ARGUMENT);
  // growing the staging buffer keeps it aligned and large enough
  const grown = wasm.air_render_input_ensure_capacity(4096 * 4);
  assert.notEqual(grown, 0);
  assert.equal(grown % 4, 0);
  assert.ok(wasm.air_render_input_capacity_u32() >= 4096);
  wasm.air_render_session_free(h);
});

test('protocol errors fail closed and report a stable protocol error code', async () => {
  const kernel = await kernelPromise;
  const base = basicScene();

  // schema rev != 0
  let tables = cloneTables(base.tables);
  tables.styles[styleRowOffset(tables, 0) + 0] = 1;
  let r = runKernelTables(kernel, base.viewport, tables);
  assert.equal(r.status, STATUS_PROTOCOL_ERROR);
  assert.equal(r.protocolError, 'style-record-invalid');
  assert.equal(r.itemCount, 0);
  assert.equal(r.instanceCount, 0);
  assert.equal(r.batchCount, 0);
  kernel.wasm.air_render_session_free(r.handle);

  // reserved word 120 non-zero
  tables = cloneTables(base.tables);
  tables.styles[styleRowOffset(tables, 0) + 120] = 7;
  r = runKernelTables(kernel, base.viewport, tables);
  assert.equal(r.status, STATUS_PROTOCOL_ERROR);
  assert.equal(r.protocolError, 'style-record-invalid');
  kernel.wasm.air_render_session_free(r.handle);

  // node style row out of range
  tables = cloneTables(base.tables);
  tables.nodes[0 * NODE_STRIDE_U32 + 4] = 999;
  r = runKernelTables(kernel, base.viewport, tables);
  assert.equal(r.status, STATUS_PROTOCOL_ERROR);
  assert.equal(r.protocolError, 'style-row-out-of-range');
  kernel.wasm.air_render_session_free(r.handle);

  // glyph range out of bounds
  tables = cloneTables(base.tables);
  tables.runs[4] = 99;
  r = runKernelTables(kernel, base.viewport, tables);
  assert.equal(r.status, STATUS_PROTOCOL_ERROR);
  assert.equal(r.protocolError, 'glyph-range-out-of-bounds');
  kernel.wasm.air_render_session_free(r.handle);

  // cyclic children (root -> child -> root)
  const b = new SceneBuilder({ width: 50, height: 50 });
  const root = b.addElement({ nodeId: 1, rect: [0, 0, 50, 50], style: { bgColor: [1, 0, 0, 1] } });
  b.addElement({ nodeId: 2, parent: root, rect: [0, 0, 10, 10], style: { bgColor: [0, 1, 0, 1] } });
  tables = cloneTables(b.encode());
  // node0: child_start 0, child_count 1; node1: child_start 1, child_count 1
  tables.nodes[0 * NODE_STRIDE_U32 + 1] = 0;
  tables.nodes[0 * NODE_STRIDE_U32 + 2] = 1;
  tables.nodes[1 * NODE_STRIDE_U32 + 1] = 1;
  tables.nodes[1 * NODE_STRIDE_U32 + 2] = 1;
  tables.children = Uint32Array.from([1, 0]);
  r = runKernelTables(kernel, { width: 50, height: 50, dpr: 1, scrollX: 0, scrollY: 0 }, tables);
  assert.equal(r.status, STATUS_PROTOCOL_ERROR);
  assert.equal(r.protocolError, 'tree-cycle-or-duplicate-child');
  kernel.wasm.air_render_session_free(r.handle);
});

test('unsupported features fail closed with feature code + node, display:none prunes first', async () => {
  const kernel = await kernelPromise;
  const base = basicScene();

  // shadow SideRef word 109 -> feature 2 on painted root nodeId 1
  let tables = cloneTables(base.tables);
  tables.styles[styleRowOffset(tables, 0) + 109] = 1;
  let r = runKernelTables(kernel, base.viewport, tables);
  assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE);
  assert.equal(r.unsupportedFeature, 2);
  assert.equal(r.unsupportedNode, 1);
  assert.equal(r.itemCount, 0);
  assert.equal(r.lastStatus, STATUS_UNSUPPORTED_FEATURE);
  kernel.wasm.air_render_session_free(r.handle);

  // display:none node carrying a SideRef is pruned before the side-ref check
  tables = cloneTables(base.tables);
  tables.styles[styleRowOffset(tables, 0) + 1] = 1; // display none
  tables.styles[styleRowOffset(tables, 0) + 109] = 1;
  r = runKernelTables(kernel, base.viewport, tables);
  assert.equal(r.status, STATUS_OK, `expected pruned display:none build, got ${r.status}`);
  assert.equal(r.itemCount, 0);
  kernel.wasm.air_render_session_free(r.handle);

  // unknown z-index kind
  tables = cloneTables(base.tables);
  tables.styles[styleRowOffset(tables, 0) + 81] = 7;
  r = runKernelTables(kernel, base.viewport, tables);
  assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE);
  assert.equal(r.unsupportedFeature, 14);
  assert.equal(r.unsupportedNode, 1);
  kernel.wasm.air_render_session_free(r.handle);

  // visibility hidden (word 87) is outside the slice
  tables = cloneTables(base.tables);
  tables.styles[styleRowOffset(tables, 0) + 87] = 1;
  r = runKernelTables(kernel, base.viewport, tables);
  assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE);
  assert.equal(r.unsupportedFeature, 15);
  assert.equal(r.unsupportedNode, 1);
  kernel.wasm.air_render_session_free(r.handle);

  // non-px border width unit (word 35 = 2 percent) is outside the slice
  tables = cloneTables(base.tables);
  tables.styles[styleRowOffset(tables, 0) + 35] = 2;
  r = runKernelTables(kernel, base.viewport, tables);
  assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE);
  assert.equal(r.unsupportedFeature, 13);
  assert.equal(r.unsupportedNode, 1);
  kernel.wasm.air_render_session_free(r.handle);
});

test('successful build increments plan_version; failed build clears outputs and keeps version', async () => {
  const kernel = await kernelPromise;
  const base = basicScene();
  const { wasm } = kernel;
  const h = wasm.air_render_session_new();
  const { tables } = base;
  assert.equal(wasm.air_render_set_viewport(h, 100, 80, 1, 0, 0), STATUS_OK);

  const { stageTables } = await import('./helpers.mjs');
  const push = (t) => {
    const [n, c] = stageTables(kernel, [t.nodes, t.children]);
    assert.equal(wasm.air_render_set_tree(h, n, t.nodes.length, c, t.children.length), STATUS_OK);
    const [s] = stageTables(kernel, [t.styles]);
    assert.equal(wasm.air_render_set_styles(h, s, t.styles.length), STATUS_OK);
    const [rn, gl] = stageTables(kernel, [t.runs, t.glyphs]);
    assert.equal(wasm.air_render_set_text(h, rn, t.runs.length, gl, t.glyphs.length), STATUS_OK);
  };

  push(tables);
  assert.equal(wasm.air_render_build(h), STATUS_OK);
  assert.equal(wasm.air_render_item_count(h), 2);
  assert.equal(wasm.air_render_instance_count(h), 2);
  assert.equal(wasm.air_render_batch_count(h), 2);
  assert.equal(wasm.air_render_plan_version(h), 1);
  assert.equal(wasm.air_render_last_status(h), STATUS_OK);
  assert.equal(wasm.air_render_protocol_error_len(h), 0);

  // corrupt style -> fail closed, outputs cleared, version unchanged
  const bad = cloneTables(tables);
  bad.styles[styleRowOffset(bad, 0) + 0] = 3;
  push(bad);
  assert.equal(wasm.air_render_build(h), STATUS_PROTOCOL_ERROR);
  assert.equal(wasm.air_render_item_count(h), 0);
  assert.equal(wasm.air_render_instance_count(h), 0);
  assert.equal(wasm.air_render_batch_count(h), 0);
  assert.equal(wasm.air_render_plan_version(h), 1);
  assert.equal(wasm.air_render_last_status(h), STATUS_PROTOCOL_ERROR);
  const len = wasm.air_render_protocol_error_len(h);
  assert.ok(len > 0);
  const ptr = wasm.air_render_protocol_error_ptr(h);
  const msg = new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, ptr, len).slice());
  assert.equal(msg, 'style-record-invalid');

  // restore -> succeeds again, version increments
  push(tables);
  assert.equal(wasm.air_render_build(h), STATUS_OK);
  assert.equal(wasm.air_render_item_count(h), 2);
  assert.equal(wasm.air_render_plan_version(h), 2);
  assert.equal(wasm.air_render_last_status(h), STATUS_OK);
  assert.equal(wasm.air_render_protocol_error_len(h), 0);
  wasm.air_render_session_free(h);
});

test('deterministic output across sessions and rebuilds', async () => {
  const kernel = await kernelPromise;
  const base = basicScene();
  const r1 = runKernelTables(kernel, base.viewport, base.tables);
  const r2 = runKernelTables(kernel, base.viewport, base.tables);
  assert.equal(r1.status, STATUS_OK);
  assert.equal(r2.status, STATUS_OK);
  assert.deepEqual(Array.from(r1.items), Array.from(r2.items));
  assert.deepEqual(Array.from(r1.instances), Array.from(r2.instances));
  assert.deepEqual(Array.from(r1.batches), Array.from(r2.batches));
  kernel.wasm.air_render_session_free(r1.handle);
  kernel.wasm.air_render_session_free(r2.handle);

  // rebuilding the same session with unchanged input is byte-identical
  const first = new Uint8Array(r1.instances.buffer, r1.instances.byteOffset, r1.instances.byteLength).slice();
  const r3 = runKernelTables(kernel, base.viewport, base.tables);
  assert.deepEqual(
    Array.from(new Uint8Array(r3.instances.buffer, r3.instances.byteOffset, r3.instances.byteLength)),
    Array.from(first),
  );
  kernel.wasm.air_render_session_free(r3.handle);
});

test('text run with zero glyphs emits no items and builds cleanly', async () => {
  const kernel = await kernelPromise;
  const b = new SceneBuilder({ width: 60, height: 40 });
  const root = b.addElement({ nodeId: 1, rect: [0, 0, 60, 40], style: {} });
  b.addText({
    nodeId: 2,
    parent: root,
    style: { color: [1, 1, 1, 1] },
    rect: [0, 0, 60, 20],
    runs: [{ rect: [0, 0, 60, 20], glyphs: [] }],
  });
  const scene = b.buildJsScene();
  const r = runKernelTables(kernel, scene.viewport, scene.tables);
  assert.equal(r.status, STATUS_OK);
  assert.equal(r.itemCount, 0);
  assert.equal(r.instanceCount, 0);
  assert.equal(r.batchCount, 0);
  kernel.wasm.air_render_session_free(r.handle);
});

test('text-node own style SideRef fails closed with feature + node id', async () => {
  const kernel = await kernelPromise;
  const base = basicScene();

  // shadow word 109 -> feature 2 on the text node's own style row (node index 1)
  let tables = cloneTables(base.tables);
  tables.styles[styleRowOffset(tables, 1) + 109] = 1;
  let r = runKernelTables(kernel, base.viewport, tables);
  assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE);
  assert.equal(r.unsupportedFeature, 2);
  assert.equal(r.unsupportedNode, 2);
  assert.equal(r.itemCount, 0);
  assert.equal(r.instanceCount, 0);
  assert.equal(r.batchCount, 0);
  assert.equal(r.lastStatus, STATUS_UNSUPPORTED_FEATURE);
  kernel.wasm.air_render_session_free(r.handle);

  // textExtras word 118 -> feature 11
  tables = cloneTables(base.tables);
  tables.styles[styleRowOffset(tables, 1) + 118] = 1;
  r = runKernelTables(kernel, base.viewport, tables);
  assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE);
  assert.equal(r.unsupportedFeature, 11);
  assert.equal(r.unsupportedNode, 2);
  assert.equal(r.itemCount, 0);
  kernel.wasm.air_render_session_free(r.handle);

  // clean text style row still emits the glyph (control)
  r = runKernelTables(kernel, base.viewport, base.tables);
  assert.equal(r.status, STATUS_OK);
  assert.equal(r.itemCount, 2);
  kernel.wasm.air_render_session_free(r.handle);
});

test('run chain and run rect protocol errors fail closed', async () => {
  const kernel = await kernelPromise;
  const base = basicScene();

  // flagged non-finite run rect -> run-rect-non-finite
  let tables = cloneTables(base.tables);
  tables.runs[2] = 0x7fc00000; // NaN bits in run 0 rect w
  let r = runKernelTables(kernel, base.viewport, tables);
  assert.equal(r.status, STATUS_PROTOCOL_ERROR);
  assert.equal(r.protocolError, 'run-rect-non-finite');
  assert.equal(r.itemCount, 0);
  kernel.wasm.air_render_session_free(r.handle);

  // self-referential run chain -> run-chain-cycle
  tables = cloneTables(base.tables);
  tables.runs[12] = 0;
  r = runKernelTables(kernel, base.viewport, tables);
  assert.equal(r.status, STATUS_PROTOCOL_ERROR);
  assert.equal(r.protocolError, 'run-chain-cycle');
  kernel.wasm.air_render_session_free(r.handle);

  // next link out of range -> run-row-out-of-range
  tables = cloneTables(base.tables);
  tables.runs[12] = 9;
  r = runKernelTables(kernel, base.viewport, tables);
  assert.equal(r.status, STATUS_PROTOCOL_ERROR);
  assert.equal(r.protocolError, 'run-row-out-of-range');
  kernel.wasm.air_render_session_free(r.handle);
});

test('input ensure_capacity returns null for byte counts above the staging cap', async () => {
  const { wasm } = await kernelPromise;
  assert.equal(wasm.air_render_input_ensure_capacity(0xffffffff), 0);
  assert.equal(wasm.air_render_input_ensure_capacity((1 << 30) + 4), 0);
  const ok = wasm.air_render_input_ensure_capacity(4096);
  assert.notEqual(ok, 0);
  assert.equal(ok % 4, 0);
});
