import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createInstanceBufferUploader,
  mergeByteRanges,
} from '../../src/gpu-uploader/buffer-uploader.mjs';
import { createMockGL } from './helpers.mjs';

function assertPlainError(fn, pattern) {
  assert.throws(fn, (error) => {
    assert.equal(error.constructor, Error, `expected plain Error, got ${error?.constructor?.name}`);
    assert.match(error.message, pattern);
    return true;
  });
}

function assertRangeErrorWithSafeMessage(fn, pattern) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof RangeError, `expected RangeError, got ${error?.constructor?.name}: ${error?.message}`);
    assert.equal(error.constructor, RangeError);
    assert.match(error.message, pattern);
    return true;
  });
}

test('invariant: error messages never leak hostile String() coercion failures', () => {
  const hostile = {
    toString() { throw new Error('toString boom'); },
    valueOf() { throw new Error('valueOf boom'); },
  };
  const cyclic = {};
  cyclic.self = cyclic;

  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16 });

  // Every public numeric entry point must surface its own RangeError even
  // when String(value) itself throws.
  assertRangeErrorWithSafeMessage(() => uploader.init(hostile, 16), /init\.capacityInstances/);
  assertRangeErrorWithSafeMessage(() => uploader.init(4, hostile), /init\.strideBytes/);
  assertRangeErrorWithSafeMessage(() => uploader.grow(hostile), /grow\.minCapacityInstances/);
  assertRangeErrorWithSafeMessage(() => uploader.writeBytes(hostile, Uint8Array.of(1)), /writeBytes\.bufferByteOffset/);
  assertRangeErrorWithSafeMessage(() => uploader.writeInstance(hostile, Uint8Array.of(1), 0, 1), /writeInstance\.instanceIndex/);
  assertRangeErrorWithSafeMessage(() => uploader.initOrder(hostile), /initOrder\.capacityIndices/);
  assertRangeErrorWithSafeMessage(() => uploader.setOrderIndex([hostile]), /invalid u32 index/);

  // Constructor option validation uses the same safe description path.
  assertRangeErrorWithSafeMessage(
    () => createInstanceBufferUploader(createMockGL(), { capacityInstances: 4, strideBytes: 16, mergeGapBytes: hostile }),
    /invalid mergeGapBytes/,
  );
  assertRangeErrorWithSafeMessage(
    () => createInstanceBufferUploader(createMockGL(), { capacityInstances: 4, strideBytes: 16, alignBytes: hostile }),
    /invalid alignBytes/,
  );

  // Cyclic values stringify fine but must still land in the RangeError path,
  // and a rejected setOrderIndex leaves mirror/GPU untouched.
  assertRangeErrorWithSafeMessage(() => uploader.setOrderIndex([cyclic]), /invalid u32 index/);
  uploader.setOrderIndex(new Uint32Array([1, 2, 3, 4]));
  assertRangeErrorWithSafeMessage(() => uploader.setOrderIndex([hostile]), /invalid u32 index/);
  assert.deepEqual(Array.from(uploader.orderIndices.subarray(0, 4)), [1, 2, 3, 4]);
  assert.deepEqual(Array.from(uploader.orderBuffer.gpuBytes.subarray(0, 16)), [1, 0, 0, 0, 2, 0, 0, 0, 3, 0, 0, 0, 4, 0, 0, 0]);
});

test('invariant: Symbol and BigInt bounds are rejected as RangeError, never coercion TypeErrors', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 64 });

  const badRanges = [
    [{ indexStart: Symbol('s'), indexEnd: 4 }],
    [{ indexStart: 0, indexEnd: Symbol('e') }],
    [{ byteOffset: Symbol('o'), byteLength: 4 }],
    [{ offset: Symbol('o'), length: 4 }],
    [{ byteOffset: 1n, byteLength: 4n }],
    [{ indexStart: 1n, indexEnd: 2n }],
    [{ offset: 1n, length: 4n }],
    [[Symbol('a'), Symbol('b')]],
  ];
  for (const ranges of badRanges) {
    assertRangeErrorWithSafeMessage(() => uploader.markDirtyRanges(ranges), /invalid byte range/);
    assert.equal(uploader.pendingDirtyCount, 0);
  }

  // Symbol/BigInt option values are RangeErrors at the constructor too.
  assertRangeErrorWithSafeMessage(
    () => createInstanceBufferUploader(createMockGL(), { capacityInstances: Symbol('c'), strideBytes: 16 }),
    /init\.capacityInstances/,
  );
  assertRangeErrorWithSafeMessage(
    () => createInstanceBufferUploader(createMockGL(), { capacityInstances: 4, strideBytes: 16n }),
    /init\.strideBytes/,
  );

  // setOrderIndex per-call mergeGapBytes has the same contract.
  uploader.setOrderIndex(new Uint32Array([1, 2, 3, 4]));
  for (const gap of [Symbol('g'), 1n, NaN, Infinity, -5, '4']) {
    assertRangeErrorWithSafeMessage(
      () => uploader.setOrderIndex(new Uint32Array([9, 2, 3, 4]), [[0, 4]], { mergeGapBytes: gap }),
      /invalid mergeGapBytes/,
    );
  }
  assert.deepEqual(Array.from(uploader.orderIndices.subarray(0, 4)), [1, 2, 3, 4]);
});

test('invariant: -0 is canonicalized everywhere it can surface', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16 });

  const write = uploader.writeBytes(-0, Uint8Array.of(9));
  assert.equal(Object.is(write.byteOffset, -0), false);
  assert.equal(write.byteOffset, 0);

  assert.equal(Object.is(uploader.init(-0, 16).capacityInstances, -0), false);
  const zeroInstance = uploader.writeInstance(-0, Uint8Array.of(1), -0, 1);
  assert.equal(Object.is(zeroInstance.byteOffset, -0), false);

  const merged = mergeByteRanges([[-0, 4], [-0, -0], [3, 4]]);
  assert.deepEqual(merged, [[0, 4]]);
  assert.equal(Object.is(merged[0][0], -0), false);

  // 0-capacity creation with -0 still initializes to a +0 snapshot.
  const gl2 = createMockGL();
  const zero = createInstanceBufferUploader(gl2, { capacityInstances: -0, strideBytes: 16 });
  assert.equal(zero.capacityInstances, 0);
  assert.equal(Object.is(zero.capacityInstances, -0), false);
});

test('invariant: mergeByteRanges sanitize hostile options and drop non-finite bounds', () => {
  // Symbol/BigInt/fractional/negative align and max never throw; they fall
  // back to align=1 / unbounded instead of corrupting results.
  assert.deepEqual(mergeByteRanges([[5, 9]], { alignBytes: Symbol('a') }), [[5, 9]]);
  assert.deepEqual(mergeByteRanges([[5, 9]], { alignBytes: 4n }), [[5, 9]]);
  assert.deepEqual(mergeByteRanges([[5, 9]], { alignBytes: 1.5 }), [[5, 9]]);
  assert.deepEqual(mergeByteRanges([[5, 9]], { alignBytes: -4 }), [[5, 9]]);
  assert.deepEqual(mergeByteRanges([[0, 10]], { maxByteLength: Symbol('m') }), [[0, 10]]);
  assert.deepEqual(mergeByteRanges([[0, 10]], { maxByteLength: 4n }), [[0, 10]]);
  assert.deepEqual(mergeByteRanges([[0, 10]], { maxByteLength: NaN }), [[0, 10]]);
  // Negative maxima keep their pre-hardening meaning: everything clamps away.
  assert.deepEqual(mergeByteRanges([[0, 10]], { maxByteLength: -1 }), []);
  assert.deepEqual(mergeByteRanges([[0, 10]], { maxByteLength: 0 }), []);
  assert.deepEqual(mergeByteRanges([[0, 10]], { maxByteLength: -0 }), []);
  assert.deepEqual(mergeByteRanges([[0, 10]], { maxByteLength: Infinity }), [[0, 10]]);
  assert.deepEqual(mergeByteRanges([[0, 10]], { maxByteLength: -Infinity }), []);

  // Fractional max is honored as a plain clamp (existing behavior).
  assert.deepEqual(
    mergeByteRanges([[2, 6], [30, 50]], { gapBytes: 0, alignBytes: 4, maxByteLength: 31.5 }),
    [[0, 8], [28, 31.5]],
  );

  // Unclamped Infinity bounds are dropped, never emitted.
  assert.deepEqual(mergeByteRanges([[0, Infinity]]), []);
  assert.deepEqual(mergeByteRanges([[0, Infinity], [2, 6]]), [[2, 6]]);
  assert.deepEqual(mergeByteRanges([[-Infinity, 6]]), [[0, 6]]);

  // Symbol gap is treated as 0.
  assert.deepEqual(mergeByteRanges([[0, 4], [100, 104]], { gapBytes: Symbol('g') }), [[0, 4], [100, 104]]);
  assert.deepEqual(mergeByteRanges([[0, 4], [6, 10]], { gapBytes: -5 }), [[0, 4], [6, 10]]);
  assert.deepEqual(mergeByteRanges([[0, 4], [6, 10]], { gapBytes: NaN }), [[0, 4], [6, 10]]);
});

test('invariant: mergeByteRanges never throws on hostile entries, options, or iterators', () => {
  const throwingEntry = {};
  Object.defineProperty(throwingEntry, 'start', { get() { throw new Error('start boom'); } });
  assert.deepEqual(mergeByteRanges([throwingEntry, [0, 4]]), [[0, 4]]);

  const proxyEntry = new Proxy({}, { get() { throw new Error('proxy boom'); } });
  assert.deepEqual(mergeByteRanges([proxyEntry, [0, 4]]), [[0, 4]]);
  assert.deepEqual(mergeByteRanges([{ byteOffset: Symbol('o'), byteLength: 4 }, [0, 4]]), [[0, 4]]);
  assert.deepEqual(mergeByteRanges([{ byteOffset: 1n, byteLength: 4n }]), []);

  const gapThrowing = {};
  Object.defineProperty(gapThrowing, 'gapBytes', { get() { throw new Error('gap boom'); } });
  assert.deepEqual(mergeByteRanges([[0, 4], [100, 104]], gapThrowing), [[0, 4], [100, 104]]);

  const alignThrowing = {};
  Object.defineProperty(alignThrowing, 'alignBytes', { get() { throw new Error('align boom'); } });
  assert.deepEqual(mergeByteRanges([[5, 9]], alignThrowing), [[5, 9]]);

  // A generator that throws mid-iteration keeps the entries collected so far.
  function* throwingGenerator() {
    yield [0, 4];
    yield [8, 12];
    throw new Error('gen boom');
  }
  assert.deepEqual(mergeByteRanges(throwingGenerator()), [[0, 4], [8, 12]]);

  // A Proxy whose length/iterator traps throw degrades without throwing:
  // a throwing length read on an array-like falls back to iteration, so the
  // underlying entry is still found.
  const lengthThrowing = new Proxy([[0, 4]], {
    get(target, key) {
      if (key === 'length') throw new Error('len boom');
      return Reflect.get(target, key, target);
    },
  });
  assert.deepEqual(mergeByteRanges(lengthThrowing), [[0, 4]]);
  const iteratorThrowing = new Proxy([], {
    get(target, key) {
      if (key === Symbol.iterator) throw new Error('iter boom');
      return Reflect.get(target, key, target);
    },
  });
  assert.deepEqual(mergeByteRanges(iteratorThrowing), []);
});

test('invariant: strict entry counts reject fractional, negative, Symbol, and accessor lengths', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16 });
  uploader.setOrderIndex(new Uint32Array([1, 2, 3, 4]));

  // Drive the plain-array count check with a Proxy over a real array whose
  // length trap answers a spoofed count. The own-property descriptor read in
  // safeOwnLength goes through the getOwnPropertyDescriptor trap, which
  // reports the spoofed value — exactly the hostile shape being pinned.
  const badLengthFor = (value) => new Proxy([[0, 4], [8, 12]], {
    get(target, key) {
      if (key === 'length') return value;
      return Reflect.get(target, key, target);
    },
    getOwnPropertyDescriptor(target, key) {
      if (key === 'length') {
        return { value, writable: true, enumerable: false, configurable: true };
      }
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });

  // markDirtyRanges: fractional length must not silently truncate to 2.
  assertRangeErrorWithSafeMessage(() => uploader.markDirtyRanges(badLengthFor(2.5)), /non-negative integer length/);
  assertRangeErrorWithSafeMessage(() => uploader.markDirtyRanges(badLengthFor(-1)), /non-negative integer length/);
  assertRangeErrorWithSafeMessage(() => uploader.markDirtyRanges(badLengthFor(Symbol('L'))), /non-negative integer length/);
  assertRangeErrorWithSafeMessage(() => uploader.markDirtyRanges(badLengthFor(NaN)), /non-negative integer length/);
  assert.equal(uploader.pendingDirtyCount, 0);

  // setOrderIndex indices: fractional length must not silently read 2 words.
  assert.throws(() => uploader.setOrderIndex(badLengthFor(2.5)), TypeError);
  assert.throws(() => uploader.setOrderIndex(badLengthFor(Symbol('L'))), TypeError);
  assert.deepEqual(Array.from(uploader.orderIndices.subarray(0, 4)), [1, 2, 3, 4]);

  // A throwing length getter on plain array-like indices is a TypeError,
  // not the attacker's own error leaking through.
  const throwingLength = {};
  Object.defineProperty(throwingLength, 'length', { get() { throw new Error('len boom'); } });
  assert.throws(() => uploader.setOrderIndex(throwingLength), TypeError);

  // Explicit order dirtyRanges go through the same strict count.
  assertRangeErrorWithSafeMessage(
    () => uploader.setOrderIndex(new Uint32Array([9, 2, 3, 4]), badLengthFor(2.5)),
    /non-negative integer length/,
  );
  assertRangeErrorWithSafeMessage(
    () => uploader.setOrderIndex(new Uint32Array([9, 2, 3, 4]), badLengthFor(Symbol('L'))),
    /non-negative integer length/,
  );
  assert.deepEqual(Array.from(uploader.orderIndices.subarray(0, 4)), [1, 2, 3, 4]);
});

test('invariant: constructor snapshots options once — changing getters cannot swap validated values', () => {
  // capacityInstances getter that returns a valid value first, then a huge
  // one: the validated snapshot (4) must be what gets installed.
  const gl = createMockGL();
  let capReads = 0;
  const capOptions = { strideBytes: 16 };
  Object.defineProperty(capOptions, 'capacityInstances', {
    get() { capReads += 1; return capReads === 1 ? 4 : 9999; },
  });
  const byCap = createInstanceBufferUploader(gl, capOptions);
  assert.equal(byCap.capacityInstances, 4);

  // strideBytes getter that changes between reads: byteLength must match
  // the single validated stride (16), not a later answer (64).
  const gl2 = createMockGL();
  let strideReads = 0;
  const strideOptions = { capacityInstances: 4 };
  Object.defineProperty(strideOptions, 'strideBytes', {
    get() { strideReads += 1; return strideReads === 1 ? 16 : 64; },
  });
  const byStride = createInstanceBufferUploader(gl2, strideOptions);
  assert.equal(byStride.strideBytes, 16);
  assert.equal(byStride.byteLength, 64);
});

test('invariant: supplied stateCache must implement bindBuffer and invalidateAll', () => {
  const gl = createMockGL();
  assert.throws(
    () => createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16, stateCache: 42 }),
    TypeError,
  );
  assert.throws(
    () => createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16, stateCache: {} }),
    TypeError,
  );
  assert.throws(
    () => createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16, stateCache: { bindBuffer() {} } }),
    TypeError,
  );
  assert.throws(
    () => createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16, stateCache: { invalidateAll() {} } }),
    TypeError,
  );

  // Rejected at construction, without allocating anything on the GPU.
  assert.equal(gl.callsTo('bufferData').length, 0);

  // A complete custom cache is accepted and used.
  const gl2 = createMockGL();
  let binds = 0;
  let invalidations = 0;
  const cache = {
    bindBuffer() { binds += 1; },
    invalidateAll() { invalidations += 1; },
  };
  const uploader = createInstanceBufferUploader(gl2, { capacityInstances: 4, strideBytes: 16, stateCache: cache });
  assert.equal(uploader.snapshot().initialized, true);
  assert.ok(binds >= 1);
  uploader.restoreContext();
  assert.ok(invalidations >= 1);
});

test('invariant: null constructor options mean defaults; other non-objects are TypeErrors', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, null);
  assert.equal(uploader.snapshot().initialized, false);
  assert.equal(uploader.snapshot().capacityInstances, 0);
  assert.equal(uploader.target, gl.ARRAY_BUFFER);

  assert.throws(() => createInstanceBufferUploader(createMockGL(), Symbol('o')), TypeError);
  assert.throws(() => createInstanceBufferUploader(createMockGL(), 42), TypeError);
  assert.throws(() => createInstanceBufferUploader(createMockGL(), 'opts'), TypeError);
});

test('invariant: plain-array byte sources validate every element instead of coercing silently', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16 });

  // Out-of-byte-range numbers wrap modulo 256 exactly like Uint8Array.from
  // (documented byte coercion), including fractions truncated toward zero.
  const wrapped = uploader.writeBytes(0, [256, -1, 1.5, 300]);
  assert.equal(wrapped.byteLength, 4);
  assert.deepEqual(Array.from(uploader.staging.subarray(0, 4)), [0, 255, 1, 44]);

  // Non-finite / non-number elements are rejected with TypeError before
  // anything is copied or dirtied.
  for (const bad of [[Symbol('x')], [NaN], [Infinity], ['5'], [null], [{}]]) {
    assert.throws(() => uploader.writeBytes(0, bad), TypeError);
    assert.equal(uploader.pendingDirtyCount, 1, 'only the accepted wrapped write is pending');
  }

  // A hostile element object is rejected without invoking its coercion hooks
  // as part of a successful conversion.
  // The error path itself must not trigger the element's coercion hooks
  // while describing it (describeValue catches, and a plain count pins that
  // at most the description attempt ran — never a successful conversion).
  let valueOfCalls = 0;
  const hostileElement = {
    valueOf() { valueOfCalls += 1; throw new Error('valueOf boom'); },
    toString() { valueOfCalls += 1; throw new Error('toString boom'); },
  };
  assert.throws(() => uploader.writeBytes(0, [hostileElement]), TypeError);
  assert.ok(valueOfCalls <= 2, 'hostile hooks may only run inside the safe description attempt');
});

test('invariant: throwing init force getter aborts cleanly; retry with plain options works', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16 });
  const throwingOptions = {};
  Object.defineProperty(throwingOptions, 'force', {
    get() { throw new Error('force boom'); },
  });
  assertPlainError(() => uploader.init(4, 16, throwingOptions), /force boom/);
  assert.equal(uploader.capacityInstances, 4);
  assert.equal(uploader.growthEvents, 0);

  // The same call with ordinary options still succeeds afterwards.
  assert.equal(uploader.init(4, 16, null).initialized, true);
});
