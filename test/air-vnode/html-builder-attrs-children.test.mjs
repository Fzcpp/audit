/**
 * M1358: html-builder attrs + children contract tests.
 * Pure Node, no DOM globals, no Chrome. Exercises buildDocumentFromHtml on
 * representative nested elements: exact tagName, attribute values (string
 * coercion of numeric/boolean/unquoted attributes), children count/order,
 * text-node preservation (including empty/whitespace handling), and
 * parent-child back-references (`parentNode`/`parentElement`; the module
 * maintains no `parent` alias). Also pins repeated/nested html/head/body
 * wrapper merging and stray-node placement.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { VirtualDocument } from '../../src/air-vnode/document.mjs';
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

function kinds(node) {
  return [...node.childNodes].map((n) => {
    if (n.nodeType === 3) return `#text(${n.data})`;
    if (n.nodeType === 8) return `#comment(${n.data})`;
    if (n.nodeType === 4) return `#cdata(${n.data})`;
    return n.nodeName + (n.id ? `#${n.id}` : '');
  });
}

function assertParentLinks(node, doc) {
  const expectedParent = node.nodeType === 1 && node._tagLower === 'template' ? node.content : node;
  for (const child of node.childNodes) {
    assert.equal(child.parentNode, expectedParent, 'parentNode back-reference');
    assert.equal(child.parent, undefined, 'module maintains no parent alias');
    assert.equal(child.ownerDocument, doc, 'ownerDocument');
    assertParentLinks(child, doc);
  }
}

test('representative nested element: exact tag, class/id/style/data-* attrs, mixed children', () => {
  const doc = buildDocumentFromHtml(
    '<div id="root" class="card active" style="color: red; margin-top: 2px" data-count="42" data-empty="" title="t">'
      + 'hello<span data-n="007">S</span>tail<br></div>',
  );
  assert.ok(doc instanceof VirtualDocument);
  const div = doc.body.firstChild;
  assert.equal(div.tagName, 'DIV');
  assert.equal(div.nodeName, 'DIV');
  assert.equal(div.localName, 'div');
  assert.equal(div.id, 'root');
  assert.equal(div.className, 'card active');
  assert.deepEqual([...div.classList], ['card', 'active']);
  assert.equal(div.classList.contains('active'), true);
  assert.equal(div.getAttribute('style'), 'color: red; margin-top: 2px');
  assert.equal(div.style.color, 'red');
  assert.equal(div.style.marginTop, '2px');
  assert.equal(div.getAttribute('data-count'), '42');
  assert.equal(div.dataset.count, '42');
  assert.equal(div.getAttribute('data-empty'), '');
  assert.equal(div.hasAttribute('data-empty'), true);
  assert.equal(div.getAttribute('title'), 't');
  assert.equal(div.getAttribute('data-absent'), null);
  assert.equal(div.hasAttribute('data-absent'), false);
  assert.deepEqual(div.getAttributeNames(), ['id', 'class', 'style', 'data-count', 'data-empty', 'title']);
  for (const [name, value] of div.attributes.entries()) {
    assert.equal(typeof value, 'string', `attribute ${name} must be a string`);
  }

  assert.deepEqual(kinds(div), ['#text(hello)', 'SPAN', '#text(tail)', 'BR']);
  assert.equal(div.childNodes.length, 4);
  const [text0, span, text1, br] = div.childNodes;
  assert.equal(text0.nodeType, 3);
  assert.equal(text0.data, 'hello');
  assert.equal(span.tagName, 'SPAN');
  assert.equal(span.getAttribute('data-n'), '007');
  assert.equal(typeof span.getAttribute('data-n'), 'string');
  assert.equal(span.textContent, 'S');
  assert.equal(text1.data, 'tail');
  assert.equal(br.childNodes.length, 0);
  assert.equal(text0.nextSibling, span);
  assert.equal(span.previousSibling, text0);
  assert.equal(span.nextSibling, text1);
  assert.equal(text1.previousSibling, span);
  assert.equal(br.previousSibling, text1);
  assert.equal(br.nextSibling, null);
  assert.equal(div.getElementById ? div.getElementById('root') : doc.getElementById('root'), div);
  assertParentLinks(doc.documentElement, doc);
});

test('deep nesting preserves tagName, children order, text and parent links at every level', () => {
  const doc = buildDocumentFromHtml(
    '<section id="s" data-level="1"><article class="post"><h2>Head</h2><p>one <b>bold</b> two</p><ul><li>a</li><li>b</li></ul></article></section>',
  );
  const section = doc.getElementById('s');
  assert.equal(section.tagName, 'SECTION');
  assert.equal(doc.body.firstChild, section);
  const article = section.firstChild;
  assert.equal(article.tagName, 'ARTICLE');
  assert.equal(article.className, 'post');
  assert.deepEqual(kinds(article), ['H2', 'P', 'UL']);
  const p = article.childNodes[1];
  assert.deepEqual(kinds(p), ['#text(one )', 'B', '#text( two)']);
  assert.equal(p.textContent, 'one bold two');
  const ul = article.childNodes[2];
  assert.deepEqual(ul.childNodes.map((li) => li.textContent), ['a', 'b']);
  assert.equal(ul.childNodes[1].previousSibling, ul.childNodes[0]);
  assert.equal(doc.querySelector('section > article.post > ul > li:last-child').textContent, 'b');
  assertParentLinks(doc.documentElement, doc);
});

test('numeric, float, boolean and unquoted attributes are string values', () => {
  const doc = buildDocumentFromHtml(
    '<div data-num=42 data-float="3.14" data-zero="0" data-lead="007" hidden tabindex="-1" data-exp="1e3">x</div>',
  );
  const div = doc.body.firstChild;
  const expected = {
    'data-num': '42',
    'data-float': '3.14',
    'data-zero': '0',
    'data-lead': '007',
    hidden: '',
    tabindex: '-1',
    'data-exp': '1e3',
  };
  for (const [name, value] of Object.entries(expected)) {
    assert.equal(div.getAttribute(name), value, name);
    assert.equal(typeof div.getAttribute(name), 'string', name);
    assert.equal(div.hasAttribute(name), true, name);
  }
  assert.equal(div.dataset.num, '42');
  assert.equal(div.dataset.float, '3.14');
  assert.equal(div.tabIndex, -1);
  assertParentLinks(doc.documentElement, doc);
});

test('setAttribute numeric / boolean / null coercion on a built element stays string-valued', () => {
  const doc = buildDocumentFromHtml('<div id="a">x</div>');
  const div = doc.body.firstChild;
  div.setAttribute('data-n', 42);
  assert.equal(div.getAttribute('data-n'), '42');
  assert.equal(typeof div.getAttribute('data-n'), 'string');
  div.setAttribute('data-f', 3.5);
  assert.equal(div.getAttribute('data-f'), '3.5');
  div.setAttribute('data-b', true);
  assert.equal(div.getAttribute('data-b'), 'true');
  div.setAttribute('data-null', null);
  assert.equal(div.getAttribute('data-null'), '');
  assert.equal(div.hasAttribute('data-null'), true);
  div.setAttribute('data-undef', undefined);
  assert.equal(div.getAttribute('data-undef'), '');
  div.dataset.count = 7;
  assert.equal(div.getAttribute('data-count'), '7');
  assert.equal(typeof div.getAttribute('data-count'), 'string');
});

test('tag and attribute names are case-normalized; first duplicate attribute wins', () => {
  const doc = buildDocumentFromHtml(
    '<DIV ID="first" id="second" CLASS="A" class="b" DaTa-X="1" data-x="2">T</DIV>',
  );
  const div = doc.body.firstChild;
  assert.equal(div.tagName, 'DIV');
  assert.equal(div.nodeName, 'DIV');
  assert.equal(div.localName, 'div');
  assert.equal(div.getAttribute('id'), 'first');
  assert.equal(div.getAttribute('ID'), 'first');
  assert.equal(div.getAttribute('class'), 'A');
  assert.equal(div.getAttribute('data-x'), '1');
  assert.equal(div.getAttribute('DATA-X'), '1');
  assert.deepEqual(div.getAttributeNames(), ['id', 'class', 'data-x']);
  assert.equal(div.textContent, 'T');
  assertParentLinks(doc.documentElement, doc);
});

test('text nodes are preserved verbatim; empty elements get no text child; whitespace is a text node', () => {
  const empty = buildDocumentFromHtml('<div id="e"></div>');
  assert.equal(empty.getElementById('e').childNodes.length, 0);

  const ws = buildDocumentFromHtml('<div id="w"> </div>');
  const w = ws.getElementById('w');
  assert.equal(w.childNodes.length, 1);
  assert.equal(w.childNodes[0].nodeType, 3);
  assert.equal(w.childNodes[0].data, ' ');

  const mixed = buildDocumentFromHtml('<div><span></span><span> </span>x</div>');
  const div = mixed.body.firstChild;
  assert.deepEqual(kinds(div), ['SPAN', 'SPAN', '#text(x)']);
  assert.equal(div.childNodes[0].childNodes.length, 0);
  assert.equal(div.childNodes[1].childNodes.length, 1);
  assert.equal(div.childNodes[1].childNodes[0].data, ' ');

  const bang = buildDocumentFromHtml('<div>&#0;</div>');
  const bangDiv = bang.body.firstChild;
  assert.equal(bangDiv.childNodes.length, 1);
  assert.equal(bangDiv.childNodes[0].data, '�');

  for (const doc of [empty, ws, mixed, bang]) assertParentLinks(doc.documentElement, doc);
});

test('entities decode in attribute values and text children', () => {
  const doc = buildDocumentFromHtml('<div title="a &quot;b&quot; &#65; &amp;">x &lt; y &#x42;</div>');
  const div = doc.body.firstChild;
  assert.equal(div.getAttribute('title'), 'a "b" A &');
  assert.equal(div.childNodes.length, 1);
  assert.equal(div.childNodes[0].data, 'x < y B');
  assertParentLinks(doc.documentElement, doc);
});

test('builder input coercion: nullish/empty keeps the skeleton; other values stringify to body text', () => {
  for (const input of [null, undefined, '', '   \n\t']) {
    const doc = buildDocumentFromHtml(input);
    assert.equal(doc.body.childNodes.length, 0, JSON.stringify(input));
    assert.equal(doc.head.childNodes.length, 0);
    assert.equal(doc.dirtyPendingCount, 0);
  }
  for (const [input, text] of [[42, '42'], [0, '0'], [false, 'false']]) {
    const doc = buildDocumentFromHtml(input);
    assert.equal(doc.body.textContent, text, String(input));
    assert.equal(doc.body.childNodes.length, 1);
    assert.equal(doc.body.childNodes[0].nodeType, 3);
    assert.equal(doc.body.childNodes[0].data, text);
    assert.equal(doc.dirtyPendingCount, 0);
  }
});

test('repeated html/head/body wrappers merge attributes first-wins and keep encounter order', () => {
  const doc = buildDocumentFromHtml(
    '<head data-head="first" data-dup="a"><meta charset="utf-8"></head>'
      + '<body data-body="one"><p id="p1">one</p></body>'
      + '<head data-head="second" data-extra="e"><style>.x{color:red}</style></head>'
      + '<body data-body="two" class="second-body"><p id="p2">two</p></body>',
  );
  assert.equal(doc.head.getAttribute('data-head'), 'first');
  assert.equal(doc.head.getAttribute('data-extra'), 'e');
  assert.equal(doc.body.getAttribute('data-body'), 'one');
  assert.equal(doc.body.getAttribute('class'), 'second-body');
  assert.deepEqual(kinds(doc.head), ['META', 'STYLE']);
  assert.deepEqual(kinds(doc.body), ['P#p1', 'P#p2']);
  assert.equal(doc.getElementById('p2').parentNode, doc.body);
  assert.equal(doc.querySelectorAll('html').length, 1);
  assert.equal(doc.querySelectorAll('head').length, 1);
  assert.equal(doc.querySelectorAll('body').length, 1);
  assertParentLinks(doc.documentElement, doc);
});

test('nested html/head/body wrappers unwrap into the singleton skeleton (no nested wrappers)', () => {
  const cases = [
    {
      label: 'head inside body',
      html: '<html><body><head data-h="inner"><title>T</title></head><p id="x">x</p></body></html>',
      headText: 'T',
      bodyIds: ['x'],
    },
    {
      label: 'body inside body',
      html: '<html><body><body class="inner" id="inner-body"><p id="x">x</p></body></body></html>',
      bodyIds: ['x'],
      check: (doc) => {
        assert.equal(doc.body.getAttribute('class'), 'inner');
        assert.equal(doc.body.id, 'inner-body');
        assert.equal(doc.getElementById('inner-body'), doc.body);
      },
    },
    {
      label: 'html inside html',
      html: '<html lang="outer"><html lang="inner" data-i="1"><body><p id="x">x</p></body></html></html>',
      bodyIds: ['x'],
      check: (doc) => {
        assert.equal(doc.documentElement.getAttribute('lang'), 'outer');
        assert.equal(doc.documentElement.getAttribute('data-i'), '1');
      },
    },
  ];
  for (const c of cases) {
    const doc = buildDocumentFromHtml(c.html);
    assert.equal(doc.querySelectorAll('html').length, 1, c.label);
    assert.equal(doc.querySelectorAll('head').length, 1, c.label);
    assert.equal(doc.querySelectorAll('body').length, 1, c.label);
    assert.equal(doc.querySelector('body > head'), null, c.label);
    assert.equal(doc.querySelector('body > body'), null, c.label);
    assert.equal(doc.querySelector('body > html'), null, c.label);
    assert.deepEqual(
      doc.body.childNodes.map((n) => (n.nodeType === 1 ? n.id : null)),
      c.bodyIds,
      c.label,
    );
    if (c.headText) assert.equal(doc.head.textContent, c.headText, c.label);
    if (c.check) c.check(doc);
    assertParentLinks(doc.documentElement, doc);
  }
});

test('stray nodes around wrappers join the body in document order; wrapper children stay in place', () => {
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
  assert.deepEqual(kinds(doc.head), ['TITLE', 'META']);
  assert.equal(doc.body.getAttribute('id'), 'b1');
  assert.equal(doc.body.getAttribute('class'), 'body-cls');
  assert.deepEqual(kinds(doc.body), ['#text(lead)', 'SPAN#s0', 'SPAN#s1', 'SPAN#s-between', 'SPAN#s2']);
  assert.equal(doc.getElementById('s1').parentElement, doc.body);
  assert.equal(doc.getElementById('s-between').parentNode, doc.body);
  assertParentLinks(doc.documentElement, doc);
});

test('whitespace directly under <html> lands in the body as text nodes', () => {
  const doc = buildDocumentFromHtml(
    '<html>\n<head><title>T</title></head>\n<body><p>x</p></body>\n</html>',
  );
  assert.deepEqual(kinds(doc.head), ['TITLE']);
  assert.deepEqual(kinds(doc.body), ['#text(\n)', '#text(\n)', 'P', '#text(\n)']);
  assert.equal(doc.documentElement.childNodes.length, 2);
  assert.equal(doc.documentElement.childNodes[0], doc.head);
  assert.equal(doc.documentElement.childNodes[1], doc.body);
  assertParentLinks(doc.documentElement, doc);
});

test('SVG <body>/<head> lookalikes and <template> content are not treated as document wrappers', () => {
  const doc = buildDocumentFromHtml('<svg><body>x</body><head>y</head></svg><p id="z">z</p>');
  const svg = doc.body.firstChild;
  assert.equal(svg.namespaceURI, 'http://www.w3.org/2000/svg');
  assert.equal(svg.childNodes[0].tagName, 'body');
  assert.equal(svg.childNodes[0].namespaceURI, 'http://www.w3.org/2000/svg');
  assert.equal(svg.childNodes[0].textContent, 'x');
  assert.equal(svg.childNodes[1].tagName, 'head');
  assert.equal(svg.childNodes[1].textContent, 'y');
  assert.equal(doc.head.childNodes.length, 0);
  assert.equal(doc.body.childNodes.length, 2);
  assertParentLinks(doc.documentElement, doc);

  const tplDoc = buildDocumentFromHtml('<template><body><p id="tp">x</p></body></template>');
  const tpl = tplDoc.body.firstChild;
  assert.equal(tpl.tagName, 'TEMPLATE');
  assert.equal(tplDoc.body.childNodes.length, 1);
  assert.equal(tplDoc.getElementById('tp'), null);
  assert.equal(tpl.querySelector('#tp')?.textContent, 'x');
  assertParentLinks(tplDoc.documentElement, tplDoc);
});

test('thousands-deep wrapper nesting unwraps without call-stack overflow (iterative collect)', { timeout: 120000 }, () => {
  const depth = 10000;
  const doc = buildDocumentFromHtml(
    '<body class="outer" data-d="1">'
      + '<body>'.repeat(depth - 2)
      + '<body class="inner" id="inner-body"><p id="deep">d</p>'
      + '</body>'.repeat(depth),
  );
  assert.equal(doc.querySelectorAll('body').length, 1);
  assert.equal(doc.querySelectorAll('head').length, 1);
  assert.equal(doc.querySelectorAll('html').length, 1);
  assert.equal(doc.body.getAttribute('class'), 'outer', 'first-wins through the whole nest');
  assert.equal(doc.body.getAttribute('data-d'), '1');
  assert.equal(doc.body.id, 'inner-body', 'deepest wrapper attrs still merge');
  assert.equal(doc.getElementById('deep').textContent, 'd');
  assert.equal(doc.getElementById('deep').parentNode, doc.body);
  assertParentLinks(doc.documentElement, doc);
});

test('mixed wrapper nesting: encounter-order sinks and first-wins attrs hold at depth', () => {
  const doc = buildDocumentFromHtml(
    '<html lang="outer"><body class="b1"><head data-h="h1"><title>T</title></head>'
      + '<p id="a">a</p><html data-mid="m"><body class="b2" id="b2"><p id="b">b</p>'
      + '<head><meta name="m2" content="2"></head></body></html>'
      + '<p id="c">c</p></body></html>',
  );
  assert.equal(doc.documentElement.getAttribute('lang'), 'outer');
  assert.equal(doc.documentElement.getAttribute('data-mid'), 'm');
  assert.equal(doc.body.getAttribute('class'), 'b1', 'outer body wins over nested body');
  assert.equal(doc.body.id, 'b2', 'missing attrs merge from nested body');
  assert.equal(doc.head.getAttribute('data-h'), 'h1');
  assert.deepEqual(kinds(doc.head), ['TITLE', 'META']);
  assert.deepEqual(doc.body.childNodes.map((n) => n.id), ['a', 'b', 'c']);
  assert.equal(doc.querySelectorAll('body').length, 1);
  assert.equal(doc.querySelectorAll('head').length, 1);
  assertParentLinks(doc.documentElement, doc);
});
