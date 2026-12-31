/**
 * M499 (S5 style core selector-parse fail-closed): the style core adapter
 * parses selectors through the fail-closed selector-parse kernel only.
 *
 * Covers:
 *   - the committed dist-v5 unified core (`crates/audit-core/dist-v5/audit_core.wasm`)
 *     created through the public `createStyleCoreAdapter` factory: the adapter
 *     detects the selector-parse surface, and `parseSelector` /
 *     `parseSelectorList` return kernel-backed ASTs (CSP1 program present)
 *     matching the `selector.mjs` pure `parseSelectorList` oracle across a
 *     40-selector corpus (specificity, pseudo-elements, attributes, `:nth-*`,
 *     combinators);
 *   - invalid selector text throws the typed `SelectorError` from the kernel
 *     (message + UTF-16 position parity, kernel status attached), never a
 *     JS-parsed AST;
 *   - a full selector surface whose kernel parse fails still throws instead of
 *     falling back to the JS oracle;
 *   - a synthetic ABI-5 binding without (or with a partial) selector-parse
 *     surface still builds for non-selector features, reports
 *     `selectorParseAvailable: false` and throws the typed
 *     `StyleCoreAdapterError` (`SELECTOR_KERNEL_UNAVAILABLE`) on
 *     `parseSelector` / `parseSelectorList` instead of returning JS-parsed ASTs;
 *   - the adapter error-key table keeps its existing keys and adds
 *     `SELECTOR_KERNEL_UNAVAILABLE`; all named exports stay present.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  SELECTOR_KERNEL_ABI_VERSION,
  SELECTOR_KERNEL_DIALECT,
  SelectorError,
  decodeSelectorKernelProgram,
  parseSelectorList,
} from '../../src/air-style/selector.mjs';
import * as styleCoreAdapterModule from '../../src/air-style/style-core-adapter.mjs';
import {
  STYLE_CORE_ADAPTER_ERROR,
  STYLE_CORE_KNOWN_CAPABILITIES_V5,
  STYLE_CORE_SELECTOR_FUNCTION_EXPORTS,
  StyleCoreAdapterError,
  createStyleCoreAdapter,
  getStyleCoreAdapterReport,
  isStyleCoreAdapter,
  resolveStyleCoreAdapter,
  resolveStyleCoreSelectorParser,
} from '../../src/air-style/style-core-adapter.mjs';

const V5_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
);
const V5_MODULE = new WebAssembly.Module(new Uint8Array(readFileSync(V5_WASM_PATH)));

function instantiateV5() {
  const instance = new WebAssembly.Instance(V5_MODULE, {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

function expectAdapterError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(
      err instanceof StyleCoreAdapterError,
      `expected StyleCoreAdapterError, got ${err && err.name}: ${err && err.message}`,
    );
    assert.equal(err.name, 'StyleCoreAdapterError');
    assert.equal(err.code, code, `error code ${err.code} != ${code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `extra check failed for ${code}: ${err.message}`);
    return true;
  });
}

function oracleStyleError(selector) {
  try {
    parseSelectorList(selector);
    return null;
  } catch (err) {
    if (!(err instanceof SelectorError)) throw err;
    return err;
  }
}

function selectorExportsWithout(exportsObj, drop) {
  const out = {};
  for (const key of Object.keys(exportsObj)) {
    if (key.startsWith('air_style_selector_') && drop(key)) continue;
    out[key] = exportsObj[key];
  }
  return out;
}

// 40 selectors covering specificity, pseudo-elements, attributes, :nth-* and
// combinators. Every entry must parse identically through the kernel and the
// pure JS oracle.
const KERNEL_CORPUS = Object.freeze([
  // types, universal, ids, classes, specificity
  'div',
  '*',
  'DIV',
  '*.cls',
  '#Main',
  '.Card.active',
  'div#app.card[data-x="1" i] > span, *[hidden] + p',
  '.menu-btn, .menu-btn.battle-cta[data-action="play"]',
  // combinators
  'div > span + em ~ b',
  'section h1',
  'section > h1',
  'h1 + p',
  'h1 ~ p',
  'div, span, .tag',
  'div , span',
  '  div  >  span  ',
  'div\n>\tspan',
  // attributes (all operators, flags, escapes)
  '[a][b=v][c~=w][d^=x][e$=y][f*=z][g=Q s]',
  '[type]',
  '[type=text i]',
  '[data-tags~=beta]',
  '[data-id^=item]',
  '[data-id$=42]',
  '[data-id*=m-4]',
  '[aria-label*="dialog" i]',
  '[data-x="a\\:b"]',
  '[data-x=foo\\ bar]',
  'a[href^="http"][target="_blank"]',
  // pseudo-classes and functional pseudos
  '.btn:hover',
  '.btn:focus-visible',
  '.menu:focus-within > button',
  'input:checked:not([disabled])',
  ':root',
  'div:first-child',
  'div:last-of-type',
  'div:empty',
  // pseudo-elements (double-colon, legacy, argument, state follow)
  'div::before',
  'div:before',
  'div::first-line',
  'div:hover::before',
  'button.card::before:hover',
  'input[type="range"]::-webkit-slider-thumb',
  '*, *::before, *::after',
  'p:before, p:after, div::placeholder, span::part(label)',
  '::part(foo bar)',
  // structural pseudos with An+B / of S
  ':nth-child(2n+1)',
  ':nth-child(odd)',
  ':nth-child(even)',
  ':nth-child(-n+3)',
  ':nth-child(3n - 1)',
  ':nth-child(2n+1 of .item, #x)',
  ':nth-last-child(1 of .item)',
  ':nth-of-type(1 of .item)',
  ':nth-last-of-type(2n)',
  // specificity-bearing logical pseudos and :has()
  ':is(.a, #b)',
  ':is(div, #x .a)',
  ':where(#x .a div)',
  'div:where(.a, #b) span',
  ':not(:where(#x, .y))',
  ':not(.a, #b)',
  'div:not(.a > .b)',
  ':has(> img)',
  'div:has(> .a, #b span)',
  ':has(+ .b)',
  ':has(~ .b .c)',
  // namespaces, escapes, unicode
  '*|div.x',
  'ns|.x',
  '|*',
  '.\\31 23',
  '.a\\:b',
  '.é',
]);

const INVALID_CORPUS = Object.freeze([
  '',
  '   ',
  'div >',
  '> div',
  'div,,p',
  ',div',
  'div,',
  '..a',
  '#',
  '[a=',
  '[a="b]',
  ':not(',
  ':not()',
  ':nth-child(abc)',
  ':nth-child(1 of)',
  '::',
  'div::before.foo',
  'div::before:not(.a)',
  'div::after::before',
  'button::before .x',
  ':unknown',
  ':has()',
  ':is()',
  'div::part()',
  'ns|',
  '\\',
]);

// ---------------------------------------------------------------------------
// Real dist-v5 core: kernel-backed AST parity with the pure JS oracle
// ---------------------------------------------------------------------------

test('M499 real dist-v5 adapter: parseSelector / parseSelectorList are kernel-backed and match parseSelectorList', () => {
  assert.ok(KERNEL_CORPUS.length >= 30, `corpus must cover >= 30 selectors (got ${KERNEL_CORPUS.length})`);
  const v5 = instantiateV5();
  const adapter = createStyleCoreAdapter({ exports: v5.exports, memory: v5.memory });
  try {
    assert.equal(isStyleCoreAdapter(adapter), true);
    assert.equal(adapter.mode, 'unified-core');
    assert.equal(adapter.coreAbiVersion, 5);
    assert.equal(adapter.capabilities, STYLE_CORE_KNOWN_CAPABILITIES_V5);
    assert.equal(adapter.selectorParseAvailable, true);
    assert.ok(adapter.selectorParser !== null);
    assert.equal(adapter.selectorParser.mode, 'kernel');
    assert.equal(adapter.selectorParser.abiVersion, SELECTOR_KERNEL_ABI_VERSION);
    assert.equal(adapter.report().selectorParseAvailable, true);

    for (const selector of KERNEL_CORPUS) {
      const oracleAst = parseSelectorList(selector);
      const kernelAst = adapter.parseSelectorList(selector);
      assert.deepEqual(kernelAst, oracleAst, `parseSelectorList AST mismatch for ${JSON.stringify(selector)}`);
      assert.deepEqual(kernelAst.specificity, oracleAst.specificity, `specificity mismatch for ${JSON.stringify(selector)}`);

      const result = adapter.parseSelector(selector);
      assert.equal(result.ok, true, `parseSelector ok for ${JSON.stringify(selector)}`);
      assert.equal(result.status, 0, `parseSelector status for ${JSON.stringify(selector)}`);
      assert.equal(result.dialect, 'style', `parseSelector dialect for ${JSON.stringify(selector)}`);
      assert.deepEqual(result.ast, oracleAst, `parseSelector AST mismatch for ${JSON.stringify(selector)}`);
      assert.deepEqual(result.ast.specificity, oracleAst.specificity, `parseSelector specificity for ${JSON.stringify(selector)}`);
      assert.ok(
        result.program instanceof Uint8Array,
        `parseSelector must return a kernel CSP1 program (no JS fallback) for ${JSON.stringify(selector)}`,
      );
      assert.ok(result.program.length > 20, `program bytes for ${JSON.stringify(selector)}`);
      assert.equal(
        String.fromCharCode(result.program[0], result.program[1], result.program[2], result.program[3]),
        'CSP1',
        `program magic for ${JSON.stringify(selector)}`,
      );
      const decoded = decodeSelectorKernelProgram(result.program);
      assert.equal(decoded.dialect, 'style');
      assert.deepEqual(decoded.ast, oracleAst, `decoded program AST for ${JSON.stringify(selector)}`);
    }
  } finally {
    assert.equal(adapter.dispose(), true);
  }
});

test('M499 real dist-v5 adapter: invalid selector text throws typed SelectorError from the kernel, never a JS AST', () => {
  const v5 = instantiateV5();
  const adapter = createStyleCoreAdapter({ exports: v5.exports, memory: v5.memory });
  try {
    for (const selector of INVALID_CORPUS) {
      const oracle = oracleStyleError(selector);
      assert.ok(oracle, `oracle must reject ${JSON.stringify(selector)}`);
      for (const call of [
        ['parseSelectorList', () => adapter.parseSelectorList(selector)],
        ['parseSelector', () => adapter.parseSelector(selector)],
      ]) {
        const [label, fn] = call;
        assert.throws(fn, (err) => {
          assert.equal(
            err instanceof StyleCoreAdapterError,
            false,
            `${label} must not convert a selector syntax error into an adapter error (${JSON.stringify(selector)})`,
          );
          assert.ok(err instanceof SelectorError, `${label} must throw SelectorError for ${JSON.stringify(selector)}`);
          assert.equal(err.name, 'SelectorError');
          assert.equal(err.message, oracle.message, `${label} message for ${JSON.stringify(selector)}`);
          assert.equal(err.position, oracle.position, `${label} position for ${JSON.stringify(selector)}`);
          assert.equal(err.selector, selector, `${label} selector text for ${JSON.stringify(selector)}`);
          assert.ok(
            err.kernelStatus >= 1 && err.kernelStatus <= 9,
            `${label} must carry the kernel status (got ${err.kernelStatus}) for ${JSON.stringify(selector)}`,
          );
          assert.equal(err.kernelCode, err.kernelStatus);
          return true;
        });
      }
    }
    assert.throws(() => adapter.parseSelectorList(42), (err) => {
      assert.ok(err instanceof SelectorError);
      assert.equal(err.message, 'Selector text must be a string');
      return true;
    });
  } finally {
    assert.equal(adapter.dispose(), true);
  }
});

test('M499 kernel-only: a full selector surface whose kernel parse fails throws instead of using the JS oracle', () => {
  const v5 = instantiateV5();
  const failingKernel = {
    ...v5.exports,
    air_style_selector_parse: () => 1,
    air_style_selector_error_code: () => 1,
    air_style_selector_error_position: () => 0xffffffff,
    air_style_selector_error_message_ptr: () => 0,
    air_style_selector_error_message_len: () => 0,
  };
  const adapter = createStyleCoreAdapter({ exports: failingKernel, memory: v5.memory });
  try {
    assert.equal(adapter.selectorParseAvailable, true);
    assert.equal(adapter.selectorParser.mode, 'kernel');
    for (const call of [
      () => adapter.parseSelector('div > span'),
      () => adapter.parseSelectorList('div > span'),
    ]) {
      assert.throws(call, (err) => {
        assert.ok(err instanceof SelectorError, `expected kernel SelectorError, got ${err && err.name}`);
        assert.equal(err instanceof StyleCoreAdapterError, false);
        assert.equal(err.kernelStatus, 1);
        assert.equal(err.kernelCode, 1);
        assert.equal(err.selector, 'div > span');
        return true;
      });
    }
  } finally {
    assert.equal(adapter.dispose(), true);
  }
});

// ---------------------------------------------------------------------------
// Synthetic ABI-5 binding without a selector-parse surface: fail closed
// ---------------------------------------------------------------------------

test('M499 synthetic ABI-5 binding without selector-parse exports throws typed SELECTOR_KERNEL_UNAVAILABLE', () => {
  const v5 = instantiateV5();
  const syntheticExports = selectorExportsWithout(v5.exports, () => true);
  assert.equal(
    Object.keys(syntheticExports).some((name) => name.startsWith('air_style_selector_')),
    false,
    'synthetic binding must carry no selector exports',
  );
  const adapter = createStyleCoreAdapter({ exports: syntheticExports, memory: v5.memory });
  try {
    // The adapter still builds for its non-selector features.
    assert.equal(adapter.mode, 'unified-core');
    assert.equal(adapter.coreAbiVersion, 5);
    assert.equal(adapter.capabilities, STYLE_CORE_KNOWN_CAPABILITIES_V5);
    assert.equal(adapter.selectorParseAvailable, false);
    assert.equal(adapter.selectorParser, null);
    assert.equal(adapter.report().selectorParseAvailable, false);
    const session = adapter.createSession();
    assert.ok(session.handle !== 0, 'non-selector session feature still works');
    assert.equal(session.dispose(), true);

    // Selector parsing fails closed with the typed adapter error, never a
    // JS-parsed AST.
    expectAdapterError(
      () => adapter.parseSelector('div > span'),
      STYLE_CORE_ADAPTER_ERROR.SELECTOR_KERNEL_UNAVAILABLE,
      (err) => err.operation === 'parseSelector'
        && err.dialect === SELECTOR_KERNEL_DIALECT.STYLE
        && Array.isArray(err.missing)
        && err.missing.length === STYLE_CORE_SELECTOR_FUNCTION_EXPORTS.length
        && STYLE_CORE_SELECTOR_FUNCTION_EXPORTS.every((name) => err.missing.includes(name)),
    );
    expectAdapterError(
      () => adapter.parseSelectorList('div > span'),
      STYLE_CORE_ADAPTER_ERROR.SELECTOR_KERNEL_UNAVAILABLE,
      (err) => err.operation === 'parseSelector' && err.missing.length === 8,
    );
    expectAdapterError(
      () => adapter.parseSelector('div', SELECTOR_KERNEL_DIALECT.QUERY),
      STYLE_CORE_ADAPTER_ERROR.SELECTOR_DIALECT_UNSUPPORTED,
      (err) => err.operation === 'parseSelector' && err.dialect === SELECTOR_KERNEL_DIALECT.QUERY,
    );
    expectAdapterError(
      () => adapter.parseSelector('div', 7),
      STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      (err) => err.operation === 'parseSelector' && err.dialect === 7,
    );

    // The shared resolver helper also reports no kernel parser for this binding.
    assert.equal(resolveStyleCoreSelectorParser({ exports: syntheticExports, memory: v5.memory }), null);
  } finally {
    assert.equal(adapter.dispose(), true);
  }
});

test('M499 synthetic ABI-5 binding with a partial selector surface (7 of 8) also fails closed', () => {
  const v5 = instantiateV5();
  const partialExports = selectorExportsWithout(
    v5.exports,
    (name) => name === 'air_style_selector_program_len',
  );
  const adapter = createStyleCoreAdapter({ exports: partialExports, memory: v5.memory });
  try {
    assert.equal(adapter.mode, 'unified-core');
    assert.equal(adapter.selectorParseAvailable, false);
    assert.equal(adapter.selectorParser, null);
    expectAdapterError(
      () => adapter.parseSelector('div'),
      STYLE_CORE_ADAPTER_ERROR.SELECTOR_KERNEL_UNAVAILABLE,
      (err) => err.operation === 'parseSelector'
        && Array.isArray(err.missing)
        && err.missing.length === 1
        && err.missing[0] === 'air_style_selector_program_len',
    );
    expectAdapterError(
      () => adapter.parseSelectorList('div'),
      STYLE_CORE_ADAPTER_ERROR.SELECTOR_KERNEL_UNAVAILABLE,
    );
  } finally {
    assert.equal(adapter.dispose(), true);
  }
});

// ---------------------------------------------------------------------------
// Error-key table and public export surface
// ---------------------------------------------------------------------------

test('M499 adapter error keys keep every existing key and add SELECTOR_KERNEL_UNAVAILABLE', () => {
  assert.equal(
    STYLE_CORE_ADAPTER_ERROR.SELECTOR_KERNEL_UNAVAILABLE,
    'STYLE_CORE_ADAPTER_SELECTOR_KERNEL_UNAVAILABLE',
  );
  const existingKeys = {
    INVALID_OPTIONS: 'STYLE_CORE_ADAPTER_INVALID_OPTIONS',
    INVALID_SOURCE: 'STYLE_CORE_ADAPTER_INVALID_SOURCE',
    INVALID_EXPORTS: 'STYLE_CORE_ADAPTER_INVALID_EXPORTS',
    MISSING_EXPORTS: 'STYLE_CORE_ADAPTER_MISSING_EXPORTS',
    INJECTION_CONFLICT: 'STYLE_CORE_ADAPTER_INJECTION_CONFLICT',
    MEMORY_INVALID: 'STYLE_CORE_ADAPTER_MEMORY_INVALID',
    MEMORY_MISMATCH: 'STYLE_CORE_ADAPTER_MEMORY_MISMATCH',
    ABI_PROBE_FAILED: 'STYLE_CORE_ADAPTER_ABI_PROBE_FAILED',
    ABI_VERSION_MISMATCH: 'STYLE_CORE_ADAPTER_ABI_VERSION_MISMATCH',
    CORE_PROBES_MISSING: 'STYLE_CORE_ADAPTER_CORE_PROBES_MISSING',
    CORE_PROBE_FAILED: 'STYLE_CORE_ADAPTER_CORE_PROBE_FAILED',
    CORE_ABI_VERSION_MISMATCH: 'STYLE_CORE_ADAPTER_CORE_ABI_VERSION_MISMATCH',
    CAPABILITIES_INVALID: 'STYLE_CORE_ADAPTER_CAPABILITIES_INVALID',
    CAPABILITY_UNSUPPORTED: 'STYLE_CORE_ADAPTER_CAPABILITY_UNSUPPORTED',
    INVALID_BYTES: 'STYLE_CORE_ADAPTER_INVALID_BYTES',
    EXPORT_CALL_FAILED: 'STYLE_CORE_ADAPTER_EXPORT_CALL_FAILED',
    ABI_VIOLATION: 'STYLE_CORE_ADAPTER_ABI_VIOLATION',
    APR1_REJECTED: 'STYLE_CORE_ADAPTER_APR1_REJECTED',
    TREE_REJECTED: 'STYLE_CORE_ADAPTER_TREE_REJECTED',
    BAD_HANDLE: 'STYLE_CORE_ADAPTER_BAD_HANDLE',
    OUT_OF_BOUNDS: 'STYLE_CORE_ADAPTER_OUT_OF_BOUNDS',
    RULES_NOT_SET: 'STYLE_CORE_ADAPTER_RULES_NOT_SET',
    TREE_NOT_SET: 'STYLE_CORE_ADAPTER_TREE_NOT_SET',
    RESOLVE_FAILED: 'STYLE_CORE_ADAPTER_RESOLVE_FAILED',
    SESSION_ALLOC_FAILED: 'STYLE_CORE_ADAPTER_SESSION_ALLOC_FAILED',
    NODE_NON_REPRESENTABLE: 'STYLE_CORE_ADAPTER_NODE_NON_REPRESENTABLE',
    NODE_UNSUPPORTED: 'STYLE_CORE_ADAPTER_NODE_UNSUPPORTED',
    NODE_ERROR: 'STYLE_CORE_ADAPTER_NODE_ERROR',
    NOT_RESOLVED: 'STYLE_CORE_ADAPTER_NOT_RESOLVED',
    DISPOSED: 'STYLE_CORE_ADAPTER_DISPOSED',
    LIVE_SESSIONS: 'STYLE_CORE_ADAPTER_LIVE_SESSIONS',
    SELECTOR_ABI_VERSION_MISMATCH: 'STYLE_CORE_ADAPTER_SELECTOR_ABI_VERSION_MISMATCH',
    SELECTOR_PROBE_FAILED: 'STYLE_CORE_ADAPTER_SELECTOR_PROBE_FAILED',
    SELECTOR_DIALECT_UNSUPPORTED: 'STYLE_CORE_ADAPTER_SELECTOR_DIALECT_UNSUPPORTED',
  };
  for (const [key, value] of Object.entries(existingKeys)) {
    assert.equal(STYLE_CORE_ADAPTER_ERROR[key], value, `error key ${key} changed`);
  }
  assert.ok(Object.isFrozen(STYLE_CORE_ADAPTER_ERROR));
});

test('M499 adapter keeps every existing named export', () => {
  const expected = {
    STYLE_CORE_ADAPTER_NAME: 'string',
    STYLE_CORE_NAMESPACE: 'string',
    STYLE_CORE_DEFAULT_RESOLVER: 'string',
    STYLE_CORE_ABI_VERSION: 'number',
    STYLE_CORE_ABI_VERSION_V4: 'number',
    STYLE_CORE_ABI_VERSION_V5: 'number',
    STYLE_CORE_SUPPORTED_ABI_VERSIONS: 'object',
    STYLE_KERNEL_ABI_VERSION: 'number',
    STYLE_CORE_RECORD_WORDS: 'number',
    STYLE_CORE_SIDE_TABLE_COUNT: 'number',
    STYLE_CORE_SIDE_TABLE_KINDS: 'object',
    STYLE_CORE_CAPABILITY: 'object',
    STYLE_CORE_KNOWN_CAPABILITIES: 'number',
    STYLE_CORE_KNOWN_CAPABILITIES_V4: 'number',
    STYLE_CORE_KNOWN_CAPABILITIES_V5: 'number',
    STYLE_CORE_FUNCTION_EXPORTS: 'object',
    STYLE_CORE_REQUIRED_EXPORTS: 'object',
    STYLE_CORE_SELECTOR_FUNCTION_EXPORTS: 'object',
    STYLE_CORE_SELECTOR_ABI_VERSION: 'number',
    STYLE_CORE_SELECTOR_DIALECT: 'object',
    STYLE_CORE_STATUS: 'object',
    STYLE_CORE_APR1_ERROR: 'object',
    STYLE_CORE_TREE_ERROR: 'object',
    STYLE_CORE_NODE_ERROR: 'object',
    STYLE_CORE_ADAPTER_ERROR: 'object',
    StyleCoreAdapterError: 'function',
    describeStyleCoreNodeError: 'function',
    apr1StatusToJsErrorName: 'function',
    resolveStyleCoreSelectorParser: 'function',
    isStyleCoreAdapter: 'function',
    resolveStyleCoreAdapter: 'function',
    createStyleCoreAdapter: 'function',
    getStyleCoreAdapterReport: 'function',
    default: 'function',
  };
  for (const [name, type] of Object.entries(expected)) {
    assert.equal(typeof styleCoreAdapterModule[name], type, `named export ${name} must stay a ${type}`);
  }
  assert.equal(styleCoreAdapterModule.default, createStyleCoreAdapter);
  assert.equal(styleCoreAdapterModule.STYLE_CORE_DEFAULT_RESOLVER, 'kernel');
  assert.equal(resolveStyleCoreAdapter(undefined), null);
  const unboundReport = getStyleCoreAdapterReport(undefined);
  assert.equal(unboundReport.mode, 'kernel');
  assert.equal(unboundReport.defaultResolver, 'kernel');
  assert.equal(unboundReport.available, false);
});
