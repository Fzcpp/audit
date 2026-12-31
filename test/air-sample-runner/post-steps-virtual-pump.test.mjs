// M1485: frozen-clock post-steps pump alignment (pure Node, NO Chrome).
//
// M1457 dual-arm gameplay gates proved the AIR frozen arm clicked at
// seed + minGameAgeMs (after pumping the full horizon BEFORE steps) and then
// wall-slept `wait` steps without advancing the frozen game clock, while the
// original Chrome arm clicks at seed, pumps virtual ms during wait/click-
// settle steps and pumps advanceMs after the steps. This file pins the fix
// with pure-Node fakes (real browser-boot + fake page globals/host, fake CDP):
//   1. planFrozenStepsTimeline matches the original capture sequence exactly
//      (brick-breaker 1000 -> click@1000 -> wait 900 -> 1900 -> +2000 = 3900;
//      random-dice 1000 -> wait 2000 -> click@3000 -> wait 1200 -> 4200 ->
//      +2000 = 6200; zero-step cells preSteps == postSteps == seed + advance);
//   2. the readiness horizon (minGameAgeMs) lands exactly on the target in
//      16ms chunks plus shortened final remainder (900 -> 56 x 16 + 4,
//      1234 -> 77 x 16 + 2) with 0ms overshoot and no post-target host tick;
//   3. wait / click-settle steps pump the frozen virtual clock in exact
//      16ms+remainder chunks instead of wall-sleeping; a game world that
//      transitions at click time runs the full post-click callback count at
//      exact relative virtual timestamps (crossy-road repro);
//   4. after steps the exact remaining delta to postStepsVirtualTarget is
//      pumped (final horizon error 0ms for non-multiples of 16 and 0/16),
//      one presenting render runs at the reached instant, and the host loop
//      stays paused for the screenshot;
//   5. explicit `advance` steps inside the sequence are accounted for (no
//      double-pump) and zero-step cells keep the pre-M1485 single-pump shape;
//   6. capture.mjs buildAirArmOptions / captureAirSampleScreenshot and
//      run-sample option resolution/CLI forward preStepsMinGameAgeMs +
//      postStepsVirtualTarget + virtualTimeline consistently.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import {
  createFakeEnv,
  createFakeHost,
  createRecordingEvaluator,
  createStubAssemblyFactory,
} from '../air-web-boot/helpers.mjs';
import {
  bootSampleInPage,
  createControllableClock,
  createFrozenFrameDriver,
  pumpFrozenVirtualClock,
  planFrozenStepsTimeline as planFromBrowserBoot,
  frozenVirtualPumpDeltas as deltasFromBrowserBoot,
  resolvePauseFrozenOnReady,
  GAME_AGE_PUMP_BATCH,
  FROZEN_CLOCK_FRAME_STEP_MS,
} from '../../tools/air-sample-runner/browser-boot.mjs';
import {
  planFrozenStepsTimeline,
  frozenStepPumpMs,
  frozenVirtualPumpDeltas,
  STEP_TIMELINE_DEFAULT_VIRTUAL_STEP_MS,
  STEP_TIMELINE_SCREENSHOT_SETTLE_MAX_MS,
} from '../../tools/air-sample-runner/step-clock.mjs';
import {
  executeRunnerSteps,
  captureSampleInChrome,
  runSample,
  sanitizeSteps,
  parseSampleArgs,
  buildRunnerUrl,
  buildSampleReport,
  resolveFrozenTimelineOptions,
  resolveEffectiveMinFrames,
  parseAdvanceMsArg,
  parseVirtualStepMsArg,
  parsePostStepsVirtualTargetArg,
  STEP_SELECTOR_EXPRESSION,
  STEP_DISPATCH_EXPRESSION,
  STEP_METRICS_EXPRESSION,
  planFrozenStepsTimeline as planFromRunner,
  frozenVirtualPumpDeltas as deltasFromRunner,
} from '../../tools/air-sample-runner/run-sample.mjs';
import {
  buildAirArmOptions,
  captureAirSampleScreenshot,
} from '../../tools/air-visual-diff/capture.mjs';
import {
  createFakeChromeChild,
  createFakePageGlobals,
  createFakeSampleServer,
  createFakeSlot,
  makeGameDirFiles,
  makePassingProbe,
  makePassingSample,
  makePassingScreenshotBytes,
} from './fixtures.mjs';

const HARNESS_HTML = '<html><body><button id="play">play</button><script>window.__m1485Script = true;</script></body></html>';
const EMPTY_APR1 = encodePrecompiledRules({ version: 1, rules: [] });

// M215: the harness boots the single unified core (explicit bytes, no fetch);
// the retired standalone shaper/layout wasm path is never used.
let cachedCoreWasm = null;
function readCoreWasmBytes() {
  if (cachedCoreWasm === null) {
    const buf = fs.readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url));
    cachedCoreWasm = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
  }
  return cachedCoreWasm;
}

// ---------------------------------------------------------------------------
// Real-boot harness (fake page globals + fake host + stub assembly, NO Chrome)
// ---------------------------------------------------------------------------

async function bootFrozenHarness({ seed = 1000, minFrames = 1, minGameAgeMs, search = null, pauseFrozenOnReady } = {}) {
  const fakeHost = createFakeHost({ startTime: 9000 });
  const fakeEnv = createFakeEnv();
  let hookedWin = null;
  const game = { ticks: [], world: 'menu', clicks: [], timers: [], lastTs: null };
  const recording = createRecordingEvaluator({
    before(record) {
      if (!record.win || hookedWin) return;
      hookedWin = record.win;
      const w = record.win;
      const loop = (ts) => {
        game.ticks.push({
          ts,
          perfNow: w.performance.now(),
          world: game.world,
          dt: game.lastTs === null ? null : ts - game.lastTs,
        });
        game.lastTs = ts;
        w.requestAnimationFrame(loop);
      };
      w.requestAnimationFrame(loop);
    },
  });
  const createBoot = (input) => createAirGameBoot({
    ...input,
    host: fakeHost.host,
    env: fakeEnv.env,
    options: {
      precompiledRules: EMPTY_APR1,
      keyframes: [],
      ...(input && input.options ? input.options : {}),
    },
  });
  const { globals, drainRaf } = createFakePageGlobals();
  if (typeof search === 'string' && search.length > 0) {
    globals.location.search = search.startsWith('?') ? search : `?${search}`;
  }
  const bootPromise = bootSampleInPage({
    globals,
    baseUrl: 'https://games.test/game/',
    createBoot,
    coreWasm: readCoreWasmBytes(),
    evaluator: recording.evaluate,
    mode: 'dom-ui',
    minFrames,
    timeoutMs: 15000,
    frozenClockMs: seed,
    ...(minGameAgeMs !== undefined ? { minGameAgeMs } : {}),
    ...(pauseFrozenOnReady !== undefined ? { pauseFrozenOnReady } : {}),
    bootOptions: { html: HARNESS_HTML, deps: { createAssembly: createStubAssemblyFactory() } },
  });
  let settled = false;
  let failure = null;
  bootPromise.then(() => { settled = true; }, (err) => { settled = true; failure = err; });
  for (let i = 0; i < 400 && !settled; i += 1) {
    drainRaf(2000 + i * 16);
    fakeHost.drainFrames(6000 + i * 16);
    await new Promise((resolve) => { setTimeout(resolve, 0); });
  }
  if (failure) throw failure;
  assert.ok(settled, 'frozen sample boot settled within the drain budget');
  const { sample, boot } = await bootPromise;
  return { sample, boot, globals, win: globals.window, game, fakeHost, drainRaf };
}

/**
 * Fake CDP client emulating a real Runtime.evaluate page: expressions are
 * evaluated with `window` bound to the page globals window; selector-probe /
 * dispatch / metrics steps resolve through the same hooks the real runner
 * calls, and pointerup triggers the test's click transition hook.
 */
function createPageCdp({ win, onClick }) {
  const calls = [];
  const client = {
    calls,
    async send(method, params = {}, sessionId) {
      calls.push({ method, params, sessionId });
      if (method !== 'Runtime.evaluate') return {};
      const expr = String(params.expression || '');
      if (expr === STEP_SELECTOR_EXPRESSION) {
        return { result: { value: JSON.stringify({ ok: true, x: 14, y: 22 }) } };
      }
      if (expr === STEP_DISPATCH_EXPRESSION) {
        const ev = win.__airSampleStepEvent;
        if (ev && ev.type === 'pointerup' && typeof onClick === 'function') onClick(ev);
        return { result: { value: JSON.stringify({ ok: true, handled: true }) } };
      }
      if (expr === STEP_METRICS_EXPRESSION) {
        return { result: { value: JSON.stringify({ present: true }) } };
      }
      let fn = null;
      try {
        fn = new Function('window', `return (${expr});`);
      } catch {
        fn = null;
      }
      let value;
      try {
        value = fn ? fn(win) : new Function('window', expr)(win);
      } catch (err) {
        return { result: { value: null } };
      }
      if (value && typeof value.then === 'function') value = await value;
      return { result: { value } };
    },
  };
  return client;
}

async function runFrozenSteps(harness, rawSteps, frozenPumpOptions, onClick) {
  const cdp = createPageCdp({ win: harness.win, onClick });
  const sleeps = [];
  const out = await executeRunnerSteps({
    cdp,
    sessionId: 'session-m1485',
    width: 1000,
    height: 900,
    outDir: null,
    sleep: async (ms) => { sleeps.push(ms); },
    frozenPump: frozenPumpOptions,
  }, sanitizeSteps(rawSteps), Date.now());
  return { out, sleeps, cdp };
}

function pageNow(win) {
  const state = win.__airSampleFrozenState();
  assert.equal(state.ok, true, 'frozen state hook available');
  return state.nowMs;
}

// ---------------------------------------------------------------------------
// 1. Planner: exact original capture sequence
// ---------------------------------------------------------------------------

test('m1485 planner: exported from step-clock, browser-boot and run-sample identically', () => {
  assert.equal(planFromBrowserBoot, planFrozenStepsTimeline);
  assert.equal(planFromRunner, planFrozenStepsTimeline);
  assert.equal(deltasFromBrowserBoot, frozenVirtualPumpDeltas);
  assert.equal(deltasFromRunner, frozenVirtualPumpDeltas);
  assert.equal(STEP_TIMELINE_DEFAULT_VIRTUAL_STEP_MS, FROZEN_CLOCK_FRAME_STEP_MS);
  assert.equal(GAME_AGE_PUMP_BATCH, 12);
});

test('m1485 planner: brick-breaker level-select sequence matches original (click@seed, wait 900, post advance 2000 -> 3900)', () => {
  const steps = sanitizeSteps([
    { type: 'click', selector: '#btn-campaign' },
    { type: 'wait', ms: 900 },
  ]);
  const plan = planFrozenStepsTimeline({ seedMs: 1000, advanceMs: 2000, steps, virtualStepMs: 16 });
  assert.deepEqual(plan, {
    preStepsTargetVirtualMs: 1000,
    postStepsTargetVirtualMs: 3900,
    expectedTotalVirtualMs: 3900,
    perStepPumpsMs: [0, 900],
  });
});

test('m1485 planner: random-dice difficulty sequence (wait 2000 -> click@3000 -> wait 1200 -> post 2000 -> 6200)', () => {
  const steps = sanitizeSteps([
    { type: 'wait', ms: 2000 },
    { type: 'click', selector: '.screen.menu button.primary.big' },
    { type: 'wait', ms: 1200 },
  ]);
  const plan = planFrozenStepsTimeline({ seedMs: 1000, advanceMs: 2000, steps, virtualStepMs: 16 });
  assert.deepEqual(plan.perStepPumpsMs, [2000, 0, 1200]);
  assert.equal(plan.preStepsTargetVirtualMs, 1000, 'steps begin at the seed virtual instant');
  assert.equal(plan.postStepsTargetVirtualMs, 6200);
  assert.equal(plan.expectedTotalVirtualMs, 1000 + 2000 + 0 + 1200 + 2000);
  // Virtual instants along the sequence: wait end 3000, click at 3000,
  // wait end 4200, post advance 2000 -> final 6200.
  let cursor = plan.preStepsTargetVirtualMs;
  for (const pump of plan.perStepPumpsMs) cursor += pump;
  assert.equal(cursor, 4200);
  assert.equal(cursor + 2000, plan.expectedTotalVirtualMs);
});

test('m1485 planner: zero-step cells keep preSteps === postSteps === seed + advanceMs (Phase 0 menu cells)', () => {
  const menu = planFrozenStepsTimeline({ seedMs: 1000, advanceMs: 2000, steps: [], virtualStepMs: 16 });
  assert.deepEqual(menu, {
    preStepsTargetVirtualMs: 3000,
    postStepsTargetVirtualMs: 3000,
    expectedTotalVirtualMs: 3000,
    perStepPumpsMs: [],
  });
  const boxhead = planFrozenStepsTimeline({ seedMs: 1000, advanceMs: 6000, steps: [], virtualStepMs: 16 });
  assert.equal(boxhead.preStepsTargetVirtualMs, 7000);
  assert.equal(boxhead.postStepsTargetVirtualMs, 7000);
  assert.equal(boxhead.expectedTotalVirtualMs, 7000);
  assert.equal(boxhead.preStepsTargetVirtualMs, boxhead.postStepsTargetVirtualMs, 'preSteps == final for zero-step cells');
});

test('m1485 planner: click settleMs, screenshot settle, advance step and virtualStepMs handling', () => {
  const steps = sanitizeSteps([
    { type: 'click', selector: '#a', settleMs: 250 },
    { type: 'screenshot', name: 'hud' },
    { type: 'screenshot', name: 'hud2', settleMs: 120 },
    { type: 'screenshot', name: 'hud3', settleMs: 500 },
    { type: 'advance', frames: 10, frameMs: 16 },
    { type: 'advance', ms: 900, frameMs: 16 },
    { type: 'eval', expr: '1+1' },
    { type: 'preset', localStorage: { a: 'b' } },
  ]);
  const plan = planFrozenStepsTimeline({ seedMs: 100, advanceMs: 0, steps, virtualStepMs: 16 });
  // click 250; screenshot default 50, per-step 120, clamped <=200 (500 -> 200);
  // advance 10*16=160; advance ms 900 exact (clamped final frame) = 900; eval/preset 0.
  assert.deepEqual(plan.perStepPumpsMs, [250, 50, 120, 200, 160, 900, 0, 0]);
  assert.equal(plan.expectedTotalVirtualMs, 100 + 250 + 50 + 120 + 200 + 160 + 900);
  // Planner totals do not depend on the chunk size (AIR stays on the 16ms lattice).
  const plan100 = planFrozenStepsTimeline({ seedMs: 100, advanceMs: 0, steps, virtualStepMs: 100 });
  assert.equal(plan100.expectedTotalVirtualMs, plan.expectedTotalVirtualMs);
  assert.deepEqual(plan100.perStepPumpsMs, plan.perStepPumpsMs);
  // Screenshot context settle override mirrors --step-screenshot-settle-ms.
  assert.equal(frozenStepPumpMs(sanitizeSteps([{ type: 'screenshot', name: 'x' }])[0], { screenshotSettleMs: 80 }), 80);
  assert.equal(frozenStepPumpMs(sanitizeSteps([{ type: 'screenshot', name: 'x' }])[0], { screenshotSettleMs: 999 }), STEP_TIMELINE_SCREENSHOT_SETTLE_MAX_MS);
  // Junk / hostile inputs never throw and stay bounded.
  for (const raw of [null, undefined, 42, 'x', [], {}, { seedMs: -1, advanceMs: -5, steps: 'nope' }]) {
    const p = planFrozenStepsTimeline(raw);
    assert.equal(typeof p.expectedTotalVirtualMs, 'number');
    assert.ok(p.expectedTotalVirtualMs >= 0);
    assert.ok(Array.isArray(p.perStepPumpsMs));
  }
  const hostile = { get steps() { throw new Error('boom'); }, get seedMs() { throw new Error('boom'); } };
  assert.deepEqual(planFrozenStepsTimeline(hostile), {
    preStepsTargetVirtualMs: 0,
    postStepsTargetVirtualMs: 0,
    expectedTotalVirtualMs: 0,
    perStepPumpsMs: [],
  });
});

// ---------------------------------------------------------------------------
// 2. Exact chunking + pump helper precision (advanceMs non-multiples of 16)
// ---------------------------------------------------------------------------

test('m1485 chunks: 16ms chunks plus exact final remainder (900 -> 56x16+4, 1234 -> 77x16+2)', () => {
  const d900 = frozenVirtualPumpDeltas(900, 16);
  assert.equal(d900.length, 57);
  assert.ok(d900.slice(0, 56).every((d) => d === 16));
  assert.equal(d900[56], 4);
  assert.equal(d900.reduce((a, b) => a + b, 0), 900);

  const d1234 = frozenVirtualPumpDeltas(1234, 16);
  assert.equal(d1234.length, 78);
  assert.equal(d1234[77], 2);
  assert.equal(d1234.reduce((a, b) => a + b, 0), 1234);

  for (const [ms, expected] of [[1000, [1000, 63, 8]], [1234, [1234, 78, 2]], [900, [900, 57, 4]], [16, [16, 1, 16]], [0, [0, 0, 0]]]) {
    const deltas = frozenVirtualPumpDeltas(ms, 16);
    assert.equal(deltas.length, expected[1], `chunk count for ${ms}`);
    assert.equal(deltas.reduce((a, b) => a + b, 0), expected[0], `chunk sum for ${ms}`);
    assert.equal(deltas.length > 0 ? deltas[deltas.length - 1] : 0, expected[2], `final remainder for ${ms}`);
  }
  assert.deepEqual(frozenVirtualPumpDeltas(0, 16), []);
  assert.deepEqual(frozenVirtualPumpDeltas(-5, 16), []);
});

test('m1485 pump helper: pumpFrozenVirtualClock advances exactly ms on the frozen driver with 0ms error', () => {
  for (const ms of [1000, 1234, 900, 16, 0]) {
    const clock = createControllableClock({ seed: 1000 });
    const hostCallbacks = [];
    const driver = createFrozenFrameDriver({
      seed: 1000,
      clock,
      schedule: (cb) => { hostCallbacks.push(cb); return hostCallbacks.length; },
      cancelHostFrame: () => {},
    });
    const drained = [];
    const fakeBoot = {
      now: () => clock.now(),
      setVirtualTime: (t) => { clock.set(t); return { timestamp: t }; },
      frameQueue: { drain: (t) => { drained.push(t); return { invoked: 1, errors: 0 }; } },
    };
    const res = pumpFrozenVirtualClock(driver, fakeBoot, ms, { stepMs: 16 });
    const expectedDeltas = frozenVirtualPumpDeltas(ms, 16);
    assert.equal(res.ok, true, String(ms));
    assert.equal(res.pumpedMs, ms);
    assert.equal(res.pumpedFrames, expectedDeltas.length, `frame count for ${ms}`);
    assert.equal(res.virtualNowMs, 1000 + ms, `exact virtual horizon for ${ms}`);
    assert.equal(clock.now(), 1000 + ms);
    assert.equal(drained.length, expectedDeltas.length);
    if (expectedDeltas.length > 0) {
      assert.equal(drained[drained.length - 1], 1000 + ms, `final drained instant exact for ${ms}`);
      let expectedInstant = 1000;
      for (let i = 0; i < expectedDeltas.length; i += 1) {
        expectedInstant += expectedDeltas[i];
        assert.equal(drained[i], expectedInstant, `chunk instant ${i} for ${ms}`);
      }
    }
    // Error vs requested target is exactly 0 (never rounds up to the lattice).
    assert.equal(Math.abs(res.virtualNowMs - (1000 + ms)), 0, `0ms error for ${ms}`);
    assert.ok(res.virtualNowMs - (1000 + ms) <= 16);
    assert.equal(hostCallbacks.length, 0, 'no host rAF callback fired (schedule stubbed)');
    driver.dispose();
  }
  // Invalid / unavailable cases fail closed without throwing.
  assert.equal(pumpFrozenVirtualClock(null, null, 10).ok, false);
  assert.equal(pumpFrozenVirtualClock(createFrozenFrameDriver({ seed: 0 }), null, -1).ok, false);
  assert.equal(pumpFrozenVirtualClock(createFrozenFrameDriver({ seed: 0 }), null, 3600001).ok, false);
});

test('m1485 readiness horizon: exact target with 0ms overshoot for 1000 / 1234 / 900 (non-multiple of 16)', async () => {
  for (const target of [1000, 1234, 900]) {
    const harness = await bootFrozenHarness({ seed: 0, minFrames: 3, minGameAgeMs: target });
    try {
      assert.equal(harness.sample.gameAgeMs, target, `gameAgeMs exact for target ${target}`);
      assert.equal(harness.boot.now(), target, `boot clock exact for target ${target}`);
      assert.equal(harness.boot.window.performance.now(), target);
      assert.equal(harness.sample.gameAgePumpedFrames > 0, true);
      assert.ok(harness.sample.gameAgeMs - target <= 16, 'zero overshoot beyond the target');
      assert.equal(Math.abs(harness.sample.gameAgeMs - target), 0, '0ms horizon error');
    } finally {
      harness.boot.dispose();
    }
  }
});

test('m1485 readiness horizon: tiny targets 16 and 0 stay within one 16ms frame (no lattice overshoot beyond 16ms)', async () => {
  const at16 = await bootFrozenHarness({ seed: 0, minFrames: 1, minGameAgeMs: 16 });
  try {
    assert.equal(at16.sample.gameAgeMs, 16);
    assert.equal(at16.boot.now(), 16);
    assert.equal(at16.sample.gameAgeMs - 16, 0);
  } finally {
    at16.boot.dispose();
  }
  const at0 = await bootFrozenHarness({ seed: 0, minFrames: 1, minGameAgeMs: 0 });
  try {
    // M1485 P1-1: the readiness loop no longer scrubs the boot clock to the
    // next lattice instant after a host frame, so a single seed frame at
    // minFrames=1 leaves boot.now() exactly at the seed (age 0).
    assert.equal(at0.sample.gameAgeMs, 0, 'seed frame at minFrames=1 leaves game age exactly 0');
    assert.equal(at0.boot.now(), 0);
    assert.equal(at0.sample.gameAgePumpedFrames, 0, 'minGameAgeMs 0 never pumps extra ticks');
  } finally {
    at0.boot.dispose();
  }
  // Legacy explicit minFrames=3 keeps rendering three seed-lattice frames
  // before readiness (seed, seed+16, seed+32) without the removed +16 scrub.
  const legacy3 = await bootFrozenHarness({ seed: 0, minFrames: 3, minGameAgeMs: 0 });
  try {
    assert.equal(legacy3.sample.frameCount >= 3, true);
    assert.equal(legacy3.boot.now(), 32, 'three presented frames leave the clock at seed + 32 (no next-tick scrub)');
    assert.equal(legacy3.sample.gameAgeMs, 32);
    assert.equal(legacy3.sample.gameAgePumpedFrames, 0);
  } finally {
    legacy3.boot.dispose();
  }
});

test('m1485 page pump hook: exact chunking, batched yields, host loop pause/resume, present flush', async () => {
  const harness = await bootFrozenHarness({ seed: 1000, minFrames: 1, minGameAgeMs: 0 });
  try {
    const { win, boot, game } = harness;
    const startNow = boot.now();
    assert.equal(startNow, 1000, 'minFrames 1 readiness leaves boot.now at the seed (last presented frame)');
    assert.equal(pageNow(win), startNow);
    assert.equal(typeof win.__airSamplePumpFrozen, 'function');
    assert.equal(typeof win.__airSamplePauseFrozen, 'function');
    assert.equal(typeof win.__airSampleResumeFrozen, 'function');
    assert.equal(typeof win.__airSamplePresentFrozen, 'function');

    const pause = win.__airSamplePauseFrozen();
    assert.equal(pause.ok, true);
    assert.equal(pause.paused, true);
    const pausedState = win.__airSampleFrozenState();
    assert.equal(pausedState.paused, true);
    assert.equal(pausedState.driver.pending, 0, 'host rAF registration cancelled while paused');

    const ticksBefore = game.ticks.length;
    const pump = await win.__airSamplePumpFrozen(900, {});
    assert.equal(pump.ok, true);
    assert.equal(pump.pumpedMs, 900);
    assert.equal(pump.pumpedFrames, 57, '900ms = 56 x 16 + 4 -> 57 chunks');
    assert.equal(pump.yields, 4, 'GAME_AGE_PUMP_BATCH=12 yields at frames 12/24/36/48');
    assert.equal(pump.virtualNowMs, startNow + 900, 'exact 900ms virtual advance');
    assert.equal(pageNow(win), startNow + 900);
    assert.equal(boot.now(), startNow + 900);

    const pumpedTicks = game.ticks.slice(ticksBefore);
    assert.equal(pumpedTicks.length, 57, 'one game rAF callback per 16ms/remainder chunk');
    assert.equal(pumpedTicks[0].ts, startNow + 16);
    assert.equal(pumpedTicks[0].perfNow, startNow + 16);
    assert.equal(pumpedTicks[0].dt, 16, 'first pump step delivers a 16ms dt from the seed frame (not 32ms)');
    assert.equal(pumpedTicks[56].ts, startNow + 900);
    assert.equal(pumpedTicks[56].ts - pumpedTicks[55].ts, 4, 'final 4ms remainder chunk');
    assert.equal(pumpedTicks[56].dt, 4);
    for (let i = 1; i < 56; i += 1) {
      assert.equal(pumpedTicks[i].ts - pumpedTicks[i - 1].ts, 16, `16ms chunk at ${i}`);
    }

    // Zero-length pump is a no-op returning the current instant.
    const zero = await win.__airSamplePumpFrozen(0, {});
    assert.equal(zero.ok, true);
    assert.equal(zero.pumpedFrames, 0);
    assert.equal(zero.virtualNowMs, startNow + 900);

    // Present renders at the reached instant, draining the pending game rAF
    // registration once at the unchanged timestamp (original final
    // __advanceVirtual(0) flush equivalent).
    const beforePresent = game.ticks.length;
    const present = win.__airSamplePresentFrozen();
    assert.equal(present.ok, true);
    assert.equal(present.virtualNowMs, startNow + 900);
    assert.equal(present.rendered, true);
    const afterPresent = game.ticks.slice(beforePresent);
    assert.equal(afterPresent.length, 1);
    assert.equal(afterPresent[0].ts, startNow + 900, 'zero-delta present tick at the target instant');
    assert.equal(pageNow(win), startNow + 900, 'present does not move the clock');

    // Pump while paused never drifts with wall sleep (macrotask yields are safe).
    await new Promise((resolve) => { setTimeout(resolve, 30); });
    assert.equal(pageNow(win), startNow + 900, 'paused loop did not host-tick during wall time');

    // M1485 P1-2 defensive re-pause: if the boot loop is somehow running while
    // the paused flag is still set, calling pause again must actually stop it
    // again (not return a stale already-paused result).
    const rogueStart = boot.start();
    if (rogueStart && typeof rogueStart.then === 'function') await rogueStart.catch(() => {});
    assert.equal(boot.started, true, 'boot loop restarted for the defensive re-pause probe');
    assert.ok(win.__airSampleFrozenState().driver.pending >= 1, 'host rAF registration live after rogue start');
    const repause = win.__airSamplePauseFrozen();
    assert.equal(repause.ok, true);
    assert.equal(repause.stopped, true, 're-pause actually stops the running loop');
    assert.equal(repause.alreadyPaused, false);
    assert.equal(boot.started, false);
    assert.equal(win.__airSampleFrozenState().driver.pending, 0, 're-pause cancels the pending host rAF');
    assert.equal(pageNow(win), startNow + 900, 're-pause does not move the virtual clock');

    const resume = win.__airSampleResumeFrozen();
    assert.equal(resume.ok, true);
    assert.equal(resume.paused, false);
    assert.equal(win.__airSampleFrozenState().paused, false);
    boot.dispose();
  } catch (err) {
    harness.boot.dispose();
    throw err;
  }
});

// ---------------------------------------------------------------------------
// 3. Scenario 1: world transitions at click, post-click virtual pump (crossy)
// ---------------------------------------------------------------------------

test('m1485 P1-1 scenario (default config, no minFrames passed): click @ exact seed 1000, wait 900 -> 1900, post 2000 -> 3900, first post-click rAF 1016 dt 16', async () => {
  const brickSteps = [
    { type: 'click', selector: '#play' },
    { type: 'wait', ms: 900 },
  ];
  // DEFAULT capture path: buildAirArmOptions supplies minFrames=1 for frozen
  // step-bearing cells when the caller passes no minFrames.
  const armOpts = buildAirArmOptions({
    gameId: 'brick-breaker',
    frozenClockMs: 1000,
    advanceMs: 2000,
    virtualStepMs: 16,
    steps: brickSteps,
  });
  assert.equal(armOpts.minFrames, 1, 'frozen step-bearing cells default minFrames to 1');
  assert.equal(armOpts.minGameAgeMs, 0);
  assert.equal(armOpts.postStepsVirtualTarget, 3900);
  const runnerUrl = buildRunnerUrl('http://127.0.0.1:9', { ...armOpts, gameId: 'brick-breaker' });
  assert.ok(runnerUrl.includes('min-frames=1'), runnerUrl);
  assert.ok(runnerUrl.includes('pause-frozen-on-ready=1'), 'M1485 R3: step-bearing frozen URL pauses loop at readiness');
  assert.equal(runnerUrl.includes('min-game-age-ms'), false, 'preStepsMinGameAgeMs 0 stays implicit');
  const harness = await bootFrozenHarness({
    seed: 1000,
    minFrames: armOpts.minFrames,
    minGameAgeMs: armOpts.minGameAgeMs,
    search: new URL(runnerUrl).search,
  });
  try {
    const { win, boot, game } = harness;
    const startNow = boot.now();
    assert.equal(startNow, 1000, 'minFrames=1 readiness leaves the clock at the seed (last presented frame)');
    assert.equal(pageNow(win), 1000);
    assert.equal(harness.sample.pauseFrozenOnReady, true, 'query flag resolved into the sample');
    assert.equal(harness.sample.frozenPausedOnReady, true, 'frozen loop actually stopped at readiness');
    assert.equal(boot.started, false, 'boot loop already stopped at readiness (before sample.ready)');
    assert.equal(win.__airSampleFrozenState().driver.pending, 0, 'pending host rAF cancelled at readiness');
    assert.equal(win.__airSampleFrozenState().paused, true);
    const idempotentPause = win.__airSamplePauseFrozen();
    assert.deepEqual(idempotentPause, { ok: true, paused: true, alreadyPaused: true }, 'pause hook is idempotent after readiness pause');
    assert.equal(boot.started, false);
    assert.equal(win.__airSampleFrozenState().driver.pending, 0);
    assert.equal(harness.sample.gameAgeMs, 0, 'no virtual pre-roll beyond the seed frame');
    assert.equal(harness.sample.frameCount, 1, 'exactly the seed frame rendered before steps');
    const clickEvents = [];
    let hookedWindow = null;
    // Click transition: world flips to playing and a 500ms virtual timer is
    // armed at the click instant (via the virtual window's timer service).
    const onClick = (ev) => {
      const at = pageNow(win);
      clickEvents.push({ type: ev.type, now: at });
      game.world = 'playing';
      if (!hookedWindow) {
        // boot.window is the virtual window whose setTimeout lives on the
        // frozen virtual timeline (pumped by frameQueue drains).
        hookedWindow = boot.window;
      }
      hookedWindow.setTimeout(() => {
        game.timers.push({ kind: 'click+500', firedAt: hookedWindow.performance.now(), world: game.world });
      }, 500);
    };
    const steps = sanitizeSteps(brickSteps);
    const plan = planFrozenStepsTimeline({ seedMs: 1000, advanceMs: 2000, steps, virtualStepMs: 16 });
    assert.deepEqual(plan, {
      preStepsTargetVirtualMs: 1000,
      postStepsTargetVirtualMs: 3900,
      expectedTotalVirtualMs: 3900,
      perStepPumpsMs: [0, 900],
    });
    assert.equal(armOpts.virtualTimeline.preStepsTargetVirtualMs, 1000);
    assert.equal(startNow, plan.preStepsTargetVirtualMs, 'runtime start instant equals planner preStepsTargetVirtualMs');
    const t0 = game.ticks.length;
    const preClickTicks = game.ticks.slice();
    const { out, sleeps } = await runFrozenSteps(harness, brickSteps, {
      enabled: true,
      seedMs: 1000,
      postStepsVirtualTarget: plan.postStepsTargetVirtualMs,
      expectedTotalVirtualMs: plan.expectedTotalVirtualMs,
      preStepsMinGameAgeMs: 0,
      perStepPumpsMs: plan.perStepPumpsMs,
    }, onClick);

    assert.equal(out.stepsPass, true, JSON.stringify(out.steps));
    assert.deepEqual(sleeps, [], 'wait step must pump the frozen clock, never wall-sleep');
    assert.equal(clickEvents.length, 1);
    assert.equal(clickEvents[0].type, 'pointerup');
    assert.equal(clickEvents[0].now, 1000, 'default config click runs at EXACT seed 1000 (offset 0ms vs original)');
    assert.equal(clickEvents[0].now, startNow);

    // Before the click only the single seed frame ran (world = menu, ts 1000).
    assert.equal(preClickTicks.length, 1, 'exactly one seed frame pre-click (like original zero + AIR ready frame)');
    assert.equal(preClickTicks[0].ts, 1000);
    assert.equal(preClickTicks[0].dt, null, 'first game rAF callback has no previous timestamp');
    assert.equal(preClickTicks[0].world, 'menu');

    // After the click the full post-click virtual budget ran:
    // wait 900 = 56x16 + 4 -> 1900; post target 3900 - 1900 = 2000 = 125 x 16
    // chunks -> 3900; plus presenting renders at 1900 and 3900 (zero-dt).
    const postClickTicks = game.ticks.slice(t0);
    assert.ok(postClickTicks.length > 0, 'post-click rAF callbacks actually ran');
    assert.ok(postClickTicks.every((t) => t.world === 'playing'), 'every post-click frame sees the transitioned world');
    assert.ok(postClickTicks.every((t) => t.ts >= startNow && t.ts <= 3900));
    assert.equal(postClickTicks[0].ts, 1016, 'first post-click frame at click + 16ms (seed 1000 -> 1016)');
    assert.equal(postClickTicks[0].perfNow, 1016);
    assert.equal(postClickTicks[0].dt, 16, 'first post-click game dt is 16ms (not 32ms)');
    assert.equal(postClickTicks[postClickTicks.length - 1].ts, 3900, 'last post-click frame at the exact final horizon');
    // 57 wait chunks + 125 post chunks + 2 zero-delta presents (after wait, final).
    assert.equal(postClickTicks.length, 57 + 125 + 2);
    assert.equal(postClickTicks[56].ts, 1900);
    assert.equal(postClickTicks[56].dt, 4, 'wait final remainder chunk is 4ms');
    assert.equal(postClickTicks[57].ts, 1900, 'wait-step present tick is zero-delta');
    assert.equal(postClickTicks[58].ts, 1916);
    assert.equal(postClickTicks[58].dt, 16);
    const uniqueTs = [...new Set(postClickTicks.map((t) => t.ts))];
    // Unique pump instants: 56 full 16ms wait chunks (1016..1896), the 4ms
    // remainder at 1900, then 125 post chunks 16ms apart (1916..3900).
    const expectedUnique = [
      ...Array.from({ length: 56 }, (_, i) => startNow + 16 * (i + 1)), // 1016..1896
      1900,
      ...Array.from({ length: 125 }, (_, i) => 1900 + 16 * (i + 1)), // 1916..3900
    ];
    assert.deepEqual(uniqueTs, expectedUnique, 'virtual rAF timestamps match the exact original chunk timeline relative to click');
    assert.equal(uniqueTs.length, 56 + 1 + 125);
    // Virtual timer armed at click for +500ms: fires at the first pump step
    // boundary >= deadline (click 1000 + 500 = 1500 -> next chunk 1512;
    // 1000+31*16=1496 < 1500, so click + 512).
    assert.equal(game.timers.length, 1);
    assert.equal(game.timers[0].world, 'playing');
    assert.equal(game.timers[0].firedAt, startNow + 512);
    assert.equal(game.timers[0].firedAt, 1512);
    assert.ok(game.timers[0].firedAt >= startNow + 500 && game.timers[0].firedAt < startNow + 500 + 16);

    // Resume timeline evidence: loop paused through the run, exact final.
    const vt = out.virtualTimeline;
    assert.equal(vt.enabled, true);
    assert.equal(vt.loopPaused, true);
    assert.equal(vt.startVirtualMs, 1000);
    assert.equal(vt.startVirtualMs, plan.preStepsTargetVirtualMs, 'reported startVirtualMs equals planner preStepsTarget');
    assert.equal(vt.preStepsTargetVirtualMs, plan.preStepsTargetVirtualMs, 'reported preStepsTarget matches planner target');
    assert.equal(vt.preStepsTargetVirtualMs, 1000);
    assert.equal(vt.preStepsTargetVirtualMs, vt.startVirtualMs, 'planner preStepsTarget === runtime startVirtualMs');
    assert.equal(vt.afterStepsVirtualMs, 1900);
    assert.equal(vt.postStepsPumpedMs, 2000, 'post pump equals original advanceMs (no readiness-offset loss)');
    assert.equal(vt.finalVirtualMs, 3900);
    assert.equal(vt.overshootMs, 0);
    assert.equal(vt.withinOneFrame, true);
    assert.deepEqual(vt.appliedStepPumpsMs, [0, 900]);
    assert.equal(vt.present.ok, true);
    assert.equal(vt.present.virtualNowMs, 3900);
    assert.equal(win.__airSampleFrozenState().paused, true, 'loop stays paused for the final screenshot');
    assert.equal(win.__airSampleFrozenState().driver.pending, 0, 'no host rAF registration pending during steps/screenshot');
    assert.equal(boot.started, false, 'boot loop stays stopped');
    assert.equal(pageNow(win), 3900);
  } finally {
    harness.boot.dispose();
  }
});

test('m1485 R3: host rAF frames drained after readiness (k=1 / 3 / 6) cannot drift the frozen clock; click stays at exact seed 1000', async () => {
  const brickSteps = [
    { type: 'click', selector: '#btn' },
    { type: 'wait', ms: 900 },
  ];
  const armOpts = buildAirArmOptions({
    gameId: 'brick-breaker',
    frozenClockMs: 1000,
    advanceMs: 2000,
    virtualStepMs: 16,
    steps: brickSteps,
  });
  assert.equal(armOpts.minFrames, 1);
  assert.equal(armOpts.minGameAgeMs, 0);
  const runnerUrl = buildRunnerUrl('http://127.0.0.1:9', { ...armOpts, gameId: 'brick-breaker' });
  assert.ok(runnerUrl.includes('pause-frozen-on-ready=1'));
  const plan = planFrozenStepsTimeline({ seedMs: 1000, advanceMs: 2000, steps: sanitizeSteps(brickSteps), virtualStepMs: 16 });
  for (const k of [1, 3, 6]) {
    const harness = await bootFrozenHarness({
      seed: 1000,
      minFrames: armOpts.minFrames,
      minGameAgeMs: armOpts.minGameAgeMs,
      search: new URL(runnerUrl).search,
    });
    try {
      const { win, boot, game } = harness;
      assert.equal(pageNow(win), 1000, `k=${k}: frozen clock at seed after readiness`);
      assert.equal(boot.started, false, `k=${k}: boot loop stopped at readiness`);
      assert.equal(win.__airSampleFrozenState().driver.pending, 0, `k=${k}: zero pending host rAF at readiness`);
      const ticksAtReady = game.ticks.length;
      for (let i = 0; i < k; i += 1) {
        const fired = harness.drainRaf(5000 + i * 16);
        await new Promise((resolve) => { setTimeout(resolve, 0); });
        assert.equal(fired, 0, `k=${k}: simulated host rAF drain ${i} fired no callback`);
      }
      assert.equal(pageNow(win), 1000, `k=${k}: draining ${k} host rAF frames does not move the clock`);
      assert.equal(boot.now(), 1000, `k=${k}: boot.now stays at seed after host drains`);
      assert.equal(game.ticks.length, ticksAtReady, `k=${k}: no game frame ran from simulated host drains`);

      const clickEvents = [];
      const onClick = (ev) => {
        clickEvents.push({ type: ev.type, now: pageNow(win) });
        game.world = 'playing';
      };
      const t0 = game.ticks.length;
      const { out, sleeps } = await runFrozenSteps(harness, brickSteps, {
        enabled: true,
        seedMs: 1000,
        postStepsVirtualTarget: plan.postStepsTargetVirtualMs,
        expectedTotalVirtualMs: plan.expectedTotalVirtualMs,
        preStepsMinGameAgeMs: 0,
        perStepPumpsMs: plan.perStepPumpsMs,
      }, onClick);
      assert.equal(out.stepsPass, true, `k=${k}: ${JSON.stringify(out.steps)}`);
      assert.deepEqual(sleeps, []);
      assert.equal(clickEvents.length, 1);
      assert.equal(clickEvents[0].now, 1000, `k=${k}: click lands at exact seed 1000 (offset 0)`);
      const postClickTicks = game.ticks.slice(t0);
      assert.equal(postClickTicks[0].ts, 1016, `k=${k}: first post-click rAF at 1016`);
      assert.equal(postClickTicks[0].dt, 16, `k=${k}: first post-click dt is 16ms`);
      const vt = out.virtualTimeline;
      assert.equal(vt.startVirtualMs, 1000, `k=${k}: startVirtualMs 1000`);
      assert.equal(vt.startVirtualMs, plan.preStepsTargetVirtualMs, `k=${k}: startVirtualMs === planner preStepsTargetVirtualMs`);
      assert.equal(vt.preStepsTargetVirtualMs, plan.preStepsTargetVirtualMs);
      assert.equal(vt.afterStepsVirtualMs, 1900, `k=${k}: afterStepsVirtualMs 1900`);
      assert.equal(vt.postStepsPumpedMs, 2000, `k=${k}: postStepsPumpedMs 2000`);
      assert.equal(vt.finalVirtualMs, 3900, `k=${k}: final 3900`);
      assert.equal(vt.overshootMs, 0, `k=${k}: overshoot 0`);
      assert.equal(pageNow(win), 3900);
      assert.equal(boot.started, false, `k=${k}: loop stays paused for screenshot`);
      assert.equal(win.__airSampleFrozenState().driver.pending, 0);
    } finally {
      harness.boot.dispose();
    }
  }
});

test('m1485 R3: resolvePauseFrozenOnReady option/query precedence and junk safety', () => {
  assert.equal(resolvePauseFrozenOnReady({ pauseFrozenOnReady: true }, { location: { search: '?pause-frozen-on-ready=0' } }), true);
  assert.equal(resolvePauseFrozenOnReady({ pauseFrozenOnReady: false }, { location: { search: '?pause-frozen-on-ready=1' } }), false);
  for (const v of ['1', 'true', 'on', 'yes', ' TRUE ']) {
    assert.equal(
      resolvePauseFrozenOnReady({}, { location: { search: `?pause-frozen-on-ready=${encodeURIComponent(v)}` } }),
      true,
      String(v),
    );
  }
  for (const v of ['0', 'false', 'off', 'no', '', 'banana']) {
    assert.equal(
      resolvePauseFrozenOnReady({}, { location: { search: `?pause-frozen-on-ready=${encodeURIComponent(v)}` } }),
      false,
      String(v),
    );
  }
  assert.equal(resolvePauseFrozenOnReady({}, {}), false);
  assert.equal(resolvePauseFrozenOnReady({}, null), false);
  assert.equal(resolvePauseFrozenOnReady(null, null), false);
  assert.equal(resolvePauseFrozenOnReady({}, { location: { get search() { throw new Error('boom'); } } }), false);
  assert.equal(resolvePauseFrozenOnReady(null, { location: { search: '?pause-frozen-on-ready=1' } }), true);
  // Unrelated query values do not enable the flag.
  assert.equal(resolvePauseFrozenOnReady({}, { location: { search: '?min-frames=1&frozen-clock=1000' } }), false);
});

test('m1485 R3: zero-step legacy frozen run keeps no pause-frozen-on-ready flag and a live loop after readiness', async () => {
  const zeroOpts = buildAirArmOptions({
    gameId: 'flippy-knife',
    frozenClockMs: 1000,
    advanceMs: 2000,
    virtualStepMs: 16,
    steps: [],
  });
  assert.equal('minFrames' in zeroOpts, false, 'zero-step cells keep legacy minFrames');
  assert.equal(zeroOpts.minGameAgeMs, 2000);
  assert.equal(zeroOpts.postStepsVirtualTarget, 3000);
  const zeroUrl = buildRunnerUrl('http://127.0.0.1:9', {
    ...zeroOpts,
    gameId: 'flippy-knife',
    minGameAgeMs: 2000,
  });
  assert.equal(zeroUrl.includes('pause-frozen-on-ready'), false, 'zero-step legacy URL must not pause at readiness');
  assert.ok(zeroUrl.includes('min-frames=3'), zeroUrl);
  assert.ok(zeroUrl.includes('min-game-age-ms=2000'), zeroUrl);
  const harness = await bootFrozenHarness({
    seed: 1000,
    minFrames: 3,
    minGameAgeMs: 2000,
    search: new URL(zeroUrl).search,
  });
  try {
    const { win, boot } = harness;
    assert.equal(boot.now(), 3000, 'zero-step readiness pumps to seed + advanceMs');
    assert.equal(harness.sample.gameAgeMs, 2000);
    assert.equal(harness.sample.pauseFrozenOnReady, false);
    assert.equal(harness.sample.frozenPausedOnReady, false);
    assert.equal(boot.started, true, 'legacy zero-step frozen loop stays live after ready');
    assert.equal(win.__airSampleFrozenState().paused, false);
    assert.ok(win.__airSampleFrozenState().driver.pending >= 1, 'legacy host rAF keeps running');
    // A further host rAF drain advances the legacy loop as before (unchanged behavior).
    const fired = harness.drainRaf(9000);
    assert.ok(fired >= 1);
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    assert.equal(pageNow(win), 3016, 'legacy live loop still advances 16ms per host frame');
  } finally {
    harness.boot.dispose();
  }
});

test('m1485 P1-1 legacy explicit minFrames=3: three seed-lattice frames pre-roll (click 1032), first post-click dt still 16, wait -> 1932, post 1968 -> 3900 exact', async () => {
  const harness = await bootFrozenHarness({ seed: 1000, minFrames: 3, minGameAgeMs: 0 });
  try {
    const { win, boot, game } = harness;
    assert.equal(boot.now(), 1032, 'three seed-lattice frames leave the clock at the last presented 1032 (no next-tick scrub)');
    assert.equal(pageNow(win), 1032);
    assert.equal(harness.sample.gameAgeMs, 32, 'three frames (1000/1016/1032) -> age 32, not 48');
    assert.equal(harness.sample.frameCount >= 3, true);
    assert.deepEqual(
      game.ticks.slice(0, 3).map((t) => [t.ts, t.dt]),
      [[1000, null], [1016, 16], [1032, 16]],
      'explicit minFrames=3 keeps three readiness frames with exact 16ms lattice deltas',
    );
    const clickEvents = [];
    const onClick = (ev) => {
      clickEvents.push({ type: ev.type, now: pageNow(win) });
      game.world = 'playing';
    };
    const rawSteps = [{ type: 'click', selector: '#play' }, { type: 'wait', ms: 900 }];
    const plan = planFrozenStepsTimeline({ seedMs: 1000, advanceMs: 2000, steps: sanitizeSteps(rawSteps), virtualStepMs: 16 });
    const startNow = boot.now();
    const t0 = game.ticks.length;
    const { out, sleeps } = await runFrozenSteps(harness, rawSteps, {
      enabled: true,
      seedMs: 1000,
      postStepsVirtualTarget: plan.postStepsTargetVirtualMs,
      expectedTotalVirtualMs: plan.expectedTotalVirtualMs,
      preStepsMinGameAgeMs: 0,
      perStepPumpsMs: plan.perStepPumpsMs,
    }, onClick);
    assert.equal(out.stepsPass, true, JSON.stringify(out.steps));
    assert.deepEqual(sleeps, []);
    assert.equal(clickEvents[0].now, 1032, 'explicit legacy minFrames=3 pre-roll click offset is seed + 32ms (documented)');
    const postClickTicks = game.ticks.slice(t0);
    assert.equal(postClickTicks[0].ts, 1048, 'first post-click frame at click + 16ms');
    assert.equal(postClickTicks[0].dt, 16, 'first post-click dt stays 16ms even with explicit minFrames=3');
    const vt = out.virtualTimeline;
    assert.equal(vt.startVirtualMs, 1032);
    assert.equal(vt.afterStepsVirtualMs, 1932);
    assert.equal(vt.postStepsPumpedMs, 1968);
    assert.equal(vt.finalVirtualMs, 3900);
    assert.equal(vt.overshootMs, 0);
  } finally {
    harness.boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// 4. Scenario 2/3: wait 900 remainder + post-target 1234 horizon exactness
// ---------------------------------------------------------------------------

test('m1485 scenario: wait 900 + post target 3134 (advance 1234) lands exactly on target with 0ms error', async () => {
  const harness = await bootFrozenHarness({ seed: 1000, minFrames: 1, minGameAgeMs: 0 });
  try {
    const { win, boot, game } = harness;
    const startNow = boot.now();
    assert.equal(startNow, 1000);
    const steps = sanitizeSteps([{ type: 'wait', ms: 900 }]);
    const plan = planFrozenStepsTimeline({ seedMs: 1000, advanceMs: 1234, steps, virtualStepMs: 16 });
    assert.equal(plan.preStepsTargetVirtualMs, 1000);
    assert.equal(startNow, plan.preStepsTargetVirtualMs);
    assert.equal(plan.postStepsTargetVirtualMs, 1000 + 900 + 1234);
    assert.equal(plan.expectedTotalVirtualMs, 3134);
    const t0 = game.ticks.length;
    const { out, sleeps } = await runFrozenSteps(harness, [{ type: 'wait', ms: 900 }], {
      enabled: true,
      seedMs: 1000,
      postStepsVirtualTarget: plan.postStepsTargetVirtualMs,
      expectedTotalVirtualMs: plan.expectedTotalVirtualMs,
      preStepsMinGameAgeMs: 0,
      perStepPumpsMs: plan.perStepPumpsMs,
    });
    assert.equal(out.stepsPass, true, JSON.stringify(out.steps));
    assert.deepEqual(sleeps, []);
    const vt = out.virtualTimeline;
    assert.equal(vt.startVirtualMs, 1000);
    assert.equal(vt.afterStepsVirtualMs, 1900);
    // Post delta: 3134 - 1900 = 1234 = 77 x 16 + 2 (exact final remainder).
    assert.equal(vt.postStepsPumpedMs, 1234);
    assert.equal(frozenVirtualPumpDeltas(1234, 16).length, 78);
    assert.equal(frozenVirtualPumpDeltas(1234, 16)[77], 2);
    assert.equal(vt.finalVirtualMs, 3134, 'final virtual horizon exact');
    assert.equal(vt.overshootMs, 0, '0ms overshoot beyond the target');
    assert.equal(vt.withinOneFrame, true);
    assert.equal(pageNow(win), 3134);
    // Tick timeline: 57 wait chunks -> zero-dt wait present at 1900 -> 78 post
    // chunks (77 x 16 + final 2ms remainder at 3134) -> zero-dt final present.
    const ticks = game.ticks.slice(t0);
    assert.equal(ticks.length, 57 + 1 + 78 + 1);
    assert.equal(ticks[56].ts, 1900);
    assert.equal(ticks[56].dt, 4, 'wait final chunk is the 4ms remainder');
    assert.equal(ticks[57].ts, 1900, 'wait-step present tick is zero-delta at 1900');
    assert.equal(ticks[58].ts, 1916);
    assert.equal(ticks[ticks.length - 2].ts, 3134, 'last pumped tick sits on the exact target');
    assert.equal(ticks[ticks.length - 1].ts, 3134, 'final present tick is zero-delta at target');
    assert.equal(ticks[ticks.length - 2].ts - ticks[ticks.length - 3].ts, 2, 'post-pump final remainder 2ms');
  } finally {
    harness.boot.dispose();
  }
});

test('m1485 scenario: wait 2000 then click then wait 1200 (random-dice order) pumps wait before click and lands 6200', async () => {
  const harness = await bootFrozenHarness({ seed: 1000, minFrames: 1, minGameAgeMs: 0 });
  try {
    const { win, boot, game } = harness;
    const startNow = boot.now();
    const clickAt = [];
    const onClick = () => {
      clickAt.push(pageNow(win));
      game.world = 'difficulty';
      game.clicks.push({ now: pageNow(win) });
    };
    const rawSteps = [
      { type: 'wait', ms: 2000 },
      { type: 'click', selector: '.screen.menu button.primary.big' },
      { type: 'wait', ms: 1200 },
    ];
    const plan = planFrozenStepsTimeline({ seedMs: 1000, advanceMs: 2000, steps: sanitizeSteps(rawSteps), virtualStepMs: 16 });
    const { out, sleeps } = await runFrozenSteps(harness, rawSteps, {
      enabled: true,
      seedMs: 1000,
      postStepsVirtualTarget: plan.postStepsTargetVirtualMs,
      expectedTotalVirtualMs: plan.expectedTotalVirtualMs,
      preStepsMinGameAgeMs: 0,
      perStepPumpsMs: plan.perStepPumpsMs,
    }, onClick);
    assert.equal(out.stepsPass, true, JSON.stringify(out.steps));
    assert.deepEqual(sleeps, []);
    assert.equal(clickAt.length, 1);
    assert.equal(startNow, 1000);
    assert.equal(clickAt[0], 3000, 'click happens after the first wait pump at the exact original instant (seed + 2000)');
    assert.equal(clickAt[0], startNow + 2000);
    const vt = out.virtualTimeline;
    assert.equal(vt.startVirtualMs, 1000);
    assert.equal(vt.afterStepsVirtualMs, 4200);
    assert.equal(vt.postStepsPumpedMs, 2000, 'post pump equals original advanceMs (6200 - 4200)');
    assert.equal(vt.finalVirtualMs, 6200);
    assert.equal(vt.overshootMs, 0);
    assert.deepEqual(vt.appliedStepPumpsMs, [2000, 0, 1200]);
    // Frames before click: wait 2000 chunks + present; after click: wait 1200
    // chunks + post chunks + presents, all seeing world 'difficulty'.
    const postClickTicks = game.ticks.filter((t) => t.ts > clickAt[0]);
    assert.ok(postClickTicks.length > 0);
    assert.ok(postClickTicks.every((t) => t.world === 'difficulty'));
    const preClickTicks = game.ticks.filter((t) => t.ts <= clickAt[0]);
    assert.ok(preClickTicks.some((t) => t.world === 'menu'));
  } finally {
    harness.boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// 5. Scenario 4/5: zero-step identity, advance step no double-pump
// ---------------------------------------------------------------------------

test('m1485 scenario: zero-step cells keep preSteps == final identity; no frozen pause/post pump occurs', async () => {
  const harness = await bootFrozenHarness({ seed: 1000, minFrames: 1, minGameAgeMs: 0 });
  try {
    const { win, boot } = harness;
    const plan = planFrozenStepsTimeline({ seedMs: 1000, advanceMs: 2000, steps: [], virtualStepMs: 16 });
    assert.equal(plan.preStepsTargetVirtualMs, plan.postStepsTargetVirtualMs);
    assert.equal(plan.preStepsTargetVirtualMs, 3000);
    const nowBefore = pageNow(win);
    const out = await executeRunnerSteps({
      cdp: createPageCdp({ win }),
      sessionId: 's-zero',
      width: 1000,
      height: 900,
      outDir: null,
      sleep: async () => {},
      frozenPump: {
        enabled: true,
        seedMs: 1000,
        postStepsVirtualTarget: plan.postStepsTargetVirtualMs,
        expectedTotalVirtualMs: plan.expectedTotalVirtualMs,
        preStepsMinGameAgeMs: 2000,
        perStepPumpsMs: plan.perStepPumpsMs,
      },
    }, sanitizeSteps([]), Date.now());
    assert.equal(out.stepsPass, true);
    assert.equal(out.steps.length, 0);
    assert.equal(out.virtualTimeline, undefined, 'no frozen pause/pump machinery for zero-step runs');
    assert.equal(win.__airSampleFrozenState().paused, false, 'host loop untouched for zero-step runs');
    assert.equal(pageNow(win), nowBefore, 'zero-step run never advances past readiness');
    assert.equal(boot.now(), nowBefore);
  } finally {
    harness.boot.dispose();
  }
});

test('m1485 P1-2 scenario: advance step + wait keeps the host loop stopped (boot.started false, zero pending host rAF) and cannot drift after the pump', async () => {
  const harness = await bootFrozenHarness({ seed: 1000, minFrames: 1, minGameAgeMs: 0 });
  try {
    const { win, boot, game } = harness;
    const startNow = boot.now();
    assert.equal(startNow, 1000);
    const rawSteps = [
      { type: 'advance', ms: 900, frameMs: 16 },
      { type: 'wait', ms: 900 },
    ];
    const plan = planFrozenStepsTimeline({ seedMs: 1000, advanceMs: 2000, steps: sanitizeSteps(rawSteps), virtualStepMs: 16 });
    assert.deepEqual(plan.perStepPumpsMs, [900, 900]);
    assert.equal(plan.expectedTotalVirtualMs, 1000 + 1800 + 2000);
    assert.equal(plan.expectedTotalVirtualMs, 4800);
    const t0 = game.ticks.length;
    const { out, sleeps } = await runFrozenSteps(harness, rawSteps, {
      enabled: true,
      seedMs: 1000,
      postStepsVirtualTarget: plan.postStepsTargetVirtualMs,
      expectedTotalVirtualMs: plan.expectedTotalVirtualMs,
      preStepsMinGameAgeMs: 0,
      perStepPumpsMs: plan.perStepPumpsMs,
    });
    assert.equal(out.stepsPass, true, JSON.stringify(out.steps));
    assert.deepEqual(sleeps, []);
    assert.equal(out.steps[0].type, 'advance');
    assert.equal(out.steps[0].framesRun, 57, 'advance ms 900 at 16ms/frame = 57 frames (last shortened to 4ms)');
    assert.equal(out.steps[0].simNowMs, 1900, 'advance step exact virtual total (seed 1000 + 900, no 912 overshoot)');
    assert.equal(out.steps[0].untilMet, false);
    assert.equal(out.steps[0].loopPaused, false, 'advance step did not pause a running loop (already stopped by frozen steps)');
    assert.equal(out.steps[0].loopRestarted, false, 'advance step did not restart the frozen-paused host loop');
    assert.equal(out.steps[0].loopWasStarted, false, 'advance step saw the loop already stopped');
    const vt = out.virtualTimeline;
    // Advance took 1000 -> 1900; wait 900 -> 2800; post target 4800 -> delta
    // 2000 = 125 x 16 (NOT 4800 - advance again: no double-pump).
    assert.equal(vt.startVirtualMs, 1000);
    assert.equal(vt.afterStepsVirtualMs, 2800);
    assert.equal(vt.afterStepsVirtualMs, startNow + 1800);
    assert.equal(vt.postStepsPumpedMs, 2000);
    assert.equal(vt.finalVirtualMs, 4800, 'final virtual horizon exact, advance pump counted once');
    assert.equal(vt.overshootMs, 0);
    assert.notEqual(vt.finalVirtualMs, 4800 + 900, 'advance step was not double-pumped');
    assert.deepEqual(vt.appliedStepPumpsMs, [900, 900]);
    const ticks = game.ticks.slice(t0);
    assert.equal(ticks[ticks.length - 1].ts, 4800);
    assert.equal(pageNow(win), 4800);

    // P1-2 invariants: the host loop must actually be stopped (not just a
    // stale paused boolean) with zero pending host rAF registrations, and
    // firing/draining host callbacks must not move the virtual clock or
    // invoke any game frame outside the pump.
    assert.equal(boot.started, false, 'boot loop is actually stopped after executeRunnerSteps');
    assert.equal(win.__airSampleFrozenState().paused, true);
    assert.equal(win.__airSampleFrozenState().driver.pending, 0, 'zero pending host rAF registrations');
    const ticksAfterRun = game.ticks.length;
    harness.drainRaf(99991);
    harness.drainRaf(99992);
    harness.fakeHost.drainFrames(77777);
    await new Promise((resolve) => { setTimeout(resolve, 25); });
    assert.equal(pageNow(win), 4800, 'pageNow does not drift after the run');
    assert.equal(game.ticks.length, ticksAfterRun, 'no host-driven or extra game frame ran outside the pump');
    assert.equal(boot.started, false);
    assert.equal(win.__airSampleFrozenState().driver.pending, 0);
  } finally {
    harness.boot.dispose();
  }
});

test('m1485 P1-2: non-paused (live) advance step still restores the host loop it stopped (wasStarted=true)', async () => {
  const harness = await bootFrozenHarness({ seed: 1000, minFrames: 1, minGameAgeMs: 0 });
  try {
    const { win, boot } = harness;
    assert.equal(boot.started, true, 'ready boot loop is running before a non-frozen advance step');
    const startNow = boot.now();
    const out = await executeRunnerSteps({
      cdp: createPageCdp({ win }),
      sessionId: 's-live-advance',
      width: 1000,
      height: 900,
      outDir: null,
      sleep: async () => {},
      // No frozenPump: frozenStepsActive is false, loop is NOT pre-paused.
    }, sanitizeSteps([{ type: 'advance', frames: 5, frameMs: 16 }]), Date.now());
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    assert.equal(out.stepsPass, true, JSON.stringify(out.steps));
    assert.equal(out.steps[0].type, 'advance');
    assert.equal(out.steps[0].framesRun, 5);
    assert.equal(out.steps[0].simNowMs, startNow + 80);
    assert.equal(out.steps[0].loopPaused, true);
    assert.equal(out.steps[0].loopRestarted, true);
    assert.equal(out.steps[0].loopWasStarted, true, 'advance step recorded that it stopped a running loop');
    assert.equal(boot.started, true, 'advance step restarted the loop it stopped (wasStarted=true)');
    assert.equal(win.__airSampleFrozenState().paused, false);
    assert.ok(win.__airSampleFrozenState().driver.pending >= 1, 'host rAF registration live again after the restart');
  } finally {
    harness.boot.dispose();
  }
});

test('m1485 P1-1 run-sample defaults: resolveEffectiveMinFrames + buildRunnerUrl min-frames fallback for frozen step timelines', () => {
  const steps = sanitizeSteps([{ type: 'click', selector: '#play' }, { type: 'wait', ms: 900 }]);
  const stepTimeline = resolveFrozenTimelineOptions({ frozenClockMs: 1000, advanceMs: 2000 }, steps);
  const zeroTimeline = resolveFrozenTimelineOptions({ frozenClockMs: 1000, advanceMs: 2000 }, []);
  assert.equal(resolveEffectiveMinFrames({}, stepTimeline), 1);
  assert.equal(resolveEffectiveMinFrames({ minFrames: undefined }, stepTimeline), 1);
  assert.equal(resolveEffectiveMinFrames({ minFrames: null }, stepTimeline), 1);
  assert.equal(resolveEffectiveMinFrames({ minFrames: 3 }, stepTimeline), 3, 'explicit minFrames wins');
  assert.equal(resolveEffectiveMinFrames({ minFrames: 2 }, stepTimeline), 2);
  assert.equal(resolveEffectiveMinFrames({}, zeroTimeline), 3, 'zero-step timeline keeps legacy default 3');
  assert.equal(resolveEffectiveMinFrames({}, null), 3);
  assert.equal(resolveEffectiveMinFrames({ minFrames: 0 }, stepTimeline), 3, 'junk minFrames falls back to legacy default');
  const base = {
    gameId: 'brick-breaker',
    width: 1000,
    height: 900,
    frozenClockMs: 1000,
    advanceMs: 2000,
    virtualStepMs: 16,
  };
  const urlSteps = buildRunnerUrl('http://127.0.0.1:9', {
    ...base,
    steps: [{ type: 'click', selector: '#play' }, { type: 'wait', ms: 900 }],
  });
  assert.ok(urlSteps.includes('min-frames=1'), urlSteps);
  const urlZero = buildRunnerUrl('http://127.0.0.1:9', { ...base, steps: [] });
  assert.ok(urlZero.includes('min-frames=3'), urlZero);
  const urlExplicit = buildRunnerUrl('http://127.0.0.1:9', {
    ...base,
    minFrames: 3,
    steps: [{ type: 'click', selector: '#play' }, { type: 'wait', ms: 900 }],
  });
  assert.ok(urlExplicit.includes('min-frames=3'), urlExplicit);
});

test('m1485 P1-1 runSample default: frozen advanceMs + steps with no explicit minFrames builds runner URL min-frames=1', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1485-minframes-'));
  try {
    const gameDir = path.join(tmpDir, 'site');
    fs.mkdirSync(gameDir, { recursive: true });
    for (const [name, content] of Object.entries(makeGameDirFiles())) {
      fs.writeFileSync(path.join(gameDir, name), content, 'utf8');
    }
    const reportPath = path.join(tmpDir, 'out', 'report.json');
    const server = createFakeSampleServer({ gameDir });
    const slot = createFakeSlot();
    let seenUrl = null;
    let seenMinFrames = null;
    const result = await runSample({
      gameId: 'brick-breaker',
      gameDir,
      reportPath,
      ignoreBrowserLocks: true,
      existsSync: () => true,
      statSync: () => ({ isFile: () => true }),
      env: {},
      frozenClockMs: 1000,
      advanceMs: 2000,
      virtualStepMs: 16,
      steps: [{ type: 'click', selector: '#play' }, { type: 'wait', ms: 900 }],
    }, {
      startServerFn: async () => server,
      acquireBrowserSlot: async () => slot,
      captureFn: async (opts) => {
        seenUrl = opts.url;
        seenMinFrames = opts.minFrames;
        return {
          chromePath: 'C:/fake/chrome.exe',
          chromeVersion: 'Chrome/159.0',
          sample: makePassingSample(),
          probe: makePassingProbe(),
          screenshotBytes: makePassingScreenshotBytes(),
          consoleMessages: [],
          pageErrors: [],
          timedOut: false,
          steps: [],
          checkpoints: [],
        };
      },
    });
    assert.ok(seenUrl && seenUrl.includes('min-frames=1'), `runner URL must default min-frames=1 for frozen step-bearing runs: ${seenUrl}`);
    assert.ok(seenUrl.includes('pause-frozen-on-ready=1'), `runner URL must pause the frozen loop at readiness for step-bearing runs: ${seenUrl}`);
    assert.equal(seenUrl.includes('min-game-age-ms'), false, 'preStepsMinGameAgeMs 0 stays implicit (no min-game-age-ms param)');
    assert.equal(seenMinFrames, 1);
    assert.equal(result.report.runnerConfig.minFrames, 1);
    assert.equal(result.report.runnerConfig.postStepsVirtualTarget, 3900);
    assert.equal(result.report.runnerConfig.preStepsMinGameAgeMs, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('m1485 R3 end-to-end: captureSampleInChrome resumes the readiness-paused frozen loop in finally after the screenshot', async () => {
  const brickSteps = [{ type: 'click', selector: '#btn' }, { type: 'wait', ms: 900 }];
  const armOpts = buildAirArmOptions({
    gameId: 'brick-breaker',
    frozenClockMs: 1000,
    advanceMs: 2000,
    virtualStepMs: 16,
    steps: brickSteps,
  });
  const runnerUrl = buildRunnerUrl('http://127.0.0.1:9', { ...armOpts, gameId: 'brick-breaker' });
  assert.ok(runnerUrl.includes('pause-frozen-on-ready=1'), runnerUrl);
  const harness = await bootFrozenHarness({
    seed: 1000,
    minFrames: armOpts.minFrames,
    minGameAgeMs: armOpts.minGameAgeMs,
    search: new URL(runnerUrl).search,
  });
  try {
    const { win, boot } = harness;
    assert.equal(pageNow(win), 1000);
    assert.equal(boot.started, false, 'loop paused at readiness before capture starts');
    const calls = [];
    const cdpClient = {
      closed: false,
      async connect() { return cdpClient; },
      on() { return () => {}; },
      close() { cdpClient.closed = true; },
      async send(method, params = {}, sessionId) {
        calls.push({ method, params, sessionId });
        if (method === 'Target.getTargets') return { targetInfos: [{ type: 'page', targetId: 'page-cap' }] };
        if (method === 'Target.attachToTarget') return { sessionId: 'session-cap' };
        if (method === 'Page.navigate') return { frameId: 'frame-cap', loaderId: 'load-cap' };
        if (method === 'Page.captureScreenshot') {
          return { data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]).toString('base64') };
        }
        if (method !== 'Runtime.evaluate') return {};
        const expr = String(params.expression || '');
        if (expr.includes('stageBacking') && expr.includes('requestAnimationFrame')) {
          return {
            result: {
              value: JSON.stringify({
                ok: true,
                stable: true,
                polls: 5,
                stageBacking: { width: 1000, height: 900, canvasId: 'air-canvas' },
              }),
            },
          };
        }
        if (expr.includes('requestAnimationFrame') && expr.includes('r(true)')) {
          return { result: { value: true } };
        }
        let fn = null;
        try {
          fn = new Function('window', `return (${expr});`);
        } catch {
          fn = null;
        }
        let value;
        try {
          value = fn ? fn(win) : new Function('window', expr)(win);
        } catch {
          return { result: { value: null } };
        }
        if (value && typeof value.then === 'function') value = await value;
        return { result: { value } };
      },
    };
    // One zero-ms wait step exercises the full frozen step path through
    // executeRunnerSteps: pause (already paused -> idempotent), read start
    // 1000, post pump 2000 (1000 -> 3000), present at 3000, screenshot, late
    // poll, finally resume.
    const result = await captureSampleInChrome({
      gameId: 'brick-breaker',
      chromePath: 'C:/fake/chrome.exe',
      url: runnerUrl,
      width: 1000,
      height: 900,
      dpr: 1,
      timeoutMs: 5000,
      frozenClockMs: 1000,
      advanceMs: 2000,
      virtualStepMs: 16,
      steps: [{ type: 'wait', ms: 0 }],
    }, {
      spawn: () => createFakeChromeChild(),
      fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159.0' }) }),
      cdpFactory: () => cdpClient,
      sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, Math.min(ms, 1)); }),
    });
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    assert.equal(result.sample && result.sample.pauseFrozenOnReady, true, 'polled sample reports pauseFrozenOnReady');
    assert.equal(result.frozenTimeline.enabled, true);
    assert.equal(result.frozenTimeline.startVirtualMs, 1000);
    assert.equal(result.frozenTimeline.afterStepsVirtualMs, 1000);
    assert.equal(result.frozenTimeline.postStepsPumpedMs, 2000);
    assert.equal(result.frozenTimeline.finalVirtualMs, 3000);
    assert.equal(result.frozenTimeline.overshootMs, 0);
    assert.equal(result.frozenTimeline.loopPaused, true);
    const exprCalls = calls.filter((c) => c.method === 'Runtime.evaluate').map((c) => String(c.params.expression || ''));
    const resumeCalls = exprCalls.filter((e) => e.includes('__airSampleResumeFrozen'));
    assert.equal(resumeCalls.length, 1, 'finally resumes the paused frozen loop exactly once');
    const screenshotIdx = calls.findIndex((c) => c.method === 'Page.captureScreenshot');
    const resumeCallIdx = calls.findIndex((c) => c.method === 'Runtime.evaluate' && String(c.params.expression || '').includes('__airSampleResumeFrozen'));
    assert.ok(screenshotIdx >= 0 && resumeCallIdx > screenshotIdx, 'resume happens in finally AFTER the screenshot');
    // Capture ran while the loop stayed paused: late poll/screenshot must not move the clock.
    assert.equal(pageNow(win), 3000);
    // Finally-resume restarted the loop cleanly from the exact current frozen
    // clock: exactly one new host rAF registration (no double-register) and
    // paused flag cleared.
    assert.equal(boot.started, true, 'loop restarted by finally resume');
    assert.equal(win.__airSampleFrozenState().paused, false);
    assert.equal(win.__airSampleFrozenState().driver.pending, 1, 'exactly one pending host rAF after resume (no double-register)');
    assert.equal(pageNow(win), 3000, 'resume did not jump the frozen clock ahead by wall time');
    // One post-resume host rAF advances the resumed loop on the frozen lattice.
    const fired = harness.drainRaf(12000);
    assert.ok(fired >= 1, 'resumed loop registration fires on the next host rAF');
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    assert.equal(pageNow(win), 3016, 'resumed loop advances 16ms per host frame from the exact target');
  } finally {
    harness.boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// 6. capture.mjs AIR arm option builder + run-sample option resolver/CLI
// ---------------------------------------------------------------------------

test('m1485 capture builder: buildAirArmOptions maps frozen advanceMs + steps to preStepsMinGameAgeMs + postStepsVirtualTarget', () => {
  const brickSteps = [
    { type: 'click', selector: '#btn-campaign' },
    { type: 'wait', ms: 900 },
  ];
  const multi = buildAirArmOptions({
    gameId: 'brick-breaker',
    frozenClockMs: 1000,
    advanceMs: 2000,
    virtualStepMs: 16,
    steps: brickSteps,
  });
  assert.equal(multi.minGameAgeMs, 0, 'boot readiness pumps only to the pre-steps seed target');
  assert.equal(multi.preStepsMinGameAgeMs, 0);
  assert.equal(multi.postStepsVirtualTarget, 3900);
  assert.equal(multi.minFrames, 1, 'M1485 P1-1: frozen step-bearing cells default minFrames to 1 when caller omits it');
  assert.deepEqual(multi.virtualTimeline, {
    preStepsTargetVirtualMs: 1000,
    postStepsTargetVirtualMs: 3900,
    expectedTotalVirtualMs: 3900,
    perStepPumpsMs: [0, 900],
  });

  const zeroStep = buildAirArmOptions({
    gameId: 'flippy-knife',
    frozenClockMs: 1000,
    advanceMs: 2000,
    virtualStepMs: 16,
    steps: [],
  });
  assert.equal(zeroStep.minGameAgeMs, 2000, 'zero-step cells keep the single readiness pump identical to pre-M1485');
  assert.equal(zeroStep.preStepsMinGameAgeMs, 2000);
  assert.equal(zeroStep.postStepsVirtualTarget, 3000);
  assert.equal(zeroStep.virtualTimeline.preStepsTargetVirtualMs, 3000);
  assert.equal(zeroStep.virtualTimeline.postStepsTargetVirtualMs, 3000);
  assert.equal(zeroStep.virtualTimeline.preStepsTargetVirtualMs, zeroStep.virtualTimeline.postStepsTargetVirtualMs);
  assert.equal('minFrames' in zeroStep, false, 'zero-step cells keep legacy minFrames handling');
  // An explicit caller minFrames is always honored (never silently lowered).
  const explicitFrames = buildAirArmOptions({
    gameId: 'brick-breaker',
    frozenClockMs: 1000,
    advanceMs: 2000,
    virtualStepMs: 16,
    steps: brickSteps,
    minFrames: 3,
  });
  assert.equal(explicitFrames.minFrames, 3, 'explicit caller minFrames wins over the frozen step default');
  assert.equal(explicitFrames.minGameAgeMs, 0);
  assert.equal(explicitFrames.postStepsVirtualTarget, 3900);
  const explicitFramesNull = buildAirArmOptions({
    gameId: 'brick-breaker',
    frozenClockMs: 1000,
    advanceMs: 2000,
    virtualStepMs: 16,
    steps: brickSteps,
    minFrames: null,
  });
  assert.equal(explicitFramesNull.minFrames, 1, 'null minFrames counts as unset');

  const boxhead = buildAirArmOptions({ gameId: 'boxhead', frozenClockMs: 1000, advanceMs: 6000, virtualStepMs: 16, steps: [] });
  assert.equal(boxhead.minGameAgeMs, 6000);
  assert.equal(boxhead.postStepsVirtualTarget, 7000);

  const randomDice = buildAirArmOptions({
    gameId: 'random-dice',
    frozenClockMs: 1000,
    advanceMs: 2000,
    virtualStepMs: 16,
    steps: [
      { type: 'wait', ms: 2000 },
      { type: 'click', selector: '.screen.menu button.primary.big' },
      { type: 'wait', ms: 1200 },
    ],
  });
  assert.equal(randomDice.minGameAgeMs, 0);
  assert.equal(randomDice.postStepsVirtualTarget, 6200);
  assert.deepEqual(randomDice.virtualTimeline.perStepPumpsMs, [2000, 0, 1200]);

  // Bare frozenClockMs (no advanceMs / post target / timeline) passes
  // through untouched — legacy compare.mjs forwarding (seed only) keeps its
  // minFrames readiness behavior.
  const legacy = { gameId: 'brick-breaker', frozenClockMs: 1000 };
  const built = buildAirArmOptions(legacy);
  assert.equal(built.frozenClockMs, 1000);
  assert.equal('minGameAgeMs' in built, false);
  assert.equal('preStepsMinGameAgeMs' in built, false);
  assert.equal('postStepsVirtualTarget' in built, false);
  // Legacy min-game-age-ms-only caller (README pre-M1485 CLI shape) untouched.
  const legacyAge = buildAirArmOptions({ gameId: 'brick-breaker', frozenClockMs: 1000, minGameAgeMs: 2900, steps: brickSteps });
  assert.equal(legacyAge.minGameAgeMs, 2900);
  assert.equal('postStepsVirtualTarget' in legacyAge, false);
  // Explicit preStepsMinGameAgeMs override wins for the boot gate while the
  // post-steps target stays derived from advanceMs + steps.
  const overridden = buildAirArmOptions({
    gameId: 'brick-breaker',
    frozenClockMs: 1000,
    advanceMs: 2000,
    virtualStepMs: 16,
    steps: brickSteps,
    preStepsMinGameAgeMs: 500,
  });
  assert.equal(overridden.minGameAgeMs, 500);
  assert.equal(overridden.postStepsVirtualTarget, 3900);
});

test('m1485 capture builder: captureAirSampleScreenshot forwards the computed timeline fields to runSample', async () => {
  let seen = null;
  const result = await captureAirSampleScreenshot({
    gameId: 'brick-breaker',
    frozenClockMs: 1000,
    advanceMs: 2000,
    virtualStepMs: 16,
    steps: [{ type: 'click', selector: '#btn-campaign' }, { type: 'wait', ms: 900 }],
    existsSync: () => true,
    statSync: () => ({ isFile: () => true }),
    env: {},
  }, {
    runSampleFn: async (opts) => {
      seen = opts;
      return { exitCode: 1, screenshotPath: null, reportPath: null, report: { pass: false, screenshot: { present: false } } };
    },
  });
  assert.equal(result.ok, false, 'failure is fail-closed from the injected runner result');
  assert.ok(seen, 'runner called');
  assert.equal(seen.frozenClockMs, 1000);
  assert.equal(seen.minGameAgeMs, 0);
  assert.equal(seen.preStepsMinGameAgeMs, 0);
  assert.equal(seen.postStepsVirtualTarget, 3900);
  assert.equal(seen.minFrames, 1, 'M1485 P1-1: step-bearing AIR arm gets default minFrames 1');
  assert.equal(seen.virtualTimeline.expectedTotalVirtualMs, 3900);
  assert.deepEqual(seen.virtualTimeline.perStepPumpsMs, [0, 900]);
  assert.equal(seen.advanceMs, 2000, 'original option keys preserved');
  assert.equal(seen.virtualStepMs, 16);
});

test('m1485 run-sample resolver: advanceMs / postStepsVirtualTarget / legacy minGameAgeMs precedence', () => {
  const steps = sanitizeSteps([{ type: 'click', selector: '#play' }, { type: 'wait', ms: 900 }]);
  const multi = resolveFrozenTimelineOptions({ frozenClockMs: 1000, advanceMs: 2000, virtualStepMs: 16 }, steps);
  assert.deepEqual(multi, {
    seedMs: 1000,
    virtualStepMs: 16,
    preStepsMinGameAgeMs: 0,
    preStepsTargetVirtualMs: 1000,
    postStepsTargetVirtualMs: 3900,
    postStepsVirtualTarget: 3900,
    expectedTotalVirtualMs: 3900,
    perStepPumpsMs: [0, 900],
  });
  const zero = resolveFrozenTimelineOptions({ frozenClockMs: 1000, advanceMs: 2000 }, []);
  assert.equal(zero.preStepsMinGameAgeMs, 2000);
  assert.equal(zero.postStepsVirtualTarget, 3000);
  assert.equal(zero.preStepsTargetVirtualMs, 3000);
  assert.equal(zero.expectedTotalVirtualMs, 3000);
  // Explicit post target derives advanceMs = target - seed - step pumps.
  const explicitPost = resolveFrozenTimelineOptions({ frozenClockMs: 1000, postStepsVirtualTarget: 4500 }, sanitizeSteps([{ type: 'wait', ms: 900 }]));
  assert.equal(explicitPost.postStepsVirtualTarget, 4500);
  assert.equal(explicitPost.expectedTotalVirtualMs, 4500);
  assert.equal(explicitPost.preStepsMinGameAgeMs, 0);
  assert.deepEqual(explicitPost.perStepPumpsMs, [900]);
  // Explicit pre-steps gate wins over legacy minGameAgeMs and computed pre.
  const explicitPre = resolveFrozenTimelineOptions({ frozenClockMs: 1000, advanceMs: 2000, preStepsMinGameAgeMs: 400 }, steps);
  assert.equal(explicitPre.preStepsMinGameAgeMs, 400);
  assert.equal(explicitPre.preStepsTargetVirtualMs, 1400);
  assert.equal(explicitPre.postStepsVirtualTarget, 3900);
  // Legacy --min-game-age-ms without advanceMs / post target: null timeline
  // (documented boot-readiness meaning preserved; URL still carries it).
  assert.equal(resolveFrozenTimelineOptions({ frozenClockMs: 1000, minGameAgeMs: 2900 }, steps), null);
  assert.equal(resolveFrozenTimelineOptions({ frozenClockMs: 1000 }, steps), null);
  assert.equal(resolveFrozenTimelineOptions({ advanceMs: 2000 }, steps), null, 'live clock never builds a frozen timeline');
  const legacyUrl = buildRunnerUrl('http://127.0.0.1:9', { gameId: 'brick-breaker', frozenClockMs: 1000, minGameAgeMs: 2900 });
  assert.ok(legacyUrl.includes('min-game-age-ms=2900'), legacyUrl);
  // preStepsMinGameAgeMs wins over minGameAgeMs for the boot URL; 0 omits it.
  const preZero = buildRunnerUrl('http://127.0.0.1:9', { gameId: 'brick-breaker', frozenClockMs: 1000, preStepsMinGameAgeMs: 0, minGameAgeMs: 2900 });
  assert.equal(preZero.includes('min-game-age-ms'), false, preZero);
  const preZeroStep = buildRunnerUrl('http://127.0.0.1:9', { gameId: 'flippy-knife', frozenClockMs: 1000, preStepsMinGameAgeMs: 2000 });
  assert.ok(preZeroStep.includes('min-game-age-ms=2000'), preZeroStep);
});

test('m1485 run-sample CLI: --advance-ms / --virtual-step-ms / --pre-steps-min-game-age-ms / --post-steps-virtual-target parse and refuse junk', () => {
  const parsed = parseSampleArgs([
    '--frozen-clock', '1000',
    '--advance-ms', '2000',
    '--virtual-step-ms', '16',
    '--pre-steps-min-game-age-ms', '0',
    '--post-steps-virtual-target', '3900',
  ]);
  assert.equal(parsed.frozenClockMs, 1000);
  assert.equal(parsed.advanceMs, 2000);
  assert.equal(parsed.virtualStepMs, 16);
  assert.equal(parsed.preStepsMinGameAgeMs, 0);
  assert.equal(parsed.postStepsVirtualTarget, 3900);
  for (const junk of ['abc', '-5', '-0.5', '3600001', '', 'NaN', 'Infinity']) {
    assert.throws(() => parseAdvanceMsArg(junk), /--advance-ms must be a finite number >= 0/, junk);
  }
  for (const junk of ['abc', '0', '-16', '3600001', '', 'NaN']) {
    assert.throws(() => parseVirtualStepMsArg(junk), /--virtual-step-ms must be a finite number > 0/, junk);
  }
  for (const junk of ['abc', '-1', '7200001', '', 'NaN']) {
    assert.throws(() => parsePostStepsVirtualTargetArg(junk), /--post-steps-virtual-target must be a finite number >= 0/, junk);
  }
  assert.throws(() => parseSampleArgs(['--advance-ms']), /missing value/);
  assert.throws(() => parseSampleArgs(['--advance-ms', 'abc']), /--advance-ms/);
  assert.throws(() => parseSampleArgs(['--virtual-step-ms', '0']), /--virtual-step-ms/);
  assert.throws(() => parseSampleArgs(['--post-steps-virtual-target', '-1']), /--post-steps-virtual-target/);
  assert.throws(() => parseSampleArgs(['--pre-steps-min-game-age-ms', 'abc']), /--pre-steps-min-game-age-ms/);
});

test('m1485 report evidence: buildSampleReport carries frozenTimeline additively (absent when not provided)', () => {
  const base = {
    gameId: 'brick-breaker',
    sample: makePassingSample(),
    probe: null,
    screenshotBytes: new Uint8Array([1]),
    screenshot: { via: 'cdp', attempts: 1, errors: [] },
    consoleMessages: [],
    pageErrors: [],
  };
  const plain = buildSampleReport(base, {});
  assert.equal('frozenTimeline' in plain, false);
  assert.equal('preStepsMinGameAgeMs' in plain.runnerConfig, false);
  const withTimeline = buildSampleReport({
    ...base,
    frozenTimeline: {
      enabled: true,
      seedMs: 1000,
      preStepsMinGameAgeMs: 0,
      postStepsVirtualTarget: 3900,
      expectedTotalVirtualMs: 3900,
      appliedStepPumpsMs: [0, 900],
      loopPaused: true,
      startVirtualMs: 1016,
      afterStepsVirtualMs: 1916,
      postStepsPumpedMs: 1984,
      finalVirtualMs: 3900,
      overshootMs: 0,
      withinOneFrame: true,
      present: { ok: true, virtualNowMs: 3900, rendered: true },
      error: null,
    },
  }, {
    frozenClockMs: 1000,
    advanceMs: 2000,
    virtualStepMs: 16,
    preStepsMinGameAgeMs: 0,
    postStepsVirtualTarget: 3900,
  });
  assert.equal(withTimeline.frozenTimeline.enabled, true);
  assert.equal(withTimeline.frozenTimeline.finalVirtualMs, 3900);
  assert.equal(withTimeline.frozenTimeline.postStepsPumpedMs, 1984);
  assert.equal(withTimeline.frozenTimeline.overshootMs, 0);
  assert.equal(withTimeline.frozenTimeline.withinOneFrame, true);
  assert.deepEqual(withTimeline.frozenTimeline.appliedStepPumpsMs, [0, 900]);
  assert.equal(withTimeline.runnerConfig.preStepsMinGameAgeMs, 0);
  assert.equal(withTimeline.runnerConfig.postStepsVirtualTarget, 3900);
});

test('m1485 purity: planner returns fresh arrays and buildAirArmOptions does not mutate its input', () => {
  const input = { frozenClockMs: 1000, advanceMs: 2000, steps: [{ type: 'wait', ms: 900 }] };
  const snapshot = JSON.stringify(input);
  buildAirArmOptions(input);
  assert.equal(JSON.stringify(input), snapshot, 'input options untouched');
  const a = planFrozenStepsTimeline({ seedMs: 1000, advanceMs: 100, steps: [{ type: 'wait', ms: 16 }] });
  a.perStepPumpsMs.push(999);
  const b = planFrozenStepsTimeline({ seedMs: 1000, advanceMs: 100, steps: [{ type: 'wait', ms: 16 }] });
  assert.deepEqual(b.perStepPumpsMs, [16], 'planner returns a fresh perStepPumpsMs array each call');
});
