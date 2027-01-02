/**
 * M1008: dispatch propagation order, stopPropagation vs
 * stopImmediatePropagation, preventDefault, CustomEvent/Event fields,
 * listener exception routing and fail-closed propagation without an error handler.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { VEvent, CustomEvent, VCustomEvent, EVENT_PHASE_CAPTURING, EVENT_PHASE_AT_TARGET, EVENT_PHASE_BUBBLING, EVENT_PHASE_NONE, setEventListenerErrorHandler } from '../../src/air-vnode/events.mjs';

function tree3() {
  const d = createVirtualDocument();
  const root = d.createElement('div');
  const mid = d.createElement('div');
  const leaf = d.createElement('span');
  root.appendChild(mid);
  mid.appendChild(leaf);
  d.body.appendChild(root);
  return { d, root, mid, leaf };
}

test('M1008 #5 capture -> target -> bubble order with phases across three levels', () => {
  const { root, mid, leaf } = tree3();
  const seen = [];
  const rec = (label) => (e) => seen.push([label, e.eventPhase, e.currentTarget, e.target === leaf]);
  root.addEventListener('go', rec('cap-root'), true);
  mid.addEventListener('go', rec('cap-mid'), { capture: true });
  leaf.addEventListener('go', rec('target-leaf'));
  mid.addEventListener('go', rec('bub-mid'));
  root.addEventListener('go', rec('bub-root'));
  const ev = new VEvent('go', { bubbles: true });
  assert.equal(leaf.dispatchEvent(ev), true);
  assert.deepEqual(seen.map((s) => s[0]), ['cap-root', 'cap-mid', 'target-leaf', 'bub-mid', 'bub-root']);
  assert.deepEqual(seen.map((s) => s[1]), [EVENT_PHASE_CAPTURING, EVENT_PHASE_CAPTURING, EVENT_PHASE_AT_TARGET, EVENT_PHASE_BUBBLING, EVENT_PHASE_BUBBLING]);
  assert.deepEqual(seen.map((s) => s[2]), [root, mid, leaf, mid, root]);
  assert.ok(seen.every((s) => s[3] === true), 'target stays the dispatch target');
  assert.equal(ev.currentTarget, null);
  assert.equal(ev.eventPhase, EVENT_PHASE_NONE);
});

test('M1008 #5 at-target: capture and bubble listeners both run in registration order', () => {
  const { leaf } = tree3();
  const seen = [];
  leaf.addEventListener('at', () => seen.push('bub-1'));
  leaf.addEventListener('at', () => seen.push('cap-2'), true);
  leaf.addEventListener('at', () => seen.push('bub-3'));
  leaf.dispatchEvent(new VEvent('at', { bubbles: true }));
  assert.deepEqual(seen, ['bub-1', 'cap-2', 'bub-3']);
});

test('M1008 #5 non-bubbling event still runs capture ancestors and target, skips bubble ancestors', () => {
  const { root, leaf } = tree3();
  const seen = [];
  root.addEventListener('focus-x', () => seen.push('cap-root'), true);
  root.addEventListener('focus-x', () => seen.push('bub-root'));
  leaf.addEventListener('focus-x', () => seen.push('leaf'));
  leaf.dispatchEvent(new VEvent('focus-x', { bubbles: false }));
  assert.deepEqual(seen, ['cap-root', 'leaf']);
});

test('M1008 #8 CustomEvent defaults: bubbles/cancelable/composed false, detail null; target listeners still fire', () => {
  const { root, leaf } = tree3();
  const ev = new CustomEvent('score');
  assert.equal(ev.bubbles, false);
  assert.equal(ev.cancelable, false);
  assert.equal(ev.composed, false);
  assert.equal(ev.detail, null);
  const seen = [];
  root.addEventListener('score', () => seen.push('root-bub'));
  root.addEventListener('score', () => seen.push('root-cap'), true);
  leaf.addEventListener('score', (e) => seen.push(['leaf', e.detail]));
  leaf.dispatchEvent(ev);
  assert.deepEqual(seen, ['root-cap', ['leaf', null]], 'non-bubbling: capture + target only');
});

test('M1008 #8 CustomEvent detail is readable and bubbles/cancelable/composed accepted', () => {
  const detail = { score: 42, combo: 3 };
  const ev = new CustomEvent('score', { detail, bubbles: true, cancelable: true, composed: true });
  assert.equal(ev.detail, detail);
  assert.equal(ev.bubbles, true);
  assert.equal(ev.cancelable, true);
  assert.equal(ev.composed, true);
  const ev2 = new VCustomEvent('score', { detail: 0 });
  assert.equal(ev2.detail, 0);
  assert.equal(ev2.bubbles, false);
  assert.equal(new VCustomEvent('score', { detail: undefined }).detail, null);
});

test('M1008 #8 CustomEvent dispatched to ancestor bubble listener with bubbles:true carries detail', () => {
  const { root, leaf } = tree3();
  let got = null;
  root.addEventListener('hud', (e) => { got = e.detail; });
  leaf.dispatchEvent(new CustomEvent('hud', { bubbles: true, detail: { hp: 7 } }));
  assert.deepEqual(got, { hp: 7 });
});

test('M1008 #8 VCustomEvent from air-vnode and air-webhost agree on shape', async () => {
  const webhost = await import('../../src/air-webhost/events.mjs');
  const a = new VCustomEvent('x', { detail: 1 });
  const b = new webhost.VCustomEvent('x', { detail: 1 });
  assert.equal(a.detail, b.detail);
  assert.equal(a.bubbles, b.bubbles);
  assert.equal(a.cancelable, b.cancelable);
  assert.equal(a.composed, b.composed);
  assert.ok(a instanceof VEvent);
  assert.ok(b instanceof VEvent);
});

test('M1008 #8 Event constructor accepts bubbles/cancelable/composed and null options', () => {
  const ev = new VEvent('x', { bubbles: true, cancelable: true, composed: true });
  assert.deepEqual([ev.bubbles, ev.cancelable, ev.composed], [true, true, true]);
  assert.doesNotThrow(() => new VEvent('x', null));
  assert.doesNotThrow(() => new VEvent('x', undefined));
  assert.doesNotThrow(() => new VEvent('x'));
  const evNull = new VEvent('x', null);
  assert.deepEqual([evNull.bubbles, evNull.cancelable, evNull.composed], [false, false, false]);
  assert.equal(evNull.type, 'x');
});

test('M1008 #6 stopPropagation prevents other nodes but not remaining listeners on same node', () => {
  const { root, leaf } = tree3();
  const seen = [];
  leaf.addEventListener('go', (e) => { seen.push('leaf-1'); e.stopPropagation(); });
  leaf.addEventListener('go', () => seen.push('leaf-2'));
  root.addEventListener('go', () => seen.push('root'));
  leaf.dispatchEvent(new VEvent('go', { bubbles: true }));
  assert.deepEqual(seen, ['leaf-1', 'leaf-2']);
});

test('M1008 #6 stopPropagation during capture prevents descent but same-node capture listeners still run', () => {
  const { root, leaf } = tree3();
  const seen = [];
  root.addEventListener('go', (e) => { seen.push('cap-1'); e.stopPropagation(); }, true);
  root.addEventListener('go', () => seen.push('cap-2'), true);
  leaf.addEventListener('go', () => seen.push('leaf'));
  leaf.dispatchEvent(new VEvent('go', { bubbles: true }));
  assert.deepEqual(seen, ['cap-1', 'cap-2']);
});

test('M1008 #6 stopImmediatePropagation prevents remaining listeners on same node and other nodes', () => {
  const { root, leaf } = tree3();
  const seen = [];
  leaf.addEventListener('go', (e) => { seen.push('leaf-1'); e.stopImmediatePropagation(); });
  leaf.addEventListener('go', () => seen.push('leaf-2'));
  root.addEventListener('go', () => seen.push('root'));
  leaf.dispatchEvent(new VEvent('go', { bubbles: true }));
  assert.deepEqual(seen, ['leaf-1']);
});

test('M1008 #6 stopImmediatePropagation during capture blocks same-node remainder too', () => {
  const { root, leaf } = tree3();
  const seen = [];
  root.addEventListener('go', (e) => { seen.push('cap-1'); e.stopImmediatePropagation(); }, true);
  root.addEventListener('go', () => seen.push('cap-2'), true);
  leaf.addEventListener('go', () => seen.push('leaf'));
  leaf.dispatchEvent(new VEvent('go', { bubbles: true }));
  assert.deepEqual(seen, ['cap-1']);
});

test('M1008 preventDefault respects cancelable and dispatchEvent return value', () => {
  const { leaf } = tree3();
  leaf.addEventListener('ask', (e) => e.preventDefault());
  const cancelable = new VEvent('ask', { cancelable: true });
  assert.equal(leaf.dispatchEvent(cancelable), false);
  assert.equal(cancelable.defaultPrevented, true);
  const plain = new VEvent('ask', { cancelable: false });
  assert.equal(leaf.dispatchEvent(plain), true);
  assert.equal(plain.defaultPrevented, false);
});

test('M1008 listener exceptions do not break remaining listeners; doc handler receives (err,event,target)', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  d.body.appendChild(el);
  const errors = [];
  const seen = [];
  d.setEventListenerErrorHandler((err, event, target) => errors.push([err.message, event.type, target === el, event === ev]));
  el.addEventListener('boom', () => { seen.push('first'); throw new Error('bad-1'); });
  el.addEventListener('boom', () => seen.push('second'));
  const ev = new VEvent('boom');
  const ok = el.dispatchEvent(ev);
  assert.equal(ok, true);
  assert.deepEqual(seen, ['first', 'second']);
  assert.deepEqual(errors, [['bad-1', 'boom', true, true]]);
});

test('M1008 listener exceptions without any handler fail closed and propagate to dispatcher caller', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  d.body.appendChild(el);
  const seen = [];
  const boom = new Error('silent');
  el.addEventListener('boom', () => { throw boom; });
  el.addEventListener('boom', () => seen.push('after'));
  assert.throws(() => el.dispatchEvent(new VEvent('boom')), (err) => err === boom);
  assert.deepEqual(seen, []);
});

test('M1008 module-level error handler is fallback and doc handler wins; throwing handler propagates', () => {
  const modSeen = [];
  setEventListenerErrorHandler((err) => modSeen.push(err.message));
  try {
    const d1 = createVirtualDocument();
    const el1 = d1.createElement('div');
    d1.body.appendChild(el1);
    el1.addEventListener('x', () => { throw new Error('mod-only'); });
    el1.dispatchEvent(new VEvent('x'));
    assert.deepEqual(modSeen, ['mod-only']);

    const docSeen = [];
    const handlerBoom = new Error('handler-boom');
    d1.setEventListenerErrorHandler(() => { docSeen.push('doc'); throw handlerBoom; });
    const seen2 = [];
    el1.addEventListener('y', () => { throw new Error('doc-err'); });
    el1.addEventListener('y', () => seen2.push('ran'));
    assert.throws(() => el1.dispatchEvent(new VEvent('y')), (err) => err === handlerBoom);
    assert.deepEqual(docSeen, ['doc']);
    assert.deepEqual(modSeen, ['mod-only'], 'doc handler shadows module handler');
    assert.deepEqual(seen2, [], 'throwing error handler propagates fail-closed');
  } finally {
    setEventListenerErrorHandler(null);
  }
});

test('M1008 throwing listener in capture phase aborts delivery when no error handler is configured', () => {
  const { root, leaf } = tree3();
  const seen = [];
  const capBoom = new Error('cap-boom');
  root.addEventListener('go', () => { seen.push('cap'); throw capBoom; }, true);
  leaf.addEventListener('go', () => seen.push('leaf'));
  root.addEventListener('go', () => seen.push('bub'));
  assert.throws(() => leaf.dispatchEvent(new VEvent('go', { bubbles: true })), (err) => err === capBoom);
  assert.deepEqual(seen, ['cap']);
});

test('M1008 object listener handleEvent receives event with this === listener object', () => {
  const { leaf } = tree3();
  const seen = [];
  const handler = {
    handleEvent(e) { seen.push([this === handler, e.type, e.currentTarget === leaf]); },
  };
  leaf.addEventListener('obj', handler);
  leaf.dispatchEvent(new VEvent('obj'));
  assert.deepEqual(seen, [[true, 'obj', true]]);
});

test('M1008 function listener this === currentTarget during bubble', () => {
  const { root, leaf } = tree3();
  let thisOk = null;
  root.addEventListener('go', function fn() { thisOk = this === root; });
  leaf.dispatchEvent(new VEvent('go', { bubbles: true }));
  assert.equal(thisOk, true);
});

test('M1008 re-dispatching the same event object mid-dispatch throws TypeError', () => {
  const { leaf } = tree3();
  const ev = new VEvent('loop');
  let inner = null;
  leaf.addEventListener('loop', () => {
    try { leaf.dispatchEvent(ev); } catch (err) { inner = err; }
  });
  leaf.dispatchEvent(ev);
  assert.ok(inner instanceof TypeError);
  assert.equal(ev.eventPhase, EVENT_PHASE_NONE);
  assert.equal(ev.currentTarget, null);
});

test('M1008 composedPath during dispatch starts at target; empty after dispatch', () => {
  const { root, mid, leaf } = tree3();
  let during = null;
  leaf.addEventListener('go', (e) => { during = e.composedPath(); });
  const ev = new VEvent('go', { bubbles: true });
  leaf.dispatchEvent(ev);
  assert.equal(during[0], leaf);
  assert.ok(during.includes(mid));
  assert.ok(during.includes(root));
  assert.deepEqual(ev.composedPath(), []);
});

test('M1008 dispatch to detached node delivers only at-target listeners', () => {
  const d = createVirtualDocument();
  const lone = d.createElement('div');
  const seen = [];
  lone.addEventListener('x', () => seen.push('lone-cap'), true);
  lone.addEventListener('x', () => seen.push('lone-bub'));
  lone.dispatchEvent(new VEvent('x', { bubbles: true }));
  assert.deepEqual(seen, ['lone-cap', 'lone-bub']);
});
