import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EASE_CURVES,
  EASING_CUBIC_BEZIER,
  EASING_LINEAR,
  cubicBezier,
  parseEasing,
  resolveEasing,
} from '../../src/transition/easing.mjs';
import { TransitionController } from '../../src/transition/timeline.mjs';
import { ColorTransitionTrack } from '../../src/transition/color-tween.mjs';

// Independent cubic Bezier polynomial evaluation via De Casteljau's algorithm
// (linear interpolation of control polygon, not polynomial expansion).
function bezierDeCasteljau(p0, p1, p2, p3, u) {
  const lerp = (a, b) => a + (b - a) * u;
  const q0 = lerp(p0, p1);
  const q1 = lerp(p1, p2);
  const q2 = lerp(p2, p3);
  const r0 = lerp(q0, q1);
  const r1 = lerp(q1, q2);
  return lerp(r0, r1);
}

function bx(p, u) {
  return bezierDeCasteljau(0, p[0], p[2], 1, u);
}

function by(p, u) {
  return bezierDeCasteljau(0, p[1], p[3], 1, u);
}

// Independent x -> u oracle via bisection on Bx(u) (non-decreasing on [0,1]
// whenever x1,x2 in [0,1]), independent of easing.mjs solver internals.
function solveCubicXForY(params, progress) {
  if (progress === 0) return 0;
  if (progress === 1) return 1;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 200; i += 1) {
    const mid = (lo + hi) * 0.5;
    if (bx(params, mid) < progress) lo = mid;
    else hi = mid;
    if (hi - lo < 1e-16 && hi !== lo) break;
  }
  return (lo + hi) * 0.5;
}

function approx(actual, expected, tol, label) {
  assert.equal(Number.isFinite(actual), true, `${label || ''}: expected finite number, got ${actual}`);
  assert.ok(
    Math.abs(actual - expected) <= tol,
    `${label || ''}: expected ${expected} ± ${tol}, got ${actual} (error ${Math.abs(actual - expected)})`,
  );
}

test('CSS Easing convention: easing input is time (x coordinate), solving Bx(u)=time and returning By(u)', () => {
  const presets = {
    ease: [0.25, 0.1, 0.25, 1],
    'ease-in': [0.42, 0, 1, 1],
    'ease-out': [0, 0, 0.58, 1],
    'ease-in-out': [0.42, 0, 0.58, 1],
  };
  for (const [name, p] of Object.entries(presets)) {
    assert.deepEqual(Array.from(EASE_CURVES[name]), p, `EASE_CURVES['${name}'] exact control points`);
    const fn = parseEasing(name);
    assert.equal(fn.kind, EASING_CUBIC_BEZIER);
    assert.equal(fn.x1, p[0]);
    assert.equal(fn.y1, p[1]);
    assert.equal(fn.x2, p[2]);
    assert.equal(fn.y2, p[3]);
    assert.equal(fn(0), 0);
    assert.equal(fn(1), 1);

    // Independent Bezier inversion at non-trivial input times.
    for (const time of [0.05, 0.15, 0.3, 0.5, 0.7, 0.85, 0.95]) {
      const u = solveCubicXForY(p, time);
      approx(fn(time), by(p, u), 1e-9, `${name}(${time})`);
    }
  }

  // Known numeric reference: ease(0.5) is ~0.802403387584857, whereas By(0.5) = 0.5375.
  // A naive By(progress) implementation without x-inversion would return 0.5375.
  const easeFn = parseEasing('ease');
  approx(easeFn(0.5), 0.802403387584857, 1e-11, 'ease(0.5) exact reference');
  approx(by(presets.ease, 0.5), 0.5375, 1e-12, 'By(0.5) reference');
  assert.ok(Math.abs(easeFn(0.5) - by(presets.ease, 0.5)) > 0.25,
    'easing must invert Bx(u)=time; returning By(time) directly is a known bug');

  // Verify the inversion identity on asymmetric curves where u != time:
  // for parameter u, x = Bx(u), calling cubicBezier(...)(x) must give By(u).
  const asymmetricCurves = [
    [0, 1, 0.5, 1],
    [0.75, 0, 1, 0.5],
    [0.1, 0.9, 0.4, 0.1],
    [0.8, 0.1, 0.2, 0.9],
    [0, 0.5, 1, 0.5],
    [0.6, -0.3, 0.4, 1.4],
  ];
  for (const p of asymmetricCurves) {
    const fn = cubicBezier(...p);
    for (let i = 1; i < 100; i += 1) {
      const u = i / 100;
      const x = bx(p, u);
      const expectedY = by(p, u);
      approx(fn(x), expectedY, 1e-8, `cubic-bezier(${p}) at x=Bx(${u})`);
      if (Math.abs(x - u) > 0.02) {
        assert.ok(Math.abs(fn(x) - by(p, x)) > 1e-4,
          `test point must distinguish true x-inversion from naive By(x) for (${p}) u=${u}`);
      }
    }
  }
});

test('keyword presets linear/ease/ease-in/ease-out/ease-in-out equal exact cubic-bezier control points', () => {
  assert.equal(parseEasing('linear').kind, EASING_LINEAR);
  for (const t of [-0.25, 0, 0.137, 0.5, 0.999, 1, 1.25]) {
    assert.equal(parseEasing('linear')(t), t);
  }
  const expected = {
    ease: [0.25, 0.1, 0.25, 1],
    'ease-in': [0.42, 0, 1, 1],
    'ease-out': [0, 0, 0.58, 1],
    'ease-in-out': [0.42, 0, 0.58, 1],
  };
  for (const [kw, params] of Object.entries(expected)) {
    const kwFn = parseEasing(kw);
    const direct = cubicBezier(...params);
    const resolved = resolveEasing(kw);
    assert.equal(resolved, kwFn);
    for (let i = -5; i <= 15; i += 1) {
      const x = i / 10;
      approx(kwFn(x), direct(x), 1e-12, `${kw}(${x}) vs cubicBezier(${params})`);
    }
  }
  // EASE_CURVES objects and entries are frozen so callers cannot mutate global presets.
  assert.ok(Object.isFrozen(EASE_CURVES));
  for (const v of Object.values(EASE_CURVES)) assert.ok(Object.isFrozen(v));
});

test('cubic-bezier solver accuracy on steep, vertical-tangent, and near-inflection curves (regression non-divergence)', () => {
  // These specific inputs previously failed with large errors (up to 0.03) because
  // the solver exited on small x-residual or tiny slope without bounding y error:
  // - cubic-bezier(0, 100, 0, 100)(1e-12): x(t) ~ 3t^2 -> u ~ sqrt(1e-12/3) ~ 5.77e-7, y ~ 0.03.
  // - cubic-bezier(1, -50, 1, -50)(1 - 1e-12): mirrored near u=1, y ~ 0.98470164.
  const regressions = [
    { p: [0, 100, 0, 100], time: 1e-12, expected: 0.029997000001, tol: 1e-7 },
    { p: [0, 1, 0, 0], time: 1e-12, expected: 0.000299940004, tol: 1e-8 },
    { p: [1, -50, 1, -50], time: 1 - 1e-12, expected: 0.9847016427980404, tol: 1e-7 },
    { p: [1, -50, 0, 50], time: 0.5000001, expected: 0.3464996934503625, tol: 1e-8 },
    { p: [0.999999, -50, 0.000001, 50], time: 0.5000001, expected: 0.343261718946016, tol: 1e-7 },
    { p: [0.25, 0.1, 0.25, 1], time: 0.5, expected: 0.802403387584857, tol: 1e-12 },
  ];
  for (const { p, time, expected, tol } of regressions) {
    const fn = cubicBezier(...p);
    approx(fn(time), expected, tol, `regression cubic-bezier(${p})(${time})`);
  }

  // Large control magnitudes (Horner cancellation previously zeroed the t^3 term):
  // cubic-bezier(1, 1e15, 0, -1e15) at u=0.5 has exact x=0.5 and By(0.5) = 0.125.
  approx(cubicBezier(1, 1e15, 0, -1e15)(0.5), 0.125, 1e-9, 'huge opposed y control points at exact root u=0.5');

  // Flat-inflection curves: cubic-bezier(1,0,0,1) has x(u) = 3u^2 - 3u^3? No:
  // Bx(u) = 3(1-u)^2 u * 1 + u^3 = 3u - 6u^2 + 4u^3 = 0.5 + (2u-1)^3 / 2 -> exact x=0.5 at u=0.5.
  const flatInflect = cubicBezier(1, 0, 0, 1);
  assert.equal(flatInflect(0.5), 0.5);
  for (let i = 0; i <= 100; i += 1) {
    const x = i / 100;
    approx(flatInflect(x) + flatInflect(1 - x), 1, 1e-9, `inflection symmetry at ${x}`);
  }

  // Flat-inflection with asymmetric y derivative at inflection point:
  // cubic-bezier(1, -3, 0, 3): Bx(0.5)=0.5 and By(0.5) = 3*(0.25)*(0.5)*(-3) + 3*(0.5)*(0.25)*(3) + 0.125 = 0.125 exact.
  approx(cubicBezier(1, -3, 0, 3)(0.5), 0.125, 1e-12, 'cubic-bezier(1,-3,0,3)(0.5) exact By(0.5)');
  approx(cubicBezier(1, -50, 0, 50)(0.5), 0.125, 1e-12, 'cubic-bezier(1,-50,0,50)(0.5) exact By(0.5)');

  // Wide grid of steep / degenerate endpoint curves: finite everywhere in (0,1),
  // exact endpoints, and accuracy < 1e-6 against the independent oracle wherever
  // the condition number |By'/Bx'| at the root is moderate (<= 1e6) so float64 input
  // rounding itself cannot exceed 1e-6 in y.
  const boundaryX = [0, 1e-8, 1e-4, 0.5, 0.9999, 1 - 1e-8, 1];
  const ys = [-50, -2, -0.5, 0, 0.25, 0.75, 1, 1.5, 3, 50];
  let checked = 0;
  let globalMaxErr = 0;
  for (const x1 of boundaryX) {
    for (const x2 of boundaryX) {
      for (let yi = 0; yi < ys.length; yi += 2) {
        const y1 = ys[yi];
        const y2 = ys[yi + 1];
        const p = [x1, y1, x2, y2];
        const fn = cubicBezier(...p);
        assert.equal(fn(0), 0);
        assert.equal(fn(1), 1);
        const times = [1e-8, 1e-4, 0.01, 0.1, 0.25, 0.5, 0.75, 0.9, 0.99, 0.9999, 1 - 1e-8];
        for (const time of times) {
          const got = fn(time);
          assert.ok(Number.isFinite(got), `finite output for (${p}) at ${time}, got ${got}`);
          assert.ok(got > -200 && got < 250, `non-diverging output for (${p}) at ${time}: ${got}`);
          // Compute local slope ratio dy/dx at the true root u via De Casteljau derivative.
          const u = solveCubicXForY(p, time);
          const dxDu = 3 * ((1 - u) * (1 - u) * x1 + 2 * (1 - u) * u * (x2 - x1) + u * u * (1 - x2));
          const dyDu = 3 * ((1 - u) * (1 - u) * y1 + 2 * (1 - u) * u * (y2 - y1) + u * u * (1 - y2));
          const cond = Math.abs(dyDu) / Math.max(dxDu, 1e-30);
          if (cond <= 1e5) {
            const expected = by(p, u);
            const err = Math.abs(got - expected);
            if (err > globalMaxErr) globalMaxErr = err;
            approx(got, expected, 1e-6, `cubic-bezier(${p})(${time})`);
          }
          checked += 1;
        }
      }
    }
  }
  assert.equal(checked, 7 * 7 * 5 * 11);
  assert.ok(globalMaxErr < 1e-7, `global max error on well-conditioned steep samples ${globalMaxErr} < 1e-7`);
});

test('non-monotonic y curves (overshoot / back easing) invert x(t) and stay finite across [0,1]', () => {
  const curves = [
    [0.68, -0.55, 0.26, 1.55], // ease-in-out-back style: undershoots < 0 and overshoots > 1
    [0.34, 1.56, 0.64, 1], // ease-out-back: overshoots > 1
    [0.5, 1.5, 0.5, -0.5], // peaks > 1 early then dips < 0 late
    [0.25, 1.8, 0.75, -0.8], // two-sided overshoot
    [0, 2, 1, -1],
    [1, -1, 0, 2],
  ];
  for (const p of curves) {
    const fn = cubicBezier(...p);
    assert.equal(fn(0), 0);
    assert.equal(fn(1), 1);
    let sawBelowZero = false;
    let sawAboveOne = false;
    let sawDecrease = false;
    let sawIncreaseAfterDecrease = false;
    let prev = -1;
    let dir = 1;
    for (let i = 1; i < 500; i += 1) {
      const time = i / 500;
      const y = fn(time);
      assert.ok(Number.isFinite(y), `finite output for (${p}) at ${time}`);
      if (y < 0) sawBelowZero = true;
      if (y > 1) sawAboveOne = true;
      if (y < prev - 1e-6) {
        if (dir === 1 && prev > 0.05) sawDecrease = true;
        dir = -1;
      } else if (y > prev + 1e-6) {
        if (dir === -1) sawIncreaseAfterDecrease = true;
        dir = 1;
      }
      prev = y;
      // Independent check on points whose local slope ratio dy/dx is well-conditioned.
      const u = solveCubicXForY(p, time);
      const dxDu = 3 * ((1 - u) * (1 - u) * p[0] + 2 * (1 - u) * u * (p[2] - p[0]) + u * u * (1 - p[2]));
      const dyDu = 3 * ((1 - u) * (1 - u) * p[1] + 2 * (1 - u) * u * (p[3] - p[1]) + u * u * (1 - p[3]));
      if (Math.abs(dyDu) / Math.max(dxDu, 1e-30) <= 1e5) {
        approx(y, by(p, u), 1e-6, `non-monotonic cubic-bezier(${p})(${time})`);
      }
    }
    assert.ok(
      sawBelowZero || sawAboveOne || (sawDecrease && sawIncreaseAfterDecrease),
      `curve (${p}) exercises non-monotonic y behavior (below0=${sawBelowZero}, above1=${sawAboveOne}, dip=${sawDecrease}/${sawIncreaseAfterDecrease})`,
    );
  }
});

test('cubic-bezier out-of-range progress extends along endpoint tangents and never yields NaN at +/-Infinity', () => {
  // Finite tangent extension: cubic-bezier(0.5, 1, 0.5, 0) has y1/x1 = 2 at P0 and (1-y2)/(1-x2) = 2 at P3.
  const diamond = cubicBezier(0.5, 1, 0.5, 0);
  approx(diamond(-0.25), -0.5, 1e-12, 'lower tangent extension');
  approx(diamond(1.25), 1.5, 1e-12, 'upper tangent extension');

  // Vertical tangent saturation matches WebKit UnitBezier.h and WPT cubic-bezier-timing-functions-output.html:
  // cubic-bezier(0, -0.5, 1, -0.5) -> x1=0, y1!=0 -> slope 0 -> returns 0 for x < 0.
  const lowerVertical = cubicBezier(0, -0.5, 1, -0.5);
  assert.equal(lowerVertical(-0.2), 0);
  assert.equal(lowerVertical(-Infinity), 0);
  const upperVertical = cubicBezier(0, 1.5, 1, 1.5);
  assert.equal(upperVertical(1.2), 1);
  assert.equal(upperVertical(Infinity), 1);

  // Keyword presets at +/-Infinity follow the extended line and never return NaN
  // (previously 1 + 0 * Infinity produced NaN for ease and ease-out at +Infinity).
  // Tangent lines through endpoints per CSS Easing 1 §2.2.1:
  // - linear (slope 1 both ends): +-Infinity -> +-Infinity.
  // - ease (P1=(0.25,0.1) slope 0.4, P2=(0.25? no 0.25,1) slope 0): -Inf -> -Inf, +Inf -> 1.
  // - ease-in (P1=(0.42,0) horizontal tangent y=0, P3 tangent slope (1-0)/(1-0.42)): -Inf -> 0, +Inf -> +Inf.
  // - ease-out (P0 slope 1/0.58, horizontal tangent y=1 at P3): -Inf -> -Inf, +Inf -> 1.
  // - ease-in-out (horizontal tangents y=0 at P0 and y=1 at P3): -Inf -> 0, +Inf -> 1.
  const expectedInf = {
    linear: [-Infinity, Infinity],
    ease: [-Infinity, 1],
    'ease-in': [0, Infinity],
    'ease-out': [-Infinity, 1],
    'ease-in-out': [0, 1],
  };
  for (const [kw, [atNegInf, atPosInf]] of Object.entries(expectedInf)) {
    const fn = parseEasing(kw);
    assert.equal(fn(-Infinity), atNegInf, `${kw}(-Infinity)`);
    assert.equal(fn(Infinity), atPosInf, `${kw}(+Infinity)`);
    assert.ok(!Number.isNaN(atNegInf) && !Number.isNaN(atPosInf));
  }
});

test('cubic-bezier input validation and error types stay stable', () => {
  for (const bad of [[-0.01, 0, 0.5, 1], [1.01, 0, 0.5, 1], [0, 0, -0.01, 1], [0, 0, 1.01, 1]]) {
    assert.throws(() => cubicBezier(...bad), RangeError);
  }
  assert.throws(() => cubicBezier(NaN, 0, 1, 1), TypeError);
  assert.throws(() => cubicBezier(0, 0, Infinity, 1), TypeError);
  assert.throws(() => cubicBezier(0, 0, undefined, 1), TypeError);

  const fn = cubicBezier(0.25, 0.1, 0.25, 1);
  for (const bad of [NaN, '0.5', null, undefined, {}]) {
    assert.throws(() => fn(bad), TypeError);
  }
});

test('consumer domain check: timeline TransitionController and color-tween tracks pass time progress (x) to easing', () => {
  // cubic-bezier(0, 0.8, 1, 1): at local time 0.5, Bx(u)=0.5 occurs at u != 0.5? Compute independently.
  const p = [0.8, 0.2, 1, 0.9];
  const expectedAtHalf = by(p, solveCubicXForY(p, 0.5));
  assert.ok(Math.abs(expectedAtHalf - by(p, 0.5)) > 0.02, 'chosen curve distinguishes x-inversion from By(time)');

  const view = new Float32Array(2);
  const ctrl = new TransitionController({ target: view });
  ctrl.start(0, 0, 100, { duration: 200, easing: 'cubic-bezier(0.8, 0.2, 1, 0.9)' }, 0);
  ctrl.step(100); // local progress = 100 / 200 = 0.5 (time -> x coordinate)
  approx(view[0], 100 * expectedAtHalf, 1e-5, 'TransitionController passes local time progress into cubicBezier');

  // Color track uses the same easing functions on local progress.
  const rgba = new Float32Array(4);
  const colorTrack = new ColorTransitionTrack();
  colorTrack.configure(rgba, 0, [0, 0, 0, 1], [1, 1, 1, 1], {
    duration: 200,
    delay: 0,
    easingFn: cubicBezier(...p),
  }, 0);
  const out = [0, 0, 0, 0];
  colorTrack.sampleAt(100, out);
  approx(out[0], expectedAtHalf, 1e-5, 'ColorTransitionTrack red channel follows cubicBezier x-inversion');
});
