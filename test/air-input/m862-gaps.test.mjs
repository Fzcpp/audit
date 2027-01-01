/**
 * M862 follow-ups after M828 (contextmenu dedupe) / M825 (webhost, cross-check only):
 * Concrete probes on this tree found three in-scope air-input gaps, fixed here:
 *  - G1 common-ancestor click: a press that releases within threshold on a sibling
 *    element synthesized no click at all; browsers (Pointer Events / UI Events)
 *    fire click on the nearest common ancestor of down/up targets. Both the
 *    pointer channel and the explicit mouse channel now promote the target.
 *    A truly unrelated up target (no common element ancestor) still synthesizes
 *    nothing, and a moved press still latches moved (no ancestor click).
 *  - G2 capture API on wheel/contextmenu targets: `ensureCaptureApiOnPath` ran
 *    only on pointer/mouse paths, so `event.target.setPointerCapture` was
 *    undefined on elements first touched by wheel or an explicit contextmenu.
 *    Both handlers now install lazily with the same dispose-restore contract.
 *  - G3 dead state: the write-only `lastClickButton` latch was removed (the
 *    auxclick branch already clears `state.lastClick`; no read site existed).
 *
 * Pinned as verified-correct (probed, no code change):
 *  - Disabled button still receives pointerdown/mousedown/click (activation
 *    behavior is separately gated in dispatchClickWithDefaultAction); focus is
 *    correctly withheld. Matches the documented compatMouse read-only model.
 *  - Ctrl/Cmd/Alt+Tab still moves focus (no modifier guard in spec for Tab
 *    cycling in this bridge; browsers cycle tabs on Ctrl+Tab as well).
 *  - Buttons 3/4 (back/forward) dispatch pointerdown/up with no click/auxclick
 *    synthesis, matching the btn 1/2-only auxclick gate.
 *  - Enter repeat does not re-activate (existing !repeat gate; re-pinned here).
 *  - Right press on b1 + explicit contextmenu over neighbouring b2 within the
 *    8px window still dispatches on b2 (cross-target explicit is a new gesture,
 *    M828 G1-c口径 preserved).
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
function pd(x, y, ts, extra = {}) { return { type: 'pointerdown', x, y, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', timeStamp: ts, ...extra }; }
function pu(x, y, ts, extra = {}) { return { type: 'pointerup', x, y, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', timeStamp: ts, ...extra }; }
function md(x, y, ts, extra = {}) { return { type: 'mousedown', x, y, button: 0, buttons: 1, timeStamp: ts, ...extra }; }
function mu(x, y, ts, extra = {}) { return { type: 'mouseup', x, y, button: 0, buttons: 0, timeStamp: ts, ...extra }; }

test('M862 G1: pointer press released within threshold on sibling fires click on common ancestor', () => {
  const { d, bridge } = scene('<div id="pad"><button id="a">A</button><button id="b">B</button></div>', (doc) => {
    const pad = doc.getElementById('pad'); const a = doc.getElementById('a'); const b = doc.getElementById('b');
    return rectMap([[pad, rect(0, 0, 200, 60)], [a, rect(0, 0, 98, 60)], [b, rect(102, 0, 98, 60)]]);
  }, { clickThresholdPx: 10 });
  const pad = d.getElementById('pad');
  const hits = [];
  d.addEventListener('click', (e) => hits.push([e.target.id, e.detail]));
  bridge.handleInput(pd(95, 10, 1000));
  bridge.handleInput(pu(105, 10, 1005));
  assert.deepEqual(hits, [['pad', 1]], 'click targets the common ancestor, detail counted from 1');
  assert.equal(bridge.getState().stats.clicks, 1);
  // Repeat press on the other side: detail keeps counting on the ancestor.
  bridge.handleInput(pd(105, 10, 1200));
  bridge.handleInput(pu(95, 10, 1205));
  assert.deepEqual(hits, [['pad', 1], ['pad', 2]], 'second cross-sibling gesture continues the chain on pad');
  bridge.dispose();
});

test('M862 G1-b: explicit mouse channel promotes to common ancestor too; moved latch still suppresses', () => {
  const { d, bridge } = scene('<div id="pad"><button id="a">A</button><button id="b">B</button></div>', (doc) => {
    const pad = doc.getElementById('pad'); const a = doc.getElementById('a'); const b = doc.getElementById('b');
    return rectMap([[pad, rect(0, 0, 200, 60)], [a, rect(0, 0, 98, 60)], [b, rect(102, 0, 98, 60)]]);
  }, { clickThresholdPx: 10 });
  const hits = [];
  d.addEventListener('click', (e) => hits.push(e.target.id));
  bridge.handleInput(md(95, 10, 1000));
  bridge.handleInput(mu(105, 10, 1005));
  assert.deepEqual(hits, ['pad'], 'mouse channel: click on common ancestor');
  // Moved beyond threshold mid-press: no click even though endpoints straddle.
  bridge.handleInput(md(95, 10, 2000));
  bridge.handleInput({ type: 'mousemove', x: 120, y: 10, button: 0, buttons: 1, timeStamp: 2003 });
  bridge.handleInput(mu(105, 10, 2005));
  assert.deepEqual(hits, ['pad'], 'moved latch suppresses the ancestor click');
  bridge.dispose();
});

test('M862 G1-c: nested cousin targets promote to the nearest common ancestor, not the root', () => {
  const { d, bridge } = scene('<div id="outer"><div id="left"><span id="s1">x</span></div><div id="right"><span id="s2">y</span></div></div>', (doc) => {
    const outer = doc.getElementById('outer'); const left = doc.getElementById('left');
    const right = doc.getElementById('right'); const s1 = doc.getElementById('s1'); const s2 = doc.getElementById('s2');
    return rectMap([
      [outer, rect(0, 0, 200, 60)], [left, rect(0, 0, 98, 60)], [right, rect(102, 0, 98, 60)],
      [s1, rect(10, 10, 40, 30)], [s2, rect(112, 10, 40, 30)],
    ]);
  }, { clickThresholdPx: 110 });
  const hits = [];
  d.addEventListener('click', (e) => hits.push(e.target.id));
  // Down deep in left span, up deep in right span: nearest common ancestor is #outer.
  bridge.handleInput(pd(30, 20, 1000));
  bridge.handleInput(pu(130, 20, 1005));
  assert.deepEqual(hits, ['outer'], 'deep cousin press clicks the shared ancestor');
  bridge.dispose();
});

test('M862 G2: wheel and explicit contextmenu targets gain the lazy capture API; dispose restores', () => {
  const { d, bridge } = scene('<div id="outer"><button id="inner">x</button></div>', (doc) => {
    const outer = doc.getElementById('outer'); const inner = doc.getElementById('inner');
    return rectMap([[outer, rect(0, 0, 200, 60)], [inner, rect(10, 10, 80, 40)]]);
  });
  const outer = d.getElementById('outer'); const inner = d.getElementById('inner');
  assert.equal(typeof inner.setPointerCapture, 'undefined', 'no capture API before any input touches the path');
  bridge.handleInput({ type: 'wheel', x: 20, y: 20, deltaY: 100, deltaMode: 0, timeStamp: 1000 });
  assert.equal(typeof inner.setPointerCapture, 'function', 'wheel installs the capture API on the hit path');
  assert.equal(typeof outer.releasePointerCapture, 'function');
  assert.equal(typeof inner.hasPointerCapture, 'function');
  // The installed method is live: it drives the bridge capture table.
  bridge.handleInput(pd(20, 20, 1100));
  assert.equal(inner.setPointerCapture(1), true);
  assert.equal(bridge.hasPointerCapture(1, inner), true);
  bridge.handleInput(pu(20, 20, 1110));
  bridge.dispose();
  assert.equal(typeof inner.setPointerCapture, 'undefined', 'dispose removes the lazily installed methods');
  assert.equal(typeof outer.setPointerCapture, 'undefined');

  // Explicit contextmenu arm (fresh bridge/doc).
  const c = scene('<div id="outer"><button id="inner">x</button></div>', (doc) => {
    const o = doc.getElementById('outer'); const i = doc.getElementById('inner');
    return rectMap([[o, rect(0, 0, 200, 60)], [i, rect(10, 10, 80, 40)]]);
  });
  const ci = c.d.getElementById('inner');
  c.bridge.handleInput({ type: 'contextmenu', x: 20, y: 20, timeStamp: 1000 });
  assert.equal(typeof ci.setPointerCapture, 'function', 'explicit contextmenu installs the capture API too');
  c.bridge.dispose();
  assert.equal(typeof ci.setPointerCapture, 'undefined');
});

test('M862 P1: disabled button still receives pointer/mouse/click (activation gated separately); focus withheld', () => {
  const { d, bridge } = scene('<button id="b1" disabled>1</button>', (doc) => {
    const b1 = doc.getElementById('b1');
    return rectMap([[b1, rect(0, 0, 100, 40)]]);
  });
  const b1 = d.getElementById('b1');
  const log = [];
  for (const t of ['pointerdown', 'mousedown', 'click', 'focus']) b1.addEventListener(t, (e) => log.push(t));
  bridge.handleInput(pd(10, 10, 1000));
  bridge.handleInput(pu(10, 10, 1005));
  assert.deepEqual(log, ['pointerdown', 'mousedown', 'click'], 'disabled target is still hit and clicked (no activation side-effects)');
  assert.notEqual(d.activeElement, b1, 'disabled button never takes focus');
  assert.equal(bridge.getState().stats.clicks, 1);
  bridge.dispose();
});

test('M862 P2: Ctrl+Tab still cycles focus; buttons 3/4 dispatch press without click/auxclick', () => {
  const { d, bridge } = scene('<button id="b1">1</button><button id="b2">2</button>', (doc) => {
    const b1 = doc.getElementById('b1'); const b2 = doc.getElementById('b2');
    return rectMap([[b1, rect(0, 0, 100, 40)], [b2, rect(120, 0, 100, 40)]]);
  });
  const b1 = d.getElementById('b1');
  b1.focus();
  bridge.handleInput({ type: 'keydown', key: 'Tab', code: 'Tab', ctrlKey: true, timeStamp: 1000 });
  assert.equal(d.activeElement.id, 'b2', 'Ctrl+Tab moves focus forward (no modifier guard)');
  assert.equal(bridge.getState().stats.tabMoves, 1);

  // Buttons 3/4: pointer events dispatch, no click/auxclick synthesis.
  const log = [];
  for (const t of ['pointerdown', 'pointerup', 'click', 'auxclick']) b1.addEventListener(t, (e) => log.push([t, e.button]));
  for (const btn of [3, 4]) {
    bridge.handleInput(pd(10, 10, 2000 + btn * 100, { button: btn, buttons: btn === 3 ? 8 : 16 }));
    bridge.handleInput(pu(10, 10, 2005 + btn * 100, { button: btn, buttons: 0 }));
  }
  assert.deepEqual(log, [['pointerdown', 3], ['pointerup', 3], ['pointerdown', 4], ['pointerup', 4]]);
  bridge.dispose();
});

test('M862 P3: held Enter (repeat) does not re-activate; cross-target contextmenu still dispatches on its own target', () => {
  const { d, bridge } = scene('<button id="b1">1</button><button id="b2">2</button>', (doc) => {
    const b1 = doc.getElementById('b1'); const b2 = doc.getElementById('b2');
    return rectMap([[b1, rect(0, 0, 100, 40)], [b2, rect(104, 0, 100, 40)]]);
  });
  const b1 = d.getElementById('b1'); const b2 = d.getElementById('b2');
  let clicks = 0;
  b1.addEventListener('click', () => { clicks += 1; });
  b1.focus();
  bridge.handleInput({ type: 'keydown', key: 'Enter', code: 'Enter', timeStamp: 1000 });
  bridge.handleInput({ type: 'keydown', key: 'Enter', code: 'Enter', repeat: true, timeStamp: 1100 });
  bridge.handleInput({ type: 'keydown', key: 'Enter', code: 'Enter', repeat: true, timeStamp: 1200 });
  assert.equal(clicks, 1, 'only the initial Enter activates');

  const cm = [];
  b1.addEventListener('contextmenu', () => cm.push('b1'));
  b2.addEventListener('contextmenu', () => cm.push('b2'));
  bridge.handleInput(pd(98, 10, 2000, { button: 2, buttons: 2 }));
  bridge.handleInput({ type: 'contextmenu', x: 106, y: 10, timeStamp: 2002 });
  bridge.handleInput(pu(98, 10, 2010, { button: 2, buttons: 0 }));
  assert.deepEqual(cm, ['b1', 'b2'], 'synth on b1 plus explicit over b2: both dispatch (different targets)');
  assert.equal(bridge.getState().stats.contextmenu, 2);
  assert.equal(bridge.getState().stats.suppressedDuplicates, 0);
  bridge.dispose();
});
