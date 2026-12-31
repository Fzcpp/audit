// M529: assembly document selector-query core provider lifecycle.
//
// 1. Auto feature-detect: an assembly constructed on the committed dist-v5
//    unified core (which carries the full selector-query surface) installs a
//    document query core provider; doc.querySelector/querySelectorAll and
//    element.matches/closest route through the real Rust selector-query kernel
//    and return the expected nodes. dispose() restores the previous provider.
// 2. Explicit options.queryCore binding installs the provider for the assembly
//    scope and restores the previous document provider on dispose.
// 3. Nested assemblies sharing one external document restore in LIFO order;
//    repeated dispose is idempotent and an out-of-order outer dispose never
//    clobbers the live inner provider.
// 4. Explicit queryCore: null leaves the document provider untouched (JS
//    matcher fallback stays in effect, kernel never called).
// 5. Fail-closed: a throwing provider propagates out of doc queries, a partial
//    explicit queryCore binding fails construction with AirAssemblyError, and a
//    complete surface with a wrong ABI throws QueryCoreAdapterError on the very
//    first query (document.mjs direct contract included).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import { createFakePlatform, createMockGL2 } from './helpers.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import {
  QUERY_CORE_ADAPTER_ERROR,
  QUERY_CORE_REQUIRED_EXPORTS,
  QueryCoreAdapterError,
  setQueryKernelProvider,
} from '../../src/air-vnode/query-core-adapter.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const EMPTY_RULES = bakeCssTextsToPrecompiledTable([]).bytes;
const QUERY_HTML = '<div id="a" class="box"><span class="item">x</span><p class="item">y</p></div><span class="item">z</span>';

let cachedCore = null;
function loadUnifiedCore() {
  if (cachedCore === null) {
    const buf = fs.readFileSync(path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm'));
    const wasmBytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
    cachedCore = loadCoreWasm({ wasmBytes, abi: 5 });
  }
  return cachedCore;
}

function testFontAsset() {
  return encodeFontAsset({
    unitsPerEm: 1000,
    fontSizePx: 1000,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 40,
    xHeightUnits: 500,
    faceIndex: 0,
    fontHash: 0x0badf00d,
    codePoints: [0x20, 0x41],
    advancesUnits: [250, 620],
    kernPairsUnits: [],
    coverageIntervals: [{ start: 0x20, end: 0x7e }],
  });
}

function wrapExportsSpy(realExports, counts) {
  const spied = {};
  for (const key of Object.keys(realExports)) {
    const value = realExports[key];
    if (typeof value !== 'function') {
      spied[key] = value;
      continue;
    }
    spied[key] = (...args) => {
      if (key === 'air_style_selector_query') counts.queries += 1;
      if (key === 'air_style_selector_parse') counts.parses += 1;
      return value.apply(realExports, args);
    };
  }
  return spied;
}

function spiedCore(core, counts) {
  return {
    ...core,
    exports: wrapExportsSpy(core.exports, counts),
    memory: core.memory,
  };
}

function makeAssemblyOptions(doc, core, extra = {}) {
  const platform = createFakePlatform({
    gl: createMockGL2({}),
    viewport: { width: 300, height: 200, dpr: 1 },
  });
  return {
    platform,
    doc,
    precompiledRules: EMPTY_RULES,
    styleKernelMode: 'kernel',
    renderPlanMode: 'kernel',
    fontAsset: testFontAsset(),
    unifiedCore: core,
    ...extra,
  };
}

function closeHandle(handle) {
  try {
    if (handle) handle.dispose();
  } catch (_disposeError) {
    // best-effort teardown
  }
}

function idsOf(nodes) {
  return [...nodes].map((node) => node.id);
}

test.afterEach(() => {
  setQueryKernelProvider(null);
});

// ---------------------------------------------------------------------------
// 1. Auto feature-detect on the committed dist-v5 core
// ---------------------------------------------------------------------------

test('M529 auto feature-detect binds the document query provider and routes queries through the Rust selector-query kernel', async () => {
  const core = loadUnifiedCore();
  for (const name of QUERY_CORE_REQUIRED_EXPORTS) {
    assert.equal(typeof core.exports[name], 'function', `dist-v5 exports ${name}`);
  }
  const counts = { queries: 0, parses: 0 };
  const wrapped = spiedCore(core, counts);
  const doc = buildDocumentFromHtml(QUERY_HTML);
  assert.equal(doc.getQueryCoreProvider(), null, 'fresh document has no query core provider');

  const handle = createAir1RuntimeAssembly(makeAssemblyOptions(doc, wrapped));
  try {
    const ready = await handle.ready;
    assert.equal(ready.ok, true, 'assembly on dist-v5 core is ready');
    assert.equal(typeof doc.getQueryCoreProvider(), 'function', 'auto feature-detect installed the document query provider');

    const before = counts.queries;
    const all = doc.querySelectorAll('.item');
    assert.deepEqual(idsOf(all), idsOf(doc.querySelectorAll('.item')), 'querySelectorAll stable across calls');
    assert.equal(all.length, 3, 'querySelectorAll(.item) finds all three items');
    assert.ok(counts.queries > before, 'doc.querySelectorAll called air_style_selector_query');
    assert.ok(counts.parses > 0, 'doc.querySelectorAll parsed through air_style_selector_parse');

    const beforeOne = counts.queries;
    const one = doc.querySelector('.box > p.item');
    assert.equal(one && one.tagName, 'P', 'doc.querySelector resolves the nested paragraph');
    assert.equal(one.textContent, 'y');
    assert.ok(counts.queries > beforeOne, 'doc.querySelector called air_style_selector_query');

    const beforeMatches = counts.queries;
    const box = doc.getElementById('a');
    const span = box.firstElementChild;
    assert.equal(span.matches('.box > .item'), true, 'element.matches true via kernel');
    assert.equal(span.matches('p.item'), false, 'element.matches false via kernel');
    assert.ok(counts.queries > beforeMatches, 'element.matches called air_style_selector_query');

    const beforeClosest = counts.queries;
    assert.strictEqual(span.closest('div.box'), box, 'element.closest returns the ancestor div');
    assert.strictEqual(span.closest('.missing'), null, 'element.closest misses cleanly');
    assert.ok(counts.queries > beforeClosest, 'element.closest called air_style_selector_query');

    const installed = doc.getQueryCoreProvider();
    assert.equal(typeof installed, 'function');
    const sourceA = installed();
    const sourceB = installed();
    assert.strictEqual(sourceA, sourceB, 'installed provider returns one stable core handle reference');
    assert.strictEqual(sourceA.exports, wrapped.exports, 'stable handle carries the resolved core exports');
    assert.strictEqual(sourceA.memory, core.memory, 'stable handle carries the resolved core memory');
  } finally {
    closeHandle(handle);
  }
  assert.equal(doc.getQueryCoreProvider(), null, 'dispose restores the previous (null) document provider');
});

// ---------------------------------------------------------------------------
// 2. Explicit queryCore binding + sentinel preservation
// ---------------------------------------------------------------------------

test('M529 explicit queryCore binding installs the provider and restores the previous document provider on dispose', async () => {
  const core = loadUnifiedCore();
  const counts = { queries: 0, parses: 0 };
  const wrappedExports = wrapExportsSpy(core.exports, counts);
  const binding = { exports: wrappedExports, memory: core.memory };
  const doc = buildDocumentFromHtml(QUERY_HTML);
  const sentinel = () => null;
  doc.setQueryCoreProvider(sentinel);

  const handle = createAir1RuntimeAssembly(makeAssemblyOptions(doc, core, { queryCore: binding }));
  try {
    await handle.ready;
    const installed = doc.getQueryCoreProvider();
    assert.notEqual(installed, sentinel, 'explicit queryCore binding replaced the sentinel provider');
    assert.equal(typeof installed, 'function', 'binding is installed as a stable provider function');
    const before = counts.queries;
    assert.equal(doc.querySelector('.item').tagName, 'SPAN');
    const all = doc.querySelectorAll('.item');
    assert.equal(all.length, 3, 'explicit queryCore binding finds all three items');
    assert.deepEqual([...all].map((n) => n.textContent), ['x', 'y', 'z'], 'querySelectorAll preserves document order');
    assert.ok(counts.queries > before, 'explicit queryCore binding routed queries to the kernel');
  } finally {
    closeHandle(handle);
  }
  assert.strictEqual(doc.getQueryCoreProvider(), sentinel, 'dispose restored the previous sentinel provider');

  // An explicit provider function is installed verbatim and restored on dispose.
  const doc2 = buildDocumentFromHtml(QUERY_HTML);
  const providerFn = () => core;
  const handle2 = createAir1RuntimeAssembly(makeAssemblyOptions(doc2, core, { queryCore: providerFn }));
  try {
    await handle2.ready;
    assert.strictEqual(doc2.getQueryCoreProvider(), providerFn, 'explicit provider function installed verbatim');
    assert.equal(doc2.querySelector('.item').tagName, 'SPAN');
  } finally {
    closeHandle(handle2);
  }
  assert.equal(doc2.getQueryCoreProvider(), null, 'provider function restored to null on dispose');
});

// ---------------------------------------------------------------------------
// 3. Nested LIFO restore, idempotent dispose, out-of-order dispose guard
// ---------------------------------------------------------------------------

test('M529 nested assemblies restore the document query provider in LIFO order and never clobber a live provider', async () => {
  const core = loadUnifiedCore();
  const sharedDoc = buildDocumentFromHtml(QUERY_HTML);
  const sentinel = () => null;
  sharedDoc.setQueryCoreProvider(sentinel);

  const outer = createAir1RuntimeAssembly(makeAssemblyOptions(sharedDoc, core, {
    queryCore: { exports: core.exports, memory: core.memory },
  }));
  let inner = null;
  try {
    await outer.ready;
    const outerInstalled = sharedDoc.getQueryCoreProvider();
    assert.equal(typeof outerInstalled, 'function');
    assert.notEqual(outerInstalled, sentinel, 'outer installed its own provider');

    inner = createAir1RuntimeAssembly(makeAssemblyOptions(sharedDoc, core, {
      queryCore: { exports: core.exports, memory: core.memory },
    }));
    await inner.ready;
    const innerInstalled = sharedDoc.getQueryCoreProvider();
    assert.equal(typeof innerInstalled, 'function');
    assert.notEqual(innerInstalled, outerInstalled, 'inner installed a distinct provider');
    assert.equal(sharedDoc.querySelector('.item').tagName, 'SPAN');

    inner.dispose();
    assert.strictEqual(sharedDoc.getQueryCoreProvider(), outerInstalled, 'inner dispose restored the outer provider');
    // Idempotent second dispose keeps the outer provider intact.
    inner.dispose();
    assert.strictEqual(sharedDoc.getQueryCoreProvider(), outerInstalled, 'second inner dispose is idempotent');
    inner = null;
    assert.equal(sharedDoc.querySelector('.item').tagName, 'SPAN', 'queries still work on the restored outer provider');
  } finally {
    if (inner) closeHandle(inner);
    closeHandle(outer);
  }
  assert.strictEqual(sharedDoc.getQueryCoreProvider(), sentinel, 'outer dispose restored the original sentinel');

  // Out-of-order dispose: outer disposed while inner is still alive must not
  // clobber the inner provider; the inner dispose then restores safely.
  const doc2 = buildDocumentFromHtml(QUERY_HTML);
  const outer2 = createAir1RuntimeAssembly(makeAssemblyOptions(doc2, core, {
    queryCore: { exports: core.exports, memory: core.memory },
  }));
  let inner2 = null;
  try {
    await outer2.ready;
    inner2 = createAir1RuntimeAssembly(makeAssemblyOptions(doc2, core, {
      queryCore: { exports: core.exports, memory: core.memory },
    }));
    await inner2.ready;
    const innerInstalled = doc2.getQueryCoreProvider();
    outer2.dispose();
    assert.strictEqual(doc2.getQueryCoreProvider(), innerInstalled, 'out-of-order outer dispose left the inner provider in place');
    assert.equal(doc2.querySelector('.item').tagName, 'SPAN', 'inner provider still serves queries after outer dispose');
    inner2.dispose();
    inner2 = null;
    assert.equal(typeof doc2.getQueryCoreProvider(), 'function', 'inner dispose restored the outer provider closure');
    assert.equal(doc2.querySelector('.item').tagName, 'SPAN', 'queries still work after inner dispose');
  } finally {
    if (inner2) closeHandle(inner2);
    closeHandle(outer2);
  }
});

// ---------------------------------------------------------------------------
// 4. Explicit queryCore: null leaves the document provider untouched
// ---------------------------------------------------------------------------

test('M529 explicit queryCore: null leaves the document provider untouched and keeps the JS fallback', async () => {
  const core = loadUnifiedCore();
  const counts = { queries: 0, parses: 0 };
  const wrapped = spiedCore(core, counts);
  const doc = buildDocumentFromHtml(QUERY_HTML);
  const oracleDoc = buildDocumentFromHtml(QUERY_HTML);

  const handle = createAir1RuntimeAssembly(makeAssemblyOptions(doc, wrapped, { queryCore: null }));
  try {
    await handle.ready;
    assert.equal(doc.getQueryCoreProvider(), null, 'explicit queryCore: null did not install a provider');
    assert.deepEqual(idsOf(doc.querySelectorAll('.item')), idsOf(oracleDoc.querySelectorAll('.item')));
    assert.equal(doc.querySelector('.box > p.item').textContent, 'y');
    assert.equal(counts.queries, 0, 'JS matcher fallback used without kernel calls');
    assert.equal(counts.parses, 0, 'JS selector parser used without kernel parse calls');
  } finally {
    closeHandle(handle);
  }
  assert.equal(doc.getQueryCoreProvider(), null, 'provider remains null after dispose');
});

// ---------------------------------------------------------------------------
// 5. Fail-closed: throwing provider, partial binding, wrong ABI on first query
// ---------------------------------------------------------------------------

test('M529 a throwing queryCore provider propagates out of document queries instead of falling back', async () => {
  const core = loadUnifiedCore();
  const doc = buildDocumentFromHtml(QUERY_HTML);
  const boom = new Error('boom-query-core');
  const handle = createAir1RuntimeAssembly(makeAssemblyOptions(doc, core, {
    queryCore: () => { throw boom; },
  }));
  try {
    await handle.ready;
    assert.throws(() => doc.querySelector('.item'), (err) => err === boom, 'doc.querySelector propagates the provider error');
    assert.throws(() => doc.querySelectorAll('.item'), (err) => err === boom, 'doc.querySelectorAll propagates the provider error');
    assert.throws(() => doc.getElementById('a').matches('.item'), (err) => err === boom, 'element.matches propagates the provider error');
  } finally {
    closeHandle(handle);
  }
  assert.equal(doc.getQueryCoreProvider(), null, 'throwing provider restored to null on dispose');
});

test('M529 an explicit queryCore binding without the full selector-query surface fails construction with AirAssemblyError', () => {
  const core = loadUnifiedCore();
  const doc = buildDocumentFromHtml(QUERY_HTML);
  const partial = { air_style_selector_query: core.exports.air_style_selector_query, air_style_input_ensure: core.exports.air_style_input_ensure };
  assert.throws(
    () => createAir1RuntimeAssembly(makeAssemblyOptions(doc, core, { queryCore: partial })),
    (err) => err && err.name === 'AirAssemblyError' && err.code === AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
    'partial explicit queryCore binding fails closed at construction',
  );
  assert.equal(doc.getQueryCoreProvider(), null, 'failed construction installed no provider');
  assert.throws(
    () => createAir1RuntimeAssembly(makeAssemblyOptions(doc, core, { queryCore: 42 })),
    (err) => err && err.name === 'AirAssemblyError' && err.code === AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
    'non-object explicit queryCore fails closed at construction',
  );
  assert.equal(doc.getQueryCoreProvider(), null, 'failed construction left the document provider untouched');
});

test('M529 a construction failure at the queryCore binding rolls back earlier provider installs and leaves the document untouched', () => {
  const core = loadUnifiedCore();
  const doc = buildDocumentFromHtml(QUERY_HTML);
  const sentinel = () => null;
  doc.setQueryCoreProvider(sentinel);
  const partial = { air_style_selector_query: core.exports.air_style_selector_query };
  assert.throws(
    () => createAir1RuntimeAssembly(makeAssemblyOptions(doc, core, {
      inlineCore: { exports: core.exports, memory: core.memory },
      queryCore: partial,
    })),
    (err) => err && err.name === 'AirAssemblyError' && err.code === AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
    'invalid queryCore binding fails construction with typed AirAssemblyError',
  );
  assert.strictEqual(doc.getQueryCoreProvider(), sentinel, 'document query provider untouched after failed construction');
});

test('M529 a complete surface with a wrong query ABI fails closed on the first query and on every later query', async () => {
  const core = loadUnifiedCore();
  const wrongAbi = wrapExportsSpy(core.exports, { queries: 0, parses: 0 });
  wrongAbi.air_style_selector_query_abi_version = () => 7;
  const doc = buildDocumentFromHtml(QUERY_HTML);
  const handle = createAir1RuntimeAssembly(makeAssemblyOptions(doc, core, {
    queryCore: { exports: wrongAbi, memory: core.memory },
  }));
  const isAbiError = (err) => err instanceof QueryCoreAdapterError
    && err.code === QUERY_CORE_ADAPTER_ERROR.QUERY_ABI_VERSION_MISMATCH;
  try {
    await handle.ready;
    assert.throws(() => doc.querySelector('.item'), isAbiError, 'first query fails closed immediately');
    assert.throws(() => doc.querySelector('.item'), isAbiError, 'second query fails closed again');
    assert.throws(() => doc.getElementById('a').matches('.item'), isAbiError, 'element.matches fails closed');
  } finally {
    closeHandle(handle);
  }
  assert.equal(doc.getQueryCoreProvider(), null, 'invalid-surface provider restored to null on dispose');
});

test('M529 VirtualDocument direct contract: provider throw and invalid surface fail closed on the first query', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = QUERY_HTML;
  const boom = new Error('boom-direct');
  doc.setQueryCoreProvider(() => { throw boom; });
  assert.throws(() => doc.querySelector('.item'), (err) => err === boom, 'provider throw propagates immediately');
  assert.throws(() => doc.querySelector('.item'), (err) => err === boom, 'provider throw propagates on retry');
  assert.strictEqual(doc.getQueryCoreProvider() instanceof Function, true, 'getQueryCoreProvider returns the installed provider');
  doc.setQueryCoreProvider(null);
  assert.equal(doc.querySelector('.item').tagName, 'SPAN', 'clearing the provider restores the JS matcher fallback');
  assert.equal(doc.getQueryCoreProvider(), null);

  // Present-but-invalid complete surface: the very first query throws (no
  // silent JS-matcher run on the first call).
  const core = loadUnifiedCore();
  const wrongAbi = wrapExportsSpy(core.exports, { queries: 0, parses: 0 });
  wrongAbi.air_style_selector_abi_version = () => 9;
  doc.setQueryCoreProvider({ exports: wrongAbi, memory: core.memory });
  const isAbiError = (err) => err instanceof QueryCoreAdapterError
    && err.code === QUERY_CORE_ADAPTER_ERROR.SELECTOR_ABI_VERSION_MISMATCH;
  assert.throws(() => doc.querySelector('.item'), isAbiError, 'first query throws on invalid surface');
  assert.throws(() => doc.querySelector('.item'), isAbiError, 'later queries throw on invalid surface');
  doc.setQueryCoreProvider(null);
});
