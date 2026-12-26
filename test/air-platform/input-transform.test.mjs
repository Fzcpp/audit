import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SUPPORTED_INPUT_TYPES,
  TOUCH_POINTER_ID_OFFSET,
  expandTouchChangedTouches,
  normalizePointerLike,
} from '../../src/air-platform/input-transform.mjs';

const RECT = { left: 10, top: 20, width: 320, height: 200 };

test('pointerdown: coordinates are CSS px (client minus rect) and never multiplied by DPR', () => {
  const out = normalizePointerLike(
    {
      type: 'pointerdown',
      clientX: 50,
      clientY: 70,
      button: 0,
      buttons: 1,
      pointerId: 7,
      ctrlKey: true,
      shiftKey: false,
      altKey: true,
      timeStamp: 123.5,
    },
    { canvasRect: RECT, now: 999 },
  );
  assert.deepEqual(out, {
    type: 'pointerdown',
    x: 40,
    y: 50,
    button: 0,
    buttons: 1,
    ctrlKey: true,
    shiftKey: false,
    altKey: true,
    metaKey: false,
    pointerType: 'mouse',
    pointerId: 7,
    timeStamp: 123.5,
  });
  // 40/50 are CSS px; a DPR multiplication (e.g. *2) would have produced 80/100.
  assert.equal(out.x, 40);
  assert.equal(out.y, 50);
});

test('pointermove/up/cancel keep type, button, buttons and pointerId', () => {
  for (const [type, button, buttons, pid] of [
    ['pointermove', -1, 1, 3],
    ['pointerup', 0, 0, 3],
    ['pointercancel', 0, 0, 9],
  ]) {
    const out = normalizePointerLike(
      { type, clientX: 11, clientY: 22, button, buttons, pointerId: pid, timeStamp: 5 },
      { canvasRect: RECT },
    );
    assert.equal(out.type, type);
    assert.equal(out.x, 1);
    assert.equal(out.y, 2);
    assert.equal(out.button, button);
    assert.equal(out.buttons, buttons);
    assert.equal(out.pointerId, pid);
    assert.equal(out.timeStamp, 5);
    assert.equal('key' in out, false);
    assert.equal('deltaY' in out, false);
  }
});

test('pointer events omit pointerId when raw event has none', () => {
  const out = normalizePointerLike({ type: 'pointermove', clientX: 10, clientY: 20, timeStamp: 1 }, { canvasRect: RECT });
  assert.equal(out.x, 0);
  assert.equal(out.y, 0);
  assert.equal('pointerId' in out, false);
});

test('mouse events: mousedown/mousemove/mouseup mapped with derived buttons defaults', () => {
  const down = normalizePointerLike({ type: 'mousedown', clientX: 15, clientY: 25, button: 0, timeStamp: 2 }, { canvasRect: RECT });
  assert.equal(down.type, 'mousedown');
  assert.equal(down.x, 5);
  assert.equal(down.y, 5);
  assert.equal(down.button, 0);
  assert.equal(down.buttons, 1);

  const right = normalizePointerLike({ type: 'mousedown', clientX: 15, clientY: 25, button: 2, timeStamp: 2 }, { canvasRect: RECT });
  assert.equal(right.buttons, 2);

  const move = normalizePointerLike({ type: 'mousemove', clientX: 30, clientY: 40, timeStamp: 3 }, { canvasRect: RECT });
  assert.equal(move.type, 'mousemove');
  assert.equal(move.x, 20);
  assert.equal(move.y, 20);
  assert.equal(move.button, 0);
  assert.equal(move.buttons, 0);

  const up = normalizePointerLike({ type: 'mouseup', clientX: 30, clientY: 40, button: 0, buttons: 0, timeStamp: 4 }, { canvasRect: RECT });
  assert.equal(up.type, 'mouseup');
  assert.equal(up.buttons, 0);
});

test('mouse events preserve explicit buttons bitmask (multi-button)', () => {
  const out = normalizePointerLike(
    { type: 'mousemove', clientX: 10, clientY: 20, button: 0, buttons: 3, ctrlKey: 1, timeStamp: 1 },
    { canvasRect: RECT },
  );
  assert.equal(out.buttons, 3);
  assert.equal(out.ctrlKey, true);
  assert.equal(out.shiftKey, false);
});

test('touch events read changedTouches/touches and offset the identifier into pointerId', () => {
  const start = normalizePointerLike(
    {
      type: 'touchstart',
      changedTouches: [{ clientX: 40, clientY: 60, identifier: 11 }],
      touches: [{ clientX: 99, clientY: 99, identifier: 99 }],
      timeStamp: 8,
    },
    { canvasRect: RECT },
  );
  assert.equal(start.type, 'touchstart');
  assert.equal(start.x, 30);
  assert.equal(start.y, 40);
  assert.equal(start.button, 0);
  assert.equal(start.buttons, 1);
  assert.equal(start.pointerId, TOUCH_POINTER_ID_OFFSET + 11);
  assert.equal(start.pointerId, 1011);

  const move = normalizePointerLike(
    { type: 'touchmove', touches: [{ clientX: 20, clientY: 30, identifier: 4 }], timeStamp: 9 },
    { canvasRect: RECT },
  );
  assert.equal(move.x, 10);
  assert.equal(move.y, 10);
  assert.equal(move.buttons, 1);
  assert.equal(move.pointerId, 1004);

  const end = normalizePointerLike(
    { type: 'touchend', changedTouches: [{ clientX: 20, clientY: 30, identifier: 4 }], timeStamp: 10 },
    { canvasRect: RECT },
  );
  assert.equal(end.type, 'touchend');
  assert.equal(end.buttons, 0);
  assert.equal(end.pointerId, 1004);
});

test('wheel preserves deltaY and converts coordinates', () => {
  const out = normalizePointerLike(
    { type: 'wheel', clientX: 110, clientY: 120, deltaY: -53.5, ctrlKey: false, shiftKey: true, altKey: false, timeStamp: 77 },
    { canvasRect: RECT },
  );
  assert.deepEqual(out, {
    type: 'wheel',
    x: 100,
    y: 100,
    button: 0,
    buttons: 0,
    deltaX: 0,
    deltaY: -53.5,
    deltaMode: 0,
    ctrlKey: false,
    shiftKey: true,
    altKey: false,
    metaKey: false,
    timeStamp: 77,
  });
});

test('wheel defaults deltaY to 0 when missing', () => {
  const out = normalizePointerLike({ type: 'wheel', clientX: 0, clientY: 0, timeStamp: 1 }, { canvasRect: RECT });
  assert.equal(out.deltaY, 0);
  assert.equal(out.x, -10);
  assert.equal(out.y, -20);
});

test('keyboard events carry key/code/modifiers and zero coordinates', () => {
  const down = normalizePointerLike(
    { type: 'keydown', key: 'ArrowLeft', code: 'ArrowLeft', ctrlKey: false, shiftKey: true, altKey: false, timeStamp: 42 },
    { canvasRect: RECT },
  );
  assert.equal(down.type, 'keydown');
  assert.equal(down.key, 'ArrowLeft');
  assert.equal(down.code, 'ArrowLeft');
  assert.equal(down.x, 0);
  assert.equal(down.y, 0);
  assert.equal(down.button, 0);
  assert.equal(down.buttons, 0);
  assert.equal(down.shiftKey, true);
  assert.equal(down.timeStamp, 42);

  const up = normalizePointerLike({ type: 'keyup', key: 'Enter', code: 'Enter', timeStamp: 43 }, { canvasRect: RECT });
  assert.equal(up.type, 'keyup');
  assert.equal(up.key, 'Enter');
  assert.equal(up.code, 'Enter');
});

test('keyboard events default key/code to empty strings when absent', () => {
  const out = normalizePointerLike({ type: 'keydown', timeStamp: 1 }, { canvasRect: RECT });
  assert.equal(out.key, '');
  assert.equal(out.code, '');
});

test('unknown event types and invalid raw events return null', () => {
  assert.equal(normalizePointerLike({ type: 'dblclick', clientX: 1, clientY: 2 }, { canvasRect: RECT }), null);
  assert.equal(normalizePointerLike({ type: 'click', clientX: 1, clientY: 2 }, { canvasRect: RECT }), null);
  assert.equal(normalizePointerLike({ type: 'pointerrawupdate', clientX: 1, clientY: 2 }, { canvasRect: RECT }), null);
  assert.equal(normalizePointerLike({ type: 42 }, { canvasRect: RECT }), null);
  assert.equal(normalizePointerLike(null, { canvasRect: RECT }), null);
  assert.equal(normalizePointerLike(undefined), null);
  assert.equal(normalizePointerLike('pointerdown'), null);
});

test('timestamp prefers event timeStamp, falls back to injected now (number or function)', () => {
  const withTs = normalizePointerLike({ type: 'pointerdown', clientX: 0, clientY: 0, timeStamp: 0 }, { canvasRect: RECT, now: 555 });
  assert.equal(withTs.timeStamp, 0);
  const withTs2 = normalizePointerLike({ type: 'pointerdown', clientX: 0, clientY: 0, timeStamp: 31.5 }, { canvasRect: RECT, now: 555 });
  assert.equal(withTs2.timeStamp, 31.5);
  const noTs = normalizePointerLike({ type: 'pointerdown', clientX: 0, clientY: 0 }, { canvasRect: RECT, now: 555 });
  assert.equal(noTs.timeStamp, 555);
  const fnNow = normalizePointerLike({ type: 'pointerdown', clientX: 0, clientY: 0 }, { canvasRect: RECT, now: () => 777 });
  assert.equal(fnNow.timeStamp, 777);
  const none = normalizePointerLike({ type: 'pointerdown', clientX: 0, clientY: 0 });
  assert.equal(none.timeStamp, 0);
  assert.equal(none.x, 0);
  assert.equal(none.y, 0);
});

test('pointerType is forwarded verbatim for pointer events and defaults to mouse', () => {
  const touch = normalizePointerLike(
    { type: 'pointerdown', clientX: 20, clientY: 30, pointerType: 'touch', pointerId: 21, metaKey: true, timeStamp: 1 },
    { canvasRect: RECT },
  );
  assert.equal(touch.pointerType, 'touch');
  assert.equal(touch.pointerId, 21);
  assert.equal(touch.metaKey, true);

  const pen = normalizePointerLike(
    { type: 'pointermove', clientX: 20, clientY: 30, pointerType: 'pen', pointerId: 22, isPrimary: false, timeStamp: 2 },
    { canvasRect: RECT },
  );
  assert.equal(pen.pointerType, 'pen');
  assert.equal(pen.isPrimary, false);

  const mouse = normalizePointerLike(
    { type: 'pointerup', clientX: 20, clientY: 30, pointerType: 'mouse', pointerId: 23, timeStamp: 3 },
    { canvasRect: RECT },
  );
  assert.equal(mouse.pointerType, 'mouse');

  const missing = normalizePointerLike(
    { type: 'pointerdown', clientX: 20, clientY: 30, pointerId: 24, timeStamp: 4 },
    { canvasRect: RECT },
  );
  assert.equal(missing.pointerType, 'mouse');

  const mouseEv = normalizePointerLike(
    { type: 'mousedown', clientX: 20, clientY: 30, button: 0, timeStamp: 5 },
    { canvasRect: RECT },
  );
  assert.equal(mouseEv.pointerType, 'mouse');
});

test('touch events normalize to pointerType touch with offset pointerId and raw identifiers in touch lists', () => {
  const start = normalizePointerLike(
    {
      type: 'touchstart',
      touches: [{ clientX: 30, clientY: 45, identifier: 31 }],
      changedTouches: [{ clientX: 30, clientY: 45, identifier: 31 }],
      metaKey: true,
      timeStamp: 6,
    },
    { canvasRect: RECT },
  );
  assert.equal(start.pointerType, 'touch');
  assert.equal(start.pointerId, 1031);
  assert.equal(start.metaKey, true);
  assert.deepEqual(start.touches, [{ clientX: 30, clientY: 45, x: 20, y: 25, identifier: 31 }]);
  assert.deepEqual(start.changedTouches, [{ clientX: 30, clientY: 45, x: 20, y: 25, identifier: 31 }]);

  const cancel = normalizePointerLike(
    { type: 'touchcancel', changedTouches: [{ clientX: 15, clientY: 25, identifier: 32 }], timeStamp: 7 },
    { canvasRect: RECT },
  );
  assert.equal(cancel.type, 'touchcancel');
  assert.equal(cancel.pointerType, 'touch');
  assert.equal(cancel.pointerId, 1032);
  assert.equal(cancel.buttons, 0);
  assert.deepEqual(cancel.changedTouches, [{ clientX: 15, clientY: 25, x: 5, y: 5, identifier: 32 }]);
});

test('offset touch pointerIds never collide with mouse/pointer pointerIds; pointer pointerIds stay verbatim', () => {
  assert.equal(TOUCH_POINTER_ID_OFFSET, 1000);
  const mousePointer = normalizePointerLike(
    { type: 'pointerdown', clientX: 20, clientY: 30, pointerId: 1, pointerType: 'mouse', timeStamp: 1 },
    { canvasRect: RECT },
  );
  const touchPointer = normalizePointerLike(
    { type: 'pointerdown', clientX: 20, clientY: 30, pointerId: 2, pointerType: 'touch', timeStamp: 2 },
    { canvasRect: RECT },
  );
  const touchZero = normalizePointerLike(
    { type: 'touchstart', changedTouches: [{ clientX: 20, clientY: 30, identifier: 0 }], timeStamp: 3 },
    { canvasRect: RECT },
  );
  const touchOne = normalizePointerLike(
    { type: 'touchstart', changedTouches: [{ clientX: 20, clientY: 30, identifier: 1 }], timeStamp: 4 },
    { canvasRect: RECT },
  );
  assert.equal(mousePointer.pointerId, 1);
  assert.equal(touchPointer.pointerId, 2);
  assert.equal(touchZero.pointerId, 1000);
  assert.equal(touchOne.pointerId, 1001);
  assert.notEqual(touchOne.pointerId, mousePointer.pointerId);
  assert.notEqual(touchZero.pointerId, touchPointer.pointerId);
  assert.equal(new Set([mousePointer.pointerId, touchPointer.pointerId, touchZero.pointerId, touchOne.pointerId]).size, 4);

  const key = normalizePointerLike({ type: 'keydown', key: 'a', code: 'KeyA', timeStamp: 5 }, { canvasRect: RECT });
  const wheel = normalizePointerLike({ type: 'wheel', deltaY: 10, timeStamp: 6 }, { canvasRect: RECT });
  assert.equal('pointerId' in key, false);
  assert.equal('pointerId' in wheel, false);
});

test('expandTouchChangedTouches fans a multi-touch end/cancel out to one event per changed touch', () => {
  const end = expandTouchChangedTouches(
    {
      type: 'touchend',
      touches: [],
      changedTouches: [
        { clientX: 44, clientY: 64, identifier: 12 },
        { clientX: 24, clientY: 34, identifier: 11 },
      ],
      timeStamp: 50,
    },
    { canvasRect: RECT },
  );
  assert.equal(end.length, 2);
  assert.deepEqual(end.map((ev) => ev.type), ['touchend', 'touchend']);
  assert.deepEqual(end.map((ev) => ev.pointerId), [1012, 1011]);
  assert.deepEqual(end.map((ev) => ev.pointerType), ['touch', 'touch']);
  assert.deepEqual(end.map((ev) => [ev.x, ev.y]), [[34, 44], [14, 14]]);
  assert.deepEqual(end.map((ev) => ev.buttons), [0, 0]);
  assert.deepEqual(end.map((ev) => ev.timeStamp), [50, 50]);
  assert.deepEqual(end[0].changedTouches, [{ clientX: 44, clientY: 64, x: 34, y: 44, identifier: 12 }]);
  assert.deepEqual(end[1].changedTouches, [{ clientX: 24, clientY: 34, x: 14, y: 14, identifier: 11 }]);

  const cancel = expandTouchChangedTouches(
    {
      type: 'touchcancel',
      touches: [],
      changedTouches: [
        { clientX: 44, clientY: 64, identifier: 12 },
        { clientX: 24, clientY: 34, identifier: 11 },
      ],
      timeStamp: 51,
    },
    { canvasRect: RECT },
  );
  assert.equal(cancel.length, 2);
  assert.deepEqual(cancel.map((ev) => ev.type), ['touchcancel', 'touchcancel']);
  assert.deepEqual(cancel.map((ev) => ev.pointerId), [1012, 1011]);
  assert.deepEqual(cancel.map((ev) => ev.buttons), [0, 0]);

  const start = expandTouchChangedTouches(
    {
      type: 'touchstart',
      touches: [
        { clientX: 24, clientY: 34, identifier: 0 },
        { clientX: 44, clientY: 64, identifier: 1 },
      ],
      changedTouches: [
        { clientX: 24, clientY: 34, identifier: 0 },
        { clientX: 44, clientY: 64, identifier: 1 },
      ],
      metaKey: true,
      timeStamp: 52,
    },
    { canvasRect: RECT },
  );
  assert.equal(start.length, 2);
  assert.deepEqual(start.map((ev) => ev.pointerId), [1000, 1001]);
  assert.deepEqual(start.map((ev) => ev.buttons), [1, 1]);
  assert.deepEqual(start.map((ev) => [ev.x, ev.y]), [[14, 14], [34, 44]]);
  assert.equal(start[0].touches.length, 2);
  assert.equal(start[1].metaKey, true);
});

test('expandTouchChangedTouches falls back to a single event for non-touch/missing lists and rejects unknown input', () => {
  const pointer = expandTouchChangedTouches(
    { type: 'pointerdown', clientX: 20, clientY: 30, pointerId: 2, pointerType: 'touch', timeStamp: 60 },
    { canvasRect: RECT },
  );
  assert.equal(pointer.length, 1);
  assert.equal(pointer[0].type, 'pointerdown');
  assert.equal(pointer[0].pointerId, 2);
  assert.equal(pointer[0].pointerType, 'touch');

  const touchesOnly = expandTouchChangedTouches(
    { type: 'touchmove', touches: [{ clientX: 30, clientY: 40, identifier: 7 }], timeStamp: 61 },
    { canvasRect: RECT },
  );
  assert.equal(touchesOnly.length, 1);
  assert.equal(touchesOnly[0].pointerId, 1007);
  assert.equal(touchesOnly[0].x, 20);
  assert.equal(touchesOnly[0].y, 20);

  const bare = expandTouchChangedTouches({ type: 'touchstart', clientX: 15, clientY: 25, timeStamp: 62 }, { canvasRect: RECT });
  assert.equal(bare.length, 1);
  assert.equal(bare[0].x, 5);
  assert.equal(bare[0].y, 5);
  assert.equal('pointerId' in bare[0], false);

  assert.deepEqual(expandTouchChangedTouches({ type: 'click', clientX: 1, clientY: 2 }, { canvasRect: RECT }), []);
  assert.deepEqual(expandTouchChangedTouches({ type: 42 }, { canvasRect: RECT }), []);
  assert.deepEqual(expandTouchChangedTouches(null, { canvasRect: RECT }), []);
  assert.deepEqual(expandTouchChangedTouches(undefined), []);
});

test('wheel forwards deltaX deltaY deltaMode and metaKey', () => {
  const out = normalizePointerLike(
    { type: 'wheel', clientX: 20, clientY: 30, deltaX: 12.5, deltaY: -40, deltaMode: 1, metaKey: true, timeStamp: 8 },
    { canvasRect: RECT },
  );
  assert.equal(out.deltaX, 12.5);
  assert.equal(out.deltaY, -40);
  assert.equal(out.deltaMode, 1);
  assert.equal(out.metaKey, true);
  assert.equal('pointerType' in out, false);
});

test('SUPPORTED_INPUT_TYPES is frozen and every listed type normalizes', () => {
  assert.equal(Object.isFrozen(SUPPORTED_INPUT_TYPES), true);
  assert.equal(SUPPORTED_INPUT_TYPES.length, 14);
  for (const type of SUPPORTED_INPUT_TYPES) {
    const out = normalizePointerLike({ type, clientX: 12, clientY: 34, timeStamp: 1 }, { canvasRect: RECT });
    assert.ok(out, `type ${type} should normalize`);
    assert.equal(out.type, type);
  }
});
