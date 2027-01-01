/**
 * M1040: DOMTokenList add/remove with multiple tokens are atomic per spec:
 * every token is validated before any mutation, so an invalid (empty or
 * whitespace-containing) token throws the existing contract error (TypeError
 * from validateClassToken) and leaves the token set AND the serialized
 * `class` attribute untouched — no partial mutation, no stale attribute.
 * Error type matches the pinned existing tests (nodes.test.mjs,
 * m633-gap-fixes.test.mjs, m664-gap-fixes.test.mjs all expect TypeError).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';

test('add("a", "b") adds all tokens in order and dedupes within the call', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.classList.add('a', 'b');
  assert.deepEqual([...el.classList], ['a', 'b']);
  el.classList.add('c', 'a', 'd', 'b');
  assert.deepEqual([...el.classList], ['a', 'b', 'c', 'd']);
  assert.equal(el.getAttribute('class'), 'a b c d');
  el.classList.add('a', 'a');
  assert.deepEqual([...el.classList], ['a', 'b', 'c', 'd']);
});

test('remove("a", "b") removes all listed tokens; absent tokens are ignored', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.className = 'a b c d';
  el.classList.remove('a', 'c', 'missing');
  assert.deepEqual([...el.classList], ['b', 'd']);
  assert.equal(el.getAttribute('class'), 'b d');
  el.classList.remove('b', 'd');
  assert.deepEqual([...el.classList], []);
  assert.equal(el.getAttribute('class'), '');
});

test('add with an invalid token anywhere throws TypeError and mutates nothing', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.className = 'base';
  assert.throws(() => el.classList.add('new1', '', 'new2'), TypeError);
  assert.deepEqual([...el.classList], ['base']);
  assert.equal(el.className, 'base');
  assert.equal(el.getAttribute('class'), 'base');
  assert.equal(el.classList.contains('new1'), false);
  assert.equal(el.classList.contains('new2'), false);
  // Invalid first token: also nothing added.
  assert.throws(() => el.classList.add('x y', 'new1'), TypeError);
  assert.deepEqual([...el.classList], ['base']);
});

test('remove with an invalid token anywhere throws TypeError and mutates nothing', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.className = 'a b c';
  assert.throws(() => el.classList.remove('a', 'x y', 'c'), TypeError);
  assert.deepEqual([...el.classList], ['a', 'b', 'c']);
  assert.equal(el.className, 'a b c');
  assert.equal(el.getAttribute('class'), 'a b c');
  assert.throws(() => el.classList.remove(''), TypeError);
  assert.deepEqual([...el.classList], ['a', 'b', 'c']);
});

test('add()/remove() with no arguments are no-ops', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.className = 'a';
  el.classList.add();
  el.classList.remove();
  assert.deepEqual([...el.classList], ['a']);
  assert.equal(el.getAttribute('class'), 'a');
});

test('failed atomic add does not enqueue a half-applied class change', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  doc.flushDirtyBatch();
  assert.throws(() => el.classList.add('good', 'bad token'), TypeError);
  const batch = doc.flushDirtyBatch();
  const rec = batch.find((r) => r.node === el);
  // No mutation and no dirty record for the failed call: neither the token
  // set nor its serialized attribute moved (attribute absent reads null,
  // matching the never-created class attribute).
  assert.equal(el.classList.contains('good'), false);
  assert.equal(el.classList.length, 0);
  assert.equal(el.getAttribute('class'), null);
  assert.equal(el.className, '');
  assert.ok(!rec || (rec.mask & DIRTY.CLASS) === 0, 'failed add must not mark CLASS dirty');
});
