import test from 'node:test';
import assert from 'node:assert/strict';

import { parseTemplate, parseHtml } from '../../src/reconcile/skeleton.mjs';
import { planReconcile, coalesceWrites } from '../../src/reconcile/reconcile.mjs';
import { collectNodeRefs, collectElementRefs, treeStats } from '../../src/reconcile/snapshot.mjs';

const ITEM = '<li data-key="${id}" class="item"><span>${v}</span></li>';

function listTpl(key = 'adv-list') {
  return parseTemplate({
    key,
    html: '<ul class="list">${items}</ul>',
    fragments: { items: { itemTemplate: ITEM, key: 'id' } },
  });
}

function rowIds(tree) {
  return tree.children[0].children.map((n) => n.id);
}

function rowVals(tree) {
  return tree.children[0].children.map((n) => n.children[0].children[0].text);
}

test('adversarial: composite array keys are collision-free (a|b,c vs a,b|c keep distinct identities)', () => {
  const tpl = parseTemplate({
    key: 'adv-composite',
    html: '<div>${items}</div>',
    fragments: {
      items: {
        itemTemplate: '<span data-k="${x}|${y}">${x}-${y}</span>',
        key: ['x', 'y'],
      },
    },
  });
  const first = { x: 'a|b', y: 'c' };
  const second = { x: 'a', y: 'b|c' };
  const r0 = planReconcile(null, tpl, { items: [first, second] });
  assert.equal(r0.fullReplace, false);
  const [idFirst, idSecond] = r0.tree.children[0].children.map((n) => n.id);
  assert.notEqual(idFirst, idSecond);

  // Swapping the two items must move node identity with the data, not patch text in place.
  const r1 = planReconcile(r0.tree, tpl, { items: [second, first] });
  assert.equal(r1.fullReplace, false);
  const kids1 = r1.tree.children[0].children;
  assert.deepEqual(kids1.map((n) => n.children[0].text), ['a-b|c', 'a|b-c']);
  assert.deepEqual(kids1.map((n) => n.id), [idSecond, idFirst], 'identity follows the composite key, not the position');
  assert.equal(r1.counters.movedNodes, 1);
  assert.equal(r1.counters.createdNodes, 0);
  assert.equal(r1.counters.removedNodes, 0);
  assert.equal(r1.counters.textUpdates, 0, 'no in-place text patching across colliding keys');

  // Reconciling the swapped order again is a pure reuse.
  const r2 = planReconcile(r1.tree, tpl, { items: [second, first] });
  assert.deepEqual(r2.ops.map((op) => op.op), ['reuse']);
});

test('adversarial: duplicate-key dedup suffix cannot be forged by a literal key containing NUL', () => {
  const tpl = listTpl();
  const r0 = planReconcile(null, tpl, {
    items: [{ id: 'a', v: '1' }, { id: 'a', v: '2' }],
  });
  assert.equal(r0.fullReplace, false);
  const [firstDupId, secondDupId] = rowIds(r0.tree);

  // The literal id 'a<NUL>2' must not steal the second duplicate's node identity.
  const r1 = planReconcile(r0.tree, tpl, {
    items: [{ id: 'a\u00002', v: 'X' }, { id: 'a', v: 'Y' }],
  });
  assert.equal(r1.fullReplace, false);
  const [literalId, plainId] = rowIds(r1.tree);
  assert.notEqual(literalId, secondDupId, 'literal-NUL key must not reuse the deduped duplicate node');
  assert.equal(plainId, firstDupId, 'plain duplicate head keeps its identity');
  assert.deepEqual(rowVals(r1.tree), ['X', 'Y']);
  assert.equal(r1.counters.fragmentInserted, 1);
  assert.equal(r1.counters.fragmentRemoved, 1);
  assert.equal(r1.counters.createdNodes, 3, 'one li subtree (li+span+text) created');
  assert.equal(r1.counters.removedNodes, 3, 'one li subtree removed');
});

test('adversarial: duplicate keys keep stable occurrence pairing across updates and shrink', () => {
  const tpl = listTpl();
  const r0 = planReconcile(null, tpl, {
    items: [{ id: 'a', v: '1' }, { id: 'a', v: '2' }, { id: 'b', v: '3' }],
  });
  const ids0 = rowIds(r0.tree);

  const r1 = planReconcile(r0.tree, tpl, {
    items: [{ id: 'a', v: '1N' }, { id: 'a', v: '2N' }, { id: 'b', v: '3N' }],
  });
  assert.equal(r1.fullReplace, false);
  assert.deepEqual(rowIds(r1.tree), ids0, 'occurrence pairing is stable');
  assert.deepEqual(rowVals(r1.tree), ['1N', '2N', '3N']);
  assert.equal(r1.counters.createdNodes, 0);
  assert.equal(r1.counters.removedNodes, 0);

  // Shrinking duplicates keeps the first occurrence node.
  const r2 = planReconcile(r1.tree, tpl, { items: [{ id: 'a', v: 'only' }] });
  assert.equal(r2.tree.children[0].children[0].id, ids0[0]);
  assert.deepEqual(rowVals(r2.tree), ['only']);
  assert.equal(r2.counters.fragmentRemoved, 2);
  assert.equal(r2.counters.removedNodes, 6);
});

test('adversarial: shared or cyclic old-tree nodes fall back to fullReplace instead of emitting duplicate ids', () => {
  const tpl = listTpl();
  const r0 = planReconcile(null, tpl, { items: [{ id: 'a', v: '1' }, { id: 'b', v: '2' }] });
  const ul = r0.tree.children[0];
  const shared = ul.children[0];
  const forgedShared = {
    type: 'root',
    id: 'root',
    tag: '#root',
    children: [{ ...ul, children: [shared, shared] }],
  };
  const rs = planReconcile(forgedShared, tpl, { items: [{ id: 'a', v: '1N' }, { id: 'a', v: '2N' }] });
  assert.equal(rs.fullReplace, true, 'a shared old node object must not produce a tree with duplicate ids');
  assert.equal(rs.tree, null);

  // Cyclic old tree carrying matching shape metadata must not hang or overflow the stack.
  const cyclicUl = {
    type: 'element', id: 'ul1', tag: 'ul', attrs: {}, classes: ['list'], style: {}, children: [],
  };
  cyclicUl.children.push(cyclicUl);
  const forgedCyclic = {
    type: 'root',
    id: 'root',
    tag: '#root',
    children: [cyclicUl],
    shapeKey: tpl.componentShapeKey,
    tagShapeKey: tpl.tagShapeKey,
    templateKey: tpl.templateKey,
  };
  let rc;
  assert.doesNotThrow(() => {
    rc = planReconcile(forgedCyclic, tpl, { items: [] });
  });
  assert.equal(rc.fullReplace, true);
});

test('adversarial: empty old trees fall back deterministically and stay usable as fresh mounts', () => {
  const tpl = listTpl();
  const data = { items: [{ id: 'a', v: '1' }] };

  // Contract pin: a metadata-free empty old root is structurally incompatible with a
  // non-empty template (shape-mismatch:structural). Downstream bridges rely on this
  // sentinel to choose their keyed-adaptation path, so the behavior must stay stable.
  const fromArray = planReconcile([], tpl, data);
  assert.equal(fromArray.fullReplace, true);
  assert.equal(fromArray.reason, 'shape-mismatch:structural');
  assert.equal(fromArray.tree, null);

  const fromEmptyRoot = planReconcile({ type: 'root', id: 'root', tag: '#root', children: [] }, tpl, data);
  assert.equal(fromEmptyRoot.fullReplace, true);
  assert.equal(fromEmptyRoot.reason, 'shape-mismatch:structural');

  // The canonical fresh-mount entry (null old tree) still mounts and reconciles idempotently.
  const fresh = planReconcile(null, tpl, data);
  assert.equal(fresh.fullReplace, false);
  assert.deepEqual(rowVals(fresh.tree), ['1']);
  const again = planReconcile(fresh.tree, tpl, data);
  assert.deepEqual(again.ops.map((op) => op.op), ['reuse']);
});

test('adversarial: null options are treated as defaults instead of crashing', () => {
  const tpl = listTpl();
  const r = planReconcile(null, tpl, { items: [] }, null);
  assert.equal(r.fullReplace, false);

  const badTpl = parseTemplate('<div><script>x()</script></div>');
  const rejected = planReconcile(null, badTpl, {}, null);
  assert.equal(rejected.fullReplace, true);
  assert.equal(rejected.reason, 'ineligible-template:script-tag');

  let parsed;
  assert.doesNotThrow(() => {
    parsed = parseTemplate('<div>${v}</div>', null);
  });
  assert.equal(parsed.fastEligible, true);

  const tree = planReconcile(null, tpl, { items: [{ id: 'a', v: '1' }] }).tree;
  assert.equal(collectNodeRefs(tree, null).length, collectNodeRefs(tree).length);
});

test('adversarial: deeply nested templates and old trees degrade to fullReplace instead of stack overflow', () => {
  const depth = 2000;
  const deepHtml = '<div>'.repeat(depth) + '${v}' + '</div>'.repeat(depth);
  let tpl;
  assert.doesNotThrow(() => {
    tpl = parseTemplate(deepHtml);
  });
  let res;
  assert.doesNotThrow(() => {
    res = planReconcile(null, tpl, { v: 'a' });
  }, 'planReconcile must not overflow the stack on deep templates');
  assert.equal(res.fullReplace, true);
  assert.match(res.reason, /max-depth/);

  // A forged deep old tree with matching shape metadata is refused before diffing.
  const shallowTpl = parseTemplate({ key: 'adv-shallow', html: '<div><span>${v}</span></div>' });
  let node = { type: 'element', id: 'leaf', tag: 'span', attrs: {}, classes: [], style: {}, children: [] };
  for (let i = 0; i < 5000; i += 1) {
    node = { type: 'element', id: `d${i}`, tag: 'div', attrs: {}, classes: [], style: {}, children: [node] };
  }
  const forgedDeep = {
    type: 'root',
    id: 'root',
    tag: '#root',
    children: [node],
    shapeKey: shallowTpl.componentShapeKey,
    tagShapeKey: shallowTpl.tagShapeKey,
    templateKey: shallowTpl.templateKey,
  };
  let rDeep;
  assert.doesNotThrow(() => {
    rDeep = planReconcile(forgedDeep, shallowTpl, { v: 'a' });
  });
  assert.equal(rDeep.fullReplace, true);
  assert.match(rDeep.reason, /max-depth/);

  // parseHtml still materializes deep concrete trees (parser path is iterative-safe for shape/materialize).
  assert.doesNotThrow(() => parseHtml('<div>'.repeat(2000) + 'x' + '</div>'.repeat(2000)));
});

test('adversarial: __proto__ attribute and style names survive as own properties without polluting prototypes', () => {
  const tpl = parseTemplate({
    key: 'adv-proto',
    html: '<div __proto__="x" data-ok="1" style="__proto__: polluted; color: red"><span>${v}</span></div>',
  });
  const r0 = planReconcile(null, tpl, { v: 'a' });
  assert.equal(r0.fullReplace, false);
  const div = r0.tree.children[0];
  assert.equal(Object.prototype.hasOwnProperty.call(div.attrs, '__proto__'), true);
  assert.equal(div.attrs.__proto__, 'x');
  assert.equal(div.attrs['data-ok'], '1');
  assert.equal(Object.prototype.hasOwnProperty.call(div.style, '__proto__'), true);
  assert.equal(div.style.__proto__, 'polluted');
  assert.equal(div.style.color, 'red');
  assert.equal({}.x, undefined, 'Object.prototype untouched');
  assert.equal({}.polluted, undefined, 'Object.prototype untouched');
  assert.equal(Object.keys(Object.prototype).length, 0);

  // Reconciling unchanged data reuses cleanly (diff reads own __proto__ consistently).
  const r1 = planReconcile(r0.tree, tpl, { v: 'a' });
  assert.equal(r1.counters.attrUpdates + r1.counters.styleUpdates, 0);
  assert.deepEqual(r1.ops.map((op) => op.op), ['reuse']);
  assert.equal(r1.tree.children[0].attrs.__proto__, 'x');
});

test('adversarial: partial failure (bad fragment data) throws without mutating the old tree and leaves it reconcilable', () => {
  const tpl = listTpl();
  const r0 = planReconcile(null, tpl, { items: [{ id: 'a', v: '1' }] });
  const before = JSON.stringify(r0.tree);

  assert.throws(() => planReconcile(r0.tree, tpl, { items: 'not-an-array' }), TypeError);
  assert.throws(() => planReconcile(r0.tree, tpl, {}), /missing slot data/);
  assert.throws(() => planReconcile(r0.tree, tpl, { items: [{ id: 'a', v: '1' }, null] }), /missing slot data/);
  assert.equal(JSON.stringify(r0.tree), before, 'old tree snapshot untouched by failed reconciles');

  const recovered = planReconcile(r0.tree, tpl, { items: [{ id: 'a', v: '1' }] });
  assert.deepEqual(recovered.ops.map((op) => op.op), ['reuse'], 'old tree still fully reconcilable after failures');
});

test('adversarial: forged fragmentCounts metadata never corrupts the reconciled content', () => {
  const tpl = parseTemplate({
    key: 'adv-adjacent',
    html: '<div class="adj">${as}${bs}</div>',
    fragments: {
      as: { itemTemplate: ITEM, key: 'id' },
      bs: { itemTemplate: ITEM, key: 'id' },
    },
  });
  const data0 = {
    as: [{ id: 'k1', v: 'A1' }, { id: 'k2', v: 'A2' }],
    bs: [{ id: 'k1', v: 'B1' }, { id: 'k2', v: 'B2' }],
  };
  const data1 = {
    as: [{ id: 'k2', v: 'A2x' }],
    bs: [{ id: 'k3', v: 'B3' }, { id: 'k1', v: 'B1' }],
  };
  const r0 = planReconcile(null, tpl, data0);
  const clean = planReconcile(r0.tree, tpl, data1);
  const cleanVals = clean.tree.children[0].children.map((n) => n.children[0].children[0].text);
  assert.deepEqual(cleanVals, ['A2x', 'B3', 'B1']);

  const parentId = r0.tree.children[0].id;
  const corruptions = [
    [-1, 2],
    [999, 999],
    [1.5, 2.5],
    [1],
    [0, 4],
    [4, 0],
    'x',
    null,
  ];
  for (const fc of corruptions) {
    const forged = { ...r0.tree, fragmentCounts: { [parentId]: fc } };
    const got = planReconcile(forged, tpl, data1);
    assert.equal(got.fullReplace, false, `counts=${JSON.stringify(fc)} must not force a wrong fallback shape`);
    const gotVals = got.tree.children[0].children.map((n) => n.children[0].children[0].text);
    assert.deepEqual(gotVals, cleanVals, `counts=${JSON.stringify(fc)} content must match the clean-metadata result`);
  }
});

test('adversarial: large reversed keyed list keeps identity with minimal moves and correct order', () => {
  const tpl = listTpl();
  const items = Array.from({ length: 1000 }, (_, i) => ({ id: `k${i}`, v: `v${i}` }));
  const r0 = planReconcile(null, tpl, { items });
  const reversed = [...items].reverse();
  const r1 = planReconcile(r0.tree, tpl, { items: reversed });
  assert.equal(r1.fullReplace, false);
  assert.equal(r1.counters.createdNodes, 0);
  assert.equal(r1.counters.removedNodes, 0);
  assert.equal(r1.counters.movedNodes, 999, 'reverse of 1000 keeps exactly one row in place (LIS)');
  assert.deepEqual(
    r1.tree.children[0].children.map((n) => n.attrs['data-key']),
    reversed.map((it) => it.id),
  );
  const oldIdByKey = new Map(r0.tree.children[0].children.map((n) => [n.attrs['data-key'], n.id]));
  for (const row of r1.tree.children[0].children) {
    assert.equal(row.id, oldIdByKey.get(row.attrs['data-key']));
  }
  assert.equal(new Set(r1.tree.children[0].children.map((n) => n.id)).size, 1000, 'all ids unique');
});

test('adversarial: coalesceWrites edge inputs (empty queue, barriers only, malformed entries)', () => {
  const empty = coalesceWrites([]);
  assert.equal(empty.batches.length, 0);
  assert.deepEqual(empty.stats, {
    inputCount: 0, writeCount: 0, retainedWrites: 0, droppedWrites: 0, barrierCount: 0, batchCount: 0,
  });

  const barriersOnly = coalesceWrites([
    { type: 'barrier', reason: 'a' },
    { type: 'barrier', reason: 'b' },
  ]);
  assert.equal(barriersOnly.batches.length, 0);
  assert.equal(barriersOnly.barriers.length, 2);
  assert.deepEqual(barriersOnly.barriers.map((b) => b.afterBatch), [0, 0]);

  assert.throws(() => coalesceWrites([null]), TypeError);
  assert.throws(() => coalesceWrites(['x']), TypeError);
  assert.throws(() => coalesceWrites('nope'), TypeError);
  assert.throws(() => coalesceWrites(null), TypeError);
});

test('adversarial: snapshot helpers stay consistent on reconciled trees (stats vs refs)', () => {
  const tpl = listTpl();
  const r0 = planReconcile(null, tpl, { items: [{ id: 'a', v: '1' }, { id: 'b', v: '2' }] });
  const refs = collectNodeRefs(r0.tree);
  const elements = collectElementRefs(r0.tree);
  const stats = treeStats(r0.tree);
  assert.equal(stats.nodes, refs.length);
  assert.equal(stats.elements, elements.length);
  assert.equal(stats.texts, refs.length - elements.length);
  assert.equal(new Set(refs.map((n) => n.id)).size, refs.length, 'planner ids are unique within a tree');
});
