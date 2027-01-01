/**
 * M1017: pointerdown + pointerup click synthesis through bridge.handleInput.
 * End-to-end (VirtualDocument + bridge) proof that:
 *  - a main-button (0) press/release on a button synthesizes click (with
 *    compatibility mousedown/mouseup in browser order);
 *  - pressing/releasing on an inner child (span) still fires the button's
 *    click listener via bubbling, and click target is the nearest common
 *    inclusive ancestor when down/up targets differ within the button;
 *  - non-primary buttons (1/2) synthesize auxclick instead of click, and
 *    buttons 3/4 synthesize neither;
 *  - pointer capture (explicit and touch-implicit) retargets pointerup and
 *    click, capture release precedes click, and a moved press never clicks;
 *  - preventDefault on the primary pointerdown/pointerup suppresses click,
 *    while preventDefault on synthesized compatibility mouse events does not;
 *  - pointercancel and a root-fallback release (no hit) synthesize no click.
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
function pd(x, y, ts, extra = {}) {
  return { type: 'pointerdown', x, y, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', timeStamp: ts, ...extra };
}
function pu(x, y, ts, extra = {}) {
  return { type: 'pointerup', x, y, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', timeStamp: ts, ...extra };
}
function md(x, y, ts, extra = {}) {
  return { type: 'mousedown', x, y, button: 0, buttons: 1, timeStamp: ts, ...extra };
}
function mu(x, y, ts, extra = {}) {
  return { type: 'mouseup', x, y, button: 0, buttons: 0, timeStamp: ts, ...extra };
}
function buttonScene(bridgeOptions = {}) {
  return scene('<button id="btn"><span id="lbl">Go</span><i id="ico"></i></button>', (doc) => {
    const btn = doc.getElementById('btn');
    const lbl = doc.getElementById('lbl');
    const ico = doc.getElementById('ico');
    return rectMap([
      [btn, rect(10, 10, 100, 40)],
      [lbl, rect(20, 20, 40, 20)],
      [ico, rect(62, 20, 36, 20)],
    ]);
  }, bridgeOptions);
}

test('M1017: pointerdown/up on button synthesizes pointerdown->mousedown->pointerup->mouseup->click in order', () => {
  const { d, bridge } = buttonScene();
  const btn = d.getElementById('btn');
  const log = [];
  for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
    btn.addEventListener(t, (e) => log.push([t, e.target.id, e.button, e.detail]));
  }
  // (80,30) is on the <i> child; the full sequence targets it and bubbles to btn.
  assert.equal(bridge.handleInput(pd(80, 30, 1000)), true);
  assert.equal(bridge.handleInput(pu(80, 30, 1005)), true);
  assert.deepEqual(log, [
    ['pointerdown', 'ico', 0, 0],
    ['mousedown', 'ico', 0, 0],
    ['pointerup', 'ico', 0, 0],
    ['mouseup', 'ico', 0, 0],
    ['click', 'ico', 0, 1],
  ]);
  assert.equal(bridge.getState().stats.clicks, 1);
  assert.equal(bridge.getState().stats.compatMouse, 2);
  bridge.dispose();
});

test('M1017: press/release on inner span bubbles click to button listener (target span, bubbles from span)', () => {
  const { d, bridge } = buttonScene();
  const btn = d.getElementById('btn');
  const clicks = [];
  btn.addEventListener('click', (e) => clicks.push([e.target.id, e.currentTarget.id, e.detail, e.bubbles, e.cancelable]));
  // (30,30) is inside the span rect (20..60, 20..40).
  bridge.handleInput(pd(30, 30, 1000));
  bridge.handleInput(pu(30, 30, 1005));
  assert.deepEqual(clicks, [['lbl', 'btn', 1, true, true]],
    'button click listener fires from span press with span as target');
  assert.equal(bridge.getState().stats.clicks, 1);
  bridge.dispose();
});

test('M1017: down on span, up on button padding within threshold clicks button (common ancestor = button)', () => {
  const { d, bridge } = buttonScene();
  const btn = d.getElementById('btn');
  const clicks = [];
  btn.addEventListener('click', (e) => clicks.push(e.target.id));
  d.addEventListener('click', (e) => clicks.push(`doc:${e.target.id}`));
  // Down on span right edge (58,30 inside span 20..60), up at (62,30) on <i>/button
  // padding just outside the span: distance 4px == default threshold.
  bridge.handleInput(pd(58, 30, 1000));
  bridge.handleInput(pu(62, 30, 1005));
  assert.deepEqual(clicks, ['btn', 'doc:btn'],
    'click target promoted to btn (nearest common ancestor) and bubbles to document');
  assert.equal(bridge.getState().stats.clicks, 1);
  bridge.dispose();
});

test('M1017: down on button padding, up on inner span within threshold clicks button', () => {
  const { d, bridge } = buttonScene();
  const clicks = [];
  d.addEventListener('click', (e) => clicks.push(e.target.id));
  // (17,30) is button-only padding (span starts x=20); (20,30) is the span edge.
  bridge.handleInput(pd(17, 30, 1000));
  bridge.handleInput(pu(20, 30, 1005));
  assert.deepEqual(clicks, ['btn'], 'ancestor->descendant release clicks the common (inclusive) ancestor');
  bridge.dispose();
});

test('M1017: down on span, up on sibling <i> inside same button clicks button (nearest common ancestor)', () => {
  const { d, bridge } = buttonScene({ clickThresholdPx: 40 });
  const btn = d.getElementById('btn');
  const clicks = [];
  btn.addEventListener('click', (e) => clicks.push(e.target.id));
  bridge.handleInput(pd(30, 30, 1000));
  bridge.handleInput(pu(70, 30, 1005));
  assert.deepEqual(clicks, ['btn'], 'cousin targets inside one button click the button');
  bridge.dispose();
});

test('M1017: explicit mouse channel on inner span also clicks button (mousedown/mouseup/click)', () => {
  const { d, bridge } = buttonScene();
  const btn = d.getElementById('btn');
  const log = [];
  for (const t of ['mousedown', 'mouseup', 'click']) {
    btn.addEventListener(t, (e) => log.push([t, e.target.id]));
  }
  bridge.handleInput(md(30, 30, 1000));
  bridge.handleInput(mu(30, 30, 1005));
  assert.deepEqual(log, [['mousedown', 'lbl'], ['mouseup', 'lbl'], ['click', 'lbl']]);
  bridge.dispose();
});

test('M1017: middle/right buttons synthesize auxclick (never click); buttons 3/4 synthesize neither', () => {
  const { d, bridge } = buttonScene();
  const btn = d.getElementById('btn');
  const log = [];
  for (const t of ['click', 'auxclick']) {
    btn.addEventListener(t, (e) => log.push([t, e.target.id, e.button, e.detail]));
  }
  bridge.handleInput(pd(80, 30, 1000, { button: 1, buttons: 4 }));
  bridge.handleInput(pu(80, 30, 1005, { button: 1, buttons: 0 }));
  bridge.handleInput(pd(80, 30, 2000, { button: 2, buttons: 2 }));
  bridge.handleInput(pu(80, 30, 2005, { button: 2, buttons: 0 }));
  for (const b of [3, 4]) {
    bridge.handleInput(pd(80, 30, 3000 + b * 100, { button: b, buttons: b === 3 ? 8 : 16 }));
    bridge.handleInput(pu(80, 30, 3005 + b * 100, { button: b, buttons: 0 }));
  }
  // (80,30) hits the <i> child (62..98, 20..40); auxclick targets it and bubbles to btn.
  assert.deepEqual(log, [
    ['auxclick', 'ico', 1, 1],
    ['auxclick', 'ico', 2, 1],
  ], 'auxclick for 1/2 only; no click, nothing for 3/4');
  assert.equal(bridge.getState().stats.clicks, 0);
  assert.equal(bridge.getState().stats.auxclicks, 2);
  bridge.dispose();
});

test('M1017: pointerup preventDefault suppresses click synthesis (primary channel)', () => {
  const { d, bridge } = buttonScene();
  const btn = d.getElementById('btn');
  let clicks = 0;
  btn.addEventListener('click', () => { clicks += 1; });
  btn.addEventListener('pointerup', (e) => e.preventDefault(), { once: true });
  bridge.handleInput(pd(80, 30, 1000));
  bridge.handleInput(pu(80, 30, 1005));
  assert.equal(clicks, 0, 'pointerup-prevented press must not synthesize click');
  assert.equal(bridge.getState().stats.clicks, 0);
  bridge.dispose();
});

test('M1017: pointerdown preventDefault suppresses compat mouse events and click', () => {
  const { d, bridge } = buttonScene();
  const btn = d.getElementById('btn');
  const log = [];
  for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
    btn.addEventListener(t, (e) => log.push(t));
  }
  btn.addEventListener('pointerdown', (e) => e.preventDefault());
  assert.equal(bridge.handleInput(pd(80, 30, 1000)), false);
  bridge.handleInput(pu(80, 30, 1005));
  assert.deepEqual(log, ['pointerdown', 'pointerup'], 'no compat mouse, no click');
  assert.equal(bridge.getState().stats.clicks, 0);
  assert.equal(bridge.getState().stats.compatMouse, 0);
  bridge.dispose();
});

test('M1017: preventDefault on synthesized mousedown/mouseup does not suppress click (read-only compat channel)', () => {
  const { d, bridge } = buttonScene();
  const btn = d.getElementById('btn');
  let clicks = 0;
  btn.addEventListener('click', () => { clicks += 1; });
  btn.addEventListener('mousedown', (e) => e.preventDefault());
  btn.addEventListener('mouseup', (e) => e.preventDefault());
  bridge.handleInput(pd(80, 30, 1000));
  bridge.handleInput(pu(80, 30, 1005));
  assert.equal(clicks, 1, 'compatibility mouse preventDefault leaves primary click synthesis intact');
  assert.equal(bridge.getState().stats.clicks, 1);
  bridge.dispose();
});

test('M1017: explicit mousedown/mouseup preventDefault suppresses click (direct channel)', () => {
  const { d, bridge } = buttonScene();
  const btn = d.getElementById('btn');
  let clicks = 0;
  btn.addEventListener('click', () => { clicks += 1; });
  btn.addEventListener('mousedown', (e) => e.preventDefault(), { once: true });
  bridge.handleInput(md(80, 30, 1000));
  bridge.handleInput(mu(80, 30, 1005));
  assert.equal(clicks, 0, 'mousedown-prevented explicit press synthesizes no click');
  // Second pair without prevention suppresses via mouseup instead.
  btn.addEventListener('mouseup', (e) => e.preventDefault(), { once: true });
  bridge.handleInput(md(80, 30, 2000));
  bridge.handleInput(mu(80, 30, 2005));
  assert.equal(clicks, 0, 'mouseup-prevented explicit press synthesizes no click');
  bridge.dispose();
});

test('M1017: explicit capture retargets pointerup+click to capture element; lostpointercapture precedes click', () => {
  const { d, bridge } = buttonScene({ clickThresholdPx: 10 });
  const btn = d.getElementById('btn');
  const lbl = d.getElementById('lbl');
  const log = [];
  for (const t of ['pointerdown', 'gotpointercapture', 'pointerup', 'lostpointercapture', 'mouseup', 'click']) {
    btn.addEventListener(t, (e) => log.push([t, e.target.id]));
  }
  lbl.addEventListener('pointerdown', (e) => { e.target.setPointerCapture(e.pointerId); });
  bridge.handleInput(pd(30, 30, 1000));
  // Release still inside button but outside span (63,30 on <i>), within threshold.
  bridge.handleInput(pu(33, 30, 1005));
  // gotpointercapture is dispatched synchronously inside the pointerdown
  // listener that calls setPointerCapture, so it precedes the bubbling
  // pointerdown reaching the button listener.
  assert.deepEqual(log, [
    ['gotpointercapture', 'lbl'],
    ['pointerdown', 'lbl'],
    ['pointerup', 'lbl'],
    ['lostpointercapture', 'lbl'],
    ['mouseup', 'lbl'],
    ['click', 'lbl'],
  ], 'captured press clicks the capture target; capture released before click');
  assert.equal(bridge.getState().stats.clicks, 1);
  bridge.dispose();
});

test('M1017: moved press under capture still synthesizes no click', () => {
  const { d, bridge } = buttonScene();
  const btn = d.getElementById('btn');
  let clicks = 0;
  btn.addEventListener('click', () => { clicks += 1; });
  btn.addEventListener('pointerdown', (e) => { e.target.setPointerCapture(e.pointerId); });
  bridge.handleInput(pd(30, 30, 1000));
  bridge.handleInput(pu(90, 30, 1005));
  assert.equal(clicks, 0, 'release beyond threshold suppresses click even with capture on target');
  assert.equal(bridge.getState().stats.clicks, 0);
  bridge.dispose();
});

test('M1017: touch implicit capture retargets pointerup to down span; near tap clicks span (bubbles to button)', () => {
  const { d, bridge } = buttonScene();
  const btn = d.getElementById('btn');
  const log = [];
  btn.addEventListener('pointerup', (e) => log.push(['up', e.target.id]));
  btn.addEventListener('click', (e) => log.push(['click', e.target.id, e.pointerType]));
  bridge.handleInput(pd(30, 30, 1000, { pointerType: 'touch' }));
  bridge.handleInput(pu(31, 30, 1005, { pointerType: 'touch' }));
  assert.deepEqual(log, [['up', 'lbl'], ['click', 'lbl', 'touch']]);
  bridge.dispose();
});

test('M1017: touch press released far from down (implicit capture) synthesizes no click', () => {
  const { d, bridge } = buttonScene();
  const btn = d.getElementById('btn');
  let clicks = 0;
  btn.addEventListener('click', () => { clicks += 1; });
  bridge.handleInput(pd(30, 30, 1000, { pointerType: 'touch' }));
  bridge.handleInput(pu(95, 30, 1005, { pointerType: 'touch' }));
  assert.equal(clicks, 0, 'movedTooFar gates touch click even though implicit capture retargets pointerup');
  bridge.dispose();
});

test('M1017: pointercancel (incl. with capture) synthesizes no click and no compat mouseup', () => {
  const { d, bridge } = buttonScene();
  const btn = d.getElementById('btn');
  const log = [];
  for (const t of ['pointerdown', 'pointerup', 'pointercancel', 'mouseup', 'click']) {
    btn.addEventListener(t, (e) => log.push(t));
  }
  btn.addEventListener('pointerdown', (e) => { e.target.setPointerCapture(e.pointerId); });
  bridge.handleInput(pd(80, 30, 1000));
  bridge.handleInput({ type: 'pointercancel', x: 80, y: 30, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', timeStamp: 1005 });
  assert.deepEqual(log, ['pointerdown', 'pointercancel']);
  assert.equal(bridge.getState().stats.clicks, 0);
  bridge.dispose();
});

test('M1017: release with no hit (root fallback) within threshold synthesizes no click to document root', () => {
  const { d, bridge } = buttonScene();
  const clicks = [];
  d.addEventListener('click', (e) => clicks.push(e.target.tagName));
  // Down near button right edge (108,30), up just outside (112,30): no element hit.
  bridge.handleInput(pd(108, 30, 1000));
  bridge.handleInput(pu(112, 30, 1005));
  assert.deepEqual(clicks, [], 'root-element fallback is not a click target');
  assert.equal(bridge.getState().stats.clicks, 0);
  assert.equal(bridge.getState().lastHit, null);
  bridge.dispose();
});

test('M1017: rapid double press on span chains detail 1->2 and fires dblclick on span (bubbles to button)', () => {
  const { d, bridge } = buttonScene();
  const btn = d.getElementById('btn');
  const log = [];
  btn.addEventListener('click', (e) => log.push(['click', e.target.id, e.detail]));
  btn.addEventListener('dblclick', (e) => log.push(['dblclick', e.target.id, e.detail]));
  bridge.handleInput(pd(30, 30, 1000));
  bridge.handleInput(pu(30, 30, 1005));
  bridge.handleInput(pd(30, 30, 1200));
  bridge.handleInput(pu(30, 30, 1205));
  assert.deepEqual(log, [
    ['click', 'lbl', 1],
    ['click', 'lbl', 2],
    ['dblclick', 'lbl', 2],
  ]);
  bridge.dispose();
});
