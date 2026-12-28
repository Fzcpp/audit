import test from 'node:test';
import assert from 'node:assert/strict';

import { parseTemplate } from '../../src/reconcile/skeleton.mjs';
import { planReconcile, zeroCounters } from '../../src/reconcile/reconcile.mjs';

// Regression tests for the M1103 reconcile invariant hardening.
// Bug 1 (duplicate-key identity): when a fragment key extractor yields
// duplicate keys, resolveFragmentItems stores the occurrence-suffixed key
// (`k:a\0 2` form, with a raw NUL separator) on the created vnode. The old
// oldBaseKey rejected any key containing a raw NUL and fell back to the
// data-key/id attribute (or position), so on the next reconcile the 2nd+
// duplicate occurrence never matched its own node: it was removed and
// recreated (losing stable identity) on every update.
// Bug 2 (stack overflow): inspectOldTree / planTreeDepth were recursive,
// so a forged old tree or hand-built parsed template deeper than the call
// stack threw RangeError instead of degrading to the documented
// `{ fullReplace: true, reason: 'shape-mismatch:max-depth>1000' }`.

const ITEM = '<li data-key="${id}" class="item"><span>${v}</span></li>';

function listTpl(key = 'pool-list') {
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

test('pool: duplicate spec keys without data-key attr keep occurrence identity across updates', () => {
  const tpl = parseTemplate({
    key: 'pool-dup-nodata',
    html: '<ul class="list">${items}</ul>',
    fragments: { items: { itemTemplate: '<li class="item"><span>${v}</span></li>', key: 'id' } },
  });
  const r0 = planReconcile(null, tpl, {
    items: [{ id: 'a', v: '1' }, { id: 'a', v: '2' }, { id: 'b', v: '3' }],
  });
  assert.equal(r0.fullReplace, false);
  const ids0 = rowIds(r0.tree);

  // Same keys, patched values: every occurrence must reuse its own node.
  const r1 = planReconcile(r0.tree, tpl, {
    items: [{ id: 'a', v: '1N' }, { id: 'a', v: '2N' }, { id: 'b', v: '3N' }],
  });
  assert.equal(r1.fullReplace, false);
  assert.deepEqual(rowIds(r1.tree), ids0, 'occurrence identity is stable across updates');
  assert.deepEqual(rowVals(r1.tree), ['1N', '2N', '3N']);
  assert.equal(r1.counters.createdNodes, 0);
  assert.equal(r1.counters.removedNodes, 0);
  assert.equal(r1.counters.fragmentInserted, 0);
  assert.equal(r1.counters.fragmentRemoved, 0);
  assert.equal(r1.counters.textUpdates, 3);

  // Third reconcile with identical data is a pure reuse (no churn).
  const r2 = planReconcile(r1.tree, tpl, {
    items: [{ id: 'a', v: '1N' }, { id: 'a', v: '2N' }, { id: 'b', v: '3N' }],
  });
  assert.deepEqual(r2.ops.map((op) => op.op), ['reuse']);
  assert.deepEqual(rowIds(r2.tree), ids0);

  // Shrinking duplicates keeps the first occurrence node.
  const r3 = planReconcile(r1.tree, tpl, { items: [{ id: 'a', v: 'only' }] });
  assert.equal(r3.tree.children[0].children[0].id, ids0[0]);
  assert.deepEqual(rowVals(r3.tree), ['only']);
  assert.equal(r3.counters.fragmentRemoved, 2);
  assert.equal(r3.counters.removedNodes, 6);
});

test('pool: duplicate spec keys with a differing data-key template keep occurrence identity', () => {
  // Item root carries a data-key shaped differently from the spec key
  // (`row-${id}-${v}`), so the attr fallback in oldBaseKey must not win
  // over the stored (suffixed) vnode key.
  const tpl = parseTemplate({
    key: 'pool-dup-datakey',
    html: '<ul>${items}</ul>',
    fragments: { items: { itemTemplate: '<li data-key="row-${id}-${v}"><span>${v}</span></li>', key: 'id' } },
  });
  const r0 = planReconcile(null, tpl, { items: [{ id: 'a', v: '1' }, { id: 'a', v: '2' }] });
  assert.equal(r0.fullReplace, false);
  const ids0 = rowIds(r0.tree);

  const r1 = planReconcile(r0.tree, tpl, { items: [{ id: 'a', v: '1N' }, { id: 'a', v: '2N' }] });
  assert.equal(r1.fullReplace, false);
  assert.deepEqual(rowIds(r1.tree), ids0, 'second duplicate occurrence keeps its identity');
  assert.deepEqual(rowVals(r1.tree), ['1N', '2N']);
  assert.equal(r1.counters.createdNodes, 0);
  assert.equal(r1.counters.removedNodes, 0);

  const r2 = planReconcile(r1.tree, tpl, { items: [{ id: 'a', v: '1N' }, { id: 'a', v: '2N' }] });
  assert.deepEqual(r2.ops.map((op) => op.op), ['reuse']);
});

test('pool: duplicate-key recovery does not resurrect the literal-NUL forgery', () => {
  // The suffixed-key recovery in oldBaseKey must stay disjoint from a
  // literal key whose raw string contains NUL+digits: genuine base keys
  // escape NULs (see escapeKeyPart), so `a\0 2` as a *derived* key can
  // never equal the suffixed key of base `k:a`.
  const tpl = listTpl('pool-dup-forgery');
  const r0 = planReconcile(null, tpl, { items: [{ id: 'a', v: '1' }, { id: 'a', v: '2' }] });
  const [firstDupId, secondDupId] = rowIds(r0.tree);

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

  // And the plain duplicate pair still reconciles stably afterwards.
  const r2 = planReconcile(r0.tree, tpl, { items: [{ id: 'a', v: '1N' }, { id: 'a', v: '2N' }] });
  assert.deepEqual(rowIds(r2.tree), [firstDupId, secondDupId]);
  assert.equal(r2.counters.createdNodes, 0);
  assert.equal(r2.counters.removedNodes, 0);
});

test('pool: deeply forged old trees degrade to max-depth fullReplace instead of RangeError', () => {
  const shallowTpl = parseTemplate({ key: 'pool-deep-old', html: '<div><span>${v}</span></div>' });
  let node = {
    type: 'element', id: 'leaf', tag: 'span', attrs: {}, classes: [], style: {},
    children: [{ type: 'text', id: 't', text: 'x', key: null }],
  };
  for (let i = 0; i < 50000; i += 1) {
    node = { type: 'element', id: `d${i}`, tag: 'div', attrs: {}, classes: [], style: {}, children: [node] };
  }
  const forged = {
    type: 'root', id: 'root', tag: '#root', children: [node],
    shapeKey: shallowTpl.componentShapeKey,
    tagShapeKey: shallowTpl.tagShapeKey,
    templateKey: shallowTpl.templateKey,
  };
  let res;
  assert.doesNotThrow(() => {
    res = planReconcile(forged, shallowTpl, { v: 'a' });
  }, 'planReconcile must not overflow the stack on a deep forged old tree');
  assert.equal(res.fullReplace, true);
  assert.equal(res.reason, 'shape-mismatch:max-depth>1000');
  assert.equal(res.tree, null);
  assert.deepEqual(res.counters, zeroCounters());
  assert.deepEqual(res.ops, [{ op: 'fullReplace', reason: 'shape-mismatch:max-depth>1000' }]);

  // Same verdict without any shape metadata (inspection precedes the
  // structural compatibility walk, which is also recursive).
  const bare = { type: 'root', id: 'root', tag: '#root', children: [node] };
  let res2;
  assert.doesNotThrow(() => {
    res2 = planReconcile(bare, shallowTpl, { v: 'a' });
  });
  assert.equal(res2.fullReplace, true);
  assert.equal(res2.reason, 'shape-mismatch:max-depth>1000');
});

test('pool: deeply nested hand-built parsed templates degrade to max-depth instead of RangeError', () => {
  let plan = { type: 'text', parts: [{ type: 'static', value: 'x' }] };
  for (let i = 0; i < 50000; i += 1) {
    plan = {
      type: 'element', tag: 'div', attrs: [], classParts: [], styleParts: [], staticClasses: [], children: [plan],
    };
  }
  const fakeParsed = {
    isParsedTemplate: true, fastEligible: true, ineligibleReason: null,
    templateKey: 'pool-fake-deep', templateSourceId: 'pool-fake-deep',
    componentShapeKey: 'pool-fake-shape', componentShapeSignature: 's',
    tagShapeKey: 'pool-fake-tag', tagShapeSignature: 's',
    root: { type: 'root', children: [plan] },
  };
  let res;
  assert.doesNotThrow(() => {
    res = planReconcile(null, fakeParsed, {});
  }, 'planTreeDepth must not overflow the stack on a deep hand-built template');
  assert.equal(res.fullReplace, true);
  assert.equal(res.reason, 'shape-mismatch:max-depth>1000');
  assert.equal(res.tree, null);

  // Boundary pin: just under the limit still plans normally through the
  // iterative depth guard (999 nested divs parse fine).
  const tpl999 = parseTemplate({ key: 'pool-depth-999', html: '<div>'.repeat(999) + '${v}' + '</div>'.repeat(999) });
  const ok = planReconcile(null, tpl999, { v: 'a' });
  assert.equal(ok.fullReplace, false);
  const tpl1001 = parseTemplate({ key: 'pool-depth-1001', html: '<div>'.repeat(1001) + '${v}' + '</div>'.repeat(1001) });
  const over = planReconcile(null, tpl1001, { v: 'a' });
  assert.equal(over.fullReplace, true);
  assert.equal(over.reason, 'shape-mismatch:max-depth>1000');
});

test('pool: falsy-but-valid keys (numeric 0, composite 0 parts) stay distinct and stable', () => {
  // Boundary inputs that must not collapse into the positional fallback:
  // numeric key 0, and composite keys whose parts are 0 / ''.
  const tpl = listTpl('pool-zero-key');
  const r0 = planReconcile(null, tpl, { items: [{ id: 0, v: 'zero' }, { id: 1, v: 'one' }] });
  assert.equal(r0.fullReplace, false);
  const ids0 = rowIds(r0.tree);
  const r1 = planReconcile(r0.tree, tpl, { items: [{ id: 1, v: 'one' }, { id: 0, v: 'ZERO' }] });
  assert.equal(r1.fullReplace, false);
  assert.deepEqual(rowIds(r1.tree), [ids0[1], ids0[0]], 'numeric 0 key identity follows its data');
  assert.deepEqual(rowVals(r1.tree), ['one', 'ZERO']);
  assert.equal(r1.counters.createdNodes, 0);
  assert.equal(r1.counters.movedNodes, 1);

  const tplComposite = parseTemplate({
    key: 'pool-composite-zero',
    html: '<div>${items}</div>',
    fragments: { items: { itemTemplate: '<span data-k="${x}|${y}">${x}-${y}</span>', key: ['x', 'y'] } },
  });
  const c0 = planReconcile(null, tplComposite, { items: [{ x: 0, y: '' }, { x: '', y: 0 }] });
  assert.equal(c0.fullReplace, false);
  const cIds = c0.tree.children[0].children.map((n) => n.id);
  const c1 = planReconcile(c0.tree, tplComposite, { items: [{ x: '', y: 0 }, { x: 0, y: '' }] });
  assert.equal(c1.fullReplace, false);
  assert.deepEqual(
    c1.tree.children[0].children.map((n) => n.id),
    [cIds[1], cIds[0]],
    'composite keys (0,"") and ("",0) keep distinct identities',
  );
  assert.equal(c1.counters.createdNodes, 0);
  assert.equal(c1.counters.removedNodes, 0);
});
