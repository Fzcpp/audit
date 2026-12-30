// M376: render-plan-kernel accepts unified core ABI v4 (caps 0x7ffe) as
// v3-or-better while keeping v1/v2/v3 validation unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  AIR_CORE_ABI_VERSION,
  AIR_CORE_ABI_VERSION_V3,
  AIR_CORE_ABI_VERSION_V4,
  AIR_CORE_CAPABILITY,
  AIR_CORE_KNOWN_CAPABILITIES,
  AIR_CORE_KNOWN_CAPABILITIES_V3,
  AIR_CORE_KNOWN_CAPABILITIES_V4,
  AIR_CORE_SUPPORTED_ABI_VERSIONS,
  RENDER_PLAN_KERNEL_ERROR,
  RenderPlanKernelError,
  createRenderPlanKernel,
} from '../../src/air-runtime/render-plan-kernel.mjs';

const WASM_PATH = fileURLToPath(new URL('../../crates/audit-render-plan-kernel/dist/audit_render_plan_kernel.wasm', import.meta.url));
const WASM_MODULE = new WebAssembly.Module(new Uint8Array(readFileSync(WASM_PATH)));

function splitInstanceExports(instance = new WebAssembly.Instance(WASM_MODULE, {})) {
  const funcs = {};
  for (const key of Object.keys(instance.exports)) {
    if (key === 'memory') continue;
    funcs[key] = instance.exports[key];
  }
  return { funcs, memory: instance.exports.memory };
}

function unifiedExports(split, options = {}) {
  const abi = options.abi === undefined ? AIR_CORE_ABI_VERSION : options.abi;
  const caps = options.caps === undefined ? (AIR_CORE_CAPABILITY.RENDER | AIR_CORE_CAPABILITY.SHARED_MEMORY) : options.caps;
  const out = { ...split.funcs };
  out.air_core_abi_version = () => abi;
  out.air_core_capabilities = () => caps;
  return out;
}

function expectKernelError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof RenderPlanKernelError, `expected RenderPlanKernelError(${code}), got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.code, code, `error code ${err.code} != ${code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `extra check failed for ${code}: ${err.message}`);
    return true;
  });
}

test('M376 render-plan-kernel accepts core ABI v4 with caps 0x7ffe', () => {
  assert.equal(AIR_CORE_ABI_VERSION_V4, 4);
  assert.equal(AIR_CORE_KNOWN_CAPABILITIES_V4, 0x7ffe);
  assert.deepEqual([...AIR_CORE_SUPPORTED_ABI_VERSIONS], [1, 2, 3, 4]);
  assert.equal(AIR_CORE_KNOWN_CAPABILITIES, 0xffe);
  assert.equal(AIR_CORE_KNOWN_CAPABILITIES_V3, 0x1ffe);
  assert.equal(AIR_CORE_ABI_VERSION_V3, 3);

  const split = splitInstanceExports();
  const kernel = createRenderPlanKernel({
    exports: unifiedExports(split, { abi: 4, caps: 0x7ffe }),
    memory: split.memory,
  });
  assert.equal(kernel.coreAbiVersion, 4);
  assert.equal(kernel.capabilities, 0x7ffe);
  assert.equal(kernel.handoffAvailable, false);
  kernel.dispose();

  // v3 unchanged: 0x1ffe accepted, 0x7ffe rejected as unknown bits.
  const v3 = createRenderPlanKernel({
    exports: unifiedExports(split, { abi: 3, caps: 0x1ffe }),
    memory: split.memory,
  });
  assert.equal(v3.coreAbiVersion, 3);
  assert.equal(v3.capabilities, 0x1ffe);
  v3.dispose();
  expectKernelError(
    () => createRenderPlanKernel({ exports: unifiedExports(split, { abi: 3, caps: 0x7ffe }), memory: split.memory }),
    RENDER_PLAN_KERNEL_ERROR.CAPABILITIES_INVALID,
    (err) => err.reason === 'unknown-bits' && err.unknownBits === 0x6000,
  );
  // v4 rejects bits above 0x7ffe.
  expectKernelError(
    () => createRenderPlanKernel({ exports: unifiedExports(split, { abi: 4, caps: 0xfffe }), memory: split.memory }),
    RENDER_PLAN_KERNEL_ERROR.CAPABILITIES_INVALID,
    (err) => err.reason === 'unknown-bits' && err.unknownBits === 0x8000,
  );
  // v4 without the render namespace bit fails closed.
  expectKernelError(
    () => createRenderPlanKernel({ exports: unifiedExports(split, { abi: 4, caps: 0x7ffe & ~AIR_CORE_CAPABILITY.RENDER }), memory: split.memory }),
    RENDER_PLAN_KERNEL_ERROR.CAPABILITY_UNSUPPORTED,
  );
  // v5 stays rejected.
  expectKernelError(
    () => createRenderPlanKernel({ exports: unifiedExports(split, { abi: 5, caps: 0x7ffe }), memory: split.memory }),
    RENDER_PLAN_KERNEL_ERROR.CORE_ABI_VERSION_MISMATCH,
    (err) => err.abiVersion === 5,
  );
});
