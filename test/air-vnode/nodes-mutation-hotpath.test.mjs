/**
 * M760: HOT2 nodes hot-path allocation/lookup reduction.
 *
 * Covers the `class` attribute / className / classList token handling and
 * `setPseudoState` hot paths in src/air-vnode/nodes.mjs:
 * - equal-token writes skip re-parsing while keeping `_cls` in place (live
 *   iterators stay valid) and still normalizing the `class` attribute;
 * - single-token strings bypass parseClassList;
 * - every mutating entry point still marks the expected DIRTY bits;
 * - `setPseudoState` never skips the PSEUDO_CLASS dirty enqueue when the
 *   requested state already matches, and keeps the `_pseudo` Set object;
 * - behaviour stays token-for-token equivalent to parseClassList.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { parseClassList } from '../../src/air-vnode/helpers.mjs';

function spyDirty(el) {
  const masks = [];
  const orig = el._enqueueDirty.bind(el);
  el._enqueueDirty = (mask) => { masks.push(mask); return orig(mask); };
  return masks;
}

test('setAttribute("class") with identical normalized tokens preserves _cls identity and live iterator', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.setAttribute('class', 'a b');
  const arr = el._cls;
  const it = el.classList[Symbol.iterator]();
  assert.equal(it.next().value, 'a');

  el.setAttribute('class', '  a   b  ');
  assert.equal(el._cls, arr);
  assert.deepEqual(el._cls, ['a', 'b']);
  assert.equal(el.getAttribute('class'), 'a b');
  assert.equal(it.next().value, 'b');
  assert.equal(it.next().done, true);
});

test('setAttribute("class") with exact same raw value skips reparsing and still enqueues ATTR|CLASS', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.setAttribute('class', 'a b');
  const arr = el._cls;
  const masks = spyDirty(el);

  el.setAttribute('class', 'a b');
  assert.equal(el._cls, arr);
  assert.deepEqual(el._cls, ['a', 'b']);
  assert.equal(el.getAttribute('class'), 'a b');
  assert.equal(masks.length, 1);
  assert.ok((masks[0] & DIRTY.ATTR) !== 0);
  assert.ok((masks[0] & DIRTY.CLASS) !== 0);
});

test('className setter with equal tokens keeps array identity; reordered tokens update in place', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.className = 'x y z';
  const arr = el._cls;

  el.className = 'x  y z';
  assert.equal(el._cls, arr);
  assert.deepEqual(el._cls, ['x', 'y', 'z']);
  assert.equal(el.getAttribute('class'), 'x y z');

  const handedOutBefore = el.classList[Symbol.iterator]();
  el.className = 'z x y';
  assert.equal(el._cls, arr);
  assert.deepEqual(el._cls, ['z', 'x', 'y']);
  assert.equal(el.getAttribute('class'), 'z x y');
  assert.equal(handedOutBefore.next().value, 'z');
});

test('className single-token fast path and empty/whitespace clearing', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.className = 'solo';
  const arr = el._cls;
  assert.deepEqual(el._cls, ['solo']);
  assert.equal(el.getAttribute('class'), 'solo');

  el.className = '  solo  ';
  assert.equal(el._cls, arr);
  assert.equal(el.getAttribute('class'), 'solo');

  el.className = 'other';
  assert.equal(el._cls, arr);
  assert.deepEqual(el._cls, ['other']);
  assert.equal(el.getAttribute('class'), 'other');

  el.className = '';
  assert.equal(el._cls, arr);
  assert.deepEqual(el._cls, []);
  assert.equal(el.getAttribute('class'), '');

  el.className = 'a b';
  el.className = ' \t\n\f\r ';
  assert.deepEqual(el._cls, []);
  assert.equal(el.getAttribute('class'), '');
});

test('classList.value setter normalizes like setAttribute and stays in place', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.classList.value = 'a a b';
  const arr = el._cls;
  assert.deepEqual(el._cls, ['a', 'b']);
  assert.equal(el.getAttribute('class'), 'a b');

  el.classList.value = ' b a ';
  assert.equal(el._cls, arr);
  assert.deepEqual(el._cls, ['b', 'a']);
  assert.equal(el.getAttribute('class'), 'b a');
});

test('classList add duplicate / remove missing do not mark dirty; real changes do', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.className = 'a b';
  const masks = spyDirty(el);

  el.classList.add('a', 'b');
  assert.equal(masks.length, 0);
  assert.equal(el.getAttribute('class'), 'a b');

  el.classList.remove('missing');
  assert.equal(masks.length, 0);
  assert.equal(el.getAttribute('class'), 'a b');

  el.classList.add('c');
  assert.equal(masks.length, 1);
  assert.ok((masks[0] & DIRTY.CLASS) !== 0);
  assert.equal(el.getAttribute('class'), 'a b c');

  el.classList.remove('a');
  assert.equal(masks.length, 2);
  assert.equal(el.getAttribute('class'), 'b c');
});

test('classList add/remove multi-token validation stays atomic (TypeError, no partial mutation)', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.className = 'a b';
  assert.throws(() => el.classList.add('c', 'bad token'), TypeError);
  assert.deepEqual([...el.classList], ['a', 'b']);
  assert.equal(el.getAttribute('class'), 'a b');

  assert.throws(() => el.classList.remove('a', ''), TypeError);
  assert.deepEqual([...el.classList], ['a', 'b']);
  assert.equal(el.getAttribute('class'), 'a b');
});

test('class attribute tokenization stays equivalent to parseClassList oracle', () => {
  const inputs = [
    '', ' ', '  a  ', 'a', 'a b', 'a a b', ' b a ', 'a\tb\nc\fd\re',
    'x y z x', 'a\u00a0b', '\u00a0lead', 'dup dup', 'one', 'two three',
  ];
  for (const input of inputs) {
    const doc = createVirtualDocument();
    const el = doc.createElement('div');
    el.setAttribute('class', input);
    const expected = parseClassList(input);
    assert.deepEqual(el._cls, expected, `oracle mismatch for ${JSON.stringify(input)}`);
    assert.equal(el.getAttribute('class'), expected.join(' '), `attr mismatch for ${JSON.stringify(input)}`);

    const viaClassName = doc.createElement('div');
    viaClassName.className = input;
    assert.deepEqual(viaClassName._cls, expected, `className oracle mismatch for ${JSON.stringify(input)}`);
    assert.equal(viaClassName.getAttribute('class'), expected.join(' '));

    const viaValue = doc.createElement('div');
    viaValue.classList.value = input;
    assert.deepEqual(viaValue._cls, expected, `classList.value oracle mismatch for ${JSON.stringify(input)}`);
  }
});

test('setPseudoState updates _pseudo in place and always enqueues DIRTY.PSEUDO_CLASS even on no-op', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  const set = el._pseudo;
  const masks = spyDirty(el);

  el.setPseudoState('hover', true);
  assert.equal(el._pseudo, set);
  assert.equal(el._pseudo.has('hover'), true);
  assert.equal(masks.length, 1);
  assert.ok((masks[0] & DIRTY.PSEUDO_CLASS) !== 0);

  el.setPseudoState('hover', true);
  assert.equal(el._pseudo, set);
  assert.equal(el._pseudo.has('hover'), true);
  assert.equal(masks.length, 2);
  assert.ok((masks[1] & DIRTY.PSEUDO_CLASS) !== 0);

  el.setPseudoState('hover', false);
  assert.equal(el._pseudo.has('hover'), false);
  assert.equal(masks.length, 3);
  assert.ok((masks[2] & DIRTY.PSEUDO_CLASS) !== 0);

  el.setPseudoState('hover', false);
  assert.equal(el._pseudo.has('hover'), false);
  assert.equal(masks.length, 4);
  assert.ok((masks[3] & DIRTY.PSEUDO_CLASS) !== 0);

  el.setPseudoState('active', true);
  el.setPseudoState('active', false);
  assert.deepEqual([...el._pseudo], []);
  assert.equal(masks.length, 6);
});

test('setPseudoState focus gate (owner document without focus) still short-circuits before mutation', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  const original = doc.hasFocus;
  doc.hasFocus = () => false;
  try {
    const masks = spyDirty(el);
    el.setPseudoState('focus', true);
    assert.equal(el._pseudo.has('focus'), false);
    assert.equal(masks.length, 0);
  } finally {
    doc.hasFocus = original;
  }
  const masks2 = spyDirty(el);
  el.setPseudoState('focus', true);
  assert.equal(el._pseudo.has('focus'), true);
  assert.equal(masks2.length, 1);
});

test('non-class setAttribute keeps coercion and ATTR dirty marking', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  const masks = spyDirty(el);
  el.setAttribute('data-x', 123);
  assert.equal(el.getAttribute('data-x'), '123');
  assert.equal(masks.length, 1);
  assert.ok((masks[0] & DIRTY.ATTR) !== 0);
  assert.equal(masks[0] & DIRTY.CLASS, 0);

  el.setAttribute('data-x', null);
  assert.equal(el.getAttribute('data-x'), '');
});
