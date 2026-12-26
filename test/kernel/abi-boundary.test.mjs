import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_NODE_FLAGS,
  AUDIT_NODE_STRIDE,
  AUDIT_STATUS_OK,
  AUDIT_STATUS_PROTOCOL_ERROR,
  AUDIT_STATUS_RESYNC,
  createAuditKernelSession,
  createAuditKernelSessionSync,
  validateAuditWasmExports,
} from '../../kernel/session.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const WASM_PATH = path.resolve(AUDIT_DIR, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');

function wasmBytes() {
  return readFileSync(WASM_PATH);
}

function boxByKey(result, key) {
  const i = result.boxesSoA.nodeKeys.indexOf(key);
  assert.ok(i >= 0, `box for key '${key}' missing (keys=${result.boxesSoA.nodeKeys.join(',')})`);
  return {
    x: result.boxesSoA.x[i],
    y: result.boxesSoA.y[i],
    w: result.boxesSoA.w[i],
    h: result.boxesSoA.h[i],
  };
}

function flexDescriptor(rootW = '300px') {
  return {
    viewport: { width: 400, height: 300, dpr: 1 },
    nodes: [
      { key: 'root', tag: 'div', style: { display: 'flex', width: rootW, height: '100px', columnGap: '10px' } },
      { key: 'a', parentKey: 'root', tag: 'div', style: { width: '50px', height: '40px' } },
      { key: 'b', parentKey: 'root', tag: 'div', style: { width: '80px', height: '40px' } },
    ],
  };
}

function writeRawNodeRecord(buf, byteOffset, fields) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  dv.setUint32(byteOffset + 0, fields.nodeId >>> 0, true);
  dv.setInt32(byteOffset + 4, fields.parentLocal !== undefined ? fields.parentLocal : -2, true);
  dv.setUint32(byteOffset + 8, fields.styleId >>> 0, true);
  dv.setUint32(byteOffset + 12, fields.flags >>> 0, true);
  dv.setUint32(byteOffset + 16, fields.textIndex || 0, true);
  dv.setUint32(byteOffset + 20, fields.order || 0, true);
  dv.setUint32(byteOffset + 24, fields.auxOffset || 0, true);
  dv.setUint32(byteOffset + 28, fields.firstStyleId || 0, true);
  dv.setUint32(byteOffset + 40, fields.colSpan || 1, true);
  dv.setUint32(byteOffset + 44, fields.rowSpan || 1, true);
  dv.setUint32(byteOffset + 48, fields.tagOff || 0, true);
  dv.setUint32(byteOffset + 52, fields.tagLen || 0, true);
  dv.setUint32(byteOffset + 56, fields.parentNodeId || 0, true);
}

function rawStep(session, treeKey, stepKind, nodeCount, viewport = { width: 400, height: 300 }) {
  const api = session.exports;
  const sid = session.sessionInfo(treeKey).sessionId;
  return { status: api.audit_step(sid, stepKind, nodeCount, viewport.width, viewport.height), sid };
}

test('M118 every wasm export exists and yields a positive-call result', async () => {
  const { instance } = await WebAssembly.instantiate(wasmBytes());
  const api = validateAuditWasmExports(instance.exports);
  const names = [
    'audit_session_new',
    'audit_session_free',
    'audit_session_exists',
    'audit_session_count',
    'audit_debug_slot_len',
    'audit_debug_text_count',
    'audit_input_ptr',
    'audit_input_capacity',
    'audit_input_ensure_capacity',
    'audit_style_ptr',
    'audit_style_capacity',
    'audit_style_ensure_capacity',
    'audit_aux_ptr',
    'audit_aux_capacity',
    'audit_aux_ensure_capacity',
    'audit_step',
    'audit_status',
    'audit_box_count',
    'audit_output_ptr',
    'audit_output_stride',
    'audit_line_output_ptr',
    'audit_line_output_count',
    'audit_line_output_stride',
  ];
  for (const name of names) {
    assert.equal(typeof api[name], 'function', `export '${name}' must be a function`);
  }
  assert.ok(api.memory && api.memory.buffer, 'memory export must expose a buffer');

  const countBefore = api.audit_session_count();
  assert.equal(api.audit_status(), 0);
  assert.equal(api.audit_output_stride(), 12);
  // M522: per-line LineBox read-only side buffer (stride 8 f32, starts empty).
  assert.equal(api.audit_line_output_stride(), 8);
  assert.equal(api.audit_line_output_count(), 0);
  assert.ok(api.audit_line_output_ptr() > 0);
  assert.ok(api.audit_input_ptr() > 0);
  assert.ok(api.audit_style_ptr() > 0);
  assert.ok(api.audit_aux_ptr() > 0);
  assert.ok(api.audit_output_ptr() > 0);
  assert.ok(api.audit_input_ensure_capacity(64) > 0);
  assert.ok(api.audit_style_ensure_capacity(64) > 0);
  assert.ok(api.audit_aux_ensure_capacity(64) > 0);
  assert.ok(api.audit_input_capacity() >= 64);
  assert.ok(api.audit_style_capacity() >= 64);
  assert.ok(api.audit_aux_capacity() >= 64);

  assert.equal(api.audit_session_exists(424242), 0);
  assert.equal(api.audit_debug_slot_len(424242), 0);
  assert.equal(api.audit_debug_text_count(424242), 0);
  api.audit_session_free(424242);
  assert.equal(api.audit_session_count(), countBefore, 'freeing an absent session must be a no-op');

  assert.throws(
    () => validateAuditWasmExports({ audit_step: () => 0 }),
    (err) => err && err.code === 'WASM_ABI',
    'incomplete exports must be rejected with WASM_ABI',
  );
});

test('M118 session_new rejects non-positive or non-finite viewports without registering a session', async () => {
  const { instance } = await WebAssembly.instantiate(wasmBytes());
  const api = instance.exports;
  const countBefore = api.audit_session_count();
  const badViewports = [
    [0, 100, 1],
    [-1, 100, 1],
    [300, 0, 1],
    [300, -5, 1],
    [300, 100, 0],
    [300, 100, -1],
    [Number.NaN, 100, 1],
    [300, Number.POSITIVE_INFINITY, 1],
    [300, 100, Number.NaN],
  ];
  for (const [w, h, dpr] of badViewports) {
    assert.equal(api.audit_session_new(991001, w, h, dpr), 2, `viewport ${w}x${h}@${dpr} must return 2`);
    assert.equal(api.audit_status(), AUDIT_STATUS_PROTOCOL_ERROR);
    assert.equal(api.audit_box_count(), 0);
    assert.equal(api.audit_session_exists(991001), 0, 'rejected session_new must not register a session');
    assert.equal(api.audit_session_count(), countBefore);
  }
  assert.equal(api.audit_session_new(991001, 300, 100, 1), 0);
  assert.equal(api.audit_status(), AUDIT_STATUS_OK);
  assert.equal(api.audit_session_exists(991001), 1);
  assert.equal(api.audit_session_count(), countBefore + 1);
  api.audit_session_free(991001);
  assert.equal(api.audit_session_count(), countBefore);
});

test('M118 multi-session isolation across interleaved mount/update/dispose with registry counts', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  const api = session.exports;
  const baseCount = api.audit_session_count();

  const a = session.mountTree('iso-a', flexDescriptor('300px'));
  assert.equal(a.status, AUDIT_STATUS_OK);
  assert.equal(boxByKey(a, 'a').w, 50);
  assert.equal(api.audit_session_count(), baseCount + 1);
  const infoA = session.sessionInfo('iso-a');
  assert.equal(infoA.live, true);
  assert.equal(infoA.nodeCount, 3);
  assert.equal(api.audit_session_exists(infoA.sessionId), 1);
  assert.equal(api.audit_debug_slot_len(infoA.sessionId), 3);

  const b = session.mountTree('iso-b', flexDescriptor('500px'));
  assert.equal(b.status, AUDIT_STATUS_OK);
  assert.equal(boxByKey(b, 'root').w, 500);
  assert.equal(api.audit_session_count(), baseCount + 2);
  const infoB = session.sessionInfo('iso-b');
  assert.equal(api.audit_session_exists(infoB.sessionId), 1);

  // Interleave updateDelta with autoResync=false so a RESYNC/PROTOCOL is observable.
  const updA = session.updateDelta('iso-a', { nodes: [{ key: 'a', style: { width: '111px', height: '40px' } }] });
  assert.equal(updA.status, AUDIT_STATUS_OK);
  assert.equal(boxByKey(updA, 'a').w, 111);
  assert.equal(boxByKey(updA, 'b').x, 121);

  const updB = session.updateDelta('iso-b', { nodes: [{ key: 'a', style: { width: '50px', height: '40px' } }] });
  assert.equal(updB.status, AUDIT_STATUS_OK);
  assert.equal(boxByKey(updB, 'a').w, 50, 'iso-b must be unaffected by iso-a delta');

  // Count non-remove op on unknown external key throws and must not touch the other tree.
  assert.throws(
    () => session.updateDelta('iso-a', { ops: [{ op: 'SetStyle', key: 'ghost', style: { width: '1px' } }] }),
    (err) => err && err.code === 'UNKNOWN_NODE_KEY',
  );
  const afterThrow = session.updateDelta('iso-b', { nodes: [{ key: 'b', style: { width: '82px', height: '40px' } }] });
  assert.equal(afterThrow.status, AUDIT_STATUS_OK);
  assert.equal(boxByKey(afterThrow, 'b').w, 82);

  // Dispose A: registry count falls by exactly one and B stays live; unknown-tree dispose is false.
  assert.equal(session.dispose('iso-a'), true);
  assert.equal(session.hasTree('iso-a'), false);
  assert.equal(session.sessionInfo('iso-a'), null);
  assert.equal(api.audit_session_exists(infoA.sessionId), 0);
  assert.equal(api.audit_session_count(), baseCount + 1);
  assert.equal(session.dispose('iso-a'), false);
  assert.equal(session.dispose('never-mounted'), false);

  // P2-2: updateDelta after dispose must throw TREE_NOT_MOUNTED (session.mjs
  // _resolveTree) and must not resurrect the record or touch the other tree.
  assert.throws(
    () => session.updateDelta('iso-a', { nodes: [{ key: 'a', style: { width: '1px', height: '40px' } }] }),
    (err) => err && err.code === 'TREE_NOT_MOUNTED' && err.treeKey === 'iso-a',
    'updateDelta on a disposed tree must throw TREE_NOT_MOUNTED',
  );
  assert.equal(session.hasTree('iso-a'), false, 'failed updateDelta must not resurrect the disposed tree');
  assert.equal(session.sessionInfo('iso-a'), null);
  assert.equal(api.audit_session_count(), baseCount + 1, 'TREE_NOT_MOUNTED must not allocate a session');

  const bStill = session.updateDelta('iso-b', { nodes: [{ key: 'b', style: { width: '83px', height: '40px' } }] });
  assert.equal(bStill.status, AUDIT_STATUS_OK);
  assert.equal(boxByKey(bStill, 'b').w, 83);

  // Re-mount A with the same treeKey: no residue from the disposed generation.
  const remounted = session.mountTree('iso-a', flexDescriptor('300px'));
  assert.equal(remounted.status, AUDIT_STATUS_OK);
  assert.equal(remounted.boxCount, 3);
  assert.deepEqual([...remounted.boxesSoA.nodeKeys].sort(), ['a', 'b', 'root']);
  assert.equal(boxByKey(remounted, 'a').w, 50);
  assert.equal(boxByKey(remounted, 'b').w, 80);
  assert.equal(api.audit_session_count(), baseCount + 2);
  const infoA2 = session.sessionInfo('iso-a');
  assert.equal(api.audit_debug_slot_len(infoA2.sessionId), 3);

  session.disposeAll();
  assert.equal(api.audit_session_count(), baseCount);
});

test('M118 repeated mountTree on same treeKey without dispose reuses one session with no residue', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  const api = session.exports;
  const baseCount = api.audit_session_count();

  const first = session.mountTree('remount', flexDescriptor('300px'));
  assert.equal(first.status, AUDIT_STATUS_OK);
  assert.equal(first.boxCount, 3);
  const info1 = session.sessionInfo('remount');
  assert.equal(info1.live, true);
  assert.equal(info1.nodeCount, 3);
  assert.equal(api.audit_session_count(), baseCount + 1);

  // Same treeKey, no dispose: mountTree reuses the existing record and runs a
  // canonical Full (_runCanonicalFull calls audit_session_new on the same
  // sessionId), so the registry count and sessionId must not double-count.
  const secondDescriptor = {
    viewport: { width: 400, height: 300, dpr: 1 },
    nodes: [
      { key: 'root2', tag: 'div', style: { display: 'flex', width: '640px', height: '120px', columnGap: '10px' } },
      { key: 'only', parentKey: 'root2', tag: 'div', style: { width: '123px', height: '44px' } },
    ],
  };
  const second = session.mountTree('remount', secondDescriptor);
  assert.equal(second.status, AUDIT_STATUS_OK);
  assert.equal(second.boxCount, 2);
  assert.deepEqual([...second.boxesSoA.nodeKeys].sort(), ['only', 'root2']);
  assert.equal(api.audit_session_count(), baseCount + 1, 'same-key remount must not double-count sessions');
  const info2 = session.sessionInfo('remount');
  assert.equal(info2.sessionId, info1.sessionId, 'same-key remount must reuse the session id');
  assert.equal(info2.live, true);
  assert.equal(info2.nodeCount, 2, 'sessionInfo must reflect the new tree, not the old one');
  assert.equal(api.audit_debug_slot_len(info2.sessionId), 2, 'Rust slot table must hold only the new tree');
  assert.equal(boxByKey(second, 'root2').w, 640);
  assert.equal(boxByKey(second, 'only').w, 123);

  // Delta after same-key remount operates on the NEW tree geometry.
  const upd = session.updateDelta('remount', { nodes: [{ key: 'only', style: { width: '200px', height: '44px' } }] });
  assert.equal(upd.status, AUDIT_STATUS_OK);
  assert.equal(boxByKey(upd, 'only').w, 200);
  assert.equal(boxByKey(upd, 'root2').w, 640);
  // Non-remove op on an old-tree key must throw atomically (nodes-patch form
  // would upsert, so use the explicit ops form here).
  assert.throws(
    () => session.updateDelta('remount', { ops: [{ op: 'SetStyle', key: 'a', style: { width: '1px' } }] }),
    (err) => err && err.code === 'UNKNOWN_NODE_KEY',
    'old-tree key a must be gone after same-key remount',
  );
  assert.equal(session.sessionInfo('remount').nodeCount, 2, 'rejected old-key op must not add residue');

  // A third mount with the original flex shape restores three live nodes.
  const third = session.mountTree('remount', flexDescriptor('300px'));
  assert.equal(third.status, AUDIT_STATUS_OK);
  assert.equal(third.boxCount, 3);
  assert.equal(api.audit_session_count(), baseCount + 1);
  assert.equal(session.sessionInfo('remount').nodeCount, 3);
  assert.equal(api.audit_debug_slot_len(info2.sessionId), 3);
  assert.equal(boxByKey(third, 'a').w, 50);
  assert.equal(boxByKey(third, 'b').w, 80);

  session.disposeAll();
  assert.equal(api.audit_session_count(), baseCount);
});

test('M118 RESYNC on unknown parent and PROTOCOL on unknown style/self-parent with awaiting_full recovery', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  const api = session.exports;
  session.mountTree('guard', flexDescriptor());
  const sid = session.sessionInfo('guard').sessionId;
  const rec = session._trees.get('guard');
  const rootKernelId = rec.nodeIdByKey.get('root');
  const aKernelId = rec.nodeIdByKey.get('a');
  const aStyleId = rec.nodes.get('a').styleId;

  const writeDelta = (records) => {
    api.audit_style_ensure_capacity(64);
    new DataView(api.memory.buffer).setUint32(api.audit_style_ptr(), 0, true);
    api.audit_input_ensure_capacity(Math.max(64, records.length * AUDIT_NODE_STRIDE));
    const buf = new Uint8Array(api.memory.buffer, api.audit_input_ptr(), records.length * AUDIT_NODE_STRIDE);
    buf.fill(0);
    records.forEach((r, i) => writeRawNodeRecord(buf, i * AUDIT_NODE_STRIDE, r));
  };

  // 1) Unknown PARENT_BY_ID parent -> RESYNC(1); further delta -> RESYNC; Full recovers.
  writeDelta([{
    nodeId: 77001,
    styleId: aStyleId,
    flags: AUDIT_NODE_FLAGS.IS_NEW | AUDIT_NODE_FLAGS.PARENT_BY_ID,
    parentNodeId: 999993,
  }]);
  assert.equal(rawStep(session, 'guard', 1, 1).status, AUDIT_STATUS_RESYNC);
  assert.equal(api.audit_box_count(), 0);
  assert.equal(api.audit_status(), AUDIT_STATUS_RESYNC);
  writeDelta([{ nodeId: aKernelId, styleId: aStyleId, flags: AUDIT_NODE_FLAGS.SET_STYLE | AUDIT_NODE_FLAGS.KEEP_PARENT }]);
  assert.equal(rawStep(session, 'guard', 1, 1).status, AUDIT_STATUS_RESYNC, 'awaiting_full must keep returning RESYNC');
  const healed1 = session.mountTree('guard', flexDescriptor());
  assert.equal(healed1.status, AUDIT_STATUS_OK);
  assert.equal(boxByKey(healed1, 'a').w, 50);

  // 2) Unknown style id on SET_STYLE -> PROTOCOL_ERROR(2), then RESYNC until Full.
  writeDelta([{ nodeId: aKernelId, styleId: 999999, flags: AUDIT_NODE_FLAGS.SET_STYLE | AUDIT_NODE_FLAGS.KEEP_PARENT }]);
  assert.equal(rawStep(session, 'guard', 1, 1).status, AUDIT_STATUS_PROTOCOL_ERROR);
  assert.equal(api.audit_box_count(), 0);
  writeDelta([{ nodeId: aKernelId, styleId: aStyleId, flags: AUDIT_NODE_FLAGS.SET_STYLE | AUDIT_NODE_FLAGS.KEEP_PARENT }]);
  assert.equal(rawStep(session, 'guard', 1, 1).status, AUDIT_STATUS_RESYNC);
  const healed2 = session.mountTree('guard', flexDescriptor());
  assert.equal(healed2.status, AUDIT_STATUS_OK);

  // 3) Self-parent local index -> PROTOCOL_ERROR(2) (resolve_slot_of_id self check).
  writeDelta([{ nodeId: aKernelId, styleId: aStyleId, parentLocal: 0, flags: AUDIT_NODE_FLAGS.MOVE }]);
  assert.equal(rawStep(session, 'guard', 1, 1).status, AUDIT_STATUS_PROTOCOL_ERROR);
  assert.equal(api.audit_box_count(), 0);
  const healed3 = session.mountTree('guard', flexDescriptor());
  assert.equal(healed3.status, AUDIT_STATUS_OK);
  assert.equal(boxByKey(healed3, 'root').w, 300);

  // Exercise through session updateDelta too: unknown parent op throws atomically on JS side.
  assert.throws(
    () => session.updateDelta('guard', { ops: [{ op: 'MoveNode', key: 'a', parentKey: 'ghost-parent', order: 0 }] }),
    (err) => err && err.code === 'UNKNOWN_NODE_KEY',
  );
  const stillOk = session.updateDelta('guard', { nodes: [{ key: 'a', style: { width: '51px', height: '40px' } }] });
  assert.equal(stillOk.status, AUDIT_STATUS_OK);
  assert.equal(boxByKey(stillOk, 'a').w, 51);
  void rootKernelId;
  session.disposeAll();
});

test('M118 unknown step kind and oversize node_count are rejected; valid Full still works', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  const api = session.exports;
  session.mountTree('limits', flexDescriptor());
  const sid = session.sessionInfo('limits').sessionId;

  for (const kind of [2, 99, 0xffffffff]) {
    assert.equal(api.audit_step(sid, kind, 3, 400, 300), AUDIT_STATUS_PROTOCOL_ERROR, `kind ${kind} must be 2`);
    assert.equal(api.audit_box_count(), 0);
    assert.equal(api.audit_status(), AUDIT_STATUS_PROTOCOL_ERROR);
  }
  for (const count of [1_000_001, 0xffffffff]) {
    assert.equal(api.audit_step(sid, 0, count, 400, 300), AUDIT_STATUS_PROTOCOL_ERROR, `count ${count} must be 2`);
    assert.equal(api.audit_box_count(), 0);
  }
  // Strict input truncation (node_count * stride > supplied bytes below the cap) is
  // covered by the Rust step_on_input unit test; at the FFI layer the shared buffer
  // capacity already holds the fixture bytes and oversize counts are PROTOCOL_ERROR(2).
  assert.ok(api.audit_input_capacity() >= 3 * AUDIT_NODE_STRIDE, 'session scratch must already be sized for the fixture');

  // Invalid viewport on step is also protocol error.
  assert.equal(api.audit_step(sid, 0, 0, 0, 300), AUDIT_STATUS_PROTOCOL_ERROR);
  assert.equal(api.audit_step(sid, 0, 0, 400, Number.NaN), AUDIT_STATUS_PROTOCOL_ERROR);

  const recovered = session.mountTree('limits', flexDescriptor());
  assert.equal(recovered.status, AUDIT_STATUS_OK, 'valid Full must succeed after oversize rejections');
  assert.equal(recovered.boxCount, 3);
  session.disposeAll();
});

test('M118 style/text interning reuse counts and dispose/re-mount pool hygiene', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  const api = session.exports;

  const styleShared = { width: '50px', height: '40px' };
  const mounted = session.mountTree('pools', {
    viewport: { width: 400, height: 300, dpr: 1 },
    nodes: [
      { key: 'root', tag: 'div', style: { display: 'flex', width: '300px', height: '100px' } },
      { key: 'a', parentKey: 'root', tag: 'div', style: { ...styleShared } },
      { key: 'b', parentKey: 'root', tag: 'div', style: { ...styleShared } },
      { key: 'c', parentKey: 'root', tag: 'div', style: { width: '80px', height: '40px' } },
    ],
  });
  assert.equal(mounted.status, AUDIT_STATUS_OK);
  const rec = () => session._trees.get('pools');
  const styleIdA = rec().nodes.get('a').styleId;
  assert.equal(rec().nodes.get('b').styleId, styleIdA, 'identical styles must share one style id');
  assert.notEqual(rec().nodes.get('c').styleId, styleIdA);
  const internedAfterMount = session.sessionInfo('pools').internedStyleCount;
  assert.equal(internedAfterMount, 4, 'default + root flex + shared + distinct styles interned exactly once each');

  // Re-applying the identical style must not allocate a new id.
  const again = session.updateDelta('pools', { nodes: [{ key: 'a', style: { ...styleShared } }] });
  assert.equal(again.status, AUDIT_STATUS_OK);
  assert.equal(session.sessionInfo('pools').internedStyleCount, internedAfterMount);
  assert.equal(rec().nodes.get('a').styleId, styleIdA);

  // Text interning: identical text nodes share one textRef; distinct text differs.
  const textRes = session.mountTree('pool-text', {
    viewport: { width: 400, height: 300, dpr: 1 },
    nodes: [
      { key: 'root', parentKey: null, tag: 'div', style: { display: 'block', width: '300px' } },
      { key: 't1', parentKey: 'root', tag: 'div', style: { display: 'block' }, text: 'abc', advances: [10, 10, 10] },
      { key: 't2', parentKey: 'root', tag: 'div', style: { display: 'block' }, text: 'abc', advances: [10, 10, 10] },
      { key: 't3', parentKey: 'root', tag: 'div', style: { display: 'block' }, text: 'xyz', advances: [10, 10, 10] },
    ],
  });
  assert.equal(textRes.status, AUDIT_STATUS_OK);
  const textSid = session.sessionInfo('pool-text').sessionId;
  assert.equal(api.audit_debug_text_count(textSid), 4, 'per-node Rust text refs: root empty + abc(t1) + abc(t2) + xyz(t3)');
  assert.equal(boxByKey(textRes, 't1').h, boxByKey(textRes, 't2').h);

  // Removing one sharer keeps the shared bundle; removing both reclaims it.
  const rem1 = session.updateDelta('pool-text', { ops: [{ op: 'RemoveNode', key: 't1' }] });
  assert.equal(rem1.status, AUDIT_STATUS_OK);
  assert.equal(api.audit_debug_text_count(textSid), 3, 't1 ref reclaimed; t2 keeps its own abc ref');
  const rem2 = session.updateDelta('pool-text', { ops: [{ op: 'RemoveNode', key: 't2' }] });
  assert.equal(rem2.status, AUDIT_STATUS_OK);
  assert.equal(api.audit_debug_text_count(textSid), 2, 'abc bundle reclaimed after last sharer removed');

  // Dispose + re-mount with a new treeKey must not resurrect removed nodes or stale boxes.
  assert.equal(session.dispose('pool-text'), true);
  assert.equal(api.audit_debug_text_count(textSid), 0, 'disposed session reports zero texts');
  const remounted = session.mountTree('pool-text-2', {
    viewport: { width: 400, height: 300, dpr: 1 },
    nodes: [{ key: 'only', tag: 'div', style: { display: 'block', width: '120px', height: '30px' } }],
  });
  assert.equal(remounted.status, AUDIT_STATUS_OK);
  assert.deepEqual([...remounted.boxesSoA.nodeKeys], ['only']);
  assert.equal(boxByKey(remounted, 'only').w, 120);

  session.disposeAll();
});

test('M118 updateDelta autoResync=false surfaces RESYNC(1) as needsFull and next updateDelta Full-heals', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  session.mountTree('heal-check', flexDescriptor());
  const api = session.exports;
  const originalStep = api.audit_step;
  let forceResync = true;
  session.exports = {
    ...api,
    audit_step: (sessionId, kind, count, w, h) => {
      if (kind === 1 && forceResync) {
        forceResync = false;
        return AUDIT_STATUS_RESYNC;
      }
      return originalStep(sessionId, kind, count, w, h);
    },
  };
  const surfaced = session.updateDelta('heal-check', {
    nodes: [{ key: 'a', style: { width: '61px', height: '40px' } }],
  }, { autoResync: false });
  assert.equal(surfaced.status, AUDIT_STATUS_RESYNC);
  assert.equal(surfaced.needsFull, true);
  assert.equal(surfaced.resyncRecovered, false);
  session.exports = api;

  const afterMock = session.updateDelta('heal-check', {
    nodes: [{ key: 'a', style: { width: '62px', height: '40px' } }],
  });
  assert.equal(afterMock.status, AUDIT_STATUS_OK);
  assert.equal(boxByKey(afterMock, 'a').w, 62);
  session.disposeAll();

  // Raw PROTOCOL_ERROR through the real wasm step re-enters awaiting_full and JS Full-heals in one call.
  const s2 = await createAuditKernelSession(wasmBytes());
  s2.mountTree('proto-heal', flexDescriptor());
  const sid = s2.sessionInfo('proto-heal').sessionId;
  const api2 = s2.exports;
  api2.audit_style_ensure_capacity(64);
  new DataView(api2.memory.buffer).setUint32(api2.audit_style_ptr(), 0, true);
  api2.audit_input_ensure_capacity(64);
  const buf = new Uint8Array(api2.memory.buffer, api2.audit_input_ptr(), 64);
  buf.fill(0);
  writeRawNodeRecord(buf, 0, { nodeId: 999991, styleId: 999999, flags: AUDIT_NODE_FLAGS.SET_STYLE | AUDIT_NODE_FLAGS.KEEP_PARENT });
  assert.equal(api2.audit_step(sid, 1, 1, 400, 300), AUDIT_STATUS_PROTOCOL_ERROR);
  assert.equal(api2.audit_box_count(), 0);
  const healed2 = s2.updateDelta('proto-heal', {
    nodes: [{ key: 'a', style: { width: '63px', height: '40px' } }],
  });
  assert.equal(healed2.status, AUDIT_STATUS_OK);
  assert.equal(healed2.kind, 'delta', 'Rust RESYNC is healed by an internal Full retry within the delta call');
  assert.equal(healed2.resyncRecovered, true);
  assert.equal(boxByKey(healed2, 'a').w, 63);
  s2.disposeAll();
});

test('M118 dist wasm is present and crate hygiene holds for new boundary coverage', () => {
  assert.ok(existsSync(WASM_PATH), 'dist/audit_layout_kernel.wasm must exist');
  const bytes = wasmBytes();
  assert.ok(bytes.byteLength > 0, 'dist wasm must be non-empty');
  const abiSource = readFileSync(path.join(AUDIT_DIR, 'crates', 'audit-layout-kernel', 'src', 'audit_abi.rs'), 'utf8');
  for (const name of [
    'session_registry_exports_track_exists_and_count',
    'session_new_rejects_non_positive_or_nonfinite_viewport',
    'step_rejects_unknown_kind_and_nonpositive_viewport',
    'step_rejects_node_count_beyond_declared_cap_and_truncated_input',
    'full_rejects_duplicate_and_zero_and_sentinel_node_ids',
    'full_with_zero_nodes_is_ok_and_empty',
    'register_styles_rejects_conflicting_reregistration_and_truncated_records',
    'interleaved_sessions_do_not_cross_contaminate',
    'dispose_recreate_with_same_tree_ids_has_no_residue',
    'parent_reference_errors_split_resync_and_protocol',
    'delta_unknown_first_line_style_is_protocol_error',
    'text_pool_allocates_per_node_and_reclaims_on_remove_and_set_text',
    'oversize_claimed_strings_are_rejected_without_panic',
    'delta_set_text_with_unregistered_text_payload_is_protocol_error_without_pool_pollution',
  ]) {
    assert.ok(abiSource.includes(name), `audit_abi.rs must contain boundary test '${name}'`);
  }
  assert.ok(abiSource.includes('fn audit_session_exists'), 'audit_session_exists export source present');
  assert.ok(abiSource.includes('fn audit_session_count'), 'audit_session_count export source present');
  assert.ok(abiSource.includes('fn audit_debug_slot_len'), 'audit_debug_slot_len export source present');
  assert.ok(abiSource.includes('fn audit_debug_text_count'), 'audit_debug_text_count export source present');
  assert.ok(abiSource.includes('fn audit_line_output_ptr'), 'audit_line_output_ptr export source present');
  assert.ok(abiSource.includes('fn audit_line_output_count'), 'audit_line_output_count export source present');
  assert.ok(abiSource.includes('fn audit_line_output_stride'), 'audit_line_output_stride export source present');
});

test('M118 sync construction via createAuditKernelSessionSync still validates exports', async () => {
  const session = createAuditKernelSessionSync(await WebAssembly.instantiate(wasmBytes()));
  const mounted = session.mountTree('sync-check', flexDescriptor());
  assert.equal(mounted.status, AUDIT_STATUS_OK);
  assert.equal(boxByKey(mounted, 'b').w, 80);
  const sid = session.sessionInfo('sync-check').sessionId;
  assert.equal(session.exports.audit_session_exists(sid), 1);
  session.disposeAll();
  assert.equal(session.exports.audit_session_exists(sid), 0);
});
