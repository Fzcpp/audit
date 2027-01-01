/**
 * M521: render-plan-style color/length parsing through the bound value-core
 * adapter (`src/air-style/value-core-adapter.mjs` + committed unified core
 * `crates/audit-core/dist/audit_core.wasm`, ABI 5). Self-contained pure
 * Node: no cargo, no Chrome, never skipped.
 *
 * Covers:
 *   (a) bound style parsing matches direct adapter.parseColor/parseLength
 *       results across 30+ style objects (color strings + length strings,
 *       f32 tolerance <= 1e-5, exact key/unit match);
 *   (b) spy wrapper around the kernel exports proves the bound path calls
 *       parseColor/parseLength and consumes kernel results (no JS fallback);
 *   (c) fail-closed: adapter throws propagate as typed ValueCoreAdapterError
 *       on every exported entry point; unbound provider throws typed
 *       MISSING_EXPORTS (no oracle fallback);
 *   (d) all 149 CSS named colors resolve through the kernel only;
 *   (e) nested named colors inside color-mix() resolve through the kernel;
 *   (f) invalid colors / currentColor parity and fail-closed kernel status 11.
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
import { NAMED_COLORS } from '../air-style/oracle/value-tables-oracle.mjs';
import { splitTopLevel, splitValueTokens } from '../../src/air-style/value-tokenize.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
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

function realAdapter() {
  return createValueCoreAdapter({ exports: realExports, memory: realMemory });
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
      colorToken,
      lengthToken,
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
  ['0 0 10px', false],
  ['0 0 10%', true],
  ['0 0 calc(50% - 2px)', true],
  ['0 0 2em', false],
  ['0 0 3vw', false],
  ['0 0 1rem', false],
  ['0 0 0', false],
];

function expectedDecoration(adapter, raw, options, colorToken, lengthToken) {
  const color = colorToken === 'currentColor'
    ? { r: options.currentColor[0], g: options.currentColor[1], b: options.currentColor[2], a: options.currentColor[3] }
    : adapter.parseColor(colorToken, { currentColor: { r: 0.1, g: 0.2, b: 0.3, a: 1 } });
  const parsedLength = adapter.parseLength(lengthToken);
  const thickness = parsedLength === null
    ? null
    : adapter.resolveLength(parsedLength, {
      parentFontSize: options.fontSize,
      rootFontSize: options.rootFontSize,
      percentBase: 0,
    });
  return {
    lines: ['underline'],
    style: 'solid',
    color: color ? [color.r, color.g, color.b, color.a] : null,
    thickness: thickness === null || thickness === undefined ? null : thickness,
    offset: null,
  };
}

function expectedRadius(adapter, style, rect, lengthCtx) {
  const raw = style.radiusRaw;
  const slash = splitTopLevel(raw, '/');
  const hTokens = splitValueTokens(slash[0].trim());
  const vTokens = splitValueTokens((slash.length === 2 ? slash[1] : slash[0]).trim());
  const hQuad = hTokens.length === 1
    ? [hTokens[0], hTokens[0], hTokens[0], hTokens[0]]
    : hTokens.length === 2
      ? [hTokens[0], hTokens[1], hTokens[0], hTokens[1]]
      : hTokens;
  const vQuad = vTokens.length === 1
    ? [vTokens[0], vTokens[0], vTokens[0], vTokens[0]]
    : vTokens.length === 2
      ? [vTokens[0], vTokens[1], vTokens[0], vTokens[1]]
      : vTokens;
  const axis = (tokens, base) => tokens.map((tok) => {
    const parsed = adapter.parseLength(tok.toLowerCase());
    return Math.max(0, adapter.resolveLength(parsed, { ...lengthCtx, percentBase: base }));
  });
  return { radius: axis(hQuad, rect.w), radiusY: axis(vQuad, rect.h) };
}

test('M521 bound value-core adapter matches direct adapter results across 30+ style objects (f32 tolerance)', () => {
  const prior = getValueCoreAdapterProvider();
  try {
    const adapter = realAdapter();
    setValueCoreAdapterProvider(adapter);
    const cases = buildDecorationCases();
    const radiusCases = buildRadiusCases();
    const selectionCases = buildSelectionCases();
    assert.ok(cases.length >= 30, 'expected 30+ decoration style objects');
    for (let i = 0; i < cases.length; i += 1) {
      const bound = normalizeTextDecoration(cases[i].raw, cases[i].options);
      assertApproxDeep(
        bound,
        expectedDecoration(adapter, cases[i].raw, cases[i].options, cases[i].colorToken, cases[i].lengthToken),
        cases[i].label,
      );
    }
    for (let i = 0; i < radiusCases.length; i += 1) {
      const bound = resolveBoxRadii(radiusCases[i].style, radiusCases[i].rect, radiusCases[i].lengthCtx);
      assertApproxDeep(
        bound,
        expectedRadius(adapter, radiusCases[i].style, radiusCases[i].rect, radiusCases[i].lengthCtx),
        radiusCases[i].label,
      );
    }
    for (let i = 0; i < selectionCases.length; i += 1) {
      const bound = normalizeSelectionStyle(selectionCases[i].raw, { currentColor: [0.1, 0.2, 0.3, 1] });
      const bg = selectionCases[i].raw.backgroundColor === 'currentColor'
        ? [0.1, 0.2, 0.3, 1]
        : (() => { const c = adapter.parseColor(selectionCases[i].raw.backgroundColor); return c ? [c.r, c.g, c.b, c.a] : null; })();
      const fg = selectionCases[i].raw.color === 'currentColor'
        ? [0.1, 0.2, 0.3, 1]
        : (() => { const c = adapter.parseColor(selectionCases[i].raw.color); return c ? [c.r, c.g, c.b, c.a] : null; })();
      assertApproxDeep(bound, { backgroundColor: bg, color: fg }, selectionCases[i].label);
    }
    for (let i = 0; i < SHADOW_CASES.length; i += 1) {
      const [text, expected] = SHADOW_CASES[i];
      assert.equal(shadowHasPercentageLength(text), expected, `shadowHasPercentageLength(${text})`);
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
    // path returns kernel output rather than re-running a JS oracle.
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

    // normalizeTextDecoration / normalizeSelectionStyle rethrow the typed
    // ValueCoreAdapterError instead of falling back to a JS-oracle color.
    assert.throws(
      () => normalizeTextDecoration('underline #ff8800 2px', { fontSize: 16 }),
      (error) => error instanceof ValueCoreAdapterError
        && error.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
      'normalizeTextDecoration propagates ValueCoreAdapterError from adapter parseColor',
    );
    assert.ok(colorThrows > 0, 'normalizeTextDecoration reached the kernel parseColor export');
    assert.throws(
      () => normalizeSelectionStyle({ backgroundColor: '#ff8800' }),
      (error) => error instanceof ValueCoreAdapterError
        && error.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
      'normalizeSelectionStyle propagates ValueCoreAdapterError from adapter parseColor',
    );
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

test('M521 setValueCoreAdapterProvider(null) fails closed with typed MISSING_EXPORTS (no unbound oracle)', () => {
  const prior = getValueCoreAdapterProvider();
  try {
    setValueCoreAdapterProvider(null);
    assert.equal(getValueCoreAdapterProvider(), null, 'provider cleared');
    assert.throws(
      () => normalizeTextDecoration('underline #ff8800 1.5em', { fontSize: 20, currentColor: [0.1, 0.2, 0.3, 1] }),
      (error) => error instanceof ValueCoreAdapterError
        && error.code === VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      'unbound decoration parse fails closed with MISSING_EXPORTS',
    );
    assert.throws(
      () => resolveBoxRadii({ radiusRaw: '50% 1em' }, { w: 120, h: 80 }, { parentFontSize: 16, rootFontSize: 16 }),
      (error) => error instanceof ValueCoreAdapterError
        && error.code === VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      'unbound box radius parse fails closed with MISSING_EXPORTS',
    );
    assert.throws(
      () => normalizeSelectionStyle({ backgroundColor: 'red' }),
      (error) => error instanceof ValueCoreAdapterError
        && error.code === VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      'unbound selection parse fails closed with MISSING_EXPORTS',
    );

    // Binding the real adapter restores parsing to the same direct-adapter results.
    const adapter = realAdapter();
    setValueCoreAdapterProvider(adapter);
    assert.notEqual(getValueCoreAdapterProvider(), null, 'provider bound during test');
    const deco = normalizeTextDecoration('underline #ff8800 1.5em', { fontSize: 20, currentColor: [0.1, 0.2, 0.3, 1] });
    assertApproxDeep(deco, expectedDecoration(adapter, 'underline #ff8800 1.5em', {
      fontSize: 20,
      rootFontSize: 16,
      currentColor: [0.1, 0.2, 0.3, 1],
    }, '#ff8800', '1.5em'), 'bound decoration matches direct adapter');
    const radii = resolveBoxRadii({ radiusRaw: '50% 1em' }, { w: 120, h: 80 }, { parentFontSize: 16, rootFontSize: 16, viewport: { width: 800, height: 600 } });
    assertApproxDeep(radii, { radius: [60, 16, 60, 16], radiusY: [40, 16, 40, 16] }, 'bound box radii');
  } finally {
    setValueCoreAdapterProvider(prior);
  }
});

test('M521 all 149 CSS named colors resolve through the kernel only (no JS named-color fallback)', () => {
  const prior = getValueCoreAdapterProvider();
  const names = Object.keys(NAMED_COLORS);
  try {
    assert.equal(names.length, 149, 'value-tables-oracle.mjs NAMED_COLORS carries 149 CSS named colors');
    const adapter = realAdapter();

    let kernelColorCalls = 0;
    const countingExports = buildWrappedExports({
      onParseColor: (real, args) => {
        kernelColorCalls += 1;
        return real.air_style_value_parse_color(...args);
      },
    });
    setValueCoreAdapterProvider(makeAdapter(countingExports));

    const callsBefore = kernelColorCalls;
    for (const name of names) {
      const direct = adapter.parseColor(name);
      assert.ok(direct && typeof direct === 'object', `direct adapter resolves ${name}`);
      const expected = [direct.r, direct.g, direct.b, direct.a];
      const bound = normalizeSelectionStyle({ backgroundColor: name });
      assert.ok(bound && Array.isArray(bound.backgroundColor), `bound kernel resolves ${name}`);
      assertApproxDeep(bound.backgroundColor, expected, `named color ${name}`);
    }
    assert.equal(
      kernelColorCalls - callsBefore,
      names.length,
      'kernel parseColor called exactly once per named color (no JS fallback)',
    );

    const upperDirect = adapter.parseColor('GOLDENROD');
    const boundUpper = normalizeSelectionStyle({ backgroundColor: 'GOLDENROD' });
    assert.ok(boundUpper && Array.isArray(boundUpper.backgroundColor), 'bound kernel resolves GOLDENROD');
    assertApproxDeep(boundUpper.backgroundColor, [upperDirect.r, upperDirect.g, upperDirect.b, upperDirect.a], 'uppercase GOLDENROD');
  } finally {
    setValueCoreAdapterProvider(prior);
  }
});

test('M521 nested named colors inside color-mix resolve through the kernel (P1 reproductions)', () => {
  const prior = getValueCoreAdapterProvider();
  try {
    const adapter = realAdapter();
    const decoRaw = 'underline color-mix(in srgb, goldenrod 50%, blue) 2px';
    const decoOptions = { fontSize: 16 };
    const selectionBg = { backgroundColor: 'color-mix(in srgb, goldenrod 50%, blue)' };
    const selectionColor = { color: 'color-mix(in srgb, red 30%, aliceblue)' };
    const mixTokens = [
      'color-mix(in srgb, goldenrod 50%, blue)',
      'color-mix(in srgb, red 30%, aliceblue)',
      'color-mix(in oklch, aliceblue, black)',
      'color-mix(in lab, tan, orchid)',
      'color-mix(in hsl, sienna, navy)',
      'color-mix(in srgb, color-mix(in srgb, tan, white), blue)',
      'color-mix(in srgb, #ff0000 50%, goldenrod)',
    ];

    let kernelColorCalls = 0;
    const countingExports = buildWrappedExports({
      onParseColor: (real, args) => {
        kernelColorCalls += 1;
        return real.air_style_value_parse_color(...args);
      },
    });
    setValueCoreAdapterProvider(makeAdapter(countingExports));

    const boundDeco = normalizeTextDecoration(decoRaw, decoOptions);
    assert.ok(boundDeco && Array.isArray(boundDeco.color), 'bound decoration color is non-null for nested named color');
    const directMix = adapter.parseColor('color-mix(in srgb, goldenrod 50%, blue)');
    assertApproxDeep(boundDeco.color, [directMix.r, directMix.g, directMix.b, directMix.a], 'decoration color-mix value');
    assertApproxDeep(boundDeco.color, [0.42745, 0.32353, 0.56275, 1], 'decoration color-mix pinned value');

    const boundSelectionBg = normalizeSelectionStyle(selectionBg);
    assert.ok(boundSelectionBg && Array.isArray(boundSelectionBg.backgroundColor), 'bound selection background non-null');
    assertApproxDeep(boundSelectionBg.backgroundColor, [directMix.r, directMix.g, directMix.b, directMix.a], 'selection backgroundColor nested color-mix');

    const directMix2 = adapter.parseColor('color-mix(in srgb, red 30%, aliceblue)');
    const boundSelectionColor = normalizeSelectionStyle(selectionColor);
    assert.ok(boundSelectionColor && Array.isArray(boundSelectionColor.color), 'bound selection color non-null');
    assertApproxDeep(boundSelectionColor.color, [directMix2.r, directMix2.g, directMix2.b, directMix2.a], 'selection color nested color-mix');

    for (let i = 0; i < mixTokens.length; i += 1) {
      const direct = adapter.parseColor(mixTokens[i]);
      assert.ok(direct && typeof direct === 'object', `direct adapter resolves ${mixTokens[i]}`);
      const bound = normalizeSelectionStyle({ backgroundColor: mixTokens[i] });
      assert.ok(bound && Array.isArray(bound.backgroundColor), `bound kernel resolves ${mixTokens[i]}`);
      assertApproxDeep(bound.backgroundColor, [direct.r, direct.g, direct.b, direct.a], `color-mix parity ${mixTokens[i]}`);
    }
    assert.ok(kernelColorCalls > 0, 'nested color-mix cases reached kernel parseColor');
  } finally {
    setValueCoreAdapterProvider(prior);
  }
});

test('M521 invalid colors and currentColor stay kernel-only; kernel status 11 fails closed', () => {
  const prior = getValueCoreAdapterProvider();
  try {
    const invalidTokens = ['notacolor', '', 'rgb(bad)'];
    const adapter = realAdapter();
    setValueCoreAdapterProvider(adapter);
    for (const token of invalidTokens) {
      assert.equal(adapter.parseColor(token), null, `direct adapter rejects ${JSON.stringify(token)}`);
    }
    const boundInvalid = invalidTokens.map((token) => normalizeSelectionStyle({ backgroundColor: token }));
    assert.deepEqual(boundInvalid, [null, null, null], 'invalid color tokens stay null');

    const boundCurrent = normalizeSelectionStyle(
      { backgroundColor: 'currentColor' },
      { currentColor: [0.1, 0.2, 0.3, 1] },
    );
    assert.ok(boundCurrent && Array.isArray(boundCurrent.backgroundColor), 'currentColor resolves when bound');
    assertApproxDeep(boundCurrent.backgroundColor, [0.1, 0.2, 0.3, 1], 'currentColor value');

    // Kernel status 11 (OOB) on parse_color must not be replaced by an oracle
    // result: the typed error propagates out of every entry point.
    const oobColorExports = buildWrappedExports({
      onParseColor: () => 11,
    });
    oobColorExports.air_style_value_error_code = () => 11;
    setValueCoreAdapterProvider(makeAdapter(oobColorExports));
    assert.throws(
      () => normalizeSelectionStyle({ backgroundColor: 'red' }),
      (error) => error instanceof ValueCoreAdapterError
        && error.code === VALUE_CORE_ADAPTER_ERROR.OOB
        && error.status === 11,
      'kernel status 11 on parse_color propagates ValueCoreAdapterError',
    );

    const oobLengthExports = buildWrappedExports({
      onParseLength: () => 11,
    });
    oobLengthExports.air_style_value_error_code = () => 11;
    setValueCoreAdapterProvider(makeAdapter(oobLengthExports));
    assert.throws(
      () => shadowHasPercentageLength('0 0 10px'),
      (error) => error instanceof ValueCoreAdapterError
        && error.code === VALUE_CORE_ADAPTER_ERROR.OOB
        && error.status === 11,
      'kernel status 11 on parse_length propagates ValueCoreAdapterError',
    );
  } finally {
    setValueCoreAdapterProvider(prior);
  }
});
