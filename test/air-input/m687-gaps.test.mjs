/**
 * M687 air-input remaining gaps from M671 report: same-element pointer demotion of
 * :focus-visible, activation-key keyboard-modality promotion, StyleRecord per-axis
 * overflow conversion, label-forwarded click coordinates; regression pins for
 * modifier/keyup radio arrows, label for= non-labelable, legend nesting.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createAirInputBridge as createAirInputBridgeCore,
  isDisabledForInteraction,
} from '../../src/air-input/index.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import {
  OVERFLOW, STYLE_U32, createStyleRecord, writeStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { getHitCore } from './helpers.mjs';
const createAirInputBridge = (options = {}) => createAirInputBridgeCore({ core: getHitCore(), ...options });

function scene(html) {
  const d = createVirtualDocument();
  d.body.innerHTML = html;
  const layout = new Map();
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: (n) => layout.get(n) || null });
  return { d, bridge, layout };
}

function rect(x, y, w, h) { return { x, y, width: w, height: h }; }
function key(b, k, t, extra = {}) { return b.handleInput({ type: 'keydown', key: k, timeStamp: t, ...extra }); }
function press(b, x, y, t) {
  b.handleInput({ type: 'pointerdown', x, y, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', timeStamp: t });
}
function release(b, x, y, t) {
  b.handleInput({ type: 'pointerup', x, y, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', timeStamp: t });
}
function pseudos(el) { return el && el._pseudo ? [...el._pseudo].sort() : []; }

// --- FV-A: pointer re-press on the already (keyboard-)focused element demotes the ring ---

test('M687 FV-A: pointer re-press on keyboard-focused button hides :focus-visible; text input keeps it', () => {
  const { d, bridge, layout } = scene('<button id="b">b</button><input id="t" type="text">');
  const b = d.getElementById('b');
  const t = d.getElementById('t');
  layout.set(b, rect(0, 0, 100, 40));
  layout.set(t, rect(0, 50, 100, 30));
  let focusEvents = 0;
  b.addEventListener('focus', () => { focusEvents += 1; });
  key(bridge, 'Tab', 1000);
  assert.equal(d.activeElement, b);
  assert.ok(pseudos(b).includes('focus-visible'), 'keyboard modality ring');
  press(bridge, 10, 10, 2000);
  assert.equal(d.activeElement, b, 'still focused');
  assert.equal(pseudos(b).includes('focus-visible'), false, 'pointer modality demotes (M687)');
  assert.ok(pseudos(b).includes('focus'));
  assert.equal(focusEvents, 1, 'no duplicate focus event on same-element re-press');
  // text-like control: pointer focus keeps the ring even on re-press
  press(bridge, 10, 60, 3000);
  assert.equal(d.activeElement, t);
  assert.ok(pseudos(t).includes('focus-visible'), 'text input ring under pointer modality');
  key(bridge, 'Tab', 4000);
  assert.equal(d.activeElement, b);
  assert.ok(pseudos(b).includes('focus-visible'), 'Tab back to button restores ring');
  bridge.dispose();
});

// --- FV-B: activation keys promote keyboard modality ---

test('M687 FV-B: Space on pointer-focused button promotes :focus-visible and still clicks', () => {
  const { d, bridge, layout } = scene('<button id="b">b</button>');
  const b = d.getElementById('b');
  layout.set(b, rect(0, 0, 100, 40));
  let clicks = 0;
  b.addEventListener('click', () => { clicks += 1; });
  press(bridge, 10, 10, 1000);
  release(bridge, 10, 10, 1005);
  assert.equal(clicks, 1, 'pointer click');
  assert.equal(pseudos(b).includes('focus-visible'), false);
  bridge.handleInput({ type: 'keydown', key: ' ', timeStamp: 1100 });
  assert.ok(pseudos(b).includes('focus-visible'), 'Space keydown promotes the ring (M687)');
  assert.equal(clicks, 1, 'M722: Space click happens on keyup');
  bridge.handleInput({ type: 'keyup', key: ' ', timeStamp: 1105 });
  assert.equal(clicks, 2, 'keyboard click synthesized on keyup (M722)');
  assert.equal(bridge.getState().stats.keyboardClicks, 1);
  bridge.dispose();
});

test('M687 FV-B: Enter on pointer-focused non-activatable element promotes without click', () => {
  const { d, bridge, layout } = scene('<div id="p" tabindex="0">p</div>');
  const p = d.getElementById('p');
  layout.set(p, rect(0, 0, 100, 40));
  let clicks = 0;
  p.addEventListener('click', () => { clicks += 1; });
  press(bridge, 10, 10, 1000);
  assert.equal(d.activeElement, p);
  assert.equal(pseudos(p).includes('focus-visible'), false);
  key(bridge, 'Enter', 1100);
  assert.ok(pseudos(p).includes('focus-visible'), 'Enter promotes the ring');
  assert.equal(clicks, 0, 'no synthetic click for non-activatable element');
  bridge.dispose();
});

// --- SV-E: StyleRecord per-axis overflow computed-value conversion ---

test('M687 SV-E: StyleRecord overflow-x auto converts overflow-y visible to scrollable', () => {
  const { d, layout } = scene('<div id="sc"><button id="a">a</button><button id="b">b</button></div>');
  const sc = d.getElementById('sc');
  layout.set(sc, rect(0, 0, 200, 100));
  layout.set(d.getElementById('a'), rect(10, 10, 50, 30));
  layout.set(d.getElementById('b'), rect(10, 150, 50, 30));
  const rec = createStyleRecord();
  writeStyleU32(rec, STYLE_U32.OVERFLOW_X, OVERFLOW.AUTO);
  writeStyleU32(rec, STYLE_U32.OVERFLOW_Y, OVERFLOW.VISIBLE);
  writeStyleU32(rec, STYLE_U32.OVERFLOW_Y, OVERFLOW.VISIBLE);
  const bridge = createAirInputBridge({
    doc: d,
    getLayoutOf: (n) => layout.get(n) || null,
    getStyleOf: (n) => (n === sc ? rec : null),
  });
  key(bridge, 'Tab', 1000);
  key(bridge, 'Tab', 1010);
  assert.equal(d.activeElement.id, 'b');
  assert.equal(sc.scrollTop, 80, 'visible computes to auto per CSS Overflow 3 (M687)');
  bridge.dispose();
});

test('M687 SV-E: StyleRecord clip on one axis converts to hidden when other axis scrolls; both-visible never scrolls', () => {
  for (const [ox, oy, expected] of [
    [OVERFLOW.AUTO, OVERFLOW.CLIP, 80],
    [OVERFLOW.VISIBLE, OVERFLOW.VISIBLE, 0],
  ]) {
    const { d, layout } = scene('<div id="sc"><button id="a">a</button><button id="b">b</button></div>');
    const sc = d.getElementById('sc');
    layout.set(sc, rect(0, 0, 200, 100));
    layout.set(d.getElementById('a'), rect(10, 10, 50, 30));
    layout.set(d.getElementById('b'), rect(10, 150, 50, 30));
    const rec = createStyleRecord();
    writeStyleU32(rec, STYLE_U32.OVERFLOW_X, ox);
    writeStyleU32(rec, STYLE_U32.OVERFLOW_Y, oy);
    const bridge = createAirInputBridge({
      doc: d,
      getLayoutOf: (n) => layout.get(n) || null,
      getStyleOf: (n) => (n === sc ? rec : null),
    });
    key(bridge, 'Tab', 1000);
    key(bridge, 'Tab', 1010);
    assert.equal(sc.scrollTop, expected, `x=${ox} y=${oy}`);
    bridge.dispose();
  }
});

// --- LB-G: forwarded label click carries trigger coordinates ---

test('M687 LB-G: label-forwarded click carries pointer coordinates and pointerId', () => {
  const { d, bridge, layout } = scene('<label id="lab" for="cb">x</label><input id="cb" type="checkbox">');
  const lab = d.getElementById('lab');
  const cb = d.getElementById('cb');
  layout.set(lab, rect(0, 0, 100, 30));
  layout.set(cb, rect(120, 0, 20, 20));
  const seen = [];
  cb.addEventListener('click', (e) => seen.push([e.x, e.y, e.timeStamp, e.pointerId, e.fromKeyboard]));
  press(bridge, 10, 12, 1000);
  release(bridge, 10, 12, 1004);
  assert.equal(cb.checked, true);
  assert.deepEqual(seen, [[10, 12, 1004, 1, false]], 'forwarded click mirrors the trigger (M687)');
  bridge.dispose();
});

// --- Regression pins: verified-correct edges stay pinned ---

test('M687 RK-pin: modified arrows and arrow keyup do not move radio selection', () => {
  const { d, bridge } = scene('<input id="r1" type="radio" name="g" checked><input id="r2" type="radio" name="g">');
  key(bridge, 'Tab', 1000);
  assert.equal(d.activeElement.id, 'r1');
  for (const [k, extra] of [['ArrowDown', { ctrlKey: true }], ['ArrowDown', { altKey: true }], ['ArrowDown', { metaKey: true }]]) {
    key(bridge, k, 1010, extra);
    assert.equal(d.activeElement.id, 'r1', JSON.stringify(extra));
    assert.equal(d.getElementById('r2').checked, false);
  }
  bridge.handleInput({ type: 'keyup', key: 'ArrowDown', timeStamp: 1020 });
  assert.equal(d.activeElement.id, 'r1', 'keyup never navigates');
  key(bridge, 'ArrowDown', 1030);
  assert.equal(d.activeElement.id, 'r2', 'plain ArrowDown still navigates');
  bridge.dispose();
});

test('M687 LB-pin: for= to a non-labelable element yields no labeled control (no wrapped fallback)', () => {
  const { d, bridge, layout } = scene('<label id="lab" for="dv"><span id="dv">s</span><input id="cb" type="checkbox"></label>');
  const lab = d.getElementById('lab');
  const cb = d.getElementById('cb');
  layout.set(lab, rect(0, 0, 100, 30));
  layout.set(cb, rect(120, 0, 20, 20));
  press(bridge, 10, 10, 1000);
  release(bridge, 10, 10, 1004);
  assert.notEqual(d.activeElement, cb);
  assert.equal(cb.checked, false);
  bridge.dispose();
});

test('M687 LB-pin: label inside a span in the first legend activates; inside the second legend does not', () => {
  const s1 = scene('<fieldset disabled><legend><span><label id="lab" for="cb">x</label></span></legend></fieldset><input id="cb" type="checkbox">');
  const lab1 = s1.d.getElementById('lab');
  s1.layout.set(lab1, rect(0, 0, 100, 30));
  s1.layout.set(s1.d.getElementById('cb'), rect(120, 0, 20, 20));
  assert.equal(isDisabledForInteraction(lab1), false, 'first-legend exemption through nesting');
  press(s1.bridge, 10, 10, 1000);
  release(s1.bridge, 10, 10, 1004);
  assert.equal(s1.d.getElementById('cb').checked, true);
  s1.bridge.dispose();

  const s2 = scene('<fieldset disabled><legend>one</legend><legend><label id="lab" for="cb">x</label></legend></fieldset><input id="cb" type="checkbox">');
  const lab2 = s2.d.getElementById('lab');
  s2.layout.set(lab2, rect(0, 0, 100, 30));
  s2.layout.set(s2.d.getElementById('cb'), rect(120, 0, 20, 20));
  assert.equal(isDisabledForInteraction(lab2), true, 'second legend is not exempt');
  press(s2.bridge, 10, 10, 1000);
  release(s2.bridge, 10, 10, 1004);
  assert.equal(s2.d.getElementById('cb').checked, false);
  s2.bridge.dispose();
});
