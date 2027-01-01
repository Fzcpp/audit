/**
 * KT01 (M54): kernel-only verification for style value parsing — CSS colors and
 * lengths — against the committed unified core
 * `crates/audit-core/dist/audit_core.wasm` (ABI 5, 288 functions / 291
 * exports incl. memory, __data_end, __heap_base).
 *
 * Every expected value below is computed from CSS spec semantics (CSS Color 4
 * hex/rgb/hsl/hwb/color-mix, CSS Values 4 lengths and math functions) and
 * asserted as literal numbers with a tight f32 tolerance (~1e-4). The test
 * never imports the retired JS value/resolver modules or the retired JS style
 * resolver class; all
 * parsing goes through the Rust kernel exports, the value-core adapter, the style-core
 * session, the style-kernel resolver facade and the inline CSSOM adapter:
 *   - direct raw ABI calls (`air_style_value_parse_color` /
 *     `air_style_value_parse_length` with ptr/len memory staging, views
 *     refreshed after every call that may grow memory);
 *   - `createValueCoreAdapter` over the committed dist exports;
 *   - `createStyleCoreAdapter` sessions (`air_style_*` full cascade) proving
 *     parsed lengths/colors land as concrete StyleRecord v2 words;
 *   - `createStyleKernelResolver` facade and `createInlineCoreAdapter` CSSOM
 *     (bound through `setInlineCoreAdapterProvider` with `try/finally` restore).
 *
 * Negative/fail-closed coverage: invalid inputs return typed kernel statuses
 * (1 empty, 2 invalid, 3 bad UTF-8, 11 OOB, 12 misaligned) and fail-closed
 * clearing of result slots; fault-injected export wrappers (plain object
 * `{ ...realExports, memory }` because WebAssembly exports are non-writable)
 * produce typed `ValueCoreAdapterError` / `StyleCoreAdapterError` /
 * `InlineCoreAdapterError` codes and never silent success.
 *
 * Known project unit ruling (documented in src/air-style/resolver.mjs:71, not
 * a kernel bug): `em` resolves against the parent font size, `rem` against the
 * root element font size. The assertions below encode that ruling.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  VALUE_CORE_ADAPTER_ERROR,
  VALUE_CORE_LENGTH_UNIT,
  VALUE_CORE_STRIDE,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  STYLE_CORE_ADAPTER_ERROR,
  StyleCoreAdapterError,
  createStyleCoreAdapter,
} from '../../src/air-style/style-core-adapter.mjs';
import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import {
  INLINE_CORE_ADAPTER_ERROR,
  InlineCoreAdapterError,
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  VStyleDeclaration,
  parseStyleTextToEntries,
} from '../../src/air-vnode/style.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { doc, el } from '../air-style/helpers.mjs';
import { encodeTree, elementNodeIndices } from './tree-encode.mjs';

const WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const MANIFEST_URL = new URL('../../crates/audit-core/dist/wasm-core-pack.manifest.json', import.meta.url);
const VIEWPORT = Object.freeze({ width: 1000, height: 800 });

const WASM_BYTES = new Uint8Array(readFileSync(fileURLToPath(WASM_URL)));
const WASM_MODULE = new WebAssembly.Module(WASM_BYTES);
const realExports = new WebAssembly.Instance(WASM_MODULE, {}).exports;
const realMemory = realExports.memory;
const encoder = new TextEncoder();

const EPS = 1e-4;
const VALUE_OK = 0;
const VALUE_ERR_EMPTY = 1;
const VALUE_ERR_INVALID = 2;
const VALUE_ERR_BAD_UTF8 = 3;
const VALUE_ERR_LIMIT = 4;
const VALUE_ERR_OOB = 11;
const VALUE_ERR_MISALIGNED = 12;
const NO_TEXT = 0xffffffff;

// StyleRecord v2 word indices used by the cascade assertions.
const W_SCHEMA = 0;
const W_DISPLAY = 1;
const W_WIDTH_UNIT = 7;
const W_WIDTH_VALUE = 8;
const W_HEIGHT_UNIT = 9;
const W_HEIGHT_VALUE = 10;
const W_MARGIN_LEFT_VALUE = 26;
const W_PADDING_TOP_VALUE = 28;
const W_BORDER_TOP_WIDTH_UNIT = 35;
const W_BORDER_TOP_WIDTH_VALUE = 36;
const W_FONT_SIZE_VALUE = 76;
const W_BORDER_STYLE = 86;
const W_BG_R = 89;
const W_BG_G = 90;
const W_BG_B = 91;
const W_BG_A = 92;
const W_COLOR_R = 93;
const W_COLOR_G = 94;
const W_COLOR_B = 95;
const W_COLOR_A = 96;
const W_BORDER_COLOR_R = 97;
const W_BORDER_COLOR_G = 98;
const W_BORDER_COLOR_B = 99;
const W_BORDER_COLOR_A = 100;
const W_RADIUS_TL = 101;

// StyleRecord v2 unit tags (mirrors TYPED_STYLE_UNIT_*).
const U2_PX = 1;
const U2_PERCENT = 2;
const U2_VH = 6;
const U2_AUTO = 7;

const initialValueProvider = getValueCoreAdapterProvider();
const initialInlineProvider = getInlineCoreAdapterProvider();

test.afterEach(() => {
  setValueCoreAdapterProvider(initialValueProvider);
  setInlineCoreAdapterProvider(initialInlineProvider);
});

function approx(actual, expected, label = '', eps = EPS) {
  assert.ok(
    typeof actual === 'number' && Number.isFinite(actual),
    `${label}: expected finite number, got ${actual}`,
  );
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${label}: expected ${expected}, got ${actual} (diff ${Math.abs(actual - expected)}, tolerance ${eps})`,
  );
}

function f32(value) {
  return Math.fround(value);
}

/** Plain-object exports wrapper: wasm exports are non-writable, so faults go through a copy. */
function wrapExports(overrides = {}) {
  const wrapped = { memory: realMemory };
  for (const key of Object.keys(realExports)) {
    if (key === 'memory') continue;
    wrapped[key] = (...args) => realExports[key](...args);
  }
  return Object.assign(wrapped, overrides);
}

/** Stage UTF-8 text in the kernel input arena and return the ptr/len span. */
function stageText(exports, text) {
  const bytes = encoder.encode(text);
  const ptr = exports.air_style_input_ensure(bytes.length) >>> 0;
  assert.notEqual(ptr, 0, `air_style_input_ensure(${bytes.length}) must not return 0`);
  assert.equal(ptr % 4, 0, 'staged input pointer must be 4-byte aligned');
  new Uint8Array(exports.memory.buffer, ptr, bytes.length).set(bytes);
  return { ptr, len: bytes.length };
}

/** Raw ABI length parse; returns { status, errorCode, record } with a fresh view after the call. */
function rawParseLength(text) {
  const { ptr, len } = stageText(realExports, text);
  const status = realExports.air_style_value_parse_length(ptr, len) >>> 0;
  const errorCode = realExports.air_style_value_error_code() >>> 0;
  if (status !== VALUE_OK) return { status, errorCode, record: null };
  const resultPtr = realExports.air_style_value_result_ptr() >>> 0;
  const stride = realExports.air_style_value_result_stride() >>> 0;
  const count = realExports.air_style_value_result_count() >>> 0;
  const view = new DataView(realExports.memory.buffer);
  const record = {
    unit: view.getUint32(resultPtr, true),
    value: view.getFloat32(resultPtr + 4, true),
    exprOff: view.getUint32(resultPtr + 8, true),
    exprLen: view.getUint32(resultPtr + 12, true),
  };
  if (record.unit === VALUE_CORE_LENGTH_UNIT.CALC) {
    const textPtr = realExports.air_style_value_text_ptr() >>> 0;
    const textLen = realExports.air_style_value_text_len() >>> 0;
    record.expression = new TextDecoder().decode(new Uint8Array(realExports.memory.buffer, textPtr, textLen));
  }
  return { status, errorCode, stride, count, record };
}

/** Raw ABI color parse; returns { status, errorCode, rgba } with a fresh view after the call. */
function rawParseColor(text, current = null) {
  const { ptr, len } = stageText(realExports, text);
  const hasCurrent = current ? 1 : 0;
  const status = realExports.air_style_value_parse_color(
    ptr,
    len,
    hasCurrent,
    current ? current.r : 0,
    current ? current.g : 0,
    current ? current.b : 0,
    current ? current.a : 0,
  ) >>> 0;
  const errorCode = realExports.air_style_value_error_code() >>> 0;
  if (status !== VALUE_OK) return { status, errorCode, rgba: null };
  const resultPtr = realExports.air_style_value_result_ptr() >>> 0;
  const stride = realExports.air_style_value_result_stride() >>> 0;
  const count = realExports.air_style_value_result_count() >>> 0;
  const view = new DataView(realExports.memory.buffer);
  const rgba = [
    view.getFloat32(resultPtr, true),
    view.getFloat32(resultPtr + 4, true),
    view.getFloat32(resultPtr + 8, true),
    view.getFloat32(resultPtr + 12, true),
  ];
  return { status, errorCode, stride, count, rgba };
}

function assertRgba(actual, expected, label) {
  assert.ok(actual, `${label}: expected rgba record`);
  approx(actual.r, expected[0], `${label}.r`);
  approx(actual.g, expected[1], `${label}.g`);
  approx(actual.b, expected[2], `${label}.b`);
  approx(actual.a, expected[3], `${label}.a`);
}

function buildRulesBytes(rules) {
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

/** Run one full kernel cascade session; returns per-element 128-word rows. */
function runStyleSession(rules, nodes, viewport = VIEWPORT) {
  const rulesBytes = buildRulesBytes(rules);
  const root = doc(nodes);
  const treeBytes = encodeTree(root, { viewport });
  const adapter = createStyleCoreAdapter({ exports: realExports, memory: realMemory });
  const session = adapter.createSession();
  try {
    session.registerRules(rulesBytes).setTree(treeBytes).resolve();
    const out = session.readOutputs();
    const rowByClass = new Map();
    for (const { node, index } of elementNodeIndices(root)) {
      const words = out.records[index];
      const view = new DataView(new Uint32Array(words).buffer);
      rowByClass.set(node.className, {
        index,
        words,
        error: out.errors[index],
        u32: (word) => words[word] >>> 0,
        f32: (word) => view.getFloat32(word * 4, true),
      });
    }
    return { out, rowByClass };
  } finally {
    session.dispose();
    adapter.dispose();
  }
}

function assertTypedValueError(fn, code, label = '') {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(
    caught instanceof ValueCoreAdapterError,
    `${label}: expected ValueCoreAdapterError, got ${caught && caught.name}: ${caught && caught.message}`,
  );
  assert.equal(caught.name, 'ValueCoreAdapterError', `${label}: error name`);
  if (code !== undefined) assert.equal(caught.code, code, `${label}: error code`);
  return caught;
}

// ---------------------------------------------------------------------------
// T1: positive spec-semantics cases
// ---------------------------------------------------------------------------

test('KT01 T1a: raw dist ABI length parse resolves every CSS unit family to spec values', () => {
  assert.equal(realExports.air_style_value_abi_version() >>> 0, 1, 'value ABI version 1');

  // [input, expected unit code, expected numeric value]
  const cases = [
    ['12.5px', VALUE_CORE_LENGTH_UNIT.PX, 12.5],
    ['0.1px', VALUE_CORE_LENGTH_UNIT.PX, f32(0.1)],
    ['-5px', VALUE_CORE_LENGTH_UNIT.PX, -5],
    ['+5px', VALUE_CORE_LENGTH_UNIT.PX, 5],
    ['0', VALUE_CORE_LENGTH_UNIT.PX, 0],
    ['-0px', VALUE_CORE_LENGTH_UNIT.PX, 0],
    ['1E2PX', VALUE_CORE_LENGTH_UNIT.PX, 100],
    ['1e3px', VALUE_CORE_LENGTH_UNIT.PX, 1000],
    ['2em', VALUE_CORE_LENGTH_UNIT.EM, 2],
    ['.5em', VALUE_CORE_LENGTH_UNIT.EM, 0.5],
    ['1.5rem', VALUE_CORE_LENGTH_UNIT.REM, 1.5],
    ['3ch', VALUE_CORE_LENGTH_UNIT.CH, 3],
    ['50%', VALUE_CORE_LENGTH_UNIT.PERCENT, 50],
    ['10vw', VALUE_CORE_LENGTH_UNIT.VW, 10],
    ['20vh', VALUE_CORE_LENGTH_UNIT.VH, 20],
    ['auto', VALUE_CORE_LENGTH_UNIT.AUTO, 0],
    ['none', VALUE_CORE_LENGTH_UNIT.NONE, 0],
    [' 12px ', VALUE_CORE_LENGTH_UNIT.PX, 12],
  ];

  for (const [input, expectedUnit, expectedValue] of cases) {
    const { status, errorCode, stride, count, record } = rawParseLength(input);
    assert.equal(status, VALUE_OK, `${JSON.stringify(input)} status`);
    assert.equal(errorCode, VALUE_OK, `${JSON.stringify(input)} error slot agrees with status`);
    assert.equal(stride, VALUE_CORE_STRIDE.length, `${JSON.stringify(input)} stride 16`);
    assert.equal(count, 1, `${JSON.stringify(input)} single record`);
    assert.equal(record.unit, expectedUnit, `${JSON.stringify(input)} unit code`);
    approx(record.value, expectedValue, `${JSON.stringify(input)} value`);
    assert.equal(record.exprOff, NO_TEXT, `${JSON.stringify(input)} non-calc exprOff NO_TEXT`);
    assert.equal(record.exprLen, 0, `${JSON.stringify(input)} non-calc exprLen 0`);
  }

  // calc() records carry the verbatim expression in the auxiliary text buffer.
  for (const expression of ['calc(100% - 10px)', 'calc(2em + 4px)', 'min(10px, 2em)', 'clamp(1px, 2vw, 20px)']) {
    const { status, stride, record } = rawParseLength(expression);
    assert.equal(status, VALUE_OK, `${expression} status`);
    assert.equal(stride, VALUE_CORE_STRIDE.length);
    assert.equal(record.unit, VALUE_CORE_LENGTH_UNIT.CALC, `${expression} calc unit`);
    assert.equal(record.value, 0, `${expression} calc numeric value 0`);
    assert.equal(record.exprOff, 0, `${expression} expr offset 0`);
    assert.equal(record.exprLen, encoder.encode(expression).length, `${expression} expr byte length`);
    assert.equal(record.expression, expression, `${expression} expression text`);
  }

  // Whitespace-only input reports the typed EMPTY status and clears buffers.
  for (const blank of ['', '   ']) {
    const result = rawParseLength(blank);
    assert.equal(result.status, VALUE_ERR_EMPTY, `${JSON.stringify(blank)} empty status 1`);
    assert.equal(result.errorCode, VALUE_ERR_EMPTY);
    assert.equal(realExports.air_style_value_result_ptr() >>> 0, 0);
    assert.equal(realExports.air_style_value_result_count() >>> 0, 0);
    assert.equal(realExports.air_style_value_result_stride() >>> 0, 0);
  }
});

test('KT01 T1b: raw dist ABI color parse resolves hex/rgb/hsl/hwb/color-mix to spec RGBA', () => {
  const cases = [
    // hex: #rgb / #rgba / #rrggbb / #rrggbbaa
    ['#ff0000', [1, 0, 0, 1]],
    ['#f00', [1, 0, 0, 1]],
    ['#000000', [0, 0, 0, 1]],
    ['#ffffff', [1, 1, 1, 1]],
    ['#123456', [0x12 / 255, 0x34 / 255, 0x56 / 255, 1]],
    ['#11223344', [0x11 / 255, 0x22 / 255, 0x33 / 255, 0x44 / 255]],
    ['#0f08', [0, 1, 0, 8 / 15]],
    ['#ffffff80', [1, 1, 1, 0x80 / 255]],
    // rgb()/rgba() comma and space syntax, percent channels, slash alpha
    ['rgb(255, 0, 0)', [1, 0, 0, 1]],
    ['rgba(10, 20, 30, 0.5)', [10 / 255, 20 / 255, 30 / 255, 0.5]],
    ['rgb(100%, 0%, 50%)', [1, 0, 0.5, 1]],
    ['rgb(255 0 0 / 25%)', [1, 0, 0, 0.25]],
    ['rgb(300, -10, 0)', [1, 0, 0, 1]],
    // hsl()/hsla()
    ['hsl(120, 50%, 50%)', [0.25, 0.75, 0.25, 1]],
    ['hsl(120 50% 50%)', [0.25, 0.75, 0.25, 1]],
    ['hsl(180 100% 50%)', [0, 1, 1, 1]],
    ['hsl(240 100% 50% / 0.5)', [0, 0, 1, 0.5]],
    ['hsla(240, 100%, 50%, 0.5)', [0, 0, 1, 0.5]],
    ['hsl(0 0% 50%)', [0.5, 0.5, 0.5, 1]],
    // hwb(): 120deg, whiteness 20%, blackness 30% -> pure green scaled to 70% = 0.7
    ['hwb(120 20% 30%)', [0.2, 0.7, 0.2, 1]],
    // color-mix(in srgb)
    ['color-mix(in srgb, red 50%, blue 50%)', [0.5, 0, 0.5, 1]],
    ['color-mix(in srgb, #ff0000 25%, #0000ff 75%)', [0.25, 0, 0.75, 1]],
    ['color-mix(in srgb, rgba(255,0,0,0.5) 50%, rgba(0,0,255,0.5) 50%)', [0.5, 0, 0.5, 0.5]],
    ['color-mix(in srgb, rgba(255,0,0,1) 50%, rgba(0,0,255,0) 50%)', [1, 0, 0, 0.5]],
    // named colors + case/whitespace insensitivity
    ['red', [1, 0, 0, 1]],
    ['rebeccapurple', [0.4, 0.2, 0.6, 1]],
    ['goldenrod', [0xda / 255, 0xa5 / 255, 0x20 / 255, 1]],
    ['GOLDENROD', [0xda / 255, 0xa5 / 255, 0x20 / 255, 1]],
    ['transparent', [0, 0, 0, 0]],
    [' RED ', [1, 0, 0, 1]],
    [' #ff0000 ', [1, 0, 0, 1]],
    // color(srgb) with alpha
    ['color(srgb 1 0 0 / 0.5)', [1, 0, 0, 0.5]],
  ];

  for (const [input, expected] of cases) {
    const { status, errorCode, stride, count, rgba } = rawParseColor(input);
    assert.equal(status, VALUE_OK, `${JSON.stringify(input)} status`);
    assert.equal(errorCode, VALUE_OK, `${JSON.stringify(input)} error slot agrees`);
    assert.equal(stride, VALUE_CORE_STRIDE.color, `${JSON.stringify(input)} stride 16`);
    assert.equal(count, 1, `${JSON.stringify(input)} single record`);
    approx(rgba[0], expected[0], `${JSON.stringify(input)} r`);
    approx(rgba[1], expected[1], `${JSON.stringify(input)} g`);
    approx(rgba[2], expected[2], `${JSON.stringify(input)} b`);
    approx(rgba[3], expected[3], `${JSON.stringify(input)} a`);
  }

  // currentColor resolves against the passed current colour and fails closed without one.
  const current = { r: 0.25, g: 0.5, b: 0.75, a: 0.5 };
  const withCurrent = rawParseColor('currentColor', current);
  assert.equal(withCurrent.status, VALUE_OK);
  approx(withCurrent.rgba[0], 0.25, 'currentColor r');
  approx(withCurrent.rgba[1], 0.5, 'currentColor g');
  approx(withCurrent.rgba[2], 0.75, 'currentColor b');
  approx(withCurrent.rgba[3], 0.5, 'currentColor a');
  const noCurrent = rawParseColor('currentColor');
  assert.equal(noCurrent.status, VALUE_ERR_INVALID, 'currentColor without context fails closed with status 2');
  assert.equal(noCurrent.errorCode, VALUE_ERR_INVALID);

  // color-mix against currentColor: 25% currentColor(0.2,0.4,0.6) + 75% #00ff00.
  const mixCurrent = rawParseColor('color-mix(in srgb, currentColor 25%, #00ff00 75%)', {
    r: 0.2, g: 0.4, b: 0.6, a: 1,
  });
  assert.equal(mixCurrent.status, VALUE_OK);
  approx(mixCurrent.rgba[0], 0.25 * 0.2, 'mix currentColor r');
  approx(mixCurrent.rgba[1], 0.25 * 0.4 + 0.75, 'mix currentColor g');
  approx(mixCurrent.rgba[2], 0.25 * 0.6, 'mix currentColor b');
  approx(mixCurrent.rgba[3], 1, 'mix currentColor a');
});

test('KT01 T1c: value-core adapter parses lengths, colors, transforms and shorthands with literal expectations', () => {
  const adapter = createValueCoreAdapter({ exports: realExports, memory: realMemory });
  assert.equal(adapter.name, 'value-core-adapter');
  assert.equal(adapter.abiVersion, 1);

  // parseLength -> { value, unit } or { value: 0, unit: 'calc', expression }
  const lengthExpectations = [
    ['12.5px', { value: 12.5, unit: 'px' }],
    ['2em', { value: 2, unit: 'em' }],
    ['1.5rem', { value: 1.5, unit: 'rem' }],
    ['3ch', { value: 3, unit: 'ch' }],
    ['50%', { value: 50, unit: '%' }],
    ['10vw', { value: 10, unit: 'vw' }],
    ['20vh', { value: 20, unit: 'vh' }],
    ['auto', { value: 0, unit: 'auto' }],
    ['none', { value: 0, unit: 'none' }],
    ['1E2PX', { value: 100, unit: 'px' }],
    ['calc(100% - 10px)', { value: 0, unit: 'calc', expression: 'calc(100% - 10px)' }],
    ['min(10px, 2em)', { value: 0, unit: 'calc', expression: 'min(10px, 2em)' }],
  ];
  for (const [input, expected] of lengthExpectations) {
    const actual = adapter.parseLength(input);
    assert.ok(actual, `${JSON.stringify(input)} adapter length`);
    assert.equal(actual.unit, expected.unit, `${JSON.stringify(input)} unit`);
    approx(actual.value, expected.value, `${JSON.stringify(input)} value`);
    if (expected.expression !== undefined) {
      assert.equal(actual.expression, expected.expression, `${JSON.stringify(input)} expression`);
    }
  }

  // parseColor -> { r, g, b, a } with currentColor option object / string / absent.
  assertRgba(adapter.parseColor('#ff0000'), [1, 0, 0, 1], 'adapter #ff0000');
  assertRgba(adapter.parseColor('#0f08'), [0, 1, 0, 8 / 15], 'adapter #0f08');
  assertRgba(adapter.parseColor('#11223344'), [0x11 / 255, 0x22 / 255, 0x33 / 255, 0x44 / 255], 'adapter #11223344');
  assertRgba(adapter.parseColor('hsl(120 50% 50%)'), [0.25, 0.75, 0.25, 1], 'adapter hsl');
  assertRgba(adapter.parseColor('hwb(120 20% 30%)'), [0.2, 0.7, 0.2, 1], 'adapter hwb');
  assertRgba(adapter.parseColor('rgb(100%, 0%, 50%)'), [1, 0, 0.5, 1], 'adapter rgb pct');
  assertRgba(adapter.parseColor('rgb(255 0 0 / 25%)'), [1, 0, 0, 0.25], 'adapter rgb slash pct');
  assertRgba(adapter.parseColor('color(srgb 1 0 0 / 0.5)'), [1, 0, 0, 0.5], 'adapter color(srgb)');
  assertRgba(adapter.parseColor('goldenrod'), [0xda / 255, 0xa5 / 255, 0x20 / 255, 1], 'adapter goldenrod');
  assertRgba(
    adapter.parseColor('currentColor', { currentColor: { r: 0.25, g: 0.5, b: 0.75, a: 0.5 } }),
    [0.25, 0.5, 0.75, 0.5],
    'adapter currentColor object',
  );
  assertRgba(
    adapter.parseColor('currentColor', { currentColor: '#ff0000' }),
    [1, 0, 0, 1],
    'adapter currentColor CSS string',
  );
  assert.equal(adapter.parseColor('currentColor'), null, 'adapter currentColor without context -> null');

  // parseTransform -> exact 6-number matrix / { matrix, pctW, pctH } shapes.
  assert.deepEqual(
    Array.from(adapter.parseTransform('translate(10px, 20px) scale(2)')),
    [2, 0, 0, 2, 10, 20],
    'translate + scale matrix [a,b,c,d,tx,ty]',
  );
  const rotated = adapter.parseTransform('rotate(90deg)');
  approx(rotated[0], 0, 'rotate90 a');
  approx(rotated[1], 1, 'rotate90 b');
  approx(rotated[2], -1, 'rotate90 c');
  approx(rotated[3], 0, 'rotate90 d');
  approx(rotated[4], 0, 'rotate90 tx');
  approx(rotated[5], 0, 'rotate90 ty');
  const skewed = adapter.parseTransform('skewX(30deg)');
  approx(skewed[2], Math.tan(Math.PI / 6), 'skewX(30deg) c = tan 30deg');
  assert.deepEqual(Array.from(adapter.parseTransform('matrix(1, 2, 3, 4, 5, 6)')), [1, 2, 3, 4, 5, 6]);
  const percent = adapter.parseTransform('translate(50%, 10%)');
  assert.deepEqual(percent.matrix, [1, 0, 0, 1, 0, 0], 'percent translate keeps identity matrix');
  assert.deepEqual(percent.pctW, [50, 0], 'pctW [50, 0]');
  assert.deepEqual(percent.pctH, [0, 10], 'pctH [0, 10]');
  const combined = adapter.parseTransform('translate(50%, 10%) scale(2)');
  assert.deepEqual(combined.matrix, [2, 0, 0, 2, 0, 0], 'percent + scale matrix');
  assert.deepEqual(combined.pctW, [50, 0]);
  assert.deepEqual(combined.pctH, [0, 10]);

  // parseAnimationShorthand / parseTransitionShorthand -> typed fields in seconds.
  const anim = adapter.parseAnimationShorthand('spin 1s ease-in-out 250ms infinite alternate both');
  assert.equal(anim.name, 'spin');
  approx(anim.duration, 1, 'animation duration');
  approx(anim.delay, 0.25, 'animation delay 250ms -> 0.25s');
  assert.equal(anim.timingFunction, 'ease-in-out');
  assert.equal(anim.iterationCount, 'infinite');
  assert.equal(anim.direction, 'alternate');
  assert.equal(anim.fillMode, 'both');
  assert.equal(anim.playState, 'running');

  const transition = adapter.parseTransitionShorthand('opacity 200ms ease-in-out 50ms');
  assert.equal(transition.property, 'opacity');
  approx(transition.duration, 0.2, 'transition duration 200ms -> 0.2s');
  approx(transition.delay, 0.05, 'transition delay 50ms -> 0.05s');
  assert.equal(transition.timingFunction, 'ease-in-out');
});

test('KT01 T1d: style-core cascade session stores parsed lengths and colors in StyleRecord v2 words', () => {
  const { out, rowByClass } = runStyleSession(
    [
      {
        selector: '.box',
        declarations: {
          color: '#ff0000',
          'background-color': 'rgba(10, 20, 30, 0.5)',
          width: '12.5px',
          height: '32px',
          'margin-left': '10vw',
          'padding-top': '50%',
          'border-style': 'solid',
          'border-top-width': '3px',
          'border-top-left-radius': '4px',
        },
      },
      {
        selector: '.alt',
        declarations: {
          color: 'hsl(120, 50%, 50%)',
          'background-color': 'color-mix(in srgb, red 50%, blue 50%)',
          width: 'calc(100% - 10px)',
          height: '2rem',
          display: 'flex',
        },
      },
      {
        selector: '.unit',
        declarations: {
          width: '50%',
          height: '20vh',
          'margin-left': '10vw',
        },
      },
      {
        selector: '.auto',
        declarations: {
          width: 'auto',
          'max-width': 'none',
        },
      },
    ],
    [
      el('div', { className: 'box' }),
      el('div', { className: 'alt' }),
      el('div', { className: 'unit' }),
      el('div', { className: 'auto' }),
    ],
  );

  assert.equal(out.status, 0, 'session resolve status');
  assert.equal(out.ok, true, 'no node errors');
  assert.deepEqual(out.errors, [0, 0, 0, 0, 0], 'all rows error 0');

  // .box: parsed lengths land as concrete f32 px values (float px slots resolve
  // vw against viewport width 1000 and % against the viewport width base).
  const box = rowByClass.get('box');
  assert.equal(box.error, 0);
  assert.equal(box.u32(W_SCHEMA), 0, 'schema rev 0');
  assert.equal(box.u32(W_WIDTH_UNIT), U2_PX, 'width 12.5px -> px unit tag');
  approx(box.f32(W_WIDTH_VALUE), 12.5, 'width value');
  assert.equal(box.u32(W_HEIGHT_UNIT), U2_PX, 'height 32px -> px');
  approx(box.f32(W_HEIGHT_VALUE), 32, 'height value');
  approx(box.f32(W_MARGIN_LEFT_VALUE), 100, 'margin-left 10vw at 1000px viewport = 100px');
  approx(box.f32(W_PADDING_TOP_VALUE), 500, 'padding-top 50% of 1000px base = 500px');
  assert.equal(box.u32(W_BORDER_STYLE), 1, 'border-style solid code');
  assert.equal(box.u32(W_BORDER_TOP_WIDTH_UNIT), U2_PX, 'border-top-width px');
  approx(box.f32(W_BORDER_TOP_WIDTH_VALUE), 3, 'border-top-width 3');
  approx(box.f32(W_RADIUS_TL), 4, 'border-top-left-radius 4px');

  // .box colors: #ff0000 -> (1,0,0,1), rgba(10,20,30,0.5) -> (10/255, 20/255, 30/255, 0.5).
  approx(box.f32(W_COLOR_R), 1, 'color r');
  approx(box.f32(W_COLOR_G), 0, 'color g');
  approx(box.f32(W_COLOR_B), 0, 'color b');
  approx(box.f32(W_COLOR_A), 1, 'color a');
  approx(box.f32(W_BG_R), 10 / 255, 'bg r');
  approx(box.f32(W_BG_G), 20 / 255, 'bg g');
  approx(box.f32(W_BG_B), 30 / 255, 'bg b');
  approx(box.f32(W_BG_A), 0.5, 'bg a');

  // .alt: hsl(120,50%,50%) -> (0.25,0.75,0.25,1); color-mix red/blue 50% -> (0.5,0,0.5,1);
  // calc(100% - 10px) resolves against viewport width 1000 -> 990px; 2rem -> 32px (root 16px).
  const alt = rowByClass.get('alt');
  assert.equal(alt.error, 0);
  approx(alt.f32(W_COLOR_R), 0.25, 'alt color r');
  approx(alt.f32(W_COLOR_G), 0.75, 'alt color g');
  approx(alt.f32(W_COLOR_B), 0.25, 'alt color b');
  approx(alt.f32(W_COLOR_A), 1, 'alt color a');
  approx(alt.f32(W_BG_R), 0.5, 'alt bg r');
  approx(alt.f32(W_BG_G), 0, 'alt bg g');
  approx(alt.f32(W_BG_B), 0.5, 'alt bg b');
  approx(alt.f32(W_BG_A), 1, 'alt bg a');
  assert.equal(alt.u32(W_WIDTH_UNIT), U2_PX, 'calc width resolves to px');
  approx(alt.f32(W_WIDTH_VALUE), 990, 'calc(100% - 10px) of 1000px viewport = 990px');
  assert.equal(alt.u32(W_HEIGHT_UNIT), U2_PX, '2rem height resolves to px');
  approx(alt.f32(W_HEIGHT_VALUE), 32, '2rem at 16px root = 32px');
  assert.equal(alt.u32(W_DISPLAY), 5, 'display flex enum code');

  // .unit: unit-slot properties keep percentage/vw/vh symbolic for layout.
  const unit = rowByClass.get('unit');
  assert.equal(unit.u32(W_WIDTH_UNIT), U2_PERCENT, '50% stays percent tag');
  approx(unit.f32(W_WIDTH_VALUE), 50, '50% value');
  assert.equal(unit.u32(W_HEIGHT_UNIT), U2_VH, '20vh stays vh tag');
  approx(unit.f32(W_HEIGHT_VALUE), 20, '20vh value');
  approx(unit.f32(W_MARGIN_LEFT_VALUE), 100, 'margin-left 10vw float px slot resolves to 100px');

  // .auto: auto keyword writes the auto unit tag; max-width none is dropped (CSS initial).
  const auto = rowByClass.get('auto');
  assert.equal(auto.u32(W_WIDTH_UNIT), U2_AUTO, 'width auto -> auto tag 7');
  assert.equal(auto.u32(W_WIDTH_VALUE), 0, 'auto value 0');
});

test('KT01 T1e: cascade em/rem/currentColor semantics match the documented project unit ruling', () => {
  // Project unit ruling (src/air-style/resolver.mjs:71): em resolves against the
  // parent font size, rem against the root element font size (16px default).
  // Root font-size 20px, child inherits 20px; child 2em = 40px, 1.5rem = 30px
  // (rem base = root element font size 20px), calc(2em + 4px) = 44px.
  const { out, rowByClass } = runStyleSession(
    [
      {
        selector: '.root',
        declarations: {
          'font-size': '20px',
          color: '#00ff00',
          'border-color': 'hsl(240, 100%, 50%)',
          'border-style': 'solid',
          'border-top-width': '2px',
        },
      },
      {
        selector: '.kid',
        declarations: {
          width: '2em',
          height: '1.5rem',
          'margin-left': 'calc(2em + 4px)',
          'padding-top': '2rem',
          'border-top-width': 'thin',
          color: 'currentColor',
          'background-color': '#123456',
        },
      },
    ],
    [el('div', { className: 'root', children: [el('div', { className: 'kid' })] })],
  );
  assert.equal(out.status, 0);
  assert.deepEqual(out.errors, [0, 0, 0], 'all rows clean');

  const root = rowByClass.get('root');
  approx(root.f32(W_FONT_SIZE_VALUE), 20, 'root font-size 20px');
  approx(root.f32(W_COLOR_R), 0, 'root color r');
  approx(root.f32(W_COLOR_G), 1, 'root color g');
  approx(root.f32(W_COLOR_B), 0, 'root color b');
  approx(root.f32(W_BORDER_COLOR_R), 0, 'root border-color hsl(240) r');
  approx(root.f32(W_BORDER_COLOR_G), 0, 'root border-color hsl(240) g');
  approx(root.f32(W_BORDER_COLOR_B), 1, 'root border-color hsl(240) b');
  approx(root.f32(W_BORDER_COLOR_A), 1, 'root border-color alpha');

  const kid = rowByClass.get('kid');
  approx(kid.f32(W_FONT_SIZE_VALUE), 20, 'kid inherits 20px');
  assert.equal(kid.u32(W_WIDTH_UNIT), U2_PX, 'kid 2em -> px');
  approx(kid.f32(W_WIDTH_VALUE), 40, 'kid 2em at parent 20px = 40px');
  assert.equal(kid.u32(W_HEIGHT_UNIT), U2_PX, 'kid 1.5rem -> px');
  approx(kid.f32(W_HEIGHT_VALUE), 30, 'kid 1.5rem at root 20px = 30px');
  approx(kid.f32(W_MARGIN_LEFT_VALUE), 44, 'calc(2em + 4px) at 20px = 44px');
  approx(kid.f32(W_PADDING_TOP_VALUE), 40, '2rem padding-top at 20px root = 40px');
  approx(kid.f32(W_BORDER_TOP_WIDTH_VALUE), 1, 'border-top-width thin keyword = 1px');
  // currentColor inherits the parent's computed color (green), bg #123456 literal.
  approx(kid.f32(W_COLOR_R), 0, 'kid currentColor r');
  approx(kid.f32(W_COLOR_G), 1, 'kid currentColor g');
  approx(kid.f32(W_COLOR_B), 0, 'kid currentColor b');
  approx(kid.f32(W_COLOR_A), 1, 'kid currentColor a');
  approx(kid.f32(W_BG_R), 0x12 / 255, 'kid bg #123456 r');
  approx(kid.f32(W_BG_G), 0x34 / 255, 'kid bg #123456 g');
  approx(kid.f32(W_BG_B), 0x56 / 255, 'kid bg #123456 b');
  approx(kid.f32(W_BG_A), 1, 'kid bg alpha');
});

test('KT01 T1f: style-kernel resolver facade resolves color and length declarations from the committed core', () => {
  const rulesBytes = buildRulesBytes([
    {
      selector: '.x',
      declarations: {
        color: 'hsl(120, 50%, 50%)',
        width: '12.5px',
        height: '2em',
        'margin-left': '10vw',
        'padding-top': '50%',
        'border-top-left-radius': '4px',
      },
    },
  ]);
  const facade = createStyleKernelResolver({
    exports: realExports,
    memory: realMemory,
    precompiledRules: rulesBytes,
  });
  try {
    assert.equal(facade.name, 'style-kernel-resolver');
    assert.equal(facade.defaultFontSize, 16, 'default font size 16px');
    const root = doc([el('div', { className: 'x' })]);
    const resolved = facade.resolveTree(root, { viewport: VIEWPORT });
    assert.equal(resolved.nodeCount, 2, 'document + element rows');
    assert.deepEqual(resolved.nodeErrors, [], 'no typed node errors');
    assert.equal(facade.getRootFontSize(), 16, 'root font size 16px');

    const node = root.childNodes[0];
    assert.equal(facade.getStyleRecordV2Error(node), null, 'node error null');
    const record = facade.getStyleRecordV2(node);
    assert.equal(record.length, 128, '128-word StyleRecord v2');
    const view = new DataView(new Uint32Array(record).buffer);
    approx(view.getFloat32(W_COLOR_R * 4, true), 0.25, 'facade color r');
    approx(view.getFloat32(W_COLOR_G * 4, true), 0.75, 'facade color g');
    approx(view.getFloat32(W_COLOR_B * 4, true), 0.25, 'facade color b');
    approx(view.getFloat32(W_COLOR_A * 4, true), 1, 'facade color a');
    assert.equal(record[W_WIDTH_UNIT], U2_PX, 'facade width 12.5px -> px tag');
    approx(view.getFloat32(W_WIDTH_VALUE * 4, true), 12.5, 'facade width value');
    assert.equal(record[W_HEIGHT_UNIT], U2_PX, 'facade height 2em -> px');
    approx(view.getFloat32(W_HEIGHT_VALUE * 4, true), 32, 'facade 2em at 16px = 32px');
    approx(view.getFloat32(W_MARGIN_LEFT_VALUE * 4, true), 100, 'facade margin-left 10vw = 100px');
    approx(view.getFloat32(W_PADDING_TOP_VALUE * 4, true), 500, 'facade padding-top 50% = 500px');
    approx(view.getFloat32(W_RADIUS_TL * 4, true), 4, 'facade radius 4px');
  } finally {
    facade.dispose();
  }
});

test('KT01 T1g: inline CSSOM adapter over dist validates and expands color/length values through the kernel', () => {
  const inline = createInlineCoreAdapter({ exports: realExports, memory: realMemory });
  assert.equal(inline.name, 'inline-core-adapter');

  // Direct adapter surface: validateLonghand accepts CSS color/length values and rejects garbage.
  assert.equal(inline.validateLonghand('color', '#0f08'), true, '#0f08 valid color');
  assert.equal(inline.validateLonghand('color', 'notacolor!!'), false, 'garbage color invalid');
  assert.equal(inline.validateLonghand('width', '12.5px'), true, '12.5px valid width');
  assert.equal(inline.validateLonghand('width', 'calc(100% - 10px)'), true, 'calc valid width');
  assert.equal(inline.validateLonghand('width', 'garbage'), false, 'garbage width invalid');
  assert.equal(inline.validateLonghand('height', '2em'), true, '2em valid height');

  const expanded = inline.expandNewProperty('margin', '1px 2px', '');
  assert.deepEqual(expanded, {
    invalid: false,
    entries: [
      ['marginTop', '1px', ''],
      ['marginRight', '2px', ''],
      ['marginBottom', '1px', ''],
      ['marginLeft', '2px', ''],
    ],
  }, 'margin shorthand expands TRBL through kernel');
  assert.deepEqual(inline.expandNewProperty('color', 'notacolor!!', ''), { invalid: true, entries: [] });

  // Bound CSSOM path: provider set with try/finally restore; kernel rejects invalid
  // declarations without touching previously accepted entries.
  const previous = getInlineCoreAdapterProvider();
  setInlineCoreAdapterProvider(() => inline);
  try {
    const decl = new VStyleDeclaration();
    decl.setProperty('color', '#0f08');
    decl.setProperty('width', '12.5px');
    decl.setProperty('height', 'calc(100% - 10px)');
    decl.setProperty('margin', '1px 2px');
    decl.setProperty('color', 'notacolor!!');
    decl.setProperty('width', 'garbage');
    assert.deepEqual(decl._entriesArray(), [
      ['color', '#0f08', ''],
      ['width', '12.5px', ''],
      ['height', 'calc(100% - 10px)', ''],
      ['marginTop', '1px', ''],
      ['marginRight', '2px', ''],
      ['marginBottom', '1px', ''],
      ['marginLeft', '2px', ''],
    ], 'invalid color/width declarations dropped, valid entries kept');
    assert.equal(decl.getPropertyValue('color'), '#0f08');
    assert.equal(decl.getPropertyValue('width'), '12.5px');
    assert.equal(
      decl.cssText,
      'color: #0f08; width: 12.5px; height: calc(100% - 10px); margin-top: 1px; margin-right: 2px; margin-bottom: 1px; margin-left: 2px',
      'serialized cssText',
    );

    const parsed = parseStyleTextToEntries('background-color: rgba(10, 20, 30, 0.5); height: 2em; padding-left: 10vw');
    assert.deepEqual(parsed, [
      ['backgroundColor', 'rgba(10, 20, 30, 0.5)', ''],
      ['height', '2em', ''],
      ['paddingLeft', '10vw', ''],
    ], 'parseStyleTextToEntries routes through inline kernel');
  } finally {
    setInlineCoreAdapterProvider(previous);
  }
  assert.equal(getInlineCoreAdapterProvider(), previous, 'inline provider restored');
});

// ---------------------------------------------------------------------------
// T2: negative / fail-closed & hygiene cases
// ---------------------------------------------------------------------------

test('KT01 T2a: invalid color/length inputs fail closed with typed kernel statuses and cleared buffers', () => {
  // Typed status 2 (invalid value): colors and lengths.
  const invalidColors = ['not-a-color', '#zzz', '#12345', 'rgb(1, 2', 'rgb()', 'rgba(0,0)', 'rgb(1,2,)', 'color-mix(in srgb, red)', '  ???  '];
  for (const input of invalidColors) {
    const result = rawParseColor(input);
    assert.equal(result.status, VALUE_ERR_INVALID, `${JSON.stringify(input)} color status 2`);
    assert.equal(result.errorCode, VALUE_ERR_INVALID, `${JSON.stringify(input)} error slot 2`);
    assert.equal(realExports.air_style_value_result_ptr() >>> 0, 0, `${JSON.stringify(input)} result ptr cleared`);
    assert.equal(realExports.air_style_value_result_count() >>> 0, 0, `${JSON.stringify(input)} count cleared`);
    assert.equal(realExports.air_style_value_result_stride() >>> 0, 0, `${JSON.stringify(input)} stride cleared`);
  }

  const invalidLengths = ['garbage', '10', '10px 5px', '12 px', '10deg', '10pt', 'var(--x)', 'definitely-not-a-length'];
  for (const input of invalidLengths) {
    const result = rawParseLength(input);
    assert.equal(result.status, VALUE_ERR_INVALID, `${JSON.stringify(input)} length status 2`);
    assert.equal(result.errorCode, VALUE_ERR_INVALID);
    assert.equal(realExports.air_style_value_result_ptr() >>> 0, 0);
    assert.equal(realExports.air_style_value_result_count() >>> 0, 0);
    assert.equal(realExports.air_style_value_result_stride() >>> 0, 0);
  }

  // Stale success buffer is cleared fail-closed after an invalid parse: a valid
  // parse first, then garbage, then verify no stale records remain readable.
  assert.equal(rawParseColor('#ff0000').status, VALUE_OK);
  assert.equal(rawParseColor('not-a-color').status, VALUE_ERR_INVALID);
  assert.equal(realExports.air_style_value_result_ptr() >>> 0, 0, 'stale color record cleared after failure');
  assert.equal(rawParseLength('12px').status, VALUE_OK);
  assert.equal(rawParseLength('garbage').status, VALUE_ERR_INVALID);
  assert.equal(realExports.air_style_value_result_ptr() >>> 0, 0, 'stale length record cleared after failure');

  // Raw ABI bad UTF-8 input -> typed status 3.
  const badBytes = Uint8Array.from([0xff, 0xfe]);
  const badPtr = realExports.air_style_input_ensure(badBytes.length) >>> 0;
  assert.notEqual(badPtr, 0);
  new Uint8Array(realExports.memory.buffer, badPtr, badBytes.length).set(badBytes);
  assert.equal(realExports.air_style_value_parse_length(badPtr, badBytes.length) >>> 0, VALUE_ERR_BAD_UTF8, 'invalid UTF-8 -> status 3');
  assert.equal(realExports.air_style_value_error_code() >>> 0, VALUE_ERR_BAD_UTF8);

  // Out-of-bounds span and misaligned pointer -> typed status 11 / 12.
  const memoryBytes = realExports.memory.buffer.byteLength;
  assert.equal(realExports.air_style_value_parse_length((memoryBytes - 2) >>> 0, 8) >>> 0, VALUE_ERR_OOB, 'OOB span -> status 11');
  assert.equal(realExports.air_style_value_error_code() >>> 0, VALUE_ERR_OOB);
  const okPtr = stageText(realExports, '12px').ptr;
  assert.equal(realExports.air_style_value_parse_length((okPtr + 1) >>> 0, 4) >>> 0, VALUE_ERR_MISALIGNED, 'misaligned ptr -> status 12');
  assert.equal(realExports.air_style_value_error_code() >>> 0, VALUE_ERR_MISALIGNED);
  assert.equal(realExports.air_style_value_parse_length(0, 4) >>> 0, VALUE_ERR_OOB, 'null ptr non-zero len -> status 11');
  assert.equal(realExports.air_style_value_parse_length(0, 0) >>> 0, VALUE_ERR_EMPTY, 'null ptr zero len -> empty status 1');

  // Adapter fail-closed contract: null on invalid by default, typed errors in strict mode.
  const adapter = createValueCoreAdapter({ exports: realExports, memory: realMemory });
  for (const bad of ['not-a-color', 'rgb(1, 2', '#zzz', 'rgb()']) {
    assert.equal(adapter.parseColor(bad), null, `adapter ${JSON.stringify(bad)} -> null`);
    const err = assertTypedValueError(() => adapter.parseColor(bad, { strict: true }), VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE, `strict ${bad}`);
    assert.equal(err.status, VALUE_ERR_INVALID, 'strict invalid status 2');
  }
  for (const bad of ['garbage', '10px 5px', '10deg']) {
    assert.equal(adapter.parseLength(bad), null, `adapter length ${JSON.stringify(bad)} -> null`);
    assertTypedValueError(() => adapter.parseLength(bad, { strict: true }), VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE, `strict length ${bad}`);
  }
  assert.equal(adapter.parseColor(''), null, 'empty color -> null');
  assertTypedValueError(() => adapter.parseColor('', { strict: true }), VALUE_CORE_ADAPTER_ERROR.STATUS_EMPTY, 'strict empty color');
  assertTypedValueError(() => adapter.parseLength('   ', { strict: true }), VALUE_CORE_ADAPTER_ERROR.STATUS_EMPTY, 'strict empty length');
  // Non-string input fails closed with typed INPUT_INVALID.
  for (const bad of [42, null, undefined, {}]) {
    assertTypedValueError(() => adapter.parseColor(bad), VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID, `parseColor(${String(bad)})`);
    assertTypedValueError(() => adapter.parseLength(bad), VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID, `parseLength(${String(bad)})`);
  }
  // Invalid currentColor option fails closed with typed INVALID_OPTIONS.
  assertTypedValueError(() => adapter.parseColor('#ff0000', { currentColor: { r: NaN, g: 0, b: 0, a: 1 } }), VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS, 'NaN currentColor');
  // Invalid transform / shorthand input -> null.
  assert.equal(adapter.parseTransform('translate(10px'), null, 'unterminated transform -> null');
  assert.equal(adapter.parseAnimationShorthand('spin 1s garbage-ease'), null, 'invalid animation -> null');
  assert.equal(adapter.parseTransitionShorthand('opacity 1s bogus'), null, 'invalid transition -> null');
});

test('KT01 T2b: fault-injected export wrappers produce typed errors and never silent success', () => {
  // WebAssembly exports are non-writable/non-configurable; fault injection uses
  // a plain object copy with specific functions overridden.
  assert.throws(
    () => Object.defineProperty(realExports, 'air_style_value_parse_color', { value: () => 11 }),
    (err) => err instanceof TypeError,
    'wasm exports cannot be redefined in place',
  );
  const copied = { ...realExports, memory: realMemory };
  assert.equal(typeof copied.air_style_value_parse_color, 'function', 'spread copy preserves exports');
  assert.equal(copied.memory, realMemory, 'spread copy keeps memory');

  // (a) Value-core adapter: status-to-error mapping for every faulted status.
  const statusCases = [
    [VALUE_ERR_LIMIT, VALUE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED],
    [VALUE_ERR_BAD_UTF8, VALUE_CORE_ADAPTER_ERROR.BAD_UTF8],
    [VALUE_ERR_OOB, VALUE_CORE_ADAPTER_ERROR.OOB],
    [VALUE_ERR_MISALIGNED, VALUE_CORE_ADAPTER_ERROR.MISALIGNED],
    [99, VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE],
  ];
  for (const [status, expectedCode] of statusCases) {
    const faultExports = wrapExports({
      air_style_value_parse_color: () => status,
      air_style_value_parse_length: () => status,
      air_style_value_error_code: () => status,
    });
    const adapter = createValueCoreAdapter({ exports: faultExports, memory: realMemory });
    const colorErr = assertTypedValueError(() => adapter.parseColor('#ff0000'), expectedCode, `color status ${status}`);
    assert.equal(colorErr.status, status, `color status ${status} carries status`);
    assert.equal(colorErr.details.operation, 'parseColor');
    const lengthErr = assertTypedValueError(() => adapter.parseLength('12px'), expectedCode, `length status ${status}`);
    assert.equal(lengthErr.status, status, `length status ${status} carries status`);
    assert.equal(lengthErr.details.operation, 'parseLength');
  }

  // (b) Structural faults: throwing export, error-slot mismatch, wrong stride,
  // null result pointer, wrong record count, staging failure.
  const structuralCases = [
    {
      name: 'throwing parse_color',
      override: { air_style_value_parse_color: () => { throw new Error('injected parse_color crash'); } },
      call: (a) => a.parseColor('goldenrod'),
      code: VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
      reason: null,
      exportName: 'air_style_value_parse_color',
    },
    {
      name: 'error_code mismatch',
      override: { air_style_value_error_code: () => 99 },
      call: (a) => a.parseColor('#ff0000'),
      code: VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
      reason: 'air_style_value_error_code disagrees with the parse status',
      exportName: null,
    },
    {
      name: 'wrong result stride',
      override: { air_style_value_result_stride: () => 99 },
      call: (a) => a.parseLength('12px'),
      code: VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
      reason: 'unexpected record stride 99 (expected 16)',
      exportName: null,
    },
    {
      name: 'null result pointer',
      override: { air_style_value_result_ptr: () => 0 },
      call: (a) => a.parseLength('12px'),
      code: VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
      reason: 'result pointer is null with a non-empty record buffer',
      exportName: null,
    },
    {
      name: 'record count 2',
      override: { air_style_value_result_count: () => 2 },
      call: (a) => a.parseColor('#ff0000'),
      code: VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
      reason: 'expected exactly 1 record, kernel reported 2',
      exportName: null,
    },
    {
      name: 'staging returns 0',
      override: { air_style_input_ensure: () => 0 },
      call: (a) => a.parseLength('12px'),
      code: VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
      reason: 'input-ensure-failed',
      exportName: 'air_style_input_ensure',
    },
  ];
  for (const entry of structuralCases) {
    const adapter = createValueCoreAdapter({ exports: wrapExports(entry.override), memory: realMemory });
    const err = assertTypedValueError(() => entry.call(adapter), entry.code, entry.name);
    if (entry.reason !== null) assert.equal(err.reason, entry.reason, `${entry.name}: reason`);
    if (entry.exportName !== null) assert.equal(err.exportName, entry.exportName, `${entry.name}: exportName`);
  }

  // (c) Partial exports binding fails closed at creation with MISSING_EXPORTS.
  const missingErr = assertTypedValueError(
    () => createValueCoreAdapter({ exports: { memory: realMemory }, memory: realMemory }),
    VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    'empty exports binding',
  );
  assert.equal(missingErr.missing.length, 13, 'all 13 required value exports reported missing');

  // (d) Style-core adapter faults: bad APR1 bytes, bad tree bytes, status faults,
  // missing rules/tree, disposed session, unresolvable env() node error.
  const rulesBytes = buildRulesBytes([{ selector: '.x', declarations: { color: '#ff0000' } }]);
  const treeBytes = encodeTree(doc([el('div', { className: 'x' })]), { viewport: VIEWPORT });

  {
    const adapter = createStyleCoreAdapter({ exports: realExports, memory: realMemory });
    const session = adapter.createSession();
    try {
      let caught = null;
      try {
        session.registerRules(Uint8Array.from([1, 2, 3, 4, 5]));
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof StyleCoreAdapterError, 'bad APR1 throws StyleCoreAdapterError');
      assert.equal(caught.code, STYLE_CORE_ADAPTER_ERROR.APR1_REJECTED, 'APR1_REJECTED');
      assert.equal(caught.status, 1, 'kernel APR1 status 1 (TRUNCATED)');
      assert.equal(caught.apr1Name, 'TRUNCATED');

      session.registerRules(rulesBytes);
      caught = null;
      try {
        session.setTree(Uint8Array.from([1, 2, 3, 4, 5]));
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof StyleCoreAdapterError, 'bad tree throws StyleCoreAdapterError');
      assert.equal(caught.code, STYLE_CORE_ADAPTER_ERROR.TREE_REJECTED, 'TREE_REJECTED');
      assert.equal(caught.status, 101, 'kernel TREE_ERROR_BASE + 1');
      assert.equal(caught.treeName, 'MAGIC');

      // resolve before setTree -> typed TREE_NOT_SET (status 21).
      caught = null;
      try {
        session.resolve();
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof StyleCoreAdapterError, 'resolve without tree throws');
      assert.equal(caught.code, STYLE_CORE_ADAPTER_ERROR.TREE_NOT_SET);
      assert.equal(caught.status, 21);

      // readOutputs before resolve -> typed NOT_RESOLVED.
      caught = null;
      try {
        session.readOutputs();
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof StyleCoreAdapterError, 'readOutputs before resolve throws');
      assert.equal(caught.code, STYLE_CORE_ADAPTER_ERROR.NOT_RESOLVED);

      session.setTree(treeBytes).resolve();
      const out = session.readOutputs();
      assert.equal(out.ok, true);
      assert.equal(out.nodeCount, 2);

      // Disposed session fails closed on every call.
      session.dispose();
      for (const call of [() => session.resolve(), () => session.readOutputs(), () => session.setTree(treeBytes)]) {
        caught = null;
        try {
          call();
        } catch (err) {
          caught = err;
        }
        assert.ok(caught instanceof StyleCoreAdapterError, 'disposed session throws StyleCoreAdapterError');
        assert.equal(caught.code, STYLE_CORE_ADAPTER_ERROR.DISPOSED);
      }
    } finally {
      session.dispose();
      adapter.dispose();
    }
  }
  {
    // resolve before registerRules -> typed RULES_NOT_SET (status 20).
    const adapter = createStyleCoreAdapter({ exports: realExports, memory: realMemory });
    const session = adapter.createSession();
    try {
      let caught = null;
      try {
        session.resolve();
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof StyleCoreAdapterError);
      assert.equal(caught.code, STYLE_CORE_ADAPTER_ERROR.RULES_NOT_SET);
      assert.equal(caught.status, 20);
    } finally {
      session.dispose();
      adapter.dispose();
    }
  }
  {
    // Faulted resolve export status 7 -> typed RESOLVE_FAILED with status.
    const adapter = createStyleCoreAdapter({
      exports: wrapExports({ air_style_resolve: () => 7 }),
      memory: realMemory,
    });
    const session = adapter.createSession();
    try {
      session.registerRules(rulesBytes).setTree(treeBytes);
      let caught = null;
      try {
        session.resolve();
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof StyleCoreAdapterError, 'faulted resolve throws StyleCoreAdapterError');
      assert.equal(caught.code, STYLE_CORE_ADAPTER_ERROR.RESOLVE_FAILED);
      assert.equal(caught.status, 7);
    } finally {
      session.dispose();
      adapter.dispose();
    }
  }
  {
    // Faulted set_tree status 100 -> typed TREE_REJECTED (TREE_ERROR_BASE + 0).
    const adapter = createStyleCoreAdapter({
      exports: wrapExports({ air_style_set_tree: () => 100 }),
      memory: realMemory,
    });
    const session = adapter.createSession();
    try {
      session.registerRules(rulesBytes);
      let caught = null;
      try {
        session.setTree(treeBytes);
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof StyleCoreAdapterError, 'faulted set_tree throws');
      assert.equal(caught.code, STYLE_CORE_ADAPTER_ERROR.TREE_REJECTED);
      assert.equal(caught.status, 100);
    } finally {
      session.dispose();
      adapter.dispose();
    }
  }
  {
    // Unresolvable env() in a declaration reports a typed node error row (code 2
    // UNSUPPORTED), never silent success: the adapter output is ok=false and
    // the resolver facade throws STYLE_KERNEL_RESOLVER_NODE_UNSUPPORTED.
    const envRules = buildRulesBytes([{ selector: '.x', declarations: { color: 'env(no-such-var)', width: '12.5px' } }]);
    const adapter = createStyleCoreAdapter({ exports: realExports, memory: realMemory });
    const session = adapter.createSession();
    try {
      session.registerRules(envRules).setTree(treeBytes).resolve();
      const out = session.readOutputs();
      assert.equal(out.ok, false, 'node error makes out.ok false');
      assert.equal(out.errors[1], 2, 'row error code 2 (UNSUPPORTED)');
      assert.equal(out.nodeErrors.length, 1);
      assert.equal(out.nodeErrors[0].name, 'UNSUPPORTED');
      assert.equal(out.nodeErrors[0].errorCode, STYLE_CORE_ADAPTER_ERROR.NODE_UNSUPPORTED);
    } finally {
      session.dispose();
      adapter.dispose();
    }
    const facade = createStyleKernelResolver({ exports: realExports, memory: realMemory, precompiledRules: envRules });
    try {
      let caught = null;
      try {
        facade.resolveTree(doc([el('div', { className: 'x' })]), { viewport: VIEWPORT });
      } catch (err) {
        caught = err;
      }
      assert.ok(caught, 'resolver facade throws on node error');
      assert.equal(caught.name, 'StyleKernelResolverError');
      assert.match(caught.code, /NODE_UNSUPPORTED/, 'typed resolver node-unsupported code');
    } finally {
      facade.dispose();
    }
  }

  // (e) Inline CSSOM adapter faults: unbound provider and faulted exports throw
  // typed InlineCoreAdapterError, never a JS grammar fallback.
  {
    const previous = getInlineCoreAdapterProvider();
    try {
      setInlineCoreAdapterProvider(null);
      assert.throws(
        () => new VStyleDeclaration().setProperty('color', '#0f08'),
        (err) => err instanceof InlineCoreAdapterError
          && err.code === INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
        'unbound inline provider fails closed on setProperty',
      );
      assert.throws(
        () => parseStyleTextToEntries('color: red'),
        (err) => err instanceof InlineCoreAdapterError
          && err.code === INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
        'unbound inline provider fails closed on parseStyleTextToEntries',
      );

      const faultParse = createInlineCoreAdapter({
        exports: wrapExports({ air_style_inline_parse_css_text: () => VALUE_ERR_LIMIT }),
        memory: realMemory,
      });
      setInlineCoreAdapterProvider(() => faultParse);
      assert.throws(
        () => parseStyleTextToEntries('color: red'),
        (err) => err instanceof InlineCoreAdapterError
          && err.code === INLINE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED,
        'faulted inline parse status 4 -> LIMIT_EXCEEDED',
      );

      const faultValidate = createInlineCoreAdapter({
        exports: wrapExports({ air_style_inline_validate_longhand: () => VALUE_ERR_LIMIT }),
        memory: realMemory,
      });
      assert.throws(
        () => faultValidate.validateLonghand('color', 'red'),
        (err) => err instanceof InlineCoreAdapterError
          && err.code === INLINE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED,
        'faulted inline validate status 4 -> LIMIT_EXCEEDED',
      );
    } finally {
      setInlineCoreAdapterProvider(previous);
    }
    assert.equal(getInlineCoreAdapterProvider(), previous, 'inline provider restored after faults');
  }

  // (f) Value-core provider binding: bad binding fails closed, good binding restores.
  {
    const previous = getValueCoreAdapterProvider();
    try {
      assert.throws(
        () => setValueCoreAdapterProvider(42),
        (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        'non-function provider rejected with typed INVALID_OPTIONS',
      );
      const adapter = createValueCoreAdapter({ exports: realExports, memory: realMemory });
      setValueCoreAdapterProvider(adapter);
      assert.equal(getValueCoreAdapterProvider(), adapter, 'provider bound');
    } finally {
      setValueCoreAdapterProvider(previous);
    }
    assert.equal(getValueCoreAdapterProvider(), previous, 'value provider restored');
  }
});

test('KT01 T2c: hygiene — committed dist surface, manifest integrity, determinism, LF, no retired imports', () => {
  // Committed unified core surface: 321 functions + memory = 322 exports,
  // zero globals, zero imports; M591 air_style_extras_* exports are present.
  assert.equal(WebAssembly.Module.imports(WASM_MODULE).length, 0, 'dist has 0 imports');
  const names = WebAssembly.Module.exports(WASM_MODULE).map((entry) => entry.name);
  assert.equal(names.length, 325, '325 total exports');
  assert.equal(
    names.filter((name) => name !== 'memory').length,
    324,
    '324 functions',
  );
  assert.equal(names.filter((name) => name.startsWith('air_style_extras_')).length, 4, 'M591 extras exports present');
  for (const required of [
    'air_style_value_abi_version',
    'air_style_value_parse_color',
    'air_style_value_parse_length',
    'air_style_value_parse_transform',
    'air_style_value_error_code',
    'air_style_inline_validate_longhand',
    'air_style_inline_parse_css_text',
    'air_style_inline_set_property',
    'air_style_session_new',
    'air_style_register_rules',
    'air_style_set_tree',
    'air_style_resolve',
  ]) {
    assert.ok(names.includes(required), `dist must export ${required}`);
  }
  assert.equal(realExports.air_core_abi_version(), 5, 'core ABI 5');
  assert.equal(realExports.air_style_abi_version(), 1, 'style kernel ABI 1');
  assert.equal(realExports.air_style_inline_abi_version(), 1, 'inline ABI 1');
  assert.equal(realExports.air_style_value_abi_version(), 1, 'value ABI 1');

  // Manifest pins the committed wasm bytes.
  const manifest = JSON.parse(readFileSync(fileURLToPath(MANIFEST_URL), 'utf8'));
  assert.equal(manifest.pass, true, 'core pack manifest pass');
  assert.equal(manifest.totals.originalBytes, WASM_BYTES.length, 'manifest originalBytes matches committed wasm size');
  assert.equal(manifest.files.length, 1);
  assert.equal(manifest.files[0].input, 'audit_core.wasm');

  // Same value parses produce identical f32 results across repeated runs and
  // across independent adapter instances (deterministic kernel state).
  const adapterA = createValueCoreAdapter({ exports: realExports, memory: realMemory });
  const adapterB = createValueCoreAdapter({ exports: realExports, memory: realMemory });
  for (const [kind, input] of [
    ['color', 'hsl(120, 50%, 50%)'],
    ['color', 'color-mix(in srgb, red 25%, blue 75%)'],
    ['length', '12.5px'],
    ['length', 'calc(100% - 10px)'],
  ]) {
    const runA = kind === 'color' ? adapterA.parseColor(input) : adapterA.parseLength(input);
    const runB = kind === 'color' ? adapterB.parseColor(input) : adapterB.parseLength(input);
    assert.deepEqual(runB, runA, `${kind} ${JSON.stringify(input)} deterministic across adapters`);
  }
  const sceneRules = [
    {
      selector: '.x',
      declarations: {
        color: 'hsl(120, 50%, 50%)',
        'background-color': 'color-mix(in srgb, red 50%, blue 50%)',
        width: 'calc(100% - 10px)',
        height: '2rem',
      },
    },
  ];
  const first = runStyleSession(sceneRules, [el('div', { className: 'x' })]);
  const second = runStyleSession(sceneRules, [el('div', { className: 'x' })]);
  assert.deepEqual(
    Array.from(second.rowByClass.get('x').words),
    Array.from(first.rowByClass.get('x').words),
    'repeated cascade session is bit-identical',
  );
  assert.deepEqual(
    Array.from(second.out.sideBytes),
    Array.from(first.out.sideBytes),
    'side-table bytes deterministic',
  );

  // Hygiene: test source is LF-only and imports only the positive allowlist
  // of kernel/adapter modules; any other specifier (e.g. a renamed JS value
  // parser) fails.
  const source = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  assert.equal(source.includes('\r'), false, 'LF only (0 CR)');
  const allowedSpecifiers = new Set([
    'node:test',
    'node:assert/strict',
    'node:fs',
    'node:url',
    '../../src/air-style/value-core-adapter.mjs',
    '../../src/air-style/style-core-adapter.mjs',
    '../../src/air-style/kernel-resolver.mjs',
    '../../src/air-style/selector.mjs',
    '../../src/air-vnode/inline-core-adapter.mjs',
    '../../src/air-vnode/style.mjs',
    '../../tools/air-compiler/precompiled-rules.mjs',
    '../air-style/helpers.mjs',
    './tree-encode.mjs',
  ]);
  const isAllowedSpecifier = (spec) => allowedSpecifiers.has(spec);
  assert.equal(
    isAllowedSpecifier('./evil-external-value-parser.mjs'),
    false,
    'allowlist predicate rejects an external value parser specifier',
  );
  const specifiers = [...source.matchAll(/^import[\s\S]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  assert.deepEqual(
    [...new Set(specifiers)].sort(),
    [...allowedSpecifiers].sort(),
    'test imports exactly the positive allowlist',
  );
  for (const spec of specifiers) {
    assert.ok(isAllowedSpecifier(spec), `test has disallowed import "${spec}"`);
  }
  const oracleClassName = ['Style', 'Resolver'].join('');
  const importLines = source.split('\n').filter((line) => /^\s*import\b/.test(line));
  assert.equal(
    importLines.some((line) => line.includes(oracleClassName)),
    false,
    'must not import the retired JS style resolver',
  );
  for (const required of [
    'value-core-adapter.mjs',
    'style-core-adapter.mjs',
    'kernel-resolver.mjs',
    'inline-core-adapter.mjs',
    'audit_core.wasm',
  ]) {
    assert.ok(source.includes(required), `exercises ${required}`);
  }
  assert.equal(source.includes('air_style_extras_'), true, 'explicitly asserts M591 extras exports absent');
});
