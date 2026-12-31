// M938: deterministic game-clock age settle (runner side, M928 fix targets 1-2).
//
// M928 proved AIR screenshots land at frameCount >= minFrames(3) after
// media-gated frames where the game-visible clock advanced ~50ms, while the
// original Chrome capture waits --settle-ms (default 1500ms real time), so
// animations sit at completely different ages. This file pins the two runner
// fixes with pure-Node fakes (NO real Chrome):
//   - Frozen clock wiring: in frozen mode `bootSampleInPage` forwards a
//     shared controllable clock as the boot's `options.clock`, and the
//     frozen frame driver advances it in lockstep with
//     `seed + frameIndex * 16`, so the boot clock source, the virtual
//     `performance.now()` chain and rAF timestamps share one timeline with
//     exact 16ms deltas (the webhost chain itself is covered against the
//     REAL boot in m816-runner-determinism.test.mjs; here the chain is
//     simulated by reading `options.clock.now()` exactly the way
//     air-webhost `resolveNow` does).
//   - `--min-game-age-ms` (default 0 = legacy readiness): frozen mode pumps
//     extra synthesized ticks after `minFrames` until the measured
//     `gameAgeMs` (stage-ready baseline = right after `boot.start()`) reaches
//     the threshold; live mode waits out real host frames. Default 0 keeps
//     the exact legacy frame-count behaviour (zero pumped frames).
//   - CLI/report plumbing: `--min-game-age-ms` / `--settle-ms` parse as
//     usage errors on junk, flow through `buildRunnerUrl`, and land as
//     additive `gameAgeMs` / `settleMs` report fields.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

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
  bootNowMs,
  createControllableClock,
  createFrozenFrameDriver,
  FROZEN_CLOCK_FRAME_STEP_MS,
  GAME_AGE_PUMP_BATCH,
  MIN_GAME_AGE_MAX_MS,
  resolveMinGameAgeMs,
  sanitizeMinGameAgeMs as sanitizeBootMinGameAgeMs,
} from '../../tools/air-sample-runner/browser-boot.mjs';
import { captureSampleScreenshot } from '../../tools/air-sample-runner/screenshot.mjs';
import {
  buildRunnerUrl,
  buildSampleReport,
  formatSampleHelp,
  parseMinGameAgeArg,
  parseSampleArgs,
  parseSamplePollValue,
  parseSettleMsArg,
  sanitizeMinGameAgeMs,
  sanitizeSettleMs,
  shapeDiagnosticsSummary,
} from '../../tools/air-sample-runner/run-sample.mjs';
import {
  createFakeBootFactory,
  createFakePageGlobals,
  makePassingSample,
} from './fixtures.mjs';

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 8, 9]);
const PNG_B64 = Buffer.from(PNG_BYTES).toString('base64');

// ---------------------------------------------------------------------------
// Controllable clock contract
// ---------------------------------------------------------------------------

test('m938 clock: createControllableClock now/advance/set contract, junk-safe', () => {
  const clock = createControllableClock({ seed: 250 });
  assert.equal(clock.now(), 250);
  assert.equal(clock.advance(16), 266);
  assert.equal(clock.now(), 266);
  assert.equal(clock.advance(16), 282);
  // Junk deltas are no-ops (monotonic, never throws).
  for (const junk of [-16, Number.NaN, Number.POSITIVE_INFINITY, '16', null, undefined]) {
    assert.equal(clock.advance(junk), 282, String(junk));
  }
  assert.equal(clock.set(1000), 1000);
  assert.equal(clock.set(-1), 1000, 'negative scrub refused');
  assert.equal(clock.set(Number.NaN), 1000);
  const stats = clock.getStats();
  assert.equal(stats.seed, 250);
  assert.equal(stats.now, 1000);
  assert.ok(stats.advances >= 8);
  assert.equal(stats.sets, 1);

  // Junk seeds start at 0 (never NaN).
  for (const junk of [-1, 'soon', Number.NaN, 3600001, null]) {
    const c = createControllableClock({ seed: junk });
    assert.equal(c.now(), 0, String(junk));
  }
});

test('m938 clock: frozen driver advances the shared clock exactly +16ms per tick', () => {
  const clock = createControllableClock({ seed: 250 });
  const scheduled = new Map();
  let hostId = 0;
  const driver = createFrozenFrameDriver({
    seed: 250,
    clock,
    schedule: (cb) => { hostId += 1; scheduled.set(hostId, cb); return hostId; },
    cancelHostFrame: (id) => { scheduled.delete(id); },
  });
  assert.equal(driver.clock, clock, 'driver exposes the shared clock');

  const presented = [];
  function loop(ts) {
    presented.push({ ts, perfNow: clock.now() });
    if (presented.length < 4) driver.requestFrame(loop);
  }
  driver.requestFrame(loop);
  // The shared clock sits at the seed before the first tick presents.
  assert.equal(clock.now(), 250);
  for (let i = 0; i < 4; i += 1) {
    const callbacks = [...scheduled.values()];
    scheduled.clear();
    for (const cb of callbacks) cb(99999 + i);
  }
  assert.deepEqual(presented.map((p) => p.ts), [250, 266, 282, 298]);
  // performance.now() reads (the air-webhost resolveNow chain head) equal
  // the rAF timestamp at every presented frame — one timeline, 16ms deltas.
  for (const p of presented) assert.equal(p.perfNow, p.ts);
  for (let i = 1; i < presented.length; i += 1) {
    assert.equal(presented[i].perfNow - presented[i - 1].perfNow, FROZEN_CLOCK_FRAME_STEP_MS);
  }

  // syncBootClock also keeps the shared clock on the next presented instant.
  driver.syncBootClock({ setVirtualTime() {} });
  assert.equal(clock.now(), 314);
  driver.dispose();
  assert.equal(driver.advanceOneFrame(null), null, 'disposed driver refuses to pump');
});

test('m938 clock: advanceOneFrame pumps one synthesized tick without a host frame', () => {
  const clock = createControllableClock({ seed: 0 });
  const scheduled = new Map();
  let hostId = 0;
  const cancelled = [];
  const driver = createFrozenFrameDriver({
    seed: 0,
    clock,
    schedule: (cb) => { hostId += 1; scheduled.set(hostId, cb); return hostId; },
    cancelHostFrame: (id) => { cancelled.push(id); scheduled.delete(id); },
  });
  const seen = [];
  function loop(ts) {
    seen.push(ts);
    if (seen.length < 3) driver.requestFrame(loop);
  }
  driver.requestFrame(loop);
  // No host frame has fired: pump synchronously. Each pump must present
  // exactly one loop tick on the 0/16/32 lattice and re-register.
  assert.equal(driver.advanceOneFrame(null), 0);
  assert.deepEqual(seen, [0]);
  assert.equal(clock.now(), 0);
  assert.equal(driver.advanceOneFrame(null), 16);
  assert.deepEqual(seen, [0, 16]);
  assert.equal(clock.now(), 16);
  assert.equal(driver.advanceOneFrame(null), 32);
  assert.deepEqual(seen, [0, 16, 32]);
  assert.equal(clock.now(), 32);
  // With nothing pending, a pump still steps the sequence by exactly one.
  assert.equal(driver.advanceOneFrame(null), 48);
  assert.deepEqual(seen, [0, 16, 32]);
  assert.equal(clock.now(), 48);
  // The pumped registration's host handle was cancelled so a late real host
  // rAF can never double-fire the consumed tick.
  assert.ok(cancelled.length >= 2, `expected host cancels, got ${cancelled.length}`);
  driver.dispose();
});

// ---------------------------------------------------------------------------
// bootSampleInPage plumbing (fake boot records its options)
// ---------------------------------------------------------------------------

async function bootWith(createBoot, extraOptions = {}) {
  const { globals, drainRaf } = createFakePageGlobals();
  const promise = bootSampleInPage({
    globals,
    baseUrl: 'http://127.0.0.1:9/game/brick-breaker/',
    createBoot,
    minFrames: 3,
    timeoutMs: 5000,
    ...extraOptions,
  });
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 80 && !settled; i += 1) {
    drainRaf(1000 + i);
    await new Promise((r) => setTimeout(r, 0));
  }
  const { sample } = await promise;
  return { sample, globals };
}

test('m938 boot: frozen mode forwards a shared controllable options.clock (advance == tick delta)', async () => {
  const frozen = createFakeBootFactory({ frames: 5 });
  const { sample } = await bootWith(frozen, { frozenClockMs: 250 });
  const bootClock = frozen.calls[0].options.clock;
  assert.ok(bootClock && typeof bootClock.now === 'function', 'options.clock forwarded');
  assert.equal(typeof bootClock.advance, 'function');
  assert.equal(typeof bootClock.set, 'function');
  assert.equal(bootClock.seed, 250);
  // Simulated air-webhost resolveNow chain head: options.clock.now() first.
  const perfNow = () => {
    const v = bootClock.now();
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  };
  const first = perfNow();
  bootClock.advance(FROZEN_CLOCK_FRAME_STEP_MS);
  assert.equal(perfNow() - first, 16, 'game performance.now() delta equals one frozen step');
  // The frozen driver was installed against the same clock object.
  assert.equal(sample.frozenClockDriver, 'installed');
  assert.equal(sample.minGameAgeMs, 0, 'default age gate records the legacy 0');

  // A caller-supplied clock wins verbatim and is forwarded untouched.
  const callerClock = { now: () => 4242 };
  const withCaller = createFakeBootFactory({ frames: 5 });
  await bootWith(withCaller, { frozenClockMs: 250, bootOptions: { clock: callerClock } });
  assert.equal(withCaller.calls[0].options.clock, callerClock);

  // Live mode forwards no clock at all (legacy untouched).
  const live = createFakeBootFactory({ frames: 5 });
  await bootWith(live, {});
  assert.equal(live.calls[0].options.clock, undefined);
});

test('m938 boot: sanitizers resolve minGameAgeMs with junk -> 0 and query fallback', () => {
  assert.equal(sanitizeBootMinGameAgeMs(1500), 1500);
  assert.equal(sanitizeBootMinGameAgeMs(0), 0);
  assert.equal(sanitizeBootMinGameAgeMs(MIN_GAME_AGE_MAX_MS), MIN_GAME_AGE_MAX_MS);
  for (const junk of [-1, Number.NaN, Number.POSITIVE_INFINITY, MIN_GAME_AGE_MAX_MS + 1, 'soon', null, undefined]) {
    assert.equal(sanitizeBootMinGameAgeMs(junk), 0, String(junk));
  }
  // Hostile valueOf never throws.
  const hostile = { valueOf() { throw new Error('boom'); } };
  assert.equal(sanitizeBootMinGameAgeMs(hostile), 0);

  const globalsWith = (search) => ({ location: { search } });
  assert.equal(resolveMinGameAgeMs({ minGameAgeMs: 750 }, globalsWith('?min-game-age-ms=1500')), 750);
  assert.equal(resolveMinGameAgeMs({}, globalsWith('?min-game-age-ms=1500')), 1500);
  assert.equal(resolveMinGameAgeMs({}, globalsWith('?min-game-age-ms=abc')), 0);
  assert.equal(resolveMinGameAgeMs({}, globalsWith('?min-game-age-ms=-5')), 0);
  assert.equal(resolveMinGameAgeMs({ minGameAgeMs: -5 }, globalsWith('')), 0);
  assert.equal(resolveMinGameAgeMs({}, null), 0);
  assert.equal(resolveMinGameAgeMs(null, { location: { get search() { throw new Error('boom'); } } }), 0);
});

// ---------------------------------------------------------------------------
// Real-boot age gate (stub assembly + fake host, NO Chrome)
// ---------------------------------------------------------------------------

const REAL_BOOT_HTML = '<html><body><div>hi</div></body></html>';
const EMPTY_APR1 = encodePrecompiledRules({ version: 1, rules: [] });

// M215: real-boot harness supplies the unified core bytes explicitly (no fetch);
// the retired standalone shaper/layout wasm path is never used.
let cachedCoreWasm = null;
function readCoreWasmBytes() {
  if (cachedCoreWasm === null) {
    const buf = fs.readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url));
    cachedCoreWasm = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
  }
  return cachedCoreWasm;
}

function realBootFactory(fakeHost, fakeEnv) {
  let bootRef = null;
  const createBoot = (input) => {
    bootRef = createAirGameBoot({
      ...input,
      host: fakeHost.host,
      env: fakeEnv.env,
      options: {
        precompiledRules: EMPTY_APR1,
        keyframes: [],
        ...(input && input.options ? input.options : {}),
      },
    });
    createBoot.boot = bootRef;
    return bootRef;
  };
  return createBoot;
}

async function bootRealSample({ frozenClockMs, minGameAgeMs, minFrames = 3, onGameTick, html = REAL_BOOT_HTML } = {}) {
  const fakeHost = createFakeHost({ startTime: 9000 });
  const fakeEnv = createFakeEnv();
  let hookedWindow = null;
  const recording = createRecordingEvaluator({
    before(record) {
      if (typeof onGameTick !== 'function' || hookedWindow || !record.win) return;
      hookedWindow = record.win;
      const w = record.win;
      const loop = (ts) => {
        onGameTick(ts, w.performance.now(), w);
        w.requestAnimationFrame(loop);
      };
      w.requestAnimationFrame(loop);
    },
  });
  const { globals, drainRaf } = createFakePageGlobals();
  const createBoot = realBootFactory(fakeHost, fakeEnv);
  const promise = bootSampleInPage({
    globals,
    baseUrl: 'https://games.test/game/',
    createBoot,
    coreWasm: readCoreWasmBytes(),
    evaluator: recording.evaluate,
    mode: 'dom-ui',
    minFrames,
    timeoutMs: 15000,
    ...(frozenClockMs !== undefined ? { frozenClockMs } : {}),
    ...(minGameAgeMs !== undefined ? { minGameAgeMs } : {}),
    bootOptions: {
      html,
      deps: { createAssembly: createStubAssemblyFactory() },
    },
  });
  let settled = false;
  let failure = null;
  promise.then(() => { settled = true; }, (err) => { settled = true; failure = err; });
  for (let i = 0; i < 400 && !settled; i += 1) {
    drainRaf(1000 + i * 16);
    // Live mode ticks over the fake host's frame queue (5000+ axis), the
    // same drain the m816 unfrozen test uses; frozen mode never registers
    // there, so draining is a no-op for those arms.
    fakeHost.drainFrames(5000 + i * 16);
    await new Promise((r) => setTimeout(r, 0));
  }
  if (failure) throw failure;
  assert.ok(settled, 'real boot sample settled within the drain budget');
  const { sample, boot } = await promise;
  return { sample, boot, drainRaf, fakeHost };
}

test('m938 real boot (frozen): minGameAgeMs 1500 pumps the virtual clock past the threshold before ready', async () => {
  const { sample, boot } = await bootRealSample({ frozenClockMs: 0, minGameAgeMs: 1500, minFrames: 3 });
  try {
    assert.equal(sample.frozenClockMs, 0);
    assert.equal(sample.frozenClockDriver, 'installed');
    assert.equal(sample.minGameAgeMs, 1500);
    assert.equal(typeof sample.gameAgeMs, 'number');
    assert.ok(sample.gameAgeMs >= 1500, `game age ${sample.gameAgeMs} must reach the 1500ms threshold`);
    assert.ok(sample.gameAgePumpedFrames > 0, 'frozen mode pumped synthesized ticks');
    // M1485 exact-horizon contract: the readiness pump advances by the exact
    // remaining distance in 16ms chunks with a shortened final remainder
    // (1500 = 93 x 16 + 12 after the minFrames baseline) instead of rounding
    // up to the next lattice instant (pre-M1485 this overshot to 1504).
    assert.equal(sample.gameAgeMs, 1500, 'game age lands exactly on the target (0ms overshoot)');
    // The game-visible clock (boot.now / virtual performance.now) agrees:
    // both advanced to the exact target instead of reporting wall time.
    assert.equal(boot.now(), 1500, `boot clock ${boot.now()} lands on the exact target`);
    assert.equal(boot.window.performance.now(), boot.now());
    assert.equal(boot.now() - 0, 1500);
  } finally {
    boot.dispose();
  }
});

test('m938 real boot (frozen) webhost chain: game rAF timestamps and performance.now() advance in exact 16ms deltas during the age pump', async () => {
  const ticks = [];
  const { sample, boot } = await bootRealSample({
    frozenClockMs: 1000,
    minGameAgeMs: 400,
    minFrames: 2,
    html: '<html><body><script>window.__m938ProbeReady = true;</script></body></html>',
    onGameTick: (ts, perfNow) => ticks.push({ ts, perfNow }),
  });
  try {
    assert.ok(sample.gameAgeMs >= 400, `gameAgeMs ${sample.gameAgeMs} >= 400`);
    assert.ok(sample.gameAgePumpedFrames > 0, 'frozen mode pumped game ticks');
    assert.ok(ticks.length > sample.gameAgePumpedFrames, `game rAF callbacks ran for pumped ticks (${ticks.length} callbacks)`);
    // Once two consecutive pumped game ticks have run (skip pre-pump host
    // transitions and the final zero-dt presenting render at the end), every
    // game-visible performance.now() delta equals the 16ms frozen step AND
    // matches the rAF timestamp delta (one shared timeline).
    const perfDeltas = [];
    const rafDeltas = [];
    for (let i = 1; i < ticks.length - 2; i += 1) {
      perfDeltas.push(ticks[i].perfNow - ticks[i - 1].perfNow);
      rafDeltas.push(ticks[i].ts - ticks[i - 1].ts);
      assert.equal(ticks[i].perfNow, ticks[i].ts, `tick ${i}: performance.now() === rAF timestamp`);
    }
    const sixteenPerf = perfDeltas.filter((d) => d === FROZEN_CLOCK_FRAME_STEP_MS).length;
    assert.ok(sixteenPerf >= sample.gameAgePumpedFrames - 2,
      `expected >= ${sample.gameAgePumpedFrames - 2} exact 16ms performance.now() deltas, got ${sixteenPerf} of ${perfDeltas.length} (${JSON.stringify(perfDeltas)})`);
    for (let i = 0; i < perfDeltas.length; i += 1) {
      assert.equal(perfDeltas[i], rafDeltas[i], `performance.now() delta == rAF ts delta at ${i}`);
      assert.ok(perfDeltas[i] > 0, 'clock never rewinds on game ticks');
      assert.ok(perfDeltas[i] % FROZEN_CLOCK_FRAME_STEP_MS === 0, 'deltas stay on the 16ms lattice');
    }
  } finally {
    boot.dispose();
  }
});

test('m938 driver: advanceGameClockStep steps +16ms, drains game queue, keeps next host timestamp ahead, never breaks boot loop registration', () => {
  const clock = createControllableClock({ seed: 0 });
  const scheduled = new Map();
  let hostId = 0;
  const driver = createFrozenFrameDriver({
    seed: 0,
    clock,
    schedule: (cb) => { hostId += 1; scheduled.set(hostId, cb); return hostId; },
    cancelHostFrame: (id) => { scheduled.delete(id); },
  });
  const hostCallbacks = [];
  const cancel = () => {};
  const loopId = driver.requestFrame((ts) => hostCallbacks.push(ts));
  assert.equal(scheduled.size, 1, 'host rAF registered for boot loop');
  const hostHandle = [...scheduled.keys()][0];

  const drainedAt = [];
  const fakeBoot = {
    now: () => clock.now(),
    setVirtualTime: (t) => { clock.set(t); },
    frameQueue: { drain: (t) => { drainedAt.push(t); return { invoked: 1, errors: 0 }; } },
  };
  assert.equal(driver.advanceGameClockStep(fakeBoot), 16);
  assert.equal(clock.now(), 16);
  assert.deepEqual(drainedAt, [16]);
  assert.equal(driver.getStats().nextTimestamp, 32, 'next host-fired loop timestamp strictly after pumped instant');
  assert.deepEqual(hostCallbacks, [], 'boot loop registration NOT consumed by game-clock pump');
  assert.ok(scheduled.has(hostHandle), 'boot loop host rAF handle untouched');
  assert.equal(driver.getStats().pending, 1, 'boot loop pending registration preserved');
  assert.equal(driver.advanceGameClockStep(fakeBoot), 32);
  assert.equal(clock.now(), 32);
  assert.deepEqual(drainedAt, [16, 32]);
  assert.equal(driver.getStats().nextTimestamp, 48);
  assert.ok(loopId >= 1 && cancel !== undefined);

  // Fake boot without frameQueue falls back to advanceOneFrame and still steps.
  const bare = driver.advanceGameClockStep({ now: () => clock.now() });
  assert.equal(typeof bare, 'number');
  assert.ok(bare > 32);
  assert.equal(GAME_AGE_PUMP_BATCH > 0, true);
  driver.dispose();
  assert.equal(driver.advanceGameClockStep(fakeBoot), null);
});

test('m938 real boot (frozen, default 0): legacy frame-count readiness, zero pumped frames', async () => {
  const { sample, boot } = await bootRealSample({ frozenClockMs: 250, minFrames: 3 });
  try {
    assert.equal(sample.minGameAgeMs, 0);
    assert.equal(sample.gameAgePumpedFrames, 0, 'no synthesized pumping at the legacy default');
    assert.ok(sample.frameCount >= 3);
    // Legacy frozen lattice still holds (M816 contract unchanged).
    assert.equal((boot.now() - 250) % FROZEN_CLOCK_FRAME_STEP_MS, 0);
    assert.ok(boot.now() < 1000, `now() ${boot.now()} must not follow host rAF time`);
    assert.equal(typeof sample.gameAgeMs, 'number', 'age is still measured/recorded at the default');
  } finally {
    boot.dispose();
  }
});

test('m938 real boot (live, minGameAgeMs > 0): waits out real host frames until the clock advances', async () => {
  const { sample, boot } = await bootRealSample({ minGameAgeMs: 48, minFrames: 2 });
  try {
    assert.equal(sample.frozenClockMs, null);
    assert.equal(sample.minGameAgeMs, 48);
    assert.equal(sample.gameAgePumpedFrames, 0, 'live mode never pumps synthesized ticks');
    assert.ok(sample.gameAgeMs >= 48, `live game age ${sample.gameAgeMs} must reach 48ms`);
    assert.equal(boot.getDiagnostics().clock.virtual, false);
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// Screenshot wall settle
// ---------------------------------------------------------------------------

function createSettleCdp() {
  const calls = [];
  return {
    calls,
    async send(method, params = {}, sessionId) {
      calls.push({ method, params, sessionId });
      if (method === 'Runtime.evaluate') return { result: { value: true } };
      if (method === 'Page.captureScreenshot') return { data: PNG_B64 };
      return {};
    },
  };
}

test('m938 screenshot: settleMs sleeps before capture and rides every result; junk -> 0', async () => {
  const sleeps = [];
  const cdp = createSettleCdp();
  const result = await captureSampleScreenshot(cdp, 'session-1', {
    settleExpression: false,
    settleMs: 25,
    sleep: async (ms) => { sleeps.push(ms); },
  });
  assert.deepEqual(sleeps, [25]);
  assert.equal(result.settleMs, 25);
  assert.equal(result.via, 'cdp');
  // The sleep happens before the first screenshot call.
  const captureIdx = cdp.calls.findIndex((c) => c.method === 'Page.captureScreenshot');
  assert.ok(captureIdx >= 0);

  const sleeps2 = [];
  const cdp2 = createSettleCdp();
  const junk = await captureSampleScreenshot(cdp2, 'session-1', {
    settleExpression: false,
    settleMs: -5,
    sleep: async (ms) => { sleeps2.push(ms); },
  });
  assert.deepEqual(sleeps2, []);
  assert.equal(junk.settleMs, 0);

  const absent = await captureSampleScreenshot(createSettleCdp(), 'session-1', { settleExpression: false });
  assert.equal(absent.settleMs, 0, 'absent settleMs keeps the legacy no-sleep path');

  // Hostile settle values degrade to 0 (never throw out of the capture).
  for (const hostile of [Number.NaN, Number.POSITIVE_INFINITY, Symbol('settle'), { valueOf() { throw new Error('boom'); } }]) {
    const res = await captureSampleScreenshot(createSettleCdp(), 'session-1', {
      settleExpression: false,
      settleMs: hostile,
      sleep: async () => {},
    });
    assert.equal(res.settleMs, 0, String(typeof hostile));
  }
});

// ---------------------------------------------------------------------------
// CLI parsing + runner URL + poll/report shaping
// ---------------------------------------------------------------------------

test('m938 cli: --min-game-age-ms / --settle-ms parse, and junk is a usage error', () => {
  assert.equal(parseSampleArgs(['--min-game-age-ms', '1500']).minGameAgeMs, 1500);
  assert.equal(parseSampleArgs(['--min-game-age-ms', '0']).minGameAgeMs, 0);
  assert.equal(parseSampleArgs(['--min-game-age-ms', '12.5']).minGameAgeMs, 12.5);
  assert.equal(parseSampleArgs(['--settle-ms', '1500']).settleMs, 1500);
  assert.equal(parseSampleArgs(['--settle-ms', '0']).settleMs, 0);
  // Unset stays unset (defaults resolve downstream, never at parse time).
  const bare = parseSampleArgs([]);
  assert.equal(bare.minGameAgeMs, undefined);
  assert.equal(bare.settleMs, undefined);

  for (const junk of ['abc', '-5', '3600001', 'NaN', 'Infinity', '']) {
    assert.throws(() => parseSampleArgs(['--min-game-age-ms', junk]), /--min-game-age-ms/, junk);
  }
  for (const junk of ['abc', '-5', '300001', 'NaN', 'Infinity', '']) {
    assert.throws(() => parseSampleArgs(['--settle-ms', junk]), /--settle-ms/, junk);
  }
  assert.throws(() => parseSampleArgs(['--min-game-age-ms']), /missing value/);
  assert.throws(() => parseSampleArgs(['--settle-ms']), /missing value/);
  assert.equal(parseMinGameAgeArg('1500'), 1500);
  assert.equal(parseSettleMsArg('250'), 250);
  assert.match(formatSampleHelp(), /--min-game-age-ms/);
  assert.match(formatSampleHelp(), /--settle-ms/);
});

test('m938 runner url: min-game-age-ms only when requested (>0, sanitised)', () => {
  const base = buildRunnerUrl('http://127.0.0.1:9', { gameId: 'brick-breaker' });
  assert.ok(!base.includes('min-game-age'), base);
  const aged = buildRunnerUrl('http://127.0.0.1:9', { gameId: 'brick-breaker', minGameAgeMs: 1500 });
  assert.ok(aged.includes('min-game-age-ms=1500'), aged);
  const zero = buildRunnerUrl('http://127.0.0.1:9', { gameId: 'brick-breaker', minGameAgeMs: 0 });
  assert.ok(!zero.includes('min-game-age'), zero);
  for (const junk of [-1, '1500', Number.NaN, 3600001]) {
    const url = buildRunnerUrl('http://127.0.0.1:9', { gameId: 'brick-breaker', minGameAgeMs: junk });
    assert.ok(!url.includes('min-game-age'), `${String(junk)}: ${url}`);
  }
});

test('m938 poll + report: gameAgeMs/settleMs land additively, junk normalised to null', () => {
  const good = parseSamplePollValue(JSON.stringify({
    present: true,
    ready: true,
    minGameAgeMs: 1500,
    gameAgeMs: 1504,
    gameAgePumpedFrames: 94,
  }));
  assert.equal(good.minGameAgeMs, 1500);
  assert.equal(good.gameAgeMs, 1504);
  assert.equal(good.gameAgePumpedFrames, 94);

  const junk = parseSamplePollValue(JSON.stringify({
    present: true,
    ready: true,
    minGameAgeMs: -1,
    gameAgeMs: 'old',
    gameAgePumpedFrames: 1.5,
  }));
  assert.equal(junk.minGameAgeMs, null);
  assert.equal(junk.gameAgeMs, null);
  assert.equal(junk.gameAgePumpedFrames, null);

  const absent = parseSamplePollValue(JSON.stringify({ present: true, ready: true }));
  assert.equal(absent.minGameAgeMs, null);
  assert.equal(absent.gameAgeMs, null);
  assert.equal(absent.gameAgePumpedFrames, null);

  // Sanitiser contract (runner layer mirrors the boot layer).
  assert.equal(sanitizeMinGameAgeMs(1500), 1500);
  assert.equal(sanitizeMinGameAgeMs(-1), null);
  assert.equal(sanitizeMinGameAgeMs('1500'), null);
  assert.equal(sanitizeSettleMs(1500), 1500);
  assert.equal(sanitizeSettleMs(-1), null);
  assert.equal(sanitizeSettleMs(300001), null);

  // Diagnostics summary carries the age evidence recorded-only.
  const summary = shapeDiagnosticsSummary({ ...makePassingSample(), minGameAgeMs: 1500, gameAgeMs: 1504, gameAgePumpedFrames: 94 });
  assert.equal(summary.minGameAgeMs, 1500);
  assert.equal(summary.gameAgeMs, 1504);
  assert.equal(summary.gameAgePumpedFrames, 94);
  const legacy = shapeDiagnosticsSummary(makePassingSample());
  assert.equal(legacy.minGameAgeMs, null);
  assert.equal(legacy.gameAgeMs, null);
  assert.equal(legacy.gameAgePumpedFrames, null);

  // Report: effective config + top-level additive fields.
  const capturedSample = { ...makePassingSample(), minGameAgeMs: 1500, gameAgeMs: 1504, gameAgePumpedFrames: 94 };
  const report = buildSampleReport({
    gameId: 'brick-breaker',
    sample: capturedSample,
    probe: null,
    screenshotBytes: new Uint8Array([1, 2, 3]),
    screenshot: { via: 'cdp', attempts: 1, errors: [], settleMs: 1500 },
    consoleMessages: [],
    pageErrors: [],
  }, { minGameAgeMs: 1500, settleMs: 1500 });
  assert.equal(report.runnerConfig.minGameAgeMs, 1500);
  assert.equal(report.runnerConfig.settleMs, 1500);
  assert.equal(report.minGameAgeMs, 1500);
  assert.equal(report.gameAgeMs, 1504);
  assert.equal(report.gameAgePumpedFrames, 94);
  assert.equal(report.settleMs, 1500);
  assert.equal(report.screenshot.settleMs, 1500);
  assert.equal(report.diagnostics.gameAgeMs, 1504);

  // Defaults: legacy 0 everywhere, age evidence null.
  const baseReport = buildSampleReport({
    gameId: 'brick-breaker',
    sample: makePassingSample(),
    probe: null,
    screenshotBytes: new Uint8Array([1]),
    screenshot: { via: 'cdp', attempts: 1, errors: [] },
    consoleMessages: [],
    pageErrors: [],
  }, {});
  assert.equal(baseReport.runnerConfig.minGameAgeMs, 0);
  assert.equal(baseReport.runnerConfig.settleMs, 0);
  assert.equal(baseReport.minGameAgeMs, null);
  assert.equal(baseReport.gameAgeMs, null);
  assert.equal(baseReport.settleMs, 0);
});

test('m938 bootNowMs: prefers boot.now(), falls back to the shared clock, never throws', () => {
  assert.equal(bootNowMs({ now: () => 42 }, { now: () => 7 }), 42);
  assert.equal(bootNowMs({ now: () => { throw new Error('boom'); } }, { now: () => 7 }), 7);
  assert.equal(bootNowMs({}, { now: () => 7 }), 7);
  assert.equal(bootNowMs(null, { now: () => Number.NaN }), null);
  assert.equal(bootNowMs(null, null), null);
  const hostile = { now() { throw new Error('boom'); } };
  assert.equal(bootNowMs(hostile, hostile), null);
});
