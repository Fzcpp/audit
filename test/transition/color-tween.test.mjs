import test from 'node:test';
import assert from 'node:assert/strict';
import {
  INTERP_DISCRETE,
  INTERP_DISPLAY,
  INTERP_ENUM,
  INTERP_INTEGER,
  INTERP_LINEAR,
  INTERP_VISIBILITY,
  ColorTransitionTrack,
  TransitionManager,
  TransitionTrack,
  createTransitionManager,
  inferInterpolationKind,
  interpolateByKind,
  linearLightToSrgb,
  mixCssInteger,
  mixDiscrete,
  mixDisplay,
  mixEnum,
  mixRgba,
  mixVisibility,
  normalizeTimingSpec,
  parseTimeMs,
  srgbToLinearLight,
} from '../../src/transition/color-tween.mjs';
import { cubicBezier } from '../../src/transition/easing.mjs';

// Minimal DirtyTracker-compatible sink (addFieldRange(start, end)) — no cross-scope runtime imports.
function createDirtyTrackerStub() {
  return {
    ranges: [],
    fieldFlagged: false,
    addFieldRange(start, end) {
      this.fieldFlagged = true;
      this.ranges.push([start, end]);
      return this;
    },
  };
}

function approx(actual, expected, eps = 1e-6, msg) {
  assert.ok(Number.isFinite(actual), `expected finite number, got ${actual} (${msg || ''})`);
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${actual} ≈ ${expected} (tol ${eps}) ${msg || ''}`);
}

test('mixRgba straight sRGB interpolation, exact endpoints and non-allocating out4 reuse', () => {
  const out = new Float32Array(4);
  const ret = mixRgba([1, 0, 0, 1], [0, 0, 1, 0], 0, out, true);
  assert.equal(ret, out, 'returns the passed out4 reference (0 allocation)');
  assert.deepEqual(Array.from(out), [1, 0, 0, 1]);

  mixRgba([1, 0, 0, 1], [0, 0, 1, 0], 1, out, false);
  assert.deepEqual(Array.from(out), [0, 0, 1, 0]);

  // Linear straight sRGB: red opaque -> blue opaque at t=0.5 is [0.5, 0, 0.5, 1].
  mixRgba([1, 0, 0, 1], [0, 0, 1, 1], 0.5, out, false);
  assert.deepEqual(Array.from(out), [0.5, 0, 0.5, 1]);

  // Plain JS array out4 works too.
  const arr = [0, 0, 0, 0];
  mixRgba([0.2, 0.4, 0.6, 0.8], [0.4, 0.2, 0.2, 0.4], 0.5, arr, false);
  approx(arr[0], 0.3);
  approx(arr[1], 0.3);
  approx(arr[2], 0.4);
  approx(arr[3], 0.6);
});

test('mixRgba premultiplied alpha prevents dark/hue fringes when transitioning from transparent red to opaque blue', () => {
  // Classic fringe case: from rgba(255,0,0,0) (transparent red) to rgba(0,0,255,1) (opaque blue).
  const from = [1, 0, 0, 0];
  const to = [0, 0, 1, 1];
  const premul = new Float32Array(4);
  const straight = new Float32Array(4);

  mixRgba(from, to, 0.5, premul, true);
  mixRgba(from, to, 0.5, straight, false);

  // Premultiplied midpoint:
  // alpha = 0 + (1-0)*0.5 = 0.5
  // premul RGB = (1*0)*0.5 + (0*1)*0.5 = (0,0,0); blue premul = (0,0,0.5) -> sum (0,0,0.5)
  // un-premultiply by alpha=0.5 -> straight RGB = (0, 0, 1)!
  approx(premul[0], 0, 1e-9, 'premul red component = 0');
  approx(premul[1], 0, 1e-9, 'premul green component = 0');
  approx(premul[2], 1, 1e-9, 'premul blue component = 1 (pure blue hue, not washed out)');
  approx(premul[3], 0.5, 1e-9, 'alpha = 0.5');

  // Straight interpolation produces a desaturated grey-ish purple (0.5, 0, 0.5) — demonstrably different.
  approx(straight[0], 0.5, 1e-9);
  approx(straight[2], 0.5, 1e-9);
  approx(straight[3], 0.5, 1e-9);
  assert.ok(Math.abs(premul[2] - premul[0]) > 0.9, 'premul stays saturated blue rather than greyed-out midpoint');

  // Pure color hue preservation from transparent blue -> opaque red at every interior t
  // (use plain JS array output for float64 precision check, Float32Array is quantized to 2^-24).
  const out64 = [0, 0, 0, 0];
  for (const t of [0.1, 0.25, 0.5, 0.75, 0.9]) {
    mixRgba([0, 0, 1, 0], [1, 0, 0, 1], t, out64, true);
    // Premul blue = 0 throughout (start has alpha 0, end has blue 0). Red = (1*t)/(t) = 1. Pure red hue!
    approx(out64[0], 1, 1e-9);
    approx(out64[1], 0, 1e-9);
    approx(out64[2], 0, 1e-9);
    approx(out64[3], t, 1e-9);
  }

  // Both endpoints fully transparent (alpha=0) -> out alpha=0 and straight RGB 0 (no division by zero / NaN).
  mixRgba([1, 0, 0, 0], [0, 1, 0, 0], 0.5, premul, true);
  assert.deepEqual(Array.from(premul), [0, 0, 0, 0]);

  // Linear-light helper round-trip sanity.
  approx(linearLightToSrgb(srgbToLinearLight(0.5)), 0.5, 1e-9);
});

test('discrete interpolation rules: generic p>=0.5 flip on eased progress, visibility special rule, display non-none rule', () => {
  // Ordinary discrete / enum: p < 0.5 -> from, p >= 0.5 -> to.
  assert.equal(mixDiscrete(0, 1, 0), 0);
  assert.equal(mixDiscrete(0, 1, 0.4999), 0);
  assert.equal(mixDiscrete(0, 1, 0.5), 1);
  assert.equal(mixDiscrete(0, 1, 1), 1);
  assert.equal(mixEnum('none', 'block', 0.499), 'none');
  assert.equal(mixEnum('none', 'block', 0.5), 'block');
  assert.equal(interpolateByKind(2, 9, 0.49, INTERP_DISCRETE), 2);
  assert.equal(interpolateByKind(2, 9, 0.5, INTERP_ENUM), 9);

  // Visibility: hidden(0) -> visible(1):
  // At p=0 exact -> from (0); for ANY 0 < p <= 1 -> visible (1) (CSS rule: values of p between 0 and 1 map to visible).
  assert.equal(mixVisibility(0, 1, 0), 0);
  assert.equal(mixVisibility(0, 1, 1e-9), 1);
  assert.equal(mixVisibility(0, 1, 0.01), 1);
  assert.equal(mixVisibility(0, 1, 0.5), 1);
  assert.equal(mixVisibility(0, 1, 0.999), 1);
  assert.equal(mixVisibility(0, 1, 1), 1);

  // Visibility: visible(1) -> hidden(0): visible for ALL 0 <= p < 1, jumps to 0 at end (p >= 1).
  assert.equal(mixVisibility(1, 0, 0), 1);
  assert.equal(mixVisibility(1, 0, 0.01), 1);
  assert.equal(mixVisibility(1, 0, 0.5), 1);
  assert.equal(mixVisibility(1, 0, 0.999999), 1);
  assert.equal(mixVisibility(1, 0, 1), 0);

  // Overshoot/undershoot curves (WPT property-types.js easeInOutBack = cubic-bezier(0.68,-0.55,0.26,1.55)):
  // Curve undershoots below 0 until ~34% time and overshoots above 1 after ~63% time.
  const back = cubicBezier(0.68, -0.55, 0.26, 1.55);
  // visible(1) -> hidden(0):
  // At t=0: p = 0 -> visible(1). At t=0.34: p slightly > 0 -> visible(1). At t=0.63 (p > 1): p >= 1 -> closer endpoint = to (0 = hidden) per Web Animations "other values of p map to the closer endpoint" + WPT expectation!
  // Verify against the exact WPT test expectation (WPT property-types.js line 635-640):
  //   { time: 0, expected: 'visible' }, { time: 1, expected: 'visible' }, { time: 330, expected: 'visible' },
  //   { time: 340, expected: 'visible' }, { time: 620, expected: 'visible' }, { time: 630, expected: 'hidden' }, { time: 1000, expected: 'hidden' }
  const wptEase = cubicBezier(0.68, -0.55, 0.26, 1.55);
  const wptTimes = [0, 1, 330, 340, 620, 630, 1000];
  const wptExpected = [1, 1, 1, 1, 1, 0, 0]; // 1 = visible, 0 = hidden
  for (let i = 0; i < wptTimes.length; i += 1) {
    const p = wptEase(wptTimes[i] / 1000);
    assert.equal(mixVisibility(1, 0, p), wptExpected[i], `WPT visibility overshoot at time=${wptTimes[i]}ms (p=${p})`);
  }
  // Also verify the non-visible pair (hidden->collapse, no visible endpoint) uses discrete p<0.5 with overshoot:
  assert.equal(mixVisibility(0, 2, back(0.01)), 0); // p < 0 -> from (0)
  assert.equal(mixVisibility(0, 2, back(0.5)), 2); // p > 0.5 -> to (2)
  assert.equal(mixVisibility(0, 2, back(0.99)), 2); // p > 1, neither endpoint visible -> discrete p>=0.5 -> 2

  // Display: none(0) <-> non-none(N):
  // none -> block(3): none at p<=0, block for all 0 < p <= 1 (element renders immediately for entry animation).
  assert.equal(mixDisplay(0, 3, 0), 0);
  assert.equal(mixDisplay(0, 3, 0.0001), 3);
  assert.equal(mixDisplay(0, 3, 0.5), 3);
  assert.equal(mixDisplay(0, 3, 1), 3);
  // block(3) -> none(0): block for all 0 <= p < 1 (stays rendered during exit fade), none at p >= 1.
  assert.equal(mixDisplay(3, 0, 0), 3);
  assert.equal(mixDisplay(3, 0, 0.999), 3);
  assert.equal(mixDisplay(3, 0, 1), 0);
  // non-none to non-none (block vs flex): ordinary discrete p>=0.5.
  assert.equal(mixDisplay(1, 2, 0.49), 1);
  assert.equal(mixDisplay(1, 2, 0.5), 2);

  assert.equal(inferInterpolationKind('visibility'), INTERP_VISIBILITY);
  assert.equal(inferInterpolationKind('display'), INTERP_DISPLAY);
  assert.equal(inferInterpolationKind('opacity'), INTERP_LINEAR);
});

test('CSS integer interpolation vs discrete enum integer: integer rounds half toward +Infinity, enum flips at eased p>=0.5', () => {
  // CSS Values 4 §5.2.1: round((1-p)*VA + p*VB), rounding half toward +infinity (CSS Values 4 §5.2).
  assert.equal(mixCssInteger(0, 1, 0.49), 0);
  assert.equal(mixCssInteger(0, 1, 0.5), 1); // 0.5 rounds toward +inf -> 1
  assert.equal(mixCssInteger(-2, 2, 0.5), 0);
  assert.equal(mixCssInteger(-2, 0, 0.25), -1); // (0.75*-2 + 0.25*0) = -1.5 -> rounds toward +Infinity -> -1
  assert.equal(mixCssInteger(1, 3, 0.5), 2); // WPT integerType test expects 2 at time 500 for (1,3)

  // Enum integer encoded in f32 with kind='discrete'/'enum' flips once at eased progress p >= 0.5
  // (unlike <integer> numbers which take the nearest integer, so 0->1 <integer> crosses 0.5 at p=0.5 while
  // 0->2 <integer> reaches round(1.0)=1 at p=0.25, whereas discrete enum 0->2 stays 0 until p=0.5).
  assert.equal(interpolateByKind(0, 1, 0.499, INTERP_DISCRETE), 0);
  assert.equal(interpolateByKind(0, 1, 0.5, INTERP_DISCRETE), 1);
  assert.equal(interpolateByKind(0, 2, 0.3, INTERP_INTEGER), 1);
  assert.equal(interpolateByKind(0, 2, 0.3, INTERP_DISCRETE), 0);
});

test('TransitionManager on integer/discrete f32 tracks flips at eased breakpoint, not wall-clock midpoint', () => {
  // Use WPT discrete curve cubic-bezier(0.68, 0, 1, 0.01): eased progress stays < 0.5 until ~95% of duration!
  const f32 = new Float32Array(8);
  const mgr = new TransitionManager();
  // Eased curve (not linear): at time 940/1000 eased p < 0.5 -> still 0; at time 960/1000 eased p >= 0.5 -> 1.
  mgr.startProperty(f32, 0, 0, 1, { duration: 1000, easing: 'cubic-bezier(0.68, 0, 1, 0.01)', kind: 'discrete' }, 0);
  mgr.tick(0);
  assert.equal(f32[0], 0);
  mgr.tick(499);
  assert.equal(f32[0], 0);
  mgr.tick(940);
  assert.equal(f32[0], 0, 'eased progress still < 0.5 at t=940ms for cubic-bezier(0.68,0,1,0.01)');
  mgr.tick(960);
  assert.equal(f32[0], 1, 'eased progress >= 0.5 by t=960ms -> discrete value flipped');
  mgr.tick(1000);
  assert.equal(f32[0], 1);

  // Visibility track via TransitionManager: visible -> hidden stays 1 all the way to t<duration then flips to 0.
  mgr.startProperty(f32, 4, 1, 0, { duration: 200, easing: 'linear', kind: 'visibility' }, 0);
  mgr.tick(1);
  assert.equal(f32[1], 1);
  mgr.tick(199);
  assert.equal(f32[1], 1, 'visibility stays visible until transition end');
  mgr.tick(200);
  assert.equal(f32[1], 0, 'visibility flips to hidden at end');

  // CSS integer track via TransitionManager (kind: 'integer').
  mgr.startProperty(f32, 0, 1, 3, { duration: 100, easing: 'linear', kind: 'integer' }, 0);
  mgr.tick(25); // p=0.25 -> 1.5 -> round=2
  assert.equal(f32[0], 2);
  mgr.tick(100);
  assert.equal(f32[0], 3);

  // infer property name -> kind via timingSpec.property
  const norm = normalizeTimingSpec({ duration: '200ms', delay: '-20ms', timingFunction: 'linear', property: 'visibility' });
  assert.equal(norm.kind, INTERP_VISIBILITY);
  assert.equal(norm.duration, 200);
  assert.equal(norm.delay, -20);
  assert.equal(parseTimeMs('0.5s'), 500);
});

test('TransitionManager color transitions over 4 f32 lanes: premul prevents dark fringe, interrupt is continuous, merged 16B dirty range', () => {
  const f32 = new Float32Array(16);
  f32.set([1, 0, 0, 0], 0); // initial transparent red
  const mgr = createTransitionManager();

  mgr.startProperty(f32, 0, [1, 0, 0, 0], [0, 0, 1, 1], { duration: 200, easing: 'linear', premul: true }, 0);
  mgr.tick(100); // midpoint
  approx(f32[0], 0, 1e-9);
  approx(f32[1], 0, 1e-9);
  approx(f32[2], 1, 1e-9); // saturated blue, NOT grey (0.5,0,0.5)
  approx(f32[3], 0.5, 1e-9);

  // Interrupt color at midpoint to green opaque: must start from current interpolated [0,0,1,0.5] without hue jump.
  const beforeR = f32[0];
  const beforeG = f32[1];
  const beforeB = f32[2];
  const beforeA = f32[3];
  mgr.startProperty(f32, 0, [0, 0, 1, 0.5], [0, 1, 0, 1], { duration: 200, easing: 'linear', premul: true }, 100, { fromCurrent: true });
  approx(f32[0], beforeR, 1e-6);
  approx(f32[1], beforeG, 1e-6);
  approx(f32[2], beforeB, 1e-6);
  approx(f32[3], beforeA, 1e-6);

  // Tick returns single merged 16-byte dirty interval [0, 16) for the whole RGBA vec4.
  const buf = mgr.tick(150);
  assert.ok(buf instanceof Int32Array);
  assert.equal(mgr.dirtyCount, 1);
  assert.deepEqual([buf[0], buf[1]], [0, 16]);
  assert.deepEqual(mgr.dirtyList[0], [0, 16]);

  // Straight (premul=false) color transition produces classic 0.5 red + 0.5 blue grey-purple at midpoint.
  mgr.startProperty(f32, 16, [1, 0, 0, 1], [0, 0, 1, 1], { duration: 100, easing: 'linear', premul: false }, 0);
  mgr.tick(50);
  approx(f32[4], 0.5, 1e-6);
  approx(f32[5], 0, 1e-6);
  approx(f32[6], 0.5, 1e-6);
});

test('HOT PATH 0-ALLOCATION VERIFICATION: 10000 consecutive tick() / step() calls reuse identical buffers and tuples', () => {
  const f32 = new Float32Array(16);
  const mgr = new TransitionManager({ capacity: 8 });
  mgr.startProperty(f32, 0, 0, 1, { duration: 20000, easing: 'linear' }, 0);
  mgr.startProperty(f32, 4, 1, 0, { duration: 20000, easing: 'ease-in-out' }, 0);

  // Capture exact references returned by tick() and internal containers BEFORE loop.
  const firstBuf = mgr.tick(1);
  assert.ok(firstBuf instanceof Int32Array);
  const firstList = mgr.dirtyList;
  assert.ok(Array.isArray(firstList));

  let dirtyPairsSeen = 0;
  for (let i = 0; i < 10000; i += 1) {
    const buf = mgr.tick(2 + i);
    assert.equal(buf, firstBuf, `tick #${i} must return the exact same preallocated Int32Array reference`);
    assert.equal(mgr.dirtyList, firstList, 'dirtyList array identity never changes');
    dirtyPairsSeen += mgr.dirtyCount;
    assert.ok(mgr.dirtyCount <= 2);
    assert.equal(buf[0], 0);
    assert.equal(buf[1], mgr.dirtyCount > 0 ? 8 : 0); // adjacent [0,4)+[4,8) coalesce into one [0,8) span
  }
  assert.ok(dirtyPairsSeen >= 10000, 'transitions actively produced dirty spans across all 10000 ticks');
  // Flush both long tracks to completion before the interruption-reuse loop.
  mgr.tick(25000);

  // dirtySink callback mode never allocates tuples or arrays in TransitionManager.
  let calls = 0;
  mgr.tick(2000, (s, e) => {
    calls += 1;
    assert.ok(Number.isInteger(s) && Number.isInteger(e));
  });
  assert.ok(calls <= 2);

  // Repeating interruptions over 10000 cycles (reuse track slots from pool, never grow track pool).
  const initialTrack = mgr.startProperty(f32, 0, undefined, 1, { duration: 100, easing: 'linear' }, 3000);
  assert.ok(initialTrack);
  for (let i = 0; i < 10000; i += 1) {
    // Flip target between 1 and 0 every iteration -> continuous interruption, same slot reused.
    const target = i % 2 === 0 ? 1 : 0;
    mgr.startProperty(f32, 0, undefined, target, { duration: 100, easing: 'linear' }, 3000 + i);
    assert.equal(mgr.getTrack(f32, 0), initialTrack, `track slot #${i} reused (no new TransitionTrack allocated)`);
    const buf = mgr.tick(3000.5 + i);
    assert.equal(buf, firstBuf);
  }

  // Idle after completion: tick returns same buffer with dirtyCount = 0 (no spurious re-uploads).
  // Tracks were started with duration=100 at t=3000+i (last at 13000), so all finish by 13100.
  const finalAt = 3000 + 10000 + 2000;
  mgr.tick(finalAt);
  mgr.tick(finalAt + 16);
  const idleBuf = mgr.tick(finalAt + 32);
  assert.equal(idleBuf, firstBuf);
  assert.equal(mgr.dirtyCount, 0);
  assert.equal(mgr.activeCount, 0);

  // dirtySink integration with DirtyTracker-like objects (addFieldRange) works cleanly.
  f32[0] = 0;
  mgr.startProperty(f32, 0, 0, 1, { duration: 100, easing: 'linear' }, finalAt + 100);
  const dt = createDirtyTrackerStub();
  mgr.tick(finalAt + 150, dt);
  assert.equal(dt.fieldFlagged, true, 'FIELD dirty sink invoked via dirtySink');
  assert.deepEqual(dt.ranges, [[0, 4]]);
});
