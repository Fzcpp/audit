/**
 * M799 follow-ups after M773 (hover/mouseup/touch-restore):
 * click synthesis gaps found by live probes on the M773 tip:
 *  - auxclick: button 1/2 (middle/right) release never synthesized anything;
 *    pointerup/mouseup handlers gated on button===0, so right/middle clicks
 *    vanished. UI Events browsers dispatch auxclick (button 1/2, detail 1,
 *    bubbles/cancelable) after the up event. bridge now plans button 1/2
 *    releases and synthesizeClick emits auxclick (no click, no default
 *    activation, main-click chain invalidated).
 *  - dblclick: second consecutive main click emitted click detail 2 but no
 *    dblclick. bridge now emits dblclick (detail 2) right after the second
 *    click; third click does not repeat it.
 *  - click-chain radius: detail chain reused the movement threshold (4px);
 *    a second click landing 4-5px away (still a browser double-click) reset
 *    detail to 1. Chain radius is now max(5px, threshold).
 *  - Space :active: Space keydown left the focused button without :active
 *    although M722's comment documents keyup activation timing keeping the
 *    pressed state. Space-pending element now joins the :active chain until
 *    keyup/drift/disconnect.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { createAirInputBridge as createAirInputBridgeCore } from '../../src/air-input/bridge.mjs';
import { getHitCore } from './helpers.mjs';
const createAirInputBridge = (options = {}) => createAirInputBridgeCore({ core: getHitCore(), ...options });

function rect(x, y, w, h) { return { x, y, width: w, height: h }; }
function rectMap(entries) {
  const map = new Map(entries);
  return (node) => map.get(node) || null;
}
function scene(html, rectsFor, bridgeOptions = {}) {
  const d = createVirtualDocument(null);
  d.body.innerHTML = html;
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: rectsFor(d), ...bridgeOptions });
  return { d, bridge };
}
function pd(x, y, ts, extra = {}) { return { type: 'pointerdown', x, y, button: 0, buttons: Math.max(1, extra.button ? (1 << extra.button) : 1), pointerId: 1, pointerType: 'mouse', timeStamp: ts, ...extra }; }
function pu(x, y, ts, extra = {}) { return { type: 'pointerup', x, y, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', timeStamp: ts, ...extra }; }
function md(x, y, ts, extra = {}) { return { type: 'mousedown', x, y, button: 0, buttons: 1, timeStamp: ts, ...extra }; }
function mu(x, y, ts, extra = {}) { return { type: 'mouseup', x, y, button: 0, buttons: 0, timeStamp: ts, ...extra }; }
function pclick(b, x, y, ts, button = 0) {
  b.handleInput(pd(x, y, ts, { button, buttons: button === 2 ? 2 : button === 1 ? 4 : 1 }));
  b.handleInput(pu(x, y, ts + 5, { button }));
}
function labelOf(el) { return el.id || el.tagName || 'doc'; }
function collect(el, types, log) {
  for (const t of types) el.addEventListener(t, (e) => log.push([t, labelOf(el), e.detail, e.button, e.bubbles, e.cancelable]));
}
const CLICK_FAMILY = ['click', 'dblclick', 'auxclick'];

test('M799 A1: right pointer release emits pointerup -> mouseup -> auxclick (no click, no dblclick)', () => {
  const { d, bridge } = scene('<div id="a"></div>', (doc) => {
    const a = doc.getElementById('a');
    return rectMap([[a, rect(0, 0, 100, 100)]]);
  });
  const a = d.getElementById('a');
  const log = [];
  for (const t of ['pointerup', 'mouseup', ...CLICK_FAMILY]) collect(a, [t], log);
  bridge.handleInput(pd(10, 10, 1000, { button: 2, buttons: 2 }));
  log.length = 0;
  bridge.handleInput(pu(10, 10, 1005, { button: 2, buttons: 0 }));
  assert.deepEqual(log, [
    ['pointerup', 'a', 0, 2, true, true],
    ['mouseup', 'a', 0, 2, true, true],
    ['auxclick', 'a', 1, 2, true, true],
  ]);
  assert.equal(bridge.getState().stats.auxclicks, 1);
  assert.equal(bridge.getState().stats.dblclicks, 0);
  assert.equal(bridge.getState().stats.clicks, 0);
  bridge.dispose();
});

test('M799 A2: middle mouse release emits auxclick (button 1) with no click; moved/cross-target/prevented suppress', () => {
  const { d, bridge } = scene('<div id="c"><button id="b1">1</button><button id="b2">2</button></div>', (doc) => {
    const c = doc.getElementById('c'); const b1 = doc.getElementById('b1'); const b2 = doc.getElementById('b2');
    return rectMap([[c, rect(0, 0, 200, 60)], [b1, rect(0, 0, 80, 30)], [b2, rect(100, 0, 80, 30)]]);
  });
  const b1 = d.getElementById('b1'); const b2 = d.getElementById('b2');
  const log = [];
  collect(b1, CLICK_FAMILY, log); collect(b2, CLICK_FAMILY, log);

  bridge.handleInput(md(20, 10, 1000, { button: 1, buttons: 4 }));
  bridge.handleInput(mu(20, 10, 1005, { button: 1, buttons: 0 }));
  assert.deepEqual(log, [['auxclick', 'b1', 1, 1, true, true]], 'middle explicit-mouse release');

  log.length = 0;
  bridge.handleInput(md(120, 10, 2000, { button: 2, buttons: 2 }));
  bridge.handleInput({ type: 'mousemove', x: 140, y: 10, timeStamp: 2002 });
  bridge.handleInput(mu(140, 10, 2005, { button: 2, buttons: 0 }));
  assert.deepEqual(log, [], 'moved right release: no auxclick');

  log.length = 0;
  bridge.handleInput(md(20, 10, 3000, { button: 2, buttons: 2 }));
  bridge.handleInput(mu(120, 10, 3005, { button: 2, buttons: 0 }));
  assert.deepEqual(log, [], 'cross-target right release: no auxclick');

  let prevented = 0;
  b1.addEventListener('mouseup', (e) => { e.preventDefault(); prevented += 1; }, { once: true });
  bridge.handleInput(md(20, 10, 4000, { button: 2, buttons: 2 }));
  bridge.handleInput(mu(20, 10, 4005, { button: 2, buttons: 0 }));
  assert.deepEqual(log, [], 'mouseup-prevented: no auxclick');
  assert.equal(prevented, 1);
  bridge.dispose();
});

test('M799 A3: ptrdown-prevented right press emits no auxclick; auxclick does not toggle checkbox', () => {
  const { d, bridge } = scene('<input id="cb" type="checkbox">', (doc) => {
    const cb = doc.getElementById('cb');
    return rectMap([[cb, rect(0, 0, 60, 30)]]);
  });
  const cb = d.getElementById('cb');
  const log = [];
  collect(cb, CLICK_FAMILY, log);
  pclick(bridge, 10, 10, 1000, 2);
  assert.deepEqual(log, [['auxclick', 'cb', 1, 2, true, true]]);
  assert.equal(cb.checked, false, 'auxclick has no activation behavior');

  log.length = 0;
  cb.addEventListener('pointerdown', (e) => e.preventDefault(), { once: true });
  pclick(bridge, 10, 10, 2000, 2);
  assert.deepEqual(log, [], 'pointerdown-prevented right press: no auxclick');
  bridge.dispose();
});

test('M799 D1: second consecutive main click emits click(detail 2) then dblclick(detail 2); third does not repeat', () => {
  const { d, bridge } = scene('<button id="b1">1</button>', (doc) => {
    const b1 = doc.getElementById('b1');
    return rectMap([[b1, rect(0, 0, 100, 40)]]);
  });
  const b1 = d.getElementById('b1');
  const log = [];
  collect(b1, CLICK_FAMILY, log);
  pclick(bridge, 10, 10, 1000);
  pclick(bridge, 10, 10, 1200);
  pclick(bridge, 10, 10, 1400);
  assert.deepEqual(log, [
    ['click', 'b1', 1, 0, true, true],
    ['click', 'b1', 2, 0, true, true],
    ['dblclick', 'b1', 2, 0, true, true],
    ['click', 'b1', 3, 0, true, true],
  ]);
  assert.equal(bridge.getState().stats.dblclicks, 1);
  assert.equal(bridge.getState().stats.clicks, 3);
  bridge.dispose();
});

test('M799 D2: second click 4.5px away (above 4px move threshold, within 5px chain) still chains to dblclick; 6px breaks', () => {
  const { d, bridge } = scene('<button id="b1">1</button>', (doc) => {
    const b1 = doc.getElementById('b1');
    return rectMap([[b1, rect(0, 0, 200, 60)]]);
  });
  const b1 = d.getElementById('b1');
  const log = [];
  collect(b1, [...CLICK_FAMILY], log);
  // Pair 1: clicks at (10,10) then (14.5,10) — 4.5px apart, each down/up within
  // threshold of itself so both fire click; chain distance 4.5 <= 5.
  pclick(bridge, 10, 10, 1000);
  pclick(bridge, 14.5, 10, 1200);
  assert.deepEqual(log.map(([t, , det]) => [t, det]), [
    ['click', 1], ['click', 2], ['dblclick', 2],
  ], '4.5px second click chains');

  log.length = 0;
  // Pair 2 (fresh chain after interval): second click 6px away breaks chain.
  pclick(bridge, 10, 10, 5000);
  pclick(bridge, 16, 10, 5200);
  assert.deepEqual(log.map(([t, , det]) => [t, det]), [
    ['click', 1], ['click', 1],
  ], '6px second click resets detail, no dblclick');
  bridge.dispose();
});

test('M799 D3: chain breaks on delay > interval and on interleaved auxclick; explicit mouse double-click chains too', () => {
  const { d, bridge } = scene('<button id="b1">1</button>', (doc) => {
    const b1 = doc.getElementById('b1');
    return rectMap([[b1, rect(0, 0, 100, 40)]]);
  });
  const b1 = d.getElementById('b1');
  const log = [];
  collect(b1, CLICK_FAMILY, log);
  function mclick(x, y, ts) {
    bridge.handleInput(md(x, y, ts));
    bridge.handleInput(mu(x, y, ts + 5));
  }
  mclick(10, 10, 1000);
  mclick(10, 10, 2000); // 1000ms later: chain expired
  assert.deepEqual(log.map(([t, , det]) => [t, det]), [['click', 1], ['click', 1]]);
  log.length = 0;
  mclick(10, 10, 3000);
  pclick(bridge, 10, 10, 3100, 2); // right button interleave invalidates chain
  mclick(10, 10, 3200);
  assert.deepEqual(log, [
    ['click', 'b1', 1, 0, true, true],
    ['auxclick', 'b1', 1, 2, true, true],
    ['click', 'b1', 1, 0, true, true],
  ], 'auxclick interleave breaks detail chain, no dblclick');

  log.length = 0;
  mclick(10, 10, 4000);
  mclick(10, 10, 4200);
  assert.deepEqual(log.map(([t, , det]) => [t, det]), [
    ['click', 1], ['click', 2], ['dblclick', 2],
  ], 'explicit mouse channel double-click chains');
  bridge.dispose();
});

test('M799 S1: Space keydown sets :active on focused button (+ ancestors); keyup clears and activates', () => {
  const { d, bridge } = scene('<div id="c"><button id="b1">1</button></div>', (doc) => {
    const c = doc.getElementById('c'); const b1 = doc.getElementById('b1');
    return rectMap([[c, rect(0, 0, 200, 60)], [b1, rect(0, 0, 80, 30)]]);
  });
  const c = d.getElementById('c'); const b1 = d.getElementById('b1');
  let clicks = 0;
  b1.addEventListener('click', () => { clicks += 1; });
  b1.focus();
  assert.equal(b1._hasPseudo('active'), false);
  bridge.handleInput({ type: 'keydown', key: ' ', code: 'Space', timeStamp: 1000 });
  assert.equal(b1._hasPseudo('active'), true, 'Space keydown presses :active');
  assert.equal(c._hasPseudo('active'), true, 'ancestor chain active');
  assert.equal(clicks, 0, 'no click on keydown');
  bridge.handleInput({ type: 'keyup', key: ' ', code: 'Space', timeStamp: 1010 });
  assert.equal(b1._hasPseudo('active'), false, 'keyup clears :active');
  assert.equal(c._hasPseudo('active'), false);
  assert.equal(clicks, 1, 'Space keyup activates');
  bridge.dispose();
});

test('M799 S2: Space :active clears on focus drift and keydown-preventDefault; repeat does not flicker', () => {
  const { d, bridge } = scene('<button id="b1">1</button><button id="b2">2</button>', () => () => null);
  const b1 = d.getElementById('b1'); const b2 = d.getElementById('b2');
  let clicks = 0;
  b1.addEventListener('click', () => { clicks += 1; });

  b1.focus();
  bridge.handleInput({ type: 'keydown', key: ' ', code: 'Space', timeStamp: 1000 });
  assert.equal(b1._hasPseudo('active'), true);
  bridge.handleInput({ type: 'keydown', key: ' ', code: 'Space', repeat: true, timeStamp: 1005 });
  assert.equal(b1._hasPseudo('active'), true, 'repeat keydown keeps :active');
  b2.focus(); // drift between down and up
  bridge.handleInput({ type: 'keyup', key: ' ', code: 'Space', timeStamp: 1010 });
  assert.equal(b1._hasPseudo('active'), false, 'drift + keyup clears :active');
  assert.equal(b2._hasPseudo('active'), false);
  assert.equal(clicks, 0, 'drift suppresses activation');

  b1.focus();
  b1.addEventListener('keydown', (e) => { if (e.key === ' ') e.preventDefault(); }, { once: true });
  bridge.handleInput({ type: 'keydown', key: ' ', code: 'Space', timeStamp: 2000 });
  assert.equal(b1._hasPseudo('active'), false, 'prevented keydown never presses :active');
  bridge.handleInput({ type: 'keyup', key: ' ', code: 'Space', timeStamp: 2010 });
  assert.equal(clicks, 0);
  bridge.dispose();
});

test('M799 S3: non-Space keys and Space on link do not press :active-pseudo chain', () => {
  const { d, bridge } = scene('<a id="lk" href="#x">L</a><button id="b1">1</button>', () => () => null);
  const lk = d.getElementById('lk'); const b1 = d.getElementById('b1');
  lk.focus();
  bridge.handleInput({ type: 'keydown', key: ' ', code: 'Space', timeStamp: 1000 });
  assert.equal(lk._hasPseudo('active'), false, 'link Space: no keyboard :active (Space scrolls)');
  bridge.handleInput({ type: 'keyup', key: ' ', code: 'Space', timeStamp: 1010 });
  b1.focus();
  bridge.handleInput({ type: 'keydown', key: 'Enter', timeStamp: 2000 });
  assert.equal(b1._hasPseudo('active'), false, 'Enter keydown: no lingering :active (activates immediately)');
  bridge.dispose();
});

test('M799 S4: Space :active clears immediately on external focus drift and blur (no keyup needed)', () => {
  const { d, bridge } = scene('<div id="c"><button id="b1">1</button><button id="b2">2</button></div>', (doc) => {
    const c = doc.getElementById('c'); const b1 = doc.getElementById('b1'); const b2 = doc.getElementById('b2');
    return rectMap([[c, rect(0, 0, 200, 60)], [b1, rect(0, 0, 80, 30)], [b2, rect(100, 0, 80, 30)]]);
  });
  const c = d.getElementById('c'); const b1 = d.getElementById('b1'); const b2 = d.getElementById('b2');
  let clicks = 0;
  b1.addEventListener('click', () => { clicks += 1; });

  b1.focus();
  bridge.handleInput({ type: 'keydown', key: ' ', code: 'Space', timeStamp: 1000 });
  assert.equal(b1._hasPseudo('active'), true, 'Space presses b1 chain');
  b2.focus(); // external drift while Space held — no keyup sent
  assert.equal(b1._hasPseudo('active'), false, 'external focus() clears b1 :active immediately');
  assert.equal(c._hasPseudo('active'), false, 'ancestor :active cleared with drift');
  assert.equal(b2._hasPseudo('active'), false, 'new focus element is not active');
  bridge.handleInput({ type: 'keyup', key: ' ', code: 'Space', timeStamp: 1010 });
  assert.equal(clicks, 0, 'drifted activation still suppressed at keyup');

  b1.focus();
  bridge.handleInput({ type: 'keydown', key: ' ', code: 'Space', timeStamp: 2000 });
  assert.equal(b1._hasPseudo('active'), true);
  b1.blur(); // external blur while Space held — no keyup sent
  assert.equal(b1._hasPseudo('active'), false, 'external blur() clears b1 :active immediately');
  bridge.handleInput({ type: 'keyup', key: ' ', code: 'Space', timeStamp: 2010 });
  assert.equal(clicks, 0);
  bridge.dispose();
});

test('M799 S5: Space :active clears immediately on bridge Tab and on dispose while held', () => {
  const { d, bridge } = scene('<button id="b1">1</button><button id="b2">2</button>', () => () => null);
  const b1 = d.getElementById('b1'); const b2 = d.getElementById('b2');
  let clicks = 0;
  b1.addEventListener('click', () => { clicks += 1; });

  b1.focus();
  bridge.handleInput({ type: 'keydown', key: ' ', code: 'Space', timeStamp: 1000 });
  assert.equal(b1._hasPseudo('active'), true);
  bridge.handleInput({ type: 'keydown', key: 'Tab', timeStamp: 1005 });
  assert.equal(d.activeElement, b2, 'Tab moved focus to b2');
  assert.equal(b1._hasPseudo('active'), false, 'Tab clears previous :active immediately');
  assert.equal(b2._hasPseudo('active'), false);
  bridge.handleInput({ type: 'keyup', key: ' ', code: 'Space', timeStamp: 1010 });
  assert.equal(clicks, 0, 'Space keyup after Tab does not activate b1');

  b1.focus();
  bridge.handleInput({ type: 'keydown', key: ' ', code: 'Space', timeStamp: 2000 });
  assert.equal(b1._hasPseudo('active'), true);
  bridge.dispose(); // Space still held — no keyup sent
  assert.equal(b1._hasPseudo('active'), false, 'dispose clears Space :active immediately');
});
