/**
 * M549: animation/transition shorthand parsing in render-plan-anim-records routes
 * through the value core adapter (`resolveValueCoreAdapter().parseAnimationShorthand`
 * / `.parseTransitionShorthand`) when a provider is bound, and falls back to the
 * values.mjs oracle only when no provider is bound.
 *
 * Self-contained (no cargo, never skipped): instantiates the committed `values-ext`
 * profile wasm
 * (`crates/audit-style-kernel/dist-values-ext/audit_style_kernel.wasm`) and drives
 * the public resolver/running-state surfaces:
 *   1. bound vs unbound parity across 45+ animation shorthands and 30+ transition
 *      shorthands (name-first vs duration-first, multi-comma lists, steps()/
 *      cubic-bezier(), iteration/direction/fill/play-state keywords, `none`,
 *      invalid CSS) within f32 tolerance 1e-4 on numbers;
 *   2. bound vs unbound `hasRunningAnimationRecord` parity (which resolves records
 *      through `resolveAnimationRecordsForStyle`);
 *   3. kernel spy call counts > 0 when bound and 0 when unbound, plus lazy
 *      provider resolution (structured records never resolve the provider);
 *   4. kernel/provider failure propagation: a status 11 (OUT_OF_BOUNDS) stub
 *      raises a typed ValueCoreAdapterError out of the public functions and is
 *      never swallowed into a null/[] fallback.
 *
 * Note: `sampleAnimatedStyle` is documented in render-plan-anim-records.mjs as the
 * pure-JS test oracle (production sampling uses `anim-kernel-adapter.mjs`); it
 * resolves shorthand records via the `values.mjs` oracle so M528/M544 color/length/
 * transform adapter bindings (which lack the values-ext shorthand exports) keep
 * testing their own blocks without shorthand resolution touching the provider.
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
  new URL('../../crates/audit-style-kernel/dist-values-ext/audit_style_kernel.wasm', import.meta.url),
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

const ANIMATION_SHORTHANDS = [
  'fade 200ms ease-in-out 0.1s infinite alternate forwards running',
  'fade 200ms',
  '200ms fade',
  'fade 0.3s ease',
  'a 1s, b 2s linear',
  'a 1s ease-in, b 2s ease-out 0.5s, c 3s infinite',
  'steps(4,end) 1s foo',
  'cubic-bezier(0.1,0.2,0.3,0.4) 300ms x',
  'none',
  'invalid!!!',
  'a 1s 2s 3s',
  '1s',
  'ease 100ms',
  'a 0.5s 2 reverse both paused',
  'spin 1s linear infinite',
  'pulse 750ms alternate 2',
  'slide-in 250ms cubic-bezier(0.25, 0.1, 0.25, 1) both',
  'fade 1.5s steps(5, jump-end) 100ms 3 normal none running',
  'wobble 2s ease-in-out infinite alternate-reverse',
  'bounce .4s ease-out backwards',
  'flip 1s 0.2s 2 alternate both',
  'zoom 500ms ease-in 0s 1 forwards',
  'a 1s, b 2s',
  'a 1s, b 2s, c 3s',
  'x 2s step-start',
  'x 2s step-end',
  'x 100ms steps(4, jump-none)',
  'a 100ms, b 200ms',
  'scale 1s cubic-bezier(0, 0, 1, 1)',
  'a 1s 0.5s infinite',
  'fade 0s',
  'fade -1s',
  'a 1s, ',
  'a 1s ease ease',
  'foo 1s, bar 2s linear, baz 3s infinite',
  'a 1.5s 2.5 normal',
  'a 1s both',
  'both 1s',
  'paused 1s',
  'name 1s paused',
  'a 1s 2 3',
  'a 1s infinite 2',
  'a 1s linear ease',
  '   ',
  '',
  'a 1s steps(2, jump-start) 0.25s reverse',
  'b 0.75s cubic-bezier(0.42, 0, 0.58, 1) forwards 3 alternate running',
  'c 2s linear 1s infinite normal both',
];

const TRANSITION_SHORTHANDS = [
  'opacity 150ms ease',
  'transform 0.3s cubic-bezier(0.1,0.2,0.3,0.4) 50ms, width 1s linear',
  'all 100ms',
  'none',
  'invalid !!!',
  'color 1s 2s',
  '1s',
  '--x 1s linear',
  'width 1s, height 2s ease-in 1s',
  'opacity 200ms linear 100ms',
  'background-color .5s ease-in-out',
  'opacity 0.25s',
  'width 1s steps(4, end)',
  'height 2s step-start 0.5s',
  'margin 1s ease, padding 2s linear, color 3s ease-in-out 1s',
  'opacity 100ms, transform 200ms',
  'none 1s linear',
  'all 0s',
  'opacity -100ms',
  'transform 1s 2s 3s',
  'opacity 1s ease ease',
  'x 1s, y 2s',
  'opacity 1s cubic-bezier(0.4, 0, 0.2, 1)',
  'border-color 300ms linear 50ms',
  'opacity 500ms 100ms ease-in',
  'all 100ms ease 50ms',
  'width 1s 2s',
  '',
  '   ',
  'opacity 150ms ease, ',
  '1.25s all',
];

const NUMERIC_TOLERANCE = 1e-4;

function assertValueParity(bound, unbound, label) {
  if (bound === null || unbound === null) {
    assert.equal(bound, unbound, `${label}: null result parity`);
    return;
  }
  if (typeof unbound === 'number') {
    assert.equal(typeof bound, 'number', `${label}: number expected, got ${typeof bound}`);
    assert.ok(
      Math.abs(bound - unbound) <= NUMERIC_TOLERANCE,
      `${label}: numeric parity bound=${bound} unbound=${unbound}`,
    );
    return;
  }
  if (Array.isArray(unbound)) {
    assert.ok(Array.isArray(bound), `${label}: array expected`);
    assert.equal(bound.length, unbound.length, `${label}: array length`);
    for (let i = 0; i < unbound.length; i += 1) {
      assertValueParity(bound[i], unbound[i], `${label}[${i}]`);
    }
    return;
  }
  if (typeof unbound === 'object') {
    assert.ok(bound !== null && typeof bound === 'object' && !Array.isArray(bound), `${label}: object expected`);
    assert.deepEqual(Object.keys(bound).sort(), Object.keys(unbound).sort(), `${label}: object keys`);
    for (const key of Object.keys(unbound)) {
      assertValueParity(bound[key], unbound[key], `${label}.${key}`);
    }
    return;
  }
  assert.equal(bound, unbound, `${label}: scalar parity`);
}

function assertTypedError(fn, code) {
  let caught = null;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof ValueCoreAdapterError, `expected ValueCoreAdapterError, got ${caught}`);
  assert.equal(caught.name, 'ValueCoreAdapterError');
  if (code !== undefined) assert.equal(caught.code, code);
  return caught;
}

function fadeFrames(value = '1') {
  return new Map([['fade', [
    { offset: 0, declarations: { opacity: '0' } },
    { offset: 1, declarations: { opacity: value } },
  ]]]);
}

// ---------------------------------------------------------------------------
// 1. Bound vs unbound public-surface parity (45+ animation, 30+ transition)
// ---------------------------------------------------------------------------

test('M549 bound vs unbound: animation shorthand parsing parity (48 shorthands)', () => {
  assert.ok(ANIMATION_SHORTHANDS.length >= 30, 'expected 30+ animation shorthands');
  const bound = withProvider(countingAdapter, () => ANIMATION_SHORTHANDS.map(
    (animation) => resolveAnimationRecordsForStyle({ animation }),
  ));
  const unbound = withProvider(null, () => ANIMATION_SHORTHANDS.map(
    (animation) => resolveAnimationRecordsForStyle({ animation }),
  ));
  for (let i = 0; i < ANIMATION_SHORTHANDS.length; i += 1) {
    assertValueParity(bound[i], unbound[i], `animation[${i}] ${JSON.stringify(ANIMATION_SHORTHANDS[i])}`);
  }
  // Invalid declarations are CSS-null in both modes.
  assert.equal(bound[ANIMATION_SHORTHANDS.indexOf('invalid!!!')], null);
  assert.equal(bound[ANIMATION_SHORTHANDS.indexOf('a 1s 2s 3s')], null);
  assert.equal(bound[ANIMATION_SHORTHANDS.indexOf('')], null);
  // The public resolver always returns a record array (single record wrapped, comma list flattened).
  assert.ok(Array.isArray(bound[0]) && bound[0].length === 1, 'single animation shorthand yields one record');
  assert.equal(bound[ANIMATION_SHORTHANDS.indexOf('a 1s, b 2s linear')].length, 2, 'comma list yields two records');
});

test('M549 bound vs unbound: transition shorthand parsing parity (31 shorthands)', () => {
  assert.ok(TRANSITION_SHORTHANDS.length >= 20, 'expected 20+ transition shorthands');
  const bound = withProvider(countingAdapter, () => TRANSITION_SHORTHANDS.map(
    (transition) => resolveTransitionRecordsForStyle({ transition }),
  ));
  const unbound = withProvider(null, () => TRANSITION_SHORTHANDS.map(
    (transition) => resolveTransitionRecordsForStyle({ transition }),
  ));
  for (let i = 0; i < TRANSITION_SHORTHANDS.length; i += 1) {
    assertValueParity(bound[i], unbound[i], `transition[${i}] ${JSON.stringify(TRANSITION_SHORTHANDS[i])}`);
  }
  assert.equal(bound[TRANSITION_SHORTHANDS.indexOf('invalid !!!')], null);
  assert.equal(bound[TRANSITION_SHORTHANDS.indexOf('opacity -100ms')], null);
  assert.equal(bound[TRANSITION_SHORTHANDS.indexOf('')], null);
  assert.ok(Array.isArray(bound[0]) && bound[0].length === 1, 'single transition shorthand yields one record');
  assert.equal(bound[1].length, 2, 'comma list yields two records');
});

test('M549 bound vs unbound: hasRunningAnimationRecord uses kernel shorthand records identically', () => {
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
  const runAll = () => {
    const out = [];
    for (const animation of styles) {
      for (const elapsedMs of times) {
        out.push(hasRunningAnimationRecord({ animation }, lookup, elapsedMs));
      }
    }
    return out;
  };
  counters.animation = 0;
  const bound = withProvider(countingAdapter, runAll);
  assert.ok(counters.animation > 0, 'hasRunningAnimationRecord resolves shorthand via kernel when bound');
  const boundCalls = counters.animation;
  counters.animation = 0;
  const unbound = withProvider(null, runAll);
  assert.equal(counters.animation, 0, 'unbound hasRunningAnimationRecord never calls kernel');
  assertValueParity(bound, unbound, 'hasRunningAnimationRecord parity');
  assert.ok(bound.some((v) => v === true) && bound.some((v) => v === false), 'running states vary');
  assert.ok(boundCalls >= styles.length * times.length, 'kernel called for shorthand resolution');

  // The pure-JS oracle sampler stays provider-free even when a bound adapter lacks ext exports.
  let providerCalls = 0;
  const sampled = withProvider(() => { providerCalls += 1; return countingAdapter; }, () => sampleAnimatedStyle({
    style: { animation: 'fade 1s linear', opacity: 0 },
    keyframesOf: fadeFrames(),
    timeMs: 350,
  }));
  assert.equal(providerCalls, 0, 'pure-JS oracle sampleAnimatedStyle does not resolve the provider');
  assert.ok(sampled && typeof sampled.opacity === 'number', 'sampleAnimatedStyle produced an opacity');
});

// ---------------------------------------------------------------------------
// 2. Kernel spy counts (bound > 0, unbound 0) and lazy resolution
// ---------------------------------------------------------------------------

test('M549 kernel spy: bound shorthand parsing calls the kernel, unbound never does', () => {
  counters.animation = 0;
  counters.transition = 0;
  withProvider(countingAdapter, () => {
    for (const animation of ANIMATION_SHORTHANDS) resolveAnimationRecordsForStyle({ animation });
  });
  assert.ok(counters.animation > 0, `bound animation kernel calls must be > 0, got ${counters.animation}`);
  assert.equal(counters.transition, 0, 'animation shorthands must not call the transition kernel');

  counters.animation = 0;
  counters.transition = 0;
  withProvider(countingAdapter, () => {
    for (const transition of TRANSITION_SHORTHANDS) resolveTransitionRecordsForStyle({ transition });
  });
  assert.ok(counters.transition > 0, `bound transition kernel calls must be > 0, got ${counters.transition}`);
  assert.equal(counters.animation, 0, 'transition shorthands must not call the animation kernel');

  counters.animation = 0;
  counters.transition = 0;
  withProvider(null, () => {
    for (const animation of ANIMATION_SHORTHANDS) resolveAnimationRecordsForStyle({ animation });
    for (const transition of TRANSITION_SHORTHANDS) resolveTransitionRecordsForStyle({ transition });
  });
  assert.equal(counters.animation, 0, 'unbound animation path must not call the kernel');
  assert.equal(counters.transition, 0, 'unbound transition path must not call the kernel');

  // Provider resolving to null also falls back to the oracle with zero kernel calls.
  counters.animation = 0;
  counters.transition = 0;
  const nullBound = withProvider(() => null, () => ({
    animation: resolveAnimationRecordsForStyle({ animation: 'fade 200ms' }),
    transition: resolveTransitionRecordsForStyle({ transition: 'opacity 150ms ease' }),
  }));
  assert.ok(nullBound.animation && nullBound.transition, 'null-resolving provider uses the oracle');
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
