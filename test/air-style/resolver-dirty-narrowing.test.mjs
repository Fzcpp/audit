import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { STYLE_V2_PAINT_WORD, decodeStyleRecordV2Fields } from '../../src/air-style/style-record-v2-emit.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { append, doc, el, removeChild, textNode } from './helpers.mjs';

const VP = { width: 1000, height: 800 };

function bytesOf(rec) {
  return rec ? Array.from(rec) : null;
}

function rowF32(row, word) {
  return new Float32Array(row.buffer, row.byteOffset, row.length)[word];
}

function rgbR(row) {
  return Math.round(rowF32(row, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R) * 255);
}

function colorR(row) {
  return Math.round(rowF32(row, STYLE_V2_PAINT_WORD.COLOR_R) * 255);
}

function lengthPx(row, field) {
  const l = decodeStyleRecordV2Fields(row).lengths[field];
  return l ? l.value : undefined;
}

function assertMatchesFresh(resolver, rules, root, nodes, options, label) {
  const fresh = new StyleResolver().setRules(rules);
  const freshRes = fresh.resolveTree(root, options);
  for (const n of nodes) {
    const got = resolver._cache.get(n) ? resolver._cache.get(n).styleRecordV2 : null;
    const want = freshRes.stylesV2.get(n);
    assert.ok(want, `${label}: fresh record for node`);
    assert.ok(got, `${label}: cached record for node`);
    assert.deepEqual(bytesOf(got), bytesOf(want), `${label}: StyleRecord bytes match fresh resolver`);
  }
  return freshRes;
}

test('M1413 narrowed invalidation: body class toggle recomputes only matching descendants', () => {
  const rules = [
    { selector: 'body', declarations: { backgroundColor: 'rgb(5, 8, 15)' } },
    { selector: '.in-battle .panel', declarations: { backgroundColor: 'rgb(200, 30, 40)', padding: '4px' } },
    { selector: '.panel', declarations: { backgroundColor: 'rgb(10, 18, 30)', padding: '8px' } },
    { selector: '.card', declarations: { color: 'rgb(240, 245, 250)' } },
  ];
  const body = el('body', { className: 'app menu-open' });
  const root = doc([body]);
  const panels = [];
  for (let i = 0; i < 5; i++) {
    const p = el('div', { className: 'panel', children: [] });
    append(body, p);
    panels.push(p);
  }
  const unrelated = [];
  for (let i = 0; i < 500; i++) {
    const c = el('div', { className: 'card', children: [] });
    append(body, c);
    unrelated.push(c);
  }
  const resolver = new StyleResolver().setRules(rules);
  const first = resolver.resolveTree(root, { viewport: VP });
  assert.equal(first.recomputedCount, 506);
  const cardBefore = unrelated.map((n) => first.stylesV2.get(n));
  const panelBefore = panels.map((n) => first.stylesV2.get(n));
  assert.equal(rgbR(panelBefore[0]), 10);

  resolver.resetStats();
  body.className = 'app in-battle';
  const dirty = resolver.resolveDirty([{ node: body, mask: DIRTY.CLASS }], { viewport: VP });
  assert.ok(
    dirty.recomputedCount <= 6,
    `body + 5 affected panels only (got ${dirty.recomputedCount}, skipped 500 unrelated cards)`,
  );
  assert.equal(dirty.recomputedNodes.length, dirty.recomputedCount);
  for (const p of panels) {
    assert.ok(dirty.recomputedNodes.includes(p), 'matching .panel recomputed');
    assert.equal(rgbR(resolver.getStyleRecordV2(p)), 200, '.in-battle .panel applies');
    assert.notEqual(resolver.getStyleRecordV2(p), panelBefore[panels.indexOf(p)], 'panel StyleRecord identity changed');
  }
  for (let i = 0; i < unrelated.length; i++) {
    assert.equal(resolver.getStyleRecordV2(unrelated[i]), cardBefore[i], 'unrelated card StyleRecord identity preserved');
    assert.ok(!dirty.recomputedNodes.includes(unrelated[i]), 'unrelated card not recomputed');
  }
  assert.equal(resolver.stats.invalidationNarrowedCount, 1);
  assert.equal(resolver.stats.invalidationFallbackCount, 0);
  assert.equal(resolver.stats.invalidationAffectedTargetsCount, 5);
  assertMatchesFresh(resolver, rules, root, [body, ...panels, ...unrelated.slice(0, 20)], { viewport: VP }, 'in-battle on');

  body.className = 'app in-battle menu-open';
  const dirty2 = resolver.resolveDirty([{ node: body, mask: DIRTY.CLASS | DIRTY.ATTR }], { viewport: VP });
  assert.equal(dirty2.recomputedCount, 1, 'unrelated class token skips every descendant');
  assert.equal(resolver.stats.invalidationNarrowedCount, 2);
  assert.equal(resolver.stats.invalidationAffectedTargetsCount, 5);
  for (let i = 0; i < unrelated.length; i++) {
    assert.equal(resolver.getStyleRecordV2(unrelated[i]), cardBefore[i]);
  }

  body.className = 'app menu-open';
  const dirty3 = resolver.resolveDirty([{ node: body, mask: DIRTY.CLASS }], { viewport: VP });
  assert.equal(dirty3.recomputedCount, 6, 'removing in-battle recomputes body + panels only');
  assert.equal(rgbR(resolver.getStyleRecordV2(panels[0])), 10, '.in-battle .panel drops');
  assertMatchesFresh(resolver, rules, root, [body, ...panels, ...unrelated.slice(0, 20)], { viewport: VP }, 'in-battle off');
});

test('M1413 correctness matrix: descendant, child, attribute, id and nested :not/:is ancestor selectors', () => {
  const rules = [
    { selector: '.a .b', declarations: { color: 'rgb(200, 10, 20)' } },
    { selector: '.c > .d', declarations: { color: 'rgb(30, 200, 20)' } },
    { selector: '[data-mode="x"] .y', declarations: { color: 'rgb(40, 20, 200)' } },
    { selector: '#hero .z', declarations: { color: 'rgb(180, 40, 200)' } },
    { selector: '.wrap:not(.off) .panel', declarations: { color: 'rgb(60, 60, 220)' } },
    { selector: '.wrap:is(.alt) > .tag', declarations: { color: 'rgb(220, 120, 20)' } },
    { selector: '.b, .d, .y, .z, .panel, .tag', declarations: { color: 'rgb(10, 10, 10)' } },
  ];
  const b = el('span', { className: 'b' });
  const a = el('div', { className: '', children: [b] });
  const d = el('span', { className: 'd' });
  const c = el('div', { className: '', children: [d] });
  const y = el('span', { className: 'y' });
  const mode = el('div', { className: 'mode', attributes: { 'data-mode': 'off' }, children: [y] });
  const z = el('span', { className: 'z' });
  const hero = el('div', { className: 'hero', children: [z] });
  const panel = el('div', { className: 'panel' });
  const wrap = el('div', { className: 'wrap', children: [panel] });
  const tag = el('span', { className: 'tag' });
  const wrap2 = el('div', { className: 'wrap', children: [tag] });
  const host = el('div', { children: [a, c, mode, hero, wrap, wrap2] });
  const root = doc([host]);
  const nodes = [a, b, c, d, mode, y, hero, z, wrap, panel, wrap2, tag];
  const resolver = new StyleResolver().setRules(rules);
  resolver.resolveTree(root, { viewport: VP });
  assert.equal(colorR(resolver._cache.get(b).styleRecordV2), 10);

  // Descendant `.a .b`
  a.className = 'a';
  let dirty = resolver.resolveDirty([{ node: a, mask: DIRTY.CLASS }], { viewport: VP });
  assert.ok(dirty.recomputedNodes.includes(b));
  assert.equal(colorR(resolver.getStyleRecordV2(b)), 200);
  assert.ok(resolver.stats.invalidationNarrowedCount >= 1);
  assertMatchesFresh(resolver, rules, root, nodes, { viewport: VP }, 'descendant');

  // Child `.c > .d`
  c.className = 'c';
  dirty = resolver.resolveDirty([{ node: c, mask: DIRTY.CLASS }], { viewport: VP });
  assert.ok(dirty.recomputedNodes.includes(d));
  assert.equal(colorR(resolver.getStyleRecordV2(d)), 30, '.c > .d applies after ancestor gains .c');
  assertMatchesFresh(resolver, rules, root, nodes, { viewport: VP }, 'child');
  const dBeforeIrrelevant = resolver.getStyleRecordV2(d);
  c.className = 'c x';
  dirty = resolver.resolveDirty([{ node: c, mask: DIRTY.CLASS }], { viewport: VP });
  assert.equal(resolver.getStyleRecordV2(d), dBeforeIrrelevant, 'irrelevant ancestor token keeps descendant cache hit');
  assert.ok(!dirty.recomputedNodes.includes(d));
  assertMatchesFresh(resolver, rules, root, nodes, { viewport: VP }, 'child irrelevant token');

  // Attribute selector `[data-mode="x"] .y`
  mode.attributes['data-mode'] = 'x';
  dirty = resolver.resolveDirty([{ node: mode, mask: DIRTY.ATTR }], { viewport: VP });
  assert.ok(dirty.recomputedNodes.includes(y));
  assert.equal(colorR(resolver.getStyleRecordV2(y)), 40);
  assert.ok(!dirty.recomputedNodes.includes(b), 'unrelated descendant skipped on attribute toggle');
  assertMatchesFresh(resolver, rules, root, nodes, { viewport: VP }, 'attribute');

  // Id selector `#hero .z`
  hero.id = 'hero';
  dirty = resolver.resolveDirty([{ node: hero, mask: DIRTY.ATTR }], { viewport: VP });
  assert.ok(dirty.recomputedNodes.includes(z));
  assert.equal(colorR(resolver.getStyleRecordV2(z)), 180);
  assertMatchesFresh(resolver, rules, root, nodes, { viewport: VP }, 'id');

  // Ancestor :not(.off) token inside nested pseudo
  assert.equal(colorR(resolver._cache.get(panel).styleRecordV2), 60);
  wrap.className = 'wrap off';
  dirty = resolver.resolveDirty([{ node: wrap, mask: DIRTY.CLASS }], { viewport: VP });
  assert.ok(dirty.recomputedNodes.includes(panel));
  assert.equal(colorR(resolver.getStyleRecordV2(panel)), 10, '`.wrap:not(.off) .panel` drops when ancestor gains .off');
  assertMatchesFresh(resolver, rules, root, nodes, { viewport: VP }, 'nested :not');

  // :is(.alt) ancestor token
  const tag2 = el('span', { className: 'tag' });
  append(wrap2, tag2);
  resolver.resolveTree(root, { viewport: VP });
  wrap2.className = 'wrap alt';
  dirty = resolver.resolveDirty([{ node: wrap2, mask: DIRTY.CLASS }], { viewport: VP });
  assert.ok(dirty.recomputedNodes.includes(tag));
  assert.equal(colorR(resolver.getStyleRecordV2(tag)), 220, '`.wrap:is(.alt) > .tag` applies after ancestor class toggle');
});

test('M1413 correctness matrix: + and ~ sibling combinators update neighbors via parent dirty forwarding', () => {
  const rules = [
    { selector: '.row', declarations: { color: 'rgb(10, 10, 10)' } },
    { selector: '.row.a + .row', declarations: { color: 'rgb(200, 10, 10)' } },
    { selector: '.row.g ~ .row', declarations: { backgroundColor: 'rgb(10, 180, 10)' } },
  ];
  const r1 = el('div', { className: 'row' });
  const r2 = el('div', { className: 'row' });
  const r3 = el('div', { className: 'row' });
  const parent = el('div', { children: [r1, r2, r3] });
  const root = doc([parent]);
  const resolver = new StyleResolver().setRules(rules);
  resolver.resolveTree(root, { viewport: VP });
  assert.equal(colorR(resolver._cache.get(r2).styleRecordV2), 10);

  // doc-sync forwards a parent CLASS dirty record alongside the changed child so
  // sibling combinator contexts recompute. The parent itself is unchanged, so
  // invalidation must fall back safely to the full parent subtree.
  r1.className = 'row a';
  let dirty = resolver.resolveDirty([
    { node: r1, mask: DIRTY.CLASS | DIRTY.ATTR },
    { node: parent, mask: DIRTY.CLASS },
  ], { viewport: VP });
  assert.ok(dirty.recomputedNodes.includes(r2), 'adjacent sibling recomputed');
  assert.equal(colorR(resolver.getStyleRecordV2(r2)), 200, '.row.a + .row applies');
  assert.equal(colorR(resolver.getStyleRecordV2(r3)), 10, 'non-adjacent sibling unchanged');
  assert.ok(resolver.stats.invalidationFallbackCount >= 1, 'unchanged parent forwarded dirty falls back safely');
  assertMatchesFresh(resolver, rules, root, [r1, r2, r3], { viewport: VP }, 'adjacent +');

  r1.className = 'row g';
  dirty = resolver.resolveDirty([
    { node: r1, mask: DIRTY.CLASS | DIRTY.ATTR },
    { node: parent, mask: DIRTY.CLASS },
  ], { viewport: VP });
  assert.ok(dirty.recomputedNodes.includes(r2) && dirty.recomputedNodes.includes(r3));
  assert.equal(colorR(resolver.getStyleRecordV2(r2)), 10, 'adjacent .a rule dropped');
  assert.equal(rgbR(resolver.getStyleRecordV2(r2)), 10, 'general sibling rule applies to r2');
  assert.equal(rgbR(resolver.getStyleRecordV2(r3)), 10, 'general sibling rule applies to r3');
  assertMatchesFresh(resolver, rules, root, [r1, r2, r3], { viewport: VP }, 'general ~');

  r1.className = 'row';
  dirty = resolver.resolveDirty([
    { node: r1, mask: DIRTY.CLASS | DIRTY.ATTR },
    { node: parent, mask: DIRTY.CLASS },
  ], { viewport: VP });
  assert.equal(rgbR(resolver.getStyleRecordV2(r3)), 0, 'general sibling rule drops for later siblings');
  assertMatchesFresh(resolver, rules, root, [r1, r2, r3], { viewport: VP }, 'sibling revert');
});

test('M1413 correctness matrix: childList insert/remove keeps :first-child/:nth-child in sync', () => {
  const rules = [
    { selector: '.item', declarations: { color: 'rgb(10, 10, 10)', marginLeft: '2px' } },
    { selector: '.item:first-child', declarations: { color: 'rgb(200, 10, 10)', marginLeft: '9px' } },
    { selector: '.item:nth-child(2)', declarations: { color: 'rgb(20, 200, 30)', marginLeft: '14px' } },
  ];
  const list = el('div', { className: 'list' });
  const i1 = el('span', { className: 'item' });
  const i2 = el('span', { className: 'item' });
  const i3 = el('span', { className: 'item' });
  append(list, i1);
  append(list, i2);
  append(list, i3);
  const root = doc([list]);
  const resolver = new StyleResolver().setRules(rules);
  resolver.resolveTree(root, { viewport: VP });
  assert.equal(colorR(resolver._cache.get(i1).styleRecordV2), 200);
  assert.equal(colorR(resolver._cache.get(i2).styleRecordV2), 20);
  assert.equal(lengthPx(resolver._cache.get(i2).styleRecordV2, 'marginLeft'), 14);

  const inserted = el('span', { className: 'item' });
  list.childNodes.unshift(inserted);
  inserted.parentNode = list;
  let dirty = resolver.resolveDirty([{ node: list, mask: DIRTY.CHILD_LIST }], { viewport: VP });
  assert.equal(colorR(resolver.getStyleRecordV2(inserted)), 200, 'new first child gets :first-child');
  assert.equal(colorR(resolver.getStyleRecordV2(i1)), 20, 'previous first child shifts into :nth-child(2)');
  assert.equal(lengthPx(resolver.getStyleRecordV2(i1), 'marginLeft'), 14);
  assert.equal(colorR(resolver.getStyleRecordV2(i2)), 10, 'previous second child shifts out of :nth-child(2)');
  assert.equal(lengthPx(resolver.getStyleRecordV2(i2), 'marginLeft'), 2);
  assert.equal(colorR(resolver.getStyleRecordV2(i3)), 10);
  assert.ok(resolver.stats.invalidationFallbackCount >= 1, 'structural childList dirty uses safe fallback');
  assertMatchesFresh(resolver, rules, root, [inserted, i1, i2, i3], { viewport: VP }, 'insert');

  removeChild(list, inserted);
  dirty = resolver.resolveDirty([{ node: list, mask: DIRTY.CHILD_LIST | DIRTY.REMOVE }], { viewport: VP });
  assert.equal(colorR(resolver.getStyleRecordV2(i1)), 200, 'i1 returns to :first-child');
  assert.equal(colorR(resolver.getStyleRecordV2(i2)), 20, 'i2 returns to :nth-child(2)');
  assert.equal(lengthPx(resolver.getStyleRecordV2(i2), 'marginLeft'), 14);
  assert.equal(colorR(resolver.getStyleRecordV2(i3)), 10);
  assertMatchesFresh(resolver, rules, root, [i1, i2, i3], { viewport: VP }, 'remove');
});

test('M1413 correctness matrix: inherited custom properties and inline style propagation', () => {
  const rules = [
    { selector: '.theme', declarations: { '--x': '40px', color: 'rgb(200, 10, 10)' } },
    { selector: '.leaf', declarations: { width: 'var(--x, 10px)', color: 'inherit' } },
    { selector: '.other', declarations: { width: '5px' } },
  ];
  const leaf = el('div', { className: 'leaf' });
  const nested = el('span', { className: 'leaf' });
  append(leaf, nested);
  const parent = el('div', { className: 'box', children: [leaf] });
  const other = el('div', { className: 'other' });
  const root = doc([parent, other]);
  const resolver = new StyleResolver().setRules(rules);
  const base = resolver.resolveTree(root, { viewport: VP });
  assert.equal(lengthPx(base.stylesV2.get(leaf), 'width'), 10);
  const otherRec = base.stylesV2.get(other);

  // Subject-only `.theme` sets a custom property inherited by descendants: the
  // descendant invalidation set is empty, but narrowed traversal must still
  // propagate the changed parent inherited fingerprint.
  parent.className = 'theme';
  let dirty = resolver.resolveDirty([{ node: parent, mask: DIRTY.CLASS }], { viewport: VP });
  assert.equal(lengthPx(resolver.getStyleRecordV2(leaf), 'width'), 40, 'descendant var() sees inherited --x');
  assert.equal(lengthPx(resolver.getStyleRecordV2(nested), 'width'), 40, 'grandchild inherits --x');
  assert.equal(colorR(resolver.getStyleRecordV2(nested)), 200, 'inherited color propagates through narrowed path');
  assert.equal(resolver.getStyleRecordV2(other), otherRec, 'unrelated sibling subtree stays cache hit');
  assert.equal(resolver.stats.invalidationNarrowedCount, 1);
  assertMatchesFresh(resolver, rules, root, [parent, leaf, nested, other], { viewport: VP }, 'custom property class');

  // Inline style change on the node: non-inherited width only recomputes self,
  // inherited color propagates down the subtree, unrelated sibling untouched.
  parent.style.color = 'rgb(10, 200, 10)';
  dirty = resolver.resolveDirty([{ node: parent, mask: DIRTY.STYLE }], { viewport: VP });
  assert.ok(dirty.recomputedNodes.includes(leaf) && dirty.recomputedNodes.includes(nested));
  assert.equal(colorR(resolver.getStyleRecordV2(nested)), 10);
  assert.equal(resolver.getStyleRecordV2(other), otherRec);
  const leafRec = resolver.getStyleRecordV2(leaf);
  parent.style.width = '77px';
  dirty = resolver.resolveDirty([{ node: parent, mask: DIRTY.STYLE }], { viewport: VP });
  assert.deepEqual(dirty.recomputedNodes, [parent], 'non-inherited inline change recomputes only the node');
  assert.equal(resolver.getStyleRecordV2(leaf), leafRec, 'unchanged descendant record identity preserved');
  assertMatchesFresh(resolver, rules, root, [parent, leaf, nested, other], { viewport: VP }, 'inline style change');
});

test('M1413 correctness matrix: :hover and :focus-within pseudo state updates recompute affected selectors', () => {
  const rules = [
    { selector: '.btn', declarations: { color: 'rgb(10, 10, 10)' } },
    { selector: '.btn:hover', declarations: { color: 'rgb(200, 10, 10)' } },
    { selector: '.btn:hover .child', declarations: { color: 'rgb(10, 200, 10)' } },
    { selector: '.btn:focus-within .child', declarations: { backgroundColor: 'rgb(10, 20, 200)' } },
  ];
  const child = el('span', { className: 'child' });
  const btn = el('button', { className: 'btn', children: [child] });
  const root = doc([btn]);
  btn._pseudo = new Set();
  child._pseudo = new Set();
  const states = (n) => (n && n._pseudo ? n._pseudo : null);
  const resolver = new StyleResolver().setRules(rules);
  const opts = { viewport: VP, pseudoStates: states };
  resolver.resolveTree(root, opts);
  assert.equal(colorR(resolver._cache.get(btn).styleRecordV2), 10);
  assert.equal(colorR(resolver._cache.get(child).styleRecordV2), 10);

  btn._pseudo.add('hover');
  let dirty = resolver.resolveDirty([{ node: btn, mask: DIRTY.PSEUDO_CLASS }], opts);
  assert.equal(colorR(resolver.getStyleRecordV2(btn)), 200, ':hover applies to self');
  assert.equal(colorR(resolver.getStyleRecordV2(child)), 10, '.btn:hover .child applies');
  assertMatchesFresh(resolver, rules, root, [btn, child], opts, 'hover on');

  btn._pseudo.delete('hover');
  btn._pseudo.add('focus-within');
  dirty = resolver.resolveDirty([{ node: btn, mask: DIRTY.PSEUDO_CLASS }], opts);
  assert.equal(colorR(resolver.getStyleRecordV2(btn)), 10, ':hover dropped');
  assert.equal(rgbR(resolver.getStyleRecordV2(child)), 10, ':focus-within descendant rule applies');
  assertMatchesFresh(resolver, rules, root, [btn, child], opts, 'focus-within');

  btn._pseudo.delete('focus-within');
  dirty = resolver.resolveDirty([{ node: btn, mask: DIRTY.PSEUDO_CLASS }], opts);
  assert.equal(rgbR(resolver.getStyleRecordV2(child)), 0, 'state rules drop back to base');
  assertMatchesFresh(resolver, rules, root, [btn, child], opts, 'state cleared');
});

test('M1413 correctness matrix: pseudo-element rules follow ancestor class toggle', () => {
  const rules = [
    { selector: '.panel', declarations: { backgroundColor: 'rgb(10, 18, 30)' } },
    { selector: '.in-battle .panel', declarations: { backgroundColor: 'rgb(200, 30, 40)' } },
    { selector: '.panel::before', declarations: { content: '"base"', backgroundColor: 'rgb(10, 10, 10)' } },
    { selector: '.in-battle .panel::before', declarations: { content: '"battle"', backgroundColor: 'rgb(1, 2, 3)' } },
  ];
  const panel = el('div', { className: 'panel' });
  const body = el('body', { children: [panel] });
  const root = doc([body]);
  const resolver = new StyleResolver().setRules(rules);
  resolver.resolveTree(root, { viewport: VP });
  resolver.resolvePseudo(panel, '::before', { viewport: VP });
  let before = resolver.getStyleRecordV2(panel, '::before');
  assert.ok(before);
  assert.equal(Math.round(rowF32(before, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R) * 255), 10);
  assert.equal(resolver.getPseudoContent(panel, '::before', { viewport: VP }).text, 'base');

  body.className = 'in-battle';
  const dirty = resolver.resolveDirty([{ node: body, mask: DIRTY.CLASS }], { viewport: VP });
  assert.ok(dirty.recomputedNodes.includes(panel));
  assert.equal(rgbR(resolver.getStyleRecordV2(panel)), 200);
  resolver.resolvePseudo(panel, '::before', { viewport: VP });
  const after = resolver.getStyleRecordV2(panel, '::before');
  assert.ok(after);
  assert.equal(Math.round(rowF32(after, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R) * 255), 1, 'pseudo-element style updated after ancestor class toggle');
  assert.equal(resolver.getPseudoContent(panel, '::before', { viewport: VP }).text, 'battle');
  const fresh = new StyleResolver().setRules(rules);
  fresh.resolveTree(root, { viewport: VP });
  assert.deepEqual(bytesOf(after), bytesOf(fresh.resolvePseudo(panel, '::before', { viewport: VP })));
});

test('M1413 correctness matrix: unknown/complex selectors fall back to full subtree invalidation', () => {
  const rules = [
    { selector: '.panel', declarations: { color: 'rgb(10, 10, 10)' } },
    { selector: '.wrap:has(.hot) .panel', declarations: { color: 'rgb(200, 10, 10)' } },
  ];
  const panel = el('div', { className: 'panel' });
  const wrap = el('div', { className: 'wrap', children: [panel] });
  const cards = [];
  const body = el('body', { className: 'app', children: [wrap] });
  for (let i = 0; i < 40; i++) {
    const c = el('div', { className: 'card' });
    append(body, c);
    cards.push(c);
  }
  const root = doc([body]);
  const resolver = new StyleResolver().setRules(rules);
  resolver.resolveTree(root, { viewport: VP });
  assert.equal(resolver._invalSummary.narrowable, false, ':has disables narrowing');
  body.className = 'app other';
  const dirty = resolver.resolveDirty([{ node: body, mask: DIRTY.CLASS }], { viewport: VP });
  assert.equal(resolver.stats.invalidationFallbackCount, 1);
  assert.equal(resolver.stats.invalidationNarrowedCount, 0);
  assert.ok(dirty.recomputedCount >= 43, 'safe fallback invalidates the whole subtree');
  assertMatchesFresh(resolver, rules, root, [body, wrap, panel, ...cards.slice(0, 5)], { viewport: VP }, ':has fallback');
});

test('M1413 resolveNode memo: repeated layout-style lookups after resolveDirty hit O(1) memo', () => {
  const rules = [
    { selector: 'body', declarations: { backgroundColor: 'rgb(5, 8, 15)' } },
    { selector: '.in-battle .panel', declarations: { backgroundColor: 'rgb(200, 30, 40)' } },
    { selector: '.panel', declarations: { backgroundColor: 'rgb(10, 18, 30)' } },
    { selector: '.card', declarations: { color: 'rgb(230, 230, 230)', padding: '4px' } },
    { selector: '.card:hover', declarations: { color: 'rgb(255, 176, 58)' } },
    { selector: '.row.active + .row', declarations: { marginLeft: '12px' } },
    { selector: '.list > .item:nth-child(2n+1)', declarations: { opacity: '0.9' } },
    { selector: '.card::before', declarations: { content: '"*"', backgroundColor: 'rgb(1, 2, 3)' } },
    { selector: '.in-battle .panel::before', declarations: { content: '"!"', backgroundColor: 'rgb(4, 5, 6)' } },
    { selector: '.focus .label', declarations: { color: 'rgb(7, 8, 9)' } },
  ];
  const body = el('body', { className: 'app' });
  const root = doc([body]);
  const panels = [];
  const cards = [];
  for (let p = 0; p < 6; p++) {
    const panel = el('div', { className: 'panel', children: [] });
    append(body, panel);
    panels.push(panel);
    for (let i = 0; i < 8; i++) {
      const card = el('div', { className: `card item${i % 2 === 0 ? ' active' : ''}`, children: [] });
      const label = el('span', { className: 'label' });
      append(label, textNode(`label ${p}-${i}`));
      append(card, label);
      append(panel, card);
      cards.push(card);
    }
  }
  const allNodes = [];
  (function collect(n) {
    for (const c of n.childNodes || []) {
      allNodes.push(c);
      collect(c);
    }
  })(root);
  const elementNodes = allNodes.filter((n) => n.tagName !== '#TEXT');
  const states = (n) => (n && n._pseudo ? n._pseudo : null);
  const opts = { viewport: VP, pseudoStates: states };
  const resolver = new StyleResolver().setRules(rules);
  resolver.resolveTree(root, opts);

  body.className = 'app in-battle';
  resolver.resolveDirty([{ node: body, mask: DIRTY.CLASS }], opts);

  let elementInternalCalls = 0;
  const originalInternal = resolver._resolveElementInternal;
  resolver._resolveElementInternal = function countedResolveElementInternal(...args) {
    elementInternalCalls += 1;
    return originalInternal.apply(this, args);
  };
  let computeCalls = 0;
  resolver._computeSpy = () => { computeCalls += 1; };

  const ROUNDS = 6;
  const lookupsPerRound = allNodes.length + cards.length * 2;
  const spyPerRound = [];
  const computePerRound = [];
  const firstRecs = new Map();
  for (let round = 0; round < ROUNDS; round++) {
    const before = elementInternalCalls;
    const beforeCompute = computeCalls;
    for (const n of allNodes) resolver.resolveNode(n, opts);
    for (const c of cards) {
      resolver.resolvePseudo(c, '::before', opts);
      resolver.getPseudoContent(c, '::before', opts);
    }
    spyPerRound.push(elementInternalCalls - before);
    computePerRound.push(computeCalls - beforeCompute);
    if (round === 0) {
      for (const n of elementNodes) firstRecs.set(n, resolver.resolveNode(n, opts));
    } else {
      for (const n of elementNodes) {
        assert.equal(resolver.resolveNode(n, opts), firstRecs.get(n), 'warm resolveNode returns identical StyleRecord identity');
      }
    }
  }
  const coldSpy = spyPerRound[0];
  const warmSpy = spyPerRound.slice(1).reduce((a, b) => a + b, 0);
  assert.ok(coldSpy >= elementNodes.length, `first lookup after resolveDirty runs real chain resolution (${coldSpy} calls for ${elementNodes.length} elements)`);
  assert.equal(warmSpy, 0, 'unchanged-generation repeated lookups avoid _resolveElementInternal chain work');
  assert.equal(warmSpy * 5 <= coldSpy, true, 'warm spy calls reduced by >5x relative to cold chain resolution');
  assert.ok(computePerRound[0] > 0, 'cold round computes lazy pseudo entries');
  assert.equal(computePerRound.slice(1).reduce((a, b) => a + b, 0), 0, 'warm rounds perform zero recomputes');
  assert.ok(resolver.stats.resolveNodeMemoHits >= (ROUNDS - 1) * allNodes.length * 0.8,
    `memo hits dominate warm rounds (${resolver.stats.resolveNodeMemoHits})`);
  assert.equal(resolver.stats.resolveNodeMemoHits >= 5 * resolver.stats.resolveNodeMemoMisses, true,
    `memo hits (${resolver.stats.resolveNodeMemoHits}) >= 5x misses (${resolver.stats.resolveNodeMemoMisses})`);

  // All warm records match a fresh resolver over the current DOM state.
  const fresh = new StyleResolver().setRules(rules);
  const freshRes = fresh.resolveTree(root, opts);
  for (const n of elementNodes) {
    assert.deepEqual(bytesOf(resolver.resolveNode(n, opts)), bytesOf(freshRes.stylesV2.get(n)), 'memoized record equals fresh tree');
  }
  for (const p of panels) {
    const rec = resolver.resolvePseudo(p, '::before', opts);
    assert.deepEqual(bytesOf(rec), bytesOf(fresh.resolvePseudo(p, '::before', opts)), 'pseudo memo output matches fresh');
    assert.equal(resolver.getPseudoContent(p, '::before', opts).text, '!');
  }
  assert.equal(rgbR(resolver.resolveNode(panels[0], opts)), 200, 'in-battle panel style still applied after warm memo rounds');

  // Silent in-place ancestor mutation between memoized lookups must never be stale.
  const leaf = cards[0].childNodes.find((n) => n.tagName === 'SPAN');
  const beforeLeaf = resolver.resolveNode(leaf, opts);
  assert.equal(colorR(beforeLeaf), 230, 'leaf uses inherited/rule base color before silent ancestor mutation');
  cards[0].className = 'card item active focus';
  const afterLeaf = resolver.resolveNode(leaf, opts);
  assert.notEqual(colorR(afterLeaf), 230, 'silent ancestor class mutation refreshes descendant');
  assert.equal(colorR(afterLeaf), 7, '.focus .label applies after silent ancestor mutation');
  const freshAfterMutation = new StyleResolver().setRules(rules).resolveTree(root, opts);
  assert.deepEqual(bytesOf(afterLeaf), bytesOf(freshAfterMutation.stylesV2.get(leaf)), 'silent mutation record equals fresh resolver');

  // Per-call pseudoStates overrides keep separate memo contexts (no cross-context staleness).
  cards[1]._pseudo = new Set(['hover']);
  const hoverOpts = { viewport: VP, pseudoStates: states };
  const hoverRec = resolver.resolveNode(cards[1], hoverOpts);
  assert.deepEqual(bytesOf(hoverRec), bytesOf(new StyleResolver().setRules(rules).resolveTree(root, hoverOpts).stylesV2.get(cards[1])));
  assert.equal(colorR(hoverRec), 255, '.card:hover color applies');
  assert.equal(resolver.resolveNode(cards[1], hoverOpts), hoverRec, 'same-context memo hit preserves identity');
  cards[1]._pseudo.clear();
  const baseRec = resolver.resolveNode(cards[1], hoverOpts);
  assert.notDeepEqual(bytesOf(baseRec), bytesOf(hoverRec), 'pseudo state cleared is not served from stale memo');
  assert.equal(colorR(baseRec), 230);
});
