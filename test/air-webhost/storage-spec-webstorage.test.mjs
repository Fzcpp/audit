import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createMemoryStorage,
  resolveLocalStorage,
  resolveSessionStorage,
} from '../../src/air-webhost/storage.mjs';

test('getItem of a missing key returns strict null, never undefined', () => {
  const storage = createMemoryStorage();
  assert.equal(storage.getItem('missing'), null);
  assert.equal(storage.getItem('missing') === null, true);
  assert.equal(storage.getItem('missing') === undefined, false);
  storage.setItem('present', '1');
  assert.equal(storage.getItem('absent'), null);
  storage.removeItem('present');
  assert.equal(storage.getItem('present'), null);
});

test('empty string value is stored and distinct from a missing key', () => {
  const storage = createMemoryStorage();
  storage.setItem('empty', '');
  assert.equal(storage.getItem('empty'), '');
  assert.equal(storage.getItem('empty') === null, false);
  assert.equal('empty' in storage, true);
  assert.equal(storage.length, 1);
  assert.equal(storage.key(0), 'empty');
  assert.equal(storage.getItem('never-set'), null);
  assert.equal('never-set' in storage, false);
});

test('setItem coerces keys and values with DOMString conversion', () => {
  const storage = createMemoryStorage();
  storage.setItem('undef', undefined);
  storage.setItem('nully', null);
  storage.setItem('num', 42);
  storage.setItem('bool', true);
  storage.setItem(7, 'seven');
  storage.setItem(null, 'null-key');
  storage.setItem(undefined, 'undefined-key');
  assert.equal(storage.getItem('undef'), 'undefined');
  assert.equal(storage.getItem('nully'), 'null');
  assert.equal(storage.getItem('num'), '42');
  assert.equal(storage.getItem('bool'), 'true');
  assert.equal(storage.getItem('7'), 'seven');
  assert.equal(storage.getItem(null), 'null-key');
  assert.equal(storage.getItem('null'), 'null-key');
  assert.equal(storage.getItem(undefined), 'undefined-key');
  assert.equal(storage.getItem('undefined'), 'undefined-key');
  assert.equal(storage.length, 7);
});

test('removeItem of a non-existent key is a silent no-op', () => {
  const storage = createMemoryStorage({ kept: '1' });
  assert.doesNotThrow(() => storage.removeItem('never-existed'));
  assert.doesNotThrow(() => storage.removeItem(''));
  assert.equal(storage.length, 1);
  assert.equal(storage.getItem('kept'), '1');
  storage.removeItem('kept');
  assert.doesNotThrow(() => storage.removeItem('kept'));
  assert.equal(storage.length, 0);
});

test('key(index) is consistent with length across inserts, overwrites and removals', () => {
  const storage = createMemoryStorage();
  storage.setItem('a', '1');
  storage.setItem('b', '2');
  storage.setItem('c', '3');
  assert.equal(storage.key(0), 'a');
  assert.equal(storage.key(1), 'b');
  assert.equal(storage.key(2), 'c');
  assert.equal(storage.key(3), null);

  storage.removeItem('a');
  assert.equal(storage.length, 2);
  assert.equal(storage.key(0), 'b');
  assert.equal(storage.key(1), 'c');
  assert.equal(storage.key(2), null);

  storage.setItem('b', '2-updated');
  assert.equal(storage.length, 2);
  assert.equal(storage.key(0), 'b');
  assert.equal(storage.getItem('b'), '2-updated');

  storage.removeItem('missing');
  assert.equal(storage.length, 2);
  assert.equal(storage.key(0), 'b');

  const seen = [];
  for (let i = 0; i < storage.length; i += 1) seen.push(storage.key(i));
  assert.deepEqual(seen, ['b', 'c']);
});

test('clear() empties every key consistently', () => {
  const storage = createMemoryStorage({ a: '1', b: '' });
  storage.setItem('c', '3');
  assert.equal(storage.length, 3);
  storage.clear();
  assert.equal(storage.length, 0);
  assert.equal(storage.getItem('a'), null);
  assert.equal(storage.getItem('b'), null);
  assert.equal(storage.key(0), null);
  assert.doesNotThrow(() => storage.clear());
  assert.equal(storage.length, 0);
});

test('key(index) truncates like Web IDL unsigned long and fails closed on throwing coercions', () => {
  const storage = createMemoryStorage({ first: '1', second: '2' });
  assert.equal(storage.key(0.9), 'first');
  assert.equal(storage.key(1.9), 'second');
  assert.equal(storage.key('0'), 'first');
  assert.equal(storage.key('1'), 'second');
  assert.equal(storage.key(-1), null);
  assert.equal(storage.key(-0.5), 'first');
  assert.equal(storage.key(Number.NaN), null);
  assert.equal(storage.key(Number.POSITIVE_INFINITY), null);
  assert.equal(storage.key(Number.NEGATIVE_INFINITY), null);
  assert.equal(storage.key(2), null);
  assert.equal(storage.key(2 ** 32), 'first');
  assert.equal(storage.key(4294967297), 'second');
  assert.equal(storage.key(0n), 'first');

  const isIndexFailure = (err) => err && err.code === 'WEBHOST_STORAGE_INDEX_COERCE_FAILED' && err.cause instanceof Error;
  assert.throws(() => storage.key(Symbol('idx')), isIndexFailure);
  const idxCause = new Error('idx boom');
  assert.throws(
    () => storage.key({ valueOf() { throw idxCause; } }),
    (err) => isIndexFailure(err) && err.cause === idxCause,
  );
  assert.throws(() => storage.key(Object.create(null)), isIndexFailure);
});

test('throwing toString/toPrimitive fail closed with typed code and cause without mutating storage', () => {
  const storage = createMemoryStorage({ kept: '1' });
  const toStringCause = new Error('toString boom');
  const toPrimitiveCause = new Error('toPrimitive boom');
  const throwingToString = { toString() { throw toStringCause; } };
  const throwingToPrimitive = { [Symbol.toPrimitive]() { throw toPrimitiveCause; } };
  const nullPrototype = Object.create(null);
  const isStringFailure = (err) => err && err.code === 'WEBHOST_STORAGE_STRING_COERCE_FAILED' && err.cause instanceof Error;

  assert.throws(() => storage.getItem(throwingToString), (err) => isStringFailure(err) && err.cause === toStringCause);
  assert.throws(() => storage.getItem(throwingToPrimitive), (err) => isStringFailure(err) && err.cause === toPrimitiveCause);
  assert.throws(() => storage.getItem(nullPrototype), isStringFailure);
  assert.equal(storage.getItem(Symbol('sym')), null);

  assert.throws(() => storage.setItem('hostile-value', throwingToString), isStringFailure);
  assert.equal(storage.getItem('hostile-value'), null);
  assert.throws(() => storage.setItem('hostile-value-2', throwingToPrimitive), isStringFailure);
  assert.equal(storage.getItem('hostile-value-2'), null);
  assert.throws(() => storage.setItem('hostile-value-3', nullPrototype), isStringFailure);
  assert.equal(storage.getItem('hostile-value-3'), null);

  assert.throws(() => storage.setItem(throwingToString, 'hostile-key'), isStringFailure);
  assert.equal(storage.getItem(''), null);
  assert.equal(storage.length, 1);
  assert.equal(storage.getItem('kept'), '1');

  storage.setItem('', 'keep-empty');
  assert.throws(() => storage.removeItem(throwingToString), isStringFailure);
  assert.equal(storage.getItem(''), 'keep-empty');

  assert.throws(() => { storage.namedHostile = throwingToString; }, isStringFailure);
  assert.equal(storage.getItem('namedHostile'), null);

  assert.throws(() => storage.key(throwingToString), (err) => err && err.code === 'WEBHOST_STORAGE_INDEX_COERCE_FAILED' && err.cause === toStringCause);
});

test('seed constructors fail closed on hostile keys, values and throwing getters', () => {
  const seedCause = new Error('seed boom');
  const throwingToString = { toString() { throw seedCause; } };
  const isStringFailure = (err) => err && err.code === 'WEBHOST_STORAGE_STRING_COERCE_FAILED' && err.cause === seedCause;

  assert.throws(() => createMemoryStorage(new Map([[throwingToString, 'map-hostile'], ['good', 2]])), isStringFailure);
  assert.throws(() => createMemoryStorage([['arr-good', '2'], ['arr-hostile', throwingToString]]), isStringFailure);

  const getterCause = new Error('getter boom');
  assert.throws(
    () => createMemoryStorage({
      get exploding() { throw getterCause; },
      ok: 1,
    }),
    (err) => err && err.code === 'WEBHOST_STORAGE_SEED_GETTER_FAILED' && err.cause === getterCause,
  );

  const seeded = createMemoryStorage(new Map([[Symbol('s'), Symbol('v')]]));
  assert.equal(seeded.getItem('Symbol(s)'), 'Symbol(v)');
});

test('JSON round-trip of saved settings survives a session boundary (tutorial flag pattern)', () => {
  const settingsKey = 'crossy-road-tutorial-v1';
  const firstSession = createMemoryStorage();
  assert.equal(firstSession.getItem(settingsKey), null);

  const settings = { dismissed: true, level: 3, muted: false, name: '中文' };
  firstSession.setItem(settingsKey, JSON.stringify(settings));
  assert.deepEqual(JSON.parse(firstSession.getItem(settingsKey)), settings);

  const persisted = firstSession.getItem(settingsKey);
  const secondSession = createMemoryStorage({ [settingsKey]: persisted });
  assert.deepEqual(JSON.parse(secondSession.getItem(settingsKey)), settings);
  assert.equal(secondSession.getItem('missing-setting'), null);
  assert.deepEqual(JSON.parse(secondSession.getItem(settingsKey) ?? '{}'), settings);
});

test('named property access reads, writes and deletes stored keys; built-ins always win', () => {
  const storage = createMemoryStorage({ alpha: '1', beta: 2 });
  assert.equal(storage.alpha, '1');
  assert.equal(storage.beta, '2');
  assert.equal(storage.missing, undefined);
  assert.equal(typeof storage.getItem, 'function');
  assert.equal(typeof storage.setItem, 'function');
  assert.equal(typeof storage.removeItem, 'function');
  assert.equal(typeof storage.key, 'function');
  assert.equal(typeof storage.clear, 'function');
  assert.equal(storage.length, 2);

  storage.gamma = 3;
  assert.equal(storage.getItem('gamma'), '3');
  assert.equal(storage.gamma, '3');
  assert.equal(storage.length, 3);
  assert.equal(storage.key(2), 'gamma');

  storage.alpha = 'updated';
  assert.equal(storage.getItem('alpha'), 'updated');
  assert.equal(storage.alpha, 'updated');

  assert.equal(delete storage.gamma, true);
  assert.equal(storage.getItem('gamma'), null);
  assert.equal(storage.gamma, undefined);
  assert.equal(storage.length, 2);

  storage.getItem = 'shadow-attempt';
  assert.equal(typeof storage.getItem, 'function');
  assert.equal(storage.getItem('alpha'), 'updated');
  storage.length = 999;
  assert.equal(storage.length, 2);
  delete storage.getItem;
  assert.equal(typeof storage.getItem, 'function');
  assert.equal(storage.getItem('alpha'), 'updated');
});

test('stored keys shadowing Object.prototype members stay reachable via getItem/key', () => {
  const storage = createMemoryStorage();
  storage.setItem('constructor', 'c1');
  storage.setItem('toString', 't1');
  storage.setItem('hasOwnProperty', 'h1');
  storage.setItem('__proto__', 'p1');

  assert.equal(storage.getItem('constructor'), 'c1');
  assert.equal(storage.getItem('toString'), 't1');
  assert.equal(storage.getItem('hasOwnProperty'), 'h1');
  assert.equal(storage.getItem('__proto__'), 'p1');
  // Named access resolves the stored value, not the inherited member
  // (WHATWG named getter wins for non-built-in names).
  assert.equal(storage.constructor, 'c1');
  assert.equal(storage.toString, 't1');
  assert.equal(storage.hasOwnProperty, 'h1');
  assert.equal(storage.__proto__, 'p1');
  assert.equal(Object.keys(storage).includes('constructor'), true);
  assert.equal(Object.keys(storage).includes('toString'), true);
  assert.equal(Object.keys(storage).includes('__proto__'), true);
  assert.deepEqual(Object.getOwnPropertyDescriptor(storage, 'toString'), {
    value: 't1', writable: true, enumerable: true, configurable: true,
  });
  assert.equal(Object.prototype.p1, undefined);
  assert.equal({}.p1, undefined);
  assert.equal(Object.getPrototypeOf(storage), Object.prototype);

  assert.equal(storage.key(0), 'constructor');
  assert.equal(storage.key(1), 'toString');
  assert.equal(storage.key(2), 'hasOwnProperty');
  assert.equal(storage.key(3), '__proto__');
  assert.equal(storage.length, 4);
});

test('named writes to inherited names (__proto__/toString/constructor) store instead of falling through to the prototype', () => {
  const storage = createMemoryStorage();

  storage.__proto__ = 'via-named';
  assert.equal(storage.length, 1);
  assert.equal(storage.getItem('__proto__'), 'via-named');
  assert.equal(storage.__proto__, 'via-named');
  assert.equal(storage.key(0), '__proto__');
  assert.equal(Object.keys(storage).includes('__proto__'), true);
  // The write must not have mutated the prototype chain.
  assert.equal(Object.getPrototypeOf(storage), Object.prototype);
  assert.equal({}.viaNamed, undefined);
  assert.equal(Object.prototype.viaNamed, undefined);

  storage.toString = 'ts-val';
  storage.constructor = 'ctor-val';
  storage.hasOwnProperty = 'hop-val';
  assert.equal(storage.getItem('toString'), 'ts-val');
  assert.equal(storage.getItem('constructor'), 'ctor-val');
  assert.equal(storage.getItem('hasOwnProperty'), 'hop-val');
  assert.equal(storage.toString, 'ts-val');
  assert.equal(storage.constructor, 'ctor-val');
  assert.equal(storage.hasOwnProperty, 'hop-val');
  assert.equal(storage.length, 4);
  assert.equal(Object.keys(storage).includes('toString'), true);
  assert.equal(Object.keys(storage).includes('constructor'), true);

  assert.equal(delete storage.__proto__, true);
  assert.equal(storage.getItem('__proto__'), null);
  assert.equal(storage.__proto__, undefined);
  assert.equal(storage.length, 3);

  // Unstored inherited names: named read is a missing key (undefined),
  // never the inherited member or the prototype object.
  const fresh = createMemoryStorage();
  assert.equal(fresh.__proto__, undefined);
  assert.equal('__proto__' in fresh, false);
  assert.equal(Object.getOwnPropertyDescriptor(fresh, '__proto__'), undefined);
  assert.equal(typeof fresh.toString, 'function');
});

test('Object.defineProperty routes to the named setter for stored keys', () => {
  const storage = createMemoryStorage();

  Object.defineProperty(storage, 'y', {
    value: '2', enumerable: true, configurable: true, writable: true,
  });
  assert.equal(storage.getItem('y'), '2');
  assert.equal(storage.y, '2');
  assert.equal(storage.length, 1);
  assert.equal(Object.keys(storage).includes('y'), true);
  assert.deepEqual(Object.getOwnPropertyDescriptor(storage, 'y'), {
    value: '2', writable: true, enumerable: true, configurable: true,
  });
  // Plain definitions stay map-backed: deletable by name like a write.
  assert.equal(delete storage.y, true);
  assert.equal(storage.getItem('y'), null);

  Object.defineProperty(storage, '__proto__', {
    value: 'dp-val', enumerable: true, configurable: true,
  });
  assert.equal(storage.getItem('__proto__'), 'dp-val');
  assert.equal(storage.__proto__, 'dp-val');
  assert.equal(Object.getPrototypeOf(storage), Object.prototype);
  assert.equal(Object.keys(storage).includes('__proto__'), true);
});

test('Object.freeze/seal/preventExtensions on non-empty storage complete without Proxy-invariant errors', () => {
  const frozen = createMemoryStorage({ alpha: '1', beta: '' });
  assert.doesNotThrow(() => Object.freeze(frozen));
  assert.equal(Object.isFrozen(frozen), true);
  // Stored keys stay enumerable own properties after freezing.
  assert.equal(Object.keys(frozen).includes('alpha'), true);
  assert.equal(Object.keys(frozen).includes('beta'), true);
  assert.equal(Object.getOwnPropertyDescriptor(frozen, 'alpha').value, '1');
  assert.equal(Object.getOwnPropertyDescriptor(frozen, 'beta').value, '');
  assert.equal(Object.getOwnPropertyDescriptor(frozen, 'alpha').configurable, false);
  assert.equal(frozen.alpha, '1');
  assert.equal(frozen.getItem('alpha'), '1');

  // Named writes to a frozen storage are rejected (strict mode throws),
  // exactly like writes to a frozen plain object.
  assert.throws(() => { frozen.delta = '4'; }, TypeError);
  assert.throws(() => { frozen.alpha = 'changed'; }, TypeError);
  assert.equal(frozen.getItem('delta'), null);
  assert.equal(frozen.getItem('alpha'), '1');

  // The Storage methods keep operating on the backing map.
  frozen.setItem('gamma', '3');
  assert.equal(frozen.getItem('gamma'), '3');
  assert.equal(frozen.length, 3);
  assert.equal(frozen.gamma, '3');
  // A key added via setItem after freezing is not an own property
  // (Proxy invariant: it cannot be materialized on a non-extensible
  // target), but a second freeze still does not throw.
  assert.equal(Object.getOwnPropertyDescriptor(frozen, 'gamma'), undefined);
  assert.doesNotThrow(() => Object.freeze(frozen));
  assert.equal(Object.keys(frozen).includes('gamma'), false);

  const sealed = createMemoryStorage({ one: '1' });
  assert.doesNotThrow(() => Object.seal(sealed));
  assert.equal(Object.isSealed(sealed), true);
  assert.equal(Object.keys(sealed).includes('one'), true);
  assert.equal(Object.getOwnPropertyDescriptor(sealed, 'one').value, '1');
  // Sealing keeps properties writable.
  sealed.one = 'changed';
  assert.equal(sealed.getItem('one'), 'changed');

  const prevented = createMemoryStorage({ two: '2' });
  assert.doesNotThrow(() => Object.preventExtensions(prevented));
  assert.equal(Object.isExtensible(prevented), false);
  assert.equal(Object.keys(prevented).includes('two'), true);
  assert.equal(Object.getOwnPropertyDescriptor(prevented, 'two').value, '2');

  const frozenProto = createMemoryStorage(JSON.parse('{"__proto__":"pp","toString":"tt"}'));
  assert.equal(frozenProto.getItem('__proto__'), 'pp');
  assert.doesNotThrow(() => Object.freeze(frozenProto));
  assert.equal(Object.getOwnPropertyDescriptor(frozenProto, '__proto__').value, 'pp');
  assert.equal(Object.getOwnPropertyDescriptor(frozenProto, 'toString').value, 'tt');
  assert.equal(Object.getPrototypeOf(frozenProto), Object.prototype);

  const frozenEmpty = createMemoryStorage();
  assert.doesNotThrow(() => Object.freeze(frozenEmpty));
  assert.equal(Object.isFrozen(frozenEmpty), true);
});

test('enumeration surfaces stored keys with descriptors and the in operator', () => {
  const storage = createMemoryStorage({ alpha: '1', beta: '' });
  const keys = Object.keys(storage);
  assert.deepEqual(keys.slice(0, 2), ['alpha', 'beta']);
  assert.equal(keys.includes('getItem'), true);
  assert.equal(keys.includes('length'), true);
  assert.equal('alpha' in storage, true);
  assert.equal('beta' in storage, true);
  assert.equal('gamma' in storage, false);
  assert.equal('getItem' in storage, true);
  assert.equal('length' in storage, true);

  assert.deepEqual(Object.getOwnPropertyDescriptor(storage, 'alpha'), {
    value: '1', writable: true, enumerable: true, configurable: true,
  });
  assert.deepEqual(Object.getOwnPropertyDescriptor(storage, 'beta'), {
    value: '', writable: true, enumerable: true, configurable: true,
  });
  assert.equal(Object.getOwnPropertyDescriptor(storage, 'gamma'), undefined);
  assert.equal(Object.hasOwn(storage, 'alpha'), true);
  assert.equal(Object.hasOwn(storage, 'gamma'), false);

  const entries = Object.entries(storage).filter(([k]) => k === 'alpha' || k === 'beta');
  assert.deepEqual(entries, [['alpha', '1'], ['beta', '']]);

  storage.removeItem('beta');
  assert.equal('beta' in storage, false);
  assert.equal(Object.keys(storage).includes('beta'), false);
  assert.equal(Object.getOwnPropertyDescriptor(storage, 'beta'), undefined);
});

test('two memory storages are fully isolated; a shared backing instance shares across handles', () => {
  const a = createMemoryStorage();
  const b = createMemoryStorage();
  a.setItem('shared-name', 'from-a');
  assert.equal(a.getItem('shared-name'), 'from-a');
  assert.equal(b.getItem('shared-name'), null);
  assert.equal(b.length, 0);
  b.setItem('shared-name', 'from-b');
  assert.equal(a.getItem('shared-name'), 'from-a');
  a.clear();
  assert.equal(a.length, 0);
  assert.equal(b.getItem('shared-name'), 'from-b');

  const backing = createMemoryStorage({ seeded: 'yes' });
  const handleOne = resolveLocalStorage({ localStorage: backing });
  const handleTwo = resolveLocalStorage({ localStorage: backing });
  assert.equal(handleOne, backing);
  assert.equal(handleTwo, backing);
  handleOne.setItem('via-one', '1');
  assert.equal(handleTwo.getItem('via-one'), '1');
  assert.equal(backing.getItem('via-one'), '1');
});

test('resolveLocalStorage and resolveSessionStorage keep local and session areas separate', () => {
  const local = resolveLocalStorage({}, {});
  const session = resolveSessionStorage({}, {});
  assert.notEqual(local, session);
  local.setItem('level', 'local-level');
  session.setItem('level', 'session-level');
  assert.equal(local.getItem('level'), 'local-level');
  assert.equal(session.getItem('level'), 'session-level');
  session.removeItem('level');
  assert.equal(session.getItem('level'), null);
  assert.equal(local.getItem('level'), 'local-level');

  const freshLocal = resolveLocalStorage({}, {});
  const freshSession = resolveSessionStorage({}, {});
  assert.equal(freshLocal.getItem('level'), null);
  assert.equal(freshSession.getItem('level'), null);
  assert.equal(freshLocal.length, 0);
  assert.equal(freshSession.length, 0);
});

test('resolvers pass through injected storage-like implementations unchanged', () => {
  const injected = {
    getItem(key) { return 'v:' + String(key); },
    setItem() {},
    removeItem() {},
  };
  assert.equal(resolveLocalStorage({ localStorage: injected }), injected);
  assert.equal(resolveLocalStorage(null, { localStorage: injected }), injected);
  assert.equal(resolveSessionStorage({ sessionStorage: injected }), injected);
  assert.equal(resolveSessionStorage(null, { sessionStorage: injected }), injected);
  assert.equal(injected.getItem('k'), 'v:k');
});

test('resolvers seed plain-object, Map and array content and fail closed on hostile coercion', () => {
  const throwingToString = { toString() { throw new Error('resolve boom'); } };

  const seededLocal = resolveLocalStorage({ localStorage: { prefill: 'yes', count: 2 } });
  assert.equal(seededLocal.getItem('prefill'), 'yes');
  assert.equal(seededLocal.getItem('count'), '2');
  assert.equal(seededLocal.length, 2);

  const seededSession = resolveSessionStorage(null, { sessionStorage: { seed: 'yes' } });
  assert.equal(seededSession.getItem('seed'), 'yes');
  assert.equal(seededSession.seed, 'yes');

  const envSeeded = resolveLocalStorage(null, { localStorage: [['a', '1']] });
  assert.equal(envSeeded.getItem('a'), '1');

  assert.throws(
    () => resolveLocalStorage({ localStorage: { hostile: throwingToString } }),
    (err) => err && err.code === 'WEBHOST_STORAGE_STRING_COERCE_FAILED',
  );
});
