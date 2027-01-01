/**
 * M798 air-vnode follow-ups wave19 (from M768/M751 reports): concrete
 * remaining in-scope gaps probed on the pre-fix tree and fixed here.
 * - query: :is/:where/:matches + :not(list/complex) + :has(relative) +
 *   :nth-*(An+B of S) expansion; :valid/:invalid/:in-range/:out-of-range/
 *   :indeterminate/:default/:placeholder-shown state pseudos.
 * - nodes: compareDocumentPosition full DOM bitmask (sibling order +
 *   disconnected); radio-group checked exclusivity (IDL + attribute paths,
 *   same name+owner+tree); input.indeterminate IDL (checkbox/radio only);
 *   HTMLElement.tabIndex (tabindex attr wins, else naturally-focusable 0/-1).
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { SelectorSyntaxError } from '../../src/air-vnode/query.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const previousProvider = getInlineCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const coreAdapter = createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });

before(() => {
  setInlineCoreAdapterProvider(coreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousProvider);
});

test(':is/:where/:matches expand selector lists (incl. complex members)', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<div id="d" class="x"><span id="s">t</span></div><p id="p" class="y">p</p>';
  const $ = (id) => doc.getElementById(id);
  assert.equal(doc.querySelector('div:is(.x)'), $('d'));
  assert.equal(doc.querySelector('div:where(.x)'), $('d'));
  assert.equal(doc.querySelector('p:matches(.y)'), $('p'));
  assert.equal($('d').matches(':is(.x, div)'), true);
  assert.equal($('d').matches(':where(.nope)'), false);
  assert.equal($('s').matches(':is(div span)'), true); // complex member
  assert.equal($('s').matches(':is(div > span)'), true);
  assert.equal($('p').matches(':is(div > p)'), false);
  assert.deepEqual(doc.querySelectorAll(':is(div, p)').map((e) => e.id), ['d', 'p']);
  // Nested functional pseudos compose.
  assert.equal(doc.querySelector('div:not(:is(.x))'), null);
  assert.equal(doc.querySelector('div:is(:not(.nope))'), $('d'));
  // Empty list members are syntax errors, not silent non-matches.
  assert.throws(() => doc.querySelector('div:is()'), SelectorSyntaxError);
  assert.throws(() => doc.querySelector('div:is(.x,)'), SelectorSyntaxError);
  assert.throws(() => doc.querySelector('div:where(>)'), SelectorSyntaxError);
});

test(':not accepts selector lists and complex selectors', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<div id="a" class="x"></div><div id="b"></div><span id="c"></span>';
  const $ = (id) => doc.getElementById(id);
  assert.deepEqual(doc.querySelectorAll('div:not(.x, #a)').map((e) => e.id), ['b']);
  assert.equal($('b').matches(':not(.x, #a)'), true);
  assert.equal($('a').matches(':not(.x, #a)'), false);
  assert.equal($('c').matches(':not(div > span)'), true); // c is body > span, so it is not a div > span
  doc.body.innerHTML = '<div id="p"><span id="c2"></span></div><span id="c3"></span>';
  assert.equal(doc.getElementById('c2').matches(':not(div > span)'), false);
  assert.equal(doc.getElementById('c3').matches(':not(div > span)'), true);
  assert.throws(() => doc.querySelector('div:not()'), SelectorSyntaxError);
});

test(':has relative selectors anchor on the element (>, +, ~, descendant)', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<div id="a"><p id="p1"><span id="s1"></span></p></div>'
    + '<div id="b"><span id="s2"></span></div><i id="mid"></i><span id="after"></span>';
  const $ = (id) => doc.getElementById(id);
  assert.equal(doc.querySelector('div:has(span)'), $('a')); // first in tree order
  assert.deepEqual(doc.querySelectorAll('div:has(span)').map((e) => e.id), ['a', 'b']);
  assert.deepEqual(doc.querySelectorAll('div:has(> span)').map((e) => e.id), ['b']); // a's span is grandchild
  assert.deepEqual(doc.querySelectorAll('div:has(> p > span)').map((e) => e.id), ['a']);
  assert.equal($('b').matches(':has(+ i)'), true);
  assert.equal($('b').matches(':has(~ span)'), true);
  assert.equal($('b').matches(':has(+ span)'), false); // next sibling is <i>, not span
  assert.equal($('a').matches(':has(em)'), false);
  assert.equal(doc.querySelectorAll('div:has(span, em)').length, 2); // list members
  assert.equal(doc.querySelector('div:has(> p span)'), $('a'));
  assert.throws(() => doc.querySelector('div:has()'), SelectorSyntaxError);
  assert.throws(() => doc.querySelector('div:has(>)'), SelectorSyntaxError);
  assert.throws(() => doc.querySelector('div:has(span,)'), SelectorSyntaxError);
});

test(':nth-child(An+B of S) filters siblings by S before counting', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<div id="w"><p id="p1"></p><span id="s1"></span><p id="p2"></p><span id="s2"></span><p id="p3"></p></div>';
  const $ = (id) => doc.getElementById(id);
  assert.deepEqual(doc.querySelectorAll(':nth-child(1 of p)').map((e) => e.id), ['p1']);
  assert.deepEqual(doc.querySelectorAll(':nth-child(2 of p)').map((e) => e.id), ['p2']);
  assert.deepEqual(doc.querySelectorAll(':nth-last-child(1 of p)').map((e) => e.id), ['p3']);
  assert.deepEqual(doc.querySelectorAll(':nth-child(odd of p)').map((e) => e.id), ['p1', 'p3']);
  assert.deepEqual(doc.querySelectorAll(':nth-child(1 of span)').map((e) => e.id), ['s1']);
  // Element not matching the of selector never matches, whatever its position.
  assert.equal($('s1').matches(':nth-child(1 of p)'), false);
  assert.equal($('p1').matches(':nth-child(1 of p)'), true);
  // of with a complex selector list.
  assert.deepEqual(doc.querySelectorAll(':nth-child(2 of p, span)').map((e) => e.id), ['s1']);
  // nth-of-type + of: type filter and of filter compose.
  assert.deepEqual(doc.querySelectorAll(':nth-of-type(2 of p)').map((e) => e.id), ['p2']);
  // Malformed of clauses throw.
  assert.throws(() => doc.querySelector(':nth-child(1 of)'), SelectorSyntaxError);
  assert.throws(() => doc.querySelector(':nth-child(of p)'), SelectorSyntaxError);
  assert.throws(() => doc.querySelector(':nth-child(1 of p of span)'), SelectorSyntaxError);
});

test(':valid/:invalid follow willValidate + validity', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<input id="ok" required value="x"><input id="miss" required>'
    + '<input id="dis" required disabled><div id="plain"></div><select id="sel" required></select>';
  const $ = (id) => doc.getElementById(id);
  assert.equal($('ok').matches(':valid'), true);
  assert.equal($('ok').matches(':invalid'), false);
  assert.equal($('miss').matches(':invalid'), true);
  assert.equal($('miss').matches(':valid'), false);
  // Barred from validation (disabled): neither pseudo matches (spec).
  assert.equal($('dis').matches(':valid'), false);
  assert.equal($('dis').matches(':invalid'), false);
  assert.equal($('plain').matches(':valid'), false);
  assert.equal($('plain').matches(':invalid'), false);
  assert.equal($('sel').matches(':invalid'), true); // required select, nothing selected
  const opt = doc.createElement('option');
  opt.textContent = 'A';
  $('sel').add(opt); // selectedness picks it (display size 1), value non-empty
  assert.equal($('sel').matches(':valid'), true);
  assert.equal($('sel').matches(':invalid'), false);
});

test(':in-range/:out-of-range for number/range with min/max', () => {
  const doc = createVirtualDocument();
  const mk = (type, v, attrs = {}) => {
    const i = doc.createElement('input');
    i.setAttribute('type', type);
    for (const [k, val] of Object.entries(attrs)) i.setAttribute(k, val);
    i.value = v;
    doc.body.appendChild(i);
    return i;
  };
  const under = mk('number', '5', { min: '10' });
  const over = mk('number', '50', { max: '40' });
  const inside = mk('number', '25', { min: '10', max: '40' });
  const unconstrained = mk('number', '25');
  const text = mk('text', '5', { min: '10' });
  assert.equal(under.matches(':out-of-range'), true);
  assert.equal(under.matches(':in-range'), false);
  assert.equal(over.matches(':out-of-range'), true);
  assert.equal(inside.matches(':in-range'), true);
  assert.equal(inside.matches(':out-of-range'), false);
  // No comparable constraint -> neither pseudo matches (Selectors L4).
  assert.equal(unconstrained.matches(':in-range'), false);
  assert.equal(unconstrained.matches(':out-of-range'), false);
  assert.equal(text.matches(':in-range'), false);
  // Empty value participates in neither.
  const empty = mk('number', '', { min: '10' });
  assert.equal(empty.matches(':in-range'), false);
  assert.equal(empty.matches(':out-of-range'), false);
});

test(':indeterminate reads the input IDL; :default and :placeholder-shown derive', () => {
  const doc = createVirtualDocument();
  const cb = doc.createElement('input');
  cb.setAttribute('type', 'checkbox');
  doc.body.appendChild(cb);
  assert.equal(cb.indeterminate, false);
  assert.equal(cb.matches(':indeterminate'), false);
  cb.indeterminate = true;
  assert.equal(cb.indeterminate, true);
  assert.equal(cb.matches(':indeterminate'), true);
  const txt = doc.createElement('input');
  doc.body.appendChild(txt);
  // Non-checkable inputs keep the IDL surface but never indeterminate.
  assert.equal(txt.indeterminate, false);
  txt.indeterminate = true;
  assert.equal(txt.indeterminate, false);
  assert.equal(txt.matches(':indeterminate'), false);
  // Non-input elements keep the undefined surface.
  assert.equal(doc.createElement('div').indeterminate, undefined);
  // :default — checked content attribute, selected option, first submit.
  doc.body.innerHTML = '<input id="c1" type="checkbox" checked><input id="c2" type="checkbox">'
    + '<form id="f"><input id="sub1" type="submit"><button id="btn1" type="submit"></button>'
    + '<button id="btn2" type="button"></button></form>'
    + '<select id="s"><option id="o1" selected>1</option><option id="o2">2</option></select>';
  const $ = (id) => doc.getElementById(id);
  assert.equal($('c1').matches(':default'), true);
  assert.equal($('c2').matches(':default'), false);
  assert.equal($('sub1').matches(':default'), true); // first submit in form
  assert.equal($('btn1').matches(':default'), false);
  assert.equal($('o1').matches(':default'), true);
  assert.equal($('o2').matches(':default'), false);
  // :placeholder-shown — placeholder present and value empty.
  const ph = doc.createElement('input');
  ph.setAttribute('placeholder', 'hi');
  doc.body.appendChild(ph);
  assert.equal(ph.matches(':placeholder-shown'), true);
  ph.value = 'x';
  assert.equal(ph.matches(':placeholder-shown'), false);
  const noPh = doc.createElement('input');
  doc.body.appendChild(noPh);
  assert.equal(noPh.matches(':placeholder-shown'), false);
});

test('compareDocumentPosition returns the full DOM bitmask', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<div id="p"><span id="kid"></span></div><i id="x"></i><b id="y"></b>';
  const $ = (id) => doc.getElementById(id);
  const DISCONNECTED = 1; const PRECEDING = 2; const FOLLOWING = 4;
  const CONTAINS = 8; const CONTAINED_BY = 16; const IMPL_SPECIFIC = 32;
  assert.equal($('p').compareDocumentPosition($('p')), DISCONNECTED);
  assert.equal($('p').compareDocumentPosition($('kid')), CONTAINED_BY | FOLLOWING);
  assert.equal($('kid').compareDocumentPosition($('p')), CONTAINS | PRECEDING);
  assert.equal($('x').compareDocumentPosition($('y')), FOLLOWING);
  assert.equal($('y').compareDocumentPosition($('x')), PRECEDING);
  assert.equal($('p').compareDocumentPosition($('x')), FOLLOWING);
  // Document node relations keep working through contains().
  assert.equal(doc.compareDocumentPosition($('p')), CONTAINED_BY | FOLLOWING);
  assert.equal($('p').compareDocumentPosition(doc), CONTAINS | PRECEDING);
  // Disconnected trees: DISCONNECTED|IMPLEMENTATION_SPECIFIC + creation-order side.
  const early = doc.createElement('q');
  const late = doc.createElement('w');
  assert.equal(early.compareDocumentPosition(late), DISCONNECTED | IMPL_SPECIFIC | FOLLOWING);
  assert.equal(late.compareDocumentPosition(early), DISCONNECTED | IMPL_SPECIFIC | PRECEDING);
  // Garbage operands keep the legacy 0.
  assert.equal($('p').compareDocumentPosition(null), 0);
  assert.equal($('p').compareDocumentPosition({}), 0);
});

test('radio checked=true unchecks same-name same-owner group members', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<form id="f1"><input id="r1" type="radio" name="g" value="1" checked>'
    + '<input id="r2" type="radio" name="g" value="2"></form>'
    + '<form id="f2"><input id="r3" type="radio" name="g" value="3" checked></form>'
    + '<input id="free1" type="radio" name="g" checked><input id="free2" type="radio" name="g">';
  const $ = (id) => doc.getElementById(id);
  // M827：无所有者 radio 按「同树根 + 同 name + null 所有者」成组（WHATWG），
  // free1/free2 在此组内——下方断言随新契约更新见 m827-gap-fixes.test.mjs。
  $('r2').checked = true;
  assert.equal($('r1').checked, false);
  assert.equal($('r2').checked, true);
  assert.equal($('r3').checked, true); // different form owner: untouched
  // Attribute path on an undirtied member also enforces exclusivity; a member
  // whose checkedness was dirtied by script keeps its dirty state (browser
  // defaultChecked semantics) — setAttribute only moves the default there.
  $('r1').setAttribute('checked', '');
  assert.equal($('r1').checked, false); // r1 was dirtied unchecked above
  assert.equal($('r2').checked, true);
  const doc2 = createVirtualDocument();
  doc2.body.innerHTML = '<form><input id="a" type="radio" name="g" checked><input id="b" type="radio" name="g"></form>';
  const a2 = doc2.getElementById('a');
  const b2 = doc2.getElementById('b');
  b2.setAttribute('checked', '');
  assert.equal(b2.checked, true);
  assert.equal(a2.checked, false);
  // checked=false never disturbs others.
  $('r3').checked = false;
  assert.equal($('r2').checked, true);
  // RadioNodeList value now reflects exclusivity end-to-end (r2 is the checked
  // member at this point; checking r1 back moves the group value).
  const grp = $('f1').elements.namedItem('g');
  assert.equal(grp.value, '2');
  $('r1').checked = true;
  assert.equal(grp.value, '1');
  assert.equal($('r2').checked, false);
});

test('radio exclusivity respects form= owner and skips unnamed/checkbox', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<form id="f"><input id="in1" type="radio" name="g" checked></form>'
    + '<input id="ext" type="radio" name="g" form="f">'
    + '<input id="noname" type="radio" checked><input id="noname2" type="radio">'
    + '<input id="chk1" type="checkbox" name="g" checked><input id="chk2" type="checkbox" name="g">';
  const $ = (id) => doc.getElementById(id);
  $('ext').checked = true;
  assert.equal($('in1').checked, false); // external form= member is in the group
  $('noname2').checked = true;
  assert.equal($('noname').checked, true); // unnamed radios are independent
  $('chk2').checked = true;
  assert.equal($('chk1').checked, true); // checkboxes never uncheck each other
});

test('tabIndex reflects tabindex, else naturally-focusable default', () => {
  const doc = createVirtualDocument();
  const mk = (tag, attrs = {}) => {
    const e = doc.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    return e;
  };
  assert.equal(mk('div').tabIndex, -1);
  assert.equal(mk('div', { tabindex: '2' }).tabIndex, 2);
  assert.equal(mk('div', { tabindex: '-1' }).tabIndex, -1);
  assert.equal(mk('div', { tabindex: 'bogus' }).tabIndex, -1);
  assert.equal(mk('a', { href: '#' }).tabIndex, 0);
  assert.equal(mk('a').tabIndex, -1);
  assert.equal(mk('button').tabIndex, 0);
  assert.equal(mk('input', { type: 'hidden' }).tabIndex, -1);
  assert.equal(mk('input').tabIndex, 0);
  assert.equal(mk('select').tabIndex, 0);
  assert.equal(mk('textarea').tabIndex, 0);
  assert.equal(mk('iframe').tabIndex, 0);
  assert.equal(mk('audio', { controls: '' }).tabIndex, 0);
  assert.equal(mk('audio').tabIndex, -1);
  assert.equal(mk('div', { contenteditable: '' }).tabIndex, 0);
  // summary: only the first summary child of a details is naturally focusable.
  doc.body.innerHTML = '<details><summary id="s1"></summary><summary id="s2"></summary></details>';
  assert.equal(doc.getElementById('s1').tabIndex, 0);
  assert.equal(doc.getElementById('s2').tabIndex, -1);
  // Setter writes the content attribute (truncated long).
  const d = mk('div');
  d.tabIndex = 3;
  assert.equal(d.getAttribute('tabindex'), '3');
  assert.equal(d.tabIndex, 3);
  d.tabIndex = 1.9;
  assert.equal(d.tabIndex, 1);
  // Non-finite writes are ignored.
  d.tabIndex = NaN;
  assert.equal(d.tabIndex, 1);
  // SVG elements keep the undefined surface.
  const svgEl = doc.createElementNS('http://www.w3.org/2000/svg', 'circle');
  assert.equal(svgEl.tabIndex, undefined);
});

test('indeterminate survives clone and clears on form reset', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<form id="f"><input id="c" type="checkbox"></form>';
  const c = doc.getElementById('c');
  c.indeterminate = true;
  assert.equal(c.cloneNode(false).indeterminate, true);
  doc.getElementById('f').reset();
  assert.equal(c.indeterminate, false);
});
