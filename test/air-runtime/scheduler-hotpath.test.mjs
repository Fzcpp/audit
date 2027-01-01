// M667 hotpath tests for src/air-runtime/scheduler.mjs: idle stats allocation
// elimination plus equivalence of reason normalization, cancellation, stale
// callbacks and re-entrant scheduling against the documented contract.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFrameScheduler } from '../../src/air-runtime/scheduler.mjs';

function createFakeHost() {
  let next = 1;
  const pending = new Map();
  const cancelled = [];
  const requestedCallbacks = [];
  return {
    pending,
    cancelled,
    requestedCallbacks,
    requestFrame(cb) {
      const handle = next++;
      requestedCallbacks.push(cb);
      pending.set(handle, cb);
      return handle;
    },
    cancelFrame(handle) {
      cancelled.push(handle);
      pending.delete(handle);
    },
    fire(handle, ts) {
      const cb = pending.get(handle);
      pending.delete(handle);
      cb(ts);
    },
    onlyHandle() {
      return [...pending.keys()][0];
    },
  };
}

test('hotpath: idle stats snapshot is shared, frozen and allocation-free', () => {
  const host = createFakeHost();
  const seen = [];
  const scheduler = createFrameScheduler({
    requestFrame: (cb) => host.requestFrame(cb),
    cancelFrame: (h) => host.cancelFrame(h),
    onFrame: (ts) => seen.push(ts),
  });
  const first = scheduler.getStats();
  assert.deepEqual(first, { scheduled: 0, coalesced: 0, framesExecuted: 0, lastReason: null });
  assert.equal(Object.isFrozen(first), true);
  assert.equal(scheduler.getStats(), first, 'idle getStats reuses the shared snapshot');
  assert.equal(scheduler.stats, first, 'idle stats getter reuses the shared snapshot');
  assert.equal(scheduler.tick(16), false, 'idle manual tick is a no-op');
  assert.equal(scheduler.getStats(), first, 'idle tick allocates no new snapshot');
  assert.deepEqual(seen, []);
  assert.equal(host.requestedCallbacks.length, 0, 'idle never requests a host frame');
  const manual = createFrameScheduler({ onFrame: () => {} });
  assert.equal(manual.getStats(), first, 'shared across idle scheduler instances');
});

test('hotpath: active stats are fresh plain snapshots; caller mutation is isolated', () => {
  const scheduler = createFrameScheduler({ onFrame: () => {}, now: () => 0 });
  scheduler.markDirty('layout');
  const a = scheduler.getStats();
  const b = scheduler.getStats();
  assert.deepEqual(a, { scheduled: 1, coalesced: 0, framesExecuted: 0, lastReason: 'layout' });
  assert.notEqual(a, b);
  assert.equal(Object.isFrozen(a), false);
  a.scheduled = 999;
  assert.equal(scheduler.getStats().scheduled, 1, 'mutating a snapshot cannot touch scheduler state');
  assert.deepEqual(scheduler.stats, { scheduled: 1, coalesced: 0, framesExecuted: 0, lastReason: 'layout' });
  assert.equal(scheduler.tick(5), true);
  assert.deepEqual(scheduler.getStats(), { scheduled: 1, coalesced: 0, framesExecuted: 1, lastReason: 'layout' });
});

test('hotpath: reason normalization matches String/null semantics and coalescing', () => {
  const ran = [];
  const scheduler = createFrameScheduler({ onFrame: (ts) => ran.push(ts), now: () => 0 });
  assert.equal(scheduler.markDirty('frame'), true);
  assert.equal(scheduler.getStats().lastReason, 'frame');
  assert.equal(scheduler.markDirty(undefined), false);
  assert.equal(scheduler.markDirty(null), false);
  assert.equal(scheduler.getStats().lastReason, 'frame', 'nullish coalesced reasons keep the previous reason');
  assert.equal(scheduler.markDirty(7), false);
  assert.equal(scheduler.getStats().lastReason, '7');
  assert.equal(scheduler.getStats().coalesced, 3);
  assert.equal(scheduler.tick(10), true);
  assert.equal(scheduler.markDirty(), true);
  assert.equal(scheduler.getStats().lastReason, null);
  assert.equal(scheduler.tick(20), true);
  assert.deepEqual(ran, [10, 20]);
  assert.deepEqual(scheduler.getStats(), { scheduled: 2, coalesced: 3, framesExecuted: 2, lastReason: null });
});

test('hotpath: failed requestFrame keeps its reason and never returns the frozen idle snapshot', () => {
  let shouldThrow = true;
  const scheduler = createFrameScheduler({
    requestFrame: () => {
      if (shouldThrow) throw new Error('host request failed');
      return 9;
    },
    cancelFrame: () => {},
    onFrame: () => {},
  });
  assert.throws(() => scheduler.markDirty('dirty'), /host request failed/);
  const failed = scheduler.getStats();
  assert.deepEqual(failed, { scheduled: 0, coalesced: 0, framesExecuted: 0, lastReason: 'dirty' });
  assert.equal(Object.isFrozen(failed), false);
  assert.notEqual(failed, scheduler.getStats(), 'a recorded reason disqualifies the shared zero snapshot');
  assert.equal(scheduler.isPending(), false, 'failed registration rolls the claim back');
  shouldThrow = false;
  assert.equal(scheduler.markDirty('retry'), true);
  assert.deepEqual(scheduler.getStats(), { scheduled: 1, coalesced: 0, framesExecuted: 0, lastReason: 'retry' });
  assert.equal(scheduler.tick(3), true);
  assert.deepEqual(scheduler.getStats(), { scheduled: 1, coalesced: 0, framesExecuted: 1, lastReason: 'retry' });
});

test('hotpath: cancel paths never invoke onFrame and per-request callbacks stay distinct', () => {
  const host = createFakeHost();
  const seen = [];
  const scheduler = createFrameScheduler({
    requestFrame: (cb) => host.requestFrame(cb),
    cancelFrame: (h) => host.cancelFrame(h),
    onFrame: (ts) => seen.push(ts),
  });
  scheduler.markDirty('one');
  const cb1 = host.requestedCallbacks[0];
  const h1 = host.onlyHandle();
  assert.equal(scheduler.stop(), true);
  assert.deepEqual(host.cancelled, [h1]);
  assert.equal(scheduler.isPending(), false);
  assert.equal(scheduler.stop(), false);
  cb1(16.6);
  assert.deepEqual(seen, [], 'stale callback raced past cancelFrame stays inert');
  assert.equal(scheduler.markDirty('two'), true);
  const cb2 = host.requestedCallbacks[1];
  assert.notEqual(cb2, cb1, 'each host request carries its own identity-bound callback');
  assert.equal(scheduler.takePending(), true, 'takePending claims the pending frame');
  assert.equal(scheduler.isPending(), false);
  cb1(33.2);
  cb2(49.8);
  assert.deepEqual(seen, [], 'both cancelled callbacks stay inert');
  assert.equal(scheduler.tick(60), false, 'nothing pending after takePending');
  assert.equal(scheduler.markDirty('three'), true);
  host.fire(host.onlyHandle(), 66.4);
  assert.deepEqual(seen, [66.4]);
  assert.deepEqual(scheduler.getStats(), { scheduled: 3, coalesced: 0, framesExecuted: 1, lastReason: 'three' });
});

test('hotpath: re-entrant markDirty inside onFrame runs on the next frame only', () => {
  const host = createFakeHost();
  const events = [];
  const scheduler = createFrameScheduler({
    requestFrame: (cb) => host.requestFrame(cb),
    cancelFrame: (h) => host.cancelFrame(h),
    onFrame: (ts) => {
      events.push(`frame:${ts}`);
      if (ts === 16) {
        events.push(`mark1:${scheduler.markDirty('again-1')}`);
        events.push(`mark2:${scheduler.markDirty('again-2')}`);
        events.push(`pending:${scheduler.isPending()}`);
      }
    },
  });
  scheduler.markDirty('first');
  host.fire(host.onlyHandle(), 16);
  assert.deepEqual(
    events,
    ['frame:16', 'mark1:true', 'mark2:false', 'pending:true'],
    'no re-entrant frame inside the same tick',
  );
  assert.equal(scheduler.isPending(), true);
  assert.equal(host.pending.size, 1, 'exactly one follow-up host request');
  host.fire(host.onlyHandle(), 32);
  assert.deepEqual(events, ['frame:16', 'mark1:true', 'mark2:false', 'pending:true', 'frame:32']);
  assert.deepEqual(scheduler.getStats(), { scheduled: 2, coalesced: 1, framesExecuted: 2, lastReason: 'again-2' });
  assert.equal(scheduler.isPending(), false);
});

test('hotpath: monotonic timestamp clamp and manual-mode stale tick unchanged', () => {
  let nowValue = 100;
  const seen = [];
  const scheduler = createFrameScheduler({
    onFrame: (ts) => seen.push(ts),
    now: () => nowValue,
  });
  scheduler.markDirty('a');
  assert.equal(scheduler.tick(50), true);
  scheduler.markDirty('b');
  assert.equal(scheduler.tick(40), true, 'backwards host timestamp is clamped, not rejected');
  scheduler.markDirty('c');
  nowValue = 90;
  assert.equal(scheduler.tick(Number.NaN), true, 'non-finite host timestamp falls back to now()');
  scheduler.markDirty('d');
  assert.equal(scheduler.stop(), true);
  assert.equal(scheduler.tick(200), false, 'stale manual tick after stop() is a no-op');
  assert.deepEqual(seen, [50, 50, 90]);
  assert.deepEqual(scheduler.getStats(), { scheduled: 4, coalesced: 0, framesExecuted: 3, lastReason: 'd' });
});
