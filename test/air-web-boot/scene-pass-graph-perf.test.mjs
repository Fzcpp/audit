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

// Reference recursive DFS matching the original walkRank preorder.
function baselineOrder(root) {
  const out = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    out.push(node);
    const kids = Array.isArray(node.childNodes) ? node.childNodes : null;
    if (!kids) return;
    for (let i = 0; i < kids.length; i += 1) visit(kids[i]);
  };
  visit(root);
  return out;
}

test('walkRank visit order is identical to recursive DFS baseline across repeated calls', () => {
  const { root } = makeTree();
  const expected = baselineOrder(root);
  assert.deepEqual(expected.map((n) => n.nodeId), [1, 2, 3, 4, 5, 6]);

  for (let call = 0; call < 3; call += 1) {
    const seen = [];
    walkRank(root, (node) => seen.push(node));
    assert.equal(seen.length, expected.length);
    for (let i = 0; i < expected.length; i += 1) {
      assert.equal(seen[i], expected[i]);
    }
    const order = scenePassWalkOrder(root);
    assert.equal(order.length, expected.length);
    for (let i = 0; i < expected.length; i += 1) {
      assert.equal(order[i], expected[i]);
    }
  }
});

test('structure change updates traversal immediately after child insert and delete', () => {
  const { root, midA, midB } = makeTree();
  const inserted = makeNode(7);
  const inserted2 = makeNode(8);
  midA.childNodes.splice(1, 0, inserted);

  const afterInsert = [];
  walkRank(root, (node) => afterInsert.push(node.nodeId));
  assert.deepEqual(afterInsert, [1, 2, 3, 7, 4, 5, 6]);
  assert.deepEqual(baselineOrder(root).map((n) => n.nodeId), afterInsert);

  midA.childNodes.splice(0, 2);
  midB.childNodes.push(inserted2);
  const afterDelete = [];
  walkRank(root, (node) => afterDelete.push(node.nodeId));
  assert.deepEqual(afterDelete, [1, 2, 4, 5, 6, 8]);
  assert.deepEqual(baselineOrder(root).map((n) => n.nodeId), afterDelete);
});

test('unchanged tree reuses cached flat order without rebuilding (cache hits)', () => {
  const { root } = makeTree();
  resetScenePassWalkStats();
  walkRank(root, () => {});
  const first = scenePassWalkStats();
  assert.equal(first.builds, 1);
  assert.equal(first.hits, 0);

  for (let i = 0; i < 5; i += 1) walkRank(root, () => {});
  const warm = scenePassWalkStats();
  assert.equal(warm.builds, 1);
  assert.equal(warm.hits, 5);

  // Replacing a child array with an equal-content copy invalidates the identity check.
  const { root: other } = makeTree();
  const before = scenePassWalkStats();
  walkRank(other, () => {});
  const after = scenePassWalkStats();
  assert.equal(after.builds, before.builds + 1);
});

test('buildScenePassGraph insertion index stays deterministic across repeated calls', () => {
  const { root, midA, midB, leafA, canvas } = makeTree();
  const doc = { documentElement: root, body: midB };
  const items = [
    { nodeId: leafA.nodeId },
    { nodeId: 5 },
    { nodeId: canvas.nodeId },
    { nodeId: 999 },
  ];
  const first = buildScenePassGraph({ doc, plan: { items }, mainCanvas: canvas, gameKind: '3d' });
  const second = buildScenePassGraph({ doc, plan: { items }, mainCanvas: canvas, gameKind: '3d' });
  assert.equal(first.insertionIndex, second.insertionIndex);
  assert.equal(first.insertionIndex, 2);
  assert.deepEqual(first.passes, second.passes);
});
