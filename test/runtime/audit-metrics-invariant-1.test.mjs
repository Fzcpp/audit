import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createMetrics,
  FALLBACK_REASON_CODES,
  FALLBACK_REASON_COUNT,
  FALLBACK_REASON_KEYS,
} from '../../src/runtime/metrics.mjs';

function evilPrimitive() {
  return {
    [Symbol.toPrimitive]() { throw new Error('prim boom'); },
  };
}

function primGetProxy() {
  return new Proxy({}, {
    get(_target, prop) {
      if (prop === Symbol.toPrimitive || prop === 'toString' || prop === 'valueOf') {
        throw new Error('prim get boom');
      }
      return undefined;
    },
  });
}

function revokedProxy() {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function throwingToStringTag() {
  return {
    [Symbol.toPrimitive]() { throw new Error('prim boom'); },
    get [Symbol.toStringTag]() { throw new Error('tag get'); },
  };
}

test('invariant: Symbol count/code throw RangeError with a diagnostic instead of a conversion TypeError (M1173-1)', () => {
  const m = createMetrics();
  assert.throws(() => m.recordSlotWrite(Symbol('count')), RangeError);
  assert.throws(() => m.recordFallback(Symbol('code')), RangeError);
  assert.throws(() => m.recordFallback(1, Symbol('count')), RangeError);
  assert.equal(m.slotWrites, 0);
  assert.deepEqual(m.snapshot().fallbackCounts, new Array(FALLBACK_REASON_COUNT).fill(0));
});

test('invariant: throwing Symbol.toPrimitive count/code throw RangeError, not the alien error (M1173-2)', () => {
  const m = createMetrics();
  assert.throws(() => m.recordSlotWrite(evilPrimitive()), RangeError);
  assert.throws(() => m.recordFallback(evilPrimitive()), RangeError);
  assert.throws(() => m.recordFallback(1, evilPrimitive()), RangeError);
  assert.equal(m.slotWrites, 0);
  assert.equal(m.snapshot().fallbackCounts[1], 0);
});

test('invariant: hostile primitive-access proxy throws RangeError (M1173-3)', () => {
  const m = createMetrics();
  assert.throws(() => m.recordSlotWrite(primGetProxy()), RangeError);
  assert.throws(() => m.recordFallback(primGetProxy()), RangeError);
  assert.throws(() => m.recordKernelStep(primGetProxy()), RangeError);
  assert.throws(() => m.recordMeasureText(primGetProxy()), RangeError);
});

test('invariant: null-prototype and self-returning valueOf values throw RangeError (M1173-4)', () => {
  const m = createMetrics();
  assert.throws(() => m.recordSlotWrite(Object.create(null)), RangeError);
  assert.throws(() => m.recordFallback(Object.create(null)), RangeError);
  const self = { valueOf() { return self; } };
  assert.throws(() => m.recordSlotWrite(self), RangeError);
  assert.throws(() => m.recordFallback(self), RangeError);
});

test('invariant: every recorder reports RangeError carrying the offending value (M1173-5)', () => {
  const m = createMetrics();
  assert.throws(() => m.recordKernelStep(-5), /recordKernelStep.*got -5/);
  assert.throws(() => m.recordMeasureText(-5), /recordMeasureText.*got -5/);
  assert.throws(() => m.recordFallback(1, -5), /recordFallback.*got -5/);
  assert.throws(() => m.recordSlotWrite(-5), /recordSlotWrite.*got -5/);
  assert.throws(() => m.recordFallback(99), /fallback reason code.*got 99/);
});

test('invariant: invalid counts never mutate counters (M1173-6)', () => {
  const m = createMetrics();
  m.recordSlotWrite(3);
  m.recordKernelStep(2);
  m.recordMeasureText(4);
  m.recordFallback(1, 5);
  for (const bad of [-1, 1.5, NaN, Infinity, '2', 2n, null, {}, []]) {
    assert.throws(() => m.recordSlotWrite(bad), RangeError);
    assert.throws(() => m.recordKernelStep(bad), RangeError);
    assert.throws(() => m.recordMeasureText(bad), RangeError);
    assert.throws(() => m.recordFallback(1, bad), RangeError);
  }
  assert.equal(m.slotWrites, 3);
  assert.equal(m.tierCounts.patchSlots, 3);
  assert.equal(m.tierCounts.kernelSteps, 2);
  assert.equal(m.tierCounts.measureTextCalls, 4);
  assert.equal(m.snapshot().fallbackCounts[1], 5);
});

test('invariant: OK reason code is a no-op but still validates count first (M1173-7)', () => {
  const m = createMetrics();
  m.recordFallback(FALLBACK_REASON_CODES.OK);
  assert.equal(m.snapshot().fallbackCounts[FALLBACK_REASON_CODES.OK], 0);
  assert.throws(() => m.recordFallback(FALLBACK_REASON_CODES.OK, NaN), RangeError);
  assert.throws(() => m.recordFallback(FALLBACK_REASON_CODES.OK, Symbol('x')), RangeError);
  assert.equal(m.snapshot().fallbackCounts[FALLBACK_REASON_CODES.OK], 0);
});

test('invariant: fallback code boundary is exactly [0, FALLBACK_REASON_COUNT - 1] (M1173-8)', () => {
  const m = createMetrics();
  m.recordFallback(FALLBACK_REASON_COUNT - 1, 2);
  assert.equal(m.snapshot().fallbackCounts[FALLBACK_REASON_COUNT - 1], 2);
  assert.throws(() => m.recordFallback(FALLBACK_REASON_COUNT), RangeError);
  assert.throws(() => m.recordFallback(-1), RangeError);
  assert.throws(() => m.recordFallback(1.5), RangeError);
  assert.throws(() => m.recordFallback('1'), RangeError);
  assert.throws(() => m.recordFallback(1n), RangeError);
});

test('invariant: snapshot arrays are independent copies and snapshot mutation never leaks back (M1173-9)', () => {
  const m = createMetrics();
  m.recordFallback(1, 2);
  const snap = m.snapshot();
  assert.notEqual(snap.fallbackCounts, snap.fallbackReasonCounts);
  snap.fallbackCounts[1] = 999;
  snap.fallbackReasonCounts[1] = 888;
  snap.tierCounts.l1 = 999;
  const again = m.snapshot();
  assert.equal(again.fallbackCounts[1], 2);
  assert.equal(again.fallbackReasonCounts[1], 2);
  assert.equal(again.tierCounts.l1, 0);
  assert.equal(m.fallbackCounts[1], 2);
});

test('invariant: explicit undefined count defaults to 1 and -0 counts as zero (M1173-10)', () => {
  const m = createMetrics();
  m.recordSlotWrite(undefined);
  assert.equal(m.slotWrites, 1);
  m.recordKernelStep(-0);
  assert.equal(m.tierCounts.kernelSteps, 0);
  assert.ok(!Object.is(m.tierCounts.kernelSteps, -0));
  m.recordFallback(-0, 1);
  assert.equal(m.snapshot().fallbackCounts[0], 0);
});

test('invariant: exported reason tables stay consistent and frozen (M1173-11)', () => {
  assert.equal(FALLBACK_REASON_COUNT, 12);
  assert.equal(FALLBACK_REASON_KEYS.length, FALLBACK_REASON_COUNT);
  assert.deepEqual([...FALLBACK_REASON_KEYS], Object.keys(FALLBACK_REASON_CODES));
  for (const key of FALLBACK_REASON_KEYS) {
    assert.ok(Number.isInteger(FALLBACK_REASON_CODES[key]));
  }
  assert.ok(Object.isFrozen(FALLBACK_REASON_CODES));
  assert.ok(Object.isFrozen(FALLBACK_REASON_KEYS));
});

test('invariant: revoked proxy count/code throw RangeError with [unprintable] sentinel (M1173-13)', () => {
  const m = createMetrics();
  const revoked = revokedProxy();
  for (const call of [
    () => m.recordSlotWrite(revoked),
    () => m.recordKernelStep(revoked),
    () => m.recordMeasureText(revoked),
    () => m.recordFallback(revoked),
    () => m.recordFallback(1, revoked),
  ]) {
    assert.throws(call, RangeError);
    assert.throws(call, /\[unprintable\]/);
  }
  assert.equal(m.slotWrites, 0);
  assert.equal(m.tierCounts.kernelSteps, 0);
  assert.equal(m.tierCounts.measureTextCalls, 0);
  assert.deepEqual(m.snapshot().fallbackCounts, new Array(FALLBACK_REASON_COUNT).fill(0));
});

test('invariant: throwing Symbol.toStringTag count/code throw RangeError with [unprintable] sentinel (M1173-14)', () => {
  const m = createMetrics();
  const evil = throwingToStringTag();
  for (const call of [
    () => m.recordSlotWrite(evil),
    () => m.recordKernelStep(evil),
    () => m.recordMeasureText(evil),
    () => m.recordFallback(evil),
    () => m.recordFallback(1, evil),
  ]) {
    assert.throws(call, RangeError);
    assert.throws(call, /\[unprintable\]/);
  }
  assert.equal(m.slotWrites, 0);
  assert.deepEqual(m.snapshot().fallbackCounts, new Array(FALLBACK_REASON_COUNT).fill(0));
});

test('invariant: reset zeroes every counter and returns the same metrics object (M1173-12)', () => {
  const m = createMetrics();
  m.recordSlotWrite(5);
  m.recordKernelStep(1);
  m.recordMeasureText(1);
  m.recordFallback(3, 2);
  m.tierCounts.l1 += 1;
  const returned = m.reset();
  assert.equal(returned, m);
  assert.equal(m.slotWrites, 0);
  assert.deepEqual(m.snapshot().fallbackCounts, new Array(FALLBACK_REASON_COUNT).fill(0));
  assert.equal(m.tierCounts.l1, 0);
  assert.equal(m.tierCounts.kernelSteps, 0);
});
