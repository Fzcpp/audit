/**
 * M523: complete 149 CSS named colors in the Rust values kernel.
 *
 * Reads the committed `values-parse` profile wasm
 * (`crates/audit-style-kernel/dist-values-parse/audit_style_kernel.wasm`,
 * built with `--features values-parse`) and verifies that
 * `air_style_value_parse_color` resolves every one of the 149 CSS named
 * colors (148 named colors + `transparent`) to the exact RGBA values in the
 * canonical `NAMED_COLORS` map in `src/air-style/values.mjs`, so the host
 * needs zero JS color-name fallback.
 *
 * Call convention mirrors `src/air-style/value-core-adapter.mjs` exactly:
 * stage UTF-8 into `air_style_input_ensure(len)`, call
 * `air_style_value_parse_color(ptr, len, hasCurrent, r, g, b, a)`, check
 * `air_style_value_error_code() === status`, then read the single 16-byte
 * record `[r, g, b, a]` (little-endian f32) from a fresh view on
 * `memory.buffer` created after the call (memory may have grown).
 *
 * Pure Node (`node:test` + `node:fs`), no cargo, no Chrome.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { NAMED_COLORS } from '../../src/air-style/values.mjs';
import { createValueCoreAdapter } from '../../src/air-style/value-core-adapter.mjs';

const VALUES_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-style-kernel/dist-values-parse/audit_style_kernel.wasm', import.meta.url),
);
const DEFAULT_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-style-kernel/dist/audit_style_kernel.wasm', import.meta.url),
);
const GRAMMAR_PATH = fileURLToPath(
  new URL('../../crates/audit-style-kernel/src/inline_grammar.rs', import.meta.url),
);

const VALUE_ABI_VERSION = 1;
const VALUE_OK = 0;
const VALUE_ERR_INVALID = 2;
const COLOR_STRIDE = 16;
const F32_TOLERANCE = 1e-6;

const VALUE_EXPORTS = [
  'air_style_value_abi_version',
  'air_style_value_parse_color',
  'air_style_value_parse_filter',
  'air_style_value_parse_length',
  'air_style_value_parse_transform',
  'air_style_value_result_count',
  'air_style_value_result_ptr',
  'air_style_value_result_stride',
  'air_style_value_text_len',
  'air_style_value_text_ptr',
  'air_style_value_error_code',
];

const encoder = new TextEncoder();

function loadWasm(path) {
  const bytes = new Uint8Array(readFileSync(path));
  assert.ok(bytes.length > 0, `${path} must exist and be non-empty`);
  return new WebAssembly.Module(bytes);
}

const valuesModule = loadWasm(VALUES_WASM_PATH);
const defaultModule = loadWasm(DEFAULT_WASM_PATH);
const valuesExports = new WebAssembly.Instance(valuesModule, {}).exports;

function stageText(text) {
  const encoded = encoder.encode(text);
  const ptr = valuesExports.air_style_input_ensure(encoded.length) >>> 0;
  assert.notEqual(ptr, 0, `air_style_input_ensure(${encoded.length}) returned 0`);
  assert.equal(ptr % 4, 0, 'staged input pointer must be 4-byte aligned');
  new Uint8Array(valuesExports.memory.buffer, ptr, encoded.length).set(encoded);
  return { ptr, len: encoded.length };
}

/** Run one `air_style_value_parse_color` call; returns `{ status, color }`. */
function parseColorKernel(text, current = null) {
  const { ptr, len } = stageText(text);
  const hasCurrent = current ? 1 : 0;
  const status = valuesExports.air_style_value_parse_color(
    ptr,
    len,
    hasCurrent,
    current ? current.r : 0,
    current ? current.g : 0,
    current ? current.b : 0,
    current ? current.a : 0,
  ) >>> 0;
  assert.equal(
    valuesExports.air_style_value_error_code() >>> 0,
    status,
    `air_style_value_error_code disagrees with parse status ${status} for ${JSON.stringify(text)}`,
  );
  if (status !== VALUE_OK) return { status, color: null };
  assert.equal(valuesExports.air_style_value_result_count() >>> 0, 1, 'exactly one record');
  assert.equal(valuesExports.air_style_value_result_stride() >>> 0, COLOR_STRIDE, 'color stride 16');
  const resultPtr = valuesExports.air_style_value_result_ptr() >>> 0;
  assert.notEqual(resultPtr, 0, 'result pointer must be non-null');
  assert.equal(resultPtr % 4, 0, 'result pointer must be 4-byte aligned');
  // Fresh view AFTER the call: memory.buffer may have been replaced by memory.grow.
  const buffer = valuesExports.memory.buffer;
  assert.ok(resultPtr + COLOR_STRIDE <= buffer.byteLength, 'record must fit in wasm memory');
  const view = new DataView(buffer, resultPtr, COLOR_STRIDE);
  const color = {
    r: view.getFloat32(0, true),
    g: view.getFloat32(4, true),
    b: view.getFloat32(8, true),
    a: view.getFloat32(12, true),
  };
  for (const key of ['r', 'g', 'b', 'a']) {
    assert.ok(Number.isFinite(color[key]), `channel ${key} must be finite`);
  }
  return { status, color };
}

function expectedFromNamedColor(rgba) {
  return { r: rgba[0] / 255, g: rgba[1] / 255, b: rgba[2] / 255, a: rgba[3] };
}

function assertColorMatches(actual, expected, label) {
  for (const key of ['r', 'g', 'b', 'a']) {
    assert.ok(
      Math.abs(actual[key] - expected[key]) <= F32_TOLERANCE,
      `${label} ${key}: kernel ${actual[key]} != expected ${expected[key]}`,
    );
  }
}

const NAMES = Object.keys(NAMED_COLORS);
const NAMES_UPPER = NAMES.map((name) => name.toUpperCase());
const NAMES_MIXED = NAMES.map((name) =>
  [...name].map((ch, index) => (index % 2 === 0 ? ch.toUpperCase() : ch)).join(''),
);

test('M523 values-parse dist: 0 imports, 29 exports, ABI version 1, default dist has no value surface', () => {
  assert.deepEqual(WebAssembly.Module.imports(valuesModule), [], 'values-parse dist must have 0 imports');
  const names = WebAssembly.Module.exports(valuesModule).map((entry) => entry.name);
  assert.equal(names.length, 29, 'memory + __data_end + __heap_base + 26 air_style_* functions');
  assert.equal(names.filter((n) => n.startsWith('air_style_')).length, 26, '15 default + 11 value functions');
  for (const name of VALUE_EXPORTS) {
    assert.ok(names.includes(name), `values-parse dist must export ${name}`);
  }
  for (const name of names) {
    assert.ok(
      name === 'memory' || name === '__data_end' || name === '__heap_base' || name.startsWith('air_style_'),
      `unexpected wasm export ${name}`,
    );
  }
  assert.equal(valuesExports.air_style_value_abi_version() >>> 0, VALUE_ABI_VERSION);

  const defaultNames = WebAssembly.Module.exports(defaultModule).map((entry) => entry.name);
  assert.equal(defaultNames.length, 18, 'default dist stays 15 functions / 18 exports');
  assert.deepEqual(WebAssembly.Module.imports(defaultModule), [], 'default dist must have 0 imports');
  assert.equal(
    defaultNames.some((n) => n.startsWith('air_style_value_')),
    false,
    'default dist does not expose the values-parse surface; dist-values-parse carries color parsing',
  );
});

test('M523 named color table: values.mjs has 149 entries matching inline_grammar.rs NAMED_COLORS', () => {
  assert.equal(NAMES.length, 149, 'values.mjs NAMED_COLORS must hold 148 named colors + transparent');
  const grammarSource = readFileSync(GRAMMAR_PATH, 'utf8');
  const block = grammarSource.match(/pub const NAMED_COLORS: \[&str; 149\] = \[([\s\S]*?)\];/);
  assert.ok(block, 'inline_grammar.rs must declare NAMED_COLORS: [&str; 149]');
  const grammarNames = [...block[1].matchAll(/"([a-z]+)"/g)].map((m) => m[1]);
  assert.equal(grammarNames.length, 149, 'inline_grammar.rs NAMED_COLORS must list 149 names');
  assert.deepEqual([...grammarNames].sort(), [...NAMES].sort(), 'name sets must be identical');
  assert.deepEqual(NAMED_COLORS.transparent, [0, 0, 0, 0], 'transparent is fully transparent');
});

test('M523 kernel resolves all 149 CSS named colors to values.mjs RGBA (lowercase)', () => {
  for (const name of NAMES) {
    const { status, color } = parseColorKernel(name);
    assert.equal(status, VALUE_OK, `kernel rejected named color ${JSON.stringify(name)}`);
    assertColorMatches(color, expectedFromNamedColor(NAMED_COLORS[name]), name);
  }
});

test('M523 kernel resolves all 149 CSS named colors case-insensitively (UPPERCASE + MixedCase)', () => {
  for (let i = 0; i < NAMES.length; i += 1) {
    const expected = expectedFromNamedColor(NAMED_COLORS[NAMES[i]]);
    for (const [label, spelling] of [
      ['UPPERCASE', NAMES_UPPER[i]],
      ['MixedCase', NAMES_MIXED[i]],
    ]) {
      const { status, color } = parseColorKernel(spelling);
      assert.equal(status, VALUE_OK, `kernel rejected ${label} spelling ${JSON.stringify(spelling)}`);
      assertColorMatches(color, expected, `${label} ${spelling}`);
    }
  }
});

test('M523 kernel named color parse trims surrounding whitespace and rejects unknown names', () => {
  for (const name of ['goldenrod', 'aliceblue', 'tan', 'orchid', 'rebeccapurple', 'transparent']) {
    const { status, color } = parseColorKernel(`  ${name}\t`);
    assert.equal(status, VALUE_OK, `trimmed ${name} must resolve`);
    assertColorMatches(color, expectedFromNamedColor(NAMED_COLORS[name]), `trimmed ${name}`);
  }
  for (const bogus of ['notacolor', 'goldenrods', 'blue-ish', 'rgbx']) {
    const { status } = parseColorKernel(bogus);
    assert.equal(status, VALUE_ERR_INVALID, `${JSON.stringify(bogus)} must fail closed with status 2`);
  }
  // currentcolor still needs a current colour: absent -> invalid, present -> resolved.
  assert.equal(parseColorKernel('currentcolor').status, VALUE_ERR_INVALID);
  const current = { r: 0.25, g: 0.5, b: 0.75, a: 1 };
  const withCurrent = parseColorKernel('currentcolor', current);
  assert.equal(withCurrent.status, VALUE_OK);
  assertColorMatches(withCurrent.color, current, 'currentcolor');
});

test('M523 value core adapter over dist-values-parse needs zero JS named-color fallback', () => {
  const adapter = createValueCoreAdapter(valuesExports);
  for (const name of NAMES) {
    const actual = adapter.parseColor(name);
    assert.notEqual(actual, null, `adapter returned null for ${name}`);
    assertColorMatches(actual, expectedFromNamedColor(NAMED_COLORS[name]), `adapter ${name}`);
  }
  for (let i = 0; i < NAMES.length; i += 1) {
    const upper = adapter.parseColor(NAMES_UPPER[i]);
    assert.notEqual(upper, null, `adapter returned null for ${NAMES_UPPER[i]}`);
    assertColorMatches(upper, expectedFromNamedColor(NAMED_COLORS[NAMES[i]]), `adapter ${NAMES_UPPER[i]}`);
  }
});
