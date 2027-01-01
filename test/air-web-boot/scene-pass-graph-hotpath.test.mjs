import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildScenePassGraph,
  resetScenePassWalkStats,
  scenePassWalkOrder,
  scenePassWalkStats,
  walkRank,
} from '../../src/air-web-boot/scene-pass-graph.mjs';

function makeNode(nodeId, childNodes = []) {
  return { nodeId, childNodes };
}

function makeTree() {
  const leafA = makeNode(3);
  const leafB = makeNode(4);
  const midA = makeNode(2, [leafA, leafB]);
  const midB = makeNode(5);
  const root = makeNode(1, [midA, midB]);
  const canvas = makeNode(6);
  midB.childNodes.push(canvas);
  return { root, midA, midB, leafA, leafB, canvas };
}

// Independent reference: explicit DFS preorder rank map, mirroring the original walkRank scan.
function referenceRanks(root) {
  const ranks = new Map();
  let rank = 0;
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    const id = Number.isInteger(node.nodeId) && node.nodeId >= 0 ? node.nodeId : -1;
    if (id >= 0 && !ranks.has(id)) {
      ranks.set(id, rank);
      rank += 1;
    }
    const kids = Array.isArray(node.childNodes) ? node.childNodes : null;
    if (kids) for (let i = 0; i < kids.length; i += 1) visit(kids[i]);
  };
  visit(root);
  return ranks;
}

function referenceInsertionIndex(doc, items, mainCanvas) {
  const rootIds = new Set();
  if (doc) {
    for (const node of [doc.documentElement, doc.body]) {
      if (node && Number.isInteger(node.nodeId) && node.nodeId >= 0) rootIds.add(node.nodeId);
    }
  }
  const ranks = doc && doc.documentElement ? referenceRanks(doc.documentElement) : new Map();
  const canvasId = mainCanvas && Number.isInteger(mainCanvas.nodeId) ? mainCanvas.nodeId : -1;
  const canvasRank = canvasId >= 0 ? ranks.get(canvasId) : undefined;
  const ancestorIds = new Set();
  let cur = mainCanvas ? mainCanvas.parentNode : null;
  let guard = 0;
  while (cur && typeof cur === 'object' && guard < 1024) {
    if (Number.isInteger(cur.nodeId) && cur.nodeId >= 0) ancestorIds.add(cur.nodeId);
    cur = cur.parentNode;
    guard += 1;
  }
  let count = 0;
  while (count < items.length) {
    const item = items[count];
    if (!item || typeof item !== 'object') break;
    const pseudo = item.pseudo;
    if (pseudo !== undefined && pseudo !== null && pseudo !== '::before') break;
    const nodeId = Number.isInteger(item.nodeId) ? item.nodeId : -1;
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

function sampleDoc() {
  const { root, midA, midB, leafA, leafB, canvas } = makeTree();
  const doc = { documentElement: root, body: midB };
  const items = [
    { nodeId: root.nodeId },
    { nodeId: midA.nodeId },
    { nodeId: leafA.nodeId },
    { nodeId: leafB.nodeId },
    { nodeId: canvas.nodeId },
    { nodeId: 999 },
  ];
  return { doc, items, root, midA, midB, leafA, leafB, canvas };
}

test('repeated buildScenePassGraph on the same doc/plan reuses the cached rank entry', () => {
  const { doc, items, canvas } = sampleDoc();
  resetScenePassWalkStats();
  const first = buildScenePassGraph({ doc, plan: { items }, mainCanvas: canvas, gameKind: '2d' });
  const afterFirst = scenePassWalkStats();
  assert.equal(afterFirst.builds, 1);
  assert.equal(afterFirst.hits, 0);
  assert.equal(first.insertionIndex, referenceInsertionIndex(doc, items, canvas));

  for (let i = 0; i < 8; i += 1) {
    const again = buildScenePassGraph({ doc, plan: { items }, mainCanvas: canvas, gameKind: '2d' });
    assert.equal(again.insertionIndex, first.insertionIndex);
    assert.equal(again.total, first.total);
    assert.equal(again.passKind, first.passKind);
    assert.deepEqual(again.passes, first.passes);
    assert.deepEqual([...again.rootIds].sort(), [...first.rootIds].sort());
  }
  const warm = scenePassWalkStats();
  assert.equal(warm.builds, 1, 'structure snapshot is built once while the tree is unchanged');
  assert.equal(warm.hits, 8, 'every repeated graph build hits the cached walk entry');
});

test('plan items mutations recompute insertion instead of returning a stale index', () => {
  const { doc, items, canvas } = sampleDoc();
  const base = buildScenePassGraph({ doc, plan: { items }, mainCanvas: canvas, gameKind: '2d' });
  assert.equal(base.insertionIndex, 4);

  // Same array instance, shorter content (splice): must recompute.
  const removed = items.splice(3, 3);
  assert.equal(items.length, 3);
  const shortened = buildScenePassGraph({ doc, plan: { items }, mainCanvas: canvas, gameKind: '2d' });
  assert.equal(shortened.insertionIndex, 3);
  assert.equal(shortened.insertionIndex, referenceInsertionIndex(doc, items, canvas));
  assert.equal(shortened.total, 3);
  assert.deepEqual(shortened.passes.map((p) => [p.kind, p.start, p.end]), [
    ['dom', 0, 3],
    ['game2d', 3, 3],
  ]);

  // New array instance with a different first item: must recompute, no stale cache.
  const swapped = [{ nodeId: canvas.nodeId }, ...items];
  const changed = buildScenePassGraph({ doc, plan: { items: swapped }, mainCanvas: canvas, gameKind: '2d' });
  assert.equal(changed.insertionIndex, 0);
  assert.equal(changed.insertionIndex, referenceInsertionIndex(doc, swapped, canvas));
  assert.deepEqual(changed.passes.map((p) => [p.kind, p.start, p.end]), [
    ['game2d', 0, 0],
    ['dom', 0, swapped.length],
  ]);

  // Restoring the original content on the same array instance recomputes correctly again.
  items.push(...removed);
  const restored = buildScenePassGraph({ doc, plan: { items }, mainCanvas: canvas, gameKind: '2d' });
  assert.equal(restored.insertionIndex, 4);
  assert.equal(restored.insertionIndex, base.insertionIndex);
  assert.deepEqual(restored.passes, base.passes);
});

test('swapping doc (or mutating its child structure) recomputes and never reuses another doc rank', () => {
  const a = sampleDoc();
  const first = buildScenePassGraph({ doc: a.doc, plan: { items: a.items }, mainCanvas: a.canvas, gameKind: '2d' });
  assert.equal(first.insertionIndex, 4);

  // Different doc object, same shape: fresh ranks, same reference answer.
  const b = sampleDoc();
  resetScenePassWalkStats();
  const second = buildScenePassGraph({ doc: b.doc, plan: { items: b.items }, mainCanvas: b.canvas, gameKind: '2d' });
  assert.equal(second.insertionIndex, 4);
  assert.equal(second.insertionIndex, referenceInsertionIndex(b.doc, b.items, b.canvas));
  assert.equal(scenePassWalkStats().builds, 1, 'a new root object is not served by the old doc cache');
  assert.notEqual(second.rootIds, first.rootIds);

  // Mutate the same doc: insert a new child before the canvas branch, then drop it.
  const inserted = makeNode(7);
  b.midA.childNodes.push(inserted);
  const itemsWithNew = [
    { nodeId: b.root.nodeId },
    { nodeId: b.midA.nodeId },
    { nodeId: inserted.nodeId },
    { nodeId: b.leafA.nodeId },
    { nodeId: b.leafB.nodeId },
    { nodeId: b.canvas.nodeId },
  ];
  const afterInsert = buildScenePassGraph({
    doc: b.doc,
    plan: { items: itemsWithNew },
    mainCanvas: b.canvas,
    gameKind: '2d',
  });
  assert.equal(afterInsert.insertionIndex, 5);
  assert.equal(afterInsert.insertionIndex, referenceInsertionIndex(b.doc, itemsWithNew, b.canvas));
  assert.ok(scenePassWalkStats().builds >= 2, 'structural change invalidates the cached walk entry');

  b.midA.childNodes.pop();
  const afterDelete = buildScenePassGraph({
    doc: b.doc,
    plan: { items: b.items },
    mainCanvas: b.canvas,
    gameKind: '2d',
  });
  assert.equal(afterDelete.insertionIndex, 4);
  assert.equal(afterDelete.insertionIndex, referenceInsertionIndex(b.doc, b.items, b.canvas));

  // Replacing the childNodes array with an equal-content copy still invalidates identity.
  const oldKids = b.midA.childNodes;
  b.midA.childNodes = oldKids.slice();
  const afterReplaceArray = buildScenePassGraph({
    doc: b.doc,
    plan: { items: b.items },
    mainCanvas: b.canvas,
    gameKind: '2d',
  });
  assert.equal(afterReplaceArray.insertionIndex, 4);
  assert.equal(afterReplaceArray.insertionIndex, referenceInsertionIndex(b.doc, b.items, b.canvas));
});

test('rank cache matches walkRank visit order and handles non-node / missing children safely', () => {
  const { root } = makeTree();
  const order = [];
  walkRank(root, (node) => order.push(node.nodeId));
  const fromCache = scenePassWalkOrder(root).map((node) => node.nodeId);
  assert.deepEqual(fromCache, order);
  assert.deepEqual(fromCache, [1, 2, 3, 4, 5, 6]);

  // Node whose childNodes becomes null mid-life: matches() must not treat it as unchanged.
  const changed = makeNode(10, [makeNode(11)]);
  const docA = { documentElement: changed, body: null };
  const canvas = makeNode(12);
  const items = [{ nodeId: 11 }, { nodeId: 12 }];
  const before = buildScenePassGraph({ doc: docA, plan: { items }, mainCanvas: canvas, gameKind: '2d' });
  assert.equal(before.insertionIndex, 0, 'canvas is not in the doc tree so no rank prefix is claimed');

  changed.childNodes = null;
  const after = buildScenePassGraph({ doc: docA, plan: { items }, mainCanvas: canvas, gameKind: '2d' });
  assert.equal(after.insertionIndex, 0);
  assert.equal(after.insertionIndex, referenceInsertionIndex(docA, items, canvas));
});

test('gameKind none and canvas-less inputs remain unchanged with no rank side effects', () => {
  const { doc, items, canvas } = sampleDoc();
  resetScenePassWalkStats();
  const none = buildScenePassGraph({ doc, plan: { items }, mainCanvas: canvas, gameKind: 'none' });
  assert.equal(none.passKind, 'none');
  assert.equal(none.insertionIndex, 0);
  assert.equal(scenePassWalkStats().builds, 0, 'no walk entry is built when gameKind is none');
  assert.deepEqual(none.passes, [
    { kind: 'game', label: 'GameDrain', start: 0, end: 0 },
    { kind: 'dom', label: 'overlay', start: 0, end: items.length },
  ]);

  const noCanvas = buildScenePassGraph({ doc, plan: { items }, mainCanvas: null, gameKind: '2d' });
  assert.equal(noCanvas.insertionIndex, 0);
  assert.equal(scenePassWalkStats().builds, 0);

  const emptyDoc = buildScenePassGraph({ doc: null, plan: { items }, mainCanvas: canvas, gameKind: '2d' });
  assert.equal(emptyDoc.insertionIndex, 0);
  assert.equal(emptyDoc.insertionIndex, referenceInsertionIndex(null, items, canvas));
});
