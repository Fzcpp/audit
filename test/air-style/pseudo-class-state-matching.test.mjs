import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SelectorError,
  matches,
  matchSelector,
  parseSelectorList,
  resolvePseudoStates,
  specificityOf,
} from '../../src/air-style/selector.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';

// M1402: pseudo-class state matching on real air-vnode nodes (document
// factory, VElement _pseudo Set written by setPseudoState/focus/blur).
// air-style/selector.mjs takes caller state through the `pseudoStates`
// argument; the StyleResolver default source (resolver.mjs
// nodePseudoStatesOf) supplies exactly `(node) => node._pseudo` on the single
// shared document, so the tests below drive the matcher through that same
// function. A matcher call with no pseudoStates argument carries no state and
// must never match a state pseudo-class.

const statesOf = (node) => (node && node._pseudo instanceof Set ? node._pseudo : null);

function fixture() {
  const doc = createVirtualDocument();
  const menu = doc.createElement('div');
  menu.className = 'menu';
  const btn = doc.createElement('button');
  btn.className = 'btn';
  const other = doc.createElement('button');
  other.className = 'btn';
  menu.appendChild(btn);
  menu.appendChild(other);
  doc.body.appendChild(menu);
  return { doc, menu, btn, other };
}

test('M1402 :hover follows the real _pseudo lifecycle (set then cleared)', () => {
  const { btn } = fixture();
  assert.equal(matches(btn, ':hover'), false);
  assert.equal(matches(btn, ':hover', statesOf), false);
  assert.equal(matches(btn, 'button.btn:hover', statesOf), false);

  btn.setPseudoState('hover', true);
  assert.ok(btn._pseudo.has('hover'));
  // State reaches the matcher through the resolver's default pseudoStates source.
  assert.equal(matches(btn, ':hover', statesOf), true);
  assert.equal(matches(btn, 'button.btn:hover', statesOf), true);
  assert.equal(matches(btn, 'button.btn:active', statesOf), false);
  // No pseudoStates argument means no caller state: never matches, even
  // though the vnode carries the flag for the resolver default to read.
  assert.equal(matches(btn, ':hover'), false);
  assert.deepEqual(resolvePseudoStates(statesOf, btn), ['hover']);

  btn.setPseudoState('hover', false);
  assert.equal(matches(btn, ':hover', statesOf), false);
  assert.equal(matches(btn, 'button.btn:hover', statesOf), false);
  assert.deepEqual(resolvePseudoStates(statesOf, btn), []);
});

test('M1402 :active/:focus/:focus-visible via _pseudo; :focus-within tracks focus()', () => {
  const { doc, menu, btn } = fixture();
  btn.setPseudoState('active', true);
  assert.equal(matches(btn, ':active', statesOf), true);
  assert.equal(matches(btn, ':hover', statesOf), false);
  btn.setPseudoState('active', false);
  assert.equal(matches(btn, ':active', statesOf), false);

  assert.equal(matches(btn, ':focus', statesOf), false);
  assert.equal(matches(menu, ':focus-within', statesOf), false);
  btn.focus();
  assert.equal(doc.activeElement, btn);
  assert.equal(matches(btn, ':focus', statesOf), true);
  assert.equal(matches(btn, ':focus-visible', statesOf), true);
  assert.equal(matches(btn, ':focus-within', statesOf), true);
  assert.equal(matches(menu, ':focus-within', statesOf), true);
  assert.equal(matches(menu, ':focus', statesOf), false);

  btn.blur();
  assert.equal(matches(btn, ':focus', statesOf), false);
  assert.equal(matches(btn, ':focus-visible', statesOf), false);
  assert.equal(matches(menu, ':focus-within', statesOf), false);
});

test('M1402 pseudoStates argument forms (global, per-node, keyed) clear in place', () => {
  const { btn, other } = fixture();

  // Global Set: mutating the same Set is observed on the next call.
  const global = new Set(['hover']);
  assert.equal(matches(btn, ':hover', global), true);
  assert.equal(matches(other, ':hover', global), true);
  global.delete('hover');
  assert.equal(matches(btn, ':hover', global), false);

  // Global string and boolean-key object forms.
  assert.equal(matches(btn, ':hover', 'HOVER'), true);
  assert.equal(matches(btn, ':hover', { hover: true }), true);
  assert.equal(matches(btn, ':hover', { hover: false }), false);

  // Per-node Map by node identity, then emptied in place.
  const byNode = new Map([[btn, ['hover']]]);
  assert.equal(matches(btn, ':hover', byNode), true);
  assert.equal(matches(other, ':hover', byNode), false);
  byNode.set(btn, []);
  assert.equal(matches(btn, ':hover', byNode), false);

  // Per-node Map keyed by nodeId, numeric and string spellings.
  assert.equal(matches(btn, ':focus', new Map([[btn.nodeId, ['focus']]])), true);
  assert.equal(matches(btn, ':focus', new Map([[String(btn.nodeId), ['focus']]])), true);
  assert.equal(matches(other, ':focus', new Map([[String(btn.nodeId), ['focus']]])), false);

  // Plain object keyed by nodeId.
  assert.equal(matches(btn, ':active', { [btn.nodeId]: ['active'] }), true);
  assert.equal(matches(btn, ':active', { [btn.nodeId]: [] }), false);

  // Function form observes live _pseudo mutation without rebuilding input.
  btn.setPseudoState('hover', true);
  assert.equal(matches(btn, ':hover', statesOf), true);
  btn.setPseudoState('hover', false);
  assert.equal(matches(btn, ':hover', statesOf), false);
});

test('M1402 compound and combinator state matching (button.btn:hover, ancestors, :not/:is)', () => {
  const { menu, btn, other } = fixture();
  const wrap = new Map([[menu, ['hover']]]);
  assert.equal(matches(btn, '.menu:hover > .btn', wrap), true);
  assert.equal(matches(btn, '.menu:focus > .btn', wrap), false);
  wrap.set(menu, []);
  assert.equal(matches(btn, '.menu:hover > .btn', wrap), false);

  btn.setPseudoState('hover', true);
  assert.equal(matches(btn, 'button.btn:hover', statesOf), true);
  assert.equal(matches(other, 'button.btn:hover', statesOf), false);
  assert.equal(matches(btn, 'button.btn:not(:hover)', statesOf), false);
  assert.equal(matches(other, 'button.btn:not(:hover)', statesOf), true);
  assert.equal(matches(btn, ':is(:hover, :focus)', statesOf), true);
  assert.equal(matches(other, ':is(:hover, :focus)', statesOf), false);
  assert.equal(matches(btn, ':hover:focus', statesOf), false);
  btn.setPseudoState('focus', true);
  assert.equal(matches(btn, ':hover:focus', statesOf), true);
});

test('M1402 :disabled/:enabled follow attribute and property on disableable elements', () => {
  const { doc, btn } = fixture();
  assert.equal(matches(btn, ':enabled', statesOf), true);
  assert.equal(matches(btn, ':disabled', statesOf), false);

  btn.setAttribute('disabled', '');
  assert.equal(btn.disabled, true);
  assert.equal(matches(btn, ':disabled', statesOf), true);
  assert.equal(matches(btn, 'button.btn:disabled', statesOf), true);
  assert.equal(matches(btn, ':enabled', statesOf), false);

  btn.removeAttribute('disabled');
  assert.equal(btn.disabled, false);
  assert.equal(matches(btn, ':disabled', statesOf), false);
  assert.equal(matches(btn, ':enabled', statesOf), true);

  btn.disabled = true;
  assert.equal(btn.hasAttribute('disabled'), true);
  assert.equal(matches(btn, ':disabled', statesOf), true);
  assert.equal(matches(btn, ':enabled', statesOf), false);
  btn.disabled = false;
  assert.equal(matches(btn, ':disabled', statesOf), false);
  assert.equal(matches(btn, ':enabled', statesOf), true);

  // Pseudo-state injection drives :disabled like query.mjs _pseudo forcing.
  assert.equal(matches(btn, ':disabled', new Set(['disabled'])), true);
  assert.equal(matches(btn, ':enabled', new Set(['disabled'])), false);

  // Non-disableable elements never match either pseudo-class.
  const div = doc.createElement('div');
  div.setAttribute('disabled', '');
  doc.body.appendChild(div);
  assert.equal(matches(div, ':disabled', statesOf), false);
  assert.equal(matches(div, ':enabled', statesOf), false);
  assert.equal(matches(div, ':disabled', new Set(['disabled'])), false);
  assert.equal(matches(div, ':enabled', new Set()), false);

  // <object> is in the disableable family (query.mjs DISABLEABLE_TAGS).
  const obj = doc.createElement('object');
  doc.body.appendChild(obj);
  assert.equal(matches(obj, ':enabled', statesOf), true);
  obj.setAttribute('disabled', '');
  assert.equal(matches(obj, ':disabled', statesOf), true);
  assert.equal(matches(obj, ':enabled', statesOf), false);
});

test('M1402 :disabled inherits from fieldset (legend exemption) and optgroup', () => {
  const doc = createVirtualDocument();
  const fieldset = doc.createElement('fieldset');
  fieldset.setAttribute('disabled', '');
  const legend1 = doc.createElement('legend');
  const inFirstLegend = doc.createElement('button');
  legend1.appendChild(inFirstLegend);
  const legend2 = doc.createElement('legend');
  const inSecondLegend = doc.createElement('button');
  legend2.appendChild(inSecondLegend);
  const direct = doc.createElement('input');
  fieldset.appendChild(legend1);
  fieldset.appendChild(legend2);
  fieldset.appendChild(direct);
  doc.body.appendChild(fieldset);

  assert.equal(matches(fieldset, ':disabled', statesOf), true);
  assert.equal(matches(direct, ':disabled', statesOf), true);
  assert.equal(matches(direct, ':enabled', statesOf), false);
  assert.equal(matches(inSecondLegend, ':disabled', statesOf), true);
  // Descendants of the first legend child are exempt (HTML effective-disabled).
  assert.equal(matches(inFirstLegend, ':disabled', statesOf), false);
  assert.equal(matches(inFirstLegend, ':enabled', statesOf), true);

  fieldset.removeAttribute('disabled');
  assert.equal(matches(direct, ':disabled', statesOf), false);
  assert.equal(matches(direct, ':enabled', statesOf), true);

  // Property form on the fieldset also disables descendants.
  fieldset.disabled = true;
  assert.equal(matches(direct, ':disabled', statesOf), true);
  fieldset.disabled = false;

  const select = doc.createElement('select');
  const optgroup = doc.createElement('optgroup');
  optgroup.setAttribute('disabled', '');
  const option = doc.createElement('option');
  optgroup.appendChild(option);
  select.appendChild(optgroup);
  doc.body.appendChild(select);
  assert.equal(matches(option, ':disabled', statesOf), true);
  assert.equal(matches(option, ':enabled', statesOf), false);
  optgroup.removeAttribute('disabled');
  assert.equal(matches(option, ':enabled', statesOf), true);
});

test('M1402 :checked follows attribute, property and injected state', () => {
  const doc = createVirtualDocument();
  const input = doc.createElement('input');
  input.setAttribute('type', 'checkbox');
  doc.body.appendChild(input);
  assert.equal(matches(input, ':checked', statesOf), false);

  input.setAttribute('checked', '');
  assert.equal(matches(input, ':checked', statesOf), true);
  input.removeAttribute('checked');
  assert.equal(matches(input, ':checked', statesOf), false);

  input.checked = true;
  assert.equal(matches(input, ':checked', statesOf), true);
  input.checked = false;
  assert.equal(matches(input, ':checked', statesOf), false);

  assert.equal(matches(input, ':checked', new Set(['checked'])), true);
});

test('M1402 structural pseudos on a real mixed-type sibling list', () => {
  const doc = createVirtualDocument();
  const ul = doc.createElement('ul');
  const a = doc.createElement('li');
  a.className = 'a';
  const mid = doc.createElement('span');
  const b = doc.createElement('li');
  b.className = 'b';
  const c = doc.createElement('li');
  c.className = 'c';
  ul.appendChild(doc.createTextNode('lead'));
  ul.appendChild(a);
  ul.appendChild(mid);
  ul.appendChild(b);
  ul.appendChild(doc.createTextNode('tail'));
  ul.appendChild(c);
  doc.body.appendChild(ul);

  assert.equal(matches(a, 'li:first-child'), true);
  assert.equal(matches(c, 'li:last-child'), true);
  assert.equal(matches(a, 'li:last-child'), false);
  assert.equal(matches(c, 'li:first-child'), false);
  assert.equal(matches(a, ':only-child'), false);

  // Element positions: a=1, span=2, b=3, c=4 (text nodes never counted).
  assert.equal(matches(b, ':nth-child(3)'), true);
  assert.equal(matches(b, ':nth-child(odd)'), true);
  assert.equal(matches(mid, ':nth-child(even)'), true);
  assert.equal(matches(c, ':nth-last-child(1)'), true);
  assert.equal(matches(a, ':nth-last-child(4)'), true);
  assert.equal(matches(b, ':nth-child(2n+1)'), true);
  assert.equal(matches(b, ':nth-child(-n+2)'), false);
  assert.equal(matches(a, ':nth-child(-n+2)'), true);

  // Type positions: li run is a=1, b=2, c=3; span is its own type run.
  assert.equal(matches(a, ':first-of-type'), true);
  assert.equal(matches(b, ':first-of-type'), false);
  assert.equal(matches(mid, ':first-of-type'), true);
  assert.equal(matches(c, ':last-of-type'), true);
  assert.equal(matches(mid, ':last-of-type'), true);
  assert.equal(matches(b, ':nth-of-type(2)'), true);
  assert.equal(matches(mid, ':nth-of-type(2)'), false);
  assert.equal(matches(mid, ':nth-child(2)'), true);
  assert.equal(matches(mid, ':only-of-type'), true);
  assert.equal(matches(b, ':only-of-type'), false);
  assert.equal(matches(c, ':nth-last-of-type(1)'), true);

  const solo = doc.createElement('p');
  ul.appendChild(solo);
  assert.equal(matches(solo, ':only-of-type'), true);
  assert.equal(matches(solo, ':last-child'), true);
  assert.equal(matches(c, ':last-child'), false);

  const loneParent = doc.createElement('div');
  const only = doc.createElement('span');
  loneParent.appendChild(only);
  doc.body.appendChild(loneParent);
  assert.equal(matches(only, ':only-child'), true);
  assert.equal(matches(only, ':first-child'), true);
  assert.equal(matches(only, ':last-child'), true);
});

test('M1402 :empty and :root on real vnode trees', () => {
  const doc = createVirtualDocument();
  const empty = doc.createElement('span');
  const withText = doc.createElement('span');
  withText.appendChild(doc.createTextNode('x'));
  const withChild = doc.createElement('span');
  withChild.appendChild(doc.createElement('b'));
  doc.body.appendChild(empty);
  doc.body.appendChild(withText);
  doc.body.appendChild(withChild);
  assert.equal(matches(empty, ':empty'), true);
  assert.equal(matches(withText, ':empty'), false);
  assert.equal(matches(withChild, ':empty'), false);

  assert.equal(matches(doc.documentElement, ':root'), true);
  assert.equal(matches(doc.body, ':root'), false);
  assert.equal(matches(empty, ':root'), false);
});

test('M1402 unsupported/unknown pseudo-classes fail closed, never match-all', () => {
  const { btn } = fixture();
  btn.setPseudoState('hover', true);
  const states = new Set(['hover', 'bogus', 'visited']);

  for (const sel of [':bogus', 'button:bogus', ':visited', ':hover:bogus']) {
    const isInvalid = (err) => err instanceof SelectorError && err.code === 'SELECTOR_INVALID';
    assert.throws(() => matches(btn, sel, states), isInvalid, sel);
    assert.throws(() => matchSelector(sel, btn, states), isInvalid, sel);
    assert.throws(() => parseSelectorList(sel), isInvalid, sel);
    assert.throws(() => specificityOf(sel), isInvalid, sel);
  }
  assert.equal(matches(btn, 'button::before', states), false);
  assert.equal(matchSelector('button::before', btn, states).matched, false);

  // A forged AST carrying an unknown pseudo name must not match either,
  // even when the caller state set happens to contain that name.
  const forged = parseSelectorList(':hover');
  forged.selectors[0].parts[0].simples[0].name = 'bogus';
  assert.equal(matches(btn, forged, states), false);
  const forgedVisited = parseSelectorList(':hover');
  forgedVisited.selectors[0].parts[0].simples[0].name = 'visited';
  assert.equal(matches(btn, forgedVisited, states), false);

  // Supported state names stay case-insensitive through normalization.
  assert.equal(matches(btn, ':HOVER', statesOf), true);
  assert.deepEqual(resolvePseudoStates('HOVER', btn), ['hover']);
  assert.deepEqual(resolvePseudoStates(new Set(['FoCuS']), btn), ['focus']);
});
