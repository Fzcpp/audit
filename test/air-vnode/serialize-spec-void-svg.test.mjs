/**
 * M1030 serialize spec: void elements, non-void/SVG end tags, SVG case
 * preservation, and serialize -> parse round trips (parser read-only).
 * Pure Node; no Chrome.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { parseHtmlFragment } from '../../src/air-vnode/html-parser.mjs';
import { serializeNode } from '../../src/air-vnode/serialize.mjs';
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

const HTML_VOID = ['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'];

function roundTrip(html) {
  const frag = parseHtmlFragment(html);
  const serialized = [...frag.childNodes].map((c) => serializeNode(c)).join('');
  const reparsed = parseHtmlFragment(serialized);
  const reserialized = [...reparsed.childNodes].map((c) => serializeNode(c)).join('');
  return { frag, serialized, reparsed, reserialized };
}

test('void HTML elements serialize with no end tag and no self-close slash', () => {
  const doc = createVirtualDocument();
  for (const tag of HTML_VOID) {
    assert.equal(doc.createElement(tag).outerHTML, `<${tag}>`, tag);
  }
  const img = doc.createElement('img');
  img.setAttribute('src', 'x.png');
  assert.equal(img.outerHTML, '<img src="x.png">');
  const input = doc.createElement('input');
  input.setAttribute('type', 'text');
  input.setAttribute('value', 'a "b" & c');
  assert.equal(input.outerHTML, '<input type="text" value="a &quot;b&quot; &amp; c">');
  // Parsed voids round-trip identically (no `</img>`, no `/>` invented).
  for (const tag of HTML_VOID) {
    const { serialized, reserialized } = roundTrip(`<div><${tag} data-k="v"></div>`);
    assert.equal(serialized, `<div><${tag} data-k="v"></div>`, tag);
    assert.equal(reserialized, serialized, tag);
  }
});

test('non-void empty HTML elements emit explicit end tags', () => {
  const doc = createVirtualDocument();
  for (const tag of ['div', 'span', 'p', 'script', 'select', 'textarea']) {
    assert.equal(doc.createElement(tag).outerHTML, `<${tag}></${tag}>`, tag);
  }
  const { serialized, reserialized } = roundTrip('<div></div><span></span>');
  assert.equal(serialized, '<div></div><span></span>');
  assert.equal(reserialized, serialized);
});

test('documented AIR tolerance: void element with children keeps them visible', () => {
  // M599 contract (m599-gap-fixes.test.mjs): children assigned to a void
  // element are serialized instead of dropped. Childless voids above
  // remain end-tag-free; this pins the with-children branch.
  const doc = createVirtualDocument();
  const br = doc.createElement('br');
  br.appendChild(doc.createTextNode('x'));
  assert.equal(br.innerHTML, 'x');
  assert.equal(br.outerHTML, '<br>x</br>');
  const img = doc.createElement('img');
  img.innerHTML = '<b>y</b>';
  assert.equal(img.outerHTML, '<img><b>y</b></img>');
});

test('SVG elements always emit end tags, even for HTML-void tag names', () => {
  const { serialized, reparsed, reserialized } = roundTrip(
    '<svg><rect x="1" y="2" width="3" height="4"></rect><circle r="5"></circle><link></link><img></img></svg>',
  );
  assert.equal(
    serialized,
    '<svg><rect x="1" y="2" width="3" height="4"></rect><circle r="5"></circle><link></link><img></img></svg>',
  );
  assert.equal(reserialized, serialized);
  assert.equal(reparsed.firstChild.querySelector('rect').getAttribute('width'), '3');
  // Self-closing SVG input normalizes to an explicit end tag (and back).
  const doc = createVirtualDocument();
  const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const rect = doc.createElementNS('http://www.w3.org/2000/svg', 'rect');
  rect.setAttribute('width', '3');
  svg.appendChild(rect);
  assert.equal(svg.outerHTML, '<svg><rect width="3"></rect></svg>');
  assert.equal(rect.outerHTML, '<rect width="3"></rect>');
});

test('SVG case preservation: viewBox/preserveAspectRatio/linearGradient', () => {
  const html = '<svg viewBox="0 0 10 10" preserveAspectRatio="none">'
    + '<linearGradient id="g" gradientUnits="userSpaceOnUse">'
    + '<stop offset="0"></stop></linearGradient>'
    + '<radialGradient id="r"></radialGradient><clipPath id="c"></clipPath></svg>';
  const { serialized, reparsed, reserialized } = roundTrip(html);
  assert.equal(serialized, html);
  assert.equal(reserialized, html);
  const svg = reparsed.firstChild;
  assert.equal(svg.getAttribute('viewBox'), '0 0 10 10');
  assert.equal(svg.getAttribute('preserveAspectRatio'), 'none');
  // Case-sensitive lookup must not silently collide with a lowercase name.
  assert.equal(svg.getAttributeNames().includes('viewBox'), true);
  const grad = svg.querySelector('linearGradient');
  assert.ok(grad, 'linearGradient reachable by canonical name');
  assert.equal(grad.tagName, 'linearGradient');
  assert.equal(grad.getAttribute('gradientUnits'), 'userSpaceOnUse');
  assert.equal(svg.querySelector('radialGradient').tagName, 'radialGradient');
  assert.equal(svg.querySelector('clipPath').tagName, 'clipPath');
});

test('SVG case preservation for programmatically created nodes', () => {
  const doc = createVirtualDocument();
  const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 1 1');
  svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
  assert.equal(svg.outerHTML, '<svg viewBox="0 0 1 1" preserveAspectRatio="xMidYMid meet"></svg>');
  // Lowercase creation input canonicalizes through the SVG whitelist.
  const grad = doc.createElementNS('http://www.w3.org/2000/svg', 'lineargradient');
  assert.equal(grad.outerHTML, '<linearGradient></linearGradient>');
  svg.appendChild(grad);
  assert.equal(
    svg.outerHTML,
    '<svg viewBox="0 0 1 1" preserveAspectRatio="xMidYMid meet"><linearGradient></linearGradient></svg>',
  );
  // Mixed-case creation input is preserved verbatim.
  const grad2 = doc.createElementNS('http://www.w3.org/2000/svg', 'linearGradient');
  assert.equal(grad2.outerHTML, '<linearGradient></linearGradient>');
});

test('serializer re-canonicalizes case for plain/fake SVG nodes', () => {
  // Nodes that expose _attrs/tagName without the VElement canonicalization
  // path must still serialize with canonical SVG case (and lowercase HTML).
  const fakeSvg = {
    nodeType: 1, _svgNamespace: true,
    _tagCanonical: 'lineargradient', _tagLower: 'lineargradient',
    childNodes: [{ nodeType: 3, data: 'x & y', parentNode: null }],
    _attrs: new Map([['VIEWBOX', '0 0 1 1'], ['preserveaspectratio', 'none']]),
  };
  fakeSvg.childNodes[0].parentNode = fakeSvg;
  assert.equal(
    serializeNode(fakeSvg),
    '<linearGradient viewBox="0 0 1 1" preserveAspectRatio="none">x &amp; y</linearGradient>',
  );
  const fakeHtml = {
    nodeType: 1, tagName: 'DIV',
    childNodes: [], _attrs: new Map([['TITLE', 'x'], ['Data-Foo', 'y']]),
  };
  assert.equal(serializeNode(fakeHtml), '<div title="x" data-foo="y"></div>');
});

test('foreignObject subtree returns to HTML void/raw rules', () => {
  const html = '<svg><foreignObject><div><img src="x.png"><script>a<b</script></div></foreignObject></svg>';
  const { serialized, reserialized } = roundTrip(html);
  assert.equal(serialized, html);
  assert.equal(reserialized, html);
});

test('clone of parsed SVG keeps canonical case and round-trips', () => {
  const frag = parseHtmlFragment('<svg viewBox="0 0 1 1"><linearGradient id="g"></linearGradient></svg>');
  const clone = frag.firstChild.cloneNode(true);
  assert.equal(clone.outerHTML, '<svg viewBox="0 0 1 1"><linearGradient id="g"></linearGradient></svg>');
  const { reserialized } = roundTrip(clone.outerHTML);
  assert.equal(reserialized, clone.outerHTML);
});

test('mixed snippet round trip: special text, quotes, voids and SVG together', () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  host.innerHTML = '<span title="a &quot;b&quot; &amp; c">1 &lt; 2 &amp; 3</span>'
    + '<img src="x.png"><br>'
    + '<svg viewBox="0 0 4 4"><rect width="4" height="4"></rect></svg>';
  const once = host.innerHTML;
  assert.equal(
    once,
    '<span title="a &quot;b&quot; &amp; c">1 &lt; 2 &amp; 3</span>'
    + '<img src="x.png"><br>'
    + '<svg viewBox="0 0 4 4"><rect width="4" height="4"></rect></svg>',
  );
  const { reparsed, reserialized } = roundTrip(once);
  assert.equal(reserialized, once);
  assert.equal(reparsed.querySelector('span').textContent, '1 < 2 & 3');
  assert.equal(reparsed.querySelector('span').getAttribute('title'), 'a "b" & c');
  assert.equal(reparsed.querySelector('svg').getAttribute('viewBox'), '0 0 4 4');
});
