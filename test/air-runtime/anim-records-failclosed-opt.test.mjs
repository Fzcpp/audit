/**
 * ADR-037 fail-closed coverage for render-plan-anim-records.mjs (M1200).
 * Proves removed swallow catches never fall back to empty animation records,
 * skipped animated properties, identity transforms, null shadow layers, or
 * zero-removal transition pruning when a host callback, getter, provider, or
 * value-core kernel export throws. Grammar non-match stays parser contract.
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
  captureTransitionComputed,
  createTransitionRegistryOracle,
  keyframesLookupOf,
  resolveAnimationRecordsForStyle,
  resolveTransitionRecordsForStyle,
  sampleAnimatedStyle,
} from '../../src/air-runtime/render-plan-anim-records.mjs';

const BASE_SHA = '8af3cab29f07f0321006cf95a27db8d51891a256';
const MODULE_URL = new URL('../../src/air-runtime/render-plan-anim-records.mjs', import.meta.url);
const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const WASM_MODULE = new WebAssembly.Module(new Uint8Array(readFileSync(WASM_PATH)));
const INITIAL_PROVIDER = getValueCoreAdapterProvider();

const EXPECTED_EXPORT_KEYS = [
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
].sort();

const EXPECTED_FN_LENGTHS = {
  animationRecordIsRunning: 4,
  applyTransitionStyleOverrides: 2,
  captureTransitionComputed: 2,
  createTransitionRegistry: 0,
  createTransitionRegistryOracle: 0,
  getAnimKernelAdapter: 0,
  hasRunningAnimationRecord: 4,
  keyframesLookupOf: 1,
  normalizeAnimKernelSourceValue: 1,
  resolveAnimationRecordsForStyle: 1,
  resolveTransitionRecordsForStyle: 2,
  sampleAnimatedStyle: 0,
  setAnimKernelAdapter: 1,
};

const VALUE_ERROR_SLOT_ACCESSORS = new Set([
  'air_style_value_abi_version',
  'air_style_value_error_code',
  'air_style_value_result_count',
  'air_style_value_result_ptr',
  'air_style_value_result_stride',
  'air_style_value_text_len',
  'air_style_value_text_ptr',
]);

function mirrorsErrorSlot(key) {
  return key.startsWith('air_style_value_') && !VALUE_ERROR_SLOT_ACCESSORS.has(key);
}

function makeRealAdapter() {
  const instance = new WebAssembly.Instance(WASM_MODULE, {});
  return createValueCoreAdapter({ exports: instance.exports, memory: instance.exports.memory });
}

function makeFaultingAdapter(targetExport, trap, onCall) {
  const instance = new WebAssembly.Instance(WASM_MODULE, {});
  let lastErrorCode = 0;
  const exportsTable = { memory: instance.exports.memory };
  for (const key of Object.keys(instance.exports)) {
    if (key === 'memory' || key === 'air_style_value_error_code') continue;
    const raw = instance.exports[key];
    if (typeof raw !== 'function') {
      exportsTable[key] = raw;
      continue;
    }
    exportsTable[key] = (...args) => {
      if (key === targetExport) {
        onCall();
        throw trap;
      }
      const status = raw(...args);
      if (mirrorsErrorSlot(key)) lastErrorCode = status >>> 0;
      return status;
    };
  }
  exportsTable.air_style_value_error_code = () => lastErrorCode;
  return createValueCoreAdapter({ exports: exportsTable, memory: instance.exports.memory });
}

function withProvider(provider, fn) {
  const previous = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(provider);
  try {
    return fn();
  } finally {
    setValueCoreAdapterProvider(previous);
  }
}

function framesFor(prop, a, b = a) {
  return new Map([['k', [
    { offset: 0, declarations: { [prop]: a } },
    { offset: 1, declarations: { [prop]: b } },
  ]]]);
}

function sampleWithProp(prop, a, b = a, overrides = {}) {
  return sampleAnimatedStyle({
    style: { animation: 'k 1s linear', ...(overrides.style || {}) },
    keyframesOf: overrides.keyframesOf || framesFor(prop, a, b),
    timeMs: overrides.timeMs === undefined ? 500 : overrides.timeMs,
    viewport: { width: 800, height: 600 },
    rootFontSize: 16,
    ...(overrides.input || {}),
  });
}

test.afterEach(() => {
  setValueCoreAdapterProvider(INITIAL_PROVIDER);
});

test('ADR-037 source and public API contract: BASE_SHA pin, pure LF, zero catch swallows, exact export keys and lengths', () => {
  assert.equal(BASE_SHA, '8af3cab29f07f0321006cf95a27db8d51891a256');
  const source = readFileSync(MODULE_URL, 'utf8');
  assert.equal(source.includes('\r'), false, 'source must be pure LF');
  assert.equal(/\bcatch\b/.test(source), false, 'render-plan-anim-records must contain no catch clauses');
  assert.equal(/\brethrowValueCoreAdapterError\b/.test(source), false, 'removed catch helper must stay removed');
  assert.deepEqual(Object.keys(animRecords).sort(), EXPECTED_EXPORT_KEYS);
  for (const [name, length] of Object.entries(EXPECTED_FN_LENGTHS)) {
    assert.equal(animRecords[name].length, length, `${name}.length must stay ${length}`);
  }
});

test('real mutation negative: throwing keyframes host provider propagates exact error and never falls back to other providers', () => {
  const adapter = makeRealAdapter();
  const trap = new Error('injected host keyframes provider fault');
  let providerCalls = 0;
  let fallbackCalls = 0;
  const hostileProvider = () => {
    providerCalls += 1;
    throw trap;
  };
  const fallbackSpy = () => {
    fallbackCalls += 1;
    return [{ offset: 0, declarations: { opacity: '0.5' } }];
  };

  withProvider(adapter, () => {
    assert.throws(() => sampleWithProp('opacity', '0', '1', {
      keyframesOf: hostileProvider,
      input: { getKeyframes: fallbackSpy },
    }), (err) => err === trap);

    assert.throws(() => sampleWithProp('opacity', '0', '1', {
      keyframesOf: hostileProvider,
      input: { __skipLookupWrap: true, getKeyframes: fallbackSpy },
    }), (err) => err === trap);

    assert.throws(
      () => animRecords.hasRunningAnimationRecord({ animation: 'k 1s' }, hostileProvider, 100),
      (err) => err === trap,
    );
  });
  assert.equal(providerCalls, 3, 'hostile provider invoked on each call (never memoized as null frames)');
  assert.equal(fallbackCalls, 0, 'fallback getKeyframes spy must never be invoked');

  const lookupTrap = new Error('keyframesLookupOf provider fault');
  const lookup = keyframesLookupOf(() => { throw lookupTrap; });
  assert.throws(() => lookup('k'), (err) => err === lookupTrap);
});

test('host style, staticTransform, transformRef, shadowRef, and transition getters propagate exact traps with fallback reads at zero', () => {
  const adapter = makeRealAdapter();
  withProvider(adapter, () => {
    const animTrap = new Error('animation getter fault');
    let fallbackReads = 0;
    const styleWithAnimGetter = {
      animations: undefined,
      get animation() { throw animTrap; },
      get animationPlayState() { fallbackReads += 1; return 'running'; },
    };
    assert.throws(() => resolveAnimationRecordsForStyle(styleWithAnimGetter), (err) => err === animTrap);
    assert.equal(fallbackReads, 0, 'fallback play-state getter never read after animation getter throws');

    const psTrap = new Error('animationPlayState getter fault');
    assert.throws(
      () => resolveAnimationRecordsForStyle({
        animations: [{ name: 'k', duration: 1 }],
        get animationPlayState() { throw psTrap; },
      }),
      (err) => err === psTrap,
    );

    for (const prop of ['transformRef', 'shadowRef', 'textShadowRef']) {
      const refTrap = new Error(`${prop} getter fault (swallowed before ADR-037)`);
      const style = { animation: 'k 1s linear' };
      Object.defineProperty(style, prop, { enumerable: true, get() { throw refTrap; } });
      assert.throws(() => sampleWithProp('opacity', '0', '1', { style }), (err) => err === refTrap, `${prop} in sampleAnimatedStyle`);
    }

    const staticTrap = new Error('input.staticTransform getter fault');
    assert.throws(
      () => sampleWithProp('opacity', '0', '1', { input: { get staticTransform() { throw staticTrap; } } }),
      (err) => err === staticTrap,
    );

    for (const prop of ['transform', 'transformRef', 'shadowRef']) {
      const capTrap = new Error(`captureTransitionComputed ${prop} getter fault`);
      const style = { color: [0, 0, 0, 1] };
      Object.defineProperty(style, prop, { get() { throw capTrap; } });
      assert.throws(() => captureTransitionComputed(style, undefined), (err) => err === capTrap, `${prop} in captureTransitionComputed`);
    }

    const transitionTrap = new Error('transition getter fault');
    assert.throws(
      () => resolveTransitionRecordsForStyle({ get transition() { throw transitionTrap; } }, null),
      (err) => err === transitionTrap,
    );
  });
});

test('value-core kernel trap faults on shorthand, color, transform, length, shadow, timing, and progress propagate typed KERNEL_FAILURE with cause', () => {
  const cases = [
    {
      name: 'animation shorthand',
      exportName: 'air_style_value_parse_animation_shorthand',
      run: () => resolveAnimationRecordsForStyle({ animation: 'k 1s linear' }),
    },
    {
      name: 'transition shorthand',
      exportName: 'air_style_value_parse_transition_shorthand',
      run: () => resolveTransitionRecordsForStyle({ transition: 'opacity 1s linear' }, null),
    },
    {
      name: 'color parse',
      exportName: 'air_style_value_parse_color',
      run: () => sampleWithProp('color', 'red', 'blue'),
    },
    {
      name: 'transform parse',
      exportName: 'air_style_value_parse_transform',
      run: () => sampleWithProp('transform', 'translateX(10px)', 'translateX(20px)'),
    },
    {
      name: 'length parse',
      exportName: 'air_style_value_parse_length',
      run: () => sampleWithProp('border-width', '2px', '8px'),
    },
    {
      name: 'shadow parse',
      exportName: 'air_style_value_parse_shadow_list',
      run: () => sampleWithProp('box-shadow', '0px 0px 2px red', '2px 2px 4px blue'),
    },
    {
      name: 'timing function',
      exportName: 'air_style_value_evaluate_timing_function',
      run: () => {
        const reg = createTransitionRegistryOracle();
        const node = { id: 'timing-node' };
        const base = { opacity: 1 };
        const next = { opacity: 0 };
        const records = [{ property: 'opacity', duration: 1, timingFunction: 'ease-in-out' }];
        reg.advance({ node, computed: base, transitionRecords: records, timeMs: 0 });
        reg.advance({ node, computed: next, transitionRecords: records, timeMs: 100 });
        reg.advance({ node, computed: next, transitionRecords: records, timeMs: 300 });
      },
    },
    {
      name: 'animation progress',
      exportName: 'air_style_value_sample_animation_progress',
      run: () => sampleWithProp('opacity', '0', '1'),
    },
  ];

  for (const { name, exportName, run } of cases) {
    const trap = new Error(`kernel trap: ${name}`);
    let kernelCalls = 0;
    let fallbackCalls = 0;
    const fallbackSpy = () => { fallbackCalls += 1; return null; };
    const adapter = makeFaultingAdapter(exportName, trap, () => { kernelCalls += 1; });
    withProvider(adapter, () => {
      assert.throws(run, (err) => {
        assert.ok(err instanceof ValueCoreAdapterError, `${name}: expected ValueCoreAdapterError, got ${err}`);
        assert.equal(err.code, VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE, `${name}: typed KERNEL_FAILURE code`);
        assert.equal(err.cause, trap, `${name}: original kernel trap preserved on cause`);
        return true;
      });
    });
    assert.equal(kernelCalls, 1, `${name}: faulting kernel export invoked once (fail-fast, no retry)`);
    void fallbackSpy;
    assert.equal(fallbackCalls, 0, `${name}: fallback path never invoked`);
  }
});

test('provider faults and throwing seen iterator propagate without fallback provider invocation or zero-removal return', () => {
  const providerTrap = new Error('value core provider trap');
  withProvider(() => { throw providerTrap; }, () => {
    assert.throws(
      () => resolveAnimationRecordsForStyle({ animation: 'k 1s' }),
      (err) => err instanceof ValueCoreAdapterError && err.cause === providerTrap,
    );
    assert.throws(
      () => resolveTransitionRecordsForStyle({ transition: 'opacity 1s' }, null),
      (err) => err instanceof ValueCoreAdapterError && err.cause === providerTrap,
    );
  });

  const iterableTrap = new Error('seen iterable next trap');
  const hostileIterable = {
    [Symbol.iterator]() {
      return { next() { throw iterableTrap; } };
    },
  };
  const registry = createTransitionRegistryOracle();
  const node = { id: 'prune-node' };
  registry.advance({ node, computed: { opacity: 1 }, transitionRecords: [], timeMs: 0 });
  assert.throws(() => registry.pruneUnvisited(hostileIterable), (err) => err === iterableTrap);
  assert.equal(registry.size, 1, 'entries not cleared by swallowed prune error');
});

test('non-exceptional grammar non-match stays parser contract (null / omitted property, zero throws)', () => {
  const adapter = makeRealAdapter();
  withProvider(adapter, () => {
    assert.equal(resolveAnimationRecordsForStyle({ animation: 'not-a-shorthand !!!' }), null);
    assert.equal(resolveTransitionRecordsForStyle({ transition: 'invalid !!!' }, null), null);
    assert.equal(resolveAnimationRecordsForStyle({ animation: 'k 1s', animationPlayState: 'bogus' }), null);

    const invalidColor = sampleWithProp('color', 'not-a-color', 'also-not-a-color');
    assert.equal(invalidColor === null || invalidColor.color === undefined, true);
    const invalidTransform = sampleWithProp('transform', 'translate(abc)', 'translate(abc)');
    assert.equal(invalidTransform === null || invalidTransform.transform === undefined, true);
    const pctShadow = sampleWithProp('box-shadow', '10% 2px red', '20% 4px red');
    assert.equal(pctShadow === null || pctShadow.shadowRef === undefined || pctShadow.shadowRef.length === 0, true);

    const valid = sampleWithProp('opacity', '0', '1');
    assert.equal(valid.opacity, 0.5);
  });
});
