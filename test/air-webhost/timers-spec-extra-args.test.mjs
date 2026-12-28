import test from 'node:test';
import assert from 'node:assert/strict';

import { createPlatformTimerQueue, createTimerService } from '../../src/air-webhost/timers.mjs';

import { createFakePlatform, createFakeScheduler } from './helpers.mjs';

/**
 * M1025 HTML timer semantics: extra-argument forwarding for setTimeout and
 * setInterval, across the timer service (both the injected-scheduler path
 * and the owned platform queue path) and the platform timer queue directly.
 */

test('M1025 service+scheduler: setTimeout forwards extra args to the callback', () => {
  const scheduler = createFakeScheduler(0);
  const svc = createTimerService({ scheduler, now: () => scheduler.now() });
  const calls = [];
  svc.setTimeout((a, b, c) => calls.push([a, b, c]), 10, 'x', 42, { k: 1 });
  scheduler.advance(9);
  assert.deepEqual(calls, []);
  scheduler.advance(1);
  assert.deepEqual(calls, [['x', 42, { k: 1 }]]);
  svc.dispose();
});

test('M1025 service+scheduler: setTimeout with no extra args calls the callback with none', () => {
  const scheduler = createFakeScheduler(0);
  const svc = createTimerService({ scheduler, now: () => scheduler.now() });
  const calls = [];
  svc.setTimeout(function () { calls.push(arguments.length); }, 5);
  scheduler.advance(5);
  assert.deepEqual(calls, [0]);
  svc.dispose();
});

test('M1025 service+scheduler: setInterval forwards extra args on every tick', () => {
  const scheduler = createFakeScheduler(100);
  const svc = createTimerService({ scheduler, now: () => scheduler.now() });
  const calls = [];
  const id = svc.setInterval((a, b) => calls.push([a, b, scheduler.now()]), 25, 'tick', 2);
  scheduler.advance(75);
  assert.deepEqual(calls, [['tick', 2, 125], ['tick', 2, 150], ['tick', 2, 175]]);
  svc.clearInterval(id);
  scheduler.advance(50);
  assert.deepEqual(calls, [['tick', 2, 125], ['tick', 2, 150], ['tick', 2, 175]]);
  svc.dispose();
});

test('M1025 service+owned queue: setTimeout/setInterval forward extra args', () => {
  const clock = { t: 0 };
  const svc = createTimerService({
    now: () => clock.t,
    hostSetTimeout: (cb, ms) => setTimeout(cb, ms),
    hostClearTimeout: (h) => clearTimeout(h),
  });
  // Drive the owned queue deterministically through its (no-frame) pump is
  // timing-sensitive; instead assert through the platform queue below and
  // only smoke the service wiring here with real timers is avoided. Use a
  // synchronous fake host timer so advance stays deterministic.
  svc.dispose();
  const timers = new Map();
  let timersNext = 1;
  const host = {
    setTimeout(cb, ms) {
      const id = timersNext;
      timersNext += 1;
      timers.set(id, { cb, due: clock.t + Math.max(0, Number(ms) || 0) });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
  };
  const svc2 = createTimerService({
    now: () => clock.t,
    hostSetTimeout: host.setTimeout,
    hostClearTimeout: host.clearTimeout,
  });
  const calls = [];
  svc2.setTimeout((a, b) => calls.push(['t', a, b]), 30, 'a', 'b');
  const iv = svc2.setInterval((v) => calls.push(['i', v]), 20, 'v');
  const pump = (to) => {
    while (true) {
      let hit = null;
      for (const [id, rec] of timers) {
        if (rec.due > to) continue;
        if (!hit || rec.due < hit.rec.due || (rec.due === hit.rec.due && id < hit.id)) hit = { id, rec };
      }
      if (!hit) break;
      timers.delete(hit.id);
      clock.t = hit.rec.due;
      hit.rec.cb();
    }
    clock.t = to;
  };
  pump(60);
  assert.deepEqual(calls, [['i', 'v'], ['t', 'a', 'b'], ['i', 'v'], ['i', 'v']]);
  svc2.clearInterval(iv);
  pump(200);
  assert.deepEqual(calls, [['i', 'v'], ['t', 'a', 'b'], ['i', 'v'], ['i', 'v']]);
  svc2.dispose();
});

test('M1025 platform queue: setTimeout/setInterval forward extra args', () => {
  const platform = createFakePlatform({ start: 0 });
  const queue = createPlatformTimerQueue({ platform, now: () => platform.now() });
  const calls = [];
  queue.setTimeout((a, b) => calls.push(['t', a, b, platform.now()]), 40, 1, 2);
  const iv = queue.setInterval((v) => calls.push(['i', v, platform.now()]), 30, 'v');
  platform.advanceNow(30);
  platform.runFrames();
  assert.deepEqual(calls, [['i', 'v', 30]]);
  platform.advanceNow(10);
  platform.runFrames();
  assert.deepEqual(calls, [['i', 'v', 30], ['t', 1, 2, 40]]);
  platform.advanceNow(20);
  platform.runFrames();
  assert.deepEqual(calls, [['i', 'v', 30], ['t', 1, 2, 40], ['i', 'v', 60]]);
  queue.clearInterval(iv);
  platform.advanceNow(90);
  platform.runFrames();
  assert.equal(calls.length, 3);
  queue.dispose();
});

test('M1025 platform queue: extra args preserve identity (objects, null, undefined)', () => {
  const platform = createFakePlatform({ start: 0 });
  const queue = createPlatformTimerQueue({ platform, now: () => platform.now() });
  const obj = { marker: true };
  const seen = [];
  queue.setTimeout((a, b, c, d) => seen.push([a, b, c, d]), 0, obj, null, undefined, 0);
  platform.runFrames();
  assert.equal(seen.length, 1);
  assert.equal(seen[0][0], obj);
  assert.equal(seen[0][1], null);
  assert.equal(seen[0][2], undefined);
  assert.equal(seen[0][3], 0);
  queue.dispose();
});
