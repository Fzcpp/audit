/**
 * M477 PARSE-1a: StyleResolver selector-parser injection + style-core-adapter
 * selectorParser resolution.
 *
 * Covers:
 *   - StyleResolver({ selectorParser }) and setSelectorParser() parse string
 *     rule selectors through the injected parser (the M402 kernel
 *     selector-parse parser) with ASTs identical to the JS oracle
 *     parseSelectorList over a selector matrix;
 *   - setSelectorParser re-parses installed rules immediately and null clears
 *     back to the JS oracle fallback; invalid parser shapes fail closed;
 *   - resolveStyleCoreSelectorParser exposes the kernel parser for bindings
 *     that advertise the 8 selector-parse exports (dist-selector wasm,
 *     dist-v5 unified core) and returns null (JS fallback) for absent /
 *     partial surfaces (dist-v4 core, partial exports, non-object input);
 *   - a complete selector surface with a wrong selector ABI fails closed.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  SelectorError,
  createSelectorParser,
  hasSelectorKernelExports,
  parseSelectorList,
} from '../../src/air-style/selector.mjs';
import {
  STYLE_CORE_ADAPTER_ERROR,
  StyleCoreAdapterError,
  resolveStyleCoreSelectorParser,
} from '../../src/air-style/style-core-adapter.mjs';
import { STYLE_U32, readStyleU32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { append, el, resetIds } from './helpers.mjs';

const SELECTOR_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-style-kernel/dist-selector/audit_style_kernel.wasm', import.meta.url),
);
const CORE_V4_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist-v4/audit_core.wasm', import.meta.url),
);
const CORE_V5_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
);

function instantiate(path) {
  const bytes = new Uint8Array(readFileSync(path));
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

const selectorWasm = instantiate(SELECTOR_WASM_PATH);
const coreV4 = instantiate(CORE_V4_WASM_PATH);
const coreV5 = instantiate(CORE_V5_WASM_PATH);

const SELECTOR_MATRIX = [
  'div',
  'div.card > span',
  'a[href^="http" i]',
  'a > b + c ~ d',
  'div#app.card[data-x="1" i] > span, *[hidden] + p',
  'div, span, .tag',
  'section h1',
  'h1 + p',
  'h1 ~ p',
  '*.cls',
  '* > *',
  '[a][b=v][c~=w][d^=x][e$=y][f*=z][g=Q s]',
  '[data-id^=""]',
  '[data-x="a\\:b"]',
  'input[type=checkbox i]:checked',
  '.btn:hover',
  '.menu:focus-within > button',
  'input:checked:not([disabled])',
  ':root',
  'div:first-child',
  'div:last-child',
  'div:empty',
  'div:disabled',
  ':is(.a, #b)',
  'div:is(.a, #b)',
  ':where(#x .a div)',
  'div:where(.a, #b) span',
  ':not(.a, #b)',
  'div:not(.a > .b)',
  ':has(> img)',
  'div:has(> .a, #b span)',
  ':has(+ .b)',
  ':nth-child(2n+1)',
  ':nth-child(-n+3)',
  ':nth-child(2n+1 of .item, #x)',
  ':nth-last-child(1 of .item)',
  'div::before',
  'div::after',
  'div:before',
  'div:hover::before',
  'button.card::before:hover',
  'input[type="range"]::-webkit-slider-thumb',
  'p:before, p:after, div::placeholder, span::part(label)',
  '*, *::before, *::after',
  '::before',
];

function makeSpyParser(parser) {
  const calls = [];
  const spy = {
    mode: parser.mode,
    abiVersion: parser.abiVersion,
    calls,
    parseSelectorList(text) {
      calls.push(text);
      return parser.parseSelectorList(text);
    },
  };
  return spy;
}

test('M477 StyleResolver injected kernel selector parser parses rule selectors with JS AST parity', () => {
  const kernelParser = createSelectorParser({ exports: selectorWasm.exports, memory: selectorWasm.memory });
  assert.equal(kernelParser.mode, 'kernel');
  const spy = makeSpyParser(kernelParser);

  const kernelResolver = new StyleResolver({ selectorParser: spy });
  assert.equal(kernelResolver.selectorParser, spy);
  const jsResolver = new StyleResolver();
  assert.equal(jsResolver.selectorParser, null);

  const rules = SELECTOR_MATRIX.map((selector, i) => ({
    selector,
    declarations: { color: i % 2 === 0 ? 'red' : 'blue' },
    order: i,
  }));
  kernelResolver.setRules(rules);
  jsResolver.setRules(rules);

  assert.deepEqual(spy.calls, SELECTOR_MATRIX, 'every string rule selector went through the injected kernel parser');

  assert.equal(kernelResolver._rules.length, jsResolver._rules.length, 'element rule count parity');
  assert.equal(kernelResolver._pseudoRules.length, jsResolver._pseudoRules.length, 'pseudo rule count parity');
  for (let i = 0; i < jsResolver._rules.length; i++) {
    const kernelAst = kernelResolver._rules[i].ast;
    const oracleAst = jsResolver._rules[i].ast;
    assert.deepEqual(kernelAst, oracleAst, `element rule ${i} AST mismatch`);
    assert.equal(
      JSON.stringify(kernelAst),
      JSON.stringify(oracleAst),
      `element rule ${i} AST bytes differ from the JS oracle`,
    );
    assert.equal(Object.isFrozen(kernelAst), true, 'injected-parser AST stays frozen');
    assert.equal(Object.isFrozen(kernelAst.selectors), true, 'injected-parser selector list stays frozen');
  }
  for (let i = 0; i < jsResolver._pseudoRules.length; i++) {
    const kernelAst = kernelResolver._pseudoRules[i].ast;
    const oracleAst = jsResolver._pseudoRules[i].ast;
    assert.deepEqual(kernelAst, oracleAst, `pseudo rule ${i} AST mismatch`);
    assert.equal(JSON.stringify(kernelAst), JSON.stringify(oracleAst), `pseudo rule ${i} AST bytes differ`);
  }
});

test('M477 StyleResolver kernel parser rule resolution matches the JS oracle', () => {
  const kernelParser = createSelectorParser({ exports: selectorWasm.exports, memory: selectorWasm.memory });
  const rules = [
    { selector: '.a > .b', declarations: { color: 'red', width: '10px' } },
    { selector: '.b:hover', declarations: { color: 'blue' } },
    { selector: 'div[data-x="1"]', declarations: { height: '20px' } },
    { selector: 'div::before', declarations: { content: '"x"' } },
  ];

  const build = () => {
    resetIds();
    const root = el('div', { className: 'a', id: 'root' });
    const child = el('span', { className: 'b' });
    const attr = el('div', { attributes: { 'data-x': '1' } });
    append(root, child);
    append(root, attr);
    return { root, child, attr };
  };

  const kernelTree = build();
  const jsTree = build();
  const kernelResolver = new StyleResolver({ selectorParser: kernelParser });
  kernelResolver.setRules(rules);
  const jsResolver = new StyleResolver();
  jsResolver.setRules(rules);
  const vp = { width: 800, height: 600 };
  const kernelStyles = kernelResolver.resolveTree(kernelTree.root, { viewport: vp });
  const jsStyles = jsResolver.resolveTree(jsTree.root, { viewport: vp });
  for (const [name, kernelNode, jsNode] of [
    ['root', kernelTree.root, jsTree.root],
    ['child', kernelTree.child, jsTree.child],
    ['attr', kernelTree.attr, jsTree.attr],
  ]) {
    const kernelRecord = kernelStyles.styles.get(kernelNode);
    const jsRecord = jsStyles.styles.get(jsNode);
    assert.ok(kernelRecord && jsRecord, `${name}: resolved record present`);
    assert.deepEqual(
      Array.from(kernelRecord.u32),
      Array.from(jsRecord.u32),
      `${name}: resolved v1 record matches the JS oracle`,
    );
  }
  assert.equal(
    readStyleU32(kernelStyles.styles.get(kernelTree.child), STYLE_U32.DISPLAY),
    readStyleU32(jsStyles.styles.get(jsTree.child), STYLE_U32.DISPLAY),
  );
});

test('M477 setSelectorParser re-parses installed rules and null restores the JS fallback', () => {
  const kernelParser = createSelectorParser({ exports: selectorWasm.exports, memory: selectorWasm.memory });
  const spy = makeSpyParser(kernelParser);
  const rules = [
    { selector: 'div > span', declarations: { color: 'red' } },
    { selector: '.a.b', declarations: { color: 'blue' } },
  ];

  const resolver = new StyleResolver();
  assert.equal(resolver.selectorParser, null, 'default resolver has no injected parser');
  resolver.setRules(rules);
  assert.equal(spy.calls.length, 0, 'JS fallback path never touches the kernel parser');
  assert.deepEqual(resolver._rules[0].ast, parseSelectorList('div > span'));
  assert.equal(JSON.stringify(resolver._rules[0].ast), JSON.stringify(parseSelectorList('div > span')));

  // Injecting after setRules re-parses the stored rule sources immediately.
  assert.equal(resolver.setSelectorParser(spy), resolver, 'setSelectorParser is chainable');
  assert.equal(resolver.selectorParser, spy);
  assert.deepEqual(spy.calls, ['div > span', '.a.b'], 'installed rules were re-parsed through the injected parser');
  assert.deepEqual(resolver._rules[0].ast, parseSelectorList('div > span'));
  assert.equal(JSON.stringify(resolver._rules[1].ast), JSON.stringify(parseSelectorList('.a.b')));

  // Clearing the parser returns to the JS oracle; later setRules calls do not
  // reach the previously injected parser.
  assert.equal(resolver.setSelectorParser(null), resolver);
  assert.equal(resolver.selectorParser, null);
  const before = spy.calls.length;
  resolver.setRules([{ selector: 'p + em', declarations: { color: 'green' } }]);
  assert.equal(spy.calls.length, before, 'cleared parser is not called again');
  assert.deepEqual(resolver._rules[0].ast, parseSelectorList('p + em'));

  // A JS facade parser (mode js) also works as an injected parser.
  const jsFacade = createSelectorParser();
  assert.equal(jsFacade.mode, 'js');
  const jsFacadeResolver = new StyleResolver({ selectorParser: jsFacade });
  jsFacadeResolver.setRules([{ selector: '.x > .y', declarations: { color: 'red' } }]);
  assert.deepEqual(jsFacadeResolver._rules[0].ast, parseSelectorList('.x > .y'));
});

test('M477 invalid selectorParser shapes fail closed and keep the previous parser', () => {
  for (const bad of [42, 'parser', true, {}, { parseSelectorList: 'nope' }, []]) {
    assert.throws(
      () => new StyleResolver({ selectorParser: bad }),
      (err) => err instanceof TypeError && /selectorParser must expose parseSelectorList/.test(err.message),
      `constructor rejects ${String(bad)}`,
    );
  }
  const resolver = new StyleResolver();
  const good = { parseSelectorList: (text) => parseSelectorList(text) };
  resolver.setSelectorParser(good);
  assert.throws(
    () => resolver.setSelectorParser({}),
    (err) => err instanceof TypeError,
  );
  assert.equal(resolver.selectorParser, good, 'failed setter leaves the previous parser installed');
});

test('M477 kernel parser parse errors surface as SelectorError with oracle parity', () => {
  const kernelParser = createSelectorParser({ exports: selectorWasm.exports, memory: selectorWasm.memory });
  const resolver = new StyleResolver({ selectorParser: kernelParser });
  let oracleError = null;
  try {
    parseSelectorList('div >');
  } catch (err) {
    oracleError = err;
  }
  assert.ok(oracleError instanceof SelectorError);
  assert.throws(
    () => resolver.setRules([{ selector: 'div >', declarations: { color: 'red' } }]),
    (err) => {
      assert.ok(err instanceof SelectorError, 'kernel parse error keeps SelectorError semantics');
      assert.equal(err.message, oracleError.message);
      assert.equal(err.position, oracleError.position);
      return true;
    },
  );
});

test('M477 resolveStyleCoreSelectorParser: kernel parser for selector-parse surfaces, null for JS fallback', () => {
  // Absent / non-object sources keep the JS fallback.
  assert.equal(resolveStyleCoreSelectorParser(undefined), null);
  assert.equal(resolveStyleCoreSelectorParser(null), null);
  assert.equal(resolveStyleCoreSelectorParser(42), null);
  assert.equal(resolveStyleCoreSelectorParser({}), null);

  // dist-v4 unified core: no selector-parse exports -> JS fallback.
  assert.equal(hasSelectorKernelExports(coreV4.exports), false);
  assert.equal(resolveStyleCoreSelectorParser({ exports: coreV4.exports, memory: coreV4.memory }), null);

  // Partial selector surface is treated as absent -> JS fallback.
  const partial = { ...selectorWasm.exports };
  delete partial.air_style_selector_error_message_len;
  assert.equal(resolveStyleCoreSelectorParser({ exports: partial, memory: selectorWasm.memory }), null);

  // Standalone selector-parse wasm (raw exports table and { exports, memory }).
  const fromRaw = resolveStyleCoreSelectorParser(selectorWasm.exports);
  assert.ok(fromRaw !== null);
  assert.equal(fromRaw.mode, 'kernel');
  assert.equal(fromRaw.abiVersion, 1);
  const fromHandle = resolveStyleCoreSelectorParser({ exports: selectorWasm.exports, memory: selectorWasm.memory });
  assert.equal(fromHandle.mode, 'kernel');
  assert.deepEqual(fromHandle.parseSelectorList('div#app.card > span, *[hidden] + p'), parseSelectorList('div#app.card > span, *[hidden] + p'));

  // Production default core dist-v5 advertises selector-parse.
  assert.equal(hasSelectorKernelExports(coreV5.exports), true);
  const fromV5 = resolveStyleCoreSelectorParser({ exports: coreV5.exports, memory: coreV5.memory });
  assert.ok(fromV5 !== null);
  assert.equal(fromV5.mode, 'kernel');
  assert.deepEqual(fromV5.parseSelectorList('ul > li.item:first-child'), parseSelectorList('ul > li.item:first-child'));

  // A complete selector surface with a wrong selector ABI fails closed.
  const badAbi = { ...selectorWasm.exports, air_style_selector_abi_version: () => 2 };
  assert.throws(
    () => resolveStyleCoreSelectorParser({ exports: badAbi, memory: selectorWasm.memory }),
    (err) => err instanceof StyleCoreAdapterError
      && err.code === STYLE_CORE_ADAPTER_ERROR.SELECTOR_ABI_VERSION_MISMATCH
      && err.abiVersion === 2,
  );
});
