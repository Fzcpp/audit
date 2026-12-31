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
import { parseColor, parseLength, parseShadowList, resolveLength } from '../../src/air-style/values.mjs';
import * as animRecords from '../../src/air-runtime/render-plan-anim-records.mjs';
import { sampleAnimatedStyle } from '../../src/air-runtime/render-plan-anim-records.mjs';
import { canonicalShadowLayerToRuntimeLayer } from '../../src/air-runtime/render-plan-style.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
);
const wasmBytes = new Uint8Array(readFileSync(WASM_PATH));
const wasmModule = new WebAssembly.Module(wasmBytes);
const realInstance = new WebAssembly.Instance(wasmModule, {});
const realExports = realInstance.exports;
const realMemory = realExports.memory;

const INITIAL_PROVIDER = getValueCoreAdapterProvider();

test.afterEach(() => {
  setValueCoreAdapterProvider(INITIAL_PROVIDER);
});

// Plain wrapper object (a raw Proxy over the wasm exports table is rejected by
// JS Proxy invariants: wasm export properties are non-configurable data props).
// `air_style_value_error_code` mirrors the status of the most recent parse
// export, so faulting one endpoint never poisons the animation shorthand parse
// that runs on the same bound adapter.
function wrapExports(overrides = {}) {
  let lastErrorCode = 0;
  const out = { memory: realMemory };
  for (const key of Object.keys(realExports)) {
    if (key === 'memory' || key === 'air_style_value_error_code') continue;
    out[key] = (...args) => {
      const status = realExports[key](...args);
      if (key.startsWith('air_style_value_parse_')) lastErrorCode = status >>> 0;
      return status;
    };
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (key === 'air_style_value_error_code') continue;
    out[key] = (...args) => {
      const status = value(...args);
      if (key.startsWith('air_style_value_parse_')) lastErrorCode = status >>> 0;
      return status;
    };
  }
  out.air_style_value_error_code = () => lastErrorCode;
  return out;
}

const kernelCalls = { shadow: 0, color: 0, length: 0 };
const spiedExports = wrapExports({
  air_style_value_parse_shadow_list: (...args) => {
    kernelCalls.shadow += 1;
    return realExports.air_style_value_parse_shadow_list(...args);
  },
  air_style_value_parse_color: (...args) => {
    kernelCalls.color += 1;
    return realExports.air_style_value_parse_color(...args);
  },
  air_style_value_parse_length: (...args) => {
    kernelCalls.length += 1;
    return realExports.air_style_value_parse_length(...args);
  },
});
const countingAdapter = createValueCoreAdapter({ exports: spiedExports, memory: realMemory });
const realAdapter = createValueCoreAdapter({ exports: realExports, memory: realMemory });

function withProvider(provider, fn) {
  const previous = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(provider);
  try {
    return fn();
  } finally {
    setValueCoreAdapterProvider(previous);
  }
}

function propertyFrames(prop, valueA, valueB = valueA) {
  return new Map([['k', [
    { offset: 0, declarations: { [prop]: valueA } },
    { offset: 1, declarations: { [prop]: valueB } },
  ]]]);
}

function sampleProperty(prop, valueA, valueB = valueA, style = {}, timeMs = 0) {
  return sampleAnimatedStyle({
    style: { animation: 'k 1s linear', fontSize: 20, ...style },
    keyframesOf: propertyFrames(prop, valueA, valueB),
    timeMs,
    viewport: { width: 800, height: 600 },
    rootFontSize: 10,
  });
}

function assertClose(actual, expected, label, eps = 1e-5) {
  assert.equal(typeof actual, 'number', `${label}: expected number, got ${actual}`);
  assert.ok(Number.isFinite(actual), `${label}: expected finite number, got ${actual}`);
  assert.ok(
    Math.abs(actual - expected) <= eps * Math.max(1, Math.abs(expected)),
    `${label}: expected ~${expected}, got ${actual}`,
  );
}

function assertDeepClose(actual, expected, label, eps = 1e-5) {
  if (typeof expected === 'number') {
    assertClose(actual, expected, label, eps);
    return;
  }
  if (expected === null || expected === undefined || typeof expected !== 'object') {
    assert.equal(actual, expected, `${label}: scalar parity`);
    return;
  }
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual) && actual.length === expected.length, `${label}: array length parity`);
    for (let i = 0; i < expected.length; i += 1) assertDeepClose(actual[i], expected[i], `${label}[${i}]`, eps);
    return;
  }
  assert.ok(actual !== null && typeof actual === 'object' && !Array.isArray(actual), `${label}: object expected`);
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), `${label}: keys`);
  for (const key of Object.keys(expected)) assertDeepClose(actual[key], expected[key], `${label}.${key}`, eps);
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

const LENGTH_CTX = {
  parentFontSize: 20,
  rootFontSize: 10,
  viewport: { width: 800, height: 600 },
  percentBase: 800,
};

test('M557 spy: sampleAnimatedStyle invokes air_style_value_parse_shadow_list / parse_color / parse_length', () => {
  kernelCalls.shadow = 0;
  kernelCalls.color = 0;
  kernelCalls.length = 0;
  const out = withProvider(countingAdapter, () => sampleAnimatedStyle({
    style: { animation: 'k 1s linear', fontSize: 20, color: [0.1, 0.2, 0.3, 1] },
    keyframesOf: new Map([['k', [
      { offset: 0, declarations: { 'box-shadow': '0 0 4px red', 'text-shadow': '1px 2px 3px blue', color: '#ff0000', 'border-width': '2px' } },
      { offset: 1, declarations: { 'box-shadow': '4px 4px 8px blue', 'text-shadow': '3px 4px 5px lime', color: '#0000ff', 'border-width': '10px' } },
    ]]]),
    timeMs: 500,
    viewport: { width: 800, height: 600 },
    rootFontSize: 10,
  }));
  assert.ok(out && Array.isArray(out.shadowRef) && out.shadowRef.length === 1, 'box-shadow sampled');
  assert.ok(Array.isArray(out.textShadowRef) && out.textShadowRef.length === 1, 'text-shadow sampled');
  assert.ok(kernelCalls.shadow > 0, `expected shadow kernel calls > 0, got ${kernelCalls.shadow}`);
  assert.ok(kernelCalls.color > 0, `expected color kernel calls > 0, got ${kernelCalls.color}`);
  assert.ok(kernelCalls.length > 0, `expected length kernel calls > 0, got ${kernelCalls.length}`);

  kernelCalls.shadow = 0;
  kernelCalls.color = 0;
  kernelCalls.length = 0;
  const opacityOnly = withProvider(countingAdapter, () => sampleAnimatedStyle({
    style: { animation: 'k 1s linear' },
    keyframesOf: propertyFrames('opacity', '0', '1'),
    timeMs: 500,
  }));
  assert.equal(opacityOnly.opacity, 0.5);
  assert.equal(kernelCalls.shadow + kernelCalls.color + kernelCalls.length, 0, 'opacity-only sampling stays lazy');
});

test('M557 shadow parity: box-shadow and text-shadow canonical layers match values.mjs oracle', () => {
  const cases = [
    { prop: 'box-shadow', raw: '2px 4px 6px #ff0000', cc: { r: 0.2, g: 0.4, b: 0.6, a: 1 } },
    { prop: 'box-shadow', raw: '0 0 8px rgba(10, 20, 30, 0.5)', cc: { r: 0.2, g: 0.4, b: 0.6, a: 1 } },
    { prop: 'box-shadow', raw: 'inset 1px 2px 3px 4px rgba(255, 0, 0, 0.25)', cc: { r: 0.2, g: 0.4, b: 0.6, a: 1 } },
    { prop: 'box-shadow', raw: '1px 2px 3px red, -2px -4px 5px rgba(0, 0, 255, 0.5), inset 0 1px currentColor', cc: { r: 0.1, g: 0.2, b: 0.3, a: 0.8 } },
    { prop: 'box-shadow', raw: '0 1px 2px currentColor', cc: { r: 0.3, g: 0.6, b: 0.9, a: 0.75 } },
    { prop: 'box-shadow', raw: '0 0 4px currentColor', cc: null },
    { prop: 'box-shadow', raw: '0 0 4px transparent', cc: { r: 0.1, g: 0.2, b: 0.3, a: 1 } },
    { prop: 'box-shadow', raw: '0 0 2px color-mix(in srgb, red 50%, blue 50%)', cc: { r: 0.1, g: 0.2, b: 0.3, a: 1 } },
    { prop: 'box-shadow', raw: 'none', cc: { r: 0.1, g: 0.2, b: 0.3, a: 1 } },
    { prop: 'box-shadow', raw: '0.5em 1rem 2px red', cc: { r: 0.1, g: 0.2, b: 0.3, a: 1 } },
    { prop: 'box-shadow', raw: 'not-a-shadow', cc: { r: 0.1, g: 0.2, b: 0.3, a: 1 } },
    { prop: 'box-shadow', raw: '10% 2px red', cc: { r: 0.1, g: 0.2, b: 0.3, a: 1 } },
    { prop: 'box-shadow', raw: 'calc(10% + 2px) 2px red', cc: { r: 0.1, g: 0.2, b: 0.3, a: 1 } },
    { prop: 'box-shadow', raw: '1px 2px rgb(100%, 0%, 50%)', cc: { r: 0.1, g: 0.2, b: 0.3, a: 1 } },
    { prop: 'text-shadow', raw: '1px 2px 3px rgba(10, 20, 30, 0.5)', cc: { r: 0.1, g: 0.2, b: 0.3, a: 1 } },
    { prop: 'text-shadow', raw: '0 0 4px currentColor, 2px 0 0 #00ff00', cc: { r: 0.4, g: 0.2, b: 0.1, a: 1 } },
    { prop: 'text-shadow', raw: 'inset 1px 2px red', cc: { r: 0.1, g: 0.2, b: 0.3, a: 1 } },
    { prop: 'text-shadow', raw: '1px 2px 3px 4px red', cc: { r: 0.1, g: 0.2, b: 0.3, a: 1 } },
  ];

  for (const { prop, raw, cc } of cases) {
    const style = cc ? { color: [cc.r, cc.g, cc.b, cc.a] } : { color: null };
    const out = withProvider(realAdapter, () => sampleProperty(prop, raw, raw, style, 0));
    const key = prop === 'box-shadow' ? 'shadowRef' : 'textShadowRef';
    const actual = out && out[key] !== undefined ? out[key] : null;

    const canonicalOpts = cc
      ? { currentColor: cc, lengthCtx: LENGTH_CTX }
      : { currentColor: { r: 0, g: 0, b: 0, a: 1 }, lengthCtx: LENGTH_CTX };
    let oracle = parseShadowList(raw, canonicalOpts);
    if (oracle !== null && (prop === 'box-shadow')) {
      // M684 percentage-length rejection applies on top of the canonical parse.
      if (raw === '10% 2px red' || raw === 'calc(10% + 2px) 2px red') oracle = null;
    }
    if (oracle !== null && prop === 'text-shadow') {
      if (oracle.some((layer) => layer.inset === true || layer.spread !== 0)) oracle = null;
    }

    if (oracle === null) {
      assert.equal(actual, null, `${prop} ${JSON.stringify(raw)} should be rejected (absent/null)`);
      continue;
    }
    const expectedRuntime = oracle.map((layer) => canonicalShadowLayerToRuntimeLayer(layer)).map((layer) => (
      prop === 'text-shadow' ? { x: layer.x, y: layer.y, blur: layer.blur, color: layer.color } : layer
    ));
    assertDeepClose(actual, expectedRuntime, `${prop} ${JSON.stringify(raw)}`, 1e-5);
  }

  assert.deepEqual(
    withProvider(realAdapter, () => sampleProperty('box-shadow', '2px 4px 6px #ff0000'))?.shadowRef?.[0]?.color,
    [1, 0, 0, 1],
  );
});

test('M557 color parity: >=50 string colors route through adapter.parseColor and match values.mjs', () => {
  const named = [
    'red', 'blue', 'green', 'lime', 'yellow', 'cyan', 'aqua', 'magenta', 'fuchsia', 'black',
    'white', 'gray', 'silver', 'maroon', 'olive', 'purple', 'teal', 'navy', 'orange', 'rebeccapurple',
  ];
  const functional = [
    'currentColor', 'transparent', '#f00', '#0f08', '#00ff00', '#11223344', '#aabbcc', '#aabbccdd',
    'rgb(255, 0, 0)', 'rgba(10, 20, 30, 0.5)', 'rgb(100%, 0%, 50%)', 'rgb(255 0 0 / 25%)',
    'hsl(120, 50%, 50%)', 'hsla(240, 100%, 50%, 0.5)', 'hsl(0 100% 50% / 25%)',
    'hwb(120 20% 30%)', 'lab(50% 20 30)', 'lch(50% 40 30)', 'oklab(0.5 0.1 0.05)', 'oklch(0.6 0.1 120)',
    'color(srgb 1 0 0 / 0.5)', 'color-mix(in srgb, red 50%, blue 50%)',
    'color-mix(in srgb, currentColor 25%, #00ff00 75%)', ' RED ', 'Red', 'blueviolet', 'cadetblue',
    'chocolate', 'coral', 'crimson', 'darkcyan', 'darkgoldenrod', 'darkgray', 'darkgreen', 'darkkhaki',
    'not-a-color', '#zzz', 'rgb(1, 2', '', '   ', 'rgb()',
  ];
  const colorCases = [...named, ...functional];
  assert.ok(colorCases.length >= 50, `expected >= 50 colors, got ${colorCases.length}`);

  const currentColor = { r: 0.2, g: 0.4, b: 0.6, a: 0.8 };
  for (const raw of colorCases) {
    kernelCalls.color = 0;
    const out = withProvider(countingAdapter, () => sampleProperty('color', raw, raw, { color: [0.2, 0.4, 0.6, 0.8] }));
    const expected = parseColor(raw, currentColor);
    if (expected === null) {
      assert.equal(out === null || out.color === undefined, true, `invalid color ${JSON.stringify(raw)} must omit color`);
    } else {
      assert.ok(out && Array.isArray(out.color), `valid color ${JSON.stringify(raw)} must produce color`);
      assertDeepClose(out.color, [expected.r, expected.g, expected.b, expected.a], `color ${JSON.stringify(raw)}`);
    }
    if (raw.trim() !== '') {
      assert.ok(kernelCalls.color > 0, `color ${JSON.stringify(raw)} must reach parse_color kernel (calls=${kernelCalls.color})`);
    }
  }
});

test('M557 length parity: >=50 string lengths route through adapter.parseLength and match values.mjs', () => {
  const lengthCases = [
    '12px', '1.5em', '2rem', '50%', '2vw', '3vh', 'calc(100% - 10px)', '0px', '-0px', '0',
    '0.5px', '1px', '2.5px', '10em', '0.75rem', '100%', '25%', '100vw', '50vh', '1ch', '3.25ch',
    '-5px', '10', '1E2PX', ' 12px ', 'auto', 'none',
    'calc(2em + 4px)', 'calc(50% - 2vw)', 'calc(1rem * 2)', 'calc(10px + 20px)', 'calc(2 * 3em)',
    'min(10px, 2em)', 'max(5px, 1%)', 'clamp(1px, 2vw, 20px)', 'min(1px, 2px, 3px)', 'clamp(10px, 5vw, 100px)',
    'max(10px)', 'min(10px)', 'calc(100%/3)', 'calc((10px + 2px) * 2)', '1.0e2px', '1e3px', '.5em',
    '+5px', '5e-1em', '0.0001px', '1000000px', '0.0px', '0em', '0%', '0vw', '0vh', '0ch', '-0', '+0px',
    'garbage', '12', '12 px', '10PX', '10deg', '10pt', 'var(--x)', 'calc(100% - 10px',
  ];
  assert.ok(lengthCases.length >= 50, `expected >= 50 lengths, got ${lengthCases.length}`);

  for (const raw of lengthCases) {
    kernelCalls.length = 0;
    const out = withProvider(countingAdapter, () => sampleProperty('border-width', raw));
    const oracleLen = parseLength(raw);
    const oraclePx = oracleLen ? resolveLength(oracleLen, LENGTH_CTX) : null;
    const expected = oraclePx !== null && Number.isFinite(oraclePx) ? Math.max(0, oraclePx) : null;
    if (expected === null) {
      assert.equal(out === null || out.borderWidth === undefined, true, `invalid/unresolvable length ${JSON.stringify(raw)} must omit borderWidth`);
    } else {
      assert.ok(out && typeof out.borderWidth === 'number', `valid length ${JSON.stringify(raw)} must produce borderWidth`);
      assertClose(out.borderWidth, expected, `border-width ${JSON.stringify(raw)}`);
    }
    assert.ok(kernelCalls.length > 0, `length ${JSON.stringify(raw)} must reach parse_length kernel (calls=${kernelCalls.length})`);
  }
});

test('M557 unbound fail-closed: unbound provider and missing shadow export throw ValueCoreAdapterError with 0 kernel calls', () => {
  kernelCalls.shadow = 0;
  kernelCalls.color = 0;
  kernelCalls.length = 0;
  // Under the M140 shorthand-kernel contract the unbound provider fails closed
  // at the animation shorthand parse (sampleAnimatedStyle resolves the shorthand
  // before any paint endpoint) with the typed unbound reason and zero kernel calls.
  for (const provider of [null, () => null]) {
    for (const [prop, raw] of [
      ['box-shadow', '0 0 4px red'],
      ['text-shadow', '0 0 4px red'],
      ['color', 'red'],
      ['background-color', '#00ff00'],
      ['border-width', '12px'],
      ['border-radius', '4px'],
    ]) {
      const caught = assertTypedError(
        () => withProvider(provider, () => sampleProperty(prop, raw)),
        VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      );
      assert.equal(caught.details.operation, 'parseAnimationShorthand', `${prop}: unbound operation`);
      assert.equal(caught.reason, 'value-core-adapter-unbound', `${prop}: unbound reason`);
    }
  }
  assert.equal(kernelCalls.shadow, 0, 'unbound shadow must never call kernel or JS fallback');
  assert.equal(kernelCalls.color, 0, 'unbound color must never call kernel or JS fallback');
  assert.equal(kernelCalls.length, 0, 'unbound length must never call kernel or JS fallback');

  // Missing optional shadow ext export on an otherwise bound adapter fails closed
  // at the shadow endpoint itself (the shorthand parse still succeeds).
  const noShadowBinding = wrapExports();
  delete noShadowBinding.air_style_value_parse_shadow_list;
  for (const prop of ['box-shadow', 'text-shadow']) {
    const caught = assertTypedError(
      () => withProvider(noShadowBinding, () => sampleProperty(prop, '0 0 4px red')),
      VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    );
    assert.equal(caught.details.operation, 'parseShadowList', `${prop}: shadow endpoint operation`);
  }
  assert.equal(kernelCalls.shadow, 0, 'missing shadow export must never call the shadow kernel');

  // Non-string structured shadow endpoints do not parse strings and never hit the
  // shadow kernel, even with the counting adapter bound.
  kernelCalls.shadow = 0;
  const structured = withProvider(countingAdapter, () =>
    sampleProperty('box-shadow', [{ x: 1, y: 2, blur: 3, spread: 0, color: [1, 0, 0, 1] }]));
  assert.equal(structured.shadowRef.length, 1);
  assert.equal(structured.shadowRef[0].x, 1);
  assert.equal(kernelCalls.shadow, 0, 'structured shadow endpoint must not reach parse_shadow_list');

  // Bad provider binding is also fail-closed and typed.
  withProvider({ exports: { memory: realMemory }, memory: realMemory }, () => {
    assertTypedError(() => sampleProperty('box-shadow', '0 0 4px red'));
  });
});

test('M557 fault injection: status 11 + error_code 11 on target endpoint throws ValueCoreAdapterError out of sampleAnimatedStyle', () => {
  // Each fault adapter only faults its target endpoint: the animation shorthand
  // parse on the same bound adapter still succeeds through the real kernel, and
  // wrapExports' error-code mirror reports status 11 only for the faulted call.
  const oobShadowAdapter = createValueCoreAdapter({
    exports: wrapExports({
      air_style_value_parse_shadow_list: () => 11,
    }),
    memory: realMemory,
  });
  for (const prop of ['box-shadow', 'text-shadow']) {
    const caught = assertTypedError(
      () => withProvider(oobShadowAdapter, () => sampleProperty(prop, '0 0 4px red')),
      VALUE_CORE_ADAPTER_ERROR.OOB,
    );
    assert.equal(caught.status, 11);
    assert.equal(caught.details.operation, 'parseShadowList');
  }

  const oobColorAdapter = createValueCoreAdapter({
    exports: wrapExports({
      air_style_value_parse_color: () => 11,
    }),
    memory: realMemory,
  });
  assertTypedError(
    () => withProvider(oobColorAdapter, () => sampleProperty('color', 'red')),
    VALUE_CORE_ADAPTER_ERROR.OOB,
  );

  const oobLengthAdapter = createValueCoreAdapter({
    exports: wrapExports({
      air_style_value_parse_length: () => 11,
    }),
    memory: realMemory,
  });
  assertTypedError(
    () => withProvider(oobLengthAdapter, () => sampleProperty('border-width', '4px')),
    VALUE_CORE_ADAPTER_ERROR.OOB,
  );
  assertTypedError(
    () => withProvider(oobLengthAdapter, () => sampleProperty('border-radius', '4px')),
    VALUE_CORE_ADAPTER_ERROR.OOB,
  );

  // Recovery after faults with a healthy adapter.
  const recovered = withProvider(realAdapter, () => sampleProperty('box-shadow', '0 0 4px red'));
  assert.deepEqual(recovered.shadowRef, [{ x: 0, y: 0, blur: 4, spread: 0, color: [1, 0, 0, 1], inset: false }]);
  assert.equal(getValueCoreAdapterProvider(), INITIAL_PROVIDER);
});

test('M557 export surface of render-plan-anim-records.mjs is unchanged', () => {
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
