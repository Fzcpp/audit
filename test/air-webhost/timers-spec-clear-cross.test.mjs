import test from 'node:test';
import assert from 'node:assert/strict';

import { createPlatformTimerQueue, createTimerService } from '../../src/air-webhost/timers.mjs';

import { createFakePlatform, createFakeScheduler } from './helpers.mjs';

/**
 * M1025 shared ID pool: clearTimeout cancels an interval ID and
 * clearInterval cancels a timeout ID (HTML "clear a timeout" algorithm),
 * IDs are unique and never reused, and a cancelled timer never fires.
 */

test('M1025 service+scheduler: clearTimeout cancels an interval ID and clearInterval cancels a timeout ID', () => {
  const scheduler = createFakeScheduler(0);
  const svc = createTimerService({ scheduler, now: () => scheduler.now() });
  const ticks = [];
  const intervalId = svc.setInterval(() => ticks.push(scheduler.now()), 20);
  svc.clearTimeout(intervalId);
  assert.equal(svc.pendingCount(), 0);
  scheduler.advance(100);
  assert.deepEqual(ticks, []);

  const calls = [];
  const timeoutId = svc.setTimeout(() => calls.push('never'), 10);
  svc.clearInterval(timeoutId);
  assert.equal(svc.pendingCount(), 0);
  scheduler.advance(100);
  assert.deepEqual(calls, []);
  assert.equal(scheduler.pendingTimers(), 0);
  svc.dispose();
});

test('M1025 service+owned queue: cross-clear works in both directions', () => {
  const platform = createFakePlatform({ start: 0 });
  const svc = createTimerService({ platform, now: () => platform.now() });
  const ticks = [];
  const intervalId = svc.setInterval(() => ticks.push(platform.now()), 20);
  svc.clearTimeout(intervalId);
  assert.equal(svc.pendingCount(), 0);
  platform.advanceNow(100);
  platform.runFrames();
  assert.deepEqual(ticks, []);

  const calls = [];
  const timeoutId = svc.setTimeout(() => calls.push('never'), 10);
  svc.clearInterval(timeoutId);
  assert.equal(svc.pendingCount(), 0);
  platform.advanceNow(50);
  platform.runFrames();
  assert.deepEqual(calls, []);
  svc.dispose();
});

test('M1025 platform queue: cross-clear works in both directions', () => {
  const platform = createFakePlatform({ start: 0 });
  const queue = createPlatformTimerQueue({ platform, now: () => platform.now() });
  const ticks = [];
  const intervalId = queue.setInterval(() => ticks.push(platform.now()), 20);
  queue.clearTimeout(intervalId);
  assert.equal(queue.pendingCount(), 0);
  platform.advanceNow(100);
  platform.runFrames();
  assert.deepEqual(ticks, []);

  const calls = [];
  const timeoutId = queue.setTimeout(() => calls.push('never'), 10);
  queue.clearInterval(timeoutId);
  assert.equal(queue.pendingCount(), 0);
  platform.advanceNow(50);
  platform.runFrames();
  assert.deepEqual(calls, []);
  queue.dispose();
});

test('M1025 service: timer IDs are unique, monotonic and never reused across kinds', () => {
  const scheduler = createFakeScheduler(0);
  const svc = createTimerService({ scheduler, now: () => scheduler.now() });
  const ids = [];
  ids.push(svc.setTimeout(() => {}, 1000));
  ids.push(svc.setInterval(() => {}, 1000));
  ids.push(svc.requestAnimationFrame(() => {}));
  assert.deepEqual(ids, [1, 2, 3]);
  svc.clearTimeout(ids[0]);
  svc.clearInterval(ids[1]);
  svc.cancelAnimationFrame(ids[2]);
  const fresh = svc.setTimeout(() => {}, 1000);
  assert.equal(fresh, 4);
  assert.ok(!ids.includes(fresh));
  svc.dispose();
});

test('M1025 platform queue: timer IDs are unique and never reused, frames included', () => {
  const platform = createFakePlatform({ start: 0 });
  const queue = createPlatformTimerQueue({ platform, now: () => platform.now() });
  const a = queue.setTimeout(() => {}, 1000);
  const b = queue.setInterval(() => {}, 1000);
  const c = queue.requestFrame(() => {});
  assert.deepEqual([a, b, c], [1, 2, 3]);
  assert.equal(new Set([a, b, c]).size, 3);
  queue.clearTimeout(a);
  queue.clearInterval(b);
  queue.cancelFrame(c);
  const d = queue.setTimeout(() => {}, 1000);
  assert.equal(d, 4);
  assert.ok(![a, b, c].includes(d));
  queue.dispose();
});

test('M1025 service: timeout and rAF IDs share one pool with no collisions', () => {
  const platform = createFakePlatform({ start: 0 });
  const svc = createTimerService({ platform, now: () => platform.now() });
  const a = svc.setTimeout(() => {}, 1000);
  const b = svc.requestAnimationFrame(() => {});
  const c = svc.setInterval(() => {}, 1000);
  assert.deepEqual([a, b, c], [1, 2, 3]);
  assert.equal(new Set([a, b, c]).size, 3);
  svc.clearTimeout(a);
  svc.cancelAnimationFrame(b);
  svc.clearInterval(c);
  const d = svc.setTimeout(() => {}, 1000);
  assert.equal(d, 4);
  svc.dispose();
});

test('M1025 service: clearing an unknown, stale or already-fired ID is a safe no-op', () => {
  const scheduler = createFakeScheduler(0);
  const svc = createTimerService({ scheduler, now: () => scheduler.now() });
  svc.clearTimeout(999);
  svc.clearInterval(999);
  svc.clearTimeout(-1);
  svc.clearTimeout(0);
  svc.clearTimeout(undefined);
  const calls = [];
  const id = svc.setTimeout(() => calls.push('fired'), 10);
  scheduler.advance(10);
  assert.deepEqual(calls, ['fired']);
  svc.clearTimeout(id);
  svc.clearInterval(id);
  scheduler.advance(100);
  assert.deepEqual(calls, ['fired']);
  assert.equal(svc.pendingCount(), 0);
  svc.dispose();
});

test('M1025 service: a cancelled timer never fires even when cleared from another callback', () => {
  const scheduler = createFakeScheduler(0);
  const svc = createTimerService({ scheduler, now: () => scheduler.now() });
  const calls = [];
  let victimId = null;
  svc.setTimeout(() => {
    calls.push('killer');
    svc.clearTimeout(victimId);
  }, 10);
  victimId = svc.setTimeout(() => calls.push('victim'), 10);
  scheduler.advance(10);
  assert.deepEqual(calls, ['killer']);
  assert.equal(svc.pendingCount(), 0);
  svc.dispose();
});
