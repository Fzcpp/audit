/**
 * M63 vnode-hotpath-opt-round2: semantics-preserving hot-path reductions
 * layered on M32. Each test pins the observable contract the optimisation
 * must keep (result identity/order, template inertness, dirty-batch copy
 * isolation, animation self-heal) so reverting any shortcut turns red.
 * No behavior change is intended.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualDocument, DIRTY } from '../../src/air-vnode/index.mjs';
import { parseClassTokenList } from '../../src/air-vnode/helpers.mjs';

// ---- parseClassTokenList ----
test('M63 parseClassTokenList splits on ASCII whitespace and dedupes', () => {
  assert.deepEqual(parseClassTokenList('a b c'), ['a', 'b', 'c']);
  assert.deepEqual(parseClassTokenList('  a   b  a  '), ['a', 'b'], 'dedup (predicate-identical)');
  assert.deepEqual(parseClassTokenList(''), []);
  assert.deepEqual(parseClassTokenList('   '), []);
  assert.deepEqual(parseClassTokenList(null), []);
  assert.deepEqual(parseClassTokenList(undefined), []);
  assert.deepEqual(parseClassTokenList('a\tb\nc\rd\fe'), ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(parseClassTokenList('a b'), ['a b'], 'NBSP stays inside token');
  assert.deepEqual(parseClassTokenList('a a b b'), ['a', 'b']);
  assert.notEqual(parseClassTokenList('a b'), parseClassTokenList('a b'), 'fresh array per call');
});

// ---- getElementsByTagName (streaming + _tagLower) ----
test('M63 getElementsByTagName matches tag case-insensitively, keeps order', () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  host.innerHTML = '<span>a</span><SPAN>b</SPAN><div><span>c</span></div>';
  assert.deepEqual(host.getElementsByTagName('span').map((e) => e.textContent), ['a', 'b', 'c']);
  assert.deepEqual(host.getElementsByTagName('SPAN').map((e) => e.textContent), ['a', 'b', 'c']);
  assert.deepEqual(host.getElementsByTagName('SpAn').map((e) => e.textContent), ['a', 'b', 'c']);
  assert.equal(host.getElementsByTagName('*').length, 4);
  assert.equal(host.getElementsByTagName('missing').length, 0);
  // Snapshot semantics: returned list is detached from later tree edits.
  const list = host.getElementsByTagName('span');
  host.innerHTML = '<span>only</span>';
  assert.equal(list.length, 3);
  assert.equal(host.getElementsByTagName('span').length, 1);
});

test('M63 document getElementsByTagName includes html/head/body', () => {
  const doc = createVirtualDocument();
  assert.equal(doc.getElementsByTagName('*').length >= 3, true);
  assert.equal(doc.getElementsByTagName('body')[0], doc.body);
  assert.equal(doc.getElementsByTagName('head').length, 1);
  assert.equal(doc.getElementsByTagName('html').length, 1);
});

test('M63 getElementsByTagName template inertness preserved', () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  host.innerHTML = '<template><span class="t">inside</span></template><span class="t">outside</span>';
  assert.deepEqual(host.getElementsByTagName('span').map((e) => e.textContent), ['outside']);
  assert.deepEqual(host.getElementsByTagName('*').map((e) => e.tagName), ['TEMPLATE', 'SPAN']);
  const tpl = host.querySelector('template');
  assert.deepEqual(tpl.getElementsByTagName('span').map((e) => e.textContent), ['inside']);
  assert.deepEqual(tpl.content.getElementsByTagName('span').map((e) => e.textContent), ['inside']);
  assert.deepEqual(doc.getElementsByTagName('span').map((e) => e.textContent), ['outside']);
});

// ---- getElementsByClassName (streaming + _cls) ----
test('M63 getElementsByClassName requires every token, dedupes repeats', () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  host.innerHTML = '<span class="a b">1</span><span class="a">2</span><span class="b a c">3</span>';
  assert.deepEqual(host.getElementsByClassName('a').map((e) => e.textContent), ['1', '2', '3']);
  assert.deepEqual(host.getElementsByClassName('a b').map((e) => e.textContent), ['1', '3']);
  assert.deepEqual(host.getElementsByClassName('b a').map((e) => e.textContent), ['1', '3']);
  assert.deepEqual(host.getElementsByClassName('a a').map((e) => e.textContent), ['1', '2', '3'], 'repeated token is same predicate');
  assert.deepEqual(host.getElementsByClassName('  a\t b  ').map((e) => e.textContent), ['1', '3']);
  assert.equal(host.getElementsByClassName('').length, 0);
  assert.equal(host.getElementsByClassName('   ').length, 0);
  assert.equal(host.getElementsByClassName('missing').length, 0);
  // Single-token live classList changes are reflected on the next call.
  host.children[1].classList.add('b');
  assert.deepEqual(host.getElementsByClassName('a b').map((e) => e.textContent), ['1', '2', '3']);
});

test('M63 getElementsByClassName keeps NBSP inside token', () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const el = doc.createElement('span');
  el.setAttribute('class', 'a b');
  host.appendChild(el);
  assert.equal(host.getElementsByClassName('a b').length, 1);
  assert.equal(host.getElementsByClassName('a').length, 0);
  assert.equal(host.getElementsByClassName('b').length, 0);
});

test('M63 document/fragment getElementsByClassName scope rules', () => {
  const doc = createVirtualDocument();
  const frag = doc.createDocumentFragment();
  const s = doc.createElement('span');
  s.className = 'q';
  frag.appendChild(s);
  assert.equal(frag.getElementsByClassName('q').length, 1);
  assert.equal(doc.getElementsByClassName('q').length, 0, 'detached fragment not in document');
  doc.body.appendChild(s);
  assert.equal(doc.getElementsByClassName('q').length, 1);
});

// ---- getElementsByName / NS / element collections ----
test('M63 getElementsByName matches name attribute exactly', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<input name="n1"><input name="n1"><input name="n2"><span name="n1">s</span>';
  const list = doc.getElementsByName('n1');
  assert.equal(list.length, 3);
  assert.equal(list[0].tagName, 'INPUT');
  assert.equal(list.namedItem('n1'), list[0]);
  assert.equal(doc.getElementsByName('missing').length, 0);
  assert.equal(doc.getElementsByName('').length, 0);
});

test('M63 getElementsByTagNameNS filters namespace and local name', () => {
  const doc = createVirtualDocument();
  const SVG = 'http://www.w3.org/2000/svg';
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  host.innerHTML = '<svg><rect></rect><linearGradient></linearGradient></svg><span>x</span>';
  const svg = host.querySelector('svg');
  assert.equal(svg.getElementsByTagNameNS(SVG, 'rect').length, 1);
  assert.equal(svg.getElementsByTagNameNS(SVG, 'RECT').length, 1, 'local match is case-insensitive');
  assert.equal(svg.getElementsByTagNameNS(SVG, '*').length, 2);
  assert.equal(host.getElementsByTagNameNS('http://www.w3.org/1999/xhtml', 'span').length, 1);
  assert.equal(host.getElementsByTagNameNS(null, 'linearGradient').length, 1);
  assert.equal(host.getElementsByTagNameNS('http://example.invalid/ns', '*').length, 0);
  assert.equal(doc.getElementsByTagNameNS(SVG, '*').length, 3, 'svg root + rect + linearGradient');
});

test('M63 document element collections (forms/images/links/anchors/scripts)', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<form></form><img src="x"><a href="h" name="an">L</a><area href="h2"><script></' + 'script>';
  assert.equal(doc.forms.length, 1);
  assert.equal(doc.images.length, 1);
  assert.equal(doc.links.length, 2);
  assert.equal(doc.anchors.length, 1);
  assert.equal(doc.scripts.length, 1);
  assert.equal(doc.embeds.length, 0);
  assert.equal(doc.applets.length, 0);
  // Template-contained images stay inert for document collections.
  doc.body.innerHTML = '<template><img src="y"></template><img src="z">';
  assert.equal(doc.images.length, 1);
  assert.equal(doc.images[0].getAttribute('src'), 'z');
});

// ---- ~= attribute matcher (manual token scan) ----
test('M63 [attr~=tok] token matching matches split semantics', () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  host.innerHTML = '<span class="a b c">1</span><span class="ab">2</span><span class="a b">3</span><span lang="en-US">4</span>';
  assert.deepEqual(host.querySelectorAll('[class~=b]').map((e) => e.textContent), ['1']);
  assert.deepEqual(host.querySelectorAll('[class~=a]').map((e) => e.textContent), ['1'], 'NBSP token differs from a');
  assert.deepEqual(host.querySelectorAll('[lang~=en-US]').map((e) => e.textContent), ['4']);
  assert.equal(host.querySelectorAll('[class~="a b"]').length, 0, 'expected with whitespace never matches');
  assert.equal(host.querySelectorAll('[class~=""]').length, 0);
  const el = host.children[0];
  assert.equal(el.matches('[class~=c]'), true);
  assert.equal(el.matches('[class~=missing]'), false);
  assert.equal(el.matches('[class~=a]'), true);
});

// ---- queryOne bare-tag fast path ----
test('M63 querySelector bare tag returns first in document order', () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  host.innerHTML = '<div><span>deep</span></div><span>shallow</span>';
  assert.equal(host.querySelector('span').textContent, 'deep');
  assert.equal(host.querySelector('*').tagName, 'DIV', 'wildcard first element child');
  assert.equal(host.querySelector('missing'), null);
  // Root-exclusive: host itself is a div but element query excludes self.
  assert.equal(host.querySelector('div').textContent, 'deep');
  // Document scope includes the root element.
  assert.equal(doc.querySelector('html'), doc.documentElement);
  assert.equal(doc.querySelector('body'), doc.body);
  // Non-bare selectors still go through the general path.
  assert.equal(host.querySelector('span:first-child').textContent, 'deep');
  assert.equal(host.querySelector('div span').textContent, 'deep');
});

// ---- flushDirtyBatch copy loop ----
test('M63 flushDirtyBatch returns detached copies in first-appearance order', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  doc.flushDirtyBatch({ notify: false });
  el.setAttribute('data-x', '1');
  el.classList.add('y');
  const batch = doc.flushDirtyBatch({ notify: false });
  const rec = batch.find((r) => r.node === el);
  assert.ok(rec && (rec.mask & DIRTY.ATTR) !== 0);
  assert.ok((rec.mask & DIRTY.CLASS) !== 0);
  // Mutating the returned record must not reach the internal queue.
  rec.mask = 0;
  assert.equal(doc.hasPendingDirty(), false, 'queue already drained');
  el.setAttribute('data-z', '2');
  const batch2 = doc.flushDirtyBatch({ notify: false });
  const rec2 = batch2.find((r) => r.node === el);
  assert.ok(rec2 && (rec2.mask & DIRTY.ATTR) !== 0, 'fresh batch unaffected by prior mutation');
  assert.notEqual(rec2, rec);
});

// ---- WAAPI getAnimations (element + document) ----
test('M63 getAnimations filters idle and keeps document self-heal', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  const anim = el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 700 });
  assert.equal(el.getAnimations().length, 1);
  assert.equal(el.getAnimations()[0], anim);
  assert.equal(doc.getAnimations().length, 1);
  assert.equal(doc.getAnimations()[0], anim);
  // Self-heal: clearing the element list still resolves via the document
  // registry (existing contract), and document list stays consistent.
  el._animations = [];
  assert.equal(el.getAnimations().length, 1, 'self-heal via _animations registry');
  assert.equal(el.getAnimations()[0], anim);
  anim.cancel();
  assert.equal(el.getAnimations().length, 0);
  assert.equal(doc.getAnimations().length, 0);
  const bare = doc.createElement('div');
  assert.deepEqual(bare.getAnimations(), []);
  assert.deepEqual(doc.getAnimations(), []);
});
