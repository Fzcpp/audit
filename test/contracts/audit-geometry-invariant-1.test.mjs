// M1161 hardening invariants for src/contracts/geometry.mjs.
// Each test fails on the pre-hardening source: valueOf/BigInt coercion leaks,
// -0 propagation, Infinity fragments from subtractRect, identity-path
// validation skips, throwing getters/options escaping as raw engine errors,
// and option reads that re-read instead of snapshotting.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  assertF32Offset,
  normalizeRect,
  validateRect,
  isRect,
  normalizeRectTuple,
  localToScreen,
  screenToLocal,
  convertRectSpace,
  rectsIntersect,
  intersectRects,
  unionRects,
  subtractRect,
  subtractRects,
  mergeByteRanges,
} from '../../src/contracts/geometry.mjs';

function assertNoNegZeroRect(r, label) {
  for (const key of ['x', 'y', 'width', 'height']) {
    if (key in r) assert.ok(!Object.is(r[key], -0), `${label}: ${key} must not be -0`);
  }
}

test('M1161-A1: object rect fields never coerce via valueOf/toString', () => {
  let trapReads = 0;
  const trap = {
    valueOf() { trapReads += 1; return 5; },
    toString() { trapReads += 1; return '5'; },
  };
  assert.throws(
    () => normalizeRect({ x: trap, y: 0, width: 1, height: 1 }),
    (err) => err instanceof TypeError && /rect\.x/.test(err.message),
  );
  assert.equal(trapReads, 0, 'valueOf/toString of a rejected field must never run');
  assert.throws(() => normalizeRect({ x: { valueOf: () => 5 }, y: 0, width: 1, height: 1 }), TypeError);
  assert.throws(() => normalizeRect({ x: { valueOf: () => NaN }, y: 0, width: 1, height: 1 }), TypeError);
  assert.throws(() => normalizeRect({ x: new Number(5), y: 0, width: 1, height: 1 }), TypeError);
  assert.throws(() => normalizeRect({ x: true, y: 0, width: 1, height: 1 }), TypeError);
});

test('M1161-A2: x1/y1-derived sizes require finite numbers (no BigInt mixing, no coercion)', () => {
  assert.throws(
    () => normalizeRect({ x: 0, y: 0, x1: 10n, height: 1 }),
    (err) => err instanceof TypeError && /rect\.width/.test(err.message) && !/Cannot mix BigInt/.test(err.message),
  );
  assert.throws(
    () => normalizeRect({ x: 0, y: 0, x1: { valueOf: () => 10 }, height: 1 }),
    (err) => err instanceof TypeError && /rect\.width/.test(err.message),
  );
  assert.throws(() => normalizeRect({ x: 0n, y: 0, x1: 10, height: 1 }), TypeError);
  assert.throws(() => normalizeRect({ x: 0, y: 0, width: 1, y1: '10' }), TypeError);
  // Finite number x1 still derives width exactly as before.
  assert.deepEqual(normalizeRect({ x: 2, y: 0, x1: 12, height: 1 }), { x: 2, y: 0, width: 10, height: 1 });
});

test('M1161-A3: tuple elements never coerce (Number objects, BigInt views)', () => {
  assert.throws(() => normalizeRectTuple([new Number(5), 0, 1, 1]), TypeError);
  assert.throws(() => normalizeRectTuple(new BigInt64Array([5n, 0n, 1n, 1n])), TypeError);
  assert.deepEqual(normalizeRectTuple([5, 0, 1, 1]), { x: 5, y: 0, width: 1, height: 1 });
});

test('M1161-A4: byteOffset/byteLength never coerce (string concat, valueOf) into a range', () => {
  assert.throws(
    () => mergeByteRanges([{ byteOffset: 0, byteLength: { valueOf: () => 4 } }]),
    RangeError,
  );
  assert.throws(
    () => mergeByteRanges([{ byteOffset: '0', byteLength: 4 }]),
    RangeError,
  );
  assert.throws(() => mergeByteRanges([{ byteOffset: 0n, byteLength: 4 }]), RangeError);
  assert.throws(() => mergeByteRanges([{ byteOffset: 0, byteLength: 4n }]), RangeError);
  assert.deepEqual(mergeByteRanges([{ byteOffset: 0, byteLength: 4 }]), [{ start: 0, end: 4 }]);
});

test('M1161-B1: -0 never leaks through normalizeRect / transforms / union / intersect', () => {
  assertNoNegZeroRect(normalizeRect({ x: -0, y: -0, width: -0, height: 1 }), 'normalizeRect');
  assert.ok(Object.is(normalizeRect({ x: -0, y: 0, width: 1, height: 1 }).x, 0));
  assertNoNegZeroRect(localToScreen({ x: -0, y: -0, width: 1, height: 1 }, -0, -0), 'localToScreen');
  assertNoNegZeroRect(screenToLocal({ x: -0, y: -0, width: 1, height: 1 }, -0, -0), 'screenToLocal');
  const u = unionRects({ x: -0, y: -0, width: 0, height: 0 }, { x: 0, y: 0, width: 0, height: 0 });
  assertNoNegZeroRect(u, 'unionRects');
  const i = intersectRects({ x: -0, y: -0, width: 5, height: 5 }, { x: 0, y: 0, width: 5, height: 5 });
  assertNoNegZeroRect(i, 'intersectRects');
  // -0 width is still a valid zero size (not negative).
  assert.deepEqual(normalizeRect({ x: 0, y: 0, width: -0, height: -0 }), { x: 0, y: 0, width: 0, height: 0 });
});

test('M1161-C1: subtractRect throws RangeError instead of emitting Infinity fragments', () => {
  assert.throws(
    () => subtractRect(
      { x: 1e308, y: 0, width: 1e308, height: 10 },
      { x: 1.5e308, y: 0, width: 1e307, height: 10 },
    ),
    RangeError,
  );
  assert.throws(
    () => subtractRect(
      { x: 0, y: 1e308, width: 10, height: 1e308 },
      { x: 0, y: 1.5e308, width: 10, height: 1e307 },
    ),
    RangeError,
  );
  // Disjoint far-edge rects still subtract cleanly (no spurious edge throw).
  assert.deepEqual(
    subtractRect({ x: 1e308, y: 0, width: 1e308, height: 10 }, { x: 0, y: 0, width: 1, height: 10 }),
    [{ x: 1e308, y: 0, width: 1e308, height: 10 }],
  );
});

test('M1161-D1: throwing rect getters become contract TypeError; isRect stays false', () => {
  const boom = new Error('getter-boom-D1');
  const hostile = { x: 0, y: 0, width: 1, height: 1 };
  Object.defineProperty(hostile, 'x', { get() { throw boom; } });
  assert.equal(isRect(hostile), false);
  assert.throws(
    () => normalizeRect(hostile),
    (err) => err instanceof TypeError && err !== boom && /could not be read/.test(err.message),
  );
  assert.throws(() => validateRect(hostile), TypeError);
});

test('M1161-D2: throwing options getters become contract TypeError; isRect stays false', () => {
  const boom = new Error('options-boom-D2');
  const opts = {};
  Object.defineProperty(opts, 'allowNegativeSize', { get() { throw boom; } });
  const rect = { x: 0, y: 0, width: 1, height: 1 };
  assert.equal(isRect(rect, opts), false);
  assert.throws(
    () => normalizeRect(rect, opts),
    (err) => err instanceof TypeError && err !== boom,
  );
  assert.throws(() => localToScreen(rect, 0, 0, { get fround() { throw boom; } }), TypeError);
  const ieOpts = {};
  Object.defineProperty(ieOpts, 'includeEmpty', { get() { throw boom; } });
  assert.throws(
    () => intersectRects({ x: 0, y: 0, width: 5, height: 5 }, { x: 5, y: 0, width: 5, height: 5 }, ieOpts),
    (err) => err instanceof TypeError && err !== boom,
  );
  assert.throws(
    () => mergeByteRanges([[0, 4]], 0, { get format() { throw boom; } }),
    (err) => err instanceof TypeError && err !== boom,
  );
});

test('M1161-D3: revoked proxies reject with contract errors, never engine errors', () => {
  const rp = Proxy.revocable({}, {});
  const revoked = rp.proxy;
  rp.revoke();
  assert.equal(isRect(revoked), false);
  assert.throws(
    () => normalizeRect(revoked),
    (err) => err instanceof TypeError && /could not be read/.test(err.message),
  );
  assert.throws(() => normalizeRectTuple(revoked), TypeError);
  assert.throws(() => mergeByteRanges([revoked]), TypeError);
  assert.throws(() => mergeByteRanges(revoked), TypeError);
  assert.throws(() => subtractRects({ x: 0, y: 0, width: 1, height: 1 }, revoked), TypeError);
});

test('M1161-D4: throwing iterators convert to contract TypeError', () => {
  const boom = new Error('iter-boom-D4');
  const evilIterable = { [Symbol.iterator]() { throw boom; } };
  assert.throws(
    () => mergeByteRanges(evilIterable),
    (err) => err instanceof TypeError && err !== boom,
  );
  // subtractRects iterates directly; normalize the failure the same way.
  assert.throws(() => subtractRects({ x: 0, y: 0, width: 10, height: 10 }, evilIterable), TypeError);
});

test('M1161-E1: hostile toPrimitive/toString never runs during rejection messages', () => {
  let primReads = 0;
  let tsReads = 0;
  const evilOrigin = {
    [Symbol.toPrimitive]() { primReads += 1; throw new Error('prim-boom'); },
    toString() { tsReads += 1; throw new Error('ts-boom'); },
  };
  assert.throws(() => localToScreen({ x: 0, y: 0, width: 1, height: 1 }, evilOrigin, 0), TypeError);
  assert.equal(primReads, 0, 'Symbol.toPrimitive must not run for object rejections');
  assert.equal(tsReads, 0, 'toString must not run for object rejections');

  assert.throws(
    () => convertRectSpace({ x: 0, y: 0, width: 1, height: 1 }, evilOrigin, 'nope', 0, 0),
    RangeError,
  );
  assert.equal(primReads, 0);
  assert.equal(tsReads, 0);

  assert.throws(() => assertF32Offset('x', Symbol('lbl')), TypeError);
  assert.throws(() => assertF32Offset(1e40, Symbol('lbl')), RangeError);
  assert.equal(assertF32Offset(1, Symbol('lbl')), 1);
});

test('M1161-F1: same-space convertRectSpace validates origins and fround', () => {
  const rect = { x: 0, y: 0, width: 1, height: 1 };
  assert.throws(() => convertRectSpace(rect, 'component-relative', 'component-relative', NaN, 0), TypeError);
  assert.throws(() => convertRectSpace(rect, 'screen-absolute', 'screen-absolute', 0, Infinity), TypeError);
  assert.throws(() => convertRectSpace(rect, 'component-relative', 'component-relative', 0, 0, { fround: 'yes' }), TypeError);
  // Valid same-space conversion is still the identity.
  assert.deepEqual(
    convertRectSpace(rect, 'component-relative', 'component-relative', 5, -3),
    { x: 0, y: 0, width: 1, height: 1 },
  );
});

test('M1161-G1: coord options are read exactly once (flipping getters cannot smuggle)', () => {
  let allowReads = 0;
  const flippingAllow = {};
  Object.defineProperty(flippingAllow, 'allowNegativeSize', {
    get() { allowReads += 1; return allowReads === 1; },
  });
  assert.deepEqual(
    normalizeRect({ x: 0, y: 0, width: -5, height: 1 }, flippingAllow),
    { x: 0, y: 0, width: -5, height: 1 },
  );
  assert.equal(allowReads, 1, 'allowNegativeSize must be read exactly once');

  let fmtReads = 0;
  const second = {};
  Object.defineProperty(second, 'format', {
    enumerable: true,
    get() { fmtReads += 1; return fmtReads === 1 ? 'tuple' : 'object'; },
  });
  assert.deepEqual(mergeByteRanges([[0, 4]], second, { maxGap: 0 }), [[0, 4]]);
  assert.equal(fmtReads, 1, 'format must be read exactly once across conflict check and merge');

  let keepReads = 0;
  const keepOpts = {};
  Object.defineProperty(keepOpts, 'keepEmpty', { get() { keepReads += 1; return keepReads === 1; } });
  assert.deepEqual(mergeByteRanges([[5, 5], [9, 9]], 0, keepOpts), [[5, 5], [9, 9]]);
  assert.equal(keepReads, 1, 'keepEmpty must be snapshotted once, not re-read per item');
});

test('M1161-H1: mergeByteRanges validates options even for null/empty input', () => {
  assert.throws(() => mergeByteRanges(null, 0, { format: 'bogus' }), RangeError);
  assert.throws(() => mergeByteRanges([], 0, { format: 'bogus' }), RangeError);
  assert.throws(() => mergeByteRanges(null, 0, { maxByteLength: -1 }), RangeError);
  assert.deepEqual(mergeByteRanges(null), []);
  assert.deepEqual(mergeByteRanges([], 0, { format: 'tuple' }), []);
});

test('M1161-I1: subtractRects rejects string cuts as non-iterable', () => {
  assert.throws(
    () => subtractRects({ x: 0, y: 0, width: 10, height: 10 }, 'x'),
    (err) => err instanceof TypeError && /iterable/.test(err.message),
  );
  assert.deepEqual(
    subtractRects({ x: 0, y: 0, width: 10, height: 10 }, [{ x: 0, y: 0, width: 20, height: 20 }]),
    [],
  );
});

test('M1161-J1: valid behavior preserved (fround round-trip, intersect, merge)', () => {
  const local = { x: 10, y: 20, width: 100, height: 50 };
  const screen = localToScreen(local, 5.5, -3.25);
  assert.deepEqual(screen, { x: 15.5, y: 16.75, width: 100, height: 50 });
  assert.deepEqual(screenToLocal(screen, 5.5, -3.25), local);
  assert.equal(rectsIntersect(local, screen), true);
  assert.deepEqual(intersectRects(local, screen), { x: 15.5, y: 20, width: 94.5, height: 46.75 });
  assert.deepEqual(mergeByteRanges([[0, 4], [6, 10]], 2, { format: 'tuple' }), [[0, 10]]);
  assert.equal(validateRect(local), true);
  assert.equal(isRect(local), true);
});
