import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { VElement, VText, VNode } from '../../src/air-vnode/nodes.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const previousInlineProvider = getInlineCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
  {},
);
const coreAdapter = createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });

before(() => {
  setInlineCoreAdapterProvider(coreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousInlineProvider);
});

function setup() { return createVirtualDocument(); }

test('createElement produces element with uppercase tagName and derived props', () => {
  const d = setup();
  const el = d.createElement('div');
  assert.equal(el.tagName, 'DIV');
  assert.equal(el.nodeName, 'DIV');
  assert.equal(el.nodeType, 1);
  assert.equal(typeof el.nodeId, 'number');
  assert.ok(el instanceof VElement);
  assert.ok(el instanceof VNode);
  assert.equal(el.ownerDocument, d);
  assert.equal(el.parentNode, null);
  assert.deepEqual(el.childNodes, []);
  assert.equal(el.firstChild, null);
  assert.equal(el.lastChild, null);
});

test('appendChild / insertBefore / removeChild maintain siblings and parent', () => {
  const d = setup();
  const a = d.createElement('span'); a.textContent = 'a';
  const b = d.createElement('span'); b.textContent = 'b';
  const c = d.createElement('span'); c.textContent = 'c';
  d.body.appendChild(a);
  d.body.appendChild(c);
  d.body.insertBefore(b, c);
  assert.deepEqual(d.body.children.map((e) => e.textContent), ['a', 'b', 'c']);
  assert.equal(a.nextSibling, b);
  assert.equal(b.previousSibling, a);
  assert.equal(b.nextSibling, c);
  assert.equal(c.previousSibling, b);
  assert.equal(b.parentElement, d.body);
  assert.equal(b.parentNode, d.body);
  d.body.removeChild(b);
  assert.equal(b.parentNode, null);
  assert.deepEqual(d.body.children.map((e) => e.textContent), ['a', 'c']);
  assert.throws(() => d.body.removeChild(b), TypeError);
});

test('appendChild moves node from previous parent (reparenting)', () => {
  const d = setup();
  const p1 = d.createElement('div');
  const p2 = d.createElement('div');
  const kid = d.createElement('span');
  p1.appendChild(kid);
  p2.appendChild(kid);
  assert.equal(p1.childNodes.length, 0);
  assert.equal(kid.parentNode, p2);
  assert.equal(p2.firstChild, kid);
});

test('insertBefore with null ref appends; fragment insertion flattens', () => {
  const d = setup();
  const host = d.createElement('div');
  const frag = d.createDocumentFragment();
  const x = d.createElement('i'); x.textContent = 'x';
  const y = d.createElement('i'); y.textContent = 'y';
  frag.appendChild(x); frag.appendChild(y);
  host.insertBefore(frag, null);
  assert.deepEqual(host.children.map((e) => e.textContent), ['x', 'y']);
  assert.equal(frag.childNodes.length, 0);
  const z = d.createElement('i'); z.textContent = 'z';
  host.insertBefore(z, host.firstChild);
  assert.deepEqual(host.children.map((e) => e.textContent), ['z', 'x', 'y']);
});

test('replaceChild swaps nodes and returns old child', () => {
  const d = setup();
  const host = d.createElement('div');
  const oldEl = d.createElement('span'); oldEl.textContent = 'old';
  const newEl = d.createElement('span'); newEl.textContent = 'new';
  host.appendChild(oldEl);
  const ret = host.replaceChild(newEl, oldEl);
  assert.equal(ret, oldEl);
  assert.equal(oldEl.parentNode, null);
  assert.equal(host.firstChild, newEl);
  assert.equal(newEl.textContent, 'new');
});

test('replaceChildren clears then inserts; remove() detaches', () => {
  const d = setup();
  const host = d.createElement('div');
  host.innerHTML = '<span>1</span><span>2</span>';
  assert.equal(host.childElementCount, 2);
  const only = d.createElement('b'); only.textContent = 'only';
  host.replaceChildren(only);
  assert.equal(host.childElementCount, 1);
  assert.equal(host.firstChild, only);
  only.remove();
  assert.equal(host.childNodes.length, 0);
  assert.equal(only.parentNode, null);
});

test('cloneNode shallow copies attrs/classes/style but not children identity', () => {
  const d = setup();
  const el = d.createElement('div');
  el.setAttribute('id', 'orig');
  el.setAttribute('data-k', 'v');
  el.className = 'a b';
  el.style.color = 'red';
  el.appendChild(d.createTextNode('hello'));
  const shallow = el.cloneNode(false);
  assert.equal(shallow.tagName, 'DIV');
  assert.equal(shallow.getAttribute('id'), 'orig');
  assert.equal(shallow.className, 'a b');
  assert.equal(shallow.style.color, 'red');
  assert.equal(shallow.childNodes.length, 0);
  assert.notEqual(shallow.nodeId, el.nodeId);

  const deep = el.cloneNode(true);
  assert.equal(deep.childNodes.length, 1);
  assert.equal(deep.textContent, 'hello');
  assert.notEqual(deep.firstChild, el.firstChild);
  deep.firstChild.data = 'changed';
  assert.equal(el.textContent, 'hello');
});

test('textContent getter aggregates; setter replaces children with single text', () => {
  const d = setup();
  const el = d.createElement('div');
  el.innerHTML = '<span>a</span>b<!--c--><span>d</span>';
  assert.equal(el.textContent, 'abd');
  el.textContent = 'plain';
  assert.equal(el.childNodes.length, 1);
  assert.equal(el.firstChild.nodeType, 3);
  assert.equal(el.textContent, 'plain');
  el.textContent = '';
  assert.equal(el.childNodes.length, 0);
});

test('VText data/nodeValue/length and comment nodes', () => {
  const d = setup();
  const t = d.createTextNode('abc');
  assert.equal(t.nodeType, 3);
  assert.equal(t.data, 'abc');
  assert.equal(t.nodeValue, 'abc');
  assert.equal(t.length, 3);
  assert.ok(t instanceof VText);
  const c = d.createComment('note');
  assert.equal(c.nodeType, 8);
  assert.equal(c.data, 'note');
  const host = d.createElement('div');
  host.appendChild(c);
  host.appendChild(t);
  assert.equal(host.textContent, 'abc');
});

test('contains() covers self, descendants and unrelated nodes', () => {
  const d = setup();
  const outer = d.createElement('div');
  const inner = d.createElement('span');
  outer.appendChild(inner);
  d.body.appendChild(outer);
  assert.equal(outer.contains(outer), true);
  assert.equal(outer.contains(inner), true);
  assert.equal(inner.contains(outer), false);
  assert.equal(outer.contains(d.createElement('i')), false);
  assert.equal(d.contains(inner), true);
});

test('children / childElementCount / firstElementChild skip text nodes', () => {
  const d = setup();
  const host = d.createElement('div');
  host.appendChild(d.createTextNode('t1'));
  const s1 = d.createElement('span');
  host.appendChild(s1);
  host.appendChild(d.createTextNode('t2'));
  const s2 = d.createElement('b');
  host.appendChild(s2);
  assert.equal(host.childNodes.length, 4);
  assert.equal(host.children.length, 2);
  assert.equal(host.childElementCount, 2);
  assert.equal(host.firstElementChild, s1);
  assert.equal(host.lastElementChild, s2);
});

test('className <-> classList bidirectional sync', () => {
  const d = setup();
  const el = d.createElement('div');
  el.className = 'a b a';
  assert.equal(el.classList.contains('a'), true);
  assert.equal(el.classList.contains('b'), true);
  assert.equal(el.classList.length, 2);
  el.classList.add('c');
  assert.equal(el.className, 'a b c');
  assert.equal(el.getAttribute('class'), 'a b c');
  el.classList.remove('a');
  assert.equal(el.className, 'b c');
  assert.equal(el.classList.toggle('b'), false);
  assert.equal(el.className, 'c');
  assert.equal(el.classList.toggle('b', true), true);
  assert.equal(el.className, 'c b');
  assert.equal(el.classList.item(0), 'c');
  el.className = '';
  assert.equal(el.classList.length, 0);
  // 浏览器语义：className 赋空串后 class="" 属性仍存在。
  assert.equal(el.hasAttribute('class'), true);
  assert.equal(el.getAttribute('class'), '');
});

test('classList validates tokens (empty/whitespace throw TypeError)', () => {
  const d = setup();
  const el = d.createElement('div');
  assert.throws(() => el.classList.add(''), TypeError);
  assert.throws(() => el.classList.add('a b'), TypeError);
  assert.throws(() => el.classList.toggle(' '), TypeError);
  assert.throws(() => el.classList.replace('a', 'x y'), TypeError);
});

test('setAttribute class syncs classList and marks CLASS dirty', () => {
  const d = setup();
  const el = d.createElement('div');
  d.body.appendChild(el);
  d.flushDirtyBatch();
  el.setAttribute('class', 'x y');
  assert.equal(el.classList.contains('x'), true);
  const batch = d.flushDirtyBatch();
  const rec = batch.find((r) => r.node === el);
  assert.ok(rec, 'expected dirty record for el');
  assert.ok((rec.mask & DIRTY.CLASS) !== 0);
});

test('attributes set/get/has/remove/toggle and getAttributeNames', () => {
  const d = setup();
  const el = d.createElement('input');
  el.setAttribute('type', 'text');
  el.setAttribute('DATA-ROLE', 'main');
  assert.equal(el.getAttribute('type'), 'text');
  assert.equal(el.getAttribute('data-role'), 'main');
  assert.equal(el.hasAttribute('type'), true);
  assert.deepEqual(el.getAttributeNames().sort(), ['data-role', 'type']);
  assert.equal(el.toggleAttribute('disabled'), true);
  assert.equal(el.hasAttribute('disabled'), true);
  assert.equal(el.toggleAttribute('disabled'), false);
  assert.equal(el.hasAttribute('disabled'), false);
  el.removeAttribute('type');
  assert.equal(el.getAttribute('type'), null);
  assert.equal(el.hasAttribute('type'), false);
});

test('dataset Proxy maps camelCase both ways with data-kebab attributes', () => {
  const d = setup();
  const el = d.createElement('div');
  el.dataset.userId = '42';
  el.dataset.longNameHere = 'x';
  assert.equal(el.getAttribute('data-user-id'), '42');
  assert.equal(el.getAttribute('data-long-name-here'), 'x');
  assert.equal(el.dataset.userId, '42');
  el.setAttribute('data-score', '9');
  assert.equal(el.dataset.score, '9');
  assert.equal('score' in el.dataset, true);
  assert.equal('missing' in el.dataset, false);
  delete el.dataset.score;
  assert.equal(el.hasAttribute('data-score'), false);
  assert.equal(el.dataset.score, undefined);
});

test('id property reflects to attribute and id index', () => {
  const d = setup();
  const el = d.createElement('div');
  d.body.appendChild(el);
  el.id = 'hero';
  assert.equal(el.getAttribute('id'), 'hero');
  assert.equal(d.getElementById('hero'), el);
  el.id = 'villain';
  assert.equal(d.getElementById('hero'), null);
  assert.equal(d.getElementById('villain'), el);
  el.removeAttribute('id');
  assert.equal(el.id, '');
  assert.equal(d.getElementById('villain'), null);
});

test('hidden/disabled/value/checked reflections', () => {
  const d = setup();
  const input = d.createElement('input');
  assert.equal(input.hidden, false);
  input.hidden = true;
  assert.equal(input.hasAttribute('hidden'), true);
  input.hidden = false;
  assert.equal(input.hasAttribute('hidden'), false);
  input.disabled = true;
  assert.equal(input.getAttribute('disabled'), '');
  assert.equal(input.disabled, true);
  input.setAttribute('value', 'abc');
  assert.equal(input.value, 'abc');
  input.value = 'xyz';
  assert.equal(input.value, 'xyz');
  input.checked = true;
  // M664: checked property writes mark dirty and do not write the attribute
  // (attribute stays defaultChecked), matching browsers.
  assert.equal(input.hasAttribute('checked'), false);
  assert.equal(input.defaultChecked, false);
  assert.equal(input.checked, true);
  input.checked = false;
  assert.equal(input.checked, false);
});

test('cloneNode on text/comment/fragment preserves data', () => {
  const d = setup();
  const t = d.createTextNode('keep');
  const tc = t.cloneNode(true);
  assert.equal(tc.data, 'keep');
  assert.notEqual(tc, t);
  const c = d.createComment('c1');
  assert.equal(c.cloneNode(false).data, 'c1');
  const frag = d.createDocumentFragment();
  frag.appendChild(d.createElement('span'));
  const fc = frag.cloneNode(true);
  assert.equal(fc.childNodes.length, 1);
  assert.equal(fc.firstChild.tagName, 'SPAN');
  assert.notEqual(fc.firstChild, frag.firstChild);
});
