import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseHtmlTemplate,
  instantiateAotTemplate,
  renderAotTemplateHtml,
  decodeHtmlEntities,
} from '../../tools/aot-bundler/html-template-parser.mjs';
import { analyzeSkeleton } from '../../tools/m0/skeleton.mjs';

function collectElements(tree) {
  const out = [];
  const walk = (node) => {
    if (node.tag !== '#text') out.push(node);
    for (const child of node.children || []) walk(child);
  };
  walk(tree);
  return out;
}

function collectTextNodes(tree) {
  const out = [];
  const walk = (node) => {
    if (node.tag === '#text') out.push(node.text);
    for (const child of node.children || []) walk(child);
  };
  walk(tree);
  return out;
}

test('parseHtmlTemplate handles comments, doctype, void tags, self-closing, raw text and quoted < >', () => {
  const html = '<!DOCTYPE html><!-- comment with <div> inside --><div title="a > b < c &amp; d" data-single=\'x > y < z\'>hello<br><img src="a.png"><input value="1"><hr><meta charset="utf-8"><link rel="stylesheet" href="a.css"><custom-tag data-k="v"/></div><style>.a > b { content: "<span>"; }</style><script>if (a < b && c > d) { x = "<i>"; }</script>';
  const parsed = parseHtmlTemplate(html);
  assert.ok(parsed.rootIndices.length >= 3, 'multiple top-level roots preserved');
  const tags = parsed.nodes.filter((n) => n.tag !== '#text').map((n) => n.tag);
  assert.ok(tags.includes('div'));
  assert.ok(tags.includes('custom-tag'));
  assert.ok(tags.includes('style'));
  assert.ok(tags.includes('script'));
  assert.equal(tags.filter((t) => t === 'br').length, 1);
  const brIdx = parsed.nodes.findIndex((n) => n.tag === 'br');
  const divIdx = parsed.nodes.findIndex((n) => n.tag === 'div');
  assert.equal(parsed.nodes[brIdx].parentIndex, divIdx);
  assert.equal(parsed.nodes[brIdx].childIndices.length, 0);
  const customIdx = parsed.nodes.findIndex((n) => n.tag === 'custom-tag');
  assert.equal(parsed.nodes[customIdx].childIndices.length, 0);

  const divAttrs = Object.fromEntries(parsed.nodes[divIdx].attrs.map(([k, parts]) => [k, parts.join('')]));
  assert.equal(divAttrs.title, 'a > b < c & d');
  assert.equal(divAttrs['data-single'], 'x > y < z');

  const styleIdx = parsed.nodes.findIndex((n) => n.tag === 'style');
  assert.equal(parsed.nodes[styleIdx].isTextOnly, true);
  assert.ok(parsed.nodes[styleIdx].textParts.join('').includes('.a > b { content: "<span>"; }'));
  const scriptIdx = parsed.nodes.findIndex((n) => n.tag === 'script');
  assert.ok(parsed.nodes[scriptIdx].textParts.join('').includes('if (a < b && c > d) { x = "<i>"; }'));
});

test('parseHtmlTemplate decodes named and numeric entities and normalizes CRLF', () => {
  assert.equal(decodeHtmlEntities('&amp;&lt;&gt;&quot;&#39;&nbsp;&#123;&#x4E2D;'), '&<>"\'\u00a0{中');
  const parsed = parseHtmlTemplate('<p title="&quot;&amp;">&lt;b&gt;&#123;&nbsp;\r\nnext</p>');
  assert.equal(parsed.nodes[0].attrs[0][1][0], '"&');
  assert.equal(parsed.nodes[0].textParts.join(''), '<b>{ \nnext');
});

test('parseHtmlTemplate maps M0 placeholders to explicit typed slot descriptors with positions', () => {
  const parsed = parseHtmlTemplate('<div class="card rarity-__M0_EXPR_0__" style="color:__M0_EXPR_1__" title="v__M0_EXPR_2__">__M0_EXPR_3__/__M0_EXPR_4__</div>');
  assert.equal(parsed.slotDescriptors.length, 5);
  assert.deepEqual(parsed.slotDescriptors.map((s) => s.kind), ['class', 'style', 'attr', 'text', 'text']);
  assert.deepEqual(parsed.slotDescriptors.map((s) => s.slotIndex), [0, 1, 2, 3, 4]);
  for (const s of parsed.slotDescriptors) {
    assert.equal(s.nodeIndex, 0);
    const node = parsed.nodes[s.nodeIndex];
    const parts = s.kind === 'text' ? node.textParts : node.attrs.find(([n]) => n === s.attrName)[1];
    assert.equal(parts[s.partIndex].slotIndex, s.slotIndex);
  }
  assert.equal(parsed.slotDescriptors[0].attrName, 'class');
  assert.equal(parsed.slotDescriptors[1].attrName, 'style');
  assert.equal(parsed.slotDescriptors[2].attrName, 'title');
  assert.deepEqual(parsed.slotCounts, { TextSlot: 2, AttrSlot: 1, ClassSlot: 1, StyleSlot: 1, FragmentSlot: 0 });
});

test('parseHtmlTemplate supports ${0} / ${expr} interpolation syntax as well as __M0_EXPR_n__', () => {
  const parsed = parseHtmlTemplate('<span class="badge">${label} #${0}</span>');
  assert.equal(parsed.nodes.length, 1);
  assert.equal(parsed.slotDescriptors.length, 2);
  assert.deepEqual(parsed.slotDescriptors.map((s) => s.kind), ['text', 'text']);
  assert.deepEqual(parsed.nodes[0].textParts, [{ type: 'slot', slotIndex: 0 }, ' #', { type: 'slot', slotIndex: 1 }]);
  assert.equal(parsed.nodes[0].tag, 'span');
});

test('TextSlot values containing <b> or & stay text nodes and never create new element nodes', () => {
  const parsed = parseHtmlTemplate('<div class="wrap">prefix __M0_EXPR_0__ suffix<span>static</span></div>');
  const tree = instantiateAotTemplate(parsed, ['<b>bold</b> & <script>alert(1)</script>']);
  const tags = collectElements(tree).map((n) => n.tag);
  assert.deepEqual(tags, ['#root', 'div', 'span']);
  assert.ok(!tags.includes('b'));
  assert.ok(!tags.includes('script'));
  const spanNode = parsed.nodes.find((n) => n.tag === 'span');
  assert.equal(spanNode.isTextOnly, true);

  const textOnly = parseHtmlTemplate('<p>__M0_EXPR_0__</p>');
  const t2 = instantiateAotTemplate(textOnly, ['<b>x</b> & 中文']);
  assert.deepEqual(collectElements(t2).map((n) => n.tag), ['#root', 'p']);
  assert.ok(collectTextNodes(t2).includes('<b>x</b> & 中文'));
  assert.equal(t2.children[0].text, '<b>x</b> & 中文');

  const htmlOut = renderAotTemplateHtml(textOnly, ['<b>x</b> & 中文']);
  assert.equal(htmlOut, '<p>&lt;b&gt;x&lt;/b&gt; &amp; 中文</p>');
});

test('AttrSlot values escape quotes and ampersands without attribute injection', () => {
  const parsed = parseHtmlTemplate('<img src="__M0_EXPR_0__" title="pre-__M0_EXPR_1__-end" alt="">');
  const malicious = '"><img src=x onerror=alert(1)> & " onload="x';
  const tree = instantiateAotTemplate(parsed, [malicious, '" onmouseover="evil']);
  const img = tree.children[0];
  assert.equal(img.tag, 'img');
  assert.equal(Object.prototype.hasOwnProperty.call(img.attrs, 'onload'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(img.attrs, 'onmouseover'), false);
  assert.ok(img.attrs.src.includes('&quot;'));
  assert.ok(!img.attrs.src.includes('"'));
  assert.ok(img.attrs.src.includes('&amp;'));
  assert.equal(img.attrs.title, 'pre-&quot; onmouseover=&quot;evil-end');
  assert.ok(img.attrs.title.includes('&quot;'));

  const htmlOut = renderAotTemplateHtml(parsed, [malicious, 'a"b&c']);
  assert.ok(htmlOut.includes('title="pre-a&quot;b&amp;c-end"'));
  assert.ok(htmlOut.includes('src="&quot;><img src=x onerror=alert(1)> &amp; &quot; onload=&quot;x"'));
});

test('instantiateAotTemplate handles class/style slots, numeric values, Map and object slotValues', () => {
  const parsed = parseHtmlTemplate('<span class="crown__M0_EXPR_0__" style="--c:__M0_EXPR_1__">__M0_EXPR_2__</span>');
  const t = instantiateAotTemplate(parsed, new Map([[0, '-gold'], [1, '#ff0'], [2, 42]]));
  assert.deepEqual(t.children[0].attrs, { class: 'crown-gold', style: '--c:#ff0' });
  assert.equal(t.children[0].text, '42');

  const tObj = instantiateAotTemplate(parsed, { 0: '-red', 1: 'rgb(1,2,3)', 2: '<ok>' });
  assert.equal(tObj.children[0].attrs.class, 'crown-red');
  assert.equal(tObj.children[0].text, '<ok>');
});

test('parseHtmlTemplate rejects unparseable dynamic tag/attr names with clear errors', () => {
  assert.throws(() => parseHtmlTemplate('<__M0_EXPR_0__>x</__M0_EXPR_0__>'), /dynamic tag name/);
  assert.throws(() => parseHtmlTemplate('<div __M0_EXPR_0__="1">x</div>'), /dynamic attribute name/);
  assert.throws(() => parseHtmlTemplate('<style>.a { content: "x"; }</div>'), /unclosed raw-text element/);
  assert.throws(() => parseHtmlTemplate(123), TypeError);
});


test('implied close pops stack and re-reads parent: <ul><li>a<li>b</ul> and <p>a<div>b</div></p>', () => {
  const ulParsed = parseHtmlTemplate('<ul><li>a<li>b</ul>');
  const ulIndex = ulParsed.nodes.findIndex((n) => n.tag === 'ul');
  const liIndices = ulParsed.nodes.map((n, i) => (n.tag === 'li' ? i : -1)).filter((i) => i >= 0);
  assert.equal(liIndices.length, 2);
  assert.deepEqual(liIndices.map((i) => ulParsed.nodes[i].parentIndex), [ulIndex, ulIndex]);
  assert.deepEqual(ulParsed.nodes[ulIndex].childIndices, liIndices);
  assert.deepEqual(ulParsed.nodes[liIndices[0]].childIndices, []);
  assert.deepEqual(ulParsed.nodes[liIndices[1]].childIndices, []);
  const m0aSk = analyzeSkeleton('<ul><li>a<li>b</ul>');
  assert.equal(ulParsed.tagShapeKey, m0aSk.tagShapeKey);
  assert.equal(ulParsed.tagShapeKey, 'root(ul(li(),li()))');

  const pParsed = parseHtmlTemplate('<p>a<div>b</div></p>');
  const pIdx = pParsed.nodes.findIndex((n) => n.tag === 'p');
  const divIdx = pParsed.nodes.findIndex((n) => n.tag === 'div');
  assert.equal(pParsed.nodes[divIdx].parentIndex, -1);
  assert.equal(pParsed.nodes[pIdx].childIndices.includes(divIdx), false);
  assert.equal(pParsed.nodes[pIdx].parentIndex, -1);

  const pCloseParsed = parseHtmlTemplate('<p>para</p>after');
  assert.equal(pCloseParsed.nodes[0].tag, 'p');
  assert.equal(pCloseParsed.nodes[0].textParts.join(''), 'para');

  const pUlp = parseHtmlTemplate('<p>x<ul><li>y</li></ul>');
  const ul2 = pUlp.nodes.find((n) => n.tag === 'ul');
  assert.equal(ul2.parentIndex, -1);
  assert.equal(pUlp.nodes[pUlp.nodes.findIndex((n) => n.tag === 'p')].childIndices.includes(pUlp.nodes.indexOf(ul2)), false);
});

test('format html preserves raw-text content inside <style> and <script> without entity escaping', () => {
  const html = '<style>.a::before{content:"<b>"}</style><script>if(a<b){}</script>';
  const parsed = parseHtmlTemplate(html);
  const out = instantiateAotTemplate(parsed, [], { format: 'html' });
  assert.ok(out.includes('content:"<b>"'), 'CSS raw text keeps literal "<b>"');
  assert.ok(out.includes('if(a<b){}'), 'JS raw text keeps literal a<b');
  assert.equal(out, html);

  const styleIdx = parsed.nodes.findIndex((n) => n.tag === 'style');
  const scriptIdx = parsed.nodes.findIndex((n) => n.tag === 'script');
  const roundTrip = parseHtmlTemplate(out);
  const rtStyleIdx = roundTrip.nodes.findIndex((n) => n.tag === 'style');
  const rtScriptIdx = roundTrip.nodes.findIndex((n) => n.tag === 'script');
  assert.deepEqual(roundTrip.nodes[rtStyleIdx].textParts, parsed.nodes[styleIdx].textParts);
  assert.deepEqual(roundTrip.nodes[rtScriptIdx].textParts, parsed.nodes[scriptIdx].textParts);
});
