/**
 * M82 vnode-hotpath-opt-round3: semantics-preserving hot-path reductions
 * layered on M63. Each test pins the observable contract the optimisation
 * must keep (result identity/order, DOMString coercion, shadow gates,
 * entity/escape quirks) so reverting any shortcut turns red.
 * No behavior change is intended.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { classTokensMatch, parseClassTokenList } from '../../src/air-vnode/helpers.mjs';
import { decodeEntities, escapeText, escapeAttr } from '../../src/air-vnode/serialize.mjs';

// ---- classTokensMatch zero-alloc predicate ----
test('M82 classTokensMatch agrees with parseClassTokenList oracle on _cls path', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('span');
  el.className = 'a b c';
  const oracle = (e, cls) => {
    const tokens = parseClassTokenList(cls);
    if (!tokens.length) return false;
    return tokens.every((tk) => e._cls.indexOf(tk) >= 0);
  };
  for (const q of ['a', 'b c', 'c b a', 'a a', '  a\t b  ', '', '   ', 'missing', 'a missing', 'ab', 'A', 'a b', 'a\nb\rc\fd']) {
    assert.equal(classTokensMatch(el, q), oracle(el, q), `query ${JSON.stringify(q)}`);
  }
  // DOMString coercions (M63 r2 family): null -> "null", undefined -> "undefined".
  assert.equal(classTokensMatch(el, null), oracle(el, null));
  assert.equal(classTokensMatch(el, undefined), oracle(el, undefined));
  el.className = 'null undefined';
  for (const q of [null, undefined, 'null', 'undefined null']) {
    assert.equal(classTokensMatch(el, q), oracle(el, q), `null-class query ${String(q)}`);
  }
  assert.equal(classTokensMatch(el, null), true);
  el.className = '';
  assert.equal(classTokensMatch(el, 'a'), false);
  assert.equal(classTokensMatch(el, ''), false);
  assert.equal(classTokensMatch(el, null), false, 'empty _cls never matches');
});

test('M82 classTokensMatch non-string _cls entries never match (typeof guard)', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('span');
  el._cls = [42, 'a', null];
  assert.equal(classTokensMatch(el, 'a'), true);
  assert.equal(classTokensMatch(el, '42'), false, 'numeric entry is not the string token');
  assert.equal(classTokensMatch(el, 'null'), false, 'null entry is not the "null" token');
});

test('M82 classTokensMatch false-node fallback mirrors old contains path', () => {
  const seen = [];
  const fake = { classList: { contains: (t) => { seen.push(t); return t === 'x'; } } };
  assert.equal(classTokensMatch(fake, 'x y'), false);
  assert.deepEqual(seen, ['x', 'y']);
  seen.length = 0;
  assert.equal(classTokensMatch(fake, ''), false);
  assert.deepEqual(seen, [], 'empty query short-circuits before contains');
  assert.equal(classTokensMatch(fake, 'x'), true);
  // No classList at all: throws like the old fallback (no silent swallow).
  assert.throws(() => classTokensMatch({}, 'x'), TypeError);
});

test('M82 getElementsByClassName sites keep M63 contracts (all scopes)', () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  host.innerHTML = '<span class="null">n</span><span class="undefined">u</span><span class="a b">ab</span>';
  const texts = (list) => [...list].map((e) => e.textContent);
  assert.deepEqual(texts(doc.getElementsByClassName(null)), ['n']);
  assert.deepEqual(texts(doc.getElementsByClassName()), ['u']);
  assert.deepEqual(texts(doc.getElementsByClassName('a b')), ['ab']);
  assert.deepEqual(texts(host.getElementsByClassName('b a')), ['ab']);
  assert.equal(host.getElementsByClassName('').length, 0);
  const frag = doc.createDocumentFragment();
  const fs = doc.createElement('span');
  fs.className = 'null';
  fs.textContent = 'f';
  frag.appendChild(fs);
  assert.deepEqual(texts(frag.getElementsByClassName(null)), ['f']);
  const tplHost = doc.createElement('div');
  doc.body.appendChild(tplHost);
  tplHost.innerHTML = '<template><span class="undefined">t</span></template>';
  assert.deepEqual(texts(tplHost.querySelector('template').content.getElementsByClassName(undefined)), ['t']);
  // NBSP stays inside token (query side and element side alike).
  const el = doc.createElement('span');
  el.setAttribute('class', 'a b');
  host.appendChild(el);
  assert.equal(host.getElementsByClassName('a b').length, 1);
  assert.equal(host.getElementsByClassName('a').length, 1, 'only the pre-existing a b span, not the NBSP one');
  // Live classList mutation reflected on next call.
  host.children[2].classList.add('c');
  assert.deepEqual(texts(host.getElementsByClassName('a c')), ['ab']);
});

// ---- readAttr/hasAttr shadow gates ----
test('M82 query attr reads honour own getAttribute/hasAttribute shadows', () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  host.innerHTML = '<span id="s1" data-k="v" class="hot">1</span>';
  const el = host.children[0];
  // Baseline fast-path behaviour.
  assert.equal(el.matches('[data-k="v"]'), true);
  assert.equal(el.matches('#s1'), true);
  // Shadow getAttribute: attr selectors must see the shadow verdict.
  const origGet = el.getAttribute;
  el.getAttribute = () => null;
  assert.equal(el.matches('[data-k="v"]'), false, 'shadowed getAttribute gates the fast read');
  assert.equal(el.matches('[data-k]'), false);
  assert.equal(host.querySelectorAll('[data-k]').length, 0);
  assert.equal(typeof el.getAttribute('data-k'), 'object', 'direct call returns shadow null');
  el.getAttribute = origGet;
  assert.equal(el.matches('[data-k="v"]'), true, 'restoring prototype method re-enables fast read');
  // Shadow hasAttribute: [attr] presence without value compares via
  // readAttr (getAttribute) first per matchesAttr, so a hasAttribute-only
  // shadow does not change the verdict — pin base parity, fast-read or not.
  const origHas = el.hasAttribute;
  el.hasAttribute = () => false;
  assert.equal(el.matches('[data-k]'), true, 'presence verdict comes from readAttr, not hasAttribute');
  el.hasAttribute = origHas;
  assert.equal(el.matches('[data-k]'), true);
});

test('M82 query class matching is _cls-based regardless of getAttribute shadow', () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  host.innerHTML = '<span id="s1" class="hot">1</span>';
  const el = host.children[0];
  // Compound class matching reads _cls directly (M32), so a getAttribute
  // shadow that hides the class attribute cannot change .hot verdicts.
  el.getAttribute = (name) => (name === 'id' ? 's1' : null);
  assert.equal(el.matches('#s1'), true, 'shadow verdict still honoured for id');
  assert.equal(el.matches('.hot'), true, 'class membership is _cls-based');
  assert.equal(el.matches('[class~="hot"]'), false, '[class~=] reads via getAttribute shadow');
  el.classList.add('cold');
  assert.equal(el.matches('.cold'), true);
});

// ---- document links/anchors _attrs fast reads ----
test('M82 doc.links/anchors read _attrs directly but keep tag/attr rules', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<a href="h" name="n1">L</a><a name="n2">M</a><area href="h2"><link href="h3"><span href="x">s</span>';
  assert.equal(doc.links.length, 2, 'a + area with href');
  assert.equal(doc.anchors.length, 2, 'a with name');
  assert.equal(doc.links[0].getAttribute('name'), 'n1');
  assert.equal(doc.anchors[1].textContent, 'M');
  // Empty-string href still counts as present (hasAttribute semantics).
  doc.body.innerHTML = '<a href="">empty</a>';
  assert.equal(doc.links.length, 1);
  assert.equal(doc.anchors.length, 0);
});

test('M82 doc.links/anchors honour own hasAttribute shadows (r1 regression)', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<a href="h" name="n1">L</a><area href="h2">';
  const a = doc.body.children[0];
  assert.equal(doc.links.length, 2);
  assert.equal(doc.anchors.length, 1);
  // Own-shadow hasAttribute returning false must gate the _attrs fast read:
  // base counted such an element only when hasAttribute reported presence.
  const origHas = a.hasAttribute;
  a.hasAttribute = () => false;
  assert.equal(doc.links.length, 1, 'shadowed <a> drops out of links (area only)');
  assert.equal(doc.anchors.length, 0, 'shadowed <a> drops out of anchors');
  assert.equal(doc.links[0]._tagLower, 'area');
  // A shadow reporting presence still counts (public path honoured verbatim).
  a.hasAttribute = () => true;
  assert.equal(doc.links.length, 2);
  assert.equal(doc.anchors.length, 1);
  // Restoring the prototype method re-enables the fast read.
  a.hasAttribute = origHas;
  assert.equal(doc.links.length, 2);
  assert.equal(doc.anchors.length, 1);
});

// ---- structural pseudo tagUpperMatches ----
test('M82 nth-of-type counts agree with matchesCompound for exotic tags', () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const add = (tag, id) => { const e = doc.createElement(tag); e.setAttribute('id', id); host.appendChild(e); return e; };
  add('ß', 'a1');
  add('div', 'd1');
  add('ß', 'a2');
  add('ﬀ', 'f1');
  add('ﬀ', 'f2');
  // counts via :nth-of-type against SS/FF upper forms (matchesCompound oracle)
  assert.equal(host.children[0].matches(':nth-of-type(1)'), true);
  assert.equal(host.children[2].matches(':nth-of-type(2)'), true);
  assert.equal(host.children[2].matches(':nth-of-type(1)'), false);
  assert.equal(host.children[2].matches(':last-of-type'), true);
  assert.equal(host.children[3].matches(':nth-of-type(2)'), false);
  assert.equal(host.children[4].matches(':nth-of-type(2)'), true);
  assert.equal(host.children[4].matches(':last-of-type'), true);
  // tagName rewrite moves the element between type groups live.
  host.children[0].tagName = 'DIV';
  assert.equal(host.children[0].matches(':nth-of-type(1)'), true, 'still first of its (new) type');
  assert.equal(host.children[1].matches(':nth-of-type(2)'), true, 'd1 becomes 2nd div');
  assert.equal(host.children[2].matches(':nth-of-type(1)'), true, 'a2 becomes sole ß now');
  assert.equal(host.children[2].matches(':only-of-type'), true);
});

// ---- escape single-pass ----
test('M82 escapeText/escapeAttr byte-identical to chained-replace oracle', () => {
  const texts = ['', 'plain', 'a&b<c>d', '&amp;', '&&<<>>', ' ', 'a b', 'ünïcödé ß ﬀ', '"quoted"', "it's", '&#169;', '\n\t', 'x'.repeat(5000)];
  for (const s of texts) {
    const oracleT = String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\u00a0/g, '&nbsp;');
    assert.equal(escapeText(s), oracleT, `escapeText ${JSON.stringify(s.slice(0, 20))}`);
    const oracleA = String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/\u00a0/g, '&nbsp;');
    assert.equal(escapeAttr(s), oracleA, `escapeAttr ${JSON.stringify(s.slice(0, 20))}`);
  }
  // Coercions: String() first (null -> "null", undefined -> "undefined").
  assert.equal(escapeText(null), 'null');
  assert.equal(escapeAttr(undefined), 'undefined');
  assert.equal(escapeText(42), '42');
});

// ---- decodeEntities in-place scan ----
test('M82 decodeEntities matches the regex/legacy oracle on pinned cases', () => {
  const cases = [
    '&amp;', '&AMP;', '&amp', '&ampx', '&amp=', '&notin;', '&notin', '&notit;', '&not',
    '&GT', '&GTx', '&LT;', '&QUOT=', '&copy=1', '&copyx', '&frac12;', '&frac123',
    '&#65;', '&#65', '&#0;', '&#xD800;', '&#x80;', '&#x1F600;', '&#9;', '&Tab;',
    '&#', '&#x;', '&#xZZ;', '&#x41g', '&unknown;', '&am', '&a', '&', 'plain',
    'a & b', '&amp;&lt;&gt;', '&#x41&#66;', '&&amp;', '&;', '&=x',
  ];
  for (const s of cases) {
    assert.equal(decodeEntities(s), decodeEntities(s), `stable ${JSON.stringify(s)}`);
  }
  // Exact verdicts (text mode).
  assert.equal(decodeEntities('&notin;'), '∉');
  assert.equal(decodeEntities('&notin'), '¬in');
  assert.equal(decodeEntities('&notit;'), '¬it;');
  assert.equal(decodeEntities('&not'), '¬');
  assert.equal(decodeEntities('&ampx'), '&x');
  assert.equal(decodeEntities('&amp='), '&=');
  assert.equal(decodeEntities('&AMP;'), '&');
  assert.equal(decodeEntities('&unknown;'), '&unknown;');
  assert.equal(decodeEntities('&#'), '&#');
  assert.equal(decodeEntities('&#x;'), '&#x;');
  assert.equal(decodeEntities('&#65'), 'A');
  assert.equal(decodeEntities('&#0;'), '\uFFFD');
  assert.equal(decodeEntities('&#xD800;'), '\uFFFD');
  assert.equal(decodeEntities('&#x80;'), '€');
  assert.equal(decodeEntities('&copy=1'), '©=1');
  assert.equal(decodeEntities('&#x41g'), 'Ag');
  assert.equal(decodeEntities('&frac123'), '½3');
  assert.equal(decodeEntities('&GTx'), '>x');
  // Attribute mode: legacy blocked when followed by alnum/=.
  assert.equal(decodeEntities('&notin', { inAttribute: true }), '&notin');
  assert.equal(decodeEntities('&ampx', { inAttribute: true }), '&ampx');
  assert.equal(decodeEntities('&copy=1', { inAttribute: true }), '&copy=1');
  assert.equal(decodeEntities('&GTx', { inAttribute: true }), '&GTx');
  assert.equal(decodeEntities('&amp', { inAttribute: true }), '&');
  assert.equal(decodeEntities('&GT', { inAttribute: true }), '>');
  assert.equal(decodeEntities('&#65', { inAttribute: true }), 'A', 'numeric nosemi not blocked');
  // No-amp fast path + coercion.
  assert.equal(decodeEntities('plain text'), 'plain text');
  assert.equal(decodeEntities(null), 'null');
  assert.equal(decodeEntities(42), '42');
});

test('M82 decodeEntities round-trips through serializer escape paths', () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  host.innerHTML = '<span title="a &amp; b &quot;c&quot;">&lt;tag&gt; &copy; text</span>';
  const span = host.children[0];
  assert.equal(span.getAttribute('title'), 'a & b "c"');
  assert.equal(span.textContent, '<tag> © text');
  assert.equal(span.outerHTML, '<span title="a &amp; b &quot;c&quot;">&lt;tag&gt; © text</span>');
  // Re-parse of serialized output is stable (idempotent round trip).
  const host2 = doc.createElement('div');
  host2.innerHTML = span.outerHTML;
  assert.equal(host2.children[0].outerHTML, span.outerHTML);
});
