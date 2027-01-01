import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildScenePassGraph,
  collectRootNodeIds,
  INSTANCE_STRIDE_FLOATS,
  resetScenePassWalkStats,
  scenePassWalkOrder,
  scenePassWalkStats,
  sliceDrawPlanView,
  walkRank,
} from '../../src/air-web-boot/scene-pass-graph.mjs';

function refNodeId(node) {
  if (!node || typeof node !== 'object') return -1;
  if (Number.isInteger(node.nodeId) && node.nodeId >= 0) return node.nodeId;
  if (Number.isInteger(node.id) && node.id >= 0) return node.id;
  return -1;
}

// Recursive DFS preorder reference used to check the iterative cached walk.
function referenceOrder(root) {
  const out = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    out.push(node);
    const kids = Array.isArray(node.childNodes) ? node.childNodes : null;
    if (kids) for (let i = 0; i < kids.length; i += 1) visit(kids[i]);
  };
  visit(root);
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

function makeNestedTree() {
  const n9 = { nodeId: 9 };
  const n8 = { id: 8, childNodes: [n9] };
  const n7 = { nodeId: 7, childNodes: null };
  const n6 = { nodeId: 6, childNodes: [n7] };
  const n5 = { nodeId: 5, childNodes: [n6, n8] };
  const n4 = { nodeId: 4 };
  const n3 = { nodeId: 3, childNodes: [] };
  const n2 = { nodeId: 2, childNodes: [n3, n4] };
  const root = { nodeId: 1, childNodes: [n2, n5] };
  return { root, n2, n3, n4, n5, n6, n7, n8, n9 };
}

function linkParents(root) {
  for (const node of referenceOrder(root)) {
    const kids = Array.isArray(node.childNodes) ? node.childNodes : null;
    if (!kids) continue;
    for (let i = 0; i < kids.length; i += 1) {
      const kid = kids[i];
      if (kid && typeof kid === 'object') kid.parentNode = node;
    }
  }
}

test('walk order, visit order and rank map match recursive DFS reference on nested mixed-id trees', () => {
  const { root } = makeNestedTree();
  const expected = referenceOrder(root);
  assert.deepEqual(expected.map(refNodeId), [1, 2, 3, 4, 5, 6, 7, 8, 9]);

  resetScenePassWalkStats();
  for (let call = 0; call < 4; call += 1) {
    const order = scenePassWalkOrder(root);
    assert.equal(order.length, expected.length);
    for (let i = 0; i < expected.length; i += 1) assert.equal(order[i], expected[i], `scenePassWalkOrder[${i}]`);
    const seen = [];
    walkRank(root, (node) => seen.push(node));
    assert.equal(seen.length, expected.length);
    for (let i = 0; i < expected.length; i += 1) assert.equal(seen[i], expected[i], `walkRank[${i}]`);
  }
  const stats = scenePassWalkStats();
  assert.equal(stats.builds, 1);
  assert.equal(stats.hits, 7, 'scenePassWalkOrder + walkRank each revisit the cached entry');
  assert.equal(stats.nodeVisits, expected.length * 8);
});

test('root, ancestor, pseudo and rank filtering matches the reference for nested and guard trees', () => {
  const t = makeNestedTree();
  linkParents(t.root);
  const doc = { documentElement: t.root, body: t.n2 };
  const cases = [
    {
      doc,
      canvas: t.n8,
      items: [{ nodeId: 1 }, { nodeId: 5 }, { nodeId: 6 }, { nodeId: 8 }, { nodeId: 9 }],
    },
    {
      doc,
      canvas: t.n8,
      items: [{ nodeId: 2 }, { nodeId: 4 }, { nodeId: 6 }, { nodeId: 9 }],
    },
    {
      doc,
      canvas: t.n5,
      items: [
        { nodeId: 1 },
        { nodeId: 2 },
        { nodeId: 3 },
        { pseudo: '::before', nodeId: 4 },
        { pseudo: '::after', nodeId: 6 },
      ],
    },
    {
      doc,
      canvas: t.n5,
      items: [{ nodeId: 999 }, { nodeId: 6 }],
    },
    {
      doc,
      canvas: { nodeId: 42 },
      items: [{ nodeId: 1 }, { nodeId: 2 }, { nodeId: 3 }],
    },
    {
      doc,
      canvas: t.n8,
      items: [{ nodeId: 6 }, 'not-an-item', { nodeId: 9 }],
    },
    {
      doc: { documentElement: t.root, body: null },
      canvas: t.n6,
      items: [{ nodeId: 1 }, { nodeId: 3 }, { nodeId: 5 }, { nodeId: 6 }],
    },
  ];
  for (const entry of cases) {
    const graph = buildScenePassGraph({
      doc: entry.doc,
      plan: { items: entry.items },
      mainCanvas: entry.canvas,
      gameKind: '2d',
    });
    assert.equal(
      graph.insertionIndex,
      referenceInsertionIndex(entry.doc, entry.items, entry.canvas),
      `insertion mismatch for items ${JSON.stringify(entry.items)}`,
    );
    assert.equal(graph.total, entry.items.length);
    assert.equal(graph.passKind, '2d');
  }

  const duplicateA = { nodeId: 2 };
  const duplicateB = { nodeId: 2 };
  const dupRoot = { nodeId: 1, childNodes: [duplicateA, duplicateB] };
  const dupDoc = { documentElement: dupRoot, body: null };
  const dupItems = [{ nodeId: 1 }, { nodeId: 2 }];
  const dupGraph = buildScenePassGraph({
    doc: dupDoc,
    plan: { items: dupItems },
    mainCanvas: duplicateB,
    gameKind: '3d',
  });
  assert.equal(dupGraph.insertionIndex, referenceInsertionIndex(dupDoc, dupItems, duplicateB));
  assert.equal(dupGraph.insertionIndex, 1, 'first preorder occurrence wins the rank map');
});

test('walkEntryMatches reuses hits and invalidates on same-length child swaps, array replacement and nulling', () => {
  const t = makeNestedTree();
  resetScenePassWalkStats();
  walkRank(t.root, () => {});
  walkRank(t.root, () => {});
  let stats = scenePassWalkStats();
  assert.equal(stats.builds, 1);
  assert.equal(stats.hits, 1);

  const swapped = t.n5.childNodes;
  t.n5.childNodes = [swapped[1], swapped[0]];
  const afterSwap = [];
  walkRank(t.root, (node) => afterSwap.push(node));
  assert.deepEqual(afterSwap.map(refNodeId), referenceOrder(t.root).map(refNodeId));
  assert.deepEqual(afterSwap.map(refNodeId), [1, 2, 3, 4, 5, 8, 9, 6, 7]);
  stats = scenePassWalkStats();
  assert.equal(stats.builds, 2, 'same-length child order change invalidates the snapshot');

  walkRank(t.root, () => {});
  stats = scenePassWalkStats();
  assert.equal(stats.builds, 2);
  assert.equal(stats.hits, 2);

  t.n5.childNodes = t.n5.childNodes.slice();
  walkRank(t.root, () => {});
  stats = scenePassWalkStats();
  assert.equal(stats.builds, 3, 'equal-content child array copy still invalidates identity');

  t.n6.childNodes = null;
  const afterNull = [];
  walkRank(t.root, (node) => afterNull.push(node));
  assert.deepEqual(afterNull.map(refNodeId), referenceOrder(t.root).map(refNodeId));
  assert.equal(scenePassWalkStats().builds, 4);

  t.n6.childNodes = [t.n7];
  const restored = [];
  walkRank(t.root, (node) => restored.push(node));
  assert.deepEqual(restored.map(refNodeId), [1, 2, 3, 4, 5, 8, 9, 6, 7]);
  assert.deepEqual(restored.map(refNodeId), referenceOrder(t.root).map(refNodeId));
  assert.equal(scenePassWalkStats().builds, 5);
});

test('nested walkRank and buildScenePassGraph inside a visit callback keep cursors and caches isolated', () => {
  const treeA = makeNestedTree();
  const treeB = makeNestedTree();
  resetScenePassWalkStats();
  const outer = [];
  const nested = [];
  let nestedGraph = null;

  walkRank(treeA.root, (node) => {
    outer.push(node);
    if (outer.length === 2) {
      walkRank(treeB.root, (other) => nested.push(other));
      walkRank(treeA.root, () => {});
      nestedGraph = buildScenePassGraph({
        doc: { documentElement: treeB.root, body: treeB.n2 },
        plan: { items: [{ nodeId: 1 }, { nodeId: 2 }, { nodeId: 3 }, { nodeId: 4 }, { nodeId: 5 }] },
        mainCanvas: treeB.n5,
        gameKind: '2d',
      });
    }
  });

  const expectedA = referenceOrder(treeA.root);
  const expectedB = referenceOrder(treeB.root);
  assert.equal(outer.length, expectedA.length);
  for (let i = 0; i < expectedA.length; i += 1) assert.equal(outer[i], expectedA[i], `outer[${i}]`);
  assert.equal(nested.length, expectedB.length);
  for (let i = 0; i < expectedB.length; i += 1) assert.equal(nested[i], expectedB[i], `nested[${i}]`);
  assert.notEqual(outer[0], nested[0]);
  assert.equal(nestedGraph.insertionIndex, 4);
  assert.equal(nestedGraph.insertionIndex, referenceInsertionIndex(
    { documentElement: treeB.root, body: treeB.n2 },
    [{ nodeId: 1 }, { nodeId: 2 }, { nodeId: 3 }, { nodeId: 4 }, { nodeId: 5 }],
    treeB.n5,
  ));
  const after = scenePassWalkOrder(treeA.root);
  assert.equal(after.length, expectedA.length);
  for (let i = 0; i < expectedA.length; i += 1) assert.equal(after[i], expectedA[i]);
  const stats = scenePassWalkStats();
  assert.equal(stats.builds, 2, 'one build for each distinct root');
  assert.equal(stats.hits, 3);
});

test('structural mutation inside a visit callback does not corrupt the in-flight traversal', () => {
  const t = makeNestedTree();
  const before = referenceOrder(t.root);
  const visited = [];
  const nestedSeen = [];
  const fresh = { nodeId: 77 };
  let mutated = false;
  resetScenePassWalkStats();

  walkRank(t.root, (node) => {
    visited.push(node);
    if (!mutated && node === t.n6) {
      mutated = true;
      t.n2.childNodes.push(fresh);
      walkRank(t.root, (inner) => nestedSeen.push(inner));
    }
  });

  assert.equal(visited.length, before.length);
  for (let i = 0; i < before.length; i += 1) assert.equal(visited[i], before[i], `in-flight[${i}]`);
  const expectedAfterMutation = referenceOrder(t.root);
  assert.deepEqual(expectedAfterMutation.map(refNodeId), [1, 2, 3, 4, 77, 5, 6, 7, 8, 9]);
  assert.deepEqual(nestedSeen.map(refNodeId), expectedAfterMutation.map(refNodeId));

  const later = [];
  walkRank(t.root, (node) => later.push(node));
  assert.deepEqual(later.map(refNodeId), [1, 2, 3, 4, 77, 5, 6, 7, 8, 9]);
  assert.equal(scenePassWalkStats().builds, 2, 'in-flight walk keeps its captured order; nested rebuild is a fresh entry');
});

test('walkRank guards non-object roots and non-function visitors without touching stats', () => {
  resetScenePassWalkStats();
  assert.equal(walkRank(null, () => {}), undefined);
  assert.equal(walkRank(undefined, () => {}), undefined);
  assert.equal(walkRank({ nodeId: 1 }, 'not-a-function'), undefined);
  assert.equal(scenePassWalkStats().builds, 0);
  const frozenEmpty = scenePassWalkOrder(null);
  assert.equal(frozenEmpty.length, 0);
  assert.equal(Object.isFrozen(frozenEmpty), true);
  assert.equal(scenePassWalkOrder(42).length, 0);
  walkRank({ nodeId: 1, childNodes: [] }, () => {});
  assert.equal(scenePassWalkStats().builds, 1);
});

test('collectRootNodeIds returns a fresh set per call and honors nodeId/id fallback', () => {
  const doc = { documentElement: { id: 4 }, body: { nodeId: 7 } };
  const a = collectRootNodeIds(doc);
  const b = collectRootNodeIds(doc);
  assert.notEqual(a, b);
  assert.deepEqual([...a].sort((x, y) => x - y), [4, 7]);
  assert.deepEqual([...b].sort((x, y) => x - y), [4, 7]);
  assert.equal(collectRootNodeIds(null).size, 0);
  assert.equal(collectRootNodeIds(undefined).size, 0);
  assert.equal(collectRootNodeIds({}).size, 0);
  const mixed = collectRootNodeIds({ documentElement: { nodeId: -1 }, body: { nodeId: 5 } });
  assert.deepEqual([...mixed], [5]);
});

test('sliceDrawPlanView texturePages dedupes and sorts finite pages like the Set/spread reference', () => {
  const items = [
    { texOrAtlasPage: 5 },
    { texOrAtlasPage: 2 },
    { texOrAtlasPage: 0.9 },
    { texOrAtlasPage: -3 },
    { texOrAtlasPage: 2 },
    { texOrAtlasPage: 1.5 },
    { texOrAtlasPage: NaN },
    { texOrAtlasPage: Infinity },
    { texOrAtlasPage: '3' },
    {},
    { texOrAtlasPage: 1 },
  ];
  const plan = {
    items,
    instances: new Float32Array(items.length * INSTANCE_STRIDE_FLOATS),
    texturePages: [0, 1, 2, 3, 4, 5],
  };
  const { plan: sliced } = sliceDrawPlanView(plan, null, 1, 6);
  assert.equal(sliced.items.length, 5);
  assert.deepEqual(sliced.texturePages, [0, 1, 2]);

  const reference = (start, end) => {
    const pages = new Set();
    for (let i = start; i < end; i += 1) {
      const it = items[i];
      if (it && Number.isFinite(it.texOrAtlasPage)) pages.add(Math.max(0, Math.trunc(it.texOrAtlasPage)));
    }
    return [...pages].sort((x, y) => x - y);
  };
  for (const [start, end] of [[0, 1], [0, 6], [1, 6], [2, 5], [5, 11], [0, 11], [3, 3]]) {
    const { plan: view } = sliceDrawPlanView(plan, null, start, end);
    assert.deepEqual(view.texturePages, reference(start, end), `pages [${start},${end})`);
  }

  const withoutPages = { items, instances: plan.instances };
  const { plan: noPages } = sliceDrawPlanView(withoutPages, null, 1, 6);
  assert.equal('texturePages' in noPages, false);
  assert.equal(items[0].texOrAtlasPage, 5, 'source items are never mutated');
});
