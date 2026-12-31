/**
 * M497 PARSE-1a: query selector kernel parse (no JS pre-parse).
 *
 * Covers:
 *   - kernel-backed selector parse resolution on the real committed
 *     crates/audit-core/dist-v5/audit_core.wasm (242 exports, caps 0x3fffffe):
 *     the adapter exposes a cached kernel parser that parses BOTH the style
 *     dialect (parseSelectorList) and the query dialect (parseSelectorGroup);
 *   - differential AST parity on >=50 valid + >=20 invalid selectors between
 *     the kernel-bound path and the JS oracle (combinators, :not/:is/:where/
 *     :has, nth-of, attribute operators + i/s flags, escapes, pseudo-elements,
 *     unknown pseudos unsupported flag);
 *   - bound-path syntax errors are typed SelectorSyntaxError
 *     (ERR_SELECTOR_SYNTAX, .selector set, position preserved when available)
 *     with NO fallback to the JS parser;
 *   - proof that bound querySelector/querySelectorAll/matches/closest never
 *     execute the JS parseSelectorGroup body (test hook counter);
 *   - unbound (no provider) path keeps the JS oracle; fail-closed on a
 *     complete-but-mismatched selector ABI surface.
 */

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import {
  SelectorSyntaxError,
  closestMatch,
  compileSelector,
  matchesElement,
  parseComplexSelector,
  parseSelectorGroup,
  queryAll,
  queryOne,
  resetSelectorJsParseCount,
  selectorJsParseCount,
} from '../../src/air-vnode/query.mjs';
import {
  QUERY_CORE_ADAPTER_ERROR,
  QueryCoreAdapterError,
  createQueryCoreAdapter,
  resolveQueryCoreAdapter,
  resolveQuerySelectorParser,
  resolveQuerySelectorParserFromSource,
  setQueryKernelProvider,
} from '../../src/air-vnode/query-core-adapter.mjs';
import { parseSelectorList as parseStyleListOracle } from '../../src/air-style/selector.mjs';

const CORE_V5_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
);

let cachedCore = null;
function loadCoreV5() {
  if (cachedCore) return cachedCore;
  const bytes = new Uint8Array(readFileSync(CORE_V5_WASM_PATH));
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  cachedCore = { exports: instance.exports, memory: instance.exports.memory };
  return cachedCore;
}

afterEach(() => {
  setQueryKernelProvider(null);
  resetSelectorJsParseCount();
});

function buildDoc() {
  const doc = createVirtualDocument();
  doc.body.innerHTML = [
    '<div id="root" class="wrap item">',
    '  <ul id="list">',
    '    <li id="a" class="item card" data-n="1" data-x="alpha beta" data-y="en-US" data-z="AbCdEf" data-e="">one</li>',
    '    <li id="b" class="card" data-n="2" data-x="beta">two</li>',
    '    <li id="c" class="item card" data-n="3" data-x="alphabet">three</li>',
    '  </ul>',
    '  <div id="deep"><span id="deep-span" class="card">deep</span></div>',
    '  <p id="note" class="card">note</p>',
    '  <a id="link" href="page.html">link</a>',
    '  <input id="in-text" type="text" required>',
    '  <input id="in-check" type="checkbox" checked>',
    '  <template id="tpl"><span id="in-tpl" class="tpl">t</span></template>',
    '</div>',
  ].join('');
  doc.getElementById('a')._pseudo.add('hover');
  doc.getElementById('in-check')._pseudo.add('checked');
  return doc;
}

function assertSameNodes(actual, expected, label) {
  assert.equal(actual.length, expected.length, `${label}: length ${actual.length} != ${expected.length}`);
  for (let i = 0; i < expected.length; i++) {
    assert.strictEqual(actual[i], expected[i], `${label}: node ${i} identity mismatch`);
  }
}

function isSelectorSyntaxError(err) {
  return err instanceof SelectorSyntaxError
    && err.code === 'ERR_SELECTOR_SYNTAX'
    && err.name === 'SelectorSyntaxError';
}

const VALID_SELECTORS = [
  // tags / ids / classes / combinators
  'div',
  '*',
  'DIV',
  '*.cls',
  '#a',
  '.card',
  '.card.item',
  '#root > ul > li',
  '#root li',
  'ul li',
  'li + li',
  'li ~ li',
  'div > span + em ~ b',
  'a > b > c > d',
  'div , span',
  '#a, #note',
  '#a#b',
  '.a.a',
  '  div  >  span  ',
  'div\n>\tspan',
  // attribute operators + i/s flags + escapes
  '[data-n]',
  '[data-n="2"]',
  '[data-n=2]',
  '[data-x~=beta]',
  '[data-y|=en]',
  '[data-z^=AbC]',
  '[data-z$=CdEf]',
  '[data-z*=bCd i]',
  '[data-n="2" i]',
  '[data-n="2" s]',
  '[data-x=a\\:b]',
  '[data-x="a\\:b"]',
  '[title="\\31 2"]',
  '[ a = b ]',
  '[data-e=""]',
  // relational pseudos
  'li:not(.item)',
  'li:not(.item, #c)',
  ':is(li, p)',
  ':where(.card)',
  ':matches(#a, #note)',
  'li:is(.item > span, #a)',
  'div:not(.a > .b)',
  'div:where(.a, .b)',
  // :has
  ':has(> .card)',
  ':has(.card)',
  'div:has(> ul)',
  'div:has(> ul > li)',
  ':has(+ p)',
  ':has(~ p)',
  'div:has(> .a, + .b)',
  // nth-* including of S
  'li:nth-child(2n+1)',
  'li:nth-child(odd)',
  'li:nth-child(even)',
  'li:nth-child(-n+2)',
  'li:nth-child(2)',
  'li:nth-last-child(1)',
  'li:nth-of-type(2)',
  'li:nth-last-of-type(2n)',
  'li:nth-child(2n+1 of .card)',
  'li:nth-child(2 of .item, #b)',
  'li:nth-child(2n+1 OF .item)',
  'li:nth-last-child(1 of .item)',
  // structural / state / lang / dir
  ':root',
  ':empty',
  'li:first-child',
  'li:last-child',
  'li:only-child',
  'li:first-of-type',
  'li:last-of-type',
  'li:only-of-type',
  ':scope',
  ':hover',
  ':focus-visible',
  ':checked',
  ':disabled',
  ':enabled',
  ':required',
  ':link',
  ':any-link',
  ':lang(en)',
  ':lang("en-US")',
  ":lang('fr')",
  ':dir(ltr)',
  ':dir(rtl)',
  // pseudo-elements + unknown pseudos (unsupported flag, no throw)
  'div::before',
  'div::after',
  'div::part(label)',
  'div::before:hover',
  'div:unknown',
  'div:unknown(1)',
  // escapes / unicode
  '.\\31 23',
  '.a\\:b',
  '#a\\ b',
  '.é',
  '.中',
];

const INVALID_SELECTORS = [
  '',
  '   ',
  'div,',
  ',div',
  'div,,p',
  '>>',
  'div >',
  'div>>span',
  'div > > p',
  'div:is()',
  'div:not()',
  'div:is(.x,)',
  'div:where(>)',
  'div:has()',
  'div:has(>)',
  'div:has(span,)',
  '[a=]',
  '[data-n',
  '[a="b]',
  '[a=b c]',
  ':nth-child()',
  ':nth-child(foo)',
  ':nth-child(1 of)',
  ':nth-child(of p)',
  ':nth-child(1 of p of span)',
  ':nth-last-child()',
  ':lang()',
  ':dir(foo)',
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
  'div::before(',
];

test('M497 dist-v5 real core: adapter resolves a cached kernel selector parser for both dialects', () => {
  const core = loadCoreV5();
  assert.equal(typeof core.exports.air_style_selector_parse, 'function');
  assert.equal(typeof core.exports.air_style_selector_query, 'function');
  const adapter = createQueryCoreAdapter({ core });
  assert.ok(adapter, 'query core adapter must be non-null on dist-v5');
  const parser = adapter.selectorKernelParser();
  assert.ok(parser, 'kernel selector parser must resolve on dist-v5');
  assert.equal(parser.mode, 'kernel');
  assert.equal(parser.abiVersion, 1);
  assert.strictEqual(adapter.selectorKernelParser(), parser, 'parser cached per core handle');

  // Style dialect (dialect 0).
  for (const sel of ['div.foo > span', 'a[href^="http" i]', 'ul > li:not(.a)', 'div:has(> .x)', 'div::before']) {
    assert.deepEqual(adapter.parseSelectorList(sel), parseStyleListOracle(sel), `style AST parity for ${JSON.stringify(sel)}`);
  }
  // Query dialect (dialect 1).
  assert.deepEqual(
    adapter.parseSelectorGroup('ul > li:not(.a)'),
    parseSelectorGroup('ul > li:not(.a)'),
    'query AST parity for ul > li:not(.a)',
  );
  const styleAst = adapter.parseSelectorList('div.foo > span');
  assert.equal(styleAst.kind, 'list');
  assert.ok(Array.isArray(adapter.parseSelectorGroup('div > span')));
});

test('M497 kernel-bound path: >=50 valid selectors AST parity vs the JS oracle', () => {
  const core = loadCoreV5();
  assert.ok(VALID_SELECTORS.length >= 50, `expected >=50 valid selectors, got ${VALID_SELECTORS.length}`);

  // JS oracle values computed with no provider bound.
  const oracle = VALID_SELECTORS.map((sel) => parseSelectorGroup(sel));
  const complexSelectors = VALID_SELECTORS.filter((s) => !s.includes(','));
  const oracleComplex = complexSelectors.map((sel) => parseComplexSelector(sel));
  const oracleCompiled = VALID_SELECTORS.map((sel) => compileSelector(sel));

  // Kernel-bound through the module provider: ASTs come from the Rust parser;
  // the JS parser body never runs.
  setQueryKernelProvider(core);
  resetSelectorJsParseCount();
  for (let i = 0; i < VALID_SELECTORS.length; i++) {
    const sel = VALID_SELECTORS[i];
    assert.deepEqual(parseSelectorGroup(sel), oracle[i], `parseSelectorGroup AST mismatch for ${JSON.stringify(sel)}`);
  }
  for (let i = 0; i < complexSelectors.length; i++) {
    const sel = complexSelectors[i];
    assert.deepEqual(parseComplexSelector(sel), oracleComplex[i], `parseComplexSelector mismatch for ${JSON.stringify(sel)}`);
  }
  for (let i = 0; i < VALID_SELECTORS.length; i++) {
    const sel = VALID_SELECTORS[i];
    const got = compileSelector(sel);
    assert.deepEqual(got.groups, oracleCompiled[i].groups, `compileSelector groups mismatch for ${JSON.stringify(sel)}`);
    assert.deepEqual(got.idList, oracleCompiled[i].idList, `compileSelector idList mismatch for ${JSON.stringify(sel)}`);
  }
  assert.equal(selectorJsParseCount(), 0, 'bound parse path must not run the JS parser body');

  // Adapter-level parseSelectorGroup matches the oracle for every valid selector.
  const adapter = createQueryCoreAdapter({ core });
  for (let i = 0; i < VALID_SELECTORS.length; i++) {
    const sel = VALID_SELECTORS[i];
    assert.deepEqual(adapter.parseSelectorGroup(sel), oracle[i], `adapter.parseSelectorGroup mismatch for ${JSON.stringify(sel)}`);
  }

  // Unsupported flag carried through for unknown pseudos / pseudo-elements.
  const unknown = parseSelectorGroup('div:unknown');
  assert.equal(unknown[0][0].compound.unsupported, true);
  const pseudoEl = parseSelectorGroup('div::before');
  assert.equal(pseudoEl[0][0].compound.unsupported, true);
  const known = parseSelectorGroup('div.card');
  assert.equal(known[0][0].compound.unsupported, false);
  // Attr flags i/s preserved.
  assert.equal(parseSelectorGroup('[a=b i]')[0][0].compound.attrs[0].caseInsensitive, true);
  assert.equal(parseSelectorGroup('[a=b s]')[0][0].compound.attrs[0].caseInsensitive, false);
});

test('M497 kernel-bound path: >=20 invalid selectors throw typed SelectorSyntaxError with no JS fallback', () => {
  const core = loadCoreV5();
  const doc = buildDoc();
  assert.ok(INVALID_SELECTORS.length >= 20, `expected >=20 invalid selectors, got ${INVALID_SELECTORS.length}`);

  // JS oracle messages (no provider bound).
  const oracleMessages = INVALID_SELECTORS.map((sel) => {
    try {
      parseSelectorGroup(sel);
      assert.fail(`oracle accepted invalid selector ${JSON.stringify(sel)}`);
    } catch (err) {
      assert.ok(isSelectorSyntaxError(err), `oracle error type for ${JSON.stringify(sel)}`);
      return err.message;
    }
  });

  setQueryKernelProvider(core);
  resetSelectorJsParseCount();
  for (let i = 0; i < INVALID_SELECTORS.length; i++) {
    const sel = INVALID_SELECTORS[i];
    assert.throws(
      () => parseSelectorGroup(sel),
      (err) => {
        assert.ok(isSelectorSyntaxError(err), `expected SelectorSyntaxError for ${JSON.stringify(sel)}, got ${err && err.name}: ${err && err.message}`);
        assert.equal(err.message, oracleMessages[i], `message mismatch for ${JSON.stringify(sel)}`);
        assert.equal(err.selector, sel, `.selector must carry the parsed input for ${JSON.stringify(sel)}`);
        if (typeof err.position === 'number') {
          assert.ok(Number.isFinite(err.position), `position must be finite for ${JSON.stringify(sel)}`);
        }
        return true;
      },
      `kernel-bound parseSelectorGroup(${JSON.stringify(sel)})`,
    );
  }
  assert.equal(selectorJsParseCount(), 0, 'kernel syntax errors must never fall back to the JS parser');
  setQueryKernelProvider(null);

  // Entry points surface the same typed errors with no JS parse. The
  // non-element `matchesElement` probe has no document root, so it resolves
  // through the module provider (set below) rather than the document binding.
  doc.setQueryCoreProvider(core);
  resetSelectorJsParseCount();
  const root = doc.getElementById('root');
  const li = doc.getElementById('a');
  for (const sel of ['', 'div >', 'div:is()', '[a=]', ':nth-child()', 'div:has(>)']) {
    assert.throws(() => doc.querySelector(sel), isSelectorSyntaxError, `doc.querySelector(${JSON.stringify(sel)})`);
    assert.throws(() => doc.querySelectorAll(sel), isSelectorSyntaxError, `doc.querySelectorAll(${JSON.stringify(sel)})`);
    assert.throws(() => root.querySelector(sel), isSelectorSyntaxError, `el.querySelector(${JSON.stringify(sel)})`);
    assert.throws(() => li.matches(sel), isSelectorSyntaxError, `el.matches(${JSON.stringify(sel)})`);
    assert.throws(() => li.closest(sel), isSelectorSyntaxError, `el.closest(${JSON.stringify(sel)})`);
    assert.throws(() => closestMatch(li, sel), isSelectorSyntaxError, `closestMatch(${JSON.stringify(sel)})`);
  }
  assert.equal(selectorJsParseCount(), 0, 'bound query entry points must never run the JS parser body');

  setQueryKernelProvider(core);
  resetSelectorJsParseCount();
  for (const sel of ['', 'div >', 'div:is()', '[a=]']) {
    assert.throws(() => matchesElement({ nodeType: 3 }, sel), isSelectorSyntaxError, `matchesElement(non-element, ${JSON.stringify(sel)})`);
  }
  assert.equal(selectorJsParseCount(), 0, 'module-bound non-element matchesElement must never run the JS parser body');
});

test('M497 bound querySelector/querySelectorAll/matches/closest perform ZERO JS parseSelectorGroup', () => {
  const core = loadCoreV5();
  const doc = buildDoc();
  const root = doc.getElementById('root');
  const li = doc.getElementById('a');
  const selectors = [
    'li.card', 'ul > li', 'ul li:not(.card)', '#list > li:nth-child(2)', 'li:nth-child(2n+1 of .card)',
    'div:has(> ul)', ':is(li, p)', 'li:first-child', 'li + li', '[data-n="2"]', '[data-z*=bcd i]',
    ':scope > li', 'div.card', 'span.card', ':hover', 'a:any-link', 'li:lang(en)', 'li:unknown-pseudo',
  ];

  // Oracle values with no provider bound.
  const oracle = selectors.map((sel) => ({
    sel,
    docAll: [...doc.querySelectorAll(sel)],
    docOne: doc.querySelector(sel),
    rootAll: [...root.querySelectorAll(sel)],
    rootOne: root.querySelector(sel),
    matches: matchesElement(li, sel),
    closest: closestMatch(li, sel),
    domMatches: li.matches(sel),
    domClosest: li.closest(sel),
    allQ: [...queryAll(root, sel, true)],
    oneQ: queryOne(root, sel, true),
  }));

  doc.setQueryCoreProvider(core);
  resetSelectorJsParseCount();
  for (const entry of oracle) {
    assertSameNodes([...doc.querySelectorAll(entry.sel)], entry.docAll, `doc.querySelectorAll(${entry.sel})`);
    assert.strictEqual(doc.querySelector(entry.sel), entry.docOne, `doc.querySelector(${entry.sel})`);
    assertSameNodes([...root.querySelectorAll(entry.sel)], entry.rootAll, `el.querySelectorAll(${entry.sel})`);
    assert.strictEqual(root.querySelector(entry.sel), entry.rootOne, `el.querySelector(${entry.sel})`);
    assert.equal(matchesElement(li, entry.sel), entry.matches, `matchesElement(${entry.sel})`);
    assert.strictEqual(closestMatch(li, entry.sel), entry.closest, `closestMatch(${entry.sel})`);
    assert.equal(li.matches(entry.sel), entry.domMatches, `el.matches(${entry.sel})`);
    assert.strictEqual(li.closest(entry.sel), entry.domClosest, `el.closest(${entry.sel})`);
    assertSameNodes([...queryAll(root, entry.sel, true)], entry.allQ, `queryAll(${entry.sel})`);
    assert.strictEqual(queryOne(root, entry.sel, true), entry.oneQ, `queryOne(${entry.sel})`);
  }
  assert.equal(selectorJsParseCount(), 0, 'bound query entry points must not execute the JS parseSelectorGroup body');

  // The Rust selector parser itself was exercised (sanity: binding took effect).
  assert.ok(resolveQuerySelectorParser(doc), 'kernel selector parser bound to the document');
  const before = selectorJsParseCount();
  doc.querySelectorAll('ul > li.card');
  assert.equal(selectorJsParseCount(), before, 'repeated bound query stays off the JS parser');
});

test('M497 unbound path keeps the JS oracle; module provider binds kernel parser', () => {
  const core = loadCoreV5();
  const doc = buildDoc();
  // Unbound: JS oracle runs (counter increments) and behavior is unchanged.
  resetSelectorJsParseCount();
  assert.deepEqual([...doc.querySelectorAll('ul > li.card')].map((e) => e.id), ['a', 'b', 'c']);
  assert.strictEqual(doc.querySelector('li.item'), doc.getElementById('a'));
  assert.equal(selectorJsParseCount() > 0, true, 'unbound path uses the JS parser oracle');

  // Module-level provider binds the kernel parser for standalone parse exports.
  setQueryKernelProvider(core);
  resetSelectorJsParseCount();
  const groups = parseSelectorGroup('ul > li:not(.a)');
  assert.equal(selectorJsParseCount(), 0, 'module provider routes parseSelectorGroup to the kernel');
  setQueryKernelProvider(null);
  const oracleGroups = parseSelectorGroup('ul > li:not(.a)');
  assert.deepEqual(groups, oracleGroups, 'kernel vs JS AST parity via module provider');

  // Invalid selector through the module provider: typed, no JS fallback.
  setQueryKernelProvider(core);
  resetSelectorJsParseCount();
  assert.throws(() => parseSelectorGroup('div >'), isSelectorSyntaxError);
  assert.throws(() => parseComplexSelector('div:is()'), isSelectorSyntaxError);
  assert.equal(selectorJsParseCount(), 0);
});

test('M497 selector-parse surface absent/partial keeps JS oracle; wrong selector ABI fails closed', () => {
  const core = loadCoreV5();
  const doc = buildDoc();
  // A core without selector-parse exports (query-only surface would need all 14
  // query exports; here emulate absent selector surface by stripping the parse
  // exports from a copy).
  const stripped = { exports: {}, memory: core.memory };
  for (const key of Object.keys(core.exports)) {
    if (key.startsWith('air_style_selector_')) continue;
    stripped.exports[key] = core.exports[key];
  }
  assert.equal(resolveQuerySelectorParserFromSource(stripped), null, 'absent selector-parse surface resolves to null');
  assert.equal(createQueryCoreAdapter({ core: stripped }), null, 'stripped core is absent for the query adapter too');

  // Complete surface with a wrong selector ABI version fails closed.
  const wrongAbi = { exports: { ...core.exports }, memory: core.memory };
  wrongAbi.exports.air_style_selector_abi_version = () => 9;
  assert.throws(
    () => resolveQuerySelectorParserFromSource(wrongAbi),
    (err) => err instanceof QueryCoreAdapterError
      && err.code === QUERY_CORE_ADAPTER_ERROR.SELECTOR_PARSE_FAILED,
  );
  doc.setQueryCoreProvider(wrongAbi);
  assert.throws(
    () => doc.querySelector('ul > li'),
    (err) => err instanceof QueryCoreAdapterError
      && err.code === QUERY_CORE_ADAPTER_ERROR.SELECTOR_ABI_VERSION_MISMATCH,
  );
  doc.setQueryCoreProvider(null);
});
