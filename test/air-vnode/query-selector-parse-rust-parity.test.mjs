/**
 * M392 VNODE-1a parity: Rust selector parser (query dialect) vs the JS oracle
 * `src/air-vnode/query.mjs` (`parseSelectorGroup` / `parseComplexSelector` /
 * `parseCompound` / `parseAttrSelector` / `parseNth`).
 *
 * The Rust slice lives in `crates/audit-style-kernel/src/selector_parse.rs`
 * behind the default-off `selector-parse` Cargo feature, enabled in the
 * unified core (`crates/audit-core/dist/audit_core.wasm`); the JS
 * oracle path is kept intact. Tests cover:
 *   - AST parity over a broad valid corpus (decode the CSP1 program and
 *     deepEqual against the `parseSelectorGroup` result, including
 *     unsupported pseudo flags, `:lang/:dir` args, `:nth-*(of S)`, escapes);
 *   - error parity (message, no-position sentinel, status category) over the
 *     query.mjs throw sites;
 *   - differential fuzz (structured + chaotic token streams) comparing both
 *     engines on every input.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { SelectorSyntaxError, parseSelectorGroup } from '../../src/air-vnode/query.mjs';
import { decodeCsp1 } from '../air-style/csp1-decode.mjs';
import {
  DIALECT_QUERY,
  NO_POSITION,
  instantiateSelectorKernel,
  parseSelectorWithRust,
} from '../air-style/selector-parse-wasm.mjs';

function runQuery(exports, selector) {
  let oracle = null;
  let oracleError = null;
  try {
    oracle = parseSelectorGroup(selector);
  } catch (err) {
    if (!(err instanceof SelectorSyntaxError)) throw err;
    oracleError = err;
  }
  const rust = parseSelectorWithRust(exports, selector, DIALECT_QUERY);
  if (oracleError) {
    assert.equal(rust.ok, false, `Rust accepted invalid selector ${JSON.stringify(selector)}`);
    assert.equal(
      rust.errorMessage,
      oracleError.message,
      `message mismatch for ${JSON.stringify(selector)}`,
    );
    // query.mjs SelectorSyntaxError never carries a position
    assert.equal(rust.errorPosition, NO_POSITION, `position for ${JSON.stringify(selector)}`);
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
  assert.equal(decoded.dialect, 'query');
  assert.deepEqual(decoded.ast, oracle, `AST mismatch for ${JSON.stringify(selector)}`);
  return { valid: true, program: rust.program };
}

const QUERY_VALID_CORPUS = [
  // tags / ids / classes / attrs / combinators
  'div',
  '*',
  'DIV',
  'Div',
  '*.cls',
  '*div',
  'div*',
  'div#app.card[data-x="1" i] > span, *[hidden] + p',
  'div > span + em ~ b',
  'ul li',
  '#list > li',
  '.wrap > ul',
  'body li',
  '#deep + p',
  'a > b > c > d',
  '  div  >  span  ',
  'div\n>\tspan',
  'div , span',
  'a,b',
  '#a#b',
  '.a.a',
  '[data-n]',
  '[data-n="1"]',
  '[data-n=1]',
  '[a~=b]',
  '[a|=b]',
  '[a^=b]',
  '[a$=b]',
  '[a*=b]',
  '[a=b i]',
  '[a=b s]',
  '[a="b c"]',
  '[a="b"i]',
  '[ a = b ]',
  '[data-x=a\\:b]',
  '[data-x="a\\:b"]',
  '[title="\\31 2"]',
  // :is / :where / :matches / :not
  ':is(.a, #b)',
  ':where(.x > .y)',
  ':matches(span)',
  ':not(.y)',
  ':not(.a > .b)',
  'div:not(.a, span)',
  'div:is(.a > .b)',
  'div:where(.a, .b)',
  'div:matches(span, em)',
  // :has
  ':has(> .a)',
  ':has(+ .b)',
  ':has(~ .c)',
  ':has(.a .b)',
  'div:has(> .a, + .b)',
  ':has(> .a > .b)',
  // :nth-*
  ':nth-child(2n+1)',
  ':nth-child(odd)',
  ':nth-child(even)',
  ':nth-child(3)',
  ':nth-child(-n+3)',
  ':nth-child( 2n + 1 )',
  ':nth-last-child(1)',
  ':nth-of-type(2)',
  ':nth-last-of-type(2n)',
  ':nth-child(2n+1 of .item)',
  ':nth-child(2 of p, #x)',
  ':nth-child(2n+1 OF .item)',
  ':nth-child(odd of .item)',
  ':nth-last-child(1 of .item)',
  // structural pseudos
  ':first-child',
  ':last-child',
  ':only-child',
  ':first-of-type',
  ':last-of-type',
  ':only-of-type',
  ':empty',
  ':root',
  ':scope',
  ':not(:scope)',
  ':scope > span',
  'div:scope',
  // state pseudos (26)
  ':hover',
  ':active',
  ':focus',
  ':focus-visible',
  ':focus-within',
  ':visited',
  ':target',
  ':checked',
  ':disabled',
  ':enabled',
  ':required',
  ':optional',
  ':indeterminate',
  ':default',
  ':read-only',
  ':read-write',
  ':placeholder-shown',
  ':autofill',
  ':user-invalid',
  ':user-valid',
  ':valid',
  ':invalid',
  ':in-range',
  ':out-of-range',
  ':link',
  ':any-link',
  ':local-link',
  ':HOVER',
  ':first-child:last-child:hover',
  // :lang / :dir
  ':lang(en)',
  ':lang("en-US")',
  ":lang('fr')",
  ':dir(ltr)',
  ':dir(rtl)',
  ':DIR(RTL)',
  // pseudo-elements and unknown pseudos (unsupported flag, no throw)
  'div::before',
  'div::part(label)',
  'div::before:hover',
  'div:unknown',
  'div:unknown(1)',
  ':visited:link:any-link:local-link:target',
  // escapes / unicode
  '.\\31 23',
  '.a\\:b',
  '#a\\ b',
  '.\\d800',
  '.é',
  '.中',
];

const QUERY_ERROR_CORPUS = [
  '',
  '   ',
  'div,',
  ',div',
  'div,,p',
  '>>',
  'div >',
  'div>>span',
  'div > > p',
  '[data-n',
  'div:is(',
  'div:is()',
  'div:is(.x,)',
  'div:where(>)',
  'div:not()',
  'div:has()',
  'div:has(>)',
  'div:has(span,)',
  ':nth-child(1 of)',
  ':nth-child(of p)',
  ':nth-child(1 of p of span)',
  ':nth-child(foo)',
  ':nth-child()',
  ':nth-last-child()',
  'a[href=]',
  'a[href',
  ':lang()',
  ':dir(auto)',
  ':dir()',
  ':link(x)',
  'div:first-child()',
  'div:root(1)',
  'div:hover(1)',
  '# ',
  '. ',
  'div::',
  'div:',
  'div!',
  'div:is(.a',
  'div:has(span',
  ':lang(")',
  '[a="b]',
  '[a=b c]',
  'div:not(',
];

test('M392 query dialect: valid corpus AST parity vs query.mjs', async () => {
  const exports = (await instantiateSelectorKernel()).exports;
  for (const selector of QUERY_VALID_CORPUS) {
    const result = runQuery(exports, selector);
    assert.equal(result.valid, true, `expected valid: ${JSON.stringify(selector)}`);
  }
});

test('M392 query dialect: error corpus message parity vs query.mjs', async () => {
  const exports = (await instantiateSelectorKernel()).exports;
  for (const selector of QUERY_ERROR_CORPUS) {
    const result = runQuery(exports, selector);
    assert.equal(result.valid, false, `expected error: ${JSON.stringify(selector)}`);
  }
});

test('M392 query dialect: CSP1 program is deterministic and dialect-tagged', async () => {
  const exports = (await instantiateSelectorKernel()).exports;
  const selector = 'div#app.card[data-x="1" i] > span, *[hidden] + p';
  const a = parseSelectorWithRust(exports, selector, DIALECT_QUERY);
  const b = parseSelectorWithRust(exports, selector, DIALECT_QUERY);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.deepEqual(Array.from(a.program), Array.from(b.program));
  assert.equal(String.fromCharCode(...a.program.slice(0, 4)), 'CSP1');
  const view = new DataView(a.program.buffer, a.program.byteOffset, a.program.byteLength);
  assert.equal(view.getUint32(4, true), 1);
  assert.equal(view.getUint32(8, true), DIALECT_QUERY);
  assert.equal(view.getUint32(12, true), 0);
  assert.equal(view.getUint32(16, true), 2);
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
  ':empty', ':root', ':scope', ':disabled', ':visited', ':checked',
  ':not(.a)', ':is(.a, #b)', ':where(.a > .b)', ':matches(span)', ':has(> .a)',
  ':has(+ .b, ~ .c)', ':nth-child(2n+1)', ':nth-child(2 of .a)',
  ':nth-child(2n+1 of .item)', ':lang(en)', ':dir(rtl)', '::before',
  '::part(label)', ':unknown', ':bogus(1)', 'ns|div', '.\\31 23', '.a\\:b',
  '[title="\\31 2"]', 'input:checked:not([disabled])', 'button.card::before:hover',
];

const FUZZ_TOKENS = [
  'div', 'span', 'a', '#x', '.y', '*', '[a]', '[a=b]', '[a="b"]', '[a=b i]',
  ':hover', ':not(', ':is(', ':where(', ':matches(', ':has(', ':nth-child(',
  ':lang(', ':dir(', ')', '(', '[', ']', '::before', '::', ':', '.', '#', '>',
  '+', '~', ',', ' ', '\t', '\n', '=', '|', 'ns|', 'of', 'odd', 'even', '2n+1',
  'i', '"', "'", '\\', '-', '1', 'é', '中', '\u00a0', 'not', 'is', 'has',
  ':unknown', '::part(x)', '[a~=b]', 'a > b', ':not(.a, #b)', '2 of .a', 'x',
  ';', '{', '}', 'ltr', 'en', 'of', '::before(1)',
];

test('M392 query dialect: differential fuzz parity (structured + chaotic)', async () => {
  const exports = (await instantiateSelectorKernel()).exports;
  const rng = makeRng(0x3929e2ec);
  let valid = 0;
  let invalid = 0;
  const pick = (list) => list[Math.floor(rng() * list.length) % list.length];
  const combinators = [' ', ' > ', ' + ', ' ~ ', '>', '+', '~', '\n'];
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
    const res = runQuery(exports, selector);
    if (res.valid) valid += 1; else invalid += 1;
  }
  for (let i = 0; i < 1400; i += 1) {
    const len = 1 + Math.floor(rng() * 7);
    let selector = '';
    for (let t = 0; t < len; t += 1) selector += pick(FUZZ_TOKENS);
    const res = runQuery(exports, selector);
    if (res.valid) valid += 1; else invalid += 1;
  }
  assert.ok(valid > 100, `expected >100 valid fuzz cases, got ${valid}`);
  assert.ok(invalid > 100, `expected >100 invalid fuzz cases, got ${invalid}`);
});
