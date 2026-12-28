import test from 'node:test';
import assert from 'node:assert/strict';

import { createPlatformTimerQueue, createTimerService } from '../../src/air-webhost/timers.mjs';

import { createFakePlatform, createFakeScheduler } from './helpers.mjs';

/**
 * M1025 callback lifecycle: one-shot timers leave the active set BEFORE
 * their callback runs; intervals stay registered while their callback runs
 * so an interval that clears itself inside its callback never fires again.
 */

test('M1025 service+scheduler: timeout is removed from the active set before its callback runs', () => {
  const scheduler = createFakeScheduler(0);
  const svc = createTimerService({ scheduler, now: () => scheduler.now() });
  const seen = [];
  const ownId = svc.setTimeout(() => {
    seen.push(['pendingInside', svc.pendingCount()]);
    svc.clearTimeout(ownId);
    seen.push(['afterSelfClear', svc.pendingCount()]);
    svc.setTimeout(() => seen.push(['rescheduled', scheduler.now()]), 5);
    seen.push(['afterReschedule', svc.pendingCount()]);
  }, 10);
  scheduler.advance(10);
  assert.deepEqual(seen, [['pendingInside', 0], ['afterSelfClear', 0], ['afterReschedule', 1]]);
  scheduler.advance(5);
  assert.deepEqual(seen, [
    ['pendingInside', 0], ['afterSelfClear', 0], ['afterReschedule', 1], ['rescheduled', 15],
  ]);
  assert.equal(svc.pendingCount(), 0);
  svc.dispose();
});

test('M1025 service+scheduler: interval stays registered inside its callback so self-clear stops it', () => {
  const scheduler = createFakeScheduler(0);
  const svc = createTimerService({ scheduler, now: () => scheduler.now() });
  const ticks = [];
  const pendingInside = [];
  const id = svc.setInterval(() => {
    ticks.push(scheduler.now());
    pendingInside.push(svc.pendingCount());
    if (ticks.length === 2) svc.clearInterval(id);
  }, 20);
  scheduler.advance(200);
  assert.deepEqual(ticks, [20, 40]);
  assert.deepEqual(pendingInside, [1, 1]);
  assert.equal(svc.pendingCount(), 0);
  assert.equal(scheduler.pendingTimers(), 0);
  svc.dispose();
});

test('M1025 service+scheduler: clearTimeout(ownId) inside an interval callback also stops it', () => {
  const scheduler = createFakeScheduler(0);
  const svc = createTimerService({ scheduler, now: () => scheduler.now() });
  let count = 0;
  const id = svc.setInterval(() => {
    count += 1;
    svc.clearTimeout(id);
  }, 15);
  scheduler.advance(150);
  assert.equal(count, 1);
  assert.equal(svc.pendingCount(), 0);
  svc.dispose();
});

test('M1025 service+scheduler: an interval survives a throwing callback and keeps ticking', () => {
  const scheduler = createFakeScheduler(0);
  const errors = [];
  const svc = createTimerService({
    scheduler,
    now: () => scheduler.now(),
    onCallbackError: (err, kind) => errors.push([err.message, kind]),
  });
  const ticks = [];
  const id = svc.setInterval(() => {
    ticks.push(scheduler.now());
    if (ticks.length === 1) throw new Error('tick boom');
  }, 10);
  scheduler.advance(35);
  assert.deepEqual(ticks, [10, 20, 30]);
  assert.deepEqual(errors, [['tick boom', 'interval']]);
  assert.equal(svc.pendingCount(), 1);
  svc.clearInterval(id);
  svc.dispose();
});

test('M1025 service+scheduler: an interval can schedule work from inside its callback', () => {
  const scheduler = createFakeScheduler(0);
  const svc = createTimerService({ scheduler, now: () => scheduler.now() });
  const events = [];
  const id = svc.setInterval(() => {
    events.push(['tick', scheduler.now()]);
    svc.setTimeout(() => events.push(['deferred', scheduler.now()]), 5);
    if (events.filter((e) => e[0] === 'tick').length === 2) svc.clearInterval(id);
  }, 20);
  scheduler.advance(100);
  assert.deepEqual(events, [
    ['tick', 20], ['deferred', 25], ['tick', 40], ['deferred', 45],
  ]);
  assert.equal(svc.pendingCount(), 0);
  svc.dispose();
});

test('M1025 platform queue: timeout is removed from the active set before its callback runs', () => {
  const platform = createFakePlatform({ start: 0 });
  const queue = createPlatformTimerQueue({ platform, now: () => platform.now() });
  const seen = [];
  const ownId = queue.setTimeout(() => {
    seen.push(['pendingInside', queue.pendingCount()]);
    queue.clearTimeout(ownId);
    seen.push(['afterSelfClear', queue.pendingCount()]);
    queue.setTimeout(() => seen.push(['rescheduled', platform.now()]), 5);
    seen.push(['afterReschedule', queue.pendingCount()]);
  }, 10);
  platform.advanceNow(10);
  platform.runFrames();
  assert.deepEqual(seen, [['pendingInside', 0], ['afterSelfClear', 0], ['afterReschedule', 1]]);
  platform.advanceNow(5);
  platform.runFrames();
  assert.deepEqual(seen, [
    ['pendingInside', 0], ['afterSelfClear', 0], ['afterReschedule', 1], ['rescheduled', 15],
  ]);
  assert.equal(queue.pendingCount(), 0);
  queue.dispose();
});

test('M1025 platform queue: interval stays registered inside its callback so self-clear stops it', () => {
  const platform = createFakePlatform({ start: 0 });
  const queue = createPlatformTimerQueue({ platform, now: () => platform.now() });
  const ticks = [];
  const pendingInside = [];
  const id = queue.setInterval(() => {
    ticks.push(platform.now());
    pendingInside.push(queue.pendingCount());
    if (ticks.length === 2) queue.clearInterval(id);
  }, 20);
  for (const t of [20, 40, 60, 80, 100]) {
    platform.setNow(t);
    platform.runFrames();
  }
  assert.deepEqual(ticks, [20, 40]);
  assert.deepEqual(pendingInside, [1, 1]);
  assert.equal(queue.pendingCount(), 0);
  queue.dispose();
});

test('M1025 platform queue: chords scheduled from callbacks due in the same frame still run in order', () => {
  const platform = createFakePlatform({ start: 0 });
  const queue = createPlatformTimerQueue({ platform, now: () => platform.now() });
  const order = [];
  queue.setTimeout(() => {
    order.push('outer');
    queue.setTimeout(() => order.push('inner'), 0);
  }, 10);
  platform.advanceNow(10);
  platform.runFrames();
  assert.deepEqual(order, ['outer']);
  platform.runFrames();
  assert.deepEqual(order, ['outer', 'inner']);
  queue.dispose();
});
