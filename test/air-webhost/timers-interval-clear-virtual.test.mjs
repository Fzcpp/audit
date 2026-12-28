import test from 'node:test';
import assert from 'node:assert/strict';

import { createPlatformTimerQueue, createTimerService } from '../../src/air-webhost/timers.mjs';
import { createFakeScheduler } from './helpers.mjs';

/**
 * M1342: virtual-clock runtime contract for timers.mjs.
 *
 * Self-contained harness (no shared-fixture edits, no real sleeps, no
 * wall clock): a manual clock plus a manual frame pump and a manual
 * host-timer pump drive both timer implementations deterministically.
 * Every `advance`/`runFrames` call is one virtual step; elapsed time
 * exists only where the test moved the clock.
 *
 * Contracts pinned here (from timers.mjs header + observed behavior):
 * - setTimeout(fn, 100): not run at t=99, runs exactly once at t>=100.
 * - clearTimeout before the deadline prevents the run entirely.
 * - setInterval(fn, 50) stepped frame-by-frame over t=0..210 fires at
 *   50/100/150/200 (exactly 4 times).
 * - A single catch-up jump (clock leaps past several periods, one frame
 *   flush) fires the interval exactly once and re-arms from the flush
 *   time — no catch-up storm, no drift replay (documented contract:
 *   "an interval re-arms from the current time so a delayed frame
 *   cannot leave it permanently behind or cause a catch-up storm").
 * - Clearing an interval stops all future calls, including self-clear
 *   from inside the callback and cross-kind clearTimeout(id).
 * - A timer scheduled inside a callback never runs re-entrantly in the
 *   same tick: it runs on a later flush/advance. A zero-delay
 *   self-rescheduling chain therefore cannot infinite-loop one flush;
 *   each flush/advance(0) step runs at most one link.
 */

function createManualPlatform(start = 0) {
  let now = start;
  let nextFrameId = 1;
  const frames = new Map();
  return {
    now: () => now,
    requestFrame(cb) {
      const id = nextFrameId;
      nextFrameId += 1;
      frames.set(id, cb);
      return id;
    },
    cancelFrame(id) { frames.delete(id); },
    setNow(value) { now = value; },
    advanceNow(ms) { now += ms; },
    runFrames(timestamp) {
      const entries = [...frames.values()];
      frames.clear();
      const time = typeof timestamp === 'number' ? timestamp : now;
      for (const cb of entries) cb(time);
      return entries.length;
    },
    pendingFrames() { return frames.size; },
  };
}

function createManualHostTimers() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  function fireDue() {
    let guard = 0;
    while (true) {
      let hit = null;
      for (const [id, rec] of timers) {
        if (rec.due > now) continue;
        if (hit === null || rec.due < hit.rec.due) hit = { id, rec };
      }
      if (!hit) break;
      timers.delete(hit.id);
      hit.rec.cb();
      guard += 1;
      if (guard > 10000) throw new Error('manual host timers guard exceeded');
    }
  }
  return {
    now: () => now,
    setTimeout(cb, ms) {
      const id = nextId;
      nextId += 1;
      timers.set(id, { cb, due: now + (Number.isFinite(Number(ms)) && Number(ms) > 0 ? Number(ms) : 0) });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    setNow(value) { now = value; },
    advanceTo(target) {
      while (true) {
        let earliest = Infinity;
        for (const rec of timers.values()) earliest = Math.min(earliest, rec.due);
        if (!Number.isFinite(earliest) || earliest > target) break;
        now = earliest;
        fireDue();
      }
      now = target;
    },
    fireDue,
    pending() { return timers.size; },
  };
}

function platformQueue(start = 0) {
  const platform = createManualPlatform(start);
  const queue = createPlatformTimerQueue({ platform, now: () => platform.now() });
  return { platform, queue };
}

function schedulerService(start = 0) {
  const scheduler = createFakeScheduler(start);
  const svc = createTimerService({ scheduler, now: () => scheduler.now() });
  return { scheduler, svc };
}

function pumpQueue(start = 0) {
  const host = createManualHostTimers();
  if (start !== 0) host.setNow(start);
  const queue = createPlatformTimerQueue({
    now: () => host.now(),
    hostSetTimeout: host.setTimeout,
    hostClearTimeout: host.clearTimeout,
  });
  return { host, queue };
}

test('M1342 PQ: setTimeout(fn,100) does not run at t=99 and runs once at t>=100', () => {
  const { platform, queue } = platformQueue(0);
  const calls = [];
  queue.setTimeout(() => calls.push(platform.now()), 100);
  platform.advanceNow(99);
  platform.runFrames();
  assert.deepEqual(calls, []);
  assert.equal(queue.pendingCount(), 1);
  platform.advanceNow(1);
  platform.runFrames();
  assert.deepEqual(calls, [100]);
  assert.equal(queue.pendingCount(), 0);
  platform.advanceNow(100);
  platform.runFrames();
  assert.deepEqual(calls, [100]);
  queue.dispose();
});

test('M1342 SVC: setTimeout(fn,100) does not run at t=99 and runs once at t>=100', () => {
  const { scheduler, svc } = schedulerService(0);
  const calls = [];
  svc.setTimeout(() => calls.push(scheduler.now()), 100);
  scheduler.advance(99);
  assert.deepEqual(calls, []);
  assert.equal(svc.pendingCount(), 1);
  scheduler.advance(1);
  assert.deepEqual(calls, [100]);
  scheduler.advance(100);
  assert.deepEqual(calls, [100]);
  assert.equal(svc.pendingCount(), 0);
  svc.dispose();
});

test('M1342 PUMP: setTimeout(fn,100) does not run before its deadline', () => {
  const { host, queue } = pumpQueue(0);
  const calls = [];
  queue.setTimeout(() => calls.push(host.now()), 100);
  host.advanceTo(99);
  assert.deepEqual(calls, []);
  host.advanceTo(100);
  assert.deepEqual(calls, [100]);
  host.advanceTo(500);
  assert.deepEqual(calls, [100]);
  queue.dispose();
});

test('M1342: clearTimeout before fire prevents the run (PQ + SVC)', () => {
  const pq = platformQueue(0);
  const pqCalls = [];
  const pqId = pq.queue.setTimeout(() => pqCalls.push('pq'), 100);
  pq.queue.clearTimeout(pqId);
  pq.platform.advanceNow(200);
  pq.platform.runFrames();
  assert.deepEqual(pqCalls, []);
  assert.equal(pq.queue.pendingCount(), 0);
  pq.queue.dispose();

  const { scheduler, svc } = schedulerService(0);
  const svcCalls = [];
  const svcId = svc.setTimeout(() => svcCalls.push('svc'), 100);
  svc.clearTimeout(svcId);
  scheduler.advance(200);
  assert.deepEqual(svcCalls, []);
  assert.equal(svc.pendingCount(), 0);
  assert.equal(scheduler.pendingTimers(), 0);
  svc.dispose();
});

test('M1342 PQ: setInterval(fn,50) stepped to t=210 fires at 50/100/150/200', () => {
  const { platform, queue } = platformQueue(0);
  const stamps = [];
  queue.setInterval(() => stamps.push(platform.now()), 50);
  for (const t of [50, 100, 150, 200, 210]) {
    platform.setNow(t);
    platform.runFrames();
  }
  assert.deepEqual(stamps, [50, 100, 150, 200]);
  platform.runFrames();
  assert.deepEqual(stamps, [50, 100, 150, 200]);
  queue.dispose();
});

test('M1342 SVC: setInterval(fn,50) advanced to t=210 fires at 50/100/150/200', () => {
  const { scheduler, svc } = schedulerService(0);
  const stamps = [];
  svc.setInterval(() => stamps.push(scheduler.now()), 50);
  scheduler.advance(210);
  assert.deepEqual(stamps, [50, 100, 150, 200]);
  svc.dispose();
});

test('M1342 PQ: one catch-up jump fires interval once and re-arms from flush time (no storm)', () => {
  const { platform, queue } = platformQueue(0);
  const stamps = [];
  queue.setInterval(() => stamps.push(platform.now()), 50);
  platform.setNow(210);
  platform.runFrames();
  assert.deepEqual(stamps, [210]);
  platform.runFrames();
  assert.deepEqual(stamps, [210]);
  platform.setNow(259);
  platform.runFrames();
  assert.deepEqual(stamps, [210]);
  platform.setNow(260);
  platform.runFrames();
  assert.deepEqual(stamps, [210, 260]);
  queue.dispose();
});

test('M1342 PUMP: late host fire fires interval once and re-arms from fire time', () => {
  const { host, queue } = pumpQueue(0);
  const stamps = [];
  queue.setInterval(() => stamps.push(host.now()), 50);
  host.setNow(210);
  host.fireDue();
  assert.deepEqual(stamps, [210]);
  host.fireDue();
  assert.deepEqual(stamps, [210]);
  host.setNow(259);
  host.fireDue();
  assert.deepEqual(stamps, [210]);
  host.setNow(260);
  host.fireDue();
  assert.deepEqual(stamps, [210, 260]);
  queue.dispose();
});

test('M1342: clearing an interval stops future calls (PQ + SVC)', () => {
  const pq = platformQueue(0);
  const pqStamps = [];
  const pqId = pq.queue.setInterval(() => pqStamps.push(pq.platform.now()), 50);
  for (const t of [50, 100]) {
    pq.platform.setNow(t);
    pq.platform.runFrames();
  }
  assert.deepEqual(pqStamps, [50, 100]);
  pq.queue.clearInterval(pqId);
  assert.equal(pq.queue.pendingCount(), 0);
  pq.platform.setNow(500);
  pq.platform.runFrames();
  assert.deepEqual(pqStamps, [50, 100]);
  pq.queue.dispose();

  const { scheduler, svc } = schedulerService(0);
  const svcStamps = [];
  const svcId = svc.setInterval(() => svcStamps.push(scheduler.now()), 50);
  scheduler.advance(100);
  assert.deepEqual(svcStamps, [50, 100]);
  svc.clearInterval(svcId);
  assert.equal(svc.pendingCount(), 0);
  assert.equal(scheduler.pendingTimers(), 0);
  scheduler.advance(400);
  assert.deepEqual(svcStamps, [50, 100]);
  svc.dispose();
});

test('M1342: interval self-clear inside callback stops it after that tick (PQ + SVC)', () => {
  const pq = platformQueue(0);
  const pqStamps = [];
  const pqId = pq.queue.setInterval(() => {
    pqStamps.push(pq.platform.now());
    if (pqStamps.length === 2) pq.queue.clearInterval(pqId);
  }, 50);
  for (const t of [50, 100, 150, 200]) {
    pq.platform.setNow(t);
    pq.platform.runFrames();
  }
  assert.deepEqual(pqStamps, [50, 100]);
  assert.equal(pq.queue.pendingCount(), 0);
  pq.queue.dispose();

  const { scheduler, svc } = schedulerService(0);
  const svcStamps = [];
  const svcId = svc.setInterval(() => {
    svcStamps.push(scheduler.now());
    svc.clearInterval(svcId);
  }, 50);
  scheduler.advance(200);
  assert.deepEqual(svcStamps, [50]);
  assert.equal(svc.pendingCount(), 0);
  assert.equal(scheduler.pendingTimers(), 0);
  svc.dispose();
});

test('M1342 PQ: timer scheduled inside a callback does not run re-entrantly in the same tick', () => {
  const { platform, queue } = platformQueue(0);
  const order = [];
  queue.setTimeout(() => {
    order.push('outer-start');
    queue.setTimeout(() => order.push('inner0'), 0);
    order.push('outer-end');
  }, 10);
  platform.setNow(10);
  platform.runFrames();
  assert.deepEqual(order, ['outer-start', 'outer-end']);
  platform.runFrames();
  assert.deepEqual(order, ['outer-start', 'outer-end', 'inner0']);
  queue.dispose();
});

test('M1342 SVC: timer scheduled inside a callback does not run re-entrantly in the same tick', () => {
  const { scheduler, svc } = schedulerService(0);
  const order = [];
  svc.setTimeout(() => {
    order.push('outer-start');
    svc.setTimeout(() => order.push('inner0'), 0);
    order.push(order.includes('inner0') ? 'REENTRANT' : 'outer-end');
  }, 10);
  scheduler.advance(10);
  assert.deepEqual(order, ['outer-start', 'outer-end', 'inner0']);
  svc.dispose();
});

test('M1342 PQ: zero-delay self-rescheduling chain runs at most one link per flush', () => {
  const { platform, queue } = platformQueue(0);
  let runs = 0;
  const spin = () => {
    runs += 1;
    queue.setTimeout(() => spin(), 0);
  };
  queue.setTimeout(() => spin(), 0);
  platform.runFrames();
  assert.equal(runs, 1);
  platform.runFrames();
  assert.equal(runs, 2);
  platform.runFrames();
  platform.runFrames();
  assert.equal(runs, 4);
  queue.dispose();
});

test('M1342 SVC: zero-delay self-rescheduling chain is bounded by the 4ms nesting clamp', () => {
  const { scheduler, svc } = schedulerService(0);
  let runs = 0;
  const spin = () => {
    runs += 1;
    svc.setTimeout(() => spin(), 0);
  };
  svc.setTimeout(() => spin(), 0);
  scheduler.advance(10);
  assert.ok(runs > 0 && runs < 20, `0-delay chain must stay bounded, got ${runs}`);
  const afterTen = runs;
  scheduler.advance(4);
  assert.ok(runs > afterTen);
  svc.dispose();
});

test('M1342 PQ: timeout scheduled inside an interval callback keeps its own deadline', () => {
  const { platform, queue } = platformQueue(0);
  const events = [];
  const id = queue.setInterval(() => {
    events.push(['tick', platform.now()]);
    queue.setTimeout(() => events.push(['inner100', platform.now()]), 100);
  }, 50);
  for (const t of [50, 100, 150, 200]) {
    platform.setNow(t);
    platform.runFrames();
  }
  assert.deepEqual(events, [
    ['tick', 50],
    ['tick', 100],
    ['tick', 150],
    ['inner100', 150],
    ['tick', 200],
    ['inner100', 200],
  ]);
  queue.clearInterval(id);
  queue.dispose();
});

test('M1342 PQ: clearTimeout cancels an interval (shared ID pool, cross-kind)', () => {
  const { platform, queue } = platformQueue(0);
  const stamps = [];
  const timeoutId = queue.setTimeout(() => {}, 10);
  const intervalId = queue.setInterval(() => stamps.push(platform.now()), 50);
  const frameId = queue.requestFrame(() => {});
  assert.equal(new Set([timeoutId, intervalId, frameId]).size, 3);
  queue.clearTimeout(intervalId);
  assert.equal(queue.pendingCount(), 2);
  platform.setNow(50);
  platform.runFrames();
  assert.deepEqual(stamps, []);
  queue.dispose();
});

test('M1342 PQ: interval cleared by an earlier callback in the same flush never fires', () => {
  const { platform, queue } = platformQueue(0);
  const events = [];
  const holder = {};
  queue.setTimeout(() => {
    events.push('clearer');
    queue.clearInterval(holder.id);
  }, 10);
  holder.id = queue.setInterval(() => events.push('tick'), 10);
  platform.setNow(10);
  platform.runFrames();
  assert.deepEqual(events, ['clearer']);
  assert.equal(queue.pendingCount(), 0);
  platform.setNow(20);
  platform.runFrames();
  assert.deepEqual(events, ['clearer']);
  queue.dispose();
});

test('M1342 PQ: overdue one-shots in one flush run in deadline order', () => {
  const { platform, queue } = platformQueue(0);
  const events = [];
  queue.setTimeout(() => events.push('a@30'), 30);
  queue.setTimeout(() => events.push('b@10'), 10);
  queue.setTimeout(() => events.push('c@20'), 20);
  platform.setNow(50);
  platform.runFrames();
  assert.deepEqual(events, ['b@10', 'c@20', 'a@30']);
  queue.dispose();
});

test('M1342 PQ: zero delay means due now but still needs a flush; interval 0 clamps to 1ms', () => {
  const { platform, queue } = platformQueue(0);
  const calls = [];
  queue.setTimeout(() => calls.push('zero'), 0);
  assert.deepEqual(calls, []);
  platform.runFrames();
  assert.deepEqual(calls, ['zero']);
  const stamps = [];
  const id = queue.setInterval(() => stamps.push(platform.now()), 0);
  for (const t of [1, 2, 3]) {
    platform.setNow(t);
    platform.runFrames();
  }
  assert.deepEqual(stamps, [1, 2, 3]);
  queue.clearInterval(id);
  queue.dispose();
});

test('M1342 PQ: a throwing timer does not stop its due siblings and is routed to onError', () => {
  const platform = createManualPlatform(0);
  const errors = [];
  const queue = createPlatformTimerQueue({
    platform,
    now: () => platform.now(),
    onError: (err, kind) => errors.push([err.message, kind]),
  });
  const events = [];
  queue.setTimeout(() => { throw new Error('pq boom'); }, 10);
  queue.setTimeout(() => events.push('sibling'), 10);
  platform.setNow(10);
  platform.runFrames();
  assert.deepEqual(events, ['sibling']);
  assert.deepEqual(errors, [['pq boom', 'timeout']]);
  queue.dispose();
});

test('M1342: clearing unknown ids is a no-op in both implementations', () => {
  const { queue } = platformQueue(0);
  queue.clearTimeout(999999);
  queue.clearInterval('nope');
  queue.clearTimeout(undefined);
  queue.cancelFrame(12345);
  assert.equal(queue.pendingCount(), 0);
  queue.dispose();

  const { svc } = schedulerService(0);
  svc.clearTimeout(999999);
  svc.clearInterval(undefined);
  svc.cancelAnimationFrame('nope');
  assert.equal(svc.pendingCount(), 0);
  svc.dispose();
});

test('M1342: dispose inside a callback prevents due siblings in the same flush', () => {
  const pq = platformQueue(0);
  const pqEvents = [];
  pq.queue.setTimeout(() => {
    pqEvents.push('first');
    pq.queue.dispose();
  }, 10);
  pq.queue.setTimeout(() => pqEvents.push('second'), 10);
  pq.platform.setNow(10);
  pq.platform.runFrames();
  assert.deepEqual(pqEvents, ['first']);
  assert.equal(pq.queue.pendingCount(), 0);

  const { scheduler, svc } = schedulerService(0);
  const svcEvents = [];
  svc.setTimeout(() => {
    svcEvents.push('first');
    svc.dispose();
  }, 10);
  svc.setTimeout(() => svcEvents.push('second'), 10);
  scheduler.advance(10);
  assert.deepEqual(svcEvents, ['first']);
  assert.equal(svc.pendingCount(), 0);
});
