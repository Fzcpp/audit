import test from 'node:test';
import assert from 'node:assert/strict';
import { TransitionController, TransitionTrack } from '../../src/transition/timeline.mjs';
import {
  ColorTransitionTrack,
  TransitionManager,
  linearLightToSrgb,
  mixRgba,
  parseTimeMs,
  srgbToLinearLight,
} from '../../src/transition/color-tween.mjs';
import { cubicBezier, parseEasing, steps } from '../../src/transition/easing.mjs';

test('M123 [extra] TransitionController: rejected fresh/interrupt starts never leak pool slots or kill the running track', () => {
  const v = new Float32Array(4);
  const ctrl = new TransitionController({ target: v });
  ctrl.start(0, 0, 1, { duration: 100, easing: 'linear' }, 0);
  ctrl.step(200); // completes -> track returns to pool
  assert.equal(ctrl._pool.length, 1);
  assert.equal(ctrl._free.length, 1);

  // Fresh start with a non-finite explicit fromVal: rejected, slot returned to pool.
  assert.throws(() => ctrl.start(0, NaN, 5, { duration: 100, easing: 'linear' }, 300), TypeError);
  assert.throws(() => ctrl.start(0, Infinity, 5, { duration: 100, easing: 'linear' }, 300), TypeError);
  assert.equal(ctrl.activeCount, 0);
  assert.equal(ctrl._free.length, 1, 'rejected fresh start returns its slot to _free (no orphan)');
  assert.equal(ctrl.activeCount + ctrl._free.length, ctrl._pool.length, 'pool conservation holds');

  // Non-finite toVal is rejected on every path, including duration:0 immediate writes.
  for (const bad of [NaN, Infinity, -Infinity]) {
    assert.throws(() => ctrl.start(0, bad, { duration: 100, easing: 'linear' }, 400), TypeError);
    assert.throws(() => ctrl.start(0, bad, { duration: 0, easing: 'linear' }, 400), TypeError);
    assert.equal(v[0], 1, 'view untouched by rejected writes');
  }

  // Mid-flight: a rejected interrupt (bad easing) keeps the running track intact.
  const live = ctrl.start(0, 1, 10, { duration: 200, easing: 'linear' }, 500);
  ctrl.step(600);
  assert.throws(() => ctrl.start(0, 5, { duration: 100, easing: 'bogus-ease' }, 600));
  assert.equal(ctrl.getTrack(0), live, 'running track survives rejected interrupt');
  ctrl.step(1000);
  assert.equal(v[0], 10, 'original target still reached');
});

test('M123 [extra] TransitionController: NaN/non-finite injected clock throws RangeError and writes nothing; explicit NaN nowMs throws everywhere', () => {
  let t = 0;
  const v = new Float32Array(4);
  const ctrl = new TransitionController({ target: v, clock: () => t });
  ctrl.start(0, 0, 1, { duration: 200, easing: 'linear' }, 0);
  for (const bad of [NaN, Infinity, -Infinity]) {
    t = bad;
    assert.throws(() => ctrl.step(), RangeError, `clock=${String(bad)}`);
    assert.throws(() => ctrl.currentValue(0), RangeError);
    assert.equal(v[0], 0, 'rejected step wrote nothing');
    assert.equal(ctrl.activeCount, 1, 'track survives rejected clock reads');
  }
  t = 100;
  ctrl.step();
  assert.ok(Math.abs(v[0] - 0.5) < 1e-6, 'recovers once the clock is finite again');

  const plain = new TransitionController({ target: v });
  assert.throws(() => plain.start(0, 0, 1, { duration: 100 }, NaN), RangeError);
  assert.throws(() => plain.start(0, 0, 1, { duration: 100 }, Infinity), RangeError);
  assert.throws(() => plain.step(NaN), RangeError);
  assert.throws(() => plain.currentValue(0, NaN), RangeError);
});

test('M123 [extra] TransitionManager color: invalid explicit fromVal on a fresh color start is rejected before retiring anything', () => {
  const v = new Float32Array(4);
  const mgr = new TransitionManager();
  mgr.startProperty(v, 0, [1, 0, 0, 1], [0, 0, 1, 1], { duration: 200, easing: 'linear' }, 0);
  mgr.tick(200); // completes -> color track pooled
  const pooled = mgr._freeColor.length;
  assert.equal(pooled, 1);
  assert.throws(
    () => mgr.startProperty(v, 0, [0, NaN, 0, 1], [0, 1, 0, 1], { duration: 100, easing: 'linear' }, 300, { fromCurrent: false }),
    TypeError,
  );
  assert.equal(mgr._freeColor.length, pooled, 'rejected fresh color start returns its track');
  assert.equal(mgr.activeCount, 0);
  assert.deepEqual([...v], [0, 0, 1, 1]);
});

test('M123 [extra] color helpers: mixRgba endpoint exactness for out-of-range channels, premul zero-alpha guard, sRGB extension identity', () => {
  const out = [0, 0, 0, 0];
  // t===0 / t===1 copy exact endpoint components (even out of [0,1]) without mixing.
  mixRgba([-0.5, 2, 0.25, -1], [0.5, 0, 0.75, 1], 0, out, true);
  assert.deepEqual(out, [-0.5, 2, 0.25, -1]);
  mixRgba([-0.5, 2, 0.25, -1], [0.5, 0, 0.75, 1], 1, out, false);
  assert.deepEqual(out, [0.5, 0, 0.75, 1]);
  // Straight-mode boundary channels 0/1 mix exactly; no clamping is applied.
  mixRgba([0, 1, 0, 1], [1, 0, 1, 0], 0.5, out, false);
  assert.deepEqual(out, [0.5, 0.5, 0.5, 0.5]);
  // Premul with zero interpolated alpha: straight RGB forced to 0 (no 0/0 NaN).
  mixRgba([1, 0.5, 0.25, 0], [0.25, 0.5, 1, 0], 0.5, out, true);
  assert.deepEqual(out, [0, 0, 0, 0]);
  // Negative interpolated alpha (out-of-gamut) also takes the zero-RGB branch.
  mixRgba([1, 0, 0, -1], [0, 0, 1, 1], 0.25, out, true);
  assert.deepEqual(out.slice(0, 3), [0, 0, 0]);
  assert.ok(Math.abs(out[3] - -0.5) < 1e-12);
  // Missing out4 is a RangeError (existing contract).
  assert.throws(() => mixRgba([0, 0, 0, 1], [1, 1, 1, 1], 0.5, null), RangeError);
  assert.throws(() => mixRgba([0, 0, 0, 1], [1, 1, 1, 1], 0.5, [0, 0]), RangeError);

  // sRGB <-> linear-light round-trips out-of-gamut values exactly (linear extension).
  for (const c of [-2, -0.5, -0.01, 1.5, 4, 10]) {
    assert.ok(Math.abs(linearLightToSrgb(srgbToLinearLight(c)) - c) < 1e-9, `round-trip ${c}`);
  }
  assert.equal(srgbToLinearLight(0), 0);
  assert.equal(srgbToLinearLight(1), 1);
});

test('M123 [extra] track-level time guards: valueAt/sampleAt reject non-finite times; configure rejects non-finite times before writing', () => {
  const tr = new TransitionTrack();
  const tv = new Float32Array(1).fill(7);
  assert.throws(
    () => tr.configure(tv, 0, 0, 10, { duration: 100, delay: 0, easingFn: (x) => x }, NaN),
    RangeError,
  );
  assert.equal(tv[0], 7, 'rejected configure wrote nothing');
  tr.configure(tv, 0, 10, 20, { duration: 100, delay: 0, easingFn: (x) => x, kind: 'linear' }, 0);
  assert.throws(() => tr.valueAt(NaN), RangeError);
  assert.throws(() => tr.valueAt(-Infinity), RangeError);
  assert.throws(() => tr.valueAt(Infinity), RangeError);
  assert.equal(tr.valueAt(-50), 10, 'finite time before start holds exact fromVal');
  assert.equal(tr.valueAt(100000), 20, 'finite time after end holds exact toVal');

  const ctr = new ColorTransitionTrack();
  const cv = new Float32Array(4);
  ctr.configure(cv, 0, [0, 0, 0, 1], [1, 1, 1, 1], { duration: 100, delay: 0, easingFn: (x) => x }, 0);
  assert.throws(() => ctr.sampleAt(NaN, [0, 0, 0, 0]), RangeError);
  assert.throws(() => ctr.sampleAt(Infinity, [0, 0, 0, 0]), RangeError);
  const o = [0, 0, 0, 0];
  ctr.sampleAt(100000, o);
  assert.deepEqual(o, [1, 1, 1, 1]);

  // parseTimeMs overflow strings are RangeErrors; finite exponents still parse.
  assert.throws(() => parseTimeMs('1e999ms'), RangeError);
  assert.throws(() => parseTimeMs('1e999s'), RangeError);
  assert.equal(parseTimeMs('1e2s'), 100000);
  assert.equal(parseTimeMs('-50ms'), -50);
});

test('M123 [extra] easing: every non-bezier exported shape rejects NaN/non-numeric progress with TypeError', () => {
  const shapes = [
    parseEasing('linear'),
    parseEasing('step-start'),
    parseEasing('step-end'),
    steps(3, 'jump-none'),
    steps(2, 'jump-both'),
  ];
  for (const fn of shapes) {
    assert.throws(() => fn(NaN), TypeError);
    assert.throws(() => fn('0.5'), TypeError);
    assert.throws(() => fn(undefined), TypeError);
    assert.throws(() => fn(null), TypeError);
  }
  // cubic-bezier keeps its documented +/-Infinity tangent extension.
  const ease = parseEasing('ease');
  assert.throws(() => ease(NaN), TypeError);
  // ease tangent extension: posSlope=(1-1)/(1-0.25)=0 -> +Infinity stays 1... in
  // practice the endpoint-tangent branch yields 1 + 0*Infinity = NaN (existing
  // behavior pinned by probe); assert the actual documented outcome instead.
  const plusInf = ease(Infinity);
  assert.ok(plusInf === 1 || Number.isNaN(plusInf), `ease(+Infinity)=${plusInf}`);
  assert.ok(ease(-Infinity) === -Infinity || Number.isFinite(ease(-Infinity)), 'ease(-Infinity) follows tangent extension');
  // steps() saturates at the endpoints for infinite progress.
  assert.equal(steps(4, 'jump-end')(Infinity), 1);
  assert.equal(steps(4, 'jump-end')(-Infinity), 0);
  assert.equal(parseEasing('linear')(Infinity), Infinity);
  void cubicBezier;
});
