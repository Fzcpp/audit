import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BATCH_STRIDE_U32,
  GLYPH_STRIDE_U32,
  GRADIENT_STOP_STRIDE_U32,
  GRADIENT_STRIDE_U32,
  INSTANCE_STRIDE_FLOATS,
  ITEM_MATRIX_STRIDE_FLOATS,
  ITEM_STRIDE_FLOATS,
  NODE_STRIDE_U32,
  RUN_STRIDE_U32,
  STAGING_MAX_BYTES,
  SceneBuilder,
  STYLE_STRIDE_U32,
  TRANSFORM_FLAG_BAKED_SHIFT,
  TRANSFORM_FLAG_ORIGIN_PRESENT,
  TRANSFORM_OFF,
  TRANSFORM_STRIDE_U32,
  WASM_PATH,
  decodeItemMatrixRows,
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
  'air_render_grad_table_len',
  'air_render_grad_table_present',
  'air_render_grad_table_ptr',
  'air_render_grad_table_stop_count',
  'air_render_grad_table_used_texels',
  'air_render_grad_table_version',
  'air_render_grad_table_width',
  'air_render_gradient_stop_stride_u32',
  'air_render_gradient_stride_u32',
  'air_render_input_capacity_u32',
  'air_render_input_ensure_capacity',
  'air_render_instance_count',
  'air_render_instance_stride_floats',
  'air_render_instances_ptr',
  'air_render_item_count',
  'air_render_item_matrices_ptr',
  'air_render_item_matrix_stride_floats',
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
  'air_render_set_gradients',
  'air_render_set_styles',
  'air_render_set_text',
  'air_render_set_transforms',
  'air_render_set_tree',
  'air_render_set_viewport',
  'air_render_style_stride_u32',
  'air_render_transform_stride_u32',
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
    gradients: (tables.gradients ?? new Uint32Array(0)).slice(),
    gradientStops: (tables.gradientStops ?? new Uint32Array(0)).slice(),
    transforms: (tables.transforms ?? new Uint32Array(0)).slice(),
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

test('wasm module shape: unified core has 0 imports and exposes render surface and memory', async () => {
  const kernel = await kernelPromise;
  assert.equal(kernel.imports.length, 0, 'wasm must have zero imports');
  const functions = kernel.exports.filter((e) => e.kind === 'function').map((e) => e.name);
  for (const name of EXPECTED_FUNCTION_EXPORTS) {
    assert.ok(functions.includes(name), `unified core exports render function ${name}`);
  }
  assert.ok(kernel.exports.some((e) => e.kind === 'memory' && e.name === 'memory'));
  assert.equal(kernel.bytes[0], 0x00);
  assert.equal(kernel.bytes[1], 0x61);
  assert.equal(kernel.bytes[2], 0x73);
  assert.equal(kernel.bytes[3], 0x6d);
  assert.ok(kernel.bytes.length > 1024, `unexpected wasm size ${kernel.bytes.length}`);
  assert.ok(WASM_PATH.endsWith('audit_core.wasm'));
});

test('abi version and stride exports match helper contract constants', async () => {
  const { wasm } = await kernelPromise;
  assert.equal(wasm.air_render_abi_version(), 3);
  assert.equal(wasm.air_render_item_stride_floats(), ITEM_STRIDE_FLOATS);
  assert.equal(wasm.air_render_item_matrix_stride_floats(), ITEM_MATRIX_STRIDE_FLOATS);
  assert.equal(wasm.air_render_instance_stride_floats(), INSTANCE_STRIDE_FLOATS);
  assert.equal(wasm.air_render_batch_stride_u32(), BATCH_STRIDE_U32);
  assert.equal(wasm.air_render_node_stride_u32(), NODE_STRIDE_U32);
  assert.equal(wasm.air_render_style_stride_u32(), STYLE_STRIDE_U32);
  assert.equal(wasm.air_render_run_stride_u32(), RUN_STRIDE_U32);
  assert.equal(wasm.air_render_glyph_stride_u32(), GLYPH_STRIDE_U32);
  assert.equal(wasm.air_render_gradient_stride_u32(), GRADIENT_STRIDE_U32);
  assert.equal(wasm.air_render_gradient_stop_stride_u32(), GRADIENT_STOP_STRIDE_U32);
  assert.equal(wasm.air_render_transform_stride_u32(), TRANSFORM_STRIDE_U32);
  assert.equal(ITEM_STRIDE_FLOATS, 72);
  assert.equal(ITEM_MATRIX_STRIDE_FLOATS, 8);
  assert.equal(INSTANCE_STRIDE_FLOATS, 44);
  assert.equal(NODE_STRIDE_U32, 12);
  assert.equal(STYLE_STRIDE_U32, 128);
  assert.equal(GRADIENT_STRIDE_U32, 32);
  assert.equal(GRADIENT_STOP_STRIDE_U32, 8);
  assert.equal(TRANSFORM_STRIDE_U32, 20);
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
  assert.equal(wasm.air_render_set_gradients(h1, 0, 0, 0, 0), STATUS_INVALID_HANDLE);
  assert.equal(wasm.air_render_set_transforms(h1, 0, 0), STATUS_INVALID_HANDLE);
  assert.equal(wasm.air_render_build(h1), STATUS_INVALID_HANDLE);
  assert.equal(wasm.air_render_item_count(h1), 0);
  assert.equal(wasm.air_render_instance_count(h1), 0);
  assert.equal(wasm.air_render_batch_count(h1), 0);
  assert.equal(wasm.air_render_items_ptr(h1), 0);
  assert.equal(wasm.air_render_item_matrices_ptr(h1), 0);
  assert.equal(wasm.air_render_instances_ptr(h1), 0);
  assert.equal(wasm.air_render_batches_ptr(h1), 0);
  assert.equal(wasm.air_render_grad_table_present(h1), 0);
  assert.equal(wasm.air_render_grad_table_len(h1), 0);
  assert.equal(wasm.air_render_grad_table_ptr(h1), 0);
  assert.equal(wasm.air_render_grad_table_width(h1), 0);
  assert.equal(wasm.air_render_grad_table_stop_count(h1), 0);
  assert.equal(wasm.air_render_grad_table_used_texels(h1), 0);
  assert.equal(wasm.air_render_grad_table_version(h1), 0);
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
  assert.equal(ptr % 64, 0);
  assert.ok(wasm.air_render_input_capacity_u32() >= 128);
  assert.equal(wasm.air_render_input_capacity_u32() % 16, 0, 'slot capacity is 64-byte aligned in u32 words');
  assert.equal(wasm.air_render_set_styles(h, ptr + 1, STYLE_STRIDE_U32), STATUS_INVALID_ARGUMENT);
  assert.equal(wasm.air_render_set_text(h, 0, 15, 0, 0), STATUS_INVALID_ARGUMENT);
  assert.equal(wasm.air_render_set_text(h, 0, 0, 0, 19), STATUS_INVALID_ARGUMENT);
  assert.equal(wasm.air_render_set_gradients(h, 0, GRADIENT_STRIDE_U32 - 1, 0, 0), STATUS_INVALID_ARGUMENT);
  assert.equal(wasm.air_render_set_gradients(h, 0, 0, 0, GRADIENT_STOP_STRIDE_U32 - 1), STATUS_INVALID_ARGUMENT);
  assert.equal(wasm.air_render_set_gradients(h, 0, GRADIENT_STRIDE_U32, 0, 0), STATUS_INVALID_ARGUMENT);
  assert.equal(wasm.air_render_set_gradients(h, ptr, GRADIENT_STRIDE_U32, 0, 0), STATUS_OK);
  assert.equal(wasm.air_render_set_gradients(h, ptr + 1, GRADIENT_STRIDE_U32, 0, 0), STATUS_INVALID_ARGUMENT);
  assert.equal(wasm.air_render_set_gradients(h, ptr, GRADIENT_STRIDE_U32, ptr + 2, GRADIENT_STOP_STRIDE_U32), STATUS_INVALID_ARGUMENT);
  assert.equal(wasm.air_render_set_transforms(h, 0, TRANSFORM_STRIDE_U32 - 1), STATUS_INVALID_ARGUMENT);
  assert.equal(wasm.air_render_set_transforms(h, 0, TRANSFORM_STRIDE_U32), STATUS_INVALID_ARGUMENT);
  assert.equal(wasm.air_render_set_transforms(h, ptr + 1, TRANSFORM_STRIDE_U32), STATUS_INVALID_ARGUMENT);
  assert.equal(wasm.air_render_set_transforms(h, ptr, TRANSFORM_STRIDE_U32), STATUS_OK);
  assert.equal(wasm.air_render_set_transforms(h, 0, 0), STATUS_OK);
  // growing the staging buffer keeps it aligned and large enough
  const grown = wasm.air_render_input_ensure_capacity(4096 * 4);
  assert.notEqual(grown, 0);
  assert.equal(grown % 64, 0);
  assert.ok(wasm.air_render_input_capacity_u32() >= 4096);
  assert.equal(wasm.air_render_input_capacity_u32() % 16, 0);
  wasm.air_render_session_free(h);
});

test('protocol errors fail closed and report a stable protocol error code', async () => {
  const kernel = await kernelPromise;
  const base = basicScene();

  // schema rev outside the abi-v3 accepted set 0..3 (rev 4 fails closed;
  // rev 1..3 are valid unified-core StyleRecord v2 revisions)
  let tables = cloneTables(base.tables);
  tables.styles[styleRowOffset(tables, 0) + 0] = 4;
  let r = runKernelTables(kernel, base.viewport, tables);
  assert.equal(r.status, STATUS_PROTOCOL_ERROR);
  assert.equal(r.protocolError, 'style-record-invalid');
  assert.equal(r.itemCount, 0);
  assert.equal(r.instanceCount, 0);
  assert.equal(r.batchCount, 0);
  kernel.wasm.air_render_session_free(r.handle);

  // rev 1..3 are valid abi-v3 StyleRecord v2 revisions and build cleanly
  for (const rev of [1, 2, 3]) {
    tables = cloneTables(base.tables);
    tables.styles[styleRowOffset(tables, 0) + 0] = rev;
    r = runKernelTables(kernel, base.viewport, tables);
    assert.equal(r.status, STATUS_OK, `schema rev ${rev} accepted by unified core`);
    assert.equal(r.itemCount, 2);
    kernel.wasm.air_render_session_free(r.handle);
  }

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

  // M346 KG-vis: visibility hidden (word 87) is decoded; feature 15 is
  // retired. The hidden root's own box is suppressed; the text child has its
  // own visible row (word 87 = 0), so its glyph still paints.
  tables = cloneTables(base.tables);
  tables.styles[styleRowOffset(tables, 0) + 87] = 1;
  r = runKernelTables(kernel, base.viewport, tables);
  assert.equal(r.status, STATUS_OK);
  assert.equal(r.itemCount, 1);
  kernel.wasm.air_render_session_free(r.handle);

  // collapse (word 87 = 2) hides identically; hiding the text row too yields
  // an empty plan.
  tables = cloneTables(base.tables);
  tables.styles[styleRowOffset(tables, 0) + 87] = 2;
  tables.styles[styleRowOffset(tables, 1) + 87] = 2;
  r = runKernelTables(kernel, base.viewport, tables);
  assert.equal(r.status, STATUS_OK);
  assert.equal(r.itemCount, 0);
  kernel.wasm.air_render_session_free(r.handle);

  // unknown visibility enum (> 2) fails closed as unknown enum feature 14
  tables = cloneTables(base.tables);
  tables.styles[styleRowOffset(tables, 0) + 87] = 3;
  r = runKernelTables(kernel, base.viewport, tables);
  assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE);
  assert.equal(r.unsupportedFeature, 14);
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

  // corrupt style: schema rev 4 is outside the abi-v3 accepted set 0..3 ->
  // fail closed, outputs cleared, version unchanged
  const bad = cloneTables(tables);
  bad.styles[styleRowOffset(bad, 0) + 0] = 4;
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

test('input ensure_capacity returns null for byte counts above the 64 MiB staging cap', async () => {
  const { wasm } = await kernelPromise;
  const capBefore = wasm.air_render_input_capacity_u32();
  assert.equal(wasm.air_render_input_ensure_capacity(0xffffffff), 0);
  assert.equal(wasm.air_render_input_ensure_capacity(STAGING_MAX_BYTES + 4), 0);
  assert.equal(wasm.air_render_input_ensure_capacity(STAGING_MAX_BYTES + 1), 0);
  // The previous 1 GiB boundary is now well above the canonical 64 MiB cap.
  assert.equal(wasm.air_render_input_ensure_capacity(1 << 30), 0);
  assert.equal(wasm.air_render_input_capacity_u32(), capBefore, 'over-cap requests leave slot capacity unchanged');
  const ok = wasm.air_render_input_ensure_capacity(4096);
  assert.notEqual(ok, 0);
  assert.equal(ok % 64, 0);
  const capAfterSmall = wasm.air_render_input_capacity_u32();
  assert.ok(capAfterSmall >= 1024);
  assert.equal(capAfterSmall % 16, 0);
  // The canonical 64 MiB cap itself is accepted and reported in u32 words.
  const capPtr = wasm.air_render_input_ensure_capacity(STAGING_MAX_BYTES);
  assert.notEqual(capPtr, 0);
  assert.equal(capPtr % 64, 0);
  assert.equal(wasm.air_render_input_capacity_u32(), STAGING_MAX_BYTES / 4);
  // One byte above the cap returns null and keeps the full slot capacity.
  assert.equal(wasm.air_render_input_ensure_capacity(STAGING_MAX_BYTES + 1), 0);
  assert.equal(wasm.air_render_input_ensure_capacity(0xffffffff), 0);
  assert.equal(wasm.air_render_input_capacity_u32(), STAGING_MAX_BYTES / 4);
});

function gradientScene(gradient, styleExtra = {}) {
  const b = new SceneBuilder({ width: 100, height: 80 });
  const handle = b.addGradient(gradient);
  b.addElement({
    nodeId: 1,
    rect: [0, 0, 100, 80],
    style: { gradRef: handle, ...styleExtra },
  });
  const viewport = { width: 100, height: 80, dpr: 1, scrollX: 0, scrollY: 0 };
  return { viewport, tables: b.encode() };
}

const RED_BLUE_LINEAR = {
  type: 'linear',
  angle: 90,
  stops: [
    { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 },
    { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 },
  ],
};

test('gradient refs fail closed: missing table, out-of-range and malformed rows/stops', async () => {
  const kernel = await kernelPromise;

  // word 108 non-zero without any gradient rows -> feature 1 (back-compat)
  const base = basicScene();
  let tables = cloneTables(base.tables);
  tables.styles[styleRowOffset(tables, 0) + 108] = 1;
  let r = runKernelTables(kernel, base.viewport, tables);
  assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE);
  assert.equal(r.unsupportedFeature, 1);
  assert.equal(r.unsupportedNode, 1);
  assert.equal(r.itemCount, 0);
  assert.equal(r.gradTable.present, false);
  kernel.wasm.air_render_session_free(r.handle);

  // AUX_NONE sentinel (0xffffffff) behaves like 0: no gradient
  tables = cloneTables(base.tables);
  tables.styles[styleRowOffset(tables, 0) + 108] = 0xffffffff;
  r = runKernelTables(kernel, base.viewport, tables);
  assert.equal(r.status, STATUS_OK);
  assert.equal(r.itemCount, 2, 'root box + glyph paint; sentinel is not a gradient ref');
  assert.equal(r.gradTable.present, false);
  kernel.wasm.air_render_session_free(r.handle);

  const ok = gradientScene(RED_BLUE_LINEAR, { bgColor: [0.2, 0.2, 0.2, 1] });
  assert.equal(ok.tables.gradients.length, GRADIENT_STRIDE_U32);
  assert.equal(ok.tables.gradientStops.length, 2 * GRADIENT_STOP_STRIDE_U32);

  const expectProtocol = (mutated, code) => {
    const res = runKernelTables(kernel, ok.viewport, mutated);
    assert.equal(res.status, STATUS_PROTOCOL_ERROR, `expected protocol error ${code}`);
    assert.equal(res.protocolError, code);
    assert.equal(res.itemCount, 0);
    assert.equal(res.instanceCount, 0);
    assert.equal(res.batchCount, 0);
    assert.equal(res.gradTable.present, false);
    assert.equal(res.gradTable.len, 0);
    kernel.wasm.air_render_session_free(res.handle);
  };

  // ref out of range once a gradient table is supplied
  let t = cloneTables(ok.tables);
  t.styles[styleRowOffset(t, 0) + 108] = 2;
  expectProtocol(t, 'gradient-ref-out-of-range');

  // unknown kind
  t = cloneTables(ok.tables);
  t.gradients[0] = 2;
  expectProtocol(t, 'gradient-row-invalid');

  // unknown flags bits
  t = cloneTables(ok.tables);
  t.gradients[1] = 3;
  expectProtocol(t, 'gradient-row-invalid');

  // reserved words 11 and 28..31 must be zero
  t = cloneTables(ok.tables);
  t.gradients[11] = 1;
  expectProtocol(t, 'gradient-row-invalid');
  t = cloneTables(ok.tables);
  t.gradients[28] = 1;
  expectProtocol(t, 'gradient-row-invalid');

  // descriptor length above 64 bytes (inline field words 12..28)
  t = cloneTables(ok.tables);
  t.gradients[10] = 65;
  expectProtocol(t, 'gradient-row-invalid');

  // non-ASCII descriptor byte fails closed
  t = cloneTables(ok.tables);
  t.gradients[10] = 1;
  t.gradients[12] = 0x80;
  expectProtocol(t, 'gradient-descriptor-invalid');

  // stop range out of bounds (including u32 overflow start)
  t = cloneTables(ok.tables);
  t.gradients[8] = 1;
  t.gradients[9] = 2;
  expectProtocol(t, 'gradient-stop-range-out-of-bounds');
  t = cloneTables(ok.tables);
  t.gradients[8] = 0xffffffff;
  t.gradients[9] = 1;
  expectProtocol(t, 'gradient-stop-range-out-of-bounds');

  // stop row reserved word non-zero
  t = cloneTables(ok.tables);
  t.gradientStops[5] = 1;
  expectProtocol(t, 'gradient-stop-row-invalid');

  // zero stops: JS normalizeGradient returns null -> normal box path, no grad table
  t = cloneTables(ok.tables);
  t.gradients[9] = 0;
  r = runKernelTables(kernel, ok.viewport, t);
  assert.equal(r.status, STATUS_OK);
  assert.equal(r.itemCount, 1, 'background box paints instead of a gradient');
  assert.equal(r.gradTable.present, false);
  kernel.wasm.air_render_session_free(r.handle);

  // display:none prunes before gradient row validation (malformed row ignored)
  t = cloneTables(ok.tables);
  t.styles[styleRowOffset(t, 0) + 1] = 1;
  t.gradients[0] = 9;
  r = runKernelTables(kernel, ok.viewport, t);
  assert.equal(r.status, STATUS_OK);
  assert.equal(r.itemCount, 0);
  assert.equal(r.gradTable.present, false);
  kernel.wasm.air_render_session_free(r.handle);

  // shadow side ref (word 109) takes precedence over the gradient ref
  t = cloneTables(ok.tables);
  t.styles[styleRowOffset(t, 0) + 109] = 1;
  r = runKernelTables(kernel, ok.viewport, t);
  assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE);
  assert.equal(r.unsupportedFeature, 2);
  assert.equal(r.unsupportedNode, 1);
  kernel.wasm.air_render_session_free(r.handle);
});

test('gradient table output lifecycle: failures clear it, rebuilds restart at stopBase 0', async () => {
  const kernel = await kernelPromise;
  const { wasm } = kernel;
  const scene = gradientScene(RED_BLUE_LINEAR, { bgColor: [0.2, 0.2, 0.2, 1] });
  const h = wasm.air_render_session_new();
  assert.equal(wasm.air_render_set_viewport(h, 100, 80, 1, 0, 0), STATUS_OK);
  const { stageTables } = await import('./helpers.mjs');
  const push = (t, gradientRows, gradientStops) => {
    const [n, c] = stageTables(kernel, [t.nodes, t.children]);
    assert.equal(wasm.air_render_set_tree(h, n, t.nodes.length, c, t.children.length), STATUS_OK);
    const [s] = stageTables(kernel, [t.styles]);
    assert.equal(wasm.air_render_set_styles(h, s, t.styles.length), STATUS_OK);
    const [rn, gl] = stageTables(kernel, [t.runs, t.glyphs]);
    assert.equal(wasm.air_render_set_text(h, rn, t.runs.length, gl, t.glyphs.length), STATUS_OK);
    const [g, gs] = stageTables(kernel, [gradientRows, gradientStops]);
    assert.equal(wasm.air_render_set_gradients(h, g, gradientRows.length, gs, gradientStops.length), STATUS_OK);
  };
  push(scene.tables, scene.tables.gradients, scene.tables.gradientStops);
  assert.equal(wasm.air_render_build(h), STATUS_OK);
  assert.equal(wasm.air_render_item_count(h), 1, 'gradient replaces the background box');
  assert.equal(wasm.air_render_grad_table_present(h), 1);
  assert.equal(wasm.air_render_grad_table_width(h), 16);
  assert.equal(wasm.air_render_grad_table_stop_count(h), 2);
  assert.equal(wasm.air_render_grad_table_used_texels(h), 4);
  assert.equal(wasm.air_render_grad_table_version(h), 1);
  assert.equal(wasm.air_render_grad_table_len(h), 64);
  assert.equal(wasm.air_render_plan_version(h), 1);
  const firstData = new Float32Array(wasm.memory.buffer, wasm.air_render_grad_table_ptr(h), 64).slice();
  assert.deepEqual(Array.from(firstData.slice(0, 16)), [
    1, 0, 0, 1, 0, 0, 0, 0,
    0, 0, 1, 1, 1, 0, 0, 0,
  ]);

  // failing build clears the gradient table and keeps plan_version
  const bad = cloneTables(scene.tables);
  bad.styles[styleRowOffset(bad, 0) + 120] = 1;
  push(bad, scene.tables.gradients, scene.tables.gradientStops);
  assert.equal(wasm.air_render_build(h), STATUS_PROTOCOL_ERROR);
  assert.equal(wasm.air_render_grad_table_present(h), 0);
  assert.equal(wasm.air_render_grad_table_len(h), 0);
  assert.equal(wasm.air_render_grad_table_width(h), 0);
  assert.equal(wasm.air_render_grad_table_stop_count(h), 0);
  assert.equal(wasm.air_render_grad_table_used_texels(h), 0);
  assert.equal(wasm.air_render_grad_table_version(h), 0);
  assert.equal(wasm.air_render_plan_version(h), 1);

  // restore: table re-interns from stopBase 0, version increments
  push(scene.tables, scene.tables.gradients, scene.tables.gradientStops);
  assert.equal(wasm.air_render_build(h), STATUS_OK);
  assert.equal(wasm.air_render_grad_table_version(h), 1);
  assert.equal(wasm.air_render_plan_version(h), 2);
  const restored = new Float32Array(wasm.memory.buffer, wasm.air_render_grad_table_ptr(h), 64).slice();
  assert.deepEqual(Array.from(restored), Array.from(firstData));

  // swapping the gradient rows rebuilds the table from zero (no stale stops)
  const b2 = new SceneBuilder({ width: 100, height: 80 });
  const h2 = b2.addGradient({
    type: 'linear',
    angle: 45,
    stops: [
      { color: { r: 0.25, g: 0.5, b: 0.75, a: 1 }, position: 0 },
      { color: { r: 1, g: 1, b: 1, a: 1 }, position: 0.5 },
      { color: { r: 0, g: 0, b: 0, a: 1 }, position: 1 },
    ],
  });
  b2.addElement({ nodeId: 9, rect: [0, 0, 100, 80], style: { gradRef: h2 } });
  const scene2 = b2.encode();
  push(scene2, scene2.gradients, scene2.gradientStops);
  assert.equal(wasm.air_render_build(h), STATUS_OK);
  assert.equal(wasm.air_render_grad_table_stop_count(h), 3);
  assert.equal(wasm.air_render_grad_table_used_texels(h), 6);
  const swapped = new Float32Array(wasm.memory.buffer, wasm.air_render_grad_table_ptr(h), 64).slice();
  assert.deepEqual(Array.from(swapped.slice(0, 8)), [0.25, 0.5, 0.75, 1, 0, 0, 0, 0]);
  assert.deepEqual(Array.from(swapped.slice(24, 64)), new Array(40).fill(0), 'old 2-stop payload is gone');

  // clearing the gradient table makes the ref fail closed again
  push(scene.tables, new Uint32Array(0), new Uint32Array(0));
  assert.equal(wasm.air_render_build(h), STATUS_UNSUPPORTED_FEATURE);
  assert.equal(wasm.air_render_unsupported_feature(h), 1);
  assert.equal(wasm.air_render_grad_table_present(h), 0);
  wasm.air_render_session_free(h);
});

test('text-node own style row gradient ref is ignored; other side refs still fail closed', async () => {
  const kernel = await kernelPromise;
  const base = basicScene();
  const gradScene = gradientScene(RED_BLUE_LINEAR);
  const gradRows = gradScene.tables.gradients;
  const gradStops = gradScene.tables.gradientStops;

  // text node own style row carries word 108 -> glyphs still paint, no grad table
  let tables = cloneTables(base.tables);
  tables.gradients = gradRows.slice();
  tables.gradientStops = gradStops.slice();
  tables.styles[styleRowOffset(tables, 1) + 108] = 1;
  let r = runKernelTables(kernel, base.viewport, tables);
  assert.equal(r.status, STATUS_OK);
  assert.equal(r.itemCount, 2, 'root box + glyph');
  assert.equal(r.gradTable.present, false);
  kernel.wasm.air_render_session_free(r.handle);

  // control: word 109 on the text node still fails closed with feature 2
  tables = cloneTables(base.tables);
  tables.styles[styleRowOffset(tables, 1) + 109] = 1;
  r = runKernelTables(kernel, base.viewport, tables);
  assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE);
  assert.equal(r.unsupportedFeature, 2);
  assert.equal(r.unsupportedNode, 2);
  kernel.wasm.air_render_session_free(r.handle);
});

function transformScene(spec = {}, styleExtra = {}) {
  const b = new SceneBuilder({ width: 100, height: 80 });
  const handle = b.addTransform(spec);
  b.addElement({
    nodeId: 1,
    rect: [0, 0, 100, 80],
    style: { bgColor: [0.2, 0.2, 0.2, 1], transformRef: handle, ...styleExtra },
  });
  const viewport = { width: 100, height: 80, dpr: 1, scrollX: 0, scrollY: 0 };
  return { viewport, tables: b.encode() };
}

test('transform refs fail closed: missing table, out-of-range and malformed rows', async () => {
  const kernel = await kernelPromise;

  // word 110 non-zero without any transform rows -> feature 3 (pre-slice behavior)
  const base = basicScene();
  let tables = cloneTables(base.tables);
  tables.styles[styleRowOffset(tables, 0) + 110] = 1;
  let r = runKernelTables(kernel, base.viewport, tables);
  assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE);
  assert.equal(r.unsupportedFeature, 3);
  assert.equal(r.unsupportedNode, 1);
  assert.equal(r.itemCount, 0);
  assert.equal(r.instanceCount, 0);
  assert.equal(r.batchCount, 0);
  kernel.wasm.air_render_session_free(r.handle);

  // AUX_NONE sentinel (0xffffffff) behaves like 0: no transform
  tables = cloneTables(base.tables);
  tables.styles[styleRowOffset(tables, 0) + 110] = 0xffffffff;
  r = runKernelTables(kernel, base.viewport, tables);
  assert.equal(r.status, STATUS_OK);
  assert.equal(r.itemCount, 2, 'root box + glyph paint; sentinel is not a transform ref');
  assert.deepEqual(decodeItemMatrixRows(r.itemMatrices), [
    { matrix: [1, 0, 0, 1, 0, 0], origin: [0, 0] },
    { matrix: [1, 0, 0, 1, 0, 0], origin: [0, 0] },
  ]);
  kernel.wasm.air_render_session_free(r.handle);

  const ok = transformScene({
    matrix: [2, 0, 0, 3, 5, 6],
    origin: { x: 'center', y: 'center' },
  });
  assert.equal(ok.tables.transforms.length, TRANSFORM_STRIDE_U32);
  r = runKernelTables(kernel, ok.viewport, ok.tables);
  assert.equal(r.status, STATUS_OK);
  assert.equal(r.itemCount, 1);
  assert.deepEqual(decodeItemMatrixRows(r.itemMatrices), [
    { matrix: [2, 0, 0, 3, 5, 6], origin: [50, 40] },
  ]);
  // packed instance aMatLoc1 / aMatLoc2 mirror the item matrix table
  assert.deepEqual(Array.from(r.instances.slice(4, 12)), [2, 0, 0, 3, 5, 6, 50, 40]);
  kernel.wasm.air_render_session_free(r.handle);

  const expectProtocol = (mutated, code) => {
    const res = runKernelTables(kernel, ok.viewport, mutated);
    assert.equal(res.status, STATUS_PROTOCOL_ERROR, `expected protocol error ${code}`);
    assert.equal(res.protocolError, code);
    assert.equal(res.itemCount, 0);
    assert.equal(res.instanceCount, 0);
    assert.equal(res.batchCount, 0);
    kernel.wasm.air_render_session_free(res.handle);
  };

  // ref out of range once transform rows are supplied
  let t = cloneTables(ok.tables);
  t.styles[styleRowOffset(t, 0) + 110] = 2;
  expectProtocol(t, 'transform-ref-out-of-range');

  // non-finite matrix entry
  t = cloneTables(ok.tables);
  t.transforms[TRANSFORM_OFF.MATRIX] = 0x7fc00000;
  expectProtocol(t, 'transform-row-invalid');

  // unknown flags bit
  t = cloneTables(ok.tables);
  t.transforms[TRANSFORM_OFF.FLAGS] |= 4;
  expectProtocol(t, 'transform-row-invalid');

  // reserved words 17..19 must be zero
  t = cloneTables(ok.tables);
  t.transforms[17] = 1;
  expectProtocol(t, 'transform-row-invalid');

  // unknown origin axis unit
  t = cloneTables(ok.tables);
  t.transforms[TRANSFORM_OFF.ORIGIN_X_UNIT] = 7;
  expectProtocol(t, 'transform-origin-invalid');

  // origin words must be zero when the origin flag is off
  t = cloneTables(ok.tables);
  t.transforms[TRANSFORM_OFF.FLAGS] = 0;
  t.transforms[TRANSFORM_OFF.ORIGIN_X_UNIT] = 1;
  expectProtocol(t, 'transform-row-invalid');

  // baked shift words must be zero when the baked-shift flag is off
  t = cloneTables(ok.tables);
  t.transforms[TRANSFORM_OFF.FLAGS] &= ~TRANSFORM_FLAG_BAKED_SHIFT;
  t.transforms[TRANSFORM_OFF.BAKED_X] = 1;
  expectProtocol(t, 'transform-row-invalid');

  // baked-shift flag on a non-translation matrix is inconsistent
  t = cloneTables(ok.tables);
  t.transforms[TRANSFORM_OFF.MATRIX] = 2;
  t.transforms[TRANSFORM_OFF.FLAGS] |= TRANSFORM_FLAG_BAKED_SHIFT;
  expectProtocol(t, 'transform-baked-shift-not-translation');

  // non-finite baked shift
  t = cloneTables(ok.tables);
  t.transforms[TRANSFORM_OFF.MATRIX] = 1;
  t.transforms[TRANSFORM_OFF.MATRIX + 1] = 0;
  t.transforms[TRANSFORM_OFF.MATRIX + 2] = 0;
  t.transforms[TRANSFORM_OFF.MATRIX + 3] = 1;
  t.transforms[TRANSFORM_OFF.FLAGS] |= TRANSFORM_FLAG_BAKED_SHIFT;
  t.transforms[TRANSFORM_OFF.BAKED_X] = 0x7fc00000;
  expectProtocol(t, 'transform-row-invalid');

  // display:none prunes before transform row validation (malformed row ignored)
  t = cloneTables(ok.tables);
  t.styles[styleRowOffset(t, 0) + 1] = 1;
  t.transforms[TRANSFORM_OFF.MATRIX] = 0x7fc00000;
  r = runKernelTables(kernel, ok.viewport, t);
  assert.equal(r.status, STATUS_OK);
  assert.equal(r.itemCount, 0);
  kernel.wasm.air_render_session_free(r.handle);

  // another unsupported side ref (word 111) still wins with feature 4
  t = cloneTables(ok.tables);
  t.styles[styleRowOffset(t, 0) + 111] = 1;
  r = runKernelTables(kernel, ok.viewport, t);
  assert.equal(r.status, STATUS_UNSUPPORTED_FEATURE);
  assert.equal(r.unsupportedFeature, 4);
  assert.equal(r.unsupportedNode, 1);
  kernel.wasm.air_render_session_free(r.handle);
});

test('text-node own style row transform ref is ignored; glyph matrix stays identity', async () => {
  const kernel = await kernelPromise;
  const base = basicScene();
  const tScene = transformScene({ matrix: [2, 0, 0, 3, 5, 6], origin: { x: 'center', y: 'center' } });
  const tables = cloneTables(base.tables);
  tables.transforms = tScene.tables.transforms.slice();
  tables.styles[styleRowOffset(tables, 1) + 110] = 1;
  const r = runKernelTables(kernel, base.viewport, tables);
  assert.equal(r.status, STATUS_OK);
  assert.equal(r.itemCount, 2, 'root box + glyph; text-node transform ref ignored');
  assert.deepEqual(decodeItemMatrixRows(r.itemMatrices), [
    { matrix: [1, 0, 0, 1, 0, 0], origin: [0, 0] },
    { matrix: [1, 0, 0, 1, 0, 0], origin: [0, 0] },
  ]);
  assert.deepEqual(Array.from(r.instances.slice(4, 12)), [1, 0, 0, 1, 0, 0, 0, 0]);
  assert.deepEqual(Array.from(r.instances.slice(44 + 4, 44 + 12)), [1, 0, 0, 1, 0, 0, 0, 0]);
  kernel.wasm.air_render_session_free(r.handle);
});

test('item matrix table lifecycle: failures clear it, rebuilds reflect new transforms deterministically', async () => {
  const kernel = await kernelPromise;
  const { wasm } = kernel;
  const scene = transformScene({ matrix: [2, 0, 0, 3, 5, 6], origin: { x: 'center', y: 'center' } });
  const h = wasm.air_render_session_new();
  assert.equal(wasm.air_render_set_viewport(h, 100, 80, 1, 0, 0), STATUS_OK);
  const { stageTables } = await import('./helpers.mjs');
  const push = (t) => {
    const [n, c] = stageTables(kernel, [t.nodes, t.children]);
    assert.equal(wasm.air_render_set_tree(h, n, t.nodes.length, c, t.children.length), STATUS_OK);
    const [s] = stageTables(kernel, [t.styles]);
    assert.equal(wasm.air_render_set_styles(h, s, t.styles.length), STATUS_OK);
    const [rn, gl] = stageTables(kernel, [t.runs, t.glyphs]);
    assert.equal(wasm.air_render_set_text(h, rn, t.runs.length, gl, t.glyphs.length), STATUS_OK);
    const [g, gs] = stageTables(kernel, [t.gradients, t.gradientStops]);
    assert.equal(wasm.air_render_set_gradients(h, g, t.gradients.length, gs, t.gradientStops.length), STATUS_OK);
    const [tr] = stageTables(kernel, [t.transforms]);
    assert.equal(wasm.air_render_set_transforms(h, tr, t.transforms.length), STATUS_OK);
  };
  const readMatrices = () => {
    const count = wasm.air_render_item_count(h);
    if (count === 0) return [];
    const ptr = wasm.air_render_item_matrices_ptr(h);
    return Array.from(new Float32Array(wasm.memory.buffer, ptr, count * ITEM_MATRIX_STRIDE_FLOATS));
  };

  push(scene.tables);
  assert.equal(wasm.air_render_build(h), STATUS_OK);
  assert.equal(wasm.air_render_item_count(h), 1);
  assert.deepEqual(readMatrices(), [2, 0, 0, 3, 5, 6, 50, 40]);
  assert.equal(wasm.air_render_plan_version(h), 1);

  // failing build clears item matrices (gate on item_count) and keeps version
  const bad = cloneTables(scene.tables);
  bad.transforms[TRANSFORM_OFF.MATRIX] = 0x7fc00000;
  push(bad);
  assert.equal(wasm.air_render_build(h), STATUS_PROTOCOL_ERROR);
  assert.equal(wasm.air_render_item_count(h), 0);
  assert.equal(readMatrices().length, 0);
  assert.equal(wasm.air_render_plan_version(h), 1);

  // restore -> rebuilds same matrix table, version increments
  push(scene.tables);
  assert.equal(wasm.air_render_build(h), STATUS_OK);
  assert.deepEqual(readMatrices(), [2, 0, 0, 3, 5, 6, 50, 40]);
  assert.equal(wasm.air_render_plan_version(h), 2);

  // swapping the transform row rebuilds the table from the new matrix (no stale slots)
  const scene2 = transformScene({ matrix: [1, 0, 0.5, 1, -3, 3.5], origin: { x: 10, y: '25%' } });
  push(scene2.tables);
  assert.equal(wasm.air_render_build(h), STATUS_OK);
  assert.deepEqual(readMatrices(), [1, 0, 0.5, 1, -3, 3.5, 10, 20]);

  // clearing the transform table makes the ref fail closed again (feature 3)
  const cleared = cloneTables(scene2.tables);
  cleared.transforms = new Uint32Array(0);
  push(cleared);
  assert.equal(wasm.air_render_build(h), STATUS_UNSUPPORTED_FEATURE);
  assert.equal(wasm.air_render_unsupported_feature(h), 3);
  assert.equal(wasm.air_render_item_count(h), 0);
  wasm.air_render_session_free(h);

  // deterministic across sessions for identical input
  const run1 = runKernelTables(kernel, scene2.viewport, scene2.tables);
  const run2 = runKernelTables(kernel, scene2.viewport, scene2.tables);
  assert.equal(run1.status, STATUS_OK);
  assert.deepEqual(Array.from(run1.itemMatrices), Array.from(run2.itemMatrices));
  kernel.wasm.air_render_session_free(run1.handle);
  kernel.wasm.air_render_session_free(run2.handle);
});
