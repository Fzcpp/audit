/**
 * M732: VirtualDocument.hasFocus() gating for :focus/:focus-visible/:focus-within.
 *
 * Blink semantics: when the document lacks system focus the kernel keeps
 * activeElement, but :focus/:focus-within/:focus-visible do not match. The
 * gate lives in VElement.setPseudoState so both programmatic focus() and the
 * air-input bridge (which calls doc.setPseudoState) obey it, and kernel tree
 * encode (reads node._pseudo) and the JS matcher stay in agreement.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { matches as styleMatches } from '../../src/air-style/selector.mjs';

function pseudos(el) {
  return el && el._pseudo ? [...el._pseudo].sort() : [];
}
function pseudoStatesOf(node) {
  return node && node._pseudo instanceof Set ? node._pseudo : null;
}

test('M732: hasFocus() defaults to true and honors options.hasFocus', () => {
  const d1 = createVirtualDocument();
  assert.equal(d1.hasFocus(), true);
  const d2 = createVirtualDocument(null, { hasFocus: false });
  assert.equal(d2.hasFocus(), false);
});

test('M732: focus() while unfocused keeps activeElement but sets no focus pseudos; regain restores them', () => {
  const d = createVirtualDocument(null, { hasFocus: false });
  d.body.innerHTML = '<div id="w"><button id="b">b</button></div>';
  const w = d.getElementById('w');
  const b = d.getElementById('b');
  b.focus();
  assert.equal(d.activeElement, b, 'activeElement is kept without system focus');
  assert.equal(b._hasPseudo('focus'), false);
  assert.equal(b._hasPseudo('focus-visible'), false);
  assert.equal(b._hasPseudo('focus-within'), false);
  assert.equal(w._hasPseudo('focus-within'), false);
  assert.equal(styleMatches(b, ':focus', pseudoStatesOf), false, 'style matcher sees the gated state');
  d._setFocused(true);
  assert.equal(b._hasPseudo('focus'), true);
  assert.equal(b._hasPseudo('focus-visible'), true);
  assert.equal(b._hasPseudo('focus-within'), true);
  assert.equal(w._hasPseudo('focus-within'), true);
  assert.equal(styleMatches(b, 'button:focus', pseudoStatesOf), true);
});

test('M732: _setFocused(false) clears focus pseudos on activeElement and ancestors, keeps activeElement', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="w"><button id="b">b</button></div>';
  const w = d.getElementById('w');
  const b = d.getElementById('b');
  b.focus();
  assert.equal(b._hasPseudo('focus'), true);
  assert.equal(w._hasPseudo('focus-within'), true);
  d._setFocused(false);
  assert.equal(d.hasFocus(), false);
  assert.equal(d.activeElement, b, 'Blink keeps activeElement on document blur');
  assert.equal(b._hasPseudo('focus'), false);
  assert.equal(b._hasPseudo('focus-visible'), false);
  assert.equal(b._hasPseudo('focus-within'), false);
  assert.equal(w._hasPseudo('focus-within'), false);
  assert.equal(d.body._hasPseudo('focus-within'), false);
  d._setFocused(true);
  assert.equal(d.activeElement, b);
  assert.equal(b._hasPseudo('focus'), true);
  assert.equal(b._hasPseudo('focus-visible'), true);
  assert.equal(w._hasPseudo('focus-within'), true);
  assert.equal(d.body._hasPseudo('focus-within'), true);
});

test('M732: setPseudoState is gated for focus pseudos when unfocused (bridge path too)', () => {
  const d = createVirtualDocument(null, { hasFocus: false });
  d.body.innerHTML = '<div id="w"><button id="b">b</button></div>';
  const w = d.getElementById('w');
  const b = d.getElementById('b');
  d.setPseudoState(b, 'focus', true);
  d.setPseudoState(b, 'focus-visible', true);
  d.setPseudoState(w, 'focus-within', true);
  assert.deepEqual(pseudos(b), []);
  assert.deepEqual(pseudos(w), []);
  // Non-focus pseudos are unaffected by the gate.
  d.setPseudoState(b, 'hover', true);
  assert.equal(b._hasPseudo('hover'), true);
  // Clearing always goes through.
  d._setFocused(true);
  d.setPseudoState(b, 'focus', true);
  assert.equal(b._hasPseudo('focus'), true);
  d._setFocused(false);
  d.setPseudoState(b, 'focus', false);
  assert.equal(b._hasPseudo('focus'), false);
});

test('M732: blur() clears the focus pseudo target so a later regain does not restore a blurred element', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="w"><button id="b">b</button></div>';
  const b = d.getElementById('b');
  b.focus();
  d._setFocused(false);
  b.blur();
  assert.equal(d.activeElement, d.body);
  d._setFocused(true);
  assert.equal(b._hasPseudo('focus'), false);
  assert.equal(b._hasPseudo('focus-visible'), false);
  assert.equal(b._hasPseudo('focus-within'), false);
});

test('M732: _setFocused is a no-op for unchanged state', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<button id="b">b</button>';
  const b = d.getElementById('b');
  b.focus();
  d._setFocused(true);
  assert.equal(b._hasPseudo('focus'), true);
  d._setFocused(false);
  d._setFocused(false);
  assert.equal(b._hasPseudo('focus'), false);
  assert.equal(d.activeElement, b);
});
