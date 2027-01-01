import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  collectTabOrder,
  isActivatableElement,
  isFocusableElement,
  isNaturallyFocusable,
  nearestFocusable,
  nextTabTarget,
  tabIndexAttribute,
  tabIndexOf,
} from '../../src/air-input/focus.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
  {},
);
const coreAdapter = createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });
const previousProvider = getInlineCoreAdapterProvider();

before(() => {
  setInlineCoreAdapterProvider(coreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousProvider);
});

function docWith(html) {
  const d = createVirtualDocument();
  d.body.innerHTML = html;
  return d;
}

test('tabIndexOf and isNaturallyFocusable cover natural tags, href, hidden input and contenteditable', () => {
  const d = docWith([
    '<button id="b">b</button>',
    '<input id="t" type="text">',
    '<input id="h" type="hidden">',
    '<a id="a" href="#x">a</a>',
    '<a id="a2">a2</a>',
    '<div id="ed" contenteditable="true">ed</div>',
    '<div id="ed2" contenteditable="false">ed2</div>',
    '<div id="plain">plain</div>',
    '<div id="neg" tabindex="-1">neg</div>',
    '<div id="bad" tabindex="oops">bad</div>',
  ].join(''));
  assert.equal(isNaturallyFocusable(d.getElementById('b')), true);
  assert.equal(isNaturallyFocusable(d.getElementById('t')), true);
  assert.equal(isNaturallyFocusable(d.getElementById('h')), false);
  assert.equal(isNaturallyFocusable(d.getElementById('a')), true);
  assert.equal(isNaturallyFocusable(d.getElementById('a2')), false);
  assert.equal(isNaturallyFocusable(d.getElementById('ed')), true);
  assert.equal(isNaturallyFocusable(d.getElementById('ed2')), false);
  assert.equal(isNaturallyFocusable(d.getElementById('plain')), false);
  assert.equal(tabIndexOf(d.getElementById('b')), 0);
  assert.equal(tabIndexOf(d.getElementById('neg')), -1);
  assert.equal(tabIndexOf(d.getElementById('bad')), -1);
  assert.equal(tabIndexOf(d.getElementById('plain')), -1);
  assert.equal(tabIndexAttribute(d.getElementById('neg')), -1);
  assert.equal(tabIndexAttribute(d.getElementById('bad')), null);
});

test('isFocusableElement honors disabled, hidden, negative tabindex and isExcluded hook', () => {
  const d = docWith([
    '<button id="ok">ok</button>',
    '<button id="dis" disabled>dis</button>',
    '<button id="hid" hidden>hid</button>',
    '<div id="neg" tabindex="-1">neg</div>',
    '<div id="plain">plain</div>',
    '<div id="styled" tabindex="0">styled</div>',
  ].join(''));
  const opt = { isExcluded: (n) => n.id === 'styled' };
  assert.equal(isFocusableElement(d.getElementById('ok'), opt), true);
  assert.equal(isFocusableElement(d.getElementById('dis'), opt), false);
  assert.equal(isFocusableElement(d.getElementById('hid'), opt), false);
  assert.equal(isFocusableElement(d.getElementById('neg'), opt), true);
  assert.equal(isFocusableElement(d.getElementById('plain'), opt), false);
  assert.equal(isFocusableElement(d.getElementById('styled'), opt), false);
  assert.equal(isFocusableElement(d.getElementById('styled')), true);
  assert.equal(isFocusableElement(null), false);
  const dis = d.getElementById('dis');
  dis.disabled = false;
  assert.equal(isFocusableElement(dis, opt), true);
});

test('isActivatableElement matches button-like controls and role=button', () => {
  const d = docWith([
    '<button id="b">b</button>',
    '<button id="bd" disabled>bd</button>',
    '<input id="ib" type="button">',
    '<input id="is" type="submit">',
    '<input id="it" type="text">',
    '<a id="a" href="#x">a</a>',
    '<a id="a2">a2</a>',
    '<summary id="s">s</summary>',
    '<div id="role" role="button" tabindex="0">r</div>',
    '<div id="plain">p</div>',
  ].join(''));
  assert.equal(isActivatableElement(d.getElementById('b')), true);
  assert.equal(isActivatableElement(d.getElementById('bd')), false);
  assert.equal(isActivatableElement(d.getElementById('ib')), true);
  assert.equal(isActivatableElement(d.getElementById('is')), true);
  assert.equal(isActivatableElement(d.getElementById('it')), false);
  assert.equal(isActivatableElement(d.getElementById('a')), true);
  assert.equal(isActivatableElement(d.getElementById('a2')), false);
  assert.equal(isActivatableElement(d.getElementById('s')), true);
  assert.equal(isActivatableElement(d.getElementById('role')), true);
  assert.equal(isActivatableElement(d.getElementById('plain')), false);
});

test('collectTabOrder orders positive tabindex first then DOM order, skipping disabled/hidden/negative', () => {
  const d = docWith([
    '<div id="wrap">',
    '  <button id="b1">1</button>',
    '  <div id="neg" tabindex="-1">neg</div>',
    '  <button id="b2" tabindex="2">2</button>',
    '  <input id="i1">',
    '  <button id="dis" disabled>dis</button>',
    '  <div hidden><button id="hiddenChild">h</button></div>',
    '  <a id="a1" href="#x">a</a>',
    '  <button id="b3" tabindex="1">3</button>',
    '  <div id="styled" tabindex="0">styled</div>',
    '</div>',
  ].join(''));
  const wrap = d.getElementById('wrap');
  const ids = collectTabOrder(wrap, { isHidden: (n) => n.id === 'styled' }).map((n) => n.id);
  assert.deepEqual(ids, ['b3', 'b2', 'b1', 'i1', 'a1']);
  const styledIds = collectTabOrder(wrap, { isHidden: (n) => n.id === 'wrap' });
  assert.deepEqual(styledIds, []);
  const plain = collectTabOrder(wrap).map((n) => n.id);
  assert.deepEqual(plain, ['b3', 'b2', 'b1', 'i1', 'a1', 'styled']);
});

test('collectTabOrder prunes hidden subtrees but keeps focusable descendants of disabled wrappers', () => {
  const d = docWith([
    '<div id="root">',
    '  <div id="none" style="display:none"><button id="inside">x</button></div>',
    '  <button id="dis" disabled>d</button>',
    '  <div id="holder"><button id="kid">k</button></div>',
    '</div>',
  ].join(''));
  const root = d.getElementById('root');
  const ids = collectTabOrder(root, { isHidden: (n) => n.style && n.style.display === 'none' }).map((n) => n.id);
  assert.deepEqual(ids, ['kid']);
});

test('collectTabOrder isExcluded skips the node only while keeping visible descendants', () => {
  const d = docWith([
    '<div id="root">',
    '  <div id="hiddenWrap" style="visibility:hidden">',
    '    <button id="invisible">x</button>',
    '    <button id="visibleAgain" style="visibility:visible">y</button>',
    '  </div>',
    '  <button id="after">z</button>',
    '</div>',
  ].join(''));
  const root = d.getElementById('root');
  const visibilityHidden = (n) => {
    let cur = n;
    while (cur && cur.nodeType === 1) {
      const v = cur.style ? cur.style.visibility : '';
      if (v === 'hidden') return true;
      if (v === 'visible') return false;
      cur = cur.parentNode;
    }
    return false;
  };
  const ids = collectTabOrder(root, {
    isHidden: (n) => !!(n.style && n.style.display === 'none'),
    isExcluded: visibilityHidden,
  }).map((n) => n.id);
  assert.deepEqual(ids, ['visibleAgain', 'after']);
});

test('nextTabTarget cycles forward/backward and handles empty lists and out-of-list current', () => {
  const d = docWith('<button id="a">a</button><button id="b">b</button><button id="c">c</button>');
  const a = d.getElementById('a');
  const b = d.getElementById('b');
  const c = d.getElementById('c');
  assert.equal(nextTabTarget(d, a, 1), b);
  assert.equal(nextTabTarget(d, b, 1), c);
  assert.equal(nextTabTarget(d, c, 1), a);
  assert.equal(nextTabTarget(d, a, -1), c);
  assert.equal(nextTabTarget(d, c, -1), b);
  assert.equal(nextTabTarget(d, d.body, 1), a);
  assert.equal(nextTabTarget(d, d.body, -1), c);
  assert.equal(nextTabTarget(d, d.createElement('button'), 1), a);
  const empty = createVirtualDocument();
  assert.equal(nextTabTarget(empty, empty.body, 1), null);
  assert.equal(nextTabTarget(null, a, 1), null);
});

test('nearestFocusable walks ancestors and stops at the document node', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<button id="btn"><span id="label"><b id="deep">x</b></span></button><div id="loose"><i id="leaf">y</i></div>';
  const deep = d.getElementById('deep');
  const leaf = d.getElementById('leaf');
  assert.equal(nearestFocusable(deep), d.getElementById('btn'));
  assert.equal(nearestFocusable(leaf), null);
  assert.equal(nearestFocusable(d), null);
  assert.equal(nearestFocusable(null), null);
  d.getElementById('btn').disabled = true;
  assert.equal(nearestFocusable(deep), null);
});
