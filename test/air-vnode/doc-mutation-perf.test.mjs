/**
 * M622 P2VNODEMUT: hot mutations with no active dirty observer must not allocate
 * per-node {node, mask} record objects; records materialise lazily on flush or on
 * direct _dirtyRecords read with the legacy shape (fields, first-appearance order,
 * fresh copies) and subscriber delivery/unsubscribe semantics.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';

function drain(doc) { doc.flushDirtyBatch({ notify: false }); }

test('no active observer: 1000 hot mutations stay correct and allocate no record objects', () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  host.id = 'host';
  doc.body.appendChild(host);
  drain(doc);
  const text = doc.createElement('span');
  host.appendChild(text);
  const extra = doc.createElement('em');
  drain(doc);

  for (let i = 0; i < 1000; i++) {
    host.setAttribute('data-i', String(i));
    host.className = 'c' + (i % 4) + ' on';
    text.textContent = 'v' + i;
    host.appendChild(extra);
    if ((i & 1) === 0) host.removeChild(extra);
    assert.equal(doc._dirtyRecordsView, null, 'dirty record view must stay unmaterialised on the hot path');
  }

  assert.equal(doc.dirtyPendingCount, 2);
  assert.equal(doc._dirtyRecordsView, null);
  assert.equal(typeof doc._dirtyIndex.get(host), 'number');
  assert.equal(typeof doc._dirtyIndex.get(text), 'number');
  assert.equal(host.getAttribute('data-i'), '999');
  assert.equal(host.className, 'c3 on');
  assert.equal(text.textContent, 'v999');
  assert.equal(host.childNodes[0], text);
  assert.equal(host.childNodes[1], extra);

  const view = doc._dirtyRecords;
  assert.equal(view.length, 2);
  assert.equal(view[0].node, host);
  assert.equal(view[1].node, text);
  assert.ok((view[0].mask & DIRTY.ATTR) !== 0);
  assert.ok((view[0].mask & DIRTY.CLASS) !== 0);
  assert.ok((view[0].mask & DIRTY.CHILD_LIST) !== 0);
  assert.ok((view[0].mask & DIRTY.REMOVE) !== 0);
  assert.ok((view[1].mask & DIRTY.TEXT) !== 0);
  assert.ok((view[1].mask & DIRTY.CHILD_LIST) !== 0);
  assert.equal(doc._dirtyRecords, view, 'cached view reused while dirty state is unchanged');

  const batch = doc.flushDirtyBatch({ notify: false });
  assert.equal(batch.length, 2);
  assert.equal(batch[0].node, host);
  assert.equal(batch[1].node, text);
  assert.notEqual(batch[0], view[0], 'flushed records are fresh copies');
  assert.notEqual(batch[1], view[1], 'flushed records are fresh copies');
  assert.deepEqual(batch[0], view[0]);
  assert.deepEqual(batch[1], view[1]);
  assert.equal(doc.hasPendingDirty(), false);
  assert.equal(doc.dirtyPendingCount, 0);
  assert.equal(doc._dirtyRecords.length, 0);
});

test('registered observer sees identical record fields, order and masks as the pull path; unsubscribe stops delivery', () => {
  function scenario(doc) {
    const root = doc.createElement('section');
    doc.body.appendChild(root);
    doc.flushDirtyBatch({ notify: false });
    const p = doc.createElement('p');
    root.appendChild(p);
    p.setAttribute('data-a', '1');
    root.className = 'x y';
    p.textContent = 'hello';
    p.setAttribute('data-a', '2');
    root.removeChild(p);
    return { root, p };
  }
  const docA = createVirtualDocument();
  const deliveries = [];
  const off = docA.onDirtyBatch((batch) => deliveries.push(batch));
  const a = scenario(docA);
  const batchA = docA.flushDirtyBatch();
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0], batchA, 'subscriber receives the flushed batch');

  const docB = createVirtualDocument();
  const b = scenario(docB);
  const batchB = docB.flushDirtyBatch({ notify: false });
  assert.deepEqual(
    batchA.map((r) => ({ name: r.node.nodeName, mask: r.mask })),
    batchB.map((r) => ({ name: r.node.nodeName, mask: r.mask })),
    'observer vs no-observer produce identical records, masks and order');
  assert.equal(batchA.length, 2);
  assert.equal(batchA[0].node, a.root);
  assert.equal(batchA[1].node, a.p);
  assert.ok((batchA[0].mask & DIRTY.CHILD_LIST) !== 0);
  assert.ok((batchA[0].mask & DIRTY.REMOVE) !== 0);
  assert.ok((batchA[0].mask & DIRTY.CLASS) !== 0);
  assert.ok((batchA[0].mask & DIRTY.ATTR) !== 0);
  assert.ok((batchA[1].mask & DIRTY.ATTR) !== 0);
  assert.ok((batchA[1].mask & DIRTY.TEXT) !== 0);
  assert.ok((batchA[1].mask & DIRTY.CHILD_LIST) !== 0);
  assert.equal(batchB[0].node, b.root);
  assert.equal(batchB[1].node, b.p);

  off();
  assert.equal(docA._dirtySubscribers.size, 0);
  a.p.textContent = 'after-disconnect';
  docA.flushDirtyBatch();
  assert.equal(deliveries.length, 1, 'unsubscribed observer receives nothing');
  assert.equal(docA.dirtyPendingCount, 0);

  a.p.setAttribute('data-b', '3');
  const after = docA.flushDirtyBatch();
  assert.equal(after.length, 1);
  assert.equal(after[0].node, a.p);
  assert.ok((after[0].mask & DIRTY.ATTR) !== 0);
  assert.equal(deliveries.length, 1);
  assert.equal(after[0].attributeName, undefined, 'records keep the exact {node, mask} shape');
});

test('prune and clear keep first-appearance order without materialising records', () => {
  const doc = createVirtualDocument();
  const a = doc.createElement('i');
  const b = doc.createElement('b');
  const c = doc.createElement('u');
  doc.body.appendChild(a);
  doc.body.appendChild(b);
  doc.body.appendChild(c);
  drain(doc);
  a.setAttribute('k', '1');
  b.setAttribute('k', '2');
  c.setAttribute('k', '3');
  assert.equal(doc.dirtyPendingCount, 3);
  assert.equal(doc._dirtyRecordsView, null);
  doc._pruneDirtySubtree(b);
  assert.deepEqual(doc._dirtyRecords.map((r) => r.node), [a, c]);
  assert.equal(doc.dirtyPendingCount, 2);
  doc._clearDirty();
  assert.equal(doc.hasPendingDirty(), false);
  assert.equal(doc._dirtyRecords.length, 0);
  b.setAttribute('k', '4');
  const batch = doc.flushDirtyBatch({ notify: false });
  assert.equal(batch.length, 1);
  assert.equal(batch[0].node, b);
  assert.ok((batch[0].mask & DIRTY.ATTR) !== 0);
});
