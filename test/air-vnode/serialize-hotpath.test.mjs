import test from 'node:test';
import assert from 'node:assert/strict';
import { escapeText, escapeAttr, serializeNode, serializeInner, decodeEntities } from '../../src/air-vnode/serialize.mjs';

// HOT03 oracle: chained replace over the full string; the slice/chunk
// scanner in serialize.mjs must stay byte-identical to this on every input.
function oracleText(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\u00a0/g, '&nbsp;');
}
function oracleAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/\u00a0/g, '&nbsp;');
}

const TEXT_CORPUS = [
  '', 'plain', 'hello world', 'a<b', '<', '>', '&', '\u00a0', '&amp;', '&lt;',
  'a&b<c>d\u00a0e&f', '<>&<>&', '\u00a0\u00a0a\u00a0', 'a\u00a0', 'x & y < z > w',
  'line1\nline2\t"quoted" \'single\'', 'emoji \u{1F600} & <tag>', '中文 & <b>标签</b>',
  '<script>alert("x")</script>', '&'.repeat(12), 'a&'.repeat(50) + '<b>' + 'c\u00a0'.repeat(30),
  '\uD83D\uDE00&\uD83D\uDE00<\uD83D\uDE00>', 'z'.repeat(200) + '&' + 'y'.repeat(200),
];
const ATTR_CORPUS = [
  '', 'plain', 'class="a b"', "it's", 'x"y', 'x"y&z\u00a0', '"', '&', '\u00a0',
  'a&b"c\u00a0d', '<<>>', '\\backslash"', 'url(a&b=c)', '<tag attr="v">&',
  'emoji \u{1F600}"&', 'q"'.repeat(40) + '&'.repeat(11), 'p'.repeat(150) + '\u00a0' + 'q'.repeat(150),
];

function attrEl(tagName, attrs, childNodes) {
  return { nodeType: 1, tagName, _attrs: new Map(attrs), childNodes };
}

test('escapeText matches the chained-replace oracle across the corpus', () => {
  for (const s of TEXT_CORPUS) {
    assert.equal(escapeText(s), oracleText(s), `escapeText(${JSON.stringify(s)})`);
  }
});

test('escapeAttr matches the chained-replace oracle and keeps angle brackets literal', () => {
  for (const s of ATTR_CORPUS) {
    assert.equal(escapeAttr(s), oracleAttr(s), `escapeAttr(${JSON.stringify(s)})`);
  }
  assert.equal(escapeAttr('<a href="x">&</a>'), '<a href=&quot;x&quot;>&amp;</a>');
  assert.equal(escapeText('"stay" \'literal\''), '"stay" \'literal\'');
});

test('escape helpers coerce input once per call (no shared cache state)', () => {
  assert.equal(escapeText(123), '123');
  assert.equal(escapeText(null), 'null');
  assert.equal(escapeText(undefined), 'undefined');
  assert.equal(escapeAttr(42), '42');
  let n = 0;
  const flaky = { toString: () => (n++ === 0 ? 'a<b' : 'c&d') };
  assert.equal(escapeText(flaky), 'a&lt;b');
  assert.equal(escapeText(flaky), 'c&amp;d');
  assert.equal(escapeText(flaky), 'c&amp;d');
});

test('repeated calls and returned strings do not pollute later results', () => {
  const inputs = ['a&b<c>\u00a0', 'plain', 'x"y&\u00a0', '&amp;'];
  const firstPass = inputs.map((s) => [escapeText(s), escapeAttr(s)]);
  for (let round = 0; round < 25; round++) {
    for (let i = 0; i < inputs.length; i++) {
      const [t, a] = [escapeText(inputs[i]), escapeAttr(inputs[i])];
      assert.equal(t, firstPass[i][0]);
      assert.equal(a, firstPass[i][1]);
      assert.equal(t, oracleText(inputs[i]));
      assert.equal(a, oracleAttr(inputs[i]));
    }
    // Interleave serialization between escapes so any module-level state
    // leak (regex lastIndex, cached buffer, etc.) would surface here.
    const el = attrEl('DIV', [['title', 'a&b"c']], [{ nodeType: 3, data: '<x>&\u00a0' }]);
    assert.equal(serializeNode(el), '<div title="a&amp;b&quot;c">&lt;x&gt;&amp;&nbsp;</div>');
  }
  // Escaped strings are fresh primitives; the source input is never mutated.
  const src = 'a&b<c>';
  const out = escapeText(src);
  assert.equal(src, 'a&b<c>');
  assert.equal(out, 'a&amp;b&lt;c&gt;');
  assert.notEqual(out, src);
});

test('serializeNode: attributes via _attrs Map and via getAttributeNames fallback match', () => {
  const mapEl = attrEl('DIV', [['class', 'a b'], ['title', 'x"&y'], ['data-n', '']], []);
  assert.equal(serializeNode(mapEl), '<div class="a b" title="x&quot;&amp;y" data-n=""></div>');
  const fallbackEl = {
    nodeType: 1,
    tagName: 'DIV',
    _attrs: null,
    getAttributeNames: () => ['class', 'title', 'data-n'],
    getAttribute: (name) => ({ class: 'a b', title: 'x"&y', 'data-n': '' })[name],
    childNodes: [],
  };
  assert.equal(serializeNode(fallbackEl), serializeNode(mapEl));
  const noChildKey = { nodeType: 1, tagName: 'SPAN', _attrs: new Map([['id', 's']]) };
  assert.equal(serializeNode(noChildKey), '<span id="s"></span>');
});

test('serializeNode: void, rawtext, RCDATA, CDATA, comment, fragments, SVG', () => {
  assert.equal(serializeNode({ nodeType: 1, tagName: 'BR' }), '<br>');
  assert.equal(serializeNode(attrEl('BR', [['class', 'x']], [{ nodeType: 3, data: 'y' }])), '<br class="x">y</br>');
  const script = attrEl('SCRIPT', [['type', 'text/javascript']], [{ nodeType: 3, data: 'if (a < b && c > d) x();' }]);
  assert.equal(serializeNode(script), '<script type="text/javascript">if (a < b && c > d) x();</script>');
  assert.equal(serializeInner(script), 'if (a < b && c > d) x();');
  const textarea = attrEl('TEXTAREA', [], [{ nodeType: 3, data: 'a<b>&\u00a0' }]);
  assert.equal(serializeNode(textarea), '<textarea>a&lt;b&gt;&amp;&nbsp;</textarea>');
  // A text child consults its raw-text parent when serialized directly.
  const textChild = { nodeType: 3, data: '<raw>&' };
  textChild.parentNode = script;
  assert.equal(serializeNode(textChild), '<raw>&');
  const normalText = { nodeType: 3, data: '<raw>&', parentNode: { nodeType: 1, _tagLower: 'div', _svgNamespace: false } };
  assert.equal(serializeNode(normalText), '&lt;raw&gt;&amp;');
  assert.equal(serializeNode({ nodeType: 4, data: 'x<y' }), '<![CDATA[x<y]]>');
  assert.equal(serializeNode({ nodeType: 8, data: ' c ' }), '<!-- c -->');
  assert.equal(serializeNode({ nodeType: 11, childNodes: [{ nodeType: 3, data: 'a&b' }, { nodeType: 1, tagName: 'I' }] }), 'a&amp;b<i></i>');
  assert.equal(serializeNode(null), '');
  assert.equal(serializeInner(null), '');
  const svgRect = { nodeType: 1, tagName: 'RECT', _tagLower: 'rect', _svgNamespace: true, _attrs: new Map([['viewbox', '0 0 1 1']]), childNodes: [] };
  assert.equal(serializeNode(svgRect), '<rect viewBox="0 0 1 1"></rect>');
  assert.equal(serializeInner(attrEl('DIV', [], [{ nodeType: 3, data: 'a&b' }])), 'a&amp;b');
});

// Reference serializer for the corpus below: independent of serializeChildren /
// serializeAttrs (uses the public escape helpers directly), so it pins the
// hot-path inline child handling and the plain-Map forEach attribute walk.
function refChildren(node, rawText) {
  const kids = node.childNodes;
  if (!kids || !kids.length) return '';
  let out = '';
  for (const c of kids) {
    if (c.nodeType === 3) {
      out += rawText || isRefRawTextParent(c) ? String(c.data ?? '') : escapeText(c.data ?? '');
    } else if (c.nodeType === 4) {
      out += rawText || isRefRawTextParent(c) ? String(c.data ?? '') : '<![CDATA[' + (c.data ?? '') + ']]>';
    } else if (c.nodeType === 8) {
      out += '<!--' + (c.data ?? '') + '-->';
    } else if (c.nodeType === 1) {
      out += refElement(c);
    } else if (c.nodeType === 11 || c.nodeType === 9) {
      out += refChildren(c, false);
    }
  }
  return out;
}
function isRefRawTextParent(textNode) {
  const p = textNode.parentNode;
  if (!p || p.nodeType !== 1 || p._svgNamespace === true) return false;
  const t = String(p._tagLower || p.tagName || '').toLowerCase();
  return t === 'script' || t === 'style';
}
function refElement(el) {
  const isSvg = el._svgNamespace === true;
  const tagLower = String(el._tagLower || el.tagName || 'div').toLowerCase();
  const tag = tagLower;
  let attrs = '';
  const entries = el._attrs && typeof el._attrs.entries === 'function'
    ? [...el._attrs.entries()]
    : (typeof el.getAttributeNames === 'function' ? el.getAttributeNames().map((n) => [n, el.getAttribute(n)]) : []);
  for (const [name, value] of entries) attrs += ' ' + String(name).toLowerCase() + '="' + escapeAttr(value ?? '') + '"';
  const raw = !isSvg && (tagLower === 'script' || tagLower === 'style');
  const kids = el.childNodes;
  const inner = refChildren(el, raw);
  if (!isSvg && ['br', 'img', 'input'].includes(tagLower) && !(kids && kids.length)) return `<${tag}${attrs}>`;
  return `<${tag}${attrs}>${inner}</${tag}>`;
}

test('serializeChildren inlines text/CDATA under the serialized node and matches reference', () => {
  const script = attrEl('SCRIPT', [], [{ nodeType: 3, data: 'a < b && c' }, { nodeType: 4, data: 'x&y' }]);
  const normal = attrEl('DIV', [['id', 'n']], [
    { nodeType: 3, data: 'a&b<c>\u00a0' },
    { nodeType: 4, data: 'cd&ata' },
    { nodeType: 8, data: 'note' },
    attrEl('SPAN', [['class', 'k']], [{ nodeType: 3, data: 'x>y' }]),
    { nodeType: 11, childNodes: [{ nodeType: 3, data: 'frag&' }, attrEl('I', [], [])] },
  ]);
  for (const el of [script, normal, attrEl('TEXTAREA', [], [{ nodeType: 3, data: 'a<b>&\u00a0' }])]) {
    assert.equal(serializeNode(el), refElement(el));
    for (const c of el.childNodes) if (c.parentNode === undefined) c.parentNode = el;
    assert.equal(serializeNode(el), refElement(el));
  }
  // A text child whose parentNode points at a different raw-text element must
  // still take the serializeNode round trip and print verbatim.
  const stray = { nodeType: 3, data: '<raw>&', parentNode: script };
  const holder = attrEl('DIV', [], [stray]);
  assert.equal(serializeNode(holder), '<div><raw>&</div>');
  assert.equal(serializeInner(holder), '<raw>&');
  assert.equal(serializeNode(stray), '<raw>&');
  // A text child whose parentNode is the serialized non-raw parent escapes.
  const selfParent = { nodeType: 3, data: '<x>&' };
  const div = attrEl('DIV', [], [selfParent]);
  selfParent.parentNode = div;
  assert.equal(serializeNode(div), '<div>&lt;x&gt;&amp;</div>');
  assert.equal(serializeNode(selfParent), '&lt;x&gt;&amp;');
  // Detached (no parentNode) text/CDATA children.
  assert.equal(serializeNode(attrEl('P', [], [{ nodeType: 3, data: 'a&b' }, { nodeType: 4, data: 'c<d' }])), '<p>a&amp;b<![CDATA[c<d]]></p>');
});

test('serializeAttrs: plain Map forEach path matches Map subclass and custom iterable paths', () => {
  const pairs = [['class', 'a b'], ['title', 'x"&y\u00a0'], ['data-n', ''], ['ID', 'up']];
  const plain = attrEl('DIV', pairs, []);
  class SubMap extends Map {
    forEach() { throw new Error('subclass forEach must not be used'); }
  }
  const sub = { nodeType: 1, tagName: 'DIV', _attrs: new SubMap(pairs), childNodes: [] };
  const custom = { nodeType: 1, tagName: 'DIV', _attrs: { entries: () => pairs[Symbol.iterator](), [Symbol.iterator]: () => pairs[Symbol.iterator]() }, childNodes: [] };
  const expected = '<div class="a b" title="x&quot;&amp;y&nbsp;" data-n="" id="up"></div>';
  assert.equal(serializeNode(plain), expected);
  assert.equal(serializeNode(sub), expected);
  assert.equal(serializeNode(custom), expected);
  const svg = { nodeType: 1, tagName: 'RECT', _tagLower: 'rect', _svgNamespace: true, _attrs: new Map([['viewbox', '0 0 1 1'], ['preserveaspectratio', 'none']]), childNodes: [] };
  assert.equal(serializeNode(svg), '<rect viewBox="0 0 1 1" preserveAspectRatio="none"></rect>');
  assert.equal(serializeNode({ nodeType: 1, tagName: 'IMG', _attrs: new Map([['src', 'a&b']]) }), '<img src="a&amp;b">');
  assert.equal(serializeNode({ nodeType: 1, tagName: 'BR', childNodes: undefined }), '<br>');
});

test('decodeEntities named lookup handles semicolon, unknown and prototype-key names', () => {
  assert.equal(decodeEntities('&amp;&lt;&gt;&quot;&nbsp;&copy;'), '&<>"\u00a0\u00a9');
  assert.equal(decodeEntities('&bogusname; &constructor; &toString; &hasOwnProperty;'), '&bogusname; &constructor; &toString; &hasOwnProperty;');
  assert.equal(decodeEntities('&amp&lt'), '&<');
  assert.equal(decodeEntities('&notit;'), '\u00acit;');
  assert.equal(decodeEntities('&notit;', { inAttribute: true }), '&notit;');
  assert.equal(decodeEntities('&#38;&#x26;'), '&&');
});
