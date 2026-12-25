import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EASING_CUBIC_BEZIER,
  EASING_LINEAR,
  EASING_STEPS,
  cubicBezier,
  isEasingToken,
  parseEasing,
  parseEasingList,
  parseTimingFunctionList,
  parseTimingFunctions,
  resolveEasing,
  splitTopLevelList,
  steps,
} from '../../src/transition/easing.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, '../../src/transition');

function approx(actual, expected, eps = 1e-6, msg) {
  assert.ok(Number.isFinite(actual), `expected finite number, got ${actual} (${msg || ''})`);
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${actual} ≈ ${expected} (tol ${eps}) ${msg || ''}`);
}

test('easing module and sources obey browser-safe pure JS / LF / no-eval contract', () => {
  for (const name of fs.readdirSync(SRC_DIR).filter((f) => f.endsWith('.mjs'))) {
    const raw = fs.readFileSync(path.join(SRC_DIR, name), 'utf8');
    assert.equal(raw.includes('\r'), false, `${name} must use LF only (no CR)`);
    assert.equal(/(^|\n)\s*import\s+[^;]*from\s+['"]node:/.test(raw), false, `${name} must not import node:*`);
    assert.equal(/import\s*\(\s*['"]node:/.test(raw), false, `${name} must not dynamic-import node:*`);
    assert.equal(raw.includes('eval('), false, `${name} must not contain eval(`);
    assert.equal(raw.includes('new Function'), false, `${name} must not contain new Function`);
  }
});

test('keyword easings match canonical cubic-bezier curves and CSS Easing definitions', () => {
  assert.equal(parseEasing('linear'), parseEasing('linear'));
  assert.equal(parseEasing('linear').kind, EASING_LINEAR);
  assert.equal(parseEasing('linear')(0.37), 0.37);

  const expected = {
    ease: [0.25, 0.1, 0.25, 1],
    'ease-in': [0.42, 0, 1, 1],
    'ease-out': [0, 0, 0.58, 1],
    'ease-in-out': [0.42, 0, 0.58, 1],
  };
  for (const [kw, params] of Object.entries(expected)) {
    const fn = parseEasing(kw);
    const ref = cubicBezier(...params);
    assert.equal(fn.kind, EASING_CUBIC_BEZIER);
    assert.equal(fn.css, kw);
    for (let i = 0; i <= 20; i += 1) {
      const x = i / 20;
      approx(fn(x), ref(x), 1e-9, `${kw}(${x})`);
    }
  }

  // Keyword case-insensitivity and whitespace tolerance.
  assert.equal(parseEasing('  EASE-IN-OUT  ').css, 'ease-in-out');
  assert.equal(resolveEasing('ease-out').css, 'ease-out');
  assert.equal(resolveEasing(null)(0.42), 0.42);
});

test('cubic-bezier exact endpoints f(0)=0, f(1)=1, monotonicity for x1,x2 in [0,1] and y1,y2 in [0,1]', () => {
  const coords = [0, 0.05, 0.13, 0.25, 0.42, 0.5, 0.58, 0.75, 0.87, 0.95, 1];
  let count = 0;
  for (const x1 of coords) {
    for (const x2 of coords) {
      for (const [y1, y2] of [[0, 1], [1, 0], [0.3, 0.7], [0, 0], [1, 1], [0.8, 0.2]]) {
        const fn = cubicBezier(x1, y1, x2, y2);
        assert.equal(fn(0), 0, `f(0) must be exact 0 for (${x1},${y1},${x2},${y2})`);
        assert.equal(fn(1), 1, `f(1) must be exact 1 for (${x1},${y1},${x2},${y2})`);
        // Monotonicity holds when y(t) monotonic; all listed y pairs are monotonic except (1,0) which dips non-monotonically.
        if (!(y1 > y2)) {
          let prev = -1e-12;
          for (let i = 0; i <= 100; i += 1) {
            const x = i / 100;
            const y = fn(x);
            assert.ok(y >= prev - 1e-9, `non-monotonic at x=${x}: ${y} < ${prev}`);
            prev = y;
          }
        }
        count += 1;
      }
    }
  }
  assert.ok(count > 700);
});

test('cubic-bezier known midpoint values, symmetric curves, identity and degenerate endpoints', () => {
  // Symmetric ease-in-out and cubic-bezier(0.5, 0, 0.5, 1) hit exactly 0.5 at x=0.5.
  approx(cubicBezier(0.5, 0, 0.5, 1)(0.5), 0.5, 1e-9);
  approx(cubicBezier(0.42, 0, 0.58, 1)(0.5), 0.5, 1e-9);
  approx(cubicBezier(0.25, 0.1, 0.25, 1)(0.5), 0.8024033876954126, 1e-9);

  // Linear equivalence along diagonal control points (0.5, 0.5).
  approx(cubicBezier(0.5, 0.5, 0.5, 0.5)(0.37), 0.37, 1e-9);
  approx(cubicBezier(0.2, 0.2, 0.8, 0.8)(0.73), 0.73, 1e-9);

  // Known value: ease-in cubic-bezier(0.42,0,1,1) at x=0.5 -> approx 0.2148437? Compute against WPT reference bisection oracle.
  function referenceBezier(x1, y1, x2, y2) {
    const xForT = (t) => {
      const omt = 1 - t;
      return 3 * omt * omt * t * x1 + 3 * omt * t * t * x2 + t * t * t;
    };
    const yForT = (t) => {
      const omt = 1 - t;
      return 3 * omt * omt * t * y1 + 3 * omt * t * t * y2 + t * t * t;
    };
    return (x) => {
      if (x === 0) return 0;
      if (x === 1) return 1;
      let minT = 0;
      let maxT = 1;
      for (let i = 0; i < 80; i += 1) {
        const guessT = (minT + maxT) / 2;
        if (x < xForT(guessT)) maxT = guessT;
        else minT = guessT;
      }
      return yForT(minT);
    };
  }

  const cases = [
    [0.42, 0, 1, 1],
    [0, 0, 0.58, 1],
    [0.25, 0.1, 0.25, 1],
    [0.68, 0, 1, 0.01], // WPT discrete timing check curve
    [0.68, -0.55, 0.26, 1.55], // WPT easeInOutBack overshoot curve
    [0, 0.8, 0.2, 1],
    // Note: (1,0,0,1) has non-monotonic x(t) (x rises to ~0.5 then comes back? x(t)=3t-6t^2+4t^3 has dx/dt = 3(1-2t)^2 >= 0, so x IS monotonic with flat inflection at t=0.5!).
    // Reference bisection with strict `<` compares float xForT(guessT) which equals x for many guesses around 0.5, biasing t upward by ~3.6e-6.
    // Verified separately below with exact polynomial root (symmetry gives t=0.5 -> y=0.5 exact).
    [0.5, 1, 0.5, 0],
  ];
  for (const params of cases) {
    const fn = parseEasing(`cubic-bezier(${params.join(',')})`);
    const ref = referenceBezier(...params);
    assert.equal(fn(0), 0);
    assert.equal(fn(1), 1);
    for (let i = 1; i < 100; i += 1) {
      const x = i / 100;
      approx(fn(x), ref(x), 1e-6, `cubic-bezier(${params}) at ${x}`);
    }
  }

  // Flat x-inflection curve cubic-bezier(1,0,0,1): symmetric x1=1,y1=0,x2=0,y2=1 gives exact y(0.5)=0.5
  // and symmetric property f(x) + f(1-x) = 1 across the whole curve.
  const inflect = cubicBezier(1, 0, 0, 1);
  assert.equal(inflect(0.5), 0.5);
  for (let i = 1; i < 100; i += 1) {
    const x = i / 100;
    approx(inflect(x) + inflect(1 - x), 1, 1e-9);
  }

  // Degenerate flat tangents (x1=0 or x2=0) and overshooting curves still satisfy <1e-6 accuracy on [0,1].
  for (const params of [[0, 1, 0, 0], [1, 1, 1, 0], [0, 0, 0, 1], [1, 0, 1, 1], [0.5, -0.5, 0.5, 1.5]]) {
    const fn = cubicBezier(...params);
    const ref = referenceBezier(...params);
    for (let i = 1; i < 100; i += 1) {
      const x = i / 100;
      approx(fn(x), ref(x), 1e-6, `degenerate cubic-bezier(${params}) at ${x}`);
    }
  }

  // CSS Easing 1 §2.2.1 out-of-range extension along endpoint tangents:
  // cubic-bezier(0.5, 1, 0.5, 0): x2=0.5 < 1 -> tangent at P3 is (1-y2)/(1-x2) = 1/0.5 = 2 -> at x=1.5, y = 2.
  approx(cubicBezier(0.5, 1, 0.5, 0)(1.5), 2, 1e-9);
  approx(cubicBezier(0.5, 1, 0.5, 0)(-0.5), -1, 1e-9); // tangent at P0: y1/x1 = 2 -> -0.5 * 2 = -1
  // Vertical tangent at boundary (x2=1, y2 != 1): CSS spec says extend along tangent which is vertical (infinite slope);
  // WPT timing-functions-output.html expects saturation to 1.0 for x > 1 (not Infinity/NaN).
  assert.equal(Number.isFinite(cubicBezier(0, 1.5, 1, 1.5)(1.2)), true);
});

test('cubic-bezier rejects out-of-range x1/x2 with RangeError and invalid numbers with TypeError', () => {
  assert.throws(() => cubicBezier(-0.01, 0, 0.5, 1), RangeError);
  assert.throws(() => cubicBezier(1.0001, 0, 0.5, 1), RangeError);
  assert.throws(() => cubicBezier(0, 0, -0.1, 1), RangeError);
  assert.throws(() => cubicBezier(0, 0, 1.2, 1), RangeError);
  assert.throws(() => parseEasing('cubic-bezier(-0.2, 0, 1, 1)'), RangeError);
  assert.throws(() => parseEasing('cubic-bezier(0, 0, 1.5, 1)'), RangeError);
  assert.throws(() => cubicBezier(NaN, 0, 1, 1), TypeError);
  assert.throws(() => cubicBezier(0, Infinity, 1, 1), TypeError);
  assert.throws(() => parseEasing('cubic-bezier(0, 0, 1)'), SyntaxError);
  assert.throws(() => parseEasing('cubic-bezier(a, 0, 1, 1)'), TypeError);
  assert.throws(() => parseEasing('not-an-easing'), SyntaxError);
  assert.throws(() => parseEasing('linear(0, 1)'), SyntaxError); // linear() stops not in spec scope -> syntax error
});

test('steps() implements complete CSS Easing 1 §2.3.1 semantics for all step positions', () => {
  // Reference algorithm straight from CSS Easing 1 §2.3.1 pseudocode.
  function refSteps(count, pos, input, before = false) {
    let currentStep = Math.floor(input * count);
    if (pos === 'jump-start' || pos === 'start' || pos === 'jump-both') currentStep += 1;
    if (before && (input * count) % 1 === 0) currentStep -= 1;
    if (input >= 0 && currentStep < 0) currentStep = 0;
    const jumps = pos === 'jump-none' ? count - 1 : (pos === 'jump-both' ? count + 1 : count);
    if (input <= 1 && currentStep > jumps) currentStep = jumps;
    return currentStep / jumps;
  }

  for (const n of [1, 2, 3, 4, 5, 10]) {
    const positions = n === 1
      ? ['start', 'end', 'jump-start', 'jump-end', 'jump-both']
      : ['start', 'end', 'jump-start', 'jump-end', 'jump-none', 'jump-both'];
    for (const pos of positions) {
      const fn = parseEasing(`steps(${n}, ${pos})`);
      assert.equal(fn.kind, EASING_STEPS);
      // Dense sweep across [-0.5, 1.5] including exact boundary points k/n.
      for (let k = -n; k <= 2 * n; k += 1) {
        const t = k / n;
        assert.equal(fn(t), refSteps(n, pos, t, false), `steps(${n},${pos})(${t}, before=false)`);
        assert.equal(fn(t, true), refSteps(n, pos, t, true), `steps(${n},${pos})(${t}, before=true)`);
      }
      for (let i = 0; i <= 1000; i += 1) {
        const t = i / 1000;
        approx(fn(t), refSteps(n, pos, t, false), 0);
      }
    }
  }

  // Explicit point assertions for n=4:
  // jump-start / start: f(0)=0.25, f(0.25)=0.5, f(0.5)=0.75, f(0.75)=1, f(1)=1 (clamped)
  const js = steps(4, 'jump-start');
  assert.equal(js(0), 0.25);
  assert.equal(js(0.25), 0.5);
  assert.equal(js(0.5), 0.75);
  assert.equal(js(0.75), 1);
  assert.equal(js(1), 1);
  assert.equal(js(0, true), 0); // before flag at t=0 returns bottom of first step (WPT)
  assert.equal(steps(4, 'start')(0, true), 0);
  assert.equal(steps(4, 'start')(0), 0.25);
  assert.equal(steps(4, 'start')(0.25, true), 0.25);

  // jump-end / end (default): CSS Easing 1 "at the exact point where a step occurs, the result is
  // conceptually the top of the step"; `before=true` returns the bottom of the step at exact step points.
  // floor(t*4): t in [0,0.25) -> 0; at t=0.25 -> 1 (top), before=true -> 0 (bottom).
  const je = steps(4, 'jump-end');
  assert.equal(je(0), 0);
  assert.equal(je(0.24999), 0);
  assert.equal(je(0.25), 0.25);
  assert.equal(je(0.25, true), 0);
  assert.equal(je(0.25001), 0.25);
  assert.equal(je(0.5, true), 0.25);
  assert.equal(je(0.9999), 0.75);
  assert.equal(je(1), 1);
  assert.equal(je(1, true), 0.75); // at t=1 with before flag -> bottom of last step (0.75)
  assert.equal(parseEasing('steps(4)')(0.5), je(0.5));

  // jump-none: holds 0 until t=1/3? For n=4: jumps = 3, values 0, 1/3, 2/3, 1; boundaries at 0.25, 0.5, 0.75.
  const jn = steps(4, 'jump-none');
  assert.equal(jn(0), 0);
  assert.equal(jn(0.24), 0);
  assert.equal(jn(0.25), 1 / 3);
  assert.equal(jn(0.5), 2 / 3);
  assert.equal(jn(0.75), 1);
  assert.equal(jn(1), 1);

  // jump-both: n=4 -> jumps=5, rises at both 0 and 1: 0->1/5, 0.25->2/5, ..., 1->1
  const jb = steps(4, 'jump-both');
  assert.equal(jb(0), 1 / 5);
  assert.equal(jb(0.25), 2 / 5);
  assert.equal(jb(0.75), 4 / 5);
  assert.equal(jb(1), 1);

  // Keywords step-start / step-end = steps(1, start) / steps(1, end)
  const ss = parseEasing('step-start');
  const se = parseEasing('step-end');
  assert.equal(ss(0), 1);
  assert.equal(ss(0, true), 0); // before-flag on step-start with positive delay hold
  assert.equal(ss(0.999), 1);
  assert.equal(se(0), 0);
  assert.equal(se(0.999), 0);
  assert.equal(se(1), 1);
  assert.equal(ss.css, 'step-start');
  assert.equal(se.css, 'step-end');
});

test('steps() invalid arguments throw RangeError/SyntaxError; canonical serialization rules', () => {
  assert.throws(() => steps(0), RangeError);
  assert.throws(() => steps(-2), RangeError);
  assert.throws(() => steps(2.5), RangeError);
  assert.throws(() => steps(1, 'jump-none'), RangeError); // CSS Easing 1: jump-none requires n > 1
  assert.throws(() => parseEasing('steps(1, jump-none)'), RangeError);
  assert.throws(() => steps(3, 'sideways'), RangeError);
  assert.throws(() => parseEasing('steps(0)'), RangeError);
  assert.throws(() => parseEasing('steps(-3, end)'), RangeError);
  assert.throws(() => parseEasing('steps(1.5, end)'), SyntaxError);
  assert.throws(() => parseEasing('steps(3, bogus)'), RangeError);

  // CSS Easing 1 §2.4 serialization: jump-end/end serialize as steps(n), others include position keyword.
  assert.equal(parseEasing('steps(4, end)').css, 'steps(4)');
  assert.equal(parseEasing('steps(4)').css, 'steps(4)');
  assert.equal(parseEasing('steps(4, jump-end)').css, 'steps(4, jump-end)');
  assert.equal(parseEasing('steps(4, start)').css, 'steps(4, start)');
});

test('M123 easing boundaries: endpoints for every exported easing, monotonicity on samples, non-finite/non-numeric progress policy', () => {
  // cubic-bezier endpoints are exact for every curve (including overshooting y).
  const bezierCurves = [
    [0.25, 0.1, 0.25, 1], [0.42, 0, 1, 1], [0, 0, 0.58, 1], [0.42, 0, 0.58, 1],
    [0.68, -0.55, 0.26, 1.55], [1, 0, 0, 1], [0, 0, 0, 1], [1, 1, 1, 0], [0.5, 1.5, 0.5, -0.5],
  ];
  for (const params of bezierCurves) {
    const fn = cubicBezier(...params);
    assert.equal(fn(0), 0, `cubic-bezier(${params})(0)`);
    assert.equal(fn(1), 1, `cubic-bezier(${params})(1)`);
  }
  assert.equal(parseEasing('linear')(0), 0);
  assert.equal(parseEasing('linear')(1), 1);
  for (const kw of ['ease', 'ease-in', 'ease-out', 'ease-in-out']) {
    assert.equal(parseEasing(kw)(0), 0, `${kw}(0)`);
    assert.equal(parseEasing(kw)(1), 1, `${kw}(1)`);
  }
  // steps(): f(1) === 1 for every position; f(0) is position-dependent by spec
  // (jump-start/jump-both/step-start start above 0) and documented here, not a bug.
  const stepExpectedAt0 = {
    'jump-start': (n) => 1 / n,
    start: (n) => 1 / n,
    'jump-end': () => 0,
    end: () => 0,
    'jump-none': () => 0,
    'jump-both': (n) => 1 / (n + 1),
  };
  for (const n of [1, 2, 4, 7]) {
    for (const pos of Object.keys(stepExpectedAt0)) {
      if (pos === 'jump-none' && n < 2) continue;
      const fn = steps(n, pos);
      assert.equal(fn(1), 1, `steps(${n}, ${pos})(1)`);
      assert.equal(fn(0), stepExpectedAt0[pos](n), `steps(${n}, ${pos})(0)`);
    }
  }
  assert.equal(parseEasing('step-start')(0), 1);
  assert.equal(parseEasing('step-end')(0), 0);
  assert.equal(parseEasing('step-start')(1), 1);
  assert.equal(parseEasing('step-end')(1), 1);

  // Monotonicity on sampled points for the standard curves. Overshooting back
  // curves are intentionally non-monotonic (documented exception) and excluded.
  for (const kw of ['linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out', 'step-start', 'step-end']) {
    const fn = parseEasing(kw);
    let prev = -Infinity;
    for (let i = 0; i <= 200; i += 1) {
      const y = fn(i / 200);
      assert.ok(y >= prev, `${kw} non-monotonic at x=${i / 200}: ${y} < ${prev}`);
      prev = y;
    }
  }
  for (const n of [1, 3, 5]) {
    for (const pos of ['jump-start', 'jump-end', 'jump-none', 'jump-both']) {
      if (pos === 'jump-none' && n < 2) continue;
      const fn = steps(n, pos);
      let prev = -Infinity;
      for (let i = 0; i <= 200; i += 1) {
        const y = fn(i / 200);
        assert.ok(y >= prev, `steps(${n}, ${pos}) non-monotonic`);
        prev = y;
      }
    }
  }
  // Known non-monotonic exception: easeInOutBack undershoots below 0 and overshoots above 1.
  const back = cubicBezier(0.68, -0.55, 0.26, 1.55);
  assert.ok(back(0.1) < 0, `back undershoot at 0.1: ${back(0.1)}`);
  assert.ok(back(0.9) > 1, `back overshoot at 0.9: ${back(0.9)}`);

  // Non-finite / non-numeric progress: NaN and non-numbers throw TypeError on every
  // exported easing shape; +/-Infinity follows each curve's documented extension.
  const guards = [parseEasing('linear'), parseEasing('ease'), cubicBezier(0.5, 0.5, 0.5, 0.5), steps(4, 'jump-end')];
  for (const fn of guards) {
    assert.throws(() => fn(NaN), TypeError);
    assert.throws(() => fn('0.5'), TypeError);
    assert.throws(() => fn(undefined), TypeError);
  }
  assert.equal(steps(4, 'jump-end')(Infinity), 1);
  assert.equal(steps(4, 'jump-end')(-Infinity), 0);
  assert.equal(parseEasing('linear')(Infinity), Infinity);
  assert.equal(cubicBezier(0.5, 0.5, 0.5, 0.5)(-Infinity), -Infinity);
});

test('parseTimingFunctionList splits on top-level commas only, preserving cubic-bezier/steps commas', () => {
  const css = 'ease, cubic-bezier(0.17, 0.67, 0.83, 0.67), steps(4, start), step-end , linear';
  const list = parseTimingFunctionList(css);
  assert.equal(list.length, 5);
  assert.deepEqual(list.map((f) => f.css), [
    'ease',
    'cubic-bezier(0.17, 0.67, 0.83, 0.67)',
    'steps(4, start)',
    'step-end',
    'linear',
  ]);
  assert.equal(parseTimingFunctions, parseTimingFunctionList);
  assert.equal(parseEasingList, parseTimingFunctionList);
  assert.deepEqual(parseTimingFunctionList(''), []);
  assert.deepEqual(parseTimingFunctionList('   '), []);
  assert.equal(parseTimingFunctionList('cubic-bezier(0.1, 0.2, 0.3, 0.4)').length, 1);

  assert.deepEqual(splitTopLevelList('a(1, 2), "x,y", b'), ['a(1, 2)', '"x,y"', 'b']);
  assert.throws(() => splitTopLevelList('a(1, 2'), SyntaxError);
  assert.throws(() => parseTimingFunctionList('ease,,linear'), SyntaxError);

  assert.equal(isEasingToken('ease-in'), true);
  assert.equal(isEasingToken('cubic-bezier(0,0,1,1)'), true);
  assert.equal(isEasingToken('opacity'), false);
  assert.equal(isEasingToken('200ms'), false);
});
