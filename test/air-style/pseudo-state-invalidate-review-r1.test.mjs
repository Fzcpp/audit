import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { readStyleF32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { STYLE_U32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { el, append } from './helpers.mjs';

const VP = { width: 1000, height: 800 };
const ch = (v) => v / 255;

function near(actual, expected, msg) {
  assert.ok(Math.abs(actual - expected) <= 1e-4, `${msg}: expected ${expected}, got ${actual}`);
}

function opacityOf(rec) {
  assert.ok(rec, 'style record exists');
  return readStyleF32(rec, STYLE_U32.OPACITY);
}

function bgR(rec) {
  assert.ok(rec, 'style record exists');
  return readStyleF32(rec, STYLE_U32.BG_COLOR_R);
}

function assertNodeMatchesFresh(cachedR, node, opts, rules, label) {
  const fresh = new StyleResolver().setRules(rules);
  const want = fresh.resolveNode(node, opts);
  const got = cachedR.resolveNode(node, opts);
  assert.ok(got && want, `${label}: records exist`);
  for (let i = 0; i < 80; i++) {
    const a = got.f32[i];
    const b = want.f32[i];
    const ok = (Number.isNaN(a) && Number.isNaN(b))
      || (Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 1e-5);
    assert.ok(ok, `${label}: word ${i} cached ${a} != fresh ${b}`);
  }
  assert.deepEqual(Array.from(got.u32), Array.from(want.u32), `${label}: u32 words match fresh`);
}

function makePerNodeSources(nodes) {
  return [
    ['fn/external-set', () => {
      const set = new Set();
      return {
        opts: { viewport: VP, pseudoStates: (n) => (set.has(n) ? ['hover'] : []) },
        put: (n, st, on) => { if (st === 'hover') { if (on) set.add(n); else set.delete(n); } },
      };
    }],
    ['fn/_pseudo', () => {
      return {
        opts: { viewport: VP, pseudoStates: (n) => (n && n._pseudo instanceof Set ? n._pseudo : null) },
        put: (n, st, on) => {
          n._pseudo = n._pseudo instanceof Set ? n._pseudo : new Set();
          if (on) n._pseudo.add(st); else n._pseudo.delete(st);
        },
      };
    }],
    ['weakmap', () => {
      const wm = new WeakMap();
      return {
        opts: { viewport: VP, pseudoStates: wm },
        put: (n, st, on) => {
          const cur = new Set(wm.get(n) || []);
          if (on) cur.add(st); else cur.delete(st);
          if (cur.size === 0) wm.delete(n); else wm.set(n, Array.from(cur));
        },
      };
    }],
  ];
}

// P1-1: stylesheets whose ONLY stateful selectors are nested inside
// :is() / :where() / :not() / :has(). There is deliberately NO top-level
// `.btn:hover` or `.btn:active` rule anywhere in these sheets.
const NESTED_ONLY_CASES = [
  { name: ':is(.btn:hover) .label', selector: ':is(.btn:hover) .label', target: 'btn', query: 'label', ruleVal: 0.5, initial: 1, after: 0.5 },
  { name: ':where(.btn:hover) .label', selector: ':where(.btn:hover) .label', target: 'btn', query: 'label', ruleVal: 0.5, initial: 1, after: 0.5 },
  { name: ':not(:hover) .label', selector: ':not(:hover) .label', target: 'rootAndBtn', query: 'label', ruleVal: 0.5, initial: 0.5, after: 1 },
  { name: '.btn:not(:hover) .label', selector: '.btn:not(:hover) .label', target: 'btn', query: 'label', ruleVal: 0.5, initial: 0.5, after: 1 },
  { name: ':is(.btn:not(:hover)) .label', selector: ':is(.btn:not(:hover)) .label', target: 'btn', query: 'label', ruleVal: 0.5, initial: 0.5, after: 1 },
  { name: '.row:has(:hover)', selector: '.row:has(:hover)', target: 'inner', query: 'row', ruleVal: 0.5, initial: 1, after: 0.5 },
  { name: '.row:has(.inner:hover)', selector: '.row:has(.inner:hover)', target: 'inner', query: 'row', ruleVal: 0.5, initial: 1, after: 0.5 },
  { name: '.row:has(> .inner:hover) .label', selector: '.row:has(> .inner:hover) .label', target: 'inner', query: 'rowLabel', ruleVal: 0.5, initial: 1, after: 0.5 },
];

for (const c of NESTED_ONLY_CASES) {
  test(`M1046 r1 P1-1 nested-only sheet ${c.name} invalidates across fn/Set/_pseudo/WeakMap`, () => {
    const rules = [
      { selector: c.selector, declarations: { opacity: String(c.ruleVal) } },
    ];
    for (const [srcName, makeSrc] of makePerNodeSources()) {
      const label = el('span', { className: 'label' });
      const rowLabel = el('span', { className: 'label' });
      const inner = el('span', { className: 'inner' });
      const btn = el('button', { className: 'btn', children: [label] });
      const row = el('div', { className: 'row', children: [inner, rowLabel] });
      const root = el('div', { children: [btn, row] });
      const { opts, put } = makeSrc();
      const r = new StyleResolver().setRules(rules);
      assert.equal(r._pseudoHasStatefulRules, true, `${srcName} ${c.name}: scanner detects nested stateful rule`);
      assert.ok(r._elemPseudoDepMask !== 0, `${srcName} ${c.name}: dependency plan has relative bits (or self-only rules excluded)`);

      const q = c.query || 'label';
      const qNode = { label, rowLabel, row, btn }[q];
      const tNodes = c.target === 'btn' ? [btn] : (c.target === 'rootAndBtn' ? [root, btn] : [inner]);

      r.resolveTree(root, opts);
      r.resolveTree(root, opts);
      near(opacityOf(r.resolveNode(qNode, opts)), c.initial, `${srcName} ${c.name} initial`);
      assertNodeMatchesFresh(r, qNode, opts, rules, `${srcName} ${c.name} initial-fresh`);

      for (const t of tNodes) put(t, 'hover', true);
      near(opacityOf(r.resolveNode(qNode, opts)), c.after, `${srcName} ${c.name} after hover-enter`);
      assertNodeMatchesFresh(r, qNode, opts, rules, `${srcName} ${c.name} on-fresh`);

      for (const t of tNodes) put(t, 'hover', false);
      near(opacityOf(r.resolveNode(qNode, opts)), c.initial, `${srcName} ${c.name} after hover-leave`);
      assertNodeMatchesFresh(r, qNode, opts, rules, `${srcName} ${c.name} off-fresh`);
    }
  });
}

test('M1046 r1 P1-1 nested-only :active / :focus-visible selectors also set stateful flag and invalidate', () => {
  const rules = [
    { selector: '.btn:is(:active, :focus-visible) .label', declarations: { opacity: '0.3' } },
    { selector: '.label', declarations: { opacity: '1' } },
  ];
  const label = el('span', { className: 'label' });
  const btn = el('button', { className: 'btn', children: [label] });
  const root = el('div', { children: [btn] });
  const opts = { viewport: VP, pseudoStates: (n) => (n && n._pseudo ? n._pseudo : null) };
  const r = new StyleResolver().setRules(rules);
  assert.equal(r._pseudoHasStatefulRules, true);
  btn._pseudo = new Set();
  r.resolveTree(root, opts);
  r.resolveTree(root, opts);
  near(opacityOf(r.resolveNode(label, opts)), 1, 'initial label opacity');

  btn._pseudo.add('active');
  near(opacityOf(r.resolveNode(label, opts)), 0.3, ':active applies to label');
  btn._pseudo.delete('active');
  btn._pseudo.add('focus-visible');
  near(opacityOf(r.resolveNode(label, opts)), 0.3, ':focus-visible applies to label');
  btn._pseudo.delete('focus-visible');
  near(opacityOf(r.resolveNode(label, opts)), 1, 'label restored after focus-visible leaves');
});

test('M1046 r1 P1-2 point queries on non-ancestor sibling relatives (.row:hover + .tip / ~ .tip)', () => {
  const rules = [
    { selector: '.row:hover + .tip', declarations: { opacity: '0.25' } },
    { selector: '.row:hover ~ .tip', declarations: { marginLeft: '12px' } },
  ];
  for (const [srcName, makeSrc] of makePerNodeSources().slice(0, 2)) {
    const row = el('div', { className: 'row' });
    const tip = el('div', { className: 'tip' });
    const root = el('div', { children: [row, tip] });
    const { opts, put } = makeSrc();
    const r = new StyleResolver().setRules(rules);

    // Only `tip` and its ancestors get cached by resolveNode(tip); `row` is NOT in _cache.
    r.resolveNode(tip, opts);
    r.resolveNode(tip, opts);
    assert.equal(r._cache.has(row), false, `${srcName}: row (preceding sibling) was never cached`);

    put(row, 'hover', true);
    near(opacityOf(r.resolveNode(tip, opts)), 0.25, `${srcName}: .row:hover + .tip after sibling hover (point query)`);
    assertNodeMatchesFresh(r, tip, opts, rules, `${srcName} tip after sibling hover`);

    put(row, 'hover', false);
    near(opacityOf(r.resolveNode(tip, opts)), 1, `${srcName}: tip restored after sibling leave`);
    put(row, 'hover', true);
    assertNodeMatchesFresh(r, tip, opts, rules, `${srcName} tip re-enter`);
  }
});

test('M1046 r1 P1-2 :focus-visible on preceding sibling updates point query via same path', () => {
  const rules = [
    { selector: '.tip', declarations: { backgroundColor: 'rgb(10, 20, 30)' } },
    { selector: '.row:focus-visible + .tip', declarations: { backgroundColor: 'rgb(0, 200, 10)' } },
  ];
  const row = el('div', { className: 'row' });
  const tip = el('div', { className: 'tip' });
  const root = el('div', { children: [row, tip] });
  const ext = new Set();
  const opts = { viewport: VP, pseudoStates: (n) => (n === row ? ext : null) };
  const r = new StyleResolver().setRules(rules);
  r.resolveNode(tip, opts);
  r.resolveNode(tip, opts);
  near(bgR(r.resolveNode(tip, opts)), ch(10), 'base tip bgR');
  ext.add('focus-visible');
  near(bgR(r.resolveNode(tip, opts)), ch(0), 'focus-visible green rule has R=0');
  near(readStyleF32(r.resolveNode(tip, opts), STYLE_U32.BG_COLOR_G), ch(200), 'focus-visible green applies to tip');
  assertNodeMatchesFresh(r, tip, opts, rules, 'focus-visible tip');
});

test('M1046 r1 P1-2 resolvePseudo on sibling-dependent ::before (including negative memo) tracks sibling hover', () => {
  const rules = [
    { selector: '.tip', declarations: { opacity: '1' } },
    { selector: '.row:hover + .tip::before', declarations: { content: '"H"', opacity: '0.75' } },
  ];
  for (const usePseudo of [false, true]) {
    const row = el('div', { className: 'row' });
    const tip = el('div', { className: 'tip' });
    const root = el('div', { children: [row, tip] });
    const opts = usePseudo
      ? { viewport: VP, pseudoStates: (n) => n._pseudo || null }
      : (() => { const s = new Set(); return { viewport: VP, pseudoStates: (n) => (n === row ? s : null) }; })();
    const setHover = (on) => {
      if (usePseudo) {
        row._pseudo = row._pseudo || new Set();
        if (on) row._pseudo.add('hover'); else row._pseudo.delete('hover');
      } else {
        const s = opts.pseudoStates(row);
        if (on) s.add('hover'); else s.delete('hover');
      }
    };
    const r = new StyleResolver().setRules(rules);
    const fresh = new StyleResolver().setRules(rules);

    // Initially no ::before matches — populates _negPseudoMemo for tip.
    assert.equal(r.resolvePseudo(tip, '::before', opts), null);
    assert.equal(r.resolvePseudo(tip, '::before', opts), null, 'negative memo hit');

    setHover(true);
    const on = r.resolvePseudo(tip, '::before', opts);
    const wantOn = fresh.resolvePseudo(tip, '::before', opts);
    assert.ok(on && wantOn, `${usePseudo}: ::before appears after sibling hover (not stale negative memo)`);
    near(opacityOf(on), 0.75, 'hover ::before opacity');
    assert.deepEqual(Array.from(on.u32), Array.from(wantOn.u32), '::before u32 matches fresh');

    setHover(false);
    const off = r.resolvePseudo(tip, '::before', opts);
    assert.equal(off, null, '::before disappears after sibling leave');
    assert.equal(fresh.resolvePseudo(tip, '::before', opts), null, 'fresh also has no ::before after leave');
  }
});

test('M1046 r1 P1-2 :has(:hover) point query tracks uncached descendant and getRootFontSize tracks sibling root state', () => {
  // 1. .row:has(:hover): only row is in _cache when resolving row point-wise.
  {
    const rules = [{ selector: '.row:has(:hover)', declarations: { opacity: '0.4' } }];
    for (const [srcName, makeSrc] of makePerNodeSources().slice(0, 2)) {
      const inner = el('span', { className: 'inner' });
      const row = el('div', { className: 'row', children: [inner] });
      const root = el('div', { children: [row] });
      const { opts, put } = makeSrc();
      const r = new StyleResolver().setRules(rules);
      r.resolveNode(row, opts);
      r.resolveNode(row, opts);
      assert.equal(r._cache.has(inner), false, `${srcName}: inner was not cached`);
      put(inner, 'hover', true);
      near(opacityOf(r.resolveNode(row, opts)), 0.4, `${srcName}: :has(:hover) point query catches inner hover`);
      put(inner, 'hover', false);
      near(opacityOf(r.resolveNode(row, opts)), 1, `${srcName}: :has(:hover) point query catches inner leave`);
    }
  }
  // 2. getRootFontSize(btn): root html's font-size depends on sibling hover via :has().
  {
    const rules = [
      { selector: 'html', declarations: { fontSize: '16px' } },
      { selector: 'html:has(.inner:focus-visible)', declarations: { fontSize: '24px' } },
    ];
    const html = el('html', {});
    const body = el('body', {});
    const inner = el('span', { className: 'inner' });
    const btn = el('button', { className: 'btn' });
    append(html, body);
    append(body, inner);
    append(body, btn);
    const ext = new Map();
    const opts = { viewport: VP, pseudoStates: (n) => ext.get(n) || null };
    const r = new StyleResolver().setRules(rules);
    assert.equal(r.getRootFontSize(btn, opts), 16);
    assert.equal(r.getRootFontSize(btn, opts), 16);
    ext.set(inner, ['focus-visible']);
    assert.equal(r.getRootFontSize(btn, opts), 24, 'getRootFontSize reflects :focus-visible descendant via :has');
    ext.clear();
    assert.equal(r.getRootFontSize(btn, opts), 16, 'getRootFontSize returns to base after leave');
  }
});

test('M1046 r1 P1-2 subtree-root resolveTree tracks sibling outside the subtree root', () => {
  const rules = [
    { selector: '.row:hover + .box', declarations: { opacity: '0.3' } },
    { selector: '.box', declarations: { opacity: '1' } },
  ];
  for (const [srcName, makeSrc] of makePerNodeSources().slice(0, 2)) {
    const row = el('div', { className: 'row' });
    const leaf = el('span', { className: 'leaf' });
    const box = el('div', { className: 'box', children: [leaf] });
    const root = el('div', { children: [row, box] });
    const { opts, put } = makeSrc();
    const r = new StyleResolver().setRules(rules);

    r.resolveTree(box, opts);
    r.resolveTree(box, opts);
    assert.equal(r._cache.has(row), false, `${srcName}: row outside subtree root not in _cache`);

    put(row, 'hover', true);
    const on = r.resolveTree(box, opts);
    near(opacityOf(on.styles.get(box)), 0.3, `${srcName}: resolveTree(box) sees .row:hover + .box`);
    const freshOn = new StyleResolver().setRules(rules).resolveTree(box, opts);
    assert.deepEqual(Array.from(on.styles.get(box).u32), Array.from(freshOn.styles.get(box).u32));

    put(row, 'hover', false);
    const off = r.resolveTree(box, opts);
    near(opacityOf(off.styles.get(box)), 1, `${srcName}: resolveTree(box) returns to base after leave`);
  }
});

test('M1046 r1 P1-3a point queries do not probe unrelated cached nodes (O(local), not O(_cache))', () => {
  // Deterministic cost check via source call counts (independent of machine timing).
  const rules = [{ selector: '.btn:hover', declarations: { opacity: '0.5' } }];
  const root = el('div', { className: 'root' });
  const branch = el('div', { className: 'branch' });
  const leaf = el('div', { className: 'btn' });
  append(root, branch);
  append(branch, leaf);
  for (let i = 0; i < 1000; i++) {
    const unrelated = el('div', { className: 'btn', nodeId: 10000 + i });
    append(root, unrelated);
  }
  let sourceCalls = 0;
  const fn = (n) => { sourceCalls += 1; return n._pseudo || null; };
  const opts = { viewport: VP, pseudoStates: fn };
  const r = new StyleResolver().setRules(rules);
  r.resolveTree(root, opts);
  assert.equal(r._cache.size, 1003, 'full tree cached');

  sourceCalls = 0;
  const beforeHits = r.stats.cacheHitCount;
  for (let i = 0; i < 200; i++) r.resolveNode(leaf, opts);
  assert.equal(r.stats.cacheHitCount - beforeHits, 600, 'all 200 point queries hit cache for chain of 3 nodes');
  // 3 chain nodes per query => ~600 source calls total. The round-1 full-cache
  // probe would make 200 * 1003 = 200,600 source calls here.
  assert.ok(sourceCalls < 5000, `steady-state point queries must not scan _cache (got ${sourceCalls} source calls)`);

  // Wall-clock sanity bound with huge margin over base (~3ms / 200 queries).
  const t0 = performance.now();
  for (let i = 0; i < 2000; i++) r.resolveNode(leaf, opts);
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 1000, `2000 warm point queries complete quickly (${elapsed.toFixed(1)}ms < 1000ms)`);
});

test('M1046 r1 P1-3b resolveDirty keeps baseline intact for next resolveTree (no cache wipe)', () => {
  const rules = [
    { selector: '.item:hover', declarations: { backgroundColor: '#ff0000' } },
    { selector: '.item', declarations: { backgroundColor: '#000000', opacity: '1' } },
  ];
  const i1 = el('li', { className: 'item' });
  const i2 = el('li', { className: 'item' });
  const i3 = el('li', { className: 'item' });
  const root = el('ul', { children: [i1, i2, i3] });
  const hovered = new Set();
  const rawPseudo = (node) => (hovered.has(node) ? ['hover'] : []);
  const opts = { viewport: VP, pseudoStates: rawPseudo };
  const r = new StyleResolver().setRules(rules);

  const first = r.resolveTree(root, opts);
  assert.equal(first.recomputedCount, 4);
  hovered.add(i1);
  const d = r.resolveDirty([{ node: i1, mask: DIRTY.PSEUDO_CLASS }], opts);
  assert.equal(d.recomputedCount, 1, 'resolveDirty recomputes only the announced node');
  assert.equal(bgR(d.styles.get(i1)), 1, 'dirty node got hover background');

  r.resetStats();
  const after = r.resolveTree(root, opts);
  assert.equal(after.recomputedCount, 0, `next resolveTree recomputes 0 nodes (got ${after.recomputedCount})`);
  assert.equal(after.cacheHitCount, 4, 'next resolveTree gets 4/4 cache hits');
  assert.equal(after.styles.get(i2), first.styles.get(i2), 'untouched i2 record identity preserved');
  assert.equal(after.styles.get(i1), d.styles.get(i1), 'i1 resolveDirty record preserved (not recomputed)');
});

test('M1046 r1 resolveDirty on sibling PSEUDO_CLASS invalidates dependent sibling on next resolveTree', () => {
  const rules = [
    { selector: '.row:hover + .tip', declarations: { opacity: '0.25' } },
    { selector: '.tip', declarations: { opacity: '1' } },
  ];
  const row = el('div', { className: 'row' });
  const tip = el('div', { className: 'tip' });
  const other = el('div', { className: 'other' });
  const root = el('div', { children: [row, tip, other] });
  const s = new Set();
  const opts = { viewport: VP, pseudoStates: (n) => (n === row ? s : null) };
  const r = new StyleResolver().setRules(rules);

  r.resolveTree(root, opts);
  s.add('hover');
  r.resolveDirty([{ node: row, mask: DIRTY.PSEUDO_CLASS }], opts);
  const after = r.resolveTree(root, opts);
  near(opacityOf(after.styles.get(tip)), 0.25, 'tip updated after sibling resolveDirty + resolveTree');
  near(opacityOf(after.styles.get(other)), 1, 'unrelated node unaffected');
  assertNodeMatchesFresh(r, tip, opts, rules, 'tip after sibling dirty');
});

test('M1046 r1 invalidation is targeted: unaffected siblings stay cache hits (M948 memo preserved)', () => {
  const rules = [
    { selector: '.btn', declarations: { opacity: '1' } },
    { selector: '.btn:hover', declarations: { opacity: '0.9' } },
    { selector: '.btn:hover .t', declarations: { opacity: '0.5' } },
    { selector: '.row:hover + .tip', declarations: { opacity: '0.25' } },
  ];
  const t = el('span', { className: 't' });
  const btn = el('button', { className: 'btn', children: [t] });
  const row = el('div', { className: 'row' });
  const tip = el('div', { className: 'tip' });
  const root = el('div', { children: [btn, row, tip] });
  const hovered = new Set();
  const opts = { viewport: VP, pseudoStates: (n) => (hovered.has(n) ? ['hover'] : []) };
  const r = new StyleResolver().setRules(rules);

  const base = r.resolveTree(root, opts);
  assert.equal(base.recomputedCount, 5);
  const tipBefore = base.styles.get(tip);
  const rowBefore = base.styles.get(row);

  hovered.add(btn);
  const on = r.resolveTree(root, opts);
  // btn and .t must recompute, root and tip stay cache hits. (row shares the
  // PREV1 sibling neighborhood with btn under the sheet-level union mask.)
  assert.ok(on.recomputedCount >= 2 && on.recomputedCount <= 3, `targeted recompute count (got ${on.recomputedCount})`);
  assert.ok(on.recomputedNodes.includes(btn) && on.recomputedNodes.includes(t), 'btn and .t recomputed');
  assert.ok(!on.recomputedNodes.includes(root) && !on.recomputedNodes.includes(tip), 'root and tip stay cache hits');
  assert.equal(on.styles.get(tip), tipBefore, 'tip record reused unchanged');
  assertNodeMatchesFresh(r, tip, opts, rules, 'tip unchanged');
  assertNodeMatchesFresh(r, row, opts, rules, 'row matches fresh');
  near(opacityOf(on.styles.get(btn)), 0.9, 'btn hover applies');
  near(opacityOf(on.styles.get(t)), 0.5, 'child hover applies');
});
