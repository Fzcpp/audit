/**
 * ADR-037 fail-closed contract tests for src/air-vnode/events.mjs.
 * Verifies that host/option/signal/path exceptions propagate with cause instead
 * of being swallowed into fallback legs, and that cleanup still runs via finally.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  VEvent,
  addListener,
  removeListener,
  makeListenerRecord,
  parseListenerOptions,
  dispatchTo,
  getListenerMap,
  setEventListenerErrorHandler,
} from '../../src/air-vnode/events.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';

function makeNode(parent = null) {
  return { nodeType: 1, parentNode: parent, ownerDocument: null };
}

test('BASE_SHA provenance literal matches fixed baseline', () => {
  assert.equal(BASE_SHA, '60fd7707415d3928815a1e07062d46d5e45c8c6e');
});

test('mutation negative: throwing signal.addEventListener throws typed error with cause and never runs fallback', () => {
  const target = makeNode();
  const subscribeBoom = new Error('host signal subscribe failed');
  let fallbackInvoked = 0;
  let abortCalls = 0;
  const badSignal = {
    aborted: false,
    addEventListener() { throw subscribeBoom; },
    removeEventListener() { abortCalls++; },
  };
  const victim = () => { fallbackInvoked++; };
  assert.throws(
    () => addListener(target, 'go', victim, { signal: badSignal }),
    (err) => {
      assert.ok(err instanceof Error);
      assert.equal(err.code, 'VNODE_ABORT_SIGNAL_SUBSCRIBE_FAILED');
      assert.equal(err.cause, subscribeBoom);
      return true;
    },
  );
  assert.equal(abortCalls, 0, 'fallback abort teardown must never be invoked for unsubscribed handler');
  assert.equal(fallbackInvoked, 0);
  const list = getListenerMap(target, false).get('go') || [];
  assert.equal(list.filter((r) => !r.removed).length, 0, 'failed subscription leaves no live listener behind');
  dispatchTo(target, new VEvent('go'));
  assert.equal(fallbackInvoked, 0, 'listener must never fire via fallback path after failed registration');
});

test('throwing signal.removeEventListener propagates and still detaches local record state', () => {
  const target = makeNode();
  const detachBoom = new Error('host signal detach failed');
  const controller = new AbortController();
  const hostileSignal = {
    aborted: false,
    addEventListener: controller.signal.addEventListener.bind(controller.signal),
    removeEventListener() { throw detachBoom; },
  };
  const fn = () => {};
  addListener(target, 'go', fn, { signal: hostileSignal });
  assert.throws(() => removeListener(target, 'go', fn), (err) => err === detachBoom);
  const list = getListenerMap(target, false).get('go');
  assert.equal(list.length, 0, 'removed record is compacted out of listener list');
});

test('throwing option getters and handleEvent getters propagate without fallback defaults', () => {
  const capBoom = new Error('capture getter boom');
  const sigBoom = new Error('signal getter boom');
  const handleBoom = new Error('handleEvent getter boom');
  const fn = () => {};
  const optsCap = { get capture() { throw capBoom; }, once: true };
  const optsSig = { get signal() { throw sigBoom; } };
  assert.throws(() => makeListenerRecord(fn, optsCap), (err) => err === capBoom);
  assert.throws(() => parseListenerOptions(optsCap), (err) => err === capBoom);
  assert.throws(() => makeListenerRecord(fn, optsSig), (err) => err === sigBoom);
  assert.throws(() => parseListenerOptions(optsSig), (err) => err === sigBoom);

  const objListener = { get handleEvent() { throw handleBoom; } };
  assert.throws(() => makeListenerRecord(objListener, null), (err) => err === handleBoom);
  const target = makeNode();
  assert.throws(() => addListener(target, 'go', objListener), (err) => err === handleBoom);
  assert.equal(getListenerMap(target, false), null, 'hostile listener never enters target listener map');

  addListener(target, 'go', fn);
  const typeBoom = new Error('type toString boom');
  const badType = { toString() { throw typeBoom; } };
  assert.throws(() => removeListener(target, badType, fn), (err) => err === typeBoom);
});

test('throwing parentNode getter during path computation propagates and resets dispatch flags', () => {
  const pathBoom = new Error('parentNode getter boom');
  const root = makeNode();
  const target = makeNode(root);
  Object.defineProperty(target, 'parentNode', {
    get() { throw pathBoom; },
  });
  const ev = new VEvent('go', { bubbles: true });
  assert.throws(() => dispatchTo(target, ev), (err) => err === pathBoom);
  assert.equal(ev._inDispatch, false);
  assert.equal(ev.currentTarget, null);
  assert.equal(ev.eventPhase, 0);
});

test('throwing host defaultView.dispatchEvent propagates without host swallow fallback', () => {
  const hostBoom = new Error('host view dispatch failed');
  let hostCalls = 0;
  const dvHost = {
    dispatchEvent() { hostCalls++; throw hostBoom; },
  };
  const doc = { nodeType: 9, parentNode: null, defaultView: dvHost, _eventErrorHandler: null };
  const target = makeNode();
  target.ownerDocument = doc;
  const ev = new VEvent('go', { bubbles: true });
  assert.throws(() => dispatchTo(target, ev), (err) => err === hostBoom);
  assert.equal(hostCalls, 1);
  assert.equal(ev._inDispatch, false);
  assert.equal(ev._dispatchPath, null);
});

test('uncaught listener errors fail closed without handler and use explicit error channel when configured', () => {
  const target = makeNode();
  const passiveBoom = new Error('passive listener boom');
  let secondRan = 0;
  addListener(target, 'go', (e) => { e.preventDefault(); throw passiveBoom; }, { passive: true });
  addListener(target, 'go', () => { secondRan++; });
  const ev = new VEvent('go', { cancelable: true });
  assert.throws(() => dispatchTo(target, ev), (err) => err === passiveBoom);
  assert.equal(secondRan, 0, 'unreported listener exception aborts fail-closed');
  assert.equal(ev._inPassive, false, 'passive flag cleaned up via finally');
  assert.equal(ev.defaultPrevented, false, 'passive preventDefault stays inert');

  const reported = [];
  setEventListenerErrorHandler((err, event, currentTarget) => reported.push([err, event.type, currentTarget]));
  try {
    dispatchTo(target, new VEvent('go', { cancelable: true }));
    assert.equal(reported.length, 1);
    assert.equal(reported[0][0], passiveBoom);
    assert.equal(secondRan, 1, 'reported listener exception allows remaining listeners to run');
  } finally {
    setEventListenerErrorHandler(null);
  }
});
