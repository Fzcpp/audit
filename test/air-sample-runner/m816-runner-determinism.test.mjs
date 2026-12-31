// M816 (M796 gaps #4/#5): runner determinism plumbing.
//   - Gap #4: AIR shows an extra「返回游戏厅」footer item absent in the Chrome
//     original. Root cause confirmed in code: the air-webhost always installs
//     an embedded parent/top proxy (`win.parent !== window`), and iframe-
//     detecting games render hub-exit affordances only in that branch
//     (boxhead `ui/menu.js:245,331-334` swaps the quit label to
//    「返回游戏厅」; fruit-ninja `src/main.ts:67,556` unhides its footer exit
//     button). A standalone Chrome original never takes that branch. The
//     runner now resolves `embedded` (default true) end to end and can
//     present the virtual window as standalone (`--standalone` /
//     `?embedded=0`) by patching parent/top to the window itself before boot.
//   - Gap #5: an optional frozen-clock/virtual-time capture mode. The boot
//     already pins `performance.now()`/frame ticks via `options.virtualTime`
//     (M640); the runner had no plumbing for it. `--frozen-clock <ms>`
//     (alias `--freeze-clock` = 0) now forwards the seed through the runner
//     URL and runner page into `bootSampleInPage`, defaulting to live.
// These tests pin the plumbing end to end (CLI -> runner URL -> runner page
// config -> browser-boot forwarding/stamping -> poll/report shaping). No
// Chrome is launched; the boot factory is faked for the plumbing tests.
// Round 2 adds real-boot-loop tests: the actual `createAirGameBoot`
// start/render loop (stub assembly, fake host) must present frozen-phase
// timestamps when frozen mode is on — a `virtualTime` seed alone is
// superseded by the first real host rAF timestamp (M816 r1 P1).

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
  applyStandalonePresentationToVirtualWindow,
  bootSampleInPage,
  createFrozenFrameDriver,
  FROZEN_CLOCK_FRAME_STEP_MS,
  sanitizeFrozenClockMs as sanitizeBootFrozenClockMs,
} from '../../tools/air-sample-runner/browser-boot.mjs';
import {
  renderRunnerPage,
  resolveRunnerConfig,
} from '../../tools/air-sample-runner/runner-page.mjs';
import {
  buildRunnerUrl,
  buildSampleReport,
  formatSampleHelp,
  parseFrozenClockArg,
  parseSampleArgs,
  parseSamplePollValue,
  sanitizeFrozenClockMs,
} from '../../tools/air-sample-runner/run-sample.mjs';
import {
  createFakeBootFactory,
  createFakePageGlobals,
  makePassingProbe,
  makePassingSample,
  makePassingScreenshotBytes,
} from './fixtures.mjs';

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
  for (let i = 0; i < 50 && !settled; i += 1) {
    drainRaf(1000 + i);
    await new Promise((r) => setTimeout(r, 0));
  }
  const { sample } = await promise;
  return { sample, globals };
}

test('m816 cli: --standalone/--embedded and --frozen-clock family parse as documented', () => {
  assert.deepEqual(
    (() => { const o = parseSampleArgs(['--standalone']); return [o.standalone, o.embedded]; })(),
    [true, false],
  );
  assert.deepEqual(
    (() => { const o = parseSampleArgs(['--embedded']); return [o.standalone, o.embedded]; })(),
    [true, false].map((v, i) => (i === 0 ? false : true)).reverse().reverse(), // [false, true] written plainly below
  );
  assert.equal(parseSampleArgs(['--embedded']).embedded, true);
  assert.equal(parseSampleArgs(['--embedded']).standalone, false);
  assert.equal(parseSampleArgs(['--no-embedded']).embedded, false);
  assert.equal(parseSampleArgs(['--no-embedded']).standalone, true);
  assert.equal(parseSampleArgs(['--no-standalone']).standalone, false);
  assert.equal(parseSampleArgs(['--no-standalone']).embedded, true);
  // Last flag wins.
  assert.equal(parseSampleArgs(['--standalone', '--embedded']).embedded, true);
  assert.equal(parseSampleArgs(['--embedded', '--standalone']).embedded, false);
  // Bare flags consume nothing.
  const opts = parseSampleArgs(['--standalone', '--game', 'fruit-ninja']);
  assert.equal(opts.gameId, 'fruit-ninja');
  assert.deepEqual(parseSampleArgs(['--standalone', 'true']).positional, ['true']);
  // Unset stays unset (defaults resolve downstream, not at parse time).
  const bare = parseSampleArgs([]);
  assert.equal(bare.standalone, undefined);
  assert.equal(bare.embedded, undefined);
  assert.equal(bare.frozenClockMs, undefined);

  assert.equal(parseSampleArgs(['--frozen-clock', '250']).frozenClockMs, 250);
  assert.equal(parseSampleArgs(['--frozen-clock', '0']).frozenClockMs, 0);
  assert.equal(parseSampleArgs(['--frozen-clock', '3600000']).frozenClockMs, 3600000);
  assert.equal(parseSampleArgs(['--freeze-clock']).frozenClockMs, 0);
  assert.equal(parseSampleArgs(['--no-frozen-clock']).frozenClockMs, null);
  assert.throws(() => parseSampleArgs(['--frozen-clock', 'abc']), /--frozen-clock/);
  assert.throws(() => parseSampleArgs(['--frozen-clock', '-5']), /--frozen-clock/);
  assert.throws(() => parseSampleArgs(['--frozen-clock', '3600001']), /--frozen-clock/);
  assert.throws(() => parseSampleArgs(['--frozen-clock']), /missing value/);
  // --freeze-clock consumes nothing: the next token parses on its own.
  assert.equal(parseSampleArgs(['--freeze-clock', '--game', 'fruit-ninja']).gameId, 'fruit-ninja');
  assert.equal(parseFrozenClockArg('12.5'), 12.5);
  assert.match(formatSampleHelp(), /--standalone/);
  assert.match(formatSampleHelp(), /--frozen-clock/);
  assert.match(formatSampleHelp(), /--freeze-clock/);
});

test('m816 runner url: embedded=0 / frozen-clock only when requested', () => {
  const base = buildRunnerUrl('http://127.0.0.1:9', { gameId: 'brick-breaker' });
  assert.ok(!base.includes('embedded'), base);
  assert.ok(!base.includes('frozen-clock'), base);

  const standalone = buildRunnerUrl('http://127.0.0.1:9', { gameId: 'brick-breaker', standalone: true });
  assert.ok(standalone.includes('embedded=0'), standalone);

  const standalone2 = buildRunnerUrl('http://127.0.0.1:9', { gameId: 'brick-breaker', embedded: false });
  assert.ok(standalone2.includes('embedded=0'), standalone2);

  const embeddedDefault = buildRunnerUrl('http://127.0.0.1:9', { gameId: 'brick-breaker', embedded: true });
  assert.ok(!embeddedDefault.includes('embedded='), embeddedDefault);

  const frozen = buildRunnerUrl('http://127.0.0.1:9', { gameId: 'brick-breaker', frozenClockMs: 250 });
  assert.ok(frozen.includes('frozen-clock=250'), frozen);

  const frozenZero = buildRunnerUrl('http://127.0.0.1:9', { gameId: 'brick-breaker', frozenClockMs: 0 });
  assert.ok(frozenZero.includes('frozen-clock=0'), frozenZero);

  // Junk seeds never reach the URL (sanitised out at the URL layer).
  for (const junk of [-1, '250', Number.NaN, 3600001]) {
    const url = buildRunnerUrl('http://127.0.0.1:9', { gameId: 'brick-breaker', frozenClockMs: junk });
    assert.ok(!url.includes('frozen-clock'), `${String(junk)}: ${url}`);
  }
});

test('m816 runner page: embedded/frozen-clock query resolve with safe defaults', () => {
  const baseCfg = resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: {} });
  assert.equal(baseCfg.embedded, true);
  assert.equal(baseCfg.frozenClockMs, null);

  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { embedded: '0' } }).embedded, false);
  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { embedded: 'false' } }).embedded, false);
  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { embedded: 'off' } }).embedded, false);
  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { standalone: '1' } }).embedded, false);
  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { embedded: '1' } }).embedded, true);
  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { standalone: '0' } }).embedded, true);
  // Junk never disables (explicit-value opt-out only).
  for (const junk of ['maybe', '', 0, true]) {
    assert.equal(
      resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { embedded: junk } }).embedded,
      true,
      `embedded=${JSON.stringify(junk)}`,
    );
  }
  // Programmatic options resolve the same way.
  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', standalone: true, query: {} }).embedded, false);
  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', embedded: false, query: {} }).embedded, false);

  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { 'frozen-clock': '250' } }).frozenClockMs, 250);
  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { 'frozen-clock': '0' } }).frozenClockMs, 0);
  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { 'frozen-clock': '1' } }).frozenClockMs, 0);
  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { 'frozen-clock': 'true' } }).frozenClockMs, 0);
  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { 'frozen-clock': '12.5' } }).frozenClockMs, 12.5);
  // Junk / bare-flag values never pin, and a malformed number never snaps to 0.
  for (const junk of ['abc', '-5', '3600001', '', true, 250]) {
    assert.equal(
      resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { 'frozen-clock': junk } }).frozenClockMs,
      null,
      `frozen-clock=${JSON.stringify(junk)}`,
    );
  }
  // Programmatic numeric seed is sanitised.
  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', frozenClockMs: 500, query: {} }).frozenClockMs, 500);
  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', frozenClockMs: -1, query: {} }).frozenClockMs, null);

  const standaloneHtml = renderRunnerPage({ gameId: 'brick-breaker', baseUrl: 'http://127.0.0.1:1', query: { embedded: '0', 'frozen-clock': '250' } });
  assert.ok(standaloneHtml.includes('"embedded":false'), standaloneHtml);
  assert.ok(standaloneHtml.includes('"frozenClockMs":250'), standaloneHtml);

  const defaultHtml = renderRunnerPage({ gameId: 'brick-breaker', baseUrl: 'http://127.0.0.1:1', query: {} });
  assert.ok(defaultHtml.includes('"embedded":true'), defaultHtml);
  assert.ok(!defaultHtml.includes('frozenClockMs'), defaultHtml);
});

test('m816 browser-boot: standalone patches parent/top before game scripts; embedded default leaves them', async () => {
  const html = '<!doctype html><html><body><canvas id="c"></canvas><script>'
    + 'window.__embeddedAtBoot = (window.parent !== window);'
    + 'window.__topIsSelf = (window.top === window);'
    + 'if (window.__embeddedAtBoot) { window.__exitLabel = "返回游戏厅"; } else { window.__exitLabel = "退出游戏"; }'
    + '</script></body></html>';

  function factoryCapturingWindow() {
    return (input) => {
      const boot = createFakeBootFactory({ frames: 5 })(input);
      const init = boot.init.bind(boot);
      boot.init = async () => {
        await init();
        // Simulate the first game script evaluating through the runner evaluator.
        await input.options.evaluator(html.replace(/^[\s\S]*?<script>/, '').replace(/<\/script>[\s\S]*$/, ''), winRef, {});
      };
      return boot;
    };
  }
  const winRef = { window: null, self: null, globalThis: null };
  winRef.window = winRef;
  winRef.self = winRef;
  winRef.globalThis = winRef;
  const hostParent = { postMessage() {} };
  hostParent.window = hostParent;
  hostParent.self = hostParent;
  hostParent.parent = hostParent;
  hostParent.top = hostParent;
  winRef.parent = hostParent;
  winRef.top = hostParent;

  // Standalone: the game script observes a top-level window (Chrome parity).
  const standalone = factoryCapturingWindow();
  await bootWith(standalone, { standalone: true });
  assert.equal(winRef.__embeddedAtBoot, false);
  assert.equal(winRef.__topIsSelf, true);
  assert.equal(winRef.__exitLabel, '退出游戏');
  assert.equal(winRef.parent, winRef);
  assert.equal(winRef.top, winRef);

  // Reset to the embedded shape and boot embedded (default): unchanged.
  winRef.parent = hostParent;
  winRef.top = hostParent;
  delete winRef.__embeddedAtBoot;
  const embeddedBoot = factoryCapturingWindow();
  await bootWith(embeddedBoot, {});
  assert.equal(winRef.__embeddedAtBoot, true);
  assert.equal(winRef.__exitLabel, '返回游戏厅');
  assert.equal(winRef.parent, hostParent);

  // The direct helper is best-effort on frozen/junk windows.
  assert.equal(applyStandalonePresentationToVirtualWindow(null), false);
  const frozen = Object.freeze({});
  assert.equal(applyStandalonePresentationToVirtualWindow(frozen), false);
});

test('m816 browser-boot: embedded resolves on the sample; frozen clock forwards as virtualTime', async () => {
  // Default: embedded true, live clock (no virtualTime forwarded).
  const bare = createFakeBootFactory({ frames: 5 });
  const r1 = await bootWith(bare);
  assert.equal(r1.sample.embedded, true);
  assert.equal(r1.sample.frozenClockMs, null);
  assert.equal(bare.calls[0].options.virtualTime, undefined);

  // Standalone via embedded:false.
  const sa = createFakeBootFactory({ frames: 5 });
  const r2 = await bootWith(sa, { embedded: false });
  assert.equal(r2.sample.embedded, false);
  // Runner-owned boot keys are never clobbered.
  assert.equal(sa.calls[0].options.scriptErrors, 'throw');

  // Frozen-clock seed forwards as virtualTime.
  const frozen = createFakeBootFactory({ frames: 5 });
  const r3 = await bootWith(frozen, { frozenClockMs: 250 });
  assert.equal(frozen.calls[0].options.virtualTime, 250);
  assert.equal(r3.sample.frozenClockMs, 250);

  // Boolean shorthand pins at 0.
  const zero = createFakeBootFactory({ frames: 5 });
  const r4 = await bootWith(zero, { frozenClock: true });
  assert.equal(zero.calls[0].options.virtualTime, 0);
  assert.equal(r4.sample.frozenClockMs, 0);

  // Junk seeds never forward (live clock kept).
  for (const junk of [-1, '250', 3600001, Number.NaN]) {
    const f = createFakeBootFactory({ frames: 5 });
    const r = await bootWith(f, { frozenClockMs: junk });
    assert.equal(f.calls[0].options.virtualTime, undefined, String(junk));
    assert.equal(r.sample.frozenClockMs, null, String(junk));
  }

  // An explicit bootOptions.virtualTime wins over the top-level request.
  const nested = createFakeBootFactory({ frames: 5 });
  const r5 = await bootWith(nested, { frozenClockMs: 250, bootOptions: { virtualTime: 100 } });
  assert.equal(nested.calls[0].options.virtualTime, 100);
  assert.equal(r5.sample.frozenClockMs, 100);

  // The shared sanitiser contract (true -> 0, junk -> null).
  assert.equal(sanitizeBootFrozenClockMs(true), 0);
  assert.equal(sanitizeBootFrozenClockMs(0), 0);
  assert.equal(sanitizeBootFrozenClockMs(3600000), 3600000);
  assert.equal(sanitizeBootFrozenClockMs(3600001), null);
  assert.equal(sanitizeBootFrozenClockMs('250'), null);
  assert.equal(sanitizeFrozenClockMs(250), 250);
  assert.equal(sanitizeFrozenClockMs(true), null);
});

// --- Round 2: the frozen phase must hold through the REAL boot loop -------
// M816 r1 P1: `virtualTime` only seeds the boot clock; the first real host
// rAF timestamp (explicit tick candidate) supersedes it, so the pre-fix
// capture landed at real elapsed time. These tests drive the real
// `createAirGameBoot` (stub assembly + fake host, no Chrome) through
// `bootSampleInPage` with the page rAF drained at real-world timestamps
// (5000+) and assert every game-visible timestamp lands on the frozen
// sequence `250 + frameIndex * 16` instead.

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

async function bootRealSample({ frozenClockMs, minFrames = 3, bootOptionsExtra = {}, onTick = null } = {}) {
  const fakeHost = createFakeHost({ startTime: 9000 });
  const fakeEnv = createFakeEnv();
  const recording = createRecordingEvaluator();
  const { globals, drainRaf } = createFakePageGlobals();
  const createBoot = realBootFactory(fakeHost, fakeEnv);
  const promise = bootSampleInPage({
    globals,
    baseUrl: 'https://games.test/game/',
    createBoot,
    coreWasm: readCoreWasmBytes(),
    mode: 'dom-ui',
    minFrames,
    timeoutMs: 15000,
    ...(frozenClockMs !== undefined ? { frozenClockMs } : {}),
    bootOptions: {
      html: REAL_BOOT_HTML,
      evaluator: recording.evaluate,
      deps: { createAssembly: createStubAssemblyFactory() },
      ...bootOptionsExtra,
    },
  });
  let settled = false;
  let failure = null;
  promise.then(() => { settled = true; }, (err) => { settled = true; failure = err; });
  for (let i = 0; i < 120 && !settled; i += 1) {
    drainRaf(1000 + i * 16);
    if (onTick) onTick(i);
    await new Promise((r) => setTimeout(r, 0));
  }
  if (failure) throw failure;
  assert.ok(settled, 'real boot sample settled within the drain budget');
  const { sample, boot } = await promise;
  return { sample, boot, drainRaf, fakeHost };
}

async function drainPageFrames(drainRaf, count, startTs = 5000) {
  for (let i = 0; i < count; i += 1) {
    drainRaf(startTs + i * 16);
    await new Promise((r) => setTimeout(r, 0));
  }
}

test('m816 r2 real boot: frozen mode presents the seed sequence through start() (seed 250, host rAF at 5000+)', async () => {
  const { sample, boot, drainRaf } = await bootRealSample({ frozenClockMs: 250, minFrames: 3 });
  try {
    assert.equal(sample.frozenClockMs, 250);
    assert.equal(sample.frozenClockDriver, 'installed');
    assert.ok(sample.frozenClockFrames >= 3, `expected >= 3 synthesized ticks, got ${sample.frozenClockFrames}`);
    assert.ok(sample.frameCount >= 3);

    // The captured game-visible clock sits on the frozen sequence, not at
    // the real page time the host rAFs carried (1000+ / 5000+). The loop
    // keeps ticking after `ready`, so `boot.now()` may have advanced a
    // tick or two past the sampled `frozenClockFrames` count — but it must
    // stay on the `250 + n*16` lattice and far below host rAF time.
    const step = FROZEN_CLOCK_FRAME_STEP_MS;
    const nowAtCapture = boot.now();
    assert.ok(nowAtCapture >= 250, `frozen clock starts at the seed, got ${nowAtCapture}`);
    assert.equal((nowAtCapture - 250) % step, 0, `now() ${nowAtCapture} must sit on the frozen lattice`);
    assert.ok(nowAtCapture < 1000, `now() ${nowAtCapture} must not follow host rAF time (5000+)`);
    assert.equal(boot.window.performance.now(), nowAtCapture);
    const clock = boot.getDiagnostics().clock;
    assert.equal(clock.virtual, true);
    assert.equal((clock.timestamp - 250) % step, 0);
    assert.ok(clock.lastTickTimestamp >= 250 && clock.lastTickTimestamp < 1000);
    assert.equal(clock.lastTickTimestamp % step, 250 % step);

    // Game rAF callbacks driven by further real host frames keep receiving
    // consecutive frozen-sequence timestamps on the same lattice (the loop
    // keeps ticking past `ready`; the runner never stops it).
    const seen = [];
    boot.window.requestAnimationFrame(function loop(ts) {
      seen.push(ts);
      if (seen.length < 4) boot.window.requestAnimationFrame(loop);
    });
    await drainPageFrames(drainRaf, 8);
    assert.equal(seen.length, 4);
    for (let i = 0; i < seen.length; i += 1) {
      assert.equal((seen[i] - 250) % step, 0, `game rAF ts ${seen[i]} off the frozen lattice`);
      assert.ok(seen[i] >= 250 && seen[i] < 1000, `game rAF ts ${seen[i]} followed host time`);
      if (i > 0) assert.equal(seen[i] - seen[i - 1], step, 'consecutive presented frames step by exactly 16ms');
    }
    assert.ok(boot.now() >= seen[3], `boot clock stays on the frozen axis, got ${boot.now()}`);
    assert.ok(boot.now() < 5000, `boot clock must not follow host rAF time, got ${boot.now()}`);
  } finally {
    boot.dispose();
  }
});

test('m816 r2 real boot: unfrozen mode keeps real host timestamps (mutation guard)', async () => {
  const fakeHost = createFakeHost({ startTime: 9000 });
  const fakeEnv = createFakeEnv();
  const recording = createRecordingEvaluator();
  const { globals, drainRaf } = createFakePageGlobals();
  const createBoot = realBootFactory(fakeHost, fakeEnv);
  const promise = bootSampleInPage({
    globals,
    baseUrl: 'https://games.test/game/',
    createBoot,
    coreWasm: readCoreWasmBytes(),
    mode: 'dom-ui',
    minFrames: 3,
    timeoutMs: 15000,
    bootOptions: {
      html: REAL_BOOT_HTML,
      evaluator: recording.evaluate,
      deps: { createAssembly: createStubAssemblyFactory() },
    },
  });
  let settled = false;
  let failure = null;
  promise.then(() => { settled = true; }, (err) => { settled = true; failure = err; });
  for (let i = 0; i < 120 && !settled; i += 1) {
    drainRaf(1000 + i * 16);
    fakeHost.drainFrames(5000 + i * 16);
    await new Promise((r) => setTimeout(r, 0));
  }
  if (failure) throw failure;
  assert.ok(settled, 'unfrozen real boot sample settled');
  const { sample, boot } = await promise;
  try {
    assert.equal(sample.frozenClockMs, null);
    assert.equal(sample.frozenClockDriver, null);
    assert.ok(sample.frameCount >= 3, `expected >= 3 rendered frames, got ${sample.frameCount}`);
    // Live mode: the game-visible clock followed the real host rAF axis
    // (5000+), proving the frozen assertions above are not vacuous.
    assert.ok(boot.now() >= 5000, `live now() should track host rAF time, got ${boot.now()}`);
    assert.equal(boot.getDiagnostics().clock.virtual, false);
  } finally {
    boot.dispose();
  }
});

test('m816 r2 real boot: caller-supplied deps.requestFrame wins verbatim (recorded caller, no synthesis)', async () => {
  const callerFrames = new Map();
  let callerId = 0;
  const callerRequestFrame = (cb) => {
    callerId += 1;
    callerFrames.set(callerId, cb);
    return callerId;
  };
  const callerCancelFrame = (id) => { callerFrames.delete(id); };
  const driveCallerOnce = () => {
    const entries = [...callerFrames.values()];
    callerFrames.clear();
    for (const cb of entries) cb(7000);
  };
  const { sample, boot, drainRaf } = await bootRealSample({
    frozenClockMs: 250,
    minFrames: 1,
    onTick: driveCallerOnce,
    bootOptionsExtra: {
      deps: {
        createAssembly: createStubAssemblyFactory(),
        requestFrame: callerRequestFrame,
        cancelFrame: callerCancelFrame,
      },
    },
  });
  try {
    assert.equal(sample.frozenClockDriver, 'caller');
    assert.equal(sample.frozenClockFrames, 0, 'runner never synthesizes ticks for a caller loop');
    // The caller loop was registered with exactly the caller's function.
    assert.ok(callerFrames.size >= 1, 'boot loop registered through the caller requestFrame');
    // Driving the caller queue with real timestamps presents them verbatim
    // (caller semantics preserved; scrubbing is the caller's own choice).
    const seen = [];
    boot.window.requestAnimationFrame(function loop(ts) {
      seen.push(ts);
      if (seen.length < 2) boot.window.requestAnimationFrame(loop);
    });
    for (let i = 0; i < 4 && seen.length < 2; i += 1) {
      const entries = [...callerFrames.values()];
      callerFrames.clear();
      for (const cb of entries) cb(7000 + i * 16);
      await drainPageFrames(drainRaf, 1);
    }
    assert.deepEqual(seen, [7000, 7016]);
  } finally {
    boot.dispose();
  }
});

test('m816 r2 frozen driver: sequence, cancellation, dispose, and syncBootClock unit contract', () => {
  const scheduled = new Map();
  let hostId = 0;
  const driver = createFrozenFrameDriver({
    seed: 250,
    schedule: (cb) => { hostId += 1; scheduled.set(hostId, cb); return hostId; },
    cancelHostFrame: (id) => { scheduled.delete(id); },
  });
  const seen = [];
  const id1 = driver.requestFrame((ts) => seen.push(ts));
  const id2 = driver.requestFrame((ts) => seen.push(ts));
  driver.cancelFrame(id2);
  assert.equal(scheduled.size, 1, 'cancel drops the pending host frame');
  for (const cb of [...scheduled.values()]) cb(99999);
  scheduled.clear();
  assert.deepEqual(seen, [250], 'first tick presents the seed exactly, host timestamp ignored');
  assert.equal(driver.getStats().frameIndex, 1);
  assert.equal(driver.timestampForIndex(2), 282);

  // Junk seed sanitises to the 0-based sequence start.
  const zeroDriver = createFrozenFrameDriver({ seed: 'soon' });
  const zeroSeen = [];
  zeroDriver.requestFrame((ts) => zeroSeen.push(ts));
  assert.equal(zeroDriver.getStats().seed, null);
  assert.equal(zeroDriver.timestampForIndex(0), 0);
  zeroDriver.dispose();

  // syncBootClock scrubs a virtual boot to the next frozen instant and
  // fails soft on live/fake boots.
  const scrubbed = [];
  const fakeBoot = { setVirtualTime(ts) { scrubbed.push(ts); } };
  driver.syncBootClock(fakeBoot);
  assert.deepEqual(scrubbed, [266]);
  assert.equal(driver.syncBootClock({}), false);
  assert.equal(driver.syncBootClock(null), false);

  driver.dispose();
  assert.throws(() => driver.requestFrame(() => {}), /disposed|cannot/);
  assert.equal(driver.getStats().pending, 0);
  assert.ok(id1 > 0);
});

test('m816 poll: parseSamplePollValue carries embedded/frozenClockMs with junk normalised', () => {
  const good = parseSamplePollValue(JSON.stringify({
    present: true,
    ready: true,
    embedded: false,
    frozenClockMs: 250,
  }));
  assert.equal(good.embedded, false);
  assert.equal(good.frozenClockMs, 250);

  const junk = parseSamplePollValue(JSON.stringify({
    present: true,
    ready: true,
    embedded: 'no',
    frozenClockMs: 'later',
  }));
  assert.equal(junk.embedded, null);
  assert.equal(junk.frozenClockMs, null);

  const oob = parseSamplePollValue(JSON.stringify({
    present: true,
    ready: true,
    frozenClockMs: -5,
  }));
  assert.equal(oob.frozenClockMs, null);

  const absent = parseSamplePollValue(JSON.stringify({ present: true, ready: true }));
  assert.equal(absent.embedded, null);
  assert.equal(absent.frozenClockMs, null);
});

function reportFor(sample, options = {}) {
  return buildSampleReport({
    gameId: 'brick-breaker',
    baseUrl: sample.baseUrl,
    sample,
    probe: makePassingProbe(),
    screenshotBytes: makePassingScreenshotBytes(),
    consoleMessages: [],
    pageErrors: [],
  }, options);
}

test('m816 report: runnerConfig records the effective embedded/frozen-clock config', () => {
  // Defaults: embedded true, live clock, page-reported fields null.
  const bare = reportFor(makePassingSample());
  assert.equal(bare.runnerConfig.embedded, true);
  assert.equal(bare.runnerConfig.frozenClockMs, null);
  assert.equal(bare.embedded, null);
  assert.equal(bare.frozenClockMs, null);
  assert.equal(bare.pass, true);

  // Page-reported standalone + frozen seed win over empty CLI options.
  const page = makePassingSample();
  page.embedded = false;
  page.frozenClockMs = 250;
  const pageReport = reportFor(page);
  assert.equal(pageReport.runnerConfig.embedded, false);
  assert.equal(pageReport.runnerConfig.frozenClockMs, 250);
  assert.equal(pageReport.embedded, false);
  assert.equal(pageReport.frozenClockMs, 250);

  // A page-side embedded opt-in wins over a CLI --standalone.
  const embeddedPage = makePassingSample();
  embeddedPage.embedded = true;
  assert.equal(reportFor(embeddedPage, { standalone: true }).runnerConfig.embedded, true);

  // CLI options apply when the page published nothing.
  const cliReport = reportFor(makePassingSample(), { standalone: true, frozenClockMs: 500 });
  assert.equal(cliReport.runnerConfig.embedded, false);
  assert.equal(cliReport.runnerConfig.frozenClockMs, 500);

  // Junk seeds never land verbatim in the report.
  const junkPage = makePassingSample();
  junkPage.frozenClockMs = 'soon';
  const junkReport = reportFor(junkPage, {});
  assert.equal(junkReport.frozenClockMs, null);
  assert.equal(junkReport.runnerConfig.frozenClockMs, null);
  assert.equal(reportFor(makePassingSample(), { frozenClockMs: -1 }).runnerConfig.frozenClockMs, null);
  assert.equal(reportFor(makePassingSample(), { frozenClockMs: 3600001 }).runnerConfig.frozenClockMs, null);
});
