/**
 * M533 query kernel-first (air-vnode): when a query core adapter is bound
 * (document `setQueryCoreProvider` / module `setQueryKernelProvider`) every
 * public selector entry point (querySelector/querySelectorAll, element
 * querySelector/querySelectorAll/matches/closest, getElementsBy* collect
 * walks) must execute the Rust selector-query kernel (`air_style_selector_query`
 * over the committed dist-v5 `crates/audit-core/dist-v5/audit_core.wasm`) —
 * including single `#id` and bare-tag selectors that previously took JS
 * fast paths. Kernel-path failures while bound fail closed with typed errors
 * (never a silent JS-walk fallback), partial selector-query surfaces throw
 * QueryCoreAdapterError, and truly unbound documents keep the JS oracle.
 */
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import {
  SelectorSyntaxError,
  closestMatch,
  collectElements,
  collectMatchingElements,
  matchesElement,
  queryAll,
  queryOne,
} from '../../src/air-vnode/query.mjs';
import {
  QUERY_CORE_ADAPTER_ERROR,
  QUERY_CORE_REQUIRED_EXPORTS,
  QueryCoreAdapterError,
  createQueryCoreAdapter,
  resolveQueryCoreAdapter,
  setQueryKernelProvider,
} from '../../src/air-vnode/query-core-adapter.mjs';
import { Vq1EncodeError } from '../../src/air-vnode/vq1-encode.mjs';

const CORE_V5_PATH = fileURLToPath(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url));

let coreV5Promise = null;
function loadCoreV5() {
  if (coreV5Promise === null) {
    coreV5Promise = fs.readFile(CORE_V5_PATH).then((bytes) => {
      const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      return WebAssembly.instantiate(buf, {}).then((inst) => inst.instance.exports);
    });
  }
  return coreV5Promise;
}

afterEach(() => {
  setQueryKernelProvider(null);
});

const HTML = [
  '<div id="root" class="wrap item">',
  '  <ul id="list">',
  '    <li id="a" class="item card" data-n="1">one</li>',
  '    <li id="b" class="card" data-n="2">two</li>',
  '    <li id="c" class="item card" data-n="3">three</li>',
  '  </ul>',
  '  <div id="deep" class="item">',
  '    <span id="deep-span" class="card" data-x="1">deep</span>',
  '  </div>',
  '</div>',
].join('');

function buildDoc() {
  const doc = createVirtualDocument();
  doc.body.innerHTML = HTML;
  return doc;
}

/** Wrap the real wasm exports table with spies for the selector-query kernel. */
function spyExports(realExports, counts) {
  const wrapped = {};
  for (const key of Object.keys(realExports)) {
    const value = realExports[key];
    if (typeof value === 'function') {
      wrapped[key] = (...args) => {
        if (key === 'air_style_selector_query') counts.queries += 1;
        else if (key === 'air_style_selector_query_program_ensure') counts.programEnsures += 1;
        else if (key === 'air_style_selector_parse') counts.parses += 1;
        return value.apply(realExports, args);
      };
    } else {
      wrapped[key] = value;
    }
  }
  return wrapped;
}

function idsOf(list) {
  return [...list].map((el) => el.id);
}

test('M533 kernel-first: #id / bare-tag / class / compound / nth selectors all execute air_style_selector_query on committed dist-v5', async () => {
  const realExports = await loadCoreV5();
  const doc = buildDoc();
  const counts = { queries: 0, programEnsures: 0, parses: 0 };
  const spy = spyExports(realExports, counts);
  doc.setQueryCoreProvider({ exports: spy, memory: realExports.memory });

  const liA = doc.getElementById('a');
  const liB = doc.getElementById('b');
  const deepSpan = doc.getElementById('deep-span');
  const root = doc.getElementById('root');

  // Each public selector entry point: expected result + must increment the
  // kernel air_style_selector_query spy (no JS #id / bare-tag / idList shortcut).
  const cases = [
    { label: 'querySelector #a', run: () => doc.querySelector('#a'), expected: liA },
    { label: 'querySelector div', run: () => doc.querySelector('div'), expected: root },
    { label: 'querySelector .item', run: () => doc.querySelector('.item'), expected: root },
    { label: 'querySelector div.item > span[data-x=\'1\']', run: () => doc.querySelector('div.item > span[data-x=\'1\']'), expected: deepSpan },
    { label: 'querySelector ul li:nth-child(2)', run: () => doc.querySelector('ul li:nth-child(2)'), expected: liB },
    { label: 'querySelectorAll #a', run: () => doc.querySelectorAll('#a'), expected: [liA] },
    { label: 'querySelectorAll div', run: () => doc.querySelectorAll('div'), expected: [root, doc.getElementById('deep')] },
    { label: 'querySelectorAll .item', run: () => doc.querySelectorAll('.item'), expected: [root, liA, doc.getElementById('c'), doc.getElementById('deep')] },
    { label: 'querySelectorAll div.item > span[data-x=\'1\']', run: () => doc.querySelectorAll('div.item > span[data-x=\'1\']'), expected: [deepSpan] },
    { label: 'querySelectorAll ul li:nth-child(2)', run: () => doc.querySelectorAll('ul li:nth-child(2)'), expected: [liB] },
    { label: 'element.querySelector #b', run: () => doc.getElementById('list').querySelector('#b'), expected: liB },
    { label: 'element.querySelectorAll li', run: () => doc.getElementById('list').querySelectorAll('li'), expected: [liA, liB, doc.getElementById('c')] },
    { label: 'el.matches #a', run: () => liA.matches('#a'), expected: true },
    { label: 'el.matches div.item > span[data-x=\'1\']', run: () => deepSpan.matches('div.item > span[data-x=\'1\']'), expected: true },
    { label: 'el.closest #root', run: () => liA.closest('#root'), expected: root },
    { label: 'el.closest div.item', run: () => deepSpan.closest('div.item'), expected: doc.getElementById('deep') },
  ];

  for (const entry of cases) {
    const before = counts.queries;
    const got = entry.run();
    assert.ok(counts.queries > before, `${entry.label}: air_style_selector_query spy must increase (kernel-first, no JS fast path)`);
    if (Array.isArray(entry.expected)) {
      assert.deepEqual(idsOf(got), idsOf(entry.expected), `${entry.label}: exact element nodes`);
    } else {
      assert.strictEqual(got, entry.expected, `${entry.label}: exact element node`);
    }
  }
  assert.ok(counts.programEnsures > 0, 'air_style_selector_query_program_ensure spy exercised');
  assert.ok(counts.parses > 0, 'air_style_selector_parse spy exercised (kernel selector parsing)');
});

test('M533 kernel-first: module-level helpers (queryOne/queryAll/matchesElement/closestMatch/collect) route through the kernel and keep return shapes', async () => {
  const realExports = await loadCoreV5();
  const doc = buildDoc();
  const counts = { queries: 0, programEnsures: 0, parses: 0 };
  doc.setQueryCoreProvider({ exports: spyExports(realExports, counts), memory: realExports.memory });
  const root = doc.getElementById('root');
  const list = doc.getElementById('list');
  const liA = doc.getElementById('a');
  const liB = doc.getElementById('b');

  let before = counts.queries;
  const all = queryAll(root, '#a, #b', true);
  assert.ok(Array.isArray(all), 'queryAll returns an array-shaped NodeList');
  assert.equal(typeof all.item, 'function', 'queryAll result keeps NodeList item()');
  assert.deepEqual(idsOf(all), ['a', 'b']);
  assert.ok(counts.queries > before, 'queryAll used the kernel');

  before = counts.queries;
  assert.strictEqual(queryOne(doc, '#b', true), liB, 'queryOne #id uses the kernel');
  assert.ok(counts.queries > before, 'queryOne #id used the kernel');
  before = counts.queries;
  assert.strictEqual(queryOne(root, 'div', true), root, 'queryOne bare tag uses the kernel');
  assert.ok(counts.queries > before, 'queryOne bare tag used the kernel');

  before = counts.queries;
  assert.equal(matchesElement(liA, '#a'), true, 'matchesElement #id uses the kernel');
  assert.ok(counts.queries > before, 'matchesElement #id used the kernel');

  before = counts.queries;
  assert.strictEqual(closestMatch(liA, '#root'), root, 'closestMatch #id uses the kernel');
  assert.ok(counts.queries > before, 'closestMatch #id used the kernel');

  before = counts.queries;
  const collected = collectElements(list, false);
  assert.deepEqual(idsOf(collected), ['a', 'b', 'c']);
  assert.ok(counts.queries > before, 'collectElements uses the kernel * walk');

  before = counts.queries;
  const matched = collectMatchingElements(list, false, (el) => el.id === 'b');
  assert.deepEqual(idsOf(matched), ['b']);
  assert.ok(counts.queries > before, 'collectMatchingElements uses the kernel * walk');

  before = counts.queries;
  assert.deepEqual(idsOf(doc.getElementsByTagName('li')), ['a', 'b', 'c']);
  assert.deepEqual(idsOf(doc.getElementsByClassName('card')), ['a', 'b', 'c', 'deep-span']);
  assert.ok(counts.queries > before, 'getElementsBy* collect walks use the kernel');
});

test('M533 kernel-first: bound kernel failures fail closed with typed errors (no silent JS-walk fallback)', async () => {
  const realExports = await loadCoreV5();
  const doc = buildDoc();
  doc.setQueryCoreProvider({ exports: realExports, memory: realExports.memory });

  // Foreign element shape inside the queried tree: encodeVq1Snapshot reports
  // unsupported => typed QueryCoreAdapterError (never the JS walk).
  const root = doc.getElementById('root');
  const fakeChild = { nodeType: 1, parentNode: root, childNodes: [] };
  root.childNodes.push(fakeChild);
  const isSnapshotError = (err) => err instanceof QueryCoreAdapterError
    && err.code === QUERY_CORE_ADAPTER_ERROR.INVALID_ARGUMENT;
  assert.throws(() => doc.querySelectorAll('li'), isSnapshotError, 'querySelectorAll foreign node fails closed');
  assert.throws(() => doc.querySelector('#a'), isSnapshotError, 'querySelector #a foreign node fails closed');
  assert.throws(() => doc.getElementById('a').matches('li'), isSnapshotError, 'matches foreign node fails closed');
  assert.throws(() => doc.getElementById('a').closest('div'), isSnapshotError, 'closest foreign node fails closed');
  assert.throws(() => collectElements(root, false), isSnapshotError, 'collectElements foreign node fails closed');
  assert.throws(() => collectMatchingElements(root, false, () => true), isSnapshotError, 'collectMatchingElements foreign node fails closed');
  root.childNodes.pop();

  // A selector the kernel parser cannot represent (unpaired surrogate) fails
  // closed with QueryCoreAdapterError instead of falling back to JS parsing.
  const isUnrepresentable = (err) => err instanceof QueryCoreAdapterError
    && err.code === QUERY_CORE_ADAPTER_ERROR.SELECTOR_PARSE_FAILED;
  assert.throws(() => doc.querySelector('#\uD800'), isUnrepresentable, 'unrepresentable selector fails closed');
  assert.throws(() => doc.querySelectorAll('#\uD800'), isUnrepresentable);
  assert.throws(() => doc.getElementById('a').matches('#\uD800'), isUnrepresentable);

  // Kernel syntax errors still map to SelectorSyntaxError (typed, no JS fallback).
  const isSyntaxError = (err) => err instanceof SelectorSyntaxError
    && err.code === 'ERR_SELECTOR_SYNTAX' && err.name === 'SelectorSyntaxError';
  for (const sel of ['', 'div >', 'div:is()', '[a=]']) {
    assert.throws(() => doc.querySelector(sel), isSyntaxError, `querySelector(${JSON.stringify(sel)})`);
    assert.throws(() => doc.querySelectorAll(sel), isSyntaxError, `querySelectorAll(${JSON.stringify(sel)})`);
    assert.throws(() => doc.getElementById('a').matches(sel), isSyntaxError, `matches(${JSON.stringify(sel)})`);
    assert.throws(() => doc.getElementById('a').closest(sel), isSyntaxError, `closest(${JSON.stringify(sel)})`);
  }

  // Encode capacity failures surface as Vq1EncodeError (typed), never JS fallback.
  const tiny = createVirtualDocument();
  tiny.body.innerHTML = '<div id="x"><span id="y"></span></div>';
  tiny.setQueryCoreProvider({ exports: realExports, memory: realExports.memory });
  const host = tiny.getElementById('x');
  // A genuine element whose tagName read throws a Vq1EncodeError forces the
  // encoder failure path while the kernel adapter is bound.
  Object.defineProperty(host, 'tagName', {
    configurable: true,
    get() { throw new Vq1EncodeError('boom', 'ERR_VQ1_LIMIT'); },
  });
  assert.throws(() => tiny.querySelectorAll('span'), Vq1EncodeError, 'Vq1EncodeError propagates when bound');
  delete host.tagName;
});

test('M533 query-core-adapter: partial selector-query surface throws INVALID_EXPORTS; absent surface (dist-v4-like / selector-parse-only) returns null', async () => {
  const realExports = await loadCoreV5();

  // Absent surface: only the shared air_style_input_ensure (like dist-v4) or
  // selector-parse-only exports => null (documented absent contract, JS oracle).
  assert.equal(createQueryCoreAdapter({ core: { air_style_input_ensure: realExports.air_style_input_ensure } }), null);
  const parseOnly = {};
  for (const key of Object.keys(realExports)) {
    if (key.startsWith('air_style_selector_') && !key.startsWith('air_style_selector_query')) {
      parseOnly[key] = realExports[key];
    }
  }
  parseOnly.air_style_input_ensure = realExports.air_style_input_ensure;
  assert.equal(createQueryCoreAdapter({ core: parseOnly }), null, 'selector-parse-only core resolves to null');

  // Partial selector-query surface: entry present but required exports missing
  // or non-callable => typed QueryCoreAdapterError INVALID_EXPORTS.
  const partialMissing = { air_style_selector_query: realExports.air_style_selector_query };
  assert.throws(
    () => createQueryCoreAdapter({ core: partialMissing }),
    (err) => err instanceof QueryCoreAdapterError
      && err.code === QUERY_CORE_ADAPTER_ERROR.INVALID_EXPORTS
      && Array.isArray(err.missing)
      && err.missing.includes('air_style_selector_query_result_ptr')
      && err.present > 0
      && err.required === QUERY_CORE_REQUIRED_EXPORTS.length,
  );
  const partialNonCallable = { ...realExports };
  partialNonCallable.air_style_selector_query_result_ptr = 42;
  assert.throws(
    () => createQueryCoreAdapter({ core: partialNonCallable }),
    (err) => err instanceof QueryCoreAdapterError
      && err.code === QUERY_CORE_ADAPTER_ERROR.INVALID_EXPORTS
      && Array.isArray(err.nonCallable)
      && err.nonCallable.includes('air_style_selector_query_result_ptr'),
  );
  // Missing exactly one of the 14 required exports (entry present) also throws.
  const oneMissing = { ...realExports };
  delete oneMissing.air_style_selector_query_result_ptr;
  assert.throws(
    () => createQueryCoreAdapter({ core: oneMissing }),
    (err) => err instanceof QueryCoreAdapterError
      && err.code === QUERY_CORE_ADAPTER_ERROR.INVALID_EXPORTS,
  );

  // Complete surface still builds an adapter.
  const adapter = createQueryCoreAdapter({ core: { exports: realExports, memory: realExports.memory } });
  assert.ok(adapter);
  adapter.dispose();

  // A document bound to a partial surface fails closed on query.
  const doc = buildDoc();
  doc.setQueryCoreProvider(partialMissing);
  assert.throws(
    () => doc.querySelector('li'),
    (err) => err instanceof QueryCoreAdapterError
      && err.code === QUERY_CORE_ADAPTER_ERROR.INVALID_EXPORTS,
  );
  assert.throws(
    () => doc.querySelectorAll('li'),
    (err) => err instanceof QueryCoreAdapterError
      && err.code === QUERY_CORE_ADAPTER_ERROR.INVALID_EXPORTS,
  );
  doc.setQueryCoreProvider(null);
});

test('M533 query-core-adapter: module provider throwing / invalid binding fails closed; null provider/result returns null; document provider takes precedence', async () => {
  const realExports = await loadCoreV5();
  const doc = buildDoc();

  // null provider => unbound => adapter null, JS oracle runs.
  setQueryKernelProvider(null);
  assert.equal(resolveQueryCoreAdapter(doc), null);
  assert.deepEqual(idsOf(doc.querySelectorAll('li.card')), ['a', 'b', 'c']);

  // Throwing provider => typed QueryCoreAdapterError (never a silent null).
  setQueryKernelProvider(() => { throw new Error('core not ready'); });
  try {
    assert.throws(
      () => resolveQueryCoreAdapter(doc),
      (err) => err instanceof QueryCoreAdapterError
        && err.code === QUERY_CORE_ADAPTER_ERROR.INVALID_CORE
        && err.reason === 'provider-throw',
    );
    assert.throws(
      () => doc.querySelectorAll('li.card'),
      (err) => err instanceof QueryCoreAdapterError
        && err.code === QUERY_CORE_ADAPTER_ERROR.INVALID_CORE,
    );
    assert.throws(
      () => doc.querySelector('#a'),
      (err) => err instanceof QueryCoreAdapterError
        && err.code === QUERY_CORE_ADAPTER_ERROR.INVALID_CORE,
    );
  } finally {
    setQueryKernelProvider(null);
  }

  // Provider returning an invalid non-object binding => typed error.
  setQueryKernelProvider(() => 'not-a-core');
  try {
    assert.throws(
      () => resolveQueryCoreAdapter(doc),
      (err) => err instanceof QueryCoreAdapterError
        && err.code === QUERY_CORE_ADAPTER_ERROR.INVALID_CORE
        && err.reason === 'provider-binding',
    );
  } finally {
    setQueryKernelProvider(null);
  }

  // Provider returning null => unbound => null adapter (JS oracle).
  setQueryKernelProvider(() => null);
  try {
    assert.equal(resolveQueryCoreAdapter(doc), null);
    assert.deepEqual(idsOf(doc.querySelectorAll('li.card')), ['a', 'b', 'c']);
  } finally {
    setQueryKernelProvider(null);
  }

  // Module provider with a real core routes queries through the kernel and
  // the document provider still takes precedence when both are bound.
  const moduleCounts = { queries: 0, programEnsures: 0, parses: 0 };
  const docCounts = { queries: 0, programEnsures: 0, parses: 0 };
  setQueryKernelProvider({ exports: spyExports(realExports, moduleCounts), memory: realExports.memory });
  try {
    const before = moduleCounts.queries;
    assert.deepEqual(idsOf(doc.querySelectorAll('li.card')), ['a', 'b', 'c']);
    assert.ok(moduleCounts.queries > before, 'module provider used when document has no provider');

    const beforeModule = moduleCounts.queries;
    doc.setQueryCoreProvider({ exports: spyExports(realExports, docCounts), memory: realExports.memory });
    assert.deepEqual(idsOf(doc.querySelectorAll('li.card')), ['a', 'b', 'c']);
    assert.ok(docCounts.queries > 0, 'document provider used');
    assert.equal(moduleCounts.queries, beforeModule, 'document provider takes precedence');
    doc.setQueryCoreProvider(null);
  } finally {
    setQueryKernelProvider(null);
  }
});

test('M533 unbound document keeps the JS oracle (dist-v4-like core without selector-query returns null adapter)', async () => {
  const realExports = await loadCoreV5();
  const doc = buildDoc();

  // No provider at all: JS oracle fast paths still work (existing unit callers).
  assert.strictEqual(doc.querySelector('#a'), doc.getElementById('a'));
  assert.strictEqual(doc.querySelector('li'), doc.getElementById('a'));
  assert.deepEqual(idsOf(doc.querySelectorAll('li.card')), ['a', 'b', 'c']);
  assert.equal(doc.getElementById('a').matches('#a'), true);
  assert.strictEqual(doc.getElementById('a').closest('#root'), doc.getElementById('root'));

  // dist-v4-like core surface (only shared air_style_input_ensure): adapter
  // resolves to null and the JS oracle stays in effect with identical results.
  doc.setQueryCoreProvider({ air_style_input_ensure: realExports.air_style_input_ensure });
  assert.equal(resolveQueryCoreAdapter(doc), null);
  assert.strictEqual(doc.querySelector('#a'), doc.getElementById('a'));
  assert.strictEqual(doc.querySelector('li'), doc.getElementById('a'));
  assert.deepEqual(idsOf(doc.querySelectorAll('li.card')), ['a', 'b', 'c']);
  assert.equal(doc.getElementById('a').matches('#a'), true);
  assert.strictEqual(doc.getElementById('a').closest('#root'), doc.getElementById('root'));
  doc.setQueryCoreProvider(null);
});
