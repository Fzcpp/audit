// Typed-array subview byteOffset/byteLength invariants for the instance/order
// buffer uploader (M1316). Pure Node, mock gl only — no Chrome.
//
// Core contract under test: a source view such as
// `new Float32Array(big, 16, 8)` (byteOffset 16, byteLength 32 over a 256-byte
// backing store) must upload ONLY its own 32 bytes — never the whole backing
// ArrayBuffer — and every offset handed to `bufferSubData` is a BYTE offset
// into the GPU buffer, never an element index. Growing capacity preserves
// previously written bytes, and instance/order target bindings stay correct
// when uploads interleave (including when both share one target enum).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createInstanceBufferUploader } from '../../src/gpu-uploader/buffer-uploader.mjs';
import { createMockGL } from './helpers.mjs';

function assertBytesEqual(actual, expected, label) {
  assert.equal(actual.byteLength, expected.byteLength, `${label}: byteLength`);
  assert.deepEqual(Array.from(actual), Array.from(expected), label);
}

function subDataCalls(gl) {
  return gl.callsTo('bufferSubData').map((c) => ({
    target: c.args[0],
    byteOffset: c.args[1],
    payload: new Uint8Array(c.args[2].buffer, c.args[2].byteOffset, c.args[2].byteLength),
  }));
}

function makeBigFloat32() {
  const big = new Float32Array(64);
  for (let i = 0; i < 64; i += 1) big[i] = i + 0.25;
  return big;
}

// `new Float32Array(big, 16, 8)`: elements 4..11, byteOffset 16, byteLength 32.
function makeFloat32SubView(big) {
  return new Float32Array(big.buffer, 16, 8);
}

function expectedSubViewBytes(big) {
  return new Uint8Array(big.buffer, 16, 32);
}

test('buffer-uploader subview: writeInstance(Float32Array(big,16,8)) uploads only 32 bytes at byte offset', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64 });
  const big = makeBigFloat32();
  const sub = makeFloat32SubView(big);
  assert.equal(sub.byteOffset, 16);
  assert.equal(sub.byteLength, 32);
  assert.equal(big.buffer.byteLength, 256);

  gl.resetCalls();
  const ret = uploader.writeInstance(1, sub);
  // No explicit byteLength: the length is the VIEW's byteLength (32), not the
  // backing store's (256) and not the element count (8).
  assert.deepEqual(ret, { byteOffset: 64, byteLength: 32 });

  const res = uploader.flushUploads();
  assert.deepEqual(res, { calls: 1, bytesUploaded: 32, fullUploads: 0 });
  const calls = subDataCalls(gl);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].target, gl.ARRAY_BUFFER);
  // Byte offset into the GPU buffer (instance 1 * stride 64), never an element index.
  assert.equal(calls[0].byteOffset, 64);
  assertBytesEqual(calls[0].payload, expectedSubViewBytes(big), 'payload is exactly the view bytes');

  const gpu = uploader.buffer.gpuBytes;
  assertBytesEqual(gpu.subarray(64, 96), expectedSubViewBytes(big), 'GPU region holds the subview bytes');
  assert.ok(gpu.subarray(0, 64).every((v) => v === 0), 'GPU before region untouched');
  assert.ok(gpu.subarray(96, 128).every((v) => v === 0), 'GPU after region untouched');
  assert.equal(gl.callsTo('bufferData').length, 0, 'steady-state flush never reallocates');
});

test('buffer-uploader subview: writeBytes(TypeArray subview) uploads only the view slice', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64 });
  const big = makeBigFloat32();
  const sub = makeFloat32SubView(big);

  gl.resetCalls();
  const ret = uploader.writeBytes(128, sub);
  assert.deepEqual(ret, { byteOffset: 128, byteLength: 32 });

  const res = uploader.flushUploads();
  assert.deepEqual(res, { calls: 1, bytesUploaded: 32, fullUploads: 0 });
  const calls = subDataCalls(gl);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].byteOffset, 128);
  assertBytesEqual(calls[0].payload, expectedSubViewBytes(big), 'writeBytes payload');
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(128, 160), expectedSubViewBytes(big), 'GPU region');
});

test('buffer-uploader subview: Uint8Array subarray()/constructor subranges copy only their slice', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64 });
  const u8 = new Uint8Array(100);
  for (let i = 0; i < 100; i += 1) u8[i] = i;

  gl.resetCalls();
  const ret = uploader.writeBytes(0, u8.subarray(10, 18));
  assert.deepEqual(ret, { byteOffset: 0, byteLength: 8 });
  // Second region at byte 256: gap >= 64B merge gap, so two separate calls.
  uploader.writeBytes(256, new Uint8Array(u8.buffer, 50, 4));
  const res = uploader.flushUploads();
  assert.deepEqual(res, { calls: 2, bytesUploaded: 12, fullUploads: 0 }, 'two separate ranges, view lengths only');

  const calls = subDataCalls(gl);
  assert.equal(calls[0].byteOffset, 0);
  assertBytesEqual(calls[0].payload, new Uint8Array([10, 11, 12, 13, 14, 15, 16, 17]), 'subarray(10,18) payload');
  assert.equal(calls[1].byteOffset, 256);
  assertBytesEqual(calls[1].payload, new Uint8Array([50, 51, 52, 53]), 'Uint8Array(buffer,50,4) payload');
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(0, 8), new Uint8Array([10, 11, 12, 13, 14, 15, 16, 17]), 'GPU first region');
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(256, 260), new Uint8Array([50, 51, 52, 53]), 'GPU second region');
});

test('buffer-uploader subview: explicit byteLength smaller than the view copies only that prefix', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64 });
  const big = makeBigFloat32();
  const sub = makeFloat32SubView(big);

  const ret = uploader.writeInstance(0, sub, 0, 16);
  assert.deepEqual(ret, { byteOffset: 0, byteLength: 16 });
  // Second write starts right where the first ended (byte 16): the two dirty
  // ranges are adjacent and merge into one 24-byte upload. (writeBytes offset
  // 64 would leave a 48-byte gap — still under the 64B merge gap — so 16 is
  // used here to exercise the purely adjacent case.)
  uploader.writeBytes(16, sub, 8);
  gl.resetCalls();
  const res = uploader.flushUploads();
  assert.deepEqual(res, { calls: 1, bytesUploaded: 24, fullUploads: 0 }, 'adjacent ranges merge');

  const calls = subDataCalls(gl);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].byteOffset, 0);
  const want = new Uint8Array(24);
  want.set(expectedSubViewBytes(big).subarray(0, 16), 0);
  want.set(expectedSubViewBytes(big).subarray(0, 8), 16);
  assertBytesEqual(calls[0].payload, want, 'merged payload holds view prefixes only');
});

test('buffer-uploader subview: byteLength beyond the view byteLength is rejected (no whole-buffer leak)', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64 });
  const big = makeBigFloat32();
  const sub = makeFloat32SubView(big); // 32 view bytes over a 256-byte backing store

  // 64 bytes fits the backing store and the stride but exceeds the VIEW:
  // accepting it would silently upload bytes outside the caller's view.
  assert.throws(() => uploader.writeInstance(0, sub, 0, 64), RangeError);
  assert.throws(() => uploader.writeBytes(0, sub, 64), RangeError);
  // Exactly the view length is fine.
  assert.deepEqual(uploader.writeInstance(0, sub, 32, 32), { byteOffset: 32, byteLength: 32 });
});

test('buffer-uploader subview: markDirtyRanges copies only the subview source bytes', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64 });
  const big = makeBigFloat32();
  const sub = makeFloat32SubView(big);

  gl.resetCalls();
  uploader.markDirtyRanges([{ byteOffset: 64, byteLength: 32 }], sub);
  const res = uploader.flushUploads();
  assert.deepEqual(res, { calls: 1, bytesUploaded: 32, fullUploads: 0 });
  const calls = subDataCalls(gl);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].byteOffset, 64);
  assertBytesEqual(calls[0].payload, expectedSubViewBytes(big), 'markDirtyRanges payload is the view slice');
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(64, 96), expectedSubViewBytes(big), 'GPU region');

  // A dirty range longer than the (sub)view source is rejected before copying.
  assert.throws(
    () => uploader.markDirtyRanges([{ byteOffset: 0, byteLength: 64 }], sub),
    RangeError,
  );
});

test('buffer-uploader subview: Float32Array.subarray() and Float64Array subviews keep byte geometry', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64 });
  const big = makeBigFloat32();

  // subarray(2, 10): byteOffset 8, 32 bytes, elements 2..9.
  const f32sub = big.subarray(2, 10);
  assert.equal(f32sub.byteOffset, 8);
  assert.equal(f32sub.byteLength, 32);
  const ret = uploader.writeInstance(0, f32sub);
  assert.deepEqual(ret, { byteOffset: 0, byteLength: 32 });
  uploader.flushUploads();
  assertBytesEqual(
    uploader.buffer.gpuBytes.subarray(0, 32),
    new Uint8Array(big.buffer, 8, 32),
    'Float32Array.subarray payload',
  );

  // Float64Array view over bytes 16..48: 4 elements = 32 bytes.
  const bigF64 = new Float64Array(32);
  for (let i = 0; i < 32; i += 1) bigF64[i] = i * 1.5;
  const f64sub = new Float64Array(bigF64.buffer, 16, 4);
  assert.equal(f64sub.byteLength, 32);
  const ret64 = uploader.writeBytes(64, f64sub);
  assert.deepEqual(ret64, { byteOffset: 64, byteLength: 32 });
  uploader.flushUploads();
  assertBytesEqual(
    uploader.buffer.gpuBytes.subarray(64, 96),
    new Uint8Array(bigF64.buffer, 16, 32),
    'Float64Array subview payload',
  );
});

test('buffer-uploader subview: Uint32Array subarray with explicit byteLength copies the view prefix', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64 });
  const bigU32 = new Uint32Array(64);
  for (let i = 0; i < 64; i += 1) bigU32[i] = 0x01010101 * i + i;
  const sub = bigU32.subarray(4, 12); // byteOffset 16, 32 bytes
  assert.equal(sub.byteOffset, 16);

  const ret = uploader.writeBytes(0, sub, 8);
  assert.deepEqual(ret, { byteOffset: 0, byteLength: 8 });
  uploader.flushUploads();
  assertBytesEqual(
    uploader.buffer.gpuBytes.subarray(0, 8),
    new Uint8Array(bigU32.buffer, 16, 8),
    'Uint32Array subarray prefix',
  );
});

test('buffer-uploader subview: DataView source respects its byteOffset/byteLength', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64 });
  const big = makeBigFloat32();
  const view = new DataView(big.buffer, 16, 32);

  const ret = uploader.writeBytes(0, view);
  assert.deepEqual(ret, { byteOffset: 0, byteLength: 32 });
  uploader.flushUploads();
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(0, 32), expectedSubViewBytes(big), 'DataView payload');
});

test('buffer-uploader subview: odd (unaligned) Uint8Array subview offset copies exactly', () => {
  const gl = createMockGL();
  // Alignment 1 + no merge gap so the 9-byte dirty range stays a single call.
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 16,
    strideBytes: 64,
    mergeGapBytes: 0,
    alignBytes: 1,
  });
  const buf = new ArrayBuffer(64);
  const u8 = new Uint8Array(buf);
  for (let i = 0; i < 64; i += 1) u8[i] = (i * 3) & 0xff;
  const sub = new Uint8Array(buf, 7, 9);

  gl.resetCalls();
  assert.deepEqual(uploader.writeBytes(8, sub), { byteOffset: 8, byteLength: 9 });
  const res = uploader.flushUploads();
  assert.deepEqual(res, { calls: 1, bytesUploaded: 9, fullUploads: 0 });
  const calls = subDataCalls(gl);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].byteOffset, 8);
  assertBytesEqual(calls[0].payload, u8.subarray(7, 16), 'odd-offset payload');
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(8, 17), u8.subarray(7, 16), 'GPU region');
});

test('buffer-uploader subview: sequential different-type views over the same bytes stay correct', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64 });
  const big = makeBigFloat32();
  const f32sub = makeFloat32SubView(big);
  uploader.writeInstance(0, f32sub);
  uploader.flushUploads();

  // Same (buffer, byteOffset, byteLength) triple through a different view type.
  const u16view = new Uint16Array(big.buffer, 16, 16);
  uploader.writeInstance(2, u16view);
  uploader.flushUploads();

  assertBytesEqual(uploader.buffer.gpuBytes.subarray(0, 32), expectedSubViewBytes(big), 'first write intact');
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(128, 160), expectedSubViewBytes(big), 'second write bytes');
});

test('buffer-uploader subview: setOrderIndex(Uint32Array subview) uploads only the view words', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64 });
  const bigU32 = new Uint32Array(64);
  for (let i = 0; i < 64; i += 1) bigU32[i] = 1000 + i;
  // Elements 8..11 (values 1008..1011): byteOffset 32, byteLength 16.
  const sub = new Uint32Array(bigU32.buffer, 32, 4);

  gl.resetCalls();
  const res = uploader.setOrderIndex(sub);
  assert.deepEqual(res, { calls: 1, bytesUploaded: 16 });
  const calls = subDataCalls(gl);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].target, gl.ELEMENT_ARRAY_BUFFER);
  assert.equal(calls[0].byteOffset, 0);
  assertBytesEqual(
    calls[0].payload,
    new Uint8Array(new Uint32Array([1008, 1009, 1010, 1011]).buffer),
    'order payload is the subview words only',
  );
  assert.deepEqual(Array.from(uploader.orderIndices.subarray(0, 4)), [1008, 1009, 1010, 1011]);
  assertBytesEqual(
    uploader.orderBuffer.gpuBytes.subarray(0, 16),
    new Uint8Array(new Uint32Array([1008, 1009, 1010, 1011]).buffer),
    'GPU order bytes',
  );
});

test('buffer-uploader subview: setOrderIndex diff against a subview uploads only changed words (byte offsets)', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64 });
  const bigU32 = new Uint32Array(64);
  for (let i = 0; i < 64; i += 1) bigU32[i] = 1000 + i;
  const sub = new Uint32Array(bigU32.buffer, 32, 4); // 1008..1011
  uploader.setOrderIndex(sub);

  // Mutating the same view in place must diff against the mirror by word.
  sub[1] = 7777;
  gl.resetCalls();
  const res = uploader.setOrderIndex(sub);
  assert.deepEqual(res, { calls: 1, bytesUploaded: 4 });
  const calls = subDataCalls(gl);
  assert.equal(calls.length, 1);
  // Word index 1 -> BYTE offset 4 (never the element index 1).
  assert.equal(calls[0].byteOffset, 4);
  assertBytesEqual(calls[0].payload, new Uint8Array(new Uint32Array([7777]).buffer), 'changed word payload');
  assert.equal(uploader.orderIndices[1], 7777);
});

test('buffer-uploader subview: setOrderIndex accepts integer-valued Float32/Uint16 subviews', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64 });

  const bigF = new Float32Array(64);
  for (let i = 0; i < 64; i += 1) bigF[i] = 3000 + i;
  const f32sub = new Float32Array(bigF.buffer, 32, 4); // 3008..3011
  let res = uploader.setOrderIndex(f32sub);
  assert.deepEqual(res, { calls: 1, bytesUploaded: 16 });
  assert.deepEqual(Array.from(uploader.orderIndices.subarray(0, 4)), [3008, 3009, 3010, 3011]);

  const bigU16 = new Uint16Array(64);
  for (let i = 0; i < 64; i += 1) bigU16[i] = 2000 + i;
  const u16sub = new Uint16Array(bigU16.buffer, 16, 4); // 2008..2011
  gl.resetCalls();
  res = uploader.setOrderIndex(u16sub);
  assert.deepEqual(res, { calls: 1, bytesUploaded: 16 });
  assert.deepEqual(Array.from(uploader.orderIndices.subarray(0, 4)), [2008, 2009, 2010, 2011]);
  const calls = subDataCalls(gl);
  assert.equal(calls.length, 1);
  assertBytesEqual(
    calls[0].payload,
    new Uint8Array(new Uint32Array([2008, 2009, 2010, 2011]).buffer),
    'Uint16 subview uploads as u32 words',
  );
});

test('buffer-uploader subview: explicit dirty ranges over a subview upload the range bytes only', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64 });
  uploader.setOrderIndex(new Uint32Array([1, 2, 3, 4]));

  const bigU32 = new Uint32Array(64);
  for (let i = 0; i < 64; i += 1) bigU32[i] = 5000 + i;
  const sub = new Uint32Array(bigU32.buffer, 40, 4); // 5010..5013

  gl.resetCalls();
  let res = uploader.setOrderIndex(sub, [[0, 16]]);
  assert.deepEqual(res, { calls: 1, bytesUploaded: 16 });
  let calls = subDataCalls(gl);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].byteOffset, 0);
  assertBytesEqual(
    calls[0].payload,
    new Uint8Array(new Uint32Array([5010, 5011, 5012, 5013]).buffer),
    'byte-range upload from subview',
  );
  assert.deepEqual(Array.from(uploader.orderIndices.subarray(0, 4)), [5010, 5011, 5012, 5013]);

  // Index-form ranges are element indices in the caller's object but BYTE
  // offsets on the wire: words [1,3) -> bytes [4,12).
  gl.resetCalls();
  res = uploader.setOrderIndex(sub, [{ indexStart: 1, indexEnd: 3 }]);
  assert.deepEqual(res, { calls: 1, bytesUploaded: 8 });
  calls = subDataCalls(gl);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].byteOffset, 4);
  assertBytesEqual(
    calls[0].payload,
    new Uint8Array(new Uint32Array([5011, 5012]).buffer),
    'index-range upload payload',
  );
});

test('buffer-uploader subview: order shrink/regrow through subviews stays byte-exact', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64 });
  const bigU32 = new Uint32Array(64);
  for (let i = 0; i < 64; i += 1) bigU32[i] = 7000 + i;

  uploader.setOrderIndex(new Uint32Array(bigU32.buffer, 0, 8)); // 7000..7007
  gl.resetCalls();
  // Shorter subview with the same prefix: nothing changed, no upload.
  const shrink = uploader.setOrderIndex(new Uint32Array(bigU32.buffer, 0, 4));
  assert.deepEqual(shrink, { calls: 0, bytesUploaded: 0 });
  assert.equal(subDataCalls(gl).length, 0);

  // Regrowing to the previous length re-uploads the restored tail words
  // (the previous length is the diff baseline, so words [4,8) are dirty).
  const regrow = uploader.setOrderIndex(new Uint32Array(bigU32.buffer, 0, 8));
  assert.deepEqual(regrow, { calls: 1, bytesUploaded: 16 });
  const calls = subDataCalls(gl);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].byteOffset, 16);
  assertBytesEqual(
    calls[0].payload,
    new Uint8Array(new Uint32Array([7004, 7005, 7006, 7007]).buffer),
    'regrown tail payload',
  );
  assert.deepEqual(Array.from(uploader.orderIndices.subarray(0, 8)), [7000, 7001, 7002, 7003, 7004, 7005, 7006, 7007]);
});

test('buffer-uploader subview: growing past capacity preserves subview-written bytes and lands new writes at byte offsets', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 64 });
  const big = makeBigFloat32();
  const sub = makeFloat32SubView(big);

  uploader.writeInstance(0, sub);
  uploader.flushUploads();
  assert.equal(uploader.capacityInstances, 4);

  gl.resetCalls();
  uploader.writeInstance(10, sub, 0, 32); // capacity 4 -> grow
  assert.ok(uploader.capacityInstances >= 11, `capacity grew to ${uploader.capacityInstances}`);
  const res = uploader.flushUploads();
  assert.deepEqual(res, { calls: 1, bytesUploaded: 32, fullUploads: 0 });

  const calls = subDataCalls(gl);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].byteOffset, 10 * 64, 'byte offset of instance 10');
  assertBytesEqual(calls[0].payload, expectedSubViewBytes(big), 'post-grow payload');

  // The grow re-uploaded the preserved prefix via bufferData; the new write
  // then landed via bufferSubData at the right byte offset.
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(0, 32), expectedSubViewBytes(big), 'preserved prefix after grow');
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(640, 672), expectedSubViewBytes(big), 'new region after grow');
  assert.equal(uploader.buffer.gpuBytes.byteLength, uploader.capacityInstances * 64);
  assert.equal(gl.callsTo('bufferData').length, 1, 'exactly one reallocating bufferData for the grow');
});

test('buffer-uploader subview: init-grow preserves previously written subview bytes', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 64 });
  const big = makeBigFloat32();
  const sub = makeFloat32SubView(big);

  uploader.writeInstance(3, sub);
  uploader.flushUploads();
  uploader.init(64, 64); // grow through init
  assert.ok(uploader.capacityInstances >= 64);
  assertBytesEqual(
    uploader.buffer.gpuBytes.subarray(192, 224),
    expectedSubViewBytes(big),
    'instance 3 bytes preserved across init-grow',
  );
});

test('buffer-uploader subview: instance and order uploads keep their own targets/buffers when interleaved', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64 });
  assert.equal(uploader.target, gl.ARRAY_BUFFER);
  assert.equal(uploader.orderTarget, gl.ELEMENT_ARRAY_BUFFER);
  const big = makeBigFloat32();
  const sub = makeFloat32SubView(big);

  gl.resetCalls();
  uploader.writeInstance(0, sub);
  uploader.setOrderIndex(new Uint32Array([7, 8, 9]));
  uploader.flushUploads();

  const calls = subDataCalls(gl);
  assert.deepEqual(
    calls.map((c) => c.target),
    [gl.ELEMENT_ARRAY_BUFFER, gl.ARRAY_BUFFER],
    'order upload first (own target), then instance flush rebinds its own buffer',
  );
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(0, 32), expectedSubViewBytes(big), 'instance GPU bytes');
  assertBytesEqual(
    uploader.orderBuffer.gpuBytes.subarray(0, 12),
    new Uint8Array(new Uint32Array([7, 8, 9]).buffer),
    'order GPU bytes',
  );
});

test('buffer-uploader subview: same-target uploader (orderTarget === ARRAY_BUFFER) never cross-writes', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 16,
    strideBytes: 64,
    orderTarget: gl.ARRAY_BUFFER,
  });
  const big = makeBigFloat32();
  const sub = makeFloat32SubView(big);

  uploader.writeInstance(0, sub);
  uploader.setOrderIndex(new Uint32Array([42, 43]));
  uploader.flushUploads();

  // Both buffers were bound to the SAME target enum at different times; each
  // upload must have re-bound its own buffer handle before bufferSubData.
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(0, 32), expectedSubViewBytes(big), 'instance bytes on shared target');
  assertBytesEqual(
    uploader.orderBuffer.gpuBytes.subarray(0, 8),
    new Uint8Array(new Uint32Array([42, 43]).buffer),
    'order bytes on shared target',
  );
});

test('buffer-uploader subview: two uploaders sharing one gl and target do not cross-write subview data', () => {
  const gl = createMockGL();
  const up1 = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64 });
  const up2 = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64 });
  const big = makeBigFloat32();
  const sub = makeFloat32SubView(big);

  up1.writeInstance(0, sub);
  up2.writeInstance(1, sub);
  up1.flushUploads();
  up2.flushUploads();
  up1.writeInstance(2, sub);
  up1.flushUploads();

  assertBytesEqual(up1.buffer.gpuBytes.subarray(0, 32), expectedSubViewBytes(big), 'up1 instance 0');
  assertBytesEqual(up1.buffer.gpuBytes.subarray(128, 160), expectedSubViewBytes(big), 'up1 instance 2');
  assertBytesEqual(up2.buffer.gpuBytes.subarray(64, 96), expectedSubViewBytes(big), 'up2 instance 1');
  assert.ok(up2.buffer.gpuBytes.subarray(0, 32).every((v) => v === 0), 'up2 instance 0 untouched');
  assert.ok(up1.buffer.gpuBytes.subarray(64, 96).every((v) => v === 0), 'up1 instance 1 untouched');
});

test('buffer-uploader subview: staging-subarray source copies correctly, including across a grow', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64 });
  const big = makeBigFloat32();
  const sub = makeFloat32SubView(big);
  uploader.writeInstance(0, sub);
  uploader.flushUploads();

  // Copy within the same staging buffer (source aliases the destination store).
  uploader.writeBytes(64, uploader.staging.subarray(0, 32));
  uploader.flushUploads();
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(64, 96), expectedSubViewBytes(big), 'same-staging copy');

  // A copy that forces a grow: the source view still points at the OLD staging
  // array while the destination is the new one — bytes must survive intact.
  const gl2 = createMockGL();
  const growing = createInstanceBufferUploader(gl2, { capacityInstances: 2, strideBytes: 64 });
  growing.writeInstance(0, sub);
  growing.flushUploads();
  const alias = growing.staging.subarray(0, 32);
  growing.writeBytes(8 * 64, alias); // triggers grow
  growing.flushUploads();
  assertBytesEqual(growing.buffer.gpuBytes.subarray(512, 544), expectedSubViewBytes(big), 'grow-triggering copy destination');
  assertBytesEqual(growing.buffer.gpuBytes.subarray(0, 32), expectedSubViewBytes(big), 'grow-triggering copy origin preserved');
});
