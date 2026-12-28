import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TransitionController,
  sampleAnimationTimeline,
} from '../../src/transition/timeline.mjs';

// M1256: CSS transition timeline driven-clock consistency for frozen captures.
//
// TransitionController._now(nowMs) resolution order under test:
//   1. explicit numeric nowMs argument (authoritative)
//   2. injected opts.clock() (authoritative)
//   3. frozen baseline: the last resolved time, unchanged by wall-clock drift
//   4. wall clock (performance.now()) — sampled ONCE, only to seed the baseline
//      when the caller never supplied any time
//
// A frozen screenshot runner (step-clock virtual time) must be able to drive
// transitions purely from passed-in virtual times: identical virtual dt must
// produce bit-identical progress no matter how far real wall time advances
// (mocked Date.now/performance.now jumps) between calls.
//
// Audit note (failing-first evidence): explicit-time and injected-clock arms
// already conformed — _now checks `typeof nowMs === 'number'` and
// `this.clock` before any wall read (Number.isFinite also rejects a
// null/undefined/non-number clock return), and
// TransitionTrack.valueAt/advance take nowMs as a pure parameter. The one
// unvalidated path was the wall-clock seed: a non-finite `performance.now()`
// sample was cached as `lastNowMs` unchecked, poisoning every later
// omitted-time resolution. The wall-validation test below is red before the
// fix; the remaining tests pin the conforming explicit/clock/frozen
// behaviour so the fix cannot regress it.

const LINEAR_1000 = { duration: 1000, easing: 'linear' };

function installWallMocks(nowMs) {
  const perf = globalThis.performance;
  const origDateNow = Date.now;
  let installed = false;
  if (perf && typeof perf.now === 'function') {
    Object.defineProperty(perf, 'now', {
      value: () => nowMs,
      writable: true,
      configurable: true,
    });
    installed = true;
  }
  Date.now = () => nowMs;
  return function restore() {
    if (installed) {
      // Remove the own shadowing property so the prototype performance.now
      // becomes visible again.
      try { delete perf.now; } catch { /* assignment fallback below */ }
      if (Object.prototype.hasOwnProperty.call(perf, 'now')) {
        // Still shadowed (delete refused): restore by assignment.
        try { perf.now = origDateNow; } catch { /* best effort */ }
      }
    }
    Date.now = origDateNow;
  };
}

// Run `fn` with both wall clocks pinned to `nowMs`; always restores in finally.
function withWallNow(nowMs, fn) {
  const restore = installWallMocks(nowMs);
  try {
    assert.equal(performance.now(), nowMs, 'mocked performance.now installed');
    assert.equal(Date.now(), nowMs, 'mocked Date.now installed');
    return fn();
  } finally {
    restore();
  }
}

// Brief real wall-clock delay (synchronous spin) so "after real wall-clock
// delay" is exercised with the genuine clock, not only with mocked jumps.
function spinWallMs(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { /* spin */ }
}

function freshView() {
  return new Float32Array(4);
}

test('explicit nowMs: identical virtual dt produces bit-identical progress after a real wall-clock delay and mocked wall jumps', () => {
  // Arm A: start at virtual 0, step to virtual 250.
  const viewA = freshView();
  const ctrlA = new TransitionController({ target: viewA });
  ctrlA.start(0, 0, 1, LINEAR_1000, 0);
  ctrlA.step(250);
  const valueA = viewA[0];
  assert.equal(valueA, 0.25);
  assert.equal(ctrlA.lastNowMs, 250);

  spinWallMs(15);

  // Arm B: same virtual schedule, but the wall clocks report a far-future
  // instant in between start and step. Explicit times must be unaffected.
  const viewB = freshView();
  const ctrlB = new TransitionController({ target: viewB });
  withWallNow(87654321, () => {
    ctrlB.start(0, 0, 1, LINEAR_1000, 0);
    ctrlB.step(250);
  });
  assert.ok(Object.is(viewB[0], valueA), `bit-identical progress: ${viewB[0]} === ${valueA}`);
  assert.equal(ctrlB.lastNowMs, 250, 'explicit time, not mocked wall time, anchors lastNowMs');

  // Arm C: same dt from a different explicit origin is also bit-identical.
  const viewC = freshView();
  const ctrlC = new TransitionController({ target: viewC });
  withWallNow(23456789, () => {
    ctrlC.start(0, 0, 1, LINEAR_1000, 5000);
    ctrlC.step(5250);
  });
  assert.ok(Object.is(viewC[0], valueA), 'same virtual dt from another origin is bit-identical');
});

test('injected clock: omitted-time step/currentValue follow the virtual clock and ignore jumped wall clocks', () => {
  let virtualNow = 1000;
  const view = freshView();
  const ctrl = new TransitionController({ target: view, clock: () => virtualNow });
  ctrl.start(0, 0, 1, LINEAR_1000, 1000);

  virtualNow = 1250;
  withWallNow(99999999, () => {
    ctrl.step(); // omitted time -> injected clock (1250), not wall (99999999)
    assert.equal(view[0], 0.25);
    assert.equal(ctrl.lastNowMs, 1250);
    assert.equal(ctrl.currentValue(0), 0.25, 'omitted-time probe also reads the injected clock');
  });

  virtualNow = 1500;
  ctrl.step();
  assert.equal(view[0], 0.5);
});

test('explicit nowMs beats an injected clock that disagrees', () => {
  const view = freshView();
  const ctrl = new TransitionController({ target: view, clock: () => 9999 });
  ctrl.start(0, 0, 1, LINEAR_1000, 1000);
  ctrl.step(1250); // explicit 1250 must win over clock() === 9999
  assert.equal(view[0], 0.25);
  assert.equal(ctrl.lastNowMs, 1250);
});

test('no-clock controller: first omitted-time call samples the wall once, later omitted calls stay frozen at that baseline', () => {
  const view = freshView();
  const ctrl = new TransitionController({ target: view });

  // First-ever resolution seeds the baseline from the (mocked) wall clock.
  withWallNow(4242, () => {
    ctrl.step();
    assert.equal(ctrl.lastNowMs, 4242, 'baseline seeded from wall clock on first resolution');
  });

  // Wall time then jumps far ahead; omitted-time calls must NOT drift with it.
  spinWallMs(15);
  withWallNow(98765432, () => {
    ctrl.step();
    assert.equal(ctrl.lastNowMs, 4242, 'omitted-time step stays frozen at the seeded baseline');
  });
});

test('no-clock controller: omitted-time start/step freeze at the seeded baseline instead of chasing wall-clock jumps', () => {
  const view = freshView();
  const ctrl = new TransitionController({ target: view });

  // Start with omitted time while the wall clock reads 1000: the transition
  // is scheduled at virtual 1000.
  withWallNow(1000, () => {
    ctrl.start(0, 1, LINEAR_1000); // (offset, toVal, spec) — omitted nowMs
  });
  assert.equal(ctrl.lastNowMs, 1000);
  assert.equal(view[0], 0);

  // The runner freezes virtual time; wall time races ahead (mocked jump).
  // An omitted-time step must still report progress at the frozen baseline
  // (elapsed 0), keeping a frozen screenshot at the start value rather than
  // a mid-transition displaced/transparent frame.
  withWallNow(1900, () => {
    ctrl.step();
    assert.equal(view[0], 0, 'frozen baseline: no progress from wall-clock jump');
    assert.equal(ctrl.lastNowMs, 1000);
    assert.equal(ctrl.currentValue(0), 0, 'omitted-time probe is frozen too');
    assert.equal(ctrl.activeCount, 1, 'transition still pending at frozen time');
  });

  // Explicit virtual time still advances it deterministically afterwards.
  ctrl.step(1250);
  assert.equal(view[0], 0.25);
  assert.equal(ctrl.lastNowMs, 1250);

  // And from then on the explicit value is the frozen baseline for omitted calls.
  withWallNow(5555555, () => {
    ctrl.step();
    assert.equal(view[0], 0.25, 'omitted step reuses last explicit time, not wall time');
  });
});

test('no-clock controller: omitted-time interruption samples the frozen baseline, not a wall-jumped midpoint', () => {
  const view = freshView();
  const ctrl = new TransitionController({ target: view });

  withWallNow(1000, () => {
    ctrl.start(0, 1, LINEAR_1000); // 0 -> 1 scheduled at frozen 1000
  });

  // Wall jumps to 1600 (would be 60% through if wall-driven). Retargeting
  // with omitted time must resume from the frozen-baseline value (0), so the
  // interruption instant is continuous at the frozen capture time.
  withWallNow(1600, () => {
    ctrl.start(0, 2, LINEAR_1000); // retarget 0 -> 2, omitted nowMs
    assert.equal(view[0], 0, 'no jump: interruption sampled at frozen baseline');
    assert.equal(ctrl.lastNowMs, 1000);
  });

  ctrl.step(1500); // 500ms of explicit virtual time into the retargeted run
  assert.equal(view[0], 1);
});

test('no-clock controller: setProperty/stepTyped omitted-time paths freeze at the seeded baseline', () => {
  const view = freshView();
  const ctrl = new TransitionController({
    target: view,
    fieldMap: { opacity: 0 },
    transitions: 'opacity 1000ms linear',
  });

  withWallNow(2000, () => {
    const track = ctrl.setProperty('opacity', 1, undefined); // omitted nowMs
    assert.ok(track, 'setProperty starts a transition');
    assert.equal(ctrl.lastNowMs, 2000);
  });

  withWallNow(3900, () => {
    ctrl.stepTyped(); // omitted time: must stay at frozen 2000
    assert.equal(view[0], 0, 'stepTyped does not chase wall time');
    assert.equal(ctrl.lastNowMs, 2000);
  });

  withWallNow(3900, () => {
    ctrl.step(2500); // explicit advance still works
    assert.equal(view[0], 0.5);
  });
});

test('sampleAnimationTimeline depends only on explicit elapsedMs, never on wall clocks', () => {
  const spec = { durationMs: 1000, iterations: 1, direction: 'normal', fillMode: 'both', easing: 'linear' };
  const before = sampleAnimationTimeline(spec, 250);
  withWallNow(77777777, () => {
    const during = sampleAnimationTimeline(spec, 250);
    assert.deepEqual(during, before, 'identical elapsedMs gives identical sample under jumped wall clocks');
  });
  assert.equal(before.progress, 0.25);
  assert.equal(before.easedProgress, 0.25);
});

test('resolution order: explicit nowMs, then injected clock, then frozen baseline — a null-returning clock is rejected, never masked', () => {
  // Bug reproduced (red before the fix): _now consulted the stale
  // `lastNowMs` baseline before validating the injected clock's return
  // value, so a clock returning null/undefined/non-number silently froze at
  // the previous time instead of throwing RangeError like NaN/Infinity do.
  let clockValue = 1000;
  const view = freshView();
  const ctrl = new TransitionController({ target: view, clock: () => clockValue });
  ctrl.start(0, 0, 1, LINEAR_1000, 1000);
  ctrl.step(1250); // explicit: baseline becomes 1250
  assert.equal(view[0], 0.25);
  assert.equal(ctrl.lastNowMs, 1250);

  for (const bad of [null, undefined, '1250', true]) {
    clockValue = bad;
    assert.throws(() => ctrl.step(), RangeError, `clock=${String(bad)} must throw, not reuse stale ${ctrl.lastNowMs}`);
    assert.equal(ctrl.lastNowMs, 1250, 'rejected clock read must not move the baseline');
    assert.equal(view[0], 0.25, 'rejected step wrote nothing');
  }

  // Null explicit nowMs means "omitted": the injected clock decides.
  clockValue = 1500;
  ctrl.start(0, 2, LINEAR_1000, null); // retarget at clock time 1500; interpolated value there is 0.5
  assert.equal(ctrl.lastNowMs, 1500);
  assert.equal(view[0], 0.5, 'interrupt instant continues from the interpolated value at clock time');
  ctrl.step(2000); // halfway through 0.5 -> 2
  assert.equal(view[0], 1.25);
});

test('wall fallback validates the sampled performance.now() like the injected-clock branch', () => {
  // Bug reproduced (red before the fix): only the wall-seed path skipped the
  // finite check the clock branch performs, so a broken performance.now()
  // shim was cached in lastNowMs and poisoned later resolutions.
  for (const bad of [NaN, Infinity, -Infinity, undefined, '1000']) {
    const ctrl = new TransitionController({ target: freshView() });
    withWallNow(bad, () => {
      assert.throws(() => ctrl.step(), RangeError, `performance.now()=${String(bad)}`);
      assert.throws(() => ctrl.step(), /performance\.now\(\) must return a finite number/, `performance.now()=${String(bad)}`);
    });
    assert.equal(ctrl.lastNowMs, null, 'rejected wall sample must not seed the baseline');
  }
});

test('wall mocks are restored after withWallNow (Date.now identity and performance.now live again)', () => {
  const origDateNow = Date.now;
  const mocked = 42424242;
  withWallNow(mocked, () => {
    assert.equal(Date.now(), mocked);
    assert.equal(performance.now(), mocked);
  });
  assert.strictEqual(Date.now, origDateNow, 'Date.now restored in finally');
  assert.notEqual(Date.now(), mocked);
  assert.notEqual(performance.now(), mocked, 'performance.now restored (prototype visible again)');
  assert.ok(Number.isFinite(performance.now()));
});
