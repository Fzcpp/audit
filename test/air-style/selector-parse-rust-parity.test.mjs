/**
 * M392 VNODE-1a parity: Rust selector parser (style dialect) vs the JS oracle
 * `src/air-style/selector.mjs` `parseSelectorList`.
 *
 * The Rust slice lives in `crates/audit-style-kernel/src/selector_parse.rs`
 * behind the default-off `selector-parse` Cargo feature
 * (`crates/audit-style-kernel/dist-selector/audit_style_kernel.wasm`); the JS
 * oracle path is kept intact. Tests cover:
 *   - ABI surface: new dist exposes the 8 `air_style_selector_*` exports with
 *     0 imports; the committed default / abi-v3 / content-info dists stay
 *     frozen without any selector export;
 *   - AST + specificity parity over a broad valid corpus (decode the CSP1
 *     program and deepEqual against the JS AST);
 *   - error parity (message + UTF-16 position + status category) over the
 *     selector.mjs throw sites;
 *   - deterministic program bytes;
 *   - differential fuzz (structured + chaotic token streams) comparing both
 *     engines on every input.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { SelectorError, parseSelectorList } from '../../src/air-style/selector.mjs';
import { decodeCsp1 } from './csp1-decode.mjs';
import {
  DIALECT_STYLE,
  NO_POSITION,
  SELECTOR_WASM_PATH,
  instantiateSelectorKernel,
  parseSelectorWithRust,
} from './selector-parse-wasm.mjs';

const SELECTOR_EXPORTS = [
  'air_style_selector_abi_version',
  'air_style_selector_parse',
  'air_style_selector_program_ptr',
  'air_style_selector_program_len',
  'air_style_selector_error_code',
  'air_style_selector_error_position',
  'air_style_selector_error_message_ptr',
  'air_style_selector_error_message_len',
];

const OTHER_DISTS = [
  ['dist', 15, 18],
  ['dist-v3', 17, 20],
  ['dist-content', 18, 21],
  ['dist-content-v3', 20, 23],
];

function moduleExports(path) {
  const bytes = new Uint8Array(readFileSync(path));
  const mod = new WebAssembly.Module(bytes);
  return {
    imports: WebAssembly.Module.imports(mod),
    exports: WebAssembly.Module.exports(mod).map((e) => e.name),
  };
}

function runStyle(exports, selector) {
  let oracle = null;
  let oracleError = null;
  try {
    oracle = parseSelectorList(selector);
  } catch (err) {
    if (!(err instanceof SelectorError)) throw err;
    oracleError = err;
  }
  const rust = parseSelectorWithRust(exports, selector, DIALECT_STYLE);
  if (oracleError) {
    assert.equal(rust.ok, false, `Rust accepted invalid selector ${JSON.stringify(selector)}`);
    assert.equal(
      rust.errorMessage,
      oracleError.message,
      `message mismatch for ${JSON.stringify(selector)}`,
    );
    const expectedPosition = oracleError.position === undefined ? NO_POSITION : oracleError.position;
    assert.equal(
      rust.errorPosition,
      expectedPosition,
      `position mismatch for ${JSON.stringify(selector)}`,
    );
    assert.ok(rust.status >= 1 && rust.status <= 9, `status ${rust.status} out of parse range`);
    assert.equal(rust.status, rust.errorCode);
    return { valid: false };
  }
  assert.equal(
    rust.ok,
    true,
    `Rust rejected valid selector ${JSON.stringify(selector)}: ${rust.errorMessage}`,
  );
  const decoded = decodeCsp1(rust.program);
  assert.equal(decoded.dialect, 'style');
  assert.deepEqual(decoded.ast, oracle, `AST mismatch for ${JSON.stringify(selector)}`);
  return { valid: true, program: rust.program };
}

test('M392 selector-parse dist: 0 imports, 8 new air_style_selector_* exports, frozen existing surfaces', async () => {
  const bytes = new Uint8Array(readFileSync(SELECTOR_WASM_PATH));
  const mod = new WebAssembly.Module(bytes);
  assert.deepEqual(WebAssembly.Module.imports(mod), [], 'wasm32 build must have 0 imports');
  const names = WebAssembly.Module.exports(mod).map((e) => e.name);
  const fns = names.filter((n) => n.startsWith('air_style_'));
  assert.equal(fns.length, 23, 'selector-parse dist exposes 15 default + 8 selector functions');
  assert.equal(names.length, 26, 'memory + __data_end + __heap_base + 23 functions');
  for (const name of SELECTOR_EXPORTS) {
    assert.ok(names.includes(name), `dist-selector must export ${name}`);
  }
  for (const name of names) {
    assert.ok(
      name === 'memory' || name === '__data_end' || name === '__heap_base' || name.startsWith('air_style_'),
      `unexpected wasm export ${name}`,
    );
  }
  const instance = await instantiateSelectorKernel();
  assert.equal(instance.exports.air_style_selector_abi_version(), 1);

  // default-off feature: the four committed dists keep their frozen surfaces
  for (const [dir, fnCount, exportCount] of OTHER_DISTS) {
    const path = fileURLToPath(
      new URL(`../../crates/audit-style-kernel/${dir}/audit_style_kernel.wasm`, import.meta.url),
    );
    const info = moduleExports(path);
    assert.deepEqual(info.imports, [], `${dir} must have 0 imports`);
    assert.equal(info.exports.length, exportCount, `${dir} export count`);
    const styleFns = info.exports.filter((n) => n.startsWith('air_style_'));
    assert.equal(styleFns.length, fnCount, `${dir} air_style_* function count`);
    assert.equal(
      styleFns.some((n) => n.startsWith('air_style_selector_')),
      false,
      `${dir} must not export selector functions while selector-parse is off`,
    );
  }
});

const STYLE_VALID_CORPUS = [
  // simple / compound / combinators
  'div',
  '*',
  'DIV',
  '*.cls',
  '* > *',
  '*::before',
  'div#app.card[data-x="1" i] > span, *[hidden] + p',
  'div > span + em ~ b',
  '  div  >  span  ',
  'div\n>\tspan',
  'section h1',
  'section > h1',
  'h1 + p',
  'h1 ~ p',
  'section .wrap span',
  'div > p > span',
  'a > b > c > d',
  'div, span, .tag',
  'span, .a, #main',
  'div, .a.b, #x',
  // ids / classes / attrs
  '#Main',
  '.Card.active',
  '.menu-btn, .menu-btn.battle-cta[data-action="play"]',
  '.menu-btn.battle-cta .mb-text small',
  '[a][b=v][c~=w][d^=x][e$=y][f*=z][g=Q s]',
  '[g=Q I]',
  '[type]',
  '[type=Text]',
  '[type=text i]',
  '[data-tags~=beta]',
  '[data-id^=item]',
  '[data-id$=42]',
  '[data-id*=m-4]',
  '[data-id^=""]',
  '[class~=primary]',
  '[aria-label*="dialog" i]',
  '[data-x="a\\:b"]',
  '[data-x=a\\:b]',
  '[title="\\31 2"]',
  '[data-x="a b" i]',
  '[data-x=foo\\ bar]',
  'a[href^="http"][target="_blank"]',
  'input[type=checkbox i]:checked',
  // escapes
  '.\\31 23',
  '.\\000031 23',
  '.a\\:b',
  '#a\\ b',
  '.\\1f600',
  '[data-x="\\1f600"]',
  // pseudo-classes (style set)
  '.btn:hover',
  '.btn:focus-visible',
  '.btn:active',
  '.menu:focus-within',
  '.menu:focus-within > button',
  '.menu:focus > button',
  'input:checked:not([disabled])',
  'button:not(.hidden)',
  ':root',
  'div:first-child',
  'div:last-child',
  'div:only-child',
  'div:first-of-type',
  'div:last-of-type',
  'div:only-of-type',
  'div:empty',
  'div:disabled',
  'div:enabled',
  ':HOVER',
  'DIV.CARD',
  // namespaces
  '*|div',
  '|div',
  'ns|div',
  '*|div.x',
  '*|.x',
  '|.x',
  'ns|.x',
  '*|*',
  '|*',
  'ns|*',
  'div|span',
  'ns|span',
  'svg|a',
  '*|*::before',
  // pseudo-elements (double colon, legacy, vendor, args)
  'div::before',
  'div::after',
  'div:before',
  'div:first-line',
  'div::first-line',
  'div:hover',
  'div:hover::before',
  'button.card::before',
  'button.card::before:hover',
  'input[type="range"]::-webkit-slider-thumb',
  '*::-webkit-scrollbar-thumb',
  '*::-webkit-scrollbar-thumb:hover',
  '.panel input::-webkit-slider-thumb',
  'input[type=range], input::-webkit-slider-thumb, #other',
  'p:before, p:after, div::placeholder, span::part(label)',
  'input::-webkit-input-placeholder, input::-moz-placeholder',
  '*, *::before, *::after',
  'p::before, .card:before',
  '::before',
  '::-webkit-slider-thumb',
  '::-webkit-scrollbar-thumb:hover',
  '::-webkit-scrollbar-thumb:hover:active',
  'input::-webkit-slider-thumb:hover',
  'div.a::-webkit-scrollbar-thumb:focus-visible',
  '::-webkit-scrollbar-thumb:hover, ::-webkit-slider-thumb',
  '::-webkit-scrollbar-thumb:hover:focus',
  '::part(foo bar)',
  'div::part(x)',
  'a:after',
  'a:first-letter',
  'a:selection',
  'a:marker',
  'a:backdrop',
  'a:cue',
  'a:file-selector-button',
  'a:placeholder',
  // :not / :is / :where
  ':is(.a, #b)',
  ':is(div, #x .a)',
  ':is(.a > .b)',
  'div:is(.a, #b)',
  ':where(#x .a div)',
  'div:where(.a, #b) span',
  ':where(.a):is(.b)',
  ':is(:where(#x))',
  ':not(:where(#x, .y))',
  'div:not(.a):first-child',
  ':not(.a, #b)',
  'div:not(.a, span)',
  'div:not(.a > .b)',
  'div:not(*)',
  ':not(.a.b)',
  ':not(div.a)',
  ':not([type=range])',
  ':not(:hover)',
  ':not(#high)',
  // :has
  ':has(> img)',
  'div:has(> .a, #b span)',
  'div:has(> img, span)',
  ':has(+ .b)',
  ':has(~ .b .c)',
  ':has(.mid .t)',
  ':has(> .mid)',
  'div:has(> .a, + .b, ~ .c, .d)',
  // nth
  ':nth-child(2n+1)',
  ':nth-child(odd)',
  ':nth-child(even)',
  ':nth-child(3)',
  ':nth-child(-n+3)',
  ':nth-child(3n - 1)',
  ':nth-child(+2n-1)',
  ':nth-child( 2n + 1 )',
  ':nth-child(2n+1 of .item, #x)',
  ':nth-child(2 of .item, #x)',
  ':nth-child(1 of .item)',
  ':nth-child(2 of p)',
  ':nth-child(odd of .item)',
  ':nth-last-child(1 of .item)',
  ':nth-of-type(2)',
  ':nth-of-type(1 of .item)',
  ':nth-last-of-type(2n)',
  ':nth-child(2n+1 OF .item)',
  ':NTH-CHILD(2N+1)',
  ':nth-child(2n+1 oF .item)',
  // whitespace / unicode
  '  div  >  span  ',
  'div , span',
  'div,\nspan',
  '.é',
  '.中',
];

const STYLE_ERROR_CORPUS = [
  '',
  '   ',
  '\t\n',
  'div >',
  '> div',
  'div,,p',
  ',div',
  'div,',
  '..a',
  '#',
  '.',
  '[',
  '[]',
  '[a',
  '[a=',
  '[a==b]',
  '[a="b]',
  ':not(',
  ':not()',
  ':not(.a,)',
  ':nth-child()',
  ':nth-child(abc)',
  ':nth-child(2n+)',
  ':nth-child(1 of)',
  ':nth-child(of .a)',
  ':nth-child(2n of .a of .b)',
  '::',
  ':::before',
  '::before..',
  '*::-webkit-scrollbar-thumb:hover > div',
  'div::before.foo',
  'div::after#x',
  'div::after[x]',
  'div::after::before',
  'div::before:not(.a)',
  'div::before:first-child',
  'div::before::after',
  'button::before .x',
  '\\',
  'a\\',
  ':unknown',
  ':has()',
  ':has(>)',
  ':has(.a,)',
  ':where(',
  ':is()',
  ':where()',
  ':is(.a,)',
  'div::before()',
  'div::part()',
  '\u0000div',
  'a\u0000b',
  'ns|',
  '|',
  '*| > div',
  'div::before:not(.a)',
  '::before()',
  ':nth-child(2n of .a of .b)',
];

test('M392 style dialect: valid corpus AST + specificity parity vs selector.mjs', async () => {
  const exports = (await instantiateSelectorKernel()).exports;
  for (const selector of STYLE_VALID_CORPUS) {
    const result = runStyle(exports, selector);
    assert.equal(result.valid, true, `expected valid: ${JSON.stringify(selector)}`);
  }
});

test('M392 style dialect: error corpus message + position parity vs selector.mjs', async () => {
  const exports = (await instantiateSelectorKernel()).exports;
  for (const selector of STYLE_ERROR_CORPUS) {
    const result = runStyle(exports, selector);
    assert.equal(result.valid, false, `expected error: ${JSON.stringify(selector)}`);
  }
});

test('M392 style dialect: CSP1 program is deterministic and dialect-tagged', async () => {
  const exports = (await instantiateSelectorKernel()).exports;
  const selector = 'div#app.card[data-x="1" i] > span, *[hidden] + p';
  const a = parseSelectorWithRust(exports, selector, DIALECT_STYLE);
  const b = parseSelectorWithRust(exports, selector, DIALECT_STYLE);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.deepEqual(Array.from(a.program), Array.from(b.program));
  assert.equal(String.fromCharCode(...a.program.slice(0, 4)), 'CSP1');
  const view = new DataView(a.program.buffer, a.program.byteOffset, a.program.byteLength);
  assert.equal(view.getUint32(4, true), 1);
  assert.equal(view.getUint32(8, true), DIALECT_STYLE);
  assert.equal(view.getUint32(12, true), 0);
  assert.equal(view.getUint32(16, true), 2);
});

test('M392 style dialect: nesting depth and chain length limits fail closed with oracle parity', async () => {
  const exports = (await instantiateSelectorKernel()).exports;
  const deep = `${':not('.repeat(80)}div${')'.repeat(80)}`;
  const deepResult = runStyle(exports, deep);
  assert.equal(deepResult.valid, false);
  const chain = `${'div > '.repeat(300)}div`;
  const chainResult = runStyle(exports, chain);
  assert.equal(chainResult.valid, false);
  const tooLong = `${'div > '.repeat(256)}div`;
  assert.equal(runStyle(exports, tooLong).valid, false);
  const okChain = `${'div > '.repeat(255)}div`;
  assert.equal(runStyle(exports, okChain).valid, true);
  const hugeNth = `:nth-child(${'9'.repeat(400)})`;
  assert.equal(runStyle(exports, hugeNth).valid, false);
});

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x100000000;
  };
}

const FUZZ_COMPOUNDS = [
  'div', 'span', 'DIV', '*', '#app', '#Main', '.card', '.a.b', '.x',
  '[hidden]', '[data-x="1"]', '[data-x="1" i]', '[a=v]', '[a~=v]', '[a^=v]',
  '[a$=v]', '[a*=v]', '[a=v s]', ':hover', ':focus-visible', ':first-child',
  ':empty', ':root', ':disabled', ':not(.a)', ':is(.a, #b)', ':where(.a)',
  ':has(> .a)', ':has(+ .b, ~ .c)', ':nth-child(2n+1)', ':nth-child(2 of .a)',
  '::before', ':before', '::part(label)', '::-webkit-scrollbar-thumb',
  'ns|div', '*|div', '*|*', '.\\31 23', '.a\\:b', '[title="\\31 2"]',
  'input:checked:not([disabled])', 'button.card::before:hover',
];

const FUZZ_TOKENS = [
  'div', 'span', 'a', '#x', '.y', '*', '[a]', '[a=b]', '[a="b"]', '[a=b i]',
  ':hover', ':not(', ':is(', ':where(', ':has(', ':nth-child(', ')', '(', '[', ']',
  '::before', '::', ':', '.', '#', '>', '+', '~', ',', ' ', '\t', '\n', '=', '|',
  'ns|', 'of', 'odd', 'even', '2n+1', 'i', '"', "'", '\\', '-', '1', 'é', '中',
  '\u00a0', 'not', 'is', 'has', ':unknown', '::part(x)', '[a~=b]', '>', 'a > b',
  ':not(.a, #b)', '2 of .a', 'x', ';', '{', '}',
];

test('M392 style dialect: differential fuzz parity (structured + chaotic)', async () => {
  const exports = (await instantiateSelectorKernel()).exports;
  const rng = makeRng(0x3925e1ec);
  let valid = 0;
  let invalid = 0;
  const pick = (list) => list[Math.floor(rng() * list.length) % list.length];
  const combinators = [' ', ' > ', ' + ', ' ~ ', '>', '+', '~', '\n'];
  // structured: valid-shaped selectors built from known-good compounds
  for (let i = 0; i < 600; i += 1) {
    const listLen = 1 + Math.floor(rng() * 3);
    const selectors = [];
    for (let s = 0; s < listLen; s += 1) {
      const parts = 1 + Math.floor(rng() * 4);
      let complex = pick(FUZZ_COMPOUNDS);
      for (let p = 1; p < parts; p += 1) {
        complex += pick(combinators) + pick(FUZZ_COMPOUNDS);
      }
      selectors.push(complex);
    }
    const selector = selectors.join(rng() < 0.5 ? ',' : ' , ');
    const res = runStyle(exports, selector);
    if (res.valid) valid += 1; else invalid += 1;
  }
  // chaotic: random token streams to exercise error parity
  for (let i = 0; i < 1400; i += 1) {
    const len = 1 + Math.floor(rng() * 7);
    let selector = '';
    for (let t = 0; t < len; t += 1) selector += pick(FUZZ_TOKENS);
    const res = runStyle(exports, selector);
    if (res.valid) valid += 1; else invalid += 1;
  }
  assert.ok(valid > 100, `expected >100 valid fuzz cases, got ${valid}`);
  assert.ok(invalid > 100, `expected >100 invalid fuzz cases, got ${invalid}`);
});
