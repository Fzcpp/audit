/**
 * M55 KT02: kernel-only verification of CSS `filter` and shadow-list parsing
 * on the committed unified core artifact `crates/audit-core/dist/audit_core.wasm`.
 *
 * Three independent kernel surfaces are exercised without importing any JS
 * value or style resolver oracle:
 *   1. direct wasm export calls (`air_style_value_parse_filter` stride 44,
 *      `air_style_value_parse_shadow_list` stride 40) with staged UTF-8 input
 *      and fresh `DataView` views created after each call (memory may grow);
 *   2. `createValueCoreAdapter({ exports, memory })` bound through
 *      `setValueCoreAdapterProvider` (restored in `finally`);
 *   3. the public composite/group-layer/facade consumers:
 *      `parseCssFilter`, `parseCssFilterChain`, `buildFilterState`,
 *      `buildFilterMatrix`, `filterMatrixFor` (`src/air-composite/filters.mjs`),
 *      `parseShadowOutset` / `parseShadowOutsetInput` / `filterBlurOutset`
 *      (`src/air-composite/group-layer.mjs`) and `createStyleKernelResolver`
 *      (`src/air-style/kernel-resolver.mjs`).
 *
 * All numeric expectations are literal values derived from CSS spec semantics
 * (filter function unit conversions, 3x3 colour matrices, length unit
 * resolution, shadow grammar) with f32 tolerance 1e-4. Negative/fail-closed
 * cases pin typed errors and non-zero kernel statuses; no assertion is
 * weakened to hide a kernel defect.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  VALUE_CORE_ADAPTER_ERROR,
  VALUE_CORE_ADAPTER_ABI_VERSION,
  VALUE_CORE_FILTER_KIND,
  VALUE_CORE_STRIDE,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  resolveValueCoreAdapter,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  buildFilterMatrix,
  buildFilterState,
  filterMatrixFor,
  parseCssFilter,
  parseCssFilterChain,
} from '../../src/air-composite/filters.mjs';
import {
  filterBlurOutset,
  parseShadowOutset,
  parseShadowOutsetInput,
} from '../../src/air-composite/group-layer.mjs';
import {
  STYLE_KERNEL_RESOLVER_ERROR,
  StyleKernelResolverError,
} from '../../src/air-style/kernel-common.mjs';
import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { doc, el } from '../air-style/helpers.mjs';

const WASM_PATH = fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const FILTER_EXPORT = 'air_style_value_parse_filter';
const SHADOW_EXPORT = 'air_style_value_parse_shadow_list';
const FILTER_STRIDE = VALUE_CORE_STRIDE.filter;
const SHADOW_STRIDE = 40;
const NO_TEXT = 0xffffffff;
const EPS = 1e-4;

const wasmBytes = new Uint8Array(readFileSync(WASM_PATH));
const wasmModule = new WebAssembly.Module(wasmBytes);
const wasmExports = new WebAssembly.Instance(wasmModule, {}).exports;
const wasmMemory = wasmExports.memory;
const adapter = createValueCoreAdapter({ exports: wasmExports, memory: wasmMemory });
const INITIAL_PROVIDER = getValueCoreAdapterProvider();
const encoder = new TextEncoder();
const decoder = new TextDecoder();

test.afterEach(() => {
  setValueCoreAdapterProvider(INITIAL_PROVIDER);
});

function close(actual, expected, label, eps = EPS) {
  assert.equal(typeof actual, 'number', `${label}: expected number, got ${typeof actual}`);
  assert.ok(Number.isFinite(actual), `${label}: expected finite number, got ${actual}`);
  assert.ok(
    Math.abs(actual - expected) <= eps * Math.max(1, Math.abs(expected)),
    `${label}: expected ${expected} (+/-${eps}), got ${actual}`,
  );
}

function withAdapterProvider(binding, fn) {
  const previous = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(binding);
  try {
    return fn();
  } finally {
    setValueCoreAdapterProvider(previous);
  }
}

function stageInput(text) {
  const encoded = encoder.encode(text);
  const ptr = wasmExports.air_style_input_ensure(encoded.length) >>> 0;
  assert.notEqual(ptr, 0, `air_style_input_ensure(${encoded.length}) must return a non-null pointer`);
  assert.equal(ptr % 4, 0, 'staged input pointer must be 4-byte aligned');
  new Uint8Array(wasmMemory.buffer, ptr, encoded.length).set(encoded);
  return { ptr, len: encoded.length };
}

function readFilterRecords(count) {
  assert.ok(count >= 0 && count <= 1024, `filter count ${count} out of range`);
  if (count === 0) return [];
  const ptr = wasmExports.air_style_value_result_ptr() >>> 0;
  assert.notEqual(ptr, 0, 'filter result pointer must be non-null for non-empty results');
  assert.equal(ptr % 4, 0, 'filter result pointer must be 4-byte aligned');
  const textPtr = wasmExports.air_style_value_text_ptr() >>> 0;
  const textLen = wasmExports.air_style_value_text_len() >>> 0;
  const buffer = wasmMemory.buffer;
  assert.ok(ptr + count * FILTER_STRIDE <= buffer.byteLength, 'filter records must fit in wasm memory');
  const textBytes = textLen > 0 ? new Uint8Array(buffer, textPtr, textLen).slice() : new Uint8Array(0);
  const view = new DataView(buffer, ptr, count * FILTER_STRIDE);
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const base = i * FILTER_STRIDE;
    const urlOff = view.getUint32(base + 36, true);
    const urlLen = view.getUint32(base + 40, true);
    const url = urlOff === NO_TEXT || urlLen === 0
      ? null
      : decoder.decode(textBytes.subarray(urlOff, urlOff + urlLen));
    out.push({
      kind: view.getUint32(base, true),
      value: view.getFloat32(base + 4, true),
      offsetX: view.getFloat32(base + 8, true),
      offsetY: view.getFloat32(base + 12, true),
      blur: view.getFloat32(base + 16, true),
      r: view.getFloat32(base + 20, true),
      g: view.getFloat32(base + 24, true),
      b: view.getFloat32(base + 28, true),
      a: view.getFloat32(base + 32, true),
      urlOff,
      urlLen,
      url,
    });
  }
  return out;
}

function callFilterExport(text, extras) {
  const { ptr, len } = stageInput(text);
  const status = wasmExports[FILTER_EXPORT](ptr, len, ...extras) >>> 0;
  return {
    status,
    errorCode: wasmExports.air_style_value_error_code() >>> 0,
    count: wasmExports.air_style_value_result_count() >>> 0,
    stride: wasmExports.air_style_value_result_stride() >>> 0,
  };
}

function readShadowRecords(count) {
  assert.ok(count >= 0 && count <= 256, `shadow count ${count} out of range`);
  if (count === 0) return [];
  const ptr = wasmExports.air_style_value_result_ptr() >>> 0;
  assert.notEqual(ptr, 0, 'shadow result pointer must be non-null for non-empty results');
  assert.equal(ptr % 4, 0, 'shadow result pointer must be 4-byte aligned');
  const buffer = wasmMemory.buffer;
  assert.ok(ptr + count * SHADOW_STRIDE <= buffer.byteLength, 'shadow records must fit in wasm memory');
  const view = new DataView(buffer, ptr, count * SHADOW_STRIDE);
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const base = i * SHADOW_STRIDE;
    out.push({
      offsetX: view.getFloat32(base, true),
      offsetY: view.getFloat32(base + 4, true),
      blur: view.getFloat32(base + 8, true),
      spread: view.getFloat32(base + 12, true),
      r: view.getFloat32(base + 16, true),
      g: view.getFloat32(base + 20, true),
      b: view.getFloat32(base + 24, true),
      a: view.getFloat32(base + 28, true),
      flags: view.getUint32(base + 32, true),
      reserved: view.getUint32(base + 36, true),
    });
  }
  return out;
}

function callShadowExport(text, extras) {
  const { ptr, len } = stageInput(text);
  const status = wasmExports[SHADOW_EXPORT](ptr, len, ...extras) >>> 0;
  return {
    status,
    errorCode: wasmExports.air_style_value_error_code() >>> 0,
    count: wasmExports.air_style_value_result_count() >>> 0,
    stride: wasmExports.air_style_value_result_stride() >>> 0,
  };
}

function apr1FromRules(rules) {
  return encodePrecompiledRules({
    version: 1,
    rules: rules.map((rule, index) => {
      const ast = parseSelectorList(rule.selector);
      return {
        selector: ast,
        declarations: Object.entries(rule.declarations).map(([prop, value]) => ({
          prop,
          value: String(value),
          important: false,
        })),
        media: null,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
}

function makeFacade(rules, binding = { exports: wasmExports, memory: wasmMemory }) {
  return createStyleKernelResolver({
    ...binding,
    precompiledRules: apr1FromRules(rules),
  });
}

function wrapExports(overrides = {}) {
  // `WebAssembly.Instance.exports` properties are non-writable and
  // non-configurable, so a plain spread object shadows the chosen exports
  // while forwarding everything else to the real instance.
  const wrapped = { ...wasmExports };
  for (const [name, fn] of Object.entries(overrides)) {
    wrapped[name] = fn;
  }
  return wrapped;
}

// ---------------------------------------------------------------------------
// Artifact / ABI sanity
// ---------------------------------------------------------------------------

test('dist artifact exports the value filter and shadow-list ABI surface', () => {
  assert.deepEqual(Array.from(wasmBytes.slice(0, 8)), [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  assert.equal(WebAssembly.Module.imports(wasmModule).length, 0, 'dist core must have zero imports');
  const names = WebAssembly.Module.exports(wasmModule).map((entry) => entry.name);
  assert.equal(names.length, 325, 'dist core exposes exactly 325 exports');
  for (const name of [
    'memory',
    'air_core_abi_version',
    'air_style_abi_version',
    'air_style_value_abi_version',
    FILTER_EXPORT,
    SHADOW_EXPORT,
    'air_style_value_result_ptr',
    'air_style_value_result_count',
    'air_style_value_result_stride',
    'air_style_value_text_ptr',
    'air_style_value_text_len',
    'air_style_value_error_code',
    'air_style_input_ensure',
    'air_style_input_ptr',
  ]) {
    assert.ok(names.includes(name), `dist must export ${name}`);
  }
  assert.equal(wasmExports.air_core_abi_version(), 5, 'unified core ABI version is 5');
  assert.equal(wasmExports.air_style_abi_version(), 1, 'style namespace ABI version is 1');
  assert.equal(wasmExports.air_style_value_abi_version(), VALUE_CORE_ADAPTER_ABI_VERSION, 'values ABI version is 1');
  assert.equal(typeof wasmExports[FILTER_EXPORT], 'function');
  assert.equal(typeof wasmExports[SHADOW_EXPORT], 'function');
  const descriptor = Object.getOwnPropertyDescriptor(wasmExports, FILTER_EXPORT);
  assert.equal(descriptor.writable, false, 'wasm export properties are non-writable (fault wrappers must shadow)');
  assert.equal(descriptor.configurable, false, 'wasm export properties are non-configurable');
  assert.equal(FILTER_STRIDE, 44, 'filter record stride is 44 bytes (11 words)');
  assert.equal(SHADOW_STRIDE, 40, 'shadow record stride is 40 bytes (10 words)');
});

// ---------------------------------------------------------------------------
// Direct wasm export: filter records
// ---------------------------------------------------------------------------

test('direct air_style_value_parse_filter decodes colour matrices, drop-shadow, url and currentColor', () => {
  // viewport 800x600, parent font 16, root font 16, currentColor = rgba(0.25, 0.5, 0.75, 1)
  const extras = [0.25, 0.5, 0.75, 1, 16, 16, 800, 600];
  const result = callFilterExport(
    'blur(10vw) drop-shadow(2vw 3vh 4px currentColor) url("icon.svg")',
    extras,
  );
  assert.equal(result.status, 0, 'valid filter chain returns status 0');
  assert.equal(result.errorCode, 0, 'error slot mirrors status 0');
  assert.equal(result.count, 3, 'three filter steps recorded');
  assert.equal(result.stride, FILTER_STRIDE, 'filter stride 44');
  const records = readFilterRecords(result.count);

  // 10vw of 800px = 80px
  assert.equal(records[0].kind, VALUE_CORE_FILTER_KIND.BLUR, 'step 0 is blur kind 1');
  close(records[0].value, 80, 'blur(10vw)');
  assert.equal(records[0].urlOff, NO_TEXT, 'non-url record carries no text span');

  // drop-shadow: 2vw = 16px, 3vh = 18px, blur 4px, color = currentColor
  assert.equal(records[1].kind, VALUE_CORE_FILTER_KIND.DROP_SHADOW, 'step 1 is drop-shadow kind 11');
  close(records[1].offsetX, 16, 'drop-shadow offsetX 2vw of 800');
  close(records[1].offsetY, 18, 'drop-shadow offsetY 3vh of 600');
  close(records[1].blur, 4, 'drop-shadow blur');
  close(records[1].r, 0.25, 'drop-shadow color.r currentColor');
  close(records[1].g, 0.5, 'drop-shadow color.g currentColor');
  close(records[1].b, 0.75, 'drop-shadow color.b currentColor');
  close(records[1].a, 1, 'drop-shadow color.a currentColor');
  assert.equal(records[1].urlOff, NO_TEXT, 'drop-shadow record carries no url span');

  // url: quoted URL text lands in the auxiliary text buffer, span offset 0 len 8
  assert.equal(records[2].kind, VALUE_CORE_FILTER_KIND.URL, 'step 2 is url kind 10');
  assert.equal(records[2].url, 'icon.svg', 'quoted url() is unquoted in the text pool');
  assert.equal(records[2].urlOff, 0, 'url span starts at text offset 0');
  assert.equal(records[2].urlLen, 8, 'url span length is 8 bytes');

  // 400deg hue-rotate is not normalized per Filter Effects 6.1
  const hue = callFilterExport('hue-rotate(400deg)', extras);
  assert.equal(hue.status, 0);
  const hueRecords = readFilterRecords(hue.count);
  assert.equal(hueRecords[0].kind, VALUE_CORE_FILTER_KIND.HUE_ROTATE, 'hue-rotate kind 9');
  close(hueRecords[0].value, 400, 'hue-rotate(400deg) stays unnormalized');
});

// ---------------------------------------------------------------------------
// Direct wasm export: shadow records
// ---------------------------------------------------------------------------

test('direct air_style_value_parse_shadow_list decodes multi-layer geometry, inset flag and colour', () => {
  const extras = [0, 0, 0, 0, 0, 16, 16, 800, 600];
  const result = callShadowExport(
    '2px 3px 4px 5px rgba(10, 20, 30, 0.5), inset -1px -2px 0 5px red',
    extras,
  );
  assert.equal(result.status, 0, 'valid shadow list returns status 0');
  assert.equal(result.errorCode, 0, 'error slot mirrors status 0');
  assert.equal(result.count, 2, 'two shadow layers recorded');
  assert.equal(result.stride, SHADOW_STRIDE, 'shadow stride 40');
  const records = readShadowRecords(result.count);

  // layer 0: 2px 3px 4px 5px rgba(10, 20, 30, 0.5)
  close(records[0].offsetX, 2, 'layer0 offsetX');
  close(records[0].offsetY, 3, 'layer0 offsetY');
  close(records[0].blur, 4, 'layer0 blur');
  close(records[0].spread, 5, 'layer0 spread');
  close(records[0].r, 10 / 255, 'layer0 color.r 10/255');
  close(records[0].g, 20 / 255, 'layer0 color.g 20/255');
  close(records[0].b, 30 / 255, 'layer0 color.b 30/255');
  close(records[0].a, 0.5, 'layer0 color.a');
  assert.equal(records[0].flags, 0, 'layer0 inset flag clear');
  assert.equal(records[0].reserved, 0, 'layer0 reserved word zero');

  // layer 1: inset -1px -2px 0 5px red
  close(records[1].offsetX, -1, 'layer1 offsetX negative');
  close(records[1].offsetY, -2, 'layer1 offsetY negative');
  close(records[1].blur, 0, 'layer1 blur omitted->0');
  close(records[1].spread, 5, 'layer1 spread');
  close(records[1].r, 1, 'layer1 red r');
  close(records[1].g, 0, 'layer1 red g');
  close(records[1].b, 0, 'layer1 red b');
  close(records[1].a, 1, 'layer1 red a');
  assert.equal(records[1].flags, 1, 'layer1 inset flag set');
  assert.equal(records[1].reserved, 0, 'layer1 reserved word zero');

  // unit resolution: parent 20px, root 10px, viewport 800x600
  const units = callShadowExport('1em 2rem 3vw 4vh black', [0, 0, 0, 0, 0, 20, 10, 800, 600]);
  assert.equal(units.status, 0);
  const unitRecords = readShadowRecords(units.count);
  close(unitRecords[0].offsetX, 20, '1em * 20px parent');
  close(unitRecords[0].offsetY, 20, '2rem * 10px root');
  close(unitRecords[0].blur, 24, '3vw * 800px = 24px');
  close(unitRecords[0].spread, 24, '4vh * 600px = 24px');

  // `none` yields count 0 / status 0; empty input yields status 1
  const none = callShadowExport('none', extras);
  assert.equal(none.status, 0);
  assert.equal(none.count, 0, 'none yields zero layers');
  const empty = callShadowExport('', extras);
  assert.equal(empty.status, 1, 'empty shadow text is kernel status 1 (EMPTY)');
  assert.equal(empty.errorCode, 1, 'error slot mirrors status 1');
});

// ---------------------------------------------------------------------------
// Adapter: filter parsing values and CSS spec unit conversions
// ---------------------------------------------------------------------------

test('value-core adapter parseFilterList matches CSS spec unit conversions and clamping', () => {
  const vp = { width: 1000, height: 500 };
  const lctx = { parentFontSize: 20, rootFontSize: 10, viewport: vp };

  // Relative + viewport lengths: em=20, rem=10, vw=10, vh=5, ch=0.5*20=10
  const units = adapter.parseFilterList('blur(2em) blur(2rem) blur(2vw) blur(2vh) blur(2ch)', { lengthCtx: lctx });
  assert.deepEqual(
    units.map((step) => step.type),
    ['blur', 'blur', 'blur', 'blur', 'blur'],
  );
  const expectedUnits = [40, 20, 20, 10, 20];
  for (let i = 0; i < expectedUnits.length; i += 1) {
    close(units[i].value, expectedUnits[i], `relative blur unit [${i}]`);
  }

  // Angle units: 0.5turn = 180deg, 200grad = 180deg, pi rad ~= 90deg
  close(adapter.parseFilterList('hue-rotate(0.5turn)')[0].value, 180, 'hue-rotate(0.5turn)');
  close(adapter.parseFilterList('hue-rotate(200grad)')[0].value, 180, 'hue-rotate(200grad)');
  close(adapter.parseFilterList('hue-rotate(1.5707963rad)')[0].value, 90, 'hue-rotate(pi/2 rad)', 1e-3);

  // Percentage-vs-number forms for colour adjustment functions
  const chain = adapter.parseFilterList(
    'blur(4px) brightness(150%) contrast(200%) grayscale(0.5) invert(25%) opacity(0.4) saturate(2) sepia(0.25) hue-rotate(90deg)',
    { lengthCtx: lctx },
  );
  assert.deepEqual(
    chain.map((step) => step.type),
    ['blur', 'brightness', 'contrast', 'grayscale', 'invert', 'opacity', 'saturate', 'sepia', 'hue-rotate'],
  );
  close(chain[0].value, 4, 'blur(4px)');
  close(chain[1].value, 1.5, 'brightness(150%) -> 1.5');
  close(chain[2].value, 2, 'contrast(200%) -> 2');
  close(chain[3].value, 0.5, 'grayscale(0.5)');
  close(chain[4].value, 0.25, 'invert(25%) -> 0.25');
  close(chain[5].value, 0.4, 'opacity(0.4)');
  close(chain[6].value, 2, 'saturate(2)');
  close(chain[7].value, 0.25, 'sepia(0.25)');
  close(chain[8].value, 90, 'hue-rotate(90deg)');

  // Clamping above 1 for grayscale / sepia / invert per Filter Effects 6.1
  close(adapter.parseFilterList('grayscale(2)')[0].value, 1, 'grayscale(2) clamps to 1');
  close(adapter.parseFilterList('grayscale(200%)')[0].value, 1, 'grayscale(200%) clamps to 1');

  // drop-shadow with currentColor object and viewport lengths
  const drop = adapter.parseFilterList('drop-shadow(2vw 3vh 4px currentColor)', {
    currentColor: { r: 0.25, g: 0.5, b: 0.75, a: 1 },
    lengthCtx: { viewport: { width: 800, height: 600 } },
  });
  assert.equal(drop.length, 1);
  assert.equal(drop[0].type, 'drop-shadow');
  close(drop[0].offsetX, 16, 'drop-shadow 2vw of 800');
  close(drop[0].offsetY, 18, 'drop-shadow 3vh of 600');
  close(drop[0].blur, 4, 'drop-shadow blur');
  close(drop[0].color.r, 0.25, 'drop-shadow currentColor r');
  close(drop[0].color.g, 0.5, 'drop-shadow currentColor g');
  close(drop[0].color.b, 0.75, 'drop-shadow currentColor b');
  close(drop[0].color.a, 1, 'drop-shadow currentColor a');

  // url() and `none`
  assert.deepEqual(adapter.parseFilterList('url("icon.svg")'), [{ type: 'url', url: 'icon.svg' }]);
  assert.deepEqual(adapter.parseFilterList('none'), []);
  assert.deepEqual(adapter.parseFilterList('none', { strict: true }), []);
  // omitted blur() argument defaults to 0px
  assert.deepEqual(adapter.parseFilterList('blur()'), [{ type: 'blur', value: 0 }]);
  // case-insensitive function names and units
  assert.deepEqual(adapter.parseFilterList('BLUR(2PX)'), [{ type: 'blur', value: 2 }]);
});

// ---------------------------------------------------------------------------
// Adapter: shadow-list parsing values
// ---------------------------------------------------------------------------

test('value-core adapter parseShadowList resolves colours, units, currentColor and layer order', () => {
  const lctx = { parentFontSize: 20, rootFontSize: 10, viewport: { width: 1000, height: 500 } };

  // relative / viewport units: 1em=20, 2rem=20, 3vw=30, 4vh=20
  const units = adapter.parseShadowList('1em 2rem 3vw 4vh black', { lengthCtx: lctx });
  assert.equal(units.length, 1);
  close(units[0].offsetX, 20, '1em * 20px');
  close(units[0].offsetY, 20, '2rem * 10px');
  close(units[0].blur, 30, '3vw * 1000px');
  close(units[0].spread, 20, '4vh * 500px');
  close(units[0].color.r, 0, 'black r');
  close(units[0].color.a, 1, 'black a');
  assert.equal(units[0].inset, false, 'non-inset layer');

  // 3-digit and 8-digit hex, rgb() slash alpha, hsl()
  const hex3 = adapter.parseShadowList('1px 2px 3px #abc')[0];
  close(hex3.color.r, 0xaa / 255, '#abc r');
  close(hex3.color.g, 0xbb / 255, '#abc g');
  close(hex3.color.b, 0xcc / 255, '#abc b');
  close(hex3.color.a, 1, '#abc a');
  const hex8 = adapter.parseShadowList('1px 2px 3px #aabbccdd')[0];
  close(hex8.color.a, 0xdd / 255, '#aabbccdd alpha');
  const slash = adapter.parseShadowList('1px 2px 3px rgb(255 0 0 / 50%)')[0];
  close(slash.color.r, 1, 'rgb slash r');
  close(slash.color.a, 0.5, 'rgb slash alpha');
  const hsl = adapter.parseShadowList('1px 2px 3px 4px hsl(120, 100%, 50%)')[0];
  close(hsl.color.r, 0, 'hsl green r');
  close(hsl.color.g, 1, 'hsl green g');
  close(hsl.color.b, 0, 'hsl green b');
  close(hsl.spread, 4, 'hsl shadow spread');

  // currentColor fallback and default black when omitted
  const current = adapter.parseShadowList('1px 2px currentColor', {
    currentColor: { r: 0.1, g: 0.2, b: 0.3, a: 0.4 },
  })[0];
  close(current.color.r, 0.1, 'currentColor r');
  close(current.color.g, 0.2, 'currentColor g');
  close(current.color.b, 0.3, 'currentColor b');
  close(current.color.a, 0.4, 'currentColor a');
  const fallback = adapter.parseShadowList('1px 2px currentColor')[0];
  close(fallback.color.r, 0, 'missing currentColor falls back to black r');
  close(fallback.color.a, 1, 'missing currentColor falls back to opaque black');

  // layer order, inset in any position, colour before lengths, calc()
  const layers = adapter.parseShadowList('1px 2px, inset 3px 4px 5px blue');
  assert.equal(layers.length, 2);
  close(layers[0].offsetX, 1, 'layer0 offsetX');
  close(layers[0].offsetY, 2, 'layer0 offsetY');
  close(layers[0].blur, 0, 'layer0 blur defaults 0');
  assert.equal(layers[0].inset, false, 'layer0 not inset');
  close(layers[1].offsetX, 3, 'layer1 offsetX');
  close(layers[1].offsetY, 4, 'layer1 offsetY');
  close(layers[1].blur, 5, 'layer1 blur');
  close(layers[1].color.b, 1, 'layer1 blue b');
  assert.equal(layers[1].inset, true, 'layer1 inset');
  const colorFirst = adapter.parseShadowList('red 1px 2px')[0];
  close(colorFirst.color.r, 1, 'color-first red');
  close(colorFirst.offsetX, 1, 'color-first offsetX');
  const insetLast = adapter.parseShadowList('2px 3px red inset')[0];
  assert.equal(insetLast.inset, true, 'inset keyword accepted last');
  const calc = adapter.parseShadowList('calc(1px + 2px) 3px', { lengthCtx: { viewport: { width: 100, height: 100 } } })[0];
  close(calc.offsetX, 3, 'calc(1px + 2px) -> 3px');
  close(calc.offsetY, 3, 'calc layer offsetY');

  // none / empty semantics
  assert.deepEqual(adapter.parseShadowList('none'), []);
  assert.deepEqual(adapter.parseShadowList('none', { strict: true }), []);
  assert.equal(adapter.parseShadowList('   '), null, 'whitespace-only shadow text is invalid (status 1 -> null)');
});

// ---------------------------------------------------------------------------
// Composite filter consumers: matrices and states
// ---------------------------------------------------------------------------

test('filters.mjs matrix builders produce spec colour matrices from kernel-parsed values', () => {
  return withAdapterProvider(adapter, () => {
    // brightness(150%) -> identity scaled by 1.5
    const brightness = filterMatrixFor('brightness', 1.5);
    assert.deepEqual(brightness.matrix, [1.5, 0, 0, 0, 1.5, 0, 0, 0, 1.5]);
    assert.deepEqual(brightness.offset, [0, 0, 0]);
    assert.equal(brightness.alpha, 1);

    // contrast(200%) -> scale 2 with offset 0.5 - 0.5*2 = -0.5
    const contrast = filterMatrixFor('contrast', 2);
    assert.deepEqual(contrast.matrix, [2, 0, 0, 0, 2, 0, 0, 0, 2]);
    assert.deepEqual(contrast.offset, [-0.5, -0.5, -0.5]);

    // invert(1) -> -1 diagonal with +1 offset
    const invert = filterMatrixFor('invert', 1);
    assert.deepEqual(invert.matrix, [-1, 0, 0, 0, -1, 0, 0, 0, -1]);
    assert.deepEqual(invert.offset, [1, 1, 1]);

    // grayscale(0.5): inv=0.5, luma 0.2126/0.7152/0.0722
    const grayscale = filterMatrixFor('grayscale', 0.5);
    const expectedGray = [
      0.5 + 0.2126 * 0.5, 0.7152 * 0.5, 0.0722 * 0.5,
      0.2126 * 0.5, 0.5 + 0.7152 * 0.5, 0.0722 * 0.5,
      0.2126 * 0.5, 0.7152 * 0.5, 0.5 + 0.0722 * 0.5,
    ];
    for (let i = 0; i < 9; i += 1) close(grayscale.matrix[i], expectedGray[i], `grayscale matrix[${i}]`);

    // saturate(2): inv = -1
    const saturate = filterMatrixFor('saturate', 2);
    const expectedSat = [
      -0.2126 + 2, 0.7152 * -1, 0.0722 * -1,
      -0.2126, -0.7152 + 2, 0.0722 * -1,
      -0.2126, 0.7152 * -1, -0.0722 + 2,
    ];
    for (let i = 0; i < 9; i += 1) close(saturate.matrix[i], expectedSat[i], `saturate matrix[${i}]`);

    // sepia(1): W3C Filter Effects 6.1 fixed matrix
    const sepia = filterMatrixFor('sepia', 1);
    const expectedSepia = [0.393, 0.769, 0.189, 0.349, 0.686, 0.168, 0.272, 0.534, 0.131];
    for (let i = 0; i < 9; i += 1) close(sepia.matrix[i], expectedSepia[i], `sepia matrix[${i}]`);

    // opacity(0.25) folds into alpha, matrix stays identity
    const opacity = filterMatrixFor('opacity', 0.25);
    assert.deepEqual(opacity.matrix, [1, 0, 0, 0, 1, 0, 0, 0, 1]);
    assert.equal(opacity.alpha, 0.25);

    // hue-rotate(90deg): cos=0, sin=1 -> spec matrix rows
    // row1: R - R = 0, G - G = 0, B + (1 - B) = 1
    // row2: R + 0.143 = 0.3556, G + 0.140 = 0.8552, B - 0.283 = -0.2108
    // row3: R - (1 - R) = -0.5748, G + G = 1.4304, B + B = 0.1444
    const hue90 = filterMatrixFor('hue-rotate', 90);
    const expectedHue90 = [0, 0, 1, 0.3556, 0.8552, -0.2108, -0.5748, 1.4304, 0.1444];
    for (let i = 0; i < 9; i += 1) close(hue90.matrix[i], expectedHue90[i], `hue90 matrix[${i}]`, 1e-3);

    // hue-rotate(180deg): cos=-1, sin=0
    const hue180 = filterMatrixFor('hue-rotate', 180);
    const expectedHue180 = [
      0.2126 - (1 - 0.2126), 0.7152 + 0.7152, 0.0722 + 0.0722,
      0.2126 + 0.2126, 0.7152 - (1 - 0.7152), 0.0722 + 0.0722,
      0.2126 + 0.2126, 0.7152 + 0.7152, 0.0722 - (1 - 0.0722),
    ];
    for (let i = 0; i < 9; i += 1) close(hue180.matrix[i], expectedHue180[i], `hue180 matrix[${i}]`, 1e-3);

    // buildFilterState: opacity() folds into alpha; blur stays out of colour steps
    const state = buildFilterState('opacity(0.25) brightness(150%)');
    assert.equal(state.steps.length, 1, 'only brightness produces a matrix step');
    assert.equal(state.steps[0].name, 'brightness');
    close(state.steps[0].matrix[0], 1.5, 'brightness step matrix[0]');
    close(state.alpha, 0.25, 'opacity folded into filter alpha');
    close(state.filterAlpha, 0.25, 'filterAlpha alias');
    const blurState = buildFilterState('blur(2px)');
    assert.equal(blurState.stepCount, 0, 'blur adds no colour matrix step');
    close(blurState.blurPx, 2, 'blur radius captured');
    assert.equal(blurState.needsOffscreenPass, true, 'blur requires offscreen pass');
    assert.equal(blurState.hasColorOps, false, 'blur is not a colour op');

    // buildFilterMatrix: stepwise grayscale(0.5) then brightness(2) compose
    const matrix = buildFilterMatrix('grayscale(0.5) brightness(2)');
    assert.equal(matrix.stepCount, 2, 'two colour matrix steps');
    const composed = matrix.composed.matrix;
    for (let i = 0; i < 9; i += 1) {
      close(composed[i], expectedGray[i] * 2, `composed grayscale*brightness [${i}]`);
    }
    const contrastMatrix = buildFilterMatrix('contrast(200%)');
    assert.deepEqual(contrastMatrix.composed.matrix, [2, 0, 0, 0, 2, 0, 0, 0, 2]);
    assert.deepEqual(contrastMatrix.composed.offset, [-0.5, -0.5, -0.5]);
  });
});

// ---------------------------------------------------------------------------
// Composite filter consumer: parseCssFilter / parseCssFilterChain
// ---------------------------------------------------------------------------

test('parseCssFilter / parseCssFilterChain route through the bound kernel adapter', () => {
  return withAdapterProvider(adapter, () => {
    const chain = parseCssFilterChain('blur(2px) brightness(150%)');
    assert.equal(chain.supported, true);
    assert.equal(chain.blurPx, 2, 'blurPx scalar summary');
    close(chain.brightness, 1.5, 'brightness scalar summary');
    assert.equal(chain.functions.length, 2, 'two parsed functions');
    assert.equal(chain.functions[0].name, 'blur');
    close(chain.functions[0].value, 2, 'blur function value');
    assert.equal(chain.functions[1].name, 'brightness');
    close(chain.functions[1].value, 1.5, 'brightness function value');

    // viewport-dependent blur resolves through lengthCtx
    const vw = parseCssFilter('blur(2vw)', { lengthCtx: { viewport: { width: 800, height: 600 } } });
    assert.equal(vw.supported, true);
    close(vw.blurPx, 16, 'blur(2vw) at 800px viewport');
    const em = parseCssFilter('blur(2em)', { lengthCtx: { parentFontSize: 20, viewport: { width: 800, height: 600 } } });
    close(em.blurPx, 40, 'blur(2em) at 20px parent font');

    // drop-shadow becomes a structured record with literal colour channels
    const drop = parseCssFilter('drop-shadow(2px 3px 4px #00ff00)');
    assert.equal(drop.supported, true);
    assert.equal(drop.functions.length, 1);
    assert.equal(drop.functions[0].name, 'drop-shadow');
    const value = drop.functions[0].value;
    assert.equal(value.type, 'drop-shadow');
    close(value.offsetX, 2, 'parseCssFilter drop-shadow offsetX');
    close(value.offsetY, 3, 'parseCssFilter drop-shadow offsetY');
    close(value.blur, 4, 'parseCssFilter drop-shadow blur');
    close(value.color.g, 1, 'parseCssFilter drop-shadow green');

    // hue angle units and clamping reach the scalar summaries
    close(parseCssFilter('hue-rotate(0.5turn)').hueRotateDeg, 180, 'hueRotateDeg 0.5turn');
    close(parseCssFilter('grayscale(200%)').grayscale, 1, 'grayscale clamps at 1');
    close(parseCssFilter('invert(25%) opacity(0.4)').opacity, 0.4, 'opacity scalar 0.4');

    // url() parses but is reported unsupported (no executable SVG filter graph)
    const url = parseCssFilter('url(#f)');
    assert.equal(url.supported, false, 'url() marks supported false');
    assert.deepEqual(url.unsupported, ['url']);
    assert.equal(url.functions[0].name, 'url');
    assert.equal(url.functions[0].value, '#f');

    // none / '' are empty valid chains routed through the kernel
    assert.deepEqual(parseCssFilter('none').functions, []);
    assert.deepEqual(parseCssFilterChain('').functions, []);
  });
});

// ---------------------------------------------------------------------------
// Group-layer shadow consumers: outset geometry
// ---------------------------------------------------------------------------

test('group-layer shadow outset uses kernel-parsed geometry with inset/boxShadow semantics', () => {
  return withAdapterProvider(adapter, () => {
    // outset = 1.5*blur + |spread| + hypot(dx, dy) = 6 + 5 + sqrt(13)
    const expected = 1.5 * 4 + 5 + Math.hypot(2, 3);
    close(parseShadowOutset('2px 3px 4px 5px'), expected, 'single shadow outset');
    // inset contributes zero when boxShadow is true
    assert.equal(parseShadowOutset('inset 2px 3px 4px 5px', { boxShadow: true }), 0, 'inset box-shadow outset 0');
    // without boxShadow the inset keyword is ignored for outset
    close(parseShadowOutset('inset 2px 3px 4px 5px'), expected, 'inset non-box shadow still contributes');
    // multi-layer list reduces by max reach: layer 0 = 1.5*2 + 0 + hypot(1,1) = 4.414,
    // layer 1 = 1.5*0 + |2| + hypot(4,3) = 7 -> max is 7
    const layer0Reach = 1.5 * 2 + Math.hypot(1, 1);
    const layer1Reach = Math.abs(2) + Math.hypot(4, 3);
    assert.ok(layer1Reach > layer0Reach, 'layer 1 dominates the outset');
    close(parseShadowOutset('1px 1px 2px black, 4px 3px 0 2px red', { boxShadow: true }), 7, 'multi-layer max outset');

    // invalid / none / non-px without lengthCtx degrade to 0 (kernel null, non-strict)
    assert.equal(parseShadowOutset('bogus'), 0, 'invalid shadow outset 0');
    assert.equal(parseShadowOutset('none'), 0, 'none shadow outset 0');
    assert.equal(parseShadowOutset('1em 2px'), 0, 'em shadow without lengthCtx -> 0');

    // structured input path and render-plan tuple path
    assert.deepEqual(parseShadowOutsetInput('2px 3px 4px 5px'), {
      offsetX: 2, offsetY: 3, blur: 4, spread: 5,
    });
    assert.equal(parseShadowOutsetInput('1px 1px, 2px 2px'), null, 'multi-layer string is not a single outset input');
    assert.equal(parseShadowOutsetInput('bogus'), null, 'invalid single outset input is null');
    assert.deepEqual(parseShadowOutsetInput([1, 2, 3, 4]), {
      offsetX: 1, offsetY: 2, blur: 3, spread: 4,
    });

    // blur outset = 1.5 * blur, negative clamps to 0
    close(filterBlurOutset(4), 6, 'filterBlurOutset(4) = 1.5*4');
    assert.equal(filterBlurOutset(-2), 0, 'negative blur outset clamps to 0');
  });
});

// ---------------------------------------------------------------------------
// Style kernel resolver facade: end-to-end filter + shadow side tables
// ---------------------------------------------------------------------------

test('style kernel resolver facade resolves filter and box/text-shadow side tables with literal values', () => {
  const facade = makeFacade([
    {
      selector: '.a',
      declarations: {
        filter: 'blur(2px) brightness(150%)',
        'box-shadow': '2px 3px 4px rgba(0, 0, 0, 0.5), inset -1px -2px 0 5px red',
        'text-shadow': '1px 1px 2px blue',
      },
    },
    {
      selector: '.b',
      declarations: {
        filter: 'drop-shadow(2px 3px 4px #00ff00)',
        'box-shadow': '1em 2px 3px red',
      },
    },
    { selector: '.c', declarations: { filter: 'blur(10vw)' } },
    { selector: '.d', declarations: { 'box-shadow': '1px 2px 3px -4px black' } },
  ]);
  assert.equal(facade.report().mode, 'unified-core', 'facade binds the unified dist core');
  assert.equal(facade.report().abiVersion, 1, 'facade reports style kernel ABI 1');
  assert.equal(facade.report().recordWords, 128, 'facade emits 128-word StyleRecord v2 rows');

  const root = doc([
    el('div', { className: 'a' }),
    el('div', { className: 'b' }),
    el('div', { className: 'c' }),
    el('div', { className: 'd' }),
  ]);
  const snap = facade.resolveTree(root, { viewport: { width: 1000, height: 800 } });
  assert.deepEqual(snap.nodeErrors, [], 'no typed node errors on valid filter/shadow declarations');
  const [a, b, c, d] = root.childNodes;

  // .a: filter chain + box-shadow (with inset) + text-shadow
  const boxA = facade.getComputedBox(a);
  assert.deepEqual(boxA.filter, [
    { type: 'blur', value: 2 },
    { type: 'brightness', value: 1.5 },
  ]);
  assert.equal(boxA.boxShadow.length, 2, 'two box-shadow layers');
  close(boxA.boxShadow[0].offsetX, 2, 'a boxShadow[0] offsetX');
  close(boxA.boxShadow[0].offsetY, 3, 'a boxShadow[0] offsetY');
  close(boxA.boxShadow[0].blur, 4, 'a boxShadow[0] blur');
  close(boxA.boxShadow[0].spread, 0, 'a boxShadow[0] spread');
  close(boxA.boxShadow[0].color.a, 0.5, 'a boxShadow[0] alpha');
  assert.equal(boxA.boxShadow[0].inset, false, 'a boxShadow[0] not inset');
  close(boxA.boxShadow[1].offsetX, -1, 'a boxShadow[1] offsetX');
  close(boxA.boxShadow[1].offsetY, -2, 'a boxShadow[1] offsetY');
  close(boxA.boxShadow[1].spread, 5, 'a boxShadow[1] spread');
  close(boxA.boxShadow[1].color.r, 1, 'a boxShadow[1] red');
  assert.equal(boxA.boxShadow[1].inset, true, 'a boxShadow[1] inset');
  assert.equal(boxA.textShadow.length, 1, 'one text-shadow layer');
  close(boxA.textShadow[0].blur, 2, 'a textShadow blur');
  close(boxA.textShadow[0].color.b, 1, 'a textShadow blue');

  // getStyleShadows returns the same layers with a 1-based side row ref
  const shadowsA = facade.getStyleShadows(a);
  assert.equal(shadowsA.boxShadow.length, 2, 'getStyleShadows box layers');
  assert.equal(shadowsA.textShadow.length, 1, 'getStyleShadows text layers');
  assert.ok(Number.isInteger(shadowsA.shadowRef) && shadowsA.shadowRef >= 1, 'shadowRef is 1-based');

  // .b: drop-shadow filter + em-based box-shadow resolved with parent font 16
  const boxB = facade.getComputedBox(b);
  assert.deepEqual(boxB.filter, [
    { type: 'drop-shadow', offsetX: 2, offsetY: 3, blur: 4, color: { r: 0, g: 1, b: 0, a: 1 } },
  ]);
  assert.equal(boxB.boxShadow.length, 1);
  close(boxB.boxShadow[0].offsetX, 16, 'b boxShadow 1em * 16px parent font');
  close(boxB.boxShadow[0].offsetY, 2, 'b boxShadow offsetY');
  close(boxB.boxShadow[0].blur, 3, 'b boxShadow blur');

  // .c: vw filter re-resolves against the viewport on a second resolveTree call
  assert.deepEqual(facade.getComputedBox(c).filter, [{ type: 'blur', value: 100 }]);
  const snap2 = facade.resolveTree(root, { viewport: { width: 500, height: 400 } });
  assert.deepEqual(snap2.nodeErrors, []);
  assert.deepEqual(facade.getComputedBox(c).filter, [{ type: 'blur', value: 50 }], 'blur(10vw) re-resolves to 50px at 500px viewport');

  // .d: negative spread is legal CSS and preserved verbatim
  const boxD = facade.getComputedBox(d);
  close(boxD.boxShadow[0].spread, -4, 'd boxShadow negative spread');
});

// ---------------------------------------------------------------------------
// Negative / fail-closed: invalid CSS inputs
// ---------------------------------------------------------------------------

test('invalid filter and shadow CSS fails closed as null (non-strict) or typed INVALID_VALUE/STATUS_EMPTY (strict)', () => {
  // Filter invalid inputs: non-strict null, strict typed error
  for (const [label, text] of [
    ['negative blur', 'blur(-4px)'],
    ['percent filter length', 'blur(50%)'],
    ['unclosed function', 'blur(1px'],
    ['unitless hue angle', 'hue-rotate(90)'],
    ['negative brightness', 'brightness(-1)'],
    ['drop-shadow negative blur', 'drop-shadow(2px 3px -4px red)'],
    ['drop-shadow spread unsupported', 'drop-shadow(2px 3px 4px 5px red)'],
    ['drop-shadow inset rejected', 'drop-shadow(inset 2px 3px red)'],
    ['empty url', 'url()'],
    ['none mixed with function', 'blur(2px) none'],
  ]) {
    assert.equal(adapter.parseFilterList(text), null, `filter ${label}: non-strict must be null`);
    assert.throws(
      () => adapter.parseFilterList(text, { strict: true }),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE
        && err.status === 2
        && err.operation === 'parseFilterList',
      `filter ${label}: strict must throw INVALID_VALUE`,
    );
  }

  // Empty filter input: status 1 (EMPTY), not a valid parse
  assert.equal(adapter.parseFilterList(''), null, 'empty filter text -> null');
  assert.throws(
    () => adapter.parseFilterList('', { strict: true }),
    (err) => err instanceof ValueCoreAdapterError
      && err.code === VALUE_CORE_ADAPTER_ERROR.STATUS_EMPTY
      && err.status === 1,
    'strict empty filter throws STATUS_EMPTY',
  );

  // Shadow invalid inputs
  for (const [label, text] of [
    ['single length', '1px'],
    ['colour only', 'red'],
    ['inset only', 'inset'],
    ['duplicate inset', 'inset inset 1px 2px'],
    ['five lengths', '1px 2px 3px 4px 5px'],
    ['trailing comma', '1px 2px,'],
    ['em without lengthCtx', '1em 2px'],
    ['vw without lengthCtx', '1vw 2px'],
    ['calc without lengthCtx', 'calc(1px + 2px) 3px'],
  ]) {
    assert.equal(adapter.parseShadowList(text), null, `shadow ${label}: non-strict must be null`);
    assert.throws(
      () => adapter.parseShadowList(text, { strict: true }),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE
        && err.status === 2
        && err.operation === 'parseShadowList',
      `shadow ${label}: strict must throw INVALID_VALUE`,
    );
  }

  // Whitespace-only shadow input is kernel status 1 (EMPTY)
  assert.equal(adapter.parseShadowList('   '), null, 'whitespace shadow -> null');
  assert.throws(
    () => adapter.parseShadowList('   ', { strict: true }),
    (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.STATUS_EMPTY && err.status === 1,
    'strict empty shadow throws STATUS_EMPTY',
  );

  // Adapter option validation fails closed with INVALID_OPTIONS
  for (const [label, fn] of [
    ['non-object options', () => adapter.parseFilterList('blur(2px)', 42)],
    ['array options', () => adapter.parseFilterList('blur(2px)', [])],
    ['non-boolean strict', () => adapter.parseFilterList('blur(2px)', { strict: 'yes' })],
    ['string lengthCtx', () => adapter.parseFilterList('blur(2px)', { lengthCtx: 'nope' })],
    ['bad parentFontSize', () => adapter.parseFilterList('blur(2px)', { lengthCtx: { parentFontSize: 'x' } })],
    ['filter currentColor string', () => adapter.parseFilterList('blur(2px)', { currentColor: 'red' })],
    ['shadow currentColor string', () => adapter.parseShadowList('1px 2px', { currentColor: 'red' })],
  ]) {
    assert.throws(
      () => fn(),
      (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      `${label}: must throw typed INVALID_OPTIONS`,
    );
  }

  // Non-string text inputs fail closed with typed INPUT_INVALID
  for (const [label, fn] of [
    ['filter text number', () => adapter.parseFilterList(42)],
    ['shadow text number', () => adapter.parseShadowList(42)],
  ]) {
    assert.throws(
      () => fn(),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID
        && err.details.reason === 'text-type',
      `${label}: must throw typed INPUT_INVALID`,
    );
  }

  // Unbound adapter fails closed: composite consumers throw typed MISSING_EXPORTS
  setValueCoreAdapterProvider(null);
  assert.equal(resolveValueCoreAdapter(), null, 'unbound provider resolves to null');
  for (const [label, fn] of [
    ['parseCssFilter', () => parseCssFilter('blur(2px)')],
    ['buildFilterState', () => buildFilterState('brightness(150%)')],
    ['parseShadowOutset', () => parseShadowOutset('2px 3px')],
  ]) {
    assert.throws(
      () => fn(),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS
        && err.details.reason === 'value-core-adapter-unbound',
      `${label}: unbound adapter must throw typed MISSING_EXPORTS`,
    );
  }
  // A throwing provider surfaces as typed KERNEL_FAILURE
  setValueCoreAdapterProvider(() => {
    throw new Error('provider-boom');
  });
  assert.throws(
    () => resolveValueCoreAdapter(),
    (err) => err instanceof ValueCoreAdapterError
      && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE
      && err.details.reason === 'provider-throw',
    'throwing provider must throw typed KERNEL_FAILURE',
  );
  // A provider returning null degrades to unbound (never a JS parser fallback)
  setValueCoreAdapterProvider(() => null);
  assert.throws(
    () => parseCssFilter('blur(2px)'),
    (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    'provider returning null must fail closed',
  );
});

// ---------------------------------------------------------------------------
// Negative / fail-closed: fault-injected export wrappers
// ---------------------------------------------------------------------------

test('fault-injected wasm export wrappers fail closed with typed kernel errors', () => {
  // 1. Filter export returns status 11 (OUT_OF_BOUNDS) with matching error slot
  const oobFilter = createValueCoreAdapter({
    exports: wrapExports({
      [FILTER_EXPORT]: () => 11,
      air_style_value_error_code: () => 11,
    }),
    memory: wasmMemory,
  });
  assert.throws(
    () => oobFilter.parseFilterList('blur(2px)'),
    (err) => err instanceof ValueCoreAdapterError
      && err.code === VALUE_CORE_ADAPTER_ERROR.OOB
      && err.status === 11
      && err.operation === 'parseFilterList',
    'filter status 11 must throw typed OOB',
  );
  // Same fault through the composite consumer must propagate untouched
  withAdapterProvider(oobFilter, () => {
    assert.throws(
      () => parseCssFilter('blur(2px)'),
      (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.OOB,
      'parseCssFilter must propagate OOB fault',
    );
  });

  // 2. Shadow export returns status 11 through the group-layer consumer
  const oobShadow = createValueCoreAdapter({
    exports: wrapExports({
      [SHADOW_EXPORT]: () => 11,
      air_style_value_error_code: () => 11,
    }),
    memory: wasmMemory,
  });
  withAdapterProvider(oobShadow, () => {
    assert.throws(
      () => parseShadowOutset('2px 3px'),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.OOB
        && err.status === 11,
      'parseShadowOutset must propagate shadow OOB fault',
    );
  });

  // 3. Status/error-slot disagreement is a structural kernel failure
  const mismatched = createValueCoreAdapter({
    exports: wrapExports({
      [FILTER_EXPORT]: () => 0,
      air_style_value_error_code: () => 2,
    }),
    memory: wasmMemory,
  });
  assert.throws(
    () => mismatched.parseFilterList('blur(2px)'),
    (err) => err instanceof ValueCoreAdapterError
      && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE
      && err.details.reason === 'air_style_value_error_code disagrees with the parse status',
    'status/error disagreement must throw typed KERNEL_FAILURE',
  );

  // 4. Wrong record stride is rejected structurally
  const wrongStride = createValueCoreAdapter({
    exports: wrapExports({
      air_style_value_result_stride: () => 7,
    }),
    memory: wasmMemory,
  });
  assert.throws(
    () => wrongStride.parseFilterList('blur(2px)'),
    (err) => err instanceof ValueCoreAdapterError
      && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE
      && err.details.expected === 44
      && err.details.actual === 7,
    'wrong filter stride must throw typed KERNEL_FAILURE',
  );

  // 5. Misaligned result pointer is rejected
  const misaligned = createValueCoreAdapter({
    exports: wrapExports({
      air_style_value_result_ptr: () => 1,
    }),
    memory: wasmMemory,
  });
  assert.throws(
    () => misaligned.parseFilterList('blur(2px)'),
    (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.MISALIGNED,
    'misaligned result pointer must throw typed MISALIGNED',
  );

  // 6. Throwing export traps as typed KERNEL_FAILURE (never silent success)
  const throwing = createValueCoreAdapter({
    exports: wrapExports({
      [SHADOW_EXPORT]: () => {
        throw new Error('simulated wasm trap');
      },
    }),
    memory: wasmMemory,
  });
  assert.throws(
    () => throwing.parseShadowList('1px 2px'),
    (err) => err instanceof ValueCoreAdapterError
      && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE
      && err.exportName === SHADOW_EXPORT,
    'throwing export must throw typed KERNEL_FAILURE',
  );

  // 7. Binding validation: wrong ABI version, missing export, memory mismatch
  assert.throws(
    () => createValueCoreAdapter({
      exports: wrapExports({ air_style_value_abi_version: () => 99 }),
      memory: wasmMemory,
    }),
    (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.ABI_MISMATCH,
    'ABI version 99 must throw ABI_MISMATCH',
  );
  const missing = wrapExports();
  delete missing[FILTER_EXPORT];
  assert.throws(
    () => createValueCoreAdapter({ exports: missing, memory: wasmMemory }),
    (err) => err instanceof ValueCoreAdapterError
      && err.code === VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS
      && err.missing.includes(FILTER_EXPORT),
    'missing filter export must throw MISSING_EXPORTS',
  );
  assert.throws(
    () => createValueCoreAdapter({ exports: wasmExports, memory: new WebAssembly.Memory({ initial: 1 }) }),
    (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
    'disagreeing memory bindings must throw MEMORY_INVALID',
  );
});

// ---------------------------------------------------------------------------
// Negative / fail-closed: style kernel resolver facade faults
// ---------------------------------------------------------------------------

test('style kernel resolver facade fails closed on bad bindings, rules, and resolve faults', () => {
  assert.throws(
    () => createStyleKernelResolver({}),
    (err) => err instanceof StyleKernelResolverError
      && err.code === STYLE_KERNEL_RESOLVER_ERROR.KERNEL_REQUIRED,
    'resolver without a kernel binding must throw KERNEL_REQUIRED',
  );
  assert.throws(
    () => createStyleKernelResolver({
      exports: wasmExports,
      memory: wasmMemory,
      precompiledRules: new Uint8Array([1, 2, 3, 4]),
    }),
    (err) => err instanceof StyleKernelResolverError
      && err.code === STYLE_KERNEL_RESOLVER_ERROR.RULES_INVALID,
    'malformed APR1 bytes must throw RULES_INVALID',
  );

  // Fault-injected air_style_resolve returning non-zero status 30 must surface
  // as typed RESOLVE_FAILED (never an empty/partial success snapshot).
  const faulted = makeFacade(
    [{ selector: '.a', declarations: { color: 'red' } }],
    {
      exports: wrapExports({ air_style_resolve: () => 30 }),
      memory: wasmMemory,
    },
  );
  const root = doc([el('div', { className: 'a' })]);
  assert.throws(
    () => faulted.resolveTree(root, { viewport: { width: 100, height: 100 } }),
    (err) => err instanceof StyleKernelResolverError
      && err.code === STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED
      && err.status === 30,
    'resolve status 30 must throw typed RESOLVE_FAILED',
  );

  // Throwing air_style_resolve export must also fail closed
  const throwing = makeFacade(
    [{ selector: '.a', declarations: { color: 'red' } }],
    {
      exports: wrapExports({
        air_style_resolve: () => {
          throw new Error('resolve trap');
        },
      }),
      memory: wasmMemory,
    },
  );
  assert.throws(
    () => throwing.resolveTree(doc([el('div', { className: 'a' })]), { viewport: { width: 100, height: 100 } }),
    (err) => err instanceof StyleKernelResolverError
      && err.code === STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED,
    'throwing resolve export must throw typed RESOLVE_FAILED',
  );

  // Negative shadow blur is accepted by the parse layer (matching the JS value
  // oracle) but rejected by UST1 side-table validation, so the kernel fails the
  // entire resolve closed with status 30 instead of emitting a partial tree.
  // The typed error is pinned here; the CSS-spec gap is reported via finding.
  assert.equal(adapter.parseShadowList('1px 2px -3px black')[0].blur, -3, 'parse layer preserves negative blur verbatim');
  const negativeBlur = makeFacade([{ selector: '.a', declarations: { 'box-shadow': '1px 2px -3px black' } }]);
  assert.throws(
    () => negativeBlur.resolveTree(doc([el('div', { className: 'a' })]), { viewport: { width: 100, height: 100 } }),
    (err) => err instanceof StyleKernelResolverError
      && err.code === STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED
      && err.status === 30,
    'negative shadow blur must fail resolve closed with typed status 30',
  );
});

// ---------------------------------------------------------------------------
// Hygiene: kernel-only source boundaries and deterministic behavior
// ---------------------------------------------------------------------------

test('kernel-only hygiene: consumer imports match exact kernel allowlists and parsing is deterministic', () => {
  const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
  const fromSpecifiers = (text) => [...text.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
  const adapterSource = read('../../src/air-style/value-core-adapter.mjs');
  const filtersSource = read('../../src/air-composite/filters.mjs');
  const groupSource = read('../../src/air-composite/group-layer.mjs');
  const resolverSource = read('../../src/air-style/kernel-resolver.mjs');
  const thisTestSource = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  // Built by concatenation so the literal JS-resolver class name does not
  // appear in this file's own text and trip the self-check below.
  const jsResolverClass = ['Style', 'Resolver'].join('');
  const allowedImportsByModule = new Map([
    ['value-core-adapter.mjs', new Set()],
    ['filters.mjs', new Set(['../air-style/value-core-adapter.mjs'])],
    ['group-layer.mjs', new Set([
      '../air-contracts/scene-validate.mjs',
      '../air-style/value-core-adapter.mjs',
      './blur.mjs',
      './filters.mjs',
      './gl-state-tracker.mjs',
    ])],
    ['kernel-resolver.mjs', new Set([
      '../air-contracts/style-record-v2.mjs',
      '../air-contracts/style-side-tables-core.mjs',
      '../air-contracts/vnode-contract.mjs',
      '../air-contracts/style-side-tables-kernel-codec.mjs',
      '../air-contracts/sgp1-codec.mjs',
      './kernel-common.mjs',
      './kernel-rules.mjs',
      './kernel-tree-encode.mjs',
      './selector.mjs',
      './style-core-adapter.mjs',
      './value-core-adapter.mjs',
    ])],
  ]);
  const testAllowedImports = new Set([
    '../air-style/helpers.mjs',
    '../../src/air-composite/filters.mjs',
    '../../src/air-composite/group-layer.mjs',
    '../../src/air-style/kernel-common.mjs',
    '../../src/air-style/kernel-resolver.mjs',
    '../../src/air-style/selector.mjs',
    '../../src/air-style/value-core-adapter.mjs',
    '../../tools/air-compiler/precompiled-rules.mjs',
    'node:assert/strict',
    'node:fs',
    'node:test',
    'node:url',
  ]);

  for (const [label, source] of [
    ['value-core-adapter.mjs', adapterSource],
    ['filters.mjs', filtersSource],
    ['group-layer.mjs', groupSource],
    ['kernel-resolver.mjs', resolverSource],
  ]) {
    assert.equal((source.match(/\r/g) || []).length, 0, `${label} must use LF line endings`);
    const allowed = allowedImportsByModule.get(label);
    const specifiers = fromSpecifiers(source);
    for (const spec of specifiers) {
      assert.equal(allowed.has(spec), true, `${label} import ${spec} is allowlisted`);
    }
    assert.deepEqual(specifiers.slice().sort(), [...allowed].sort(), `${label} imports match the exact kernel allowlist`);
    assert.equal(allowed.has('./evil-external-value-parser.mjs'), false, `${label} allowlist rejects an unknown parser specifier`);
    assert.ok(!source.includes(jsResolverClass), `${label} must not reference the JS resolver class`);
  }
  // value-core-adapter is a pure leaf with zero module imports
  assert.equal((adapterSource.match(/^import\s/gm) || []).length, 0, 'value-core-adapter must have no imports');
  // filters.mjs only imports the value-core adapter
  assert.deepEqual(fromSpecifiers(filtersSource), ['../air-style/value-core-adapter.mjs'], 'filters.mjs imports only value-core-adapter');
  // this test file itself matches the exact kernel allowlist
  const testSpecifiers = fromSpecifiers(thisTestSource);
  assert.ok(testSpecifiers.length > 0, 'test file has imports');
  for (const spec of testSpecifiers) {
    assert.equal(testAllowedImports.has(spec), true, `test import ${spec} is allowlisted`);
  }
  assert.deepEqual(testSpecifiers.slice().sort(), [...testAllowedImports].sort(), 'test imports match the exact kernel allowlist');
  assert.equal(testAllowedImports.has('./evil-external-value-parser.mjs'), false, 'test allowlist rejects an unknown parser specifier');
  assert.ok(!thisTestSource.includes(jsResolverClass), 'test must not reference the JS resolver class');
  assert.equal((thisTestSource.match(/\r/g) || []).length, 0, 'test file must use LF line endings');

  // Determinism: repeated kernel calls and facade resolutions produce identical values
  const text = 'blur(2px) drop-shadow(1px 2px 3px #fff)';
  const first = adapter.parseFilterList(text, { lengthCtx: { viewport: { width: 800, height: 600 } } });
  for (let i = 0; i < 3; i += 1) {
    const again = adapter.parseFilterList(text, { lengthCtx: { viewport: { width: 800, height: 600 } } });
    assert.deepEqual(again, first, `filter parse repeat ${i} is deterministic`);
  }
  const shadowText = '2px 3px 4px 5px rgba(10, 20, 30, 0.5), inset -1px -2px 0 5px red';
  const firstShadow = adapter.parseShadowList(shadowText);
  for (let i = 0; i < 3; i += 1) {
    assert.deepEqual(adapter.parseShadowList(shadowText), firstShadow, `shadow parse repeat ${i} is deterministic`);
  }

  // Binding the adapter through the provider and restoring it leaves the
  // module provider unchanged and the unbound state fail-closed.
  assert.equal(getValueCoreAdapterProvider(), INITIAL_PROVIDER, 'test afterEach restores the provider');
  withAdapterProvider(adapter, () => {
    assert.equal(resolveValueCoreAdapter(), adapter, 'provider resolves the bound adapter');
  });
  assert.equal(getValueCoreAdapterProvider(), INITIAL_PROVIDER, 'withAdapterProvider restores the previous provider');
  withAdapterProvider(null, () => {
    assert.equal(resolveValueCoreAdapter(), null, 'null provider resolves unbound');
  });
  assert.equal(getValueCoreAdapterProvider(), INITIAL_PROVIDER, 'restored after null binding');
});
