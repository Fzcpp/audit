// M1070 — scheduler.mjs audit & timing-invariant / baseline parity checks.
//
// Audit finding: scheduler.mjs was already allocation-minimised in M744
// (module-level EMPTY_OPTIONS / EMPTY_STATS sentinels, inlined reason
// normalization, direct tick path, no per-frame record/queue allocations).
// The remaining per-request host callback closure is contractually required:
// M1010 identity-bound one-shot semantics plus explicit tests
// (scheduler-hotpath.test.mjs `assert.notEqual(cb2, cb1)` and stale-callback
// races after stop()/takePending()) forbid reusing a single shared callback.
// Active getStats() snapshots are likewise contractually fresh plain objects
// (scheduler-hotpath.test.mjs `assert.notEqual(a, b)`).
//
// Per the mission's "do not force state-machine edits when no safe cut exists"
// rule, src/air-runtime/scheduler.mjs is intentionally left unchanged. These
// tests pin the timing/order/cancellation/reentrancy/error invariants against
// the fixed baseline commit module (driven through identical mock rAF /
// setTimeout clocks for 300 ticks per scenario).

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createFrameScheduler, SCHEDULER_EXPORTS } from '../../src/air-runtime/scheduler.mjs';

const BASELINE_SHA = 'ea3f87a66bc56bc07e75fc797aeda3e863820555';
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SOURCE_REL = 'src/air-runtime/scheduler.mjs';

async function withBaselineModule(run) {
  const mirrorRoot = path.join(REPO_ROOT, 'out', `m1070-scheduler-baseline-${process.pid}-${Date.now()}`);
  const mirrorDir = path.join(mirrorRoot, 'src', 'air-runtime');
  const mirrorFile = path.join(mirrorDir, 'scheduler.mjs');
  try {
    const source = execFileSync('git', ['show', `${BASELINE_SHA}:${SOURCE_REL}`], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.ok(source.includes('export function createFrameScheduler('), 'baseline source loaded');
    mkdirSync(mirrorDir, { recursive: true });
    writeFileSync(mirrorFile, source, 'utf8');
    const baselineNs = await import(pathToFileURL(mirrorFile).href);
    return await run(baselineNs);
  } finally {
    rmSync(mirrorRoot, { recursive: true, force: true });
  }
}

function lcg(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

const REASONS = [undefined, null, 'layout', 'paint', 'animation', 0, 17, { toString: () => 'obj-reason' }];
const HOST_TIMESTAMPS = ['clock', 'clock', 'clock', 'clock', undefined, NaN, Infinity, -Infinity, 'backwards'];

function createHost(kind) {
  const live = new Map();
  const history = [];
  const cancelled = [];
  const log = [];
  let nextHandle = 1;
  let failNextRequest = false;
  let failNextCancel = false;

  function schedule(cb) {
    if (failNextRequest) {
      failNextRequest = false;
      log.push(['requestFrame-throw']);
      throw new Error('host request failed');
    }
    const handle = nextHandle++;
    live.set(handle, cb);
    history.push({ handle, cb });
    log.push(['requestFrame', handle, kind]);
    return handle;
  }

  function cancel(handle) {
    cancelled.push(handle);
    log.push(['cancelFrame', handle]);
    live.delete(handle);
    if (failNextCancel) {
      failNextCancel = false;
      throw new Error('host cancel failed');
    }
  }

  function invoke(handle, arg, errorLog) {
    const cb = live.get(handle);
    if (!cb) {
      log.push(['pump-miss', handle]);
      return;
    }
    live.delete(handle);
    try {
      const ret = cb(arg);
      log.push(['cb-return', handle, ret]);
    } catch (err) {
      errorLog.push(err && err.message ? err.message : String(err));
      log.push(['host-error-handler', handle, err && err.message]);
    }
  }

  return {
    live,
    history,
    cancelled,
    log,
    kind,
    requestFrame: kind === 'manual' ? undefined : (cb) => schedule(cb),
    cancelFrame: kind === 'manual' ? undefined : (h) => cancel(h),
    armRequestThrow() { failNextRequest = true; },
    armCancelThrow() { failNextCancel = true; },
    pumpOne(arg, errorLog) {
      const first = live.keys().next();
      if (first.done) return false;
      invoke(first.value, arg, errorLog);
      return true;
    },
    fireHandle(handle, arg, errorLog) {
      invoke(handle, arg, errorLog);
    },
    fireStaleEntry(entry, arg, errorLog) {
      try {
        const ret = entry.cb(arg);
        log.push(['stale-cb-return', entry.handle, ret]);
      } catch (err) {
        errorLog.push(err && err.message ? err.message : String(err));
        log.push(['stale-host-error-handler', entry.handle, err && err.message]);
      }
    },
  };
}

function runScenario(create, { kind, seed, ticks = 300, profile }) {
  const random = lcg(seed);
  const host = createHost(kind);
  const transcript = [];
  const errorLog = [];
  const delivered = [];
  const nowCalls = { count: 0 };
  let clockMs = 100;
  let lastClockStep = 16.6667;
  let throwNextFrame = false;
  let reentrantNextFrame = false;
  let selfCancelNextFrame = false;
  let nestedTickNextFrame = false;
  let scheduler = null;

  const opts = {
    requestFrame: host.requestFrame,
    cancelFrame: host.cancelFrame,
    now: () => {
      nowCalls.count += 1;
      return clockMs;
    },
    onFrame: (ts) => {
      delivered.push(ts);
      const entry = {
        ev: 'onFrame',
        ts,
        pendingAtEntry: scheduler.isPending(),
        statsAtEntry: scheduler.getStats(),
        nowReads: nowCalls.count,
      };
      transcript.push(entry);
      const actions = [];

      if (selfCancelNextFrame) {
        selfCancelNextFrame = false;
        const pick = random();
        if (pick < 0.5) actions.push(['self-stop', scheduler.stop()]);
        else actions.push(['self-takePending', scheduler.takePending()]);
      }
      if (reentrantNextFrame) {
        reentrantNextFrame = false;
        const r = REASONS[Math.floor(random() * REASONS.length)];
        actions.push(['re-mark1', scheduler.markDirty(r)]);
        actions.push(['re-mark2', scheduler.markDirty('re-coalesce')]);
        if (random() < 0.2) {
          scheduler.markDirty('re-pause-then-stop');
          actions.push(['re-stop', scheduler.stop()]);
        }
      }
      if (nestedTickNextFrame) {
        nestedTickNextFrame = false;
        actions.push(['nested-tick', scheduler.tick(clockMs + 1000)]);
      }
      entry.actions = actions;
      entry.pendingAfterActions = scheduler.isPending();

      if (throwNextFrame) {
        throwNextFrame = false;
        throw new Error('onFrame boom');
      }
    },
  };
  scheduler = create(opts);

  const reasonsForStep = (i) => REASONS[(i + Math.floor(random() * REASONS.length)) % REASONS.length];

  for (let tickIndex = 0; tickIndex < ticks; tickIndex += 1) {
    const stepEvents = [];
    const paused = profile.pauseEvery > 0 && (tickIndex % profile.pauseEvery) >= profile.pauseStart && (tickIndex % profile.pauseEvery) < profile.pauseEnd;
    const step = [16.6667, 16.7, 33.3, 8.333, 0, -4][Math.floor(random() * 6)];
    lastClockStep = step;
    clockMs += step;

    const opCount = 1 + Math.floor(random() * 3);
    for (let k = 0; k < opCount; k += 1) {
      const roll = random();
      try {
        if (roll < profile.markWeight) {
          const r = reasonsForStep(tickIndex + k);
          stepEvents.push(['markDirty', r === undefined ? 'undef' : String(r), scheduler.markDirty(r)]);
        } else if (roll < profile.markWeight + 0.1) {
          stepEvents.push(['stop', scheduler.stop()]);
        } else if (roll < profile.markWeight + 0.17) {
          stepEvents.push(['takePending', scheduler.takePending()]);
        } else if (roll < profile.markWeight + 0.3 && (kind === 'manual' || paused || random() < 0.3)) {
          const tsChoice = HOST_TIMESTAMPS[Math.floor(random() * HOST_TIMESTAMPS.length)];
          const ts = tsChoice === 'clock' ? clockMs : tsChoice === 'backwards' ? clockMs - 50 : tsChoice;
          stepEvents.push(['tick', String(ts), scheduler.tick(ts)]);
        } else if (roll < profile.markWeight + 0.36) {
          host.armRequestThrow();
          stepEvents.push(['armRequestThrow']);
        } else if (roll < profile.markWeight + 0.4) {
          host.armCancelThrow();
          stepEvents.push(['armCancelThrow']);
        }
      } catch (err) {
        stepEvents.push(['op-threw', err.message]);
      }
    }

    throwNextFrame = throwNextFrame || random() < profile.throwRate;
    reentrantNextFrame = reentrantNextFrame || random() < profile.reentrantRate;
    selfCancelNextFrame = selfCancelNextFrame || random() < profile.selfCancelRate;
    nestedTickNextFrame = nestedTickNextFrame || (kind === 'manual' && random() < 0.04);

    if (host.history.length > 0 && random() < 0.2) {
      const stale = host.history[Math.floor(random() * host.history.length)];
      host.fireStaleEntry(stale, clockMs, errorLog);
    }

    if (!paused) {
      let deliveries = 0;
      const maxDeliveries = kind === 'manual' ? 0 : 4;
      while (deliveries < maxDeliveries) {
        const liveHandles = [...host.live.keys()];
        if (liveHandles.length === 0) break;
        const handle = liveHandles[Math.floor(random() * liveHandles.length)];
        const tsChoice = kind === 'timeout'
          ? (random() < 0.75 ? undefined : clockMs)
          : HOST_TIMESTAMPS[Math.floor(random() * HOST_TIMESTAMPS.length)];
        const arg = tsChoice === 'clock' ? clockMs : tsChoice;
        host.fireHandle(handle, arg, errorLog);
        deliveries += 1;
        if (random() < 0.6) break;
      }
    }

    const stats = scheduler.getStats();
    stepEvents.push(['post', tickIndex, scheduler.isPending(), stats, Object.isFrozen(stats), paused, lastClockStep]);
    transcript.push(stepEvents);
  }

  return {
    delivered,
    errorLog,
    hostLog: host.log,
    cancelled: host.cancelled,
    nowReads: nowCalls.count,
    transcript,
    finalStats: scheduler.getStats(),
  };
}

const RAF_PROFILE = {
  markWeight: 0.42,
  pauseEvery: 29,
  pauseStart: 11,
  pauseEnd: 16,
  throwRate: 0.08,
  reentrantRate: 0.22,
  selfCancelRate: 0.1,
};

const TIMEOUT_PROFILE = {
  markWeight: 0.38,
  pauseEvery: 23,
  pauseStart: 5,
  pauseEnd: 12,
  throwRate: 0.06,
  reentrantRate: 0.18,
  selfCancelRate: 0.12,
};

const MANUAL_PROFILE = {
  markWeight: 0.46,
  pauseEvery: 17,
  pauseStart: 3,
  pauseEnd: 8,
  throwRate: 0.07,
  reentrantRate: 0.25,
  selfCancelRate: 0.1,
};

test('M1070 rAF 300-tick timing/order/cancel/reentrancy/error transcript matches fixed baseline', async () => {
  await withBaselineModule(async (baselineNs) => {
    assert.equal(baselineNs.SCHEDULER_EXPORTS.createFrameScheduler.name, 'createFrameScheduler');
    for (const seed of [0x10700001, 0x10700002]) {
      const baseline = runScenario(baselineNs.createFrameScheduler, { kind: 'raf', seed, profile: RAF_PROFILE });
      const current = runScenario(createFrameScheduler, { kind: 'raf', seed, profile: RAF_PROFILE });
      assert.deepStrictEqual(current, baseline, `rAF transcript parity for seed ${seed}`);
      assert.ok(current.delivered.length > 40, `baseline actually executed frames (${current.delivered.length})`);
      assert.ok(current.errorLog.length > 0, 'onFrame exceptions propagated to host handler');
      assert.ok(current.cancelled.length > 0, 'stop/takePending cancellations exercised');
    }
  });
});

test('M1070 setTimeout-style 300-tick now() fallback, pause/resume and stale callbacks match baseline', async () => {
  await withBaselineModule(async (baselineNs) => {
    const seed = 0x1070a11;
    const baseline = runScenario(baselineNs.createFrameScheduler, { kind: 'timeout', seed, profile: TIMEOUT_PROFILE });
    const current = runScenario(createFrameScheduler, { kind: 'timeout', seed, profile: TIMEOUT_PROFILE });
    assert.deepStrictEqual(current, baseline);
    assert.ok(current.nowReads > 20, 'non-finite/missing timeout timestamps fell back to injected now()');
    for (let i = 1; i < current.delivered.length; i += 1) {
      const prev = current.delivered[i - 1];
      const cur = current.delivered[i];
      if (typeof prev === 'number' && Number.isFinite(prev) && typeof cur === 'number' && Number.isFinite(cur)) {
        assert.ok(cur >= prev, `delivered timestamps stay monotonic: ${prev} -> ${cur}`);
      }
    }
  });
});

test('M1070 manual mode 300-tick tick/stop/takePending and stats snapshot contracts match baseline', async () => {
  await withBaselineModule(async (baselineNs) => {
    const seed = 0x1070b22;
    const baseline = runScenario(baselineNs.createFrameScheduler, { kind: 'manual', seed, profile: MANUAL_PROFILE });
    const current = runScenario(createFrameScheduler, { kind: 'manual', seed, profile: MANUAL_PROFILE });
    assert.deepStrictEqual(current, baseline);
  });

  const idleA = createFrameScheduler({ onFrame: () => {} });
  const idleB = createFrameScheduler({ onFrame: () => {} });
  assert.equal(idleA.getStats(), idleB.getStats(), 'idle stats share frozen EMPTY_STATS');
  assert.equal(Object.isFrozen(idleA.stats), true);

  const manualEvents = [];
  let manual;
  let manualReentered = false;
  manual = createFrameScheduler({
    onFrame: (ts) => {
      manualEvents.push(['frame', ts, manual.isPending()]);
      if (ts === 10 && !manualReentered) {
        manualReentered = true;
        manualEvents.push(['re-mark', manual.markDirty('followup'), manual.markDirty('coalesced')]);
      }
    },
    now: () => 5,
  });
  assert.equal(manual.markDirty('first'), true);
  assert.equal(manual.markDirty('second'), false);
  assert.equal(manual.tick(10), true);
  assert.equal(manual.isPending(), true, 're-entrant markDirty during manual tick schedules next frame');
  assert.equal(manual.tick(8), true, 'backwards manual timestamp clamped monotonically');
  assert.equal(manual.tick(9), false, 'clean manual scheduler has no pending frame');
  assert.deepStrictEqual(manualEvents, [
    ['frame', 10, false],
    ['re-mark', true, false],
    ['frame', 10, false],
  ]);
  assert.deepStrictEqual(manual.getStats(), { scheduled: 2, coalesced: 2, framesExecuted: 2, lastReason: 'coalesced' });
});

test('M1070 public exports, arity and frozen export table unchanged vs baseline', async () => {
  await withBaselineModule(async (baselineNs) => {
    assert.deepStrictEqual(Object.keys(SCHEDULER_EXPORTS), Object.keys(baselineNs.SCHEDULER_EXPORTS));
    assert.deepStrictEqual(Object.keys(createFrameScheduler({ onFrame: () => {} })).sort(), [
      'getStats', 'isPending', 'markDirty', 'stats', 'stop', 'takePending', 'tick',
    ]);
  });
  assert.equal(createFrameScheduler.length, 0);
  assert.equal(Object.isFrozen(SCHEDULER_EXPORTS), true);
  assert.throws(() => createFrameScheduler({}), TypeError);
  assert.throws(() => createFrameScheduler(null), TypeError);
});
