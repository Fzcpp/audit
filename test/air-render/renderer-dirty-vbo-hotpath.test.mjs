// M10: live renderer VBO dirty-range upload via gpu-uploader + single-capture
// stencil-clip state discipline + mask geometry VBO reuse.
//
// Pure Node, strict mock GL (mock-gl.mjs) with:
// - uploader wiring assertions (gpu-uploader instance uploader owns the VBO,
//   shares the per-context state cache, exact-capacity growth, no steady-state
//   bufferData / full-span bufferSubData);
// - stencil-clip drawClipped query-count + ambient state restoration checks
//   (including error and nested fallback paths);
// - renderer masked-clip frame: ambient state restored and mask VBO reused via
//   bufferSubData on later frames instead of per-shape bufferData realloc.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { createStencilClipStack } from '../../src/air-render/stencil-clip.mjs';
import { ClipShapeTableBuilder, writeRenderInstance } from '../../src/air-render/batch.mjs';
import { INSTANCE_STRIDE_BYTES, INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createMockGL2 } from './mock-gl.mjs';

const STRIDE_BYTES = INSTANCE_STRIDE_BYTES;
const STRIDE_FLOATS = INSTANCE_STRIDE_FLOATS;

function makeBoxes(count, seed = 0) {
  const data = new Float32Array(count * STRIDE_FLOATS);
  for (let i = 0; i < count; i += 1) {
    writeRenderInstance(data, i, {
      kind: RENDER_KIND.BOX,
      rect: [i * 10, seed, 8, 8],
      color: [0.25, 0.5, 0.75, 1],
    });
  }
  return data;
}

function setColor(source, instanceIndex, rgba) {
  const base = instanceIndex * STRIDE_FLOATS + 16; // aColor offset
  for (let i = 0; i < 4; i += 1) source[base + i] = rgba[i];
}

function wrapQueryCounters(gl) {
  const counts = { getParameter: 0, isEnabled: 0, activeTexture: 0 };
  const gp = gl.getParameter;
  gl.getParameter = (...args) => {
    counts.getParameter += 1;
    return gp(...args);
  };
  const ie = gl.isEnabled;
  gl.isEnabled = (...args) => {
    counts.isEnabled += 1;
    return ie(...args);
  };
  if (typeof gl.activeTexture === 'function') {
    const at = gl.activeTexture;
    gl.activeTexture = (...args) => {
      counts.activeTexture += 1;
      return at(...args);
    };
  }
  return counts;
}

function snapshotAmbient(gl) {
  return {
    colorMask: gl.state.colorMask.slice(),
    caps: [...gl.state.enabledCaps].sort((a, b) => a - b),
    scissor: gl.state.scissor ? gl.state.scissor.slice() : null,
    stencilMask: gl.state.stencilMask,
    stencilFunc: { ...gl.state.stencilFunc },
    stencilOp: { ...gl.state.stencilOp },
  };
}

function setAmbient(gl) {
  gl.enable(gl.DEPTH_TEST);
  gl.enable(gl.BLEND);
  gl.enable(gl.CULL_FACE);
  gl.colorMask(true, false, true, false);
  gl.scissor(3, 4, 50, 60);
  gl.enable(gl.SCISSOR_TEST);
  gl.stencilMask(0x55);
  gl.stencilFunc(0x0203, 3, 0xf0); // LEQUAL
  gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
  return snapshotAmbient(gl);
}

function makeClipShape() {
  return {
    kind: 'polygon',
    fillRule: 'nonzero',
    points: [[10, 10], [110, 10], [60, 110]],
  };
}

function buildClippedPlan() {
  const clipBuilder = new ClipShapeTableBuilder();
  const data = new Float32Array(STRIDE_FLOATS);
  writeRenderInstance(data, 0, {
    kind: RENDER_KIND.BOX,
    rect: [10, 10, 100, 100],
    color: [1, 0, 0, 1],
    resolvedClipPath: {
      type: 'polygon',
      fillRule: 'nonzero',
      points: [{ x: 10, y: 10 }, { x: 110, y: 10 }, { x: 60, y: 110 }],
    },
  }, undefined, clipBuilder);
  return {
    instances: data,
    count: 1,
    clipTable: clipBuilder.build(),
    batchesInfo: [{ firstInstance: 0, count: 1 }],
  };
}

test('M10 live renderer VBO is owned by gpu-uploader instance uploader: dirty-only uploads, zero steady-state bufferData', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 320, height: 240, dpr: 1, initialCapacity: 8 });
  try {
    assert.equal(r._instanceUploader.buffer, r.instanceBuffer, 'gpu-uploader instance uploader owns the renderer VBO handle');
    assert.equal(r._instanceUploader.stateCache, r._glStateCache, 'uploader shares the per-context GL state cache');
    assert.equal(r._instanceUploader.capacityInstances, 8);
    assert.equal(r._instanceUploader.byteLength, 8 * STRIDE_BYTES);
    assert.equal(r.instanceBufferBytes, 8 * STRIDE_BYTES, 'exact capacity bytes, no power-of-two rounding');

    const source = makeBoxes(4, 1);
    const plan = { instances: source, count: 4, batchesInfo: [{ firstInstance: 0, count: 4 }] };

    gl.clearCallLog();
    r.beginFrame({ clear: false });
    r.drawPlan(plan);
    const f1 = r.endFrame();
    assert.equal(gl.callsOf('bufferSubData').length, 1, 'first frame uploads the exact used span once');
    assert.equal(gl.callsOf('bufferSubData')[0][1], 0);
    assert.equal(gl.callsOf('bufferSubData')[0][2].byteLength, 4 * STRIDE_BYTES);
    assert.equal(gl.callsOf('bufferData').length, 0, 'steady-state frame issues no bufferData');
    assert.equal(f1.instanceUploadBytes, 4 * STRIDE_BYTES);
    assert.equal(f1.instanceUploadCalls, 1);

    // Idle redraw: no upload traffic at all.
    gl.clearCallLog();
    r.beginFrame({ clear: false });
    r.drawPlan(plan);
    const f2 = r.endFrame();
    assert.equal(gl.callsOf('bufferSubData').length, 0, 'unchanged frame issues no bufferSubData');
    assert.equal(gl.callsOf('bufferData').length, 0);
    assert.equal(f2.instanceUploadBytes, 0);
    assert.equal(r.instanceUploadStats.skippedUnchanged, 1);

    // One mutated instance → one narrow instance-aligned range, never full-span.
    setColor(source, 2, [0.9, 0.1, 0.2, 1]);
    gl.clearCallLog();
    r.beginFrame({ clear: false });
    r.drawPlan(plan);
    const f3 = r.endFrame();
    const subs = gl.callsOf('bufferSubData');
    assert.equal(subs.length, 1);
    assert.equal(subs[0][1], 2 * STRIDE_BYTES, 'dirty range starts at the changed instance');
    assert.equal(subs[0][2].byteLength, STRIDE_BYTES, 'only that instance is uploaded, not the used span');
    assert.equal(gl.callsOf('bufferData').length, 0);
    assert.equal(f3.instanceUploadBytes, STRIDE_BYTES);
    assert.equal(r.instanceUploadStats.lastRangeCount, 1);
    assert.equal(r.instanceUploadStats.lastBytesUploaded, STRIDE_BYTES);
    assert.equal(r.instanceUploadStats.skippedUnchanged, 1);
  } finally {
    r.dispose();
  }
});

test('M10 instance buffer growth retains the WebGLBuffer, grows to exact capacity, and later frames stay allocation-free', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 320, height: 240, dpr: 1, initialCapacity: 4 });
  try {
    const sourceA = makeBoxes(3, 1);
    r.beginFrame({ clear: false });
    r.drawPlan({ instances: sourceA, count: 3, batchesInfo: [{ firstInstance: 0, count: 3 }] });
    r.endFrame();
    assert.equal(r.instanceBufferBytes, 4 * STRIDE_BYTES);
    const handle = r.instanceBuffer;

    const grown = makeBoxes(10, 2);
    gl.clearCallLog();
    r.beginFrame({ clear: false });
    r.drawPlan({ instances: grown, count: 10, batchesInfo: [{ firstInstance: 0, count: 10 }] });
    const s1 = r.endFrame();
    const bds = gl.callsOf('bufferData');
    assert.equal(bds.length, 1, 'exactly one growth allocation');
    assert.equal(bds[0][1].byteLength, 10 * STRIDE_BYTES, 'exact 10-instance capacity, not power-of-two bytes');
    assert.equal(r.instanceBuffer, handle, 'same WebGLBuffer handle retained across growth');
    assert.equal(r.instanceBufferBytes, 10 * STRIDE_BYTES);
    assert.equal(r.instanceBuffer.byteLength, 10 * STRIDE_BYTES);
    assert.equal(s1.instanceBufferBytes, 10 * STRIDE_BYTES);
    assert.equal(r._instanceUploader.capacityInstances, 10);
    assert.equal(r.instanceUploadStats.growthReallocations, 1);
    assert.deepEqual(
      r.instanceBuffer.bytes.subarray(0, 10 * STRIDE_BYTES),
      new Uint8Array(grown.buffer, grown.byteOffset, 10 * STRIDE_BYTES),
      'GPU store matches the grown source byte-for-byte',
    );

    // Smaller frame: no shrink, no realloc, no upload when unchanged.
    gl.clearCallLog();
    r.beginFrame({ clear: false });
    r.drawPlan({ instances: grown, count: 5, batchesInfo: [{ firstInstance: 0, count: 5 }] });
    const s2 = r.endFrame();
    assert.equal(gl.callsOf('bufferData').length, 0, 'smaller frame never shrinks or reallocates');
    assert.equal(gl.callsOf('bufferSubData').length, 0, 'unchanged prefix uploads nothing');
    assert.equal(s2.instanceBufferBytes, 10 * STRIDE_BYTES);
    assert.equal(r.instanceUploadStats.growthReallocations, 1);

    // Growth is one-shot: steady-state edit on the grown buffer is a single
    // narrow bufferSubData, with zero bufferData.
    setColor(grown, 1, [0.5, 0.25, 0.125, 1]);
    gl.clearCallLog();
    r.beginFrame({ clear: false });
    r.drawPlan({ instances: grown, count: 10, batchesInfo: [{ firstInstance: 0, count: 10 }] });
    r.endFrame();
    const subs = gl.callsOf('bufferSubData');
    assert.equal(gl.callsOf('bufferData').length, 0);
    assert.equal(subs.length, 1);
    assert.equal(subs[0][1], STRIDE_BYTES);
    assert.equal(subs[0][2].byteLength, STRIDE_BYTES);
    assert.deepEqual(
      r.instanceBuffer.bytes.subarray(0, 10 * STRIDE_BYTES),
      new Uint8Array(grown.buffer, grown.byteOffset, 10 * STRIDE_BYTES),
      'GPU store matches source after steady-state dirty upload',
    );
  } finally {
    r.dispose();
  }
});

test('M10 failed flush keeps staged dirty ranges queued and the next upload retries them before diffing', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 200, height: 100, dpr: 1, initialCapacity: 4 });
  try {
    const source = makeBoxes(3, 1);
    assert.equal(r._uploadInstances(source, 3), 3 * STRIDE_BYTES, 'first upload stages and flushes all 3 instances');

    // Mutate instances 0 and 2 → two separate instance ranges. Make the second
    // bufferSubData call fail mid-flush so one range lands and one is requeued.
    setColor(source, 0, [0.9, 0.1, 0.2, 1]);
    setColor(source, 2, [0.1, 0.9, 0.2, 1]);
    const origSubData = gl.bufferSubData;
    let subCalls = 0;
    gl.bufferSubData = (...args) => {
      subCalls += 1;
      if (subCalls === 2) throw new Error('transient bufferSubData failure');
      return origSubData(...args);
    };
    assert.throws(() => r._uploadInstances(source, 3), /transient bufferSubData failure/);
    assert.equal(r._instanceUploader.pendingDirtyCount, 1, 'the single un-uploaded range stays queued in the uploader');
    const partial = r.instanceUploadStats;
    assert.equal(partial.bufferSubDataCalls, 2, 'first upload + the one range that landed before the throw');
    assert.equal(partial.bytesUploaded, 4 * STRIDE_BYTES);

    // Next upload retries the queued range first; the diff against staging is
    // then empty (staging already holds both new values), and the GPU store
    // ends byte-identical to the source.
    gl.bufferSubData = origSubData;
    const retriedBytes = r._uploadInstances(source, 3);
    assert.equal(retriedBytes, STRIDE_BYTES, 'only the previously failed range is retried');
    assert.equal(r._instanceUploader.pendingDirtyCount, 0);
    const after = r.instanceUploadStats;
    assert.equal(after.bufferSubDataCalls, 3);
    assert.equal(after.bytesUploaded, 5 * STRIDE_BYTES);
    assert.equal(after.lastRangeCount, 1);
    assert.equal(after.lastBytesUploaded, STRIDE_BYTES);
    const srcBytes = new Uint8Array(source.buffer, source.byteOffset, 3 * STRIDE_BYTES);
    assert.deepEqual(r.instanceBuffer.bytes.subarray(0, 3 * STRIDE_BYTES), srcBytes, 'GPU store matches source after retry');
  } finally {
    r.dispose();
  }
});

test('M10 drawClipped captures ambient GL state once (vs push+prepare+pop) and restores state byte-identically, including throws', () => {
  const shape = makeClipShape();
  const stubGeometry = () => {};

  // Legacy push → prepareForContentDraw → restore → pop.
  const legacyGl = createMockGL2();
  const legacyAmbient = setAmbient(legacyGl);
  const legacyStack = createStencilClipStack(legacyGl, { drawGeometry: stubGeometry });
  const legacyCounts = wrapQueryCounters(legacyGl);
  legacyStack.push(shape);
  const legacyDesc = legacyStack.prepareForContentDraw();
  legacyDesc.restore();
  legacyStack.pop();
  assert.deepEqual(snapshotAmbient(legacyGl), legacyAmbient, 'legacy sequence restores ambient state');
  assert.equal(legacyStack.getState().depth, 0);

  // Fast path drawClipped.
  const fastGl = createMockGL2();
  const fastAmbient = setAmbient(fastGl);
  const fastStack = createStencilClipStack(fastGl, { drawGeometry: stubGeometry });
  const fastCounts = wrapQueryCounters(fastGl);
  let contentObserved = null;
  const result = fastStack.drawClipped(shape, (descriptor) => {
    contentObserved = {
      stencilTest: fastGl.state.enabledCaps.has(fastGl.STENCIL_TEST),
      stencilFunc: { ...fastGl.state.stencilFunc },
      stencilMask: fastGl.state.stencilMask,
      colorMask: fastGl.state.colorMask.slice(),
      descriptorFunc: descriptor.stencilFunc,
      descriptorMask: descriptor.mask,
    };
  });
  const legacyQueries = legacyCounts.getParameter + legacyCounts.isEnabled;
  const fastQueries = fastCounts.getParameter + fastCounts.isEnabled;
  assert.ok(legacyQueries > 0 && fastQueries > 0, 'query counters observed capture traffic');
  assert.ok(fastQueries * 2 <= legacyQueries,
    `drawClipped uses at most half the GL state queries (fast=${fastQueries}, legacy=${legacyQueries})`);
  assert.equal(result.mode, 'stencil');
  assert.equal(result.depth, 1);
  assert.equal(result.bit, 1);
  assert.equal(fastStack.getState().depth, 0, 'stack balanced after drawClipped');
  assert.equal(fastStack.getActiveMask(), 0);
  assert.deepEqual(snapshotAmbient(fastGl), fastAmbient, 'drawClipped restores ambient GL state byte-identically');
  assert.ok(contentObserved, 'content callback ran');
  assert.equal(contentObserved.stencilTest, true, 'content runs under STENCIL_TEST');
  assert.equal(contentObserved.stencilFunc.func, fastGl.EQUAL, 'content tests EQUAL against the active mask');
  assert.equal(contentObserved.stencilFunc.ref, 1);
  assert.equal(contentObserved.stencilFunc.mask, 1);
  assert.equal(contentObserved.stencilMask, 0, 'content never mutates stencil');
  assert.deepEqual(contentObserved.colorMask, fastAmbient.colorMask, 'content overlay leaves ambient colorMask intact');
  assert.equal(contentObserved.descriptorFunc, fastGl.EQUAL);
  assert.equal(contentObserved.descriptorMask, 1);

  // Throwing content unwinds the stack and restores ambient state.
  const throwGl = createMockGL2();
  const throwAmbient = setAmbient(throwGl);
  const throwStack = createStencilClipStack(throwGl, { drawGeometry: stubGeometry });
  assert.throws(() => throwStack.drawClipped(shape, () => { throw new Error('boom'); }), /boom/);
  assert.equal(throwStack.getState().depth, 0, 'throw leaves no stack frame');
  assert.equal(throwStack.getActiveMask(), 0);
  assert.deepEqual(snapshotAmbient(throwGl), throwAmbient, 'throw restores ambient GL state byte-identically');

  // Nested drawClipped falls back to the push/pop sequence and restores the
  // parent content overlay state.
  const nestedGl = createMockGL2();
  const nestedAmbient = setAmbient(nestedGl);
  const nestedStack = createStencilClipStack(nestedGl, { drawGeometry: stubGeometry });
  nestedStack.push(shape);
  const parentDesc = nestedStack.prepareForContentDraw();
  const parentState = snapshotAmbient(nestedGl);
  const nestedResult = nestedStack.drawClipped({ kind: 'rect', rect: [20, 20, 40, 40] }, () => {});
  assert.equal(nestedResult.mode, 'stencil');
  assert.equal(nestedResult.bit, 2, 'nested level owns the next stencil bit');
  assert.equal(nestedStack.getState().depth, 1, 'parent frame remains');
  assert.deepEqual(snapshotAmbient(nestedGl), parentState, 'nested fallback restores parent content state');
  parentDesc.restore();
  nestedStack.pop();
  assert.equal(nestedStack.getState().depth, 0);
  assert.deepEqual(snapshotAmbient(nestedGl), nestedAmbient, 'final pop restores ambient state');
});

test('M10 renderer clipped draw restores ambient stencil/color state and reuses the mask geometry VBO across frames', () => {
  const gl = createMockGL2();
  const ambient = setAmbient(gl);
  // M500: the builtin shader resolves clip coverage per pixel and skips the
  // stencil pass, so pin the stencil fallback with a custom program to keep
  // exercising the mask geometry VBO this test owns.
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1, program: gl.createProgram() });
  try {
    const plan = buildClippedPlan();

    gl.clearCallLog();
    r.beginFrame({ clear: false });
    r.drawPlan(plan);
    r.endFrame();
    assert.deepEqual(snapshotAmbient(gl), ambient, 'clipped frame restores ambient stencil/color/scissor state');
    assert.ok(r._stencilClipOwned, 'custom program initializes the stencil mask VBO ownership record');
    const maskBuffer = r._stencilClipOwned.buffer;
    assert.equal(r.instanceUploadStats.lastBytesUploaded, STRIDE_BYTES, 'first frame uploads the single clipped instance');
    const frame1BufferData = gl.callsOf('bufferData');
    assert.ok(frame1BufferData.length >= 1, 'first clipped frame allocates the mask VBO');
    for (const call of frame1BufferData) {
      assert.equal(call[0], gl.ARRAY_BUFFER);
      assert.ok(call[1] && typeof call[1].byteLength === 'number', 'mask VBO is allocated from vertex data');
    }

    // Frame 2: identical clip → the retained mask VBO is refreshed with
    // bufferSubData (clear bbox + shape + pop clear = 3 calls), never bufferData.
    gl.clearCallLog();
    r.beginFrame({ clear: false });
    r.drawPlan(plan);
    const f2 = r.endFrame();
    assert.equal(gl.callsOf('bufferData').length, 0, 'steady-state clipped frame issues no bufferData reallocation');
    assert.equal(gl.callsOf('bufferSubData').length, 3, 'three mask geometry writes reuse the retained VBO');
    assert.equal(f2.instanceUploadBytes, 0, 'unchanged instance data is not re-uploaded');
    assert.deepEqual(snapshotAmbient(gl), ambient, 'second clipped frame also restores ambient state');
    assert.equal(r._stencilClipOwned.buffer, maskBuffer, 'mask VBO handle retained');
  } finally {
    r.dispose();
  }
});
