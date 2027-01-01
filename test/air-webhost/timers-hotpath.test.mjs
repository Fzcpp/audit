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
