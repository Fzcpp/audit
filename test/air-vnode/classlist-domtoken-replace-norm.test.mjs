/**
 * M1040: replace(old, new) semantics + class attribute normalization.
 *
 * - replace returns false and mutates nothing when `old` is absent.
 * - replace returns true and substitutes in place (position kept) when
 *   present; when `new` already exists elsewhere the old token is simply
 *   removed (set order preserved, no duplicates).
 * - Both tokens are validated up front: an invalid token throws TypeError
 *   (the existing pinned contract) even when `old` is absent.
 * - The underlying `class` attribute is always the serialized token list
 *   joined by single spaces (parseClassList dedupes + splits on ASCII
 *   whitespace only), whatever path wrote it: setAttribute, className,
 *   classList.value, or any mutating classList method.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';

test('replace(old, new) with old absent returns false and changes nothing', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.className = 'a b';
  assert.equal(el.classList.replace('missing', 'z'), false);
  assert.deepEqual([...el.classList], ['a', 'b']);
  assert.equal(el.getAttribute('class'), 'a b');
});

test('replace(old, new) with old present swaps in place and returns true', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.className = 'a b c';
  assert.equal(el.classList.replace('b', 'z'), true);
  assert.deepEqual([...el.classList], ['a', 'z', 'c']);
  assert.equal(el.getAttribute('class'), 'a z c');
});

test('replace to an already-present token removes the old token without duplicating', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.className = 'a b c';
  assert.equal(el.classList.replace('a', 'c'), true);
  assert.deepEqual([...el.classList], ['b', 'c']);
  assert.equal(el.getAttribute('class'), 'b c');
  // Replacing a token with itself is a true-returning no-op.
  assert.equal(el.classList.replace('b', 'b'), true);
  assert.deepEqual([...el.classList], ['b', 'c']);
});

test('replace validates both tokens before looking up old', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.className = 'a';
  assert.throws(() => el.classList.replace('a', 'x y'), TypeError);
  assert.throws(() => el.classList.replace('missing', 'x y'), TypeError);
  assert.throws(() => el.classList.replace('', 'z'), TypeError);
  assert.throws(() => el.classList.replace('a', ''), TypeError);
  assert.deepEqual([...el.classList], ['a']);
  assert.equal(el.getAttribute('class'), 'a');
});

test('class attribute normalization: setAttribute collapses whitespace runs and dedupes', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.setAttribute('class', '  x   y  x\tz\n');
  assert.equal(el.getAttribute('class'), 'x y z');
  assert.equal(el.className, 'x y z');
  assert.deepEqual([...el.classList], ['x', 'y', 'z']);
});

test('class attribute normalization: className setter and classList.value serialize identically', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.className = '  m   n ';
  assert.equal(el.getAttribute('class'), 'm n');
  assert.equal(el.classList.value, 'm n');
  el.classList.value = '  p   q p ';
  assert.equal(el.getAttribute('class'), 'p q');
  assert.equal(el.className, 'p q');
  assert.deepEqual([...el.classList], ['p', 'q']);
  el.classList.value = '';
  assert.equal(el.classList.length, 0);
  assert.equal(el.getAttribute('class'), '');
  assert.equal(el.hasAttribute('class'), true);
});

test('class attribute normalization: NBSP is not a separator (ASCII whitespace only)', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.setAttribute('class', 'a\u00A0b  c');
  assert.deepEqual([...el.classList], ['a\u00A0b', 'c']);
  assert.equal(el.getAttribute('class'), 'a\u00A0b c');
});

test('mutating classList methods keep the class attribute serialized in sync', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.setAttribute('class', '  one   two ');
  el.classList.add('three');
  assert.equal(el.getAttribute('class'), 'one two three');
  el.classList.toggle('two', false);
  assert.equal(el.getAttribute('class'), 'one three');
  el.classList.replace('three', 'four');
  assert.equal(el.getAttribute('class'), 'one four');
  el.classList.remove('one', 'four');
  assert.equal(el.getAttribute('class'), '');
  assert.equal(el.hasAttribute('class'), true);
});
