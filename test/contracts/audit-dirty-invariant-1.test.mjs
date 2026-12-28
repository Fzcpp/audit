import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DIRTY_MASK,
  DIRTY_LEVEL,
  isMask,
  isLevel,
  maskToLevel,
  levelToMask,
  levelToSchedulerMask,
  schedulerMaskToLevel,
  normalizeDirtyToMask,
  normalizeDirtyToLevel,
} from '../../src/contracts/dirty.mjs';

// M1160 hardening pins for src/contracts/dirty.mjs:
// - hostile `options` (throwing getter, throwing Proxy traps, revoked Proxy,
//   inherited/polluted-prototype inputKind) fail closed with the contract
//   TypeError and never leak the host error type/message;
// - hostile *values* (throwing Symbol.toPrimitive/toString, revoked Proxy,
//   BigInt, boxed numbers, null-prototype objects) fail with RangeError while
//   isMask/isLevel stay total predicates that never throw.

function capture(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail('expected the call to throw');
}

function assertContractTypeError(fn, fnName, leakedNeedle) {
  const err = capture(fn);
  assert.ok(err instanceof TypeError, `${fnName} must throw TypeError, got ${err && err.constructor && err.constructor.name}: ${err && err.message}`);
  assert.ok(err.message.startsWith(`${fnName}:`), `message must be prefixed with ${fnName}:, got ${err.message}`);
  assert.ok(err.message.includes('options.inputKind must be explicitly "mask" or "level"'), `message must state the inputKind contract, got ${err.message}`);
  if (leakedNeedle) {
    assert.ok(!err.message.includes(leakedNeedle), `host error text must not leak into the contract message, got ${err.message}`);
  }
  return err;
}

function assertRangeError(fn, labelNeedle, leakedNeedle) {
  const err = capture(fn);
  assert.ok(err instanceof RangeError, `must throw RangeError, got ${err && err.constructor && err.constructor.name}: ${err && err.message}`);
  if (labelNeedle) {
    assert.ok(err.message.includes(labelNeedle), `message must include ${labelNeedle}, got ${err.message}`);
  }
  if (leakedNeedle) {
    assert.ok(!err.message.includes(leakedNeedle), `host error text must not leak into the contract message, got ${err.message}`);
  }
  return err;
}

function revokedProxy() {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function hostileValues() {
  return [
    Object.create(null),
    { [Symbol.toPrimitive]() { throw new Error('HOSTILE-STP-1160'); } },
    { toString() { throw new Error('HOSTILE-TS-1160'); } },
    new Proxy({}, { get(target, prop) { if (prop === Symbol.toPrimitive || prop === 'toString' || prop === 'valueOf') throw new Error('HOSTILE-GET-1160'); return undefined; } }),
    revokedProxy(),
    Symbol('mask'),
    1n,
    0n,
    new Number(1),
    new String('1'),
  ];
}

test('throwing own inputKind getters surface as the contract TypeError, never the host error', () => {
  for (const thrown of [new RangeError('HOSTILE-GETTER-1160'), new TypeError('HOSTILE-GETTER-1160'), new Error('HOSTILE-GETTER-1160')]) {
    const options = {};
    Object.defineProperty(options, 'inputKind', { enumerable: true, get() { throw thrown; } });
    assertContractTypeError(() => normalizeDirtyToMask(1, options), 'normalizeDirtyToMask', 'HOSTILE-GETTER-1160');
    assertContractTypeError(() => normalizeDirtyToLevel(1, options), 'normalizeDirtyToLevel', 'HOSTILE-GETTER-1160');
  }
});

test('throwing Proxy traps and revoked-Proxy options fail closed with the contract TypeError', () => {
  const getTrapThrows = new Proxy({}, { get() { throw new RangeError('HOSTILE-PROXY-GET-1160'); } });
  assertContractTypeError(() => normalizeDirtyToMask(1, getTrapThrows), 'normalizeDirtyToMask', 'HOSTILE-PROXY-GET-1160');
  assertContractTypeError(() => normalizeDirtyToLevel(1, getTrapThrows), 'normalizeDirtyToLevel', 'HOSTILE-PROXY-GET-1160');

  const descriptorTrapThrows = new Proxy({ inputKind: 'mask' }, { getOwnPropertyDescriptor() { throw new Error('HOSTILE-PROXY-DESC-1160'); } });
  assertContractTypeError(() => normalizeDirtyToMask(1, descriptorTrapThrows), 'normalizeDirtyToMask', 'HOSTILE-PROXY-DESC-1160');

  // A Proxy that hides its own inputKind behind the descriptor trap must not be
  // reachable through the get trap either: declaration must be own + readable.
  const hidingProxy = new Proxy({ inputKind: 'mask' }, { getOwnPropertyDescriptor() { return undefined; } });
  assertContractTypeError(() => normalizeDirtyToMask(1, hidingProxy), 'normalizeDirtyToMask');
  assertContractTypeError(() => normalizeDirtyToLevel(1, hidingProxy), 'normalizeDirtyToLevel');

  const revoked = revokedProxy();
  assertContractTypeError(() => normalizeDirtyToMask(1, revoked), 'normalizeDirtyToMask', 'revoked');
  assertContractTypeError(() => normalizeDirtyToLevel(1, revoked), 'normalizeDirtyToLevel', 'revoked');
});

test('only an OWN inputKind declaration counts: inherited and polluted-prototype values are rejected', () => {
  const inherited = Object.create({ inputKind: 'mask' });
  assertContractTypeError(() => normalizeDirtyToMask(1, inherited), 'normalizeDirtyToMask');
  assertContractTypeError(() => normalizeDirtyToLevel(1, inherited), 'normalizeDirtyToLevel');

  const deepInherited = Object.create(Object.create({ inputKind: 'level' }));
  assertContractTypeError(() => normalizeDirtyToMask(1, deepInherited), 'normalizeDirtyToMask');

  // A throwing getter on the prototype chain must not leak either.
  const evilProto = {};
  Object.defineProperty(evilProto, 'inputKind', { get() { throw new Error('HOSTILE-PROTO-1160'); } });
  assertContractTypeError(() => normalizeDirtyToMask(1, Object.create(evilProto)), 'normalizeDirtyToMask', 'HOSTILE-PROTO-1160');

  // Polluted Object.prototype must not silently choose the semantics of `1`.
  Object.prototype.inputKind = 'mask';
  try {
    assertContractTypeError(() => normalizeDirtyToMask(1, {}), 'normalizeDirtyToMask');
    assertContractTypeError(() => normalizeDirtyToLevel(1, {}), 'normalizeDirtyToLevel');
  } finally {
    delete Object.prototype.inputKind;
  }
  assert.equal({}.inputKind, undefined);
});

test('non-object options carry no declaration, including functions with an own inputKind property', () => {
  const fnOptions = () => {};
  fnOptions.inputKind = 'mask';
  assertContractTypeError(() => normalizeDirtyToMask(1, fnOptions), 'normalizeDirtyToMask');
  assertContractTypeError(() => normalizeDirtyToLevel(1, fnOptions), 'normalizeDirtyToLevel');
  for (const options of ['mask', 1, true, Symbol('mask'), 1n, undefined, null]) {
    assertContractTypeError(() => normalizeDirtyToMask(1, options), 'normalizeDirtyToMask');
    assertContractTypeError(() => normalizeDirtyToLevel(1, options), 'normalizeDirtyToLevel');
  }
});

test('inputKind must be the exact primitive string: no boxing, coercion, trimming, or case folding', () => {
  const badKinds = [
    new String('mask'),
    { valueOf: () => 'mask', toString: () => 'mask' },
    ['mask'],
    1,
    0,
    true,
    null,
    undefined,
    Symbol('mask'),
    'Mask',
    'MASK',
    ' mask',
    'mask ',
    'mask\n',
    'level ',
    '',
  ];
  for (const inputKind of badKinds) {
    assertContractTypeError(() => normalizeDirtyToMask(1, { inputKind }), 'normalizeDirtyToMask');
    assertContractTypeError(() => normalizeDirtyToLevel(1, { inputKind }), 'normalizeDirtyToLevel');
  }
});

test('legitimate own declarations still work: data, getter-with-receiver, non-enumerable, frozen, null-prototype, class instance, transparent Proxy', () => {
  assert.equal(normalizeDirtyToMask(1, { inputKind: 'mask' }), DIRTY_MASK.LAYOUT);
  assert.equal(normalizeDirtyToLevel(1, { inputKind: 'level' }), DIRTY_LEVEL.FIELD);

  // The getter runs exactly once with the options object as receiver.
  let reads = 0;
  let receiver = null;
  const viaGetter = {
    _kind: 'level',
    get inputKind() {
      reads += 1;
      receiver = this;
      return this._kind;
    },
  };
  assert.equal(normalizeDirtyToMask(1, viaGetter), DIRTY_MASK.FIELD);
  assert.equal(reads, 1);
  assert.equal(receiver, viaGetter);

  const nonEnumerable = {};
  Object.defineProperty(nonEnumerable, 'inputKind', { value: 'mask', enumerable: false });
  assert.equal(normalizeDirtyToMask(4, nonEnumerable), DIRTY_MASK.FIELD);

  assert.equal(normalizeDirtyToMask(1, Object.freeze({ inputKind: 'mask' })), DIRTY_MASK.LAYOUT);

  const nullProtoOptions = Object.create(null);
  nullProtoOptions.inputKind = 'level';
  assert.equal(normalizeDirtyToMask(1, nullProtoOptions), DIRTY_MASK.FIELD);

  class Options { constructor() { this.inputKind = 'mask'; } }
  assert.equal(normalizeDirtyToLevel(4, new Options()), DIRTY_LEVEL.FIELD);

  assert.equal(normalizeDirtyToMask(2, new Proxy({ inputKind: 'mask' }, {})), DIRTY_MASK.GEOM);

  // Extra unrelated keys are ignored, and __proto__ keys do not pollute.
  const parsed = JSON.parse('{"inputKind":"mask","__proto__":{"polluted1160":1},"extra":true}');
  assert.equal(normalizeDirtyToMask(1, parsed), DIRTY_MASK.LAYOUT);
  assert.equal({}.polluted1160, undefined);
  assert.equal(Object.prototype.polluted1160, undefined);
});

test('hostile input values reject with RangeError everywhere and never leak host error text', () => {
  for (const bad of hostileValues()) {
    assertRangeError(() => maskToLevel(bad), 'maskToLevel');
    assertRangeError(() => levelToMask(bad), 'levelToMask');
    assertRangeError(() => levelToSchedulerMask(bad), 'levelToSchedulerMask');
    assertRangeError(() => schedulerMaskToLevel(bad), 'schedulerMaskToLevel');
    assertRangeError(() => normalizeDirtyToMask(bad, { inputKind: 'mask' }), 'normalizeDirtyToMask');
    assertRangeError(() => normalizeDirtyToMask(bad, { inputKind: 'level' }), 'levelToMask');
    assertRangeError(() => normalizeDirtyToLevel(bad, { inputKind: 'level' }), 'normalizeDirtyToLevel');
    assertRangeError(() => normalizeDirtyToLevel(bad, { inputKind: 'mask' }), 'maskToLevel');
  }
  // Sentinel check on the two classic hostile shapes.
  assertRangeError(() => maskToLevel({ [Symbol.toPrimitive]() { throw new Error('HOSTILE-STP-1160'); } }), 'maskToLevel', 'HOSTILE-STP-1160');
  assertRangeError(() => levelToMask({ toString() { throw new Error('HOSTILE-TS-1160'); } }), 'levelToMask', 'HOSTILE-TS-1160');
});

test('isMask/isLevel are total predicates: false (never a throw) for every hostile value', () => {
  for (const bad of hostileValues()) {
    assert.equal(isMask(bad), false);
    assert.equal(isLevel(bad), false);
  }
  for (let mask = 0; mask <= 7; mask += 1) assert.equal(isMask(mask), true);
  for (let level = 0; level <= 3; level += 1) assert.equal(isLevel(level), true);
});

test('-0 canonicalizes to +0 through every exported converter, in both normalize directions', () => {
  const zeroResults = [
    maskToLevel(-0),
    levelToMask(-0),
    levelToSchedulerMask(-0),
    schedulerMaskToLevel(-0),
    normalizeDirtyToMask(-0, { inputKind: 'mask' }),
    normalizeDirtyToMask(-0, { inputKind: 'level' }),
    normalizeDirtyToLevel(-0, { inputKind: 'mask' }),
    normalizeDirtyToLevel(-0, { inputKind: 'level' }),
  ];
  for (const result of zeroResults) {
    assert.ok(Object.is(result, 0), `expected +0, got ${result}`);
    assert.ok(!Object.is(result, -0), 'result must not be -0');
  }
});

test('BigInt and boxed-number inputs are rejected as RangeError, never coerced or mixed', () => {
  for (const bad of [0n, 1n, 3n, 7n, -1n, new Number(0), new Number(3)]) {
    assert.equal(isMask(bad), false);
    assert.equal(isLevel(bad), false);
    assertRangeError(() => maskToLevel(bad), 'maskToLevel');
    assertRangeError(() => levelToMask(bad), 'levelToMask');
    assertRangeError(() => normalizeDirtyToMask(bad, { inputKind: 'mask' }));
    assertRangeError(() => normalizeDirtyToLevel(bad, { inputKind: 'level' }));
  }
});

test('callers objects are never mutated and the frozen canonical enums cannot be rewritten', () => {
  const options = { inputKind: 'mask' };
  assert.equal(normalizeDirtyToMask(1, options), DIRTY_MASK.LAYOUT);
  assert.deepEqual(options, { inputKind: 'mask' });
  assert.deepEqual(Object.keys(options), ['inputKind']);

  const badValue = { nested: [1, 2] };
  assertRangeError(() => maskToLevel(badValue));
  assert.deepEqual(badValue, { nested: [1, 2] });

  for (const [table, key, value] of [[DIRTY_MASK, 'LAYOUT', 1], [DIRTY_MASK, 'ALL', 7], [DIRTY_LEVEL, 'LAYOUT', 3], [DIRTY_LEVEL, 'CLEAN', 0]]) {
    assert.ok(Object.isFrozen(table));
    assert.equal(Reflect.set(table, key, 99), false, `${key} rewrite must be refused`);
    assert.equal(table[key], value);
    const descriptor = Object.getOwnPropertyDescriptor(table, key);
    assert.equal(descriptor.writable, false);
    assert.equal(descriptor.configurable, false);
    assert.equal(descriptor.value, value);
  }
  assert.equal(DIRTY_MASK.LAYOUT | DIRTY_MASK.GEOM | DIRTY_MASK.FIELD, DIRTY_MASK.ALL);
});

test('valid-domain conversion tables are unchanged by the hardening', () => {
  const expectedMaskToLevel = [DIRTY_LEVEL.CLEAN, DIRTY_LEVEL.LAYOUT, DIRTY_LEVEL.GEOM, DIRTY_LEVEL.LAYOUT, DIRTY_LEVEL.FIELD, DIRTY_LEVEL.LAYOUT, DIRTY_LEVEL.GEOM, DIRTY_LEVEL.LAYOUT];
  for (let mask = 0; mask <= 7; mask += 1) {
    assert.equal(maskToLevel(mask), expectedMaskToLevel[mask]);
    assert.equal(normalizeDirtyToMask(mask, { inputKind: 'mask' }), mask);
    assert.equal(normalizeDirtyToLevel(mask, { inputKind: 'mask' }), expectedMaskToLevel[mask]);
    assert.equal(schedulerMaskToLevel(maskToLevel(mask) === DIRTY_LEVEL.FIELD ? 1 : maskToLevel(mask) === DIRTY_LEVEL.GEOM ? 2 : maskToLevel(mask) === DIRTY_LEVEL.LAYOUT ? 4 : 0) >= 0, true);
  }
  const expectedLevelToMask = [DIRTY_MASK.NONE, DIRTY_MASK.FIELD, DIRTY_MASK.GEOM, DIRTY_MASK.LAYOUT];
  const expectedSchedulerMask = [0, 1, 2, 4];
  for (let level = 0; level <= 3; level += 1) {
    assert.equal(levelToMask(level), expectedLevelToMask[level]);
    assert.equal(levelToSchedulerMask(level), expectedSchedulerMask[level]);
    assert.equal(schedulerMaskToLevel(expectedSchedulerMask[level]), level);
    assert.equal(maskToLevel(levelToMask(level)), level);
    assert.equal(normalizeDirtyToMask(level, { inputKind: 'level' }), expectedLevelToMask[level]);
    assert.equal(normalizeDirtyToLevel(level, { inputKind: 'level' }), level);
    assert.equal(normalizeDirtyToLevel(expectedLevelToMask[level], { inputKind: 'mask' }), level);
  }
});
