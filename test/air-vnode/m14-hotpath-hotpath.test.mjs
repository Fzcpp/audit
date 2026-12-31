/**
 * M14 host-shim-hotpath: semantics-preserving hot-path reductions in
 * VirtualDocument writes (textContent single-text identity, attribute-key
 * fast path, classList.toggle single-index, style dynamic-value scan and
 * cssText no-op compare). Each test pins the observable contract the
 * optimisation must keep (dirty masks, node identity, serialization,
 * grammar pass-through) so removing the shortcut turns the suite red.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createVirtualDocument, DIRTY } from '../../src/air-vnode/index.mjs';
import { isValidLonghandValue, isDynamicDeclarationValue } from '../../src/air-vnode/style-grammar.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const previousProvider = getInlineCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)))),
  {},
);
const coreAdapter = createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });

before(() => {
  setInlineCoreAdapterProvider(coreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousProvider);
});

test('M14 textContent rewrite on a single text child preserves node identity and dirty masks', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  el.textContent = 'frame-0';
  doc.flushDirtyBatch({ notify: false });
  const textNode = el.childNodes[0];
  assert.equal(textNode.nodeType, 3);
  el.textContent = 'frame-1';
  assert.equal(el.childNodes[0], textNode, 'single-text rewrite keeps the same VText node');
  assert.equal(textNode.data, 'frame-1');
  assert.equal(el.textContent, 'frame-1');
  const batch = doc.flushDirtyBatch({ notify: false });
  const host = batch.find((r) => r.node === el);
  // M14 fast path keeps the old detach+insert record shape exactly: one host
  // record (TEXT|CHILD_LIST|REMOVE), no child TEXT record. Cross-document
  // prune counts (review-round2) depend on this shape.
  assert.ok(host && (host.mask & DIRTY.TEXT) !== 0 && (host.mask & DIRTY.CHILD_LIST) !== 0 && (host.mask & DIRTY.REMOVE) !== 0);
  assert.equal(batch.find((r) => r.node === textNode), undefined);
});

test('M14 textContent same-value rewrite is a no-op (no rebuild, no dirty)', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  el.textContent = 'stable';
  doc.flushDirtyBatch({ notify: false });
  const before = el.childNodes[0];
  el.textContent = 'stable';
  assert.equal(el.childNodes[0], before);
  assert.deepEqual(doc.flushDirtyBatch({ notify: false }), []);
});

test('M14 textContent empty write clears a single text child, empty-on-empty stays no-op', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  el.textContent = 'x';
  doc.flushDirtyBatch({ notify: false });
  el.textContent = '';
  assert.equal(el.childNodes.length, 0);
  assert.equal(el.textContent, '');
  doc.flushDirtyBatch({ notify: false });
  el.textContent = '';
  assert.deepEqual(doc.flushDirtyBatch({ notify: false }), []);
  el.textContent = 'back';
  assert.equal(el.textContent, 'back');
  assert.equal(el.childNodes.length, 1);
  assert.equal(el.childNodes[0].nodeType, 3);
});

test('M14 r2 toggleAttribute on absent class/style emits ATTR|CLASS / ATTR|STYLE dirty masks', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  doc.flushDirtyBatch({ notify: false });
  assert.equal(el.toggleAttribute('class'), true);
  let batch = doc.flushDirtyBatch({ notify: false });
  let rec = batch.find((r) => r.node === el);
  assert.ok(rec && (rec.mask & DIRTY.ATTR) !== 0 && (rec.mask & DIRTY.CLASS) !== 0,
    'toggleAttribute(class) must keep ATTR|CLASS like setAttribute');
  assert.equal(el.hasAttribute('class'), true);
  assert.equal(el.getAttribute('class'), '');
  assert.equal(el.toggleAttribute('style'), true);
  batch = doc.flushDirtyBatch({ notify: false });
  rec = batch.find((r) => r.node === el);
  assert.ok(rec && (rec.mask & DIRTY.ATTR) !== 0 && (rec.mask & DIRTY.STYLE) !== 0,
    'toggleAttribute(style) must keep ATTR|STYLE like setAttribute');
  assert.equal(el.toggleAttribute('class'), false);
  batch = doc.flushDirtyBatch({ notify: false });
  rec = batch.find((r) => r.node === el);
  assert.ok(rec && (rec.mask & DIRTY.ATTR) !== 0, 'removal still dirties ATTR');
  assert.equal(el.hasAttribute('class'), false);
});

test('M14 per-frame HUD textContent writes stay a single text node across frames', () => {
  const doc = createVirtualDocument();
  const hud = doc.createElement('div');
  hud.id = 'hud';
  doc.body.appendChild(hud);
  let first = null;
  for (let frame = 0; frame < 30; frame++) {
    hud.textContent = `score:${frame * 10}`;
    if (first === null) first = hud.childNodes[0];
    assert.equal(hud.childNodes[0], first, `frame ${frame} must reuse the text node`);
    assert.equal(hud.textContent, `score:${frame * 10}`);
  }
});

test('M14 multi-child textContent replacement still rebuilds exactly one text node', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  const a = doc.createElement('span'); a.textContent = 'a';
  const b = doc.createElement('span'); b.textContent = 'b';
  el.append(a, b);
  assert.equal(el.childNodes.length, 2);
  el.textContent = 'solo';
  assert.equal(el.childNodes.length, 1);
  assert.equal(el.childNodes[0].nodeType, 3);
  assert.equal(el.textContent, 'solo');
  assert.equal(a.parentNode, null);
  assert.equal(b.parentNode, null);
});

test('M14 setAttribute/getAttribute/hasAttribute key fast path keeps canonicalization', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.setAttribute('DATA-ROLE', 'main');
  assert.equal(el.getAttribute('data-role'), 'main');
  assert.equal(el.getAttribute('DATA-ROLE'), 'main');
  assert.equal(el.hasAttribute('Data-Role'), true);
  el.setAttribute('data-role', 'alt');
  assert.equal(el.getAttribute('data-role'), 'alt');
  assert.equal(el.getAttribute('never-set'), null);
  el.removeAttribute('DATA-ROLE');
  assert.equal(el.hasAttribute('data-role'), false);
  assert.equal(el.getAttribute('data-role'), null);
  // class / style special keys still sync their live views through the fast path.
  el.setAttribute('class', 'x y');
  assert.equal(el.classList.contains('x'), true);
  assert.equal(el.className, 'x y');
  el.setAttribute('style', 'color: red');
  assert.equal(el.style.color, 'red');
  assert.equal(el.getAttribute('style'), 'color: red');
  el.toggleAttribute('hidden');
  assert.equal(el.hasAttribute('hidden'), true);
  assert.equal(el.toggleAttribute('hidden'), false);
  assert.equal(el.hasAttribute('hidden'), false);
  assert.equal(el.toggleAttribute('hidden', true), true);
  assert.equal(el.toggleAttribute('hidden', true), true);
  assert.equal(el.hasAttribute('hidden'), true);
});

test('M14 classList.toggle forced calls stay idempotent and return presence', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.className = 'base';
  for (let i = 0; i < 3; i++) assert.equal(el.classList.toggle('active', true), true);
  assert.equal(el.className, 'base active');
  for (let i = 0; i < 3; i++) assert.equal(el.classList.toggle('active', false), false);
  assert.equal(el.className, 'base');
  assert.equal(el.classList.toggle('active'), true);
  assert.equal(el.classList.toggle('active'), false);
  assert.throws(() => el.classList.toggle('a b'), TypeError);
  assert.equal(el.className, 'base');
});

test('M14 style dynamic-value scan matches the old strip+regex contract', () => {
  // Quoted dynamic calls must NOT trigger pass-through (old stripQuotedStrings).
  assert.equal(isDynamicDeclarationValue('"var(--x)"'), false);
  assert.equal(isDynamicDeclarationValue("'calc(1px)'"), false);
  assert.equal(isValidLonghandValue('width', '"var(--x)"'), false);
  // Bare dynamic calls pass through (anchored at the value start, like the
  // old /^-?(?:...)\(/ regex; style-cssom-case pins -webkit-calc rejection).
  assert.equal(isDynamicDeclarationValue('var(--x)'), true);
  assert.equal(isDynamicDeclarationValue('calc(100% - 10px)'), true);
  assert.equal(isDynamicDeclarationValue('VAR(--X)'), true);
  assert.equal(isDynamicDeclarationValue('-webkit-calc(1px)'), false);
  assert.equal(isDynamicDeclarationValue('1px solid var(--c)'), false);
  assert.equal(isValidLonghandValue('width', 'calc(100% - 10px)'), true);
  assert.equal(isValidLonghandValue('width', 'var(--w)'), true);
  // Plain values are judged by the grammar as before.
  assert.equal(isDynamicDeclarationValue('10px'), false);
  assert.equal(isValidLonghandValue('width', '10px'), true);
  assert.equal(isValidLonghandValue('width', '-5px'), false);
  assert.equal(isValidLonghandValue('marginTop', '-5px'), true);
  assert.equal(isValidLonghandValue('color', 'red'), true);
  assert.equal(isValidLonghandValue('color', 'not-a-color'), false);
});

test('M14 style cssText idempotent rewrite does not enqueue style dirty', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  el.style.cssText = 'color: red; width: 10px';
  doc.flushDirtyBatch({ notify: false });
  el.style.cssText = 'color: red; width: 10px';
  const batch = doc.flushDirtyBatch({ notify: false });
  const rec = batch.find((r) => r.node === el);
  assert.ok(!rec || (rec.mask & DIRTY.STYLE) === 0, 'identical cssText must not mark STYLE dirty');
  // A real change still lands and dirties.
  el.style.cssText = 'color: blue; width: 10px';
  const batch2 = doc.flushDirtyBatch({ notify: false });
  const rec2 = batch2.find((r) => r.node === el);
  assert.ok(rec2 && (rec2.mask & DIRTY.STYLE) !== 0);
  assert.equal(el.style.color, 'blue');
});

test('M14 style per-property writes round-trip through cssText and attribute', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.style.color = 'red';
  el.style.width = '12px';
  assert.equal(el.style.cssText, 'color: red; width: 12px');
  assert.equal(el.getAttribute('style'), 'color: red; width: 12px');
  el.style.color = '';
  assert.equal(el.style.color, '');
  assert.equal(el.style.cssText, 'width: 12px');
  // background synthesis path (entries with backgroundImage) still serializes.
  el.style.backgroundColor = 'red';
  assert.ok(el.style.cssText.includes('background-color: red'));
});

test('M14 innerHTML rewrite replaces children and serializes back', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  el.innerHTML = '<span class="a">one</span> two';
  assert.equal(el.childNodes.length, 2);
  assert.equal(el.querySelector('.a').textContent, 'one');
  el.innerHTML = '<span class="a">uno</span> dos';
  assert.equal(el.querySelector('.a').textContent, 'uno');
  assert.equal(el.textContent, 'uno dos');
  el.innerHTML = '';
  assert.equal(el.childNodes.length, 0);
  assert.equal(el.innerHTML, '');
});
