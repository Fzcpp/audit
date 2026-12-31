/**
 * M1072: html-builder fragment node assembly & parent linkage tests.
 * Pure Node, no DOM globals, no Chrome. Exercises buildDocumentFromHtml directly
 * and cross-checks fragment assembly against the innerHTML parser contract.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createDocument, VirtualDocument } from '../../src/air-vnode/document.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const previousInlineProvider = getInlineCoreAdapterProvider();
const v5CoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)))),
  {},
);
const v5InlineAdapter = createInlineCoreAdapter({ exports: v5CoreInstance.exports, memory: v5CoreInstance.exports.memory });

before(() => {
  setInlineCoreAdapterProvider(v5InlineAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousInlineProvider);
});

const SVG_NS = 'http://www.w3.org/2000/svg';
const HTML_NS = 'http://www.w3.org/1999/xhtml';

function kindOf(node) {
  if (node.nodeType === 3) return `#text(${node.data})`;
  if (node.nodeType === 8) return `#comment(${node.data})`;
  if (node.nodeType === 4) return `#cdata(${node.data})`;
  if (node.nodeType === 11) return '#fragment';
  return node.nodeName;
}

function childKinds(node) {
  return [...node.childNodes].map(kindOf);
}

function expectedParentOf(container) {
  return container && container.nodeType === 1 && container._tagLower === 'template'
    ? container.content
    : container;
}

function collectAllNodes(root) {
  const out = [];
  const stack = [root];
  const seen = new Set();
  while (stack.length) {
    const n = stack.pop();
    if (seen.has(n)) continue;
    seen.add(n);
    out.push(n);
    for (let i = n.childNodes.length - 1; i >= 0; i--) stack.push(n.childNodes[i]);
  }
  return out;
}

function assertLinkage(doc) {
  assert.ok(doc instanceof VirtualDocument, 'returns VirtualDocument');
  assert.equal(doc.nodeType, 9);
  assert.ok(doc.documentElement.parentNode === doc, 'html parent is document');
  assert.ok(doc.head.parentNode === doc.documentElement, 'head parent is html');
  assert.ok(doc.body.parentNode === doc.documentElement, 'body parent is html');
  assert.equal(doc.head.previousSibling, null);
  assert.ok(doc.body.previousSibling === doc.head, 'body follows head');
  assert.ok(doc.documentElement.childNodes[0] === doc.head, 'first child of html is head');
  assert.ok(doc.documentElement.childNodes[1] === doc.body, 'second child of html is body');

  const all = collectAllNodes(doc.documentElement);
  for (const node of all) {
    assert.ok(node.ownerDocument === doc, `ownerDocument mismatch on ${kindOf(node)}`);
    const kids = node.childNodes;
    const parent = expectedParentOf(node);
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i];
      assert.ok(c.parentNode === parent, `parentNode mismatch for child ${i} of ${kindOf(node)}`);
      assert.equal(parent.childNodes.filter((sib) => sib === c).length, 1, 'no duplicate child references');
      assert.ok(c.previousSibling === (i > 0 ? kids[i - 1] : null), `previousSibling mismatch at ${i} of ${kindOf(node)}`);
      assert.ok(c.nextSibling === (i + 1 < kids.length ? kids[i + 1] : null), `nextSibling mismatch at ${i} of ${kindOf(node)}`);
      const expectedParentElement = parent.nodeType === 1 ? parent : null;
      assert.ok(c.parentElement === expectedParentElement, `parentElement mismatch at ${i} of ${kindOf(node)}`);
    }
    assert.ok(node.firstChild === (kids.length ? kids[0] : null), 'firstChild consistent');
    assert.ok(node.lastChild === (kids.length ? kids[kids.length - 1] : null), 'lastChild consistent');
    assert.ok(node.parentNode === null || node.parentNode.childNodes.includes(node), 'contained in parent childNodes');
  }
}

test('exports only buildDocumentFromHtml and returns a VirtualDocument with clean initial state', async () => {
  const mod = await import('../../src/air-vnode/html-builder.mjs');
  assert.deepEqual(Object.keys(mod), ['buildDocumentFromHtml']);
  const viewStub = { marker: 1 };
  const doc = buildDocumentFromHtml('<p id="only">hi</p>', viewStub);
  assert.ok(doc instanceof VirtualDocument);
  assert.equal(doc.nodeType, 9);
  assert.equal(doc.defaultView, viewStub);
  assert.equal(doc.parentNode, null);
  assert.equal(doc.dirtyPendingCount, 0, 'parse-time mutations must not leave dirty records');
  assertLinkage(doc);
});

test('empty and whitespace-only inputs keep the default html/head/body skeleton and ownerDocument', () => {
  for (const input of ['', '   \n\t  ', null, undefined]) {
    const doc = buildDocumentFromHtml(input);
    assert.equal(doc.documentElement.tagName, 'HTML');
    assert.equal(doc.head.tagName, 'HEAD');
    assert.equal(doc.body.tagName, 'BODY');
    assert.equal(doc.documentElement.childNodes.length, 2);
    assert.equal(doc.head.childNodes.length, 0);
    assert.equal(doc.body.childNodes.length, 0);
    assert.equal(doc.dirtyPendingCount, 0);
    assertLinkage(doc);
  }
});

test('mixed text, elements, comments, SVG and void tags preserve exact sibling order and text', () => {
  const html = '<!DOCTYPE html>alpha &amp; beta<span class="s" data-n="1">A</span> <br>mid<img src="pic.png" alt>tail'
    + '<custom-tag flag="yes" data-num="007">C</custom-tag><!--note-->'
    + '<svg viewBox="0 0 24 24" preserveAspectRatio="xMidYMid"><g id="g1"><linearGradient id="lg1"></linearGradient><path d="M0 0h4"/></g><foreignObject><DIV CLASS="in-fo">FO</DIV></foreignObject></svg>'
    + '<input type="checkbox" checked value="7">omega';
  const doc = buildDocumentFromHtml(html);

  assert.deepEqual(childKinds(doc.body), [
    '#text(alpha & beta)',
    'SPAN',
    '#text( )',
    'BR',
    '#text(mid)',
    'IMG',
    '#text(tail)',
    'CUSTOM-TAG',
    '#comment(note)',
    'svg',
    'INPUT',
    '#text(omega)',
  ]);
  assert.equal(doc.body.textContent, 'alpha & betaA midtailCFOomega');

  const span = doc.body.childNodes[1];
  assert.equal(span.getAttribute('class'), 's');
  assert.equal(span.getAttribute('data-n'), '1');
  assert.equal(typeof span.getAttribute('data-n'), 'string');

  const custom = doc.body.childNodes[7];
  assert.equal(custom.getAttribute('flag'), 'yes');
  assert.equal(custom.getAttribute('data-num'), '007');
  assert.equal(typeof custom.getAttribute('data-num'), 'string');
  assert.equal(custom.textContent, 'C');

  const svg = doc.body.childNodes[9];
  assert.equal(svg.namespaceURI, SVG_NS);
  assert.equal(svg._svgNamespace, true);
  assert.equal(svg.getAttribute('viewBox'), '0 0 24 24');
  assert.equal(svg.getAttribute('preserveAspectRatio'), 'xMidYMid');
  const g = svg.firstChild;
  assert.equal(g.nodeName, 'g');
  assert.equal(g.namespaceURI, SVG_NS);
  assert.equal(g.childNodes[0].nodeName, 'linearGradient');
  assert.equal(g.childNodes[1].nodeName, 'path');
  assert.equal(g.childNodes[1].namespaceURI, SVG_NS);
  assert.equal(g.childNodes[1].childNodes.length, 0, 'SVG self-closing path closes immediately');
  const fo = svg.childNodes[1];
  assert.equal(fo.nodeName, 'foreignObject');
  assert.equal(fo.namespaceURI, SVG_NS);
  const foDiv = fo.firstChild;
  assert.equal(foDiv.tagName, 'DIV');
  assert.equal(foDiv.namespaceURI, HTML_NS);
  assert.equal(foDiv._svgNamespace, false);
  assert.equal(foDiv.getAttribute('class'), 'in-fo');

  assert.equal(span.parentNode, doc.body);
  assert.equal(span.parentElement, doc.body);
  assert.equal(custom.previousSibling.data, 'tail');
  assert.equal(custom.nextSibling.data, 'note');
  assertLinkage(doc);
});

test('sibling attributes and form state are independent instances (no shared mutable object)', () => {
  const doc = buildDocumentFromHtml(
    '<div class="card" data-x="0" style="color: red">'
      + '<input type="checkbox" checked value="42">'
      + '<input type="checkbox" checked value="42">'
      + '<span title="same">1</span><span title="same">2</span>'
      + '</div>',
  );
  const div = doc.body.firstChild;
  const [i0, i1, s0, s1] = div.childNodes;

  assert.notEqual(i0._attrs, i1._attrs);
  assert.notEqual(s0._attrs, s1._attrs);
  assert.notEqual(div._attrs, i0._attrs);

  i0.checked = false;
  i0.setAttribute('value', '99');
  assert.equal(i1.checked, true, 'mutating sibling input.checked must not affect sibling');
  assert.equal(i1.getAttribute('value'), '42');

  i0.classList.add('active');
  assert.equal(i0.getAttribute('class'), 'active');
  assert.equal(i1.hasAttribute('class'), false);
  assert.equal(div.getAttribute('class'), 'card');

  s0.setAttribute('title', 'changed');
  s0.removeAttribute('title');
  assert.equal(s0.getAttribute('title'), null);
  assert.equal(s1.getAttribute('title'), 'same');
  assert.equal(typeof s1.getAttribute('title'), 'string');

  assertLinkage(doc);
});

test('HTML void elements never gain children from static markup; void-named SVG tags are foreign elements', () => {
  const html = '<div>a<br>b<img src="a.png">c<input value="v">d<hr>e</div>'
    + '<br><br/><br class="b3"></br>'
    + '<svg><br/><input/><wbr>in-svg</wbr><circle r="1"/></svg>'
    + '<p>after</p>';
  const doc = buildDocumentFromHtml(html);
  const div = doc.body.childNodes[0];

  assert.deepEqual(childKinds(div), ['#text(a)', 'BR', '#text(b)', 'IMG', '#text(c)', 'INPUT', '#text(d)', 'HR', '#text(e)']);
  for (const voidEl of div.childNodes.filter((n) => n.nodeType === 1)) {
    assert.equal(voidEl.childNodes.length, 0, `${voidEl.nodeName} must have no parsed children`);
  }

  const topNames = doc.body.childNodes.map((n) => (n.nodeType === 3 ? `#text(${n.data})` : n.nodeName));
  assert.deepEqual(topNames, ['DIV', 'BR', 'BR', 'BR', 'BR', 'svg', 'P']);

  const svg = doc.body.childNodes[5];
  const svgBr = svg.childNodes[0];
  assert.equal(svgBr.tagName, 'br');
  assert.equal(svgBr.namespaceURI, SVG_NS);
  assert.equal(svgBr.childNodes.length, 0, 'self-closing <br/> in SVG has no children');
  const svgInput = svg.childNodes[1];
  assert.equal(svgInput.tagName, 'input');
  assert.equal(svgInput.namespaceURI, SVG_NS);
  assert.equal(svg.childNodes[2].nodeName, 'wbr');
  assert.equal(svg.childNodes[2].textContent, 'in-svg');
  assert.equal(svg.childNodes[3].nodeName, 'circle');

  assert.equal(doc.body.lastChild.nodeName, 'P');
  assert.equal(doc.body.lastChild.textContent, 'after');
  assertLinkage(doc);
});

test('adjacent text runs, whitespace text, entities and CDATA follow parser/fragment contract', () => {
  const doc = buildDocumentFromHtml('one</span>two<!DOCTYPE html>three&amp;four<![CDATA[five]]><pre>\nkeep\n</pre><textarea>\nT</textarea><!--x-->  \n  <span>\n  ws\n  </span>');
  assert.deepEqual(childKinds(doc.body), [
    '#text(one)',
    '#text(two)',
    '#text(three&four)',
    '#cdata(five)',
    'PRE',
    'TEXTAREA',
    '#comment(x)',
    '#text(  \n  )',
    'SPAN',
  ]);
  const [t0, t1, t2, cd, pre, ta, comment, ws, span] = doc.body.childNodes;
  assert.ok(t0.parentNode === doc.body && t1.parentNode === doc.body && t2.parentNode === doc.body);
  assert.ok(t0.nextSibling === t1 && t1.nextSibling === t2, 'adjacent text nodes preserve order');
  assert.equal(t0.data, 'one');
  assert.equal(t1.data, 'two');
  assert.equal(t2.data, 'three&four');
  assert.equal(cd.nodeType, 4);
  assert.equal(cd.data, 'five');
  assert.equal(pre.textContent, 'keep\n');
  assert.equal(ta.textContent, 'T');
  assert.equal(comment.nodeType, 8);
  assert.equal(ws.data, '  \n  ');
  assert.equal(span.textContent, '\n  ws\n  ');
  doc.body.normalize();
  assert.deepEqual(childKinds(doc.body), [
    '#text(onetwothree&four)',
    '#cdata(five)',
    'PRE',
    'TEXTAREA',
    '#comment(x)',
    '#text(  \n  )',
    'SPAN',
  ]);
  assert.ok(doc.body.firstChild.parentNode === doc.body);
  assertLinkage(doc);
});

test('<template> content follows document/nodes inert-content contract and stays linked to ownerDocument', () => {
  const doc = buildDocumentFromHtml(
    '<template id="tpl" data-k="v"><span id="inner-span" class="inside">T</span>mid'
      + '<b id="deep-b"><i id="deep-i">I</i></b>'
      + '<template id="nested-tpl"><em id="nested-em">N</em></template></template>'
      + '<p id="outside">body</p>',
  );

  const tpl = doc.getElementById('tpl');
  assert.ok(tpl, 'template element itself is in document id index');
  assert.equal(tpl.parentNode, doc.body);
  assert.equal(tpl.getAttribute('data-k'), 'v');

  assert.equal(tpl.childNodes.length, 4);
  assert.equal(tpl.content.nodeType, 11);
  assert.equal(tpl.content.ownerDocument, doc);
  assert.equal(tpl.content.childNodes, tpl.childNodes);

  for (const c of tpl.childNodes) {
    assert.equal(c.parentNode, tpl.content, 'per nodes.mjs contract, template children link to content view');
    assert.equal(c.ownerDocument, doc);
    assert.equal(doc.contains(c), false, 'template content is not in document tree via parentNode chain');
  }

  assert.equal(doc.getElementById('inner-span'), null, 'template content ids must not be in document id index');
  assert.equal(doc.getElementById('deep-i'), null);
  assert.equal(doc.querySelector('#inner-span'), null, 'document-scoped query skips template content');
  assert.equal(doc.querySelectorAll('.inside').length, 0);

  assert.equal(tpl.querySelector('#inner-span')?.tagName, 'SPAN');
  assert.equal(tpl.content.querySelector('#deep-i')?.textContent, 'I');
  assert.equal(tpl.querySelectorAll('span.inside').length, 1);
  assert.ok(tpl.content.querySelector('#nested-tpl'), 'nested template element itself is a child of outer template');
  assert.equal(tpl.querySelector('#nested-em'), null, 'nested template content is skipped by outer template query');
  assert.equal(tpl.innerHTML, '<span id="inner-span" class="inside">T</span>mid<b id="deep-b"><i id="deep-i">I</i></b><template id="nested-tpl"><em id="nested-em">N</em></template>');
  assert.equal(tpl.nextSibling.id, 'outside');
  assert.equal(tpl.previousSibling, null);
  assertLinkage(doc);

  // Move a template child into the document body via content view: linkage & id index update.
  const moved = tpl.content.querySelector('#inner-span');
  tpl.content.removeChild(moved);
  assert.equal(tpl.childNodes.includes(moved), false);
  doc.body.appendChild(moved);
  assert.equal(moved.parentNode, doc.body);
  assert.equal(moved.ownerDocument, doc);
  assert.equal(doc.getElementById('inner-span'), moved);
  assert.equal(doc.querySelectorAll('.inside').length, 1);
  assertLinkage(doc);
});

test('innerHTML on elements inside the built document matches createDocument + innerHTML baseline', () => {
  const doc = buildDocumentFromHtml('<html><head><title>T</title></head><body><div id="host"></div><template id="t"></template></body></html>');
  const host = doc.getElementById('host');
  const fragHtml = 'lead<span data-a="1">A</span><svg viewBox="0 0 5 5"><rect width="2"/></svg><br>tail<custom-el x="1">c</custom-el>';

  const baseDoc = createDocument();
  baseDoc.body.innerHTML = fragHtml;
  host.innerHTML = fragHtml;
  assert.equal(host.innerHTML, baseDoc.body.innerHTML);
  assert.deepEqual(childKinds(host), childKinds(baseDoc.body));
  assert.equal(host.textContent, baseDoc.body.textContent);

  const tpl = doc.getElementById('t');
  tpl.innerHTML = '<b id="tb">bold</b>text';
  assert.equal(tpl.childNodes.length, 2);
  assert.equal(tpl.content.childNodes, tpl.childNodes);
  assert.equal(doc.getElementById('tb'), null, 'innerHTML template content remains inert to doc id index');
  assert.equal(tpl.querySelector('#tb').textContent, 'bold');
  assertLinkage(doc);
});

test('html/head/body skeleton merging preserves sibling order of out-of-html nodes and never nests wrappers', () => {
  const doc = buildDocumentFromHtml(
    'lead<span id="s0">0</span>'
      + '<html lang="en" data-h="1"><head><title>Title</title></head>'
      + '<body id="b1" class="body-cls"><span id="s1">1</span></body>'
      + '<head><meta name="m" content="c"></head>'
      + '<span id="s-between">between</span>'
      + '</html><span id="s2">2</span>',
  );

  assert.equal(doc.documentElement.getAttribute('lang'), 'en');
  assert.equal(doc.documentElement.getAttribute('data-h'), '1');
  assert.deepEqual(childKinds(doc.head), ['TITLE', 'META']);
  assert.equal(doc.head.querySelector('title').textContent, 'Title');
  assert.equal(doc.head.querySelector('meta').getAttribute('content'), 'c');

  assert.equal(doc.body.getAttribute('id'), 'b1');
  assert.equal(doc.body.getAttribute('class'), 'body-cls');
  assert.deepEqual(
    doc.body.childNodes.map((n) => (n.nodeType === 3 ? `#text(${n.data})` : `#${n.id || n.nodeName}`)),
    ['#text(lead)', '#s0', '#s1', '#s-between', '#s2'],
  );
  assert.deepEqual(
    doc.body.childNodes.map((n) => (n.nodeType === 3 ? n.data : n.textContent)),
    ['lead', '0', '1', 'between', '2'],
  );
  for (const bad of doc.querySelectorAll('body body, body head, html head body')) {
    throw new Error(`unexpected nested wrapper found: ${bad.outerHTML}`);
  }
  assert.equal(doc.querySelector('body > body'), null);
  assert.equal(doc.querySelector('body > head'), null);
  assert.equal(doc.querySelector('head > head'), null);
  assertLinkage(doc);
});

test('repeated top-level body/head wrappers merge in encounter order and attributes never become non-strings', () => {
  const doc = buildDocumentFromHtml(
    '<head data-head="first" data-dup="a"><meta charset="utf-8"></head>'
      + '<body data-body="one"><p id="p1">one</p></body>'
      + '<head data-head="second" data-extra="e"><style>.x{color:red}</style></head>'
      + '<body data-body="two" class="second-body"><p id="p2">two</p></body>',
  );
  assert.equal(doc.head.getAttribute('data-head'), 'first', 'first wrapper attribute wins');
  assert.equal(doc.head.getAttribute('data-extra'), 'e');
  assert.equal(doc.body.getAttribute('data-body'), 'one');
  assert.equal(doc.body.getAttribute('class'), 'second-body');
  assert.deepEqual(childKinds(doc.head), ['META', 'STYLE']);
  assert.deepEqual(childKinds(doc.body), ['P', 'P']);
  assert.equal(doc.getElementById('p1').textContent, 'one');
  assert.equal(doc.getElementById('p2').textContent, 'two');
  assert.equal(doc.getElementById('p2').parentNode, doc.body);
  assertLinkage(doc);
});

test('unknown custom element names, hyphenated/underscore names, boolean and numeric attrs never throw and stay strings', () => {
  assert.doesNotThrow(() => {
    const doc = buildDocumentFromHtml(
      '<my-widget enabled data-count="0" data-empty="">w</my-widget>'
        + '<foo_bar data-foo_bar="1">u</foo_bar><x-1>one</x-1><x2-y3 a=b>C</x2-y3>',
    );
    assertLinkage(doc);
    assert.deepEqual(childKinds(doc.body), ['MY-WIDGET', 'FOO_BAR', 'X-1', 'X2-Y3']);
    const [w, u, one, two] = doc.body.childNodes;
    assert.equal(w.getAttribute('enabled'), '');
    assert.equal(w.getAttribute('data-count'), '0');
    assert.equal(w.getAttribute('data-empty'), '');
    assert.equal(u.getAttribute('data-foo_bar'), '1');
    assert.equal(two.getAttribute('a'), 'b');
    assert.equal(one.textContent, 'one');
  });
});

test('duplicate ids in regular tree follow tree order in getElementById; template ids stay excluded', () => {
  const doc = buildDocumentFromHtml(
    '<template><div id="dup">in-tpl</div></template><div id="dup" data-pos="1">first</div><span id="dup" data-pos="2">second</span>',
  );
  const found = doc.getElementById('dup');
  assert.equal(found.tagName, 'DIV');
  assert.equal(found.getAttribute('data-pos'), '1');
  assert.equal(found.parentNode, doc.body);
  assertLinkage(doc);
});
