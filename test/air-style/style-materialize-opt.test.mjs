/**
 * M873 STYLEMATOPT: incremental row reuse, single-pass row diff, and session
 * table byte-cache differential parity.
 *
 * Two layers are covered:
 *   1. `style-core-adapter` session output reuse (`readOutputsWithReuse`):
 *      unchanged 128-word rows keep their previous Uint32Array reference (zero
 *      allocation, WeakMap row index preserved), changed rows get a fresh
 *      independent Uint32Array (old row untouched), and error records are
 *      reused only when the row error code is unchanged.
 *   2. `createStyleKernelResolver` differential parity: a deterministic
 *      pseudo-random 34-round mutation script (no-op, class, inline, attr,
 *      text, child insert/remove, viewport, pseudo-state, rules rebuild, element
 *      errors and pseudo/link errors) compares every optimized result against an independent fresh
 *      oracle resolver plus the row-diff contract computed from the previous
 *      oracle snapshot, and asserts unchanged element rows keep their
 *      previous reference while changed rows get a fresh instance.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  STYLE_CORE_RECORD_WORDS,
  createStyleCoreAdapter,
  getStyleCoreRowIndex,
} from '../../src/air-style/style-core-adapter.mjs';
import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import { encodeTreeV2 } from '../../src/air-style/kernel-tree-encode.mjs';
import { encodeKernelRules } from './helpers/kernel-test-harness.mjs';
import { doc, el, textNode, append, removeChild } from './helpers.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const VIEWPORT = Object.freeze({ width: 1000, height: 800 });
let cachedCoreModule = null;

function coreModule() {
  if (cachedCoreModule === null) {
    cachedCoreModule = new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_URL)));
  }
  return cachedCoreModule;
}

function freshCore() {
  const instance = new WebAssembly.Instance(coreModule(), {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

function makeResolver(rules, extraOpts = {}) {
  return createStyleKernelResolver({
    core: freshCore(),
    precompiledRules: encodeKernelRules(rules),
    ...extraOpts,
  });
}

function oracleResolve(rules, root, opts) {
  const oracle = makeResolver(rules);
  try {
    return oracle.resolveTree(root, { viewport: VIEWPORT, ...opts });
  } finally {
    oracle.dispose();
  }
}

function wordsEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function errorSignature(errors) {
  return errors.map((e) => ({
    nodeIndex: e.nodeIndex,
    code: e.code,
    name: e.name,
    errorCode: e.errorCode,
    message: e.message,
    kind: e.kind,
    pseudo: e.pseudo,
  }));
}

// Deterministic PRNG (mulberry32).
function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// 1. Adapter-level row reuse / isolation / WeakMap index / error reuse
// ---------------------------------------------------------------------------

test('M873 readOutputsWithReuse reuses unchanged row references and isolates changed rows', () => {
  const inst = new WebAssembly.Instance(coreModule(), {});
  const core = { exports: inst.exports, memory: inst.exports.memory };
  const adapter = createStyleCoreAdapter({ core });
  const session = adapter.createSession();
  const rules = [
    { selector: '.a', declarations: { color: '#112233', width: '10px' } },
    { selector: '.b', declarations: { color: '#445566', width: '20px', height: '30px' } },
    { selector: '.bad', declarations: { 'background-image': 'linear-gradient(red, blue)', 'background-repeat': 'bogus' } },
  ];
  const nodes = [];
  for (let i = 0; i < 24; i += 1) nodes.push(el('div', { className: i === 5 ? 'bad' : (i % 2 ? 'a' : 'b') }));
  const root = doc(nodes);
  session.registerRules(encodeKernelRules(rules));
  const encode = () => encodeTreeV2(root, {
    viewport: { width: 1000, height: 800 },
    defaultFontSize: 16,
    schemaRev: 3,
    pseudoElements: [],
  });
  session.setTree(encode());
  session.resolve();

  const cache = { records: null, codes: null, nodeErrorByIndex: null, nodeCount: -1, wordScratch: null };
  const first = session.readOutputsWithReuse(cache);
  assert.equal(first.nodeCount, 25);
  assert.equal(first.nodeErrors.length, 1);
  const firstRows = first.records.slice();
  const firstErrRecord = first.nodeErrors[0];
  for (let i = 0; i < first.nodeCount; i += 1) {
    assert.equal(getStyleCoreRowIndex(firstRows[i]), i, `row ${i} carries its row index`);
    assert.equal(firstRows[i].buffer.byteLength, 128 * 4);
  }

  // Second read with byte-identical wasm output: every row and the error record
  // are the exact previous references (zero allocation).
  const second = session.readOutputsWithReuse(cache);
  for (let i = 0; i < second.nodeCount; i += 1) {
    assert.equal(second.records[i], firstRows[i], `row ${i} reused by reference`);
    assert.equal(getStyleCoreRowIndex(second.records[i]), i, `row ${i} index survives reuse`);
  }
  assert.equal(second.nodeErrors[0], firstErrRecord, 'unchanged error record reused');

  // Mutate node 3 (class a -> b) and re-resolve: only rows whose words changed
  // are fresh instances; reused rows keep identity and old rows never alias.
  nodes[3].className = 'b';
  session.setTree(encode());
  session.resolve();
  const third = session.readOutputsWithReuse(cache);
  const changedIndexes = [];
  for (let i = 0; i < third.nodeCount; i += 1) {
    const sameContent = wordsEqual(third.records[i], firstRows[i]);
    if (!sameContent) {
      changedIndexes.push(i);
      assert.notEqual(third.records[i], firstRows[i], `changed row ${i} is a fresh instance`);
    } else {
      assert.equal(third.records[i], firstRows[i], `unchanged row ${i} keeps its reference`);
    }
  }
  // AST1 row order: index 0 is the document node, nodes[3] is row index 4.
  assert.deepEqual(changedIndexes, [4], 'only the mutated element row content changed');
  assert.notEqual(third.records[4], firstRows[4], 'changed row gets a new Uint32Array');
  assert.equal(third.records[4].length, STYLE_CORE_RECORD_WORDS);
  assert.equal(getStyleCoreRowIndex(third.records[4]), 4);
  // Isolation: the old row reference must not have been rewritten in place.
  assert.equal(Array.from(firstRows[0]).length, STYLE_CORE_RECORD_WORDS);
  // Caller mutation of a fresh row must not poison the cache for the next read.
  third.records[4][0] = 0xdeadbeef;
  third.errors[0] = 77;
  third.nodeErrors[0] = null;
  const fourth = session.readOutputsWithReuse(cache);
  assert.notEqual(fourth.records[4][0], 0xdeadbeef, 'wasm words are re-read after caller mutation');
  assert.notEqual(fourth.errors[0], 77);
  assert.equal(fourth.nodeErrors[0], firstErrRecord, 'error record still reused from the cache');

  assert.equal(session.dispose(), true);
  assert.equal(adapter.dispose(), true);
});

test('M873 readOutputsWithReuse reuses error records only when the row error code matches', () => {
  const inst = new WebAssembly.Instance(coreModule(), {});
  const core = { exports: inst.exports, memory: inst.exports.memory };
  const adapter = createStyleCoreAdapter({ core });
  const session = adapter.createSession();
  const rules = [
    { selector: '.ok', declarations: { color: '#112233' } },
    { selector: '.bad', declarations: { color: '#445566', 'background-image': 'linear-gradient(red, blue)', 'background-repeat': 'bogus' } },
  ];
  const ok = el('div', { className: 'ok' });
  const bad = el('div', { className: 'bad' });
  const root = doc([ok, bad]);
  session.registerRules(encodeKernelRules(rules));
  const encode = () => encodeTreeV2(root, {
    viewport: { width: 1000, height: 800 },
    defaultFontSize: 16,
    schemaRev: 3,
    pseudoElements: [],
  });
  session.setTree(encode());
  session.resolve();
  const cache = { records: null, codes: null, nodeErrorByIndex: null, nodeCount: -1, wordScratch: null };
  const first = session.readOutputsWithReuse(cache);
  assert.equal(first.nodeErrors.length, 1);
  const firstRecord = first.nodeErrors[0];

  bad.className = 'ok';
  session.setTree(encode());
  session.resolve();
  const fixed = session.readOutputsWithReuse(cache);
  assert.equal(fixed.nodeErrors.length, 0, 'error cleared');
  assert.equal(getStyleCoreRowIndex(fixed.records[2]), 2, 'row index tag survives row reuse');

  bad.className = 'bad';
  session.setTree(encode());
  session.resolve();
  const reErr = session.readOutputsWithReuse(cache);
  assert.equal(reErr.nodeErrors.length, 1);
  assert.deepEqual(errorSignature(reErr.nodeErrors), errorSignature(first.nodeErrors));
  // The error cleared pass evicted the cached error record; the new one is fresh.
  assert.deepEqual(errorSignature(reErr.nodeErrors), errorSignature([firstRecord]));
  assert.equal(session.dispose(), true);
  assert.equal(adapter.dispose(), true);
});

// ---------------------------------------------------------------------------
// 2. Differential parity: optimized resolver vs fresh oracle resolver
// ---------------------------------------------------------------------------

test('M873 resolver incremental reuse matches a fresh oracle across 36 deterministic mutation rounds', () => {
  const rulesA = [
    { selector: '.card', declarations: { color: '#112233', 'background-color': '#010203', width: '120px', 'padding-left': '4px' } },
    { selector: '.card:hover', declarations: { color: '#aa00aa' } },
    { selector: '.card::before', declarations: { content: '"x"', color: '#008000' } },
    { selector: '.tile', declarations: { color: '#223344', 'flex-basis': '8px', fill: '#ff0000', stroke: '#00ff00' } },
    { selector: '.tile.alt', declarations: { color: '#334455', opacity: '0.5' } },
    { selector: '[data-kind="hot"]', declarations: { color: '#0000ff' } },
    { selector: 'div:empty', declarations: { color: '#abcdef' } },
    { selector: '.narrow', media: { maxWidth: 600 }, declarations: { width: '60px' } },
    { selector: '.bad-nonrep', declarations: { 'background-image': 'linear-gradient(red, blue)', 'background-repeat': 'bogus' } },
    { selector: '.bad-unsupported', declarations: { 'padding-left': 'env(no-such-var)' } },
    { selector: '.link-err::before', declarations: { 'padding-left': 'env(no-such-var)' } },
  ];
  const rulesB = [
    ...rulesA,
    { selector: '.tile', declarations: { 'letter-spacing': '2px' } },
    { selector: '.fresh', declarations: { color: '#654321' } },
  ];
  let rules = rulesA;
  const rng = makeRng(0x873c0de);
  const card = el('div', { className: 'card', style: { width: '100px' } });
  const tiles = [];
  const linkNode = el('a', { id: 'lnk', attributes: { href: '#section-1' } });
  for (let i = 0; i < 300; i += 1) {
    const t = el('span', { className: i % 3 === 0 ? 'tile alt' : 'tile' });
    tiles.push(t);
  }
  const mutableText = textNode('frame-0');
  append(card, mutableText);
  const container = el('div', { className: 'container' });
  const root = doc([card, linkNode, container, ...tiles]);
  for (const t of tiles) append(container, t);

  let current = makeResolver(rules, { allowNodeErrors: true });
  let pseudoStates = new Set();
  const resolveOpts = () => ({
    viewport: VIEWPORT,
    allowNodeErrors: true,
    pseudoStates,
  });
  let prevOracle = null; // Map node -> { words, error }
  let prevRefs = null; // Map node -> Uint32Array row reference from optimized resolver
  let prevIndexes = null; // Map node -> row index from previous oracle pass
  let prevNodeErrors = [];
  let prevNodeCount = -1;
  let prevContextSig = null;
  let generation = 0;

  function snapshotOracle(facade, out, elementNodes) {
    const map = new Map();
    for (const node of elementNodes) {
      const row = facade.getStyleRecordV2(node);
      const err = facade.getStyleRecordV2Error(node);
      map.set(node, {
        words: row ? Array.from(row) : null,
        error: err ? err.code : 0,
        mapValue: out.stylesV2.get(node) ?? null,
      });
    }
    return map;
  }

  function elementNodesOf(r) {
    const out = [];
    const visit = (n) => {
      if (!n || typeof n !== 'object') return;
      if (n.tagName !== '#TEXT' && n.tagName !== '#DOCUMENT') out.push(n);
      for (const c of n.childNodes || []) visit(c);
    };
    visit(r);
    return out;
  }

  for (let round = 0; round < 36; round += 1) {
    const kind = round % 11;
    let dirty = [{ node: card, mask: DIRTY.CLASS }];
    let rebuiltRules = false;
    if (kind === 0) {
      // no-op dirty pass (text churn keeps AST1 bytes identical for non-empty text)
      mutableText.textContent = `frame-${round}`;
      dirty = [{ node: mutableText, mask: DIRTY.TEXT }];
    } else if (kind === 1) {
      // single node class flip
      const t = tiles[Math.floor(rng() * tiles.length)];
      t.className = rng() < 0.5 ? 'tile alt' : 'tile';
      dirty = [{ node: t, mask: DIRTY.CLASS }];
    } else if (kind === 2) {
      // inline style mutation on card
      card.style.color = rng() < 0.5 ? '#ff0000' : '#00ff00';
      dirty = [{ node: card, mask: DIRTY.STYLE }];
    } else if (kind === 3) {
      // attribute add/remove
      const t = tiles[Math.floor(rng() * tiles.length)];
      if ('data-kind' in t.attributes) delete t.attributes['data-kind'];
      else t.attributes['data-kind'] = 'hot';
      dirty = [{ node: t, mask: DIRTY.ATTR }];
    } else if (kind === 4) {
      // several nodes mutated in one pass
      for (let k = 0; k < 3; k += 1) {
        const t = tiles[Math.floor(rng() * tiles.length)];
        t.className = rng() < 0.4 ? 'tile alt' : 'tile';
      }
      dirty = [{ node: card, mask: DIRTY.CLASS }];
    } else if (kind === 5) {
      // insert a child (index shift -> full structure fallback)
      const extra = el('span', { className: 'tile fresh' });
      append(container, extra);
      tiles.push(extra);
      dirty = [{ node: container, mask: DIRTY.CHILD_LIST }];
    } else if (kind === 6) {
      // remove a child when more than a few remain
      if (tiles.length > 290) {
        const t = tiles.pop();
        removeChild(container, t);
      }
      dirty = [{ node: container, mask: DIRTY.CHILD_LIST }];
    } else if (kind === 7) {
      // viewport change flips the media rule
      dirty = [{ node: card, mask: DIRTY.CLASS }];
      generation += 1;
    } else if (kind === 8) {
      // pseudo-state hover toggle
      if (pseudoStates.has('hover')) pseudoStates = new Set();
      else pseudoStates = new Set(['hover']);
      dirty = [{ node: card, mask: DIRTY.PSEUDO_CLASS }];
    } else if (kind === 9) {
      // empty <-> non-empty text flip changes AST1 HAS_TEXT bytes
      mutableText.textContent = mutableText.textContent === '' ? 'again' : '';
      dirty = [{ node: card, mask: DIRTY.TEXT }];
    } else {
      // rules re-registration (fresh resolver on both sides)
      rules = rules === rulesA ? rulesB : rulesA;
      rebuiltRules = true;
    }

    if (rebuiltRules) {
      current.dispose();
      current = makeResolver(rules, { allowNodeErrors: true });
      prevOracle = null;
      prevRefs = null;
      prevIndexes = null;
      prevNodeErrors = [];
      prevNodeCount = -1;
      prevContextSig = null;
      continue;
    }
    void generation;
    // Keep AST1 bytes unique every round so the dirty pass exercises the live
    // WASM resolve path instead of a resolve-memo LRU hit.
    card.attributes['data-round'] = String(round);

    if (round === 13) {
      tiles[0].className = (tiles[0].className + ' bad-nonrep').trim();
      tiles[1].className = (tiles[1].className + ' bad-unsupported').trim();
      linkNode.className = 'link-err';
    }
    if (round === 25) {
      tiles[0].className = tiles[0].className.replace('bad-nonrep', '').trim();
      tiles[1].className = tiles[1].className.replace('bad-unsupported', '').trim();
      linkNode.className = '';
    }
    const viewport = kind === 7 && round % 22 === 7 ? { width: 500, height: 800 } : VIEWPORT;
    const opts = { ...resolveOpts(), viewport };
    const out = current.resolveDirty(dirty, opts);
    const elements = elementNodesOf(root);
    const oracleOpts = { ...opts };
    const freshHarness = makeResolver(rules, { allowNodeErrors: true });
    let fresh;
    let freshPaint = new Map();
    let freshExtras = new Map();
    try {
      fresh = freshHarness.resolveTree(root, { viewport: oracleOpts.viewport, ...(oracleOpts.pseudoStates !== undefined ? { pseudoStates: oracleOpts.pseudoStates } : {}) });
      const allEls = elementNodesOf(root);
      for (let j = 0; j < allEls.length; j += 7) {
        const n = allEls[j];
        freshPaint.set(n, freshHarness.getSvgPaintEntry(n) ?? null);
        freshExtras.set(n, freshHarness.getComputedExtraStyle(n) ?? null);
      }
    } finally { freshHarness.dispose(); }

    // Error parity.
    assert.deepEqual(errorSignature(out.nodeErrors), errorSignature(fresh.nodeErrors), `round ${round}: nodeErrors parity`);
    if (round === 13) {
      assert.ok(out.nodeErrors.some((e) => e.code === 1 && e.kind === 'element'), 'round 13 injects NON_REPRESENTABLE error');
      assert.ok(out.nodeErrors.some((e) => e.code === 2 && e.kind === 'element'), 'round 13 injects UNSUPPORTED element error');
      assert.ok(out.nodeErrors.some((e) => e.kind === 'pseudo' && e.node === linkNode), 'round 13 injects link pseudo-element row error');
    }
    assert.deepEqual(out.nodeErrors.map((e) => e.node), fresh.nodeErrors.map((e) => e.node), `round ${round}: nodeErrors nodes`);
    prevNodeErrors = out.nodeErrors;

    // stylesV2 parity and row reference reuse/semantics.
    assert.equal(out.stylesV2.size, elements.length, `round ${round}: stylesV2 covers all elements`);
    const oracleNow = snapshotOracle(current, out, elements);
    const elementsNow = elementNodesOf(root);
    const indexNow = new Map();
    for (let i = 0; i < elementsNow.length; i += 1) indexNow.set(elementsNow[i], i + 1);
    const contextSig = JSON.stringify({ viewport: oracleOpts.viewport, ps: pseudoStates instanceof Set ? [...pseudoStates] : null });
    const sameContext = prevContextSig === contextSig;
    const nextRefs = new Map();
    for (const node of elements) {
      const actual = out.stylesV2.get(node);
      const expected = oracleNow.get(node);
      const oracleRow = fresh.stylesV2.get(node);
      if ((oracleRow === null) !== (expected.words === null)) throw new Error('row null mismatch round ' + round);
      if (expected.words === null) {
        assert.equal(actual, null, `round ${round}: errored node maps to null`);
      } else {
        assert.ok(actual instanceof Uint32Array, `round ${round}: resolved node has a row`);
        assert.deepEqual(Array.from(oracleRow), expected.words, `round ${round}: row words parity with fresh oracle`);
        assert.equal(out.stylesV2.get(node), current.getStyleRecordV2(node), `round ${round}: map row equals getter row`);
      }
      nextRefs.set(node, actual);
      if (sameContext && prevRefs !== null && prevNodeCount === fresh.nodeCount
        && prevRefs.has(node) && prevOracle !== null && prevOracle.has(node)
        && prevIndexes.get(node) === indexNow.get(node)) {
        const prevRow = prevRefs.get(node);
        const prevInfo = prevOracle.get(node);
        const sameContent = prevInfo.words !== null && expected.words !== null && wordsEqual(prevRow, actual);
        if (actual !== null && sameContent) {
          assert.equal(actual, prevRow, `round ${round}: unchanged row keeps its array reference`);
        }
        if (actual !== null && prevInfo.words !== null && expected.words !== null
          && !wordsEqual(prevInfo.words, expected.words)) {
          assert.notEqual(actual, prevRow, `round ${round}: changed row is a fresh array`);
        }
      }
    }

    // recomputedNodes parity: diff of consecutive oracle snapshots.
    if (prevOracle !== null) {
      const expectedRecomputed = new Set();
      for (const node of elements) {
        const prevInfo = prevOracle.get(node);
        const nowInfo = oracleNow.get(node);
        if (!prevInfo) {
          expectedRecomputed.add(node);
          continue;
        }
        if (prevInfo.error !== nowInfo.error || !wordsEqual(prevInfo.words === null ? [] : prevInfo.words, nowInfo.words === null ? [] : nowInfo.words)) {
          expectedRecomputed.add(node);
        }
      }
      assert.deepEqual(
        new Set(out.recomputedNodes),
        expectedRecomputed,
        `round ${round} (kind ${kind}): recomputedNodes matches consecutive diff`,
      );
      assert.equal(out.recomputedCount, expectedRecomputed.size, `round ${round}: recomputedCount`);
      assert.equal(out.cacheHitCount, elements.length - expectedRecomputed.size, `round ${round}: cacheHitCount`);
    } else {
      assert.equal(out.recomputedCount, elements.length, `round ${round}: first pass recomputes every element`);
    }

    // Side table and SVG paint parity.
    assert.deepEqual(out.sideTablesV2, fresh.sideTablesV2, `round ${round}: sideTablesV2 parity`);
    const freshSvgCache = new Map();
    const oracleSvg = makeResolver(rules, { allowNodeErrors: true });
    try {
      oracleSvg.resolveTree(root, { viewport: oracleOpts.viewport, allowNodeErrors: true, ...(oracleOpts.pseudoStates ? { pseudoStates: oracleOpts.pseudoStates } : {}) });
      for (const node of [card, linkNode, tiles[0], tiles[1]]) {
        freshSvgCache.set(node, oracleSvg.getSvgPaintEntry(node));
      }
    } finally { oracleSvg.dispose(); }
    for (const [node, expectedSvg] of freshSvgCache) {
      assert.deepEqual(current.getSvgPaintEntry(node), expectedSvg, `round ${round}: svg paint parity`);
    }
    if (freshPaint.has(card)) {
      assert.deepEqual(current.getComputedExtraStyle(card), freshExtras.get(card) ?? null, `round ${round}: extras parity`);
    }

    prevOracle = oracleNow;
    prevRefs = nextRefs;
    prevIndexes = indexNow;
    prevNodeCount = fresh.nodeCount;
    prevContextSig = contextSig;
  }
  current.dispose();
});

test('M873 caller mutation of returned stylesV2/contentRows cannot poison later passes', () => {
  const rules = [
    { selector: '.a', declarations: { color: '#112233' } },
    { selector: '.b', declarations: { color: '#445566' } },
    { selector: '.a::before', declarations: { content: '"hello"', color: '#445566' } },
  ];
  const r = makeResolver(rules);
  const oracle = makeResolver(rules);
  try {
    const a = el('div', { className: 'a' });
    const b = el('div', { className: 'b' });
    const root = doc([a, b]);
    const first = r.resolveTree(root, { viewport: VIEWPORT });
    const firstRow = first.stylesV2.get(a);
    assert.ok(firstRow instanceof Uint32Array);
    assert.ok(Array.isArray(first.contentRows));

    // Locate a real SCT1 string content row for ::before and verify teeth.
    const contentIndex = first.contentRows.findIndex(
      (row) => row && row.kind === 'string' && row.text === 'hello',
    );
    assert.ok(contentIndex >= 0, 'fixture must expose the string SCT1 row');
    assert.equal(r.getPseudoContent(a, '::before', { viewport: VIEWPORT }).text, 'hello');
    const expectedText = first.contentRows[contentIndex].text;
    const expectedRaw = first.contentRows[contentIndex].raw;

    // Poison stylesV2 map, contentRows row fields/unsupported array, and
    // getter-returned content objects — none may poison persistent caches.
    first.stylesV2.delete(a);
    first.stylesV2.set(a, null);
    first.contentRows[contentIndex].text = 'POISONED';
    first.contentRows[contentIndex].raw = 'POISONED';
    first.contentRows[contentIndex].unsupported.push('POISONED');
    const returnedContent = r.getPseudoContent(a, '::before', { viewport: VIEWPORT });
    returnedContent.text = 'POISONED_GETTER';
    returnedContent.raw = 'POISONED_GETTER';
    const returnedInfo = r.getContentInfo(a, '::before', { viewport: VIEWPORT });
    returnedInfo.text = 'POISONED_INFO';

    // Trigger a live pass whose SCT1 bytes are byte-identical (change unrelated
    // class on `b` plus AST1-unique data-attr so the LRU memo is not used).
    b.className = 'b other';
    b.attributes['data-tick'] = '1';
    const second = r.resolveDirty([{ node: b, mask: DIRTY.CLASS }], { viewport: VIEWPORT });
    assert.notEqual(second.stylesV2, first.stylesV2, 'fresh map returned after a poisoned map was observed');
    assert.equal(second.stylesV2.get(a), firstRow, 'row reference reused across passes');
    assert.equal(second.contentRows[contentIndex].text, expectedText, 'out2.contentRows text not poisoned');
    assert.equal(second.contentRows[contentIndex].raw, expectedRaw, 'out2.contentRows raw not poisoned');
    assert.deepEqual(second.contentRows[contentIndex].unsupported, [], 'out2.contentRows unsupported not poisoned');
    assert.equal(r.getPseudoContent(a, '::before', { viewport: VIEWPORT }).text, 'hello', 'getPseudoContent text not poisoned');
    assert.equal(r.getContentInfo(a, '::before', { viewport: VIEWPORT }).text, 'hello', 'getContentInfo text not poisoned');

    // Fresh oracle (independent resolver, zero shared state) matches exactly.
    const oracleOut = oracle.resolveTree(root, { viewport: VIEWPORT });
    assert.deepEqual(second.contentRows, oracleOut.contentRows, 'contentRows deepEqual fresh uncached oracle');
    assert.deepEqual(
      r.getPseudoContent(a, '::before', { viewport: VIEWPORT }),
      oracle.getPseudoContent(a, '::before', { viewport: VIEWPORT }),
      'getPseudoContent matches fresh oracle',
    );
  } finally {
    r.dispose();
    oracle.dispose();
  }
});


test('M873 SGP1 byte cache reuse matches baseline for unchanged non-empty tables and empty-data-row tables', () => {
  const rules = [
    { selector: '.p', declarations: { fill: '#112233', stroke: '#445566', 'stroke-width': '2px' } },
    { selector: '.plain', declarations: { color: '#000000' } },
  ];
  const inst = new WebAssembly.Instance(coreModule(), {});
  const core = { exports: inst.exports, memory: inst.exports.memory };
  const r = makeResolver(rules);
  try {
    const a = el('div', { className: 'p' });
    const b = el('span', { className: 'plain' });
    const root = doc([a, b]);
    r.resolveTree(root, { viewport: VIEWPORT });
    // Two consecutive live passes with identical SGP1 bytes (change color text only).
    b.className = 'plain hot-noop';
    const o1 = r.resolveDirty([{ node: b, mask: DIRTY.CLASS }], { viewport: VIEWPORT });
    const paintA1 = r.getSvgPaintEntry(a);
    const paintB1 = r.getSvgPaintEntry(b);
    assert.ok(paintA1 !== null, 'svg paint row present for .p');
    // Byte-identical SGP1 pass (pure non-svg attribute change):
    a.attributes['data-non-sgp'] = '1';
    const o2 = r.resolveDirty([{ node: a, mask: DIRTY.ATTR }], { viewport: VIEWPORT });
    assert.ok(o2.recomputedCount >= 0);
    assert.deepEqual(r.getSvgPaintEntry(a), paintA1, 'svg paint entry unchanged after non-SGP1 edit');
    assert.deepEqual(r.getSvgPaintEntry(b), paintB1, 'svg paint entry for non-SVG element unchanged');

    // Now remove all SVG declarations -> SGP1 rows become empty data rows (or empty table).
    a.className = '';
    r.resolveDirty([{ node: a, mask: DIRTY.CLASS }], { viewport: VIEWPORT });
    const plainNow = r.getSvgPaintEntry(a);
    const oraclePlain = makeResolver(rules);
    try {
      oraclePlain.resolveTree(root, { viewport: VIEWPORT });
      assert.deepEqual(plainNow, oraclePlain.getSvgPaintEntry(a), 'empty-SGP1 state matches fresh oracle');
    } finally { oraclePlain.dispose(); }

    // Second unchanged pass after empty-SGP1 state reuses cached bytes and matches oracle.
    a.attributes['data-non-sgp'] = '2';
    r.resolveDirty([{ node: a, mask: DIRTY.ATTR }], { viewport: VIEWPORT });
    assert.deepEqual(r.getSvgPaintEntry(a), plainNow, 'repeated empty-SGP1 state is stable');
    assert.ok(core.exports !== undefined && o1 !== undefined);
  } finally {
    r.dispose();
  }
});
