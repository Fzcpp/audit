import test from 'node:test';
import assert from 'node:assert/strict';

import { parseTemplate, parseHtml } from '../../src/reconcile/skeleton.mjs';
import { planReconcile, coalesceWrites, zeroCounters } from '../../src/reconcile/reconcile.mjs';
import {
  collectNodeRefs,
  treeStats,
  treeFingerprint,
} from '../../src/reconcile/snapshot.mjs';

const CARD_ITEM = '<button class="card rarity-${rarity} ${state}" type="button" data-card-id="${id}" aria-label="${label}" title="${title}" style="--p:${p}"><span class="cost">${cost}</span><span class="art"><img src="${icon}" alt=""></span><span class="name">${name}</span><span class="lvl">${lvl}</span></button>';

const cardTpl = parseTemplate({
  key: 'card',
  html: CARD_ITEM,
});

const handTpl = parseTemplate({
  key: 'hand',
  html: '<div class="hand">${cards}</div>',
  fragments: { cards: { itemTemplate: CARD_ITEM, key: 'id' } },
});

const collectionTpl = parseTemplate({
  key: 'collection',
  html: '<div class="collection">${cards}</div>',
  fragments: { cards: { itemTemplate: CARD_ITEM, key: 'id' } },
});

function makeCard(id, overrides = {}) {
  return {
    id,
    rarity: 'common',
    state: '',
    label: `${id} 标签`,
    title: `${id} 标题`,
    p: '50%',
    cost: 3,
    icon: `${id}.png`,
    name: id.toUpperCase(),
    lvl: 1,
    ...overrides,
  };
}

function deepFreeze(value, seen = new Set()) {
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  return Object.freeze(value);
}

function idsOf(root) {
  return collectNodeRefs(root).map((n) => n.id);
}

function cardRootsById(root) {
  const map = new Map();
  const walk = (node) => {
    if (!node || node.type !== 'element') return;
    if (node.attrs && node.attrs['data-card-id']) map.set(node.attrs['data-card-id'], node);
    for (const child of node.children || []) walk(child);
  };
  for (const child of root.children) walk(child);
  return map;
}

test('same template + same data: repeated reconcile reuses every node identity with zero creates/removes', () => {
  const data = makeCard('knight', { rarity: 'rare', state: 'is-selected', cost: 4, name: '骑士 🎉' });
  const r0 = planReconcile(null, cardTpl, data);
  assert.equal(r0.fullReplace, false);
  assert.equal(r0.counters.createdNodes, 9);
  assert.equal(r0.counters.reusedNodes, 0);
  assert.equal(r0.counters.fragmentInserted, 0);
  assert.equal(r0.ops.length, 1);
  assert.equal(r0.ops[0].op, 'insertBefore');
  assert.equal(r0.ops[0].parent, null);
  assert.equal(r0.ops[0].before, null);
  assert.equal(treeStats(r0.tree).nodes, 9);

  const before = JSON.stringify(r0.tree);
  const fp0 = treeFingerprint(r0.tree);
  const oldIds = idsOf(r0.tree);

  const r1 = planReconcile(r0.tree, cardTpl, data);
  assert.equal(r1.fullReplace, false);
  assert.deepEqual(r1.counters, {
    reusedNodes: 9,
    createdNodes: 0,
    removedNodes: 0,
    movedNodes: 0,
    textUpdates: 0,
    attrUpdates: 0,
    classUpdates: 0,
    styleUpdates: 0,
    fragmentInserted: 0,
    fragmentRemoved: 0,
  });
  assert.equal(r1.ops.length, 1);
  assert.equal(r1.ops[0].op, 'reuse');
  assert.equal(r1.ops[0].node, r1.tree);
  assert.deepEqual(idsOf(r1.tree), oldIds, 'all node ids preserved');
  assert.equal(treeFingerprint(r1.tree), fp0);
  assert.equal(JSON.stringify(r0.tree), before, 'old tree snapshot was not mutated');
  assert.equal(r1.tree.children[0].id, r0.tree.children[0].id);
  assert.deepEqual(r1.tree.children[0].attrs, r0.tree.children[0].attrs);
  assert.equal(r1.tree.children[0].children[0].children[0].text, '4');
  assert.equal(r1.tree.children[0].classes.join(' '), 'card rarity-rare is-selected');
});

test('openDeck double renderDeck same-frame writes coalesce to one commit per container and flush on barriers', () => {
  const containers = ['deckSlots', 'cardCollection', 'presetList', 'cardDetail', 'titleDeckPreview'];
  const round1 = containers.map((c) => ({ container: c, round: 1, html: `<div>${c}:r1</div>` }));
  const round2 = containers.map((c) => ({ container: c, round: 2, html: `<div>${c}:r2</div>` }));

  const res = coalesceWrites([...round1, ...round2]);
  assert.equal(res.stats.inputCount, 10);
  assert.equal(res.stats.writeCount, 10);
  assert.equal(res.stats.batchCount, 1);
  assert.equal(res.stats.retainedWrites, 5);
  assert.equal(res.stats.droppedWrites, 5);
  assert.equal(res.stats.barrierCount, 0);
  assert.equal(res.batches[0].writes.length, 5);
  assert.deepEqual(res.batches[0].writes.map((w) => w.container), containers);
  assert.ok(res.batches[0].writes.every((w) => w.round === 2), 'last write per container wins');
  assert.deepEqual(res.batches[0].writes, round2, 'retained writes are the final-round write objects');
  assert.deepEqual(res.dropped, round1);
  assert.equal(res.batches[0].droppedWrites, 5);

  const barrier = { type: 'barrier', reason: 'geometry-read' };
  const res2 = coalesceWrites([...round1, barrier, ...round2]);
  assert.equal(res2.stats.batchCount, 2);
  assert.equal(res2.stats.retainedWrites, 10);
  assert.equal(res2.stats.droppedWrites, 0);
  assert.equal(res2.stats.barrierCount, 1);
  assert.deepEqual(res2.batches[0].writes, round1);
  assert.deepEqual(res2.batches[1].writes, round2);
  assert.equal(res2.batches[0].barrierBefore, null);
  assert.equal(res2.batches[1].barrierBefore.reason, 'geometry-read');
  assert.equal(res2.barriers.length, 1);
  assert.equal(res2.barriers[0].reason, 'geometry-read');
  assert.equal(res2.barriers[0].afterBatch, 1);
  assert.equal(res2.barriers[0].inputIndex, 5);

  // A second barrier after the writes keeps trailing writes in a third batch.
  const res3 = coalesceWrites([
    { container: 'deckSlots', html: 'a' },
    { container: 'deckSlots', html: 'b' },
    { kind: 'barrier', barrier: 'focus' },
    { container: 'deckSlots', html: 'c' },
    { type: 'barrier', reason: 'dispatch' },
    { container: 'deckSlots', html: 'd' },
    { container: 'other', html: 'e' },
  ]);
  assert.equal(res3.stats.batchCount, 3);
  assert.deepEqual(res3.batches[0].writes.map((w) => w.html), ['b']);
  assert.deepEqual(res3.batches[1].writes.map((w) => w.html), ['c']);
  assert.deepEqual(res3.batches[2].writes.map((w) => w.html), ['d', 'e']);
  assert.equal(res3.batches[0].droppedWrites, 1);
  assert.deepEqual(res3.barriers.map((b) => [b.reason, b.afterBatch]), [['focus', 1], ['dispatch', 2]]);
  assert.equal(res3.batches[1].barrierBefore.reason, 'focus');
  assert.equal(res3.batches[2].barrierBefore.reason, 'dispatch');

  // Same object container identity is tracked by reference; different object containers do not merge.
  const cA = { name: 'deckSlots' };
  const cB = { name: 'deckSlots' };
  const res4 = coalesceWrites([
    { container: cA, html: 'first' },
    { container: cA, html: 'second' },
    { container: cB, html: 'other' },
  ]);
  assert.equal(res4.stats.batchCount, 1);
  assert.equal(res4.stats.retainedWrites, 2);
  assert.equal(res4.batches[0].writes[0].container, cA);
  assert.equal(res4.batches[0].writes[0].html, 'second');
  assert.equal(res4.batches[0].writes[1].container, cB);

  // Applying the retained batch once yields the same tree as reconciling directly with final data.
  const finalDeckData = [makeCard('c1'), makeCard('c2')];
  const firstPass = planReconcile(null, collectionTpl, { cards: [makeCard('c1')] });
  const queued = [
    { container: 'collection', template: collectionTpl, data: { cards: [makeCard('c1')] } },
    { container: 'collection', template: collectionTpl, data: { cards: finalDeckData } },
  ];
  const merged = coalesceWrites(queued);
  assert.equal(merged.batches.length, 1);
  assert.equal(merged.batches[0].writes.length, 1);
  const commit = merged.batches[0].writes[0];
  const direct = planReconcile(firstPass.tree, commit.template, commit.data);
  assert.equal(direct.counters.createdNodes, 9, 'second card inserted once');
  assert.equal(direct.counters.reusedNodes, 9 + 1, 'first card subtree + container reused');
  assert.equal(direct.tree.children[0].children.length, 2);
});

test('hand of 4 cards: swap/reorder reuses every root node, moves via moveBefore, patches minimal slots', () => {
  const oldCards = [
    makeCard('c1', { rarity: 'common', cost: 3, name: '骑士', lvl: 1 }),
    makeCard('c2', { rarity: 'rare', state: 'in-deck', cost: 5, name: '巨人' }),
    makeCard('c3', { rarity: 'epic', cost: 2, name: '哥布林' }),
    makeCard('c4', { rarity: 'legendary', cost: 7, name: '皮卡' }),
  ];
  const r0 = planReconcile(null, handTpl, { cards: oldCards });
  assert.equal(r0.fullReplace, false);
  assert.equal(r0.counters.createdNodes, 37);
  assert.equal(r0.counters.fragmentInserted, 4);
  assert.equal(treeStats(r0.tree).nodes, 37);

  const newCards = [
    makeCard('c3', { rarity: 'epic', cost: 2, name: '哥布林' }),
    makeCard('c1', {
      rarity: 'common', state: 'is-selected', cost: 4, name: '骑士王',
      label: 'c1 新标签', title: 'c1 新标题', p: '20%',
    }),
    makeCard('c4', { rarity: 'legendary', cost: 7, name: '皮卡', p: '90%' }),
    makeCard('c2', { rarity: 'rare', state: 'in-deck is-selected', cost: 5, name: '巨人' }),
  ];
  const r1 = planReconcile(r0.tree, handTpl, { cards: newCards });
  assert.equal(r1.fullReplace, false);
  const c = r1.counters;
  assert.equal(c.createdNodes, 0, 'no card nodes created');
  assert.equal(c.removedNodes, 0, 'no card nodes removed');
  assert.equal(c.fragmentInserted, 0);
  assert.equal(c.fragmentRemoved, 0);
  assert.equal(c.reusedNodes, 37, 'every node reused across reorder');
  assert.equal(c.movedNodes, 2);
  assert.equal(c.textUpdates, 2, 'c1 cost + name text only');
  assert.equal(c.attrUpdates, 2, 'c1 aria-label + title only');
  assert.equal(c.classUpdates, 2, 'c1 state class + c2 state class only');
  assert.equal(c.styleUpdates, 2, 'c1 --p + c4 --p only');

  const opsByKind = {};
  for (const op of r1.ops) opsByKind[op.op] = (opsByKind[op.op] || 0) + 1;
  assert.deepEqual(opsByKind, {
    updateText: 2,
    updateAttr: 2,
    updateClass: 2,
    updateStyle: 2,
    moveBefore: 2,
  });
  assert.equal(r1.ops.some((op) => op.op === 'insertBefore' || op.op === 'remove' || op.op === 'replaceNode'), false);
  assert.equal(r1.ops.filter((op) => op.op === 'moveBefore').length, c.movedNodes);

  const oldRoots = cardRootsById(r0.tree);
  const newRoots = cardRootsById(r1.tree);
  assert.equal(newRoots.size, 4);
  for (const id of ['c1', 'c2', 'c3', 'c4']) {
    assert.equal(newRoots.get(id).id, oldRoots.get(id).id, `card ${id} identity preserved`);
  }
  const handRoot = r1.tree.children[0];
  assert.deepEqual(handRoot.children.map((n) => n.attrs['data-card-id']), ['c3', 'c1', 'c4', 'c2']);
  assert.deepEqual(newRoots.get('c1').classes, ['card', 'rarity-common', 'is-selected']);
  assert.deepEqual(newRoots.get('c2').classes, ['card', 'rarity-rare', 'in-deck', 'is-selected']);
  assert.equal(newRoots.get('c1').attrs['aria-label'], 'c1 新标签');
  assert.equal(newRoots.get('c1').attrs.title, 'c1 新标题');
  assert.equal(newRoots.get('c1').style['--p'], '20%');
  assert.equal(newRoots.get('c2').style['--p'], '50%');
  assert.equal(newRoots.get('c1').children[0].children[0].text, '4');
  assert.equal(newRoots.get('c1').children[2].children[0].text, '骑士王');
  assert.equal(newRoots.get('c1').children[3].children[0].text, '1');

  // Explicit data-key on the item root is preferred when no key extractor is configured.
  const dataKeyTpl = parseTemplate({
    key: 'data-key-list',
    html: '<ul class="list">${items}</ul>',
    fragments: { items: { itemTemplate: '<li data-key="${id}" class="row">${name}</li>' } },
  });
  const dk0 = planReconcile(null, dataKeyTpl, { items: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }] });
  const dk1 = planReconcile(dk0.tree, dataKeyTpl, { items: [{ id: 'c', name: 'C' }, { id: 'a', name: 'A' }, { id: 'b', name: 'B2' }] });
  assert.equal(dk1.fullReplace, false);
  assert.equal(dk1.counters.createdNodes, 0);
  assert.equal(dk1.counters.removedNodes, 0);
  assert.equal(dk1.counters.fragmentInserted, 0);
  assert.equal(dk1.counters.fragmentRemoved, 0);
  assert.equal(dk1.counters.reusedNodes, treeStats(dk0.tree).nodes);
  assert.equal(dk1.counters.movedNodes, 1);
  assert.equal(dk1.counters.textUpdates, 1);
  assert.deepEqual(dk1.tree.children[0].children.map((n) => n.attrs['data-key']), ['c', 'a', 'b']);
  const dkOld = new Map(dk0.tree.children[0].children.map((n) => [n.attrs['data-key'], n.id]));
  for (const row of dk1.tree.children[0].children) assert.equal(row.id, dkOld.get(row.attrs['data-key']));

  // No-key list falls back to stable positional slots: same count patches values in place.
  const posTpl = parseTemplate({
    key: 'pos-list',
    html: '<div class="hand">${cards}</div>',
    fragments: { cards: { itemTemplate: '<span class="pos-card" data-value="${v}">${v}</span>' } },
  });
  const p0 = planReconcile(null, posTpl, { cards: [{ v: '1' }, { v: '2' }] });
  assert.equal(p0.counters.createdNodes, 5, 'container + 2 * (span + text)');
  const p1 = planReconcile(p0.tree, posTpl, { cards: [{ v: '9' }, { v: '8' }] });
  assert.equal(p1.counters.createdNodes, 0);
  assert.equal(p1.counters.removedNodes, 0);
  assert.equal(p1.counters.movedNodes, 0);
  assert.equal(p1.counters.textUpdates, 2);
  assert.equal(p1.counters.attrUpdates, 2);
  assert.equal(p1.counters.reusedNodes, 5);
  assert.deepEqual(idsOf(p1.tree), idsOf(p0.tree));
  assert.deepEqual(p1.tree.children[0].children.map((n) => n.attrs['data-value']), ['9', '8']);
});

test('keyed collection filter 22 -> 5 -> 0 -> 22: counts, identity reuse, removes/inserts stay minimal', () => {
  const all = Array.from({ length: 22 }, (_, i) => makeCard(`card-${String(i).padStart(2, '0')}`, {
    rarity: ['common', 'rare', 'epic', 'legendary'][i % 4],
    cost: (i % 8) + 1,
    name: `卡牌 ${i}`,
  }));
  const ITEM_NODES = 9;
  const CONTAINER_NODES = 1;

  const r0 = planReconcile(null, collectionTpl, { cards: all });
  assert.equal(r0.fullReplace, false);
  assert.equal(r0.counters.createdNodes, CONTAINER_NODES + 22 * ITEM_NODES);
  assert.equal(r0.counters.fragmentInserted, 22);
  assert.equal(treeStats(r0.tree).nodes, 199);
  const roots22 = cardRootsById(r0.tree);

  const five = all.slice(0, 5);
  const r1 = planReconcile(r0.tree, collectionTpl, { cards: five });
  assert.equal(r1.fullReplace, false);
  assert.deepEqual(r1.counters, {
    reusedNodes: CONTAINER_NODES + 5 * ITEM_NODES,
    createdNodes: 0,
    removedNodes: 17 * ITEM_NODES,
    movedNodes: 0,
    textUpdates: 0,
    attrUpdates: 0,
    classUpdates: 0,
    styleUpdates: 0,
    fragmentInserted: 0,
    fragmentRemoved: 17,
  });
  assert.equal(r1.ops.length, 17);
  assert.ok(r1.ops.every((op) => op.op === 'remove' && op.parentId === r0.tree.children[0].id));
  assert.equal(treeStats(r1.tree).nodes, CONTAINER_NODES + 5 * ITEM_NODES);
  const roots5 = cardRootsById(r1.tree);
  for (const card of five) assert.equal(roots5.get(card.id).id, roots22.get(card.id).id);
  assert.equal(roots5.has('card-05'), false);

  const r2 = planReconcile(r1.tree, collectionTpl, { cards: [] });
  assert.equal(r2.fullReplace, false);
  assert.deepEqual(r2.counters, {
    reusedNodes: CONTAINER_NODES,
    createdNodes: 0,
    removedNodes: 5 * ITEM_NODES,
    movedNodes: 0,
    textUpdates: 0,
    attrUpdates: 0,
    classUpdates: 0,
    styleUpdates: 0,
    fragmentInserted: 0,
    fragmentRemoved: 5,
  });
  assert.equal(r2.ops.length, 5);
  assert.ok(r2.ops.every((op) => op.op === 'remove'));
  assert.equal(r2.tree.children[0].children.length, 0);
  assert.equal(treeStats(r2.tree).nodes, 1);
  const containerId = r0.tree.children[0].id;
  assert.equal(r2.tree.children[0].id, containerId, 'container identity survives full clear');

  const r3 = planReconcile(r2.tree, collectionTpl, { cards: all });
  assert.equal(r3.fullReplace, false);
  assert.deepEqual(r3.counters, {
    reusedNodes: CONTAINER_NODES,
    createdNodes: 22 * ITEM_NODES,
    removedNodes: 0,
    movedNodes: 0,
    textUpdates: 0,
    attrUpdates: 0,
    classUpdates: 0,
    styleUpdates: 0,
    fragmentInserted: 22,
    fragmentRemoved: 0,
  });
  assert.equal(r3.ops.length, 22);
  assert.ok(r3.ops.every((op) => op.op === 'insertBefore'));
  assert.equal(treeStats(r3.tree).nodes, 199);
  assert.deepEqual(
    r3.tree.children[0].children.map((n) => n.attrs['data-card-id']),
    all.map((c) => c.id),
  );
  const newIds = new Set();
  for (const node of collectNodeRefs(r3.tree)) {
    assert.equal(newIds.has(node.id), false, `duplicate fresh id ${node.id}`);
    newIds.add(node.id);
  }
  assert.equal(r3.tree.children[0].id, containerId);

  // Filter to an out-of-order subset: keyed survivors are moved, never recreated.
  const subset = [all[7], all[2], all[10], all[0], all[21]].map((c) => ({ ...c }));
  const r4 = planReconcile(r0.tree, collectionTpl, { cards: subset });
  assert.equal(r4.fullReplace, false);
  assert.equal(r4.counters.createdNodes, 0);
  assert.equal(r4.counters.removedNodes, 17 * ITEM_NODES);
  assert.equal(r4.counters.reusedNodes, CONTAINER_NODES + 5 * ITEM_NODES);
  assert.equal(r4.counters.fragmentInserted, 0);
  assert.equal(r4.counters.fragmentRemoved, 17);
  assert.ok(r4.counters.movedNodes > 0 && r4.counters.movedNodes <= 4);
  assert.equal(r4.ops.filter((op) => op.op === 'moveBefore').length, r4.counters.movedNodes);
  assert.equal(r4.ops.some((op) => op.op === 'insertBefore'), false);
  const rootsSubset = cardRootsById(r4.tree);
  assert.deepEqual(
    r4.tree.children[0].children.map((n) => n.attrs['data-card-id']),
    subset.map((c) => c.id),
  );
  for (const card of subset) assert.equal(rootsSubset.get(card.id).id, roots22.get(card.id).id);
});

function baseDetailData(n, overrides = {}) {
  const labels = ['生命', '伤害', '攻速', '射程', '移速', '数量', '目标', '部署'];
  return {
    color: '#d33',
    icon: 'icons/p.png',
    rarityLabel: '史诗 · 部队',
    name: '皮卡超人',
    cost: 7,
    kindLabel: '已加入当前卡组',
    desc: '一次毁灭性的近战打击。',
    stats: labels.slice(0, n).map((label, i) => ({ label, value: `${label}-${i + 1}` })),
    ...overrides,
  };
}

const detailTpl = parseTemplate({
  key: 'card-detail',
  html: '<div class="detail-hero" style="--detail-rarity:${color}"><div class="detail-art"><img src="${icon}" alt=""></div><div class="detail-meta"><span class="detail-rarity">${rarityLabel}</span><div class="detail-name"><h3>${name}</h3><i>${cost}</i></div><span class="detail-kind">${kindLabel}</span></div></div><p class="detail-desc">${desc}</p><div class="detail-stats">${stats}</div>',
  fragments: {
    stats: {
      itemTemplate: '<div class="detail-stat"><span>${label}</span><b>${value}</b></div>',
      key: 'label',
    },
  },
});

const DETAIL_ITEM_NODES = 5;

function detailRowRoots(root) {
  const stats = root.children.find((c) => c.type === 'element' && c.classes.includes('detail-stats'));
  return stats.children.filter((c) => c.type === 'element');
}

test('cardDetail 5/6/7/8 stat rows share the fragment skeleton: incremental reuse, add/remove/move, no recreate', () => {
  const d5 = baseDetailData(5);
  const d6 = baseDetailData(6);
  const d7 = baseDetailData(7);
  const d8 = baseDetailData(8);

  const t5 = planReconcile(null, detailTpl, d5);
  assert.equal(t5.fullReplace, false);
  assert.equal(t5.counters.fragmentInserted, 5);
  const total5 = treeStats(t5.tree).nodes;
  assert.equal(total5, t5.counters.createdNodes);
  assert.equal(treeStats(t5.tree).elements + treeStats(t5.tree).texts, total5);

  const t6 = planReconcile(t5.tree, detailTpl, d6);
  assert.equal(t6.fullReplace, false);
  assert.equal(t6.counters.fragmentInserted, 1);
  assert.equal(t6.counters.fragmentRemoved, 0);
  assert.equal(t6.counters.createdNodes, DETAIL_ITEM_NODES);
  assert.equal(t6.counters.removedNodes, 0);
  assert.equal(t6.counters.reusedNodes, total5);
  assert.equal(t6.counters.textUpdates + t6.counters.attrUpdates + t6.counters.classUpdates + t6.counters.styleUpdates, 0);
  assert.equal(t6.ops.length, 1);
  assert.equal(t6.ops[0].op, 'insertBefore');
  assert.equal(treeStats(t6.tree).nodes, total5 + DETAIL_ITEM_NODES);

  const t7 = planReconcile(t6.tree, detailTpl, d7);
  assert.equal(t7.counters.createdNodes, DETAIL_ITEM_NODES);
  assert.equal(t7.counters.fragmentInserted, 1);
  assert.equal(t7.counters.reusedNodes, total5 + DETAIL_ITEM_NODES);
  assert.equal(t7.ops.length, 1);

  const t8 = planReconcile(t7.tree, detailTpl, d8);
  assert.equal(t8.counters.createdNodes, DETAIL_ITEM_NODES);
  assert.equal(t8.counters.fragmentInserted, 1);
  assert.equal(t8.counters.reusedNodes, total5 + 2 * DETAIL_ITEM_NODES);
  assert.equal(treeStats(t8.tree).nodes, total5 + 3 * DETAIL_ITEM_NODES);

  const roots5 = detailRowRoots(t5.tree);
  const roots8 = detailRowRoots(t8.tree);
  assert.equal(roots8.length, 8);
  for (let i = 0; i < 5; i += 1) {
    assert.equal(roots8[i].id, roots5[i].id, `row ${i} identity reused 5 -> 8`);
    assert.equal(roots8[i].children[0].id, roots5[i].children[0].id);
    assert.equal(roots8[i].children[1].id, roots5[i].children[1].id);
  }

  const back5 = planReconcile(t8.tree, detailTpl, d5);
  assert.equal(back5.fullReplace, false);
  assert.equal(back5.counters.fragmentRemoved, 3);
  assert.equal(back5.counters.fragmentInserted, 0);
  assert.equal(back5.counters.removedNodes, 3 * DETAIL_ITEM_NODES);
  assert.equal(back5.counters.createdNodes, 0);
  assert.equal(back5.counters.reusedNodes, treeStats(t8.tree).nodes - 3 * DETAIL_ITEM_NODES);
  assert.equal(back5.ops.length, 3);
  assert.ok(back5.ops.every((op) => op.op === 'remove'));
  assert.deepEqual(detailRowRoots(back5.tree).map((n) => n.id), roots5.map((n) => n.id));

  // Same row count, value/text edits patch only changed text slots.
  const edited = baseDetailData(5, {
    desc: '新的描述',
    stats: d5.stats.map((s, i) => (i === 0 ? { ...s, value: '999' } : { ...s })),
  });
  const tEdit = planReconcile(t5.tree, detailTpl, edited);
  assert.equal(tEdit.fullReplace, false);
  assert.equal(tEdit.counters.createdNodes, 0);
  assert.equal(tEdit.counters.removedNodes, 0);
  assert.equal(tEdit.counters.movedNodes, 0);
  assert.equal(tEdit.counters.textUpdates, 2);
  assert.equal(tEdit.counters.reusedNodes, total5);
  assert.deepEqual(tEdit.ops.map((op) => op.op), ['updateText', 'updateText']);
  const descNode = tEdit.tree.children[1].children[0];
  assert.equal(descNode.text, '新的描述');
  assert.equal(detailRowRoots(tEdit.tree)[0].children[1].children[0].text, '999');

  // Reordering rows moves keyed row roots instead of recreating them.
  const reordered = baseDetailData(5, {
    stats: [d5.stats[4], d5.stats[0], d5.stats[1], d5.stats[2], d5.stats[3]],
  });
  const tMove = planReconcile(t5.tree, detailTpl, reordered);
  assert.equal(tMove.fullReplace, false);
  assert.equal(tMove.counters.createdNodes, 0);
  assert.equal(tMove.counters.removedNodes, 0);
  assert.equal(tMove.counters.fragmentInserted, 0);
  assert.equal(tMove.counters.fragmentRemoved, 0);
  assert.equal(tMove.counters.reusedNodes, total5);
  assert.ok(tMove.counters.movedNodes > 0);
  assert.equal(tMove.ops.filter((op) => op.op === 'moveBefore').length, tMove.counters.movedNodes);
  const movedById = new Map(detailRowRoots(t5.tree).map((n) => [n.children[0].children[0].text, n.id]));
  for (const row of detailRowRoots(tMove.tree)) {
    assert.equal(row.id, movedById.get(row.children[0].children[0].text));
  }
  assert.deepEqual(
    detailRowRoots(tMove.tree).map((n) => n.children[0].children[0].text),
    ['移速', '生命', '伤害', '攻速', '射程'],
  );
});

test('different skeleton shapes return { fullReplace: true, reason } instead of mis-reusing', () => {
  const d5 = baseDetailData(5);
  const rows = Array.from({ length: 5 }, (_, i) => `<div class="detail-stat"><span>项${i}</span><b>${i}</b></div>`).join('');
  const fixedMarkup = `<div class="detail-hero"><div class="detail-art"><img src="a.png" alt=""></div><div class="detail-meta"><span class="detail-rarity">普通</span><div class="detail-name"><h3>骑士</h3><i>3</i></div><span class="detail-kind">部队</span></div></div><p class="detail-desc">d</p><div class="detail-stats">${rows}</div>`;

  const fixedTpl = parseTemplate({ key: 'fixed-detail-5', html: fixedMarkup });
  const fixedTree = planReconcile(null, fixedTpl, {});
  assert.equal(fixedTree.fullReplace, false);
  assert.notEqual(fixedTree.shapeKey, detailTpl.componentShapeKey);

  const fromFixed = planReconcile(fixedTree.tree, detailTpl, d5);
  assert.equal(fromFixed.fullReplace, true);
  assert.match(fromFixed.reason, /^shape-mismatch:/);
  assert.equal(fromFixed.tree, null);
  assert.deepEqual(fromFixed.counters, zeroCounters());
  assert.deepEqual(fromFixed.ops, [{ op: 'fullReplace', reason: fromFixed.reason }]);

  const rawOld = parseHtml(fixedMarkup);
  const fromRaw = planReconcile(rawOld, detailTpl, d5);
  assert.equal(fromRaw.fullReplace, true);
  assert.match(fromRaw.reason, /^shape-mismatch:/);

  const handTree = planReconcile(null, handTpl, { cards: [makeCard('c1')] });
  const handToCollection = planReconcile(handTree.tree, collectionTpl, { cards: [makeCard('c1')] });
  assert.equal(handToCollection.fullReplace, true);
  assert.match(handToCollection.reason, /^shape-mismatch:/);

  // Same topology but a different explicit template key is rejected (caller must fall back).
  const keyA = parseTemplate({ key: 'key-a', html: '<div class="k"><span>${v}</span></div>' });
  const keyB = parseTemplate({ key: 'key-b', html: '<div class="k"><span>${v}</span></div>' });
  const keyTree = planReconcile(null, keyA, { v: 'x' });
  const keyMismatch = planReconcile(keyTree.tree, keyB, { v: 'x' });
  assert.equal(keyMismatch.fullReplace, true);
  assert.match(keyMismatch.reason, /^template-key-mismatch:/);

  const cardTree = planReconcile(null, cardTpl, makeCard('c1'));
  const cardToHand = planReconcile(cardTree.tree, handTpl, { cards: [makeCard('c1')] });
  assert.equal(cardToHand.fullReplace, true);
  assert.match(cardToHand.reason, /^shape-mismatch:/);
});

test('inline scripts in templates are rejected by default and never parsed as markup', () => {
  const scriptTpl = parseTemplate({ key: 'bad', html: '<div class="x"><script>window.__pwned = 1</script></div>' });
  const res = planReconcile(null, scriptTpl, {});
  assert.equal(res.fullReplace, true);
  assert.equal(res.reason, 'ineligible-template:script-tag');
  assert.equal(globalThis.__pwned, undefined);
});

test('text/attr slots keep Chinese, emoji, entities and raw dynamic values intact', () => {
  const tpl = parseTemplate({
    key: 'label',
    html: '<p title="${title}">静态 &amp; 文本：${label}${tail}</p>',
  });
  const d0 = { title: '他说 "你好" & \'x\'', label: '你好 🎉', tail: '' };
  const r0 = planReconcile(null, tpl, d0);
  const p = r0.tree.children[0];
  assert.equal(p.attrs.title, '他说 "你好" & \'x\'');
  assert.equal(p.children[0].text, '静态 & 文本：你好 🎉');

  const d1 = { ...d0, label: '再见 🎉', tail: ' & <b>尾' };
  const r1 = planReconcile(r0.tree, tpl, d1);
  assert.equal(r1.fullReplace, false);
  assert.equal(r1.counters.textUpdates, 1);
  assert.equal(r1.counters.attrUpdates, 0);
  assert.equal(r1.tree.children[0].children[0].text, '静态 & 文本：再见 🎉 & <b>尾');
  assert.equal(Array.from(r1.tree.children[0].children[0].text).some((ch) => ch === '🎉'), true);
});

test('determinism and input immutability: identical inputs yield deepEqual plans, frozen inputs are untouched', () => {
  const oldCards = [makeCard('c1'), makeCard('c2'), makeCard('c3'), makeCard('c4')];
  const newCards = [
    makeCard('c4', { state: 'is-selected', cost: 8 }),
    makeCard('c1'),
    makeCard('c3', { p: '70%', state: 'in-deck' }),
    makeCard('c2'),
  ];

  const a0 = planReconcile(null, handTpl, { cards: oldCards });
  const b0 = planReconcile(null, handTpl, { cards: oldCards });
  assert.deepEqual(a0, b0);

  const a1 = planReconcile(a0.tree, handTpl, { cards: newCards });
  const b1 = planReconcile(b0.tree, handTpl, { cards: newCards });
  assert.deepEqual(a1, b1);
  assert.deepEqual(a1.ops, b1.ops);
  assert.deepEqual(a1.tree, b1.tree);

  const templateInput = {
    key: 'immutable-check',
    html: '<div class="box"><span class="v">${value}</span></div>',
  };
  const slotData = { value: '旧值' };
  const templateBefore = JSON.stringify(templateInput);
  const dataBefore = JSON.stringify(slotData);
  const first = planReconcile(null, templateInput, slotData);
  assert.equal(JSON.stringify(templateInput), templateBefore);
  assert.equal(JSON.stringify(slotData), dataBefore);

  const oldTree = first.tree;
  const oldTreeBefore = JSON.stringify(oldTree);
  const frozenOld = deepFreeze(oldTree);
  const frozenData = deepFreeze({ value: '新值 🎉' });
  const frozenTemplate = deepFreeze(parseTemplate(templateInput));
  const second = planReconcile(frozenOld, frozenTemplate, frozenData);
  assert.equal(second.fullReplace, false);
  assert.equal(second.counters.textUpdates, 1);
  assert.equal(second.counters.createdNodes, 0);
  assert.equal(second.tree.children[0].children[0].children[0].text, '新值 🎉');
  assert.equal(JSON.stringify(oldTree), oldTreeBefore, 'old tree values are not mutated by the planner');
  assert.equal(JSON.stringify(templateInput), templateBefore);
  assert.equal(JSON.stringify(slotData), dataBefore);
});

test('ops are directly applicable: simulated DOM after applying keyed list ops matches the returned tree order', () => {
  const listTpl = parseTemplate({
    key: 'sim-list',
    html: '<ul class="list">${items}</ul>',
    fragments: { items: { itemTemplate: '<li data-key="${id}" class="item"><span>${v}</span></li>', key: 'id' } },
  });
  let seed = 0x51ed270b;
  const rnd = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const shuffle = (arr) => {
    for (let i = arr.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rnd() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  };

  for (let trial = 0; trial < 40; trial += 1) {
    const oldItems = Array.from({ length: 8 }, (_, i) => ({ id: `k${i}`, v: `v${i}` })).filter(() => rnd() < 0.85);
    const oldRes = planReconcile(null, listTpl, { items: oldItems });
    let newItems = oldItems
      .filter(() => rnd() < 0.8)
      .map((it) => ({ id: it.id, v: rnd() < 0.5 ? it.v : `n${it.v}` }));
    shuffle(newItems);
    const adds = Math.floor(rnd() * 4);
    for (let a = 0; a < adds; a += 1) {
      const pos = Math.floor(rnd() * (newItems.length + 1));
      newItems.splice(pos, 0, { id: `new${trial}_${a}`, v: `nv${a}` });
    }
    const res = planReconcile(oldRes.tree, listTpl, { items: newItems });
    assert.equal(res.fullReplace, false);

    const oldUl = oldRes.tree.children[0];
    const childrenByParent = new Map();
    const collect = (node, arr) => {
      if (!node || node.type !== 'element') return;
      childrenByParent.set(node, arr);
      for (const child of arr) collect(child, child.children ? child.children.slice() : []);
    };
    const itemsArr = oldUl.children.slice();
    collect(oldUl, itemsArr);
    // collect() replaced map entry for oldUl with a fresh array; restore linked snapshot.
    childrenByParent.set(oldUl, itemsArr);
    const refId = new Map();
    const mapIds = (node) => {
      refId.set(node, node.id);
      if (node.children) for (const child of node.children) mapIds(child);
    };
    mapIds(oldUl);
    const arrOf = (parent) => childrenByParent.get(parent);

    for (const op of res.ops) {
      if (op.op === 'updateText' || op.op === 'updateAttr' || op.op === 'updateClass' || op.op === 'updateStyle' || op.op === 'reuse') continue;
      if (op.op === 'remove') {
        const arr = arrOf(op.parent);
        const pos = arr.indexOf(op.node);
        assert.ok(pos >= 0, 'remove target exists');
        arr.splice(pos, 1);
      } else if (op.op === 'insertBefore' || op.op === 'moveBefore') {
        const arr = arrOf(op.parent);
        if (op.op === 'moveBefore') {
          const pos = arr.indexOf(op.node);
          assert.ok(pos >= 0, 'move target exists');
          arr.splice(pos, 1);
        }
        const at = op.before == null ? arr.length : arr.indexOf(op.before);
        assert.ok(at >= 0, 'insert/move anchor exists');
        arr.splice(at, 0, op.node);
      } else if (op.op === 'replaceNode') {
        const arr = arrOf(op.parent);
        const pos = arr.indexOf(op.oldNode);
        assert.ok(pos >= 0, 'replace target exists');
        arr[pos] = op.node;
      } else {
        assert.fail(`unexpected op kind ${op.op}`);
      }
    }

    const simulatedIds = itemsArr.map((node) => refId.get(node) || node.id);
    const newUl = res.tree.children[0];
    assert.deepEqual(simulatedIds, newUl.children.map((n) => n.id), `trial ${trial} DOM order matches returned tree`);
    assert.deepEqual(newUl.children.map((n) => n.attrs['data-key']), newItems.map((it) => it.id));
    for (let i = 0; i < newItems.length; i += 1) {
      assert.equal(newUl.children[i].children[0].children[0].text, newItems[i].v);
    }
  }
});

test('registered FragmentSlots mixed with static text, other slots, adjacent slots or comments reconcile without [object Object]', () => {
  const ITEM_TPL = '<div class="item ${state}" data-key="${id}"><span>${name}</span></div>';
  const ITEM_FRAG = { itemTemplate: ITEM_TPL, key: 'id' };
  const mkItem = (id, name, state = '') => ({ id, name, state });
  const cases = [
    {
      name: 'static-prefix',
      tpl: { key: 'mix-prefix', html: '<div class="wrap">列表：${items}</div>', fragments: { items: ITEM_FRAG } },
      expectedFragments: 1,
      data0: { items: [mkItem('c1', '骑士'), mkItem('c2', '巨人')] },
      data1: { items: [mkItem('c2', '巨人改', 'on'), mkItem('c3', '新卡')] },
    },
    {
      name: 'stacked-whitespace',
      tpl: {
        key: 'mix-stacked',
        html: '<div class="stack">\n  ${heads}\n  ${bodies}\n</div>',
        fragments: { heads: ITEM_FRAG, bodies: ITEM_FRAG },
      },
      expectedFragments: 2,
      data0: { heads: [mkItem('h1', '头一'), mkItem('h2', '头二')], bodies: [mkItem('b1', '体一')] },
      data1: { heads: [mkItem('h2', '头二改', 'on')], bodies: [mkItem('b2', '体二'), mkItem('b1', '体一')] },
    },
    {
      name: 'adjacent-overlapping-keys',
      tpl: { key: 'mix-adjacent', html: '<div class="adj">${as}${bs}</div>', fragments: { as: ITEM_FRAG, bs: ITEM_FRAG } },
      expectedFragments: 2,
      data0: { as: [mkItem('k1', 'A1'), mkItem('k2', 'A2')], bs: [mkItem('k1', 'B1'), mkItem('k2', 'B2')] },
      data1: { as: [mkItem('k2', 'A2改', 'on')], bs: [mkItem('k3', 'B3'), mkItem('k1', 'B1'), mkItem('k2', 'B2')] },
    },
    {
      name: 'text-slot-plus-fragment',
      tpl: {
        key: 'mix-text-slot',
        html: '<div class="mixed" data-label="${label}">${label}：${items}</div>',
        fragments: { items: ITEM_FRAG },
      },
      expectedFragments: 1,
      data0: { label: '卡组', items: [mkItem('i1', '一'), mkItem('i2', '二')] },
      data1: { label: '手牌', items: [mkItem('i2', '二改'), mkItem('i1', '一'), mkItem('i3', '三')] },
    },
    {
      name: 'comment-separated-fallback',
      tpl: { key: 'mix-comment', html: '<div class="cmt">${as}<!-- gap -->${bs}</div>', fragments: { as: ITEM_FRAG, bs: ITEM_FRAG } },
      expectsCommentFallback: true,
      expectedFragments: 2,
      data0: { as: [mkItem('a1', 'A1')], bs: [mkItem('b1', 'B1'), mkItem('b2', 'B2')] },
      data1: { as: [mkItem('a2', 'A2'), mkItem('a1', 'A1改')], bs: [mkItem('b2', 'B2改', 'on')] },
    },
    {
      name: 'comment-separated-preserving',
      tpl: {
        key: 'mix-comment-preserve',
        html: '<div class="cmt">${as}<!-- gap -->${bs}</div>',
        preserveComments: true,
        fragments: { as: ITEM_FRAG, bs: ITEM_FRAG },
      },
      allowIneligible: true,
      expectedFragments: 2,
      data0: { as: [mkItem('a1', 'A1')], bs: [mkItem('b1', 'B1'), mkItem('b2', 'B2')] },
      data1: { as: [mkItem('a2', 'A2'), mkItem('a1', 'A1改')], bs: [mkItem('b2', 'B2改', 'on')] },
    },
  ];

  for (const c of cases) {
    const defaultParsed = parseTemplate(c.tpl);
    if (c.expectsCommentFallback) {
      assert.equal(defaultParsed.fastEligible, false, `${c.name} comment template defaults to host fallback`);
      assert.equal(defaultParsed.ineligibleReason, 'comment-nodes');
      assert.equal(defaultParsed.slotCounts.fragment, c.expectedFragments, `${c.name} fragment slots registered`);
      const fb = planReconcile(null, defaultParsed, c.data0);
      assert.equal(fb.fullReplace, true);
      assert.equal(fb.reason, 'ineligible-template:comment-nodes');
      continue;
    } else if (!c.allowIneligible) {
      assert.equal(defaultParsed.fastEligible, true, c.name);
    }
    const tpl = parseTemplate(c.tpl);
    const reconcileOpts = c.allowIneligible ? { allowIneligible: true } : {};
    assert.equal(tpl.fastEligible, !c.allowIneligible, c.name);
    if (c.allowIneligible) assert.equal(tpl.ineligibleReason, 'comment-nodes');
    assert.equal(tpl.slotCounts.fragment, c.expectedFragments, `${c.name} fragment slots registered`);

    const r0 = planReconcile(null, tpl, c.data0, reconcileOpts);
    assert.equal(r0.fullReplace, false, c.name);
    assert.equal(JSON.stringify(r0.tree).includes('[object Object]'), false, `${c.name} initial tree has no [object Object]`);
    assert.equal(r0.counters.fragmentInserted >= c.expectedFragments, true, c.name);
    assert.ok(r0.tree.fragmentCounts, `${c.name} records fragment counts metadata`);

    const r1 = planReconcile(r0.tree, tpl, c.data1, reconcileOpts);
    assert.equal(r1.fullReplace, false, c.name);
    assert.equal(JSON.stringify(r1.tree).includes('[object Object]'), false, `${c.name} updated tree has no [object Object]`);
    assert.ok(r1.ops.some((op) => op.op === 'insertBefore' || op.op === 'remove' || op.op === 'moveBefore' || op.op === 'updateText'), `${c.name} emitted real changes`);

    // Apply the ops to the old tree and verify the simulated DOM matches the returned tree.
    const oldRoot = r0.tree;
    for (const op of r1.ops) {
      if (op.op === 'reuse') continue;
      const arrOf = (parent) => (parent ? parent.children : oldRoot.children);
      if (op.op === 'updateText') {
        op.node.text = op.text;
      } else if (op.op === 'updateComment') {
        op.node.text = op.text;
      } else if (op.op === 'updateAttr') {
        if (op.removed) delete op.node.attrs[op.name];
        else op.node.attrs[op.name] = op.value;
      } else if (op.op === 'updateClass') {
        op.node.classes = op.classes.slice();
      } else if (op.op === 'updateStyle') {
        op.node.style = { ...op.style };
      } else if (op.op === 'remove') {
        const arr = arrOf(op.parent);
        const pos = arr.indexOf(op.node);
        assert.ok(pos >= 0, `${c.name} remove target exists`);
        arr.splice(pos, 1);
      } else if (op.op === 'insertBefore' || op.op === 'moveBefore') {
        const arr = arrOf(op.parent);
        if (op.op === 'moveBefore') {
          const pos = arr.indexOf(op.node);
          assert.ok(pos >= 0, `${c.name} move target exists`);
          arr.splice(pos, 1);
        }
        const at = op.before == null ? arr.length : arr.indexOf(op.before);
        assert.ok(at >= 0, `${c.name} anchor exists`);
        arr.splice(at, 0, op.node);
      } else if (op.op === 'replaceNode') {
        const arr = arrOf(op.parent);
        const pos = arr.indexOf(op.oldNode);
        assert.ok(pos >= 0, `${c.name} replace target exists`);
        arr[pos] = op.node;
      } else {
        assert.fail(`${c.name}: unexpected op ${op.op}`);
      }
    }
    assert.deepEqual(oldRoot.children, r1.tree.children, `${c.name} simulated DOM matches returned tree`);

    const r2 = planReconcile(r1.tree, tpl, c.data1, reconcileOpts);
    assert.equal(r2.fullReplace, false, c.name);
    assert.deepEqual(r2.counters, {
      reusedNodes: treeStats(r1.tree).nodes,
      createdNodes: 0,
      removedNodes: 0,
      movedNodes: 0,
      textUpdates: 0,
      attrUpdates: 0,
      classUpdates: 0,
      styleUpdates: 0,
      fragmentInserted: 0,
      fragmentRemoved: 0,
    }, `${c.name} repeated reconcile reuses all nodes`);
    assert.deepEqual(r2.ops.map((op) => op.op), ['reuse'], c.name);
  }
});
