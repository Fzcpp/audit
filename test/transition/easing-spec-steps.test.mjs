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

// Independent CSS Easing 1 §2.3.1 step output algorithm (spec section "Output of a step easing function").
function specStepOutput(n, position, inputProgress) {
  const pos = position === 'start' ? 'jump-start' : (position === 'end' ? 'jump-end' : position);
  let currentStep = Math.floor(inputProgress * n);
  if (pos === 'jump-start' || pos === 'jump-both') currentStep += 1;
  if (inputProgress >= 0 && currentStep < 0) currentStep = 0;
  const jumps = pos === 'jump-none' ? n - 1 : (pos === 'jump-both' ? n + 1 : n);
  if (inputProgress <= 1 && currentStep > jumps) currentStep = jumps;
  return currentStep / jumps;
}

// Interval-based closed-form from CSS Easing 2 §2.3 and Level 1 §2.3.1 semantics for [0, 1]
// (before = false): [0, 1) is divided into n half-open intervals [k/n, (k+1)/n).
function specIntervalValueOnZeroOne(n, position, t) {
  const pos = position === 'start' ? 'jump-start' : (position === 'end' ? 'jump-end' : position);
  if (t === 1) return 1;
  const k = Math.floor(t * n);
  switch (pos) {
    case 'jump-start':
      // First interval [0, 1/n) has value 1/n; interval k has value (k+1)/n.
      return (k + 1) / n;
    case 'jump-end':
      // First interval [0, 1/n) has value 0; interval k has value k/n.
      return k / n;
    case 'jump-none':
      // Interval k of n has value k/(n-1): values run 0, 1/(n-1), ..., (n-2)/(n-1), 1!
      // There are n-1 rises (jumps) of size 1/(n-1), and the last value 1 holds on [(n-1)/n, 1].
      return k / (n - 1);
    case 'jump-both':
      // First interval has value 1/(n+1), step size 1/(n+1); at t=1 output is 1 = (n+1)/(n+1).
      return (k + 1) / (n + 1);
    default:
      throw new Error(`unexpected position ${position}`);
  }
}

const STEP_POSITIONS = ['jump-start', 'jump-end', 'jump-none', 'jump-both', 'start', 'end'];

test('steps(n, position) output values match CSS Easing spec across all keywords and boundaries', () => {
  for (const n of [1, 2, 3, 4, 5, 6, 8, 10, 20, 37]) {
    for (const pos of STEP_POSITIONS) {
      if (pos === 'jump-none' && n < 2) continue;
      const spec = `steps(${n}, ${pos})`;
      // Live parser accepts every spec-valid steps() token verbatim.
      assert.equal(parseTransitionLonghands({ transitionTimingFunction: spec }).timingFunction, spec);

      for (const t of [-0.35, -1 / (3 * n), 0, 0.37, 0.63, 1, 1.42, 2.5]) {
        assert.equal(evaluateTimingFunction(spec, t), specStepOutput(n, pos, t), `${spec}(${t})`);
      }
      for (let k = -2 * n; k <= 3 * n; k += 1) {
        const t = k / n;
        assert.equal(evaluateTimingFunction(spec, t), specStepOutput(n, pos, t), `${spec}(${t})`);
      }
    }
  }
});

test('steps interval values on [0,1] match exact half-open interval table (jump-start/end/none/both)', () => {
  for (const n of [2, 3, 4, 5, 7, 12]) {
    for (const pos of ['jump-start', 'start', 'jump-end', 'end', 'jump-none', 'jump-both']) {
      const spec = `steps(${n}, ${pos})`;
      for (let k = 0; k < n; k += 1) {
        const start = k / n;
        const mid = (k + 0.5) / n;
        const justBeforeEnd = ((k + 1) / n) - 1e-12;
        const expected = specIntervalValueOnZeroOne(n, pos, start);
        assert.equal(evaluateTimingFunction(spec, start), expected, `${spec} at interval start ${start} (k=${k})`);
        assert.equal(evaluateTimingFunction(spec, mid), expected, `${spec} at interval midpoint ${mid} (k=${k})`);
        // At exact boundary (k+1)/n, value must be top of next step (unless k+1 == n clamps).
        assert.equal(evaluateTimingFunction(spec, justBeforeEnd), expected, `${spec} just below boundary ${(k + 1) / n}`);
      }
      assert.equal(evaluateTimingFunction(spec, 1), 1, `${spec}(1) === 1`);
    }
  }
});

test('steps defaults and keyword aliases: steps(n) == steps(n, end) == steps(n, jump-end); step-start / step-end', () => {
  for (const n of [1, 2, 3, 4, 7, 16]) {
    assert.equal(parseTransitionLonghands({ transitionTimingFunction: `steps(${n})` }).timingFunction, `steps(${n})`);
    assert.equal(parseTransitionLonghands({ transitionTimingFunction: `steps(${n}, end)` }).timingFunction, `steps(${n}, end)`);
    assert.equal(parseTransitionLonghands({ transitionTimingFunction: `steps(${n}, jump-end)` }).timingFunction, `steps(${n}, jump-end)`);

    for (let i = -20; i <= 120; i += 1) {
      const t = i / 100;
      const expected = specStepOutput(n, 'jump-end', t);
      assert.equal(evaluateTimingFunction(`steps(${n})`, t), expected, `steps(${n})(${t})`);
      assert.equal(evaluateTimingFunction(`steps(${n}, end)`, t), expected, `steps(${n}, end)(${t})`);
      assert.equal(evaluateTimingFunction(`steps(${n}, jump-end)`, t), expected, `steps(${n}, jump-end)(${t})`);
    }
    // Explicit defaults match start / jump-start too.
    for (let i = -10; i <= 110; i += 1) {
      const t = i / 100;
      assert.equal(
        evaluateTimingFunction(`steps(${n}, start)`, t),
        evaluateTimingFunction(`steps(${n}, jump-start)`, t),
        `start == jump-start at ${t} for n=${n}`,
      );
    }

    // Case-insensitive keyword position and surrounding whitespace.
    assert.equal(evaluateTimingFunction(`STEPS(${n}, START)`, 0.05), evaluateTimingFunction(`steps(${n}, start)`, 0.05));
    assert.equal(evaluateTimingFunction(`steps(${n}, JUMP-BOTH)`, 0.05), evaluateTimingFunction(`steps(${n}, jump-both)`, 0.05));
  }

  // step-start = steps(1, start) = steps(1, jump-start); step-end = steps(1, end) = steps(1, jump-end).
  for (const t of [0, 1e-9, 0.25, 0.5, 0.999999, 1]) {
    assert.equal(evaluateTimingFunction('step-start', t), 1, `step-start(${t}) jumps to 1 immediately at t=0`);
    assert.equal(evaluateTimingFunction('step-start', t), evaluateTimingFunction('steps(1, start)', t));
    assert.equal(evaluateTimingFunction('step-start', t), evaluateTimingFunction('steps(1, jump-start)', t));
    if (t < 1) assert.equal(evaluateTimingFunction('step-end', t), 0, `step-end(${t}) holds 0 until t=1`);
    assert.equal(evaluateTimingFunction('step-end', t), evaluateTimingFunction('steps(1, end)', t));
    assert.equal(evaluateTimingFunction('step-end', t), evaluateTimingFunction('steps(1, jump-end)', t));
  }
  assert.equal(evaluateTimingFunction('step-start', -0.5), 0, 'step-start before t=0 (negative input progress) is floor(-0.5)+1 = 0');
  assert.equal(evaluateTimingFunction('step-end', -0.5), -1, 'step-end(-0.5) = floor(-0.5) = -1 per spec pseudocode for negative input progress');
  assert.equal(evaluateTimingFunction('step-end', 1), 1);

  // Whitespace and case-insensitivity of keyword names.
  assert.equal(evaluateTimingFunction('  STEP-START  ', 0), 1);
  assert.equal(evaluateTimingFunction('  STEP-END  ', 0.5), 0);
});

test('jump-none exact spec formula: n intervals of length 1/n, values k/(n-1) for k=0..n-1 (max interior value (n-2)/(n-1), reaches 1 at (n-1)/n)', () => {
  // Verified against CSS Easing 1 §2.3.1 (jumps = n - 1, currentStep = floor(t * n)) and
  // CSS Easing 2 §2.3 ("first interval has output 0, subsequent intervals rise by 1/(steps-1)")
  // plus WPT css/css-easing/step-jump-none.html (n=3: 0 for t in [0,1/3), 0.5 for [1/3,2/3), 1 for [2/3,1]).
  assert.equal(evaluateTimingFunction('steps(2, jump-none)', 0), 0);
  assert.equal(evaluateTimingFunction('steps(2, jump-none)', 0.499999), 0);
  assert.equal(evaluateTimingFunction('steps(2, jump-none)', 0.5), 1);
  assert.equal(evaluateTimingFunction('steps(2, jump-none)', 1), 1);

  assert.equal(evaluateTimingFunction('steps(3, jump-none)', 0), 0);
  assert.equal(evaluateTimingFunction('steps(3, jump-none)', 0.333 - 1e-9), 0);
  assert.equal(evaluateTimingFunction('steps(3, jump-none)', 1 / 3), 1 / 2);
  assert.equal(evaluateTimingFunction('steps(3, jump-none)', 0.5), 1 / 2);
  assert.equal(evaluateTimingFunction('steps(3, jump-none)', 2 / 3 - 1e-9), 1 / 2);
  assert.equal(evaluateTimingFunction('steps(3, jump-none)', 2 / 3), 1);
  assert.equal(evaluateTimingFunction('steps(3, jump-none)', 0.99), 1);
  assert.equal(evaluateTimingFunction('steps(3, jump-none)', 1), 1);

  const expected5 = [0, 0.25, 0.5, 0.75, 1];
  for (let k = 0; k < 5; k += 1) {
    assert.equal(evaluateTimingFunction('steps(5, jump-none)', k / 5), expected5[k]);
    assert.equal(evaluateTimingFunction('steps(5, jump-none)', (k + 0.5) / 5), expected5[k]);
  }
  // jump-none never jumps at t=0 (f(0)=0) nor at t=1 (holds 1 throughout [(n-1)/n, 1]) and is non-decreasing on [0,1].
  for (const n of [2, 3, 6, 11]) {
    const spec = `steps(${n}, jump-none)`;
    assert.equal(evaluateTimingFunction(spec, 0), 0);
    let prev = 0;
    for (let i = 0; i <= 1000; i += 1) {
      const val = evaluateTimingFunction(spec, i / 1000);
      assert.ok(val >= prev, `jump-none non-decreasing for n=${n} at ${i / 1000}: ${val} < ${prev}`);
      prev = val;
    }
    assert.equal(prev, 1);
  }

  // steps(1, jump-none) is invalid per CSS Easing (requires integer > 1 for jump-none).
  assert.equal(evaluateTimingFunction('steps(1, jump-none)', 0.5), null);
  assert.equal(evaluateTimingFunction('steps(0, jump-none)', 0.5), null);
  assert.equal(parseTransitionLonghands({ transitionTimingFunction: 'steps(1, jump-none)' }), null);
});

test('jump-start, jump-end, jump-both explicit endpoint values for n=4', () => {
  assert.equal(evaluateTimingFunction('steps(4, jump-start)', 0), 0.25);
  assert.equal(evaluateTimingFunction('steps(4, jump-start)', 0.249999), 0.25);
  assert.equal(evaluateTimingFunction('steps(4, jump-start)', 0.25), 0.5);
  assert.equal(evaluateTimingFunction('steps(4, jump-start)', 0.5), 0.75);
  assert.equal(evaluateTimingFunction('steps(4, jump-start)', 0.75), 1);
  assert.equal(evaluateTimingFunction('steps(4, jump-start)', 0.999999), 1);
  assert.equal(evaluateTimingFunction('steps(4, jump-start)', 1), 1);

  assert.equal(evaluateTimingFunction('steps(4, jump-end)', 0), 0);
  assert.equal(evaluateTimingFunction('steps(4, jump-end)', 0.249999), 0);
  assert.equal(evaluateTimingFunction('steps(4, jump-end)', 0.25), 0.25);
  assert.equal(evaluateTimingFunction('steps(4, jump-end)', 0.5), 0.5);
  assert.equal(evaluateTimingFunction('steps(4, jump-end)', 0.75), 0.75);
  assert.equal(evaluateTimingFunction('steps(4, jump-end)', 1 - 1e-9), 0.75);
  assert.equal(evaluateTimingFunction('steps(4, jump-end)', 1), 1);

  // jump-both has n+1 = 5 jumps: values 1/5, 2/5, 3/5, 4/5 across the 4 intervals of [0,1), reaching 5/5=1 at t=1.
  assert.equal(evaluateTimingFunction('steps(4, jump-both)', 0), 1 / 5);
  assert.equal(evaluateTimingFunction('steps(4, jump-both)', 0.25), 2 / 5);
  assert.equal(evaluateTimingFunction('steps(4, jump-both)', 0.5), 3 / 5);
  assert.equal(evaluateTimingFunction('steps(4, jump-both)', 0.75), 4 / 5);
  assert.equal(evaluateTimingFunction('steps(4, jump-both)', 1 - 1e-9), 4 / 5);
  assert.equal(evaluateTimingFunction('steps(4, jump-both)', 1), 1);
});

test('steps out-of-range progress follows CSS Easing 1 §2.3.1 pseudocode (including chained easing inputs outside [0,1])', () => {
  // WPT step-timing-functions-output.html chained-input cases:
  // Input > 1 is NOT clamped by step 6 ("If input progress value <= 1 and current step > jumps"):
  // step-start = steps(1, start): input 1.5 -> floor(1.5) + 1 = 2, jumps = 1 -> 2/1 = 2.
  assert.equal(evaluateTimingFunction('step-start', 1.5), 2);
  // input 1.0: floor(1)+1 = 2, input <= 1 and currentStep=2 > jumps=1 -> clamp to 1.
  assert.equal(evaluateTimingFunction('step-start', 1.0), 1);

  // step-end = steps(1, end): input 2.4 -> floor(2.4) = 2 -> 2.
  assert.equal(evaluateTimingFunction('step-end', 2.4), 2);

  // steps(1, jump-both) at input 0.5 -> floor(0.5)+1 = 1, jumps=2 -> 0.5 (WPT step-jump-both).
  assert.equal(evaluateTimingFunction('steps(1, jump-both)', 0), 0.5);
  assert.equal(evaluateTimingFunction('steps(1, jump-both)', 0.5), 0.5);
  assert.equal(evaluateTimingFunction('steps(1, jump-both)', 1), 1);
  assert.equal(evaluateTimingFunction('steps(1, jump-both)', -0.5), 0); // floor(-0.5) + 1 = 0 -> 0/2 = 0
  assert.equal(evaluateTimingFunction('steps(1, jump-both)', -1), 0); // floor(-1) + 1 = 0 -> 0/2 = 0
  assert.equal(evaluateTimingFunction('steps(1, jump-both)', -1.5), -0.5); // floor(-1.5) + 1 = -1 -> -1/2 = -0.5

  // steps(2, jump-none) chained beyond 1 and below 0 per spec pseudocode (jumps = n - 1 = 1):
  for (const t of [-2, -0.6, -0.2, 0, 0.3, 0.7, 1, 1.5, 2.4]) {
    assert.equal(
      evaluateTimingFunction('steps(2, jump-none)', t),
      specStepOutput(2, 'jump-none', t),
      `steps(2, jump-none)(${t})`,
    );
  }

  // Non-finite progress is rejected by the live kernel for every steps() shape.
  for (const spec of ['steps(4, jump-start)', 'steps(4, jump-end)', 'steps(4, jump-none)', 'steps(4, jump-both)', 'steps(4)', 'step-start', 'step-end']) {
    assert.equal(evaluateTimingFunction(spec, Infinity), null, `${spec}(Infinity)`);
    assert.equal(evaluateTimingFunction(spec, -Infinity), null, `${spec}(-Infinity)`);
    assert.equal(evaluateTimingFunction(spec, NaN), null, `${spec}(NaN)`);
    assert.equal(evaluateTimingFunction(spec, '0.5'), null, `${spec}('0.5')`);
  }
});

test('steps argument validation and authored token spelling through the live kernel', () => {
  for (const bad of [0, -1, 2.5, 0.5, NaN, Infinity, 'abc']) {
    const spec = `steps(${String(bad)})`;
    assert.equal(evaluateTimingFunction(spec, 0.5), null, `${spec} must be rejected by evaluateTimingFunction`);
    assert.equal(parseTransitionLonghands({ transitionTimingFunction: spec }), null, `${spec} must be rejected by parseTransitionLonghands`);
  }
  for (const bad of [
    'steps(0, start)',
    'steps(-3, start)',
    'steps(1.5, start)',
    'steps(3, sideways)',
    'steps(3, bogus)',
    'steps()',
    'steps(3, end, extra)',
    'steps(3.5, end)',
  ]) {
    assert.equal(evaluateTimingFunction(bad, 0.5), null, `${bad} must be rejected by evaluateTimingFunction`);
    assert.equal(parseTransitionLonghands({ transitionTimingFunction: bad }), null, `${bad} must be rejected by parseTransitionLonghands`);
    assert.throws(
      () => evaluateTimingFunction(bad, 0.5, { strict: true }),
      (err) => err.code === VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE,
      `${bad} strict mode must throw INVALID_VALUE`,
    );
  }

  // The live kernel preserves the authored steps() token spelling verbatim.
  assert.equal(parseTransitionLonghands({ transitionTimingFunction: 'steps(4)' }).timingFunction, 'steps(4)');
  assert.equal(parseTransitionLonghands({ transitionTimingFunction: 'steps(4, end)' }).timingFunction, 'steps(4, end)');
  assert.equal(parseTransitionLonghands({ transitionTimingFunction: 'steps(4, start)' }).timingFunction, 'steps(4, start)');
  assert.equal(parseTransitionLonghands({ transitionTimingFunction: 'steps(4, jump-both)' }).timingFunction, 'steps(4, jump-both)');
  assert.equal(parseTransitionLonghands({ transitionTimingFunction: 'steps(4, jump-none)' }).timingFunction, 'steps(4, jump-none)');
});
