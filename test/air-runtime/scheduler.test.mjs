import test from 'node:test';
import assert from 'node:assert/strict';

import { createFrameScheduler } from '../../src/air-runtime/scheduler.mjs';

function makeFakeHost() {
  const requested = [];
  const cancelled = [];
  let nextHandle = 1;
  let totalRequests = 0;
  return {
    requested,
    cancelled,
    get totalRequests() { return totalRequests; },
    requestFrame(cb) {
      const handle = nextHandle++;
      totalRequests += 1;
      requested.push({ handle, cb });
      return handle;
    },
    cancelFrame(handle) {
      cancelled.push(handle);
    },
    runNext(timestamp) {
      const entry = requested.shift();
      if (!entry) throw new Error('no requested frame');
      entry.cb(timestamp);
      return entry.handle;
    },
  };
}

test('scheduler is idle by default: no requestFrame until markDirty', () => {
  const host = makeFakeHost();
  let frames = 0;
  const scheduler = createFrameScheduler({
    requestFrame: (cb) => host.requestFrame(cb),
    cancelFrame: (h) => host.cancelFrame(h),
    onFrame: () => { frames += 1; },
  });
  assert.equal(host.requested.length, 0);
  assert.equal(scheduler.isPending(), false);
  assert.equal(scheduler.tick(100), false, 'tick without pending is a no-op');
  assert.equal(frames, 0);
  assert.deepEqual(scheduler.stats, { scheduled: 0, coalesced: 0, framesExecuted: 0, lastReason: null });
  assert.equal(host.requested.length, 0);
  assert.equal(scheduler.isPending(), false);
});

test('scheduler coalesces repeated markDirty calls into exactly one requestFrame per frame', () => {
  const host = makeFakeHost();
  const seen = [];
  const scheduler = createFrameScheduler({
    requestFrame: (cb) => host.requestFrame(cb),
    cancelFrame: (h) => host.cancelFrame(h),
    onFrame: (ts) => seen.push(ts),
  });
  assert.equal(scheduler.markDirty('dirty'), true);
  assert.equal(scheduler.markDirty('dirty'), false);
  assert.equal(scheduler.markDirty('resize'), false);
  assert.equal(scheduler.markDirty(), false);
  assert.equal(host.requested.length, 1);
  assert.equal(scheduler.isPending(), true);
  assert.deepEqual(scheduler.getStats(), { scheduled: 1, coalesced: 3, framesExecuted: 0, lastReason: 'resize' });

  host.runNext(16.6);
  assert.deepEqual(seen, [16.6]);
  assert.equal(scheduler.isPending(), false);
  assert.equal(scheduler.tick(20), false, 'second tick is stale');
  assert.equal(seen.length, 1);
  assert.deepEqual(scheduler.getStats(), { scheduled: 1, coalesced: 3, framesExecuted: 1, lastReason: 'resize' });

  assert.equal(scheduler.markDirty('next'), true);
  assert.equal(host.requested.length, 1);
  assert.equal(host.totalRequests, 2);
  host.runNext(33.2);
  assert.deepEqual(seen, [16.6, 33.2]);
  assert.deepEqual(scheduler.getStats(), { scheduled: 2, coalesced: 3, framesExecuted: 2, lastReason: 'next' });
});

test('scheduler marks pending before invoking onFrame so re-entrant markDirty schedules the next frame', () => {
  const host = makeFakeHost();
  const order = [];
  const scheduler = createFrameScheduler({
    requestFrame: (cb) => host.requestFrame(cb),
    cancelFrame: (h) => host.cancelFrame(h),
    onFrame: (ts) => {
      order.push(`frame:${ts}`);
      if (ts < 2) {
        const scheduled = scheduler.markDirty('again');
        order.push(`reentrant:${scheduled}`);
      }
    },
  });
  scheduler.markDirty('first');
  host.runNext(1);
  assert.deepEqual(order, ['frame:1', 'reentrant:true']);
  assert.equal(scheduler.isPending(), true);
  assert.equal(host.requested.length, 1);
  assert.equal(host.totalRequests, 2);
  host.runNext(2);
  assert.deepEqual(order, ['frame:1', 'reentrant:true', 'frame:2']);
  assert.equal(scheduler.isPending(), false);
  assert.equal(scheduler.getStats().scheduled, 2);
  assert.equal(scheduler.getStats().framesExecuted, 2);
});

test('scheduler stop() cancels the pending frame and clears pending state', () => {
  const host = makeFakeHost();
  let frames = 0;
  const scheduler = createFrameScheduler({
    requestFrame: (cb) => host.requestFrame(cb),
    cancelFrame: (h) => host.cancelFrame(h),
    onFrame: () => { frames += 1; },
  });
  assert.equal(scheduler.stop(), false, 'stop when idle returns false and cancels nothing');
  assert.deepEqual(host.cancelled, []);

  scheduler.markDirty('dirty');
  const handle = host.requested[0].handle;
  assert.equal(scheduler.stop(), true);
  assert.deepEqual(host.cancelled, [handle]);
  assert.equal(scheduler.isPending(), false);
  const stale = host.requested[0].cb;
  assert.equal(scheduler.tick(5), false);
  assert.equal(frames, 0);
  stale(5);
  assert.equal(frames, 0, 'stale host callback after stop does not run onFrame');
  assert.equal(scheduler.markDirty('later'), true);
  assert.equal(host.requested.length, 2, 'scheduler remains usable after stop');
});

test('scheduler takePending() claims a pending request and cancels the host handle', () => {
  const host = makeFakeHost();
  let frames = 0;
  const scheduler = createFrameScheduler({
    requestFrame: (cb) => host.requestFrame(cb),
    cancelFrame: (h) => host.cancelFrame(h),
    onFrame: () => { frames += 1; },
  });
  assert.equal(scheduler.takePending(), false);
  scheduler.markDirty('dirty');
  const handle = host.requested[0].handle;
  assert.equal(scheduler.takePending(), true);
  assert.deepEqual(host.cancelled, [handle]);
  assert.equal(scheduler.isPending(), false);
  assert.equal(scheduler.tick(9), false, 'claimed request cannot be ticked again');
  assert.equal(frames, 0);
  assert.equal(scheduler.markDirty('next'), true);
  assert.equal(host.requested.length, 2);
});

test('scheduler propagates onFrame errors without wedging and supports synchronous requestFrame hosts', () => {
  let scheduled = 0;
  const syncErrors = [];
  const scheduler = createFrameScheduler({
    requestFrame: (cb) => {
      scheduled += 1;
      cb(7);
      return scheduled;
    },
    cancelFrame: () => {},
    onFrame: () => { throw new Error('boom'); },
  });
  assert.throws(() => scheduler.markDirty('sync'), /boom/);
  assert.equal(scheduled, 1);
  assert.equal(scheduler.isPending(), false, 'pending was cleared before onFrame threw');
  assert.equal(scheduler.getStats().framesExecuted, 1);
  assert.throws(() => scheduler.markDirty('sync2'), /boom/);
  assert.equal(scheduled, 2);
  assert.equal(syncErrors.length, 0);

  const host = makeFakeHost();
  let shouldThrow = true;
  const scheduler2 = createFrameScheduler({
    requestFrame: (cb) => host.requestFrame(cb),
    cancelFrame: (h) => host.cancelFrame(h),
    onFrame: () => {
      if (shouldThrow) throw new Error('frame failed');
    },
  });
  scheduler2.markDirty('one');
  assert.throws(() => host.runNext(1), /frame failed/);
  assert.equal(scheduler2.isPending(), false);
  shouldThrow = false;
  assert.equal(scheduler2.markDirty('two'), true);
  assert.equal(host.requested.length, 1);
  assert.equal(host.totalRequests, 2);
  host.runNext(2);
  assert.equal(scheduler2.getStats().framesExecuted, 2);
});

test('scheduler validates onFrame and supports manual mode without requestFrame', () => {
  assert.throws(() => createFrameScheduler({}), TypeError);
  assert.throws(() => createFrameScheduler({ onFrame: 'nope' }), TypeError);
  const seen = [];
  const scheduler = createFrameScheduler({ onFrame: (ts) => seen.push(ts), now: () => 123.5 });
  assert.equal(scheduler.markDirty('manual'), true);
  assert.equal(scheduler.isPending(), true);
  assert.equal(scheduler.markDirty('manual'), false);
  assert.equal(scheduler.tick(), true);
  assert.deepEqual(seen, [123.5]);
  assert.equal(scheduler.tick(1), false);
  assert.equal(scheduler.stop(), false);
});
