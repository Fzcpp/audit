/**
 * M1040: DOMTokenList `toggle(token, force)` must honor an explicit force.
 * Games call `el.classList.toggle("hidden", !isVisible)` every frame; if the
 * force argument were ignored the class would flip every frame. Repeated
 * forced calls must be idempotent and return the final presence boolean;
 * an unforced call flips. Non-boolean force values coerce with Boolean(),
 * except `undefined`, which means "no force supplied" (WebIDL optional arg).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';

test('toggle(token, true) is idempotent across repeated calls and returns true', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  for (let frame = 0; frame < 5; frame += 1) {
    assert.equal(el.classList.toggle('hidden', true), true, `frame ${frame}`);
    assert.deepEqual([...el.classList], ['hidden']);
    assert.equal(el.getAttribute('class'), 'hidden');
    assert.equal(el.classList.length, 1);
  }
});

test('toggle(token, false) is idempotent when absent and removes when present', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  for (let frame = 0; frame < 5; frame += 1) {
    assert.equal(el.classList.toggle('hidden', false), false, `frame ${frame}`);
    assert.deepEqual([...el.classList], []);
  }
  el.classList.add('hidden');
  assert.equal(el.classList.toggle('hidden', false), false);
  assert.equal(el.classList.contains('hidden'), false);
  assert.equal(el.getAttribute('class'), '');
  assert.equal(el.hasAttribute('class'), true);
});

test('per-frame visibility pattern: toggle("hidden", !visible) never flickers on stable input', () => {
  const doc = createVirtualDocument();
  const menu = doc.createElement('div');
  menu.id = 'menu';
  // Visible for 5 frames: force=false every frame keeps `hidden` absent.
  for (let frame = 0; frame < 5; frame += 1) {
    const isVisible = true;
    assert.equal(menu.classList.toggle('hidden', !isVisible), false);
    assert.equal(menu.classList.contains('hidden'), false);
  }
  // Hidden for 5 frames: force=true every frame keeps `hidden` present.
  for (let frame = 0; frame < 5; frame += 1) {
    const isVisible = false;
    assert.equal(menu.classList.toggle('hidden', !isVisible), true);
    assert.equal(menu.classList.contains('hidden'), true);
  }
  // Back to visible: a single forced call lands on the stable state.
  assert.equal(menu.classList.toggle('hidden', false), false);
  assert.equal(menu.classList.contains('hidden'), false);
});

test('toggle(token) without force flips presence and returns the new state', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  assert.equal(el.classList.toggle('active'), true);
  assert.equal(el.classList.contains('active'), true);
  assert.equal(el.classList.toggle('active'), false);
  assert.equal(el.classList.contains('active'), false);
  assert.equal(el.classList.toggle('active'), true);
  assert.deepEqual([...el.classList], ['active']);
});

test('toggle coerces non-boolean force with Boolean(); undefined means flip', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.className = 'x';
  assert.equal(el.classList.toggle('x', 0), false);
  assert.equal(el.classList.contains('x'), false);
  assert.equal(el.classList.toggle('x', ''), false);
  assert.equal(el.classList.toggle('x', null), false);
  assert.equal(el.classList.toggle('x', 1), true);
  assert.equal(el.classList.contains('x'), true);
  assert.equal(el.classList.toggle('x', 'yes'), true);
  // Explicit undefined is "force not supplied": it flips.
  assert.equal(el.classList.toggle('x', undefined), false);
  assert.equal(el.classList.toggle('x', undefined), true);
  assert.deepEqual([...el.classList], ['x']);
});

test('forced toggle does not disturb other tokens or their order', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.className = 'keep hidden other';
  assert.equal(el.classList.toggle('hidden', true), true);
  assert.deepEqual([...el.classList], ['keep', 'hidden', 'other']);
  assert.equal(el.classList.toggle('hidden', false), false);
  assert.deepEqual([...el.classList], ['keep', 'other']);
  assert.equal(el.getAttribute('class'), 'keep other');
});

test('toggle rejects empty/whitespace tokens without mutating (TypeError, matching existing contract)', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.className = 'a';
  assert.throws(() => el.classList.toggle(''), TypeError);
  assert.throws(() => el.classList.toggle('a b'), TypeError);
  assert.throws(() => el.classList.toggle('a\tb', true), TypeError);
  assert.deepEqual([...el.classList], ['a']);
});
