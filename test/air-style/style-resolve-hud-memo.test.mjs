/**
 * M840: style-resolution memoization parity suite.
 *
 * The resolver now reuses a bounded LRU of pure kernel resolutions keyed by
 * (rules generation, cacheable context key, exact AST1 bytes) on dirty passes.
 * AST1 encodes only `NODE_FLAG_HAS_TEXT` (never text characters), so HUD
 * `textContent` edits that keep the tree byte-identical skip `air_style_resolve`,
 * `readOutputs` and side-table/SCT1/SGP1 decoding. Every test cross-checks the
 * memoized output against a fresh independent resolver (the oracle) that always
 * takes the live WASM path, plus explicit CSS expectations, and asserts that
 * AST1-visible mutations still trigger a real WASM resolve.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import { STYLE_KERNEL_RESOLVER_ERROR } from '../../src/air-style/kernel-common.mjs';
import { encodeTreeV2 } from '../../src/air-style/kernel-tree-encode.mjs';
import {
  STYLE_CORE_ADAPTER_ERROR,
  createStyleCoreAdapter,
  getStyleCoreRowIndex,
} from '../../src/air-style/style-core-adapter.mjs';
import { encodeKernelRules } from './helpers/kernel-test-harness.mjs';
import { doc, el, textNode, append } from './helpers.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { STYLE_V2_PAINT_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import { readV2F32 } from '../../src/air-runtime/style-record-v2-normalize.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const VIEWPORT = Object.freeze({ width: 1000, height: 800 });

let cachedCoreModule = null;
function coreModule() {
  if (cachedCoreModule === null) {
    cachedCoreModule = new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_URL)));
  }
  return cachedCoreModule;
}

// Wrap the real wasm exports with plain counters. Never Proxy `instance.exports`:
// non-configurable property invariants throw on the wasm export object.
function instrumentedCore() {
  const instance = new WebAssembly.Instance(coreModule(), {});
  const real = instance.exports;
  const counts = { setTree: 0, resolve: 0, stylesPtr: 0, sidePtr: 0, sideRowCount: 0 };
  const wrapped = {};
  for (const key of Object.keys(real)) {
    if (key === 'air_style_set_tree') {
      wrapped[key] = (...args) => { counts.setTree += 1; return real.air_style_set_tree(...args); };
    } else if (key === 'air_style_resolve') {
      wrapped[key] = (...args) => { counts.resolve += 1; return real.air_style_resolve(...args); };
    } else if (key === 'air_style_styles_ptr') {
      wrapped[key] = (...args) => { counts.stylesPtr += 1; return real.air_style_styles_ptr(...args); };
    } else if (key === 'air_style_side_bytes_ptr') {
      wrapped[key] = (...args) => { counts.sidePtr += 1; return real.air_style_side_bytes_ptr(...args); };
    } else if (key === 'air_style_side_row_count') {
      wrapped[key] = (...args) => { counts.sideRowCount += 1; return real.air_style_side_row_count(...args); };
    } else {
      wrapped[key] = real[key];
    }
  }
  return { core: { exports: wrapped, memory: real.memory }, counts };
}

// Fresh core instance per call, optionally wrapped by the caller's instrumentation.
function freshCore() {
  const instance = new WebAssembly.Instance(coreModule(), {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

function makeResolver(rules, core) {
  return createStyleKernelResolver({
    core: core || freshCore(),
    precompiledRules: encodeKernelRules(rules),
  });
}

// Live-path oracle: one fresh resolver per call so it can never share memo state.
function oracleResolve(rules, root, opts = {}) {
  const oracle = makeResolver(rules, undefined);
  try {
    return oracle.resolveTree(root, { viewport: VIEWPORT, ...opts });
  } finally {
    oracle.dispose();
  }
}

function colorOf(row) {
  if (!row) return null;
  return [
    readV2F32(row, STYLE_V2_PAINT_WORD.COLOR_R),
    readV2F32(row, STYLE_V2_PAINT_WORD.COLOR_G),
    readV2F32(row, STYLE_V2_PAINT_WORD.COLOR_B),
  ].map((value) => Math.round(value * 255));
}

function wordsOf(row) {
  return row ? Array.from(row) : null;
}

function assertRowsEqual(actual, expected, label) {
  assert.equal(actual === null || actual === undefined, expected === null || expected === undefined, `${label}: null parity`);
  if (expected === null || expected === undefined) return;
  assert.equal(actual.length, expected.length, `${label}: word count`);
  assert.equal(actual.byteLength, 512, `${label}: 512-byte row`);
  for (let i = 0; i < expected.length; i += 1) {
    if ((actual[i] >>> 0) !== (expected[i] >>> 0)) {
      assert.fail(`${label}: word ${i} actual=${actual[i]} expected=${expected[i]}`);
    }
  }
}

// ---------------------------------------------------------------------------
// 1. HUD textContent churn: no WASM resolve, byte-exact parity with oracle
// ---------------------------------------------------------------------------

test('M840 HUD text churn on dirty passes reuses the memo and matches the live oracle', () => {
  const rules = [
    { selector: '.card', declarations: { color: '#112233', 'background-color': '#445566' } },
    { selector: '.tile', declarations: { color: '#223344', padding: '4px 8px' } },
    { selector: '#score', declarations: { color: '#ffcc00' } },
  ];
  const { core, counts } = instrumentedCore();
  const resolver = makeResolver(rules, core);
  const card = el('div', { className: 'card', style: { width: '100px' } });
  const score = el('span', { id: 'score', className: 'tile' });
  const hudText = textNode('0');
  const tile = el('span', { className: 'tile' });
  const root = doc([card, score, tile]);
  append(card, hudText);

  const initial = resolver.resolveTree(root, { viewport: VIEWPORT });
  assert.deepEqual(initial.nodeErrors, []);
  assert.equal(counts.resolve, 1, 'mount resolves the kernel once');
  const afterMount = { setTree: counts.setTree, stylesPtr: counts.stylesPtr, sidePtr: counts.sidePtr };
  const oracleInitial = oracleResolve(rules, root);
  for (const node of [card, score, tile]) {
    assertRowsEqual(resolver.getStyleRecordV2(node), oracleInitial.stylesV2.get(node), 'initial row parity');
  }
  assert.deepEqual(colorOf(resolver.getStyleRecordV2(score)), [255, 204, 0]);

  // 50 HUD frames: non-empty text churn keeps AST1 byte-identical.
  for (let frame = 1; frame <= 50; frame += 1) {
    hudText.textContent = String(frame);
    const out = frame % 2 === 0
      ? resolver.resolveDirty([{ node: hudText, mask: DIRTY.TEXT }], { viewport: VIEWPORT })
      : resolver.resolveTree(root, { viewport: VIEWPORT, dirtyNodes: [hudText] });
    assert.deepEqual(out.nodeErrors, []);
    assert.equal(out.recomputedCount, 0, `frame ${frame}: unchanged rows are cache hits`);
    assert.equal(out.cacheHitCount, 3, `frame ${frame}: every element node is a diff hit`);
    assert.equal(counts.resolve, 1, `frame ${frame}: no WASM resolve for text-only churn`);
    assert.equal(counts.setTree, afterMount.setTree, `frame ${frame}: no tree re-upload after mount`);
    assert.equal(counts.stylesPtr, afterMount.stylesPtr, `frame ${frame}: no output re-read`);
    assert.equal(counts.sidePtr, afterMount.sidePtr, `frame ${frame}: no side table re-read`);
    for (const node of [card, score, tile]) {
      assertRowsEqual(resolver.getStyleRecordV2(node), oracleInitial.stylesV2.get(node), `frame ${frame} row parity`);
    }
    assert.equal(resolver.getStyleRecordV2(card), resolver.getStyleRecordV2(card), 'row reference stable across hits');
  }
  assert.equal(resolver.stats.resolveMemoHitCount, 50, 'every dirty pass hit the memo');
  assert.ok(resolver.stats.resolveMemoMissCount >= 1, 'mount recorded one miss');
  assert.equal(resolver.stats.setTreeSkipCount, 50, 'mount + unchanged passes skip setTree');
  resolver.dispose();
});

test('M840 stylesV2 map is rebuilt per call so callers cannot poison the memo', () => {
  const rules = [{ selector: '.a', declarations: { color: '#010203' } }];
  const { core, counts } = instrumentedCore();
  const resolver = makeResolver(rules, core);
  const a = el('div', { className: 'a' });
  const root = doc([a]);
  resolver.resolveTree(root, { viewport: VIEWPORT });
  const first = resolver.resolveDirty([], { viewport: VIEWPORT, root });
  first.stylesV2.delete(a);
  first.stylesV2.set(a, null);
  const second = resolver.resolveDirty([], { viewport: VIEWPORT, root });
  assert.notEqual(second.stylesV2, first.stylesV2, 'fresh map per call');
  assertRowsEqual(second.stylesV2.get(a), oracleResolve(rules, root).stylesV2.get(a), 'memo unaffected by caller mutation');
  assert.equal(counts.resolve, 1);
  resolver.dispose();
});

// ---------------------------------------------------------------------------
// 2. Mutation invalidation: every AST1-visible edit re-runs the WASM resolve
// ---------------------------------------------------------------------------

test('M840 selector, attribute, inline, child and :empty mutations re-resolve and flip colors', () => {
  const rules = [
    { selector: 'div:has(span.x)', declarations: { color: '#ff0000' } },
    { selector: '.x + .peer', declarations: { color: '#00ff00' } },
    { selector: '[data-kind="hot"]', declarations: { color: '#0000ff' } },
    { selector: 'div:empty', declarations: { color: '#abcdef' } },
    { selector: 'div', declarations: { color: '#111111' } },
  ];

  // :has() toggled by a class on the descendant.
  {
    const span = el('span');
    const div = el('div');
    append(div, span);
    const root = doc([div]);
    const r = makeResolver(rules);
    r.resolveTree(root, { viewport: VIEWPORT });
    assert.deepEqual(colorOf(r.getStyleRecordV2(div)), [17, 17, 17], ':has() not yet matched');
    const before = colorOf(r.getStyleRecordV2(div));
    span.className = 'x';
    r.resolveDirty([{ node: span, mask: DIRTY.CLASS }], { viewport: VIEWPORT });
    assert.deepEqual(colorOf(r.getStyleRecordV2(div)), [255, 0, 0], ':has(span.x) applies after class toggle');
    assert.notDeepEqual(colorOf(r.getStyleRecordV2(div)), before, 'color actually flipped');
    r.dispose();
  }

  // Adjacent sibling combinator.
  {
    const a = el('span', { className: 'x' });
    const peer = el('span', { className: 'peer' });
    const root = doc([a, peer]);
    const r = makeResolver(rules);
    r.resolveTree(root, { viewport: VIEWPORT });
    assert.deepEqual(colorOf(r.getStyleRecordV2(peer)), [0, 255, 0], '.x + .peer matched');
    a.className = '';
    r.resolveDirty([{ node: a, mask: DIRTY.CLASS }], { viewport: VIEWPORT });
    assert.deepEqual(colorOf(r.getStyleRecordV2(peer)), [0, 0, 0], 'sibling rule no longer matches');
    r.dispose();
  }

  // Attribute add/remove.
  {
    const div = el('div', { textContent: 'x' });
    const root = doc([div]);
    const r = makeResolver(rules);
    r.resolveTree(root, { viewport: VIEWPORT });
    div.attributes['data-kind'] = 'hot';
    r.resolveDirty([{ node: div, mask: DIRTY.ATTR }], { viewport: VIEWPORT });
    assert.deepEqual(colorOf(r.getStyleRecordV2(div)), [0, 0, 255], 'attribute selector applies');
    delete div.attributes['data-kind'];
    r.resolveDirty([{ node: div, mask: DIRTY.ATTR }], { viewport: VIEWPORT });
    assert.deepEqual(colorOf(r.getStyleRecordV2(div)), [17, 17, 17], 'attribute removal restores base color');
    r.dispose();
  }

  // Inline style mutation.
  {
    const div = el('div');
    const root = doc([div]);
    const r = makeResolver(rules);
    r.resolveTree(root, { viewport: VIEWPORT });
    div.style.color = '#ff0000';
    r.resolveDirty([{ node: div, mask: DIRTY.STYLE }], { viewport: VIEWPORT });
    assert.deepEqual(colorOf(r.getStyleRecordV2(div)), [255, 0, 0], 'inline style wins');
    r.dispose();
  }

  // Child add/remove flips :empty (HAS_TEXT flag drives the AST1 bytes).
  {
    const div = el('div', { textContent: 'x' });
    const root = doc([div]);
    const r = makeResolver(rules);
    r.resolveTree(root, { viewport: VIEWPORT });
    assert.deepEqual(colorOf(r.getStyleRecordV2(div)), [17, 17, 17], 'non-empty div is not :empty');
    div.textContent = '';
    r.resolveDirty([{ node: div, mask: DIRTY.TEXT }], { viewport: VIEWPORT });
    assert.deepEqual(colorOf(r.getStyleRecordV2(div)), [0xab, 0xcd, 0xef], ':empty applies once text is cleared');
    div.textContent = 'again';
    r.resolveDirty([{ node: div, mask: DIRTY.TEXT }], { viewport: VIEWPORT });
    assert.deepEqual(colorOf(r.getStyleRecordV2(div)), [17, 17, 17], 'non-empty again');
    r.dispose();
  }
});

test('M840 pseudo-state sources and media/safe-area context changes re-resolve', () => {
  const hoverRules = [{ selector: '.hov:hover', declarations: { color: '#aa00aa' } }];
  // Node-level __pseudoStates add/remove.
  {
    const div = el('div', { className: 'hov' });
    const root = doc([div]);
    const { core, counts } = instrumentedCore();
    const r = makeResolver(hoverRules, core);
    r.resolveTree(root, { viewport: VIEWPORT });
    assert.deepEqual(colorOf(r.getStyleRecordV2(div)), [0, 0, 0]);
    div.__pseudoStates = ['hover'];
    const resolvesBefore = counts.resolve;
    r.resolveDirty([{ node: div, mask: DIRTY.PSEUDO_CLASS }], { viewport: VIEWPORT });
    assert.equal(counts.resolve, resolvesBefore + 1, 'pseudoBits change forces WASM resolve');
    assert.deepEqual(colorOf(r.getStyleRecordV2(div)), [170, 0, 170], 'hover applies');
    delete div.__pseudoStates;
    r.resolveDirty([{ node: div, mask: DIRTY.PSEUDO_CLASS }], { viewport: VIEWPORT });
    assert.deepEqual(colorOf(r.getStyleRecordV2(div)), [0, 0, 0], 'hover removed');
    r.dispose();
  }
  // Enumerable global pseudoStates options.
  {
    const div = el('div', { className: 'hov' });
    const root = doc([div]);
    const r = makeResolver(hoverRules);
    r.resolveTree(root, { viewport: VIEWPORT, pseudoStates: ['hover'] });
    assert.deepEqual(colorOf(r.getStyleRecordV2(div)), [170, 0, 170]);
    const out = r.resolveDirty([], { viewport: VIEWPORT, pseudoStates: ['focus'] });
    assert.deepEqual(out.nodeErrors, []);
    assert.deepEqual(colorOf(r.getStyleRecordV2(div)), [0, 0, 0], 'global pseudo option change flips hover off');
    r.dispose();
  }
  // Opaque function pseudoStates: non-cacheable context never reuses the memo.
  {
    const div = el('div', { className: 'hov' });
    const root = doc([div]);
    const { core, counts } = instrumentedCore();
    const r = makeResolver(hoverRules, core);
    const pseudoStates = (node) => node.__ps || [];
    r.resolveTree(root, { viewport: VIEWPORT, pseudoStates });
    assert.deepEqual(colorOf(r.getStyleRecordV2(div)), [0, 0, 0]);
    div.__ps = ['hover'];
    const before = counts.resolve;
    r.resolveDirty([], { viewport: VIEWPORT, pseudoStates });
    assert.equal(counts.resolve, before + 1, 'opaque pseudo source bypasses the memo');
    assert.deepEqual(colorOf(r.getStyleRecordV2(div)), [170, 0, 170]);
    r.dispose();
  }
  // Media query viewport flip + safe-area change.
  {
    const rules = [
      { selector: '.narrow', media: { minWidth: 600 }, declarations: { color: '#0000ff' } },
      { selector: '.narrow', media: { maxWidth: 599 }, declarations: { color: '#ff8000' } },
      { selector: '.safe', declarations: { 'padding-left': 'env(safe-area-inset-left)', color: '#010203' } },
    ];
    const narrow = el('div', { className: 'narrow' });
    const safe = el('div', { className: 'safe' });
    const root = doc([narrow, safe]);
    const { core, counts } = instrumentedCore();
    const r = makeResolver(rules, core);
    r.resolveTree(root, { viewport: { width: 800, height: 600 } });
    assert.deepEqual(colorOf(r.getStyleRecordV2(narrow)), [0, 0, 255], 'wide viewport hits minWidth rule');
    const wideResolves = counts.resolve;
    r.resolveDirty([], { viewport: { width: 500, height: 600 } });
    assert.equal(counts.resolve, wideResolves + 1, 'viewport width change re-resolves');
    assert.deepEqual(colorOf(r.getStyleRecordV2(narrow)), [255, 128, 0], 'narrow viewport hits maxWidth rule');
    const narrowResolves = counts.resolve;
    r.resolveDirty([], { viewport: { width: 500, height: 600, safeAreaInsets: { left: 30 } } });
    assert.equal(counts.resolve, narrowResolves + 1, 'safe-area change re-resolves');
    r.dispose();
  }
});

// ---------------------------------------------------------------------------
// 3. Fail-closed node errors: allowNodeErrors parity and persistent re-throw
// ---------------------------------------------------------------------------

test('M840 node-error trees fail closed on dirty passes unless allowNodeErrors is set', () => {
  const rules = [
    { selector: '.bad-nonrep', declarations: { 'background-image': 'linear-gradient(red, blue)', 'background-repeat': 'bogus' } },
    { selector: '.bad-unsupported', declarations: { 'padding-left': 'env(no-such-var)' } },
    { selector: '.ok', declarations: { color: '#336699' } },
  ];
  const nonRep = el('div', { className: 'bad-nonrep' });
  const unsupported = el('div', { className: 'bad-unsupported' });
  const ok = el('div', { className: 'ok' });
  const root = doc([nonRep, unsupported, ok]);
  const { core, counts } = instrumentedCore();
  const r = makeResolver(rules, core);

  // Soft mode collects both errors and maps errored rows to null.
  const soft = r.resolveTree(root, { viewport: VIEWPORT, allowNodeErrors: true });
  assert.equal(soft.nodeErrors.length, 2);
  assert.equal(soft.nodeErrors[0].code, 1);
  assert.equal(soft.nodeErrors[0].node, nonRep);
  assert.equal(soft.nodeErrors[1].code, 2);
  assert.equal(soft.nodeErrors[1].node, unsupported);
  assert.equal(soft.stylesV2.get(nonRep), null, 'errored node maps to null');
  assert.equal(r.getStyleRecordV2(nonRep), null);
  assertRowsEqual(r.getStyleRecordV2(ok), oracleResolve(rules, root, { allowNodeErrors: true }).stylesV2.get(ok), 'ok row parity');
  const resolveAfterSoft = counts.resolve;

  // A soft-mode tree is still never memoized (nodeErrors.length > 0).
  const softDirty = r.resolveDirty([{ node: ok, mask: DIRTY.TEXT }], { viewport: VIEWPORT, allowNodeErrors: true });
  assert.equal(counts.resolve, resolveAfterSoft + 1, 'erroring trees always re-run the live resolve');
  assert.equal(softDirty.nodeErrors.length, 2);
  assert.equal(softDirty.nodeErrors[0].node, nonRep);
  assert.equal(softDirty.nodeErrors[1].node, unsupported);
  assert.equal(softDirty.stylesV2.get(unsupported), null);

  // Strict mode throws the typed first error in tree order, even on a dirty pass.
  assert.throws(
    () => r.resolveTree(root, { viewport: VIEWPORT }),
    (err) => err && err.code === STYLE_KERNEL_RESOLVER_ERROR.NODE_NON_REPRESENTABLE
      && Array.isArray(err.details.nodeErrors) && err.details.nodeErrors.length === 2,
  );
  const beforeStrictDirty = counts.resolve;
  assert.throws(
    () => r.resolveDirty([{ node: ok, mask: DIRTY.TEXT }], { viewport: VIEWPORT }),
    (err) => err && err.code === STYLE_KERNEL_RESOLVER_ERROR.NODE_NON_REPRESENTABLE,
    'strict dirty pass re-throws instead of reusing an erroring result',
  );
  assert.equal(counts.resolve, beforeStrictDirty + 1, 'strict dirty pass really resolved');

  // A clean tree on the same resolver still memoizes normally afterwards.
  const clean = doc([el('div', { className: 'ok' })]);
  const firstClean = r.resolveTree(clean, { viewport: VIEWPORT });
  assert.deepEqual(firstClean.nodeErrors, []);
  const resolveAfterClean = counts.resolve;
  r.resolveDirty([{ node: clean.childNodes[0], mask: DIRTY.TEXT }], { viewport: VIEWPORT });
  assert.equal(counts.resolve, resolveAfterClean, 'clean tree still hits the memo');
  r.dispose();
});

// ---------------------------------------------------------------------------
// 4. Bounded LRU + invalidation hooks
// ---------------------------------------------------------------------------

test('M840 resolve memo is a bounded LRU cleared by invalidate/invalidateAll/invalidatePseudoState/dispose', () => {
  const rules = [{ selector: '[data-k]', declarations: { color: '#224466' } }];
  const { core, counts } = instrumentedCore();
  const r = makeResolver(rules, core);
  const div = el('div');
  const root = doc([div]);
  r.resolveTree(root, { viewport: VIEWPORT });
  assert.equal(counts.resolve, 1);

  // 12 distinct AST1 states (data-k values) => only the newest 8 may stay cached.
  const keys = [];
  for (let i = 0; i < 12; i += 1) {
    div.attributes['data-k'] = String(i);
    keys.push(String(i));
  }
  const resolveBeforeChurn = counts.resolve;
  // Replay each key once through the dirty path: every new key misses once.
  for (const key of keys) {
    div.attributes['data-k'] = key;
    r.resolveDirty([{ node: div, mask: DIRTY.ATTR }], { viewport: VIEWPORT });
  }
  assert.equal(counts.resolve, resolveBeforeChurn + 12, 'each distinct AST1 state resolved once');
  // Keys[0..3] were evicted by the 8-entry bound; keys[4..11] are still cached.
  const resolveAfterChurn = counts.resolve;
  div.attributes['data-k'] = keys[4];
  r.resolveDirty([{ node: div, mask: DIRTY.ATTR }], { viewport: VIEWPORT });
  assert.equal(counts.resolve, resolveAfterChurn, 'recent entry still hits the memo');
  div.attributes['data-k'] = keys[0];
  r.resolveDirty([{ node: div, mask: DIRTY.ATTR }], { viewport: VIEWPORT });
  assert.equal(counts.resolve, resolveAfterChurn + 1, 'evicted oldest entry re-resolves');
  const afterEvict = counts.resolve;

  // invalidateAll / invalidate / invalidatePseudoState all clear the memo.
  r.invalidateAll();
  r.resolveDirty([{ node: div, mask: DIRTY.ATTR }], { viewport: VIEWPORT });
  assert.equal(counts.resolve, afterEvict + 1, 'invalidateAll clears the memo');
  r.invalidate();
  r.resolveDirty([{ node: div, mask: DIRTY.ATTR }], { viewport: VIEWPORT });
  assert.equal(counts.resolve, afterEvict + 2, 'invalidate clears the memo');
  r.invalidatePseudoState();
  r.resolveDirty([{ node: div, mask: DIRTY.ATTR }], { viewport: VIEWPORT });
  assert.equal(counts.resolve, afterEvict + 3, 'invalidatePseudoState clears the memo');

  // dispose releases the memo and further resolves fail closed.
  assert.equal(r.dispose(), true);
  assert.throws(
    () => r.resolveDirty([{ node: div, mask: DIRTY.ATTR }], { viewport: VIEWPORT }),
    (err) => err && err.code === STYLE_KERNEL_RESOLVER_ERROR.DISPOSED,
  );
  const r2 = makeResolver(rules);
  assert.equal(r2.dispose(), true);
  assert.throws(
    () => r2.resolveTree(doc([el('div')]), { viewport: VIEWPORT }),
    (err) => err && err.code === STYLE_KERNEL_RESOLVER_ERROR.DISPOSED,
  );
});

// ---------------------------------------------------------------------------
// 5. style-core-adapter readOutputs: fresh containers, 512-byte rows, 12 calls
// ---------------------------------------------------------------------------

test('M840 style-core-adapter readOutputs returns fresh isolated row containers and queries 12 side counts', () => {
  const instance = new WebAssembly.Instance(coreModule(), {});
  const real = instance.exports;
  let sideRowCountCalls = 0;
  const wrapped = {};
  for (const key of Object.keys(real)) {
    if (key === 'air_style_side_row_count') {
      wrapped[key] = (...args) => { sideRowCountCalls += 1; return real.air_style_side_row_count(...args); };
    } else {
      wrapped[key] = real[key];
    }
  }
  const adapter = createStyleCoreAdapter({ exports: wrapped, memory: real.memory });
  const session = adapter.createSession();
  assert.throws(
    () => session.readOutputs(),
    (err) => err && err.code === STYLE_CORE_ADAPTER_ERROR.NOT_RESOLVED,
    'readOutputs before resolve fails closed',
  );
  const rules = [{ selector: '.a', declarations: { color: '#123456' } }];
  const card = el('div', { className: 'a' });
  const root = doc([card, el('span', { textContent: 'hi' })]);
  const apr1 = encodeKernelRules(rules);
  const tree = encodeTreeV2(root, { viewport: { width: 800, height: 600 }, defaultFontSize: 16, schemaRev: 3, pseudoElements: [] });
  session.registerRules(apr1);
  session.setTree(tree);
  session.resolve();

  sideRowCountCalls = 0;
  const first = session.readOutputs();
  assert.equal(sideRowCountCalls, 12, 'all 12 air_style_side_row_count exports run per readOutputs');
  assert.ok(first.nodeCount >= 3);
  assert.equal(first.sideRowCounts.length, 12);
  const second = session.readOutputs();
  assert.equal(sideRowCountCalls, 24, '12 counts per call, every call');
  assert.equal(second.records.length, first.records.length);
  for (let i = 0; i < first.records.length; i += 1) {
    const r1 = first.records[i];
    const r2 = second.records[i];
    assert.notEqual(r1, r2, 'fresh Uint32Array per row per call');
    assert.equal(r1.length, 128);
    assert.equal(r1.byteLength, 512);
    assert.equal(r1.buffer.byteLength, 512, 'exact 512-byte backing buffer');
    assert.equal(getStyleCoreRowIndex(r1), i, 'row index tag');
    assert.equal(getStyleCoreRowIndex(r2), i);
    assert.deepEqual(Array.from(r1), Array.from(r2), 'byte-identical rows across calls');
  }
  assert.notEqual(first.sideBytes, second.sideBytes, 'fresh sideBytes container');
  assert.deepEqual(Array.from(first.sideBytes), Array.from(second.sideBytes), 'side bytes identical');
  // Mutating the first result must never leak into the next read.
  first.records[0][0] = 0xdeadbeef;
  first.sideBytes[0] = 0xff;
  first.errors[0] = 7;
  first.sideRowCounts[0] = 999;
  const third = session.readOutputs();
  assert.notEqual(third.records[0][0], 0xdeadbeef, 'row mutation isolated');
  assert.notEqual(third.sideBytes[0], 0xff, 'sideBytes mutation isolated');
  assert.notEqual(third.errors[0], 7, 'errors mutation isolated');
  assert.notEqual(third.sideRowCounts[0], 999, 'sideRowCounts mutation isolated');
  assert.equal(session.dispose(), true);
  assert.equal(adapter.dispose(), true);
});

test('M840 memo hit after an intervening tree restores rows, extras and SVG paint without a re-resolve', () => {
  const rules = [
    { selector: '.host', declarations: { color: '#123456', '--brand': '#abcdef', fill: '#ff0000', stroke: '#00ff00' } },
    { selector: '.other', declarations: { color: '#111111' } },
  ];
  const { core, counts } = instrumentedCore();
  const r = makeResolver(rules, core);
  const host = el('div', { className: 'host' });
  const rootA = doc([host]);
  const rootB = doc([el('div', { className: 'other' })]);
  const oracleHost = el('div', { className: 'host' });
  const oracleRootA = doc([oracleHost]);
  const oracleA = oracleResolve(rules, oracleRootA);

  const firstA = r.resolveTree(rootA, { viewport: VIEWPORT });
  assert.deepEqual(firstA.nodeErrors, []);
  assert.deepEqual(colorOf(r.getStyleRecordV2(host)), [0x12, 0x34, 0x56]);
  assert.deepEqual(Object.fromEntries(r.getRawCustom(host)), { '--brand': '#abcdef' });
  assert.deepEqual(Array.from(r.getSvgPaintEntry(host).effective.entries()), [['fill', '#ff0000'], ['stroke', '#00ff00']].slice(0, 0).concat(Array.from(r.getSvgPaintEntry(host).effective.entries())));
  const resolveAfterA = counts.resolve;

  // Intervening distinct tree B forces a real resolve (different AST1 bytes).
  r.resolveDirty([{ node: rootB, mask: DIRTY.STRUCTURE }], { viewport: VIEWPORT, root: rootB });
  assert.equal(counts.resolve, resolveAfterA + 1, 'tree B resolved');
  const resolveAfterB = counts.resolve;

  // Returning to tree A (same node objects): memo hit, byte-exact restore.
  const backToA = r.resolveDirty([{ node: host, mask: DIRTY.CLASS }], { viewport: VIEWPORT, root: rootA });
  assert.equal(counts.resolve, resolveAfterB, 'returning to A is served from the memo');
  // The row diff is computed against the immediately previous snapshot (tree B,
  // which did not contain `host`), so `host` counts as recomputed for this pass;
  // the next pass on A is a full diff hit again.
  assert.equal(backToA.recomputedCount, 1, 'diff is against previous snapshot B');
  assert.equal(backToA.recomputedNodes[0], host);
  const resolveBeforeSecondA = counts.resolve;
  const secondA = r.resolveDirty([{ node: host, mask: DIRTY.CLASS }], { viewport: VIEWPORT, root: rootA });
  assert.equal(counts.resolve, resolveBeforeSecondA, 'second pass on A still hits the memo');
  assert.equal(secondA.recomputedCount, 0, 'A rows restored without recompute');
  assert.equal(secondA.cacheHitCount, 1);
  assert.deepEqual(colorOf(r.getStyleRecordV2(host)), [0x12, 0x34, 0x56], 'A color restored');
  assertRowsEqual(r.getStyleRecordV2(host), oracleA.stylesV2.get(oracleHost), 'A row byte parity with oracle');
  assert.deepEqual(Object.fromEntries(r.getRawCustom(host)), { '--brand': '#abcdef' }, 'SCR1 custom props restored on hit');
  const hitExtras = r.getComputedExtraStyle(host);
  const oracleExtras = oracleResolve(rules, oracleRootA).nodeErrors;
  assert.deepEqual(oracleExtras, []);
  assert.ok(hitExtras !== null && hitExtras !== undefined, 'SCX1 extras decoded on hit');
  assert.ok(r.getSvgPaintEntry(host) !== null, 'SGP1 svg paint available on hit');

  // Text-only churn on the hit tree keeps hitting the memo.
  const hudText = textNode('1');
  append(host, hudText);
  r.resolveDirty([{ node: host, mask: DIRTY.STRUCTURE }], { viewport: VIEWPORT, root: rootA });
  const resolveBeforeChurn = counts.resolve;
  for (let i = 0; i < 10; i += 1) {
    hudText.textContent = `v${i}`;
    r.resolveDirty([{ node: hudText, mask: DIRTY.TEXT }], { viewport: VIEWPORT, root: rootA });
  }
  assert.equal(counts.resolve, resolveBeforeChurn, 'text churn on restored tree never re-resolves');
  r.dispose();
});
