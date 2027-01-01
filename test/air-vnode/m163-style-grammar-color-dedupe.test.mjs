/**
 * M163: dedupe color grammar tables between air-vnode color validation and
 * the single color parser (VALTAB: canonical tables now live in the test-only
 * CSS color oracle test/air-style/oracle/value-tables-oracle.mjs; the retired
 * air-style JS value module re-exported them with === reference identity).
 *
 * Before M163, the air-vnode grammar carried its own copies of NAMED_COLORS
 * (148 names), SYSTEM_COLORS (42) and COLOR_FUNCTION_NAMES (14) while the
 * old JS value parser owned a private 47-name NAMED_COLORS subset and
 * exported neither SYSTEM_COLORS nor COLOR_FUNCTION_NAMES. The dedupe:
 * - the canonical tables moved to the test oracle (formerly
 *   src/air-style/value-tables.mjs) and export NAMED_COLORS (full 149-key table
 *   incl. `transparent`), SYSTEM_COLORS and COLOR_FUNCTION_NAMES;
 * - the air-vnode color grammar is now the Rust inline kernel
 *   (`inline_grammar.rs`, reached through the production inline core
 *   adapter `validateLonghand`), which carries the same canonical tables;
 * - parseColor runs on the Rust value kernel through value-core-adapter.
 *
 * Semantics preserved: every value the vnode grammar accepted before
 * (all 148 named colors, system colors, transparent/currentcolor, hex,
 * balanced calls of the 14 color functions incl. grammar-only
 * light-dark/device-cmyk/contrast-color) is still accepted; parseColor
 * additionally resolves the 102 previously-subset named colors.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import {
  NAMED_COLORS,
  SYSTEM_COLORS,
  COLOR_FUNCTION_NAMES,
} from '../air-style/oracle/value-tables-oracle.mjs';
import { createValueCoreAdapter } from '../../src/air-style/value-core-adapter.mjs';
import { createInlineCoreAdapter } from '../../src/air-vnode/inline-core-adapter.mjs';

const WASM_BYTES = readFileSync(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(WASM_BYTES)),
  {},
).exports;
const adapter = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
const parseColor = (text, options) => adapter.parseColor(text, options);
const INLINE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(WASM_BYTES)),
  {},
).exports;
const inlineAdapter = createInlineCoreAdapter({
  exports: INLINE_CORE_EXPORTS,
  memory: INLINE_CORE_EXPORTS.memory,
});

// Kernel channels are f32: expected rgba values are the hand-derived CSS
// Color 4 literals, compared within f32 rounding tolerance.
const F32_EPS = 1e-6;
function assertColorClose(actual, expected, msg = 'color') {
  assert.ok(actual, `${msg}: expected a parsed color, got ${JSON.stringify(actual)}`);
  for (const channel of ['r', 'g', 'b', 'a']) {
    assert.ok(
      Math.abs(actual[channel] - expected[channel]) <= F32_EPS,
      `${msg}.${channel}: ${actual[channel]} != ${expected[channel]} (f32 tolerance ${F32_EPS})`,
    );
  }
}

const here = new URL('.', import.meta.url);
const grammarSrc = readFileSync(
  new URL('../../crates/audit-style-kernel/src/inline_grammar.rs', here),
  'utf8',
).replace(/\r\n?/g, '\n');
// Built by joining so this guard does not itself contain the legacy specifier.
const legacyValuesSpecifier = ['air-style', ['values', 'mjs'].join('.')].join('/');

test('M163: kernel color grammar tables are single-sourced from inline_grammar.rs', () => {
  // The retired JS mirror is gone from src/.
  assert.equal(existsSync(new URL('../../src/air-vnode/style-grammar.mjs', here)), false,
    'src/air-vnode/style-grammar.mjs must stay deleted');
  // The old literal tables are gone (spot-check distinctive fragments).
  assert.equal(grammarSrc.includes('aliceblue antiquewhite aqua'), false);
  assert.equal(grammarSrc.includes('accentcolor accentcolortext activetext'), false);
  assert.ok(/pub const NAMED_COLORS: \[&str; 149\]/.test(grammarSrc), 'inline_grammar.rs declares the 149-name table');
  assert.ok(/pub const SYSTEM_COLORS: \[&str; 42\]/.test(grammarSrc), 'inline_grammar.rs declares the 42-name system table');
  assert.ok(/pub const COLOR_FUNCTION_NAMES: \[&str; 14\]/.test(grammarSrc), 'inline_grammar.rs declares the 14 color functions');
  assert.equal(
    new RegExp(`import\\s+[^;]*['"][^'"]*${legacyValuesSpecifier.replace('.', '\\.')}['"]`).test(grammarSrc),
    false,
    'kernel source must not import the retired JS value module',
  );
});

test('M163: canonical tables in the color oracle have the expected shape', () => {
  // 148 CSS named colors + transparent.
  assert.equal(Object.keys(NAMED_COLORS).length, 149);
  assert.ok(Object.prototype.hasOwnProperty.call(NAMED_COLORS, 'transparent'));
  assert.ok(Object.prototype.hasOwnProperty.call(NAMED_COLORS, 'rebeccapurple'));
  assert.ok(Object.prototype.hasOwnProperty.call(NAMED_COLORS, 'aliceblue'));
  assert.equal(SYSTEM_COLORS.length, 42);
  assert.ok(SYSTEM_COLORS.includes('canvas'));
  assert.ok(SYSTEM_COLORS.includes('buttonface'));
  assert.deepEqual([...COLOR_FUNCTION_NAMES], [
    'rgb', 'rgba', 'hsl', 'hsla', 'hwb', 'lab', 'lch', 'oklab', 'oklch',
    'color', 'color-mix', 'light-dark', 'device-cmyk', 'contrast-color',
  ]);
});

test('M163: every canonical named color is accepted by vnode grammar and parseColor', () => {
  for (const name of Object.keys(NAMED_COLORS)) {
    assert.equal(inlineAdapter.validateLonghand('color', name), true, `vnode grammar must accept named color ${name}`);
    assert.equal(inlineAdapter.validateLonghand('backgroundColor', name), true, `backgroundColor must accept ${name}`);
    assert.notEqual(parseColor(name), null, `parseColor must resolve named color ${name}`);
  }
});

test('M163: every system color is accepted by vnode grammar (case-insensitive)', () => {
  for (const name of SYSTEM_COLORS) {
    assert.equal(inlineAdapter.validateLonghand('color', name), true, `must accept system color ${name}`);
    assert.equal(inlineAdapter.validateLonghand('color', name.toUpperCase()), true, `must accept ${name.toUpperCase()}`);
  }
});

test('M163: previously-subset named colors now resolve through parseColor with correct rgba', () => {
  // aliceblue #f0f8ff, darkcyan #008b8b, yellowgreen #9acd32 (CSS Color 4).
  assertColorClose(parseColor('aliceblue'), { r: 240 / 255, g: 248 / 255, b: 255 / 255, a: 1 }, 'aliceblue');
  assertColorClose(parseColor('darkcyan'), { r: 0, g: 139 / 255, b: 139 / 255, a: 1 }, 'darkcyan');
  assertColorClose(parseColor('yellowgreen'), { r: 154 / 255, g: 205 / 255, b: 50 / 255, a: 1 }, 'yellowgreen');
  // Case-insensitivity preserved.
  assert.deepEqual(parseColor('ALICEBLUE'), parseColor('aliceblue'));
});

test('M163: color functions — grammar acceptance preserved, parseColor authority unchanged', () => {
  // Balanced single calls of canonical functions: vnode grammar accepts
  // (grammar-level check, args not validated) — same as before M163.
  for (const fn of COLOR_FUNCTION_NAMES) {
    assert.equal(inlineAdapter.validateLonghand('color', `${fn}(1, 2)`), true, `grammar must accept ${fn}(...)`);
  }
  // Resolvable functions still resolve; grammar-only ones still return
  // null from parseColor (documented divergence, semantics preserved).
  assert.notEqual(parseColor('rgb(1, 2, 3)'), null);
  assert.notEqual(parseColor('oklch(0.5 0.1 180)'), null);
  assert.equal(parseColor('light-dark(rgb(1,2,3), rgb(4,5,6))'), null);
  assert.equal(parseColor('device-cmyk(0 0 0 0)'), null);
  assert.equal(parseColor('contrast-color(rgb(1,2,3))'), null);
  // Grammar stays permissive about arguments (pre-M163 behavior):
  // rgb(banana) is grammar-valid but not resolvable.
  assert.equal(inlineAdapter.validateLonghand('color', 'rgb(banana)'), true);
  assert.equal(parseColor('rgb(banana)'), null);
});

test('M163: keywords and hex parity preserved', () => {
  assert.equal(inlineAdapter.validateLonghand('color', 'transparent'), true);
  assert.equal(inlineAdapter.validateLonghand('color', 'currentcolor'), true);
  assert.equal(inlineAdapter.validateLonghand('color', 'CURRENTCOLOR'), true);
  assert.equal(inlineAdapter.validateLonghand('color', 'Canvas'), true);
  for (const hex of ['#fff', '#ffff', '#ff0000', '#ff000080']) {
    assert.equal(inlineAdapter.validateLonghand('color', hex), true, `must accept ${hex}`);
  }
  for (const bad of ['#gg', '#ff', '#fffff', 'notacolor', 'alice blue']) {
    assert.equal(inlineAdapter.validateLonghand('color', bad), false, `must reject ${bad}`);
  }
});

test('M163: mutation teeth — canonical table and kernel grammar agree on name membership', () => {
  // Teeth check: the kernel color grammar is driven by the canonical 149-name
  // table, so a name absent from NAMED_COLORS must be rejected by the
  // production inline grammar, while a present name is accepted.
  assert.equal(Object.keys(NAMED_COLORS).includes('aliceblue'), true);
  assert.equal(inlineAdapter.validateLonghand('color', 'aliceblue'), true);
  assert.equal(inlineAdapter.validateLonghand('color', 'alicebluex'), false);
  assert.equal(Object.keys(NAMED_COLORS).includes('alicebluex'), false);
  const kernelNamed = grammarSrc.match(/pub const NAMED_COLORS: \[&str; 149\] = \[([\s\S]*?)\];/);
  assert.ok(kernelNamed, 'inline_grammar.rs must declare NAMED_COLORS: [&str; 149]');
  const kernelNames = [...kernelNamed[1].matchAll(/"([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual([...kernelNames].sort(), Object.keys(NAMED_COLORS).sort(), 'kernel and color oracle NAMED_COLORS sets are identical');
});
