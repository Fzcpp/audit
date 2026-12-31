import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { readStyleF32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { STYLE_U32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { DIRTY, DIRTY_MASK } from '../../src/air-contracts/vnode-contract.mjs';
import { append, doc, el, removeChild } from './helpers.mjs';

const VP = { width: 1000, height: 800 };
const EPS = 1e-4;
const ch = (v) => v / 255;

function u32Of(rec) {
  return rec ? Array.from(rec.u32) : null;
}

function near(actual, expected, label) {
  assert.ok(Math.abs(actual - expected) <= EPS, `${label}: expected ${expected}, got ${actual}`);
}

function assertMatchesFresh(resolver, rules, root, options, label) {
  const fresh = new StyleResolver().setRules(rules);
  const freshRes = fresh.resolveTree(root, options);
  assert.ok(freshRes.styles.size > 0, `${label}: fresh tree resolved`);
  for (const [node, want] of freshRes.styles) {
    const cached = resolver._cache.get(node);
    assert.ok(cached && cached.record, `${label}: cached record for ${node.tagName}.${node.className || ''}`);
    assert.deepEqual(
      u32Of(cached.record),
      u32Of(want),
      `${label}: ${node.tagName}.${node.className || ''} matches cold resolveTree`,
    );
  }
}

function recordFor(records, node) {
  return records.find((r) => r.node === node) || null;
}

// ---------------------------------------------------------------------------
// (1) simple class-only stylesheet: zero fanout, dedupe/merge by node
// ---------------------------------------------------------------------------

test('M1422 expandDirty: simple class-only stylesheet returns merged input records with zero fanout', () => {
  const rules = [
    { selector: '.card', declarations: { color: 'rgb(10, 20, 30)', padding: '4px' } },
    { selector: '.card.on', declarations: { backgroundColor: 'rgb(200, 40, 50)' } },
    { selector: '.alt', declarations: { color: 'rgb(40, 50, 60)' } },
  ];
  const nodes = [];
  for (let i = 0; i < 8; i++) {
    nodes.push(el('div', { className: i % 2 === 0 ? 'card' : 'card alt' }));
  }
  const root = doc([el('div', { children: nodes })]);
  const resolver = new StyleResolver().setRules(rules);
  resolver.resolveTree(root, { viewport: VP });

  const input = [
    { node: nodes[0], mask: DIRTY.CLASS },
    { node: nodes[0], mask: DIRTY.ATTR },
    { node: nodes[1], mask: DIRTY.STYLE },
    { node: nodes[2], mask: DIRTY.CLASS | DIRTY.PSEUDO_CLASS },
    { node: nodes[1], mask: DIRTY.TEXT },
  ];
  const expanded = resolver.expandDirty(input);
  assert.equal(expanded.length, 3, 'unique input nodes only, no fanout');
  assert.equal(expanded[0].node, nodes[0]);
  assert.equal(expanded[0].mask, DIRTY.CLASS | DIRTY.ATTR);
  assert.equal(expanded[1].node, nodes[1]);
  assert.equal(expanded[1].mask, DIRTY.STYLE | DIRTY.TEXT);
  assert.equal(expanded[2].node, nodes[2]);
  assert.equal(expanded[2].mask, DIRTY.CLASS | DIRTY.PSEUDO_CLASS);
  assert.deepEqual(new Set(expanded.map((r) => r.node)), new Set([nodes[0], nodes[1], nodes[2]]));
  for (const r of expanded) {
    assert.ok((r.mask & ~DIRTY_MASK) === 0, 'mask stays within DIRTY_MASK');
  }

  const single = resolver.expandDirty([{ node: nodes[0], mask: DIRTY.CLASS }]);
  assert.deepEqual(single.map((r) => [r.node, r.mask]), [[nodes[0], DIRTY.CLASS]]);

  const bare = resolver.expandDirty([nodes[3]]);
  assert.equal(bare.length, 1);
  assert.equal(bare[0].node, nodes[3]);
  assert.equal(bare[0].mask, DIRTY_MASK);
});

// ---------------------------------------------------------------------------
// (2) sibling combinators + / ~ over a 20-node sibling tree
// ---------------------------------------------------------------------------

test('M1422 expandDirty: + and ~ sibling rules differential over a 20-node sibling tree', () => {
  const rules = [
    { selector: 'a', declarations: { color: 'rgb(10, 10, 10)', backgroundColor: 'rgb(0, 0, 0)', marginLeft: '0px' } },
    { selector: 'b', declarations: { color: 'rgb(20, 20, 20)', backgroundColor: 'rgb(0, 0, 0)', marginLeft: '0px' } },
    { selector: 'a.active + b', declarations: { color: 'rgb(200, 10, 10)' } },
    { selector: 'a.active ~ b', declarations: { backgroundColor: 'rgb(10, 180, 10)' } },
    { selector: '.a[data-x] ~ .b', declarations: { marginLeft: '7px' } },
  ];
  const a0 = el('a', { className: 'a' });
  const b1 = el('b', { className: 'b' });
  const a2 = el('a', { className: 'a' });
  const siblings = [a0, b1, a2];
  for (let i = 3; i < 20; i++) {
    siblings.push(i % 4 === 0 ? el('a', { className: 'a' }) : el('b', { className: 'b' }));
  }
  assert.equal(siblings.length, 20);
  const parent = el('div', { children: siblings });
  const root = doc([parent]);
  const resolver = new StyleResolver().setRules(rules);
  const initial = resolver.resolveTree(root, { viewport: VP });
  const a2Before = initial.styles.get(a2);
  near(readStyleF32(initial.styles.get(b1), STYLE_U32.COLOR_R), ch(20), 'initial b1 color');

  // Add active to a0: adjacent + and all following ~ b siblings must follow.
  a0.className = 'a active';
  const activeOn = resolver.expandDirty([{ node: a0, mask: DIRTY.CLASS }]);
  assert.ok(activeOn.length > 1, 'sibling selector expands following siblings');
  assert.ok(recordFor(activeOn, b1), 'adjacent sibling b1 included');
  for (let i = 1; i < siblings.length; i++) {
    if (siblings[i].tagName === 'B') {
      assert.ok(recordFor(activeOn, siblings[i]), `following b sibling ${i} included`);
    } else {
      assert.equal(recordFor(activeOn, siblings[i]), null, `non-matching a sibling ${i} not fanned out`);
    }
  }
  let dirty = resolver.resolveDirty(activeOn, { viewport: VP });
  assertMatchesFresh(resolver, rules, root, { viewport: VP }, 'a0 active on');
  near(readStyleF32(dirty.styles.get(b1), STYLE_U32.COLOR_R), ch(200), 'adjacent + color');
  near(readStyleF32(dirty.styles.get(b1), STYLE_U32.BG_COLOR_G), ch(180), 'general ~ background');
  assert.equal(dirty.styles.get(a2), a2Before, 'unaffected a2 record identity preserved');

  // Add active to a2: only siblings AFTER a2 are affected; b1 stays clean.
  a2.className = 'a active';
  const activeA2 = resolver.expandDirty([{ node: a2, mask: DIRTY.CLASS }]);
  assert.equal(recordFor(activeA2, b1), null, 'preceding sibling b1 not dirtied');
  assert.ok(recordFor(activeA2, siblings[3]), 'following b sibling after a2 dirtied');
  dirty = resolver.resolveDirty(activeA2, { viewport: VP });
  assertMatchesFresh(resolver, rules, root, { viewport: VP }, 'a2 active on');
  near(readStyleF32(resolver._cache.get(b1).record, STYLE_U32.COLOR_R), ch(200), 'b1 keeps a0 adjacent color');

  // Remove active from a0: b1 loses + and ~ rules.
  a0.className = 'a';
  const activeOff = resolver.expandDirty([{ node: a0, mask: DIRTY.CLASS }]);
  assert.ok(recordFor(activeOff, b1), 'removal fans out following siblings');
  dirty = resolver.resolveDirty(activeOff, { viewport: VP });
  assertMatchesFresh(resolver, rules, root, { viewport: VP }, 'a0 active off');
  near(readStyleF32(dirty.styles.get(b1), STYLE_U32.COLOR_R), ch(20), 'b1 returns to base color');
  near(readStyleF32(dirty.styles.get(b1), STYLE_U32.BG_COLOR_G), 0, 'b1 loses ~ background');

  // Attribute sibling selector `.a[data-x] ~ .b`: set / change / remove attr.
  a0.attributes['data-x'] = '1';
  let attrDirty = resolver.expandDirty([{ node: a0, mask: DIRTY.ATTR }]);
  assert.ok(recordFor(attrDirty, b1), 'attr change on .a fans out to following .b');
  dirty = resolver.resolveDirty(attrDirty, { viewport: VP });
  assertMatchesFresh(resolver, rules, root, { viewport: VP }, 'data-x on');
  near(readStyleF32(dirty.styles.get(b1), STYLE_U32.ML), 7, '[data-x] ~ .b margin applies');
  near(readStyleF32(dirty.styles.get(siblings[3]), STYLE_U32.ML), 7, 'all following .b margin applies');

  a0.attributes['data-x'] = '2';
  attrDirty = resolver.expandDirty([{ node: a0, mask: DIRTY.ATTR }]);
  dirty = resolver.resolveDirty(attrDirty, { viewport: VP });
  assertMatchesFresh(resolver, rules, root, { viewport: VP }, 'data-x value change');

  delete a0.attributes['data-x'];
  attrDirty = resolver.expandDirty([{ node: a0, mask: DIRTY.ATTR }]);
  assert.ok(recordFor(attrDirty, b1), 'attr removal fans out');
  dirty = resolver.resolveDirty(attrDirty, { viewport: VP });
  assertMatchesFresh(resolver, rules, root, { viewport: VP }, 'data-x off');
  near(readStyleF32(dirty.styles.get(b1), STYLE_U32.ML), 0, '[data-x] ~ .b margin drops');
});

// ---------------------------------------------------------------------------
// (3) structural pseudo-classes on childList insert/remove
// ---------------------------------------------------------------------------

test('M1422 expandDirty: structural pseudo-classes follow childList insert/remove', () => {
  const rules = [
    { selector: '.item', declarations: { color: 'rgb(10, 10, 10)', paddingTop: '1px', marginLeft: '0px', marginRight: '0px' } },
    { selector: '.item:first-child', declarations: { color: 'rgb(200, 10, 10)', paddingTop: '9px' } },
    { selector: '.item:last-child', declarations: { color: 'rgb(20, 10, 200)' } },
    { selector: '.item:nth-child(2n+1)', declarations: { backgroundColor: 'rgb(10, 180, 10)' } },
    { selector: '.item:nth-child(2n)', declarations: { backgroundColor: 'rgb(180, 20, 20)' } },
    { selector: '.item:nth-last-child(2)', declarations: { marginRight: '11px' } },
    { selector: '.item:nth-of-type(2)', declarations: { marginLeft: '13px' } },
    { selector: 'div.item:nth-of-type(2n)', declarations: { marginTop: '5px' } },
    { selector: '.only:only-child', declarations: { color: 'rgb(9, 99, 9)' } },
  ];
  const list = el('div', { className: 'list' });
  for (let i = 0; i < 6; i++) {
    append(list, i % 2 === 0 ? el('span', { className: 'item' }) : el('div', { className: 'item' }));
  }
  const wrap = el('div', { className: 'single-wrap' });
  const onlyCandidate = el('span', { className: 'item only' });
  const second = el('span', { className: 'item' });
  append(wrap, onlyCandidate);
  append(wrap, second);
  const root = doc([list, wrap]);
  const resolver = new StyleResolver().setRules(rules);
  resolver.resolveTree(root, { viewport: VP });

  // Insert a new first child (span): :first-child/:last-child/:nth-*/of-type all shift.
  const inserted = el('span', { className: 'item' });
  list.childNodes.unshift(inserted);
  inserted.parentNode = list;
  let expanded = resolver.expandDirty([{ node: list, mask: DIRTY.CHILD_LIST }]);
  assert.ok(expanded.length >= 1 + list.childNodes.length, 'children receive fanout records');
  for (const child of list.childNodes) {
    assert.ok(recordFor(expanded, child), 'every child of the mutated parent is included');
  }
  let dirty = resolver.resolveDirty(expanded, { viewport: VP });
  assertMatchesFresh(resolver, rules, root, { viewport: VP }, 'insert first child');
  near(readStyleF32(dirty.styles.get(inserted), STYLE_U32.COLOR_R), ch(200), 'inserted first child color');
  near(readStyleF32(dirty.styles.get(inserted), STYLE_U32.PT), 9, 'inserted first child padding');
  near(readStyleF32(dirty.styles.get(inserted), STYLE_U32.BG_COLOR_G), ch(180), 'odd position background');
  near(readStyleF32(dirty.styles.get(list.childNodes[1]), STYLE_U32.ML), 13, 'second span is nth-of-type(2)');
  near(readStyleF32(dirty.styles.get(inserted), STYLE_U32.ML), 0, 'first span is not nth-of-type(2)');

  // Insert in the middle (div): nth-of-type / nth-last-child / parity all shift.
  const mid = el('div', { className: 'item' });
  list.childNodes.splice(3, 0, mid);
  mid.parentNode = list;
  expanded = resolver.expandDirty([{ node: list, mask: DIRTY.CHILD_LIST }]);
  dirty = resolver.resolveDirty(expanded, { viewport: VP });
  assertMatchesFresh(resolver, rules, root, { viewport: VP }, 'insert middle child');
  near(readStyleF32(dirty.styles.get(mid), STYLE_U32.MT), 5, 'div nth-of-type(2n) margin top');

  // Remove that middle child.
  removeChild(list, mid);
  expanded = resolver.expandDirty([{ node: list, mask: DIRTY.CHILD_LIST | DIRTY.REMOVE }]);
  dirty = resolver.resolveDirty(expanded, { viewport: VP });
  assertMatchesFresh(resolver, rules, root, { viewport: VP }, 'remove middle child');
  near(readStyleF32(dirty.styles.get(list.childNodes[1]), STYLE_U32.ML), 13, 'nth-of-type restores after removal');

  // Remove the second child of wrap: the first becomes :only-child / :last-child.
  removeChild(wrap, second);
  expanded = resolver.expandDirty([{ node: wrap, mask: DIRTY.CHILD_LIST | DIRTY.REMOVE }]);
  assert.ok(recordFor(expanded, onlyCandidate), 'remaining child receives structural fanout');
  dirty = resolver.resolveDirty(expanded, { viewport: VP });
  assertMatchesFresh(resolver, rules, root, { viewport: VP }, 'only-child');
  near(readStyleF32(dirty.styles.get(onlyCandidate), STYLE_U32.COLOR_R), ch(9), 'only-child rule applies');
});

// ---------------------------------------------------------------------------
// (4) :has ancestor and sibling-relative anchor invalidation
// ---------------------------------------------------------------------------

test('M1422 expandDirty: :has ancestor anchors and sibling-relative anchors update', () => {
  const rules = [
    { selector: '.panel', declarations: { backgroundColor: 'rgb(10, 18, 30)', padding: '0px' } },
    { selector: '.panel:has(.item.on)', declarations: { backgroundColor: 'rgb(200, 30, 40)', padding: '4px' } },
    { selector: '.panel:has(.item.on) .label', declarations: { color: 'rgb(1, 2, 3)' } },
    { selector: '.item', declarations: { backgroundColor: 'rgb(5, 5, 5)' } },
    { selector: '.item.on', declarations: { backgroundColor: 'rgb(60, 60, 220)' } },
    { selector: '.label', declarations: { color: 'rgb(240, 240, 240)' } },
    { selector: '.p', declarations: { color: 'rgb(1, 1, 1)' } },
    { selector: '.p:has(+ .hot)', declarations: { color: 'rgb(9, 99, 9)' } },
    { selector: '.shell', declarations: { backgroundColor: 'rgb(0, 0, 0)' } },
    { selector: '.shell:has(.dot.on) + .tail', declarations: { paddingLeft: '6px' } },
  ];
  const label = el('span', { className: 'label' });
  const item = el('div', { className: 'item' });
  const panel = el('div', { className: 'panel', children: [item, label] });
  const p = el('div', { className: 'p' });
  const hot = el('div', { className: 'hot' });
  const dot = el('span', { className: 'dot' });
  const shell = el('div', { className: 'shell', children: [dot] });
  const tail = el('div', { className: 'tail' });
  const root = doc([
    el('div', { children: [panel] }),
    el('div', { children: [p, hot] }),
    el('div', { children: [shell, tail] }),
  ]);
  const resolver = new StyleResolver().setRules(rules);
  const initial = resolver.resolveTree(root, { viewport: VP });
  near(readStyleF32(initial.styles.get(p), STYLE_U32.COLOR_R), ch(9), 'initial has(+ .hot) applies');

  // Toggle descendant .on: ancestors (panel) must be re-evaluated.
  item.className = 'item on';
  let expanded = resolver.expandDirty([{ node: item, mask: DIRTY.CLASS }]);
  assert.ok(recordFor(expanded, panel), ':has ancestor anchor included');
  let dirty = resolver.resolveDirty(expanded, { viewport: VP });
  assertMatchesFresh(resolver, rules, root, { viewport: VP }, ':has on');
  near(readStyleF32(dirty.styles.get(panel), STYLE_U32.BG_COLOR_R), ch(200), 'panel :has background applies');
  near(readStyleF32(dirty.styles.get(panel), STYLE_U32.PT), 4, 'panel :has padding applies');
  near(readStyleF32(dirty.styles.get(label), STYLE_U32.COLOR_R), ch(1), 'descendant of :has anchor follows');

  // Toggle off: anchor must revert.
  item.className = 'item';
  expanded = resolver.expandDirty([{ node: item, mask: DIRTY.CLASS }]);
  dirty = resolver.resolveDirty(expanded, { viewport: VP });
  assertMatchesFresh(resolver, rules, root, { viewport: VP }, ':has off');
  near(readStyleF32(dirty.styles.get(panel), STYLE_U32.BG_COLOR_R), ch(10), 'panel :has background drops');
  near(readStyleF32(dirty.styles.get(label), STYLE_U32.COLOR_R), ch(240), 'descendant label reverts');

  // :has(+ .hot): toggling the following sibling affects the preceding anchor.
  hot.className = 'x';
  expanded = resolver.expandDirty([{ node: hot, mask: DIRTY.CLASS }]);
  assert.ok(recordFor(expanded, p), 'preceding sibling anchor for :has(+ ...) included');
  dirty = resolver.resolveDirty(expanded, { viewport: VP });
  assertMatchesFresh(resolver, rules, root, { viewport: VP }, ':has(+ .hot) off');
  near(readStyleF32(dirty.styles.get(p), STYLE_U32.COLOR_R), ch(1), ':has(+ .hot) drops');
  hot.className = 'hot';
  expanded = resolver.expandDirty([{ node: hot, mask: DIRTY.CLASS }]);
  assert.ok(recordFor(expanded, p), 'preceding sibling anchor included on re-add');
  dirty = resolver.resolveDirty(expanded, { viewport: VP });
  assertMatchesFresh(resolver, rules, root, { viewport: VP }, ':has(+ .hot) on');
  near(readStyleF32(dirty.styles.get(p), STYLE_U32.COLOR_R), ch(9), ':has(+ .hot) reapplies');

  // :has() inside a left-hand sibling compound: descendant change fans out to `.tail`.
  dot.className = 'dot on';
  expanded = resolver.expandDirty([{ node: dot, mask: DIRTY.CLASS }]);
  assert.ok(recordFor(expanded, shell), 'shell ancestor included');
  assert.ok(recordFor(expanded, tail), ':has(...) + .tail sibling included');
  dirty = resolver.resolveDirty(expanded, { viewport: VP });
  assertMatchesFresh(resolver, rules, root, { viewport: VP }, ':has left sibling target');
  near(readStyleF32(dirty.styles.get(tail), STYLE_U32.PL), 6, ':has(...) + .tail padding applies');
  dot.className = 'dot';
  expanded = resolver.expandDirty([{ node: dot, mask: DIRTY.CLASS }]);
  dirty = resolver.resolveDirty(expanded, { viewport: VP });
  assertMatchesFresh(resolver, rules, root, { viewport: VP }, ':has left sibling target off');
  near(readStyleF32(dirty.styles.get(tail), STYLE_U32.PL), 0, ':has(...) + .tail padding drops');
});

// ---------------------------------------------------------------------------
// (5) pseudo-class state changes: hover / focus-within / checked
// ---------------------------------------------------------------------------

test('M1422 expandDirty: hover, focus-within and checked state changes feed sibling/ancestor selectors', () => {
  const rules = [
    { selector: '.row', declarations: { color: 'rgb(10, 10, 10)', backgroundColor: 'rgb(0, 0, 0)', paddingLeft: '0px' } },
    { selector: '.x:hover + .y', declarations: { color: 'rgb(200, 10, 10)' } },
    { selector: '.x:hover ~ .z', declarations: { backgroundColor: 'rgb(10, 200, 10)' } },
    { selector: '.x:hover .w', declarations: { color: 'rgb(5, 200, 5)' } },
    { selector: '.x:focus-within .w', declarations: { paddingLeft: '8px' } },
    { selector: '.panel', declarations: { backgroundColor: 'rgb(5, 5, 5)' } },
    { selector: ':checked ~ .panel', declarations: { backgroundColor: 'rgb(20, 20, 220)' } },
  ];
  const w = el('span', { className: 'w' });
  const x = el('div', { className: 'row x', children: [w] });
  const y = el('div', { className: 'row y' });
  const z1 = el('div', { className: 'row z' });
  const z2 = el('div', { className: 'row z' });
  const row = el('div', { children: [x, y, z1, z2] });
  const input = el('input', { checked: false });
  const panel1 = el('div', { className: 'panel' });
  const panel2 = el('div', { className: 'panel' });
  const form = el('div', { children: [input, panel1, panel2] });
  const root = doc([row, form]);
  x._pseudo = new Set();
  const opts = {
    viewport: VP,
    pseudoStates: (n) => (n && n._pseudo instanceof Set ? n._pseudo : null),
  };
  const resolver = new StyleResolver().setRules(rules);
  resolver.resolveTree(root, opts);
  near(readStyleF32(resolver._cache.get(y).record, STYLE_U32.COLOR_R), ch(10), 'initial y color');
  near(readStyleF32(resolver._cache.get(panel1).record, STYLE_U32.BG_COLOR_R), ch(5), 'initial panel background');

  // :hover on .x -> adjacent .y, general .z siblings, and descendant .w.
  x._pseudo.add('hover');
  let expanded = resolver.expandDirty([{ node: x, mask: DIRTY.PSEUDO_CLASS }]);
  assert.ok(recordFor(expanded, y), 'adjacent sibling y included on hover');
  assert.ok(recordFor(expanded, z1) && recordFor(expanded, z2), 'general siblings z1/z2 included on hover');
  let dirty = resolver.resolveDirty(expanded, opts);
  assertMatchesFresh(resolver, rules, root, opts, 'hover on');
  near(readStyleF32(dirty.styles.get(y), STYLE_U32.COLOR_R), ch(200), '.x:hover + .y applies');
  near(readStyleF32(dirty.styles.get(z1), STYLE_U32.BG_COLOR_G), ch(200), '.x:hover ~ .z applies to z1');
  near(readStyleF32(dirty.styles.get(z2), STYLE_U32.BG_COLOR_G), ch(200), '.x:hover ~ .z applies to z2');
  near(readStyleF32(dirty.styles.get(w), STYLE_U32.COLOR_R), ch(5), '.x:hover .w applies');

  x._pseudo.delete('hover');
  expanded = resolver.expandDirty([{ node: x, mask: DIRTY.PSEUDO_CLASS }]);
  dirty = resolver.resolveDirty(expanded, opts);
  assertMatchesFresh(resolver, rules, root, opts, 'hover off');
  near(readStyleF32(dirty.styles.get(y), STYLE_U32.COLOR_R), ch(10), '.x:hover + .y drops');
  near(readStyleF32(dirty.styles.get(z1), STYLE_U32.BG_COLOR_G), 0, '.x:hover ~ .z drops');

  // :focus-within on .x recorded on .x itself -> descendant .w recomputes.
  x._pseudo.add('focus-within');
  expanded = resolver.expandDirty([{ node: x, mask: DIRTY.PSEUDO_CLASS }]);
  dirty = resolver.resolveDirty(expanded, opts);
  assertMatchesFresh(resolver, rules, root, opts, 'focus-within on x');
  near(readStyleF32(dirty.styles.get(w), STYLE_U32.PL), 8, '.x:focus-within .w applies');

  // State changed externally on the ancestor, record delivered on a descendant:
  // expandDirty must include the ancestor state-selector candidate.
  x._pseudo.delete('focus-within');
  // Reset to off first through a normal update.
  resolver.resolveDirty([{ node: x, mask: DIRTY.PSEUDO_CLASS }], opts);
  near(readStyleF32(resolver._cache.get(w).record, STYLE_U32.PL), 0, 'focus-within cleared');
  x._pseudo.add('focus-within');
  expanded = resolver.expandDirty([{ node: w, mask: DIRTY.PSEUDO_CLASS }]);
  assert.ok(recordFor(expanded, x), 'ancestor matching .x:focus-within candidate included');
  dirty = resolver.resolveDirty(expanded, opts);
  assertMatchesFresh(resolver, rules, root, opts, 'focus-within descendant record');
  near(readStyleF32(dirty.styles.get(w), STYLE_U32.PL), 8, '.x:focus-within .w applies via ancestor record');
  x._pseudo.delete('focus-within');
  resolver.resolveDirty([{ node: x, mask: DIRTY.PSEUDO_CLASS }], opts);

  // :checked ~ .panel via checkbox property (ATTR dirty bit from vnode setter).
  input.checked = true;
  expanded = resolver.expandDirty([{ node: input, mask: DIRTY.ATTR }]);
  assert.ok(recordFor(expanded, panel1), 'following .panel sibling included for :checked ~ .panel');
  assert.ok(recordFor(expanded, panel2), 'general sibling .panel2 included');
  dirty = resolver.resolveDirty(expanded, opts);
  assertMatchesFresh(resolver, rules, root, opts, 'checked on');
  near(readStyleF32(dirty.styles.get(panel1), STYLE_U32.BG_COLOR_R), ch(20), ':checked ~ .panel background');
  near(readStyleF32(dirty.styles.get(panel2), STYLE_U32.BG_COLOR_R), ch(20), ':checked ~ .panel all following');

  input.checked = false;
  expanded = resolver.expandDirty([{ node: input, mask: DIRTY.ATTR }]);
  dirty = resolver.resolveDirty(expanded, opts);
  assertMatchesFresh(resolver, rules, root, opts, 'checked off');
  near(readStyleF32(dirty.styles.get(panel1), STYLE_U32.BG_COLOR_R), ch(5), ':checked background drops');

  // :checked sourced from pseudoStates with PSEUDO_CLASS dirty mask.
  input._pseudo = new Set(['checked']);
  expanded = resolver.expandDirty([{ node: input, mask: DIRTY.PSEUDO_CLASS }]);
  assert.ok(recordFor(expanded, panel1), 'PSEUDO_CLASS checked fans out to panels');
  dirty = resolver.resolveDirty(expanded, opts);
  assertMatchesFresh(resolver, rules, root, opts, 'checked pseudo-state on');
  near(readStyleF32(dirty.styles.get(panel1), STYLE_U32.BG_COLOR_R), ch(20), ':checked pseudoStates applies');

  input._pseudo.clear();
  expanded = resolver.expandDirty([{ node: input, mask: DIRTY.PSEUDO_CLASS }]);
  dirty = resolver.resolveDirty(expanded, opts);
  assertMatchesFresh(resolver, rules, root, opts, 'checked pseudo-state off');
  near(readStyleF32(dirty.styles.get(panel1), STYLE_U32.BG_COLOR_R), ch(5), ':checked pseudoStates drops');
});

// ---------------------------------------------------------------------------
// (6) merge idempotence and mask preservation
// ---------------------------------------------------------------------------

test('M1422 expandDirty: duplicate records merge masks and expansion is idempotent', () => {
  const rules = [
    { selector: '.a', declarations: { color: 'rgb(10, 10, 10)' } },
    { selector: '.b', declarations: { color: 'rgb(20, 20, 20)' } },
    { selector: '.a.active + .b', declarations: { color: 'rgb(200, 10, 10)' } },
    { selector: '.a.active ~ .b', declarations: { backgroundColor: 'rgb(10, 180, 10)' } },
  ];
  const a = el('div', { className: 'a' });
  const bs = [];
  for (let i = 0; i < 5; i++) bs.push(el('div', { className: 'b' }));
  const parent = el('div', { children: [a, ...bs] });
  const root = doc([parent]);
  const resolver = new StyleResolver().setRules(rules);
  resolver.resolveTree(root, { viewport: VP });

  a.className = 'a active';
  const input = [
    { node: a, mask: DIRTY.CLASS },
    { node: a, mask: DIRTY.ATTR },
    { node: bs[0], mask: DIRTY.STYLE },
    { node: bs[0], mask: DIRTY.CLASS },
  ];
  const once = resolver.expandDirty(input);
  assert.equal(once.filter((r) => r.node === a).length, 1, 'duplicate node merged to one record');
  assert.equal(recordFor(once, a).mask, DIRTY.CLASS | DIRTY.ATTR, 'original mask bits preserved');
  assert.equal(once.filter((r) => r.node === bs[0]).length, 1, 'derived + original merged');
  const bs0Record = recordFor(once, bs[0]);
  assert.ok((bs0Record.mask & DIRTY.STYLE) !== 0, 'explicit STYLE bit kept');
  assert.ok((bs0Record.mask & DIRTY.CLASS) !== 0, 'derived CLASS bit merged');
  assert.ok((bs0Record.mask & DIRTY.SUBTREE) !== 0, 'derived SUBTREE bit forces subtree recompute');
  for (let i = 1; i < bs.length; i++) {
    assert.ok(recordFor(once, bs[i]), `following sibling ${i} included`);
  }
  const distinctBefore = new Set(once.map((r) => r.node)).size;
  assert.equal(once.length, distinctBefore, 'output has no duplicate nodes');

  // Calling expandDirty on its own output keeps the same records and masks.
  const twice = resolver.expandDirty(once);
  assert.equal(twice.length, once.length, 'second expansion does not grow record count');
  assert.deepEqual(twice.map((r) => r.node), once.map((r) => r.node), 'node order stable');
  assert.deepEqual(twice.map((r) => r.mask), once.map((r) => r.mask), 'masks stable, no bits lost');

  // Resolving the expanded batch converges against cold resolveTree, and a
  // repeated expansion after resolve still preserves every node/mask.
  const dirty = resolver.resolveDirty(once, { viewport: VP });
  assertMatchesFresh(resolver, rules, root, { viewport: VP }, 'idempotence resolve');
  near(readStyleF32(dirty.styles.get(bs[0]), STYLE_U32.COLOR_R), ch(200), 'adjacent sibling rule applied');
  near(readStyleF32(dirty.styles.get(bs[1]), STYLE_U32.BG_COLOR_G), ch(180), 'general sibling rule applied');
  const afterResolve = resolver.expandDirty(once);
  assert.equal(afterResolve.length, once.length, 'no growth after resolve');
  assert.deepEqual(afterResolve.map((r) => r.node), once.map((r) => r.node));
  assert.deepEqual(afterResolve.map((r) => r.mask), once.map((r) => r.mask));
});
