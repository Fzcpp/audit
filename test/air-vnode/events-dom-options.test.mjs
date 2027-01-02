/**
 * M1008: EventTarget options (capture/once/passive/signal), duplicate
 * listener rules, removeEventListener capture matching, hostile options.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import {
  VEvent, parseListenerOptions, addListener, removeListener, dispatchTo,
} from '../../src/air-vnode/events.mjs';

function setup() {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  d.body.appendChild(el);
  return { d, el };
}

function hostileOptions(key) {
  const o = {};
  Object.defineProperty(o, key, {
    configurable: true,
    get() { throw new Error(`hostile ${key}`); },
  });
  return o;
}

test('M1008 #1 duplicate add with same type/callback/capture is ignored', () => {
  const { el } = setup();
  let n = 0;
  const fn = () => { n++; };
  el.addEventListener('tap', fn);
  el.addEventListener('tap', fn);
  el.addEventListener('tap', fn, false);
  el.addEventListener('tap', fn, { capture: false, once: false, passive: false });
  el.dispatchEvent(new VEvent('tap'));
  assert.equal(n, 1);
});

test('M1008 #1 same callback with different capture flag is a second listener (both fire at target)', () => {
  const { el } = setup();
  let n = 0;
  const fn = () => { n++; };
  el.addEventListener('tap', fn, false);
  el.addEventListener('tap', fn, true);
  el.addEventListener('tap', fn, { capture: true });
  el.addEventListener('tap', fn, { capture: false });
  el.dispatchEvent(new VEvent('tap'));
  assert.equal(n, 2, 'exactly one capture + one bubble registration');
});

test('M1008 #1 duplicate object listener with same handleEvent object is deduped', () => {
  const { el } = setup();
  let n = 0;
  const handler = { handleEvent() { n++; } };
  el.addEventListener('tap', handler);
  el.addEventListener('tap', handler);
  el.dispatchEvent(new VEvent('tap'));
  assert.equal(n, 1);
});

test('M1008 #2 removeEventListener removes only the matching capture flag', () => {
  const { el } = setup();
  let n = 0;
  const fn = () => { n++; };
  el.addEventListener('tap', fn, false);
  el.addEventListener('tap', fn, true);
  el.removeEventListener('tap', fn, true);
  el.dispatchEvent(new VEvent('tap'));
  assert.equal(n, 1, 'bubble registration remains');
  el.removeEventListener('tap', fn, false);
  el.dispatchEvent(new VEvent('tap'));
  assert.equal(n, 1, 'both removed now');
});

test('M1008 #2 remove with boolean/object/omitted options resolves capture consistently', () => {
  const { el } = setup();
  let n = 0;
  const fn = () => { n++; };
  el.addEventListener('tap', fn, true);
  el.removeEventListener('tap', fn); // omitted -> bubble, must not remove capture
  el.dispatchEvent(new VEvent('tap'));
  assert.equal(n, 1);
  el.removeEventListener('tap', fn, { capture: true });
  el.dispatchEvent(new VEvent('tap'));
  assert.equal(n, 1);
});

test('M1008 #3 once listener is removed before invocation (re-entrant dispatch cannot refire)', () => {
  const { el } = setup();
  let n = 0;
  el.addEventListener('ping', () => {
    n++;
    if (n < 5) el.dispatchEvent(new VEvent('ping'));
  }, { once: true });
  el.dispatchEvent(new VEvent('ping'));
  assert.equal(n, 1);
  el.dispatchEvent(new VEvent('ping'));
  assert.equal(n, 1, 'once listener stays removed');
});

test('M1008 #3 once listener that throws is still removed', () => {
  const { d, el } = setup();
  let n = 0;
  const errs = [];
  d.setEventListenerErrorHandler((e) => errs.push(e.message));
  el.addEventListener('boom', () => { n++; throw new Error('once-boom'); }, { once: true });
  el.dispatchEvent(new VEvent('boom'));
  el.dispatchEvent(new VEvent('boom'));
  assert.equal(n, 1);
  assert.deepEqual(errs, ['once-boom']);
});

test('M1008 #4 AbortSignal removes listener on abort()', () => {
  const { el } = setup();
  const ac = new AbortController();
  let n = 0;
  el.addEventListener('tap', () => { n++; }, { signal: ac.signal });
  el.dispatchEvent(new VEvent('tap'));
  assert.equal(n, 1);
  ac.abort();
  el.dispatchEvent(new VEvent('tap'));
  assert.equal(n, 1, 'aborted listener must not fire');
});

test('M1008 #4 pre-aborted AbortSignal never adds the listener', () => {
  const { el } = setup();
  const ac = new AbortController();
  ac.abort();
  let n = 0;
  el.addEventListener('tap', () => { n++; }, { signal: ac.signal });
  el.dispatchEvent(new VEvent('tap'));
  assert.equal(n, 0);
});

test('M1008 #4 aborted signal with capture flag only detaches that registration', () => {
  const { el } = setup();
  const ac = new AbortController();
  let n = 0;
  const fn = () => { n++; };
  el.addEventListener('tap', fn, { capture: true, signal: ac.signal });
  el.addEventListener('tap', fn, false);
  ac.abort();
  el.dispatchEvent(new VEvent('tap'));
  assert.equal(n, 1, 'bubble registration survives capture signal abort');
});

test('M1008 #4 abort during an earlier phase prevents later-phase delivery', () => {
  const d = createVirtualDocument();
  const root = d.createElement('div');
  const leaf = d.createElement('span');
  root.appendChild(leaf);
  d.body.appendChild(root);
  const ac = new AbortController();
  const seen = [];
  root.addEventListener('tap', () => { seen.push('root-cap'); ac.abort(); }, true);
  leaf.addEventListener('tap', () => seen.push('leaf'), { signal: ac.signal });
  root.addEventListener('tap', () => seen.push('root-bub'), { signal: ac.signal });
  leaf.dispatchEvent(new VEvent('tap', { bubbles: true }));
  assert.deepEqual(seen, ['root-cap']);
});

test('M1008 #4 fake signal without addEventListener keeps listener until explicit removal', () => {
  const { el } = setup();
  let n = 0;
  const fn = () => { n++; };
  el.addEventListener('tap', fn, { signal: { aborted: false } });
  el.dispatchEvent(new VEvent('tap'));
  assert.equal(n, 1);
  el.removeEventListener('tap', fn);
  el.dispatchEvent(new VEvent('tap'));
  assert.equal(n, 1);
});

test('M1008 #4 non-object signal values are ignored (listener still added)', () => {
  const { el } = setup();
  let n = 0;
  el.addEventListener('tap', () => { n++; }, { signal: 42 });
  el.addEventListener('tap2', () => { n += 10; }, { signal: 'x' });
  el.dispatchEvent(new VEvent('tap'));
  el.dispatchEvent(new VEvent('tap2'));
  assert.equal(n, 11);
});

test('M1008 #7 passive listener calling preventDefault does not set defaultPrevented', () => {
  const { el } = setup();
  let sawInside = null;
  el.addEventListener('touch', (e) => { e.preventDefault(); sawInside = e.defaultPrevented; }, { passive: true });
  const ev = new VEvent('touch', { cancelable: true });
  const ok = el.dispatchEvent(ev);
  assert.equal(sawInside, false);
  assert.equal(ev.defaultPrevented, false);
  assert.equal(ok, true, 'dispatchEvent returns true when not prevented');
});

test('M1008 #7 non-passive listener after passive one can still preventDefault (flag resets)', () => {
  const { el } = setup();
  el.addEventListener('touch', (e) => e.preventDefault(), { passive: true });
  el.addEventListener('touch', (e) => e.preventDefault());
  const ev = new VEvent('touch', { cancelable: true });
  assert.equal(el.dispatchEvent(ev), false);
  assert.equal(ev.defaultPrevented, true);
});

test('M1008 parseListenerOptions boolean and object forms', () => {
  assert.deepEqual(parseListenerOptions(true), { capture: true, once: false, passive: false, signal: null });
  assert.deepEqual(parseListenerOptions(false), { capture: false, once: false, passive: false, signal: null });
  assert.deepEqual(parseListenerOptions(undefined), { capture: false, once: false, passive: false, signal: null });
  assert.deepEqual(parseListenerOptions(null), { capture: false, once: false, passive: false, signal: null });
  const ac = new AbortController();
  const parsed = parseListenerOptions({ capture: 1, once: 'yes', passive: 0, signal: ac.signal });
  assert.equal(parsed.capture, true);
  assert.equal(parsed.once, true);
  assert.equal(parsed.passive, false);
  assert.equal(parsed.signal, ac.signal);
});

test('M1008 hostile options objects propagate fail-closed on add/remove/parse; clean options capture/bubble work (ADR-037)', () => {
  const { el } = setup();
  for (const key of ['capture', 'once', 'passive', 'signal']) {
    assert.throws(() => parseListenerOptions(hostileOptions(key)),
      (err) => err && err.message === `hostile ${key}`);
  }
  let n = 0;
  const fn = () => { n++; };
  assert.throws(() => el.addEventListener('tap', fn, hostileOptions('capture')),
    (err) => err && err.message === 'hostile capture');
  el.dispatchEvent(new VEvent('tap'));
  assert.equal(n, 0, 'failed addEventListener must not register a fallback bubble listener');

  el.addEventListener('tap', fn, { capture: false });
  assert.throws(() => el.removeEventListener('tap', fn, hostileOptions('capture')),
    (err) => err && err.message === 'hostile capture');
  el.dispatchEvent(new VEvent('tap'));
  assert.equal(n, 1, 'failed removeEventListener leaves existing bubble registration intact (no fallback removal)');
  el.removeEventListener('tap', fn, { capture: false });
  el.dispatchEvent(new VEvent('tap'));
  assert.equal(n, 1, 'clean options remove the bubble registration');

  el.addEventListener('tap', fn, { capture: true });
  el.dispatchEvent(new VEvent('tap'));
  assert.equal(n, 2, 'clean capture options register listener');
  el.removeEventListener('tap', fn, { capture: true });
  el.dispatchEvent(new VEvent('tap'));
  assert.equal(n, 2, 'clean capture options remove capture registration');
});

test('M1008 revoked proxy options throw TypeError fail-closed without fallback add/remove (ADR-037)', () => {
  const { el } = setup();
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  const isRevokedTypeError = (err) => err instanceof TypeError
    && /Cannot perform 'get' on a proxy that has been revoked/.test(err.message);
  assert.throws(() => parseListenerOptions(proxy), isRevokedTypeError);
  let n = 0;
  const fn = () => { n++; };
  assert.throws(() => el.addEventListener('tap', fn, proxy), isRevokedTypeError);
  el.dispatchEvent(new VEvent('tap'));
  assert.equal(n, 0, 'revoked proxy add does not fall back to registering a listener');

  el.addEventListener('tap', fn, false);
  assert.throws(() => el.removeEventListener('tap', fn, proxy), isRevokedTypeError);
  el.dispatchEvent(new VEvent('tap'));
  assert.equal(n, 1, 'revoked proxy remove aborts without removing existing registration');
  el.removeEventListener('tap', fn, false);
  el.dispatchEvent(new VEvent('tap'));
  assert.equal(n, 1);
});

test('M1008 hostile signal (throwing aborted / throwing addEventListener) fails closed (ADR-037)', () => {
  const { el } = setup();
  const throwingAborted = {};
  Object.defineProperty(throwingAborted, 'aborted', { get() { throw new Error('hostile aborted'); } });
  let n = 0;
  assert.throws(() => el.addEventListener('a', () => { n++; }, { signal: throwingAborted }),
    (err) => err && err.message === 'hostile aborted');
  el.dispatchEvent(new VEvent('a'));
  assert.equal(n, 0, 'unreadable signal.aborted aborts registration before listener is added');

  const throwingAdd = {
    aborted: false,
    addEventListener() { throw new Error('hostile add'); },
    removeEventListener() { throw new Error('hostile remove'); },
  };
  let m = 0;
  assert.throws(() => el.addEventListener('b', () => { m++; }, { signal: throwingAdd }), (err) => {
    assert.equal(err.code, 'VNODE_ABORT_SIGNAL_SUBSCRIBE_FAILED');
    assert.equal(err.message, 'signal addEventListener subscription failed');
    assert.equal(err.cause && err.cause.message, 'hostile add');
    return true;
  });
  el.dispatchEvent(new VEvent('b'));
  assert.equal(m, 0, 'failed signal subscription rolls back listener registration and rethrows typed error');
});

test('M1008 removeEventListener never throws on hostile type/listener/target', () => {
  const { el } = setup();
  assert.doesNotThrow(() => el.removeEventListener('tap', null));
  assert.doesNotThrow(() => el.removeEventListener('tap', undefined));
  assert.doesNotThrow(() => el.removeEventListener(null, () => {}));
  assert.doesNotThrow(() => el.removeEventListener(Symbol('t'), () => {}));
  assert.doesNotThrow(() => removeListener(null, 'tap', () => {}));
  assert.doesNotThrow(() => removeListener(undefined, 'tap', () => {}));
  assert.doesNotThrow(() => removeListener(42, 'tap', () => {}));
  assert.doesNotThrow(() => addListener(el, 'tap', null)); // null listener is a no-op in DOM
  assert.doesNotThrow(() => addListener(el, 'tap', undefined));
});

test('M1008 listener removed by an earlier sibling on same target does not fire later in same dispatch', () => {
  const { el } = setup();
  const seen = [];
  const second = () => seen.push('second');
  el.addEventListener('tap', () => { seen.push('first'); el.removeEventListener('tap', second); });
  el.addEventListener('tap', second);
  el.dispatchEvent(new VEvent('tap'));
  assert.deepEqual(seen, ['first']);
});

test('M1008 listener added during dispatch on same target does not fire in that dispatch (snapshot)', () => {
  const { el } = setup();
  const seen = [];
  let added = false;
  el.addEventListener('tap', () => {
    seen.push('first');
    if (!added) { added = true; el.addEventListener('tap', () => seen.push('late')); }
  });
  el.dispatchEvent(new VEvent('tap'));
  assert.deepEqual(seen, ['first']);
  el.dispatchEvent(new VEvent('tap'));
  assert.deepEqual(seen, ['first', 'first', 'late']);
});

test('M1008 direct addListener/removeListener/dispatchTo surface (window target shape)', () => {
  const target = { nodeType: 1, parentNode: null };
  let n = 0;
  const fn = () => { n++; };
  addListener(target, 'x', fn, { once: true });
  addListener(target, 'x', fn, { once: true }); // duplicate ignored
  dispatchTo(target, new VEvent('x'));
  dispatchTo(target, new VEvent('x'));
  assert.equal(n, 1);
  addListener(target, 'y', fn);
  removeListener(target, 'y', fn);
  dispatchTo(target, new VEvent('y'));
  assert.equal(n, 1);
});
