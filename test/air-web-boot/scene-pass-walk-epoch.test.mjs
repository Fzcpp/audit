import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildScenePassGraph,
  resetScenePassWalkStats,
  scenePassWalkOrder,
  scenePassWalkStats,
  walkRank,
} from '../../src/air-web-boot/scene-pass-graph.mjs';
import { VElement, VNode } from '../../src/air-vnode/nodes.mjs';
import { createDocument } from '../../src/air-vnode/document.mjs';

function naivePreorder(root) {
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

function naiveInsertionIndex(doc, items, mainCanvas) {
  const rootIds = new Set();
  for (const node of [doc && doc.documentElement, doc && doc.body]) {
    if (node && Number.isInteger(node.nodeId) && node.nodeId >= 0) rootIds.add(node.nodeId);
  }
  const ranks = new Map();
  const pre = doc && doc.documentElement ? naivePreorder(doc.documentElement) : [];
  for (let i = 0; i < pre.length; i += 1) {
    const id = pre[i].nodeId;
    if (Number.isInteger(id) && id >= 0 && !ranks.has(id)) ranks.set(id, ranks.size);
  }
  const canvasId = mainCanvas ? mainCanvas.nodeId : -1;
  const canvasRank = canvasId >= 0 ? ranks.get(canvasId) : undefined;
  const ancestorIds = new Set();
  let cur = mainCanvas ? mainCanvas.parentNode : null;
  while (cur) {
    if (Number.isInteger(cur.nodeId) && cur.nodeId >= 0) ancestorIds.add(cur.nodeId);
    cur = cur.parentNode;
  }
  let count = 0;
  while (count < items.length) {
    const item = items[count];
    if (!item || typeof item !== 'object') break;
    if (item.pseudo !== undefined && item.pseudo !== null && item.pseudo !== '::before') break;
    if (!Number.isInteger(item.nodeId)) break;
    if (rootIds.has(item.nodeId) || ancestorIds.has(item.nodeId)) {
      count += 1;
      continue;
    }
    const r = ranks.get(item.nodeId);
    if (r === undefined || canvasRank === undefined || r >= canvasRank) break;
    count += 1;
  }
  return count;
}

function checkMatchesReference(doc, root, mainCanvas, items, label) {
  const expected = naivePreorder(root);
  const order = scenePassWalkOrder(root);
  assert.equal(order.length, expected.length, `${label}: order length`);
  for (let i = 0; i < expected.length; i += 1) {
    assert.equal(order[i], expected[i], `${label}: order[${i}]`);
  }
  const walked = [];
  walkRank(root, (n) => walked.push(n));
  assert.deepEqual(walked, expected, `${label}: walkRank`);

  const plan = { items };
  const graph = buildScenePassGraph({ doc, plan, mainCanvas, gameKind: '2d' });
  const expectedInsert = naiveInsertionIndex(doc, items, mainCanvas);
  assert.equal(graph.insertionIndex, expectedInsert, `${label}: insertionIndex`);
  assert.equal(graph.total, items.length);
  assert.equal(graph.passKind, '2d');
  for (const p of graph.passes) {
    assert.ok(Number.isInteger(p.start) && Number.isInteger(p.end));
  }
  return graph;
}

test('real VNode preorder and insertionIndex stay exact after every DOM mutation family', () => {
  const doc = createDocument();
  const root = doc.documentElement;
  const body = doc.body;
  const before = doc.createElement('div');
  before.id = 'before';
  before.textContent = 'before';
  const canvas = doc.createElement('canvas');
  canvas.id = 'gl';
  const after = doc.createElement('section');
  after.innerHTML = '<span id="s1">a</span><span id="s2">b</span>';
  body.appendChild(before);
  body.appendChild(canvas);
  body.appendChild(after);

  const itemsFor = () => naivePreorder(root).map((n) => ({ nodeId: n.nodeId }));
  checkMatchesReference(doc, root, canvas, itemsFor(), 'initial');
  resetScenePassWalkStats();

  // Warm cache: repeated calls hit in O(1) without rebuilding.
  for (let i = 0; i < 5; i += 1) checkMatchesReference(doc, root, canvas, itemsFor(), `warm-${i}`);
  const warmStats = scenePassWalkStats();
  assert.equal(warmStats.builds, 0, 'unchanged real VNode tree rebuilds zero times after stats reset');
  assert.equal(warmStats.hits, 5 * 3);

  // appendChild
  const appended = doc.createElement('div');
  appended.appendChild(doc.createElement('b'));
  before.appendChild(appended);
  checkMatchesReference(doc, root, canvas, itemsFor(), 'appendChild');

  // insertBefore (including moving an existing node within the parent)
  const inserted = doc.createElement('i');
  body.insertBefore(inserted, canvas);
  body.insertBefore(after, before);
  checkMatchesReference(doc, root, canvas, itemsFor(), 'insertBefore+reorder');

  // removeChild
  body.removeChild(inserted);
  checkMatchesReference(doc, root, canvas, itemsFor(), 'removeChild');

  // replaceChild
  const replacement = doc.createElement('article');
  replacement.innerHTML = '<h1>title</h1><p>para</p>';
  body.replaceChild(replacement, before);
  checkMatchesReference(doc, root, canvas, itemsFor(), 'replaceChild');

  // replaceChildren
  const rc1 = doc.createElement('em');
  const rc2 = doc.createElement('strong');
  body.replaceChildren(rc1, rc2, canvas);
  checkMatchesReference(doc, root, canvas, itemsFor(), 'replaceChildren');

  // innerHTML
  body.innerHTML = '<div class="a"><p>x</p></div><canvas id="gl2"></canvas><div class="b"><span>y</span></div>';
  checkMatchesReference(doc, root, canvas, itemsFor(), 'innerHTML');

  // textContent: element -> text replace path
  const textHost = doc.createElement('div');
  textHost.innerHTML = '<span>a</span><span>b</span>';
  body.appendChild(textHost);
  checkMatchesReference(doc, root, canvas, itemsFor(), 'before textContent replace');
  textHost.textContent = 'plain text';
  checkMatchesReference(doc, root, canvas, itemsFor(), 'textContent element replace path');

  // textContent: single-text fast path (identity kept, topology unchanged) — the
  // per-frame HUD write hot path must keep the topology epoch stable so the walk
  // cache serves an O(1) hit instead of falling back to walkEntryMatches.
  const warmBefore = scenePassWalkStats().builds;
  const hitsBefore = scenePassWalkStats().hits;
  const textChildBefore = textHost.childNodes[0];
  const epochBeforeText = VNode._childListEpoch;
  textHost.textContent = 'updated text only';
  assert.equal(textHost.childNodes[0], textChildBefore, 'fast path keeps the VText node');
  assert.equal(VNode._childListEpoch, epochBeforeText, 'text-only write keeps the topology epoch');
  checkMatchesReference(doc, root, canvas, itemsFor(), 'textContent single-text fast path');
  assert.equal(scenePassWalkStats().builds, warmBefore, 'topology-preserving text write must not rebuild the walk');
  assert.ok(scenePassWalkStats().hits > hitsBefore, 'topology-preserving text write serves O(1) epoch hits');

  // textContent clearing to empty
  textHost.textContent = '';
  checkMatchesReference(doc, root, canvas, itemsFor(), 'textContent clear');

  // Moving a node across parents (detaches from old parent, adopts to new)
  const deepTarget = body.querySelector('.b') || body;
  const moved = root.querySelector('p') || after;
  deepTarget.appendChild(moved);
  checkMatchesReference(doc, root, canvas, itemsFor(), 'cross-parent move');

  // Cross-document adopt via appendChild from another VirtualDocument
  const doc2 = createDocument();
  const foreign = doc2.createElement('aside');
  foreign.innerHTML = '<u>foreign</u>';
  body.appendChild(foreign);
  checkMatchesReference(doc, root, canvas, itemsFor(), 'cross-document move');
  doc.body.appendChild(foreign); // re-append no-op move

  // Nested deep subtree edits far from root
  let deepParent = root;
  for (let i = 0; i < 12; i += 1) {
    const el = doc.createElement('div');
    deepParent.appendChild(el);
    deepParent = el;
  }
  checkMatchesReference(doc, root, canvas, itemsFor(), 'deep chain built');
  deepParent.appendChild(doc.createElement('small'));
  checkMatchesReference(doc, root, canvas, itemsFor(), 'deep leaf append');
  deepParent.textContent = 'deep leaf text';
  checkMatchesReference(doc, root, canvas, itemsFor(), 'deep leaf textContent');

  // Document.textContent bypasses nodes.mjs linkChild — Document roots stay on full fallback.
  const docRoot = doc.documentElement || root;
  const beforeDocTc = scenePassWalkOrder(docRoot).length;
  assert.ok(beforeDocTc > 0);
  doc.textContent = 'doc level text';
  assert.deepEqual(scenePassWalkOrder(doc).slice(), naivePreorder(doc));
  doc.body; // re-access safe
});

test('instanceof VNode brand and plain JS mock fallback (same-length child order swap)', () => {
  const real = new VElement('div');
  assert.ok(real instanceof VNode);
  assert.equal(typeof VNode._childListEpoch, 'number');
  assert.equal(Object.prototype.propertyIsEnumerable.call(VNode, '_childListEpoch'), false);

  // Plain JS mock tree: topology swap with identical child count and array length.
  const c1 = { nodeId: 11, childNodes: [] };
  const c2 = { nodeId: 12, childNodes: [] };
  const c3 = { nodeId: 13, childNodes: [] };
  const mockBody = { nodeId: 10, childNodes: [c1, c2] };
  const mockCanvas = { nodeId: 20, childNodes: [] };
  const mockRoot = { nodeId: 1, childNodes: [mockBody, mockCanvas] };
  const doc = { documentElement: mockRoot, body: mockBody };

  resetScenePassWalkStats();
  const first = buildScenePassGraph({
    doc,
    plan: { items: [{ nodeId: 1 }, { nodeId: 10 }, { nodeId: 11 }, { nodeId: 12 }, { nodeId: 20 }] },
    mainCanvas: mockCanvas,
    gameKind: '3d',
  });
  assert.equal(first.insertionIndex, 4);
  assert.equal(scenePassWalkStats().builds, 1);

  // Same length, swapped child order in place: walkEntryMatches must catch it.
  mockBody.childNodes[0] = c2;
  mockBody.childNodes[1] = c1;
  checkMatchesReference(doc, mockRoot, mockCanvas, [
    { nodeId: 1 }, { nodeId: 10 }, { nodeId: 12 }, { nodeId: 11 }, { nodeId: 20 },
  ], 'plain mock same-length swap');
  assert.equal(scenePassWalkStats().builds, 2, 'plain mock never trusts epoch');

  // Spoofing a _childListEpoch property on a plain mock must not enable epoch path.
  mockRoot._childListEpoch = VNode._childListEpoch;
  mockBody.childNodes.reverse();
  checkMatchesReference(doc, mockRoot, mockCanvas, [
    { nodeId: 1 }, { nodeId: 10 }, { nodeId: 11 }, { nodeId: 12 }, { nodeId: 20 },
  ], 'plain mock spoofed epoch field ignored');

  // BuildScenePassGraph returns fresh mutable rootIds and passes each call.
  const g1 = buildScenePassGraph({ doc, plan: { items: [] }, mainCanvas: null, gameKind: 'none' });
  const g2 = buildScenePassGraph({ doc, plan: { items: [] }, mainCanvas: null, gameKind: 'none' });
  assert.notEqual(g1.rootIds, g2.rootIds);
  assert.notEqual(g1.passes, g2.passes);
  g1.rootIds.add(999999);
  assert.equal(g2.rootIds.has(999999), false);
});

test('mutation teeth: bypassing methods on a real VNode is caught by guard or fallback, never stale', () => {
  const doc = createDocument();
  const root = doc.documentElement;
  const holder = doc.createElement('div');
  const a = doc.createElement('a');
  const b = doc.createElement('b');
  holder.appendChild(a);
  holder.appendChild(b);
  root.appendChild(holder);
  scenePassWalkOrder(root);

  // Direct array mutation on root.childNodes (push) changes root length -> guard catches.
  const extra = doc.createElement('p');
  root.childNodes.push(extra);
  assert.equal(scenePassWalkOrder(root).length, naivePreorder(root).length);

  // Document root (nodeType 9) stays on full fallback so even doc.childNodes.push is caught.
  const docKidsBefore = doc.childNodes.length;
  const orphan = doc.createElement('div');
  doc.childNodes.push(orphan);
  assert.equal(scenePassWalkOrder(doc).length, naivePreorder(doc).length);
  assert.equal(doc.childNodes.length, docKidsBefore + 1);
  doc.childNodes.pop();

  // Method-driven swap (remove+insert or replaceChild) bumps epoch -> order rebuilt.
  root.replaceChild(extra, root.childNodes[0]);
  assert.deepEqual(scenePassWalkOrder(root), naivePreorder(root));

  // Cross-document unrelated topology churn invalidates via the epoch, never stale.
  const other = createDocument();
  const prevEpoch = VNode._childListEpoch;
  other.body.appendChild(other.createElement('section'));
  assert.ok(VNode._childListEpoch > prevEpoch);
  assert.deepEqual(scenePassWalkOrder(root), naivePreorder(root));
});

test('topology epoch: 100 single-text textContent writes keep epoch, structural writes bump exactly once', () => {
  const doc = createDocument();
  const root = doc.documentElement;
  const host = doc.createElement('div');
  root.appendChild(host);
  const initial = doc.createElement('span');
  initial.textContent = 'seed';
  host.appendChild(initial);
  scenePassWalkOrder(root);
  resetScenePassWalkStats();

  // 100 single-text textContent rewrites: node identity kept, topology epoch unchanged.
  const textNode = initial.childNodes[0];
  const epochBefore = VNode._childListEpoch;
  for (let i = 0; i < 100; i += 1) {
    initial.textContent = `score:${i}`;
    assert.equal(initial.childNodes[0], textNode, `write ${i} keeps the VText node`);
  }
  assert.equal(VNode._childListEpoch, epochBefore, 'text-only writes do not bump the topology epoch');
  assert.deepEqual(scenePassWalkOrder(root), naivePreorder(root));
  assert.equal(scenePassWalkStats().builds, 0, '100 text-only writes rebuild the walk zero times');
  assert.equal(scenePassWalkStats().hits, 1, 'cached walk entry served via epoch check');

  // appendChild bumps the epoch exactly once (no duplicate bump from the dirty enqueue).
  const appended = doc.createElement('b');
  let e0 = VNode._childListEpoch;
  host.appendChild(appended);
  assert.equal(VNode._childListEpoch, e0 + 1, 'appendChild bumps epoch once');

  // removeChild bumps the epoch exactly once.
  e0 = VNode._childListEpoch;
  host.removeChild(appended);
  assert.equal(VNode._childListEpoch, e0 + 1, 'removeChild bumps epoch once');

  // innerHTML replacement bumps the epoch (unlink + link per replaced child).
  e0 = VNode._childListEpoch;
  host.innerHTML = '<p>a</p><p>b</p>';
  assert.ok(VNode._childListEpoch > e0, 'innerHTML replacement bumps epoch');

  // Element-replacing textContent (multiple children -> single text) bumps the epoch.
  e0 = VNode._childListEpoch;
  host.textContent = 'replaced';
  assert.ok(VNode._childListEpoch > e0, 'element-replacing textContent bumps epoch');

  // Clearing to empty unlinks the text child and bumps the epoch.
  e0 = VNode._childListEpoch;
  host.textContent = '';
  assert.equal(host.childNodes.length, 0);
  assert.ok(VNode._childListEpoch > e0, 'textContent clear bumps epoch');

  // Mixed textContent + structural sequence: preorder stays exact after every step.
  host.textContent = 'counter 0';
  assert.deepEqual(scenePassWalkOrder(root), naivePreorder(root));
  for (let i = 1; i <= 10; i += 1) {
    host.textContent = `counter ${i}`;
    assert.deepEqual(scenePassWalkOrder(root), naivePreorder(root), `mixed step ${i} text`);
    if (i % 2 === 0) {
      const extra = doc.createElement('i');
      host.appendChild(extra);
      assert.deepEqual(scenePassWalkOrder(root), naivePreorder(root), `mixed step ${i} append`);
    } else {
      const last = host.lastChild;
      if (last && last.nodeType === 1) host.removeChild(last);
      assert.deepEqual(scenePassWalkOrder(root), naivePreorder(root), `mixed step ${i} remove`);
    }
  }
});
