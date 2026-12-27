import test from 'node:test';
import assert from 'node:assert/strict';

import {
  evaluateTimingFunction,
  parseAnimationLonghands,
  parseAnimationShorthand,
  parseCssTime,
  parseTransitionLonghands,
  parseTransitionShorthand,
  sampleAnimationProgress,
} from '../../src/air-style/values.mjs';
import { validateAnimationRecord, validateTransitionRecord } from '../../src/air-contracts/side-records.mjs';

test('m612 parseCssTime converts s/ms and rejects non-times', () => {
  assert.equal(parseCssTime('2s'), 2);
  assert.equal(parseCssTime('.2s'), 0.2);
  assert.equal(parseCssTime('200ms'), 0.2);
  assert.equal(parseCssTime('-50ms'), -0.05);
  assert.equal(parseCssTime('5'), null);
  assert.equal(parseCssTime('ease'), null);
  assert.equal(parseCssTime(null), null);
});

test('m612 animation shorthand parses brick/boxhead forms into valid records', () => {
  const banner = parseAnimationShorthand('banner-in 2.6s cubic-bezier(.2, .7, .2, 1) both');
  assert.deepEqual(banner, {
    name: 'banner-in', duration: 2.6, delay: 0,
    timingFunction: 'cubic-bezier(.2, .7, .2, 1)', iterationCount: 1,
    direction: 'normal', fillMode: 'both', playState: 'running',
  });
  assert.equal(validateAnimationRecord(banner).ok, true);

  const list = parseAnimationShorthand('combo-pulse .7s ease-in-out infinite alternate, star-pop .4s both');
  assert.equal(list.length, 2);
  assert.equal(list[0].iterationCount, 'infinite');
  assert.equal(list[0].direction, 'alternate');
  assert.equal(list[1].name, 'star-pop');
  assert.equal(validateAnimationRecord(list[0]).ok, true);
  assert.equal(validateAnimationRecord(list[1]).ok, true);

  const blink = parseAnimationShorthand('blink 0.5s steps(2) 5');
  assert.equal(blink.timingFunction, 'steps(2)');
  assert.equal(blink.iterationCount, 5);

  const noneRec = parseAnimationShorthand('none');
  assert.equal(noneRec.name, null);
  assert.equal(noneRec.duration, 0);
});

test('m612 animation shorthand rejects malformed values', () => {
  assert.equal(parseAnimationShorthand('x -1s'), null, 'negative duration invalid');
  assert.equal(parseAnimationShorthand('x 1s 2s 3s'), null, 'third time invalid');
  assert.equal(parseAnimationShorthand('x 1s ease linear'), null, 'second timing invalid');
  assert.equal(parseAnimationShorthand('x y 1s'), null, 'second name invalid');
  assert.equal(parseAnimationShorthand('x 1s bogus-token!'), null);
  assert.equal(parseAnimationShorthand(''), null);
  assert.equal(parseAnimationShorthand(null), null);
  assert.equal(parseAnimationShorthand('x 1s cubic-bezier(2,0,0,1)'), null, 'bezier x out of range');
});

test('m612 animation shorthand none/fill keyword collision matches Chrome', () => {
  const a = parseAnimationShorthand('none 1s forwards');
  assert.deepEqual(a, {
    name: 'forwards', duration: 1, delay: 0, timingFunction: 'ease',
    iterationCount: 1, direction: 'normal', fillMode: 'none', playState: 'running',
  });
  assert.equal(validateAnimationRecord(a).ok, true);

  const b = parseAnimationShorthand('none 1s both');
  assert.equal(b.name, 'both');
  assert.equal(b.fillMode, 'none');
  assert.equal(validateAnimationRecord(b).ok, true);

  const c = parseAnimationShorthand('none 1s none');
  assert.equal(c.name, 'none');
  assert.equal(c.fillMode, 'none');
  assert.equal(validateAnimationRecord(c).ok, true);

  const d = parseAnimationShorthand('forwards 1s none');
  assert.equal(d.name, 'none');
  assert.equal(d.fillMode, 'forwards');
  assert.equal(validateAnimationRecord(d).ok, true);

  const e = parseAnimationShorthand('1s forwards forwards');
  assert.equal(e.name, 'forwards');
  assert.equal(e.fillMode, 'forwards');
  assert.equal(validateAnimationRecord(e).ok, true);

  assert.equal(parseAnimationShorthand('x 1s forwards forwards'), null, 'second fill keyword with name set');
  assert.equal(parseAnimationShorthand('none 1s none none'), null, 'third fill keyword');
});

test('m612 transition shorthand parses lists and delays', () => {
  const tr = parseTransitionShorthand('transform .2s ease, opacity 1s');
  assert.equal(tr.length, 2);
  assert.deepEqual(tr[0], { property: 'transform', duration: 0.2, delay: 0, timingFunction: 'ease' });
  assert.equal(validateTransitionRecord(tr[0]).ok, true);
  assert.equal(validateTransitionRecord(tr[1]).ok, true);

  const delayed = parseTransitionShorthand('visibility 0s 0.25s');
  assert.equal(delayed.property, 'visibility');
  assert.equal(delayed.duration, 0);
  assert.equal(delayed.delay, 0.25);

  assert.equal(parseTransitionShorthand('opacity -1s'), null);
  assert.equal(parseTransitionShorthand('opacity 1s ease linear'), null);
  assert.equal(parseTransitionShorthand(''), null);
});

test('m612 longhand normalization handles reduced-motion overrides and lists', () => {
  const rm = parseAnimationLonghands({ 'animation-duration': '.01ms', 'animation-iteration-count': '1' });
  assert.equal(rm.duration, 0.00001);
  assert.equal(rm.iterationCount, 1);
  assert.equal(validateAnimationRecord(rm).ok, true);

  const cycled = parseAnimationLonghands({
    'animation-name': 'a, b',
    'animation-duration': '1s',
    'animation-delay': '0s, 100ms',
  });
  assert.equal(cycled.length, 2);
  assert.equal(cycled[0].name, 'a');
  assert.equal(cycled[0].duration, 1);
  assert.equal(cycled[1].name, 'b');
  assert.equal(cycled[1].delay, 0.1);

  assert.equal(parseAnimationLonghands({ 'animation-duration': '-1s' }), null);
  assert.equal(parseAnimationLonghands({ animationDirection: 'bogus' }), null);
  assert.equal(parseAnimationLonghands(null), null);

  const trh = parseTransitionLonghands({ transitionProperty: 'opacity', transitionDuration: '200ms', transitionDelay: '-50ms' });
  assert.deepEqual(trh, { property: 'opacity', duration: 0.2, delay: -0.05, timingFunction: 'ease' });
  assert.equal(validateTransitionRecord(trh).ok, true);
});

test('m612 evaluateTimingFunction delegates easing and fails soft', () => {
  assert.equal(evaluateTimingFunction('linear', 0.25), 0.25);
  assert.equal(evaluateTimingFunction('ease', 0), 0);
  assert.equal(evaluateTimingFunction('ease', 1), 1);
  assert.equal(evaluateTimingFunction('cubic-bezier(.2,.7,.2,1)', 0), 0);
  assert.equal(evaluateTimingFunction('cubic-bezier(.2,.7,.2,1)', 1), 1);
  assert.equal(evaluateTimingFunction('steps(2)', 0.6), 0.5);
  assert.equal(evaluateTimingFunction(undefined, 0.5), evaluateTimingFunction('ease', 0.5));
  assert.equal(evaluateTimingFunction('bogus', 0.5), null);
  assert.equal(evaluateTimingFunction('ease', NaN), null);
  assert.equal(evaluateTimingFunction('ease', Infinity), null);
});

test('m612 sampler covers delay, direction, iteration and fill on a virtual clock', () => {
  const base = parseAnimationShorthand('blink 0.5s steps(2) 5');
  assert.deepEqual(sampleAnimationProgress(base, 0), { phase: 'active', progress: 0, iteration: 0 });
  assert.deepEqual(sampleAnimationProgress(base, 600), { phase: 'active', progress: 0.2, iteration: 1 });
  assert.equal(sampleAnimationProgress(base, 2500), null, 'after total with fill none');

  const filled = { ...base, delay: 0.1, fillMode: 'both' };
  assert.deepEqual(sampleAnimationProgress(filled, 50), { phase: 'before', progress: 0, iteration: 0 });
  assert.deepEqual(sampleAnimationProgress(filled, 10000), { phase: 'after', progress: 1, iteration: 4 });
  assert.equal(sampleAnimationProgress(base, -1), null, 'before with fill none');

  const rev = { ...base, direction: 'reverse', delay: 1, fillMode: 'backwards' };
  assert.deepEqual(sampleAnimationProgress(rev, 0), { phase: 'before', progress: 1, iteration: 0 });

  const alt = parseAnimationShorthand('x 1s linear infinite alternate');
  assert.deepEqual(sampleAnimationProgress(alt, 1500), { phase: 'active', progress: 0.5, iteration: 1 });
  assert.deepEqual(sampleAnimationProgress(alt, 2500), { phase: 'active', progress: 0.5, iteration: 2 });
  assert.equal(sampleAnimationProgress(alt, 1e12).phase, 'active', 'infinite never ends');

  const frac = { duration: 1, delay: 0, iterationCount: 2.5, direction: 'normal', fillMode: 'forwards' };
  assert.deepEqual(sampleAnimationProgress(frac, 2500), { phase: 'after', progress: 0.5, iteration: 2 });

  const zero = { duration: 0, delay: 0, iterationCount: 1, direction: 'normal', fillMode: 'both' };
  assert.deepEqual(sampleAnimationProgress(zero, 0), { phase: 'after', progress: 1, iteration: 0 });

  assert.equal(sampleAnimationProgress({ duration: -1 }, 0), null);
  assert.equal(sampleAnimationProgress({ duration: 1, iterationCount: 0 }, 0), null);
  assert.equal(sampleAnimationProgress({ duration: 1, direction: 'sideways' }, 0), null);
  assert.equal(sampleAnimationProgress(base, NaN), null);
  assert.equal(sampleAnimationProgress(null, 0), null);
});
