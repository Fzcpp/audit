/**
 * M1301: Element.querySelector(All) subtree scoping, child/descendant/sibling
 * combinators and :scope anchoring, per DOM spec (candidates are strict
 * descendants of the context element; :scope binds to the context element;
 * selector chains are evaluated against the full tree so an ancestor compound
 * may coincide with the context element itself, but a `>`/`+`/`~` step whose
 * left-hand element lies strictly outside the context subtree must not pull
 * in a candidate whose connecting step stays outside).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';

function buildTree() {
  const d = createVirtualDocument();
  d.body.innerHTML = [
    '<div id="root">',
    '  <div id="preDiv">pre</div>',
    '  <section id="sectionA">',
    '    <div class="a" id="divInA"><span class="x" id="inA">in</span></div>',
    '  </section>',
    '  <div class="a" id="divOut"><span class="x" id="outSpan">out</span></div>',
    '  <div id="wrapScope"><b id="b1">B</b><span class="x" id="sibAfter">S</span></div>',
    '  <div class="outer" id="outsideDiv">',
    '    <div id="innerScope">',
    '      <span class="x" id="nestedSpan">N</span>',
    '      <div class="a" id="innerDiv"><span class="x" id="innerSpan">I</span></div>',
    '    </div>',
    '  </div>',
    '</div>',
  ].join('');
  return d;
}
const ids = (list) => [...list].map((e) => e.getAttribute('id'));

// --- Mission core cases -------------------------------------------------------

test('mission tree: sectionA subtree scoping (inside vs outside sibling)', () => {
  const d = buildTree();
  const sectionA = d.getElementById('sectionA');
  // Only the descendant inside sectionA, never the twin outside it.
  assert.deepEqual(ids(sectionA.querySelectorAll('span.x')), ['inA']);
  assert.equal(sectionA.querySelectorAll('span.x').length, 1);
  assert.equal(sectionA.querySelector('.x').getAttribute('id'), 'inA');
  // never self, never outside nodes
  assert.equal(sectionA.querySelector('section'), null);
  assert.equal(sectionA.querySelector('#sectionA'), null);
  assert.equal(sectionA.querySelector('#outSpan'), null);
  assert.equal(sectionA.querySelector('#divOut'), null);
  assert.deepEqual(ids(sectionA.querySelectorAll('#outSpan')), []);
  // child combinator: div.a is inside sectionA for inA; the outside div.a's
  // span must not leak in, and inA must match exactly once.
  assert.deepEqual(ids(sectionA.querySelectorAll('div.a > span.x')), ['inA']);
  assert.deepEqual(ids(sectionA.querySelectorAll('div.a span.x')), ['inA']);
});

test('document query returns tree (document) order; getElementById unique / null', () => {
  const d = buildTree();
  assert.deepEqual(ids(d.querySelectorAll('span.x')), ['inA', 'outSpan', 'sibAfter', 'nestedSpan', 'innerSpan']);
  assert.equal(d.querySelector('span.x').getAttribute('id'), 'inA');
  assert.deepEqual(ids(d.querySelectorAll('div.a > span.x')), ['inA', 'outSpan', 'innerSpan']);
  assert.equal(d.getElementById('inA').getAttribute('id'), 'inA');
  assert.equal(d.getElementById('missing-id'), null);
  assert.equal(d.querySelector('#missing-id'), null);
  // duplicate ids: document order first wins, element scope sees only its own
  const d2 = createVirtualDocument();
  d2.body.innerHTML = '<span id="dup">first</span><section id="sec2"><span id="dup">second</span><span class="x" id="sec2span">s2</span></section>';
  assert.equal(d2.getElementById('dup').textContent, 'first');
  assert.equal(d2.querySelector('#dup').textContent, 'first');
  const sec2 = d2.getElementById('sec2');
  assert.deepEqual(ids(sec2.querySelectorAll('#dup')), ['dup']);
  assert.equal(sec2.querySelector('#dup').textContent, 'second');
});

// --- `>` child combinator must respect the scope boundary -------------------

test('child combinator: parent outside scope does not match; parent === scope does', () => {
  const d = buildTree();
  const innerScope = d.getElementById('innerScope'); // <div id=innerScope>, parent is div.outer#outsideDiv
  const divInA = d.getElementById('divInA');
  // nestedSpan's parent is innerScope itself (a plain div) -> matches `div > span.x`.
  // innerSpan's parent is div.a#innerDiv (also a descendant of innerScope) -> matches.
  assert.deepEqual(ids(innerScope.querySelectorAll('div > span.x')), ['nestedSpan', 'innerSpan']);
  // div.outer is an ancestor of the scope element: no descendant span has it
  // as parent, so the child combinator must not fabricate a match.
  assert.deepEqual(ids(innerScope.querySelectorAll('div.outer > span.x')), []);
  assert.deepEqual(ids(innerScope.querySelectorAll('#outsideDiv > span.x')), []);
  assert.deepEqual(ids(innerScope.querySelectorAll('#outsideDiv > div > span.x')), ['nestedSpan']);
  // parent === scope element itself (div.a) matches; section is scope here.
  assert.deepEqual(ids(divInA.querySelectorAll('div.a > span.x')), ['inA']);
  assert.deepEqual(ids(divInA.querySelectorAll(':scope > span.x')), ['inA']);
  // span is not a direct child of sectionA
  assert.deepEqual(ids(d.getElementById('sectionA').querySelectorAll(':scope > span.x')), []);
  assert.deepEqual(ids(d.getElementById('sectionA').querySelectorAll('section > span.x')), []);
});

test('descendant combinator evaluates on full tree but results stay in scope', () => {
  const d = buildTree();
  const sectionA = d.getElementById('sectionA');
  const innerScope = d.getElementById('innerScope');
  // Ancestor compound coinciding with / above the scope element (DOM semantics:
  // selector is evaluated against the whole tree, results filtered to the
  // subtree) — same contract as query-dom-scoping.test.mjs.
  assert.deepEqual(ids(sectionA.querySelectorAll('#root span.x')), ['inA']);
  assert.deepEqual(ids(sectionA.querySelectorAll('section span.x')), ['inA']);
  assert.deepEqual(ids(sectionA.querySelectorAll('#root > section > div.a > span.x')), ['inA']);
  assert.deepEqual(ids(innerScope.querySelectorAll('.outer span.x')), ['nestedSpan', 'innerSpan']);
  assert.deepEqual(ids(innerScope.querySelectorAll('#outsideDiv span.x')), ['nestedSpan', 'innerSpan']);
  // ...but a candidate outside the subtree is never returned, however well
  // its full-tree chain matches.
  assert.deepEqual(ids(sectionA.querySelectorAll('#root span.x')), ['inA']); // not outSpan
  assert.deepEqual(ids(d.getElementById('divOut').querySelectorAll('#root span.x')), ['outSpan']);
});

// --- Sibling combinators ------------------------------------------------------

test('sibling combinators: left side inside scope matches; outside-only chains do not leak out', () => {
  const d = buildTree();
  const wrapScope = d.getElementById('wrapScope');
  assert.deepEqual(ids(wrapScope.querySelectorAll('b + span.x')), ['sibAfter']);
  assert.deepEqual(ids(wrapScope.querySelectorAll('#b1 + span.x')), ['sibAfter']);
  assert.deepEqual(ids(wrapScope.querySelectorAll('b ~ span.x')), ['sibAfter']);
  assert.deepEqual(ids(wrapScope.querySelectorAll('span.x + span.x')), []);
  // Candidate inside scope whose `+`/`~` predecessor chain passes through the
  // scope element itself anchored on an outside predecessor (full-tree
  // evaluation, DOM semantics) — result still confined to the subtree.
  const sectionA = d.getElementById('sectionA');
  assert.deepEqual(ids(sectionA.querySelectorAll('#preDiv + section > span.x')), []);
  assert.deepEqual(ids(sectionA.querySelectorAll('#preDiv + section span.x')), ['inA']);
  // Sibling candidate wholly outside the scope is never returned.
  assert.deepEqual(ids(sectionA.querySelectorAll('section + div span.x')), []);
  assert.deepEqual(ids(d.getElementById('root').querySelectorAll('section + div span.x')), ['outSpan']);
});

// --- :scope anchoring ---------------------------------------------------------

test(':scope binds to the context element (element, document, fragment)', () => {
  const d = buildTree();
  const sectionA = d.getElementById('sectionA');
  const divInA = d.getElementById('divInA');
  assert.deepEqual(ids(sectionA.querySelectorAll(':scope > div.a > span.x')), ['inA']);
  assert.deepEqual(ids(sectionA.querySelectorAll(':scope span.x')), ['inA']);
  assert.deepEqual(ids(sectionA.querySelectorAll('section:scope span.x')), ['inA']);
  // scope element is <section>, so div:scope can never anchor a chain
  assert.deepEqual(ids(sectionA.querySelectorAll('div:scope span.x')), []);
  // :scope as rightmost compound never returns the context element itself
  assert.deepEqual(ids(sectionA.querySelectorAll(':scope')), []);
  assert.equal(sectionA.querySelector(':scope'), null);
  assert.deepEqual(ids(sectionA.querySelectorAll(':scope, span.x')), ['inA']);
  // :is/:where/:not nesting keeps the same :scope binding
  assert.deepEqual(ids(divInA.querySelectorAll(':is(:scope) > span.x')), ['inA']);
  assert.deepEqual(ids(divInA.querySelectorAll(':where(:scope) > span.x')), ['inA']);
  assert.deepEqual(ids(divInA.querySelectorAll(':not(:scope) > span.x')), []);
  // document scope: :scope is the document element
  assert.equal(d.querySelector(':scope').tagName, 'HTML');
  assert.deepEqual(ids(d.querySelectorAll(':scope > body span.x')), ['inA', 'outSpan', 'sibAfter', 'nestedSpan', 'innerSpan']);
  // body scope
  assert.deepEqual(ids(d.body.querySelectorAll(':scope > div#root')), ['root']);
  // matches(): :scope is the element itself
  const inA = d.getElementById('inA');
  assert.equal(inA.matches(':scope'), true);
  assert.equal(inA.matches('div.a > span.x'), true);
  assert.equal(inA.closest(':scope'), inA);
  assert.equal(inA.closest('div.a').getAttribute('id'), 'divInA');
});

test('detached subtree and document fragment scoping', () => {
  const d = createVirtualDocument();
  const section = d.createElement('section');
  section.id = 'detS';
  const div = d.createElement('div');
  div.className = 'a';
  const span = d.createElement('span');
  span.id = 'detSpan';
  span.className = 'x';
  div.appendChild(span);
  section.appendChild(div);
  assert.deepEqual(ids(section.querySelectorAll('div.a > span.x')), ['detSpan']);
  assert.deepEqual(ids(section.querySelectorAll(':scope > div.a > span.x')), ['detSpan']);
  assert.deepEqual(ids(section.querySelectorAll('section > span.x')), []); // parent is div, not section
  assert.deepEqual(ids(section.querySelectorAll('section span.x')), ['detSpan']);
  assert.equal(d.querySelector('#detSpan'), null); // detached: document cannot see it

  const frag = d.createDocumentFragment();
  const fd = d.createElement('div');
  fd.id = 'fragDiv';
  const fs = d.createElement('span');
  fs.id = 'fragSpan';
  fd.appendChild(fs);
  frag.appendChild(fd);
  assert.deepEqual(ids(frag.querySelectorAll('div > span')), ['fragSpan']);
  assert.equal(frag.querySelector('div > span').getAttribute('id'), 'fragSpan');
});

// --- :has relative selectors under a scope -----------------------------------

test(':has relative chains anchor at the candidate, not above it', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = [
    '<div id="w">',
    '  <div class="card" id="c1"><span id="s1">1</span></div>',
    '  <div class="card" id="c2"><p id="p1"><span id="s2">2</span></p></div>',
    '</div>',
  ].join('');
  const w = d.getElementById('w');
  const c1 = d.getElementById('c1');
  const c2 = d.getElementById('c2');
  assert.deepEqual(ids(w.querySelectorAll('.card:has(> span)')), ['c1']);
  assert.deepEqual(ids(w.querySelectorAll('.card:has(> p > span)')), ['c2']);
  assert.deepEqual(ids(w.querySelectorAll('.card:has(span)')), ['c1', 'c2']);
  // Inside :has(...) the implicit descendant combinator prepends an implicit
  // scope step: a bare `div`/`*` segment must match a *descendant* of the
  // anchor, never the anchor itself — `c1` is a div whose direct child is the
  // span, yet `:has(div > span)` is false because no descendant div has the
  // span as child. Referring to the anchor itself requires `:scope`.
  assert.equal(c1.matches(':has(div > span)'), false);
  assert.equal(c1.matches(':has(* > span)'), false);
  assert.equal(c1.matches(':has(div span)'), false);
  assert.equal(c1.matches(':has(:scope > span)'), true);
  assert.equal(c1.matches(':has(:scope span)'), true);
  assert.deepEqual(ids(w.querySelectorAll('.card:has(:scope > span)')), ['c1']);
  assert.equal(c2.matches(':has(div > span)'), false); // span's parent is <p>, not a descendant div
  assert.equal(c2.matches(':has(div span)'), false); // no descendant div in c2
  assert.equal(c2.matches(':has(:scope span)'), true);
  assert.equal(c2.matches(':has(p > span)'), true);
  assert.equal(c2.matches(':has(* > span)'), true); // * = <p>, a true descendant
  // Negative controls: the anchor element above the :has candidate must not
  // satisfy a `>`/` ` step inside :has (chain would cross the anchor upward).
  assert.equal(c1.matches(':has(#w span)'), false);
  assert.equal(c1.matches(':has(#w > .card span)'), false);
  assert.equal(c2.matches(':has(#w span)'), false);
  // Scoped element query with :has keeps candidates inside the scope.
  assert.deepEqual(ids(d.getElementById('c1').querySelectorAll(':has(span)')), []);
  assert.deepEqual(ids(d.getElementById('c2').querySelectorAll('p:has(> span)')), ['p1']);
});
