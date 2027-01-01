/**
 * M773 follow-ups after M743 hover states.
 *
 * M743 wired hover boundary events (pointer/mouse enter/leave/over/out) to the
 * mouse/pen channel and gated the synthesized mouse family on compatMouse and
 * the per-press compatSuppressed latch. Three concrete gaps remained in scope:
 *  - G1 explicit-mouse mouseup never reconciled hover: mousedown on b1 followed
 *    by mouseup directly over b2 (no intervening mousemove) left :hover and the
 *    boundary chain on b1 until the next mousemove, unlike pointerup which
 *    recomputes from the release hit. handleMouseUp now mirrors pointerup.
 *  - G2 touch-hijack restore lost relatedTarget: a touch press hijacks the
 *    visible :hover chain (touch itself dispatches no boundary events); when
 *    the touch lifts, the restored mouse boundaries were diffed from an empty
 *    previous chain, so leaves/relatedTarget vanished and a same-target
 *    restore (touch and mouse over the same element) wrongly stayed silent
 *    even though the mouse observer had already received leaves at touchdown.
 *    The bridge now remembers the hijack chain and diffs the restore against
 *    it (empty previous chain when the restore target equals the touch
 *    target, so enters re-fire against null relatedTarget).
 *  - G3 lifecycle during hijack: disconnect during an active touch hijack
 *    must not re-send leaves (already sent at touchdown) and must clear the
 *    remembered hijack chain so a reconnected move enters fresh.
 *
 * Verified-correct pins (no code change): touch-only sessions dispatch no
 * boundary events at all; explicit mouseup during a touch hijack updates the
 * mouse chain silently and the restore diff lands on touchup.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { createAirInputBridge as createAirInputBridgeCore } from '../../src/air-input/bridge.mjs';
import { getHitCore } from './helpers.mjs';
const createAirInputBridge = (options = {}) => createAirInputBridgeCore({ core: getHitCore(), ...options });

const BOUNDARY = ['pointerout', 'mouseout', 'pointerleave', 'mouseleave', 'pointerenter', 'mouseenter', 'pointerover', 'mouseover'];

function rectMap(entries) {
  const map = new Map(entries);
  return (node) => map.get(node) || null;
}
function rect(x, y, w, h) { return { x, y, width: w, height: h }; }

function scene(html, rectsFor, bridgeOptions = {}) {
  const d = createVirtualDocument(null);
  d.body.innerHTML = html;
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: rectsFor(d), ...bridgeOptions });
  return { d, bridge };
}

function labelOf(el) { return el.id || el.tagName || 'doc'; }
function relId(e) { return e.relatedTarget ? labelOf(e.relatedTarget) : null; }
function collectBoundary(els, log) {
  for (const el of els) {
    for (const t of BOUNDARY) {
      el.addEventListener(t, (e) => log.push([t, labelOf(el), relId(e)]));
    }
  }
}
function pm(x, y, ts = 1000) { return { type: 'pointermove', x, y, pointerId: 1, pointerType: 'mouse', timeStamp: ts }; }
function touchDown(x, y, ts = 1010) { return { type: 'pointerdown', x, y, pointerId: 7, pointerType: 'touch', button: 0, buttons: 1, timeStamp: ts }; }
function touchUp(x, y, ts = 1020) { return { type: 'pointerup', x, y, pointerId: 7, pointerType: 'touch', button: 0, buttons: 0, timeStamp: ts }; }

function twoButtonScene(bridgeOptions = {}) {
  return scene('<div id="c"><button id="b1">1</button><button id="b2">2</button></div>', (doc) => {
    const c = doc.getElementById('c'); const b1 = doc.getElementById('b1'); const b2 = doc.getElementById('b2');
    return rectMap([[c, rect(0, 0, 200, 60)], [b1, rect(0, 0, 80, 30)], [b2, rect(100, 0, 80, 30)]]);
  }, bridgeOptions);
}

test('M773 G1: explicit mouseup over another element recomputes hover and fires boundaries without an intervening mousemove', () => {
  const { d, bridge } = twoButtonScene();
  const c = d.getElementById('c'); const b1 = d.getElementById('b1'); const b2 = d.getElementById('b2');
  const log = [];
  collectBoundary([b1, b2, c], log);
  bridge.handleInput({ type: 'mousedown', x: 20, y: 10, button: 0, buttons: 1, timeStamp: 1000 });
  assert.equal(bridge.getState().hovered, b1);
  log.length = 0;
  bridge.handleInput({ type: 'mouseup', x: 120, y: 10, button: 0, buttons: 0, timeStamp: 1010 });
  assert.deepEqual(log, [
    ['pointerout', 'b1', 'b2'], ['pointerout', 'c', 'b2'],
    ['mouseout', 'b1', 'b2'], ['mouseout', 'c', 'b2'],
    ['pointerleave', 'b1', 'b2'], ['mouseleave', 'b1', 'b2'],
    ['pointerenter', 'b2', 'b1'], ['mouseenter', 'b2', 'b1'],
    ['pointerover', 'b2', 'b1'], ['pointerover', 'c', 'b1'],
    ['mouseover', 'b2', 'b1'], ['mouseover', 'c', 'b1'],
  ]);
  assert.equal(bridge.getState().hovered, b2);
  assert.equal(b1._hasPseudo('hover'), false);
  assert.equal(b2._hasPseudo('hover'), true);
});

test('M773 G1-off: mouseup over empty space clears hover with leaves (explicit channel parity with pointerup)', () => {
  const { d, bridge } = twoButtonScene();
  const b1 = d.getElementById('b1'); const b2 = d.getElementById('b2');
  const log = [];
  collectBoundary([b1, b2], log);
  bridge.handleInput({ type: 'mousedown', x: 20, y: 10, button: 0, buttons: 1, timeStamp: 1000 });
  log.length = 0;
  bridge.handleInput({ type: 'mouseup', x: 900, y: 300, button: 0, buttons: 0, timeStamp: 1010 });
  assert.deepEqual(log, [
    ['pointerout', 'b1', null], ['mouseout', 'b1', null],
    ['pointerleave', 'b1', null], ['mouseleave', 'b1', null],
  ]);
  assert.equal(bridge.getState().hovered, null);
  assert.equal(b1._hasPseudo('hover'), false);
});

test('M773 G2: touch hijack restore diffs against the touch chain (relatedTarget points at the touch target)', () => {
  const { d, bridge } = twoButtonScene();
  const c = d.getElementById('c'); const b1 = d.getElementById('b1'); const b2 = d.getElementById('b2');
  const log = [];
  collectBoundary([b1, b2, c], log);
  bridge.handleInput(pm(20, 10));
  log.length = 0;
  bridge.handleInput(touchDown(120, 10));
  // Touch itself dispatches no boundary events, but the mouse observer's
  // chain is closed out (leaves against null) so it does not go stale.
  assert.deepEqual(log, [
    ['pointerout', 'b1', null], ['pointerout', 'c', null],
    ['mouseout', 'b1', null], ['mouseout', 'c', null],
    ['pointerleave', 'b1', null], ['mouseleave', 'b1', null],
    ['pointerleave', 'c', null], ['mouseleave', 'c', null],
  ]);
  assert.equal(b2._hasPseudo('hover'), true, 'touch still paints :hover on its chain');
  log.length = 0;
  bridge.handleInput(touchUp(120, 10));
  // Restore to the mouse position (b1): leaves name the touch target b2 as
  // relatedTarget and enters name it as the previous target.
  assert.deepEqual(log, [
    ['pointerout', 'b2', 'b1'], ['pointerout', 'c', 'b1'],
    ['mouseout', 'b2', 'b1'], ['mouseout', 'c', 'b1'],
    ['pointerleave', 'b2', 'b1'], ['mouseleave', 'b2', 'b1'],
    ['pointerenter', 'b1', 'b2'], ['mouseenter', 'b1', 'b2'],
    ['pointerover', 'b1', 'b2'], ['pointerover', 'c', 'b2'],
    ['mouseover', 'b1', 'b2'], ['mouseover', 'c', 'b2'],
  ]);
  assert.equal(bridge.getState().hovered, b1);
  assert.equal(b1._hasPseudo('hover'), true);
  assert.equal(b2._hasPseudo('hover'), false);
});

test('M773 G2-same: touch and mouse over the same element re-enter on touchup (leaves were already sent at touchdown)', () => {
  const { d, bridge } = twoButtonScene();
  const c = d.getElementById('c'); const b1 = d.getElementById('b1');
  const log = [];
  collectBoundary([b1, d.getElementById('b2'), c], log);
  bridge.handleInput(pm(20, 10));
  log.length = 0;
  bridge.handleInput(touchDown(20, 10));
  assert.ok(log.some(([t, id]) => t === 'pointerleave' && id === 'b1'), 'touchdown closes the mouse chain out');
  log.length = 0;
  bridge.handleInput(touchUp(20, 10));
  assert.deepEqual(log, [
    ['pointerenter', 'c', null], ['mouseenter', 'c', null],
    ['pointerenter', 'b1', null], ['mouseenter', 'b1', null],
    ['pointerover', 'b1', null], ['pointerover', 'c', null],
    ['mouseover', 'b1', null], ['mouseover', 'c', null],
  ]);
  assert.equal(bridge.getState().hovered, b1);
  assert.equal(b1._hasPseudo('hover'), true);
});

test('M773 G2-touch-only: a touch-only session dispatches no boundary events and leaves no stale restore state', () => {
  const { d, bridge } = twoButtonScene();
  const b1 = d.getElementById('b1'); const b2 = d.getElementById('b2');
  const log = [];
  collectBoundary([b1, b2, d.getElementById('c')], log);
  bridge.handleInput(touchDown(20, 10, 1000));
  assert.equal(b1._hasPseudo('hover'), true);
  bridge.handleInput(touchUp(20, 10, 1010));
  assert.deepEqual(log, []);
  assert.equal(bridge.getState().hovered, null);
  // A later mouse move enters fresh (no ghost prev chain).
  bridge.handleInput(pm(120, 10, 1020));
  assert.ok(log.some(([t, id]) => t === 'pointerenter' && id === 'b2'));
  assert.equal(bridge.getState().hovered, b2);
});

test('M773 G3: disconnect during a touch hijack sends no duplicate leaves and reconnected moves enter fresh', () => {
  const { d, bridge } = twoButtonScene({ platform: { onInput: () => () => {}, getViewport: () => null } });
  const b1 = d.getElementById('b1'); const b2 = d.getElementById('b2');
  const log = [];
  collectBoundary([b1, b2], log);
  bridge.handleInput(pm(20, 10));
  bridge.handleInput(touchDown(120, 10));
  assert.equal(bridge.getState().hovered, b2);
  log.length = 0;
  assert.equal(bridge.connect(), true);
  assert.equal(bridge.disconnect(), true);
  assert.deepEqual(log, [], 'leaves were already sent at touchdown; disconnect must not resend');
  assert.equal(bridge.getState().hovered, null);
  assert.equal(b2._hasPseudo('hover'), false);
  assert.equal(bridge.connect(), true);
  bridge.handleInput(pm(120, 10, 2000));
  assert.deepEqual(log, [
    ['pointerenter', 'b2', null], ['mouseenter', 'b2', null],
    ['pointerover', 'b2', null], ['mouseover', 'b2', null],
  ]);
});

test('M773 G2-nested: restore leaves walk the full touch ancestor chain bottom-up', () => {
  const { d, bridge } = scene('<div id="c"><button id="b1">1</button><div id="ov"><button id="b2">2</button></div></div>', (doc) => {
    const map = new Map([
      [doc.getElementById('c'), rect(0, 0, 200, 60)],
      [doc.getElementById('b1'), rect(0, 0, 80, 30)],
      [doc.getElementById('ov'), rect(100, 0, 80, 60)],
      [doc.getElementById('b2'), rect(100, 0, 80, 30)],
    ]);
    return (node) => map.get(node) || null;
  });
  const b1 = d.getElementById('b1'); const b2 = d.getElementById('b2');
  const c = d.getElementById('c'); const ov = d.getElementById('ov');
  const log = [];
  collectBoundary([b1, b2, c, ov], log);
  bridge.handleInput(pm(20, 10));
  bridge.handleInput(touchDown(120, 10));
  assert.equal(bridge.getState().hovered, b2);
  log.length = 0;
  bridge.handleInput(touchUp(120, 10));
  // Shared ancestor c stays in both chains: leaves cover only b2..ov, related b1.
  assert.deepEqual(log, [
    ['pointerout', 'b2', 'b1'], ['pointerout', 'ov', 'b1'], ['pointerout', 'c', 'b1'],
    ['mouseout', 'b2', 'b1'], ['mouseout', 'ov', 'b1'], ['mouseout', 'c', 'b1'],
    ['pointerleave', 'b2', 'b1'], ['mouseleave', 'b2', 'b1'],
    ['pointerleave', 'ov', 'b1'], ['mouseleave', 'ov', 'b1'],
    ['pointerenter', 'b1', 'b2'], ['mouseenter', 'b1', 'b2'],
    ['pointerover', 'b1', 'b2'], ['pointerover', 'c', 'b2'],
    ['mouseover', 'b1', 'b2'], ['mouseover', 'c', 'b2'],
  ]);
});

test('M773 G1-during-touch: explicit mouseup during a touch hijack stays silent; the restore diff lands on touchup', () => {
  const { d, bridge } = twoButtonScene();
  const b1 = d.getElementById('b1'); const b2 = d.getElementById('b2');
  const log = [];
  collectBoundary([b1, b2], log);
  bridge.handleInput(pm(20, 10));
  bridge.handleInput(touchDown(120, 10));
  log.length = 0;
  bridge.handleInput({ type: 'mouseup', x: 20, y: 10, button: 0, buttons: 0, timeStamp: 1015 });
  assert.deepEqual(log, [], 'touch hijack still owns the visible hover chain');
  assert.equal(bridge.getState().hovered, b2);
  bridge.handleInput(touchUp(120, 10));
  assert.ok(log.some(([t, id, rel]) => t === 'pointerleave' && id === 'b2' && rel === 'b1'),
    'touchup restore diffs against the touch chain toward the mouseup position');
  assert.equal(bridge.getState().hovered, b1);
});
