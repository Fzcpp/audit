import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { createFakeScheduler, createFakePlatform } from './helpers.mjs';

const VIEWPORT = { width: 800, height: 600, dpr: 1 };

function blankDoc() {
  return createVirtualDocument();
}

test('default platform.now/requestFrame queue fires timers only once due', () => {
  const platform = createFakePlatform({ start: 0 });
  const host = createAirWebHost({ doc: blankDoc(), platform, viewport: VIEWPORT });
  const calls = [];
  const id = host.setTimeout((a, b) => calls.push([a, b, host.performance.now()]), 50, 'x', 'y');
  assert.equal(typeof id, 'number');
  assert.equal(host.pendingTimers(), 1);
  assert.equal(platform.pendingFrames(), 1);

  platform.advanceNow(49);
  platform.runFrames();
  assert.deepEqual(calls, []);
  assert.equal(host.pendingTimers(), 1);
  assert.equal(platform.pendingFrames(), 1);

  platform.advanceNow(1);
  platform.runFrames();
  assert.deepEqual(calls, [['x', 'y', 50]]);
  assert.equal(host.pendingTimers(), 0);
  assert.equal(platform.pendingFrames(), 0);
  host.dispose();
});

test('default queue interval reschedules across frames and clearInterval stops it', () => {
  const platform = createFakePlatform({ start: 100 });
  const host = createAirWebHost({ doc: blankDoc(), platform, viewport: VIEWPORT });
  const calls = [];
  const id = host.setInterval(() => calls.push(host.performance.now()), 30);
  assert.equal(host.pendingTimers(), 1);

  platform.advanceNow(30);
  platform.runFrames();
  platform.advanceNow(30);
  platform.runFrames();
  platform.advanceNow(30);
  platform.runFrames();
  assert.deepEqual(calls, [130, 160, 190]);
  assert.equal(host.pendingTimers(), 1);

  host.clearInterval(id);
  assert.equal(host.pendingTimers(), 0);
  platform.advanceNow(90);
  platform.runFrames();
  assert.deepEqual(calls, [130, 160, 190]);
  host.dispose();
});

test('rAF uses platform.requestFrame/cancelFrame and carries the frame timestamp', () => {
  const platform = createFakePlatform({ start: 10 });
  const host = createAirWebHost({ doc: blankDoc(), platform, viewport: VIEWPORT });
  const times = [];
  host.requestAnimationFrame((time) => times.push(time));
  const canceled = host.requestAnimationFrame(() => times.push('never'));
  host.cancelAnimationFrame(canceled);
  assert.equal(host.pendingTimers(), 1);

  platform.runFrames(123.5);
  assert.deepEqual(times, [123.5]);
  assert.equal(host.pendingTimers(), 0);

  host.requestAnimationFrame((time) => times.push(['fallback', time]));
  platform.runFrames();
  assert.deepEqual(times[1], ['fallback', 10]);
  host.dispose();
});

test('injected scheduler drives timeouts deterministically and clearTimeout prevents firing', () => {
  const scheduler = createFakeScheduler(1000);
  const host = createAirWebHost({ doc: blankDoc(), scheduler, viewport: VIEWPORT });
  const calls = [];
  const id = host.setTimeout((v) => calls.push([v, scheduler.now()]), 25, 'ok');
  const cancelled = host.setTimeout(() => calls.push('cancelled'), 10);
  host.clearTimeout(cancelled);
  assert.equal(host.performance.now(), 1000);
  assert.equal(host.pendingTimers(), 1);

  scheduler.advance(24);
  assert.deepEqual(calls, []);
  scheduler.advance(1);
  assert.deepEqual(calls, [['ok', 1025]]);
  assert.equal(host.performance.now(), 1025);
  assert.equal(host.pendingTimers(), 0);
  assert.equal(scheduler.pendingTimers(), 0);
  assert.ok(scheduler.cancelledTimers.includes(cancelled));
  assert.equal(typeof id, 'number');
  host.dispose();
});

test('injected scheduler intervals re-arm timeouts until cleared', () => {
  const scheduler = createFakeScheduler(0);
  const host = createAirWebHost({ doc: blankDoc(), scheduler, viewport: VIEWPORT });
  const stamps = [];
  const id = host.setInterval(() => stamps.push(scheduler.now()), 30);
  scheduler.advance(95);
  assert.deepEqual(stamps, [30, 60, 90]);
  assert.equal(host.pendingTimers(), 1);

  host.clearInterval(id);
  scheduler.advance(100);
  assert.deepEqual(stamps, [30, 60, 90]);
  assert.equal(host.pendingTimers(), 0);
  assert.equal(scheduler.pendingTimers(), 0);

  let selfClearing = 0;
  const clearId = host.setInterval(() => {
    selfClearing += 1;
    host.clearInterval(clearId);
  }, 10);
  scheduler.advance(50);
  assert.equal(selfClearing, 1);
  assert.equal(host.pendingTimers(), 0);
  host.dispose();
});

test('injected scheduler requestFrame/cancelFrame serve rAF', () => {
  const scheduler = createFakeScheduler(0);
  const host = createAirWebHost({ doc: blankDoc(), scheduler, viewport: VIEWPORT });
  const seen = [];
  host.requestAnimationFrame((time) => seen.push(['a', time]));
  const cancelled = host.requestAnimationFrame(() => seen.push(['never']));
  host.cancelAnimationFrame(cancelled);
  assert.equal(host.pendingTimers(), 1);
  assert.equal(scheduler.pendingFrames(), 1);
  scheduler.runFrames(55);
  assert.deepEqual(seen, [['a', 55]]);
  assert.equal(host.pendingTimers(), 0);
  assert.equal(scheduler.cancelledFrames.length, 1);
  host.dispose();
});

test('scheduler without requestFrame falls back to platform.requestFrame for rAF', () => {
  const baseScheduler = createFakeScheduler(0);
  const scheduler = {
    now: () => baseScheduler.now(),
    setTimeout: baseScheduler.setTimeout,
    clearTimeout: baseScheduler.clearTimeout,
  };
  const platform = createFakePlatform({ start: 0 });
  const host = createAirWebHost({ doc: blankDoc(), scheduler, platform, viewport: VIEWPORT });
  const seen = [];
  host.requestAnimationFrame((time) => seen.push(time));
  assert.equal(platform.pendingFrames(), 1);
  platform.runFrames(88);
  assert.deepEqual(seen, [88]);
  assert.equal(host.pendingTimers(), 0);
  host.dispose();
});

test('timer callback errors dispatch window error events and later timers keep running', () => {
  const scheduler = createFakeScheduler(0);
  const host = createAirWebHost({ doc: blankDoc(), scheduler, viewport: VIEWPORT });
  const events = [];
  const onerrorCalls = [];
  host.window.addEventListener('error', (event) => {
    events.push({ message: event.message, type: event.type });
  });
  host.window.onerror = (message, filename, lineno, colno, error) => {
    onerrorCalls.push({ message, filename, lineno, colno, hasError: !!error });
  };
  let after = 0;
  host.setTimeout(() => { throw new Error('timer boom'); }, 10);
  host.setTimeout(() => { after += 1; }, 20);
  let intervalTicks = 0;
  const intervalId = host.setInterval(() => {
    intervalTicks += 1;
    if (intervalTicks === 1) throw new Error('interval boom');
  }, 30);

  scheduler.advance(30);
  assert.equal(after, 1);
  assert.equal(intervalTicks, 1);
  assert.equal(host.errors.length, 2);
  assert.equal(host.errors[0].phase, 'timeout');
  assert.equal(host.errors[0].message, 'timer boom');
  assert.equal(host.errors[0].filename, host.location.href);
  assert.equal(events.length, 2);
  assert.equal(onerrorCalls.length, 2);
  assert.equal(onerrorCalls[0].message, 'timer boom');

  host.clearInterval(intervalId);
  scheduler.advance(30);
  assert.equal(host.pendingTimers(), 0);
  host.dispose();
});

test('dispose cancels pending timeouts, intervals and frames from an injected scheduler', () => {
  const scheduler = createFakeScheduler(0);
  const host = createAirWebHost({ doc: blankDoc(), scheduler, viewport: VIEWPORT });
  const calls = [];
  host.setTimeout(() => calls.push('timeout'), 10);
  host.setInterval(() => calls.push('interval'), 20);
  host.requestAnimationFrame(() => calls.push('raf'));
  assert.equal(host.pendingTimers(), 3);
  assert.equal(scheduler.pendingTimers(), 2);
  assert.equal(scheduler.pendingFrames(), 1);

  host.dispose();
  assert.equal(host.disposed, true);
  assert.equal(host.pendingTimers(), 0);
  assert.equal(scheduler.pendingTimers(), 0);
  assert.equal(scheduler.pendingFrames(), 0);
  scheduler.advance(100);
  scheduler.runFrames(10);
  assert.deepEqual(calls, []);
  host.dispose();
  assert.throws(() => host.setTimeout(() => {}, 1), /disposed/);
  assert.throws(() => host.setInterval(() => {}, 1), /disposed/);
  assert.throws(() => host.requestAnimationFrame(() => {}), /disposed/);
  host.clearTimeout(999);
  host.clearInterval(999);
  host.cancelAnimationFrame(999);
});

test('default platform queue dispose cancels pending timers and animation frames', () => {
  const platform = createFakePlatform({ start: 0 });
  const host = createAirWebHost({ doc: blankDoc(), platform, viewport: VIEWPORT });
  const calls = [];
  host.setTimeout(() => calls.push('timeout'), 10);
  host.setInterval(() => calls.push('interval'), 20);
  host.requestAnimationFrame(() => calls.push('raf'));
  assert.equal(platform.pendingFrames(), 2);
  host.dispose();
  assert.equal(host.pendingTimers(), 0);
  assert.equal(platform.pendingFrames(), 0);
  platform.advanceNow(100);
  platform.runFrames();
  assert.deepEqual(calls, []);
});

test('timer argument validation and delay clamping', () => {
  const scheduler = createFakeScheduler(5);
  const host = createAirWebHost({ doc: blankDoc(), scheduler, viewport: VIEWPORT });
  assert.throws(() => host.setTimeout('code', 1), TypeError);
  assert.throws(() => host.setInterval(null, 1), TypeError);
  assert.throws(() => host.requestAnimationFrame(undefined), TypeError);

  const calls = [];
  host.setTimeout(() => calls.push('neg'), -10);
  host.setTimeout(() => calls.push('nan'), Number.NaN);
  scheduler.advance(0);
  assert.deepEqual(calls, ['neg', 'nan']);
  host.dispose();
});

function createWallClockPlatform(initialWall) {
  let wall = initialWall;
  let nextId = 1;
  const frames = new Map();
  return {
    now: () => wall,
    requestFrame(cb) {
      const id = nextId;
      nextId += 1;
      frames.set(id, cb);
      return id;
    },
    cancelFrame(id) { frames.delete(id); },
    setWall(value) { wall = value; },
    advanceWall(ms) { wall += ms; },
    runFrames(timestamp) {
      const entries = [...frames.entries()];
      frames.clear();
      for (const [, cb] of entries) cb(timestamp);
      return entries.length;
    },
    pendingFrames() { return frames.size; },
  };
}

test('default queue compares deadlines with now(), not rAF timestamps (wall clock + small timestamps)', () => {
  const platform = createWallClockPlatform(1767200000000);
  const host = createAirWebHost({ doc: blankDoc(), platform, viewport: VIEWPORT });
  const calls = [];
  host.setTimeout(() => calls.push(['timeout', host.performance.now()]), 10);
  assert.equal(host.pendingTimers(), 1);
  assert.equal(platform.pendingFrames(), 1);

  platform.runFrames(250);
  assert.deepEqual(calls, []);
  assert.equal(host.pendingTimers(), 1);

  platform.advanceWall(5);
  platform.runFrames(260);
  assert.deepEqual(calls, []);

  platform.advanceWall(5);
  platform.runFrames(0);
  assert.deepEqual(calls, [['timeout', 1767200000010]]);
  assert.equal(host.pendingTimers(), 0);
  assert.equal(platform.pendingFrames(), 0);
  host.dispose();
});

test('delayed frames re-arm intervals from now() without a catch-up storm', () => {
  const platform = createWallClockPlatform(0);
  const host = createAirWebHost({ doc: blankDoc(), platform, viewport: VIEWPORT });
  const ticks = [];
  host.setInterval(() => ticks.push(platform.now()), 10);

  platform.setWall(100);
  platform.runFrames(250);
  assert.deepEqual(ticks, [100]);
  assert.equal(host.pendingTimers(), 1);

  platform.runFrames(300);
  platform.runFrames(400);
  assert.deepEqual(ticks, [100]);

  platform.setWall(109);
  platform.runFrames(500);
  assert.deepEqual(ticks, [100]);

  platform.setWall(110);
  platform.runFrames(0);
  assert.deepEqual(ticks, [100, 110]);

  platform.setWall(500);
  platform.runFrames(0);
  assert.deepEqual(ticks, [100, 110, 500]);
  host.dispose();
});

test('platform without requestFrame falls back to env timers for timeout, interval and rAF', () => {
  const scheduler = createFakeScheduler(0);
  const platform = {
    now: () => scheduler.now(),
    getViewport: () => ({ width: 800, height: 600, dpr: 1 }),
  };
  const env = {
    setTimeout: (cb, ms) => scheduler.setTimeout(cb, ms),
    clearTimeout: (id) => scheduler.clearTimeout(id),
  };
  const host = createAirWebHost({ doc: blankDoc(), platform, env, viewport: VIEWPORT });
  const calls = [];
  host.setTimeout((value) => calls.push([value, scheduler.now()]), 10, 't');
  assert.equal(host.pendingTimers(), 1);
  assert.equal(scheduler.pendingTimers(), 1);
  scheduler.advance(9);
  assert.deepEqual(calls, []);
  scheduler.advance(1);
  assert.deepEqual(calls, [['t', 10]]);
  assert.equal(host.pendingTimers(), 0);
  assert.equal(scheduler.pendingTimers(), 0);

  const ticks = [];
  const intervalId = host.setInterval(() => ticks.push(scheduler.now()), 30);
  assert.equal(host.pendingTimers(), 1);
  scheduler.advance(30);
  scheduler.advance(30);
  scheduler.advance(30);
  assert.deepEqual(ticks, [40, 70, 100]);
  host.clearInterval(intervalId);
  assert.equal(host.pendingTimers(), 0);
  assert.equal(scheduler.pendingTimers(), 0);
  scheduler.advance(120);
  assert.deepEqual(ticks, [40, 70, 100]);

  const frames = [];
  host.requestAnimationFrame((time) => frames.push(time));
  assert.equal(host.pendingTimers(), 1);
  scheduler.advance(15);
  assert.deepEqual(frames, []);
  scheduler.advance(1);
  assert.deepEqual(frames, [236]);
  assert.equal(host.pendingTimers(), 0);
  assert.equal(scheduler.pendingTimers(), 0);

  const cancelled = [];
  const cancelId = host.requestAnimationFrame(() => cancelled.push('never'));
  assert.equal(scheduler.pendingTimers(), 1);
  host.cancelAnimationFrame(cancelId);
  assert.equal(host.pendingTimers(), 0);
  assert.equal(scheduler.pendingTimers(), 0);
  scheduler.advance(50);
  assert.deepEqual(cancelled, []);

  const timeoutCalls = [];
  const timeoutId = host.setTimeout(() => timeoutCalls.push('never'), 25);
  assert.equal(scheduler.pendingTimers(), 1);
  host.clearTimeout(timeoutId);
  assert.equal(host.pendingTimers(), 0);
  assert.equal(scheduler.pendingTimers(), 0);
  scheduler.advance(100);
  assert.deepEqual(timeoutCalls, []);

  host.dispose();
  assert.equal(scheduler.pendingTimers(), 0);
});

test('bare host with timer source advertises requestAnimationFrame (unchanged)', () => {
  const scheduler = createFakeScheduler(0);
  const host = createAirWebHost({ doc: blankDoc(), scheduler, viewport: VIEWPORT });
  assert.equal(typeof host.window.requestAnimationFrame, 'function');
  assert.equal(typeof host.window.cancelAnimationFrame, 'function');
  assert.equal(typeof host.requestAnimationFrame, 'function');
  const frames = [];
  host.window.requestAnimationFrame((time) => frames.push(time));
  scheduler.runFrames(16);
  assert.deepEqual(frames, [16]);
  assert.equal(host.pendingTimers(), 0);
  host.dispose();
  assert.equal(scheduler.pendingFrames(), 0);
});

test('platform without requestFrame falls back to platform.setTimeout timers', () => {
  const scheduler = createFakeScheduler(50);
  const platform = {
    now: () => scheduler.now(),
    setTimeout: (cb, ms) => scheduler.setTimeout(cb, ms),
    clearTimeout: (id) => scheduler.clearTimeout(id),
  };
  const host = createAirWebHost({ doc: blankDoc(), platform, viewport: VIEWPORT });
  const calls = [];
  host.setTimeout(() => calls.push(scheduler.now()), 15);
  scheduler.advance(15);
  assert.deepEqual(calls, [65]);
  host.dispose();
});

test('host timer source can be injected via options.timers without a platform clock', () => {
  const scheduler = createFakeScheduler(0);
  const host = createAirWebHost({
    doc: blankDoc(),
    viewport: VIEWPORT,
    timers: {
      setTimeout: (cb, ms) => scheduler.setTimeout(cb, ms),
      clearTimeout: (id) => scheduler.clearTimeout(id),
    },
  });
  const calls = [];
  host.setTimeout(() => calls.push('a'), 5);
  host.setInterval(() => calls.push('i'), 20);
  scheduler.advance(5);
  assert.deepEqual(calls, ['a']);
  scheduler.advance(20);
  assert.deepEqual(calls, ['a', 'i']);
  scheduler.advance(20);
  assert.deepEqual(calls, ['a', 'i', 'i']);
  host.dispose();
  assert.equal(scheduler.pendingTimers(), 0);
});
