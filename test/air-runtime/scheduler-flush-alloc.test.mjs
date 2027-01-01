// M744 — scheduler.mjs hotpath allocation reduction equivalence test.
//
// The module-level frozen empty-options sentinel (no `{}` per call), inlined
// reason normalization and the single tick path must preserve the documented
// scheduler contract byte-for-byte in behaviour: task ordering (one onFrame per
// collected frame, no re-entrant frame inside tick), dedup/coalescing,
// re-entrant schedule (follow-up frame runs next), cancellation, stale host
// callbacks, monotonic timestamps, error rollback and stats snapshots.
// A frozen reference model of the pre-M744 implementation is driven with the
// same pseudo-random operation script as the production scheduler and every
// return value, delivered timestamp and stats snapshot must match.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFrameScheduler, SCHEDULER_EXPORTS } from '../../src/air-runtime/scheduler.mjs';

// Reference model: the pre-M744 implementation, kept verbatim in behaviour so
// equivalence is checked against an independent copy rather than itself.
function createReferenceScheduler(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const requestFrame = typeof opts.requestFrame === 'function' ? opts.requestFrame : null;
  const cancelFrame = typeof opts.cancelFrame === 'function' ? opts.cancelFrame : null;
  const onFrame = opts.onFrame;
  const now = typeof opts.now === 'function' ? opts.now : null;
  if (typeof onFrame !== 'function') throw new TypeError('createFrameScheduler: onFrame must be a function');
  let pending = false;
  let frameHandle = null;
  let scheduled = 0;
  let coalesced = 0;
  let framesExecuted = 0;
  let lastReason = null;
  let generation = 0;
  let lastDeliveredTs = null;
  function normalizeReason(reason) {
    return reason === undefined || reason === null ? null : String(reason);
  }
  function resolveTimestamp(timestamp) {
    let ts = typeof timestamp === 'number' && Number.isFinite(timestamp)
      ? timestamp
      : (now ? now() : timestamp);
    if (typeof ts === 'number' && Number.isFinite(ts)) {
      if (lastDeliveredTs !== null && ts < lastDeliveredTs) ts = lastDeliveredTs;
      lastDeliveredTs = ts;
    }
    return ts;
  }
  function tickFrame(timestamp, gen) {
    if (!pending || gen !== generation) return false;
    pending = false;
    frameHandle = null;
    framesExecuted += 1;
    onFrame(resolveTimestamp(timestamp));
    return true;
  }
  function tick(timestamp) {
    return tickFrame(timestamp, generation);
  }
  function markDirty(reason) {
    const normalized = normalizeReason(reason);
    if (pending) {
      coalesced += 1;
      if (normalized !== null) lastReason = normalized;
      return false;
    }
    generation += 1;
    const gen = generation;
    pending = true;
    lastReason = normalized;
    if (requestFrame) {
      let handle;
      try {
        handle = requestFrame((timestamp) => tickFrame(timestamp, gen));
      } catch (err) {
        if (pending && gen === generation) pending = false;
        throw err;
      }
      scheduled += 1;
      if (pending && gen === generation) frameHandle = handle === undefined ? null : handle;
      else frameHandle = null;
    } else {
      scheduled += 1;
    }
    return true;
  }
  function cancelCurrent() {
    const handle = frameHandle;
    frameHandle = null;
    if (handle !== null && handle !== undefined && cancelFrame) {
      try {
        cancelFrame(handle);
      } catch (_cancelError) {
        // best-effort
      }
    }
    return handle;
  }
  function invalidatePending() {
    generation += 1;
    pending = false;
  }
  function stop() {
    const wasPending = pending;
    if (wasPending) {
      invalidatePending();
      cancelCurrent();
    } else {
      frameHandle = null;
    }
    return wasPending;
  }
  function takePending() {
    if (!pending) return false;
    invalidatePending();
    cancelCurrent();
    return true;
  }
  function isPending() {
    return pending;
  }
  function getStats() {
    if (scheduled === 0 && coalesced === 0 && framesExecuted === 0 && lastReason === null) {
      return Object.freeze({ scheduled: 0, coalesced: 0, framesExecuted: 0, lastReason: null });
    }
    return { scheduled, coalesced, framesExecuted, lastReason };
  }
  return {
    markDirty,
    tick,
    stop,
    takePending,
    isPending,
    getStats,
    get stats() {
      return getStats();
    },
  };
}

function lcg(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function makeTwinHost() {
  let next = 1;
  const active = new Map();
  const cancelled = [];
  const registered = [];
  return {
    active,
    cancelled,
    registered,
    requestFrame(cb) {
      const handle = next++;
      registered.push(cb);
      active.set(handle, cb);
      return handle;
    },
    cancelFrame(handle) {
      cancelled.push(handle);
      active.delete(handle);
    },
    fire(handle, ts) {
      const cb = active.get(handle);
      active.delete(handle);
      if (cb) cb(ts);
    },
    firstHandle() {
      for (const key of active.keys()) return key;
      return undefined;
    },
  };
}

function runScript(create) {
  const transcript = [];
  const host = makeTwinHost();
  let nowValue = 100;
  let reentrant = false;
  let throwNextRequest = false;
  let throwNextTick = false;
  const scheduler = create({
    requestFrame: (cb) => {
      if (throwNextRequest) {
        throwNextRequest = false;
        throw new Error('request failed');
      }
      return host.requestFrame(cb);
    },
    cancelFrame: (handle) => {
      host.cancelFrame(handle);
      if (Math.abs(handle) === 3) throw new Error('cancel failed');
    },
    onFrame: (ts) => {
      transcript.push(`frame:${ts}`);
      if (throwNextTick) {
        throwNextTick = false;
        throw new Error('frame failed');
      }
      if (reentrant) {
        reentrant = false;
        transcript.push(`reentrant:${scheduler.markDirty('re')}:${scheduler.markDirty('re2')}:${scheduler.isPending()}`);
      }
    },
    now: () => nowValue,
  });
  const random = lcg(0x5eed744);
  const reasons = [undefined, null, 'layout', 'paint', 7, { toString: () => 'obj' }];
  const timestamps = [undefined, null, Number.NaN, Infinity, -Infinity, 0, 16.6, 8, 33.3, 1e9, 'str'];
  transcript.push(`exports:${Object.isFrozen(SCHEDULER_EXPORTS)}:${typeof SCHEDULER_EXPORTS.createFrameScheduler}`);
  for (let step = 0; step < 400; step += 1) {
    const roll = random();
    let opResult;
    let op;
    try {
      if (roll < 0.3) {
        op = 'markDirty';
        opResult = scheduler.markDirty(reasons[Math.floor(random() * reasons.length)]);
      } else if (roll < 0.5) {
        op = 'tick';
        opResult = scheduler.tick(timestamps[Math.floor(random() * timestamps.length)]);
      } else if (roll < 0.6) {
        op = 'stop';
        opResult = scheduler.stop();
      } else if (roll < 0.68) {
        op = 'takePending';
        opResult = scheduler.takePending();
      } else if (roll < 0.82) {
        op = 'fire';
        const handle = host.firstHandle();
        const cb = handle === undefined ? undefined : host.active.get(handle);
        host.fire(handle, timestamps[Math.floor(random() * timestamps.length)]);
        opResult = cb ? 'fired' : 'noop';
      } else if (roll < 0.88) {
        op = 'stale';
        const cb = host.registered[host.registered.length - 1];
        if (cb) cb(42);
        opResult = 'stale';
      } else if (roll < 0.93) {
        op = 'reentrant';
        reentrant = true;
        opResult = 'armed';
      } else if (roll < 0.96) {
        op = 'throwRequest';
        throwNextRequest = true;
        opResult = 'armed';
      } else if (roll < 0.98) {
        op = 'throwTick';
        throwNextTick = true;
        opResult = 'armed';
      } else {
        op = 'now';
        nowValue += 5;
        opResult = nowValue;
      }
    } catch (err) {
      opResult = `threw:${err.message}`;
    }
    const stats = scheduler.getStats();
    transcript.push(
      `${step}:${op}:${String(opResult)}:pending=${scheduler.isPending()}:`
      + `${stats.scheduled}/${stats.coalesced}/${stats.framesExecuted}/${String(stats.lastReason)}:${Object.isFrozen(stats)}`,
    );
  }
  transcript.push(`cancelled:${host.cancelled.join(',')}`);
  transcript.push(`active:${host.active.size}`);
  return transcript;
}

test('M744 equivalence: 400-step randomized operation script matches pre-change reference model', () => {
  assert.deepEqual(runScript((opts) => createFrameScheduler(opts)), runScript(createReferenceScheduler));
});

test('M744 equivalence: manual mode (no host), re-entrant markDirty ordering, monotonic timestamps', () => {
  const events = [];
  let reentered = false;
  const scheduler = createFrameScheduler({
    onFrame: (ts) => {
      events.push(ts);
      if (ts === 10 && !reentered) {
        reentered = true;
        events.push(scheduler.markDirty('again'));
        events.push(scheduler.markDirty('ignored'));
        events.push(scheduler.isPending());
      }
    },
    now: () => 5,
  });
  assert.equal(scheduler.markDirty('a'), true);
  assert.equal(scheduler.markDirty('a2'), false, 'dedup while pending');
  assert.equal(scheduler.tick(10), true);
  assert.deepEqual(events, [10, true, false, true], 're-entrant schedule orders next frame, never re-enters');
  assert.equal(scheduler.tick(7), true, 'pending follow-up runs and timestamp clamps monotonically');
  assert.equal(scheduler.tick(20), false, 'clean frame is a stale no-op');
  assert.deepEqual(events, [10, true, false, true, 10]);
  assert.deepEqual(scheduler.getStats(), { scheduled: 2, coalesced: 2, framesExecuted: 2, lastReason: 'ignored' });
});

test('M744 hotpath: options sentinel preserves null/undefined/primitive tolerance and frozen exports', () => {
  assert.throws(() => createFrameScheduler(), /onFrame must be a function/, 'no-arg call still requires onFrame');
  assert.equal(createFrameScheduler.length, 0, 'default-parameter arity stays compatible');
  for (const bad of [null, undefined, 0, '', 'str', false, 42, true]) {
    assert.throws(() => createFrameScheduler(bad), /onFrame must be a function/, `options=${String(bad)}`);
  }
  const idle = createFrameScheduler({ onFrame: () => {} });
  const frozen = idle.getStats();
  assert.equal(idle.stats, frozen, 'idle stats still reuse the shared snapshot');
  assert.equal(SCHEDULER_EXPORTS.createFrameScheduler, createFrameScheduler);
  assert.deepEqual(Object.keys(SCHEDULER_EXPORTS), ['createFrameScheduler']);
});

test('M744 equivalence: failed host request rolls back and throwing cancel is swallowed after pending clears', () => {
  let fail = true;
  const cancelled = [];
  let cb1;
  const scheduler = createFrameScheduler({
    requestFrame: (cb) => {
      if (fail) {
        fail = false;
        throw new Error('host request failed');
      }
      cb1 = cb;
      return 3;
    },
    cancelFrame: (h) => {
      cancelled.push(h);
      throw new Error('cancel failed');
    },
    onFrame: () => {},
  });
  assert.throws(() => scheduler.markDirty('dirty'), /host request failed/);
  assert.equal(scheduler.isPending(), false, 'rollback after failed registration');
  assert.deepEqual(scheduler.getStats(), { scheduled: 0, coalesced: 0, framesExecuted: 0, lastReason: 'dirty' });
  assert.equal(scheduler.markDirty('retry'), true);
  assert.equal(scheduler.stop(), true, 'throwing cancelFrame does not wedge stop');
  assert.deepEqual(cancelled, [3]);
  assert.equal(scheduler.isPending(), false);
  assert.equal(scheduler.tick(9), false);
  assert.equal(typeof cb1, 'function');
  cb1(99);
  assert.equal(scheduler.tick(99), false, 'consumed/cancelled host callback stays inert');
  assert.deepEqual(scheduler.getStats(), { scheduled: 1, coalesced: 0, framesExecuted: 0, lastReason: 'retry' });
});
