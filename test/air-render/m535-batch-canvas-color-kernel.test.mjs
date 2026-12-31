/**
 * M535: batch.mjs and canvas-backend.mjs string color parsing through the
 * bound value-core adapter (`src/air-style/value-core-adapter.mjs` +
 * committed `values-parse` wasm). Self-contained pure Node: no cargo, no
 * browser, never skipped.
 *
 * Layers:
 *  1. Bound vs unbound parity for exported `parseColor` (batch.mjs) and
 *     `parseShadowColorAlpha` (canvas-backend.mjs) across hex/rgb/rgba/hsl/
 *     hwb/named (goldenrod, aliceblue, transparent)/currentColor tokens
 *     within f32 tolerance 1e-5.
 *  2. Spy/counting exports prove `air_style_value_parse_color` is invoked
 *     when a provider is bound and NEVER invoked when unbound (oracle only).
 *     Sentinel writes into the kernel color record prove batch.parseColor
 *     returns kernel data ([r, g, b, a] array conversion) and
 *     parseShadowColorAlpha reads the kernel `a` field.
 *  3. Invalid colors behave identically to the oracle (batch: RangeError for
 *     color-shaped strings / TypeError otherwise; canvas: NaN).
 *  4. Fail-closed: stub binding returning status 11 (OOB) or throwing raises
 *     typed ValueCoreAdapterError out of BOTH exported functions (no silent
 *     substitution of a JS-oracle alpha/color).
 *  5. Provider restoration: every test saves/restores the previous provider
 *     in `finally`; `setValueCoreAdapterProvider(null)` yields pure oracle
 *     results with zero kernel calls.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  parseColor,
  parseColorRGBA,
  normalizeStops,
  createInstanceFields,
} from '../../src/air-render/batch.mjs';
import { parseShadowColorAlpha } from '../../src/air-canvas-host/canvas-backend.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { parseColor as parseCanonicalColor } from '../../src/air-style/values.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-style-kernel/dist-values-parse/audit_style_kernel.wasm', import.meta.url),
);
const wasmBytes = new Uint8Array(readFileSync(WASM_PATH));
const wasmModule = new WebAssembly.Module(wasmBytes);
const realExports = new WebAssembly.Instance(wasmModule, {}).exports;
const realMemory = realExports.memory;
const realBinding = { exports: realExports, memory: realMemory };

const EPS = 1e-5;

function approxEqual(actual, expected, eps = EPS) {
  return typeof actual === 'number' && typeof expected === 'number'
    && Math.abs(actual - expected) <= eps * Math.max(1, Math.abs(expected));
}

function assertArrayApprox(actual, expected, label) {
  assert.ok(Array.isArray(actual), `${label}: expected array, got ${JSON.stringify(actual)}`);
  assert.equal(actual.length, 4, `${label}: expected 4 channels`);
  for (let i = 0; i < 4; i += 1) {
    assert.ok(
      approxEqual(actual[i], expected[i]),
      `${label}[${i}]: expected ~${expected[i]}, got ${actual[i]}`,
    );
  }
}

/** Build a wrapped exports table so kernel exports can be observed/overridden. */
function wrapExports(overrides, counts) {
  const spied = { memory: realMemory };
  for (const key of Object.keys(realExports)) {
    if (key === 'memory') continue;
    const fn = realExports[key];
    spied[key] = (...args) => {
      if (counts && key === 'air_style_value_parse_color') counts.parseColor += 1;
      return fn(...args);
    };
  }
  if (overrides) Object.assign(spied, overrides);
  return spied;
}

function makeAdapter(wrapped) {
  return createValueCoreAdapter({ exports: wrapped, memory: realMemory });
}

function bindProvider(provider) {
  const previous = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(provider);
  return () => setValueCoreAdapterProvider(previous);
}

const COLOR_TOKENS = [
  '#ff8800',
  '#f80',
  '#aabbccdd',
  '#0f8',
  'rgb(10, 20, 30)',
  'rgba(255, 0, 0, 0.25)',
  'rgb(10 20 30 / 50%)',
  'hsl(120 50% 50%)',
  'hsl(120, 50%, 50%)',
  'hsla(200, 60%, 40%, 0.5)',
  'hwb(120 20% 30%)',
  'red',
  'rebeccapurple',
  'goldenrod',
  'aliceblue',
  'transparent',
  'rgb(300,-5,20)',
  'slategray',
];

const INVALID_TOKENS = ['notacolor', '', '   ', 'rgb(blah, 0, 0)', 'hsl(120)', '#12345', '#zz', 'rgb(255, 0)'];

test('M535 batch parseColor: bound kernel matches unbound oracle (f32 tolerance <= 1e-5)', () => {
  const restore = bindProvider(null);
  let unbound;
  try {
    unbound = COLOR_TOKENS.map((token) => parseColor(token));
  } finally {
    restore();
  }

  const restoreBound = bindProvider(realBinding);
  try {
    for (let i = 0; i < COLOR_TOKENS.length; i += 1) {
      const bound = parseColor(COLOR_TOKENS[i]);
      assertArrayApprox(bound, unbound[i], `batch parseColor(${COLOR_TOKENS[i]})`);
    }
  } finally {
    restoreBound();
  }
});

test('M535 batch parseColor: kernel result record is converted to [r,g,b,a] array shape (sentinel proof)', () => {
  const sentinelExports = wrapExports({
    air_style_value_parse_color: (...args) => {
      const status = realExports.air_style_value_parse_color(...args);
      if (status === 0) {
        const ptr = realExports.air_style_value_result_ptr();
        const view = new DataView(realMemory.buffer);
        view.setFloat32(ptr, 0.11, true);
        view.setFloat32(ptr + 4, 0.22, true);
        view.setFloat32(ptr + 8, 0.33, true);
        view.setFloat32(ptr + 12, 0.44, true);
      }
      return status;
    },
  });
  const restore = bindProvider(makeAdapter(sentinelExports));
  try {
    const out = parseColor('#ff0000');
    assert.ok(Array.isArray(out), 'batch parseColor returns an array even on the kernel path');
    assertArrayApprox(out, [0.11, 0.22, 0.33, 0.44], 'kernel sentinel color array');
    // Downstream consumers read indices 0..3; the same array shape feeds them.
    const fields = createInstanceFields({ rect: [0, 0, 10, 10], color: '#ff0000' });
    assertArrayApprox(fields.aColor, [0.11, 0.22, 0.33, 0.44], 'createInstanceFields aColor from kernel');
    const stops = normalizeStops(['#ff0000', '#ff0000']);
    assertArrayApprox(stops[0].color, [0.11, 0.22, 0.33, 0.44], 'normalizeStops stop color from kernel');
  } finally {
    restore();
  }
});

test('M535 batch parseColor: spy shows air_style_value_parse_color called when bound, 0 calls when unbound', () => {
  const counts = { parseColor: 0 };
  const spiedBinding = { exports: wrapExports(null, counts), memory: realMemory };

  const restoreUnbound = bindProvider(null);
  try {
    const before = counts.parseColor;
    const out = parseColor('#ff8800');
    assert.deepEqual(out, [1, 0.5333333333333333, 0, 1], 'unbound oracle result');
    assert.equal(counts.parseColor, before, 'unbound path must not invoke kernel parseColor');
  } finally {
    restoreUnbound();
  }

  const restoreBound = bindProvider(spiedBinding);
  try {
    const before = counts.parseColor;
    parseColor('#ff8800');
    assert.ok(counts.parseColor > before, 'bound path must invoke air_style_value_parse_color');
    const afterFirst = counts.parseColor;
    parseColor('goldenrod');
    assert.ok(counts.parseColor > afterFirst, 'bound path routes named colors through the kernel');
  } finally {
    restoreBound();
  }
});

test('M535 batch parseColor: currentColor option object/string and array/object passthrough parity', () => {
  const restoreUnbound = bindProvider(null);
  let unboundObject;
  let unboundString;
  try {
    unboundObject = parseColor('currentColor', { r: 0.1, g: 0.2, b: 0.3, a: 0.4 });
    unboundString = parseColor('currentColor', 'red');
  } finally {
    restoreUnbound();
  }

  const restoreBound = bindProvider(realBinding);
  try {
    const boundObject = parseColor('currentColor', { r: 0.1, g: 0.2, b: 0.3, a: 0.4 });
    assertArrayApprox(boundObject, unboundObject, 'currentColor object parity');
    assertArrayApprox(boundObject, [0.1, 0.2, 0.3, 0.4], 'currentColor object value');
    const boundString = parseColor('currentColor', 'red');
    assertArrayApprox(boundString, unboundString, 'currentColor string parity');
    assertArrayApprox(boundString, [1, 0, 0, 1], 'currentColor string value');
    // Array/typed-array/object passthrough is unchanged and never hits the kernel.
    assert.deepEqual(parseColor([0.2, 0.3, 0.4]), [0.2, 0.3, 0.4, 1]);
    assert.deepEqual(parseColor(new Float32Array([1, 0, 0, 0.5])), [1, 0, 0, 0.5]);
    assert.deepEqual(parseColor({ r: 0.1, g: 0.2, b: 0.3, a: 0.4 }), [0.1, 0.2, 0.3, 0.4]);
    assert.equal(parseColorRGBA, parseColor, 'parseColorRGBA alias identity preserved');
  } finally {
    restoreBound();
  }
});

test('M535 batch parseColor: invalid strings keep exact oracle error parity (RangeError / TypeError)', () => {
  const restoreUnbound = bindProvider(null);
  const unboundErrors = INVALID_TOKENS.map((token) => {
    try {
      parseColor(token);
      return { threw: false };
    } catch (err) {
      return { threw: true, name: err.constructor.name, message: err.message };
    }
  });
  const unboundNullInput = (() => {
    try {
      parseColor(null);
      return { threw: false };
    } catch (err) {
      return { threw: true, name: err.constructor.name };
    }
  })();
  restoreUnbound();

  const restoreBound = bindProvider(realBinding);
  try {
    for (let i = 0; i < INVALID_TOKENS.length; i += 1) {
      let actual;
      try {
        parseColor(INVALID_TOKENS[i]);
        actual = { threw: false };
      } catch (err) {
        actual = { threw: true, name: err.constructor.name, message: err.message };
      }
      assert.deepEqual(actual, unboundErrors[i], `invalid parity for ${JSON.stringify(INVALID_TOKENS[i])}`);
    }
    let nullActual;
    try {
      parseColor(null);
      nullActual = { threw: false };
    } catch (err) {
      nullActual = { threw: true, name: err.constructor.name };
    }
    assert.deepEqual(nullActual, unboundNullInput, 'non-string non-color input parity');
  } finally {
    restoreBound();
  }
});

test('M535 canvas parseShadowColorAlpha: bound kernel matches unbound oracle across token set', () => {
  const restoreUnbound = bindProvider(null);
  let unbound;
  try {
    unbound = COLOR_TOKENS.map((token) => parseShadowColorAlpha(token));
  } finally {
    restoreUnbound();
  }

  const restoreBound = bindProvider(realBinding);
  try {
    for (let i = 0; i < COLOR_TOKENS.length; i += 1) {
      const bound = parseShadowColorAlpha(COLOR_TOKENS[i]);
      assert.ok(
        approxEqual(bound, unbound[i]),
        `parseShadowColorAlpha(${COLOR_TOKENS[i]}): expected ~${unbound[i]}, got ${bound}`,
      );
    }
    // Local sentinels and the 4-digit nibble/15 branch stay exact and local.
    assert.equal(parseShadowColorAlpha(''), 0);
    assert.equal(parseShadowColorAlpha('transparent'), 0);
    assert.ok(Math.abs(parseShadowColorAlpha('#0ff8') - 8 / 15) < 1e-12, '#0ff8 keeps nibble/15 precision');
    assert.equal(parseShadowColorAlpha('goldenrod'), 1);
    assert.equal(parseShadowColorAlpha('aliceblue'), 1);
    // Invalid / non-string inputs keep the oracle NaN contract.
    assert.ok(Number.isNaN(parseShadowColorAlpha('rgba(0,0)')));
    assert.ok(Number.isNaN(parseShadowColorAlpha('!!!not-a-color')));
    assert.ok(Number.isNaN(parseShadowColorAlpha(null)));
    assert.ok(Number.isNaN(parseShadowColorAlpha(42)));
    assert.ok(Number.isNaN(parseShadowColorAlpha({ toString() { throw new Error('hostile'); } })));
    assert.ok(Number.isNaN(parseShadowColorAlpha(Symbol('x'))));
  } finally {
    restoreBound();
  }
});

test('M535 canvas parseShadowColorAlpha: spy counts kernel calls when bound, 0 when unbound; kernel alpha is consumed', () => {
  const counts = { parseColor: 0 };
  const spiedBinding = { exports: wrapExports(null, counts), memory: realMemory };

  const restoreUnbound = bindProvider(null);
  try {
    const before = counts.parseColor;
    assert.equal(parseShadowColorAlpha('rgba(0, 255, 255, 0.5)'), 0.5);
    assert.equal(parseShadowColorAlpha('goldenrod'), 1);
    assert.equal(counts.parseColor, before, 'unbound path must not invoke kernel parseColor');
  } finally {
    restoreUnbound();
  }

  const restoreBound = bindProvider(spiedBinding);
  try {
    const before = counts.parseColor;
    assert.ok(approxEqual(parseShadowColorAlpha('rgba(0, 255, 255, 0.5)'), 0.5));
    assert.ok(counts.parseColor > before, 'bound path must invoke air_style_value_parse_color');
    const afterFirst = counts.parseColor;
    parseShadowColorAlpha('hsl(120 50% 50%)');
    assert.ok(counts.parseColor > afterFirst, 'hsl() color parse goes through the kernel when bound');
  } finally {
    restoreBound();
  }

  // Sentinel alpha written into the kernel record proves the bound path
  // returns kernel output rather than re-running the JS oracle.
  const sentinelExports = wrapExports({
    air_style_value_parse_color: (...args) => {
      const status = realExports.air_style_value_parse_color(...args);
      if (status === 0) {
        const ptr = realExports.air_style_value_result_ptr();
        const view = new DataView(realMemory.buffer);
        view.setFloat32(ptr + 12, 0.37, true);
      }
      return status;
    },
  });
  const restoreSentinel = bindProvider(makeAdapter(sentinelExports));
  try {
    assert.ok(approxEqual(parseShadowColorAlpha('rgba(0, 255, 255, 0.5)'), 0.37), 'kernel sentinel alpha consumed');
  } finally {
    restoreSentinel();
  }
});

test('M535 fail-closed: kernel status 11 (OOB) and throwing exports raise ValueCoreAdapterError from both files', () => {
  // Status 11 (out-of-bounds) on parse_color.
  const status11Exports = wrapExports({
    air_style_value_parse_color: () => 11,
    air_style_value_error_code: () => 11,
  });
  const restoreOob = bindProvider(makeAdapter(status11Exports));
  try {
    assert.throws(
      () => parseColor('#ff8800'),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.OOB
        && err.status === 11,
      'batch parseColor must throw ValueCoreAdapterError OOB on status 11 (never oracle fallback)',
    );
    assert.throws(
      () => parseShadowColorAlpha('rgba(0, 255, 255, 0.5)'),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.OOB
        && err.status === 11,
      'parseShadowColorAlpha must throw ValueCoreAdapterError OOB on status 11 (never NaN fallback)',
    );
  } finally {
    restoreOob();
  }

  // Throwing kernel export.
  const throwingExports = wrapExports({
    air_style_value_parse_color: () => {
      throw new Error('injected parse_color failure');
    },
  });
  const restoreThrow = bindProvider(makeAdapter(throwingExports));
  try {
    assert.throws(
      () => parseColor('goldenrod'),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE
        && err.cause instanceof Error
        && err.cause.message === 'injected parse_color failure',
      'batch parseColor must propagate ValueCoreAdapterError on kernel throw',
    );
    assert.throws(
      () => parseShadowColorAlpha('goldenrod'),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
      'parseShadowColorAlpha must propagate ValueCoreAdapterError on kernel throw',
    );
  } finally {
    restoreThrow();
  }

  // Invalid provider binding fails closed at provider resolution too.
  const restoreInvalid = bindProvider({});
  try {
    assert.throws(
      () => parseColor('#ff8800'),
      (err) => err instanceof ValueCoreAdapterError,
      'invalid provider binding propagates ValueCoreAdapterError out of batch parseColor',
    );
    assert.throws(
      () => parseShadowColorAlpha('rgba(0, 255, 255, 0.5)'),
      (err) => err instanceof ValueCoreAdapterError,
      'invalid provider binding propagates ValueCoreAdapterError out of parseShadowColorAlpha',
    );
  } finally {
    restoreInvalid();
  }
});

test('M535 provider restoration: setValueCoreAdapterProvider(null) restores pure oracle behavior with 0 kernel calls', () => {
  const counts = { parseColor: 0 };
  const restoreSpy = bindProvider({ exports: wrapExports(null, counts), memory: realMemory });
  try {
    parseColor('#ff8800');
    assert.ok(counts.parseColor > 0, 'spy binding was active');
  } finally {
    restoreSpy();
  }

  const restoreNull = bindProvider(null);
  try {
    assert.equal(getValueCoreAdapterProvider(), null, 'provider cleared');
    const before = counts.parseColor;
    assert.deepEqual(parseColor('#ff8800'), [1, 0.5333333333333333, 0, 1], 'unbound batch oracle result');
    assert.equal(parseShadowColorAlpha('rgba(0, 255, 255, 0.5)'), 0.5, 'unbound canvas oracle result');
    assert.equal(parseShadowColorAlpha('goldenrod'), 1, 'unbound canvas named-color identifier fallback');
    assert.equal(counts.parseColor, before, 'no kernel calls when unbound');
    assert.deepEqual(parseCanonicalColor('#ff8800'), { r: 1, g: 0.5333333333333333, b: 0, a: 1 }, 'oracle unchanged');
  } finally {
    restoreNull();
  }
});

test('M535 named colors goldenrod/aliceblue/transparent resolve via kernel only (no JS fallback)', () => {
  const restore = bindProvider(realBinding);
  try {
    for (const name of ['goldenrod', 'aliceblue', 'transparent', 'GOLDENROD']) {
      const bound = parseColor(name);
      const oracle = parseCanonicalColor(name);
      assert.ok(oracle, `oracle resolves ${name}`);
      assertArrayApprox(bound, [oracle.r, oracle.g, oracle.b, oracle.a], `named ${name}`);
    }
    assert.deepEqual(parseColor('transparent'), [0, 0, 0, 0], 'transparent alpha 0');
    assert.equal(parseShadowColorAlpha('transparent'), 0, 'canvas transparent sentinel 0');
  } finally {
    restore();
  }
});
