import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TransitionController,
  TransitionTrack,
  createTransitionController,
  matchTransitionForProperty,
  parseCssTimeToMs,
  parseTransitionList,
} from '../../src/transition/timeline.mjs';

function approx(actual, expected, eps = 1e-6, msg) {
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${actual} ≈ ${expected} (tol ${eps}) ${msg || ''}`);
}

test('parseCssTimeToMs supports ms/s units, decimals, negative delays; rejects negative duration', () => {
  assert.equal(parseCssTimeToMs('200ms'), 200);
  assert.equal(parseCssTimeToMs('.08s'), 80);
  assert.equal(parseCssTimeToMs('0.2s'), 200);
  assert.equal(parseCssTimeToMs('1.5s'), 1500);
  assert.equal(parseCssTimeToMs('-50ms'), -50);
  assert.equal(parseCssTimeToMs('-0.25s'), -250);
  assert.equal(parseCssTimeToMs('0s'), 0);
  assert.equal(parseCssTimeToMs('0'), 0);
  assert.throws(() => parseCssTimeToMs('-50ms', { allowNegative: false }), RangeError);
  assert.throws(() => parseCssTimeToMs('200px'), SyntaxError);
  assert.throws(() => parseCssTimeToMs('abc'), SyntaxError);
});

test('parseTransitionList shorthand: rgba()/cubic-bezier() nested commas never split items', () => {
  const css = 'opacity 200ms ease-in-out 50ms, background-color 150ms linear, transform 0.2s cubic-bezier(0.1, 0.2, 0.3, 0.4) -20ms, box-shadow 300ms steps(4, start) 10ms';
  const list = parseTransitionList(css);
  assert.equal(list.length, 4);

  assert.equal(list[0].property, 'opacity');
  assert.equal(list[0].durationMs, 200);
  assert.equal(list[0].duration, 200);
  assert.equal(list[0].delayMs, 50);
  assert.equal(list[0].delay, 50);
  assert.equal(list[0].timingFunction, 'ease-in-out');
  approx(list[0].easing(0.5), 0.5, 1e-9);

  assert.equal(list[1].property, 'background-color');
  assert.equal(list[1].durationMs, 150);
  assert.equal(list[1].delayMs, 0); // omitted delay defaults to 0s
  assert.equal(list[1].timingFunction, 'linear');

  assert.equal(list[2].property, 'transform');
  assert.equal(list[2].durationMs, 200); // s -> ms conversion
  assert.equal(list[2].delayMs, -20); // negative delay preserved
  assert.equal(list[2].timingFunction, 'cubic-bezier(0.1, 0.2, 0.3, 0.4)');

  assert.equal(list[3].property, 'box-shadow');
  assert.equal(list[3].durationMs, 300);
  assert.equal(list[3].delayMs, 10);
  assert.equal(list[3].timingFunction, 'steps(4, start)');
});

test('parseTransitionList shorthand: order-independent property/duration/timing/delay + defaults', () => {
  const cases = [
    ['ease-in 200ms 50ms opacity', 'opacity', 200, 50, 'ease-in'],
    // CSS Transitions 1 §2.5: FIRST time token in an item is always duration, second is delay
    // (order-independent across categories property/timing/duration/delay, positional for the two times).
    ['50ms opacity ease-in 200ms', 'opacity', 50, 200, 'ease-in'],
    ['ease-in-out', 'all', 0, 0, 'ease-in-out'],
    ['200ms', 'all', 200, 0, 'ease'],
    ['150ms ease-out', 'all', 150, 0, 'ease-out'],
    ['transform steps(3, jump-none)', 'transform', 0, 0, 'steps(3, jump-none)'],
    ['--custom-prop 80ms linear -10ms', '--custom-prop', 80, -10, 'linear'],
  ];
  for (const [css, prop, d, dl, timing] of cases) {
    const [item] = parseTransitionList(css);
    assert.equal(item.property, prop, css);
    assert.equal(item.durationMs, d, css);
    assert.equal(item.delayMs, dl, css);
    assert.equal(item.timingFunction, timing, css);
  }
});

test('parseTransitionList handles all / none semantics and CSS-wide keywords per CSS Transitions 1', () => {
  assert.deepEqual(parseTransitionList('none'), []);
  assert.deepEqual(parseTransitionList('none 200ms'), []);
  assert.throws(() => parseTransitionList('none, opacity 200ms'), SyntaxError); // §2.5: none not allowed in multi-item shorthand
  assert.equal(parseTransitionList('all 100ms linear').length, 1);
  assert.equal(parseTransitionList('all 100ms linear')[0].property, 'all');

  const allList = parseTransitionList('all 100ms linear, opacity 300ms ease-in');
  assert.equal(allList.length, 2);
  // CSS Transitions 1 §2.1: LAST matching item in transition-property wins (not first).
  assert.equal(matchTransitionForProperty(allList, 'opacity').durationMs, 300);
  assert.equal(matchTransitionForProperty(allList, 'transform').durationMs, 100);
  assert.equal(matchTransitionForProperty(allList, 'transform').property, 'all');

  // Reversed order: explicit opacity first, all later -> all overrides opacity (last match wins).
  const reversed = parseTransitionList('opacity 300ms ease-in, all 100ms linear');
  assert.equal(matchTransitionForProperty(reversed, 'opacity').durationMs, 100);

  // Case-insensitive property matching; unknown properties preserved in list to keep indices aligned.
  const mixed = parseTransitionList('Opacity, UnrecognizedProp, transform 100ms', { duration: '50ms' });
  assert.equal(mixed.length, 3);
  assert.equal(matchTransitionForProperty(mixed, 'OPACITY').property.toLowerCase(), 'opacity');
  assert.equal(mixed[1].property.toLowerCase(), 'unrecognizedprop');

  // transition-behavior allow-discrete in shorthand.
  const disc = parseTransitionList('display 200ms ease allow-discrete, float 1s ease normal');
  assert.equal(disc[0].property, 'display');
  assert.equal(disc[0].transitionBehavior, 'allow-discrete');
  assert.equal(disc[0].allowDiscrete, true);
  assert.equal(disc[1].property, 'float');
  assert.equal(disc[1].transitionBehavior, 'normal');
  assert.throws(() => parseTransitionList('float 1s normal allow-discrete'), SyntaxError); // duplicate behavior invalid

  // Whole-value CSS-wide keywords map to initial (all 0s ease 0s).
  assert.equal(parseTransitionList('initial')[0].property, 'all');
  assert.equal(parseTransitionList('initial')[0].durationMs, 0);
  assert.throws(() => parseTransitionList('opacity 200ms, inherit'), SyntaxError);

  // Negative transition-duration is invalid per CSS Transitions 1 §2.2.
  assert.throws(() => parseTransitionList('opacity -100ms ease'), RangeError);
});

test('parseTransitionList four-longhand list cyclic alignment follows CSS Transitions 1 §1', () => {
  // Spec verbatim example: property 4 items, duration 2 items -> 2000, 1000, 2000, 1000.
  const list = parseTransitionList({
    transitionProperty: 'opacity, left, top, width',
    transitionDuration: '2s, 1s',
  });
  assert.deepEqual(list.map((x) => x.property), ['opacity', 'left', 'top', 'width']);
  assert.deepEqual(list.map((x) => x.durationMs), [2000, 1000, 2000, 1000]);
  assert.deepEqual(list.map((x) => x.delayMs), [0, 0, 0, 0]);
  assert.deepEqual(list.map((x) => x.timingFunction), ['ease', 'ease', 'ease', 'ease']);

  // Shorter timing/delay lists cycle modulo their own length; excess values beyond transition-property length are unused.
  const list2 = parseTransitionList('opacity, transform, color', {
    duration: ['100ms', '200ms', '300ms', '999ms'],
    timingFunction: 'linear, ease-in',
    delay: '10ms, -20ms, 30ms, 40ms',
  });
  assert.deepEqual(list2.map((x) => x.durationMs), [100, 200, 300]);
  assert.deepEqual(list2.map((x) => x.timingFunction), ['linear', 'ease-in', 'linear']);
  assert.deepEqual(list2.map((x) => x.delayMs), [10, -20, 30]);

  // Excess property items still determine N (truncating unused or extending shorter lists).
  const list3 = parseTransitionList({ transition: undefined, transitionProperty: 'opacity, transform', transitionDuration: '1s, 2s, 3s' });
  assert.equal(list3.length, 2);
  assert.deepEqual(list3.map((x) => x.durationMs), [1000, 2000]);

  // Computed style object with camelCase longhands + cubic-bezier commas in timing list.
  const list4 = parseTransitionList({
    transitionProperty: 'opacity, background-color, visibility',
    transitionDuration: '0.2s, 300ms',
    transitionTimingFunction: 'cubic-bezier(0.1, 0.2, 0.3, 0.4), steps(2, start), ease',
    transitionDelay: '-50ms, 0s, 100ms, 999ms',
  });
  assert.equal(list4.length, 3);
  assert.equal(list4[0].durationMs, 200);
  assert.equal(list4[1].durationMs, 300);
  assert.equal(list4[2].durationMs, 200);
  assert.equal(list4[0].delayMs, -50);
  assert.equal(list4[1].delayMs, 0);
  assert.equal(list4[2].delayMs, 100);
  assert.equal(list4[0].timingFunction, 'cubic-bezier(0.1, 0.2, 0.3, 0.4)');
  assert.equal(list4[1].timingFunction, 'steps(2, start)');

  // longhand object form via opts.
  const list5 = parseTransitionList('opacity, transform', { transitionDuration: '100ms, 250ms', transitionDelay: '0ms, 25ms', transitionTimingFunction: 'linear, ease-out' });
  assert.deepEqual(list5.map((x) => x.durationMs), [100, 250]);
  assert.deepEqual(list5.map((x) => x.delayMs), [0, 25]);
});

test('TransitionController core interruption: opacity 0→1 over 200ms retargeted at t=100ms to 0 or 0.8 never jumps (<1e-6)', () => {
  // [initialFrom, firstTarget, newTargetAtMidpoint] — newTarget differs from firstTarget so a new transition must start.
  const scenarios = [[0, 1, 0], [0, 1, 0.8], [0, 1, 0.3], [1, 0, 1], [0, 0.6, 0]];
  for (const [initialFrom, firstTarget, newTarget] of scenarios) {
    const f32 = new Float32Array(4);
    const fieldMap = { opacity: 0 };
    const ctrl = new TransitionController({ target: f32, fieldMap });

    // opacity: initialFrom -> firstTarget over 200ms linear, start at t=0ms.
    f32[0] = initialFrom;
    const tr = ctrl.start('opacity', initialFrom, firstTarget, { duration: 200, easing: 'linear' }, 0);
    assert.ok(tr);
    assert.equal(ctrl.activeCount, 1);
    approx(f32[0], initialFrom, 0, 'starts at initialFrom');

    // Advance to t=100ms (midpoint, value = midpoint of initialFrom and firstTarget).
    ctrl.step(100);
    const atMid = f32[0];
    approx(atMid, (initialFrom + firstTarget) * 0.5, 1e-6, 'midpoint value at 100ms');

    // Interrupt at t=100ms: target changes to newTarget (caller passes old from=0 or omits it).
    const sameTrack = ctrl.start('opacity', 0, newTarget, { duration: 200, easing: 'linear' }, 100);
    assert.equal(sameTrack, tr, 'reuses the exact same preallocated track slot on interruption');
    approx(f32[0], atMid, 1e-6, 'interruption instant must be continuous (<1e-6 jump)');
    assert.equal(ctrl.activeCount, 1, 'still exactly one active transition (old replaced, not duplicated)');

    // Advance halfway through the new transition: value moves toward newTarget, never toward old target.
    ctrl.step(200);
    const expectedHalf = atMid + (newTarget - atMid) * 0.5;
    approx(f32[0], expectedHalf, 1e-6, 'midpoint of retargeted tween');

    // Reaching end lands on exact newTarget and deactivates the track.
    ctrl.step(300);
    approx(f32[0], newTarget, 1e-6, 'lands on exact newTarget');
    assert.equal(ctrl.activeCount, 0, 'finished track removed from active set');
  }
});

test('TransitionController with ease-in-out and property spec: interruption uses eased current value, not linear fraction or old target', () => {
  const f32 = new Float32Array(8);
  const ctrl = createTransitionController({ target: f32 });
  const spec = parseTransitionList('transform 200ms ease-in-out')[0];

  ctrl.start(4, 0, 10, spec, 1000);
  ctrl.step(1050); // 50ms into 200ms ease-in-out
  const v1050 = f32[1];
  assert.ok(v1050 > 0 && v1050 < 5);

  // Retarget to -20 with 150ms linear.
  ctrl.start(4, -20, { duration: 150, easing: 'linear' }, 1050);
  approx(f32[1], v1050, 1e-6, 'no jump on ease-in-out interruption');
  ctrl.step(1050 + 75);
  approx(f32[1], v1050 + (-20 - v1050) * 0.5, 1e-5);
  ctrl.step(1050 + 150);
  assert.equal(f32[1], -20);

  // Same-value target write while running does NOT restart the transition (CSS Transitions 1 §3).
  ctrl.start(4, -10, { duration: 100, easing: 'linear' }, 2000);
  ctrl.step(2050); // value -5
  approx(f32[1], -15, 1e-6);
  ctrl.start(4, -10, { duration: 500, easing: 'linear' }, 2050); // same end value -10 -> keep running
  approx(f32[1], -15, 1e-6);
  ctrl.step(2100);
  approx(f32[1], -10, 1e-6);
  assert.equal(ctrl.activeCount, 0);
});

test('TransitionController positive delay holds start value; negative delay pre-advances into middle; end holds exact target', () => {
  const f32 = new Float32Array(16);
  const ctrl = new TransitionController({ target: f32, clock: () => 500 });

  // Positive delay 50ms, duration 200ms linear from 0 -> 10 starting at nowMs=500.
  // Explicit fromVal uses 5-arg form (offset, fromVal, toVal, spec, nowMs) or omitted-nowMs clock (arity 5 via null nowMs).
  ctrl.start(0, 0, 10, { duration: 200, delay: 50, easing: 'linear' }, undefined);
  approx(f32[0], 0, 0, 'holds fromVal immediately during delay');
  ctrl.step(520); // 20ms into 50ms delay
  assert.equal(f32[0], 0, 'delay not expired -> exact start value');
  ctrl.step(550); // exactly start of active phase
  approx(f32[0], 0, 1e-6, 'at startTime+delay value = fromVal');
  ctrl.step(650); // 100ms into 200ms duration
  approx(f32[0], 5, 1e-6);
  ctrl.step(800); // end (500 + 50 + 200 = 750)
  assert.equal(f32[0], 10, 'exact end value');
  ctrl.step(9999);
  assert.equal(f32[0], 10, 'stays at exact end value');
  assert.equal(ctrl.activeCount, 0);

  // Negative delay -100ms with duration 200ms linear from 0 -> 1: at creation already 50% through.
  ctrl.start(4, 0, 1, { duration: 200, delay: -100, easing: 'linear' }, 1000);
  approx(f32[1], 0.5, 1e-6, 'negative delay pre-advances to midpoint');
  ctrl.step(1050); // 50ms later -> elapsed active = 150ms
  approx(f32[1], 0.75, 1e-6);
  ctrl.step(1100); // end = 1000 - 100 + 200 = 1100
  assert.equal(f32[1], 1);

  // Negative delay whose magnitude >= duration (-300ms for 200ms duration):
  // combined duration (duration + delay = -100 <= 0) -> CSS Transitions 1 §3 rule 1: transition does NOT start, value jumps to toVal.
  ctrl.start(8, 5, 9, { duration: 200, delay: -300, easing: 'linear' }, 1000);
  assert.equal(f32[2], 9, 'immediate completion for negative delay exceeding duration');
  assert.equal(ctrl.activeCount, 0);

  // Negative delay partially into duration (-150ms for 200ms duration): starts pre-advanced to 75% and completes at 1000 - 150 + 200 = 1050.
  ctrl.start(12, 0, 4, { duration: 200, delay: -150, easing: 'linear' }, 1000);
  assert.equal(ctrl.activeCount, 1);
  approx(f32[3], 3, 1e-6, 'pre-advanced to 3/4 = 3');
  ctrl.step(1050);
  assert.equal(f32[3], 4);
  assert.equal(ctrl.activeCount, 0);
});

test('TransitionController setProperty honors transition-property matching (all/none/specific override)', () => {
  const f32 = new Float32Array(16);
  const fieldMap = { opacity: 0, transform: 4, 'background-color': 8, width: 12 };
  const ctrl = new TransitionController({
    target: f32,
    fieldMap,
    transitions: 'all 100ms linear, opacity 200ms linear',
  });

  f32[0] = 0;
  const t1 = ctrl.setProperty('opacity', 1, undefined, 0);
  assert.ok(t1, 'opacity matches last matching entry (200ms linear)');
  ctrl.step(100);
  approx(f32[0], 0.5, 1e-6); // 100/200 = 0.5

  // Non-matched property with explicit 'none' list: setProperty returns null and does not start.
  ctrl.setProperty('width', 50, parseTransitionList('none'), 0);
  assert.equal(ctrl.getTrack(12), null);

  // With `all` only, width transitions via its byte offset.
  f32[3] = 0;
  const t2 = ctrl.setProperty('width', 100, parseTransitionList('all 50ms linear'), 0);
  assert.ok(t2);
  ctrl.step(25);
  approx(f32[3], 50, 1e-6);
});

test('TransitionController byte offsets, multiple views, dirty range merging and Track class export', () => {
  assert.equal(typeof TransitionTrack, 'function');
  const track = new TransitionTrack();
  track.configure(new Float32Array(1), 0, 0, 10, { duration: 100, delay: 0, easingFn: (t) => t, kind: 'linear' }, 0);
  approx(track.valueAt(50), 5, 1e-6);

  // Adjacent fields (0 and 4) produce a merged dirty interval [0, 8).
  const f32 = new Float32Array(8);
  const ctrl = new TransitionController({ target: f32 });
  ctrl.start(0, 0, 1, { duration: 100, easing: 'linear' }, 0);
  ctrl.start(4, 0, 1, { duration: 100, easing: 'linear' }, 0);
  ctrl.start(16, 0, 1, { duration: 100, easing: 'linear' }, 0); // isolated field
  const ranges = ctrl.step(50);
  assert.deepEqual(ranges.map((r) => [r[0], r[1]]), [[0, 8], [16, 20]]);
  assert.equal(ctrl.dirtyCount, 2);

  // Multi-view support: offsets are local to each target Float32Array view.
  const viewA = new Float32Array(4);
  const viewB = new Float32Array(4);
  ctrl.start(viewA, 0, 0, 2, { duration: 100, easing: 'linear' }, 100);
  ctrl.start(viewB, 0, 0, 6, { duration: 100, easing: 'linear' }, 100);
  const r2 = ctrl.step(150);
  approx(viewA[0], 1, 1e-6);
  approx(viewB[0], 3, 1e-6);
  assert.ok(r2.length >= 2);

  assert.throws(() => ctrl.start(2, 0, 1, { duration: 100 }, 0), RangeError); // misaligned byte offset (not %4)
  assert.throws(() => ctrl.start(999, 0, 1, { duration: 100 }, 0), RangeError); // out of bounds
});
