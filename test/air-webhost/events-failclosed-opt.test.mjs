import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { VEvent, EVENT_PHASE } from '../../src/air-vnode/events.mjs';
import * as eventsModule from '../../src/air-webhost/events.mjs';
import {
  bindWindowEventTarget,
  VCustomEvent,
  VErrorEvent,
  VUIEvent,
  VMouseEvent,
  VWheelEvent,
  VKeyboardEvent,
  VPointerEvent,
} from '../../src/air-webhost/events.mjs';

const BASE_SHA = '8af3cab29f07f0321006cf95a27db8d51891a256';
const MODULE_PATH = fileURLToPath(new URL('../../src/air-webhost/events.mjs', import.meta.url));

test('source keeps public exports and arities exact and contains no swallow catches or safeSet fallback helper (BASE_SHA pinned)', () => {
  assert.equal(typeof BASE_SHA, 'string');
  assert.equal(BASE_SHA.length, 40);
  assert.deepEqual(Object.keys(eventsModule).sort(), [
    'VCustomEvent', 'VErrorEvent', 'VKeyboardEvent', 'VMouseEvent',
    'VPointerEvent', 'VUIEvent', 'VWheelEvent', 'bindWindowEventTarget',
  ]);
  assert.equal(VCustomEvent.length, 2);
  assert.equal(VErrorEvent.length, 2);
  assert.equal(VUIEvent.length, 2);
  assert.equal(VMouseEvent.length, 2);
  assert.equal(VWheelEvent.length, 2);
  assert.equal(VKeyboardEvent.length, 2);
  assert.equal(VPointerEvent.length, 2);
  assert.equal(bindWindowEventTarget.length, 1);

  const raw = readFileSync(MODULE_PATH, 'utf8');
  assert.equal(raw.includes('\r'), false, 'source must be pure LF');
  assert.equal(/\bcatch\s*\{\s*\}/.test(raw), false, 'no empty catch blocks allowed');
  assert.equal(/\bcatch\s*\{[^}]*ignore[^}]*\}/.test(raw), false, 'no ignore-swallow catches allowed');
  assert.equal(raw.includes('function safeSet('), false, 'safeSet error-swallowing helper removed');
});

test('real mutation negative: throwing target Proxy defineProperty trap surfaces typed WINDOW_EVENT_HANDLER_INSTALL_FAILED with cause and zero fallback spy calls', () => {
  const rootCause = new Error('host kernel defineProperty trap boom');
  const fallbackSpy = { calls: 0 };
  const installedProps = [];
  const target = new Proxy({}, {
    getOwnPropertyDescriptor(_t, prop) {
      if (prop === 'onerror') {
        return { value: () => {}, writable: true, enumerable: false, configurable: true };
      }
      return undefined;
    },
    defineProperty(_t, prop, desc) {
      if (prop === 'onclick') throw rootCause;
      if (typeof desc.value === 'function' || desc.get || desc.set) installedProps.push(prop);
      return Reflect.defineProperty(_t, prop, desc);
    },
    set() {
      fallbackSpy.calls += 1;
      return true;
    },
  });

  assert.throws(
    () => bindWindowEventTarget(target, { onListenerError: () => { fallbackSpy.calls += 1; } }),
    (err) => {
      assert.ok(err instanceof TypeError, 'throws typed TypeError');
      assert.equal(err.code, 'WINDOW_EVENT_HANDLER_INSTALL_FAILED');
      assert.equal(err.cause, rootCause, 'cause chain preserves the exact throwing trap error');
      return true;
    },
  );
  assert.equal(fallbackSpy.calls, 0, 'fallback error handler and setter fallback never invoked');
  assert.equal(installedProps.includes('onclick'), false, 'loop aborts at failing property without fallback continuation');
});

test('real mutation negative: non-configurable pre-seeded on* property fails closed without leaving silent uninstalled handler slots', () => {
  const target = {};
  Object.defineProperty(target, 'onbeforeunload', {
    value: 'locked',
    writable: false,
    enumerable: true,
    configurable: false,
  });
  let onListenerErrorCalls = 0;
  assert.throws(
    () => bindWindowEventTarget(target, { onListenerError: () => { onListenerErrorCalls += 1; } }),
    (err) => {
      assert.ok(err instanceof TypeError);
      assert.equal(err.code, 'WINDOW_EVENT_HANDLER_INSTALL_FAILED');
      assert.ok(err.cause instanceof TypeError, 'native TypeError preserved in cause');
      return true;
    },
  );
  assert.equal(onListenerErrorCalls, 0);
  assert.equal(Object.getOwnPropertyDescriptor(target, 'onbeforeunload').configurable, false);
});

test('real mutation negative: throwing init getter and failing defineProperty reject constructor swallow fallback paths', () => {
  const getterBoom = new Error('injected getter failure');
  let pageXFallbackReads = 0;
  const hostileInit = {
    get clientX() { throw getterBoom; },
    get pageX() { pageXFallbackReads += 1; return 777; },
  };
  assert.throws(() => new VMouseEvent('pointerdown', hostileInit), (err) => {
    assert.equal(err, getterBoom, 'throwing getter error propagates untouched');
    return true;
  });
  assert.equal(pageXFallbackReads, 0, 'fallback coordinate source (pageX) is never consulted after getter throws');

  const proxyDefineBoom = new Error('instance defineProperty failure');
  const originalDefineProperty = Object.defineProperty;
  try {
    Object.defineProperty = function definePropertyMutation(target, key, desc) {
      if (key === 'clientX') throw proxyDefineBoom;
      return originalDefineProperty.call(this, target, key, desc);
    };
    assert.throws(() => new VMouseEvent('click', { clientX: 1 }), (err) => {
      assert.equal(err, proxyDefineBoom, 'defineReadOnlyField must not swallow Object.defineProperty errors');
      return true;
    });
  } finally {
    Object.defineProperty = originalDefineProperty;
  }
});

test('listener throw without onListenerError fails closed with EVENT_LISTENER_ERROR, cause chain, restored dispatch state and zero silent continuation', () => {
  const rootCause = new Error('listener mutation fault');
  const winBare = {};
  bindWindowEventTarget(winBare);
  const log = [];
  winBare.addEventListener('click', () => { log.push('thrower'); throw rootCause; });
  winBare.addEventListener('click', () => { log.push('after'); });
  const ev = new VEvent('click', { cancelable: true });
  ev.currentTarget = null;
  assert.throws(() => winBare.dispatchEvent(ev), (err) => {
    assert.equal(err.code, 'EVENT_LISTENER_ERROR');
    assert.equal(err.cause, rootCause);
    assert.ok(err.message.includes('click'));
    return true;
  });
  assert.deepEqual(log, ['thrower'], 'dispatch aborts visibly on throw instead of swallowing');
  assert.equal(ev._inDispatch, false, 'try/finally restores _inDispatch');
  assert.equal(ev.currentTarget, null, 'try/finally restores currentTarget');
  assert.equal(ev.eventPhase, EVENT_PHASE.NONE, 'try/finally restores eventPhase');
});

test('documented onListenerError channel reports listener errors without fallback swallow when hook itself throws', () => {
  const win = {};
  const reported = [];
  bindWindowEventTarget(win, {
    onListenerError: (err, event) => { reported.push([err, event.type]); },
  });
  const rootCause = new Error('reported boom');
  win.addEventListener('click', () => { throw rootCause; });
  const ev = new VEvent('click');
  assert.equal(win.dispatchEvent(ev), true, 'documented hook handles listener error');
  assert.deepEqual(reported, [[rootCause, 'click']]);
  assert.equal(ev._inDispatch, false);

  const winThrowingHook = {};
  const hookBoom = new Error('host onListenerError hook failed');
  bindWindowEventTarget(winThrowingHook, {
    onListenerError: () => { throw hookBoom; },
  });
  winThrowingHook.addEventListener('click', () => { throw rootCause; });
  const ev2 = new VEvent('click');
  assert.throws(() => winThrowingHook.dispatchEvent(ev2), (err) => {
    assert.equal(err, hookBoom, 'throwing error-reporting hook is never swallowed by an inner catch');
    return true;
  });
  assert.equal(ev2._inDispatch, false);
  assert.equal(ev2.currentTarget, null);
  assert.equal(ev2.eventPhase, EVENT_PHASE.NONE);
});

test('real mutation negative: read-only event currentTarget rejects instead of silent safeSet fallback and restores _inDispatch', () => {
  const win = {};
  bindWindowEventTarget(win);
  let listenerCalls = 0;
  win.addEventListener('click', () => { listenerCalls += 1; });
  const ev = new VEvent('click');
  Object.defineProperty(ev, 'currentTarget', {
    value: null,
    writable: false,
    configurable: true,
    enumerable: true,
  });
  assert.throws(() => win.dispatchEvent(ev), TypeError);
  assert.equal(listenerCalls, 0, 'listeners never run when event state assignment fails');
  assert.equal(ev._inDispatch, false, 'dispatch cleanup still clears _inDispatch');
});
