import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LayoutScheduler,
  DIRTY_CLEAN,
  DIRTY_FIELD,
  DIRTY_GEOM,
  DIRTY_LAYOUT,
} from '../../src/layout-scheduler/scheduler.mjs';

function makeSession(deltaHandler, fullHandler) {
  const calls = { delta: [], full: [] };
  return {
    calls,
    get kernelStepCount() { return calls.delta.length + calls.full.length; },
    sendDelta(ops) {
      calls.delta.push(ops);
      return deltaHandler ? deltaHandler(ops) : { status: 0, boxesSoA: [1, 2, 30, 40] };
    },
    sendFull(desc) {
      calls.full.push(desc);
      return fullHandler ? fullHandler(desc) : { status: 0, boxesSoA: [1, 2, 30, 40] };
    },
  };
}

function add(scheduler, id, extra = {}) {
  return scheduler.registerInstance(Object.assign({
    instanceId: id,
    relativeRects: [0, 0, 50, 20],
    originX: 0,
    originY: 0,
    cbW: 200,
    cbH: 200,
    textAdvancesKey: 'a',
    metricsRev: 1,
    rootPx: 16,
    nodeIds: [101],
  }, extra));
}

test('M140-1 markDirty rejects invalid levels and maps paint to field without touching layout', () => {
  const session = makeSession();
  const scheduler = new LayoutScheduler({ session });
  add(scheduler, 'x');

  for (const bad of [null, NaN, 1.5, -1, 'layout ', ' LAYOUT', true, 0, 99]) {
    assert.throws(() => scheduler.markDirty('x', bad), TypeError, `level=${String(bad)}`);
  }
  assert.equal(scheduler.getInstance('x').dirtyLevel, DIRTY_CLEAN);
  scheduler.flush();
  assert.equal(session.calls.delta.length, 0);
  assert.equal(session.calls.full.length, 0);

  assert.equal(scheduler.markDirty('x', 'paint'), DIRTY_FIELD);
  scheduler.flush();
  assert.equal(session.calls.delta.length, 0);
  assert.equal(session.calls.full.length, 0);
  assert.equal(scheduler.getInstance('x').dirtyLevel, DIRTY_CLEAN);

  // Legacy trap (contracts/dirty.test.mjs): raw DIRTY_MASK.FIELD (4) passed as a
  // level escalates to LAYOUT rather than throwing.
  assert.equal(scheduler.markDirty('x', 4), DIRTY_LAYOUT);
  assert.equal(scheduler.getInstance('x').dirtyLevel, DIRTY_LAYOUT);
  scheduler.flush();
  assert.equal(session.calls.full.length, 1);
  assert.equal(session.calls.delta.length, 0);
  assert.equal(scheduler.getInstance('x').dirtyLevel, DIRTY_CLEAN);

  assert.equal(scheduler.markDirty('x', 'layout', [{ op: 1 }]), DIRTY_LAYOUT);
  scheduler.flush();
  assert.equal(session.calls.delta.length, 1);
});

test('M140-2 insertionOrder stays monotonic after unregister+register so flush order is deterministic', () => {
  const order = [];
  const session = makeSession((ops) => {
    order.push(ops[0].tag);
    return { status: 0, boxesSoA: [0, 0, 10, 10] };
  });
  const scheduler = new LayoutScheduler({ session });
  add(scheduler, 'A');
  add(scheduler, 'B');
  add(scheduler, 'C');
  scheduler.unregisterInstance('B');
  add(scheduler, 'D');
  assert.deepEqual(
    ['A', 'C', 'D'].map((id) => scheduler.getInstance(id).insertionOrder),
    [0, 2, 3],
  );
  scheduler.markLayout('D', [{ tag: 'D' }]);
  scheduler.markLayout('C', [{ tag: 'C' }]);
  scheduler.markLayout('A', [{ tag: 'A' }]);
  scheduler.flush();
  assert.deepEqual(order, ['A', 'C', 'D']);
});

test('M140-3 setViewport rejects negative sizes and deferInvalidation still queues layout work', () => {
  const session = makeSession();
  const scheduler = new LayoutScheduler({ session });
  add(scheduler, 'x');

  assert.throws(() => scheduler.setViewport(-1, 100, 16), RangeError);
  assert.throws(() => scheduler.setViewport(100, -1, 16), RangeError);
  assert.equal(scheduler.viewport.initialized, false);

  const res = scheduler.setViewport(500, 500, 16, { deferInvalidation: true });
  assert.equal(res.changed, true);
  const rec = scheduler.getInstance('x');
  assert.equal(rec.dirtyLevel, DIRTY_LAYOUT);
  assert.equal(rec.pendingInvalidation, 'viewport');
  assert.equal(scheduler.layoutQueue.has('x'), true);

  scheduler.flush();
  assert.equal(session.calls.delta.length, 1);
  assert.equal(rec.dirtyLevel, DIRTY_CLEAN);
  assert.equal(scheduler.getRect('x').w, 30);
});

test('M140-4 registerInstance rejects malformed relativeRects and NaN containment dims without phantom records', () => {
  const scheduler = new LayoutScheduler({ session: makeSession() });
  assert.throws(() => add(scheduler, 'odd', { relativeRects: [0, 0, 10] }), RangeError);
  assert.throws(() => scheduler.getInstance('odd'), /unknown instanceId/);
  assert.throws(() => add(scheduler, 'nan', { cbW: NaN }), TypeError);
  assert.throws(() => scheduler.getInstance('nan'), /unknown instanceId/);
});

test('M140-5 registerInstance rolls back when geometryStore.set throws or parent cycle is detected', () => {
  const backing = new Map();
  const failingStore = {
    get: (id) => backing.get(id),
    set: () => { throw new Error('store boom'); },
    delete: (id) => backing.delete(id),
  };
  const scheduler = new LayoutScheduler({ session: makeSession(), geometryStore: failingStore });
  assert.throws(() => add(scheduler, 'x'), /store boom/);
  assert.throws(() => scheduler.getInstance('x'), /unknown instanceId/);

  const s2 = new LayoutScheduler({ session: makeSession() });
  add(s2, 'A', { parentInstanceId: 'B' });
  assert.throws(() => add(s2, 'B', { parentInstanceId: 'A' }), /parent cycle/);
  assert.throws(() => s2.getInstance('B'), /unknown instanceId/);
  add(s2, 'B');
  assert.equal(s2.getInstance('B').instanceId, 'B');
});

test('M140-6 explicit G0 miss is accounted in g0Misses', () => {
  const session = makeSession();
  const scheduler = new LayoutScheduler({ session });
  add(scheduler, 'x');
  scheduler.invalidateG0('x');
  scheduler.markStyleChange('x', { kind: 'offset', geometryUnchanged: true });
  scheduler.flush();
  assert.equal(scheduler.metrics.g0Hits, 0);
  assert.equal(scheduler.metrics.g0Misses, 1);
  assert.equal(session.calls.full.length, 1);
});

test('M140-7 FIELD+GEOM on one record survives queue pruning and flushes both bits', () => {
  const session = makeSession();
  const scheduler = new LayoutScheduler({ session });
  add(scheduler, 'x');
  scheduler.markStyleChange('x', { kind: 'field' });
  scheduler.markStyleChange('x', { kind: 'geom' });
  // Bit-wise membership: _pruneStaleQueues (run at every flush iteration entry)
  // must keep the fieldQueue entry while the FIELD bit is set, even alongside GEOM.
  scheduler._pruneStaleQueues();
  assert.equal(scheduler.fieldQueue.has('x'), true);
  assert.equal(scheduler.geomQueue.has('x'), true);
  const r = scheduler.flush();
  assert.equal(r.processed, 2);
  assert.equal(scheduler.metrics.geomOnlySkips, 1);
  assert.equal(scheduler.metrics.fieldOnlySkips, 1);
  assert.equal(scheduler.getInstance('x').dirtyLevel, DIRTY_CLEAN);
  assert.equal(session.calls.delta.length, 0);
  assert.equal(session.calls.full.length, 0);
});

test('M140-8 marks during flush are counted for every mark channel', () => {
  let injected = false;
  const session = makeSession(() => {
    if (!injected) {
      injected = true;
      scheduler.markStyleChange('x', { kind: 'geom' });
      scheduler.markStyleChange('x', { kind: 'field' });
      scheduler.setOrigin('x', 3, 4);
    }
    return { status: 0, boxesSoA: [1, 2, 30, 40] };
  });
  const scheduler = new LayoutScheduler({ session });
  add(scheduler, 'x');
  scheduler.markLayout('x', [{ op: 1 }]);
  scheduler.flush();
  assert.ok(scheduler.metrics.marksDuringFlush >= 3, `expected >=3, got ${scheduler.metrics.marksDuringFlush}`);
  assert.equal(scheduler.getInstance('x').dirtyLevel, DIRTY_CLEAN);
});

test('M140-9 setOrigin treats -0 as equal to 0 and does not dirty', () => {
  const scheduler = new LayoutScheduler({ session: makeSession() });
  add(scheduler, 'x');
  assert.equal(scheduler.setOrigin('x', -0, -0), false);
  assert.equal(scheduler.getInstance('x').originDirty, false);
  scheduler.flush();
  assert.equal(scheduler.metrics.originOnlyFlushes, 0);
});

test('M140-10 failing local Full preserves reentrant layout mark queued for next flush', () => {
  let fullCalls = 0;
  const session = makeSession(
    () => ({ status: 1 }),
    () => {
      fullCalls += 1;
      if (fullCalls === 1) {
        scheduler.markLayout('x', [{ op: 99, tag: 'reentrant' }]);
        return { status: 2 };
      }
      return { status: 0, boxesSoA: [5, 5, 55, 55] };
    },
  );
  const scheduler = new LayoutScheduler({ session });
  add(scheduler, 'x');
  scheduler.markLayout('x', [{ op: 1, tag: 'orig' }]);
  scheduler.flush();
  // Reentrant mark during the failing Full is picked up by the next flush
  // iteration: it must not be wiped by the failure cleanup.
  const rec = scheduler.getInstance('x');
  assert.equal(rec.dirtyLevel, DIRTY_CLEAN);
  assert.equal(session.calls.full.length, 2, 'reentrant layout reprocessed via local Full');
  assert.equal(scheduler.layoutQueue.has('x'), false);
  assert.deepEqual(scheduler.getRect('x'), { x: 5, y: 5, w: 55, h: 55 });
});

test('M140-11 setParent during flush counts reentrant origin marks', () => {
  let injected = false;
  const session = makeSession(() => {
    if (!injected) {
      injected = true;
      scheduler.setParent('child', 'newParent');
    }
    return { status: 0, boxesSoA: [1, 2, 30, 40] };
  });
  const scheduler = new LayoutScheduler({ session });
  add(scheduler, 'oldParent');
  add(scheduler, 'newParent', { originX: 100, originY: 200 });
  add(scheduler, 'child', { parentInstanceId: 'oldParent', originX: 1, originY: 2 });
  scheduler.markLayout('child', [{ op: 1 }]);
  scheduler.flush();
  assert.ok(scheduler.metrics.marksDuringFlush >= 1, `expected >=1, got ${scheduler.metrics.marksDuringFlush}`);
  assert.equal(scheduler.getInstance('child').dirtyLevel, DIRTY_CLEAN);
  // relative (1,2) + child origin (1,2) + newParent origin (100,200) = (102,204)
  assert.deepEqual(scheduler.getRect('child'), { x: 102, y: 204, w: 30, h: 40 });
});

test('M140-12 encode error from sendDelta discards reentrant ops so retry does not replay poison', () => {
  let first = true;
  const session = makeSession((ops) => {
    if (first) {
      first = false;
      // Reentrant mark during the encode-failing sendDelta must not survive the
      // fault cleanup: its ops came from a poisoned batch.
      scheduler.markLayout('x', [{ op: 77, tag: 'reentrant' }]);
      const err = new Error('encode boom');
      err.code = 'OUT_OF_RANGE';
      throw err;
    }
    return { status: 0, boxesSoA: [1, 2, 30, 40] };
  });
  const scheduler = new LayoutScheduler({ session });
  add(scheduler, 'x');
  scheduler.markLayout('x', [{ op: 1, tag: 'orig' }]);
  assert.throws(() => scheduler.flush(), (err) => err.code === 'OUT_OF_RANGE');
  const rec = scheduler.getInstance('x');
  assert.equal(rec.faulted, true);
  assert.equal(rec.pendingDeltaOps.length, 0);

  scheduler.retryFaulted('x', { flush: false });
  scheduler.flush();
  // calls.delta[0] is the encode-failing attempt; the retry recovers via local
  // Full without replaying the reentrant poison op.
  assert.equal(session.calls.delta.length, 1);
  assert.equal(session.calls.full.length, 1);
  assert.equal(rec.dirtyLevel, DIRTY_CLEAN);
});
