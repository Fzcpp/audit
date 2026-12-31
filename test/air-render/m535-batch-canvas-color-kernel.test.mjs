/**
 * M535: batch.mjs and canvas-backend.mjs string color parsing through the
 * bound value-core adapter (`src/air-style/value-core-adapter.mjs` +
 * committed unified core `crates/audit-core/dist-v5/audit_core.wasm`).
 * Self-contained pure Node: no cargo, no browser, never skipped.
 *
 * Layers:
 *  1. Bound kernel parseColor / parseShadowColorAlpha match the canonical
 *     air-style oracle across hex/rgb/rgba/hsl/hwb/named
 *     (goldenrod, aliceblue, transparent)/currentColor tokens within f32
 *     tolerance 1e-5.
 *  2. Spy/counting exports prove `air_style_value_parse_color` is invoked
 *     when a provider is bound and NEVER invoked when unbound. Sentinel
 *     writes into the kernel color record prove batch.parseColor returns
 *     kernel data ([r, g, b, a] array conversion) and
 *     parseShadowColorAlpha reads the kernel `a` field.
 *  3. Invalid colors keep the historical batch error split (RangeError for
 *     color-shaped strings / TypeError otherwise; canvas: NaN).
 *  4. Fail-closed: unbound providers, stub bindings returning status 11
 *     (OOB), or throwing exports raise typed ValueCoreAdapterError out of
 *     BOTH exported functions (no silent substitution of a JS-oracle
 *     alpha/color).
 *  5. Provider restoration: every test saves/restores the previous provider
 *     in `finally`; `setValueCoreAdapterProvider(null)` fails closed with
 *     typed ValueCoreAdapterError and zero kernel calls.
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

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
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

// Hand-verified CSS Color 4 spec literals (f32 tolerance 1e-5). Each entry is
// [css, r, g, b, a]; named colors use their standard CSS Color 4 sRGB values
// (goldenrod #DAA520, aliceblue #F0F8FF, slategray #708090,
// rebeccapurple #663399) and rgb() channels divide by 255.
const COLOR_TOKEN_SPEC = [
  ['#ff8800', 1, 136 / 255, 0, 1],
  ['#f80', 1, 136 / 255, 0, 1],
  ['#aabbccdd', 170 / 255, 187 / 255, 204 / 255, 221 / 255],
  ['#0f8', 0, 1, 136 / 255, 1],
  ['rgb(10, 20, 30)', 10 / 255, 20 / 255, 30 / 255, 1],
  ['rgba(255, 0, 0, 0.25)', 1, 0, 0, 0.25],
  ['rgb(10 20 30 / 50%)', 10 / 255, 20 / 255, 30 / 255, 0.5],
  ['hsl(120 50% 50%)', 0.25, 0.75, 0.25, 1],
  ['hsl(120, 50%, 50%)', 0.25, 0.75, 0.25, 1],
  ['hsla(200, 60%, 40%, 0.5)', 0.16, 0.48, 0.64, 0.5],
  ['hwb(120 20% 30%)', 0.2, 0.7, 0.2, 1],
  ['red', 1, 0, 0, 1],
  ['rebeccapurple', 0.4, 0.2, 0.6, 1],
  ['goldenrod', 218 / 255, 165 / 255, 32 / 255, 1],
  ['aliceblue', 240 / 255, 248 / 255, 1, 1],
  ['transparent', 0, 0, 0, 0],
  ['rgb(300,-5,20)', 1, 0, 20 / 255, 1],
  ['slategray', 112 / 255, 128 / 255, 144 / 255, 1],
];

const COLOR_TOKENS = COLOR_TOKEN_SPEC.map(([token]) => token);

test('M535 batch parseColor: bound kernel matches CSS Color 4 spec literals (f32 tolerance <= 1e-5)', () => {
  const restoreBound = bindProvider(realBinding);
  try {
    for (const [token, r, g, b, a] of COLOR_TOKEN_SPEC) {
      const bound = parseColor(token);
      assertArrayApprox(bound, [r, g, b, a], `batch parseColor(${token})`);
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

test('M535 batch parseColor: spy shows air_style_value_parse_color called when bound, fail-closed when unbound', () => {
  const counts = { parseColor: 0 };
  const spiedBinding = { exports: wrapExports(null, counts), memory: realMemory };

  const restoreUnbound = bindProvider(null);
  try {
    const before = counts.parseColor;
    assert.throws(
      () => parseColor('#ff8800'),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      'unbound path fails closed with typed ValueCoreAdapterError',
    );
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
  const restoreBound = bindProvider(realBinding);
  try {
    const boundObject = parseColor('currentColor', { r: 0.1, g: 0.2, b: 0.3, a: 0.4 });
    assertArrayApprox(boundObject, [0.1, 0.2, 0.3, 0.4], 'currentColor object value');
    const boundString = parseColor('currentColor', 'red');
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

test('M535 batch parseColor: invalid strings keep the historical error split (RangeError / TypeError)', () => {
  const restoreBound = bindProvider(realBinding);
  try {
    for (const bad of ['#12345', '#zz', 'rgb(blah, 0, 0)', 'hsl(120)', 'rgb(255, 0)']) {
      assert.throws(
        () => parseColor(bad),
        (err) => err instanceof RangeError && !(err instanceof ValueCoreAdapterError),
        `functional/hex-shaped invalid CSS ${JSON.stringify(bad)} throws RangeError`,
      );
    }
    for (const bad of ['notacolor', '', '   ']) {
      assert.throws(
        () => parseColor(bad),
        (err) => err instanceof TypeError && !(err instanceof ValueCoreAdapterError),
        `non-functional invalid CSS ${JSON.stringify(bad)} throws TypeError`,
      );
    }
    assert.throws(() => parseColor(null), TypeError);
  } finally {
    restoreBound();
  }
});

test('M535 canvas parseShadowColorAlpha: bound kernel matches CSS Color 4 spec alpha literals', () => {
  const restoreBound = bindProvider(realBinding);
  try {
    for (const [token, , , , alpha] of COLOR_TOKEN_SPEC) {
      const bound = parseShadowColorAlpha(token);
      assert.ok(
        approxEqual(bound, alpha),
        `parseShadowColorAlpha(${token}): expected ~${alpha}, got ${bound}`,
      );
    }
    // Local sentinels stay exact and local.
    assert.equal(parseShadowColorAlpha(''), 0);
    assert.equal(parseShadowColorAlpha('transparent'), 0);
    // Kernel alpha is f32; #0ff8 keeps the exact f32 nibble/15 value.
    assert.equal(parseShadowColorAlpha('#0ff8'), Math.fround(8 / 15));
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

test('M535 canvas parseShadowColorAlpha: spy counts kernel calls when bound, fail-closed when unbound; kernel alpha is consumed', () => {
  const counts = { parseColor: 0 };
  const spiedBinding = { exports: wrapExports(null, counts), memory: realMemory };

  const restoreUnbound = bindProvider(null);
  try {
    const before = counts.parseColor;
    assert.throws(
      () => parseShadowColorAlpha('rgba(0, 255, 255, 0.5)'),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      'unbound path fails closed with typed ValueCoreAdapterError',
    );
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

test('M535 provider restoration: setValueCoreAdapterProvider(null) fails closed with 0 kernel calls', () => {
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
    assert.throws(
      () => parseColor('#ff8800'),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      'unbound batch parseColor fails closed',
    );
    assert.throws(
      () => parseShadowColorAlpha('rgba(0, 255, 255, 0.5)'),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      'unbound canvas parseShadowColorAlpha fails closed',
    );
    assert.equal(counts.parseColor, before, 'no kernel calls when unbound');
  } finally {
    restoreNull();
  }
});

test('M535 named colors goldenrod/aliceblue/transparent resolve via kernel only (no JS fallback)', () => {
  const restore = bindProvider(realBinding);
  try {
    const namedSpec = [
      ['goldenrod', 218 / 255, 165 / 255, 32 / 255, 1],
      ['aliceblue', 240 / 255, 248 / 255, 1, 1],
      ['transparent', 0, 0, 0, 0],
      ['GOLDENROD', 218 / 255, 165 / 255, 32 / 255, 1],
    ];
    for (const [name, r, g, b, a] of namedSpec) {
      const bound = parseColor(name);
      assertArrayApprox(bound, [r, g, b, a], `named ${name}`);
    }
    assert.deepEqual(parseColor('transparent'), [0, 0, 0, 0], 'transparent alpha 0');
    assert.equal(parseShadowColorAlpha('transparent'), 0, 'canvas transparent sentinel 0');
  } finally {
    restore();
  }
});
