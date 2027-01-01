import test from 'node:test';
import assert from 'node:assert/strict';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';

function labels(host) {
  return host.childNodes.map((n) => (n.nodeType === 1 ? n.id : n.data));
}
function buildABC() {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="host"><span id="a"></span><span id="b"></span><span id="c"></span></div>';
  const host = d.getElementById('host');
  return { d, host, a: d.getElementById('a'), b: d.getElementById('b'), c: d.getElementById('c') };
}

test('P2-1(d) b.replaceWith(c, b) keeps argument order [a,b,c] -> a,c,b', () => {
  const { host, b, c } = buildABC();
  b.replaceWith(c, b);
  assert.deepEqual(labels(host), ['a', 'c', 'b']);
  assert.equal(b.parentNode, host);
  assert.equal(c.nextSibling, b);
});

test('P2-1(d) a.replaceWith(b, c) replaces a keeping [b,c] order', () => {
  const { host, a, b, c } = buildABC();
  a.replaceWith(b, c);
  assert.deepEqual(labels(host), ['b', 'c']);
  assert.equal(a.parentNode, null);
});

test('P2-1(d) b.before(b, c) keeps a,b,c', () => {
  const { host, b, c } = buildABC();
  b.before(b, c);
  assert.deepEqual(labels(host), ['a', 'b', 'c']);
});

test("P2-1(d) a.before(a, 'T') gives a,T,b,c", () => {
  const { host, a } = buildABC();
  a.before(a, 'T');
  assert.deepEqual(labels(host), ['a', 'T', 'b', 'c']);
});

test("P2-1(d) host.prepend('T', b) gives T,b,a,c", () => {
  const { host, a, b, c } = buildABC();
  host.prepend('T', b);
  assert.deepEqual(labels(host), ['T', 'b', 'a', 'c']);
  assert.equal(a.parentNode, host);
  assert.equal(c.parentNode, host);
});

test('P2-1(d) append ordering with sibling element + text + element', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="host"><span id="a"></span></div><div id="other"><span id="x"></span></div>';
  const host = d.getElementById('host');
  const x = d.getElementById('x');
  const y = d.createElement('span');
  y.id = 'y';
  host.append(x, 'T', y);
  assert.deepEqual(labels(host), ['a', 'x', 'T', 'y']);
  assert.equal(d.getElementById('other').childNodes.length, 0);
});

test("P2-1(d) after(c, 'T', a) moves next siblings after c in argument order", () => {
  const { host, a, c } = buildABC();
  c.after('T', a);
  assert.deepEqual(labels(host), ['b', 'c', 'T', 'a']);
});

test('P2-1(d) prepend(a, c) on [a,b,c] -> a,c,b', () => {
  const { host, a, c } = buildABC();
  host.prepend(a, c);
  assert.deepEqual(labels(host), ['a', 'c', 'b']);
});

test('P2-1(d) c.before(a, b) reorders previous siblings before c', () => {
  const { host, a, b, c } = buildABC();
  c.before(a, b);
  assert.deepEqual(labels(host), ['a', 'b', 'c']);
});

test('P2-1(d) single-arg replaceWith(self) and replaceWith() semantics', () => {
  const { host, b } = buildABC();
  b.replaceWith(b);
  assert.deepEqual(labels(host), ['a', 'b', 'c']);
  b.replaceWith();
  assert.deepEqual(labels(host), ['a', 'c']);
  assert.equal(b.parentNode, null);
});

test('P2-1(d) replaceChildren() with sibling node keeps node, drops others', () => {
  const { host, b } = buildABC();
  host.replaceChildren(b);
  assert.deepEqual(labels(host), ['b']);
  host.replaceChildren('only');
  assert.deepEqual(labels(host), ['only']);
  host.replaceChildren();
  assert.deepEqual(labels(host), []);
});

test('P2-1(d) a.after(a, b) keeps order a,b,c', () => {
  const { host, a, b } = buildABC();
  a.after(a, b);
  assert.deepEqual(labels(host), ['a', 'b', 'c']);
});

test('P2-1(d) inserting an ancestor throws before mutating any argument node', () => {
  const { host, a } = buildABC();
  const x = a.ownerDocument.createElement('span');
  x.id = 'x';
  assert.throws(() => host.replaceChildren(x, host), TypeError);
  assert.deepEqual(labels(host), ['a', 'b', 'c']);
  assert.equal(x.parentNode, null);
  assert.equal(host.parentNode.nodeType, 1);
});

function buildNumericId() {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="123" class="a x"><span id="456"></span></div><div id="1234"></div>';
  return d;
}
const HEX_ID_123 = '#\\31 23';

test('P2-2 hex escape with trailing space matches numeric id 123', () => {
  const d = buildNumericId();
  assert.equal(d.querySelector(HEX_ID_123).id, '123');
  assert.equal(d.querySelectorAll(HEX_ID_123).length, 1);
  assert.equal(d.getElementById('123').matches(HEX_ID_123), true);
  assert.equal(d.getElementById('1234').matches(HEX_ID_123), false);
});

test('P2-2 hex escape in compound #\\31 23.a matches id+class', () => {
  const d = buildNumericId();
  assert.equal(d.querySelector(HEX_ID_123 + '.a').id, '123');
  assert.equal(d.querySelectorAll(HEX_ID_123 + '.x').length, 1);
  assert.equal(d.querySelectorAll(HEX_ID_123 + '.nope').length, 0);
  assert.equal(d.getElementById('123').matches(HEX_ID_123 + '.a'), true);
});

test('P2-2 hex escape with other terminators (#\\31 23 with tab/newline and 6-digit form)', () => {
  const d = buildNumericId();
  assert.equal(d.querySelector('#\\31\t23').id, '123');
  assert.equal(d.querySelector('#\\31\n23').id, '123');
  assert.equal(d.querySelector('#\\00003123').id, '123');
});

test('P2-2 hex escape inside class and descendant combinators', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div class="1a"><span id="456"></span></div><div class="1a 23"></div>';
  assert.equal(d.querySelector('.\\31 a').getAttribute('class'), '1a');
  const inner = d.querySelector('#\\34 56');
  assert.equal(inner.id, '456');
  assert.equal(d.getElementById('456').matches('#\\34 56'), true);
  assert.equal(d.querySelectorAll('div #\\34 56').length, 1);
  assert.equal(d.querySelectorAll('div > #\\34 56').length, 1);
});

test('P2-2 invalid selector still throws SelectorSyntaxError', () => {
  const d = buildNumericId();
  assert.throws(() => d.querySelector('#\\31 23 >'), TypeError);
  assert.throws(() => d.querySelector('#'), TypeError);
  assert.throws(() => d.querySelector('.'), TypeError);
  assert.throws(() => d.querySelector('> #\\31 23'), TypeError);
});
