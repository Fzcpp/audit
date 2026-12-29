import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createInstanceBufferUploader,
  mergeByteRanges,
  DEFAULT_MERGE_GAP_BYTES,
} from '../../src/gpu-uploader/buffer-uploader.mjs';
import { createGLStateCache } from '../../src/gpu-uploader/state-cache.mjs';
import { createMockGL } from './helpers.mjs';

function assertBytesEqual(actual, expected, label) {
  assert.equal(actual.byteLength, expected.byteLength, `${label} byteLength`);
  let diffs = 0;
  for (let i = 0; i < actual.byteLength; i += 1) if (actual[i] !== expected[i]) diffs += 1;
  assert.equal(diffs, 0, `${label}: expected 0 differing bytes, got ${diffs}`);
}

function readGpuBytes(gl, target, byteLength) {
  const out = new Uint8Array(byteLength);
  gl.getBufferSubData(target, 0, out);
  return out;
}

function fillPattern(length, seed = 11) {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) out[i] = ((i * 37 + seed) % 251) + 1;
  return out;
}

test('growth retention: unflushed dirty tail + prior valid bytes preserved byte-for-byte after grow bufferData', () => {
  const gl = createMockGL();
  const stride = 64;
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: stride });
  const initialHandle = uploader.buffer;
  const initialPattern = fillPattern(16 * stride, 23);

  for (let s = 0; s < 16; s += 1) {
    uploader.writeBytes(s * stride, initialPattern.subarray(s * stride, (s + 1) * stride));
  }
  uploader.flushUploads();
  assert.equal(gl.callsTo('bufferData').length, 1, 'initial upload only bufferData so far');

  const expected = initialPattern.slice();
  // Unflushed dirty modifications before growth:
  const tailUpdate = new Float32Array([501.5, 502.5, 503.5, 504.5]);
  uploader.writeInstance(15, tailUpdate, 16, 16);
  expected.set(new Uint8Array(tailUpdate.buffer), 15 * stride + 16);
  uploader.writeBytes(3 * stride + 8, Uint8Array.of(201, 202, 203, 204), 4);
  expected.set([201, 202, 203, 204], 3 * stride + 8);

  // Direct staging write + markDirtyRanges (external staging writer pattern), also unflushed:
  uploader.staging.fill(0xab, 10 * stride + 4, 10 * stride + 20);
  uploader.markDirtyRanges([[10 * stride + 4, 10 * stride + 20]]);
  expected.fill(0xab, 10 * stride + 4, 10 * stride + 20);

  const pendingBefore = uploader.pendingDirtyCount;
  assert.ok(pendingBefore >= 3);

  const nextCap = uploader.grow(50);
  assert.ok(nextCap >= 50);
  assert.equal(uploader.growthEvents, 1);
  assert.equal(uploader.buffer, initialHandle, 'growth reuses same WebGLBuffer handle');
  assert.equal(gl.callsTo('createBuffer').length, 1, 'no new WebGLBuffer allocated on growth');
  assert.equal(gl.callsTo('bufferData').length, 2, 'exactly one growth bufferData call');
  const growthDataArgs = gl.callsTo('bufferData')[1].args;
  assert.equal(growthDataArgs[0], gl.ARRAY_BUFFER);
  assert.equal(growthDataArgs[2], gl.DYNAMIC_DRAW);
  assert.equal(growthDataArgs[1].byteLength, nextCap * stride);

  // Full readback via getBufferSubData over entire allocated VBO byte length:
  const gpuAfterGrow = readGpuBytes(gl, gl.ARRAY_BUFFER, uploader.byteLength);
  const expectedFull = new Uint8Array(uploader.byteLength);
  expectedFull.set(expected, 0);
  assertBytesEqual(gpuAfterGrow, expectedFull, 'GPU VBO full bytes after explicit grow');

  // Flush still uploads the last pending writes via bufferSubData (or already present -> 0 mismatch):
  const flush = uploader.flushUploads();
  assert.equal(flush.fullUploads, 0);

  // Automatic growth triggered by writeInstance beyond capacity:
  const extra = new Float32Array([777.25, 778.5, 779.75, 780]);
  uploader.writeInstance(nextCap + 12, extra, 4, 16);
  const dst = (nextCap + 12) * stride + 4;
  const expectedFull2 = new Uint8Array(uploader.byteLength);
  expectedFull2.set(expectedFull.subarray(0, Math.min(expectedFull.byteLength, expectedFull2.byteLength)), 0);
  expectedFull2.set(new Uint8Array(extra.buffer), dst);
  uploader.flushUploads();
  assert.equal(uploader.buffer, initialHandle, 'handle still reused after second growth');
  assertBytesEqual(readGpuBytes(gl, gl.ARRAY_BUFFER, uploader.byteLength), expectedFull2, 'GPU bytes after auto-grow');

  // Automatic growth triggered by markDirtyRanges with external sourceBytes beyond capacity:
  const markSrc = fillPattern(64, 91);
  const markStart = uploader.byteLength + 8;
  uploader.markDirtyRanges([[markStart, markStart + 24]], markSrc);
  uploader.flushUploads();
  const expectedFull3 = new Uint8Array(uploader.byteLength);
  expectedFull3.set(expectedFull2.subarray(0, Math.min(expectedFull2.byteLength, expectedFull3.byteLength)), 0);
  expectedFull3.set(markSrc.subarray(0, 24), markStart);
  assertBytesEqual(readGpuBytes(gl, gl.ARRAY_BUFFER, uploader.byteLength), expectedFull3, 'GPU bytes after markDirtyRanges grow');
});

test('steady-state after growth only issues merged bufferSubData, never bufferData', () => {
  const gl = createMockGL();
  const stride = 64;
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 8, strideBytes: stride, mergeGapBytes: 64 });
  uploader.grow(64);
  assert.equal(uploader.bufferDataCalls, 2);
  const model = new Uint8Array(uploader.byteLength);

  for (let frame = 0; frame < 30; frame += 1) {
    gl.resetCalls();
    for (let k = 0; k < 6; k += 1) {
      const slot = (frame * 7 + k * 9) % 60;
      const payload = Uint8Array.from({ length: 8 }, (_, i) => (frame * 13 + k * 31 + i * 7 + 1) & 0xff);
      uploader.writeBytes(slot * stride + 16, payload, 8);
      model.set(payload, slot * stride + 16);
    }
    const res = uploader.flushUploads();
    assert.equal(res.fullUploads, 0);
    assert.equal(gl.callsTo('bufferData').length, 0, `frame ${frame} must not call bufferData`);
    assert.equal(gl.callsTo('bufferSubData').length, res.calls);
    const subBytes = gl.callsTo('bufferSubData').reduce((acc, c) => acc + c.args[2].byteLength, 0);
    assert.equal(subBytes, res.bytesUploaded);
    assertBytesEqual(readGpuBytes(gl, gl.ARRAY_BUFFER, uploader.byteLength), model, `frame ${frame} GPU readback`);
  }
});

test('subview byteOffset: Float32Array subarray of subarray, odd Uint8Array subarray, DataView all read from view start', () => {
  const gl = createMockGL();
  const stride = 64;
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: stride, alignBytes: 1, mergeGapBytes: 0 });
  const model = new Uint8Array(uploader.byteLength);

  const base = new Float32Array(40);
  base.fill(-99);
  base.set([1.5, 2.5, 3.5, 4.5, 5.5, 6.5], 12);
  const outer = base.subarray(7, 30);
  const innerF32 = outer.subarray(5, 11); // absolute float index 12 -> byteOffset 48, contains [1.5..6.5]
  assert.equal(innerF32.byteOffset, 48);
  const f32Len = 20;
  uploader.writeInstance(3, innerF32, 8, f32Len);
  model.set(new Uint8Array(innerF32.buffer, innerF32.byteOffset, f32Len), 3 * stride + 8);
  uploader.flushUploads();
  assertBytesEqual(readGpuBytes(gl, gl.ARRAY_BUFFER, uploader.byteLength), model, 'Float32Array nested subarray');

  const u8Base = fillPattern(50, 7);
  const u8Sub = u8Base.subarray(3, 30).subarray(4, 16); // byteOffset 7 (non-4-aligned!), length 12
  assert.equal(u8Sub.byteOffset, 7);
  assert.equal(u8Sub.byteLength, 12);
  uploader.writeBytes(257, u8Sub, 12); // dstByteOffset 257 (non-4-aligned) with alignBytes: 1
  model.set(u8Sub.subarray(0, 12), 257);
  const res = uploader.flushUploads();
  assert.equal(res.calls, 1);
  const subArgs = gl.callsTo('bufferSubData').at(-1).args;
  assert.equal(subArgs.length, 3);
  assert.equal(subArgs[1], 257, 'dstByteOffset exact non-aligned offset');
  assert.equal(subArgs[2].byteLength, 12, 'uploaded view byteLength exact');
  assertBytesEqual(readGpuBytes(gl, gl.ARRAY_BUFFER, uploader.byteLength), model, 'odd-offset Uint8Array subarray');

  const ab = new ArrayBuffer(40);
  const abBytes = new Uint8Array(ab);
  abBytes.set(fillPattern(40, 33));
  const dv = new DataView(ab, 14, 10);
  uploader.writeBytes(400, dv);
  model.set(abBytes.subarray(14, 24), 400);
  uploader.flushUploads();
  assertBytesEqual(readGpuBytes(gl, gl.ARRAY_BUFFER, uploader.byteLength), model, 'DataView with byteOffset');
});

test('adjacent A/B zero pollution: updating A never alters a single byte of neighbor B (aligned or odd ranges)', () => {
  const gl = createMockGL();
  const stride = 64;
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 32, strideBytes: stride, mergeGapBytes: 0, alignBytes: 4 });
  const sentinel = fillPattern(32 * stride, 55);
  uploader.writeBytes(0, sentinel);
  uploader.flushUploads();

  // Case 1: exact aligned A [644, 660), neighbors [628,644) and B [660,676).
  const aStart = 10 * stride + 4;
  const aEnd = aStart + 16;
  const payloadA = Uint8Array.of(11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26);
  gl.resetCalls();
  uploader.writeBytes(aStart, payloadA, 16);
  uploader.flushUploads();
  const after1 = readGpuBytes(gl, gl.ARRAY_BUFFER, uploader.byteLength);
  assertBytesEqual(after1.subarray(aStart, aEnd), payloadA, 'A updated');
  assertBytesEqual(after1.subarray(0, aStart), sentinel.subarray(0, aStart), 'everything before A untouched');
  assertBytesEqual(after1.subarray(aEnd), sentinel.subarray(aEnd), 'neighbor B and everything after A untouched (0 bytes dirty)');
  const calls1 = gl.callsTo('bufferSubData');
  assert.equal(calls1.length, 1);
  assert.equal(calls1[0].args[1], aStart);
  assert.equal(calls1[0].args[2].byteLength, 16);

  // Case 2: odd dirty range [aEnd-3, aEnd+5) expands to aligned [aEnd-4, aEnd+8) via merge, but mirror keeps B bytes exact.
  sentinel.set(payloadA, aStart);
  const oddPayload = Uint8Array.of(91, 92, 93, 94, 95, 96, 97, 98);
  const oddStart = aEnd - 3;
  const oddEnd = oddStart + 8; // [657, 665) -> aligns to [656, 668) crossing into B [660, 676)
  uploader.writeBytes(oddStart, oddPayload, 8);
  uploader.flushUploads();
  sentinel.set(oddPayload, oddStart);
  const after2 = readGpuBytes(gl, gl.ARRAY_BUFFER, uploader.byteLength);
  assertBytesEqual(after2, sentinel, 'full GPU buffer matches mirror model after aligned expansion across A/B boundary');
  assertBytesEqual(after2.subarray(aEnd + 8), sentinel.subarray(aEnd + 8), 'bytes beyond aligned range end untouched');

  // Case 3: alignBytes: 1 exact odd range never touches adjacent bytes outside [start, end).
  const gl2 = createMockGL();
  const u2 = createInstanceBufferUploader(gl2, { capacityInstances: 16, strideBytes: stride, mergeGapBytes: 0, alignBytes: 1 });
  u2.writeBytes(0, sentinel.subarray(0, u2.byteLength));
  u2.flushUploads();
  const model2 = sentinel.slice(0, u2.byteLength);
  const patch = Uint8Array.of(201, 202, 203, 204, 205);
  u2.writeBytes(661, patch, 5); // inside B itself [660, 676), A stays untouched
  u2.flushUploads();
  model2.set(patch, 661);
  const after3 = readGpuBytes(gl2, gl2.ARRAY_BUFFER, u2.byteLength);
  assertBytesEqual(after3, model2, 'alignBytes:1 exact non-aligned update');
  assertBytesEqual(after3.subarray(aStart, aEnd), sentinel.subarray(aStart, aEnd), 'neighbor A completely untouched');
  assertBytesEqual(after3.subarray(aEnd, 661), sentinel.subarray(aEnd, 661), 'B byte before patch untouched');
  assertBytesEqual(after3.subarray(666), sentinel.subarray(666, u2.byteLength), 'everything after patch untouched');
});

test('mergeByteRanges: unordered, overlapping, touching, duplicate and zero-length inputs sorted and deduplicated without mutating input', () => {
  const input = [[50, 80], [10, 20], [20, 30], [5, 15], [30, 30], [100, 110], [90, 100], [50, 80], [0, 0]];
  const snapshot = input.map((r) => r.slice());
  const merged = mergeByteRanges(input, { gapBytes: 0 });
  assert.deepEqual(merged, [[5, 30], [50, 80], [90, 110]]);
  assert.deepEqual(input, snapshot, 'input array and tuples not mutated');

  assert.deepEqual(mergeByteRanges([[10, 10], [20, 20], [5, 5]]), []);
  assert.deepEqual(mergeByteRanges([]), []);
  assert.deepEqual(mergeByteRanges(null), []);

  assert.deepEqual(
    mergeByteRanges([{ start: 20, end: 30 }, { byteOffset: 4, byteLength: 12 }, { start: 14, end: 22 }], { gapBytes: 0 }),
    [[4, 30]],
  );

  // Large out-of-order input (> 32 pairs exercises heapsort path too)
  const big = [];
  for (let i = 99; i >= 0; i -= 1) big.push([i * 10, i * 10 + 6]);
  assert.deepEqual(
    mergeByteRanges(big, { gapBytes: 0 }),
    Array.from({ length: 100 }, (_, i) => [i * 10, i * 10 + 6]),
  );
  assert.deepEqual(mergeByteRanges(big, { gapBytes: 4 }), [[0, 996]], 'heapsort + merge at gap == 4 boundary');
});

test('mergeByteRanges gap boundary at DEFAULT_MERGE_GAP_BYTES=64 and align/maxByteLength clamping', () => {
  assert.equal(DEFAULT_MERGE_GAP_BYTES, 64);
  // gap = 80 - 16 = 64 -> merges at <= 64 (mergeByteRanges gap contract)
  assert.deepEqual(mergeByteRanges([[80, 96], [0, 16]], { gapBytes: DEFAULT_MERGE_GAP_BYTES }), [[0, 96]]);
  // gap = 81 - 16 = 65 -> stays separate
  assert.deepEqual(mergeByteRanges([[0, 16], [81, 96]], { gapBytes: DEFAULT_MERGE_GAP_BYTES }), [[0, 16], [81, 96]]);
  // numeric 2nd arg also supported
  assert.deepEqual(mergeByteRanges([[80, 96], [0, 16]], 64), [[0, 96]]);

  assert.deepEqual(
    mergeByteRanges([[2, 6], [30, 50]], { gapBytes: 0, alignBytes: 4, maxByteLength: 32 }),
    [[0, 8], [28, 32]],
  );
  assert.deepEqual(
    mergeByteRanges([[2, 6], [30, 50]], { gapBytes: 0, alignBytes: 4, maxByteLength: 31 }),
    [[0, 8], [28, 31]],
  );

  // Uploader default mergeGapBytes is DEFAULT_MERGE_GAP_BYTES (64):
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 64 });
  uploader.writeBytes(0, Uint8Array.of(1, 2, 3, 4));
  uploader.writeBytes(68, Uint8Array.of(5, 6, 7, 8)); // [68,72), gap from 4 to 68 = 64
  const r1 = uploader.flushUploads();
  assert.equal(r1.calls, 1, 'gap exactly 64B merges into one bufferSubData by default');
  assert.equal(r1.bytesUploaded, 72);
  assert.deepEqual(uploader.lastUploads, [{ byteOffset: 0, byteLength: 72 }]);

  uploader.writeBytes(0, Uint8Array.of(1, 2, 3, 4));
  uploader.writeBytes(69, Uint8Array.of(5, 6, 7, 8)); // [69,73) aligns to [68,72) with alignBytes 4 -> touching [0,4) gap 64 -> merge!
  const r2 = uploader.flushUploads();
  assert.equal(r2.calls, 1, 'aligned [68,72) gap from 4 is 64 -> still merges');

  const gl3 = createMockGL();
  const u3 = createInstanceBufferUploader(gl3, { capacityInstances: 4, strideBytes: 64, alignBytes: 1 });
  u3.writeBytes(0, Uint8Array.of(1, 2, 3, 4));
  u3.writeBytes(69, Uint8Array.of(5, 6, 7, 8)); // gap = 69 - 4 = 65 > 64
  const r3 = u3.flushUploads();
  assert.equal(r3.calls, 2, 'gap 65B with alignBytes:1 stays as 2 separate bufferSubData calls');
});

test('markDirtyRanges supports unordered/overlapping/zero-length ranges and exact bufferSubData parameters', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64, mergeGapBytes: 0, alignBytes: 4 });
  uploader.writeBytes(0, new Uint8Array(1024).fill(0x11));
  uploader.flushUploads();
  gl.resetCalls();

  const count = uploader.markDirtyRanges([
    [100, 110],
    [20, 40],
    [40, 60],
    [105, 130],
    [200, 200], // zero-length ignored
    { byteOffset: 300, byteLength: 12 },
    { indexStart: 80, indexEnd: 84 }, // [320, 336)
    [20, 40], // duplicate
  ]);
  assert.equal(count, 8);
  // 7 non-empty submissions queue 6 pending pairs: [40,60) touches the
  // [20,40) tail (gap 0 <= mergeGapBytes 0) and extends it in place.
  assert.equal(uploader.pendingDirtyCount, 6, 'zero-length range not queued; touching tail pair coalesced');
  const ranges = uploader.getDirtyRanges();
  assert.deepEqual(ranges, [
    { byteOffset: 20, byteLength: 40 }, // [20,40) + [40,60) -> [20,60)
    { byteOffset: 100, byteLength: 32 }, // [100,110) and [105,130) align/merge to [100,132)
    { byteOffset: 300, byteLength: 12 }, // [300,312)
    { byteOffset: 320, byteLength: 16 }, // [320,336), gap 8B from 312 stays separate with mergeGapBytes 0
  ]);
  const res = uploader.flushUploads();
  assert.equal(res.calls, 4);
  assert.equal(uploader.pendingDirtyCount, 0);
  const sub = gl.callsTo('bufferSubData');
  assert.equal(sub.length, 4);
  assert.deepEqual(sub.map((c) => [c.args[0], c.args[1], c.args[2].byteLength]), [
    [gl.ARRAY_BUFFER, 20, 40],
    [gl.ARRAY_BUFFER, 100, 32],
    [gl.ARRAY_BUFFER, 300, 12],
    [gl.ARRAY_BUFFER, 320, 16],
  ]);
});

test('same mock gl state cache dedupe counts, exact bindBuffer/bufferData/bufferSubData args, and external rebind recovery', () => {
  const gl = createMockGL();
  const cache = createGLStateCache(gl);
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 8,
    strideBytes: 64,
    stateCache: cache,
    usage: gl.STATIC_DRAW,
  });
  const initDataArgs = gl.callsTo('bufferData')[0].args;
  assert.equal(initDataArgs[0], gl.ARRAY_BUFFER);
  assert.equal(initDataArgs[1].byteLength, 8 * 64);
  assert.equal(initDataArgs[2], gl.STATIC_DRAW, 'custom usage honored on bufferData');
  assert.equal(gl.callsTo('bindBuffer').length, 1);
  assert.deepEqual(gl.callsTo('bindBuffer')[0].args, [gl.ARRAY_BUFFER, uploader.buffer]);

  uploader.writeBytes(32, Uint8Array.of(1, 2, 3, 4));
  uploader.flushUploads();
  const skippedAfterFirst = cache.skippedRedundantCalls;
  uploader.writeBytes(96, Uint8Array.of(5, 6, 7, 8));
  uploader.flushUploads();
  assert.equal(cache.skippedRedundantCalls, skippedAfterFirst + 1, 'bindBuffer deduped by shared cache on consecutive flush');
  assert.equal(gl.callsTo('bindBuffer').length, 1);

  // External code rebinds ARRAY_BUFFER through the same stateCache -> uploader must rebind its own buffer before bufferSubData.
  const otherBuf = gl.createBuffer();
  cache.bindBuffer(gl.ARRAY_BUFFER, otherBuf);
  uploader.writeBytes(128, Uint8Array.of(9, 10, 11, 12));
  gl.resetCalls();
  uploader.flushUploads();
  assert.deepEqual(gl.callsTo('bindBuffer').map((c) => c.args), [[gl.ARRAY_BUFFER, uploader.buffer]]);
  assert.equal(otherBuf.gpuBytes.byteLength, 0, 'otherBuf received zero dirty bytes');
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(128, 132), Uint8Array.of(9, 10, 11, 12), 'uploader VBO received the write');
});

test('multiple gl contexts are fully isolated (buffers, state caches, staging, counters, call streams)', () => {
  const glA = createMockGL();
  const glB = createMockGL();
  const sharedOpts = { capacityInstances: 8, strideBytes: 32 };
  const uA = createInstanceBufferUploader(glA, sharedOpts);
  const uB = createInstanceBufferUploader(glB, sharedOpts);

  assert.notEqual(uA.stateCache, uB.stateCache);
  assert.notEqual(uA.buffer, uB.buffer);
  assert.notEqual(uA.staging, uB.staging);

  glB.resetCalls();
  uA.writeBytes(4, Uint8Array.of(11, 22, 33, 44));
  uA.flushUploads();
  uA.grow(64);
  uA.writeInstance(70, new Float32Array([1, 2]), 0, 8);
  uA.flushUploads();
  uA.setOrderIndex(new Uint32Array([5, 6, 7, 8]));

  assert.equal(glB.calls.length, 0, 'operations on uA issue zero calls to glB');
  assert.equal(uB.pendingDirtyCount, 0);
  assert.equal(uB.capacityInstances, 8);
  assert.equal(uB.bufferDataCalls, 1);
  assert.equal(uB.buffer.gpuBytes.every((b) => b === 0), true);

  uB.writeBytes(4, Uint8Array.of(99, 88, 77, 66));
  uB.flushUploads();
  assertBytesEqual(uB.buffer.gpuBytes.subarray(4, 8), Uint8Array.of(99, 88, 77, 66), 'uB independent write');
  assertBytesEqual(uA.buffer.gpuBytes.subarray(4, 8), Uint8Array.of(11, 22, 33, 44), 'uA bytes unaffected by uB');
});

test('setOrderIndex explicit dirtyRanges never poisons CPU mirror and always uploads appended/grown tail bytes', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64 });

  uploader.setOrderIndex(new Uint32Array([1, 2, 3, 4]));
  // Step 2: caller supplies new array where index 0 ALSO differs from GPU but only index 1 marked dirty.
  // GPU receives only [4,8) -> GPU should hold [1, 99, 3, 4]. Mirror must reflect GPU, NOT un-uploaded index 0.
  const r2 = uploader.setOrderIndex(new Uint32Array([9, 99, 3, 4]), [[4, 8]]);
  assert.equal(r2.bytesUploaded, 4);
  let orderU32 = new Uint32Array(uploader.orderBuffer.gpuBytes.buffer.slice(0));
  assert.deepEqual(Array.from(orderU32.subarray(0, 4)), [1, 99, 3, 4], 'GPU received only dirty [4,8)');

  // Step 3: caller now passes full logical order [9, 99, 3, 4] with auto-diff; index 0 must be uploaded!
  uploader.setOrderIndex(new Uint32Array([9, 99, 3, 4]));
  orderU32 = new Uint32Array(uploader.orderBuffer.gpuBytes.buffer.slice(0));
  assert.deepEqual(Array.from(orderU32.subarray(0, 4)), [9, 99, 3, 4], 'auto-diff self-heals index 0 (no stale mirror skip)');

  // Step 4: explicit dirtyRanges during capacity growth (len 4 -> len 120, initial capacity 16) omitting appended tail:
  const grown = new Uint32Array(120);
  grown.set([9, 99, 3, 4], 0);
  for (let i = 4; i < 120; i += 1) grown[i] = 1000 + i * 7;
  const handleBefore = uploader.orderBuffer;
  uploader.setOrderIndex(grown, [[0, 4]]);
  assert.equal(uploader.orderBuffer, handleBefore, 'order WebGLBuffer handle reused across growth');
  let gpuOrderFull = new Uint32Array(uploader.orderBuffer.gpuBytes.buffer, uploader.orderBuffer.gpuBytes.byteOffset, uploader.orderBuffer.gpuBytes.byteLength >>> 2);
  assert.deepEqual(Array.from(gpuOrderFull.subarray(0, 120)), Array.from(grown), 'grown capacity + appended tail uploaded in full, unmodified prefix retained');

  // Step 5: length growth WITHIN existing capacity (120 -> 200, capacity 128? check orderCapacityIndices):
  const capBefore = uploader.orderCapacityIndices;
  const nextLen = Math.min(capBefore - 1, 124); // ensure within capacity (cap is >= 120; if cap is 128 nextLen=124)
  assert.ok(nextLen > 120 && nextLen <= capBefore, 'length grows within capacity without bufferData');
  const grownWithin = new Uint32Array(nextLen);
  grownWithin.set(grown.subarray(0, 120), 0);
  for (let i = 120; i < nextLen; i += 1) grownWithin[i] = 5000 + i;
  const orderDataCallsBefore = uploader.orderBufferDataCalls;
  uploader.setOrderIndex(grownWithin, [[0, 4]]);
  assert.equal(uploader.orderBufferDataCalls, orderDataCallsBefore, 'no bufferData needed when capacity sufficient');
  gpuOrderFull = new Uint32Array(uploader.orderBuffer.gpuBytes.buffer, uploader.orderBuffer.gpuBytes.byteOffset, uploader.orderBuffer.gpuBytes.byteLength >>> 2);
  assert.deepEqual(Array.from(gpuOrderFull.subarray(0, nextLen)), Array.from(grownWithin), 'appended tail uploaded even with explicit dirtyRanges omitting it');
});

test('invalidateAll and restoreContext recover from external binding changes and simulated context loss', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 8, strideBytes: 64 });
  const expectedInst = new Uint8Array(uploader.byteLength);

  for (let s = 0; s < 8; s += 1) {
    const chunk = fillPattern(32, 100 + s);
    uploader.writeInstance(s, chunk, 4, 32);
    expectedInst.set(chunk, s * 64 + 4);
  }
  uploader.flushUploads();
  uploader.setOrderIndex(new Uint32Array([4, 5, 6, 7, 8, 9]));

  // External raw bindBuffer behind cache's back + invalidateAll contract:
  const rogue = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, rogue);
  uploader.stateCache.invalidateAll();
  uploader.writeBytes(12, Uint8Array.of(77, 78, 79, 80));
  expectedInst.set([77, 78, 79, 80], 12);
  uploader.flushUploads();
  assert.equal(rogue.gpuBytes.byteLength, 0, 'after invalidateAll uploader rebinds own VBO, not rogue buffer');
  assertBytesEqual(readGpuBytes(gl, gl.ARRAY_BUFFER, uploader.byteLength), expectedInst, 'bytes correct after invalidateAll recovery');

  // Simulate WebGL context loss & restore: GPU stores are wiped, old WebGLBuffer handles invalid.
  const oldInstBuffer = uploader.buffer;
  const oldOrderBuffer = uploader.orderBuffer;
  oldInstBuffer.gpuBytes = new Uint8Array(oldInstBuffer.gpuBytes.byteLength);
  oldOrderBuffer.gpuBytes = new Uint8Array(oldOrderBuffer.gpuBytes.byteLength);

  uploader.restoreContext();
  assert.notEqual(uploader.buffer, oldInstBuffer, 'restoreContext allocates fresh WebGLBuffer handle');
  assert.notEqual(uploader.orderBuffer, oldOrderBuffer, 'restoreContext allocates fresh order WebGLBuffer handle');
  assert.equal(uploader.gl, gl);
  assertBytesEqual(readGpuBytes(gl, gl.ARRAY_BUFFER, uploader.byteLength), expectedInst, 'instance mirror fully re-uploaded on restoreContext');
  const expectedOrderBytes = new Uint8Array(new Uint32Array([4, 5, 6, 7, 8, 9]).buffer);
  assertBytesEqual(
    readGpuBytes(gl, gl.ELEMENT_ARRAY_BUFFER, expectedOrderBytes.byteLength),
    expectedOrderBytes,
    'order mirror fully re-uploaded on restoreContext',
  );

  // Also verify restoreContext(newGl) migrates logical mirror to a brand-new context object:
  const gl2 = createMockGL();
  uploader.restoreContext(gl2);
  assert.equal(uploader.gl, gl2);
  assertBytesEqual(readGpuBytes(gl2, gl2.ARRAY_BUFFER, uploader.byteLength), expectedInst, 'new context receives full instance mirror');
  uploader.writeBytes(20, Uint8Array.of(1, 3, 5, 7));
  expectedInst.set([1, 3, 5, 7], 20);
  uploader.flushUploads();
  assertBytesEqual(readGpuBytes(gl2, gl2.ARRAY_BUFFER, uploader.byteLength), expectedInst, 'post-restore dirty uploads land on new context');
});
