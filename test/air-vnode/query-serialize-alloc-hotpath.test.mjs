import test from 'node:test';
import assert from 'node:assert/strict';
import { escapeText, escapeAttr, serializeNode, serializeInner } from '../../src/air-vnode/serialize.mjs';
import { parseComplexSelector, parseSelectorGroup, compileSelector, clearSelectorCache } from '../../src/air-vnode/query.mjs';

test('HOTB11 escapeText/escapeAttr pure-string memo keeps oracle verdicts', () => {
  assert.equal(escapeText('plain'), 'plain');
  assert.equal(escapeText('a&b<c>d\u00a0e'), 'a&amp;b&lt;c&gt;d&nbsp;e');
  assert.equal(escapeText('&amp;'), '&amp;amp;');
  assert.equal(escapeAttr('x"y&z\u00a0w<'), 'x&quot;y&amp;z&nbsp;w<');
  assert.equal(escapeAttr('no-special > here'), 'no-special > here');
  // repeated calls hit the memo and stay identical
  for (let i = 0; i < 3; i++) {
    assert.equal(escapeText('repeat&<>\u00a0'), 'repeat&amp;&lt;&gt;&nbsp;');
    assert.equal(escapeAttr('repeat"&\u00a0'), 'repeat&quot;&amp;&nbsp;');
  }
  // long inputs skip the memo path but keep correctness
  const long = 'a&b'.repeat(100);
  assert.equal(escapeText(long), 'a&amp;b'.repeat(100));
  assert.equal(escapeAttr(long), 'a&amp;b'.repeat(100));
  // memo overflow (clear-on-full) never corrupts later results
  for (let i = 0; i < 700; i++) {
    assert.equal(escapeText(`k${i}&v`), `k${i}&amp;v`);
    assert.equal(escapeAttr(`k${i}"v`), `k${i}&quot;v`);
  }
  assert.equal(escapeText('k0&v'), 'k0&amp;v');
});

test('HOTB11 serializeNode/serializeInner still round-trip attrs, text and rawtext', () => {
  const attrs = new Map([['class', 'a&b'], ['title', 'q"t']]);
  const text = { nodeType: 3, data: 'x<y>&\u00a0' };
  const el = { nodeType: 1, _tagLower: 'div', _attrs: attrs, childNodes: [text] };
  assert.equal(serializeNode(el), '<div class="a&amp;b" title="q&quot;t">x&lt;y&gt;&amp;&nbsp;</div>');
  assert.equal(serializeInner(el), 'x&lt;y&gt;&amp;&nbsp;');
  const script = { nodeType: 1, _tagLower: 'script', childNodes: [{ nodeType: 3, data: 'a&b<c>' }] };
  assert.equal(serializeNode(script), '<script>a&b<c></script>');
  const br = { nodeType: 1, _tagLower: 'br', childNodes: [] };
  assert.equal(serializeNode(br), '<br>');
});

test('HOTB11 selector tokenizer charCode scan matches whitespace/combinator semantics', () => {
  const ws = parseComplexSelector('div\t.a\n.b');
  assert.equal(ws.length, 3);
  assert.deepEqual(ws.map((p) => p.combinator), [null, ' ', ' ']);
  assert.equal(ws[1].compound.classes[0], 'a');
  assert.equal(ws[2].compound.classes[0], 'b');
  // non-ASCII whitespace (NBSP U+00A0) still splits compounds via the \s fallback
  const nbsp = parseComplexSelector('div\u00a0span');
  assert.equal(nbsp.length, 2);
  assert.equal(nbsp[1].combinator, ' ');
  assert.equal(nbsp[1].compound.tag.toLowerCase(), 'span');
  // combinators > + ~ and attributes with quotes/brackets are untouched
  const comb = parseComplexSelector('a>b+c~d');
  assert.deepEqual(comb.map((p) => p.combinator), [null, '>', '+', '~']);
  const attr = parseComplexSelector('[title="a > b"] > span');
  assert.equal(attr.length, 2);
  assert.equal(attr[1].combinator, '>');
  assert.equal(attr[0].compound.attrs[0].name, 'title');
  const paren = parseComplexSelector(':is(a > b) .c');
  assert.equal(paren.length, 2);
  assert.equal(paren[1].combinator, ' ');
  // syntax errors still raised on bad combinator placement
  assert.throws(() => parseComplexSelector('> .a'), /must not start with combinator/);
  assert.throws(() => parseComplexSelector('.a >> .b'), /duplicate combinator/);
  assert.throws(() => parseComplexSelector('.a >'), /ends with a combinator/);
  // parse group + compile cache still behave
  const g = parseSelectorGroup('div > .a, span');
  assert.equal(g.length, 2);
  const c1 = compileSelector('#only');
  assert.deepEqual(c1.idList, ['only']);
  assert.equal(compileSelector('#only'), c1);
  clearSelectorCache();
});
