import test from 'node:test';
import assert from 'node:assert/strict';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';

function setup() { return createVirtualDocument(); }

// M1033: pin document.createElement tagName normalization, createTextNode
// data coercion, getElementById tree-order/null/detached semantics, and
// Node.contains self/detached semantics — all through the document.mjs
// factory/query surface.

test('createElement uppercases tagName/nodeName for HTML elements regardless of input case', () => {
  const d = setup();
  for (const input of ['div', 'DIV', 'DiV', 'dIv']) {
    const el = d.createElement(input);
    assert.equal(el.tagName, 'DIV', `input ${input}`);
    assert.equal(el.nodeName, 'DIV');
    assert.equal(el.localName, 'div');
    assert.equal(el.namespaceURI, 'http://www.w3.org/1999/xhtml');
    assert.equal(el.ownerDocument, d);
  }
  const custom = d.createElement('my-element');
  assert.equal(custom.tagName, 'MY-ELEMENT');
  assert.equal(custom.localName, 'my-element');
});

test('createElement in an HTML document lowercases SVG-looking names (no SVG namespace)', () => {
  const d = setup();
  // Without a namespace, createElement('clipPath') is an HTML element whose
  // local name is the lowercased tag; only createElementNS(SVG_NS) preserves
  // camelCase. This pins the current layering so it cannot drift silently.
  const el = d.createElement('clipPath');
  assert.equal(el.localName, 'clippath');
  assert.equal(el.tagName, 'CLIPPATH');
  assert.equal(el.namespaceURI, 'http://www.w3.org/1999/xhtml');
  assert.equal(el._svgNamespace, false);
});

test('createElementNS with the SVG namespace preserves canonical camelCase tagName', () => {
  const d = setup();
  const SVG = 'http://www.w3.org/2000/svg';
  const clip = d.createElementNS(SVG, 'clipPath');
  assert.equal(clip.tagName, 'clipPath');
  assert.equal(clip.localName, 'clipPath');
  assert.equal(clip.namespaceURI, SVG);
  assert.equal(clip.ownerDocument, d);
  const upper = d.createElementNS(SVG, 'CLIPPATH');
  assert.equal(upper.tagName, 'CLIPPATH', 'createElementNS does not case-fold the qualified name');
  const xhtml = d.createElementNS('http://www.w3.org/1999/xhtml', 'DIV');
  assert.equal(xhtml.tagName, 'DIV');
  assert.equal(xhtml.localName, 'div');
  assert.equal(xhtml._svgNamespace, false);
});

test('createElement rejects empty/null/whitespace-containing names instead of silently making a <div>', () => {
  const d = setup();
  for (const bad of ['', null, undefined, 'div div', 'div>span', 'div/span', ' div']) {
    assert.throws(
      () => d.createElement(bad),
      (err) => err && err.name === 'InvalidCharacterError',
      `createElement(${String(bad)}) must throw InvalidCharacterError`,
    );
  }
  assert.throws(
    () => d.createElementNS('http://www.w3.org/2000/svg', ''),
    (err) => err && err.name === 'InvalidCharacterError',
  );
  // Valid names (including a hyphenated custom element) still work.
  assert.equal(d.createElement('div').tagName, 'DIV');
  assert.equal(d.createElement('my-el').tagName, 'MY-EL');
});

test('createElement/createElementNS still throw InvalidCharacterError when the host has no global DOMException', () => {
  const d = setup();
  const saved = globalThis.DOMException;
  assert.equal(typeof saved, 'function', 'test env provides DOMException to remove');
  delete globalThis.DOMException;
  try {
    assert.equal(globalThis.DOMException, undefined);
    for (const bad of ['', null, 'div div']) {
      assert.throws(
        () => d.createElement(bad),
        (err) => err && err.name === 'InvalidCharacterError' && err.name !== 'ReferenceError',
        `createElement(${String(bad)}) must throw InvalidCharacterError without a host DOMException`,
      );
    }
    assert.throws(
      () => d.createElementNS('http://www.w3.org/2000/svg', ''),
      (err) => err && err.name === 'InvalidCharacterError' && err.name !== 'ReferenceError',
      "createElementNS(SVG_NS, '') must throw InvalidCharacterError without a host DOMException",
    );
    // Valid names are unaffected by the missing global.
    assert.equal(d.createElement('div').tagName, 'DIV');
  } finally {
    globalThis.DOMException = saved;
  }
  assert.equal(globalThis.DOMException, saved, 'DOMException restored after the test');
});

test('createTextNode coerces data to a string (null/undefined become empty) and sets ownerDocument', () => {
  const d = setup();
  assert.equal(d.createTextNode('hi').data, 'hi');
  assert.equal(d.createTextNode('hi').nodeValue, 'hi');
  assert.equal(d.createTextNode(null).data, '');
  assert.equal(d.createTextNode(undefined).data, '');
  assert.equal(d.createTextNode(42).data, '42');
  assert.equal(d.createTextNode('').data, '');
  assert.equal(d.createTextNode('x').ownerDocument, d);
  assert.equal(d.createTextNode('x').nodeType, 3);
});

test('getElementById returns the first match in tree order when ids are duplicated', () => {
  const d = setup();
  const first = d.createElement('div'); first.setAttribute('id', 'dup');
  const second = d.createElement('div'); second.setAttribute('id', 'dup');
  d.body.appendChild(second);
  d.body.appendChild(first);
  assert.equal(d.getElementById('dup'), second, 'earlier in document order wins regardless of creation order');
  d.body.insertBefore(first, second);
  assert.equal(d.getElementById('dup'), first, 'after moving first ahead in the tree it wins');
});

test('getElementById uses pre-order (an ancestor beats its descendant with the same id)', () => {
  const d = setup();
  const outer = d.createElement('div'); outer.setAttribute('id', 'nest');
  const inner = d.createElement('div'); inner.setAttribute('id', 'nest');
  outer.appendChild(inner);
  d.body.appendChild(outer);
  assert.equal(d.getElementById('nest'), outer);
});

test('getElementById returns null (never undefined) for missing, empty, and nullish ids', () => {
  const d = setup();
  const e = d.createElement('div'); e.setAttribute('id', 'present');
  d.body.appendChild(e);
  assert.equal(d.getElementById('present'), e);
  assert.equal(d.getElementById('nope'), null);
  assert.equal(d.getElementById(''), null);
  assert.equal(d.getElementById(null), null);
  assert.equal(d.getElementById(undefined), null);
  assert.notEqual(d.getElementById('nope'), undefined);
});

test('getElementById stringifies non-string arguments', () => {
  const d = setup();
  const e = d.createElement('div'); e.setAttribute('id', '42');
  d.body.appendChild(e);
  assert.equal(d.getElementById(42), e);
  const o = d.createElement('div'); o.setAttribute('id', 'obj-id');
  d.body.appendChild(o);
  assert.equal(d.getElementById({ toString: () => 'obj-id' }), o);
});

test('getElementById id matching is case-sensitive', () => {
  const d = setup();
  const e = d.createElement('div'); e.setAttribute('id', 'CaseID');
  d.body.appendChild(e);
  assert.equal(d.getElementById('CaseID'), e);
  assert.equal(d.getElementById('caseid'), null);
  assert.equal(d.getElementById('CASEID'), null);
});

test('an element with an empty-string id is never returned by getElementById', () => {
  const d = setup();
  const e = d.createElement('div'); e.setAttribute('id', '');
  d.body.appendChild(e);
  assert.equal(e.getAttribute('id'), '');
  assert.equal(d.getElementById(''), null);
});

test('getElementById does not resolve detached elements (never attached, or removed)', () => {
  const d = setup();
  const detached = d.createElement('div'); detached.setAttribute('id', 'detached');
  assert.equal(d.getElementById('detached'), null, 'created-but-detached element is invisible');
  const host = d.createElement('div');
  const kid = d.createElement('span'); kid.setAttribute('id', 'detached-kid');
  host.appendChild(kid);
  assert.equal(d.getElementById('detached-kid'), null, 'child of a detached subtree is invisible');
  d.body.appendChild(host);
  assert.equal(d.getElementById('detached-kid'), kid, 'visible once connected');
  host.remove();
  assert.equal(d.getElementById('detached-kid'), null, 'invisible again after removal');
  d.body.appendChild(host);
  assert.equal(d.getElementById('detached-kid'), kid, 'visible again after re-attachment');
});

test('getElementById tracks id attribute changes on connected elements', () => {
  const d = setup();
  const e = d.createElement('div');
  d.body.appendChild(e);
  e.setAttribute('id', 'before');
  assert.equal(d.getElementById('before'), e);
  e.setAttribute('id', 'after');
  assert.equal(d.getElementById('before'), null, 'old id no longer resolves');
  assert.equal(d.getElementById('after'), e, 'new id resolves');
  e.removeAttribute('id');
  assert.equal(d.getElementById('after'), null);
});

test('id assigned while detached resolves only after the element is connected', () => {
  const d = setup();
  const e = d.createElement('div');
  e.setAttribute('id', 'late-id');
  assert.equal(d.getElementById('late-id'), null);
  d.body.appendChild(e);
  assert.equal(d.getElementById('late-id'), e);
});

test('contains(): a node contains itself, and a detached root contains its descendants', () => {
  const d = setup();
  const root = d.createElement('div');
  const mid = d.createElement('div');
  const leaf = d.createElement('span');
  mid.appendChild(leaf);
  root.appendChild(mid);
  assert.equal(root.contains(root), true, 'node.contains(node) === true (detached root)');
  assert.equal(mid.contains(mid), true);
  assert.equal(leaf.contains(leaf), true);
  assert.equal(root.contains(leaf), true, 'detached root contains its descendants');
  assert.equal(leaf.contains(root), false);
  assert.equal(root.contains(null), false);
  assert.equal(root.contains(d.createElement('div')), false, 'unrelated detached node is not contained');
});

test('contains(): document contains connected nodes but not detached ones', () => {
  const d = setup();
  const attached = d.createElement('div');
  d.body.appendChild(attached);
  assert.equal(d.contains(d), true);
  assert.equal(d.contains(attached), true);
  assert.equal(d.contains(d.body), true);
  const detached = d.createElement('div');
  const detachedKid = d.createElement('span');
  detached.appendChild(detachedKid);
  assert.equal(d.contains(detached), false);
  assert.equal(d.contains(detachedKid), false);
  assert.equal(detached.isConnected, false);
  assert.equal(attached.isConnected, true);
});

test('contains() on a fragment tracks its (current) children', () => {
  const d = setup();
  const frag = d.createDocumentFragment();
  assert.equal(frag.contains(frag), true);
  const e = d.createElement('div'); e.setAttribute('id', 'frag-contains');
  frag.appendChild(e);
  assert.equal(frag.contains(e), true);
  const host = d.createElement('div');
  d.body.appendChild(host);
  host.appendChild(frag);
  assert.equal(frag.childNodes.length, 0);
  assert.equal(frag.contains(e), false, 'after insertion the emptied fragment no longer contains the moved child');
  assert.equal(host.contains(e), true);
});
