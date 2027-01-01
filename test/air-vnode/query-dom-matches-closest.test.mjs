import test from 'node:test';
import assert from 'node:assert/strict';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { SelectorSyntaxError, closestMatch } from '../../src/air-vnode/query.mjs';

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
    '<button id="btn-start" class="btn">start</button>',
  ].join('');
  return d;
}

test('matches evaluates ancestor combinators in the full tree context', () => {
  const d = buildTree();
  const li = d.querySelector('#a');
  assert.equal(li.matches('.item'), true);
  assert.equal(li.matches('ul li'), true);
  assert.equal(li.matches('#list > li'), true);
  assert.equal(li.matches('#root li'), true);
  assert.equal(li.matches('p li'), false);
  assert.equal(d.querySelector('#note').matches('#deep + p'), true);
  assert.equal(d.querySelector('#note').matches('ul + p'), false);
  // detached subtree: ancestors present on the node still count
  const ul = d.createElement('ul');
  const detLi = d.createElement('li');
  ul.appendChild(detLi);
  assert.equal(detLi.matches('ul li'), true);
  assert.equal(detLi.matches('div li'), false);
});

test('matches(:scope) targets the element itself', () => {
  const d = buildTree();
  assert.equal(d.querySelector('#a').matches(':scope'), true);
  assert.equal(d.querySelector('#root').matches(':scope'), true);
});

test('closest includes the element itself before walking ancestors', () => {
  const d = buildTree();
  const liA = d.querySelector('#a');
  assert.equal(liA.closest('.item'), liA);
  assert.equal(d.querySelector('#b').closest('.card').getAttribute('id'), 'b');
  assert.equal(d.querySelector('#b').closest('.item').getAttribute('id'), 'root');
  assert.equal(liA.closest('ul li'), liA);
  assert.equal(liA.closest('#list > li'), liA);
  assert.equal(d.querySelector('#deep-span').closest('div').getAttribute('id'), 'deep');
  assert.equal(liA.closest('*'), liA);
  assert.equal(d.querySelector('#b').closest('.nope'), null);
});

test('closest evaluates complex selectors against each ancestor candidate', () => {
  const d = buildTree();
  assert.equal(d.querySelector('#a').closest('.wrap > ul').getAttribute('id'), 'list');
  assert.equal(d.querySelector('#a').closest('.wrap'), d.querySelector('#root'));
  assert.equal(d.querySelector('#deep-span').closest('#root > div'), d.querySelector('#deep'));
  // complex selector whose left side lives above the candidate still matches the candidate
  assert.equal(d.querySelector('#a').closest('body li'), d.querySelector('#a'));
});

test('closest on the root element stops at the root (never the Document node)', () => {
  const d = buildTree();
  assert.equal(d.documentElement.closest('html'), d.documentElement);
  assert.equal(d.documentElement.closest('*'), d.documentElement);
  assert.equal(d.documentElement.closest('.nope'), null);
});

test('closest :scope binds to the call start element for the whole ancestor walk (WHATWG scoping root this)', () => {
  const d = buildTree();
  const liA = d.querySelector('#a');
  const deepSpan = d.querySelector('#deep-span');
  // :scope is the element closest() was called on, fixed for every candidate:
  // only the start element itself can match `:scope`; ancestors never do.
  assert.equal(liA.closest(':scope'), liA);
  assert.equal(deepSpan.closest(':scope'), deepSpan);
  assert.equal(deepSpan.closest(':scope > span'), null);
  // Discriminating shapes (M1023 review P2-1, resolved per WHATWG DOM):
  // the closest steps evaluate each candidate "using selector, element, and
  // scoping root this", so `:not(:scope)` is true for every ancestor candidate
  // (candidate !== this) and the FIRST ancestor (parent `ul`) wins. A
  // per-candidate binding (candidate as its own :scope, i.e. matches()
  // semantics) would return null here — these assertions fail under that
  // binding, pinning the spec binding. (The m583 suite pins the same binding
  // from the other side: `s.closest('div:scope') === null`.)
  assert.equal(liA.closest(':not(:scope)').getAttribute('id'), 'list');
  assert.equal(deepSpan.closest(':not(:scope)').getAttribute('id'), 'deep');
  // Compound shape: only the start element is :scope, so `div:scope` matches
  // no candidate when called from a span inside divs.
  assert.equal(deepSpan.closest('div:scope'), null);
  // matches() contrast: there the tested element IS the scoping root, so
  // `:not(:scope)` is false for every element.
  assert.equal(liA.matches(':not(:scope)'), false);
  assert.equal(d.querySelector('#list').matches(':not(:scope)'), false);
});

test('closestMatch helper uses the start-bound :scope and agrees with closest()', () => {
  const d = buildTree();
  const liA = d.querySelector('#a');
  const deepSpan = d.querySelector('#deep-span');
  const cases = [
    // Start-bound :scope (spec): first ancestor matches :not(:scope).
    [liA, ':not(:scope)', d.querySelector('#list')],
    [deepSpan, ':not(:scope)', d.querySelector('#deep')],
    [liA, ':scope', liA],
    [deepSpan, ':scope > span', null],
    [deepSpan, 'div:scope', null],
    [liA, '.item', liA],
    [d.querySelector('#b'), '.item', d.querySelector('#root')],
    [liA, 'ul li', liA],
    [liA, '#list > li', liA],
    [deepSpan, 'div', d.querySelector('#deep')],
    [d.querySelector('#b'), '#b, #a', d.querySelector('#b')],
  ];
  for (const [start, sel, expected] of cases) {
    assert.equal(closestMatch(start, sel), expected, `closestMatch(${sel})`);
    assert.equal(start.closest(sel), expected, `closest(${sel})`);
  }
  assert.throws(() => closestMatch(liA, '>>'), (e) => e instanceof SelectorSyntaxError);
});

test('invalid selectors throw SelectorSyntaxError from matches/closest/query*', () => {
  const d = buildTree();
  const li = d.querySelector('#a');
  for (const bad of ['>>', 'div >', '', '[data-n']) {
    assert.throws(() => li.matches(bad), (e) => e instanceof SelectorSyntaxError && e instanceof TypeError && e.code === 'ERR_SELECTOR_SYNTAX');
    assert.throws(() => li.closest(bad), (e) => e instanceof SelectorSyntaxError);
    assert.throws(() => d.querySelector(bad), (e) => e instanceof SelectorSyntaxError);
    assert.throws(() => d.querySelectorAll(bad), (e) => e instanceof SelectorSyntaxError);
    assert.throws(() => d.querySelector('#root').querySelector(bad), (e) => e instanceof SelectorSyntaxError);
  }
});

test('null/undefined selectors follow DOMString conversion (no empty-selector throw)', () => {
  const d = buildTree();
  const li = d.querySelector('#a');
  // String(null) === 'null' (a tag selector matching nothing), String(undefined) === 'undefined'.
  assert.equal(d.querySelector(null), null);
  assert.equal(d.querySelector(undefined), null);
  assert.deepEqual([...d.querySelectorAll(null)], []);
  assert.equal(li.matches(null), false);
  assert.equal(li.matches(undefined), false);
  assert.equal(li.closest(null), null);
  assert.equal(li.closest(undefined), null);
  assert.equal(li.matches('null'), false);
});
