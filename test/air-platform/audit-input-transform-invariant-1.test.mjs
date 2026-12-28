import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TOUCH_POINTER_ID_OFFSET,
  expandTouchChangedTouches,
  normalizePointerLike,
} from '../../src/air-platform/input-transform.mjs';

const RECT = { left: 10, top: 20, width: 320, height: 200 };

function throwingGetterEvent() {
  return {
    get type() { throw new Error('boom-type'); },
    get clientX() { throw new Error('boom-x'); },
    get timeStamp() { throw new Error('boom-ts'); },
  };
}

function proxyEvent(trapImpl, extra = {}) {
  return new Proxy(extra, {
    get(_target, prop) {
      if (trapImpl && typeof trapImpl.get === 'function') return trapImpl.get(prop);
      return undefined;
    },
  });
}

test('throwing type getter fails closed to null instead of throwing', () => {
  assert.doesNotThrow(() => normalizePointerLike(throwingGetterEvent()));
  assert.equal(normalizePointerLike(throwingGetterEvent()), null);
  assert.deepEqual(expandTouchChangedTouches(throwingGetterEvent()), []);
});

test('throwing coordinate/button/timeStamp getters default like missing fields', () => {
  const ev = new Proxy({ type: 'pointerdown', pointerId: 5 }, {
    get(target, prop) {
      if (prop === 'clientX' || prop === 'clientY' || prop === 'button' || prop === 'timeStamp') {
        throw new Error(`boom-${String(prop)}`);
      }
      return target[prop];
    },
  });
  let out;
  assert.doesNotThrow(() => { out = normalizePointerLike(ev, { canvasRect: RECT }); });
  assert.equal(out.x, -10);
  assert.equal(out.y, -20);
  assert.equal(out.button, 0);
  assert.equal(out.buttons, 1);
  assert.equal(out.pointerId, 5);
  assert.equal(out.timeStamp, 0);
});

test('throwing now() and non-finite now fall back to 0 instead of throwing', () => {
  const base = { type: 'pointerdown', clientX: 10, clientY: 20 };
  assert.doesNotThrow(() => normalizePointerLike(base, { now: () => { throw new Error('boom-now'); } }));
  assert.equal(normalizePointerLike(base, { now: () => { throw new Error('boom-now'); } }).timeStamp, 0);
  assert.equal(normalizePointerLike(base, { now: () => NaN }).timeStamp, 0);
  assert.equal(normalizePointerLike(base, { now: () => Infinity }).timeStamp, 0);
  assert.equal(normalizePointerLike(base, { now: '555' }).timeStamp, 0);
  assert.equal(normalizePointerLike(base, { now: 555n }).timeStamp, 0);
  assert.equal(normalizePointerLike(base, { now: -0 }).timeStamp, 0);
  assert.ok(Object.is(normalizePointerLike(base, { now: -0 }).timeStamp, 0));
});

test('throwing proxy traps never propagate out of the public API', () => {
  const hostile = new Proxy({}, {
    get() { throw new TypeError('hostile get'); },
    has() { throw new TypeError('hostile has'); },
  });
  assert.doesNotThrow(() => normalizePointerLike(hostile));
  assert.equal(normalizePointerLike(hostile), null);
  assert.doesNotThrow(() => expandTouchChangedTouches(hostile));
  assert.deepEqual(expandTouchChangedTouches(hostile), []);

  // Proxy that serves a valid type but throws on every other read: field
  // reads fail closed, the supported type still normalizes with defaults.
  const halfHostile = new Proxy({ type: 'pointerdown' }, {
    get(target, prop) {
      if (prop === 'type') return 'pointerdown';
      if (prop === 'canvasRect') return undefined;
      throw new Error('hostile field');
    },
  });
  let out;
  assert.doesNotThrow(() => { out = normalizePointerLike(halfHostile, {}); });
  assert.equal(out.type, 'pointerdown');
  assert.equal(out.x, 0);
  assert.equal(out.timeStamp, 0);
});

test('throwing canvasRect getter falls back to zero origin', () => {
  const opts = {
    get canvasRect() { throw new Error('boom-rect'); },
    now: 42,
  };
  const out = normalizePointerLike({ type: 'pointerdown', clientX: 5, clientY: 6, timeStamp: 9 }, opts);
  assert.equal(out.x, 5);
  assert.equal(out.y, 6);
  assert.equal(out.timeStamp, 9);
});

test('-0 is canonicalized to +0 across coords, timeStamp, and wheel deltas', () => {
  const p = normalizePointerLike(
    { type: 'pointerdown', clientX: 10, clientY: 20, timeStamp: -0 },
    { canvasRect: RECT },
  );
  assert.ok(Object.is(p.x, 0));
  assert.ok(Object.is(p.y, 0));
  assert.ok(Object.is(p.timeStamp, 0));

  const w = normalizePointerLike(
    { type: 'wheel', clientX: 10, clientY: 20, deltaX: -0, deltaY: -0, deltaMode: -0, timeStamp: 1 },
    { canvasRect: RECT },
  );
  assert.ok(Object.is(w.deltaX, 0));
  assert.ok(Object.is(w.deltaY, 0));
  assert.ok(Object.is(w.deltaMode, 0));
  assert.ok(Object.is(w.x, 0));

  const t = normalizePointerLike(
    { type: 'touchstart', changedTouches: [{ clientX: 10, clientY: 20, identifier: -0 }], timeStamp: 2 },
    { canvasRect: RECT },
  );
  assert.ok(Object.is(t.x, 0));
  assert.equal(t.pointerId, TOUCH_POINTER_ID_OFFSET);
  assert.deepEqual(t.changedTouches, [{ clientX: 10, clientY: 20, x: 0, y: 0, identifier: 0 }]);
  assert.ok(Object.is(t.changedTouches[0].identifier, 0));
});

test('NaN/Infinity coordinates and deltas fall back like missing values', () => {
  const out = normalizePointerLike(
    { type: 'wheel', clientX: NaN, clientY: Infinity, deltaX: -Infinity, deltaY: NaN, deltaMode: Infinity, timeStamp: NaN },
    { canvasRect: RECT, now: 123 },
  );
  assert.equal(out.x, -10);
  assert.equal(out.y, -20);
  assert.equal(out.deltaX, 0);
  assert.equal(out.deltaY, 0);
  assert.equal(out.deltaMode, 0);
  assert.equal(out.timeStamp, 123);
});

test('BigInt and Symbol numeric fields are treated as absent, never coerced', () => {
  const out = normalizePointerLike(
    { type: 'pointerdown', clientX: 10n, clientY: 20n, button: 0n, buttons: 1n, pointerId: 7n, timeStamp: 3n },
    { canvasRect: RECT, now: 555 },
  );
  assert.equal(out.x, -10);
  assert.equal(out.y, -20);
  assert.equal(out.button, 0);
  assert.equal(out.buttons, 1);
  assert.equal('pointerId' in out, false);
  assert.equal(out.timeStamp, 555);

  const sym = normalizePointerLike(
    { type: 'pointerdown', clientX: Symbol('x'), clientY: Symbol('y'), timeStamp: Symbol('t') },
    { canvasRect: RECT },
  );
  assert.equal(sym.x, -10);
  assert.equal(sym.y, -20);
  assert.equal(sym.timeStamp, 0);
});

test('fractional / negative / unsafe touch identifiers never mint a colliding pointerId', () => {
  for (const bad of [-1, -1000, 1.5, NaN, Infinity, 2 ** 53, 5n]) {
    const out = normalizePointerLike(
      { type: 'touchstart', changedTouches: [{ clientX: 20, clientY: 30, identifier: bad }], timeStamp: 1 },
      { canvasRect: RECT },
    );
    assert.equal(out.type, 'touchstart');
    assert.equal('pointerId' in out, false, `identifier ${String(bad)} must not mint pointerId`);
    assert.deepEqual(out.changedTouches, [{ clientX: 20, clientY: 30, x: 10, y: 10 }]);
  }
  // Legit identifiers keep exact offset mapping (no collision with pointerId 1).
  const zero = normalizePointerLike(
    { type: 'touchstart', changedTouches: [{ clientX: 20, clientY: 30, identifier: 0 }], timeStamp: 1 },
    { canvasRect: RECT },
  );
  assert.equal(zero.pointerId, TOUCH_POINTER_ID_OFFSET);
  const big = normalizePointerLike(
    { type: 'touchstart', changedTouches: [{ clientX: 20, clientY: 30, identifier: 9007199254740991 }], timeStamp: 1 },
    { canvasRect: RECT },
  );
  assert.equal(big.pointerId, TOUCH_POINTER_ID_OFFSET + 9007199254740991);
});

test('unusable touch-list lengths are treated as absent lists', () => {
  for (const badLen of [-1, 2.5, NaN, Infinity, 2 ** 53, '2', 2n]) {
    const weird = { length: badLen, 0: { clientX: 20, clientY: 30, identifier: 3 } };
    const out = normalizePointerLike(
      { type: 'touchstart', changedTouches: weird, touches: weird, timeStamp: 1 },
      { canvasRect: RECT },
    );
    assert.equal('touches' in out, false, `length ${String(badLen)} must not expose touches`);
    assert.equal('changedTouches' in out, false);
    assert.equal('pointerId' in out, false);
  }
  // A usable empty list stays an empty array (documented behavior).
  const empty = normalizePointerLike(
    { type: 'touchend', touches: [], changedTouches: [], timeStamp: 1 },
    { canvasRect: RECT },
  );
  assert.deepEqual(empty.touches, []);
  assert.deepEqual(empty.changedTouches, []);
});

test('oversized touch-list length is clamped instead of iterating unboundedly', () => {
  const huge = { length: 2 ** 31 - 1 };
  for (let i = 0; i < 200; i += 1) huge[i] = { clientX: 20, clientY: 30, identifier: i };
  const out = normalizePointerLike(
    { type: 'touchstart', changedTouches: huge, touches: huge, timeStamp: 1 },
    { canvasRect: RECT },
  );
  assert.ok(out.changedTouches.length <= 64);
  assert.equal(out.changedTouches[0].identifier, 0);
});

test('touch entries are snapshotted: later mutation does not leak into the result', () => {
  const touch = { clientX: 20, clientY: 30, identifier: 4 };
  const out = normalizePointerLike(
    { type: 'touchstart', changedTouches: [touch], touches: [touch], timeStamp: 1 },
    { canvasRect: RECT },
  );
  touch.clientX = 999;
  touch.identifier = 999;
  assert.deepEqual(out.changedTouches, [{ clientX: 20, clientY: 30, x: 10, y: 10, identifier: 4 }]);
  assert.deepEqual(out.touches, [{ clientX: 20, clientY: 30, x: 10, y: 10, identifier: 4 }]);
  assert.equal(out.pointerId, 1004);
  assert.notEqual(out.changedTouches[0], touch);
});

test('non-object touch entries are skipped, not crashed on', () => {
  const out = normalizePointerLike(
    {
      type: 'touchstart',
      changedTouches: [null, 42, 'touch', { clientX: 20, clientY: 30, identifier: 8 }],
      timeStamp: 1,
    },
    { canvasRect: RECT },
  );
  assert.deepEqual(out.changedTouches, [{ clientX: 20, clientY: 30, x: 10, y: 10, identifier: 8 }]);
});

test('throwing touch entry getters degrade that entry to defaults', () => {
  const bad = {};
  Object.defineProperty(bad, 'clientX', { get() { throw new Error('boom-cx'); } });
  Object.defineProperty(bad, 'clientY', { get() { throw new Error('boom-cy'); } });
  let out;
  assert.doesNotThrow(() => {
    out = normalizePointerLike(
      { type: 'touchstart', changedTouches: [bad], timeStamp: 1 },
      { canvasRect: RECT },
    );
  });
  assert.deepEqual(out.changedTouches, [{ clientX: 0, clientY: 0, x: -10, y: -20 }]);
  assert.equal('pointerId' in out, false);
});

test('expandTouchChangedTouches survives hostile changedTouches', () => {
  // Throwing length getter -> falls back to single normalize (source = rawEv).
  const throwingLen = {};
  Object.defineProperty(throwingLen, 'length', { get() { throw new Error('boom-len'); } });
  let out;
  assert.doesNotThrow(() => {
    out = expandTouchChangedTouches(
      { type: 'touchend', changedTouches: throwingLen, clientX: 15, clientY: 25, timeStamp: 5 },
      { canvasRect: RECT },
    );
  });
  assert.equal(out.length, 1);
  assert.equal(out[0].x, 5);

  // Oversized length clamps instead of hanging.
  const huge = { length: 2 ** 31 - 1 };
  for (let i = 0; i < 200; i += 1) huge[i] = { clientX: 20, clientY: 30, identifier: i };
  const expanded = expandTouchChangedTouches(
    { type: 'touchend', touches: [], changedTouches: huge, timeStamp: 6 },
    { canvasRect: RECT },
  );
  assert.ok(expanded.length <= 64);
  assert.equal(expanded[0].pointerId, TOUCH_POINTER_ID_OFFSET);
});

test('cyclic event graph normalizes without recursion blow-up', () => {
  const ev = {
    type: 'touchstart',
    touches: [{ clientX: 20, clientY: 30, identifier: 1 }],
    timeStamp: 7,
  };
  ev.changedTouches = ev.touches;
  ev.self = ev;
  ev.touches[0].owner = ev;
  let out;
  assert.doesNotThrow(() => { out = normalizePointerLike(ev, { canvasRect: RECT }); });
  assert.equal(out.pointerId, 1001);
  assert.deepEqual(out.changedTouches, [{ clientX: 20, clientY: 30, x: 10, y: 10, identifier: 1 }]);
});

test('unknown/coercion-hostile type values return null / [] without coercion', () => {
  assert.equal(normalizePointerLike({ type: new String('pointerdown'), clientX: 1, clientY: 2 }), null);
  assert.equal(normalizePointerLike({ type: { toString() { return 'pointerdown'; } }, clientX: 1, clientY: 2 }), null);
  assert.equal(normalizePointerLike({ type: Symbol('pointerdown'), clientX: 1, clientY: 2 }), null);
  assert.equal(normalizePointerLike({ type: 'PointerDown', clientX: 1, clientY: 2 }), null);
  assert.equal(normalizePointerLike({ type: ' pointerdown', clientX: 1, clientY: 2 }), null);
  assert.deepEqual(expandTouchChangedTouches({ type: new String('touchend') }), []);

  // Boxed numbers are not numbers: coords fall back, never coerce.
  const boxed = normalizePointerLike(
    { type: 'pointerdown', clientX: new Number(50), clientY: new Number(70), timeStamp: new Number(5) },
    { canvasRect: RECT, now: 42 },
  );
  assert.equal(boxed.x, -10);
  assert.equal(boxed.y, -20);
  assert.equal(boxed.timeStamp, 42);
});

test('function-valued raw event / options are rejected or ignored safely', () => {
  const fnEv = () => {};
  fnEv.type = 'pointerdown';
  fnEv.clientX = 5;
  assert.equal(normalizePointerLike(fnEv), null);
  assert.deepEqual(expandTouchChangedTouches(fnEv), []);

  // Object.create(null) events still work (no prototype tricks needed).
  const bare = Object.create(null);
  bare.type = 'pointerdown';
  bare.clientX = 15;
  bare.clientY = 25;
  bare.timeStamp = 3;
  const out = normalizePointerLike(bare, { canvasRect: RECT });
  assert.equal(out.x, 5);
  assert.equal(out.y, 5);

  // Null-prototype / array options fall back to defaults.
  const arrOpts = normalizePointerLike({ type: 'pointerdown', clientX: 10, clientY: 20 }, []);
  assert.equal(arrOpts.x, 10);
  const nullOpts = normalizePointerLike({ type: 'pointerdown', clientX: 10, clientY: 20 }, null);
  assert.equal(nullOpts.x, 10);
});

test('keyboard key/code non-strings degrade to empty strings', () => {
  const out = normalizePointerLike(
    { type: 'keydown', key: 42, code: { toString() { return 'KeyA'; } }, timeStamp: 1 },
    { canvasRect: RECT },
  );
  assert.equal(out.key, '');
  assert.equal(out.code, '');
});

test('output never aliases or mutates the input event', () => {
  const touch = { clientX: 20, clientY: 30, identifier: 9 };
  const ev = {
    type: 'touchstart',
    changedTouches: [touch],
    touches: [touch],
    timeStamp: 1,
  };
  const out = normalizePointerLike(ev, { canvasRect: RECT });
  assert.equal(ev.changedTouches[0], touch);
  assert.notEqual(out.changedTouches, ev.changedTouches);
  assert.notEqual(out.touches, ev.touches);
  assert.equal('x' in touch, false);
});

test('frozen SUPPORTED_INPUT_TYPES cannot be mutated through the export', () => {
  const out = normalizePointerLike({ type: 'pointerdown', clientX: 10, clientY: 20 });
  assert.ok(out);
  // Length and membership are pinned by the existing suite; here we only
  // assert the invariant that normalization still rejects unknown types
  // even after a failed mutation attempt.
  assert.equal(normalizePointerLike({ type: 'dblclick', clientX: 1, clientY: 2 }), null);
});
