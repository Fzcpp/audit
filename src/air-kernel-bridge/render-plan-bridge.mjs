/**
 * air-kernel-bridge: standalone JS adapter for the audit-render-plan-kernel PoC
 * wasm (`crates/audit-render-plan-kernel/dist/audit_render_plan_kernel.wasm`,
 * `air_render_*` ABI v3; see `crates/audit-render-plan-kernel/ABI.md`).
 *
 * The adapter drives the wasm exports only through the documented ABI:
 *   - session lifecycle: `air_render_session_new` / `air_render_session_free`
 *   - input staging: `air_render_input_ensure_capacity` (shared `audit-arena`
 *     Render slot, 64-byte aligned, canonical 64 MiB cap fail-closed) +
 *     `air_render_set_viewport`
 *     / `air_render_set_tree` / `air_render_set_styles` / `air_render_set_text`
 *     / `air_render_set_gradients` / `air_render_set_transforms`
 *   - build: `air_render_build` (full rebuild; the kernel clears outputs, the
 *     item matrix table and the gradient table on any failure and increments
 *     `plan_version` only on success)
 *   - outputs: item rows (72 f32), item matrix/origin table (8 f32), instance
 *     rows (44 f32, `INSTANCE_ATTRIBS` order), batch rows (8 u32), gradient
 *     table metadata + float payload, `plan_version`, status / unsupported
 *     feature+node / protocol error code
 *
 * Input is a plan snapshot: `{ viewport, tables: { nodes, children, styles,
 * runs, glyphs, gradients, gradientStops, transforms } }` where each table is
 * an ABI u32 word table (`Uint32Array`, `Int32Array`, or plain number array)
 * laid out per `ABI.md` strides. The same table fields may sit directly on
 * the input, and a `SceneBuilder.buildJsScene()` result works as-is
 * (`scene.viewport` + `scene.tables`).
 *
 * For callers that hold structured JS objects instead of ABI word tables,
 * `encodeRenderPlanSnapshot(snapshot)` / `bridge.buildSnapshot(snapshot)`
 * encode the JSON snapshot shape:
 *   - `nodes`: `{ parent?, nodeId?, kind?: 'element'|'text'|0|1, rect?,
 *     style?: styleObject|styleRow|128-word row, styleRow?, runs? }`; children
 *     CSR is derived from `parent` links in node order (document order).
 *   - `styles`: optional array of style objects or 128-word rows; inline
 *     `node.style` objects are appended after them. Style objects carry
 *     StyleRecord v2 layout fields plus the paint fields `borderWidths`,
 *     `borderStyle`, `bgColor`, `color`, `borderColor`, `radius`, `visibility`,
 *     `gradRef` (0-based gradient handle => word 108 = handle + 1),
 *     `transformRef` (0-based transform handle => word 110 = handle + 1) and
 *     the unsupported SideRef words `shadowRef`..`imagesRef` (1-based row ids).
 *   - text node `runs`: `{ rect?, color?, textureRef?, nextRun?, glyphs: [...] }`
 *     with glyph `{ rect, uvs?, color?, textureRef?, stroke?: { width, color } }`;
 *     runs are chained through word 12 automatically unless `nextRun` is given.
 *   - `gradients`: array of gradient side-table objects
 *     (`{ type|kind: 'linear'|'radial', repeating?, angle|angleDeg?, radius?,
 *     rx?, ry?, centerX?|cx?, centerY?|cy?, descriptor?, stops: [...] }`),
 *     encoded into gradient + stop rows exactly like the JS parity harness
 *     (omitted stop positions become non-finite f32 words; descriptors are
 *     ASCII <= 64 bytes).
 *   - `transforms`: array of transform side-table objects
 *     (`{ matrix?: [a,b,c,d,tx,ty], pctW?: [wx,wy], pctH?: [hx,hy], pctX?,
 *     pctY?, origin?, bakedShift?: [dx,dy] }`) or raw 20-word rows (stride 20,
 *     layout in `ABI.md`); `origin` accepts the `normalizeTransformOriginRecord`
 *     token grammar (string shorthand, `{x, y}` or `[x, y]`).
 *
 * Outputs are plain JS values: decoded item rows, decoded item matrix/origin
 * rows (`matrix` + `origin` f32), the packed 44-float instance buffer
 * (`Float32Array` copy), decoded batch rows, per-item clip rects, the
 * per-instance `aClipRect` slice, and the gradient table (`null` when the
 * kernel interns no stops). Every kernel failure (protocol error, unsupported
 * feature, invalid argument) fails closed with a `RenderPlanBridgeError`
 * carrying the ABI status/feature/node/protocol code — no partial or stale
 * output is returned.
 *
 * wasm bytes are supplied by the caller: `wasmBytes` / `embeddedBytes`,
 * `loadBytes` (a sync or async function returning bytes, or the bytes
 * themselves), `wasmModule`, `exports` / `instance`, or an injected
 * `instantiate`. Hosts on the unified persistent core (`crates/audit-core`)
 * may also inject a unified-core binding: `core` / `unifiedCore` /
 * `renderPlanCore` (or an `exports` / `instance` wrapper, or a loader result
 * `{ exports, memory, capabilities }`) carrying `{ exports, memory }` with
 * one shared memory; such bindings are validated fail-closed against the core
 * contract — every required `air_render_*` export callable, render ABI v3 +
 * strides, `air_core_abi_version() === 1`, `air_core_capabilities()` reserved
 * bit 0 clear / no unknown bits / RENDER bit (bit 3) set, and a valid,
 * consistent shared memory (missing, invalid or conflicting memories fail
 * closed). Standalone bindings without core probes keep the existing
 * behavior. This module performs no filesystem or Node built-in access and has
 * no host/DOM dependencies, so it is safe for browser and WeChat mini-game
 * bundles. No runtime wiring: this is a standalone adapter consumed by its
 * own Node parity tests until a later migration mission.
 *
 * M254 handoff: when the injected core is ABI v3 (or v4, treated as
 * v3-or-better) with `CAP_ARENA_HANDOFF` (`0x1ffe` v3 / `0x7ffe` v4 known
 * mask) and the three `air_render_set_*_from_segment(s)` exports,
 * `handoffAvailable` is true and `setStylesFromSegment`,
 * `setSideTablesFromSegment`, `setTreeFromSegments` and `buildFromSegments`
 * consume `STYLE_ROWS` / `STYLE_UST1` / `LAYOUT_TREE_LINKS` /
 * `LAYOUT_CHILDREN` segments instead of JS-encoded styles/nodes/children word
 * tables (failed segment calls fail closed with `HANDOFF_REJECTED` handoff-*
 * protocol strings and leave state unchanged; v1/v2/standalone bindings fail
 * closed with `HANDOFF_UNAVAILABLE`). The staged `build()` word path stays
 * the documented path for standalone and JS-snapshot inputs.
 */

import { encodeStyleRecordV2 } from '../air-contracts/style-record-v2.mjs';
import {
  CORE_HANDOFF_CAPABILITY,
  renderProtocolErrorToSegmentError,
} from '../air-kernel-core/handoff-segments.mjs';

export const RENDER_PLAN_WASM_RELATIVE_PATH = 'crates/audit-render-plan-kernel/dist/audit_render_plan_kernel.wasm';
export const RENDER_PLAN_BRIDGE_ABI_VERSION = 3;
/** Canonical 64 MiB `audit-arena` total cap for the shared Render input slot. */
export const RENDER_PLAN_STAGING_MAX_BYTES = 64 * 1024 * 1024;

export const RENDER_PLAN_BRIDGE_CORE_ABI_VERSION = 2;
export const RENDER_PLAN_BRIDGE_CORE_ABI_VERSION_V3 = 3;
export const RENDER_PLAN_BRIDGE_CORE_ABI_VERSION_V4 = 4;
export const RENDER_PLAN_BRIDGE_CORE_SUPPORTED_ABI_VERSIONS = Object.freeze([1, 2, 3, 4]);
export const RENDER_PLAN_BRIDGE_CORE_CAPABILITY = Object.freeze({
  RESERVED: 1,
  LAYOUT: 2,
  STYLE: 4,
  RENDER: 8,
  FONT: 16,
  SHARED_MEMORY: 32,
  ZERO_COPY_ARENA: 64,
});
export const RENDER_PLAN_BRIDGE_CORE_KNOWN_CAPABILITIES = 0xffe;
/** Core ABI v3 adds `CAP_ARENA_HANDOFF` (bit 12, 0x1000) -> known mask 0x1ffe. */
export const RENDER_PLAN_BRIDGE_CORE_CAPABILITY_V3 = Object.freeze({
  ...RENDER_PLAN_BRIDGE_CORE_CAPABILITY,
  TEXT: 0x80,
  HIT_TEST: 0x100,
  SVG: 0x200,
  ANIM: 0x400,
  RENDER_EXT: 0x800,
  ARENA_HANDOFF: CORE_HANDOFF_CAPABILITY,
});
export const RENDER_PLAN_BRIDGE_CORE_KNOWN_CAPABILITIES_V3 = 0x1ffe;
/** Core ABI v4 adds `CAP_RENDER_FILTERS_GROUPS` (bit 13, 0x2000) and
 * `CAP_RENDER_RESOURCES` (bit 14, 0x4000) -> known mask 0x7ffe (M376). */
export const RENDER_PLAN_BRIDGE_CORE_CAPABILITY_V4 = Object.freeze({
  ...RENDER_PLAN_BRIDGE_CORE_CAPABILITY_V3,
  RENDER_FILTERS_GROUPS: 0x2000,
  RENDER_RESOURCES: 0x4000,
});
export const RENDER_PLAN_BRIDGE_CORE_KNOWN_CAPABILITIES_V4 = 0x7ffe;
export const RENDER_PLAN_BRIDGE_HANDOFF_EXPORTS = Object.freeze([
  'air_render_set_side_tables_from_segment',
  'air_render_set_styles_from_segment',
  'air_render_set_tree_from_segments',
]);

export const ITEM_STRIDE_FLOATS = 72;
export const ITEM_MATRIX_STRIDE_FLOATS = 8;
export const INSTANCE_STRIDE_FLOATS = 44;
export const INSTANCE_STRIDE_BYTES = 176;
export const BATCH_STRIDE_U32 = 8;
export const NODE_STRIDE_U32 = 12;
export const STYLE_STRIDE_U32 = 128;
export const RUN_STRIDE_U32 = 16;
export const GLYPH_STRIDE_U32 = 20;
export const GRADIENT_STRIDE_U32 = 32;
export const GRADIENT_STOP_STRIDE_U32 = 8;
export const TRANSFORM_STRIDE_U32 = 20;

export const RENDER_PLAN_STATUS = Object.freeze({
  OK: 0,
  INVALID_HANDLE: 1,
  PROTOCOL_ERROR: 2,
  UNSUPPORTED_FEATURE: 3,
  INVALID_ARGUMENT: 4,
});

export const RENDER_PLAN_STATUS_NAME = Object.freeze({
  0: 'OK',
  1: 'INVALID_HANDLE',
  2: 'PROTOCOL_ERROR',
  3: 'UNSUPPORTED_FEATURE',
  4: 'INVALID_ARGUMENT',
});

export const RENDER_PLAN_BRIDGE_FEATURE = Object.freeze({
  GRADIENT_TABLE: 1,
  SHADOW_TABLE: 2,
  TRANSFORM_TABLE: 3,
  CLIP_SHAPE_TABLE: 4,
  FILTER_CHAIN: 5,
  BACKDROP_FILTER_CHAIN: 6,
  BACKGROUND_LAYERS: 7,
  GRID_TRACKS: 8,
  ANIMATIONS: 9,
  TEXT_EXTRAS: 10,
  TABLE_STYLE: 11,
  IMAGES: 12,
  BORDER_WIDTH_UNIT: 13,
  UNKNOWN_ENUM: 14,
  VISIBILITY: 15,
});

export const RENDER_PLAN_BRIDGE_FEATURE_NAME = Object.freeze({
  1: 'gradient-ref-without-table',
  2: 'shadow-table',
  3: 'transform-table',
  4: 'clip-shape-table',
  5: 'filter-chain',
  6: 'backdrop-filter-chain',
  7: 'background-layers',
  8: 'grid-tracks',
  9: 'animations',
  10: 'text-extras',
  11: 'table-style',
  12: 'images',
  13: 'border-width-unit',
  14: 'unknown-enum',
  15: 'visibility',
});

export const RENDER_PLAN_BRIDGE_ERROR = Object.freeze({
  INVALID_WASM_SOURCE: 'INVALID_WASM_SOURCE',
  WASM_UNAVAILABLE: 'WASM_UNAVAILABLE',
  WASM_COMPILE_FAILED: 'WASM_COMPILE_FAILED',
  WASM_INSTANTIATE_FAILED: 'WASM_INSTANTIATE_FAILED',
  ASYNC_INSTANTIATE_REQUIRED: 'ASYNC_INSTANTIATE_REQUIRED',
  MISSING_EXPORT: 'MISSING_EXPORT',
  INVALID_EXPORTS: 'INVALID_EXPORTS',
  ABI_VERSION_MISMATCH: 'ABI_VERSION_MISMATCH',
  STRIDE_MISMATCH: 'STRIDE_MISMATCH',
  MEMORY_INVALID: 'MEMORY_INVALID',
  MEMORY_MISMATCH: 'MEMORY_MISMATCH',
  CORE_PROBES_MISSING: 'CORE_PROBES_MISSING',
  CORE_PROBE_FAILED: 'CORE_PROBE_FAILED',
  CORE_ABI_VERSION_MISMATCH: 'CORE_ABI_VERSION_MISMATCH',
  CAPABILITIES_INVALID: 'CAPABILITIES_INVALID',
  CAPABILITY_UNSUPPORTED: 'CAPABILITY_UNSUPPORTED',
  SESSION_NEW_FAILED: 'SESSION_NEW_FAILED',
  INVALID_INPUT: 'INVALID_INPUT',
  INVALID_VIEWPORT: 'INVALID_VIEWPORT',
  TABLE_LENGTH_NOT_ALIGNED: 'TABLE_LENGTH_NOT_ALIGNED',
  STAGING_CAPACITY_EXCEEDED: 'STAGING_CAPACITY_EXCEEDED',
  INVALID_OUTPUT_POINTER: 'INVALID_OUTPUT_POINTER',
  KERNEL_INVALID_HANDLE: 'KERNEL_INVALID_HANDLE',
  KERNEL_PROTOCOL_ERROR: 'KERNEL_PROTOCOL_ERROR',
  KERNEL_UNSUPPORTED_FEATURE: 'KERNEL_UNSUPPORTED_FEATURE',
  KERNEL_INVALID_ARGUMENT: 'KERNEL_INVALID_ARGUMENT',
  KERNEL_UNKNOWN_STATUS: 'KERNEL_UNKNOWN_STATUS',
  DISPOSED: 'DISPOSED',
  HANDOFF_UNAVAILABLE: 'HANDOFF_UNAVAILABLE',
  HANDOFF_REJECTED: 'HANDOFF_REJECTED',
});

export const RENDER_PLAN_BRIDGE_REQUIRED_FUNCTIONS = Object.freeze([
  'air_render_abi_version',
  'air_render_batch_count',
  'air_render_batch_stride_u32',
  'air_render_batches_ptr',
  'air_render_build',
  'air_render_glyph_stride_u32',
  'air_render_grad_table_len',
  'air_render_grad_table_present',
  'air_render_grad_table_ptr',
  'air_render_grad_table_stop_count',
  'air_render_grad_table_used_texels',
  'air_render_grad_table_version',
  'air_render_grad_table_width',
  'air_render_gradient_stop_stride_u32',
  'air_render_gradient_stride_u32',
  'air_render_input_capacity_u32',
  'air_render_input_ensure_capacity',
  'air_render_instance_count',
  'air_render_instance_stride_floats',
  'air_render_instances_ptr',
  'air_render_item_count',
  'air_render_item_matrix_stride_floats',
  'air_render_item_matrices_ptr',
  'air_render_item_stride_floats',
  'air_render_items_ptr',
  'air_render_last_status',
  'air_render_node_stride_u32',
  'air_render_plan_version',
  'air_render_protocol_error_len',
  'air_render_protocol_error_ptr',
  'air_render_run_stride_u32',
  'air_render_session_free',
  'air_render_session_new',
  'air_render_set_gradients',
  'air_render_set_styles',
  'air_render_set_text',
  'air_render_set_transforms',
  'air_render_set_tree',
  'air_render_set_viewport',
  'air_render_style_stride_u32',
  'air_render_transform_stride_u32',
  'air_render_unsupported_feature',
  'air_render_unsupported_node',
]);

/** Item output row field offsets (f32 words), mirroring `src/lib.rs`. */
export const ITEM_OFF = Object.freeze({
  KIND: 0,
  ROLE: 1,
  NODE_ID: 2,
  RECT: 3,
  RADIUS: 7,
  COLOR: 11,
  BORDER_COLOR: 15,
  BORDER_WIDTH: 19,
  CLIP_PRESENT: 20,
  CLIP_RECT: 21,
  TEXTURE_REF: 25,
  TEX_PAGE: 26,
  GLYPH_UVS_PRESENT: 27,
  GLYPH_UVS: 28,
  UV_RECT_PRESENT: 32,
  UV_RECT: 33,
  AUX_HANDLE: 37,
  FLAGS: 38,
  OPACITY: 39,
  EXTRA: 40,
  BORDER_WIDTHS_PRESENT: 44,
  BORDER_WIDTHS: 45,
  A_EXTRA_PRESENT: 49,
  A_EXTRA: 50,
  BORDER_STYLE_PRESENT: 54,
  BORDER_STYLE: 55,
  TEXT_STROKE_PRESENT: 56,
  TEXT_STROKE_WIDTH: 57,
  TEXT_STROKE_COLOR: 58,
  RADIUS_Y_PRESENT: 62,
  RADIUS_Y: 63,
  TEXTURE_REF_PRESENT: 67,
  PSEUDO: 68,
  PLACEHOLDER: 69,
  TEXT_META: 70,
  TEXT_META2: 71,
});

/** Batch output row field offsets (u32 words). */
export const BATCH_OFF = Object.freeze({
  FIRST_INSTANCE: 0,
  INSTANCE_COUNT: 1,
  KIND: 2,
  TEXTURE_PAGE: 3,
  HAS_GRADIENT: 4,
  HAS_CLIP_PATH: 5,
  BYTE_OFFSET: 6,
  BYTE_LENGTH: 7,
});

/** Instance row float offsets (`INSTANCE_ATTRIBS` order). */
export const INSTANCE_OFF = Object.freeze({
  POS_SIZE: 0,
  MAT_LOC1: 4,
  MAT_LOC2: 8,
  RADIUS: 12,
  COLOR: 16,
  PARAMS: 20,
  EXTRA: 24,
  BORDER_COLOR: 28,
  CLIP_RECT: 32,
  UV_RECT: 36,
  RADIUS_Y: 40,
});

/** Item matrix/origin row float offsets (stride 8). */
export const ITEM_MATRIX_OFF = Object.freeze({
  MATRIX: 0,
  ORIGIN: 6,
});

/** Transform input row word offsets (stride 20). */
export const TRANSFORM_OFF = Object.freeze({
  MATRIX: 0,
  PCT_W: 6,
  PCT_H: 8,
  FLAGS: 10,
  ORIGIN_X_UNIT: 11,
  ORIGIN_X_VALUE: 12,
  ORIGIN_Y_UNIT: 13,
  ORIGIN_Y_VALUE: 14,
  BAKED_X: 15,
  BAKED_Y: 16,
});

export const TRANSFORM_FLAG_ORIGIN_PRESENT = 1;
export const TRANSFORM_FLAG_BAKED_SHIFT = 2;

export const RENDER_PLAN_NO_CLIP = Object.freeze([0, 0, -1, 0]);
export const RENDER_PLAN_DEFAULT_UV = Object.freeze([0, 0, 1, 1]);

export class RenderPlanBridgeError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'RenderPlanBridgeError';
    this.code = code;
    if (details && typeof details === 'object') {
      for (const key of Object.keys(details)) {
        if (details[key] !== undefined) this[key] = details[key];
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Low-level helpers
// ---------------------------------------------------------------------------

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
const OWN = Object.prototype.hasOwnProperty;

function f32Bits(value) {
  f32Scratch[0] = Math.fround(value);
  return u32Scratch[0] >>> 0;
}

function errorMessage(err) {
  return err && err.message ? err.message : String(err);
}

function wasmInstantiateError(err, prefix) {
  const isCompile = Boolean(err && err.name === 'CompileError');
  return new RenderPlanBridgeError(
    `${prefix}: ${errorMessage(err)}`,
    isCompile ? RENDER_PLAN_BRIDGE_ERROR.WASM_COMPILE_FAILED : RENDER_PLAN_BRIDGE_ERROR.WASM_INSTANTIATE_FAILED,
    { cause: err },
  );
}

function isThenable(value) {
  return Boolean(
    value
    && (typeof value === 'object' || typeof value === 'function')
    && typeof value.then === 'function',
  );
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeWasmBytes(value, label = 'wasmBytes') {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)) {
    return new Uint8Array(value.slice(0));
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  }
  if (Array.isArray(value)) {
    const out = new Uint8Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      const b = value[i];
      if (!Number.isInteger(b) || b < 0 || b > 255) {
        throw new RenderPlanBridgeError(
          `${label}[${i}] is not a byte`,
          RENDER_PLAN_BRIDGE_ERROR.INVALID_WASM_SOURCE,
          { label, index: i },
        );
      }
      out[i] = b;
    }
    return out;
  }
  throw new RenderPlanBridgeError(
    `${label} must be a Uint8Array, ArrayBuffer, ArrayBufferView, WebAssembly.Module, or byte array`,
    RENDER_PLAN_BRIDGE_ERROR.INVALID_WASM_SOURCE,
    { label },
  );
}

function resolveWebAssembly(options) {
  for (const key of ['WebAssembly', 'webAssembly']) {
    const candidate = options[key];
    if (candidate !== undefined && candidate !== null) return candidate;
  }
  if (typeof WebAssembly !== 'undefined') return WebAssembly;
  return null;
}

function isWasmModuleLike(value, WA) {
  if (!value || typeof value !== 'object') return false;
  if (WA && typeof WA.Module === 'function' && value instanceof WA.Module) return true;
  if (typeof WebAssembly !== 'undefined' && typeof WebAssembly.Module === 'function' && value instanceof WebAssembly.Module) {
    return true;
  }
  try {
    return Object.prototype.toString.call(value) === '[object WebAssembly.Module]';
  } catch {
    return false;
  }
}

const CORE_BINDING_KEYS = Object.freeze(['core', 'unifiedCore', 'renderPlanCore']);
const EXPORTS_BINDING_KEYS = Object.freeze(['wasmExports', 'exports', 'coreExports']);
const INSTANCE_BINDING_KEYS = Object.freeze(['wasmInstance', 'instance', 'coreInstance']);
const MEMORY_OPTION_KEYS = Object.freeze(['memory', 'sharedMemory', 'wasmMemory', 'coreMemory']);
const CORE_MARKER_EXPORTS = Object.freeze([
  'air_render_session_new',
  'air_render_abi_version',
  'air_render_build',
  'air_core_abi_version',
  'air_core_capabilities',
]);
const CORE_SURFACE_PREFIXES = Object.freeze([
  'air_render_',
  'air_core_',
  'air_layout_',
  'air_style_',
  'fs_',
]);
const OTHER_NAMESPACE_PREFIXES = Object.freeze(['air_layout_', 'air_style_', 'fs_']);

function safeGet(target, key) {
  try {
    return { ok: true, value: target[key] };
  } catch (error) {
    return { ok: false, error };
  }
}

function readExportProp(exportsObj, name) {
  const result = safeGet(exportsObj, name);
  if (!result.ok) {
    throw new RenderPlanBridgeError(
      `render-plan wasm export ${name} getter threw: ${errorMessage(result.error)}`,
      RENDER_PLAN_BRIDGE_ERROR.INVALID_EXPORTS,
      { exportName: name, cause: result.error },
    );
  }
  return result.value;
}

function looksLikeExports(value) {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return false;
  const result = safeGet(value, 'air_render_session_new');
  return result.ok && typeof result.value === 'function';
}

function isByteLike(value) {
  return value instanceof ArrayBuffer
    || (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)
    || ArrayBuffer.isView(value)
    || Array.isArray(value);
}

function looksLikeCoreExports(value) {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return false;
  for (const key of CORE_MARKER_EXPORTS) {
    const result = safeGet(value, key);
    if (result.ok && result.value !== undefined) return true;
  }
  let keys;
  try {
    keys = Object.keys(value);
  } catch (error) {
    throw new RenderPlanBridgeError(
      `render-plan wasm exports keys could not be read: ${errorMessage(error)}`,
      RENDER_PLAN_BRIDGE_ERROR.INVALID_EXPORTS,
      { cause: error },
    );
  }
  return keys.some((key) => CORE_SURFACE_PREFIXES.some((prefix) => key.startsWith(prefix)));
}

function readWrapperMemory(value, source) {
  const result = safeGet(value, 'memory');
  if (!result.ok) {
    throw new RenderPlanBridgeError(
      `render-plan binding ${source}.memory getter threw: ${errorMessage(result.error)}`,
      RENDER_PLAN_BRIDGE_ERROR.MEMORY_INVALID,
      { source, key: 'memory', cause: result.error },
    );
  }
  return result.value;
}

function readWrapperCapabilities(value, source) {
  const first = safeGet(value, 'capabilities');
  if (!first.ok) {
    throw new RenderPlanBridgeError(
      `render-plan binding ${source}.capabilities getter threw: ${errorMessage(first.error)}`,
      RENDER_PLAN_BRIDGE_ERROR.INVALID_EXPORTS,
      { source, key: 'capabilities', cause: first.error },
    );
  }
  if (first.value !== undefined && first.value !== null) return first.value;
  const second = safeGet(value, 'airCoreCapabilities');
  if (!second.ok) {
    throw new RenderPlanBridgeError(
      `render-plan binding ${source}.airCoreCapabilities getter threw: ${errorMessage(second.error)}`,
      RENDER_PLAN_BRIDGE_ERROR.INVALID_EXPORTS,
      { source, key: 'airCoreCapabilities', cause: second.error },
    );
  }
  return second.value;
}

function extractBinding(value, explicitCore, source) {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return null;
  if (isThenable(value) || isWasmModuleLike(value, null) || isByteLike(value)) return null;
  const exportsProp = safeGet(value, 'exports');
  if (!exportsProp.ok) {
    throw new RenderPlanBridgeError(
      `render-plan binding ${source}.exports getter threw: ${errorMessage(exportsProp.error)}`,
      RENDER_PLAN_BRIDGE_ERROR.INVALID_EXPORTS,
      { source, key: 'exports', cause: exportsProp.error },
    );
  }
  if (exportsProp.value && typeof exportsProp.value === 'object') {
    return {
      exports: exportsProp.value,
      memory: readWrapperMemory(value, source),
      capabilities: readWrapperCapabilities(value, source),
      explicitCore: Boolean(explicitCore),
      source,
    };
  }
  const instanceProp = safeGet(value, 'instance');
  if (!instanceProp.ok) {
    throw new RenderPlanBridgeError(
      `render-plan binding ${source}.instance getter threw: ${errorMessage(instanceProp.error)}`,
      RENDER_PLAN_BRIDGE_ERROR.INVALID_EXPORTS,
      { source, key: 'instance', cause: instanceProp.error },
    );
  }
  if (instanceProp.value && typeof instanceProp.value === 'object') {
    const nestedExports = safeGet(instanceProp.value, 'exports');
    if (nestedExports.ok && nestedExports.value && typeof nestedExports.value === 'object') {
      let memory = readWrapperMemory(value, source);
      if (memory === undefined || memory === null) {
        memory = readWrapperMemory(instanceProp.value, `${source}.instance`);
      }
      return {
        exports: nestedExports.value,
        memory,
        capabilities: readWrapperCapabilities(value, source),
        explicitCore: Boolean(explicitCore),
        source,
      };
    }
  }
  if (looksLikeExports(value) || looksLikeCoreExports(value)) {
    return {
      exports: value,
      memory: undefined,
      capabilities: undefined,
      explicitCore: Boolean(explicitCore),
      source,
    };
  }
  if (explicitCore && isPlainObject(value)) {
    return {
      exports: value,
      memory: undefined,
      capabilities: undefined,
      explicitCore: true,
      source,
    };
  }
  return null;
}

function optionWrapperCapabilities(options) {
  const first = safeGet(options, 'capabilities');
  if (!first.ok) {
    throw new RenderPlanBridgeError(
      `render-plan bridge options.capabilities getter threw: ${errorMessage(first.error)}`,
      RENDER_PLAN_BRIDGE_ERROR.INVALID_EXPORTS,
      { key: 'capabilities', cause: first.error },
    );
  }
  if (first.value !== undefined && first.value !== null) return first.value;
  const second = safeGet(options, 'airCoreCapabilities');
  if (!second.ok) {
    throw new RenderPlanBridgeError(
      `render-plan bridge options.airCoreCapabilities getter threw: ${errorMessage(second.error)}`,
      RENDER_PLAN_BRIDGE_ERROR.INVALID_EXPORTS,
      { key: 'airCoreCapabilities', cause: second.error },
    );
  }
  return second.value;
}

function withOptionCapabilities(binding, options) {
  if (binding.capabilities !== undefined && binding.capabilities !== null) return binding;
  const capabilities = optionWrapperCapabilities(options);
  if (capabilities === undefined || capabilities === null) return binding;
  return { ...binding, capabilities };
}

function readOption(options, key) {
  const result = safeGet(options, key);
  if (!result.ok) {
    throw new RenderPlanBridgeError(
      `render-plan bridge options.${key} getter threw: ${errorMessage(result.error)}`,
      RENDER_PLAN_BRIDGE_ERROR.INVALID_WASM_SOURCE,
      { key, cause: result.error },
    );
  }
  return result.value;
}

function firstPresentOption(options, keys) {
  for (const key of keys) {
    const value = readOption(options, key);
    if (value !== undefined && value !== null) return { key, value };
  }
  return null;
}

function pickDirectBinding(options) {
  const coreEntry = firstPresentOption(options, CORE_BINDING_KEYS);
  if (coreEntry) {
    const other = firstPresentOption(options, [...EXPORTS_BINDING_KEYS, ...INSTANCE_BINDING_KEYS]);
    if (other) {
      throw new RenderPlanBridgeError(
        `render-plan bridge options combine core binding (${coreEntry.key}) with ${other.key}`,
        RENDER_PLAN_BRIDGE_ERROR.INVALID_WASM_SOURCE,
        { conflict: [coreEntry.key, other.key] },
      );
    }
    const binding = extractBinding(coreEntry.value, true, coreEntry.key);
    if (!binding) {
      throw new RenderPlanBridgeError(
        `render-plan bridge options.${coreEntry.key} is not a unified-core exports/instance/wrapper binding`,
        RENDER_PLAN_BRIDGE_ERROR.INVALID_WASM_SOURCE,
        { key: coreEntry.key },
      );
    }
    return withOptionCapabilities(binding, options);
  }
  for (const key of [...EXPORTS_BINDING_KEYS, ...INSTANCE_BINDING_KEYS]) {
    const value = readOption(options, key);
    if (value === undefined || value === null) continue;
    const binding = extractBinding(value, false, key);
    if (binding) return withOptionCapabilities(binding, options);
  }
  for (const key of ['wasmBytes', 'embeddedBytes', 'wasmModule', 'WebAssemblyModule']) {
    const value = readOption(options, key);
    if (value === undefined || value === null || isThenable(value)) continue;
    const binding = extractBinding(value, false, key);
    if (binding) return withOptionCapabilities(binding, options);
  }
  for (const key of ['loadBytes', 'loadWasmBytes']) {
    const value = readOption(options, key);
    if (value === undefined || value === null || typeof value === 'function' || isThenable(value)) continue;
    const binding = extractBinding(value, false, key);
    if (binding) return withOptionCapabilities(binding, options);
  }
  return null;
}

function pickSource(options) {
  const candidates = [
    options.wasmModule,
    options.module,
    options.WebAssemblyModule,
    options.webAssemblyModule,
    options.wasmBytes,
    options.embeddedBytes,
    options.wasm,
    options.bytes,
  ];
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate !== null) return candidate;
  }
  for (const candidate of [options.loadBytes, options.loadWasmBytes]) {
    if (candidate === undefined || candidate === null) continue;
    if (typeof candidate === 'function' || isThenable(candidate)) continue;
    return candidate;
  }
  return undefined;
}

function pickLoader(options) {
  for (const candidate of [options.loadBytes, options.loadWasmBytes]) {
    if (typeof candidate === 'function' || isThenable(candidate)) return candidate;
  }
  return undefined;
}

function missingSourceError() {
  return new RenderPlanBridgeError(
    `render-plan wasm source is required: pass wasmBytes/embeddedBytes, a loadBytes function, a module, exports, or a unified-core { exports, memory } binding (${RENDER_PLAN_WASM_RELATIVE_PATH})`,
    RENDER_PLAN_BRIDGE_ERROR.INVALID_WASM_SOURCE,
    { expectedPath: RENDER_PLAN_WASM_RELATIVE_PATH },
  );
}

function asyncLoadRequired() {
  return new RenderPlanBridgeError(
    'render-plan wasm loading is asynchronous; use createRenderPlanBridgeAsync(...) or pass resolved bytes/exports',
    RENDER_PLAN_BRIDGE_ERROR.ASYNC_INSTANTIATE_REQUIRED,
  );
}

function loadBytesSync(loader) {
  if (isThenable(loader)) throw asyncLoadRequired();
  let loaded;
  try {
    loaded = loader();
  } catch (err) {
    if (err instanceof RenderPlanBridgeError) throw err;
    throw new RenderPlanBridgeError(
      `loadBytes failed: ${errorMessage(err)}`,
      RENDER_PLAN_BRIDGE_ERROR.INVALID_WASM_SOURCE,
      { cause: err },
    );
  }
  if (isThenable(loaded)) throw asyncLoadRequired();
  return loaded;
}

function resolveSourceSync(options) {
  const source = pickSource(options);
  if (source !== undefined) return source;
  const loader = pickLoader(options);
  if (loader !== undefined) {
    const loaded = loadBytesSync(loader);
    if (loaded !== undefined && loaded !== null) return loaded;
  }
  return undefined;
}

function kernelErrorCode(status) {
  switch (status) {
    case RENDER_PLAN_STATUS.INVALID_HANDLE:
      return RENDER_PLAN_BRIDGE_ERROR.KERNEL_INVALID_HANDLE;
    case RENDER_PLAN_STATUS.PROTOCOL_ERROR:
      return RENDER_PLAN_BRIDGE_ERROR.KERNEL_PROTOCOL_ERROR;
    case RENDER_PLAN_STATUS.UNSUPPORTED_FEATURE:
      return RENDER_PLAN_BRIDGE_ERROR.KERNEL_UNSUPPORTED_FEATURE;
    case RENDER_PLAN_STATUS.INVALID_ARGUMENT:
      return RENDER_PLAN_BRIDGE_ERROR.KERNEL_INVALID_ARGUMENT;
    default:
      return RENDER_PLAN_BRIDGE_ERROR.KERNEL_UNKNOWN_STATUS;
  }
}

// ---------------------------------------------------------------------------
// Output decoders (mirror test/air-render-plan-kernel/helpers.mjs)
// ---------------------------------------------------------------------------

function slice4(row, offset) {
  return [row[offset], row[offset + 1], row[offset + 2], row[offset + 3]];
}

export function decodeItemRows(itemWords) {
  const words = itemWords instanceof Float32Array ? itemWords : Float32Array.from(itemWords || []);
  const count = Math.floor(words.length / ITEM_STRIDE_FLOATS);
  const out = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const row = words.subarray(i * ITEM_STRIDE_FLOATS, (i + 1) * ITEM_STRIDE_FLOATS);
    out[i] = {
      kind: row[ITEM_OFF.KIND],
      role: row[ITEM_OFF.ROLE],
      nodeId: row[ITEM_OFF.NODE_ID],
      rect: slice4(row, ITEM_OFF.RECT),
      radius: slice4(row, ITEM_OFF.RADIUS),
      radiusY: row[ITEM_OFF.RADIUS_Y_PRESENT] ? slice4(row, ITEM_OFF.RADIUS_Y) : null,
      color: slice4(row, ITEM_OFF.COLOR),
      borderColor: slice4(row, ITEM_OFF.BORDER_COLOR),
      borderWidth: row[ITEM_OFF.BORDER_WIDTH],
      clipRect: row[ITEM_OFF.CLIP_PRESENT] ? slice4(row, ITEM_OFF.CLIP_RECT) : null,
      textureRef: row[ITEM_OFF.TEXTURE_REF_PRESENT] ? row[ITEM_OFF.TEXTURE_REF] : null,
      texOrAtlasPage: row[ITEM_OFF.TEX_PAGE],
      glyphUvs: row[ITEM_OFF.GLYPH_UVS_PRESENT] ? slice4(row, ITEM_OFF.GLYPH_UVS) : null,
      uvRect: row[ITEM_OFF.UV_RECT_PRESENT] ? slice4(row, ITEM_OFF.UV_RECT) : null,
      auxHandle: row[ITEM_OFF.AUX_HANDLE],
      flags: row[ITEM_OFF.FLAGS],
      opacity: row[ITEM_OFF.OPACITY],
      extra: slice4(row, ITEM_OFF.EXTRA),
      borderWidths: row[ITEM_OFF.BORDER_WIDTHS_PRESENT] ? slice4(row, ITEM_OFF.BORDER_WIDTHS) : null,
      aExtra: row[ITEM_OFF.A_EXTRA_PRESENT] ? slice4(row, ITEM_OFF.A_EXTRA) : null,
      borderStyle: row[ITEM_OFF.BORDER_STYLE_PRESENT] ? row[ITEM_OFF.BORDER_STYLE] : null,
      textStroke: row[ITEM_OFF.TEXT_STROKE_PRESENT]
        ? {
          width: row[ITEM_OFF.TEXT_STROKE_WIDTH],
          color: slice4(row, ITEM_OFF.TEXT_STROKE_COLOR),
        }
        : null,
      pseudo: row[ITEM_OFF.PSEUDO],
      placeholder: row[ITEM_OFF.PLACEHOLDER],
      textMeta: row[ITEM_OFF.TEXT_META],
      textMeta2: row[ITEM_OFF.TEXT_META2],
    };
  }
  return out;
}

/**
 * Decode the per-item transform matrix/origin table (stride 8:
 * `[m0, m1, m2, m3, m4, m5, originX, originY]`, mirroring `aMatLoc1` /
 * `aMatLoc2` from `renderPlanItemToInstanceFields`).
 */
export function decodeItemMatrixRows(itemMatrixWords) {
  const words = itemMatrixWords instanceof Float32Array
    ? itemMatrixWords
    : Float32Array.from(itemMatrixWords || []);
  const count = Math.floor(words.length / ITEM_MATRIX_STRIDE_FLOATS);
  const out = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const base = i * ITEM_MATRIX_STRIDE_FLOATS;
    out[i] = {
      matrix: [
        words[base + ITEM_MATRIX_OFF.MATRIX],
        words[base + ITEM_MATRIX_OFF.MATRIX + 1],
        words[base + ITEM_MATRIX_OFF.MATRIX + 2],
        words[base + ITEM_MATRIX_OFF.MATRIX + 3],
        words[base + ITEM_MATRIX_OFF.MATRIX + 4],
        words[base + ITEM_MATRIX_OFF.MATRIX + 5],
      ],
      origin: [
        words[base + ITEM_MATRIX_OFF.ORIGIN],
        words[base + ITEM_MATRIX_OFF.ORIGIN + 1],
      ],
    };
  }
  return out;
}

export function decodeBatchRows(batchWords) {
  const words = batchWords instanceof Uint32Array ? batchWords : Uint32Array.from(batchWords || []);
  const count = Math.floor(words.length / BATCH_STRIDE_U32);
  const out = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const base = i * BATCH_STRIDE_U32;
    out[i] = {
      firstInstance: words[base + BATCH_OFF.FIRST_INSTANCE],
      instanceCount: words[base + BATCH_OFF.INSTANCE_COUNT],
      kind: words[base + BATCH_OFF.KIND] | 0,
      texturePage: words[base + BATCH_OFF.TEXTURE_PAGE] | 0,
      hasGradient: words[base + BATCH_OFF.HAS_GRADIENT] === 1,
      hasClipPath: words[base + BATCH_OFF.HAS_CLIP_PATH] === 1,
      byteOffset: words[base + BATCH_OFF.BYTE_OFFSET],
      byteLength: words[base + BATCH_OFF.BYTE_LENGTH],
    };
  }
  return out;
}

/**
 * Per-instance `aClipRect` slices `[x, y, w, h]` (screen px; `[0, 0, -1, 0]`
 * is the no-clip sentinel).
 */
export function decodeInstanceClipRects(instances, count) {
  const n = count === undefined
    ? Math.floor(instances.length / INSTANCE_STRIDE_FLOATS)
    : count;
  const out = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const base = i * INSTANCE_STRIDE_FLOATS + INSTANCE_OFF.CLIP_RECT;
    out[i] = [instances[base], instances[base + 1], instances[base + 2], instances[base + 3]];
  }
  return out;
}

// ---------------------------------------------------------------------------
// Unified-core contract validation and shared memory resolution
// ---------------------------------------------------------------------------

function isArrayBufferLike(buffer) {
  if (!buffer || typeof buffer !== 'object') return false;
  let tag;
  try {
    tag = Object.prototype.toString.call(buffer);
  } catch {
    return false;
  }
  if (tag !== '[object ArrayBuffer]' && tag !== '[object SharedArrayBuffer]') return false;
  const length = safeGet(buffer, 'byteLength');
  return length.ok
    && typeof length.value === 'number'
    && Number.isFinite(length.value)
    && length.value > 0;
}

function validateBridgeMemory(memory, source) {
  if (!memory || (typeof memory !== 'object' && typeof memory !== 'function')) {
    throw new RenderPlanBridgeError(
      `render-plan memory (${source}) must be a WebAssembly.Memory-like object`,
      RENDER_PLAN_BRIDGE_ERROR.MEMORY_INVALID,
      { source, reason: 'not-object' },
    );
  }
  if (ArrayBuffer.isView(memory) || isArrayBufferLike(memory)) {
    throw new RenderPlanBridgeError(
      `render-plan memory (${source}) must be a memory object exposing .buffer, not a bare buffer/view`,
      RENDER_PLAN_BRIDGE_ERROR.MEMORY_INVALID,
      { source, reason: 'not-memory' },
    );
  }
  const buffer = safeGet(memory, 'buffer');
  if (!buffer.ok) {
    throw new RenderPlanBridgeError(
      `render-plan memory (${source}).buffer getter threw: ${errorMessage(buffer.error)}`,
      RENDER_PLAN_BRIDGE_ERROR.MEMORY_INVALID,
      { source, reason: 'buffer-getter', cause: buffer.error },
    );
  }
  if (!isArrayBufferLike(buffer.value)) {
    throw new RenderPlanBridgeError(
      `render-plan memory (${source}).buffer must be a non-empty ArrayBuffer`,
      RENDER_PLAN_BRIDGE_ERROR.MEMORY_INVALID,
      { source, reason: 'invalid-buffer' },
    );
  }
  return memory;
}

function resolveBridgeMemory(exportsObj, meta, options) {
  const sources = [];
  const add = (source, value) => {
    if (value !== undefined && value !== null) sources.push({ source, value });
  };
  const exportedMemory = safeGet(exportsObj, 'memory');
  if (!exportedMemory.ok) {
    throw new RenderPlanBridgeError(
      `render-plan wasm export memory getter threw: ${errorMessage(exportedMemory.error)}`,
      RENDER_PLAN_BRIDGE_ERROR.MEMORY_INVALID,
      { source: 'exports.memory', reason: 'exports-memory-getter', cause: exportedMemory.error },
    );
  }
  add('exports.memory', exportedMemory.value);
  add('binding.memory', meta.wrapperMemory);
  for (const key of MEMORY_OPTION_KEYS) {
    const result = safeGet(options, key);
    if (!result.ok) {
      throw new RenderPlanBridgeError(
        `render-plan bridge options.${key} getter threw: ${errorMessage(result.error)}`,
        RENDER_PLAN_BRIDGE_ERROR.MEMORY_INVALID,
        { source: `options.${key}`, key, reason: 'options-memory-getter', cause: result.error },
      );
    }
    add(`options.${key}`, result.value);
  }
  let chosen = null;
  let chosenSource = null;
  for (const entry of sources) {
    if (chosen === null) {
      chosen = entry.value;
      chosenSource = entry.source;
      continue;
    }
    if (entry.value === chosen) continue;
    throw new RenderPlanBridgeError(
      `render-plan conflicting shared memories injected (${chosenSource} vs ${entry.source})`,
      RENDER_PLAN_BRIDGE_ERROR.MEMORY_MISMATCH,
      { sources: [chosenSource, entry.source], reason: 'conflicting-memory' },
    );
  }
  if (chosen === null) return { memory: null };
  return { memory: validateBridgeMemory(chosen, chosenSource) };
}

function normalizeWrapperCapabilities(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const mask = safeGet(value, 'mask');
    if (mask.ok && typeof mask.value === 'number') return mask.value;
  }
  return value;
}

function validateCoreCapabilityMask(raw, source, abiVersion = RENDER_PLAN_BRIDGE_CORE_ABI_VERSION) {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > 0xffffffff) {
    throw new RenderPlanBridgeError(
      `render-plan unified-core capability mask from ${source} is not a u32: ${String(raw)}`,
      RENDER_PLAN_BRIDGE_ERROR.CAPABILITIES_INVALID,
      { source, reason: 'not-u32', capabilities: raw },
    );
  }
  const mask = raw >>> 0;
  if ((mask & RENDER_PLAN_BRIDGE_CORE_CAPABILITY.RESERVED) !== 0) {
    throw new RenderPlanBridgeError(
      `render-plan unified-core capability mask from ${source} sets reserved bit 0 (mask ${mask})`,
      RENDER_PLAN_BRIDGE_ERROR.CAPABILITIES_INVALID,
      { source, reason: 'reserved-bit-set', capabilities: mask },
    );
  }
  const knownMask = abiVersion === RENDER_PLAN_BRIDGE_CORE_ABI_VERSION_V4
    ? RENDER_PLAN_BRIDGE_CORE_KNOWN_CAPABILITIES_V4
    : abiVersion === RENDER_PLAN_BRIDGE_CORE_ABI_VERSION_V3
      ? RENDER_PLAN_BRIDGE_CORE_KNOWN_CAPABILITIES_V3
      : RENDER_PLAN_BRIDGE_CORE_KNOWN_CAPABILITIES;
  const outsideMask = (0xffffffff ^ knownMask) >>> 0;
  const unknownBits = ((mask & outsideMask) >>> 0);
  if (unknownBits !== 0) {
    throw new RenderPlanBridgeError(
      `render-plan unified-core capability mask from ${source} sets unknown bits ${unknownBits} (mask ${mask})`,
      RENDER_PLAN_BRIDGE_ERROR.CAPABILITIES_INVALID,
      { source, reason: 'unknown-bits', capabilities: mask, unknownBits },
    );
  }
  if ((mask & RENDER_PLAN_BRIDGE_CORE_CAPABILITY.RENDER) === 0) {
    throw new RenderPlanBridgeError(
      `render-plan unified-core capability mask ${mask} lacks the render namespace bit (${RENDER_PLAN_BRIDGE_CORE_CAPABILITY.RENDER})`,
      RENDER_PLAN_BRIDGE_ERROR.CAPABILITY_UNSUPPORTED,
      {
        source,
        capabilities: mask,
        namespace: 'render',
        requiredBit: RENDER_PLAN_BRIDGE_CORE_CAPABILITY.RENDER,
        required: RENDER_PLAN_BRIDGE_CORE_CAPABILITY.RENDER,
      },
    );
  }
  return mask;
}

function readCoreSurface(exportsObj) {
  const abi = readExportProp(exportsObj, 'air_core_abi_version');
  const caps = readExportProp(exportsObj, 'air_core_capabilities');
  let keys;
  try {
    keys = Object.keys(exportsObj);
  } catch (error) {
    throw new RenderPlanBridgeError(
      `render-plan wasm exports keys could not be read: ${errorMessage(error)}`,
      RENDER_PLAN_BRIDGE_ERROR.INVALID_EXPORTS,
      { cause: error },
    );
  }
  const hasOtherNamespace = keys.some(
    (key) => OTHER_NAMESPACE_PREFIXES.some((prefix) => key.startsWith(prefix)),
  );
  return {
    abi,
    caps,
    probePresent: abi !== undefined || caps !== undefined,
    hasOtherNamespace,
  };
}

function validateRenderPlanCoreContract(exportsObj, surface, wrapperCapabilities, explicitCore) {
  const wrapperPresent = wrapperCapabilities !== undefined && wrapperCapabilities !== null;
  const unified = Boolean(explicitCore || surface.probePresent || surface.hasOtherNamespace || wrapperPresent);
  if (!unified) {
    return Object.freeze({ unifiedCore: false, capabilities: null, coreAbiVersion: null });
  }
  const missing = [];
  if (typeof surface.abi !== 'function') missing.push('air_core_abi_version');
  if (typeof surface.caps !== 'function') missing.push('air_core_capabilities');
  if (missing.length > 0) {
    throw new RenderPlanBridgeError(
      `render-plan unified-core exports are missing ${missing.join(', ')}`,
      RENDER_PLAN_BRIDGE_ERROR.CORE_PROBES_MISSING,
      { missing, explicitCore: Boolean(explicitCore) },
    );
  }
  let abiVersion;
  try {
    abiVersion = surface.abi.call(exportsObj);
  } catch (error) {
    throw new RenderPlanBridgeError(
      `render-plan kernel air_core_abi_version() threw: ${errorMessage(error)}`,
      RENDER_PLAN_BRIDGE_ERROR.CORE_PROBE_FAILED,
      { probe: 'air_core_abi_version', cause: error },
    );
  }
  if (typeof abiVersion !== 'number'
    || !Number.isInteger(abiVersion)
    || RENDER_PLAN_BRIDGE_CORE_SUPPORTED_ABI_VERSIONS.indexOf(abiVersion) === -1) {
    throw new RenderPlanBridgeError(
      `render-plan unified-core ABI version ${String(abiVersion)} is unsupported (expected ${RENDER_PLAN_BRIDGE_CORE_SUPPORTED_ABI_VERSIONS.join(' or ')})`,
      RENDER_PLAN_BRIDGE_ERROR.CORE_ABI_VERSION_MISMATCH,
      { abiVersion, expected: RENDER_PLAN_BRIDGE_CORE_ABI_VERSION, supported: RENDER_PLAN_BRIDGE_CORE_SUPPORTED_ABI_VERSIONS },
    );
  }
  let rawMask;
  try {
    rawMask = surface.caps.call(exportsObj);
  } catch (error) {
    throw new RenderPlanBridgeError(
      `render-plan kernel air_core_capabilities() threw: ${errorMessage(error)}`,
      RENDER_PLAN_BRIDGE_ERROR.CORE_PROBE_FAILED,
      { probe: 'air_core_capabilities', cause: error },
    );
  }
  const exportMask = validateCoreCapabilityMask(rawMask, 'air_core_capabilities', abiVersion);
  if (wrapperPresent) {
    const wrapperMask = validateCoreCapabilityMask(
      normalizeWrapperCapabilities(wrapperCapabilities),
      'capabilities',
      abiVersion,
    );
    if (wrapperMask !== exportMask) {
      throw new RenderPlanBridgeError(
        `render-plan unified-core capabilities mask ${wrapperMask} disagrees with air_core_capabilities() mask ${exportMask}`,
        RENDER_PLAN_BRIDGE_ERROR.CAPABILITIES_INVALID,
        { reason: 'wrapper-mismatch', capabilities: wrapperMask, wrapperMask, exportMask },
      );
    }
  }
  return Object.freeze({
    unifiedCore: true,
    capabilities: exportMask,
    coreAbiVersion: abiVersion,
  });
}

// ---------------------------------------------------------------------------
// wasm loader (sync + async)
// ---------------------------------------------------------------------------

function createBridgeFromBinding(binding, options) {
  const meta = {
    source: binding.source,
    explicitCore: Boolean(binding.explicitCore),
    wrapperMemory: binding.memory,
    wrapperCapabilities: binding.capabilities,
  };
  return new RenderPlanBridge(binding.exports, options, meta);
}

function instantiateSync(source, options) {
  if (source === undefined || source === null) throw missingSourceError();
  if (isThenable(source)) throw asyncLoadRequired();
  const WA = resolveWebAssembly(options);
  const module = isWasmModuleLike(source, WA) ? source : null;

  if (typeof options.instantiate === 'function') {
    const input = module || normalizeWasmBytes(source, 'wasmBytes');
    let result;
    try {
      result = options.instantiate(input, options.imports || {});
    } catch (err) {
      throw wasmInstantiateError(err, 'injected instantiate failed');
    }
    if (isThenable(result)) {
      throw new RenderPlanBridgeError(
        'injected instantiate returned a Promise; use createRenderPlanBridgeAsync(...)',
        RENDER_PLAN_BRIDGE_ERROR.ASYNC_INSTANTIATE_REQUIRED,
      );
    }
    const binding = extractBinding(result, false, 'injected instantiate');
    if (!binding) {
      throw new RenderPlanBridgeError(
        'injected instantiate did not return wasm exports or an Instance',
        RENDER_PLAN_BRIDGE_ERROR.WASM_INSTANTIATE_FAILED,
      );
    }
    return binding;
  }

  if (!WA) {
    throw new RenderPlanBridgeError(
      'WebAssembly is not available; pass WebAssembly, wasmBytes, exports, or instantiate',
      RENDER_PLAN_BRIDGE_ERROR.WASM_UNAVAILABLE,
    );
  }
  let resolvedModule = module;
  if (!resolvedModule) {
    const u8 = normalizeWasmBytes(source, 'wasmBytes');
    try {
      resolvedModule = new WA.Module(u8);
    } catch (err) {
      throw new RenderPlanBridgeError(
        `failed to compile render-plan wasm: ${errorMessage(err)}`,
        RENDER_PLAN_BRIDGE_ERROR.WASM_COMPILE_FAILED,
        { cause: err },
      );
    }
  }
  if (typeof WA.Instance !== 'function') {
    throw new RenderPlanBridgeError(
      'WebAssembly.Instance constructor unavailable',
      RENDER_PLAN_BRIDGE_ERROR.WASM_UNAVAILABLE,
    );
  }
  try {
    const instance = new WA.Instance(resolvedModule, options.imports || {});
    const binding = extractBinding(instance, false, 'wasm');
    if (!binding) {
      throw new RenderPlanBridgeError(
        'render-plan wasm instance did not expose any exports',
        RENDER_PLAN_BRIDGE_ERROR.WASM_INSTANTIATE_FAILED,
      );
    }
    return binding;
  } catch (err) {
    if (err instanceof RenderPlanBridgeError) throw err;
    throw new RenderPlanBridgeError(
      `failed to instantiate render-plan wasm: ${errorMessage(err)}`,
      RENDER_PLAN_BRIDGE_ERROR.WASM_INSTANTIATE_FAILED,
      { cause: err },
    );
  }
}

/**
 * Synchronously create a `RenderPlanBridge` from wasm bytes
 * (`wasmBytes` / `embeddedBytes`), a `loadBytes` function (sync) or bytes
 * value, a `WebAssembly.Module`, an instantiated `WebAssembly.Instance` /
 * exports object, a unified-core `{ exports, memory }` wrapper/instance
 * (`core` / `unifiedCore` / `renderPlanCore` or an exports wrapper), or an
 * injected `instantiate(input, imports)` function.
 */
export function createRenderPlanBridge(options = {}) {
  if (!isPlainObject(options)) {
    throw new RenderPlanBridgeError(
      'createRenderPlanBridge expects an options object',
      RENDER_PLAN_BRIDGE_ERROR.INVALID_WASM_SOURCE,
    );
  }
  const direct = pickDirectBinding(options);
  if (direct) return createBridgeFromBinding(direct, options);
  const source = resolveSourceSync(options);
  const binding = instantiateSync(source, options);
  return createBridgeFromBinding(binding, options);
}

/**
 * Asynchronously create a `RenderPlanBridge` (awaits Promise wasm bytes /
 * `loadBytes` (function or Promise) and uses `WebAssembly.instantiate` or an
 * async injected `instantiate`). Unified-core `{ exports, memory }` bindings
 * are accepted synchronously through the same option keys as the sync factory.
 */
export async function createRenderPlanBridgeAsync(options = {}) {
  if (!isPlainObject(options)) {
    throw new RenderPlanBridgeError(
      'createRenderPlanBridgeAsync expects an options object',
      RENDER_PLAN_BRIDGE_ERROR.INVALID_WASM_SOURCE,
    );
  }
  const direct = pickDirectBinding(options);
  if (direct) return createBridgeFromBinding(direct, options);

  let source = pickSource(options);
  if (source === undefined) {
    const loader = pickLoader(options);
    if (loader !== undefined) {
      try {
        source = typeof loader === 'function' ? await loader() : await loader;
      } catch (err) {
        if (err instanceof RenderPlanBridgeError) throw err;
        throw new RenderPlanBridgeError(
          `loadBytes failed: ${errorMessage(err)}`,
          RENDER_PLAN_BRIDGE_ERROR.INVALID_WASM_SOURCE,
          { cause: err },
        );
      }
    }
  }
  if (source !== undefined && source !== null && isThenable(source)) source = await source;
  if (source === undefined || source === null) throw missingSourceError();

  const WA = resolveWebAssembly(options);
  const module = isWasmModuleLike(source, WA) ? source : null;

  if (typeof options.instantiate === 'function') {
    const input = module || normalizeWasmBytes(source, 'wasmBytes');
    let result;
    try {
      result = await options.instantiate(input, options.imports || {});
    } catch (err) {
      if (err instanceof RenderPlanBridgeError) throw err;
      throw wasmInstantiateError(err, 'injected async instantiate failed');
    }
    const binding = extractBinding(result, false, 'injected async instantiate');
    if (!binding) {
      throw new RenderPlanBridgeError(
        'injected instantiate did not return wasm exports or an Instance',
        RENDER_PLAN_BRIDGE_ERROR.WASM_INSTANTIATE_FAILED,
      );
    }
    return createBridgeFromBinding(binding, options);
  }

  if (!WA) {
    throw new RenderPlanBridgeError(
      'WebAssembly is not available; pass WebAssembly, wasmBytes, exports, or instantiate',
      RENDER_PLAN_BRIDGE_ERROR.WASM_UNAVAILABLE,
    );
  }

  if (typeof WA.instantiate === 'function') {
    let result;
    try {
      result = await WA.instantiate(module || normalizeWasmBytes(source, 'wasmBytes'), options.imports || {});
    } catch (err) {
      if (err instanceof RenderPlanBridgeError) throw err;
      throw wasmInstantiateError(err, 'async wasm instantiation failed');
    }
    const binding = extractBinding(result, false, 'async wasm instantiation');
    if (!binding) {
      throw new RenderPlanBridgeError(
        'WebAssembly.instantiate did not return wasm exports or an Instance',
        RENDER_PLAN_BRIDGE_ERROR.WASM_INSTANTIATE_FAILED,
      );
    }
    return createBridgeFromBinding(binding, options);
  }

  return createBridgeFromBinding(instantiateSync(module || source, options), options);
}

// ---------------------------------------------------------------------------
// Bridge
// ---------------------------------------------------------------------------

export class RenderPlanBridge {
  constructor(exportsObj, options = {}, bindingMeta = null) {
    if (!exportsObj || (typeof exportsObj !== 'object' && typeof exportsObj !== 'function')) {
      throw new RenderPlanBridgeError(
        'RenderPlanBridge requires a wasm exports object',
        RENDER_PLAN_BRIDGE_ERROR.INVALID_WASM_SOURCE,
      );
    }
    if (!looksLikeExports(exportsObj)) {
      const wrapped = safeGet(exportsObj, 'exports');
      if (wrapped.ok && wrapped.value && typeof wrapped.value === 'object') {
        const wrapperMemory = readWrapperMemory(exportsObj, 'RenderPlanBridge');
        const wrapperCapabilities = readWrapperCapabilities(exportsObj, 'RenderPlanBridge');
        const previous = bindingMeta && typeof bindingMeta === 'object' ? bindingMeta : {};
        bindingMeta = {
          ...previous,
          wrapperMemory: previous.wrapperMemory !== undefined ? previous.wrapperMemory : wrapperMemory,
          wrapperCapabilities: previous.wrapperCapabilities !== undefined
            ? previous.wrapperCapabilities
            : wrapperCapabilities,
        };
        exportsObj = wrapped.value;
      }
    }
    const opts = isPlainObject(options) ? options : {};
    const meta = bindingMeta && typeof bindingMeta === 'object' ? bindingMeta : {};
    const missing = [];
    for (const name of RENDER_PLAN_BRIDGE_REQUIRED_FUNCTIONS) {
      if (typeof readExportProp(exportsObj, name) !== 'function') missing.push(name);
    }
    const memoryInfo = resolveBridgeMemory(exportsObj, meta, opts);
    const coreSurface = readCoreSurface(exportsObj);
    const wrapperCapabilities = meta.wrapperCapabilities;
    const wrapperCapPresent = wrapperCapabilities !== undefined && wrapperCapabilities !== null;
    const unifiedRequested = Boolean(
      meta.explicitCore
      || coreSurface.probePresent
      || coreSurface.hasOtherNamespace
      || wrapperCapPresent,
    );
    if (missing.length > 0) {
      if (!memoryInfo.memory) missing.push('memory');
      throw new RenderPlanBridgeError(
        `render-plan wasm is missing required exports: ${missing.join(', ')}`,
        RENDER_PLAN_BRIDGE_ERROR.MISSING_EXPORT,
        { missing },
      );
    }
    if (!memoryInfo.memory) {
      if (unifiedRequested) {
        throw new RenderPlanBridgeError(
          'render-plan unified-core binding requires a shared memory (exports.memory, wrapper.memory, or injected memory)',
          RENDER_PLAN_BRIDGE_ERROR.MEMORY_INVALID,
          { reason: 'missing' },
        );
      }
      throw new RenderPlanBridgeError(
        'render-plan wasm is missing required exports: memory',
        RENDER_PLAN_BRIDGE_ERROR.MISSING_EXPORT,
        { missing: ['memory'] },
      );
    }
    const core = validateRenderPlanCoreContract(
      exportsObj,
      coreSurface,
      wrapperCapabilities,
      meta.explicitCore,
    );

    this._exports = exportsObj;
    this._memory = memoryInfo.memory;
    this._core = core;
    this._handle = 0;
    this._disposed = false;
    this._buildCount = 0;

    const abiVersion = exportsObj.air_render_abi_version() >>> 0;
    if (abiVersion !== RENDER_PLAN_BRIDGE_ABI_VERSION) {
      throw new RenderPlanBridgeError(
        `unsupported render-plan ABI version ${abiVersion} (expected ${RENDER_PLAN_BRIDGE_ABI_VERSION})`,
        RENDER_PLAN_BRIDGE_ERROR.ABI_VERSION_MISMATCH,
        { abiVersion, expected: RENDER_PLAN_BRIDGE_ABI_VERSION },
      );
    }
    const strides = {
      itemFloats: exportsObj.air_render_item_stride_floats() >>> 0,
      itemMatrixFloats: exportsObj.air_render_item_matrix_stride_floats() >>> 0,
      instanceFloats: exportsObj.air_render_instance_stride_floats() >>> 0,
      batchU32: exportsObj.air_render_batch_stride_u32() >>> 0,
      nodeU32: exportsObj.air_render_node_stride_u32() >>> 0,
      styleU32: exportsObj.air_render_style_stride_u32() >>> 0,
      runU32: exportsObj.air_render_run_stride_u32() >>> 0,
      glyphU32: exportsObj.air_render_glyph_stride_u32() >>> 0,
      gradientU32: exportsObj.air_render_gradient_stride_u32() >>> 0,
      gradientStopU32: exportsObj.air_render_gradient_stop_stride_u32() >>> 0,
      transformU32: exportsObj.air_render_transform_stride_u32() >>> 0,
    };
    const expected = {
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
    };
    for (const key of Object.keys(expected)) {
      if (strides[key] !== expected[key]) {
        throw new RenderPlanBridgeError(
          `render-plan wasm stride mismatch for ${key}: ${strides[key]} != ${expected[key]}`,
          RENDER_PLAN_BRIDGE_ERROR.STRIDE_MISMATCH,
          { stride: key, actual: strides[key], expected: expected[key] },
        );
      }
    }
    this._strides = Object.freeze(strides);
  }

  get abiVersion() {
    return RENDER_PLAN_BRIDGE_ABI_VERSION;
  }

  get strides() {
    return this._strides;
  }

  get isUnifiedCore() {
    return this._core.unifiedCore;
  }

  get coreAbiVersion() {
    return this._core.coreAbiVersion;
  }

  get capabilities() {
    return this._core.capabilities;
  }

  /** True when the injected core is ABI v3 or v4 (v3-or-better) with `CAP_ARENA_HANDOFF` and all three handoff exports. */
  get handoffAvailable() {
    if (!this._core.unifiedCore) return false;
    if (this._core.coreAbiVersion !== RENDER_PLAN_BRIDGE_CORE_ABI_VERSION_V3
      && this._core.coreAbiVersion !== RENDER_PLAN_BRIDGE_CORE_ABI_VERSION_V4) return false;
    if ((this._core.capabilities & CORE_HANDOFF_CAPABILITY) === 0) return false;
    for (const name of RENDER_PLAN_BRIDGE_HANDOFF_EXPORTS) {
      let value;
      try {
        value = this._exports[name];
      } catch (_getterError) {
        return false;
      }
      if (typeof value !== 'function') return false;
    }
    return true;
  }

  _requireHandoff(operation) {
    if (this.handoffAvailable) return;
    throw new RenderPlanBridgeError(
      `render-plan handoff segments are unavailable for ${operation} (core ABI ${String(this._core.coreAbiVersion)}, capabilities ${String(this._core.capabilities)}; need ABI 3 or 4 + CAP_ARENA_HANDOFF and the set_*_from_segment exports)`,
      RENDER_PLAN_BRIDGE_ERROR.HANDOFF_UNAVAILABLE,
      {
        operation,
        coreAbiVersion: this._core.coreAbiVersion,
        capabilities: this._core.capabilities,
        requiredCapability: CORE_HANDOFF_CAPABILITY,
        requiredExports: RENDER_PLAN_BRIDGE_HANDOFF_EXPORTS,
      },
    );
  }

  _handoffStatusError(handle, status, stage) {
    const code = status >>> 0;
    if (code === RENDER_PLAN_STATUS.PROTOCOL_ERROR) {
      const protocolError = this._readProtocolError(handle);
      const segment = renderProtocolErrorToSegmentError(protocolError);
      return new RenderPlanBridgeError(
        `render-plan handoff rejected at ${stage}: ${protocolError || 'protocol error'} (status 2)`,
        RENDER_PLAN_BRIDGE_ERROR.HANDOFF_REJECTED,
        {
          status: code,
          statusName: RENDER_PLAN_STATUS_NAME[code] || `STATUS_${code}`,
          stage,
          protocolError,
          segmentError: segment ? segment.code : null,
          segmentErrorName: segment ? segment.name : null,
        },
      );
    }
    if (code === RENDER_PLAN_STATUS.INVALID_HANDLE) {
      return new RenderPlanBridgeError(
        `render-plan handoff rejected at ${stage}: invalid session handle (status 1)`,
        RENDER_PLAN_BRIDGE_ERROR.KERNEL_INVALID_HANDLE,
        { status: code, statusName: 'INVALID_HANDLE', stage, protocolError: '' },
      );
    }
    return this._kernelError(handle, code, stage);
  }

  /**
   * Copy the `STYLE_ROWS` (kind 1) segment into the session style table via
   * `air_render_set_styles_from_segment` (ABI §11.9). Fail-closed when the
   * core lacks ABI 3+ / `CAP_ARENA_HANDOFF`; failed calls leave state unchanged.
   */
  setStylesFromSegment(segmentId) {
    if (this._disposed) {
      throw new RenderPlanBridgeError('render-plan bridge has been disposed', RENDER_PLAN_BRIDGE_ERROR.DISPOSED);
    }
    this._requireHandoff('set_styles_from_segment');
    const id = requireUint32(segmentId, 'stylesSegmentId');
    const handle = this._ensureSession();
    const status = this._exports.air_render_set_styles_from_segment(handle, id) >>> 0;
    if (status !== RENDER_PLAN_STATUS.OK) throw this._handoffStatusError(handle, status, 'set_styles_from_segment');
    return Object.freeze({ ok: true, status: 0, segmentId: id });
  }

  /**
   * Copy the non-canonical `STYLE_UST1` (kind 2) segment into the session via
   * `air_render_set_side_tables_from_segment` (ABI §11.9); canonical/empty
   * streams fail closed with a `handoff-*` protocol error.
   */
  setSideTablesFromSegment(segmentId) {
    if (this._disposed) {
      throw new RenderPlanBridgeError('render-plan bridge has been disposed', RENDER_PLAN_BRIDGE_ERROR.DISPOSED);
    }
    this._requireHandoff('set_side_tables_from_segment');
    const id = requireUint32(segmentId, 'sideTablesSegmentId');
    const handle = this._ensureSession();
    const status = this._exports.air_render_set_side_tables_from_segment(handle, id) >>> 0;
    if (status !== RENDER_PLAN_STATUS.OK) throw this._handoffStatusError(handle, status, 'set_side_tables_from_segment');
    return Object.freeze({ ok: true, status: 0, segmentId: id });
  }

  /**
   * Copy the `LAYOUT_TREE_LINKS` (kind 11) node rows and `LAYOUT_CHILDREN`
   * (kind 12) children CSR into the session via
   * `air_render_set_tree_from_segments` (ABI §11.9).
   */
  setTreeFromSegments(nodesSegmentId, childrenSegmentId) {
    if (this._disposed) {
      throw new RenderPlanBridgeError('render-plan bridge has been disposed', RENDER_PLAN_BRIDGE_ERROR.DISPOSED);
    }
    this._requireHandoff('set_tree_from_segments');
    const nodesId = requireUint32(nodesSegmentId, 'nodesSegmentId');
    const childrenId = requireUint32(childrenSegmentId, 'childrenSegmentId');
    const handle = this._ensureSession();
    const status = this._exports.air_render_set_tree_from_segments(handle, nodesId, childrenId) >>> 0;
    if (status !== RENDER_PLAN_STATUS.OK) throw this._handoffStatusError(handle, status, 'set_tree_from_segments');
    return Object.freeze({ ok: true, status: 0, nodesSegmentId: nodesId, childrenSegmentId: childrenId });
  }

  /**
   * Kernel-to-kernel build: consume `STYLE_ROWS` (styles), `LAYOUT_TREE_LINKS`
   * + `LAYOUT_CHILDREN` (tree) and optionally `STYLE_UST1` (side tables) from
   * handoff segments instead of JS-encoded word tables. `input.tables` must
   * leave `styles` / `nodes` / `children` empty (fail-closed on ambiguity);
   * runs, glyphs, gradients and transforms still come from the input tables.
   * Omitting `sideTablesSegmentId` leaves any previously set session side
   * tables unchanged (the staged `build()` path sets none).
   */
  buildFromSegments(input, segments) {
    if (this._disposed) {
      throw new RenderPlanBridgeError('render-plan bridge has been disposed', RENDER_PLAN_BRIDGE_ERROR.DISPOSED);
    }
    this._requireHandoff('build_from_segments');
    if (!isPlainObject(segments)) {
      throw new RenderPlanBridgeError(
        'render-plan buildFromSegments requires a segments object { stylesSegmentId, nodesSegmentId, childrenSegmentId, sideTablesSegmentId? }',
        RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
      );
    }
    const stylesSegmentId = requireUint32(segments.stylesSegmentId, 'segments.stylesSegmentId');
    const nodesSegmentId = requireUint32(segments.nodesSegmentId, 'segments.nodesSegmentId');
    const childrenSegmentId = requireUint32(segments.childrenSegmentId, 'segments.childrenSegmentId');
    const sideTablesSegmentId = segments.sideTablesSegmentId === undefined
      || segments.sideTablesSegmentId === null
      ? null
      : requireUint32(segments.sideTablesSegmentId, 'segments.sideTablesSegmentId');
    for (const [label, id] of [
      ['stylesSegmentId', stylesSegmentId],
      ['nodesSegmentId', nodesSegmentId],
      ['childrenSegmentId', childrenSegmentId],
      ['sideTablesSegmentId', sideTablesSegmentId],
    ]) {
      if (label !== 'sideTablesSegmentId' && id === 0) {
        throw new RenderPlanBridgeError(
          `render-plan buildFromSegments ${label} must be a live segment id (>= 1)`,
          RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
          { segment: label, value: id },
        );
      }
      if (label === 'sideTablesSegmentId' && id !== null && id === 0) {
        throw new RenderPlanBridgeError(
          'render-plan buildFromSegments sideTablesSegmentId must be a live segment id (>= 1) or omitted',
          RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
          { segment: label, value: id },
        );
      }
    }
    const { viewport, tables } = normalizeRenderPlanInput(input);
    if (tables.styles.length !== 0 || tables.nodes.length !== 0 || tables.children.length !== 0) {
      throw new RenderPlanBridgeError(
        'render-plan buildFromSegments consumes styles/nodes/children from handoff segments; input.tables.styles/nodes/children must be empty',
        RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
        {
          stylesWords: tables.styles.length,
          nodeWords: tables.nodes.length,
          childWords: tables.children.length,
        },
      );
    }
    const e = this._exports;
    const handle = this._ensureSession();

    let status = e.air_render_set_viewport(
      handle,
      viewport.width,
      viewport.height,
      viewport.dpr,
      viewport.scrollX,
      viewport.scrollY,
    ) >>> 0;
    if (status !== RENDER_PLAN_STATUS.OK) throw this._kernelError(handle, status, 'set_viewport');

    this.setTreeFromSegments(nodesSegmentId, childrenSegmentId);
    this.setStylesFromSegment(stylesSegmentId);
    if (sideTablesSegmentId !== null) this.setSideTablesFromSegment(sideTablesSegmentId);

    const stagedOnly = new Set(['runs', 'glyphs', 'gradients', 'gradientStops', 'transforms']);
    const pointers = this._stageTables(tables, stagedOnly);
    status = e.air_render_set_text(
      handle,
      pointers.runs,
      tables.runs.length,
      pointers.glyphs,
      tables.glyphs.length,
    ) >>> 0;
    if (status !== RENDER_PLAN_STATUS.OK) throw this._kernelError(handle, status, 'set_text');

    status = e.air_render_set_gradients(
      handle,
      pointers.gradients,
      tables.gradients.length,
      pointers.gradientStops,
      tables.gradientStops.length,
    ) >>> 0;
    if (status !== RENDER_PLAN_STATUS.OK) throw this._kernelError(handle, status, 'set_gradients');

    status = e.air_render_set_transforms(handle, pointers.transforms, tables.transforms.length) >>> 0;
    if (status !== RENDER_PLAN_STATUS.OK) throw this._kernelError(handle, status, 'set_transforms');

    status = e.air_render_build(handle) >>> 0;
    if (status !== RENDER_PLAN_STATUS.OK) throw this._kernelError(handle, status, 'build');

    this._buildCount += 1;
    return this._readOutputs(handle);
  }

  get handle() {
    return this._handle;
  }

  get disposed() {
    return this._disposed;
  }

  get buildCount() {
    return this._buildCount;
  }

  _ensureSession() {
    if (this._disposed) {
      throw new RenderPlanBridgeError(
        'render-plan bridge has been disposed',
        RENDER_PLAN_BRIDGE_ERROR.DISPOSED,
      );
    }
    if (this._handle === 0) {
      const handle = this._exports.air_render_session_new() >>> 0;
      if (handle === 0) {
        throw new RenderPlanBridgeError(
          'air_render_session_new returned 0',
          RENDER_PLAN_BRIDGE_ERROR.SESSION_NEW_FAILED,
        );
      }
      this._handle = handle;
    }
    return this._handle;
  }

  _readProtocolError(handle) {
    const e = this._exports;
    const len = e.air_render_protocol_error_len(handle) >>> 0;
    if (len === 0) return '';
    const ptr = e.air_render_protocol_error_ptr(handle) >>> 0;
    if (ptr === 0) return '';
    const bytes = new Uint8Array(this._memory.buffer, ptr, len);
    let out = '';
    for (let i = 0; i < len; i += 1) out += String.fromCharCode(bytes[i]);
    return out;
  }

  _kernelError(handle, status, stage) {
    const e = this._exports;
    const statusName = RENDER_PLAN_STATUS_NAME[status] || `STATUS_${status}`;
    const code = kernelErrorCode(status);
    if (status === RENDER_PLAN_STATUS.PROTOCOL_ERROR) {
      const protocolError = this._readProtocolError(handle);
      const message = `render-plan kernel protocol error${protocolError ? `: ${protocolError}` : ''} (stage ${stage})`;
      return new RenderPlanBridgeError(message, code, {
        status,
        statusName,
        stage,
        protocolError,
        feature: 0,
        featureName: null,
        nodeId: -1,
      });
    }
    if (status === RENDER_PLAN_STATUS.UNSUPPORTED_FEATURE) {
      const feature = e.air_render_unsupported_feature(handle) >>> 0;
      const nodeId = e.air_render_unsupported_node(handle) | 0;
      const featureName = RENDER_PLAN_BRIDGE_FEATURE_NAME[feature] || `feature-${feature}`;
      const message = `render-plan kernel unsupported feature ${feature} (${featureName}) at node ${nodeId} (stage ${stage})`;
      return new RenderPlanBridgeError(message, code, {
        status,
        statusName,
        stage,
        protocolError: '',
        feature,
        featureName,
        nodeId,
      });
    }
    return new RenderPlanBridgeError(
      `render-plan kernel status ${status} (${statusName}) at stage ${stage}`,
      code,
      {
        status,
        statusName,
        stage,
        protocolError: '',
        feature: 0,
        featureName: null,
        nodeId: -1,
      },
    );
  }

  _stageTables(tables, only = null) {
    const e = this._exports;
    const layout = [
      ['nodes', tables.nodes],
      ['children', tables.children],
      ['styles', tables.styles],
      ['runs', tables.runs],
      ['glyphs', tables.glyphs],
      ['gradients', tables.gradients],
      ['gradientStops', tables.gradientStops],
      ['transforms', tables.transforms],
    ].filter(([name]) => only === null || only.has(name));
    let totalWords = 0;
    for (let i = 0; i < layout.length; i += 1) totalWords += layout[i][1].length;
    const pointers = {};
    if (totalWords === 0) {
      for (let i = 0; i < layout.length; i += 1) pointers[layout[i][0]] = 0;
      return pointers;
    }
    const bytes = totalWords * 4;
    if (!Number.isSafeInteger(bytes) || bytes > RENDER_PLAN_STAGING_MAX_BYTES) {
      throw new RenderPlanBridgeError(
        `render-plan input tables need ${bytes} staging bytes, above the ${RENDER_PLAN_STAGING_MAX_BYTES}-byte staging cap`,
        RENDER_PLAN_BRIDGE_ERROR.STAGING_CAPACITY_EXCEEDED,
        { bytes, capBytes: RENDER_PLAN_STAGING_MAX_BYTES },
      );
    }
    const basePtr = e.air_render_input_ensure_capacity(bytes) >>> 0;
    if (basePtr === 0) {
      throw new RenderPlanBridgeError(
        `air_render_input_ensure_capacity returned null for ${bytes} bytes`,
        RENDER_PLAN_BRIDGE_ERROR.STAGING_CAPACITY_EXCEEDED,
        { bytes, capBytes: RENDER_PLAN_STAGING_MAX_BYTES },
      );
    }
    if (basePtr % 4 !== 0) {
      throw new RenderPlanBridgeError(
        `air_render_input_ensure_capacity returned misaligned pointer ${basePtr}`,
        RENDER_PLAN_BRIDGE_ERROR.STAGING_CAPACITY_EXCEEDED,
        { bytes, pointer: basePtr },
      );
    }
    const capacityBytes = (e.air_render_input_capacity_u32() >>> 0) * 4;
    if (capacityBytes < bytes) {
      throw new RenderPlanBridgeError(
        `air_render_input_capacity_u32 reported ${capacityBytes} bytes, below the ${bytes} staged bytes`,
        RENDER_PLAN_BRIDGE_ERROR.STAGING_CAPACITY_EXCEEDED,
        { bytes, capacityBytes, capBytes: RENDER_PLAN_STAGING_MAX_BYTES },
      );
    }
    // Fresh view after ensure_capacity (memory may have grown).
    const view = new Uint32Array(this._memory.buffer, basePtr, totalWords);
    let offset = 0;
    for (let i = 0; i < layout.length; i += 1) {
      const name = layout[i][0];
      const words = layout[i][1];
      if (words.length > 0) {
        view.set(words, offset);
        pointers[name] = basePtr + offset * 4;
      } else {
        pointers[name] = 0;
      }
      offset += words.length;
    }
    return pointers;
  }

  _readOutputs(handle) {
    const e = this._exports;
    const itemCount = e.air_render_item_count(handle) >>> 0;
    const instanceCount = e.air_render_instance_count(handle) >>> 0;
    const batchCount = e.air_render_batch_count(handle) >>> 0;

    let itemWords = new Float32Array(0);
    if (itemCount > 0) {
      const ptr = e.air_render_items_ptr(handle) >>> 0;
      if (ptr === 0) {
        throw new RenderPlanBridgeError(
          'air_render_items_ptr returned null with non-zero item count',
          RENDER_PLAN_BRIDGE_ERROR.INVALID_OUTPUT_POINTER,
          { itemCount },
        );
      }
      itemWords = new Float32Array(this._memory.buffer, ptr, itemCount * ITEM_STRIDE_FLOATS).slice();
    }

    let instances = new Float32Array(0);
    if (instanceCount > 0) {
      const ptr = e.air_render_instances_ptr(handle) >>> 0;
      if (ptr === 0) {
        throw new RenderPlanBridgeError(
          'air_render_instances_ptr returned null with non-zero instance count',
          RENDER_PLAN_BRIDGE_ERROR.INVALID_OUTPUT_POINTER,
          { instanceCount },
        );
      }
      instances = new Float32Array(this._memory.buffer, ptr, instanceCount * INSTANCE_STRIDE_FLOATS).slice();
    }

    let batchWords = new Uint32Array(0);
    if (batchCount > 0) {
      const ptr = e.air_render_batches_ptr(handle) >>> 0;
      if (ptr === 0) {
        throw new RenderPlanBridgeError(
          'air_render_batches_ptr returned null with non-zero batch count',
          RENDER_PLAN_BRIDGE_ERROR.INVALID_OUTPUT_POINTER,
          { batchCount },
        );
      }
      batchWords = new Uint32Array(this._memory.buffer, ptr, batchCount * BATCH_STRIDE_U32).slice();
    }

    const gradTablePresent = e.air_render_grad_table_present(handle) === 1;
    const gradTableLen = e.air_render_grad_table_len(handle) >>> 0;
    let gradTableData = new Float32Array(0);
    if (gradTableLen > 0) {
      const ptr = e.air_render_grad_table_ptr(handle) >>> 0;
      if (ptr === 0) {
        throw new RenderPlanBridgeError(
          'air_render_grad_table_ptr returned null with non-zero grad table length',
          RENDER_PLAN_BRIDGE_ERROR.INVALID_OUTPUT_POINTER,
          { gradTableLen },
        );
      }
      gradTableData = new Float32Array(this._memory.buffer, ptr, gradTableLen).slice();
    }
    let gradTable = null;
    if (gradTablePresent) {
      const stopCount = e.air_render_grad_table_stop_count(handle) >>> 0;
      const usedTexels = e.air_render_grad_table_used_texels(handle) >>> 0;
      gradTable = {
        present: true,
        len: gradTableLen,
        width: e.air_render_grad_table_width(handle) >>> 0,
        height: 1,
        stopCount,
        usedTexels,
        texelCount: usedTexels,
        version: e.air_render_grad_table_version(handle) >>> 0,
        texelsPerStop: 2,
        floatsPerStop: 8,
        data: gradTableData,
      };
    }

    let itemMatrixWords = new Float32Array(0);
    if (itemCount > 0) {
      const ptr = e.air_render_item_matrices_ptr(handle) >>> 0;
      if (ptr === 0) {
        throw new RenderPlanBridgeError(
          'air_render_item_matrices_ptr returned null with non-zero item count',
          RENDER_PLAN_BRIDGE_ERROR.INVALID_OUTPUT_POINTER,
          { itemCount },
        );
      }
      itemMatrixWords = new Float32Array(
        this._memory.buffer,
        ptr,
        itemCount * ITEM_MATRIX_STRIDE_FLOATS,
      ).slice();
    }

    const items = decodeItemRows(itemWords);
    const itemMatrices = decodeItemMatrixRows(itemMatrixWords);
    const batches = decodeBatchRows(batchWords);
    const clipRects = items.map((item) => item.clipRect);
    const instanceClipRects = decodeInstanceClipRects(instances, instanceCount);

    return {
      ok: true,
      status: RENDER_PLAN_STATUS.OK,
      planVersion: e.air_render_plan_version(handle) >>> 0,
      itemCount,
      instanceCount,
      batchCount,
      items,
      itemWords,
      itemMatrices,
      itemMatrixWords,
      instances,
      batches,
      batchWords,
      clipRects,
      instanceClipRects,
      gradTable,
      unsupportedFeature: 0,
      unsupportedNode: -1,
      protocolError: '',
    };
  }

  /**
   * Run one full kernel build over the given plan snapshot (raw ABI tables or
   * a `{ viewport, tables }` object; a `SceneBuilder.buildJsScene()` result is
   * accepted directly). Throws a `RenderPlanBridgeError` fail-closed on any
   * kernel failure; returns the decoded outputs on success.
   */
  build(input) {
    if (this._disposed) {
      throw new RenderPlanBridgeError(
        'render-plan bridge has been disposed',
        RENDER_PLAN_BRIDGE_ERROR.DISPOSED,
      );
    }
    const { viewport, tables } = normalizeRenderPlanInput(input);
    const e = this._exports;
    const handle = this._ensureSession();

    let status = e.air_render_set_viewport(
      handle,
      viewport.width,
      viewport.height,
      viewport.dpr,
      viewport.scrollX,
      viewport.scrollY,
    ) >>> 0;
    if (status !== RENDER_PLAN_STATUS.OK) throw this._kernelError(handle, status, 'set_viewport');

    const pointers = this._stageTables(tables);

    status = e.air_render_set_tree(
      handle,
      pointers.nodes,
      tables.nodes.length,
      pointers.children,
      tables.children.length,
    ) >>> 0;
    if (status !== RENDER_PLAN_STATUS.OK) throw this._kernelError(handle, status, 'set_tree');

    status = e.air_render_set_styles(handle, pointers.styles, tables.styles.length) >>> 0;
    if (status !== RENDER_PLAN_STATUS.OK) throw this._kernelError(handle, status, 'set_styles');

    status = e.air_render_set_text(
      handle,
      pointers.runs,
      tables.runs.length,
      pointers.glyphs,
      tables.glyphs.length,
    ) >>> 0;
    if (status !== RENDER_PLAN_STATUS.OK) throw this._kernelError(handle, status, 'set_text');

    status = e.air_render_set_gradients(
      handle,
      pointers.gradients,
      tables.gradients.length,
      pointers.gradientStops,
      tables.gradientStops.length,
    ) >>> 0;
    if (status !== RENDER_PLAN_STATUS.OK) throw this._kernelError(handle, status, 'set_gradients');

    status = e.air_render_set_transforms(handle, pointers.transforms, tables.transforms.length) >>> 0;
    if (status !== RENDER_PLAN_STATUS.OK) throw this._kernelError(handle, status, 'set_transforms');

    status = e.air_render_build(handle) >>> 0;
    if (status !== RENDER_PLAN_STATUS.OK) throw this._kernelError(handle, status, 'build');

    this._buildCount += 1;
    return this._readOutputs(handle);
  }

  /**
   * Non-throwing build: `{ ok: true, result }` on success, `{ ok: false, error }`
   * with the fail-closed `RenderPlanBridgeError` on kernel/input failure.
   */
  tryBuild(input) {
    try {
      return { ok: true, result: this.build(input) };
    } catch (error) {
      if (error instanceof RenderPlanBridgeError) return { ok: false, error };
      throw error;
    }
  }

  /**
   * Encode a structured JSON snapshot and build it (`buildSnapshot` is
   * `build(encodeRenderPlanSnapshot(snapshot))`).
   */
  buildSnapshot(snapshot) {
    return this.build(encodeRenderPlanSnapshot(snapshot));
  }

  dispose() {
    if (this._disposed) return false;
    this._disposed = true;
    if (this._handle !== 0) {
      const freed = this._exports.air_render_session_free(this._handle) >>> 0;
      this._handle = 0;
      return freed === 1;
    }
    return false;
  }
}

// ---------------------------------------------------------------------------
// Input normalization (raw ABI word tables)
// ---------------------------------------------------------------------------

const TABLE_SPECS = Object.freeze([
  ['nodes', NODE_STRIDE_U32],
  ['children', 1],
  ['styles', STYLE_STRIDE_U32],
  ['runs', RUN_STRIDE_U32],
  ['glyphs', GLYPH_STRIDE_U32],
  ['gradients', GRADIENT_STRIDE_U32],
  ['gradientStops', GRADIENT_STOP_STRIDE_U32],
  ['transforms', TRANSFORM_STRIDE_U32],
]);

function normalizeViewport(raw) {
  if (!isPlainObject(raw)) {
    throw new RenderPlanBridgeError(
      'render-plan input requires a viewport object { width, height, dpr?, scrollX?, scrollY? }',
      RENDER_PLAN_BRIDGE_ERROR.INVALID_VIEWPORT,
    );
  }
  const readNumber = (value, fallback, field) => {
    if (value === undefined || value === null) return fallback;
    if (typeof value !== 'number') {
      throw new RenderPlanBridgeError(
        `viewport.${field} must be a number, got ${typeof value}`,
        RENDER_PLAN_BRIDGE_ERROR.INVALID_VIEWPORT,
        { field },
      );
    }
    return value;
  };
  const scrollXRaw = raw.scrollX !== undefined ? raw.scrollX : raw.scroll_x;
  const scrollYRaw = raw.scrollY !== undefined ? raw.scrollY : raw.scroll_y;
  return {
    width: readNumber(raw.width, 0, 'width'),
    height: readNumber(raw.height, 0, 'height'),
    dpr: readNumber(raw.dpr, 1, 'dpr'),
    scrollX: readNumber(scrollXRaw, 0, 'scrollX'),
    scrollY: readNumber(scrollYRaw, 0, 'scrollY'),
  };
}

function normalizeWordTable(value, name, stride) {
  if (value === undefined || value === null) return new Uint32Array(0);
  let words;
  if (value instanceof Uint32Array) {
    words = value;
  } else if (value instanceof Int32Array) {
    words = new Uint32Array(value.buffer, value.byteOffset, value.length);
  } else if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const v = value[i];
      if (typeof v !== 'number' || Number.isNaN(v) || !Number.isFinite(v)) {
        throw new RenderPlanBridgeError(
          `table ${name}[${i}] must be a finite number`,
          RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
          { table: name, index: i },
        );
      }
    }
    words = Uint32Array.from(value);
  } else if (ArrayBuffer.isView(value) && value.BYTES_PER_ELEMENT === 4) {
    words = Uint32Array.from(value);
  } else {
    throw new RenderPlanBridgeError(
      `table ${name} must be a Uint32Array, Int32Array, or number array`,
      RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
      { table: name },
    );
  }
  if (stride > 1 && words.length % stride !== 0) {
    throw new RenderPlanBridgeError(
      `table ${name} word length ${words.length} is not aligned to stride ${stride}`,
      RENDER_PLAN_BRIDGE_ERROR.TABLE_LENGTH_NOT_ALIGNED,
      { table: name, length: words.length, stride },
    );
  }
  return words;
}

function normalizeTables(input) {
  const source = input.tables !== undefined && input.tables !== null ? input.tables : input;
  if (!isPlainObject(source)) {
    throw new RenderPlanBridgeError(
      'render-plan input requires a tables object',
      RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
    );
  }
  const out = {
    nodes: null,
    children: null,
    styles: null,
    runs: null,
    glyphs: null,
    gradients: null,
    gradientStops: null,
    transforms: null,
  };
  for (let i = 0; i < TABLE_SPECS.length; i += 1) {
    const name = TABLE_SPECS[i][0];
    const stride = TABLE_SPECS[i][1];
    out[name] = normalizeWordTable(source[name], name, stride);
  }
  return out;
}

/**
 * Normalize a raw render-plan build input
 * (`{ viewport, tables }` / `{ viewport, nodes, children, ... }`).
 */
export function normalizeRenderPlanInput(input) {
  if (!isPlainObject(input)) {
    throw new RenderPlanBridgeError(
      'render-plan build input must be an object { viewport, tables }',
      RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
    );
  }
  return {
    viewport: normalizeViewport(input.viewport),
    tables: normalizeTables(input),
  };
}

// ---------------------------------------------------------------------------
// Structured JSON snapshot encoder
// ---------------------------------------------------------------------------

const BORDER_STYLE_CODES = Object.freeze({ none: 0, solid: 1, dashed: 2, dotted: 3 });
const VISIBILITY_CODES = Object.freeze({ visible: 0, hidden: 1, collapse: 2 });

const STYLE_SIDE_REF_WORDS = Object.freeze({
  shadowRef: 109,
  clipShapeRef: 111,
  filterRef: 112,
  backdropFilterRef: 113,
  bgLayersRef: 114,
  gridTracksRef: 115,
  animationsRef: 116,
  textExtrasRef: 117,
  tableStyleRef: 118,
  imagesRef: 119,
});

const STYLE_SPECIAL_KEYS = new Set([
  'borderWidths',
  'borderStyle',
  'bgColor',
  'color',
  'borderColor',
  'radius',
  'visibility',
  'gradRef',
  'transformRef',
  ...Object.keys(STYLE_SIDE_REF_WORDS),
]);

const RUN_NEXT_NONE = 0xffffffff;

function requireFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RenderPlanBridgeError(
      `${label} must be a finite number`,
      RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
      { field: label },
    );
  }
  return value;
}

function requireUint32(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RenderPlanBridgeError(
      `${label} must be a uint32 integer`,
      RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
      { field: label },
    );
  }
  return value >>> 0;
}

function requireRect4(value, label) {
  if (!Array.isArray(value) || value.length !== 4) {
    throw new RenderPlanBridgeError(
      `${label} must be a 4-number array [x, y, w, h]`,
      RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
      { field: label },
    );
  }
  return value;
}

function normalizeColorInput(raw, fallback, label) {
  if (raw === undefined || raw === null) return fallback ? fallback.slice() : null;
  let r;
  let g;
  let b;
  let a;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    if (raw.length < 3) {
      throw new RenderPlanBridgeError(`${label} must have at least 3 color channels`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT, { field: label });
    }
    r = Number(raw[0]);
    g = Number(raw[1]);
    b = Number(raw[2]);
    a = raw.length >= 4 ? Number(raw[3]) : 1;
  } else if (typeof raw === 'object') {
    r = raw.r !== undefined ? Number(raw.r) : Number(raw.R);
    g = raw.g !== undefined ? Number(raw.g) : Number(raw.G);
    b = raw.b !== undefined ? Number(raw.b) : Number(raw.B);
    const aRaw = raw.a !== undefined ? raw.a : (raw.A !== undefined ? raw.A : (raw.alpha !== undefined ? raw.alpha : 1));
    a = Number(aRaw);
  } else {
    throw new RenderPlanBridgeError(`${label} must be a color array or { r, g, b, a } object`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT, { field: label });
  }
  if (![r, g, b, a].every(Number.isFinite)) {
    throw new RenderPlanBridgeError(`${label} channels must be finite numbers`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT, { field: label });
  }
  return [r, g, b, a];
}

function encodeStyleRowFromObject(style, label) {
  if (style instanceof Uint32Array || style instanceof Int32Array || Array.isArray(style)) {
    if (style.length !== STYLE_STRIDE_U32) {
      throw new RenderPlanBridgeError(`${label} must be a ${STYLE_STRIDE_U32}-word row or a style object`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT, { field: label });
    }
    const row = new Uint32Array(STYLE_STRIDE_U32);
    for (let i = 0; i < STYLE_STRIDE_U32; i += 1) {
      if (typeof style[i] !== 'number' || !Number.isFinite(style[i])) {
        throw new RenderPlanBridgeError(`${label}[${i}] must be a finite word`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT, { field: label });
      }
      row[i] = style[i] >>> 0;
    }
    return row;
  }
  if (!isPlainObject(style)) {
    throw new RenderPlanBridgeError(`${label} must be a style object or 128-word row`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT, { field: label });
  }
  const fields = {};
  for (const key of Object.keys(style)) {
    if (STYLE_SPECIAL_KEYS.has(key)) continue;
    fields[key] = style[key];
  }
  if (style.borderWidths !== undefined && style.borderWidths !== null) {
    if (!Array.isArray(style.borderWidths) || style.borderWidths.length !== 4) {
      throw new RenderPlanBridgeError(`${label}.borderWidths must be a 4-number array`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT, { field: `${label}.borderWidths` });
    }
    fields.borderTopWidth = style.borderWidths[0];
    fields.borderRightWidth = style.borderWidths[1];
    fields.borderBottomWidth = style.borderWidths[2];
    fields.borderLeftWidth = style.borderWidths[3];
  }
  let row;
  try {
    row = encodeStyleRecordV2(fields);
  } catch (err) {
    throw new RenderPlanBridgeError(
      `${label} is not a valid StyleRecord v2 field object: ${errorMessage(err)}`,
      RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
      { cause: err },
    );
  }

  const borderStyle = style.borderStyle === undefined ? 'none' : style.borderStyle;
  let borderStyleCode;
  if (typeof borderStyle === 'string') {
    if (!OWN.call(BORDER_STYLE_CODES, borderStyle)) {
      throw new RenderPlanBridgeError(`${label}.borderStyle must be one of none/solid/dashed/dotted`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT, { field: `${label}.borderStyle` });
    }
    borderStyleCode = BORDER_STYLE_CODES[borderStyle];
  } else if (typeof borderStyle === 'number' && Number.isInteger(borderStyle)) {
    borderStyleCode = borderStyle >>> 0;
  } else {
    throw new RenderPlanBridgeError(`${label}.borderStyle must be a string or integer code`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT, { field: `${label}.borderStyle` });
  }
  row[86] = borderStyleCode;

  const visibility = style.visibility === undefined ? 'visible' : style.visibility;
  let visibilityCode;
  if (typeof visibility === 'string') {
    if (!OWN.call(VISIBILITY_CODES, visibility)) {
      throw new RenderPlanBridgeError(`${label}.visibility must be visible/hidden/collapse`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT, { field: `${label}.visibility` });
    }
    visibilityCode = VISIBILITY_CODES[visibility];
  } else if (typeof visibility === 'number' && Number.isInteger(visibility)) {
    visibilityCode = visibility >>> 0;
  } else {
    throw new RenderPlanBridgeError(`${label}.visibility must be a string or integer code`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT, { field: `${label}.visibility` });
  }
  row[87] = visibilityCode;

  const bgColor = normalizeColorInput(style.bgColor, [0, 0, 0, 0], `${label}.bgColor`);
  const color = normalizeColorInput(style.color, [0, 0, 0, 1], `${label}.color`);
  const borderColor = normalizeColorInput(style.borderColor, [0, 0, 0, 1], `${label}.borderColor`);
  let radius;
  if (style.radius === undefined || style.radius === null) radius = [0, 0, 0, 0];
  else if (Array.isArray(style.radius) && style.radius.length === 4) radius = style.radius;
  else throw new RenderPlanBridgeError(`${label}.radius must be a 4-number array`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT, { field: `${label}.radius` });
  for (let i = 0; i < 4; i += 1) {
    row[89 + i] = f32Bits(bgColor[i]);
    row[93 + i] = f32Bits(color[i]);
    row[97 + i] = f32Bits(borderColor[i]);
    row[101 + i] = f32Bits(radius[i]);
  }

  if (style.gradRef !== undefined && style.gradRef !== null) {
    if (typeof style.gradRef !== 'number' || !Number.isInteger(style.gradRef) || style.gradRef < 0 || style.gradRef >= 0xffffffff) {
      throw new RenderPlanBridgeError(`${label}.gradRef must be a non-negative integer handle`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT, { field: `${label}.gradRef` });
    }
    row[108] = (style.gradRef + 1) >>> 0;
  }
  if (style.transformRef !== undefined && style.transformRef !== null) {
    if (typeof style.transformRef !== 'number' || !Number.isInteger(style.transformRef) || style.transformRef < 0 || style.transformRef >= 0xffffffff) {
      throw new RenderPlanBridgeError(`${label}.transformRef must be a non-negative integer handle`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT, { field: `${label}.transformRef` });
    }
    row[110] = (style.transformRef + 1) >>> 0;
  }
  for (const [key, word] of Object.entries(STYLE_SIDE_REF_WORDS)) {
    const v = style[key];
    if (v !== undefined && v !== null) row[word] = requireUint32(v, `${label}.${key}`);
  }
  return row;
}

function encodeGlyphRow(glyph, label) {
  if (!isPlainObject(glyph)) {
    throw new RenderPlanBridgeError(`${label} must be a glyph object`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT);
  }
  const rect = requireRect4(glyph.rect, `${label}.rect`);
  for (let i = 0; i < 4; i += 1) requireFiniteNumber(rect[i], `${label}.rect[${i}]`);
  const uvs = glyph.uvs === undefined || glyph.uvs === null
    ? [0, 0, 1, 1]
    : requireRect4(glyph.uvs, `${label}.uvs`);
  for (let i = 0; i < 4; i += 1) requireFiniteNumber(uvs[i], `${label}.uvs[${i}]`);
  const color = glyph.color === undefined || glyph.color === null
    ? null
    : normalizeColorInput(glyph.color, null, `${label}.color`);
  const textureRef = glyph.textureRef === undefined || glyph.textureRef === null
    ? null
    : requireFiniteNumber(glyph.textureRef, `${label}.textureRef`);
  let stroke = null;
  if (glyph.stroke !== undefined && glyph.stroke !== null) {
    if (!isPlainObject(glyph.stroke)) {
      throw new RenderPlanBridgeError(`${label}.stroke must be { width, color }`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT);
    }
    stroke = {
      width: requireFiniteNumber(glyph.stroke.width, `${label}.stroke.width`),
      color: normalizeColorInput(glyph.stroke.color, [0, 0, 0, 1], `${label}.stroke.color`),
    };
  }
  const row = new Array(GLYPH_STRIDE_U32).fill(0);
  for (let i = 0; i < 4; i += 1) {
    row[i] = f32Bits(rect[i]);
    row[4 + i] = f32Bits(uvs[i]);
    row[8 + i] = f32Bits(color ? color[i] : 0);
    row[15 + i] = f32Bits(stroke ? stroke.color[i] : 0);
  }
  row[12] = (color ? 1 : 0) | (textureRef !== null ? 2 : 0);
  row[13] = f32Bits(textureRef === null ? 0 : textureRef);
  row[14] = f32Bits(stroke ? stroke.width : 0);
  return row;
}

function encodeRunRow(run, runIndex, totalRuns, baseRunIndex, glyphRows, label) {
  if (!isPlainObject(run)) {
    throw new RenderPlanBridgeError(`${label} must be a run object`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT);
  }
  let rectRaw = null;
  let hasRect = false;
  if (run.rect !== undefined && run.rect !== null) {
    rectRaw = requireRect4(run.rect, `${label}.rect`);
    hasRect = rectRaw.every((v) => typeof v === 'number' && Number.isFinite(v));
  }
  const runColor = run.color === undefined || run.color === null
    ? null
    : normalizeColorInput(run.color, null, `${label}.color`);
  const runTexture = run.textureRef === undefined || run.textureRef === null
    ? null
    : requireFiniteNumber(run.textureRef, `${label}.textureRef`);

  const glyphStart = glyphRows.length;
  const glyphs = Array.isArray(run.glyphs) ? run.glyphs : [];
  for (let i = 0; i < glyphs.length; i += 1) {
    glyphRows.push(encodeGlyphRow(glyphs[i], `${label}.glyphs[${i}]`));
  }
  let glyphStartOut = glyphStart;
  let glyphCountOut = glyphRows.length - glyphStart;
  if (glyphs.length === 0 && (run.glyphStart !== undefined || run.glyphCount !== undefined)) {
    glyphStartOut = requireUint32(run.glyphStart === undefined ? 0 : run.glyphStart, `${label}.glyphStart`);
    glyphCountOut = requireUint32(run.glyphCount === undefined ? 0 : run.glyphCount, `${label}.glyphCount`);
  }

  const row = new Array(RUN_STRIDE_U32).fill(0);
  if (hasRect) {
    for (let i = 0; i < 4; i += 1) row[i] = f32Bits(rectRaw[i]);
  }
  row[4] = glyphStartOut >>> 0;
  row[5] = glyphCountOut >>> 0;
  row[6] = (runColor ? 1 : 0) | (runTexture !== null ? 2 : 0) | (hasRect ? 4 : 0);
  for (let i = 0; i < 4; i += 1) row[7 + i] = f32Bits(runColor ? runColor[i] : 0);
  row[11] = f32Bits(runTexture === null ? 0 : runTexture);
  if (run.nextRun !== undefined && run.nextRun !== null) {
    row[12] = requireUint32(run.nextRun, `${label}.nextRun`);
  } else if (runIndex < 0) {
    row[12] = RUN_NEXT_NONE;
  } else {
    row[12] = runIndex < totalRuns - 1 ? (baseRunIndex + runIndex + 1) >>> 0 : RUN_NEXT_NONE;
  }
  return row;
}

function encodeGradientRows(gradient, gradientRows, stopRows, label) {
  if (!isPlainObject(gradient)) {
    throw new RenderPlanBridgeError(`${label} must be a gradient object`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT);
  }
  const row = new Array(GRADIENT_STRIDE_U32).fill(0);
  const kindRaw = gradient.kind !== undefined ? gradient.kind : gradient.type;
  const kindCode = kindRaw === 'radial' || kindRaw === 1
    ? 1
    : (kindRaw === undefined || kindRaw === null || kindRaw === 'linear' || kindRaw === 0 ? 0 : null);
  if (kindCode === null) {
    throw new RenderPlanBridgeError(`${label}.kind must be 'linear' or 'radial'`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT, { field: `${label}.kind` });
  }
  row[0] = kindCode;
  row[1] = gradient.repeating === true ? 1 : 0;

  const angleRaw = gradient.angle !== undefined && gradient.angle !== null
    ? gradient.angle
    : (gradient.angleDeg !== undefined && gradient.angleDeg !== null ? gradient.angleDeg : undefined);
  const finiteOrNaN = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : NaN);
  row[2] = f32Bits(typeof angleRaw === 'number' && Number.isFinite(angleRaw) ? angleRaw : NaN);
  row[3] = f32Bits(finiteOrNaN(gradient.radius));
  row[4] = f32Bits(finiteOrNaN(gradient.rx));
  row[5] = f32Bits(finiteOrNaN(gradient.ry));
  row[6] = f32Bits(finiteOrNaN(gradient.centerX !== undefined ? gradient.centerX : gradient.cx));
  row[7] = f32Bits(finiteOrNaN(gradient.centerY !== undefined ? gradient.centerY : gradient.cy));

  const stops = Array.isArray(gradient.stops) ? gradient.stops : [];
  const stopStart = stopRows.length;
  for (let i = 0; i < stops.length; i += 1) {
    const stop = stops[i];
    const srow = new Array(GRADIENT_STOP_STRIDE_U32).fill(0);
    let rawOffset = null;
    let rawColor = null;
    if (Array.isArray(stop) && stop.length >= 2) {
      rawOffset = stop[0] === null || stop[0] === undefined ? null : Number(stop[0]);
      rawColor = stop[1];
    } else if (isPlainObject(stop)) {
      const raw = stop.offset !== undefined && stop.offset !== null
        ? stop.offset
        : (stop.position !== undefined && stop.position !== null
          ? stop.position
          : (stop.pos !== undefined && stop.pos !== null ? stop.pos : null));
      rawOffset = typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
      rawColor = stop.color;
    }
    if (rawOffset !== null && !Number.isFinite(rawOffset)) {
      throw new RenderPlanBridgeError(`${label}.stops[${i}] offset must be a finite number or null`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT);
    }
    srow[0] = f32Bits(rawOffset !== null ? rawOffset : NaN);
    let color = [NaN, NaN, NaN, NaN];
    if (Array.isArray(rawColor) || ArrayBuffer.isView(rawColor)) {
      if (rawColor.length >= 3) {
        color = [
          Number(rawColor[0]),
          Number(rawColor[1]),
          Number(rawColor[2]),
          rawColor.length >= 4 ? Number(rawColor[3]) : 1,
        ];
      }
    } else if (rawColor && typeof rawColor === 'object') {
      const r = rawColor.r !== undefined ? rawColor.r : rawColor.R;
      const g = rawColor.g !== undefined ? rawColor.g : rawColor.G;
      const b = rawColor.b !== undefined ? rawColor.b : rawColor.B;
      const a = rawColor.a !== undefined
        ? rawColor.a
        : (rawColor.A !== undefined ? rawColor.A : (rawColor.alpha !== undefined ? rawColor.alpha : 1));
      color = [Number(r), Number(g), Number(b), Number(a)];
    }
    for (let k = 0; k < 4; k += 1) {
      const v = color[k];
      srow[1 + k] = f32Bits(typeof v === 'number' && Number.isFinite(v) ? v : NaN);
    }
    stopRows.push(srow);
  }
  row[8] = stopStart >>> 0;
  row[9] = stops.length >>> 0;

  const descriptor = typeof gradient.descriptor === 'string' ? gradient.descriptor : '';
  if (descriptor.length > 0) {
    if (descriptor.length > 64) {
      throw new RenderPlanBridgeError(`${label}.descriptor exceeds 64 ASCII bytes`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT);
    }
    for (let i = 0; i < descriptor.length; i += 1) {
      const code = descriptor.charCodeAt(i);
      if (code >= 0x80) {
        throw new RenderPlanBridgeError(`${label}.descriptor must be ASCII for the kernel slice`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT);
      }
      row[12 + (i >> 2)] |= code << ((i & 3) * 8);
    }
    row[10] = descriptor.length;
  }
  gradientRows.push(row);
  return gradientRows.length - 1;
}

function flattenWordRows(rows, stride, label) {
  const out = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!Array.isArray(row) && !(row instanceof Uint32Array) && !(row instanceof Int32Array)) {
      throw new RenderPlanBridgeError(`${label}[${i}] must be a ${stride}-word row`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT);
    }
    if (row.length !== stride) {
      throw new RenderPlanBridgeError(`${label}[${i}] must have length ${stride}`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT);
    }
    for (let k = 0; k < stride; k += 1) out.push(row[k] >>> 0);
  }
  return Uint32Array.from(out);
}

const ORIGIN_AXIS_NUMBER_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|%)?$/;

function normalizeOriginToken(raw, label) {
  if (typeof raw === 'string') {
    const tokens = raw.trim().split(/[\s,]+/).filter((t) => t !== '');
    if (tokens.length === 0 || tokens.length > 3) {
      throw new RenderPlanBridgeError(
        `${label} is not a valid transform-origin token`,
        RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
        { field: label },
      );
    }
    const low = tokens.map((t) => t.toLowerCase());
    const isYKeyword = (t) => t === 'top' || t === 'bottom';
    if (tokens.length === 1) {
      return isYKeyword(low[0])
        ? { x: '50%', y: tokens[0] }
        : { x: tokens[0], y: '50%' };
    }
    if (isYKeyword(low[0]) && !isYKeyword(low[1])) return { x: tokens[1], y: tokens[0] };
    const isXKeyword = (t) => t === 'left' || t === 'right';
    if (isXKeyword(low[1]) && !isXKeyword(low[0])) return { x: tokens[1], y: tokens[0] };
    return { x: tokens[0], y: tokens[1] };
  }
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    if (raw.length === 0) {
      throw new RenderPlanBridgeError(
        `${label} is not a valid transform-origin token`,
        RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
        { field: label },
      );
    }
    const x = raw[0];
    const y = raw.length > 1 ? raw[1] : undefined;
    if ((typeof x !== 'number' && typeof x !== 'string')
      || (y !== undefined && typeof y !== 'number' && typeof y !== 'string')) {
      throw new RenderPlanBridgeError(
        `${label} is not a valid transform-origin token`,
        RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
        { field: label },
      );
    }
    return { x, y: y === undefined ? '50%' : y };
  }
  if (isPlainObject(raw)) {
    const x = raw.x;
    const y = raw.y;
    if (x === undefined && y === undefined) {
      throw new RenderPlanBridgeError(
        `${label} is not a valid transform-origin token`,
        RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
        { field: label },
      );
    }
    if ((x !== undefined && typeof x !== 'number' && typeof x !== 'string')
      || (y !== undefined && typeof y !== 'number' && typeof y !== 'string')) {
      throw new RenderPlanBridgeError(
        `${label} is not a valid transform-origin token`,
        RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
        { field: label },
      );
    }
    return { x: x === undefined ? '50%' : x, y: y === undefined ? '50%' : y };
  }
  throw new RenderPlanBridgeError(
    `${label} must be a transform-origin string, [x, y], or { x, y }`,
    RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
    { field: label },
  );
}

function encodeOriginAxis(token, axis) {
  if (typeof token === 'number') {
    return Number.isFinite(token) ? { unit: 1, value: token } : { unit: 6, value: 0 };
  }
  if (typeof token !== 'string') return { unit: 6, value: 0 };
  const t = token.trim().toLowerCase();
  if (t === '') return { unit: 6, value: 0 };
  if (t === 'center') return { unit: 3, value: 0 };
  if (axis === 'x') {
    if (t === 'left') return { unit: 4, value: 0 };
    if (t === 'right') return { unit: 5, value: 0 };
  } else {
    if (t === 'top') return { unit: 4, value: 0 };
    if (t === 'bottom') return { unit: 5, value: 0 };
  }
  const m = ORIGIN_AXIS_NUMBER_RE.exec(t);
  if (!m) return { unit: 6, value: 0 };
  const v = Number(m[1]);
  if (!Number.isFinite(v)) return { unit: 6, value: 0 };
  return { unit: (!m[2] || m[2] === 'px') ? 1 : 2, value: v };
}

function requireFinitePair(value, label) {
  if (!Array.isArray(value) && !ArrayBuffer.isView(value)) {
    throw new RenderPlanBridgeError(`${label} must be a 2-number array`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT, { field: label });
  }
  if (value.length !== 2) {
    throw new RenderPlanBridgeError(`${label} must have length 2`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT, { field: label });
  }
  return [
    requireFiniteNumber(value[0], `${label}[0]`),
    requireFiniteNumber(value[1], `${label}[1]`),
  ];
}

function encodeTransformRow(transform, label) {
  if (transform instanceof Uint32Array || transform instanceof Int32Array || Array.isArray(transform)) {
    if (transform.length !== TRANSFORM_STRIDE_U32) {
      throw new RenderPlanBridgeError(`${label} must be a ${TRANSFORM_STRIDE_U32}-word row or a transform object`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT, { field: label });
    }
    const row = new Uint32Array(TRANSFORM_STRIDE_U32);
    for (let i = 0; i < TRANSFORM_STRIDE_U32; i += 1) {
      if (typeof transform[i] !== 'number' || !Number.isFinite(transform[i])) {
        throw new RenderPlanBridgeError(`${label}[${i}] must be a finite word`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT, { field: label });
      }
      row[i] = transform[i] >>> 0;
    }
    return row;
  }
  if (!isPlainObject(transform)) {
    throw new RenderPlanBridgeError(`${label} must be a transform object or ${TRANSFORM_STRIDE_U32}-word row`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT, { field: label });
  }

  let matrix = [1, 0, 0, 1, 0, 0];
  if (transform.matrix !== undefined && transform.matrix !== null) {
    if ((!Array.isArray(transform.matrix) && !ArrayBuffer.isView(transform.matrix))
      || transform.matrix.length !== 6) {
      throw new RenderPlanBridgeError(`${label}.matrix must be a 6-number array`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT, { field: `${label}.matrix` });
    }
    matrix = [];
    for (let i = 0; i < 6; i += 1) {
      matrix.push(requireFiniteNumber(transform.matrix[i], `${label}.matrix[${i}]`));
    }
  }

  let pctW = [0, 0];
  let pctH = [0, 0];
  if (transform.pctW !== undefined && transform.pctW !== null) {
    pctW = requireFinitePair(transform.pctW, `${label}.pctW`);
  } else if (transform.pctX !== undefined && transform.pctX !== null) {
    pctW = [requireFiniteNumber(transform.pctX, `${label}.pctX`), 0];
  }
  if (transform.pctH !== undefined && transform.pctH !== null) {
    pctH = requireFinitePair(transform.pctH, `${label}.pctH`);
  } else if (transform.pctY !== undefined && transform.pctY !== null) {
    pctH = [0, requireFiniteNumber(transform.pctY, `${label}.pctY`)];
  }

  const originToken = transform.origin === undefined || transform.origin === null
    ? null
    : normalizeOriginToken(transform.origin, `${label}.origin`);
  const baked = transform.bakedShift === undefined || transform.bakedShift === null
    ? null
    : requireFinitePair(transform.bakedShift, `${label}.bakedShift`);

  const row = new Array(TRANSFORM_STRIDE_U32).fill(0);
  for (let i = 0; i < 6; i += 1) row[TRANSFORM_OFF.MATRIX + i] = f32Bits(matrix[i]);
  row[TRANSFORM_OFF.PCT_W] = f32Bits(pctW[0]);
  row[TRANSFORM_OFF.PCT_W + 1] = f32Bits(pctW[1]);
  row[TRANSFORM_OFF.PCT_H] = f32Bits(pctH[0]);
  row[TRANSFORM_OFF.PCT_H + 1] = f32Bits(pctH[1]);
  let flags = 0;
  if (originToken !== null) {
    flags |= TRANSFORM_FLAG_ORIGIN_PRESENT;
    const ax = encodeOriginAxis(originToken.x, 'x');
    const ay = encodeOriginAxis(originToken.y, 'y');
    row[TRANSFORM_OFF.ORIGIN_X_UNIT] = ax.unit >>> 0;
    row[TRANSFORM_OFF.ORIGIN_X_VALUE] = f32Bits(ax.value);
    row[TRANSFORM_OFF.ORIGIN_Y_UNIT] = ay.unit >>> 0;
    row[TRANSFORM_OFF.ORIGIN_Y_VALUE] = f32Bits(ay.value);
  }
  if (baked !== null) {
    flags |= TRANSFORM_FLAG_BAKED_SHIFT;
    row[TRANSFORM_OFF.BAKED_X] = f32Bits(baked[0]);
    row[TRANSFORM_OFF.BAKED_Y] = f32Bits(baked[1]);
  }
  row[TRANSFORM_OFF.FLAGS] = flags >>> 0;
  return row;
}

/**
 * Encode a structured JSON render-plan snapshot into normalized `{ viewport,
 * tables }` suitable for `bridge.build(...)`. See the module header for the
 * snapshot shape.
 */
export function encodeRenderPlanSnapshot(snapshot) {
  if (!isPlainObject(snapshot)) {
    throw new RenderPlanBridgeError(
      'encodeRenderPlanSnapshot expects a snapshot object',
      RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
    );
  }
  const viewport = normalizeViewport(snapshot.viewport);
  if (isPlainObject(snapshot.tables)) {
    return { viewport, tables: normalizeTables(snapshot) };
  }
  if (!Array.isArray(snapshot.nodes)) {
    throw new RenderPlanBridgeError(
      'render-plan snapshot requires a nodes array',
      RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
    );
  }
  const nodesIn = snapshot.nodes;

  // Style rows: predeclared snapshot.styles first, inline node.style rows after.
  const styleRows = [];
  if (snapshot.styles !== undefined && snapshot.styles !== null) {
    if (!Array.isArray(snapshot.styles)) {
      throw new RenderPlanBridgeError('snapshot.styles must be an array', RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT);
    }
    for (let i = 0; i < snapshot.styles.length; i += 1) {
      styleRows.push(encodeStyleRowFromObject(snapshot.styles[i], `styles[${i}]`));
    }
  }

  const runRows = [];
  const glyphRows = [];
  if (snapshot.runs !== undefined && snapshot.runs !== null) {
    if (!Array.isArray(snapshot.runs)) {
      throw new RenderPlanBridgeError('snapshot.runs must be an array', RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT);
    }
    if (Array.isArray(snapshot.glyphs) && snapshot.glyphs.length > 0) {
      const isWordRows = !isPlainObject(snapshot.glyphs[0]);
      if (isWordRows) {
        const flat = flattenWordRows(snapshot.glyphs, GLYPH_STRIDE_U32, 'glyphs');
        for (let i = 0; i < flat.length; i += GLYPH_STRIDE_U32) {
          glyphRows.push(Array.from(flat.subarray(i, i + GLYPH_STRIDE_U32)));
        }
      } else {
        for (let i = 0; i < snapshot.glyphs.length; i += 1) {
          glyphRows.push(encodeGlyphRow(snapshot.glyphs[i], `glyphs[${i}]`));
        }
      }
    }
    const runIsWordRows = snapshot.runs.length > 0 && !isPlainObject(snapshot.runs[0]);
    if (runIsWordRows) {
      const flat = flattenWordRows(snapshot.runs, RUN_STRIDE_U32, 'runs');
      for (let i = 0; i < flat.length; i += RUN_STRIDE_U32) {
        runRows.push(Array.from(flat.subarray(i, i + RUN_STRIDE_U32)));
      }
    } else {
      for (let i = 0; i < snapshot.runs.length; i += 1) {
        runRows.push(encodeRunRow(snapshot.runs[i], -1, snapshot.runs.length, 0, glyphRows, `runs[${i}]`));
      }
    }
  }

  // Gradients.
  const gradientRows = [];
  const gradientStopRows = [];
  if (snapshot.gradients !== undefined && snapshot.gradients !== null) {
    if (!Array.isArray(snapshot.gradients)) {
      throw new RenderPlanBridgeError('snapshot.gradients must be an array', RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT);
    }
    const first = snapshot.gradients[0];
    const isRawRows = first !== undefined && first !== null && !isPlainObject(first);
    if (isRawRows) {
      const flatRows = flattenWordRows(snapshot.gradients, GRADIENT_STRIDE_U32, 'gradients');
      for (let i = 0; i < flatRows.length; i += GRADIENT_STRIDE_U32) {
        gradientRows.push(Array.from(flatRows.subarray(i, i + GRADIENT_STRIDE_U32)));
      }
      const stopRowsIn = snapshot.gradientStops;
      if (stopRowsIn !== undefined && stopRowsIn !== null) {
        const stopList = Array.isArray(stopRowsIn) || ArrayBuffer.isView(stopRowsIn)
          ? Array.from(stopRowsIn)
          : null;
        if (!stopList) {
          throw new RenderPlanBridgeError('snapshot.gradientStops must be a number array or array of rows', RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT);
        }
        if (stopList.length > 0 && Array.isArray(stopList[0])) {
          for (let i = 0; i < stopList.length; i += 1) {
            const srow = stopList[i];
            if (!Array.isArray(srow) && !(srow instanceof Uint32Array)) {
              throw new RenderPlanBridgeError(`gradientStops[${i}] must be a 8-word row`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT);
            }
            gradientStopRows.push(Array.from(srow));
          }
        } else {
          if (stopList.length % GRADIENT_STOP_STRIDE_U32 !== 0) {
            throw new RenderPlanBridgeError('snapshot.gradientStops length must be aligned to stride 8', RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT);
          }
          for (let i = 0; i < stopList.length; i += GRADIENT_STOP_STRIDE_U32) {
            gradientStopRows.push(stopList.slice(i, i + GRADIENT_STOP_STRIDE_U32));
          }
        }
      }
    } else {
      for (let i = 0; i < snapshot.gradients.length; i += 1) {
        encodeGradientRows(snapshot.gradients[i], gradientRows, gradientStopRows, `gradients[${i}]`);
      }
    }
  }

  // Transforms.
  const transformRows = [];
  if (snapshot.transforms !== undefined && snapshot.transforms !== null) {
    if (!Array.isArray(snapshot.transforms)) {
      throw new RenderPlanBridgeError('snapshot.transforms must be an array', RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT);
    }
    const first = snapshot.transforms[0];
    const isRawRows = first !== undefined && first !== null
      && (Array.isArray(first) || first instanceof Uint32Array || first instanceof Int32Array);
    if (isRawRows) {
      const flatRows = flattenWordRows(snapshot.transforms, TRANSFORM_STRIDE_U32, 'transforms');
      for (let i = 0; i < flatRows.length; i += TRANSFORM_STRIDE_U32) {
        transformRows.push(Array.from(flatRows.subarray(i, i + TRANSFORM_STRIDE_U32)));
      }
    } else {
      for (let i = 0; i < snapshot.transforms.length; i += 1) {
        transformRows.push(encodeTransformRow(snapshot.transforms[i], `transforms[${i}]`));
      }
    }
  }

  // Nodes + derived children CSR.
  const nodeCount = nodesIn.length;
  const parentIndex = new Array(nodeCount);
  const childCounts = new Array(nodeCount).fill(0);
  for (let i = 0; i < nodeCount; i += 1) {
    const node = nodesIn[i];
    if (!isPlainObject(node)) {
      throw new RenderPlanBridgeError(`nodes[${i}] must be a node object`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT);
    }
    const parent = node.parent === undefined ? -1 : requireFiniteNumber(node.parent, `nodes[${i}].parent`);
    if (!Number.isInteger(parent) || parent < -1 || parent >= nodeCount) {
      throw new RenderPlanBridgeError(`nodes[${i}].parent index out of range`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT, { node: i });
    }
    if (i === 0 && parent !== -1) {
      throw new RenderPlanBridgeError('nodes[0].parent must be -1 (root)', RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT);
    }
    parentIndex[i] = parent;
    if (parent >= 0 && i > 0) childCounts[parent] += 1;
  }
  const childStarts = new Array(nodeCount);
  let childCursor = 0;
  for (let i = 0; i < nodeCount; i += 1) {
    childStarts[i] = childCursor;
    childCursor += childCounts[i];
  }
  const childrenWords = new Uint32Array(childCursor);
  const fillCursor = childStarts.slice();
  for (let i = 1; i < nodeCount; i += 1) {
    const parent = parentIndex[i];
    if (parent >= 0) {
      childrenWords[fillCursor[parent]] = i;
      fillCursor[parent] += 1;
    }
  }

  const nodeWords = new Uint32Array(nodeCount * NODE_STRIDE_U32);
  for (let i = 0; i < nodeCount; i += 1) {
    const node = nodesIn[i];
    const base = i * NODE_STRIDE_U32;
    let styleRow;
    const styleIsIndex = typeof node.styleRow === 'number'
      || (node.styleRow === undefined && typeof node.style === 'number');
    if (styleIsIndex) {
      styleRow = requireUint32(node.styleRow !== undefined ? node.styleRow : node.style, `nodes[${i}].styleRow`);
      if (styleRow >= styleRows.length) {
        throw new RenderPlanBridgeError(`nodes[${i}].styleRow ${styleRow} is out of range`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT);
      }
    } else if (node.style !== undefined && node.style !== null) {
      const row = encodeStyleRowFromObject(node.style, `nodes[${i}].style`);
      styleRows.push(row);
      styleRow = styleRows.length - 1;
    } else {
      styleRows.push(encodeStyleRowFromObject({}, `nodes[${i}].style`));
      styleRow = styleRows.length - 1;
    }

    const kindRaw = node.kind === undefined ? 0 : node.kind;
    let kind;
    if (kindRaw === 'element' || kindRaw === 0) kind = 0;
    else if (kindRaw === 'text' || kindRaw === 1) kind = 1;
    else {
      throw new RenderPlanBridgeError(`nodes[${i}].kind must be 'element'|'text'|0|1`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT);
    }

    let rectRaw = null;
    if (node.rect !== undefined && node.rect !== null) {
      rectRaw = requireRect4(node.rect, `nodes[${i}].rect`);
    }

    let runRow = RUN_NEXT_NONE;
    if (node.runs !== undefined && node.runs !== null) {
      if (!Array.isArray(node.runs)) {
        throw new RenderPlanBridgeError(`nodes[${i}].runs must be an array`, RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT);
      }
      if (node.runs.length > 0) {
        const baseRunRow = runRows.length;
        for (let j = 0; j < node.runs.length; j += 1) {
          runRows.push(encodeRunRow(node.runs[j], j, node.runs.length, baseRunRow, glyphRows, `nodes[${i}].runs[${j}]`));
        }
        runRow = baseRunRow >>> 0;
      }
    } else if (node.runRow !== undefined && node.runRow !== null) {
      runRow = requireUint32(node.runRow, `nodes[${i}].runRow`);
    }

    nodeWords[base + 0] = parentIndex[i] < 0 ? 0xffffffff : parentIndex[i] >>> 0;
    nodeWords[base + 1] = childStarts[i] >>> 0;
    nodeWords[base + 2] = childCounts[i] >>> 0;
    nodeWords[base + 3] = node.nodeId === undefined ? 0xffffffff : (node.nodeId | 0) >>> 0;
    nodeWords[base + 4] = styleRow >>> 0;
    nodeWords[base + 5] = runRow >>> 0;
    nodeWords[base + 6] = kind >>> 0;
    nodeWords[base + 7] = rectRaw ? 1 : 0;
    if (rectRaw) {
      for (let k = 0; k < 4; k += 1) nodeWords[base + 8 + k] = f32Bits(rectRaw[k]);
    }
  }

  const styleWords = new Uint32Array(styleRows.length * STYLE_STRIDE_U32);
  for (let i = 0; i < styleRows.length; i += 1) {
    styleWords.set(styleRows[i], i * STYLE_STRIDE_U32);
  }
  const runWords = new Uint32Array(runRows.length * RUN_STRIDE_U32);
  for (let i = 0; i < runRows.length; i += 1) {
    runWords.set(runRows[i], i * RUN_STRIDE_U32);
  }
  const glyphWords = new Uint32Array(glyphRows.length * GLYPH_STRIDE_U32);
  for (let i = 0; i < glyphRows.length; i += 1) {
    glyphWords.set(glyphRows[i], i * GLYPH_STRIDE_U32);
  }
  const gradientWords = new Uint32Array(gradientRows.length * GRADIENT_STRIDE_U32);
  for (let i = 0; i < gradientRows.length; i += 1) {
    gradientWords.set(gradientRows[i], i * GRADIENT_STRIDE_U32);
  }
  const gradientStopWords = new Uint32Array(gradientStopRows.length * GRADIENT_STOP_STRIDE_U32);
  for (let i = 0; i < gradientStopRows.length; i += 1) {
    gradientStopWords.set(gradientStopRows[i], i * GRADIENT_STOP_STRIDE_U32);
  }
  const transformWords = new Uint32Array(transformRows.length * TRANSFORM_STRIDE_U32);
  for (let i = 0; i < transformRows.length; i += 1) {
    transformWords.set(transformRows[i], i * TRANSFORM_STRIDE_U32);
  }

  return {
    viewport,
    tables: {
      nodes: nodeWords,
      children: childrenWords,
      styles: styleWords,
      runs: runWords,
      glyphs: glyphWords,
      gradients: gradientWords,
      gradientStops: gradientStopWords,
      transforms: transformWords,
    },
  };
}