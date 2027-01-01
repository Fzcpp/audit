/**
 * M1040: DOMTokenList live sync with the `class` attribute.
 *
 * item(i), indexed access `[i]`, `length`, and the iterators
 * (Symbol.iterator / entries / keys / values / forEach) are views over the
 * live token set: writing the attribute via setAttribute / className /
 * classList.value, or removing it, is immediately visible — including
 * through an iterator created before the mutation (the underlying array
 * iterator reads the live array; `value = ...` replaces the array object,
 * so the mutation path must update the SAME array in place for held
 * iterators to stay live). Fresh reads always reflect current tokens.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';

test('item(i) / [i] / length / value / toString track setAttribute("class", ...) writes', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.className = 'a b';
  assert.equal(el.classList.item(0), 'a');
  assert.equal(el.classList[1], 'b');
  assert.equal(el.classList.length, 2);
  el.setAttribute('class', 'c d e');
  assert.equal(el.classList.item(0), 'c');
  assert.equal(el.classList.item(2), 'e');
  assert.equal(el.classList.item(3), null);
  assert.equal(el.classList[0], 'c');
  assert.equal(el.classList.length, 3);
  assert.equal(el.classList.value, 'c d e');
  assert.equal(String(el.classList), 'c d e');
  assert.deepEqual([...el.classList], ['c', 'd', 'e']);
});

test('item(i) / [i] / length track className and classList.value writes', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.className = 'one two';
  assert.equal(el.classList[0], 'one');
  el.className = 'three';
  assert.equal(el.classList[0], 'three');
  assert.equal(el.classList[1], undefined);
  assert.equal(el.classList.length, 1);
  el.classList.value = 'four five';
  assert.equal(el.classList.item(1), 'five');
  assert.equal(el.classList.length, 2);
  assert.deepEqual([...el.classList], ['four', 'five']);
});

test('removeAttribute("class") empties every live view', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.className = 'a b';
  el.removeAttribute('class');
  assert.equal(el.classList.length, 0);
  assert.equal(el.classList.item(0), null);
  assert.equal(el.classList[0], undefined);
  assert.deepEqual([...el.classList], []);
  assert.equal(el.classList.value, '');
  assert.equal(el.hasAttribute('class'), false);
  assert.equal(el.classList.contains('a'), false);
});

test('held Symbol.iterator stays live across setAttribute / className / value writes', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.className = 'live';
  const viaAttr = el.classList[Symbol.iterator]();
  el.setAttribute('class', 'changed other');
  assert.deepEqual([...viaAttr], ['changed', 'other']);
  const viaClassName = el.classList[Symbol.iterator]();
  el.className = 'renamed';
  assert.deepEqual([...viaClassName], ['renamed']);
  const viaValue = el.classList[Symbol.iterator]();
  el.classList.value = 'v1 v2 v3';
  assert.deepEqual([...viaValue], ['v1', 'v2', 'v3']);
  const viaRemove = el.classList[Symbol.iterator]();
  el.removeAttribute('class');
  assert.deepEqual([...viaRemove], []);
});

test('held entries()/values()/keys() iterators are live views across mutations', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.className = 'x a b';
  const entries = el.classList.entries();
  el.classList.add('z');
  assert.deepEqual([...entries], [[0, 'x'], [1, 'a'], [2, 'b'], [3, 'z']]);
  const values = el.classList.values();
  el.classList.remove('z');
  assert.deepEqual([...values], ['x', 'a', 'b']);
  const keys = el.classList.keys();
  el.setAttribute('class', 'only');
  assert.deepEqual([...keys], [0]);
});

test('forEach visits a snapshot batch but the list itself stays live afterwards', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.className = 'a b c';
  const seen = [];
  el.classList.forEach((token, index, list) => {
    seen.push([token, index, list === el.classList]);
    el.classList.remove(token);
  });
  // forEach iterates the snapshot taken at call time (documented behavior
  // pinned by review-round2), so every token is visited exactly once.
  assert.deepEqual(seen, [['a', 0, true], ['b', 1, true], ['c', 2, true]]);
  assert.deepEqual([...el.classList], []);
  el.classList.add('back');
  assert.deepEqual([...el.classList], ['back']);
});

test('spread / for-of after each attribute mutation reflect the new token set', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  const spell = () => [...el.classList].join('|');
  el.setAttribute('class', 's1');
  assert.equal(spell(), 's1');
  el.classList.add('s2');
  assert.equal(spell(), 's1|s2');
  el.className = 'n1 n2';
  assert.equal(spell(), 'n1|n2');
  el.classList.value = 'v1';
  assert.equal(spell(), 'v1');
  el.removeAttribute('class');
  assert.equal(spell(), '');
});
