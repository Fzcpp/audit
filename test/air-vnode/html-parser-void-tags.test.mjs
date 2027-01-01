/**
 * M1027: innerHTML fragment parsing — void elements never swallow siblings,
 * SVG foreign self-closing closes, named/numeric entities decode exactly
 * once, script/style raw text stays verbatim.
 *
 * Self-closing contract (see TowerExec clarify-request sent for M1027):
 * the pre-existing suite LOCKS tolerant HTML self-closing
 * (style-and-html `parser handles void tags...` + m583 G2 deferred), while
 * the M1027 context notes HTML5 ignores `/` on HTML non-void tags. These
 * tests pin the locked tolerant behavior + the spec-required SVG closure,
 * so whichever way Tower rules, the SVG/void/entity/rawtext invariants
 * below hold. See the companion suite html-parser-void-foreign.test.mjs
 * for the HTML-namespace `/>` cases themselves.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { parseHtmlFragment } from '../../src/air-vnode/html-parser.mjs';
import { decodeEntities } from '../../src/air-vnode/serialize.mjs';

function childNames(frag) {
  return [...frag.childNodes].map((n) => (n.nodeType === 3 ? `#text(${n.data})` : n.nodeName));
}

test('M1027 void: <img> never swallows following <span> (sibling, not child)', () => {
  const frag = parseHtmlFragment('<img src="a.png"><span>x</span>');
  assert.deepEqual(childNames(frag), ['IMG', 'SPAN']);
  const img = frag.childNodes[0];
  assert.equal(img.childNodes.length, 0);
  assert.equal(img.getAttribute('src'), 'a.png');
  assert.equal(frag.childNodes[1].textContent, 'x');
  assert.equal(frag.querySelector('img > span'), null);
});

test('M1027 void: <br> sequences split text into siblings (both spellings)', () => {
  const frag = parseHtmlFragment('a<br>b<br/>c<br />d');
  assert.deepEqual(childNames(frag), ['#text(a)', 'BR', '#text(b)', 'BR', '#text(c)', 'BR', '#text(d)']);
  for (const br of frag.querySelectorAll('br')) assert.equal(br.childNodes.length, 0);
});

test('M1027 void: full HTML void set stays off the open-element stack', () => {
  const frag = parseHtmlFragment(
    '<div><area><base><br><col><embed><hr><img><input><link><meta><param><source><track><wbr><p>after</p></div>',
  );
  const div = frag.firstChild;
  assert.deepEqual(
    [...div.childNodes].map((n) => n.nodeName),
    ['AREA', 'BASE', 'BR', 'COL', 'EMBED', 'HR', 'IMG', 'INPUT', 'LINK', 'META', 'PARAM', 'SOURCE', 'TRACK', 'WBR', 'P'],
  );
  assert.equal(div.lastChild.textContent, 'after');
  for (const n of div.childNodes.slice(0, -1)) assert.equal(n.childNodes.length, 0, n.nodeName);
});

test('M1027 void: uppercase spellings are void too; unquoted trailing slash tolerated', () => {
  const frag = parseHtmlFragment('<BR><IMG SRC=a.png/><Input TYPE="text"><SPAN>x</SPAN>');
  assert.deepEqual(childNames(frag), ['BR', 'IMG', 'INPUT', 'SPAN']);
  assert.equal(frag.childNodes[1].getAttribute('src'), 'a.png');
  assert.ok(frag.childNodes[2].getAttribute('type'));
  assert.equal(frag.childNodes[3].textContent, 'x');
});

test('M1027 void: <input>/<hr> inside a modal template do not nest the next block', () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  host.innerHTML = '<img src="m.png"><div class="modal">hi<br>bye</div><hr><input type="text" value="v1">';
  assert.deepEqual([...host.childNodes].map((n) => n.nodeName), ['IMG', 'DIV', 'HR', 'INPUT']);
  assert.equal(host.querySelector('img > div'), null);
  assert.equal(host.querySelector('hr > input'), null);
  assert.equal(host.querySelector('.modal').textContent, 'hibye');
});

test('M1027 void: </br> acts as <br>; other void end tags are dropped', () => {
  const frag = parseHtmlFragment('a</br>b</img>c</input>d');
  assert.deepEqual(childNames(frag), ['#text(a)', 'BR', '#text(b)', '#text(c)', '#text(d)']);
  assert.equal(frag.textContent, 'abcd');
});

test('M1027 svg: <path/> and <circle/> close inside <svg>; following nodes are siblings', () => {
  const frag = parseHtmlFragment('<svg width="10"><path d="M0 0"/><circle r="1"/><rect x="1"></rect></svg><b>out</b>');
  const svg = frag.childNodes[0];
  assert.equal(svg.tagName, 'svg');
  assert.equal(svg.namespaceURI, 'http://www.w3.org/2000/svg');
  assert.deepEqual([...svg.childNodes].map((n) => n.tagName), ['path', 'circle', 'rect']);
  for (const p of svg.childNodes) assert.equal(p.childNodes.length, 0, p.tagName);
  assert.equal(svg.querySelector('path > circle'), null);
  assert.equal(frag.childNodes[1].tagName, 'B');
  assert.equal(frag.childNodes[1].textContent, 'out');
});

test('M1027 svg: self-closing inside nested <g>/<defs> and on the <svg> root itself', () => {
  const frag = parseHtmlFragment('<svg><g><path d="M1 1"/></g><defs><clipPath><path d="M0 0"/></clipPath></defs></svg>tail');
  const svg = frag.firstChild;
  assert.equal(svg.querySelector('g > path').tagName, 'path');
  assert.equal(svg.querySelector('clipPath > path').childNodes.length, 0);
  assert.deepEqual(childNames(frag), ['svg', '#text(tail)']);
  const root = parseHtmlFragment('<svg viewBox="0 0 1 1"/><span>x</span>');
  assert.deepEqual(childNames(root), ['svg', 'SPAN']);
  assert.equal(root.firstChild.childNodes.length, 0);
});

test('M1027 svg: innerHTML on an SVG element parses foreign content (path/rect siblings)', () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  host.innerHTML = '<svg id="s"><circle/></svg>';
  const svg = host.querySelector('#s');
  svg.innerHTML = '<path d="M0"/><rect/>';
  assert.deepEqual([...svg.childNodes].map((n) => n.tagName), ['path', 'rect']);
  assert.equal(svg.querySelector('path > rect'), null);
  assert.equal(svg.firstChild.namespaceURI, 'http://www.w3.org/2000/svg');
});

test('M1027 svg: void-named tags inside <svg> are foreign elements, not HTML voids', () => {
  // In SVG namespace <br> is an unknown foreign element: without /> it
  // stays open and swallows following content until </svg> pops it.
  const closed = parseHtmlFragment('<svg><br/><circle/></svg>');
  assert.deepEqual([...closed.firstChild.childNodes].map((n) => n.tagName), ['br', 'circle']);
  const open = parseHtmlFragment('<svg><br><circle/></svg><b>x</b>');
  const svgEl = open.firstChild;
  assert.equal(svgEl.firstChild.tagName, 'br');
  assert.equal(svgEl.firstChild.firstChild.tagName, 'circle');
  assert.equal(open.childNodes[1].tagName, 'B');
});

test('M1027 entities: astral hex/decimal decode via code point (surrogate pair)', () => {
  assert.equal(decodeEntities('&#x1F512;'), '\u{1F512}');
  assert.equal(decodeEntities('&#128274;'), '\u{1F512}');
  assert.equal(decodeEntities('&#x1f512;').length, 2);
  const frag = parseHtmlFragment('<span title="&#x1F512;">&#x1F512;</span>');
  const span = frag.firstChild;
  assert.equal(span.getAttribute('title'), '\u{1F512}');
  assert.equal(span.textContent, '\u{1F512}');
});

test('M1027 entities: separators &times; &#215; &#xD7; and &nbsp; in card templates', () => {
  const frag = parseHtmlFragment('<span>&times;</span><span>&#215;</span><span>&#xD7;</span><span>a&nbsp;b</span>');
  assert.deepEqual(
    [...frag.childNodes].map((n) => n.textContent),
    ['\u00d7', '\u00d7', '\u00d7', 'a\u00a0b'],
  );
  assert.equal(decodeEntities('&nbsp;'), '\u00a0');
  // Legacy no-semicolon form decodes in text, stays literal in attrs before alnum/=.
  assert.equal(decodeEntities('&nbsp x&nbsp'), '\u00a0 x\u00a0');
  assert.equal(decodeEntities('&copy2024'), '\u00a92024');
  assert.equal(decodeEntities('&copy=2024'), '\u00a9=2024');
  assert.equal(decodeEntities('&copy2024', { inAttribute: true }), '&copy2024');
  assert.equal(decodeEntities('&copy 2024', { inAttribute: true }), '\u00a9 2024');
});

test('M1027 entities: single-pass decoding — &amp;lt; is text, never a tag', () => {
  assert.equal(decodeEntities('&amp;lt;'), '&lt;');
  assert.equal(decodeEntities('&amp;amp;'), '&amp;');
  assert.equal(decodeEntities('&lt;'), '<');
  const frag = parseHtmlFragment('&amp;lt;span&amp;gt;x');
  assert.equal(frag.childNodes.length, 1);
  assert.equal(frag.firstChild.nodeType, 3);
  assert.equal(frag.textContent, '&lt;span&gt;x');
  assert.equal(frag.querySelector('span'), null);
  const tags = parseHtmlFragment('&lt;b&gt;bold&lt;/b&gt;');
  assert.equal(tags.querySelector('b'), null);
  assert.equal(tags.textContent, '<b>bold</b>');
});

test('M1027 entities: numeric edge mapping and no-semicolon numerics', () => {
  assert.equal(decodeEntities('&#0;'), '\uFFFD');
  assert.equal(decodeEntities('&#xD800;'), '\uFFFD');
  assert.equal(decodeEntities('&#x110000;'), '\uFFFD');
  assert.equal(decodeEntities('&#65;&#x41'), 'AA');
  assert.equal(decodeEntities('&#65x'), 'Ax');
  assert.equal(decodeEntities('&unknown; &frac13;'), '&unknown; &frac13;');
  assert.equal(decodeEntities('&Tab;&NewLine;&colon;'), '\t\n:');
});

test('M1027 rawtext: script keeps <, >, tags and entities verbatim until </script>', () => {
  const js = 'var s="<div>hi</div>"; if(a<b)c("&amp;");';
  const frag = parseHtmlFragment(`<script>${js}</script><span>after</span>`);
  const script = frag.querySelector('script');
  assert.equal(script.textContent, js);
  assert.equal(script.childNodes.length, 1);
  assert.equal(script.firstChild.nodeType, 3);
  assert.equal(frag.querySelector('script div'), null);
  assert.equal(frag.childNodes[1].tagName, 'SPAN');
  assert.equal(frag.childNodes[1].textContent, 'after');
  // A prefix lookalike inside a string must not truncate the script.
  const tricky = parseHtmlFragment('<script>var s="</scriptx>";</script><b>after</b>');
  assert.equal(tricky.querySelector('script').textContent, 'var s="</scriptx>";');
  assert.equal(tricky.querySelector('b').textContent, 'after');
});

test('M1027 rawtext: style keeps > selectors and < in strings verbatim', () => {
  const css = '.a>.b{content:"<x>";}';
  const frag = parseHtmlFragment(`<style>${css}</style><b>y</b>`);
  assert.equal(frag.querySelector('style').textContent, css);
  assert.equal(frag.childNodes[1].tagName, 'B');
  const upper = parseHtmlFragment('<STYLE>.x{}</STYLE><b>z</b>');
  assert.equal(upper.querySelector('style').textContent, '.x{}');
  assert.equal(upper.childNodes[1].tagName, 'B');
});

test('M1027 rcdata: textarea/title decode entities but never parse tags', () => {
  const frag = parseHtmlFragment('<textarea><b>not bold</b>&amp;</textarea><span>s</span>');
  const ta = frag.querySelector('textarea');
  assert.equal(ta.textContent, '<b>not bold</b>&');
  assert.equal(ta.querySelector('b'), null);
  assert.equal(frag.childNodes[1].tagName, 'SPAN');
  const title = parseHtmlFragment('<title>a<b>c</title>');
  assert.equal(title.firstChild.textContent, 'a<b>c');
});

test('M1027 unclosed: optional end tags implied-close (p/li/option/table cells)', () => {
  const doc = createVirtualDocument();
  const body = doc.body;
  body.innerHTML = '<p>one<p>two';
  assert.equal(body.innerHTML, '<p>one</p><p>two</p>');
  body.innerHTML = '<ul><li>a<li>b</ul>';
  assert.equal(body.innerHTML, '<ul><li>a</li><li>b</li></ul>');
  body.innerHTML = '<select><option>a<option>b</select>';
  assert.equal(body.innerHTML, '<select><option>a</option><option>b</option></select>');
  body.innerHTML = '<table><tr><td>1<td>2<tr><td>3</table>';
  assert.equal(body.innerHTML, '<table><tr><td>1</td><td>2</td></tr><tr><td>3</td></tr></table>');
  body.innerHTML = '<div><span>open';
  assert.equal(body.innerHTML, '<div><span>open</span></div>');
});

test('M1027 comments/doctype: no text nodes, abrupt closes do not swallow markup', () => {
  const frag = parseHtmlFragment('<!DOCTYPE html><!-- hi --><p>x</p><!--tail-->');
  assert.deepEqual(
    [...frag.childNodes].map((n) => (n.nodeType === 8 ? 'comment' : n.nodeName)),
    ['comment', 'P', 'comment'],
  );
  assert.equal(frag.textContent, 'x');
  for (const src of ['<!--><p>x</p>', '<!---><p>x</p>', '<!-- x --!><p>x</p>']) {
    const f = parseHtmlFragment(src);
    assert.equal(f.firstChild.nodeType, 8, src);
    assert.equal(f.querySelector('p').textContent, 'x', src);
  }
});
