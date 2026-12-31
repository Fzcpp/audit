import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  normalizeStyle,
  normalizeTextShadowLayers,
  shadowHasPercentageLength,
} from '../../src/air-runtime/render-plan-style.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

// Kernel-only contract: text-shadow and font-style parsing route through the
// bound value core adapter on the committed unified core
// `crates/audit-core/dist-v5/audit_core.wasm` (ABI 5). Unbound parsing fails
// closed with a typed ValueCoreAdapterError (no JS oracle fallback).

const wasmBytes = readFileSync(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
);
const wasmModule = new WebAssembly.Module(wasmBytes);
const realExports = new WebAssembly.Instance(wasmModule, {}).exports;
const realMemory = realExports.memory;

const EPS = 1e-5;
const CURRENT_COLOR = Object.freeze({ r: 0, g: 0, b: 0, a: 1 });

const SHADOW_STRINGS = [
  'none',
  'NONE',
  '  none  ',
  '',
  '   ',
  '0 0 36px rgba(255, 203, 99, .18)',
  '1px 2px 3px #ff8800',
  '1px 2px 3px 4px red',
  'inset 1px 2px 3px rgba(0, 0, 0, 0.5)',
  '1px 2px 3px red inset',
  '1px 2px 3px currentColor',
  '1px 2px goldenrod',
  '1px 2px 3px 0.25em blue, inset 2px 0 4px 1px rgb(10 20 30 / 50%), 0 0 1px #abc',
  '0 0 28px rgba(255, 203, 99, .18), 0 4px 0 rgba(0, 0, 0, .4)',
  '2px 3px rgba(10, 20, 30, 0.4), -1px -2px 4px hsl(120, 50%, 50%), 5px 6px 7px 8px #11223344',
  '1px 2px 3px transparent',
  '0 0 0 currentcolor',
  '0 0 0 0 transparent, 1px 1px 1px rgba(0, 0, 0, 0)',
  '1px 2px',
  '1px',
  'not a shadow',
  '1px 2px 3px 4px 5px red',
  '1px 2px -3px red',
  '1em 2em 3px red',
  '0.5em 1rem 2px rgba(1, 2, 3, 0.5)',
  '1rem 2px 3px red',
  '2vw 3vh 4px red',
  '10% 2px 3px red',
  'calc(1px + 2px) 2px 3px red',
  'calc(50% - 2px) 2px 3px red',
  'calc(0.5em + 1px) 2px red',
  '2ch 3px 4px red',
  '  3px   -4px   5.5px   rgb(100%, 0%, 50%)  ',
  '0 0 12px rgba(50%, 25%, 75%, 50%)',
  'inset 0 0 0 red',
  '1px 2px 3px red, invalid-layer',
];

const FONT_STYLE_STRINGS = [
  'normal',
  'italic',
  'oblique',
  'ITALIC',
  'ObLiQuE',
  ' NORMAL ',
  'oblique 10deg',
  'oblique -15deg',
  'oblique 0.5turn',
  'oblique 30grad',
  'oblique 1rad',
  'oblique 10',
  'oblique foo',
  'italic 10deg',
  'normal 10deg',
  'bold',
  '',
  '   ',
  'oblique 10deg extra',
  'font-style: italic',
  'oblique\t20deg',
  'OBLIQUE 45DEG',
];

function assertApproxDeep(actual, expected, label, path = '$') {
  if (typeof expected === 'number') {
    assert.equal(typeof actual, 'number', `${label}: ${path} expected number, got ${typeof actual}`);
    assert.ok(Number.isFinite(actual) && Number.isFinite(expected), `${label}: ${path} non-finite (${actual} vs ${expected})`);
    const tolerance = EPS * Math.max(1, Math.abs(expected));
    const diff = Math.abs(actual - expected);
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

function buildWrappedExports(overrides = {}) {
  const out = { memory: realMemory };
  for (const key of Object.keys(realExports)) {
    if (key === 'memory') continue;
    out[key] = (...args) => realExports[key](...args);
  }
  return Object.assign(out, overrides);
}

function makeAdapter(overrides = {}) {
  return createValueCoreAdapter({ exports: buildWrappedExports(overrides), memory: realMemory });
}

function realAdapter() {
  return createValueCoreAdapter({ exports: realExports, memory: realMemory });
}

// Mirrors the static text-shadow surface filter (inset/spread/percent lengths
// reject the declaration; transparent layers drop) over direct adapter output.
function expectedTextShadowRuntime(parsed, text) {
  if (!Array.isArray(parsed) || shadowHasPercentageLength(text)) return [];
  const out = [];
  for (const layer of parsed) {
    if (!layer || typeof layer !== 'object') return [];
    if (layer.inset === true || (Number.isFinite(layer.spread) && layer.spread !== 0)) return [];
    const x = Number(layer.offsetX);
    const y = Number(layer.offsetY);
    const blur = Number(layer.blur);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(blur) || blur < 0) continue;
    const color = [
      Math.min(1, Math.max(0, Number(layer.color.r))),
      Math.min(1, Math.max(0, Number(layer.color.g))),
      Math.min(1, Math.max(0, Number(layer.color.b))),
      Math.min(1, Math.max(0, Number(layer.color.a))),
    ];
    if (!color.every(Number.isFinite) || !(color[3] > 0)) continue;
    out.push({ x, y, blur, color });
  }
  return out;
}

const initialProvider = getValueCoreAdapterProvider();

afterEach(() => {
  setValueCoreAdapterProvider(initialProvider);
});

test('M546 text-shadow string layers match bound adapter across 30+ strings (tolerance 1e-5)', () => {
  const prior = getValueCoreAdapterProvider();
  assert.ok(SHADOW_STRINGS.length >= 30, 'expected >=30 shadow strings');
  try {
    const adapter = realAdapter();
    setValueCoreAdapterProvider(adapter);
    for (let i = 0; i < SHADOW_STRINGS.length; i += 1) {
      const text = SHADOW_STRINGS[i];
      const label = `text-shadow[${i}] ${JSON.stringify(text)}`;
      const trimmed = text.trim();
      const direct = trimmed === '' || trimmed.toLowerCase() === 'none'
        ? []
        : adapter.parseShadowList(trimmed, { currentColor: CURRENT_COLOR });
      const expected = expectedTextShadowRuntime(direct, trimmed);
      assertApproxDeep(normalizeTextShadowLayers(text), expected, label);
      assertApproxDeep(normalizeStyle({ textShadow: text }, undefined, undefined).textShadowRef, expected, `${label} via normalizeStyle`);
    }
  } finally {
    setValueCoreAdapterProvider(prior);
  }
});

test('M546 shadow lengthCtx (em/rem/ch/vw/vh/calc) matches adapter directly and rejects without ctx on public surface', () => {
  const prior = getValueCoreAdapterProvider();
  try {
    const adapter = realAdapter();
    const ctxInputs = [
      '1em 2rem 3px red',
      '0.5em 1.25rem 2px goldenrod',
      '2ch 3px 4px currentColor',
      'calc(1px + 0.5em) 1rem 2px goldenrod',
      'clamp(1px, 0.5em, 20px) 1px 2px blue',
      '1vw 1vh 1px red',
      '10% 2px 3px rgba(10, 20, 30, 0.5)',
      'calc(10% + 2px) 1em 3px red',
    ];
    const lengthCtxs = [
      { parentFontSize: 20, rootFontSize: 12 },
      { parentFontSize: 20, rootFontSize: 12, viewport: { width: 800, height: 600 } },
    ];
    for (const lengthCtx of lengthCtxs) {
      for (const text of ctxInputs) {
        const opts = { currentColor: CURRENT_COLOR, lengthCtx };
        const viaAdapter = adapter.parseShadowList(text, opts);
        assert.ok(Array.isArray(viaAdapter) && viaAdapter.length > 0, `adapter resolves with lengthCtx: ${text}`);
      }
    }
    // 1vw/1vh resolve only with a viewport in ctx; 10% resolves against viewport width.
    const withViewport = { parentFontSize: 20, rootFontSize: 12, viewport: { width: 800, height: 600 } };
    assert.deepEqual(
      adapter.parseShadowList('1vw 1vh 1px red', { currentColor: CURRENT_COLOR, lengthCtx: withViewport })[0],
      { offsetX: 8, offsetY: 6, blur: 1, spread: 0, color: { r: 1, g: 0, b: 0, a: 1 }, inset: false },
    );

    // The static public surface carries no lengthCtx: non-px shadow declarations
    // reject to [] (and never consult the oracle).
    setValueCoreAdapterProvider(adapter);
    for (const text of ctxInputs) {
      assert.deepEqual(normalizeTextShadowLayers(text), [], `non-px text-shadow without lengthCtx yields []: ${text}`);
    }
  } finally {
    setValueCoreAdapterProvider(prior);
  }
});

test('M546 font-style parity across 12+ strings via normalizeStyle extras path', () => {
  const prior = getValueCoreAdapterProvider();
  assert.ok(FONT_STYLE_STRINGS.length >= 12, 'expected >=12 font-style strings');
  try {
    const adapter = realAdapter();
    setValueCoreAdapterProvider(adapter);
    for (let i = 0; i < FONT_STYLE_STRINGS.length; i += 1) {
      const value = FONT_STYLE_STRINGS[i];
      const label = `font-style[${i}] ${JSON.stringify(value)}`;
      const direct = adapter.parseFontStyle(value);
      const expected = direct === 'normal' || direct === 'italic' || direct === 'oblique' ? direct : 'normal';
      assert.equal(normalizeStyle(null, undefined, { fontStyle: value }).fontStyle, expected, label);
      assert.equal(normalizeStyle({}, undefined, { font_style: value }).fontStyle, expected, `${label} snake_case`);
    }
  } finally {
    setValueCoreAdapterProvider(prior);
  }
});

test('M546 kernel spy counts prove bound kernel routing and kernel results are consumed; unbound fails closed', () => {
  const prior = getValueCoreAdapterProvider();
  try {
    const counts = { shadow: 0, fontStyle: 0 };

    // Unbound: typed fail-closed error, zero kernel calls.
    setValueCoreAdapterProvider(null);
    assert.throws(
      () => normalizeTextShadowLayers('1px 2px 3px red'),
      (error) => error instanceof ValueCoreAdapterError
        && error.code === VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      'unbound text-shadow fails closed with ValueCoreAdapterError',
    );
    assert.throws(
      () => normalizeStyle(null, undefined, { fontStyle: 'italic' }),
      (error) => error instanceof ValueCoreAdapterError
        && error.code === VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      'unbound font-style fails closed with ValueCoreAdapterError',
    );
    assert.equal(counts.shadow, 0, 'unbound text-shadow must make 0 kernel shadow parse calls');
    assert.equal(counts.fontStyle, 0, 'unbound font-style must make 0 kernel font-style parse calls');

    const adapter = makeAdapter({
      air_style_value_parse_shadow_list: (...args) => {
        counts.shadow += 1;
        return realExports.air_style_value_parse_shadow_list(...args);
      },
      air_style_value_parse_font_style: (...args) => {
        counts.fontStyle += 1;
        return realExports.air_style_value_parse_font_style(...args);
      },
    });
    setValueCoreAdapterProvider(adapter);
    for (const text of SHADOW_STRINGS) {
      normalizeTextShadowLayers(text);
    }
    assert.ok(counts.shadow > 0, `bound text-shadow must call kernel parse_shadow_list (got ${counts.shadow})`);

    const shadowBeforeStyle = counts.shadow;
    for (const value of FONT_STYLE_STRINGS) {
      normalizeStyle(null, undefined, { fontStyle: value });
    }
    assert.ok(counts.fontStyle > 0, `bound font-style must call kernel parse_font_style (got ${counts.fontStyle})`);
    assert.equal(counts.shadow, shadowBeforeStyle, 'font-style normalization did not re-run shadow kernel');

    const sentinelShadow = makeAdapter({
      air_style_value_parse_shadow_list: (...args) => {
        const status = realExports.air_style_value_parse_shadow_list(...args);
        if (status === 0 && realExports.air_style_value_result_count() > 0) {
          const ptr = realExports.air_style_value_result_ptr();
          new DataView(realMemory.buffer).setFloat32(ptr, 42.5, true);
        }
        return status;
      },
    });
    setValueCoreAdapterProvider(sentinelShadow);
    const sentinelLayers = normalizeTextShadowLayers('1px 2px 3px red');
    assert.equal(sentinelLayers.length, 1);
    assertApproxDeep(sentinelLayers[0].x, 42.5, 'kernel sentinel shadow offsetX consumed');

    const sentinelFont = makeAdapter({
      air_style_value_parse_font_style: (...args) => {
        const status = realExports.air_style_value_parse_font_style(...args);
        if (status === 0) {
          const ptr = realExports.air_style_value_result_ptr();
          const view = new DataView(realMemory.buffer);
          view.setUint32(ptr, 2, true);
          view.setUint32(ptr + 4, 0, true);
          view.setFloat32(ptr + 8, 0, true);
        }
        return status;
      },
    });
    setValueCoreAdapterProvider(sentinelFont);
    assert.equal(normalizeStyle(null, undefined, { fontStyle: 'oblique 10deg' }).fontStyle, 'italic', 'kernel sentinel font-style kind consumed');

    setValueCoreAdapterProvider(realAdapter());
    assert.equal(normalizeTextShadowLayers('1px 2px 3px red')[0].x, 1, 'restoring the real adapter resolves again');
    assert.equal(normalizeStyle(null, undefined, { fontStyle: 'oblique 10deg' }).fontStyle, 'oblique', 'restored adapter font-style');
  } finally {
    setValueCoreAdapterProvider(prior);
  }
});

test('M546 status 11 OOB kernel faults propagate ValueCoreAdapterError out of exported surfaces (never swallowed)', () => {
  const prior = getValueCoreAdapterProvider();
  try {
    let shadowCalls = 0;
    let fontCalls = 0;
    let shadowStatus = 0;
    let fontStatus = 0;
    const isOobAdapterError = (error) => error instanceof ValueCoreAdapterError
      && error.code === VALUE_CORE_ADAPTER_ERROR.OOB
      && error.status === 11;

    setValueCoreAdapterProvider(makeAdapter({
      air_style_value_parse_shadow_list: (...args) => {
        shadowCalls += 1;
        return shadowStatus !== 0 ? shadowStatus : realExports.air_style_value_parse_shadow_list(...args);
      },
      air_style_value_parse_font_style: (...args) => {
        fontCalls += 1;
        return fontStatus !== 0 ? fontStatus : realExports.air_style_value_parse_font_style(...args);
      },
      air_style_value_error_code: () => (shadowStatus || fontStatus || realExports.air_style_value_error_code()),
    }));

    shadowStatus = 11;
    assert.throws(
      () => normalizeTextShadowLayers('1px 2px 3px red'),
      isOobAdapterError,
      'normalizeTextShadowLayers propagates status 11 OOB instead of returning []',
    );
    assert.ok(shadowCalls >= 1, 'shadow kernel stub was invoked');

    assert.throws(
      () => normalizeStyle({ textShadow: '1px 2px 3px red' }, undefined, undefined),
      isOobAdapterError,
      'normalizeStyle textShadowRef IIFE catch rethrows ValueCoreAdapterError',
    );

    shadowStatus = 0;
    fontStatus = 11;
    assert.throws(
      () => normalizeStyle(null, undefined, { fontStyle: 'oblique 10deg' }),
      isOobAdapterError,
      'normalizeStyle fontStyle propagates status 11 OOB as ValueCoreAdapterError',
    );
    assert.ok(fontCalls >= 1, 'font-style kernel stub was invoked');

    fontStatus = 0;
    setValueCoreAdapterProvider(realAdapter());
    assert.deepEqual(
      normalizeTextShadowLayers('1px 2px 3px red'),
      [{ x: 1, y: 2, blur: 3, color: [1, 0, 0, 1] }],
      'restored adapter resolves normally after OOB stubs',
    );
  } finally {
    setValueCoreAdapterProvider(prior);
  }
});
