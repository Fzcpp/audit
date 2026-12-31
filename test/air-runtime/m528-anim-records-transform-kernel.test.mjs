/**
 * M528: animated transform parsing in render-plan-anim-records routes through
 * the value core adapter (`resolveValueCoreAdapter().parseTransform`) when a
 * provider is bound, and falls back to the resolver.mjs oracle only when no
 * provider is bound.
 *
 * Self-contained (no cargo, never skipped): instantiates the committed
 * `values-parse` profile wasm
 * (`crates/audit-style-kernel/dist-values-parse/audit_style_kernel.wasm`) and
 * drives the public `sampleAnimatedStyle` surface:
 *   1. bound vs unbound interpolation parity across transform function families;
 *   2. oracle ctx contract ({ parentFontSize, rootFontSize, viewport }) forwarded
 *      to the adapter/kernel (em/rem/vw/vh/% lengths);
 *   3. invalid CSS -> null / empty+none -> identity parity with the oracle;
 *   4. lazy adapter resolution and call counts (bound > 0, unbound 0);
 *   5. kernel/provider failure propagation: ValueCoreAdapterError is never
 *      swallowed into a null transform.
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
import { sampleAnimatedStyle } from '../../src/air-runtime/render-plan-anim-records.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-style-kernel/dist-values-parse/audit_style_kernel.wasm', import.meta.url),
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

function transformFrames(from, to) {
  return new Map([['k', [
    { offset: 0, declarations: { transform: from } },
    { offset: 1, declarations: { transform: to } },
  ]]]);
}

function sampleTransform(frames, { timeMs = 500, fontSize = 20, viewport = { width: 800, height: 600 }, rootFontSize = 10, style = {} } = {}) {
  const out = sampleAnimatedStyle({
    style: { animation: 'k 1s linear', fontSize, ...style },
    keyframesOf: frames,
    timeMs,
    viewport,
    rootFontSize,
  });
  return out ? out.transform : null;
}

function assertClose(actual, expected, label, eps = 1e-5) {
  assert.equal(typeof actual, 'number', `${label}: expected number, got ${actual}`);
  const tolerance = eps * Math.max(1, Math.abs(expected));
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label}: expected ~${expected}, got ${actual} (diff ${Math.abs(actual - expected)})`,
  );
}

function assertMatrixParity(bound, unbound, label, eps = 1e-5) {
  assert.ok(Array.isArray(unbound), `${label}: unbound result must be a 6-matrix, got ${JSON.stringify(unbound)}`);
  assert.ok(Array.isArray(bound), `${label}: bound result must be a 6-matrix, got ${JSON.stringify(bound)}`);
  assert.equal(bound.length, 6, `${label}: bound matrix length`);
  assert.equal(unbound.length, 6, `${label}: unbound matrix length`);
  for (let i = 0; i < 6; i += 1) assertClose(bound[i], unbound[i], `${label}[${i}]`, eps);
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

// ---------------------------------------------------------------------------
// 1. Bound vs unbound interpolation parity
// ---------------------------------------------------------------------------

test('M528 bound vs unbound: transform animation interpolation parity across function families', () => {
  let kernelCalls = 0;
  const counting = wrapExports({
    air_style_value_parse_transform: (...args) => {
      kernelCalls += 1;
      return realExports.air_style_value_parse_transform(...args);
    },
  });
  const countingAdapter = createValueCoreAdapter({ exports: counting, memory: realMemory });

  const cases = [
    ['translate(10px, 20px)', 'translate(40px, 60px)', [1, 0, 0, 1, 25, 40]],
    ['translate3d(1px, 2px, 3px)', 'translate3d(9px, 8px, 7px)', [1, 0, 0, 1, 5, 5]],
    ['translateX(1em) translateY(2rem)', 'translateX(3em) translateY(4rem)', null],
    ['translate(50%, 25%) scale(2)', 'translate(100px, 0px) scale(2)', [2, 0, 0, 2, 50, 0]],
    ['rotate(30deg)', 'rotate(60deg)', null],
    ['rotate3d(0, 0, 1, 45deg)', 'rotate3d(0, 0, 1, 90deg)', null],
    ['scale(2, 3)', 'scale(4, 6)', [3, 0, 0, 4.5, 0, 0]],
    ['scale3d(2, 3, 4)', 'scale3d(4, 6, 8)', [3, 0, 0, 4.5, 0, 0]],
    ['skew(10deg, 20deg)', 'skew(20deg, 40deg)', null],
    ['matrix(1, 2, 3, 4, 5, 6)', 'matrix(3, 4, 5, 6, 15, 16)', [2, 3, 4, 5, 10, 11]],
    ['matrix3d(1,0,0,0, 0,1,0,0, 0,0,1,0, 7,8,0,1)', 'matrix3d(1,0,0,0, 0,1,0,0, 0,0,1,0, 17,18,0,1)', [1, 0, 0, 1, 12, 13]],
    ['translate(1em) rotate(10deg) scale(2) skewX(5deg)', 'translate(2em) rotate(20deg) scale(3) skewX(10deg)', null],
  ];

  for (const [from, to, expectedAtHalf] of cases) {
    const frames = transformFrames(from, to);
    for (const timeMs of [250, 500, 750]) {
      kernelCalls = 0;
      const bound = withProvider(countingAdapter, () => sampleTransform(frames, { timeMs }));
      const boundCalls = kernelCalls;
      assert.ok(boundCalls > 0, `bound adapter must parse transform stops (${from} @${timeMs}ms)`);

      kernelCalls = 0;
      const unbound = withProvider(null, () => sampleTransform(frames, { timeMs }));
      assert.equal(kernelCalls, 0, `unbound oracle path must not call the kernel (${from} @${timeMs}ms)`);

      assertMatrixParity(bound, unbound, `${from} -> ${to} @${timeMs}ms`);
      if (expectedAtHalf && timeMs === 500) {
        for (let i = 0; i < 6; i += 1) {
          assertClose(bound[i], expectedAtHalf[i], `${from} -> ${to} @500ms[${i}]`);
          assertClose(unbound[i], expectedAtHalf[i], `${from} -> ${to} unbound @500ms[${i}]`);
        }
      }
    }
  }

  // Counting adapter itself is accepted as a provider (adapter instance path).
  kernelCalls = 0;
  const viaCounting = withProvider(countingAdapter, () => sampleTransform(transformFrames('translate(10px)', 'translate(30px)')));
  assert.ok(kernelCalls > 0, 'counting adapter binding must route through kernel');
  assertMatrixParity(viaCounting, [1, 0, 0, 1, 20, 0], 'counting adapter midpoint');
});

// ---------------------------------------------------------------------------
// 2. Oracle ctx contract forwarded to adapter/kernel options
// ---------------------------------------------------------------------------

test('M528 ctx mapping: em/rem/vw/vh/% lengths resolve identically and kernel receives oracle ctx fields', () => {
  const seenArgs = [];
  const capturing = wrapExports({
    air_style_value_parse_transform: (...args) => {
      seenArgs.push(args.slice(2));
      return realExports.air_style_value_parse_transform(...args);
    },
  });
  const capturingAdapter = createValueCoreAdapter({ exports: capturing, memory: realMemory });

  const ctxInput = {
    fontSize: 20,
    rootFontSize: 10,
    viewport: { width: 800, height: 600 },
  };

  // parentFontSize (style.fontSize) / rootFontSize / viewport forwarded verbatim.
  const emFrames = transformFrames('translate(1em, 2rem)', 'translate(2em, 4rem)');
  const boundEm = withProvider(capturingAdapter, () => sampleTransform(emFrames, ctxInput));
  assert.ok(seenArgs.length >= 2, `expected >= 2 kernel transform calls, got ${seenArgs.length}`);
  for (const args of seenArgs) {
    assert.deepEqual(args, [20, 10, 800, 600], 'kernel args must carry parentFontSize, rootFontSize, viewport width/height');
  }
  assertMatrixParity(boundEm, withProvider(null, () => sampleTransform(emFrames, ctxInput)), 'em/rem midpoint');
  assertMatrixParity(boundEm, [1, 0, 0, 1, 30, 30], 'em/rem expected');

  // vw/vh viewport units.
  const vwFrames = transformFrames('translate(10vw, 5vh)', 'translate(20vw, 10vh)');
  const boundVw = withProvider(realAdapter(), () => sampleTransform(vwFrames, ctxInput));
  assertMatrixParity(boundVw, withProvider(null, () => sampleTransform(vwFrames, ctxInput)), 'vw/vh midpoint');
  assertMatrixParity(boundVw, [1, 0, 0, 1, 120, 45], 'vw/vh expected');

  // Percentage translate records ({ matrix, pctW, pctH }) take the same
  // normalizeMatrix path in both modes (no border box -> coefficients folded at 0).
  const pctFrames = transformFrames('translate(50%, 25%) scale(2)', 'translate(100px, 0px) scale(2)');
  const boundPct = withProvider(realAdapter(), () => sampleTransform(pctFrames, { ...ctxInput, timeMs: 250 }));
  const unboundPct = withProvider(null, () => sampleTransform(pctFrames, { ...ctxInput, timeMs: 250 }));
  assertMatrixParity(boundPct, unboundPct, '% translate parity');
  assertMatrixParity(boundPct, [2, 0, 0, 2, 25, 0], '% translate expected');
});

// ---------------------------------------------------------------------------
// 3. Invalid CSS -> null, empty/none -> identity, oracle parity
// ---------------------------------------------------------------------------

test('M528 invalid CSS and identity parity: adapter null contract matches oracle', () => {
  const adapter = realAdapter();
  let kernelCalls = 0;
  const counting = wrapExports({
    air_style_value_parse_transform: (...args) => {
      kernelCalls += 1;
      return realExports.air_style_value_parse_transform(...args);
    },
  });
  const countingAdapter = createValueCoreAdapter({ exports: counting, memory: realMemory });

  const invalidCases = [
    'garbage',
    'translate(10px',
    'perspective(100px)',
    'rotate(calc(30deg + 15deg))',
    'translate(10px, 20px, 30px)',
    'scale()',
    'rotate3d(1, 1, 0, 45deg)',
    'matrix(1, 2, 3)',
  ];
  for (const bad of invalidCases) {
    // Both endpoints invalid: no parseable stop -> property absent (null) in both modes.
    const bothBad = new Map([['k', [
      { offset: 0, declarations: { transform: bad } },
      { offset: 1, declarations: { transform: bad } },
    ]]]);
    kernelCalls = 0;
    const boundBoth = withProvider(countingAdapter, () => sampleTransform(bothBad, { timeMs: 500 }));
    assert.ok(kernelCalls > 0, `bound invalid ${JSON.stringify(bad)} must reach the kernel`);
    const unboundBoth = withProvider(null, () => sampleTransform(bothBad, { timeMs: 500 }));
    assert.equal(boundBoth, null, `bound invalid ${JSON.stringify(bad)} -> null transform`);
    assert.equal(unboundBoth, null, `oracle invalid ${JSON.stringify(bad)} -> null transform`);

    // Single invalid stop: the synthesized 100% endpoint is the static identity, so the
    // sampler flips to identity at eased 0.5 — identical in bound and unbound modes.
    const singleBad = new Map([['k', [{ offset: 0, declarations: { transform: bad } }]]]);
    kernelCalls = 0;
    const boundSingle = withProvider(countingAdapter, () => sampleTransform(singleBad, { timeMs: 500 }));
    assert.ok(kernelCalls > 0, `bound single invalid ${JSON.stringify(bad)} must reach the kernel`);
    const unboundSingle = withProvider(null, () => sampleTransform(singleBad, { timeMs: 500 }));
    assert.deepEqual(boundSingle, unboundSingle, `single invalid ${JSON.stringify(bad)} parity`);
    assert.deepEqual(boundSingle, [1, 0, 0, 1, 0, 0], `single invalid ${JSON.stringify(bad)} identity`);
  }

  // Invalid -> valid segment: discrete flip at eased 0.5, identical in both modes.
  const mixed = transformFrames('garbage', 'translate(40px)');
  for (const timeMs of [0, 249, 250, 500, 750, 1000]) {
    const bound = withProvider(adapter, () => sampleTransform(mixed, { timeMs }));
    const unbound = withProvider(null, () => sampleTransform(mixed, { timeMs }));
    assert.deepEqual(bound, unbound, `mixed invalid/valid parity @${timeMs}ms`);
  }
  assert.equal(withProvider(adapter, () => sampleTransform(mixed, { timeMs: 249 })), null);
  assertMatrixParity(withProvider(adapter, () => sampleTransform(mixed, { timeMs: 500 })), [1, 0, 0, 1, 40, 0], 'mixed flip');

  // Empty / none short-circuit before the adapter: identity, zero kernel calls.
  for (const identity of ['none', '', '   ', 'NONE', '  none  ']) {
    const frames = new Map([['k', [
      { offset: 0, declarations: { transform: identity } },
      { offset: 1, declarations: { transform: identity } },
    ]]]);
    kernelCalls = 0;
    const bound = withProvider(countingAdapter, () => sampleTransform(frames, { timeMs: 500 }));
    assert.equal(kernelCalls, 0, `identity ${JSON.stringify(identity)} must not hit the kernel`);
    const unbound = withProvider(null, () => sampleTransform(frames, { timeMs: 500 }));
    assert.deepEqual(bound, [1, 0, 0, 1, 0, 0], `bound identity ${JSON.stringify(identity)}`);
    assert.deepEqual(unbound, [1, 0, 0, 1, 0, 0], `unbound identity ${JSON.stringify(identity)}`);
  }

  // Empty -> none endpoint synthesis keeps identity parity.
  const emptyNone = transformFrames('', 'none');
  assert.deepEqual(
    withProvider(adapter, () => sampleTransform(emptyNone, { timeMs: 500 })),
    withProvider(null, () => sampleTransform(emptyNone, { timeMs: 500 })),
  );
});

// ---------------------------------------------------------------------------
// 4. Kernel/provider failure propagation (never swallowed into null)
// ---------------------------------------------------------------------------

test('M528 fail-closed: kernel status 11 / export throw / provider failure propagate ValueCoreAdapterError', () => {
  const frames = transformFrames('translate(10px)', 'translate(20px)');
  const run = () => sampleTransform(frames, { timeMs: 500 });

  // Stub binding returning status 11 (OUT_OF_BOUNDS).
  const oobExports = wrapExports({
    air_style_value_parse_transform: () => 11,
    air_style_value_error_code: () => 11,
  });
  const oobAdapter = createValueCoreAdapter({ exports: oobExports, memory: realMemory });
  assertTypedError(() => withProvider(oobAdapter, run), VALUE_CORE_ADAPTER_ERROR.OOB);

  // Kernel export throwing.
  const throwingExports = wrapExports({
    air_style_value_parse_transform: () => { throw new Error('kernel exploded'); },
  });
  const throwingAdapter = createValueCoreAdapter({ exports: throwingExports, memory: realMemory });
  assertTypedError(() => withProvider(throwingAdapter, run), VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE);

  // Provider function throwing a plain Error -> wrapped typed error.
  assertTypedError(
    () => withProvider(() => { throw new Error('provider boom'); }, run),
    VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
  );

  // Provider throwing an existing ValueCoreAdapterError -> same error propagates.
  const typed = new ValueCoreAdapterError('provider down', VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE);
  const caught = assertTypedError(() => withProvider(() => { throw typed; }, run), VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE);
  assert.equal(caught, typed, 'typed provider error propagates by identity');

  // Invalid binding object -> MISSING_EXPORTS (fail closed, no oracle fallback).
  assertTypedError(
    () => withProvider({ exports: { memory: realMemory }, memory: realMemory }, run),
    VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
  );

  // Status 4 (limit) from a stub binding.
  const limitExports = wrapExports({
    air_style_value_parse_transform: () => 4,
    air_style_value_error_code: () => 4,
  });
  const limitAdapter = createValueCoreAdapter({ exports: limitExports, memory: realMemory });
  assertTypedError(() => withProvider(limitAdapter, run), VALUE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED);

  // Sanity: the same public call succeeds once the failing provider is restored.
  const ok = withProvider(realAdapter(), run);
  assertMatrixParity(ok, [1, 0, 0, 1, 15, 0], 'recovered after failure');
});

// ---------------------------------------------------------------------------
// 5. Lazy resolution: only transform parsing resolves the provider
// ---------------------------------------------------------------------------

test('M528 lazy resolution: transform-free sampling never resolves provider; null provider falls back to oracle', () => {
  const adapter = realAdapter();
  let providerCalls = 0;
  let kernelCalls = 0;
  const counting = wrapExports({
    air_style_value_parse_transform: (...args) => {
      kernelCalls += 1;
      return realExports.air_style_value_parse_transform(...args);
    },
  });
  const countingAdapter = createValueCoreAdapter({ exports: counting, memory: realMemory });

  const opacityFrames = new Map([['k', [
    { offset: 0, declarations: { opacity: '0' } },
    { offset: 1, declarations: { opacity: '1' } },
  ]]]);
  const opacityOut = withProvider(
    () => {
      providerCalls += 1;
      return countingAdapter;
    },
    () => sampleAnimatedStyle({ style: { animation: 'k 1s linear' }, keyframesOf: opacityFrames, timeMs: 500 }),
  );
  assert.equal(providerCalls, 0, 'opacity-only sampling must not resolve the value core provider');
  assert.equal(kernelCalls, 0, 'opacity-only sampling must not call the transform kernel');
  assert.equal(opacityOut.opacity, 0.5);

  const transformOut = withProvider(
    () => {
      providerCalls += 1;
      return countingAdapter;
    },
    () => sampleTransform(transformFrames('translate(10px)', 'translate(30px)'), { timeMs: 500 }),
  );
  assert.ok(providerCalls > 0, 'transform sampling must resolve the value core provider');
  assert.ok(kernelCalls > 0, 'transform sampling must call the transform kernel when bound');
  assertMatrixParity(transformOut, [1, 0, 0, 1, 20, 0], 'bound transform midpoint');

  // Provider function resolving to null -> oracle fallback with identical result.
  kernelCalls = 0;
  const nullProviderOut = withProvider(
    () => null,
    () => sampleTransform(transformFrames('translate(10px)', 'translate(30px)'), { timeMs: 500 }),
  );
  assert.equal(kernelCalls, 0, 'null-resolving provider must not call the kernel');
  assertMatrixParity(nullProviderOut, [1, 0, 0, 1, 20, 0], 'null-provider oracle midpoint');

  // The module provider is restored after each withProvider scope.
  assert.equal(getValueCoreAdapterProvider(), INITIAL_PROVIDER);
});
