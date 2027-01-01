import test from 'node:test';
import assert from 'node:assert/strict';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { createAirInputBridge as createAirInputBridgeCore } from '../../src/air-input/bridge.mjs';
import { getHitCore } from './helpers.mjs';

const createAirInputBridge = (options = {}) => createAirInputBridgeCore({ core: getHitCore(), ...options });

function makeScene() {
  const doc = createVirtualDocument(null);
  doc.body.innerHTML = '<div id="a"><div id="b">B</div></div><div id="c">C</div>';
  const a = doc.getElementById('a');
  const b = doc.getElementById('b');
  const c = doc.getElementById('c');
  const layout = new Map([
    [a, { x: 0, y: 0, width: 400, height: 400 }],
    [b, { x: 40, y: 40, width: 200, height: 200 }],
    [c, { x: 250, y: 40, width: 100, height: 100 }],
  ]);
  let clock = 1000;
  const bridge = createAirInputBridge({
    doc,
    getLayoutOf: (node) => layout.get(node) || null,
    viewport: { width: 800, height: 600, dpr: 1 },
    now: () => clock,
  });
  return {
    doc,
    a,
    b,
    c,
    layout,
    bridge,
    tick: (ms = 1) => {
      clock += ms;
      return clock;
    },
  };
}

function recordEvents(targets, types) {
  const log = [];
  const record = (label) => (event) => log.push({
    label,
    event,
    type: event.type,
    target: event.target && event.target.id,
    currentTarget: event.currentTarget && event.currentTarget.id,
    phase: event.eventPhase,
    x: event.x,
    y: event.y,
    clientX: event.clientX,
    clientY: event.clientY,
    pageX: event.pageX,
    pageY: event.pageY,
    button: event.button,
    buttons: event.buttons,
    detail: event.detail,
    pointerId: event.pointerId,
    pointerType: event.pointerType,
    isPrimary: event.isPrimary,
    movementX: event.movementX,
    movementY: event.movementY,
    timeStamp: event.timeStamp,
    bubbles: event.bubbles,
    cancelable: event.cancelable,
    ctrlKey: event.ctrlKey,
    shiftKey: event.shiftKey,
    altKey: event.altKey,
    metaKey: event.metaKey,
    relatedTarget: event.relatedTarget ? event.relatedTarget.id : null,
    hasPointerId: Object.prototype.hasOwnProperty.call(event, 'pointerId'),
    hasPointerType: Object.prototype.hasOwnProperty.call(event, 'pointerType'),
  });
  for (const [target, label] of targets) {
    for (const type of types) target.addEventListener(type, record(label));
  }
  return log;
}

const POINTER_MOVE_RAW = Object.freeze({
  type: 'pointermove',
  x: 100,
  y: 100,
  pointerId: 1,
  pointerType: 'mouse',
  button: 0,
  buttons: 0,
  timeStamp: 1000,
});

test('pointermove hot path: exact event fields, movement deltas and hover boundary sequencing', () => {
  const { bridge, a, b, c } = makeScene();
  const types = [
    'pointermove', 'mousemove',
    'pointerout', 'mouseout', 'pointerleave', 'mouseleave',
    'pointerenter', 'mouseenter', 'pointerover', 'mouseover',
  ];
  const log = recordEvents([[b, 'b'], [c, 'c'], [a, 'a']], types);
  const raw = { ...POINTER_MOVE_RAW };

  assert.equal(bridge.handleInput(raw), true);
  const firstMove = log.find((e) => e.type === 'pointermove' && e.label === 'b');
  assert.ok(firstMove, 'pointermove dispatched to b');
  assert.deepEqual({
    x: firstMove.x,
    y: firstMove.y,
    clientX: firstMove.clientX,
    clientY: firstMove.clientY,
    pageX: firstMove.pageX,
    pageY: firstMove.pageY,
    button: firstMove.button,
    buttons: firstMove.buttons,
    detail: firstMove.detail,
    pointerId: firstMove.pointerId,
    pointerType: firstMove.pointerType,
    isPrimary: firstMove.isPrimary,
    movementX: firstMove.movementX,
    movementY: firstMove.movementY,
    timeStamp: firstMove.timeStamp,
    bubbles: firstMove.bubbles,
    cancelable: firstMove.cancelable,
    ctrlKey: firstMove.ctrlKey,
    shiftKey: firstMove.shiftKey,
    altKey: firstMove.altKey,
    metaKey: firstMove.metaKey,
    hasPointerId: firstMove.hasPointerId,
    hasPointerType: firstMove.hasPointerType,
  }, {
    x: 100,
    y: 100,
    clientX: 100,
    clientY: 100,
    pageX: 100,
    pageY: 100,
    button: 0,
    buttons: 0,
    detail: 0,
    pointerId: 1,
    pointerType: 'mouse',
    isPrimary: true,
    movementX: 0,
    movementY: 0,
    timeStamp: 1000,
    bubbles: true,
    cancelable: true,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    hasPointerId: true,
    hasPointerType: true,
  });

  const firstCompat = log.find((e) => e.type === 'mousemove' && e.label === 'b');
  assert.ok(firstCompat, 'compat mousemove dispatched to b');
  assert.equal(firstCompat.hasPointerId, false, 'compat mouse event carries no pointerId');
  assert.equal(firstCompat.hasPointerType, false, 'compat mouse event carries no pointerType');
  assert.equal(firstCompat.x, 100);
  assert.equal(firstCompat.timeStamp, 1000);

  const initialBoundary = log
    .filter((e) => e.type !== 'pointermove' && e.type !== 'mousemove')
    .map((e) => `${e.type}:${e.label}`);
  assert.ok(initialBoundary.includes('pointerenter:b'));
  assert.ok(initialBoundary.includes('pointerover:b'));
  assert.ok(initialBoundary.includes('mouseenter:b'));
  assert.ok(initialBoundary.includes('mouseover:b'));

  log.length = 0;
  raw.timeStamp = 1001;
  assert.equal(bridge.handleInput(raw), true);
  assert.deepEqual(
    log.filter((e) => e.type !== 'pointermove' && e.type !== 'mousemove'),
    [],
    'repeated stationary pointermove emits no boundary events',
  );
  assert.equal(log.filter((e) => e.type === 'pointermove' && e.label === 'b').length, 1);
  assert.equal(log.filter((e) => e.type === 'mousemove' && e.label === 'b').length, 1);

  log.length = 0;
  raw.x = 300;
  raw.y = 100;
  raw.timeStamp = 1002;
  assert.equal(bridge.handleInput(raw), true);
  const moveToC = log.find((e) => e.type === 'pointermove' && e.label === 'c');
  assert.ok(moveToC, 'pointermove dispatched to c');
  assert.equal(moveToC.x, 300);
  assert.equal(moveToC.movementX, 200);
  assert.equal(moveToC.movementY, 0);

  const pointerBoundary = log
    .filter((e) => e.type.startsWith('pointer') && e.type !== 'pointermove')
    .map((e) => `${e.type}:${e.label}`);
  assert.ok(pointerBoundary.includes('pointerout:b'));
  assert.ok(pointerBoundary.includes('pointerleave:b'));
  assert.ok(pointerBoundary.includes('pointerenter:c'));
  assert.ok(pointerBoundary.includes('pointerover:c'));
  assert.ok(pointerBoundary.indexOf('pointerout:b') < pointerBoundary.indexOf('pointerover:c'));
  const outB = log.find((e) => e.type === 'pointerout' && e.label === 'b');
  const overC = log.find((e) => e.type === 'pointerover' && e.label === 'c');
  assert.equal(outB.relatedTarget, 'c');
  assert.equal(overC.relatedTarget, 'b');

  const coalesced = moveToC.event.getCoalescedEvents();
  assert.equal(coalesced.length, 1);
  assert.notEqual(coalesced[0], moveToC.event, 'snapshot element is not the live event');
  assert.equal(coalesced[0].type, 'pointermove');
  assert.equal(coalesced[0].x, 300);
  assert.equal(coalesced[0].movementX, 200);
  coalesced[0].x = -999;
  assert.equal(moveToC.event.x, 300, 'snapshot mutation does not corrupt live event');
  const predicted = moveToC.event.getPredictedEvents();
  assert.equal(predicted.length, 1);
  assert.notEqual(predicted[0], coalesced[0]);

  const hoverChain = bridge.getState().hoverChain;
  assert.equal(hoverChain[0], c);
  assert.equal(b._hasPseudo('hover'), false);
  assert.equal(c._hasPseudo('hover'), true);
  bridge.dispose();
});

test('pointermove capture redirects target and hover without changing event fields', () => {
  const { bridge, b, c } = makeScene();
  const log = recordEvents([[b, 'b'], [c, 'c']], ['pointermove', 'mousemove', 'pointerover', 'pointerout']);
  assert.equal(bridge.setPointerCapture(1, c), true);
  const raw = { ...POINTER_MOVE_RAW };
  assert.equal(bridge.handleInput(raw), true);
  const pointerMove = log.find((e) => e.type === 'pointermove' && e.label === 'c');
  assert.ok(pointerMove, 'captured target receives pointermove');
  assert.equal(pointerMove.x, 100);
  assert.equal(pointerMove.y, 100);
  assert.equal(pointerMove.pointerId, 1);
  const compatMove = log.find((e) => e.type === 'mousemove' && e.label === 'c');
  assert.ok(compatMove, 'compat mousemove follows captured target');
  assert.equal(compatMove.x, 100);
  assert.equal(bridge.hasPointerCapture(1), true);
  assert.equal(bridge.releasePointerCapture(1), true);
  assert.equal(bridge.hasPointerCapture(1), false);
  bridge.dispose();
});

test('reentrant handleInput during pointermove keeps outer event fields and movement scratch isolated', () => {
  const { bridge, b, c } = makeScene();
  const log = recordEvents([[b, 'b'], [c, 'c']], ['pointermove', 'mousemove']);
  let reentered = false;
  b.addEventListener('pointermove', () => {
    if (reentered) return;
    reentered = true;
    bridge.handleInput({
      type: 'pointermove',
      x: 300,
      y: 100,
      pointerId: 1,
      pointerType: 'mouse',
      button: 0,
      buttons: 0,
      timeStamp: 5555,
    });
  });
  const outer = { ...POINTER_MOVE_RAW, timeStamp: 1234 };
  assert.equal(bridge.handleInput(outer), true);
  const outerMove = log.find((e) => e.type === 'pointermove' && e.label === 'b' && e.timeStamp === 1234);
  assert.ok(outerMove);
  const outerCompat = log.find((e) => e.type === 'mousemove' && e.label === 'b');
  assert.ok(outerCompat, 'outer compat mousemove still dispatched after nested handleInput');
  assert.equal(outerCompat.x, 100);
  assert.equal(outerCompat.y, 100);
  assert.equal(outerCompat.timeStamp, 1234);
  assert.equal(outerCompat.movementX, 0);
  const innerCompat = log.find((e) => e.type === 'mousemove' && e.label === 'c');
  assert.ok(innerCompat);
  assert.equal(innerCompat.x, 300);
  assert.equal(innerCompat.timeStamp, 5555);
  const state = bridge.getState();
  assert.equal(state.lastEvent.type, 'pointermove');
  assert.equal(state.lastEvent.x, 100);
  assert.equal(state.lastEvent.timeStamp, 1234);
  bridge.dispose();
});

test('reentrant pointermove during hover boundary dispatch does not corrupt outer boundary fields', () => {
  const { bridge, b, c } = makeScene();
  const log = recordEvents([[b, 'b'], [c, 'c']], [
    'pointermove', 'mousemove',
    'pointerout', 'pointerleave', 'pointerenter', 'pointerover',
    'mouseout', 'mouseleave', 'mouseenter', 'mouseover',
  ]);
  assert.equal(bridge.handleInput({ ...POINTER_MOVE_RAW, timeStamp: 1000 }), true);
  log.length = 0;
  let reentered = false;
  b.addEventListener('pointerout', () => {
    if (reentered) return;
    reentered = true;
    bridge.handleInput({ ...POINTER_MOVE_RAW, timeStamp: 7777 });
  });
  assert.equal(bridge.handleInput({ ...POINTER_MOVE_RAW, x: 300, y: 100, timeStamp: 2000 }), true);
  const overC = log.find((e) => e.type === 'pointerover' && e.label === 'c' && e.timeStamp === 2000);
  assert.ok(overC, 'outer pointerover to c still dispatched with outer fields');
  assert.equal(overC.x, 300);
  assert.equal(overC.y, 100);
  assert.equal(overC.pointerId, 1);
  assert.equal(overC.relatedTarget, 'b');
  const outB = log.find((e) => e.type === 'pointerout' && e.label === 'b' && e.timeStamp === 2000);
  assert.ok(outB);
  assert.equal(outB.x, 300);
  const leaveB = log.find((e) => e.type === 'pointerleave' && e.label === 'b' && e.timeStamp === 2000);
  assert.ok(leaveB);
  assert.equal(leaveB.x, 300);
  assert.equal(leaveB.relatedTarget, 'c');
  bridge.dispose();
});

test('pointermove listener added during dispatch is not called until the next dispatch', () => {
  const { bridge, b } = makeScene();
  const calls = [];
  const late = () => calls.push('late');
  const first = () => {
    calls.push('first');
    b.addEventListener('pointermove', late);
  };
  b.addEventListener('pointermove', first);
  const raw = { ...POINTER_MOVE_RAW };
  bridge.handleInput(raw);
  assert.deepEqual(calls, ['first']);
  calls.length = 0;
  raw.timeStamp = 1001;
  bridge.handleInput(raw);
  assert.deepEqual(calls, ['first', 'late']);
  bridge.dispose();
});

test('getState snapshots stay immune while internal hit/event/hover records are reused', () => {
  const { bridge, b, c } = makeScene();
  bridge.handleInput({ ...POINTER_MOVE_RAW, timeStamp: 1000 });
  const s1 = bridge.getState();
  assert.equal(s1.lastHit.target, b);
  assert.equal(s1.lastHit.x, 100);
  assert.equal(s1.lastEvent.type, 'pointermove');
  assert.equal(s1.lastEvent.x, 100);
  const path1 = s1.lastHit.path.slice();

  bridge.handleInput({ ...POINTER_MOVE_RAW, x: 300, y: 100, timeStamp: 2000 });
  const s2 = bridge.getState();
  assert.equal(s1.lastHit.target, b, 'earlier snapshot not mutated by reused lastHit');
  assert.equal(s1.lastHit.x, 100);
  assert.equal(s1.lastEvent.x, 100);
  assert.deepEqual(s1.lastHit.path, path1);
  assert.equal(s2.lastHit.target, c);
  assert.equal(s2.lastHit.x, 300);
  assert.equal(s2.lastEvent.x, 300);

  s2.lastHit.path.push('poison');
  s2.lastEvent.x = -1;
  s2.hoverChain.push('poison');
  const s3 = bridge.getState();
  assert.equal(s3.lastHit.path.includes('poison'), false);
  assert.equal(s3.lastEvent.x, 300);
  assert.equal(s3.hoverChain.includes('poison'), false);

  bridge.handleInput({ type: 'mousemove', x: 300, y: 100, button: 0, buttons: 0, timeStamp: 3000 });
  assert.deepEqual(bridge.getState().lastEvent, {
    type: 'mousemove', x: 300, y: 100, timeStamp: 3000, pointerId: 1, pointerType: 'mouse',
  });
  bridge.handleInput({ ...POINTER_MOVE_RAW, timeStamp: 4000 });
  assert.deepEqual(bridge.getState().lastEvent, {
    type: 'pointermove', x: 100, y: 100, timeStamp: 4000, pointerId: 1, pointerType: 'mouse',
  });
  bridge.dispose();
});

test('stationary pointermove keeps hover chain and pseudo classes unchanged across samples', () => {
  const { bridge, a, b, c } = makeScene();
  bridge.handleInput({ ...POINTER_MOVE_RAW, timeStamp: 1000 });
  const chain1 = bridge.getState().hoverChain;
  assert.equal(chain1[0], b);
  assert.ok(chain1.includes(a));
  assert.equal(b._hasPseudo('hover'), true);
  assert.equal(c._hasPseudo('hover'), false);

  bridge.handleInput({ ...POINTER_MOVE_RAW, timeStamp: 1001 });
  const chain2 = bridge.getState().hoverChain;
  assert.deepEqual(chain2.map((n) => n.id), chain1.map((n) => n.id));
  assert.equal(b._hasPseudo('hover'), true);
  assert.equal(c._hasPseudo('hover'), false);

  bridge.handleInput({ ...POINTER_MOVE_RAW, x: 300, y: 100, timeStamp: 1002 });
  assert.equal(b._hasPseudo('hover'), false);
  assert.equal(c._hasPseudo('hover'), true);
  assert.equal(bridge.getState().hoverChain[0], c);
  bridge.dispose();
});
