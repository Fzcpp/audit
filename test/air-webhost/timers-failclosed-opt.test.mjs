import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createPlatformTimerQueue, createTimerService } from '../../src/air-webhost/timers.mjs';

const BASE_SHA = '8af3cab29f07f0321006cf95a27db8d51891a256';
const SOURCE_URL = new URL('../../src/air-webhost/timers.mjs', import.meta.url);

test('ADR-037 baseline pin, module surface and source invariants', () => {
  assert.equal(BASE_SHA, '8af3cab29f07f0321006cf95a27db8d51891a256');
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  const source = readFileSync(SOURCE_URL, 'utf8');
  assert.equal(source.includes('\r'), false);
  assert.equal(/from\s+['"]node:/.test(source), false);
  assert.equal(/catch\s*\{\s*(\/\*[\s\S]*?\*\/|\/\/[^\n]*)?\s*\}/.test(source), false);
  assert.equal(source.includes('ignore error reporter failures'), false);
  assert.equal(source.includes('ignore injected cancel failures'), false);
  assert.equal(typeof createPlatformTimerQueue, 'function');
  assert.equal(createPlatformTimerQueue.length, 0);
  assert.equal(createTimerService.length, 0);
});

test('mutation negative: throwing delay valueOf/Symbol coercion propagates and never falls back to 0', () => {
  let schedulerCalls = 0;
  const scheduler = {
    setTimeout() { schedulerCalls += 1; return 1; },
    clearTimeout() {},
  };
  const service = createTimerService({ scheduler, now: () => 0 });
  const hostErr = new Error('delay valueOf exploded');
  const evil = { valueOf() { throw hostErr; } };

  assert.throws(() => service.setTimeout(() => {}, evil), (err) => err === hostErr);
  assert.throws(() => service.setInterval(() => {}, evil), (err) => err === hostErr);
  assert.throws(() => service.setTimeout(() => {}, Symbol('nope')), TypeError);
  assert.equal(schedulerCalls, 0);
  assert.equal(service.pendingCount(), 0);
  service.dispose();

  let frameRequests = 0;
  const platform = {
    now: () => 0,
    requestFrame() { frameRequests += 1; return 1; },
    cancelFrame() {},
  };
  let reported = 0;
  const queue = createPlatformTimerQueue({ platform, onError: () => { reported += 1; } });
  assert.throws(() => queue.setTimeout(() => {}, evil), (err) => err === hostErr);
  assert.throws(() => queue.setInterval(() => {}, evil), (err) => err === hostErr);
  assert.throws(() => queue.setTimeout(() => {}, Symbol('nope')), TypeError);
  assert.equal(frameRequests, 0);
  assert.equal(reported, 0);
  assert.equal(queue.pendingCount(), 0);
  queue.dispose();
});

test('mutation negative: platform.requestFrame failure propagates, rolls back records, never falls back', () => {
  const cause = new Error('platform requestFrame boom');
  const queue = createPlatformTimerQueue({
    platform: {
      now: () => 0,
      requestFrame() { throw cause; },
      cancelFrame() {},
    },
    onError() { assert.fail('onError must not swallow scheduler failures'); },
  });
  assert.throws(() => queue.setTimeout(() => {}, 5), (err) => err === cause);
  assert.equal(queue.pendingCount(), 0);
  assert.throws(() => queue.setInterval(() => {}, 5), (err) => err === cause);
  assert.equal(queue.pendingCount(), 0);
  assert.throws(() => queue.requestFrame(() => {}), (err) => err === cause);
  assert.equal(queue.pendingCount(), 0);
  queue.dispose();
});

test('mutation negative: host pump setTimeout failure throws typed AirTimerError with cause and resets pump state', () => {
  const cause = new Error('host setTimeout offline');
  let failNext = true;
  let armed = 0;
  const queue = createPlatformTimerQueue({
    platform: { now: () => 0 },
    hostSetTimeout() {
      if (failNext) throw cause;
      armed += 1;
      return 77;
    },
    hostClearTimeout() {},
  });
  assert.throws(
    () => queue.setTimeout(() => {}, 10),
    (err) => err && err.name === 'AirTimerError'
      && err.code === 'AIR_TIMER_HOST_SCHEDULE_FAILED'
      && err.cause === cause,
  );
  assert.equal(queue.pendingCount(), 0);
  assert.equal(armed, 0);
  failNext = false;
  assert.doesNotThrow(() => queue.setTimeout(() => {}, 10));
  assert.equal(armed, 1);
  assert.equal(queue.pendingCount(), 1);
  queue.dispose();
});

test('mutation negative: host cancel failures propagate instead of being swallowed during clear or dispose', () => {
  const cancelCause = new Error('cancelFrame boom');
  const platform = {
    now: () => 0,
    requestFrame: () => 11,
    cancelFrame() { throw cancelCause; },
  };
  const queue = createPlatformTimerQueue({ platform });
  const id = queue.requestFrame(() => {});
  assert.throws(() => queue.cancelFrame(id), (err) => err === cancelCause);
  assert.equal(queue.pendingCount(), 0);
  queue.dispose();

  const disposeQueue = createPlatformTimerQueue({ platform });
  disposeQueue.requestFrame(() => {});
  assert.throws(() => disposeQueue.dispose(), (err) => err === cancelCause);
  assert.equal(disposeQueue.pendingCount(), 0);

  const timerCancelCause = new Error('scheduler clearTimeout boom');
  const svc = createTimerService({
    scheduler: {
      setTimeout: () => 99,
      clearTimeout() { throw timerCancelCause; },
    },
  });
  const tid = svc.setTimeout(() => {}, 50);
  assert.throws(() => svc.clearTimeout(tid), (err) => err === timerCancelCause);
  assert.equal(svc.pendingCount(), 0);
  svc.dispose();
});

test('callback errors route to hook when provided; throwing hook or missing hook never swallows and restores queue invariants', () => {
  let clock = 0;
  let frameCb = null;
  const platform = {
    now: () => clock,
    requestFrame(cb) { frameCb = cb; return 1; },
    cancelFrame() { frameCb = null; },
  };
  const reported = [];
  const queue = createPlatformTimerQueue({
    platform,
    onError: (err, kind) => {
      reported.push([err.message, kind]);
      throw new Error(`hook failed for ${err.message}`);
    },
  });
  const log = [];
  queue.setTimeout(() => { throw new Error('cb boom'); }, 5);
  clock = 5;
  assert.throws(() => frameCb(5), /hook failed for cb boom/);
  assert.deepEqual(reported, [['cb boom', 'timeout']]);
  assert.equal(queue.pendingCount(), 0);

  queue.setTimeout(() => log.push('next'), 0);
  clock = 6;
  assert.doesNotThrow(() => {
    const cb = frameCb;
    frameCb = null;
    cb(6);
  });
  assert.deepEqual(log, ['next']);
  queue.dispose();

  const noHookQueue = createPlatformTimerQueue({ platform });
  noHookQueue.setTimeout(() => { throw new Error('unhandled cb'); }, 1);
  clock = 7;
  assert.throws(() => {
    const cb = frameCb;
    frameCb = null;
    cb(7);
  }, /unhandled cb/);
  assert.equal(noHookQueue.pendingCount(), 0);
  noHookQueue.dispose();
});
