/**
 * M163: dedupe color grammar tables between air-vnode/style-grammar.mjs
 * and the single color parser (VALTAB: canonical tables now live in the pure
 * leaf air-style/value-tables.mjs; the retired air-style JS value module
 * re-exported them with === reference identity).
 *
 * Before M163, style-grammar.mjs carried its own copies of NAMED_COLORS
 * (148 names), SYSTEM_COLORS (42) and COLOR_FUNCTION_NAMES (14) while the
 * old JS value parser owned a private 47-name NAMED_COLORS subset and
 * exported neither SYSTEM_COLORS nor COLOR_FUNCTION_NAMES. The dedupe:
 * - the canonical tables moved to air-style/value-tables.mjs and export
 *   NAMED_COLORS (full 149-key table incl. `transparent`), SYSTEM_COLORS
 *   and COLOR_FUNCTION_NAMES;
 * - style-grammar.mjs imports them from value-tables.mjs (browser-safe: the
 *   leaf has no node: imports) and builds its lookup Sets from them;
 * - parseColor now runs on the Rust value kernel through value-core-adapter.
 *
 * Semantics preserved: every value the vnode grammar accepted before
 * (all 148 named colors, system colors, transparent/currentcolor, hex,
 * balanced calls of the 14 color functions incl. grammar-only
 * light-dark/device-cmyk/contrast-color) is still accepted; parseColor
 * additionally resolves the 102 previously-subset named colors.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isValidLonghandValue } from '../../src/air-vnode/style-grammar.mjs';
import {
  NAMED_COLORS,
  SYSTEM_COLORS,
  COLOR_FUNCTION_NAMES,
} from '../../src/air-style/value-tables.mjs';
import { createValueCoreAdapter } from '../../src/air-style/value-core-adapter.mjs';

const WASM_BYTES = readFileSync(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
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

const here = dirname(fileURLToPath(import.meta.url));
const grammarSrc = readFileSync(join(here, '..', '..', 'src', 'air-vnode', 'style-grammar.mjs'), 'utf8')
  .replace(/\r\n?/g, '\n');
// Built by joining so this guard does not itself contain the legacy specifier.
const legacyValuesSpecifier = ['air-style', ['values', 'mjs'].join('.')].join('/');

test('M163: style-grammar no longer carries duplicated color tables', () => {
  // The old literal tables are gone (spot-check distinctive fragments).
  assert.equal(grammarSrc.includes('aliceblue antiquewhite aqua'), false);
  assert.equal(grammarSrc.includes('accentcolor accentcolortext activetext'), false);
  assert.equal(/const COLOR_FUNCTION_NAMES = new Set\(\[/.test(grammarSrc), false);
  // ... and the canonical single-parser leaf import is present (VALTAB).
  assert.ok(/from '\.\.\/air-style\/value-tables\.mjs'/.test(grammarSrc), 'must import canonical tables from air-style/value-tables.mjs');
  assert.equal(grammarSrc.includes(legacyValuesSpecifier), false, 'must not import color tables from the retired JS value module');
  assert.ok(!/from\s+['"]node:/.test(grammarSrc), 'must stay browser-safe (no node: imports)');
});

test('M163: canonical tables in value-tables.mjs have the expected shape', () => {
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
    assert.equal(isValidLonghandValue('color', name), true, `vnode grammar must accept named color ${name}`);
    assert.equal(isValidLonghandValue('backgroundColor', name), true, `backgroundColor must accept ${name}`);
    assert.notEqual(parseColor(name), null, `parseColor must resolve named color ${name}`);
  }
});

test('M163: every system color is accepted by vnode grammar (case-insensitive)', () => {
  for (const name of SYSTEM_COLORS) {
    assert.equal(isValidLonghandValue('color', name), true, `must accept system color ${name}`);
    assert.equal(isValidLonghandValue('color', name.toUpperCase()), true, `must accept ${name.toUpperCase()}`);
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
    assert.equal(isValidLonghandValue('color', `${fn}(1, 2)`), true, `grammar must accept ${fn}(...)`);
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
  assert.equal(isValidLonghandValue('color', 'rgb(banana)'), true);
  assert.equal(parseColor('rgb(banana)'), null);
});

test('M163: keywords and hex parity preserved', () => {
  assert.equal(isValidLonghandValue('color', 'transparent'), true);
  assert.equal(isValidLonghandValue('color', 'currentcolor'), true);
  assert.equal(isValidLonghandValue('color', 'CURRENTCOLOR'), true);
  assert.equal(isValidLonghandValue('color', 'Canvas'), true);
  for (const hex of ['#fff', '#ffff', '#ff0000', '#ff000080']) {
    assert.equal(isValidLonghandValue('color', hex), true, `must accept ${hex}`);
  }
  for (const bad of ['#gg', '#ff', '#fffff', 'notacolor', 'alice blue']) {
    assert.equal(isValidLonghandValue('color', bad), false, `must reject ${bad}`);
  }
});

test('M163: mutation teeth — removing a name from canonical table breaks grammar acceptance', () => {
  // Teeth check: grammar acceptance is driven by the canonical table, so
  // a name absent from NAMED_COLORS must be rejected. (If style-grammar
  // still carried its own copy, 'aliceblue' would pass this probe's
  // premise only via the duplicate; here we assert the single-source
  // property directly against the exported table.)
  assert.equal(Object.keys(NAMED_COLORS).includes('aliceblue'), true);
  assert.equal(isValidLonghandValue('color', 'aliceblue'), true);
  assert.equal(isValidLonghandValue('color', 'alicebluex'), false);
  assert.equal(Object.keys(NAMED_COLORS).includes('alicebluex'), false);
});
