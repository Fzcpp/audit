import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlatformTimerQueue } from '../../src/air-webhost/timers.mjs';

function makeHarness() {
  let clock = 0;
  let nextHandle = 1;
  const platform = {
    pending: null,
    now: () => clock,
    requestFrame(cb) {
      platform.pending = cb;
      return nextHandle++;
    },
    cancelFrame() {
      platform.pending = null;
    },
  };
  const queue = createPlatformTimerQueue({ platform });
  return {
    queue,
    platform,
    setNow(t) { clock = t; },
    tick(timestamp = clock) {
      const cb = platform.pending;
      platform.pending = null;
      if (typeof cb !== 'function') return false;
      cb(timestamp);
      return true;
    },
  };
}

test('queue hotpath keeps the public export surface', () => {
  const { queue } = makeHarness();
  for (const name of ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'requestFrame', 'cancelFrame', 'dispose']) {
    assert.equal(typeof queue[name], 'function', `missing ${name}`);
  }
  queue.dispose();
});

test('runDue fires due timers by deadline then insertion order', () => {
  const h = makeHarness();
  const log = [];
  h.queue.setTimeout(() => log.push('c'), 30);
  h.queue.setTimeout(() => log.push('a1'), 10);
  h.queue.setTimeout(() => log.push('a2'), 10);
  h.queue.setTimeout(() => log.push('b'), 20);
  h.queue.setTimeout(() => log.push('late'), 100);

  h.setNow(50);
  assert.equal(h.tick(), true);
  assert.deepEqual(log, ['a1', 'a2', 'b', 'c']);

  h.setNow(100);
  assert.equal(h.tick(), true);
  assert.deepEqual(log, ['a1', 'a2', 'b', 'c', 'late']);
});

test('reused scratch buffer does not leak records across ticks', () => {
  const h = makeHarness();
  const log = [];
  h.queue.setTimeout(() => log.push('first'), 0);
  h.setNow(1);
  h.tick();
  assert.deepEqual(log, ['first']);

  h.queue.setTimeout(() => log.push('second'), 0);
  h.setNow(2);
  h.tick();
  assert.deepEqual(log, ['first', 'second']);
  assert.equal(h.tick(), false);
});

test('timer scheduled inside a due callback runs on a later tick, not twice', () => {
  const h = makeHarness();
  const log = [];
  h.queue.setTimeout(() => {
    log.push('outer');
    h.queue.setTimeout(() => log.push('inner'), 0);
  }, 5);

  h.setNow(5);
  h.tick();
  assert.deepEqual(log, ['outer']);

  h.setNow(6);
  h.tick();
  assert.deepEqual(log, ['outer', 'inner']);
  assert.equal(h.tick(), false);
});

test('cancelling a later due timer from an earlier callback skips it', () => {
  const h = makeHarness();
  const log = [];
  let secondId = 0;
  h.queue.setTimeout(() => {
    log.push('first');
    h.queue.clearTimeout(secondId);
  }, 0);
  secondId = h.queue.setTimeout(() => log.push('second'), 0);

  h.setNow(1);
  h.tick();
  assert.deepEqual(log, ['first']);
});

test('interval re-arms across reused ticks and self-clear stops it', () => {
  const h = makeHarness();
  const log = [];
  let count = 0;
  let intervalId = 0;
  intervalId = h.queue.setInterval(() => {
    count += 1;
    log.push(`tick${count}`);
    if (count === 3) h.queue.clearInterval(intervalId);
  }, 5);

  h.setNow(5);
  h.tick();
  assert.deepEqual(log, ['tick1']);
  h.setNow(10);
  h.tick();
  assert.deepEqual(log, ['tick1', 'tick2']);
  h.setNow(15);
  h.tick();
  assert.deepEqual(log, ['tick1', 'tick2', 'tick3']);
  assert.equal(h.platform.pending, null);
  assert.equal(h.tick(), false);
});

test('callback arguments are forwarded for zero and multiple args', () => {
  const h = makeHarness();
  const log = [];
  h.queue.setTimeout((a, b) => log.push(`${a}:${b}`), 0, 'x', 'y');
  h.queue.setTimeout(() => log.push('none'), 0);
  h.setNow(1);
  h.tick();
  assert.deepEqual(log, ['x:y', 'none']);
});

test('one-shot timer leaves the queue before its callback runs', () => {
  const h = makeHarness();
  let calls = 0;
  let ownId = 0;
  ownId = h.queue.setTimeout(() => {
    calls += 1;
    h.queue.clearTimeout(ownId);
    h.queue.setTimeout(() => { calls += 10; }, 0);
  }, 1);
  h.setNow(1);
  h.tick();
  assert.equal(calls, 1);
  h.setNow(2);
  h.tick();
  assert.equal(calls, 11);
});

import { readFileSync } from 'node:fs';
import { createTimerService } from '../../src/air-webhost/timers.mjs';

function makePumpHarness() {
  let clock = 0;
  let nextHandle = 1;
  const scheduled = new Map();
  const queue = createPlatformTimerQueue({
    platform: { now: () => clock },
    hostSetTimeout(cb, delay) {
      const handle = nextHandle++;
      scheduled.set(handle, { cb, delay });
      return handle;
    },
    hostClearTimeout(handle) {
      scheduled.delete(handle);
    },
  });
  return {
    queue,
    scheduled,
    setNow(t) { clock = t; },
    pumpNext() {
      assert.equal(scheduled.size, 1, 'pump should have exactly one host timeout armed');
      const [handle, entry] = scheduled.entries().next().value;
      scheduled.delete(handle);
      entry.cb();
      return entry.delay;
    },
  };
}

test('pump queue rescans earliest deadline lazily after cancelling the earliest timer', () => {
  const h = makePumpHarness();
  const log = [];
  const firstId = h.queue.setTimeout(() => log.push('first'), 10);
  h.queue.setTimeout(() => log.push('second'), 20);
  assert.equal([...h.scheduled.values()][0].delay, 10);

  h.queue.clearTimeout(firstId);
  assert.equal(h.scheduled.size, 1);
  assert.equal([...h.scheduled.values()][0].delay, 10, 'armed pump fires early and re-arms lazily');

  h.setNow(10);
  h.pumpNext();
  assert.deepEqual(log, [], 'cancelled earliest timer must not fire');
  assert.equal([...h.scheduled.values()][0].delay, 10, 'pump re-arms for the remaining delay');

  h.setNow(20);
  h.pumpNext();
  assert.deepEqual(log, ['second']);
  assert.equal(h.queue.pendingCount(), 0);
  assert.equal(h.scheduled.size, 0);
});

test('pump queue re-arms an interval and stops when it self-clears', () => {
  const h = makePumpHarness();
  const log = [];
  let ticks = 0;
  let intervalId = 0;
  intervalId = h.queue.setInterval(() => {
    ticks += 1;
    log.push(`i${ticks}`);
    if (ticks === 2) h.queue.clearInterval(intervalId);
  }, 5);
  assert.equal([...h.scheduled.values()][0].delay, 5);

  h.setNow(5);
  h.pumpNext();
  assert.deepEqual(log, ['i1']);
  assert.equal(h.scheduled.size, 1);
  assert.equal([...h.scheduled.values()][0].delay, 5);

  h.setNow(10);
  h.pumpNext();
  assert.deepEqual(log, ['i1', 'i2']);
  assert.equal(h.queue.pendingCount(), 0);
  assert.equal(h.scheduled.size, 0);
});

test('pump queue keeps the second-earliest deadline when the earliest timer is cleared after a later add', () => {
  const h = makePumpHarness();
  const log = [];
  const a = h.queue.setTimeout(() => log.push('a'), 10);
  h.queue.setTimeout(() => log.push('b'), 30);
  h.queue.clearTimeout(a);
  h.queue.setTimeout(() => log.push('c'), 20);
  assert.equal([...h.scheduled.values()][0].delay, 10, 'pending pump keeps its earlier wakeup');

  h.setNow(30);
  h.pumpNext();
  assert.deepEqual(log, ['c', 'b']);
  assert.equal(h.queue.pendingCount(), 0);
  assert.equal(h.scheduled.size, 0);
});

test('cancelling the earliest timer on a frame queue never surfaces a stale deadline', () => {
  const h = makeHarness();
  const log = [];
  const a = h.queue.setTimeout(() => log.push('a'), 10);
  h.queue.setTimeout(() => log.push('b'), 20);
  h.queue.clearTimeout(a);
  h.queue.clearTimeout(a);
  h.queue.setTimeout(() => log.push('c'), 5);
  h.setNow(5);
  assert.equal(h.tick(), true);
  assert.deepEqual(log, ['c']);
  h.setNow(20);
  assert.equal(h.tick(), true);
  assert.deepEqual(log, ['c', 'b']);
  assert.equal(h.queue.pendingCount(), 0);
});

test('interval re-arm on a frame queue keeps due ordering against other timers', () => {
  const h = makeHarness();
  const log = [];
  let count = 0;
  let intervalId = 0;
  intervalId = h.queue.setInterval(() => {
    count += 1;
    log.push(`int${count}`);
    if (count === 2) h.queue.clearInterval(intervalId);
  }, 10);
  h.queue.setTimeout(() => log.push('t15'), 15);
  h.setNow(10);
  h.tick();
  assert.deepEqual(log, ['int1']);
  h.setNow(15);
  h.tick();
  assert.deepEqual(log, ['int1', 't15']);
  h.setNow(20);
  h.tick();
  assert.deepEqual(log, ['int1', 't15', 'int2']);
  assert.equal(h.queue.pendingCount(), 0);
  assert.equal(h.platform.pending, null);
});

test('a frame tick after the last timer was cancelled is a clean no-op', () => {
  const h = makeHarness();
  const log = [];
  const id = h.queue.setTimeout(() => log.push('never'), 5);
  assert.notEqual(h.platform.pending, null);
  h.queue.clearTimeout(id);
  h.setNow(10);
  assert.equal(h.tick(), true);
  assert.deepEqual(log, []);
  assert.equal(h.platform.pending, null);
  assert.equal(h.queue.pendingCount(), 0);
});

test('requestAnimationFrame callbacks fire with the frame timestamp with no due timers', () => {
  const h = makeHarness();
  const log = [];
  h.queue.requestFrame((ts) => log.push(ts));
  h.setNow(7);
  assert.equal(h.tick(123), true);
  assert.deepEqual(log, [123]);
  assert.equal(h.queue.pendingCount(), 0);
});

test('clearTimeout and clearInterval are idempotent and share one id pool', () => {
  const h = makePumpHarness();
  h.queue.setTimeout(() => {}, 5);
  const intervalId = h.queue.setInterval(() => {}, 5);
  h.setNow(100);
  h.queue.clearTimeout(1);
  h.queue.clearTimeout(1);
  h.queue.clearInterval(intervalId);
  h.queue.clearInterval(intervalId);
  h.queue.clearTimeout(999);
  assert.equal(h.queue.pendingCount(), 0);
  assert.equal(h.scheduled.size, 0);
});

test('createTimerService dispose cancels every tracked task and stays idempotent', () => {
  const cancelled = [];
  let nextHandle = 1;
  const scheduler = {
    setTimeout() { return nextHandle++; },
    clearTimeout(handle) { cancelled.push(handle); },
    requestFrame() { return nextHandle++; },
    cancelFrame(handle) { cancelled.push(handle); },
  };
  const service = createTimerService({ scheduler });
  service.setTimeout(() => {}, 5);
  service.setTimeout(() => {}, 10);
  service.setInterval(() => {}, 20);
  service.requestAnimationFrame(() => {});
  assert.equal(service.pendingCount(), 4);
  service.dispose();
  assert.equal(service.pendingCount(), 0);
  assert.equal(cancelled.length, 4);
  service.dispose();
  assert.equal(cancelled.length, 4);
});

test('timers source stays pure ESM with no node: imports and LF endings', () => {
  const source = readFileSync(new URL('../../src/air-webhost/timers.mjs', import.meta.url), 'utf8');
  assert.equal(source.includes('\r'), false);
  assert.equal(/from\s+['"]node:/.test(source), false);
  assert.equal(/import\s*\(\s*['"]node:/.test(source), false);
  assert.equal(source.includes('[...tasks.keys()]'), false);
});
