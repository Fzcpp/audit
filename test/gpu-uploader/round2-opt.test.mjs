// M59 round-2 optimization: sorted-arrival merge fast path, growth prefix
// copy hygiene, and single-view flush. Byte-parity is asserted against the
// mock GPU backing store; call counts assert the eliminated work.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createInstanceBufferUploader, mergeByteRanges } from '../../src/gpu-uploader/buffer-uploader.mjs';
import { createMockGL } from './helpers.mjs';

test('M59: already-sorted merge input merges identically and leaves input untouched', () => {
  const sorted = [[0, 4], [16, 20], [20, 24], [100, 104]];
  assert.deepEqual(mergeByteRanges(sorted, { gapBytes: 0 }), [[0, 4], [16, 24], [100, 104]]);
  assert.deepEqual(sorted, [[0, 4], [16, 20], [20, 24], [100, 104]], 'input array not mutated');

  // Tie on start, descending end: still a valid sort order, probe accepts.
  assert.deepEqual(mergeByteRanges([[5, 7], [5, 20], [9, 10]], { gapBytes: 0 }), [[5, 20]]);
  // Descending input still merges correctly through the heap path.
  assert.deepEqual(mergeByteRanges([[100, 104], [20, 24], [16, 20], [0, 4]], { gapBytes: 0 }),
    [[0, 4], [16, 24], [100, 104]]);
  assert.deepEqual(mergeByteRanges([[0, 4], [100, 104], [20, 24]], { gapBytes: 80 }), [[0, 104]]);
});

test('M59: large sorted markDirtyRanges flush uploads in ascending order, bytes identical', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 64, strideBytes: 64, mergeGapBytes: 0, alignBytes: 1,
  });
  const ranges = [];
  for (let i = 0; i < 40; i += 1) ranges.push([i * 64, i * 64 + 4]);
  uploader.markDirtyRanges(ranges);
  const res = uploader.flushUploads();
  assert.deepEqual(res, { calls: 40, bytesUploaded: 160, fullUploads: 0 });
  const calls = gl.callsTo('bufferSubData');
  for (let i = 1; i < calls.length; i += 1) {
    assert.ok(calls[i].args[1] > calls[i - 1].args[1], `upload ${i} offset ascending`);
  }
});

test('M59: growth never copies more than the previous staging length', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 4, strideBytes: 64, mergeGapBytes: 0, alignBytes: 1,
  });
  uploader.writeBytes(0, Uint8Array.of(1, 2, 3, 4));
  uploader.writeBytes(252, Uint8Array.of(5, 6, 7, 8)); // last slot, byte 255
  // Fill staging with a non-zero pattern so a dropped prefix byte is visible.
  uploader.writeBytes(4, Uint8Array.of(11, 12, 13, 14));
  uploader.flushUploads();

  let subarrayCalls = 0;
  const proto = Uint8Array.prototype;
  const originalSubarray = proto.subarray;
  proto.subarray = function (...args) { subarrayCalls += 1; return originalSubarray.apply(this, args); };
  try {
    uploader.grow(5); // 4 -> max(2*4, 5) = 8 instances = 512 bytes; prefix copy is 256 bytes
    assert.ok(subarrayCalls <= 1, `growth prefix copy uses at most one subarray, got ${subarrayCalls}`);
  } finally {
    proto.subarray = originalSubarray;
  }

  const gpu = uploader.buffer.gpuBytes;
  assert.deepEqual(Array.from(gpu.subarray(0, 4)), [1, 2, 3, 4], 'prefix byte 0 preserved');
  assert.deepEqual(Array.from(gpu.subarray(4, 8)), [11, 12, 13, 14], 'interior prefix bytes preserved');
  assert.deepEqual(Array.from(gpu.subarray(252, 256)), [5, 6, 7, 8], 'last byte of old staging preserved');
  assert.equal(gpu.byteLength, 512);
});

test('M59: flush issues one Uint8Array view per merged range, no subarray dispatch', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 16, strideBytes: 64, mergeGapBytes: 0, alignBytes: 1,
  });
  uploader.writeBytes(0, Uint8Array.of(1, 2, 3, 4));
  uploader.writeBytes(64, Uint8Array.of(5, 6, 7, 8));
  uploader.writeBytes(128, Uint8Array.of(9, 10, 11, 12));

  const proto = Uint8Array.prototype;
  const originalSubarray = proto.subarray;
  let subarrayCalls = 0;
  proto.subarray = function (...args) { subarrayCalls += 1; return originalSubarray.apply(this, args); };
  try {
    const res = uploader.flushUploads();
    assert.deepEqual(res, { calls: 3, bytesUploaded: 12, fullUploads: 0 });
  } finally {
    proto.subarray = originalSubarray;
  }
  assert.equal(subarrayCalls, 0, 'flush constructs views directly, never calls subarray');
  assert.deepEqual(Array.from(uploader.buffer.gpuBytes.subarray(64, 68)), [5, 6, 7, 8]);
});
