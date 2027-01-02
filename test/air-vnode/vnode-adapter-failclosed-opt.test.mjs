/**
 * M1166 ADR-037 fail-closed regression for query-core-adapter and inline-core-adapter:
 * removes catch-swallow and null/fallback returns on wasm/query/encode/provider faults
 * while preserving pure non-error query miss ([] / unbound null) contracts.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import * as queryAdapterModule from '../../src/air-vnode/query-core-adapter.mjs';
import * as inlineAdapterModule from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  QUERY_CORE_ADAPTER_ERROR,
  QUERY_CORE_REQUIRED_EXPORTS,
  QUERY_KERNEL_MODE,
  QueryCoreAdapterError,
  createQueryCoreAdapter,
  getQueryKernelProvider,
  resolveQueryCoreAdapter,
  setQueryKernelProvider,
} from '../../src/air-vnode/query-core-adapter.mjs';
import {
  INLINE_CORE_ADAPTER_ERROR,
  INLINE_CORE_REQUIRED_EXPORTS,
  InlineCoreAdapterError,
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  resolveInlineCoreAdapter,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const BASE_SHA = '673a08edf62109bd4c80351e757a05b530392518';
const QUERY_SRC_PATH = fileURLToPath(new URL('../../src/air-vnode/query-core-adapter.mjs', import.meta.url));
const INLINE_SRC_PATH = fileURLToPath(new URL('../../src/air-vnode/inline-core-adapter.mjs', import.meta.url));

function makeQueryCore() {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const program = Uint8Array.from([0x43, 0x53, 0x50, 0x31, 1, 2, 3, 4]);
  const programPtr = 16384;
  new Uint8Array(memory.buffer, programPtr, program.length).set(program);
  const state = { parseStatus: 0, parseCalls: 0, queryStatus: 0, resultCount: 0, inputEnsureReturnsZero: false };
  const ex = { memory, air_style_input_ptr: () => 1024 };
  for (const name of QUERY_CORE_REQUIRED_EXPORTS) ex[name] = () => 0;
  ex.air_style_input_ensure = (len) => (state.inputEnsureReturnsZero ? 0 : 1024 + len);
  ex.air_style_selector_abi_version = () => 1;
  ex.air_style_selector_query_abi_version = () => 1;
  ex.air_style_selector_parse = () => {
    state.parseCalls += 1;
    return state.parseStatus;
  };
  ex.air_style_selector_program_ptr = () => programPtr;
  ex.air_style_selector_program_len = () => program.length;
  ex.air_style_selector_query_program_ensure = () => 8192;
  ex.air_style_selector_query = () => state.queryStatus;
  ex.air_style_selector_query_result_count = () => state.resultCount;
  ex.air_style_selector_query_result_ptr = () => (state.resultCount === 0 ? 0 : 32768);
  return { ex, memory, state, program };
}

function makeInlineBinding(overrides = {}) {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const ex = {
    air_style_input_ensure: () => 1024,
    air_style_inline_abi_version: () => 1,
    air_style_inline_parse_css_text: () => 1,
    air_style_inline_set_property: () => 0,
    air_style_inline_validate_longhand: () => 1,
    air_style_inline_is_dynamic: () => 0,
    air_style_inline_entry_count: () => 0,
    air_style_inline_entry_stride_u32: () => 8,
    air_style_inline_entry_ptr: () => 0,
    air_style_inline_text_pool_ptr: () => 0,
    air_style_inline_text_pool_len: () => 0,
    air_style_inline_error_code: () => 0,
    ...overrides,
  };
  return { exports: ex, memory };
}

test('M1166 export surface, arities and pure source hygiene stay pinned', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.deepEqual(Object.keys(queryAdapterModule).sort(), [
    'QUERY_CORE_ADAPTER_ERROR',
    'QUERY_CORE_ADAPTER_NAME',
    'QUERY_CORE_NO_INDEX',
    'QUERY_CORE_REQUIRED_EXPORTS',
    'QUERY_CORE_STATUS',
    'QUERY_KERNEL_ABI_VERSION',
    'QUERY_KERNEL_MODE',
    'QueryCoreAdapterError',
    'SELECTOR_KERNEL_ABI_VERSION',
    'createQueryCoreAdapter',
    'getQueryKernelProvider',
    'resolveQueryCoreAdapter',
    'resolveQuerySelectorParser',
    'resolveQuerySelectorParserFromSource',
    'setQueryKernelProvider',
  ]);
  assert.deepEqual(Object.keys(inlineAdapterModule).sort(), [
    'INLINE_CORE_ADAPTER_ABI_VERSION',
    'INLINE_CORE_ADAPTER_ERROR',
    'INLINE_CORE_ADAPTER_NAME',
    'INLINE_CORE_REQUIRED_EXPORTS',
    'InlineCoreAdapterError',
    'clearInlineCoreAdapterEncodeCache',
    'createInlineCoreAdapter',
    'getInlineCoreAdapterEncodeCacheStats',
    'getInlineCoreAdapterProvider',
    'resolveInlineCoreAdapter',
    'setInlineCoreAdapterProvider',
  ]);
  assert.equal(createQueryCoreAdapter.length, 0);
  assert.equal(setQueryKernelProvider.length, 1);
  assert.equal(getQueryKernelProvider.length, 0);
  assert.equal(resolveQueryCoreAdapter.length, 1);
  assert.equal(queryAdapterModule.resolveQuerySelectorParser.length, 1);
  assert.equal(queryAdapterModule.resolveQuerySelectorParserFromSource.length, 1);
  assert.equal(createInlineCoreAdapter.length, 1);
  assert.equal(setInlineCoreAdapterProvider.length, 1);
  assert.equal(getInlineCoreAdapterProvider.length, 0);
  assert.equal(resolveInlineCoreAdapter.length, 0);

  for (const path of [QUERY_SRC_PATH, INLINE_SRC_PATH]) {
    const raw = readFileSync(path, 'utf8');
    const codeOnly = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.equal(raw.includes('\r'), false, 'LF line endings');
    assert.doesNotMatch(codeOnly, /from\s+['"]node:|require\(|eval\(|new\s+Function|new\s+TextEncoder|new\s+TextDecoder/);
    assert.doesNotMatch(raw, /catch\s*\{\s*\}|catch\s*\{[^}]*return\s+(null|undefined|\[\]|\{\})/);
  }

  const querySrc = readFileSync(QUERY_SRC_PATH, 'utf8');
  const mutatedSrc = querySrc.replace('throw new QueryCoreAdapterError(\n          QUERY_CORE_ADAPTER_ERROR.SELECTOR_SYNTAX,\n          `air_style_selector_parse rejected selector', 'return null; void new QueryCoreAdapterError(\n          QUERY_CORE_ADAPTER_ERROR.SELECTOR_SYNTAX,\n          `air_style_selector_parse rejected selector');
  assert.notEqual(mutatedSrc, querySrc, 'mutation negative target snippet exists');
  assert.notEqual(
    createHash('sha256').update(mutatedSrc).digest('hex'),
    createHash('sha256').update(querySrc).digest('hex'),
    'mutation negative: reintroducing a null-return fallback changes source digest',
  );
});

test('M1166 query programFor fails closed on kernel rejection/staging and recovers cleanly without caching null', () => {
  const { ex, state } = makeQueryCore();
  const adapter = createQueryCoreAdapter({ core: { exports: ex, memory: ex.memory } });
  try {
    state.parseStatus = 3;
    for (let i = 0; i < 2; i++) {
      assert.throws(
        () => adapter.programFor('.m1166-rejected'),
        (err) => err instanceof QueryCoreAdapterError
          && err.code === QUERY_CORE_ADAPTER_ERROR.SELECTOR_SYNTAX
          && err.kernelStatus === 3
          && err.selector === '.m1166-rejected',
      );
    }
    assert.equal(state.parseCalls, 2, 'rejected parse never caches null or skips re-parse');

    state.inputEnsureReturnsZero = true;
    assert.throws(
      () => adapter.programFor('.m1166-oom'),
      (err) => err instanceof QueryCoreAdapterError && err.code === QUERY_CORE_ADAPTER_ERROR.STAGING_FAILED,
    );
    state.inputEnsureReturnsZero = false;

    state.parseStatus = 0;
    const ok = adapter.programFor('.m1166-rejected');
    assert.ok(ok instanceof Uint8Array);
    assert.equal(String.fromCharCode(ok[0], ok[1], ok[2], ok[3]), 'CSP1');

    assert.throws(
      () => adapter.programFor(''),
      (err) => err instanceof QueryCoreAdapterError && err.code === QUERY_CORE_ADAPTER_ERROR.SELECTOR_SYNTAX,
    );
    for (const bad of ['a\uD800', '\uDC00b']) {
      assert.throws(
        () => adapter.programFor(bad),
        (err) => err instanceof QueryCoreAdapterError && err.code === QUERY_CORE_ADAPTER_ERROR.SELECTOR_PARSE_FAILED,
      );
      assert.throws(
        () => adapter.compileSelector(bad),
        (err) => err instanceof QueryCoreAdapterError && err.code === QUERY_CORE_ADAPTER_ERROR.SELECTOR_PARSE_FAILED,
      );
    }
    assert.throws(
      () => adapter.parseSelectorList('a\uDFFF'),
      (err) => err instanceof QueryCoreAdapterError,
    );

    state.queryStatus = 5;
    assert.throws(
      () => adapter.runQuery({ snapshotBytes: new Uint8Array(8), programBytes: ok, mode: QUERY_KERNEL_MODE.ALL }),
      (err) => err instanceof QueryCoreAdapterError && err.code === QUERY_CORE_ADAPTER_ERROR.QUERY_REJECTED && err.status === 5,
    );
    state.queryStatus = 0;
    state.resultCount = 0;
    assert.deepEqual(
      adapter.runQuery({ snapshotBytes: new Uint8Array(8), programBytes: ok, mode: QUERY_KERNEL_MODE.ALL }),
      [],
      'non-error zero-match query miss still returns [] normally',
    );
  } finally {
    adapter.dispose();
  }
  assert.equal(adapter.isDisposed, true, 'cleanup: adapter disposed');
  assert.throws(
    () => adapter.programFor('.after-dispose'),
    (err) => err instanceof QueryCoreAdapterError && err.code === QUERY_CORE_ADAPTER_ERROR.DISPOSED,
  );
});

test('M1166 query adapter creation and compile fallbacks fail closed with typed errors and causes', () => {
  const { ex } = makeQueryCore();
  assert.equal(createQueryCoreAdapter({ core: {} }), null, 'truly absent selector-query surface still reports null');
  assert.equal(resolveQueryCoreAdapter(null), null, 'unbound root resolves to null without throwing');

  const getterFault = new Error('entry getter exploded');
  const getterCore = { ...ex };
  Object.defineProperty(getterCore, 'air_style_selector_query', {
    configurable: true,
    get() { throw getterFault; },
  });
  assert.throws(
    () => createQueryCoreAdapter({ core: getterCore }),
    (err) => err instanceof QueryCoreAdapterError
      && err.code === QUERY_CORE_ADAPTER_ERROR.INVALID_EXPORTS
      && err.cause === getterFault
      && err.exportName === 'air_style_selector_query',
  );

  const abiFault = new Error('abi trap');
  const abiCore = { ...ex, air_style_selector_query_abi_version() { throw abiFault; } };
  assert.throws(
    () => createQueryCoreAdapter({ core: abiCore }),
    (err) => err instanceof QueryCoreAdapterError
      && err.code === QUERY_CORE_ADAPTER_ERROR.ABI_PROBE_FAILED
      && err.cause === abiFault,
  );

  const noParseEx = { ...ex };
  const noParseAdapter = createQueryCoreAdapter({ core: noParseEx });
  delete noParseEx.air_style_selector_parse;
  try {
    assert.throws(
      () => noParseAdapter.selectorKernelParser(),
      (err) => err instanceof QueryCoreAdapterError && err.code === QUERY_CORE_ADAPTER_ERROR.SELECTOR_PARSER_UNAVAILABLE,
    );
    assert.throws(
      () => noParseAdapter.compileSelector('.m1166-no-parser'),
      (err) => err instanceof QueryCoreAdapterError && err.code === QUERY_CORE_ADAPTER_ERROR.SELECTOR_PARSER_UNAVAILABLE,
    );
    assert.throws(
      () => noParseAdapter.parseSelectorList('.m1166-no-parser'),
      (err) => err instanceof QueryCoreAdapterError && err.code === QUERY_CORE_ADAPTER_ERROR.SELECTOR_PARSER_UNAVAILABLE,
    );
    assert.throws(
      () => noParseAdapter.parseSelectorGroup('.m1166-no-parser'),
      (err) => err instanceof QueryCoreAdapterError && err.code === QUERY_CORE_ADAPTER_ERROR.SELECTOR_PARSER_UNAVAILABLE,
    );
  } finally {
    noParseAdapter.dispose();
  }

  const prevProvider = getQueryKernelProvider();
  try {
    const providerFault = new QueryCoreAdapterError(QUERY_CORE_ADAPTER_ERROR.INVALID_CORE, 'provider boom');
    setQueryKernelProvider(() => { throw providerFault; });
    assert.throws(() => resolveQueryCoreAdapter(null), (err) => err === providerFault);
  } finally {
    setQueryKernelProvider(prevProvider);
  }
  assert.equal(getQueryKernelProvider(), prevProvider, 'cleanup: module query provider restored');
  assert.equal(resolveQueryCoreAdapter(null), null);
});

test('M1166 inline adapter creation and provider resolution fail closed with typed errors and cleanup', () => {
  const binding = makeInlineBinding();
  const memGetterFault = new Error('memory getter trap');
  const badMemBinding = { exports: binding.exports };
  Object.defineProperty(badMemBinding, 'memory', {
    configurable: true,
    get() { throw memGetterFault; },
  });
  assert.throws(
    () => createInlineCoreAdapter(badMemBinding),
    (err) => err instanceof InlineCoreAdapterError
      && err.code === INLINE_CORE_ADAPTER_ERROR.MEMORY_INVALID
      && err.cause === memGetterFault,
  );

  const abiFault = new Error('inline abi trap');
  const badAbi = makeInlineBinding({ air_style_inline_abi_version() { throw abiFault; } });
  assert.throws(
    () => createInlineCoreAdapter(badAbi),
    (err) => err instanceof InlineCoreAdapterError
      && err.code === INLINE_CORE_ADAPTER_ERROR.ABI_MISMATCH
      && err.cause === abiFault,
  );

  const prev = getInlineCoreAdapterProvider();
  try {
    const typedFault = new InlineCoreAdapterError(INLINE_CORE_ADAPTER_ERROR.KERNEL_ERROR, 'typed provider fault');
    setInlineCoreAdapterProvider(() => { throw typedFault; });
    assert.throws(() => resolveInlineCoreAdapter(), (err) => err === typedFault);

    const rawFault = new Error('raw provider fault');
    setInlineCoreAdapterProvider(() => { throw rawFault; });
    assert.throws(
      () => resolveInlineCoreAdapter(),
      (err) => err instanceof InlineCoreAdapterError
        && err.code === INLINE_CORE_ADAPTER_ERROR.INVALID_OPTIONS
        && err.cause === rawFault,
    );

    const brokenBinding = makeInlineBinding({ air_style_inline_parse_css_text: 123 });
    setInlineCoreAdapterProvider(brokenBinding);
    let firstErr = null;
    try {
      resolveInlineCoreAdapter();
    } catch (err) {
      firstErr = err;
    }
    assert.ok(firstErr instanceof InlineCoreAdapterError);
    assert.equal(firstErr.code, INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS);
    assert.throws(() => resolveInlineCoreAdapter(), (err) => err === firstErr);

    setInlineCoreAdapterProvider(() => null);
    assert.equal(resolveInlineCoreAdapter(), null, 'explicit null provider result is unbound, not a swallowed fault');
  } finally {
    setInlineCoreAdapterProvider(prev);
  }
  assert.equal(getInlineCoreAdapterProvider(), prev, 'cleanup: module inline provider restored');
});
