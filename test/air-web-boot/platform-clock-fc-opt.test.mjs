import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

import * as current from '../../src/air-web-boot/platform.mjs';

const BASE_SHA = 'ab8841a04ba8dea0a0abfa7f72010018c4ba61b2';
const SRC_REL = 'src/air-web-boot/platform.mjs';

const baselineText = execFileSync('git', ['show', `${BASE_SHA}:${SRC_REL}`], {
  encoding: 'utf8',
  maxBuffer: 4 * 1024 * 1024,
});
const baselineUrl = `data:text/javascript;base64,${Buffer.from(baselineText.replace(/\r\n?/g, '\n'), 'utf8').toString('base64')}`;
const baseline = await import(baselineUrl);

const currentText = readFileSync(new URL('../../src/air-web-boot/platform.mjs', import.meta.url), 'utf8');

test('ADR-037/038 BOOTPLATFC: baseline sha pins pre-cleanup source and public API surface is unchanged', () => {
  assert.equal(BASE_SHA, 'ab8841a04ba8dea0a0abfa7f72010018c4ba61b2');
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.ok(baselineText.includes('catch {'), 'baseline contains the removed swallow catches');
  assert.equal(currentText.includes('\r'), false, 'source uses pure LF');
  assert.equal(/catch\s*\{/.test(currentText), false, 'no bare optional catch binding swallows remain');
  assert.equal(/from\s+['"]node:/.test(currentText), false, 'no node: imports');
  assert.equal(/(?<![\w$.])globalThis\b/.test(currentText.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')), false, 'no bare globalThis');

  assert.deepEqual(Object.keys(current).sort(), Object.keys(baseline).sort());
  for (const key of Object.keys(baseline)) {
    if (typeof baseline[key] === 'function') {
      assert.equal(current[key].length, baseline[key].length, `${key}.length unchanged`);
    }
  }
});

test('ADR-037/038 BOOTPLATFC: clock source throw fails closed typed with cause instead of baseline 0/last-instant fallback', () => {
  const rootCause = new Error('performance.now host mutation failure');
  let sourceValue = 120;
  let failSource = false;
  const source = () => {
    if (failSource) throw rootCause;
    return sourceValue;
  };

  const baseClock = baseline.createBootClock({ now: source });
  assert.equal(baseClock.now(), 120);
  failSource = true;
  assert.equal(baseClock.now(), 0, 'baseline swallowed source throw and fabricated 0 time before first tick');
  assert.deepEqual(baseClock.tick(), { timestamp: 0, advanced: true, deltaMs: 0 }, 'baseline source-failure tick substituted fabricated 0');

  failSource = false;
  const clock = current.createBootClock({ now: source });
  assert.equal(clock.now(), 120);
  failSource = true;
  for (const read of [() => clock.now(), () => clock.tick(), () => clock.rawNow(), () => clock.getStats()]) {
    assert.throws(read, (err) => err
      && err.name === 'AirWebBootError'
      && err.code === 'AIR_WEB_BOOT_CLOCK_SOURCE_FAILED'
      && err.cause === rootCause);
  }

  const nonFiniteCauseSource = current.createBootClock({ now: () => Number.NaN });
  assert.throws(() => nonFiniteCauseSource.now(), (err) => err
    && err.name === 'AirWebBootError'
    && err.code === 'AIR_WEB_BOOT_CLOCK_SOURCE_INVALID'
    && err.cause instanceof TypeError);
});

test('ADR-037/038 BOOTPLATFC: clock rAF platform fallback and last-candidate substitution are never invoked on host failure', () => {
  const rootCause = new Error('host performance.now threw');
  const host = {
    now() { throw rootCause; },
    getViewport() { return { width: 640, height: 480, dpr: 2 }; },
  };
  const queue = current.createFrameQueue();
  const platform = current.createBootPlatform(() => host, queue);
  assert.throws(() => platform.now(), (err) => err
    && err.name === 'AirWebBootError'
    && err.code === 'AIR_WEB_BOOT_HOST_FAILED'
    && err.cause === rootCause);

  let fallbackCalls = 0;
  const fallbackClock = {
    now() { fallbackCalls += 1; return 0; },
  };
  assert.throws(() => current.createBootPlatform(() => {
    throw rootCause;
  }, queue, fallbackClock), (err) => err
    && err.name === 'AirWebBootError'
    && err.code === 'AIR_WEB_BOOT_HOST_FAILED'
    && err.cause === rootCause);
  assert.equal(fallbackCalls, 0, 'fallback clock is NEVER invoked on host accessor failure');
});

test('ADR-037/038 BOOTPLATFC: host getViewport/now failures throw typed errors and never fall back to cached/default viewport or diagnostics', () => {
  const vpCause = new Error('surface lost during getViewport');
  const host = {
    getViewport() { throw vpCause; },
    publishDiagnostics() { throw vpCause; },
    readDiagnostics() { throw vpCause; },
  };
  let fallbackReturned = false;
  const fallbackVp = {
    get width() { return 999; },
    get height() { return 999; },
    get dpr() { return 1; },
  };

  try {
    const leaked = current.readPlatformViewport(host, fallbackVp);
    fallbackReturned = leaked.width === 999;
    assert.fail('readPlatformViewport must not return fallback when host.getViewport throws');
  } catch (err) {
    assert.equal(err && err.name, 'AirWebBootError');
    assert.equal(err.code, 'AIR_WEB_BOOT_VIEWPORT_INVALID');
    assert.equal(err.cause, vpCause);
  }
  assert.equal(fallbackReturned, false, 'fallback viewport is NEVER returned when host.getViewport throws');
  assert.throws(() => current.resolveInitialViewport(null, host), (err) => err
    && err.name === 'AirWebBootError'
    && err.code === 'AIR_WEB_BOOT_VIEWPORT_INVALID'
    && err.cause === vpCause);

  assert.throws(() => current.readPlatformViewport({ getViewport: () => ({ width: 0, height: 10, dpr: 1 }) }), (err) => err
    && err.code === 'AIR_WEB_BOOT_VIEWPORT_INVALID'
    && err.cause instanceof TypeError);

  const optionCause = new Error('viewport option function boom');
  const baseOption = baseline.resolveInitialViewport(() => { throw optionCause; }, null);
  assert.equal(baseOption.ok, false, 'baseline folded option function throw into ok:false');
  assert.throws(() => current.resolveInitialViewport(() => { throw optionCause; }, null), (err) => err
    && err.name === 'AirWebBootError'
    && err.code === 'AIR_WEB_BOOT_VIEWPORT_INVALID'
    && err.cause === optionCause);

  const diagPlatform = current.createBootPlatform(() => host, current.createFrameQueue());
  assert.throws(() => diagPlatform.publishDiagnostics({ frame: 1 }), (err) => err && err.code === 'AIR_WEB_BOOT_HOST_FAILED');
  assert.throws(() => diagPlatform.readDiagnostics(), (err) => err && err.code === 'AIR_WEB_BOOT_HOST_FAILED');
});

test('ADR-037/038 BOOTPLATFC: frame queue callback and frame loop rAF failures fail closed typed and never silently drop scheduled callbacks', () => {
  const cbCause = new Error('game rAF callback threw');
  const baseQueue = baseline.createFrameQueue();
  baseQueue.add(() => { throw cbCause; });
  assert.deepEqual(baseQueue.drain(16), { drained: 1, invoked: 1, errors: 1 }, 'baseline swallowed rAF callback throw into error count');

  const queue = current.createFrameQueue();
  queue.add(() => { throw cbCause; });
  assert.throws(() => queue.drain(16), (err) => err
    && err.name === 'AirWebBootError'
    && err.code === 'AIR_WEB_BOOT_FRAME_CALLBACK_FAILED'
    && err.cause === cbCause);
  assert.equal(queue.getStats().callbackErrors, 1);
  assert.equal(queue.size(), 0, 'failed callback is consumed once and not silently replayed');

  const rafCause = new Error('host requestAnimationFrame boom');
  let fallbackScheduled = 0;
  const loopHost = {
    requestFrame() { throw rafCause; },
    cancelFrame() {},
  };
  const loop = current.createFrameLoop(loopHost, {
    cancelFrame() { fallbackScheduled += 1; },
  }, () => {});
  assert.throws(() => loop.start(), (err) => err
    && err.name === 'AirWebBootError'
    && err.code === 'AIR_WEB_BOOT_HOST_FAILED'
    && err.cause === rafCause);
  assert.equal(loop.isActive(), false, 'loop stops deterministically on rAF scheduling failure');
  assert.equal(fallbackScheduled, 0, 'no fallback frame path was scheduled');

  const tickCause = new Error('loop tick boom');
  let reported = null;
  const pendingCbs = [];
  const drivenLoop = current.createFrameLoop({ requestFrame: () => 1, cancelFrame: () => {} }, {
    requestFrame(cb) { pendingCbs.push(cb); return pendingCbs.length; },
    cancelFrame() {},
  }, () => { throw tickCause; }, (err) => { reported = err; });
  drivenLoop.start();
  const cb = pendingCbs.shift();
  assert.throws(() => cb(33), (err) => err
    && err.name === 'AirWebBootError'
    && err.code === 'AIR_WEB_BOOT_FRAME_FAILED'
    && err.cause === tickCause);
  assert.equal(reported, tickCause, 'explicit onError channel receives original tick error');
  assert.equal(drivenLoop.isActive(), false, 'throwing tick stops loop instead of silently rescheduling');
  assert.equal(pendingCbs.length, 0, 'no new rAF callback was scheduled after tick failure');
});

test('ADR-037/038 BOOTPLATFC: L0 viewport normalization/coercion and virtual/hold clock semantics remain spec-correct without throwing', () => {
  assert.deepEqual(current.normalizeViewportInput({ innerWidth: '1024', innerHeight: '768', devicePixelRatio: '2' }), {
    width: 1024, height: 768, dpr: 2,
  });
  assert.deepEqual(current.normalizeViewportInput({ width: 320, height: 200 }), { width: 320, height: 200, dpr: 1 }, 'absent dpr uses spec default 1');
  assert.equal(current.normalizeViewportInput(null), null, 'non-object viewport input returns null');
  assert.equal(current.normalizeViewportInput({ width: -1, height: 100 }), null, 'non-positive width returns null');
  assert.deepEqual(current.normalizeViewportInput({ width: '640', height: '360' }), { width: 640, height: 360, dpr: 1 });

  assert.deepEqual(current.resolveInitialViewport({ width: 0, height: 10 }, null), {
    ok: false, reason: 'viewport must have positive width/height and dpr',
  });
  const baseViewport = current.readPlatformViewport({ now() { return 5; } });
  assert.deepEqual(baseViewport, { width: 800, height: 600, dpr: 1 }, 'host without getViewport uses documented default');

  let source = 1000;
  const live = current.createBootClock({ now: () => source, hold: true });
  live.tick(1000);
  live.holdAt(1000);
  source = 1048;
  assert.equal(live.now(), 1000, 'held clock stays frozen without consulting live source');
  source = 1064;
  assert.equal(live.releaseHold(1064).heldGapMs, 64);
  source = 1080;
  assert.deepEqual(live.tick(), { timestamp: 1016, advanced: true, deltaMs: 16 }, 'post-release live resume rebases by holdOffsetMs');

  const virt = current.createBootClock({ now: () => 500, virtual: true });
  assert.equal(virt.now(), 500, 'unseeded virtual clock memoizes first source read');
  assert.deepEqual(virt.setTime(200), { timestamp: 200, advanced: false, deltaMs: -300 });
  assert.equal(virt.tick(100).timestamp, 200, 'virtual rewinding tick clamps to scrubbed instant');
});
