import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createValueCoreAdapter,
  VALUE_CORE_ADAPTER_ERROR,
} from '../../src/air-style/value-core-adapter.mjs';

const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(
    new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url))),
  ),
  {},
).exports;
const ADAPTER = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
const evaluateTimingFunction = (spec, progress, options) => ADAPTER.evaluateTimingFunction(spec, progress, options);
const parseTransitionLonghands = (decls) => ADAPTER.parseTransitionLonghands(decls);

function approx(actual, expected, eps = 1e-6, msg) {
  assert.equal(typeof actual, 'number', `expected number, got ${actual} (${msg || ''})`);
  assert.ok(Number.isFinite(actual), `expected finite number, got ${actual} (${msg || ''})`);
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${actual} ≈ ${expected} (tol ${eps}) ${msg || ''}`);
}

// Independent cubic Bezier oracle (bisection on Bx(u) = x, then By(u)); not the kernel solver.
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

test('keyword easings match canonical cubic-bezier curves and CSS Easing definitions', () => {
  assert.equal(evaluateTimingFunction('linear', 0.37), 0.37);

  const expected = {
    ease: [0.25, 0.1, 0.25, 1],
    'ease-in': [0.42, 0, 1, 1],
    'ease-out': [0, 0, 0.58, 1],
    'ease-in-out': [0.42, 0, 0.58, 1],
  };
  for (const [kw, params] of Object.entries(expected)) {
    const ref = referenceBezier(...params);
    const directSpec = `cubic-bezier(${params.join(', ')})`;
    for (let i = 0; i <= 20; i += 1) {
      const x = i / 20;
      approx(evaluateTimingFunction(kw, x), ref(x), 1e-9, `${kw}(${x})`);
      approx(evaluateTimingFunction(kw, x), evaluateTimingFunction(directSpec, x), 1e-12, `${kw} vs ${directSpec} at ${x}`);
    }
  }

  // Keyword case-insensitivity and whitespace tolerance; empty spec means ease.
  assert.equal(evaluateTimingFunction('  EASE-IN-OUT  ', 0.5), evaluateTimingFunction('ease-in-out', 0.5));
  assert.equal(evaluateTimingFunction('ease-out', 0.42), evaluateTimingFunction('cubic-bezier(0, 0, 0.58, 1)', 0.42));
  assert.equal(evaluateTimingFunction('', 0.42), evaluateTimingFunction('ease', 0.42));
  assert.equal(evaluateTimingFunction('   ', 0.42), evaluateTimingFunction('ease', 0.42));
});

test('cubic-bezier exact endpoints f(0)=0, f(1)=1, monotonicity for x1,x2 in [0,1] and y1,y2 in [0,1]', () => {
  const coords = [0, 0.05, 0.13, 0.25, 0.42, 0.5, 0.58, 0.75, 0.87, 0.95, 1];
  let count = 0;
  for (const x1 of coords) {
    for (const x2 of coords) {
      for (const [y1, y2] of [[0, 1], [1, 0], [0.3, 0.7], [0, 0], [1, 1], [0.8, 0.2]]) {
        const spec = `cubic-bezier(${x1}, ${y1}, ${x2}, ${y2})`;
        assert.equal(evaluateTimingFunction(spec, 0), 0, `f(0) must be exact 0 for (${x1},${y1},${x2},${y2})`);
        assert.equal(evaluateTimingFunction(spec, 1), 1, `f(1) must be exact 1 for (${x1},${y1},${x2},${y2})`);
        // Monotonicity holds when y(t) monotonic; all listed y pairs are monotonic except (1,0) which dips non-monotonically.
        if (!(y1 > y2)) {
          let prev = -1e-12;
          for (let i = 0; i <= 100; i += 1) {
            const x = i / 100;
            const y = evaluateTimingFunction(spec, x);
            assert.ok(y >= prev - 1e-9, `non-monotonic at x=${x}: ${y} < ${prev}`);
            prev = y;
          }
        }
        count += 1;
      }
    }
  }
  assert.equal(count, 726);
});

test('cubic-bezier known midpoint values, symmetric curves, identity and degenerate endpoints', () => {
  // Symmetric ease-in-out and cubic-bezier(0.5, 0, 0.5, 1) hit exactly 0.5 at x=0.5.
  approx(evaluateTimingFunction('cubic-bezier(0.5, 0, 0.5, 1)', 0.5), 0.5, 1e-9);
  approx(evaluateTimingFunction('cubic-bezier(0.42, 0, 0.58, 1)', 0.5), 0.5, 1e-9);
  approx(evaluateTimingFunction('cubic-bezier(0.25, 0.1, 0.25, 1)', 0.5), 0.8024033876954126, 1e-9);

  // Linear equivalence along diagonal control points (0.5, 0.5).
  approx(evaluateTimingFunction('cubic-bezier(0.5, 0.5, 0.5, 0.5)', 0.37), 0.37, 1e-9);
  approx(evaluateTimingFunction('cubic-bezier(0.2, 0.2, 0.8, 0.8)', 0.73), 0.73, 1e-9);

  const cases = [
    [0.42, 0, 1, 1],
    [0, 0, 0.58, 1],
    [0.25, 0.1, 0.25, 1],
    [0.68, 0, 1, 0.01], // WPT discrete timing check curve
    [0.68, -0.55, 0.26, 1.55], // WPT easeInOutBack overshoot curve
    [0, 0.8, 0.2, 1],
    [0.5, 1, 0.5, 0],
  ];
  for (const params of cases) {
    const spec = `cubic-bezier(${params.join(',')})`;
    const ref = referenceBezier(...params);
    assert.equal(evaluateTimingFunction(spec, 0), 0);
    assert.equal(evaluateTimingFunction(spec, 1), 1);
    for (let i = 1; i < 100; i += 1) {
      const x = i / 100;
      approx(evaluateTimingFunction(spec, x), ref(x), 1e-6, `${spec} at ${x}`);
    }
  }

  // Flat x-inflection curve cubic-bezier(1,0,0,1): symmetric x1=1,y1=0,x2=0,y2=1 gives exact y(0.5)=0.5
  // and symmetric property f(x) + f(1-x) = 1 across the whole curve.
  const inflectSpec = 'cubic-bezier(1, 0, 0, 1)';
  assert.equal(evaluateTimingFunction(inflectSpec, 0.5), 0.5);
  for (let i = 1; i < 100; i += 1) {
    const x = i / 100;
    approx(
      evaluateTimingFunction(inflectSpec, x) + evaluateTimingFunction(inflectSpec, 1 - x),
      1,
      1e-9,
    );
  }

  // Degenerate flat tangents (x1=0 or x2=0) and overshooting curves still satisfy <1e-6 accuracy on [0,1].
  for (const params of [[0, 1, 0, 0], [1, 1, 1, 0], [0, 0, 0, 1], [1, 0, 1, 1], [0.5, -0.5, 0.5, 1.5]]) {
    const spec = `cubic-bezier(${params.join(', ')})`;
    const ref = referenceBezier(...params);
    for (let i = 1; i < 100; i += 1) {
      const x = i / 100;
      approx(evaluateTimingFunction(spec, x), ref(x), 1e-6, `degenerate ${spec} at ${x}`);
    }
  }

  // CSS Easing 1 §2.2.1 out-of-range extension along endpoint tangents:
  // cubic-bezier(0.5, 1, 0.5, 0): x2=0.5 < 1 -> tangent at P3 is (1-y2)/(1-x2) = 1/0.5 = 2 -> at x=1.5, y = 2.
  approx(evaluateTimingFunction('cubic-bezier(0.5, 1, 0.5, 0)', 1.5), 2, 1e-9);
  approx(evaluateTimingFunction('cubic-bezier(0.5, 1, 0.5, 0)', -0.5), -1, 1e-9); // tangent at P0: y1/x1 = 2 -> -0.5 * 2 = -1
  // Vertical tangent at boundary (x2=1, y2 != 1): CSS spec says extend along tangent which is vertical (infinite slope);
  // WPT timing-functions-output.html expects saturation to 1.0 for x > 1 (not Infinity/NaN).
  assert.equal(evaluateTimingFunction('cubic-bezier(0, 1.5, 1, 1.5)', 1.2), 1);
  // Non-finite progress is rejected by the live kernel (null), never NaN.
  assert.equal(evaluateTimingFunction('cubic-bezier(0, 1.5, 1, 1.5)', Infinity), null);
});

test('cubic-bezier rejects out-of-range x1/x2 and malformed inputs with null; strict mode throws INVALID_VALUE', () => {
  const badSpecs = [
    'cubic-bezier(-0.01, 0, 0.5, 1)',
    'cubic-bezier(1.0001, 0, 0.5, 1)',
    'cubic-bezier(0, 0, -0.1, 1)',
    'cubic-bezier(0, 0, 1.2, 1)',
    'cubic-bezier(-0.2, 0, 1, 1)',
    'cubic-bezier(0, 0, 1.5, 1)',
    'cubic-bezier(0, 0, 1)',
    'cubic-bezier(a, 0, 1, 1)',
    'cubic-bezier(NaN, 0, 1, 1)',
    'cubic-bezier(0, Infinity, 1, 1)',
    'cubic-bezier(0, 0, undefined, 1)',
    'not-an-easing',
    'linear(0, 1)', // linear() stops are outside the kernel easing grammar -> rejected
  ];
  for (const spec of badSpecs) {
    assert.equal(evaluateTimingFunction(spec, 0.5), null, `${spec} must be rejected`);
    assert.equal(parseTransitionLonghands({ transitionTimingFunction: spec }), null, `parseTransitionLonghands must reject ${spec}`);
    assert.throws(
      () => evaluateTimingFunction(spec, 0.5, { strict: true }),
      (err) => err.code === VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE,
      `${spec} strict mode must throw INVALID_VALUE`,
    );
  }
  for (const bad of [NaN, '0.5', null, undefined, {}, Infinity, -Infinity]) {
    assert.equal(evaluateTimingFunction('cubic-bezier(0.25, 0.1, 0.25, 1)', bad), null);
    assert.equal(evaluateTimingFunction('linear', bad), null);
  }
});

test('steps() implements complete CSS Easing 1 §2.3.1 semantics for all step positions', () => {
  // Reference algorithm straight from CSS Easing 1 §2.3.1 pseudocode (before flag false; the live
  // kernel evaluates without a before flag).
  function refSteps(count, pos, input) {
    let currentStep = Math.floor(input * count);
    if (pos === 'jump-start' || pos === 'start' || pos === 'jump-both') currentStep += 1;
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
      const spec = `steps(${n}, ${pos})`;
      assert.equal(parseTransitionLonghands({ transitionTimingFunction: spec }).timingFunction, spec);
      // Dense sweep across [-0.5, 1.5] including exact boundary points k/n.
      for (let k = -n; k <= 2 * n; k += 1) {
        const t = k / n;
        assert.equal(evaluateTimingFunction(spec, t), refSteps(n, pos, t), `${spec}(${t})`);
      }
      for (let i = 0; i <= 1000; i += 1) {
        const t = i / 1000;
        approx(evaluateTimingFunction(spec, t), refSteps(n, pos, t), 0, `${spec}(${t})`);
      }
    }
  }

  // Explicit point assertions for n=4:
  // jump-start / start: f(0)=0.25, f(0.25)=0.5, f(0.5)=0.75, f(0.75)=1, f(1)=1 (clamped)
  assert.equal(evaluateTimingFunction('steps(4, jump-start)', 0), 0.25);
  assert.equal(evaluateTimingFunction('steps(4, jump-start)', 0.25), 0.5);
  assert.equal(evaluateTimingFunction('steps(4, jump-start)', 0.5), 0.75);
  assert.equal(evaluateTimingFunction('steps(4, jump-start)', 0.75), 1);
  assert.equal(evaluateTimingFunction('steps(4, jump-start)', 1), 1);
  assert.equal(evaluateTimingFunction('steps(4, start)', 0), 0.25);
  assert.equal(evaluateTimingFunction('steps(4, start)', 0.25), 0.5);

  // jump-end / end (default): floor(t*4): t in [0,0.25) -> 0; at t=0.25 -> 1 (top).
  assert.equal(evaluateTimingFunction('steps(4, jump-end)', 0), 0);
  assert.equal(evaluateTimingFunction('steps(4, jump-end)', 0.24999), 0);
  assert.equal(evaluateTimingFunction('steps(4, jump-end)', 0.25), 0.25);
  assert.equal(evaluateTimingFunction('steps(4, jump-end)', 0.25001), 0.25);
  assert.equal(evaluateTimingFunction('steps(4, jump-end)', 0.9999), 0.75);
  assert.equal(evaluateTimingFunction('steps(4, jump-end)', 1), 1);
  assert.equal(evaluateTimingFunction('steps(4)', 0.5), evaluateTimingFunction('steps(4, jump-end)', 0.5));

  // jump-none: n=4 -> jumps = 3, values 0, 1/3, 2/3, 1; boundaries at 0.25, 0.5, 0.75.
  assert.equal(evaluateTimingFunction('steps(4, jump-none)', 0), 0);
  assert.equal(evaluateTimingFunction('steps(4, jump-none)', 0.24), 0);
  assert.equal(evaluateTimingFunction('steps(4, jump-none)', 0.25), 1 / 3);
  assert.equal(evaluateTimingFunction('steps(4, jump-none)', 0.5), 2 / 3);
  assert.equal(evaluateTimingFunction('steps(4, jump-none)', 0.75), 1);
  assert.equal(evaluateTimingFunction('steps(4, jump-none)', 1), 1);

  // jump-both: n=4 -> jumps=5, rises at both 0 and 1: 0->1/5, 0.25->2/5, ..., 1->1
  assert.equal(evaluateTimingFunction('steps(4, jump-both)', 0), 1 / 5);
  assert.equal(evaluateTimingFunction('steps(4, jump-both)', 0.25), 2 / 5);
  assert.equal(evaluateTimingFunction('steps(4, jump-both)', 0.75), 4 / 5);
  assert.equal(evaluateTimingFunction('steps(4, jump-both)', 1), 1);

  // Keywords step-start / step-end = steps(1, start) / steps(1, end)
  assert.equal(evaluateTimingFunction('step-start', 0), 1);
  assert.equal(evaluateTimingFunction('step-start', 0.999), 1);
  assert.equal(evaluateTimingFunction('step-end', 0), 0);
  assert.equal(evaluateTimingFunction('step-end', 0.999), 0);
  assert.equal(evaluateTimingFunction('step-end', 1), 1);
});

test('steps() invalid arguments are rejected by the kernel and live parsers', () => {
  const badSpecs = [
    'steps(0)',
    'steps(-2)',
    'steps(2.5)',
    'steps(1, jump-none)', // CSS Easing 1: jump-none requires n > 1
    'steps(3, sideways)',
    'steps(-3, end)',
    'steps(1.5, end)',
    'steps(3, bogus)',
    'steps()',
    'steps(3, end, extra)',
  ];
  for (const spec of badSpecs) {
    assert.equal(evaluateTimingFunction(spec, 0.5), null, `${spec} must be rejected`);
    assert.equal(parseTransitionLonghands({ transitionTimingFunction: spec }), null, `parseTransitionLonghands must reject ${spec}`);
  }

  // Live kernel preserves the authored steps() token spelling (no end -> steps(n) rewrite).
  assert.equal(parseTransitionLonghands({ transitionTimingFunction: 'steps(4, end)' }).timingFunction, 'steps(4, end)');
  assert.equal(parseTransitionLonghands({ transitionTimingFunction: 'steps(4)' }).timingFunction, 'steps(4)');
  assert.equal(parseTransitionLonghands({ transitionTimingFunction: 'steps(4, jump-end)' }).timingFunction, 'steps(4, jump-end)');
  assert.equal(parseTransitionLonghands({ transitionTimingFunction: 'steps(4, start)' }).timingFunction, 'steps(4, start)');
});

test('M123 easing boundaries: endpoints for every easing, monotonicity on samples, non-finite/non-numeric progress policy', () => {
  // cubic-bezier endpoints are exact for every curve (including overshooting y).
  const bezierCurves = [
    [0.25, 0.1, 0.25, 1], [0.42, 0, 1, 1], [0, 0, 0.58, 1], [0.42, 0, 0.58, 1],
    [0.68, -0.55, 0.26, 1.55], [1, 0, 0, 1], [0, 0, 0, 1], [1, 1, 1, 0], [0.5, 1.5, 0.5, -0.5],
  ];
  for (const params of bezierCurves) {
    const spec = `cubic-bezier(${params.join(', ')})`;
    assert.equal(evaluateTimingFunction(spec, 0), 0, `${spec}(0)`);
    assert.equal(evaluateTimingFunction(spec, 1), 1, `${spec}(1)`);
  }
  assert.equal(evaluateTimingFunction('linear', 0), 0);
  assert.equal(evaluateTimingFunction('linear', 1), 1);
  for (const kw of ['ease', 'ease-in', 'ease-out', 'ease-in-out']) {
    assert.equal(evaluateTimingFunction(kw, 0), 0, `${kw}(0)`);
    assert.equal(evaluateTimingFunction(kw, 1), 1, `${kw}(1)`);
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
      const spec = `steps(${n}, ${pos})`;
      assert.equal(evaluateTimingFunction(spec, 1), 1, `${spec}(1)`);
      assert.equal(evaluateTimingFunction(spec, 0), stepExpectedAt0[pos](n), `${spec}(0)`);
    }
  }
  assert.equal(evaluateTimingFunction('step-start', 0), 1);
  assert.equal(evaluateTimingFunction('step-end', 0), 0);
  assert.equal(evaluateTimingFunction('step-start', 1), 1);
  assert.equal(evaluateTimingFunction('step-end', 1), 1);

  // Monotonicity on sampled points for the standard curves. Overshooting back
  // curves are intentionally non-monotonic (documented exception) and excluded.
  for (const kw of ['linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out', 'step-start', 'step-end']) {
    let prev = -Infinity;
    for (let i = 0; i <= 200; i += 1) {
      const y = evaluateTimingFunction(kw, i / 200);
      assert.ok(y >= prev, `${kw} non-monotonic at x=${i / 200}: ${y} < ${prev}`);
      prev = y;
    }
  }
  for (const n of [1, 3, 5]) {
    for (const pos of ['jump-start', 'jump-end', 'jump-none', 'jump-both']) {
      if (pos === 'jump-none' && n < 2) continue;
      const spec = `steps(${n}, ${pos})`;
      let prev = -Infinity;
      for (let i = 0; i <= 200; i += 1) {
        const y = evaluateTimingFunction(spec, i / 200);
        assert.ok(y >= prev, `${spec} non-monotonic`);
        prev = y;
      }
    }
  }
  // Known non-monotonic exception: easeInOutBack undershoots below 0 and overshoots above 1.
  const backSpec = 'cubic-bezier(0.68, -0.55, 0.26, 1.55)';
  assert.ok(evaluateTimingFunction(backSpec, 0.1) < 0, `back undershoot at 0.1`);
  assert.ok(evaluateTimingFunction(backSpec, 0.9) > 1, `back overshoot at 0.9`);

  // Non-finite / non-numeric progress: the live kernel returns null for NaN,
  // +/-Infinity and non-numbers on every easing shape.
  for (const spec of ['linear', 'ease', 'cubic-bezier(0.5, 0.5, 0.5, 0.5)', 'steps(4, jump-end)']) {
    for (const bad of [NaN, Infinity, -Infinity, '0.5', undefined, null]) {
      assert.equal(evaluateTimingFunction(spec, bad), null, `${spec}(${String(bad)}) must be null`);
    }
  }
});

test('timing function list parsing splits on top-level commas only, preserving cubic-bezier/steps commas', () => {
  // The live animation shorthand parser owns comma-separated timing function lists.
  const list = ADAPTER.parseAnimationShorthand('a 1s ease, b 1s cubic-bezier(0.17, 0.67, 0.83, 0.67), c 1s steps(4, start), d 1s step-end, e 1s linear');
  assert.equal(list.length, 5);
  assert.deepEqual(list.map((r) => r.timingFunction), [
    'ease',
    'cubic-bezier(0.17, 0.67, 0.83, 0.67)',
    'steps(4, start)',
    'step-end',
    'linear',
  ]);
  assert.equal(ADAPTER.parseAnimationShorthand('a 1s cubic-bezier(0.1, 0.2, 0.3, 0.4)').timingFunction, 'cubic-bezier(0.1, 0.2, 0.3, 0.4)');
  assert.equal(ADAPTER.parseAnimationShorthand('a 1s ease,,b 1s linear'), null);
  assert.equal(ADAPTER.parseAnimationShorthand('a 1s cubic-bezier(0.17, 0.67'), null);
  assert.equal(ADAPTER.parseAnimationShorthand('a 1s ease, b 1s bogus'), null);

  // Token recognition through the live transition longhand parser.
  assert.notEqual(parseTransitionLonghands({ transitionTimingFunction: 'ease-in' }), null);
  assert.notEqual(parseTransitionLonghands({ transitionTimingFunction: 'cubic-bezier(0,0,1,1)' }), null);
  assert.equal(parseTransitionLonghands({ transitionTimingFunction: 'opacity' }), null);
  assert.equal(parseTransitionLonghands({ transitionTimingFunction: '200ms' }), null);
  assert.equal(parseTransitionLonghands({ transitionTimingFunction: '' }), null);
  assert.equal(parseTransitionLonghands({ transitionTimingFunction: '   ' }), null);
});
