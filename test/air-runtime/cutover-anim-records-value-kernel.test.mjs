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
import { sampleAnimatedStyle } from '../../src/air-runtime/render-plan-anim-records.mjs';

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
// `air_style_value_error_code` mirrors the status returned by every
// status-returning value export, so faulting one endpoint never poisons the
// animation shorthand parse that runs on the same bound adapter.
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
function wrapExports(overrides = {}) {
  let lastErrorCode = 0;
  const out = { memory: realMemory };
  for (const key of Object.keys(realExports)) {
    if (key === 'memory' || key === 'air_style_value_error_code') continue;
    out[key] = (...args) => {
      const status = realExports[key](...args);
      if (mirrorsErrorSlot(key)) lastErrorCode = status >>> 0;
      return status;
    };
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (key === 'air_style_value_error_code') continue;
    out[key] = (...args) => {
      const status = value(...args);
      if (mirrorsErrorSlot(key)) lastErrorCode = status >>> 0;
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

test('M557 shadow parity: box-shadow and text-shadow canonical layers match the CSS spec', () => {
  const cases = [
    {
      prop: 'box-shadow',
      raw: '2px 4px 6px #ff0000',
      cc: { r: 0.2, g: 0.4, b: 0.6, a: 1 },
      expected: [{ x: 2, y: 4, blur: 6, spread: 0, color: [1, 0, 0, 1], inset: false }],
    },
    {
      prop: 'box-shadow',
      raw: '0 0 8px rgba(10, 20, 30, 0.5)',
      cc: { r: 0.2, g: 0.4, b: 0.6, a: 1 },
      expected: [{ x: 0, y: 0, blur: 8, spread: 0, color: [10 / 255, 20 / 255, 30 / 255, 0.5], inset: false }],
    },
    {
      prop: 'box-shadow',
      raw: 'inset 1px 2px 3px 4px rgba(255, 0, 0, 0.25)',
      cc: { r: 0.2, g: 0.4, b: 0.6, a: 1 },
      expected: [{ x: 1, y: 2, blur: 3, spread: 4, color: [1, 0, 0, 0.25], inset: true }],
    },
    {
      prop: 'box-shadow',
      raw: '1px 2px 3px red, -2px -4px 5px rgba(0, 0, 255, 0.5), inset 0 1px currentColor',
      cc: { r: 0.1, g: 0.2, b: 0.3, a: 0.8 },
      expected: [
        { x: 1, y: 2, blur: 3, spread: 0, color: [1, 0, 0, 1], inset: false },
        { x: -2, y: -4, blur: 5, spread: 0, color: [0, 0, 1, 0.5], inset: false },
        { x: 0, y: 1, blur: 0, spread: 0, color: [0.1, 0.2, 0.3, 0.8], inset: true },
      ],
    },
    {
      prop: 'box-shadow',
      raw: '0 1px 2px currentColor',
      cc: { r: 0.3, g: 0.6, b: 0.9, a: 0.75 },
      expected: [{ x: 0, y: 1, blur: 2, spread: 0, color: [0.3, 0.6, 0.9, 0.75], inset: false }],
    },
    {
      // No static color context: currentColor resolves to the initial `color` black.
      prop: 'box-shadow',
      raw: '0 0 4px currentColor',
      cc: null,
      expected: [{ x: 0, y: 0, blur: 4, spread: 0, color: [0, 0, 0, 1], inset: false }],
    },
    {
      prop: 'box-shadow',
      raw: '0 0 4px transparent',
      cc: { r: 0.1, g: 0.2, b: 0.3, a: 1 },
      expected: [{ x: 0, y: 0, blur: 4, spread: 0, color: [0, 0, 0, 0], inset: false }],
    },
    {
      prop: 'box-shadow',
      raw: '0 0 2px color-mix(in srgb, red 50%, blue 50%)',
      cc: { r: 0.1, g: 0.2, b: 0.3, a: 1 },
      expected: [{ x: 0, y: 0, blur: 2, spread: 0, color: [0.5, 0, 0.5, 1], inset: false }],
    },
    {
      prop: 'box-shadow',
      raw: 'none',
      cc: { r: 0.1, g: 0.2, b: 0.3, a: 1 },
      expected: [],
    },
    {
      // lengthCtx: parentFontSize 20, rootFontSize 10 -> 0.5em = 10px, 1rem = 10px.
      prop: 'box-shadow',
      raw: '0.5em 1rem 2px red',
      cc: { r: 0.1, g: 0.2, b: 0.3, a: 1 },
      expected: [{ x: 10, y: 10, blur: 2, spread: 0, color: [1, 0, 0, 1], inset: false }],
    },
    {
      prop: 'box-shadow',
      raw: 'not-a-shadow',
      cc: { r: 0.1, g: 0.2, b: 0.3, a: 1 },
      expected: null,
    },
    {
      // M684: CSS forbids percentage lengths in box-shadow.
      prop: 'box-shadow',
      raw: '10% 2px red',
      cc: { r: 0.1, g: 0.2, b: 0.3, a: 1 },
      expected: null,
    },
    {
      prop: 'box-shadow',
      raw: 'calc(10% + 2px) 2px red',
      cc: { r: 0.1, g: 0.2, b: 0.3, a: 1 },
      expected: null,
    },
    {
      // Percentages inside a color function are legal.
      prop: 'box-shadow',
      raw: '1px 2px rgb(100%, 0%, 50%)',
      cc: { r: 0.1, g: 0.2, b: 0.3, a: 1 },
      expected: [{ x: 1, y: 2, blur: 0, spread: 0, color: [1, 0, 0.5, 1], inset: false }],
    },
    {
      prop: 'text-shadow',
      raw: '1px 2px 3px rgba(10, 20, 30, 0.5)',
      cc: { r: 0.1, g: 0.2, b: 0.3, a: 1 },
      expected: [{ x: 1, y: 2, blur: 3, color: [10 / 255, 20 / 255, 30 / 255, 0.5] }],
    },
    {
      prop: 'text-shadow',
      raw: '0 0 4px currentColor, 2px 0 0 #00ff00',
      cc: { r: 0.4, g: 0.2, b: 0.1, a: 1 },
      expected: [
        { x: 0, y: 0, blur: 4, color: [0.4, 0.2, 0.1, 1] },
        { x: 2, y: 0, blur: 0, color: [0, 1, 0, 1] },
      ],
    },
    {
      // CSS text-shadow has no inset keyword.
      prop: 'text-shadow',
      raw: 'inset 1px 2px red',
      cc: { r: 0.1, g: 0.2, b: 0.3, a: 1 },
      expected: null,
    },
    {
      // CSS text-shadow has no spread length.
      prop: 'text-shadow',
      raw: '1px 2px 3px 4px red',
      cc: { r: 0.1, g: 0.2, b: 0.3, a: 1 },
      expected: null,
    },
  ];

  for (const { prop, raw, cc, expected } of cases) {
    const style = cc ? { color: [cc.r, cc.g, cc.b, cc.a] } : { color: null };
    const out = withProvider(realAdapter, () => sampleProperty(prop, raw, raw, style, 0));
    const key = prop === 'box-shadow' ? 'shadowRef' : 'textShadowRef';
    const actual = out && out[key] !== undefined ? out[key] : null;

    if (expected === null) {
      assert.equal(actual, null, `${prop} ${JSON.stringify(raw)} should be rejected (absent/null)`);
      continue;
    }
    assertDeepClose(actual, expected, `${prop} ${JSON.stringify(raw)}`, 1e-5);
  }

  assert.deepEqual(
    withProvider(realAdapter, () => sampleProperty('box-shadow', '2px 4px 6px #ff0000'))?.shadowRef?.[0]?.color,
    [1, 0, 0, 1],
  );
});

test('M557 color parity: >=50 string colors route through adapter.parseColor and match the CSS spec', () => {
  // Each expected RGBA is the CSS Color 4 value (channels normalized 0..1;
  // f32 kernel output compared within 1e-5). `currentColor` resolves against
  // the static style color [0.2, 0.4, 0.6, 0.8] passed to sampleProperty.
  // lab()/lch() pin the kernel's legacy D65-matrix Lab pipeline (see
  // srgb_from_lab in crates/audit-style-kernel/src/values.rs; documented
  // deviation from the CSS Color 4 D50 Bradford adaptation).
  const cases = [
    ['red', [1, 0, 0, 1]],
    ['blue', [0, 0, 1, 1]],
    ['green', [0, 128 / 255, 0, 1]],
    ['lime', [0, 1, 0, 1]],
    ['yellow', [1, 1, 0, 1]],
    ['cyan', [0, 1, 1, 1]],
    ['aqua', [0, 1, 1, 1]],
    ['magenta', [1, 0, 1, 1]],
    ['fuchsia', [1, 0, 1, 1]],
    ['black', [0, 0, 0, 1]],
    ['white', [1, 1, 1, 1]],
    ['gray', [128 / 255, 128 / 255, 128 / 255, 1]],
    ['silver', [192 / 255, 192 / 255, 192 / 255, 1]],
    ['maroon', [128 / 255, 0, 0, 1]],
    ['olive', [128 / 255, 128 / 255, 0, 1]],
    ['purple', [128 / 255, 0, 128 / 255, 1]],
    ['teal', [0, 128 / 255, 128 / 255, 1]],
    ['navy', [0, 0, 128 / 255, 1]],
    ['orange', [1, 165 / 255, 0, 1]],
    ['rebeccapurple', [102 / 255, 51 / 255, 153 / 255, 1]],
    ['currentColor', [0.2, 0.4, 0.6, 0.8]],
    ['transparent', [0, 0, 0, 0]],
    ['#f00', [1, 0, 0, 1]],
    ['#0f08', [0, 1, 0, 136 / 255]],
    ['#00ff00', [0, 1, 0, 1]],
    ['#11223344', [0x11 / 255, 0x22 / 255, 0x33 / 255, 0x44 / 255]],
    ['#aabbcc', [170 / 255, 187 / 255, 204 / 255, 1]],
    ['#aabbccdd', [170 / 255, 187 / 255, 204 / 255, 221 / 255]],
    ['rgb(255, 0, 0)', [1, 0, 0, 1]],
    ['rgba(10, 20, 30, 0.5)', [10 / 255, 20 / 255, 30 / 255, 0.5]],
    ['rgb(100%, 0%, 50%)', [1, 0, 0.5, 1]],
    ['rgb(255 0 0 / 25%)', [1, 0, 0, 0.25]],
    ['hsl(120, 50%, 50%)', [0.25, 0.75, 0.25, 1]],
    ['hsla(240, 100%, 50%, 0.5)', [0, 0, 1, 0.5]],
    ['hsl(0 100% 50% / 25%)', [1, 0, 0, 0.25]],
    ['hwb(120 20% 30%)', [0.2, 0.7, 0.2, 1]],
    ['lab(50% 20 30)', [0.64412582, 0.41115028, 0.26946926, 1]],
    ['lch(50% 40 30)', [0.70952432, 0.36664400, 0.34046801, 1]],
    ['oklab(0.5 0.1 0.05)', [0.59907516, 0.27628617, 0.25002611, 1]],
    ['oklch(0.6 0.1 120)', [0.47273464, 0.53685379, 0.25155514, 1]],
    ['color(srgb 1 0 0 / 0.5)', [1, 0, 0, 0.5]],
    ['color-mix(in srgb, red 50%, blue 50%)', [0.5, 0, 0.5, 1]],
    // Premultiplied mix: alpha = .25*.8 + .75*1 = .95;
    // r = (.25*.2*.8 + .75*0)/.95, g = (.25*.4*.8 + .75*1)/.95, b = (.25*.6*.8 + 0)/.95.
    ['color-mix(in srgb, currentColor 25%, #00ff00 75%)', [0.04 / 0.95, 0.83 / 0.95, 0.12 / 0.95, 0.95]],
    [' RED ', [1, 0, 0, 1]],
    ['Red', [1, 0, 0, 1]],
    ['blueviolet', [138 / 255, 43 / 255, 226 / 255, 1]],
    ['cadetblue', [95 / 255, 158 / 255, 160 / 255, 1]],
    ['chocolate', [210 / 255, 105 / 255, 30 / 255, 1]],
    ['coral', [1, 127 / 255, 80 / 255, 1]],
    ['crimson', [220 / 255, 20 / 255, 60 / 255, 1]],
    ['darkcyan', [0, 139 / 255, 139 / 255, 1]],
    ['darkgoldenrod', [184 / 255, 134 / 255, 11 / 255, 1]],
    ['darkgray', [169 / 255, 169 / 255, 169 / 255, 1]],
    ['darkgreen', [0, 100 / 255, 0, 1]],
    ['darkkhaki', [189 / 255, 183 / 255, 107 / 255, 1]],
    ['not-a-color', null],
    ['#zzz', null],
    ['rgb(1, 2', null],
    ['', null],
    ['   ', null],
    ['rgb()', null],
  ];
  assert.ok(cases.length >= 50, `expected >= 50 colors, got ${cases.length}`);

  for (const [raw, expected] of cases) {
    kernelCalls.color = 0;
    const out = withProvider(countingAdapter, () => sampleProperty('color', raw, raw, { color: [0.2, 0.4, 0.6, 0.8] }));
    if (expected === null) {
      assert.equal(out === null || out.color === undefined, true, `invalid color ${JSON.stringify(raw)} must omit color`);
    } else {
      assert.ok(out && Array.isArray(out.color), `valid color ${JSON.stringify(raw)} must produce color`);
      assertDeepClose(out.color, expected, `color ${JSON.stringify(raw)}`);
    }
    if (raw.trim() !== '') {
      assert.ok(kernelCalls.color > 0, `color ${JSON.stringify(raw)} must reach parse_color kernel (calls=${kernelCalls.color})`);
    }
  }
});

test('M557 length parity: >=50 string lengths route through adapter.parseLength and match the CSS spec', () => {
  // Expected px values under the sampleProperty length context:
  // parentFontSize 20 (em), rootFontSize 10 (rem), viewport 800x600
  // (vw/vh, % base = viewport width 800), ch fallback 0.5em = 10px; the
  // sampler clamps negative results to 0 and rejects unsupported units
  // (pt/deg/var/non-zero unitless/whitespace-separated) to null.
  const cases = [
    ['12px', 12],
    ['1.5em', 30],
    ['2rem', 20],
    ['50%', 400],
    ['2vw', 16],
    ['3vh', 18],
    ['calc(100% - 10px)', 790],
    ['0px', 0],
    ['-0px', 0],
    ['0', 0],
    ['0.5px', 0.5],
    ['1px', 1],
    ['2.5px', 2.5],
    ['10em', 200],
    ['0.75rem', 7.5],
    ['100%', 800],
    ['25%', 200],
    ['100vw', 800],
    ['50vh', 300],
    ['1ch', 10],
    ['3.25ch', 32.5],
    ['-5px', 0],
    ['10', null],
    ['1E2PX', 100],
    [' 12px ', 12],
    ['auto', null],
    ['none', null],
    ['calc(2em + 4px)', 44],
    ['calc(50% - 2vw)', 384],
    ['calc(1rem * 2)', 20],
    ['calc(10px + 20px)', 30],
    ['calc(2 * 3em)', 120],
    ['min(10px, 2em)', 10],
    ['max(5px, 1%)', 8],
    ['clamp(1px, 2vw, 20px)', 16],
    ['min(1px, 2px, 3px)', 1],
    ['clamp(10px, 5vw, 100px)', 40],
    ['max(10px)', 10],
    ['min(10px)', 10],
    ['calc(100%/3)', 800 / 3],
    ['calc((10px + 2px) * 2)', 24],
    ['1.0e2px', 100],
    ['1e3px', 1000],
    ['.5em', 10],
    ['+5px', 5],
    ['5e-1em', 10],
    ['0.0001px', 0.0001],
    ['1000000px', 1000000],
    ['0.0px', 0],
    ['0em', 0],
    ['0%', 0],
    ['0vw', 0],
    ['0vh', 0],
    ['0ch', 0],
    ['-0', 0],
    ['+0px', 0],
    ['garbage', null],
    ['12', null],
    ['12 px', null],
    ['10PX', 10],
    ['10deg', null],
    ['10pt', null],
    ['var(--x)', null],
    ['calc(100% - 10px', null],
  ];
  assert.ok(cases.length >= 50, `expected >= 50 lengths, got ${cases.length}`);

  for (const [raw, expected] of cases) {
    kernelCalls.length = 0;
    const out = withProvider(countingAdapter, () => sampleProperty('border-width', raw));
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
