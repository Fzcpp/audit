/**
 * M664 gap fixes: CSSOM shorthand expansion (margin/padding/inset/
 * border-width/style/color/radius/overflow), form-control value/checked
 * dirty-vs-default model, textarea value/textContent coupling, generic
 * title/type/name reflection, dataset key validity, classList edges.
 * Deferred (see audit/out/m664-air-vnode/report.md): unknown-property
 * whitelist, tabIndex, input-type sanitization/valueAsNumber, select/
 * option selection model, border-radius '/' syntax, font/border/background
 * shorthands, longhand value grammar.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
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

function styleEl(doc) {
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  doc.flushDirtyBatch();
  return el;
}

test('shorthand expansion: 1/2/3/4-token box values populate longhands', () => {
  const doc = createVirtualDocument();
  const el = styleEl(doc);
  el.style.margin = '10px';
  assert.equal(el.style.marginTop, '10px');
  assert.equal(el.style.marginRight, '10px');
  assert.equal(el.style.marginBottom, '10px');
  assert.equal(el.style.marginLeft, '10px');
  assert.equal(el.style.margin, '10px');
  el.style.margin = '10px 20px';
  assert.equal(el.style.marginTop, '10px');
  assert.equal(el.style.marginRight, '20px');
  assert.equal(el.style.marginBottom, '10px');
  assert.equal(el.style.marginLeft, '20px');
  assert.equal(el.style.margin, '10px 20px');
  el.style.margin = '1px 2px 3px';
  assert.equal(el.style.marginBottom, '3px');
  assert.equal(el.style.marginLeft, '2px');
  assert.equal(el.style.margin, '1px 2px 3px');
  el.style.padding = '1px 2px 3px 4px';
  assert.equal(el.style.paddingTop, '1px');
  assert.equal(el.style.paddingLeft, '4px');
  assert.equal(el.style.getPropertyValue('padding'), '1px 2px 3px 4px');
  assert.equal(el.style.getPropertyValue('padding-top'), '1px');
  // cssText serializes longhands only; length/item count longhands.
  assert.ok(!el.style.cssText.includes('padding:'));
  assert.equal(el.style.length, 8);
  assert.equal(el.style.item(0), 'margin-top');
  assert.equal(el.getAttribute('style'), el.style.cssText);
});

test('shorthand synthesis from longhands; mixed priority blocks synthesis', () => {
  const doc = createVirtualDocument();
  const el = styleEl(doc);
  el.style.marginTop = '1px';
  el.style.marginRight = '2px';
  el.style.marginBottom = '1px';
  el.style.marginLeft = '2px';
  assert.equal(el.style.margin, '1px 2px');
  assert.equal(el.style.getPropertyValue('margin'), '1px 2px');
  el.style.marginTop = '9px';
  assert.equal(el.style.margin, '9px 2px 1px');
  el.style.setProperty('margin-left', '2px', 'important');
  assert.equal(el.style.margin, '');
  assert.equal(el.style.getPropertyValue('margin'), '');
  assert.equal(el.style.getPropertyPriority('margin'), '');
  assert.equal(el.style.getPropertyPriority('margin-left'), 'important');
  // Partial longhands never synthesize.
  const el2 = styleEl(doc);
  el2.style.paddingTop = '5px';
  assert.equal(el2.style.padding, '');
});

test('shorthand write order vs longhands; invalid token counts ignored', () => {
  const doc = createVirtualDocument();
  const el = styleEl(doc);
  el.style.marginTop = '9px';
  el.style.margin = 'calc(1px + 2px) 4px';
  assert.equal(el.style.marginTop, 'calc(1px + 2px)');
  assert.equal(el.style.marginRight, '4px');
  assert.equal(el.style.margin, 'calc(1px + 2px) 4px');
  el.style.marginTop = '7px';
  assert.equal(el.style.marginTop, '7px');
  assert.equal(el.style.marginRight, '4px');
  assert.equal(el.style.margin, '7px 4px calc(1px + 2px)');
  const before = el.style.cssText;
  el.style.setProperty('margin', '1px 2px 3px 4px 5px');
  assert.equal(el.style.cssText, before);
  el.style.margin = '1px 2px 3px 4px 5px';
  assert.equal(el.style.cssText, before);
  assert.equal(el.style.setProperty('padding', ''), undefined);
  el.style.margin = '';
  assert.equal(el.style.marginTop, '');
  assert.equal(el.style.cssText, '');
  assert.equal(el.style.removeProperty('margin'), '');
});

test('shorthand via cssText, attribute, setProperty priority and removeProperty', () => {
  const doc = createVirtualDocument();
  const el = styleEl(doc);
  el.style.cssText = 'margin: 1px 2px; margin-top: 9px';
  assert.equal(el.style.marginTop, '9px');
  assert.equal(el.style.marginRight, '2px');
  assert.equal(el.style.margin, '9px 2px 1px');
  el.setAttribute('style', 'padding: 1px 2px 3px 4px; color: red');
  assert.equal(el.style.paddingTop, '1px');
  assert.equal(el.style.paddingLeft, '4px');
  assert.equal(el.style.color, 'red');
  assert.ok(el.getAttribute('style').includes('padding-top: 1px'));
  el.style.setProperty('inset', 'auto 10px', 'important');
  assert.equal(el.style.top, 'auto');
  assert.equal(el.style.right, '10px');
  assert.equal(el.style.bottom, 'auto');
  assert.equal(el.style.left, '10px');
  assert.equal(el.style.getPropertyPriority('top'), 'important');
  assert.equal(el.style.inset, 'auto 10px');
  assert.equal(el.style.removeProperty('inset'), 'auto 10px');
  assert.equal(el.style.top, '');
  el.style.overflow = 'hidden auto';
  assert.equal(el.style.overflowX, 'hidden');
  assert.equal(el.style.overflowY, 'auto');
  assert.equal(el.style.overflow, 'hidden auto');
  el.style.overflowY = 'scroll';
  assert.equal(el.style.overflow, 'hidden scroll');
  el.style.borderRadius = '3px 4px';
  assert.equal(el.style.borderTopLeftRadius, '3px');
  assert.equal(el.style.borderTopRightRadius, '4px');
  assert.equal(el.style.borderBottomRightRadius, '3px');
  assert.equal(el.style.borderBottomLeftRadius, '4px');
  assert.equal(el.style.borderRadius, '3px 4px');
  el.style.borderWidth = 'thin medium thick 1px';
  assert.equal(el.style.borderTopWidth, 'thin');
  assert.equal(el.style.borderLeftWidth, '1px');
  // delete removes the whole shorthand group.
  delete el.style.margin;
  assert.equal(el.style.marginTop, '');
});

test('input value/checked dirty model: property writes do not touch attributes', () => {
  const doc = createVirtualDocument();
  const input = doc.createElement('input');
  doc.body.appendChild(input);
  assert.equal(input.value, '');
  input.value = 'hello';
  assert.equal(input.value, 'hello');
  assert.equal(input.getAttribute('value'), null);
  assert.equal(input.defaultValue, '');
  input.setAttribute('value', 'attr2');
  assert.equal(input.value, 'hello');
  assert.equal(input.defaultValue, 'attr2');
  input.defaultValue = 'attr3';
  assert.equal(input.value, 'hello');
  assert.equal(input.defaultValue, 'attr3');
  // Clean element: attribute writes flow into the property.
  const clean = doc.createElement('input');
  clean.setAttribute('value', 'v1');
  assert.equal(clean.value, 'v1');
  clean.value = '';
  assert.equal(clean.value, '');
  assert.equal(clean.getAttribute('value'), 'v1');
  clean.removeAttribute('value');
  assert.equal(clean.value, '');
  assert.equal(clean.defaultValue, '');
  // checked mirrors the same model.
  const box = doc.createElement('input');
  box.setAttribute('type', 'checkbox');
  assert.equal(box.checked, false);
  box.checked = true;
  assert.equal(box.checked, true);
  assert.equal(box.hasAttribute('checked'), false);
  assert.equal(box.defaultChecked, false);
  box.setAttribute('checked', '');
  assert.equal(box.defaultChecked, true);
  assert.equal(box.checked, true);
  box.checked = false;
  box.removeAttribute('checked');
  assert.equal(box.checked, false);
  assert.equal(box.defaultChecked, false);
  box.defaultChecked = true;
  assert.equal(box.defaultChecked, true);
  assert.equal(box.checked, false);
});

test('non-form elements have no value/checked; clean textarea couples to text', () => {
  const doc = createVirtualDocument();
  const div = doc.createElement('div');
  assert.equal(div.value, undefined);
  assert.equal(div.checked, undefined);
  assert.equal(div.defaultValue, undefined);
  assert.equal(div.defaultChecked, undefined);
  doc.body.innerHTML = '<textarea id="ta">hello</textarea>';
  const ta = doc.getElementById('ta');
  assert.equal(ta.value, 'hello');
  assert.equal(ta.defaultValue, 'hello');
  assert.equal(ta.textContent, 'hello');
  ta.value = 'typed';
  assert.equal(ta.value, 'typed');
  assert.equal(ta.textContent, 'hello');
  assert.equal(ta.getAttribute('value'), null);
  ta.setAttribute('value', 'attrval');
  assert.equal(ta.value, 'typed');
  assert.equal(ta.defaultValue, 'hello');
  // Clean textarea reflects textContent edits.
  const ta2 = doc.createElement('textarea');
  ta2.textContent = 'init';
  assert.equal(ta2.value, 'init');
  assert.equal(ta2.defaultValue, 'init');
});

test('textarea defaultValue setter and clean value-attribute sync write textContent', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<textarea id="clean">hello</textarea>';
  const clean = doc.getElementById('clean');
  clean.defaultValue = 'zzz';
  assert.equal(clean.textContent, 'zzz');
  assert.equal(clean.defaultValue, 'zzz');
  assert.equal(clean.value, 'zzz');
  assert.equal(clean.getAttribute('value'), null);
  assert.equal(clean.outerHTML, '<textarea id="clean">zzz</textarea>');
  clean.defaultValue = '';
  assert.equal(clean.textContent, '');
  assert.equal(clean.defaultValue, '');
  assert.equal(clean.value, '');
  clean.defaultValue = null;
  assert.equal(clean.defaultValue, '');

  const fresh = doc.createElement('textarea');
  fresh.setAttribute('value', 'attrval');
  assert.equal(fresh.textContent, 'attrval');
  assert.equal(fresh.defaultValue, 'attrval');
  assert.equal(fresh.value, 'attrval');
  fresh.setAttribute('value', 'attrval2');
  assert.equal(fresh.textContent, 'attrval2');
  assert.equal(fresh.defaultValue, 'attrval2');
  assert.equal(fresh.value, 'attrval2');

  const dirty = doc.createElement('textarea');
  dirty.textContent = 'initial';
  dirty.value = 'typed';
  dirty.defaultValue = 'newDefault';
  assert.equal(dirty.textContent, 'newDefault');
  assert.equal(dirty.defaultValue, 'newDefault');
  assert.equal(dirty.value, 'typed');
  assert.equal(dirty.getAttribute('value'), null);
  dirty.setAttribute('value', 'ignoredWhileDirty');
  assert.equal(dirty.value, 'typed');
  assert.equal(dirty.defaultValue, 'newDefault');
  assert.equal(dirty.textContent, 'newDefault');
});

test('generic reflection: title everywhere, input type/name gated by tag', () => {
  const doc = createVirtualDocument();
  const input = doc.createElement('input');
  assert.equal(input.type, 'text');
  assert.equal(input.name, '');
  assert.equal(input.title, '');
  input.setAttribute('type', 'CHECKBOX');
  input.setAttribute('name', 'n1');
  input.setAttribute('title', 'T');
  assert.equal(input.type, 'checkbox');
  assert.equal(input.name, 'n1');
  assert.equal(input.title, 'T');
  input.type = 'radio';
  assert.equal(input.getAttribute('type'), 'radio');
  input.setAttribute('type', 'bogus');
  assert.equal(input.type, 'text');
  assert.equal(input.getAttribute('type'), 'bogus');
  const div = doc.createElement('div');
  div.title = 'hello';
  assert.equal(div.getAttribute('title'), 'hello');
  assert.equal(div.type, undefined);
  assert.equal(div.name, undefined);
  const btn = doc.createElement('button');
  btn.name = 'go';
  assert.equal(btn.getAttribute('name'), 'go');
});

test('dataset edges: empty suffix hidden, hyphen keys invalid, prototype fallthrough', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.setAttribute('data-foo-bar', '1');
  el.setAttribute('data-', 'bare');
  el.setAttribute('data-x', '2');
  assert.equal(el.dataset.fooBar, '1');
  assert.equal(el.dataset['foo-bar'], undefined);
  assert.equal(el.dataset[''], undefined);
  assert.deepEqual(Object.keys(el.dataset), ['fooBar', 'x']);
  assert.equal(el.getAttribute('data-'), 'bare');
  el.dataset['a-b'] = 'hyph';
  assert.equal(el.getAttribute('data-a-b'), null);
  assert.equal(el.dataset.aB, undefined);
  el.dataset.fooBar = '9';
  assert.equal(el.getAttribute('data-foo-bar'), '9');
  assert.equal(typeof el.dataset.toString, 'function');
  assert.equal(typeof el.dataset.hasOwnProperty, 'function');
  assert.equal('fooBar' in el.dataset, true);
  assert.equal('foo-bar' in el.dataset, false);
  assert.equal('missing' in el.dataset, false);
  delete el.dataset.score;
  assert.equal(el.dataset.score, undefined);
});

test('classList edges: contains validates token, item truncates', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.className = 'a b';
  assert.equal(el.classList.contains('a'), true);
  assert.throws(() => el.classList.contains(''), TypeError);
  assert.throws(() => el.classList.contains('a b'), TypeError);
  assert.equal(el.classList.item(0), 'a');
  assert.equal(el.classList.item(0.5), 'a');
  assert.equal(el.classList.item(1.9), 'b');
  assert.equal(el.classList.item(2), null);
  assert.equal(el.classList.item(-1), null);
  assert.equal(el.classList.item('x'), null);
});

test('perf guard: shorthand writes stay linear', () => {
  const doc = createVirtualDocument();
  const el = styleEl(doc);
  const t0 = Date.now();
  for (let i = 0; i < 2000; i++) el.style.margin = `${i}px ${i + 1}px`;
  assert.equal(el.style.marginTop, '1999px');
  assert.equal(el.style.marginRight, '2000px');
  assert.equal(el.style.margin, '1999px 2000px');
  const big = doc.createElement('div');
  big.style.cssText = Array.from({ length: 500 }, (_, i) => `margin-${['top', 'right', 'bottom', 'left'][i % 4]}: ${i}px`).join('; ');
  assert.equal(big.style.marginTop, '496px');
  assert.ok(Date.now() - t0 < 2000, 'shorthand expansion must not be quadratic');
});
