import test from 'node:test';
import assert from 'node:assert/strict';

import { createLk2LayoutBridge, createBoundedTreeKeyPool } from '../../src/layout-l2/bridge.mjs';
import { buildGeometryStore } from '../../src/layout-l2/geometry-sync.mjs';
import { createMockLk2Session, makeCardTemplate } from './helpers.mjs';

test('M145: invalid sendFull responses (undefined/null/string) never report ok:true and never commit a baseline', () => {
  for (const bad of [undefined, null, 'ok']) {
    const { session } = createMockLk2Session();
    const bridge = createLk2LayoutBridge({ lk2Session: session });
    session.sendFull = () => bad;
    const m = bridge.mount('A', makeCardTemplate());
    assert.equal(m.ok, false, `sendFull=${String(bad)} must not report success`);
    assert.equal(m.failed, true);
    assert.equal(bridge.getInstanceState('A').baseline, null, 'no baseline committed on invalid response');
  }
});

test('M145: invalid sendDelta responses trigger local Full fallback instead of silent success', () => {
  const { session, state } = createMockLk2Session();
  const bridge = createLk2LayoutBridge({ lk2Session: session });
  bridge.mount('A', makeCardTemplate());
  const orig = session.sendDelta.bind(session);
  session.sendDelta = (p) => { orig(p); return undefined; };
  const fullBefore = state.fullCalls.length;
  const d = bridge.applyDelta('A', [{ name: 'leftWidth', value: '150px' }]);
  assert.equal(d.ok, true);
  assert.equal(d.kind, 'full');
  assert.equal(d.fallback, true);
  assert.equal(state.fullCalls.length, fullBefore + 1, 'exactly one recovery Full');
  assert.equal(bridge.getRect('A', 1).w, 150);
});

test('M145: unknown slot names and paint-only props are honestly rejected (UNKNOWN_SLOT), never silent noop + slotValues pollution', () => {
  const { session } = createMockLk2Session();
  const bridge = createLk2LayoutBridge({ lk2Session: session });
  bridge.mount('A', makeCardTemplate());
  assert.throws(
    () => bridge.applyDelta('A', [{ name: 'doesNotExistSlot', value: '999px' }]),
    (err) => err.code === 'UNKNOWN_SLOT',
  );
  assert.throws(
    () => bridge.applyDelta('A', [{ name: 'color', value: 'red' }]),
    (err) => err.code === 'UNKNOWN_SLOT',
  );
  const e = bridge.getInstanceState('A');
  assert.equal(e.slotValues?.doesNotExistSlot, undefined, 'rejected slot must not pollute slotValues');
  assert.equal(e.slotValues?.color, undefined);
  assert.equal(bridge.metrics.kernelDeltaCalls, 0, 'rejected slots send no kernel delta');
  // A subsequent valid delta still works.
  const ok = bridge.applyDelta('A', [{ name: 'leftWidth', value: '150px' }]);
  assert.equal(ok.kind, 'delta');
  assert.equal(bridge.getRect('A', 1).w, 150);
});

test('M145: failed initial Full registers in scheduler WITHOUT a layout baseline (hasLayoutBaseline/g0Valid false)', () => {
  const { session } = createMockLk2Session();
  const bridge = createLk2LayoutBridge({ lk2Session: session });
  const scheduler = bridge.createScheduler();
  session.sendFull = () => { const err = new Error('full boom'); err.code = 'PROTOCOL_ERROR'; err.status = 2; throw err; };
  const m = bridge.mount('A', makeCardTemplate());
  assert.equal(m.ok, false);
  const rec = scheduler.records.get('A');
  assert.ok(rec, 'instance still registered for retry');
  assert.equal(rec.hasLayoutBaseline, false);
  assert.equal(rec.g0Valid, false);
});

test('M145: strictErrors mount failure throws AND leaves no zombie instance/key/scheduler record', () => {
  const { session } = createMockLk2Session();
  const bridge = createLk2LayoutBridge({ lk2Session: session, strictErrors: true });
  const scheduler = bridge.createScheduler();
  session.sendFull = () => { const err = new Error('full boom'); err.code = 'PROTOCOL_ERROR'; err.status = 2; throw err; };
  assert.throws(() => bridge.mount('A', makeCardTemplate()), (err) => err.code === 'PROTOCOL_ERROR');
  assert.equal(bridge.hasInstance('A'), false);
  assert.equal(scheduler.records.has('A'), false);
  assert.equal(bridge.treeKeyPool.inUse, 0);
  assert.equal(bridge.treeKeyPool.available, bridge.treeKeyPool.keys.length);
});

test('M145: tree key pool free/owned are defensive copies — external mutation cannot break pool invariants', () => {
  const pool = createBoundedTreeKeyPool(['k0', 'k1']);
  const { session } = createMockLk2Session({ poolKeys: ['k0', 'k1'] });
  const bridge = createLk2LayoutBridge({ lk2Session: session, treeKeyPool: pool });
  bridge.mount('A', makeCardTemplate());
  pool.free.length = 0;
  pool.owned.clear();
  assert.equal(pool.available, 1, 'clearing the returned copy must not destroy the real free list');
  assert.equal(pool.inUse, 1);
  const b = bridge.mount('B', makeCardTemplate());
  assert.equal(b.ok, true);
});

test('M145: same templateId with different shapes are distinct templates (identity cache, no id-collision aliasing)', () => {
  const { session, state } = createMockLk2Session();
  const bridge = createLk2LayoutBridge({ lk2Session: session });
  const wide = { templateId: 'dup', nodes: [{ tag: 'div', style: { display: 'block', width: '300px', height: '10px' }, children: [{ tag: 'div', style: { display: 'block', width: '100px', height: '10px' } }] }], slots: [] };
  const narrow = { templateId: 'dup', nodes: [{ tag: 'div', style: { display: 'block', width: '50px', height: '10px' } }], slots: [] };
  bridge.mount('A', wide);
  bridge.mount('B', narrow);
  assert.equal(bridge.getInstanceState('A').nodeIds.length, 2);
  assert.equal(bridge.getInstanceState('B').nodeIds.length, 1);
  assert.equal(bridge.getRect('A', 0).w, 300);
  assert.equal(bridge.getRect('B', 0).w, 50);
  assert.deepEqual(state.fullCalls.map((c) => (c.payload.nodes || []).length), [2, 1]);
});

test('M145: negative/fractional/out-of-range local indices throw RangeError instead of fabricating zero rects', () => {
  const { session } = createMockLk2Session();
  const bridge = createLk2LayoutBridge({ lk2Session: session });
  bridge.mount('A', makeCardTemplate());
  assert.throws(() => bridge.getRelativeRect('A', -1), RangeError);
  assert.throws(() => bridge.getRelativeRect('A', 0.5), RangeError);
  assert.throws(() => bridge.getRect('A', -1), RangeError);
  assert.throws(() => bridge.getRect('A', 1.5), RangeError);
  assert.throws(() => bridge.clientRect('A', -1), RangeError);
  assert.throws(() => bridge.getKernelNodeId('A', -1), RangeError);
  assert.throws(() => bridge.getKernelNodeId('A', 999), RangeError);
  // Geometry store direct accessors agree.
  const store = buildGeometryStore();
  store.register('c', { nodeIds: [1], relativeRects: new Float32Array([0, 0, 10, 10]) });
  assert.throws(() => store.getRelativeRect('c', -1), RangeError);
  assert.throws(() => store.getAbsoluteRect('c', 0.5), RangeError);
});

test('M145: buildPatchedLk2TemplateFrame never mutates an ArrayBuffer source (fresh copy)', () => {
  const { session } = createMockLk2Session();
  const bridge = createLk2LayoutBridge({ lk2Session: session });
  const src = new ArrayBuffer(32);
  const out = bridge.buildPatchedLk2TemplateFrame(src, 1, [], 42, { width: 640, height: 480, dpr: 2 });
  assert.notEqual(out.buffer, src);
  assert.deepEqual(Array.from(new Uint8Array(src)), new Array(32).fill(0), 'source ArrayBuffer stays zeroed');
  assert.equal(out[8], 42, 'patch landed on the copy');
});

test('M145: duplicate mount reused summary is a defensive copy — caller mutation cannot poison the cached summary', () => {
  const { session } = createMockLk2Session();
  const bridge = createLk2LayoutBridge({ lk2Session: session });
  const m1 = bridge.mount('A', makeCardTemplate());
  m1.nodeIds.push(424242);
  m1.rects[0] = 99999;
  const m2 = bridge.mount('A', makeCardTemplate());
  assert.equal(m2.reused, true);
  assert.equal(m2.nodeIds.includes(424242), false);
  assert.notEqual(m2.rects[0], 99999);
  assert.equal(bridge.getInstanceState('A').nodeIds.includes(424242), false);
});

test('M145: invalid markStyleChange kind throws TypeError and sends no kernel delta', () => {
  const { session, state } = createMockLk2Session();
  const bridge = createLk2LayoutBridge({ lk2Session: session });
  bridge.mount('A', makeCardTemplate());
  const before = state.deltaCalls.length;
  assert.throws(() => bridge.markStyleChange('A', { kind: 'bogusKind' }), TypeError);
  assert.equal(state.deltaCalls.length, before);
});

test('M145: mountPatchedTemplate failures (throwing rawStep / non-zero status / undersized frame) detach and release the tree key', () => {
  // Throwing rawStep with a valid-length frame.
  {
    const { session } = createMockLk2Session();
    session.rawStep = () => { const e = new Error('raw boom'); e.code = 'PROTOCOL_ERROR'; throw e; };
    const bridge = createLk2LayoutBridge({ lk2Session: session });
    assert.throws(
      () => bridge.mountPatchedTemplate('P', new Uint8Array(64), { nodes: [{ tag: 'div', style: { width: '10px', height: '10px' } }] }),
      /raw boom/,
    );
    assert.equal(bridge.hasInstance('P'), false);
    assert.equal(bridge.treeKeyPool.inUse, 0);
  }
  // Non-zero status result.
  {
    const { session } = createMockLk2Session();
    session.rawStep = () => ({ header: {}, result: { status: 2 }, summary: { status: 2, fullSnapshot: false } });
    const bridge = createLk2LayoutBridge({ lk2Session: session });
    const res = bridge.mountPatchedTemplate('P', new Uint8Array(64), { nodes: [{ tag: 'div', style: { width: '10px', height: '10px' } }] });
    assert.equal(res.ok, false);
    assert.equal(res.status, 2);
    assert.equal(bridge.hasInstance('P'), false);
    assert.equal(bridge.treeKeyPool.inUse, 0);
  }
  // Undersized frame bytes (patchFrameAndViewport throws) must not leak either.
  {
    const { session } = createMockLk2Session();
    session.rawStep = () => ({ header: {}, result: { status: 0 } });
    const bridge = createLk2LayoutBridge({ lk2Session: session });
    assert.throws(
      () => bridge.mountPatchedTemplate('P', new Uint8Array(16), { nodes: [{ tag: 'div', style: { width: '10px', height: '10px' } }] }),
      RangeError,
    );
    assert.equal(bridge.hasInstance('P'), false);
    assert.equal(bridge.treeKeyPool.inUse, 0);
  }
});

test('M145: mountPatchedTemplate with a failed initial Full detaches instead of running raw frames on a baseline-less key', () => {
  const { session } = createMockLk2Session();
  session.sendFull = () => { const e = new Error('full boom'); e.code = 'PROTOCOL_ERROR'; e.status = 2; throw e; };
  let rawCalls = 0;
  session.rawStep = () => { rawCalls += 1; return { header: {}, result: { status: 0 } }; };
  const bridge = createLk2LayoutBridge({ lk2Session: session });
  const res = bridge.mountPatchedTemplate('P', new Uint8Array(64), { nodes: [{ tag: 'div', style: { width: '10px', height: '10px' } }] });
  assert.equal(res.ok, false);
  assert.equal(rawCalls, 0, 'raw frame must not run without a committed baseline');
  assert.equal(bridge.hasInstance('P'), false);
  assert.equal(bridge.treeKeyPool.inUse, 0);
});

test('M145: runPatchedLk2Frame rejects invalid rawStep results instead of returning a summary-less success', () => {
  const { session } = createMockLk2Session();
  session.rawStep = () => ({ header: {}, result: undefined });
  const bridge = createLk2LayoutBridge({ lk2Session: session });
  assert.throws(
    () => bridge.runPatchedLk2Frame(new Uint8Array(64), { nodeBaseId: 1 }),
    (err) => err.code === 'RESULT_DECODE_ERROR',
  );
});

test('M145 R1 P1-2: forceNeedsFull path honestly rejects unknown slots (kind:tag+color, needsFull+bogus, forceNeedsFull option) without polluting slotValues or sending Full', () => {
  const { session, state } = createMockLk2Session();
  const bridge = createLk2LayoutBridge({ lk2Session: session });
  bridge.mount('A', makeCardTemplate());
  const fullBefore = state.fullCalls.length;
  assert.throws(
    () => bridge.applyDelta('A', [{ kind: 'tag', name: 'color', value: 'red' }]),
    (err) => err.code === 'UNKNOWN_SLOT',
  );
  assert.throws(
    () => bridge.applyDelta('A', [{ needsFull: true, name: 'bogus', value: 'x' }]),
    (err) => err.code === 'UNKNOWN_SLOT',
  );
  assert.throws(
    () => bridge.buildDeltaOps('A', [{ name: 'color', value: 'red' }], { forceNeedsFull: true }),
    (err) => err.code === 'UNKNOWN_SLOT',
  );
  // Mixed batch: valid slot + unknown slot on the forceFull path is rejected atomically.
  assert.throws(
    () => bridge.applyDelta('A', [{ name: 'leftWidth', value: '150px' }, { kind: 'tag', name: 'color', value: 'red' }]),
    (err) => err.code === 'UNKNOWN_SLOT',
  );
  const e = bridge.getInstanceState('A');
  assert.equal(e.slotValues?.color, undefined, 'forceFull path must not pollute slotValues with unknown slots');
  assert.equal(e.slotValues?.bogus, undefined);
  assert.equal(e.slotValues?.leftWidth, undefined, 'rejected mixed batch commits nothing');
  assert.equal(state.fullCalls.length, fullBefore, 'rejected forceFull delta sends no Full');
  assert.equal(bridge.metrics.kernelDeltaCalls, 0, 'rejected forceFull delta sends no kernel delta');
  assert.equal(bridge.getRect('A', 1).w, 80, 'rejected mixed batch leaves geometry unchanged');
  // A subsequent valid delta still works.
  const ok = bridge.applyDelta('A', [{ name: 'leftWidth', value: '150px' }]);
  assert.equal(ok.kind, 'delta');
  assert.equal(bridge.getRect('A', 1).w, 150);
});

test('M145 R2 P1-1: indexed entries carrying an unknown slot name are honestly rejected (UNKNOWN_SLOT, no slotValues pollution, no Full/delta)', () => {
  const { session, state } = createMockLk2Session();
  const bridge = createLk2LayoutBridge({ lk2Session: session });
  bridge.mount('A', makeCardTemplate());
  const fullBefore = state.fullCalls.length;
  for (const changedSlots of [
    [{ index: 0, name: 'bogus', value: 'x' }],
    [{ index: 0, name: 'bogus', value: 'x', needsFull: true }],
    [{ nodeLocalIndex: 0, name: 'bogus', value: 'x' }],
    [{ nodeLocalIndex: 0, name: 'bogus', value: 'x', needsFull: true }],
    [{ localNodeIndex: 0, name: 'bogus', value: 'x' }],
    [{ index: 1, name: 'color', value: 'red' }],
    [{ index: 1, name: 'color', value: 'red', needsFull: true }],
  ]) {
    assert.throws(
      () => bridge.applyDelta('A', changedSlots),
      (err) => err.code === 'UNKNOWN_SLOT',
      `indexed unknown slot must throw: ${JSON.stringify(changedSlots)}`,
    );
  }
  assert.throws(
    () => bridge.buildDeltaOps('A', [{ index: 0, name: 'bogus', value: 'x' }], { forceNeedsFull: true }),
    (err) => err.code === 'UNKNOWN_SLOT',
  );
  // Mixed batch: valid indexed width change + indexed unknown slot is rejected atomically.
  assert.throws(
    () => bridge.applyDelta('A', [{ index: 1, value: { width: '180px' } }, { index: 0, name: 'bogus', value: 'x' }]),
    (err) => err.code === 'UNKNOWN_SLOT',
  );
  const e = bridge.getInstanceState('A');
  assert.equal(e.slotValues?.bogus, undefined, 'indexed unknown slot must not pollute slotValues');
  assert.equal(e.slotValues?.color, undefined);
  assert.equal(state.fullCalls.length, fullBefore, 'rejected indexed delta sends no Full');
  assert.equal(bridge.metrics.kernelDeltaCalls, 0, 'rejected indexed delta sends no kernel delta');
  assert.equal(bridge.getRect('A', 1).w, 80, 'rejected indexed batch leaves geometry unchanged');
  // A subsequent valid delta still works.
  const ok = bridge.applyDelta('A', [{ name: 'leftWidth', value: '150px' }]);
  assert.equal(ok.kind, 'delta');
  assert.equal(bridge.getRect('A', 1).w, 150);
});

test('M145 R2 P1-1: indexed paint-only style patches that apply nothing are honestly rejected (no silent Full)', () => {
  const { session, state } = createMockLk2Session();
  const bridge = createLk2LayoutBridge({ lk2Session: session });
  bridge.mount('A', makeCardTemplate());
  const fullBefore = state.fullCalls.length;
  for (const changedSlots of [
    [{ nodeLocalIndex: 1, style: { color: 'red' } }],
    [{ nodeLocalIndex: 1, style: { color: 'red' }, needsFull: true }],
    [{ nodeLocalIndex: 1, value: { color: 'red' }, needsFull: true }],
    [{ index: 1, props: { background: 'blue' } }],
  ]) {
    assert.throws(
      () => bridge.applyDelta('A', changedSlots),
      (err) => err.code === 'UNKNOWN_SLOT',
      `paint-only indexed patch must throw: ${JSON.stringify(changedSlots)}`,
    );
  }
  assert.equal(state.fullCalls.length, fullBefore, 'paint-only indexed patch must not trigger a Full');
  assert.equal(bridge.metrics.kernelDeltaCalls, 0);
  assert.equal(bridge.getRect('A', 1).w, 80);
});

test('M145 R2 P1-1 scheduler: indexed unknown slot rejects at flush without polluting slotValues or sending Full/delta', () => {
  const { session, state } = createMockLk2Session();
  const bridge = createLk2LayoutBridge({ lk2Session: session });
  const scheduler = bridge.createScheduler();
  bridge.mount('A', makeCardTemplate());
  const fullBefore = state.fullCalls.length;
  bridge.markStyleChange('A', { kind: 'layout', changedSlots: [{ index: 0, name: 'bogus', value: 'x' }] });
  assert.throws(
    () => scheduler.flush('m145-r2'),
    (err) => err.code === 'UNKNOWN_SLOT',
  );
  const e = bridge.getInstanceState('A');
  assert.equal(e.slotValues?.bogus, undefined, 'scheduler flush rejection must not pollute slotValues');
  assert.equal(state.fullCalls.length, fullBefore, 'scheduler flush rejection sends no Full');
  assert.equal(bridge.metrics.kernelDeltaCalls, 0, 'scheduler flush rejection sends no kernel delta');
});

test('M145 R2 P1-1 guard: legitimate indexed entries still work (value-object width, styled patch, slot name, text, structural tag)', () => {
  const { session } = createMockLk2Session();
  const bridge = createLk2LayoutBridge({ lk2Session: session });
  bridge.mount('A', makeCardTemplate());
  const r1 = bridge.applyDelta('A', [{ index: 1, value: { width: '180px' } }]);
  assert.equal(r1.kind, 'delta');
  assert.equal(bridge.getRect('A', 1).w, 180);
  const r2 = bridge.applyDelta('A', [{ nodeLocalIndex: 1, style: { width: '170px' } }]);
  assert.equal(r2.kind, 'delta');
  assert.equal(bridge.getRect('A', 1).w, 170);
  const r3 = bridge.applyDelta('A', [{ index: 1, name: 'leftWidth', value: '160px' }]);
  assert.equal(r3.kind, 'delta');
  assert.equal(bridge.getRect('A', 1).w, 160);
  const r4 = bridge.applyDelta('A', [{ index: 3, text: 'INDEXED-TEXT' }]);
  assert.equal(r4.kind, 'delta');
  const r5 = bridge.applyDelta('A', [{ nodeLocalIndex: 1, tag: 'span' }]);
  assert.ok(r5.kind === 'noop' || r5.kind === 'delta', 'structural field entry stays a no-op delta entry');
  const r6 = bridge.applyDelta('A', [{ needsFull: true, reason: 'tag-changed', name: 'tag' }]);
  assert.equal(r6.kind, 'full', 'legitimate structural forceFull still falls back to Full');
});

test('M145 R1 P1-2 guard: legitimate structural forceFull ({needsFull:true,name:tag}) still falls back to Full and commits valid slots', () => {
  const { session, state } = createMockLk2Session();
  const bridge = createLk2LayoutBridge({ lk2Session: session });
  bridge.mount('A', makeCardTemplate());
  const fullBefore = state.fullCalls.length;
  const r = bridge.applyDelta('A', [{ needsFull: true, reason: 'tag-changed', name: 'tag' }]);
  assert.equal(r.ok, true);
  assert.equal(r.kind, 'full');
  assert.equal(state.fullCalls.length, fullBefore + 1);
  const r2 = bridge.applyDelta('A', [{ needsFull: true, reason: 'tag-changed', name: 'tag' }, { name: 'leftWidth', value: '170px' }]);
  assert.equal(r2.kind, 'full');
  assert.equal(bridge.getRect('A', 1).w, 170, 'valid slot in a legitimate structural Full batch is committed');
  assert.equal(bridge.getInstanceState('A').slotValues?.leftWidth, '170px');
});

test('M145 R3 P2-1: applied indexed entries carrying an unknown slot name are honestly rejected (value-object/style/text/needsFull forms, no slotValues pollution)', () => {
  const { session, state } = createMockLk2Session();
  const bridge = createLk2LayoutBridge({ lk2Session: session });
  bridge.mount('A', makeCardTemplate());
  const fullBefore = state.fullCalls.length;
  for (const changedSlots of [
    [{ index: 1, name: 'bogus', value: { width: '180px' } }],
    [{ index: 1, name: 'bogus', value: 'x', style: { width: '180px' } }],
    [{ index: 1, name: 'bogus', value: { width: '180px' }, needsFull: true }],
    [{ index: 1, name: 'bogus', text: 'hello', value: 'x' }],
    [{ nodeLocalIndex: 1, name: 'color', value: 'red', style: { width: '180px' } }],
    [{ index: 1, value: { width: '180px' } }, { index: 1, name: 'bogus', value: 'x', style: { width: '170px' } }],
  ]) {
    assert.throws(
      () => bridge.applyDelta('A', changedSlots),
      (err) => err.code === 'UNKNOWN_SLOT',
      `applied indexed entry with unknown slot must throw: ${JSON.stringify(changedSlots)}`,
    );
  }
  const e = bridge.getInstanceState('A');
  assert.equal(e.slotValues?.bogus, undefined, 'rejected applied indexed entry must not pollute slotValues');
  assert.equal(e.slotValues?.color, undefined);
  assert.equal(state.fullCalls.length, fullBefore, 'rejected applied indexed entry sends no Full');
  assert.equal(bridge.metrics.kernelDeltaCalls, 0, 'rejected applied indexed entry sends no kernel delta');
  assert.equal(bridge.getRect('A', 1).w, 80, 'rejected applied indexed batch leaves geometry unchanged');
  // A subsequent valid delta still works.
  const ok = bridge.applyDelta('A', [{ name: 'leftWidth', value: '150px' }]);
  assert.equal(ok.kind, 'delta');
  assert.equal(bridge.getRect('A', 1).w, 150);
});

test('M145 R3 P2-1: unnamed text entries carrying an unknown slot name are honestly rejected (no slotValues pollution)', () => {
  const { session, state } = createMockLk2Session();
  const bridge = createLk2LayoutBridge({ lk2Session: session });
  bridge.mount('A', makeCardTemplate());
  const fullBefore = state.fullCalls.length;
  for (const changedSlots of [
    [{ name: 'bogus', text: 'hello', value: 'x' }],
    [{ name: 'bogus', text: 'hello' }],
    [{ name: 'color', text: 'hello', value: 'red' }],
  ]) {
    assert.throws(
      () => bridge.applyDelta('A', changedSlots),
      (err) => err.code === 'UNKNOWN_SLOT',
      `unnamed text entry with unknown slot must throw: ${JSON.stringify(changedSlots)}`,
    );
  }
  const e = bridge.getInstanceState('A');
  assert.equal(e.slotValues?.bogus, undefined, 'rejected unnamed text entry must not pollute slotValues');
  assert.equal(e.slotValues?.color, undefined);
  assert.equal(state.fullCalls.length, fullBefore, 'rejected unnamed text entry sends no Full');
  assert.equal(bridge.metrics.kernelDeltaCalls, 0, 'rejected unnamed text entry sends no kernel delta');
  assert.equal(bridge.getRect('A', 1).w, 80);
  // A subsequent valid delta still works.
  const ok = bridge.applyDelta('A', [{ name: 'leftWidth', value: '150px' }]);
  assert.equal(ok.kind, 'delta');
  assert.equal(bridge.getRect('A', 1).w, 150);
});

test('M145 R3 P2-1 guard: layout-prop and structural names on applied entries still work', () => {
  const { session } = createMockLk2Session();
  const bridge = createLk2LayoutBridge({ lk2Session: session });
  bridge.mount('A', makeCardTemplate());
  const r1 = bridge.applyDelta('A', [{ index: 1, name: 'width', value: { width: '180px' } }]);
  assert.equal(r1.kind, 'delta', 'layout prop name on an applied indexed entry stays legal');
  assert.equal(bridge.getRect('A', 1).w, 180);
  const r2 = bridge.applyDelta('A', [{ index: 1, name: 'width', value: '170px' }]);
  assert.equal(r2.kind, 'delta');
  assert.equal(bridge.getRect('A', 1).w, 170);
  const r3 = bridge.applyDelta('A', [{ index: 1, name: 'tag', value: { width: '160px' } }]);
  assert.equal(r3.kind, 'delta', 'structural name stays exempt on an applied indexed entry');
  assert.equal(bridge.getRect('A', 1).w, 160);
  const r4 = bridge.applyDelta('A', [{ name: 'tag', text: 'hello' }]);
  assert.equal(r4.ok, true, 'structural name stays exempt on the unnamed text path');
});
