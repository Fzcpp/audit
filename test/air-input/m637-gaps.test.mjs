import test from 'node:test';
import assert from 'node:assert/strict';

import { collectTabOrder, createAirInputBridge as createAirInputBridgeCore, isActivatableElement, isFocusableElement, nextTabTarget, normalizeWheelDeltas } from '../../src/air-input/index.mjs';
import { hitTestDocument, readStyleInfo } from '../../src/air-input/hit-test.mjs';
import {
  DISPLAY, STYLE_U32, createStyleRecord, writeStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import { ev, makeHarness, rect } from './helpers.mjs';
import { getHitCore } from './helpers.mjs';
const createAirInputBridge = (options = {}) => createAirInputBridgeCore({ core: getHitCore(), ...options });

function hitScene() {
  const d = createVirtualDocument();
  const layout = new Map();
  const styles = new Map();
  return {
    d, layout, styles,
    set(node, x, y, width, height, extra = {}) {
      layout.set(node, { x, y, width, height, ...extra });
      return node;
    },
    style(node, value) { styles.set(node, value); return node; },
    hit(x, y, extra = {}) {
      return hitTestDocument({
        doc: d, x, y,
        getLayoutOf: (n) => layout.get(n) || null,
        styleOf: (n) => styles.get(n) || n.styleRecord || null,
        ...extra,
      });
    },
  };
}

function docWith(html) {
  const d = createVirtualDocument();
  d.body.innerHTML = html;
  return d;
}

// --- Pointer capture: implicit touch capture ---

test('M637 implicit touch capture redirects move/up to the down target', () => {
  const h = makeHarness();
  h.d.body.innerHTML = '<div id="a"></div><div id="b"></div>';
  const a = h.d.getElementById('a');
  const b = h.d.getElementById('b');
  h.setRect(a, rect(0, 0, 100, 100));
  h.setRect(b, rect(200, 0, 100, 100));
  const log = [];
  for (const t of ['pointerdown', 'pointermove', 'pointerup', 'click', 'gotpointercapture', 'lostpointercapture']) {
    a.addEventListener(t, (e) => log.push([t, 'A', e.target === a]));
    b.addEventListener(t, (e) => log.push([t, 'B', e.target === b]));
  }
  h.bridge.handleInput(ev('pointerdown', 10, 10, { pointerId: 7, pointerType: 'touch', buttons: 1, timeStamp: 1000 }));
  assert.equal(h.bridge.hasPointerCapture(7, a), true, 'implicit capture reports on down target');
  assert.equal(h.bridge.hasPointerCapture(7, b), false);
  assert.equal(h.bridge.hasPointerCapture(7), true);
  h.bridge.handleInput(ev('pointermove', 210, 10, { pointerId: 7, pointerType: 'touch', buttons: 1, timeStamp: 1004 }));
  assert.equal(h.bridge.getState().hovered, a, 'hover follows implicit capture, not the element under the point');
  h.bridge.handleInput(ev('pointerup', 210, 10, { pointerId: 7, pointerType: 'touch', buttons: 0, timeStamp: 1008 }));
  assert.deepEqual(log.map((r) => r[0] + ':' + r[1]), ['pointerdown:A', 'pointermove:A', 'pointerup:A']);
  assert.equal(h.bridge.hasPointerCapture(7, a), false, 'capture ends on up');
  assert.equal(h.bridge.getState().stats.implicitCaptures, 1);
  assert.equal(h.bridge.getState().stats.captureSets, 0, 'implicit capture is not counted as explicit set');
  h.bridge.dispose();
});

test('M637 explicit release does not resurrect implicit capture for the rest of the press', () => {
  const h = makeHarness();
  h.d.body.innerHTML = '<div id="a"></div><div id="b"></div>';
  const a = h.d.getElementById('a');
  const b = h.d.getElementById('b');
  h.setRect(a, rect(0, 0, 100, 100));
  h.setRect(b, rect(200, 0, 100, 100));
  const moves = [];
  const lost = [];
  for (const [el, tag] of [[a, 'A'], [b, 'B']]) {
    el.addEventListener('pointermove', () => moves.push(tag));
    el.addEventListener('lostpointercapture', () => lost.push(tag));
  }
  h.bridge.handleInput(ev('pointerdown', 10, 10, { pointerId: 11, pointerType: 'touch', buttons: 1, timeStamp: 4000 }));
  assert.equal(h.bridge.hasPointerCapture(11, a), true, 'implicit capture on the down target');
  assert.equal(h.bridge.setPointerCapture(11, b), true);
  assert.equal(h.bridge.hasPointerCapture(11, b), true, 'explicit capture overrides implicit');
  assert.equal(h.bridge.hasPointerCapture(11, a), false);
  assert.equal(h.bridge.releasePointerCapture(11, b), true);
  assert.equal(h.bridge.hasPointerCapture(11), false, 'release ends capture entirely, no implicit fallback');
  assert.equal(h.bridge.hasPointerCapture(11, a), false);
  assert.equal(h.bridge.getState().captures.length, 0);
  h.bridge.handleInput(ev('pointermove', 210, 10, { pointerId: 11, pointerType: 'touch', buttons: 1, timeStamp: 4004 }));
  assert.deepEqual(moves, ['B'], 'post-release move follows hit-testing under the point, not the down target');
  assert.deepEqual(lost, ['B'], 'lostpointercapture fires for the explicit release only');
  assert.equal(h.bridge.getState().hovered, b, 'hover follows the bare hit after release');
  h.bridge.handleInput(ev('pointermove', 10, 10, { pointerId: 11, pointerType: 'touch', buttons: 1, timeStamp: 4008 }));
  assert.deepEqual(moves, ['B', 'A'], 'still bare hit-testing (implicit capture did not come back)');
  h.bridge.handleInput(ev('pointerup', 210, 10, { pointerId: 11, pointerType: 'touch', buttons: 0, timeStamp: 4012 }));
  h.bridge.dispose();
});

test('M637 release on implicit-only capture ends it; re-capture during the press still works', () => {
  const h = makeHarness();
  h.d.body.innerHTML = '<div id="a"></div><div id="b"></div>';
  const a = h.d.getElementById('a');
  const b = h.d.getElementById('b');
  h.setRect(a, rect(0, 0, 100, 100));
  h.setRect(b, rect(200, 0, 100, 100));
  const moves = [];
  a.addEventListener('pointermove', () => moves.push('A'));
  b.addEventListener('pointermove', () => moves.push('B'));
  h.bridge.handleInput(ev('pointerdown', 10, 10, { pointerId: 12, pointerType: 'touch', buttons: 1, timeStamp: 5000 }));
  assert.equal(h.bridge.releasePointerCapture(12, a), true, 'releasing the implicit capture succeeds');
  assert.equal(h.bridge.hasPointerCapture(12), false);
  assert.equal(h.bridge.releasePointerCapture(12), false, 'second release has nothing to release');
  h.bridge.handleInput(ev('pointermove', 210, 10, { pointerId: 12, pointerType: 'touch', buttons: 1, timeStamp: 5004 }));
  assert.deepEqual(moves, ['B'], 'move after implicit release follows hit-testing');
  assert.equal(h.bridge.setPointerCapture(12, b), true, 're-capture within the same press is allowed');
  h.bridge.handleInput(ev('pointermove', 10, 10, { pointerId: 12, pointerType: 'touch', buttons: 1, timeStamp: 5008 }));
  assert.deepEqual(moves, ['B', 'B'], 'explicit capture applies again once re-established');
  h.bridge.handleInput(ev('pointerup', 10, 10, { pointerId: 12, pointerType: 'touch', buttons: 0, timeStamp: 5012 }));
  h.bridge.dispose();
});

test('M637 implicit capture: explicit override wins; mouse pointers are not implicitly captured', () => {
  const h = makeHarness();
  h.d.body.innerHTML = '<div id="a"></div><div id="b"></div>';
  const a = h.d.getElementById('a');
  const b = h.d.getElementById('b');
  h.setRect(a, rect(0, 0, 100, 100));
  h.setRect(b, rect(200, 0, 100, 100));
  const moves = [];
  a.addEventListener('pointermove', () => moves.push('A'));
  b.addEventListener('pointermove', () => moves.push('B'));
  const h2 = makeHarness();
  h2.d.body.innerHTML = '<div id="a"></div><div id="b"></div>';
  // mouse press never implicitly captures
  h.bridge.handleInput(ev('pointerdown', 10, 10, { pointerId: 1, pointerType: 'mouse', buttons: 1, timeStamp: 2000 }));
  assert.equal(h.bridge.hasPointerCapture(1), false, 'mouse down has no implicit capture');
  h.bridge.handleInput(ev('pointermove', 210, 10, { pointerId: 1, pointerType: 'mouse', buttons: 1, timeStamp: 2004 }));
  assert.deepEqual(moves, ['B'], 'mouse move follows the hit under the point');
  h.bridge.handleInput(ev('pointerup', 210, 10, { pointerId: 1, pointerType: 'mouse', buttons: 0, timeStamp: 2008 }));
  h.bridge.dispose();
  h2.bridge.dispose();

  // explicit capture on touch redirects to the explicit node
  const h3 = makeHarness();
  h3.d.body.innerHTML = '<div id="a"></div><div id="b"></div>';
  const a3 = h3.d.getElementById('a');
  const b3 = h3.d.getElementById('b');
  h3.setRect(a3, rect(0, 0, 100, 100));
  h3.setRect(b3, rect(200, 0, 100, 100));
  const seen = [];
  a3.addEventListener('pointermove', () => seen.push('A'));
  b3.addEventListener('pointermove', () => seen.push('B'));
  h3.bridge.handleInput(ev('pointerdown', 10, 10, { pointerId: 9, pointerType: 'touch', buttons: 1, timeStamp: 3000 }));
  assert.equal(h3.bridge.setPointerCapture(9, b3), true);
  h3.bridge.handleInput(ev('pointermove', 10, 10, { pointerId: 9, pointerType: 'touch', buttons: 1, timeStamp: 3004 }));
  assert.deepEqual(seen, ['B'], 'explicit capture overrides implicit down target');
  h3.bridge.handleInput(ev('pointerup', 10, 10, { pointerId: 9, pointerType: 'touch', buttons: 0, timeStamp: 3008 }));
  h3.bridge.dispose();
});

// --- Touch sequences: batched changedTouches ---

test('M637 touchend with two changedTouches ends both touches in one input', () => {
  const h = makeHarness();
  h.d.body.innerHTML = '<div id="a"></div><div id="b"></div>';
  const a = h.d.getElementById('a');
  const b = h.d.getElementById('b');
  h.setRect(a, rect(0, 0, 100, 100));
  h.setRect(b, rect(200, 0, 100, 100));
  const log = [];
  for (const t of ['pointerdown', 'pointerup', 'pointercancel']) {
    a.addEventListener(t, (e) => log.push([t, 'A', e.pointerId]));
    b.addEventListener(t, (e) => log.push([t, 'B', e.pointerId]));
  }
  h.bridge.handleInput({ type: 'touchstart', x: 10, y: 10, identifier: 31, timeStamp: 1000 });
  h.bridge.handleInput({ type: 'touchstart', x: 210, y: 10, identifier: 32, timeStamp: 1004 });
  assert.equal(h.bridge.getState().pointers.length, 2);
  const ok = h.bridge.handleInput({
    type: 'touchend', x: 10, y: 10, identifier: 31, timeStamp: 1008,
    changedTouches: [
      { identifier: 31, clientX: 10, clientY: 10 },
      { identifier: 32, clientX: 210, clientY: 10 },
    ],
    touches: [],
  });
  assert.equal(ok, true);
  assert.deepEqual(log, [
    ['pointerdown', 'A', 31],
    ['pointerdown', 'B', 32],
    ['pointerup', 'A', 31],
    ['pointerup', 'B', 32],
  ]);
  assert.equal(h.bridge.getState().pointers.length, 0, 'both touches ended');
  h.bridge.dispose();
});

test('M637 single-entry changedTouches batch uses the entry identifier over top-level fields', () => {
  const h = makeHarness();
  h.d.body.innerHTML = '<div id="a"></div><div id="b"></div>';
  const a = h.d.getElementById('a');
  const b = h.d.getElementById('b');
  h.setRect(a, rect(0, 0, 100, 100));
  h.setRect(b, rect(200, 0, 100, 100));
  const ups = [];
  a.addEventListener('pointerup', (e) => ups.push(['A', e.pointerId, e.x]));
  b.addEventListener('pointerup', (e) => ups.push(['B', e.pointerId, e.x]));
  h.bridge.handleInput({ type: 'touchstart', x: 10, y: 10, identifier: 31, timeStamp: 6000 });
  h.bridge.handleInput({ type: 'touchstart', x: 210, y: 10, identifier: 32, timeStamp: 6004 });
  assert.equal(h.bridge.getState().pointers.length, 2);
  // top-level fields describe touch 31 at x=10, but the single changedTouch entry is 32 at x=210
  const ok = h.bridge.handleInput({
    type: 'touchend', x: 10, y: 10, identifier: 31, timeStamp: 6008,
    changedTouches: [{ identifier: 32, clientX: 210, clientY: 10 }],
    touches: [{ identifier: 31, clientX: 10, clientY: 10 }],
  });
  assert.equal(ok, true);
  assert.deepEqual(ups, [['B', 32, 210]], 'the entry touch ends, not the top-level one');
  assert.equal(h.bridge.getState().pointers.length, 1, 'touch 31 is still active');
  h.bridge.handleInput({ type: 'touchend', x: 10, y: 10, identifier: 31, timeStamp: 6012 });
  assert.deepEqual(ups, [['B', 32, 210], ['A', 31, 10]], 'plain touchend still ends the remaining touch');
  assert.equal(h.bridge.getState().pointers.length, 0);
  h.bridge.dispose();
});

test('M637 touchstart batch expands to two downs; single-touch path unchanged', () => {
  const h = makeHarness();
  h.d.body.innerHTML = '<div id="a"></div><div id="b"></div>';
  const a = h.d.getElementById('a');
  const b = h.d.getElementById('b');
  h.setRect(a, rect(0, 0, 100, 100));
  h.setRect(b, rect(200, 0, 100, 100));
  const log = [];
  a.addEventListener('pointerdown', (e) => log.push(['down', 'A', e.pointerId]));
  b.addEventListener('pointerdown', (e) => log.push(['down', 'B', e.pointerId]));
  h.bridge.handleInput({
    type: 'touchstart', x: 10, y: 10, identifier: 41, timeStamp: 2000,
    changedTouches: [
      { identifier: 41, clientX: 10, clientY: 10 },
      { identifier: 42, clientX: 210, clientY: 10 },
    ],
  });
  assert.deepEqual(log, [['down', 'A', 41], ['down', 'B', 42]]);
  h.bridge.dispose();

  const h2 = makeHarness();
  h2.d.body.innerHTML = '<div id="a"></div>';
  const a2 = h2.d.getElementById('a');
  h2.setRect(a2, rect(0, 0, 100, 100));
  const ups = [];
  a2.addEventListener('pointerup', (e) => ups.push(e.pointerId));
  h2.bridge.handleInput({ type: 'touchstart', x: 10, y: 10, identifier: 51, timeStamp: 3000 });
  h2.bridge.handleInput({ type: 'touchend', x: 12, y: 10, identifier: 51, timeStamp: 3008 });
  assert.deepEqual(ups, [51], 'no changedTouches keeps the single-touch path');
  h2.bridge.dispose();
});

// --- Wheel delta scaling ---

test('M637 normalizeWheelDeltas scales line and page modes; bridge passes raw deltas through', () => {
  assert.deepEqual(normalizeWheelDeltas(2, -3, 1, { width: 800, height: 600 }), { x: 32, y: -48 });
  assert.deepEqual(normalizeWheelDeltas(1, 1, 2, { width: 800, height: 600 }), { x: 800, y: 600 });
  assert.deepEqual(normalizeWheelDeltas(1.5, -2.5, 0, { width: 800, height: 600 }), { x: 1.5, y: -2.5 });
  assert.deepEqual(normalizeWheelDeltas(1, 1, 2, null), { x: 16, y: 16 }, 'page mode without viewport falls back to line height');
  assert.deepEqual(normalizeWheelDeltas(NaN, undefined, 'x', null), { x: 0, y: 0 });

  const h = makeHarness();
  h.d.body.innerHTML = '<div id="a"></div>';
  const a = h.d.getElementById('a');
  h.setRect(a, rect(0, 0, 100, 100));
  const seen = [];
  a.addEventListener('wheel', (e) => seen.push([e.deltaX, e.deltaY, e.deltaMode]));
  h.bridge.handleInput(ev('wheel', 10, 10, { deltaX: 0, deltaY: 2, deltaMode: 2, timeStamp: 1000 }));
  h.bridge.handleInput(ev('wheel', 10, 10, { deltaX: 1.5, deltaY: -3.25, deltaMode: 1, timeStamp: 1004 }));
  assert.deepEqual(seen, [[0, 2, 2], [1.5, -3.25, 1]], 'raw deltas reach handlers unscaled');
  h.bridge.dispose();
});

// --- Hit test stacking contexts ---

test('M637 stacking: opacity parent isolates z-indexed child from positioned sibling', () => {
  const s = hitScene();
  s.d.body.innerHTML = '<div id="p"><div id="c"></div></div><div id="s"></div>';
  const p = s.d.getElementById('p');
  const c = s.d.getElementById('c');
  const sib = s.d.getElementById('s');
  s.set(p, 0, 0, 100, 100);
  s.set(c, 0, 0, 100, 100);
  s.set(sib, 0, 0, 100, 100);
  s.style(p, { opacity: 0.5 });
  s.style(c, { position: 'absolute', zIndex: 999 });
  s.style(sib, { position: 'absolute', zIndex: 2 });
  assert.equal(s.hit(10, 10).target, sib, 'sibling z=2 beats the opacity-context subtree regardless of child z=999');
  s.style(p, { opacity: 1 });
  assert.equal(s.hit(10, 10).target, c, 'without the context the child z=999 hoists above sibling');
  assert.equal(readStyleInfo({ opacity: 0.5 }).stackingContext, true);
  assert.equal(readStyleInfo({ opacity: 1 }).stackingContext, false);
});

test('M637 stacking: non-identity transform parent isolates; identity/none does not', () => {
  const s = hitScene();
  s.d.body.innerHTML = '<div id="p"><div id="c"></div></div><div id="s"></div>';
  const p = s.d.getElementById('p');
  const c = s.d.getElementById('c');
  const sib = s.d.getElementById('s');
  s.set(sib, 0, 0, 100, 100);
  s.style(c, { position: 'absolute', zIndex: 999 });
  s.style(sib, { position: 'absolute', zIndex: 2 });
  s.set(p, 0, 0, 100, 100);
  s.set(c, 0, 0, 100, 100);
  s.style(p, { transform: 'translate(5, 0)' });
  s.layout.get(c).x = -5;
  assert.equal(s.hit(10, 10).target, sib, 'translated parent forms a context: sibling wins');
  s.style(p, { transform: [1, 0, 0, 1, 0, 0] });
  s.layout.get(c).x = 0;
  assert.equal(s.hit(10, 10).target, c, 'identity transform does not form a context: child hoists');
  s.style(p, { transform: 'none' });
  assert.equal(s.hit(10, 10).target, c, 'transform none does not form a context');
});

test('M637 stacking: explicit static ignores z-index; missing position keeps legacy behavior', () => {
  const s = hitScene();
  s.d.body.innerHTML = '<div id="x"></div><div id="y"></div>';
  const x = s.d.getElementById('x');
  const y = s.d.getElementById('y');
  s.set(x, 0, 0, 100, 100);
  s.set(y, 0, 0, 100, 100);
  s.style(x, { position: 'static', zIndex: 5 });
  s.style(y, { position: 'absolute' });
  assert.equal(s.hit(10, 10).target, y, 'static z=5 is ignored: later positioned sibling wins');
  s.style(x, { zIndex: 5 });
  assert.equal(s.hit(10, 10).target, x, 'no position field: legacy z-index still applies (backward compat)');
  s.style(x, { position: 'static', zIndex: 5, isFlexItem: true });
  assert.equal(s.hit(10, 10).target, x, 'synthetic isFlexItem flag still keeps its z-index even when static');
});

test('M637 stacking: static child of a real flex/grid container honors z-index via parent display', () => {
  const s = hitScene();
  s.d.body.innerHTML = '<div id="flex"><div id="item"></div></div><div id="sib"></div>';
  const flex = s.d.getElementById('flex');
  const item = s.d.getElementById('item');
  const sib = s.d.getElementById('sib');
  s.set(flex, 0, 0, 100, 100);
  s.set(item, 0, 0, 100, 100);
  s.set(sib, 0, 0, 100, 100);
  s.style(item, { position: 'static', zIndex: 5 });
  s.style(sib, { position: 'absolute', zIndex: 1 });
  s.style(flex, { display: 'block' });
  assert.equal(s.hit(10, 10).target, sib, 'static z=5 in a block container stays ignored, sibling wins');
  s.style(flex, { display: 'flex' });
  assert.equal(s.hit(10, 10).target, item, 'parent flex display makes the static child a flex item: z=5 wins');
  s.style(flex, { display: 'grid' });
  assert.equal(s.hit(10, 10).target, item, 'parent grid display likewise honors the static z-index');
  assert.equal(
    readStyleInfo({ position: 'static', zIndex: 5 }).effectiveZ, 0,
    'single-sample readStyleInfo has no parent context and still zeroes static z',
  );
});

test('M637 stacking: StyleRecord transform-ref isolates the subtree (documented conservative rule)', () => {
  const s = hitScene();
  s.d.body.innerHTML = '<div id="p"><div id="c"></div></div><div id="s"></div>';
  const p = s.d.getElementById('p');
  const c = s.d.getElementById('c');
  const sib = s.d.getElementById('s');
  s.set(p, 0, 0, 100, 100);
  s.set(c, 0, 0, 100, 100);
  s.set(sib, 0, 0, 100, 100);
  s.style(c, { position: 'absolute', zIndex: 999 });
  s.style(sib, { position: 'absolute', zIndex: 2 });
  const rec = createStyleRecord();
  writeStyleU32(rec, STYLE_U32.TRANSFORM_REF, 7);
  s.style(p, rec);
  assert.equal(s.hit(10, 10).target, sib, 'any non-zero TRANSFORM_REF forms a context: sibling z=2 wins over child z=999');
  assert.equal(readStyleInfo(rec).stackingContext, true, 'record transform-ref is a context regardless of matrix identity');
  const recFlex = createStyleRecord();
  writeStyleU32(recFlex, STYLE_U32.DISPLAY, DISPLAY.FLEX);
  s.style(p, recFlex);
  s.style(c, { position: 'static', zIndex: 5 });
  s.style(sib, { position: 'absolute', zIndex: 1 });
  assert.equal(s.hit(10, 10).target, c, 'StyleRecord flex parent display also makes the static child honor z-index');
});

// --- Keyboard focus traversal ---

test('M637 focus: inert subtree is unfocusable and excluded from tab order', () => {
  const d = docWith('<div inert><button id="in1">x</button></div><button id="ok">y</button>');
  assert.deepEqual(collectTabOrder(d).map((n) => n.id), ['ok']);
  assert.equal(isFocusableElement(d.getElementById('in1')), false);
  const d2 = docWith('<button id="self" inert>s</button><button id="after">a</button>');
  assert.deepEqual(collectTabOrder(d2).map((n) => n.id), ['after']);
  assert.equal(isFocusableElement(d2.getElementById('self')), false);
});

test('M637 focus: disabled fieldset disables descendants except first legend subtree', () => {
  const d = docWith('<fieldset disabled><legend><button id="leg">L</button></legend><button id="fsb">F</button></fieldset><button id="after">A</button>');
  assert.deepEqual(collectTabOrder(d).map((n) => n.id), ['leg', 'after']);
  assert.equal(isFocusableElement(d.getElementById('fsb')), false);
  assert.equal(isFocusableElement(d.getElementById('leg')), true);
  const d2 = docWith('<fieldset><button id=" plain">p</button></fieldset>');
  // enabled fieldset (even with a stray id) keeps descendants focusable
  const plain = d2.querySelector('button');
  assert.equal(isFocusableElement(plain), true);
  const d3 = docWith('<fieldset disabled><button id="b">b</button></fieldset>');
  assert.equal(isFocusableElement(d3.getElementById('b')), false);
});

test('M637 focus: nested fieldsets evaluate the first-legend exception per disabled fieldset', () => {
  // (a) deep inside the OUTER disabled fieldset's first legend, across an inner enabled
  // fieldset: the outer exception covers it, so both predicates agree it is focusable.
  const d = docWith('<fieldset disabled><legend><fieldset><div><button id="deep">D</button></div></fieldset></legend><button id="plain">P</button></fieldset>');
  const deep = d.getElementById('deep');
  assert.equal(isFocusableElement(deep), true, 'inside outer first legend across inner enabled fieldset');
  assert.equal(isActivatableElement(deep), true);
  assert.deepEqual(collectTabOrder(d).map((n) => n.id), ['deep'], 'tab order agrees with isFocusableElement');
  assert.equal(isFocusableElement(d.getElementById('plain')), false, 'outside the first legend stays disabled');
  // (b) button inside the SECOND legend of a disabled fieldset: not covered by the exception.
  const d2 = docWith('<fieldset disabled><legend><span>L1</span></legend><legend><button id="second">S</button></legend></fieldset><button id="after">A</button>');
  const second = d2.getElementById('second');
  assert.equal(isFocusableElement(second), false, 'second legend is not the exception');
  assert.equal(isActivatableElement(second), false);
  assert.deepEqual(collectTabOrder(d2).map((n) => n.id), ['after'], 'tab order agrees: second-legend button excluded');
  // inner disabled fieldset inside the outer first legend: the inner fieldset has no
  // legend exception of its own, so its descendants stay disabled in both paths.
  const d3 = docWith('<fieldset disabled><legend><fieldset disabled><button id="inner">I</button></fieldset></legend></fieldset>');
  const inner = d3.getElementById('inner');
  assert.equal(isFocusableElement(inner), false, 'inner disabled fieldset blocks with no legend exception');
  assert.deepEqual(collectTabOrder(d3).map((n) => n.id), []);
});

test('M637 focus: inert/hidden subtree neighbours still resolve via consistent domIndex', () => {
  // The -1 current sits after an inert subtree; with consistent domIndex the forward
  // neighbour is the next zero-stop, not a wrap.
  const d = docWith('<div inert><button id="in1">x</button><button id="in2">y</button></div><button id="b1">1</button><div id="mid" tabindex="-1">m</div><button id="b2">2</button>');
  const mid = d.getElementById('mid');
  assert.equal(nextTabTarget(d, mid, 1).id, 'b2', 'forward from mid reaches b2 despite the inert subtree');
  assert.equal(nextTabTarget(d, mid, -1).id, 'b1', 'backward from mid reaches b1 despite the inert subtree');
  const d2 = docWith('<div hidden><button id="h1">x</button></div><div id="first" tabindex="-1">f</div><button id="ok">y</button>');
  assert.equal(nextTabTarget(d2, d2.getElementById('first'), 1).id, 'ok', 'hidden subtree does not skew the neighbour');
  assert.equal(nextTabTarget(d2, d2.getElementById('first'), -1).id, 'ok', 'backward wraps to the last stop');
});

test('M637 focus: radio group contributes a single tab stop (checked wins)', () => {
  const d = docWith('<input type="radio" name="g" id="r1"><input type="radio" name="g" id="r2" checked><input type="radio" name="g" id="r3">');
  assert.deepEqual(collectTabOrder(d).map((n) => n.id), ['r2'], 'checked member is the group stop');
  const d2 = docWith('<input type="radio" name="g" id="r1"><input type="radio" name="g" id="r2">');
  assert.deepEqual(collectTabOrder(d2).map((n) => n.id), ['r1'], 'no checked member: first is the stop');
  const d3 = docWith('<input type="radio" name="g" id="r1"><button id="mid">m</button><input type="radio" name="g" id="r2">');
  assert.deepEqual(collectTabOrder(d3).map((n) => n.id), ['r1', 'mid']);
  assert.equal(isFocusableElement(d3.getElementById('r2')), true, 'non-stop members remain programmatically focusable');
});

test('M637 focus: radio positive-tabindex members obey the single-stop rule (checked wins)', () => {
  const d = docWith('<input type="radio" name="g" id="r1"><input type="radio" name="g" id="r2" tabindex="3" checked><input type="radio" name="g" id="r3">');
  assert.deepEqual(collectTabOrder(d).map((n) => n.id), ['r2'], 'checked positive member is the only stop');
  const d2 = docWith('<input type="radio" name="g" id="r1" tabindex="2"><input type="radio" name="g" id="r2" checked>');
  assert.deepEqual(collectTabOrder(d2).map((n) => n.id), ['r2'], 'checked wins over an earlier unchecked positive member');
  const d3 = docWith('<input type="radio" name="g" id="r1" tabindex="2"><input type="radio" name="g" id="r2">');
  assert.deepEqual(collectTabOrder(d3).map((n) => n.id), ['r1'], 'no checked member: first in final order is the stop');
  const d4 = docWith('<input type="radio" name="g" id="r1" tabindex="5"><input type="radio" name="g" id="r2" tabindex="1" checked><button id="tail">t</button>');
  assert.deepEqual(collectTabOrder(d4).map((n) => n.id), ['r2', 'tail'], 'positive tabindex orders the single group stop');
});

test('M637 focus: tab from a tabindex=-1 element goes to the DOM-order neighbour', () => {
  const d = docWith('<button id="b1">1</button><div id="mid" tabindex="-1">m</div><button id="b2">2</button>');
  const mid = d.getElementById('mid');
  assert.equal(nextTabTarget(d, mid, 1).id, 'b2', 'forward from mid reaches the next stop');
  assert.equal(nextTabTarget(d, mid, -1).id, 'b1', 'backward from mid reaches the previous stop');
  const d2 = docWith('<div id="first" tabindex="-1">f</div><button id="b1">1</button>');
  assert.equal(nextTabTarget(d2, d2.getElementById('first'), 1).id, 'b1');
  assert.equal(nextTabTarget(d2, d2.getElementById('first'), -1).id, 'b1', 'backward wraps to the last stop');
});

test('M637 focus: bridge Tab traversal skips inert and disabled-fieldset controls', () => {
  const h = makeHarness();
  h.d.body.innerHTML = '<div inert><button id="in1">x</button></div><fieldset disabled><button id="fsb">F</button></fieldset><button id="ok">y</button>';
  const okEl = h.d.getElementById('ok');
  h.setRect(okEl, rect(0, 0, 100, 40));
  h.bridge.handleInput(ev('keydown', 0, 0, { key: 'Tab', timeStamp: 1000 }));
  assert.equal(h.d.activeElement, okEl, 'Tab lands on the only reachable control');
  h.bridge.dispose();
});
