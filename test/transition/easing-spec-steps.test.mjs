import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EASING_STEPS,
  STEP_JUMP_BOTH,
  STEP_JUMP_END,
  STEP_JUMP_NONE,
  STEP_JUMP_START,
  STEP_POSITIONS,
  parseEasing,
  resolveEasing,
  steps,
} from '../../src/transition/easing.mjs';
import { TransitionTrack, TransitionController } from '../../src/transition/timeline.mjs';

// Independent CSS Easing 1 §2.3.1 step output algorithm (spec section "Output of a step easing function").
function specStepOutput(n, position, inputProgress, beforeFlag = false) {
  const pos = position === 'start' ? 'jump-start' : (position === 'end' ? 'jump-end' : position);
  let currentStep = Math.floor(inputProgress * n);
  if (pos === 'jump-start' || pos === 'jump-both') currentStep += 1;
  if (beforeFlag && (inputProgress * n) % 1 === 0) currentStep -= 1;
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

test('steps(n, position) output values match CSS Easing spec across all keywords and boundaries', () => {
  for (const n of [1, 2, 3, 4, 5, 6, 8, 10, 20, 37]) {
    for (const pos of STEP_POSITIONS) {
      if (pos === 'jump-none' && n < 2) continue;
      const fn = steps(n, pos);
      assert.equal(fn.kind, EASING_STEPS);
      assert.equal(fn.type, 'steps');
      assert.equal(fn.count, n);
      assert.equal(fn.position, pos);

      for (const t of [-0.35, -1 / (3 * n), 0, 0.37, 0.63, 1, 1.42, 2.5]) {
        assert.equal(fn(t), specStepOutput(n, pos, t, false), `steps(${n}, ${pos})(${t})`);
      }
      for (const before of [false, true]) {
        for (let k = -2 * n; k <= 3 * n; k += 1) {
          const t = k / n;
          assert.equal(fn(t, before), specStepOutput(n, pos, t, before), `steps(${n}, ${pos})(${t}, ${before})`);
        }
      }
    }
  }
});

test('steps interval values on [0,1] match exact half-open interval table (jump-start/end/none/both)', () => {
  for (const n of [2, 3, 4, 5, 7, 12]) {
    for (const pos of ['jump-start', 'start', 'jump-end', 'end', 'jump-none', 'jump-both']) {
      const fn = steps(n, pos);
      for (let k = 0; k < n; k += 1) {
        const start = k / n;
        const mid = (k + 0.5) / n;
        const justBeforeEnd = ((k + 1) / n) - 1e-12;
        const expected = specIntervalValueOnZeroOne(n, pos, start);
        assert.equal(fn(start), expected, `steps(${n}, ${pos}) at interval start ${start} (k=${k})`);
        assert.equal(fn(mid), expected, `steps(${n}, ${pos}) at interval midpoint ${mid} (k=${k})`);
        // At exact boundary (k+1)/n with before=false, value must be top of next step (unless k+1 == n clamps).
        assert.equal(fn(justBeforeEnd), expected, `steps(${n}, ${pos}) just below boundary ${(k + 1) / n}`);
      }
      assert.equal(fn(1), 1, `steps(${n}, ${pos})(1) === 1`);
    }
  }
});

test('steps defaults and keyword aliases: steps(n) == steps(n, end) == steps(n, jump-end); step-start / step-end', () => {
  assert.equal(STEP_JUMP_START, 0);
  assert.equal(STEP_JUMP_END, 1);
  assert.equal(STEP_JUMP_NONE, 2);
  assert.equal(STEP_JUMP_BOTH, 3);
  assert.deepEqual(Array.from(STEP_POSITIONS), ['jump-start', 'jump-end', 'jump-none', 'jump-both', 'start', 'end']);

  for (const n of [1, 2, 3, 4, 7, 16]) {
    const defaultSteps = parseEasing(`steps(${n})`);
    const endSteps = parseEasing(`steps(${n}, end)`);
    const jumpEndSteps = parseEasing(`steps(${n}, jump-end)`);
    const directDefault = steps(n);
    assert.equal(defaultSteps.position, 'end');
    assert.equal(defaultSteps.count, n);

    for (let i = -20; i <= 120; i += 1) {
      const t = i / 100;
      const expected = specStepOutput(n, 'jump-end', t, false);
      assert.equal(defaultSteps(t), expected, `steps(${n})(${t})`);
      assert.equal(endSteps(t), expected, `steps(${n}, end)(${t})`);
      assert.equal(jumpEndSteps(t), expected, `steps(${n}, jump-end)(${t})`);
      assert.equal(directDefault(t), expected);
      assert.equal(defaultSteps(t, true), endSteps(t, true));
      assert.equal(defaultSteps(t, true), jumpEndSteps(t, true));
    }
    // Explicit defaults match start / jump-start too.
    const startSteps = parseEasing(`steps(${n}, start)`);
    const jumpStartSteps = parseEasing(`steps(${n}, jump-start)`);
    for (let i = -10; i <= 110; i += 1) {
      const t = i / 100;
      assert.equal(startSteps(t), jumpStartSteps(t), `start == jump-start at ${t} for n=${n}`);
    }

    // Case-insensitive keyword position and surrounding whitespace.
    assert.equal(parseEasing(`STEPS(${n}, START)`)(0.05), startSteps(0.05));
    assert.equal(parseEasing(`steps(${n}, JUMP-BOTH)`)(0.05), steps(n, 'jump-both')(0.05));
  }

  // step-start = steps(1, start) = steps(1, jump-start); step-end = steps(1, end) = steps(1, jump-end).
  const ss = parseEasing('step-start');
  const se = parseEasing('step-end');
  assert.equal(ss.kind, EASING_STEPS);
  assert.equal(se.kind, EASING_STEPS);
  for (const t of [0, 1e-9, 0.25, 0.5, 0.999999, 1]) {
    assert.equal(ss(t), 1, `step-start(${t}) jumps to 1 immediately at t=0`);
    assert.equal(ss(t), steps(1, 'start')(t));
    assert.equal(ss(t), steps(1, 'jump-start')(t));
    if (t < 1) assert.equal(se(t), 0, `step-end(${t}) holds 0 until t=1`);
    assert.equal(se(t), steps(1, 'end')(t));
    assert.equal(se(t), steps(1, 'jump-end')(t));
  }
  assert.equal(ss(-0.5), 0, 'step-start before t=0 (negative input progress) is floor(-0.5)+1 = 0');
  assert.equal(se(-0.5), -1, 'step-end(-0.5) = floor(-0.5) = -1 per spec pseudocode for negative input progress');
  assert.equal(se(1), 1);
  assert.equal(se(1, true), 0, 'step-end with before=true at t=1 reads bottom of step');
  assert.equal(ss(0, true), 0, 'step-start with before=true at t=0 (delay phase with backwards fill) reads 0');

  // Whitespace and case-insensitivity of keyword names.
  assert.equal(parseEasing('  STEP-START  ')(0), 1);
  assert.equal(resolveEasing('STEP-END')(0.5), 0);
});

test('jump-none exact spec formula: n intervals of length 1/n, values k/(n-1) for k=0..n-1 (max interior value (n-2)/(n-1), reaches 1 at (n-1)/n)', () => {
  // Verified against CSS Easing 1 §2.3.1 (jumps = n - 1, currentStep = floor(t * n)) and
  // CSS Easing 2 §2.3 ("first interval has output 0, subsequent intervals rise by 1/(steps-1)")
  // plus WPT css/css-easing/step-jump-none.html (n=3: 0 for t in [0,1/3), 0.5 for [1/3,2/3), 1 for [2/3,1]).
  const jn2 = steps(2, 'jump-none');
  assert.equal(jn2(0), 0);
  assert.equal(jn2(0.499999), 0);
  assert.equal(jn2(0.5), 1);
  assert.equal(jn2(1), 1);

  const jn3 = steps(3, 'jump-none');
  assert.equal(jn3(0), 0);
  assert.equal(jn3(0.333 - 1e-9), 0);
  assert.equal(jn3(1 / 3), 1 / 2);
  assert.equal(jn3(0.5), 1 / 2);
  assert.equal(jn3(2 / 3 - 1e-9), 1 / 2);
  assert.equal(jn3(2 / 3), 1);
  assert.equal(jn3(0.99), 1);
  assert.equal(jn3(1), 1);

  const jn5 = steps(5, 'jump-none');
  const expected5 = [0, 0.25, 0.5, 0.75, 1];
  for (let k = 0; k < 5; k += 1) {
    assert.equal(jn5(k / 5), expected5[k]);
    assert.equal(jn5((k + 0.5) / 5), expected5[k]);
  }
  // jump-none never jumps at t=0 (f(0)=0) nor at t=1 (holds 1 throughout [(n-1)/n, 1]) and is non-decreasing on [0,1].
  for (const n of [2, 3, 6, 11]) {
    const fn = steps(n, 'jump-none');
    assert.equal(fn(0), 0);
    let prev = 0;
    for (let i = 0; i <= 1000; i += 1) {
      const val = fn(i / 1000);
      assert.ok(val >= prev, `jump-none non-decreasing for n=${n} at ${i / 1000}: ${val} < ${prev}`);
      prev = val;
    }
    assert.equal(prev, 1);
  }

  // steps(1, jump-none) is invalid per CSS Easing (requires integer > 1 for jump-none).
  assert.throws(() => steps(1, 'jump-none'), RangeError);
  assert.throws(() => steps(0, 'jump-none'), RangeError);
  assert.throws(() => parseEasing('steps(1, jump-none)'), RangeError);
});

test('jump-start, jump-end, jump-both explicit endpoint values for n=4', () => {
  const js = steps(4, 'jump-start');
  assert.equal(js(0), 0.25);
  assert.equal(js(0.249999), 0.25);
  assert.equal(js(0.25), 0.5);
  assert.equal(js(0.5), 0.75);
  assert.equal(js(0.75), 1);
  assert.equal(js(0.999999), 1);
  assert.equal(js(1), 1);

  const je = steps(4, 'jump-end');
  assert.equal(je(0), 0);
  assert.equal(je(0.249999), 0);
  assert.equal(je(0.25), 0.25);
  assert.equal(je(0.5), 0.5);
  assert.equal(je(0.75), 0.75);
  assert.equal(je(1 - 1e-9), 0.75);
  assert.equal(je(1), 1);

  // jump-both has n+1 = 5 jumps: values 1/5, 2/5, 3/5, 4/5 across the 4 intervals of [0,1), reaching 5/5=1 at t=1.
  const jb = steps(4, 'jump-both');
  assert.equal(jb(0), 1 / 5);
  assert.equal(jb(0.25), 2 / 5);
  assert.equal(jb(0.5), 3 / 5);
  assert.equal(jb(0.75), 4 / 5);
  assert.equal(jb(1 - 1e-9), 4 / 5);
  assert.equal(jb(1), 1);
});

test('steps before flag and out-of-range progress follow CSS Easing 1 §2.3.1 (including chained easing inputs outside [0,1])', () => {
  // Delay phase with backwards fill: input=0 and before=true.
  for (const pos of ['jump-start', 'start', 'jump-both']) {
    assert.equal(steps(5, pos)(0, true), 0, `steps(5, ${pos})(0, before=true) -> 0`);
    assert.equal(steps(5, pos)(0, false), pos === 'jump-both' ? 1 / 6 : 1 / 5);
  }
  for (const pos of ['jump-end', 'end', 'jump-none']) {
    assert.equal(steps(5, pos)(0, true), 0);
    assert.equal(steps(5, pos)(0, false), 0);
  }

  // WPT step-timing-functions-output.html chained-input cases:
  // Input > 1 is NOT clamped by step 6 ("If input progress value <= 1 and current step > jumps"):
  // step-start = steps(1, start): input 1.5 -> floor(1.5) + 1 = 2, jumps = 1 -> 2/1 = 2.
  const ss = parseEasing('step-start');
  assert.equal(ss(1.5), 2);
  assert.equal(ss(1.5, true), 2);
  // input 1.0 with before=false: floor(1)+1 = 2, input <= 1 and currentStep=2 > jumps=1 -> clamp to 1.
  assert.equal(ss(1.0), 1);
  assert.equal(ss(1.0, true), 1);

  // step-end = steps(1, end): input 2.4 -> floor(2.4) = 2 -> 2; input 2.4 with before=true:
  // 2.4 mod 1 != 0 so no decrement -> 2 (WPT expects 2.0 at input 2.4).
  const se = parseEasing('step-end');
  assert.equal(se(2.4), 2);
  assert.equal(se(2.4, true), 2);
  assert.equal(se(2.0, true), 1);

  // steps(1, jump-both) at input 0.5 -> floor(0.5)+1 = 1, jumps=2 -> 0.5 (WPT step-jump-both).
  const jb1 = parseEasing('steps(1, jump-both)');
  assert.equal(jb1(0), 0.5);
  assert.equal(jb1(0.5), 0.5);
  assert.equal(jb1(1), 1);
  assert.equal(jb1(-0.5), 0); // floor(-0.5) + 1 = 0 -> 0/2 = 0 (input < 0, step 4 not applied)
  assert.equal(jb1(-1), 0); // floor(-1) + 1 = 0 -> 0/2 = 0
  assert.equal(jb1(-1.5), -0.5); // floor(-1.5) + 1 = -1 -> -1/2 = -0.5

  // steps(2, jump-none) chained beyond 1 and below 0 per spec pseudocode (jumps = n - 1 = 1):
  const jn2 = parseEasing('steps(2, jump-none)');
  for (const t of [-2, -0.6, -0.2, 0, 0.3, 0.7, 1, 1.5, 2.4]) {
    assert.equal(jn2(t), specStepOutput(2, 'jump-none', t, false), `steps(2, jump-none)(${t})`);
  }

  // Infinity / -Infinity saturation and NaN rejection.
  assert.equal(steps(4, 'jump-start')(Infinity), 1);
  // input < 0 is not clamped by step 4; implementation handles +/-Infinity explicitly via branch.
  assert.ok(steps(4, 'jump-start')(-Infinity) <= 0);
  assert.equal(steps(4, 'jump-end')(Infinity), 1);
  assert.equal(steps(4, 'jump-end')(-Infinity), 0);
  assert.equal(steps(4, 'jump-none')(Infinity), 1);
  assert.equal(steps(4, 'jump-none')(-Infinity), 0);
  assert.equal(steps(4, 'jump-both')(Infinity), 1);
  assert.throws(() => steps(4)(NaN), TypeError);
  assert.throws(() => steps(4)('0.5'), TypeError);
});

test('steps argument validation, metadata and canonical CSS string forms', () => {
  for (const bad of [0, -1, 2.5, 0.5, NaN, Infinity, 'abc']) {
    assert.throws(() => steps(bad), (err) => err instanceof RangeError || err instanceof TypeError);
    assert.throws(() => parseEasing(`steps(${String(bad)})`));
  }
  assert.throws(() => parseEasing('steps(0, start)'), RangeError);
  assert.throws(() => parseEasing('steps(-3, start)'), RangeError);
  // Non-integer syntax token fails the integer grammar check with SyntaxError; numeric non-integer with RangeError in steps().
  assert.throws(() => parseEasing('steps(1.5, start)'), SyntaxError);
  assert.throws(() => steps(1.5, 'start'), RangeError);
  assert.throws(() => steps(3, 'sideways'), RangeError);
  assert.throws(() => steps(3, ''), RangeError);
  assert.throws(() => parseEasing('steps()'), SyntaxError);
  assert.throws(() => parseEasing('steps(3, end, extra)'), SyntaxError);
  assert.throws(() => parseEasing('steps(3.5, end)'), SyntaxError);
  assert.throws(() => parseEasing('steps(3, bogus)'), RangeError);

  // CSS Easing 1 §2.4: position end serializes as steps(n); start/jump-* positions include keyword.
  assert.equal(parseEasing('steps(4)').css, 'steps(4)');
  assert.equal(parseEasing('steps(4, end)').css, 'steps(4)');
  assert.equal(parseEasing('steps(4, end)').position, 'end');
  assert.equal(parseEasing('steps(4, end)').canonicalPosition, 'jump-end');
  assert.equal(parseEasing('steps(4, start)').css, 'steps(4, start)');
  assert.equal(parseEasing('steps(4, start)').canonicalPosition, 'jump-start');
  assert.equal(parseEasing('steps(4, jump-both)').css, 'steps(4, jump-both)');
  assert.equal(parseEasing('steps(4, jump-none)').css, 'steps(4, jump-none)');
});

test('consumer boundary check: TransitionController and TransitionTrack respect jump-start at local=0 and step-end before completion', () => {
  // At exact active-phase start (local == 0, before flag false), jump-start easings already read first jumped step.
  const view = new Float32Array(4);
  const ctrl = new TransitionController({ target: view });
  ctrl.start(0, 0, 100, { duration: 1000, easing: 'steps(4, jump-start)' }, 0);
  ctrl.step(0);
  assert.equal(ctrl.currentValue(0, 0), 25, 'steps(4, jump-start) transition value at t=0ms is from + (to-from)/4');

  ctrl.start(4, 0, 100, { duration: 1000, easing: 'step-start' }, 0);
  ctrl.step(0);
  assert.equal(ctrl.currentValue(4, 0), 100, 'step-start transition reaches target immediately at t=0ms');

  ctrl.start(8, 0, 100, { duration: 1000, easing: 'step-end' }, 0);
  ctrl.step(0);
  assert.equal(ctrl.currentValue(8, 0), 0, 'step-end transition holds start value at t=0ms');
  ctrl.step(999.5);
  assert.equal(ctrl.currentValue(8, 999.5), 0, 'step-end transition holds start value just before t=1000ms');
  ctrl.step(1000);
  assert.equal(ctrl.currentValue(8, 1000), 100, 'step-end transition reaches target at t=1000ms');

  // Direct TransitionTrack check with steps(4, jump-end).
  const buf = new Float32Array(1);
  const track = new TransitionTrack();
  track.configure(buf, 0, 10, 50, { duration: 100, delay: 0, easingFn: steps(4, 'jump-end'), kind: 'linear' }, 0);
  assert.equal(track.valueAt(0), 10);
  assert.equal(track.valueAt(24.999), 10);
  assert.equal(track.valueAt(25), 20);
  assert.equal(track.valueAt(50), 30);
  assert.equal(track.valueAt(75), 40);
  assert.equal(track.valueAt(99.999), 40);
  assert.equal(track.valueAt(100), 50);
});
