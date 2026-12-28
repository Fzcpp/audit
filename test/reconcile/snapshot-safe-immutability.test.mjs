import test from 'node:test';
import assert from 'node:assert/strict';

import { parseHtml, parseTemplate } from '../../src/reconcile/skeleton.mjs';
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

const SAMPLE = '<div class="a b" data-x="1" style="color:red;--v:2"><span class="c">hi</span><br><p>bye</p></div>';

function deepMutate(root) {
  const div = root.children[0];
  div.attrs['data-x'] = '999';
  div.attrs.injected = 'x';
  div.classes.push('evil');
  div.classes[0] = 'mutated';
  div.style.color = 'blue';
  div.style.injected = 'y';
  div.children[0].children[0].text = 'MUTATED';
  div.children.push({ type: 'text', id: 'injected', text: 'injected', key: null });
  div.children.splice(1, 1);
  root.children.push(parseHtml('<section>new</section>').children[0]);
}

test('snapshot-safe: treeStats capture is frozen and unaffected by later source mutation', () => {
  const root = parseHtml(SAMPLE);
  const stats = treeStats(root);
  assert.deepEqual(stats, { nodes: 6, elements: 4, texts: 2, depth: 3, maxChildren: 3 });
  assert.equal(Object.isFrozen(stats), true);

  deepMutate(root);
  assert.deepEqual(stats, { nodes: 6, elements: 4, texts: 2, depth: 3, maxChildren: 3 }, 'captured stats must not drift');
  assert.throws(() => { stats.nodes = 999; }, TypeError);
  assert.equal(stats.nodes, 6);
  assert.equal(countNodes(root), treeStats(root).nodes, 'a fresh capture observes the mutation');
  assert.notEqual(countNodes(root), stats.nodes);
});

test('snapshot-safe: treeFingerprint capture is a stable string unaffected by later mutation', () => {
  const root = parseHtml(SAMPLE);
  const fp = treeFingerprint(root);
  assert.match(fp, /^fp_[0-9a-f]{32}$/);
  const stats = treeStats(root);

  deepMutate(root);
  assert.equal(typeof fp, 'string');
  assert.equal(fp.length, 35);
  assert.notEqual(treeFingerprint(root), fp, 'fresh fingerprint reflects the mutation');
  assert.deepEqual(stats, { nodes: 6, elements: 4, texts: 2, depth: 3, maxChildren: 3 });
});

test('snapshot-safe: captured fingerprint survives subsequent reconciles of the same tree', () => {
  const tpl = parseTemplate({ key: 'snap-safe', html: '<div class="box" data-v="${v}"><span class="v">${value}</span></div>' });
  const r0 = planReconcile(null, tpl, { v: '1', value: 'a' });
  const r1 = planReconcile(r0.tree, tpl, { v: '2', value: 'b' });
  const fp0 = treeFingerprint(r0.tree);
  const stats0 = treeStats(r0.tree);
  const r2 = planReconcile(r1.tree, tpl, { v: '3', value: 'c' });

  assert.notEqual(treeFingerprint(r1.tree), fp0);
  assert.notEqual(treeFingerprint(r2.tree), fp0);
  assert.equal(treeFingerprint(r0.tree), fp0, 'r0 fingerprint is unchanged by later reconciles');
  assert.deepEqual(treeStats(r0.tree), stats0);
  assert.equal(Object.isFrozen(stats0), true);
});

test('snapshot-safe: fingerprint and stats are deterministic pure reads (source never written)', () => {
  const root = parseHtml(SAMPLE);
  const before = JSON.stringify(root);
  assert.equal(treeFingerprint(root), treeFingerprint(root));
  assert.deepEqual(treeStats(root), treeStats(root));
  assert.equal(JSON.stringify(root), before, 'snapshot helpers must not mutate the source tree');
});

test('snapshot-safe: empty and missing trees yield stable zero shapes and the empty fingerprint', () => {
  const expected = { nodes: 0, elements: 0, texts: 0, depth: 0, maxChildren: 0 };
  for (const empty of [parseHtml(''), null, undefined, {}, { children: [] }]) {
    assert.deepEqual(treeStats(empty), expected);
    assert.equal(Object.isFrozen(treeStats(empty)), true);
    assert.equal(countNodes(empty), 0);
    assert.equal(treeDepth(empty), 0);
    assert.deepEqual(collectNodeRefs(empty), []);
    assert.deepEqual(collectElementRefs(empty), []);
    assert.equal(indexNodesById(empty).size, 0);
    assert.equal(findNodeById(empty, 'root'), null);
  }
  const emptyFp = treeFingerprint(parseHtml(''));
  assert.equal(treeFingerprint(null), emptyFp);
  assert.equal(treeFingerprint({ children: [] }), emptyFp);
  assert.match(emptyFp, /^fp_[0-9a-f]{32}$/);
});

test('snapshot-safe: deterministic field shapes for stats, refs, index and fingerprint', () => {
  const root = parseHtml(SAMPLE);
  const stats = treeStats(root);
  assert.deepEqual(Object.keys(stats).sort(), ['depth', 'elements', 'maxChildren', 'nodes', 'texts']);
  for (const [k, v] of Object.entries(stats)) assert.equal(typeof v, 'number', k);

  const refs = collectNodeRefs(root);
  assert.ok(Array.isArray(refs));
  assert.equal(refs.length, 6);
  assert.deepEqual(
    refs.map((n) => (n.type === 'text' ? '#text' : n.tag)),
    ['div', 'span', '#text', 'br', 'p', '#text'],
  );

  const byId = indexNodesById(root);
  assert.ok(byId instanceof Map);
  assert.equal(byId.size, 6);
  for (const node of refs) assert.equal(byId.get(node.id), node);

  assert.match(treeFingerprint(root), /^fp_[0-9a-f]{32}$/);
});

test('snapshot-safe: captured collectNodeRefs array is a caller-owned snapshot', () => {
  const root = parseHtml(SAMPLE);
  const refs = collectNodeRefs(root);
  assert.equal(refs.length, 6);
  assert.equal(refs[0], root.children[0], 'refs remain the live node objects (documented contract)');

  deepMutate(root);
  assert.equal(refs.length, 6, 'the returned array does not grow/shrink with later source edits');
  assert.equal(refs[0].attrs['data-x'], '999', 'node objects themselves are shared by contract');

  const fresh = collectNodeRefs(root);
  assert.notEqual(fresh.length, refs.length);
  assert.deepEqual(collectNodeRefs(parseHtml(SAMPLE)).map((n) => n.type), refs.map((n) => n.type));
});

test('snapshot-safe: cyclic trees terminate (no stack overflow, no hang) with bounded results', () => {
  const el = { type: 'element', id: 'cyc', tag: 'div', attrs: {}, classes: [], style: {}, children: [] };
  el.children.push(el);
  const root = { type: 'root', id: 'root', children: [el] };

  let refs;
  assert.doesNotThrow(() => { refs = collectNodeRefs(root); });
  assert.ok(refs.length > 0 && refs.length <= 10001, `bounded refs, got ${refs.length}`);

  let stats;
  assert.doesNotThrow(() => { stats = treeStats(root); });
  assert.equal(Object.isFrozen(stats), true);
  assert.equal(stats.nodes, stats.elements, 'cycle contributes elements only');

  let fp;
  assert.doesNotThrow(() => { fp = treeFingerprint(root); });
  assert.match(fp, /^fp_[0-9a-f]{32}$/);
  assert.equal(treeFingerprint(root), fp, 'cyclic fingerprint is deterministic');
});

test('snapshot-safe: deeply nested trees (20000) terminate iteratively without RangeError', () => {
  const root = { type: 'root', id: 'root', children: [] };
  let cur = root;
  for (let i = 0; i < 20000; i += 1) {
    const n = { type: 'element', id: `d${i}`, tag: 'div', attrs: {}, classes: [], style: {}, children: [] };
    cur.children.push(n);
    cur = n;
  }
  let refs;
  assert.doesNotThrow(() => { refs = collectNodeRefs(root); });
  assert.equal(refs.length, 10000, 'depth cap bounds collection at MAX_SNAPSHOT_DEPTH');
  assert.equal(refs[refs.length - 1].id, 'd9999');

  const stats = treeStats(root);
  assert.deepEqual({ ...stats }, { nodes: 10000, elements: 10000, texts: 0, depth: 10000, maxChildren: 1 });

  assert.doesNotThrow(() => treeFingerprint(root));
  assert.equal(findNodeById(root, 'd9999').id, 'd9999');
  assert.equal(findNodeById(root, 'd15000'), null, 'nodes past the cap are not reachable');
});

test('snapshot-safe: shared (aliased) subtrees are bounded and deterministic', () => {
  const shared = parseHtml('<span class="s">x</span>').children[0];
  const root = {
    type: 'root',
    id: 'root',
    children: [
      { type: 'element', id: 'a', tag: 'div', attrs: {}, classes: [], style: {}, children: [shared] },
      { type: 'element', id: 'b', tag: 'div', attrs: {}, classes: [], style: {}, children: [shared] },
    ],
  };
  const refs = collectNodeRefs(root);
  assert.equal(refs.filter((n) => n === shared).length, 2, 'each reachability path is visited once');
  const fp = treeFingerprint(root);
  assert.equal(treeFingerprint(root), fp);
  assert.equal(treeStats(root).nodes, 6);
});

test('snapshot-safe: maxDepth options bound traversal consistently across helpers', () => {
  const root = parseHtml(SAMPLE);
  assert.deepEqual(
    collectNodeRefs(root, { maxDepth: 2 }).map((n) => (n.type === 'text' ? '#text' : n.tag)),
    ['div', 'span', 'br', 'p'],
  );
  assert.equal(collectNodeRefs(root, { maxDepth: 0 }).length, 0);
  assert.equal(collectNodeRefs(root, { maxDepth: 1 }).length, 1);
  // Fingerprint accepts the same bound: truncated trees fingerprint stably.
  assert.match(treeFingerprint(root, { maxDepth: 2 }), /^fp_[0-9a-f]{32}$/);
  assert.equal(treeFingerprint(root, { maxDepth: 2 }), treeFingerprint(root, { maxDepth: 2 }));
});

test('snapshot-safe: indexNodesById map is a point-in-time capture', () => {
  const root = parseHtml(SAMPLE);
  const byId = indexNodesById(root);
  assert.equal(byId.size, 6);
  const spanId = collectElementRefs(root)[1].id;

  deepMutate(root);
  assert.equal(byId.size, 6, 'map size is fixed at capture time');
  assert.equal(byId.has('injected'), false);
  assert.equal(byId.get(spanId).tag, 'span');

  const fresh = indexNodesById(parseHtml(SAMPLE));
  assert.equal(fresh.size, byId.size);
  assert.deepEqual([...fresh.keys()].sort(), [...byId.keys()].sort());
});
