/**
 * M521: render-plan-style color/length parsing through the bound value-core
 * adapter (`src/air-style/value-core-adapter.mjs` + committed `values-parse`
 * wasm). Self-contained pure Node: no cargo, no Chrome, never skipped.
 *
 * Covers:
 *   (a) bound vs unbound parity across 30+ style objects (color strings +
 *       length strings, f32 tolerance <= 1e-5, exact key/unit match);
 *   (b) spy wrapper around the kernel exports proves the bound path calls
 *       parseColor/parseLength and consumes kernel results (no JS-oracle
 *       fallback on valid input);
 *   (c) fail-closed: adapter throws propagate as typed ValueCoreAdapterError
 *       on non-fail-soft exported paths (`resolveBoxRadii`,
 *       `shadowHasPercentageLength`); the outer `normalizeTextDecoration` /
 *       `normalizeSelectionStyle` normalizers intentionally catch field parse
 *       errors fail-soft to null (documented in-test, and the kernel is still
 *       invoked, so the oracle never substitutes);
 *   (d) `setValueCoreAdapterProvider(null)` restores unbound oracle behavior.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  normalizeSelectionStyle,
  normalizeTextDecoration,
  resolveBoxRadii,
  shadowHasPercentageLength,
} from '../../src/air-runtime/render-plan-style.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-style-kernel/dist-values-parse/audit_style_kernel.wasm', import.meta.url),
);
const wasmBytes = new Uint8Array(readFileSync(WASM_PATH));
const wasmModule = new WebAssembly.Module(wasmBytes);
const realExports = new WebAssembly.Instance(wasmModule, {}).exports;
const realMemory = realExports.memory;

const EPS = 1e-5;

function assertApproxDeep(actual, expected, label, path = '$') {
  if (typeof expected === 'number') {
    assert.equal(typeof actual, 'number', `${label}: ${path} expected number, got ${typeof actual}`);
    assert.ok(Number.isFinite(actual) && Number.isFinite(expected), `${label}: ${path} non-finite (${actual} vs ${expected})`);
    const diff = Math.abs(actual - expected);
    const tolerance = EPS * Math.max(1, Math.abs(expected));
    assert.ok(diff <= tolerance, `${label}: ${path} expected ~${expected}, got ${actual} (diff ${diff})`);
    return;
  }
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `${label}: ${path} expected array`);
    assert.equal(actual.length, expected.length, `${label}: ${path} array length`);
    for (let i = 0; i < expected.length; i += 1) {
      assertApproxDeep(actual[i], expected[i], label, `${path}[${i}]`);
    }
    return;
  }
  if (expected !== null && typeof expected === 'object') {
    assert.ok(actual !== null && typeof actual === 'object', `${label}: ${path} expected object`);
    const expectedKeys = Object.keys(expected).sort();
    const actualKeys = Object.keys(actual).sort();
    assert.deepEqual(actualKeys, expectedKeys, `${label}: ${path} key set`);
    for (const key of expectedKeys) {
      assertApproxDeep(actual[key], expected[key], label, `${path}.${key}`);
    }
    return;
  }
  assert.equal(actual, expected, `${label}: ${path} strict value`);
}

/** Build a wrapped exports table so individual kernel exports can be observed/overridden. */
function buildWrappedExports({ onParseColor, onParseLength } = {}) {
  const out = { memory: realMemory };
  for (const key of Object.keys(realExports)) {
    if (key === 'memory') continue;
    out[key] = (...args) => realExports[key](...args);
  }
  if (onParseColor) out.air_style_value_parse_color = (...args) => onParseColor(realExports, args);
  if (onParseLength) out.air_style_value_parse_length = (...args) => onParseLength(realExports, args);
  return out;
}

function makeAdapter(wrapped) {
  return createValueCoreAdapter({ exports: wrapped, memory: realMemory });
}

const COLOR_TOKENS = [
  '#ff8800',
  '#f80',
  '#aabbccdd',
  'rgb(10, 20, 30)',
  'rgba(255, 0, 0, 0.25)',
  'rgb(10 20 30 / 50%)',
  'hsl(120 50% 50%)',
  'hsl(120, 50%, 50%)',
  'hsla(200, 60%, 40%, 0.5)',
  'red',
  'rebeccapurple',
  'goldenrod',
  'aliceblue',
  'transparent',
  'currentColor',
  'hwb(120 20% 30%)',
  'lab(50% 40 59.5)',
  'oklch(0.6 0.15 240)',
  'color(srgb 1 0.5 0)',
  'color-mix(in srgb, red 30%, blue)',
  'rgb(300,-5,20)',
  'slategray',
];

const LENGTH_TOKENS = [
  '1px',
  '2px',
  '0.1em',
  '1.5em',
  '1rem',
  '2rem',
  '1ch',
  '50%',
  '3vw',
  '4vh',
  '0',
  'calc(1px + 2px)',
  'calc(50% - 2px)',
  'min(10px, 2em)',
  'clamp(1px, 2vw, 10px)',
];

function buildDecorationCases() {
  const cases = [];
  for (let i = 0; i < 40; i += 1) {
    const colorToken = COLOR_TOKENS[i % COLOR_TOKENS.length];
    const lengthToken = LENGTH_TOKENS[(i * 5) % LENGTH_TOKENS.length];
    const fontSize = 16 + (i % 5) * 4;
    cases.push({
      label: `deco[${i}] ${colorToken} ${lengthToken}`,
      raw: `underline ${colorToken} ${lengthToken}`,
      options: {
        fontSize,
        rootFontSize: 16,
        currentColor: [0.1, 0.2, 0.3, 1],
      },
    });
  }
  return cases;
}

function buildRadiusCases() {
  const pairs = [
    ['10px', '10px'],
    ['1em', '2em'],
    ['1rem', '1.5rem'],
    ['50%', '50%'],
    ['3vw', '4vh'],
    ['calc(1px + 2px)', '1em'],
    ['0', '0'],
    ['12.5%', '6.25%'],
    ['2ch', '1ch'],
    ['1.25em', '10%'],
    ['4vw', '2vh'],
    ['calc(50% - 2px)', 'calc(1rem + 2px)'],
  ];
  return pairs.map(([a, b], i) => ({
    label: `radius[${i}] ${a} ${b}`,
    style: { radiusRaw: `${a} ${b}` },
    rect: { w: 120, h: 80 },
    lengthCtx: { parentFontSize: 16, rootFontSize: 16, viewport: { width: 800, height: 600 } },
  }));
}

function buildSelectionCases() {
  return COLOR_TOKENS.slice(0, 16).map((token, i) => ({
    label: `selection[${i}] ${token}`,
    raw: {
      backgroundColor: token,
      color: COLOR_TOKENS[(i + 3) % COLOR_TOKENS.length],
    },
  }));
}

const SHADOW_CASES = [
  '0 0 10px',
  '0 0 10%',
  '0 0 calc(50% - 2px)',
  '0 0 2em',
  '0 0 3vw',
  '0 0 1rem',
  '0 0 0',
];

test('M521 bound value-core adapter matches unbound oracle across 30+ style objects (f32 tolerance)', () => {
  const prior = getValueCoreAdapterProvider();
  try {
    setValueCoreAdapterProvider(null);
    const unboundDecoration = buildDecorationCases().map((c) => normalizeTextDecoration(c.raw, c.options));
    const unboundRadius = buildRadiusCases().map((c) => resolveBoxRadii(c.style, c.rect, c.lengthCtx));
    const unboundSelection = buildSelectionCases().map((c) => normalizeSelectionStyle(c.raw, { currentColor: [0.1, 0.2, 0.3, 1] }));
    const unboundShadow = SHADOW_CASES.map((text) => shadowHasPercentageLength(text));

    setValueCoreAdapterProvider({ exports: realExports, memory: realMemory });
    const cases = buildDecorationCases();
    const radiusCases = buildRadiusCases();
    const selectionCases = buildSelectionCases();
    assert.ok(cases.length >= 30, 'expected 30+ decoration style objects');
    for (let i = 0; i < cases.length; i += 1) {
      const bound = normalizeTextDecoration(cases[i].raw, cases[i].options);
      assertApproxDeep(bound, unboundDecoration[i], cases[i].label);
    }
    for (let i = 0; i < radiusCases.length; i += 1) {
      const bound = resolveBoxRadii(radiusCases[i].style, radiusCases[i].rect, radiusCases[i].lengthCtx);
      assertApproxDeep(bound, unboundRadius[i], radiusCases[i].label);
    }
    for (let i = 0; i < selectionCases.length; i += 1) {
      const bound = normalizeSelectionStyle(selectionCases[i].raw, { currentColor: [0.1, 0.2, 0.3, 1] });
      assertApproxDeep(bound, unboundSelection[i], selectionCases[i].label);
    }
    for (let i = 0; i < SHADOW_CASES.length; i += 1) {
      assert.equal(shadowHasPercentageLength(SHADOW_CASES[i]), unboundShadow[i], `shadowHasPercentageLength(${SHADOW_CASES[i]})`);
    }
  } finally {
    setValueCoreAdapterProvider(prior);
  }
});

test('M521 bound path calls kernel parseColor/parseLength and consumes kernel results (no oracle fallback)', () => {
  const prior = getValueCoreAdapterProvider();
  try {
    const counts = { color: 0, length: 0 };
    const countingExports = buildWrappedExports({
      onParseColor: (real, args) => {
        counts.color += 1;
        return real.air_style_value_parse_color(...args);
      },
      onParseLength: (real, args) => {
        counts.length += 1;
        return real.air_style_value_parse_length(...args);
      },
    });
    setValueCoreAdapterProvider(makeAdapter(countingExports));

    const deco = normalizeTextDecoration('underline #ff8800 2px', { fontSize: 16, currentColor: [0.1, 0.2, 0.3, 1] });
    assert.ok(deco && deco.color, 'bound decoration resolves its color');
    assert.ok(counts.color > 0, 'bound path must call kernel parseColor');
    assert.ok(counts.length > 0, 'bound path must call kernel parseLength');

    const beforeColor = counts.color;
    const beforeLength = counts.length;
    normalizeSelectionStyle({ backgroundColor: 'rgb(10, 20, 30)', color: 'red' });
    assert.ok(counts.color > beforeColor, 'selection color parse goes through kernel parseColor');
    resolveBoxRadii({ radiusRaw: '1em 2rem' }, { w: 100, h: 100 }, { parentFontSize: 16, rootFontSize: 16 });
    assert.ok(counts.length > beforeLength, 'box radius parse goes through kernel parseLength');

    // Sentinel results written into the kernel result record prove the bound
    // path returns kernel output rather than re-running the JS oracle.
    const sentinelColorExports = buildWrappedExports({
      onParseColor: (real, args) => {
        const status = real.air_style_value_parse_color(...args);
        if (status === 0) {
          const ptr = real.air_style_value_result_ptr();
          const view = new DataView(realMemory.buffer);
          view.setFloat32(ptr, 0.11, true);
          view.setFloat32(ptr + 4, 0.22, true);
          view.setFloat32(ptr + 8, 0.33, true);
          view.setFloat32(ptr + 12, 0.44, true);
        }
        return status;
      },
    });
    setValueCoreAdapterProvider(makeAdapter(sentinelColorExports));
    const sentinelColorDeco = normalizeTextDecoration('underline #ff0000 2px', { fontSize: 16 });
    assert.ok(sentinelColorDeco && Array.isArray(sentinelColorDeco.color), 'sentinel color decoration resolves');
    assertApproxDeep(sentinelColorDeco.color, [0.11, 0.22, 0.33, 0.44], 'kernel sentinel color');

    const sentinelLengthExports = buildWrappedExports({
      onParseLength: (real, args) => {
        const status = real.air_style_value_parse_length(...args);
        if (status === 0) {
          const ptr = real.air_style_value_result_ptr();
          const view = new DataView(realMemory.buffer);
          view.setFloat32(ptr + 4, 12.5, true);
        }
        return status;
      },
    });
    setValueCoreAdapterProvider(makeAdapter(sentinelLengthExports));
    const sentinelRadii = resolveBoxRadii({ radiusRaw: '10px 10px' }, { w: 100, h: 100 }, {});
    assertApproxDeep(sentinelRadii.radius, [12.5, 12.5, 12.5, 12.5], 'kernel sentinel radius');
  } finally {
    setValueCoreAdapterProvider(prior);
  }
});

test('M521 adapter throws fail closed as typed ValueCoreAdapterError (no oracle fallback)', () => {
  const prior = getValueCoreAdapterProvider();
  try {
    let colorThrows = 0;
    let lengthThrows = 0;
    const throwingExports = buildWrappedExports({
      onParseColor: () => {
        colorThrows += 1;
        throw new Error('injected parse_color failure');
      },
      onParseLength: () => {
        lengthThrows += 1;
        throw new Error('injected parse_length failure');
      },
    });
    setValueCoreAdapterProvider(makeAdapter(throwingExports));

    // Non-fail-soft exported boundaries propagate the typed adapter error.
    assert.throws(
      () => resolveBoxRadii({ radiusRaw: '10px' }, { w: 100, h: 100 }, {}),
      (error) => error instanceof ValueCoreAdapterError
        && error.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
      'resolveBoxRadii propagates ValueCoreAdapterError from adapter parseLength',
    );
    assert.ok(lengthThrows > 0, 'resolveBoxRadii reached the kernel parseLength export');

    assert.throws(
      () => shadowHasPercentageLength('0 0 10px'),
      (error) => error instanceof ValueCoreAdapterError
        && error.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
      'shadowHasPercentageLength propagates ValueCoreAdapterError from adapter parseLength',
    );
    assert.ok(lengthThrows > 1, 'shadowHasPercentageLength reached the kernel parseLength export');

    // normalizeTextDecoration / normalizeSelectionStyle are intentionally
    // fail-soft outer normalizers (field parse errors return null). The kernel
    // is still called, so the throw is not replaced with a JS-oracle color.
    const failSoftDeco = normalizeTextDecoration('underline #ff8800 2px', { fontSize: 16 });
    assert.equal(failSoftDeco, null, 'fail-soft outer normalizer returns null on adapter throw');
    assert.ok(colorThrows > 0, 'normalizeTextDecoration reached the kernel parseColor export');
    assert.equal(normalizeSelectionStyle({ backgroundColor: '#ff8800' }), null, 'selection normalizer is fail-soft');
    assert.ok(colorThrows > 1, 'normalizeSelectionStyle reached the kernel parseColor export');

    // Invalid provider bindings fail closed at provider resolution too.
    setValueCoreAdapterProvider({});
    assert.throws(
      () => resolveBoxRadii({ radiusRaw: '10px' }, { w: 100, h: 100 }, {}),
      (error) => error instanceof ValueCoreAdapterError,
      'invalid provider binding propagates ValueCoreAdapterError without oracle fallback',
    );
  } finally {
    setValueCoreAdapterProvider(prior);
  }
});

test('M521 setValueCoreAdapterProvider(null) restores unbound oracle behavior cleanly', () => {
  const prior = getValueCoreAdapterProvider();
  try {
    setValueCoreAdapterProvider(null);
    const baselineDeco = normalizeTextDecoration('underline #ff8800 1.5em', { fontSize: 20, currentColor: [0.1, 0.2, 0.3, 1] });
    const baselineRadius = resolveBoxRadii({ radiusRaw: '50% 1em' }, { w: 120, h: 80 }, { parentFontSize: 16, rootFontSize: 16, viewport: { width: 800, height: 600 } });

    setValueCoreAdapterProvider({ exports: realExports, memory: realMemory });
    assert.notEqual(getValueCoreAdapterProvider(), null, 'provider bound during test');
    normalizeTextDecoration('underline #ff8800 1.5em', { fontSize: 20, currentColor: [0.1, 0.2, 0.3, 1] });

    setValueCoreAdapterProvider(null);
    assert.equal(getValueCoreAdapterProvider(), null, 'provider cleared');
    assert.equal(getValueCoreAdapterProvider(), null, 'provider stays cleared');
    const restoredDeco = normalizeTextDecoration('underline #ff8800 1.5em', { fontSize: 20, currentColor: [0.1, 0.2, 0.3, 1] });
    const restoredRadius = resolveBoxRadii({ radiusRaw: '50% 1em' }, { w: 120, h: 80 }, { parentFontSize: 16, rootFontSize: 16, viewport: { width: 800, height: 600 } });
    assert.deepEqual(restoredDeco, baselineDeco, 'unbound decoration restored exactly');
    assert.deepEqual(restoredRadius, baselineRadius, 'unbound box radii restored exactly');
  } finally {
    setValueCoreAdapterProvider(prior);
  }
});
