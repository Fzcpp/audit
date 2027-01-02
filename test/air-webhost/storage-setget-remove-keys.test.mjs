import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createMemoryStorage,
  resolveLocalStorage,
  resolveSessionStorage,
} from '../../src/air-webhost/storage.mjs';

test('setItem(k, 5) coerces the value to the string "5"', () => {
  const storage = createMemoryStorage();
  storage.setItem('level', 5);
  assert.equal(storage.getItem('level'), '5');
  assert.equal(typeof storage.getItem('level'), 'string');
  assert.equal(storage.getItem('level') === 5, false);
});

test('numeric coercion matrix: number, boolean, null, undefined, bigint, NaN', () => {
  const storage = createMemoryStorage();
  storage.setItem('int', 42);
  storage.setItem('float', 1.5);
  storage.setItem('negzero', -0);
  storage.setItem('nan', NaN);
  storage.setItem('inf', Infinity);
  storage.setItem('truthy', true);
  storage.setItem('falsy', false);
  storage.setItem('nully', null);
  storage.setItem('undef', undefined);
  storage.setItem('big', 10n);

  assert.equal(storage.getItem('int'), '42');
  assert.equal(storage.getItem('float'), '1.5');
  assert.equal(storage.getItem('negzero'), '0');
  assert.equal(storage.getItem('nan'), 'NaN');
  assert.equal(storage.getItem('inf'), 'Infinity');
  assert.equal(storage.getItem('truthy'), 'true');
  assert.equal(storage.getItem('falsy'), 'false');
  assert.equal(storage.getItem('nully'), 'null');
  assert.equal(storage.getItem('undef'), 'undefined');
  assert.equal(storage.getItem('big'), '10');
  for (const key of ['int', 'falsy', 'nully', 'undef', 'big']) {
    assert.equal(typeof storage.getItem(key), 'string', key);
  }
  assert.equal(storage.length, 10);
});

test('object, array, custom-toString and symbol values coerce via String()', () => {
  const storage = createMemoryStorage();
  storage.setItem('plain-obj', {});
  storage.setItem('arr', [1, 2]);
  storage.setItem('custom', { toString: () => 'OBJ' });
  storage.setItem('sym', Symbol('v'));

  assert.equal(storage.getItem('plain-obj'), '[object Object]');
  assert.equal(storage.getItem('arr'), '1,2');
  assert.equal(storage.getItem('custom'), 'OBJ');
  assert.equal(storage.getItem('sym'), 'Symbol(v)');
  assert.equal(typeof storage.getItem('sym'), 'string');
});

test('setItem() with a single argument stores the string "undefined"', () => {
  const storage = createMemoryStorage();
  storage.setItem('only-key');
  assert.equal(storage.getItem('only-key'), 'undefined');
  assert.equal(storage.length, 1);
});

test('keys are coerced to strings: numeric, boolean, null, undefined, bigint keys', () => {
  const storage = createMemoryStorage();
  storage.setItem(7, 'seven');
  storage.setItem(true, 'true-key');
  storage.setItem(null, 'null-key');
  storage.setItem(undefined, 'undefined-key');
  storage.setItem(10n, 'bigint-key');
  storage.setItem({ toString: () => 'KOBJ' }, 'obj-key-value');
  storage.setItem(Symbol('k'), 'symbol-key-value');

  assert.equal(storage.getItem('7'), 'seven');
  assert.equal(storage.getItem(7), 'seven');
  assert.equal(storage.getItem('true'), 'true-key');
  assert.equal(storage.getItem(true), 'true-key');
  assert.equal(storage.getItem('null'), 'null-key');
  assert.equal(storage.getItem(null), 'null-key');
  assert.equal(storage.getItem('undefined'), 'undefined-key');
  assert.equal(storage.getItem(undefined), 'undefined-key');
  assert.equal(storage.getItem('10'), 'bigint-key');
  assert.equal(storage.getItem('KOBJ'), 'obj-key-value');
  assert.equal(storage.getItem('Symbol(k)'), 'symbol-key-value');
  // getItem / removeItem coerce the lookup key the same way.
  storage.removeItem(7);
  assert.equal(storage.getItem('7'), null);
  storage.removeItem(true);
  assert.equal(storage.getItem('true'), null);
  assert.equal(storage.length, 5);
});

test('getItem of an absent key returns strict null, never undefined or ""', () => {
  const storage = createMemoryStorage();
  assert.equal(storage.getItem('missing'), null);
  assert.equal(storage.getItem('missing') === null, true);
  assert.equal(storage.getItem('missing') === undefined, false);
  assert.equal(storage.getItem('missing') === '', false);
  assert.equal(storage.getItem(''), null);
  storage.setItem('present', '1');
  assert.equal(storage.getItem('absent'), null);
  storage.removeItem('present');
  assert.equal(storage.getItem('present'), null);
  assert.equal(storage.getItem('present') === undefined, false);
  // No-argument / undefined lookups must not fabricate a value.
  assert.equal(storage.getItem(), null);
  assert.equal(storage.getItem(undefined), null);
});

test('removeItem removes cleanly and is idempotent (double remove is a no-op)', () => {
  const storage = createMemoryStorage({ a: '1', b: '2', c: '3' });
  assert.equal(storage.removeItem('b'), undefined);
  assert.equal(storage.getItem('b'), null);
  assert.equal(storage.length, 2);
  assert.equal('b' in storage, false);
  assert.doesNotThrow(() => storage.removeItem('b'));
  assert.equal(storage.length, 2);
  assert.doesNotThrow(() => storage.removeItem('never-existed'));
  assert.doesNotThrow(() => storage.removeItem(''));
  assert.equal(storage.length, 2);
  assert.equal(storage.getItem('a'), '1');
  assert.equal(storage.getItem('c'), '3');
  // Removing by coerced key works for numeric keys too.
  storage.setItem(9, 'nine');
  storage.removeItem('9');
  assert.equal(storage.getItem(9), null);
  assert.equal(storage.length, 2);
});

test('setItem/removeItem/clear return undefined', () => {
  const storage = createMemoryStorage({ x: '1' });
  assert.equal(storage.setItem('y', '2'), undefined);
  assert.equal(storage.removeItem('y'), undefined);
  assert.equal(storage.clear(), undefined);
  assert.equal(storage.length, 0);
});

test('length and key(i) stay consistent through inserts, overwrite and removal', () => {
  const storage = createMemoryStorage();
  assert.equal(storage.length, 0);
  assert.equal(storage.key(0), null);

  storage.setItem('a', '1');
  storage.setItem('b', '2');
  storage.setItem('c', '3');
  assert.equal(storage.length, 3);
  assert.deepEqual([storage.key(0), storage.key(1), storage.key(2)], ['a', 'b', 'c']);
  assert.equal(storage.key(3), null);
  assert.equal(storage.key(99), null);
  assert.equal(storage.key(-1), null);

  // Overwrite keeps position and length.
  storage.setItem('b', '2-updated');
  assert.equal(storage.length, 3);
  assert.deepEqual([storage.key(0), storage.key(1), storage.key(2)], ['a', 'b', 'c']);
  assert.equal(storage.getItem('b'), '2-updated');

  // Removal shifts later keys up.
  storage.removeItem('a');
  assert.equal(storage.length, 2);
  assert.deepEqual([storage.key(0), storage.key(1), storage.key(2)], ['b', 'c', null]);

  // Remove + re-add moves the key to the end.
  storage.removeItem('b');
  storage.setItem('b', '2-again');
  assert.deepEqual([storage.key(0), storage.key(1)], ['c', 'b']);

  // Full sweep agrees with length.
  const seen = [];
  for (let i = 0; i < storage.length; i += 1) seen.push(storage.key(i));
  assert.deepEqual(seen, ['c', 'b']);
  assert.equal(storage.key(storage.length), null);
});

test('key(index) truncates fractions and accepts numeric strings', () => {
  const storage = createMemoryStorage({ first: '1', second: '2' });
  assert.equal(storage.key(0.9), 'first');
  assert.equal(storage.key(1.9), 'second');
  assert.equal(storage.key('1'), 'second');
  assert.equal(storage.key('0'), 'first');
  assert.equal(storage.key(undefined), null);
  assert.equal(storage.key(), null);
  assert.equal(storage.key(NaN), null);
});

test('clear() empties everything and is idempotent', () => {
  const storage = createMemoryStorage({ a: '1', b: '' });
  storage.setItem('c', '3');
  assert.equal(storage.length, 3);
  storage.clear();
  assert.equal(storage.length, 0);
  assert.equal(storage.getItem('a'), null);
  assert.equal(storage.getItem('b'), null);
  assert.equal(storage.getItem('c'), null);
  assert.equal(storage.key(0), null);
  assert.equal('a' in storage, false);
  assert.doesNotThrow(() => storage.clear());
  assert.equal(storage.length, 0);
  // Storage stays usable after clear.
  storage.setItem('a', 'after-clear');
  assert.equal(storage.getItem('a'), 'after-clear');
  assert.equal(storage.length, 1);
  assert.equal(storage.key(0), 'a');
});

test('distinct keys are isolated; keys are case-sensitive; empty key works', () => {
  const storage = createMemoryStorage();
  storage.setItem('Key', 'upper');
  storage.setItem('key', 'lower');
  storage.setItem('KEY', 'caps');
  storage.setItem('', 'empty-key-value');
  storage.setItem('a', 'only-a');

  assert.equal(storage.getItem('Key'), 'upper');
  assert.equal(storage.getItem('key'), 'lower');
  assert.equal(storage.getItem('KEY'), 'caps');
  assert.equal(storage.getItem(''), 'empty-key-value');
  assert.equal(storage.length, 5);

  storage.removeItem('Key');
  assert.equal(storage.getItem('Key'), null);
  assert.equal(storage.getItem('key'), 'lower');
  assert.equal(storage.getItem('KEY'), 'caps');
  assert.equal(storage.length, 4);

  // Value containing another key's name does not leak across keys.
  storage.setItem('a', 'key');
  assert.equal(storage.getItem('a'), 'key');
  assert.equal(storage.getItem('key'), 'lower');
});

test('unicode keys and values round-trip unchanged', () => {
  const storage = createMemoryStorage();
  storage.setItem('中文键', '中文值');
  storage.setItem('emoji-🔑', '值🎮');
  assert.equal(storage.getItem('中文键'), '中文值');
  assert.equal(storage.getItem('emoji-🔑'), '值🎮');
  assert.equal(storage.length, 2);
  assert.equal(storage.key(0), '中文键');
});

test('named property access ls.foo mirrors getItem/setItem with string coercion', () => {
  const storage = createMemoryStorage();
  storage.foo = 5;
  assert.equal(storage.getItem('foo'), '5');
  assert.equal(storage.foo, '5');
  assert.equal(typeof storage.foo, 'string');

  storage.setItem('bar', 'via-method');
  assert.equal(storage.bar, 'via-method');

  // Missing named read is undefined; missing getItem is null.
  assert.equal(storage.missing, undefined);
  assert.equal(storage.getItem('missing'), null);

  // Named overwrite and delete stay in sync with the method surface.
  storage.foo = 'updated';
  assert.equal(storage.getItem('foo'), 'updated');
  assert.equal(delete storage.foo, true);
  assert.equal(storage.getItem('foo'), null);
  assert.equal(storage.foo, undefined);
  assert.equal(storage.length, 1);

  // Named writes of null/undefined coerce like setItem.
  storage.nv = null;
  storage.uv = undefined;
  assert.equal(storage.getItem('nv'), 'null');
  assert.equal(storage.getItem('uv'), 'undefined');
  assert.equal(storage.nv, 'null');
  assert.equal(storage.uv, 'undefined');

  // Bracket access and numeric-like names behave as ordinary string keys.
  storage['bracket-key'] = 9;
  assert.equal(storage.getItem('bracket-key'), '9');
  storage['2'] = 'two-named';
  assert.equal(storage.getItem('2'), 'two-named');
  assert.equal(storage.getItem(2), 'two-named');
  assert.equal(storage[2], 'two-named');

  // removeItem is visible through named reads immediately.
  storage.removeItem('bar');
  assert.equal(storage.bar, undefined);
  assert.equal('bar' in storage, false);
});

test('built-in names win over stored keys under the same name (module contract)', () => {
  const storage = createMemoryStorage();
  storage.setItem('length', 'LENVAL');
  storage.setItem('clear', 'CLRVAL');
  storage.setItem('getItem', 'GIVAL');
  storage.setItem('setItem', 'SIVAL');
  storage.setItem('removeItem', 'RIVAL');
  storage.setItem('key', 'KEYVAL');
  storage.setItem('normal', 'n');

  // The stored values stay reachable via the method surface...
  assert.equal(storage.getItem('length'), 'LENVAL');
  assert.equal(storage.getItem('clear'), 'CLRVAL');
  assert.equal(storage.getItem('getItem'), 'GIVAL');
  assert.equal(storage.getItem('setItem'), 'SIVAL');
  assert.equal(storage.getItem('removeItem'), 'RIVAL');
  assert.equal(storage.getItem('key'), 'KEYVAL');
  assert.equal(storage.length, 7);
  assert.deepEqual(
    [storage.key(0), storage.key(1), storage.key(2), storage.key(3), storage.key(4), storage.key(5), storage.key(6)],
    ['length', 'clear', 'getItem', 'setItem', 'removeItem', 'key', 'normal'],
  );

  // ...while dot access still resolves to the real built-ins.
  assert.equal(typeof storage.length, 'number');
  assert.equal(storage.length, 7);
  assert.equal(typeof storage.getItem, 'function');
  assert.equal(typeof storage.setItem, 'function');
  assert.equal(typeof storage.removeItem, 'function');
  assert.equal(typeof storage.key, 'function');
  assert.equal(typeof storage.clear, 'function');
  assert.equal(storage.key(0), 'length');

  // Named writes/deletes cannot shadow or destroy the built-ins.
  storage.length = 999;
  assert.equal(storage.length, 7);
  assert.equal(storage.getItem('length'), 'LENVAL');
  storage.clear = 'shadow-attempt';
  storage.getItem = 'shadow-attempt';
  assert.equal(typeof storage.clear, 'function');
  assert.equal(typeof storage.getItem, 'function');
  assert.equal(delete storage.setItem, true);
  assert.equal(typeof storage.setItem, 'function');
  assert.equal(storage.getItem('setItem'), 'SIVAL');

  // removeItem / clear by method still operate on built-in-named keys.
  storage.removeItem('length');
  assert.equal(storage.getItem('length'), null);
  assert.equal(storage.length, 6);
  storage.clear();
  assert.equal(storage.length, 0);
  assert.equal(storage.getItem('clear'), null);
  assert.equal(storage.key(0), null);
});

test('methods are callable detached (no receiver corruption)', () => {
  const storage = createMemoryStorage({ saved: 'yes' });
  const getItem = storage.getItem;
  const setItem = storage.setItem;
  const removeItem = storage.removeItem;
  const key = storage.key;
  const clear = storage.clear;

  assert.equal(getItem('saved'), 'yes');
  setItem('detached', '1');
  assert.equal(storage.getItem('detached'), '1');
  assert.equal(key(1), 'detached');
  removeItem('detached');
  assert.equal(storage.getItem('detached'), null);
  clear();
  assert.equal(storage.length, 0);
});

test('seed values are coerced to strings on construction', () => {
  const fromObject = createMemoryStorage({ count: 5, enabled: true, missing: null });
  assert.equal(fromObject.getItem('count'), '5');
  assert.equal(typeof fromObject.getItem('count'), 'string');
  assert.equal(fromObject.getItem('enabled'), 'true');
  assert.equal(fromObject.getItem('missing'), 'null');

  const fromMap = createMemoryStorage(new Map([['n', 7]]));
  assert.equal(fromMap.getItem('n'), '7');

  const fromPairs = createMemoryStorage([['n', 8]]);
  assert.equal(fromPairs.getItem('n'), '8');

  // Built-in-named seeds keep built-ins winning on dot access.
  const builtinSeeded = createMemoryStorage({ length: 'L', clear: 'C' });
  assert.equal(typeof builtinSeeded.length, 'number');
  assert.equal(builtinSeeded.length, 2);
  assert.equal(typeof builtinSeeded.clear, 'function');
  assert.equal(builtinSeeded.getItem('length'), 'L');
  assert.equal(builtinSeeded.getItem('clear'), 'C');
});

test('two instances stay isolated; resolver instances do not share state', () => {
  const a = createMemoryStorage();
  const b = createMemoryStorage();
  a.setItem('setting', 'from-a');
  assert.equal(a.getItem('setting'), 'from-a');
  assert.equal(b.getItem('setting'), null);
  assert.equal(b.length, 0);

  const local = resolveLocalStorage({}, {});
  const session = resolveSessionStorage({}, {});
  local.setItem('level', 3);
  session.setItem('level', 9);
  assert.equal(local.getItem('level'), '3');
  assert.equal(session.getItem('level'), '9');
  session.removeItem('level');
  assert.equal(session.getItem('level'), null);
  assert.equal(local.getItem('level'), '3');
  local.clear();
  assert.equal(local.getItem('level'), null);
});

test('hostile key/value coercions throw typed errors with cause and leave storage unmodified', () => {
  const storage = createMemoryStorage({ a: '1' });
  const cause = new Error('coerce failure');
  const hostile = { toString() { throw cause; } };
  assert.throws(() => storage.setItem('b', hostile), (err) => err && err.code === 'WEBHOST_STORAGE_STRING_COERCE_FAILED' && err.cause === cause);
  assert.throws(() => storage.setItem(hostile, '2'), (err) => err && err.code === 'WEBHOST_STORAGE_STRING_COERCE_FAILED' && err.cause === cause);
  assert.throws(() => storage.removeItem(hostile), (err) => err && err.code === 'WEBHOST_STORAGE_STRING_COERCE_FAILED');
  assert.equal(storage.length, 1);
  assert.equal(storage.getItem('a'), '1');
  assert.equal(storage.getItem('b'), null);
});
