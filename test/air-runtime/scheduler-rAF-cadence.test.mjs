// M1010 (rafsched): rAF cadence / timestamp / dt delivery contract for
// `createFrameScheduler` (audit/src/air-runtime/scheduler.mjs).
//
// The scheduler is not a browser rAF list: it owns ONE `onFrame` callback and
// one pending request at a time, driven by an injected host `requestFrame`
// (browser rAF / wx rAF / timer pump in production, fake host here). The
// HTML rAF guarantees therefore map onto this surface as:
//   (a) a frame requested from inside `onFrame` runs on the NEXT tick, never
//       re-entrantly inside the current tick (snapshot-at-frame-start);
//   (b) cancelling the pending frame (`stop()` / `takePending()`) must make
//       the already-registered host callback inert — even if the host still
//       fires it, and even if a NEW frame has been requested since (the stale
//       callback must not consume the new frame early);
//   (c) `onFrame` receives the frame's single timestamp argument verbatim —
//       never a delta, never a clamped value, never a second `now()` read
//       when the host supplied one — and delivered timestamps are
//       monotonically non-decreasing across frames;
//   (d) repeated `markDirty` calls coalesce into exactly one host request
//       (no duplicate frame requests, no lost re-entrant request);
//   (e) an exception in `onFrame` propagates but never wedges the scheduler:
//       pending state was already cleared, and a frame requested re-entrantly
//       before the throw still runs next.
// A throwing host `requestFrame` must likewise not wedge the scheduler in
// `pending` forever: the failed claim is rolled back so a retry can succeed.
//
// Explicit non-goal: the scheduler must NOT clamp long frame gaps. A 5s gap
// is delivered as the true timestamp difference so games apply their own dt
// clamp (M937 context); faking/clamping time here would corrupt measurement.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createFrameScheduler } from '../../src/air-runtime/scheduler.mjs';

function makeFakeHost() {
  const pending = new Map();
  const cancelled = [];
  let nextHandle = 1;
  let totalRequests = 0;
  return {
    pending,
    cancelled,
    get totalRequests() { return totalRequests; },
    requestFrame(cb) {
      const handle = nextHandle++;
      totalRequests += 1;
      pending.set(handle, cb);
      return handle;
    },
    cancelFrame(handle) {
      cancelled.push(handle);
      pending.delete(handle);
    },
    // Fire a still-registered host callback the way a real one-shot rAF host
    // would: unregister first, then invoke with the frame timestamp.
    fire(handle, timestamp) {
      const cb = pending.get(handle);
      if (!cb) throw new Error(`no pending host frame for handle ${handle}`);
      pending.delete(handle);
      cb(timestamp);
      return cb;
    },
    onlyHandle() {
      assert.equal(pending.size, 1, 'expected exactly one pending host frame');
      return [...pending.keys()][0];
    },
  };
}

function makeScheduler(host, extra = {}) {
  const seen = [];
  const scheduler = createFrameScheduler({
    requestFrame: (cb) => host.requestFrame(cb),
    cancelFrame: (h) => host.cancelFrame(h),
    onFrame: (ts) => seen.push(ts),
    ...extra,
  });
  return { scheduler, seen };
}

// (b) cancelAnimationFrame semantics: stop() then re-mark; the stale host
// callback from before stop() must be inert and must not eat the new frame.
test('rafsched: stale host callback after stop() does not consume the next pending frame', () => {
  const host = makeFakeHost();
  const { scheduler, seen } = makeScheduler(host);

  scheduler.markDirty('first');
  const staleHandle = host.onlyHandle();
  const staleCb = host.pending.get(staleHandle);

  assert.equal(scheduler.stop(), true);
  assert.deepEqual(host.cancelled, [staleHandle]);

  assert.equal(scheduler.markDirty('second'), true);
  const liveHandle = host.onlyHandle();
  assert.notEqual(liveHandle, staleHandle);

  // Host fires the cancelled callback anyway (races cancelAnimationFrame).
  staleCb(16.6);
  assert.deepEqual(seen, [], 'stale callback must not run onFrame');
  assert.equal(scheduler.isPending(), true, 'stale callback must not consume the live frame');
  assert.equal(scheduler.getStats().framesExecuted, 0);

  host.fire(liveHandle, 16.6);
  assert.deepEqual(seen, [16.6], 'live frame runs exactly once with its own timestamp');
  assert.equal(scheduler.getStats().framesExecuted, 1);
});

// (b) same guarantee via takePending() (runtime.renderFrame claims the
// pending request this way before rendering directly).
test('rafsched: stale host callback after takePending() does not consume the next pending frame', () => {
  const host = makeFakeHost();
  const { scheduler, seen } = makeScheduler(host);

  scheduler.markDirty('first');
  const staleHandle = host.onlyHandle();
  const staleCb = host.pending.get(staleHandle);

  assert.equal(scheduler.takePending(), true);
  assert.deepEqual(host.cancelled, [staleHandle]);

  assert.equal(scheduler.markDirty('second'), true);
  const liveHandle = host.onlyHandle();

  staleCb(33.2);
  assert.deepEqual(seen, []);
  assert.equal(scheduler.isPending(), true);

  host.fire(liveHandle, 33.2);
  assert.deepEqual(seen, [33.2]);
});

// (b)/(d) a host that (incorrectly) invokes the same one-shot callback twice
// must still produce exactly one frame.
test('rafsched: double-invoked host callback executes onFrame exactly once', () => {
  const host = makeFakeHost();
  const { scheduler, seen } = makeScheduler(host);

  scheduler.markDirty('dirty');
  const handle = host.onlyHandle();
  const cb = host.pending.get(handle);

  host.fire(handle, 16.6);
  cb(16.6);
  cb(16.6);
  assert.deepEqual(seen, [16.6]);
  assert.equal(scheduler.getStats().framesExecuted, 1);
  assert.equal(scheduler.isPending(), false);
});

// (a) registration during dispatch: markDirty inside onFrame schedules the
// NEXT frame; it must not run re-entrantly, and repeated re-entrant marks
// coalesce into one host request.
test('rafsched: markDirty inside onFrame runs on the next frame only (coalesced)', () => {
  const host = makeFakeHost();
  const events = [];
  let scheduler;
  scheduler = createFrameScheduler({
    requestFrame: (cb) => host.requestFrame(cb),
    cancelFrame: (h) => host.cancelFrame(h),
    onFrame: (ts) => {
      events.push(`frame:${ts}`);
      if (ts === 16.6) {
        assert.equal(scheduler.markDirty('again-1'), true);
        assert.equal(scheduler.markDirty('again-2'), false, 'second re-entrant mark coalesces');
        events.push('marked-inside');
      }
    },
  });

  scheduler.markDirty('first');
  host.fire(host.onlyHandle(), 16.6);
  assert.deepEqual(events, ['frame:16.6', 'marked-inside'], 'no re-entrant frame inside the same tick');
  assert.equal(scheduler.isPending(), true);
  assert.equal(host.totalRequests, 2, 'exactly one follow-up host request');

  host.fire(host.onlyHandle(), 33.2);
  assert.deepEqual(events, ['frame:16.6', 'marked-inside', 'frame:33.2']);
  assert.equal(scheduler.isPending(), false);
  assert.deepEqual(scheduler.getStats(), { scheduled: 2, coalesced: 1, framesExecuted: 2, lastReason: 'again-2' });
});

// (e) exception isolation: onFrame throws AFTER requesting the next frame.
// The error propagates to the host, but the re-entrantly requested frame
// must still run; in general a throwing frame never wedges the scheduler.
test('rafsched: onFrame exception propagates without wedging or losing the re-entrant next frame', () => {
  const host = makeFakeHost();
  const seen = [];
  let scheduler;
  scheduler = createFrameScheduler({
    requestFrame: (cb) => host.requestFrame(cb),
    cancelFrame: (h) => host.cancelFrame(h),
    onFrame: (ts) => {
      seen.push(ts);
      if (ts === 16.6) {
        scheduler.markDirty('next');
        throw new Error('frame boom');
      }
    },
  });

  scheduler.markDirty('first');
  assert.throws(() => host.fire(host.onlyHandle(), 16.6), /frame boom/);
  assert.equal(scheduler.isPending(), true, 're-entrant request survives the throw');

  host.fire(host.onlyHandle(), 33.2);
  assert.deepEqual(seen, [16.6, 33.2]);
  assert.equal(scheduler.isPending(), false);
  assert.equal(scheduler.getStats().framesExecuted, 2, 'throwing frame still counted as executed');
});

// (c) the host-supplied frame timestamp is delivered verbatim and `now()` is
// not consulted at all; with no host timestamp, `now()` is read exactly once.
test('rafsched: frame timestamp delivered verbatim; now() only as fallback, read once', () => {
  const host = makeFakeHost();
  let nowCalls = 0;
  const seen = [];
  const scheduler = createFrameScheduler({
    requestFrame: (cb) => host.requestFrame(cb),
    cancelFrame: (h) => host.cancelFrame(h),
    now: () => { nowCalls += 1; return 9999; },
    onFrame: (ts) => seen.push(ts),
  });

  scheduler.markDirty('host-ts');
  host.fire(host.onlyHandle(), 16.6);
  assert.deepEqual(seen, [16.6], 'host vsync timestamp, not now() and not a delta');
  assert.equal(nowCalls, 0);

  scheduler.markDirty('fallback-ts');
  const cb = host.pending.get(host.onlyHandle());
  cb();
  assert.deepEqual(seen, [16.6, 9999], 'undefined host timestamp falls back to now()');
  assert.equal(nowCalls, 1, 'exactly one now() read for the fallback frame');
});

// (c) monotonicity: delivered timestamps never go backwards across frames.
// Equal timestamps are allowed (non-decreasing, per DOMHighResTimeStamp).
test('rafsched: delivered timestamps are monotonically non-decreasing', () => {
  const host = makeFakeHost();
  const { scheduler, seen } = makeScheduler(host);

  scheduler.markDirty('a');
  host.fire(host.onlyHandle(), 100);
  scheduler.markDirty('b');
  host.fire(host.onlyHandle(), 50);
  scheduler.markDirty('c');
  host.fire(host.onlyHandle(), 100);
  scheduler.markDirty('d');
  host.fire(host.onlyHandle(), 116.6);

  assert.deepEqual(seen, [100, 100, 100, 116.6], 'backwards host timestamp clamped to last delivered');
});

// (c) a non-finite host timestamp must never reach the game callback; the
// injected clock supplies the frame time instead.
test('rafsched: NaN host timestamp falls back to now() instead of reaching onFrame', () => {
  const host = makeFakeHost();
  const { scheduler, seen } = makeScheduler(host, { now: () => 42.5 });

  scheduler.markDirty('nan-ts');
  host.fire(host.onlyHandle(), NaN);
  assert.deepEqual(seen, [42.5]);
});

// Long frame gap: the scheduler delivers the true timestamp (gap included).
// Any dt clamping is the game's business; clamping here would fake time and
// desynchronise `performance.now()`-style consumers (M937/M938 context).
test('rafsched: long frame gap is delivered verbatim (scheduler never clamps dt)', () => {
  const host = makeFakeHost();
  const { scheduler, seen } = makeScheduler(host);

  scheduler.markDirty('a');
  host.fire(host.onlyHandle(), 16.6);
  scheduler.markDirty('b');
  host.fire(host.onlyHandle(), 5000);

  assert.deepEqual(seen, [16.6, 5000]);
  assert.equal(seen[1] - seen[0], 4983.4, 'true wall gap preserved for the game dt clamp');
});

// A throwing host requestFrame (registration failure) must roll back the
// pending claim: the error propagates, pending is false, `scheduled` counts
// only successful registrations, and a later retry succeeds.
test('rafsched: throwing requestFrame rolls back pending so a retry can succeed', () => {
  const host = makeFakeHost();
  let shouldThrow = true;
  const seen = [];
  const scheduler = createFrameScheduler({
    requestFrame: (cb) => {
      if (shouldThrow) throw new Error('host request failed');
      return host.requestFrame(cb);
    },
    cancelFrame: (h) => host.cancelFrame(h),
    onFrame: (ts) => seen.push(ts),
  });

  assert.throws(() => scheduler.markDirty('dirty'), /host request failed/);
  assert.equal(scheduler.isPending(), false, 'failed registration must not wedge pending');
  assert.equal(scheduler.getStats().scheduled, 0, 'failed registration is not a scheduled frame');
  assert.equal(host.totalRequests, 0);

  shouldThrow = false;
  assert.equal(scheduler.markDirty('retry'), true);
  host.fire(host.onlyHandle(), 16.6);
  assert.deepEqual(seen, [16.6]);
  assert.equal(scheduler.getStats().scheduled, 1);
});

// Manual mode (no requestFrame — the boot QUIET host path): explicit tick()
// uses the same monotonic delivery, and a stale manual tick cannot run a
// frame that stop() already cancelled.
test('rafsched: manual tick() delivers monotonic timestamps and respects stop()', () => {
  const seen = [];
  const scheduler = createFrameScheduler({
    now: () => 7,
    onFrame: (ts) => seen.push(ts),
  });

  scheduler.markDirty('a');
  assert.equal(scheduler.tick(100), true);
  scheduler.markDirty('b');
  assert.equal(scheduler.tick(90), true);
  assert.deepEqual(seen, [100, 100], 'manual ticks are monotonic too');

  scheduler.markDirty('c');
  assert.equal(scheduler.stop(), true);
  assert.equal(scheduler.tick(120), false, 'cancelled manual frame never runs');
  assert.deepEqual(seen, [100, 100]);
});

// Synchronous host (requestFrame invokes the callback before returning):
// the frame still executes exactly once through markDirty, pending is
// cleared, and the returned handle is not mistaken for a live frame.
test('rafsched: synchronous host executes the frame once and clears pending', () => {
  const seen = [];
  let registrations = 0;
  const scheduler = createFrameScheduler({
    requestFrame: (cb) => { registrations += 1; cb(7); return registrations; },
    cancelFrame: () => { throw new Error('cancelFrame must not be called for a consumed frame'); },
    onFrame: (ts) => seen.push(ts),
  });

  assert.equal(scheduler.markDirty('sync'), true);
  assert.deepEqual(seen, [7]);
  assert.equal(scheduler.isPending(), false);
  assert.deepEqual(scheduler.getStats(), { scheduled: 1, coalesced: 0, framesExecuted: 1, lastReason: 'sync' });
  assert.equal(scheduler.stop(), false, 'nothing pending to cancel after sync consumption');
});
