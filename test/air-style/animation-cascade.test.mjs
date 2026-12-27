import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  expandShorthand,
  parseAnimationShorthand,
  parseTransitionShorthand,
  serializeAnimationShorthand,
  serializeTransitionShorthand,
} from '../../src/air-style/values.mjs';
import { validateAnimationRecord, validateTransitionRecord } from '../../src/air-contracts/side-records.mjs';
import { doc, el } from './helpers.mjs';

const VP = { width: 800, height: 600 };

function setup(rules, nodes) {
  const r = new StyleResolver();
  r.setRules(rules);
  r.resolveTree(doc(nodes), { viewport: VP });
  return r;
}

test('m628 shorthand then longhand composes per-longhand', () => {
  const a = el('div', { className: 'a' });
  const r = setup([
    { selector: '.a', declarations: { animation: 'fade 1s ease-in 2 both', 'animation-duration': '3s', 'animation-delay': '100ms' } },
  ], [a]);
  const extras = r.getBoxExtras(a);
  assert.equal(extras.animation, 'fade 3s 0.1s ease-in 2 both');
  const style = r.getAnimationStyle(a);
  assert.deepEqual(style.animations, {
    name: 'fade', duration: 3, delay: 0.1, timingFunction: 'ease-in',
    iterationCount: 2, direction: 'normal', fillMode: 'both', playState: 'running',
  });
  assert.equal(style.transitions, null);
  assert.equal(validateAnimationRecord(style.animations).ok, true);
});

test('m628 longhand then shorthand resets every longhand', () => {
  const a = el('div', { className: 'a' });
  const b = el('div', { className: 'b' });
  const r = setup([
    { selector: '.a', declarations: { 'animation-duration': '3s', 'animation-delay': '9s', animation: 'fade 1s' } },
    { selector: '.b', declarations: { animation: 'fade 1s', 'animation-duration': '3s' } },
  ], [a, b]);
  assert.equal(r.getBoxExtras(a).animation, 'fade 1s');
  assert.equal(r.getAnimationStyle(a).animations.duration, 1);
  assert.equal(r.getAnimationStyle(a).animations.delay, 0);
  assert.equal(r.getBoxExtras(b).animation, 'fade 3s');
  assert.equal(r.getAnimationStyle(b).animations.duration, 3);
});

test('m628 cross-rule cascade: later longhand beats earlier shorthand, earlier longhand loses', () => {
  const a = el('div', { className: 'a x' });
  const r = setup([
    { selector: '.a', declarations: { animation: 'fade 1s', 'animation-duration': '5s' } },
    { selector: '.x', declarations: { animation: 'spin 2s' } },
  ], [a]);
  assert.equal(r.getBoxExtras(a).animation, 'spin 2s');
  assert.equal(r.getAnimationStyle(a).animations.name, 'spin');

  const b = el('div', { className: 'a x' });
  const r2 = setup([
    { selector: '.x', declarations: { animation: 'spin 2s' } },
    { selector: '.a', declarations: { 'animation-duration': '5s' } },
  ], [b]);
  assert.equal(r2.getBoxExtras(b).animation, 'spin 5s');
  assert.equal(r2.getAnimationStyle(b).animations.duration, 5);
});

test('m628 !important longhand beats normal shorthand and vice versa', () => {
  const a = el('div', { className: 'a' });
  const b = el('div', { className: 'b' });
  const r = setup([
    { selector: '.a', declarations: { animation: 'fade 1s', 'animation-duration': '2s !important' } },
    { selector: '.b', declarations: { 'animation-duration': '2s', animation: 'fade 1s !important' } },
  ], [a, b]);
  assert.equal(r.getBoxExtras(a).animation, 'fade 2s');
  assert.equal(r.getBoxExtras(b).animation, 'fade 1s');
});

test('m628 list longhands cycle against shorthand list length', () => {
  const a = el('div', { className: 'a' });
  const r = setup([
    { selector: '.a', declarations: { animation: 'fade 1s, spin 2s', 'animation-iteration-count': 'infinite', 'animation-name': 'zoom' } },
  ], [a]);
  assert.equal(r.getBoxExtras(a).animation, 'zoom 1s infinite, zoom 2s infinite');
  const style = r.getAnimationStyle(a);
  assert.equal(style.animations.length, 2);
  assert.equal(style.animations[0].iterationCount, 'infinite');
  assert.equal(style.animations[1].duration, 2);

  const b = el('div', { className: 'b' });
  const r2 = setup([
    { selector: '.b', declarations: { animation: 'fade 1s', 'animation-name': 'zoom, spin' } },
  ], [b]);
  assert.equal(r2.getBoxExtras(b).animation, 'zoom 1s, spin 1s');
});

test('m628 longhand-only declarations compose with initial values', () => {
  const a = el('div', { className: 'a' });
  const b = el('div', { className: 'b' });
  const r = setup([
    { selector: '.a', declarations: { 'animation-duration': '2s' } },
    { selector: '.b', declarations: { 'transition-duration': '.01ms', 'transition-property': 'all' } },
  ], [a, b]);
  assert.equal(r.getBoxExtras(a).animation, '2s none');
  assert.deepEqual(r.getAnimationStyle(a).animations, {
    name: null, duration: 2, delay: 0, timingFunction: 'ease',
    iterationCount: 1, direction: 'normal', fillMode: 'none', playState: 'running',
  });
  assert.equal(r.getBoxExtras(b).transition, 'all 0.00001s');
  assert.deepEqual(r.getAnimationStyle(b).transitions, {
    property: 'all', duration: 0.00001, delay: 0, timingFunction: 'ease',
  });
  assert.equal(r.getAnimationStyle(a).transitions, null);
  assert.equal(r.getAnimationStyle(b).animations, null);
});

test('m628 media-gated longhand override (reduced-motion shape)', () => {
  const a = el('div', { className: 'a' });
  const rules = [
    { selector: '.a', declarations: { animation: 'fade 2s ease-in-out infinite alternate', transition: 'opacity .2s ease' } },
    { selector: '.a', media: { maxWidth: 700 }, declarations: { 'animation-duration': '.01ms', 'animation-iteration-count': '1', 'transition-duration': '.01ms' } },
  ];
  const wide = new StyleResolver();
  wide.setRules(rules);
  const wideNode = el('div', { className: 'a' });
  wide.resolveTree(doc([wideNode]), { viewport: { width: 800, height: 600 } });
  assert.equal(wide.getBoxExtras(wideNode).animation, 'fade 2s ease-in-out infinite alternate');
  const r = new StyleResolver();
  r.setRules(rules);
  r.resolveTree(doc([a]), { viewport: { width: 600, height: 600 } });
  assert.equal(r.getBoxExtras(a).animation, 'fade 0.00001s ease-in-out alternate');
  assert.equal(r.getBoxExtras(a).transition, 'opacity 0.00001s');
  const style = r.getAnimationStyle(a);
  assert.equal(style.animations.duration, 0.00001);
  assert.equal(style.animations.iterationCount, 1);
  assert.equal(style.animations.direction, 'alternate');
  assert.equal(style.transitions.duration, 0.00001);
});

test('m628 invalid shorthand and longhand fall through to valid declarations', () => {
  const a = el('div', { className: 'a bad' });
  const r = setup([
    { selector: '.a', declarations: { animation: 'fade 1s linear', transition: 'opacity .2s' } },
    { selector: '.bad', declarations: { animation: 'bad -1s', transition: 'opacity -1s' } },
  ], [a]);
  assert.equal(r.getBoxExtras(a).animation, 'fade 1s linear');
  assert.equal(r.getBoxExtras(a).transition, 'opacity .2s');

  const b = el('div', { className: 'b c' });
  const r2 = setup([
    { selector: '.b', declarations: { animation: 'fade 1s' } },
    { selector: '.c', declarations: { 'animation-duration': 'bogus', animation: 'x -2s' } },
  ], [b]);
  assert.equal(r2.getBoxExtras(b).animation, 'fade 1s');
  assert.equal(r2.getAnimationStyle(b).animations.duration, 1);
});

test('m628 initial resets the shorthand, following longhand re-arms compositely', () => {
  const a = el('div', { className: 'a' });
  const b = el('div', { className: 'b' });
  const r = setup([
    { selector: '.a', declarations: { animation: 'initial', 'animation-name': 'fade' } },
    { selector: '.b', declarations: { animation: 'fade 1s', 'animation-duration': 'initial' } },
  ], [a, b]);
  assert.equal(r.getBoxExtras(a).animation, 'fade');
  assert.equal(r.getAnimationStyle(a).animations.duration, 0);
  assert.equal(r.getBoxExtras(b).animation, 'fade');
  assert.equal(r.getAnimationStyle(b).animations.duration, 0);
});

test('m628 transition shorthand plus longhand composes', () => {
  const a = el('div', { className: 'a' });
  const r = setup([
    { selector: '.a', declarations: { transition: 'opacity .2s ease', 'transition-delay': '50ms' } },
  ], [a]);
  assert.equal(r.getBoxExtras(a).transition, 'opacity 0.2s 0.05s');
  assert.deepEqual(r.getAnimationStyle(a).transitions, {
    property: 'opacity', duration: 0.2, delay: 0.05, timingFunction: 'ease',
  });
  assert.equal(validateTransitionRecord(r.getAnimationStyle(a).transitions).ok, true);
});

test('m628 shorthand-only stays verbatim; var() shorthand composes', () => {
  const a = el('div', { className: 'a' });
  const b = el('div', { className: 'b' });
  const r = setup([
    { selector: '.a', declarations: { animation: 'Pulse  2S linear', transition: 'transform .2s ease, opacity 1s' } },
    { selector: '.b', declarations: { '--anim': 'fade 1s linear', animation: 'var(--anim)' } },
  ], [a, b]);
  assert.equal(r.getBoxExtras(a).animation, 'Pulse  2S linear');
  assert.equal(r.getBoxExtras(a).transition, 'transform .2s ease, opacity 1s');
  assert.equal(r.getAnimationStyle(a).animations.timingFunction, 'linear');
  assert.equal(r.getBoxExtras(b).animation, 'fade 1s linear');
  assert.equal(r.getAnimationStyle(b).animations.name, 'fade');
});

test('m628 animation: none stays verbatim and yields a default record', () => {
  const a = el('div', { className: 'a' });
  const r = setup([
    { selector: '.a', declarations: { animation: 'none' } },
  ], [a]);
  const extras = r.getBoxExtras(a);
  assert.ok(extras);
  assert.equal(extras.animation, 'none');
  assert.deepEqual(r.getAnimationStyle(a).animations, {
    name: null, duration: 0, delay: 0, timingFunction: 'ease',
    iterationCount: 1, direction: 'normal', fillMode: 'none', playState: 'running',
  });
});

test('m628 no animation declarations: null style, legacy extras', () => {
  const a = el('div', { className: 'a' });
  const b = el('div', { className: 'b' });
  const r = setup([
    { selector: '.a', declarations: { color: 'red' } },
    { selector: '.b', declarations: { 'animation-duration': '1s' } },
  ], [a, b]);
  assert.equal(r.getBoxExtras(a), null);
  assert.equal(r.getAnimationStyle(a), null);
  assert.ok(r.getBoxExtras(b));
  assert.equal(r.getBoxExtras(b).animation, '1s none');
});

test('m628 pseudo-element animation cascade', () => {
  const a = el('div', { className: 'a' });
  const r = setup([
    { selector: '.a::before', declarations: { content: '""', animation: 'fade 1s', 'animation-delay': '200ms' } },
  ], [a]);
  assert.ok(r.resolvePseudo(a, '::before', { viewport: VP }));
  assert.equal(r.getBoxExtras(a, '::before').animation, 'fade 1s 0.2s');
  assert.equal(r.getAnimationStyle(a, '::before').animations.delay, 0.2);
  assert.equal(r.getAnimationStyle(a), null);
});

test('m628 structured records validate and serialize back to the extras string', () => {
  const a = el('div', { className: 'a' });
  const r = setup([
    { selector: '.a', declarations: { animation: 'fade 1s ease-in 2 both, spin 2s linear infinite alternate', 'animation-duration': '3s', transition: 'opacity .2s ease, transform 1s', 'transition-delay': '50ms' } },
  ], [a]);
  const style = r.getAnimationStyle(a);
  assert.equal(validateAnimationRecord(style.animations[1]).ok, true);
  assert.equal(validateTransitionRecord(style.transitions[1]).ok, true);
  assert.equal(serializeAnimationShorthand(style.animations), 'fade 3s ease-in 2 both, spin 3s linear infinite alternate');
  assert.equal(serializeTransitionShorthand(style.transitions), 'opacity 0.2s 0.05s, transform 1s 0.05s');
});

test('m628 serializers round-trip parser records including keyword-name collisions', () => {
  const cases = [
    'none 1s forwards', 'none 1s both', 'none 1s none', 'forwards 1s none',
    '1s forwards forwards', 'banner-in 2.6s cubic-bezier(.2, .7, .2, 1) both',
    'blink 0.5s steps(2) 5', 'none', 'x 1s', 'x 1s -100ms',
    'x 0s ease-in 2 reverse both paused', 'x 1s linear infinite alternate',
  ];
  for (const text of cases) {
    const rec = parseAnimationShorthand(text);
    assert.deepEqual(parseAnimationShorthand(serializeAnimationShorthand(rec)), rec, text);
  }
  const trCases = ['transform .2s ease', 'visibility 0s 0.25s', 'none', 'all 1s', 'opacity 1s ease-in -50ms'];
  for (const text of trCases) {
    const rec = parseTransitionShorthand(text);
    assert.deepEqual(parseTransitionShorthand(serializeTransitionShorthand(rec)), rec, text);
  }
  assert.equal(serializeAnimationShorthand({ name: 'x', duration: -1 }), null);
  assert.equal(serializeAnimationShorthand([{ name: 'x', duration: 1 }, null]), null);
  assert.equal(serializeTransitionShorthand({ property: 'opacity', timingFunction: 'bogus' }), null);
});

test('m628 expandShorthand covers animation and transition', () => {
  assert.deepEqual(expandShorthand('animation', 'fade 1s ease-in 2 both, spin 2s linear'), {
    'animation-name': 'fade, spin',
    'animation-duration': '1s, 2s',
    'animation-delay': '0s, 0s',
    'animation-timing-function': 'ease-in, linear',
    'animation-iteration-count': '2, 1',
    'animation-direction': 'normal, normal',
    'animation-fill-mode': 'both, none',
    'animation-play-state': 'running, running',
  });
  assert.deepEqual(expandShorthand('transition', 'opacity .2s'), {
    'transition-property': 'opacity',
    'transition-duration': '0.2s',
    'transition-delay': '0s',
    'transition-timing-function': 'ease',
  });
  assert.equal(expandShorthand('animation', 'x -1s'), null);
  assert.equal(expandShorthand('animation', 'var(--anim)'), null);
});
