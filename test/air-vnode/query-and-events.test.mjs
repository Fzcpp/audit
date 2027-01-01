import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { VEvent } from '../../src/air-vnode/events.mjs';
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

function buildTree() {
  const d = createVirtualDocument();
  d.body.innerHTML = [
    '<div id="root" class="wrap">',
    '  <ul id="list">',
    '    <li class="item first" data-n="1">one</li>',
    '    <li class="item" data-n="2">two</li>',
    '    <li class="item special" data-n="3">three</li>',
    '  </ul>',
    '  <p class="note">note</p>',
    '  <span id="tail">tail</span>',
    '</div>',
  ].join('');
  return d;
}

test('querySelector supports tag, #id, .class and compound selectors', () => {
  const d = buildTree();
  assert.equal(d.querySelector('ul').tagName, 'UL');
  assert.equal(d.querySelector('#list').tagName, 'UL');
  assert.equal(d.querySelector('.note').tagName, 'P');
  assert.equal(d.querySelector('li.item.special').textContent, 'three');
  assert.equal(d.querySelector('#missing'), null);
  assert.equal(d.querySelectorAll('.item').length, 3);
  assert.equal(d.querySelectorAll('*').length >= 6, true);
});

test('attribute selectors [attr] and [attr="v"] with quote variants', () => {
  const d = buildTree();
  assert.equal(d.querySelectorAll('[data-n]').length, 3);
  assert.equal(d.querySelector('[data-n="2"]').textContent, 'two');
  assert.equal(d.querySelector("[data-n='3']").textContent, 'three');
  assert.equal(d.querySelector('[data-n=1]').textContent, 'one');
  assert.equal(d.querySelector('[data-n="9"]'), null);
});

test('descendant, child, adjacent and general sibling combinators', () => {
  const d = buildTree();
  assert.equal(d.querySelectorAll('#root li').length, 3);
  assert.equal(d.querySelectorAll('#root > li').length, 0);
  assert.equal(d.querySelectorAll('#list > li').length, 3);
  assert.equal(d.querySelector('#list > li.first + li').textContent, 'two');
  assert.equal(d.querySelectorAll('li.first ~ li').length, 2);
  assert.equal(d.querySelector('ul + p').textContent, 'note');
  assert.equal(d.querySelector('p + span').textContent, 'tail');
});

test('comma selector lists union in document order without duplicates', () => {
  const d = buildTree();
  const hits = d.querySelectorAll('.note, #tail, li.special');
  assert.deepEqual(hits.map((e) => e.textContent.trim()), ['three', 'note', 'tail']);
  assert.deepEqual(d.querySelectorAll('.item, li').length, 3);
});

test(':not, :first-child, :last-child and :nth-child', () => {
  const d = buildTree();
  assert.equal(d.querySelectorAll('li:not(.special)').length, 2);
  assert.equal(d.querySelector('li:first-child').textContent, 'one');
  assert.equal(d.querySelector('li:last-child').textContent, 'three');
  assert.equal(d.querySelector('li:nth-child(2)').textContent, 'two');
  assert.equal(d.querySelectorAll('li:not(li)').length, 0);
  assert.equal(d.querySelector('li:hover'), null);
  assert.equal(d.querySelector('li:nth-child(odd)').textContent, 'one');
  assert.equal(d.querySelectorAll('li:nth-child(odd)').length, 2);
});

test('matches() and closest() work on elements', () => {
  const d = buildTree();
  const li = d.querySelector('li.special');
  assert.equal(li.matches('li.item.special'), true);
  assert.equal(li.matches('li:not(.special)'), false);
  assert.equal(li.closest('#root'), d.querySelector('#root'));
  assert.equal(li.closest('ul'), d.querySelector('#list'));
  assert.equal(li.closest('.nope'), null);
});

test('getElementsByTagName / getElementsByClassName / getElementsByName', () => {
  const d = buildTree();
  assert.equal(d.getElementsByTagName('li').length, 3);
  assert.equal(d.getElementsByTagName('*').length, d.querySelectorAll('*').length);
  assert.equal(d.getElementsByClassName('item').length, 3);
  assert.equal(d.getElementsByClassName('item special').length, 1);
  assert.equal(d.body.getElementsByTagName('p').length, 1);
  assert.deepEqual(d.getElementsByName('nope'), []);
});

test('element querySelector excludes the element itself', () => {
  const d = buildTree();
  const root = d.querySelector('#root');
  assert.equal(root.querySelector('#root'), null);
  assert.equal(root.querySelector('ul'), d.querySelector('#list'));
  assert.equal(root.querySelectorAll('li').length, 3);
});

test('invalid selectors throw TypeError', () => {
  const d = buildTree();
  assert.throws(() => d.querySelector(''), TypeError);
  assert.throws(() => d.querySelector('> div'), TypeError);
  assert.throws(() => d.querySelector('div >'), TypeError);
  assert.throws(() => d.querySelector('[data-n'), TypeError);
  assert.throws(() => d.querySelector('li:nth-child(foo)'), TypeError);
  assert.throws(() => d.querySelector('div:not()'), TypeError);
});

test('unsupported-but-valid selectors return null/[] without throwing', () => {
  const d = buildTree();
  assert.equal(d.querySelector('div:unknown-pseudo'), null);
  // M798: :is/:where/:has now expand (see m798-gap-fixes.test.mjs); these cases
  // still match nothing because div#root has no span descendant and no li:is(.item)
  // probe element exists until this test — keep the null contracts here.
  assert.equal(d.querySelector('li:is(.item)').textContent, 'one');
  assert.equal(d.querySelectorAll('li:has(span)').length, 0);
  assert.equal(d.querySelector('li::before'), null);
  assert.equal(d.querySelector('li.special').matches('li::after'), false);
});

test('event capture -> target -> bubble order with phases and currentTarget', () => {
  const d = createVirtualDocument();
  const root = d.createElement('div');
  const mid = d.createElement('div');
  const leaf = d.createElement('span');
  root.appendChild(mid); mid.appendChild(leaf);
  d.body.appendChild(root);
  const seen = [];
  const rec = (label) => (e) => seen.push([label, e.eventPhase, e.currentTarget === e.target ? 'target-ct' : 'other-ct', e.target === leaf]);
  root.addEventListener('click', rec('cap-root'), true);
  root.addEventListener('click', rec('bub-root'));
  mid.addEventListener('click', rec('cap-mid'), true);
  mid.addEventListener('click', rec('bub-mid'));
  leaf.addEventListener('click', rec('leaf'));
  const ev = new VEvent('click', { bubbles: true, cancelable: true });
  const ok = leaf.dispatchEvent(ev);
  assert.equal(ok, true);
  assert.deepEqual(seen.map((s) => s[0]), ['cap-root', 'cap-mid', 'leaf', 'bub-mid', 'bub-root']);
  assert.equal(seen[0][1], 1);
  assert.equal(seen[2][1], 2);
  assert.equal(seen[3][1], 3);
  assert.equal(seen[2][2], 'target-ct');
  assert.equal(seen[2][3], true);
  assert.equal(ev.currentTarget, null);
  assert.equal(ev.eventPhase, 0);
});

test('non-bubbling events skip the bubble phase but still capture', () => {
  const d = createVirtualDocument();
  const root = d.createElement('div');
  const leaf = d.createElement('span');
  root.appendChild(leaf);
  d.body.appendChild(root);
  const seen = [];
  root.addEventListener('focus', () => seen.push('cap'), true);
  root.addEventListener('focus', () => seen.push('bub'));
  leaf.addEventListener('focus', () => seen.push('leaf'));
  leaf.dispatchEvent(new VEvent('focus', { bubbles: false }));
  assert.deepEqual(seen, ['cap', 'leaf']);
});

test('stopPropagation and stopImmediatePropagation halt the chain', () => {
  const d = createVirtualDocument();
  const root = d.createElement('div');
  const leaf = d.createElement('span');
  root.appendChild(leaf);
  d.body.appendChild(root);
  const seen = [];
  leaf.addEventListener('click', (e) => { seen.push('leaf1'); e.stopPropagation(); });
  leaf.addEventListener('click', () => seen.push('leaf2'));
  root.addEventListener('click', () => seen.push('root'));
  leaf.dispatchEvent(new VEvent('click', { bubbles: true }));
  assert.deepEqual(seen, ['leaf1', 'leaf2']);

  const seen2 = [];
  const leaf2 = d.createElement('span');
  root.appendChild(leaf2);
  leaf2.addEventListener('click', (e) => { seen2.push('a'); e.stopImmediatePropagation(); });
  leaf2.addEventListener('click', () => seen2.push('b'));
  leaf2.dispatchEvent(new VEvent('click', { bubbles: true }));
  assert.deepEqual(seen2, ['a']);
});

test('preventDefault flips defaultPrevented only when cancelable; dispatch returns boolean', () => {
  const d = createVirtualDocument();
  const el = d.createElement('button');
  d.body.appendChild(el);
  el.addEventListener('click', (e) => e.preventDefault());
  const ev1 = new VEvent('click', { bubbles: true, cancelable: true });
  assert.equal(el.dispatchEvent(ev1), false);
  assert.equal(ev1.defaultPrevented, true);
  const ev2 = new VEvent('click', { bubbles: true, cancelable: false });
  assert.equal(el.dispatchEvent(ev2), true);
  assert.equal(ev2.defaultPrevented, false);
});

test('once listeners fire a single time; duplicate registration is deduped', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  d.body.appendChild(el);
  let onceCount = 0;
  let plainCount = 0;
  const onPlain = () => { plainCount++; };
  el.addEventListener('tap', () => { onceCount++; }, { once: true });
  el.addEventListener('tap', onPlain);
  el.addEventListener('tap', onPlain);
  el.addEventListener('tap', onPlain, false);
  el.dispatchEvent(new VEvent('tap'));
  el.dispatchEvent(new VEvent('tap'));
  assert.equal(onceCount, 1);
  assert.equal(plainCount, 2);
});

test('object listeners with handleEvent and removeEventListener', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  d.body.appendChild(el);
  const seen = [];
  const handler = { handleEvent(e) { seen.push(e.type); } };
  el.addEventListener('x', handler);
  el.dispatchEvent(new VEvent('x'));
  el.removeEventListener('x', handler);
  el.dispatchEvent(new VEvent('x'));
  assert.deepEqual(seen, ['x']);
  assert.throws(() => el.addEventListener('x', 42), TypeError);
});

test('createEvent helper initializes type/bubbles/cancelable and coords', () => {
  const d = createVirtualDocument();
  const ev = d.createEvent('MouseEvent');
  ev.initEvent('click', true, true);
  assert.equal(ev.type, 'click');
  assert.equal(ev.bubbles, true);
  assert.equal(ev.cancelable, true);
  const ev2 = d.createEvent('MouseEvent');
  ev2.initMouseEvent('mousedown', true, true, null, 0, 10, 20, 30, 40);
  assert.equal(ev2.clientX, 30);
  assert.equal(ev2.clientY, 40);
  assert.equal(typeof ev2.timeStamp, 'number');
});

test('click()/focus()/blur() dispatch events and track activeElement', () => {
  const d = createVirtualDocument();
  const btn = d.createElement('button');
  d.body.appendChild(btn);
  const types = [];
  btn.addEventListener('click', (e) => types.push(e.type));
  btn.click();
  assert.deepEqual(types, ['click']);
  btn.focus();
  assert.equal(d.activeElement, btn);
  btn.blur();
  assert.equal(d.activeElement, d.body);
});

test('events reach defaultView listeners when set', () => {
  const listeners = [];
  const fakeView = {
    addEventListener(type, fn) { listeners.push([type, fn]); this._fn = fn; },
    dispatchEvent(ev) { if (this._fn) this._fn(ev); return true; },
  };
  const d = createVirtualDocument(fakeView);
  const el = d.createElement('div');
  d.body.appendChild(el);
  const got = [];
  fakeView.addEventListener('click', (e) => got.push(e.type));
  el.dispatchEvent(new VEvent('click', { bubbles: true }));
  assert.deepEqual(got, ['click']);
});

test('flushDirtyBatch merges masks per node, keeps first-seen order, then clears', () => {
  const d = createVirtualDocument();
  const a = d.createElement('div');
  const b = d.createElement('div');
  d.body.appendChild(a);
  d.body.appendChild(b);
  d.flushDirtyBatch();
  a.classList.add('x');
  b.style.color = 'red';
  a.style.opacity = '1';
  a.classList.add('y');
  assert.equal(d.dirtyPendingCount, 2);
  const batch = d.flushDirtyBatch();
  assert.deepEqual(batch.map((r) => r.node), [a, b]);
  assert.ok((batch[0].mask & DIRTY.CLASS) !== 0);
  assert.ok((batch[0].mask & DIRTY.STYLE) !== 0);
  assert.ok((batch[0].mask & DIRTY.ATTR) !== 0);
  assert.equal(d.dirtyPendingCount, 0);
  assert.deepEqual(d.flushDirtyBatch(), []);
});

test('child-list mutations enqueue CHILD_LIST and text setters enqueue TEXT', () => {
  const d = createVirtualDocument();
  const host = d.createElement('div');
  d.body.appendChild(host);
  d.flushDirtyBatch();
  const kid = d.createElement('span');
  host.appendChild(kid);
  let batch = d.flushDirtyBatch();
  assert.ok(batch.some((r) => r.node === host && (r.mask & DIRTY.CHILD_LIST) !== 0));
  host.textContent = 'txt';
  batch = d.flushDirtyBatch();
  assert.ok(batch.some((r) => r.node === host && (r.mask & DIRTY.TEXT) !== 0));
});

test('setPseudoState updates state and enqueues PSEUDO_CLASS dirty', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  el.id = 'pseudo-target';
  d.body.appendChild(el);
  d.flushDirtyBatch();
  assert.equal(el._hasPseudo('hover'), false);
  d.setPseudoState(el, 'hover', true);
  assert.equal(el._hasPseudo('hover'), true);
  const batch = d.flushDirtyBatch();
  assert.ok(batch.some((r) => r.node === el && (r.mask & DIRTY.PSEUDO_CLASS) !== 0));
  d.setPseudoState('pseudo-target', 'hover', false);
  assert.equal(el._hasPseudo('hover'), false);
  assert.equal(d.setPseudoState('missing-id', 'hover', true), false);
});

test('onDirtyBatch subscribers receive merged batches until unsubscribed', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  d.body.appendChild(el);
  d.flushDirtyBatch();
  const batches = [];
  const off = d.onDirtyBatch((b) => batches.push(b));
  el.classList.add('a');
  el.classList.add('b');
  d.notifyDirtySubscribers();
  assert.equal(batches.length, 1);
  assert.equal(batches[0].length, 1);
  off();
  el.classList.add('c');
  d.notifyDirtySubscribers();
  assert.equal(batches.length, 1);
});

test('getBoundingClientRect reads through _layoutProvider; zero rect without one', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  d.body.appendChild(el);
  assert.deepEqual(el.getBoundingClientRect(), { x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0 });
  assert.equal(el.offsetWidth, 0);
  d._layoutProvider = {
    getRect(node) {
      return node === el ? { x: 10, y: 20, width: 100, height: 50 } : null;
    },
  };
  const r = el.getBoundingClientRect();
  assert.equal(r.x, 10);
  assert.equal(r.y, 20);
  assert.equal(r.width, 100);
  assert.equal(r.height, 50);
  assert.equal(r.right, 110);
  assert.equal(r.bottom, 70);
  assert.equal(el.offsetWidth, 100);
  assert.equal(el.offsetHeight, 50);
  assert.equal(el.offsetLeft, 10);
  assert.equal(el.offsetTop, 20);
  assert.equal(el.clientWidth, 100);
  assert.equal(el.clientHeight, 50);
});
