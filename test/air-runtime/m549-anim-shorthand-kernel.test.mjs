/**
 * M549: animation/transition shorthand parsing in render-plan-anim-records is
 * kernel-only through the bound value core adapter
 * (`resolveValueCoreAdapter().parseAnimationShorthand` /
 * `.parseTransitionShorthand`). There is no retired JS value-parser oracle
 * fallback: an
 * unbound provider (null or a provider resolving to null) fails closed with a
 * typed `ValueCoreAdapterError` (`VALUE_CORE_ADAPTER_MISSING_EXPORTS`,
 * `details.reason === 'value-core-adapter-unbound'`).
 *
 * Self-contained (no cargo, never skipped): instantiates the committed unified
 * core `crates/audit-core/dist/audit_core.wasm` and drives
 * the public resolver/running-state surfaces:
 *   1. kernel shorthand parsing against literal CSS Animations/Transitions
 *      spec expectations across 48 animation shorthands and 31 transition
 *      shorthands (name-first vs duration-first, multi-comma lists, steps()/
 *      cubic-bezier(), iteration/direction/fill/play-state keywords, `none`,
 *      invalid CSS -> null) within f32 tolerance 1e-4 on numbers;
 *   2. `hasRunningAnimationRecord` running-state literals over kernel-parsed
 *      records, plus the pure-JS sampler staying provider-free;
 *   3. kernel spy call counts > 0 when bound and 0 when unbound (the unbound
 *      path throws before reaching any kernel export), plus lazy provider
 *      resolution (structured records / blank shorthands never resolve the
 *      provider);
 *   4. kernel/provider failure propagation: a status 11 (OUT_OF_BOUNDS) stub
 *      raises a typed ValueCoreAdapterError out of the public functions and is
 *      never swallowed into a null/[] fallback.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import * as animRecords from '../../src/air-runtime/render-plan-anim-records.mjs';
import {
  hasRunningAnimationRecord,
  resolveAnimationRecordsForStyle,
  resolveTransitionRecordsForStyle,
  sampleAnimatedStyle,
} from '../../src/air-runtime/render-plan-anim-records.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const wasmBytes = new Uint8Array(readFileSync(WASM_PATH));
const wasmModule = new WebAssembly.Module(wasmBytes);
const realExports = new WebAssembly.Instance(wasmModule, {}).exports;
const realMemory = realExports.memory;

const INITIAL_PROVIDER = getValueCoreAdapterProvider();

test.afterEach(() => {
  setValueCoreAdapterProvider(INITIAL_PROVIDER);
});

function withProvider(provider, fn) {
  const previous = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(provider);
  try {
    return fn();
  } finally {
    setValueCoreAdapterProvider(previous);
  }
}

// Plain wrapper object (a raw Proxy over the wasm exports table is rejected by
// JS Proxy invariants: wasm export properties are non-configurable data props).
function wrapExports(overrides = {}) {
  const out = { memory: realMemory };
  for (const key of Object.keys(realExports)) {
    if (key === 'memory') continue;
    out[key] = (...args) => realExports[key](...args);
  }
  for (const [key, value] of Object.entries(overrides)) out[key] = value;
  return out;
}

function realAdapter() {
  return createValueCoreAdapter({ exports: realExports, memory: realMemory });
}

const counters = { animation: 0, transition: 0 };
const countingExports = wrapExports({
  air_style_value_parse_animation_shorthand: (...args) => {
    counters.animation += 1;
    return realExports.air_style_value_parse_animation_shorthand(...args);
  },
  air_style_value_parse_transition_shorthand: (...args) => {
    counters.transition += 1;
    return realExports.air_style_value_parse_transition_shorthand(...args);
  },
});
const countingAdapter = createValueCoreAdapter({ exports: countingExports, memory: realMemory });

const NUMERIC_TOLERANCE = 1e-4;

// CSS Animations spec defaults for omitted sub-properties: duration 0s, delay
// 0s, timing-function `ease`, iteration-count 1, direction `normal`, fill-mode
// `none`, play-state `running`. A single-name record carries the authored name.
function animationRecord(overrides = {}) {
  return {
    name: null,
    duration: 0,
    delay: 0,
    timingFunction: 'ease',
    iterationCount: 1,
    direction: 'normal',
    fillMode: 'none',
    playState: 'running',
    ...overrides,
  };
}

// CSS Transitions spec defaults for omitted sub-properties: property `all`,
// duration 0s, delay 0s, timing-function `ease`.
function transitionRecord(overrides = {}) {
  return {
    property: 'all',
    duration: 0,
    delay: 0,
    timingFunction: 'ease',
    ...overrides,
  };
}

const ANIMATION_CASES = [
  ['fade 200ms ease-in-out 0.1s infinite alternate forwards running', animationRecord({
    name: 'fade', duration: 0.2, delay: 0.1, timingFunction: 'ease-in-out',
    iterationCount: 'infinite', direction: 'alternate', fillMode: 'forwards', playState: 'running',
  })],
  ['fade 200ms', animationRecord({ name: 'fade', duration: 0.2 })],
  ['200ms fade', animationRecord({ name: 'fade', duration: 0.2 })],
  ['fade 0.3s ease', animationRecord({ name: 'fade', duration: 0.3 })],
  ['a 1s, b 2s linear', [
    animationRecord({ name: 'a', duration: 1 }),
    animationRecord({ name: 'b', duration: 2, timingFunction: 'linear' }),
  ]],
  ['a 1s ease-in, b 2s ease-out 0.5s, c 3s infinite', [
    animationRecord({ name: 'a', duration: 1, timingFunction: 'ease-in' }),
    animationRecord({ name: 'b', duration: 2, delay: 0.5, timingFunction: 'ease-out' }),
    animationRecord({ name: 'c', duration: 3, iterationCount: 'infinite' }),
  ]],
  ['steps(4,end) 1s foo', animationRecord({ name: 'foo', duration: 1, timingFunction: 'steps(4,end)' })],
  ['cubic-bezier(0.1,0.2,0.3,0.4) 300ms x', animationRecord({
    name: 'x', duration: 0.3, timingFunction: 'cubic-bezier(0.1,0.2,0.3,0.4)',
  })],
  ['none', animationRecord({ name: null, duration: 0 })],
  ['invalid!!!', null],
  ['a 1s 2s 3s', null],
  ['1s', animationRecord({ name: null, duration: 1 })],
  ['ease 100ms', animationRecord({ name: null, duration: 0.1 })],
  ['a 0.5s 2 reverse both paused', animationRecord({
    name: 'a', duration: 0.5, iterationCount: 2, direction: 'reverse', fillMode: 'both', playState: 'paused',
  })],
  ['spin 1s linear infinite', animationRecord({
    name: 'spin', duration: 1, timingFunction: 'linear', iterationCount: 'infinite',
  })],
  ['pulse 750ms alternate 2', animationRecord({
    name: 'pulse', duration: 0.75, direction: 'alternate', iterationCount: 2,
  })],
  ['slide-in 250ms cubic-bezier(0.25, 0.1, 0.25, 1) both', animationRecord({
    name: 'slide-in', duration: 0.25, timingFunction: 'cubic-bezier(0.25, 0.1, 0.25, 1)', fillMode: 'both',
  })],
  ['fade 1.5s steps(5, jump-end) 100ms 3 normal none running', animationRecord({
    name: 'fade', duration: 1.5, delay: 0.1, timingFunction: 'steps(5, jump-end)', iterationCount: 3,
  })],
  ['wobble 2s ease-in-out infinite alternate-reverse', animationRecord({
    name: 'wobble', duration: 2, timingFunction: 'ease-in-out', iterationCount: 'infinite', direction: 'alternate-reverse',
  })],
  ['bounce .4s ease-out backwards', animationRecord({
    name: 'bounce', duration: 0.4, timingFunction: 'ease-out', fillMode: 'backwards',
  })],
  ['flip 1s 0.2s 2 alternate both', animationRecord({
    name: 'flip', duration: 1, delay: 0.2, iterationCount: 2, direction: 'alternate', fillMode: 'both',
  })],
  ['zoom 500ms ease-in 0s 1 forwards', animationRecord({
    name: 'zoom', duration: 0.5, timingFunction: 'ease-in', fillMode: 'forwards',
  })],
  ['a 1s, b 2s', [
    animationRecord({ name: 'a', duration: 1 }),
    animationRecord({ name: 'b', duration: 2 }),
  ]],
  ['a 1s, b 2s, c 3s', [
    animationRecord({ name: 'a', duration: 1 }),
    animationRecord({ name: 'b', duration: 2 }),
    animationRecord({ name: 'c', duration: 3 }),
  ]],
  ['x 2s step-start', animationRecord({ name: 'x', duration: 2, timingFunction: 'step-start' })],
  ['x 2s step-end', animationRecord({ name: 'x', duration: 2, timingFunction: 'step-end' })],
  ['x 100ms steps(4, jump-none)', animationRecord({ name: 'x', duration: 0.1, timingFunction: 'steps(4, jump-none)' })],
  ['a 100ms, b 200ms', [
    animationRecord({ name: 'a', duration: 0.1 }),
    animationRecord({ name: 'b', duration: 0.2 }),
  ]],
  ['scale 1s cubic-bezier(0, 0, 1, 1)', animationRecord({
    name: 'scale', duration: 1, timingFunction: 'cubic-bezier(0, 0, 1, 1)',
  })],
  ['a 1s 0.5s infinite', animationRecord({ name: 'a', duration: 1, delay: 0.5, iterationCount: 'infinite' })],
  ['fade 0s', animationRecord({ name: 'fade', duration: 0 })],
  ['fade -1s', null],
  ['a 1s, ', null],
  ['a 1s ease ease', null],
  ['foo 1s, bar 2s linear, baz 3s infinite', [
    animationRecord({ name: 'foo', duration: 1 }),
    animationRecord({ name: 'bar', duration: 2, timingFunction: 'linear' }),
    animationRecord({ name: 'baz', duration: 3, iterationCount: 'infinite' }),
  ]],
  ['a 1.5s 2.5 normal', animationRecord({ name: 'a', duration: 1.5, iterationCount: 2.5 })],
  ['a 1s both', animationRecord({ name: 'a', duration: 1, fillMode: 'both' })],
  ['both 1s', animationRecord({ name: null, duration: 1, fillMode: 'both' })],
  ['paused 1s', animationRecord({ name: null, duration: 1, playState: 'paused' })],
  ['name 1s paused', animationRecord({ name: 'name', duration: 1, playState: 'paused' })],
  ['a 1s 2 3', null],
  ['a 1s infinite 2', null],
  ['a 1s linear ease', null],
  ['   ', null],
  ['', null],
  ['a 1s steps(2, jump-start) 0.25s reverse', animationRecord({
    name: 'a', duration: 1, delay: 0.25, timingFunction: 'steps(2, jump-start)', direction: 'reverse',
  })],
  ['b 0.75s cubic-bezier(0.42, 0, 0.58, 1) forwards 3 alternate running', animationRecord({
    name: 'b', duration: 0.75, timingFunction: 'cubic-bezier(0.42, 0, 0.58, 1)',
    fillMode: 'forwards', iterationCount: 3, direction: 'alternate',
  })],
  ['c 2s linear 1s infinite normal both', animationRecord({
    name: 'c', duration: 2, delay: 1, timingFunction: 'linear', iterationCount: 'infinite', fillMode: 'both',
  })],
];

const TRANSITION_CASES = [
  ['opacity 150ms ease', transitionRecord({ property: 'opacity', duration: 0.15 })],
  ['transform 0.3s cubic-bezier(0.1,0.2,0.3,0.4) 50ms, width 1s linear', [
    transitionRecord({
      property: 'transform', duration: 0.3, delay: 0.05, timingFunction: 'cubic-bezier(0.1,0.2,0.3,0.4)',
    }),
    transitionRecord({ property: 'width', duration: 1, timingFunction: 'linear' }),
  ]],
  ['all 100ms', transitionRecord({ property: 'all', duration: 0.1 })],
  ['none', transitionRecord({ property: 'none', duration: 0 })],
  ['invalid !!!', null],
  ['color 1s 2s', transitionRecord({ property: 'color', duration: 1, delay: 2 })],
  ['1s', transitionRecord({ property: 'all', duration: 1 })],
  ['--x 1s linear', transitionRecord({ property: '--x', duration: 1, timingFunction: 'linear' })],
  ['width 1s, height 2s ease-in 1s', [
    transitionRecord({ property: 'width', duration: 1 }),
    transitionRecord({ property: 'height', duration: 2, delay: 1, timingFunction: 'ease-in' }),
  ]],
  ['opacity 200ms linear 100ms', transitionRecord({
    property: 'opacity', duration: 0.2, delay: 0.1, timingFunction: 'linear',
  })],
  ['background-color .5s ease-in-out', transitionRecord({
    property: 'background-color', duration: 0.5, timingFunction: 'ease-in-out',
  })],
  ['opacity 0.25s', transitionRecord({ property: 'opacity', duration: 0.25 })],
  ['width 1s steps(4, end)', transitionRecord({ property: 'width', duration: 1, timingFunction: 'steps(4, end)' })],
  ['height 2s step-start 0.5s', transitionRecord({
    property: 'height', duration: 2, delay: 0.5, timingFunction: 'step-start',
  })],
  ['margin 1s ease, padding 2s linear, color 3s ease-in-out 1s', [
    transitionRecord({ property: 'margin', duration: 1 }),
    transitionRecord({ property: 'padding', duration: 2, timingFunction: 'linear' }),
    transitionRecord({ property: 'color', duration: 3, delay: 1, timingFunction: 'ease-in-out' }),
  ]],
  ['opacity 100ms, transform 200ms', [
    transitionRecord({ property: 'opacity', duration: 0.1 }),
    transitionRecord({ property: 'transform', duration: 0.2 }),
  ]],
  ['none 1s linear', transitionRecord({ property: 'none', duration: 1, timingFunction: 'linear' })],
  ['all 0s', transitionRecord({ property: 'all', duration: 0 })],
  ['opacity -100ms', null],
  ['transform 1s 2s 3s', null],
  ['opacity 1s ease ease', null],
  ['x 1s, y 2s', [
    transitionRecord({ property: 'x', duration: 1 }),
    transitionRecord({ property: 'y', duration: 2 }),
  ]],
  ['opacity 1s cubic-bezier(0.4, 0, 0.2, 1)', transitionRecord({
    property: 'opacity', duration: 1, timingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
  })],
  ['border-color 300ms linear 50ms', transitionRecord({
    property: 'border-color', duration: 0.3, delay: 0.05, timingFunction: 'linear',
  })],
  ['opacity 500ms 100ms ease-in', transitionRecord({
    property: 'opacity', duration: 0.5, delay: 0.1, timingFunction: 'ease-in',
  })],
  ['all 100ms ease 50ms', transitionRecord({ property: 'all', duration: 0.1, delay: 0.05 })],
  ['width 1s 2s', transitionRecord({ property: 'width', duration: 1, delay: 2 })],
  ['', null],
  ['   ', null],
  ['opacity 150ms ease, ', null],
  ['1.25s all', transitionRecord({ property: 'all', duration: 1.25 })],
];

// Public resolvers always return an array (single record wrapped, comma list
// flattened) or null; compare record fields against the literal expectation.
function assertRecordClose(actual, expected, label) {
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), `${label}: record keys`);
  for (const key of Object.keys(expected)) {
    if (typeof expected[key] === 'number') {
      assert.equal(typeof actual[key], 'number', `${label}.${key}: number expected, got ${typeof actual[key]}`);
      assert.ok(
        Math.abs(actual[key] - expected[key]) <= NUMERIC_TOLERANCE,
        `${label}.${key}: expected ~${expected[key]}, got ${actual[key]}`,
      );
    } else {
      assert.equal(actual[key], expected[key], `${label}.${key}`);
    }
  }
}

function assertRecordsClose(actual, expected, label) {
  if (expected === null) {
    assert.equal(actual, null, `${label}: invalid CSS must resolve to null`);
    return;
  }
  assert.ok(Array.isArray(actual), `${label}: resolver returns an array for valid CSS, got ${JSON.stringify(actual)}`);
  const expectedList = Array.isArray(expected) ? expected : [expected];
  assert.equal(actual.length, expectedList.length, `${label}: record count`);
  for (let i = 0; i < expectedList.length; i += 1) {
    assertRecordClose(actual[i], expectedList[i], `${label}[${i}]`);
  }
}

function assertTypedError(fn, code, reason) {
  let caught = null;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof ValueCoreAdapterError, `expected ValueCoreAdapterError, got ${caught}`);
  assert.equal(caught.name, 'ValueCoreAdapterError');
  if (code !== undefined) assert.equal(caught.code, code);
  if (reason !== undefined) assert.equal(caught.details.reason, reason);
  return caught;
}

function fadeFrames(value = '1') {
  return new Map([['fade', [
    { offset: 0, declarations: { opacity: '0' } },
    { offset: 1, declarations: { opacity: value } },
  ]]]);
}

// ---------------------------------------------------------------------------
// 1. Kernel shorthand parsing against literal CSS spec expectations
// ---------------------------------------------------------------------------

test('M549 kernel shorthand parsing matches CSS Animations literals (48 animation shorthands)', () => {
  assert.ok(ANIMATION_CASES.length >= 30, 'expected 30+ animation shorthand cases');
  const bound = withProvider(countingAdapter, () => ANIMATION_CASES.map(
    ([animation]) => resolveAnimationRecordsForStyle({ animation }),
  ));
  for (let i = 0; i < ANIMATION_CASES.length; i += 1) {
    const [shorthand, expected] = ANIMATION_CASES[i];
    assertRecordsClose(bound[i], expected, `animation[${i}] ${JSON.stringify(shorthand)}`);
  }
  // Invalid declarations are CSS-null; comma lists flatten into one array.
  assert.equal(bound[ANIMATION_CASES.findIndex(([s]) => s === 'invalid!!!')], null);
  assert.equal(bound[ANIMATION_CASES.findIndex(([s]) => s === 'a 1s 2s 3s')], null);
  assert.equal(bound[ANIMATION_CASES.findIndex(([s]) => s === '')], null);
  assert.equal(bound[ANIMATION_CASES.findIndex(([s]) => s === 'a 1s, b 2s linear')].length, 2, 'comma list yields two records');
});

test('M549 kernel shorthand parsing matches CSS Transitions literals (31 transition shorthands)', () => {
  assert.ok(TRANSITION_CASES.length >= 20, 'expected 20+ transition shorthand cases');
  const bound = withProvider(countingAdapter, () => TRANSITION_CASES.map(
    ([transition]) => resolveTransitionRecordsForStyle({ transition }),
  ));
  for (let i = 0; i < TRANSITION_CASES.length; i += 1) {
    const [shorthand, expected] = TRANSITION_CASES[i];
    assertRecordsClose(bound[i], expected, `transition[${i}] ${JSON.stringify(shorthand)}`);
  }
  assert.equal(bound[TRANSITION_CASES.findIndex(([s]) => s === 'invalid !!!')], null);
  assert.equal(bound[TRANSITION_CASES.findIndex(([s]) => s === 'opacity -100ms')], null);
  assert.equal(bound[TRANSITION_CASES.findIndex(([s]) => s === '')], null);
  assert.equal(bound[TRANSITION_CASES.findIndex(([s]) => s.startsWith('transform 0.3s'))].length, 2, 'comma list yields two records');
});

test('M549 unbound provider fails closed with typed ValueCoreAdapterError on every shorthand entry', () => {
  for (const provider of [null, () => null]) {
    const label = provider === null ? 'null provider' : 'provider resolving to null';
    const animError = assertTypedError(
      () => withProvider(provider, () => resolveAnimationRecordsForStyle({ animation: 'fade 200ms' })),
      VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      'value-core-adapter-unbound',
    );
    assert.equal(animError.details.operation, 'parseAnimationShorthand', `${label}: animation operation`);
    const transError = assertTypedError(
      () => withProvider(provider, () => resolveTransitionRecordsForStyle({ transition: 'opacity 150ms ease' })),
      VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      'value-core-adapter-unbound',
    );
    assert.equal(transError.details.operation, 'parseTransitionShorthand', `${label}: transition operation`);
    const runningError = assertTypedError(
      () => withProvider(provider, () => hasRunningAnimationRecord({ animation: 'fade 1s' }, () => fadeFrames().get('fade'), 100)),
      VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      'value-core-adapter-unbound',
    );
    assert.equal(runningError.details.operation, 'parseAnimationShorthand', `${label}: running-state operation`);
    assertTypedError(
      () => withProvider(provider, () => sampleAnimatedStyle({
        style: { animation: 'fade 1s linear', opacity: 0 },
        keyframesOf: fadeFrames(),
        timeMs: 350,
      })),
      VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      'value-core-adapter-unbound',
    );
  }
  assert.equal(getValueCoreAdapterProvider(), INITIAL_PROVIDER, 'provider restored after unbound checks');
});

test('M549 hasRunningAnimationRecord evaluates kernel shorthand records with literal running states', () => {
  const styles = [
    'fade 1s linear',
    'fade 200ms ease-in-out 0.1s',
    'fade 1s 0.25s infinite alternate',
    'fade 0.5s, fade 1s ease-in 0.2s',
    'fade 1s steps(4, end) 0.1s reverse both',
    'fade 1s linear forwards running',
    'fade 2s linear paused',
    'fade 200ms',
  ];
  const framesByName = fadeFrames();
  const lookup = (name) => framesByName.get(name) ?? null;
  const times = [50, 350, 1250];
  // CSS Animations timing literals per style at [50, 350, 1250] ms: a record is
  // time-dependent while `elapsed - delay` is in the delay phase (< 0) or inside
  // the active interval (duration * iterationCount, infinite for `infinite`);
  // `paused` records never count, and fill modes do not extend the running span.
  //   fade 1s linear                     -> [T, T, F]
  //   fade 200ms ease-in-out 0.1s        -> [T, F, F]  (delay 100ms, active until 300ms)
  //   fade 1s 0.25s infinite alternate   -> [T, T, T]
  //   fade 0.5s, fade 1s ease-in 0.2s    -> [T, T, F]  (second record active until 1200ms)
  //   fade 1s steps(4, end) 0.1s reverse -> [T, T, F]  (delay 100ms, active until 1100ms)
  //   fade 1s linear forwards running    -> [T, T, F]
  //   fade 2s linear paused              -> [F, F, F]
  //   fade 200ms                         -> [T, F, F]
  const expectedRunningByStyle = [
    [true, true, false],
    [true, false, false],
    [true, true, true],
    [true, true, false],
    [true, true, false],
    [true, true, false],
    [false, false, false],
    [true, false, false],
  ];

  counters.animation = 0;
  const bound = withProvider(countingAdapter, () => {
    const out = [];
    for (const animation of styles) {
      for (const elapsedMs of times) {
        out.push(hasRunningAnimationRecord({ animation }, lookup, elapsedMs));
      }
    }
    return out;
  });
  assert.ok(counters.animation >= styles.length * times.length, 'hasRunningAnimationRecord resolves shorthand via kernel');
  const boundCalls = counters.animation;

  const expected = expectedRunningByStyle.flat();
  assert.deepEqual(bound, expected, 'running states match the CSS timing literals');
  assert.ok(bound.some((v) => v === true) && bound.some((v) => v === false), 'running states vary');

  // Unbound: typed fail-closed error, zero kernel calls.
  counters.animation = 0;
  const unboundError = assertTypedError(
    () => withProvider(null, () => hasRunningAnimationRecord({ animation: 'fade 1s' }, lookup, 50)),
    VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    'value-core-adapter-unbound',
  );
  assert.equal(unboundError.details.operation, 'parseAnimationShorthand');
  assert.equal(counters.animation, 0, 'unbound hasRunningAnimationRecord never calls kernel');

  // sampleAnimatedStyle resolves the provider for the shorthand itself, but an
  // opacity-only animation must never reach the property-endpoint kernel
  // parsers (parseTransform / parseColor / parseShadowList / parseLength).
  const endpointCounts = { transform: 0, color: 0, shadow: 0, length: 0 };
  const endpointSpyExports = wrapExports({
    air_style_value_parse_transform: (...args) => {
      endpointCounts.transform += 1;
      return realExports.air_style_value_parse_transform(...args);
    },
    air_style_value_parse_color: (...args) => {
      endpointCounts.color += 1;
      return realExports.air_style_value_parse_color(...args);
    },
    air_style_value_parse_shadow_list: (...args) => {
      endpointCounts.shadow += 1;
      return realExports.air_style_value_parse_shadow_list(...args);
    },
    air_style_value_parse_length: (...args) => {
      endpointCounts.length += 1;
      return realExports.air_style_value_parse_length(...args);
    },
  });
  const endpointSpyAdapter = createValueCoreAdapter({ exports: endpointSpyExports, memory: realMemory });
  const sampled = withProvider(endpointSpyAdapter, () => sampleAnimatedStyle({
    style: { animation: 'fade 1s linear', opacity: 0 },
    keyframesOf: fadeFrames(),
    timeMs: 350,
  }));
  assert.ok(sampled && Math.abs(sampled.opacity - 0.35) <= 1e-6, 'sampleAnimatedStyle opacity at 350ms is the linear 0.35 literal');
  assert.deepEqual(endpointCounts, { transform: 0, color: 0, shadow: 0, length: 0 }, 'opacity-only sampling calls no property-endpoint parser');

  // Control group: a transform keyframe does reach parse_transform.
  const transformSampled = withProvider(endpointSpyAdapter, () => sampleAnimatedStyle({
    style: { animation: 'fade 1s linear', opacity: 0 },
    keyframesOf: new Map([['fade', [
      { offset: 0, declarations: { transform: 'translateX(0px)' } },
      { offset: 1, declarations: { transform: 'translateX(100px)' } },
    ]]]),
    timeMs: 350,
  }));
  assert.ok(transformSampled && Array.isArray(transformSampled.transform), 'transform keyframes produced a matrix');
  assert.ok(endpointCounts.transform > 0, 'transform sampling reaches the parse_transform endpoint');
  assert.equal(endpointCounts.color + endpointCounts.shadow + endpointCounts.length, 0, 'unrelated endpoints stay untouched');
  assert.ok(boundCalls > 0, 'bound kernel spy counted shorthand calls');
});

// ---------------------------------------------------------------------------
// 2. Kernel spy counts (bound > 0, unbound 0) and lazy resolution
// ---------------------------------------------------------------------------

test('M549 kernel spy: bound shorthand parsing calls the kernel, unbound throws before any kernel call', () => {
  counters.animation = 0;
  counters.transition = 0;
  withProvider(countingAdapter, () => {
    for (const [animation] of ANIMATION_CASES) resolveAnimationRecordsForStyle({ animation });
  });
  assert.ok(counters.animation > 0, `bound animation kernel calls must be > 0, got ${counters.animation}`);
  assert.equal(counters.transition, 0, 'animation shorthands must not call the transition kernel');

  counters.animation = 0;
  counters.transition = 0;
  withProvider(countingAdapter, () => {
    for (const [transition] of TRANSITION_CASES) resolveTransitionRecordsForStyle({ transition });
  });
  assert.ok(counters.transition > 0, `bound transition kernel calls must be > 0, got ${counters.transition}`);
  assert.equal(counters.animation, 0, 'transition shorthands must not call the animation kernel');

  counters.animation = 0;
  counters.transition = 0;
  withProvider(null, () => {
    for (const [animation] of ANIMATION_CASES) {
      if (!animation.trim()) {
        assert.equal(resolveAnimationRecordsForStyle({ animation }), null, 'blank animation short-circuits before the provider');
        continue;
      }
      assertTypedError(
        () => resolveAnimationRecordsForStyle({ animation }),
        VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
        'value-core-adapter-unbound',
      );
    }
    for (const [transition] of TRANSITION_CASES) {
      if (!transition.trim()) {
        assert.equal(resolveTransitionRecordsForStyle({ transition }), null, 'blank transition short-circuits before the provider');
        continue;
      }
      assertTypedError(
        () => resolveTransitionRecordsForStyle({ transition }),
        VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
        'value-core-adapter-unbound',
      );
    }
  });
  assert.equal(counters.animation, 0, 'unbound animation path must not call the kernel');
  assert.equal(counters.transition, 0, 'unbound transition path must not call the kernel');

  // Provider resolving to null is also unbound: typed fail-closed, zero kernel calls.
  counters.animation = 0;
  counters.transition = 0;
  const nullBoundError = assertTypedError(
    () => withProvider(() => null, () => resolveAnimationRecordsForStyle({ animation: 'fade 200ms' })),
    VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    'value-core-adapter-unbound',
  );
  assert.equal(nullBoundError.details.operation, 'parseAnimationShorthand');
  assert.equal(counters.animation + counters.transition, 0, 'null-resolving provider must not call the kernel');
});

test('M549 lazy resolution: structured records / absent shorthands never resolve the provider', () => {
  let providerCalls = 0;
  const providerFn = () => {
    providerCalls += 1;
    return countingAdapter;
  };
  const structured = [{ name: 'fade', duration: 1, delay: 0, timingFunction: 'ease', iterationCount: 1, direction: 'normal', fillMode: 'none', playState: 'running' }];
  const animOut = withProvider(providerFn, () => resolveAnimationRecordsForStyle({ animations: structured }));
  assert.equal(animOut.length, 1);
  assert.equal(providerCalls, 0, 'structured animation records must not resolve the value core provider');
  const transOut = withProvider(providerFn, () => resolveTransitionRecordsForStyle({ transition: 'opacity 1s' }, { transitions: [{ property: 'opacity', duration: 1, delay: 0, timingFunction: 'ease' }] }));
  assert.equal(transOut.length, 1);
  assert.equal(providerCalls, 0, 'structured transition records must not resolve the value core provider');
  const emptyOut = withProvider(providerFn, () => resolveAnimationRecordsForStyle({ animation: '   ' }));
  assert.equal(emptyOut, null);
  assert.equal(providerCalls, 0, 'blank shorthand must not resolve the value core provider');

  const boundOut = withProvider(providerFn, () => resolveTransitionRecordsForStyle({ transition: 'opacity 150ms ease' }));
  assert.ok(providerCalls > 0, 'shorthand parsing must resolve the value core provider');
  assert.ok(Array.isArray(boundOut) && boundOut[0] && boundOut[0].property === 'opacity');
  assert.ok(Math.abs(boundOut[0].duration - 0.15) <= NUMERIC_TOLERANCE, 'transition duration literal 0.15s');
});

// ---------------------------------------------------------------------------
// 3. Fail-closed: status 11 OOB propagates as ValueCoreAdapterError
// ---------------------------------------------------------------------------

test('M549 fail-closed: status 11 OOB stub propagates ValueCoreAdapterError out of the public surfaces', () => {
  const oobAnimation = createValueCoreAdapter({
    exports: wrapExports({
      air_style_value_parse_animation_shorthand: () => 11,
      air_style_value_error_code: () => 11,
    }),
    memory: realMemory,
  });
  const caughtResolve = assertTypedError(
    () => withProvider(oobAnimation, () => resolveAnimationRecordsForStyle({ animation: 'fade 1s' })),
    VALUE_CORE_ADAPTER_ERROR.OOB,
  );
  assert.equal(caughtResolve.status, 11);
  assert.equal(caughtResolve.details.operation, 'parseAnimationShorthand');
  const caughtSingle = assertTypedError(
    () => withProvider(oobAnimation, () => resolveAnimationRecordsForStyle({ animation: 'fade 1s' })),
    VALUE_CORE_ADAPTER_ERROR.OOB,
  );
  assert.equal(caughtSingle.status, 11);
  const caughtRunning = assertTypedError(
    () => withProvider(oobAnimation, () => hasRunningAnimationRecord({ animation: 'fade 1s' }, () => fadeFrames().get('fade'), 100)),
    VALUE_CORE_ADAPTER_ERROR.OOB,
  );
  assert.equal(caughtRunning.status, 11);

  const oobTransition = createValueCoreAdapter({
    exports: wrapExports({
      air_style_value_parse_transition_shorthand: () => 11,
      air_style_value_error_code: () => 11,
    }),
    memory: realMemory,
  });
  const caughtTransition = assertTypedError(
    () => withProvider(oobTransition, () => resolveTransitionRecordsForStyle({ transition: 'opacity 1s' })),
    VALUE_CORE_ADAPTER_ERROR.OOB,
  );
  assert.equal(caughtTransition.status, 11);
  assert.equal(caughtTransition.details.operation, 'parseTransitionShorthand');

  // Kernel export throwing a plain error -> typed KERNEL_FAILURE propagates (never swallowed to null).
  const throwingAnimation = createValueCoreAdapter({
    exports: wrapExports({
      air_style_value_parse_animation_shorthand: () => { throw new Error('kernel exploded'); },
    }),
    memory: realMemory,
  });
  const caughtThrow = assertTypedError(
    () => withProvider(throwingAnimation, () => resolveAnimationRecordsForStyle({ animation: 'fade 1s' })),
    VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
  );
  assert.equal(caughtThrow.cause.message, 'kernel exploded');

  // Provider throwing an existing typed error propagates by identity.
  const typed = new ValueCoreAdapterError('provider down', VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE);
  const caughtIdentity = assertTypedError(
    () => withProvider(() => { throw typed; }, () => resolveTransitionRecordsForStyle({ transition: 'opacity 1s' })),
    VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
  );
  assert.equal(caughtIdentity, typed, 'typed provider error propagates by identity');

  // Recovery: the same calls succeed with the real adapter afterwards.
  const recovered = withProvider(realAdapter(), () => ({
    animation: resolveAnimationRecordsForStyle({ animation: 'fade 200ms' }),
    transition: resolveTransitionRecordsForStyle({ transition: 'opacity 150ms ease' }),
  }));
  assert.equal(recovered.animation[0].name, 'fade');
  assert.ok(Math.abs(recovered.animation[0].duration - 0.2) <= NUMERIC_TOLERANCE, 'recovered animation duration 0.2s');
  assert.equal(recovered.transition[0].property, 'opacity');
  assert.equal(getValueCoreAdapterProvider(), INITIAL_PROVIDER);
});

// ---------------------------------------------------------------------------
// 4. Export surface unchanged
// ---------------------------------------------------------------------------

test('M549 render-plan-anim-records export surface is unchanged', () => {
  assert.deepEqual(Object.keys(animRecords).sort(), [
    'animationRecordIsRunning',
    'applyTransitionStyleOverrides',
    'captureTransitionComputed',
    'createTransitionRegistry',
    'createTransitionRegistryOracle',
    'defaultAnimKernelAdapter',
    'getAnimKernelAdapter',
    'hasRunningAnimationRecord',
    'keyframesLookupOf',
    'normalizeAnimKernelSourceValue',
    'resolveAnimationRecordsForStyle',
    'resolveTransitionRecordsForStyle',
    'sampleAnimatedStyle',
    'setAnimKernelAdapter',
  ].sort());
});
