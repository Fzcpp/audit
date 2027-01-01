/**
 * M599 gap fixes: SVG/CDATA text nodes, template.content view,
 * namespace attribute surface, void serialization visibility.
 * G2 (HTML self-close restriction) stays documented tolerance.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { parseHtmlFragment } from '../../src/air-vnode/html-parser.mjs';
import { serializeNode } from '../../src/air-vnode/serialize.mjs';
import { VCDataSection } from '../../src/air-vnode/nodes.mjs';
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

test('SVG CDATA parses as a CDATA text node and serializes back', () => {
  const frag = parseHtmlFragment('<svg><![CDATA[if(a<b)c()]]></svg>');
  const svg = frag.firstChild;
  assert.equal(svg.childNodes.length, 1);
  assert.equal(svg.firstChild.nodeType, 4);
  assert.equal(svg.textContent, 'if(a<b)c()');
  assert.equal(serializeNode(svg.firstChild), '<![CDATA[if(a<b)c()]]>');
  assert.equal(svg.innerHTML, '<![CDATA[if(a<b)c()]]>');
  const host = parseHtmlFragment('<div>a<![CDATA[b]]>c</div>');
  assert.equal(host.firstChild.textContent, 'abc');
});

test('CDATA edge inputs: unterminated and bracket content stay literal', () => {
  assert.equal(parseHtmlFragment('<svg><![CDATA[abc').firstChild.textContent, 'abc');
  assert.equal(parseHtmlFragment('<svg><![CDATA[a]]b]]></svg>').firstChild.textContent, 'a]]b');
  const doc = createVirtualDocument();
  const section = doc.createCDATASection('q');
  assert.equal(section.nodeType, 4);
  assert.ok(section instanceof VCDataSection);
  assert.equal(section.data, 'q');
  assert.equal(section.cloneNode().data, 'q');
});

test('template content is a fragment view over its own children', () => {
  const doc = createVirtualDocument();
  const tpl = doc.createElement('template');
  tpl.innerHTML = '<span class="q">v</span>';
  assert.equal(tpl.content.nodeType, 11);
  assert.equal(tpl.content, tpl.content);
  assert.equal(tpl.childNodes.length, 1);
  assert.equal(tpl.content.querySelector('.q').textContent, 'v');
  const span = doc.createElement('span');
  span.textContent = 'hi';
  tpl.appendChild(span);
  assert.equal(tpl.content.childNodes.length, 2);
  assert.equal(span.parentNode, tpl.content);
  tpl.append(' tail');
  assert.equal(tpl.textContent, 'vhi tail');
  const host = doc.createElement('div');
  host.appendChild(tpl.content.querySelector('span'));
  assert.equal(host.querySelector('span').textContent, 'v');
  assert.equal(tpl.content.querySelectorAll('span').length, 1);
});

test('template parse, clone and serialization keep content inert', () => {
  const frag = parseHtmlFragment('<template><li>one</li></template>');
  const tpl = frag.firstChild;
  assert.equal(tpl.content.querySelector('li').textContent, 'one');
  assert.equal(tpl.outerHTML, '<template><li>one</li></template>');
  const clone = tpl.cloneNode(true);
  assert.notEqual(clone.content, tpl.content);
  clone.content.querySelector('li').textContent = 'two';
  assert.equal(tpl.content.querySelector('li').textContent, 'one');
  assert.equal(clone.content.querySelector('li').textContent, 'two');
});

test('namespace surface resolves by fixed element identity', () => {
  const doc = createVirtualDocument();
  const div = doc.createElement('div');
  assert.equal(div.namespaceURI, 'http://www.w3.org/1999/xhtml');
  assert.equal(div.localName, 'div');
  assert.equal(div.prefix, null);
  const circle = doc.createElementNS('http://www.w3.org/2000/svg', 'circle');
  assert.equal(circle.namespaceURI, 'http://www.w3.org/2000/svg');
  assert.equal(circle.localName, 'circle');
  assert.equal(circle.prefix, null);
  const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttributeNS('http://www.w3.org/2000/svg', 'viewbox', '0 0 1 1');
  assert.equal(svg.getAttribute('viewBox'), '0 0 1 1');
  assert.equal(svg.getAttributeNS('http://www.w3.org/2000/svg', 'viewbox'), '0 0 1 1');
  assert.equal(svg.hasAttributeNS('', 'viewBox'), true);
  svg.removeAttributeNS(null, 'viewbox');
  assert.equal(svg.hasAttribute('viewBox'), false);
  div.setAttributeNS(null, 'data-x', '1');
  assert.equal(div.getAttributeNS('', 'data-x'), '1');
  assert.equal(div.getAttributeNS('http://www.w3.org/1999/xhtml', 'data-x'), '1');
  assert.equal(div.getAttributeNS('http://www.w3.org/1999/xlink', 'href'), null);
  assert.throws(() => div.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', '#'), TypeError);
  assert.throws(() => div.setAttributeNS(null, '', 'x'), TypeError);
});

test('void children stay visible in serialization instead of dropping', () => {
  const doc = createVirtualDocument();
  const br = doc.createElement('br');
  br.appendChild(doc.createTextNode('x'));
  assert.equal(br.innerHTML, 'x');
  assert.equal(br.outerHTML, '<br>x</br>');
  assert.equal(br.textContent, 'x');
  const img = doc.createElement('img');
  img.innerHTML = '<b>y</b>';
  assert.equal(img.childNodes.length, 1);
  assert.equal(img.outerHTML, '<img><b>y</b></img>');
  assert.equal(doc.createElement('br').outerHTML, '<br>');
  assert.equal(doc.createElement('img').outerHTML, '<img>');
});

test('edge matrix: null and empty namespace/template inputs stay safe', () => {
  const doc = createVirtualDocument();
  const div = doc.createElement('div');
  assert.equal(div.getAttributeNS(undefined, undefined), null);
  assert.equal(div.hasAttributeNS(null, null), false);
  div.removeAttributeNS(null, null);
  const tpl = doc.createElement('template');
  tpl.innerHTML = null;
  assert.equal(tpl.content.childNodes.length, 0);
  tpl.replaceChildren();
  assert.equal(tpl.content.childNodes.length, 0);
  tpl.append();
  assert.equal(tpl.content.childNodes.length, 0);
  const section = doc.createCDATASection(null);
  assert.equal(section.data, '');
  assert.equal(section.cloneNode().data, '');
  assert.equal(doc.createElement('div').content, undefined);
});

test('perf guard: 1500 CDATA sections parse linearly', () => {
  let html = '<svg>';
  for (let i = 0; i < 1500; i++) html += `<![CDATA[x${i}]]>`;
  html += '</svg>';
  const t0 = Date.now();
  const frag = parseHtmlFragment(html);
  const elapsed = Date.now() - t0;
  assert.equal(frag.firstChild.childNodes.length, 1500);
  assert.equal(frag.firstChild.firstChild.nodeType, 4);
  assert.ok(elapsed < 3000, `CDATA parse took ${elapsed}ms`);
});
