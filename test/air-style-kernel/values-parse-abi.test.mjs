/**
 * M489 PARSE-1d: values parse ABI contract tests.
 *
 * Reads the committed `values-parse` feature profile wasm
 * (`crates/audit-style-kernel/dist-values-parse/audit_style_kernel.wasm`,
 * built with `--features values-parse`) and verifies the bounded
 * `air_style_value_*` C ABI over `crates/audit-style-kernel/src/values.rs`:
 * ABI version, 0 imports, export surface, fixed-stride record layouts
 * (length / color / filter / transform), auxiliary text buffer, typed error
 * codes on garbage input, and fail-closed clearing of stale results. Pure
 * Node, self-contained: no cargo needed and nothing is skipped on a clean
 * clone.
 *
 * Record layouts (little-endian u32 words; f32 fields are f32 bit patterns):
 *   length    (stride 16, 1 record):  [unit, value, exprOff, exprLen]
 *   color     (stride 16, 1 record):  [r, g, b, a]
 *   filter    (stride 44, N records): [kind, value, offsetX, offsetY, blur,
 *                                      r, g, b, a, urlOff, urlLen]
 *   transform (stride 48, 1 record):  [m0..m5, pctW0, pctW1, pctH0, pctH1,
 *                                      hasPercent, reserved]
 * Status codes: 0 ok, 1 empty input, 2 invalid value, 3 invalid UTF-8,
 * 4 limit exceeded / f32 overflow, 11 out-of-bounds, 12 misaligned.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-style-kernel/dist-values-parse/audit_style_kernel.wasm', import.meta.url),
);
const DEFAULT_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-style-kernel/dist/audit_style_kernel.wasm', import.meta.url),
);

const VALUE_ABI_VERSION = 1;
const VALUE_OK = 0;
const VALUE_ERR_EMPTY = 1;
const VALUE_ERR_INVALID = 2;
const VALUE_ERR_BAD_INPUT = 3;

const LENGTH_STRIDE = 16;
const COLOR_STRIDE = 16;
const FILTER_STRIDE = 44;
const TRANSFORM_STRIDE = 48;
const NO_TEXT = 0xffffffff;

const VALUE_EXPORTS = [
  'air_style_value_abi_version',
  'air_style_value_parse_length',
  'air_style_value_parse_color',
  'air_style_value_parse_filter',
  'air_style_value_parse_transform',
  'air_style_value_result_ptr',
  'air_style_value_result_count',
  'air_style_value_result_stride',
  'air_style_value_text_ptr',
  'air_style_value_text_len',
  'air_style_value_error_code',
];

const encoder = new TextEncoder();

function loadModule(path) {
  const bytes = new Uint8Array(readFileSync(path));
  assert.ok(bytes.length > 0, `${path} must exist and be non-empty`);
  return { bytes, module: new WebAssembly.Module(bytes) };
}

const valuesProfile = loadModule(WASM_PATH);
const valuesExports = new WebAssembly.Instance(valuesProfile.module, {}).exports;

function f32At(exports, ptr, wordIndex) {
  const view = new DataView(exports.memory.buffer);
  return view.getFloat32(ptr + wordIndex * 4, true);
}

function u32At(exports, ptr, wordIndex) {
  const view = new DataView(exports.memory.buffer);
  return view.getUint32(ptr + wordIndex * 4, true);
}

function stageBytes(exports, bytes) {
  const ptr = exports.air_style_input_ensure(bytes.length) >>> 0;
  if (bytes.length > 0) {
    assert.notEqual(ptr, 0, `air_style_input_ensure(${bytes.length}) returned 0`);
    new Uint8Array(exports.memory.buffer, ptr, bytes.length).set(bytes);
  }
  return ptr;
}

function stageText(exports, text) {
  return stageBytes(exports, encoder.encode(text));
}

test('M489 values-parse dist: 0 imports, 11 value exports, ABI version 1, frozen default dist untouched', () => {
  assert.deepEqual(
    WebAssembly.Module.imports(valuesProfile.module),
    [],
    'values-parse dist must have 0 imports',
  );
  const names = WebAssembly.Module.exports(valuesProfile.module).map((entry) => entry.name);
  assert.equal(names.filter((n) => n.startsWith('air_style_')).length, 26, '15 default + 11 value functions');
  assert.equal(names.length, 29, 'memory + __data_end + __heap_base + 26 functions');
  for (const name of VALUE_EXPORTS) {
    assert.ok(names.includes(name), `values-parse dist must export ${name}`);
  }
  for (const name of names) {
    assert.ok(
      name === 'memory' || name === '__data_end' || name === '__heap_base' || name.startsWith('air_style_'),
      `unexpected wasm export ${name}`,
    );
  }
  assert.equal(valuesExports.air_style_value_abi_version(), VALUE_ABI_VERSION);
  assert.equal(valuesExports.air_style_abi_version(), 1);
  assert.equal(typeof valuesExports.air_style_value_parse_color, 'function');
  assert.equal(typeof valuesExports.air_style_value_parse_filter, 'function');
  assert.equal(typeof valuesExports.air_style_value_parse_transform, 'function');

  // Default-off feature: the committed default dist keeps its 15/18 surface
  // and exposes no value parse exports.
  const defaultModule = loadModule(DEFAULT_WASM_PATH).module;
  const defaultNames = WebAssembly.Module.exports(defaultModule).map((entry) => entry.name);
  assert.equal(defaultNames.filter((n) => n.startsWith('air_style_')).length, 15);
  assert.equal(defaultNames.length, 18);
  assert.equal(
    defaultNames.some((n) => n.startsWith('air_style_value_')),
    false,
    'default dist must not export value parse functions while values-parse is off',
  );
});

test('M489 length ABI: px / auto / calc records and typed errors', () => {
  const ex = valuesExports;
  const text = '12.5px';
  const ptr = stageText(ex, text);
  const status = ex.air_style_value_parse_length(ptr, encoder.encode(text).length) >>> 0;
  assert.equal(status, VALUE_OK);
  assert.equal(ex.air_style_value_result_count() >>> 0, 1);
  assert.equal(ex.air_style_value_result_stride() >>> 0, LENGTH_STRIDE);
  assert.equal(ex.air_style_value_error_code() >>> 0, 0);
  const resPtr = ex.air_style_value_result_ptr() >>> 0;
  assert.notEqual(resPtr, 0);
  assert.equal(u32At(ex, resPtr, 0), 0, 'px unit code');
  assert.equal(f32At(ex, resPtr, 1), 12.5);
  assert.equal(u32At(ex, resPtr, 2), NO_TEXT);
  assert.equal(u32At(ex, resPtr, 3), 0);

  const autoText = 'auto';
  const autoPtr = stageText(ex, autoText);
  assert.equal(
    ex.air_style_value_parse_length(autoPtr, encoder.encode(autoText).length) >>> 0,
    VALUE_OK,
  );
  assert.equal(u32At(ex, ex.air_style_value_result_ptr() >>> 0, 0), 7, 'auto unit code');
  assert.equal(f32At(ex, ex.air_style_value_result_ptr() >>> 0, 1), 0);

  const calcText = 'calc(100% - 10px)';
  const calcPtr = stageText(ex, calcText);
  assert.equal(
    ex.air_style_value_parse_length(calcPtr, encoder.encode(calcText).length) >>> 0,
    VALUE_OK,
  );
  const calcRes = ex.air_style_value_result_ptr() >>> 0;
  assert.equal(u32At(ex, calcRes, 0), 9, 'calc unit code');
  assert.equal(u32At(ex, calcRes, 2), 0, 'calc expression offset');
  assert.equal(u32At(ex, calcRes, 3), encoder.encode(calcText).length);
  const textPtr = ex.air_style_value_text_ptr() >>> 0;
  const textLen = ex.air_style_value_text_len() >>> 0;
  assert.notEqual(textPtr, 0);
  assert.equal(
    new TextDecoder().decode(new Uint8Array(ex.memory.buffer, textPtr, textLen)),
    calcText,
  );

  // Garbage input: typed invalid error, all buffers cleared fail-closed.
  const bad = 'definitely-not-a-length';
  const badPtr = stageText(ex, bad);
  assert.equal(
    ex.air_style_value_parse_length(badPtr, encoder.encode(bad).length) >>> 0,
    VALUE_ERR_INVALID,
  );
  assert.equal(ex.air_style_value_error_code() >>> 0, VALUE_ERR_INVALID);
  assert.equal(ex.air_style_value_result_ptr() >>> 0, 0);
  assert.equal(ex.air_style_value_result_count() >>> 0, 0);
  assert.equal(ex.air_style_value_result_stride() >>> 0, 0);
  assert.equal(ex.air_style_value_text_ptr() >>> 0, 0);
  assert.equal(ex.air_style_value_text_len() >>> 0, 0);

  // Whitespace-only input: typed empty status.
  const blank = '   ';
  const blankPtr = stageText(ex, blank);
  assert.equal(
    ex.air_style_value_parse_length(blankPtr, encoder.encode(blank).length) >>> 0,
    VALUE_ERR_EMPTY,
  );
  assert.equal(ex.air_style_value_error_code() >>> 0, VALUE_ERR_EMPTY);

  // Invalid UTF-8: typed bad-input status.
  const invalidPtr = stageBytes(ex, new Uint8Array([0xff, 0xfe]));
  assert.equal(ex.air_style_value_parse_length(invalidPtr, 2) >>> 0, VALUE_ERR_BAD_INPUT);
  assert.equal(ex.air_style_value_error_code() >>> 0, VALUE_ERR_BAD_INPUT);
});

test('M489 color ABI: hex, currentcolor and color-mix round-trip', () => {
  const ex = valuesExports;
  const hex = '#ff0000';
  const ptr = stageText(ex, hex);
  assert.equal(ex.air_style_value_parse_color(ptr, encoder.encode(hex).length, 0, 0, 0, 0, 1) >>> 0, VALUE_OK);
  assert.equal(ex.air_style_value_result_stride() >>> 0, COLOR_STRIDE);
  let res = ex.air_style_value_result_ptr() >>> 0;
  assert.equal(f32At(ex, res, 0), 1);
  assert.equal(f32At(ex, res, 1), 0);
  assert.equal(f32At(ex, res, 2), 0);
  assert.equal(f32At(ex, res, 3), 1);

  const cur = 'currentcolor';
  const curPtr = stageText(ex, cur);
  // has_current = 1, current = rgba(0.25, 0.5, 0.75, 1)
  assert.equal(
    ex.air_style_value_parse_color(curPtr, encoder.encode(cur).length, 1, 0.25, 0.5, 0.75, 1) >>> 0,
    VALUE_OK,
  );
  res = ex.air_style_value_result_ptr() >>> 0;
  assert.equal(f32At(ex, res, 0), 0.25);
  assert.equal(f32At(ex, res, 1), 0.5);
  assert.equal(f32At(ex, res, 2), 0.75);
  assert.equal(f32At(ex, res, 3), 1);

  // currentcolor without a current color fails closed with typed error.
  assert.equal(
    ex.air_style_value_parse_color(curPtr, encoder.encode(cur).length, 0, 0, 0, 0, 0) >>> 0,
    VALUE_ERR_INVALID,
  );
  assert.equal(ex.air_style_value_error_code() >>> 0, VALUE_ERR_INVALID);
  assert.equal(ex.air_style_value_result_ptr() >>> 0, 0);

  const mix = 'color-mix(in srgb, red 50%, blue 50%)';
  const mixPtr = stageText(ex, mix);
  assert.equal(ex.air_style_value_parse_color(mixPtr, encoder.encode(mix).length, 0, 0, 0, 0, 1) >>> 0, VALUE_OK);
  res = ex.air_style_value_result_ptr() >>> 0;
  assert.ok(Math.abs(f32At(ex, res, 0) - 0.5) < 1e-6);
  assert.ok(Math.abs(f32At(ex, res, 2) - 0.5) < 1e-6);
  assert.equal(f32At(ex, res, 3), 1);
});

test('M489 filter ABI: chain records, url text and garbage error', () => {
  const ex = valuesExports;
  const chain = 'blur(4px) brightness(120%)';
  const ptr = stageText(ex, chain);
  assert.equal(
    ex.air_style_value_parse_filter(
      ptr, encoder.encode(chain).length,
      0, 0, 0, 1, // currentColor = black
      16, 16, 1000, 800, // length ctx
    ) >>> 0,
    VALUE_OK,
  );
  assert.equal(ex.air_style_value_result_count() >>> 0, 2);
  assert.equal(ex.air_style_value_result_stride() >>> 0, FILTER_STRIDE);
  const res = ex.air_style_value_result_ptr() >>> 0;
  assert.equal(u32At(ex, res, 0), 1, 'blur kind');
  assert.equal(f32At(ex, res, 1), 4);
  assert.equal(u32At(ex, res, 11), 2, 'brightness kind');
  assert.ok(Math.abs(f32At(ex, res, 12) - 1.2) < 1e-6);

  const shadow = 'drop-shadow(2px 3px 4px rgba(0, 0, 0, 0.5))';
  const shadowPtr = stageText(ex, shadow);
  assert.equal(
    ex.air_style_value_parse_filter(
      shadowPtr, encoder.encode(shadow).length,
      0, 0, 0, 1,
      16, 16, 1000, 800,
    ) >>> 0,
    VALUE_OK,
  );
  const sres = ex.air_style_value_result_ptr() >>> 0;
  assert.equal(u32At(ex, sres, 0), 11, 'drop-shadow kind');
  assert.equal(f32At(ex, sres, 2), 2);
  assert.equal(f32At(ex, sres, 3), 3);
  assert.equal(f32At(ex, sres, 4), 4);
  assert.equal(f32At(ex, sres, 8), 0.5);

  const url = 'url(icon.svg)';
  const urlPtr = stageText(ex, url);
  assert.equal(
    ex.air_style_value_parse_filter(
      urlPtr, encoder.encode(url).length,
      0, 0, 0, 1,
      16, 16, 1000, 800,
    ) >>> 0,
    VALUE_OK,
  );
  const ures = ex.air_style_value_result_ptr() >>> 0;
  assert.equal(u32At(ex, ures, 0), 10, 'url kind');
  assert.equal(u32At(ex, ures, 9), 0, 'url text offset');
  assert.equal(u32At(ex, ures, 10), 'icon.svg'.length);
  const tptr = ex.air_style_value_text_ptr() >>> 0;
  const tlen = ex.air_style_value_text_len() >>> 0;
  assert.equal(
    new TextDecoder().decode(new Uint8Array(ex.memory.buffer, tptr, tlen)),
    'icon.svg',
  );

  const garbage = 'not-a-filter(1px)';
  const gptr = stageText(ex, garbage);
  assert.equal(
    ex.air_style_value_parse_filter(
      gptr, encoder.encode(garbage).length,
      0, 0, 0, 1,
      16, 16, 1000, 800,
    ) >>> 0,
    VALUE_ERR_INVALID,
  );
  assert.equal(ex.air_style_value_error_code() >>> 0, VALUE_ERR_INVALID);
  assert.equal(ex.air_style_value_result_stride() >>> 0, 0);
});

test('M489 transform ABI: matrix record, percent coefficients and garbage error', () => {
  const ex = valuesExports;
  const text = 'translate(10px, 20px) scale(2)';
  const ptr = stageText(ex, text);
  assert.equal(
    ex.air_style_value_parse_transform(ptr, encoder.encode(text).length, 16, 16, 1000, 800) >>> 0,
    VALUE_OK,
  );
  assert.equal(ex.air_style_value_result_count() >>> 0, 1);
  assert.equal(ex.air_style_value_result_stride() >>> 0, TRANSFORM_STRIDE);
  const res = ex.air_style_value_result_ptr() >>> 0;
  assert.deepEqual(
    Array.from({ length: 6 }, (_, i) => f32At(ex, res, i)),
    [2, 0, 0, 2, 10, 20],
  );
  assert.equal(u32At(ex, res, 10), 0, 'hasPercent clear');

  const pct = 'translate(50%, 10%)';
  const pctPtr = stageText(ex, pct);
  assert.equal(
    ex.air_style_value_parse_transform(pctPtr, encoder.encode(pct).length, 16, 16, 1000, 800) >>> 0,
    VALUE_OK,
  );
  const pres = ex.air_style_value_result_ptr() >>> 0;
  assert.equal(f32At(ex, pres, 6), 50);
  assert.equal(f32At(ex, pres, 7), 0);
  assert.equal(f32At(ex, pres, 8), 0);
  assert.equal(f32At(ex, pres, 9), 10);
  assert.equal(u32At(ex, pres, 10), 1, 'hasPercent set');

  const garbage = 'translate(10px';
  const gptr = stageText(ex, garbage);
  assert.equal(
    ex.air_style_value_parse_transform(gptr, encoder.encode(garbage).length, 16, 16, 1000, 800) >>> 0,
    VALUE_ERR_INVALID,
  );
  assert.equal(ex.air_style_value_error_code() >>> 0, VALUE_ERR_INVALID);
  assert.equal(ex.air_style_value_result_ptr() >>> 0, 0);
  assert.equal(ex.air_style_value_result_count() >>> 0, 0);
  assert.equal(ex.air_style_value_result_stride() >>> 0, 0);
});
