/**
 * M32 vnode-hotpath-opt: semantics-preserving allocation/scan reductions in
 * air-vnode creation-adjacent reads (children/childElementCount/textContent/
 * innerHTML), class attribute writes, selector matching (structural pseudos,
 * class compound, streaming queryAll) and class-list tokenisation.
 * Each test pins the observable contract the optimisation must keep (dirty
 * masks, node identity, serialization, selector results) so reverting any
 * shortcut turns the suite red. No behavior change is intended.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { parseClassList, validateClassToken } from '../../src/air-vnode/helpers.mjs';

// ---- parseClassList / validateClassToken (manual scan) ----

test('M32 parseClassList keeps split+dedup semantics on ASCII whitespace', () => {
  assert.deepEqual(parseClassList('a b c'), ['a', 'b', 'c']);
  assert.deepEqual(parseClassList('  a   b  a  '), ['a', 'b']);
  assert.deepEqual(parseClassList(''), []);
  assert.deepEqual(parseClassList('   '), []);
  assert.deepEqual(parseClassList(null), []);
  assert.deepEqual(parseClassList(undefined), []);
  assert.deepEqual(parseClassList('a\tb\nc\rd\fe'), ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(parseClassList('a b'), ['a b'], 'NBSP stays inside token');
  assert.deepEqual(parseClassList('x'), ['x']);
  assert.notEqual(parseClassList('a b'), parseClassList('a b'), 'fresh array per call');
});

test('M32 validateClassToken rejects each ASCII whitespace kind, keeps NBSP', () => {
  assert.equal(validateClassToken('ok-token_1'), 'ok-token_1');
  assert.equal(validateClassToken('a b'), 'a b');
  for (const bad of ['a b', 'a\tb', 'a\nb', 'a\rb', 'a\fb', ' a', 'a ']) {
    assert.throws(() => validateClassToken(bad), TypeError, JSON.stringify(bad));
  }
  assert.throws(() => validateClassToken(''), TypeError);
});

// ---- children / childElementCount ----

test('M32 children and childElementCount filter element children only', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  el.innerHTML = '<span>a</span> txt <span class="x">b</span><!--c--><br>tail';
  assert.deepEqual([...el.children].map((e) => e.tagName), ['SPAN', 'SPAN', 'BR']);
  assert.equal(el.childElementCount, 3);
  assert.equal(el.firstElementChild.tagName, 'SPAN');
  assert.equal(el.lastElementChild.tagName, 'BR');
  assert.equal(el.children[1], el.childNodes[2]);
  // Snapshot semantics preserved: mutating the returned list does not touch the tree.
  const list = el.children;
  list.push(el);
  assert.equal(el.childNodes.length, 6);
  assert.equal(el.children.length, 3);
});

test('M32 children on fragment and empty element', () => {
  const doc = createVirtualDocument();
  const frag = doc.createDocumentFragment();
  const i = doc.createElement('i');
  frag.append(i, 'text');
  assert.equal(frag.children.length, 1);
  assert.equal(frag.childElementCount, 1);
  assert.equal(frag.children[0], i);
  const empty = doc.createElement('div');
  assert.equal(empty.children.length, 0);
  assert.equal(empty.childElementCount, 0);
  assert.equal(empty.firstElementChild, null);
  assert.equal(empty.lastElementChild, null);
});

// ---- textContent read ----

test('M32 textContent read concatenates nested text in document order', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  el.innerHTML = '<span>a</span> txt <span class="x">b</span><!--c--><br>tail';
  assert.equal(el.textContent, 'a txt btail');
  assert.equal(el.innerHTML, '<span>a</span> txt <span class="x">b</span><!--c--><br>tail');
  const deep = doc.createElement('div');
  deep.innerHTML = '<span>1<span>2<span>3</span>4</span>5</span>6';
  assert.equal(deep.textContent, '123456');
  const frag = doc.createDocumentFragment();
  frag.append(doc.createElement('i'), 't');
  assert.equal(frag.textContent, 't');
  const empty = doc.createElement('div');
  assert.equal(empty.textContent, '');
  empty.textContent = 'hi';
  assert.equal(empty.textContent, 'hi');
  assert.equal(empty.childNodes[0].nodeType, 3);
});

test('M32 textContent single-text-child read returns the text data', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.textContent = 'solo';
  assert.equal(el.textContent, 'solo');
  el.textContent = '';
  assert.equal(el.textContent, '');
  assert.equal(el.childNodes.length, 0);
});

// ---- innerHTML / serializeChildren ----

test('M32 innerHTML and outerHTML round-trip with raw-text parents verbatim', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  el.innerHTML = '<span>a</span> txt <span class="x">b</span><!--c--><br>';
  assert.equal(el.innerHTML, '<span>a</span> txt <span class="x">b</span><!--c--><br>');
  assert.equal(el.outerHTML, '<div><span>a</span> txt <span class="x">b</span><!--c--><br></div>');
  const sc = doc.createElement('script');
  sc.textContent = 'if(a<b){x&&y}';
  assert.equal(sc.outerHTML, '<script>if(a<b){x&&y}</script>');
  assert.equal(sc.innerHTML, 'if(a<b){x&&y}');
  const st = doc.createElement('style');
  st.textContent = 'a>b{color:red}';
  assert.equal(st.outerHTML, '<style>a>b{color:red}</style>');
});

// ---- class attribute writes ----

test('M32 setAttribute class keeps normalization and CLASS|ATTR dirty masks', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  doc.flushDirtyBatch({ notify: false });
  el.setAttribute('class', '  a  b a\tc  ');
  assert.equal(el.getAttribute('class'), 'a b c');
  assert.equal(el.className, 'a b c');
  assert.deepEqual([...el.classList], ['a', 'b', 'c']);
  let rec = doc.flushDirtyBatch({ notify: false }).find((r) => r.node === el);
  assert.ok(rec && (rec.mask & DIRTY.CLASS) !== 0 && (rec.mask & DIRTY.ATTR) !== 0);
  // Byte-identical rewrite: same normalization result, same dirty shape.
  el.setAttribute('class', 'a b c');
  assert.equal(el.getAttribute('class'), 'a b c');
  rec = doc.flushDirtyBatch({ notify: false }).find((r) => r.node === el);
  assert.ok(rec && (rec.mask & DIRTY.CLASS) !== 0 && (rec.mask & DIRTY.ATTR) !== 0);
  // Whitespace-only difference still normalizes the stored attribute.
  el.setAttribute('class', ' a  b c ');
  assert.equal(el.getAttribute('class'), 'a b c');
  assert.equal(el.classList.contains('b'), true);
  // Empty class keeps the attribute present (browser semantics).
  el.setAttribute('class', '');
  assert.equal(el.getAttribute('class'), '');
  assert.equal(el.hasAttribute('class'), true);
  assert.equal(el.className, '');
  el.classList.add('x');
  assert.equal(el.getAttribute('class'), 'x');
  el.removeAttribute('class');
  assert.equal(el.getAttribute('class'), null);
  assert.equal(el.className, '');
  assert.equal(el.hasAttribute('class'), false);
});

test('M32 className write keeps normalization (incl. same-value rewrite)', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  el.className = '  a   b  a  ';
  assert.equal(el.className, 'a b');
  assert.equal(el.getAttribute('class'), 'a b');
  doc.flushDirtyBatch({ notify: false });
  el.className = 'a b';
  assert.equal(el.getAttribute('class'), 'a b');
  const rec = doc.flushDirtyBatch({ notify: false }).find((r) => r.node === el);
  assert.ok(rec && (rec.mask & DIRTY.CLASS) !== 0);
});

// ---- structural pseudos (count scans) ----

test('M32 structural pseudos count element siblings without text nodes', () => {
  const doc = createVirtualDocument();
  const s2 = doc.createElement('div');
  doc.body.appendChild(s2);
  s2.innerHTML = '<i>1</i>mid<b>2</b><i>3</i><b>4</b>';
  assert.deepEqual(s2.querySelectorAll(':nth-child(2)').map((e) => e.tagName + e.textContent), ['B2']);
  assert.deepEqual(s2.querySelectorAll(':nth-last-child(1)').map((e) => e.tagName + e.textContent), ['B4']);
  assert.deepEqual(s2.querySelectorAll('i:nth-of-type(2)').map((e) => e.textContent), ['3']);
  assert.deepEqual(s2.querySelectorAll(':first-child').map((e) => e.tagName), ['I']);
  assert.equal(s2.querySelectorAll(':only-child').length, 0);
  assert.deepEqual([...s2.children].map((e) => e.matches(':nth-child(odd)')), [true, false, true, false]);
  assert.deepEqual([...s2.children].map((e) => e.matches(':nth-child(even)')), [false, true, false, true]);
  assert.deepEqual([...s2.children].map((e) => e.matches(':nth-last-child(1)')), [false, false, false, true]);
  assert.deepEqual(s2.querySelectorAll(':nth-child(2 of i)').map((e) => e.textContent), ['3']);
  assert.deepEqual(s2.querySelectorAll(':nth-of-type(2 of i)').map((e) => e.textContent), ['3']);
});

test('M32 structural pseudos on parentless and single-child elements', () => {
  const doc = createVirtualDocument();
  const lone = doc.createElement('div');
  assert.equal(lone.matches(':first-child'), true);
  assert.equal(lone.matches(':nth-child(1)'), true);
  assert.equal(lone.matches(':nth-child(2)'), false);
  assert.equal(lone.matches(':last-child'), true);
  assert.equal(lone.matches(':only-child'), true);
  assert.equal(lone.matches(':nth-last-child(1)'), true);
  assert.equal(lone.matches(':first-of-type'), true);
  assert.equal(lone.matches(':only-of-type'), true);
  assert.equal(lone.matches(':nth-of-type(1)'), true);
  assert.equal(lone.matches(':nth-last-of-type(1)'), true);
  const only = doc.createElement('div');
  only.innerHTML = '<b>x</b>';
  const b = only.querySelector('b');
  assert.equal(b.matches(':only-child'), true);
  assert.equal(b.matches(':only-of-type'), true);
  assert.equal(b.matches(':last-child'), true);
  assert.equal(b.matches(':nth-last-child(1)'), true);
});

// ---- class compound matching ----

test('M32 class compound matching uses token membership (deduped storage)', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  el.setAttribute('class', '  x   y  x ');
  assert.equal(el.matches('.x.y'), true);
  assert.equal(el.matches('.x.z'), false);
  assert.equal(el.matches('div.x'), true);
  assert.equal(el.matches('.y'), true);
  el.classList.remove('y');
  assert.equal(el.matches('.x.y'), false);
  assert.equal(el.matches('.x'), true);
});

// ---- streaming queryAll ----

test('M32 querySelectorAll keeps document order and template inertness', () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  host.innerHTML = '<template><span class="t">inside</span></template><span class="t">outside</span>';
  assert.deepEqual(host.querySelectorAll('.t').map((e) => e.textContent), ['outside']);
  assert.deepEqual(host.querySelectorAll('*').map((e) => e.tagName), ['TEMPLATE', 'SPAN']);
  assert.equal(host.querySelector('.t').textContent, 'outside');
  const tpl = host.querySelector('template');
  assert.deepEqual(tpl.querySelectorAll('.t').map((e) => e.textContent), ['inside']);
  assert.deepEqual(tpl.content.querySelectorAll('.t').map((e) => e.textContent), ['inside']);
  assert.deepEqual(doc.querySelectorAll('.t').map((e) => e.textContent), ['outside']);
  assert.equal(doc.querySelectorAll('html,head,body').length, 3);
});

test('M32 querySelectorAll order matches collectElements pre-order on deep tree', () => {
  const doc = createVirtualDocument();
  const root = doc.createElement('div');
  doc.body.appendChild(root);
  root.innerHTML = '<ul><li>1</li><li>2<ul><li>3</li></ul></li><li>4</li></ul>';
  assert.deepEqual(root.querySelectorAll('li').map((e) => e.firstChild.data), ['1', '2', '3', '4']);
  assert.equal(root.querySelector('li').firstChild.data, '1');
  assert.equal(root.querySelector('.nomatch'), null);
  assert.equal(root.querySelectorAll('.nomatch').length, 0);
});
