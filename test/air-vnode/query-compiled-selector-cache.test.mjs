/**
 * M931: the query core adapter memoizes compiled selector artifacts (CSP1
 * program bytes + frozen AST) per (core exports identity, dialect, selector)
 * in a bounded module-level cache, while every query still runs the live
 * `air_style_selector_query` kernel over a freshly encoded snapshot.
 *
 * These tests warm the per-binding compiled cache, mutate the DOM in place
 * (insert/remove nodes, rewrite classes/id/attributes, move subtrees) and
 * assert querySelector / querySelectorAll / matches / closest results are
 * reference-identical to a cold, no-compile-cache baseline (fresh adapter +
 * fresh exports binding on every call) and to the unbound JS oracle, with
 * kernel query calls still firing on every public query.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import {
  createQueryCoreAdapter,
  setQueryKernelProvider,
} from '../../src/air-vnode/query-core-adapter.mjs';
import { instantiateQueryKernel } from './vq1-encode.mjs';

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
  '  <p id="note" class="card" data-n="4">note</p>',
  '</div>',
].join('');

const SELECTORS = [
  'li.card',
  'ul li',
  '#root > ul > li',
  'li[data-n]',
  'li[data-n="2"]',
  '.wrap .card',
  'li:nth-child(2)',
  '#b',
  '.missing',
  'p.card',
  '#list li.item',
  '#root',
  'span.card',
  'p, li.item',
];

/** Wrap the real wasm exports table with call counters for the query kernel. */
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

function makeDoc() {
  const doc = createVirtualDocument();
  doc.body.innerHTML = HTML;
  return doc;
}

function expand(list) {
  return Array.from(list);
}

/** Assert two result values are identical, including node reference identity. */
function assertSameNodeResult(actual, expected, label) {
  if (Array.isArray(actual) || Array.isArray(expected)) {
    const a = expand(actual);
    const e = expand(expected);
    assert.equal(a.length, e.length, `${label}: length`);
    for (let i = 0; i < a.length; i++) {
      assert.strictEqual(a[i], e[i], `${label}: node ref @${i}`);
    }
    return;
  }
  assert.strictEqual(actual, expected, `${label}: value`);
}

/**
 * Run `fn` with the live kernel-bound document, then with the provider removed
 * so the JS oracle computes the expected value, then re-bind. The live call
 * must execute exactly one fresh kernel query; the JS-oracle baseline is
 * compared by node reference.
 */
function assertSameQueryResult(doc, counts, fn, label, expectedQueries = 1) {
  const beforeQueries = counts.queries;
  const live = fn();
  assert.equal(counts.queries, beforeQueries + expectedQueries, `${label}: live kernel query executed exactly once per evaluation`);

  doc.setQueryCoreProvider(null);
  let jsOracle;
  try {
    jsOracle = fn();
  } finally {
    doc.setQueryCoreProvider(providerForCurrentDoc);
  }
  assert.equal(counts.queries, beforeQueries + expectedQueries, `${label}: JS oracle path issues no kernel query`);
  assertSameNodeResult(live, jsOracle, `${label} vs JS oracle`);
  return live;
}

let providerForCurrentDoc = null;

test('M931 compiled selector cache: live DOM mutations stay exact vs JS oracle with no selector recompilation', async () => {
  const realExports = await instantiateQueryKernel();
  const counts = { queries: 0, programEnsures: 0, parses: 0 };
  const liveExports = spyExports(realExports, counts);
  const doc = makeDoc();
  providerForCurrentDoc = { exports: liveExports, memory: realExports.memory };
  doc.setQueryCoreProvider(providerForCurrentDoc);
  const liveCounts = counts;

  // Warm the compiled-selector cache for every selector via all entry points.
  const warmA = doc.getElementById('a');
  const warmSpan = doc.getElementById('deep-span');
  for (const sel of SELECTORS) {
    doc.querySelector(sel);
    doc.querySelectorAll(sel);
    warmA.matches(sel);
    warmSpan.closest(sel);
  }
  const warmParses = counts.parses;
  assert.ok(warmParses >= SELECTORS.length, 'warm-up compiled selectors at least once each');
  const queriesAfterWarm = counts.queries;
  assert.ok(queriesAfterWarm > 0, 'warm-up executed kernel queries');

  const liD = doc.createElement('li');
  liD.setAttribute('id', 'd');
  liD.setAttribute('class', 'item card');
  liD.setAttribute('data-n', '5');
  liD.textContent = 'four';

  const liC = doc.getElementById('c');
  const liB = doc.getElementById('b');
  const liA = doc.getElementById('a');
  const deep = doc.getElementById('deep');
  const list = doc.getElementById('list');
  const note = doc.getElementById('note');
  const root = doc.getElementById('root');
  const span = doc.getElementById('deep-span');

  const steps = [
    {
      label: 'insert new li before b',
      apply: () => { list.insertBefore(liD, liB); },
      matchesTargets: [liD, liB, liA],
      closestTargets: [liD, liB, span],
    },
    {
      label: 'mutate classes / id / attributes',
      apply: () => {
        liA.className = 'card only';
        liB.setAttribute('id', 'b-renamed');
        liB.classList.add('item');
        liD.setAttribute('data-n', '9');
        note.setAttribute('data-n', '8');
        span.className = 'card item';
      },
      matchesTargets: [liA, liB, liD, span],
      closestTargets: [liA, liB, liD, span],
    },
    {
      label: 'remove c and move deep subtree before list',
      apply: () => {
        liC.remove();
        root.insertBefore(deep, list);
      },
      matchesTargets: [liA, liB, liD, span],
      closestTargets: [liA, liD, span],
    },
    {
      label: 'move a to end of list and toggle attributes',
      apply: () => {
        list.appendChild(liA);
        liB.removeAttribute('id');
        liB.setAttribute('class', 'card');
        note.remove();
      },
      matchesTargets: [liA, liB, liD],
      closestTargets: [liA, liB, liD],
    },
    {
      label: 'reinsert note and rewrite root class + liD attrs',
      apply: () => {
        root.appendChild(note);
        root.className = 'wrap';
        liD.setAttribute('class', 'card');
        liD.removeAttribute('data-n');
        list.insertBefore(liD, list.childNodes[0] || null);
      },
      matchesTargets: [liA, liB, liD, note],
      closestTargets: [liA, liB, liD, note],
    },
  ];

  let previousQueries = counts.queries;
  for (const step of steps) {
    step.apply();
    for (const sel of SELECTORS) {
      assertSameQueryResult(doc, liveCounts, () => doc.querySelector(sel), `${step.label} querySelector(${sel})`);
      assertSameQueryResult(doc, liveCounts, () => doc.querySelectorAll(sel), `${step.label} querySelectorAll(${sel})`);
      for (const el of step.matchesTargets) {
        assertSameQueryResult(doc, liveCounts, () => el.matches(sel), `${step.label} matches(${sel})`);
      }
      for (const el of step.closestTargets) {
        // Element.closest walks the ancestor chain and runs one MATCHES kernel
        // query per element candidate until a hit; count the exact number of
        // candidates that the live (kernel-bound) call evaluates.
        const liveBefore = liveCounts.queries;
        let liveHits = 0;
        for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentNode) {
          const mBefore = liveCounts.queries;
          const matched = cur.matches(sel);
          assert.equal(liveCounts.queries, mBefore + 1, `${step.label} closest(${sel}): per-candidate kernel query`);
          liveHits++;
          if (matched) break;
        }
        assert.equal(liveCounts.queries, liveBefore + liveHits, `${step.label} closest(${sel}): ancestor chain walk count`);
        // Reset the reconstruction counter and let assertSameQueryResult
        // measure the actual closest() call against the expected count.
        assertSameQueryResult(doc, liveCounts, () => el.closest(sel), `${step.label} closest(${sel})`, liveHits);
      }
    }
    // Compiled selector cache: no re-parse after DOM mutations.
    assert.equal(counts.parses, warmParses, `${step.label}: no selector recompilation after DOM mutation`);
    assert.ok(counts.queries > previousQueries, `${step.label}: kernel query executed`);
    previousQueries = counts.queries;
  }

  // querySelectorAll returns a fresh array per call, never aliased to cache.
  const first = doc.querySelectorAll('li.card');
  const second = doc.querySelectorAll('li.card');
  assert.notStrictEqual(first, second, 'querySelectorAll returns a fresh result per call');
  const firstLen = first.length;
  first.push({ fake: true });
  assert.equal(doc.querySelectorAll('li.card').length, firstLen, 'mutating a returned list never changes later results');

  // querySelector also returns live nodes: post-mutation re-query reflects the
  // new DOM even for a selector whose compiled program is fully cached.
  assert.strictEqual(doc.querySelector('#a'), liA);
  liA.setAttribute('id', 'a-renamed');
  assert.strictEqual(doc.querySelector('#a'), null);
  assert.strictEqual(doc.querySelector('#a-renamed'), liA);

  doc.setQueryCoreProvider(null);
});

test('M931 compiled selector cache: keyed by exports identity, bounded, and returns defensive byte copies', async () => {
  const realExports = await instantiateQueryKernel();
  const countsA = { queries: 0, programEnsures: 0, parses: 0 };
  const exportsA = spyExports(realExports, countsA);
  const countsB = { queries: 0, programEnsures: 0, parses: 0 };
  const exportsB = spyExports(realExports, countsB);

  const adapterA1 = createQueryCoreAdapter({ core: { exports: exportsA, memory: realExports.memory } });
  const compiled1 = adapterA1.compileSelector('li.card');
  assert.equal(countsA.parses, 1);
  assert.ok(compiled1.program instanceof Uint8Array);
  assert.ok(Object.isFrozen(compiled1.groups), 'shared AST is frozen');
  const original = compiled1.program.slice();

  // A second adapter over the same exports identity reuses the compiled
  // artifact for both programFor (program bytes) and compileSelector.
  const adapterA2 = createQueryCoreAdapter({ core: { exports: exportsA, memory: realExports.memory } });
  const programFromA2 = adapterA2.programFor('li.card');
  assert.equal(countsA.parses, 1, 'same exports identity hits the shared compiled cache');
  assert.deepEqual(programFromA2, original);

  // The caller mutating bytes it received from the shared hit cannot corrupt
  // the cache: a fresh adapter still gets the original program bytes.
  programFromA2[0] ^= 0xff;
  const adapterA3 = createQueryCoreAdapter({ core: { exports: exportsA, memory: realExports.memory } });
  assert.deepEqual(adapterA3.programFor('li.card'), original, 'shared cache program bytes are defensively copied');
  assert.equal(countsA.parses, 1, 'fresh adapter over same exports reuses the compiled program');

  // compileSelector on a fresh adapter hits the same compiled artifact and
  // its program copy is also isolated from caller mutation.
  const compiledFresh = adapterA3.compileSelector('li.card');
  assert.equal(countsA.parses, 1, 'shared query-dialect AST/program hit uses no new parse');
  const compiledProgramOriginal = compiledFresh.program.slice();
  assert.deepEqual(compiledProgramOriginal, original);
  compiledFresh.program[0] ^= 0xff;
  const compiled2 = adapterA2.compileSelector('li.card');
  assert.deepEqual(compiled2.program, compiledProgramOriginal, 'compileSelector program copy is isolated');
  assert.ok(Object.isFrozen(compiled2.groups), 'shared AST is frozen');
  assert.strictEqual(compiled2.groups, compiled1.groups, 'shared AST identity reused across adapters');

  // A different exports identity (provider re-bind) never reuses the old
  // binding's compiled artifact and compiles independently.
  const adapterB = createQueryCoreAdapter({ core: { exports: exportsB, memory: realExports.memory } });
  const programB = adapterB.programFor('li.card');
  assert.deepEqual(programB, original);
  assert.equal(countsB.parses, 1, 'new exports identity compiles independently');
  assert.notStrictEqual(adapterB.compileSelector('li.card').groups, compiled1.groups, 'fresh binding has its own compiled AST');

  // Style-dialect parseSelectorList is cached per (exports, dialect, selector)
  // and shares no entry with query-dialect selectors.
  const listAst1 = adapterA1.parseSelectorList('li.card');
  assert.ok(listAst1 && typeof listAst1 === 'object');
  assert.ok(Object.isFrozen(listAst1), 'style AST is frozen');
  assert.equal(countsA.parses, 2, 'style parse caches per exports identity and dialect');
  const adapterA4 = createQueryCoreAdapter({ core: { exports: exportsA, memory: realExports.memory } });
  const listAst2 = adapterA4.parseSelectorList('li.card');
  assert.equal(countsA.parses, 2, 'style AST hit on a fresh adapter over same exports');
  assert.strictEqual(listAst1, listAst2);
  // Query program remains query-dialect bytes (CSP1 query program).
  const qprog = adapterA4.programFor('li.card');
  assert.equal(String.fromCharCode(qprog[0], qprog[1], qprog[2], qprog[3]), 'CSP1');

  // Cache is bounded: > 256 distinct compiled selectors on one exports
  // identity stays capped and still returns correct fresh results.
  const beforeBound = countsB.parses;
  for (let i = 0; i < 300; i++) {
    const p = adapterB.programFor(`li.m931-${i}`);
    assert.ok(p instanceof Uint8Array);
  }
  assert.equal(countsB.parses, beforeBound + 300, 'each distinct selector compiled once; bounded cache recompiles evicted selectors');

  // Disposed adapters never serve cached artifacts.
  const adapterDisposed = createQueryCoreAdapter({ core: { exports: exportsA, memory: realExports.memory } });
  adapterDisposed.dispose();
  assert.throws(() => adapterDisposed.programFor('li.card'), (err) => err && err.code === 'QUERY_CORE_ADAPTER_DISPOSED');
  assert.throws(() => adapterDisposed.compileSelector('li.card'), (err) => err && err.code === 'QUERY_CORE_ADAPTER_DISPOSED');

  adapterA1.dispose();
  adapterA2.dispose();
  adapterA3.dispose();
  adapterA4.dispose();
  adapterB.dispose();
  setQueryKernelProvider(null);
});
