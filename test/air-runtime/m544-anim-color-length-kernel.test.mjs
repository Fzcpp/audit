/**
 * M544: animated color and length parsing in render-plan-anim-records routes
 * through the value core adapter (`resolveValueCoreAdapter().parseColor` /
 * `.parseLength`) and fails closed with `ValueCoreAdapterError` when no
 * provider is bound (no JS parser fallback in production).
 *
 * Self-contained (no cargo, never skipped): instantiates the committed
 * `crates/audit-core/dist/audit_core.wasm` and drives the public
 * `sampleAnimatedStyle` surface:
 *   1. bound kernel color results match the CSS Color 4 literal expectations
 *      across 50+ cases (all 149 named colors from the canonical color table,
 *      hex/rgb/hsl/hwb/lab/oklch/color/color-mix, invalid CSS) plus unbound
 *      fail-closed checks;
 *   2. bound kernel length results match the CSS length literal expectations
 *      across 40+ cases (border-width + radius, all unit families,
 *      calc/min/max/clamp, keywords, invalid CSS) plus unbound fail-closed
 *      checks;
 *   3. currentColor option forwarding (`{ currentColor }` object) and two-pass
 *      animated currentColor resolution with adapter bound + unbound fail-closed;
 *   4. lazy endpoint resolution and kernel spy call counts (color/length kernels
 *      bound > 0, opacity-only 0; unbound fails closed at the kernel-only
 *      animation shorthand parse with 0 kernel calls);
 *   5. kernel/provider failure propagation: ValueCoreAdapterError is never
 *      swallowed into a null color/length.
 *
 * Note: `sampleAnimatedStyle` parses the animation shorthand kernel-only through
 * the bound adapter (M140), so an unbound provider fails closed at
 * `parseAnimationShorthand` before any paint endpoint is reached; the endpoint
 * fault-injection cases bind a real adapter and fault only the target export.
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
import { NAMED_COLORS } from '../air-style/oracle/value-tables-oracle.mjs';
import * as animRecords from '../../src/air-runtime/render-plan-anim-records.mjs';
import { sampleAnimatedStyle } from '../../src/air-runtime/render-plan-anim-records.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const wasmBytes = new Uint8Array(readFileSync(WASM_PATH));
const wasmModule = new WebAssembly.Module(wasmBytes);
const realExports = new WebAssembly.Instance(wasmModule, {}).exports;
const realMemory = realExports.memory;

const INITIAL_PROVIDER = getValueCoreAdapterProvider();

test.afterEach(() => {
  setValueCoreAdapterProvider(INITIAL_PROVIDER);
});

test.after(() => {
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

function realAdapter() {
  return createValueCoreAdapter({ exports: realExports, memory: realMemory });
}

const counters = { color: 0, length: 0 };
const countingExports = wrapExports({
  air_style_value_parse_color: (...args) => {
    counters.color += 1;
    return realExports.air_style_value_parse_color(...args);
  },
  air_style_value_parse_length: (...args) => {
    counters.length += 1;
    return realExports.air_style_value_parse_length(...args);
  },
});
const countingAdapter = createValueCoreAdapter({ exports: countingExports, memory: realMemory });

function colorFrames(value) {
  return new Map([['k', [
    { offset: 0, declarations: { color: value } },
    { offset: 1, declarations: { color: value } },
  ]]]);
}

function bgColorFrames(value) {
  return new Map([['k', [
    { offset: 0, declarations: { 'background-color': value } },
    { offset: 1, declarations: { 'background-color': value } },
  ]]]);
}

function borderWidthFrames(value) {
  return new Map([['k', [
    { offset: 0, declarations: { 'border-width': value } },
    { offset: 1, declarations: { 'border-width': value } },
  ]]]);
}

function radiusFrames(value) {
  return new Map([['k', [
    { offset: 0, declarations: { 'border-radius': value } },
    { offset: 1, declarations: { 'border-radius': value } },
  ]]]);
}

function sampleAnimated(style, frames) {
  return sampleAnimatedStyle({
    style: { animation: 'k 1s linear', fontSize: 20, ...style },
    keyframesOf: frames,
    timeMs: 0,
    viewport: { width: 800, height: 600 },
    rootFontSize: 10,
  });
}

function sampleColor(raw, style = {}) {
  return sampleAnimated(style, colorFrames(raw));
}

function sampleBorderWidth(raw) {
  return sampleAnimated({}, borderWidthFrames(raw));
}

function sampleRadius(raw) {
  return sampleAnimated({}, radiusFrames(raw));
}

function assertClose(actual, expected, label, eps = 1e-5) {
  assert.equal(typeof actual, 'number', `${label}: expected number, got ${actual}`);
  const tolerance = eps * Math.max(1, Math.abs(expected));
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label}: expected ~${expected}, got ${actual} (diff ${Math.abs(actual - expected)})`,
  );
}

function colorOf(result) {
  return result && Array.isArray(result.color) ? result.color : null;
}

function assertColorArrayClose(actual, expected, label, eps = 1e-5) {
  assert.ok(Array.isArray(actual) && Array.isArray(expected) && actual.length === 4 && expected.length === 4, `${label}: expected 4-arrays`);
  for (let i = 0; i < 4; i += 1) assertClose(actual[i], expected[i], `${label}[${i}]`, eps);
}

function borderWidthOf(result) {
  return result && typeof result.borderWidth === 'number' ? result.borderWidth : null;
}

function radiusOf(result) {
  return result && Array.isArray(result.radius) ? result.radius : null;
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

function assertColorResult(actual, expected, label) {
  const got = colorOf(actual);
  if (expected === null) {
    assert.equal(got, null, `${label}: expected null color, got ${JSON.stringify(actual)}`);
    return;
  }
  assert.ok(Array.isArray(got) && got.length === 4, `${label}: expected 4-array color, got ${JSON.stringify(actual)}`);
  for (let i = 0; i < 4; i += 1) assertClose(got[i], expected[i], `${label}[${i}]`);
}

function assertBorderWidthResult(actual, expectedPx, label) {
  if (expectedPx === null) {
    assert.equal(borderWidthOf(actual), null, `${label}: expected no borderWidth, got ${JSON.stringify(actual)}`);
    return;
  }
  assert.ok(actual !== null, `${label}: expected borderWidth ${expectedPx}, got null`);
  assertClose(actual.borderWidth, expectedPx, `${label}: borderWidth`, 1e-5);
  assert.ok(Array.isArray(actual.borderWidths) && actual.borderWidths.length === 4, `${label}: borderWidths must be a 4-tuple`);
  for (let i = 0; i < 4; i += 1) assertClose(actual.borderWidths[i], expectedPx, `${label}: borderWidths[${i}]`);
}

function assertRadiusResult(actual, expectedPx, label) {
  if (expectedPx === null) {
    assert.equal(radiusOf(actual), null, `${label}: expected no radius, got ${JSON.stringify(actual)}`);
    return;
  }
  assert.ok(actual !== null, `${label}: expected radius ${expectedPx}, got null`);
  assert.ok(Array.isArray(actual.radius) && actual.radius.length === 4, `${label}: radius must be a 4-tuple`);
  for (let i = 0; i < 4; i += 1) assertClose(actual.radius[i], expectedPx, `${label}: radius[${i}]`);
}

// Under the M140 shorthand-kernel contract, sampleAnimatedStyle resolves the
// animation shorthand through the bound adapter before any paint endpoint, so
// an unbound provider fails closed at `parseAnimationShorthand` with the typed
// unbound reason. Endpoint-level fail-closed (color/length) is covered by the
// fault-injection test below, which binds a real adapter and faults only the
// target export.
function assertUnboundFailsClosed(fn, label) {
  for (const provider of [null, () => null]) {
    const caught = assertTypedError(
      () => withProvider(provider, fn),
      VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    );
    assert.equal(caught.details.operation, 'parseAnimationShorthand', `${label}: operation`);
    assert.equal(caught.reason, 'value-core-adapter-unbound', `${label}: reason`);
  }
}

// ---------------------------------------------------------------------------
// 1. Bound kernel color literals (50+ cases) + unbound fail-closed
// ---------------------------------------------------------------------------

test('M544 bound kernel: animated color matches CSS Color 4 literals across named/hex/functional/invalid CSS (149 named colors), unbound fail-closed', () => {
  const namedNames = Object.keys(NAMED_COLORS);
  assert.ok(namedNames.length >= 149, `expected 149 named colors in canonical NAMED_COLORS table, saw ${namedNames.length}`);

  // CSS Color 4 literal expectations (channels 0..1, alpha 0..1). Named
  // colors come from the canonical NAMED_COLORS data table (RGB bytes / 255).
  // lab()/oklch() pin the kernel's documented D65-matrix Lab pipeline and
  // CSS Color 4 OKLab coefficients (f32 channels compared within 1e-5).
  const namedExpected = new Map(namedNames.map((name) => {
    const rgba = NAMED_COLORS[name];
    return [name, [rgba[0] / 255, rgba[1] / 255, rgba[2] / 255, rgba[3]]];
  }));
  const extraExpected = new Map([
    ['#f00', [1, 0, 0, 1]],
    ['#ff0000', [1, 0, 0, 1]],
    ['#FF0000', [1, 0, 0, 1]],
    ['#0f0', [0, 1, 0, 1]],
    ['#00ff00', [0, 1, 0, 1]],
    ['#00f', [0, 0, 1, 1]],
    ['#abc', [170 / 255, 187 / 255, 204 / 255, 1]],
    ['#aabbcc', [170 / 255, 187 / 255, 204 / 255, 1]],
    ['#FFEEDD', [1, 238 / 255, 221 / 255, 1]],
    ['#123456', [18 / 255, 52 / 255, 86 / 255, 1]],
    ['#ff000080', [1, 0, 0, 128 / 255]],
    ['#11223344', [17 / 255, 34 / 255, 51 / 255, 68 / 255]],
    ['#0000', [0, 0, 0, 0]],
    ['#ffff', [1, 1, 1, 1]],
    ['#80808080', [128 / 255, 128 / 255, 128 / 255, 128 / 255]],
    ['rgb(255, 0, 0)', [1, 0, 0, 1]],
    ['rgb(100%, 0%, 0%)', [1, 0, 0, 1]],
    ['rgba(10, 20, 30, 0.5)', [10 / 255, 20 / 255, 30 / 255, 0.5]],
    ['rgb(255 0 0)', [1, 0, 0, 1]],
    ['rgb(255 0 0 / 0.5)', [1, 0, 0, 0.5]],
    ['rgb( 255 , 0 , 0 )', [1, 0, 0, 1]],
    // rgb() clamps out-of-range channels to 0..1.
    ['rgb(300, -10, 0)', [1, 0, 0, 1]],
    ['hsl(120, 50%, 50%)', [0.25, 0.75, 0.25, 1]],
    ['hsla(240, 100%, 50%, 0.5)', [0, 0, 1, 0.5]],
    ['hsl(0 100% 50%)', [1, 0, 0, 1]],
    ['hsl(0 100% 50% / 25%)', [1, 0, 0, 0.25]],
    ['hwb(120 20% 30%)', [0.2, 0.7, 0.2, 1]],
    ['oklch(0.6 0.1 120)', [0.47273464, 0.53685379, 0.25155514, 1]],
    ['lab(50% 20 30)', [0.64412582, 0.41115028, 0.26946926, 1]],
    ['color(srgb 1 0 0)', [1, 0, 0, 1]],
    ['color-mix(in srgb, red 50%, blue 50%)', [0.5, 0, 0.5, 1]],
    [' RED ', [1, 0, 0, 1]],
    ['Red', [1, 0, 0, 1]],
    [' RED', [1, 0, 0, 1]],
    [' ', null],
    ['not-a-color', null],
    ['garbage', null],
    ['#zzz', null],
    ['rgb(1, 2', null],
    ['', null],
    ['   ', null],
    ['rgb()', null],
    ['  ???  ', null],
  ]);
  const colorCases = [...namedNames, ...extraExpected.keys()];
  assert.ok(colorCases.length >= 50, `expected >= 50 color cases, saw ${colorCases.length}`);

  for (const raw of colorCases) {
    counters.color = 0;
    const bound = withProvider(countingAdapter, () => sampleColor(raw));
    const boundCalls = counters.color;

    const expected = namedExpected.has(raw) ? namedExpected.get(raw) : extraExpected.get(raw);
    assertColorResult(bound, expected, `color ${JSON.stringify(raw)}`);

    if (raw.trim() !== '') {
      assert.ok(boundCalls > 0, `bound color ${JSON.stringify(raw)} must reach the color kernel (calls=${boundCalls})`);
    }
    assertUnboundFailsClosed(() => sampleColor(raw), `unbound color ${JSON.stringify(raw)}`);
  }

  // Invalid CSS (kernel status 1/2 -> adapter null) still reaches the kernel
  // and omits the color.
  for (const bad of ['not-a-color', 'garbage', '#zzz', 'rgb(1, 2', '', '   ', 'rgb()']) {
    counters.color = 0;
    const bound = withProvider(countingAdapter, () => sampleColor(bad));
    assert.ok(counters.color > 0, `invalid color ${JSON.stringify(bad)} must still be evaluated by the kernel`);
    assert.equal(bound, null, `invalid color ${JSON.stringify(bad)} -> null`);
  }

  // Sanity anchors on the public output shape.
  assert.deepEqual(withProvider(realAdapter(), () => sampleColor('red')).color, [1, 0, 0, 1]);
  assertColorArrayClose(
    withProvider(realAdapter(), () => sampleColor('rebeccapurple')).color,
    [102 / 255, 51 / 255, 153 / 255, 1],
    'rebeccapurple anchor',
  );
});

// ---------------------------------------------------------------------------
// 2. Bound kernel length literals (40+ cases) + unbound fail-closed
// ---------------------------------------------------------------------------

test('M544 bound kernel: animated border-width and border-radius match CSS length literals (40+ cases), unbound fail-closed', () => {
  // Expected px under sampleAnimated's length context: parentFontSize 20 (em),
  // rootFontSize 10 (rem), viewport 800x600 (vw/vh, % base = 800), ch fallback
  // 0.5em = 10px; negative results clamp to 0; unsupported units
  // (pt/deg/var/non-zero unitless/whitespace-separated) reject to null.
  const lengthExpected = new Map([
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
  ]);
  assert.ok(lengthExpected.size >= 40, `expected >= 40 length cases, saw ${lengthExpected.size}`);

  for (const [raw, expectedPx] of lengthExpected) {
    counters.length = 0;
    const bound = withProvider(countingAdapter, () => sampleBorderWidth(raw));
    assert.ok(counters.length > 0, `bound border-width ${JSON.stringify(raw)} must reach the length kernel (calls=${counters.length})`);

    assertBorderWidthResult(bound, expectedPx, `border-width ${JSON.stringify(raw)}`);
    assertUnboundFailsClosed(() => sampleBorderWidth(raw), `unbound border-width ${JSON.stringify(raw)}`);
  }

  // Border-width keywords short-circuit before the adapter (pre-existing).
  for (const [keyword, px] of [['thin', 1], ['medium', 3], ['thick', 5]]) {
    counters.length = 0;
    const bound = withProvider(countingAdapter, () => sampleBorderWidth(keyword));
    assert.equal(counters.length, 0, `border-width ${keyword} keyword short-circuits before the adapter`);
    assert.equal(bound.borderWidth, px, `border-width ${keyword} -> ${px}px`);
    assertBorderWidthResult(bound, px, `border-width ${keyword}`);
  }

  // Empty/whitespace border-width is dropped by the TRBL expander before any parse (pre-existing).
  for (const empty of ['', '   ']) {
    counters.length = 0;
    const bound = withProvider(countingAdapter, () => sampleBorderWidth(empty));
    assert.equal(counters.length, 0, `empty border-width ${JSON.stringify(empty)} never reaches parseLength`);
    assert.equal(bound, null, `empty border-width ${JSON.stringify(empty)} -> null`);
  }

  // Border-radius routes through the same parseLength call site (TRBL top token representative).
  const radiusExpected = new Map([
    ['8px', 8],
    ['1.5em', 30],
    ['2rem', 20],
    ['calc(10px + 2px)', 12],
    ['0', 0],
    ['0px', 0],
    ['1ch', 10],
    ['2vw', 16],
    ['3vh', 18],
    ['garbage', null],
    ['-5px', 0],
    ['0.5rem', 5],
  ]);
  for (const [raw, expectedPx] of radiusExpected) {
    counters.length = 0;
    const bound = withProvider(countingAdapter, () => sampleRadius(raw));
    assert.ok(counters.length > 0, `bound border-radius ${JSON.stringify(raw)} must reach the length kernel`);
    assertRadiusResult(bound, expectedPx, `border-radius ${JSON.stringify(raw)}`);
    assertUnboundFailsClosed(() => sampleRadius(raw), `unbound border-radius ${JSON.stringify(raw)}`);
  }
  // Percentage radii fail closed in the caller before the adapter (no box base).
  for (const pct of ['50%', '100%']) {
    counters.length = 0;
    const bound = withProvider(countingAdapter, () => sampleRadius(pct));
    assert.equal(counters.length, 0, `percentage border-radius ${pct} is rejected before parseLength`);
    assert.equal(bound, null, `percentage border-radius ${pct} -> null`);
  }

  // Sanity anchors.
  assert.equal(withProvider(realAdapter(), () => sampleBorderWidth('12px')).borderWidth, 12);
  assert.equal(withProvider(realAdapter(), () => sampleBorderWidth('1.5em')).borderWidth, 30);
  assert.equal(withProvider(realAdapter(), () => sampleBorderWidth('2vw')).borderWidth, 16);
  assert.equal(withProvider(realAdapter(), () => sampleBorderWidth('calc(100% - 10px)')).borderWidth, 790);
  assert.deepEqual(withProvider(realAdapter(), () => sampleRadius('2rem')).radius, [20, 20, 20, 20]);
});

// ---------------------------------------------------------------------------
// 3. currentColor option contract + two-pass animated currentColor
// ---------------------------------------------------------------------------

test('M544 currentColor: { currentColor } option object reaches the kernel and bound currentColor matches the CSS literal; unbound fails closed', () => {
  const seenArgs = [];
  const capturing = wrapExports({
    air_style_value_parse_color: (...args) => {
      seenArgs.push(args.slice(2));
      return realExports.air_style_value_parse_color(...args);
    },
  });
  const capturingAdapter = createValueCoreAdapter({ exports: capturing, memory: realMemory });
  const staticColor = [0.25, 0.5, 0.75, 0.5];

  // Concrete object currentColor context -> kernel hasCurrent=1 + channels.
  seenArgs.length = 0;
  const bound = withProvider(capturingAdapter, () => sampleColor('currentColor', { color: staticColor }));
  assert.ok(seenArgs.length >= 1, 'currentColor sampling must reach the color kernel');
  assert.deepEqual(seenArgs[0], [1, 0.25, 0.5, 0.75, 0.5], 'parseColor kernel args must be [hasCurrent, r, g, b, a]');
  assertColorResult(bound, staticColor, 'currentColor with static color');
  assertColorArrayClose(colorOf(bound), staticColor, 'bound currentColor resolves to static color');
  assertUnboundFailsClosed(
    () => sampleColor('currentColor', { color: staticColor }),
    'unbound currentColor with static color',
  );

  // No usable currentColor context -> hasCurrent=0, null result.
  seenArgs.length = 0;
  const boundNone = withProvider(capturingAdapter, () => sampleColor('currentColor'));
  assert.equal(boundNone, null, 'unbound-context currentColor -> null');
  assert.ok(seenArgs.length >= 1, 'currentColor without context still reaches the kernel');
  assert.deepEqual(seenArgs[0], [0, 0, 0, 0, 0], 'absent currentColor -> hasCurrent=0, zero channels');
  assertUnboundFailsClosed(() => sampleColor('currentColor'), 'unbound currentColor without context');

  // Two-pass animated currentColor: `color` samples first, then `background-color: currentColor`
  // re-resolves against the same-instant animated color (hasCurrent=1 with the parsed channels).
  const twoPassFrames = new Map([['k', [
    { offset: 0, declarations: { color: 'rgb(10, 20, 30)', 'background-color': 'currentColor' } },
    { offset: 1, declarations: { color: 'rgb(10, 20, 30)', 'background-color': 'currentColor' } },
  ]]]);
  seenArgs.length = 0;
  const boundTwo = withProvider(capturingAdapter, () => sampleAnimated({}, twoPassFrames));
  const twoPassArgs = seenArgs.slice();
  assert.ok(twoPassArgs.length >= 2, `expected >= 2 color kernel calls (color + bgColor), saw ${twoPassArgs.length}`);
  assert.deepEqual(twoPassArgs[0], [0, 0, 0, 0, 0], 'color pass has no static currentColor context');
  const ccCall = twoPassArgs.find((a) => a[0] === 1);
  assert.ok(ccCall, 'background-color currentColor pass must send hasCurrent=1 with the animated color');
  assertClose(ccCall[1], 10 / 255, 'currentColor.r');
  assertClose(ccCall[2], 20 / 255, 'currentColor.g');
  assertClose(ccCall[3], 30 / 255, 'currentColor.b');
  assertClose(ccCall[4], 1, 'currentColor.a');
  const rgbLiteral = [10 / 255, 20 / 255, 30 / 255, 1];
  assertColorArrayClose(boundTwo.color, rgbLiteral, 'two-pass color vs rgb(10, 20, 30) literal');
  assertColorArrayClose(boundTwo.bgColor, rgbLiteral, 'two-pass bgColor resolves currentColor to the animated color');
  assertColorArrayClose(boundTwo.bgColor, boundTwo.color, 'bound bgColor equals the animated currentColor');
  assertUnboundFailsClosed(() => sampleAnimated({}, twoPassFrames), 'unbound two-pass currentColor');

  // border-color: currentColor uses the same static currentColor context.
  const borderColorFrames = new Map([['k', [
    { offset: 0, declarations: { 'border-color': 'currentColor' } },
    { offset: 1, declarations: { 'border-color': 'currentColor' } },
  ]]]);
  const boundBorder = withProvider(realAdapter(), () => sampleAnimated({ color: staticColor }, borderColorFrames));
  assertColorArrayClose(boundBorder.borderColor, staticColor, 'border-color currentColor bound');
  assert.deepEqual(boundBorder.borderColor, staticColor);
  assertUnboundFailsClosed(
    () => sampleAnimated({ color: staticColor }, borderColorFrames),
    'unbound border-color currentColor',
  );
});

// ---------------------------------------------------------------------------
// 4. Kernel/provider failure propagation (never swallowed into null)
// ---------------------------------------------------------------------------

test('M544 fail-closed: adapter ValueCoreAdapterError propagates out of color/length sampling (never swallowed)', () => {
  // Stub binding returning status 11 (OUT_OF_BOUNDS) from the color kernel.
  const oobColor = createValueCoreAdapter({
    exports: wrapExports({
      air_style_value_parse_color: () => 11,
    }),
    memory: realMemory,
  });
  const caughtColor = assertTypedError(
    () => withProvider(oobColor, () => sampleColor('red')),
    VALUE_CORE_ADAPTER_ERROR.OOB,
  );
  assert.equal(caughtColor.status, 11);
  assert.equal(caughtColor.details.operation, 'parseColor');
  // bgColor path uses the same call site.
  assertTypedError(
    () => withProvider(oobColor, () => sampleAnimated({}, bgColorFrames('red'))),
    VALUE_CORE_ADAPTER_ERROR.OOB,
  );

  // Stub binding returning status 11 (OUT_OF_BOUNDS) from the length kernel.
  const oobLength = createValueCoreAdapter({
    exports: wrapExports({
      air_style_value_parse_length: () => 11,
    }),
    memory: realMemory,
  });
  const caughtLength = assertTypedError(
    () => withProvider(oobLength, () => sampleBorderWidth('12px')),
    VALUE_CORE_ADAPTER_ERROR.OOB,
  );
  assert.equal(caughtLength.status, 11);
  assert.equal(caughtLength.details.operation, 'parseLength');
  // border-radius uses the same parseLength call site.
  assertTypedError(
    () => withProvider(oobLength, () => sampleRadius('8px')),
    VALUE_CORE_ADAPTER_ERROR.OOB,
  );

  // Status 4 (LIMIT) for both kernels.
  const limitColor = createValueCoreAdapter({
    exports: wrapExports({
      air_style_value_parse_color: () => 4,
    }),
    memory: realMemory,
  });
  assertTypedError(
    () => withProvider(limitColor, () => sampleColor('red')),
    VALUE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED,
  );
  const limitLength = createValueCoreAdapter({
    exports: wrapExports({
      air_style_value_parse_length: () => 4,
    }),
    memory: realMemory,
  });
  assertTypedError(
    () => withProvider(limitLength, () => sampleBorderWidth('12px')),
    VALUE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED,
  );

  // Kernel export throwing -> typed KERNEL_FAILURE for both call sites.
  const throwingColor = createValueCoreAdapter({
    exports: wrapExports({
      air_style_value_parse_color: () => { throw new Error('kernel exploded'); },
    }),
    memory: realMemory,
  });
  assertTypedError(
    () => withProvider(throwingColor, () => sampleColor('red')),
    VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
  );
  const throwingLength = createValueCoreAdapter({
    exports: wrapExports({
      air_style_value_parse_length: () => { throw new Error('kernel exploded'); },
    }),
    memory: realMemory,
  });
  assertTypedError(
    () => withProvider(throwingLength, () => sampleBorderWidth('12px')),
    VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
  );

  // Provider function throwing a plain Error -> wrapped typed KERNEL_FAILURE.
  assertTypedError(
    () => withProvider(() => { throw new Error('provider boom'); }, () => sampleColor('red')),
    VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
  );
  assertTypedError(
    () => withProvider(() => { throw new Error('provider boom'); }, () => sampleBorderWidth('12px')),
    VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
  );

  // Provider throwing an existing ValueCoreAdapterError -> same error propagates by identity.
  const typed = new ValueCoreAdapterError('provider down', VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE);
  const caughtIdentityColor = assertTypedError(
    () => withProvider(() => { throw typed; }, () => sampleColor('red')),
    VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
  );
  assert.equal(caughtIdentityColor, typed, 'typed provider error propagates by identity (color)');
  const caughtIdentityLength = assertTypedError(
    () => withProvider(() => { throw typed; }, () => sampleBorderWidth('12px')),
    VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
  );
  assert.equal(caughtIdentityLength, typed, 'typed provider error propagates by identity (length)');

  // Invalid binding object -> MISSING_EXPORTS (fail closed, no oracle fallback).
  assertTypedError(
    () => withProvider({ exports: { memory: realMemory }, memory: realMemory }, () => sampleColor('red')),
    VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
  );
  assertTypedError(
    () => withProvider({ exports: { memory: realMemory }, memory: realMemory }, () => sampleBorderWidth('12px')),
    VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
  );

  // Recovery: the same public calls succeed with the real adapter afterwards.
  assert.deepEqual(withProvider(realAdapter(), () => sampleColor('red')).color, [1, 0, 0, 1]);
  assert.equal(withProvider(realAdapter(), () => sampleBorderWidth('12px')).borderWidth, 12);
  assert.equal(getValueCoreAdapterProvider(), INITIAL_PROVIDER);
});

// ---------------------------------------------------------------------------
// 5. Lazy resolution & short-circuits
// ---------------------------------------------------------------------------

test('M544 lazy resolution: opacity-only sampling calls no color/length kernel; bound kernels count > 0, unbound fail-closed with 0 kernel calls', () => {
  let providerCalls = 0;
  const providerFn = () => {
    providerCalls += 1;
    return countingAdapter;
  };

  // Opacity-only sampling resolves the provider for the animation shorthand
  // parse, but never touches the color or length paint kernels.
  counters.color = 0;
  counters.length = 0;
  const opacityFrames = new Map([['k', [
    { offset: 0, declarations: { opacity: '0' } },
    { offset: 1, declarations: { opacity: '1' } },
  ]]]);
  const opacityOut = withProvider(providerFn, () => sampleAnimatedStyle({
    style: { animation: 'k 1s linear' },
    keyframesOf: opacityFrames,
    timeMs: 500,
  }));
  assert.ok(providerCalls > 0, 'opacity-only sampling resolves the provider for the shorthand parse');
  assert.equal(counters.color + counters.length, 0, 'opacity-only sampling must not call color/length kernels');
  assert.equal(opacityOut.opacity, 0.5);

  // Color sampling resolves the provider and calls the color kernel.
  providerCalls = 0;
  counters.color = 0;
  const colorOut = withProvider(providerFn, () => sampleColor('red'));
  assert.ok(providerCalls > 0, 'color sampling must resolve the value core provider');
  assert.ok(counters.color > 0, 'color sampling must call the color kernel when bound');
  assert.deepEqual(colorOut.color, [1, 0, 0, 1]);

  // Length sampling resolves the provider and calls the length kernel.
  providerCalls = 0;
  counters.length = 0;
  const lengthOut = withProvider(providerFn, () => sampleBorderWidth('12px'));
  assert.ok(providerCalls > 0, 'length sampling must resolve the value core provider');
  assert.ok(counters.length > 0, 'length sampling must call the length kernel when bound');
  assert.equal(lengthOut.borderWidth, 12);

  // Provider function resolving to null -> fail-closed ValueCoreAdapterError, zero kernel calls.
  counters.color = 0;
  counters.length = 0;
  assertUnboundFailsClosed(() => sampleColor('red'), 'null-resolving provider color');
  assertUnboundFailsClosed(() => sampleBorderWidth('1.5em'), 'null-resolving provider length');
  assert.equal(counters.color, 0, 'null-resolving provider color must never call the kernel');
  assert.equal(counters.length, 0, 'null-resolving provider length must never call the kernel');

  // Unbound module provider: fail-closed ValueCoreAdapterError, zero kernel calls.
  counters.color = 0;
  counters.length = 0;
  assertUnboundFailsClosed(() => sampleColor('rebeccapurple'), 'unbound rebeccapurple');
  assertUnboundFailsClosed(() => sampleBorderWidth('calc(10px + 20px)'), 'unbound calc border-width');
  assertUnboundFailsClosed(() => sampleRadius('8px'), 'unbound radius');
  assert.equal(counters.color + counters.length, 0, 'unbound color/length sampling must never call the kernel');
  assert.equal(getValueCoreAdapterProvider(), INITIAL_PROVIDER);
});

// ---------------------------------------------------------------------------
// 6. Export surface unchanged
// ---------------------------------------------------------------------------

test('M544 render-plan-anim-records export surface is unchanged', () => {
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
