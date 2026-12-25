import test from 'node:test';
import assert from 'node:assert/strict';

import { encodeStyleRecord } from '../../src/lk2/frame.mjs';
import {
  AUDIT_STATUS_OK,
  AUDIT_NODE_STRIDE,
  AUDIT_NODE_OFFSETS,
  AUDIT_OUTPUT_STRIDE,
  AUDIT_OUT_COLUMNS,
} from '../../kernel/session.mjs';
import { readOwnWasm } from './helpers.mjs';

function writeStyles(api, styles) {
  const records = styles.map(({ id, style }) => ({ id, bytes: encodeStyleRecord(style) }));
  let total = 4;
  for (const record of records) total += 8 + record.bytes.byteLength;
  assert.ok(api.audit_style_ensure_capacity(total) > 0);
  const ptr = api.audit_style_ptr();
  const buf = new Uint8Array(api.memory.buffer, ptr, total);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  dv.setUint32(0, records.length, true);
  let pos = 4;
  for (const record of records) {
    dv.setUint32(pos, record.id, true);
    dv.setUint32(pos + 4, record.bytes.byteLength, true);
    buf.set(record.bytes, pos + 8);
    pos += 8 + record.bytes.byteLength;
  }
}

function writeNodes(api, nodes) {
  const total = nodes.length * AUDIT_NODE_STRIDE;
  assert.ok(api.audit_input_ensure_capacity(total) > 0);
  const ptr = api.audit_input_ptr();
  const buf = new Uint8Array(api.memory.buffer, ptr, total);
  buf.fill(0);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  nodes.forEach((node, i) => {
    const base = i * AUDIT_NODE_STRIDE;
    dv.setUint32(base + AUDIT_NODE_OFFSETS.nodeId, node.id >>> 0, true);
    dv.setInt32(base + AUDIT_NODE_OFFSETS.parentLocal, node.parentLocal, true);
    dv.setUint32(base + AUDIT_NODE_OFFSETS.styleId, node.styleId >>> 0, true);
    dv.setUint32(base + AUDIT_NODE_OFFSETS.flags, 0, true);
    dv.setUint32(base + AUDIT_NODE_OFFSETS.order, node.order >>> 0, true);
    dv.setUint32(base + AUDIT_NODE_OFFSETS.colSpan, 1, true);
    dv.setUint32(base + AUDIT_NODE_OFFSETS.rowSpan, 1, true);
  });
}

function boxRows(api) {
  const count = api.audit_box_count();
  const stride = api.audit_output_stride();
  assert.equal(stride, AUDIT_OUTPUT_STRIDE);
  const out = new Float32Array(api.memory.buffer, api.audit_output_ptr(), count * stride);
  const rows = new Map();
  for (let i = 0; i < count; i += 1) {
    const base = i * stride;
    rows.set(out[base + AUDIT_OUT_COLUMNS.nodeId], {
      x: out[base + AUDIT_OUT_COLUMNS.x],
      y: out[base + AUDIT_OUT_COLUMNS.y],
      w: out[base + AUDIT_OUT_COLUMNS.w],
      h: out[base + AUDIT_OUT_COLUMNS.h],
    });
  }
  return rows;
}

async function runChildrenCase(api, sid, childCount, idOffset) {
  assert.equal(api.audit_session_new(sid, 100, 2000, 1), 0);
  assert.ok(api.audit_aux_ensure_capacity(1) > 0);
  writeStyles(api, [
    { id: 1, style: { display: 'block', width: '100px' } },
    { id: 2, style: { display: 'block', width: '100px', height: '10px' } },
  ]);
  const nodes = [{ id: 1, parentLocal: -1, styleId: 1, order: 0 }];
  const pairs = [];
  for (let i = 0; i < childCount; i += 1) {
    const id = idOffset + (((i * 13) + 5) % childCount);
    const order = ((i * 17) + 3) % 7;
    pairs.push({ id, order });
    nodes.push({ id, parentLocal: 0, styleId: 2, order });
  }
  writeNodes(api, nodes);
  const status = api.audit_step(sid, 0, nodes.length, 100, 2000);
  assert.equal(status, AUDIT_STATUS_OK, `FULL step status for ${childCount} children`);
  assert.equal(api.audit_box_count(), nodes.length);
  const rows = boxRows(api);
  const expected = pairs.slice().sort((a, b) => (a.order - b.order) || (a.id - b.id));
  expected.forEach((pair, rank) => {
    const row = rows.get(pair.id);
    assert.ok(row, `box row for node ${pair.id} present`);
    assert.equal(row.x, 0, `node ${pair.id} x`);
    assert.equal(row.y, rank * 10, `node ${pair.id} y expected sorted rank ${rank} (order=${pair.order})`);
    assert.equal(row.w, 100, `node ${pair.id} w`);
    assert.equal(row.h, 10, `node ${pair.id} h`);
  });
  api.audit_session_free(sid);
}

test('M337 local stable child sort: >32 children (merge path) and <=32 children (insertion path) keep (order,node_id) semantics', async () => {
  const { instance } = await WebAssembly.instantiate(readOwnWasm(), {});
  const api = instance.exports;
  // Duplicate order values and scrambled node_id vs record order: ties must
  // resolve by node_id ascending, not by input position.
  await runChildrenCase(api, 91301, 40, 100);
  await runChildrenCase(api, 91302, 7, 500);
  assert.equal(api.audit_session_count(), 0, 'all raw test sessions freed');
});

test('M337 FULL build error path still records awaiting_full and recovers on a valid FULL (store_failed_full helper)', async () => {
  const { instance } = await WebAssembly.instantiate(readOwnWasm(), {});
  const api = instance.exports;
  const sid = 91310;
  assert.equal(api.audit_session_new(sid, 100, 100, 1), 0);
  writeStyles(api, [{ id: 1, style: { display: 'block', width: '100px', height: '10px' } }]);
  // Duplicate node_id in FULL must fail with PROTOCOL_ERROR(2) and still store
  // the failed session with awaiting_full=true (Delta -> RESYNC(1)).
  writeNodes(api, [
    { id: 5, parentLocal: -1, styleId: 1, order: 0 },
    { id: 5, parentLocal: -1, styleId: 1, order: 1 },
  ]);
  assert.equal(api.audit_step(sid, 0, 2, 100, 100), 2);
  assert.equal(api.audit_box_count(), 0);
  assert.equal(api.audit_status(), 2);
  // The failed FULL still stored the partially built session (awaiting_full=true),
  // not a dropped/absent session: exists=1 and the first slot was kept.
  assert.equal(api.audit_session_exists(sid), 1);
  assert.equal(api.audit_debug_slot_len(sid), 1);
  // Any delta must return RESYNC while awaiting_full is set.
  writeNodes(api, [{ id: 5, parentLocal: -1, styleId: 1, order: 0 }]);
  assert.equal(api.audit_step(sid, 1, 1, 100, 100), 1);
  assert.equal(api.audit_status(), 1);
  // A valid FULL rebuilds and clears awaiting_full.
  writeNodes(api, [{ id: 5, parentLocal: -1, styleId: 1, order: 0 }]);
  assert.equal(api.audit_step(sid, 0, 1, 100, 100), 0);
  assert.equal(api.audit_box_count(), 1);
  const rows = boxRows(api);
  assert.equal(rows.get(5).h, 10);
  api.audit_session_free(sid);
});
