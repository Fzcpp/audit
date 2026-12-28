import test from 'node:test';
import assert from 'node:assert/strict';

import {
  LayoutScheduler,
  DIRTY_CLEAN,
  DIRTY_FIELD,
  DIRTY_GEOM,
  DIRTY_LAYOUT,
} from '../../src/layout-scheduler/scheduler.mjs';

// M1347 wave-28 layout-scheduler runtime check.
// Mission scenario: a child leaf node is the only dirty node (its root/parent
// record is clean). Sync geometry reads must still drive one layout pass and
// return the kernel-computed rect instead of the stale registration rect;
// repeated dirty marks before flush must coalesce into one pass; clean flushes
// must issue zero kernel work; dirty marks raised during an active layout pass
// must queue a follow-up pass (never leaving the record dirty with a clean
// flag); and teardown must stop pending callbacks.
//
// Self-contained mock session: counts every kernel execution and computes
// rect values from the ops it receives (no shared fixtures, no browser).
//
// LayoutScheduler has no scheduler-level dispose(); its teardown surfaces are
// the one-shot batch token dispose() (flushInhibitToken().dispose()) and the
// per-instance dispose path unregisterInstance(). Both are pinned below to
// stop callbacks for the torn-down work; the remaining scheduler state stays
// usable for live instances.

function createMockSession(handlers = {}) {
  const calls = { delta: [], full: [] };
  let kernelStepCount = 0;
  const session = {
    calls,
    get kernelStepCount() {
      return kernelStepCount;
    },
    get deltaCount() {
      return calls.delta.length;
    },
    get fullCount() {
      return calls.full.length;
    },
    sendDelta(ops) {
      calls.delta.push(ops);
      kernelStepCount += 1;
      if (handlers.delta) return handlers.delta(ops, calls.delta.length - 1, session);
      return { status: 0, relativeRects: [1, 2, 30, 40] };
    },
    sendFull(descriptor) {
      calls.full.push(descriptor);
      kernelStepCount += 1;
      if (handlers.full) return handlers.full(descriptor, calls.full.length - 1, session);
      return { status: 0, relativeRects: [1, 2, 30, 40] };
    },
  };
  return session;
}

function registerRootAndChild(scheduler) {
  scheduler.registerInstance({
    instanceId: 'root',
    templateId: 'root-v1',
    relativeRects: [0, 0, 200, 120],
    originX: 10,
    originY: 20,
    cbW: 320,
    cbH: 640,
    textAdvancesKey: 'adv-0',
    metricsRev: 1,
    rootPx: 16,
    nodeIds: [1],
  });
  return scheduler.registerInstance({
    instanceId: 'child',
    parentInstanceId: 'root',
    templateId: 'badge-v1',
    relativeRects: [4, 6, 24, 24],
    originX: 2,
    originY: 3,
    cbW: 320,
    cbH: 640,
    textAdvancesKey: 'adv-0',
    metricsRev: 1,
    rootPx: 16,
    nodeIds: [11],
  });
}

function registerLeafTreeRecord(scheduler) {
  return scheduler.registerInstance({
    instanceId: 'card',
    templateId: 'card-v1',
    relativeRects: [0, 0, 200, 100, 10, 50, 80, 20],
    originX: 5,
    originY: 7,
    cbW: 320,
    cbH: 640,
    textAdvancesKey: 'adv-0',
    metricsRev: 1,
    rootPx: 16,
    nodeIds: [101, 102],
  });
}

function makeCommitStore(events) {
  const backing = new Map();
  return {
    backing,
    get: (id) => backing.get(id),
    set: (id, record) => { backing.set(id, record); return record; },
    delete: (id) => backing.delete(id),
    has: (id) => backing.has(id),
    onCommit(event) {
      events.push(`store:${event.instanceId}:${event.kind}`);
    },
  };
}

test('M1347 child-only dirty (parent clean): sync getRect drives one layout pass and returns the updated rect', () => {
  const session = createMockSession({
    delta: (ops) => {
      const op = ops[ops.length - 1];
      return { status: 0, boxes: [{ id: 11, rect: [op.x, op.y, op.w, op.h] }] };
    },
  });
  const scheduler = new LayoutScheduler({ session });
  registerRootAndChild(scheduler);

  assert.deepEqual(scheduler.getRect('child'), { x: 16, y: 29, w: 24, h: 24 });
  assert.equal(session.deltaCount, 0);
  assert.equal(scheduler.metrics.syncFlushCount, 0);

  // Mark ONLY the child dirty; root/parent stays clean.
  scheduler.markDirty('child', DIRTY_LAYOUT, [{ x: 10, y: 5, w: 40, h: 8 }]);
  assert.equal(scheduler.getInstance('child').dirtyLevel, DIRTY_LAYOUT);
  assert.equal(scheduler.getInstance('root').dirtyLevel, DIRTY_CLEAN);
  assert.equal(scheduler.layoutQueue.has('child'), true);
  assert.equal(scheduler.layoutQueue.has('root'), false);
  assert.equal(session.deltaCount, 0, 'marking dirty alone does not run the layout pass');

  // Reading the clean root neither serves the child's stale rect nor drops its dirty work.
  assert.deepEqual(scheduler.getRect('root'), { x: 10, y: 20, w: 200, h: 120 });
  assert.equal(session.deltaCount, 0);
  assert.equal(scheduler.getInstance('child').dirtyLevel, DIRTY_LAYOUT);

  // Reading the dirty child flushes synchronously and returns the new rect.
  const rect = scheduler.getRect('child');
  assert.equal(session.deltaCount, 1, 'child-only dirty sync read executes exactly one delta pass');
  assert.equal(session.fullCount, 0);
  assert.equal(scheduler.metrics.syncFlushCount, 1);
  assert.equal(scheduler.metrics.lastSyncFlushReason, 'geometry-read');
  assert.equal(scheduler.metrics.lastSyncFlushApi, 'getRect');
  assert.equal(scheduler.metrics.syncFlushReasonCounts['geometry-read'], 1);
  assert.equal(scheduler.metrics.syncFlushReasonCounts['dirty-geom-or-layout'], 1);
  assert.equal(scheduler.metrics.syncFlushReasonByCaller.getRect, 1);
  assert.deepEqual(rect, { x: 22, y: 28, w: 40, h: 8 });
  assert.equal(rect.left, 22);
  assert.equal(rect.top, 28);
  assert.equal(rect.width, 40);
  assert.equal(rect.height, 8);
  assert.equal(rect.right, 62);
  assert.equal(rect.bottom, 36);
  assert.equal(scheduler.getInstance('child').dirtyLevel, DIRTY_CLEAN);
  assert.equal(scheduler.layoutQueue.size, 0);

  // Follow-up clean reads issue zero extra passes.
  assert.deepEqual(scheduler.getClientRects('child'), [{ x: 22, y: 28, w: 40, h: 8 }]);
  assert.equal(session.deltaCount, 1);
  assert.equal(scheduler.metrics.syncFlushCount, 1);

  // Explicit flush after a child-only mark also runs one pass and updates the rect.
  scheduler.markLayout('child', [{ x: 0, y: 0, w: 32, h: 12 }]);
  const summary = scheduler.flush('after-child-mark');
  assert.equal(summary.iterations, 1);
  assert.equal(summary.processed, 1);
  assert.equal(session.deltaCount, 2);
  assert.deepEqual(scheduler.getRect('child'), { x: 12, y: 23, w: 32, h: 12 });
  assert.equal(scheduler.metrics.syncFlushCount, 1, 'explicit flush already committed; read adds no sync flush');
});

test('M1347 child leaf node in one record: marking the leaf dirty flushes once and updates only the leaf rect', () => {
  const session = createMockSession({
    delta: (ops) => {
      const op = ops[ops.length - 1];
      return { status: 0, boxes: [{ id: 102, rect: [op.x, op.y, op.w, op.h] }] };
    },
  });
  const scheduler = new LayoutScheduler({ session });
  registerLeafTreeRecord(scheduler);

  assert.deepEqual(scheduler.getRect('card', 0), { x: 5, y: 7, w: 200, h: 100 });
  assert.deepEqual(scheduler.getRect('card', 1), { x: 15, y: 57, w: 80, h: 20 });

  scheduler.markStyleChange('card', {
    kind: 'layout',
    ops: [{ nodeId: 102, x: 40, y: 12, w: 90, h: 24 }],
  });
  assert.equal(scheduler.getInstance('card').dirtyLevel, DIRTY_LAYOUT);
  assert.equal(session.deltaCount, 0);

  const leaf = scheduler.getRect('card', 1);
  assert.equal(session.deltaCount, 1);
  assert.equal(scheduler.metrics.syncFlushCount, 1);
  assert.deepEqual(leaf, { x: 45, y: 19, w: 90, h: 24 });
  assert.equal(scheduler.getInstance('card').dirtyLevel, DIRTY_CLEAN);
  assert.deepEqual(scheduler.getRect('card', 0), { x: 5, y: 7, w: 200, h: 100 },
    'root node rect is untouched by a leaf-only delta entry');
  assert.equal(session.deltaCount, 1, 'clean reads after commit run zero passes');

  // getRelativeRect is also a sync-read flush path for a dirty leaf.
  scheduler.markDirty('card', 'layout', [{ nodeId: 102, x: 0, y: 0, w: 50, h: 10 }]);
  const rel = scheduler.getRelativeRect('card', 1);
  assert.equal(session.deltaCount, 2);
  assert.equal(scheduler.metrics.syncFlushCount, 2);
  assert.equal(scheduler.metrics.lastSyncFlushApi, 'getRelativeRect');
  assert.deepEqual(rel, { x: 0, y: 0, w: 50, h: 10 });
  assert.deepEqual(scheduler.getAbsoluteRects('card'), Float32Array.of(5, 7, 200, 100, 5, 7, 50, 10));
  assert.equal(scheduler.metrics.syncFlushCount, 2, 'getAbsoluteRects after commit needs no flush');
});

test('M1347 multiple dirty marks before flush coalesce into ONE layout pass with every op preserved', () => {
  const session = createMockSession({
    delta: (ops) => ({ status: 0, boxes: [{ id: 11, rect: [1, 2, 30, 40] }] }),
  });
  const scheduler = new LayoutScheduler({ session });
  registerRootAndChild(scheduler);

  scheduler.markLayout('child', [{ tag: 'op-0' }]);
  scheduler.markLayout('child', [{ tag: 'op-1' }]);
  scheduler.markDirty('child', DIRTY_LAYOUT, [{ tag: 'op-2' }]);
  scheduler.markStyleChange('child', { kind: 'field', ops: [{ prop: 'opacity', value: '0.5' }] });
  scheduler.markGeomChange('child');

  assert.equal(scheduler.layoutQueue.size, 1);
  assert.equal(scheduler.fieldQueue.has('child'), true);
  assert.equal(scheduler.geomQueue.has('child'), true);
  assert.equal(scheduler.metrics.coalescedWrites, 2);
  assert.equal(scheduler.metrics.dedupedMarks, 2);
  assert.equal(session.deltaCount, 0);

  const summary = scheduler.flush('coalesced-child');
  assert.equal(session.deltaCount, 1, 'four LAYOUT marks on the child collapse into a single delta pass');
  assert.equal(session.fullCount, 0);
  assert.deepEqual(session.calls.delta[0].map((op) => op.tag), ['op-0', 'op-1', 'op-2'],
    'all layout ops reach the kernel in order in the one delta');
  assert.equal(summary.iterations, 1);
  assert.equal(summary.processed, 1);
  assert.equal(summary.kernelCalls, 1);
  assert.equal(scheduler.getInstance('child').dirtyLevel, DIRTY_CLEAN);
  assert.equal(scheduler.getInstance('child').dirtyMask, 0);
  assert.equal(scheduler.layoutQueue.size, 0);
  assert.equal(scheduler.fieldQueue.size, 0);
  assert.equal(scheduler.geomQueue.size, 0);
  assert.equal(scheduler.metrics.fieldOnlySkips, 0, 'field bit is cleared by the same layout commit');
  assert.equal(scheduler.metrics.geomOnlySkips, 0, 'geom bit is cleared by the same layout commit');
  assert.deepEqual(scheduler.getRect('child'), { x: 13, y: 25, w: 30, h: 40 });

  // Multiple marks on distinct instances coalesce per instance (one pass each, depth order).
  const order = [];
  const multiSession = createMockSession({
    delta: (ops) => {
      order.push(ops.map((op) => op.tag).join(','));
      return { status: 0, boxes: ops[0].nodeId === 1 ? [{ id: 1, rect: [0, 0, 200, 120] }] : [{ id: 11, rect: [4, 6, 24, 24] }] };
    },
  });
  const multi = new LayoutScheduler({ session: multiSession });
  registerRootAndChild(multi);
  multi.markLayout('child', [{ tag: 'c0' }]);
  multi.markLayout('child', [{ tag: 'c1' }]);
  multi.markLayout('root', [{ tag: 'r0' }]);
  multi.markLayout('root', [{ tag: 'r1' }]);
  multi.markLayout('root', [{ tag: 'r2' }]);
  const multiSummary = multi.flush('coalesced-multi');
  assert.equal(multiSession.deltaCount, 2, 'two dirty instances -> two passes total, not five');
  assert.equal(multiSummary.iterations, 1, 'both instances resolve in one flush iteration');
  assert.deepEqual(order, ['r0,r1,r2', 'c0,c1'], 'root (depth 0) flushes before child (depth 1)');
  assert.equal(multi.getInstance('root').dirtyLevel, DIRTY_CLEAN);
  assert.equal(multi.getInstance('child').dirtyLevel, DIRTY_CLEAN);

  // Batch window coalesces too: zero passes until batch end, then one pass.
  const batchSession = createMockSession({
    delta: () => ({ status: 0, boxes: [{ id: 11, rect: [4, 6, 24, 24] }] }),
  });
  const batched = new LayoutScheduler({ session: batchSession });
  registerRootAndChild(batched);
  batched.batch(() => {
    for (let i = 0; i < 5; i += 1) batched.markLayout('child', [{ tag: `b${i}` }]);
    assert.equal(batchSession.deltaCount, 0);
  });
  assert.equal(batchSession.deltaCount, 1);
  assert.deepEqual(batchSession.calls.delta[0].map((op) => op.tag), ['b0', 'b1', 'b2', 'b3', 'b4']);
  assert.equal(batched.getInstance('child').dirtyLevel, DIRTY_CLEAN);
});

test('M1347 clean state flush runs 0 passes (no wasted relayout)', () => {
  const session = createMockSession();
  const scheduler = new LayoutScheduler({ session });
  registerRootAndChild(scheduler);

  const clean1 = scheduler.flush('clean-1');
  const clean2 = scheduler.flush('clean-2');
  for (const summary of [clean1, clean2]) {
    assert.equal(summary.iterations, 0);
    assert.equal(summary.processed, 0);
    assert.equal(summary.kernelCalls, 0);
    assert.equal(summary.kernelDeltaCalls, 0);
    assert.equal(summary.fullFallbacks, 0);
    assert.equal(summary.loopLimitReached, false);
    assert.deepEqual(summary.failedInstanceIds, []);
  }
  assert.equal(session.deltaCount, 0);
  assert.equal(session.fullCount, 0);
  assert.equal(session.kernelStepCount, 0);
  assert.equal(scheduler.flushCount, 0);
  assert.equal(scheduler.metrics.syncFlushCount, 0);
  assert.deepEqual(scheduler.getRect('child'), { x: 16, y: 29, w: 24, h: 24 });
  assert.equal(scheduler.metrics.syncFlushCount, 0);

  // One dirty pass, then clean flushes and reads stay at zero extra kernel work.
  scheduler.markLayout('child', [{ tag: 'once' }]);
  const dirty = scheduler.flush('dirty-once');
  assert.equal(dirty.iterations, 1);
  assert.equal(dirty.processed, 1);
  assert.equal(session.deltaCount, 1);
  assert.equal(scheduler.flushCount, 1);

  const after1 = scheduler.flush('clean-after');
  const after2 = scheduler.flush('clean-after-2');
  assert.equal(after1.iterations, 0);
  assert.equal(after2.iterations, 0);
  assert.equal(after1.processed, 0);
  assert.equal(after2.processed, 0);
  assert.equal(after1.kernelCalls, 0);
  assert.equal(after2.kernelCalls, 0);
  assert.equal(session.deltaCount, 1);
  assert.equal(session.fullCount, 0);
  assert.equal(scheduler.flushCount, 1, 'clean flush does not bump flushCount');
  assert.deepEqual(scheduler.getRect('child'), { x: 13, y: 25, w: 30, h: 40 });
  assert.equal(scheduler.metrics.syncFlushCount, 0, 'clean read after commit runs no sync flush');

  // Field-only dirty work consumes zero kernel passes even when flushed.
  scheduler.markStyleChange('child', { kind: 'field', ops: [{ prop: 'opacity', value: '0.25' }] });
  assert.equal(scheduler.getInstance('child').dirtyLevel, DIRTY_FIELD);
  scheduler.flush('field-only');
  assert.equal(scheduler.metrics.fieldOnlySkips, 1);
  assert.equal(session.deltaCount, 1, 'field-only flush never calls sendDelta');
  assert.equal(session.fullCount, 0);
  assert.equal(scheduler.getInstance('child').dirtyLevel, DIRTY_CLEAN);
});

test('M1347 marking dirty DURING a layout pass queues a follow-up pass and never leaves dirty with a clean flag', () => {
  // 1) Reentrant layout mark from inside sendDelta on the same child.
  const observed = [];
  let pass = 0;
  const session = createMockSession({
    delta: (ops) => {
      pass += 1;
      const entry = {
        pass,
        dirtyLevel: scheduler.getInstance('child').dirtyLevel,
        inFlightQueueEntry: scheduler.layoutQueue.has('child'),
        ops: ops.map((op) => op.tag),
      };
      observed.push(entry);
      if (pass === 1) {
        scheduler.markLayout('child', [{ tag: 'during-pass' }]);
        entry.requeuedAfterMark = scheduler.layoutQueue.has('child');
        return { status: 0, boxes: [{ id: 11, rect: [1, 1, 10, 10] }] };
      }
      return { status: 0, boxes: [{ id: 11, rect: [2, 2, 20, 20] }] };
    },
  });
  const scheduler = new LayoutScheduler({ session });
  registerRootAndChild(scheduler);

  scheduler.markLayout('child', [{ tag: 'initial' }]);
  const summary = scheduler.flush('reentrant-delta');
  assert.deepEqual(observed, [
    { pass: 1, dirtyLevel: DIRTY_LAYOUT, inFlightQueueEntry: false, ops: ['initial'], requeuedAfterMark: true },
    { pass: 2, dirtyLevel: DIRTY_LAYOUT, inFlightQueueEntry: false, ops: ['during-pass'] },
  ], 'record stays LAYOUT-dirty while the in-flight pass runs; a mark during the pass re-queues it for the follow-up');
  assert.equal(summary.iterations, 2);
  assert.equal(summary.loopLimitReached, false);
  assert.equal(session.deltaCount, 2, 'dirty mark during the pass schedules exactly one follow-up delta');
  assert.equal(session.fullCount, 0);
  assert.equal(scheduler.metrics.marksDuringFlush >= 1, true);
  assert.equal(scheduler.getInstance('child').dirtyLevel, DIRTY_CLEAN);
  assert.equal(scheduler.getInstance('child').dirtyMask, 0);
  assert.equal(scheduler.getInstance('child').pendingDeltaOps.length, 0);
  assert.equal(scheduler.layoutQueue.has('child'), false);
  assert.deepEqual(scheduler.getRect('child'), { x: 14, y: 25, w: 20, h: 20 });
  assert.equal(session.deltaCount, 2, 'follow-up committed clean; read adds no pass');

  // 2) Reentrant layout mark from the onBoxesCommitted observer after the commit.
  let commits = 0;
  let observerSessionPass = 0;
  const observerSession = createMockSession({
    delta: () => {
      observerSessionPass += 1;
      return { status: 0, boxes: [{ id: 11, rect: observerSessionPass === 1 ? [3, 3, 10, 10] : [4, 4, 30, 30] }] };
    },
  });
  const observedScheduler = new LayoutScheduler({
    session: observerSession,
    onBoxesCommitted: (event) => {
      if (event.instanceId !== 'child') return;
      commits += 1;
      if (commits === 1) {
        assert.equal(observedScheduler.getInstance('child').dirtyLevel, DIRTY_CLEAN,
          'observer runs after the pass cleaned the record');
        assert.equal(observedScheduler.layoutQueue.has('child'), false);
        observedScheduler.markLayout('child', [{ tag: 'from-observer' }]);
        assert.equal(observedScheduler.getInstance('child').dirtyLevel, DIRTY_LAYOUT);
        assert.equal(observedScheduler.layoutQueue.has('child'), true);
      }
    },
  });
  registerRootAndChild(observedScheduler);
  observedScheduler.markLayout('child', [{ tag: 'first' }]);
  observedScheduler.flush('reentrant-observer');
  assert.equal(commits, 2);
  assert.equal(observerSession.deltaCount, 2);
  assert.deepEqual(observerSession.calls.delta[1].map((op) => op.tag), ['from-observer']);
  assert.equal(observedScheduler.getInstance('child').dirtyLevel, DIRTY_CLEAN);
  assert.equal(observedScheduler.layoutQueue.size, 0);
  assert.deepEqual(observedScheduler.getRect('child'), { x: 16, y: 27, w: 30, h: 30 });

  // 3) Reentrant mark of a child during its ancestor's layout pass is processed in the same flush.
  const childSession = createMockSession({
    delta: (ops) => {
      if (ops[0].tag === 'root-op') {
        childScheduler.markLayout('child', [{ tag: 'from-root' }]);
        return { status: 0, boxes: [{ id: 1, rect: [0, 0, 200, 120] }] };
      }
      return { status: 0, boxes: [{ id: 11, rect: [6, 6, 18, 18] }] };
    },
  });
  const childScheduler = new LayoutScheduler({ session: childSession });
  registerRootAndChild(childScheduler);
  childScheduler.markLayout('root', [{ tag: 'root-op' }]);
  const crossSummary = childScheduler.flush('reentrant-other-instance');
  assert.equal(childSession.deltaCount, 2);
  assert.deepEqual(childSession.calls.delta.map((ops) => ops.map((op) => op.tag)), [['root-op'], ['from-root']]);
  assert.equal(crossSummary.iterations, 2, 'child work raised during the root pass is processed in the same flush (next iteration)');
  assert.equal(childScheduler.getInstance('root').dirtyLevel, DIRTY_CLEAN);
  assert.equal(childScheduler.getInstance('child').dirtyLevel, DIRTY_CLEAN);

  // 4) Loop limit while still dirty: queue and dirty flags are retained, never reported clean.
  let rearm = true;
  let limitPass = 0;
  const limitSession = createMockSession({
    delta: () => {
      limitPass += 1;
      if (rearm) schedulerLimit.markLayout('child', [{ tag: `again-${limitPass}` }]);
      return { status: 0, boxes: [{ id: 11, rect: [1, 1, 10, 10] }] };
    },
  });
  const schedulerLimit = new LayoutScheduler({ session: limitSession, maxFlushIterations: 2 });
  registerRootAndChild(schedulerLimit);
  schedulerLimit.markLayout('child', [{ tag: 'start' }]);
  const limited = schedulerLimit.flush('loop-limit');
  const pendingRecord = schedulerLimit.getInstance('child');
  assert.equal(limited.loopLimitReached, true);
  assert.equal(limited.iterations, 2);
  assert.equal(limitSession.deltaCount, 2);
  assert.equal(schedulerLimit.metrics.flushLoopLimitHits, 1);
  assert.equal(pendingRecord.dirtyLevel, DIRTY_LAYOUT, 'record is still dirty, not falsely clean');
  assert.equal(pendingRecord.dirtyMask & 0x04, 0x04);
  assert.equal(schedulerLimit.layoutQueue.has('child'), true);
  assert.equal(pendingRecord.pendingDeltaOps.length, 1);
  assert.equal(pendingRecord.pendingDeltaOps[0].tag, 'again-2');

  rearm = false;
  const drained = schedulerLimit.flush('drain-after-limit');
  assert.equal(drained.loopLimitReached, false);
  assert.equal(drained.iterations, 1);
  assert.equal(limitSession.deltaCount, 3);
  assert.deepEqual(limitSession.calls.delta[2].map((op) => op.tag), ['again-2']);
  assert.equal(schedulerLimit.getInstance('child').dirtyLevel, DIRTY_CLEAN);
  assert.equal(schedulerLimit.layoutQueue.size, 0);
});

test('M1347 dispose/teardown stops pending callbacks and drops queued work', () => {
  // 1) Batch token dispose() is a one-shot finalizer: it flushes pending work
  //    exactly once, then stops any further callbacks from the disposed token.
  const tokenEvents = [];
  const tokenSession = createMockSession({
    delta: () => ({ status: 0, boxes: [{ id: 11, rect: [8, 9, 16, 17] }] }),
  });
  const tokenStore = makeCommitStore(tokenEvents);
  const tokenScheduler = new LayoutScheduler({
    session: tokenSession,
    geometryStore: tokenStore,
    onBoxesCommitted: (event) => tokenEvents.push(`observer:${event.instanceId}:${event.kind}`),
  });
  registerRootAndChild(tokenScheduler);

  const token = tokenScheduler.beginBatch();
  assert.equal(token.active, true);
  assert.equal(tokenScheduler.batchDepth, 1);
  tokenScheduler.markLayout('child', [{ tag: 'batched' }]);
  assert.equal(tokenSession.deltaCount, 0);
  assert.deepEqual(tokenEvents, []);

  token.dispose();
  assert.equal(token.active, false);
  assert.equal(tokenScheduler.batchDepth, 0);
  assert.equal(tokenSession.deltaCount, 1);
  assert.deepEqual(tokenEvents, ['observer:child:delta', 'store:child:delta'],
    'token.dispose() commits the pending child pass and emits each callback once');

  token.dispose();
  token.end();
  token.release();
  tokenScheduler.flush('after-token-dispose');
  tokenScheduler.getRect('child');
  assert.equal(tokenScheduler.batchDepth, 0);
  assert.equal(tokenSession.deltaCount, 1, 'disposed token cannot trigger more passes');
  assert.equal(tokenEvents.length, 2, 'disposed token cannot trigger more callbacks');

  // 2) Per-instance dispose (unregisterInstance) drops queued work and silences
  //    both commit observers for that instance while live records keep working.
  const events = [];
  const session = createMockSession({
    delta: (ops) => {
      if (ops[0].nodeId === 1) return { status: 0, boxes: [{ id: 1, rect: [0, 0, 200, 120] }] };
      return { status: 0, boxes: [{ id: 11, rect: [1, 2, 30, 40] }] };
    },
  });
  const store = makeCommitStore(events);
  const scheduler = new LayoutScheduler({
    session,
    geometryStore: store,
    onBoxesCommitted: (event) => events.push(`observer:${event.instanceId}:${event.kind}`),
  });
  registerRootAndChild(scheduler);

  scheduler.markLayout('child', [{ tag: 'pending-child' }]);
  assert.equal(scheduler.layoutQueue.has('child'), true);

  scheduler.unregisterInstance('child');
  assert.equal(scheduler.layoutQueue.has('child'), false);
  assert.equal(scheduler.originQueue.has('child'), false);
  assert.equal(scheduler.fieldQueue.has('child'), false);
  assert.equal(scheduler.geomQueue.has('child'), false);
  assert.equal(scheduler.records.has('child'), false);
  assert.equal(store.backing.has('child'), false);

  const afterDispose = scheduler.flush('after-child-dispose');
  assert.equal(afterDispose.iterations, 0);
  assert.equal(afterDispose.processed, 0);
  assert.equal(afterDispose.kernelCalls, 0);
  assert.equal(session.deltaCount, 0, 'disposed child queued work never reaches the kernel');
  assert.equal(session.fullCount, 0);
  assert.deepEqual(events, [], 'no commit callback fires for the disposed child');
  assert.throws(() => scheduler.getRect('child'), /unknown instanceId/);
  assert.equal(scheduler.metrics.syncFlushCount, 0);

  scheduler.markLayout('root', [{ nodeId: 1 }]);
  const liveFlush = scheduler.flush('live-root');
  assert.equal(liveFlush.iterations, 1);
  assert.equal(session.deltaCount, 1);
  assert.deepEqual(events, ['observer:root:delta', 'store:root:delta']);
  assert.equal(scheduler.getInstance('root').dirtyLevel, DIRTY_CLEAN);
});
