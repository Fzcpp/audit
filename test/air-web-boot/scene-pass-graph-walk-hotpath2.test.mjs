import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildScenePassGraph,
  resetScenePassWalkStats,
  scenePassWalkOrder,
  scenePassWalkStats,
  walkRank,
} from '../../src/air-web-boot/scene-pass-graph.mjs';

function refNodeId(node) {
  if (!node || typeof node !== 'object') return -1;
  if (Number.isInteger(node.nodeId) && node.nodeId >= 0) return node.nodeId;
  if (Number.isInteger(node.id) && node.id >= 0) return node.id;
  return -1;
}

function referenceOrder(root) {
  const out = [];
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    out.push(node);
    const kids = Array.isArray(node.childNodes) ? node.childNodes : null;
    if (!kids) continue;
    for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
  }
  return out;
}

function referenceRanks(root) {
  const ranks = new Map();
  let rank = 0;
  for (const node of referenceOrder(root)) {
    const id = refNodeId(node);
    if (id >= 0 && !ranks.has(id)) {
      ranks.set(id, rank);
      rank += 1;
    }
  }
  return ranks;
}

function referenceInsertionIndex(doc, items, mainCanvas) {
  const rootIds = new Set();
  if (doc) {
    for (const node of [doc.documentElement, doc.body]) {
      const id = refNodeId(node);
      if (id >= 0) rootIds.add(id);
    }
  }
  const ranks = doc && doc.documentElement ? referenceRanks(doc.documentElement) : new Map();
  const canvasId = refNodeId(mainCanvas);
  const canvasRank = canvasId >= 0 ? ranks.get(canvasId) : undefined;
  const ancestorIds = new Set();
  let cur = mainCanvas && typeof mainCanvas === 'object' ? mainCanvas.parentNode : null;
  let guard = 0;
  while (cur && typeof cur === 'object' && guard < 1024) {
    const id = refNodeId(cur);
    if (id >= 0) ancestorIds.add(id);
    cur = cur.parentNode;
    guard += 1;
  }
  let count = 0;
  while (count < items.length) {
    const item = items[count];
    if (!item || typeof item !== 'object') break;
    const pseudo = item.pseudo;
    if (pseudo !== undefined && pseudo !== null && pseudo !== '::before') break;
    const nodeId = Number.isInteger(item.nodeId) ? item.nodeId : refNodeId(item);
    if (!Number.isInteger(nodeId)) break;
    if (rootIds.has(nodeId)) {
      count += 1;
      continue;
    }
    if (ancestorIds.has(nodeId)) {
      count += 1;
      continue;
    }
    const itemRank = ranks.get(nodeId);
    if (itemRank === undefined || canvasRank === undefined || itemRank >= canvasRank) break;
    count += 1;
  }
  return count;
}

function collectIds(root) {
  const ids = [];
  walkRank(root, (node) => ids.push(refNodeId(node)));
  return ids;
}

test('in-place same-length child array rewrites invalidate the cached walk entry', () => {
  const n9 = { nodeId: 9, childNodes: [] };
  const n6 = { nodeId: 6, childNodes: [n9] };
  const n8 = { nodeId: 8, childNodes: [] };
  const n5 = { nodeId: 5, childNodes: [n6, n8] };
  const n2 = { nodeId: 2, childNodes: [] };
  const root = { nodeId: 1, childNodes: [n2, n5] };
  resetScenePassWalkStats();

  assert.deepEqual(collectIds(root), [1, 2, 5, 6, 9, 8]);
  let stats = scenePassWalkStats();
  assert.equal(stats.builds, 1);
  assert.equal(stats.hits, 0);

  walkRank(root, () => {});
  stats = scenePassWalkStats();
  assert.equal(stats.builds, 1);
  assert.equal(stats.hits, 1);

  // Same array instance, same length: swap two children in place.
  const kids = n5.childNodes;
  kids[0] = n8;
  kids[1] = n6;
  assert.deepEqual(collectIds(root), [1, 2, 5, 8, 6, 9]);
  stats = scenePassWalkStats();
  assert.equal(stats.builds, 2, 'in-place element swap must invalidate the snapshot');
  assert.equal(stats.hits, 1);
  assert.deepEqual(collectIds(root), referenceOrder(root).map(refNodeId));
  assert.equal(scenePassWalkStats().hits, 2);

  // Same array instance, replace one child with a brand new node.
  const fresh = { nodeId: 70, childNodes: [] };
  kids[1] = fresh;
  assert.deepEqual(collectIds(root), [1, 2, 5, 8, 70]);
  assert.deepEqual(collectIds(root), referenceOrder(root).map(refNodeId));
  assert.equal(scenePassWalkStats().builds, 3);

  // Unchanged after the rebuild: next call is a hit again.
  const hitsBefore = scenePassWalkStats().hits;
  walkRank(root, () => {});
  stats = scenePassWalkStats();
  assert.equal(stats.builds, 3);
  assert.equal(stats.hits, hitsBefore + 1);
});

test('in-place childNodes push/pop invalidates cached snapshots for leaf and branch arrays', () => {
  const leaf = { nodeId: 2, childNodes: [] };
  const root = { nodeId: 1, childNodes: [leaf] };
  resetScenePassWalkStats();
  assert.deepEqual(collectIds(root), [1, 2]);
  walkRank(root, () => {});
  assert.equal(scenePassWalkStats().hits, 1);

  // Empty array (null snapshot) gains a child in place.
  const added = { nodeId: 3, childNodes: [] };
  leaf.childNodes.push(added);
  assert.deepEqual(collectIds(root), [1, 2, 3]);
  assert.equal(scenePassWalkStats().builds, 2, 'empty -> non-empty in place must invalidate');
  assert.equal(scenePassWalkStats().hits, 1);

  // Non-empty array loses a child in place back to empty.
  leaf.childNodes.pop();
  assert.deepEqual(collectIds(root), [1, 2]);
  assert.equal(scenePassWalkStats().builds, 3, 'non-empty -> empty in place must invalidate');

  // Root array loses its only child in place.
  root.childNodes.pop();
  assert.deepEqual(collectIds(root), [1]);
  assert.equal(scenePassWalkStats().builds, 4);
});

test('non-array and missing childNodes values read as leaves and invalidate when they become arrays', () => {
  const weird = { nodeId: 2, childNodes: 'not-an-array' };
  const root = { nodeId: 1, childNodes: [weird] };
  resetScenePassWalkStats();
  assert.deepEqual(collectIds(root), [1, 2]);
  walkRank(root, () => {});
  assert.equal(scenePassWalkStats().hits, 1, 'same non-array value stays a cache hit');

  weird.childNodes = { 0: { nodeId: 3 } };
  collectIds(root);
  assert.equal(scenePassWalkStats().builds, 1, 'other non-array values still read as null children');

  weird.childNodes = [];
  assert.deepEqual(collectIds(root), [1, 2]);
  assert.equal(scenePassWalkStats().builds, 2, 'non-array -> array invalidates the cached entry');

  weird.childNodes = undefined;
  assert.deepEqual(collectIds(root), [1, 2]);
  assert.equal(scenePassWalkStats().builds, 3, 'array -> missing invalidates the cached entry');

  weird.childNodes = 'another-string';
  collectIds(root);
  collectIds(root);
  assert.equal(scenePassWalkStats().builds, 3, 'missing/non-array values compare as null leaves');

  const bare = { nodeId: 4 };
  root.childNodes.push(bare);
  assert.deepEqual(collectIds(root), [1, 2, 4]);
  assert.deepEqual(collectIds(root), referenceOrder(root).map(refNodeId));
  assert.equal(scenePassWalkStats().builds, 4);

  bare.childNodes = [{ nodeId: 5, childNodes: [] }];
  assert.deepEqual(collectIds(root), [1, 2, 4, 5]);
  assert.deepEqual(collectIds(root), referenceOrder(root).map(refNodeId));
  assert.equal(scenePassWalkStats().builds, 5);
});

test('mutating the cached walk order array forces a rebuild instead of trusting corrupt state', () => {
  const t = { nodeId: 1, childNodes: [{ nodeId: 2, childNodes: [] }, { nodeId: 3, childNodes: [] }] };
  resetScenePassWalkStats();
  const order = scenePassWalkOrder(t);
  assert.equal(order.length, 3);
  assert.equal(scenePassWalkStats().builds, 1);

  order.push(null);
  order[0] = null;
  const seen = [];
  walkRank(t, (node) => seen.push(node.nodeId));
  assert.deepEqual(seen, [1, 2, 3]);
  assert.equal(scenePassWalkStats().builds, 2);

  const fresh = scenePassWalkOrder(t);
  assert.notEqual(fresh, order);
  assert.deepEqual(fresh.map((n) => n.nodeId), [1, 2, 3]);
});

test('deep chains reuse cached entries and detect a mutation at the far leaf', () => {
  const depth = 4000;
  let root = null;
  let leaf = null;
  for (let i = 1; i <= depth; i += 1) {
    const node = { nodeId: i, childNodes: [] };
    if (root === null) root = node;
    else leaf.childNodes.push(node);
    leaf = node;
  }
  resetScenePassWalkStats();
  const first = scenePassWalkOrder(root);
  assert.equal(first.length, depth);
  assert.equal(first[depth - 1], leaf);
  let stats = scenePassWalkStats();
  assert.equal(stats.builds, 1);
  assert.equal(stats.nodeVisits, depth);

  const seen = [];
  walkRank(root, (node) => seen.push(node.nodeId));
  assert.equal(seen.length, depth);
  assert.equal(seen[0], 1);
  assert.equal(seen[depth - 1], depth);
  stats = scenePassWalkStats();
  assert.equal(stats.builds, 1);
  assert.equal(stats.hits, 1);
  assert.equal(stats.nodeVisits, depth * 2);

  const added = { nodeId: depth + 1, childNodes: [] };
  leaf.childNodes.push(added);
  const after = scenePassWalkOrder(root);
  assert.equal(after.length, depth + 1);
  assert.equal(after[depth], added);
  stats = scenePassWalkStats();
  assert.equal(stats.builds, 2);
  assert.equal(stats.nodeVisits, depth * 2 + depth + 1);
});

test('buildScenePassGraph reflects in-place same-length doc mutations on the next call', () => {
  const leaf3 = { nodeId: 3, childNodes: [] };
  const leaf4 = { nodeId: 4, childNodes: [] };
  const canvas = { nodeId: 6, childNodes: [] };
  const midA = { nodeId: 2, childNodes: [leaf3, leaf4] };
  const midB = { nodeId: 5, childNodes: [canvas] };
  const root = { nodeId: 1, childNodes: [midA, midB] };
  root.parentNode = null;
  midA.parentNode = root;
  midB.parentNode = root;
  canvas.parentNode = midB;
  const doc = { documentElement: root, body: midB };
  const items = [1, 2, 3, 4, 5, 6].map((nodeId) => ({ nodeId }));

  resetScenePassWalkStats();
  const first = buildScenePassGraph({ doc, plan: { items }, mainCanvas: canvas, gameKind: '2d' });
  assert.equal(first.insertionIndex, referenceInsertionIndex(doc, items, canvas));
  assert.equal(first.insertionIndex, 5);

  // Same-length in-place replacement inside midA: the walk entry must be rebuilt.
  const fresh = { nodeId: 7, childNodes: [] };
  midA.childNodes[1] = fresh;
  const itemsWithFresh = [1, 2, 3, 7, 5, 6].map((nodeId) => ({ nodeId }));
  const second = buildScenePassGraph({
    doc,
    plan: { items: itemsWithFresh },
    mainCanvas: canvas,
    gameKind: '2d',
  });
  assert.equal(second.insertionIndex, referenceInsertionIndex(doc, itemsWithFresh, canvas));
  assert.equal(second.insertionIndex, 5);
  assert.equal(scenePassWalkStats().builds, 2);

  // In-place reorder of the same array instance.
  const kids = midA.childNodes;
  kids[0] = fresh;
  kids[1] = leaf3;
  const reordered = [1, 2, 7, 3, 5, 6].map((nodeId) => ({ nodeId }));
  const third = buildScenePassGraph({
    doc,
    plan: { items: reordered },
    mainCanvas: canvas,
    gameKind: '2d',
  });
  assert.equal(third.insertionIndex, referenceInsertionIndex(doc, reordered, canvas));
  assert.equal(scenePassWalkStats().builds, 3);

  // Unchanged tree after the rebuild: cached hit, same answer.
  const fourth = buildScenePassGraph({
    doc,
    plan: { items: reordered },
    mainCanvas: canvas,
    gameKind: '2d',
  });
  assert.equal(fourth.insertionIndex, third.insertionIndex);
  assert.equal(scenePassWalkStats().builds, 3);
  assert.equal(scenePassWalkStats().hits, 1);
});
