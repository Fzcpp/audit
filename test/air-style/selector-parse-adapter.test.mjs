/**
 * M402 VNODE-1b: selector parser adapter wiring.
 *
 * M392 added the default-off `selector-parse` Cargo feature to
 * `crates/audit-style-kernel` (8 `air_style_selector_*` exports). The
 * standalone `dist-selector` artifact is retired (ADR-033): the unified core
 * `crates/audit-core/dist-v5/audit_core.wasm` carries the 8 exports natively.
 * This suite covers the JS adapter wiring:
 *   - feature detection: `hasSelectorKernelExports` / `createSelectorParser`
 *     pick the kernel parser only when all 8 exports are present; the JS
 *     oracle `parseSelectorList` is the `createSelectorParser` fallback when
 *     the selector surface is absent, while the committed ABI 5 core
 *     (`dist-v5`) natively carries the 8 exports and selects the kernel parser;
 *   - parity: kernel AST (style + query dialects), error message + UTF-16
 *     position parity vs the JS oracles, deterministic CSP1 program bytes,
 *     limits, malformed program rejection and fail-closed ABI checks;
 *   - style-core-adapter: optional selector surface exposure
 *     (`selectorParseAvailable` / `selectorParser` / `parseSelector` /
 *     `parseSelectorList`), kernel-only behavior with no JS fallback
 *     (`STYLE_CORE_ADAPTER_SELECTOR_KERNEL_UNAVAILABLE` when absent, M499),
 *     non-enumerable report flag, fail-closed ABI mismatch / probe failure /
 *     hostile getter.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  SELECTOR_KERNEL_ABI_VERSION,
  SELECTOR_KERNEL_DIALECT,
  SELECTOR_KERNEL_ERROR,
  SELECTOR_KERNEL_FUNCTION_EXPORTS,
  SELECTOR_KERNEL_NO_POSITION,
  SELECTOR_KERNEL_STATUS,
  SelectorError,
  SelectorKernelError,
  createSelectorKernelParser,
  createSelectorParser,
  decodeSelectorKernelProgram,
  hasSelectorKernelExports,
  parseSelectorList,
} from '../../src/air-style/selector.mjs';
import {
  STYLE_CORE_ADAPTER_ERROR,
  STYLE_CORE_SELECTOR_ABI_VERSION,
  STYLE_CORE_SELECTOR_DIALECT,
  STYLE_CORE_SELECTOR_FUNCTION_EXPORTS,
  StyleCoreAdapterError,
  createStyleCoreAdapter,
} from '../../src/air-style/style-core-adapter.mjs';
import { SelectorSyntaxError, parseSelectorGroup } from '../../src/air-vnode/query.mjs';
import { CORE_WASM_RELATIVE_PATH } from '../../src/air-kernel-core/core-loader.mjs';

const CORE_V5_WASM_PATH = fileURLToPath(
  new URL(`../../${CORE_WASM_RELATIVE_PATH}`, import.meta.url),
);
const FROZEN_STYLE_DISTS = [
  ['dist', 15, 18],
  ['dist-content', 18, 21],
  ['dist-content-v3', 20, 23],
];

function instantiate(bytes) {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

const coreV5 = instantiate(new Uint8Array(readFileSync(CORE_V5_WASM_PATH)));
// Standalone-style-shaped surface: only the `air_style_*` exports + the shared
// memory of the unified core (no `air_core_*` probes, no other namespace), so
// the adapter's standalone path stays covered without a separate wasm artifact.
const standaloneStyleExports = { memory: coreV5.memory };
for (const key of Object.keys(coreV5.exports)) {
  if (key.startsWith('air_style_')) standaloneStyleExports[key] = coreV5.exports[key];
}
const selectorWasm = { exports: standaloneStyleExports, memory: coreV5.memory };
const coreNoSelector = {};
for (const key of Object.keys(coreV5.exports)) {
  if (!key.startsWith('air_style_selector_')) coreNoSelector[key] = coreV5.exports[key];
}
const coreNoSelectorMemory = coreV5.memory;
const kernelParser = createSelectorParser({ exports: selectorWasm.exports, memory: selectorWasm.memory });
const DIV_PROGRAM = kernelParser.parse('div').program;

function expectKernelError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(
      err instanceof SelectorKernelError,
      `expected SelectorKernelError, got ${err && err.name}: ${err && err.message}`,
    );
    assert.equal(err.name, 'SelectorKernelError');
    assert.equal(err.code, code, `error code ${err.code} != ${code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `extra check failed for ${code}: ${err.message}`);
    return true;
  });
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

function expectSelectorErrorParity(fn, oracleError) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof SelectorError, `expected SelectorError, got ${err && err.name}`);
    assert.equal(err.message, oracleError.message);
    assert.equal(err.position, oracleError.position);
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

function oracleQueryError(selector) {
  try {
    parseSelectorGroup(selector);
    return null;
  } catch (err) {
    if (!(err instanceof SelectorSyntaxError)) throw err;
    return err;
  }
}

function makeFakeSelectorExports(options = {}) {
  const memory = options.memory || new WebAssembly.Memory({ initial: 1 });
  const inputPtr = 1024;
  const programPtr = 32768;
  const program = options.program || new Uint8Array(0);
  const calls = [];
  const exportsObj = {
    memory,
    air_style_selector_abi_version() {
      calls.push('abi');
      if (options.abiProbe) return options.abiProbe();
      return 1;
    },
    air_style_input_ensure(len) {
      calls.push(['input_ensure', len]);
      if (options.ensureReturn !== undefined) return options.ensureReturn;
      return inputPtr;
    },
    air_style_input_ptr() {
      calls.push('input_ptr');
      if (options.inputPtrReturn !== undefined) return options.inputPtrReturn;
      return inputPtr;
    },
    air_style_selector_parse(ptr, len, dialect) {
      calls.push(['parse', ptr, len, dialect]);
      if (options.growOnParse) memory.grow(1);
      if (options.writeProgramOnParse && program.length > 0) {
        new Uint8Array(memory.buffer, programPtr, program.length).set(program);
      }
      if (options.parseReturn !== undefined) return options.parseReturn;
      return 0;
    },
    air_style_selector_program_ptr() {
      calls.push('program_ptr');
      if (options.programPtrReturn !== undefined) return options.programPtrReturn;
      return program.length > 0 ? programPtr : 0;
    },
    air_style_selector_program_len() {
      calls.push('program_len');
      if (options.programLenReturn !== undefined) return options.programLenReturn;
      return program.length;
    },
    air_style_selector_error_code() {
      if (options.errorCodeReturn !== undefined) return options.errorCodeReturn;
      return 0;
    },
    air_style_selector_error_position() {
      if (options.errorPositionReturn !== undefined) return options.errorPositionReturn;
      return SELECTOR_KERNEL_NO_POSITION;
    },
    air_style_selector_error_message_ptr() {
      if (options.messagePtrReturn !== undefined) return options.messagePtrReturn;
      return 0;
    },
    air_style_selector_error_message_len() {
      if (options.messageLenReturn !== undefined) return options.messageLenReturn;
      return 0;
    },
  };
  return { exports: exportsObj, memory, calls };
}

// ---------------------------------------------------------------------------
// Contract + dist surface
// ---------------------------------------------------------------------------

test('M402 contract: selector kernel constants align with the 8-export ABI surface', () => {
  assert.equal(SELECTOR_KERNEL_ABI_VERSION, 1);
  assert.deepEqual(SELECTOR_KERNEL_DIALECT, { STYLE: 0, QUERY: 1 });
  assert.equal(SELECTOR_KERNEL_NO_POSITION, 0xffffffff);
  assert.deepEqual([...SELECTOR_KERNEL_FUNCTION_EXPORTS], [
    'air_style_selector_abi_version',
    'air_style_selector_parse',
    'air_style_selector_program_ptr',
    'air_style_selector_program_len',
    'air_style_selector_error_code',
    'air_style_selector_error_position',
    'air_style_selector_error_message_ptr',
    'air_style_selector_error_message_len',
  ]);
  assert.equal(SELECTOR_KERNEL_FUNCTION_EXPORTS.length, 8);
  assert.deepEqual(SELECTOR_KERNEL_STATUS, {
    OK: 0,
    SYNTAX: 1,
    LIMIT: 2,
    UNSUPPORTED_PSEUDO: 3,
    UNTERMINATED: 4,
    ESCAPE: 5,
    NTH: 6,
    ATTRIBUTE: 7,
    EMPTY: 8,
    BAD_INPUT: 9,
    OUT_OF_BOUNDS: 11,
    MISALIGNED: 12,
  });
  assert.equal(STYLE_CORE_SELECTOR_ABI_VERSION, SELECTOR_KERNEL_ABI_VERSION);
  assert.equal(STYLE_CORE_SELECTOR_DIALECT, SELECTOR_KERNEL_DIALECT);
  assert.deepEqual([...STYLE_CORE_SELECTOR_FUNCTION_EXPORTS], [...SELECTOR_KERNEL_FUNCTION_EXPORTS]);
});

test('M402/M606 dist surface: the unified core dist-v5 exposes the 8 selector exports; non-selector dists and stripped mocks do not', () => {
  const mod = new WebAssembly.Module(new Uint8Array(readFileSync(CORE_V5_WASM_PATH)));
  assert.deepEqual(WebAssembly.Module.imports(mod), [], 'dist-v5 must have 0 imports');
  const names = WebAssembly.Module.exports(mod).map((entry) => entry.name);
  for (const name of SELECTOR_KERNEL_FUNCTION_EXPORTS) {
    assert.ok(names.includes(name), `dist-v5 must export ${name}`);
  }
  assert.equal(coreV5.exports.air_style_selector_abi_version(), SELECTOR_KERNEL_ABI_VERSION);
  assert.equal(hasSelectorKernelExports(coreV5.exports), true);

  for (const [dir, fnCount, exportCount] of FROZEN_STYLE_DISTS) {
    const path = fileURLToPath(
      new URL(`../../crates/audit-style-kernel/${dir}/audit_style_kernel.wasm`, import.meta.url),
    );
    const frozenMod = new WebAssembly.Module(new Uint8Array(readFileSync(path)));
    const frozenExports = WebAssembly.Module.exports(frozenMod).map((entry) => entry.name);
    assert.equal(frozenExports.length, exportCount, `${dir} export count`);
    assert.equal(frozenExports.filter((name) => name.startsWith('air_style_')).length, fnCount, `${dir} air_style_* count`);
    assert.equal(
      frozenExports.some((name) => name.startsWith('air_style_selector_')),
      false,
      `${dir} must not export selector functions while selector-parse is off`,
    );
  }

  // Committed ABI 5 unified core (dist-v5) carries the selector surface natively.
  assert.equal(coreV5.exports.air_core_abi_version(), 5);
  assert.equal(coreV5.exports.air_core_capabilities(), 0x7ffffffe);
  for (const name of SELECTOR_KERNEL_FUNCTION_EXPORTS) {
    assert.equal(typeof coreV5.exports[name], 'function', `dist-v5 must export ${name}`);
  }
  assert.equal(hasSelectorKernelExports(coreV5.exports), true);
  assert.equal(Object.keys(coreNoSelector).some((name) => name.startsWith('air_style_selector_')), false);
  assert.equal(hasSelectorKernelExports(coreNoSelector), false);
});

// ---------------------------------------------------------------------------
// Feature detection + JS fallback
// ---------------------------------------------------------------------------

test('M402 feature detect: absent selector surface falls back to the JS oracle parser', () => {
  const noSource = createSelectorParser();
  assert.equal(noSource.mode, 'js');
  assert.equal(noSource.available, false);
  assert.equal(noSource.fallback, true);
  assert.equal(noSource.reason, 'no-source');
  assert.equal(noSource.source, null);
  assert.equal(noSource.abiVersion, null);
  assert.deepEqual([...noSource.missing], []);
  assert.ok(Object.isFrozen(noSource));
  assert.deepEqual(noSource.parseSelectorList('div#app.card > span, *[hidden] + p'), parseSelectorList('div#app.card > span, *[hidden] + p'));
  const parsed = noSource.parse('div > span');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.status, 0);
  assert.equal(parsed.dialect, 'style');
  assert.equal(parsed.program, null);
  assert.deepEqual(parsed.ast, parseSelectorList('div > span'));
  expectKernelError(
    () => noSource.parse('div', SELECTOR_KERNEL_DIALECT.QUERY),
    SELECTOR_KERNEL_ERROR.DIALECT_UNSUPPORTED,
    (err) => err.dialect === 1,
  );
  expectKernelError(() => noSource.parseSelectorGroup('div'), SELECTOR_KERNEL_ERROR.DIALECT_UNSUPPORTED);
  expectKernelError(() => noSource.parse('div', 7), SELECTOR_KERNEL_ERROR.INVALID_OPTIONS);
  assert.equal(createSelectorParser(noSource), noSource);

  // A synthetic binding without selector-parse exports: feature absent, JS fallback.
  const fallback = createSelectorParser({ exports: coreNoSelector, memory: coreNoSelectorMemory });
  assert.equal(fallback.mode, 'js');
  assert.equal(fallback.available, false);
  assert.equal(fallback.reason, 'missing-exports');
  assert.equal(fallback.source, 'exports');
  assert.deepEqual([...fallback.missing], [...SELECTOR_KERNEL_FUNCTION_EXPORTS]);
  assert.deepEqual(fallback.parseSelectorList('div, .a.b, #x'), parseSelectorList('div, .a.b, #x'));
  const rawFallback = createSelectorParser(coreNoSelector);
  assert.equal(rawFallback.mode, 'js');
  assert.equal(rawFallback.source, 'rawExports');
  assert.deepEqual([...rawFallback.missing], [...SELECTOR_KERNEL_FUNCTION_EXPORTS]);
  const emptyFallback = createSelectorParser({});
  assert.equal(emptyFallback.mode, 'js');
  assert.equal(emptyFallback.reason, 'missing-exports');
  assert.deepEqual([...emptyFallback.missing], [...SELECTOR_KERNEL_FUNCTION_EXPORTS]);
  expectKernelError(
    () => createSelectorParser({ exports: null }),
    SELECTOR_KERNEL_ERROR.INVALID_EXPORTS,
  );
  assert.equal(hasSelectorKernelExports(null), false);
  assert.equal(hasSelectorKernelExports({}), false);
  assert.equal(hasSelectorKernelExports('nope'), false);

  // Partial surface (7 of 8) is treated as absent, not as a hard failure.
  const partial = { ...selectorWasm.exports };
  delete partial.air_style_selector_program_len;
  assert.equal(hasSelectorKernelExports(partial), false);
  const partialParser = createSelectorParser({ exports: partial, memory: selectorWasm.memory });
  assert.equal(partialParser.mode, 'js');
  assert.equal(partialParser.reason, 'missing-exports');
  assert.deepEqual([...partialParser.missing], ['air_style_selector_program_len']);
  assert.deepEqual(partialParser.parseSelectorList('div > span'), parseSelectorList('div > span'));
});

test('M402 feature detect: full selector surface selects the kernel parser', () => {
  assert.equal(kernelParser.mode, 'kernel');
  assert.equal(kernelParser.available, true);
  assert.equal(kernelParser.fallback, false);
  assert.equal(kernelParser.reason, null);
  assert.equal(kernelParser.source, 'exports');
  assert.equal(kernelParser.abiVersion, SELECTOR_KERNEL_ABI_VERSION);
  assert.deepEqual([...kernelParser.missing], []);
  assert.ok(Object.isFrozen(kernelParser));
  assert.equal(createSelectorParser(kernelParser), kernelParser);
  assert.equal(createSelectorKernelParser(kernelParser), kernelParser);

  // { exports, memory } binding, wrapper aliases and the adapter-shaped object.
  const viaExports = createSelectorParser({ exports: selectorWasm.exports, memory: selectorWasm.memory });
  assert.equal(viaExports.mode, 'kernel');
  assert.equal(viaExports.source, 'exports');
  for (const key of ['core', 'unifiedCore', 'styleCore']) {
    const wrapped = createSelectorParser({ [key]: { exports: selectorWasm.exports, memory: selectorWasm.memory } });
    assert.equal(wrapped.mode, 'kernel', key);
    assert.equal(wrapped.source, key);
  }
  const viaCreate = createSelectorKernelParser({ exports: selectorWasm.exports, memory: selectorWasm.memory });
  assert.equal(viaCreate.mode, 'kernel');
  assert.deepEqual(viaCreate.parseSelectorList('div > span'), parseSelectorList('div > span'));

  // Fail-closed binding validation for the explicit kernel entry point.
  expectKernelError(() => createSelectorKernelParser(), SELECTOR_KERNEL_ERROR.INVALID_SOURCE);
  expectKernelError(() => createSelectorKernelParser(null), SELECTOR_KERNEL_ERROR.INVALID_SOURCE);
  expectKernelError(() => createSelectorKernelParser(42), SELECTOR_KERNEL_ERROR.INVALID_OPTIONS);
  expectKernelError(
    () => createSelectorKernelParser({ exports: coreNoSelector, memory: coreNoSelectorMemory }),
    SELECTOR_KERNEL_ERROR.MISSING_EXPORTS,
    (err) => err.missing.length === 8,
  );
  expectKernelError(
    () => createSelectorKernelParser({ exports: { ...selectorWasm.exports }, memory: null }),
    SELECTOR_KERNEL_ERROR.INVALID_MEMORY,
  );
  expectKernelError(
    () => createSelectorKernelParser(createSelectorParser()),
    SELECTOR_KERNEL_ERROR.MISSING_EXPORTS,
  );
});

// ---------------------------------------------------------------------------
// Style dialect parity
// ---------------------------------------------------------------------------

const STYLE_VALID_CORPUS = [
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
  'div, span, .tag',
  'span, .a, #main',
  '#Main',
  '.Card.active',
  '.menu-btn, .menu-btn.battle-cta[data-action="play"]',
  '[a][b=v][c~=w][d^=x][e$=y][f*=z][g=Q s]',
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
  '.\\31 23',
  '.\\000031 23',
  '.a\\:b',
  '#a\\ b',
  '.\\1f600',
  '[data-x="\\1f600"]',
  '.btn:hover',
  '.btn:focus-visible',
  '.menu:focus-within > button',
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
  '*|*::before',
  'div::before',
  'div::after',
  'div:before',
  'div:first-line',
  'div::first-line',
  'div:hover::before',
  'button.card::before',
  'button.card::before:hover',
  'input[type="range"]::-webkit-slider-thumb',
  '*::-webkit-scrollbar-thumb:hover',
  '.panel input::-webkit-slider-thumb',
  'input[type=range], input::-webkit-slider-thumb, #other',
  'p:before, p:after, div::placeholder, span::part(label)',
  '*, *::before, *::after',
  '::before',
  '::-webkit-slider-thumb:hover:active',
  'div.a::-webkit-scrollbar-thumb:focus-visible',
  '::part(foo bar)',
  'a:file-selector-button',
  'a:placeholder',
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
  ':not([type=range])',
  ':not(:hover)',
  ':has(> img)',
  'div:has(> .a, #b span)',
  ':has(+ .b)',
  ':has(~ .b .c)',
  ':has(.mid .t)',
  'div:has(> .a, + .b, ~ .c, .d)',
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
  ':nth-child(odd of .item)',
  ':nth-last-child(1 of .item)',
  ':nth-of-type(1 of .item)',
  ':nth-last-of-type(2n)',
  ':nth-child(2n+1 OF .item)',
  ':NTH-CHILD(2N+1)',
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
  '::before()',
];

test('M402 style dialect parity: kernel AST + specificity equals parseSelectorList', () => {
  for (const selector of STYLE_VALID_CORPUS) {
    const kernelAst = kernelParser.parseSelectorList(selector);
    const oracleAst = parseSelectorList(selector);
    assert.deepEqual(kernelAst, oracleAst, `AST mismatch for ${JSON.stringify(selector)}`);
    const result = kernelParser.parse(selector);
    assert.equal(result.ok, true);
    assert.equal(result.status, SELECTOR_KERNEL_STATUS.OK);
    assert.equal(result.dialect, 'style');
    assert.ok(result.program instanceof Uint8Array);
    assert.equal(String.fromCharCode(result.program[0], result.program[1], result.program[2], result.program[3]), 'CSP1');
  }
});

test('M402 style dialect parity: error message + UTF-16 position match SelectorError', () => {
  for (const selector of STYLE_ERROR_CORPUS) {
    const oracle = oracleStyleError(selector);
    assert.ok(oracle, `oracle must reject ${JSON.stringify(selector)}`);
    let kernelError = null;
    try {
      kernelParser.parseSelectorList(selector);
    } catch (err) {
      kernelError = err;
    }
    assert.ok(kernelError, `kernel must reject ${JSON.stringify(selector)}`);
    assert.ok(kernelError instanceof SelectorError, `expected SelectorError for ${JSON.stringify(selector)}`);
    assert.equal(kernelError.name, 'SelectorError');
    assert.equal(kernelError.message, oracle.message, `message mismatch for ${JSON.stringify(selector)}`);
    assert.equal(kernelError.position, oracle.position, `position mismatch for ${JSON.stringify(selector)}`);
    assert.equal(kernelError.selector, selector);
    assert.ok(kernelError.kernelStatus >= 1 && kernelError.kernelStatus <= 9);
    assert.equal(kernelError.kernelCode, kernelError.kernelStatus);
    if (oracle.position === undefined) {
      assert.equal(kernelError.kernelPosition, SELECTOR_KERNEL_NO_POSITION);
    } else {
      assert.equal(kernelError.kernelPosition, oracle.position);
    }
  }
});

test('M402 style dialect limits: nesting depth, chain length and unsafe nth fail closed with oracle parity', () => {
  const deep = `${':not('.repeat(80)}div${')'.repeat(80)}`;
  const chain = `${'div > '.repeat(300)}div`;
  const hugeNth = `:nth-child(${'9'.repeat(400)})`;
  for (const selector of [deep, chain, hugeNth, `${'div > '.repeat(256)}div`]) {
    const oracle = oracleStyleError(selector);
    assert.ok(oracle);
    expectSelectorErrorParity(() => kernelParser.parseSelectorList(selector), oracle);
  }
  const okChain = `${'div > '.repeat(255)}div`;
  assert.deepEqual(kernelParser.parseSelectorList(okChain), parseSelectorList(okChain));
});

// ---------------------------------------------------------------------------
// Query dialect parity (kernel also serves the query dialect)
// ---------------------------------------------------------------------------

const QUERY_VALID_CORPUS = [
  'div',
  'div.card > span',
  'a[href^="http" i]',
  'a > b + c ~ d',
  ':is(.a, #b)',
  ':where(.a, .b > .c)',
  ':has(> img)',
  ':has(+ .b, ~ .c)',
  ':nth-child(2n+1 of .item)',
  ':nth-last-child(1 of .item, #x)',
  ':lang(en)',
  ':dir(rtl)',
  ':unknown',
  '::before',
  'div::placeholder',
  '.a.b#c',
  'div > span, a[href]',
  'input:checked:not([disabled])',
];

const QUERY_ERROR_CORPUS = [
  '',
  'div >',
  '> div',
  'div,,p',
  ':not()',
  ':not(.a,)',
  ':has()',
  ':nth-child(abc)',
  ':dir(foo)',
  'div..a',
  '[a',
  ':lang()',
  '*|div',
];

test('M402 query dialect parity: parse(text, 1) / parseSelectorGroup equals air-vnode query.mjs', () => {
  for (const selector of QUERY_VALID_CORPUS) {
    const kernelAst = kernelParser.parseSelectorGroup(selector);
    const oracleAst = parseSelectorGroup(selector);
    assert.deepEqual(kernelAst, oracleAst, `query AST mismatch for ${JSON.stringify(selector)}`);
    const result = kernelParser.parse(selector, SELECTOR_KERNEL_DIALECT.QUERY);
    assert.equal(result.ok, true);
    assert.equal(result.dialect, 'query');
    assert.deepEqual(result.ast, oracleAst);
    const header = new DataView(result.program.buffer, result.program.byteOffset, result.program.byteLength);
    assert.equal(header.getUint32(8, true), SELECTOR_KERNEL_DIALECT.QUERY);
  }
  for (const selector of QUERY_ERROR_CORPUS) {
    const oracle = oracleQueryError(selector);
    assert.ok(oracle, `query oracle must reject ${JSON.stringify(selector)}`);
    let kernelError = null;
    try {
      kernelParser.parseSelectorGroup(selector);
    } catch (err) {
      kernelError = err;
    }
    assert.ok(kernelError, `kernel must reject query ${JSON.stringify(selector)}`);
    assert.ok(kernelError instanceof SelectorError);
    assert.equal(kernelError.name, 'SelectorSyntaxError');
    assert.equal(kernelError.code, 'ERR_SELECTOR_SYNTAX');
    assert.equal(kernelError.message, oracle.message, `query message mismatch for ${JSON.stringify(selector)}`);
    assert.equal(kernelError.position, undefined);
    assert.equal(kernelError.kernelPosition, SELECTOR_KERNEL_NO_POSITION);
  }
});

// ---------------------------------------------------------------------------
// CSP1 program determinism / decoder
// ---------------------------------------------------------------------------

test('M402 program: deterministic CSP1 bytes, dialect-tagged header and decoder round trip', () => {
  const selector = 'div#app.card[data-x="1" i] > span, *[hidden] + p';
  const a = kernelParser.parse(selector);
  const b = kernelParser.parse(selector);
  assert.deepEqual(Array.from(a.program), Array.from(b.program));
  const header = new DataView(a.program.buffer, a.program.byteOffset, a.program.byteLength);
  assert.equal(header.getUint32(4, true), 1);
  assert.equal(header.getUint32(8, true), SELECTOR_KERNEL_DIALECT.STYLE);
  assert.equal(header.getUint32(12, true), 0);
  assert.equal(header.getUint32(16, true), 2);
  const decoded = decodeSelectorKernelProgram(a.program);
  assert.equal(decoded.dialect, 'style');
  assert.deepEqual(decoded.ast, parseSelectorList(selector));
  assert.deepEqual(decodeSelectorKernelProgram(a.program.buffer).ast, parseSelectorList(selector));
  assert.deepEqual(kernelParser.parseSelectorList(selector), decoded.ast);

  const queryDecoded = decodeSelectorKernelProgram(kernelParser.parse('div > span', 1).program);
  assert.equal(queryDecoded.dialect, 'query');
  assert.deepEqual(queryDecoded.ast, parseSelectorGroup('div > span'));

  // Malformed programs fail closed with PROGRAM_INVALID.
  const corrupt = (mutate) => {
    const copy = a.program.slice();
    mutate(copy);
    return copy;
  };
  const badPrograms = [
    corrupt((p) => { p[0] = 0x58; }),
    a.program.slice(0, 10),
    (() => {
      const trailing = new Uint8Array(a.program.length + 1);
      trailing.set(a.program);
      return trailing;
    })(),
    corrupt((p) => { new DataView(p.buffer).setUint32(4, 2, true); }),
    corrupt((p) => { new DataView(p.buffer).setUint32(12, 1, true); }),
    corrupt((p) => { new DataView(p.buffer).setUint32(8, 9, true); }),
    corrupt((p) => { new DataView(p.buffer).setUint32(16, 0xffffffff, true); }),
  ];
  for (const bad of badPrograms) {
    expectKernelError(
      () => decodeSelectorKernelProgram(bad),
      SELECTOR_KERNEL_ERROR.PROGRAM_INVALID,
    );
  }
  expectKernelError(() => decodeSelectorKernelProgram('nope'), SELECTOR_KERNEL_ERROR.INVALID_OPTIONS);
  expectKernelError(() => decodeSelectorKernelProgram(null), SELECTOR_KERNEL_ERROR.INVALID_OPTIONS);
});

// ---------------------------------------------------------------------------
// Kernel parser fail-closed ABI checks
// ---------------------------------------------------------------------------

test('M402 kernel parser fail-closed ABI checks and memory growth refresh', () => {
  // A fake exports table replaying the captured `div` CSP1 program.
  const ok = makeFakeSelectorExports({ program: DIV_PROGRAM, writeProgramOnParse: true });
  const fakeParser = createSelectorKernelParser(ok.exports);
  assert.equal(fakeParser.mode, 'kernel');
  assert.deepEqual(fakeParser.parseSelectorList('div'), parseSelectorList('div'));
  assert.deepEqual(ok.calls.filter((entry) => Array.isArray(entry) && entry[0] === 'parse'), [['parse', 1024, 3, 0]]);

  // Memory growth during the parse call: the program buffer must be re-read
  // from the grown buffer and copied out.
  const grow = makeFakeSelectorExports({ program: DIV_PROGRAM, writeProgramOnParse: true, growOnParse: true });
  const growParser = createSelectorKernelParser({ exports: grow.exports, memory: grow.memory });
  assert.deepEqual(growParser.parseSelectorList('div'), parseSelectorList('div'));
  assert.equal(grow.memory.buffer.byteLength, 65536 * 2);

  // Error slot: UTF-16LE message + UTF-16 position are decoded into SelectorError.
  const errMemory = new WebAssembly.Memory({ initial: 1 });
  const message = 'Dangling combinator \'>\'';
  const units = [];
  for (let i = 0; i < message.length; i += 1) units.push(message.charCodeAt(i));
  const msgBytes = new Uint8Array(units.length * 2);
  for (let i = 0; i < units.length; i += 1) {
    msgBytes[i * 2] = units[i] & 0xff;
    msgBytes[i * 2 + 1] = units[i] >> 8;
  }
  const MSG_PTR = 4096;
  new Uint8Array(errMemory.buffer, MSG_PTR, msgBytes.length).set(msgBytes);
  const errFake = makeFakeSelectorExports({
    memory: errMemory,
    parseReturn: SELECTOR_KERNEL_STATUS.EMPTY,
    errorCodeReturn: SELECTOR_KERNEL_STATUS.EMPTY,
    errorPositionReturn: 5,
    messagePtrReturn: MSG_PTR,
    messageLenReturn: msgBytes.length,
  });
  const errParser = createSelectorKernelParser({ exports: errFake.exports, memory: errMemory });
  assert.throws(() => errParser.parseSelectorList('div >'), (err) => {
    assert.ok(err instanceof SelectorError);
    assert.equal(err.message, message);
    assert.equal(err.position, 5);
    assert.equal(err.kernelStatus, SELECTOR_KERNEL_STATUS.EMPTY);
    assert.equal(err.kernelCode, SELECTOR_KERNEL_STATUS.EMPTY);
    assert.equal(err.kernelPosition, 5);
    return true;
  });

  const cases = [
    ['non-integer parse return', { program: DIV_PROGRAM, parseReturn: 1.5 }],
    ['string parse return', { program: DIV_PROGRAM, parseReturn: '0' }],
    ['program pointer 0 on success', { program: DIV_PROGRAM, writeProgramOnParse: true, programPtrReturn: 0 }],
    ['program length 0 on success', { program: DIV_PROGRAM, writeProgramOnParse: true, programLenReturn: 0 }],
    ['input ensure 0', { program: DIV_PROGRAM, ensureReturn: 0 }],
    ['input pointer mismatch', { program: DIV_PROGRAM, inputPtrReturn: 1025 }],
    ['error code mismatch', { parseReturn: 8, errorCodeReturn: 1 }],
    ['odd message length', { parseReturn: 8, errorCodeReturn: 8, messagePtrReturn: 4096, messageLenReturn: 3 }],
    ['message pointer 0 with length', { parseReturn: 8, errorCodeReturn: 8, messageLenReturn: 4 }],
    ['program out of bounds', { program: DIV_PROGRAM, writeProgramOnParse: true, programPtrReturn: 65536 }],
  ];
  for (const [label, options] of cases) {
    const fake = makeFakeSelectorExports(options);
    const parser = createSelectorKernelParser({ exports: fake.exports, memory: fake.memory });
    expectKernelError(
      () => parser.parseSelectorList('div'),
      SELECTOR_KERNEL_ERROR.ABI_VIOLATION,
      (err) => err.exportName !== undefined || label === 'program out of bounds' || err.status !== undefined,
    );
  }
  // Error status 11 (out-of-bounds input) maps to OUT_OF_BOUNDS.
  const oob = makeFakeSelectorExports({ parseReturn: SELECTOR_KERNEL_STATUS.OUT_OF_BOUNDS });
  const oobParser = createSelectorKernelParser({ exports: oob.exports, memory: oob.memory });
  expectKernelError(
    () => oobParser.parseSelectorList('div'),
    SELECTOR_KERNEL_ERROR.OUT_OF_BOUNDS,
    (err) => err.status === 11,
  );
  // Status 12 (misaligned) and unknown statuses are ABI violations.
  const misaligned = makeFakeSelectorExports({ parseReturn: SELECTOR_KERNEL_STATUS.MISALIGNED });
  const misalignedParser = createSelectorKernelParser({ exports: misaligned.exports, memory: misaligned.memory });
  expectKernelError(() => misalignedParser.parseSelectorList('div'), SELECTOR_KERNEL_ERROR.ABI_VIOLATION);
  const unknown = makeFakeSelectorExports({ parseReturn: 77 });
  const unknownParser = createSelectorKernelParser({ exports: unknown.exports, memory: unknown.memory });
  expectKernelError(() => unknownParser.parseSelectorList('div'), SELECTOR_KERNEL_ERROR.ABI_VIOLATION);

  // Selector ABI version probe failures.
  expectKernelError(
    () => createSelectorParser({ exports: { ...selectorWasm.exports, air_style_selector_abi_version: () => 2 }, memory: selectorWasm.memory }),
    SELECTOR_KERNEL_ERROR.ABI_VERSION_MISMATCH,
    (err) => err.abiVersion === 2 && err.expected === 1,
  );
  expectKernelError(
    () => createSelectorParser({ exports: { ...selectorWasm.exports, air_style_selector_abi_version: () => '1' }, memory: selectorWasm.memory }),
    SELECTOR_KERNEL_ERROR.ABI_VERSION_MISMATCH,
  );
  expectKernelError(
    () => createSelectorParser({
      exports: { ...selectorWasm.exports, air_style_selector_abi_version: () => { throw new Error('sel abi boom'); } },
      memory: selectorWasm.memory,
    }),
    SELECTOR_KERNEL_ERROR.EXPORT_CALL_FAILED,
    (err) => err.exportName === 'air_style_selector_abi_version' && err.cause.message === 'sel abi boom',
  );
  const hostile = { ...selectorWasm.exports };
  Object.defineProperty(hostile, 'air_style_selector_parse', {
    enumerable: true,
    get() { throw new Error('selector getter boom'); },
  });
  assert.equal(hasSelectorKernelExports(hostile), false);
  expectKernelError(
    () => createSelectorParser({ exports: hostile, memory: selectorWasm.memory }),
    SELECTOR_KERNEL_ERROR.INVALID_EXPORTS,
    (err) => err.exportName === 'air_style_selector_parse' && err.cause.message === 'selector getter boom',
  );
});

// ---------------------------------------------------------------------------
// style-core-adapter wiring
// ---------------------------------------------------------------------------

test('M402 style-core-adapter: feature-detects selector-parse exports and parses through the kernel', () => {
  const adapter = createStyleCoreAdapter({ exports: selectorWasm.exports, memory: selectorWasm.memory });
  assert.equal(adapter.mode, 'standalone');
  assert.equal(adapter.selectorParseAvailable, true);
  assert.ok(adapter.selectorParser !== null);
  assert.equal(adapter.selectorParser.mode, 'kernel');
  assert.equal(adapter.selectorParser.abiVersion, SELECTOR_KERNEL_ABI_VERSION);
  assert.equal(adapter.selectorParser.source, 'exports');

  const selector = 'div#app.card[data-x="1" i] > span, *[hidden] + p';
  assert.deepEqual(adapter.parseSelectorList(selector), parseSelectorList(selector));
  const result = adapter.parseSelector(selector);
  assert.equal(result.ok, true);
  assert.equal(result.status, 0);
  assert.equal(result.dialect, 'style');
  assert.deepEqual(result.ast, parseSelectorList(selector));
  assert.ok(result.program instanceof Uint8Array);
  assert.deepEqual(decodeSelectorKernelProgram(result.program).ast, parseSelectorList(selector));
  assert.deepEqual(adapter.selectorParser.parseSelectorGroup('div > span'), parseSelectorGroup('div > span'));

  // Error parity: parse failures stay SelectorError with oracle message + position.
  const oracle = oracleStyleError('div >');
  expectSelectorErrorParity(() => adapter.parseSelectorList('div >'), oracle);
  expectSelectorErrorParity(() => adapter.parseSelector('div >'), oracle);
  assert.throws(() => adapter.parseSelectorList(42), (err) => {
    assert.ok(err instanceof SelectorError);
    assert.equal(err.message, 'Selector text must be a string');
    return true;
  });

  // Unknown dialect fails closed.
  expectAdapterError(
    () => adapter.parseSelector('div', 7),
    STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    (err) => err.operation === 'parseSelector' && err.dialect === 7,
  );

  // Report flag is a non-enumerable own property so exact-shape spread consumers
  // keep their key set.
  const report = adapter.report();
  assert.equal(report.selectorParseAvailable, true);
  assert.equal(Object.prototype.hasOwnProperty.call(report, 'selectorParseAvailable'), true);
  assert.equal(Object.keys(report).includes('selectorParseAvailable'), false);
  assert.equal('selectorParseAvailable' in { ...report }, false);
  assert.ok(Object.isFrozen(report));

  assert.equal(adapter.dispose(), true);
  assert.equal(adapter.selectorParser, null);
  expectAdapterError(() => adapter.parseSelectorList('div'), STYLE_CORE_ADAPTER_ERROR.DISPOSED);
  expectAdapterError(() => adapter.parseSelector('div'), STYLE_CORE_ADAPTER_ERROR.DISPOSED);
});

test('M402/M499/M606 style-core-adapter: unified core without selector exports fails closed with no JS fallback (kernel-only)', () => {
  const adapter = createStyleCoreAdapter({ exports: coreNoSelector, memory: coreNoSelectorMemory });
  assert.equal(adapter.mode, 'unified-core');
  assert.equal(adapter.selectorParseAvailable, false);
  assert.equal(adapter.selectorParser, null);
  assert.equal(adapter.report().selectorParseAvailable, false);
  assert.equal(Object.keys(adapter.report()).includes('selectorParseAvailable'), false);

  expectAdapterError(
    () => adapter.parseSelectorList('div#app.card > span, *[hidden] + p'),
    STYLE_CORE_ADAPTER_ERROR.SELECTOR_KERNEL_UNAVAILABLE,
    (err) => err.operation === 'parseSelector' && err.missing.length === 8,
  );
  expectAdapterError(
    () => adapter.parseSelector('div#app.card > span, *[hidden] + p'),
    STYLE_CORE_ADAPTER_ERROR.SELECTOR_KERNEL_UNAVAILABLE,
    (err) => err.operation === 'parseSelector' && err.dialect === 0,
  );
  expectAdapterError(
    () => adapter.parseSelectorList(42),
    STYLE_CORE_ADAPTER_ERROR.SELECTOR_KERNEL_UNAVAILABLE,
  );
  expectAdapterError(
    () => adapter.parseSelector('div', SELECTOR_KERNEL_DIALECT.QUERY),
    STYLE_CORE_ADAPTER_ERROR.SELECTOR_DIALECT_UNSUPPORTED,
    (err) => err.operation === 'parseSelector' && err.dialect === 1,
  );
  expectAdapterError(
    () => adapter.parseSelector('div', 7),
    STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    (err) => err.dialect === 7,
  );
  assert.equal(adapter.dispose(), true);

  // Committed ABI 5 dist-v5 natively carries the selector surface: kernel parser.
  const coreAdapter = createStyleCoreAdapter({ exports: coreV5.exports, memory: coreV5.memory });
  assert.equal(coreAdapter.mode, 'unified-core');
  assert.equal(coreAdapter.coreAbiVersion, 5);
  assert.equal(coreAdapter.selectorParseAvailable, true);
  assert.equal(coreAdapter.selectorParser.mode, 'kernel');
  assert.deepEqual(coreAdapter.parseSelectorList('div#app.card > span'), parseSelectorList('div#app.card > span'));
  assert.equal(coreAdapter.dispose(), true);
});

test('M402/M499/M606 style-core-adapter: partial selector surface fails closed on selector calls; unified-core + selector exports stays kernel', () => {
  const partial = { ...selectorWasm.exports };
  delete partial.air_style_selector_error_message_len;
  const partialAdapter = createStyleCoreAdapter({ exports: partial, memory: selectorWasm.memory });
  assert.equal(partialAdapter.mode, 'standalone');
  assert.equal(partialAdapter.selectorParseAvailable, false);
  assert.equal(partialAdapter.selectorParser, null);
  expectAdapterError(
    () => partialAdapter.parseSelectorList('div > span'),
    STYLE_CORE_ADAPTER_ERROR.SELECTOR_KERNEL_UNAVAILABLE,
    (err) => err.missing.length === 1 && err.missing[0] === 'air_style_selector_error_message_len',
  );
  assert.equal(partialAdapter.dispose(), true);

  // Full selector surface on a unified-core-shaped exports table (core probes
  // present, ABI 5, caps 0x7ffffffe incl. STYLE) is detected and used.
  const unifiedExports = {
    ...selectorWasm.exports,
    air_core_abi_version: () => 5,
    air_core_capabilities: () => 0x7ffffffe,
  };
  const unifiedAdapter = createStyleCoreAdapter({ exports: unifiedExports, memory: selectorWasm.memory });
  assert.equal(unifiedAdapter.mode, 'unified-core');
  assert.equal(unifiedAdapter.selectorParseAvailable, true);
  assert.equal(unifiedAdapter.selectorParser.mode, 'kernel');
  assert.deepEqual(unifiedAdapter.parseSelectorList('div > span'), parseSelectorList('div > span'));
  assert.equal(unifiedAdapter.report().selectorParseAvailable, true);
  assert.equal(unifiedAdapter.dispose(), true);
});

test('M402 style-core-adapter: selector ABI mismatch, probe failure and hostile getter fail closed', () => {
  const base = { ...selectorWasm.exports };
  const memory = selectorWasm.memory;

  for (const badAbi of [2, 0, 1.5, '1', null]) {
    expectAdapterError(
      () => createStyleCoreAdapter({
        exports: { ...base, air_style_selector_abi_version: () => badAbi },
        memory,
      }),
      STYLE_CORE_ADAPTER_ERROR.SELECTOR_ABI_VERSION_MISMATCH,
      (err) => err.abiVersion === badAbi && err.expected === SELECTOR_KERNEL_ABI_VERSION,
    );
  }
  expectAdapterError(
    () => createStyleCoreAdapter({
      exports: { ...base, air_style_selector_abi_version: () => { throw new Error('selector abi boom'); } },
      memory,
    }),
    STYLE_CORE_ADAPTER_ERROR.SELECTOR_PROBE_FAILED,
    (err) => err.exportName === 'air_style_selector_abi_version'
      && err.cause.message === 'selector abi boom',
  );
  const hostile = { ...base };
  Object.defineProperty(hostile, 'air_style_selector_parse', {
    enumerable: true,
    get() { throw new Error('selector parse getter boom'); },
  });
  expectAdapterError(
    () => createStyleCoreAdapter({ exports: hostile, memory }),
    STYLE_CORE_ADAPTER_ERROR.INVALID_EXPORTS,
    (err) => err.exportName === 'air_style_selector_parse'
      && err.cause.message === 'selector parse getter boom',
  );

  // Runtime kernel ABI violation surfaces as a typed adapter error (not a bare
  // SelectorKernelError): a non-integer program length fails closed.
  const broken = { ...base, air_style_selector_program_len: () => 1.5 };
  const brokenAdapter = createStyleCoreAdapter({ exports: broken, memory });
  expectAdapterError(
    () => brokenAdapter.parseSelectorList('div'),
    STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION,
    (err) => err.operation === 'parseSelector'
      && err.exportName === 'air_style_selector_program_len'
      && err.cause instanceof SelectorKernelError,
  );
  assert.equal(brokenAdapter.dispose(), true);
});
