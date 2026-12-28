import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sampleAnimationTimeline,
  directedAnimationProgress,
  TransitionController,
  TransitionTrack,
} from '../../src/transition/timeline.mjs';

// Pure numeric checks of the CSS Animations 1 iteration material in
// timeline.mjs: delay / duration / iterations / direction / fill.
// Contract pinned here:
//  - active time = elapsed - delay (negative delay seeks mid-cycle)
//  - exact duration multiple -> NEXT iteration at local 0, except the very
//    end of the active interval which is the END of the last iteration
//  - omitted easing -> linear (resolveEasing default)
//  - before-start needs backwards/both fill; after-end needs forwards/both

function approx(actual, expected, eps = 1e-9) {
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${actual} ≈ ${expected}`);
}

test('alternate x2 over 1000ms: t=0/500/1000/1500/2000 with forwards fill', () => {
  const spec = { durationMs: 1000, iterations: 2, direction: 'alternate', fillMode: 'forwards' };
  const at = (t) => sampleAnimationTimeline(spec, t);

  let s = at(0);
  assert.equal(s.phase, 'active');
  assert.equal(s.iteration, 0);
  approx(s.progress, 0); // iteration 0 runs forwards: 0 -> 1

  s = at(500);
  assert.equal(s.phase, 'active');
  assert.equal(s.iteration, 0);
  approx(s.progress, 0.5);

  // Exact boundary: belongs to iteration 1 (reversed pass) at its directed
  // start = local 0 flipped = 1. NOT the end (1) of iteration 0 as a plain
  // progress value — the iteration index is what distinguishes them, and
  // just past the boundary the value must decrease from 1.
  s = at(1000);
  assert.equal(s.phase, 'active');
  assert.equal(s.iteration, 1);
  approx(s.localProgress, 0);
  approx(s.progress, 1);
  approx(at(1001).progress, 0.999);
  assert.ok(at(1250).progress < at(1000).progress, 'alternate second pass runs backwards');

  s = at(1500);
  assert.equal(s.iteration, 1);
  approx(s.progress, 0.5); // reversed midpoint

  // End of active interval: END of last (reversed) iteration -> 0.
  s = at(2000);
  assert.equal(s.phase, 'after');
  assert.equal(s.iteration, 1);
  approx(s.progress, 0);

  // Without forwards fill the same instant is null, not iteration 2.
  const noFill = { durationMs: 1000, iterations: 2, direction: 'alternate' };
  assert.equal(sampleAnimationTimeline(noFill, 2000), null);
  approx(sampleAnimationTimeline(noFill, 1999).progress, 0.001);
});

test('normal x2 boundary: t=1000 is iteration 1 local 0 (progress 0), t=2000 is after-end', () => {
  const spec = { durationMs: 1000, iterations: 2, direction: 'normal', fillMode: 'forwards' };
  const at = (t) => sampleAnimationTimeline(spec, t);

  const s = at(1000);
  assert.equal(s.phase, 'active');
  assert.equal(s.iteration, 1);
  approx(s.localProgress, 0);
  approx(s.progress, 0); // NOT 1: the boundary belongs to the next iteration

  approx(at(999).progress, 0.999);
  approx(at(1001).progress, 0.001);

  const end = at(2000);
  assert.equal(end.phase, 'after');
  assert.equal(end.iteration, 1);
  approx(end.progress, 1); // end of last iteration, not iteration 2 local 0
});

test('reverse and alternate-reverse direction per iteration index', () => {
  const rev = { durationMs: 1000, iterations: 2, direction: 'reverse', fillMode: 'forwards' };
  approx(sampleAnimationTimeline(rev, 0).progress, 1);
  approx(sampleAnimationTimeline(rev, 250).progress, 0.75);
  approx(sampleAnimationTimeline(rev, 1000).progress, 1); // iteration 1 restarts at directed 1
  assert.equal(sampleAnimationTimeline(rev, 1000).iteration, 1);
  approx(sampleAnimationTimeline(rev, 1750).progress, 0.25);
  const revEnd = sampleAnimationTimeline(rev, 2000);
  assert.equal(revEnd.phase, 'after');
  approx(revEnd.progress, 0); // reversed end

  const altRev = { durationMs: 1000, iterations: 2, direction: 'alternate-reverse', fillMode: 'both' };
  approx(sampleAnimationTimeline(altRev, 0).progress, 1); // first pass backwards
  approx(sampleAnimationTimeline(altRev, 500).progress, 0.5);
  approx(sampleAnimationTimeline(altRev, 1000).progress, 0); // second pass starts forwards at 0
  assert.equal(sampleAnimationTimeline(altRev, 1000).iteration, 1);
  approx(sampleAnimationTimeline(altRev, 1500).progress, 0.5);
  const arEnd = sampleAnimationTimeline(altRev, 2000);
  assert.equal(arEnd.phase, 'after');
  approx(arEnd.progress, 1); // forwards pass ends at 1

  // directedAnimationProgress parity table (unit level).
  const dirs = ['normal', 'reverse', 'alternate', 'alternate-reverse'];
  const expected = [
    [0.25, 0.75, 0.25, 0.75],
    [0.25, 0.75, 0.75, 0.25],
    [0.25, 0.75, 0.25, 0.75],
  ];
  for (let iter = 0; iter < 3; iter += 1) {
    for (let d = 0; d < 4; d += 1) {
      approx(directedAnimationProgress(0.25, iter, dirs[d]), expected[iter][d]);
    }
  }
});

test('negative delay -300ms seeks into mid-cycle at t=0 (alternate and normal)', () => {
  const spec = {
    durationMs: 1000, delayMs: -300, iterations: 2, direction: 'alternate', fillMode: 'both',
  };
  // Active time at elapsed 0 is already 300ms -> iteration 0, progress 0.3.
  approx(sampleAnimationTimeline(spec, 0).progress, 0.3);
  assert.equal(sampleAnimationTimeline(spec, 0).iteration, 0);
  approx(sampleAnimationTimeline(spec, 700).progress, 1); // active 1000 -> reversed pass start
  assert.equal(sampleAnimationTimeline(spec, 700).iteration, 1);
  approx(sampleAnimationTimeline(spec, 1200).progress, 0.5);
  const end = sampleAnimationTimeline(spec, 1700); // active 2000 = total
  assert.equal(end.phase, 'after');
  approx(end.progress, 0);

  // Negative delay past the first boundary: -1300ms lands in iteration 1.
  const deep = { ...spec, delayMs: -1300 };
  approx(sampleAnimationTimeline(deep, 0).progress, 0.7); // reversed: 1 - 0.3
  assert.equal(sampleAnimationTimeline(deep, 0).iteration, 1);

  // Negative delay beyond the whole active interval: straight to 'after'.
  const spent = { ...spec, delayMs: -2500 };
  const spentSample = sampleAnimationTimeline(spent, 0);
  assert.equal(spentSample.phase, 'after');
  approx(spentSample.progress, 0);
});

test('positive delay: before-start only with backwards/both fill, directed progress 0 of iteration 0', () => {
  const base = { durationMs: 1000, iterations: 1, delayMs: 500 };
  assert.equal(sampleAnimationTimeline(base, 0), null); // fill none
  assert.equal(sampleAnimationTimeline({ ...base, fillMode: 'forwards' }, 250), null);

  const back = { ...base, fillMode: 'backwards' };
  const before = sampleAnimationTimeline(back, 250);
  assert.equal(before.phase, 'before');
  assert.equal(before.iteration, 0);
  approx(before.progress, 0);
  approx(sampleAnimationTimeline({ ...back, fillMode: 'both' }, 499).progress, 0);

  // Reverse / alternate-reverse fill backwards with directed progress 1.
  approx(sampleAnimationTimeline({ ...back, direction: 'reverse' }, 0).progress, 1);
  approx(sampleAnimationTimeline({ ...back, direction: 'alternate-reverse' }, 0).progress, 1);
  approx(sampleAnimationTimeline({ ...back, direction: 'alternate' }, 0).progress, 0);

  // At exactly t=delay the active phase starts (not before).
  const started = sampleAnimationTimeline(back, 500);
  assert.equal(started.phase, 'active');
  approx(started.progress, 0);

  // Backwards fill does not hold after the end.
  const oneShot = { durationMs: 1000, iterations: 1, direction: 'normal', fillMode: 'backwards' };
  assert.equal(sampleAnimationTimeline(oneShot, 1000), null);
  approx(sampleAnimationTimeline(oneShot, 999).progress, 0.999);
});

test('fractional iterations 2.5 end mid-iteration; infinite never reaches after', () => {
  const frac = { durationMs: 1000, iterations: 2.5, direction: 'alternate', fillMode: 'forwards' };
  const s = sampleAnimationTimeline(frac, 2250);
  assert.equal(s.phase, 'active');
  assert.equal(s.iteration, 2);
  approx(s.progress, 0.25); // iteration 2 is even -> forwards
  const end = sampleAnimationTimeline(frac, 2500);
  assert.equal(end.phase, 'after');
  assert.equal(end.iteration, 2);
  approx(end.progress, 0.5);

  const inf = { durationMs: 1000, iterations: 'infinite', direction: 'alternate' };
  const far = sampleAnimationTimeline(inf, 10_000_100);
  assert.equal(far.phase, 'active');
  assert.equal(far.iteration, 10000);
  approx(far.progress, 0.1);
});

test('omitted easing is linear; explicit easing applies to directed progress', () => {
  const plain = { durationMs: 1000, iterations: 1 };
  const s = sampleAnimationTimeline(plain, 300);
  approx(s.progress, 0.3);
  approx(s.easedProgress, 0.3); // linear default, not CSS `ease` (~0.51 here)

  const eased = { durationMs: 1000, iterations: 1, easing: 'ease-in-out' };
  approx(sampleAnimationTimeline(eased, 500).easedProgress, 0.5, 1e-9);
  const quarter = sampleAnimationTimeline(eased, 250).easedProgress;
  assert.ok(quarter > 0 && quarter < 0.25, `ease-in-out quarter ${quarter} must lag linear`);

  // Direction applies BEFORE easing: reversed midpoint of ease-in-out is
  // still 0.5, but a reversed quarter at t=250 (directed 0.75) must equal
  // the eased value at 0.75, which by symmetry is 1 - eased(0.25).
  const revEased = { durationMs: 1000, iterations: 1, direction: 'reverse', easing: 'ease-in-out' };
  approx(sampleAnimationTimeline(revEased, 250).easedProgress, 1 - quarter, 1e-9);
});

test('malformed specs return null (never throw)', () => {
  assert.equal(sampleAnimationTimeline(null, 0), null);
  assert.equal(sampleAnimationTimeline({}, NaN), null);
  assert.equal(sampleAnimationTimeline({ durationMs: -1 }, 0), null);
  assert.equal(sampleAnimationTimeline({ durationMs: NaN }, 0), null);
  assert.equal(sampleAnimationTimeline({ iterations: 0 }, 0), null);
  assert.equal(sampleAnimationTimeline({ iterations: -2 }, 0), null);
  assert.equal(sampleAnimationTimeline({ direction: 'sideways' }, 0), null);
  assert.equal(sampleAnimationTimeline({ fillMode: 'everywhere' }, 0), null);
  assert.equal(sampleAnimationTimeline({ easing: 'not-an-easing' }, 0), null);
});

test('CSS time strings and iterationCount alias are accepted; ms numbers stay ms', () => {
  const spec = { duration: '1s', delay: '-300ms', iterationCount: 2, direction: 'normal' };
  approx(sampleAnimationTimeline(spec, 0).progress, 0.3);
  approx(sampleAnimationTimeline({ durationMs: '250ms' }, 125).progress, 0.5);
  // Bare numbers are ms even when they look like seconds.
  approx(sampleAnimationTimeline({ durationMs: 1000 }, 250).progress, 0.25);
});

test('zero-duration animation: never active, forwards fill pins directed end', () => {
  const spec = { durationMs: 0, iterations: 3, direction: 'alternate', fillMode: 'forwards' };
  const s = sampleAnimationTimeline(spec, 0);
  assert.equal(s.phase, 'after');
  assert.equal(s.iteration, 2);
  approx(s.progress, 1); // alternate iteration 2 is even (forwards), directed end = 1
  assert.equal(sampleAnimationTimeline({ durationMs: 0, iterations: 3 }, 0), null);
});

test('float-dust guards at delay/end boundaries (2.007s converts to 2007.0000000000002ms)', () => {
  // Delay boundary: CSS-seconds delay overshoots 2007 by ~2e-13ms; the
  // sample at exactly 2007ms must start active at progress 0, not be
  // reported as before-start (null without fill / 'before' with backwards).
  const fromString = { duration: '1s', delay: '2.007s', iterations: 1 };
  const atStart = sampleAnimationTimeline(fromString, 2007);
  assert.equal(atStart.phase, 'active');
  approx(atStart.progress, 0);
  const backfilled = sampleAnimationTimeline({ ...fromString, fillMode: 'backwards' }, 2007);
  assert.equal(backfilled.phase, 'active');
  // Just before the (dust-snapped) boundary the before phase still applies.
  assert.equal(sampleAnimationTimeline(fromString, 2006), null);
  assert.equal(sampleAnimationTimeline({ ...fromString, fillMode: 'backwards' }, 2006).phase, 'before');

  // End boundary: duration '2.007s' totals a hair past 2007ms; @2007 with
  // forwards fill must be 'after' at progress 1, not active at ~1-ulp.
  const endSpec = { duration: '2.007s', iterations: 1, fillMode: 'forwards' };
  const atEnd = sampleAnimationTimeline(endSpec, 2007);
  assert.equal(atEnd.phase, 'after');
  approx(atEnd.progress, 1);
  assert.equal(sampleAnimationTimeline({ duration: '2.007s', iterations: 1 }, 2007), null);

  // Plain-ms equivalent stays exact at both boundaries.
  const msSpec = { durationMs: 1000, delayMs: 2007, iterations: 1 };
  const msStart = sampleAnimationTimeline(msSpec, 2007);
  assert.equal(msStart.phase, 'active');
  approx(msStart.progress, 0);
});

test('negative duration rejected at intake on numeric and string paths alike', () => {
  assert.equal(sampleAnimationTimeline({ durationMs: -500, fillMode: 'both' }, 0), null);
  assert.equal(sampleAnimationTimeline({ duration: '-500ms', fillMode: 'both' }, 0), null);
  assert.equal(sampleAnimationTimeline({ duration: -500, fillMode: 'both' }, 0), null);
  // Negative delay (the one signed field) is still accepted.
  approx(sampleAnimationTimeline({ durationMs: 1000, delayMs: -500 }, 0).progress, 0.5);
});

test('single-transition track behaviour is unchanged (regression guard for shared helpers)', () => {
  // The sampler above must not disturb the existing one-shot transition
  // semantics in TransitionTrack/TransitionController.
  const track = new TransitionTrack();
  const view = new Float32Array(1);
  track.configure(view, 0, 0, 10, { duration: 1000, delay: -300, easingFn: (t) => t, kind: 'linear' }, 0);
  approx(track.valueAt(0), 3); // pre-advanced 30% by the negative delay
  approx(track.valueAt(200), 5);
  assert.equal(track.valueAt(700), 10); // exact end at 0 - 300 + 1000

  const ctrl = new TransitionController({ target: new Float32Array(4) });
  ctrl.start(0, 0, 4, { duration: 1000, easing: 'linear' }, 0);
  ctrl.step(250);
  assert.equal(ctrl.target[0], 1);
  ctrl.step(1000);
  assert.equal(ctrl.target[0], 4);
  assert.equal(ctrl.activeCount, 0);
});
