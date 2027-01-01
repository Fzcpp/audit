/**
 * M1300: rawtext/RCDATA content preservation, void elements, boolean
 * attributes, entity decoding, and SVG foreign-content name casing.
 * Pure Node tests over the air-vnode virtual DOM (no browser).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { parseHtmlFragment } from '../../src/air-vnode/html-parser.mjs';

function childNames(frag) {
  return [...frag.childNodes].map((n) => (n.nodeType === 3 ? `#text(${n.data})` : n.nodeName));
}

test('M1300 rawtext: <style> keeps literal <b> and following <div> is a sibling', () => {
  const css = '.a::before{content:"<b>"} .b{color:red}';
  const frag = parseHtmlFragment(`<style>${css}</style><div>after</div>`);
  const style = frag.firstChild;
  assert.equal(style.nodeName, 'STYLE');
  assert.equal(style.textContent, css);
  assert.equal(style.childNodes.length, 1);
  assert.equal(style.firstChild.nodeType, 3);
  assert.equal(frag.querySelector('style b'), null);
  assert.deepEqual(childNames(frag), ['STYLE', 'DIV']);
  const div = frag.childNodes[1];
  assert.equal(div.tagName, 'DIV');
  assert.equal(div.textContent, 'after');
  assert.equal(div.parentNode, frag);
  // `>` selectors and a `</style`-lookalike prefix inside CSS must not end rawtext.
  const tricky = parseHtmlFragment('<style>.a>.b{content:"</stylex>"}</style><p>tail</p>');
  assert.equal(tricky.querySelector('style').textContent, '.a>.b{content:"</stylex>"}');
  assert.deepEqual(childNames(tricky), ['STYLE', 'P']);
  assert.equal(tricky.querySelector('p').textContent, 'tail');
});

test('M1300 rawtext: <script> keeps <div> string literal and following sibling', () => {
  const js = 'const t="<div>not markup</div>"; if(a<b&&c>d){}; var amp="&amp;";';
  const frag = parseHtmlFragment(`<script>${js}</script><span>next</span>`);
  const script = frag.querySelector('script');
  assert.equal(script.textContent, js);
  assert.equal(script.childNodes.length, 1);
  assert.equal(script.firstChild.nodeType, 3);
  assert.equal(frag.querySelector('script div'), null);
  assert.deepEqual(childNames(frag), ['SCRIPT', 'SPAN']);
  assert.equal(frag.childNodes[1].textContent, 'next');
});

test('M1300 void: <img> has zero children and <span> is its sibling', () => {
  const frag = parseHtmlFragment('<img src="a.png"><span>next</span>');
  assert.deepEqual(childNames(frag), ['IMG', 'SPAN']);
  const img = frag.childNodes[0];
  assert.equal(img.childNodes.length, 0);
  assert.equal(img.firstChild, null);
  assert.equal(img.getAttribute('src'), 'a.png');
  const span = frag.childNodes[1];
  assert.equal(span.parentNode, frag);
  assert.equal(span.textContent, 'next');
  assert.equal(frag.querySelector('img > span'), null);
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  host.innerHTML = '<br><input type="text" disabled><p>after</p>';
  assert.deepEqual([...host.childNodes].map((n) => n.nodeName), ['BR', 'INPUT', 'P']);
  assert.equal(host.querySelector('p').textContent, 'after');
});

test('M1300 boolean attrs + entities: hidden/disabled present with "" and text is hi\\u00a0&中', () => {
  const frag = parseHtmlFragment('<div hidden class=a disabled>hi&nbsp;&amp;&#x4E2D;</div>');
  const div = frag.firstChild;
  assert.equal(div.tagName, 'DIV');
  assert.equal(div.hasAttribute('hidden'), true);
  assert.equal(div.getAttribute('hidden'), '');
  assert.equal(div.hidden, true);
  assert.equal(div.hasAttribute('disabled'), true);
  assert.equal(div.getAttribute('disabled'), '');
  assert.equal(div.disabled, true);
  assert.equal(div.getAttribute('class'), 'a');
  assert.equal(div.textContent, 'hi\u00a0&\u4e2d');
  assert.deepEqual(
    [...div.textContent].map((c) => c.codePointAt(0)),
    [0x68, 0x69, 0xa0, 0x26, 0x4e2d],
  );
  assert.equal(frag.querySelector('div > b'), null);
});

test('M1300 svg: viewBox attribute case preserved and linearGradient tag canonicalized', () => {
  const frag = parseHtmlFragment('<svg viewBox="0 0 24 24"><linearGradient id="g"/></svg>');
  const svg = frag.firstChild;
  assert.equal(svg.tagName, 'svg');
  assert.equal(svg.namespaceURI, 'http://www.w3.org/2000/svg');
  assert.equal(svg.getAttribute('viewBox'), '0 0 24 24');
  assert.equal(svg.hasAttribute('viewBox'), true);
  assert.deepEqual([...svg.attributes.keys()], ['viewBox']);
  const grad = svg.firstChild;
  assert.equal(grad.tagName, 'linearGradient');
  assert.equal(grad.localName, 'linearGradient');
  assert.equal(grad.namespaceURI, 'http://www.w3.org/2000/svg');
  assert.equal(grad.getAttribute('id'), 'g');
  assert.equal(grad.childNodes.length, 0);
  assert.deepEqual(childNames(frag), ['svg']);
  // preserveAspectRatio / clipPath casing inside SVG; HTML outside stays lowercase.
  const more = parseHtmlFragment(
    '<svg preserveAspectRatio="xMidYMid meet"><clipPath id="c"><path d="M0 0"/></clipPath></svg>'
    + '<div viewBox="x">t</div>',
  );
  const svg2 = more.firstChild;
  assert.deepEqual([...svg2.attributes.keys()], ['preserveAspectRatio']);
  assert.equal(svg2.firstChild.tagName, 'clipPath');
  const htmlDiv = more.childNodes[1];
  assert.equal(htmlDiv.tagName, 'DIV');
  assert.deepEqual([...htmlDiv.attributes.keys()], ['viewbox']);
});

test('M1300 rawtext: length-changing Unicode case fold does not shift close-tag index', () => {
  // U+0130 lowercases to two UTF-16 units ("i\u0307"). Searching a whole-string
  // toLowerCase() copy yields indices that drift from the source string once
  // such a character precedes `</style>` / `</script>`, slicing rawtext wrong
  // and corrupting the sibling that follows.
  const css = '/* \u0130 */ .a{color:red}';
  const styleFrag = parseHtmlFragment(`<style>${css}</style><div>x</div>`);
  assert.equal(styleFrag.querySelector('style').textContent, css);
  assert.deepEqual(childNames(styleFrag), ['STYLE', 'DIV']);
  assert.equal(styleFrag.childNodes[1].textContent, 'x');

  const js = '// \u0130\nvar a="<div>";';
  const scriptFrag = parseHtmlFragment(`<script>${js}</script><span>ok</span>`);
  assert.equal(scriptFrag.querySelector('script').textContent, js);
  assert.deepEqual(childNames(scriptFrag), ['SCRIPT', 'SPAN']);
  assert.equal(scriptFrag.childNodes[1].textContent, 'ok');

  // RCDATA shares the same end-tag scanner.
  const titleFrag = parseHtmlFragment('<title>\u0130 &amp;</title><b>b</b>');
  assert.equal(titleFrag.querySelector('title').textContent, '\u0130 &');
  assert.deepEqual(childNames(titleFrag), ['TITLE', 'B']);
});
