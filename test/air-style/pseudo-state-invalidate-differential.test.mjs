import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { readStyleF32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { STYLE_U32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { el } from './helpers.mjs';

// M1046: differential pseudo-state invalidation. A cached (memoized)
// resolver must return exactly what a fresh resolver returns after an
// in-place hover/active/focus transition behind a stable `pseudoStates`
// source — for the element itself and for dependents whose match depends on
// another element's state (descendant, adjacent sibling, :has(), :is(),
// pseudo-element). Each scenario resolves twice at the initial state first
// (exercising _cache + _entryMemo + _preparedMemo + _contextMemo), flips the
// state in place, and compares against a fresh resolver at the same state,
// in both directions. Values are asserted to actually change, so a vacuous
// always-equal comparison cannot pass.

const VP = { width: 1000, height: 800 };
const EPS = 1e-4;
const ch = (v) => v / 255;

const RULES = [
  { selector: '.btn', declarations: { backgroundColor: 'rgb(10, 20, 30)', opacity: '1' } },
  { selector: '.btn:hover', declarations: { backgroundColor: 'rgb(200, 10, 10)', opacity: '0.9' } },
  { selector: '.btn:active', declarations: { backgroundColor: 'rgb(0, 0, 200)' } },
  { selector: '.btn:focus-visible', declarations: { backgroundColor: 'rgb(0, 200, 0)' } },
  { selector: '.btn:focus-within', declarations: { outlineColor: 'rgb(1, 2, 3)' } },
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
  return readStyleF32(rec, slot);
}

function near(actual, expected, msg) {
  assert.ok(Math.abs(actual - expected) <= EPS, `${msg}: expected ${expected}, got ${actual}`);
}

function assertSameStyles(cachedRes, freshRes, nodes, label) {
  for (const [name, node] of Object.entries(nodes)) {
    if (name === 'root') continue;
    const a = cachedRes.styles.get(node);
    const b = freshRes.styles.get(node);
    assert.ok(a && b, `${label}: record for ${name}`);
    for (let i = 0; i < 80; i += 1) {
      const av = a.f32[i];
      const bv = b.f32[i];
      if (av !== bv) {
        // Unset UNIT slots read back as NaN on both sides; finite values must
        // agree to float32 rounding noise (computed identically).
        const bothNaN = Number.isNaN(av) && Number.isNaN(bv);
        assert.ok(bothNaN || (Number.isFinite(av) && Number.isFinite(bv) && Math.abs(av - bv) <= 1e-5),
          `${label}: ${name} word ${i} cached ${av} != fresh ${bv}`);
      }
    }
    assert.deepEqual(Array.from(a.u32), Array.from(b.u32), `${label}: ${name} u32 words`);
  }
}

function freshResolve(nodes, opts) {
  return new StyleResolver().setRules(RULES).resolveTree(nodes.root, opts);
}

// Drive one source through off -> on -> off -> on, comparing the long-lived
// cached resolver against a fresh resolver at every step.
function runSourceScenario(label, makeSource) {
  const nodes = buildTree();
  const { opts, set } = makeSource(nodes);
  const r = new StyleResolver().setRules(RULES);

  const off1 = r.resolveTree(nodes.root, opts);
  const off2 = r.resolveTree(nodes.root, opts);
  assert.equal(off1.recomputedCount, 7, `${label}: first pass computes all elements`);
  assert.equal(off2.recomputedCount, 0, `${label}: steady-state second pass is all cache hits`);
  assert.equal(off2.cacheHitCount, 7, `${label}: steady-state hits`);
  assertSameStyles(off2, freshResolve(nodes, opts), nodes, `${label} initial-off`);
  near(channel(off2.styles.get(nodes.btn), STYLE_U32.BG_COLOR_R), ch(10), `${label}: base bgR`);
  near(channel(off2.styles.get(nodes.t), STYLE_U32.OPACITY), 1, `${label}: base child opacity`);
  near(channel(off2.styles.get(nodes.tip), STYLE_U32.OPACITY), 1, `${label}: base tip opacity`);

  set(true);
  const on1 = r.resolveTree(nodes.root, opts);
  assertSameStyles(on1, freshResolve(nodes, opts), nodes, `${label} hover-on`);
  near(channel(on1.styles.get(nodes.btn), STYLE_U32.BG_COLOR_R), ch(200), `${label}: hover bgR applies (not stale base)`);
  near(channel(on1.styles.get(nodes.btn), STYLE_U32.OPACITY), 0.9, `${label}: hover opacity`);
  near(channel(on1.styles.get(nodes.t), STYLE_U32.OPACITY), 0.5, `${label}: .btn:hover .t descendant`);
  near(channel(on1.styles.get(nodes.tip), STYLE_U32.OPACITY), 0.25, `${label}: .row:hover + .tip sibling`);
  near(channel(on1.styles.get(nodes.card), STYLE_U32.BG_COLOR_R), ch(9), `${label}: .card:is(:hover)`);
  near(channel(on1.styles.get(nodes.btn), STYLE_U32.ML), 0, `${label}: .btn:not(:hover) margin drops`);
  const on2 = r.resolveTree(nodes.root, opts);
  assert.equal(on2.recomputedCount, 0, `${label}: hover-on steady state is cache hits (no per-pass over-invalidation)`);
  set(false); // restore for callers that reuse the source object across scenarios

  set(false);
  const off3 = r.resolveTree(nodes.root, opts);
  assertSameStyles(off3, freshResolve(nodes, opts), nodes, `${label} hover-off-again`);
  near(channel(off3.styles.get(nodes.btn), STYLE_U32.BG_COLOR_R), ch(10), `${label}: bgR returns to base after leave`);
  near(channel(off3.styles.get(nodes.t), STYLE_U32.OPACITY), 1, `${label}: child opacity returns after leave`);
  near(channel(off3.styles.get(nodes.tip), STYLE_U32.OPACITY), 1, `${label}: tip opacity returns after leave`);
  near(channel(off3.styles.get(nodes.btn), STYLE_U32.ML), 3, `${label}: .btn:not(:hover) margin returns`);

  set(true);
  const on3 = r.resolveTree(nodes.root, opts);
  assertSameStyles(on3, freshResolve(nodes, opts), nodes, `${label} hover-reenter`);
  near(channel(on3.styles.get(nodes.t), STYLE_U32.OPACITY), 0.5, `${label}: re-enter reapplies descendant rule`);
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
  const r = new StyleResolver().setRules(RULES);
  nodes.btn._pseudo = new Set();
  r.resolveTree(nodes.root, opts);
  r.resolveTree(nodes.root, opts);

  nodes.btn._pseudo.add('active');
  const active = r.resolveTree(nodes.root, opts);
  assertSameStyles(active, freshResolve(nodes, opts), nodes, 'active-on');
  near(channel(active.styles.get(nodes.btn), STYLE_U32.BG_COLOR_B), ch(200), ':active bgB applies');

  nodes.btn._pseudo.delete('active');
  nodes.btn._pseudo.add('focus-visible');
  const focusVis = r.resolveTree(nodes.root, opts);
  assertSameStyles(focusVis, freshResolve(nodes, opts), nodes, 'focus-visible-on');
  near(channel(focusVis.styles.get(nodes.btn), STYLE_U32.BG_COLOR_G), ch(200), ':focus-visible bgG applies');
  near(channel(focusVis.styles.get(nodes.btn), STYLE_U32.BG_COLOR_B), 0, ':active bgB gone (focus-visible green has B=0)');

  nodes.btn._pseudo.delete('focus-visible');
  const neither = r.resolveTree(nodes.root, opts);
  assertSameStyles(neither, freshResolve(nodes, opts), nodes, 'focus-visible-off');
  near(channel(neither.styles.get(nodes.btn), STYLE_U32.BG_COLOR_G), ch(20), 'base bgG after leave');
  near(channel(neither.styles.get(nodes.btn), STYLE_U32.BG_COLOR_B), ch(30), 'base bgB after leave');
  // A second full cycle proves repeated transitions stay correct.
  nodes.btn._pseudo.add('active');
  const activeAgain = r.resolveTree(nodes.root, opts);
  assertSameStyles(activeAgain, freshResolve(nodes, opts), nodes, 'active-reenter');
  near(channel(activeAgain.styles.get(nodes.btn), STYLE_U32.BG_COLOR_B), ch(200), ':active reapplies on re-enter');
});

test('M1046 differential: :focus-within follows descendant focus gain/loss', () => {
  const nodes = buildTree();
  const opts = {
    viewport: VP,
    pseudoStates: (node) => (node && node._pseudo instanceof Set ? node._pseudo : null),
  };
  const r = new StyleResolver().setRules(RULES);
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

  setFocusWithin(false);
  const off = r.resolveTree(nodes.root, opts);
  assertSameStyles(off, freshResolve(nodes, opts), nodes, 'focus-within-off');
});

test('M1046 differential: :has(:hover) tracks a descendant hover transition', () => {
  const nodes = buildTree();
  const opts = {
    viewport: VP,
    pseudoStates: (node) => (node && node._pseudo instanceof Set ? node._pseudo : null),
  };
  const r = new StyleResolver().setRules(RULES);
  nodes.inner._pseudo = new Set();
  r.resolveTree(nodes.root, opts);
  const off = r.resolveTree(nodes.root, opts);
  near(channel(off.styles.get(nodes.row), STYLE_U32.BG_COLOR_A), 0, ':has off: row transparent');

  nodes.inner._pseudo.add('hover');
  const on = r.resolveTree(nodes.root, opts);
  assertSameStyles(on, freshResolve(nodes, opts), nodes, 'has-hover-on');
  near(channel(on.styles.get(nodes.row), STYLE_U32.BG_COLOR_R), ch(1), ':has(:hover) row bgR applies');

  nodes.inner._pseudo.delete('hover');
  const off2 = r.resolveTree(nodes.root, opts);
  assertSameStyles(off2, freshResolve(nodes, opts), nodes, 'has-hover-off');
  near(channel(off2.styles.get(nodes.row), STYLE_U32.BG_COLOR_A), 0, ':has off again: row transparent');
});

test('M1046 differential: pseudo-element .btn:hover::before enter/leave via resolvePseudo', () => {
  const nodes = buildTree();
  const opts = {
    viewport: VP,
    pseudoStates: (node) => (node && node._pseudo instanceof Set ? node._pseudo : null),
  };
  const r = new StyleResolver().setRules(RULES);
  nodes.btn._pseudo = new Set();
  // Exercise both caches at the initial state first.
  r.resolveTree(nodes.root, opts);
  const baseBefore = r.resolvePseudo(nodes.btn, '::before', opts);
  assert.ok(baseBefore, 'base ::before resolves');
  near(channel(baseBefore, STYLE_U32.BG_COLOR_R), ch(5), 'base ::before bgR');

  nodes.btn._pseudo.add('hover');
  const hoverBefore = r.resolvePseudo(nodes.btn, '::before', opts);
  assert.ok(hoverBefore, 'hover ::before resolves');
  near(channel(hoverBefore, STYLE_U32.BG_COLOR_R), ch(9), ':hover::before bgR applies (not stale base)');
  const freshHover = new StyleResolver().setRules(RULES).resolvePseudo(nodes.btn, '::before', opts);
  assert.deepEqual(Array.from(hoverBefore.u32), Array.from(freshHover.u32), 'hover ::before equals fresh u32');

  nodes.btn._pseudo.delete('hover');
  const leaveBefore = r.resolvePseudo(nodes.btn, '::before', opts);
  assert.ok(leaveBefore, 'leave ::before resolves');
  near(channel(leaveBefore, STYLE_U32.BG_COLOR_R), ch(5), '::before bgR returns to base after leave');
});

test('M1046 differential: resolveNode on a child tracks ancestor hover transitions', () => {
  const nodes = buildTree();
  const opts = {
    viewport: VP,
    pseudoStates: (node) => (node && node._pseudo instanceof Set ? node._pseudo : null),
  };
  const r = new StyleResolver().setRules(RULES);
  nodes.btn._pseudo = new Set();
  r.resolveTree(nodes.root, opts);
  r.resolveTree(nodes.root, opts);
  near(channel(r.resolveNode(nodes.t, opts), STYLE_U32.OPACITY), 1, 'child base opacity via resolveNode');

  nodes.btn._pseudo.add('hover');
  near(channel(r.resolveNode(nodes.t, opts), STYLE_U32.OPACITY), 0.5, 'child opacity after ancestor hover (resolveNode)');

  nodes.btn._pseudo.delete('hover');
  near(channel(r.resolveNode(nodes.t, opts), STYLE_U32.OPACITY), 1, 'child opacity after ancestor leave (resolveNode)');
});

test('M1046: explicit invalidatePseudoState forces re-resolution for fn sources', () => {
  const nodes = buildTree();
  const state = new Set();
  const fn = (node) => (state.has(node) ? ['hover'] : []);
  const opts = { viewport: VP, pseudoStates: fn };
  const r = new StyleResolver().setRules(RULES);
  r.resolveTree(nodes.root, opts);
  const steady = r.resolveTree(nodes.root, opts);
  assert.equal(steady.recomputedCount, 0, 'steady state is all hits before explicit invalidation');

  state.add(nodes.btn);
  const epoch = r.invalidatePseudoState(fn);
  assert.equal(typeof epoch, 'number', 'invalidatePseudoState returns the epoch');
  assert.ok(epoch >= 1, 'epoch advanced');
  const on = r.resolveTree(nodes.root, opts);
  assertSameStyles(on, freshResolve(nodes, opts), nodes, 'after invalidatePseudoState');
  near(channel(on.styles.get(nodes.btn), STYLE_U32.BG_COLOR_R), ch(200), 'hover applies after explicit invalidation');

  // Enumerable sources are already fingerprinted: explicit call is a no-op.
  const setSource = new Set();
  assert.equal(r.invalidatePseudoState(setSource), 0, 'Set source needs no epoch');
});

test('M1046: non-stateful stylesheet keeps exact cache behavior under fn mutation', () => {
  const nodes = buildTree();
  const rules = [{ selector: '.btn', declarations: { backgroundColor: 'rgb(10, 20, 30)' } }];
  const fn = (node) => (node && node._pseudo instanceof Set ? node._pseudo : null);
  const opts = { viewport: VP, pseudoStates: fn };
  const r = new StyleResolver().setRules(rules);
  nodes.btn._pseudo = new Set();
  const first = r.resolveTree(nodes.root, opts);
  assert.equal(first.recomputedCount, 7, 'non-stateful: every element computed once');
  nodes.btn._pseudo.add('hover');
  const second = r.resolveTree(nodes.root, opts);
  // No epoch machinery fires; only the pre-existing per-node pseudoKey check
  // recomputes the mutated node itself (its match cannot change anyway).
  assert.equal(second.recomputedCount, 1, 'non-stateful rules: no epoch-wide invalidation');
  assert.equal(r._pseudoEpoch, 0, 'non-stateful rules: epoch never moves');
  near(channel(second.styles.get(nodes.btn), STYLE_U32.BG_COLOR_R), ch(10), 'non-stateful value unchanged');
});
