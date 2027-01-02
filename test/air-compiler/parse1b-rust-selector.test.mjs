/**
 * M487 PARSE-1b: offline bake selector parsing through the Rust selector-parse
 * kernel (dist unified core, selector ABI 1).
 *
 * Covers:
 *   - `parseResolverSelectorList` (rule-adapter.mjs) parses a representative
 *     selector corpus (type/class/id/attribute/child/descendant/comma/
 *     pseudo-class/:not()/:where()/:is()/:has()/:nth-*) through the kernel
 *     path and produces an AST deep-equal (and JSON byte-equal) to the prior
 *     JS oracle `parseSelectorList`;
 *   - invalid selectors fail with the kernel's typed `SelectorError`
 *     (message + UTF-16 position parity with the JS oracle);
 *   - kernel unavailability fails closed with typed errors (no silent JS
 *     fallback): `createSelectorParser` throws `SelectorKernelError`
 *     (`SELECTOR_KERNEL_INVALID_SOURCE` / `SELECTOR_KERNEL_MISSING_EXPORTS`)
 *     without a full kernel source, a JS-mode parser object cannot be injected
 *     into `rule-adapter` (`SelectorKernelUnavailableError`), and the default
 *     path never calls the JS oracle;
 *   - bake-rules (`bakeCssTextsToPrecompiledTable`) and rule-adapter
 *     (`adaptCompilerRulesToResolver`) both route the resolver string-parse
 *     path through the kernel, with the exact same resolver AST shape the
 *     previous JS parser produced;
 *   - the explicit `{ parser: 'js' }` option is oracle-parity-only.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  SELECTOR_KERNEL_FUNCTION_EXPORTS,
  SelectorError,
  SelectorKernelError,
  createSelectorParser,
  parseSelectorList,
} from '../../src/air-style/selector.mjs';
import {
  SelectorKernelUnavailableError,
  adaptCompilerRulesToResolver,
  clearSelectorKernelParser,
  loadSelectorKernelParser,
  parseResolverSelectorList,
  setSelectorKernelParser,
} from '../../tools/air-compiler/rule-adapter.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { compileSelector } from '../../tools/air-compiler/selector-compile.mjs';
import { CORE_WASM_RELATIVE_PATH } from '../../src/air-kernel-core/core-loader.mjs';

const CORE_V5_WASM_PATH = fileURLToPath(
  new URL(`../../${CORE_WASM_RELATIVE_PATH}`, import.meta.url),
);

function instantiateKernel(path) {
  const bytes = new Uint8Array(readFileSync(path));
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

// Representative corpus: every selector feature the resolver AST supports.
const SELECTOR_CORPUS = [
  // type / universal / class / id
  'div',
  '.card',
  '#app',
  '*',
  'div.card#app',
  '*.cls',
  // attribute selectors: presence, all six operators, flags, escapes
  '[disabled]',
  '[type="text"]',
  '[title="a b" i]',
  '[lang|="en"]',
  '[href^="https"]',
  '[href$=".pdf"]',
  '[title*="foo" s]',
  '[data-a=plain]',
  '[data-x="a\\:b"]',
  '[a][b=v][c~=w][d^=x][e$=y][f*=z][g=Q s]',
  'a[href^="http" i]',
  // combinators: child / descendant / next-sibling / subsequent-sibling
  'div > span',
  'section h1',
  'h1 + p',
  'h1 ~ p',
  'div > .a + #b ~ [data-x="y" i]',
  '.a>.b+.c~.d',
  // comma-separated lists
  'div, span, .tag',
  'div#app.card[data-x="1" i] > span, *[hidden] + p',
  '.a > .b, #c .d',
  // simple pseudo-classes
  '.btn:hover',
  '.menu:focus-within > button',
  'input:checked:not([disabled])',
  ':root',
  'div:first-child',
  'div:last-child',
  'div:empty',
  'div:disabled',
  'input[type=checkbox i]:checked',
  // :not() / :is() / :where()
  ':not(.a, #b)',
  'div:not(.a > .b)',
  ':not(*)',
  ':not(div.a, #b[href])',
  ':is(.a, #b)',
  'div:is(.a, #b)',
  ':where(#x .a div)',
  'div:where(.a, #b) span',
  ':is(div > .a, span)',
  // :has() relative selectors
  ':has(> img)',
  'div:has(> .a, #b span)',
  ':has(+ .b)',
  'div:has(.a, .b)',
  'a:has(.b)',
  ':has(~ .x)',
  // :nth-*() An+B and `of S`
  ':nth-child(2n+1)',
  ':nth-child(-n+3)',
  ':nth-child(2n+1 of .item, #x)',
  ':nth-last-child(1 of .item)',
  'li:nth-child(odd)',
  'li:nth-child(2n)',
  'p:nth-of-type(odd)',
  'p:nth-last-of-type(2n of .x)',
  // escapes, case folding, namespaces, pseudo-elements
  '  .a  ',
  'DIV.Foo#Bar[a=b]',
  '.\\31 23',
  '.\\:hover',
  '.-\\31 a',
  'svg|a',
  '*|div',
  '|p',
  '*|*',
  'div::before',
  'p:before, p:after',
  'button.card::before:hover',
  '::-webkit-scrollbar-thumb:hover',
];

// Invalid selectors: kernel must reject with the exact oracle message/position.
const INVALID_CORPUS = [
  '',
  '   ',
  '.a,',
  'a >',
  '.a > > .b',
  'a[href',
  'a[href="x]',
  ':not()',
  ':not(.a, )',
  'a:nth-child(foo)',
  'a:nth-child()',
  'a:nth-child',
  '> .a',
  'a..b',
  'a +',
  'a[b!=c]',
  ':unknown-pseudo',
  '*div',
  'a > , .b',
  ':lang(en)',
  ':dir(ltr)',
  '.a:link',
  '[svg|href]',
  ':has()',
  ':has(> )',
];

function assertKernelParserMode(parser, label) {
  assert.equal(parser.mode, 'kernel', `${label}: kernel parser mode`);
  assert.equal(parser.abiVersion, 1, `${label}: selector ABI 1`);
  assert.equal(parser.available, true, `${label}: kernel parser available`);
  assert.equal(parser.fallback, false, `${label}: kernel parser is not a fallback`);
}

test('PARSE-1b: default resolver selector parsing is the Rust selector-parse kernel (ABI 1)', () => {
  clearSelectorKernelParser();
  const parser = loadSelectorKernelParser();
  assertKernelParserMode(parser, 'dist unified core');
  // The cached parser is the same frozen kernel instance on repeat loads.
  assert.equal(loadSelectorKernelParser(), parser);
  // The unified core dist carries the selector-parse surface (raw exports
  // and { exports, memory } bindings); the standalone dist-selector artifact
  // is retired (ADR-033).
  const rawCore = instantiateKernel(CORE_V5_WASM_PATH);
  assertKernelParserMode(createSelectorParser(rawCore.exports), 'dist raw exports');
  assertKernelParserMode(
    createSelectorParser({ exports: rawCore.exports, memory: rawCore.memory }),
    'dist { exports, memory }',
  );
});

test('PARSE-1b: kernel path produces AST deep-equal to the prior JS parseSelectorList over the corpus', () => {
  clearSelectorKernelParser();
  for (const selectorText of SELECTOR_CORPUS) {
    const kernelAst = parseResolverSelectorList(selectorText);
    const oracleAst = parseSelectorList(selectorText);
    assert.deepEqual(kernelAst, oracleAst, `AST mismatch for ${JSON.stringify(selectorText)}`);
    assert.equal(
      JSON.stringify(kernelAst),
      JSON.stringify(oracleAst),
      `AST JSON bytes differ from the JS oracle for ${JSON.stringify(selectorText)}`,
    );
    // The explicit JS option stays oracle-parity-only and identical.
    assert.deepEqual(
      parseResolverSelectorList(selectorText, { parser: 'js' }),
      oracleAst,
      `explicit { parser: 'js' } mismatch for ${JSON.stringify(selectorText)}`,
    );
    // Resolver AST contract: kind-discriminated list with specificity/text.
    assert.equal(kernelAst.kind, 'list');
    assert.ok(Array.isArray(kernelAst.selectors) && kernelAst.selectors.length >= 1);
    assert.ok(Array.isArray(kernelAst.specificity) && kernelAst.specificity.length === 3);
    assert.equal(typeof kernelAst.text, 'string');
  }
});

test('PARSE-1b: kernel AST keeps the exact resolver node shape consumed by APR1 and rule-adapter', () => {
  const cases = [
    ['div.card > span', {
      kind: 'list',
      selectors: [{
        kind: 'complex',
        parts: [
          {
            kind: 'compound',
            simples: [
              { kind: 'type', name: 'DIV', specificity: [0, 0, 1] },
              { kind: 'class', name: 'card', specificity: [0, 1, 0] },
            ],
            pseudoElement: null,
            specificity: [0, 1, 1],
          },
          {
            kind: 'compound',
            simples: [{ kind: 'type', name: 'SPAN', specificity: [0, 0, 1] }],
            pseudoElement: null,
            specificity: [0, 0, 1],
          },
        ],
        combinators: ['>'],
        specificity: [0, 1, 2],
        pseudoElement: null,
      }],
      specificity: [0, 1, 2],
      text: 'div.card > span',
    }],
    ['a[href^="http" i]', {
      kind: 'list',
      selectors: [{
        kind: 'complex',
        parts: [{
          kind: 'compound',
          simples: [
            { kind: 'type', name: 'A', specificity: [0, 0, 1] },
            {
              kind: 'attr',
              name: 'href',
              op: '^=',
              value: 'http',
              caseInsensitive: true,
              specificity: [0, 1, 0],
            },
          ],
          pseudoElement: null,
          specificity: [0, 1, 1],
        }],
        combinators: [],
        specificity: [0, 1, 1],
        pseudoElement: null,
      }],
      specificity: [0, 1, 1],
      text: 'a[href^="http" i]',
    }],
  ];
  for (const [selectorText, expected] of cases) {
    assert.deepEqual(parseResolverSelectorList(selectorText), expected, `resolver AST shape for ${selectorText}`);
  }
  // Nested pseudo shapes (:is selectors, :has relatives, :nth-* of list).
  const isAst = parseResolverSelectorList(':is(.a, #b)');
  const isSimple = isAst.selectors[0].parts[0].simples[0];
  assert.equal(isSimple.kind, 'pseudo');
  assert.equal(isSimple.name, 'is');
  assert.equal(isSimple.selectors.length, 2);
  assert.equal(isSimple.selectors[1].parts[0].simples[0].name, 'b');
  const hasAst = parseResolverSelectorList('div:has(> .a, #b span)');
  const hasSimple = hasAst.selectors[0].parts[0].simples[1];
  assert.equal(hasSimple.name, 'has');
  assert.deepEqual(hasSimple.relatives.map((entry) => entry.anchor), ['>', ' ']);
  assert.equal(hasSimple.relatives[1].selector.combinators[0], ' ');
  const nthAst = parseResolverSelectorList(':nth-child(2n+1 of .item, #x)');
  const nthSimple = nthAst.selectors[0].parts[0].simples[0];
  assert.equal(nthSimple.name, 'nth-child');
  assert.equal(nthSimple.a, 2);
  assert.equal(nthSimple.b, 1);
  assert.equal(nthSimple.arg, '2n+1 of .item, #x');
  assert.equal(nthSimple.of.length, 2);
  assert.deepEqual(nthSimple.specificity, [1, 1, 0]);
});

test('PARSE-1b: invalid selectors fail with the typed kernel SelectorError (oracle message/position parity)', () => {
  clearSelectorKernelParser();
  for (const selectorText of INVALID_CORPUS) {
    let kernelError = null;
    let oracleError = null;
    try {
      parseResolverSelectorList(selectorText);
    } catch (err) {
      kernelError = err;
    }
    try {
      parseSelectorList(selectorText);
    } catch (err) {
      oracleError = err;
    }
    assert.ok(kernelError, `kernel accepted invalid selector ${JSON.stringify(selectorText)}`);
    assert.ok(oracleError, `oracle rejected selector the kernel should reject: ${JSON.stringify(selectorText)}`);
    assert.ok(
      kernelError instanceof SelectorError,
      `expected typed SelectorError for ${JSON.stringify(selectorText)}, got ${kernelError.name}`,
    );
    assert.equal(kernelError.name, 'SelectorError');
    assert.equal(
      kernelError.message,
      oracleError.message,
      `message mismatch for ${JSON.stringify(selectorText)}`,
    );
    assert.equal(
      kernelError.position,
      oracleError.position,
      `position mismatch for ${JSON.stringify(selectorText)}`,
    );
    assert.equal(kernelError.selector, selectorText, 'SelectorError carries the parsed input text');
    assert.equal(
      kernelError instanceof SelectorKernelUnavailableError,
      false,
      'a selector syntax error is not a kernel-availability failure',
    );
  }
});

test('PARSE-1b: kernel unavailable or non-kernel parser fails closed with the typed error', () => {
  // createSelectorParser is kernel-only: no source fails with INVALID_SOURCE
  // and non-kernel parsers are rejected, never accepted as a silent fallback.
  assert.throws(
    () => createSelectorParser(),
    (err) => err instanceof SelectorKernelError
      && err.name === 'SelectorKernelError'
      && err.code === 'SELECTOR_KERNEL_INVALID_SOURCE',
  );
  const jsParser = { mode: 'js', parseSelectorList };
  assert.equal(jsParser.mode, 'js');
  assert.throws(
    () => setSelectorKernelParser(jsParser),
    (err) => err instanceof SelectorKernelUnavailableError
      && err.name === 'SelectorKernelUnavailableError'
      && err.code === 'SELECTOR_KERNEL_UNAVAILABLE'
      && /kernel-mode selector parser/.test(err.message),
  );
  assert.throws(
    () => parseResolverSelectorList('.a', { parser: jsParser }),
    (err) => err instanceof SelectorKernelUnavailableError && err.code === 'SELECTOR_KERNEL_UNAVAILABLE',
  );
  assert.throws(
    () => parseResolverSelectorList('.a', { parser: 'js ' }),
    (err) => err instanceof SelectorKernelUnavailableError && err.code === 'SELECTOR_KERNEL_UNAVAILABLE',
  );
  assert.throws(
    () => parseResolverSelectorList('.a', { parser: null }),
    (err) => err instanceof SelectorKernelUnavailableError && err.code === 'SELECTOR_KERNEL_UNAVAILABLE',
  );
  assert.throws(
    () => parseResolverSelectorList('.a', 'js'),
    (err) => err instanceof SelectorKernelUnavailableError && err.code === 'SELECTOR_KERNEL_INVALID_OPTIONS',
  );
  // A partial export surface (missing the 8 air_style_selector_* functions)
  // is rejected fail-closed by createSelectorParser itself, so it can never be
  // installed as the kernel parser. The unified core links the selector-parse
  // feature, so the partial surface is modelled by stripping those exports.
  const coreBinding = instantiateKernel(CORE_V5_WASM_PATH);
  const partialExports = { ...coreBinding.exports };
  for (const name of SELECTOR_KERNEL_FUNCTION_EXPORTS) delete partialExports[name];
  const partialStyleKernel = { exports: partialExports, memory: coreBinding.memory };
  assert.throws(
    () => createSelectorParser(partialStyleKernel),
    (err) => err instanceof SelectorKernelError && err.code === 'SELECTOR_KERNEL_MISSING_EXPORTS',
  );
  assert.throws(
    () => setSelectorKernelParser({ mode: 'kernel' }),
    (err) => err instanceof SelectorKernelUnavailableError && err.code === 'SELECTOR_KERNEL_UNAVAILABLE',
  );
  // Kernel-internal failures (non-SelectorError, non-SelectorKernelError) are
  // rethrown as-is; kernel ABI violations become the typed unavailable error.
  const brokenParser = {
    mode: 'kernel',
    parseSelectorList() {
      throw new SelectorKernelError('selector kernel: synthetic ABI violation', 'SELECTOR_KERNEL_ABI_VIOLATION');
    },
  };
  setSelectorKernelParser(brokenParser);
  assert.throws(
    () => parseResolverSelectorList('.a'),
    (err) => err instanceof SelectorKernelUnavailableError && err.code === 'SELECTOR_KERNEL_ABI_VIOLATION',
  );
  clearSelectorKernelParser();
  // Restore the real kernel for subsequent tests.
  assertKernelParserMode(loadSelectorKernelParser(), 'restored kernel');
});

test('PARSE-1b: rule-adapter routes resolver string parsing through the kernel and keeps AST parity', () => {
  clearSelectorKernelParser();
  const selectors = [
    'div::before',
    'p:before, p:after',
    'a:not(.a > .b)',
    'li:nth-child(2n+1 of .item)',
    'button.card::before:hover',
  ];
  const rules = selectors.map((selectorKey, index) => ({
    selectorKey,
    selectorAst: null,
    specificity: [0, 0, 0],
    media: null,
    supports: null,
    container: null,
    order: index,
    declarations: [{ prop: 'color', raw: 'red', important: false, kind: 'enum', normalized: 'red' }],
  }));
  const adapted = adaptCompilerRulesToResolver(rules);
  assert.equal(adapted.skipped.length, 0);
  assert.equal(adapted.rules.length, selectors.length);
  assert.equal(adapted.stats.mappedSelectorAstCount, 0);
  assert.equal(adapted.stats.fallbackSelectorParseCount, selectors.length);
  for (let i = 0; i < selectors.length; i += 1) {
    const oracleAst = parseSelectorList(selectors[i]);
    assert.deepEqual(adapted.rules[i].selector, oracleAst, `adapter resolver AST mismatch for ${selectors[i]}`);
    assert.deepEqual(adapted.rules[i].specificity, oracleAst.specificity);
  }
  // Invalid selector text yields the structured invalid-selector diagnostic
  // with the kernel's oracle-parity message (not a thrown error).
  const bad = adaptCompilerRulesToResolver([{
    selectorKey: 'a >',
    selectorAst: null,
    order: 0,
    declarations: [],
  }]);
  assert.equal(bad.rules.length, 0);
  assert.equal(bad.skipped.length, 1);
  assert.equal(bad.skipped[0].reason, "invalid-selector Dangling combinator '>'");
});

test('PARSE-1b: bake-rules compiles resolver selectors through the kernel path', () => {
  clearSelectorKernelParser();
  const css = [
    '.card > .title:hover { color: red; }',
    'div::before { content: "x"; color: blue; }',
    'p:before, p:after { color: green; }',
    'a:not(.a > .b) { color: teal; }',
    'li:nth-child(2n+1 of .item) { color: black; }',
    ':lang(en) { color: pink; }',
    '[svg|href] { color: gray; }',
  ];
  const baked = bakeCssTextsToPrecompiledTable(css);
  // 5 rules survive; the two runtime-inexpressible branches are dropped with
  // counted diagnostics (per-branch + rule-level skip).
  assert.equal(baked.ruleCount, 5);
  assert.equal(baked.skippedCount, baked.diagnostics.length);
  assert.equal(baked.diagnostics.length, 4);
  const reasons = baked.diagnostics.map((d) => d.reason);
  assert.ok(reasons.includes('unsupported-pseudo-class :lang()'));
  assert.ok(reasons.includes('unsupported-attribute-namespace [svg|href]'));
  // The kernel-parsed branches (compiler-rejected: pseudo-elements and
  // :not() with combinators) equal the JS oracle ASTs the prior path produced.
  const byKey = new Map(baked.table.rules.map((rule) => [rule.selectorKey, rule.selector]));
  for (const selectorKey of [
    'div::before',
    'p:before, p:after',
    'a:not(.a > .b)',
  ]) {
    assert.deepEqual(
      byKey.get(selectorKey),
      parseSelectorList(selectorKey),
      `bake kernel-path selector AST mismatch for ${selectorKey}`,
    );
  }
  // Compiler-accepted branches keep the compiler AST mapping (documented
  // canonical An+B `arg` spelling) rather than the kernel string path.
  const nth = byKey.get('li:nth-child(2n+1 of .item)');
  assert.equal(nth.selectors[0].parts[0].simples[1].arg, 'odd of .item');
  assert.equal(nth.selectors[0].parts[0].simples[1].a, 2);
  assert.equal(nth.selectors[0].parts[0].simples[1].b, 1);
  // Byte-determinism across repeated bakes through the kernel.
  const again = bakeCssTextsToPrecompiledTable(css);
  assert.deepEqual(Array.from(again.bytes), Array.from(baked.bytes));
});

test('PARSE-1b: compiler AST frontend is unchanged and still feeds rule-adapter mapping', () => {
  // selector-compile's strict compiler AST (namespaces, :lang/:dir, pseudo
  // rejection) stays the first-pass compiler; rule-adapter maps it directly
  // without touching the kernel string path.
  const compiled = compileSelector('div.card[data-x="1"]:hover > .child');
  const adapted = adaptCompilerRulesToResolver([{
    selectorKey: compiled.key,
    selectorAst: compiled.ast,
    specificity: compiled.specificity,
    order: 0,
    declarations: [{ prop: 'color', raw: 'red', important: false }],
  }]);
  assert.equal(adapted.rules.length, 1);
  assert.equal(adapted.stats.mappedSelectorAstCount, 1);
  assert.equal(adapted.stats.fallbackSelectorParseCount, 0);
  assert.deepEqual(adapted.rules[0].selector, parseSelectorList('div.card[data-x="1"]:hover > .child'));
});
