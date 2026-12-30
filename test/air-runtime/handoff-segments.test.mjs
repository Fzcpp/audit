// M254: air-runtime bridge paths for Core ABI v3 handoff segments.
//
// Uses only air-runtime + air-kernel-core (the air-runtime source-scan
// allowlist) with a standalone render kernel wasm wrapped in mock abi 2/3/4
// core probes:
//   - render-plan-kernel.mjs: abi 3 profile constants (0x1ffe known mask,
//     CAP_ARENA_HANDOFF 0x1000) and abi 4 (0x7ffe known mask, M376), kernel
//     handoff surface gated on the three set_*_from_segment exports,
//     buildFromSegments/setters pass-through, typed fail-closed on v2 /
//     capability-less / bridge-mode kernels;
//   - runtime.mjs: invokeRenderPlanKernelFromSegments routes kernel handles and
//     bare bridges, and fails closed (KERNEL_UNAVAILABLE) otherwise.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  AIR_CORE_ABI_VERSION,
  AIR_CORE_ABI_VERSION_V3,
  AIR_CORE_ABI_VERSION_V4,
  AIR_CORE_CAPABILITY,
  AIR_CORE_CAPABILITY_ARENA_HANDOFF,
  AIR_CORE_KNOWN_CAPABILITIES,
  AIR_CORE_KNOWN_CAPABILITIES_V3,
  AIR_CORE_KNOWN_CAPABILITIES_V4,
  AIR_CORE_SUPPORTED_ABI_VERSIONS,
  RENDER_PLAN_KERNEL_ERROR,
  createRenderPlanKernel,
  resolveRenderPlanKernel,
} from '../../src/air-runtime/render-plan-kernel.mjs';
import {
  RUNTIME_EXPORTS,
  RuntimeRenderPlanKernelError,
  createAirRuntime,
} from '../../src/air-runtime/runtime.mjs';
import {
  CORE_CAP_V3,
  CORE_KNOWN_MASK_V3,
  CORE_KNOWN_MASK_V4,
} from '../../src/air-kernel-core/capability-router.mjs';

const RENDER_WASM_URL = new URL('../../crates/audit-render-plan-kernel/dist/audit_render_plan_kernel.wasm', import.meta.url);

function splitRenderExports() {
  const bytes = readFileSync(RENDER_WASM_URL);
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  const funcs = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') funcs[key] = instance.exports[key];
  }
  return { funcs, memory: instance.exports.memory };
}

/**
 * Wrap the standalone render kernel exports in mock unified-core probes and
 * optional handoff export stubs.
 */
function mockCore(split, options = {}) {
  const abi = options.abi === undefined ? 3 : options.abi;
  const caps = options.caps === undefined ? CORE_KNOWN_MASK_V3 : options.caps;
  const exportsObj = {
    ...split.funcs,
    memory: split.memory,
    air_core_abi_version: options.abiFn || (() => abi),
    air_core_capabilities: options.capsFn || (() => caps),
  };
  if (options.handoff) {
    exportsObj.air_render_set_styles_from_segment = options.setStyles || (() => 0);
    exportsObj.air_render_set_side_tables_from_segment = options.setSideTables || (() => 0);
    exportsObj.air_render_set_tree_from_segments = options.setTree || (() => 0);
  }
  return { exports: exportsObj, memory: split.memory };
}

function expectKernelError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof Error && err.name === 'RenderPlanKernelError', `expected RenderPlanKernelError(${code}), got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.code, code, `error code ${err.code} != ${code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `extra check failed for ${code}: ${err.message}`);
    return true;
  });
}

function expectBridgeCode(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof Error && err.name === 'RenderPlanBridgeError', `expected RenderPlanBridgeError(${code}), got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.code, code, `error code ${err.code} != ${code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `extra check failed for ${code}: ${err.message}`);
    return true;
  });
}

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

test('M254 render-plan kernel: abi 3 profile constants and handoff surface gated on exports/capability', () => {
  assert.equal(AIR_CORE_ABI_VERSION, 2);
  assert.equal(AIR_CORE_ABI_VERSION_V3, 3);
  assert.equal(AIR_CORE_ABI_VERSION_V4, 4);
  assert.deepEqual([...AIR_CORE_SUPPORTED_ABI_VERSIONS], [1, 2, 3, 4]);
  assert.equal(AIR_CORE_KNOWN_CAPABILITIES, 0xffe);
  assert.equal(AIR_CORE_KNOWN_CAPABILITIES_V3, 0x1ffe);
  assert.equal(AIR_CORE_KNOWN_CAPABILITIES_V4, 0x7ffe);
  assert.equal(CORE_KNOWN_MASK_V3, 0x1ffe);
  assert.equal(CORE_KNOWN_MASK_V4, 0x7ffe);
  assert.equal(CORE_CAP_V3.ARENA_HANDOFF, 0x1000);
  assert.equal(AIR_CORE_CAPABILITY_ARENA_HANDOFF, 0x1000);
  assert.ok((AIR_CORE_CAPABILITY.RENDER & 0x1ffe) !== 0);

  const split = splitRenderExports();

  // abi 3 + 0x1ffe + handoff exports: full handoff surface.
  const core = mockCore(split, { abi: 3, caps: 0x1ffe, handoff: true });
  const kernel = createRenderPlanKernel({ core });
  assert.equal(kernel.mode, 'unified-core');
  assert.equal(kernel.coreAbiVersion, 3);
  assert.equal(kernel.capabilities, 0x1ffe);
  assert.equal(kernel.handoffAvailable, true);
  assert.equal(typeof kernel.buildFromSegments, 'function');
  assert.equal(typeof kernel.setStylesFromSegment, 'function');
  assert.equal(typeof kernel.setSideTablesFromSegment, 'function');
  assert.equal(typeof kernel.setTreeFromSegments, 'function');

  // Setters delegate to the kernel exports (stub returns 0).
  assert.deepEqual({ ...kernel.setTreeFromSegments(11, 12) }, {
    ok: true, status: 0, nodesSegmentId: 11, childrenSegmentId: 12,
  });
  assert.deepEqual({ ...kernel.setStylesFromSegment(1) }, { ok: true, status: 0, segmentId: 1 });
  assert.deepEqual({ ...kernel.setSideTablesFromSegment(2) }, { ok: true, status: 0, segmentId: 2 });

  // buildFromSegments routes the segment setters then builds (empty stub state).
  const built = kernel.buildFromSegments({ viewport: { width: 40, height: 30 }, tables: {} }, {
    stylesSegmentId: 1, sideTablesSegmentId: 2, nodesSegmentId: 11, childrenSegmentId: 12,
  });
  assert.equal(built.ok, true);
  assert.equal(built.itemCount, 0);
  assert.equal(built.planVersion, 1);

  // A rejecting handoff export surfaces HANDOFF_REJECTED with the protocol error.
  const rejecting = createRenderPlanKernel({
    core: mockCore(split, { abi: 3, caps: 0x1ffe, handoff: true, setStyles: () => 2 }),
  });
  expectBridgeCode(
    () => rejecting.setStylesFromSegment(1),
    'HANDOFF_REJECTED',
    (err) => err.status === 2 && err.stage === 'set_styles_from_segment',
  );
  rejecting.dispose();

  // abi 3 + 0x1ffe but missing handoff exports -> handoff surface unavailable.
  const noExports = createRenderPlanKernel({ core: mockCore(split, { abi: 3, caps: 0x1ffe }) });
  assert.equal(noExports.handoffAvailable, false);
  expectBridgeCode(
    () => noExports.buildFromSegments({ viewport: { width: 10, height: 10 }, tables: {} }, {
      stylesSegmentId: 1, nodesSegmentId: 2, childrenSegmentId: 3,
    }),
    'HANDOFF_UNAVAILABLE',
    (err) => err.requiredExports.length === 3,
  );
  expectBridgeCode(() => noExports.setStylesFromSegment(1), 'HANDOFF_UNAVAILABLE');
  noExports.dispose();

  // abi 3 mask without CAP_ARENA_HANDOFF -> valid core, handoff unavailable.
  const noCap = createRenderPlanKernel({ core: mockCore(split, { abi: 3, caps: 0xffe, handoff: true }) });
  assert.equal(noCap.coreAbiVersion, 3);
  assert.equal(noCap.capabilities, 0xffe);
  assert.equal(noCap.handoffAvailable, false);
  expectBridgeCode(
    () => noCap.setTreeFromSegments(1, 2),
    'HANDOFF_UNAVAILABLE',
    (err) => err.requiredCapability === 0x1000,
  );
  noCap.dispose();

  // abi 2 core: handoff unavailable; staged build still works.
  const v2Kernel = createRenderPlanKernel({ core: mockCore(split, { abi: 2, caps: 0xffe, handoff: true }) });
  assert.equal(v2Kernel.coreAbiVersion, 2);
  assert.equal(v2Kernel.capabilities, 0xffe);
  assert.equal(v2Kernel.handoffAvailable, false);
  expectBridgeCode(
    () => v2Kernel.buildFromSegments({ viewport: { width: 10, height: 10 }, tables: {} }, {
      stylesSegmentId: 1, nodesSegmentId: 2, childrenSegmentId: 3,
    }),
    'HANDOFF_UNAVAILABLE',
    (err) => err.coreAbiVersion === 2,
  );
  assert.equal(v2Kernel.build({ viewport: { width: 10, height: 10 }, tables: {} }).itemCount, 0);
  v2Kernel.dispose();

  // abi 3 unknown capability bit rejected.
  expectKernelError(
    () => createRenderPlanKernel({ core: mockCore(split, { abi: 3, caps: 0x1ffe | (1 << 20) }) }),
    RENDER_PLAN_KERNEL_ERROR.CAPABILITIES_INVALID,
  );
  // Core ABI v4 (M376) is accepted with its 0x7ffe known mask; the handoff
  // surface stays gated on CAP_ARENA_HANDOFF + the three set_*_from_segment exports.
  const v4Kernel = createRenderPlanKernel({ core: mockCore(split, { abi: 4, caps: 0x7ffe, handoff: true }) });
  assert.equal(v4Kernel.coreAbiVersion, 4);
  assert.equal(v4Kernel.capabilities, 0x7ffe);
  assert.equal(v4Kernel.handoffAvailable, true);
  assert.deepEqual({ ...v4Kernel.setTreeFromSegments(11, 12) }, {
    ok: true, status: 0, nodesSegmentId: 11, childrenSegmentId: 12,
  });
  v4Kernel.dispose();
  // v4 without CAP_ARENA_HANDOFF -> valid core, handoff unavailable.
  const v4NoCap = createRenderPlanKernel({ core: mockCore(split, { abi: 4, caps: 0x6ffe, handoff: true }) });
  assert.equal(v4NoCap.coreAbiVersion, 4);
  assert.equal(v4NoCap.capabilities, 0x6ffe);
  assert.equal(v4NoCap.handoffAvailable, false);
  expectBridgeCode(
    () => v4NoCap.setStylesFromSegment(1),
    'HANDOFF_UNAVAILABLE',
    (err) => err.requiredCapability === 0x1000,
  );
  v4NoCap.dispose();
  // v4 rejects bits above 0x7ffe; v5 stays rejected as unsupported.
  expectKernelError(
    () => createRenderPlanKernel({ core: mockCore(split, { abi: 4, caps: 0x7ffe | 0x8000 }) }),
    RENDER_PLAN_KERNEL_ERROR.CAPABILITIES_INVALID,
  );
  expectKernelError(
    () => createRenderPlanKernel({ core: mockCore(split, { abi: 5 }) }),
    RENDER_PLAN_KERNEL_ERROR.CORE_ABI_VERSION_MISMATCH,
    (err) => err.abiVersion === 5,
  );
  // abi 3 caps with only handoff feature bit but no RENDER bit still rejected.
  expectKernelError(
    () => createRenderPlanKernel({ core: mockCore(split, { abi: 3, caps: 0x1000 }) }),
    RENDER_PLAN_KERNEL_ERROR.CAPABILITY_UNSUPPORTED,
  );
});

test('M254 render-plan kernel: bridge-mode and bare-bridge handoff gating', () => {
  const split = splitRenderExports();

  // Resolved kernel disposes cleanly after a segment-driven session.
  const kernel = resolveRenderPlanKernel({ core: mockCore(split, { abi: 3, caps: 0x1ffe, handoff: true }) });
  assert.equal(kernel.handoffAvailable, true);
  assert.equal(kernel.buildFromSegments({ viewport: { width: 10, height: 10 }, tables: {} }, {
    stylesSegmentId: 1, nodesSegmentId: 2, childrenSegmentId: 3,
  }).ok, true);
  assert.equal(kernel.dispose(), true);
  expectKernelError(
    () => kernel.buildFromSegments({ viewport: { width: 10, height: 10 }, tables: {} }, {}),
    RENDER_PLAN_KERNEL_ERROR.DISPOSED,
  );
  expectKernelError(() => kernel.setStylesFromSegment(1), RENDER_PLAN_KERNEL_ERROR.DISPOSED);

  // Bridge-mode kernel with a bridge that implements handoff methods.
  const bridgeCalls = [];
  const handoffBridge = {
    build: () => ({ ok: true, itemCount: 0 }),
    buildFromSegments(input, segments) {
      bridgeCalls.push({ input, segments });
      return { ok: true, via: 'bridge', segments };
    },
    setStylesFromSegment(id) { bridgeCalls.push({ styles: id }); return { ok: true, styles: id }; },
    setSideTablesFromSegment(id) { return { ok: true, sideTables: id }; },
    setTreeFromSegments(nodes, children) { return { ok: true, nodes, children }; },
    get handoffAvailable() { return true; },
  };
  const bridgeKernel = createRenderPlanKernel({ bridge: handoffBridge });
  assert.equal(bridgeKernel.mode, 'bridge');
  assert.equal(bridgeKernel.handoffAvailable, true);
  const segments = { stylesSegmentId: 1, nodesSegmentId: 2, childrenSegmentId: 3 };
  const routed = bridgeKernel.buildFromSegments({ viewport: { width: 1, height: 1 }, tables: {} }, segments);
  assert.equal(routed.via, 'bridge');
  assert.deepEqual({ ...routed.segments }, segments);
  assert.equal(bridgeCalls.length, 1);
  assert.deepEqual({ ...bridgeKernel.setStylesFromSegment(9) }, { ok: true, styles: 9 });
  assert.equal(bridgeKernel.dispose(), false, 'non-owned bridges are not disposed');

  // Bare bridge without segment methods fails closed with KERNEL_UNAVAILABLE.
  const bareBridge = createRenderPlanKernel({ bridge: { build: () => ({ itemCount: 0 }) } });
  assert.equal(bareBridge.handoffAvailable, false);
  expectKernelError(
    () => bareBridge.buildFromSegments({ viewport: { width: 10, height: 10 }, tables: {} }, {}),
    RENDER_PLAN_KERNEL_ERROR.KERNEL_UNAVAILABLE,
    (err) => err.method === 'buildFromSegments',
  );
  expectKernelError(() => bareBridge.setStylesFromSegment(1), RENDER_PLAN_KERNEL_ERROR.KERNEL_UNAVAILABLE);
  expectKernelError(() => bareBridge.setSideTablesFromSegment(1), RENDER_PLAN_KERNEL_ERROR.KERNEL_UNAVAILABLE);
  expectKernelError(() => bareBridge.setTreeFromSegments(1, 2), RENDER_PLAN_KERNEL_ERROR.KERNEL_UNAVAILABLE);
});

test('M254 runtime: invokeRenderPlanKernelFromSegments routes kernel/bridge handoff and fails closed', () => {
  assert.equal(typeof RUNTIME_EXPORTS.createAirRuntime, 'function');

  // No kernel configured -> KERNEL_UNAVAILABLE.
  const bareRuntime = makeRuntime();
  assert.equal(bareRuntime.renderPlanKernel, null);
  assert.equal(typeof bareRuntime.invokeRenderPlanKernelFromSegments, 'function');
  expectKernelError(
    () => bareRuntime.invokeRenderPlanKernelFromSegments({ viewport: { width: 10, height: 10 }, tables: {} }, {}),
    RENDER_PLAN_KERNEL_ERROR.KERNEL_UNAVAILABLE,
  );
  bareRuntime.stop();

  // Kernel handle: runtime routes input + segments to kernel.buildFromSegments.
  const seen = [];
  const fakeKernel = {
    invoke: () => ({ itemCount: 0, mode: 'stub-invoke' }),
    build: () => ({ itemCount: 0 }),
    buildFromSegments(input, segments) {
      seen.push({ input, segments });
      return { ok: true, itemCount: 7, segments };
    },
  };
  const runtime = makeRuntime({ renderPlanKernel: fakeKernel });
  assert.equal(runtime.renderPlanKernel, fakeKernel);
  const input = { viewport: { width: 20, height: 10 }, tables: {} };
  const segments = { stylesSegmentId: 1, nodesSegmentId: 2, childrenSegmentId: 3 };
  const out = runtime.invokeRenderPlanKernelFromSegments(input, segments);
  assert.equal(out.itemCount, 7);
  assert.equal(out.segments, segments);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].input, input);
  assert.equal(seen[0].segments, segments);
  runtime.stop();

  // Kernel handle without buildFromSegments fails closed.
  const noSegKernel = { invoke: () => ({ itemCount: 0 }), build: () => ({ itemCount: 0 }) };
  const runtimeNoSeg = makeRuntime({ renderPlanKernel: noSegKernel });
  expectKernelError(
    () => runtimeNoSeg.invokeRenderPlanKernelFromSegments(input, segments),
    RENDER_PLAN_KERNEL_ERROR.KERNEL_UNAVAILABLE,
  );
  runtimeNoSeg.stop();

  // Bare bridge injection wraps into the runtime bridge kernel and routes.
  const bridgeCalls = [];
  const handoffBridge = {
    build: () => ({ itemCount: 0 }),
    buildFromSegments(bridgeInput, bridgeSegments) {
      bridgeCalls.push({ bridgeInput, bridgeSegments });
      return { ok: true, via: 'bridge', itemCount: 0 };
    },
    get handoffAvailable() { return true; },
    get abiVersion() { return 3; },
  };
  const runtimeBridge = makeRuntime({ renderPlanBridge: handoffBridge });
  assert.equal(runtimeBridge.renderPlanKernel.mode, 'bridge');
  assert.equal(runtimeBridge.renderPlanKernel.handoffAvailable, true);
  assert.equal(typeof runtimeBridge.renderPlanKernel.buildFromSegments, 'function');
  const bridgeOut = runtimeBridge.invokeRenderPlanKernelFromSegments(input, segments);
  assert.equal(bridgeOut.via, 'bridge');
  assert.equal(bridgeCalls.length, 1);
  assert.equal(bridgeCalls[0].bridgeInput, input);
  assert.equal(bridgeCalls[0].bridgeSegments, segments);
  runtimeBridge.stop();

  // Bare bridge without segment methods: typed runtime error.
  const runtimeBareBridge = makeRuntime({ renderPlanBridge: { build: () => ({ itemCount: 0 }) } });
  assert.equal(runtimeBareBridge.renderPlanKernel.handoffAvailable, false);
  expectKernelError(
    () => runtimeBareBridge.invokeRenderPlanKernelFromSegments(input, segments),
    RENDER_PLAN_KERNEL_ERROR.KERNEL_UNAVAILABLE,
  );
  runtimeBareBridge.stop();

  // Disposing the injected kernel removes the handoff route.
  const split = splitRenderExports();
  const kernel = createRenderPlanKernel({ core: mockCore(split, { abi: 3, caps: 0x1ffe, handoff: true }) });
  const runtimeDispose = makeRuntime({ renderPlanKernel: kernel });
  assert.equal(runtimeDispose.invokeRenderPlanKernelFromSegments(input, segments).ok, true);
  assert.equal(runtimeDispose.disposeRenderPlanKernel(), true);
  expectKernelError(
    () => runtimeDispose.invokeRenderPlanKernelFromSegments(input, segments),
    RENDER_PLAN_KERNEL_ERROR.KERNEL_UNAVAILABLE,
  );
  runtimeDispose.stop();

  // v2 core kernel: handoff unavailable, runtime call fails closed.
  const v2Kernel = createRenderPlanKernel({ core: mockCore(split, { abi: 2, caps: 0xffe }) });
  const runtimeV2 = makeRuntime({ renderPlanKernel: v2Kernel });
  assert.equal(runtimeV2.renderPlanKernel.handoffAvailable, false);
  expectBridgeCode(
    () => runtimeV2.invokeRenderPlanKernelFromSegments(input, segments),
    'HANDOFF_UNAVAILABLE',
    (err) => err.coreAbiVersion === 2,
  );
  runtimeV2.stop();
  v2Kernel.dispose();

  assert.equal(new RuntimeRenderPlanKernelError('x', 'CODE').name, 'RenderPlanKernelError');
});
