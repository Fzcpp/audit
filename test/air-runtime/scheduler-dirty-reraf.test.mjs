// M1273 — scheduler dirty-during-frame re-rAF contract
// (`audit/src/air-runtime/scheduler.mjs`, `createFrameScheduler`).
//
// The scheduler hands AIR exactly ONE `onFrame` (the runtime's
// `renderFrame`: collect dirty -> layout -> paint) per host frame. A dirty
// signal that lands DURING that callback — a HUD timer (`3:00`), a score
// update, an animation tick — arrives after the frame has already snapshotted
// (`dirtyRecords`) and painted, so it cannot be served by the current frame.
// The contract under test:
//   (1) dirty before the rAF: exactly one frame runs, then the scheduler is
//       idle (no host request is outstanding, no `onFrame` again);
//   (2) dirty marked during `onFrame` after the paint stage: a follow-up
//       frame is scheduled (exactly one new host request) so the change
//       paints on the NEXT frame, then the scheduler goes idle when clean;
//   (3) repeated invalidations during the frame coalesce: many `markDirty`
//       calls produce ONE follow-up host request (no double scheduling);
//   (4) dispose (`stop()`) stops pending work — including a follow-up frame
//       that was re-entrantly scheduled earlier in the same `onFrame` — and
//       a stale host callback can never resurrect a disposed frame.
//
// Pure Node, fake host rAF/cancelAnimationFrame + virtual clock only: no real
// timers, no Chrome, no DOM. The "collect -> paint -> dirty" stage order is
// modelled inside `onFrame` the way `runtime.renderFrame` runs it (snapshot
// dirty records at frame start, paint, then a late invalidation); the
// runtime itself is covered by `runtime.test.mjs`, this file pins the
// scheduler underneath it.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createFrameScheduler } from '../../src/air-runtime/scheduler.mjs';

// Fake one-shot rAF host: `requestFrame` registers a callback under a handle,
// `cancelFrame` unregisters it (and records the call), `fire` delivers due
// callbacks with the host timestamp verbatim. `pendingCallbacks` keeps every
// registered callback (even cancelled ones) so tests can simulate a host
// that fires a cancelled callback anyway (cancel race).
function makeFakeHost() {
  const live = new Map();
  const pendingCallbacks = new Map();
  const cancelled = [];
  let nextHandle = 1;
  let totalRequests = 0;
  return {
    cancelled,
    get totalRequests() { return totalRequests; },
    get liveCount() { return live.size; },
    requestFrame(cb) {
      const handle = nextHandle++;
      totalRequests += 1;
      live.set(handle, cb);
      pendingCallbacks.set(handle, cb);
      return handle;
    },
    cancelFrame(handle) {
      cancelled.push(handle);
      live.delete(handle);
    },
    onlyHandle() {
      assert.equal(live.size, 1, `expected exactly one live host frame, saw ${live.size}`);
      return [...live.keys()][0];
    },
    fire(handle, timestamp) {
      const cb = live.get(handle);
      assert.ok(cb, `no live host frame for handle ${handle}`);
      live.delete(handle);
      cb(timestamp);
      return cb;
    },
    // Fire a callback whether or not cancelFrame unregistered it (host race).
    fireStale(handle, timestamp) {
      const cb = pendingCallbacks.get(handle);
      assert.ok(cb, `no registered callback for handle ${handle}`);
      live.delete(handle);
      cb(timestamp);
    },
  };
}

function makeScheduler(host, onFrame, extra = {}) {
  return createFrameScheduler({
    requestFrame: (cb) => host.requestFrame(cb),
    cancelFrame: (h) => host.cancelFrame(h),
    onFrame,
    ...extra,
  });
}

// (1) Dirty before the rAF: one frame runs, then idle. No `markDirty` means
// no host request at all, and a clean scheduler never spins.
test('M1273 (1): dirty before rAF runs exactly one frame then goes idle', () => {
  const host = makeFakeHost();
  const seen = [];
  const scheduler = makeScheduler(host, (ts) => seen.push(ts));

  assert.equal(host.totalRequests, 0, 'idle scheduler never requests a frame');
  assert.equal(scheduler.markDirty('score'), true);
  assert.equal(scheduler.isPending(), true);
  assert.equal(host.totalRequests, 1);

  host.fire(host.onlyHandle(), 16.6);
  assert.deepEqual(seen, [16.6]);
  assert.equal(scheduler.isPending(), false, 'clean scheduler is idle after the frame');
  assert.equal(host.liveCount, 0, 'no host frame outstanding');
  assert.equal(host.totalRequests, 1, 'no follow-up requested once clean');

  assert.equal(scheduler.tick(33.2), false, 'stale manual tick is a no-op');
  assert.deepEqual(seen, [16.6]);
  assert.deepEqual(scheduler.getStats(), { scheduled: 1, coalesced: 0, framesExecuted: 1, lastReason: 'score' });
});

// (2) Dirty during the frame, after the paint stage: the invalidation lands
// too late for the current frame's snapshot, so a follow-up frame must be
// scheduled and paint it; once that frame runs clean the scheduler idles.
// The onFrame body mirrors renderFrame's stage order (collect snapshot ->
// paint -> late dirty from a HUD timer) via `stageToDirty`.
test('M1273 (2): dirty after paint inside onFrame schedules a follow-up frame, then idles', () => {
  const host = makeFakeHost();
  const order = [];
  let scheduler;
  scheduler = makeScheduler(host, (ts) => {
    order.push(`collect@${ts}`);
    order.push(`paint@${ts}`);
    if (ts < 30) {
      // HUD timer (3:00) / score update arriving after this frame painted.
      order.push('dirty-after-paint');
      assert.equal(scheduler.markDirty('hud-timer'), true, 'during-frame dirty schedules the next frame');
    }
  });

  scheduler.markDirty('dirty');
  host.fire(host.onlyHandle(), 16.6);
  assert.deepEqual(order, ['collect@16.6', 'paint@16.6', 'dirty-after-paint']);
  assert.equal(scheduler.isPending(), true, 'follow-up frame is pending');
  assert.equal(host.liveCount, 1, 'exactly one follow-up host frame');
  assert.equal(host.totalRequests, 2);

  host.fire(host.onlyHandle(), 33.2);
  assert.deepEqual(order, ['collect@16.6', 'paint@16.6', 'dirty-after-paint', 'collect@33.2', 'paint@33.2']);
  assert.equal(scheduler.isPending(), false, 'idle once clean');
  assert.equal(host.liveCount, 0);
  assert.equal(host.totalRequests, 2, 'no further requests once clean');
  assert.deepEqual(scheduler.getStats(), { scheduled: 2, coalesced: 0, framesExecuted: 2, lastReason: 'hud-timer' });
});

// (2b) Same contract in manual mode (no injected requestFrame): the host
// drives frames with tick(), and a during-frame dirty must still produce
// exactly one more tickable frame before idling.
test('M1273 (2b): manual-mode tick() honors during-frame dirty the same way', () => {
  const seen = [];
  let scheduler;
  scheduler = createFrameScheduler({
    now: () => 999,
    onFrame: (ts) => {
      seen.push(ts);
      if (ts < 30) scheduler.markDirty('hud-timer');
    },
  });

  scheduler.markDirty('dirty');
  assert.equal(scheduler.tick(16.6), true);
  assert.equal(scheduler.isPending(), true, 'during-frame dirty is pending for the next tick');
  assert.equal(scheduler.tick(33.2), true);
  assert.equal(scheduler.isPending(), false, 'idle once clean');
  assert.equal(scheduler.tick(49.8), false, 'no frame runs without a dirty request');
  assert.deepEqual(seen, [16.6, 33.2]);
});

// (3) Repeated invalidations during the frame coalesce: N dirty marks inside
// one onFrame produce ONE host request for the next frame (no double
// scheduling), and a HUD timer that re-dirties every frame keeps advancing
// one frame at a time until it stops.
test('M1273 (3): repeated during-frame invalidations coalesce to one follow-up request', () => {
  const host = makeFakeHost();
  const frames = [];
  let scheduler;
  scheduler = makeScheduler(host, (ts) => {
    frames.push(ts);
    if (ts === 16.6) {
      assert.equal(scheduler.markDirty('hud-timer'), true);
      assert.equal(scheduler.markDirty('score'), false, 'second during-frame mark coalesces');
      assert.equal(scheduler.markDirty('hud-timer-again'), false, 'third during-frame mark coalesces');
    }
  });

  scheduler.markDirty('dirty');
  host.fire(host.onlyHandle(), 16.6);
  assert.equal(host.totalRequests, 2, 'exactly one follow-up host request for three marks');
  assert.equal(host.liveCount, 1);
  assert.deepEqual(scheduler.getStats(), { scheduled: 2, coalesced: 2, framesExecuted: 1, lastReason: 'hud-timer-again' });

  host.fire(host.onlyHandle(), 33.2);
  assert.deepEqual(frames, [16.6, 33.2]);
  assert.equal(scheduler.isPending(), false);
  assert.equal(host.totalRequests, 2, 'coalesced follow-up does not spawn another frame');
});

// (3b) Pre-frame coalescing across a during-frame boundary: marks before the
// frame, during the frame, and before the follow-up frame all collapse into
// the single pending request at each step (scheduled counts host requests).
test('M1273 (3b): coalescing holds across the frame boundary (one request per frame)', () => {
  const host = makeFakeHost();
  const frames = [];
  let scheduler;
  scheduler = makeScheduler(host, (ts) => {
    frames.push(ts);
    if (ts === 16.6) {
      scheduler.markDirty('during-1');
      scheduler.markDirty('during-2');
    }
  });

  assert.equal(scheduler.markDirty('before-1'), true);
  assert.equal(scheduler.markDirty('before-2'), false);
  assert.equal(host.totalRequests, 1);

  host.fire(host.onlyHandle(), 16.6);
  assert.equal(host.totalRequests, 2, 'during-frame marks coalesce into one follow-up');
  scheduler.markDirty('after-frame-1');
  scheduler.markDirty('after-frame-2');
  assert.equal(host.totalRequests, 2, 'marks while follow-up is pending still coalesce');

  host.fire(host.onlyHandle(), 33.2);
  assert.deepEqual(frames, [16.6, 33.2]);
  assert.deepEqual(scheduler.getStats(), { scheduled: 2, coalesced: 4, framesExecuted: 2, lastReason: 'after-frame-2' });
});

// (4a) Dispose: stop() before the frame runs cancels the host request and the
// frame never executes — even if the host fires the cancelled callback.
test('M1273 (4a): stop() before the frame cancels pending work', () => {
  const host = makeFakeHost();
  const seen = [];
  const scheduler = makeScheduler(host, (ts) => seen.push(ts));

  scheduler.markDirty('dirty');
  const handle = host.onlyHandle();
  assert.equal(scheduler.stop(), true);
  assert.deepEqual(host.cancelled, [handle]);
  assert.equal(scheduler.isPending(), false);
  assert.equal(host.liveCount, 0);

  host.fireStale(handle, 16.6);
  assert.deepEqual(seen, [], 'cancelled frame never runs, even if the host fires it late');
  assert.equal(scheduler.tick(16.6), false);
  assert.equal(scheduler.getStats().framesExecuted, 0);
});

// (4b) Dispose from inside the frame: a follow-up frame scheduled
// re-entrantly earlier in the same onFrame must be cancelled by a later
// stop() in that same callback (runtime teardown mid-frame), and the stale
// host callback must stay inert afterwards.
test('M1273 (4b): stop() inside onFrame cancels the re-entrantly scheduled follow-up', () => {
  const host = makeFakeHost();
  const seen = [];
  let scheduler;
  scheduler = makeScheduler(host, (ts) => {
    seen.push(ts);
    if (ts === 16.6) {
      scheduler.markDirty('hud-timer');
      assert.equal(host.liveCount, 1, 'follow-up registered before dispose');
      assert.equal(scheduler.stop(), true, 'dispose claims the pending follow-up');
    }
  });

  scheduler.markDirty('dirty');
  const firstHandle = host.onlyHandle();
  host.fire(firstHandle, 16.6);
  assert.deepEqual(seen, [16.6]);
  assert.equal(scheduler.isPending(), false, 'disposed scheduler is not pending');
  assert.equal(host.liveCount, 0, 'follow-up host frame cancelled');
  assert.equal(host.cancelled.length, 1, 'cancelFrame reached the host with the follow-up handle');

  const followUpHandle = host.cancelled[0];
  host.fireStale(followUpHandle, 33.2);
  assert.deepEqual(seen, [16.6], 'disposed follow-up never runs');
  assert.equal(scheduler.isPending(), false);

  // The scheduler stays usable after dispose: a fresh dirty schedules again.
  assert.equal(scheduler.markDirty('later'), true);
  host.fire(host.onlyHandle(), 49.8);
  assert.deepEqual(seen, [16.6, 49.8]);
});

// (4c) Mirror of (4b) in manual mode: stop() inside onFrame drops the
// during-frame request so the next tick is a no-op.
test('M1273 (4c): manual-mode stop() inside onFrame drops the during-frame request', () => {
  const seen = [];
  let scheduler;
  scheduler = createFrameScheduler({
    onFrame: (ts) => {
      seen.push(ts);
      if (ts === 16.6) {
        scheduler.markDirty('hud-timer');
        assert.equal(scheduler.stop(), true);
      }
    },
  });

  scheduler.markDirty('dirty');
  assert.equal(scheduler.tick(16.6), true);
  assert.equal(scheduler.isPending(), false);
  assert.equal(scheduler.tick(33.2), false, 'disposed follow-up never runs');
  assert.deepEqual(seen, [16.6]);
});

// (2c) Chain: a HUD timer that dirties after paint on EVERY frame keeps the
// loop alive frame-by-frame (one request per frame) and stops cleanly the
// first frame it stays quiet — the follow-up must never be lost mid-chain.
test('M1273 (2c): per-frame during-paint dirty chain advances one frame at a time, then idles', () => {
  const host = makeFakeHost();
  const frames = [];
  let ticks = 0;
  let scheduler;
  scheduler = makeScheduler(host, (ts) => {
    frames.push(ts);
    ticks += 1;
    if (ticks < 3) scheduler.markDirty('hud-timer');
  });

  scheduler.markDirty('dirty');
  for (const ts of [16.6, 33.2, 49.8]) {
    assert.equal(host.liveCount, 1, `one live host frame before ${ts}`);
    host.fire(host.onlyHandle(), ts);
  }
  assert.deepEqual(frames, [16.6, 33.2, 49.8]);
  assert.equal(scheduler.isPending(), false, 'idle once the timer goes quiet');
  assert.equal(host.liveCount, 0);
  assert.equal(host.totalRequests, 3, 'one host request per frame, none spare');
  assert.equal(scheduler.tick(66.4), false);
});

// (2d) Runtime-shaped integration at the scheduler boundary: onFrame first
// claims any pending request (takePending, as renderFrame does), collects a
// snapshot, paints, and only then is dirtied by a late HUD update. The late
// dirty must survive the takePending-at-start and paint on the next frame.
test('M1273 (2d): dirty after takePending+paint still paints on the next frame', () => {
  const host = makeFakeHost();
  const order = [];
  let scheduler;
  scheduler = makeScheduler(host, (ts) => {
    scheduler.takePending();
    order.push(`collect@${ts}`);
    order.push(`paint@${ts}`);
    if (ts === 16.6) {
      order.push('dirty-after-paint');
      scheduler.markDirty('score');
    }
  });

  scheduler.markDirty('dirty');
  host.fire(host.onlyHandle(), 16.6);
  assert.equal(scheduler.isPending(), true, 'late dirty survives into a follow-up frame');
  assert.equal(host.liveCount, 1);

  host.fire(host.onlyHandle(), 33.2);
  assert.deepEqual(order, ['collect@16.6', 'paint@16.6', 'dirty-after-paint', 'collect@33.2', 'paint@33.2']);
  assert.equal(scheduler.isPending(), false, 'idle once clean');
});

// (e) A throwing onFrame still propagates, but a dirty marked before the
// throw (post-paint) must keep its follow-up frame alive.
test('M1273 (e): post-paint dirty survives an onFrame throw', () => {
  const host = makeFakeHost();
  const seen = [];
  let scheduler;
  scheduler = makeScheduler(host, (ts) => {
    seen.push(ts);
    if (ts === 16.6) {
      scheduler.markDirty('hud-timer');
      throw new Error('paint boom');
    }
  });

  scheduler.markDirty('dirty');
  assert.throws(() => host.fire(host.onlyHandle(), 16.6), /paint boom/);
  assert.equal(scheduler.isPending(), true, 'follow-up survives the throw');

  host.fire(host.onlyHandle(), 33.2);
  assert.deepEqual(seen, [16.6, 33.2]);
  assert.equal(scheduler.isPending(), false);
});
