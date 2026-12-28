import test from 'node:test';
import assert from 'node:assert/strict';

import { createTemplateRegistry } from '../../src/runtime/templates.mjs';
import { InstanceStore } from '../../src/runtime/instances.mjs';

// M1176 rework pins (rev-m1176-0b2 P2 follow-up): mountInstance must
// classify initialSlotValues without ever letting a hostile host
// operation leak its error text. A revoked Proxy and a Proxy whose
// ownKeys/getOwnPropertyDescriptor/getPrototypeOf traps throw must all
// surface as the established plain-object contract TypeError, with the
// allocated slot released exactly once. The classification reads the
// prototype first (in its own try/catch), then Array.isArray, then
// Object.keys - each wrapped - so no step depends on host behavior for
// revoked proxies (Array.isArray itself throws on a revoked Proxy in
// current engines and must never reach the outer rethrow).

const LEAK = 'HOSTILE-1176-REWORK';
const PLAIN_OBJECT_MESSAGE = 'mountInstance: initialSlotValues must be a plain object of fieldName -> value';

function capture(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail('expected the call to throw');
}

function assertPlainObjectContract(fn) {
  const err = capture(fn);
  assert.ok(err instanceof TypeError, `must throw TypeError, got ${err && err.constructor && err.constructor.name}: ${err && err.message}`);
  assert.equal(err.message, PLAIN_OBJECT_MESSAGE);
  assert.ok(!err.message.includes(LEAK), `host error text must not leak, got ${err.message}`);
  assert.ok(!err.message.includes('revoked'), `revoked-proxy host text must not leak, got ${err.message}`);
  return err;
}

function revokedProxy() {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function makeStore() {
  const registry = createTemplateRegistry();
  registry.register({
    templateId: 'inv2.basic',
    componentShapeKey: 'shape:inv2',
    skeletonElementCount: 0,
    fields: [
      { name: 'a', type: 'f32', default: 1.5, byteOffset: 0 },
      { name: 'c', type: 'u32', default: 7, byteOffset: 0 },
    ],
    slots: [
      { name: 'p', type: 'progress', fieldName: 'a' },
      { name: 'v', type: 'visibility' },
    ],
  });
  const store = new InstanceStore(registry);
  return { registry, store };
}

test('revoked-proxy initialSlotValues rejects with the plain-object contract and releases the slot', () => {
  const { store } = makeStore();
  assertPlainObjectContract(() => store.mountInstance('inv2.basic', revokedProxy()));
  assert.equal(store.mountedCount, 0);
  // The freed slot is reused with clean defaults on the next valid mount.
  const h = store.mountInstance('inv2.basic');
  assert.equal(h.slotIndex, 0);
  assert.equal(store.readField(h, 'a'), 1.5);
  assert.equal(store.mountedCount, 1);
});

test('proxy ownKeys trap throwing host text is remapped to the plain-object contract', () => {
  const { store } = makeStore();
  const hostile = new Proxy({}, {
    ownKeys() { throw new Error(LEAK); },
    getOwnPropertyDescriptor() { return { enumerable: true, configurable: true }; },
  });
  assertPlainObjectContract(() => store.mountInstance('inv2.basic', hostile));
  assert.equal(store.mountedCount, 0);
  const h = store.mountInstance('inv2.basic', { a: 2.5 });
  assert.equal(store.readField(h, 'a'), 2.5);
});

test('proxy getOwnPropertyDescriptor trap throwing host text is remapped to the plain-object contract', () => {
  const { store } = makeStore();
  const hostile = new Proxy({ a: 4 }, {
    getOwnPropertyDescriptor() { throw new Error(LEAK); },
  });
  assertPlainObjectContract(() => store.mountInstance('inv2.basic', hostile));
  assert.equal(store.mountedCount, 0);
  const h = store.mountInstance('inv2.basic');
  assert.equal(store.readField(h, 'a'), 1.5);
});

test('proxy getPrototypeOf trap throwing host text is remapped to the plain-object contract', () => {
  const { store } = makeStore();
  const hostile = new Proxy({ a: 4 }, {
    getPrototypeOf() { throw new Error(LEAK); },
  });
  assertPlainObjectContract(() => store.mountInstance('inv2.basic', hostile));
  assert.equal(store.mountedCount, 0);
});

test('arrays, array proxies, and functions keep the established plain-object rejection', () => {
  const { store } = makeStore();
  assertPlainObjectContract(() => store.mountInstance('inv2.basic', []));
  assertPlainObjectContract(() => store.mountInstance('inv2.basic', [1, 2]));
  assertPlainObjectContract(() => store.mountInstance('inv2.basic', new Proxy([], {})));
  assertPlainObjectContract(() => store.mountInstance('inv2.basic', () => {}));
  assert.equal(store.mountedCount, 0);
});

test('throwing value getter still propagates its own error and releases the slot (established shape)', () => {
  const { store } = makeStore();
  const hostile = new Proxy({ a: 4 }, {
    get(target, prop) {
      if (prop === 'a') throw new Error(LEAK);
      return target[prop];
    },
  });
  const err = capture(() => store.mountInstance('inv2.basic', hostile));
  assert.equal(err.message, LEAK);
  assert.equal(store.mountedCount, 0);
  const h = store.mountInstance('inv2.basic');
  assert.equal(h.slotIndex, 0);
  assert.equal(store.readField(h, 'a'), 1.5);
});

test('accepted shapes stay accepted: plain, null-prototype, and inherited-property objects', () => {
  const { store } = makeStore();
  const plain = store.mountInstance('inv2.basic', { a: 3.25 });
  assert.equal(store.readField(plain, 'a'), 3.25);
  const bare = Object.create(null);
  bare.a = 4.5;
  const hb = store.mountInstance('inv2.basic', bare);
  assert.equal(store.readField(hb, 'a'), 4.5);
  // Inherited keys keep the own-property contract: defaults survive.
  const inherited = Object.create({ a: 5, nope: 1 });
  const hh = store.mountInstance('inv2.basic', inherited);
  assert.equal(store.readField(hh, 'a'), 1.5);
  assert.equal(store.mountedCount, 3);
});

test('repeated hostile mounts never leak slots or slotIds', () => {
  const { store } = makeStore();
  const hostileKeys = new Proxy({}, { ownKeys() { throw new Error(LEAK); } });
  for (let i = 0; i < 3; i += 1) {
    assertPlainObjectContract(() => store.mountInstance('inv2.basic', revokedProxy()));
    assertPlainObjectContract(() => store.mountInstance('inv2.basic', hostileKeys));
    assert.equal(store.mountedCount, 0);
  }
  const h = store.mountInstance('inv2.basic', { a: 9 });
  assert.equal(store.readField(h, 'a'), 9);
  assert.equal(store.mountedCount, 1);
});
