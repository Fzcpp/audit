// M254/M437: the legacy render-plan kernel handle / bridge handoff path
// (invokeRenderPlanKernelFromSegments, buildFromSegments, RenderPlanBridge)
// was retired with the standalone render-plan kernel module. The runtime keeps
// only the render-plan core adapter path; this file guards the removal.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RUNTIME_EXPORTS,
  RuntimeRenderPlanKernelError,
  createAirRuntime,
} from '../../src/air-runtime/runtime.mjs';

function makeRuntime(extra = {}) {
  return createAirRuntime({
    renderPlanMode: 'js',
    styleResolver: { styleOf: () => null },
    layoutEngine: { layoutTree: () => ({ nodes: new Map(), pseudos: new Map(), sticky: new Map() }) },
    viewport: { width: 100, height: 100, dpr: 1 },
    now: () => 0,
    ...extra,
  });
}

test('M437 legacy render-plan kernel handoff surface is removed from the runtime', () => {
  assert.equal(typeof RUNTIME_EXPORTS.createAirRuntime, 'function');
  const runtime = makeRuntime();
  try {
    assert.equal(runtime.renderPlanKernel, null);
    assert.equal('invokeRenderPlanKernel' in runtime, false, 'legacy kernel invoke removed');
    assert.equal('invokeRenderPlanKernelFromSegments' in runtime, false, 'legacy segment handoff removed');
    assert.equal('renderPlanBridge' in runtime, false);
  } finally {
    runtime.stop();
  }
  // Runtime-local kernel errors keep the RenderPlanKernelError name/code contract.
  const error = new RuntimeRenderPlanKernelError('x', 'CODE');
  assert.equal(error.name, 'RenderPlanKernelError');
  assert.equal(error.code, 'CODE');
});
