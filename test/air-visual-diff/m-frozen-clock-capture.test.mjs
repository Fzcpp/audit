// M939: frozen-clock (virtual time) parity flag for original capture.
// Pure-Node fake-CDP + `vm` tests — no real Chrome is launched. The emitted
// init-script source is executed inside a Node `vm` sandbox with mock
// performance/Date/requestAnimationFrame to verify the exact virtual-time
// math deterministically.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  capturePageInChrome,
  captureOriginalScreenshot,
  parseCaptureArgs,
  formatCaptureHelp,
  buildFrozenClockInitScript,
  resolveFrozenClockOptions,
  parseFrozenClockSeed,
  sanitizeFrozenClockOption,
  FROZEN_CLOCK_DEFAULT_SEED_MS,
  FROZEN_CLOCK_MAX_MS,
} from '../../tools/air-visual-diff/capture.mjs';
import {
  parseCompareArgs,
  formatCompareHelp,
  runVisualDiffCompare,
  evaluateOriginalCapture,
} from '../../tools/air-visual-diff/compare.mjs';
import {
  createFakeChromeChild,
  createFakeCdpFactory,
  makeSpecLoadEvents,
  makeFakeCaptureResult,
  makeFakeAirCaptureResult,
  createFakeSlot,
} from './fixtures.mjs';

const CAPTURE_SCRIPT = fileURLToPath(new URL('../../tools/air-visual-diff/capture.mjs', import.meta.url));
const COMPARE_SCRIPT = fileURLToPath(new URL('../../tools/air-visual-diff/compare.mjs', import.meta.url));

function runCli(script, args) {
  const res = spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function fakeDeps(cdpFactory, overrides = {}) {
  return {
    spawn: () => createFakeChromeChild(),
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159.0' }) }),
    cdpFactory,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    WebSocket: class FakeWebSocket {},
    ...overrides,
  };
}

function frozenCdpFactory(overrides = {}) {
  return createFakeCdpFactory({
    navigateResult: { frameId: 'frame-main', loaderId: 'L1' },
    navigateEvents: makeSpecLoadEvents('frame-main', 'L1'),
    ...overrides,
  });
}

/**
 * Execute the production init script in a `vm` sandbox whose host rAF is a
 * recorded queue (callbacks fire only when the test flushes them, exactly
 * like the compositor deferring presentation). Returns the sandbox global.
 */
function runInitScriptInVm(seedMs) {
  const hostQueue = [];
  const realTimerQueue = [];
  const realSetTimeout = (cb, ms) => { realTimerQueue.push({ cb, ms }); return realTimerQueue.length; };
  const realSetInterval = (cb, ms) => { realTimerQueue.push({ cb, ms }); return realTimerQueue.length; };
  const realClearTimer = (id) => { if (realTimerQueue[id - 1]) realTimerQueue[id - 1].cleared = true; };
  const sandbox = {
    performance: { now: () => 99999, timeOrigin: 1700000000000 },
    requestAnimationFrame: (cb) => { hostQueue.push(cb); return hostQueue.length; },
    cancelAnimationFrame: () => {},
    setTimeout: realSetTimeout,
    setInterval: realSetInterval,
    clearTimeout: realClearTimer,
    clearInterval: realClearTimer,
    console,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(buildFrozenClockInitScript(seedMs), sandbox);
  return { sandbox, hostQueue, realTimerQueue };
}

// ---------------------------------------------------------------- CLI parse

test('m939 capture: --frozen-clock bare pins at the documented default seed 0', () => {
  assert.deepEqual(parseCaptureArgs(['--frozen-clock']), { frozenClockMs: FROZEN_CLOCK_DEFAULT_SEED_MS });
  assert.equal(FROZEN_CLOCK_DEFAULT_SEED_MS, 0);
});

test('m939 capture: --frozen-clock <seed>, =<seed> and --freeze-clock parse', () => {
  assert.equal(parseCaptureArgs(['--frozen-clock', '1000']).frozenClockMs, 1000);
  assert.equal(parseCaptureArgs(['--frozen-clock=250']).frozenClockMs, 250);
  assert.equal(parseCaptureArgs(['--freeze-clock']).frozenClockMs, 0);
});

test('m939 capture: --frozen-clock followed by another flag stays bare (no value theft)', () => {
  const opts = parseCaptureArgs(['--frozen-clock', '--width', '800']);
  assert.equal(opts.frozenClockMs, 0);
  assert.equal(opts.width, 800);
});

test('m939 capture: --frozen-clock refuses junk and out-of-range seeds', () => {
  assert.throws(() => parseCaptureArgs(['--frozen-clock=abc']), /--frozen-clock must be a finite number >= 0/);
  assert.throws(() => parseCaptureArgs(['--frozen-clock', '-5']), /--frozen-clock must be a finite number >= 0/);
  assert.throws(() => parseCaptureArgs(['--frozen-clock', '99999999']), /<= 3600000/);
  assert.throws(() => parseFrozenClockSeed(''), /finite number >= 0/);
  assert.throws(() => parseFrozenClockSeed(Number.NaN), /finite number >= 0/);
  assert.equal(parseFrozenClockSeed(FROZEN_CLOCK_MAX_MS), FROZEN_CLOCK_MAX_MS);
});

test('m939 capture: --advance-ms / --virtual-step-ms parse finite numbers, junk throws', () => {
  const opts = parseCaptureArgs(['--advance-ms', '4000', '--virtual-step-ms', '16']);
  assert.equal(opts.advanceMs, 4000);
  assert.equal(opts.virtualStepMs, 16);
  assert.throws(() => parseCaptureArgs(['--advance-ms', 'abc']), /--advance-ms must be a finite number/);
  assert.throws(() => parseCaptureArgs(['--virtual-step-ms', 'abc']), /--virtual-step-ms must be a finite number/);
});

test('m939 capture: resolveFrozenClockOptions is null without the flag and validates when present', () => {
  assert.equal(resolveFrozenClockOptions({}, 1500), null);
  assert.equal(resolveFrozenClockOptions({ settleMs: 10 }, 1500), null);
  assert.deepEqual(
    resolveFrozenClockOptions({ frozenClockMs: 1000 }, 1500),
    { seedMs: 1000, advanceMs: 1500, stepMs: 16 },
  );
  assert.deepEqual(
    resolveFrozenClockOptions({ frozenClockMs: 1000, advanceMs: 4000, virtualStepMs: 16 }, 1500),
    { seedMs: 1000, advanceMs: 4000, stepMs: 16 },
  );
  assert.deepEqual(
    resolveFrozenClockOptions({ advanceMs: 500 }, 1500),
    { seedMs: 0, advanceMs: 500, stepMs: 16 },
  );
  assert.deepEqual(
    resolveFrozenClockOptions({ virtualStepMs: 8 }, 1500),
    { seedMs: 0, advanceMs: 1500, stepMs: 8 },
  );
  assert.throws(() => resolveFrozenClockOptions({ frozenClockMs: -1 }), /frozenClockMs must be a finite number >= 0/);
  assert.throws(() => resolveFrozenClockOptions({ frozenClockMs: 1000, advanceMs: -1 }), /advanceMs must be a finite number >= 0/);
  assert.throws(() => resolveFrozenClockOptions({ frozenClockMs: 1000, virtualStepMs: 0 }), /virtualStepMs must be a finite number > 0/);
});

test('m939 P2.1: CLI parsers reject negative/zero advance/step and over-cap values at parse time', () => {
  for (const parser of [parseCaptureArgs, parseCompareArgs]) {
    assert.throws(() => parser(['--advance-ms', '-5']), /--advance-ms must be a finite number >= 0/);
    assert.throws(() => parser(['--advance-ms=-5']), /--advance-ms must be a finite number >= 0/);
    assert.throws(() => parser(['--advance-ms=']), /missing value for --advance-ms/);
    assert.throws(() => parser(['--advance-ms', '   ']), /--advance-ms must be a finite number >= 0/);
    assert.throws(() => parser(['--advance-ms', '3600001']), /--advance-ms must be a finite number >= 0/);
    assert.throws(() => parser(['--advance-ms']), /missing value for --advance-ms/);
    assert.throws(() => parser(['--virtual-step-ms', '0']), /--virtual-step-ms must be a finite number > 0/);
    assert.throws(() => parser(['--virtual-step-ms', '-16']), /--virtual-step-ms must be a finite number > 0/);
    assert.throws(() => parser(['--virtual-step-ms', ' ']), /--virtual-step-ms must be a finite number > 0/);
    assert.throws(() => parser(['--virtual-step-ms=0']), /--virtual-step-ms must be a finite number > 0/);
    assert.throws(() => parser(['--virtual-step-ms']), /missing value for --virtual-step-ms/);
    assert.deepEqual(parser(['--advance-ms', '0', '--virtual-step-ms', '0.5']), { advanceMs: 0, virtualStepMs: 0.5 });
  }
});

test('m939 P2.1: sanitizers refuse blank/whitespace strings and booleans (no Number("") === 0 coercion)', async () => {
  for (const bad of ['', '   ', '\t\n', true, false]) {
    assert.throws(() => sanitizeFrozenClockOption(bad), /finite number >= 0/);
    assert.throws(() => resolveFrozenClockOptions({ frozenClockMs: bad }), /frozenClockMs must be a finite number >= 0/);
    assert.throws(() => resolveFrozenClockOptions({ advanceMs: bad }), /advanceMs must be a finite number >= 0/);
    assert.throws(() => resolveFrozenClockOptions({ virtualStepMs: bad }), /virtualStepMs must be a finite number > 0/);
    await assert.rejects(
      runVisualDiffCompare({ gameId: 'brick-breaker', advanceMs: bad, outDir: 'out/m939-unused' }),
      (err) => err && err.exitCode === 2 && /advanceMs must be a finite number >= 0/.test(err.message),
    );
  }
  assert.equal(sanitizeFrozenClockOption('0'), 0);
  assert.equal(sanitizeFrozenClockOption(0), 0);
});

test('m939 P2.1: capture.mjs and compare.mjs CLIs exit 2 (usage refusal) on bad advance/step/frozen args', () => {
  for (const script of [CAPTURE_SCRIPT, COMPARE_SCRIPT]) {
    for (const extra of [
      ['--advance-ms', '-5'],
      ['--advance-ms', 'abc'],
      ['--advance-ms='],
      ['--advance-ms', ''],
      ['--virtual-step-ms', '0'],
      ['--virtual-step-ms', '-1'],
      ['--frozen-clock=abc'],
      ['--frozen-clock', '-5'],
    ]) {
      const res = runCli(script, [...extra, '--out-dir', 'out/m939-never-written']);
      assert.equal(res.status, 2, `${path.basename(script)} ${JSON.stringify(extra)} -> status ${res.status}, stderr=${res.stderr.slice(0, 300)}`);
    }
  }
});

test('m939 capture help documents the frozen-clock flags', () => {
  const help = formatCaptureHelp();
  assert.ok(help.includes('--frozen-clock'));
  assert.ok(help.includes('--advance-ms'));
  assert.ok(help.includes('--virtual-step-ms'));
});

// ------------------------------------------------------------ init script vm

test('m939 vm: init script pins performance.now/Date.now/new Date() at the seed', () => {
  const { sandbox } = runInitScriptInVm(1000);
  assert.equal(sandbox.performance.now(), 1000);
  assert.equal(sandbox.Date.now(), 1000);
  assert.equal(new sandbox.Date().getTime(), 1000);
  assert.equal(sandbox.window.__virtualNow(), 1000);
});

test('m939 vm: rAF callbacks receive the virtual timestamp and re-queue per step', () => {
  const { sandbox } = runInitScriptInVm(1000);
  const seen = [];
  sandbox.requestAnimationFrame((t) => {
    seen.push(t);
    sandbox.requestAnimationFrame((t2) => seen.push(t2));
  });
  assert.equal(sandbox.window.__pendingRaf(), 1);
  assert.equal(sandbox.window.__advanceVirtual(16), 1);
  assert.deepEqual(seen, [1016]);
  assert.equal(sandbox.window.__pendingRaf(), 1);
  assert.equal(sandbox.window.__advanceVirtual(84), 1);
  assert.deepEqual(seen, [1016, 1100]);
  assert.equal(sandbox.window.__virtualNow(), 1100);
  assert.equal(sandbox.performance.now(), 1100);
  assert.equal(sandbox.Date.now(), 1100);
});

test('m939 vm: cancelAnimationFrame drops the queued callback', () => {
  const { sandbox } = runInitScriptInVm(0);
  const seen = [];
  const id = sandbox.requestAnimationFrame(() => seen.push('fired'));
  assert.equal(sandbox.window.__pendingRaf(), 1);
  sandbox.cancelAnimationFrame(id);
  assert.equal(sandbox.window.__pendingRaf(), 0);
  assert.equal(sandbox.window.__advanceVirtual(16), 0);
  assert.deepEqual(seen, []);
});

test('m939 vm: __advanceVirtual refuses negative/junk deltas without moving the clock', () => {
  const { sandbox } = runInitScriptInVm(1000);
  assert.throws(() => sandbox.window.__advanceVirtual(-1), /finite >= 0/);
  assert.throws(() => sandbox.window.__advanceVirtual('abc'), /finite >= 0/);
  assert.equal(sandbox.window.__virtualNow(), 1000);
});

test('m939 vm: callback errors are recorded, never thrown into the page loop', () => {
  const { sandbox } = runInitScriptInVm(0);
  sandbox.requestAnimationFrame(() => { throw new Error('boom'); });
  let fired = -1;
  assert.doesNotThrow(() => { fired = sandbox.window.__advanceVirtual(16); });
  assert.equal(fired, 1);
  assert.deepEqual([...sandbox.window.__virtualClockErrors], ['boom']);
});

// ------------------------------------------- P1: pump-only determinism in vm

test('m939 P1 vm: host compositor rAF never fires game callbacks between virtual steps (0, 1 or bursty host frames all give identical dt sequence)', () => {
  const runScenario = (hostFramesPerStep) => {
    const { sandbox, hostQueue } = runInitScriptInVm(1000);
    const dts = [];
    let last = sandbox.performance.now();
    const loop = (t) => {
      const dt = t - last;
      last = t;
      dts.push(dt);
      sandbox.requestAnimationFrame(loop);
    };
    sandbox.requestAnimationFrame(loop);
    // Pump 1500ms in 16ms steps exactly like capturePageInChrome's loop, with
    // host compositor frames arriving between CDP steps (including bursts).
    let remaining = 1500;
    let stepIdx = 0;
    let hostCallbacksFired = 0;
    while (remaining > 0) {
      const delta = Math.min(16, remaining);
      sandbox.window.__advanceVirtual(delta);
      remaining -= delta;
      const hostFires = hostFramesPerStep[stepIdx % hostFramesPerStep.length] || 0;
      for (let h = 0; h < hostFires; h++) {
        // Real Chrome host rAF callbacks captured BEFORE override would sit in
        // a host queue; even if a stale host callback queue is flushed, our
        // shim never enqueues onto host rAF at all. Verify hostQueue stays 0.
        if (hostQueue.length > 0) {
          const batch = hostQueue.splice(0, hostQueue.length);
          for (const cb of batch) { hostCallbacksFired++; cb(50000 + h); }
        }
      }
      stepIdx += 1;
    }
    return { dts, pending: sandbox.window.__pendingRaf(), hostQueueLen: hostQueue.length, hostCallbacksFired, vnow: sandbox.window.__virtualNow() };
  };

  const none = runScenario([0]);
  const oneEach = runScenario([1]);
  const bursty = runScenario([0, 0, 3, 1, 5]);
  const expectedCount = Math.ceil(1500 / 16); // 94 steps (93*16 + 12)
  for (const r of [none, oneEach, bursty]) {
    assert.equal(r.dts.length, expectedCount, `tick count must be ${expectedCount} regardless of host frames, got ${r.dts.length}`);
    assert.ok(r.dts.slice(0, -1).every((dt) => dt === 16), `all full steps have dt=16, got ${JSON.stringify(r.dts.slice(0, 10))}`);
    assert.equal(r.dts[r.dts.length - 1], 12, 'final partial step dt = 12');
    assert.equal(r.pending, 1, 'exactly one loop re-queue pending for the next frame');
    assert.equal(r.hostQueueLen, 0, 'nothing is ever scheduled on host compositor rAF');
    assert.equal(r.hostCallbacksFired, 0);
    assert.equal(r.vnow, 2500);
  }
  assert.deepEqual(oneEach.dts, none.dts);
  assert.deepEqual(bursty.dts, none.dts);
});

test('m939 P1 vm: __advanceVirtual(0) flushes queued rAF at unchanged vnow without double-firing already-fired callbacks', () => {
  const { sandbox } = runInitScriptInVm(500);
  const seen = [];
  sandbox.requestAnimationFrame((t) => seen.push(t));
  assert.equal(sandbox.window.__advanceVirtual(16), 1);
  assert.deepEqual(seen, [516]);
  assert.equal(sandbox.window.__advanceVirtual(0), 0, 'already-fired callback is gone; 0-advance does not repeat it');
  assert.deepEqual(seen, [516]);
  sandbox.requestAnimationFrame((t) => seen.push(t));
  assert.equal(sandbox.window.__advanceVirtual(0), 1);
  assert.deepEqual(seen, [516, 516]);
  assert.equal(sandbox.window.__virtualNow(), 516);
});

// --------------------------------------------- P2.2: Date statics & timers

test('m939 P2.2 vm: FrozenDate preserves instanceof, prototype chain, constructor, statics and class extends', () => {
  const { sandbox } = runInitScriptInVm(1000);
  assert.equal(sandbox.performance.timeOrigin, 0);
  assert.equal(sandbox.performance.timeOrigin + sandbox.performance.now(), sandbox.Date.now());
  const check = JSON.parse(vm.runInContext(`
    (function () {
      class SubDate extends Date {}
      var s = new SubDate(12345);
      var s0 = new SubDate();
      var d = new Date();
      return JSON.stringify({
        type: typeof Date,
        fn: Date instanceof Function,
        protoChainHasFunctionProto: Function.prototype.isPrototypeOf(Date),
        ctor: Date.prototype.constructor === Date,
        dIsDate: d instanceof Date,
        dGetTime: d.getTime(),
        sIsSub: s instanceof SubDate,
        sIsDate: s instanceof Date,
        sMs: s.getTime(),
        s0Ms: s0.getTime(),
        s0IsSub: s0 instanceof SubDate,
        parse: Date.parse('1970-01-01T00:00:01.000Z'),
        utc: Date.UTC(1970, 0, 1, 0, 0, 1),
        strType: typeof Date(),
        now: Date.now(),
      });
    })()
  `, sandbox));
  assert.deepEqual(check, {
    type: 'function',
    fn: true,
    protoChainHasFunctionProto: true,
    ctor: true,
    dIsDate: true,
    dGetTime: 1000,
    sIsSub: true,
    sIsDate: true,
    sMs: 12345,
    s0Ms: 1000,
    s0IsSub: true,
    parse: 1000,
    utc: 1000,
    strType: 'string',
    now: 1000,
  });
});

test('m939 P2.2 vm: setTimeout/setInterval run on the virtual timeline inside __advanceVirtual, never on real timers', () => {
  const { sandbox, realTimerQueue } = runInitScriptInVm(1000);
  const events = [];
  sandbox.setTimeout((a, b) => events.push(['t100', a, b, sandbox.Date.now()]), 100, 'x', 'y');
  sandbox.setTimeout(() => events.push(['t0', sandbox.Date.now()]), 0);
  const ivId = sandbox.setInterval(() => {
    events.push(['iv', sandbox.Date.now()]);
    if (events.filter((e) => e[0] === 'iv').length === 3) sandbox.clearInterval(ivId);
  }, 30);
  sandbox.setTimeout(() => sandbox.setTimeout(() => events.push(['nested', sandbox.Date.now()]), 50), 40);

  assert.equal(realTimerQueue.length, 0, 'no real wall-clock timer is ever scheduled');
  assert.equal(sandbox.window.__pendingTimers(), 4);

  // Step 1 -> target 1050: t0@1000, iv@1030 (re-arms at 1060). nested parent due 1040 -> queues nested@1090.
  sandbox.window.__advanceVirtual(50);
  assert.deepEqual(events.map((e) => e.slice(0, 2)), [['t0', 1000], ['iv', 1030]]);
  assert.equal(events[0][1], 1000);
  assert.equal(events[1][1], 1030);

  // Step 2 -> target 1100: all timers due <= 1100 fire at their virtual
  // deadlines in non-decreasing due order (iv@1060, due-1090 timers, t100@1100).
  sandbox.window.__advanceVirtual(50);
  const step2Times = events.slice(2).map((e) => e[e.length - 1]);
  assert.deepEqual(step2Times, [...step2Times].sort((a, b) => a - b));
  assert.ok(events.some((e) => e[0] === 't100' && e[1] === 'x' && e[2] === 'y' && e[3] === 1100), 't100 timeout fired with exact args at exact vnow 1100');
  assert.ok(events.some((e) => e[0] === 'nested' && e[1] === 1090), 'nested setTimeout scheduled inside timer fired at 1040+50=1090');

  // Advance past the 3rd interval tick so clearInterval fires and stops re-arming.
  sandbox.window.__advanceVirtual(1400);
  const ivEvents = events.filter((e) => e[0] === 'iv');
  assert.equal(ivEvents.length, 3, 'interval fires exactly 3 times then clearInterval stops it');
  const timerTimes = events.map((e) => e[e.length - 1]);
  assert.deepEqual(timerTimes, [...timerTimes].sort((a, b) => a - b), 'Date.now() inside timer callbacks is monotonically non-decreasing');
  assert.equal(sandbox.window.__pendingTimers(), 0, 'cleared interval and one-shot timers do not leak');

  // clearTimeout works before firing
  const cancelled = sandbox.setTimeout(() => { throw new Error('should not fire'); }, 10);
  sandbox.clearTimeout(cancelled);
  sandbox.window.__advanceVirtual(20);
  assert.deepEqual(sandbox.window.__virtualClockErrors, undefined);
});

test('m939 P2.2 vm: setInterval(0) is clamped to >=1ms and runaway timer counts are bounded per step', () => {
  const { sandbox } = runInitScriptInVm(0);
  let count = 0;
  sandbox.setInterval(() => { count += 1; }, 0);
  sandbox.window.__advanceVirtual(5);
  assert.ok(count >= 5 && count <= 6, `min 1ms clamp gives bounded 5-6 ticks in 5ms, got ${count}`);
  assert.ok(count < 100, 'never loops infinitely on 0ms interval');

  let runaway = 0;
  sandbox.setInterval(() => { runaway += 1; }, 1);
  assert.doesNotThrow(() => sandbox.window.__advanceVirtual(100000));
  assert.ok(runaway <= 10000, `timer fires per step capped at 10000, got ${runaway}`);
});

test('m939 P1+P2.2 vm: game loop reading performance.now/Date.now + setTimeout phase transition is deterministic under bursty host frames', () => {
  const runGame = (hostFramesPerStep) => {
    const { sandbox } = runInitScriptInVm(0);
    let phase = 'loading';
    let phaseStartedAt = 0;
    let simTime = 0;
    let ticks = 0;
    sandbox.setTimeout(() => { phase = 'playing'; phaseStartedAt = sandbox.performance.now(); }, 500);
    const tick = (t) => {
      ticks += 1;
      if (phase === 'playing') simTime += (t - (tick.last || t));
      tick.last = t;
      sandbox.requestAnimationFrame(tick);
    };
    sandbox.requestAnimationFrame(tick);
    let elapsed = 0;
    let step = 0;
    while (elapsed < 1600) {
      sandbox.window.__advanceVirtual(16);
      elapsed += 16;
      // Simulate bursty host frames arriving between CDP steps
      const bursts = hostFramesPerStep[step % hostFramesPerStep.length] || 0;
      for (let b = 0; b < bursts; b++) { /* no host queue to drain — pump owns rAF */ }
      step += 1;
    }
    return { phase, phaseStartedAt, simTime: Math.round(simTime * 1000) / 1000, ticks, vnow: sandbox.window.__virtualNow() };
  };
  const a = runGame([0]);
  const b = runGame([1, 3, 0, 8]);
  assert.equal(a.phase, 'playing');
  assert.equal(a.phaseStartedAt, 500, '500ms timer fires at exact virtual deadline 500ms even though pump steps are 16ms (16*31=496, timer due 500 fires at vnow=500 before rAF at 512)');
  assert.equal(a.vnow, 1600);
  assert.deepEqual(b, a);
});

// ------------------------------------------------------------- fake-CDP flow

test('m939 capture: without the flag NO init script is emitted and the legacy settle sleep runs', async () => {
  const cdpFactory = frozenCdpFactory();
  const sleeps = [];
  const result = await capturePageInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:0/',
    timeoutMs: 5000,
    settleMs: 1500,
  }, fakeDeps(cdpFactory, {
    sleep: (ms) => { sleeps.push(ms); return new Promise((r) => setTimeout(r, Math.min(ms, 5))); },
  }));
  assert.equal(result.ok, true);
  assert.equal(result.frozenClock, undefined);
  const client = cdpFactory.created[0];
  const methods = client.calls.map((c) => c.method);
  assert.equal(methods.includes('Page.addScriptToEvaluateOnNewDocument'), false);
  assert.equal(client.calls.some((c) => String(c.params.expression || '').includes('__advanceVirtual')), false);
  assert.ok(sleeps.includes(1500), 'legacy settle sleep must run unchanged');
});

test('m939 capture: with the flag the init script lands BEFORE Page.navigate', async () => {
  const cdpFactory = frozenCdpFactory();
  const sleeps = [];
  const result = await capturePageInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:0/',
    timeoutMs: 5000,
    settleMs: 1500,
    frozenClockMs: 1000,
    advanceMs: 160,
    virtualStepMs: 16,
  }, fakeDeps(cdpFactory, {
    sleep: (ms) => { sleeps.push(ms); return new Promise((r) => setTimeout(r, Math.min(ms, 5))); },
  }));
  assert.equal(result.ok, true);
  assert.deepEqual(result.frozenClock, { seedMs: 1000, advanceMs: 160, stepMs: 16 });
  const client = cdpFactory.created[0];
  const methods = client.calls.map((c) => c.method);
  const initIdx = methods.indexOf('Page.addScriptToEvaluateOnNewDocument');
  const navIdx = methods.indexOf('Page.navigate');
  assert.ok(initIdx !== -1, 'init script must be emitted');
  assert.ok(navIdx !== -1 && initIdx < navIdx, 'init script must precede navigation');
  const initCall = client.calls[initIdx];
  assert.equal(initCall.sessionId, 'fake-session-1');
  assert.ok(String(initCall.params.source).includes('var vnow = 1000;'));
  assert.ok(String(initCall.params.source).includes('__advanceVirtual'));
  // The legacy real settle sleep is replaced by the virtual pump.
  assert.equal(sleeps.includes(1500), false);
});

test('m939 capture: virtual advance pumps advanceMs in stepMs steps totalling exactly advanceMs', async () => {
  const cdpFactory = frozenCdpFactory();
  await capturePageInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:0/',
    timeoutMs: 5000,
    settleMs: 1500,
    frozenClockMs: 1000,
    advanceMs: 100,
    virtualStepMs: 16,
  }, fakeDeps(cdpFactory));
  const client = cdpFactory.created[0];
  const advances = client.calls
    .filter((c) => c.method === 'Runtime.evaluate' && String(c.params.expression || '').includes('__advanceVirtual'))
    .map((c) => Number(String(c.params.expression).match(/__advanceVirtual\(([^)]+)\)/)?.[1]));
  // 100 = 16*6 + 4: six full steps plus an exact remainder, then a zero-delta
  // rAF flush at the final virtual instant so the drawn frame is painted.
  assert.deepEqual(advances, [16, 16, 16, 16, 16, 16, 4, 0]);
  assert.equal(advances.reduce((a, b) => a + b, 0), 100);
  // Frozen mode never queues onto host rAF or virtualized setTimeout for a
  // legacy double-rAF presentation wait (which would time out after 2s).
  assert.equal(client.calls.some((c) => c.method === 'Runtime.evaluate' && c.params.awaitPromise === true), false);
});

test('m939 capture: advanceMs defaults to the settleMs value when only the seed is given', async () => {
  const cdpFactory = frozenCdpFactory();
  const result = await capturePageInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:0/',
    timeoutMs: 5000,
    settleMs: 32,
    frozenClockMs: 7,
  }, fakeDeps(cdpFactory));
  assert.deepEqual(result.frozenClock, { seedMs: 7, advanceMs: 32, stepMs: 16 });
  const client = cdpFactory.created[0];
  const initCall = client.calls.find((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument');
  assert.ok(String(initCall.params.source).includes('var vnow = 7;'));
  const advances = client.calls
    .filter((c) => c.method === 'Runtime.evaluate' && String(c.params.expression || '').includes('__advanceVirtual'))
    .map((c) => Number(String(c.params.expression).match(/__advanceVirtual\(([^)]+)\)/)?.[1]));
  assert.deepEqual(advances, [16, 16, 0]);
});

test('m939 capture: advanceMs 0 still flushes one rAF batch at the seed and advances 0ms net', async () => {
  const cdpFactory = frozenCdpFactory();
  const result = await capturePageInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:0/',
    timeoutMs: 5000,
    settleMs: 1500,
    frozenClockMs: 42,
    advanceMs: 0,
  }, fakeDeps(cdpFactory));
  assert.equal(result.ok, true);
  assert.deepEqual(result.frozenClock, { seedMs: 42, advanceMs: 0, stepMs: 16 });
  const client = cdpFactory.created[0];
  const advances = client.calls
    .filter((c) => c.method === 'Runtime.evaluate' && String(c.params.expression || '').includes('__advanceVirtual'))
    .map((c) => c.params.expression);
  assert.deepEqual(advances, ['window.__advanceVirtual(0)']);
});

test('m939 P2.3: captureOriginalScreenshot and compare report preserve original frozenClock metadata end-to-end', async () => {
  const cdpFactory = frozenCdpFactory();
  const original = await captureOriginalScreenshot({
    url: 'http://127.0.0.1:0/',
    chromePath: 'C:/fake/chrome.exe',
    timeoutMs: 5000,
    settleMs: 1500,
    frozenClockMs: 1000,
    advanceMs: 32,
    virtualStepMs: 16,
    ignoreBrowserLocks: true,
  }, {
    ...fakeDeps(cdpFactory),
    acquireBrowserSlot: async () => createFakeSlot(),
    captureFn: (opts) => capturePageInChrome(opts, fakeDeps(cdpFactory)),
  });
  assert.equal(original.ok, true, original.error);
  assert.deepEqual(original.frozenClock, { seedMs: 1000, advanceMs: 32, stepMs: 16 });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm939-meta-'));
  try {
    const outDir = path.join(tmp, 'out', 'compare');
    let seenOriginal = null;
    let seenAir = null;
    const result = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      outDir,
      frozenClockMs: 1000,
      advanceMs: 32,
      virtualStepMs: 16,
    }, {
      captureOriginalFn: async (opts) => {
        seenOriginal = opts;
        return makeFakeCaptureResult({ frozenClock: { seedMs: 1000, advanceMs: opts.advanceMs, stepMs: opts.virtualStepMs } });
      },
      captureAirFn: async (opts) => { seenAir = opts; return makeFakeAirCaptureResult(); },
    });
    assert.equal(result.exitCode, 0);
    assert.equal(seenOriginal.frozenClockMs, 1000);
    assert.equal(seenAir.frozenClockMs, 1000);
    assert.deepEqual(result.report.capture.original.frozenClock, { seedMs: 1000, advanceMs: 32, stepMs: 16 });
    assert.equal(result.report.capture.air.frozenClockMs, 1000);
    const onDisk = JSON.parse(fs.readFileSync(result.outPaths.reportPath, 'utf8'));
    assert.deepEqual(onDisk.capture.original.frozenClock, { seedMs: 1000, advanceMs: 32, stepMs: 16 });

    // Legacy: no frozenClock key in original meta when absent.
    const ev = evaluateOriginalCapture(makeFakeCaptureResult());
    assert.equal('frozenClock' in ev.meta, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('m939 P2.3: --advance-ms / --virtual-step-ms without --frozen-clock imply seed 0 on BOTH arms symmetrically', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm939-implied-seed-'));
  try {
    const outDir = path.join(tmp, 'out', 'compare');
    let seenOriginal = null;
    let seenAir = null;
    const result = await runVisualDiffCompare({
      gameId: 'brick-breaker',
      outDir,
      advanceMs: 200,
      virtualStepMs: 20,
    }, {
      captureOriginalFn: async (opts) => {
        seenOriginal = opts;
        assert.equal(opts.frozenClockMs, 0);
        assert.equal(opts.advanceMs, 200);
        assert.equal(opts.virtualStepMs, 20);
        return makeFakeCaptureResult({ frozenClock: { seedMs: 0, advanceMs: 200, stepMs: 20 } });
      },
      captureAirFn: async (opts) => { seenAir = opts; return makeFakeAirCaptureResult(); },
    });
    assert.equal(result.exitCode, 0);
    assert.equal(seenAir.frozenClockMs, 0, 'AIR arm also gets seed 0 — no implicit-frozen-original vs live-AIR asymmetry');
    assert.deepEqual(result.report.capture.original.frozenClock, { seedMs: 0, advanceMs: 200, stepMs: 20 });
    assert.equal(result.report.capture.air.frozenClockMs, 0);
    assert.ok(formatCompareHelp().includes('implies --frozen-clock 0'));
    assert.ok(formatCaptureHelp().includes('implies --frozen-clock 0'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------- compare

test('m939 compare: CLI parses --frozen-clock/--advance-ms/--virtual-step-ms and refuses junk', () => {
  assert.deepEqual(parseCompareArgs(['--frozen-clock']), { frozenClockMs: 0 });
  const opts = parseCompareArgs(['--frozen-clock', '1000', '--advance-ms', '4000', '--virtual-step-ms', '16']);
  assert.equal(opts.frozenClockMs, 1000);
  assert.equal(opts.advanceMs, 4000);
  assert.equal(opts.virtualStepMs, 16);
  assert.equal(parseCompareArgs(['--frozen-clock=250']).frozenClockMs, 250);
  assert.equal(parseCompareArgs(['--freeze-clock']).frozenClockMs, 0);
  assert.throws(() => parseCompareArgs(['--frozen-clock=abc']), /--frozen-clock must be a finite number >= 0/);
  assert.throws(() => parseCompareArgs(['--advance-ms', 'abc']), /--advance-ms must be a finite number/);
  assert.throws(() => parseCompareArgs(['--virtual-step-ms', 'abc']), /--virtual-step-ms must be a finite number/);
  const help = formatCompareHelp();
  assert.ok(help.includes('--frozen-clock'));
  assert.ok(help.includes('--advance-ms'));
});

test('m939 compare: forwards the frozen clock to BOTH arms on the same seed', async () => {
  const seen = { original: null, air: null };
  const result = await runVisualDiffCompare({
    gameId: 'brick-breaker',
    frozenClockMs: 1000,
    advanceMs: 4000,
    virtualStepMs: 16,
    outDir: 'out/m939-forward-check',
  }, {
    captureOriginalFn: async (opts) => { seen.original = opts; return makeFakeCaptureResult(); },
    captureAirFn: async (opts) => { seen.air = opts; return makeFakeAirCaptureResult(); },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(seen.original.frozenClockMs, 1000);
  assert.equal(seen.original.advanceMs, 4000);
  assert.equal(seen.original.virtualStepMs, 16);
  assert.equal(seen.air.frozenClockMs, 1000);
  assert.equal(result.report.capture.air.frozenClockMs, 1000);
});

test('m939 compare: without the flag neither arm receives frozen options (legacy path)', async () => {
  const seen = { original: null, air: null };
  const result = await runVisualDiffCompare({
    gameId: 'brick-breaker',
    outDir: 'out/m939-forward-check-legacy',
  }, {
    captureOriginalFn: async (opts) => { seen.original = opts; return makeFakeCaptureResult(); },
    captureAirFn: async (opts) => { seen.air = opts; return makeFakeAirCaptureResult(); },
  });
  assert.equal(result.exitCode, 0);
  assert.equal('frozenClockMs' in seen.original, false);
  assert.equal('advanceMs' in seen.original, false);
  assert.equal('virtualStepMs' in seen.original, false);
  assert.equal('frozenClockMs' in seen.air, false);
  assert.equal(result.report.capture.air.frozenClockMs, undefined);
});

test('m939 compare: invalid programmatic frozen options fail as usage refusal before capture', async () => {
  let captureCalled = false;
  await assert.rejects(
    () => runVisualDiffCompare({
      gameId: 'brick-breaker',
      frozenClockMs: -1,
      outDir: 'out/m939-forward-check-junk',
    }, {
      captureOriginalFn: async () => { captureCalled = true; return makeFakeCaptureResult(); },
      captureAirFn: async () => makeFakeAirCaptureResult(),
    }),
    /frozenClockMs must be a finite number >= 0/,
  );
  assert.equal(captureCalled, false);
  await assert.rejects(
    () => runVisualDiffCompare({
      gameId: 'brick-breaker',
      advanceMs: -1,
      outDir: 'out/m939-forward-check-junk2',
    }, {
      captureOriginalFn: async () => { captureCalled = true; return makeFakeCaptureResult(); },
      captureAirFn: async () => makeFakeAirCaptureResult(),
    }),
    /advanceMs must be a finite number >= 0/,
  );
  assert.equal(captureCalled, false);
});
