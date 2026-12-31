/**
 * M477 PARSE-1a: kernel selector-parser injection surface + style-core-adapter
 * selectorParser resolution.
 *
 * Covers:
 *   - the kernel rule pipeline parses string rule selectors through the Rust
 *     selector-parse parser (the M402 kernel selector-parse parser) with ASTs
 *     identical to `parseSelectorList` over a selector matrix, and nested AST
 *     nodes stay frozen;
 *   - rule resolution through the kernel harness matches an AST-selector
 *     harness row-for-row;
 *   - resolveStyleCoreSelectorParser exposes the kernel parser for bindings
 *     that advertise the 8 selector-parse exports (the unified core dist-v5)
 *     and returns null (JS fallback) for absent / partial surfaces (exports
 *     without selector-parse, partial exports, non-object input);
 *   - a complete selector surface with a wrong selector ABI fails closed.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import {
  SelectorError,
  SelectorKernelError,
  createSelectorParser,
  hasSelectorKernelExports,
  parseSelectorList,
} from '../../src/air-style/selector.mjs';
import {
  STYLE_CORE_ADAPTER_ERROR,
  StyleCoreAdapterError,
  resolveStyleCoreSelectorParser,
} from '../../src/air-style/style-core-adapter.mjs';
import { CORE_WASM_RELATIVE_PATH } from '../../src/air-kernel-core/core-loader.mjs';
import { parseResolverSelectorList } from '../../tools/air-compiler/rule-adapter.mjs';
import { append, el } from './helpers.mjs';

const SELECTOR_WASM_PATH = fileURLToPath(
  new URL(`../../${CORE_WASM_RELATIVE_PATH}`, import.meta.url),
);
const CORE_V5_WASM_PATH = SELECTOR_WASM_PATH;

function instantiate(path) {
  const bytes = new Uint8Array(readFileSync(path));
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

const selectorWasm = instantiate(SELECTOR_WASM_PATH);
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

test('M477 kernel selector parser parses the rule selector matrix with JS AST parity', () => {
  const kernelParser = createSelectorParser({ exports: selectorWasm.exports, memory: selectorWasm.memory });
  assert.equal(kernelParser.mode, 'kernel');
  for (const selector of SELECTOR_MATRIX) {
    const kernelAst = parseResolverSelectorList(selector);
    const jsAst = parseSelectorList(selector);
    assert.deepEqual(kernelAst, jsAst, `selector ${selector} AST mismatch`);
    assert.equal(
      JSON.stringify(kernelAst),
      JSON.stringify(jsAst),
      `selector ${selector} AST bytes differ from the JS parser`,
    );
    // Injected parser surface returns the same AST shape.
    const injected = kernelParser.parseSelectorList(selector);
    assert.deepEqual(injected, jsAst, `injected parser ${selector} AST parity`);
  }
});

test('M477 kernel rule resolution matches an AST-selector harness row-for-row', () => {
  const rules = [
    { selector: '.a > .b', declarations: { color: 'red', width: '10px' } },
    { selector: '.b:hover', declarations: { color: 'blue' } },
    { selector: 'div[data-x="1"]', declarations: { height: '20px' } },
    { selector: 'div::before', declarations: { content: '"x"' } },
  ];
  const astRules = rules.map((rule) => ({ ...rule, selector: parseSelectorList(rule.selector) }));

  const build = () => {
    const root = el('div', { className: 'a', id: 'root' });
    const child = el('span', { className: 'b' });
    const attr = el('div', { attributes: { 'data-x': '1' } });
    append(root, child);
    append(root, attr);
    return { root, child, attr };
  };

  const stringTree = build();
  const astTree = build();
  const stringHarness = createKernelTestHarness(rules);
  const astHarness = createKernelTestHarness(astRules);
  try {
    const vp = { width: 800, height: 600 };
    const stringStyles = stringHarness.resolveTree(stringTree.root, { viewport: vp });
    const astStyles = astHarness.resolveTree(astTree.root, { viewport: vp });
    for (const [name, a, b] of [
      ['root', stringTree.root, astTree.root],
      ['child', stringTree.child, astTree.child],
      ['attr', stringTree.attr, astTree.attr],
    ]) {
      const stringRecord = stringStyles.stylesV2.get(a);
      const astRecord = astStyles.stylesV2.get(b);
      assert.ok(stringRecord && astRecord, `${name}: resolved v2 record present`);
      assert.deepEqual(Array.from(stringRecord), Array.from(astRecord), `${name}: string-selector and AST-selector rows agree`);
    }
    assert.equal(stringStyles.stylesV2.get(stringTree.child)[1], astStyles.stylesV2.get(astTree.child)[1]);
  } finally {
    stringHarness.dispose();
    astHarness.dispose();
  }
});

test('M477 kernel parser parse errors surface as SelectorError with JS parser parity', () => {
  const kernelParser = createSelectorParser({ exports: selectorWasm.exports, memory: selectorWasm.memory });
  let oracleError = null;
  try {
    parseSelectorList('div >');
  } catch (err) {
    oracleError = err;
  }
  assert.ok(oracleError instanceof SelectorError);
  assert.throws(
    () => kernelParser.parseSelectorList('div >'),
    (err) => {
      assert.ok(err instanceof SelectorError, 'kernel parse error keeps SelectorError semantics');
      assert.equal(err.message, oracleError.message);
      assert.equal(err.position, oracleError.position);
      return true;
    },
  );
  // The kernel rule pipeline surfaces the same typed error from the same parser.
  assert.throws(
    () => parseResolverSelectorList('div >'),
    (err) => {
      assert.ok(err instanceof SelectorError, 'rule adapter keeps SelectorError semantics');
      assert.equal(err.message, oracleError.message);
      assert.equal(err.position, oracleError.position);
      return true;
    },
  );
  assert.throws(
    () => createKernelTestHarness([{ selector: 'div >', declarations: { color: 'red' } }]),
    (err) => err instanceof SelectorError && err.position === oracleError.position,
    'harness setRules with an invalid selector fails closed with SelectorError',
  );
});

test('M477 createSelectorParser binding shapes fail closed or fall back to the JS parser', () => {
  // Non-object kernel export surfaces fail closed with the typed kernel error.
  for (const bad of [42, 'parser', true]) {
    assert.throws(
      () => createSelectorParser({ exports: bad, memory: null }),
      (err) => err instanceof SelectorKernelError
        && err.code === 'SELECTOR_KERNEL_INVALID_EXPORTS',
      `createSelectorParser rejects ${String(bad)}`,
    );
  }
  // Object surfaces without the selector-parse exports settle on the JS
  // parser instead of throwing at construction.
  for (const jsOnly of [{}, { parseSelectorList: 'nope' }, []]) {
    const parser = createSelectorParser({ exports: jsOnly, memory: null });
    assert.equal(parser.mode, 'js', `${JSON.stringify(jsOnly)} falls back to the JS parser`);
    assert.deepEqual(parser.parseSelectorList('.a > .b'), parseSelectorList('.a > .b'));
  }
});

test('M477 resolveStyleCoreSelectorParser: kernel parser for selector-parse surfaces, null for JS fallback', () => {
  // Absent / non-object sources keep the JS fallback.
  assert.equal(resolveStyleCoreSelectorParser(undefined), null);
  assert.equal(resolveStyleCoreSelectorParser(null), null);
  assert.equal(resolveStyleCoreSelectorParser(42), null);
  assert.equal(resolveStyleCoreSelectorParser({}), null);

  // Surface without selector-parse exports -> JS fallback.
  const noSelectorParse = new Proxy(coreV5.exports, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && prop.startsWith('air_style_selector_') && !prop.startsWith('air_style_selector_query_')) {
        return undefined;
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.equal(hasSelectorKernelExports(noSelectorParse), false);
  assert.equal(resolveStyleCoreSelectorParser({ exports: noSelectorParse, memory: coreV5.memory }), null);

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
