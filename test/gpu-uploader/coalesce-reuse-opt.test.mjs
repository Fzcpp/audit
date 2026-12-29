// M34 optimization regression tests: append-tail coalescing in pushDirtyPair
// and reusable failure re-queue storage. Byte-parity is asserted against the
// mock GPU backing store; pending-pair counts assert the churn reduction.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createInstanceBufferUploader } from '../../src/gpu-uploader/buffer-uploader.mjs';
import { createMockGL } from './helpers.mjs';

function assertBytesEqual(actual, expected, label) {
  assert.equal(actual.byteLength, expected.byteLength, `${label} byteLength`);
  assert.deepEqual(Array.from(actual), Array.from(expected), label);
}

test('M34: per-field writes to one instance coalesce into one pending pair, bytes identical', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 16, strideBytes: 208, mergeGapBytes: 64, alignBytes: 4,
  });
  // Six fields of slot 3, each < 64B from the previous (pre-opt: 6 pairs).
  uploader.writeInstance(3, new Uint8Array([1, 1, 1, 1]), 0, 4);
  uploader.writeInstance(3, new Uint8Array([2, 2, 2, 2]), 16, 4);
  uploader.writeInstance(3, new Uint8Array([3, 3, 3, 3]), 32, 4);
  uploader.writeInstance(3, new Uint8Array([4, 4, 4, 4]), 48, 4);
  uploader.writeInstance(3, new Uint8Array([5, 5, 5, 5]), 64, 4);
  uploader.writeInstance(3, new Uint8Array([6, 6, 6, 6]), 80, 4);
  assert.equal(uploader.pendingDirtyCount, 1, 'touching field writes extend the tail pair in place');
  assert.deepEqual(uploader.getDirtyRanges(), [
    { byteOffset: 3 * 208, byteLength: 84 },
  ], 'preview shows the single coalesced range');

  const res = uploader.flushUploads();
  assert.deepEqual(res, { calls: 1, bytesUploaded: 84, fullUploads: 0 });
  const gpu = uploader.buffer.gpuBytes;
  assertBytesEqual(gpu.subarray(624, 628), new Uint8Array([1, 1, 1, 1]), 'field 0 bytes');
  assertBytesEqual(gpu.subarray(704, 708), new Uint8Array([6, 6, 6, 6]), 'field 5 bytes');
  assert.equal(uploader.pendingDirtyCount, 0);
});

test('M34: gap larger than mergeGapBytes never coalesces; exact-gap boundary does', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 16, strideBytes: 64, mergeGapBytes: 64, alignBytes: 1,
  });
  uploader.writeBytes(0, Uint8Array.of(1, 2, 3, 4)); // [0,4)
  uploader.writeBytes(68, Uint8Array.of(5, 6, 7, 8)); // gap 64 == mergeGapBytes -> coalesce
  assert.equal(uploader.pendingDirtyCount, 1, 'gap == mergeGapBytes extends the tail');
  uploader.writeBytes(137, Uint8Array.of(9, 9, 9, 9)); // gap 137-72=65 > 64 -> new pair
  assert.equal(uploader.pendingDirtyCount, 2, 'gap > mergeGapBytes stays a separate pair');
  const res = uploader.flushUploads();
  assert.deepEqual(res, { calls: 2, bytesUploaded: 76, fullUploads: 0 });
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(0, 4), Uint8Array.of(1, 2, 3, 4), 'first field');
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(137, 141), new Uint8Array([9, 9, 9, 9]), 'far field');
});

test('M34: backward-arriving writes extend the tail start; merged preview byte-identical', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 16, strideBytes: 64, mergeGapBytes: 16, alignBytes: 1,
  });
  uploader.writeBytes(100, Uint8Array.of(10, 11, 12, 13)); // [100,104)
  uploader.writeBytes(88, Uint8Array.of(20, 21, 22, 23)); // [88,92) gap 8 <= 16 back-extends tail
  uploader.writeBytes(92, Uint8Array.of(30, 31)); // [92,94) inside extended tail, no growth
  assert.equal(uploader.pendingDirtyCount, 1);
  assert.deepEqual(uploader.getDirtyRanges(), [{ byteOffset: 88, byteLength: 16 }]);
  assert.deepEqual(uploader.flushUploads(), { calls: 1, bytesUploaded: 16, fullUploads: 0 });
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(88, 104), Uint8Array.of(
    20, 21, 22, 23, 30, 31, 0, 0, 0, 0, 0, 0, 10, 11, 12, 13,
  ), 'backward + interior writes landed byte-identically');
});

test('M34: zero mergeGapBytes coalesces only overlapping/touching pairs', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 16, strideBytes: 64, mergeGapBytes: 0, alignBytes: 1,
  });
  uploader.writeBytes(0, Uint8Array.of(1, 2, 3, 4)); // [0,4)
  uploader.writeBytes(4, Uint8Array.of(5, 6)); // touches at 4 -> coalesce to [0,6)
  uploader.writeBytes(10, Uint8Array.of(7, 8)); // gap 4 > 0 -> separate
  assert.equal(uploader.pendingDirtyCount, 2);
  assert.deepEqual(uploader.flushUploads(), { calls: 2, bytesUploaded: 8, fullUploads: 0 });
});

test('M34: failed flush re-queues distinct pairs repeatedly without coalescing them away', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 16, strideBytes: 64, mergeGapBytes: 1024, alignBytes: 1,
  });
  // Two far writes: flush merges them into ONE range (gap 508 <= 1024), so a
  // first-range failure re-queues exactly that one merged range.
  uploader.writeBytes(0, Uint8Array.of(1, 2, 3, 4));
  uploader.writeBytes(512, Uint8Array.of(5, 6, 7, 8));
  assert.equal(uploader.pendingDirtyCount, 1, 'wide-gap writes coalesced at append time');

  const original = gl.bufferSubData;
  let failuresLeft = 2;
  gl.bufferSubData = (...args) => {
    if (failuresLeft > 0) { failuresLeft -= 1; throw new Error('boom'); }
    return original(...args);
  };
  assert.throws(() => uploader.flushUploads(), /boom/);
  assert.equal(uploader.pendingDirtyCount, 1, 'merged range re-queued raw after 1st failure');
  // A fresh write touching the re-queued range must NOT fold into it: the
  // requeue invalidated the tail, so this appends its own pair.
  uploader.writeBytes(516, Uint8Array.of(9, 10, 11, 12));
  assert.equal(uploader.pendingDirtyCount, 2, 'write after requeue starts a fresh tail pair');
  assert.throws(() => uploader.flushUploads(), /boom/);
  assert.equal(uploader.pendingDirtyCount, 1, 'second failure re-queues the re-merged tail once');
  gl.bufferSubData = original;

  const res = uploader.flushUploads();
  assert.deepEqual(res, { calls: 1, bytesUploaded: 520, fullUploads: 0 });
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(0, 4), Uint8Array.of(1, 2, 3, 4), 'retry landed first write');
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(512, 520), Uint8Array.of(5, 6, 7, 8, 9, 10, 11, 12), 'retry landed second write');
  assert.equal(uploader.pendingDirtyCount, 0);
});

test('M34: clearDirty and growth invalidate the tail so stale bytes never fold into new pairs', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 4, strideBytes: 64, mergeGapBytes: 64, alignBytes: 1,
  });
  uploader.writeBytes(0, Uint8Array.of(1, 2, 3, 4));
  uploader.clearDirty();
  assert.equal(uploader.pendingDirtyCount, 0);
  uploader.writeBytes(8, Uint8Array.of(5, 6, 7, 8)); // would touch pre-clear tail [0,4) gap 4
  assert.equal(uploader.pendingDirtyCount, 1, 'post-clear write is its own pair, not a tail extension of cleared bytes');
  assert.deepEqual(uploader.getDirtyRanges(), [{ byteOffset: 8, byteLength: 4 }]);

  // Growth (bufferData full upload) clears dirty state: tail must reset too.
  uploader.writeBytes(300, Uint8Array.of(9, 9, 9, 9)); // triggers grow past capacity 4
  assert.equal(uploader.pendingDirtyCount, 1, 'only the post-growth write is pending');
  assert.deepEqual(uploader.flushUploads(), { calls: 1, bytesUploaded: 4, fullUploads: 0 });
});

test('M34: steady-state coalesced marks + flush perform no Int32Array.set copies', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 64, strideBytes: 64, mergeGapBytes: 64, alignBytes: 1,
  });
  uploader.markDirtyRanges([[0, 4]]);
  uploader.flushUploads(); // warm scratch growth

  let setCalls = 0;
  const originalSet = Int32Array.prototype.set;
  Int32Array.prototype.set = function (...args) { setCalls += 1; return originalSet.call(this, ...args); };
  try {
    for (let frame = 0; frame < 10; frame += 1) {
      // Three touching field writes per frame: coalesced in place, no copies.
      uploader.writeBytes(frame * 64, Uint8Array.of(1, 2, 3, 4));
      uploader.writeBytes(frame * 64 + 16, Uint8Array.of(5, 6, 7, 8));
      uploader.writeBytes(frame * 64 + 32, Uint8Array.of(9, 10, 11, 12));
      assert.equal(uploader.pendingDirtyCount, 1, `frame ${frame} coalesced to one pair`);
      const res = uploader.flushUploads();
      assert.equal(res.calls, 1);
      assert.equal(res.bytesUploaded, 36);
    }
  } finally {
    Int32Array.prototype.set = originalSet;
  }
  assert.equal(setCalls, 0, 'no Int32Array.set copies on the coalesced steady-state path');
});
