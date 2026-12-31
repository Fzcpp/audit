/**
 * M544: animated color and length parsing in render-plan-anim-records routes
 * through the value core adapter (`resolveValueCoreAdapter().parseColor` /
 * `.parseLength`) and fails closed with `ValueCoreAdapterError` when no
 * provider is bound (no values.mjs oracle fallback in production).
 *
 * Self-contained (no cargo, never skipped): instantiates the committed
 * `crates/audit-core/dist-v5/audit_core.wasm` and drives the public
 * `sampleAnimatedStyle` surface:
 *   1. bound kernel vs values.mjs oracle (imported in this test only) parity
 *      across 50+ color cases (all 149 named colors, hex/rgb/hsl/hwb/lab/oklch/
 *      color/color-mix, invalid CSS) plus unbound fail-closed checks;
 *   2. bound kernel vs values.mjs oracle parity across 40+ length cases
 *      (border-width + radius, all unit families, calc/min/max/clamp, keywords,
 *      invalid CSS) plus unbound fail-closed checks;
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
import {
  NAMED_COLORS,
  parseColor as oracleParseColor,
  parseLength as oracleParseLength,
  resolveLength as oracleResolveLength,
  splitValueTokens,
} from '../../src/air-style/values.mjs';
import * as animRecords from '../../src/air-runtime/render-plan-anim-records.mjs';
import { sampleAnimatedStyle } from '../../src/air-runtime/render-plan-anim-records.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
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

function assertColorResultParity(bound, unbound, label) {
  assert.equal(bound === null, unbound === null, `${label}: null-result parity (bound=${JSON.stringify(bound)}, unbound=${JSON.stringify(unbound)})`);
  const b = colorOf(bound);
  const u = colorOf(unbound);
  if (u === null) {
    assert.equal(b, null, `${label}: bound must also omit color`);
    return;
  }
  assert.ok(Array.isArray(b) && b.length === 4, `${label}: bound color must be a 4-array, got ${JSON.stringify(bound)}`);
  for (let i = 0; i < 4; i += 1) assertClose(b[i], u[i], `${label}[${i}]`);
}

function assertColorArrayClose(actual, expected, label, eps = 1e-5) {
  assert.ok(Array.isArray(actual) && Array.isArray(expected) && actual.length === 4 && expected.length === 4, `${label}: expected 4-arrays`);
  for (let i = 0; i < 4; i += 1) assertClose(actual[i], expected[i], `${label}[${i}]`, eps);
}

function borderWidthOf(result) {
  return result && typeof result.borderWidth === 'number' ? result.borderWidth : null;
}

function assertBorderWidthParity(bound, unbound, label) {
  assert.equal(bound === null, unbound === null, `${label}: null-result parity (bound=${JSON.stringify(bound)}, unbound=${JSON.stringify(unbound)})`);
  const b = borderWidthOf(bound);
  const u = borderWidthOf(unbound);
  if (u === null) {
    assert.equal(b, null, `${label}: bound must also omit borderWidth`);
    return;
  }
  assertClose(b, u, `${label}: borderWidth`, 1e-5);
  for (const arr of [bound.borderWidths, unbound.borderWidths]) {
    assert.ok(Array.isArray(arr) && arr.length === 4, `${label}: borderWidths must be a 4-tuple`);
  }
  for (let i = 0; i < 4; i += 1) assertClose(bound.borderWidths[i], unbound.borderWidths[i], `${label}: borderWidths[${i}]`);
}

function radiusOf(result) {
  return result && Array.isArray(result.radius) ? result.radius : null;
}

function assertRadiusParity(bound, unbound, label) {
  assert.equal(bound === null, unbound === null, `${label}: null-result parity (bound=${JSON.stringify(bound)}, unbound=${JSON.stringify(unbound)})`);
  const b = radiusOf(bound);
  const u = radiusOf(unbound);
  if (u === null) {
    assert.equal(b, null, `${label}: bound must also omit radius`);
    return;
  }
  assert.ok(Array.isArray(b) && b.length === 4, `${label}: bound radius must be a 4-tuple`);
  for (let i = 0; i < 4; i += 1) assertClose(b[i], u[i], `${label}: radius[${i}]`);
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

const LENGTH_CTX = Object.freeze({
  parentFontSize: 20,
  rootFontSize: 10,
  viewport: Object.freeze({ width: 800, height: 600 }),
  percentBase: 800,
});

function clamp01(v) {
  return v < 0 ? 0 : (v > 1 ? 1 : v);
}

function oracleColorResult(raw, currentColor = null) {
  const parsed = oracleParseColor(raw, currentColor);
  if (!parsed) return null;
  return { color: [clamp01(parsed.r), clamp01(parsed.g), clamp01(parsed.b), clamp01(parsed.a)] };
}

function firstTrblToken(raw) {
  if (typeof raw !== 'string') return undefined;
  const flat = splitValueTokens(raw.trim());
  if (flat.length < 1 || flat.length > 4 || flat.includes('/')) return undefined;
  return flat[0];
}

function oracleLengthPx(token) {
  const t = String(token).trim().toLowerCase();
  if (t === 'thin') return 1;
  if (t === 'medium') return 3;
  if (t === 'thick') return 5;
  const len = oracleParseLength(t);
  const px = len ? oracleResolveLength(len, LENGTH_CTX) : null;
  return px !== null && Number.isFinite(px) ? Math.max(0, px) : null;
}

function oracleBorderWidthResult(raw) {
  const token = firstTrblToken(raw);
  if (token === undefined) return null;
  const px = oracleLengthPx(token);
  if (px === null) return null;
  return { borderWidth: px, borderWidths: [px, px, px, px] };
}

function oracleRadiusResult(raw) {
  if (typeof raw === 'string' && raw.includes('%')) return null;
  const token = firstTrblToken(raw);
  if (token === undefined) return null;
  const px = oracleLengthPx(token);
  if (px === null) return null;
  return { radius: [px, px, px, px] };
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
// 1. Bound kernel vs values.mjs oracle color parity (50+ cases) + unbound fail-closed
// ---------------------------------------------------------------------------

test('M544 bound kernel vs oracle: animated color parity across named/hex/functional/invalid CSS (149 named colors), unbound fail-closed', () => {
  const namedNames = Object.keys(NAMED_COLORS);
  assert.ok(namedNames.length >= 149, `expected 149 named colors in values.mjs NAMED_COLORS, saw ${namedNames.length}`);

  const extraCases = [
    '#f00', '#ff0000', '#FF0000', '#0f0', '#00ff00', '#00f', '#abc', '#aabbcc', '#FFEEDD', '#123456',
    '#ff000080', '#11223344', '#0000', '#ffff', '#80808080',
    'rgb(255, 0, 0)', 'rgb(100%, 0%, 0%)', 'rgba(10, 20, 30, 0.5)', 'rgb(255 0 0)', 'rgb(255 0 0 / 0.5)',
    'rgb( 255 , 0 , 0 )', 'rgb(300, -10, 0)',
    'hsl(120, 50%, 50%)', 'hsla(240, 100%, 50%, 0.5)', 'hsl(0 100% 50%)', 'hsl(0 100% 50% / 25%)',
    'hwb(120 20% 30%)', 'oklch(0.6 0.1 120)', 'lab(50% 20 30)', 'color(srgb 1 0 0)',
    'color-mix(in srgb, red 50%, blue 50%)',
    ' RED ', 'Red', ' RED', ' ',
    'not-a-color', 'garbage', '#zzz', 'rgb(1, 2', '', '   ', 'rgb()', '  ???  ',
  ];
  const colorCases = [...namedNames, ...extraCases];
  assert.ok(colorCases.length >= 50, `expected >= 50 color cases, saw ${colorCases.length}`);

  for (const raw of colorCases) {
    counters.color = 0;
    const bound = withProvider(countingAdapter, () => sampleColor(raw));
    const boundCalls = counters.color;

    const oracle = oracleColorResult(raw);
    assertColorResultParity(bound, oracle, `color ${JSON.stringify(raw)}`);

    if (raw.trim() !== '') {
      assert.ok(boundCalls > 0, `bound color ${JSON.stringify(raw)} must reach the color kernel (calls=${boundCalls})`);
    }
    assertUnboundFailsClosed(() => sampleColor(raw), `unbound color ${JSON.stringify(raw)}`);
  }

  // Invalid CSS (kernel status 1/2 -> adapter null) matches the values.mjs oracle null result.
  for (const bad of ['not-a-color', 'garbage', '#zzz', 'rgb(1, 2', '', '   ', 'rgb()']) {
    counters.color = 0;
    const bound = withProvider(countingAdapter, () => sampleColor(bad));
    assert.ok(counters.color > 0, `invalid color ${JSON.stringify(bad)} must still be evaluated by the kernel`);
    assert.equal(bound, null, `invalid color ${JSON.stringify(bad)} -> null`);
    assert.equal(oracleColorResult(bad), null, `oracle invalid color ${JSON.stringify(bad)} -> null`);
  }

  // Sanity anchors on the public output shape.
  assert.deepEqual(withProvider(realAdapter(), () => sampleColor('red')).color, [1, 0, 0, 1]);
  assert.deepEqual(oracleColorResult('red').color, [1, 0, 0, 1]);
  assertColorArrayClose(
    withProvider(realAdapter(), () => sampleColor('rebeccapurple')).color,
    [0.4, 0.2, 0.6, 1],
    'rebeccapurple anchor',
  );
});

// ---------------------------------------------------------------------------
// 2. Bound kernel vs values.mjs oracle length parity (40+ cases) + unbound fail-closed
// ---------------------------------------------------------------------------

test('M544 bound kernel vs oracle: animated border-width and border-radius length parity (40+ cases), unbound fail-closed', () => {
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
  assert.ok(lengthCases.length >= 40, `expected >= 40 length cases, saw ${lengthCases.length}`);

  for (const raw of lengthCases) {
    counters.length = 0;
    const bound = withProvider(countingAdapter, () => sampleBorderWidth(raw));
    assert.ok(counters.length > 0, `bound border-width ${JSON.stringify(raw)} must reach the length kernel (calls=${counters.length})`);

    assertBorderWidthParity(bound, oracleBorderWidthResult(raw), `border-width ${JSON.stringify(raw)}`);
    assertUnboundFailsClosed(() => sampleBorderWidth(raw), `unbound border-width ${JSON.stringify(raw)}`);
  }

  // Border-width keywords short-circuit before the adapter (pre-existing).
  for (const [keyword, px] of [['thin', 1], ['medium', 3], ['thick', 5]]) {
    counters.length = 0;
    const bound = withProvider(countingAdapter, () => sampleBorderWidth(keyword));
    assert.equal(counters.length, 0, `border-width ${keyword} keyword short-circuits before the adapter`);
    assert.equal(bound.borderWidth, px, `border-width ${keyword} -> ${px}px`);
    assertBorderWidthParity(bound, oracleBorderWidthResult(keyword), `border-width ${keyword}`);
  }

  // Empty/whitespace border-width is dropped by the TRBL expander before any parse (pre-existing).
  for (const empty of ['', '   ']) {
    counters.length = 0;
    const bound = withProvider(countingAdapter, () => sampleBorderWidth(empty));
    assert.equal(counters.length, 0, `empty border-width ${JSON.stringify(empty)} never reaches parseLength`);
    assert.equal(bound, null, `empty border-width ${JSON.stringify(empty)} -> null`);
    assert.equal(bound, oracleBorderWidthResult(empty));
  }

  // Border-radius routes through the same parseLength call site (TRBL top token representative).
  const radiusCases = ['8px', '1.5em', '2rem', 'calc(10px + 2px)', '0', '0px', '1ch', '2vw', '3vh', 'garbage', '-5px', '0.5rem'];
  for (const raw of radiusCases) {
    counters.length = 0;
    const bound = withProvider(countingAdapter, () => sampleRadius(raw));
    assert.ok(counters.length > 0, `bound border-radius ${JSON.stringify(raw)} must reach the length kernel`);
    assertRadiusParity(bound, oracleRadiusResult(raw), `border-radius ${JSON.stringify(raw)}`);
    assertUnboundFailsClosed(() => sampleRadius(raw), `unbound border-radius ${JSON.stringify(raw)}`);
  }
  // Percentage radii fail closed in the caller before the adapter (no box base).
  for (const pct of ['50%', '100%']) {
    counters.length = 0;
    const bound = withProvider(countingAdapter, () => sampleRadius(pct));
    assert.equal(counters.length, 0, `percentage border-radius ${pct} is rejected before parseLength`);
    assert.equal(bound, null);
    assert.equal(bound, oracleRadiusResult(pct));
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

test('M544 currentColor: { currentColor } option object reaches the kernel and bound currentColor matches oracle; unbound fails closed', () => {
  const seenArgs = [];
  const capturing = wrapExports({
    air_style_value_parse_color: (...args) => {
      seenArgs.push(args.slice(2));
      return realExports.air_style_value_parse_color(...args);
    },
  });
  const capturingAdapter = createValueCoreAdapter({ exports: capturing, memory: realMemory });
  const staticColor = [0.25, 0.5, 0.75, 0.5];
  const staticCcObject = { r: staticColor[0], g: staticColor[1], b: staticColor[2], a: staticColor[3] };

  // Concrete object currentColor context -> kernel hasCurrent=1 + channels.
  seenArgs.length = 0;
  const bound = withProvider(capturingAdapter, () => sampleColor('currentColor', { color: staticColor }));
  assert.ok(seenArgs.length >= 1, 'currentColor sampling must reach the color kernel');
  assert.deepEqual(seenArgs[0], [1, 0.25, 0.5, 0.75, 0.5], 'parseColor kernel args must be [hasCurrent, r, g, b, a]');
  const oracleCc = oracleColorResult('currentColor', staticCcObject);
  assertColorResultParity(bound, oracleCc, 'currentColor with static color (bound vs values.mjs oracle)');
  assertColorArrayClose(colorOf(bound), staticColor, 'bound currentColor resolves to static color');
  assertUnboundFailsClosed(
    () => sampleColor('currentColor', { color: staticColor }),
    'unbound currentColor with static color',
  );

  // No usable currentColor context -> hasCurrent=0, null result matching oracle.
  seenArgs.length = 0;
  const boundNone = withProvider(capturingAdapter, () => sampleColor('currentColor'));
  assert.equal(boundNone, null, 'unbound-context currentColor -> null');
  assert.equal(oracleColorResult('currentColor', null), null, 'oracle without currentColor context -> null');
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
  const oracleRgb = oracleParseColor('rgb(10, 20, 30)');
  assert.ok(oracleRgb, 'oracle parses rgb(10, 20, 30)');
  assertColorArrayClose(boundTwo.color, [oracleRgb.r, oracleRgb.g, oracleRgb.b, oracleRgb.a], 'two-pass color vs oracle');
  const oracleCcBg = oracleParseColor('currentColor', oracleRgb);
  assert.ok(oracleCcBg, 'oracle resolves currentColor against animated color');
  assertColorArrayClose(boundTwo.bgColor, [oracleCcBg.r, oracleCcBg.g, oracleCcBg.b, oracleCcBg.a], 'two-pass bgColor vs oracle');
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
  const oracleBorderCc = oracleColorResult('currentColor', staticCcObject);
  assertColorArrayClose(boundBorder.borderColor, oracleBorderCc.color, 'border-color currentColor vs oracle');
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
