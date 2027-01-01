/**
 * M633 gap fixes: HTML ASCII-whitespace class tokenization (NBSP stays inside
 * tokens), cssFloat/float alias, legacy semicolon-less + C1 numeric entity
 * decoding (with in-attribute guard), classList numeric indexing +
 * entries/keys/values, list namedItem, getElementsByTagNameNS on
 * element/document/fragment/template-content scopes, VFragment queries,
 * indexed children (still a static Array).
 * Deferred (see audit/out/m633-air-vnode/report.md): table foster parenting,
 * implied end tags, live HTMLCollection.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { parseHtmlFragment } from '../../src/air-vnode/html-parser.mjs';
import { decodeEntities } from '../../src/air-vnode/serialize.mjs';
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

test('class tokens split only on ASCII whitespace (NBSP stays in token)', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.className = 'a\u00A0b c\td';
  assert.deepEqual([...el.classList], ['a\u00A0b', 'c', 'd']);
  assert.equal(el.getAttribute('class'), 'a\u00A0b c d');
  el.classList.add('x\u00A0y');
  assert.ok(el.classList.contains('x\u00A0y'));
  // Real ASCII whitespace still throws.
  assert.throws(() => el.classList.add('a b'), TypeError);
  assert.throws(() => el.classList.add('a\tb'), TypeError);
  // Query side agrees: [attr~=] tokenizes on ASCII whitespace only.
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  host.innerHTML = '<span data-x="a\u00A0b c">t</span>';
  assert.equal(host.querySelector('[data-x~="a\u00A0b"]').tagName, 'SPAN');
  assert.equal(host.querySelector('[data-x~="c"]').tagName, 'SPAN');
  assert.equal(host.getElementsByClassName('a\u00A0b').length, 0);
  el.classList.add('a\u00A0b');
  host.appendChild(el);
  assert.equal(host.getElementsByClassName('a\u00A0b').length, 1);
});

test('style cssFloat and float alias one entry', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.style.cssFloat = 'left';
  assert.equal(el.style.cssText, 'float: left');
  assert.equal(el.style.float, 'left');
  assert.equal(el.style.getPropertyValue('float'), 'left');
  assert.equal(el.style.getPropertyValue('cssFloat'), 'left');
  el.style.float = 'right';
  assert.equal(el.style.cssFloat, 'right');
  assert.equal(el.style.cssText, 'float: right');
  assert.equal(el.style.length, 1);
  el.style.setProperty('cssFloat', 'none');
  assert.equal(el.style.cssText, 'float: none');
});

test('entity decoding: legacy no-semicolon named refs in text context', () => {
  assert.equal(decodeEntities('&amp x'), '& x');
  assert.equal(decodeEntities('&copy y'), '\u00a9 y');
  assert.equal(decodeEntities('&nbspx'), '\u00a0x');
  assert.equal(decodeEntities('&lt&lt'), '<<');
  // Longest-prefix wins; unknown names stay literal.
  assert.equal(decodeEntities('&unknown; &apos'), '&unknown; &apos');
  // Uppercase semicolon forms decode (HTML table); mixed case stays literal.
  assert.equal(decodeEntities('&AMP; &COPY;'), '& \u00a9');
  assert.equal(decodeEntities('&Amp;'), '&Amp;');
  // Numeric refs without semicolon are consumed.
  assert.equal(decodeEntities('&#65x'), 'Ax');
  assert.equal(decodeEntities('&#x41x'), 'Ax');
});

test('entity decoding: in-attribute legacy guard keeps &name= / &name<alnum> literal', () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  host.innerHTML = '<a href="?a=1&ampx=2&copy=3" title="&amp;">t</a>';
  const a = host.querySelector('a');
  assert.equal(a.getAttribute('href'), '?a=1&ampx=2&copy=3');
  assert.equal(a.getAttribute('title'), '&');
  // Direct API with the attribute context opts in to the same guard.
  assert.equal(decodeEntities('?x&amp=1', { inAttribute: true }), '?x&amp=1');
  assert.equal(decodeEntities('?x&amp y', { inAttribute: true }), '?x& y');
  // Default (text) context decodes regardless of the following char.
  assert.equal(decodeEntities('?x&amp=1'), '?x&=1');
});

test('numeric refs: C1 windows-1252 remap, unmapped C1 points stay', () => {
  assert.equal(decodeEntities('&#128;'), '\u20ac');
  assert.equal(decodeEntities('&#150;'), '\u2013');
  assert.equal(decodeEntities('&#153;'), '\u2122');
  assert.equal(decodeEntities('&#129;'), '\u0081');
  assert.equal(decodeEntities('&#141;'), '\u008d');
  // Pre-existing behavior intact: hex form and FFFD mapping.
  assert.equal(decodeEntities('&#x80;'), '\u20ac');
  assert.equal(decodeEntities('&#0;&#xD800;'), '\uFFFD\uFFFD');
});

test('classList numeric indexing and iterator methods read live tokens', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.className = 'a b';
  assert.equal(el.classList[0], 'a');
  assert.equal(el.classList[1], 'b');
  assert.equal(el.classList[2], undefined);
  assert.deepEqual([...el.classList.keys()], [0, 1]);
  assert.deepEqual([...el.classList.values()], ['a', 'b']);
  assert.deepEqual([...el.classList.entries()], [[0, 'a'], [1, 'b']]);
  el.classList.add('c');
  assert.equal(el.classList[2], 'c');
  assert.equal(el.classList.length, 3);
  el.classList.remove('a');
  assert.equal(el.classList[0], 'b');
  // Clone keeps a working indexed surface.
  const clone = el.cloneNode(false);
  assert.equal(clone.classList[0], 'b');
  assert.equal(clone.className, 'b c');
});

test('collection namedItem matches id/name in order; children gains item()', () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  host.innerHTML = '<span id="s1">a</span><span name="n1">b</span><span id="dup">c</span><span name="dup">d</span>';
  const list = host.getElementsByTagName('span');
  assert.equal(typeof list.namedItem, 'function');
  assert.equal(list.namedItem('s1').textContent, 'a');
  assert.equal(list.namedItem('n1').textContent, 'b');
  assert.equal(list.namedItem('dup').textContent, 'c');
  assert.equal(list.namedItem('missing'), null);
  // querySelectorAll lists carry namedItem too; children is still an Array.
  assert.equal(host.querySelectorAll('span').namedItem('n1').textContent, 'b');
  const kids = host.children;
  assert.ok(Array.isArray(kids));
  assert.equal(kids.item(0).textContent, 'a');
  assert.equal(kids.item(99), null);
});

test('getElementsByTagNameNS filters by namespace + local name (case-insensitive local)', () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  host.innerHTML = '<svg><circle id="c1"></circle><path id="p1"></path></svg><span id="s9">x</span>';
  const SVG = 'http://www.w3.org/2000/svg';
  const HTML = 'http://www.w3.org/1999/xhtml';
  assert.equal(host.getElementsByTagNameNS(SVG, 'circle').length, 1);
  assert.equal(host.getElementsByTagNameNS(SVG, 'CIRCLE').length, 1);
  assert.equal(host.getElementsByTagNameNS(HTML, 'span').length, 1);
  // '*' counts the <svg> root itself plus circle/path (browser behavior).
  assert.equal(host.getElementsByTagNameNS(SVG, '*').length, 3);
  assert.equal(host.getElementsByTagNameNS(null, 'path').length, 1);
  assert.equal(doc.getElementsByTagNameNS(SVG, '*').length, 3);
  assert.equal(host.getElementsByTagNameNS('http://example.invalid/ns', '*').length, 0);
});

test('VFragment exposes scoped queries; template content gains tagNS', () => {
  const frag = parseHtmlFragment('<span class="q">a</span><svg><circle id="c"></circle></svg>');
  assert.equal(frag.querySelector('.q').textContent, 'a');
  assert.equal(frag.querySelectorAll('span').length, 1);
  assert.equal(frag.getElementsByTagName('span').length, 1);
  assert.equal(frag.getElementsByClassName('q').length, 1);
  assert.equal(frag.getElementsByTagNameNS('http://www.w3.org/2000/svg', 'circle').length, 1);

  const doc = createVirtualDocument();
  const tpl = doc.createElement('template');
  tpl.innerHTML = '<svg><path id="p"></path></svg><b>x</b>';
  assert.equal(tpl.content.getElementsByTagNameNS('http://www.w3.org/2000/svg', 'path').length, 1);
  assert.equal(tpl.getElementsByTagNameNS(null, 'b').length, 1);
});

test('entity/class edge matrix: empty, null-ish and duplicate inputs stay safe', () => {
  assert.equal(decodeEntities(''), '');
  assert.equal(decodeEntities('&'), '&');
  assert.equal(decodeEntities('&#;'), '&#;');
  assert.equal(decodeEntities('plain text'), 'plain text');
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.className = '';
  assert.equal(el.classList.length, 0);
  assert.equal(el.classList[0], undefined);
  assert.deepEqual([...el.classList], []);
  el.className = '  a  a  ';
  assert.deepEqual([...el.classList], ['a']);
});

test('perf guard: long entity stream and long class list stay linear-ish', () => {
  const big = '&amp;'.repeat(20000) + '&#65;'.repeat(20000);
  const t0 = Date.now();
  const out = decodeEntities(big);
  assert.equal(out.length, 40000);
  assert.ok(Date.now() - t0 < 2000, 'entity decode must not be quadratic');
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.className = Array.from({ length: 5000 }, (_, i) => `c${i}`).join(' ');
  assert.equal(el.classList.length, 5000);
  assert.equal(el.classList[4999], 'c4999');
});
