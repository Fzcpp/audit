import test from 'node:test';
import assert from 'node:assert/strict';

import { createRuntime } from '../../src/runtime/slots-update.mjs';
import {
  absoluteRect,
  canUseG0,
  g0MissReason,
  getOffset,
  hitTest,
  invalidateG0,
  relativeRect,
  resolveG0Route,
  setG0Guard,
  setOffset,
} from '../../src/runtime/geometry.mjs';

// M1172 hardening pins for src/runtime/geometry.mjs:
// - hostile numeric inputs (throwing Symbol.toPrimitive/toString, revoked
//   Proxy, null-prototype, BigInt, boxed numbers) fail with the contract
//   TypeError and never leak the host error type/message;
// - hostile guards/states/handles (throwing getters, throwing Proxy traps,
//   revoked Proxy) fail closed: setters throw the contract TypeError,
//   canUseG0/g0MissReason/resolveG0Route never throw and never leak;
// - guard/state fields are read exactly once, so a flip-flop getter cannot
//   smuggle an unvalidated value past validation or change its own verdict;
// - -0 canonicalizes to +0 in stored offsets and guard epochs; finite
//   doubles that overflow f32 are rejected without mutation;
// - invalidateG0 returns a snapshot: mutating it cannot resurrect the
//   stored baseline. Caller objects are never mutated.
function capture(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail('expected the call to throw');
}

function assertContractTypeError(fn, prefix, leakedNeedle) {
  const err = capture(fn);
  assert.ok(err instanceof TypeError, `must throw TypeError, got ${err && err.constructor && err.constructor.name}: ${err && err.message}`);
  assert.ok(err.message.startsWith(prefix), `message must be prefixed with ${prefix}, got ${err.message}`);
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

function makeRuntime() {
  const runtime = createRuntime({
    templates: [{
      templateId: 'geo.inv1',
      componentShapeKey: 'shape:geo-inv1',
      skeletonElementCount: 0,
      fields: [],
      slots: [],
    }],
  });
  return runtime;
}

function mountBox(runtime, values = {}) {
  return runtime.mountInstance('geo.inv1', {
    'rect.x0': 10,
    'rect.y0': 20,
    'rect.x1': 110,
    'rect.y1': 70,
    ...values,
  });
}

const GOOD_GUARD = { widthChanged: false, advancesChanged: false, metricsRev: 0, rootPx: 16 };

function hostileValues() {
  return [
    { [Symbol.toPrimitive]() { throw new Error('HOSTILE-STP-1172'); } },
    { toString() { throw new Error('HOSTILE-TS-1172'); } },
    { valueOf() { throw new Error('HOSTILE-VO-1172'); } },
    new Proxy({}, {
      get(target, prop) {
        if (prop === Symbol.toPrimitive || prop === 'toString' || prop === 'valueOf') {
          throw new Error('HOSTILE-GET-1172');
        }
        return undefined;
      },
    }),
    revokedProxy(),
    Object.create(null),
    1n,
    0n,
    new Number(1),
    Symbol('num'),
    [1],
    {},
  ];
}

test('hostile numeric inputs reject with the contract TypeError in setOffset and hitTest, never leaking host text', () => {
  const runtime = makeRuntime();
  const h = mountBox(runtime);
  runtime.takeDirty(h);
  for (const bad of hostileValues()) {
    assertContractTypeError(() => setOffset(h, bad, 0), 'setOffset.x: expected finite number', 'HOSTILE');
    assertContractTypeError(() => setOffset(h, 0, bad), 'setOffset.y: expected finite number', 'HOSTILE');
    assertContractTypeError(() => hitTest([h], bad, 0), 'hitTest.x: expected finite number', 'HOSTILE');
    assertContractTypeError(() => hitTest([h], 0, bad), 'hitTest.y: expected finite number', 'HOSTILE');
  }
  // No rejected call mutated offset, dirty state, or hit behaviour.
  assert.deepEqual(getOffset(h), { x: 0, y: 0 });
  assert.equal(runtime.getDirty(h).flags, 0);
  assert.equal(hitTest([h], 15, 25), h);

  // Sentinel checks on the classic hostile shapes.
  assertContractTypeError(
    () => setOffset(h, { [Symbol.toPrimitive]() { throw new Error('HOSTILE-STP-1172'); } }, 0),
    'setOffset.x: expected finite number',
    'HOSTILE-STP-1172',
  );
  assertContractTypeError(
    () => setOffset(h, { toString() { throw new Error('HOSTILE-TS-1172'); } }, 0),
    'setOffset.x: expected finite number',
    'HOSTILE-TS-1172',
  );
});

test('BigInt and boxed numbers are rejected, never coerced, in every numeric entry point', () => {
  const runtime = makeRuntime();
  const h = mountBox(runtime);
  for (const bad of [0n, 1n, -1n, new Number(0), new Number(16)]) {
    assertContractTypeError(() => setOffset(h, bad, 0), 'setOffset.x: expected finite number');
    assertContractTypeError(() => hitTest([h], bad, 0), 'hitTest.x: expected finite number');
    assertContractTypeError(() => setG0Guard(h, { metricsRev: bad, rootPx: 16 }), 'setG0Guard.metricsRev: expected finite number');
    assertContractTypeError(() => setG0Guard(h, { metricsRev: 0, rootPx: bad }), 'setG0Guard.rootPx: expected finite number');
    assert.equal(canUseG0(h, { ...GOOD_GUARD, metricsRev: bad }), false);
  }
  assert.deepEqual(getOffset(h), { x: 0, y: 0 });
  assert.equal(canUseG0(h, GOOD_GUARD), true, 'baseline guard unchanged by rejected setters');
});

test('finite doubles that overflow f32 reject atomically; the f32 maximum still stores', () => {
  const runtime = makeRuntime();
  const h = mountBox(runtime);
  setOffset(h, 5, 5);
  runtime.takeDirty(h);
  for (const big of [1e40, -1e40, Number.MAX_VALUE, -Number.MAX_VALUE]) {
    const errX = capture(() => setOffset(h, big, 0));
    assert.ok(errX instanceof TypeError, `overflow must be TypeError, got ${errX.constructor.name}`);
    assert.ok(/setOffset\.x: expected finite number/.test(errX.message), errX.message);
    const errY = capture(() => setOffset(h, 0, big));
    assert.ok(errY instanceof TypeError, `overflow must be TypeError, got ${errY.constructor.name}`);
    assert.ok(/setOffset\.y: expected finite number/.test(errY.message), errY.message);
  }
  assert.deepEqual(getOffset(h), { x: 5, y: 5 }, 'rejected overflow must not mutate the stored offset');
  assert.equal(runtime.getDirty(h).flags, 0);

  const MAX_F32 = 3.4028234663852886e38;
  const ok = setOffset(h, MAX_F32, -MAX_F32);
  assert.equal(ok.x, MAX_F32);
  assert.equal(ok.y, -MAX_F32);
  assert.ok(Number.isFinite(getOffset(h).x));
});

test('-0 canonicalizes to +0 in stored offsets, guard epochs, and hit coordinates', () => {
  const runtime = makeRuntime();
  const h = mountBox(runtime);
  setOffset(h, 3, 3);
  runtime.takeDirty(h);

  const res = setOffset(h, -0, -0);
  assert.ok(Object.is(res.x, 0) && !Object.is(res.x, -0), 'setOffset result x must be +0');
  assert.ok(Object.is(res.y, 0) && !Object.is(res.y, -0), 'setOffset result y must be +0');
  assert.equal(res.changed, true);
  const off = getOffset(h);
  assert.ok(Object.is(off.x, 0) && !Object.is(off.x, -0));
  assert.ok(Object.is(off.y, 0) && !Object.is(off.y, -0));

  // Storing -0 over +0 is not a change and must not dirty.
  const again = setOffset(h, -0, 0);
  assert.equal(again.changed, false);
  assert.equal(runtime.getDirty(h).flags, 2, 'only the first -0 store dirtied (DIRTY_GEOM)');

  // Guard epochs: -0 stored as +0 still matches a +0 guard, and a -0 guard
  // matches a +0 baseline.
  const ret = setG0Guard(h, { metricsRev: -0, rootPx: -0 });
  assert.ok(Object.is(ret.metricsRev, 0) && !Object.is(ret.metricsRev, -0));
  assert.ok(Object.is(ret.rootPx, 0) && !Object.is(ret.rootPx, -0));
  assert.equal(canUseG0(h, { ...GOOD_GUARD, metricsRev: -0, rootPx: -0 }), true, '-0 guard fields match the +0-canonicalized baseline');
  assert.equal(canUseG0(h, { ...GOOD_GUARD, rootPx: -0 }), true, 'rootPx -0 guard (+0) matches the +0-canonicalized baseline rootPx');
  setG0Guard(h, { metricsRev: 0, rootPx: 16 });
  assert.equal(canUseG0(h, { ...GOOD_GUARD, metricsRev: -0 }), true);

  // Hit coordinates: -0 behaves as +0 on the inclusive top-left edge.
  const edge = mountBox(runtime, { 'rect.x0': 0, 'rect.y0': 0, 'rect.x1': 10, 'rect.y1': 10 });
  assert.equal(hitTest([edge], -0, -0), edge);
});

test('setG0Guard reads each guard number exactly once and rejects flip-flop getters atomically', () => {
  const runtime = makeRuntime();
  const h = mountBox(runtime);

  // Flip-flop: first read is a valid number, later reads are garbage. The
  // setter must snapshot the first read and never re-read.
  let reads = 0;
  const flip = { rootPx: 16 };
  Object.defineProperty(flip, 'metricsRev', {
    enumerable: true,
    get() {
      reads += 1;
      return reads === 1 ? 7 : 'POISON-1172';
    },
  });
  const ret = setG0Guard(h, flip);
  assert.equal(reads, 1, 'metricsRev must be read exactly once');
  assert.equal(ret.metricsRev, 7);
  assert.equal(canUseG0(h, { ...GOOD_GUARD, metricsRev: 7 }), true);
  setG0Guard(h, { metricsRev: 0, rootPx: 16 });

  // Invalid-first-read flip-flop: NaN first (reject), number later (never reached).
  let badReads = 0;
  const flipBad = { rootPx: 16 };
  Object.defineProperty(flipBad, 'metricsRev', {
    enumerable: true,
    get() {
      badReads += 1;
      return badReads === 1 ? NaN : 0;
    },
  });
  assertContractTypeError(() => setG0Guard(h, flipBad), 'setG0Guard.metricsRev: expected finite number');
  assert.equal(badReads, 1);
  assert.equal(canUseG0(h, GOOD_GUARD), true, 'rejected guard must not partially apply');

  // Half-valid guard: valid metricsRev, invalid rootPx. Nothing is stored.
  assertContractTypeError(() => setG0Guard(h, { metricsRev: 9, rootPx: NaN }), 'setG0Guard.rootPx: expected finite number');
  assert.equal(canUseG0(h, { ...GOOD_GUARD, metricsRev: 9 }), false);
  assert.equal(canUseG0(h, GOOD_GUARD), true);
});

test('setG0Guard surfaces throwing getters, Proxy traps, and revoked guards as the contract TypeError', () => {
  const runtime = makeRuntime();
  const h = mountBox(runtime);

  for (const thrown of [new RangeError('HOSTILE-G-1172'), new TypeError('HOSTILE-G-1172')]) {
    const guard = { rootPx: 16 };
    Object.defineProperty(guard, 'metricsRev', { enumerable: true, get() { throw thrown; } });
    assertContractTypeError(() => setG0Guard(h, guard), 'setG0Guard:', 'HOSTILE-G-1172');
    const guardY = { metricsRev: 0 };
    Object.defineProperty(guardY, 'rootPx', { enumerable: true, get() { throw thrown; } });
    assertContractTypeError(() => setG0Guard(h, guardY), 'setG0Guard:', 'HOSTILE-G-1172');
  }

  const getTrap = new Proxy({}, { get() { throw new Error('HOSTILE-PROXY-1172'); } });
  assertContractTypeError(() => setG0Guard(h, getTrap), 'setG0Guard:', 'HOSTILE-PROXY-1172');

  assertContractTypeError(() => setG0Guard(h, revokedProxy()), 'setG0Guard:', 'revoked');
  assert.equal(canUseG0(h, GOOD_GUARD), true, 'baseline unchanged after hostile guards');
});

test('legitimate guard shapes still work: getter-once, inherited, class instance, transparent Proxy, frozen, null-prototype', () => {
  const runtime = makeRuntime();
  const h = mountBox(runtime);

  let reads = 0;
  let receiver = null;
  const viaGetter = {
    _rev: 3,
    get metricsRev() { reads += 1; receiver = this; return this._rev; },
    rootPx: 20,
  };
  setG0Guard(h, viaGetter);
  assert.equal(reads <= 1, true, 'getter guard read at most once by the setter');
  assert.equal(receiver === null || receiver === viaGetter, true);
  assert.equal(canUseG0(h, { ...GOOD_GUARD, metricsRev: 3, rootPx: 20 }), true);

  const inherited = Object.create({ metricsRev: 4, rootPx: 21 });
  setG0Guard(h, inherited);
  assert.equal(canUseG0(h, { ...GOOD_GUARD, metricsRev: 4, rootPx: 21 }), true);

  class Guard { constructor() { this.metricsRev = 5; this.rootPx = 22; } }
  setG0Guard(h, new Guard());
  assert.equal(canUseG0(h, { ...GOOD_GUARD, metricsRev: 5, rootPx: 22 }), true);

  setG0Guard(h, new Proxy({ metricsRev: 6, rootPx: 23 }, {}));
  assert.equal(canUseG0(h, { ...GOOD_GUARD, metricsRev: 6, rootPx: 23 }), true);

  setG0Guard(h, Object.freeze({ metricsRev: 7, rootPx: 24 }));
  assert.equal(canUseG0(h, { ...GOOD_GUARD, metricsRev: 7, rootPx: 24 }), true);

  const nullProto = Object.create(null);
  nullProto.metricsRev = 8;
  nullProto.rootPx = 25;
  setG0Guard(h, nullProto);
  assert.equal(canUseG0(h, { ...GOOD_GUARD, metricsRev: 8, rootPx: 25 }), true);
});

test('canUseG0 is total: hostile guards, states, and handles return false and never throw or leak', () => {
  const runtime = makeRuntime();
  const h = mountBox(runtime);

  const throwingGuardField = (key) => {
    const g = { ...GOOD_GUARD };
    Object.defineProperty(g, key, { enumerable: true, get() { throw new Error('HOSTILE-CU-1172'); } });
    return g;
  };
  for (const key of ['widthChanged', 'advancesChanged', 'metricsRev', 'rootPx']) {
    assert.equal(canUseG0(h, throwingGuardField(key)), false, `throwing ${key} getter`);
  }
  assert.equal(canUseG0(h, new Proxy({}, { get() { throw new Error('HOSTILE-PROXY-1172'); } })), false);
  assert.equal(canUseG0(h, revokedProxy()), false);
  assert.equal(canUseG0(h, null), false);
  assert.equal(canUseG0(h, undefined), false);
  assert.equal(canUseG0(h, 'guard'), false);
  assert.equal(canUseG0(h, 1n), false);
  const fnGuard = () => {};
  Object.assign(fnGuard, GOOD_GUARD);
  assert.equal(canUseG0(h, fnGuard), false, 'function guards carry no valid declaration');

  // Hostile targets: throwing store accessor, revoked proxy, throwing state
  // objects, and plain objects with throwing getters.
  const evilStore = { get store() { throw new Error('HOSTILE-STORE-1172'); } };
  assert.equal(canUseG0(evilStore, GOOD_GUARD), false);
  assert.equal(canUseG0(revokedProxy(), GOOD_GUARD), false);
  const stateWithThrowingGetter = { metricsRev: 0, rootPx: 16 };
  Object.defineProperty(stateWithThrowingGetter, 'valid', {
    enumerable: true,
    get() { throw new Error('HOSTILE-STATE-1172'); },
  });
  assert.equal(canUseG0(stateWithThrowingGetter, GOOD_GUARD), false);
  assert.equal(canUseG0(null, GOOD_GUARD), false);
  assert.equal(canUseG0(undefined, GOOD_GUARD), false);
  assert.equal(canUseG0(1n, GOOD_GUARD), false);
  assert.equal(canUseG0('handle', GOOD_GUARD), false);
  assert.equal(canUseG0({}, GOOD_GUARD), false);

  // The real handle still works after every hostile probe.
  assert.equal(canUseG0(h, GOOD_GUARD), true);
});

test('canUseG0/g0MissReason/resolveG0Route snapshot each guard field once: flip-flop guards cannot change their verdict', () => {
  const runtime = makeRuntime();
  const h = mountBox(runtime);

  // widthChanged flips false -> true between reads. Snapshot semantics: the
  // single read (false) decides, so the guard is usable on every call shape.
  let wcReads = 0;
  const flipWc = { advancesChanged: false, metricsRev: 0, rootPx: 16 };
  Object.defineProperty(flipWc, 'widthChanged', {
    enumerable: true,
    get() { wcReads += 1; return wcReads > 1; },
  });
  assert.equal(canUseG0(h, flipWc), true);
  assert.ok(wcReads >= 1 && wcReads <= 2, `widthChanged read ${wcReads} times across canUseG0 (snapshot must read once per helper)`);
  // A fresh flip-flop guard with the same shape routes consistently.
  let wc2 = 0;
  const flipWc2 = { advancesChanged: false, metricsRev: 0, rootPx: 16 };
  Object.defineProperty(flipWc2, 'widthChanged', {
    enumerable: true,
    get() { wc2 += 1; return wc2 > 1; },
  });
  assert.deepEqual(resolveG0Route(h, flipWc2), { tier: 1, useL2: false, reason: null });
  assert.ok(wc2 >= 1 && wc2 <= 2, `widthChanged read ${wc2} times across resolveG0Route`);

  // Flip-flop metricsRev: valid epoch first, poison later. The verdict must
  // be decided by the single snapshot read.
  let mrReads = 0;
  const flipMr = { widthChanged: false, advancesChanged: false, rootPx: 16 };
  Object.defineProperty(flipMr, 'metricsRev', {
    enumerable: true,
    get() { mrReads += 1; return mrReads === 1 ? 0 : 999; },
  });
  assert.equal(canUseG0(h, flipMr), true);
  assert.ok(mrReads >= 1 && mrReads <= 2, `metricsRev read ${mrReads} times across canUseG0`);
});

test('g0MissReason and resolveG0Route are total and consistent for hostile inputs', () => {
  const runtime = makeRuntime();
  const h = mountBox(runtime);

  const throwingGuard = { advancesChanged: false, metricsRev: 0, rootPx: 16 };
  Object.defineProperty(throwingGuard, 'widthChanged', {
    enumerable: true,
    get() { throw new Error('HOSTILE-MR-1172'); },
  });
  assert.equal(g0MissReason(h, throwingGuard), 'g0-guard-invalid');
  assert.deepEqual(resolveG0Route(h, throwingGuard), { tier: 2, useL2: true, reason: 'g0-guard-invalid' });

  assert.equal(g0MissReason(h, revokedProxy()), 'g0-guard-invalid');
  assert.equal(g0MissReason(h, null), 'g0-guard-invalid');
  assert.equal(g0MissReason(h, undefined), 'g0-guard-invalid');
  assert.deepEqual(resolveG0Route(h, null), { tier: 2, useL2: true, reason: 'g0-guard-invalid' });

  // Invalid handles with a well-formed guard classify as invalid-handle.
  assert.equal(g0MissReason(null, GOOD_GUARD), 'g0-invalid-handle');
  assert.equal(g0MissReason(undefined, GOOD_GUARD), 'g0-invalid-handle');
  assert.equal(g0MissReason(revokedProxy(), GOOD_GUARD), 'g0-invalid-handle');
  assert.equal(g0MissReason({ store: { not: 'a store' } }, GOOD_GUARD), 'g0-invalid-handle');
  const evilStore = { get store() { throw new Error('HOSTILE-STORE-1172'); } };
  assert.equal(g0MissReason(evilStore, GOOD_GUARD), 'g0-invalid-handle');
  assert.deepEqual(resolveG0Route(null, GOOD_GUARD), { tier: 2, useL2: true, reason: 'g0-invalid-handle' });

  // Width-changed still wins over epoch checks, and a matching guard has no miss.
  assert.equal(g0MissReason(h, GOOD_GUARD), null);
  assert.equal(g0MissReason(h, { ...GOOD_GUARD, widthChanged: true, metricsRev: 99 }), 'g0-width-or-advance-changed');
  assert.equal(g0MissReason(h, { ...GOOD_GUARD, metricsRev: 99 }), 'g0-global-epoch-changed');

  // Every hostile combination routes to tier 2 with a reason, never throws.
  for (const badHandle of [null, undefined, revokedProxy(), evilStore, 1n, 'x']) {
    for (const badGuard of [null, undefined, revokedProxy(), throwingGuard]) {
      const route = resolveG0Route(badHandle, badGuard);
      assert.equal(route.tier, 2);
      assert.equal(route.useL2, true);
      assert.equal(typeof route.reason, 'string');
    }
  }
});

test('invalidateG0 returns a snapshot: mutating the result cannot resurrect the stored baseline', () => {
  const runtime = makeRuntime();
  const h = mountBox(runtime);
  setG0Guard(h, { metricsRev: 5, rootPx: 20 });
  const guard = { widthChanged: false, advancesChanged: false, metricsRev: 5, rootPx: 20 };
  assert.equal(canUseG0(h, guard), true);

  const snap = invalidateG0(h);
  assert.equal(snap.valid, false);
  assert.equal(canUseG0(h, guard), false);

  // Attack the returned object every way a caller could.
  snap.valid = true;
  snap.metricsRev = 999;
  snap.rootPx = 999;
  snap.offsetX = 12345;
  assert.equal(canUseG0(h, guard), false, 'snapshot mutation must not resurrect validity');
  assert.equal(g0MissReason(h, guard), 'g0-invalid');
  assert.deepEqual(getOffset(h), { x: 0, y: 0 }, 'snapshot offset mutation must not move the instance');

  // A fresh snapshot reflects the stored state, and is a distinct object.
  const snap2 = invalidateG0(h);
  assert.notEqual(snap2, snap);
  assert.equal(snap2.valid, false);
  assert.equal(snap2.metricsRev, 5);
  assert.equal(snap2.rootPx, 20);
});

test('caller objects are never mutated by setters or predicates', () => {
  const runtime = makeRuntime();
  const h = mountBox(runtime);

  const guard = { ...GOOD_GUARD, extra: { nested: [1, 2] } };
  const guardKeys = Object.keys(guard);
  setG0Guard(h, guard);
  assert.equal(canUseG0(h, guard), true);
  assert.equal(g0MissReason(h, guard), null);
  assert.deepEqual(Object.keys(guard), guardKeys);
  assert.deepEqual(guard, { widthChanged: false, advancesChanged: false, metricsRev: 0, rootPx: 16, extra: { nested: [1, 2] } });

  const order = [h];
  assert.equal(hitTest(order, 15, 25), h);
  assert.deepEqual(order, [h]);

  // __proto__/constructor keys in a guard do not pollute Object.prototype.
  const parsed = JSON.parse('{"widthChanged":false,"advancesChanged":false,"metricsRev":0,"rootPx":16,"__proto__":{"polluted1172":1},"constructor":{"x":1}}');
  setG0Guard(h, parsed);
  assert.equal(canUseG0(h, GOOD_GUARD), true);
  assert.equal({}.polluted1172, undefined);
  assert.equal(Object.prototype.polluted1172, undefined);
});

test('valid-domain behaviour is unchanged: rects, offsets, guard routing, and hit order', () => {
  const runtime = makeRuntime();
  const bottom = mountBox(runtime, { 'rect.x0': 0, 'rect.y0': 0, 'rect.x1': 100, 'rect.y1': 100 });
  const top = mountBox(runtime, { 'rect.x0': 20, 'rect.y0': 20, 'rect.x1': 80, 'rect.y1': 80 });

  assert.deepEqual(relativeRect(bottom), { x0: 0, y0: 0, x1: 100, y1: 100, width: 100, height: 100 });
  setOffset(top, 5.5, -3.25);
  assert.deepEqual(absoluteRect(top), { x0: 25.5, y0: 16.75, x1: 85.5, y1: 76.75, width: 60, height: 60 });
  assert.deepEqual(getOffset(top), { x: 5.5, y: -3.25 });

  assert.deepEqual(resolveG0Route(bottom, GOOD_GUARD), { tier: 1, useL2: false, reason: null });
  assert.equal(hitTest([bottom, top], 30, 30), top);
  assert.equal(hitTest([bottom, top], 5, 5), bottom);
  assert.equal(hitTest([], 30, 30), null);
  assert.equal(hitTest(new Set([bottom, top]), 30, 30), top, 'iterable (Set) instances accepted');

  // Inclusive edges stay inclusive; just outside misses.
  assert.equal(hitTest([bottom], 0, 0), bottom);
  assert.equal(hitTest([bottom], 100, 100), bottom);
  assert.equal(hitTest([bottom], 100.5, 50), null);

  // Non-iterable instances still throw the contract TypeError.
  assertContractTypeError(() => hitTest(null, 1, 1), 'hitTest: instances must be an iterable of instance handles');
  assertContractTypeError(() => hitTest('nope', 1, 1), 'hitTest: instances must be an iterable of instance handles');
  assertContractTypeError(() => hitTest(42, 1, 1), 'hitTest: instances must be an iterable of instance handles');
});
