/**
 * M1030 serialize spec: text/attribute escaping, raw-text handling, and
 * serialize -> parse round trips (parser imported read-only).
 * Pure Node; no Chrome.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { parseHtmlFragment } from '../../src/air-vnode/html-parser.mjs';
import { serializeNode, serializeInner, escapeText, escapeAttr } from '../../src/air-vnode/serialize.mjs';

function roundTrip(html) {
  const frag = parseHtmlFragment(html);
  const serialized = [...frag.childNodes].map((c) => serializeNode(c)).join('');
  const reparsed = parseHtmlFragment(serialized);
  const reserialized = [...reparsed.childNodes].map((c) => serializeNode(c)).join('');
  return { frag, serialized, reparsed, reserialized };
}

test('text escaping: & < > escape once, literal entity text stays text', () => {
  assert.equal(escapeText('A & B < C > D'), 'A &amp; B &lt; C &gt; D');
  assert.equal(escapeText('1 < 2 & 3'), '1 &lt; 2 &amp; 3');
  // A text node value IS the unescaped string: the literal characters
  // `&amp;` must escape their `&` once (to `&amp;amp;` in markup) so the
  // markup parses back to the literal `&amp;`, not to `&`.
  assert.equal(escapeText('&amp;'), '&amp;amp;');
  assert.equal(escapeText('&lt;already&gt;'), '&amp;lt;already&amp;gt;');
  const doc = createVirtualDocument();
  const div = doc.createElement('div');
  div.textContent = 'A & B < C > D';
  assert.equal(div.outerHTML, '<div>A &amp; B &lt; C &gt; D</div>');
  assert.equal(div.innerHTML, 'A &amp; B &lt; C &gt; D');
  div.textContent = '&amp; <b>';
  assert.equal(div.outerHTML, '<div>&amp;amp; &lt;b&gt;</div>');
  // Non-vacuous round trip: reparsing yields the same text, no stray tag.
  const { reparsed } = roundTrip(div.outerHTML);
  assert.equal(reparsed.firstChild.textContent, '&amp; <b>');
  assert.equal(reparsed.firstChild.childNodes.length, 1);
  assert.equal(reparsed.firstChild.firstChild.nodeType, 3);
});

test('text round trip: parsed entities re-serialize byte-identically', () => {
  const { serialized, reparsed, reserialized } = roundTrip('A &amp; B &lt; C &gt; D &amp;amp;');
  assert.equal(serialized, 'A &amp; B &lt; C &gt; D &amp;amp;');
  assert.equal(reserialized, serialized);
  // Structure/text after one decode pass: `&amp;amp;` is the literal text.
  assert.equal(reparsed.textContent, 'A & B < C > D &amp;');
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<p>1 &lt; 2 &amp;&amp; 3 &gt; 2</p>';
  assert.equal(doc.querySelector('p').textContent, '1 < 2 && 3 > 2');
  assert.equal(doc.body.innerHTML, '<p>1 &lt; 2 &amp;&amp; 3 &gt; 2</p>');
});

test('NBSP serializes as &nbsp; in text and attributes (existing convention)', () => {
  assert.equal(escapeText('a\u00a0b'), 'a&nbsp;b');
  assert.equal(escapeAttr('a\u00a0b'), 'a&nbsp;b');
  const { serialized, reparsed } = roundTrip('<span title="x&nbsp;y">a&nbsp;b</span>');
  assert.equal(serialized, '<span title="x&nbsp;y">a&nbsp;b</span>');
  assert.equal(reparsed.firstChild.getAttribute('title'), 'x\u00a0y');
  assert.equal(reparsed.firstChild.textContent, 'a\u00a0b');
});

test('attribute escaping: & and double quote escape, < > stay literal', () => {
  assert.equal(escapeAttr('a "b" & c'), 'a &quot;b&quot; &amp; c');
  assert.equal(escapeAttr('a<b>c'), 'a<b>c');
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.setAttribute('title', 'a "b" & c');
  assert.equal(el.outerHTML, '<div title="a &quot;b&quot; &amp; c"></div>');
  el.setAttribute('title', "it's <fine> & \"quoted\"");
  assert.equal(el.getAttribute('title'), "it's <fine> & \"quoted\"");
  const { reparsed } = roundTrip(el.outerHTML);
  assert.equal(reparsed.firstChild.getAttribute('title'), "it's <fine> & \"quoted\"");
  // Literal entity-looking attribute text round-trips as literal text.
  el.setAttribute('title', '&quot; &amp;');
  assert.equal(el.outerHTML, '<div title="&amp;quot; &amp;amp;"></div>');
  assert.equal(roundTrip(el.outerHTML).reparsed.firstChild.getAttribute('title'), '&quot; &amp;');
});

test('raw text: HTML script/style content is not entity-escaped', () => {
  const doc = createVirtualDocument();
  const script = doc.createElement('script');
  script.textContent = 'if (a < b && c > d) { x = "&amp;"; }';
  assert.equal(script.outerHTML, '<script>if (a < b && c > d) { x = "&amp;"; }</script>');
  assert.equal(script.innerHTML, 'if (a < b && c > d) { x = "&amp;"; }');
  assert.equal(serializeInner(script), script.innerHTML);
  // Context-dependent fragment serialization agrees with outerHTML.
  assert.equal(serializeNode(script.firstChild), script.innerHTML);
  const style = doc.createElement('style');
  style.textContent = 'a > b { content: "&<"; }';
  assert.equal(style.outerHTML, '<style>a > b { content: "&<"; }</style>');
  assert.equal(style.innerHTML, 'a > b { content: "&<"; }');
  // Parsed raw text round-trips byte-identically.
  const { serialized, reparsed, reserialized } = roundTrip(
    '<script>if(a<b && c>"d"){}</script><style>a>b{content:"&"}</style>',
  );
  assert.equal(serialized, '<script>if(a<b && c>"d"){}</script><style>a>b{content:"&"}</style>');
  assert.equal(reserialized, serialized);
  assert.equal(reparsed.firstChild.textContent, 'if(a<b && c>"d"){}');
  // A detached text node has no raw-text parent and still escapes.
  assert.equal(serializeNode(doc.createTextNode('a<b & c')), 'a&lt;b &amp; c');
});

test('raw text boundary: element children of script escape as elements', () => {
  const doc = createVirtualDocument();
  const script = doc.createElement('script');
  const b = doc.createElement('b');
  b.textContent = 'x & y';
  script.appendChild(b);
  assert.equal(script.outerHTML, '<script><b>x &amp; y</b></script>');
  assert.equal(script.innerHTML, '<b>x &amp; y</b>');
});

test('RCDATA: textarea/title text escapes and round-trips (incl. breakout text)', () => {
  const doc = createVirtualDocument();
  const ta = doc.createElement('textarea');
  ta.textContent = 'a < b & c';
  assert.equal(ta.outerHTML, '<textarea>a &lt; b &amp; c</textarea>');
  assert.equal(ta.innerHTML, 'a &lt; b &amp; c');
  // Text that looks like markup must not break out on reparse.
  ta.textContent = '</textarea><b>x</b>';
  assert.equal(ta.outerHTML, '<textarea>&lt;/textarea&gt;&lt;b&gt;x&lt;/b&gt;</textarea>');
  const { reparsed, reserialized } = roundTrip(ta.outerHTML);
  assert.equal(reparsed.firstChild.textContent, '</textarea><b>x</b>');
  assert.equal(reparsed.firstChild.childNodes.length, 1);
  assert.equal(reserialized, '<textarea>&lt;/textarea&gt;&lt;b&gt;x&lt;/b&gt;</textarea>');
  const title = doc.createElement('title');
  title.textContent = 'a < b & c';
  assert.equal(title.outerHTML, '<title>a &lt; b &amp; c</title>');
});

test('SVG script/style/title are ordinary elements (text escaped)', () => {
  const { serialized, reparsed } = roundTrip(
    '<svg><script>a &lt; b</script><style>x &gt; y</style><title>t &amp; u</title></svg>',
  );
  assert.equal(serialized, '<svg><script>a &lt; b</script><style>x &gt; y</style><title>t &amp; u</title></svg>');
  assert.equal(reparsed.firstChild.querySelector('script').textContent, 'a < b');
  const doc = createVirtualDocument();
  const script = doc.createElementNS('http://www.w3.org/2000/svg', 'script');
  script.textContent = 'a<b & c';
  assert.equal(script.outerHTML, '<script>a&lt;b &amp; c</script>');
  assert.equal(script.innerHTML, 'a&lt;b &amp; c');
});

test('comment and CDATA serialization stays literal outside raw text', () => {
  const { serialized } = roundTrip('<svg><![CDATA[if(a<b)c()]]></svg>');
  assert.equal(serialized, '<svg><![CDATA[if(a<b)c()]]></svg>');
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<!-- a & b -->';
  assert.equal(doc.body.innerHTML, '<!-- a & b -->');
  // createComment data is verbatim (no spaces invented): `a & b`.
  assert.equal(serializeNode(doc.createComment('a & b')), '<!--a & b-->');
});
