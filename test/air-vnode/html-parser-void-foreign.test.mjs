/**
 * M1027 (foreign companion): HTML-namespace `/>` handling, implied closes
 * for headings/button/a/form, stray `</p>`, leading-LF drop, CDATA contexts.
 *
 * Contract note: the pre-existing suite locks TOLERANT HTML self-closing
 * (style-and-html.test.mjs `parser handles void tags...` expects
 * `<custom/>tail` closed + tail sibling; m583-gap-fixes documents the G2
 * deferral). HTML5 spec text instead ignores `/` on HTML non-void tags.
 * Tower was asked (clarify-request M1027) to pin A=tolerant (locked,
 * adopted here) vs B=spec; SVG `/>` closure is required under both and is
 * pinned in html-parser-void-tags.test.mjs. If Tower rules B, flip the
 * `html-selfclose` expectations below (`<div/>` stays open, swallows tail).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { parseHtmlFragment } from '../../src/air-vnode/html-parser.mjs';

function childNames(frag) {
  return [...frag.childNodes].map((n) => (n.nodeType === 3 ? `#text(${n.data})` : n.nodeName));
}

test('M1027 html-selfclose (locked tolerant): <div class=x/> closes; tail is a sibling', () => {
  const frag = parseHtmlFragment('<div class="x"/>tail<span>s</span>');
  assert.deepEqual(childNames(frag), ['DIV', '#text(tail)', 'SPAN']);
  assert.equal(frag.firstChild.getAttribute('class'), 'x');
  assert.equal(frag.firstChild.childNodes.length, 0);
  const span = parseHtmlFragment('<span id="a"/>text');
  assert.deepEqual(childNames(span), ['SPAN', '#text(text)']);
});

test('M1027 html-selfclose (locked tolerant): self-closing rawtext tags stay empty', () => {
  // <script/> with the slash honored (locked contract) yields an empty
  // script; the following text/end-tag fall outside it (stray </script>
  // is ignored as an unmatched end tag).
  const frag = parseHtmlFragment('<script src="g.js"/>after</script><b>x</b>');
  const script = frag.querySelector('script');
  assert.equal(script.getAttribute('src'), 'g.js');
  assert.equal(script.textContent, '');
  assert.deepEqual(childNames(frag), ['SCRIPT', '#text(after)', 'B']);
});

test('M1027 foreignObject: HTML subtree inside SVG honors HTML rules, SVG siblings stay foreign', () => {
  const frag = parseHtmlFragment('<svg><foreignObject><p>one<p>two</foreignObject><circle/></svg>');
  const svg = frag.firstChild;
  const fo = svg.firstChild;
  assert.equal(fo.tagName, 'foreignObject');
  assert.deepEqual([...fo.childNodes].map((n) => n.tagName), ['P', 'P']);
  assert.deepEqual([...fo.childNodes].map((n) => n.textContent), ['one', 'two']);
  const after = svg.childNodes[1];
  assert.equal(after.tagName, 'circle');
  assert.equal(after.namespaceURI, 'http://www.w3.org/2000/svg');
  // innerHTML on foreignObject parses as HTML again.
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  host.innerHTML = '<svg><foreignObject id="fo"></foreignObject></svg>';
  const foEl = host.querySelector('#fo');
  foEl.innerHTML = '<div/>tail';
  assert.equal(foEl.firstChild.tagName, 'DIV');
  assert.equal(foEl.firstChild.namespaceURI, 'http://www.w3.org/1999/xhtml');
  assert.equal(foEl.childNodes[1].data, 'tail');
});

test('M1027 implied: heading starts close an open heading (any level)', () => {
  const frag = parseHtmlFragment('<h1>a<h2>b');
  assert.deepEqual(childNames(frag), ['H1', 'H2']);
  assert.equal(frag.childNodes[0].textContent, 'a');
  assert.equal(frag.querySelector('h1 > h2'), null);
});

test('M1027 implied: nested <button>/<a>/<form> starts close the open same element', () => {
  const btn = parseHtmlFragment('<button>one<button>two');
  assert.deepEqual(childNames(btn), ['BUTTON', 'BUTTON']);
  assert.equal(btn.querySelector('button > button'), null);
  const anchor = parseHtmlFragment('<a href="1">one<a href="2">two</a>');
  assert.deepEqual(childNames(anchor), ['A', 'A']);
  assert.equal(anchor.childNodes[0].getAttribute('href'), '1');
  assert.equal(anchor.childNodes[1].getAttribute('href'), '2');
  const form = parseHtmlFragment('<form>one<form>two');
  assert.deepEqual(childNames(form), ['FORM', 'FORM']);
  assert.equal(form.querySelector('form > form'), null);
});

test('M1027 stray-end: </p> with no p in scope inserts an empty <p></p>', () => {
  const frag = parseHtmlFragment('hello</p><b>ok</b>');
  assert.deepEqual(childNames(frag), ['#text(hello)', 'P', 'B']);
  assert.equal(frag.childNodes[1].childNodes.length, 0);
  const inDiv = parseHtmlFragment('<div>a</p>b</div>');
  assert.deepEqual([...inDiv.firstChild.childNodes].map((n) => n.nodeName), ['#text', 'P', '#text']);
  // But a </p> that DOES close an open p must not spawn a phantom sibling.
  const closed = parseHtmlFragment('<p>a</p><p>b</p>');
  assert.deepEqual(childNames(closed), ['P', 'P']);
});

// Review round-1 P2 (rev-m1027-v842): the stray-</p> branch must NOT treat
// a `<button>` (or other button-scope scoping element) barrier as "ignore
// the end tag", nor close an outer p across the barrier. WHATWG "in body"
// </p>: "If the stack ... does not have a p element in button scope, then
// insert an HTML element for a 'p' start tag token ... Close a p element."
// Button scope fails when a scoping element is reached BEFORE any p
// walking down from the current node — so inside `<button>` (with or
// without an outer p below it) the phantom empty p IS inserted at the
// current position and the outer elements stay open. Verified against
// Chrome (div.innerHTML + DOMParser document parse) and parse5
// (parseFragment / parse, hasInButtonScope + pEndTagInBody): both agree
// `<button></p></button>` → button[p[]] and
// `<p>a<button>b</p>c</button>` → p[a, button[b, p[], c]].
// The fix keeps that observable behavior but distinguishes the three
// outcomes explicitly (found p / barrier / stack bottom) so the barrier
// case can never silently swallow the end tag.
test('M1027 stray-end (P2 regression): <button></p></button> inserts phantom p INSIDE button, ignores nothing', () => {
  const frag = parseHtmlFragment('<button></p></button>');
  assert.deepEqual(childNames(frag), ['BUTTON']);
  const button = frag.firstChild;
  assert.deepEqual([...button.childNodes].map((n) => n.nodeName), ['P']);
  assert.equal(button.firstChild.childNodes.length, 0);
  assert.equal(frag.querySelector('p').tagName, 'P');
});

test('M1027 stray-end (P2 regression): <p>a<button>b</p>c</button> — outer p NOT closed across button barrier', () => {
  const frag = parseHtmlFragment('<p>a<button>b</p>c</button>');
  assert.deepEqual(childNames(frag), ['P']);
  const p = frag.firstChild;
  assert.equal(p.childNodes[0].data, 'a');
  const button = p.childNodes[1];
  assert.equal(button.tagName, 'BUTTON');
  // Phantom p inserted inside the button; "c" stays inside the button
  // because the outer p/button were never closed by this </p>.
  assert.deepEqual(
    [...button.childNodes].map((n) => (n.nodeType === 3 ? `#text(${n.data})` : n.nodeName)),
    ['#text(b)', 'P', '#text(c)'],
  );
  assert.equal(button.childNodes[1].childNodes.length, 0);
  // Exactly two p elements: the outer one and the phantom inside button
  // (NOT a new top-level sibling — the outer p was never closed).
  assert.equal(frag.querySelectorAll('p').length, 2);
  assert.equal(button.querySelector('p').tagName, 'P');
});

test('M1027 stray-end (P2 companions): p closed normally inside button; explicit close after button does close outer p', () => {
  // p inside button is IN button scope → </p> closes it, no phantom, y sibling.
  const inner = parseHtmlFragment('<button><p>x</p>y</button>');
  assert.deepEqual(childNames(inner), ['BUTTON']);
  assert.deepEqual([...inner.firstChild.childNodes].map((n) => n.nodeName), ['P', '#text']);
  assert.equal(inner.firstChild.firstChild.textContent, 'x');
  assert.equal(inner.firstChild.childNodes[1].data, 'y');
  // Outer p closed by a LATER explicit </p> after </button>: no phantom.
  const outer = parseHtmlFragment('<p>a<button>b</button>c</p>d');
  assert.equal(outer.childNodes[0].nodeName, 'P');
  assert.equal(outer.childNodes[0].textContent, 'abc');
  assert.equal(outer.childNodes[1].data, 'd');
  assert.equal(outer.querySelectorAll('p').length, 1);
  // Double stray: first </p> closes, second inserts one phantom.
  const dbl = parseHtmlFragment('<p>a</p></p>');
  assert.deepEqual(childNames(dbl), ['P', 'P']);
  assert.equal(dbl.childNodes[0].textContent, 'a');
  assert.equal(dbl.childNodes[1].childNodes.length, 0);
  // Other scoping barriers behave like button (phantom inside, no close-out).
  const obj = parseHtmlFragment('<p>a<object>b</p>c</object>');
  assert.deepEqual(childNames(obj), ['P']);
  assert.deepEqual(
    [...obj.firstChild.childNodes[1].childNodes].map((n) => (n.nodeType === 3 ? `#text(${n.data})` : n.nodeName)),
    ['#text(b)', 'P', '#text(c)'],
  );
  const td = parseHtmlFragment('<table><tr><td></p></td></tr></table>');
  assert.equal(td.querySelector('td > p').childNodes.length, 0);
  // Non-barrier parents still insert (div case) — covered above, kept explicit.
  const inDiv = parseHtmlFragment('<div>a</p>b</div>');
  assert.deepEqual([...inDiv.firstChild.childNodes].map((n) => n.nodeName), ['#text', 'P', '#text']);
});

test('M1027 leading-lf: textarea/title/pre drop exactly one leading LF', () => {
  assert.equal(parseHtmlFragment('<textarea>\nhello</textarea>').firstChild.textContent, 'hello');
  assert.equal(parseHtmlFragment('<textarea>\n\nhello</textarea>').firstChild.textContent, '\nhello');
  assert.equal(parseHtmlFragment('<title>\nhello</title>').firstChild.textContent, 'hello');
  assert.equal(parseHtmlFragment('<pre>\nx</pre>').firstChild.textContent, 'x');
  assert.equal(parseHtmlFragment('<pre>\n\nx</pre>').firstChild.textContent, '\nx');
  // Only when the LF is the very next token: a child element cancels it.
  const nested = parseHtmlFragment('<pre><b>\nx</b></pre>');
  assert.equal(nested.firstChild.firstChild.textContent, '\nx');
});

test('M1027 cdata: kept in SVG, tolerated as raw text in HTML (locked M599 behavior)', () => {
  const svgFrag = parseHtmlFragment('<svg><![CDATA[if(a<b)c()]]><circle/></svg>');
  const svg = svgFrag.firstChild;
  assert.equal(svg.childNodes[0].nodeType, 4);
  assert.equal(svg.childNodes[0].data, 'if(a<b)c()');
  assert.equal(svg.childNodes[1].tagName, 'circle');
  const htmlFrag = parseHtmlFragment('<div>a<![CDATA[b]]>c</div>');
  assert.equal(htmlFrag.firstChild.textContent, 'abc');
  const unterminated = parseHtmlFragment('<svg><![CDATA[abc');
  assert.equal(unterminated.firstChild.textContent, 'abc');
});

test('M1027 math: <math> subtree nests as HTML here (no MathML namespace in this parser)', () => {
  // Documented boundary: only <svg>/<foreignObject> drive foreign context.
  // <math><mi>..</mi><mo>+</mo></math> nesting/text stay intact either way;
  // a self-closing <mo/> under the tolerant contract closes (see header).
  const frag = parseHtmlFragment('<math><msup><mi>x</mi><mn>2</mn></msup><mo>+</mo></math>');
  const math = frag.firstChild;
  assert.equal(math.tagName, 'MATH');
  assert.equal(math.querySelector('msup > mi').textContent, 'x');
  assert.equal(math.querySelector('msup > mn').textContent, '2');
  assert.equal(math.querySelector('mo').textContent, '+');
  assert.equal(frag.textContent, 'x2+');
});

test('M1027 integration: game modal template (img+svg+br+entities) round-trips', () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  host.innerHTML = '<img src="icon.png">'
    + '<div class="modal"><svg viewBox="0 0 10 10"><path d="M0 0"/><circle r="1"/></svg>'
    + '<span>Score &times; 2 &#215; &#x1F512;</span><br><span>after</span></div>';
  const modal = host.querySelector('.modal');
  assert.deepEqual([...modal.childNodes].map((n) => n.nodeName), ['svg', 'SPAN', 'BR', 'SPAN']);
  assert.equal(host.querySelector('img > .modal'), null);
  assert.equal(host.querySelector('path > circle'), null);
  const spans = modal.querySelectorAll('span');
  assert.equal(spans[0].textContent, 'Score \u00d7 2 \u00d7 \u{1F512}');
  assert.equal(spans[1].textContent, 'after');
  assert.equal(modal.querySelector('br').childNodes.length, 0);
});
