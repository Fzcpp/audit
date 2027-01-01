import test from 'node:test';
import assert from 'node:assert/strict';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';

function setup() { return createVirtualDocument(); }
function tagged(n) { return n.nodeName + ':' + (n.id || n.data || ''); }

// M1033: DocumentFragment insertion must expand children in order into the
// target, empty the fragment, never insert the fragment node itself, and be
// a no-op on the second insertion. Expansion lives in nodes.mjs VNode
// appendChild/insertBefore (verified by reading); these tests pin the
// behavior through the document.mjs factories + element APIs.

test('fragment with a single child: child moves in, fragment empties, fragment itself never enters the tree', () => {
  const d = setup();
  const host = d.createElement('section');
  d.body.appendChild(host);
  const frag = d.createDocumentFragment();
  const only = d.createElement('div');
  only.setAttribute('id', 'only-child');
  frag.appendChild(only);
  assert.equal(frag.childNodes.length, 1);
  const ret = host.appendChild(frag);
  assert.equal(ret, frag, 'appendChild returns the fragment');
  assert.equal(frag.childNodes.length, 0, 'fragment is empty after insertion');
  assert.equal(host.childNodes.length, 1);
  assert.equal(host.childNodes[0], only);
  assert.equal(only.parentNode, host);
  assert.equal(frag.parentNode, null, 'fragment node itself is not inserted');
  assert.equal(host.contains(frag), false, 'host does not contain the fragment node');
  assert.equal(host.contains(only), true);
});

test('fragment with three children preserves order on appendChild and empties', () => {
  const d = setup();
  const host = d.createElement('div');
  d.body.appendChild(host);
  const frag = d.createDocumentFragment();
  const a = d.createElement('i'); a.setAttribute('id', 'f-a');
  const b = d.createElement('i'); b.setAttribute('id', 'f-b');
  const t = d.createTextNode('tail');
  frag.appendChild(a); frag.appendChild(b); frag.appendChild(t);
  host.appendChild(frag);
  assert.deepEqual(host.childNodes.map(tagged), ['I:f-a', 'I:f-b', '#text:tail']);
  assert.equal(frag.childNodes.length, 0);
  // Each moved child is now registered for document lookups.
  assert.equal(d.getElementById('f-a'), a);
  assert.equal(d.getElementById('f-b'), b);
});

test('insertBefore(fragment, ref) splices children in order immediately before ref and empties', () => {
  const d = setup();
  const host = d.createElement('div');
  d.body.appendChild(host);
  const first = d.createElement('span'); first.setAttribute('id', 'first');
  const last = d.createElement('span'); last.setAttribute('id', 'last');
  host.appendChild(first); host.appendChild(last);
  const frag = d.createDocumentFragment();
  for (const id of ['m1', 'm2', 'm3']) {
    const e = d.createElement('i'); e.setAttribute('id', id); frag.appendChild(e);
  }
  const ret = host.insertBefore(frag, last);
  assert.equal(ret, frag);
  assert.deepEqual(host.childNodes.map((n) => n.id), ['first', 'm1', 'm2', 'm3', 'last']);
  assert.equal(frag.childNodes.length, 0);
});

test('insertBefore(fragment, null) behaves as append', () => {
  const d = setup();
  const host = d.createElement('div');
  d.body.appendChild(host);
  const frag = d.createDocumentFragment();
  const e = d.createElement('b'); e.setAttribute('id', 'null-ref');
  frag.appendChild(e);
  host.insertBefore(frag, null);
  assert.equal(host.childNodes[0], e);
  assert.equal(frag.childNodes.length, 0);
});

test('insertBefore with a ref that is not a child throws and leaves the fragment intact', () => {
  const d = setup();
  const host = d.createElement('div');
  const stray = d.createElement('i');
  const frag = d.createDocumentFragment();
  const e = d.createElement('i'); e.setAttribute('id', 'untouched');
  frag.appendChild(e);
  assert.throws(() => host.insertBefore(frag, stray), TypeError);
  assert.equal(frag.childNodes.length, 1, 'fragment keeps its child after the failed insert');
  assert.equal(frag.childNodes[0], e);
  assert.equal(host.childNodes.length, 0);
});

test('appending the same (now empty) fragment a second time is a no-op', () => {
  const d = setup();
  const host = d.createElement('div');
  d.body.appendChild(host);
  const frag = d.createDocumentFragment();
  const e = d.createElement('span'); e.setAttribute('id', 'once');
  frag.appendChild(e);
  host.appendChild(frag);
  assert.equal(host.childNodes.length, 1);
  const ret2 = host.appendChild(frag);
  assert.equal(ret2, frag);
  assert.equal(host.childNodes.length, 1, 'second append adds nothing');
  assert.equal(host.childNodes[0], e, 'child was not duplicated or moved');
  host.insertBefore(frag, e);
  assert.equal(host.childNodes.length, 1, 'insertBefore of the emptied fragment is also a no-op');
});

test('fragment appended to itself keeps its children in order and does not recurse', () => {
  const d = setup();
  const frag = d.createDocumentFragment();
  for (const id of ['self-1', 'self-2', 'self-3']) {
    const e = d.createElement('i'); e.setAttribute('id', id); frag.appendChild(e);
  }
  // Spec: appending a fragment to itself moves its children back into itself
  // (a harmless reorder-to-same-list), fragment remains the children holder.
  const ret = frag.appendChild(frag);
  assert.equal(ret, frag);
  assert.deepEqual(frag.childNodes.map((n) => n.id), ['self-1', 'self-2', 'self-3']);
  for (const kid of frag.childNodes) assert.equal(kid.parentNode, frag);
});

test('inserting a fragment that (transitively) contains the target ancestor throws', () => {
  const d = setup();
  const ancestor = d.createElement('div');
  const mid = d.createElement('div');
  ancestor.appendChild(mid);
  d.body.appendChild(ancestor);
  const frag = d.createDocumentFragment();
  frag.appendChild(ancestor); // ancestor now lives inside the fragment
  // mid is inside ancestor which is inside frag: inserting frag into mid
  // would insert an ancestor (ancestor) into its own descendant.
  assert.throws(() => mid.appendChild(frag), TypeError);
  assert.equal(frag.childNodes.length, 1, 'failed child stays in the fragment');
  assert.equal(mid.childNodes.length, 0);
});

test('appending a fragment into its own descendant element throws and keeps the fragment populated', () => {
  const d = setup();
  const frag = d.createDocumentFragment();
  const inner = d.createElement('div');
  frag.appendChild(inner);
  assert.throws(() => inner.appendChild(frag), TypeError);
  assert.equal(frag.childNodes.length, 1);
  assert.equal(frag.childNodes[0], inner);
  assert.equal(inner.childNodes.length, 0);
});

test('appending a fragment containing an ancestor throws (no silent cycle)', () => {
  const d = setup();
  const ancestor = d.createElement('div');
  const mid = d.createElement('div');
  ancestor.appendChild(mid);
  d.body.appendChild(ancestor);
  const frag = d.createDocumentFragment();
  const ok = d.createElement('span'); ok.setAttribute('id', 'partial-ok');
  frag.appendChild(ok);
  frag.appendChild(ancestor);
  assert.throws(() => mid.appendChild(frag), TypeError);
  // Children before the offending one were already moved (spec insertion is
  // sequential); the offending subtree stays in the fragment.
  assert.equal(ok.parentNode, mid);
  assert.equal(frag.childNodes.length, 1);
  assert.equal(frag.childNodes[0], ancestor);
});

test('nested fragments flatten on insertion and both levels end empty', () => {
  const d = setup();
  const host = d.createElement('div');
  d.body.appendChild(host);
  const outer = d.createDocumentFragment();
  const inner = d.createDocumentFragment();
  const e = d.createElement('div'); e.setAttribute('id', 'nested-frag');
  inner.appendChild(e);
  outer.appendChild(inner);
  assert.equal(inner.childNodes.length, 0, 'appending inner into outer already empties inner');
  assert.equal(outer.childNodes[0], e);
  host.appendChild(outer);
  assert.equal(host.childNodes[0], e);
  assert.equal(outer.childNodes.length, 0);
  assert.equal(d.getElementById('nested-frag'), e);
});

test('fragment children include text and comment nodes, moved in order', () => {
  const d = setup();
  const host = d.createElement('div');
  d.body.appendChild(host);
  const frag = d.createDocumentFragment();
  frag.appendChild(d.createTextNode('a'));
  frag.appendChild(d.createComment('note'));
  const e = d.createElement('span'); e.setAttribute('id', 'mixed');
  frag.appendChild(e);
  frag.appendChild(d.createTextNode('b'));
  host.appendChild(frag);
  assert.deepEqual(host.childNodes.map((n) => n.nodeType), [3, 8, 1, 3]);
  assert.equal(host.textContent, 'ab');
  assert.equal(frag.childNodes.length, 0);
});

test('append(...fragment) and prepend(...fragment) expand and empty the fragment', () => {
  const d = setup();
  const host = d.createElement('div');
  const mid = d.createElement('span'); mid.setAttribute('id', 'mid');
  host.appendChild(mid);
  d.body.appendChild(host);
  const f1 = d.createDocumentFragment();
  const e1 = d.createElement('b'); e1.setAttribute('id', 'appended-frag');
  f1.appendChild(e1);
  host.append(f1);
  assert.equal(f1.childNodes.length, 0, 'append() empties a fragment argument');
  assert.equal(host.lastChild, e1);
  assert.equal(d.getElementById('appended-frag'), e1);
  const f2 = d.createDocumentFragment();
  const e2 = d.createElement('b'); e2.setAttribute('id', 'prepended-frag');
  f2.appendChild(e2);
  host.prepend(f2);
  assert.equal(f2.childNodes.length, 0, 'prepend() empties a fragment argument');
  assert.equal(host.firstChild, e2);
  assert.equal(d.getElementById('prepended-frag'), e2);
});

test('replaceChild(fragment, old) inserts the fragment children and returns the old child', () => {
  const d = setup();
  const host = d.createElement('div');
  const old = d.createElement('i'); old.setAttribute('id', 'old-replaced');
  host.appendChild(old);
  d.body.appendChild(host);
  const frag = d.createDocumentFragment();
  const n1 = d.createElement('u'); n1.setAttribute('id', 'new-1');
  const n2 = d.createElement('u'); n2.setAttribute('id', 'new-2');
  frag.appendChild(n1); frag.appendChild(n2);
  const ret = host.replaceChild(frag, old);
  assert.equal(ret, old);
  assert.deepEqual(host.childNodes.map((n) => n.id), ['new-1', 'new-2']);
  assert.equal(frag.childNodes.length, 0);
  assert.equal(d.getElementById('old-replaced'), null, 'replaced child is unregistered');
  assert.equal(d.getElementById('new-1'), n1);
});

test('fragment can be appended directly to the document node', () => {
  const d = setup();
  const frag = d.createDocumentFragment();
  const e = d.createElement('div'); e.setAttribute('id', 'doc-level');
  frag.appendChild(e);
  d.appendChild(frag);
  assert.equal(frag.childNodes.length, 0);
  assert.equal(e.parentNode, d);
  assert.equal(d.getElementById('doc-level'), e);
});

test('cross-document fragment children are adopted into the target document and emptied', () => {
  const d1 = setup();
  const d2 = setup();
  const host = d1.createElement('div');
  d1.body.appendChild(host);
  const frag = d2.createDocumentFragment();
  const e = d2.createElement('div'); e.setAttribute('id', 'xdoc-frag');
  frag.appendChild(e);
  host.appendChild(frag);
  assert.equal(frag.childNodes.length, 0);
  assert.equal(e.ownerDocument, d1, 'moved child is adopted to the target document');
  assert.equal(frag.ownerDocument, d2, 'the (empty) fragment itself keeps its own document');
  assert.equal(d1.getElementById('xdoc-frag'), e);
  assert.equal(d2.getElementById('xdoc-frag'), null, 'old document no longer resolves the moved child');
});

test('createDocumentFragment sets ownerDocument and identity fields', () => {
  const d = setup();
  const frag = d.createDocumentFragment();
  assert.equal(frag.ownerDocument, d);
  assert.equal(frag.nodeType, 11);
  assert.equal(frag.nodeName, '#fragment');
  assert.equal(frag.parentNode, null);
  assert.equal(frag.isConnected, false);
  assert.deepEqual(frag.childNodes, []);
});

test('children inside a not-yet-inserted fragment are invisible to getElementById until inserted', () => {
  const d = setup();
  const frag = d.createDocumentFragment();
  const e = d.createElement('div'); e.setAttribute('id', 'frag-invisible');
  frag.appendChild(e);
  assert.equal(d.getElementById('frag-invisible'), null);
  d.body.appendChild(frag);
  assert.equal(d.getElementById('frag-invisible'), e, 'findable once the fragment children land in the document');
  assert.equal(frag.childNodes.length, 0);
});

test('inserting a fragment into a <template> element lands children in its inert content, invisible to getElementById', () => {
  const d = setup();
  const tpl = d.createElement('template');
  d.body.appendChild(tpl);
  const frag = d.createDocumentFragment();
  const e = d.createElement('div'); e.setAttribute('id', 'in-template-frag');
  frag.appendChild(e);
  tpl.appendChild(frag);
  assert.equal(frag.childNodes.length, 0);
  assert.equal(tpl.content.childNodes[0], e, 'child landed in template content');
  assert.equal(d.getElementById('in-template-frag'), null, 'template content stays inert for id lookup');
});
