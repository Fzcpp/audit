/**
 * M705 (bridgehovshot): per-pointermove hover dispatch allocation reduction.
 *
 * `performHitTest` used to build a fresh 7-field input object for
 * `adapter.hitTestDocument(...)` on every hit test (every pointermove and every
 * reconcileHover). The bridge now reuses one bridge-scoped scratch object
 * (`hitTestInputScratch`), pre-computing `resolveSideTables()` into a local
 * before writing so a reentrant host callback cannot corrupt the outer call.
 *
 * This file pins behavioural equivalence of the hit/hover path:
 *  - move-stream dispatch targets and boundary event ordering (pointer + mouse
 *    families, bubbling out/over, non-bubbling leave/enter) stay exact;
 *  - a host callback (`getSideTables` / `getLayoutOf`) that re-enters the bridge
 *    mid-hit-test does not corrupt the outer event fields, target or hover chain;
 *  - two bridges never share hit-test scratch state;
 *  - the source no longer allocates an input object literal per hit test.
 *
 * Pure Node: real VirtualDocument + Map layout provider + unified hit core.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { createAirInputBridge as createAirInputBridgeCore } from '../../src/air-input/bridge.mjs';
import { getHitCore } from './helpers.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BRIDGE_SOURCE = readFileSync(join(HERE, '..', '..', 'src', 'air-input', 'bridge.mjs'), 'utf8')
  .replace(/\r\n?/g, '\n');

const createAirInputBridge = (options = {}) => createAirInputBridgeCore({ core: getHitCore(), ...options });

const BOUNDARY = [
  'pointerout', 'mouseout', 'pointerleave', 'mouseleave',
  'pointerenter', 'mouseenter', 'pointerover', 'mouseover',
];
const MOVE_TYPES = ['pointermove', 'mousemove'];

function makeScene(bridgeOptions = {}, layoutOverride = null) {
  const doc = createVirtualDocument(null);
  doc.body.innerHTML = '<div id="a"><div id="b">B</div></div><div id="c">C</div>';
  const a = doc.getElementById('a');
  const b = doc.getElementById('b');
  const c = doc.getElementById('c');
  const layout = layoutOverride || new Map([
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
    ...bridgeOptions,
  });
  return { doc, a, b, c, layout, bridge };
}

function labelOf(node) {
  if (!node) return null;
  return node.id || node.tagName || 'doc';
}

function recordDispatch(nodes, log) {
  for (const node of nodes) {
    for (const type of BOUNDARY) {
      node.addEventListener(type, (e) => {
        log.push({
          type,
          current: labelOf(e.currentTarget),
          target: labelOf(e.target),
          related: labelOf(e.relatedTarget),
          bubbles: e.bubbles,
          cancelable: e.cancelable,
          x: e.clientX,
          y: e.clientY,
          pageX: e.pageX,
          pageY: e.pageY,
          timeStamp: e.timeStamp,
          hasPointerId: Object.prototype.hasOwnProperty.call(e, 'pointerId'),
          hasPointerType: Object.prototype.hasOwnProperty.call(e, 'pointerType'),
          pointerId: e.pointerId,
          pointerType: e.pointerType,
        });
      });
    }
    for (const type of MOVE_TYPES) {
      node.addEventListener(type, (e) => {
        log.push({
          type,
          current: labelOf(e.currentTarget),
          target: labelOf(e.target),
          x: e.x,
          y: e.y,
          clientX: e.clientX,
          clientY: e.clientY,
          movementX: e.movementX,
          movementY: e.movementY,
          timeStamp: e.timeStamp,
          hasPointerId: Object.prototype.hasOwnProperty.call(e, 'pointerId'),
          pointerId: e.pointerId,
          pointerType: e.pointerType,
        });
      });
    }
  }
  return log;
}

function move(x, y, timeStamp) {
  return {
    type: 'pointermove',
    x,
    y,
    pointerId: 1,
    pointerType: 'mouse',
    button: 0,
    buttons: 0,
    timeStamp,
  };
}

const isMove = (e) => e.type === 'pointermove' || e.type === 'mousemove';
const fmt = (e) => `${e.type}@${e.current}:target=${e.target}${e.related ? `:rel=${e.related}` : ''}`;
const boundarySeq = (log) => log.filter((e) => !isMove(e)).map(fmt);
const moveOn = (log, type, current) => log.filter((e) => e.type === type && e.current === current);

test('hover move stream: exact boundary order and targets across enter, stationary, sibling, and leave', () => {
  const { bridge, a, b, c, doc } = makeScene();
  const log = recordDispatch([a, b, c, doc.body, doc.documentElement], []);

  // 1. Enter: non-bubbling enter top-down (pointer+mouse per node), then bubbling
  //    pointerover/mouseover target -> html.
  assert.equal(bridge.handleInput(move(100, 100, 1000)), true);
  assert.deepEqual(boundarySeq(log), [
    'pointerenter@HTML:target=HTML',
    'mouseenter@HTML:target=HTML',
    'pointerenter@BODY:target=BODY',
    'mouseenter@BODY:target=BODY',
    'pointerenter@a:target=a',
    'mouseenter@a:target=a',
    'pointerenter@b:target=b',
    'mouseenter@b:target=b',
    'pointerover@b:target=b',
    'pointerover@a:target=b',
    'pointerover@BODY:target=b',
    'pointerover@HTML:target=b',
    'mouseover@b:target=b',
    'mouseover@a:target=b',
    'mouseover@BODY:target=b',
    'mouseover@HTML:target=b',
  ]);
  const moveB = moveOn(log, 'pointermove', 'b')[0];
  assert.ok(moveB, 'pointermove dispatched to b');
  assert.equal(moveB.target, 'b');
  assert.equal(moveB.x, 100);
  assert.equal(moveB.y, 100);
  assert.equal(moveB.hasPointerId, true);
  assert.equal(moveB.pointerId, 1);
  const moveBCompat = moveOn(log, 'mousemove', 'b')[0];
  assert.ok(moveBCompat, 'compat mousemove dispatched to b');
  assert.equal(moveBCompat.hasPointerId, false, 'compat mouse event carries no pointerId');
  assert.equal(moveBCompat.x, 100);
  assert.equal(moveBCompat.timeStamp, 1000);

  // 2. Stationary stream: 25 moves inside b emit zero boundary events; every move
  //    keeps target b and consistent movement deltas.
  log.length = 0;
  for (let i = 0; i < 25; i += 1) {
    assert.equal(bridge.handleInput(move(100 + (i % 3), 100, 1001 + i)), true);
  }
  assert.deepEqual(boundarySeq(log), [], 'stationary pointermove emits no boundary events');
  const stationaryPointer = moveOn(log, 'pointermove', 'b');
  const stationaryMouse = moveOn(log, 'mousemove', 'b');
  assert.equal(stationaryPointer.length, 25);
  assert.equal(stationaryMouse.length, 25);
  assert.ok(stationaryPointer.every((e) => e.target === 'b' && e.y === 100));
  assert.equal(stationaryPointer[1].x, 101);
  assert.equal(stationaryPointer[1].movementX, 1);
  assert.equal(stationaryPointer[1].timeStamp, 1002);

  // 3. Sibling move b -> c: bubbling out (target->html), non-bubbling leave
  //    bottom-up (b, a; shared body/html excluded), non-bubbling enter top-down
  //    (c only), bubbling over (c->html).
  log.length = 0;
  assert.equal(bridge.handleInput(move(300, 100, 2000)), true);
  assert.deepEqual(boundarySeq(log), [
    'pointerout@b:target=b:rel=c',
    'pointerout@a:target=b:rel=c',
    'pointerout@BODY:target=b:rel=c',
    'pointerout@HTML:target=b:rel=c',
    'mouseout@b:target=b:rel=c',
    'mouseout@a:target=b:rel=c',
    'mouseout@BODY:target=b:rel=c',
    'mouseout@HTML:target=b:rel=c',
    'pointerleave@b:target=b:rel=c',
    'mouseleave@b:target=b:rel=c',
    'pointerleave@a:target=a:rel=c',
    'mouseleave@a:target=a:rel=c',
    'pointerenter@c:target=c:rel=b',
    'mouseenter@c:target=c:rel=b',
    'pointerover@c:target=c:rel=b',
    'pointerover@BODY:target=c:rel=b',
    'pointerover@HTML:target=c:rel=b',
    'mouseover@c:target=c:rel=b',
    'mouseover@BODY:target=c:rel=b',
    'mouseover@HTML:target=c:rel=b',
  ]);
  const outB = log.find((e) => e.type === 'pointerout' && e.current === 'b');
  assert.equal(outB.x, 300);
  assert.equal(outB.y, 100);
  assert.equal(outB.bubbles, true);
  assert.equal(outB.cancelable, true);
  assert.equal(outB.hasPointerId, true);
  assert.equal(outB.pointerId, 1);
  assert.equal(outB.pointerType, 'mouse');
  const outBCompat = log.find((e) => e.type === 'mouseout' && e.current === 'b');
  assert.equal(outBCompat.hasPointerId, false);
  assert.equal(outBCompat.hasPointerType, false);
  const leaveB = log.find((e) => e.type === 'pointerleave' && e.current === 'b');
  assert.equal(leaveB.bubbles, false);
  assert.equal(leaveB.cancelable, false);
  const moveC = moveOn(log, 'pointermove', 'c')[0];
  assert.ok(moveC, 'pointermove dispatched to c');
  assert.equal(moveC.target, 'c');
  assert.equal(moveC.x, 300);
  assert.equal(moveC.y, 100);
  assert.ok(moveOn(log, 'mousemove', 'c')[0], 'compat mousemove dispatched to c');

  // 4. Leave: move to empty space clears hover; out/leave on the whole old chain.
  log.length = 0;
  assert.equal(bridge.handleInput(move(600, 300, 3000)), true);
  assert.deepEqual(boundarySeq(log), [
    'pointerout@c:target=c',
    'pointerout@BODY:target=c',
    'pointerout@HTML:target=c',
    'mouseout@c:target=c',
    'mouseout@BODY:target=c',
    'mouseout@HTML:target=c',
    'pointerleave@c:target=c',
    'mouseleave@c:target=c',
    'pointerleave@BODY:target=BODY',
    'mouseleave@BODY:target=BODY',
    'pointerleave@HTML:target=HTML',
    'mouseleave@HTML:target=HTML',
  ]);
  assert.equal(bridge.getState().hovered, null);
  bridge.dispose();
});

test('reentrant getSideTables callback before hit-test input write does not corrupt outer dispatch', () => {
  let reentered = false;
  let bridgeRef = null;
  const scene = makeScene({
    getSideTables: () => {
      if (!reentered && bridgeRef) {
        reentered = true;
        bridgeRef.handleInput(move(300, 100, 2500));
      }
      return null;
    },
  });
  bridgeRef = scene.bridge;
  const log = recordDispatch([scene.a, scene.b, scene.c, scene.doc.body, scene.doc.documentElement], []);

  // The outer hit test resolves side tables before writing its scratch fields, so the
  // nested move runs first (hover settles on c), then the outer move to (100,100) is
  // dispatched with its own coordinates/target b rather than the nested call's (300,100).
  assert.equal(scene.bridge.handleInput(move(100, 100, 1000)), true);
  assert.equal(reentered, true);
  const nestedMove = log.find((e) => e.type === 'pointermove' && e.current === 'c' && e.timeStamp === 2500);
  assert.ok(nestedMove, 'nested pointermove dispatched to c at ts 2500');
  assert.equal(nestedMove.x, 300);
  const outerMove = log.find((e) => e.type === 'pointermove' && e.current === 'b' && e.timeStamp === 1000);
  assert.ok(outerMove, 'outer pointermove dispatched to b at ts 1000');
  assert.equal(outerMove.target, 'b');
  assert.equal(outerMove.x, 100);
  assert.equal(outerMove.y, 100);
  const outerOver = log.find((e) => e.type === 'pointerover' && e.current === 'b' && e.timeStamp === 1000);
  assert.ok(outerOver, 'outer pointerover to b carries outer fields');
  assert.equal(outerOver.x, 100);
  assert.equal(outerOver.related, 'c');
  assert.equal(scene.bridge.getState().hovered, scene.b);
  scene.bridge.dispose();
});

test('reentrant getLayoutOf callback during hit-test keeps outer event fields isolated', () => {
  let reentered = false;
  let bridgeRef = null;
  let layout = null;
  const scene = makeScene({
    getLayoutOf: (node) => {
      if (!reentered && bridgeRef) {
        reentered = true;
        bridgeRef.handleInput(move(300, 100, 2500));
      }
      return layout.get(node) || null;
    },
  });
  layout = scene.layout;
  bridgeRef = scene.bridge;
  const log = recordDispatch([scene.a, scene.b, scene.c], []);

  // Prime on b: the layout callback fires mid-hit-test and the nested move lands on c,
  // then the outer move still settles on b with its own fields.
  assert.equal(scene.bridge.handleInput(move(100, 100, 1000)), true);
  assert.equal(reentered, true);
  const primeOuter = log.find((e) => e.type === 'pointermove' && e.current === 'b' && e.timeStamp === 1000);
  assert.ok(primeOuter, 'outer prime pointermove still targets b');
  assert.equal(primeOuter.x, 100);
  assert.equal(scene.bridge.getState().hovered, scene.b);

  // Second move b -> c with a nested reentrant move at the same point: the outer event
  // fields must stay (300,100,2000) and hover must settle on c once.
  log.length = 0;
  reentered = false;
  assert.equal(scene.bridge.handleInput(move(300, 100, 2000)), true);
  assert.equal(reentered, true);
  const outer2900 = log.find((e) => e.type === 'pointermove' && e.current === 'c' && e.timeStamp === 2000);
  assert.ok(outer2900, 'outer pointermove dispatched with outer timestamp');
  assert.equal(outer2900.target, 'c');
  assert.equal(outer2900.x, 300);
  assert.equal(outer2900.y, 100);
  assert.equal(log.filter((e) => e.type === 'pointerout' && e.current === 'b').length, 1, 'pointerout on b fires once');
  assert.equal(scene.bridge.getState().hovered, scene.c);
  scene.bridge.dispose();
});

test('two bridges do not share hit-test scratch state across interleaved moves', () => {
  const sceneA = makeScene();
  const sceneB = makeScene();
  const logA = recordDispatch([sceneA.a, sceneA.b, sceneA.c], []);
  const logB = recordDispatch([sceneB.a, sceneB.b, sceneB.c], []);

  assert.equal(sceneA.bridge.handleInput(move(100, 100, 1000)), true);
  assert.equal(sceneB.bridge.handleInput(move(300, 100, 1000)), true);
  assert.equal(sceneA.bridge.handleInput(move(300, 100, 1001)), true);
  assert.equal(sceneB.bridge.handleInput(move(100, 100, 1001)), true);

  assert.equal(sceneA.bridge.getState().hovered, sceneA.c);
  assert.equal(sceneB.bridge.getState().hovered, sceneB.b);
  const finalMoveA = moveOn(logA, 'pointermove', 'c').pop();
  const finalMoveB = moveOn(logB, 'pointermove', 'b').pop();
  assert.ok(finalMoveA && finalMoveA.target === 'c' && finalMoveA.x === 300);
  assert.ok(finalMoveB && finalMoveB.target === 'b' && finalMoveB.x === 100);
  const overC = logA.find((e) => e.type === 'pointerover' && e.current === 'c');
  const overB = logB.find((e) => e.type === 'pointerover' && e.current === 'b');
  assert.equal(overC.related, 'b');
  assert.equal(overB.related, 'c');
  assert.notEqual(sceneA.bridge.getState().hovered, sceneB.bridge.getState().hovered);
  sceneA.bridge.dispose();
  sceneB.bridge.dispose();
});

test('source: hit-test input object literal is replaced by a single bridge-scoped scratch', () => {
  const src = BRIDGE_SOURCE;
  assert.ok(src.includes('const hitTestInputScratch = {'), 'bridge-scoped hit-test scratch exists');
  assert.equal(
    /adapter\.hitTestDocument\(\s*\{/.test(src),
    false,
    'no per-call object literal is passed to adapter.hitTestDocument',
  );
  const callSites = src.match(/adapter\.hitTestDocument\(/g) || [];
  assert.equal(callSites.length, 1, 'single hitTestDocument call site');
  assert.ok(src.includes('res = adapter.hitTestDocument(hitInput);'));
  // Scratch assignment must happen after resolveSideTables() so a reentrant host
  // callback (which reads/writes the same scratch) cannot be overwritten by partial state.
  const resolveIdx = src.indexOf('const sideTables = resolveSideTables();');
  const writeIdx = src.indexOf('hitInput.sideTables = sideTables;');
  assert.ok(resolveIdx > 0 && writeIdx > resolveIdx, 'side tables resolved before scratch write');
});
