import test from 'node:test';
import assert from 'node:assert/strict';

import { createPlatformTimerQueue, createTimerService } from '../../src/air-webhost/timers.mjs';

import { createFakePlatform, createFakeScheduler } from './helpers.mjs';

/**
 * M1025 HTML nested-timeout clamp: a timeout scheduled from inside a timer
 * callback inherits nestingLevel + 1; from level 5 the effective delay is
 * at least 4ms. Intervals are never nesting-clamped, and a delay already
 * >= 4ms at a deep level is passed through unchanged.
 */

test('M1025 service+scheduler: zero-delay timeout chain clamps to 4ms from nesting level 5', () => {
  const scheduler = createFakeScheduler(0);
  const svc = createTimerService({ scheduler, now: () => scheduler.now() });
  const fires = [];
  function step() {
    fires.push(scheduler.now());
    if (fires.length < 7) svc.setTimeout(step, 0);
  }
  svc.setTimeout(step, 0);
  scheduler.advance(0);
  assert.deepEqual(fires, [0, 0, 0, 0, 0]);
  scheduler.advance(3);
  assert.deepEqual(fires, [0, 0, 0, 0, 0]);
  scheduler.advance(1);
  assert.deepEqual(fires, [0, 0, 0, 0, 0, 4]);
  scheduler.advance(4);
  assert.deepEqual(fires, [0, 0, 0, 0, 0, 4, 8]);
  assert.equal(svc.pendingCount(), 0);
  svc.dispose();
});

test('M1025 service+scheduler: a delay already >= 4ms at a deep nesting level is not shortened', () => {
  const scheduler = createFakeScheduler(0);
  const svc = createTimerService({ scheduler, now: () => scheduler.now() });
  const fires = [];
  function step() {
    fires.push(scheduler.now());
    if (fires.length === 6) {
      // Fired at t=4 (clamped level 5); a 10ms delay from here stays 10ms.
      svc.setTimeout(() => fires.push(['deep10', scheduler.now()]), 10);
    } else {
      svc.setTimeout(step, 0);
    }
  }
  svc.setTimeout(step, 0);
  scheduler.advance(4);
  assert.deepEqual(fires, [0, 0, 0, 0, 0, 4]);
  scheduler.advance(9);
  assert.deepEqual(fires, [0, 0, 0, 0, 0, 4]);
  scheduler.advance(1);
  assert.deepEqual(fires, [0, 0, 0, 0, 0, 4, ['deep10', 14]]);
  svc.dispose();
});

test('M1025 service+scheduler: intervals scheduled from a deep callback are not nesting-clamped', () => {
  const scheduler = createFakeScheduler(0);
  const svc = createTimerService({ scheduler, now: () => scheduler.now() });
  const ticks = [];
  let depth = 0;
  function step() {
    depth += 1;
    if (depth < 6) {
      svc.setTimeout(step, 0);
    } else {
      // Inside the level-5 (clamped, t=4) callback: a 2ms interval ticks at
      // 6, 8, ... (a clamped interval would tick at 8, 12, ...).
      svc.setInterval(() => ticks.push(scheduler.now()), 2);
    }
  }
  svc.setTimeout(step, 0);
  scheduler.advance(4);
  assert.deepEqual(ticks, []);
  scheduler.advance(2);
  assert.deepEqual(ticks, [6]);
  scheduler.advance(2);
  assert.deepEqual(ticks, [6, 8]);
  svc.dispose();
});

test('M1025 service+scheduler: a top-level zero-delay timeout is never clamped', () => {
  const scheduler = createFakeScheduler(700);
  const svc = createTimerService({ scheduler, now: () => scheduler.now() });
  const fires = [];
  svc.setTimeout(() => fires.push(scheduler.now()), 0);
  svc.setTimeout(() => fires.push(scheduler.now()), 3);
  scheduler.advance(0);
  assert.deepEqual(fires, [700]);
  scheduler.advance(3);
  assert.deepEqual(fires, [700, 703]);
  svc.dispose();
});

test('M1025 platform queue: zero-delay timeout chain clamps to 4ms from nesting level 5', () => {
  const platform = createFakePlatform({ start: 0 });
  const queue = createPlatformTimerQueue({ platform, now: () => platform.now() });
  const fires = [];
  function step() {
    fires.push(platform.now());
    if (fires.length < 7) queue.setTimeout(step, 0);
  }
  queue.setTimeout(step, 0);
  // Each frame runs one generation of the chain (due snapshot per frame).
  for (let i = 0; i < 5; i += 1) platform.runFrames();
  assert.deepEqual(fires, [0, 0, 0, 0, 0]);
  // Level-5 timer is due at 4ms, not immediately.
  platform.runFrames();
  assert.deepEqual(fires, [0, 0, 0, 0, 0]);
  platform.setNow(3);
  platform.runFrames();
  assert.deepEqual(fires, [0, 0, 0, 0, 0]);
  platform.setNow(4);
  platform.runFrames();
  assert.deepEqual(fires, [0, 0, 0, 0, 0, 4]);
  platform.setNow(7);
  platform.runFrames();
  assert.deepEqual(fires, [0, 0, 0, 0, 0, 4]);
  platform.setNow(8);
  platform.runFrames();
  assert.deepEqual(fires, [0, 0, 0, 0, 0, 4, 8]);
  assert.equal(queue.pendingCount(), 0);
  queue.dispose();
});

test('M1025 platform queue: intervals scheduled from a deep callback are not nesting-clamped', () => {
  const platform = createFakePlatform({ start: 0 });
  const queue = createPlatformTimerQueue({ platform, now: () => platform.now() });
  const ticks = [];
  let depth = 0;
  function step() {
    depth += 1;
    if (depth < 6) {
      queue.setTimeout(step, 0);
    } else {
      queue.setInterval(() => ticks.push(platform.now()), 2);
    }
  }
  queue.setTimeout(step, 0);
  for (let i = 0; i < 6; i += 1) platform.runFrames();
  platform.setNow(4);
  platform.runFrames();
  assert.deepEqual(ticks, []);
  platform.setNow(5);
  platform.runFrames();
  assert.deepEqual(ticks, []);
  platform.setNow(6);
  platform.runFrames();
  assert.deepEqual(ticks, [6]);
  platform.setNow(8);
  platform.runFrames();
  assert.deepEqual(ticks, [6, 8]);
  queue.dispose();
});
