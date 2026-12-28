import test from 'node:test';
import assert from 'node:assert/strict';

import { createLayoutScheduler } from '../../src/layout-scheduler/scheduler.mjs';
import { createSyncReadGuard } from '../../src/event-geometry/sync-read-guard.mjs';

// M1349 reentrancy suite for the sync layout read guard.
// Mission scenario: layout measurement (scheduler.flush -> kernel session)
// calls getBoundingClientRect -> sync read guard -> layout, i.e. a nested
// guarded read while the outer flush is still running. The nested read must
// never drive a recursive flush (flush-on-flush causes infinite recursion or
// corrupted in-progress layout state); the guard flag (readDepth) must
// ALWAYS reset even when the callback throws (try/finally in the test).
//
// Existing surface already covered elsewhere (sync-read-guard.test.mjs,
// sync-read-guard-exception-safety.test.mjs): clean reads, dirty flush
// counts, flush failure wrapping, metrics hook isolation, install rollback.
// These tests pin the reentrancy-specific contract:
//   1. outer guard run whose callback performs a normal read -> allowed
//   2. nested guarded read during an active flush does NOT re-run the
//      underlying layout flush recursively (flushCalls stays 1)
//   3. guard flag ALWAYS resets on throw; a subsequent top-level read
//      runs the flush normally after the exception
//   4. cross-instance / clean nested reads during a flush do not flush
//
// Self-contained fake scheduler: deliberately NOT the real LayoutScheduler,
// because the reentrancy point is the guard boundary itself. The fake
// reproduces the exact collaborator contract the guard consumes
// (flushing flag, flush(reason), getRect/getClientRects, records queues)
// and lets the flush callback re-enter the guard synchronously, which the
// real scheduler only does via kernel session callbacks that cannot be
// scripted from here. Real-scheduler coverage stays in the sibling suites.

function makeRecord(instanceId, width, extra = {}) {
  return {
    instanceId,
    dirtyLevel: extra.dirtyLevel ?? 3,
    dirtyMask: extra.dirtyMask ?? 0x04,
    faulted: false,
    l3FallbackPending: false,
    needsLayoutRetry: false,
    originDirty: false,
    parentInstanceId: extra.parentInstanceId ?? null,
    relativeRects: [0, 0, width, 40],
    absoluteRects: Float32Array.of(0, 0, width, 40),
    width,
    height: 40,
    borderLeft: 0,
    borderTop: 0,
  };
}

function makeFakeScheduler(records, onFlush) {
  const scheduler = {
    flushing: false,
    flushCalls: 0,
    batchDepth: 0,
    metrics: { syncFlushCount: 0 },
    records: new Map(records.map((rec) => [rec.instanceId, rec])),
    layoutQueue: new Set(),
    geomQueue: new Set(),
    originQueue: new Set(),
    fieldQueue: new Set(),
    flush(reason) {
      this.flushCalls += 1;
      assert.equal(reason, 'geometry-read');
      this.flushing = true;
      try {
        if (onFlush) onFlush(this);
      } finally {
        this.flushing = false;
      }
      for (const rec of this.records.values()) {
        rec.dirtyLevel = 0;
        rec.dirtyMask = 0;
        rec.width = rec.flushedWidth ?? rec.width;
      }
      this.layoutQueue.clear();
      this.geomQueue.clear();
      this.originQueue.clear();
      return { processed: 1, kernelCalls: 1, failedInstanceIds: [] };
    },
    getRect(instanceId) {
      const rec = this.records.get(instanceId);
      return {
        x: 0, y: 0, width: rec.width, height: rec.height,
        left: 0, top: 0, right: rec.width, bottom: rec.height,
      };
    },
    getClientRects(instanceId) {
      const rec = this.records.get(instanceId);
      return [this.getRect(instanceId)];
    },
    getInstance(instanceId) {
      return this.records.get(instanceId) || null;
    },
    getInstanceRecord(instanceId) {
      return this.records.get(instanceId) || null;
    },
  };
  return scheduler;
}

function reDirty(rec, flushedWidth) {
  rec.dirtyLevel = 3;
  rec.dirtyMask = 0x04;
  if (flushedWidth !== undefined) rec.flushedWidth = flushedWidth;
}

test('M1349 outer guard run callback performs a normal read (clean + dirty), depth balanced', () => {
  const rec = makeRecord('inst-1', 100);
  rec.flushedWidth = 180;
  const scheduler = makeFakeScheduler([rec]);
  const guard = createSyncReadGuard({ scheduler });

  // Dirty outer read: flushes exactly once, returns the fresh box.
  assert.equal(guard.readDepth, 0);
  assert.equal(guard.offsetWidth('inst-1'), 180);
  assert.equal(scheduler.flushCalls, 1);
  assert.equal(guard.syncFlushCount, 1);
  assert.equal(guard.readDepth, 0, 'outer dirty read exits at depth 0');

  // Clean outer read inside a caller callback: allowed, no extra flush.
  let innerWidth = null;
  let innerDepth = null;
  function callerCallback() {
    innerDepth = guard.readDepth;
    innerWidth = guard.offsetWidth('inst-1');
  }
  callerCallback();
  assert.equal(innerWidth, 180, 'normal nested-by-caller read returns the committed box');
  assert.equal(innerDepth, 0, 'caller callback itself is not inside a guarded read');
  assert.equal(scheduler.flushCalls, 1, 'clean normal read does not flush again');
  assert.equal(guard.cleanReadHits, 1);
  assert.equal(guard.readDepth, 0);
});

test('M1349 nested guarded read during active flush (layout measurement re-entry) does NOT re-run flush recursively', () => {
  let guardRef = null;
  let nestedErr = null;
  let nestedWidth = null;
  let depthInFlush = null;
  let depthAfterNestedThrow = null;
  const rec = makeRecord('inst-1', 100);
  rec.flushedWidth = 180;
  const scheduler = makeFakeScheduler([rec], () => {
    // This is the layout measurement callback: the kernel is mid-flush and
    // asks for geometry. The exact recursion the guard must prevent.
    depthInFlush = guardRef.readDepth;
    try {
      nestedWidth = guardRef.offsetWidth('inst-1');
    } catch (err) {
      nestedErr = err;
    }
    depthAfterNestedThrow = guardRef.readDepth;
  });
  const guard = createSyncReadGuard({ scheduler });
  guardRef = guard;

  assert.equal(guard.offsetWidth('inst-1'), 180, 'outer read still receives the flushed fresh box');
  assert.ok(nestedErr, 'nested read during the active flush throws instead of serving geometry');
  assert.match(nestedErr.message, /during active flush/);
  assert.equal(nestedWidth, null, 'nested read returned no stale box');
  assert.equal(depthInFlush, 1, 'outer read holds depth 1 while its flush runs');
  assert.equal(depthAfterNestedThrow, 1, 'nested throw released its depth back to the outer 1 in finally');
  assert.equal(scheduler.flushCalls, 1, 'underlying layout flush ran exactly once -- no recursive re-run');
  assert.equal(guard.syncFlushCount, 1, 'only the outer flush counted');
  assert.equal(guard.readDepth, 0, 'guard flag reset after the nested throw unwinds');
  assert.equal(scheduler.flushing, false);

  // The guard is not wedged: a later dirty cycle flushes exactly once more.
  reDirty(rec, 260);
  assert.equal(guard.offsetWidth('inst-1'), 260);
  assert.equal(scheduler.flushCalls, 2);
  assert.equal(guard.syncFlushCount, 2);
  assert.equal(guard.readDepth, 0);
});

test('M1349 nested getBoundingClientRect during flush via installed element does not recurse', () => {
  let guardRef = null;
  let nestedErr = null;
  const rec = makeRecord('inst-1', 100);
  rec.flushedWidth = 190;
  const scheduler = makeFakeScheduler([rec], () => {
    try {
      el.getBoundingClientRect();
    } catch (err) {
      nestedErr = err;
    }
  });
  const guard = createSyncReadGuard({ scheduler });
  guardRef = guard;
  const el = { instanceId: 'inst-1' };
  guard.install(el);

  assert.equal(el.getBoundingClientRect().width, 190);
  assert.ok(nestedErr, 'installed-getter nested read throws loudly');
  assert.match(nestedErr.message, /during active flush/);
  assert.equal(scheduler.flushCalls, 1, 'no recursive flush through the installed path either');
  assert.equal(guard.readDepth, 0);
});

test('M1349 guard flag ALWAYS resets when the callback throws; subsequent top-level read flushes normally', () => {
  const rec = makeRecord('inst-1', 100);
  rec.flushedWidth = 170;
  let readerThrows = true;
  const scheduler = makeFakeScheduler([rec]);
  const guard = createSyncReadGuard({
    scheduler,
    readNativeRect() {
      if (readerThrows) throw new Error('native rect boom');
      return null;
    },
  });

  // try/catch/finally in the test asserting the reset contract: the throw
  // propagates out of the guarded read, the finally block observes the
  // flag already released by the guard's own finally.
  let caught = null;
  let depthInFinally = null;
  try {
    guard.getBoundingClientRect('inst-1');
  } catch (err) {
    caught = err;
  } finally {
    depthInFinally = guard.readDepth;
  }
  assert.ok(caught, 'throwing native reader propagates');
  assert.match(caught.message, /native rect boom/);
  assert.equal(depthInFinally, 0, 'guard flag reset by the time the caller finally runs');
  assert.equal(guard.readDepth, 0);
  assert.equal(scheduler.flushing, false, 'flush flag released even though the reader threw after it');
  assert.equal(scheduler.flushCalls, 1, 'the outer flush did run before the reader threw');

  // Subsequent top-level read after the exception flushes normally.
  readerThrows = false;
  rec.flushedWidth = 230;
  reDirty(rec, 230);
  let flushed = null;
  try {
    flushed = guard.getBoundingClientRect('inst-1');
  } finally {
    assert.equal(guard.readDepth, 0, 'flag reset again after the recovery read');
  }
  assert.equal(flushed.width, 230, 'top-level read after the throw returns fresh flushed geometry');
  assert.equal(scheduler.flushCalls, 2, 'recovery read ran the underlying flush normally');
  assert.equal(guard.syncFlushCount, 2);
});

test('M1349 uncaught nested read during flush surfaces as SyncReadFlushError and leaves the guard reusable', () => {
  let guardRef = null;
  let nestedDuringFlush = true;
  const rec = makeRecord('inst-1', 100);
  rec.flushedWidth = 180;
  const scheduler = makeFakeScheduler([rec], () => {
    if (!nestedDuringFlush) return;
    // Uncaught: propagates through scheduler.flush back into the guard.
    guardRef.getBoundingClientRect('inst-1');
  });
  const guard = createSyncReadGuard({ scheduler });
  guardRef = guard;

  let caught = null;
  let depthInFinally = null;
  try {
    guard.offsetWidth('inst-1');
  } catch (err) {
    caught = err;
  } finally {
    depthInFinally = guard.readDepth;
  }
  assert.ok(caught, 'uncaught nested re-entry fails the outer read loudly');
  assert.equal(caught.name, 'SyncReadFlushError');
  assert.match(caught.message, /synchronous flush failed/);
  assert.match(String(caught.cause && caught.cause.message), /during active flush/);
  assert.equal(depthInFinally, 0, 'outer finally observes the flag already reset');
  assert.equal(guard.readDepth, 0);
  assert.equal(scheduler.flushing, false, 'scheduler flushing flag released after the uncaught throw');
  assert.equal(scheduler.flushCalls, 1, 'flush attempted once; the nested read never started a second');
  assert.equal(guard.syncFlushCount, 0, 'failed flush is not counted as a sync flush');

  // Record is still dirty (the fake only clears dirt after onFlush returns,
  // which it never did) -- the next top-level read must flush normally once
  // the re-entering callback stops.
  nestedDuringFlush = false;
  assert.equal(rec.dirtyLevel, 3, 'record stayed dirty across the failed flush');
  assert.equal(guard.offsetWidth('inst-1'), 180);
  assert.equal(scheduler.flushCalls, 2);
  assert.equal(guard.syncFlushCount, 1);
  assert.equal(guard.readDepth, 0);
});

test('M1349 nested clean read of another instance during flush does not flush and returns its box', () => {
  let guardRef = null;
  let nestedRect = null;
  let nestedErr = null;
  const rec1 = makeRecord('inst-1', 100);
  rec1.flushedWidth = 180;
  const rec2 = makeRecord('inst-2', 50, { dirtyLevel: 0, dirtyMask: 0 });
  rec2.flushedWidth = 50;
  const scheduler = makeFakeScheduler([rec1, rec2], () => {
    try {
      nestedRect = guardRef.getBoundingClientRect('inst-2');
    } catch (err) {
      nestedErr = err;
    }
  });
  const guard = createSyncReadGuard({ scheduler });
  guardRef = guard;

  assert.equal(guard.offsetWidth('inst-1'), 180);
  assert.equal(nestedErr, null, 'clean other-instance nested read needs no flush, so it is allowed');
  assert.equal(nestedRect.width, 50);
  assert.equal(scheduler.flushCalls, 1, 'nested clean read caused no recursive flush');
  assert.equal(guard.syncFlushCount, 1);
  assert.equal(guard.cleanReadHits, 1, 'nested clean read counted as a clean hit');
  assert.equal(guard.readDepth, 0);
});

test('M1349 nested read from a native reader callback (no active flush) unwinds depth symmetrically', () => {
  const rec = makeRecord('inst-1', 100, { dirtyLevel: 0, dirtyMask: 0 });
  const scheduler = makeFakeScheduler([rec]);
  let guardRef = null;
  let nativeCalls = 0;
  let nestedOffsetWidth = null;
  const depthsSeen = [];
  const guard = createSyncReadGuard({
    scheduler,
    readNativeRect() {
      nativeCalls += 1;
      depthsSeen.push(guardRef.readDepth);
      if (nativeCalls === 1) {
        // Game code reading geometry from inside a reader callback: legal
        // nesting when no flush is active, must not wedge the depth counter.
        // The nested offsetWidth falls through to the native sentinel (111)
        // because no readNativeOffset is injected on this guard.
        nestedOffsetWidth = guardRef.offsetWidth('inst-1');
      }
      return { x: 0, y: 0, width: 111, height: 44 };
    },
  });
  guardRef = guard;

  assert.equal(guard.getBoundingClientRect('inst-1').width, 111);
  assert.equal(nestedOffsetWidth, 111, 'nested read inside the native callback returned geometry via the native reader');
  assert.deepEqual(depthsSeen, [1, 2], 'depth tracks 1 at the outer read and 2 inside the nested reader');
  assert.equal(nativeCalls, 2, 'nested read consulted the native reader once more');
  assert.equal(scheduler.flushCalls, 0, 'clean nested-by-callback reads never flush');
  assert.equal(guard.readDepth, 0, 'both levels unwound symmetrically');

  // Throwing from the nested callback still resets every level.
  const rec2 = makeRecord('inst-1', 100, { dirtyLevel: 0, dirtyMask: 0 });
  const scheduler2 = makeFakeScheduler([rec2]);
  let guard2Ref = null;
  const guard2 = createSyncReadGuard({
    scheduler: scheduler2,
    readNativeOffset(target, prop) {
      if (prop === 'offsetWidth' && !guard2Ref.__nestedThrown) {
        guard2Ref.__nestedThrown = true;
        return guard2Ref.offsetWidth(target);
      }
      return 100;
    },
  });
  guard2Ref = guard2;
  assert.equal(guard2.offsetWidth('inst-1'), 100);
  assert.equal(guard2.readDepth, 0);
});

test('M1349 real-scheduler nested read during flush depth unwinds (integration)', () => {
  const state = { width: 100 };
  let guardRef = null;
  let nestedErr = null;
  const session = {
    sendDelta(ops) {
      const last = ops[ops.length - 1];
      if (last) state.width = last.styleId;
      // Kernel-side measurement re-entering the guard mid-flush.
      try {
        guardRef.getBoundingClientRect({ instanceId: 'inst-1' });
      } catch (err) {
        nestedErr = err;
      }
      return { status: 0, boxesSoA: Float32Array.of(0, 0, state.width, 40) };
    },
    sendFull() {
      return { status: 0, boxesSoA: Float32Array.of(0, 0, state.width, 40) };
    },
  };
  const scheduler = createLayoutScheduler({ session });
  scheduler.registerInstance({ instanceId: 'inst-1', relativeRects: [0, 0, 100, 40] });
  const guard = createSyncReadGuard({ scheduler });
  guardRef = guard;

  scheduler.markStyleChange('inst-1', { kind: 'layout', ops: [{ op: 0x05, nodeId: 101, styleId: 180 }] });
  assert.equal(guard.offsetWidth('inst-1'), 180, 'outer read receives the fresh box despite the nested attempt');
  assert.ok(nestedErr, 'real-scheduler nested read during flush throws');
  assert.match(nestedErr.message, /during active flush/);
  assert.equal(guard.syncFlushCount, 1, 'no recursive flush counted');
  assert.equal(guard.readDepth, 0, 'flag reset after the integration nested throw');
  assert.equal(scheduler.flushing, false);
});
