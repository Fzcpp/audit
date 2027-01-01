import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { VElement, VText } from '../../src/air-vnode/nodes.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { SVG_NS, HTML_NS } from '../../src/air-vnode/helpers.mjs';
import { parseHtmlFragment } from '../../src/air-vnode/html-parser.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const previousInlineProvider = getInlineCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
  {},
);
const coreAdapter = createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });

before(() => {
  setInlineCoreAdapterProvider(coreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousInlineProvider);
});

// ---------------- P1-1: VElement must not expose non-standard .text ----------------

test('P1-1 childless VElement has no string .text property (M515 isTextNode compatibility)', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  d.body.appendChild(el);
  assert.equal(Object.getOwnPropertyDescriptor(VElement.prototype, 'text'), undefined);
  assert.equal('text' in el, false);
  assert.equal(typeof el.text, 'undefined');
  assert.equal(el.nodeType, 1);
  assert.equal(el.childNodes.length, 0);
  const looksLikeText = typeof el.text === 'string' && el.childNodes.length === 0;
  assert.equal(looksLikeText, false);
  el.textContent = 'Score: 10';
  const t = el.firstChild;
  assert.ok(t instanceof VText);
  assert.equal(t.nodeType, 3);
  assert.equal(t.data, 'Score: 10');
  assert.equal(t.nodeValue, 'Score: 10');
  assert.equal(t.textContent, 'Score: 10');
  assert.equal(typeof t.text, 'undefined');
  assert.equal(el.textContent, 'Score: 10');
  assert.equal(el.innerText, 'Score: 10');
});

// ---------------- P1-2: SVG context propagation & attribute key consistency ----------------

test('P1-2 svg.innerHTML keeps SVG tag/attribute case and round-trips linearGradient', () => {
  const d = createVirtualDocument();
  const host = d.createElement('div');
  d.body.appendChild(host);
  const svg = d.createElement('svg');
  host.appendChild(svg);
  svg.innerHTML = '<linearGradient id="lg" gradientUnits="userSpaceOnUse"></linearGradient>';
  const lg = d.getElementById('lg');
  assert.equal(lg.tagName, 'linearGradient');
  assert.equal(lg.parentNode, svg);
  assert.equal(lg.getAttribute('gradientUnits'), 'userSpaceOnUse');
  assert.equal(lg.getAttribute('gradientunits'), 'userSpaceOnUse');
  assert.equal(lg.hasAttribute('gradientUnits'), true);
  assert.deepEqual(lg.getAttributeNames(), ['id', 'gradientUnits']);
  assert.equal(lg.matches('[gradientUnits="userSpaceOnUse"]'), true);
  assert.equal(svg.innerHTML, '<linearGradient id="lg" gradientUnits="userSpaceOnUse"></linearGradient>');
  assert.equal(svg.querySelector('linearGradient'), lg);
  assert.equal(svg.getElementsByTagName('linearGradient').length, 1);
  assert.equal(svg.getElementsByTagName('LINEARGRADIENT').length, 1);
});

test('P1-2 pathLength set before SVG mount is canonicalized on adoption', () => {
  const d = createVirtualDocument();
  const host = d.createElement('div');
  d.body.appendChild(host);
  host.innerHTML = '<svg></svg>';
  const svg = host.firstChild;
  const p = d.createElement('path');
  p.setAttribute('pathLength', '12');
  assert.equal(p.getAttribute('pathLength'), '12');
  assert.equal(p.tagName, 'PATH');
  svg.appendChild(p);
  assert.equal(p.tagName, 'path');
  assert.equal(p._svgNamespace, true);
  assert.equal(p.getAttribute('pathLength'), '12');
  assert.equal(p.getAttribute('pathlength'), '12');
  assert.deepEqual(p.getAttributeNames(), ['pathLength']);
  assert.equal(p.matches('[pathLength]'), true);
  assert.equal(p.matches('[pathLength="12"]'), true);
  assert.ok(p.outerHTML.includes('pathLength="12"'));
  // Nested createElement subtree adopts SVG identity as a whole.
  const g = d.createElement('g');
  const circle = d.createElement('circle');
  circle.setAttribute('pathLength', '7');
  g.appendChild(circle);
  svg.appendChild(g);
  assert.equal(g.tagName, 'g');
  assert.equal(circle.tagName, 'circle');
  assert.equal(circle.getAttribute('pathLength'), '7');
  assert.equal(circle.matches('[pathLength="7"]'), true);
  assert.ok(g.outerHTML.includes('pathLength="7"'));
  // Adopted attrs stay stable after moving within the SVG tree.
  svg.insertBefore(p, p);
  assert.equal(p.getAttribute('pathLength'), '12');
});

test('P1-2 createElementNS respects namespace and preserves canonical SVG tag case', () => {
  const d = createVirtualDocument();
  const host = d.createElement('div');
  d.body.appendChild(host);
  host.innerHTML = '<svg></svg>';
  const svg = host.firstChild;
  const ns = d.createElementNS(SVG_NS, 'linearGradient');
  assert.equal(ns.tagName, 'linearGradient');
  assert.equal(ns._svgNamespace, true);
  ns.setAttribute('gradientUnits', 'userSpaceOnUse');
  assert.equal(ns.getAttribute('gradientUnits'), 'userSpaceOnUse');
  assert.deepEqual(ns.getAttributeNames(), ['gradientUnits']);
  svg.appendChild(ns);
  assert.equal(ns.getAttribute('gradientUnits'), 'userSpaceOnUse');
  assert.equal(ns.outerHTML, '<linearGradient gradientUnits="userSpaceOnUse"></linearGradient>');
  assert.ok(svg.innerHTML.includes('<linearGradient gradientUnits="userSpaceOnUse"></linearGradient>'));
  // SVG path created via createElementNS keeps pathLength key before mount.
  const p = d.createElementNS(SVG_NS, 'path');
  p.setAttribute('pathLength', '4');
  assert.equal(p.getAttribute('pathLength'), '4');
  svg.appendChild(p);
  assert.equal(p.getAttribute('pathLength'), '4');
  // HTML namespace stays HTML (lowercased attributes, uppercase tagName).
  const div = d.createElementNS(HTML_NS, 'div');
  assert.equal(div.tagName, 'DIV');
  div.setAttribute('viewBox', '0 0 1 1');
  assert.deepEqual(div.getAttributeNames(), ['viewbox']);
  const clip = d.createElementNS(SVG_NS, 'clipPath');
  assert.equal(clip.tagName, 'clipPath');
  clip.setAttribute('clipPathUnits', 'objectBoundingBox');
  assert.equal(clip.getAttribute('clipPathUnits'), 'objectBoundingBox');
  svg.appendChild(clip);
  assert.ok(svg.innerHTML.includes('<clipPath clipPathUnits="objectBoundingBox"></clipPath>'));
});

test('P1-2 SVG <title> parses child elements instead of RCDATA text', () => {
  const frag = parseHtmlFragment('<svg><title><tspan>hi</tspan></title></svg>');
  const svg = frag.firstChild;
  assert.equal(svg.tagName, 'svg');
  const title = svg.firstChild;
  assert.equal(title.tagName, 'title');
  assert.equal(title.childNodes.length, 1);
  assert.equal(title.firstChild.tagName, 'tspan');
  assert.equal(title.firstChild.textContent, 'hi');
  const d0 = createVirtualDocument();
  d0.body.appendChild(svg);
  assert.equal(d0.querySelectorAll('tspan').length, 1);
  assert.equal(d0.querySelector('tspan').textContent, 'hi');
  // innerHTML setter on an SVG element uses the SVG context.
  const d = createVirtualDocument();
  const host = d.createElement('div');
  d.body.appendChild(host);
  host.innerHTML = '<svg></svg>';
  const liveSvg = host.firstChild;
  liveSvg.innerHTML = '<title><tspan>hi</tspan></title>';
  assert.equal(liveSvg.querySelectorAll('tspan').length, 1);
  assert.equal(liveSvg.innerHTML, '<title><tspan>hi</tspan></title>');
  // HTML context RCDATA still works.
  const htmlFrag = parseHtmlFragment('<title><b>x</b></title>');
  assert.equal(htmlFrag.firstChild.tagName, 'TITLE');
  assert.equal(htmlFrag.firstChild.childNodes.length, 1);
  assert.equal(htmlFrag.firstChild.firstChild.nodeType, 3);
  assert.equal(htmlFrag.firstChild.textContent, '<b>x</b>');
});

test('P1-2 foreignObject subtree returns to HTML context; SVG siblings stay SVG', () => {
  const d = createVirtualDocument();
  const host = d.createElement('div');
  d.body.appendChild(host);
  host.innerHTML = '<svg><foreignObject><textarea>&lt;b&gt;</textarea><div viewBox="1">x</div></foreignObject><title><tspan>t</tspan></title></svg>';
  const svg = host.firstChild;
  const fo = svg.firstChild;
  assert.equal(fo.tagName, 'foreignObject');
  assert.equal(fo._svgNamespace, true);
  assert.equal(fo.firstChild.tagName, 'TEXTAREA');
  assert.equal(fo.firstChild._svgNamespace, false);
  assert.equal(fo.firstChild.textContent, '<b>');
  const div = fo.childNodes[1];
  assert.equal(div.tagName, 'DIV');
  assert.deepEqual(div.getAttributeNames(), ['viewbox']);
  assert.ok(div.outerHTML.includes('viewbox="1"'));
  const tspan = svg.querySelector('tspan');
  assert.equal(tspan.tagName, 'tspan');
  assert.equal(tspan._svgNamespace, true);
  assert.equal(svg.querySelectorAll('tspan').length, 1);
  assert.ok(svg.innerHTML.includes('<foreignObject><textarea>&lt;b&gt;</textarea><div viewbox="1">x</div></foreignObject>'));
  assert.ok(svg.innerHTML.includes('<title><tspan>t</tspan></title>'));
  // insertAdjacentHTML / outerHTML on SVG elements parse in the SVG context.
  svg.insertAdjacentHTML('beforeend', '<clipPath id="cp" clipPathUnits="objectBoundingBox"></clipPath>');
  const cp = d.getElementById('cp');
  assert.equal(cp.tagName, 'clipPath');
  assert.equal(cp._svgNamespace, true);
  assert.equal(cp.getAttribute('clipPathUnits'), 'objectBoundingBox');
  cp.outerHTML = '<g id="g2"><path pathLength="3"></path></g>';
  const g2 = d.getElementById('g2');
  assert.equal(g2.tagName, 'g');
  assert.equal(g2._svgNamespace, true);
  const innerPath = g2.firstChild;
  assert.equal(innerPath.tagName, 'path');
  assert.equal(innerPath.getAttribute('pathLength'), '3');
  assert.equal(d.getElementById('cp'), null);
  assert.ok(svg.innerHTML.includes('<g id="g2"><path pathLength="3"></path></g>'));
  // innerHTML on foreignObject parses HTML children.
  fo.innerHTML = '<div class="x">y</div>';
  assert.equal(fo.firstChild.tagName, 'DIV');
  assert.equal(fo.firstChild._svgNamespace, false);
  assert.equal(fo.firstChild.getAttribute('class'), 'x');
  assert.equal(fo.innerHTML, '<div class="x">y</div>');
});

test('P1-2 SVG camelCase filter tags and attributes serialize canonically', () => {
  const d = createVirtualDocument();
  const host = d.createElement('div');
  d.body.appendChild(host);
  host.innerHTML = '<svg viewBox="0 0 10 10"><defs><filter id="f"><feGaussianBlur stdDeviation="2"/></filter><clipPath id="c"><path d="M0 0"/></clipPath></defs></svg>';
  const svg = host.firstChild;
  const blur = svg.querySelector('feGaussianBlur');
  assert.equal(blur.tagName, 'feGaussianBlur');
  assert.equal(blur.getAttribute('stdDeviation'), '2');
  assert.equal(svg.querySelector('clipPath').tagName, 'clipPath');
  assert.ok(host.innerHTML.includes('<feGaussianBlur stdDeviation="2"></feGaussianBlur>'));
  assert.ok(host.innerHTML.includes('<clipPath id="c"><path d="M0 0"></path></clipPath>'));
  // Reparse the serialized SVG and confirm attributes survive.
  const reparsed = parseHtmlFragment(host.innerHTML);
  const svg2 = reparsed.firstChild;
  assert.equal(svg2.tagName, 'svg');
  assert.equal(svg2.getAttribute('viewBox'), '0 0 10 10');
  const d2 = createVirtualDocument();
  d2.body.appendChild(svg2);
  assert.equal(d2.querySelector('feGaussianBlur').getAttribute('stdDeviation'), '2');
  assert.equal(d2.querySelector('clipPath').tagName, 'clipPath');
});

// ---------------- P1-3: #id fast path semantics ----------------

test('P1-3 cloned template scoped query finds duplicate id inside clone', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="tpl"><span id="lbl">orig</span></div>';
  const tpl = d.getElementById('tpl');
  const origSpan = tpl.firstChild;
  const clone = tpl.cloneNode(true);
  assert.equal(clone.id, 'tpl');
  d.body.appendChild(clone);
  const clonedSpan = clone.firstChild;
  assert.notEqual(clonedSpan, origSpan);
  assert.equal(clonedSpan.id, 'lbl');
  assert.equal(clone.querySelector('#lbl'), clonedSpan);
  assert.equal(clone.querySelectorAll('#lbl').length, 1);
  assert.equal(clone.querySelector('#lbl').textContent, 'orig');
  assert.equal(clone.querySelector('span#lbl').textContent, 'orig');
  assert.equal(d.querySelector('#lbl'), origSpan);
  assert.equal(d.getElementById('lbl'), origSpan);
  const all = d.querySelectorAll('#lbl');
  assert.equal(all.length, 2);
  assert.equal(all[0], origSpan);
  assert.equal(all[1], clonedSpan);
});

test('P1-3 duplicate ids return all matches and consistent first match/order', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="dup" data-order="first"></div><div id="dup" data-order="second"></div>';
  const first = d.body.childNodes[0];
  const second = d.body.childNodes[1];
  assert.equal(d.querySelectorAll('#dup').length, 2);
  assert.deepEqual(d.querySelectorAll('#dup').map((e) => e.getAttribute('data-order')), ['first', 'second']);
  assert.equal(d.querySelectorAll('[id="dup"]').length, 2);
  assert.equal(d.querySelector('#dup'), first);
  assert.equal(d.getElementById('dup'), first);
  // Reordering keeps the first-in-tree-order invariant for getElementById/querySelector.
  d.body.insertBefore(second, first);
  assert.equal(d.getElementById('dup'), second);
  assert.deepEqual(d.querySelectorAll('#dup').map((e) => e.getAttribute('data-order')), ['second', 'first']);
  d.body.removeChild(second);
  assert.equal(d.getElementById('dup'), first);
  assert.equal(d.querySelector('#dup'), first);
  assert.equal(d.querySelectorAll('#dup').length, 1);
  // An external id mutation cannot make the fast path return a mismatching node.
  first._attrs.set('id', 'mutated');
  assert.equal(d.querySelector('#dup'), null);
  assert.equal(d.getElementById('dup'), null);
});

// ---------------- P2-1: pseudo-classes, DOM methods, attributes Map ----------------

test('P2-1 :focus-within matches ancestors of activeElement; :enabled only form controls', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="p"><input id="i"></div><div id="q"><input id="j"></div>';
  const p = d.getElementById('p');
  const i = d.getElementById('i');
  const q = d.getElementById('q');
  const j = d.getElementById('j');
  i.focus();
  assert.equal(i.matches(':focus'), true);
  assert.equal(i.matches(':focus-within'), true);
  assert.equal(p.matches(':focus-within'), true);
  assert.equal(q.matches(':focus-within'), false);
  assert.equal(d.querySelector('div:focus-within'), p);
  j.focus();
  assert.equal(q.matches(':focus-within'), true);
  assert.equal(p.matches(':focus-within'), false);
  assert.equal(d.querySelectorAll('div:focus-within').length, 1);
  i.blur();
  assert.equal(p.matches(':focus-within'), false);

  d.body.innerHTML = '<div id="d1"></div><span id="s1"></span><input id="in1">'
    + '<button id="b1"></button><button id="b2" disabled></button>'
    + '<select id="sel"></select><textarea id="ta"></textarea><fieldset id="fs"></fieldset>';
  assert.equal(d.getElementById('d1').matches(':enabled'), false);
  assert.equal(d.getElementById('s1').matches(':enabled'), false);
  assert.equal(d.getElementById('d1').matches(':disabled'), false);
  assert.equal(d.body.matches(':enabled'), false);
  assert.equal(d.documentElement.matches(':enabled'), false);
  assert.equal(d.getElementById('in1').matches(':enabled'), true);
  assert.equal(d.getElementById('b1').matches(':enabled'), true);
  assert.equal(d.getElementById('b2').matches(':disabled'), true);
  assert.equal(d.getElementById('b2').matches(':enabled'), false);
  assert.deepEqual(d.querySelectorAll(':enabled').map((e) => e.id), ['in1', 'b1', 'sel', 'ta', 'fs']);
  assert.deepEqual(d.querySelectorAll(':disabled').map((e) => e.id), ['b2']);
});

test('P2-1 replaceWith(self) is a no-op; multi-arg containing self follows DOM order', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="host"><span id="c"></span><b id="after"></b></div>';
  const host = d.getElementById('host');
  const c = d.getElementById('c');
  const after = d.getElementById('after');
  c.replaceWith(c);
  assert.equal(c.parentNode, host);
  assert.equal(host.firstChild, c);
  assert.equal(c.nextSibling, after);
  [c].forEach((e) => e.replaceWith(e));
  assert.equal(c.parentNode, host);
  assert.equal(host.childNodes.length, 2);
  const x = d.createElement('i');
  x.id = 'x';
  c.replaceWith(x, c);
  assert.deepEqual(host.children.map((e) => e.id), ['x', 'c', 'after']);
  c.replaceWith(c, 'tail');
  assert.deepEqual(host.childNodes.map((n) => (n.nodeType === 1 ? n.id : n.data)), ['x', 'c', 'tail', 'after']);
  after.replaceWith();
  assert.equal(d.getElementById('after'), null);
  assert.equal(host.children.map((e) => e.id).join(','), 'x,c');
});

test('P2-1 attributes Map direct writes route through attribute APIs and stay consistent', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="orig" class="a" style="color: red"></div>';
  const el = d.getElementById('orig');
  const attrs = el.attributes;
  assert.ok(attrs instanceof Map);
  assert.equal(attrs.get('id'), 'orig');
  assert.equal(attrs.has('class'), true);
  assert.equal(attrs.size, 3);
  assert.deepEqual([...attrs.keys()], ['id', 'class', 'style']);
  assert.deepEqual([...attrs.values()], ['orig', 'a', 'color: red']);
  const forEachSeen = [];
  attrs.forEach((v, k, map) => forEachSeen.push([k, v, map === attrs]));
  assert.deepEqual(forEachSeen, [['id', 'orig', true], ['class', 'a', true], ['style', 'color: red', true]]);
  assert.deepEqual([...attrs.entries()], [...attrs]);
  attrs.set('id', 'mutated');
  assert.equal(el.id, 'mutated');
  assert.equal(el.getAttribute('id'), 'mutated');
  assert.equal(d.getElementById('orig'), null);
  assert.equal(d.getElementById('mutated'), el);
  assert.equal(d.querySelector('#orig'), null);
  assert.equal(d.querySelector('#mutated'), el);
  assert.equal(el.matches('#orig'), false);
  assert.equal(el.matches('#mutated'), true);
  attrs.set('class', 'x y');
  assert.equal(el.className, 'x y');
  assert.equal(el.getAttribute('class'), 'x y');
  assert.equal(el.classList.contains('y'), true);
  assert.equal(el.matches('.x'), true);
  assert.equal(el.matches('.a'), false);
  assert.equal(d.querySelectorAll('.x').length, 1);
  attrs.set('style', 'color: blue; font-size: 12px');
  assert.equal(el.style.color, 'blue');
  assert.equal(el.style.fontSize, '12px');
  assert.equal(el.getAttribute('style'), 'color: blue; font-size: 12px');
  assert.ok(el.outerHTML.includes('style="color: blue; font-size: 12px"'));
  assert.equal(attrs.delete('id'), true);
  assert.equal(attrs.delete('id'), false);
  assert.equal(el.hasAttribute('id'), false);
  assert.equal(d.getElementById('mutated'), null);
  assert.equal(d.querySelector('#mutated'), null);
  attrs.set('data-k', 'v');
  assert.equal(el.getAttribute('data-k'), 'v');
  assert.equal(attrs.get('data-k'), 'v');
  attrs.clear();
  assert.equal(attrs.size, 0);
  assert.equal(el.getAttributeNames().length, 0);
  assert.equal(el.className, '');
  assert.equal(el.style.color, '');
  assert.equal(el.hasAttribute('class'), false);
  assert.equal(el.hasAttribute('style'), false);
  assert.equal(el.outerHTML, '<div></div>');
});

// ---------------- P2-2: selector parser valid CSS ----------------

test('P2-2 valid CSS edge selectors do not throw SelectorSyntaxError', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<ul><li class="foo">1</li><li>2</li></ul><div><span>x</span></div>';
  assert.equal(d.querySelector('li:nth-child(2n of .foo)'), null);
  assert.equal(d.querySelectorAll('li:nth-child(2n of .foo)').length, 0);
  assert.equal(d.querySelector('li:nth-last-child(2n of .foo)'), null);
  assert.equal(d.querySelector('span:not(div > span)'), null);
  assert.equal(d.querySelectorAll('span:not(div > span)').length, 0);
  assert.equal(d.querySelector('span:not(div span)'), null);
  assert.equal(d.querySelector('li:nth-child(2)').textContent, '2');
});

test('P2-2 escaped attribute values, case flag, unicode and escaped identifiers', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  el.id = 'dq';
  el.setAttribute('data-x', 'a"b');
  el.setAttribute('data-y', 'a]b');
  d.body.appendChild(el);
  assert.equal(d.querySelector('[data-x="a\\"b"]'), el);
  assert.equal(el.matches('[data-x="a\\"b"]'), true);
  assert.equal(d.querySelector('[data-x=\'a"b\']'), el);
  assert.equal(d.querySelector('[data-y=a\\]b]'), el);
  assert.equal(el.matches('[data-y=a\\]b]'), true);

  const a = d.createElement('a');
  a.id = 'l1';
  a.setAttribute('href', 'HTTPS://Example.com/Path');
  d.body.appendChild(a);
  assert.equal(d.querySelector('a[href="https://example.com/path" i]'), a);
  assert.equal(a.matches('a[href="https://example.com/path" i]'), true);
  assert.equal(d.querySelector('a[href="https://example.com/path"]'), null);
  assert.equal(d.querySelector('a[href^="https://example.com" i]'), a);
  assert.equal(d.querySelector('a[href$="path" i]'), a);
  assert.equal(d.querySelector('a[href*="EXAMPLE" i]'), a);
  assert.equal(d.querySelector('a[href="https://example.com/path" s]'), null);
  assert.equal(a.matches('a[href="HTTPS://Example.com/Path" s]'), true);

  const cn = d.createElement('div');
  cn.id = '菜单';
  cn.className = '按钮 主按钮';
  d.body.appendChild(cn);
  const escaped = d.createElement('div');
  escaped.id = 'foo:bar';
  escaped.className = 'a:b';
  d.body.appendChild(escaped);
  assert.equal(d.querySelector('#菜单'), cn);
  assert.equal(d.querySelector('.按钮'), cn);
  assert.equal(d.body.querySelector('.按钮'), cn);
  assert.equal(d.querySelectorAll('#菜单').length, 1);
  assert.equal(cn.matches('.主按钮'), true);
  assert.equal(d.querySelector('#foo\\:bar'), escaped);
  assert.equal(d.querySelector('.a\\:b'), escaped);
  assert.equal(d.querySelectorAll('#foo\\:bar').length, 1);
  assert.equal(escaped.matches('#foo\\:bar'), true);
  assert.equal(escaped.matches('.a\\:b'), true);
});

// ---------------- P2-1 opportunistic items ----------------

test('cross-document adopt prunes migrated subtree dirty records from the old document', () => {
  const d1 = createVirtualDocument();
  const d2 = createVirtualDocument();
  d1.body.innerHTML = '<div id="m"><span id="mchild">x</span></div>';
  d1.flushDirtyBatch({ notify: false });
  const m = d1.getElementById('m');
  const mchild = d1.getElementById('mchild');
  m.setAttribute('data-a', '1');
  mchild.textContent = 'y';
  assert.equal(d1.dirtyPendingCount, 2);
  d2.body.appendChild(m);
  const oldBatch = d1.flushDirtyBatch({ notify: false });
  assert.equal(oldBatch.some((r) => r.node === m || r.node === mchild), false);
  assert.equal(d2.getElementById('m'), m);
  assert.equal(d2.getElementById('mchild'), mchild);
  assert.equal(m.ownerDocument, d2);
  assert.equal(mchild.ownerDocument, d2);
  assert.equal(d1.getElementById('m'), null);
  assert.equal(d1.getElementById('mchild'), null);
});

test('classList supports forEach and value getter/setter', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  d.body.appendChild(el);
  el.className = 'a b c';
  const seen = [];
  el.classList.forEach((token, index, list) => seen.push([token, index, list === el.classList]));
  assert.deepEqual(seen, [['a', 0, true], ['b', 1, true], ['c', 2, true]]);
  assert.equal(el.classList.value, 'a b c');
  el.classList.value = 'x y';
  assert.equal(el.className, 'x y');
  assert.equal(el.getAttribute('class'), 'x y');
  assert.equal(el.classList.contains('x'), true);
  el.classList.value = '';
  assert.equal(el.classList.length, 0);
  assert.equal(el.hasAttribute('class'), true);
  assert.equal(el.getAttribute('class'), '');
  assert.throws(() => el.classList.forEach(null), TypeError);
});

test('synchronous frame scheduler delivers callback mutations on the rescheduled frame', () => {
  const d = createVirtualDocument(null, { frameScheduler: { requestFrame(cb) { cb(); } } });
  const el = d.createElement('div');
  d.body.appendChild(el);
  d.flushDirtyBatch({ notify: false });
  const seen = [];
  d.onDirtyBatch((batch) => {
    seen.push(batch);
    if (seen.length === 1) el.className = 'second';
  });
  el.setAttribute('data-a', '1');
  assert.equal(seen.length, 2);
  assert.ok((seen[0][0].mask & DIRTY.ATTR) !== 0);
  assert.ok((seen[1][0].mask & DIRTY.CLASS) !== 0);
  assert.equal(d.hasPendingDirty(), false);
  assert.equal(d._deliveryScheduled, false);
  el.setAttribute('data-b', '2');
  assert.equal(seen.length, 3);
  assert.equal(d.hasPendingDirty(), false);
  assert.equal(d._deliveryScheduled, false);
});
