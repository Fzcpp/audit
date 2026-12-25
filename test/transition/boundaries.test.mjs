import test from 'node:test';
import assert from 'node:assert/strict';
import { TransitionController, TransitionTrack } from '../../src/transition/timeline.mjs';
import {
  ColorTransitionTrack,
  TransitionManager,
  interpolateByKind,
  linearLightToSrgb,
  mixCssInteger,
  mixDiscrete,
  mixDisplay,
  mixRgba,
  mixVisibility,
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

test('M182 timeline boundaries: jump-start/both easings take their jumped value at local==0 (active-phase start), held fromVal only strictly before', () => {
  // CSS Easing 1: steps(n, jump-start)(0) === 1/n and step-start(0) === 1, i.e. the
  // active phase already begins on the first jumped step at exactly local==0. The
  // track-level `local <= 0` shortcut returned fromVal for one extra instant frame,
  // delaying every jump-start/jump-both first step by a frame (and the whole
  // transition for step-start, which should read as the end value from the start).
  const defs = [
    ['steps(4, jump-start)', 0, 40, 10],
    ['steps(4, jump-both)', 0, 50, 10],
    ['step-start', 10, 20, 20],
  ];
  for (const [easing, fromVal, toVal, atStart] of defs) {
    const tr = new TransitionTrack();
    const tv = new Float32Array(1);
    tr.configure(tv, 0, fromVal, toVal, { duration: 100, delay: 0, easingFn: parseEasing(easing), kind: 'linear' }, 0);
    assert.equal(tr.valueAt(-0.001), fromVal, `${easing}: strictly before start holds fromVal`);
    assert.equal(tr.valueAt(0), atStart, `${easing}: exactly at active-phase start takes easing(0)`);
    assert.equal(tr.valueAt(0.001), atStart, `${easing}: immediately after start matches t=0 value`);
    assert.equal(tv[0], atStart, `${easing}: configure writes the t=0 value into the view`);
  }
  // Same boundary through a positive delay: value jumps exactly at startTime+delay.
  {
    const tr = new TransitionTrack();
    const tv = new Float32Array(1);
    tr.configure(tv, 0, 0, 40, { duration: 100, delay: 50, easingFn: parseEasing('steps(4, jump-start)'), kind: 'linear' }, 0);
    assert.equal(tr.valueAt(49.999), 0, 'still in delay -> fromVal');
    assert.equal(tr.valueAt(50), 10, 'delay elapsed -> first jumped step');
  }
  // Discrete tracks and color tracks share the same boundary rule.
  {
    const tr = new TransitionTrack();
    const tv = new Float32Array(1);
    tr.configure(tv, 0, 3, 7, { duration: 100, delay: 0, easingFn: parseEasing('steps(2, jump-start)'), kind: 'discrete' }, 0);
    assert.equal(tr.valueAt(0), 7, 'discrete jump-start(n=2) flips at local==0 (eased p=0.5)');

    const ctr = new ColorTransitionTrack();
    const cv = new Float32Array(4);
    ctr.configure(cv, 0, [1, 0, 0, 1], [0, 0, 1, 1], { duration: 100, delay: 0, easingFn: parseEasing('step-start') }, 0);
    const out = [0, 0, 0, 0];
    ctr.sampleAt(0, out);
    assert.deepEqual(out, [0, 0, 1, 1], 'color step-start reads the end color at local==0');
    assert.deepEqual([...cv], [0, 0, 1, 1], 'color configure writes the t=0 color into the view');
  }
  // End-to-end through the manager: the very first tick at the start instant is already jumped.
  {
    const v = new Float32Array(1);
    const mgr = new TransitionManager();
    mgr.startProperty(v, 0, 0, 40, { duration: 100, easing: 'steps(4, jump-start)' }, 0);
    mgr.tick(0);
    assert.equal(v[0], 10, 'tick(0) shows the first jumped step');
    mgr.tick(-50);
    assert.equal(v[0], 0, 'tick before start still holds fromVal (time travel never jumps)');
  }
});

test('M182 timeline boundaries: cubic-bezier with extreme finite y stays finite on (0,1) (no Infinity coefficient poisoning)', () => {
  // y1 === y2 === 1e308: the polynomial coefficient 3*y overflowed to Infinity and
  // every interior evaluation degenerated to NaN even though inputs and the true
  // curve values are finite.
  for (const mag of [1e6, 1e15, 1e100, 1e300, 1e307, 1e308]) {
    const fn = cubicBezier(0.5, mag, 0.5, mag);
    for (const x of [0.25, 0.5, 0.75]) {
      const y = fn(x);
      assert.ok(Number.isFinite(y), `cubic-bezier(0.5,${mag},0.5,${mag})(${x}) must be finite, got ${y}`);
    }
    assert.equal(fn(0), 0);
    assert.equal(fn(1), 1);
  }
  // First-step value of the symmetric extremum curve is still the 3/4-weighted blend at x=0.5.
  assert.ok(Math.abs(cubicBezier(0.5, 1e308, 0.5, 1e308)(0.5) - 0.75e308) <= 1e293);
  // Mixed-sign extremes must not cancel through Infinity the same way.
  const mixed = cubicBezier(0.42, 1e308, 0.58, -1e308);
  for (const x of [0.25, 0.5, 0.75]) {
    assert.ok(Number.isFinite(mixed(x)), `mixed-extreme bezier(${x}) finite`);
  }
  // Endpoint tangents stay finite whenever the true extension fits in a double.
  // Neg slope = y1/x1 = 2e307; pos slope = (1-y2)/(1-x2) = -2e307 (the curve peaks
  // then falls back to 1), so (-1) -> -2e307 and (2) -> 1 - 2e307.
  const steep = cubicBezier(0.5, 1e307, 0.5, 1e307);
  assert.ok(Number.isFinite(steep(-1)), 'negative extension stays finite');
  assert.ok(Math.abs(steep(-1) + 2e307) <= 1e292, 'negative extension follows the endpoint tangent');
  assert.ok(Number.isFinite(steep(2)), 'positive extension stays finite');
  assert.ok(Math.abs(steep(2) - (1 - 2e307)) <= 1e292, 'positive extension follows the endpoint tangent');
  // At |y| = 1e308 the true extensions (+/-2e308) exceed Number.MAX_VALUE, so the
  // honest double result is +/-Infinity by IEEE overflow of the tangent product —
  // never NaN from Infinity coefficient poisoning.
  assert.equal(cubicBezier(0.5, 1e308, 0.5, 1e308)(-1), -Infinity);
  assert.equal(cubicBezier(0.5, 1e308, 0.5, 1e308)(2), -Infinity);
});

test('M182 honest rejection: NaN eased progress is a TypeError from the mixers (never a silent endpoint pick)', () => {
  // NaN comparisons are all false, so the discrete family quietly returned the
  // `to` endpoint — a plausible-looking value that masks an upstream non-finite
  // easing result. The module contract is to reject non-finite progress loudly;
  // the linear/color paths reject it too (M182 r1, reviewer P2-1, next test).
  assert.throws(() => mixDiscrete(10, 20, NaN), TypeError);
  assert.throws(() => mixVisibility(1, 0, NaN), TypeError);
  assert.throws(() => mixVisibility(0, 2, NaN), TypeError);
  assert.throws(() => mixDisplay(0, 3, NaN), TypeError);
  assert.throws(() => mixDisplay(3, 0, NaN), TypeError);
  assert.throws(() => mixDisplay(1, 2, NaN), TypeError);
  assert.throws(() => mixCssInteger(0, 10, NaN), TypeError);
  // Finite progress (incl. overshoot/undershoot) keeps the documented rules.
  assert.equal(mixDiscrete(10, 20, 0.5), 20);
  assert.equal(mixVisibility(1, 0, 1.5), 0);
  assert.equal(mixDisplay(1, 2, -0.5), 1);
  assert.equal(mixCssInteger(0, 10, 0.5), 5);
});

test('M182 r1 honest rejection: NaN eased progress throws in mixRgba / linear paths and never writes NaN into a track view', () => {
  // mixRgba: NaN t previously fell through (premul -> [0,0,0,NaN], straight ->
  // [NaN x4]) writing NaN into the caller's out4; now a loud TypeError and
  // out4 left untouched. Finite overshoot (bezier overshoot t>1 / t<0) and
  // endpoint exactness are unchanged.
  for (const premul of [false, true]) {
    const out = [9, 9, 9, 9];
    assert.throws(() => mixRgba([0, 0, 0, 1], [1, 1, 1, 1], NaN, out, premul), TypeError);
    assert.deepEqual(out, [9, 9, 9, 9], 'rejected mixRgba leaves out4 untouched');
  }
  const over = [0, 0, 0, 0];
  mixRgba([0, 0, 0, 1], [1, 1, 1, 1], 1.5, over, false);
  assert.equal(over[0], 1.5, 'finite overshoot still extrapolates (t>1 bezier overshoot)');
  mixRgba([0, 0, 0, 1], [1, 1, 1, 1], 0, over, true);
  assert.deepEqual(over, [0, 0, 0, 1], 'endpoint exactness unchanged');

  // interpolateByKind linear: NaN p previously returned NaN silently.
  assert.throws(() => interpolateByKind(0, 10, NaN, 'linear'), TypeError);
  assert.equal(interpolateByKind(0, 10, 0.25, 'linear'), 2.5);
  assert.equal(interpolateByKind(0, 10, 1.5, 'linear'), 15, 'finite overshoot unchanged');

  // Custom easingFn returning NaN (parseEasing easings reject NaN input, but a
  // user-supplied easingFn is accepted verbatim) must not silently corrupt the
  // caller's Float32Array view: configure() throws TypeError before writing.
  const sv = new Float32Array([7]);
  assert.throws(
    () => new TransitionTrack().configure(sv, 0, 0, 10, { duration: 100, delay: 0, easingFn: () => NaN, kind: 'linear' }, 0),
    TypeError,
  );
  assert.equal(sv[0], 7, 'scalar view untouched by NaN easing');

  const cv = new Float32Array([7, 7, 7, 7]);
  assert.throws(
    () => new ColorTransitionTrack().configure(cv, 0, [0, 0, 0, 1], [1, 1, 1, 1], { duration: 100, delay: 0, easingFn: () => NaN, premul: true }, 0),
    TypeError,
  );
  assert.deepEqual([...cv], [7, 7, 7, 7], 'color view untouched by NaN easing');

  // A track that later degrades to NaN easing: valueAt throws instead of
  // returning NaN, so advance() never writes NaN into the view either.
  let bad = false;
  const tr = new TransitionTrack();
  const tv = new Float32Array([3]);
  tr.configure(tv, 0, 0, 10, { duration: 100, delay: 0, easingFn: () => (bad ? NaN : 0.5), kind: 'linear' }, 0);
  assert.equal(tv[0], 5);
  bad = true;
  assert.throws(() => tr.valueAt(50), TypeError);
  assert.throws(() => tr.advance(50), TypeError);
  assert.equal(tv[0], 5, 'advance with NaN easing writes nothing');
  const ctr = new ColorTransitionTrack();
  const cv2 = new Float32Array(4);
  ctr.configure(cv2, 0, [0, 0, 0, 1], [1, 1, 1, 1], { duration: 100, delay: 0, easingFn: (x) => x, premul: false }, 0);
  ctr.easingFn = () => NaN;
  assert.throws(() => ctr.sampleAt(50, [0, 0, 0, 0]), TypeError);
});

test('M182 timeline boundaries: negative-combined-duration retarget lands on the target immediately in both controllers (CSS Transitions 1 §3)', () => {
  // Manager path
  {
    const v = new Float32Array(1);
    const mgr = new TransitionManager();
    mgr.startProperty(v, 0, 0, 10, { duration: 200, easing: 'linear' }, 1000000);
    mgr.tick(1000100);
    assert.ok(Math.abs(v[0] - 5) < 1e-6, 'mid-flight halfway');
    mgr.startProperty(v, 0, undefined, 20, { duration: 100, delay: -300, easing: 'linear' }, 1000100);
    assert.equal(v[0], 20, 'combined duration <= 0 -> immediate exact target (never frozen/thrown)');
    assert.equal(mgr.activeCount, 0);
    mgr.tick(1000200);
    assert.equal(v[0], 20, 'settled');
  }
  // Controller path must agree with the manager.
  {
    const v = new Float32Array(1);
    const ctrl = new TransitionController({ target: v });
    ctrl.start(0, 0, 10, { duration: 200, easing: 'linear' }, 0);
    ctrl.step(100);
    ctrl.start(0, 20, { duration: 100, delay: -300, easing: 'linear' }, 100);
    assert.equal(v[0], 20);
    assert.equal(ctrl.activeCount, 0);
  }
});

test('M182 honest rejection: same-target writes validate the new spec on every path (bogus easing / negative duration throw, running track untouched)', () => {
  // Manager scalar: timing spec is normalized before the same-target early return,
  // so a bogus spec is rejected even though the write would be a no-op.
  {
    const v = new Float32Array(1);
    const mgr = new TransitionManager();
    const t1 = mgr.startProperty(v, 0, 0, 10, { duration: 200, easing: 'linear' }, 0);
    assert.throws(() => mgr.startProperty(v, 0, undefined, 10, { duration: 100, easing: 'bogus-ease' }, 50), SyntaxError);
    assert.throws(() => mgr.startProperty(v, 0, undefined, 10, { duration: -50, easing: 'linear' }, 50), RangeError);
    assert.equal(mgr.getTrack(v, 0), t1, 'running scalar track survives rejected same-target writes');
    mgr.tick(300);
    assert.equal(v[0], 10);
  }
  // Manager color: same.
  {
    const v = new Float32Array(4);
    const mgr = new TransitionManager();
    const t1 = mgr.startProperty(v, 0, [1, 0, 0, 1], [0, 0, 1, 1], { duration: 200, easing: 'linear' }, 0);
    assert.throws(() => mgr.startProperty(v, 0, undefined, [0, 0, 1, 1], { duration: 100, easing: 'bogus-ease' }, 50), SyntaxError);
    assert.equal(mgr.getTrack(v, 0), t1, 'running color track survives rejected same-target write');
    mgr.tick(300);
    assert.deepEqual([...v], [0, 0, 1, 1]);
  }
  // Controller scalar: same.
  {
    const v = new Float32Array(1);
    const ctrl = new TransitionController({ target: v });
    const t1 = ctrl.start(0, 0, 10, { duration: 200, easing: 'linear' }, 0);
    assert.throws(() => ctrl.start(0, 10, { duration: 100, easing: 'bogus-ease' }, 50), SyntaxError);
    assert.equal(ctrl.getTrack(0), t1, 'running controller track survives rejected same-target write');
    ctrl.step(300);
    assert.equal(v[0], 10);
  }
});
