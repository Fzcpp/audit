/**
 * ANFB (M140): animation/transition shorthand parsing in render-plan-anim-records.mjs
 * is kernel-only — the retired JS value parser's `parseAnimationShorthand` /
 * `parseTransitionShorthand` oracle import and its `*ViaCoreOrOracle` fallback
 * branches are gone.
 *
 * Self-contained (no cargo, never skipped): instantiates the committed unified core
 * `crates/audit-core/dist/audit_core.wasm` and drives the public shorthand-resolving
 * surfaces:
 *   1. bound real adapter: `resolveAnimationRecordsForStyle` / `resolveTransitionRecordsForStyle`
 *      decode CSS literal shorthands to spec-accurate records (duration, delay, easing,
 *      iteration, direction, fill, property), with f32 tolerance on numeric fields;
 *   2. kernel spy: the shorthand path calls the kernel exports (proves the adapter is
 *      actually traversed, not a hard-coded result);
 *   3. fail-closed: unbound provider, provider resolving to null, and a fault adapter
 *      throwing a typed `ValueCoreAdapterError` all propagate out of the public entries
 *      (never a silent null / JS oracle fallback); kernel status 11 (OOB) propagates
 *      with `details.operation` naming the shorthand parse;
 *   4. source assertions: every import specifier stays inside the exact positive
 *      allowlist and the module carries no `ViaCoreOrOracle` fallback helper.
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
import {
  resolveAnimationRecordsForStyle,
  resolveTransitionRecordsForStyle,
  sampleAnimatedStyle,
} from '../../src/air-runtime/render-plan-anim-records.mjs';

const MODULE_PATH = fileURLToPath(
  new URL('../../src/air-runtime/render-plan-anim-records.mjs', import.meta.url),
);

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const wasmModule = new WebAssembly.Module(new Uint8Array(readFileSync(WASM_PATH)));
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

const F32_TOLERANCE = 1e-6;

function assertClose(actual, expected, label) {
  assert.equal(typeof actual, 'number', `${label}: expected number, got ${actual}`);
  assert.ok(Number.isFinite(actual), `${label}: expected finite number, got ${actual}`);
  assert.ok(
    Math.abs(actual - expected) <= F32_TOLERANCE,
    `${label}: ${actual} not within ${F32_TOLERANCE} of ${expected}`,
  );
}

function assertTypedError(fn, code, label) {
  let caught = null;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(
    caught instanceof ValueCoreAdapterError,
    `${label}: expected ValueCoreAdapterError, got ${caught}`,
  );
  assert.equal(caught.name, 'ValueCoreAdapterError', `${label}: error name`);
  if (code !== undefined) assert.equal(caught.code, code, `${label}: error code`);
  return caught;
}

const ANIMATION_LITERAL = 'spin 1s ease-in 0.2s 3 alternate forwards';
const TRANSITION_LITERAL = 'opacity 200ms linear 10ms, transform 0.5s';

// ---------------------------------------------------------------------------
// 1. Bound real adapter: literal shorthand decoding
// ---------------------------------------------------------------------------

test('ANFB bound kernel: animation shorthand literal decodes to spec fields', () => {
  const records = withProvider(realExports, () => resolveAnimationRecordsForStyle({
    animation: ANIMATION_LITERAL,
  }));
  assert.ok(Array.isArray(records), 'single shorthand yields a record array');
  assert.equal(records.length, 1, 'single shorthand yields exactly one record');
  const record = records[0];
  assert.equal(record.name, 'spin', 'animation-name');
  assertClose(record.duration, 1, 'animation-duration (1s)');
  assertClose(record.delay, 0.2, 'animation-delay (0.2s)');
  assert.equal(record.timingFunction, 'ease-in', 'animation-timing-function');
  assert.equal(record.iterationCount, 3, 'animation-iteration-count');
  assert.equal(record.direction, 'alternate', 'animation-direction');
  assert.equal(record.fillMode, 'forwards', 'animation-fill-mode');
  assert.equal(record.playState, 'running', 'animation-play-state default');
});

test('ANFB bound kernel: transition shorthand list decodes to spec fields', () => {
  const records = withProvider(realExports, () => resolveTransitionRecordsForStyle({
    transition: TRANSITION_LITERAL,
  }));
  assert.ok(Array.isArray(records), 'comma list yields a record array');
  assert.equal(records.length, 2, 'two transition items');

  const [first, second] = records;
  assert.equal(first.property, 'opacity', 'first transition-property');
  assertClose(first.duration, 0.2, 'first transition-duration (200ms)');
  assertClose(first.delay, 0.01, 'first transition-delay (10ms)');
  assert.equal(first.timingFunction, 'linear', 'first transition-timing-function');

  assert.equal(second.property, 'transform', 'second transition-property');
  assertClose(second.duration, 0.5, 'second transition-duration (0.5s)');
  assertClose(second.delay, 0, 'second transition-delay default (0s)');
  assert.equal(second.timingFunction, 'ease', 'second transition-timing-function default');
});

test('ANFB bound kernel: invalid CSS shorthand settles to null (non-strict), not an oracle parse', () => {
  const animInvalid = withProvider(realExports, () => resolveAnimationRecordsForStyle({
    animation: 'a 1s 2s 3s',
  }));
  assert.equal(animInvalid, null, 'three time tokens is invalid animation CSS');
  const transInvalid = withProvider(realExports, () => resolveTransitionRecordsForStyle({
    transition: 'opacity -100ms',
  }));
  assert.equal(transInvalid, null, 'negative transition duration is invalid CSS');
});

// ---------------------------------------------------------------------------
// 2. Kernel spy: the shorthand path actually traverses the kernel exports
// ---------------------------------------------------------------------------

test('ANFB kernel spy: shorthand parsing invokes the kernel shorthand exports', () => {
  const counters = { animation: 0, transition: 0 };
  const countingAdapter = createValueCoreAdapter({
    exports: wrapExports({
      air_style_value_parse_animation_shorthand: (...args) => {
        counters.animation += 1;
        return realExports.air_style_value_parse_animation_shorthand(...args);
      },
      air_style_value_parse_transition_shorthand: (...args) => {
        counters.transition += 1;
        return realExports.air_style_value_parse_transition_shorthand(...args);
      },
    }),
    memory: realMemory,
  });

  withProvider(countingAdapter, () => {
    resolveAnimationRecordsForStyle({ animation: ANIMATION_LITERAL });
  });
  assert.ok(counters.animation > 0, `animation kernel calls must be > 0, got ${counters.animation}`);
  assert.equal(counters.transition, 0, 'animation shorthand must not call the transition kernel');

  counters.animation = 0;
  withProvider(countingAdapter, () => {
    resolveTransitionRecordsForStyle({ transition: TRANSITION_LITERAL });
  });
  assert.ok(counters.transition > 0, `transition kernel calls must be > 0, got ${counters.transition}`);
  assert.equal(counters.animation, 0, 'transition shorthand must not call the animation kernel');
});

// ---------------------------------------------------------------------------
// 3. Fail-closed: no unbound or faulty path falls back to JS parsing
// ---------------------------------------------------------------------------

test('ANFB fail-closed: unbound / null-resolving provider throws typed MISSING_EXPORTS', () => {
  const unboundAnim = assertTypedError(
    () => withProvider(null, () => resolveAnimationRecordsForStyle({ animation: ANIMATION_LITERAL })),
    VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    'unbound animation shorthand',
  );
  assert.equal(unboundAnim.details.operation, 'parseAnimationShorthand', 'unbound animation operation');
  assert.equal(unboundAnim.details.reason, 'value-core-adapter-unbound', 'unbound animation reason');

  const unboundTrans = assertTypedError(
    () => withProvider(null, () => resolveTransitionRecordsForStyle({ transition: TRANSITION_LITERAL })),
    VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    'unbound transition shorthand',
  );
  assert.equal(unboundTrans.details.operation, 'parseTransitionShorthand', 'unbound transition operation');

  const nullProviderAnim = assertTypedError(
    () => withProvider(() => null, () => resolveAnimationRecordsForStyle({ animation: ANIMATION_LITERAL })),
    VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    'null-resolving provider animation shorthand',
  );
  assert.equal(nullProviderAnim.details.operation, 'parseAnimationShorthand', 'null provider operation');

  // The sampleAnimatedStyle entry resolves the same kernel-only shorthand path.
  const frames = new Map([['spin', [
    { offset: 0, declarations: { opacity: '0' } },
    { offset: 1, declarations: { opacity: '1' } },
  ]]]);
  const unboundSample = assertTypedError(
    () => withProvider(null, () => sampleAnimatedStyle({
      style: { animation: ANIMATION_LITERAL, opacity: 0 },
      keyframesOf: frames,
      timeMs: 500,
    })),
    VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    'unbound sampleAnimatedStyle shorthand',
  );
  assert.equal(unboundSample.details.operation, 'parseAnimationShorthand', 'sample operation');

  assert.equal(getValueCoreAdapterProvider(), INITIAL_PROVIDER, 'provider restored');
});

test('ANFB fail-closed: provider throwing ValueCoreAdapterError propagates by identity (no silent fallback)', () => {
  const typed = new ValueCoreAdapterError('value core down', VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE);

  const caughtAnim = assertTypedError(
    () => withProvider(() => { throw typed; }, () => resolveAnimationRecordsForStyle({
      animation: ANIMATION_LITERAL,
    })),
    VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
    'throwing provider animation shorthand',
  );
  assert.equal(caughtAnim, typed, 'animation: typed provider error propagates by identity');

  const caughtTrans = assertTypedError(
    () => withProvider(() => { throw typed; }, () => resolveTransitionRecordsForStyle({
      transition: TRANSITION_LITERAL,
    })),
    VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
    'throwing provider transition shorthand',
  );
  assert.equal(caughtTrans, typed, 'transition: typed provider error propagates by identity');

  // A fault adapter whose shorthand export returns status 11 (OUT_OF_BOUNDS).
  const faultAdapter = createValueCoreAdapter({
    exports: wrapExports({
      air_style_value_parse_animation_shorthand: () => 11,
      air_style_value_parse_transition_shorthand: () => 11,
      air_style_value_error_code: () => 11,
    }),
    memory: realMemory,
  });

  const oobAnim = assertTypedError(
    () => withProvider(faultAdapter, () => resolveAnimationRecordsForStyle({ animation: ANIMATION_LITERAL })),
    VALUE_CORE_ADAPTER_ERROR.OOB,
    'fault adapter animation shorthand',
  );
  assert.equal(oobAnim.status, 11, 'animation OOB status');
  assert.equal(oobAnim.details.operation, 'parseAnimationShorthand', 'animation OOB operation');

  const oobTrans = assertTypedError(
    () => withProvider(faultAdapter, () => resolveTransitionRecordsForStyle({ transition: TRANSITION_LITERAL })),
    VALUE_CORE_ADAPTER_ERROR.OOB,
    'fault adapter transition shorthand',
  );
  assert.equal(oobTrans.status, 11, 'transition OOB status');
  assert.equal(oobTrans.details.operation, 'parseTransitionShorthand', 'transition OOB operation');

  // Recovery: a real adapter bound afterwards decodes the same literals again.
  const recovered = withProvider(realExports, () => ({
    animation: resolveAnimationRecordsForStyle({ animation: ANIMATION_LITERAL }),
    transition: resolveTransitionRecordsForStyle({ transition: TRANSITION_LITERAL }),
  }));
  assert.equal(recovered.animation[0].name, 'spin', 'recovered animation name');
  assert.equal(recovered.transition[0].property, 'opacity', 'recovered transition property');
  assert.equal(getValueCoreAdapterProvider(), INITIAL_PROVIDER, 'provider restored after faults');
});

// ---------------------------------------------------------------------------
// 4. Source assertions: positive import allowlist, no oracle fallback
// ---------------------------------------------------------------------------

const ANIMFB_IMPORT_ALLOWLIST = Object.freeze([
  '../air-contracts/style-contract.mjs',
  '../air-style/value-core-adapter.mjs',
  '../air-style/value-tokenize.mjs',
  './anim-kernel-adapter.mjs',
  './render-plan-base.mjs',
  './render-plan-style.mjs',
  './style-record-v2-normalize.mjs',
]);

test('ANFB source: render-plan-anim-records.mjs imports only allowlisted leaf modules and has no ViaCoreOrOracle fallback', () => {
  const source = readFileSync(MODULE_PATH, 'utf8').replace(/\r\n?/g, '\n');
  assert.equal(source.includes('\r'), false, 'module source must be LF');

  // M164 cut the module off the retired JS value parser entirely: every import
  // specifier must be on the exact positive allowlist.
  const specifiers = [...source.matchAll(/\bfrom\s+['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]/g)]
    .map((match) => match[1] || match[2]);
  assert.ok(specifiers.length > 0, 'module declares at least one import specifier');
  for (const specifier of specifiers) {
    assert.equal(
      ANIMFB_IMPORT_ALLOWLIST.includes(specifier),
      true,
      `module import specifier must be on the positive allowlist (got ${specifier})`,
    );
  }
  assert.deepEqual(
    [...new Set(specifiers)].sort(),
    [...ANIMFB_IMPORT_ALLOWLIST].sort(),
    'module import specifier set equals the positive allowlist',
  );
  assert.equal(
    ANIMFB_IMPORT_ALLOWLIST.includes('./evil-external-value-parser.mjs'),
    false,
    'allowlist predicate rejects a forged specifier outside the allowlist',
  );
  for (const gone of ['parseAnimationShorthand', 'parseTransitionShorthand']) {
    assert.equal(
      new RegExp(`\\b${gone}\\s*\\(`).test(source.replace(/adapter\.parse\w+\(/g, '')),
      false,
      `${gone} must not be called as a bare JS parser`,
    );
  }

  // No `*ViaCoreOrOracle` helper or oracle fallback call sites remain.
  assert.doesNotMatch(source, /ViaCoreOrOracle/, 'no ViaCoreOrOracle fallback helper may remain');
  assert.doesNotMatch(
    source,
    /adapter\s*!==\s*null\s*\?\s*adapter\.parseAnimationShorthand/,
    'no bound-vs-oracle ternary may remain for the animation shorthand',
  );
  assert.doesNotMatch(
    source,
    /adapter\s*!==\s*null\s*\?\s*adapter\.parseTransitionShorthand/,
    'no bound-vs-oracle ternary may remain for the transition shorthand',
  );

  // The kernel-only helpers exist and route through requireValueCoreAdapter.
  assert.match(source, /function parseAnimShorthandViaKernel\(text, opts\)/, 'animation kernel helper present');
  assert.match(source, /function parseTransShorthandViaKernel\(text, opts\)/, 'transition kernel helper present');
  assert.match(
    source,
    /requireValueCoreAdapter\('parseAnimationShorthand'\)/,
    'animation helper requires the bound adapter',
  );
  assert.match(
    source,
    /requireValueCoreAdapter\('parseTransitionShorthand'\)/,
    'transition helper requires the bound adapter',
  );
});
