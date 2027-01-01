/**
 * M614 gap fixes: template inertness for document/wrapper queries + id index,
 * template removeChild/replaceChild delegation. Focus pairs evaluated and
 * deliberately kept bridge-owned (locked by the focus contract test below).
 * Deferred (see audit/out/undefined/report.md): table foster parenting,
 * live HTMLCollection, HTML self-close contract flip.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';

test('template content is inert for document and ancestor queries', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<template><span id="inert">x</span><b>y</b></template><div id="wrap"></div>';
  assert.equal(doc.getElementById('inert'), null);
  assert.equal(doc.querySelector('#inert'), null);
  assert.equal(doc.querySelector('span'), null);
  assert.equal(doc.querySelectorAll('span').length, 0);
  assert.equal(doc.querySelectorAll('b').length, 0);
  assert.equal(doc.getElementsByTagName('span').length, 0);
  assert.equal(doc.getElementsByClassName('q').length, 0);
  const wrap = doc.getElementById('wrap');
  wrap.innerHTML = '<template><i id="w-inert">z</i></template>';
  assert.equal(wrap.querySelector('i'), null);
  assert.equal(doc.getElementById('w-inert'), null);
  assert.equal(doc.querySelector('i'), null);
});

test('template scope and content view still reach template content', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<template><span id="inert">x</span></template>';
  const tpl = doc.querySelector('template');
  assert.equal(tpl.querySelector('span').textContent, 'x');
  assert.equal(tpl.querySelectorAll('span').length, 1);
  assert.equal(tpl.getElementsByTagName('span').length, 1);
  assert.equal(tpl.content.querySelector('span').textContent, 'x');
  assert.equal(tpl.content.getElementsByTagName('span').length, 1);
  // Template element itself stays visible/addressable from the document.
  assert.ok(doc.querySelector('template'));
  tpl.setAttribute('id', 'tpl-main');
  assert.equal(doc.getElementById('tpl-main'), tpl);
});

test('template content id set after mount stays out of the document index until moved out', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<template><span>x</span></template><div id="host"></div>';
  const tpl = doc.querySelector('template');
  const span = tpl.content.querySelector('span');
  span.setAttribute('id', 'late-inert');
  assert.equal(doc.getElementById('late-inert'), null);
  assert.equal(doc.querySelector('#late-inert'), null);
  doc.getElementById('host').appendChild(span);
  assert.equal(doc.getElementById('late-inert'), span);
  assert.equal(doc.querySelector('#late-inert'), span);
});

test('template removeChild and replaceChild delegate to the content view', () => {
  const doc = createVirtualDocument();
  const tpl = doc.createElement('template');
  tpl.innerHTML = '<span>a</span><span>b</span>';
  const first = tpl.content.childNodes[0];
  assert.equal(tpl.removeChild(first), first);
  assert.equal(tpl.content.childNodes.length, 1);
  const repl = doc.createElement('em');
  repl.textContent = 'r';
  const second = tpl.content.childNodes[0];
  assert.equal(tpl.replaceChild(repl, second), second);
  assert.equal(tpl.content.querySelector('em').textContent, 'r');
  // A non-content child still throws via the template itself.
  const stray = doc.createElement('span');
  assert.throws(() => tpl.removeChild(stray), TypeError);
});

test('focus()/blur() keep the non-bubbling contract (bridge owns focusin/focusout)', () => {
  // M614 evaluated adding focusin/focusout pairs in vnode focus()/blur(), then
  // reverted: air-input synthesizes pairs for bridge-driven focus and its
  // documented boundary (M581 tests) says external node.focus()/blur() add no
  // pair; emitting pairs here would double-fire on the bridge path. The
  // non-bubbling behavior is locked here so the decision stays explicit.
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<div id="outer"><input id="i1"></div>';
  const outer = doc.getElementById('outer');
  const i1 = doc.getElementById('i1');
  const log = [];
  i1.addEventListener('focus', () => log.push('focus'));
  i1.addEventListener('focusin', () => log.push('focusin'));
  i1.addEventListener('blur', () => log.push('blur'));
  i1.addEventListener('focusout', () => log.push('focusout'));
  outer.addEventListener('focusin', () => log.push('outer:focusin'));
  outer.addEventListener('focusout', () => log.push('outer:focusout'));
  i1.focus();
  assert.deepEqual(log, ['focus']);
  assert.equal(doc.activeElement, i1);
  i1.blur();
  assert.deepEqual(log, ['focus', 'blur']);
  assert.equal(doc.activeElement, doc.body);
});

test('template edge matrix: null/empty inputs stay safe', () => {
  const doc = createVirtualDocument();
  const tpl = doc.createElement('template');
  tpl.innerHTML = '<span id="x">1</span>';
  const span = tpl.content.querySelector('span');
  span.setAttribute('id', '');
  assert.equal(doc.getElementById('x'), null);
  tpl.innerHTML = null;
  assert.equal(tpl.content.childNodes.length, 0);
  assert.equal(doc.querySelector('span'), null);
  assert.equal(doc.querySelectorAll('span').length, 0);
});
