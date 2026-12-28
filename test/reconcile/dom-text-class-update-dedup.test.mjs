import test from 'node:test';
import assert from 'node:assert/strict';

import { parseTemplate } from '../../src/reconcile/skeleton.mjs';
import { planReconcile } from '../../src/reconcile/reconcile.mjs';
import {
  collectNodeRefs,
  collectElementRefs,
  indexNodesById,
  findNodeById,
  treeStats,
  countNodes,
  treeDepth,
  treeFingerprint,
} from '../../src/reconcile/snapshot.mjs';

// Regression tests for DOM-shaped old trees fed to the pure reconcile planner
// and snapshot helpers:
//   - text nodes shaped like CharacterData (`nodeType: 3` with `data`/`nodeValue`
//     and no `.text`) after repeated textContent writes or charData mutations;
//   - elements shaped like real host nodes (`nodeType: 1`, `tagName`, `className`)
//     or carrying `classes`/`style` as their serialized strings;
//   - class toggles that hide/show rows (e.g. `is-hidden { display: none }`).
// All helpers below are self-contained, pure Node, no browser/DOM globals.

function domText(id, value) {
  let state = String(value);
  const node = { id, nodeType: 3, tagName: '#text' };
  for (const key of ['data', 'nodeValue']) {
    Object.defineProperty(node, key, {
      get: () => state,
      set: (v) => { state = String(v); },
      enumerable: true,
      configurable: true,
    });
  }
  return node;
}

function toDomShape(node) {
  if (node.type === 'root') {
    return { type: 'root', id: 'root', tag: '#root', children: node.children.map(toDomShape) };
  }
  if (node.type === 'text') return domText(node.id, node.text);
  if (node.type === 'comment') {
    return { id: node.id, nodeType: 8, tagName: '#COMMENT', data: String(node.text) };
  }
  const el = {
    id: node.id,
    nodeType: 1,
    tagName: String(node.tag).toUpperCase(),
    attrs: { ...(node.attrs || {}) },
    className: (node.classes || []).join(' '),
    style: { ...(node.style || {}) },
    children: [],
  };
  el.children = (node.children || []).map(toDomShape);
  return el;
}

function isElement(node) {
  return !!node && (node.type === 'element' || node.nodeType === 1);
}

function textOf(node) {
  if (!node) return '';
  if (typeof node.data === 'string') return node.data;
  if (typeof node.nodeValue === 'string') return node.nodeValue;
  return node.text === undefined ? '' : String(node.text);
}

function tagOf(node) {
  if (!node) return '';
  const raw = typeof node.tag === 'string' ? node.tag : String(node.tagName || '');
  return raw.toLowerCase();
}

function classesOf(node) {
  if (!node) return [];
  if (Array.isArray(node.classes)) return node.classes.slice();
  if (typeof node.classes === 'string') return node.classes.split(/\s+/).filter(Boolean);
  if (typeof node.className === 'string') return node.className.split(/\s+/).filter(Boolean);
  return [];
}

function styleOf(node) {
  if (!node) return {};
  if (node.style && typeof node.style === 'object') return node.style;
  if (typeof node.style === 'string') {
    const out = {};
    for (const part of node.style.split(';')) {
      const idx = part.indexOf(':');
      if (idx <= 0) continue;
      out[part.slice(0, idx).trim().toLowerCase()] = part.slice(idx + 1).trim();
    }
    return out;
  }
  return {};
}

// Test-local visibility flags computed from snapshot refs: hidden when the row
// carries the CSS class that controls `display: none`, inline display:none,
// or the HTML `hidden` attribute.
function visibilityFlags(root) {
  const out = new Map();
  for (const el of collectElementRefs(root)) {
    const classes = classesOf(el);
    const style = styleOf(el);
    const attrs = el.attrs || {};
    const reason = classes.includes('is-hidden')
      ? 'class:is-hidden'
      : (String(style.display || '') === 'none'
        ? 'style:display:none'
        : (Object.prototype.hasOwnProperty.call(attrs, 'hidden') ? 'attr:hidden' : null));
    out.set(el.id, { hidden: reason !== null, reason, classes, display: style.display || null });
  }
  return out;
}

function rowKey(row) {
  return row.attrs && row.attrs['data-key'] !== undefined
    ? row.attrs['data-key']
    : (row.attrs && row.attrs['data-key'] !== null ? row.attrs['data-key'] : null);
}

function makeRow(id, name, state = '') {
  return { id, name, state };
}

const DECK_TPL = parseTemplate({
  key: 'dom-dedup-deck',
  html: '<div class="deck"><span class="title">当前卡组</span>${cards}</div>',
  fragments: {
    cards: {
      itemTemplate: '<li class="row ${state}" data-key="${id}"><span class="label">当前卡组</span><span class="name">${name}</span></li>',
      key: 'id',
    },
  },
});

test('repeated textContent writes and innerHTML row replacement keep exactly one text node per row with constant snapshot counts', () => {
  const initialRows = Array.from({ length: 5 }, (_, i) => makeRow(`k${i}`, `name-${i}`));
  const r0 = planReconcile(null, DECK_TPL, { cards: initialRows });
  assert.equal(r0.fullReplace, false);
  const baseline = treeStats(r0.tree);
  assert.deepEqual({ ...baseline }, { nodes: 28, elements: 17, texts: 11, depth: 4, maxChildren: 6 });
  assert.equal(collectNodeRefs(r0.tree, { textsOnly: true }).length, 11);

  let oldTree = toDomShape(r0.tree);
  for (let round = 1; round <= 10; round += 1) {
    // Game re-renders the list: same 5 keyed rows in rotated order, new names/state.
    const cards = initialRows.map((row, i) => makeRow(
      `k${(i + round) % 5}`,
      `n${round}-${i}`,
      round % 2 === 0 ? 'is-selected' : '',
    ));
    // Game assigns `label.textContent = '当前卡组'` on every row: real DOM replaces
    // each label text child with a brand new CharacterData node.
    const deck = oldTree.children[0];
    for (const row of deck.children.filter((c) => isElement(c) && tagOf(c) === 'li')) {
      const label = row.children.find((c) => isElement(c) && classesOf(c).includes('label'));
      label.children = [domText(`tc-${round}-${rowKey(row)}`, '当前卡组')];
    }

    const res = planReconcile(oldTree, DECK_TPL, { cards });
    assert.equal(res.fullReplace, false, `round ${round} must reconcile incrementally`);
    const newDeck = res.tree.children[0];
    const rows = newDeck.children.slice(1);
    assert.equal(rows.length, 5, `round ${round} row count`);
    assert.deepEqual(rows.map(rowKey), cards.map((c) => c.id), `round ${round} keyed order`);

    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      const label = row.children[0];
      assert.equal(tagOf(label), 'span');
      assert.deepEqual(classesOf(label), ['label']);
      assert.equal(label.children.length, 1, `round ${round} row ${i} label has one text child`);
      assert.equal(label.children[0].type, 'text');
      assert.equal(textOf(label.children[0]), '当前卡组');
      assert.equal(rows[i].children[1].children.length, 1, `round ${round} row ${i} name has one text child`);
      assert.equal(textOf(rows[i].children[1].children[0]), cards[i].name);
      assert.equal(classesOf(row).filter((c) => c === 'row').length, 1);
      assert.equal(classesOf(row).includes('is-selected'), cards[i].state === 'is-selected');
    }
    assert.deepEqual({ ...treeStats(res.tree) }, { ...baseline }, `round ${round} snapshot child/node counts stay constant`);
    assert.equal(collectNodeRefs(res.tree, { textsOnly: true }).length, 11, `round ${round} text count stays constant`);
    assert.equal(collectElementRefs(res.tree).length, 17, `round ${round} element count stays constant`);
    const ids = collectNodeRefs(res.tree).map((n) => n.id);
    assert.equal(new Set(ids).size, ids.length, `round ${round} ids stay unique`);
    assert.equal(indexNodesById(res.tree).size, ids.length);

    oldTree = toDomShape(res.tree);
  }
});

test('timer CharacterData/nodeValue mutations update text in place without appending sibling text nodes', () => {
  const TIMER_TPL = parseTemplate({
    key: 'dom-dedup-timer',
    html: '<div class="hud"><span class="timer">${time}</span><span class="caption">倒计时</span></div>',
  });
  const r0 = planReconcile(null, TIMER_TPL, { time: '3:00' });
  assert.equal(r0.fullReplace, false);
  assert.deepEqual({ ...treeStats(r0.tree) }, { nodes: 5, elements: 3, texts: 2, depth: 3, maxChildren: 2 });

  const oldDom = toDomShape(r0.tree);
  const hud = oldDom.children[0];
  const timerSpan = hud.children[0];
  const domTimerText = timerSpan.children[0];
  assert.equal(domTimerText.nodeType, 3);
  assert.equal(textOf(domTimerText), '3:00');

  // CharacterData mutation: `nodeValue = '2:59'` (also updates `.data`).
  domTimerText.nodeValue = '2:59';
  assert.equal(domTimerText.data, '2:59');
  const r1 = planReconcile(oldDom, TIMER_TPL, { time: '2:59' });
  assert.equal(r1.fullReplace, false, 'DOM-shaped timer tree must reconcile in place');
  assert.deepEqual(r1.ops.map((op) => op.op), ['reuse'], 'already-mutated text needs no extra patch');
  const timer1 = r1.tree.children[0].children[0];
  assert.equal(timer1.children.length, 1, 'no sibling text node appended');
  assert.equal(timer1.children[0].id, domTimerText.id, 'text node identity preserved');
  assert.equal(textOf(timer1.children[0]), '2:59');
  assert.deepEqual({ ...treeStats(r1.tree) }, { nodes: 5, elements: 3, texts: 2, depth: 3, maxChildren: 2 });
  assert.equal(r1.tree.children[0].children[1].children.length, 1);
  assert.equal(textOf(r1.tree.children[0].children[1].children[0]), '倒计时');

  // Canonical vnode + nodeValue mutation: reconcile must see the mutated value.
  const canonicalText = timer1.children[0];
  const canonicalId = canonicalText.id;
  canonicalText.nodeValue = '2:58';
  const r2 = planReconcile(r1.tree, TIMER_TPL, { time: '2:58' });
  assert.equal(r2.fullReplace, false);
  assert.deepEqual(r2.ops.map((op) => op.op), ['reuse']);
  const timer2 = r2.tree.children[0].children[0];
  assert.equal(timer2.children.length, 1);
  assert.equal(timer2.children[0].id, canonicalId);
  assert.equal(textOf(timer2.children[0]), '2:58');

  // Canonical vnode + data mutation that leaves the DOM one tick behind the plan:
  // updates in place through updateText, never insertBefore/append.
  const text2 = timer2.children[0];
  text2.data = '2:56';
  const r3 = planReconcile(r2.tree, TIMER_TPL, { time: '2:55' });
  assert.equal(r3.fullReplace, false);
  const updates = r3.ops.filter((op) => op.op === 'updateText');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].nodeId, canonicalId);
  assert.equal(updates[0].oldText, '2:56');
  assert.equal(updates[0].text, '2:55');
  assert.equal(r3.ops.some((op) => op.op === 'insertBefore' || op.op === 'replaceNode' || op.op === 'remove'), false);
  const timer3 = r3.tree.children[0].children[0];
  assert.equal(timer3.children.length, 1);
  assert.equal(timer3.children[0].id, canonicalId);
  assert.equal(textOf(timer3.children[0]), '2:55');
  assert.equal(r3.counters.textUpdates, 1);
  assert.equal(r3.counters.createdNodes, 0);
  assert.equal(r3.counters.removedNodes, 0);
});

test('reordering keyed children in a DOM-shaped tree preserves unique node identities and row text', () => {
  const LIST_TPL = parseTemplate({
    key: 'dom-dedup-list',
    html: '<ul class="list">${items}</ul>',
    fragments: {
      items: {
        itemTemplate: '<li class="row ${state}" data-key="${id}"><span class="label">当前卡组</span><span class="value">${value}</span></li>',
        key: 'id',
      },
    },
  });
  const items0 = ['a', 'b', 'c', 'd'].map((id) => ({ id, value: `v-${id}`, state: '' }));
  const r0 = planReconcile(null, LIST_TPL, { items: items0 });
  assert.equal(r0.fullReplace, false);
  const totalNodes = treeStats(r0.tree).nodes;
  const domOld = toDomShape(r0.tree);
  const oldIdByKey = new Map(domOld.children[0].children.map((n) => [rowKey(n), n.id]));
  assert.equal(oldIdByKey.size, 4);

  const items1 = [
    { id: 'd', value: 'v-d2', state: 'is-selected' },
    { id: 'b', value: 'v-b2', state: '' },
    { id: 'a', value: 'v-a2', state: 'is-selected' },
    { id: 'c', value: 'v-c2', state: '' },
  ];
  const r1 = planReconcile(domOld, LIST_TPL, { items: items1 });
  assert.equal(r1.fullReplace, false, 'DOM-shaped keyed list must reconcile without full rebuild');
  assert.equal(r1.counters.createdNodes, 0);
  assert.equal(r1.counters.removedNodes, 0);
  assert.equal(r1.counters.fragmentInserted, 0);
  assert.equal(r1.counters.fragmentRemoved, 0);
  assert.equal(r1.counters.reusedNodes, totalNodes);
  assert.ok(r1.counters.movedNodes > 0);
  assert.equal(r1.ops.filter((op) => op.op === 'moveBefore').length, r1.counters.movedNodes);
  assert.equal(r1.ops.some((op) => op.op === 'insertBefore' || op.op === 'remove' || op.op === 'replaceNode'), false);

  const rows = r1.tree.children[0].children;
  assert.deepEqual(rows.map(rowKey), items1.map((it) => it.id));
  const ids = rows.map((row) => row.id);
  assert.equal(new Set(ids).size, 4, 'row ids stay unique after reorder');
  for (const row of rows) {
    assert.equal(row.id, oldIdByKey.get(rowKey(row)), `identity for key ${rowKey(row)} follows its data`);
    assert.equal(row.children[0].children.length, 1);
    assert.equal(textOf(row.children[0].children[0]), '当前卡组');
    assert.equal(row.children[1].children.length, 1);
    const expected = items1.find((it) => it.id === rowKey(row));
    assert.equal(textOf(row.children[1].children[0]), expected.value);
    assert.equal(classesOf(row).includes('is-selected'), expected.state === 'is-selected');
  }
  const allRefs = collectNodeRefs(r1.tree);
  assert.equal(new Set(allRefs.map((n) => n.id)).size, allRefs.length, 'node ids unique across whole tree');
  assert.equal(indexNodesById(r1.tree).size, allRefs.length);
  assert.equal(treeStats(r1.tree).nodes, totalNodes);

  const r2 = planReconcile(r1.tree, LIST_TPL, { items: items1 });
  assert.deepEqual(r2.ops.map((op) => op.op), ['reuse']);
  assert.deepEqual(r2.tree.children[0].children.map((n) => n.id), ids);

  // P2-1(b): `classes` as a string on an outer static-token row (`row`) must
  // pass shallow element compatibility so the reconcile patches in place
  // (updateClass) instead of full-replacing.
  const staticOld = toDomShape(r2.tree);
  const staticRow = staticOld.children[0].children[0];
  staticRow.classes = 'row is-hidden';
  delete staticRow.className;
  const itemsStatic = [
    { id: 'd', value: 'v-d2', state: '' },
    { id: 'b', value: 'v-b2', state: '' },
    { id: 'a', value: 'v-a2', state: 'is-selected' },
    { id: 'c', value: 'v-c2', state: '' },
  ];
  const r3 = planReconcile(staticOld, LIST_TPL, { items: itemsStatic });
  assert.equal(r3.fullReplace, false, 'string-classes row reconciles incrementally (static token card still matches)');
  const classOp = r3.ops.find((op) => op.op === 'updateClass');
  assert.ok(classOp, 'updateClass emitted for row string-classes');
  assert.equal(classOp.nodeId, staticRow.id);
  assert.deepEqual(classOp.removed, ['is-hidden']);
  assert.deepEqual(classOp.classes, ['row']);
  assert.deepEqual(r3.tree.children[0].children.map(rowKey), itemsStatic.map((it) => it.id));
  const row3 = collectElementRefs(r3.tree).find((el) => el.id === staticRow.id);
  assert.deepEqual(classesOf(row3), ['row']);
});

test('removing the class/style that hid a row restores visibility in reconciled tree and snapshot flags', () => {
  const CARD_TPL = parseTemplate({
    key: 'dom-dedup-card',
    html: '<div class="panel"><div class="card ${visibility}" style="display:${display}"><span class="badge">新</span></div></div>',
  });
  const r0 = planReconcile(null, CARD_TPL, { visibility: 'is-hidden', display: 'none' });
  assert.equal(r0.fullReplace, false);
  const hiddenFlags = visibilityFlags(r0.tree);
  const cardOld = collectElementRefs(r0.tree).find((el) => classesOf(el).includes('card'));
  assert.deepEqual(hiddenFlags.get(cardOld.id), {
    hidden: true, reason: 'class:is-hidden', classes: ['card', 'is-hidden'], display: 'none',
  });

  // DOM-shaped old tree (live DOM): hidden class + inline display:none + hidden attr.
  const domOld = toDomShape(r0.tree);
  const domCard = domOld.children[0].children[0];
  assert.equal(treeFingerprint(domOld), treeFingerprint(r0.tree), 'snapshot fingerprint matches canonical vnode tree');
  domCard.attrs.hidden = '';
  const oldFp = treeFingerprint(domOld);
  assert.notEqual(oldFp, treeFingerprint(r0.tree), 'injected hidden attr is visible to snapshot');
  assert.equal(visibilityFlags(domOld).get(domCard.id).hidden, true);

  const r1 = planReconcile(domOld, CARD_TPL, { visibility: '', display: 'block' });
  assert.equal(r1.fullReplace, false, 'class removal must patch in place, not full-replace');
  const classOp = r1.ops.find((op) => op.op === 'updateClass');
  assert.ok(classOp, 'updateClass op emitted');
  assert.equal(classOp.nodeId, domCard.id);
  assert.deepEqual(classOp.added, []);
  assert.deepEqual(classOp.removed, ['is-hidden']);
  assert.deepEqual(classOp.classes, ['card']);
  const styleOp = r1.ops.find((op) => op.op === 'updateStyle');
  assert.ok(styleOp, 'updateStyle op emitted');
  assert.deepEqual(styleOp.changes, [{ name: 'display', oldValue: 'none', value: 'block', added: false, removed: false }]);
  const attrOp = r1.ops.find((op) => op.op === 'updateAttr');
  assert.ok(attrOp, 'updateAttr removes hidden');
  assert.equal(attrOp.name, 'hidden');
  assert.equal(attrOp.removed, true);

  const cardNew = collectElementRefs(r1.tree).find((el) => el.id === domCard.id);
  assert.ok(cardNew, 'card identity preserved');
  assert.deepEqual(classesOf(cardNew), ['card']);
  assert.equal(cardNew.style.display, 'block');
  assert.equal(Object.prototype.hasOwnProperty.call(cardNew.attrs, 'hidden'), false);
  assert.notEqual(treeFingerprint(r1.tree), oldFp);
  const visibleFlags = visibilityFlags(r1.tree);
  assert.deepEqual(visibleFlags.get(domCard.id), {
    hidden: false, reason: null, classes: ['card'], display: 'block',
  });

  // Serialized-string classes/style on a canonical old tree (adapter view):
  // previously diffClasses threw `oldArr.filter is not a function`.
  const stringOld = toDomShape(r1.tree);
  const stringCard = stringOld.children[0].children[0];
  stringCard.className = 'card is-hidden';
  stringCard.style = 'display: none';
  stringCard.attrs.hidden = '';
  let r2;
  assert.doesNotThrow(() => {
    r2 = planReconcile(stringOld, CARD_TPL, { visibility: '', display: ' block' });
  });
  assert.equal(r2.fullReplace, false);
  const classOp2 = r2.ops.find((op) => op.op === 'updateClass');
  assert.ok(classOp2);
  assert.deepEqual(classOp2.removed, ['is-hidden']);
  assert.deepEqual(classOp2.classes, ['card']);
  const styleOp2 = r2.ops.find((op) => op.op === 'updateStyle');
  assert.ok(styleOp2);
  assert.deepEqual(styleOp2.changes, [{ name: 'display', oldValue: 'none', value: 'block', added: false, removed: false }]);
  const card2 = collectElementRefs(r2.tree).find((el) => el.id === stringCard.id);
  assert.deepEqual(classesOf(card2), ['card']);
  assert.equal(card2.style.display, 'block');
  assert.equal(visibilityFlags(r2.tree).get(stringCard.id).hidden, false);

  // P2-1: `classes` as a serialized string (no className mirror, no attrs.class)
  // must be tokenized. Previously it fell through to []: (a) a stale hiding
  // class produced a spurious reuse-only plan whose output tree dropped the
  // class the host node still carries; (b) a static-token element got
  // fullReplace instead of an in-place updateClass.
  const classesStrOld = toDomShape(r1.tree);
  const classesStrCard = classesStrOld.children[0].children[0];
  classesStrCard.classes = 'card is-hidden';
  delete classesStrCard.className;
  const r3 = planReconcile(classesStrOld, CARD_TPL, { visibility: '', display: 'block' });
  assert.equal(r3.fullReplace, false, 'string-classes tree reconciles incrementally');
  const classOp3 = r3.ops.find((op) => op.op === 'updateClass');
  assert.ok(classOp3, 'updateClass emitted for string-classes removal');
  assert.equal(classOp3.nodeId, classesStrCard.id);
  assert.deepEqual(classOp3.added, []);
  assert.deepEqual(classOp3.removed, ['is-hidden']);
  assert.deepEqual(classOp3.classes, ['card']);
  assert.equal(r3.counters.classUpdates, 1);
  const card3 = collectElementRefs(r3.tree).find((el) => el.id === classesStrCard.id);
  assert.deepEqual(classesOf(card3), ['card']);
  assert.equal(visibilityFlags(r3.tree).get(classesStrCard.id).hidden, false);

  // Snapshot fingerprint must also see the hiding class in string form: the
  // string-classes tree must fingerprint like the canonical hidden tree.
  const canonHidden = planReconcile(null, CARD_TPL, { visibility: 'is-hidden', display: 'none' });
  const classesStrFpOld = toDomShape(canonHidden.tree);
  const classesStrFpCard = classesStrFpOld.children[0].children[0];
  classesStrFpCard.classes = 'card is-hidden';
  delete classesStrFpCard.className;
  assert.equal(treeFingerprint(classesStrFpOld), treeFingerprint(canonHidden.tree),
    'snapshot fingerprint resolves classes as string');
});

test('snapshot helpers recognize DOM-shaped CharacterData and element nodes consistently with canonical trees', () => {
  const TPL = parseTemplate({
    key: 'dom-dedup-snapshot',
    html: '<div class="panel"><span class="title">当前卡组</span><span class="timer">${time}</span></div>',
  });
  const r0 = planReconcile(null, TPL, { time: '3:00' });
  assert.equal(r0.fullReplace, false);
  const dom = toDomShape(r0.tree);

  assert.deepEqual({ ...treeStats(dom) }, { ...treeStats(r0.tree) });
  assert.deepEqual({ ...treeStats(dom) }, { nodes: 5, elements: 3, texts: 2, depth: 3, maxChildren: 2 });
  assert.equal(countNodes(dom), countNodes(r0.tree));
  assert.equal(treeDepth(dom), treeDepth(r0.tree));
  assert.equal(collectNodeRefs(dom).length, collectNodeRefs(r0.tree).length);
  assert.equal(collectElementRefs(dom).length, 3);
  assert.equal(collectNodeRefs(dom, { textsOnly: true }).length, 2);
  assert.deepEqual(collectNodeRefs(dom, { textsOnly: true }).map(textOf), ['当前卡组', '3:00']);
  assert.equal(treeFingerprint(dom), treeFingerprint(r0.tree), 'DOM-shaped tree fingerprints identically');

  const timerSpan = collectElementRefs(dom)[2];
  assert.equal(tagOf(timerSpan), 'span');
  assert.equal(findNodeById(dom, timerSpan.id), timerSpan);
  assert.equal(indexNodesById(dom).size, collectNodeRefs(r0.tree).length);

  const timerText = timerSpan.children[0];
  const fpBefore = treeFingerprint(dom);
  timerText.nodeValue = '2:59';
  assert.deepEqual({ ...treeStats(dom) }, { nodes: 5, elements: 3, texts: 2, depth: 3, maxChildren: 2 });
  const fpAfter = treeFingerprint(dom);
  assert.notEqual(fpAfter, fpBefore, 'CharacterData mutation changes fingerprint');
  const fresh = planReconcile(null, TPL, { time: '2:59' });
  assert.equal(fpAfter, treeFingerprint(fresh.tree), 'mutated DOM-shaped tree matches fresh canonical tree');
});
