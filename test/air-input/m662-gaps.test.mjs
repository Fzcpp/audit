/**
 * M662 air-input post-M637 edge gaps: hidden-ancestor focus leaks, input[type=hidden]
 * tabindex, disableable-only disabled, form-scoped radio groups, first-summary rule,
 * :focus-visible/:focus-within modality sync, scroll-into-view on bridge focus.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';

import {
  collectTabOrder,
  isActivatableElement,
  isFocusableElement,
  isNaturallyFocusable,
  nextTabTarget,
  tabIndexOf,
} from '../../src/air-input/focus.mjs';
import { createAirInputBridge as createAirInputBridgeCore } from '../../src/air-input/bridge.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { getHitCore } from './helpers.mjs';

import { readFileSync } from 'node:fs';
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
const previousInlineProvider = getInlineCoreAdapterProvider();

before(() => {
  setInlineCoreAdapterProvider(coreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousInlineProvider);
});
const createAirInputBridge = (options = {}) => createAirInputBridgeCore({ core: getHitCore(), ...options });

function docWith(html) {
  const d = createVirtualDocument();
  d.body.innerHTML = html;
  return d;
}

function bridgeScene(html, rects) {
  const d = createVirtualDocument();
  d.body.innerHTML = html;
  const layout = new Map(rects || []);
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: (n) => layout.get(n) || null });
  return { d, bridge, layout };
}

function pseudos(el) { return el && el._pseudo ? [...el._pseudo].sort() : []; }

// --- hidden / type=hidden / disabled semantics ---

test('M662: button under a hidden ancestor is not focusable (node predicate and tab order agree)', () => {
  const d = docWith('<div hidden><button id="h">h</button></div><button id="ok">o</button>');
  assert.equal(isFocusableElement(d.getElementById('h')), false);
  assert.equal(isActivatableElement(d.getElementById('h')), false);
  assert.deepEqual(collectTabOrder(d).map((n) => n.id), ['ok']);
  const d2 = docWith('<div id="p" hidden><span><button id="deep">d</button></span></div>');
  assert.equal(isFocusableElement(d2.getElementById('deep')), false, 'hidden at grandparent blocks');
  assert.deepEqual(collectTabOrder(d2).map((n) => n.id), []);
});

test('M662: input[type=hidden] is barred even with tabindex (predicate, tabIndexOf, tab order)', () => {
  const d = docWith('<input type="hidden" id="h" tabindex="0"><input type="hidden" id="h2" tabindex="-1"><button id="ok">o</button>');
  assert.equal(isFocusableElement(d.getElementById('h')), false);
  assert.equal(isFocusableElement(d.getElementById('h2')), false);
  assert.equal(tabIndexOf(d.getElementById('h')), -1);
  assert.equal(isNaturallyFocusable(d.getElementById('h')), false);
  assert.deepEqual(collectTabOrder(d).map((n) => n.id), ['ok']);
  assert.equal(nextTabTarget(d, null, 1).id, 'ok');
});

test('M662: disabled only applies to disableable elements (div[disabled] stays focusable)', () => {
  const d = docWith('<div id="x" tabindex="0" disabled>x</div><button id="ok">o</button>');
  assert.equal(isFocusableElement(d.getElementById('x')), true);
  assert.deepEqual(collectTabOrder(d).map((n) => n.id), ['x', 'ok']);
  // disableable controls still blocked by attr and property
  const d2 = docWith('<button id="b" disabled>b</button><input id="i" disabled><select id="s" disabled></select><textarea id="t" disabled></textarea>');
  for (const id of ['b', 'i', 's', 't']) assert.equal(isFocusableElement(d2.getElementById(id)), false, id);
  assert.deepEqual(collectTabOrder(d2).map((n) => n.id), []);
  const b = d.getElementById('x');
  b.disabled = true;
  assert.equal(isFocusableElement(b), true, 'property on a div has no semantics either');
});

// --- radio group scoping ---

test('M662: same-name radios in different forms each keep a tab stop', () => {
  const d = docWith('<form><input type="radio" name="g" id="f1"></form><form><input type="radio" name="g" id="f2" checked></form><input type="radio" name="g" id="nof">');
  assert.deepEqual(collectTabOrder(d).map((n) => n.id), ['f1', 'f2', 'nof']);
  // inside one form the single-stop rule still holds (checked wins)
  const d2 = docWith('<form><input type="radio" name="g" id="a1"><input type="radio" name="g" id="a2" checked></form>');
  assert.deepEqual(collectTabOrder(d2).map((n) => n.id), ['a2']);
  // form= attribute association separates groups even without ancestor forms
  const d3 = docWith('<form id="fx"></form><input type="radio" name="g" id="p1" form="fx"><input type="radio" name="g" id="p2">');
  assert.deepEqual(collectTabOrder(d3).map((n) => n.id), ['p1', 'p2']);
});

// --- summary rule ---

test('M662: only the first summary in details is focusable; orphan summary keeps legacy behavior', () => {
  const d = docWith('<details><summary id="s1">1</summary><summary id="s2">2</summary></details>');
  assert.equal(isNaturallyFocusable(d.getElementById('s1')), true);
  assert.equal(isFocusableElement(d.getElementById('s2')), false);
  assert.equal(isActivatableElement(d.getElementById('s2')), false);
  assert.equal(tabIndexOf(d.getElementById('s2')), -1);
  assert.deepEqual(collectTabOrder(d).map((n) => n.id), ['s1']);
  const d2 = docWith('<summary id="orphan">o</summary>');
  assert.equal(isFocusableElement(d2.getElementById('orphan')), true, 'backward compat: orphan summary');
  assert.deepEqual(collectTabOrder(d2).map((n) => n.id), ['orphan']);
});

// --- focus ring pseudos ---

test('M662: Tab focus sets :focus-visible and :focus-within; pointer focus on a button does not set visible', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="w"><button id="b">b</button></div>';
  const b = d.getElementById('b');
  const w = d.getElementById('w');
  const layout = new Map([[b, { x: 0, y: 0, width: 100, height: 40 }]]);
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: (n) => layout.get(n) || null });
  bridge.handleInput({ type: 'keydown', key: 'Tab', timeStamp: 1000 });
  assert.equal(d.activeElement, b);
  assert.ok(pseudos(b).includes('focus-visible'), 'keyboard modality shows the ring');
  assert.ok(pseudos(b).includes('focus-within'));
  assert.ok(pseudos(w).includes('focus-within'), 'ancestor within');
  assert.equal(pseudos(w).includes('focus-visible'), false);
  // pointer press blurs away first, then re-presses: no visible ring
  // (mouse modality, non-text control — bridge starts a fresh pointer-modal focus)
  bridge.handleInput({ type: 'pointerdown', x: 500, y: 500, button: 0, buttons: 1, pointerId: 2, pointerType: 'mouse', timeStamp: 1500 });
  assert.equal(d.activeElement, d.body);
  assert.equal(pseudos(b).includes('focus-visible'), false, 'blur cleared the ring');
  bridge.handleInput({ type: 'pointerdown', x: 10, y: 10, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', timeStamp: 2000 });
  assert.equal(d.activeElement, b);
  assert.equal(pseudos(b).includes('focus-visible'), false, 'pointer modality hides the ring on a button');
  assert.ok(pseudos(b).includes('focus'), 'pointer focus still sets :focus');
  bridge.dispose();
});

test('M662: text-like controls get :focus-visible even from pointer; blur clears ring pseudos', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<input id="t" type="text"><button id="b">b</button>';
  const t = d.getElementById('t');
  const b = d.getElementById('b');
  const layout = new Map([
    [t, { x: 0, y: 0, width: 100, height: 30 }],
    [b, { x: 0, y: 40, width: 100, height: 30 }],
  ]);
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: (n) => layout.get(n) || null });
  bridge.handleInput({ type: 'pointerdown', x: 10, y: 10, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', timeStamp: 1000 });
  assert.equal(d.activeElement, t);
  assert.ok(pseudos(t).includes('focus-visible'), 'text input ring under pointer modality');
  assert.ok(pseudos(t).includes('focus-within'));
  bridge.handleInput({ type: 'pointerup', x: 10, y: 10, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', timeStamp: 1004 });
  // press empty space -> blur clears everything
  bridge.handleInput({ type: 'pointerdown', x: 500, y: 500, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', timeStamp: 2000 });
  assert.equal(d.activeElement, d.body);
  assert.deepEqual(pseudos(t), [], 'visible/within/focus all cleared on blur');
  bridge.dispose();
});

// --- scroll-into-view ---

test('M662: Tab focus scrolls the nearest scrollable ancestor minimally; preventScroll opts out', () => {
  const html = '<div id="sc" style="overflow:auto"><button id="a">a</button><button id="b">b</button></div>';
  const rects = (sc, a, b) => new Map([
    [sc, { x: 0, y: 0, width: 200, height: 100 }],
    [a, { x: 10, y: 10, width: 50, height: 30 }],
    [b, { x: 10, y: 150, width: 50, height: 30 }],
  ]);
  {
    const d = createVirtualDocument();
    d.body.innerHTML = html;
    const sc = d.getElementById('sc'); const a = d.getElementById('a'); const b = d.getElementById('b');
    const bridge = createAirInputBridge({ doc: d, getLayoutOf: (n) => rects(sc, a, b).get(n) || null });
    bridge.handleInput({ type: 'keydown', key: 'Tab', timeStamp: 1000 });
    assert.equal(d.activeElement, a);
    assert.equal(sc.scrollTop, 0, 'already visible: no scroll');
    bridge.handleInput({ type: 'keydown', key: 'Tab', timeStamp: 1004 });
    assert.equal(d.activeElement, b);
    assert.equal(sc.scrollTop, 80, 'minimal scroll: b bottom 180 - container bottom 100');
    bridge.dispose();
  }
  {
    const d = createVirtualDocument();
    d.body.innerHTML = html;
    const sc = d.getElementById('sc'); const a = d.getElementById('a'); const b = d.getElementById('b');
    const bridge = createAirInputBridge({
      doc: d, preventScroll: true, getLayoutOf: (n) => rects(sc, a, b).get(n) || null,
    });
    bridge.handleInput({ type: 'keydown', key: 'Tab', timeStamp: 1000 });
    bridge.handleInput({ type: 'keydown', key: 'Tab', timeStamp: 1004 });
    assert.equal(d.activeElement, b);
    assert.equal(sc.scrollTop, 0, 'preventScroll keeps offsets');
    bridge.dispose();
  }
  {
    // no scrollable ancestor / no layout for container: silent no-op
    const { d, bridge } = bridgeScene('<button id="b">b</button>', []);
    const b = d.getElementById('b');
    bridge.handleInput({ type: 'keydown', key: 'Tab', timeStamp: 1000 });
    assert.equal(d.activeElement, b);
    bridge.dispose();
  }
});
