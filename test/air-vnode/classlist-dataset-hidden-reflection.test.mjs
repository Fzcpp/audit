/**
 * M1289: vnode-reflect — air-vnode nodes (VElement defined in nodes.mjs):
 * classList force toggle, hidden property, and dataset reflection fidelity.
 *
 * Game code paths under test:
 *   el.classList.toggle('active', true) twice must add only once (className
 *   must never become 'active active'); toggle('active', false) removes even
 *   when absent without throwing; toggle('active') flips; duplicate/extra
 *   whitespace in class strings is normalized; el.hidden = true sets the
 *   hidden content attribute and el.hidden = false removes it; dataset
 *   camelCase keys reflect to data-kebab attributes and back.
 *
 * All elements are real virtual elements from createVirtualDocument()
 * (exported factory in src/air-vnode/document.mjs, which returns
 * VElement instances from nodes.mjs). Pure Node, no browser.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const previousInlineProvider = getInlineCoreAdapterProvider();
const v5CoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
  {},
);
const v5InlineAdapter = createInlineCoreAdapter({ exports: v5CoreInstance.exports, memory: v5CoreInstance.exports.memory });

before(() => {
  setInlineCoreAdapterProvider(v5InlineAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousInlineProvider);
});

function makeDiv() {
  return createVirtualDocument().createElement('div');
}

test('M1289: classList.toggle(token, true) twice adds only once (no "active active")', () => {
  const el = makeDiv();
  assert.equal(el.classList.toggle('active', true), true);
  assert.equal(el.classList.toggle('active', true), true);
  assert.equal(el.className, 'active');
  assert.equal(el.getAttribute('class'), 'active');
  assert.deepEqual([...el.classList], ['active']);
  assert.equal(el.classList.length, 1);
  assert.equal(el.classList.contains('active'), true);
});

test('M1289: classList.toggle(token, false) removes even when absent without throwing', () => {
  const el = makeDiv();
  // Absent: no throw, returns false, stays absent.
  assert.equal(el.classList.toggle('active', false), false);
  assert.equal(el.classList.contains('active'), false);
  assert.equal(el.className, '');
  // Present among other tokens: removes only that token.
  el.className = 'active keep';
  assert.equal(el.classList.toggle('active', false), false);
  assert.equal(el.classList.contains('active'), false);
  assert.equal(el.className, 'keep');
  assert.equal(el.getAttribute('class'), 'keep');
});

test('M1289: classList.toggle(token) without force flips presence and returns new state', () => {
  const el = makeDiv();
  assert.equal(el.classList.toggle('active'), true);
  assert.equal(el.classList.contains('active'), true);
  assert.equal(el.className, 'active');
  assert.equal(el.classList.toggle('active'), false);
  assert.equal(el.classList.contains('active'), false);
  assert.equal(el.className, '');
  assert.equal(el.classList.toggle('active'), true);
  assert.equal(el.getAttribute('class'), 'active');
});

test('M1289: per-frame game pattern toggle("hidden", !show) is stable (class, not hidden prop)', () => {
  const el = makeDiv();
  for (let frame = 0; frame < 3; frame++) {
    const show = false;
    el.classList.toggle('hidden', !show);
    assert.equal(el.className, 'hidden');
    assert.deepEqual([...el.classList], ['hidden']);
    assert.equal(el.getAttribute('class'), 'hidden');
    // The 'hidden' *class* is independent of the `hidden` IDL attribute.
    assert.equal(el.hidden, false);
    assert.equal(el.hasAttribute('hidden'), false);
  }
  for (let frame = 0; frame < 3; frame++) {
    const show = true;
    el.classList.toggle('hidden', !show);
    assert.equal(el.className, '');
    assert.equal(el.classList.contains('hidden'), false);
  }
});

test('M1289: duplicate spaces / duplicate tokens normalized via className and setAttribute', () => {
  const el = makeDiv();
  el.className = '  a   b  a  ';
  assert.equal(el.className, 'a b');
  assert.equal(el.getAttribute('class'), 'a b');
  assert.deepEqual([...el.classList], ['a', 'b']);

  el.setAttribute('class', '  x   y  x ');
  assert.equal(el.className, 'x y');
  assert.equal(el.getAttribute('class'), 'x y');
  assert.deepEqual([...el.classList], ['x', 'y']);
  assert.equal(el.classList.length, 2);

  // ASCII whitespace variants (tab/LF/FF/CR) are separators too.
  el.className = 'p\tq\nr\fs';
  assert.equal(el.className, 'p q r s');
  assert.deepEqual([...el.classList], ['p', 'q', 'r', 's']);
});

test('M1289: classList.add with duplicate tokens does not duplicate className', () => {
  const el = makeDiv();
  el.classList.add('a', 'a', 'b');
  el.classList.add('a');
  el.classList.add('b', 'c');
  assert.equal(el.className, 'a b c');
  assert.equal(el.getAttribute('class'), 'a b c');
  assert.equal(el.classList.length, 3);
});

test('M1289: hidden property reflects to content attribute in both directions', () => {
  const el = makeDiv();
  assert.equal(el.hidden, false);
  assert.equal(el.hasAttribute('hidden'), false);
  assert.equal(el.getAttribute('hidden'), null);

  el.hidden = true;
  assert.equal(el.hidden, true);
  assert.notEqual(el.getAttribute('hidden'), null);
  assert.equal(el.getAttribute('hidden'), '');
  assert.equal(el.hasAttribute('hidden'), true);

  el.hidden = false;
  assert.equal(el.hidden, false);
  assert.equal(el.getAttribute('hidden'), null);
  assert.equal(el.hasAttribute('hidden'), false);

  // Attribute -> property direction.
  el.setAttribute('hidden', '');
  assert.equal(el.hidden, true);
  el.removeAttribute('hidden');
  assert.equal(el.hidden, false);

  // Any present value counts as present for a boolean attribute.
  el.setAttribute('hidden', 'false');
  assert.equal(el.hidden, true);
  el.hidden = false;
  assert.equal(el.getAttribute('hidden'), null);
});

test('M1289: hidden setter coerces with Boolean()', () => {
  const el = makeDiv();
  el.hidden = 1;
  assert.equal(el.hidden, true);
  assert.equal(el.hasAttribute('hidden'), true);
  el.hidden = 0;
  assert.equal(el.hidden, false);
  assert.equal(el.hasAttribute('hidden'), false);
  el.hidden = 'false'; // non-empty string is truthy in JS
  assert.equal(el.hidden, true);
  assert.equal(el.hasAttribute('hidden'), true);
  el.hidden = '';
  assert.equal(el.hidden, false);
  assert.equal(el.hasAttribute('hidden'), false);
});

test('M1289: dataset.camelCase reflects to data-kebab attribute and back', () => {
  const el = makeDiv();
  el.dataset.fooBar = '1';
  assert.equal(el.getAttribute('data-foo-bar'), '1');
  assert.equal(el.dataset.fooBar, '1');

  el.dataset.mode = 'play';
  assert.equal(el.getAttribute('data-mode'), 'play');
  assert.equal(el.dataset.mode, 'play');

  el.dataset.fooBarBaz = '2';
  assert.equal(el.getAttribute('data-foo-bar-baz'), '2');
  assert.equal(el.dataset.fooBarBaz, '2');

  // Attribute -> dataset direction.
  el.setAttribute('data-foo-bar', '9');
  assert.equal(el.dataset.fooBar, '9');
  el.setAttribute('data-player-count', '4');
  assert.equal(el.dataset.playerCount, '4');

  // In-operator and enumeration agree with the attribute store.
  assert.equal('fooBar' in el.dataset, true);
  assert.equal('nope' in el.dataset, false);
  assert.deepEqual(Object.keys(el.dataset).sort(), ['fooBar', 'fooBarBaz', 'mode', 'playerCount']);
});

test('M1289: dataset writes coerce to string; delete removes the attribute', () => {
  const el = makeDiv();
  el.dataset.count = 42;
  assert.equal(el.getAttribute('data-count'), '42');
  assert.equal(el.dataset.count, '42');

  el.dataset.mode = '';
  assert.equal(el.getAttribute('data-mode'), '');
  assert.equal(el.hasAttribute('data-mode'), true);
  assert.equal(el.dataset.mode, '');

  delete el.dataset.count;
  assert.equal(el.getAttribute('data-count'), null);
  assert.equal(el.hasAttribute('data-count'), false);
  assert.equal(el.dataset.count, undefined);
});

test('M1289: clone preserves class token set, hidden state and dataset attributes', () => {
  const el = makeDiv();
  el.className = 'a b';
  el.hidden = true;
  el.dataset.fooBar = '1';

  const copy = el.cloneNode(true);
  assert.equal(copy.className, 'a b');
  assert.equal(copy.getAttribute('class'), 'a b');
  assert.equal(copy.hidden, true);
  assert.notEqual(copy.getAttribute('hidden'), null);
  assert.equal(copy.getAttribute('data-foo-bar'), '1');
  assert.equal(copy.dataset.fooBar, '1');

  // Clone token list is independent: mutating the clone does not touch source.
  copy.classList.add('z');
  assert.equal(el.className, 'a b');
  assert.equal(copy.className, 'a b z');
  copy.hidden = false;
  assert.equal(el.hidden, true);
});

test('M1289: force toggle coerces undefined as flip, other falsy/truthy as Boolean', () => {
  const el = makeDiv();
  assert.equal(el.classList.toggle('a', undefined), true);
  assert.equal(el.classList.toggle('a', undefined), false);
  assert.equal(el.classList.toggle('a', null), false);
  assert.equal(el.classList.toggle('a', 1), true);
  assert.equal(el.classList.toggle('a', 0), false);
  assert.equal(el.className, '');
});

test('M1289: classList.value setter normalizes duplicates and whitespace', () => {
  const el = makeDiv();
  el.classList.value = '  p  q p ';
  assert.equal(el.classList.value, 'p q');
  assert.equal(el.className, 'p q');
  assert.equal(el.getAttribute('class'), 'p q');
  assert.deepEqual([...el.classList], ['p', 'q']);
});
