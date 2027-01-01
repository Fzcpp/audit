/**
 * M583 gap fixes: duplicate-attribute first-wins,
 * cssText top-level semicolons + priority case-fold, attributes-view key
 * canonicalization, numeric-reference U+FFFD mapping (incl. >0x10FFFF),
 * of-type/empty (comments ignored)/root/scope (+ :not()/closest() scoping)
 * pseudos, VEvent.composedPath(), loaded-img clone state.
 * G2 (HTML self-close restriction) was reverted: tolerance is locked by the
 * second test below and the pre-existing parser suite.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { parseHtmlFragment } from '../../src/air-vnode/html-parser.mjs';
import { decodeEntities } from '../../src/air-vnode/serialize.mjs';
import { VEvent } from '../../src/air-vnode/events.mjs';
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

test('duplicate attributes: first occurrence wins (HTML spec)', () => {
  const doc = createVirtualDocument();
  const div = doc.createElement('div');
  doc.body.appendChild(div);
  div.innerHTML = '<span id="a" id="b" class="x" class="y">t</span>';
  const span = div.querySelector('span');
  assert.equal(span.getAttribute('id'), 'a');
  assert.equal(span.getAttribute('class'), 'x');
  assert.equal(doc.getElementById('a'), span);
  assert.equal(doc.getElementById('b'), null);
});

test('self-closing still works for void/SVG; HTML tolerance retained (M583 G2 deferred)', () => {
  const svgFrag = parseHtmlFragment('<svg><rect/><circle/></svg>');
  const svg = svgFrag.firstChild;
  assert.equal(svg.querySelectorAll('rect').length, 1);
  assert.equal(svg.querySelectorAll('circle').length, 1);
  // Retained tolerant contract (locked by pre-existing style-and-html test):
  // HTML `<custom/>tail` closes the element, tail is a following text sibling.
  const frag = parseHtmlFragment('<custom/>tail');
  assert.equal(frag.childNodes.length, 2);
  assert.equal(frag.childNodes[0].tagName, 'CUSTOM');
  assert.equal(frag.childNodes[1].nodeType, 3);
});

test('cssText keeps semicolons inside url(data:...) parentheses', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.setAttribute('style', 'background-image: url(data:image/png;base64,iVBOR); color: red');
  assert.equal(el.style.getPropertyValue('background-image'), 'url(data:image/png;base64,iVBOR)');
  assert.equal(el.style.getPropertyValue('color'), 'red');
});

test('style priority is case-insensitive', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.style.setProperty('color', 'red', 'IMPORTANT');
  assert.equal(el.style.cssText, 'color: red !important');
  assert.equal(el.style.getPropertyPriority('color'), 'important');
});

test('attributes Map view canonicalizes keys like getAttribute', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.setAttribute('id', 'x1');
  el.setAttribute('data-foo', 'v');
  assert.equal(el.attributes.get('ID'), 'x1');
  assert.equal(el.attributes.has('ID'), true);
  el.attributes.set('DATA-BAR', 'w');
  assert.equal(el.getAttribute('data-bar'), 'w');
  assert.equal(el.attributes.delete('ID'), true);
  assert.equal(el.hasAttribute('id'), false);
});

test('numeric character references map NUL, surrogates and out-of-range to U+FFFD', () => {
  assert.equal(decodeEntities('&#0;&#xD800;&#x110000;'), '\uFFFD\uFFFD\uFFFD');
  assert.equal(decodeEntities('&#1114112;'), '\uFFFD');
  assert.equal(decodeEntities('&#65;&copy;'), 'A\u00a9');
});

test('of-type structural pseudos match by tag type', () => {
  const doc = createVirtualDocument();
  const div = doc.createElement('div');
  doc.body.appendChild(div);
  div.innerHTML = '<p>1</p><span>s</span><p>2</p>';
  assert.equal(div.querySelector('p:first-of-type').textContent, '1');
  assert.equal(div.querySelector('p:last-of-type').textContent, '2');
  assert.equal(div.querySelector('p:nth-of-type(2)').textContent, '2');
  assert.equal(div.querySelector('span:only-of-type').textContent, 's');
  assert.equal(div.querySelector(':nth-last-of-type(1)').textContent, 's');
  assert.equal(div.matches('p:first-of-type'), false);
  assert.equal(div.querySelector('p').matches(':first-of-type'), true);
});

test(':empty and :root match per DOM', () => {
  const doc = createVirtualDocument();
  const div = doc.createElement('div');
  doc.body.appendChild(div);
  div.innerHTML = '<span></span><span> </span><b>x</b>';
  assert.equal(div.querySelectorAll('span:empty').length, 1);
  assert.equal(doc.querySelector(':root'), doc.documentElement);
  assert.equal(doc.documentElement.matches(':root'), true);
});

test(':empty ignores comments (comment-only element is empty)', () => {
  const doc = createVirtualDocument();
  const div = doc.createElement('div');
  doc.body.appendChild(div);
  div.innerHTML = '<p><!--comment--></p><em><!--x--> </em><b>y<!--z--></b>';
  const p = div.querySelector('p');
  assert.equal(p.matches(':empty'), true);
  assert.deepEqual([...div.querySelectorAll(':empty')].map((e) => e.tagName), ['P']);
});

test(':scope inside :not() and closest() keeps the fixed scoping root', () => {
  const doc = createVirtualDocument();
  const a = doc.createElement('div');
  a.setAttribute('id', 'a');
  doc.body.appendChild(a);
  a.innerHTML = '<div><span id="s1"></span></div><span id="s2"></span>';
  // :scope must resolve to `a` inside :not(), so only the grandchild span
  // matches (the direct-child span s2 is a child of :scope itself).
  assert.deepEqual([...a.querySelectorAll(':not(:scope) > span')].map((e) => e.getAttribute('id')), ['s1']);
  const s = a.querySelector('#s1');
  // closest() scoping root is fixed to the element `closest` was called on
  // (`s`), so no ancestor is `:scope` and the result must be null.
  assert.equal(s.closest('div:scope'), null);
  assert.equal(s.closest(':scope'), s);
});

test(':scope resolves to the query root element', () => {
  const doc = createVirtualDocument();
  const div = doc.createElement('div');
  doc.body.appendChild(div);
  div.innerHTML = '<section><article>x</article></section>';
  const section = div.querySelector('section');
  assert.equal(section.querySelector(':scope article').tagName, 'ARTICLE');
  assert.equal(section.querySelector(':scope > article').tagName, 'ARTICLE');
  assert.equal(section.matches(':scope'), true);
  assert.equal(div.querySelector('article').matches(':scope article'), false);
});

test('VEvent.composedPath returns dispatch path and empties after dispatch', () => {
  const doc = createVirtualDocument();
  const outer = doc.createElement('div');
  const inner = doc.createElement('span');
  outer.appendChild(inner);
  doc.body.appendChild(outer);
  let seen = null;
  let seenAfter = null;
  const ev = new VEvent('ping', { bubbles: true });
  outer.addEventListener('ping', (e) => { seen = e.composedPath(); seenAfter = e; });
  inner.dispatchEvent(ev);
  assert.ok(seen);
  assert.equal(seen[0], inner);
  assert.ok(seen.includes(outer));
  assert.ok(seen.includes(doc));
  assert.deepEqual(ev.composedPath(), []);
  assert.equal(seenAfter, ev);
});

test('cloneNode of a loaded img keeps natural size and complete state', () => {
  const doc = createVirtualDocument(null, { imageLoader: () => ({ width: 7, height: 9 }) });
  const img = doc.createElement('img');
  doc.body.appendChild(img);
  img.setAttribute('src', 'a.png');
  assert.equal(img.complete, true);
  const clone = img.cloneNode(false);
  assert.equal(clone.complete, true);
  assert.equal(clone.naturalWidth, 7);
  assert.equal(clone.naturalHeight, 9);
  assert.equal(clone.getAttribute('src'), 'a.png');
});

test('edge matrix: undefined/null/empty inputs stay safe', () => {
  const doc = createVirtualDocument();
  const div = doc.createElement('div');
  doc.body.appendChild(div);
  assert.equal(decodeEntities(null), 'null');
  assert.equal(decodeEntities(undefined), 'undefined');
  div.innerHTML = null;
  assert.equal(div.childNodes.length, 0);
  div.innerHTML = undefined;
  assert.equal(div.childNodes.length, 0);
  const el = doc.createElement('div');
  el.style.setProperty('color', null);
  assert.equal(el.style.cssText, '');
  el.attributes.set('id', undefined);
  assert.equal(el.getAttribute('id'), '');
  assert.equal(div.querySelectorAll(':empty').length, 0);
});

test('perf guard: 1500-element container with of-type queries stays linear-ish', () => {
  const doc = createVirtualDocument();
  const div = doc.createElement('div');
  doc.body.appendChild(div);
  let html = '';
  for (let i = 0; i < 1500; i++) html += `<p data-i="${i}">x</p>`;
  div.innerHTML = html;
  const t0 = Date.now();
  const hits = div.querySelectorAll('p:nth-of-type(odd)');
  const elapsed = Date.now() - t0;
  assert.equal(hits.length, 750);
  assert.ok(elapsed < 3000, `nth-of-type query took ${elapsed}ms`);
});
