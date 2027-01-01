/**
 * M649 gap fixes (M633 follow-ups): implied end tags (li/dt/dd/option/
 * td/th/tr/sections + block-closes-p), broader named-entity decoding
 * (semicolon Latin-1/symbol set + full legacy no-semicolon set), NBSP
 * serialization as &nbsp;, document collections (forms/images/links/...),
 * form.elements + form.length, classList.supports.
 * Deferred (see audit/out/m649-air-vnode/report.md): table foster parenting,
 * live HTMLCollection, remaining ~2000 named entities (incl. multi-cp).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { parseHtmlFragment } from '../../src/air-vnode/html-parser.mjs';
import { decodeEntities, escapeText, escapeAttr } from '../../src/air-vnode/serialize.mjs';

function bodyHTML(doc, html) {
  doc.body.innerHTML = html;
  return doc.body.innerHTML;
}

test('implied end tags: li/dt/dd/option/td/tr siblings do not nest', () => {
  const doc = createVirtualDocument();
  assert.equal(bodyHTML(doc, '<ul><li>a<li>b</ul>'), '<ul><li>a</li><li>b</li></ul>');
  assert.equal(bodyHTML(doc, '<dl><dt>t<dd>d<dt>t2</dl>'), '<dl><dt>t</dt><dd>d</dd><dt>t2</dt></dl>');
  assert.equal(bodyHTML(doc, '<select><option>a<option>b</select>'), '<select><option>a</option><option>b</option></select>');
  assert.equal(bodyHTML(doc, '<select><option>a<optgroup><option>b</optgroup></select>'), '<select><option>a</option><optgroup><option>b</option></optgroup></select>');
  assert.equal(bodyHTML(doc, '<table><tr><td>a<td>b</tr></table>'), '<table><tr><td>a</td><td>b</td></tr></table>');
  // A <tr> start closes the open cell AND the open row; a section start
  // closes cell/row/section (repeat scan, not one level).
  assert.equal(bodyHTML(doc, '<table><tr><td>1<tr><td>2</table>'), '<table><tr><td>1</td></tr><tr><td>2</td></tr></table>');
  assert.equal(bodyHTML(doc, '<table><tbody><tr><td>1<tbody><tr><td>2</table>'), '<table><tbody><tr><td>1</td></tr></tbody><tbody><tr><td>2</td></tr></tbody></table>');
  // Idempotent: already-closed markup round-trips unchanged.
  assert.equal(bodyHTML(doc, '<ul><li>a</li><li>b</li></ul>'), '<ul><li>a</li><li>b</li></ul>');
});

test('implied end tags: block starts close an open p; scope barriers hold', () => {
  const doc = createVirtualDocument();
  assert.equal(bodyHTML(doc, '<p>one<p>two'), '<p>one</p><p>two</p>');
  assert.equal(bodyHTML(doc, '<p>one<div>in</div>'), '<p>one</p><div>in</div>');
  // Content of an li/div inside li does not close the li early; the next li does.
  assert.equal(bodyHTML(doc, '<ul><li>a<div>d</div><li>b</ul>'), '<ul><li>a<div>d</div></li><li>b</li></ul>');
  // Nested list: inner <li> must not close the outer <li> (ul is a barrier).
  assert.equal(bodyHTML(doc, '<ul><li>a<ul><li>b</ul><li>c</ul>'), '<ul><li>a<ul><li>b</li></ul></li><li>c</li></ul>');
  // Button scope: <p> inside <button> does not close the outer <p>.
  assert.equal(bodyHTML(doc, '<p>out<button><p>in</button><div>after</div>'), '<p>out<button><p>in</p></button></p><div>after</div>');
  // SVG foreignObject subtree is HTML again and gets the same rules.
  assert.equal(bodyHTML(doc, '<svg><foreignObject><p>one<p>two</foreignObject></svg>'), '<svg><foreignObject><p>one</p><p>two</p></foreignObject></svg>');
});

test('named entities: semicolon Latin-1/symbol set and ASCII punctuation', () => {
  assert.equal(decodeEntities('&eacute;'), '\u00e9');
  assert.equal(decodeEntities('&AElig;&frac12;&middot;'), '\u00c6\u00bd\u00b7');
  assert.equal(decodeEntities('&alpha;&Omega;&infin;&sum;'), '\u03b1\u03a9\u221e\u2211');
  assert.equal(decodeEntities('&Tab;x&NewLine;y'), '\tx\ny');
  assert.equal(decodeEntities('&euro;&trade;&hellip;'), '\u20ac\u2122\u2026');
  assert.equal(decodeEntities('&colon;&semi;&comma;&period;&excl;&quest;&sol;'), ':;,.!?/');
  assert.equal(decodeEntities('&dollar;&commat;&ast;&bsol;&Hat;'), '$@*\\^');
  assert.equal(decodeEntities('&NonBreakingSpace;'), '\u00a0');
  // Unknown and multi-code-point names stay literal (documented boundary).
  assert.equal(decodeEntities('&unknown; &NotEqualT; &frac13;'), '&unknown; &NotEqualT; &frac13;');
  // Parser integration: attribute values decode the same table.
  const frag = parseHtmlFragment('<span title="caf&eacute;">x</span>');
  assert.equal(frag.querySelector('span').getAttribute('title'), 'caf\u00e9');
});

test('legacy entities: full no-semicolon set with longest-prefix rule', () => {
  assert.equal(decodeEntities('&eacute x'), '\u00e9 x');
  assert.equal(decodeEntities('&AElig'), '\u00c6');
  assert.equal(decodeEntities('&frac12x'), '\u00bd' + 'x');
  assert.equal(decodeEntities('&notit;'), '\u00acit;');
  assert.equal(decodeEntities('&notin;'), '\u2209'); // semicolon form wins over &not
  // In-attribute guard now covers the wider legacy set too.
  assert.equal(decodeEntities('&eacute=1', { inAttribute: true }), '&eacute=1');
  assert.equal(decodeEntities('&copy2024', { inAttribute: true }), '&copy2024');
  assert.equal(decodeEntities('&copy 2024', { inAttribute: true }), '\u00a9 2024');
  // Text context still decodes regardless of the follower.
  assert.equal(decodeEntities('&copy=2024'), '\u00a9=2024');
});

test('serialization: NBSP emits &nbsp; and round-trips byte-stable', () => {
  assert.equal(escapeText('a\u00a0b'), 'a&nbsp;b');
  assert.equal(escapeAttr('a\u00a0b "q"'), 'a&nbsp;b &quot;q&quot;');
  // Raw U+00A0 already in markup serializes to the entity form.
  const doc = createVirtualDocument();
  assert.equal(bodyHTML(doc, 'a\u00a0b'), 'a&nbsp;b');
  // Parse -> serialize -> parse keeps both the code point and the bytes.
  const doc2 = createVirtualDocument();
  const once = bodyHTML(doc2, '<span title="x&nbsp;y">a&nbsp;b</span>');
  assert.equal(once, '<span title="x&nbsp;y">a&nbsp;b</span>');
  assert.equal(bodyHTML(doc2, once), once);
  assert.equal(doc2.querySelector('span').getAttribute('title'), 'x\u00a0y');
  assert.equal(doc2.querySelector('span').textContent, 'a\u00a0b');
});

test('document collections: forms/images/links/anchors/embeds/plugins/applets/scripts', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<form id="f1" name="fn1"><input name="i1"></form><form id="f2"></form>'
    + '<img src="a.png"><img src="b.png" name="im2">'
    + '<a href="h" name="anch">A</a><a>NoHref</a><area href="x">'
    + '<script>1</script><embed><object></object><applet></applet>';
  assert.equal(doc.forms.length, 2);
  assert.equal(doc.forms.namedItem('fn1').id, 'f1');
  assert.equal(doc.forms.namedItem('f2').id, 'f2');
  assert.ok(Array.isArray(doc.forms));
  assert.equal(doc.images.length, 2);
  assert.equal(doc.images.namedItem('im2').getAttribute('src'), 'b.png');
  assert.equal(doc.links.length, 2); // a[href] + area[href]; bare <a> excluded
  assert.equal(doc.anchors.length, 1);
  assert.equal(doc.anchors.namedItem('anch').textContent, 'A');
  assert.equal(doc.embeds.length, 1);
  assert.equal(doc.plugins.length, 1);
  assert.equal(doc.applets.length, 1);
  assert.equal(doc.scripts.length, 1);
  assert.equal(doc.getElementsByName('i1').namedItem('i1').tagName, 'INPUT');
});

test('form.elements lists owned listed controls; length mirrors it', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<form id="f1"><input name="i1" id="in1"><button name="btn">go</button>'
    + '<fieldset><input name="i2"></fieldset><select name="sel"><option>1</option></select>'
    + '<textarea name="ta"></textarea><output name="out"></output></form>'
    + '<form id="f2"><input></form><div id="dv"></div>';
  const f1 = doc.forms.namedItem('f1');
  assert.deepEqual(f1.elements.map((e) => e._tagLower), ['input', 'button', 'fieldset', 'input', 'select', 'textarea', 'output']);
  assert.equal(f1.length, 7);
  assert.equal(f1.length, f1.elements.length);
  assert.equal(f1.elements.namedItem('i1').id, 'in1');
  assert.equal(f1.elements.namedItem('btn').tagName, 'BUTTON');
  assert.equal(doc.forms.namedItem('f2').elements.length, 1);
  // Non-form elements expose undefined (no phantom surface).
  const dv = doc.querySelector('#dv');
  assert.equal(dv.elements, undefined);
  assert.equal(dv.length, undefined);
});

test('classList.supports reports forced-colors only and never throws', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  assert.equal(el.classList.supports('forced-colors'), true);
  assert.equal(el.classList.supports(' forced-colors '), true);
  assert.equal(el.classList.supports('nope'), false);
  assert.equal(el.classList.supports(''), false);
  assert.equal(el.classList.supports('a b'), false);
  assert.equal(el.classList.supports(null), false);
  assert.equal(el.classList.supports(undefined), false);
});

test('perf guard: implied-close scan and wide entity table stay linear-ish', () => {
  const doc = createVirtualDocument();
  const t0 = Date.now();
  const html = '<ul>' + '<li>x'.repeat(5000) + '</ul>';
  const out = bodyHTML(doc, html);
  assert.equal(out, '<ul>' + '<li>x</li>'.repeat(5000) + '</ul>');
  const big = '&eacute;'.repeat(10000) + '&unknown;'.repeat(10000) + '&amp;'.repeat(10000);
  assert.equal(decodeEntities(big).length, 10000 + 9 * 10000 + 10000);
  assert.ok(Date.now() - t0 < 2000, 'parse/decode must not be quadratic');
});
