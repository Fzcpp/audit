import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { parseHtmlFragment } from '../../src/air-vnode/html-parser.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const v5Instance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const v5Adapter = createInlineCoreAdapter({ exports: v5Instance.exports, memory: v5Instance.exports.memory });
const initialProvider = getInlineCoreAdapterProvider();

before(() => {
  setInlineCoreAdapterProvider(() => v5Adapter);
});

after(() => {
  setInlineCoreAdapterProvider(initialProvider);
});

test('style object supports camelCase props and cssText round-trip', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  d.body.appendChild(el);
  el.style.color = 'red';
  el.style.backgroundColor = 'blue';
  assert.equal(el.style.color, 'red');
  assert.equal(el.style.getPropertyValue('background-color'), 'blue');
  assert.equal(el.style.cssText, 'color: red; background-color: blue');
  assert.equal(el.style.length, 2);
  assert.equal(el.style.item(0), 'color');
  el.style.cssText = 'font-weight: bold; margin-top: 4px !important';
  assert.equal(el.style.fontWeight, 'bold');
  assert.equal(el.style.getPropertyValue('margin-top'), '4px');
  assert.equal(el.style.getPropertyPriority('margin-top'), 'important');
  assert.equal(el.style.color, '');
});

test('style setProperty/removeProperty and priority handling', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  el.style.setProperty('padding-left', '8px');
  assert.equal(el.style.paddingLeft, '8px');
  el.style.setProperty('padding-left', '10px', 'important');
  assert.equal(el.style.getPropertyValue('paddingLeft'), '10px');
  assert.equal(el.style.removeProperty('padding-left'), '10px');
  assert.equal(el.style.getPropertyValue('padding-left'), '');
  assert.equal(el.style.removeProperty('padding-left'), '');
  el.style.setProperty('--custom', 'v1');
  assert.equal(el.style.getPropertyValue('--custom'), 'v1');
  assert.ok(el.style.cssText.includes('--custom: v1'));
});

test('style attribute and style object stay in sync via setAttribute', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  el.setAttribute('style', 'color: green; opacity: 0.5');
  assert.equal(el.style.color, 'green');
  assert.equal(el.style.opacity, '0.5');
  assert.equal(el.getAttribute('style'), 'color: green; opacity: 0.5');
  el.style.color = 'pink';
  assert.ok(el.getAttribute('style').includes('color: pink'));
});

test('innerHTML setter parses and outerHTML/innerHTML getters serialize round-trip', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  el.innerHTML = '<span class="x">A &amp; B</span><br><input type="text" value="v1">';
  assert.equal(el.querySelector('span').textContent, 'A & B');
  assert.equal(el.querySelector('span').className, 'x');
  assert.equal(el.querySelector('br').tagName, 'BR');
  assert.equal(el.querySelector('input').getAttribute('value'), 'v1');
  const html = el.innerHTML;
  assert.ok(html.includes('<span class="x">A &amp; B</span>'));
  assert.ok(html.includes('<br>'));
  assert.ok(html.includes('<input type="text" value="v1">'));
  const outer = el.outerHTML;
  assert.ok(outer.startsWith('<div>'));
  assert.ok(outer.endsWith('</div>'));
});

test('innerHTML escapes text and attribute values on serialize', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  el.textContent = 'a < b & c > d';
  assert.equal(el.innerHTML, 'a &lt; b &amp; c &gt; d');
  const host = d.createElement('div');
  host.innerHTML = '<span title="x &quot;y&quot;">t</span>';
  assert.equal(host.querySelector('span').getAttribute('title'), 'x "y"');
  assert.ok(host.innerHTML.includes('title="x &quot;y&quot;"'));
});

test('parser decodes named, decimal and hex entities including nbsp', () => {
  const frag = parseHtmlFragment('&lt;a&gt; &amp; &#65; &#x42; &quot;q&quot; &#39;s&#39; &nbsp;end');
  assert.equal(frag.textContent, '<a> & A B "q" \'s\' \u00a0end');
});

test('parser handles quoted, unquoted and boolean attributes', () => {
  const frag = parseHtmlFragment(`<div a="1" b='2' c=3 disabled>x</div>`);
  const div = frag.firstChild;
  assert.equal(div.getAttribute('a'), '1');
  assert.equal(div.getAttribute('b'), '2');
  assert.equal(div.getAttribute('c'), '3');
  assert.equal(div.getAttribute('disabled'), '');
  assert.equal(div.hasAttribute('disabled'), true);
});

test('parser handles void tags, self-closing and comments', () => {
  const frag = parseHtmlFragment('<br><hr/><img src="a.png"><!-- note --><custom/>tail');
  const kinds = [...frag.childNodes].map((n) => (n.nodeType === 8 ? 'comment' : n.nodeName));
  assert.deepEqual(kinds, ['BR', 'HR', 'IMG', 'comment', 'CUSTOM', '#text']);
  const img = frag.childNodes[2];
  assert.equal(img.getAttribute('src'), 'a.png');
  assert.equal(img.childNodes.length, 0);
});

test('parser treats script/style/textarea/title as rawtext', () => {
  const frag = parseHtmlFragment('<script>if (a<b) { c()</'+'script><style>.x > .y {}</style>');
  const script = frag.querySelector ? null : null;
  void script;
  const [s, st] = frag.childNodes;
  assert.equal(s.tagName, 'SCRIPT');
  assert.equal(s.textContent, 'if (a<b) { c()');
  assert.equal(st.tagName, 'STYLE');
  assert.equal(st.textContent, '.x > .y {}');
  // 序列化时 rawtext 内容不应被转义
  const host = createVirtualDocument().createElement('div');
  host.appendChild(s.cloneNode(true));
  assert.ok(host.innerHTML.includes('if (a<b)'));
});

test('parser is tolerant: unclosed tags at EOF and stray end tags', () => {
  const frag = parseHtmlFragment('<div><span>open');
  const div = frag.firstChild;
  assert.equal(div.tagName, 'DIV');
  assert.equal(div.firstChild.tagName, 'SPAN');
  assert.equal(div.textContent, 'open');
  const frag2 = parseHtmlFragment('hello</p></div><b>ok</b>');
  assert.equal(frag2.textContent, 'hellook');
  assert.equal(frag2.querySelector ? frag2.lastChild.tagName : frag2.lastChild.tagName, 'B');
});

test('parser skips doctype and processing instructions', () => {
  const frag = parseHtmlFragment('<!DOCTYPE html><?xml version="1.0"?><p>ok</p>');
  assert.equal(frag.childNodes.length, 1);
  assert.equal(frag.firstChild.tagName, 'P');
});

test('parseHtmlFragment with ownerDocument adopts nodes', () => {
  const d = createVirtualDocument();
  const frag = parseHtmlFragment('<p id="z">hi</p>', { ownerDocument: d });
  assert.equal(frag.firstChild.ownerDocument, d);
  assert.equal(frag.firstChild.tagName, 'P');
});

test('buildDocumentFromHtml builds html/head/body skeleton with content', () => {
  const doc = buildDocumentFromHtml(
    '<!DOCTYPE html><html lang="en"><head><title>T</title></head><body><p id="p1">Hello</p></body></html>',
  );
  assert.equal(doc.documentElement.tagName, 'HTML');
  assert.equal(doc.documentElement.getAttribute('lang'), 'en');
  assert.equal(doc.head.querySelector('title').textContent, 'T');
  assert.equal(doc.body.querySelector('#p1').textContent, 'Hello');
  assert.equal(doc.getElementById('p1').textContent, 'Hello');
  assert.equal(doc.dirtyPendingCount, 0);
});

test('buildDocumentFromHtml without html wrapper puts nodes into body', () => {
  const doc = buildDocumentFromHtml('<p id="x">one</p><p>two</p>');
  assert.equal(doc.body.childNodes.length, 2);
  assert.equal(doc.getElementById('x').textContent, 'one');
  const doc2 = buildDocumentFromHtml('');
  assert.equal(doc2.body.childNodes.length, 0);
  assert.equal(doc2.documentElement.tagName, 'HTML');
});

test('outerHTML setter replaces element in parent', () => {
  const d = createVirtualDocument();
  const host = d.createElement('div');
  host.innerHTML = '<span id="s">old</span>';
  d.body.appendChild(host);
  const span = host.querySelector('#s');
  span.outerHTML = '<b id="b">new</b>';
  assert.equal(host.querySelector('#b').textContent, 'new');
  assert.equal(host.querySelector('#s'), null);
  assert.equal(d.getElementById('s'), null);
  assert.equal(d.getElementById('b').textContent, 'new');
});

test('style changes enqueue STYLE dirty mask', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  d.body.appendChild(el);
  d.flushDirtyBatch();
  el.style.color = 'red';
  const batch = d.flushDirtyBatch();
  const rec = batch.find((r) => r.node === el);
  assert.ok(rec);
  assert.ok((rec.mask & DIRTY.STYLE) !== 0);
});
