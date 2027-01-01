/**
 * M63 vnode-hotpath-opt-round2: semantics-preserving hot-path reductions
 * layered on M32. Each test pins the observable contract the optimisation
 * must keep (result identity/order, template inertness, dirty-batch copy
 * isolation, animation self-heal) so reverting any shortcut turns red.
 * No behavior change is intended.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { parseClassTokenList } from '../../src/air-vnode/helpers.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const previousInlineProvider = getInlineCoreAdapterProvider();
const v5CoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
  {},
);
const v5InlineAdapter = createInlineCoreAdapter({ exports: v5CoreInstance.exports, memory: v5CoreInstance.exports.memory });

before(() => {
  setInlineCoreAdapterProvider(v5InlineAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousInlineProvider);
});

// ---- parseClassTokenList ----
test('M63 parseClassTokenList splits on ASCII whitespace and dedupes', () => {
  assert.deepEqual(parseClassTokenList('a b c'), ['a', 'b', 'c']);
  assert.deepEqual(parseClassTokenList('  a   b  a  '), ['a', 'b'], 'dedup (predicate-identical)');
  assert.deepEqual(parseClassTokenList(''), []);
  assert.deepEqual(parseClassTokenList('   '), []);
  // M63 r2 (review P1-1): query-API DOMString conversion — null/undefined
  // stringify to literal tokens, matching base String(cls).split(...);
  // the null->'' setter guard of parseClassList must not leak in here.
  assert.deepEqual(parseClassTokenList(null), ['null']);
  assert.deepEqual(parseClassTokenList(undefined), ['undefined']);
  assert.deepEqual(parseClassTokenList(), ['undefined'], 'missing arg stringifies too');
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

test('M63 getElementsByClassName(null/undefined/no-arg) matches literal tokens (P1-1)', () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  host.innerHTML = '<span class="null">n</span><span class="undefined">u</span><span class="x">x</span>';
  const texts = (list) => [...list].map((e) => e.textContent);
  // Base parity: String(null)==='null' / String(undefined)==='undefined'.
  assert.deepEqual(texts(doc.getElementsByClassName(null)), ['n']);
  assert.deepEqual(texts(doc.getElementsByClassName(undefined)), ['u']);
  assert.deepEqual(texts(doc.getElementsByClassName()), ['u'], 'missing arg -> "undefined"');
  assert.deepEqual(texts(host.getElementsByClassName(null)), ['n']);
  assert.deepEqual(texts(host.getElementsByClassName(undefined)), ['u']);
  assert.deepEqual(texts(host.getElementsByClassName()), ['u']);
  const frag = doc.createDocumentFragment();
  const fs = doc.createElement('span');
  fs.className = 'null';
  fs.textContent = 'f';
  frag.appendChild(fs);
  assert.deepEqual(texts(frag.getElementsByClassName(null)), ['f']);
  assert.deepEqual(texts(frag.getElementsByClassName(undefined)), []);
  const tplHost = doc.createElement('div');
  doc.body.appendChild(tplHost);
  tplHost.innerHTML = '<template><span class="undefined">t</span></template>';
  assert.deepEqual(texts(tplHost.querySelector('template').content.getElementsByClassName(undefined)), ['t']);
  assert.deepEqual(texts(tplHost.querySelector('template').getElementsByClassName()), ['t']);
  // Ordinary string queries unchanged.
  assert.deepEqual(texts(host.getElementsByClassName('null')), ['n']);
  assert.deepEqual(texts(host.getElementsByClassName('undefined')), ['u']);
  assert.deepEqual(texts(host.getElementsByClassName('x')), ['x']);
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

// ---- exotic tag names / tagName rewrite (M63 r2, review P1-2) ----
test('M63 getElementsByTagName keeps base toUpperCase parity for non-ASCII tags (P1-2)', () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const add = (tag, id) => { const e = doc.createElement(tag); e.setAttribute('id', id); host.appendChild(e); return e; };
  add('ß', 'sharp-s');
  add('ﬀ', 'lig-ff');
  add('ſpan', 'long-span');
  add('ı', 'dotless-i');
  add('ſ', 'long-s');
  const ids = (list) => [...list].map((e) => e.getAttribute('id'));
  // Base compares String(tagName).toUpperCase() === String(arg).toUpperCase():
  // 'ß'->'SS', 'ﬀ'->'FF', 'ſ'->'S', 'ı'->'I' (length-changing expansions).
  assert.deepEqual(ids(doc.getElementsByTagName('ß')), ['sharp-s']);
  assert.deepEqual(ids(doc.getElementsByTagName('SS')), ['sharp-s']);
  assert.deepEqual(ids(doc.getElementsByTagName('ﬀ')), ['lig-ff']);
  assert.deepEqual(ids(doc.getElementsByTagName('FF')), ['lig-ff']);
  assert.deepEqual(ids(doc.getElementsByTagName('ſpan')), ['long-span']);
  assert.deepEqual(ids(doc.getElementsByTagName('span')), ['long-span']);
  assert.deepEqual(ids(doc.getElementsByTagName('SPAN')), ['long-span']);
  assert.deepEqual(ids(doc.getElementsByTagName('ı')), ['dotless-i']);
  assert.deepEqual(ids(doc.getElementsByTagName('I')), ['dotless-i']);
  assert.deepEqual(ids(doc.getElementsByTagName('ſ')), ['long-s']);
  assert.deepEqual(ids(doc.getElementsByTagName('S')), ['long-s']);
  assert.deepEqual(ids(host.getElementsByTagName('SS')), ['sharp-s']);
  // Bare-tag querySelector fast path agrees with matchesCompound.
  assert.equal(host.querySelector('SS').getAttribute('id'), 'sharp-s');
  assert.equal(host.querySelector('FF').getAttribute('id'), 'lig-ff');
  assert.equal(host.querySelector('span').getAttribute('id'), 'long-span');
  assert.equal(host.querySelector('I').getAttribute('id'), 'dotless-i');
  assert.equal(host.querySelector('S').getAttribute('id'), 'long-s');
  assert.equal(host.querySelector('SS'), host.querySelectorAll('SS')[0]);
  assert.equal(host.querySelectorAll('span').length, 1);
  // Non-ASCII tag selectors are syntax errors in this engine (base parity:
  // parseCompound only accepts [a-zA-Z] tag starts) — pin, don't fix here.
  assert.throws(() => host.querySelector('ß'), /unsupported selector syntax/);
  assert.throws(() => host.querySelector('ſpan'), /unsupported selector syntax/);
  // Fragment + template-content scopes take the same path.
  const frag = doc.createDocumentFragment();
  const fe = doc.createElement('ﬀ'); fe.setAttribute('id', 'frag-ff'); frag.appendChild(fe);
  assert.deepEqual(ids(frag.getElementsByTagName('FF')), ['frag-ff']);
  assert.equal(frag.querySelector('FF').getAttribute('id'), 'frag-ff');
  const tplHost = doc.createElement('div');
  doc.body.appendChild(tplHost);
  const tpl = doc.createElement('template');
  tplHost.appendChild(tpl);
  const te = doc.createElement('ßspan'); te.setAttribute('id', 'tpl-sharp-span'); tpl.appendChild(te);
  assert.deepEqual(ids(tpl.content.getElementsByTagName('SSSPAN')), ['tpl-sharp-span']);
  assert.deepEqual(ids(tpl.getElementsByTagName('SSSPAN')), ['tpl-sharp-span']);
  assert.equal(tpl.content.querySelector('SSSPAN').getAttribute('id'), 'tpl-sharp-span');
  assert.deepEqual(ids(doc.getElementsByTagName('SSSPAN')), [], 'template inert at document scope');
});

test('M63 tagName rewrite is honoured by getElementsBy* and querySelector (P1-2)', () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const m = doc.createElement('div');
  m.setAttribute('id', 'mutated');
  host.appendChild(m);
  const ids = (list) => [...list].map((e) => e.getAttribute('id'));
  assert.deepEqual(ids(doc.getElementsByTagName('div')).filter(Boolean), ['mutated']);
  // tagName is a plain writable own property. On base, ALL THREE surfaces
  // read it live through toUpperCase: getElementsByTagName (nodes/document),
  // matchesCompound (query.mjs — el.tagName, NOT _tagLower), and therefore
  // bare-tag querySelector. The fast paths must agree with matches().
  m.tagName = 'SPAN';
  assert.deepEqual(ids(doc.getElementsByTagName('span')), ['mutated']);
  assert.deepEqual(ids(doc.getElementsByTagName('div')).filter(Boolean), []);
  assert.equal(host.querySelector('span'), m);
  assert.equal(host.querySelector('div'), null);
  assert.equal(m.matches('span'), true, 'base parity: matches reads live tagName');
  assert.equal(m.matches('div'), false, 'base parity: matches reads live tagName');
  // Rewrite back restores every surface.
  m.tagName = 'DIV';
  assert.deepEqual(ids(doc.getElementsByTagName('div')).filter(Boolean), ['mutated']);
  assert.deepEqual(ids(doc.getElementsByTagName('span')).filter(Boolean), []);
  assert.equal(host.querySelector('div'), m);
  assert.equal(m.matches('div'), true);
  // SVG-adopted exotic element: adoption rewrites tagName to the canonical
  // form; the stored upper must not go stale (base reads live tagName).
  const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
  doc.body.appendChild(svg);
  const odd = doc.createElement('ß');
  odd.setAttribute('id', 'adopted');
  svg.appendChild(odd);
  assert.deepEqual(ids(svg.getElementsByTagName('SS')), ['adopted']);
  assert.deepEqual(ids(doc.getElementsByTagName('SS')), ['adopted']);
  assert.equal([...svg.getElementsByTagNameNS('http://www.w3.org/2000/svg', '*')].includes(odd), true);
  // Cloned exotic element keeps base toUpperCase behaviour.
  const hostEl = doc.createElement('div');
  doc.body.appendChild(hostEl);
  const src = doc.createElement('ſpan');
  src.setAttribute('id', 'clone-src');
  hostEl.appendChild(src);
  const copy = src.cloneNode(false);
  copy.setAttribute('id', 'clone-copy');
  hostEl.appendChild(copy);
  assert.deepEqual(ids(hostEl.getElementsByTagName('span')), ['clone-src', 'clone-copy']);
  assert.equal(hostEl.querySelector('span'), src);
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
