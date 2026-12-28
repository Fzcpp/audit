import test from 'node:test';
import assert from 'node:assert/strict';

import { bindWindowEventTarget } from '../../src/air-webhost/events.mjs';
import { VEvent } from '../../src/air-vnode/events.mjs';

function makeWindow() {
  const win = {};
  const api = bindWindowEventTarget(win);
  return { win, api };
}

function ev(type = 'click', init) {
  return new VEvent(type, init);
}

test('duplicate addEventListener (type, callback, capture=false) fires once per dispatch', () => {
  const { win } = makeWindow();
  let calls = 0;
  const cb = () => { calls += 1; };
  win.addEventListener('click', cb);
  win.addEventListener('click', cb);
  win.addEventListener('click', cb);
  win.dispatchEvent(ev('click'));
  assert.equal(calls, 1);
  win.dispatchEvent(ev('click'));
  assert.equal(calls, 2);
});

test('duplicate add with boolean false and {capture:false} is the same registration', () => {
  const { win } = makeWindow();
  let calls = 0;
  const cb = () => { calls += 1; };
  win.addEventListener('click', cb, false);
  win.addEventListener('click', cb, { capture: false });
  win.addEventListener('click', cb, {});
  win.addEventListener('click', cb, undefined);
  win.dispatchEvent(ev('click'));
  assert.equal(calls, 1);
});

test('duplicate add with boolean true and {capture:true} is the same registration', () => {
  const { win, api } = makeWindow();
  let calls = 0;
  const cb = () => { calls += 1; };
  win.addEventListener('click', cb, true);
  win.addEventListener('click', cb, { capture: true });
  api.dispatchCaptured(ev('click'));
  assert.equal(calls, 1);
});

test('same callback capture=true vs capture=false are distinct registrations (AT_TARGET both fire)', () => {
  const { win } = makeWindow();
  let calls = 0;
  const cb = () => { calls += 1; };
  win.addEventListener('click', cb, { capture: true });
  win.addEventListener('click', cb, { capture: false });
  win.dispatchEvent(ev('click'));
  assert.equal(calls, 2);
});

test('capture registration fires in capture phase, bubble registration does not', () => {
  const { win, api } = makeWindow();
  let captureCalls = 0;
  let bubbleCalls = 0;
  win.addEventListener('click', () => { captureCalls += 1; }, { capture: true });
  win.addEventListener('click', () => { bubbleCalls += 1; }, { capture: false });
  api.dispatchCaptured(ev('click'));
  assert.equal(captureCalls, 1);
  assert.equal(bubbleCalls, 0);
});

test('bubble registration fires in bubble phase, capture registration does not', () => {
  const { win, api } = makeWindow();
  let captureCalls = 0;
  let bubbleCalls = 0;
  win.addEventListener('click', () => { captureCalls += 1; }, true);
  win.addEventListener('click', () => { bubbleCalls += 1; }, false);
  api.dispatchBubbled(ev('click', { bubbles: true }));
  assert.equal(captureCalls, 0);
  assert.equal(bubbleCalls, 1);
});

test('removeEventListener(false) removes only the non-capture registration', () => {
  const { win, api } = makeWindow();
  let calls = 0;
  const cb = () => { calls += 1; };
  win.addEventListener('click', cb, { capture: true });
  win.addEventListener('click', cb, { capture: false });
  win.removeEventListener('click', cb, false);
  api.dispatchCaptured(ev('click'));
  assert.equal(calls, 1, 'capture registration must survive a bubble remove');
  win.dispatchEvent(ev('click'));
  assert.equal(calls, 2, 'only the capture registration remains at target');
});

test('removeEventListener(true) removes only the capture registration', () => {
  const { win, api } = makeWindow();
  let calls = 0;
  const cb = () => { calls += 1; };
  win.addEventListener('click', cb, true);
  win.addEventListener('click', cb, false);
  win.removeEventListener('click', cb, { capture: true });
  api.dispatchCaptured(ev('click'));
  assert.equal(calls, 0, 'capture registration must be gone');
  win.dispatchEvent(ev('click'));
  assert.equal(calls, 1, 'only the bubble registration remains at target');
});

test('boolean vs object options normalize consistently for removeEventListener', () => {
  const { win } = makeWindow();
  let calls = 0;
  const cb = () => { calls += 1; };
  win.addEventListener('click', cb, true);
  win.removeEventListener('click', cb, { capture: true });
  win.dispatchEvent(ev('click'));
  assert.equal(calls, 0);

  let calls2 = 0;
  const cb2 = () => { calls2 += 1; };
  win.addEventListener('click', cb2, { capture: true });
  win.removeEventListener('click', cb2, true);
  win.dispatchEvent(ev('click'));
  assert.equal(calls2, 0);
});

test('listener removed during dispatch does not run if not yet invoked in same dispatch', () => {
  const { win } = makeWindow();
  let first = 0;
  let second = 0;
  const cbSecond = () => { second += 1; };
  const cbFirst = () => {
    first += 1;
    win.removeEventListener('click', cbSecond, false);
  };
  win.addEventListener('click', cbFirst);
  win.addEventListener('click', cbSecond);
  win.dispatchEvent(ev('click'));
  assert.equal(first, 1);
  assert.equal(second, 0);
  win.dispatchEvent(ev('click'));
  assert.equal(first, 2);
  assert.equal(second, 0);
});

test('capture listener removed during document capture does not run in bubble phase', () => {
  const { win, api } = makeWindow();
  const doc = {};
  let captureCalls = 0;
  let bubbleCalls = 0;
  let targetCalls = 0;
  const cbBubble = () => { bubbleCalls += 1; };
  win.addEventListener('click', () => {
    captureCalls += 1;
    win.removeEventListener('click', cbBubble, false);
  }, { capture: true });
  win.addEventListener('click', cbBubble, false);
  api.dispatchDocumentEvent(doc, ev('click', { bubbles: true }), () => { targetCalls += 1; });
  assert.equal(captureCalls, 1);
  assert.equal(targetCalls, 1);
  assert.equal(bubbleCalls, 0);
});

test('listener added during dispatch does not fire in the same dispatch but fires in the next', () => {
  const { win } = makeWindow();
  let lateCalls = 0;
  const cbLate = () => { lateCalls += 1; };
  const cbAdder = () => { win.addEventListener('click', cbLate); };
  win.addEventListener('click', cbAdder);
  win.dispatchEvent(ev('click'));
  assert.equal(lateCalls, 0);
  win.dispatchEvent(ev('click'));
  assert.equal(lateCalls, 1);
});

test('remove then re-add during dispatch does not fire the re-added record in the same dispatch', () => {
  const { win } = makeWindow();
  let calls = 0;
  let armed = true;
  const cb = () => { calls += 1; };
  const cbFirst = () => {
    if (!armed) return;
    armed = false;
    win.removeEventListener('click', cb, false);
    win.addEventListener('click', cb, false);
  };
  win.addEventListener('click', cbFirst);
  win.addEventListener('click', cb);
  win.dispatchEvent(ev('click'));
  assert.equal(calls, 0, 're-added record is a new registration not in the dispatch snapshot');
  win.dispatchEvent(ev('click'));
  assert.equal(calls, 1);
});

test('duplicate add differing only in passive still registers once', () => {
  const { win } = makeWindow();
  let calls = 0;
  const cb = () => { calls += 1; };
  win.addEventListener('click', cb, { passive: true });
  win.addEventListener('click', cb, { passive: false });
  win.dispatchEvent(ev('click'));
  assert.equal(calls, 1);
});

test('duplicate add differing only in once still registers once (first registration wins)', () => {
  const { win } = makeWindow();
  let calls = 0;
  const cb = () => { calls += 1; };
  win.addEventListener('click', cb, { once: true });
  win.addEventListener('click', cb, { once: false });
  win.dispatchEvent(ev('click'));
  win.dispatchEvent(ev('click'));
  assert.equal(calls, 1, 'once registration from the first add must win');
});

test('object listener with handleEvent dedups on identity', () => {
  const { win } = makeWindow();
  let calls = 0;
  const obj = { handleEvent() { calls += 1; } };
  win.addEventListener('click', obj);
  win.addEventListener('click', obj);
  win.dispatchEvent(ev('click'));
  assert.equal(calls, 1);
});

test('different callbacks are independent registrations', () => {
  const { win } = makeWindow();
  let a = 0;
  let b = 0;
  win.addEventListener('click', () => { a += 1; });
  win.addEventListener('click', () => { b += 1; });
  win.dispatchEvent(ev('click'));
  assert.equal(a, 1);
  assert.equal(b, 1);
});

test('same callback on different types are independent registrations', () => {
  const { win } = makeWindow();
  const seen = [];
  const cb = (e) => { seen.push(e.type); };
  win.addEventListener('click', cb);
  win.addEventListener('ping', cb);
  win.dispatchEvent(ev('click'));
  win.dispatchEvent(ev('ping'));
  assert.deepEqual(seen, ['click', 'ping']);
});

test('listener added in outer dispatch after a nested dispatch survives (no lost registration)', () => {
  const { win } = makeWindow();
  let wCalls = 0;
  const cbW = () => { wCalls += 1; };
  let depth = 0;
  const lateAdder = () => {
    if (depth === 2) win.addEventListener('ping', cbW);
  };
  const trigger = () => {
    if (depth === 0) {
      depth = 1;
      win.dispatchEvent(ev('ping'));
      depth = 2;
    }
  };
  win.addEventListener('ping', trigger);
  win.addEventListener('ping', lateAdder);
  win.dispatchEvent(ev('ping'));
  assert.equal(wCalls, 0, 'listener added during dispatch must not fire in that dispatch');
  depth = 99;
  win.dispatchEvent(ev('ping'));
  assert.equal(wCalls, 1, 'listener added after the nested dispatch must not be lost');
});

test('once capture listener fires once across capture dispatches', () => {
  const { win, api } = makeWindow();
  let calls = 0;
  const cb = () => { calls += 1; };
  win.addEventListener('click', cb, { capture: true, once: true });
  api.dispatchCaptured(ev('click'));
  api.dispatchCaptured(ev('click'));
  assert.equal(calls, 1);
});
