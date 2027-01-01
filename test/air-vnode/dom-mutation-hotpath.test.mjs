/**
 * M566 dom-mutation-hotpath: per-frame HUD writes (`el.textContent = ...`,
 * appendChild/removeChild/insertBefore list refresh) must stay behaviour- and
 * dirty-contract identical after the allocation reductions in document.mjs /
 * nodes.mjs.
 *
 * Contract pinned from the existing suites (m14-hotpath-hotpath, review-round1
 * P2-5): a same-value textContent write on a single-text child is a no-op (no
 * rebuild, no dirty record); a changed value on a single-text child keeps the
 * VText node identity and emits one host record (TEXT|CHILD_LIST|REMOVE) with
 * no child TEXT record; empty-on-empty is a no-op.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';

function docRecord(batch, node) {
  return batch.find((r) => r.node === node);
}

test('VirtualDocument.textContent builds a single VText child with correct type and parentage', () => {
  const doc = createVirtualDocument();
  const idEl = doc.createElement('div');
  idEl.id = 'hud';
  doc.body.appendChild(idEl);
  assert.equal(idEl.parentNode, doc.body);
  assert.equal(doc.getElementById('hud'), idEl);
  doc.flushDirtyBatch({ notify: false });

  doc.textContent = 'score:120';
  assert.equal(doc.childNodes.length, 1);
  const text = doc.childNodes[0];
  assert.equal(text.nodeType, 3);
  assert.equal(text.nodeName, '#text');
  assert.equal(text.data, 'score:120');
  assert.equal(text.parentNode, doc);
  assert.equal(text.ownerDocument, doc);
  assert.equal(doc.textContent, 'score:120');
  assert.equal(doc.firstChild, text);
  assert.equal(doc.lastChild, text);
  assert.equal(doc.children.length, 0, 'text child is not an element child');

  const batch = doc.flushDirtyBatch({ notify: false });
  const rec = docRecord(batch, doc);
  assert.ok(rec, 'document itself is dirtied');
  assert.ok((rec.mask & DIRTY.TEXT) !== 0, 'TEXT bit set');
  assert.ok((rec.mask & DIRTY.CHILD_LIST) !== 0, 'CHILD_LIST bit set');
  assert.ok((rec.mask & DIRTY.REMOVE) !== 0, 'detaching the old html child records REMOVE');
  assert.equal(docRecord(batch, text), undefined, 'text node itself is not dirtied');
  assert.equal(doc.getElementById('hud'), null, 'detached subtree leaves the id index');
  assert.equal(doc.contains(idEl), false, 'old subtree is no longer in the document');
  assert.equal(doc.documentElement.parentNode, null, 'html root is unlinked from the document');
  assert.equal(idEl.parentNode, doc.body, 'inner parent links stay intact');
});

test('VirtualDocument.textContent same-value rewrite is a no-op (existing contract)', () => {
  const doc = createVirtualDocument();
  doc.textContent = 'score:0';
  doc.flushDirtyBatch({ notify: false });
  const before = doc.childNodes[0];
  doc.textContent = 'score:0';
  assert.equal(doc.childNodes.length, 1);
  assert.equal(doc.childNodes[0], before, 'same-value write keeps the text node identity');
  assert.deepEqual(doc.flushDirtyBatch({ notify: false }), [], 'same-value write emits no dirty record');
});

test('VirtualDocument.textContent clears children on empty string and empty-on-empty stays no-op', () => {
  const doc = createVirtualDocument();
  doc.textContent = 'x';
  doc.flushDirtyBatch({ notify: false });
  doc.textContent = '';
  assert.equal(doc.childNodes.length, 0);
  assert.equal(doc.textContent, '');
  let batch = doc.flushDirtyBatch({ notify: false });
  const rec = docRecord(batch, doc);
  assert.ok(rec && (rec.mask & DIRTY.TEXT) !== 0 && (rec.mask & DIRTY.CHILD_LIST) !== 0 && (rec.mask & DIRTY.REMOVE) !== 0);
  doc.textContent = '';
  assert.deepEqual(doc.flushDirtyBatch({ notify: false }), [], 'empty-on-empty emits no dirty record');
  doc.textContent = 'back';
  assert.equal(doc.childNodes.length, 1);
  assert.equal(doc.childNodes[0].nodeType, 3);
  assert.equal(doc.textContent, 'back');
  batch = doc.flushDirtyBatch({ notify: false });
  const rec2 = docRecord(batch, doc);
  assert.ok(rec2 && (rec2.mask & DIRTY.TEXT) !== 0 && (rec2.mask & DIRTY.CHILD_LIST) !== 0);
  assert.equal((rec2.mask & DIRTY.REMOVE) !== 0, false, 'no children existed, so no REMOVE bit');
});

test('element textContent per-frame HUD rewrite keeps single-text identity and host-only record', () => {
  const doc = createVirtualDocument();
  const hud = doc.createElement('div');
  hud.id = 'hud';
  doc.body.appendChild(hud);
  doc.flushDirtyBatch({ notify: false });
  let first = null;
  for (let frame = 0; frame < 25; frame++) {
    hud.textContent = `score:${frame}`;
    if (first === null) first = hud.childNodes[0];
    assert.equal(hud.childNodes.length, 1);
    assert.equal(hud.childNodes[0], first, `frame ${frame} reuses the VText node`);
    assert.equal(hud.textContent, `score:${frame}`);
  }
  const batch = doc.flushDirtyBatch({ notify: false });
  const rec = docRecord(batch, hud);
  assert.ok(rec && (rec.mask & DIRTY.TEXT) !== 0 && (rec.mask & DIRTY.CHILD_LIST) !== 0 && (rec.mask & DIRTY.REMOVE) !== 0);
  assert.equal(docRecord(batch, first), undefined, 'no extra child TEXT record on the fast path');
  hud.textContent = 'score:24';
  assert.equal(hud.childNodes[0], first);
  assert.deepEqual(doc.flushDirtyBatch({ notify: false }), [], 'same-value HUD write is a no-op');
});

test('element textContent replacing multi-child subtree unlinks every child and updates parentNode', () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const a = doc.createElement('span');
  a.id = 'a';
  const b = doc.createElement('span');
  const c = doc.createTextNode('mid');
  host.appendChild(a);
  host.appendChild(b);
  host.appendChild(c);
  doc.flushDirtyBatch({ notify: false });
  assert.equal(host.children.length, 2);
  assert.equal(host.childNodes.length, 3);

  host.textContent = 'fresh';
  assert.equal(host.childNodes.length, 1);
  assert.equal(host.childNodes[0].nodeType, 3);
  assert.equal(host.childNodes[0].data, 'fresh');
  assert.equal(host.childNodes[0].parentNode, host);
  assert.equal(host.children.length, 0);
  assert.equal(a.parentNode, null);
  assert.equal(b.parentNode, null);
  assert.equal(c.parentNode, null);
  assert.equal(doc.getElementById('a'), null, 'removed subtree leaves the id index');
  const batch = doc.flushDirtyBatch({ notify: false });
  const rec = docRecord(batch, host);
  assert.ok(rec && (rec.mask & DIRTY.TEXT) !== 0 && (rec.mask & DIRTY.CHILD_LIST) !== 0 && (rec.mask & DIRTY.REMOVE) !== 0);
});

test('appendChild/insertBefore/removeChild keep positions, order and parentNode invariants', () => {
  const doc = createVirtualDocument();
  const list = doc.createElement('ul');
  doc.body.appendChild(list);
  const li = (t) => { const n = doc.createElement('li'); n.textContent = t; return n; };
  const a = li('a');
  const b = li('b');
  const c = li('c');
  doc.flushDirtyBatch({ notify: false });

  assert.equal(list.appendChild(a), a);
  assert.equal(list.appendChild(c), c);
  list.insertBefore(b, c);
  assert.deepEqual(list.childNodes, [a, b, c]);
  assert.deepEqual(list.children, [a, b, c]);
  assert.equal(a.parentNode, list);
  assert.equal(b.parentNode, list);
  assert.equal(c.parentNode, list);
  assert.equal(list.firstElementChild, a);
  assert.equal(list.lastElementChild, c);
  assert.equal(b.previousElementSibling, a);
  assert.equal(b.nextElementSibling, c);

  // insertBefore an existing child moves it without duplicating.
  list.insertBefore(c, a);
  assert.deepEqual(list.childNodes, [c, a, b]);
  assert.equal(c.parentNode, list);
  assert.equal(list.childNodes.length, 3);

  // insertBefore(null) appends.
  list.insertBefore(c, null);
  assert.deepEqual(list.childNodes, [a, b, c]);
  assert.equal(list.lastChild, c);

  // appendChild an existing child moves it to the end.
  list.appendChild(a);
  assert.deepEqual(list.childNodes, [b, c, a]);
  assert.equal(list.childNodes.filter((n) => n === a).length, 1);

  const batch = doc.flushDirtyBatch({ notify: false });
  const rec = docRecord(batch, list);
  assert.ok(rec && (rec.mask & DIRTY.CHILD_LIST) !== 0, 'list child-list mutations are dirty');

  assert.equal(list.removeChild(a), a);
  assert.equal(a.parentNode, null);
  assert.deepEqual(list.childNodes, [b, c]);
  const batch2 = doc.flushDirtyBatch({ notify: false });
  const rec2 = docRecord(batch2, list);
  assert.ok(rec2 && (rec2.mask & DIRTY.CHILD_LIST) !== 0 && (rec2.mask & DIRTY.REMOVE) !== 0);
  assert.throws(() => list.removeChild(a), TypeError);
  assert.throws(() => list.insertBefore(a, doc.createElement('li')), TypeError);
  assert.equal(list.childNodes.length, 2);
});

test('DocumentFragment expansion keeps child order and empties the fragment', () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const tail = doc.createElement('em');
  host.appendChild(tail);
  const frag = doc.createDocumentFragment();
  const kids = [];
  for (let i = 0; i < 4; i++) {
    const s = doc.createElement('span');
    s.textContent = `n${i}`;
    kids.push(s);
    frag.appendChild(s);
  }
  doc.flushDirtyBatch({ notify: false });
  host.insertBefore(frag, tail);
  assert.equal(frag.childNodes.length, 0, 'fragment is emptied by insertion');
  assert.deepEqual(host.childNodes, [...kids, tail]);
  for (const k of kids) assert.equal(k.parentNode, host);
  assert.equal(tail.parentNode, host);

  const frag2 = doc.createDocumentFragment();
  const x = doc.createElement('i');
  const y = doc.createElement('b');
  frag2.appendChild(x);
  frag2.appendChild(y);
  host.appendChild(frag2);
  assert.equal(frag2.childNodes.length, 0);
  assert.deepEqual(host.childNodes, [...kids, tail, x, y]);
  assert.equal(x.parentNode, host);
  assert.equal(y.parentNode, host);
  const batch = doc.flushDirtyBatch({ notify: false });
  assert.ok(docRecord(batch, host) && (docRecord(batch, host).mask & DIRTY.CHILD_LIST) !== 0);
});

test('textContent getter aggregates nested element and text children in document order', () => {
  const doc = createVirtualDocument();
  const box = doc.createElement('div');
  doc.body.appendChild(box);
  box.appendChild(doc.createTextNode('a'));
  const inner = doc.createElement('span');
  inner.textContent = 'b';
  box.appendChild(inner);
  const inner2 = doc.createElement('span');
  inner2.appendChild(doc.createTextNode('c'));
  box.appendChild(inner2);
  box.appendChild(doc.createComment('ignored'));
  assert.equal(box.textContent, 'abc');
  assert.equal(box.childNodes.length, 4);
  assert.equal(box.children.length, 2);
  doc.body.textContent = 'only';
  assert.equal(doc.body.childNodes.length, 1);
  assert.equal(doc.body.textContent, 'only');
});
