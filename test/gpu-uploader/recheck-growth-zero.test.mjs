import test from 'node:test';
import assert from 'node:assert/strict';
import { createInstanceBufferUploader, mergeByteRanges } from '../../src/gpu-uploader/buffer-uploader.mjs';
import { createGLStateCache } from '../../src/gpu-uploader/state-cache.mjs';
import { createMockGL } from './helpers.mjs';

function gpuWords(uploader, count) {
  const bytes = uploader.orderBuffer.gpuBytes;
  return Array.from(new Uint32Array(bytes.buffer, bytes.byteOffset, count));
}

function assertBytesEqual(actual, expected, label) {
  assert.equal(actual.byteLength, expected.byteLength, `${label} byteLength`);
  assert.deepEqual(Array.from(actual), Array.from(expected), label);
}

test('M199-1: instance grow is transactional — bufferData throw keeps staging/capacity/flags and retry succeeds', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16 });
  uploader.writeBytes(0, Uint8Array.of(1, 2, 3, 4));
  uploader.flushUploads();
  const stagingBefore = uploader.staging;
  const bufferBefore = uploader.buffer;
  uploader.writeBytes(32, Uint8Array.of(5, 6, 7, 8)); // unflushed dirty range

  const original = gl.bufferData;
  let armed = true;
  gl.bufferData = (...args) => {
    if (armed) { armed = false; throw new Error('context lost'); }
    return original(...args);
  };
  assert.throws(() => uploader.grow(64), /context lost/);
  gl.bufferData = original;

  assert.equal(uploader.capacityInstances, 4, 'failed grow must not advance CPU capacity ahead of the GPU buffer');
  assert.equal(uploader.staging, stagingBefore, 'failed grow must not swap the staging mirror');
  assert.equal(uploader.buffer, bufferBefore);
  assert.equal(uploader.initialized, true);
  assert.equal(uploader.strideBytes, 16);
  assert.equal(uploader.bufferDataCalls, 1, 'failed bufferData is not counted as a completed upload');
  assert.equal(uploader.growthEvents, 0);
  assert.equal(uploader.pendingDirtyCount, 1, 'unflushed dirty range survives the failed grow');

  const cap = uploader.grow(64);
  assert.ok(cap >= 64);
  assert.equal(uploader.growthEvents, 1);
  assert.equal(uploader.buffer, bufferBefore, 'retry reuses the same WebGLBuffer handle');
  uploader.flushUploads();
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(0, 4), Uint8Array.of(1, 2, 3, 4), 'pre-grow bytes preserved');
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(32, 36), Uint8Array.of(5, 6, 7, 8), 'pre-grow dirty bytes preserved');
});

test('M199-2: order growth is transactional — bufferData throw keeps mirror/capacity/prevLength and retry diffs correctly', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16 });
  uploader.setOrderIndex(new Uint32Array([1, 2, 3, 4]));
  const capBefore = uploader.orderCapacityIndices;
  const mirrorBefore = uploader.orderIndices;

  const original = gl.bufferData;
  let armed = true;
  gl.bufferData = (...args) => {
    if (armed) { armed = false; throw new Error('context lost'); }
    return original(...args);
  };
  assert.throws(() => uploader.setOrderIndex(new Uint32Array(40).fill(7)), /context lost/);
  gl.bufferData = original;

  assert.equal(uploader.orderCapacityIndices, capBefore, 'failed order growth must not advance capacity');
  assert.equal(uploader.orderIndices, mirrorBefore, 'failed order growth must not swap the mirror');
  assert.deepEqual(gpuWords(uploader, 4), [1, 2, 3, 4], 'GPU order bytes untouched by the failed call');

  // prevLength was rolled back: an identical call is a true no-op, not a phantom diff.
  assert.deepEqual(uploader.setOrderIndex(new Uint32Array([1, 2, 3, 4])), { calls: 0, bytesUploaded: 0 });
  const grown = new Uint32Array(40).fill(7);
  grown.set([1, 2, 3, 4], 0);
  uploader.setOrderIndex(grown);
  assert.deepEqual(gpuWords(uploader, 40), Array.from(grown), 'retry uploads the grown order');
});

test('M199-3: order capacity rounding past the Int32 byte limit is rejected before allocation', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16 });
  uploader.setOrderIndex(new Uint32Array([1, 2, 3, 4]));
  // 536870911 * 4 fits Int32, but the power-of-two growth rounds it to 2^29
  // indices = 2^31 bytes, which must be rejected instead of allocated.
  assert.throws(() => uploader.initOrder(536870911), RangeError);
  assert.equal(uploader.orderCapacityIndices, 16, 'rejected growth keeps prior capacity');
  assert.equal(uploader.orderBufferDataCalls, 1, 'no order bufferData issued for the rejected growth');

  assert.throws(() => uploader.initOrder(536870912), RangeError, '2^29 indices * 4 = 2^31 bytes also rejected');
  assert.equal(uploader.orderCapacityIndices, 16);
});

test('M199-4: markDirtyRanges reads each range once — real second-pass TOCTOU getters cannot bypass source-length validation', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 64, strideBytes: 64, mergeGapBytes: 0, alignBytes: 1 });
  const src = new Uint8Array(8).fill(0xee);

  // The first byteEnd read (single snapshot pass) answers the valid short
  // range; a second read (what a two-pass re-read would do) answers a range
  // far longer than sourceBytes. Base queued [0, 4096) here.
  let endReads = 0;
  const evil = {};
  Object.defineProperty(evil, 'byteStart', { get() { return 0; } });
  Object.defineProperty(evil, 'byteEnd', { get() { endReads += 1; return endReads === 1 ? 8 : 0x1000; } });
  assert.equal(uploader.markDirtyRanges([evil], src), 1);
  assert.equal(endReads, 1, 'byteEnd bound is read exactly once');
  assert.deepEqual(uploader.getDirtyRanges(), [{ byteOffset: 0, byteLength: 8 }], 'no oversized range queued');
  assert.equal(uploader.pendingDirtyCount, 1);
  uploader.flushUploads();
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(0, 8), src, 'only the snapshotted 8 bytes uploaded');
  assert.equal(uploader.buffer.gpuBytes[8], 0, 'bytes past the snapshotted range untouched');

  // A getter that throws on a second pass is never read a second time: the
  // call succeeds and commits both ranges (base re-read and threw with the
  // first range already half-committed).
  let endReads2 = 0;
  const evil2 = {};
  Object.defineProperty(evil2, 'byteStart', { get() { return 32; } });
  Object.defineProperty(evil2, 'byteEnd', {
    get() { endReads2 += 1; if (endReads2 >= 2) throw new Error('getter boom'); return 40; },
  });
  const src2 = new Uint8Array(64).fill(0x22);
  assert.equal(uploader.markDirtyRanges([[0, 8], evil2], src2), 2);
  assert.equal(endReads2, 1, 'second range bounds read once');
  assert.equal(uploader.pendingDirtyCount, 2);
  assertBytesEqual(uploader.staging.subarray(0, 8), src2.subarray(0, 8), 'first range copied');
  assertBytesEqual(uploader.staging.subarray(32, 40), src2.subarray(0, 8), 'second range copied');
  assert.equal(uploader.staging[8], 0, 'bytes outside the ranges are not copied');
});

test('M199-5: reentrant flush inside bufferSubData cannot corrupt the outer flush scratch or lastUploads', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 16, strideBytes: 64, mergeGapBytes: 0, alignBytes: 1,
  });
  uploader.writeBytes(0, Uint8Array.of(1, 2, 3, 4));
  uploader.writeBytes(512, Uint8Array.of(5, 6, 7, 8));
  uploader.writeBytes(896, Uint8Array.of(9, 10, 11, 12));

  const original = gl.bufferSubData;
  let done = false;
  let innerResult;
  let innerLast;
  gl.bufferSubData = (...args) => {
    const r = original(...args);
    if (!done) {
      done = true;
      uploader.writeBytes(256, Uint8Array.of(21, 22, 23, 24));
      innerResult = uploader.flushUploads();
      innerLast = uploader.lastUploads;
    }
    return r;
  };
  const outer = uploader.flushUploads();
  gl.bufferSubData = original;

  assert.deepEqual(innerResult, { calls: 1, bytesUploaded: 4, fullUploads: 0 }, 'nested flush uploads only the reentrant write');
  assert.deepEqual(outer, { calls: 3, bytesUploaded: 12, fullUploads: 0 }, 'outer flush result describes the outer upload');
  // The nested flush observes the outermost report mid-flight: the outer call
  // has written its first range but not yet the later ones, so the not-yet-
  // written slots read as { byteOffset: 0, byteLength: 0 } placeholders.
  assert.deepEqual(innerLast, [
    { byteOffset: 0, byteLength: 4 },
    { byteOffset: 0, byteLength: 0 },
    { byteOffset: 0, byteLength: 0 },
  ], 'nested flush sees only the outer ranges written so far, never its own');
  assert.deepEqual(uploader.lastUploads, [
    { byteOffset: 0, byteLength: 4 },
    { byteOffset: 512, byteLength: 4 },
    { byteOffset: 896, byteLength: 4 },
  ], 'after the outer flush the report holds exactly the outer ranges');
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(0, 4), Uint8Array.of(1, 2, 3, 4), 'range 0 landed once');
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(256, 260), Uint8Array.of(21, 22, 23, 24), 'reentrant range landed');
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(512, 516), Uint8Array.of(5, 6, 7, 8), 'outer range 512 landed after nested flush');
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(896, 900), Uint8Array.of(9, 10, 11, 12), 'outer range 896 landed after nested flush');
  assert.equal(uploader.pendingDirtyCount, 0);
});

test('M199-6: multi-range order upload rejects reentrant setOrderIndex; every outer range, scratch and report stay intact', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16 });
  uploader.setOrderIndex(new Uint32Array([1, 2, 3, 4, 5, 6, 7, 8]));
  const initialReport = uploader.lastOrderUpload;

  const original = gl.bufferSubData;
  let firedFirst = false;
  let firedSecond = false;
  const nestedErrors = [];
  let nestedResult;
  let reportDuringSecondNested;
  gl.bufferSubData = (...args) => {
    const r = original(...args);
    const offset = args[1];
    if (offset === 8 && !firedFirst) {
      firedFirst = true;
      // Nested call on the outer call's first range: changes word 6 only in
      // the old design, now rejected before touching any shared scratch.
      try {
        nestedResult = uploader.setOrderIndex(new Uint32Array([1, 2, 3, 4, 5, 6, 66, 8]));
      } catch (error) {
        nestedErrors.push(error);
      }
    } else if (offset === 20 && !firedSecond) {
      firedSecond = true;
      // Nested call on the outer call's second range, with three ranges:
      // previously misclassified outermost and overwrote scratch/report.
      try {
        nestedResult = uploader.setOrderIndex(new Uint32Array([11, 2, 99, 4, 55, 6, 77, 8]));
      } catch (error) {
        nestedErrors.push(error);
      }
      reportDuringSecondNested = uploader.lastOrderUpload;
    }
    return r;
  };
  // Outer changes words 2, 5 and 7 -> three disjoint ranges [8,12), [20,24), [28,32).
  const outer = uploader.setOrderIndex(new Uint32Array([1, 2, 99, 4, 5, 88, 7, 77]));
  gl.bufferSubData = original;

  assert.equal(nestedErrors.length, 2, 'both reentrant order calls are rejected');
  for (const error of nestedErrors) assert.match(error.message, /reentrant/);
  assert.equal(nestedResult, undefined);
  assert.deepEqual(reportDuringSecondNested, initialReport, 'nested attempt never replaces the outermost report');
  assert.deepEqual(outer, { calls: 3, bytesUploaded: 12 }, 'outer result describes the outer upload');
  assert.deepEqual(uploader.lastOrderUpload, { calls: 3, bytesUploaded: 12 }, 'report stays with the outermost call');
  assert.deepEqual(gpuWords(uploader, 8), [1, 2, 99, 4, 5, 88, 7, 77], 'all three outer ranges landed');
  assert.deepEqual(Array.from(uploader.orderIndices.subarray(0, 8)), [1, 2, 99, 4, 5, 88, 7, 77], 'mirror matches GPU');
  // Converges: re-submitting the final logical order is a no-op.
  assert.deepEqual(uploader.setOrderIndex(new Uint32Array([1, 2, 99, 4, 5, 88, 7, 77])), { calls: 0, bytesUploaded: 0 });
  // The guard is released once the upload completes: later updates apply.
  assert.deepEqual(uploader.setOrderIndex(new Uint32Array([11, 2, 99, 4, 55, 88, 77, 77])), { calls: 3, bytesUploaded: 12 });
  assert.deepEqual(gpuWords(uploader, 8), [11, 2, 99, 4, 55, 88, 77, 77]);
  assert.deepEqual(Array.from(uploader.orderIndices.subarray(0, 8)), [11, 2, 99, 4, 55, 88, 77, 77]);
});

test('M199-7: capacity growth reentered during an upload is rejected honestly, writes still work', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16 });
  uploader.writeBytes(0, Uint8Array.of(1, 2, 3, 4));

  const original = gl.bufferSubData;
  let caught = null;
  let done = false;
  gl.bufferSubData = (...args) => {
    const r = original(...args);
    if (!done) {
      done = true;
      try { uploader.grow(1024); } catch (error) { caught = error; }
      try { uploader.initOrder(1024); } catch (error) { caught = caught || error; }
    }
    return r;
  };
  const res = uploader.flushUploads();
  gl.bufferSubData = original;

  assert.ok(caught instanceof Error && /reentrant/.test(caught.message), 'reentrant growth is rejected with a clear error');
  assert.deepEqual(res, { calls: 1, bytesUploaded: 4, fullUploads: 0 });
  assert.equal(uploader.capacityInstances, 4, 'rejected reentrant grow changes no capacity');
  assert.equal(uploader.orderCapacityIndices, 0);
  uploader.grow(64);
  assert.ok(uploader.capacityInstances >= 64, 'growth works again after the upload completes');
});

test('M199-8: init stride change without force is rejected at every capacity; force re-init still works and preserves prefix', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64 });
  uploader.writeBytes(0, Uint8Array.of(9, 9, 9, 9));

  assert.throws(() => uploader.init(16, 32), RangeError, 'stride change at equal capacity rejected');
  assert.throws(() => uploader.init(8, 32), RangeError, 'stride change at smaller capacity rejected');
  assert.throws(() => uploader.init(20, 32), RangeError, 'stride change at larger capacity (no force) rejected');
  assert.equal(uploader.strideBytes, 64, 'rejected init keeps the live stride');
  assert.equal(uploader.capacityInstances, 16);
  assert.equal(uploader.bufferDataCalls, 1, 'rejected init issues no bufferData');

  uploader.init(16, 32, { force: true });
  assert.equal(uploader.strideBytes, 32);
  assert.equal(uploader.capacityInstances, 16);
  assert.equal(uploader.bufferDataCalls, 2);
  // Prefix copied with copyStride = min(32, 64): slot 0 keeps its first 32 bytes.
  assertBytesEqual(uploader.staging.subarray(0, 4), Uint8Array.of(9, 9, 9, 9), 'force stride change preserves slot prefix');
});

test('M199-9: grow at or below current capacity is a no-op (no bufferData churn); repeated grow converges', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64 });
  const dataCallsBefore = gl.callsTo('bufferData').length;

  assert.equal(uploader.grow(16), 16);
  assert.equal(uploader.grow(1), 16);
  assert.equal(gl.callsTo('bufferData').length, dataCallsBefore, 'grow within capacity issues no bufferData');
  assert.equal(uploader.growthEvents, 0);

  assert.ok(uploader.grow(17) >= 17);
  assert.equal(uploader.growthEvents, 1);
  const capAfter = uploader.capacityInstances;
  assert.equal(uploader.grow(17), capAfter, 'repeated grow to an already-covered size is stable');
  assert.equal(uploader.growthEvents, 1);
});

test('M199-10: steady-state zero-alloc pins — staging/handle/mirror identities and no new buffers across flushes and order updates', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64 });
  uploader.setOrderIndex(new Uint32Array([1, 2, 3, 4]));
  const stagingRef = uploader.staging;
  const f32Ref = uploader.f32;
  const bufferRef = uploader.buffer;
  const orderBufferRef = uploader.orderBuffer;
  const mirrorRef = uploader.orderIndices;
  const createBufferCalls = gl.callsTo('createBuffer').length;

  for (let frame = 0; frame < 20; frame += 1) {
    uploader.writeInstance(frame % 16, new Float32Array([frame]), 0, 4);
    uploader.flushUploads();
    uploader.setOrderIndex(new Uint32Array([frame, 2, 3, 4]));
    uploader.grow(4); // below capacity: must stay a no-op, never realloc
  }

  assert.equal(uploader.staging, stagingRef);
  assert.equal(uploader.f32, f32Ref);
  assert.equal(uploader.buffer, bufferRef);
  assert.equal(uploader.orderBuffer, orderBufferRef);
  assert.equal(uploader.orderIndices, mirrorRef);
  assert.equal(gl.callsTo('createBuffer').length, createBufferCalls);
  assert.equal(uploader.bufferDataCalls, 1);
  assert.equal(uploader.orderBufferDataCalls, 1);
  assert.equal(uploader.growthEvents, 0);
});

test('M199-11: first-range flush failure re-queues every range; retry uploads all (no silent drop)', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 16, strideBytes: 64, mergeGapBytes: 0, alignBytes: 1,
  });
  uploader.writeBytes(0, Uint8Array.of(1, 2, 3, 4));
  uploader.writeBytes(512, Uint8Array.of(5, 6, 7, 8));

  const original = gl.bufferSubData;
  let seen = 0;
  gl.bufferSubData = (...args) => {
    seen += 1;
    if (seen === 1) throw new Error('boom');
    return original(...args);
  };
  assert.throws(() => uploader.flushUploads(), /boom/);
  gl.bufferSubData = original;

  assert.equal(uploader.pendingDirtyCount, 2, 'both ranges re-queued after first-range failure');
  assert.deepEqual(uploader.lastUploads, []);
  assert.deepEqual(uploader.flushUploads(), { calls: 2, bytesUploaded: 8, fullUploads: 0 });
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(0, 4), Uint8Array.of(1, 2, 3, 4));
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(512, 516), Uint8Array.of(5, 6, 7, 8));
});

test('M199-12: duplicate submissions and repeated identical calls are idempotent', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 16, strideBytes: 64, mergeGapBytes: 0, alignBytes: 1,
  });
  uploader.writeBytes(16, Uint8Array.of(1, 2, 3, 4));
  assert.equal(uploader.markDirtyRanges([[16, 20], [16, 20], [17, 19]]), 3, 'duplicate ranges accepted as submitted');
  assert.deepEqual(uploader.flushUploads(), { calls: 1, bytesUploaded: 4, fullUploads: 0 }, 'duplicates merge into one upload');
  assert.deepEqual(uploader.flushUploads(), { calls: 0, bytesUploaded: 0, fullUploads: 0 }, 'second flush with no writes is a no-op');

  uploader.setOrderIndex(new Uint32Array([5, 6, 7]));
  assert.deepEqual(uploader.setOrderIndex(new Uint32Array([5, 6, 7])), { calls: 0, bytesUploaded: 0 }, 'identical order resubmission is a no-op');
  assert.equal(uploader.grow(16), 16);
  assert.equal(uploader.grow(16), 16);
  assert.equal(uploader.bufferDataCalls, 1, 'repeated grow within capacity never reallocates');
});

test('M199-13: empty and zero-capacity edges stay consistent (init 0, empty order, shrink without phantom uploads)', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl);
  uploader.init(0, 64);
  assert.equal(uploader.initialized, true);
  assert.equal(uploader.capacityInstances, 0);
  assert.equal(uploader.byteLength, 0);
  uploader.writeBytes(0, Uint8Array.of(7, 7, 7, 7)); // auto-grows from zero capacity
  assert.ok(uploader.capacityInstances >= 1);
  uploader.flushUploads();
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(0, 4), Uint8Array.of(7, 7, 7, 7));

  assert.deepEqual(uploader.setOrderIndex([]), { calls: 0, bytesUploaded: 0 });
  assert.deepEqual(uploader.setOrderIndex([5, 6]), { calls: 1, bytesUploaded: 8 });
  // Shrink with an explicit range extending past the new length: clamped, no phantom bytes.
  uploader.setOrderIndex(new Uint32Array([5, 6, 7, 8]));
  assert.deepEqual(uploader.setOrderIndex(new Uint32Array([5, 66]), [[0, 100]]), { calls: 1, bytesUploaded: 8 });
  assert.deepEqual(gpuWords(uploader, 4), [5, 66, 7, 8], 'shrunk tail words untouched on GPU');
  // Regrow by diff: the clamped-away tail must be re-uploaded correctly.
  uploader.setOrderIndex(new Uint32Array([5, 66, 70, 80]));
  assert.deepEqual(gpuWords(uploader, 4), [5, 66, 70, 80]);
});

test('M199-14: mergeByteRanges hostile inputs never throw and never emit out-of-bounds ranges', () => {
  assert.deepEqual(mergeByteRanges([[5]]), [], 'short tuple dropped');
  assert.deepEqual(mergeByteRanges([7]), [], 'scalar entry dropped');
  assert.deepEqual(mergeByteRanges([[NaN, 10], [0, 5]]), [[0, 5]], 'NaN start dropped');
  assert.deepEqual(mergeByteRanges([undefined, [0, 5]]), [[0, 5]], 'undefined entry dropped');
  assert.deepEqual(mergeByteRanges([[20, 10], [0, 4]]), [[0, 4]], 'inverted range dropped');
  assert.deepEqual(mergeByteRanges([[-30, -5], [2, 6]]), [[2, 6]], 'fully-negative range dropped');
  assert.deepEqual(
    mergeByteRanges([[-30, 6], [2, 6]], { maxByteLength: 4 }),
    [[0, 4]],
    'negative start clamped to 0 and end clamped to maxByteLength',
  );
});

test('M199-16: multi-range getDirtyRanges reentered inside a nested flush cannot corrupt upload ranges at any depth', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 16, strideBytes: 64, mergeGapBytes: 0, alignBytes: 1,
  });
  uploader.writeBytes(0, Uint8Array.of(1, 2, 3, 4));
  uploader.writeBytes(512, Uint8Array.of(5, 6, 7, 8));
  uploader.writeBytes(896, Uint8Array.of(9, 10, 11, 12));

  const original = gl.bufferSubData;
  let didOuter = false;
  let didInner = false;
  let innerResult;
  let preview;
  gl.bufferSubData = (...args) => {
    const r = original(...args);
    const offset = args[1];
    if (offset === 0 && !didOuter) {
      didOuter = true;
      // Nested flush with two ranges; its first range reenters getDirtyRanges
      // after queueing two more ranges. On the buggy code the preview merged
      // into the nested flush's own spare and redirected its second range.
      uploader.writeBytes(128, Uint8Array.of(31, 32, 33, 34));
      uploader.writeBytes(256, Uint8Array.of(41, 42, 43, 44));
      innerResult = uploader.flushUploads();
    } else if (offset === 128 && !didInner) {
      didInner = true;
      uploader.writeBytes(320, Uint8Array.of(51, 52, 53, 54));
      uploader.writeBytes(640, Uint8Array.of(61, 62, 63, 64));
      preview = uploader.getDirtyRanges();
    }
    return r;
  };
  const outer = uploader.flushUploads();
  gl.bufferSubData = original;

  assert.deepEqual(preview, [
    { byteOffset: 320, byteLength: 4 },
    { byteOffset: 640, byteLength: 4 },
  ], 'reentrant preview sees only the pending reentrant writes');
  assert.deepEqual(innerResult, { calls: 2, bytesUploaded: 8, fullUploads: 0 }, 'nested flush uploads its own two ranges');
  assert.deepEqual(outer, { calls: 3, bytesUploaded: 12, fullUploads: 0 }, 'outer upload unaffected by the preview');
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(128, 132), Uint8Array.of(31, 32, 33, 34), 'nested range 0 landed');
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(256, 260), Uint8Array.of(41, 42, 43, 44), 'nested range 1 landed (not redirected)');
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(320, 324), Uint8Array.of(0, 0, 0, 0), 'preview alone does not upload');
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(640, 644), Uint8Array.of(0, 0, 0, 0), 'preview alone does not upload');
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(512, 516), Uint8Array.of(5, 6, 7, 8));
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(896, 900), Uint8Array.of(9, 10, 11, 12));
  assert.equal(uploader.pendingDirtyCount, 2, 'reentrant ranges stay pending for the next flush');
  assert.deepEqual(uploader.flushUploads(), { calls: 2, bytesUploaded: 8, fullUploads: 0 });
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(320, 324), Uint8Array.of(51, 52, 53, 54));
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(640, 644), Uint8Array.of(61, 62, 63, 64));
});

test('M199-17: steady-state markDirtyRanges/flush perform no typed-array copies (snapshot buffer reused, no per-call snapshot churn)', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 16, strideBytes: 64, mergeGapBytes: 0, alignBytes: 1,
  });
  // Warm up scratch/snapshot growth once.
  uploader.markDirtyRanges([[0, 4]]);
  uploader.flushUploads();
  uploader.grow(32); // settle capacity so per-frame marks never trigger a real growth
  uploader.flushUploads();
  const stagingRef = uploader.staging;

  let setCalls = 0;
  const originalSet = Int32Array.prototype.set;
  Int32Array.prototype.set = function (...args) { setCalls += 1; return originalSet.call(this, ...args); };
  try {
    for (let frame = 0; frame < 10; frame += 1) {
      uploader.markDirtyRanges([[frame * 64, frame * 64 + 4], [512 + frame * 64, 516 + frame * 64]]);
      const res = uploader.flushUploads();
      assert.equal(res.calls, 2);
    }
  } finally {
    Int32Array.prototype.set = originalSet;
  }
  assert.equal(setCalls, 0, 'no Int32Array.set copies on the steady-state dirty/flush path');
  assert.equal(uploader.staging, stagingRef);
});

test('M199-15: extreme coordinates fail fast with prior state intact (no allocation, no dirty, no GPU change)', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 64 });
  uploader.writeBytes(0, Uint8Array.of(1, 2, 3, 4));
  uploader.flushUploads();

  assert.throws(() => uploader.writeBytes(0x7ffffff0, new Uint8Array(32)), RangeError);
  assert.throws(() => uploader.writeInstance(Number.MAX_SAFE_INTEGER - 1, new Uint8Array(4), 0, 4), RangeError);
  assert.throws(() => uploader.grow(33554432), RangeError);
  assert.equal(uploader.capacityInstances, 4);
  assert.equal(uploader.pendingDirtyCount, 0);
  assert.equal(uploader.growthEvents, 0);
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(0, 4), Uint8Array.of(1, 2, 3, 4));
});

test('M199-18: multi-range nested flush keeps guards held after sibling reentry; grow/init stay rejected', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 16, strideBytes: 64, mergeGapBytes: 0, alignBytes: 1,
  });
  uploader.writeBytes(0, Uint8Array.of(1, 2, 3, 4));
  uploader.writeBytes(512, Uint8Array.of(5, 6, 7, 8));
  uploader.writeBytes(896, Uint8Array.of(9, 10, 11, 12));

  const original = gl.bufferSubData;
  let didFirst = false;
  let didSecond = false;
  let innerFirst;
  let innerSecond;
  let lastDuringSecondInner;
  const rejected = [];
  gl.bufferSubData = (...args) => {
    const r = original(...args);
    const offset = args[1];
    if (offset === 0 && !didFirst) {
      didFirst = true;
      uploader.writeBytes(256, Uint8Array.of(21, 22, 23, 24));
      innerFirst = uploader.flushUploads();
    } else if (offset === 512 && !didSecond) {
      didSecond = true;
      // The first nested flush has returned; the outer guard must still be
      // held, so capacity growth and re-init stay honestly rejected.
      for (const attempt of [
        () => uploader.grow(1024),
        () => uploader.initOrder(1024),
        () => uploader.init(32, 64),
      ]) {
        try {
          attempt();
        } catch (error) {
          rejected.push(error);
        }
      }
      for (const [off, val] of [[300, 31], [600, 41], [700, 51], [800, 61]]) {
        uploader.writeBytes(off, Uint8Array.of(val, val + 1, val + 2, val + 3));
      }
      innerSecond = uploader.flushUploads();
      lastDuringSecondInner = uploader.lastUploads;
    }
    return r;
  };
  const outer = uploader.flushUploads();
  gl.bufferSubData = original;

  assert.equal(rejected.length, 3, 'all three reentrant growth/init attempts are rejected');
  for (const error of rejected) assert.match(error.message, /reentrant/);
  assert.equal(uploader.capacityInstances, 16, 'rejected grow changes no capacity');
  assert.equal(uploader.orderCapacityIndices, 0, 'rejected initOrder allocates no order buffer');
  assert.equal(uploader.bufferDataCalls, 1);
  assert.equal(uploader.growthEvents, 0);

  assert.deepEqual(innerFirst, { calls: 1, bytesUploaded: 4, fullUploads: 0 });
  assert.deepEqual(innerSecond, { calls: 4, bytesUploaded: 16, fullUploads: 0 });
  assert.deepEqual(lastDuringSecondInner, [
    { byteOffset: 0, byteLength: 4 },
    { byteOffset: 512, byteLength: 4 },
    { byteOffset: 0, byteLength: 0 },
  ], 'second nested flush still sees the outer in-flight ranges, never its own');
  assert.deepEqual(outer, { calls: 3, bytesUploaded: 12, fullUploads: 0 }, 'outer upload keeps its three ranges');
  assert.deepEqual(uploader.lastUploads, [
    { byteOffset: 0, byteLength: 4 },
    { byteOffset: 512, byteLength: 4 },
    { byteOffset: 896, byteLength: 4 },
  ], 'after the outer flush the report holds exactly the outer ranges');
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(0, 4), Uint8Array.of(1, 2, 3, 4));
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(256, 260), Uint8Array.of(21, 22, 23, 24));
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(300, 304), Uint8Array.of(31, 32, 33, 34));
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(512, 516), Uint8Array.of(5, 6, 7, 8));
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(600, 604), Uint8Array.of(41, 42, 43, 44));
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(700, 704), Uint8Array.of(51, 52, 53, 54));
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(800, 804), Uint8Array.of(61, 62, 63, 64));
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(896, 900), Uint8Array.of(9, 10, 11, 12));
  assert.equal(uploader.pendingDirtyCount, 0);
  assert.ok(uploader.grow(64) >= 64, 'growth works again once the upload finished');
});

test('M199-19: nested uploads with orderTarget === target rebind the owner buffer in both directions', () => {
  // Outer flush of two instance ranges; a nested setOrderIndex shares
  // ARRAY_BUFFER (order updates are only rejected against an active order
  // upload, not against an instance flush).
  {
    const gl = createMockGL();
    const uploader = createInstanceBufferUploader(gl, {
      capacityInstances: 16, strideBytes: 64, mergeGapBytes: 0, alignBytes: 1, orderTarget: gl.ARRAY_BUFFER,
    });
    uploader.setOrderIndex(new Uint32Array([1, 2, 3, 4, 5, 6]));
    uploader.writeBytes(0, Uint8Array.of(1, 2, 3, 4));
    uploader.writeBytes(16, Uint8Array.of(5, 6, 7, 8));

    const original = gl.bufferSubData;
    let fired = false;
    let innerResult;
    gl.bufferSubData = (...args) => {
      const r = original(...args);
      if (!fired && args[0] === gl.ARRAY_BUFFER && args[1] === 0) {
        fired = true;
        innerResult = uploader.setOrderIndex(new Uint32Array([1, 2, 3, 4, 10, 6]));
      }
      return r;
    };
    const outer = uploader.flushUploads();
    gl.bufferSubData = original;

    assert.deepEqual(innerResult, { calls: 1, bytesUploaded: 4 });
    assert.deepEqual(outer, { calls: 2, bytesUploaded: 8, fullUploads: 0 });
    assert.deepEqual(gpuWords(uploader, 6), [1, 2, 3, 4, 10, 6], 'order buffer holds the nested update');
    assertBytesEqual(uploader.orderBuffer.gpuBytes.subarray(16, 20), Uint8Array.of(10, 0, 0, 0), 'order word 4 updated');
    assertBytesEqual(uploader.buffer.gpuBytes.subarray(0, 4), Uint8Array.of(1, 2, 3, 4));
    assertBytesEqual(uploader.buffer.gpuBytes.subarray(16, 20), Uint8Array.of(5, 6, 7, 8), 'outer range 1 landed in the instance buffer');
  }
  // Outer setOrderIndex of two ranges; the nested flush shares ARRAY_BUFFER.
  {
    const gl = createMockGL();
    const uploader = createInstanceBufferUploader(gl, {
      capacityInstances: 16, strideBytes: 64, mergeGapBytes: 0, alignBytes: 1, orderTarget: gl.ARRAY_BUFFER,
    });
    uploader.setOrderIndex(new Uint32Array([1, 2, 3, 4, 5, 6]));

    const original = gl.bufferSubData;
    let fired = false;
    let innerResult;
    gl.bufferSubData = (...args) => {
      const r = original(...args);
      if (!fired && args[0] === gl.ARRAY_BUFFER && args[1] === 0) {
        fired = true;
        uploader.writeBytes(32, Uint8Array.of(7, 7, 7, 7));
        innerResult = uploader.flushUploads();
      }
      return r;
    };
    const outer = uploader.setOrderIndex(new Uint32Array([9, 2, 3, 4, 10, 6]));
    gl.bufferSubData = original;

    assert.deepEqual(innerResult, { calls: 1, bytesUploaded: 4, fullUploads: 0 });
    assert.deepEqual(outer, { calls: 2, bytesUploaded: 8 });
    assert.deepEqual(gpuWords(uploader, 6), [9, 2, 3, 4, 10, 6], 'order buffer holds both outer ranges');
    assert.deepEqual(Array.from(uploader.orderIndices.subarray(0, 6)), [9, 2, 3, 4, 10, 6], 'mirror matches GPU');
    assertBytesEqual(uploader.buffer.gpuBytes.subarray(32, 36), Uint8Array.of(7, 7, 7, 7), 'nested instance write landed');
    assertBytesEqual(uploader.buffer.gpuBytes.subarray(16, 20), Uint8Array.of(0, 0, 0, 0), 'nested flush did not touch instance bytes 16..20');
  }
});

test('M199-20: reentrant markDirtyRanges from a hostile getter or iterable keeps the outer snapshot intact', () => {
  // Hostile getter reenters markDirtyRanges during the outer snapshot pass.
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 64, strideBytes: 64, mergeGapBytes: 0, alignBytes: 1,
  });
  const src = new Uint8Array(200).fill(0x11);
  let fired = false;
  const evil = {};
  Object.defineProperty(evil, 'byteStart', {
    get() {
      if (!fired) {
        fired = true;
        assert.equal(uploader.markDirtyRanges([[100, 104]], src), 1);
      }
      return 16;
    },
  });
  Object.defineProperty(evil, 'byteEnd', { get() { return 24; } });
  assert.equal(uploader.markDirtyRanges([[0, 8], evil], src), 2);
  assert.equal(uploader.pendingDirtyCount, 3);
  assert.deepEqual(uploader.getDirtyRanges(), [
    { byteOffset: 0, byteLength: 8 },
    { byteOffset: 16, byteLength: 8 },
    { byteOffset: 100, byteLength: 4 },
  ], 'outer range [0,8), reentrant entry and nested range all queued');
  assertBytesEqual(uploader.staging.subarray(0, 8), src.subarray(0, 8), 'outer range copied');
  assertBytesEqual(uploader.staging.subarray(16, 24), src.subarray(0, 8), 'reentrant entry copied');
  assertBytesEqual(uploader.staging.subarray(100, 104), src.subarray(0, 4), 'nested range copied');
  assert.equal(uploader.staging[24], 0, 'no stray write past the snapshotted ranges');
  assert.deepEqual(uploader.flushUploads(), { calls: 3, bytesUploaded: 20, fullUploads: 0 });
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(0, 8), src.subarray(0, 8));
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(16, 24), src.subarray(0, 8));
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(100, 104), src.subarray(0, 4));

  // Hostile iterable: the inner call consumes an iterable while the outer ranges are a generator.
  const uploader2 = createInstanceBufferUploader(gl, {
    capacityInstances: 64, strideBytes: 64, mergeGapBytes: 0, alignBytes: 1,
  });
  const src2 = new Uint8Array(200).fill(0x22);
  let fired2 = false;
  const evilIterable = {};
  Object.defineProperty(evilIterable, 'byteStart', {
    get() {
      if (!fired2) {
        fired2 = true;
        const nested = { *[Symbol.iterator]() { yield [100, 104]; } };
        assert.equal(uploader2.markDirtyRanges(nested, src2), 1);
      }
      return 16;
    },
  });
  Object.defineProperty(evilIterable, 'byteEnd', { get() { return 24; } });
  function* outerRanges() {
    yield [0, 8];
    yield evilIterable;
    yield [48, 56];
  }
  assert.equal(uploader2.markDirtyRanges(outerRanges(), src2), 3);
  assert.equal(uploader2.pendingDirtyCount, 4);
  assert.deepEqual(uploader2.getDirtyRanges(), [
    { byteOffset: 0, byteLength: 8 },
    { byteOffset: 16, byteLength: 8 },
    { byteOffset: 48, byteLength: 8 },
    { byteOffset: 100, byteLength: 4 },
  ]);
  assertBytesEqual(uploader2.staging.subarray(0, 8), src2.subarray(0, 8));
  assertBytesEqual(uploader2.staging.subarray(48, 56), src2.subarray(0, 8));
  assertBytesEqual(uploader2.staging.subarray(100, 104), src2.subarray(0, 4));

  // A getter that reenters and then throws: the completed nested call stays
  // committed, the failing outer call commits nothing.
  const uploader3 = createInstanceBufferUploader(gl, {
    capacityInstances: 64, strideBytes: 64, mergeGapBytes: 0, alignBytes: 1,
  });
  const src3 = new Uint8Array(200).fill(0x33);
  let fired3 = false;
  let startReads = 0;
  const evilThrows = {};
  Object.defineProperty(evilThrows, 'byteStart', {
    get() {
      startReads += 1;
      if (startReads === 1) {
        if (!fired3) {
          fired3 = true;
          uploader3.markDirtyRanges([[100, 104]], src3);
        }
        return 16;
      }
      throw new Error('getter boom');
    },
  });
  Object.defineProperty(evilThrows, 'byteEnd', { get() { return 24; } });
  assert.throws(() => uploader3.markDirtyRanges([[0, 8], evilThrows], src3), /getter boom/);
  assert.equal(uploader3.pendingDirtyCount, 1, 'only the completed nested call committed');
  assert.deepEqual(uploader3.getDirtyRanges(), [{ byteOffset: 100, byteLength: 4 }]);
  assertBytesEqual(uploader3.staging.subarray(100, 104), src3.subarray(0, 4));
  assert.equal(uploader3.staging[0], 0, 'failing outer call copied nothing');
});

test('M199-21: order explicit dirtyRanges growth preserves earlier ranges and merged scratch capacity', () => {
  // Growing orderRangesFlat used to zero every pair appended so far: 512
  // leading explicit ranges were lost and only the final range uploaded.
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16 });
  uploader.setOrderIndex(new Uint32Array([1, 2, 3, 4]));
  const ranges = [];
  for (let i = 0; i < 512; i += 1) ranges.push([0, 12]);
  ranges.push([12, 16]);
  const res = uploader.setOrderIndex(new Uint32Array([11, 22, 33, 99]), ranges);
  assert.deepEqual(res, { calls: 1, bytesUploaded: 16 }, 'all explicit ranges merged and uploaded');
  assert.deepEqual(gpuWords(uploader, 4), [11, 22, 33, 99]);
  assert.deepEqual(Array.from(uploader.orderIndices.subarray(0, 4)), [11, 22, 33, 99], 'mirror matches GPU');

  // A diff with 600 single-word ranges: more pairs than the initial 512-pair
  // merged scratch, so the merge destination must grow before merging.
  const gl2 = createMockGL();
  const uploader2 = createInstanceBufferUploader(gl2, { capacityInstances: 4, strideBytes: 16 });
  const base = new Uint32Array(1200).fill(5);
  uploader2.setOrderIndex(base);
  const next = base.slice();
  for (let w = 0; w < 1200; w += 2) next[w] = 77;
  const diff = uploader2.setOrderIndex(next);
  assert.deepEqual(diff, { calls: 600, bytesUploaded: 2400 });
  assert.deepEqual(gpuWords(uploader2, 1200), Array.from(next), 'all 600 changed words uploaded');
  assert.deepEqual(Array.from(uploader2.orderIndices.subarray(0, 1200)), Array.from(next), 'mirror matches GPU');
});

test('M199-22: deep nested flush chain keeps each nesting level scratch isolated', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 16, strideBytes: 64, mergeGapBytes: 0, alignBytes: 1,
  });
  uploader.writeBytes(0, Uint8Array.of(1, 2, 3, 4));
  uploader.writeBytes(512, Uint8Array.of(5, 6, 7, 8));

  const original = gl.bufferSubData;
  const results = [];
  const fired = new Set();
  gl.bufferSubData = (...args) => {
    const r = original(...args);
    const offset = args[1];
    if (offset === 0 && !fired.has('l1')) {
      fired.add('l1');
      uploader.writeBytes(128, Uint8Array.of(11, 12, 13, 14));
      uploader.writeBytes(256, Uint8Array.of(21, 22, 23, 24));
      results.push(uploader.flushUploads());
    } else if (offset === 128 && !fired.has('l2')) {
      fired.add('l2');
      uploader.writeBytes(320, Uint8Array.of(31, 32, 33, 34));
      uploader.writeBytes(448, Uint8Array.of(41, 42, 43, 44));
      results.push(uploader.flushUploads());
    } else if (offset === 320 && !fired.has('l3')) {
      fired.add('l3');
      uploader.writeBytes(640, Uint8Array.of(51, 52, 53, 54));
      uploader.writeBytes(768, Uint8Array.of(61, 62, 63, 64));
      results.push(uploader.flushUploads());
    }
    return r;
  };
  const outer = uploader.flushUploads();
  gl.bufferSubData = original;

  assert.deepEqual(results, [
    { calls: 2, bytesUploaded: 8, fullUploads: 0 },
    { calls: 2, bytesUploaded: 8, fullUploads: 0 },
    { calls: 2, bytesUploaded: 8, fullUploads: 0 },
  ], 'each nested flush uploads its own two ranges');
  assert.deepEqual(outer, { calls: 2, bytesUploaded: 8, fullUploads: 0 });
  assert.deepEqual(uploader.lastUploads, [
    { byteOffset: 0, byteLength: 4 },
    { byteOffset: 512, byteLength: 4 },
  ]);
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(0, 4), Uint8Array.of(1, 2, 3, 4));
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(128, 132), Uint8Array.of(11, 12, 13, 14));
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(256, 260), Uint8Array.of(21, 22, 23, 24));
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(320, 324), Uint8Array.of(31, 32, 33, 34));
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(448, 452), Uint8Array.of(41, 42, 43, 44));
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(512, 516), Uint8Array.of(5, 6, 7, 8));
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(640, 644), Uint8Array.of(51, 52, 53, 54));
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(768, 772), Uint8Array.of(61, 62, 63, 64));
  assert.equal(uploader.pendingDirtyCount, 0);
});

test('M199-23: reentrant setOrderIndex during explicit dirtyRanges normalization is rejected without dropping outer ranges', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16 });
  uploader.setOrderIndex(new Uint32Array([1, 2, 3, 4, 5, 6, 7, 8]));

  let fired = false;
  let nestedError = null;
  let nestedResult;
  const evil = {};
  Object.defineProperty(evil, 'byteStart', {
    get() {
      if (!fired) {
        fired = true;
        try {
          nestedResult = uploader.setOrderIndex(new Uint32Array([9, 2, 3, 4, 5, 6, 7, 8]));
        } catch (error) {
          nestedError = error;
        }
      }
      return 28;
    },
  });
  Object.defineProperty(evil, 'byteEnd', { get() { return 32; } });

  // Outer explicit dirty ranges: word 2 ([8,12)) and word 7 ([28,32)). The evil
  // getter reenters setOrderIndex while the outer call is normalizing ranges;
  // before the guard that nested call overwrote orderRangesFlat[0..1], so the
  // outer [8,12) range was dropped and word 2 stayed at 3.
  const outer = uploader.setOrderIndex(new Uint32Array([1, 2, 99, 4, 5, 6, 7, 77]), [[8, 12], evil]);

  assert.ok(nestedError instanceof Error && /reentrant/.test(nestedError.message), 'nested normalization call is rejected honestly');
  assert.equal(nestedResult, undefined);
  assert.deepEqual(outer, { calls: 2, bytesUploaded: 8 }, 'outer keeps both explicit ranges');
  assert.deepEqual(gpuWords(uploader, 8), [1, 2, 99, 4, 5, 6, 7, 77], 'both outer words uploaded, nested word 0 not applied');
  assert.deepEqual(Array.from(uploader.orderIndices.subarray(0, 8)), [1, 2, 99, 4, 5, 6, 7, 77], 'mirror matches GPU');
  // A nested setOrderIndex during an active order upload is rejected with
  // /reentrant/; after the outer upload completes, updates work again.
  const original = gl.bufferSubData;
  let nestedLaterError = null;
  let nestedLaterResult;
  gl.bufferSubData = (...args) => {
    const r = original(...args);
    if (args[1] === 28) {
      try {
        nestedLaterResult = uploader.setOrderIndex(new Uint32Array([1, 2, 99, 4, 5, 6, 44, 77]));
      } catch (error) {
        nestedLaterError = error;
      }
    }
    return r;
  };
  assert.deepEqual(uploader.setOrderIndex(new Uint32Array([1, 2, 99, 4, 5, 6, 7, 55])), { calls: 1, bytesUploaded: 4 });
  gl.bufferSubData = original;
  assert.ok(nestedLaterError instanceof Error && /reentrant/.test(nestedLaterError.message), 'nested order update during upload is rejected');
  assert.equal(nestedLaterResult, undefined);
  assert.deepEqual(gpuWords(uploader, 8), [1, 2, 99, 4, 5, 6, 7, 55]);
  assert.deepEqual(Array.from(uploader.orderIndices.subarray(0, 8)), [1, 2, 99, 4, 5, 6, 7, 55], 'mirror matches GPU');
  assert.deepEqual(uploader.setOrderIndex(new Uint32Array([1, 2, 99, 4, 5, 6, 44, 55])), { calls: 1, bytesUploaded: 4 });
  assert.deepEqual(gpuWords(uploader, 8), [1, 2, 99, 4, 5, 6, 44, 55]);
  assert.deepEqual(Array.from(uploader.orderIndices.subarray(0, 8)), [1, 2, 99, 4, 5, 6, 44, 55]);
});

test('M199-24: mergeGapBytes getter reentering setOrderIndex is rejected during option snapshot; outer explicit update lands', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16 });
  uploader.setOrderIndex(new Uint32Array([1, 2, 3, 4, 5, 6, 7, 8]));

  let mergeGapReads = 0;
  let nestedError = null;
  let nestedResult;
  const orderOptions = {};
  Object.defineProperty(orderOptions, 'mergeGapBytes', {
    get() {
      mergeGapReads += 1;
      try {
        nestedResult = uploader.setOrderIndex(new Uint32Array([1, 2, 3, 77, 5, 6, 7, 8]));
      } catch (error) {
        nestedError = error;
      }
      return 0;
    },
  });
  const outer = uploader.setOrderIndex(new Uint32Array([1, 2, 99, 4, 5, 6, 7, 8]), [[8, 12]], orderOptions);

  assert.equal(mergeGapReads, 1, 'mergeGapBytes is read once while the guard is held');
  assert.ok(nestedError instanceof Error && /reentrant/.test(nestedError.message), 'reentrant order call from the options getter is rejected');
  assert.equal(nestedResult, undefined);
  assert.deepEqual(outer, { calls: 1, bytesUploaded: 4 }, 'outer uploads its explicit range');
  assert.deepEqual(gpuWords(uploader, 8), [1, 2, 99, 4, 5, 6, 7, 8], 'outer word 2 landed; nested word 3 was never applied');
  assert.deepEqual(Array.from(uploader.orderIndices.subarray(0, 8)), [1, 2, 99, 4, 5, 6, 7, 8], 'mirror matches GPU');
  assert.deepEqual(uploader.setOrderIndex(new Uint32Array([1, 2, 99, 4, 5, 6, 7, 8])), { calls: 0, bytesUploaded: 0 }, 'converged: identical resubmission is a no-op');

  // A throwing options getter aborts before normalization commits anything;
  // a retry with normal options applies the diff correctly.
  const throwingOptions = {};
  Object.defineProperty(throwingOptions, 'mergeGapBytes', {
    get() {
      try { uploader.setOrderIndex(new Uint32Array([9, 9, 9, 9, 9, 9, 9, 9])); } catch { /* rejected */ }
      throw new Error('options boom');
    },
  });
  assert.throws(
    () => uploader.setOrderIndex(new Uint32Array([1, 2, 55, 4, 5, 6, 7, 8]), [[8, 12]], throwingOptions),
    /options boom/,
  );
  assert.deepEqual(gpuWords(uploader, 8), [1, 2, 99, 4, 5, 6, 7, 8], 'throwing getter left GPU unchanged');
  assert.deepEqual(Array.from(uploader.orderIndices.subarray(0, 8)), [1, 2, 99, 4, 5, 6, 7, 8], 'throwing getter left mirror unchanged');
  assert.deepEqual(uploader.setOrderIndex(new Uint32Array([1, 2, 55, 4, 5, 6, 7, 8])), { calls: 1, bytesUploaded: 4 }, 'retry diff still sees the prior logical order');
  assert.deepEqual(gpuWords(uploader, 8), [1, 2, 55, 4, 5, 6, 7, 8]);
  assert.deepEqual(Array.from(uploader.orderIndices.subarray(0, 8)), [1, 2, 55, 4, 5, 6, 7, 8]);
});

test('M199-25: nested setOrderIndex during an active order upload is rejected — overlapping words never clobber the mirror or revert pending ranges', () => {
  // Manifestation 1: nested write to a word already uploaded (mirror clobber).
  {
    const gl = createMockGL();
    const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16 });
    uploader.setOrderIndex(new Uint32Array([1, 2, 3, 4, 5, 6, 7, 8]));
    const initialReport = uploader.lastOrderUpload;
    const original = gl.bufferSubData;
    let fired = false;
    let nestedError = null;
    let nestedResult;
    let reportDuring;
    gl.bufferSubData = (...args) => {
      const r = original(...args);
      if (!fired && args[1] === 8) {
        fired = true;
        try {
          nestedResult = uploader.setOrderIndex(new Uint32Array([1, 2, 33, 4, 5, 6, 7, 8]));
        } catch (error) {
          nestedError = error;
        }
        reportDuring = uploader.lastOrderUpload;
      }
      return r;
    };
    const outer = uploader.setOrderIndex(new Uint32Array([1, 2, 99, 4, 5, 88, 7, 77]));
    gl.bufferSubData = original;

    assert.ok(nestedError instanceof Error && /reentrant/.test(nestedError.message), 'overlapping nested order call is rejected');
    assert.equal(nestedResult, undefined);
    assert.deepEqual(reportDuring, initialReport, 'rejected nested call leaves the report with the outermost call');
    assert.deepEqual(outer, { calls: 3, bytesUploaded: 12 });
    assert.deepEqual(uploader.lastOrderUpload, { calls: 3, bytesUploaded: 12 });
    assert.deepEqual(gpuWords(uploader, 8), [1, 2, 99, 4, 5, 88, 7, 77]);
    assert.deepEqual(Array.from(uploader.orderIndices.subarray(0, 8)), [1, 2, 99, 4, 5, 88, 7, 77], 'mirror matches GPU after the upload');
    assert.deepEqual(uploader.setOrderIndex(new Uint32Array([1, 2, 99, 4, 5, 88, 7, 77])), { calls: 0, bytesUploaded: 0 }, 'identical resubmission is a true no-op');
  }
  // Manifestation 2: nested write to a word still pending in the outer range list.
  {
    const gl = createMockGL();
    const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16 });
    uploader.setOrderIndex(new Uint32Array([1, 2, 3, 4, 5, 6, 7, 8]));
    const original = gl.bufferSubData;
    let fired = false;
    let nestedError = null;
    let nestedResult;
    gl.bufferSubData = (...args) => {
      const r = original(...args);
      if (!fired && args[1] === 8) {
        fired = true;
        try {
          nestedResult = uploader.setOrderIndex(new Uint32Array([1, 2, 3, 4, 5, 66, 7, 8]));
        } catch (error) {
          nestedError = error;
        }
      }
      return r;
    };
    const outer = uploader.setOrderIndex(new Uint32Array([1, 2, 99, 4, 5, 88, 7, 77]));
    gl.bufferSubData = original;

    assert.ok(nestedError instanceof Error && /reentrant/.test(nestedError.message), 'pending-range nested order call is rejected');
    assert.equal(nestedResult, undefined);
    assert.deepEqual(outer, { calls: 3, bytesUploaded: 12 });
    assert.deepEqual(gpuWords(uploader, 8), [1, 2, 99, 4, 5, 88, 7, 77], 'outer pending word 5 landed; rejected nested word 5 never applied');
    assert.deepEqual(Array.from(uploader.orderIndices.subarray(0, 8)), [1, 2, 99, 4, 5, 88, 7, 77], 'mirror matches GPU');
    assert.deepEqual(uploader.setOrderIndex(new Uint32Array([1, 2, 99, 4, 5, 88, 7, 77])), { calls: 0, bytesUploaded: 0 });
  }
});

test('M199-26: two uploaders sharing gl + stateCache rebind the owner buffer after a nested upload from the other', () => {
  const gl = createMockGL();
  const cache = createGLStateCache(gl);
  const shared = { capacityInstances: 16, strideBytes: 64, mergeGapBytes: 0, alignBytes: 1, stateCache: cache };
  const A = createInstanceBufferUploader(gl, shared);
  const B = createInstanceBufferUploader(gl, shared);
  assert.equal(A.stateCache, cache);
  assert.equal(B.stateCache, cache);
  A.writeBytes(0, Uint8Array.of(1, 2, 3, 4));
  A.writeBytes(16, Uint8Array.of(5, 6, 7, 8));

  const original = gl.bufferSubData;
  let fired = false;
  let innerResult;
  gl.bufferSubData = (...args) => {
    const r = original(...args);
    if (!fired && args[0] === gl.ARRAY_BUFFER && args[1] === 0) {
      fired = true;
      B.writeBytes(32, Uint8Array.of(9, 10, 11, 12));
      innerResult = B.flushUploads();
    }
    return r;
  };
  const outer = A.flushUploads();
  gl.bufferSubData = original;

  assert.deepEqual(innerResult, { calls: 1, bytesUploaded: 4, fullUploads: 0 });
  assert.deepEqual(outer, { calls: 2, bytesUploaded: 8, fullUploads: 0 }, 'A uploads both of its ranges');
  assertBytesEqual(A.buffer.gpuBytes.subarray(0, 4), Uint8Array.of(1, 2, 3, 4), 'A range 0 landed in A buffer');
  assertBytesEqual(A.buffer.gpuBytes.subarray(16, 20), Uint8Array.of(5, 6, 7, 8), 'A range 1 landed in A buffer after B nested upload');
  assertBytesEqual(B.buffer.gpuBytes.subarray(32, 36), Uint8Array.of(9, 10, 11, 12), 'B nested range landed in B buffer');
  assertBytesEqual(B.buffer.gpuBytes.subarray(16, 20), Uint8Array.of(0, 0, 0, 0), 'B buffer was not overwritten by A range 1');
  assertBytesEqual(A.buffer.gpuBytes.subarray(32, 36), Uint8Array.of(0, 0, 0, 0), 'A buffer was not overwritten by B range');
});

test('M199-27: uploaders without an explicit stateCache share the per-gl cache and coordinate sequential uploads', () => {
  const gl = createMockGL();
  const A = createInstanceBufferUploader(gl, { capacityInstances: 8, strideBytes: 32, mergeGapBytes: 0, alignBytes: 1 });
  const B = createInstanceBufferUploader(gl, { capacityInstances: 8, strideBytes: 32, mergeGapBytes: 0, alignBytes: 1 });
  assert.equal(A.stateCache, B.stateCache, 'default state cache is shared per gl');

  // B's init bound B.buffer on the shared ARRAY_BUFFER slot. A must re-assert
  // its own buffer instead of trusting a stale per-uploader cache.
  A.writeBytes(0, Uint8Array.of(1, 2, 3, 4));
  assert.deepEqual(A.flushUploads(), { calls: 1, bytesUploaded: 4, fullUploads: 0 });
  assertBytesEqual(A.buffer.gpuBytes.subarray(0, 4), Uint8Array.of(1, 2, 3, 4), 'A bytes landed in A buffer');
  assert.equal(B.buffer.gpuBytes[0], 0, 'B buffer untouched by A flush');

  B.writeBytes(8, Uint8Array.of(5, 6, 7, 8));
  assert.deepEqual(B.flushUploads(), { calls: 1, bytesUploaded: 4, fullUploads: 0 });
  assertBytesEqual(B.buffer.gpuBytes.subarray(8, 12), Uint8Array.of(5, 6, 7, 8), 'B bytes landed in B buffer');
  assertBytesEqual(A.buffer.gpuBytes.subarray(8, 12), Uint8Array.of(0, 0, 0, 0), 'A buffer untouched by B flush');

  // Distinct contexts still get distinct default caches.
  const gl2 = createMockGL();
  const C = createInstanceBufferUploader(gl2, { capacityInstances: 8, strideBytes: 32 });
  assert.notEqual(A.stateCache, C.stateCache);
});

test('M199-28: restoreContext reentered during an active upload is rejected; outer GPU/mirror and reports stay intact', () => {
  // Order upload reentry: restoreContext re-uploaded the pre-call mirror mid
  // upload, leaving the already-uploaded word stale in the GPU buffer while the
  // mirror recorded it and a later identical resubmission became a no-op.
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16 });
  uploader.setOrderIndex(new Uint32Array([1, 2, 3, 4, 5, 6, 7, 8]));
  const original = gl.bufferSubData;
  let fired = false;
  let reentrantError = null;
  gl.bufferSubData = (...args) => {
    const r = original(...args);
    if (!fired && args[1] === 8) {
      fired = true;
      try { uploader.restoreContext(); } catch (error) { reentrantError = error; }
    }
    return r;
  };
  const res = uploader.setOrderIndex(new Uint32Array([1, 2, 99, 4, 5, 88, 7, 77]));
  gl.bufferSubData = original;

  assert.ok(reentrantError instanceof Error && /reentrant/.test(reentrantError.message), 'nested restoreContext during order upload is rejected');
  assert.deepEqual(res, { calls: 3, bytesUploaded: 12 });
  assert.deepEqual(uploader.lastOrderUpload, { calls: 3, bytesUploaded: 12 });
  assert.deepEqual(gpuWords(uploader, 8), [1, 2, 99, 4, 5, 88, 7, 77], 'every outer order range landed');
  assert.deepEqual(Array.from(uploader.orderIndices.subarray(0, 8)), [1, 2, 99, 4, 5, 88, 7, 77], 'mirror matches GPU');
  assert.deepEqual(uploader.setOrderIndex(new Uint32Array([1, 2, 99, 4, 5, 88, 7, 77])), { calls: 0, bytesUploaded: 0 }, 'identical resubmission is a no-op');
  uploader.restoreContext();
  assert.deepEqual(gpuWords(uploader, 8), [1, 2, 99, 4, 5, 88, 7, 77], 'restoreContext works after the upload and re-uploads the committed mirror');

  // Instance flush reentry: restoreContext reset dirtyCount/lastUploads mid
  // flush; the outer upload continued but reported an empty lastUploads.
  const gl2 = createMockGL();
  const flusher = createInstanceBufferUploader(gl2, {
    capacityInstances: 16, strideBytes: 64, mergeGapBytes: 0, alignBytes: 1,
  });
  flusher.writeBytes(0, Uint8Array.of(1, 2, 3, 4));
  flusher.writeBytes(16, Uint8Array.of(5, 6, 7, 8));
  const original2 = gl2.bufferSubData;
  let fired2 = false;
  let reentrantError2 = null;
  gl2.bufferSubData = (...args) => {
    const r = original2(...args);
    if (!fired2 && args[1] === 0) {
      fired2 = true;
      try { flusher.restoreContext(); } catch (error) { reentrantError2 = error; }
    }
    return r;
  };
  const outer = flusher.flushUploads();
  gl2.bufferSubData = original2;

  assert.ok(reentrantError2 instanceof Error && /reentrant/.test(reentrantError2.message), 'nested restoreContext during instance flush is rejected');
  assert.deepEqual(outer, { calls: 2, bytesUploaded: 8, fullUploads: 0 });
  assert.deepEqual(flusher.lastUploads, [
    { byteOffset: 0, byteLength: 4 },
    { byteOffset: 16, byteLength: 4 },
  ], 'outer flush report stays intact');
  assertBytesEqual(flusher.buffer.gpuBytes.subarray(0, 4), Uint8Array.of(1, 2, 3, 4));
  assertBytesEqual(flusher.buffer.gpuBytes.subarray(16, 20), Uint8Array.of(5, 6, 7, 8));
  assert.equal(flusher.pendingDirtyCount, 0);
});

test('M199-29: external shared-cache bind or invalidateAll during an upload forces re-assert of the owner buffer', () => {
  const gl = createMockGL();
  const cache = createGLStateCache(gl);
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 8, strideBytes: 32, mergeGapBytes: 0, alignBytes: 1, stateCache: cache,
  });
  uploader.writeBytes(0, Uint8Array.of(1, 2, 3, 4));
  uploader.writeBytes(16, Uint8Array.of(5, 6, 7, 8));
  const rogue = { id: 'rogue', gpuBytes: new Uint8Array(64) };
  const original = gl.bufferSubData;
  let fired = false;
  gl.bufferSubData = (...args) => {
    const r = original(...args);
    if (!fired && args[0] === gl.ARRAY_BUFFER && args[1] === 0) {
      fired = true;
      cache.bindBuffer(gl.ARRAY_BUFFER, rogue);
    }
    return r;
  };
  const outer = uploader.flushUploads();
  gl.bufferSubData = original;

  assert.deepEqual(outer, { calls: 2, bytesUploaded: 8, fullUploads: 0 });
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(0, 4), Uint8Array.of(1, 2, 3, 4), 'range 0 landed in owner buffer');
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(16, 20), Uint8Array.of(5, 6, 7, 8), 'range 1 landed in owner buffer after external shared-cache bind');
  assert.equal(rogue.gpuBytes.every((byte) => byte === 0), true, 'rogue buffer received no uploader bytes');

  // Raw external rebind paired with the documented invalidateAll() contract
  // mid-upload: the next range must still rebind the owner buffer.
  uploader.writeBytes(24, Uint8Array.of(9, 10, 11, 12));
  uploader.writeBytes(0, Uint8Array.of(2, 2, 2, 2));
  let fired2 = false;
  gl.bufferSubData = (...args) => {
    const r = original(...args);
    if (!fired2 && args[0] === gl.ARRAY_BUFFER && args[1] === 0) {
      fired2 = true;
      cache.invalidateAll();
      gl.bindBuffer(gl.ARRAY_BUFFER, rogue);
    }
    return r;
  };
  const outer2 = uploader.flushUploads();
  gl.bufferSubData = original;

  assert.deepEqual(outer2, { calls: 2, bytesUploaded: 8, fullUploads: 0 });
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(0, 4), Uint8Array.of(2, 2, 2, 2), 'range 0 landed after invalidation');
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(24, 28), Uint8Array.of(9, 10, 11, 12), 'range 1 landed in owner buffer after raw rebind + invalidateAll');
  assert.equal(rogue.gpuBytes[24], 0, 'rogue buffer untouched by the post-invalidation range');

  // Switching the current VAO mid-upload changes the ELEMENT_ARRAY binding
  // slot; the next order range must bind the order buffer in the new VAO.
  const orderGl = createMockGL();
  const orderCache = createGLStateCache(orderGl);
  const orderUploader = createInstanceBufferUploader(orderGl, {
    capacityInstances: 4, strideBytes: 16, stateCache: orderCache,
  });
  orderCache.bindVertexArray({ vao: 1 });
  orderUploader.setOrderIndex(new Uint32Array([1, 2, 3, 4]));
  const originalOrder = orderGl.bufferSubData;
  let switched = false;
  orderGl.bufferSubData = (...args) => {
    const r = originalOrder(...args);
    if (!switched && args[0] === orderGl.ELEMENT_ARRAY_BUFFER && args[1] === 4) {
      switched = true;
      orderCache.bindVertexArray({ vao: 2 });
    }
    return r;
  };
  const orderRes = orderUploader.setOrderIndex(new Uint32Array([1, 22, 3, 44]));
  orderGl.bufferSubData = originalOrder;
  assert.deepEqual(orderRes, { calls: 2, bytesUploaded: 8 });
  assert.deepEqual(gpuWords(orderUploader, 4), [1, 22, 3, 44], 'both order ranges landed after a mid-upload VAO switch');
});
