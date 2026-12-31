/**
 * M511 PARSE-1d value core adapter tests.
 *
 * Self-contained (no cargo, never skipped): instantiates the committed
 * unified core `crates/audit-core/dist-v5/audit_core.wasm`
 * through `WebAssembly.instantiate` and exercises
 * `src/air-style/value-core-adapter.mjs`:
 *   1. binding validation (missing / partial exports, wrong ABI, bad memory);
 *   2. CSS-spec parity: parseLength / parseColor / parseFilterList against
 *      independent CSS-spec literals and CSS Color 4 sample-code math (no
 *      reference to the retired JS parser), plus the resolver-free
 *      `src/air-contracts/transform-parse.mjs` parseCssTransformList;
 *   3. memory safety (CJK/emoji, external + in-call memory.grow, copied JS
 *      results, never wasm views);
 *   4. fail-closed behaviour (null-on-invalid contract, typed errors for
 *      OOB / misalignment / limit / bad UTF-8 / malformed kernel output, no
 *      JS fallback).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  VALUE_CORE_ADAPTER_ABI_VERSION,
  VALUE_CORE_ADAPTER_ERROR,
  VALUE_CORE_ADAPTER_NAME,
  VALUE_CORE_FILTER_KIND,
  VALUE_CORE_FUNCTION_EXPORTS,
  VALUE_CORE_KERNEL_STATUS,
  VALUE_CORE_LENGTH_UNIT,
  VALUE_CORE_NO_TEXT,
  VALUE_CORE_REQUIRED_EXPORTS,
  VALUE_CORE_STRIDE,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  describeValueKernelStatus,
  getValueCoreAdapterProvider,
  isValueCoreAdapter,
  resolveValueCoreAdapter,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { parseCssTransformList } from '../../src/air-contracts/transform-parse.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
);
const wasmBytes = new Uint8Array(readFileSync(WASM_PATH));
const wasmModule = new WebAssembly.Module(wasmBytes);
const realExports = new WebAssembly.Instance(wasmModule, {}).exports;
const realMemory = realExports.memory;

const EPS = 1e-5;

function approxEqual(actual, expected, eps = EPS) {
  return typeof actual === 'number' && typeof expected === 'number'
    && Math.abs(actual - expected) <= eps * Math.max(1, Math.abs(expected));
}

function assertClose(actual, expected, label, eps = EPS) {
  assert.ok(
    approxEqual(actual, expected, eps),
    `${label}: expected ~${expected}, got ${actual} (diff ${Math.abs(actual - expected)})`,
  );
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
  assert.equal(caught.code, code);
  return caught;
}

/** Build a wrapped exports table so individual kernel exports can be simulated. */
function wrapExports(overrides = {}) {
  const out = { memory: realMemory };
  for (const key of Object.keys(realExports)) {
    if (key === 'memory') continue;
    out[key] = (...args) => realExports[key](...args);
  }
  for (const [key, value] of Object.entries(overrides)) out[key] = value;
  return out;
}

function freshAdapter(overrides) {
  const exports = overrides ? wrapExports(overrides) : realExports;
  const binding = overrides ? { exports, memory: realMemory } : { exports: realExports, memory: realMemory };
  return createValueCoreAdapter(binding);
}

// ---------------------------------------------------------------------------
// 0. Surface / constants
// ---------------------------------------------------------------------------

test('M511 value core adapter exports constants, frozen error map and 13 required wasm exports', () => {
  assert.equal(VALUE_CORE_ADAPTER_NAME, 'value-core-adapter');
  assert.equal(VALUE_CORE_ADAPTER_ABI_VERSION, 1);
  assert.equal(Object.isFrozen(VALUE_CORE_ADAPTER_ERROR), true);
  const expectedCodes = {
    INVALID_OPTIONS: 'VALUE_CORE_ADAPTER_INVALID_OPTIONS',
    MISSING_EXPORTS: 'VALUE_CORE_ADAPTER_MISSING_EXPORTS',
    ABI_MISMATCH: 'VALUE_CORE_ADAPTER_ABI_MISMATCH',
    MEMORY_INVALID: 'VALUE_CORE_ADAPTER_MEMORY_INVALID',
    INPUT_INVALID: 'VALUE_CORE_ADAPTER_INPUT_INVALID',
    STATUS_EMPTY: 'VALUE_CORE_ADAPTER_STATUS_EMPTY',
    INVALID_VALUE: 'VALUE_CORE_ADAPTER_INVALID_VALUE',
    LIMIT_EXCEEDED: 'VALUE_CORE_ADAPTER_LIMIT_EXCEEDED',
    BAD_UTF8: 'VALUE_CORE_ADAPTER_BAD_UTF8',
    OOB: 'VALUE_CORE_ADAPTER_OOB',
    MISALIGNED: 'VALUE_CORE_ADAPTER_MISALIGNED',
    KERNEL_FAILURE: 'VALUE_CORE_ADAPTER_KERNEL_FAILURE',
  };
  assert.deepEqual({ ...VALUE_CORE_ADAPTER_ERROR }, expectedCodes);
  assert.equal(VALUE_CORE_FUNCTION_EXPORTS.length, 11);
  assert.equal(VALUE_CORE_REQUIRED_EXPORTS.length, 13);
  assert.deepEqual(VALUE_CORE_STRIDE, { length: 16, color: 16, filter: 44, transform: 48 });
  assert.equal(VALUE_CORE_NO_TEXT, 0xffffffff);
  assert.deepEqual({ ...VALUE_CORE_LENGTH_UNIT }, {
    PX: 0, EM: 1, REM: 2, CH: 3, PERCENT: 4, VW: 5, VH: 6, AUTO: 7, NONE: 8, CALC: 9,
  });
  assert.deepEqual({ ...VALUE_CORE_FILTER_KIND }, {
    BLUR: 1, BRIGHTNESS: 2, CONTRAST: 3, GRAYSCALE: 4, INVERT: 5, OPACITY: 6,
    SATURATE: 7, SEPIA: 8, HUE_ROTATE: 9, URL: 10, DROP_SHADOW: 11,
  });
  for (const name of VALUE_CORE_REQUIRED_EXPORTS) {
    assert.equal(typeof realExports[name], 'function', `real wasm must export ${name}`);
  }
  assert.equal(realExports.air_style_value_abi_version() >>> 0, VALUE_CORE_ADAPTER_ABI_VERSION);
  assert.deepEqual(describeValueKernelStatus(VALUE_CORE_KERNEL_STATUS.OUT_OF_BOUNDS), {
    status: 11, name: 'OUT_OF_BOUNDS', errorCode: VALUE_CORE_ADAPTER_ERROR.OOB, ok: false,
  });
  assert.deepEqual(describeValueKernelStatus(0), {
    status: 0, name: 'OK', errorCode: null, ok: true,
  });
});

// ---------------------------------------------------------------------------
// 1. Binding validation
// ---------------------------------------------------------------------------

test('M511 binding validation: accepts real unified-core value exports+memory and raw exports', () => {
  const adapter = createValueCoreAdapter({ exports: realExports, memory: realMemory });
  assert.equal(isValueCoreAdapter(adapter), true);
  assert.equal(adapter.name, 'value-core-adapter');
  assert.equal(adapter.abiVersion, 1);
  assert.equal(adapter.exports, realExports);
  assert.equal(adapter.memory, realMemory);
  assert.equal(Object.isFrozen(adapter), true);
  assert.deepEqual(adapter.parseLength('12.5px'), { value: 12.5, unit: 'px' });
  assert.equal(createValueCoreAdapter(adapter), adapter, 'adapter instance is accepted as-is');

  const raw = createValueCoreAdapter(realExports);
  assert.equal(isValueCoreAdapter(raw), true);
  assert.deepEqual(raw.parseLength('2em'), { value: 2, unit: 'em' });
  assert.equal(raw.memory, realMemory);
});

test('M511 binding validation: rejects missing / partial exports with MISSING_EXPORTS', () => {
  const emptyExports = { memory: realMemory };
  const errEmpty = assertTypedError(
    () => createValueCoreAdapter({ exports: emptyExports, memory: realMemory }),
    VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
  );
  assert.equal(errEmpty.missing.length, VALUE_CORE_REQUIRED_EXPORTS.length);

  for (const drop of ['air_style_value_parse_length', 'air_style_value_result_ptr', 'air_style_input_ensure']) {
    const partial = { memory: realMemory };
    for (const key of Object.keys(realExports)) {
      if (key === 'memory' || key === drop) continue;
      partial[key] = (...args) => realExports[key](...args);
    }
    const err = assertTypedError(
      () => createValueCoreAdapter({ exports: partial, memory: realMemory }),
      VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    );
    assert.deepEqual([...err.missing], [drop]);
    assert.equal(err.exportName, drop);
  }

  // Non-callable export values count as missing.
  const nonCallable = wrapExports({ air_style_value_parse_transform: 42 });
  assertTypedError(
    () => createValueCoreAdapter({ exports: nonCallable, memory: realMemory }),
    VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
  );

  // Throwing export getter fails closed as MISSING_EXPORTS.
  const hostile = { memory: realMemory };
  for (const key of Object.keys(realExports)) {
    if (key === 'memory') continue;
    Object.defineProperty(hostile, key, {
      enumerable: true,
      get() { throw new Error('boom'); },
    });
  }
  assertTypedError(
    () => createValueCoreAdapter({ exports: hostile, memory: realMemory }),
    VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
  );
});

test('M511 binding validation: rejects wrong ABI version and throwing probe with ABI_MISMATCH', () => {
  const wrongAbi = wrapExports({ air_style_value_abi_version: () => 2 });
  const err = assertTypedError(
    () => createValueCoreAdapter({ exports: wrongAbi, memory: realMemory }),
    VALUE_CORE_ADAPTER_ERROR.ABI_MISMATCH,
  );
  assert.equal(err.expected, 1);
  assert.equal(err.actual, 2);

  const zeroAbi = wrapExports({ air_style_value_abi_version: () => 0 });
  assertTypedError(
    () => createValueCoreAdapter({ exports: zeroAbi, memory: realMemory }),
    VALUE_CORE_ADAPTER_ERROR.ABI_MISMATCH,
  );

  const throwingProbe = wrapExports({
    air_style_value_abi_version: () => { throw new Error('probe failed'); },
  });
  const probeErr = assertTypedError(
    () => createValueCoreAdapter({ exports: throwingProbe, memory: realMemory }),
    VALUE_CORE_ADAPTER_ERROR.ABI_MISMATCH,
  );
  assert.ok(probeErr.cause instanceof Error);
});

test('M511 binding validation: rejects invalid memory / binding with MEMORY_INVALID / INVALID_OPTIONS', () => {
  assertTypedError(
    () => createValueCoreAdapter(null),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
  );
  assertTypedError(
    () => createValueCoreAdapter('not-a-binding'),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
  );
  assertTypedError(
    () => createValueCoreAdapter({ exports: 'nope', memory: realMemory }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
  );

  const noMemory = wrapExports();
  delete noMemory.memory;
  assertTypedError(
    () => createValueCoreAdapter({ exports: noMemory }),
    VALUE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
  );
  assertTypedError(
    () => createValueCoreAdapter({ exports: realExports, memory: {} }),
    VALUE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
  );
  assertTypedError(
    () => createValueCoreAdapter({ exports: realExports, memory: { buffer: null } }),
    VALUE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
  );
  assertTypedError(
    () => createValueCoreAdapter({ exports: realExports, memory: new ArrayBuffer(8) }),
    VALUE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
  );
  assertTypedError(
    () => createValueCoreAdapter({
      exports: wrapExports(),
      memory: { buffer: new ArrayBuffer(8) },
    }),
    VALUE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
    );
  // binding.memory disagreeing with exports.memory fails closed.
  const otherMemory = new WebAssembly.Memory({ initial: 1 });
  assertTypedError(
    () => createValueCoreAdapter({ exports: wrapExports(), memory: otherMemory }),
    VALUE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
  );
});

// ---------------------------------------------------------------------------
// 2. CSS-spec parity (independent literals; no retired JS parser oracle)
// ---------------------------------------------------------------------------

// CSS Values 4 <length> grammar: number + unit (px/em/rem/ch/%/vw/vh, case-
// insensitive, exponent numbers allowed), unitless 0 is 0px, `auto`/`none`
// are keywords, math functions (calc/min/max/clamp) stay symbolic `calc`.
// Values below are hand-derived CSS literals; numeric comparison is f32-exact
// because kernel length records carry f32 values.
const LENGTH_SPEC_CASES = [
  ['12.5px', { value: 12.5, unit: 'px' }],
  ['0', { value: 0, unit: 'px' }],
  ['0px', { value: 0, unit: 'px' }],
  ['-4px', { value: -4, unit: 'px' }],
  ['+5px', { value: 5, unit: 'px' }],
  ['2em', { value: 2, unit: 'em' }],
  ['1.5rem', { value: 1.5, unit: 'rem' }],
  ['3ch', { value: 3, unit: 'ch' }],
  ['50%', { value: 50, unit: '%' }],
  ['10vw', { value: 10, unit: 'vw' }],
  ['20vh', { value: 20, unit: 'vh' }],
  ['auto', { value: 0, unit: 'auto' }],
  ['none', { value: 0, unit: 'none' }],
  ['AUTO', { value: 0, unit: 'auto' }],
  ['None', { value: 0, unit: 'none' }],
  ['12.5PX', { value: 12.5, unit: 'px' }],
  ['2EM', { value: 2, unit: 'em' }],
  ['1.5REM', { value: 1.5, unit: 'rem' }],
  ['.5em', { value: 0.5, unit: 'em' }],
  ['1e2px', { value: 100, unit: 'px' }],
  ['1.5e-1rem', { value: 0.15, unit: 'rem' }],
  ['12px ', { value: 12, unit: 'px' }],
  ['  8px', { value: 8, unit: 'px' }],
  ['12%', { value: 12, unit: '%' }],
  ['1ch', { value: 1, unit: 'ch' }],
  ['-0', { value: 0, unit: 'px' }],
  ['-0px', { value: 0, unit: 'px' }],
  ['5.px', { value: 5, unit: 'px' }],
  ['0em', { value: 0, unit: 'em' }],
  ['0rem', { value: 0, unit: 'rem' }],
  ['0%', { value: 0, unit: '%' }],
  ['0vw', { value: 0, unit: 'vw' }],
  ['0vh', { value: 0, unit: 'vh' }],
  ['calc(100% - 10px)', { value: 0, unit: 'calc', expression: 'calc(100% - 10px)' }],
  ['calc(1px + 2px)', { value: 0, unit: 'calc', expression: 'calc(1px + 2px)' }],
  ['calc(calc(1px + 2px) * 3)', { value: 0, unit: 'calc', expression: 'calc(calc(1px + 2px) * 3)' }],
  ['min(10px, 20px)', { value: 0, unit: 'calc', expression: 'min(10px, 20px)' }],
  ['max(10px, 20px)', { value: 0, unit: 'calc', expression: 'max(10px, 20px)' }],
  ['clamp(1px, 2px, 3px)', { value: 0, unit: 'calc', expression: 'clamp(1px, 2px, 3px)' }],
  ['calc(100% - env(safe-area-inset-top))', { value: 0, unit: 'calc', expression: 'calc(100% - env(safe-area-inset-top))' }],
  ['calc(10px - 5px)', { value: 0, unit: 'calc', expression: 'calc(10px - 5px)' }],
  ['calc(10px * 2)', { value: 0, unit: 'calc', expression: 'calc(10px * 2)' }],
  ['calc(10px / 2)', { value: 0, unit: 'calc', expression: 'calc(10px / 2)' }],
  ['calc(2 * 3px)', { value: 0, unit: 'calc', expression: 'calc(2 * 3px)' }],
  ['calc(1px + 2em)', { value: 0, unit: 'calc', expression: 'calc(1px + 2em)' }],
  ['calc(10px + 5)', { value: 0, unit: 'calc', expression: 'calc(10px + 5)' }],
  ['calc(10px-5px)', { value: 0, unit: 'calc', expression: 'calc(10px-5px)' }],
  ['calc( 10px + 5px )', { value: 0, unit: 'calc', expression: 'calc( 10px + 5px )' }],
  ['MIN(1px, 2px)', { value: 0, unit: 'calc', expression: 'MIN(1px, 2px)' }],
  ['CALC(1px + 2px)', { value: 0, unit: 'calc', expression: 'CALC(1px + 2px)' }],
  ['100px', { value: 100, unit: 'px' }],
  ['0.5px', { value: 0.5, unit: 'px' }],
  ['9999px', { value: 9999, unit: 'px' }],
  ['-12.25em', { value: -12.25, unit: 'em' }],
  ['33.333%', { value: 33.333, unit: '%' }],
  ['7.5vh', { value: 7.5, unit: 'vh' }],
  ['100vw', { value: 100, unit: 'vw' }],
  ['0.25rem', { value: 0.25, unit: 'rem' }],
  ['calc(', { value: 0, unit: 'calc', expression: 'calc(' }],
  ['calc()', { value: 0, unit: 'calc', expression: 'calc()' }],
  ['min()', { value: 0, unit: 'calc', expression: 'min()' }],
];

const LENGTH_INVALID_CASES = [
  'garbage', '12', '12foo', 'var(--x)', '10vmin', '10dvh', '5.', 'env(safe-area-inset-top)',
  '', '   ', '--', 'px', '%', '1e999px', 'infinitypx',
];

test('M511 parseLength spec: >=40 CSS length cases match hand-derived literals', () => {
  const adapter = freshAdapter();
  let supported = 0;
  for (const [input, expected] of LENGTH_SPEC_CASES) {
    const actual = adapter.parseLength(input);
    assert.ok(actual !== null, `kernel should parse ${JSON.stringify(input)}`);
    supported += 1;
    assert.equal(actual.unit, expected.unit, `parseLength unit for ${JSON.stringify(input)}`);
    assert.deepEqual(Object.keys(actual), Object.keys(expected), `key set for ${JSON.stringify(input)}`);
    assert.equal(Object.getPrototypeOf(actual), Object.prototype);
    if (expected.unit === 'calc') {
      assert.equal(actual.expression, expected.expression);
      assert.equal(actual.value, 0);
    } else {
      // The kernel canonicalizes -0 to +0 in its f32 records.
      const expectedValue = Math.fround(expected.value) === 0 ? 0 : Math.fround(expected.value);
      assert.equal(actual.value, expectedValue, `f32 value for ${JSON.stringify(input)}`);
    }
  }
  assert.ok(supported >= 40, `expected >=40 supported length cases, got ${supported}`);
});

test('M511 parseLength invalid/garbage: kernel null contract (no throws, no fallback)', () => {
  const adapter = freshAdapter();
  let nullCount = 0;
  for (const input of LENGTH_INVALID_CASES) {
    let actual;
    assert.doesNotThrow(() => { actual = adapter.parseLength(input); });
    assert.equal(actual, null, `adapter must return null for ${JSON.stringify(input)}`);
    nullCount += 1;
  }
  assert.ok(nullCount >= 15);
  // Whitespace-only is kernel status 1 (empty) -> null by default, typed with strict.
  const err = assertTypedError(
    () => adapter.parseLength('   ', { strict: true }),
    VALUE_CORE_ADAPTER_ERROR.STATUS_EMPTY,
  );
  assert.equal(err.status, 1);
  const invalidErr = assertTypedError(
    () => adapter.parseLength('garbage', { strict: true }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE,
  );
  assert.equal(invalidErr.status, 2);
});

const CURRENT_COLOR = { r: 0.25, g: 0.5, b: 0.75, a: 1 };

// Independent CSS Color 4 / CSS Color 5 expected RGBA values (r, g, b, a).
// Derivation: hex / rgb() / hsl() / hwb() / named colours are literal CSS
// definitions; lab()/lch()/oklab()/oklch()/color(display-p3)/color-mix() come
// from the CSS Color 4 sample-code conversion matrices (same reference math as
// color-mix-spaces.test.mjs), never from any parser under test. Kernel channels
// are f32, so comparisons use assertClose (1e-5 relative) and f32 exactness.
const COLOR_SPEC_CASES = [
  ['#ff0000', [1, 0, 0, 1]],
  ['#f00', [1, 0, 0, 1]],
  ['#f008', [1, 0, 0, 0.533333333]],
  ['#ff000080', [1, 0, 0, 128 / 255]],
  ['#12345678', [0.070588235, 0.203921569, 0.337254902, 0.470588235]],
  ['#abc', [0.666666667, 0.733333333, 0.8, 1]],
  ['#abcd', [0.666666667, 0.733333333, 0.8, 0.866666667]],
  ['#000', [0, 0, 0, 1]],
  ['#fff', [1, 1, 1, 1]],
  ['#FFFFFF', [1, 1, 1, 1]],
  ['#00000000', [0, 0, 0, 0]],
  ['#00ff0080', [0, 1, 0, 128 / 255]],
  ['rgb(255, 0, 0)', [1, 0, 0, 1]],
  ['rgba(255, 0, 0, 0.5)', [1, 0, 0, 0.5]],
  ['rgb(255 0 0 / 50%)', [1, 0, 0, 0.5]],
  ['rgb(100%, 0%, 0%)', [1, 0, 0, 1]],
  ['rgba(10, 20, 30, 1)', [0.039215686, 0.078431373, 0.117647059, 1]],
  ['rgb(300, -10, 0)', [1, 0, 0, 1]],
  ['rgb(255 0 0 / 200%)', [1, 0, 0, 1]],
  ['rgb(0 128 255)', [0, 128 / 255, 1, 1]],
  ['hsl(120, 100%, 50%)', [0, 1, 0, 1]],
  ['hsla(240, 100%, 50%, 0.25)', [0, 0, 1, 0.25]],
  ['hsl(120deg 100% 50% / 0.5)', [0, 1, 0, 0.5]],
  ['hsl(0, 0%, 50%)', [0.5, 0.5, 0.5, 1]],
  ['hsl(360, 100%, 50%)', [1, 0, 0, 1]],
  ['hsl(0.5turn 100% 50%)', [0, 1, 1, 1]],
  ['hwb(0 0% 0%)', [1, 0, 0, 1]],
  ['hwb(120 20% 30%)', [0.2, 0.7, 0.2, 1]],
  ['lab(50% 40 59.5)', [0.766016614, 0.340029475, 0, 1]],
  ['lab(50 40 59.5 / 0.5)', [0.766016614, 0.340029475, 0, 0.5]],
  ['lch(50% 70 40)', [0.825030626, 0.277346117, 0.174209436, 1]],
  ['lch(50% 70 40 / 0.5)', [0.825030626, 0.277346117, 0.174209436, 0.5]],
  ['oklab(0.5 0.1 0.1)', [0.633224387, 0.257141289, 0.011756229, 1]],
  ['oklab(0.5 0.1 0.1 / 0.5)', [0.633224387, 0.257141289, 0.011756229, 0.5]],
  ['oklch(0.6 0.15 30)', [0.79204356, 0.340794043, 0.278865011, 1]],
  ['oklch(0.6 0.15 30 / 0.5)', [0.79204356, 0.340794043, 0.278865011, 0.5]],
  ['color(srgb 1 0 0)', [1, 0, 0, 1]],
  ['color(srgb 0.5 0.5 0.5 / 0.5)', [0.5, 0.5, 0.5, 0.5]],
  ['color(srgb-linear 1 0 0)', [1, 0, 0, 1]],
  ['color(display-p3 1 0 0)', [1, 0, 0, 1]],
  ['color-mix(in srgb, red 50%, blue 50%)', [0.5, 0, 0.5, 1]],
  ['color-mix(in srgb-linear, red, blue)', [0.735356983, 0, 0.735356983, 1]],
  ['color-mix(in oklab, red 30%, yellow)', [1, 0.780798329, 0.00095595919, 1]],
  ['color-mix(in oklch, red, blue)', [0.729906552, 0, 0.76008288, 1]],
  ['color-mix(in hsl, red, blue)', [1, 0, 1, 1]],
  ['color-mix(in hwb, red, blue)', [1, 0, 1, 1]],
  ['color-mix(in lab, red, blue)', [0.790241534, 0, 0.535275909, 1]],
  ['color-mix(in lch, red, blue)', [0.982282155, 0, 0.503423553, 1]],
  ['color-mix(in srgb, red 30%, blue 30%)', [0.5, 0, 0.5, 0.6]],
  ['red', [1, 0, 0, 1]],
  ['transparent', [0, 0, 0, 0]],
  ['rebeccapurple', [0.4, 0.2, 0.6, 1]],
  ['tomato', [1, 0.388235294, 0.278431373, 1]],
  ['steelblue', [0.274509804, 0.509803922, 0.705882353, 1]],
  ['CURRENTCOLOR', [0.25, 0.5, 0.75, 1]],
  ['currentColor', [0.25, 0.5, 0.75, 1]],
  ['RED', [1, 0, 0, 1]],
  ['  red  ', [1, 0, 0, 1]],
];

const COLOR_INVALID_CASES = ['garbage', '', '   ', '#ff00f', '#gggggg', 'rgb(1, 2)', 'rgb(none 0 0)',
  'rgb(255 0 0 / none)', 'notacolor', 'color(display-p3)', 'hsl(10, 20)'];

test('M511 parseColor spec: >=30 CSS color cases match hand-derived literals within f32 tolerance', () => {
  const adapter = freshAdapter();
  let compared = 0;
  for (const [input, [r, g, b, a]] of COLOR_SPEC_CASES) {
    const actual = adapter.parseColor(input, { currentColor: CURRENT_COLOR });
    assert.ok(actual !== null, `adapter should parse ${JSON.stringify(input)}`);
    assert.deepEqual(Object.keys(actual), ['r', 'g', 'b', 'a'], `color shape for ${JSON.stringify(input)}`);
    assert.equal(Object.getPrototypeOf(actual), Object.prototype);
    assertClose(actual.r, r, `${JSON.stringify(input)}.r`);
    assertClose(actual.g, g, `${JSON.stringify(input)}.g`);
    assertClose(actual.b, b, `${JSON.stringify(input)}.b`);
    assertClose(actual.a, a, `${JSON.stringify(input)}.a`);
    // Kernel channels are f32: exact f32 rounding of the spec literal must match.
    assert.equal(actual.r, Math.fround(r), `${JSON.stringify(input)}.r f32`);
    assert.equal(actual.g, Math.fround(g), `${JSON.stringify(input)}.g f32`);
    assert.equal(actual.b, Math.fround(b), `${JSON.stringify(input)}.b f32`);
    assert.equal(actual.a, Math.fround(a), `${JSON.stringify(input)}.a f32`);
    compared += 1;
  }
  assert.ok(compared >= 30, `expected >=30 color cases, got ${compared}`);
});

test('M511 parseColor currentColor options: object, string and absent current colour', () => {
  const adapter = freshAdapter();
  assert.deepEqual(adapter.parseColor('currentcolor', { currentColor: CURRENT_COLOR }), {
    r: 0.25, g: 0.5, b: 0.75, a: 1,
  });
  // A CSS string as currentColor resolves through the kernel parser.
  assert.deepEqual(adapter.parseColor('currentcolor', { currentColor: 'rgb(0, 128, 255)' }), {
    r: 0, g: Math.fround(128 / 255), b: 1, a: 1,
  });
  assert.equal(adapter.parseColor('currentcolor'), null);
  assert.equal(adapter.parseColor('currentcolor', { currentColor: null }), null);
  // A non-currentcolor value still parses when the current colour is absent.
  assert.deepEqual(adapter.parseColor('red', { currentColor: null }), { r: 1, g: 0, b: 0, a: 1 });
  // Invalid option shapes fail closed with typed errors.
  assertTypedError(
    () => adapter.parseColor('red', { currentColor: { r: 'x', g: 0, b: 0, a: 1 } }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
  );
  assertTypedError(
    () => adapter.parseColor('red', 'not-options'),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
  );
  assertTypedError(
    () => adapter.parseColor(123),
    VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
  );
  assertTypedError(
    () => adapter.parseColor('red', { strict: 'yes' }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
  );
  // Strict mode turns invalid/empty status into typed errors.
  assertTypedError(
    () => adapter.parseColor('garbage', { strict: true }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE,
  );
  assertTypedError(
    () => adapter.parseColor('', { strict: true }),
    VALUE_CORE_ADAPTER_ERROR.STATUS_EMPTY,
  );
});

test('M511 parseColor invalid/garbage: kernel null contract (no throws, no fallback)', () => {
  const adapter = freshAdapter();
  for (const input of COLOR_INVALID_CASES) {
    let actual;
    assert.doesNotThrow(() => { actual = adapter.parseColor(input, { currentColor: CURRENT_COLOR }); });
    assert.equal(actual, null, `adapter must return null for ${JSON.stringify(input)}`);
  }
});

const FILTER_LEN_CTX = {
  parentFontSize: 16,
  rootFontSize: 16,
  viewport: { width: 1000, height: 800 },
};

// Independent CSS Filter Effects 1 / CSS Color 4 expected filter chains.
// Values are spec literals: blur/opacity/sepia/invert/saturate/brightness/
// contrast clamp to their valid ranges, hue-rotate converts angles to degrees
// (1rad = 180/pi), `blur()`/`brightness()`/`grayscale()`/`sepia()` default to
// their identity argument, drop-shadow defaults blur 0 and colour currentColor,
// and `none` is the empty chain. `blur(2ch)` resolves through the 0.5em ch
// fallback (2 * 0.5 * 16 = 16).
const FILTER_SPEC_CASES = [
  ['blur(4px)', [{ type: 'blur', value: 4 }]],
  ['blur()', [{ type: 'blur', value: 0 }]],
  ['blur(2px) brightness(120%)', [{ type: 'blur', value: 2 }, { type: 'brightness', value: 1.2 }]],
  ['brightness(0.5)', [{ type: 'brightness', value: 0.5 }]],
  ['brightness()', [{ type: 'brightness', value: 1 }]],
  ['contrast(150%)', [{ type: 'contrast', value: 1.5 }]],
  ['contrast(2)', [{ type: 'contrast', value: 2 }]],
  ['grayscale(50%)', [{ type: 'grayscale', value: 0.5 }]],
  ['grayscale(2)', [{ type: 'grayscale', value: 1 }]],
  ['grayscale()', [{ type: 'grayscale', value: 1 }]],
  ['hue-rotate(90deg)', [{ type: 'hue-rotate', value: 90 }]],
  ['hue-rotate(0.5turn)', [{ type: 'hue-rotate', value: 180 }]],
  ['hue-rotate(100grad)', [{ type: 'hue-rotate', value: 90 }]],
  ['hue-rotate(1.5rad)', [{ type: 'hue-rotate', value: 85.94366927 }]],
  ['invert(0.25)', [{ type: 'invert', value: 0.25 }]],
  ['opacity(0.5)', [{ type: 'opacity', value: 0.5 }]],
  ['opacity(50%)', [{ type: 'opacity', value: 0.5 }]],
  ['opacity(2)', [{ type: 'opacity', value: 1 }]],
  ['saturate(200%)', [{ type: 'saturate', value: 2 }]],
  ['sepia(1)', [{ type: 'sepia', value: 1 }]],
  ['sepia()', [{ type: 'sepia', value: 1 }]],
  ['url(icon.svg)', [{ type: 'url', url: 'icon.svg' }]],
  ['url("a b.svg")', [{ type: 'url', url: 'a b.svg' }]],
  ["url('q.png')", [{ type: 'url', url: 'q.png' }]],
  ['url(图标.svg)', [{ type: 'url', url: '图标.svg' }]],
  ['url("图🎨.svg")', [{ type: 'url', url: '图🎨.svg' }]],
  ['drop-shadow(2px 3px 4px rgba(0, 0, 0, 0.5))', [{
    type: 'drop-shadow', offsetX: 2, offsetY: 3, blur: 4, color: [0, 0, 0, 0.5],
  }]],
  ['drop-shadow(2px 3px red)', [{
    type: 'drop-shadow', offsetX: 2, offsetY: 3, blur: 0, color: [1, 0, 0, 1],
  }]],
  ['drop-shadow(2px 3px)', [{
    type: 'drop-shadow', offsetX: 2, offsetY: 3, blur: 0, color: [0, 0, 0, 1],
  }]],
  ['drop-shadow(2px 3px 4px currentColor)', [{
    type: 'drop-shadow', offsetX: 2, offsetY: 3, blur: 4, color: [0, 0, 0, 1],
  }]],
  ['drop-shadow(1px 1px color-mix(in srgb, red, blue))', [{
    type: 'drop-shadow', offsetX: 1, offsetY: 1, blur: 0, color: [0.5, 0, 0.5, 1],
  }]],
  ['blur(2px) brightness(120%) sepia(0.5)', [
    { type: 'blur', value: 2 }, { type: 'brightness', value: 1.2 }, { type: 'sepia', value: 0.5 },
  ]],
  ['blur(2px) drop-shadow(1px 1px) url(x.svg)', [
    { type: 'blur', value: 2 },
    { type: 'drop-shadow', offsetX: 1, offsetY: 1, blur: 0, color: [0, 0, 0, 1] },
    { type: 'url', url: 'x.svg' },
  ]],
  ['opacity(0.5) opacity(0.25)', [{ type: 'opacity', value: 0.5 }, { type: 'opacity', value: 0.25 }]],
  ['brightness(calc(1 + 0.5))', [{ type: 'brightness', value: 1.5 }]],
  ['blur(calc(2px + 1px))', [{ type: 'blur', value: 3 }]],
  ['blur(calc(100vw))', [{ type: 'blur', value: 1000 }]],
  ['blur(1em)', [{ type: 'blur', value: 16 }]],
  ['blur(1rem)', [{ type: 'blur', value: 16 }]],
  ['blur(2ch)', [{ type: 'blur', value: 16 }]],
  ['none', []],
];

const FILTER_INVALID_CASES = [
  '', '   ', 'blur(-1px)', 'opacity(-1)', 'brightness(-1)', 'blur(50%)',
  'not-a-filter(1px)', 'brightness(120%', 'drop-shadow(1px 1px 1px 1px 1px)',
  'drop-shadow(inset 1px 1px)', 'hue-rotate(90)', 'url()',
];

function compareFilterStep(actual, expected, label) {
  assert.equal(Object.getPrototypeOf(actual), Object.prototype, `${label} plain object`);
  assert.equal(actual.type, expected.type, `${label}.type`);
  if (expected.type === 'url') {
    assert.deepEqual(Object.keys(actual), ['type', 'url'], `${label} url keys`);
    assert.equal(actual.url, expected.url, `${label}.url`);
    return;
  }
  if (expected.type === 'drop-shadow') {
    assert.deepEqual(Object.keys(actual), ['type', 'offsetX', 'offsetY', 'blur', 'color'], `${label} drop-shadow keys`);
    assertClose(actual.offsetX, expected.offsetX, `${label}.offsetX`);
    assertClose(actual.offsetY, expected.offsetY, `${label}.offsetY`);
    assertClose(actual.blur, expected.blur, `${label}.blur`);
    assert.deepEqual(Object.keys(actual.color), ['r', 'g', 'b', 'a']);
    assertClose(actual.color.r, expected.color[0], `${label}.color.r`);
    assertClose(actual.color.g, expected.color[1], `${label}.color.g`);
    assertClose(actual.color.b, expected.color[2], `${label}.color.b`);
    assertClose(actual.color.a, expected.color[3], `${label}.color.a`);
    return;
  }
  assert.deepEqual(Object.keys(actual), ['type', 'value'], `${label} keys`);
  assertClose(actual.value, expected.value, `${label}.value`);
}

test('M511 parseFilterList spec: >=15 CSS filter cases match hand-derived literals', () => {
  const adapter = freshAdapter();
  let compared = 0;
  for (const [input, expectedSteps] of FILTER_SPEC_CASES) {
    const opts = { currentColor: { r: 0, g: 0, b: 0, a: 1 }, lengthCtx: FILTER_LEN_CTX };
    const actual = adapter.parseFilterList(input, opts);
    assert.ok(Array.isArray(actual), `adapter must return an array for ${JSON.stringify(input)}`);
    assert.equal(actual.length, expectedSteps.length, `step count for ${JSON.stringify(input)}`);
    for (let i = 0; i < expectedSteps.length; i += 1) {
      compareFilterStep(actual[i], expectedSteps[i], `${JSON.stringify(input)}[${i}]`);
    }
    compared += 1;
  }
  assert.ok(compared >= 15, `expected >=15 filter cases, got ${compared}`);
  // `none` yields an empty array (not null).
  assert.deepEqual(adapter.parseFilterList('none'), []);
});

test('M511 parseFilterList: url string pool, currentColor and lengthCtx options', () => {
  const adapter = freshAdapter();
  const url = adapter.parseFilterList('url("图🎨.svg")');
  assert.deepEqual(url, [{ type: 'url', url: '图🎨.svg' }]);
  assert.equal(typeof url[0].url, 'string');
  assert.equal(url[0].url, '图🎨.svg');

  const shadow = adapter.parseFilterList('drop-shadow(1px 1px currentColor)', {
    currentColor: { r: 0.2, g: 0.4, b: 0.6, a: 0.8 },
  });
  assertClose(shadow[0].color.r, 0.2, 'shadow currentColor r');
  assertClose(shadow[0].color.g, 0.4, 'shadow currentColor g');
  assertClose(shadow[0].color.b, 0.6, 'shadow currentColor b');
  assertClose(shadow[0].color.a, 0.8, 'shadow currentColor a');

  // 2em @ parent 20px = 40, 2rem @ root 32px = 64, 2ch @ 0.5em of 20px = 20.
  const sized = adapter.parseFilterList('blur(2em) blur(2rem) blur(2ch)', {
    lengthCtx: { parentFontSize: 20, rootFontSize: 32 },
  });
  assert.deepEqual(sized.map((s) => s.value), [40, 64, 20]);

  const vw = adapter.parseFilterList('blur(calc(100vw))', { lengthCtx: FILTER_LEN_CTX });
  assert.equal(vw[0].value, 1000);
  // Without a usable viewport the kernel fails closed on viewport-dependent calc().
  assert.equal(adapter.parseFilterList('blur(calc(100vw))'), null);
  assert.equal(adapter.parseFilterList('blur(calc(100vw))', { lengthCtx: { viewport: { width: -1, height: 0 } } }), null);

  // Literal vw/vh filter lengths resolve against a usable viewport (M530)
  // and fail closed without one; percent filter lengths stay rejected.
  const literalVw = adapter.parseFilterList('blur(1vw)', { lengthCtx: FILTER_LEN_CTX });
  assert.deepEqual(literalVw, [{ type: 'blur', value: 10 }]);
  assert.equal(adapter.parseFilterList('blur(1vw)'), null);
  assert.equal(adapter.parseFilterList('blur(1vw)', { lengthCtx: {} }), null);
  assert.equal(adapter.parseFilterList('blur(1vw)', { lengthCtx: { viewport: { width: -1, height: 0 } } }), null);
  assert.equal(adapter.parseFilterList('blur(10%)', { lengthCtx: FILTER_LEN_CTX }), null);

  assertTypedError(
    () => adapter.parseFilterList('blur(2px)', { currentColor: 'red' }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
  );
  assertTypedError(
    () => adapter.parseFilterList('blur(2px)', { lengthCtx: 5 }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
  );
  assertTypedError(
    () => adapter.parseFilterList(123),
    VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
  );
});

test('M511 parseFilterList invalid/garbage: kernel null contract (no throws, no fallback)', () => {
  const adapter = freshAdapter();
  for (const input of FILTER_INVALID_CASES) {
    const opts = { currentColor: { r: 0, g: 0, b: 0, a: 1 }, lengthCtx: FILTER_LEN_CTX };
    let actual;
    assert.doesNotThrow(() => { actual = adapter.parseFilterList(input, opts); });
    assert.equal(actual, null, `adapter must return null for ${JSON.stringify(input)}`);
  }
  assertTypedError(
    () => adapter.parseFilterList('not-a-filter(1px)', { strict: true }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE,
  );
  assertTypedError(
    () => adapter.parseFilterList('   ', { strict: true }),
    VALUE_CORE_ADAPTER_ERROR.STATUS_EMPTY,
  );
});

const TRANSFORM_CASES = [
  'translate(10px, 20px)',
  'translate(10px)',
  'translateX(5px)',
  'translateY(5px)',
  'translate(50%, 10%)',
  'translate(50%)',
  'translateX(25%)',
  'translateY(-10%)',
  'translate3d(10px, 20px, 30px)',
  'translate3d(50%, 10%, 0px)',
  'translateZ(5px)',
  'scale(2)',
  'scale(2, 3)',
  'scaleX(2)',
  'scaleY(3)',
  'scale(50%)',
  'scale3d(2, 3, 4)',
  'scaleZ(2)',
  'rotate(45deg)',
  'rotate(0.5turn)',
  'rotate(100grad)',
  'rotate(1.5rad)',
  'rotateZ(90deg)',
  'rotateX(360deg)',
  'rotateY(0deg)',
  'rotate3d(0, 0, 1, 45deg)',
  'rotate3d(1, 1, 0, 0deg)',
  'skew(10deg)',
  'skew(10deg, 20deg)',
  'skewX(15deg)',
  'skewY(-5deg)',
  'matrix(1, 0, 0, 1, 10, 20)',
  'matrix(2, 0, 0, 2, 0, 0)',
  'matrix3d(1,0,0,0, 0,1,0,0, 0,0,1,0, 10,20,0,1)',
  'translate(10px, 20px) scale(2)',
  'scale(2) translate(50%, 10%)',
  'rotate(90deg) translate(10px, 0px)',
  'translate(1em, 2rem)',
  'translate(10vw, 10vh)',
  'scale(calc(1 + 1))',
  'translate(calc(10px + 5%), 0px)',
  'matrix(1, 0, 0, 1, 50%, 0)',
  'translate(10px, 20px), scale(2)',
];

// Handwritten CSS Transforms L1 literals for the cases the resolver-free leaf
// either rejects (a `%` in matrix() is non-spec; the kernel still folds it as a
// scale factor) or that the retired JS parser got wrong (skewY = tan(a)).
const CSS_SPEC_TRANSFORM_EXPECTATIONS = new Map([
  ['matrix(1, 0, 0, 1, 50%, 0)', [1, 0, 0, 1, 0.5, 0]],
]);

const TRANSFORM_INVALID_CASES = [
  'none', '', '   ', 'garbage', 'translate(10px', 'translate(10px) foo(2)',
  'rotate(calc(30deg + 15deg))', 'perspective(100px)', 'rotate3d(1, 1, 0, 45deg)',
  'translate(10px, 20px, 30px)', 'scale()',
];

// Resolver-free transform reference: the canonical pure-JS leaf returns the
// { functions, matrix, pctW, pctH, hasPercent } record; normalize it into the
// adapter's resolver-shape (bare 6-matrix, or { matrix, pctW, pctH } with a
// percent translate).
function leafParseTransform(raw, ctx) {
  const leaf = parseCssTransformList(raw, {
    viewport: ctx.viewport,
    fontSize: ctx.parentFontSize,
    rootFontSize: ctx.rootFontSize,
  });
  if (leaf === null) return null;
  if (!leaf.hasPercent) return leaf.matrix.slice();
  return { matrix: leaf.matrix.slice(), pctW: leaf.pctW.slice(), pctH: leaf.pctH.slice() };
}

test('M511 parseTransform parity: >=15 cases match the transform-parse leaf', () => {
  const adapter = freshAdapter();
  const ctx = { parentFontSize: 16, rootFontSize: 16, viewport: { width: 1000, height: 800 } };
  let compared = 0;
  for (const input of TRANSFORM_CASES) {
    const specMatrix = CSS_SPEC_TRANSFORM_EXPECTATIONS.get(input) || null;
    const reference = specMatrix ? null : leafParseTransform(input, ctx);
    const actual = adapter.parseTransform(input, ctx);
    assert.ok(specMatrix !== null || reference !== null, `reference should parse ${JSON.stringify(input)}`);
    assert.ok(actual !== null, `adapter should parse ${JSON.stringify(input)}`);
    if (specMatrix) {
      assert.ok(Array.isArray(actual), `plain matrix expected for ${JSON.stringify(input)}`);
      assert.equal(actual.length, 6);
      for (let i = 0; i < 6; i += 1) {
        assertClose(actual[i], specMatrix[i], `${JSON.stringify(input)}[${i}]`);
      }
      assert.deepEqual(actual.pctW, [0, 0]);
      assert.deepEqual(actual.pctH, [0, 0]);
      assert.equal(Object.keys(actual).length, 6);
    } else if (Array.isArray(reference)) {
      assert.ok(Array.isArray(actual), `plain matrix expected for ${JSON.stringify(input)}`);
      assert.equal(actual.length, 6);
      for (let i = 0; i < 6; i += 1) {
        assertClose(actual[i], reference[i], `${JSON.stringify(input)}[${i}]`);
      }
      // Non-enumerable zero percent vectors ride along with the shape.
      assert.deepEqual(actual.pctW, [0, 0]);
      assert.deepEqual(actual.pctH, [0, 0]);
      assert.equal(Object.keys(actual).length, 6);
      assert.equal(Array.from(actual).map((v) => Math.fround(v)).join(','),
        Array.from(reference).map((v) => Math.fround(v)).join(','));
    } else {
      assert.equal(Array.isArray(actual), false, `percent record expected for ${JSON.stringify(input)}`);
      assert.deepEqual(Object.keys(actual), ['matrix', 'pctW', 'pctH']);
      for (let i = 0; i < 6; i += 1) assertClose(actual.matrix[i], reference.matrix[i], `${JSON.stringify(input)}.matrix[${i}]`);
      for (let i = 0; i < 2; i += 1) {
        assertClose(actual.pctW[i], reference.pctW[i], `${JSON.stringify(input)}.pctW[${i}]`);
        assertClose(actual.pctH[i], reference.pctH[i], `${JSON.stringify(input)}.pctH[${i}]`);
      }
    }
    compared += 1;
  }
  assert.ok(compared >= 15, `expected >=15 transform cases, got ${compared}`);
});

test('M511 parseTransform invalid/garbage: null contract matches the transform-parse leaf', () => {
  const adapter = freshAdapter();
  const ctx = { parentFontSize: 16, rootFontSize: 16, viewport: { width: 1000, height: 800 } };
  for (const input of TRANSFORM_INVALID_CASES) {
    assert.equal(leafParseTransform(input, ctx), null, `leaf rejects ${JSON.stringify(input)}`);
    let actual;
    assert.doesNotThrow(() => { actual = adapter.parseTransform(input, ctx); });
    assert.equal(actual, null, `adapter must return null for ${JSON.stringify(input)}`);
  }
  assertTypedError(
    () => adapter.parseTransform('garbage', { strict: true }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE,
  );
  assertTypedError(
    () => adapter.parseTransform('  ', { strict: true }),
    VALUE_CORE_ADAPTER_ERROR.STATUS_EMPTY,
  );
  assertTypedError(
    () => adapter.parseTransform('translate(10px)', { parentFontSize: 'x' }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
  );
  assertTypedError(
    () => adapter.parseTransform(null),
    VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
  );
});

// ---------------------------------------------------------------------------
// 3. Memory safety
// ---------------------------------------------------------------------------

test('M511 memory safety: unicode text round-trips and results are copied JS values', () => {
  const adapter = freshAdapter();
  const unicodeUrl = '图🎨-фильтр-αβγ.svg';
  const steps = adapter.parseFilterList(`url("${unicodeUrl}") blur(2px)`);
  assert.equal(steps[0].url, unicodeUrl);
  assert.equal(steps[0].type, 'url');
  assert.equal(typeof steps[0].url, 'string');
  // Plain JS copies: not views into wasm memory.
  assert.equal(ArrayBuffer.isView(steps), false);
  assert.equal(ArrayBuffer.isView(steps[0]), false);
  assert.equal(ArrayBuffer.isView(steps[0].url), false);
  assert.equal(Array.isArray(steps), true);
  assert.equal(Object.getPrototypeOf(steps[0]), Object.prototype);

  const calc = adapter.parseLength('calc(100% - 10px)');
  assert.equal(calc.expression, 'calc(100% - 10px)');
  assert.equal(ArrayBuffer.isView(calc.expression), false);

  // Mutating wasm memory after the call must not affect the returned copies.
  const memView = new Uint8Array(realMemory.buffer);
  memView.fill(0x41, 0, 64);
  assert.equal(steps[0].url, unicodeUrl);
  assert.equal(calc.expression, 'calc(100% - 10px)');
  assert.deepEqual(steps[1], { type: 'blur', value: 2 });
});

test('M511 memory safety: adapter re-reads memory.buffer after external memory.grow', () => {
  const adapter = freshAdapter();
  const before = adapter.parseLength('12.5px');
  assert.deepEqual(before, { value: 12.5, unit: 'px' });
  const oldBuffer = realMemory.buffer;
  const grew = realMemory.grow(1);
  assert.ok(grew > 0, 'memory.grow must succeed');
  assert.notEqual(realMemory.buffer, oldBuffer, 'grow detaches the previous buffer');
  assert.deepEqual(adapter.parseLength('24px'), { value: 24, unit: 'px' });
  assert.deepEqual(adapter.parseLength('calc(1px + 2px)'), {
    value: 0, unit: 'calc', expression: 'calc(1px + 2px)',
  });
  assert.equal(adapter.parseColor('#00ff00').g, 1);
  assert.equal(adapter.parseFilterList('url(after-grow.svg)')[0].url, 'after-grow.svg');
  assert.deepEqual(adapter.parseTransform('translate(4px, 6px)'), [1, 0, 0, 1, 4, 6]);
});

test('M511 memory safety: adapter re-reads memory.buffer after an in-call memory.grow', () => {
  const growingExports = wrapExports({
    air_style_value_parse_length: (ptr, len) => {
      const status = realExports.air_style_value_parse_length(ptr, len) >>> 0;
      realMemory.grow(1);
      return status;
    },
    air_style_value_parse_filter: (...args) => {
      const status = realExports.air_style_value_parse_filter(...args) >>> 0;
      realMemory.grow(1);
      return status;
    },
    air_style_value_parse_transform: (...args) => {
      const status = realExports.air_style_value_parse_transform(...args) >>> 0;
      realMemory.grow(1);
      return status;
    },
  });
  const adapter = createValueCoreAdapter({ exports: growingExports, memory: realMemory });
  assert.deepEqual(adapter.parseLength('12.5px'), { value: 12.5, unit: 'px' });
  assert.deepEqual(adapter.parseLength('calc(1px + 2px)'), {
    value: 0, unit: 'calc', expression: 'calc(1px + 2px)',
  });
  assert.deepEqual(adapter.parseFilterList('url(grow.svg)'), [{ type: 'url', url: 'grow.svg' }]);
  assert.deepEqual(adapter.parseTransform('translate(3px, 4px)'), [1, 0, 0, 1, 3, 4]);
});

// ---------------------------------------------------------------------------
// 4. Fail-closed on kernel failures (never a JS fallback)
// ---------------------------------------------------------------------------

test('M511 fail-closed: kernel statuses map to typed ValueCoreAdapterError codes', () => {
  const cases = [
    [VALUE_CORE_KERNEL_STATUS.BAD_UTF8, VALUE_CORE_ADAPTER_ERROR.BAD_UTF8],
    [VALUE_CORE_KERNEL_STATUS.LIMIT, VALUE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED],
    [VALUE_CORE_KERNEL_STATUS.OUT_OF_BOUNDS, VALUE_CORE_ADAPTER_ERROR.OOB],
    [VALUE_CORE_KERNEL_STATUS.MISALIGNED, VALUE_CORE_ADAPTER_ERROR.MISALIGNED],
    [99, VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE],
  ];
  for (const [status, expectedCode] of cases) {
    const exports = wrapExports({
      air_style_value_parse_length: () => status,
      air_style_value_error_code: () => status,
    });
    const adapter = createValueCoreAdapter({ exports, memory: realMemory });
    const err = assertTypedError(() => adapter.parseLength('12px'), expectedCode);
    assert.equal(err.status, status);
    // No silent JS fallback: the same failure must throw on every parser.
    const colorExports = wrapExports({
      air_style_value_parse_color: () => status,
      air_style_value_error_code: () => status,
    });
    const colorAdapter = createValueCoreAdapter({ exports: colorExports, memory: realMemory });
    assertTypedError(() => colorAdapter.parseColor('red'), expectedCode);
  }
});

test('M511 fail-closed: throwing kernel export / staging failure throws typed error', () => {
  const throwing = wrapExports({
    air_style_value_parse_length: () => { throw new Error('kernel trap'); },
  });
  const adapter = createValueCoreAdapter({ exports: throwing, memory: realMemory });
  const err = assertTypedError(
    () => adapter.parseLength('12px'),
    VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
  );
  assert.ok(err.cause instanceof Error);

  const stagingFails = wrapExports({ air_style_input_ensure: () => 0 });
  const stagingAdapter = createValueCoreAdapter({ exports: stagingFails, memory: realMemory });
  assertTypedError(
    () => stagingAdapter.parseLength('12px'),
    VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
  );

  const misalignedStaging = wrapExports({ air_style_input_ensure: () => 1114177 });
  const misalignedAdapter = createValueCoreAdapter({ exports: misalignedStaging, memory: realMemory });
  assertTypedError(
    () => misalignedAdapter.parseLength('12px'),
    VALUE_CORE_ADAPTER_ERROR.MISALIGNED,
  );
});

test('M511 fail-closed: malformed kernel output buffers throw typed errors (OOB / MISALIGNED / KERNEL_FAILURE)', () => {
  // Out-of-bounds result pointer.
  const oobPtr = wrapExports({ air_style_value_result_ptr: () => realMemory.buffer.byteLength + 16 });
  const oobAdapter = createValueCoreAdapter({ exports: oobPtr, memory: realMemory });
  assertTypedError(() => oobAdapter.parseLength('12px'), VALUE_CORE_ADAPTER_ERROR.OOB);

  // Misaligned result pointer.
  const misalignedPtr = wrapExports({ air_style_value_result_ptr: () => 1114122 });
  const misalignedAdapter = createValueCoreAdapter({ exports: misalignedPtr, memory: realMemory });
  assertTypedError(() => misalignedAdapter.parseLength('12px'), VALUE_CORE_ADAPTER_ERROR.MISALIGNED);

  // Wrong stride.
  const badStride = wrapExports({ air_style_value_result_stride: () => 99 });
  const strideAdapter = createValueCoreAdapter({ exports: badStride, memory: realMemory });
  assertTypedError(() => strideAdapter.parseLength('12px'), VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE);

  // Wrong record count for a single-record parser.
  const zeroCount = wrapExports({ air_style_value_result_count: () => 0 });
  const countAdapter = createValueCoreAdapter({ exports: zeroCount, memory: realMemory });
  assertTypedError(() => countAdapter.parseLength('12px'), VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE);

  // error_code slot disagreeing with the returned status.
  const mismatch = wrapExports({ air_style_value_error_code: () => 7 });
  const mismatchAdapter = createValueCoreAdapter({ exports: mismatch, memory: realMemory });
  assertTypedError(() => mismatchAdapter.parseLength('12px'), VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE);

  // Out-of-bounds text buffer for a calc expression.
  const oobText = wrapExports({ air_style_value_text_ptr: () => realMemory.buffer.byteLength + 8 });
  const textAdapter = createValueCoreAdapter({ exports: oobText, memory: realMemory });
  assertTypedError(
    () => textAdapter.parseLength('calc(1px + 2px)'),
    VALUE_CORE_ADAPTER_ERROR.OOB,
  );

  // Over-limit filter step count.
  const hugeFilter = wrapExports({ air_style_value_result_count: () => 2048 });
  const filterAdapter = createValueCoreAdapter({ exports: hugeFilter, memory: realMemory });
  assertTypedError(
    () => filterAdapter.parseFilterList('blur(2px)'),
    VALUE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED,
  );

  // Unknown filter kind code.
  const badKind = wrapExports({
    air_style_value_parse_filter: (...args) => {
      const status = realExports.air_style_value_parse_filter(...args) >>> 0;
      const ptr = realExports.air_style_value_result_ptr() >>> 0;
      if (status === 0 && ptr !== 0) new DataView(realMemory.buffer).setUint32(ptr, 77, true);
      return status;
    },
  });
  const kindAdapter = createValueCoreAdapter({ exports: badKind, memory: realMemory });
  assertTypedError(
    () => kindAdapter.parseFilterList('blur(2px)'),
    VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
  );
});

// ---------------------------------------------------------------------------
// 5. Module-level provider (cached adapter per binding object)
// ---------------------------------------------------------------------------

test('M511 provider: set/get/resolve caches one adapter per binding object and clears on null', () => {
  const previous = getValueCoreAdapterProvider();
  try {
    setValueCoreAdapterProvider(null);
    assert.equal(getValueCoreAdapterProvider(), null);
    assert.equal(resolveValueCoreAdapter(), null);

    const binding = { exports: realExports, memory: realMemory };
    setValueCoreAdapterProvider(binding);
    assert.equal(getValueCoreAdapterProvider(), binding);
    const first = resolveValueCoreAdapter();
    const second = resolveValueCoreAdapter();
    assert.ok(isValueCoreAdapter(first));
    assert.equal(first, second, 'adapter cached per binding object');
    assert.deepEqual(first.parseLength('8px'), { value: 8, unit: 'px' });

    // A different binding object gets its own adapter instance.
    const other = createValueCoreAdapter({ exports: wrapExports(), memory: realMemory });
    setValueCoreAdapterProvider(other);
    assert.equal(resolveValueCoreAdapter(), other);

    // Function provider resolving to the same binding reuses the cached adapter.
    setValueCoreAdapterProvider(() => binding);
    assert.equal(resolveValueCoreAdapter(), first);
    setValueCoreAdapterProvider(() => null);
    assert.equal(resolveValueCoreAdapter(), null);

    // Invalid provider/binding fails closed with typed errors.
    assertTypedError(
      () => setValueCoreAdapterProvider(123),
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    );
    setValueCoreAdapterProvider({ exports: { memory: realMemory }, memory: realMemory });
    assertTypedError(
      () => resolveValueCoreAdapter(),
      VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    );
    setValueCoreAdapterProvider(() => { throw new Error('provider boom'); });
    assertTypedError(
      () => resolveValueCoreAdapter(),
      VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
    );
  } finally {
    setValueCoreAdapterProvider(previous);
  }
});
