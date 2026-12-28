// M1155 — invariant hardening for src/dom-bridge/events.mjs.
// Hostile public-contract edges only: non-string / Symbol / throwing-coercion
// event types, throwing getters on options/callbacks/signals/stores/records,
// revoked proxies, frozen/sealed hosts, hostile parent chains and pathNodes,
// and function event objects. Each hostile test goes RED on the unhardened
// code (verified against the pre-M1155 snapshot) and GREEN on the hardened
// code; the module suite (events.test.mjs and friends) stays GREEN throughout.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addEventListenerW3C,
  removeEventListenerW3C,
  removeAllListenersW3C,
  dispatchEventW3C,
  computeEventPath,
  setOnEventHandler,
  createEventTargetNode,
} from '../../src/dom-bridge/events.mjs';

function revocable(target) {
  const box = Proxy.revocable(target, {});
  box.revoke();
  return box.proxy;
}

function evilType() {
  return { toString() { throw new Error('ts-boom'); } };
}

// ---------------------------------------------------------------------------
// Type coercion: one deterministic DOMString conversion per operation.
// ---------------------------------------------------------------------------

test('invariant m1155: numeric/BigInt/object types register under their string form and fire', () => {
  for (const type of [123, 10n, NaN, Infinity, -0, { toString: () => 'click' }]) {
    const node = createEventTargetNode('div');
    let count = 0;
    addEventListenerW3C(node, type, () => { count += 1; });
    for (const key of node._listeners.keys()) {
      assert.equal(typeof key, 'string', `listener key for ${String(type)} must be a string`);
    }
    dispatchEventW3C(node, { type: String(type) });
    assert.equal(count, 1, `type ${String(type)} must fire via its string form`);
  }
});

test('invariant m1155: Symbol types fail closed (no-op, never stringified into a listener key)', () => {
  const node = createEventTargetNode('div');
  let count = 0;
  assert.doesNotThrow(() => addEventListenerW3C(node, Symbol('click'), () => { count += 1; }));
  assert.equal([...node._listeners.keys()].every((k) => typeof k === 'string'), true);
  // A Symbol-typed event dispatches nothing instead of matching 'Symbol(click)'.
  dispatchEventW3C(node, { type: 'Symbol(click)' });
  assert.equal(count, 0);
  addEventListenerW3C(node, 'Symbol(click)', () => { count += 1; });
  assert.equal(dispatchEventW3C(node, { type: Symbol('click') }), true);
  assert.equal(count, 0, 'Symbol event type must not dispatch the string-named listener');
});

test('invariant m1155: throwing toString types and throwing evt.type getters are no-ops, not throws', () => {
  const node = createEventTargetNode('div');
  let count = 0;
  addEventListenerW3C(node, 'click', () => { count += 1; });
  assert.doesNotThrow(() => addEventListenerW3C(node, evilType(), () => { count += 100; }));
  assert.equal(dispatchEventW3C(node, { type: evilType() }), true);
  assert.equal(dispatchEventW3C(node, { get type() { throw new Error('type-boom'); } }), true);
  assert.equal(count, 0);
  assert.doesNotThrow(() => removeEventListenerW3C(node, evilType(), () => {}));
  assert.doesNotThrow(() => setOnEventHandler(node, evilType(), () => {}));
});

// ---------------------------------------------------------------------------
// Options / callback / signal hostile accessors.
// ---------------------------------------------------------------------------

test('invariant m1155: throwing options getters degrade to defaults and the listener still fires', () => {
  const node = createEventTargetNode('div');
  let count = 0;
  const opts = {
    get capture() { throw new Error('cap-boom'); },
    get once() { throw new Error('once-boom'); },
    get passive() { throw new Error('passive-boom'); },
  };
  assert.doesNotThrow(() => addEventListenerW3C(node, 'click', () => { count += 1; }, opts));
  dispatchEventW3C(node, { type: 'click' });
  dispatchEventW3C(node, { type: 'click' });
  assert.equal(count, 2, 'hostile once getter must not make the listener one-shot');
});

test('invariant m1155: throwing signal accessors do not break registration', () => {
  const node = createEventTargetNode('div');
  let count = 0;
  const badAborted = { get aborted() { throw new Error('ab-boom'); } };
  assert.doesNotThrow(() => addEventListenerW3C(node, 'click', () => { count += 1; }, { signal: badAborted }));
  const badAdder = { aborted: false };
  Object.defineProperty(badAdder, 'addEventListener', { get() { throw new Error('sig-boom'); } });
  assert.doesNotThrow(() => addEventListenerW3C(node, 'click', () => { count += 10; }, { signal: badAdder }));
  dispatchEventW3C(node, { type: 'click' });
  assert.equal(count, 11);
});

test('invariant m1155: callback with throwing handleEvent getter is rejected quietly', () => {
  const node = createEventTargetNode('div');
  const bad = {};
  Object.defineProperty(bad, 'handleEvent', { get() { throw new Error('he-boom'); } });
  assert.doesNotThrow(() => addEventListenerW3C(node, 'click', bad));
  assert.equal(dispatchEventW3C(node, { type: 'click' }), true);
});

// ---------------------------------------------------------------------------
// Hostile targets: revoked proxies, primitives, throwing store getters.
// ---------------------------------------------------------------------------

test('invariant m1155: revoked-proxy targets are no-ops everywhere (dispatch returns true)', () => {
  const target = revocable({});
  assert.doesNotThrow(() => addEventListenerW3C(target, 'click', () => {}));
  assert.doesNotThrow(() => removeEventListenerW3C(target, 'click', () => {}));
  assert.doesNotThrow(() => removeAllListenersW3C(target));
  assert.doesNotThrow(() => setOnEventHandler(target, 'click', () => {}));
  assert.doesNotThrow(() => computeEventPath(target, undefined));
  assert.equal(dispatchEventW3C(target, { type: 'click' }), true);
});

test('invariant m1155: primitive targets to setOn/removeAll/add/remove are quiet no-ops', () => {
  for (const target of ['str', 42, Symbol('t'), 10n, true]) {
    assert.doesNotThrow(() => setOnEventHandler(target, 'click', () => {}));
    assert.doesNotThrow(() => removeAllListenersW3C(target));
    assert.doesNotThrow(() => addEventListenerW3C(target, 'click', () => {}));
    assert.doesNotThrow(() => removeEventListenerW3C(target, 'click', () => {}));
  }
});

test('invariant m1155: throwing _listeners store getter degrades instead of throwing', () => {
  const node = {};
  Object.defineProperty(node, '_listeners', { get() { throw new Error('store-boom'); } });
  assert.doesNotThrow(() => addEventListenerW3C(node, 'click', () => {}));
  assert.doesNotThrow(() => removeEventListenerW3C(node, 'click', () => {}));
  assert.doesNotThrow(() => removeAllListenersW3C(node));
  assert.equal(dispatchEventW3C(node, { type: 'click' }), true);
});

test('invariant m1155: throwing collection getter in a plain-object store degrades', () => {
  const node = { _listeners: {} };
  Object.defineProperty(node._listeners, 'click', { get() { throw new Error('col-boom'); } });
  assert.doesNotThrow(() => addEventListenerW3C(node, 'click', () => {}));
  assert.equal(dispatchEventW3C(node, { type: 'click' }), true);
});

test('invariant m1155: frozen/sealed bare targets accept no listeners but never throw', () => {
  for (const node of [Object.freeze({}), Object.seal({}), Object.preventExtensions({})]) {
    assert.doesNotThrow(() => addEventListenerW3C(node, 'click', () => {}));
    assert.doesNotThrow(() => removeEventListenerW3C(node, 'click', () => {}));
    assert.equal(dispatchEventW3C(node, { type: 'click' }), true);
  }
});

test('invariant m1155: frozen object-store collections swallow registration quietly', () => {
  const node = { _listeners: Object.freeze({ click: Object.freeze([]) }) };
  assert.doesNotThrow(() => addEventListenerW3C(node, 'click', () => {}));
  assert.equal(dispatchEventW3C(node, { type: 'click' }), true);
});

// ---------------------------------------------------------------------------
// Hostile records and collections inside the store.
// ---------------------------------------------------------------------------

test('invariant m1155: frozen once records still fire (removal failure is swallowed)', () => {
  const node = { _listeners: new Map() };
  let fired = 0;
  node._listeners.set('click', new Set([Object.freeze({ handler: () => { fired += 1; }, once: true })]));
  assert.equal(dispatchEventW3C(node, { type: 'click' }), true);
  assert.equal(fired, 1);
});

test('invariant m1155: records with throwing getters are skipped, sibling listeners still run', () => {
  const node = { _listeners: new Map() };
  const evilHandler = {};
  Object.defineProperty(evilHandler, 'handler', { get() { throw new Error('h-boom'); } });
  let evilFired = 0;
  const evilCapture = { handler: () => { evilFired += 1; } };
  Object.defineProperty(evilCapture, 'capture', { get() { throw new Error('cap-boom'); } });
  node._listeners.set('click', new Set([evilHandler, evilCapture]));
  let fired = 0;
  assert.doesNotThrow(() => addEventListenerW3C(node, 'click', () => { fired += 1; }));
  assert.equal(dispatchEventW3C(node, { type: 'click' }), true);
  assert.equal(fired, 1);
  // Throwing capture getter degrades to capture=false, so the record runs
  // in the AT_TARGET bubble group instead of the capture group.
  assert.equal(evilFired, 1);
});

test('invariant m1155: iterator-throwing collections degrade across add/dispatch/remove', () => {
  const node = { _listeners: new Map() };
  const bad = { [Symbol.iterator]() { throw new Error('it-boom'); } };
  node._listeners.set('click', bad);
  assert.doesNotThrow(() => addEventListenerW3C(node, 'click', () => {}));
  assert.doesNotThrow(() => removeEventListenerW3C(node, 'click', () => {}));
  assert.equal(dispatchEventW3C(node, { type: 'click' }), true);
});

test('invariant m1155: removeEventListener skips throwing records without throwing', () => {
  const node = { _listeners: new Map() };
  const evil = {};
  Object.defineProperty(evil, 'handler', { get() { throw new Error('rh-boom'); } });
  node._listeners.set('click', new Set([evil]));
  assert.doesNotThrow(() => removeEventListenerW3C(node, 'click', () => {}));
});

// ---------------------------------------------------------------------------
// Parent chains and explicit pathNodes.
// ---------------------------------------------------------------------------

test('invariant m1155: throwing parentElement/parentNode getters end the chain quietly', () => {
  const throwingParent = {};
  Object.defineProperty(throwingParent, 'parentElement', { get() { throw new Error('pe-boom'); } });
  assert.doesNotThrow(() => computeEventPath(throwingParent, undefined));
  assert.deepEqual(computeEventPath(throwingParent, undefined), [throwingParent]);

  const child = {};
  Object.defineProperty(child, 'parentElement', { get() { throw new Error('pe2-boom'); } });
  Object.defineProperty(child, 'parentNode', { get() { throw new Error('pn-boom'); } });
  let fired = 0;
  addEventListenerW3C(child, 'click', () => { fired += 1; });
  assert.equal(dispatchEventW3C(child, { type: 'click' }), true);
  assert.equal(fired, 1);
});

test('invariant m1155: pathNodes with throwing index getters skip hostile slots', () => {
  const node = createEventTargetNode('div');
  let fired = 0;
  addEventListenerW3C(node, 'click', () => { fired += 1; });
  const pathNodes = [node];
  Object.defineProperty(pathNodes, '0', { get() { throw new Error('idx-boom'); } });
  assert.equal(dispatchEventW3C(node, { type: 'click' }, pathNodes), true);
  assert.equal(fired, 1, 'target listener must still run via the parent-chain fallback');
});

test('invariant m1155: revoked-proxy pathNodes falls back to the parent chain', () => {
  const parent = createEventTargetNode('div');
  const child = createEventTargetNode('span');
  child.parentElement = parent;
  const log = [];
  addEventListenerW3C(parent, 'click', () => log.push('parent'));
  addEventListenerW3C(child, 'click', () => log.push('child'));
  assert.equal(dispatchEventW3C(child, { type: 'click' }, revocable([parent, child])), true);
  assert.deepEqual(log, ['child', 'parent']);
});

// ---------------------------------------------------------------------------
// Event objects: function targets, throwing flag getters, primitives.
// ---------------------------------------------------------------------------

test('invariant m1155: function event objects dispatch to their listeners', () => {
  const node = createEventTargetNode('div');
  let fired = 0;
  addEventListenerW3C(node, 'click', () => { fired += 1; });
  const evt = function () {};
  evt.type = 'click';
  assert.equal(dispatchEventW3C(node, evt), true);
  assert.equal(fired, 1);
});

test('invariant m1155: throwing bubbles/cancelable/defaultPrevented getters degrade to defaults', () => {
  const parent = createEventTargetNode('div');
  const child = createEventTargetNode('span');
  child.parentElement = parent;
  const log = [];
  addEventListenerW3C(child, 'click', () => log.push('child'));
  addEventListenerW3C(parent, 'click', () => log.push('parent'));
  const evt = {
    type: 'click',
    get bubbles() { throw new Error('bub-boom'); },
    get cancelable() { throw new Error('can-boom'); },
    get defaultPrevented() { throw new Error('dp-boom'); },
  };
  assert.equal(dispatchEventW3C(child, evt), true);
  assert.deepEqual(log, ['child', 'parent'], 'throwing bubbles getter defaults to bubbling');
});

test('invariant m1155: primitive event values keep the string-event convenience path', () => {
  const node = createEventTargetNode('div');
  let fired = 0;
  addEventListenerW3C(node, 'click', () => { fired += 1; });
  assert.equal(dispatchEventW3C(node, 'click'), true);
  assert.equal(fired, 1);
  for (const evt of [null, undefined, 42, '', Symbol('x')]) {
    assert.equal(dispatchEventW3C(node, evt), true);
  }
  assert.equal(fired, 1);
});

// ---------------------------------------------------------------------------
// createEventTargetNode hostile construction.
// ---------------------------------------------------------------------------

test('invariant m1155: createEventTargetNode survives null/hostile options and tagNames', () => {
  assert.equal(createEventTargetNode('span', null).tagName, 'SPAN');
  assert.equal(createEventTargetNode({ toString() { throw new Error('tag-boom'); } }).tagName, 'DIV');
  const noParent = createEventTargetNode('div', { get parent() { throw new Error('opt-boom'); } });
  assert.equal(noParent.parentElement, null);
});

test('invariant m1155: frozen parent _children does not break node creation or linkage', () => {
  const parent = Object.freeze({ _children: Object.freeze([]) });
  const node = createEventTargetNode('div', { parent });
  assert.equal(node.parentElement, parent);
  assert.equal(node.parentNode, parent);
});

// ---------------------------------------------------------------------------
// Contract guards that must hold on both versions (error-type consistency).
// ---------------------------------------------------------------------------

test('invariant m1155: dispatch to a primitive/null target throws TypeError (the one intentional throw)', () => {
  for (const target of [null, undefined, 'str', 42, Symbol('t'), 10n]) {
    assert.throws(() => dispatchEventW3C(target, { type: 'click' }), TypeError);
  }
});

test('invariant m1155: __proto__/constructor types round-trip on object stores without pollution', () => {
  const node = { _listeners: {} };
  let fired = 0;
  addEventListenerW3C(node, '__proto__', () => { fired += 1; });
  addEventListenerW3C(node, 'constructor', () => { fired += 10; });
  dispatchEventW3C(node, { type: '__proto__' });
  dispatchEventW3C(node, { type: 'constructor' });
  assert.equal(fired, 11);
  assert.equal(Object.getPrototypeOf(node._listeners), Object.prototype);
  assert.equal({}.polluted, undefined);
  removeAllListenersW3C(node, '__proto__');
  assert.equal(Object.prototype.hasOwnProperty.call(node._listeners, '__proto__'), false);
  dispatchEventW3C(node, { type: '__proto__' });
  assert.equal(fired, 11);
});
