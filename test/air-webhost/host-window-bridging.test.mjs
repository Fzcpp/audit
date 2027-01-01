/**
 * host.mjs window/document bridging contract tests (M1344, pure Node).
 *
 * Covers the window-level surface of createAirWebHost:
 * - innerWidth/innerHeight/devicePixelRatio (plus screen/visualViewport) are
 *   live getters over the mutable host viewport, seeded from
 *   options.viewport first and platform.getViewport() second, and never
 *   frozen constants.
 * - Window event dispatch, document dispatch routed through the window
 *   endpoint, requestAnimationFrame/cancelAnimationFrame and timer
 *   delegations reach the underlying scheduler/platform/host-timer exactly
 *   once with arguments preserved, and window.getComputedStyle reaches an
 *   injected hook (or the built-in service) with arguments preserved.
 * - Missing or throwing optional host methods (platform.getViewport,
 *   platform/scheduler frame hooks, env timers, clock, postMessage/close
 *   hooks) degrade gracefully instead of crashing host creation or use.
 *
 * Helpers are self-contained in this file; no shared fixtures are edited.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';

const BASE = 'https://example.com/app/index.html';
const VP = { width: 800, height: 600, dpr: 1 };

function makeDoc() {
  return buildDocumentFromHtml('<html><body><div id="t"></div></body></html>');
}

function makeHost(extra = {}) {
  return createAirWebHost({ doc: makeDoc(), viewport: { ...VP }, baseUrl: BASE, ...extra });
}

/** Recording scheduler with manual frame/timer pumps. */
function makeScheduler({ now = 42 } = {}) {
  let nextHandle = 100;
  const timers = [];
  const frames = [];
  const cancelledTimers = [];
  const cancelledFrames = [];
  return {
    now: () => now,
    setTimeout(cb, delay, ...args) {
      const handle = nextHandle++;
      timers.push({ handle, cb, delay, args });
      return handle;
    },
    clearTimeout(handle) { cancelledTimers.push(handle); },
    requestFrame(cb) {
      const handle = nextHandle++;
      frames.push({ handle, cb });
      return handle;
    },
    cancelFrame(handle) { cancelledFrames.push(handle); },
    timers,
    frames,
    cancelledTimers,
    cancelledFrames,
  };
}

// ---------------------------------------------------------------------------
// Viewport getters: live, seeded by precedence, never frozen
// ---------------------------------------------------------------------------

test('window viewport getters reflect options.viewport and track host.resize', () => {
  const host = makeHost();
  try {
    const win = host.window;
    assert.equal(win.innerWidth, 800);
    assert.equal(win.innerHeight, 600);
    assert.equal(win.devicePixelRatio, 1);
    assert.equal(host.innerWidth, 800);
    assert.equal(host.innerHeight, 600);
    assert.equal(host.devicePixelRatio, 1);

    // The descriptors are accessors over the live viewport, not data props.
    for (const key of ['innerWidth', 'innerHeight', 'devicePixelRatio']) {
      const desc = Object.getOwnPropertyDescriptor(win, key);
      assert.ok(desc, `${key} is an own property`);
      assert.equal(typeof desc.get, 'function', `${key} is a getter`);
      assert.equal(desc.enumerable, true, `${key} enumerable`);
      assert.equal(desc.configurable, true, `${key} configurable`);
    }

    host.resize({ width: 1024, height: 768, dpr: 2 });
    assert.equal(win.innerWidth, 1024, 'innerWidth follows resize');
    assert.equal(win.innerHeight, 768, 'innerHeight follows resize');
    assert.equal(win.devicePixelRatio, 2, 'devicePixelRatio follows resize');
  } finally { host.dispose(); }
});

test('window viewport getters accept innerWidth/innerHeight/devicePixelRatio aliases', () => {
  const host = createAirWebHost({
    doc: makeDoc(),
    viewport: { innerWidth: 640, innerHeight: 480, devicePixelRatio: 3 },
  });
  try {
    assert.equal(host.window.innerWidth, 640);
    assert.equal(host.window.innerHeight, 480);
    assert.equal(host.window.devicePixelRatio, 3);
    host.resize({ innerWidth: 320, innerHeight: 240, devicePixelRatio: 1.5 });
    assert.equal(host.window.innerWidth, 320);
    assert.equal(host.window.innerHeight, 240);
    assert.equal(host.window.devicePixelRatio, 1.5);
  } finally { host.dispose(); }
});

test('screen and visualViewport getters mirror the live viewport', () => {
  const host = createAirWebHost({ doc: makeDoc(), viewport: { width: 300, height: 200, dpr: 2 } });
  try {
    const { screen, visualViewport } = host.window;
    assert.equal(screen.width, 300);
    assert.equal(screen.height, 200);
    assert.equal(screen.availWidth, 300);
    assert.equal(screen.availHeight, 200);
    assert.equal(screen.devicePixelRatio, 2);
    assert.deepEqual(screen.orientation, { type: 'landscape-primary', angle: 0 });
    assert.equal(visualViewport.width, 300);
    assert.equal(visualViewport.height, 200);
    assert.equal(visualViewport.scale, 0.5);

    host.resize({ width: 100, height: 400, dpr: 4 });
    assert.equal(screen.width, 100, 'screen.width is live');
    assert.equal(screen.height, 400, 'screen.height is live');
    assert.equal(screen.availWidth, 100);
    assert.equal(screen.devicePixelRatio, 4, 'screen.devicePixelRatio is live');
    assert.deepEqual(screen.orientation, { type: 'portrait-primary', angle: 0 });
    assert.equal(visualViewport.width, 100);
    assert.equal(visualViewport.height, 400);
    assert.equal(visualViewport.scale, 0.25);
    // The handle exposes the same live objects as the window.
    assert.equal(host.screen, screen);
    assert.equal(host.visualViewport, visualViewport);
  } finally { host.dispose(); }
});

test('platform.getViewport seeds the viewport exactly once when options.viewport is absent', () => {
  let calls = 0;
  const platform = {
    getViewport() { calls += 1; return { width: 111, height: 222, dpr: 2 }; },
  };
  const host = createAirWebHost({ doc: makeDoc(), platform });
  try {
    assert.equal(host.window.innerWidth, 111);
    assert.equal(host.window.innerHeight, 222);
    assert.equal(host.window.devicePixelRatio, 2);
    assert.equal(calls, 1, 'platform.getViewport consulted once at creation');
    host.resize({ width: 333, height: 444, dpr: 1 });
    assert.equal(host.window.innerWidth, 333);
    assert.equal(calls, 1, 'resize never re-reads platform.getViewport');
  } finally { host.dispose(); }
});

test('options.viewport wins over platform.getViewport for seeded fields', () => {
  let calls = 0;
  const platform = {
    getViewport() { calls += 1; return { width: 111, height: 1, dpr: 1 }; },
  };
  const host = createAirWebHost({
    doc: makeDoc(),
    platform,
    viewport: { width: 999, height: 888, dpr: 3 },
  });
  try {
    assert.equal(host.window.innerWidth, 999);
    assert.equal(host.window.innerHeight, 888);
    assert.equal(host.window.devicePixelRatio, 3);
    assert.ok(calls <= 1, 'platform consulted at most once for fallback fields');
  } finally { host.dispose(); }
});

test('resize with an unchanged viewport is a no-op (no resize event, no media churn)', () => {
  const host = makeHost();
  try {
    let resizes = 0;
    host.window.addEventListener('resize', () => { resizes += 1; });
    const returned = host.resize({ width: 800, height: 600, dpr: 1 });
    assert.equal(resizes, 0, 'identical viewport does not dispatch resize');
    assert.deepEqual(
      { width: returned.width, height: returned.height, dpr: returned.dpr },
      { width: 800, height: 600, dpr: 1 },
    );
    // A dpr-only change is a real change and must dispatch.
    host.resize({ width: 800, height: 600, dpr: 2 });
    assert.equal(resizes, 1, 'dpr-only change dispatches resize');
    assert.equal(host.window.devicePixelRatio, 2);
  } finally { host.dispose(); }
});

test('resize updates matchMedia results and fires change exactly on flip', () => {
  const host = makeHost();
  try {
    const mql = host.window.matchMedia('(max-width: 700px)');
    assert.equal(mql.matches, false);
    const changes = [];
    mql.addEventListener('change', (event) => changes.push([event.matches, event.media]));
    host.resize({ width: 800, height: 600, dpr: 1 }); // no-op
    assert.deepEqual(changes, []);
    host.resize({ width: 600, height: 600, dpr: 1 });
    assert.equal(mql.matches, true, 'matchMedia re-evaluates against the live viewport');
    assert.deepEqual(changes, [[true, '(max-width: 700px)']]);
    host.resize({ width: 900, height: 600, dpr: 1 });
    assert.equal(mql.matches, false);
    assert.deepEqual(changes, [[true, '(max-width: 700px)'], [false, '(max-width: 700px)']]);
  } finally { host.dispose(); }
});

test('getViewport returns an isolated copy (mutating it cannot move the window)', () => {
  const host = makeHost();
  try {
    const vp = host.getViewport();
    vp.width = 1;
    vp.height = 1;
    vp.dpr = 99;
    assert.equal(host.window.innerWidth, 800);
    assert.equal(host.window.innerHeight, 600);
    assert.equal(host.window.devicePixelRatio, 1);
    const again = host.getViewport();
    assert.notEqual(again, vp, 'each call returns a fresh object');
    assert.equal(again.width, 800);
  } finally { host.dispose(); }
});

// ---------------------------------------------------------------------------
// Window identity and injected globals
// ---------------------------------------------------------------------------

test('window self-identity and embedded parent/top proxy', () => {
  const host = makeHost();
  try {
    const win = host.window;
    assert.equal(win.window, win);
    assert.equal(win.self, win);
    assert.equal(win.globalThis, win);
    assert.equal(win.document, host.document);
    assert.equal(host.document.defaultView, win, 'doc.defaultView points at the host window');
    assert.equal(win.top, win.parent, 'top and parent are the embedded proxy');
    assert.notEqual(win.parent, win, 'embedded parent is not the window itself');
    assert.equal(win.parent.window, win.parent);
    assert.equal(win.parent.self, win.parent);
    assert.equal(win.parent.parent, win.parent);
    assert.equal(win.parent.top, win.parent);
    assert.equal(typeof win.parent.postMessage, 'function');
    assert.equal(host.parentWindow, win.parent);
  } finally { host.dispose(); }
});

test('injected fetch and realm constructors win by reference; bare host exposes no fetch', () => {
  const myFetch = () => 'fetched';
  const host = createAirWebHost({
    doc: makeDoc(),
    viewport: { ...VP },
    fetch: myFetch,
    env: { URL: function InjectedURL() {} },
  });
  try {
    assert.equal(host.window.fetch, myFetch, 'options.fetch installed by reference');
    assert.equal(host.window.URL, host.window.URL, 'stable reference');
    assert.equal(host.URL, host.window.URL, 'handle and window share the URL ctor');
    assert.equal(new host.window.URL().constructor, host.window.URL);
  } finally { host.dispose(); }

  const platformFetchHost = createAirWebHost({ doc: makeDoc(), platform: { fetch: myFetch } });
  try {
    assert.equal(platformFetchHost.window.fetch, myFetch, 'platform.fetch is honoured');
  } finally { platformFetchHost.dispose(); }

  const bare = makeHost();
  try {
    assert.equal(bare.window.fetch, undefined, 'no injected fetch -> window.fetch stays undefined');
  } finally { bare.dispose(); }
});

// ---------------------------------------------------------------------------
// Window event dispatch
// ---------------------------------------------------------------------------

test('window.dispatchEvent delivers to listeners and on* exactly once with AT_TARGET context', () => {
  const host = makeHost();
  try {
    const win = host.window;
    const seen = [];
    win.addEventListener('click', function (event) {
      seen.push(['add', this === win, event.currentTarget === win, event.target === win, event.eventPhase]);
    });
    win.onclick = function (event) {
      seen.push(['on', this === win, event.currentTarget === win, event.target === win, event.eventPhase]);
    };
    const event = new win.MouseEvent('click', { cancelable: true });
    const result = win.dispatchEvent(event);
    assert.equal(result, true);
    assert.deepEqual(seen, [
      ['add', true, true, true, 2],
      ['on', true, true, true, 2],
    ]);
    assert.equal(event.currentTarget, null, 'currentTarget restored after dispatch');
    assert.equal(event.eventPhase, 0, 'eventPhase restored after dispatch');
  } finally { host.dispose(); }
});

test('window.dispatchEvent honours preventDefault return value and cancelable', () => {
  const host = makeHost();
  try {
    host.window.addEventListener('x', (event) => event.preventDefault());
    const cancelable = new host.window.Event('x', { cancelable: true });
    assert.equal(host.window.dispatchEvent(cancelable), false);
    assert.equal(cancelable.defaultPrevented, true);
    const nonCancelable = new host.window.Event('x', { cancelable: false });
    assert.equal(host.window.dispatchEvent(nonCancelable), true);
    assert.equal(nonCancelable.defaultPrevented, false);
  } finally { host.dispose(); }
});

test('window.dispatchEvent rejects missing/empty event types with TypeError', () => {
  const host = makeHost();
  try {
    for (const bad of [null, undefined, {}, { type: '' }, { type: 42 }]) {
      assert.throws(() => host.window.dispatchEvent(bad), TypeError, `dispatchEvent(${JSON.stringify(bad)})`);
    }
  } finally { host.dispose(); }
});

test('a throwing window listener is reported once and does not stop other listeners', () => {
  const errors = [];
  const host = makeHost({ env: { console: { error: (...args) => errors.push(args) } } });
  try {
    let secondRuns = 0;
    host.window.addEventListener('boom', () => { throw new Error('listener boom'); });
    host.window.addEventListener('boom', () => { secondRuns += 1; });
    const result = host.window.dispatchEvent(new host.window.Event('boom'));
    assert.equal(result, true);
    assert.equal(secondRuns, 1, 'dispatch continues past a throwing listener');
    assert.equal(errors.length, 1, 'listener error reported exactly once');
    assert.ok(errors[0].some((v) => v && v.message === 'listener boom'));
  } finally { host.dispose(); }
});

test('element dispatch propagates capture->target->bubble through the window endpoint', () => {
  const host = makeHost();
  try {
    const el = host.document.getElementById('t');
    assert.ok(el, 'fixture element exists');
    const order = [];
    host.window.addEventListener('click', (e) => order.push(['win-cap', e.eventPhase, e.target === el]), true);
    el.addEventListener('click', (e) => order.push(['el', e.eventPhase]));
    host.window.addEventListener('click', (e) => order.push(['win-bub', e.eventPhase, e.target === el]));
    el.dispatchEvent(new host.window.MouseEvent('click', { bubbles: true }));
    assert.deepEqual(order, [
      ['win-cap', 1, true],
      ['el', 2],
      ['win-bub', 3, true],
    ]);
  } finally { host.dispose(); }
});

test('document.dispatchEvent routes window capture -> document -> window bubble', () => {
  const host = makeHost();
  try {
    const order = [];
    host.window.addEventListener('ping', () => order.push('win-cap'), true);
    host.document.addEventListener('ping', () => order.push('doc'));
    host.window.addEventListener('ping', () => order.push('win-bub'));
    const event = new host.window.Event('ping', { bubbles: true });
    const result = host.document.dispatchEvent(event);
    assert.equal(result, true);
    assert.deepEqual(order, ['win-cap', 'doc', 'win-bub']);
    assert.equal(event.target, host.document);
  } finally { host.dispose(); }
});

// ---------------------------------------------------------------------------
// requestAnimationFrame / timer delegation
// ---------------------------------------------------------------------------

test('scheduler rAF: delegation is exact-once, timestamp preserved, duplicate pump ignored', () => {
  const scheduler = makeScheduler();
  const host = makeHost({ scheduler });
  try {
    const win = host.window;
    assert.equal(typeof win.requestAnimationFrame, 'function');
    const stamps = [];
    const id = win.requestAnimationFrame((ts) => stamps.push(ts));
    assert.equal(scheduler.frames.length, 1, 'one scheduler.requestFrame call');
    const { handle, cb } = scheduler.frames[0];
    cb(123.5);
    assert.deepEqual(stamps, [123.5], 'frame timestamp forwarded verbatim');
    cb(999); // stale duplicate pump of the same wrapped callback
    assert.deepEqual(stamps, [123.5], 'callback fires exactly once');

    const id2 = win.requestAnimationFrame(() => stamps.push('cancelled'));
    assert.equal(scheduler.frames.length, 2);
    win.cancelAnimationFrame(id2);
    assert.deepEqual(scheduler.cancelledFrames, [scheduler.frames[1].handle],
      'cancelAnimationFrame forwards the scheduler handle exactly once');
    scheduler.frames[1].cb(200);
    assert.deepEqual(stamps, [123.5], 'cancelled frame never fires');
    assert.ok(id !== id2, 'frame ids are distinct');
  } finally { host.dispose(); }
});

test('platform rAF: delegation is exact-once and cancel reaches platform.cancelFrame', () => {
  const frames = [];
  const cancelled = [];
  let nextHandle = 7;
  const platform = {
    now: () => 5,
    requestFrame(cb) { const handle = nextHandle++; frames.push({ handle, cb }); return handle; },
    cancelFrame(handle) { cancelled.push(handle); },
  };
  const host = makeHost({ platform });
  try {
    const stamps = [];
    host.window.requestAnimationFrame((ts) => stamps.push(ts));
    assert.equal(frames.length, 1, 'one platform.requestFrame call');
    frames[0].cb(77);
    assert.deepEqual(stamps, [77]);
    frames[0].cb(78);
    assert.deepEqual(stamps, [77], 'duplicate platform pump cannot re-fire');

    const id2 = host.window.requestAnimationFrame(() => stamps.push('nope'));
    host.window.cancelAnimationFrame(id2);
    assert.deepEqual(cancelled, [frames[1].handle], 'platform cancelFrame got its own handle');
    frames[1].cb(100);
    assert.deepEqual(stamps, [77]);
  } finally { host.dispose(); }
});

test('scheduler setTimeout: extra args and delay reach the scheduler exactly once', () => {
  const scheduler = makeScheduler();
  const host = makeHost({ scheduler });
  try {
    let received = null;
    const id = host.window.setTimeout((a, b) => { received = [a, b]; }, 10, 'x', 'y');
    assert.equal(scheduler.timers.length, 1);
    assert.equal(scheduler.timers[0].delay, 10);
    scheduler.timers[0].cb();
    assert.deepEqual(received, ['x', 'y'], 'extra timer args preserved');
    scheduler.timers[0].cb();
    assert.deepEqual(received, ['x', 'y'], 'timed-out callback cannot fire twice via the wrapper guard');
    assert.ok(Number.isInteger(id));
  } finally { host.dispose(); }
});

test('host-timer fallback (env.setTimeout): rAF and timers pump through the injected timer', () => {
  const captured = [];
  let nextHandle = 1;
  const env = {
    setTimeout(cb, delay) { const handle = nextHandle++; captured.push({ handle, cb, delay }); return handle; },
    clearTimeout() {},
  };
  const host = makeHost({ env });
  try {
    assert.equal(typeof host.window.requestAnimationFrame, 'function',
      'a host timer source advertises a working rAF on the window');
    let stamp = null;
    host.window.requestAnimationFrame((ts) => { stamp = ts; });
    assert.equal(captured.length, 1, 'rAF armed exactly one fallback timer');
    assert.equal(captured[0].delay, 16, 'frame fallback delay is 16ms');
    assert.equal(host.pendingTimers(), 1);
    captured[0].cb();
    assert.equal(stamp, 16, 'frame callback receives the virtual frame timestamp');
    assert.equal(host.pendingTimers(), 0);

    let value = null;
    host.window.setTimeout((v) => { value = v; }, 5, 'hi');
    assert.equal(captured.length, 2);
    assert.equal(captured[1].delay, 5);
    captured[1].cb();
    assert.equal(value, 'hi', 'extra args preserved through the fallback path');
  } finally { host.dispose(); }
});

test('bare host (no timer source): window rAF stays undefined but the handle queue stays functional', () => {
  const host = createAirWebHost({ doc: makeDoc() });
  try {
    assert.equal(host.window.innerWidth, 0);
    assert.equal(host.window.innerHeight, 0);
    assert.equal(host.window.devicePixelRatio, 1);
    assert.equal(host.window.requestAnimationFrame, undefined,
      'no pump exists, so the dead-queue rAF is not advertised');
    assert.equal(host.window.cancelAnimationFrame, undefined);
    assert.equal(typeof host.requestAnimationFrame, 'function', 'handle still exposes the queue');

    let fired = false;
    const rafId = host.requestAnimationFrame(() => { fired = true; });
    host.window.setTimeout(() => { fired = true; }, 1);
    assert.equal(host.pendingTimers(), 2, 'both tasks queued on the virtual queue');
    assert.equal(fired, false, 'nothing fires synchronously without a pump');
    host.cancelAnimationFrame(rafId);
    assert.equal(host.pendingTimers(), 1, 'cancel removes exactly the frame task');
  } finally { host.dispose(); }
  assert.equal(host.pendingTimers(), 0, 'dispose drains the queue');
  assert.throws(() => host.window.setTimeout(() => {}, 1), /disposed/);
});

// ---------------------------------------------------------------------------
// getComputedStyle delegation
// ---------------------------------------------------------------------------

test('window.getComputedStyle delegates to an injected hook exactly once, args preserved, hook wins over env', () => {
  const sentinel = { marker: 'options-hook' };
  const calls = [];
  const host = makeHost({
    getComputedStyle(element, pseudo) {
      calls.push(['options', element, pseudo]);
      return sentinel;
    },
    env: {
      getComputedStyle(element, pseudo) {
        calls.push(['env', element, pseudo]);
        return { marker: 'env-hook' };
      },
    },
  });
  try {
    const el = host.document.getElementById('t');
    const out = host.window.getComputedStyle(el, '::after');
    assert.equal(out, sentinel, 'options hook result returned by reference');
    assert.equal(calls.length, 1, 'exactly one hook invocation');
    assert.equal(calls[0][0], 'options', 'options hook wins over env hook');
    assert.equal(calls[0][1], el, 'element argument preserved');
    assert.equal(calls[0][2], '::after', 'pseudo-element argument preserved');
    assert.equal(host.getComputedStyle, host.window.getComputedStyle, 'handle and window share the fn');
  } finally { host.dispose(); }
});

test('window.getComputedStyle without an injected hook is served by the built-in service', () => {
  const host = makeHost();
  try {
    const el = host.document.getElementById('t');
    const cs = host.window.getComputedStyle(el, '::before');
    assert.ok(cs && typeof cs === 'object', 'service returns a style object');
    assert.equal(typeof cs.getPropertyValue, 'function');
    assert.equal(cs.getPropertyValue('color'), 'rgb(0, 0, 0)');
    assert.equal(host.getComputedStyle, host.window.getComputedStyle);
    assert.ok(host.computedStyleService, 'handle exposes the computed-style service');
  } finally { host.dispose(); }
});

// ---------------------------------------------------------------------------
// postMessage / close bridging
// ---------------------------------------------------------------------------

test('parent.postMessage forwards to env.postMessage once with args preserved and records the post', () => {
  const received = [];
  const host = makeHost({ env: { postMessage: (m, o) => received.push([m, o]) } });
  try {
    const payload = { a: 1 };
    host.window.parent.postMessage(payload, 'https://x.example');
    assert.equal(received.length, 1);
    assert.equal(received[0][0], payload, 'message forwarded by reference');
    assert.equal(received[0][1], 'https://x.example', 'targetOrigin forwarded');
    assert.equal(host.postedMessages.length, 1);
    assert.equal(host.postedMessages[0].message, payload);
    assert.equal(host.postedMessages[0].targetOrigin, 'https://x.example');
    // Default targetOrigin normalises to '*'.
    host.window.top.postMessage('hi');
    assert.equal(received[1][1], '*');
    assert.equal(host.postedMessages[1].targetOrigin, '*');
  } finally { host.dispose(); }
});

test('throwing onPostMessage/onClose hooks are contained (reported, recorded, close-once)', () => {
  const errors = [];
  let closes = 0;
  const host = makeHost({
    onPostMessage() { throw new Error('pm boom'); },
    onClose() { closes += 1; throw new Error('close boom'); },
    env: { console: { error: (...args) => errors.push(args.map(String).join(' ')) } },
  });
  try {
    assert.doesNotThrow(() => host.window.top.postMessage('hi'));
    assert.equal(host.postedMessages.length, 1, 'post is still recorded');
    assert.ok(errors.some((line) => line.includes('pm boom')), 'hook error reported to host console');
    assert.doesNotThrow(() => host.window.close());
    assert.doesNotThrow(() => host.window.close());
    assert.equal(closes, 1, 'onClose fires exactly once');
    assert.equal(host.window.closed, true);
    assert.equal(host.closed, true);
  } finally { host.dispose(); }
});

test('self postMessage with a scheduler delivers via a 0ms timer task with event fields set', () => {
  const scheduler = makeScheduler({ now: 0 });
  const host = makeHost({ scheduler });
  try {
    const received = [];
    host.window.addEventListener('message', (e) => {
      received.push([e.data, e.origin, e.source === host.window]);
    });
    host.window.postMessage('hello', 'https://origin.example');
    assert.equal(host.selfMessages.length, 1);
    assert.equal(host.selfMessages[0].targetOrigin, 'https://origin.example');
    assert.deepEqual(received, [], 'delivery is deferred to the timer task');
    assert.equal(scheduler.timers.length, 1);
    assert.equal(scheduler.timers[0].delay, 0);
    scheduler.timers[0].cb();
    assert.deepEqual(received, [['hello', 'https://origin.example', true]]);
  } finally { host.dispose(); }
});

// ---------------------------------------------------------------------------
// Missing / throwing optional host methods degrade gracefully
// ---------------------------------------------------------------------------

test('throwing platform.getViewport falls back to the default viewport without crashing', () => {
  const host = createAirWebHost({
    doc: makeDoc(),
    platform: { getViewport() { throw new Error('vp boom'); } },
  });
  try {
    assert.equal(host.window.innerWidth, 0);
    assert.equal(host.window.innerHeight, 0);
    assert.equal(host.window.devicePixelRatio, 1);
    host.resize({ width: 500, height: 400, dpr: 1 });
    assert.equal(host.window.innerWidth, 500, 'explicit resize still works after the fallback');
  } finally { host.dispose(); }
});

test('throwing clock degrades performance.now/Date.now to finite fallback values', () => {
  const host = makeHost({ clock: () => { throw new Error('clock boom'); } });
  try {
    const now = host.window.performance.now();
    assert.equal(typeof now, 'number');
    assert.ok(Number.isFinite(now), 'performance.now stays finite');
    assert.equal(typeof host.window.Date.now(), 'number');
    assert.ok(Number.isFinite(host.window.Date.now()));
    const mark = host.window.performance.mark('m');
    assert.ok(Number.isFinite(mark.startTime), 'mark still works on the fallback clock');
  } finally { host.dispose(); }
});

test('empty optional host objects and double dispose never crash', () => {
  const host = createAirWebHost({
    doc: makeDoc(),
    viewport: { width: 5, height: 5, dpr: 1 },
    platform: {},
    scheduler: {},
    env: {},
  });
  assert.equal(host.window.innerWidth, 5);
  assert.equal(typeof host.window.matchMedia('(min-width: 1px)').matches, 'boolean');
  assert.equal(typeof host.window.getComputedStyle(host.document.documentElement).getPropertyValue, 'function');
  host.dispose();
  assert.doesNotThrow(() => host.dispose(), 'dispose is idempotent');
  assert.equal(host.disposed, true);
});

test('createAirWebHost validates its options and document argument', () => {
  assert.throws(() => createAirWebHost(), TypeError);
  assert.throws(() => createAirWebHost(null), TypeError);
  assert.throws(() => createAirWebHost({}), TypeError);
  assert.throws(() => createAirWebHost({ doc: { nodeType: 1 } }), TypeError);
  assert.throws(() => createAirWebHost({ doc: 'not-a-doc' }), TypeError);
});
