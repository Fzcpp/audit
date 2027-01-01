/**
 * M671 air-input followups from M662: contenteditable :focus-visible, keyboard modality
 * promotion, reconcile :focus-within sync, per-axis/StyleRecord overflow scrolling,
 * radio arrow navigation + click/Space checkedness, label activation, disabled fieldsets.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';

import {
  collectRadioGroupMembers,
  collectTabOrder,
  isActivatableElement,
  isDisabledForInteraction,
  isLabelableElement,
} from '../../src/air-input/focus.mjs';
import { createAirInputBridge as createAirInputBridgeCore } from '../../src/air-input/bridge.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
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

function pseudos(el) { return el && el._pseudo ? [...el._pseudo].sort() : []; }

function scene(html, rects) {
  const d = createVirtualDocument();
  d.body.innerHTML = html;
  const layout = new Map(rects || []);
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: (n) => layout.get(n) || null });
  return { d, bridge, layout };
}

function rect(x, y, w, h) { return { x, y, width: w, height: h }; }

function pointerDownOn(bridge, x, y, t) {
  bridge.handleInput({
    type: 'pointerdown', x, y, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', timeStamp: t,
  });
}

function key(bridge, k, t, extra = {}) {
  return bridge.handleInput({ type: 'keydown', key: k, timeStamp: t, ...extra });
}

// --- FV-2: contenteditable attribute counts as text-like ---

test('M671 FV-2: pointer focus on contenteditable shows :focus-visible', () => {
  const { d, bridge } = scene('<div id="ce" contenteditable="true">x</div><button id="b">b</button>', []);
  const ce = d.getElementById('ce');
  bridge.handleInput({ type: 'pointerdown', x: 0, y: 0, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', timeStamp: 1000 });
  // hit-test needs a rect; without layout the press misses, so focus via bridge Tab+back instead:
  // Tab order is ce (contenteditable) then b. Pointer modality proof: use real layout below.
  bridge.dispose();
  const s2 = scene('<div id="ce" contenteditable="true">x</div>', []);
  const ce2 = s2.d.getElementById('ce');
  s2.layout.set(ce2, rect(0, 0, 100, 40));
  pointerDownOn(s2.bridge, 10, 10, 1000);
  assert.equal(s2.d.activeElement, ce2);
  assert.ok(pseudos(ce2).includes('focus-visible'), 'contenteditable pointer focus shows ring');
  s2.bridge.dispose();
  void ce;
});

// --- FV-3: keyboard modality promotion + reconcile within sync ---

test('M671 FV-3: non-Tab keydown promotes pointer-focused button to keyboard modality', () => {
  const { d, bridge, layout } = scene('<button id="b">b</button>', []);
  const b = d.getElementById('b');
  layout.set(b, rect(0, 0, 100, 40));
  pointerDownOn(bridge, 10, 10, 1000);
  assert.equal(d.activeElement, b);
  assert.equal(pseudos(b).includes('focus-visible'), false, 'pointer modality: no ring on button');
  key(bridge, 'a', 1100);
  assert.ok(pseudos(b).includes('focus-visible'), 'plain keydown promotes the ring');
  key(bridge, 'Shift', 1200);
  bridge.dispose();
});

test('M671 FV-3: external focus() drift syncs :focus-within to the true chain', () => {
  const html = '<div id="w1"><button id="b1">1</button></div><div id="w2"><button id="b2">2</button></div>';
  const { d, bridge } = scene(html, []);
  const b1 = d.getElementById('b1');
  const b2 = d.getElementById('b2');
  const w1 = d.getElementById('w1');
  const w2 = d.getElementById('w2');
  key(bridge, 'Tab', 1000);
  assert.equal(d.activeElement, b1);
  assert.ok(pseudos(w1).includes('focus-within'));
  bridge.handleInput({ type: 'keydown', key: 'Tab', timeStamp: 1100 });
  assert.equal(d.activeElement, b2);
  b1.focus();
  assert.equal(d.activeElement, b1);
  assert.ok(pseudos(w1).includes('focus-within'), 'new chain restored');
  assert.equal(pseudos(w2).includes('focus-within'), false, 'stale chain pruned');
  assert.equal(pseudos(b2).includes('focus-visible'), false, 'no synthetic ring for external focus');
  bridge.dispose();
});

// --- SV-1/SV-2/SV-3: scrolling math, per-axis overflow, el.scrollIntoView hook ---

test('M671 SV: reverse Tab scrolls back up (no double-counted scrollTop)', () => {
  const html = '<div id="sc" style="overflow:auto">'
    + '<button id="a">a</button><button id="b">b</button><button id="c">c</button><button id="dd">d</button></div>';
  const { d, bridge, layout } = scene(html, []);
  const sc = d.getElementById('sc');
  const a = d.getElementById('a');
  const b = d.getElementById('b');
  const c = d.getElementById('c');
  const dd = d.getElementById('dd');
  layout.set(sc, rect(0, 0, 200, 100));
  layout.set(a, rect(10, 10, 50, 30));
  layout.set(b, rect(10, 150, 50, 30));
  layout.set(c, rect(10, 300, 50, 30));
  layout.set(dd, rect(10, 450, 50, 30));
  key(bridge, 'Tab', 1000);
  assert.equal(sc.scrollTop, 0);
  key(bridge, 'Tab', 1010);
  assert.equal(sc.scrollTop, 80, 'b bottom 180 - 100');
  key(bridge, 'Tab', 1020);
  assert.equal(sc.scrollTop, 230, 'c bottom 330 - 100');
  key(bridge, 'Tab', 1030);
  assert.equal(sc.scrollTop, 380, 'd bottom 480 - 100');
  bridge.handleInput({ type: 'keydown', key: 'Tab', shiftKey: true, timeStamp: 1040 });
  assert.equal(d.activeElement, c);
  assert.equal(sc.scrollTop, 300, 'c contentTop 300 aligns to window start (already within max 380)');
  bridge.handleInput({ type: 'keydown', key: 'Tab', shiftKey: true, timeStamp: 1050 });
  assert.equal(d.activeElement, b);
  assert.equal(sc.scrollTop, 150, 'b contentTop 150 becomes the scroll offset');
  bridge.handleInput({ type: 'keydown', key: 'Tab', shiftKey: true, timeStamp: 1060 });
  assert.equal(d.activeElement, a);
  assert.equal(sc.scrollTop, 10, 'a contentTop 10');
  bridge.dispose();
});

test('M671 SV-2: per-axis overflow-y:auto, hidden, and two-value overflow all scroll', () => {
  for (const style of ['overflow-y:auto', 'overflow:hidden', 'overflow:auto scroll']) {
    const html = `<div id="sc" style="${style}"><button id="a">a</button><button id="b">b</button></div>`;
    const { d, bridge, layout } = scene(html, []);
    const sc = d.getElementById('sc');
    const a = d.getElementById('a');
    const b = d.getElementById('b');
    layout.set(sc, rect(0, 0, 200, 100));
    layout.set(a, rect(10, 10, 50, 30));
    layout.set(b, rect(10, 150, 50, 30));
    key(bridge, 'Tab', 1000);
    key(bridge, 'Tab', 1010);
    assert.equal(d.activeElement, b, style);
    assert.equal(sc.scrollTop, 80, style);
    bridge.dispose();
  }
});

test('M671 SV-2: StyleRecord overflow slots drive scrolling', () => {
  const { d, bridge, layout } = scene('<div id="sc"><button id="a">a</button><button id="b">b</button></div>', []);
  const sc = d.getElementById('sc');
  const a = d.getElementById('a');
  const b = d.getElementById('b');
  layout.set(sc, rect(0, 0, 200, 100));
  layout.set(a, rect(10, 10, 50, 30));
  layout.set(b, rect(10, 150, 50, 30));
  const rec = encodeStyleRecordV2({ overflowY: 'auto' });
  const records = new Map([[sc, rec]]);
  const bridged = createAirInputBridge({
    doc: d,
    getLayoutOf: (n) => layout.get(n) || null,
    getStyleOf: (n) => records.get(n) || null,
  });
  key(bridged, 'Tab', 1000);
  key(bridged, 'Tab', 1010);
  assert.equal(d.activeElement, b);
  assert.equal(sc.scrollTop, 80);
  bridged.dispose();
  bridge.dispose();
});

test('M671 SV-3: el.scrollIntoView hook is called on the target with nearest options', () => {
  const { d, bridge, layout } = scene('<div id="sc" style="overflow:auto"><button id="b">b</button></div>', []);
  const sc = d.getElementById('sc');
  const b = d.getElementById('b');
  layout.set(sc, rect(0, 0, 200, 100));
  layout.set(b, rect(10, 150, 50, 30));
  const calls = [];
  b.scrollIntoView = (opts) => { calls.push(opts); };
  let ancestorCalled = false;
  sc.scrollIntoView = () => { ancestorCalled = true; };
  key(bridge, 'Tab', 1000);
  assert.equal(d.activeElement, b);
  assert.equal(calls.length, 1, 'hook called on target');
  assert.deepEqual(calls[0], { block: 'nearest', inline: 'nearest' });
  assert.equal(ancestorCalled, false, 'ancestor hook must not be used');
  assert.equal(sc.scrollTop, 0, 'hook path returns before local container scroll');
  bridge.dispose();
});

// --- RK: activatable types, group collection, arrow navigation, click/Space checkedness ---

test('M671 RK: isActivatableElement includes checkbox/radio; helpers exported', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<input id="cb" type="checkbox"><input id="r" type="radio" name="g"><input id="t" type="text">';
  assert.equal(isActivatableElement(d.getElementById('cb')), true);
  assert.equal(isActivatableElement(d.getElementById('r')), true);
  assert.equal(isActivatableElement(d.getElementById('t')), false);
  assert.equal(isLabelableElement(d.getElementById('cb')), true);
  assert.equal(isLabelableElement(d.body), false);
  const group = collectRadioGroupMembers(d.getElementById('r'));
  assert.deepEqual(group.map((n) => n.id), ['r'], 'singleton group returns [el]');
  assert.deepEqual(collectRadioGroupMembers(d.getElementById('t')), []);
  d.body.innerHTML = '<form id="f1"><input id="x1" type="radio" name="g"></form>'
    + '<input id="x2" type="radio" name="g" form="f1"><input id="x3" type="radio" name="g">';
  assert.deepEqual(collectRadioGroupMembers(d.getElementById('x1')).map((n) => n.id), ['x1', 'x2']);
  assert.deepEqual(collectRadioGroupMembers(d.getElementById('x3')).map((n) => n.id), ['x3']);
});

test('M671 RK-3: unmatched form= id does not fall back to ancestor form', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<form id="fa"><input id="in" type="radio" name="g"></form>'
    + '<form id="fb"><input id="out" type="radio" name="g" form="missing"></form>';
  assert.deepEqual(collectRadioGroupMembers(d.getElementById('out')).map((n) => n.id), ['out']);
  assert.deepEqual(collectRadioGroupMembers(d.getElementById('in')).map((n) => n.id), ['in']);
  // literal (untrimmed) form= matching: " fa " must not match id="fa" (trimming would
  // wrongly join sp into fa's group). Both sp (unmatched form=) and a plain form-less
  // radio have owner null, so they DO share a group with each other — just not with fa.
  const d2 = createVirtualDocument();
  d2.body.innerHTML = '<form id="fa"><input id="infa" type="radio" name="g"></form>'
    + '<input id="sp" type="radio" name="g" form=" fa "><input id="plain" type="radio" name="g">';
  assert.deepEqual(collectRadioGroupMembers(d2.getElementById('sp')).map((n) => n.id), ['sp', 'plain']);
  assert.deepEqual(collectRadioGroupMembers(d2.getElementById('infa')).map((n) => n.id), ['infa']);
  assert.deepEqual(collectTabOrder(d2).map((n) => n.id), ['infa', 'sp']);
});

test('M671 RK-1: arrow keys move focus and check the next/previous radio (wrapping)', () => {
  const html = '<input id="r1" type="radio" name="g"><input id="r2" type="radio" name="g" checked><input id="r3" type="radio" name="g">';
  const { d, bridge } = scene(html, []);
  const r1 = d.getElementById('r1');
  const r2 = d.getElementById('r2');
  const r3 = d.getElementById('r3');
  const seen = [];
  for (const r of [r1, r2, r3]) {
    r.addEventListener('input', () => seen.push(`input:${r.id}`));
    r.addEventListener('change', () => seen.push(`change:${r.id}`));
  }
  key(bridge, 'Tab', 1000);
  assert.equal(d.activeElement, r2, 'checked radio is the tab stop');
  key(bridge, 'ArrowDown', 1010);
  assert.equal(d.activeElement, r3);
  assert.equal(r3.checked, true);
  assert.equal(r2.checked, false);
  assert.deepEqual(seen, ['input:r3', 'change:r3']);
  key(bridge, 'ArrowDown', 1020);
  assert.equal(d.activeElement, r1, 'wraps to first');
  assert.equal(r1.checked, true);
  assert.equal(r3.checked, false);
  key(bridge, 'ArrowUp', 1030);
  assert.equal(d.activeElement, r3, 'wraps back to last');
  assert.equal(r3.checked, true);
  key(bridge, 'ArrowLeft', 1040);
  assert.equal(d.activeElement, r2);
  assert.equal(r2.checked, true);
  bridge.dispose();
});

test('M671 RK-1: arrow navigation skips disabled members', () => {
  const html = '<input id="r1" type="radio" name="g"><input id="r2" type="radio" name="g" disabled><input id="r3" type="radio" name="g">';
  const { d, bridge } = scene(html, []);
  const r3 = d.getElementById('r3');
  key(bridge, 'Tab', 1000);
  assert.equal(d.activeElement.id, 'r1');
  key(bridge, 'ArrowRight', 1010);
  assert.equal(d.activeElement, r3, 'disabled middle member skipped');
  assert.equal(r3.checked, true);
  bridge.dispose();
});

test('M671 RK-2/LB-2: Space and pointer click toggle checkbox; radio click selects and unchecks sibling', () => {
  const html = '<input id="cb" type="checkbox"><input id="r1" type="radio" name="g"><input id="r2" type="radio" name="g" checked>';
  const { d, bridge, layout } = scene(html, []);
  const cb = d.getElementById('cb');
  const r1 = d.getElementById('r1');
  const r2 = d.getElementById('r2');
  layout.set(cb, rect(0, 0, 20, 20));
  layout.set(r1, rect(30, 0, 20, 20));
  layout.set(r2, rect(60, 0, 20, 20));
  const events = [];
  cb.addEventListener('input', () => events.push('cb-input'));
  cb.addEventListener('change', () => events.push('cb-change'));
  r1.addEventListener('input', () => events.push('r1-input'));
  r1.addEventListener('change', () => events.push('r1-change'));
  key(bridge, 'Tab', 1000);
  assert.equal(d.activeElement, cb);
  bridge.handleInput({ type: 'keydown', key: ' ', timeStamp: 1010 });
  assert.equal(cb.checked, false, 'M722: Space activates on keyup, not keydown');
  bridge.handleInput({ type: 'keyup', key: ' ', timeStamp: 1014 });
  assert.equal(cb.checked, true, 'Space toggles checkbox on (keyup)');
  assert.deepEqual(events, ['cb-input', 'cb-change']);
  bridge.handleInput({ type: 'keydown', key: ' ', timeStamp: 1020 });
  bridge.handleInput({ type: 'keyup', key: ' ', timeStamp: 1024 });
  assert.equal(cb.checked, false, 'second Space toggles off');
  // pointer click on r1 (checked sibling r2 unchecks)
  pointerDownOn(bridge, 35, 5, 2000);
  bridge.handleInput({
    type: 'pointerup', x: 35, y: 5, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', timeStamp: 2004,
  });
  assert.equal(r1.checked, true);
  assert.equal(r2.checked, false);
  assert.ok(events.includes('r1-input') && events.includes('r1-change'));
  bridge.dispose();
});

test('M671 RK-2: preventDefault on click rolls back checkedness (checkbox and radio)', () => {
  const html = '<input id="cb" type="checkbox"><input id="r1" type="radio" name="g"><input id="r2" type="radio" name="g" checked>';
  const { d, bridge, layout } = scene(html, []);
  const cb = d.getElementById('cb');
  const r1 = d.getElementById('r1');
  const r2 = d.getElementById('r2');
  layout.set(cb, rect(0, 0, 20, 20));
  layout.set(r1, rect(30, 0, 20, 20));
  cb.addEventListener('click', (e) => e.preventDefault());
  r1.addEventListener('click', (e) => e.preventDefault());
  pointerDownOn(bridge, 5, 5, 1000);
  bridge.handleInput({
    type: 'pointerup', x: 5, y: 5, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', timeStamp: 1004,
  });
  assert.equal(cb.checked, false, 'checkbox rollback');
  pointerDownOn(bridge, 35, 5, 2000);
  bridge.handleInput({
    type: 'pointerup', x: 35, y: 5, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', timeStamp: 2004,
  });
  assert.equal(r1.checked, false, 'radio target rollback');
  assert.equal(r2.checked, true, 'previous sibling restored');
  bridge.dispose();
});

// --- LB: label activation ---

test('M671 LB-1: clicking a label focuses and activates its control (for= and wrapped)', () => {
  const html = '<label id="lab" for="cb">x</label><input id="cb" type="checkbox">';
  const { d, bridge, layout } = scene(html, []);
  const lab = d.getElementById('lab');
  const cb = d.getElementById('cb');
  layout.set(lab, rect(0, 0, 100, 30));
  layout.set(cb, rect(120, 0, 20, 20));
  pointerDownOn(bridge, 10, 10, 1000);
  assert.equal(d.activeElement, cb, 'label press focuses control');
  bridge.handleInput({
    type: 'pointerup', x: 10, y: 10, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', timeStamp: 1004,
  });
  assert.equal(cb.checked, true, 'label click forwards activation');
  bridge.dispose();

  const s2 = scene('<label id="lab2">y<input id="cb2" type="checkbox"></label>', []);
  const lab2 = s2.d.getElementById('lab2');
  const cb2 = s2.d.getElementById('cb2');
  s2.layout.set(lab2, rect(0, 0, 100, 30));
  s2.layout.set(cb2, rect(120, 0, 20, 20));
  pointerDownOn(s2.bridge, 10, 10, 2000);
  assert.equal(s2.d.activeElement, cb2, 'wrapped control focused');
  s2.bridge.handleInput({
    type: 'pointerup', x: 10, y: 10, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', timeStamp: 2004,
  });
  assert.equal(cb2.checked, true, 'wrapped control activated');
  s2.bridge.dispose();
});

test('M671 LB-1: click on interactive descendant inside label does not re-forward', () => {
  const html = '<label id="lab"><button id="btn">b</button><input id="cb" type="checkbox"></label>';
  const { d, bridge, layout } = scene(html, []);
  const btn = d.getElementById('btn');
  const cb = d.getElementById('cb');
  layout.set(btn, rect(0, 0, 60, 30));
  layout.set(cb, rect(80, 0, 20, 20));
  let btnClicks = 0;
  btn.addEventListener('click', () => { btnClicks += 1; });
  pointerDownOn(bridge, 10, 10, 1000);
  assert.equal(d.activeElement, btn, 'inner button focused, not the checkbox');
  bridge.handleInput({
    type: 'pointerup', x: 10, y: 10, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', timeStamp: 1004,
  });
  assert.equal(btnClicks, 1, 'exactly one click on the button');
  assert.equal(cb.checked, false, 'label does not also activate the checkbox');
  bridge.dispose();
});

test('M671 LB-2/LB-3: disabled control and disabled-fieldset label do not activate', () => {
  // disabled target via for=
  const s1 = scene('<label id="lab" for="cb">x</label><input id="cb" type="checkbox" disabled>', []);
  const lab = s1.d.getElementById('lab');
  const cb = s1.d.getElementById('cb');
  s1.layout.set(lab, rect(0, 0, 100, 30));
  s1.layout.set(cb, rect(120, 0, 20, 20));
  pointerDownOn(s1.bridge, 10, 10, 1000);
  assert.notEqual(s1.d.activeElement, cb);
  s1.bridge.handleInput({
    type: 'pointerup', x: 10, y: 10, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', timeStamp: 1004,
  });
  assert.equal(cb.checked, false);
  s1.bridge.dispose();

  // label inside disabled fieldset (outside first legend) must not activate control outside too
  const s2 = scene('<fieldset disabled><label id="lab2" for="cb2">x</label></fieldset><input id="cb2" type="checkbox">', []);
  const lab2 = s2.d.getElementById('lab2');
  const cb2 = s2.d.getElementById('cb2');
  s2.layout.set(lab2, rect(0, 0, 100, 30));
  s2.layout.set(cb2, rect(120, 0, 20, 20));
  pointerDownOn(s2.bridge, 10, 10, 1000);
  assert.notEqual(s2.d.activeElement, cb2);
  s2.bridge.handleInput({
    type: 'pointerup', x: 10, y: 10, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', timeStamp: 1004,
  });
  assert.equal(cb2.checked, false, 'fieldset-disabled label must not forward');
  s2.bridge.dispose();

  // label inside first legend of a disabled fieldset still activates
  const s3 = scene('<fieldset disabled><legend><label id="lab3" for="cb3">x</label></legend></fieldset><input id="cb3" type="checkbox">', []);
  const lab3 = s3.d.getElementById('lab3');
  const cb3 = s3.d.getElementById('cb3');
  s3.layout.set(lab3, rect(0, 0, 100, 30));
  s3.layout.set(cb3, rect(120, 0, 20, 20));
  pointerDownOn(s3.bridge, 10, 10, 1000);
  s3.bridge.handleInput({
    type: 'pointerup', x: 10, y: 10, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', timeStamp: 1004,
  });
  assert.equal(cb3.checked, true, 'first-legend exemption applies');
  assert.equal(isDisabledForInteraction(lab3), false);
  s3.bridge.dispose();
});
