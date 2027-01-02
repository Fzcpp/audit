import test from 'node:test';
import assert from 'node:assert/strict';

import { bindWindowEventTarget } from '../../src/air-webhost/events.mjs';
import { VEvent, EVENT_PHASE } from '../../src/air-vnode/events.mjs';
import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';

function makeWindow() {
  const win = {};
  bindWindowEventTarget(win);
  return win;
}

function clickEvent() {
  return new VEvent('click', { bubbles: true, cancelable: true });
}

test('window on* assignment replaces the previous on* handler instead of stacking', () => {
  const win = makeWindow();
  const log = [];
  win.onclick = () => log.push('first');
  win.onclick = () => log.push('second');
  win.dispatchEvent(clickEvent());
  assert.deepEqual(log, ['second']);
});

test('window on* reassigning the same function twice still calls it once per event', () => {
  const win = makeWindow();
  let calls = 0;
  const handler = () => { calls += 1; };
  win.onclick = handler;
  win.onclick = handler;
  win.dispatchEvent(clickEvent());
  assert.equal(calls, 1);
  assert.equal(win.onclick, handler);
});

test('window on* replacement is in place: interleaved registration order is preserved', () => {
  // Same contract as element IDL handlers (air-vnode): the on* record keeps
  // its original position in the listener list when reassigned.
  const win = makeWindow();
  const log = [];
  win.addEventListener('click', () => log.push('add1'));
  win.onclick = () => log.push('on-old');
  win.addEventListener('click', () => log.push('add2'));
  win.onclick = () => log.push('on-new');
  win.dispatchEvent(clickEvent());
  assert.deepEqual(log, ['add1', 'on-new', 'add2']);
});

test('window on* handler set after addEventListener runs after it', () => {
  const win = makeWindow();
  const log = [];
  win.addEventListener('click', () => log.push('add'));
  win.onclick = () => log.push('onhandler');
  win.dispatchEvent(clickEvent());
  assert.deepEqual(log, ['add', 'onhandler']);
});

test('window on* handler set before addEventListener runs before it', () => {
  const win = makeWindow();
  const log = [];
  win.onclick = () => log.push('onhandler');
  win.addEventListener('click', () => log.push('add'));
  win.dispatchEvent(clickEvent());
  assert.deepEqual(log, ['onhandler', 'add']);
});

test('window on* = null clears only the on* slot, addEventListener listeners still fire', () => {
  const win = makeWindow();
  const log = [];
  win.addEventListener('click', () => log.push('add'));
  win.onclick = () => log.push('onhandler');
  win.onclick = null;
  assert.equal(win.onclick, null);
  win.dispatchEvent(clickEvent());
  assert.deepEqual(log, ['add']);
  // After a reset to null, a fresh assignment fills the single slot again.
  win.onclick = () => log.push('on-new');
  win.dispatchEvent(clickEvent());
  assert.deepEqual(log, ['add', 'add', 'on-new']);
});

test('window on* non-callable assignment never throws, clears the slot and does not fire', () => {
  const win = makeWindow();
  const log = [];
  win.onclick = () => log.push('onhandler');
  for (const value of ['"code"', 42, true, {}, undefined]) {
    assert.doesNotThrow(() => { win.onclick = value; }, `assign ${String(value)}`);
    assert.equal(win.onclick, null, `slot cleared for ${String(value)}`);
    win.dispatchEvent(clickEvent());
    assert.deepEqual(log, [], `no handler fires after assigning ${String(value)}`);
  }
});

test('window removeEventListener removes only the matching addEventListener callback', () => {
  const win = makeWindow();
  const log = [];
  const added = () => log.push('added');
  const other = () => log.push('other');
  win.addEventListener('click', added);
  win.addEventListener('click', other);
  win.onclick = () => log.push('onhandler');
  win.removeEventListener('click', added);
  win.dispatchEvent(clickEvent());
  assert.deepEqual(log, ['other', 'onhandler']);
});

test('window removeEventListener with the on* function does not clear the on* slot', () => {
  const win = makeWindow();
  const log = [];
  const handler = () => log.push('onhandler');
  win.onclick = handler;
  win.removeEventListener('click', handler);
  assert.equal(win.onclick, handler);
  win.dispatchEvent(clickEvent());
  assert.deepEqual(log, ['onhandler']);
});

test('window removeEventListener with a different capture flag does not remove the listener', () => {
  const win = makeWindow();
  const log = [];
  const added = () => log.push('added');
  win.addEventListener('click', added);
  win.removeEventListener('click', added, true);
  win.dispatchEvent(clickEvent());
  assert.deepEqual(log, ['added']);
  win.removeEventListener('click', added, false);
  win.dispatchEvent(clickEvent());
  assert.deepEqual(log, ['added']);
});

test('window on* handler receives the event object with this bound to the window', () => {
  const win = makeWindow();
  const seen = [];
  const event = clickEvent();
  win.onclick = function handler(received) {
    seen.push({
      thisIsWindow: this === win,
      sameEvent: received === event,
      type: received.type,
      currentIsWindow: received.currentTarget === win,
      targetIsWindow: received.target === win,
    });
  };
  win.dispatchEvent(event);
  assert.deepEqual(seen, [{
    thisIsWindow: true,
    sameEvent: true,
    type: 'click',
    currentIsWindow: true,
    targetIsWindow: true,
  }]);
  // currentTarget is restored after dispatch.
  assert.equal(event.currentTarget, null);
});

test('window on* handler returning false prevents default like an element handler', () => {
  const win = makeWindow();
  win.onclick = () => false;
  const event = clickEvent();
  assert.equal(win.dispatchEvent(event), false);
  assert.equal(event.defaultPrevented, true);
});

test('window on* handler that merely reads this does not crash in strict mode dispatch', () => {
  const win = makeWindow();
  let thisValue = null;
  win.onkeydown = function handler() { thisValue = this; };
  win.dispatchEvent(new VEvent('keydown'));
  assert.equal(thisValue, win);
});

test('window exposes IDL on* properties for game-level event types', () => {
  const win = makeWindow();
  const props = [
    'onresize', 'onload', 'onkeydown', 'onkeyup', 'onclick', 'onblur',
    'onfocus', 'onvisibilitychange', 'onmousedown', 'onmousemove',
    'onmouseup', 'onpointermove', 'onerror', 'onmessage', 'onpopstate',
    'onhashchange',
  ];
  for (const prop of props) {
    assert.equal(prop in win, true, `${prop} exists`);
    assert.equal(win[prop], null, `${prop} defaults to null`);
  }
});

test('window direct dispatchEvent delivers lifecycle on* slots exactly once with AT_TARGET context', () => {
  const lifecycleTypes = ['resize', 'load', 'hashchange', 'popstate', 'message', 'error'];
  for (const type of lifecycleTypes) {
    for (const onFirst of [true, false]) {
      const win = makeWindow();
      const log = [];
      const listener = function (event) {
        log.push(['add', event.currentTarget === win, event.eventPhase]);
      };
      const handler = function (event) {
        log.push(['on', this === win, event.currentTarget === win, event.eventPhase, event.target === win]);
      };
      if (onFirst) {
        win[`on${type}`] = handler;
        win.addEventListener(type, listener);
      } else {
        win.addEventListener(type, listener);
        win[`on${type}`] = handler;
      }
      const event = new VEvent(type, { bubbles: false, cancelable: true });
      assert.equal(win.dispatchEvent(event), true, `${type} dispatch returns true`);
      const expectedOrder = onFirst ? ['on', 'add'] : ['add', 'on'];
      const [first, second] = log;
      assert.deepEqual(log.map((entry) => entry[0]), expectedOrder, `${type} order (onFirst=${onFirst})`);
      const onEntry = first[0] === 'on' ? first : second;
      const addEntry = first[0] === 'add' ? first : second;
      assert.deepEqual(onEntry, ['on', true, true, EVENT_PHASE.AT_TARGET, true], `${type} on* context`);
      assert.deepEqual(addEntry, ['add', true, EVENT_PHASE.AT_TARGET], `${type} add context`);
      assert.equal(log.length, 2, `${type} fires once each, no duplicates`);
      assert.equal(event.currentTarget, null, `${type} currentTarget restored`);
      assert.equal(event.eventPhase, EVENT_PHASE.NONE, `${type} eventPhase restored`);
    }
  }
});

test('host window direct dispatchEvent delivers onerror/onresize on ErrorEvent and Event objects', () => {
  const doc = buildDocumentFromHtml('<html><body></body></html>');
  const host = createAirWebHost({ doc, viewport: { width: 800, height: 600, dpr: 1 } });
  const win = host.window;
  try {
    const errors = [];
    win.addEventListener('error', (event) => errors.push(['add-error', event.message]));
    win.onerror = function handler(event) {
      errors.push(['onerror', this === win, event.type, event.message, event.currentTarget === win]);
    };
    const errorEvent = new win.ErrorEvent('error', { message: 'boom', cancelable: true });
    win.dispatchEvent(errorEvent);
    assert.deepEqual(errors, [
      ['add-error', 'boom'],
      ['onerror', true, 'error', 'boom', true],
    ]);

    const resizeLog = [];
    win.onresize = () => resizeLog.push('onresize');
    win.addEventListener('resize', () => resizeLog.push('add-resize'));
    win.dispatchEvent(new win.Event('resize'));
    assert.deepEqual(resizeLog, ['onresize', 'add-resize']);
  } finally {
    host.dispose();
  }
});

test('window lifecycle on* respects replacement, null clearing and stopImmediatePropagation on dispatchEvent', () => {
  const win = makeWindow();
  const log = [];
  win.onresize = () => log.push('old');
  win.onresize = () => log.push('new');
  win.addEventListener('resize', () => log.push('add'));
  win.dispatchEvent(new VEvent('resize'));
  assert.deepEqual(log, ['new', 'add']);

  win.onresize = null;
  win.dispatchEvent(new VEvent('resize'));
  assert.deepEqual(log, ['new', 'add', 'add']);

  win.addEventListener('load', (event) => {
    log.push('load-stop');
    event.stopImmediatePropagation();
  }, { capture: true });
  win.onload = () => log.push('load-slot');
  win.dispatchEvent(new VEvent('load'));
  assert.deepEqual(log, ['new', 'add', 'add', 'load-stop']);
});

test('window on* IDL handler properties are non-enumerable like WebIDL prototype attributes', () => {
  const win = makeWindow();
  const installed = Object.getOwnPropertyNames(win).filter((name) => name.startsWith('on'));
  assert.ok(installed.length > 100, `expected on* accessors installed, got ${installed.length}`);
  for (const prop of ['onresize', 'onload', 'onclick', 'onkeydown', 'onkeyup', 'onblur', 'onfocus', 'onvisibilitychange', ...installed]) {
    const desc = Object.getOwnPropertyDescriptor(win, prop);
    assert.ok(desc, `${prop} is an own property`);
    assert.equal(desc.enumerable, false, `${prop} descriptor.enumerable is false`);
    assert.equal(desc.configurable, true, `${prop} descriptor.configurable is true`);
    assert.equal(typeof desc.get, 'function', `${prop} has getter`);
    assert.equal(typeof desc.set, 'function', `${prop} has setter`);
  }
  for (const key of Object.keys(win)) {
    assert.equal(key.startsWith('on'), false, `Object.keys(win) must not enumerate on* (${key})`);
  }
  const forInKeys = [];
  for (const key in win) forInKeys.push(key);
  for (const key of forInKeys) {
    assert.equal(key.startsWith('on'), false, `for-in over win must not enumerate on* (${key})`);
  }
  assert.equal('onresize' in win, true);
  assert.equal(win.onresize, null);
});

test('window onkeydown/onkeyup receive KeyboardEvent-shaped events passed to dispatchEvent', () => {
  const win = makeWindow();
  const log = [];
  win.onkeydown = function handler(event) { log.push(['down', this === win, event.key]); };
  win.onkeyup = function handler(event) { log.push(['up', this === win, event.key]); };
  const down = new VEvent('keydown');
  down.key = 'a';
  const up = new VEvent('keyup');
  up.key = 'a';
  win.dispatchEvent(down);
  win.dispatchEvent(up);
  assert.deepEqual(log, [['down', true, 'a'], ['up', true, 'a']]);
});

test('window on* slots for different types are independent', () => {
  const win = makeWindow();
  const log = [];
  win.onclick = () => log.push('click');
  win.onkeydown = () => log.push('keydown');
  win.onkeydown = null;
  win.dispatchEvent(clickEvent());
  win.dispatchEvent(new VEvent('keydown'));
  assert.deepEqual(log, ['click']);
  assert.equal(typeof win.onclick, 'function');
  assert.equal(win.onkeydown, null);
});

test('host window: on* replacement, null and listener coexistence hold end to end', () => {
  const doc = buildDocumentFromHtml('<html><body></body></html>');
  const host = createAirWebHost({ doc, viewport: { width: 800, height: 600, dpr: 1 } });
  const win = host.window;
  try {
    const log = [];
    win.addEventListener('click', () => log.push('add'));
    win.onclick = () => log.push('on-old');
    win.onclick = function handler() { log.push(['on-new', this === win]); };
    win.dispatchEvent(clickEvent());
    assert.deepEqual(log, ['add', ['on-new', true]]);
    win.onclick = null;
    win.dispatchEvent(clickEvent());
    assert.deepEqual(log, ['add', ['on-new', true], 'add']);
    win.onclick = 'not-a-function';
    assert.equal(win.onclick, null);
  } finally {
    host.dispose();
  }
});

test('host window: host.resize delivers onresize and listeners in registration order with AT_TARGET context', () => {
  const doc = buildDocumentFromHtml('<html><body></body></html>');
  const host = createAirWebHost({ doc, viewport: { width: 800, height: 600, dpr: 1 } });
  const win = host.window;
  try {
    const log = [];
    const handler = function (event) {
      log.push(['onresize', this === win, event.currentTarget === win, event.eventPhase]);
    };
    // Handler assigned BEFORE addEventListener must run before it.
    win.onresize = handler;
    win.addEventListener('resize', (event) => log.push(['listener', event.currentTarget === win, event.eventPhase]));
    host.resize({ width: 1024, height: 768, dpr: 1 });
    assert.deepEqual(log, [
      ['onresize', true, true, EVENT_PHASE.AT_TARGET],
      ['listener', true, EVENT_PHASE.AT_TARGET],
    ]);
    // After host.resize completes, the getter returns the original handler again.
    assert.equal(win.onresize, handler);

    // Reassignment replaces in place and keeps the slot ahead of 'listener'.
    log.length = 0;
    win.onresize = () => log.push('replacement');
    host.resize({ width: 1280, height: 720, dpr: 1 });
    assert.deepEqual(log, ['replacement', ['listener', true, EVENT_PHASE.AT_TARGET]]);

    // Handler assigned AFTER addEventListener runs after it.
    const log2 = [];
    const host2Doc = buildDocumentFromHtml('<html><body></body></html>');
    const host2 = createAirWebHost({ doc: host2Doc, viewport: { width: 800, height: 600, dpr: 1 } });
    try {
      const w2 = host2.window;
      w2.addEventListener('resize', () => log2.push('listener'));
      w2.onresize = () => log2.push('onresize');
      host2.resize({ width: 900, height: 700, dpr: 1 });
      assert.deepEqual(log2, ['listener', 'onresize']);
    } finally {
      host2.dispose();
    }
  } finally {
    host.dispose();
  }
});

test('host window: stopImmediatePropagation in addEventListener stops onresize on host.resize', () => {
  const doc = buildDocumentFromHtml('<html><body></body></html>');
  const host = createAirWebHost({ doc, viewport: { width: 800, height: 600, dpr: 1 } });
  const win = host.window;
  try {
    const log = [];
    win.addEventListener('resize', (event) => {
      log.push('first-listener');
      event.stopImmediatePropagation();
    });
    win.onresize = () => log.push('onresize-should-not-run');
    win.addEventListener('resize', () => log.push('second-listener'));
    host.resize({ width: 1000, height: 800, dpr: 1 });
    assert.deepEqual(log, ['first-listener']);
    assert.equal(typeof win.onresize, 'function', 'slot itself is not cleared by stopImmediatePropagation');
  } finally {
    host.dispose();
  }
});

test('host window: throwing onresize during host.resize runs once and is reported to host console', () => {
  const errors = [];
  const doc = buildDocumentFromHtml('<html><body></body></html>');
  const host = createAirWebHost({
    doc,
    viewport: { width: 800, height: 600, dpr: 1 },
    env: { console: { error: (...args) => errors.push(args) } },
  });
  const win = host.window;
  try {
    let calls = 0;
    win.onresize = () => { calls += 1; throw new Error('onresize boom'); };
    assert.doesNotThrow(() => host.resize({ width: 1024, height: 768, dpr: 1 }));
    assert.equal(calls, 1, 'throwing onresize must not be invoked a second time by host');
    assert.ok(
      errors.some((args) => args.some((v) => v && v.message === 'onresize boom')),
      'host console received the onresize error',
    );
  } finally {
    host.dispose();
  }
});

test('host window: runScripts onload and load listeners fire in registration order with AT_TARGET context', async () => {
  const doc = buildDocumentFromHtml('<html><body><script>window.__ran = 1;</script></body></html>');
  const host = createAirWebHost({
    doc,
    viewport: { width: 800, height: 600, dpr: 1 },
    baseUrl: 'https://example.com/index.html',
    evaluator: () => {},
  });
  const win = host.window;
  try {
    const log = [];
    const onloadHandler = function (event) {
      log.push(['onload', this === win, event.currentTarget === win, event.eventPhase]);
    };
    win.onload = onloadHandler;
    win.addEventListener('load', (event) => log.push(['listener', event.currentTarget === win, event.eventPhase]));
    await host.runScripts();
    assert.deepEqual(log, [
      ['onload', true, true, EVENT_PHASE.AT_TARGET],
      ['listener', true, EVENT_PHASE.AT_TARGET],
    ]);
    assert.equal(win.onload, onloadHandler);
  } finally {
    host.dispose();
  }
});

test('host window: onload throwing during runScripts is captured once as an onload phase error', async () => {
  const doc = buildDocumentFromHtml('<html><body></body></html>');
  const host = createAirWebHost({
    doc,
    viewport: { width: 800, height: 600, dpr: 1 },
    baseUrl: 'https://example.com/index.html',
    evaluator: () => {},
  });
  const win = host.window;
  try {
    let calls = 0;
    win.onload = () => { calls += 1; throw new Error('onload boom via followup'); };
    const summary = await host.runScripts();
    assert.equal(calls, 1);
    assert.equal(summary.failed, 0, 'onload failure is reported as lifecycle error, not script failure');
    assert.equal(host.errors.length, 1);
    assert.equal(host.errors[0].phase, 'onload');
    assert.equal(host.errors[0].message, 'onload boom via followup');
  } finally {
    host.dispose();
  }
});

test('host window: postMessage and location.hash deliver onmessage/onhashchange in registration order', async () => {
  const doc = buildDocumentFromHtml('<html><body></body></html>');
  const host = createAirWebHost({
    doc,
    viewport: { width: 800, height: 600, dpr: 1 },
    baseUrl: 'https://example.com/index.html',
  });
  const win = host.window;
  try {
    const msgLog = [];
    win.onmessage = function (event) {
      msgLog.push(['onmessage', this === win, event.currentTarget === win, event.eventPhase, event.data]);
    };
    win.addEventListener('message', (event) => msgLog.push(['listener', event.data]));
    win.postMessage('ping', '*');
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(msgLog, [
      ['onmessage', true, true, EVENT_PHASE.AT_TARGET, 'ping'],
      ['listener', 'ping'],
    ]);

    const hashLog = [];
    win.onhashchange = function (event) {
      hashLog.push(['onhashchange', this === win, event.currentTarget === win, event.eventPhase, event.newURL]);
    };
    win.addEventListener('hashchange', (event) => hashLog.push(['listener', event.newURL]));
    win.location.hash = '#next';
    assert.deepEqual(hashLog, [
      ['onhashchange', true, true, EVENT_PHASE.AT_TARGET, 'https://example.com/index.html#next'],
      ['listener', 'https://example.com/index.html#next'],
    ]);
  } finally {
    host.dispose();
  }
});

test('window lifecycle on* only defers to host code notifyInitialResize, never user functions of the same name', () => {
  const win = makeWindow();
  const log = [];
  win.onresize = () => log.push('onresize');
  function notifyInitialResize() {
    win.dispatchEvent(new VEvent('resize'));
  }
  notifyInitialResize();
  assert.deepEqual(log, ['onresize']);
});

test('host window: lifecycle on* fires on window bubble phase when a bubbling event comes from an element', () => {
  const doc = buildDocumentFromHtml('<html><body><div id="target"></div></body></html>');
  const host = createAirWebHost({ doc, viewport: { width: 800, height: 600, dpr: 1 } });
  const win = host.window;
  try {
    const el = host.document.getElementById('target');
    const log = [];
    win.addEventListener('resize', (event) => log.push(['capture', event.eventPhase, event.target === el]), true);
    win.addEventListener('resize', (event) => log.push(['bubble', event.eventPhase, event.target === el]));
    win.onresize = function handler(event) {
      log.push(['onresize', this === win, event.eventPhase, event.target === el]);
    };
    el.dispatchEvent(new VEvent('resize', { bubbles: true }));
    assert.deepEqual(log, [
      ['capture', EVENT_PHASE.CAPTURING_PHASE, true],
      ['bubble', EVENT_PHASE.BUBBLING_PHASE, true],
      ['onresize', true, EVENT_PHASE.BUBBLING_PHASE, true],
    ]);
  } finally {
    host.dispose();
  }
});

test('window on* accepts EventListener-style { handleEvent } objects and removeEventListener never removes them', () => {
  const win = makeWindow();
  const calls = [];
  const listenerObj = {
    handleEvent(event) {
      calls.push([this === listenerObj, event.type, event.currentTarget === win]);
    },
  };
  win.onvisibilitychange = listenerObj;
  assert.equal(win.onvisibilitychange, listenerObj);
  win.removeEventListener('visibilitychange', listenerObj);
  win.dispatchEvent(new VEvent('visibilitychange'));
  assert.deepEqual(calls, [[true, 'visibilitychange', true]]);
});

test('returned host helper: same-event follow-up is a no-op and the getter then returns the original handler', () => {
  const listenerErrors = [];
  const win = {};
  const api = bindWindowEventTarget(win, {
    onListenerError: (err) => listenerErrors.push(err.message),
  });
  let calls = 0;
  const handler = () => { calls += 1; };
  win.onresize = handler;
  win.addEventListener('resize', () => {});
  const event = new VEvent('resize');
  api.dispatchEvent(event);
  assert.equal(calls, 1, 'slot ran once from the table');
  assert.deepEqual(listenerErrors, []);
  // Immediately after the host dispatch, the getter hands out a stand-in.
  const standIn = win.onresize;
  assert.equal(typeof standIn, 'function');
  assert.notEqual(standIn, handler);
  // Host follow-up with the very same event object is a no-op, not a re-run.
  standIn.call(win, event);
  assert.equal(calls, 1, 'same-event follow-up must not re-invoke the slot');
  // After consumption the getter returns the original handler plainly.
  assert.equal(win.onresize, handler);
  // Calling the getter value with a *different* event runs the slot plainly.
  win.onresize.call(win, new VEvent('resize'));
  assert.equal(calls, 2, 'unrelated-event call runs the current slot');
});

test('returned host helper: throwing slot with host onListenerError hook replays its error once to the same-event follow-up, never to onListenerError', () => {
  const listenerErrors = [];
  const win = {};
  const api = bindWindowEventTarget(win, {
    onListenerError: (err) => listenerErrors.push(err.message),
  });
  let calls = 0;
  const handler = () => { calls += 1; throw new Error('resize boom'); };
  win.onresize = handler;
  const event = new VEvent('resize');
  assert.doesNotThrow(() => api.dispatchEvent(event));
  assert.equal(calls, 1);
  assert.deepEqual(listenerErrors, [], 'host path must not report the slot error via onListenerError');
  assert.throws(() => win.onresize.call(win, event), /resize boom/);
  assert.equal(calls, 1, 'replayed error must not re-invoke the slot');
  // The stale error is gone after consumption: a fresh call runs the slot.
  assert.equal(win.onresize, handler);
  assert.throws(() => win.onresize.call(win, new VEvent('resize')), /resize boom/);
  assert.equal(calls, 2, 'fresh call after consumption invokes the slot again');
});

test('public win.dispatchEvent: throwing on* slot reports via onListenerError and the getter stays the original handler', () => {
  const listenerErrors = [];
  const win = {};
  bindWindowEventTarget(win, {
    onListenerError: (err) => listenerErrors.push(err.message),
  });
  let calls = 0;
  const handler = () => { calls += 1; throw new Error('public boom'); };
  win.onresize = handler;
  const event = new VEvent('resize');
  win.dispatchEvent(event);
  assert.equal(calls, 1);
  assert.deepEqual(listenerErrors, ['public boom']);
  // The getter briefly returns a reported stand-in (so a host follow-up with
  // this exact event cannot re-run the slot), but calling it with this event
  // is a no-op rather than a rethrow, and consumption restores the handler.
  const standIn = win.onresize;
  assert.notEqual(standIn, handler);
  assert.doesNotThrow(() => standIn.call(win, event));
  assert.equal(calls, 1);
  assert.equal(win.onresize, handler, 'consumed stand-in restores the original handler');
});

test('nested public dispatch inside a host resize listener still runs the slot for the nested event exactly once', () => {
  for (const onFirst of [true, false]) {
    const win = {};
    const api = bindWindowEventTarget(win);
    const log = [];
    let nestedDone = false;
    const handler = () => log.push('onresize');
    const listener = () => {
      log.push('listener');
      if (!nestedDone) {
        nestedDone = true;
        win.dispatchEvent(new VEvent('resize'));
      }
    };
    if (onFirst) {
      win.onresize = handler;
      win.addEventListener('resize', listener);
    } else {
      win.addEventListener('resize', listener);
      win.onresize = handler;
    }
    const outer = new VEvent('resize');
    api.dispatchEvent(outer);
    // Outer slot ran in the table; nested public dispatch of a *different*
    // event object ran it again for that event. No more, no fewer.
    const slotRuns = () => log.filter((entry) => entry === 'onresize').length;
    assert.equal(slotRuns(), 2, `onFirst=${onFirst}: outer + nested slot runs, log=${JSON.stringify(log)}`);
    // The host follow-up with the outer event must not add a third run even
    // though the nested dispatch cleared the outer stand-in.
    if (typeof win.onresize === 'function') win.onresize.call(win, outer);
    assert.equal(slotRuns(), 2, `onFirst=${onFirst}: follow-up after nested dispatch, log=${JSON.stringify(log)}`);
    assert.equal(win.onresize, handler, `onFirst=${onFirst}: getter returns the original handler afterward`);
  }
});

test('createScriptRunner wired with win.dispatchEvent delivers onload exactly once (both registration orders)', async () => {
  const { createScriptRunner } = await import('../../src/air-webhost/scripts.mjs');
  for (const onFirst of [true, false]) {
    const doc = buildDocumentFromHtml('<html><body></body></html>');
    const win = {};
    bindWindowEventTarget(win);
    const log = [];
    const handler = () => log.push('onload');
    const listener = () => log.push('load-listener');
    if (onFirst) {
      win.onload = handler;
      win.addEventListener('load', listener);
    } else {
      win.addEventListener('load', listener);
      win.onload = handler;
    }
    const runner = createScriptRunner({
      doc,
      window: win,
      getHref: () => 'https://example.com/',
      dispatchWindowEvent: win.dispatchEvent,
      reportError: (input) => input,
    });
    await runner();
    const expected = onFirst ? ['onload', 'load-listener'] : ['load-listener', 'onload'];
    assert.deepEqual(log, expected, `onFirst=${onFirst}: no second onload from the scripts.mjs follow-up`);
    assert.equal(win.onload, handler, `onFirst=${onFirst}: getter returns the original handler afterward`);
  }
});

test('throwing onload via createScriptRunner + win.dispatchEvent: slot runs once from the table, error reported once, no second run', async () => {
  const { createScriptRunner } = await import('../../src/air-webhost/scripts.mjs');
  const doc = buildDocumentFromHtml('<html><body></body></html>');
  const win = {};
  const listenerErrors = [];
  bindWindowEventTarget(win, { onListenerError: (err) => listenerErrors.push(err.message) });
  let calls = 0;
  win.onload = () => { calls += 1; throw new Error('onload boom'); };
  const reports = [];
  const runner = createScriptRunner({
    doc,
    window: win,
    getHref: () => 'https://example.com/',
    dispatchWindowEvent: win.dispatchEvent,
    reportError: (input) => { reports.push([input.phase, input.message]); return input; },
  });
  await runner();
  assert.equal(calls, 1, 'throwing onload must not run a second time via the follow-up call');
  // Public dispatch already reported the throwing slot synchronously; the
  // scripts.mjs follow-up sees the reported stand-in and must not report a
  // second onload-phase error for the same throw.
  assert.deepEqual(listenerErrors, ['onload boom']);
  assert.deepEqual(reports, []);
  assert.equal(typeof win.onload, 'function');
});

test('pre-seeded plain on* data property is claimed as a table slot (non-enumerable accessor, value preserved)', () => {
  const seeded = () => {};
  const win = { onerror: seeded, onclick: 'preset-string' };
  bindWindowEventTarget(win);
  const desc = Object.getOwnPropertyDescriptor(win, 'onerror');
  assert.equal(typeof desc.get, 'function', 'onerror became an accessor');
  assert.equal(desc.enumerable, false);
  assert.equal(win.onerror, seeded, 'pre-seeded handler value is preserved in the table');
  assert.equal(win.onclick, null, 'non-callable pre-seeded value clears to null');
  win.onerror = null;
  assert.equal(win.onerror, null);
  win.onerror = seeded;
  assert.equal(win.onerror, seeded);
});

test('invokeWindowHandler helper invokes the slot with this=window and returns whether a slot exists', () => {
  const win = {};
  const events = bindWindowEventTarget(win);
  const seen = [];
  assert.equal(events.invokeWindowHandler('resize', { type: 'resize' }), false);
  win.onresize = function handler(first, second) {
    seen.push([this === win, first, second]);
  };
  assert.equal(events.invokeWindowHandler('resize', 'a', 'b'), true);
  assert.deepEqual(seen, [[true, 'a', 'b']]);
});

test('lifecycle dispatch with listeners but no on* slot leaves the getter returning null, never a stand-in', async () => {
  for (const type of ['resize', 'load', 'hashchange', 'popstate', 'message']) {
    // Public path.
    const winP = {};
    const apiP = bindWindowEventTarget(winP);
    let heard = 0;
    winP.addEventListener(type, () => { heard += 1; });
    assert.equal(winP[`on${type}`], null, `${type}: null before dispatch (public)`);
    winP.dispatchEvent(new VEvent(type));
    assert.equal(heard, 1, `${type}: listener ran (public)`);
    assert.equal(winP[`on${type}`], null, `${type}: still null right after public dispatch`);
    assert.equal(typeof winP[`on${type}`], 'object');
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(winP[`on${type}`], null, `${type}: still null after microtasks (public)`);

    // Host-helper path.
    assert.equal(apiP.dispatchEvent(new VEvent(type)), true);
    assert.equal(heard, 2, `${type}: listener ran (host helper)`);
    assert.equal(winP[`on${type}`], null, `${type}: still null right after host dispatch`);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(winP[`on${type}`], null, `${type}: still null after microtasks (host helper)`);

    // Slot explicitly cleared to null before dispatch behaves the same.
    const winN = {};
    bindWindowEventTarget(winN);
    winN[`on${type}`] = () => {};
    winN[`on${type}`] = null;
    winN.addEventListener(type, () => {});
    winN.dispatchEvent(new VEvent(type));
    assert.equal(winN[`on${type}`], null, `${type}: null-cleared slot stays null after dispatch`);
  }

  // Host.resize end to end: listener-only resize must not mint a function.
  const doc = buildDocumentFromHtml('<html><body></body></html>');
  const host = createAirWebHost({ doc, viewport: { width: 800, height: 600, dpr: 1 } });
  try {
    const win = host.window;
    let heard = 0;
    win.addEventListener('resize', () => { heard += 1; });
    host.resize({ width: 1024, height: 768, dpr: 1 });
    assert.equal(heard, 1);
    assert.equal(win.onresize, null, 'host.resize with no onresize slot leaves getter null');
  } finally {
    host.dispose();
  }
});

test('host follow-up stand-in expires after the synchronous window: getter returns the handler without any follow-up call', async () => {
  const win = {};
  const api = bindWindowEventTarget(win);
  let calls = 0;
  const handler = () => { calls += 1; };
  win.onresize = handler;
  win.addEventListener('resize', () => {});
  const event = new VEvent('resize');
  api.dispatchEvent(event);
  assert.equal(calls, 1, 'slot ran once from the table');
  const stale = win.onresize;
  assert.equal(typeof stale, 'function', 'synchronously after dispatch the getter hands out the follow-up stand-in');
  assert.notEqual(stale, handler);
  // No follow-up call is performed. Once the synchronous window closes the
  // getter must return the plain handler again.
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(win.onresize, handler, 'expired stand-in: getter returns the original handler');
  // A saved stale reference with the dispatched event is a no-op now.
  stale.call(win, event);
  assert.equal(calls, 1, 'stale saved reference must not re-run the slot for the dispatched event');
  // A fresh call with a different event runs the current slot plainly.
  win.onresize.call(win, new VEvent('resize'));
  assert.equal(calls, 2);
});

test('expired host stand-in with host onListenerError hook does not replay a stale slot error through a saved reference', async () => {
  const listenerErrors = [];
  const win = {};
  const api = bindWindowEventTarget(win, {
    onListenerError: (err) => listenerErrors.push(err.message),
  });
  let calls = 0;
  const handler = () => { calls += 1; throw new Error('stale boom'); };
  win.onresize = handler;
  const event = new VEvent('resize');
  assert.doesNotThrow(() => api.dispatchEvent(event));
  assert.equal(calls, 1);
  assert.deepEqual(listenerErrors, []);
  const stale = win.onresize;
  assert.notEqual(stale, handler);
  // Nobody performs the immediate follow-up; the window closes.
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(win.onresize, handler, 'getter restored after expiry even for a throwing slot');
  assert.doesNotThrow(() => stale.call(win, event), 'stale reference must not rethrow the old error after expiry');
  assert.equal(calls, 1, 'stale reference call must not re-invoke the slot');
  assert.throws(() => win.onresize.call(win, new VEvent('resize')), /stale boom/);
  assert.equal(calls, 2, 'fresh unrelated call runs the slot again');
});

test('public dispatch stand-in also expires: getter returns the handler after the synchronous window with no follow-up', async () => {
  const win = {};
  bindWindowEventTarget(win);
  let calls = 0;
  const handler = () => { calls += 1; };
  win.onresize = handler;
  win.addEventListener('resize', () => {});
  const event = new VEvent('resize');
  win.dispatchEvent(event);
  assert.equal(calls, 1);
  const stale = win.onresize;
  assert.notEqual(stale, handler, 'synchronously after public dispatch the follow-up stand-in is armed');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(win.onresize, handler, 'public stand-in expired: getter returns the original handler');
  stale.call(win, event);
  assert.equal(calls, 1, 'stale public stand-in must not re-run the slot for the dispatched event');
});

test('consumed host stand-in called again via a saved reference does not replay twice (with host onListenerError hook)', () => {
  const win = {};
  const api = bindWindowEventTarget(win, { onListenerError: () => {} });
  let calls = 0;
  const handler = () => { calls += 1; throw new Error('once boom'); };
  win.onresize = handler;
  const event = new VEvent('resize');
  assert.doesNotThrow(() => api.dispatchEvent(event));
  const saved = win.onresize;
  assert.throws(() => saved.call(win, event), /once boom/);
  assert.equal(calls, 1);
  assert.doesNotThrow(() => saved.call(win, event), 'second call via saved reference is a no-op, not a second replay');
  assert.equal(calls, 1);
  assert.equal(win.onresize, handler, 'getter restored after consumption');
});
