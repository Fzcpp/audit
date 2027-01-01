/**
 * M842: programmatic vnode focus()/blur() syncs :focus/:focus-visible/
 * :focus-within pseudo state in air-vnode, without requiring an external
 * air-input bridge round-trip.
 *
 * Diagnosis (M839): boxhead's selected-row yellow bar is `.mi:focus`
 * (game.css) set by BH.screen.show focusing [data-autofocus]. air-style
 * selector matching reads pseudo states from `pseudoStates` (selector.mjs
 * STATE_PSEUDOS), and doc-sync `pseudoStatesOf` returns the live node's
 * `_pseudo` set. But vnode `focus()` only set `activeElement` while
 * `_pseudo` was owned by the input bridge reconcile — so a bare
 * `el.focus()` left `:focus` unmatched in style matching/doc-sync.
 * The non-bubbling event contract is unchanged (M614/M581/M722): vnode
 * focus()/blur() still dispatch only the focus/blur body; the bridge
 * synthesizes focusin/focusout pairs and may still overwrite
 * :focus-visible by modality (explicit bridge overrides stay coherent).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { matches as styleMatches } from '../../src/air-style/selector.mjs';
import { createAirInputBridge } from '../../src/air-input/bridge.mjs';

function batchOf(doc) {
  return doc.flushDirtyBatch({ notify: false });
}
function hasMask(batch, node, mask) {
  return batch.some((r) => r.node === node && (r.mask & mask) !== 0);
}
function pseudos(el) {
  return el && el._pseudo ? [...el._pseudo].sort() : [];
}

test('M842: bare focus() sets focus/focus-visible/focus-within _pseudo (no bridge)', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="w"><button id="b">b</button></div>';
  const b = d.getElementById('b');
  const w = d.getElementById('w');
  b.focus();
  assert.equal(d.activeElement, b);
  assert.equal(b._hasPseudo('focus'), true, 'focus() syncs :focus into _pseudo');
  assert.equal(b._hasPseudo('focus-visible'), true, 'programmatic focus shows the ring (initial keyboard modality)');
  assert.equal(b._hasPseudo('focus-within'), true);
  assert.equal(w._hasPseudo('focus-within'), true, 'ancestor chain gets :focus-within');
  assert.equal(b.matches(':focus'), true);
  assert.equal(b.matches(':focus-visible'), true);
  assert.equal(w.matches(':focus-within'), true);
  assert.deepEqual(d.querySelectorAll(':focus').map((n) => n.id), ['b']);
});

test('M842: blur() clears focus/focus-visible/focus-within _pseudo (no bridge)', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="w"><button id="b">b</button></div>';
  const b = d.getElementById('b');
  const w = d.getElementById('w');
  b.focus();
  batchOf(d);
  b.blur();
  assert.equal(d.activeElement, d.body);
  assert.equal(b._hasPseudo('focus'), false, 'blur() clears :focus');
  assert.equal(b._hasPseudo('focus-visible'), false, 'blur() clears :focus-visible');
  assert.equal(b._hasPseudo('focus-within'), false);
  assert.equal(w._hasPseudo('focus-within'), false, 'blur() clears the ancestor chain');
  assert.equal(b.matches(':focus'), false);
  assert.equal(b.matches(':focus-visible'), false);
  const batch = batchOf(d);
  assert.equal(hasMask(batch, b, DIRTY.PSEUDO_CLASS), true, 'blur enqueues PSEUDO_CLASS for the element');
  assert.equal(hasMask(batch, w, DIRTY.PSEUDO_CLASS), true, 'blur enqueues PSEUDO_CLASS for ancestors');
});

test('M842: focus() enqueues PSEUDO_CLASS dirty on element and ancestor chain', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="w"><button id="b">b</button></div>';
  const b = d.getElementById('b');
  const w = d.getElementById('w');
  batchOf(d);
  b.focus();
  const batch = batchOf(d);
  assert.equal(hasMask(batch, b, DIRTY.PSEUDO_CLASS), true, 'element gets PSEUDO_CLASS so :focus styles invalidate');
  assert.equal(hasMask(batch, w, DIRTY.PSEUDO_CLASS), true, 'ancestor gets PSEUDO_CLASS for :focus-within');
});

test('M842: focus switch clears previous focus/focus-visible and stale within chain', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="w1"><button id="b1">1</button></div><div id="w2"><button id="b2">2</button></div>';
  const b1 = d.getElementById('b1');
  const b2 = d.getElementById('b2');
  const w1 = d.getElementById('w1');
  const w2 = d.getElementById('w2');
  b1.focus();
  assert.equal(b1._hasPseudo('focus'), true);
  batchOf(d);
  b2.focus();
  assert.equal(d.activeElement, b2);
  assert.equal(b1._hasPseudo('focus'), false, 'previous element loses :focus on switch');
  assert.equal(b1._hasPseudo('focus-visible'), false, 'previous element loses :focus-visible on switch');
  assert.equal(b1._hasPseudo('focus-within'), false);
  assert.equal(w1._hasPseudo('focus-within'), false, 'stale ancestor chain pruned');
  assert.equal(b2._hasPseudo('focus'), true);
  assert.equal(w2._hasPseudo('focus-within'), true);
  // Shared ancestors (body/html) stay in :focus-within across the switch.
  assert.equal(d.body._hasPseudo('focus-within'), true);
  assert.equal(d.documentElement._hasPseudo('focus-within'), true);
  assert.equal(b1.matches(':focus'), false);
  assert.deepEqual(d.querySelectorAll(':focus').map((n) => n.id), ['b2']);
  const batch = batchOf(d);
  assert.equal(hasMask(batch, b1, DIRTY.PSEUDO_CLASS), true, 'previous element gets PSEUDO_CLASS on switch');
  assert.equal(hasMask(batch, b2, DIRTY.PSEUDO_CLASS), true);
});

test('M842: style matcher with pseudoStatesOf-style source matches .mi:focus (boxhead selected row)', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div class="mi" data-autofocus id="row1">1</div><div class="mi" id="row2">2</div>';
  const row1 = d.getElementById('row1');
  const row2 = d.getElementById('row2');
  // Mirrors doc-sync pseudoStatesOf: live node's _pseudo set per node.
  const pseudoStatesOf = (node) => (node && node._pseudo instanceof Set ? node._pseudo : null);
  assert.equal(styleMatches(row1, '.mi:focus', pseudoStatesOf), false, 'not focused yet');
  row1.focus();
  assert.equal(styleMatches(row1, '.mi:focus', pseudoStatesOf), true, 'selected-row highlight matches after focus()');
  assert.equal(styleMatches(row2, '.mi:focus', pseudoStatesOf), false);
  assert.equal(styleMatches(row1, '.mi:focus-visible', pseudoStatesOf), true);
  row2.focus();
  assert.equal(styleMatches(row1, '.mi:focus', pseudoStatesOf), false, 'highlight moves to the new row');
  assert.equal(styleMatches(row2, '.mi:focus', pseudoStatesOf), true);
  row2.blur();
  assert.equal(styleMatches(row2, '.mi:focus', pseudoStatesOf), false, 'blur clears the highlight state');
});

test('M842: repeated focus()/stray blur() stay _pseudo-idempotent and keep the event body', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="outer"><button id="b">b</button></div>';
  const outer = d.getElementById('outer');
  const b = d.getElementById('b');
  const log = [];
  b.addEventListener('focus', () => log.push('focus'));
  b.addEventListener('focusin', () => log.push('focusin'));
  b.addEventListener('blur', () => log.push('blur'));
  b.addEventListener('focusout', () => log.push('focusout'));
  outer.addEventListener('focusin', () => log.push('outer:focusin'));
  b.focus();
  b.focus();
  assert.deepEqual(log, ['focus', 'focus'], 'vnode focus() still dispatches only the non-bubbling body (M614/M722)');
  assert.equal(b._hasPseudo('focus'), true);
  batchOf(d);
  b.focus();
  assert.equal(batchOf(d).length, 0, 'repeat focus() on the current element enqueues no PSEUDO_CLASS churn');
  b.blur();
  b.blur();
  assert.equal(b._hasPseudo('focus'), false);
  assert.equal(d.activeElement, d.body);
  assert.deepEqual(
    log,
    ['focus', 'focus', 'focus', 'blur', 'blur'],
    'third (repeat) focus() and stray blur() still dispatch their bodies; raw vnode never synthesizes pairs',
  );
});

test('M842: explicit bridge overrides stay coherent over vnode-synced pseudos', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<button id="b1">1</button><button id="b2">2</button>';
  const b1 = d.getElementById('b1');
  const b2 = d.getElementById('b2');
  // Fresh bridge, initial keyboard latch: the observer may confirm the ring,
  // and pointer modality must still be able to hide it on a button.
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: () => null });
  b1.focus();
  assert.equal(b1._hasPseudo('focus'), true, 'bridge-present programmatic focus keeps :focus');
  assert.equal(b1._hasPseudo('focus-visible'), true, 'initial keyboard latch keeps the ring');
  assert.equal(b1.matches(':focus-visible'), true);
  bridge.dispose();
  // Without the bridge, vnode focus alone still lands :focus (M842 core):
  b2.focus();
  assert.equal(b2._hasPseudo('focus'), true);
  assert.equal(b1._hasPseudo('focus'), false, 'vnode switch clears the previous :focus even with no bridge');
  b2.blur();
  assert.equal(b2._hasPseudo('focus'), false);
  assert.deepEqual(pseudos(b2).includes('focus-visible'), false);
});

test('M842: focused element removed from document keeps blur() pseudo clear safe', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="w"><button id="b">b</button></div>';
  const w = d.getElementById('w');
  const b = d.getElementById('b');
  b.focus();
  assert.equal(b._hasPseudo('focus'), true);
  w.removeChild(b);
  assert.doesNotThrow(() => b.blur());
  assert.equal(b._hasPseudo('focus'), false, 'blur clears :focus even after detach');
  assert.equal(b._hasPseudo('focus-visible'), false);
  assert.equal(b._hasPseudo('focus-within'), false);
});
