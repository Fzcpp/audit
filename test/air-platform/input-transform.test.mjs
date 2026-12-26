import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SUPPORTED_INPUT_TYPES,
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

test('touch events read changedTouches/touches and carry identifier as pointerId', () => {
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
  assert.equal(start.pointerId, 11);

  const move = normalizePointerLike(
    { type: 'touchmove', touches: [{ clientX: 20, clientY: 30, identifier: 4 }], timeStamp: 9 },
    { canvasRect: RECT },
  );
  assert.equal(move.x, 10);
  assert.equal(move.y, 10);
  assert.equal(move.buttons, 1);
  assert.equal(move.pointerId, 4);

  const end = normalizePointerLike(
    { type: 'touchend', changedTouches: [{ clientX: 20, clientY: 30, identifier: 4 }], timeStamp: 10 },
    { canvasRect: RECT },
  );
  assert.equal(end.type, 'touchend');
  assert.equal(end.buttons, 0);
  assert.equal(end.pointerId, 4);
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
    deltaY: -53.5,
    ctrlKey: false,
    shiftKey: true,
    altKey: false,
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

test('SUPPORTED_INPUT_TYPES is frozen and every listed type normalizes', () => {
  assert.equal(Object.isFrozen(SUPPORTED_INPUT_TYPES), true);
  assert.equal(SUPPORTED_INPUT_TYPES.length, 13);
  for (const type of SUPPORTED_INPUT_TYPES) {
    const out = normalizePointerLike({ type, clientX: 12, clientY: 34, timeStamp: 1 }, { canvasRect: RECT });
    assert.ok(out, `type ${type} should normalize`);
    assert.equal(out.type, type);
  }
});
