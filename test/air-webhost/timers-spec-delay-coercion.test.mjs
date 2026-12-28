import test from 'node:test';
import assert from 'node:assert/strict';

import { createPlatformTimerQueue, createTimerService } from '../../src/air-webhost/timers.mjs';

import { createFakePlatform, createFakeScheduler } from './helpers.mjs';

/**
 * M1025 HTML delay coercion: Number() conversion, NaN/negative/non-finite
 * clamping to 0, the 2^32 wrap, and the 1ms minimum interval clamp. Zero
 * delays must never produce a negative deadline or a tight loop.
 */

test('M1025 service+scheduler: "100" string delays fire at 100ms (timeout and interval)', () => {
  const scheduler = createFakeScheduler(0);
  const svc = createTimerService({ scheduler, now: () => scheduler.now() });
  const timeouts = [];
  const ticks = [];
  svc.setTimeout(() => timeouts.push(scheduler.now()), '100');
  const iv = svc.setInterval(() => ticks.push(scheduler.now()), '100');
  scheduler.advance(99);
  assert.deepEqual(timeouts, []);
  assert.deepEqual(ticks, []);
  scheduler.advance(1);
  assert.deepEqual(timeouts, [100]);
  assert.deepEqual(ticks, [100]);
  scheduler.advance(100);
  assert.deepEqual(ticks, [100, 200]);
  svc.clearInterval(iv);
  svc.dispose();
});

test('M1025 service+scheduler: negative/NaN/undefined/null delays fire immediately at now (timeout)', () => {
  const scheduler = createFakeScheduler(500);
  const svc = createTimerService({ scheduler, now: () => scheduler.now() });
  const calls = [];
  svc.setTimeout(() => calls.push(['neg', scheduler.now()]), -10);
  svc.setTimeout(() => calls.push(['nan', scheduler.now()]), Number.NaN);
  svc.setTimeout(() => calls.push(['undef', scheduler.now()]), undefined);
  svc.setTimeout(() => calls.push(['null', scheduler.now()]), null);
  svc.setTimeout(() => calls.push(['inf', scheduler.now()]), Number.POSITIVE_INFINITY);
  svc.setTimeout(() => calls.push(['neginf', scheduler.now()]), Number.NEGATIVE_INFINITY);
  svc.setTimeout(() => calls.push(['str', scheduler.now()]), 'abc');
  svc.setTimeout(() => calls.push(['bool', scheduler.now()]), true);
  scheduler.advance(0);
  assert.deepEqual(calls, [
    ['neg', 500], ['nan', 500], ['undef', 500], ['null', 500],
    ['inf', 500], ['neginf', 500], ['str', 500],
  ]);
  scheduler.advance(1);
  assert.deepEqual(calls, [
    ['neg', 500], ['nan', 500], ['undef', 500], ['null', 500],
    ['inf', 500], ['neginf', 500], ['str', 500], ['bool', 501],
  ]);
  assert.equal(svc.pendingCount(), 0);
  svc.dispose();
});

test('M1025 service+scheduler: delays >= 2^32 wrap modulo 2^32', () => {
  const scheduler = createFakeScheduler(0);
  const svc = createTimerService({ scheduler, now: () => scheduler.now() });
  const calls = [];
  svc.setTimeout(() => calls.push(['wrap', scheduler.now()]), 4294967296 + 30);
  scheduler.advance(29);
  assert.deepEqual(calls, []);
  scheduler.advance(1);
  assert.deepEqual(calls, [['wrap', 30]]);
  svc.dispose();
});

test('M1025 service+scheduler: zero/negative/NaN intervals clamp to the 1ms minimum (no tight loop)', () => {
  const scheduler = createFakeScheduler(0);
  const svc = createTimerService({ scheduler, now: () => scheduler.now() });
  const neg = [];
  const nan = [];
  const zero = [];
  const negId = svc.setInterval(() => neg.push(scheduler.now()), -5);
  const nanId = svc.setInterval(() => nan.push(scheduler.now()), Number.NaN);
  const zeroId = svc.setInterval(() => zero.push(scheduler.now()), 0);
  scheduler.advance(3);
  assert.deepEqual(neg, [1, 2, 3]);
  assert.deepEqual(nan, [1, 2, 3]);
  assert.deepEqual(zero, [1, 2, 3]);
  svc.clearInterval(negId);
  svc.clearInterval(nanId);
  svc.clearInterval(zeroId);
  scheduler.advance(10);
  assert.deepEqual(neg, [1, 2, 3]);
  assert.deepEqual(nan, [1, 2, 3]);
  assert.deepEqual(zero, [1, 2, 3]);
  assert.equal(svc.pendingCount(), 0);
  svc.dispose();
});

test('M1025 platform queue: "100" string delays fire at 100ms (timeout and interval)', () => {
  const platform = createFakePlatform({ start: 0 });
  const queue = createPlatformTimerQueue({ platform, now: () => platform.now() });
  const timeouts = [];
  const ticks = [];
  queue.setTimeout(() => timeouts.push(platform.now()), '100');
  const iv = queue.setInterval(() => ticks.push(platform.now()), '100');
  platform.advanceNow(99);
  platform.runFrames();
  assert.deepEqual(timeouts, []);
  assert.deepEqual(ticks, []);
  platform.advanceNow(1);
  platform.runFrames();
  assert.deepEqual(timeouts, [100]);
  assert.deepEqual(ticks, [100]);
  queue.clearInterval(iv);
  queue.dispose();
});

test('M1025 platform queue: negative/NaN delays fire at the current time (timeout)', () => {
  const platform = createFakePlatform({ start: 500 });
  const queue = createPlatformTimerQueue({ platform, now: () => platform.now() });
  const calls = [];
  queue.setTimeout(() => calls.push(['neg', platform.now()]), -10);
  queue.setTimeout(() => calls.push(['nan', platform.now()]), Number.NaN);
  queue.setTimeout(() => calls.push(['undef', platform.now()]), undefined);
  platform.runFrames();
  assert.deepEqual(calls, [['neg', 500], ['nan', 500], ['undef', 500]]);
  queue.dispose();
});

test('M1025 platform queue: zero/negative/NaN intervals clamp to the 1ms minimum (no tight loop)', () => {
  const platform = createFakePlatform({ start: 0 });
  const queue = createPlatformTimerQueue({ platform, now: () => platform.now() });
  const neg = [];
  const nan = [];
  queue.setInterval(() => neg.push(platform.now()), -5);
  queue.setInterval(() => nan.push(platform.now()), Number.NaN);
  for (const t of [1, 2, 3]) {
    platform.setNow(t);
    platform.runFrames();
  }
  assert.deepEqual(neg, [1, 2, 3]);
  assert.deepEqual(nan, [1, 2, 3]);
  queue.dispose();
});

test('M1025 platform queue: fractional delays keep sub-millisecond precision', () => {
  const platform = createFakePlatform({ start: 0 });
  const queue = createPlatformTimerQueue({ platform, now: () => platform.now() });
  const calls = [];
  queue.setTimeout(() => calls.push(platform.now()), 2.5);
  platform.setNow(2);
  platform.runFrames();
  assert.deepEqual(calls, []);
  platform.setNow(2.5);
  platform.runFrames();
  assert.deepEqual(calls, [2.5]);
  queue.dispose();
});

test('M1025 platform queue: delays >= 2^32 wrap modulo 2^32', () => {
  const platform = createFakePlatform({ start: 0 });
  const queue = createPlatformTimerQueue({ platform, now: () => platform.now() });
  const calls = [];
  queue.setTimeout(() => calls.push(platform.now()), 4294967296 + 30);
  platform.setNow(29);
  platform.runFrames();
  assert.deepEqual(calls, []);
  platform.setNow(30);
  platform.runFrames();
  assert.deepEqual(calls, [30]);
  queue.dispose();
});
