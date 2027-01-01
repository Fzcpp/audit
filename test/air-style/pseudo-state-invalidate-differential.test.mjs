import test from 'node:test';
import assert from 'node:assert/strict';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import { STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { STYLE_V2_PAINT_WORD as CONTRACT_PAINT_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import { readV2F32 } from '../../src/air-runtime/style-record-v2-normalize.mjs';
import { el } from './helpers.mjs';

const CHANNEL = Object.freeze({
  BG_COLOR_R: 'bgColorR',
  BG_COLOR_G: 'bgColorG',
  BG_COLOR_B: 'bgColorB',
  BG_COLOR_A: 'bgColorA',
  OPACITY: 'opacity',
  ML: 'marginLeft',
});

// M1046: differential pseudo-state invalidation on the kernel style resolver.
// A long-lived kernel session must return exactly what a fresh kernel session
// returns after an in-place hover/active/focus transition behind a stable
// `pseudoStates` source — for the element itself and for dependents whose
// match depends on another element's state (descendant, adjacent sibling,
// :has(), :is(), pseudo-element). Each scenario resolves twice at the initial
// state first (steady state), flips the state in place, and compares against a
// fresh kernel session at the same state, in both directions. Values are
// asserted to actually change, so a vacuous always-equal comparison cannot
// pass.

const VP = { width: 1000, height: 800 };
const EPS = 1e-4;
const ch = (v) => v / 255;

const RULES = [
  { selector: '.btn', declarations: { backgroundColor: 'rgb(10, 20, 30)', opacity: '1' } },
  { selector: '.btn:hover', declarations: { backgroundColor: 'rgb(200, 10, 10)', opacity: '0.9' } },
  { selector: '.btn:active', declarations: { backgroundColor: 'rgb(0, 0, 200)' } },
  { selector: '.btn:focus-visible', declarations: { backgroundColor: 'rgb(0, 200, 0)' } },
  { selector: '.btn:focus-within', declarations: { backgroundColor: 'rgb(1, 2, 3)' } },
  { selector: '.btn:hover .t', declarations: { opacity: '0.5' } },
  { selector: '.row:hover + .tip', declarations: { opacity: '0.25' } },
  { selector: '.row:has(:hover)', declarations: { backgroundColor: 'rgb(1, 2, 3)' } },
  { selector: '.card:is(:hover)', declarations: { backgroundColor: 'rgb(9, 8, 7)' } },
  { selector: '.btn:not(:hover)', declarations: { marginLeft: '3px' } },
  { selector: '.btn:hover::before', declarations: { content: '"H"', backgroundColor: 'rgb(9, 9, 9)' } },
  { selector: '.btn::before', declarations: { content: '"B"', backgroundColor: 'rgb(5, 5, 5)' } },
];

function buildTree() {
  const t = el('span', { className: 't' });
  const btn = el('button', { className: 'btn', children: [t] });
  const inner = el('span', { className: 'inner' });
  const row = el('div', { className: 'row', children: [inner] });
  const tip = el('div', { className: 'tip' });
  const card = el('div', { className: 'card' });
  const root = el('div', { children: [btn, row, tip, card] });
  return { root, btn, t, row, inner, tip, card };
}

function channel(rec, slot) {
  assert.ok(rec, 'style record must exist');
  switch (slot) {
    case CHANNEL.BG_COLOR_R: return readV2F32(rec, CONTRACT_PAINT_WORD.BACKGROUND_COLOR_R);
    case CHANNEL.BG_COLOR_G: return readV2F32(rec, CONTRACT_PAINT_WORD.BACKGROUND_COLOR_G);
    case CHANNEL.BG_COLOR_B: return readV2F32(rec, CONTRACT_PAINT_WORD.BACKGROUND_COLOR_B);
    case CHANNEL.BG_COLOR_A: return readV2F32(rec, CONTRACT_PAINT_WORD.BACKGROUND_COLOR_A);
    case CHANNEL.OPACITY: return readV2F32(rec, STYLE_V2_WORD.OPACITY_VALUE);
    case CHANNEL.ML: return readV2F32(rec, STYLE_V2_WORD.MARGIN_LEFT_VALUE);
    default: throw new Error('unknown slot');
  }
}

function near(actual, expected, msg) {
  assert.ok(Math.abs(actual - expected) <= EPS, `${msg}: expected ${expected}, got ${actual}`);
}

function assertSameStyles(cachedRes, freshRes, nodes, label) {
  for (const [name, node] of Object.entries(nodes)) {
    if (name === 'root') continue;
    const a = cachedRes.stylesV2.get(node);
    const b = freshRes.stylesV2.get(node);
    assert.ok(a && b, `${label}: record for ${name}`);
    assert.deepEqual(Array.from(a), Array.from(b), `${label}: ${name} v2 u32 words`);
  }
}

function freshResolve(nodes, opts) {
  const fresh = createKernelTestHarness(RULES);
  try {
    return fresh.resolveTree(nodes.root, opts);
  } finally {
    fresh.dispose();
  }
}

// Drive one source through off -> on -> off -> on, comparing the long-lived
// kernel session against a fresh kernel session at every step.
function runSourceScenario(label, makeSource) {
  const nodes = buildTree();
  const { opts, set } = makeSource(nodes);
  const r = createKernelTestHarness(RULES);
  try {
    const off1 = r.resolveTree(nodes.root, opts);
    const off2 = r.resolveTree(nodes.root, opts);
    assert.equal(off1.recomputedCount, 7, `${label}: first pass computes all elements`);
    assert.equal(off2.recomputedCount, 0, `${label}: steady-state second pass is all cache hits`);
    assert.equal(off2.cacheHitCount, 7, `${label}: steady-state hits`);
    assertSameStyles(off2, freshResolve(nodes, opts), nodes, `${label} initial-off`);
    near(channel(off2.stylesV2.get(nodes.btn), CHANNEL.BG_COLOR_R), ch(10), `${label}: base bgR`);
    near(channel(off2.stylesV2.get(nodes.t), CHANNEL.OPACITY), 1, `${label}: base child opacity`);
    near(channel(off2.stylesV2.get(nodes.tip), CHANNEL.OPACITY), 1, `${label}: base tip opacity`);

    set(true);
    const on1 = r.resolveTree(nodes.root, opts);
    assertSameStyles(on1, freshResolve(nodes, opts), nodes, `${label} hover-on`);
    near(channel(on1.stylesV2.get(nodes.btn), CHANNEL.BG_COLOR_R), ch(200), `${label}: hover bgR applies (not stale base)`);
    near(channel(on1.stylesV2.get(nodes.btn), CHANNEL.OPACITY), 0.9, `${label}: hover opacity`);
    near(channel(on1.stylesV2.get(nodes.t), CHANNEL.OPACITY), 0.5, `${label}: .btn:hover .t descendant`);
    near(channel(on1.stylesV2.get(nodes.tip), CHANNEL.OPACITY), 0.25, `${label}: .row:hover + .tip sibling`);
    near(channel(on1.stylesV2.get(nodes.card), CHANNEL.BG_COLOR_R), ch(9), `${label}: .card:is(:hover)`);
    near(channel(on1.stylesV2.get(nodes.btn), CHANNEL.ML), 0, `${label}: .btn:not(:hover) margin drops`);
    assert.ok(on1.recomputedCount > 0, `${label}: hover-on recomputes the affected rows`);
    const on2 = r.resolveTree(nodes.root, opts);
    assert.equal(on2.recomputedCount, 0, `${label}: hover-on steady state is cache hits (no per-pass over-invalidation)`);
    assert.equal(on2.cacheHitCount, 7, `${label}: hover-on steady state hits`);
    set(false); // restore for callers that reuse the source object across scenarios

    set(false);
    const off3 = r.resolveTree(nodes.root, opts);
    assertSameStyles(off3, freshResolve(nodes, opts), nodes, `${label} hover-off-again`);
    near(channel(off3.stylesV2.get(nodes.btn), CHANNEL.BG_COLOR_R), ch(10), `${label}: bgR returns to base after leave`);
    near(channel(off3.stylesV2.get(nodes.t), CHANNEL.OPACITY), 1, `${label}: child opacity returns after leave`);
    near(channel(off3.stylesV2.get(nodes.tip), CHANNEL.OPACITY), 1, `${label}: tip opacity returns after leave`);
    near(channel(off3.stylesV2.get(nodes.btn), CHANNEL.ML), 3, `${label}: .btn:not(:hover) margin returns`);

    set(true);
    const on3 = r.resolveTree(nodes.root, opts);
    assertSameStyles(on3, freshResolve(nodes, opts), nodes, `${label} hover-reenter`);
    near(channel(on3.stylesV2.get(nodes.t), CHANNEL.OPACITY), 0.5, `${label}: re-enter reapplies descendant rule`);
  } finally {
    r.dispose();
  }
}

test('M1046 differential: fn pseudoStates over per-node _pseudo (single-tree default source shape)', () => {
  runSourceScenario('fn/_pseudo', (nodes) => ({
    opts: {
      viewport: VP,
      pseudoStates: (node) => (node && node._pseudo instanceof Set ? node._pseudo : null),
    },
    set: (on) => {
      for (const n of [nodes.btn, nodes.row, nodes.card]) {
        n._pseudo = n._pseudo || new Set();
        if (on) n._pseudo.add('hover'); else n._pseudo.delete('hover');
      }
    },
  }));
});

test('M1046 differential: stable fn over a mutable external per-node Set', () => {
  runSourceScenario('fn/external-set', (nodes) => {
    const hovered = new Set();
    return {
      opts: { viewport: VP, pseudoStates: (node) => (hovered.has(node) ? ['hover'] : []) },
      set: (on) => {
        for (const n of [nodes.btn, nodes.row, nodes.card]) {
          if (on) hovered.add(n); else hovered.delete(n);
        }
      },
    };
  });
});

test('M1046 differential: WeakMap pseudoStates mutated in place', () => {
  runSourceScenario('weakmap', (nodes) => {
    const map = new WeakMap();
    return {
      opts: { viewport: VP, pseudoStates: map },
      set: (on) => {
        for (const n of [nodes.btn, nodes.row, nodes.card]) {
          if (on) map.set(n, ['hover']); else map.delete(n);
        }
      },
    };
  });
});

test('M1046 differential: Map pseudoStates first entry for a previously absent node', () => {
  runSourceScenario('map', (nodes) => {
    const map = new Map();
    return {
      opts: { viewport: VP, pseudoStates: map },
      set: (on) => {
        map.clear();
        if (on) {
          map.set(nodes.btn, ['hover']);
          map.set(nodes.row, ['hover']);
          map.set(nodes.card, ['hover']);
        }
      },
    };
  });
});

test('M1046 differential: plain-object pseudoStates keyed by nodeId', () => {
  runSourceScenario('object-by-nodeId', (nodes) => {
    const byId = {};
    return {
      opts: { viewport: VP, pseudoStates: byId },
      set: (on) => {
        for (const n of [nodes.btn, nodes.row, nodes.card]) delete byId[n.nodeId];
        if (on) {
          byId[nodes.btn.nodeId] = ['hover'];
          byId[nodes.row.nodeId] = ['hover'];
          byId[nodes.card.nodeId] = ['hover'];
        }
      },
    };
  });
});

test('M1046 differential: global Set / boolean-object / array sources mutated in place', () => {
  const globalSet = new Set();
  runSourceScenario('global-set', () => ({
    opts: { viewport: VP, pseudoStates: globalSet },
    set: (on) => { if (on) globalSet.add('hover'); else globalSet.delete('hover'); },
  }));

  const boolObj = { hover: false };
  runSourceScenario('boolean-object', () => ({
    opts: { viewport: VP, pseudoStates: boolObj },
    set: (on) => { boolObj.hover = on; },
  }));

  const arr = [];
  runSourceScenario('array', () => ({
    opts: { viewport: VP, pseudoStates: arr },
    set: (on) => { arr.length = 0; if (on) arr.push('hover'); },
  }));
});

test('M1046 differential: :active and :focus-visible transitions use the same path', () => {
  const nodes = buildTree();
  const opts = {
    viewport: VP,
    pseudoStates: (node) => (node && node._pseudo instanceof Set ? node._pseudo : null),
  };
  const r = createKernelTestHarness(RULES);
  try {
    nodes.btn._pseudo = new Set();
    r.resolveTree(nodes.root, opts);
    r.resolveTree(nodes.root, opts);

    nodes.btn._pseudo.add('active');
    const active = r.resolveTree(nodes.root, opts);
    assertSameStyles(active, freshResolve(nodes, opts), nodes, 'active-on');
    near(channel(active.stylesV2.get(nodes.btn), CHANNEL.BG_COLOR_B), ch(200), ':active bgB applies');

    nodes.btn._pseudo.delete('active');
    nodes.btn._pseudo.add('focus-visible');
    const focusVis = r.resolveTree(nodes.root, opts);
    assertSameStyles(focusVis, freshResolve(nodes, opts), nodes, 'focus-visible-on');
    near(channel(focusVis.stylesV2.get(nodes.btn), CHANNEL.BG_COLOR_G), ch(200), ':focus-visible bgG applies');
    near(channel(focusVis.stylesV2.get(nodes.btn), CHANNEL.BG_COLOR_B), 0, ':active bgB gone (focus-visible green has B=0)');

    nodes.btn._pseudo.delete('focus-visible');
    const neither = r.resolveTree(nodes.root, opts);
    assertSameStyles(neither, freshResolve(nodes, opts), nodes, 'focus-visible-off');
    near(channel(neither.stylesV2.get(nodes.btn), CHANNEL.BG_COLOR_G), ch(20), 'base bgG after leave');
    near(channel(neither.stylesV2.get(nodes.btn), CHANNEL.BG_COLOR_B), ch(30), 'base bgB after leave');
    // A second full cycle proves repeated transitions stay correct.
    nodes.btn._pseudo.add('active');
    const activeAgain = r.resolveTree(nodes.root, opts);
    assertSameStyles(activeAgain, freshResolve(nodes, opts), nodes, 'active-reenter');
    near(channel(activeAgain.stylesV2.get(nodes.btn), CHANNEL.BG_COLOR_B), ch(200), ':active reapplies on re-enter');
  } finally {
    r.dispose();
  }
});

test('M1046 differential: :focus-within follows descendant focus gain/loss', () => {
  const nodes = buildTree();
  const opts = {
    viewport: VP,
    pseudoStates: (node) => (node && node._pseudo instanceof Set ? node._pseudo : null),
  };
  const r = createKernelTestHarness(RULES);
  try {
    const setFocusWithin = (on) => {
      nodes.btn._pseudo = nodes.btn._pseudo || new Set();
      if (on) nodes.btn._pseudo.add('focus-within'); else nodes.btn._pseudo.delete('focus-within');
    };
    r.resolveTree(nodes.root, opts);
    r.resolveTree(nodes.root, opts);

    setFocusWithin(true);
    const on = r.resolveTree(nodes.root, opts);
    assertSameStyles(on, freshResolve(nodes, opts), nodes, 'focus-within-on');
    assert.ok(on.recomputedCount > 0, ':focus-within transition recomputes (not a stale hit)');
    near(channel(on.stylesV2.get(nodes.btn), CHANNEL.BG_COLOR_R), ch(1), ':focus-within background applies');

    setFocusWithin(false);
    const off = r.resolveTree(nodes.root, opts);
    assertSameStyles(off, freshResolve(nodes, opts), nodes, 'focus-within-off');
    near(channel(off.stylesV2.get(nodes.btn), CHANNEL.BG_COLOR_R), ch(10), 'base background returns after focus-within leaves');
  } finally {
    r.dispose();
  }
});

test('M1046 differential: :has(:hover) tracks a descendant hover transition', () => {
  const nodes = buildTree();
  const opts = {
    viewport: VP,
    pseudoStates: (node) => (node && node._pseudo instanceof Set ? node._pseudo : null),
  };
  const r = createKernelTestHarness(RULES);
  try {
    nodes.inner._pseudo = new Set();
    r.resolveTree(nodes.root, opts);
    const off = r.resolveTree(nodes.root, opts);
    near(channel(off.stylesV2.get(nodes.row), CHANNEL.BG_COLOR_A), 0, ':has off: row transparent');

    nodes.inner._pseudo.add('hover');
    const on = r.resolveTree(nodes.root, opts);
    assertSameStyles(on, freshResolve(nodes, opts), nodes, 'has-hover-on');
    near(channel(on.stylesV2.get(nodes.row), CHANNEL.BG_COLOR_R), ch(1), ':has(:hover) row bgR applies');

    nodes.inner._pseudo.delete('hover');
    const off2 = r.resolveTree(nodes.root, opts);
    assertSameStyles(off2, freshResolve(nodes, opts), nodes, 'has-hover-off');
    near(channel(off2.stylesV2.get(nodes.row), CHANNEL.BG_COLOR_A), 0, ':has off again: row transparent');
  } finally {
    r.dispose();
  }
});

test('M1046 differential: pseudo-element .btn:hover::before enter/leave via resolvePseudo', () => {
  const nodes = buildTree();
  const opts = {
    viewport: VP,
    pseudoStates: (node) => (node && node._pseudo instanceof Set ? node._pseudo : null),
  };
  const r = createKernelTestHarness(RULES);
  try {
    nodes.btn._pseudo = new Set();
    // Exercise both caches at the initial state first.
    r.resolveTree(nodes.root, opts);
    const baseBefore = r.resolvePseudo(nodes.btn, '::before', opts);
    assert.ok(baseBefore, 'base ::before resolves');
    near(channel(baseBefore, CHANNEL.BG_COLOR_R), ch(5), 'base ::before bgR');

    nodes.btn._pseudo.add('hover');
    const hoverBefore = r.resolvePseudo(nodes.btn, '::before', opts);
    assert.ok(hoverBefore, 'hover ::before resolves');
    near(channel(hoverBefore, CHANNEL.BG_COLOR_R), ch(9), ':hover::before bgR applies (not stale base)');
    const fresh = createKernelTestHarness(RULES);
    try {
      fresh.resolveTree(nodes.root, opts);
      const freshHover = fresh.resolvePseudo(nodes.btn, '::before', opts);
      assert.deepEqual(Array.from(hoverBefore), Array.from(freshHover), 'hover ::before equals fresh u32');
    } finally {
      fresh.dispose();
    }

    nodes.btn._pseudo.delete('hover');
    const leaveBefore = r.resolvePseudo(nodes.btn, '::before', opts);
    assert.ok(leaveBefore, 'leave ::before resolves');
    near(channel(leaveBefore, CHANNEL.BG_COLOR_R), ch(5), '::before bgR returns to base after leave');
  } finally {
    r.dispose();
  }
});

test('M1046 differential: resolveNode on a child tracks ancestor hover transitions', () => {
  const nodes = buildTree();
  const opts = {
    viewport: VP,
    pseudoStates: (node) => (node && node._pseudo instanceof Set ? node._pseudo : null),
  };
  const r = createKernelTestHarness(RULES);
  try {
    nodes.btn._pseudo = new Set();
    r.resolveTree(nodes.root, opts);
    r.resolveTree(nodes.root, opts);
    near(channel(r.resolveNode(nodes.t, opts), CHANNEL.OPACITY), 1, 'child base opacity via resolveNode');

    nodes.btn._pseudo.add('hover');
    near(channel(r.resolveNode(nodes.t, opts), CHANNEL.OPACITY), 0.5, 'child opacity after ancestor hover (resolveNode)');

    nodes.btn._pseudo.delete('hover');
    near(channel(r.resolveNode(nodes.t, opts), CHANNEL.OPACITY), 1, 'child opacity after ancestor leave (resolveNode)');
  } finally {
    r.dispose();
  }
});

test('M1046: explicit invalidatePseudoState advances the generation and re-resolves fn sources', () => {
  const nodes = buildTree();
  const state = new Set();
  const fn = (node) => (state.has(node) ? ['hover'] : []);
  const opts = { viewport: VP, pseudoStates: fn };
  const r = createKernelTestHarness(RULES);
  try {
    r.resolveTree(nodes.root, opts);
    const steady = r.resolveTree(nodes.root, opts);
    assert.equal(steady.recomputedCount, 0, 'steady state is all hits before explicit invalidation');

    state.add(nodes.btn);
    const genBefore = r.generation;
    const epoch = r.invalidatePseudoState(fn);
    assert.equal(typeof epoch, 'number', 'invalidatePseudoState returns a number');
    assert.ok(r.generation > genBefore, 'invalidatePseudoState advances the kernel generation');
    const on = r.resolveTree(nodes.root, opts);
    assertSameStyles(on, freshResolve(nodes, opts), nodes, 'after invalidatePseudoState');
    near(channel(on.stylesV2.get(nodes.btn), CHANNEL.BG_COLOR_R), ch(200), 'hover applies after explicit invalidation');

    // Enumerable sources are already fingerprinted: the kernel epoch stays 0.
    const setSource = new Set();
    assert.equal(r.invalidatePseudoState(setSource), 0, 'Set source needs no epoch');
  } finally {
    r.dispose();
  }
});

test('M1046: non-stateful stylesheet keeps exact cache behavior under fn mutation', () => {
  const nodes = buildTree();
  const rules = [{ selector: '.btn', declarations: { backgroundColor: 'rgb(10, 20, 30)' } }];
  const fn = (node) => (node && node._pseudo instanceof Set ? node._pseudo : null);
  const opts = { viewport: VP, pseudoStates: fn };
  const r = createKernelTestHarness(rules);
  try {
    nodes.btn._pseudo = new Set();
    const first = r.resolveTree(nodes.root, opts);
    assert.equal(first.recomputedCount, 7, 'non-stateful: every element computed once');
    nodes.btn._pseudo.add('hover');
    const second = r.resolveTree(nodes.root, opts);
    // No selector can observe the state, so the kernel row diff is empty.
    assert.equal(second.recomputedCount, 0, 'non-stateful rules: no epoch-wide invalidation');
    assert.equal(r._pseudoEpoch, 0, 'non-stateful rules: epoch never moves');
    near(channel(second.stylesV2.get(nodes.btn), CHANNEL.BG_COLOR_R), ch(10), 'non-stateful value unchanged');
  } finally {
    r.dispose();
  }
});
