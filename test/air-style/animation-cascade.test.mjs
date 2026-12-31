import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { validateAnimationRecord, validateTransitionRecord } from '../../src/air-contracts/side-records.mjs';
import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import { doc, el } from './helpers.mjs';

const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(
    new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url))),
  ),
  {},
).exports;
const valueCoreAdapter = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
let priorValueCoreProvider = null;
test.before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider ?? null);
});
const expandShorthand = (prop, value, options) => valueCoreAdapter.expandShorthand(prop, value, options);
const parseAnimationShorthand = (text, options) => valueCoreAdapter.parseAnimationShorthand(text, options);
const parseTransitionShorthand = (text, options) => valueCoreAdapter.parseTransitionShorthand(text, options);
const serializeAnimationShorthand = (record) => valueCoreAdapter.serializeAnimationShorthand(record);
const serializeTransitionShorthand = (record) => valueCoreAdapter.serializeTransitionShorthand(record);

const VP = { width: 800, height: 600 };

function setup(rules, nodes, viewport = VP) {
  const h = createKernelTestHarness(rules);
  const res = h.resolveTree(doc(nodes), { viewport });
  assert.equal(res.nodeErrors.length, 0, 'kernel resolve produced no node errors');
  return h;
}

function assertClose(actual, expected, label, eps = 1e-6) {
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) <= eps, `${label}: ${actual} != ${expected}`);
}

// Compare two CSS shorthand strings token-by-token, tolerating the kernel's
// f32 channel rounding (~1e-7) on numeric tokens while keeping keywords exact.
function assertCssStringClose(actual, expected, label) {
  assert.equal(typeof actual, 'string', `${label}: expected a serialized string, got ${JSON.stringify(actual)}`);
  const a = actual.split(/[\s,]+/).filter(Boolean);
  const e = expected.split(/[\s,]+/).filter(Boolean);
  assert.equal(a.length, e.length, `${label}: ${JSON.stringify(actual)} vs ${JSON.stringify(expected)}`);
  for (let i = 0; i < e.length; i += 1) {
    const em = /^(-?(?:\d+\.?\d*|\.\d+))([a-z%]*)$/.exec(e[i]);
    if (em) {
      const am = /^(-?(?:\d+\.?\d*|\.\d+))([a-z%]*)$/.exec(a[i]);
      assert.ok(am, `${label}: token ${i} expected numeric ${e[i]}, got ${a[i]}`);
      assert.equal(am[2], em[2], `${label}: unit at token ${i}`);
      assertClose(Number(am[1]), Number(em[1]), `${label}: token ${i} value`);
    } else {
      assert.equal(a[i], e[i], `${label}: token ${i}`);
    }
  }
}

test('m628 shorthand then longhand composes per-longhand', () => {
  const a = el('div', { className: 'a' });
  const h = setup([
    { selector: '.a', declarations: { animation: 'fade 1s ease-in 2 both', 'animation-duration': '3s', 'animation-delay': '100ms' } },
  ], [a]);
  try {
    const style = h.getAnimationStyle(a);
    assert.equal(style.animations.name, 'fade');
    assertClose(style.animations.duration, 3, 'duration');
    assertClose(style.animations.delay, 0.1, 'delay');
    assert.equal(style.animations.timingFunction, 'ease-in');
    assert.equal(style.animations.iterationCount, 2);
    assert.equal(style.animations.direction, 'normal');
    assert.equal(style.animations.fillMode, 'both');
    assert.equal(style.animations.playState, 'running');
    assert.equal(style.transitions, null);
    assert.equal(validateAnimationRecord(style.animations).ok, true);
    assertCssStringClose(serializeAnimationShorthand(style.animations), 'fade 3s 0.1s ease-in 2 both', 'serialized animation');
  } finally {
    h.dispose();
  }
});

test('m628 longhand then shorthand resets every longhand', () => {
  const a = el('div', { className: 'a' });
  const b = el('div', { className: 'b' });
  const h = setup([
    { selector: '.a', declarations: { 'animation-duration': '3s', 'animation-delay': '9s', animation: 'fade 1s' } },
    { selector: '.b', declarations: { animation: 'fade 1s', 'animation-duration': '3s' } },
  ], [a, b]);
  try {
    const sa = h.getAnimationStyle(a);
    assert.equal(sa.animations.name, 'fade');
    assertClose(sa.animations.duration, 1, 'a duration');
    assertClose(sa.animations.delay, 0, 'a delay');
    assertCssStringClose(serializeAnimationShorthand(sa.animations), 'fade 1s', 'a serialized');
    const sb = h.getAnimationStyle(b);
    assertClose(sb.animations.duration, 3, 'b duration');
    assertCssStringClose(serializeAnimationShorthand(sb.animations), 'fade 3s', 'b serialized');
  } finally {
    h.dispose();
  }
});

test('m628 cross-rule cascade: later longhand beats earlier shorthand, earlier longhand loses', () => {
  const a = el('div', { className: 'a x' });
  const h = setup([
    { selector: '.a', declarations: { animation: 'fade 1s', 'animation-duration': '5s' } },
    { selector: '.x', declarations: { animation: 'spin 2s' } },
  ], [a]);
  try {
    const s = h.getAnimationStyle(a);
    assert.equal(s.animations.name, 'spin');
    assertClose(s.animations.duration, 2, 'later shorthand wins');
  } finally {
    h.dispose();
  }

  const b = el('div', { className: 'a x' });
  const h2 = setup([
    { selector: '.x', declarations: { animation: 'spin 2s' } },
    { selector: '.a', declarations: { 'animation-duration': '5s' } },
  ], [b]);
  try {
    const s = h2.getAnimationStyle(b);
    assert.equal(s.animations.name, 'spin');
    assertClose(s.animations.duration, 5, 'later longhand beats earlier shorthand');
  } finally {
    h2.dispose();
  }
});

test('m628 !important longhand beats normal shorthand and vice versa', () => {
  const a = el('div', { className: 'a' });
  const b = el('div', { className: 'b' });
  const h = setup([
    { selector: '.a', declarations: { animation: 'fade 1s', 'animation-duration': '2s !important' } },
    { selector: '.b', declarations: { 'animation-duration': '2s', animation: 'fade 1s !important' } },
  ], [a, b]);
  try {
    assertClose(h.getAnimationStyle(a).animations.duration, 2, 'important longhand wins');
    assertClose(h.getAnimationStyle(b).animations.duration, 1, 'important shorthand resets longhand');
  } finally {
    h.dispose();
  }
});

test('m628 list longhands cycle against shorthand list length', () => {
  const a = el('div', { className: 'a' });
  const h = setup([
    { selector: '.a', declarations: { animation: 'fade 1s, spin 2s', 'animation-iteration-count': 'infinite', 'animation-name': 'zoom' } },
  ], [a]);
  try {
    const style = h.getAnimationStyle(a);
    assert.equal(style.animations.length, 2);
    assert.equal(style.animations[0].name, 'zoom');
    assert.equal(style.animations[0].iterationCount, 'infinite');
    assertClose(style.animations[0].duration, 1, 'first list duration');
    assert.equal(style.animations[1].name, 'zoom');
    assert.equal(style.animations[1].iterationCount, 'infinite');
    assertClose(style.animations[1].duration, 2, 'second list duration');
    assertCssStringClose(
      serializeAnimationShorthand(style.animations),
      'zoom 1s infinite, zoom 2s infinite',
      'cycled list serialized',
    );
  } finally {
    h.dispose();
  }

  const b = el('div', { className: 'b' });
  const h2 = setup([
    { selector: '.b', declarations: { animation: 'fade 1s', 'animation-name': 'zoom, spin' } },
  ], [b]);
  try {
    const style = h2.getAnimationStyle(b);
    assert.equal(style.animations.length, 2);
    assert.deepEqual(style.animations.map((entry) => entry.name), ['zoom', 'spin']);
    assertCssStringClose(serializeAnimationShorthand(style.animations), 'zoom 1s, spin 1s', 'shorter list cycles');
  } finally {
    h2.dispose();
  }
});

test('m628 longhand-only declarations compose with initial values', () => {
  const a = el('div', { className: 'a' });
  const b = el('div', { className: 'b' });
  const h = setup([
    { selector: '.a', declarations: { 'animation-duration': '2s' } },
    { selector: '.b', declarations: { 'transition-duration': '.01ms', 'transition-property': 'all' } },
  ], [a, b]);
  try {
    const sa = h.getAnimationStyle(a);
    assert.equal(sa.animations.name, null);
    assertClose(sa.animations.duration, 2, 'longhand-only duration');
    assertClose(sa.animations.delay, 0, 'initial delay');
    assert.equal(sa.animations.timingFunction, 'ease');
    assert.equal(sa.animations.iterationCount, 1);
    assert.equal(sa.animations.direction, 'normal');
    assert.equal(sa.animations.fillMode, 'none');
    assert.equal(sa.animations.playState, 'running');
    assert.equal(sa.transitions, null);
    assertCssStringClose(serializeAnimationShorthand(sa.animations), '2s none', 'animation longhand-only serialized');

    const sb = h.getAnimationStyle(b);
    assert.equal(sb.animations, null);
    assert.equal(sb.transitions.property, 'all');
    assertClose(sb.transitions.duration, 0.00001, 'transition duration');
    assertClose(sb.transitions.delay, 0, 'transition delay');
    assert.equal(sb.transitions.timingFunction, 'ease');
    assertCssStringClose(serializeTransitionShorthand(sb.transitions), 'all 0.00001s', 'transition serialized');
  } finally {
    h.dispose();
  }
});

test('m628 media-gated longhand override (reduced-motion shape)', () => {
  const rules = [
    { selector: '.a', declarations: { animation: 'fade 2s ease-in-out infinite alternate', transition: 'opacity .2s ease' } },
    { selector: '.a', media: { maxWidth: 700 }, declarations: { 'animation-duration': '.01ms', 'animation-iteration-count': '1', 'transition-duration': '.01ms' } },
  ];
  const wideNode = el('div', { className: 'a' });
  const wide = setup(rules, [wideNode], { width: 800, height: 600 });
  try {
    const sw = wide.getAnimationStyle(wideNode);
    assert.equal(sw.animations.name, 'fade');
    assertClose(sw.animations.duration, 2, 'wide duration');
    assert.equal(sw.animations.timingFunction, 'ease-in-out');
    assert.equal(sw.animations.iterationCount, 'infinite');
    assert.equal(sw.animations.direction, 'alternate');
    assertCssStringClose(
      serializeAnimationShorthand(sw.animations),
      'fade 2s ease-in-out infinite alternate',
      'wide serialized',
    );
  } finally {
    wide.dispose();
  }

  const narrowNode = el('div', { className: 'a' });
  const narrow = setup(rules, [narrowNode], { width: 600, height: 600 });
  try {
    const sn = narrow.getAnimationStyle(narrowNode);
    assertClose(sn.animations.duration, 0.00001, 'media override duration');
    assert.equal(sn.animations.iterationCount, 1);
    assert.equal(sn.animations.direction, 'alternate');
    assertCssStringClose(
      serializeAnimationShorthand(sn.animations),
      'fade 0.00001s ease-in-out alternate',
      'narrow serialized',
    );
    assert.equal(sn.transitions.property, 'opacity');
    assertClose(sn.transitions.duration, 0.00001, 'media override transition duration');
    assertCssStringClose(serializeTransitionShorthand(sn.transitions), 'opacity 0.00001s', 'narrow transition serialized');
  } finally {
    narrow.dispose();
  }
});

test('m628 invalid shorthand and longhand fall through to valid declarations', () => {
  const a = el('div', { className: 'a bad' });
  const h = setup([
    { selector: '.a', declarations: { animation: 'fade 1s linear', transition: 'opacity .2s' } },
    { selector: '.bad', declarations: { animation: 'bad -1s', transition: 'opacity -1s' } },
  ], [a]);
  try {
    const s = h.getAnimationStyle(a);
    assert.equal(s.animations.name, 'fade');
    assertClose(s.animations.duration, 1, 'valid animation kept');
    assert.equal(s.animations.timingFunction, 'linear');
    assert.equal(s.transitions.property, 'opacity');
    assertClose(s.transitions.duration, 0.2, 'valid transition kept');
  } finally {
    h.dispose();
  }

  const b = el('div', { className: 'b c' });
  const h2 = setup([
    { selector: '.b', declarations: { animation: 'fade 1s' } },
    { selector: '.c', declarations: { 'animation-duration': 'bogus', animation: 'x -2s' } },
  ], [b]);
  try {
    const s = h2.getAnimationStyle(b);
    assert.equal(s.animations.name, 'fade');
    assertClose(s.animations.duration, 1, 'invalid later declarations dropped');
  } finally {
    h2.dispose();
  }
});

test('m628 initial resets the shorthand, following longhand re-arms compositely', () => {
  const a = el('div', { className: 'a' });
  const b = el('div', { className: 'b' });
  const h = setup([
    { selector: '.a', declarations: { animation: 'initial', 'animation-name': 'fade' } },
    { selector: '.b', declarations: { animation: 'fade 1s', 'animation-duration': 'initial' } },
  ], [a, b]);
  try {
    const sa = h.getAnimationStyle(a);
    assert.equal(sa.animations.name, 'fade');
    assertClose(sa.animations.duration, 0, 'initial resets duration');
    assertCssStringClose(serializeAnimationShorthand(sa.animations), 'fade', 'a serialized');
    const sb = h.getAnimationStyle(b);
    assert.equal(sb.animations.name, 'fade');
    assertClose(sb.animations.duration, 0, 'longhand initial resets duration');
  } finally {
    h.dispose();
  }
});

test('m628 transition shorthand plus longhand composes', () => {
  const a = el('div', { className: 'a' });
  const h = setup([
    { selector: '.a', declarations: { transition: 'opacity .2s ease', 'transition-delay': '50ms' } },
  ], [a]);
  try {
    const style = h.getAnimationStyle(a);
    assert.equal(style.animations, null);
    assert.equal(style.transitions.property, 'opacity');
    assertClose(style.transitions.duration, 0.2, 'transition duration');
    assertClose(style.transitions.delay, 0.05, 'transition delay');
    assert.equal(style.transitions.timingFunction, 'ease');
    assert.equal(validateTransitionRecord(style.transitions).ok, true);
    assertCssStringClose(serializeTransitionShorthand(style.transitions), 'opacity 0.2s 0.05s', 'transition serialized');
  } finally {
    h.dispose();
  }
});

test('m628 shorthand-only normalizes to canonical CSS tokens; var() shorthand composes', () => {
  const a = el('div', { className: 'a' });
  const b = el('div', { className: 'b' });
  const h = setup([
    { selector: '.a', declarations: { animation: 'Pulse  2S linear', transition: 'transform .2s ease, opacity 1s' } },
    { selector: '.b', declarations: { '--anim': 'fade 1s linear', animation: 'var(--anim)' } },
  ], [a, b]);
  try {
    const sa = h.getAnimationStyle(a);
    assert.equal(sa.animations.name, 'Pulse');
    assertClose(sa.animations.duration, 2, 'case-insensitive time unit');
    assert.equal(sa.animations.timingFunction, 'linear');
    assertCssStringClose(serializeAnimationShorthand(sa.animations), 'Pulse 2s linear', 'normalized animation serialized');
    assert.equal(sa.transitions.length, 2);
    assert.equal(sa.transitions[0].property, 'transform');
    assertClose(sa.transitions[0].duration, 0.2, 'first transition duration');
    assert.equal(sa.transitions[1].property, 'opacity');
    assertClose(sa.transitions[1].duration, 1, 'second transition duration');
    assertCssStringClose(
      serializeTransitionShorthand(sa.transitions),
      'transform 0.2s, opacity 1s',
      'transition list serialized',
    );

    const sb = h.getAnimationStyle(b);
    assert.equal(sb.animations.name, 'fade');
    assertClose(sb.animations.duration, 1, 'var() shorthand duration');
    assert.equal(sb.animations.timingFunction, 'linear');
  } finally {
    h.dispose();
  }
});

test('m628 animation: none yields a default record', () => {
  const a = el('div', { className: 'a' });
  const h = setup([
    { selector: '.a', declarations: { animation: 'none' } },
  ], [a]);
  try {
    const style = h.getAnimationStyle(a);
    assert.equal(style.animations.name, null);
    assertClose(style.animations.duration, 0, 'none duration');
    assertClose(style.animations.delay, 0, 'none delay');
    assert.equal(style.animations.timingFunction, 'ease');
    assert.equal(style.animations.iterationCount, 1);
    assert.equal(style.animations.direction, 'normal');
    assert.equal(style.animations.fillMode, 'none');
    assert.equal(style.animations.playState, 'running');
    assertCssStringClose(serializeAnimationShorthand(style.animations), 'none', 'none serialized');
  } finally {
    h.dispose();
  }
});

test('m628 no animation declarations: null style, non-relevant computed box', () => {
  const a = el('div', { className: 'a' });
  const b = el('div', { className: 'b' });
  const h = setup([
    { selector: '.a', declarations: { color: 'red' } },
    { selector: '.b', declarations: { 'animation-duration': '1s' } },
  ], [a, b]);
  try {
    assert.equal(h.getAnimationStyle(a), null);
    assert.equal(h.getComputedBox(a).relevant, false, 'no extras relevant for a plain color element');
    assert.equal(h.getAnimationStyle(b).animations.name, null);
    assertClose(h.getAnimationStyle(b).animations.duration, 1, 'longhand duration');
    assertCssStringClose(serializeAnimationShorthand(h.getAnimationStyle(b).animations), '1s none', 'b serialized');
  } finally {
    h.dispose();
  }
});

test('m628 pseudo-element animation cascade', () => {
  const a = el('div', { className: 'a' });
  const h = setup([
    { selector: '.a::before', declarations: { content: '""', animation: 'fade 1s', 'animation-delay': '200ms' } },
  ], [a]);
  try {
    const pseudoRow = h.resolvePseudo(a, '::before', { viewport: VP });
    assert.ok(pseudoRow instanceof Uint32Array, '::before row resolves');
    const pseudoStyle = h.getAnimationStyle(a, '::before');
    assert.equal(pseudoStyle.animations.name, 'fade');
    assertClose(pseudoStyle.animations.duration, 1, 'pseudo duration');
    assertClose(pseudoStyle.animations.delay, 0.2, 'pseudo delay');
    assertCssStringClose(serializeAnimationShorthand(pseudoStyle.animations), 'fade 1s 0.2s', 'pseudo serialized');
    assert.equal(h.getAnimationStyle(a), null, 'origin element has no animation');
  } finally {
    h.dispose();
  }
});

test('m628 structured records validate and serialize back to the extras string', () => {
  const a = el('div', { className: 'a' });
  const h = setup([
    { selector: '.a', declarations: { animation: 'fade 1s ease-in 2 both, spin 2s linear infinite alternate', 'animation-duration': '3s', transition: 'opacity .2s ease, transform 1s', 'transition-delay': '50ms' } },
  ], [a]);
  try {
    const style = h.getAnimationStyle(a);
    assert.equal(validateAnimationRecord(style.animations[1]).ok, true);
    assert.equal(validateTransitionRecord(style.transitions[1]).ok, true);
    assertCssStringClose(
      serializeAnimationShorthand(style.animations),
      'fade 3s ease-in 2 both, spin 3s linear infinite alternate',
      'animation list serialized',
    );
    assertCssStringClose(
      serializeTransitionShorthand(style.transitions),
      'opacity 0.2s 0.05s, transform 1s 0.05s',
      'transition list serialized',
    );
  } finally {
    h.dispose();
  }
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
