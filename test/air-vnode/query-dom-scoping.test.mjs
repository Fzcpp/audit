import test from 'node:test';
import assert from 'node:assert/strict';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { SelectorSyntaxError } from '../../src/air-vnode/query.mjs';

function buildTree() {
  const d = createVirtualDocument();
  d.body.innerHTML = [
    '<div id="root" class="wrap item">',
    '  <ul id="list">',
    '    <li id="a" class="item card" data-n="1">one</li>',
    '    <li id="b" class="card" data-n="2">two</li>',
    '    <li id="c" class="item card" data-n="3">three</li>',
    '  </ul>',
    '  <div id="deep"><span id="deep-span" class="card">deep</span></div>',
    '  <p id="note" class="card">note</p>',
    '</div>',
  ].join('');
  return d;
}
const ids = (list) => [...list].map((e) => e.getAttribute('id'));

test('element querySelector never matches the context element itself', () => {
  const d = buildTree();
  const root = d.querySelector('#root');
  assert.equal(root.querySelector('#root'), null);
  assert.equal(root.querySelector('.wrap'), null);
  assert.equal(root.querySelector('div.wrap'), null);
  assert.equal(root.querySelectorAll('#root').length, 0);
  assert.equal(d.querySelector('#list').querySelector('ul'), null);
  assert.equal(d.querySelector('#a').querySelector('li'), null);
  assert.equal(d.querySelector('#a').querySelector('.item'), null);
  // self-id descendant search also null (mission example shape)
  const self = d.createElement('div');
  self.id = 'self';
  d.body.appendChild(self);
  assert.equal(self.querySelector('#self'), null);
  assert.equal(self.querySelectorAll('#self').length, 0);
});

test('element querySelectorAll stays inside the subtree (duplicate classes across siblings)', () => {
  const d = buildTree();
  assert.deepEqual(ids(d.querySelector('#list').querySelectorAll('.card')), ['a', 'b', 'c']);
  assert.deepEqual(ids(d.querySelector('#deep').querySelectorAll('.card')), ['deep-span']);
  assert.deepEqual(ids(d.querySelector('#root').querySelectorAll('.card')), ['a', 'b', 'c', 'deep-span', 'note']);
  assert.equal(d.querySelector('#deep').querySelector('#note'), null);
  assert.equal(d.querySelector('#list').querySelector('#deep-span'), null);
});

test('descendant combinators evaluate against the full tree but results stay in scope', () => {
  const d = buildTree();
  const root = d.querySelector('#root');
  // ancestor part may be the context element itself
  assert.equal(root.querySelector('div span').getAttribute('id'), 'deep-span');
  assert.equal(root.querySelector('#root span').getAttribute('id'), 'deep-span');
  assert.equal(d.querySelector('#list').querySelector('ul li').getAttribute('id'), 'a');
  // sibling left-hand side outside the context: candidate p is not a descendant, still [].
  assert.deepEqual(ids(d.querySelector('#list').querySelectorAll('ul + p')), []);
  assert.deepEqual(ids(root.querySelectorAll('#deep + p')), ['note']);
  assert.deepEqual(ids(d.querySelector('#list').querySelectorAll('li')), ['a', 'b', 'c']);
});

test(':scope child combinator anchors at the context element', () => {
  const d = buildTree();
  const root = d.querySelector('#root');
  assert.equal(root.querySelector(':scope > ul').getAttribute('id'), 'list');
  assert.equal(root.querySelector(':scope > li'), null);
  assert.equal(root.querySelector(':scope'), null);
  assert.equal(root.querySelectorAll(':scope').length, 0);
  assert.equal(d.querySelector('#list').querySelector(':scope > li.item').getAttribute('id'), 'a');
  assert.deepEqual(ids(d.querySelector('#list').querySelectorAll(':scope > li.card')), ['a', 'b', 'c']);
  assert.equal(d.querySelector(':scope').tagName, 'HTML');
  assert.equal(d.body.querySelector(':scope'), null);
});

test('detached subtree queries stay detached; document does not see them', () => {
  const d = buildTree();
  const ul = d.createElement('ul');
  ul.id = 'det-ul';
  const li = d.createElement('li');
  li.id = 'det-li';
  li.className = 'item card';
  ul.appendChild(li);
  assert.equal(ul.querySelector('li').getAttribute('id'), 'det-li');
  assert.deepEqual(ids(ul.querySelectorAll('.card')), ['det-li']);
  assert.equal(li.matches('ul li'), true);
  assert.equal(d.querySelector('#det-li'), null);
  assert.equal(d.getElementById('det-li'), null);
});

test('document fragment queries', () => {
  const d = buildTree();
  const frag = d.createDocumentFragment();
  const div = d.createElement('div');
  div.id = 'frag-div';
  div.className = 'card';
  frag.appendChild(div);
  assert.equal(frag.querySelector('.card').getAttribute('id'), 'frag-div');
  assert.deepEqual(ids(frag.querySelectorAll('div')), ['frag-div']);
  assert.equal(div.matches('div.card'), true);
  assert.equal(div.closest('div'), div);
});
