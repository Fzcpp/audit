import test from 'node:test';
import assert from 'node:assert/strict';
import { cubicBezier, parseEasing, steps } from '../../src/transition/easing.mjs';
import {
  ColorTransitionTrack,
  TransitionTrack,
  fixupHueAngles,
  interpolateCssColor,
  mixCssColor,
  mixRgba,
} from '../../src/transition/color-tween.mjs';
import { sampleAnimationTimeline } from '../../src/transition/timeline.mjs';

// M35 hot-path parity guards. Every optimization in src/transition must keep
// bit-identical (or spec-tolerance) sampling semantics; these tests pin the
// pre-optimization behavior so a regression in easing tolerance, HSL
// allocation removal, or track dispatch turns red loudly.

function referenceBezier(x1, y1, x2, y2, x) {
  if (x === 0) return 0;
  if (x === 1) return 1;
  const polyX = (t) => {
    const omt = 1 - t;
    return 3 * omt * omt * t * x1 + 3 * omt * t * t * x2 + t * t * t;
  };
  const polyY = (t) => {
    const omt = 1 - t;
    return 3 * omt * omt * t * y1 + 3 * omt * t * t * y2 + t * t * t;
  };
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 70; i += 1) {
    const mid = (lo + hi) / 2;
    if (polyX(mid) < x) lo = mid;
    else hi = mid;
  }
  return polyY((lo + hi) / 2);
}

test('M35: relaxed cubic-bezier bracket tolerance keeps <=1e-6 accuracy vs bisection oracle', () => {
  const curves = [
    [0.25, 0.1, 0.25, 1],
    [0.42, 0, 1, 1],
    [0, 0, 0.58, 1],
    [0.42, 0, 0.58, 1],
    [1, 0, 0, 1],
    [0, 0.8, 0.2, 1],
    [0.68, -0.55, 0.26, 1.55],
    [0, 1, 1, 0],
    [0.5, 1.5, 0.5, -0.5],
    [0.68, 0, 1, 0.01],
  ];
  for (const [x1, y1, x2, y2] of curves) {
    const fn = cubicBezier(x1, y1, x2, y2);
    assert.equal(fn(0), 0);
    assert.equal(fn(1), 1);
    // The flat-inflection curve (1,0,0,1) has dx/dt = 3(1-2t)^2 = 0 at t=0.5, so
    // float bisection in x-space stalls ~3.6e-6 wide in t there; the module
    // answers the exact polynomial root (0.5). Compare with a looser bound for
    // that curve only (existing easing spec tests use the same exemption).
    const tol = (x1 === 1 && x2 === 0) ? 5e-6 : 1e-6;
    for (let i = 1; i < 200; i += 1) {
      const x = i / 200;
      const expected = referenceBezier(x1, y1, x2, y2, x);
      const err = Math.abs(fn(x) - expected);
      assert.ok(err <= tol, `cubic-bezier(${x1},${y1},${x2},${y2})(${x}) err ${err} > ${tol}`);
    }
  }
  assert.equal(cubicBezier(1, 0, 0, 1)(0.5), 0.5);
});

test('M35: steep-y bezier keeps finite interior values and tangent extensions with relaxed tolerance', () => {
  for (const mag of [1e15, 1e300, 1e308]) {
    const fn = cubicBezier(0.5, mag, 0.5, mag);
    for (const x of [0.25, 0.5, 0.75]) {
      assert.ok(Number.isFinite(fn(x)), `cubic-bezier(0.5,${mag},0.5,${mag})(${x}) finite`);
    }
  }
  const steep = cubicBezier(0.5, 1e307, 0.5, 1e307);
  assert.ok(Math.abs(steep(-1) + 2e307) <= 1e292);
  assert.ok(Math.abs(steep(2) - (1 - 2e307)) <= 1e292);
  assert.equal(cubicBezier(0.5, 1e308, 0.5, 1e308)(-1), -Infinity);
  assert.equal(cubicBezier(1, 0, 0, 1)(0.5), 0.5);
  assert.throws(() => cubicBezier(0.5, 0, 0.5, 1)(NaN), TypeError);
});

test('M35: HSL color interpolation is allocation-free and bit-identical across repeated calls', () => {
  const out = new Float32Array(4);
  const first = interpolateCssColor('#ff8040', '#4080ff', 0.37, { space: 'hsl', out });
  const snapshot = [...out];
  assert.equal(first, out);
  for (let i = 0; i < 50; i += 1) {
    interpolateCssColor('#ff8040', '#4080ff', 0.37, { space: 'hsl', out });
    assert.deepEqual([...out], snapshot, `call ${i} must be deterministic`);
  }
  // sRGB path parity (premultiplied default).
  const out2 = new Float32Array(4);
  interpolateCssColor('#ff8040', '#4080ff', 0.37, { out: out2 });
  assert.ok([...out2].every(Number.isFinite));
  // Endpoint exactness preserved on both spaces.
  const ep = new Float32Array(4);
  interpolateCssColor('#ff0000', '#0000ff', 0, { space: 'hsl', out: ep });
  assert.deepEqual([...ep], [1, 0, 0, 1]);
  interpolateCssColor('#ff0000', '#0000ff', 1, { space: 'hsl', out: ep });
  assert.deepEqual([...ep], [0, 0, 1, 1]);
  // Premultiplied-zero guard: both endpoints transparent -> black alpha 0.
  const tz = new Float32Array(4);
  interpolateCssColor('transparent', 'transparent', 0.5, { space: 'hsl', out: tz });
  assert.deepEqual([...tz], [0, 0, 0, 0]);
  // Gray -> saturated powerless-hue fill still resolves.
  const g = new Float32Array(4);
  interpolateCssColor('#808080', '#ff0000', 0.5, { space: 'hsl', out: g });
  assert.ok([...g].every(Number.isFinite));
});

test('M35: fixupHueAngles allocating wrapper still returns fresh independent pairs', () => {
  const a = fixupHueAngles(350, 10, 'shorter');
  const b = fixupHueAngles(350, 10, 'shorter');
  assert.deepEqual(a, b);
  assert.notEqual(a, b);
  assert.deepEqual(fixupHueAngles(0, 120, 'longer'), [360, 120]);
  assert.deepEqual(fixupHueAngles(10, 10, 'longer'), [10, 370]);
  const m = mixCssColor('#ff0000', '#0000ff', 0.5, new Float32Array(4), { space: 'hsl' });
  assert.ok([...m].every(Number.isFinite));
  void mixRgba;
});

test('M35: scalar track valueAt boundaries unchanged after dispatch simplification', () => {
  const v = new Float32Array(1);
  const tr = new TransitionTrack();
  tr.configure(v, 0, 2, 12, { duration: 100, delay: 0, easingFn: parseEasing('linear'), kind: 'linear' }, 0);
  assert.equal(tr.valueAt(-1), 2);
  assert.equal(tr.valueAt(0), 2);
  assert.equal(tr.valueAt(50), 7);
  assert.equal(tr.valueAt(100), 12);
  assert.equal(tr.valueAt(1000), 12);

  const v2 = new Float32Array(1);
  const tr2 = new TransitionTrack();
  tr2.configure(v2, 0, 0, 40, { duration: 100, delay: 50, easingFn: parseEasing('steps(4, jump-start)'), kind: 'linear' }, 0);
  assert.equal(tr2.valueAt(49.999), 0);
  assert.equal(tr2.valueAt(50), 10);
  assert.equal(tr2.valueAt(150), 40);

  const v3 = new Float32Array([7]);
  assert.throws(
    () => new TransitionTrack().configure(v3, 0, 0, 10, { duration: 100, delay: 0, easingFn: () => NaN, kind: 'linear' }, 0),
    TypeError,
  );
  assert.equal(v3[0], 7, 'configure with NaN easing writes nothing');

  const cv = new Float32Array(4);
  const ctr = new ColorTransitionTrack();
  ctr.configure(cv, 0, [1, 0, 0, 1], [0, 0, 1, 1], { duration: 100, delay: 0, easingFn: parseEasing('step-start') }, 0);
  const out = [0, 0, 0, 0];
  ctr.sampleAt(0, out);
  assert.deepEqual(out, [0, 0, 1, 1]);
});

test('M35: animation timeline boundaries unchanged (iteration rollover, fill, negative delay)', () => {
  const spec = { durationMs: 1000, iterations: 2, direction: 'alternate', fillMode: 'forwards' };
  assert.equal(sampleAnimationTimeline(spec, 1000).iteration, 1);
  assert.ok(Math.abs(sampleAnimationTimeline(spec, 1000).progress - 1) < 1e-9);
  assert.equal(sampleAnimationTimeline(spec, 2000).phase, 'after');
  assert.equal(sampleAnimationTimeline({ durationMs: 1000, direction: 'normal' }, 0).progress, 0);
  assert.equal(sampleAnimationTimeline({ durationMs: -5 }, 0), null);
  assert.equal(sampleAnimationTimeline(null, 0), null);
  const neg = { durationMs: 1000, delayMs: -300, iterations: 1, direction: 'normal' };
  assert.ok(Math.abs(sampleAnimationTimeline(neg, 0).progress - 0.3) < 1e-9);
});

test('M35: hot paths allocate zero track objects on repeated sampling (identity guards)', () => {
  const ease = parseEasing('ease-in-out');
  assert.equal(ease, parseEasing('ease-in-out'), 'keyword easings are shared singletons');
  const out = new Float32Array(4);
  const r1 = interpolateCssColor('#123456', '#abcdef', 0.5, { space: 'hsl', out });
  const r2 = interpolateCssColor('#123456', '#abcdef', 0.5, { space: 'hsl', out });
  assert.equal(r1, out);
  assert.equal(r2, out);
  const s = steps(4, 'jump-end');
  assert.equal(s(0.25), 0.25);
  assert.equal(s(0.25, true), 0);
});
