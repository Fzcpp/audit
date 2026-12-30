/**
 * AIR runtime render-plan kernel invocation adapter.
 *
 * Prepares the runtime/render-plan path to invoke the wasm render-plan kernel
 * from an injected unified-core `{ exports, memory }` pair (render namespace
 * `air_render_*`, one memory shared with the other core namespaces) or from the
 * existing standalone render-plan kernel / `RenderPlanBridge` adapter
 * (`../air-kernel-bridge/render-plan-bridge.mjs`, ABI v3, 43 exports).
 *
 * `resolveRenderPlanKernel(options)` returns `null` when no kernel source is
 * supplied, so the default pure-JS `buildRenderPlan` runtime path is unchanged.
 * When a source is supplied every check fails closed with a typed
 * `RenderPlanKernelError`:
 *   - all 43 `air_render_*` exports present and callable,
 *   - `air_render_abi_version()` === 3,
 *   - stride getters match the ABI v3 row layouts,
 *   - `memory` is a WebAssembly.Memory-like object (`exports.memory` and an
 *     explicit `memory` argument must be the same object),
 *   - unified-core surfaces (an explicit `core` / `unifiedCore` wrapper, or
 *     `air_core_*` probes / extra `air_layout_*` `air_style_*` `fs_*`
 *     namespaces on the exports object) require `air_core_abi_version()` in
 *     `{1, 2, 3, 4}` (M233/M254/M376: legacy ABI 1/2, ABI v3 handoff cores
 *     and ABI v4 aggregated cores stay accepted) and a valid
 *     `air_core_capabilities()` mask: reserved bit 0 clear, no bits outside
 *     the profile known mask, RENDER bit (bit 3) set.
 *
 * Capability bits mirror the P6 core ABI v2/v3/v4 contract: bit0 reserved, bit1
 * LAYOUT, bit2 STYLE, bit3 RENDER, bit4 FONT, bit5 SHARED_MEMORY, bit6
 * ZERO_COPY_ARENA, bit7 TEXT, bit8 HIT_TEST, bit9 SVG, bit10 ANIM, bit11
 * RENDER_EXT (`AIR_CORE_KNOWN_CAPABILITIES` = 0xffe), bit12
 * CAP_ARENA_HANDOFF (`AIR_CORE_KNOWN_CAPABILITIES_V3` = 0x1ffe, M254), bit13
 * CAP_RENDER_FILTERS_GROUPS 0x2000 and bit14 CAP_RENDER_RESOURCES 0x4000
 * (`AIR_CORE_KNOWN_CAPABILITIES_V4` = 0x7ffe, M376).
 *
 * M254 handoff: kernel handles expose `handoffAvailable`, `buildFromSegments`
 * and the `setStylesFromSegment` / `setSideTablesFromSegment` /
 * `setTreeFromSegments` pass-throughs over the bridge; these fail closed on
 * non-v3-or-better / capability-less cores (`HANDOFF_UNAVAILABLE`) and on
 * bridges that do not implement them (`KERNEL_UNAVAILABLE`).
 *
 * This module (and its bridge import) is intentionally kept out of
 * `runtime.mjs`'s static import graph so the wx shared engine bundle does not
 * carry the adapter/bridge for the default pure-JS `buildRenderPlan` frame
 * path. Host boot resolves raw sources here — `resolveRenderPlanKernel(source)`
 * or `resolveRuntimeRenderPlanKernel(deps)`, both re-exported from
 * `air-runtime/index.mjs` — and injects the resolved handle, bridge, factory or
 * resolver into `createAirRuntime` (`deps.renderPlanKernel` /
 * `deps.renderPlanKernelResolver` / `runtime.setRenderPlanKernel`).
 *
 * Pure JS + WebAssembly only: no Node built-ins, no host globals, LF endings.
 */

import {
  BATCH_STRIDE_U32,
  GLYPH_STRIDE_U32,
  GRADIENT_STOP_STRIDE_U32,
  GRADIENT_STRIDE_U32,
  INSTANCE_STRIDE_FLOATS,
  ITEM_MATRIX_STRIDE_FLOATS,
  ITEM_STRIDE_FLOATS,
  NODE_STRIDE_U32,
  RENDER_PLAN_BRIDGE_ABI_VERSION,
  RENDER_PLAN_BRIDGE_ERROR,
  RENDER_PLAN_BRIDGE_REQUIRED_FUNCTIONS,
  RUN_STRIDE_U32,
  STYLE_STRIDE_U32,
  TRANSFORM_STRIDE_U32,
  RenderPlanBridge,
  RenderPlanBridgeError,
  createRenderPlanBridge,
  encodeRenderPlanSnapshot,
} from '../air-kernel-bridge/render-plan-bridge.mjs';
import { isRenderPlanCoreAdapter } from './render-plan-core.mjs';

export { RENDER_PLAN_BRIDGE_ERROR, RenderPlanBridgeError };

export const RENDER_PLAN_KERNEL_ABI_VERSION = RENDER_PLAN_BRIDGE_ABI_VERSION;
export const AIR_CORE_ABI_VERSION = 2;
export const AIR_CORE_ABI_VERSION_V3 = 3;
export const AIR_CORE_ABI_VERSION_V4 = 4;
export const AIR_CORE_SUPPORTED_ABI_VERSIONS = Object.freeze([1, 2, 3, 4]);
export const AIR_CORE_CAPABILITY = Object.freeze({
  RESERVED: 1,
  LAYOUT: 2,
  STYLE: 4,
  RENDER: 8,
  FONT: 16,
  SHARED_MEMORY: 32,
  ZERO_COPY_ARENA: 64,
});
export const AIR_CORE_KNOWN_CAPABILITIES = 0xffe;
/** Core ABI v3 adds `CAP_ARENA_HANDOFF` (bit 12, 0x1000) -> known mask 0x1ffe. */
export const AIR_CORE_CAPABILITY_ARENA_HANDOFF = 0x1000;
export const AIR_CORE_KNOWN_CAPABILITIES_V3 = 0x1ffe;
/** Core ABI v4 adds `CAP_RENDER_FILTERS_GROUPS` (bit 13, 0x2000) and
 * `CAP_RENDER_RESOURCES` (bit 14, 0x4000) -> known mask 0x7ffe (M376). */
export const AIR_CORE_CAPABILITY_RENDER_FILTERS_GROUPS = 0x2000;
export const AIR_CORE_CAPABILITY_RENDER_RESOURCES = 0x4000;
export const AIR_CORE_KNOWN_CAPABILITIES_V4 = 0x7ffe;
export const RENDER_PLAN_KERNEL_REQUIRED_EXPORTS = RENDER_PLAN_BRIDGE_REQUIRED_FUNCTIONS;
export const RENDER_PLAN_KERNEL_STRIDES = Object.freeze({
  itemFloats: ITEM_STRIDE_FLOATS,
  itemMatrixFloats: ITEM_MATRIX_STRIDE_FLOATS,
  instanceFloats: INSTANCE_STRIDE_FLOATS,
  batchU32: BATCH_STRIDE_U32,
  nodeU32: NODE_STRIDE_U32,
  styleU32: STYLE_STRIDE_U32,
  runU32: RUN_STRIDE_U32,
  glyphU32: GLYPH_STRIDE_U32,
  gradientU32: GRADIENT_STRIDE_U32,
  gradientStopU32: GRADIENT_STOP_STRIDE_U32,
  transformU32: TRANSFORM_STRIDE_U32,
});
export const RENDER_PLAN_KERNEL_STRIDE_PROBES = Object.freeze({
  itemFloats: 'air_render_item_stride_floats',
  itemMatrixFloats: 'air_render_item_matrix_stride_floats',
  instanceFloats: 'air_render_instance_stride_floats',
  batchU32: 'air_render_batch_stride_u32',
  nodeU32: 'air_render_node_stride_u32',
  styleU32: 'air_render_style_stride_u32',
  runU32: 'air_render_run_stride_u32',
  glyphU32: 'air_render_glyph_stride_u32',
  gradientU32: 'air_render_gradient_stride_u32',
  gradientStopU32: 'air_render_gradient_stop_stride_u32',
  transformU32: 'air_render_transform_stride_u32',
});

export const RENDER_PLAN_KERNEL_ERROR = Object.freeze({
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  INVALID_SOURCE: 'INVALID_SOURCE',
  INVALID_EXPORTS: 'INVALID_EXPORTS',
  MISSING_EXPORTS: 'MISSING_EXPORTS',
  ABI_PROBE_FAILED: 'ABI_PROBE_FAILED',
  ABI_VERSION_MISMATCH: 'ABI_VERSION_MISMATCH',
  STRIDE_PROBE_FAILED: 'STRIDE_PROBE_FAILED',
  STRIDE_MISMATCH: 'STRIDE_MISMATCH',
  MEMORY_INVALID: 'MEMORY_INVALID',
  MEMORY_MISMATCH: 'MEMORY_MISMATCH',
  CORE_PROBES_MISSING: 'CORE_PROBES_MISSING',
  CORE_PROBE_FAILED: 'CORE_PROBE_FAILED',
  CORE_ABI_VERSION_MISMATCH: 'CORE_ABI_VERSION_MISMATCH',
  CAPABILITIES_INVALID: 'CAPABILITIES_INVALID',
  CAPABILITY_UNSUPPORTED: 'CAPABILITY_UNSUPPORTED',
  BRIDGE_INVALID: 'BRIDGE_INVALID',
  BRIDGE_DISPOSED: 'BRIDGE_DISPOSED',
  DISPOSED: 'DISPOSED',
  KERNEL_UNAVAILABLE: 'KERNEL_UNAVAILABLE',
});

export class RenderPlanKernelError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'RenderPlanKernelError';
    this.code = code;
    if (details && typeof details === 'object') {
      for (const key of Object.keys(details)) {
        if (details[key] !== undefined) this[key] = details[key];
      }
    }
  }
}

function kernelError(message, code, details) {
  return new RenderPlanKernelError(message, code, details);
}

function errorText(error) {
  return error && error.message ? error.message : String(error);
}

function isObjectLike(value) {
  return Boolean(value) && (typeof value === 'object' || typeof value === 'function');
}

function readProp(target, key) {
  try {
    return { ok: true, value: target[key] };
  } catch (error) {
    return { ok: false, error };
  }
}

function present(value) {
  return value !== undefined && value !== null;
}

const BRIDGE_KEYS = Object.freeze(['bridge', 'renderPlanBridge']);
const CORE_KEYS = Object.freeze(['core', 'unifiedCore', 'renderPlanCore']);
const EXPORTS_KEYS = Object.freeze(['exports', 'wasmExports', 'coreExports']);
const INSTANCE_KEYS = Object.freeze(['instance', 'wasmInstance']);
const MEMORY_KEYS = Object.freeze(['memory', 'wasmMemory', 'coreMemory']);
const STANDALONE_KEYS = Object.freeze(['wasmBytes', 'embeddedBytes', 'wasmModule', 'loadBytes', 'loadWasmBytes', 'instantiate']);
const OPTION_KEYS = Object.freeze([...BRIDGE_KEYS, ...CORE_KEYS, ...EXPORTS_KEYS, ...INSTANCE_KEYS, ...MEMORY_KEYS, ...STANDALONE_KEYS]);
const OTHER_NAMESPACE_PREFIXES = Object.freeze(['air_layout_', 'air_style_', 'fs_']);
const RENDER_MARKER_KEYS = Object.freeze([
  'air_render_session_new',
  'air_render_abi_version',
  'air_render_build',
  'air_core_abi_version',
  'air_core_capabilities',
]);

function readOptionEntries(options) {
  const entries = {};
  for (const key of OPTION_KEYS) {
    const result = readProp(options, key);
    if (!result.ok) {
      throw kernelError(
        `render-plan kernel options.${key} getter threw: ${errorText(result.error)}`,
        RENDER_PLAN_KERNEL_ERROR.INVALID_OPTIONS,
        { key, cause: result.error },
      );
    }
    if (present(result.value)) entries[key] = result.value;
  }
  return entries;
}

function presentKeys(entries, keys) {
  return keys.filter((key) => Object.prototype.hasOwnProperty.call(entries, key));
}

function pickSingle(entries, keys, label) {
  const found = presentKeys(entries, keys);
  if (found.length === 0) return undefined;
  const first = entries[found[0]];
  for (let i = 1; i < found.length; i += 1) {
    if (entries[found[i]] !== first) {
      throw kernelError(
        `render-plan kernel options provide conflicting ${label} values (${found.join(', ')})`,
        RENDER_PLAN_KERNEL_ERROR.INVALID_OPTIONS,
        { conflict: found.slice(), field: label },
      );
    }
  }
  return first;
}

function resolveOptionMemory(entries) {
  const found = presentKeys(entries, MEMORY_KEYS);
  if (found.length === 0) return undefined;
  const first = entries[found[0]];
  for (let i = 1; i < found.length; i += 1) {
    if (entries[found[i]] !== first) {
      throw kernelError(
        `render-plan kernel options provide conflicting memory values (${found.join(', ')})`,
        RENDER_PLAN_KERNEL_ERROR.MEMORY_MISMATCH,
        { conflict: found.slice(), reason: 'conflicting-options' },
      );
    }
  }
  return first;
}

function hasMarkerExports(value) {
  for (const key of RENDER_MARKER_KEYS) {
    const result = readProp(value, key);
    if (!result.ok) {
      throw kernelError(
        `render-plan kernel exports.${key} getter threw: ${errorText(result.error)}`,
        RENDER_PLAN_KERNEL_ERROR.INVALID_EXPORTS,
        { exportName: key, cause: result.error },
      );
    }
    if (result.value !== undefined) return true;
  }
  return false;
}

function looksLikeRawExports(value) {
  if (!isObjectLike(value)) return false;
  if (hasMarkerExports(value)) return true;
  let keys;
  try {
    keys = Object.keys(value);
  } catch (error) {
    throw kernelError(
      `render-plan kernel exports keys could not be read: ${errorText(error)}`,
      RENDER_PLAN_KERNEL_ERROR.INVALID_EXPORTS,
      { cause: error },
    );
  }
  return keys.some((key) => key.startsWith('air_render_') || key.startsWith('air_core_'));
}

function looksLikeRawBridge(value) {
  if (!isObjectLike(value) || Array.isArray(value)) return false;
  const result = readProp(value, 'build');
  if (!result.ok) {
    throw kernelError(
      `render-plan kernel bridge.build getter threw: ${errorText(result.error)}`,
      RENDER_PLAN_KERNEL_ERROR.BRIDGE_INVALID,
      { cause: result.error },
    );
  }
  return typeof result.value === 'function';
}

function classifyKernelOptions(options) {
  const entries = readOptionEntries(options);
  const groups = [];
  if (presentKeys(entries, BRIDGE_KEYS).length > 0) groups.push('bridge');
  if (presentKeys(entries, CORE_KEYS).length > 0) groups.push('core');
  if (presentKeys(entries, EXPORTS_KEYS).length > 0) groups.push('exports');
  if (presentKeys(entries, INSTANCE_KEYS).length > 0) groups.push('instance');
  if (presentKeys(entries, STANDALONE_KEYS).length > 0) groups.push('standalone');
  if (groups.length > 1) {
    throw kernelError(
      `render-plan kernel options combine multiple injection sources (${groups.join(', ')})`,
      RENDER_PLAN_KERNEL_ERROR.INVALID_OPTIONS,
      { conflict: groups.slice() },
    );
  }
  if (groups.length === 1) {
    const group = groups[0];
    const memory = resolveOptionMemory(entries);
    if (group === 'bridge') {
      if (memory !== undefined) {
        throw kernelError(
          'render-plan kernel bridge injection does not accept a separate memory',
          RENDER_PLAN_KERNEL_ERROR.INVALID_OPTIONS,
          { key: 'memory', source: 'bridge' },
        );
      }
      return { kind: 'bridge', bridge: pickSingle(entries, BRIDGE_KEYS, 'bridge') };
    }
    if (group === 'core') {
      return { kind: 'core', core: pickSingle(entries, CORE_KEYS, 'core'), memory };
    }
    if (group === 'exports') {
      return {
        kind: 'exports',
        exportsObj: pickSingle(entries, EXPORTS_KEYS, 'exports'),
        memory,
        explicitCore: false,
      };
    }
    if (group === 'instance') {
      return {
        kind: 'instance',
        instance: pickSingle(entries, INSTANCE_KEYS, 'instance'),
        memory,
        explicitCore: false,
      };
    }
    if (memory !== undefined) {
      throw kernelError(
        'render-plan kernel standalone wasm source does not accept a separate memory',
        RENDER_PLAN_KERNEL_ERROR.INVALID_OPTIONS,
        { key: 'memory', source: 'standalone' },
      );
    }
    return { kind: 'standalone', options };
  }
  if (looksLikeRawBridge(options)) {
    if (looksLikeRawExports(options)) {
      throw kernelError(
        'render-plan kernel value exposes both bridge.build and air_render_* exports',
        RENDER_PLAN_KERNEL_ERROR.INVALID_OPTIONS,
      );
    }
    return { kind: 'bridge', bridge: options };
  }
  if (looksLikeRawExports(options)) {
    return { kind: 'exports', exportsObj: options, memory: undefined, explicitCore: false };
  }
  const memoryKeys = presentKeys(entries, MEMORY_KEYS);
  if (memoryKeys.length > 0) {
    resolveOptionMemory(entries);
    throw kernelError(
      `render-plan kernel injection provided memory without exports/bridge/core (${memoryKeys.join(', ')})`,
      RENDER_PLAN_KERNEL_ERROR.INVALID_SOURCE,
      { key: memoryKeys[0] },
    );
  }
  return { kind: 'none' };
}

function isArrayBufferLike(buffer) {
  if (!buffer || typeof buffer !== 'object') return false;
  try {
    const tag = Object.prototype.toString.call(buffer);
    if (tag !== '[object ArrayBuffer]' && tag !== '[object SharedArrayBuffer]') return false;
    return typeof buffer.byteLength === 'number' && Number.isFinite(buffer.byteLength) && buffer.byteLength > 0;
  } catch (_bufferError) {
    return false;
  }
}

function validateKernelMemory(memory) {
  if (!isObjectLike(memory)) {
    throw kernelError(
      'render-plan kernel memory must be a WebAssembly memory-like object',
      RENDER_PLAN_KERNEL_ERROR.MEMORY_INVALID,
      { reason: 'not-object' },
    );
  }
  if (ArrayBuffer.isView(memory) || isArrayBufferLike(memory)) {
    throw kernelError(
      'render-plan kernel memory must be a memory object exposing .buffer, not a bare buffer/view',
      RENDER_PLAN_KERNEL_ERROR.MEMORY_INVALID,
      { reason: 'not-memory' },
    );
  }
  const result = readProp(memory, 'buffer');
  if (!result.ok) {
    throw kernelError(
      `render-plan kernel memory.buffer getter threw: ${errorText(result.error)}`,
      RENDER_PLAN_KERNEL_ERROR.MEMORY_INVALID,
      { reason: 'buffer-getter', cause: result.error },
    );
  }
  if (!isArrayBufferLike(result.value)) {
    throw kernelError(
      'render-plan kernel memory.buffer must be a non-empty ArrayBuffer',
      RENDER_PLAN_KERNEL_ERROR.MEMORY_INVALID,
      { reason: 'invalid-buffer' },
    );
  }
  return memory;
}

function validateCoreCapabilities(mask, abiVersion = AIR_CORE_ABI_VERSION) {
  if (typeof mask !== 'number' || !Number.isInteger(mask) || mask < 0 || mask > 0xffffffff) {
    throw kernelError(
      `render-plan kernel air_core_capabilities() returned an invalid mask: ${String(mask)}`,
      RENDER_PLAN_KERNEL_ERROR.CAPABILITIES_INVALID,
      { capabilities: mask, reason: 'not-u32' },
    );
  }
  if ((mask & AIR_CORE_CAPABILITY.RESERVED) !== 0) {
    throw kernelError(
      `render-plan kernel air_core_capabilities() set the reserved bit 0 (mask ${mask})`,
      RENDER_PLAN_KERNEL_ERROR.CAPABILITIES_INVALID,
      { capabilities: mask, reason: 'reserved-bit-set' },
    );
  }
  const knownMask = abiVersion === AIR_CORE_ABI_VERSION_V4
    ? AIR_CORE_KNOWN_CAPABILITIES_V4
    : abiVersion === AIR_CORE_ABI_VERSION_V3
      ? AIR_CORE_KNOWN_CAPABILITIES_V3
      : AIR_CORE_KNOWN_CAPABILITIES;
  const outsideMask = (0xffffffff ^ knownMask) >>> 0;
  const unknownBits = ((mask >>> 0) & outsideMask) >>> 0;
  if (unknownBits !== 0) {
    throw kernelError(
      `render-plan kernel air_core_capabilities() set unknown bits ${unknownBits} (mask ${mask})`,
      RENDER_PLAN_KERNEL_ERROR.CAPABILITIES_INVALID,
      { capabilities: mask, reason: 'unknown-bits', unknownBits },
    );
  }
  if (((mask >>> 0) & AIR_CORE_CAPABILITY.RENDER) === 0) {
    throw kernelError(
      `render-plan kernel capabilities mask ${mask} does not include the render namespace bit (${AIR_CORE_CAPABILITY.RENDER})`,
      RENDER_PLAN_KERNEL_ERROR.CAPABILITY_UNSUPPORTED,
      {
        capabilities: mask,
        namespace: 'render',
        requiredBit: AIR_CORE_CAPABILITY.RENDER,
        required: AIR_CORE_CAPABILITY.RENDER,
      },
    );
  }
  return mask >>> 0;
}

function mapBridgeError(error, stage) {
  if (error instanceof RenderPlanKernelError) return error;
  if (error instanceof RenderPlanBridgeError) {
    const details = { stage, bridgeCode: error.code, cause: error };
    switch (error.code) {
      case RENDER_PLAN_BRIDGE_ERROR.MISSING_EXPORT:
        return kernelError(
          `render-plan kernel ${stage} failed: ${error.message}`,
          RENDER_PLAN_KERNEL_ERROR.MISSING_EXPORTS,
          { ...details, missing: error.missing },
        );
      case RENDER_PLAN_BRIDGE_ERROR.ABI_VERSION_MISMATCH:
        return kernelError(
          `render-plan kernel ${stage} failed: ${error.message}`,
          RENDER_PLAN_KERNEL_ERROR.ABI_VERSION_MISMATCH,
          { ...details, abiVersion: error.abiVersion, expected: error.expected },
        );
      case RENDER_PLAN_BRIDGE_ERROR.STRIDE_MISMATCH:
        return kernelError(
          `render-plan kernel ${stage} failed: ${error.message}`,
          RENDER_PLAN_KERNEL_ERROR.STRIDE_MISMATCH,
          { ...details, stride: error.stride, actual: error.actual, expected: error.expected },
        );
      case RENDER_PLAN_BRIDGE_ERROR.DISPOSED:
        return kernelError(
          `render-plan kernel ${stage} failed: ${error.message}`,
          RENDER_PLAN_KERNEL_ERROR.DISPOSED,
          details,
        );
      case RENDER_PLAN_BRIDGE_ERROR.INVALID_WASM_SOURCE:
        return kernelError(
          `render-plan kernel ${stage} failed: ${error.message}`,
          RENDER_PLAN_KERNEL_ERROR.INVALID_SOURCE,
          details,
        );
      default:
        return kernelError(
          `render-plan kernel ${stage} failed: ${error.message}`,
          RENDER_PLAN_KERNEL_ERROR.BRIDGE_INVALID,
          details,
        );
    }
  }
  return kernelError(
    `render-plan kernel ${stage} failed: ${errorText(error)}`,
    RENDER_PLAN_KERNEL_ERROR.BRIDGE_INVALID,
    { stage, cause: error },
  );
}

function validateBridgeObject(bridge) {
  if (!isObjectLike(bridge)) {
    throw kernelError(
      'render-plan kernel bridge must be an object exposing build(input)',
      RENDER_PLAN_KERNEL_ERROR.BRIDGE_INVALID,
    );
  }
  const buildResult = readProp(bridge, 'build');
  if (!buildResult.ok) {
    throw kernelError(
      `render-plan kernel bridge.build getter threw: ${errorText(buildResult.error)}`,
      RENDER_PLAN_KERNEL_ERROR.BRIDGE_INVALID,
      { cause: buildResult.error },
    );
  }
  if (typeof buildResult.value !== 'function') {
    throw kernelError(
      'render-plan kernel bridge must expose a build(input) function',
      RENDER_PLAN_KERNEL_ERROR.BRIDGE_INVALID,
    );
  }
  const snapshotResult = readProp(bridge, 'buildSnapshot');
  if (!snapshotResult.ok || (snapshotResult.value !== undefined && typeof snapshotResult.value !== 'function')) {
    throw kernelError(
      'render-plan kernel bridge.buildSnapshot must be a function when present',
      RENDER_PLAN_KERNEL_ERROR.BRIDGE_INVALID,
      snapshotResult.ok ? undefined : { cause: snapshotResult.error },
    );
  }
  const disposedResult = readProp(bridge, 'disposed');
  if (!disposedResult.ok) {
    throw kernelError(
      `render-plan kernel bridge.disposed getter threw: ${errorText(disposedResult.error)}`,
      RENDER_PLAN_KERNEL_ERROR.BRIDGE_INVALID,
      { cause: disposedResult.error },
    );
  }
  if (disposedResult.value === true) {
    throw kernelError(
      'render-plan kernel bridge has been disposed',
      RENDER_PLAN_KERNEL_ERROR.BRIDGE_DISPOSED,
    );
  }
  const abiResult = readProp(bridge, 'abiVersion');
  if (!abiResult.ok) {
    throw kernelError(
      `render-plan kernel bridge.abiVersion getter threw: ${errorText(abiResult.error)}`,
      RENDER_PLAN_KERNEL_ERROR.BRIDGE_INVALID,
      { cause: abiResult.error },
    );
  }
  if (abiResult.value !== undefined && abiResult.value !== RENDER_PLAN_KERNEL_ABI_VERSION) {
    throw kernelError(
      `render-plan kernel bridge reports ABI version ${String(abiResult.value)} (expected ${RENDER_PLAN_KERNEL_ABI_VERSION})`,
      RENDER_PLAN_KERNEL_ERROR.ABI_VERSION_MISMATCH,
      { abiVersion: abiResult.value, expected: RENDER_PLAN_KERNEL_ABI_VERSION },
    );
  }
  const stridesResult = readProp(bridge, 'strides');
  if (!stridesResult.ok) {
    throw kernelError(
      `render-plan kernel bridge.strides getter threw: ${errorText(stridesResult.error)}`,
      RENDER_PLAN_KERNEL_ERROR.BRIDGE_INVALID,
      { cause: stridesResult.error },
    );
  }
  if (stridesResult.value !== undefined) {
    const strides = stridesResult.value;
    if (!isObjectLike(strides)) {
      throw kernelError(
        'render-plan kernel bridge.strides must be an object when present',
        RENDER_PLAN_KERNEL_ERROR.BRIDGE_INVALID,
      );
    }
    for (const key of Object.keys(RENDER_PLAN_KERNEL_STRIDES)) {
      const expected = RENDER_PLAN_KERNEL_STRIDES[key];
      const actualRes = readProp(strides, key);
      if (!actualRes.ok) {
        throw kernelError(
          `render-plan kernel bridge.strides.${key} getter threw: ${errorText(actualRes.error)}`,
          RENDER_PLAN_KERNEL_ERROR.STRIDE_MISMATCH,
          { stride: key, expected, cause: actualRes.error },
        );
      }
      const actual = actualRes.value;
      if (typeof actual !== 'number' || !Number.isInteger(actual) || actual !== expected) {
        throw kernelError(
          `render-plan kernel bridge stride mismatch for ${key}: ${String(actual)} != ${expected}`,
          RENDER_PLAN_KERNEL_ERROR.STRIDE_MISMATCH,
          { stride: key, actual, expected },
        );
      }
    }
  }
}

const KERNEL_INSTANCES = new WeakSet();

function makeKernel(spec) {
  const state = { disposed: false };
  const bridge = spec.bridge;
  const assertOpen = () => {
    if (state.disposed) {
      throw kernelError(
        'render-plan kernel has been disposed',
        RENDER_PLAN_KERNEL_ERROR.DISPOSED,
      );
    }
  };
  function build(input) {
    assertOpen();
    return bridge.build(input);
  }
  function invoke(input) {
    return build(input);
  }
  function buildSnapshot(snapshot) {
    assertOpen();
    if (typeof bridge.buildSnapshot === 'function') return bridge.buildSnapshot(snapshot);
    return bridge.build(encodeRenderPlanSnapshot(snapshot));
  }
  function tryBuild(input) {
    assertOpen();
    if (typeof bridge.tryBuild === 'function') return bridge.tryBuild(input);
    try {
      return { ok: true, result: build(input) };
    } catch (error) {
      return { ok: false, error };
    }
  }
  function dispose() {
    if (state.disposed) return false;
    state.disposed = true;
    if (!spec.ownedBridge) return false;
    if (bridge && typeof bridge.dispose === 'function') {
      try {
        return bridge.dispose() === true;
      } catch (_disposeError) {
        return false;
      }
    }
    return false;
  }
  function requireBridgeHandoffMethod(name) {
    if (!bridge || typeof bridge[name] !== 'function') {
      throw kernelError(
        `render-plan kernel bridge does not implement ${name} (handoff segment consumption requires a RenderPlanBridge over an ABI v3 core)`,
        RENDER_PLAN_KERNEL_ERROR.KERNEL_UNAVAILABLE,
        { method: name },
      );
    }
    return bridge[name];
  }
  function buildFromSegments(input, segments) {
    assertOpen();
    const fn = requireBridgeHandoffMethod('buildFromSegments');
    return fn.call(bridge, input, segments);
  }
  function setStylesFromSegment(segmentId) {
    assertOpen();
    const fn = requireBridgeHandoffMethod('setStylesFromSegment');
    return fn.call(bridge, segmentId);
  }
  function setSideTablesFromSegment(segmentId) {
    assertOpen();
    const fn = requireBridgeHandoffMethod('setSideTablesFromSegment');
    return fn.call(bridge, segmentId);
  }
  function setTreeFromSegments(nodesSegmentId, childrenSegmentId) {
    assertOpen();
    const fn = requireBridgeHandoffMethod('setTreeFromSegments');
    return fn.call(bridge, nodesSegmentId, childrenSegmentId);
  }
  function hasCapability(bit) {
    if (spec.capabilities === null || spec.capabilities === undefined) return false;
    if (typeof bit !== 'number' || !Number.isInteger(bit) || bit <= 0 || bit > 0xffffffff) return false;
    const masked = bit >>> 0;
    return (((spec.capabilities >>> 0) & masked) >>> 0) === masked;
  }
  function describe() {
    return Object.freeze({
      mode: spec.mode,
      namespace: 'render',
      abiVersion: RENDER_PLAN_KERNEL_ABI_VERSION,
      coreAbiVersion: spec.coreAbiVersion,
      capabilities: spec.capabilities,
      ownedBridge: spec.ownedBridge,
      disposed: state.disposed,
    });
  }
  const kernel = {
    get mode() { return spec.mode; },
    get namespace() { return 'render'; },
    get abiVersion() { return RENDER_PLAN_KERNEL_ABI_VERSION; },
    get capabilities() { return spec.capabilities; },
    get coreAbiVersion() { return spec.coreAbiVersion; },
    get bridge() { return bridge; },
    get exports() { return spec.exportsObj; },
    get ownedBridge() { return spec.ownedBridge; },
    get disposed() { return state.disposed; },
    get handoffAvailable() { return Boolean(bridge && bridge.handoffAvailable === true); },
    hasCapability,
    describe,
    build,
    invoke,
    buildSnapshot,
    tryBuild,
    buildFromSegments,
    setStylesFromSegment,
    setSideTablesFromSegment,
    setTreeFromSegments,
    dispose,
  };
  Object.freeze(kernel);
  KERNEL_INSTANCES.add(kernel);
  return kernel;
}

export function isRenderPlanKernel(value) {
  return isObjectLike(value) && KERNEL_INSTANCES.has(value);
}

function kernelFromBridge(bridge) {
  validateBridgeObject(bridge);
  return makeKernel({
    mode: 'bridge',
    bridge,
    exportsObj: null,
    capabilities: null,
    coreAbiVersion: null,
    ownedBridge: false,
  });
}

function readExportsFunctions(exportsObj) {
  const fns = {};
  const missing = [];
  for (const name of RENDER_PLAN_KERNEL_REQUIRED_EXPORTS) {
    const result = readProp(exportsObj, name);
    if (!result.ok) {
      throw kernelError(
        `render-plan kernel exports.${name} getter threw: ${errorText(result.error)}`,
        RENDER_PLAN_KERNEL_ERROR.INVALID_EXPORTS,
        { exportName: name, cause: result.error },
      );
    }
    if (typeof result.value !== 'function') missing.push(name);
    else fns[name] = result.value;
  }
  if (missing.length > 0) {
    throw kernelError(
      `render-plan wasm is missing required air_render_* exports: ${missing.join(', ')}`,
      RENDER_PLAN_KERNEL_ERROR.MISSING_EXPORTS,
      { missing },
    );
  }
  return fns;
}

function readCoreProbes(exportsObj) {
  const abiRes = readProp(exportsObj, 'air_core_abi_version');
  if (!abiRes.ok) {
    throw kernelError(
      `render-plan kernel exports.air_core_abi_version getter threw: ${errorText(abiRes.error)}`,
      RENDER_PLAN_KERNEL_ERROR.INVALID_EXPORTS,
      { exportName: 'air_core_abi_version', cause: abiRes.error },
    );
  }
  const capsRes = readProp(exportsObj, 'air_core_capabilities');
  if (!capsRes.ok) {
    throw kernelError(
      `render-plan kernel exports.air_core_capabilities getter threw: ${errorText(capsRes.error)}`,
      RENDER_PLAN_KERNEL_ERROR.INVALID_EXPORTS,
      { exportName: 'air_core_capabilities', cause: capsRes.error },
    );
  }
  return { abiFn: abiRes.value, capsFn: capsRes.value };
}

function exportsHaveOtherNamespaces(exportsObj) {
  let keys;
  try {
    keys = Object.keys(exportsObj);
  } catch (error) {
    throw kernelError(
      `render-plan kernel exports keys could not be read: ${errorText(error)}`,
      RENDER_PLAN_KERNEL_ERROR.INVALID_EXPORTS,
      { cause: error },
    );
  }
  return keys.some((key) => OTHER_NAMESPACE_PREFIXES.some((prefix) => key.startsWith(prefix)));
}

function validateUnifiedCoreSurface(exportsObj, explicitCore, probes) {
  const probePresent = probes.abiFn !== undefined || probes.capsFn !== undefined;
  const otherNamespaces = probePresent ? true : exportsHaveOtherNamespaces(exportsObj);
  if (!explicitCore && !probePresent && !otherNamespaces) {
    return { unifiedCore: false, capabilities: null, coreAbiVersion: null };
  }
  const missing = [];
  if (typeof probes.abiFn !== 'function') missing.push('air_core_abi_version');
  if (typeof probes.capsFn !== 'function') missing.push('air_core_capabilities');
  if (missing.length > 0) {
    throw kernelError(
      `render-plan unified-core exports are missing ${missing.join(', ')}`,
      RENDER_PLAN_KERNEL_ERROR.CORE_PROBES_MISSING,
      { missing, explicitCore: Boolean(explicitCore) },
    );
  }
  let coreAbi;
  try {
    coreAbi = probes.abiFn.call(exportsObj);
  } catch (error) {
    throw kernelError(
      `render-plan kernel air_core_abi_version() threw: ${errorText(error)}`,
      RENDER_PLAN_KERNEL_ERROR.CORE_PROBE_FAILED,
      { probe: 'air_core_abi_version', cause: error },
    );
  }
  if (typeof coreAbi !== 'number' || !Number.isInteger(coreAbi)
    || AIR_CORE_SUPPORTED_ABI_VERSIONS.indexOf(coreAbi) === -1) {
    throw kernelError(
      `render-plan kernel core ABI version ${String(coreAbi)} is unsupported (expected ${AIR_CORE_SUPPORTED_ABI_VERSIONS.join(' or ')})`,
      RENDER_PLAN_KERNEL_ERROR.CORE_ABI_VERSION_MISMATCH,
      { abiVersion: coreAbi, expected: AIR_CORE_ABI_VERSION, supported: AIR_CORE_SUPPORTED_ABI_VERSIONS },
    );
  }
  let mask;
  try {
    mask = probes.capsFn.call(exportsObj);
  } catch (error) {
    throw kernelError(
      `render-plan kernel air_core_capabilities() threw: ${errorText(error)}`,
      RENDER_PLAN_KERNEL_ERROR.CORE_PROBE_FAILED,
      { probe: 'air_core_capabilities', cause: error },
    );
  }
  const capabilities = validateCoreCapabilities(mask, coreAbi);
  return { unifiedCore: true, capabilities, coreAbiVersion: coreAbi };
}

function kernelFromExports(exportsValue, memoryOption, explicitCore) {
  if (!isObjectLike(exportsValue)) {
    throw kernelError(
      'render-plan kernel exports must be a wasm exports object',
      RENDER_PLAN_KERNEL_ERROR.INVALID_EXPORTS,
      { type: typeof exportsValue },
    );
  }
  let exportsObj = exportsValue;
  if (!looksLikeRawExports(exportsObj)) {
    const nested = readProp(exportsObj, 'exports');
    if (!nested.ok) {
      throw kernelError(
        `render-plan kernel exports.exports getter threw: ${errorText(nested.error)}`,
        RENDER_PLAN_KERNEL_ERROR.INVALID_EXPORTS,
        { cause: nested.error },
      );
    }
    if (isObjectLike(nested.value)) exportsObj = nested.value;
  }
  const fns = readExportsFunctions(exportsObj);
  const probes = readCoreProbes(exportsObj);
  const core = validateUnifiedCoreSurface(exportsObj, explicitCore, probes);

  const memoryFromExportsRes = readProp(exportsObj, 'memory');
  if (!memoryFromExportsRes.ok) {
    throw kernelError(
      `render-plan kernel exports.memory getter threw: ${errorText(memoryFromExportsRes.error)}`,
      RENDER_PLAN_KERNEL_ERROR.MEMORY_INVALID,
      { reason: 'exports-memory-getter', cause: memoryFromExportsRes.error },
    );
  }
  const memoryFromExports = memoryFromExportsRes.value;
  if (present(memoryFromExports) && present(memoryOption) && memoryFromExports !== memoryOption) {
    throw kernelError(
      'render-plan kernel exports.memory and the injected memory option are different objects',
      RENDER_PLAN_KERNEL_ERROR.MEMORY_MISMATCH,
      { reason: 'exports-vs-option' },
    );
  }
  const memoryValue = present(memoryOption) ? memoryOption : memoryFromExports;
  if (!present(memoryValue)) {
    throw kernelError(
      'render-plan kernel requires a memory (exports.memory or injected memory)',
      RENDER_PLAN_KERNEL_ERROR.MEMORY_INVALID,
      { reason: 'missing' },
    );
  }
  validateKernelMemory(memoryValue);

  let renderAbi;
  try {
    renderAbi = fns.air_render_abi_version.call(exportsObj);
  } catch (error) {
    throw kernelError(
      `render-plan kernel air_render_abi_version() threw: ${errorText(error)}`,
      RENDER_PLAN_KERNEL_ERROR.ABI_PROBE_FAILED,
      { cause: error },
    );
  }
  if (typeof renderAbi !== 'number' || !Number.isInteger(renderAbi) || renderAbi !== RENDER_PLAN_KERNEL_ABI_VERSION) {
    throw kernelError(
      `unsupported render-plan ABI version ${String(renderAbi)} (expected ${RENDER_PLAN_KERNEL_ABI_VERSION})`,
      RENDER_PLAN_KERNEL_ERROR.ABI_VERSION_MISMATCH,
      { abiVersion: renderAbi, expected: RENDER_PLAN_KERNEL_ABI_VERSION },
    );
  }

  for (const key of Object.keys(RENDER_PLAN_KERNEL_STRIDES)) {
    const probeName = RENDER_PLAN_KERNEL_STRIDE_PROBES[key];
    const expected = RENDER_PLAN_KERNEL_STRIDES[key];
    const probe = fns[probeName];
    if (typeof probe !== 'function') {
      throw kernelError(
        `render-plan kernel stride probe ${probeName} is missing`,
        RENDER_PLAN_KERNEL_ERROR.MISSING_EXPORTS,
        { missing: [probeName] },
      );
    }
    let actual;
    try {
      actual = probe.call(exportsObj);
    } catch (error) {
      throw kernelError(
        `render-plan kernel ${probeName}() threw: ${errorText(error)}`,
        RENDER_PLAN_KERNEL_ERROR.STRIDE_PROBE_FAILED,
        { stride: key, probe: probeName, cause: error },
      );
    }
    if (typeof actual !== 'number' || !Number.isInteger(actual) || actual !== expected) {
      throw kernelError(
        `render-plan kernel stride mismatch for ${key}: ${String(actual)} != ${expected}`,
        RENDER_PLAN_KERNEL_ERROR.STRIDE_MISMATCH,
        { stride: key, actual, expected },
      );
    }
  }

  let bridge;
  try {
    bridge = new RenderPlanBridge(exportsObj, { memory: memoryValue });
  } catch (error) {
    throw mapBridgeError(error, 'bridge construction');
  }
  return makeKernel({
    mode: core.unifiedCore ? 'unified-core' : 'standalone',
    bridge,
    exportsObj,
    capabilities: core.capabilities,
    coreAbiVersion: core.coreAbiVersion,
    ownedBridge: true,
  });
}

function kernelFromCoreWrapper(coreValue, memoryOption) {
  if (!isObjectLike(coreValue)) {
    throw kernelError(
      'render-plan kernel core wrapper must be an object { exports, memory }',
      RENDER_PLAN_KERNEL_ERROR.INVALID_EXPORTS,
      { type: typeof coreValue },
    );
  }
  const exportsRes = readProp(coreValue, 'exports');
  if (!exportsRes.ok) {
    throw kernelError(
      `render-plan kernel core.exports getter threw: ${errorText(exportsRes.error)}`,
      RENDER_PLAN_KERNEL_ERROR.INVALID_EXPORTS,
      { cause: exportsRes.error },
    );
  }
  let exportsValue = exportsRes.value;
  if (!present(exportsValue)) {
    if (looksLikeRawExports(coreValue)) exportsValue = coreValue;
    else {
      throw kernelError(
        'render-plan kernel core wrapper requires an exports object',
        RENDER_PLAN_KERNEL_ERROR.INVALID_EXPORTS,
        { reason: 'core-exports-missing' },
      );
    }
  }
  const memoryRes = readProp(coreValue, 'memory');
  if (!memoryRes.ok) {
    throw kernelError(
      `render-plan kernel core.memory getter threw: ${errorText(memoryRes.error)}`,
      RENDER_PLAN_KERNEL_ERROR.MEMORY_INVALID,
      { reason: 'core-memory-getter', cause: memoryRes.error },
    );
  }
  const coreMemory = memoryRes.value;
  if (present(coreMemory) && present(memoryOption) && coreMemory !== memoryOption) {
    throw kernelError(
      'render-plan kernel core.memory and the injected memory option are different objects',
      RENDER_PLAN_KERNEL_ERROR.MEMORY_MISMATCH,
      { reason: 'core-vs-option' },
    );
  }
  const memory = present(memoryOption) ? memoryOption : coreMemory;
  return kernelFromExports(exportsValue, memory, true);
}

function kernelFromInstance(instance, memoryOption) {
  if (!isObjectLike(instance)) {
    throw kernelError(
      'render-plan kernel instance must be a WebAssembly instance-like object',
      RENDER_PLAN_KERNEL_ERROR.INVALID_EXPORTS,
      { type: typeof instance },
    );
  }
  const exportsRes = readProp(instance, 'exports');
  if (!exportsRes.ok) {
    throw kernelError(
      `render-plan kernel instance.exports getter threw: ${errorText(exportsRes.error)}`,
      RENDER_PLAN_KERNEL_ERROR.INVALID_EXPORTS,
      { cause: exportsRes.error },
    );
  }
  return kernelFromExports(exportsRes.value, memoryOption, false);
}

function kernelFromStandalone(options) {
  let bridge;
  try {
    bridge = createRenderPlanBridge(options);
  } catch (error) {
    throw mapBridgeError(error, 'standalone wasm source');
  }
  validateBridgeObject(bridge);
  return makeKernel({
    mode: 'standalone',
    bridge,
    exportsObj: null,
    capabilities: null,
    coreAbiVersion: null,
    ownedBridge: true,
  });
}

function createFromClassified(classified) {
  switch (classified.kind) {
    case 'bridge':
      return kernelFromBridge(classified.bridge);
    case 'core':
      return kernelFromCoreWrapper(classified.core, classified.memory);
    case 'exports':
      return kernelFromExports(classified.exportsObj, classified.memory, classified.explicitCore);
    case 'instance':
      return kernelFromInstance(classified.instance, classified.memory);
    case 'standalone':
      return kernelFromStandalone(classified.options);
    default:
      return null;
  }
}

/**
 * Resolve an optional render-plan kernel. Returns `null` when no kernel source
 * is supplied (default pure-JS runtime/render-plan path unchanged). Any
 * supplied source is validated fail-closed before a kernel handle is returned.
 */
export function resolveRenderPlanKernel(options) {
  if (!present(options)) return null;
  if (isRenderPlanCoreAdapter(options)) {
    if (options.disposed) {
      throw kernelError('render-plan kernel has been disposed', RENDER_PLAN_KERNEL_ERROR.DISPOSED);
    }
    return options;
  }
  if (isRenderPlanKernel(options)) {
    if (options.disposed) {
      throw kernelError('render-plan kernel has been disposed', RENDER_PLAN_KERNEL_ERROR.DISPOSED);
    }
    return options;
  }
  if (!isObjectLike(options)) {
    throw kernelError(
      `render-plan kernel options must be an object (received ${typeof options})`,
      RENDER_PLAN_KERNEL_ERROR.INVALID_OPTIONS,
      { type: typeof options },
    );
  }
  const classified = classifyKernelOptions(options);
  if (classified.kind === 'none') return null;
  const kernel = createFromClassified(classified);
  return kernel;
}

/**
 * Create a validated render-plan kernel handle from an injected unified-core
 * `{ exports, memory }` pair, a bridge, or a standalone wasm source. Throws
 * `INVALID_SOURCE` when no source is supplied.
 */
export function createRenderPlanKernel(options) {
  if (!present(options)) {
    throw kernelError(
      'render-plan kernel source is required (injected unified-core exports + memory, a bridge, or wasm bytes)',
      RENDER_PLAN_KERNEL_ERROR.INVALID_SOURCE,
    );
  }
  if (isRenderPlanCoreAdapter(options)) {
    if (options.disposed) {
      throw kernelError('render-plan kernel has been disposed', RENDER_PLAN_KERNEL_ERROR.DISPOSED);
    }
    return options;
  }
  if (isRenderPlanKernel(options)) {
    if (options.disposed) {
      throw kernelError('render-plan kernel has been disposed', RENDER_PLAN_KERNEL_ERROR.DISPOSED);
    }
    return options;
  }
  if (!isObjectLike(options)) {
    throw kernelError(
      `render-plan kernel options must be an object (received ${typeof options})`,
      RENDER_PLAN_KERNEL_ERROR.INVALID_OPTIONS,
      { type: typeof options },
    );
  }
  const classified = classifyKernelOptions(options);
  if (classified.kind === 'none') {
    throw kernelError(
      'render-plan kernel source is required (injected unified-core exports + memory, a bridge, or wasm bytes)',
      RENDER_PLAN_KERNEL_ERROR.INVALID_SOURCE,
    );
  }
  return createFromClassified(classified);
}

/**
 * Host-boot helper: resolve the optional render-plan kernel from runtime
 * `deps`. Supported injections (at most one): `renderPlanKernel` (any
 * `createRenderPlanKernel` source, including a unified-core `{ exports, memory }`
 * pair, a bridge, or standalone wasm bytes/options), `renderPlanBridge`,
 * `renderPlanCore` / `unifiedCore`, or `renderPlanWasmBytes` /
 * `renderPlanWasmModule` / `renderPlanWasmExports`. Absent injections return
 * `null` (default runtime behavior unchanged); malformed or conflicting
 * injections fail closed. Host boot passes the returned handle to
 * `createAirRuntime({ ...deps, renderPlanKernel: handle })` (dropping the raw
 * alias keys), or injects `renderPlanKernelResolver: resolveRenderPlanKernel`
 * alongside the raw source so `createAirRuntime` resolves it through this
 * module without `runtime.mjs` importing it.
 */
export function resolveRuntimeRenderPlanKernel(deps) {
  if (!isObjectLike(deps)) return null;
  const readDep = (key) => {
    const result = readProp(deps, key);
    if (!result.ok) {
      throw kernelError(
        `runtime deps.${key} getter threw: ${errorText(result.error)}`,
        RENDER_PLAN_KERNEL_ERROR.INVALID_OPTIONS,
        { key, cause: result.error },
      );
    }
    return result.value;
  };
  const keys = [
    'renderPlanKernel',
    'renderPlanBridge',
    'renderPlanCore',
    'unifiedCore',
    'renderPlanWasmBytes',
    'renderPlanWasmModule',
    'renderPlanWasmExports',
  ];
  const supplied = [];
  for (const key of keys) {
    const value = readDep(key);
    if (present(value)) supplied.push([key, value]);
  }
  if (supplied.length === 0) return null;
  if (supplied.length > 1) {
    throw kernelError(
      `runtime deps combine multiple render-plan kernel sources (${supplied.map((entry) => entry[0]).join(', ')})`,
      RENDER_PLAN_KERNEL_ERROR.INVALID_OPTIONS,
      { conflict: supplied.map((entry) => entry[0]) },
    );
  }
  const [key, value] = supplied[0];
  if (isRenderPlanCoreAdapter(value)) {
    if (value.disposed) {
      throw kernelError('render-plan kernel has been disposed', RENDER_PLAN_KERNEL_ERROR.DISPOSED);
    }
    return value;
  }
  if (key === 'renderPlanKernel') {
    const resolved = resolveRenderPlanKernel(value);
    if (!resolved) {
      throw kernelError(
        'runtime deps.renderPlanKernel does not describe a render-plan kernel source',
        RENDER_PLAN_KERNEL_ERROR.INVALID_SOURCE,
      );
    }
    return resolved;
  }
  if (key === 'renderPlanBridge') return resolveRenderPlanKernel({ bridge: value });
  if (key === 'renderPlanCore') return resolveRenderPlanKernel({ core: value });
  if (key === 'unifiedCore') return resolveRenderPlanKernel({ unifiedCore: value });
  if (key === 'renderPlanWasmBytes') return resolveRenderPlanKernel({ wasmBytes: value });
  if (key === 'renderPlanWasmModule') return resolveRenderPlanKernel({ wasmModule: value });
  return resolveRenderPlanKernel({ exports: value });
}
