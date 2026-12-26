// M363 contract tests: audit_abi cold-outlining + local sort round.
// Expectations were captured against the base artifact (M355, sha256
// 26c4d4be...20ac, 530,643 B) before the M363 changes; this file passes on
// both the base and the M363 wasm.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { encodeStyleRecord } from '../../src/lk2/frame.mjs';
import {
  AUDIT_STATUS_OK,
  AUDIT_STATUS_PROTOCOL_ERROR,
  AUDIT_NODE_STRIDE,
  AUDIT_NODE_OFFSETS,
  AUDIT_NODE_FLAGS,
  AUDIT_OUTPUT_STRIDE,
  AUDIT_OUT_COLUMNS,
} from '../../kernel/session.mjs';
import {
  readOwnWasm,
} from './helpers.mjs';
import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import {
  createFullSceneBundle,
  buildDeckShellInstances,
  buildDeckCardInstances,
  buildHudInstances,
} from '../../prototypes/mountir/presets.mjs';

function writeStyleRecords(api, records) {
  const recs = records.map((r) => ({
    id: r.id,
    bytes: r.bytes ?? encodeStyleRecord(r.style ?? {}),
  }));
  let total = 4;
  for (const rec of recs) total += 8 + rec.bytes.byteLength;
  assert.ok(api.audit_style_ensure_capacity(total) > 0);
  const ptr = api.audit_style_ptr();
  const buf = new Uint8Array(api.memory.buffer, ptr, total);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  dv.setUint32(0, recs.length, true);
  let pos = 4;
  for (const rec of recs) {
    dv.setUint32(pos, rec.id, true);
    dv.setUint32(pos + 4, rec.bytes.byteLength, true);
    buf.set(rec.bytes, pos + 8);
    pos += 8 + rec.bytes.byteLength;
  }
}

function writeAux(api, bytes) {
  assert.ok(api.audit_aux_ensure_capacity(Math.max(64, bytes.byteLength)) > 0);
  const ptr = api.audit_aux_ptr();
  const buf = new Uint8Array(api.memory.buffer, ptr, Math.max(64, bytes.byteLength));
  buf.fill(0);
  buf.set(bytes);
}

function writeNodes(api, nodes) {
  const total = Math.max(64, nodes.length * AUDIT_NODE_STRIDE);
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
    dv.setUint32(base + AUDIT_NODE_OFFSETS.flags, (node.flags ?? 0) >>> 0, true);
    dv.setUint32(base + AUDIT_NODE_OFFSETS.order, (node.order ?? 0) >>> 0, true);
    dv.setUint32(base + AUDIT_NODE_OFFSETS.textIndex, (node.textIndex ?? 0) >>> 0, true);
    dv.setUint32(base + AUDIT_NODE_OFFSETS.auxOffset, (node.auxOffset ?? 0) >>> 0, true);
    dv.setUint32(base + AUDIT_NODE_OFFSETS.firstStyleId, (node.firstStyleId ?? 0) >>> 0, true);
    dv.setUint32(base + AUDIT_NODE_OFFSETS.colSpan, 1, true);
    dv.setUint32(base + AUDIT_NODE_OFFSETS.rowSpan, 1, true);
  });
}

function boxRowsOrdered(api) {
  const count = api.audit_box_count();
  const stride = api.audit_output_stride();
  assert.equal(stride, AUDIT_OUTPUT_STRIDE);
  const out = new Float32Array(api.memory.buffer, api.audit_output_ptr(), count * stride);
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    const base = i * stride;
    rows.push({
      nodeId: out[base + AUDIT_OUT_COLUMNS.nodeId],
      x: out[base + AUDIT_OUT_COLUMNS.x],
      y: out[base + AUDIT_OUT_COLUMNS.y],
      w: out[base + AUDIT_OUT_COLUMNS.w],
      h: out[base + AUDIT_OUT_COLUMNS.h],
    });
  }
  return rows;
}

function boxMap(rows) {
  const map = new Map();
  for (const row of rows) map.set(row.nodeId, row);
  return map;
}

function fontMetricsBytes() {
  const buf = new ArrayBuffer(12 + 5 + 8 + 5 + 5);
  const dv = new DataView(buf);
  let pos = 0;
  const f32 = (v) => { dv.setFloat32(pos, v, true); pos += 4; };
  const flag = (b) => { dv.setUint8(pos, b); pos += 1; };
  f32(14); f32(4); f32(14);
  flag(1); f32(20);
  f32(14); f32(20);
  flag(1); f32(20);
  flag(1); f32(14);
  return new Uint8Array(buf, 0, pos);
}

const BLOCK_STYLES = [
  { id: 1, style: { display: 'block', width: '100px' } },
  { id: 2, style: { display: 'block', width: '100px', height: '10px' } },
];

test('M363 multi-child sort boundaries (2/32/33/64 children) keep stable (order,node_id) order and output row order', async () => {
  const { instance } = await WebAssembly.instantiate(readOwnWasm(), {});
  const api = instance.exports;
  writeAux(api, new Uint8Array(0));
  // Hard-coded base expectation: ties by order resolve by node_id ascending.
  {
    const sid = 92001;
    assert.equal(api.audit_session_new(sid, 100, 1000, 1), 0);
    writeStyleRecords(api, BLOCK_STYLES);
    const children = [
      { id: 30, order: 2 }, { id: 10, order: 1 }, { id: 20, order: 2 },
      { id: 40, order: 0 }, { id: 50, order: 1 }, { id: 60, order: 2 },
    ];
    writeNodes(api, [
      { id: 1, parentLocal: -1, styleId: 1, order: 0, flags: AUDIT_NODE_FLAGS.HAS_TEXT },
      ...children.map((c) => ({ id: c.id, parentLocal: 0, styleId: 2, order: c.order, flags: AUDIT_NODE_FLAGS.HAS_TEXT })),
    ]);
    assert.equal(api.audit_step(sid, 0, children.length + 1, 100, 1000), AUDIT_STATUS_OK);
    const rows = boxRowsOrdered(api);
    assert.deepEqual(rows.map((r) => r.nodeId), [1, 30, 10, 20, 40, 50, 60], 'output rows follow live slot order');
    const map = boxMap(rows);
    const expectedOrder = [40, 10, 50, 20, 30, 60];
    expectedOrder.forEach((id, rank) => {
      assert.equal(map.get(id).y, rank * 10, `hard-coded rank for node ${id}`);
      assert.equal(map.get(id).h, 10);
    });
    api.audit_session_free(sid);
  }
  for (const [index, childCount] of [2, 32, 33, 64].entries()) {
    const sid = 92010 + index;
    assert.equal(api.audit_session_new(sid, 100, 2000, 1), 0);
    writeStyleRecords(api, BLOCK_STYLES);
    const pairs = [];
    const nodes = [{ id: 1, parentLocal: -1, styleId: 1, order: 0, flags: AUDIT_NODE_FLAGS.HAS_TEXT }];
    for (let i = 0; i < childCount; i += 1) {
      const id = 1000 + (((i * 29) + 11) % childCount);
      const order = ((i * 17) + 5) % 5;
      pairs.push({ id, order });
      nodes.push({ id, parentLocal: 0, styleId: 2, order, flags: AUDIT_NODE_FLAGS.HAS_TEXT });
    }
    writeNodes(api, nodes);
    assert.equal(api.audit_step(sid, 0, nodes.length, 100, 2000), AUDIT_STATUS_OK, `FULL status for ${childCount} children`);
    assert.equal(api.audit_box_count(), nodes.length);
    const map = boxMap(boxRowsOrdered(api));
    const expected = pairs.slice().sort((a, b) => (a.order - b.order) || (a.id - b.id));
    expected.forEach((pair, rank) => {
      assert.equal(map.get(pair.id).y, rank * 10, `children=${childCount} node=${pair.id} rank=${rank}`);
      assert.equal(map.get(pair.id).h, 10);
    });
    api.audit_session_free(sid);
  }
  assert.equal(api.audit_session_count(), 0, 'all raw test sessions freed');
});

test('M363 multi-root FULL (7/33/64 roots incl. cold sorted-roots path) keeps base box shape and record-order rows', async () => {
  const { instance } = await WebAssembly.instantiate(readOwnWasm(), {});
  const api = instance.exports;
  writeAux(api, new Uint8Array(0));
  for (const [index, rootCount] of [4, 7, 33, 64].entries()) {
    const sid = 92110 + index;
    assert.equal(api.audit_session_new(sid, 100, 4000, 1), 0);
    writeStyleRecords(api, BLOCK_STYLES);
    const roots = [];
    for (let i = 0; i < rootCount; i += 1) {
      const id = 200 + (((i * 13) + 3) % rootCount);
      const order = ((i * 13) + 1) % 5;
      roots.push({ id, order });
    }
    writeNodes(api, roots.map((r) => ({
      id: r.id, parentLocal: -1, styleId: 2, order: r.order, flags: AUDIT_NODE_FLAGS.HAS_TEXT,
    })));
    assert.equal(api.audit_step(sid, 0, roots.length, 100, 4000), AUDIT_STATUS_OK, `FULL status for ${rootCount} roots`);
    assert.equal(api.audit_box_count(), rootCount);
    const rows = boxRowsOrdered(api);
    // Base layout places every root at y=0 (escaping_top 0) and writes rows in
    // live-slot (record) order; root sort order itself is asserted in the Rust
    // tree-level sort tests.
    assert.deepEqual(rows.map((r) => r.nodeId), roots.map((r) => r.id), `root rows keep record order at n=${rootCount}`);
    for (const row of rows) {
      assert.equal(row.x, 0);
      assert.equal(row.y, 0);
      assert.equal(row.w, 100);
      assert.equal(row.h, 10);
    }
    api.audit_session_free(sid);
  }
  assert.equal(api.audit_session_count(), 0, 'all raw test sessions freed');
});

test('M363 FULL parent-chain validation rejects self/range/cycle parents and a valid FULL recovers', async () => {
  const { instance } = await WebAssembly.instantiate(readOwnWasm(), {});
  const api = instance.exports;
  writeAux(api, new Uint8Array(0));
  const sid = 92201;
  assert.equal(api.audit_session_new(sid, 100, 100, 1), 0);
  writeStyleRecords(api, BLOCK_STYLES);
  const T = AUDIT_NODE_FLAGS.HAS_TEXT;
  const badCases = [
    ['self parent', [
      { id: 1, parentLocal: -1, styleId: 2, order: 0, flags: T },
      { id: 2, parentLocal: 1, styleId: 2, order: 0, flags: T },
    ]],
    ['unreachable 2-cycle', [
      { id: 1, parentLocal: -1, styleId: 1, order: 0, flags: T },
      { id: 2, parentLocal: 2, styleId: 2, order: 0, flags: T },
      { id: 3, parentLocal: 1, styleId: 2, order: 1, flags: T },
      { id: 4, parentLocal: 0, styleId: 2, order: 0, flags: T },
    ]],
    ['parent out of range', [
      { id: 1, parentLocal: -1, styleId: 1, order: 0, flags: T },
      { id: 2, parentLocal: 5, styleId: 2, order: 0, flags: T },
    ]],
    ['parent below -1', [
      { id: 1, parentLocal: -1, styleId: 1, order: 0, flags: T },
      { id: 2, parentLocal: -2, styleId: 2, order: 0, flags: T },
    ]],
  ];
  for (const [label, nodes] of badCases) {
    writeNodes(api, nodes);
    assert.equal(api.audit_step(sid, 0, nodes.length, 100, 100), AUDIT_STATUS_PROTOCOL_ERROR, `${label} must be PROTOCOL_ERROR(2)`);
    assert.equal(api.audit_box_count(), 0, `${label} must leave boxCount 0`);
  }
  const goodNodes = [
    { id: 1, parentLocal: -1, styleId: 1, order: 0, flags: T },
    { id: 2, parentLocal: 0, styleId: 2, order: 2, flags: T },
    { id: 3, parentLocal: 0, styleId: 2, order: 0, flags: T },
    { id: 4, parentLocal: 0, styleId: 2, order: 1, flags: T },
  ];
  writeNodes(api, goodNodes);
  assert.equal(api.audit_step(sid, 0, goodNodes.length, 100, 100), AUDIT_STATUS_OK, 'valid FULL must recover after rejected FULLs');
  assert.equal(api.audit_box_count(), goodNodes.length);
  const map = boxMap(boxRowsOrdered(api));
  assert.equal(map.get(3).y, 0);
  assert.equal(map.get(4).y, 10);
  assert.equal(map.get(2).y, 20);
  api.audit_session_free(sid);
  assert.equal(api.audit_session_count(), 0, 'all raw test sessions freed');
});

test('M363 style wire cold paths: extras, null/number/bool values, duplicate style id contract', async () => {
  const { instance } = await WebAssembly.instantiate(readOwnWasm(), {});
  const api = instance.exports;
  writeAux(api, new Uint8Array(0));
  // Extras + all tagged value types go through decode_style_extras / slow value decoder.
  {
    const sid = 92301;
    assert.equal(api.audit_session_new(sid, 200, 100, 1), 0);
    writeStyleRecords(api, [
      { id: 1, style: { display: 'block', width: '100px', height: '20px', eNull: null, eNum: 2.5, eBool: true } },
    ]);
    writeNodes(api, [{ id: 7, parentLocal: -1, styleId: 1, order: 0, flags: AUDIT_NODE_FLAGS.HAS_TEXT }]);
    assert.equal(api.audit_step(sid, 0, 1, 200, 100), AUDIT_STATUS_OK);
    const rows = boxRowsOrdered(api);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].w, 100);
    assert.equal(rows[0].h, 20);
    api.audit_session_free(sid);
  }
  {
    // Known fields carrying null/number/bool values exercise the same slow arms.
    const sid = 92302;
    assert.equal(api.audit_session_new(sid, 200, 100, 1), 0);
    writeStyleRecords(api, [
      { id: 1, style: { display: 'block', width: 42, height: null, flexGrow: 2, opacity: false } },
    ]);
    writeNodes(api, [{ id: 7, parentLocal: -1, styleId: 1, order: 0, flags: AUDIT_NODE_FLAGS.HAS_TEXT }]);
    assert.equal(api.audit_step(sid, 0, 1, 200, 100), AUDIT_STATUS_OK);
    assert.equal(api.audit_box_count(), 1);
    api.audit_session_free(sid);
  }
  {
    // Duplicate style id with identical bytes is accepted (cold duplicate check Ok branch).
    const sid = 92303;
    assert.equal(api.audit_session_new(sid, 200, 100, 1), 0);
    const bytes = encodeStyleRecord({ display: 'block', width: '100px', height: '20px' });
    writeStyleRecords(api, [{ id: 1, bytes }, { id: 1, bytes }]);
    writeNodes(api, [{ id: 7, parentLocal: -1, styleId: 1, order: 0, flags: AUDIT_NODE_FLAGS.HAS_TEXT }]);
    assert.equal(api.audit_step(sid, 0, 1, 200, 100), AUDIT_STATUS_OK);
    const rows = boxRowsOrdered(api);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].w, 100);
    assert.equal(rows[0].h, 20);
    api.audit_session_free(sid);
  }
  {
    // Duplicate style id with different bytes is PROTOCOL_ERROR.
    const sid = 92304;
    assert.equal(api.audit_session_new(sid, 200, 100, 1), 0);
    const bytesA = encodeStyleRecord({ display: 'block', width: '100px', height: '20px' });
    const bytesB = encodeStyleRecord({ display: 'block', width: '50px', height: '20px' });
    writeStyleRecords(api, [{ id: 1, bytes: bytesA }, { id: 1, bytes: bytesB }]);
    writeNodes(api, [{ id: 7, parentLocal: -1, styleId: 1, order: 0, flags: AUDIT_NODE_FLAGS.HAS_TEXT }]);
    assert.equal(api.audit_step(sid, 0, 1, 200, 100), AUDIT_STATUS_PROTOCOL_ERROR);
    assert.equal(api.audit_box_count(), 0);
    api.audit_session_free(sid);
  }
  assert.equal(api.audit_session_count(), 0, 'all raw test sessions freed');
});

test('M363 FULL cold default-text, FIRST_LINE and DELTA insert reuse contracts match base', async () => {
  const { instance } = await WebAssembly.instantiate(readOwnWasm(), {});
  const api = instance.exports;
  const T = AUDIT_NODE_FLAGS.HAS_TEXT;
  // flags=0 (no HAS_TEXT) takes the cold default TextBundle allocation path.
  {
    const sid = 92401;
    assert.equal(api.audit_session_new(sid, 100, 100, 1), 0);
    writeAux(api, new Uint8Array(0));
    writeStyleRecords(api, BLOCK_STYLES);
    writeNodes(api, [
      { id: 1, parentLocal: -1, styleId: 1, order: 0, flags: 0 },
      { id: 2, parentLocal: 0, styleId: 2, order: 0, flags: 0 },
    ]);
    assert.equal(api.audit_step(sid, 0, 2, 100, 100), AUDIT_STATUS_OK);
    assert.equal(api.audit_box_count(), 2);
    api.audit_session_free(sid);
  }
  // FIRST_LINE | HAS_FIRST_FONT_METRICS executes assign_full_first_line_cold.
  {
    const sid = 92402;
    assert.equal(api.audit_session_new(sid, 100, 100, 1), 0);
    writeAux(api, fontMetricsBytes());
    writeStyleRecords(api, BLOCK_STYLES);
    const flags = AUDIT_NODE_FLAGS.FIRST_LINE | AUDIT_NODE_FLAGS.HAS_FIRST_FONT_METRICS;
    writeNodes(api, [
      { id: 1, parentLocal: -1, styleId: 1, order: 0, flags: 0 },
      { id: 2, parentLocal: 0, styleId: 2, order: 0, flags, firstStyleId: 1, auxOffset: 0 },
    ]);
    assert.equal(api.audit_step(sid, 0, 2, 100, 100), AUDIT_STATUS_OK);
    assert.equal(api.audit_box_count(), 2);
    // Bad first-line style id must fail through the cold helper.
    writeNodes(api, [
      { id: 1, parentLocal: -1, styleId: 1, order: 0, flags: 0 },
      { id: 2, parentLocal: 0, styleId: 2, order: 0, flags, firstStyleId: 99, auxOffset: 0 },
    ]);
    assert.equal(api.audit_step(sid, 0, 2, 100, 100), AUDIT_STATUS_PROTOCOL_ERROR);
    assert.equal(api.audit_box_count(), 0);
    api.audit_session_free(sid);
  }
  // DELTA remove + insert reusing a freed slot keeps slot-sorted rows and geometry.
  {
    const sid = 92403;
    assert.equal(api.audit_session_new(sid, 100, 100, 1), 0);
    writeAux(api, new Uint8Array(0));
    writeStyleRecords(api, BLOCK_STYLES);
    writeNodes(api, [
      { id: 1, parentLocal: -1, styleId: 1, order: 0, flags: T },
      { id: 2, parentLocal: 0, styleId: 2, order: 2, flags: T },
      { id: 3, parentLocal: 0, styleId: 2, order: 0, flags: T },
      { id: 4, parentLocal: 0, styleId: 2, order: 1, flags: T },
    ]);
    assert.equal(api.audit_step(sid, 0, 4, 100, 100), AUDIT_STATUS_OK);
    const baseMap = boxMap(boxRowsOrdered(api));
    assert.deepEqual([3, 4, 2].map((id) => baseMap.get(id).y), [0, 10, 20]);
    // Delta: keep root, remove node 2, insert node 99 as child of root. New
    // nodes are allocated before the deferred subtree removal, so slot 4 is
    // appended and the freed slot 1 stays on the free list (base semantics).
    writeStyleRecords(api, []);
    writeNodes(api, [
      { id: 1, parentLocal: -1, styleId: 1, order: 0, flags: AUDIT_NODE_FLAGS.KEEP_PARENT },
      { id: 2, parentLocal: -1, styleId: 2, order: 2, flags: AUDIT_NODE_FLAGS.REMOVE | AUDIT_NODE_FLAGS.KEEP_PARENT },
      { id: 99, parentLocal: 0, styleId: 2, order: 1, flags: AUDIT_NODE_FLAGS.IS_NEW },
    ]);
    assert.equal(api.audit_step(sid, 1, 3, 100, 100), AUDIT_STATUS_OK, 'DELTA remove+insert');
    const rows = boxRowsOrdered(api);
    assert.deepEqual(rows.map((r) => r.nodeId), [1, 3, 4, 99], 'delta output keeps live-slot order');
    const map = boxMap(rows);
    // node 4 (order 1, id 4) ties with node 99 (order 1, id 99) and wins by node_id.
    assert.equal(map.get(3).y, 0);
    assert.equal(map.get(4).y, 10);
    assert.equal(map.get(99).y, 20);
    assert.equal(api.audit_box_count(), 4);
    api.audit_session_free(sid);
  }
  assert.equal(api.audit_session_count(), 0, 'all raw test sessions freed');
});

test('M363 241-node FULL computeKernelBoxReport hash stays on base baseline 8f3ea1b6...fb83', async () => {
  const tp = createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11, lineHeightPx: 28 });
  const h = createMountIRPageApi({ kernelMode: 'own-rust', kernelWasmBytes: readOwnWasm(), textProvider: tp });
  await h.ready;
  try {
    const shellInst = buildDeckShellInstances();
    const cardInst = buildDeckCardInstances({ count: 22, selectedIndex: 2 });
    cardInst.forEach((c, i) => {
      const col = i % 3;
      const row = Math.floor(i / 3);
      c.x = 22 + col * 122;
      c.y = 92 + 8 + row * 136;
      c.slots = {
        level: String(10 + (i % 5)),
        progress: Math.round((0.4 + ((i * 7) % 55) / 100) * 100) / 100,
        selected: i === 2,
      };
    });
    const hudInst = buildHudInstances({ handCount: 5 });
    const res = h.mountIR(createFullSceneBundle(), [...shellInst, ...cardInst, ...hudInst], { dpr: 1 });
    assert.equal(res.ok, true);
    const report = h.computeKernelBoxReport();
    const text = JSON.stringify(report);
    const hash = createHash('sha256').update(text).digest('hex');
    assert.equal(res.handleCount, 29);
    assert.equal(text.length, 194);
    assert.equal(hash, '8f3ea1b6225696fc07823fbf93629c9888a1302d8ab2fd58323739776be5fb83');
  } finally {
    try { h.dispose?.(); } catch {}
  }
});
