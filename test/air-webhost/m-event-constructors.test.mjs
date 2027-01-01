import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import {
  VCustomEvent,
  VErrorEvent,
  VKeyboardEvent,
  VMouseEvent,
  VPointerEvent,
  VUIEvent,
  VWheelEvent,
} from '../../src/air-webhost/events.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { VEvent, EVENT_PHASE } from '../../src/air-vnode/events.mjs';

const DEFAULT_VIEWPORT = { width: 800, height: 600, dpr: 1 };

function makeHost(html = '<html><head></head><body></body></html>', options = {}) {
  const doc = buildDocumentFromHtml(html);
  const host = createAirWebHost({ doc, viewport: DEFAULT_VIEWPORT, ...options });
  return { doc, host, win: host.window };
}

function hostileInit(key, label = 'hostile getter') {
  const init = {};
  Object.defineProperty(init, key, {
    enumerable: true,
    get() { throw new Error(label); },
  });
  return init;
}

test('virtual window installs spec-shaped UI/Mouse/Wheel/Keyboard/Pointer constructors', () => {
  const { host, win } = makeHost();
  assert.equal(win.Event, VEvent);
  assert.equal(win.CustomEvent, VCustomEvent);
  assert.equal(win.ErrorEvent, VErrorEvent);
  assert.equal(win.UIEvent, VUIEvent);
  assert.equal(win.MouseEvent, VMouseEvent);
  assert.equal(win.WheelEvent, VWheelEvent);
  assert.equal(win.KeyboardEvent, VKeyboardEvent);
  assert.equal(win.PointerEvent, VPointerEvent);
  // Proper prototype chain so `instanceof win.X` works for every subclass.
  assert.equal(Object.getPrototypeOf(VUIEvent), VEvent);
  assert.equal(Object.getPrototypeOf(VMouseEvent), VUIEvent);
  assert.equal(Object.getPrototypeOf(VWheelEvent), VMouseEvent);
  assert.equal(Object.getPrototypeOf(VPointerEvent), VMouseEvent);
  assert.equal(Object.getPrototypeOf(VKeyboardEvent), VUIEvent);
  assert.equal(VUIEvent.prototype instanceof VEvent, true);
  assert.equal(VMouseEvent.prototype instanceof VUIEvent, true);
  assert.equal(VWheelEvent.prototype instanceof VMouseEvent, true);
  assert.equal(VPointerEvent.prototype instanceof VMouseEvent, true);
  assert.equal(VKeyboardEvent.prototype instanceof VUIEvent, true);
  assert.equal(VKeyboardEvent.prototype instanceof VMouseEvent, false);
  host.dispose();
});

test('UIEvent carries detail/view with numeric truncation and null view default', () => {
  const { host, win } = makeHost();
  const plain = new win.UIEvent('focus');
  assert.equal(plain.type, 'focus');
  assert.equal(plain.detail, 0);
  assert.equal(plain.view, null);
  assert.equal(plain instanceof win.Event, true);
  assert.equal(plain instanceof win.UIEvent, true);

  const view = { name: 'fake-view' };
  const rich = new win.UIEvent('focus', { detail: 7.9, view, bubbles: true });
  assert.equal(rich.detail, 7);
  assert.equal(rich.view, view);
  assert.equal(rich.bubbles, true);

  const weird = new win.UIEvent('focus', { detail: Number.NaN, view: undefined });
  assert.equal(weird.detail, 0);
  assert.equal(weird.view, null);
  host.dispose();
});

test('MouseEvent init dict: coordinates, modifiers, buttons and coordinate fallbacks', () => {
  const { host, win } = makeHost();
  const plain = new win.MouseEvent('click');
  assert.equal(plain.type, 'click');
  assert.equal(plain.screenX, 0);
  assert.equal(plain.screenY, 0);
  assert.equal(plain.clientX, 0);
  assert.equal(plain.clientY, 0);
  assert.equal(plain.x, 0);
  assert.equal(plain.y, 0);
  assert.equal(plain.pageX, 0);
  assert.equal(plain.pageY, 0);
  assert.equal(plain.offsetX, 0);
  assert.equal(plain.offsetY, 0);
  assert.equal(plain.movementX, 0);
  assert.equal(plain.movementY, 0);
  assert.equal(plain.ctrlKey, false);
  assert.equal(plain.shiftKey, false);
  assert.equal(plain.altKey, false);
  assert.equal(plain.metaKey, false);
  assert.equal(plain.button, 0);
  assert.equal(plain.buttons, 0);
  assert.equal(plain.relatedTarget, null);
  assert.equal(plain.detail, 0);
  assert.equal(plain.view, null);

  const related = { id: 'related' };
  const rich = new win.MouseEvent('mousedown', {
    screenX: 100, screenY: 200,
    clientX: 10, clientY: 20,
    ctrlKey: true, shiftKey: 1, altKey: 0, metaKey: 'yes',
    button: 2.7, buttons: 3,
    relatedTarget: related,
    detail: 2,
  });
  assert.equal(rich.screenX, 100);
  assert.equal(rich.screenY, 200);
  assert.equal(rich.clientX, 10);
  assert.equal(rich.clientY, 20);
  assert.equal(rich.x, 10);
  assert.equal(rich.y, 20);
  assert.equal(rich.pageX, 10);
  assert.equal(rich.pageY, 20);
  assert.equal(rich.ctrlKey, true);
  assert.equal(rich.shiftKey, true);
  assert.equal(rich.altKey, false);
  assert.equal(rich.metaKey, true);
  assert.equal(rich.button, 2);
  assert.equal(rich.buttons, 3);
  assert.equal(rich.relatedTarget, related);
  assert.equal(rich.detail, 2);
  assert.equal(rich.getModifierState('Control'), true);
  assert.equal(rich.getModifierState('Shift'), true);
  assert.equal(rich.getModifierState('Alt'), false);
  assert.equal(rich.getModifierState('Meta'), true);
  assert.equal(rich.getModifierState('CapsLock'), false);

  // pageX/pageY feed clientX/clientY when client coordinates are absent.
  const fromPage = new win.MouseEvent('mousemove', { pageX: 40, pageY: 50 });
  assert.equal(fromPage.clientX, 40);
  assert.equal(fromPage.clientY, 50);
  assert.equal(fromPage.x, 40);
  assert.equal(fromPage.y, 50);
  assert.equal(fromPage.pageX, 40);

  // Explicit client coordinates win over page coordinates for clientX,
  // while pageX keeps its own explicit value.
  const both = new win.MouseEvent('mousemove', {
    clientX: 5, clientY: 6, pageX: 105, pageY: 206, x: 500, y: 600,
  });
  assert.equal(both.clientX, 5);
  assert.equal(both.clientY, 6);
  assert.equal(both.pageX, 105);
  assert.equal(both.pageY, 206);
  assert.equal(both.x, 500);
  assert.equal(both.y, 600);
  assert.equal(both.screenX, 5);
  assert.equal(both.screenY, 6);

  const offsets = new win.MouseEvent('mousemove', { offsetX: 3, offsetY: 4.5, movementX: -2, movementY: 9 });
  assert.equal(offsets.offsetX, 3);
  assert.equal(offsets.offsetY, 4.5);
  assert.equal(offsets.movementX, -2);
  assert.equal(offsets.movementY, 9);
  host.dispose();
});

test('MouseEvent fields are read-only accessors on the instance', () => {
  const { host, win } = makeHost();
  const ev = new win.MouseEvent('click', { clientX: 12, clientY: 13, button: 1 });
  for (const key of [
    'screenX', 'screenY', 'clientX', 'clientY', 'x', 'y', 'pageX', 'pageY',
    'offsetX', 'offsetY', 'movementX', 'movementY',
    'ctrlKey', 'shiftKey', 'altKey', 'metaKey', 'button', 'buttons', 'relatedTarget',
    'detail', 'view',
  ]) {
    const desc = Object.getOwnPropertyDescriptor(ev, key);
    assert.ok(desc, `${key} must be an own property`);
    assert.equal(desc.writable, false, `${key} must not be writable`);
    assert.equal(desc.configurable, true, `${key} must stay configurable for dispatch internals`);
  }
  // Assignment must not silently change the value (strict-mode modules throw;
  // a failed write is acceptable either way, the value must survive).
  try { ev.clientX = 999; } catch { /* read-only */ }
  assert.equal(ev.clientX, 12);
  try { ev.ctrlKey = true; } catch { /* read-only */ }
  assert.equal(ev.ctrlKey, false);
  host.dispose();
});

test('WheelEvent extends MouseEvent and exposes DOM_DELTA constants', () => {
  const { host, win } = makeHost();
  assert.equal(win.WheelEvent.DOM_DELTA_PIXEL, 0);
  assert.equal(win.WheelEvent.DOM_DELTA_LINE, 1);
  assert.equal(win.WheelEvent.DOM_DELTA_PAGE, 2);

  const plain = new win.WheelEvent('wheel');
  assert.equal(plain.deltaX, 0);
  assert.equal(plain.deltaY, 0);
  assert.equal(plain.deltaZ, 0);
  assert.equal(plain.deltaMode, win.WheelEvent.DOM_DELTA_PIXEL);
  assert.equal(plain instanceof win.MouseEvent, true);
  assert.equal(plain instanceof win.UIEvent, true);
  assert.equal(plain instanceof win.Event, true);
  assert.equal(plain.DOM_DELTA_LINE, 1);

  const rich = new win.WheelEvent('wheel', {
    deltaX: -12.5, deltaY: 120, deltaZ: 3,
    deltaMode: win.WheelEvent.DOM_DELTA_LINE,
    clientX: 7, clientY: 8, ctrlKey: true,
  });
  assert.equal(rich.deltaX, -12.5);
  assert.equal(rich.deltaY, 120);
  assert.equal(rich.deltaZ, 3);
  assert.equal(rich.deltaMode, 1);
  assert.equal(rich.clientX, 7);
  assert.equal(rich.ctrlKey, true);
  for (const key of ['deltaX', 'deltaY', 'deltaZ', 'deltaMode']) {
    assert.equal(Object.getOwnPropertyDescriptor(rich, key).writable, false, `${key} read-only`);
  }
  host.dispose();
});

test('KeyboardEvent init dict and keyCode/which/charCode derivation', () => {
  const { host, win } = makeHost();
  const plain = new win.KeyboardEvent('keydown');
  assert.equal(plain.key, '');
  assert.equal(plain.code, '');
  assert.equal(plain.location, 0);
  assert.equal(plain.ctrlKey, false);
  assert.equal(plain.shiftKey, false);
  assert.equal(plain.altKey, false);
  assert.equal(plain.metaKey, false);
  assert.equal(plain.repeat, false);
  assert.equal(plain.isComposing, false);
  assert.equal(plain.keyCode, 0);
  assert.equal(plain.which, 0);
  assert.equal(plain.charCode, 0);
  assert.equal(plain instanceof win.UIEvent, true);
  assert.equal(plain instanceof win.MouseEvent, false);

  const cases = [
    [{ key: 'Enter' }, 13],
    [{ key: ' ' }, 32],
    [{ key: 'Spacebar' }, 32],
    [{ key: 'Escape' }, 27],
    [{ key: 'Tab' }, 9],
    [{ key: 'Backspace' }, 8],
    [{ key: 'ArrowLeft' }, 37],
    [{ key: 'ArrowUp' }, 38],
    [{ key: 'ArrowRight' }, 39],
    [{ key: 'ArrowDown' }, 40],
    [{ key: 'a' }, 65],
    [{ key: 'A' }, 65],
    [{ key: 'z' }, 90],
    [{ key: '0' }, 48],
    [{ key: '9' }, 57],
    [{ code: 'KeyB' }, 66],
    [{ code: 'Digit4' }, 52],
    [{ code: 'Numpad2' }, 98],
    [{ code: 'ArrowDown' }, 40],
    [{ code: 'Space' }, 32],
    [{ code: 'F5' }, 116],
    [{ key: 'Unidentified' }, 0],
  ];
  for (const [init, expected] of cases) {
    const ev = new win.KeyboardEvent('keydown', init);
    assert.equal(ev.keyCode, expected, `keyCode for ${JSON.stringify(init)}`);
    assert.equal(ev.which, expected, `which for ${JSON.stringify(init)}`);
  }

  // code wins over key when both are present and derivable.
  const byCode = new win.KeyboardEvent('keydown', { key: 'a', code: 'KeyB' });
  assert.equal(byCode.keyCode, 66);
  assert.equal(byCode.which, 66);

  // charCode: printable single character code, Enter is 13, named keys 0.
  assert.equal(new win.KeyboardEvent('keypress', { key: 'a' }).charCode, 97);
  assert.equal(new win.KeyboardEvent('keypress', { key: 'A' }).charCode, 65);
  assert.equal(new win.KeyboardEvent('keypress', { key: 'Enter' }).charCode, 13);
  assert.equal(new win.KeyboardEvent('keydown', { key: 'ArrowUp' }).charCode, 0);

  // Explicit legacy fields override derivation in both directions.
  const explicit = new win.KeyboardEvent('keydown', { key: 'a', keyCode: 999 });
  assert.equal(explicit.keyCode, 999);
  assert.equal(explicit.which, 999);
  const explicitWhich = new win.KeyboardEvent('keydown', { key: 'a', which: 888 });
  assert.equal(explicitWhich.which, 888);
  assert.equal(explicitWhich.keyCode, 888);
  const explicitBoth = new win.KeyboardEvent('keydown', { key: 'a', keyCode: 111, which: 222, charCode: 333 });
  assert.equal(explicitBoth.keyCode, 111);
  assert.equal(explicitBoth.which, 222);
  assert.equal(explicitBoth.charCode, 333);

  const rich = new win.KeyboardEvent('keydown', {
    key: 'q', code: 'KeyQ', location: 2,
    ctrlKey: true, shiftKey: true, altKey: true, metaKey: true,
    repeat: true, isComposing: true, detail: 4,
  });
  assert.equal(rich.key, 'q');
  assert.equal(rich.code, 'KeyQ');
  assert.equal(rich.location, 2);
  assert.equal(rich.ctrlKey, true);
  assert.equal(rich.shiftKey, true);
  assert.equal(rich.altKey, true);
  assert.equal(rich.metaKey, true);
  assert.equal(rich.repeat, true);
  assert.equal(rich.isComposing, true);
  assert.equal(rich.detail, 4);
  assert.equal(rich.keyCode, 81);
  assert.equal(rich.getModifierState('Control'), true);
  for (const key of ['key', 'code', 'location', 'repeat', 'isComposing', 'keyCode', 'which', 'charCode']) {
    assert.equal(Object.getOwnPropertyDescriptor(rich, key).writable, false, `${key} read-only`);
  }
  host.dispose();
});

test('PointerEvent extends MouseEvent with sane defaults and init overrides', () => {
  const { host, win } = makeHost();
  const plain = new win.PointerEvent('pointerdown');
  assert.equal(plain.pointerId, 1);
  assert.equal(plain.width, 1);
  assert.equal(plain.height, 1);
  assert.equal(plain.pressure, 0);
  assert.equal(plain.tangentialPressure, 0);
  assert.equal(plain.tiltX, 0);
  assert.equal(plain.tiltY, 0);
  assert.equal(plain.twist, 0);
  assert.equal(plain.altitudeAngle, Math.PI / 2);
  assert.equal(plain.azimuthAngle, 0);
  assert.equal(plain.pointerType, 'mouse');
  assert.equal(plain.isPrimary, true);
  assert.equal(plain.clientX, 0);
  assert.equal(plain.buttons, 0);
  assert.equal(plain instanceof win.MouseEvent, true);
  assert.equal(plain instanceof win.UIEvent, true);
  assert.equal(plain instanceof win.Event, true);
  assert.deepEqual(plain.getCoalescedEvents(), []);
  assert.deepEqual(plain.getPredictedEvents(), []);

  const pressed = new win.PointerEvent('pointerdown', { buttons: 1 });
  assert.equal(pressed.pressure, 0.5);

  const rich = new win.PointerEvent('pointermove', {
    pointerId: 42, width: 10, height: 20, pressure: 0.75,
    tangentialPressure: -0.3, tiltX: -15, tiltY: 25, twist: 90,
    altitudeAngle: 0.4, azimuthAngle: 1.2,
    pointerType: 'pen', isPrimary: false,
    clientX: 30, clientY: 40, buttons: 1, button: 0, ctrlKey: true,
  });
  assert.equal(rich.pointerId, 42);
  assert.equal(rich.width, 10);
  assert.equal(rich.height, 20);
  assert.equal(rich.pressure, 0.75);
  assert.equal(rich.tangentialPressure, -0.3);
  assert.equal(rich.tiltX, -15);
  assert.equal(rich.tiltY, 25);
  assert.equal(rich.twist, 90);
  assert.equal(rich.altitudeAngle, 0.4);
  assert.equal(rich.azimuthAngle, 1.2);
  assert.equal(rich.pointerType, 'pen');
  assert.equal(rich.isPrimary, false);
  assert.equal(rich.clientX, 30);
  assert.equal(rich.clientY, 40);
  assert.equal(rich.ctrlKey, true);
  for (const key of [
    'pointerId', 'width', 'height', 'pressure', 'tangentialPressure',
    'tiltX', 'tiltY', 'twist', 'altitudeAngle', 'azimuthAngle',
    'pointerType', 'isPrimary',
  ]) {
    assert.equal(Object.getOwnPropertyDescriptor(rich, key).writable, false, `${key} read-only`);
  }
  host.dispose();
});

test('constructed MouseEvent dispatches on a real virtual element with target/currentTarget/phase, bubbling and preventDefault', () => {
  const { doc, host, win } = makeHost(
    '<html><body><div id="outer"><button id="go">Go</button></div></body></html>',
  );
  const button = doc.getElementById('go');
  const outer = doc.getElementById('outer');
  const seen = [];
  button.addEventListener('click', (ev) => {
    seen.push(['button', ev.eventPhase, ev.currentTarget === button, ev.target === button, ev.clientX, ev.button]);
    ev.preventDefault();
  });
  outer.addEventListener('click', (ev) => {
    seen.push(['outer', ev.eventPhase, ev.currentTarget === outer, ev.target === button]);
  });
  const windowSeen = [];
  win.addEventListener('click', (ev) => {
    windowSeen.push([ev.eventPhase, ev.currentTarget === win, ev.target === button]);
  });

  const ev = new win.MouseEvent('click', {
    bubbles: true, cancelable: true, clientX: 21, clientY: 22, button: 2,
  });
  const notPrevented = button.dispatchEvent(ev);
  assert.equal(notPrevented, false);
  assert.equal(ev.defaultPrevented, true);
  assert.deepEqual(seen, [
    ['button', EVENT_PHASE.AT_TARGET, true, true, 21, 2],
    ['outer', EVENT_PHASE.BUBBLING_PHASE, true, true],
  ]);
  assert.deepEqual(windowSeen, [[EVENT_PHASE.BUBBLING_PHASE, true, true]]);
  // Dispatch bookkeeping is reset after dispatch completes.
  assert.equal(ev.currentTarget, null);
  assert.equal(ev.eventPhase, EVENT_PHASE.NONE);
  assert.equal(ev.target, button);
  assert.deepEqual(ev.composedPath(), []);

  // Non-bubbling events stop at the target and never reach window bubble phase.
  seen.length = 0;
  windowSeen.length = 0;
  const quiet = new win.MouseEvent('hoveronly', { bubbles: false });
  button.addEventListener('hoveronly', (e) => seen.push(['button', e.eventPhase]));
  outer.addEventListener('hoveronly', () => seen.push(['outer']));
  win.addEventListener('hoveronly', () => windowSeen.push(['win']));
  button.dispatchEvent(quiet);
  assert.deepEqual(seen, [['button', EVENT_PHASE.AT_TARGET]]);
  assert.deepEqual(windowSeen, []);
  host.dispose();
});

test('constructed events support stopImmediatePropagation and stopPropagation through element dispatch', () => {
  const { doc, host, win } = makeHost(
    '<html><body><div id="outer"><button id="go">Go</button></div></body></html>',
  );
  const button = doc.getElementById('go');
  const outer = doc.getElementById('outer');

  const order = [];
  button.addEventListener('click', (ev) => { order.push('first'); ev.stopImmediatePropagation(); });
  button.addEventListener('click', () => order.push('second'));
  outer.addEventListener('click', () => order.push('outer'));
  button.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
  assert.deepEqual(order, ['first']);

  const order2 = [];
  button.addEventListener('tap', (ev) => { order2.push('button'); ev.stopPropagation(); });
  outer.addEventListener('tap', () => order2.push('outer'));
  win.addEventListener('tap', () => order2.push('window'));
  button.dispatchEvent(new win.PointerEvent('tap', { bubbles: true, pointerType: 'touch' }));
  assert.deepEqual(order2, ['button']);

  // Passive listeners cannot preventDefault, matching VEvent semantics.
  const passiveEv = new win.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 10 });
  button.addEventListener('wheel', (ev) => ev.preventDefault(), { passive: true });
  const result = button.dispatchEvent(passiveEv);
  assert.equal(result, true);
  assert.equal(passiveEv.defaultPrevented, false);
  host.dispose();
});

test('constructed events dispatch on the host window directly and through document-target dispatch', () => {
  const { doc, host, win } = makeHost();
  const seen = [];
  win.addEventListener('keydown', (ev) => {
    seen.push(['window', ev.eventPhase, ev.currentTarget === win, ev.target === win, ev.key, ev.keyCode]);
  });
  const ev = new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  assert.equal(win.dispatchEvent(ev), true);
  assert.deepEqual(seen, [['window', EVENT_PHASE.AT_TARGET, true, true, 'Enter', 13]]);
  assert.equal(ev.target, win);
  assert.equal(ev.currentTarget, null);
  assert.equal(ev.eventPhase, EVENT_PHASE.NONE);

  // Document-target dispatch runs window capture -> document -> window bubble
  // (capture listeners only in phase 1, bubble listeners only in phase 3).
  const docSeen = [];
  win.addEventListener('wheel', (e) => docSeen.push(['window-cap', e.eventPhase, e.currentTarget === win]), { capture: true });
  win.addEventListener('wheel', (e) => docSeen.push(['window-bub', e.eventPhase, e.currentTarget === win]));
  doc.addEventListener('wheel', (e) => docSeen.push(['doc', e.eventPhase, e.target === doc, e.deltaY]));
  doc.dispatchEvent(new win.WheelEvent('wheel', { bubbles: true, deltaY: 44 }));
  assert.deepEqual(docSeen, [
    ['window-cap', EVENT_PHASE.CAPTURING_PHASE, true],
    ['doc', EVENT_PHASE.AT_TARGET, true, 44],
    ['window-bub', EVENT_PHASE.BUBBLING_PHASE, true],
  ]);
  host.dispose();
});

test('constructors reject missing types like VEvent and tolerate non-object init', () => {
  const { host, win } = makeHost();
  assert.throws(() => new win.UIEvent(''), TypeError);
  assert.throws(() => new win.MouseEvent(), TypeError);
  assert.throws(() => new win.WheelEvent(null), TypeError);
  assert.throws(() => new win.KeyboardEvent(''), TypeError);
  assert.throws(() => new win.PointerEvent(undefined), TypeError);

  const fromString = new win.MouseEvent('click', 'not-an-object');
  assert.equal(fromString.clientX, 0);
  assert.equal(fromString.bubbles, false);
  const fromNull = new win.KeyboardEvent('keydown', null);
  assert.equal(fromNull.key, '');
  const fromNumber = new win.PointerEvent('pointerdown', 42);
  assert.equal(fromNumber.pointerId, 1);
  host.dispose();
});

test('hostile init getters propagate per existing Event constructor convention', () => {
  const { host, win } = makeHost();
  // VEvent reads options.bubbles before any subclass field, so a throwing
  // bubbles getter already rejects construction; subclass getters must
  // surface their own errors instead of being swallowed into defaults.
  assert.throws(() => new win.MouseEvent('click', hostileInit('clientX')), /hostile getter/);
  assert.throws(() => new win.MouseEvent('click', hostileInit('pageX')), /hostile getter/);
  assert.throws(() => new win.MouseEvent('click', hostileInit('ctrlKey')), /hostile getter/);
  assert.throws(() => new win.UIEvent('x', hostileInit('detail')), /hostile getter/);
  assert.throws(() => new win.UIEvent('x', hostileInit('view')), /hostile getter/);
  assert.throws(() => new win.WheelEvent('wheel', hostileInit('deltaY')), /hostile getter/);
  assert.throws(() => new win.KeyboardEvent('keydown', hostileInit('key')), /hostile getter/);
  assert.throws(() => new win.KeyboardEvent('keydown', hostileInit('repeat')), /hostile getter/);
  assert.throws(() => new win.PointerEvent('pointerdown', hostileInit('pressure')), /hostile getter/);
  assert.throws(() => new win.PointerEvent('pointerdown', hostileInit('pointerType')), /hostile getter/);
  assert.throws(() => new win.PointerEvent('pointerdown', hostileInit('buttons')), /hostile getter/);
  host.dispose();
});

test('injected MouseEvent-family constructors win over built-ins like Event/CustomEvent', () => {
  class FakeUIEvent {}
  class FakeMouseEvent {}
  class FakeWheelEvent {}
  class FakeKeyboardEvent {}
  class FakePointerEvent {}
  const { host, win } = makeHost('<html><head></head><body></body></html>', {
    env: {
      UIEvent: FakeUIEvent,
      MouseEvent: FakeMouseEvent,
      WheelEvent: FakeWheelEvent,
      KeyboardEvent: FakeKeyboardEvent,
      PointerEvent: FakePointerEvent,
    },
  });
  assert.equal(win.UIEvent, FakeUIEvent);
  assert.equal(win.MouseEvent, FakeMouseEvent);
  assert.equal(win.WheelEvent, FakeWheelEvent);
  assert.equal(win.KeyboardEvent, FakeKeyboardEvent);
  assert.equal(win.PointerEvent, FakePointerEvent);
  host.dispose();

  class OptionMouseEvent {}
  const overridden = makeHost('<html><head></head><body></body></html>', {
    env: { MouseEvent: FakeMouseEvent },
    MouseEvent: OptionMouseEvent,
  });
  assert.equal(overridden.win.MouseEvent, OptionMouseEvent);
  // Untouched siblings still default to the built-ins.
  assert.equal(overridden.win.PointerEvent, VPointerEvent);
  overridden.host.dispose();
});

test('existing Event/CustomEvent and internal bridge events keep working alongside new constructors', () => {
  const { doc, host, win } = makeHost(
    '<html><body><div id="outer"><button id="go">Go</button></div></body></html>',
  );
  const button = doc.getElementById('go');
  const seen = [];
  win.addEventListener('game', (ev) => seen.push(ev.detail));
  win.dispatchEvent(new win.CustomEvent('game', { detail: { score: 3 }, bubbles: true }));
  assert.deepEqual(seen, [{ score: 3 }]);

  win.addEventListener('ping', (ev) => seen.push(ev.type));
  button.dispatchEvent(new win.Event('ping', { bubbles: true }));
  assert.deepEqual(seen, [{ score: 3 }, 'ping']);

  // Host-internal resize/message events still flow through win.Event.
  const internal = [];
  win.addEventListener('resize', (ev) => internal.push(ev.type));
  host.resize({ width: 640, height: 480, dpr: 1 });
  assert.deepEqual(internal, ['resize']);

  assert.equal(new win.ErrorEvent('error', { message: 'x' }).message, 'x');
  host.dispose();
});

test('createVirtualDocument defaultView wiring is unaffected (doc without host has no new constructors)', () => {
  const doc = buildDocumentFromHtml('<html><body></body></html>');
  // Bare vnode documents are untouched by the host mission; this only pins
  // that host creation is what installs the window constructors.
  const bareDoc = createVirtualDocument();
  assert.equal(bareDoc.defaultView, null);
  assert.equal(doc.defaultView, null);
});
