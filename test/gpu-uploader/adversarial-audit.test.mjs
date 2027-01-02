import test from 'node:test';
import assert from 'node:assert/strict';
import { createInstanceBufferUploader } from '../../src/gpu-uploader/buffer-uploader.mjs';
import { createGLStateCache } from '../../src/gpu-uploader/state-cache.mjs';
import { instrumentGL } from '../../src/gpu-uploader/renderer-stats.mjs';
import { createMockGL } from './helpers.mjs';

function gpuWords(uploader, count) {
  const bytes = uploader.orderBuffer.gpuBytes;
  return Array.from(new Uint32Array(bytes.buffer, bytes.byteOffset, count));
}

test('adversarial: setOrderIndex rejects invalid plain-array elements instead of silently coercing them', () => {
  const badArrays = [
    [-1],
    [1.5],
    [NaN],
    ['5'],
    [null],
    [4294967296],
    [1, , 3],
  ];
  for (const bad of badArrays) {
    const gl = createMockGL();
    const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16 });
    assert.throws(() => uploader.setOrderIndex(bad), RangeError, `expected RangeError for ${JSON.stringify(bad)}`);
    assert.equal(gl.callsTo('bufferSubData').length, 0, 'no upload may happen for invalid indices');
  }

  // A rejected call must leave mirror/GPU/prev-length untouched so the next valid call still diffs correctly.
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16 });
  uploader.setOrderIndex([1, 2, 3, 4]);
  assert.throws(() => uploader.setOrderIndex([-9, 2, 3, 4]), RangeError);
  assert.deepEqual(gpuWords(uploader, 4), [1, 2, 3, 4], 'GPU order bytes unchanged after rejected call');
  const res = uploader.setOrderIndex([9, 2, 3, 4]);
  assert.deepEqual(res, { calls: 1, bytesUploaded: 4 });
  assert.deepEqual(gpuWords(uploader, 4), [9, 2, 3, 4]);
});

test('adversarial: setOrderIndex rejects invalid elements in non-Uint32 typed views but accepts valid ones', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16 });
  assert.throws(() => uploader.setOrderIndex(new Float32Array([1.5, 2])), RangeError);
  assert.throws(() => uploader.setOrderIndex(new Float32Array([-1])), RangeError);
  assert.throws(() => uploader.setOrderIndex(new Int32Array([-1])), RangeError);
  assert.equal(gl.callsTo('bufferSubData').length, 0);

  uploader.setOrderIndex(new Int32Array([3, 4]));
  assert.deepEqual(gpuWords(uploader, 2), [3, 4]);
  uploader.setOrderIndex(new Uint8Array([1, 2]));
  assert.deepEqual(gpuWords(uploader, 2), [1, 2]);
});

test('adversarial: restoreContext(newGl) with an externally supplied state cache routes binds/uploads to the new context', () => {
  const gl1 = createMockGL();
  const cache = createGLStateCache(gl1);
  const uploader = createInstanceBufferUploader(gl1, {
    capacityInstances: 4,
    strideBytes: 16,
    stateCache: cache,
  });
  uploader.writeBytes(0, Uint8Array.of(1, 2, 3, 4));
  uploader.flushUploads();

  const gl2 = createMockGL();
  uploader.restoreContext(gl2);
  assert.equal(uploader.gl, gl2);
  assert.equal(uploader.stateCache.gl, gl2, 'effective state cache must be bound to the new context');
  assert.deepEqual(Array.from(uploader.buffer.gpuBytes.subarray(0, 4)), [1, 2, 3, 4], 'new context received full mirror on restore');

  gl1.resetCalls();
  gl2.resetCalls();
  // Rebind externally through the shared cache, then a dirty flush must rebind on the NEW context.
  const otherBuffer = gl2.createBuffer();
  cache.bindBuffer(gl2.ARRAY_BUFFER, otherBuffer);
  uploader.writeBytes(8, Uint8Array.of(9, 9, 9, 9));
  uploader.flushUploads();
  assert.equal(gl1.calls.length, 0, 'no GL calls may leak to the lost context after restore');
  assert.equal(gl2.callsTo('bindBuffer').length, 2, 'external bind plus uploader rebind, both on the new context');
  assert.deepEqual(gl2.callsTo('bindBuffer')[1].args, [gl2.ARRAY_BUFFER, uploader.buffer]);
  assert.equal(gl2.callsTo('bufferSubData').length, 1);
  assert.deepEqual(Array.from(uploader.buffer.gpuBytes.subarray(8, 12)), [9, 9, 9, 9]);
});

test('adversarial: markExternalThreeFrame restores the scope stack even when the callback leaves it unbalanced', () => {
  const gl = instrumentGL(createMockGL());
  gl.markExternalThreeFrame(() => {
    gl.enterScope('ui-ir'); // leaked push: never exited
    gl.drawArrays(0, 0, 3);
  });
  assert.equal(gl.getScope(), 'ui-ir', 'leaked enterScope inside external frame must not escape');
  gl.drawArrays(0, 0, 3);
  let stats = gl.getFrameStats();
  assert.equal(stats.uiDrawCalls, 2, 'draw after the frame is counted in the restored UI scope');
  assert.equal(stats.externalDrawCalls, 0);

  // Over-exit inside the callback must not pop the default scope either.
  gl.markExternalThreeFrame(() => {
    gl.exitScope();
    gl.exitScope();
  });
  assert.equal(gl.getScope(), 'ui-ir');
  gl.drawArrays(0, 0, 3);
  stats = gl.getFrameStats();
  assert.equal(stats.uiDrawCalls, 3);
  assert.equal(stats.externalDrawCalls, 0);
});

test('adversarial: draw calls are recorded in methodCounts buckets as well as draw buckets', () => {
  const gl = instrumentGL(createMockGL());
  gl.drawArrays(0, 0, 3);
  gl.drawElementsInstanced(0, 6, 0, 0, 2);
  gl.enterScope('game');
  gl.drawElements(0, 6, 0, 0);
  gl.exitScope();
  const stats = gl.getFrameStats();
  assert.equal(stats.methodCounts.drawArrays, 1);
  assert.equal(stats.methodCounts.drawElementsInstanced, 1);
  assert.equal(stats.methodCounts.drawElements, 1);
  assert.equal(stats.uiMethodCounts.drawArrays, 1);
  assert.equal(stats.uiMethodCounts.drawElementsInstanced, 1);
  assert.equal(stats.externalMethodCounts.drawElements, 1);
  assert.equal(stats.uiMethodCounts.drawElements, 0);
});

test('adversarial: bindFramebuffer switching the READ slot back via FRAMEBUFFER counts as an FBO switch', () => {
  const raw = createMockGL();
  const gl = instrumentGL(raw);
  const fbA = { f: 'a' };
  const fbB = { f: 'b' };
  gl.bindFramebuffer(raw.FRAMEBUFFER, fbA); // draw=A read=A: switch
  gl.bindFramebuffer(raw.READ_FRAMEBUFFER, fbB); // read=A->B: switch
  gl.bindFramebuffer(raw.FRAMEBUFFER, fbA); // draw already A, read B->A: switch
  gl.bindFramebuffer(raw.FRAMEBUFFER, fbA); // no change: no switch
  const stats = gl.getFrameStats();
  assert.equal(stats.bindFramebuffer, 4);
  assert.equal(stats.fboSwitches, 3);
});

test('adversarial: a throwing onDraw observer fails closed with typed cause and never reaches raw draw', () => {
  const raw = createMockGL();
  const gl = instrumentGL(raw, {
    onDraw: () => { throw new Error('observer boom'); },
  });
  assert.throws(() => gl.drawArrays(0, 0, 3), (err) => {
    assert.equal(err.code, 'RSTATS_ON_DRAW_FAILED');
    assert.equal(err.cause?.message, 'observer boom');
    return true;
  });
  assert.equal(raw.callsTo('drawArrays').length, 0, 'observer failure aborts before underlying draw');
  assert.equal(gl.getFrameStats().drawArrays, 0, 'observer failure leaves frame counters untouched');
});

test('adversarial: flushUploads re-queues ranges not yet uploaded when bufferSubData throws mid-flush', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 16,
    strideBytes: 64,
    mergeGapBytes: 0,
    alignBytes: 1,
  });
  uploader.writeBytes(0, Uint8Array.of(1, 2, 3, 4));
  uploader.writeBytes(512, Uint8Array.of(5, 6, 7, 8));

  const original = gl.bufferSubData;
  let seen = 0;
  gl.bufferSubData = (...args) => {
    seen += 1;
    if (seen === 2) throw new Error('subData boom');
    return original(...args);
  };
  assert.throws(() => uploader.flushUploads(), /subData boom/);
  gl.bufferSubData = original;

  assert.equal(uploader.pendingDirtyCount, 1, 'failed range is re-queued, not silently dropped');
  assert.deepEqual(uploader.lastUploads, [{ byteOffset: 0, byteLength: 4 }], 'only the succeeded range is reported');
  assert.deepEqual(Array.from(uploader.buffer.gpuBytes.subarray(0, 4)), [1, 2, 3, 4]);
  assert.deepEqual(Array.from(uploader.buffer.gpuBytes.subarray(512, 516)), [0, 0, 0, 0]);

  const retry = uploader.flushUploads();
  assert.equal(retry.calls, 1);
  assert.equal(uploader.pendingDirtyCount, 0);
  assert.deepEqual(Array.from(uploader.buffer.gpuBytes.subarray(512, 516)), [5, 6, 7, 8], 'retry uploads the failed range');
});

test('adversarial: setOrderIndex mirror stays consistent with GPU when bufferSubData throws mid-upload', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16 });
  uploader.setOrderIndex(new Uint32Array([1, 2, 3, 4, 5, 6, 7, 8]));
  const target = new Uint32Array([1, 2, 99, 4, 5, 6, 77, 8]);

  const original = gl.bufferSubData;
  let seen = 0;
  gl.bufferSubData = (...args) => {
    seen += 1;
    if (seen === 2) throw new Error('subData boom');
    return original(...args);
  };
  assert.throws(() => uploader.setOrderIndex(target), /subData boom/);
  gl.bufferSubData = original;

  assert.deepEqual(gpuWords(uploader, 8), [1, 2, 99, 4, 5, 6, 7, 8], 'first range landed, failed range did not');
  const retry = uploader.setOrderIndex(target);
  assert.deepEqual(retry, { calls: 1, bytesUploaded: 4 }, 'retry re-uploads only the failed range');
  assert.deepEqual(gpuWords(uploader, 8), [1, 2, 99, 4, 5, 6, 77, 8]);
  assert.deepEqual(uploader.setOrderIndex(target), { calls: 0, bytesUploaded: 0 }, 'converged: identical call is now a no-op');
});

test('adversarial: null method option bags are tolerated as empty options', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16 });
  const res = uploader.setOrderIndex(new Uint32Array([7, 8]), [[0, 8]], null);
  assert.deepEqual(res, { calls: 1, bytesUploaded: 8 });
  assert.doesNotThrow(() => uploader.init(4, 16, null));
  assert.equal(uploader.capacityInstances, 4);
});

test('adversarial: instrumentGL coerces garbage instance counts without corrupting totals', () => {
  const gl = instrumentGL(createMockGL());
  gl.drawArraysInstanced(0, 0, 4, '5');
  gl.drawArraysInstanced(0, 0, 4, NaN);
  gl.drawElementsInstanced(0, 6, 0, 0, undefined);
  const stats = gl.getFrameStats();
  assert.equal(stats.instancesDrawn, 5);
  assert.equal(typeof stats.uiInstancesDrawn, 'number');
  assert.equal(stats.uiInstancesDrawn, 5);
});

test('adversarial: externalScopes accepts a single scope string', () => {
  const gl = instrumentGL(createMockGL(), { externalScopes: 'my-scope' });
  gl.enterScope('my-scope');
  gl.drawArrays(0, 0, 3);
  gl.exitScope();
  const stats = gl.getFrameStats();
  assert.equal(stats.externalDrawCalls, 1);
  assert.equal(stats.uiDrawCalls, 0);
});

test('adversarial: steady-state flushes keep staging/views/handles identical (zero-alloc hot path pins)', () => {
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
  }

  assert.equal(uploader.staging, stagingRef, 'staging array not reallocated in steady state');
  assert.equal(uploader.f32, f32Ref, 'Float32 staging view stable');
  assert.equal(uploader.buffer, bufferRef, 'instance WebGLBuffer handle stable');
  assert.equal(uploader.orderBuffer, orderBufferRef, 'order WebGLBuffer handle stable');
  assert.equal(uploader.orderIndices, mirrorRef, 'order mirror stable');
  assert.equal(gl.callsTo('createBuffer').length, createBufferCalls);
  assert.equal(uploader.bufferDataCalls, 1);
  assert.equal(uploader.orderBufferDataCalls, 1);
  assert.equal(uploader.growthEvents, 0);
});

test('adversarial: setOrderIndex steady-state success path allocates no mirror snapshot', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16 });
  uploader.setOrderIndex(new Uint32Array(16));
  assert.equal(uploader.orderIndices.length >= 16, true);

  let sliceCalls = 0;
  let setCalls = 0;
  const mirror = uploader.orderIndices;
  const originalSlice = mirror.slice;
  mirror.slice = (...args) => { sliceCalls += 1; return originalSlice.call(mirror, ...args); };
  const originalSet = mirror.set;
  mirror.set = (...args) => { setCalls += 1; return originalSet.call(mirror, ...args); };
  try {
    for (let frame = 0; frame < 3; frame += 1) {
      const indices = new Uint32Array(16);
      indices[0] = frame + 1;
      const res = uploader.setOrderIndex(indices);
      assert.equal(res.calls, 1);
    }
  } finally {
    mirror.slice = originalSlice;
    mirror.set = originalSet;
  }
  assert.equal(sliceCalls, 0, 'setOrderIndex must not slice-snapshot the mirror on the success path');
  assert.equal(setCalls, 0, 'setOrderIndex must not copy via mirror.set on the success path');
  assert.equal(uploader.orderIndices, mirror, 'order mirror identity stable');
});

test('adversarial: zero-length writes beyond capacity are no-ops that never grow or dirty', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 64 });
  assert.deepEqual(uploader.writeBytes(100000, new Uint8Array(0)), { byteOffset: 100000, byteLength: 0 });
  assert.deepEqual(uploader.writeInstance(999, new Uint8Array(0), 0, 0), { byteOffset: 999 * 64, byteLength: 0 });
  assert.equal(uploader.capacityInstances, 4);
  assert.equal(uploader.pendingDirtyCount, 0);
  assert.deepEqual(uploader.flushUploads(), { calls: 0, bytesUploaded: 0, fullUploads: 0 });
});

test('adversarial: oversize allocations beyond the Int32 dirty-range limit fail fast with RangeError and keep prior state', () => {
  const gl = createMockGL();
  assert.throws(
    () => createInstanceBufferUploader(gl, { capacityInstances: 33554432, strideBytes: 64 }),
    RangeError,
    'cap*stride = 2^31 must be rejected before allocating staging',
  );
  assert.equal(gl.callsTo('bufferData').length, 0);

  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 64 });
  uploader.writeBytes(0, Uint8Array.of(1, 2, 3, 4));
  uploader.flushUploads();
  assert.throws(() => uploader.writeBytes(0x7fffffff, Uint8Array.of(5, 6, 7, 8)), RangeError);
  assert.throws(() => uploader.grow(33554432), RangeError);
  assert.equal(uploader.capacityInstances, 4, 'failed grow keeps prior capacity');
  assert.equal(uploader.pendingDirtyCount, 0, 'failed write did not stage a partial dirty range');
  assert.deepEqual(Array.from(uploader.buffer.gpuBytes.subarray(0, 4)), [1, 2, 3, 4], 'prior GPU bytes intact');

  assert.throws(() => uploader.initOrder(536870912), RangeError, 'order indices * 4 = 2^31 must be rejected before allocating mirror');
  assert.equal(uploader.orderCapacityIndices, 0);
});
