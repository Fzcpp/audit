/**
 * Hotpath contract for src/air-webhost/events.mjs: the shared read-only field
 * descriptor used by defineReadOnlyField must produce the same own-property
 * shape (enumerable, non-writable, configurable, insertion order) as a fresh
 * descriptor per field, and must never leak state between constructed events.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { VEvent } from '../../src/air-vnode/events.mjs';
import {
  VUIEvent,
  VMouseEvent,
  VWheelEvent,
  VKeyboardEvent,
  VPointerEvent,
} from '../../src/air-webhost/events.mjs';

const BASE_EVENT_KEYS = [
  'type', 'bubbles', 'cancelable', 'composed', 'target', 'currentTarget',
  'eventPhase', 'defaultPrevented', 'timeStamp', 'isTrusted',
  '_stop', '_stopImmediate', '_inDispatch', '_inPassive',
];

const MOUSE_READ_ONLY_KEYS = [
  'screenX', 'screenY', 'clientX', 'clientY', 'x', 'y', 'pageX', 'pageY',
  'offsetX', 'offsetY', 'movementX', 'movementY',
  'ctrlKey', 'shiftKey', 'altKey', 'metaKey',
  'button', 'buttons', 'relatedTarget',
];

const POINTER_READ_ONLY_KEYS = [
  'pointerId', 'width', 'height', 'pressure', 'tangentialPressure',
  'tiltX', 'tiltY', 'twist', 'altitudeAngle', 'azimuthAngle',
  'pointerType', 'isPrimary',
];

function assertReadOnlyOwn(ev, key, label) {
  const desc = Object.getOwnPropertyDescriptor(ev, key);
  assert.ok(desc, `${label}.${key} must be an own property`);
  assert.equal(desc.writable, false, `${label}.${key} must be non-writable`);
  assert.equal(desc.enumerable, true, `${label}.${key} must be enumerable`);
  assert.equal(desc.configurable, true, `${label}.${key} must be configurable`);
  return desc;
}

test('VMouseEvent fields keep enumerable/non-writable/configurable own descriptors in construction order', () => {
  const plain = new VMouseEvent('click');
  for (const key of [...MOUSE_READ_ONLY_KEYS, 'detail', 'view']) {
    assertReadOnlyOwn(plain, key, 'VMouseEvent');
  }
  assert.deepEqual(Object.keys(plain), [
    ...BASE_EVENT_KEYS,
    'detail', 'view',
    ...MOUSE_READ_ONLY_KEYS,
  ]);
  assert.equal(plain.clientX, 0);
  assert.equal(plain.detail, 0);
  assert.equal(plain.view, null);

  const ev = new VMouseEvent('click', { clientX: 12, clientY: 13, button: 1 });
  for (const key of [...MOUSE_READ_ONLY_KEYS, 'detail', 'view']) {
    assertReadOnlyOwn(ev, key, 'VMouseEvent');
  }
  assert.equal(ev.clientX, 12);
  assert.equal(ev.clientY, 13);
  assert.equal(ev.button, 1);
  assert.equal(ev.detail, 0);
  assert.equal(ev.view, null);
});

test('assignment to a read-only field leaves the value intact (strict-mode throw tolerated)', () => {
  const ev = new VMouseEvent('click', { clientX: 7, ctrlKey: true });
  try { ev.clientX = 999; } catch { /* non-writable in strict mode */ }
  try { ev.ctrlKey = false; } catch { /* non-writable in strict mode */ }
  assert.equal(ev.clientX, 7);
  assert.equal(ev.ctrlKey, true);
});

test('shared descriptor never leaks values across instances or through returned descriptors', () => {
  const first = new VMouseEvent('click', { clientX: 42, clientY: 43, relatedTarget: { id: 1 } });
  const second = new VMouseEvent('click', {});
  assert.equal(first.clientX, 42);
  assert.equal(first.clientY, 43);
  assert.equal(second.clientX, 0);
  assert.equal(second.clientY, 0);
  assert.equal(first.relatedTarget.id, 1);
  assert.equal(second.relatedTarget, null);

  const descFirst = Object.getOwnPropertyDescriptor(first, 'clientX');
  const descSecond = Object.getOwnPropertyDescriptor(second, 'clientX');
  assert.notEqual(descFirst, descSecond, 'each instance owns a fresh descriptor record');
  descFirst.value = -1;
  assert.equal(first.clientX, 42);
  assert.equal(second.clientX, 0);

  Object.defineProperty(second, 'clientX', { value: 5, writable: true, enumerable: true, configurable: true });
  const third = new VMouseEvent('click', {});
  assert.equal(second.clientX, 5);
  assert.equal(third.clientX, 0);
  assert.equal(Object.getOwnPropertyDescriptor(third, 'clientX').writable, false);
});

test('VUIEvent, VWheelEvent, VKeyboardEvent and VPointerEvent all keep read-only own fields', () => {
  const ui = new VUIEvent('ui', { detail: 3, view: { tag: 'v' } });
  assertReadOnlyOwn(ui, 'detail', 'VUIEvent');
  assertReadOnlyOwn(ui, 'view', 'VUIEvent');
  assert.equal(ui.detail, 3);
  assert.deepEqual(ui.view, { tag: 'v' });

  const wheel = new VWheelEvent('wheel', { deltaX: -1, deltaMode: 1 });
  for (const key of ['deltaX', 'deltaY', 'deltaZ', 'deltaMode']) {
    assertReadOnlyOwn(wheel, key, 'VWheelEvent');
  }
  assert.equal(wheel.deltaY, 0);
  assert.deepEqual(Object.keys(wheel), [
    ...BASE_EVENT_KEYS,
    'detail', 'view',
    ...MOUSE_READ_ONLY_KEYS,
    'deltaX', 'deltaY', 'deltaZ', 'deltaMode',
  ]);

  // VEvent pre-seeds host-injected fields like deltaY as ordinary own data
  // properties; the read-only redefinition below keeps that insertion slot.
  const wheelY = new VWheelEvent('wheel', { deltaY: 120 });
  assertReadOnlyOwn(wheelY, 'deltaY', 'VWheelEvent');
  assert.equal(wheelY.deltaY, 120);
  assert.equal(Object.keys(wheelY).indexOf('deltaY') < Object.keys(wheelY).indexOf('_stop'), true);

  const key = new VKeyboardEvent('keydown', { key: 'a', code: 'KeyA', ctrlKey: true });
  for (const field of ['key', 'code', 'location', 'repeat', 'isComposing', 'keyCode', 'which', 'charCode']) {
    assertReadOnlyOwn(key, field, 'VKeyboardEvent');
  }
  assert.equal(key.keyCode, 65);
  assert.equal(key.which, 65);
  assert.equal(key.ctrlKey, true);

  // VEvent pre-seeds host-injected fields such as pointerId/buttons as plain
  // own data properties before the pointer constructor runs; use a field it
  // does not pre-seed so the full construction order is observable.
  const pointer = new VPointerEvent('pointerdown', { pressure: 0.75 });
  for (const field of POINTER_READ_ONLY_KEYS) {
    assertReadOnlyOwn(pointer, field, 'VPointerEvent');
  }
  assert.equal(pointer.pointerId, 1);
  assert.equal(pointer.pressure, 0.75);
  assert.equal(pointer.pointerType, 'mouse');
  assert.deepEqual(Object.keys(pointer), [
    ...BASE_EVENT_KEYS,
    'detail', 'view',
    ...MOUSE_READ_ONLY_KEYS,
    ...POINTER_READ_ONLY_KEYS,
  ]);
});

test('prototype chain and base VEvent fields are unaffected by read-only field definitions', () => {
  const ev = new VPointerEvent('pointermove', { clientX: 5 });
  assert.equal(ev instanceof VPointerEvent, true);
  assert.equal(ev instanceof VMouseEvent, true);
  assert.equal(ev instanceof VUIEvent, true);
  assert.equal(ev instanceof VEvent, true);
  assert.equal(ev.type, 'pointermove');
  assert.equal(ev.bubbles, false);
  assert.equal(ev.eventPhase, 0);
  assert.equal(ev.defaultPrevented, false);
  assert.equal(Object.getOwnPropertyDescriptor(ev, 'type').writable, true);
});
