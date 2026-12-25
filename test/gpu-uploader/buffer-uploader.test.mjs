import test from 'node:test';
import assert from 'node:assert/strict';
import { createInstanceBufferUploader } from '../../src/gpu-uploader/buffer-uploader.mjs';
import { buildOrderIb, buildFieldSubmissions } from '../../src/render-plan/order-ib.mjs';
import { createMockGL } from './helpers.mjs';

function assertBytesEqual(actual, expected, label) {
  assert.equal(actual.byteLength, expected.byteLength, `${label} byteLength`);
  assert.deepEqual(Array.from(actual), Array.from(expected), label);
}

test('buffer-uploader: init does one bufferData (fullInitBytes), dirty flushes only bufferSubData and never grow bufferData', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64 });
  assert.equal(uploader.initialized, true);
  assert.equal(uploader.capacityInstances, 16);
  assert.equal(uploader.strideBytes, 64);
  assert.equal(uploader.fullInitBytes, 16 * 64);
  assert.equal(gl.callsTo('bufferData').length, 1);
  assert.equal(uploader.bufferDataCalls, 1);

  // Repeated init with same/smaller capacity does not reallocate.
  uploader.init(16, 64);
  uploader.init(8, 64);
  assert.equal(gl.callsTo('bufferData').length, 1);

  // Empty flush is a zero-cost no-op.
  gl.resetCalls();
  assert.deepEqual(uploader.flushUploads(), { calls: 0, bytesUploaded: 0, fullUploads: 0 });
  assert.equal(gl.calls.length, 0);

  for (let frame = 0; frame < 20; frame += 1) {
    const vals = new Float32Array([frame + 0.5, frame + 1.5, frame + 2.5, frame + 3.5]);
    uploader.writeInstance(frame % 16, vals, 16, 16);
    const result = uploader.upload();
    assert.equal(result.calls, 1);
    assert.equal(result.fullUploads, 0);
    assert.equal(result.bytesUploaded, 16);
  }
  assert.equal(uploader.bufferDataCalls, 1, 'steady-state upload must never call bufferData (cumulative counter stays 1)');
  assert.equal(uploader.fullInitBytes, 16 * 64);
  assert.equal(gl.callsTo('bufferSubData').length, 20);
});

test('buffer-uploader: two non-adjacent fields with gap < 64B merge into exactly 1 bufferSubData with exact offset/length and byte-identical payload', () => {
  const gl = createMockGL();
  const stride = 208; // VecInstance stride
  const uploader = createInstanceBufferUploader(gl);
  uploader.init(32, stride);
  assert.equal(uploader.fullInitBytes, 32 * stride);

  // Pre-fill GPU buffer with sentinel bytes to prove untouched gap is preserved exactly.
  const sentinel = new Uint8Array(stride);
  sentinel.fill(0x7a);
  uploader.writeBytes(3 * stride, sentinel);
  uploader.flushUploads();
  gl.resetCalls();

  const fieldA = new Float32Array([11.25, -3.5, 99, 0.125]); // bytes [16, 32) in slot 3
  const fieldB = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]); // bytes [52, 60) in slot 3, gap = 20B < 64B
  uploader.writeInstance(3, fieldA, 16, 16);
  uploader.writeInstance(3, fieldB, 52, 8);

  const res = uploader.flushUploads();
  // Range A = [3*208+16, +32) = [640, 656); Range B = [52+624, 60+624) = [676, 684).
  // Merged [640, 684): byteLength = 44, exact offset & length.
  assert.deepEqual(res, { calls: 1, bytesUploaded: 44, fullUploads: 0 });

  const subCalls = gl.callsTo('bufferSubData');
  assert.equal(subCalls.length, 1);
  assert.equal(subCalls[0].args[0], gl.ARRAY_BUFFER);
  assert.equal(subCalls[0].args[1], 640, 'exact byteOffset of merged range');
  const view = subCalls[0].args[2];
  assert.equal(view.byteLength, 44, 'exact byteLength of merged range');

  const expected = sentinel.slice(16, 60);
  expected.set(new Uint8Array(fieldA.buffer), 0);
  expected.set(fieldB, 36);
  assertBytesEqual(new Uint8Array(view.buffer, view.byteOffset, view.byteLength), expected, 'subData staged payload');

  // Mock GPU backing store matches both writes and retains sentinel bytes in the untouched gap.
  const gpu = uploader.buffer.gpuBytes;
  assertBytesEqual(gpu.subarray(640, 656), new Uint8Array(fieldA.buffer), 'field A in GPU buffer');
  assertBytesEqual(gpu.subarray(676, 684), fieldB, 'field B in GPU buffer');
  assertBytesEqual(gpu.subarray(656, 676), sentinel.subarray(32, 52), 'untouched gap preserved in GPU buffer');
  assert.equal(gl.callsTo('bufferData').length, 0);

  // Adjacent / overlapping writes merge; far slot separated by >=64B stays a second range.
  gl.resetCalls();
  uploader.writeInstance(0, new Uint8Array([9, 9, 9, 9]), 0, 4); // [0, 4)
  uploader.writeInstance(0, new Uint8Array([8, 8, 8, 8, 8, 8, 8, 8]), 2, 8); // [2, 10) overlaps [0,4)
  uploader.writeInstance(0, new Uint8Array([7, 7, 7, 7]), 12, 4); // [12, 16), gap [10,12)=2B < 64B -> merges to [0,16)
  const res2 = uploader.flushUploads();
  assert.deepEqual(res2, { calls: 1, bytesUploaded: 16, fullUploads: 0 });
  assert.equal(gl.callsTo('bufferSubData')[0].args[1], 0);
  assert.equal(gl.callsTo('bufferSubData')[0].args[2].byteLength, 16);

  // Far-apart fields (gap >= 64B) stay separate: 2 bufferSubData calls.
  gl.resetCalls();
  uploader.writeInstance(2, new Float32Array([1, 2, 3, 4]), 0, 16); // [416, 432)
  uploader.writeInstance(5, new Float32Array([5, 6, 7, 8]), 32, 16); // [1072, 1088), gap 640B >= 64B
  const res3 = uploader.flushUploads();
  assert.deepEqual(res3, { calls: 2, bytesUploaded: 32, fullUploads: 0 });
  const farCalls = gl.callsTo('bufferSubData');
  assert.equal(farCalls.length, 2);
  assert.equal(farCalls[0].args[1], 416);
  assert.equal(farCalls[0].args[2].byteLength, 16);
  assert.equal(farCalls[1].args[1], 1072);
  assert.equal(farCalls[1].args[2].byteLength, 16);

  // Subsequent dirty flushes never call bufferData.
  assert.equal(gl.callsTo('bufferData').length, 0);
});

test('buffer-uploader: bindBuffer is cached across flushes; dirty ranges reset after each flush', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 8, strideBytes: 32 });
  uploader.writeInstance(0, new Uint8Array(8).fill(1), 0, 8);
  uploader.flushUploads();
  const bindsAfterFirst = gl.callsTo('bindBuffer').length;
  assert.equal(bindsAfterFirst, 1);

  uploader.writeInstance(2, new Uint8Array(8).fill(2), 0, 8);
  uploader.flushUploads();
  assert.equal(gl.callsTo('bindBuffer').length, 1, 'cached bindBuffer skips redundant bind on next flush');
  assert.equal(uploader.pendingDirtyCount, 0);

  gl.resetCalls();
  assert.deepEqual(uploader.flushUploads(), { calls: 0, bytesUploaded: 0, fullUploads: 0 });
  assert.equal(gl.calls.length, 0);
});

test('buffer-uploader: orderIndex local changes upload only changed intervals via diffOrderIndex and explicit dirtyRanges', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 16,
    strideBytes: 64,
    orderTarget: gl.ELEMENT_ARRAY_BUFFER,
  });

  const initial = new Uint32Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const first = uploader.setOrderIndex(initial);
  assert.equal(first.calls, 1);
  assert.equal(first.bytesUploaded, initial.byteLength);
  const orderBuf = uploader.orderBuffer;
  assert.ok(orderBuf, 'order buffer allocated');
  assert.equal(gl.boundBuffers.get('element'), orderBuf, 'explicit orderTarget ELEMENT_ARRAY_BUFFER respected');

  gl.resetCalls();
  const next = initial.slice();
  next[2] = 42; // bytes [8, 12)
  next[3] = 43; // contiguous with [8,12) -> [8, 16)
  next[7] = 77; // bytes [28, 32)
  const changed = uploader.setOrderIndex(next);
  assert.deepEqual(changed, { calls: 2, bytesUploaded: 12 });
  const sub = gl.callsTo('bufferSubData');
  assert.equal(sub.length, 2);
  assert.equal(sub[0].args[1], 8);
  assert.equal(sub[0].args[2].byteLength, 8);
  assert.equal(sub[1].args[1], 28);
  assert.equal(sub[1].args[2].byteLength, 4);
  assert.equal(gl.callsTo('bufferData').length, 0);

  const expectedBytes = new Uint8Array(next.buffer);
  assertBytesEqual(orderBuf.gpuBytes.subarray(0, next.byteLength), expectedBytes, 'GPU order bytes after diff upload');

  // No-op update uploads nothing.
  gl.resetCalls();
  assert.deepEqual(uploader.setOrderIndex(next), { calls: 0, bytesUploaded: 0 });
  assert.equal(gl.callsTo('bufferSubData').length, 0);

  // Explicit dirtyRanges (e.g. from diffOrderIndex or external order patcher) upload exact byte intervals.
  const next2 = next.slice();
  next2[0] = 999; // [0, 4)
  next2[5] = 555; // [20, 24)
  const nextBytesBefore = expectedBytes.slice();
  nextBytesBefore.set(new Uint8Array(next2.buffer).subarray(0, 4), 0);
  nextBytesBefore.set(new Uint8Array(next2.buffer).subarray(20, 24), 20);
  const explicit = uploader.setOrderIndex(next2, [{ start: 0, end: 4 }, { byteOffset: 20, byteLength: 4 }]);
  assert.deepEqual(explicit, { calls: 2, bytesUploaded: 8 });
  assertBytesEqual(orderBuf.gpuBytes.subarray(0, next2.byteLength), nextBytesBefore, 'explicit dirtyRanges upload');

  // Default orderTarget is ELEMENT_ARRAY_BUFFER when gl exposes it (order index buffer default).
  const defaultOrder = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64 });
  defaultOrder.setOrderIndex(new Uint32Array([4, 5, 6]));
  gl.resetCalls();
  defaultOrder.setOrderIndex(new Uint32Array([4, 55, 6]));
  assert.equal(gl.callsTo('bufferSubData').length, 1);
  assert.equal(gl.callsTo('bufferSubData')[0].args[0], gl.ELEMENT_ARRAY_BUFFER);
  assert.equal(gl.callsTo('bufferSubData')[0].args[1], 4);

  // Second instance-order VBO in ARRAY_BUFFER via explicit orderTarget + byte ranges:
  const second = createInstanceBufferUploader(gl, {
    capacityInstances: 16,
    strideBytes: 64,
    orderTarget: gl.ARRAY_BUFFER,
  });
  second.setOrderIndex(new Uint32Array([9, 8, 7, 6]));
  gl.resetCalls();
  second.setOrderIndex(new Uint32Array([9, 99, 7, 6]), [[4, 8]]);
  assert.equal(gl.callsTo('bufferSubData').length, 1);
  assert.equal(gl.callsTo('bufferSubData')[0].args[0], gl.ARRAY_BUFFER);
  assert.equal(gl.callsTo('bufferSubData')[0].args[1], 4);
  assert.equal(second.orderBuffer.gpuBytes[4], 99);
});

test('buffer-uploader: writes beyond capacity grow buffer (growthEvents + 1) via bufferData and preserve existing data', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 64 });
  assert.equal(uploader.growthEvents, 0);

  const originalSlotData = [];
  for (let slot = 0; slot < 4; slot += 1) {
    const data = new Float32Array([slot + 0.1, slot + 0.2, slot + 0.3, slot + 0.4]);
    originalSlotData.push(data);
    uploader.writeInstance(slot, data, 0, 16);
  }
  uploader.flushUploads();

  // Write beyond capacity -> grow
  const extra = new Float32Array([88, 89, 90, 91]);
  uploader.writeInstance(7, extra, 16, 16); // slot 7, offset 16
  assert.equal(uploader.growthEvents, 1, 'growthEvents increments on capacity overflow');
  assert.ok(uploader.capacityInstances >= 8);
  assert.equal(uploader.fullInitBytes, 4 * 64, 'initial fullInitBytes reflects initial allocation');
  assert.equal(gl.callsTo('bufferData').length, 2, 'initial + one growth bufferData');

  const flush = uploader.flushUploads();
  assert.equal(flush.fullUploads, 0);
  assert.equal(flush.calls, 1, 'out-of-capacity write still flushes via bufferSubData');

  // GPU backing store retains old slots' data AND has the new out-of-capacity slot's data.
  const gpu = uploader.buffer.gpuBytes;
  for (let slot = 0; slot < 4; slot += 1) {
    assertBytesEqual(gpu.subarray(slot * 64, slot * 64 + 16), new Uint8Array(originalSlotData[slot].buffer), `slot ${slot} preserved after grow`);
  }
  assertBytesEqual(gpu.subarray(7 * 64 + 16, 7 * 64 + 32), new Uint8Array(extra.buffer), 'grown slot data present in GPU buffer');

  // Growth via order index also preserves old order entries.
  const firstOrder = new Uint32Array([11, 12, 13, 14]);
  uploader.setOrderIndex(firstOrder);
  const grownOrder = new Uint32Array(40).fill(77);
  grownOrder.set(firstOrder, 0);
  uploader.setOrderIndex(grownOrder);
  const gpuOrderU32 = new Uint32Array(uploader.orderBuffer.gpuBytes.buffer, uploader.orderBuffer.gpuBytes.byteOffset, Math.floor(uploader.orderBuffer.gpuBytes.byteLength / 4));
  assert.deepEqual(Array.from(gpuOrderU32.subarray(0, 40)), Array.from(grownOrder));
});

test('buffer-uploader: integrates with order-ib buildFieldSubmissions and diffOrderIndex', () => {
  const gl = createMockGL();
  const stride = 208;
  const ib = buildOrderIb({
    commands: [
      { kind: 'instanced', instanceIndices: [10, 11, 12], programFamily: 'vec-a' },
      { kind: 'instanced', instanceIndices: [20, 21], programFamily: 'vec-a' },
    ],
  });
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 8, strideBytes: stride });

  // Map slot 11's dirty field [16, 32) to packed byte range via buildFieldSubmissions.
  const submissions = buildFieldSubmissions(ib, [{ slotId: 11, ranges: [[16, 32]] }]);
  assert.equal(submissions.length, 1);
  const packIndexOfSlot11 = ib.slotToPack.get(11);
  assert.equal(submissions[0].byteOffset, packIndexOfSlot11 * stride + 16);

  uploader.markDirtyRanges(submissions);
  const packedFloats = new Float32Array([1.5, 2.5, 3.5, 4.5]);
  uploader.writeInstance(packIndexOfSlot11, packedFloats, 16, 16);
  const res = uploader.flushUploads();
  assert.equal(res.calls, 1);
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(submissions[0].byteOffset, submissions[0].byteOffset + 16), new Uint8Array(packedFloats.buffer));
});

test('buffer-uploader P2 fix: lastUploads reports end-start byteLength for non-zero-start ranges', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64, mergeGapBytes: 0 });
  uploader.writeBytes(0, Uint8Array.of(1, 2, 3, 4), 4); // [0, 4)
  uploader.writeBytes(896, Uint8Array.of(5, 6, 7, 8), 4); // [896, 900)
  const res = uploader.flushUploads();
  assert.equal(res.calls, 2);
  assert.deepEqual(uploader.lastUploads, [
    { byteOffset: 0, byteLength: 4 },
    { byteOffset: 896, byteLength: 4 },
  ]);
});

test('buffer-uploader R1 P2-2: getDirtyRanges growing scratch never corrupts previous lastUploads before next flush', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 1024,
    strideBytes: 64,
    mergeGapBytes: 0,
    alignBytes: 4,
  });

  uploader.writeBytes(16, Uint8Array.of(1, 2, 3, 4));
  uploader.writeBytes(1024, Uint8Array.of(5, 6, 7, 8));
  uploader.flushUploads();
  const expectedLast = [
    { byteOffset: 16, byteLength: 4 },
    { byteOffset: 1024, byteLength: 4 },
  ];
  assert.deepEqual(uploader.lastUploads, expectedLast);

  const many = Array.from({ length: 300 }, (_, i) => [i * 64, i * 64 + 4]);
  uploader.markDirtyRanges(many);
  const dirtyPreview = uploader.getDirtyRanges();
  assert.equal(dirtyPreview.length, 300);
  assert.deepEqual(dirtyPreview[0], { byteOffset: 0, byteLength: 4 });
  assert.deepEqual(dirtyPreview[299], { byteOffset: 299 * 64, byteLength: 4 });
  assert.deepEqual(uploader.lastUploads, expectedLast, 'lastUploads unchanged after growing getDirtyRanges()');
  assert.equal(uploader.pendingDirtyCount, 300, 'getDirtyRanges() does not consume dirty ranges');
  assert.equal(gl.callsTo('bufferSubData').length, 2, 'getDirtyRanges() does not upload');

  uploader.getDirtyRanges();
  assert.deepEqual(uploader.lastUploads, expectedLast, 'repeated getDirtyRanges() leaves lastUploads unchanged');

  uploader.markDirtyRanges([[50000, 50004]]);
  const largerPreview = uploader.getDirtyRanges();
  assert.equal(largerPreview.length, 301);
  assert.deepEqual(uploader.lastUploads, expectedLast, 'second growth of mergeScratch also preserves lastUploads');

  const res = uploader.flushUploads();
  assert.equal(res.calls, 301);
  assert.equal(uploader.pendingDirtyCount, 0);
  assert.deepEqual(uploader.lastUploads, largerPreview, 'lastUploads updates to new merged ranges after flushUploads()');
  assert.equal(gl.callsTo('bufferSubData').length, 301 + 2);
});

test('buffer-uploader P2 fix: markDirtyRanges with sourceBytes copies from source start [0..count) into [start, end)', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 64 });
  const src = Uint8Array.from({ length: 20 }, (_, i) => (i + 1) * 7);
  const count = uploader.markDirtyRanges([[10, 30]], src);
  assert.equal(count, 1);
  const res = uploader.flushUploads();
  assert.equal(res.calls, 1);
  const uploaded = gl.callsTo('bufferSubData')[0].args[2];
  assert.equal(gl.callsTo('bufferSubData')[0].args[1], 8); // aligned down to 4B boundary [8, 32)
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(10, 30), src.subarray(0, 20), 'staging [10,30) equals src[0..20)');

  assert.throws(() => {
    uploader.markDirtyRanges([[10, 30]], new Uint8Array(10));
  }, RangeError);
});
