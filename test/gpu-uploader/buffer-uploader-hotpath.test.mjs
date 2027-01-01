// Fresh hotpath regression tests for the per-frame instance buffer upload loop
// in src/gpu-uploader/buffer-uploader.mjs: the byte views handed to
// gl.bufferSubData from flushUploads are cached per (buffer, byteOffset,
// length) and reused across frames instead of allocating a fresh Uint8Array
// per range per frame. Uploaded bytes, byte offsets, call counts and the
// 3-argument (target, offset, view) call shape stay identical. Pure Node,
// mock gl only — no Chrome.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createInstanceBufferUploader } from '../../src/gpu-uploader/buffer-uploader.mjs';
import { createMockGL } from './helpers.mjs';

function subCalls(gl) {
  return gl.callsTo('bufferSubData').map((c) => ({
    argCount: c.args.length,
    target: c.args[0],
    byteOffset: c.args[1],
    view: c.args[2],
  }));
}

function viewBytes(view) {
  return Array.from(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
}

test('hotpath: repeated identical instance flushes reuse the cached range view', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64 });
  const field = new Float32Array([1.5, 2.5, 3.5, 4.5]);
  const expected = viewBytes(field);

  uploader.writeInstance(2, field, 0, 16);
  gl.resetCalls();
  assert.deepEqual(uploader.flushUploads(), { calls: 1, bytesUploaded: 16, fullUploads: 0 });
  const first = subCalls(gl);
  assert.equal(first.length, 1);
  assert.equal(first[0].argCount, 3, 'bufferSubData keeps the 3-argument (target, offset, view) shape');
  assert.equal(first[0].target, gl.ARRAY_BUFFER);
  assert.equal(first[0].byteOffset, 128);
  assert.ok(first[0].view instanceof Uint8Array);
  assert.equal(first[0].view.byteOffset, 128);
  assert.equal(first[0].view.byteLength, 16);
  assert.deepEqual(viewBytes(first[0].view), expected);

  // Second frame re-dirties the exact same range: same view object, same bytes/calls.
  uploader.writeInstance(2, field, 0, 16);
  gl.resetCalls();
  assert.deepEqual(uploader.flushUploads(), { calls: 1, bytesUploaded: 16, fullUploads: 0 });
  const second = subCalls(gl);
  assert.equal(second.length, 1);
  assert.equal(second[0].view, first[0].view, 'steady-state range view is reused, not reallocated');
  assert.equal(second[0].byteOffset, 128);
  assert.equal(second[0].view.byteOffset, 128);
  assert.equal(second[0].view.byteLength, 16);
  assert.deepEqual(viewBytes(second[0].view), expected);

  const gpu = uploader.buffer.gpuBytes;
  assert.deepEqual(Array.from(gpu.subarray(128, 144)), expected);
  assert.ok(gpu.subarray(0, 128).every((v) => v === 0), 'GPU bytes before the range stay untouched');
  assert.ok(gpu.subarray(144).every((v) => v === 0), 'GPU bytes after the range stay untouched');
});

test('hotpath: reused instance range view aliases staging so later frames upload fresh bytes', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 32 });

  uploader.writeInstance(0, new Uint8Array([1, 2, 3, 4]), 0, 4);
  gl.resetCalls();
  assert.deepEqual(uploader.flushUploads(), { calls: 1, bytesUploaded: 4, fullUploads: 0 });
  const firstView = subCalls(gl)[0].view;
  assert.deepEqual(viewBytes(firstView), [1, 2, 3, 4]);

  uploader.writeInstance(0, new Uint8Array([9, 8, 7, 6]), 0, 4);
  gl.resetCalls();
  assert.deepEqual(uploader.flushUploads(), { calls: 1, bytesUploaded: 4, fullUploads: 0 });
  const second = subCalls(gl);
  assert.equal(second[0].view, firstView, 'same range reuses the same view object');
  assert.deepEqual(viewBytes(second[0].view), [9, 8, 7, 6], 'reused view reflects the updated staging bytes');
  assert.deepEqual(Array.from(uploader.buffer.gpuBytes.subarray(0, 4)), [9, 8, 7, 6]);
});

test('hotpath: multi-range frames reuse one cached view per range and keep call counts', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64 });
  const a = new Float32Array([1, 2, 3, 4]);
  const b = new Float32Array([5, 6, 7, 8]);
  const expectedA = viewBytes(a);
  const expectedB = viewBytes(b);

  const writeFrame = () => {
    uploader.writeInstance(0, a, 0, 16);
    uploader.writeInstance(2, b, 0, 16);
  };

  writeFrame();
  gl.resetCalls();
  assert.deepEqual(uploader.flushUploads(), { calls: 2, bytesUploaded: 32, fullUploads: 0 });
  const first = subCalls(gl);
  assert.equal(first.length, 2);
  assert.deepEqual(first.map((c) => c.byteOffset), [0, 128]);
  assert.deepEqual(first.map((c) => c.view.byteLength), [16, 16]);
  assert.deepEqual(viewBytes(first[0].view), expectedA);
  assert.deepEqual(viewBytes(first[1].view), expectedB);
  assert.notEqual(first[0].view, first[1].view, 'distinct ranges get distinct views');

  writeFrame();
  gl.resetCalls();
  assert.deepEqual(uploader.flushUploads(), { calls: 2, bytesUploaded: 32, fullUploads: 0 });
  const second = subCalls(gl);
  assert.equal(second.length, 2);
  assert.deepEqual(second.map((c) => c.byteOffset), [0, 128]);
  assert.equal(second[0].view, first[0].view);
  assert.equal(second[1].view, first[1].view);
  assert.deepEqual(viewBytes(second[0].view), expectedA);
  assert.deepEqual(viewBytes(second[1].view), expectedB);

  const gpu = uploader.buffer.gpuBytes;
  assert.deepEqual(Array.from(gpu.subarray(0, 16)), expectedA);
  assert.deepEqual(Array.from(gpu.subarray(128, 144)), expectedB);
});

test('hotpath: staging growth clears cached range views so uploads never use a stale buffer', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 64 });
  const field = new Float32Array([1.5, 2.5, 3.5, 4.5]);
  const expected = viewBytes(field);

  uploader.writeInstance(0, field, 0, 16);
  gl.resetCalls();
  assert.deepEqual(uploader.flushUploads(), { calls: 1, bytesUploaded: 16, fullUploads: 0 });
  const before = subCalls(gl)[0].view;
  const oldBuffer = uploader.staging.buffer;

  uploader.grow(8);
  assert.notEqual(uploader.staging.buffer, oldBuffer, 'growth allocates a new staging buffer');

  gl.resetCalls();
  uploader.writeInstance(0, field, 0, 16);
  assert.deepEqual(uploader.flushUploads(), { calls: 1, bytesUploaded: 16, fullUploads: 0 });
  const after = subCalls(gl)[0].view;
  assert.notEqual(after, before, 'post-growth upload uses a fresh view, not the stale one');
  assert.equal(after.buffer, uploader.staging.buffer);
  assert.equal(after.byteOffset, 0);
  assert.equal(after.byteLength, 16);
  assert.deepEqual(viewBytes(after), expected);
  assert.deepEqual(Array.from(uploader.buffer.gpuBytes.subarray(0, 16)), expected);
});
