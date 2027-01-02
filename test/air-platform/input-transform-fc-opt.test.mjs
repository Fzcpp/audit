import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import * as inputTransformModule from '../../src/air-platform/input-transform.mjs';
import {
  SUPPORTED_INPUT_TYPES,
  TOUCH_POINTER_ID_OFFSET,
  expandTouchChangedTouches,
  normalizePointerLike,
} from '../../src/air-platform/input-transform.mjs';

const SRC_URL = new URL('../../src/air-platform/input-transform.mjs', import.meta.url);
const RECT = { left: 10, top: 20, width: 320, height: 200 };

function captureThrow(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail('expected function to throw typed fail-closed error, but it returned a fallback value');
}

test('source obeys ADR-037 hygiene and public export contract (pure LF, zero node: imports, frozen types, exact arity)', () => {
  const source = readFileSync(SRC_URL, 'utf8');
  assert.equal(source.includes('\r'), false, 'source must be pure LF');
  assert.equal(/from\s+['"]node:/.test(source), false, 'zero node: imports in src');
  assert.equal(/\brequire\s*\(/.test(source), false, 'no CommonJS require');
  assert.equal(/catch\s*\{/.test(source), false, 'bare catch without binding is forbidden');
  assert.equal(/catch\s*\([^)]*\)\s*\{\s*\}/.test(source), false, 'empty catch blocks are forbidden');

  assert.deepEqual(Object.keys(inputTransformModule).sort(), [
    'SUPPORTED_INPUT_TYPES',
    'TOUCH_POINTER_ID_OFFSET',
    'expandTouchChangedTouches',
    'normalizePointerLike',
  ]);
  assert.equal(normalizePointerLike.length, 1);
  assert.equal(expandTouchChangedTouches.length, 1);
  assert.deepEqual(SUPPORTED_INPUT_TYPES, [
    'pointerdown', 'pointermove', 'pointerup', 'pointercancel',
    'mousedown', 'mousemove', 'mouseup',
    'touchstart', 'touchmove', 'touchend', 'touchcancel',
    'wheel', 'keydown', 'keyup',
  ]);
  assert.ok(Object.isFrozen(SUPPORTED_INPUT_TYPES));
  assert.equal(TOUCH_POINTER_ID_OFFSET, 1000);
});

test('concrete pointer/mouse/touch/wheel/keyboard outputs use logical CSS coords, touch offset IDs and exact defaults', () => {
  const cases = [
    {
      ev: { type: 'pointerdown', clientX: 50, clientY: 70, button: 0, buttons: 1, pointerId: 7, pointerType: 'pen', timeStamp: 12 },
      expected: {
        type: 'pointerdown', x: 40, y: 50, button: 0, buttons: 1,
        ctrlKey: false, shiftKey: false, altKey: false, metaKey: false,
        pointerType: 'pen', pointerId: 7, timeStamp: 12,
      },
      expandedCount: 1,
    },
    {
      ev: { type: 'pointerup', clientX: 10, clientY: 20, pointerId: 3 },
      expected: {
        type: 'pointerup', x: 0, y: 0, button: 0, buttons: 0,
        ctrlKey: false, shiftKey: false, altKey: false, metaKey: false,
        pointerType: 'mouse', pointerId: 3, timeStamp: 500,
      },
      expandedCount: 1,
    },
    {
      ev: { type: 'mousedown', clientX: 15, clientY: 25, button: 2 },
      expected: {
        type: 'mousedown', x: 5, y: 5, button: 2, buttons: 2,
        ctrlKey: false, shiftKey: false, altKey: false, metaKey: false,
        pointerType: 'mouse', timeStamp: 500,
      },
      expandedCount: 1,
    },
    {
      ev: { type: 'wheel', clientX: 110, clientY: 120, deltaX: -2, deltaY: 40, deltaMode: 1, timeStamp: 33 },
      expected: {
        type: 'wheel', x: 100, y: 100, button: 0, buttons: 0,
        deltaX: -2, deltaY: 40, deltaMode: 1,
        ctrlKey: false, shiftKey: false, altKey: false, metaKey: false,
        timeStamp: 33,
      },
      expandedCount: 1,
    },
    {
      ev: { type: 'keydown', key: 'KeyA', code: 'KeyA', ctrlKey: true, timeStamp: 5 },
      expected: {
        type: 'keydown', x: 0, y: 0, button: 0, buttons: 0, key: 'KeyA', code: 'KeyA',
        ctrlKey: true, shiftKey: false, altKey: false, metaKey: false,
        timeStamp: 5,
      },
      expandedCount: 1,
    },
    {
      ev: {
        type: 'touchstart',
        touches: [{ clientX: 30, clientY: 40, identifier: 2 }],
        changedTouches: [{ clientX: 30, clientY: 40, identifier: 2 }],
        timeStamp: 9,
      },
      expected: {
        type: 'touchstart', x: 20, y: 20, button: 0, buttons: 1,
        ctrlKey: false, shiftKey: false, altKey: false, metaKey: false,
        pointerType: 'touch', pointerId: 1002,
        touches: [{ clientX: 30, clientY: 40, x: 20, y: 20, identifier: 2 }],
        changedTouches: [{ clientX: 30, clientY: 40, x: 20, y: 20, identifier: 2 }],
        timeStamp: 9,
      },
      expandedCount: 1,
    },
  ];
  for (const { ev, expected, expandedCount } of cases) {
    const out = normalizePointerLike(ev, { canvasRect: RECT, now: 500 });
    assert.deepEqual(out, expected, `${ev.type} normalized shape`);
    const expanded = expandTouchChangedTouches(ev, { canvasRect: RECT, now: 500 });
    assert.equal(expanded.length, expandedCount, `${ev.type} expansion count`);
    assert.deepEqual(expanded, ev.type.startsWith('touch') ? [expected] : [expected], `${ev.type} expansion items`);
  }
});

test('multi-touch expansion emits one event per changed touch with distinct offset IDs; boundary inputs return null or []', () => {
  const touchEv = {
    type: 'touchend',
    touches: [{ clientX: 50, clientY: 60, identifier: 1 }],
    changedTouches: [
      { clientX: 50, clientY: 60, identifier: 1 },
      { clientX: 80, clientY: 90, identifier: 5 },
    ],
    timeStamp: 77,
  };
  const expanded = expandTouchChangedTouches(touchEv, { canvasRect: RECT });
  assert.equal(expanded.length, 2);
  assert.deepEqual(expanded.map((e) => e.pointerId), [1001, 1005]);
  assert.deepEqual([expanded[0].x, expanded[0].y], [40, 40]);
  assert.deepEqual([expanded[1].x, expanded[1].y], [70, 70]);
  assert.deepEqual(expanded[0].changedTouches, [{ clientX: 50, clientY: 60, x: 40, y: 40, identifier: 1 }]);
  assert.deepEqual(expanded[1].changedTouches, [{ clientX: 80, clientY: 90, x: 70, y: 70, identifier: 5 }]);
  assert.equal(expanded[0].buttons, 0, 'touchend default buttons is 0');

  assert.equal(normalizePointerLike({ type: 'dblclick', clientX: 1, clientY: 2 }), null);
  assert.equal(normalizePointerLike(null), null);
  assert.deepEqual(expandTouchChangedTouches({ type: 'dblclick' }), []);
  assert.deepEqual(expandTouchChangedTouches(null), []);
  const negIdent = normalizePointerLike({ type: 'touchstart', changedTouches: [{ clientX: 12, clientY: 22, identifier: -4 }], timeStamp: 1 }, { canvasRect: RECT });
  assert.equal('pointerId' in negIdent, false, 'negative touch identifier must not produce a colliding pointerId');
  assert.deepEqual(negIdent.changedTouches, [{ clientX: 12, clientY: 22, x: 2, y: 2 }]);
});

test('mutation negative: multi-touch expansion propagates bad touch field instead of dropping the pointer or returning partial defaults', () => {
  const boom = new Error('second touch clientX exploded');
  const badSecond = { identifier: 5, clientY: 90 };
  Object.defineProperty(badSecond, 'clientX', { get() { throw boom; } });
  const err = captureThrow(() => expandTouchChangedTouches({
    type: 'touchmove',
    changedTouches: [{ clientX: 50, clientY: 60, identifier: 1 }, badSecond],
    timeStamp: 21,
  }, { canvasRect: RECT }));
  assert.ok(err instanceof TypeError);
  assert.equal(err.code, 'INPUT_TRANSFORM_FIELD_READ_FAILED');
  assert.equal(err.cause, boom);
});

test('mutation negative: throwing type and clientX getters throw typed errors with cause and never return null or default coords', () => {
  const typeBoom = new Error('type getter exploded');
  const typeEv = {
    get type() { throw typeBoom; },
  };
  const errType = captureThrow(() => normalizePointerLike(typeEv, { canvasRect: RECT }));
  assert.ok(errType instanceof TypeError);
  assert.equal(errType.code, 'INPUT_TRANSFORM_FIELD_READ_FAILED');
  assert.equal(errType.cause, typeBoom);
  assert.throws(() => normalizePointerLike(typeEv, { canvasRect: RECT }), (err) => (
    err instanceof TypeError && err.code === errType.code && err.cause === typeBoom
  ));

  const cxBoom = new Error('clientX getter exploded');
  const coordEv = {
    type: 'pointerdown',
    get clientX() { throw cxBoom; },
    clientY: 30,
    timeStamp: 7,
  };
  const errCoord = captureThrow(() => normalizePointerLike(coordEv, { canvasRect: RECT }));
  assert.ok(errCoord instanceof TypeError);
  assert.equal(errCoord.code, 'INPUT_TRANSFORM_FIELD_READ_FAILED');
  assert.equal(errCoord.cause, cxBoom);
  assert.equal(errCoord.message.includes('clientX'), true);
});

test('mutation negative: throwing now() and canvasRect getters throw typed errors with cause and never fall back to 0 timestamp or zero origin', () => {
  const nowBoom = new Error('now clock exploded');
  const errNow = captureThrow(() => normalizePointerLike(
    { type: 'pointerdown', clientX: 20, clientY: 30 },
    { canvasRect: RECT, now: () => { throw nowBoom; } },
  ));
  assert.ok(errNow instanceof TypeError);
  assert.equal(errNow.code, 'INPUT_TRANSFORM_NOW_FAILED');
  assert.equal(errNow.cause, nowBoom);

  const rectBoom = new Error('canvasRect getter exploded');
  const opts = { now: 99 };
  Object.defineProperty(opts, 'canvasRect', {
    get() { throw rectBoom; },
  });
  const errRect = captureThrow(() => normalizePointerLike(
    { type: 'pointerdown', clientX: 20, clientY: 30, timeStamp: 4 },
    opts,
  ));
  assert.ok(errRect instanceof TypeError);
  assert.equal(errRect.code, 'INPUT_TRANSFORM_FIELD_READ_FAILED');
  assert.equal(errRect.cause, rectBoom);
});

test('mutation negative: expandTouchChangedTouches propagates hostile length/touch getter errors and never falls back to rawEv single-event path', () => {
  const lenBoom = new Error('changedTouches.length exploded');
  const throwingList = {};
  Object.defineProperty(throwingList, 'length', { get() { throw lenBoom; } });
  const rawEv = {
    type: 'touchend',
    clientX: 40,
    clientY: 50,
    changedTouches: throwingList,
    timeStamp: 11,
  };
  const errLen = captureThrow(() => expandTouchChangedTouches(rawEv, { canvasRect: RECT }));
  assert.ok(errLen instanceof TypeError);
  assert.equal(errLen.code, 'INPUT_TRANSFORM_FIELD_READ_FAILED');
  assert.equal(errLen.cause, lenBoom);

  const touchBoom = new Error('touch.clientY exploded');
  const badTouch = { identifier: 3, clientX: 40 };
  Object.defineProperty(badTouch, 'clientY', { get() { throw touchBoom; } });
  const errTouch = captureThrow(() => expandTouchChangedTouches(
    { type: 'touchstart', changedTouches: [badTouch], timeStamp: 12 },
    { canvasRect: RECT },
  ));
  assert.ok(errTouch instanceof TypeError);
  assert.equal(errTouch.code, 'INPUT_TRANSFORM_FIELD_READ_FAILED');
  assert.equal(errTouch.cause, touchBoom);
});
