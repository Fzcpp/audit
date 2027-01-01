import test from 'node:test';
import assert from 'node:assert/strict';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';

function setup() {
  const d = createVirtualDocument();
  const parent = d.createElement('div');
  parent.id = 'stage-parent';
  const stage = d.createElement('div');
  stage.id = 'stage';
  const a = d.createElement('span');
  a.id = 'a';
  const b = d.createElement('span');
  b.id = 'b';
  parent.appendChild(a);
  parent.appendChild(stage);
  parent.appendChild(b);
  d.body.appendChild(parent);
  const mk = (id) => {
    const el = d.createElement('div');
    el.id = id;
    return el;
  };
  const ids = (node) => node.childNodes.map((c) => c.id);
  return { d, parent, stage, a, b, mk, ids };
}

test('random-dice regression: stage.insertAdjacentElement("afterend", vignette) lands right after stage', () => {
  const { parent, stage, mk, ids } = setup();
  const vignette = mk('vignette');
  const ret = stage.insertAdjacentElement('afterend', vignette);
  assert.equal(ret, vignette);
  assert.deepEqual(ids(parent), ['a', 'stage', 'vignette', 'b']);
  assert.equal(vignette.parentNode, parent);
  assert.equal(vignette.previousSibling, stage);
  assert.equal(stage.nextSibling, vignette);
});

test('beforebegin inserts before node in parent and returns element', () => {
  const { parent, stage, mk, ids } = setup();
  const el = mk('new');
  assert.equal(stage.insertAdjacentElement('beforebegin', el), el);
  assert.deepEqual(ids(parent), ['a', 'new', 'stage', 'b']);
  assert.equal(el.parentNode, parent);
});

test('afterbegin inserts as first child', () => {
  const { stage, mk, d } = setup();
  const c1 = mk('c1');
  const c2 = mk('c2');
  stage.appendChild(c1);
  stage.appendChild(c2);
  const el = mk('new');
  assert.equal(stage.insertAdjacentElement('afterbegin', el), el);
  assert.deepEqual(stage.childNodes.map((c) => c.id), ['new', 'c1', 'c2']);
  assert.equal(el.parentNode, stage);
  // empty stage
  const empty = d.createElement('div');
  const el2 = mk('only');
  empty.insertAdjacentElement('afterbegin', el2);
  assert.deepEqual(empty.childNodes.map((c) => c.id), ['only']);
});

test('beforeend inserts as last child', () => {
  const { stage, mk } = setup();
  const c1 = mk('c1');
  stage.appendChild(c1);
  const el = mk('new');
  assert.equal(stage.insertAdjacentElement('beforeend', el), el);
  assert.deepEqual(stage.childNodes.map((c) => c.id), ['c1', 'new']);
  assert.equal(el.parentNode, stage);
});

test('afterend at end of parent appends at end', () => {
  const { parent, b, mk, ids } = setup();
  const el = mk('tail');
  b.insertAdjacentElement('afterend', el);
  assert.deepEqual(ids(parent), ['a', 'stage', 'b', 'tail']);
});

test('position is case-insensitive', () => {
  const { parent, stage, mk, ids } = setup();
  const el = mk('ci');
  stage.insertAdjacentElement('AfterEnd', el);
  assert.deepEqual(ids(parent), ['a', 'stage', 'ci', 'b']);
  const el2 = mk('ci2');
  stage.insertAdjacentElement('BEFOREBEGIN', el2);
  assert.deepEqual(ids(parent), ['a', 'ci2', 'stage', 'ci', 'b']);
  const el3 = mk('ci3');
  stage.insertAdjacentElement('BeforeEnd', el3);
  assert.equal(stage.childNodes.at(-1), el3);
});

test('detached beforebegin/afterend return null and do not insert', () => {
  const { d, mk } = setup();
  const lone = d.createElement('div');
  const el1 = mk('x1');
  assert.equal(lone.insertAdjacentElement('beforebegin', el1), null);
  assert.equal(el1.parentNode, null);
  const el2 = mk('x2');
  assert.equal(lone.insertAdjacentElement('afterend', el2), null);
  assert.equal(el2.parentNode, null);
  assert.equal(lone.childNodes.length, 0);
});

test('detached afterbegin/beforeend still insert into self', () => {
  const { d, mk } = setup();
  const lone = d.createElement('div');
  const el = mk('inside');
  assert.equal(lone.insertAdjacentElement('beforeend', el), el);
  assert.equal(el.parentNode, lone);
  const el2 = mk('first');
  assert.equal(lone.insertAdjacentElement('afterbegin', el2), el2);
  assert.deepEqual(lone.childNodes.map((c) => c.id), ['first', 'inside']);
});

test('invalid position throws TypeError and does not insert', () => {
  const { parent, stage, mk, ids } = setup();
  for (const pos of ['middle', '', 'before', 'after', 'begin', null, undefined]) {
    const el = mk('bad');
    assert.throws(() => stage.insertAdjacentElement(pos, el), TypeError);
    assert.equal(el.parentNode, null);
  }
  assert.deepEqual(ids(parent), ['a', 'stage', 'b']);
});

test('non-Element second arg throws TypeError', () => {
  const { d, stage, mk } = setup();
  const text = d.createTextNode('hi');
  for (const bad of [null, undefined, 'div', 42, {}, text, d.createDocumentFragment()]) {
    assert.throws(() => stage.insertAdjacentElement('beforeend', bad), TypeError, String(bad));
  }
  // valid element does not throw
  stage.insertAdjacentElement('beforeend', mk('ok'));
});

test('missing second arg throws TypeError', () => {
  const { stage } = setup();
  assert.throws(() => stage.insertAdjacentElement('beforeend'), TypeError);
});

test('moving existing child between positions detaches from old parent/position', () => {
  const { parent, stage, a, b, mk, ids } = setup();
  // move a (first child of parent) to after stage
  const ret = stage.insertAdjacentElement('afterend', a);
  assert.equal(ret, a);
  assert.deepEqual(ids(parent), ['stage', 'a', 'b']);
  assert.equal(a.parentNode, parent);
  assert.equal(parent.childNodes.filter((c) => c === a).length, 1);

  // move b into stage as beforeend, then to afterbegin
  stage.insertAdjacentElement('beforeend', b);
  assert.equal(b.parentNode, stage);
  assert.deepEqual(ids(parent), ['stage', 'a']);
  stage.insertAdjacentElement('afterbegin', b);
  assert.equal(stage.firstChild, b);
  assert.equal(stage.childNodes.filter((c) => c === b).length, 1);

  // move across different parents
  const other = mk('other-parent');
  const kid = mk('kid');
  other.appendChild(kid);
  stage.insertAdjacentElement('beforebegin', kid);
  assert.equal(kid.parentNode, parent);
  assert.equal(other.childNodes.length, 0);
  assert.deepEqual(ids(parent), ['kid', 'stage', 'a']);
});

test('inserting ancestor throws TypeError (via insertBefore/appendChild)', () => {
  const { parent, stage } = setup();
  assert.throws(() => stage.insertAdjacentElement('beforeend', parent), TypeError);
  assert.throws(() => stage.insertAdjacentElement('afterbegin', parent), TypeError);
});

test('insertAdjacentElement exists on element prototype surface', () => {
  const { stage } = setup();
  assert.equal(typeof stage.insertAdjacentElement, 'function');
});
