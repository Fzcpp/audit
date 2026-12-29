// M114: render-plan/runtime kernel invocation accepts injected unified-core wasm
// exports + shared memory (render namespace air_render_*), alongside the existing
// bridge/standalone adapter path, with fail-closed ABI/capability checks and the
// default pure-JS runtime/render-plan path unchanged when no kernel is injected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  AIR_CORE_ABI_VERSION,
  AIR_CORE_CAPABILITY,
  AIR_CORE_KNOWN_CAPABILITIES,
  RENDER_PLAN_BRIDGE_ERROR,
  RENDER_PLAN_KERNEL_ABI_VERSION,
  RENDER_PLAN_KERNEL_ERROR,
  RENDER_PLAN_KERNEL_REQUIRED_EXPORTS,
  RENDER_PLAN_KERNEL_STRIDE_PROBES,
  RENDER_PLAN_KERNEL_STRIDES,
  RenderPlanKernelError,
  createRenderPlanKernel,
  isRenderPlanKernel,
  resolveRenderPlanKernel,
  resolveRuntimeRenderPlanKernel,
} from '../../src/air-runtime/render-plan-kernel.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';
import * as airRuntime from '../../src/air-runtime/index.mjs';

const WASM_PATH = fileURLToPath(new URL('../../crates/audit-render-plan-kernel/dist/audit_render_plan_kernel.wasm', import.meta.url));
const WASM_BYTES = new Uint8Array(readFileSync(WASM_PATH));
const WASM_MODULE = new WebAssembly.Module(WASM_BYTES);

const EMPTY_INPUT = Object.freeze({
  viewport: { width: 10, height: 10 },
  tables: {
    nodes: [],
    children: [],
    styles: [],
    runs: [],
    glyphs: [],
    gradients: [],
    gradientStops: [],
    transforms: [],
  },
});
const SNAPSHOT_SCENE = Object.freeze({
  viewport: { width: 100, height: 100 },
  nodes: [{ rect: [0, 0, 50, 50], style: { bgColor: [1, 0, 0, 1] } }],
});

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
  if (options.includeAbi !== false) {
    out.air_core_abi_version = options.abiFn || (() => abi);
  }
  if (options.includeCaps !== false) {
    out.air_core_capabilities = options.capsFn || (() => caps);
  }
  return out;
}

function expectKernelError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(
      err instanceof RenderPlanKernelError,
      `expected RenderPlanKernelError(${code}), got ${err && err.name}: ${err && err.message}`,
    );
    assert.equal(err.code, code, `error code ${err.code} != ${code}: ${err.message}`);
    if (check) {
      const result = check(err);
      assert.notEqual(result, false, `extra check failed for ${code}: ${err.message}`);
    }
    return true;
  });
}

test('M114 module contract: constants, applied export surface and real wasm exports align', () => {
  assert.equal(typeof airRuntime.createRenderPlanKernel, 'function');
  assert.equal(typeof airRuntime.resolveRenderPlanKernel, 'function');
  assert.equal(typeof airRuntime.resolveRuntimeRenderPlanKernel, 'function');
  assert.equal(airRuntime.RENDER_PLAN_KERNEL_ERROR, RENDER_PLAN_KERNEL_ERROR);
  assert.equal(airRuntime.RenderPlanKernelError, RenderPlanKernelError);
  assert.equal(RENDER_PLAN_KERNEL_ABI_VERSION, 3);
  assert.equal(AIR_CORE_ABI_VERSION, 1);
  assert.deepEqual(AIR_CORE_CAPABILITY, Object.freeze({
    RESERVED: 1,
    LAYOUT: 2,
    STYLE: 4,
    RENDER: 8,
    FONT: 16,
    SHARED_MEMORY: 32,
    ZERO_COPY_ARENA: 64,
  }));
  assert.equal(AIR_CORE_KNOWN_CAPABILITIES, 0b1111110);
  assert.equal(RENDER_PLAN_KERNEL_REQUIRED_EXPORTS.length, 43);
  assert.equal(new Set(RENDER_PLAN_KERNEL_REQUIRED_EXPORTS).size, 43);
  for (const name of RENDER_PLAN_KERNEL_REQUIRED_EXPORTS) {
    assert.ok(name.startsWith('air_render_'), `${name} must stay in the air_render_* namespace`);
  }
  const instance = new WebAssembly.Instance(WASM_MODULE, {});
  for (const name of RENDER_PLAN_KERNEL_REQUIRED_EXPORTS) {
    assert.equal(typeof instance.exports[name], 'function', `real wasm exports ${name}`);
  }
  for (const key of Object.keys(RENDER_PLAN_KERNEL_STRIDES)) {
    const probe = RENDER_PLAN_KERNEL_STRIDE_PROBES[key];
    assert.equal(instance.exports[probe](), RENDER_PLAN_KERNEL_STRIDES[key], `stride probe ${probe}`);
  }
});

test('M114 default unchanged: no kernel source resolves to null and create fails closed', () => {
  assert.equal(resolveRenderPlanKernel(), null);
  assert.equal(resolveRenderPlanKernel(undefined), null);
  assert.equal(resolveRenderPlanKernel(null), null);
  assert.equal(resolveRenderPlanKernel({}), null);
  assert.equal(resolveRenderPlanKernel({ unrelated: true }), null);
  assert.equal(resolveRenderPlanKernel({ bridge: null, exports: undefined, memory: null }), null);
  assert.equal(resolveRuntimeRenderPlanKernel({}), null);
  assert.equal(resolveRuntimeRenderPlanKernel(null), null);
  assert.equal(resolveRuntimeRenderPlanKernel({ styleResolver: {} }), null);

  expectKernelError(() => createRenderPlanKernel(), RENDER_PLAN_KERNEL_ERROR.INVALID_SOURCE);
  expectKernelError(() => createRenderPlanKernel(null), RENDER_PLAN_KERNEL_ERROR.INVALID_SOURCE);
  expectKernelError(() => createRenderPlanKernel({}), RENDER_PLAN_KERNEL_ERROR.INVALID_SOURCE);
  expectKernelError(() => resolveRenderPlanKernel('nope'), RENDER_PLAN_KERNEL_ERROR.INVALID_OPTIONS);
  expectKernelError(() => resolveRenderPlanKernel(42), RENDER_PLAN_KERNEL_ERROR.INVALID_OPTIONS);
  expectKernelError(() => createRenderPlanKernel('nope'), RENDER_PLAN_KERNEL_ERROR.INVALID_OPTIONS);
  expectKernelError(() => resolveRenderPlanKernel({ memory: new ArrayBuffer(64) }), RENDER_PLAN_KERNEL_ERROR.INVALID_SOURCE);
});

test('M114 standalone path: injected exports + memory, instance, module and wasm bytes', () => {
  const split = splitInstanceExports();
  const kernel = createRenderPlanKernel({ exports: split.funcs, memory: split.memory });
  assert.equal(isRenderPlanKernel(kernel), true);
  assert.equal(kernel.mode, 'standalone');
  assert.equal(kernel.namespace, 'render');
  assert.equal(kernel.abiVersion, 3);
  assert.equal(kernel.coreAbiVersion, null);
  assert.equal(kernel.capabilities, null);
  assert.equal(kernel.ownedBridge, true);
  assert.equal(kernel.disposed, false);
  assert.equal(kernel.hasCapability(AIR_CORE_CAPABILITY.RENDER), false);
  assert.equal(kernel.exports, split.funcs);
  assert.ok(Object.isFrozen(kernel.describe()));
  assert.deepEqual(kernel.describe(), {
    mode: 'standalone',
    namespace: 'render',
    abiVersion: 3,
    coreAbiVersion: null,
    capabilities: null,
    ownedBridge: true,
    disposed: false,
  });

  const first = kernel.build(EMPTY_INPUT);
  assert.equal(first.ok, true);
  assert.equal(first.itemCount, 0);
  assert.equal(first.planVersion, 1);
  const second = kernel.invoke(EMPTY_INPUT);
  assert.equal(second.planVersion, 2, 'invoke delegates to the same kernel session');
  const snapshot = kernel.buildSnapshot(SNAPSHOT_SCENE);
  assert.equal(snapshot.itemCount, 1);
  assert.equal(snapshot.instanceCount, 1);
  assert.equal(snapshot.items[0].rect[2], 50);
  const tryResult = kernel.tryBuild(EMPTY_INPUT);
  assert.equal(tryResult.ok, true);
  assert.equal(tryResult.result.planVersion, 4);

  // `resolveRenderPlanKernel` returns a validated kernel when a source is supplied.
  const resolved = resolveRenderPlanKernel({ exports: split.funcs, memory: split.memory });
  assert.equal(isRenderPlanKernel(resolved), true);
  assert.equal(resolved.mode, 'standalone');
  assert.equal(resolveRenderPlanKernel(resolved), resolved, 'resolved kernel passes through');

  // instance / wasmModule / wasmBytes / direct exports object paths all work.
  const viaInstance = createRenderPlanKernel({ instance: new WebAssembly.Instance(WASM_MODULE, {}) });
  assert.equal(viaInstance.mode, 'standalone');
  assert.equal(viaInstance.build(EMPTY_INPUT).itemCount, 0);
  const viaModule = createRenderPlanKernel({ wasmModule: WASM_MODULE });
  assert.equal(viaModule.mode, 'standalone');
  assert.equal(viaModule.build(EMPTY_INPUT).itemCount, 0);
  const viaBytes = createRenderPlanKernel({ wasmBytes: WASM_BYTES });
  assert.equal(viaBytes.mode, 'standalone');
  assert.equal(viaBytes.buildSnapshot(SNAPSHOT_SCENE).itemCount, 1);
  const viaRawExports = createRenderPlanKernel(new WebAssembly.Instance(WASM_MODULE, {}).exports);
  assert.equal(viaRawExports.mode, 'standalone');
  assert.equal(viaRawExports.build(EMPTY_INPUT).itemCount, 0);
  const rawInstance = new WebAssembly.Instance(WASM_MODULE, {});
  const viaRawInstance = createRenderPlanKernel(rawInstance);
  assert.equal(viaRawInstance.mode, 'standalone');
  assert.equal(viaRawInstance.build(EMPTY_INPUT).itemCount, 0);

  // Lifecycle: only an owned bridge is disposed; the kernel handle closes fail-closed.
  assert.equal(kernel.dispose(), true, 'owned bridge frees its live kernel session');
  assert.equal(kernel.disposed, true);
  assert.equal(kernel.dispose(), false, 'second dispose is a no-op');
  assert.equal(kernel.describe().disposed, true);
  expectKernelError(() => kernel.build(EMPTY_INPUT), RENDER_PLAN_KERNEL_ERROR.DISPOSED);
  expectKernelError(() => kernel.invoke(EMPTY_INPUT), RENDER_PLAN_KERNEL_ERROR.DISPOSED);
  expectKernelError(() => kernel.buildSnapshot(SNAPSHOT_SCENE), RENDER_PLAN_KERNEL_ERROR.DISPOSED);
  expectKernelError(() => kernel.tryBuild(EMPTY_INPUT), RENDER_PLAN_KERNEL_ERROR.DISPOSED);
  expectKernelError(() => resolveRenderPlanKernel(kernel), RENDER_PLAN_KERNEL_ERROR.DISPOSED);
  expectKernelError(() => createRenderPlanKernel(kernel), RENDER_PLAN_KERNEL_ERROR.DISPOSED);

  for (const other of [resolved, viaInstance, viaModule, viaBytes, viaRawExports, viaRawInstance]) other.dispose();
});

test('M114 unified-core injection: exports + shared memory, wrappers and capability mask', () => {
  const split = splitInstanceExports();
  const coreMask = AIR_CORE_CAPABILITY.LAYOUT | AIR_CORE_CAPABILITY.STYLE | AIR_CORE_CAPABILITY.RENDER
    | AIR_CORE_CAPABILITY.FONT | AIR_CORE_CAPABILITY.SHARED_MEMORY;
  const coreExports = unifiedExports(split, { caps: coreMask });
  const kernel = createRenderPlanKernel({ exports: coreExports, memory: split.memory });
  assert.equal(kernel.mode, 'unified-core');
  assert.equal(kernel.coreAbiVersion, 1);
  assert.equal(kernel.capabilities, coreMask);
  assert.equal(kernel.ownedBridge, true);
  assert.equal(kernel.hasCapability(AIR_CORE_CAPABILITY.RENDER), true);
  assert.equal(kernel.hasCapability(AIR_CORE_CAPABILITY.LAYOUT), true);
  assert.equal(kernel.hasCapability(AIR_CORE_CAPABILITY.ZERO_COPY_ARENA), false);
  assert.equal(kernel.hasCapability(AIR_CORE_CAPABILITY.RESERVED), false);
  assert.equal(kernel.hasCapability(0), false);
  assert.equal(kernel.hasCapability('8'), false);
  assert.equal(kernel.hasCapability(1.5), false);

  const empty = kernel.build(EMPTY_INPUT);
  assert.equal(empty.itemCount, 0);
  const snapped = kernel.buildSnapshot(SNAPSHOT_SCENE);
  assert.equal(snapped.itemCount, 1);

  // Parity across injection paths on identical input/snapshot.
  const standalone = createRenderPlanKernel({ exports: split.funcs, memory: split.memory });
  const standaloneSnap = standalone.buildSnapshot(SNAPSHOT_SCENE);
  assert.deepEqual(snapped.items, standaloneSnap.items);
  assert.deepEqual(Array.from(snapped.instances), Array.from(standaloneSnap.instances));
  assert.deepEqual(snapped.batches, standaloneSnap.batches);

  // `core` / `unifiedCore` wrappers, raw exports with attached memory, same memory both places.
  const viaCoreWrapper = createRenderPlanKernel({ core: { exports: coreExports, memory: split.memory } });
  assert.equal(viaCoreWrapper.mode, 'unified-core');
  assert.equal(viaCoreWrapper.capabilities, coreMask);
  const viaUnifiedWrapper = createRenderPlanKernel({ unifiedCore: { exports: coreExports, memory: split.memory } });
  assert.equal(viaUnifiedWrapper.mode, 'unified-core');
  assert.equal(viaUnifiedWrapper.build(EMPTY_INPUT).itemCount, 0);
  const rawWithMemory = { ...coreExports, memory: split.memory };
  const viaRawCore = createRenderPlanKernel({ core: rawWithMemory });
  assert.equal(viaRawCore.mode, 'unified-core');
  assert.equal(viaRawCore.build(EMPTY_INPUT).itemCount, 0);
  const bothSameMemory = createRenderPlanKernel({ exports: rawWithMemory, memory: split.memory });
  assert.equal(bothSameMemory.mode, 'unified-core');
  assert.equal(bothSameMemory.build(EMPTY_INPUT).itemCount, 0);

  // Minimal mask: only the RENDER bit is required for the render namespace.
  const renderOnly = createRenderPlanKernel({
    exports: unifiedExports(split, { caps: AIR_CORE_CAPABILITY.RENDER }),
    memory: split.memory,
  });
  assert.equal(renderOnly.mode, 'unified-core');
  assert.equal(renderOnly.capabilities, AIR_CORE_CAPABILITY.RENDER);
  assert.equal(renderOnly.hasCapability(AIR_CORE_CAPABILITY.RENDER), true);
  assert.equal(renderOnly.hasCapability(AIR_CORE_CAPABILITY.SHARED_MEMORY), false);

  // Full known mask is accepted (descriptive bits do not gate the render namespace).
  const fullMask = createRenderPlanKernel({
    exports: unifiedExports(split, { caps: AIR_CORE_KNOWN_CAPABILITIES }),
    memory: split.memory,
  });
  assert.equal(fullMask.mode, 'unified-core');
  assert.equal(fullMask.capabilities, AIR_CORE_KNOWN_CAPABILITIES);

  // Core probes receive the exports object as `this` (matches the capability router contract).
  const boundExports = {
    ...split.funcs,
    _abi: AIR_CORE_ABI_VERSION,
    _caps: AIR_CORE_CAPABILITY.RENDER,
    air_core_abi_version() { return this._abi; },
    air_core_capabilities() { return this._caps; },
  };
  const viaThisBinding = createRenderPlanKernel({ core: { exports: boundExports, memory: split.memory } });
  assert.equal(viaThisBinding.mode, 'unified-core');
  assert.equal(viaThisBinding.capabilities, AIR_CORE_CAPABILITY.RENDER);

  for (const other of [
    kernel,
    standalone,
    viaCoreWrapper,
    viaUnifiedWrapper,
    viaRawCore,
    bothSameMemory,
    renderOnly,
    fullMask,
    viaThisBinding,
  ]) {
    other.dispose();
  }
});

test('M114 unified-core capability checks fail closed on missing, invalid or non-render masks', () => {
  const split = splitInstanceExports();
  const base = unifiedExports(split);

  // Other namespaces present without air_core_* probes => fail closed (not a standalone render kernel).
  expectKernelError(
    () => createRenderPlanKernel({ exports: { ...split.funcs, air_layout_session_new: () => 0 }, memory: split.memory }),
    RENDER_PLAN_KERNEL_ERROR.CORE_PROBES_MISSING,
    (err) => err.missing.includes('air_core_abi_version') && err.missing.includes('air_core_capabilities'),
  );
  expectKernelError(
    () => createRenderPlanKernel({ exports: { ...split.funcs, air_style_rules_ptr: () => 0 }, memory: split.memory }),
    RENDER_PLAN_KERNEL_ERROR.CORE_PROBES_MISSING,
  );
  expectKernelError(
    () => createRenderPlanKernel({ exports: { ...split.funcs, fs_shape_glyph: () => 0 }, memory: split.memory }),
    RENDER_PLAN_KERNEL_ERROR.CORE_PROBES_MISSING,
  );
  // Explicit core wrapper always demands the probes, even for a bare render export surface.
  expectKernelError(
    () => createRenderPlanKernel({ core: { exports: split.funcs, memory: split.memory } }),
    RENDER_PLAN_KERNEL_ERROR.CORE_PROBES_MISSING,
    (err) => err.explicitCore === true && err.missing.length === 2,
  );
  // One probe present without the other.
  expectKernelError(
    () => createRenderPlanKernel({
      exports: { ...split.funcs, air_core_abi_version: () => 1 },
      memory: split.memory,
    }),
    RENDER_PLAN_KERNEL_ERROR.CORE_PROBES_MISSING,
    (err) => err.missing.length === 1 && err.missing[0] === 'air_core_capabilities',
  );
  expectKernelError(
    () => createRenderPlanKernel({
      exports: { ...split.funcs, air_core_capabilities: () => AIR_CORE_CAPABILITY.RENDER },
      memory: split.memory,
    }),
    RENDER_PLAN_KERNEL_ERROR.CORE_PROBES_MISSING,
    (err) => err.missing.length === 1 && err.missing[0] === 'air_core_abi_version',
  );
  // Non-function probes fail closed.
  expectKernelError(
    () => createRenderPlanKernel({
      exports: { ...split.funcs, air_core_abi_version: 1, air_core_capabilities: () => 8 },
      memory: split.memory,
    }),
    RENDER_PLAN_KERNEL_ERROR.CORE_PROBES_MISSING,
  );

  // Core ABI version mismatch and probe throws.
  expectKernelError(
    () => createRenderPlanKernel({ exports: unifiedExports(split, { abi: 2 }), memory: split.memory }),
    RENDER_PLAN_KERNEL_ERROR.CORE_ABI_VERSION_MISMATCH,
    (err) => err.abiVersion === 2 && err.expected === 1,
  );
  expectKernelError(
    () => createRenderPlanKernel({
      exports: unifiedExports(split, { abiFn: () => { throw new Error('abi boom'); } }),
      memory: split.memory,
    }),
    RENDER_PLAN_KERNEL_ERROR.CORE_PROBE_FAILED,
    (err) => err.probe === 'air_core_abi_version',
  );
  expectKernelError(
    () => createRenderPlanKernel({
      exports: unifiedExports(split, { capsFn: () => { throw new Error('caps boom'); } }),
      memory: split.memory,
    }),
    RENDER_PLAN_KERNEL_ERROR.CORE_PROBE_FAILED,
    (err) => err.probe === 'air_core_capabilities',
  );

  // Invalid u32 masks.
  for (const bad of [NaN, Infinity, -Infinity, -1, 1.5, 0x100000000, '62', {}, [], null, undefined, true, 8n]) {
    expectKernelError(
      () => createRenderPlanKernel({ exports: unifiedExports(split, { capsFn: () => bad }), memory: split.memory }),
      RENDER_PLAN_KERNEL_ERROR.CAPABILITIES_INVALID,
      (err) => err.reason === 'not-u32',
    );
  }
  // Reserved bit 0 must stay clear.
  for (const mask of [AIR_CORE_CAPABILITY.RESERVED, 0b1111111, 0xffffffff]) {
    expectKernelError(
      () => createRenderPlanKernel({ exports: unifiedExports(split, { caps: mask }), memory: split.memory }),
      RENDER_PLAN_KERNEL_ERROR.CAPABILITIES_INVALID,
      (err) => err.reason === 'reserved-bit-set',
    );
  }
  // Unknown bits outside the known mask are rejected, never masked off.
  for (const mask of [1 << 7, (1 << 7) | AIR_CORE_CAPABILITY.RENDER, 0x80000000, 0b1111110 | (1 << 20)]) {
    expectKernelError(
      () => createRenderPlanKernel({ exports: unifiedExports(split, { caps: mask }), memory: split.memory }),
      RENDER_PLAN_KERNEL_ERROR.CAPABILITIES_INVALID,
      (err) => err.reason === 'unknown-bits',
    );
  }
  // Valid known mask without the RENDER bit (bit 3) cannot drive the render namespace.
  for (const mask of [0, AIR_CORE_CAPABILITY.LAYOUT | AIR_CORE_CAPABILITY.STYLE | AIR_CORE_CAPABILITY.FONT | AIR_CORE_CAPABILITY.SHARED_MEMORY]) {
    expectKernelError(
      () => createRenderPlanKernel({ exports: unifiedExports(split, { caps: mask }), memory: split.memory }),
      RENDER_PLAN_KERNEL_ERROR.CAPABILITY_UNSUPPORTED,
      (err) => err.namespace === 'render' && err.requiredBit === AIR_CORE_CAPABILITY.RENDER && err.capabilities === mask,
    );
  }
  assert.equal(base.air_core_abi_version(), 1);

  // Memory disagreement between core wrapper and explicit option.
  const otherMemory = new WebAssembly.Memory({ initial: 1 });
  expectKernelError(
    () => createRenderPlanKernel({ core: { exports: base, memory: split.memory }, memory: otherMemory }),
    RENDER_PLAN_KERNEL_ERROR.MEMORY_MISMATCH,
    (err) => err.reason === 'core-vs-option',
  );
  expectKernelError(
    () => createRenderPlanKernel({ core: { exports: base, memory: otherMemory }, memory: split.memory }),
    RENDER_PLAN_KERNEL_ERROR.MEMORY_MISMATCH,
    (err) => err.reason === 'core-vs-option',
  );
});

test('M114 render ABI, stride, export and memory checks fail closed', () => {
  const split = splitInstanceExports();

  // Missing / non-function render exports.
  const withoutBuild = { ...split.funcs };
  delete withoutBuild.air_render_build;
  expectKernelError(
    () => createRenderPlanKernel({ exports: withoutBuild, memory: split.memory }),
    RENDER_PLAN_KERNEL_ERROR.MISSING_EXPORTS,
    (err) => Array.isArray(err.missing) && err.missing.length === 1 && err.missing[0] === 'air_render_build',
  );
  expectKernelError(
    () => createRenderPlanKernel({ exports: { ...split.funcs, air_render_build: 7 }, memory: split.memory }),
    RENDER_PLAN_KERNEL_ERROR.MISSING_EXPORTS,
    (err) => err.missing.includes('air_render_build'),
  );
  expectKernelError(
    () => createRenderPlanKernel({ exports: {}, memory: split.memory }),
    RENDER_PLAN_KERNEL_ERROR.MISSING_EXPORTS,
    (err) => err.missing.length === RENDER_PLAN_KERNEL_REQUIRED_EXPORTS.length,
  );

  // Hostile getters fail closed with structured errors.
  const hostileExports = { ...split.funcs };
  Object.defineProperty(hostileExports, 'air_render_build', {
    enumerable: true,
    get() { throw new Error('build getter boom'); },
  });
  expectKernelError(
    () => createRenderPlanKernel({ exports: hostileExports, memory: split.memory }),
    RENDER_PLAN_KERNEL_ERROR.INVALID_EXPORTS,
    (err) => err.exportName === 'air_render_build',
  );
  expectKernelError(
    () => createRenderPlanKernel({ get exports() { throw new Error('options boom'); } }),
    RENDER_PLAN_KERNEL_ERROR.INVALID_OPTIONS,
    (err) => err.key === 'exports',
  );

  // Render ABI version checks.
  expectKernelError(
    () => createRenderPlanKernel({
      exports: { ...split.funcs, air_render_abi_version: () => 2 },
      memory: split.memory,
    }),
    RENDER_PLAN_KERNEL_ERROR.ABI_VERSION_MISMATCH,
    (err) => err.abiVersion === 2 && err.expected === 3,
  );
  expectKernelError(
    () => createRenderPlanKernel({
      exports: { ...split.funcs, air_render_abi_version: () => { throw new Error('abi probe boom'); } },
      memory: split.memory,
    }),
    RENDER_PLAN_KERNEL_ERROR.ABI_PROBE_FAILED,
  );

  // Every stride probe is checked against the ABI v3 row layout.
  for (const key of Object.keys(RENDER_PLAN_KERNEL_STRIDES)) {
    const probe = RENDER_PLAN_KERNEL_STRIDE_PROBES[key];
    const expected = RENDER_PLAN_KERNEL_STRIDES[key];
    expectKernelError(
      () => createRenderPlanKernel({
        exports: { ...split.funcs, [probe]: () => expected + 1 },
        memory: split.memory,
      }),
      RENDER_PLAN_KERNEL_ERROR.STRIDE_MISMATCH,
      (err) => err.stride === key && err.actual === expected + 1 && err.expected === expected,
    );
    expectKernelError(
      () => createRenderPlanKernel({
        exports: { ...split.funcs, [probe]: () => { throw new Error('stride probe boom'); } },
        memory: split.memory,
      }),
      RENDER_PLAN_KERNEL_ERROR.STRIDE_PROBE_FAILED,
      (err) => err.stride === key,
    );
  }

  // Memory must be a memory-like object with a live non-empty buffer.
  expectKernelError(
    () => createRenderPlanKernel({ exports: split.funcs }),
    RENDER_PLAN_KERNEL_ERROR.MEMORY_INVALID,
    (err) => err.reason === 'missing',
  );
  expectKernelError(
    () => createRenderPlanKernel({ exports: split.funcs, memory: new Uint8Array(8) }),
    RENDER_PLAN_KERNEL_ERROR.MEMORY_INVALID,
    (err) => err.reason === 'not-memory',
  );
  expectKernelError(
    () => createRenderPlanKernel({ exports: split.funcs, memory: new ArrayBuffer(64) }),
    RENDER_PLAN_KERNEL_ERROR.MEMORY_INVALID,
    (err) => err.reason === 'not-memory',
  );
  for (const badMemory of [{}, { buffer: new ArrayBuffer(0) }, { buffer: new Uint8Array(8) }, { buffer: 'nope' }]) {
    expectKernelError(
      () => createRenderPlanKernel({ exports: split.funcs, memory: badMemory }),
      RENDER_PLAN_KERNEL_ERROR.MEMORY_INVALID,
      (err) => err.reason === 'invalid-buffer',
    );
  }
  const throwingMemory = {};
  Object.defineProperty(throwingMemory, 'buffer', { get() { throw new Error('memory boom'); } });
  expectKernelError(
    () => createRenderPlanKernel({ exports: split.funcs, memory: throwingMemory }),
    RENDER_PLAN_KERNEL_ERROR.MEMORY_INVALID,
    (err) => err.reason === 'buffer-getter',
  );
  // exports.memory and explicit memory must be the same object.
  const withMemory = { ...split.funcs, memory: split.memory };
  expectKernelError(
    () => createRenderPlanKernel({ exports: withMemory, memory: new WebAssembly.Memory({ initial: 1 }) }),
    RENDER_PLAN_KERNEL_ERROR.MEMORY_MISMATCH,
    (err) => err.reason === 'exports-vs-option',
  );
  expectKernelError(
    () => createRenderPlanKernel({ exports: split.funcs, memory: split.memory, wasmMemory: new WebAssembly.Memory({ initial: 1 }) }),
    RENDER_PLAN_KERNEL_ERROR.MEMORY_MISMATCH,
  );

  // Conflicting or incomplete injection sources fail closed.
  expectKernelError(
    () => createRenderPlanKernel({ exports: split.funcs, memory: split.memory, wasmBytes: WASM_BYTES }),
    RENDER_PLAN_KERNEL_ERROR.INVALID_OPTIONS,
    (err) => Array.isArray(err.conflict) && err.conflict.includes('exports') && err.conflict.includes('standalone'),
  );
  expectKernelError(
    () => createRenderPlanKernel({ bridge: { build() {} }, core: { exports: split.funcs, memory: split.memory } }),
    RENDER_PLAN_KERNEL_ERROR.INVALID_OPTIONS,
  );
  expectKernelError(
    () => createRenderPlanKernel({ bridge: { build() {} }, memory: split.memory }),
    RENDER_PLAN_KERNEL_ERROR.INVALID_OPTIONS,
    (err) => err.key === 'memory' && err.source === 'bridge',
  );
  expectKernelError(
    () => createRenderPlanKernel({ wasmBytes: WASM_BYTES, memory: split.memory }),
    RENDER_PLAN_KERNEL_ERROR.INVALID_OPTIONS,
    (err) => err.key === 'memory' && err.source === 'standalone',
  );
  expectKernelError(
    () => createRenderPlanKernel({ exports: split.funcs, wasmExports: { ...split.funcs }, memory: split.memory }),
    RENDER_PLAN_KERNEL_ERROR.INVALID_OPTIONS,
    (err) => Array.isArray(err.conflict) && err.conflict.includes('exports') && err.conflict.includes('wasmExports'),
  );
  expectKernelError(
    () => createRenderPlanKernel({ memory: split.memory, wasmMemory: new WebAssembly.Memory({ initial: 1 }) }),
    RENDER_PLAN_KERNEL_ERROR.MEMORY_MISMATCH,
  );

  // Standalone loader bridge errors are mapped to kernel errors fail-closed.
  expectKernelError(
    () => createRenderPlanKernel({ wasmBytes: new Uint8Array([0, 1, 2, 3]) }),
    RENDER_PLAN_KERNEL_ERROR.BRIDGE_INVALID,
    (err) => err.bridgeCode === RENDER_PLAN_BRIDGE_ERROR.WASM_COMPILE_FAILED,
  );
  expectKernelError(
    () => createRenderPlanKernel({ wasmBytes: Promise.resolve(WASM_BYTES) }),
    RENDER_PLAN_KERNEL_ERROR.BRIDGE_INVALID,
    (err) => err.bridgeCode === RENDER_PLAN_BRIDGE_ERROR.ASYNC_INSTANTIATE_REQUIRED,
  );
});

test('M114 bridge path: existing RenderPlanBridge instance is accepted without ownership', () => {
  const owner = createRenderPlanKernel({ wasmBytes: WASM_BYTES });
  const bridge = owner.bridge;
  assert.equal(owner.ownedBridge, true);

  const wrapped = createRenderPlanKernel({ bridge });
  assert.equal(wrapped.mode, 'bridge');
  assert.equal(wrapped.ownedBridge, false);
  assert.equal(wrapped.capabilities, null);
  assert.equal(wrapped.coreAbiVersion, null);
  assert.equal(wrapped.exports, null);
  assert.equal(wrapped.bridge, bridge);

  const ownerResult = owner.buildSnapshot(SNAPSHOT_SCENE);
  const wrappedResult = wrapped.buildSnapshot(SNAPSHOT_SCENE);
  assert.deepEqual(wrappedResult.items, ownerResult.items);
  assert.equal(wrappedResult.planVersion, ownerResult.planVersion + 1);

  // Raw bridge passed directly also resolves the bridge path.
  const direct = createRenderPlanKernel(bridge);
  assert.equal(direct.mode, 'bridge');
  assert.equal(direct.ownedBridge, false);
  assert.equal(direct.build(EMPTY_INPUT).itemCount, 0);

  // Disposing a non-owned wrapper closes the handle only; the caller's bridge stays live.
  assert.equal(wrapped.dispose(), false);
  assert.equal(wrapped.disposed, true);
  expectKernelError(() => wrapped.build(EMPTY_INPUT), RENDER_PLAN_KERNEL_ERROR.DISPOSED);
  assert.equal(owner.build(EMPTY_INPUT).itemCount, 0, 'owner bridge remains usable after wrapper dispose');
  assert.equal(owner.dispose(), true, 'owner disposes its live bridge session');
  direct.dispose();

  // Bridge validation fails closed.
  expectKernelError(
    () => createRenderPlanKernel({ bridge: {} }),
    RENDER_PLAN_KERNEL_ERROR.BRIDGE_INVALID,
  );
  expectKernelError(
    () => createRenderPlanKernel({ bridge: { build: 'nope' } }),
    RENDER_PLAN_KERNEL_ERROR.BRIDGE_INVALID,
  );
  expectKernelError(
    () => createRenderPlanKernel({ bridge: { build() {}, buildSnapshot: 5 } }),
    RENDER_PLAN_KERNEL_ERROR.BRIDGE_INVALID,
  );
  expectKernelError(
    () => createRenderPlanKernel({ bridge: { build() {}, disposed: true } }),
    RENDER_PLAN_KERNEL_ERROR.BRIDGE_DISPOSED,
  );
  expectKernelError(
    () => createRenderPlanKernel({ bridge: { build() {}, abiVersion: 2 } }),
    RENDER_PLAN_KERNEL_ERROR.ABI_VERSION_MISMATCH,
    (err) => err.abiVersion === 2 && err.expected === 3,
  );
  expectKernelError(
    () => createRenderPlanKernel({ bridge: { build() {}, strides: { itemFloats: 71 } } }),
    RENDER_PLAN_KERNEL_ERROR.STRIDE_MISMATCH,
    (err) => err.stride === 'itemFloats' && err.actual === 71 && err.expected === 72,
  );
  const hostileBridge = {};
  Object.defineProperty(hostileBridge, 'build', { get() { throw new Error('bridge boom'); } });
  expectKernelError(
    () => createRenderPlanKernel({ bridge: hostileBridge }),
    RENDER_PLAN_KERNEL_ERROR.BRIDGE_INVALID,
  );

  // Minimal duck-typed bridge: invoke/echo, buildSnapshot fallback encode, tryBuild ok/error.
  const calls = [];
  const fakeBridge = {
    build(input) {
      calls.push(input);
      return { echoed: input };
    },
  };
  const fake = createRenderPlanKernel({ bridge: fakeBridge });
  assert.equal(fake.mode, 'bridge');
  const echoed = fake.invoke({ marker: 1 });
  assert.deepEqual(echoed, { echoed: { marker: 1 } });
  const snapshotEcho = fake.buildSnapshot(SNAPSHOT_SCENE);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].viewport.width, 100);
  assert.equal(calls[1].viewport.height, 100);
  assert.ok(calls[1].tables && typeof calls[1].tables.nodes.length === 'number' && calls[1].tables.nodes.length > 0);
  assert.deepEqual(snapshotEcho, { echoed: calls[1] });
  assert.equal(fake.tryBuild({ marker: 2 }).ok, true);
  const throwingBridge = { build() { throw new Error('invoke failed'); } };
  const failing = createRenderPlanKernel({ bridge: throwingBridge });
  const failedTry = failing.tryBuild({});
  assert.equal(failedTry.ok, false);
  assert.equal(failedTry.error.message, 'invoke failed');
  assert.throws(() => failing.build({}), /invoke failed/);
  assert.equal(fake.dispose(), false);
  assert.equal(failing.dispose(), false);
});

test('M114 runtime deps resolver: aliases, conflicts and fail-closed options', () => {
  const split = splitInstanceExports();
  const coreExports = unifiedExports(split);
  const kernelFromCore = resolveRuntimeRenderPlanKernel({ renderPlanKernel: { exports: coreExports, memory: split.memory } });
  assert.equal(kernelFromCore.mode, 'unified-core');
  assert.equal(resolveRuntimeRenderPlanKernel({ renderPlanKernel: kernelFromCore }), kernelFromCore);
  const viaBridge = resolveRuntimeRenderPlanKernel({ renderPlanBridge: kernelFromCore.bridge });
  assert.equal(viaBridge.mode, 'bridge');
  const viaRenderPlanCore = resolveRuntimeRenderPlanKernel({ renderPlanCore: { exports: coreExports, memory: split.memory } });
  assert.equal(viaRenderPlanCore.mode, 'unified-core');
  const viaUnifiedCore = resolveRuntimeRenderPlanKernel({ unifiedCore: { exports: coreExports, memory: split.memory } });
  assert.equal(viaUnifiedCore.mode, 'unified-core');
  const viaBytes = resolveRuntimeRenderPlanKernel({ renderPlanWasmBytes: WASM_BYTES });
  assert.equal(viaBytes.mode, 'standalone');
  const viaModule = resolveRuntimeRenderPlanKernel({ renderPlanWasmModule: WASM_MODULE });
  assert.equal(viaModule.mode, 'standalone');
  const viaRawExports = resolveRuntimeRenderPlanKernel({
    renderPlanWasmExports: new WebAssembly.Instance(WASM_MODULE, {}).exports,
  });
  assert.equal(viaRawExports.mode, 'standalone');

  expectKernelError(
    () => resolveRuntimeRenderPlanKernel({ renderPlanKernel: { exports: coreExports, memory: split.memory }, unifiedCore: { exports: coreExports, memory: split.memory } }),
    RENDER_PLAN_KERNEL_ERROR.INVALID_OPTIONS,
    (err) => Array.isArray(err.conflict) && err.conflict.includes('renderPlanKernel') && err.conflict.includes('unifiedCore'),
  );
  expectKernelError(
    () => resolveRuntimeRenderPlanKernel({ renderPlanKernel: {} }),
    RENDER_PLAN_KERNEL_ERROR.INVALID_SOURCE,
  );
  expectKernelError(
    () => resolveRuntimeRenderPlanKernel({ unifiedCore: { exports: { ...split.funcs, air_core_abi_version: () => 1, air_core_capabilities: () => 0 }, memory: split.memory } }),
    RENDER_PLAN_KERNEL_ERROR.CAPABILITY_UNSUPPORTED,
  );
  const depsWithThrowingGetter = {};
  Object.defineProperty(depsWithThrowingGetter, 'unifiedCore', {
    enumerable: true,
    get() { throw new Error('deps getter boom'); },
  });
  expectKernelError(
    () => resolveRuntimeRenderPlanKernel(depsWithThrowingGetter),
    RENDER_PLAN_KERNEL_ERROR.INVALID_OPTIONS,
    (err) => err.key === 'unifiedCore',
  );
  for (const kernel of [kernelFromCore, viaBridge, viaRenderPlanCore, viaUnifiedCore, viaBytes, viaModule, viaRawExports]) {
    kernel.dispose();
  }
});

function makeRuntimeDeps(extra = {}) {
  const root = { nodeId: 1, tagName: 'DIV', nodeType: 1, childNodes: [] };
  const styles = new Map([[root, { bgColor: [0.1, 0.2, 0.3, 1] }]]);
  const boxes = new Map([[root, { x: 0, y: 0, width: 100, height: 40 }]]);
  const drawn = [];
  const deps = {
    styleResolver: { styleOf: (node) => styles.get(node) || null },
    layoutEngine: { layoutTree: () => ({ layoutOf: (node) => boxes.get(node) || null }) },
    renderer: {
      drawPlan(plan, packed) {
        drawn.push({ plan, packed });
        return { drawCalls: 1 };
      },
    },
    viewport: { width: 100, height: 100, dpr: 1 },
    now: () => 0,
    ...extra,
  };
  return { root, deps, drawn };
}

test('M114 runtime wiring: default frames unchanged, injected kernel invoke/dispose, fail-closed construction', () => {
  // Default (no kernel dependency): renderPlanKernel is null, invocation fails closed, frames render.
  const baseline = makeRuntimeDeps();
  const baselineRuntime = createAirRuntime(baseline.deps);
  assert.equal(baselineRuntime.renderPlanKernel, null);
  baselineRuntime.init({ root: baseline.root });
  baselineRuntime.renderFrame(16);
  assert.equal(baseline.drawn.length, 1);
  expectKernelError(
    () => baselineRuntime.invokeRenderPlanKernel(EMPTY_INPUT),
    RENDER_PLAN_KERNEL_ERROR.KERNEL_UNAVAILABLE,
  );
  assert.equal(baselineRuntime.disposeRenderPlanKernel(), false);
  baselineRuntime.stop();

  // Injected unified-core exports + memory: kernel is resolved/validated and invocable.
  const split = splitInstanceExports();
  const coreExports = unifiedExports(split);
  const injected = makeRuntimeDeps({ renderPlanKernel: { exports: coreExports, memory: split.memory } });
  const injectedRuntime = createAirRuntime(injected.deps);
  assert.ok(injectedRuntime.renderPlanKernel);
  assert.equal(injectedRuntime.renderPlanKernel.mode, 'unified-core');
  assert.equal(injectedRuntime.renderPlanKernel.capabilities, AIR_CORE_CAPABILITY.RENDER | AIR_CORE_CAPABILITY.SHARED_MEMORY);
  injectedRuntime.init({ root: injected.root });
  injectedRuntime.renderFrame(16);
  assert.equal(injected.drawn.length, 1);
  // The injected kernel does not alter the default JS frame plan/packed output.
  assert.deepEqual(injected.drawn[0].plan.items, baseline.drawn[0].plan.items);
  assert.deepEqual(Array.from(injected.drawn[0].packed.buffer), Array.from(baseline.drawn[0].packed.buffer));
  assert.equal(injectedRuntime.getStats().planBuilds, 1);
  assert.equal(injectedRuntime.getStats().planReuses, 0);

  // Runtime exposes explicit kernel invocation with the same session semantics.
  const invoked = injectedRuntime.invokeRenderPlanKernel(EMPTY_INPUT);
  assert.equal(invoked.itemCount, 0);
  assert.equal(invoked.planVersion, 1);
  assert.equal(injectedRuntime.renderPlanKernel.buildSnapshot(SNAPSHOT_SCENE).itemCount, 1);
  assert.equal(injectedRuntime.invokeRenderPlanKernel(EMPTY_INPUT).planVersion, 3);

  // Disposing the kernel closes the handle but leaves the runtime frame path working.
  assert.equal(injectedRuntime.disposeRenderPlanKernel(), true);
  assert.equal(injectedRuntime.renderPlanKernel, null);
  expectKernelError(
    () => injectedRuntime.invokeRenderPlanKernel(EMPTY_INPUT),
    RENDER_PLAN_KERNEL_ERROR.KERNEL_UNAVAILABLE,
  );
  injectedRuntime.markRenderOnlyDirty('m114-test');
  injectedRuntime.renderFrame(32);
  assert.equal(injected.drawn.length, 2);
  injectedRuntime.stop();

  // Runtime construction fails closed for invalid injections.
  expectKernelError(
    () => createAirRuntime(makeRuntimeDeps({
      renderPlanKernel: {
        exports: unifiedExports(split, { caps: AIR_CORE_CAPABILITY.SHARED_MEMORY }),
        memory: split.memory,
      },
    }).deps),
    RENDER_PLAN_KERNEL_ERROR.CAPABILITY_UNSUPPORTED,
  );
  expectKernelError(
    () => createAirRuntime(makeRuntimeDeps({ renderPlanKernel: { exports: {}, memory: split.memory } }).deps),
    RENDER_PLAN_KERNEL_ERROR.MISSING_EXPORTS,
  );
  expectKernelError(
    () => createAirRuntime(makeRuntimeDeps({ renderPlanKernel: {} }).deps),
    RENDER_PLAN_KERNEL_ERROR.INVALID_SOURCE,
  );
  expectKernelError(
    () => createAirRuntime(makeRuntimeDeps({
      renderPlanKernel: { exports: coreExports, memory: split.memory },
      renderPlanBridge: { build() {} },
    }).deps),
    RENDER_PLAN_KERNEL_ERROR.INVALID_OPTIONS,
  );

  // Alternate runtime deps aliases resolve identically (bridge / standalone bytes).
  const owner = createRenderPlanKernel({ wasmBytes: WASM_BYTES });
  const viaBridgeDeps = makeRuntimeDeps({ renderPlanBridge: owner.bridge });
  const viaBridgeRuntime = createAirRuntime(viaBridgeDeps.deps);
  assert.equal(viaBridgeRuntime.renderPlanKernel.mode, 'bridge');
  assert.equal(viaBridgeRuntime.invokeRenderPlanKernel(EMPTY_INPUT).itemCount, 0);
  viaBridgeRuntime.stop();
  owner.dispose();

  const viaBytesDeps = makeRuntimeDeps({ renderPlanWasmBytes: WASM_BYTES });
  const viaBytesRuntime = createAirRuntime(viaBytesDeps.deps);
  assert.equal(viaBytesRuntime.renderPlanKernel.mode, 'standalone');
  assert.equal(viaBytesRuntime.invokeRenderPlanKernel(EMPTY_INPUT).itemCount, 0);
  assert.equal(viaBytesRuntime.disposeRenderPlanKernel(), true);
  viaBytesRuntime.stop();
});
