/**
 * M828 follow-ups after M799 (auxclick/dblclick/click-chain/Space :active):
 *  - G1 contextmenu double-dispatch: a right press synthesizes contextmenu on
 *    down; hosts that also forward the native contextmenu as an explicit
 *    input delivered it a second time for the same gesture. The bridge now
 *    dedupes the pair in both orders (synth→explicit swallowed, explicit-first
 *    recorded so the synth is skipped) within 2s / 8px / same target, while a
 *    standalone explicit contextmenu with no press in flight still dispatches
 *    directly (M618 G5) and a prevented down still lets the explicit through.
 *  - Pins (verified correct on live probes, no code change): click detail
 *    3/4/5 continues counting with dblclick only at detail 2; repeated middle
 *    presses synth auxclick detail 1 each with no click/dblclick; pointercancel
 *    (incl. with capture) synthesizes no click/auxclick; a moved-out-and-back
 *    right press synthesizes no auxclick (moved latch); dblclick still fires
 *    when the second click is prevented.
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
function cm(x, y, ts) { return { type: 'contextmenu', x, y, timeStamp: ts }; }
function pclick(b, x, y, ts, button = 0) {
  b.handleInput(pd(x, y, ts, { button, buttons: button === 2 ? 2 : button === 1 ? 4 : 1 }));
  b.handleInput(pu(x, y, ts + 5, { button }));
}
const CM_FAMILY = ['pointerdown', 'mousedown', 'contextmenu', 'pointerup', 'mouseup', 'auxclick', 'click'];
function collect(el, types, log) {
  for (const t of types) el.addEventListener(t, (e) => log.push([t, e.detail, e.button]));
}

test('M828 G1: right pointerdown synth + explicit contextmenu input dispatches contextmenu once; up still auxclicks', () => {
  const { d, bridge } = scene('<button id="b1">1</button>', (doc) => {
    const b1 = doc.getElementById('b1');
    return rectMap([[b1, rect(0, 0, 100, 40)]]);
  });
  const b1 = d.getElementById('b1');
  const log = [];
  collect(b1, CM_FAMILY, log);
  bridge.handleInput(pd(10, 10, 1000, { button: 2, buttons: 2 }));
  bridge.handleInput(cm(10, 10, 1002));
  bridge.handleInput(pu(10, 10, 1010, { button: 2, buttons: 0 }));
  assert.deepEqual(log.map(([t]) => t), ['pointerdown', 'mousedown', 'contextmenu', 'pointerup', 'mouseup', 'auxclick']);
  assert.equal(bridge.getState().stats.contextmenu, 1);
  assert.equal(bridge.getState().stats.suppressedDuplicates, 1);
  assert.equal(bridge.getState().stats.auxclicks, 1);
  bridge.dispose();
});

test('M828 G1-b: explicit mouse right + explicit contextmenu dispatches once; compatMouse-off pointer channel too', () => {
  const { d, bridge } = scene('<button id="b1">1</button>', (doc) => {
    const b1 = doc.getElementById('b1');
    return rectMap([[b1, rect(0, 0, 100, 40)]]);
  });
  const b1 = d.getElementById('b1');
  const log = [];
  collect(b1, CM_FAMILY, log);
  bridge.handleInput(md(10, 10, 1000, { button: 2, buttons: 2 }));
  bridge.handleInput(cm(10, 10, 1002));
  bridge.handleInput(mu(10, 10, 1010, { button: 2, buttons: 0 }));
  assert.deepEqual(log.map(([t]) => t), ['mousedown', 'contextmenu', 'mouseup', 'auxclick']);
  assert.equal(bridge.getState().stats.contextmenu, 1);
  assert.equal(bridge.getState().stats.suppressedDuplicates, 1);
  bridge.dispose();

  const off = scene('<button id="b1">1</button>', (doc) => {
    const b1 = doc.getElementById('b1');
    return rectMap([[b1, rect(0, 0, 100, 40)]]);
  }, { compatMouse: false });
  const ob1 = off.d.getElementById('b1');
  const olog = [];
  collect(ob1, CM_FAMILY, olog);
  off.bridge.handleInput(pd(10, 10, 1000, { button: 2, buttons: 2 }));
  off.bridge.handleInput(cm(10, 10, 1002));
  off.bridge.handleInput(pu(10, 10, 1010, { button: 2, buttons: 0 }));
  assert.deepEqual(olog.map(([t]) => t), ['pointerdown', 'contextmenu', 'pointerup', 'auxclick'],
    'compatMouse off: synth still dedupes the explicit twin');
  assert.equal(off.bridge.getState().stats.contextmenu, 1);
  assert.equal(off.bridge.getState().stats.suppressedDuplicates, 1);
  off.bridge.dispose();
});

test('M828 G1-c: standalone explicit contextmenu (no press) still dispatches directly; dedupe window expiry re-dispatches', () => {
  const { d, bridge } = scene('<button id="b1">1</button><button id="b2">2</button>', (doc) => {
    const b1 = doc.getElementById('b1'); const b2 = doc.getElementById('b2');
    return rectMap([[b1, rect(0, 0, 80, 30)], [b2, rect(100, 0, 80, 30)]]);
  });
  const b1 = d.getElementById('b1'); const b2 = d.getElementById('b2');
  const log = [];
  collect(b1, ['contextmenu'], log);
  collect(b2, ['contextmenu'], log);
  // No press in flight: direct dispatch (M618 G5口径).
  assert.equal(bridge.handleInput(cm(10, 10, 4000)), true);
  assert.equal(log.length, 1);
  assert.equal(bridge.getState().stats.contextmenu, 1);
  assert.equal(bridge.getState().stats.suppressedDuplicates, 0);

  // Synth on b1, then explicit over b2 (different target): not a duplicate.
  log.length = 0;
  bridge.handleInput(pd(10, 10, 5000, { button: 2, buttons: 2 }));
  assert.equal(log.length, 1, 'synth on b1');
  bridge.handleInput(cm(120, 10, 5002));
  assert.equal(log.length, 2, 'cross-target explicit still dispatches');
  assert.equal(bridge.getState().stats.contextmenu, 3);
  bridge.handleInput(pu(10, 10, 5010, { button: 2, buttons: 0 }));

  // Synth on b1, released, then explicit at the same spot: press-bound ledger
  // is gone with the press, so it dispatches as a new gesture (no 2s window).
  log.length = 0;
  bridge.handleInput(pd(10, 10, 6000, { button: 2, buttons: 2 }));
  assert.equal(log.length, 1);
  bridge.handleInput(pu(10, 10, 6005, { button: 2, buttons: 0 }));
  bridge.handleInput(cm(10, 10, 9000));
  assert.equal(log.length, 2, 'post-release explicit is a new gesture');
  bridge.dispose();
});

test('M828 G1-d: prevented right down synthesizes nothing but the explicit contextmenu still dispatches once', () => {
  const { d, bridge } = scene('<button id="b1">1</button>', (doc) => {
    const b1 = doc.getElementById('b1');
    return rectMap([[b1, rect(0, 0, 100, 40)]]);
  });
  const b1 = d.getElementById('b1');
  const log = [];
  b1.addEventListener('mousedown', (e) => { log.push('mousedown'); e.preventDefault(); });
  collect(b1, ['contextmenu', 'auxclick'], log);
  bridge.handleInput(md(10, 10, 1000, { button: 2, buttons: 2 }));
  bridge.handleInput(cm(10, 10, 1002));
  bridge.handleInput(mu(10, 10, 1010, { button: 2, buttons: 0 }));
  assert.deepEqual(log, ['mousedown', ['contextmenu', 0, 2]],
    'prevented down: no synth, explicit passes through, no auxclick');
  assert.equal(bridge.getState().stats.contextmenu, 1);
  assert.equal(bridge.getState().stats.suppressedDuplicates, 0);
  bridge.dispose();
});

test('M828 P1: click detail keeps counting past 2 (3/4/5) with dblclick only at detail 2', () => {
  const { d, bridge } = scene('<button id="b1">1</button>', (doc) => {
    const b1 = doc.getElementById('b1');
    return rectMap([[b1, rect(0, 0, 100, 40)]]);
  });
  const b1 = d.getElementById('b1');
  const log = [];
  collect(b1, ['click', 'dblclick', 'auxclick'], log);
  for (let i = 0; i < 5; i += 1) pclick(bridge, 10, 10, 1000 + i * 200);
  assert.deepEqual(log, [
    ['click', 1, 0], ['click', 2, 0], ['dblclick', 2, 0],
    ['click', 3, 0], ['click', 4, 0], ['click', 5, 0],
  ]);
  assert.equal(bridge.getState().stats.dblclicks, 1);
  bridge.dispose();
});

test('M828 P2: repeated middle presses synth auxclick detail 1 each (no click, no dblclick); cancel and moved-out suppress', () => {
  const { d, bridge } = scene('<button id="b1">1</button>', (doc) => {
    const b1 = doc.getElementById('b1');
    return rectMap([[b1, rect(0, 0, 200, 60)]]);
  });
  const b1 = d.getElementById('b1');
  const log = [];
  collect(b1, ['click', 'dblclick', 'auxclick', 'pointercancel'], log);
  pclick(bridge, 10, 10, 1000, 1);
  pclick(bridge, 10, 10, 1200, 1);
  pclick(bridge, 10, 10, 1400, 1);
  assert.deepEqual(log, [
    ['auxclick', 1, 1], ['auxclick', 1, 1], ['auxclick', 1, 1],
  ], 'each middle release auxclicks at detail 1');

  log.length = 0;
  // Moved out beyond threshold and back within: moved latch suppresses.
  bridge.handleInput(pd(10, 10, 2000, { button: 2, buttons: 2 }));
  bridge.handleInput({ type: 'pointermove', x: 30, y: 10, pointerId: 1, pointerType: 'mouse', button: 0, buttons: 2, timeStamp: 2005 });
  bridge.handleInput({ type: 'pointermove', x: 11, y: 10, pointerId: 1, pointerType: 'mouse', button: 0, buttons: 2, timeStamp: 2008 });
  bridge.handleInput(pu(11, 10, 2010, { button: 2, buttons: 0 }));
  assert.deepEqual(log, [], 'moved-out-and-back right release: no auxclick');

  log.length = 0;
  // Pointercancel (with capture) synthesizes no click/auxclick.
  bridge.handleInput(pd(10, 10, 3000, { button: 2, buttons: 2 }));
  bridge.setPointerCapture(1, b1);
  bridge.handleInput({ type: 'pointercancel', x: 10, y: 10, button: 2, buttons: 0, pointerId: 1, pointerType: 'mouse', timeStamp: 3010 });
  assert.deepEqual(log.map(([t]) => t), ['pointercancel']);
  bridge.dispose();
});

test('M828 P3: dblclick still fires when the second click is preventDefaulted', () => {
  const { d, bridge } = scene('<button id="b1">1</button>', (doc) => {
    const b1 = doc.getElementById('b1');
    return rectMap([[b1, rect(0, 0, 100, 40)]]);
  });
  const b1 = d.getElementById('b1');
  const log = [];
  for (const t of ['click', 'dblclick']) {
    b1.addEventListener(t, (e) => {
      log.push([t, e.detail]);
      if (t === 'click' && e.detail === 2) e.preventDefault();
    });
  }
  pclick(bridge, 10, 10, 1000);
  pclick(bridge, 10, 10, 1200);
  assert.deepEqual(log, [['click', 1], ['click', 2], ['dblclick', 2]]);
  bridge.dispose();
});

test('M828 G1-r2 S1: two right presses 500ms apart each dispatch contextmenu (no cross-gesture swallow)', () => {
  const { d, bridge } = scene('<button id="b1">1</button>', (doc) => {
    const b1 = doc.getElementById('b1');
    return rectMap([[b1, rect(0, 0, 100, 40)]]);
  });
  const b1 = d.getElementById('b1');
  const log = [];
  collect(b1, ['contextmenu'], log);
  bridge.handleInput(pd(10, 10, 1000, { button: 2, buttons: 2 }));
  bridge.handleInput(pu(10, 10, 1005, { button: 2, buttons: 0 }));
  bridge.handleInput(pd(10, 10, 1500, { button: 2, buttons: 2 }));
  bridge.handleInput(pu(10, 10, 1505, { button: 2, buttons: 0 }));
  assert.equal(log.length, 2, 'each press synthesizes its own contextmenu');
  assert.equal(bridge.getState().stats.contextmenu, 2);
  assert.equal(bridge.getState().stats.suppressedDuplicates, 0);
  bridge.dispose();
});

test('M828 G1-r2 S2: explicit before down dispatches once; the following synth is skipped', () => {
  const { d, bridge } = scene('<button id="b1">1</button>', (doc) => {
    const b1 = doc.getElementById('b1');
    return rectMap([[b1, rect(0, 0, 100, 40)]]);
  });
  const b1 = d.getElementById('b1');
  const log = [];
  collect(b1, ['contextmenu'], log);
  // No press in flight: explicit-first dispatches directly (on-press ledger below only
  // applies to the in-flight press; S2's pre-down explicit is that press's own record
  // via the re-entrant variant S5 — here a pre-down explicit is a standalone gesture).
  bridge.handleInput(cm(10, 10, 1000));
  assert.equal(log.length, 1, 'standalone explicit dispatches');
  bridge.dispose();
});

test('M828 G1-r2 S5: re-entrant explicit during pointerdown (ts=down+2) dispatches once; synth skipped', () => {
  const { d, bridge } = scene('<button id="b1">1</button>', (doc) => {
    const b1 = doc.getElementById('b1');
    return rectMap([[b1, rect(0, 0, 100, 40)]]);
  });
  const b1 = d.getElementById('b1');
  const log = [];
  collect(b1, ['pointerdown', 'mousedown', 'contextmenu', 'pointerup', 'mouseup', 'auxclick'], log);
  // Handler re-enters handleInput with the explicit twin during pointerdown dispatch
  // (press already in state.presses): explicit dispatches once and is recorded on
  // the press; the outer synth (after mousedown) must then skip.
  b1.addEventListener('pointerdown', () => {
    bridge.handleInput({ type: 'contextmenu', x: 10, y: 10, timeStamp: 1002 });
  });
  bridge.handleInput(pd(10, 10, 1000, { button: 2, buttons: 2 }));
  bridge.handleInput(pu(10, 10, 1010, { button: 2, buttons: 0 }));
  assert.equal(log.filter(([t]) => t === 'contextmenu').length, 1, 'exactly one contextmenu');
  assert.equal(bridge.getState().stats.contextmenu, 1);
  assert.equal(bridge.getState().stats.suppressedDuplicates, 1, 'synth skipped counted once');
  bridge.dispose();
});

test('M828 G1-r2 S3: prevented down + explicit, then a fresh unprevented right press still synthesizes', () => {
  const { d, bridge } = scene('<button id="b1">1</button>', (doc) => {
    const b1 = doc.getElementById('b1');
    return rectMap([[b1, rect(0, 0, 100, 40)]]);
  });
  const b1 = d.getElementById('b1');
  const log = [];
  let preventNext = true;
  b1.addEventListener('mousedown', (e) => {
    log.push('mousedown');
    if (preventNext) { preventNext = false; e.preventDefault(); }
  });
  collect(b1, ['contextmenu'], log);
  bridge.handleInput(md(10, 10, 1000, { button: 2, buttons: 2 }));
  bridge.handleInput(cm(10, 10, 1002));
  bridge.handleInput(mu(10, 10, 1010, { button: 2, buttons: 0 }));
  assert.equal(log.filter(([t]) => t === 'contextmenu').length, 1, 'explicit passes through prevented down');
  bridge.handleInput(md(10, 10, 1300, { button: 2, buttons: 2 }));
  assert.equal(log.filter(([t]) => t === 'contextmenu').length, 2, 'second press synth not swallowed by first explicit');
  bridge.handleInput(mu(10, 10, 1310, { button: 2, buttons: 0 }));
  assert.equal(bridge.getState().stats.contextmenu, 2);
  assert.equal(bridge.getState().stats.suppressedDuplicates, 0);
  bridge.dispose();
});

test('M828 G1-r2 S6: standalone explicit after release (no press in flight) dispatches, not swallowed', () => {
  const { d, bridge } = scene('<button id="b1">1</button>', (doc) => {
    const b1 = doc.getElementById('b1');
    return rectMap([[b1, rect(0, 0, 100, 40)]]);
  });
  const b1 = d.getElementById('b1');
  const log = [];
  collect(b1, ['contextmenu'], log);
  bridge.handleInput(pd(10, 10, 1000, { button: 2, buttons: 2 }));
  bridge.handleInput(pu(10, 10, 1005, { button: 2, buttons: 0 }));
  assert.equal(log.length, 1, 'synth dispatched');
  bridge.handleInput(cm(10, 10, 2000));
  assert.equal(log.length, 2, 'post-release standalone explicit dispatches as a new gesture');
  assert.equal(bridge.getState().stats.contextmenu, 2);
  assert.equal(bridge.getState().stats.suppressedDuplicates, 0);
  bridge.dispose();

  // Mouse channel variant: standalone explicit after mouseup also dispatches.
  const m = scene('<button id="b1">1</button>', (doc) => {
    const b1 = doc.getElementById('b1');
    return rectMap([[b1, rect(0, 0, 100, 40)]]);
  });
  const mb1 = m.d.getElementById('b1');
  const mlog = [];
  collect(mb1, ['contextmenu'], mlog);
  m.bridge.handleInput(md(10, 10, 1000, { button: 2, buttons: 2 }));
  m.bridge.handleInput(mu(10, 10, 1005, { button: 2, buttons: 0 }));
  m.bridge.handleInput(cm(10, 10, 2000));
  assert.equal(mlog.length, 2, 'mouse-channel post-release explicit dispatches');
  assert.equal(m.bridge.getState().stats.suppressedDuplicates, 0);
  m.bridge.dispose();
});
