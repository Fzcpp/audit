// M10: verifies the live air-render renderer is wired through gpu-uploader's
// createInstanceBufferUploader (buffer-uploader.mjs) rather than a private
// mirror/merge loop: shared state cache, same buffer handle across growth,
// dirty-range stats, and no per-frame bufferData.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { writeRenderInstance } from '../../src/air-render/batch.mjs';
import { INSTANCE_STRIDE_BYTES, INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createMockGL2 } from '../air-render/mock-gl.mjs';

const STRIDE_BYTES = INSTANCE_STRIDE_BYTES;
const STRIDE_FLOATS = INSTANCE_STRIDE_FLOATS;

function boxes(count) {
  const data = new Float32Array(count * STRIDE_FLOATS);
  for (let i = 0; i < count; i += 1) {
    writeRenderInstance(data, i, {
      kind: RENDER_KIND.BOX,
      rect: [i * 4, i * 2, 16, 12],
      color: [0.1, 0.2, 0.3, 1],
    });
  }
  return data;
}

test('renderer instance VBO is owned by gpu-uploader createInstanceBufferUploader (API surface + shared state cache + handle retention)', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 200, height: 100, dpr: 1, initialCapacity: 4 });
  try {
    const uploader = r._instanceUploader;
    for (const method of ['markDirtyRanges', 'writeInstance', 'writeBytes', 'grow', 'flushUploads', 'snapshot']) {
      assert.equal(typeof uploader[method], 'function', `renderer uploader exposes ${method}()`);
    }
    assert.equal(uploader.buffer, r.instanceBuffer, 'uploader drives the renderer WebGLBuffer handle');
    assert.equal(uploader.stateCache, r._glStateCache, 'uploader shares the renderer per-context state cache');
    assert.equal(uploader.strideBytes, STRIDE_BYTES);
    assert.equal(uploader.capacityInstances, 4);
    assert.equal(uploader.snapshot().bufferDataCalls, 1, 'initial allocation performed once by the uploader');

    const source = boxes(3);
    r.beginFrame({ clear: false });
    r.drawPlan({ instances: source, count: 3, batchesInfo: [{ firstInstance: 0, count: 3 }] });
    r.endFrame();
    assert.equal(uploader.snapshot().bufferSubDataCalls, 1);
    assert.equal(uploader.snapshot().bufferSubDataBytes, 3 * STRIDE_BYTES);

    // Steady-state redraw: no extra bufferSubData/bufferData.
    r.beginFrame({ clear: false });
    r.drawPlan({ instances: source, count: 3, batchesInfo: [{ firstInstance: 0, count: 3 }] });
    r.endFrame();
    assert.equal(uploader.snapshot().bufferSubDataCalls, 1);
    assert.equal(uploader.snapshot().bufferDataCalls, 1);

    // Growth reuses the same WebGLBuffer handle and reports one growth event.
    const grown = boxes(9);
    const handle = r.instanceBuffer;
    r.beginFrame({ clear: false });
    r.drawPlan({ instances: grown, count: 9, batchesInfo: [{ firstInstance: 0, count: 9 }] });
    r.endFrame();
    assert.equal(r.instanceBuffer, handle, 'growth keeps the same buffer handle');
    assert.equal(uploader.snapshot().growthEvents, 1);
    assert.equal(uploader.snapshot().capacityInstances, 9);
    assert.equal(uploader.byteLength, 9 * STRIDE_BYTES, 'exact growth, no power-of-two bytes');
    assert.equal(r.instanceUploadStats.growthReallocations, 1);
  } finally {
    r.dispose();
  }
});
