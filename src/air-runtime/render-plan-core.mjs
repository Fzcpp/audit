/**
 * M259: production render-plan staging adapter for the unified-core render
 * kernel (`air_render_*` ABI v3, Core ABI v2/v3).
 *
 * This module replaces the retired bridge-based path (`air-kernel-bridge`)
 * for the production render-plan consumer: it validates a unified-core
 * binding (`{ exports, memory }`), stages the per-build render inputs (node
 * tree/children CSR, StyleRecord v2 rows, text runs/glyphs, non-canonical
 * UST1 side tables, optional Core ABI v3 handoff segments), invokes
 * `air_render_build`, and decodes the count-gated outputs (items 72 f32,
 * item matrices 8 f32, instances 44 f32, batches 8 u32, gradient table, clip
 * table, draw map, text-shadow table) into a runtime-compatible plan-like
 * result plus packed buffers.
 *
 * Core binding validation (fail-closed, typed `RenderPlanCoreError`):
 *   - Core ABI version 2 or 3 (`air_core_abi_version()`), capability mask
 *     validated through `capability-router.mjs` (`validateCapabilities`,
 *     `canUseCore`) with the render namespace bit (0x8) AND `CAP_RENDER_EXT`
 *     (0x800) set, shared memory (`exports.memory`) and the render kernel ABI
 *     version 3;
 *   - required render exports per profile: 43 v1 exports
 *     (`CORE_RENDER_EXPORTS`), 52 under Core ABI 2 (`CORE_RENDER_EXPORTS_V2`,
 *     includes `air_render_set_side_tables`, text-shadow, clip-table and draw
 *     map exports) and 55 under Core ABI 3 (`CORE_RENDER_EXPORTS_V3`, adds the
 *     three handoff segment consumers); Core ABI 2 requires 52, Core ABI 3
 *     requires 55 (the 43-export surface lacks RENDER_EXT and fails closed);
 *   - every stride probe matches the ABI v3 row layouts.
 *
 * Staging normalization contract (documented, tested):
 *   - Host-owned side-ref words 115 (gridTracks), 116 (animations) and 118
 *     (tableStyles) are stripped (zeroed) from a copy of every staged
 *     StyleRecord v2 row (`SIDE_TABLE_HOST_OWNED_WORDS`). Render-paint words
 *     108..114, 117 and 119 are never dropped: an unsupported paint feature
 *     surfaces as the kernel's `STATUS_UNSUPPORTED_FEATURE` code or as an
 *     adapter pre-scan rejection. Word 119 (images) follows the M255 emitter
 *     contract (only set for real image / non-default object-fit or position)
 *     and reaches the kernel unchanged.
 *   - rev1 StyleRecord v2 rows: on a Core ABI 3 binding the row is staged
 *     unchanged (kernel `abi-v3` accepts rev1 after validating reserved words
 *     126/127); on a Core ABI 2 binding the row is explicitly downgraded to
 *     rev0 after `decodeStyleRecordV2Strict` validates the rev1 payload
 *     (word 0 = 0, words 120..127 = 0). The rev1 payload words carry host /
 *     layout fields only (displayOverride, textOverflow, verticalAlign,
 *     fontChainId, transformPctFlags) that the render kernel never consumes;
 *     paint words 1..119 are untouched. Schema rev >= 2 fails closed.
 *   - Adapter pre-scan rejects features the kernel cannot see (typed codes):
 *     pseudo elements (`STAGING_UNSUPPORTED_PSEUDO`), residual legacy paint
 *     fields not represented in the 128-word row — mix-blend-mode, isolation,
 *     outline / native form-control declarations (`STAGING_UNSUPPORTED_LEGACY_EXTRAS`), images / SVG resources
 *     (`STAGING_UNSUPPORTED_RESOURCE`), active animation/transition sampling
 *     inputs (`STAGING_UNSUPPORTED_ANIMATION`), text features without a row
 *     slot — run/glyph text-fill/text-shadow, run-level stroke, glyph-level
 *     decoration/text-gradient, background-clip:text layer-list / legacy
 *     gradient sources, >22 text-gradient stops, gradient directions / length
 *     stops, ellipsis under an ancestor overflow clip (`STAGING_UNSUPPORTED_TEXT`),
 *     layout-baked `%` translation shifts (`resolvedTransform`,
 *     `STAGING_UNSUPPORTED_BAKED_TRANSFORM`) and silently dropped legacy paint
 *     channels whose row ref is 0 (`STAGING_UNSUPPORTED_STYLE`).
 *   - M268 S2c text metadata: text decoration / selection / ellipsis /
 *     background-clip:text gradient fill are staged as descriptor rows
 *     appended to the styles input table (magic 0x53430000 | kind 1..5;
 *     TEXT_PAINT id in the text node rect_flags bits 8..31, decoration /
 *     ellipsis ids in run words 13/14, selected flag in glyph flags bit 2)
 *     and decoded back into item metadata + the textDecorations /
 *     selectionHighlights mirrors (documented in ABI.md "S2c").
 *
 * Output mapping (kernel -> runtime plan):
 *   - item role codes 1..10 map to the JS role names (`background`, `border`,
 *     `glyph`, `gradient`, `shadow`, `backdrop-blur`, `filter`,
 *     `pseudo-content`, `text-decoration`, `selection`); items carry
 *     the kernel matrix (`item.matrix` from the item matrix table) and
 *     resolved `originPx` when non-zero; `textShadow` layers are reattached
 *     from the text-shadow table to glyph items (M296 S2i-0: rebuilt from the
 *     staged raw shadow row with layer alpha recomputed in f64 against the
 *     staged accumulated glyph opacity, falling back to the table row when
 *     the layer sequence cannot be aligned); composite items
 *     (`backdrop-blur` / `filter`) reattach `resolvedClipPath` decoded from
 *     the clip table; `boxes`, `textRuns`, `backdropBlurs` and `filters`
 *     mirrors are materialized from the decoded items/staged runs. Kernel
 *     items keep the kernel CLIP_PATH flag / clip slot `auxHandle`; the
 *     decoded `drawPlan` / `drawPacked` come from the kernel draw map (the
 *     composite markers excluded), `packed.clipTable` is the decoded clip
 *     table descriptor. Gradient/shadow normalized objects are not
 *     reconstructed (the shader slots `extra`/`uvRect`/`flags`, `auxHandle`
 *     and `gradTable` are authoritative); `backgroundLayers` /
 *     `backgroundClipText` / `groups` mirrors stay empty (their features fail
 *     closed pre-scan or are emitted as ordinary gradient items + gradient
 *     table only); `textDecorations` / `selectionHighlights` are
 *     materialized from the S2c items + staged descriptor metadata (M268).
 *
 * Core ABI v3 handoff segments: `buildFromSegments(input, segments)` (or
 * `buildPlan({ ...input, segments })`) consumes `STYLE_ROWS` (kind 1),
 * `STYLE_UST1` (kind 2) and `LAYOUT_TREE_LINKS` (11) + `LAYOUT_CHILDREN` (12)
 * segments published by the style/layout producers through
 * `air_render_set_styles_from_segment` / `air_render_set_side_tables_from_segment`
 * / `air_render_set_tree_from_segments`; text runs/glyphs are still staged
 * from the JS text provider. Segment failures map to `HANDOFF_REJECTED` with
 * the `handoff-*` protocol error and `SegmentError` code.
 *
 * Pure ESM: no `node:` built-ins, no air-kernel-bridge import, no DOM/host
 * globals, LF endings.
 */

import {
  CORE_CAP_V2,
  CORE_CAP_V3,
  canUseCore,
  validateCapabilities,
} from '../air-kernel-core/capability-router.mjs';
import {
  CORE_ABI_VERSION_V2,
  CORE_ABI_VERSION_V3,
  CORE_RENDER_EXPORTS,
  CORE_RENDER_EXPORTS_V2,
  CORE_RENDER_EXPORTS_V3,
} from '../air-kernel-core/core-loader.mjs';
import {
  CORE_HANDOFF_CAPABILITY,
  renderProtocolErrorToSegmentError,
} from '../air-kernel-core/handoff-segments.mjs';
import {
  RENDER_KIND,
  INSTANCE_STRIDE_FLOATS,
} from '../air-contracts/instance-layout.mjs';
import { DISPLAY } from '../air-contracts/style-contract.mjs';
import {
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_STRIDE_WORDS,
  decodeStyleRecordV2Strict,
} from '../air-contracts/style-record-v2.mjs';
import { SIDE_TABLE_HOST_OWNED_WORDS } from '../air-contracts/style-side-tables-core.mjs';
import { packUst1SideTables } from './anim-kernel-adapter.mjs';
import {
  normalizeRect,
  normalizeStyle,
  normalizeTextDecoration,
  normalizeTextRuns,
  normalizeViewport,
} from './render-plan.mjs';

export const RENDER_PLAN_CORE_SCHEMA = 'render-plan-core/1';
export const RENDER_PLAN_CORE_RENDER_ABI_VERSION = 3;
export const RENDER_PLAN_CORE_SUPPORTED_CORE_ABI = Object.freeze([CORE_ABI_VERSION_V2, CORE_ABI_VERSION_V3]);
export const RENDER_PLAN_CORE_CAPABILITY = Object.freeze({
  RENDER: CORE_CAP_V2.RENDER,
  RENDER_EXT: CORE_CAP_V2.RENDER_EXT,
  ARENA_HANDOFF: CORE_HANDOFF_CAPABILITY,
});
export const RENDER_PLAN_CORE_REQUIRED_CAPABILITIES = Object.freeze(
  CORE_CAP_V2.RENDER | CORE_CAP_V2.RENDER_EXT,
);
export const RENDER_PLAN_CORE_REQUIRED_EXPORTS_43 = CORE_RENDER_EXPORTS;
export const RENDER_PLAN_CORE_REQUIRED_EXPORTS_52 = CORE_RENDER_EXPORTS_V2;
export const RENDER_PLAN_CORE_REQUIRED_EXPORTS_55 = CORE_RENDER_EXPORTS_V3;
export const RENDER_PLAN_CORE_HANDOFF_EXPORTS = Object.freeze([
  'air_render_set_side_tables_from_segment',
  'air_render_set_styles_from_segment',
  'air_render_set_tree_from_segments',
]);
export const RENDER_PLAN_CORE_STAGING_MAX_BYTES = 64 * 1024 * 1024;
export const RENDER_PLAN_CORE_HOST_OWNED_WORDS = SIDE_TABLE_HOST_OWNED_WORDS;

export const ITEM_STRIDE_FLOATS = 72;
export const ITEM_MATRIX_STRIDE_FLOATS = 8;
export const BATCH_STRIDE_U32 = 8;
export const NODE_STRIDE_U32 = 12;
export const STYLE_STRIDE_U32 = STYLE_RECORD_V2_STRIDE_WORDS;
export const RUN_STRIDE_U32 = 16;
export const GLYPH_STRIDE_U32 = 20;
export const GRADIENT_STRIDE_U32 = 32;
export const GRADIENT_STOP_STRIDE_U32 = 8;
export const TRANSFORM_STRIDE_U32 = 20;
export const TEXT_SHADOW_STRIDE_FLOATS = 8;

// M268 S2c: staged text metadata descriptor rows appended to the styles input
// table (stride 128 u32 words, never referenced by a node `style_row`). The
// text node `rect_flags` bits 8..31 hold the 1-based TEXT_PAINT descriptor id,
// run row words 13 / 14 hold decoration / ellipsis descriptor ids and run word
// 15 is reserved zero.
export const TEXT_META_STRIDE_U32 = STYLE_STRIDE_U32;
export const TEXT_META_MAGIC = 0x53430000;
export const TEXT_META_KIND = Object.freeze({
  DECORATION: 1,
  SELECTION: 2,
  ELLIPSIS: 3,
  TEXT_GRADIENT: 4,
  TEXT_PAINT: 5,
});
export const TEXT_GRADIENT_MAX_STOPS = 22;
export const TEXT_META_ITEM = Object.freeze({
  SELECTED: 1,
  ELLIPSIS: 2,
  TEXT_GRADIENT: 4,
  DECORATION: 8,
  SELECTION: 16,
  DECO_LINE_SHIFT: 5,
  DECO_STYLE_SHIFT: 8,
});
export const TEXT_DECORATION_MODES = Object.freeze({
  LINES: Object.freeze(['underline', 'overline', 'line-through', 'blink']),
  STYLES: Object.freeze(['solid', 'double', 'dotted', 'dashed', 'wavy']),
});

export const RENDER_PLAN_CORE_STRIDES = Object.freeze({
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

export const RENDER_PLAN_CORE_STRIDE_PROBES = Object.freeze({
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

export const RENDER_PLAN_CORE_STATUS = Object.freeze({
  OK: 0,
  INVALID_HANDLE: 1,
  PROTOCOL_ERROR: 2,
  UNSUPPORTED_FEATURE: 3,
  INVALID_ARGUMENT: 4,
});

export const RENDER_PLAN_CORE_STATUS_NAME = Object.freeze({
  0: 'OK',
  1: 'INVALID_HANDLE',
  2: 'PROTOCOL_ERROR',
  3: 'UNSUPPORTED_FEATURE',
  4: 'INVALID_ARGUMENT',
});

export const RENDER_PLAN_CORE_FEATURE = Object.freeze({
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
  FILTER_URL: 16,
  FILTER_DROP_SHADOW: 17,
  FILTER_COMPOSITE: 18,
  BG_LAYER_CONIC: 19,
  BG_LAYER_IMAGE: 20,
  BG_LAYER_COLOR: 21,
  BG_LAYER_REPEATING_TILED: 22,
  BG_LAYER_REPEATING_CLIPPED: 23,
  GROUP_ISOLATION: 24,
});

export const RENDER_PLAN_CORE_FEATURE_NAME = Object.freeze({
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
  16: 'filter-url',
  17: 'filter-drop-shadow',
  18: 'filter-composite',
  19: 'bg-layer-conic',
  20: 'bg-layer-image',
  21: 'bg-layer-color',
  22: 'bg-layer-repeating-tiled',
  23: 'bg-layer-repeating-clipped',
  24: 'group-isolation',
});

export const RENDER_PLAN_CORE_ERROR = Object.freeze({
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  INVALID_SOURCE: 'INVALID_SOURCE',
  INVALID_EXPORTS: 'INVALID_EXPORTS',
  MISSING_EXPORTS: 'MISSING_EXPORTS',
  ABI_PROBE_FAILED: 'ABI_PROBE_FAILED',
  ABI_VERSION_MISMATCH: 'ABI_VERSION_MISMATCH',
  CORE_PROBES_MISSING: 'CORE_PROBES_MISSING',
  CORE_PROBE_FAILED: 'CORE_PROBE_FAILED',
  CORE_ABI_VERSION_UNSUPPORTED: 'CORE_ABI_VERSION_UNSUPPORTED',
  CAPABILITIES_INVALID: 'CAPABILITIES_INVALID',
  CAPABILITY_UNSUPPORTED: 'CAPABILITY_UNSUPPORTED',
  MEMORY_INVALID: 'MEMORY_INVALID',
  MEMORY_MISMATCH: 'MEMORY_MISMATCH',
  STRIDE_PROBE_FAILED: 'STRIDE_PROBE_FAILED',
  STRIDE_MISMATCH: 'STRIDE_MISMATCH',
  DISPOSED: 'DISPOSED',
  SESSION_NEW_FAILED: 'SESSION_NEW_FAILED',
  INVALID_INPUT: 'INVALID_INPUT',
  INVALID_VIEWPORT: 'INVALID_VIEWPORT',
  STAGING_CAPACITY_EXCEEDED: 'STAGING_CAPACITY_EXCEEDED',
  INVALID_OUTPUT_POINTER: 'INVALID_OUTPUT_POINTER',
  KERNEL_INVALID_HANDLE: 'KERNEL_INVALID_HANDLE',
  KERNEL_PROTOCOL_ERROR: 'KERNEL_PROTOCOL_ERROR',
  KERNEL_UNSUPPORTED_FEATURE: 'KERNEL_UNSUPPORTED_FEATURE',
  KERNEL_INVALID_ARGUMENT: 'KERNEL_INVALID_ARGUMENT',
  KERNEL_UNKNOWN_STATUS: 'KERNEL_UNKNOWN_STATUS',
  STAGING_UNSUPPORTED_PSEUDO: 'STAGING_UNSUPPORTED_PSEUDO',
  STAGING_UNSUPPORTED_LEGACY_EXTRAS: 'STAGING_UNSUPPORTED_LEGACY_EXTRAS',
  STAGING_UNSUPPORTED_RESOURCE: 'STAGING_UNSUPPORTED_RESOURCE',
  STAGING_UNSUPPORTED_ANIMATION: 'STAGING_UNSUPPORTED_ANIMATION',
  STAGING_UNSUPPORTED_TEXT: 'STAGING_UNSUPPORTED_TEXT',
  STAGING_UNSUPPORTED_BAKED_TRANSFORM: 'STAGING_UNSUPPORTED_BAKED_TRANSFORM',
  STAGING_UNSUPPORTED_STYLE: 'STAGING_UNSUPPORTED_STYLE',
  STAGING_UNSUPPORTED_SEGMENT: 'STAGING_UNSUPPORTED_SEGMENT',
  HANDOFF_UNAVAILABLE: 'HANDOFF_UNAVAILABLE',
  HANDOFF_REJECTED: 'HANDOFF_REJECTED',
});

export class RenderPlanCoreError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'RenderPlanCoreError';
    this.code = code;
    if (details && typeof details === 'object') {
      for (const key of Object.keys(details)) {
        if (details[key] !== undefined) this[key] = details[key];
      }
    }
  }
}

function coreError(message, code, details) {
  return new RenderPlanCoreError(message, code, details);
}

const OWN = Object.prototype.hasOwnProperty;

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

function errorText(error) {
  return error && error.message ? error.message : String(error);
}

function isMemoryLike(value) {
  if (!isObjectLike(value)) return false;
  const bufferRes = readProp(value, 'buffer');
  if (!bufferRes.ok) return false;
  const buffer = bufferRes.value;
  if (!buffer || typeof buffer !== 'object') return false;
  return typeof buffer.byteLength === 'number' && Number.isFinite(buffer.byteLength) && buffer.byteLength > 0;
}

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function present(value) {
  return value !== undefined && value !== null;
}

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);

function f32Bits(value) {
  f32Scratch[0] = Math.fround(value);
  return u32Scratch[0] >>> 0;
}

function bitsToF32(bits) {
  u32Scratch[0] = bits >>> 0;
  return f32Scratch[0];
}

function finiteOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp01(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return n < 0 ? 0 : (n > 1 ? 1 : n);
}

function defaultLayoutOf() {
  return null;
}

// ---------------------------------------------------------------------------
// Core binding validation
// ---------------------------------------------------------------------------

function extractCoreBinding(coreInput) {
  if (!isObjectLike(coreInput)) {
    throw coreError(
      `render-plan core binding must be an object { exports, memory } (received ${typeof coreInput})`,
      RENDER_PLAN_CORE_ERROR.INVALID_OPTIONS,
    );
  }
  let wrapper = coreInput;
  if (isObjectLike(coreInput.core)) wrapper = coreInput.core;
  else if (isObjectLike(coreInput.unifiedCore)) wrapper = coreInput.unifiedCore;
  else if (!present(readProp(coreInput, 'exports').value) && isObjectLike(coreInput.renderPlanCore)) wrapper = coreInput.renderPlanCore;
  const exportsRes = readProp(wrapper, 'exports');
  let exportsObj = exportsRes.ok ? exportsRes.value : undefined;
  let wrapperMemory = readProp(wrapper, 'memory').value;
  if (!isObjectLike(exportsObj)) {
    const abiProbe = readProp(wrapper, 'air_core_abi_version');
    if (abiProbe.ok && typeof abiProbe.value === 'function') {
      exportsObj = wrapper;
      if (!present(wrapperMemory)) wrapperMemory = readProp(wrapper, 'memory').value;
    }
  }
  if (!isObjectLike(exportsObj)) {
    throw coreError(
      'render-plan core binding requires a unified-core exports object (exports or { exports, memory })',
      RENDER_PLAN_CORE_ERROR.INVALID_EXPORTS,
      { reason: 'exports-missing' },
    );
  }
  return { exportsObj, wrapperMemory };
}

export function validateRenderPlanCoreBinding(coreInput) {
  const { exportsObj, wrapperMemory } = extractCoreBinding(coreInput);
  const abiFnRes = readProp(exportsObj, 'air_core_abi_version');
  const capsFnRes = readProp(exportsObj, 'air_core_capabilities');
  const missingProbes = [];
  if (!abiFnRes.ok || typeof abiFnRes.value !== 'function') missingProbes.push('air_core_abi_version');
  if (!capsFnRes.ok || typeof capsFnRes.value !== 'function') missingProbes.push('air_core_capabilities');
  if (missingProbes.length > 0) {
    throw coreError(
      `render-plan core binding is missing unified-core probes: ${missingProbes.join(', ')}`,
      RENDER_PLAN_CORE_ERROR.CORE_PROBES_MISSING,
      { missing: missingProbes },
    );
  }
  let coreAbiVersion;
  try {
    coreAbiVersion = abiFnRes.value.call(exportsObj);
  } catch (error) {
    throw coreError(
      `render-plan core air_core_abi_version() threw: ${errorText(error)}`,
      RENDER_PLAN_CORE_ERROR.CORE_PROBE_FAILED,
      { probe: 'air_core_abi_version', cause: error },
    );
  }
  if (coreAbiVersion !== CORE_ABI_VERSION_V2 && coreAbiVersion !== CORE_ABI_VERSION_V3) {
    throw coreError(
      `render-plan core ABI version ${String(coreAbiVersion)} is unsupported (expected ${RENDER_PLAN_CORE_SUPPORTED_CORE_ABI.join(' or ')})`,
      RENDER_PLAN_CORE_ERROR.CORE_ABI_VERSION_UNSUPPORTED,
      { abiVersion: coreAbiVersion, supported: RENDER_PLAN_CORE_SUPPORTED_CORE_ABI },
    );
  }
  let rawMask;
  try {
    rawMask = capsFnRes.value.call(exportsObj);
  } catch (error) {
    throw coreError(
      `render-plan core air_core_capabilities() threw: ${errorText(error)}`,
      RENDER_PLAN_CORE_ERROR.CORE_PROBE_FAILED,
      { probe: 'air_core_capabilities', cause: error },
    );
  }
  let capabilities;
  try {
    capabilities = validateCapabilities(rawMask, { abi: coreAbiVersion });
  } catch (error) {
    throw coreError(
      `render-plan core capability mask is invalid: ${errorText(error)}`,
      RENDER_PLAN_CORE_ERROR.CAPABILITIES_INVALID,
      { capabilities: rawMask, cause: error },
    );
  }
  if (!canUseCore(capabilities, 'render', { abi: coreAbiVersion })) {
    throw coreError(
      `render-plan core capabilities mask ${capabilities} does not include the render namespace bit (${CORE_CAP_V2.RENDER})`,
      RENDER_PLAN_CORE_ERROR.CAPABILITY_UNSUPPORTED,
      {
        capabilities,
        namespace: 'render',
        requiredBit: CORE_CAP_V2.RENDER,
        required: CORE_CAP_V2.RENDER,
      },
    );
  }
  const renderExtBit = coreAbiVersion === CORE_ABI_VERSION_V3 ? CORE_CAP_V3.RENDER_EXT : CORE_CAP_V2.RENDER_EXT;
  if ((capabilities & renderExtBit) === 0) {
    throw coreError(
      `render-plan core capabilities mask ${capabilities} lacks CAP_RENDER_EXT (${renderExtBit}); the staging adapter requires the abi-v2 render side-table/clip/draw-map surface`,
      RENDER_PLAN_CORE_ERROR.CAPABILITY_UNSUPPORTED,
      {
        capabilities,
        namespace: 'render',
        requiredBit: renderExtBit,
        required: renderExtBit,
        reason: 'render-ext-missing',
      },
    );
  }
  const memoryFromExports = readProp(exportsObj, 'memory').value;
  const memory = present(memoryFromExports) ? memoryFromExports : wrapperMemory;
  if (present(memoryFromExports) && present(wrapperMemory) && memoryFromExports !== wrapperMemory) {
    throw coreError(
      'render-plan core exports.memory and wrapper memory are different objects',
      RENDER_PLAN_CORE_ERROR.MEMORY_MISMATCH,
      { reason: 'exports-vs-wrapper' },
    );
  }
  if (!present(memory)) {
    throw coreError(
      'render-plan core binding requires a shared wasm memory (exports.memory)',
      RENDER_PLAN_CORE_ERROR.MEMORY_INVALID,
      { reason: 'missing' },
    );
  }
  if (!isMemoryLike(memory)) {
    throw coreError(
      'render-plan core shared memory must be a WebAssembly.Memory-like object exposing a non-empty buffer',
      RENDER_PLAN_CORE_ERROR.MEMORY_INVALID,
      { reason: 'invalid' },
    );
  }
  const requiredExports = coreAbiVersion === CORE_ABI_VERSION_V3
    ? RENDER_PLAN_CORE_REQUIRED_EXPORTS_55
    : RENDER_PLAN_CORE_REQUIRED_EXPORTS_52;
  const fns = {};
  const missing = [];
  for (const name of requiredExports) {
    const res = readProp(exportsObj, name);
    if (!res.ok || typeof res.value !== 'function') missing.push(name);
    else fns[name] = res.value;
  }
  if (missing.length > 0) {
    throw coreError(
      `render-plan core is missing ${missing.length} required air_render_* export(s) for Core ABI ${coreAbiVersion}: ${missing.join(', ')}`,
      RENDER_PLAN_CORE_ERROR.MISSING_EXPORTS,
      { missing, coreAbiVersion, expectedExportCount: requiredExports.length },
    );
  }
  let renderAbi;
  try {
    renderAbi = fns.air_render_abi_version.call(exportsObj);
  } catch (error) {
    throw coreError(
      `render-plan air_render_abi_version() threw: ${errorText(error)}`,
      RENDER_PLAN_CORE_ERROR.ABI_PROBE_FAILED,
      { cause: error },
    );
  }
  if (typeof renderAbi !== 'number' || !Number.isInteger(renderAbi) || renderAbi !== RENDER_PLAN_CORE_RENDER_ABI_VERSION) {
    throw coreError(
      `unsupported render-plan ABI version ${String(renderAbi)} (expected ${RENDER_PLAN_CORE_RENDER_ABI_VERSION})`,
      RENDER_PLAN_CORE_ERROR.ABI_VERSION_MISMATCH,
      { abiVersion: renderAbi, expected: RENDER_PLAN_CORE_RENDER_ABI_VERSION },
    );
  }
  for (const key of Object.keys(RENDER_PLAN_CORE_STRIDES)) {
    const probeName = RENDER_PLAN_CORE_STRIDE_PROBES[key];
    const expected = RENDER_PLAN_CORE_STRIDES[key];
    let actual;
    try {
      actual = fns[probeName].call(exportsObj);
    } catch (error) {
      throw coreError(
        `render-plan ${probeName}() threw: ${errorText(error)}`,
        RENDER_PLAN_CORE_ERROR.STRIDE_PROBE_FAILED,
        { stride: key, probe: probeName, cause: error },
      );
    }
    if (typeof actual !== 'number' || !Number.isInteger(actual) || actual !== expected) {
      throw coreError(
        `render-plan stride mismatch for ${key}: ${String(actual)} != ${expected}`,
        RENDER_PLAN_CORE_ERROR.STRIDE_MISMATCH,
        { stride: key, actual, expected },
      );
    }
  }
  const handoffExportsPresent = RENDER_PLAN_CORE_HANDOFF_EXPORTS.every((name) => typeof readProp(exportsObj, name).value === 'function');
  const handoffAvailable = coreAbiVersion === CORE_ABI_VERSION_V3
    && (capabilities & CORE_HANDOFF_CAPABILITY) !== 0
    && handoffExportsPresent;
  return Object.freeze({
    exports: exportsObj,
    memory,
    coreAbiVersion,
    capabilities,
    renderAbiVersion: renderAbi,
    requiredExports: Object.freeze([...requiredExports]),
    requiredExportCount: requiredExports.length,
    handoffAvailable,
  });
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

const EMPTY_UST1_WORDS = packUst1SideTables(null);
const ADAPTER_INSTANCES = new WeakSet();

export function isRenderPlanCoreAdapter(value) {
  return isObjectLike(value) && ADAPTER_INSTANCES.has(value);
}

export function createRenderPlanCoreAdapter(coreInput) {
  const binding = validateRenderPlanCoreBinding(coreInput);
  const e = binding.exports;
  const memory = binding.memory;
  const state = {
    disposed: false,
    handle: 0,
    buildCount: 0,
  };
  const sideTablesUst1Cache = new WeakMap();

  function assertOpen() {
    if (state.disposed) {
      throw coreError('render-plan core adapter has been disposed', RENDER_PLAN_CORE_ERROR.DISPOSED);
    }
  }

  function ensureSession() {
    assertOpen();
    if (state.handle === 0) {
      const handle = e.air_render_session_new() >>> 0;
      if (handle === 0) {
        throw coreError('air_render_session_new returned 0', RENDER_PLAN_CORE_ERROR.SESSION_NEW_FAILED);
      }
      state.handle = handle;
    }
    return state.handle;
  }

  function readProtocolError(handle) {
    const len = e.air_render_protocol_error_len(handle) >>> 0;
    if (len === 0) return '';
    const ptr = e.air_render_protocol_error_ptr(handle) >>> 0;
    if (ptr === 0) return '';
    if (ptr + len > memory.buffer.byteLength) return '';
    const bytes = new Uint8Array(memory.buffer, ptr, len);
    let out = '';
    for (let i = 0; i < len; i += 1) out += String.fromCharCode(bytes[i]);
    return out;
  }

  function kernelStatusError(handle, status, stage) {
    const code = status >>> 0;
    const statusName = RENDER_PLAN_CORE_STATUS_NAME[code] || `STATUS_${code}`;
    if (code === RENDER_PLAN_CORE_STATUS.PROTOCOL_ERROR) {
      const protocolError = readProtocolError(handle);
      return coreError(
        `render-plan kernel protocol error${protocolError ? `: ${protocolError}` : ''} (stage ${stage})`,
        RENDER_PLAN_CORE_ERROR.KERNEL_PROTOCOL_ERROR,
        { status: code, statusName, stage, protocolError, feature: 0, featureName: null, nodeId: -1 },
      );
    }
    if (code === RENDER_PLAN_CORE_STATUS.UNSUPPORTED_FEATURE) {
      const feature = e.air_render_unsupported_feature(handle) >>> 0;
      const nodeId = e.air_render_unsupported_node(handle) | 0;
      const featureName = RENDER_PLAN_CORE_FEATURE_NAME[feature] || `feature-${feature}`;
      return coreError(
        `render-plan kernel unsupported feature ${feature} (${featureName}) at node ${nodeId} (stage ${stage})`,
        RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE,
        { status: code, statusName, stage, protocolError: '', feature, featureName, nodeId },
      );
    }
    if (code === RENDER_PLAN_CORE_STATUS.INVALID_HANDLE) {
      return coreError(
        `render-plan kernel rejected an invalid session handle (stage ${stage})`,
        RENDER_PLAN_CORE_ERROR.KERNEL_INVALID_HANDLE,
        { status: code, statusName, stage, protocolError: '', feature: 0, featureName: null, nodeId: -1 },
      );
    }
    if (code === RENDER_PLAN_CORE_STATUS.INVALID_ARGUMENT) {
      return coreError(
        `render-plan kernel reported INVALID_ARGUMENT (stage ${stage})`,
        RENDER_PLAN_CORE_ERROR.KERNEL_INVALID_ARGUMENT,
        { status: code, statusName, stage, protocolError: '', feature: 0, featureName: null, nodeId: -1 },
      );
    }
    return coreError(
      `render-plan kernel status ${code} (${statusName}) at stage ${stage}`,
      RENDER_PLAN_CORE_ERROR.KERNEL_UNKNOWN_STATUS,
      { status: code, statusName, stage, protocolError: '', feature: 0, featureName: null, nodeId: -1 },
    );
  }

  function handoffStatusError(handle, status, stage) {
    const code = status >>> 0;
    if (code === RENDER_PLAN_CORE_STATUS.PROTOCOL_ERROR) {
      const protocolError = readProtocolError(handle);
      const segment = renderProtocolErrorToSegmentError(protocolError);
      return coreError(
        `render-plan handoff segment rejected at ${stage}: ${protocolError || 'protocol error'} (status 2)`,
        RENDER_PLAN_CORE_ERROR.HANDOFF_REJECTED,
        {
          status: code,
          statusName: 'PROTOCOL_ERROR',
          stage,
          protocolError,
          segmentError: segment ? segment.code : null,
          segmentErrorName: segment ? segment.name : null,
        },
      );
    }
    return kernelStatusError(handle, code, stage);
  }

  function stageRaw(words) {
    if (words.length === 0) return 0;
    const bytes = words.length * 4;
    if (!Number.isSafeInteger(bytes) || bytes > RENDER_PLAN_CORE_STAGING_MAX_BYTES) {
      throw coreError(
        `render-plan staging needs ${bytes} bytes, above the ${RENDER_PLAN_CORE_STAGING_MAX_BYTES}-byte canonical cap`,
        RENDER_PLAN_CORE_ERROR.STAGING_CAPACITY_EXCEEDED,
        { bytes, capBytes: RENDER_PLAN_CORE_STAGING_MAX_BYTES },
      );
    }
    const ptr = e.air_render_input_ensure_capacity(bytes) >>> 0;
    if (ptr === 0) {
      throw coreError(
        `air_render_input_ensure_capacity returned null for ${bytes} bytes`,
        RENDER_PLAN_CORE_ERROR.STAGING_CAPACITY_EXCEEDED,
        { bytes, capBytes: RENDER_PLAN_CORE_STAGING_MAX_BYTES },
      );
    }
    if (ptr % 4 !== 0) {
      throw coreError(
        `air_render_input_ensure_capacity returned misaligned pointer ${ptr}`,
        RENDER_PLAN_CORE_ERROR.STAGING_CAPACITY_EXCEEDED,
        { bytes, pointer: ptr },
      );
    }
    const capacityBytes = (e.air_render_input_capacity_u32() >>> 0) * 4;
    if (capacityBytes < bytes) {
      throw coreError(
        `air_render_input_capacity_u32 reported ${capacityBytes} bytes, below the ${bytes} staged bytes`,
        RENDER_PLAN_CORE_ERROR.STAGING_CAPACITY_EXCEEDED,
        { bytes, capacityBytes, capBytes: RENDER_PLAN_CORE_STAGING_MAX_BYTES },
      );
    }
    // Fresh view after ensure_capacity (memory may have grown).
    const view = new Uint32Array(memory.buffer, ptr, words.length);
    view.set(words);
    return ptr;
  }

  function stageMany(arrays) {
    const total = arrays.reduce((sum, words) => sum + words.length, 0);
    if (total === 0) return arrays.map(() => 0);
    const combined = new Uint32Array(total);
    const offsets = [];
    let offset = 0;
    for (const words of arrays) {
      if (words.length > 0) {
        combined.set(words, offset);
        offsets.push(offset);
        offset += words.length;
      } else {
        offsets.push(-1);
      }
    }
    const basePtr = stageRaw(combined);
    return offsets.map((off) => (off < 0 ? 0 : basePtr + off * 4));
  }

  function requireHandoff(operation) {
    if (binding.handoffAvailable) return;
    throw coreError(
      `render-plan handoff segments are unavailable for ${operation} (Core ABI ${binding.coreAbiVersion}, capabilities ${binding.capabilities}; need ABI 3 + CAP_ARENA_HANDOFF 0x1000 and the segment consumer exports)`,
      RENDER_PLAN_CORE_ERROR.HANDOFF_UNAVAILABLE,
      {
        operation,
        coreAbiVersion: binding.coreAbiVersion,
        capabilities: binding.capabilities,
        requiredCapability: CORE_HANDOFF_CAPABILITY,
        requiredExports: RENDER_PLAN_CORE_HANDOFF_EXPORTS,
      },
    );
  }

  function readOutputView(label, pointer, count, stride, Ctor, details) {
    if (pointer === 0) {
      throw coreError(
        `air_render_* output ${label} pointer is null with non-zero count ${count}`,
        RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER,
        { label, pointer, count, ...details },
      );
    }
    const bytes = count * stride * 4;
    const memoryBytes = memory.buffer.byteLength;
    if (!Number.isSafeInteger(bytes) || pointer % 4 !== 0 || pointer + bytes > memoryBytes) {
      throw coreError(
        `air_render_* output ${label} range [${pointer}, ${pointer + bytes}) for ${count} row(s) exceeds wasm memory (${memoryBytes} bytes)`,
        RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER,
        { label, pointer, count, stride, bytes, memoryBytes, ...details },
      );
    }
    return new Ctor(memory.buffer, pointer, count * stride).slice();
  }

  function readOutputs(handle, prepared) {
    const itemCount = e.air_render_item_count(handle) >>> 0;
    const instanceCount = e.air_render_instance_count(handle) >>> 0;
    const batchCount = e.air_render_batch_count(handle) >>> 0;

    let itemWords = new Float32Array(0);
    if (itemCount > 0) {
      itemWords = readOutputView('items', e.air_render_items_ptr(handle) >>> 0, itemCount, ITEM_STRIDE_FLOATS, Float32Array, { itemCount });
    }
    let itemMatrixWords = new Float32Array(0);
    if (itemCount > 0) {
      itemMatrixWords = readOutputView('itemMatrices', e.air_render_item_matrices_ptr(handle) >>> 0, itemCount, ITEM_MATRIX_STRIDE_FLOATS, Float32Array, { itemCount });
    }
    let instances = new Float32Array(0);
    if (instanceCount > 0) {
      instances = readOutputView('instances', e.air_render_instances_ptr(handle) >>> 0, instanceCount, INSTANCE_STRIDE_FLOATS, Float32Array, { instanceCount });
    }
    let batchWords = new Uint32Array(0);
    if (batchCount > 0) {
      batchWords = readOutputView('batches', e.air_render_batches_ptr(handle) >>> 0, batchCount, BATCH_STRIDE_U32, Uint32Array, { batchCount });
    }
    const gradTablePresent = e.air_render_grad_table_present(handle) === 1;
    const gradTableLen = e.air_render_grad_table_len(handle) >>> 0;
    let gradTableData = new Float32Array(0);
    if (gradTableLen > 0) {
      gradTableData = readOutputView('gradTable', e.air_render_grad_table_ptr(handle) >>> 0, gradTableLen, 1, Float32Array, { gradTableLen });
    }
    let gradTable = null;
    if (gradTablePresent) {
      const stopCount = e.air_render_grad_table_stop_count(handle) >>> 0;
      const usedTexels = e.air_render_grad_table_used_texels(handle) >>> 0;
      const width = e.air_render_grad_table_width(handle) >>> 0;
      const version = e.air_render_grad_table_version(handle) >>> 0;
      gradTable = {
        data: gradTableData,
        width,
        height: 1,
        usedTexels,
        texelCount: usedTexels,
        stopCount,
        version,
        texelsPerStop: 2,
        floatsPerStop: 8,
      };
    }
    const clipLen = e.air_render_clip_table_len(handle) >>> 0;
    let clipTable = null;
    if (clipLen > 0) {
      const data = readOutputView('clipTable', e.air_render_clip_table_ptr(handle) >>> 0, clipLen, 1, Float32Array, { clipLen });
      const width = e.air_render_clip_table_width(handle) >>> 0;
      const height = e.air_render_clip_table_height(handle) >>> 0;
      clipTable = {
        data,
        width,
        height,
        usedRows: height,
        shapeCount: height,
        version: 1,
        maxPolygonPoints: width > 1 ? Math.floor((width - 1) / 2) : 0,
      };
    }
    const drawItemCount = e.air_render_draw_item_count(handle) >>> 0;
    let drawItems = new Uint32Array(0);
    if (drawItemCount > 0) {
      drawItems = readOutputView('drawItems', e.air_render_draw_items_ptr(handle) >>> 0, drawItemCount, 1, Uint32Array, { drawItemCount });
    }
    const textShadowCount = e.air_render_text_shadow_count(handle) >>> 0;
    let textShadows = new Float32Array(0);
    if (textShadowCount > 0) {
      textShadows = readOutputView('textShadows', e.air_render_text_shadow_ptr(handle) >>> 0, textShadowCount, TEXT_SHADOW_STRIDE_FLOATS, Float32Array, { textShadowCount });
    }
    const planVersion = e.air_render_plan_version(handle) >>> 0;
    return decodeKernelOutputs({
      planVersion,
      itemCount,
      instanceCount,
      batchCount,
      itemWords,
      itemMatrixWords,
      instances,
      batchWords,
      gradTable,
      clipTable,
      drawItems,
      textShadows,
      prepared,
    });
  }

  function runBuild(input, segments) {
    assertOpen();
    const prepared = preparePlanInput(input, {
      coreAbiVersion: binding.coreAbiVersion,
      handoffAvailable: binding.handoffAvailable,
      segments,
      ust1Cache: sideTablesUst1Cache,
    });
    const handle = ensureSession();
    let status = e.air_render_set_viewport(
      handle,
      prepared.viewport.width,
      prepared.viewport.height,
      prepared.viewport.dpr,
      prepared.viewport.scrollX,
      prepared.viewport.scrollY,
    ) >>> 0;
    if (status !== RENDER_PLAN_CORE_STATUS.OK) throw kernelStatusError(handle, status, 'set_viewport');

    const useSegments = prepared.segments !== null;
    if (useSegments && (prepared.runWords.length > 0 || prepared.glyphWords.length > 0)) {
      throw coreError(
        `render-plan segment build cannot align staged text runs/glyphs (${prepared.runWords.length} run words, ${prepared.glyphWords.length} glyph words) with layout LAYOUT_TREE_LINKS text_run_id row indices; text-in-segment is unsupported in this slice`,
        RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_SEGMENT,
        {
          stage: 'staging',
          feature: 'segment-text-runs',
          runWords: prepared.runWords.length,
          glyphWords: prepared.glyphWords.length,
        },
      );
    }
    if (useSegments) {
      const seg = prepared.segments;
      status = e.air_render_set_styles_from_segment(handle, seg.stylesSegmentId) >>> 0;
      if (status !== RENDER_PLAN_CORE_STATUS.OK) throw handoffStatusError(handle, status, 'set_styles_from_segment');
      status = e.air_render_set_tree_from_segments(handle, seg.nodesSegmentId, seg.childrenSegmentId) >>> 0;
      if (status !== RENDER_PLAN_CORE_STATUS.OK) throw handoffStatusError(handle, status, 'set_tree_from_segments');
      if (seg.sideTablesSegmentId !== null) {
        status = e.air_render_set_side_tables_from_segment(handle, seg.sideTablesSegmentId) >>> 0;
        if (status !== RENDER_PLAN_CORE_STATUS.OK) throw handoffStatusError(handle, status, 'set_side_tables_from_segment');
      }
    } else {
      const [nodesPtr, childrenPtr] = stageMany([prepared.nodeWords, prepared.childrenWords]);
      status = e.air_render_set_tree(handle, nodesPtr, prepared.nodeWords.length, childrenPtr, prepared.childrenWords.length) >>> 0;
      if (status !== RENDER_PLAN_CORE_STATUS.OK) throw kernelStatusError(handle, status, 'set_tree');
      const [stylesPtr] = stageMany([prepared.styleWords]);
      status = e.air_render_set_styles(handle, stylesPtr, prepared.styleWords.length) >>> 0;
      if (status !== RENDER_PLAN_CORE_STATUS.OK) throw kernelStatusError(handle, status, 'set_styles');
    }

    const [runsPtr, glyphsPtr] = stageMany([prepared.runWords, prepared.glyphWords]);
    status = e.air_render_set_text(handle, runsPtr, prepared.runWords.length, glyphsPtr, prepared.glyphWords.length) >>> 0;
    if (status !== RENDER_PLAN_CORE_STATUS.OK) throw kernelStatusError(handle, status, 'set_text');

    const sideTablesDoneBySegment = useSegments && prepared.segments.sideTablesSegmentId !== null;
    if (!sideTablesDoneBySegment) {
      const ust1Words = prepared.ust1Words !== null ? prepared.ust1Words : EMPTY_UST1_WORDS;
      const [ust1Ptr] = stageMany([ust1Words]);
      status = e.air_render_set_side_tables(handle, ust1Ptr, ust1Words.length) >>> 0;
      if (status !== RENDER_PLAN_CORE_STATUS.OK) throw kernelStatusError(handle, status, 'set_side_tables');
    }

    status = e.air_render_build(handle) >>> 0;
    if (status !== RENDER_PLAN_CORE_STATUS.OK) throw kernelStatusError(handle, status, 'build');

    state.buildCount += 1;
    const result = readOutputs(handle, prepared);
    result.buildCount = state.buildCount;
    result.segmentBuild = useSegments;
    return result;
  }

  function buildPlan(input) {
    return runBuild(input, null);
  }

  function build(input) {
    if (isObjectLike(input) && isPlainRecord(input) && isPlainRecord(input.segments)) {
      return runBuild(input, input.segments);
    }
    return runBuild(input, null);
  }

  function invoke(input) {
    return build(input);
  }

  function buildFromSegments(input, segments) {
    if (!isPlainRecord(segments)) {
      throw coreError(
        'render-plan buildFromSegments requires a segments object { stylesSegmentId, nodesSegmentId, childrenSegmentId, sideTablesSegmentId? }',
        RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
      );
    }
    return runBuild(input, segments);
  }

  function setStylesFromSegment(segmentId) {
    assertOpen();
    requireHandoff('set_styles_from_segment');
    const id = requireSegmentId(segmentId, 'stylesSegmentId');
    const handle = ensureSession();
    const status = e.air_render_set_styles_from_segment(handle, id) >>> 0;
    if (status !== RENDER_PLAN_CORE_STATUS.OK) throw handoffStatusError(handle, status, 'set_styles_from_segment');
    return Object.freeze({ ok: true, status: 0, segmentId: id });
  }

  function setSideTablesFromSegment(segmentId) {
    assertOpen();
    requireHandoff('set_side_tables_from_segment');
    const id = requireSegmentId(segmentId, 'sideTablesSegmentId');
    const handle = ensureSession();
    const status = e.air_render_set_side_tables_from_segment(handle, id) >>> 0;
    if (status !== RENDER_PLAN_CORE_STATUS.OK) throw handoffStatusError(handle, status, 'set_side_tables_from_segment');
    return Object.freeze({ ok: true, status: 0, segmentId: id });
  }

  function setTreeFromSegments(nodesSegmentId, childrenSegmentId) {
    assertOpen();
    requireHandoff('set_tree_from_segments');
    const nodesId = requireSegmentId(nodesSegmentId, 'nodesSegmentId');
    const childrenId = requireSegmentId(childrenSegmentId, 'childrenSegmentId');
    const handle = ensureSession();
    const status = e.air_render_set_tree_from_segments(handle, nodesId, childrenId) >>> 0;
    if (status !== RENDER_PLAN_CORE_STATUS.OK) throw handoffStatusError(handle, status, 'set_tree_from_segments');
    return Object.freeze({ ok: true, status: 0, nodesSegmentId: nodesId, childrenSegmentId: childrenId });
  }

  function tryBuild(input) {
    try {
      return { ok: true, result: build(input) };
    } catch (error) {
      if (error instanceof RenderPlanCoreError) return { ok: false, error };
      throw error;
    }
  }

  function hasCapability(bit) {
    if (typeof bit !== 'number' || !Number.isInteger(bit) || bit <= 0 || bit > 0xffffffff) return false;
    const masked = bit >>> 0;
    return (((binding.capabilities >>> 0) & masked) >>> 0) === masked;
  }

  function dispose() {
    if (state.disposed) return false;
    state.disposed = true;
    if (state.handle !== 0) {
      const freed = e.air_render_session_free(state.handle) >>> 0;
      state.handle = 0;
      return freed === 1;
    }
    return false;
  }

  function describe() {
    return Object.freeze({
      schema: RENDER_PLAN_CORE_SCHEMA,
      mode: 'core',
      namespace: 'render',
      abiVersion: binding.renderAbiVersion,
      coreAbiVersion: binding.coreAbiVersion,
      capabilities: binding.capabilities,
      handoffAvailable: binding.handoffAvailable,
      requiredExportCount: binding.requiredExportCount,
      disposed: state.disposed,
    });
  }

  const adapter = {
    get schema() { return RENDER_PLAN_CORE_SCHEMA; },
    get mode() { return 'core'; },
    get namespace() { return 'render'; },
    get abiVersion() { return binding.renderAbiVersion; },
    get coreAbiVersion() { return binding.coreAbiVersion; },
    get capabilities() { return binding.capabilities; },
    get exports() { return e; },
    get memory() { return memory; },
    get handoffAvailable() { return binding.handoffAvailable; },
    get requiredExports() { return binding.requiredExports; },
    get disposed() { return state.disposed; },
    get handle() { return state.handle; },
    get buildCount() { return state.buildCount; },
    hasCapability,
    describe,
    build,
    buildPlan,
    invoke,
    tryBuild,
    buildFromSegments,
    setStylesFromSegment,
    setSideTablesFromSegment,
    setTreeFromSegments,
    dispose,
  };
  Object.freeze(adapter);
  ADAPTER_INSTANCES.add(adapter);
  return adapter;
}

function requireSegmentId(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0 || value > 0xffffffff) {
    throw coreError(
      `render-plan segments.${label} must be a live segment id (u32 >= 1), got ${String(value)}`,
      RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
      { segment: label, value },
    );
  }
  return value >>> 0;
}

/**
 * Host-boot helper: resolve a render-plan core adapter from runtime `deps`
 * (at most one source): `renderPlanCore` (core binding `{ exports, memory }`
 * or an existing adapter), `unifiedCore` (core binding), `renderPlanKernel`
 * (an existing adapter; other kernel handles are rejected because the
 * staging adapter requires the unified-core binding), or
 * `renderPlanCoreResolver(source, deps)`.
 */
export function resolveRuntimeRenderPlanCore(deps) {
  if (!isObjectLike(deps)) return null;
  const readDep = (key) => {
    const res = readProp(deps, key);
    if (!res.ok) {
      throw coreError(
        `runtime deps.${key} getter threw: ${errorText(res.error)}`,
        RENDER_PLAN_CORE_ERROR.INVALID_OPTIONS,
        { key, cause: res.error },
      );
    }
    return res.value;
  };
  const keys = ['renderPlanCore', 'unifiedCore', 'renderPlanKernel'];
  const supplied = [];
  for (const key of keys) {
    const value = readDep(key);
    if (present(value)) supplied.push([key, value]);
  }
  const resolver = readDep('renderPlanCoreResolver');
  if (present(resolver) && typeof resolver !== 'function') {
    throw coreError(
      `runtime deps.renderPlanCoreResolver must be a function (source, deps) => adapter | null (received ${typeof resolver})`,
      RENDER_PLAN_CORE_ERROR.INVALID_OPTIONS,
      { key: 'renderPlanCoreResolver', type: typeof resolver },
    );
  }
  if (supplied.length > 1) {
    throw coreError(
      `runtime deps combine multiple render-plan core sources (${supplied.map((entry) => entry[0]).join(', ')})`,
      RENDER_PLAN_CORE_ERROR.INVALID_OPTIONS,
      { conflict: supplied.map((entry) => entry[0]) },
    );
  }
  if (supplied.length === 0) {
    if (typeof resolver !== 'function') return null;
    let resolved;
    try {
      resolved = resolver(undefined, deps);
    } catch (error) {
      if (error instanceof RenderPlanCoreError) throw error;
      throw coreError(`render-plan core resolver threw: ${errorText(error)}`, RENDER_PLAN_CORE_ERROR.INVALID_SOURCE, { cause: error });
    }
    if (resolved === null || resolved === undefined) return null;
    if (isRenderPlanCoreAdapter(resolved)) {
      if (resolved.disposed) throw coreError('render-plan core adapter has been disposed', RENDER_PLAN_CORE_ERROR.DISPOSED);
      return resolved;
    }
    return createRenderPlanCoreAdapter(resolved);
  }
  const [key, value] = supplied[0];
  if (isRenderPlanCoreAdapter(value)) {
    if (value.disposed) throw coreError('render-plan core adapter has been disposed', RENDER_PLAN_CORE_ERROR.DISPOSED);
    return value;
  }
  if (key === 'renderPlanCore' || key === 'unifiedCore') {
    if (typeof resolver === 'function') {
      let resolved;
      try {
        resolved = resolver({ [key]: value }, deps);
      } catch (error) {
        if (error instanceof RenderPlanCoreError) throw error;
        throw coreError(`render-plan core resolver threw: ${errorText(error)}`, RENDER_PLAN_CORE_ERROR.INVALID_SOURCE, { cause: error });
      }
      if (resolved === null || resolved === undefined) return null;
      if (isRenderPlanCoreAdapter(resolved)) return resolved;
      return createRenderPlanCoreAdapter(resolved);
    }
    return createRenderPlanCoreAdapter(value);
  }
  throw coreError(
    'runtime deps.renderPlanKernel is not a render-plan core adapter; render-plan kernel mode requires a core adapter from createRenderPlanCoreAdapter / resolveRuntimeRenderPlanCore (or deps.renderPlanCore / unifiedCore)',
    RENDER_PLAN_CORE_ERROR.INVALID_SOURCE,
    { source: key },
  );
}

// ---------------------------------------------------------------------------
// Plan input preparation (tree walk, pre-scan, row staging)
// ---------------------------------------------------------------------------

const ROLE_NAME_BY_CODE = Object.freeze({
  1: 'background',
  2: 'border',
  3: 'glyph',
  4: 'gradient',
  5: 'shadow',
  6: 'backdrop-blur',
  9: 'text-decoration',
  10: 'selection',
  7: 'filter',
});
const DISPLAY_NONE = DISPLAY.NONE;

function isTextNodeNode(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.nodeType === 3) return true;
  return node.tagName === '#TEXT' || node.tagName === '#TEXT_NODE';
}

function nodeIdOf(node) {
  if (!node || typeof node !== 'object') return -1;
  if (Number.isInteger(node.nodeId) && node.nodeId >= 0) return node.nodeId;
  if (Number.isInteger(node.id) && node.id >= 0) return node.id;
  return -1;
}

function childrenOf(node) {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node.childNodes)) return node.childNodes;
  if (Array.isArray(node.children)) return node.children;
  return [];
}

function failPreScan(message, code, details) {
  throw coreError(message, code, { stage: 'pre-scan', ...details });
}

function failLegacyExtras(nodeId, field, value) {
  failPreScan(
    `render-plan core pre-scan: residual legacy field ${field} at node ${nodeId} has no render-kernel row slot`,
    RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_LEGACY_EXTRAS,
    { nodeId, field, value: value === undefined ? null : value, feature: field },
  );
}

function failStyle(nodeId, reason, extra = {}) {
  failPreScan(
    `render-plan core pre-scan: unsupported style staging for node ${nodeId} (${reason})`,
    RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
    { nodeId, reason, feature: reason, ...extra },
  );
}

function failText(nodeId, reason, extra = {}) {
  failPreScan(
    `render-plan core pre-scan: unsupported text feature at node ${nodeId} (${reason})`,
    RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_TEXT,
    { nodeId, reason, feature: reason, ...extra },
  );
}

function failResource(nodeId, reason) {
  failPreScan(
    `render-plan core pre-scan: unsupported resource at node ${nodeId} (${reason})`,
    RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_RESOURCE,
    { nodeId, reason, feature: reason },
  );
}

function failBakedTransform(nodeId) {
  failPreScan(
    `render-plan core pre-scan: layout-baked transform shift (resolvedTransform) at node ${nodeId} has no UST1 transform row slot`,
    RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_BAKED_TRANSFORM,
    { nodeId, feature: 'baked-transform' },
  );
}

function coerceStyleWords(value) {
  if (value instanceof Uint32Array) {
    if (value.length !== STYLE_STRIDE_U32) return null;
    return value.slice();
  }
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    if (value.length !== STYLE_STRIDE_U32) return null;
    const out = new Uint32Array(STYLE_STRIDE_U32);
    for (let i = 0; i < STYLE_STRIDE_U32; i += 1) {
      const n = Number(value[i]);
      if (!Number.isFinite(n)) return null;
      out[i] = n >>> 0;
    }
    return out;
  }
  return null;
}

/**
 * Normalize one StyleRecord v2 row for kernel staging: validate the schema
 * rev, strip host-owned words 115/116/118 (never paint-relevant words
 * 108..114/117/119), and on a Core ABI 2 binding downgrade rev1 to rev0 after
 * validating the rev1 payload (Core ABI 3 stages rev1 unchanged).
 */
export function normalizeStyleRowForKernel(rawRow, coreAbiVersion, nodeId = -1) {
  const original = coerceStyleWords(rawRow);
  if (original === null) {
    failStyle(nodeId, 'style-row-shape');
  }
  const row = original.slice();
  const rev = row[0] >>> 0;
  let revDowngraded = false;
  if (rev > 1) {
    failStyle(nodeId, 'schema-rev-unsupported', { schemaRev: rev });
  }
  if (rev === STYLE_RECORD_V2_SCHEMA_REV_V1) {
    try {
      decodeStyleRecordV2Strict(row);
    } catch (error) {
      failStyle(nodeId, 'rev1-payload-invalid', { schemaRev: rev, cause: error });
    }
    if (coreAbiVersion !== CORE_ABI_VERSION_V3) {
      row[0] = 0;
      for (let w = 120; w < STYLE_STRIDE_U32; w += 1) row[w] = 0;
      revDowngraded = true;
    }
  }
  let stripped = 0;
  for (const word of RENDER_PLAN_CORE_HOST_OWNED_WORDS) {
    if (word >= 0 && word < STYLE_STRIDE_U32 && row[word] !== 0) {
      row[word] = 0;
      stripped += 1;
    }
  }
  return { row, original, stripped, revDowngraded };
}

function isNonNormalBlendValue(value) {
  if (typeof value !== 'string') return false;
  const v = value.trim().toLowerCase();
  return v !== '' && v !== 'normal' && v !== 'auto' && v !== 'initial' && v !== 'unset';
}

function hasDecorationDeclaration(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') {
    const v = value.replace(/!important/gi, '').trim().toLowerCase();
    return v !== '' && v !== 'none' && v !== 'initial' && v !== 'unset' && v !== 'inherit';
  }
  if (typeof value === 'object') {
    if (Array.isArray(value.lines) && value.lines.length > 0) return true;
    if (value.line !== undefined && value.line !== null && value.line !== 'none') return true;
    if (value.underline === true || value.overline === true || value.lineThrough === true || value['line-through'] === true) return true;
    for (const key of ['textDecorationLine', 'textDecoration', 'text-decoration-line']) {
      if (hasDecorationDeclaration(readProp(value, key).value)) return true;
    }
    return false;
  }
  return false;
}

function hasShadowDeclaration(value) {
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    return v !== '' && v !== 'none';
  }
  return typeof value === 'object';
}

function hasOutlineDeclaration(source) {
  if (!source || typeof source !== 'object') return false;
  const outline = readProp(source, 'outline').value;
  if (hasDecorationDeclaration(outline)) return true;
  const width = readProp(source, 'outlineWidth').value;
  if (typeof width === 'number' ? width > 0 : hasDecorationDeclaration(width)) return true;
  const style = readProp(source, 'outlineStyle').value;
  if (typeof style === 'string' && style.trim().toLowerCase() !== 'none' && style.trim().toLowerCase() !== 'solid') return true;
  if (typeof style === 'string' && style.trim().toLowerCase() === 'solid' && hasOutlineDeclaration({ outline: readProp(source, 'outlineColor').value ?? 'solid' })) return true;
  return false;
}

function hasFormControlDeclaration(source) {
  if (!source || typeof source !== 'object') return false;
  if (present(readProp(source, 'formControl').value)) return true;
  if (present(readProp(source, 'formControls').value)) return true;
  for (const key of ['formControlKind', 'formControlMode', 'formFraction', 'accentColor', 'checked', 'indeterminate']) {
    if (present(readProp(source, key).value)) return true;
  }
  return false;
}

function hasSelectionDeclaration(source) {
  if (!source || typeof source !== 'object') return false;
  return present(readProp(source, 'selectionStyle').value)
    || present(readProp(source, 'selection_style').value)
    || present(readProp(source, '::selection').value);
}

function readExtraField(extras, keys) {
  if (!extras || typeof extras !== 'object') return undefined;
  for (const key of keys) {
    const res = readProp(extras, key);
    if (res.ok && present(res.value)) return res.value;
  }
  return undefined;
}

function checkStyleSupport({ nodeId, normalized, rawStyle, extras, row, rawLayout, providerLayers, providerPseudoLayers }) {
  // M268 S2c: `background-clip: text` supports only an explicit `textGradient`
  // object source; layer-list and legacy gradient-ref sources fail closed.
  if (normalized.backgroundClip === 'text') {
    if (Array.isArray(normalized.backgroundLayers) && normalized.backgroundLayers.length > 0) {
      failText(nodeId, 'background-clip-text-layers');
    }
    if (normalized.gradRef !== null && normalized.gradRef !== undefined) {
      failText(nodeId, 'background-clip-text-gradient-ref');
    }
  }
  // 1. Residual legacy paint fields with no 128-word row slot (fail closed).
  if (isNonNormalBlendValue(normalized.mixBlendMode)) failLegacyExtras(nodeId, 'mix-blend-mode', normalized.mixBlendMode);
  const extrasMix = readExtraField(extras, ['mixBlendMode', 'mix-blend-mode', 'mix_blend_mode']);
  if (isNonNormalBlendValue(extrasMix)) failLegacyExtras(nodeId, 'mix-blend-mode', extrasMix);
  if (rawStyle && typeof rawStyle === 'object') {
    const rawMix = readExtraField(rawStyle, ['mixBlendMode', 'mix-blend-mode', 'mix_blend_mode']);
    if (isNonNormalBlendValue(rawMix)) failLegacyExtras(nodeId, 'mix-blend-mode', rawMix);
  }
  const rawIso = rawStyle && typeof rawStyle === 'object' ? readExtraField(rawStyle, ['isolation']) : undefined;
  const extrasIso = readExtraField(extras, ['isolation']);
  if (normalized.isolation === 'isolate'
    || (typeof rawIso === 'string' && rawIso.trim().toLowerCase() === 'isolate')
    || (typeof extrasIso === 'string' && extrasIso.trim().toLowerCase() === 'isolate')) {
    failLegacyExtras(nodeId, 'isolation', 'isolate');
  }
  // M268 S2c: text decoration / selection / background-clip:text gradient fill
  // are staged as text metadata descriptors (see the staging contract in the
  // module header); only residual legacy paint fields without any kernel slot
  // (outline, native form-control declarations) keep failing closed here.
  if (hasOutlineDeclaration(rawStyle) || hasOutlineDeclaration(extras)) {
    failLegacyExtras(nodeId, 'outline', 'outline');
  }
  // M296 S2i-0: native form-control primitives (M873) have no row channel or
  // production style carrier; any staged declaration fails closed instead of
  // being silently dropped.
  if (hasFormControlDeclaration(rawStyle) || hasFormControlDeclaration(extras)) {
    failLegacyExtras(nodeId, 'formControl', 'formControl');
  }

  // 2. Legacy paint channels present in the JS-oracle normalized style but
  //    absent from the staged row would be silently dropped by the kernel.
  const rowRef = (word) => (row && typeof row.length === 'number' ? row[word] >>> 0 : 0);
  const transformDeclared = normalized.transformRef !== null
    || normalized.transformOrigin !== null
    || (normalized.transform !== null && normalized.transform !== undefined);
  if (transformDeclared && rowRef(110) === 0) failStyle(nodeId, 'transform-not-in-row');
  if (normalized.gradRef !== null && rowRef(108) === 0) failStyle(nodeId, 'gradient-not-in-row');
  if (normalized.backgroundLayers !== null && normalized.backgroundLayers !== undefined && rowRef(114) === 0) {
    failStyle(nodeId, 'background-layers-not-in-row');
  }
  if (Array.isArray(providerLayers) && providerLayers.length > 0 && rowRef(114) === 0) {
    failStyle(nodeId, 'background-layers-not-in-row', { source: 'provider', layerCount: providerLayers.length });
  }
  if (providerPseudoLayers === true && rowRef(114) === 0) {
    failStyle(nodeId, 'background-layers-not-in-row', { source: 'pseudo-provider' });
  }
  const shadowDeclared = normalized.shadowRef !== null
    || (Array.isArray(normalized.textShadowRef) && normalized.textShadowRef.length > 0);
  if (shadowDeclared && rowRef(109) === 0) failStyle(nodeId, 'shadow-not-in-row');
  if (Array.isArray(normalized.filter) && normalized.filter.length > 0 && rowRef(112) === 0) {
    failStyle(nodeId, 'filter-not-in-row');
  }
  if (Array.isArray(normalized.backdropFilter) && normalized.backdropFilter.length > 0 && rowRef(113) === 0) {
    failStyle(nodeId, 'backdrop-filter-not-in-row');
  }
  if (finiteOr(normalized.backdropBlur, 0) > 0 && rowRef(113) === 0) {
    failStyle(nodeId, 'backdrop-blur-not-in-row');
  }
  const textExtrasDeclared = (normalized.textStroke !== null && normalized.textStroke !== undefined)
    || (normalized.textFillColor !== null && normalized.textFillColor !== undefined);
  if (textExtrasDeclared && rowRef(117) === 0) failStyle(nodeId, 'text-extras-not-in-row');
  if (normalized.bgImageResId !== null && normalized.bgImageResId !== undefined) {
    failResource(nodeId, 'background-image');
  }

  // 3. Layout-baked shifts and ellipsis flags are layout-channel features the
  //    kernel cannot see.
  if (rawLayout && typeof rawLayout === 'object' && !Array.isArray(rawLayout)) {
    const resolvedTransform = readProp(rawLayout, 'resolvedTransform').value;
    if (resolvedTransform !== null && resolvedTransform !== undefined) failBakedTransform(nodeId);
  }
}

function checkNodeResources(node, nodeId, svgResolver) {
  const tagRaw = readProp(node, 'tagName').value;
  const tag = typeof tagRaw === 'string' ? tagRaw.toUpperCase() : '';
  if (tag === 'IMG') failResource(nodeId, 'img');
  if (tag === 'SVG') failResource(nodeId, 'svg');
  if (typeof svgResolver === 'function') {
    let resolved = null;
    try {
      resolved = svgResolver(node);
    } catch (_svgResolverError) {
      resolved = null;
    }
    if (present(resolved)) failResource(nodeId, 'svg-resource');
  }
}

function rawRunList(raw) {
  if (!raw || typeof raw === 'string') return [];
  if (Array.isArray(raw)) {
    if (raw.length > 0 && raw.every((entry) => entry && typeof entry === 'object'
      && (entry.rect !== undefined || entry.x !== undefined || entry.uvs !== undefined || entry.glyphUvs !== undefined || entry.u0 !== undefined))) {
      return [{ glyphs: raw }];
    }
    return raw;
  }
  if (typeof raw === 'object') {
    if (Array.isArray(raw.runs)) return raw.runs;
    if (Array.isArray(raw.lines)) return raw.lines;
    return [raw];
  }
  return [];
}

function rawGlyphList(run) {
  if (!run || typeof run !== 'object') return [];
  if (Array.isArray(run.glyphs)) return run.glyphs;
  if (Array.isArray(run.lines)) {
    const out = [];
    for (const line of run.lines) {
      if (line && Array.isArray(line.glyphs)) {
        for (const glyph of line.glyphs) out.push(glyph);
      }
    }
    return out;
  }
  return [];
}

function checkRawRunFields(raw, nodeId) {
  const runs = rawRunList(raw);
  for (const run of runs) {
    if (!run || typeof run !== 'object') continue;
    if (hasShadowDeclaration(readProp(run, 'textShadow').value) || hasShadowDeclaration(readProp(run, 'textShadows').value)) {
      failText(nodeId, 'run-text-shadow');
    }
    if (present(readProp(run, 'textFillColor').value)) failText(nodeId, 'run-text-fill');
    if (present(readProp(run, 'textStroke').value)) failText(nodeId, 'run-text-stroke');
    if (present(readProp(run, 'textGradient').value)) failText(nodeId, 'text-gradient');
    for (const glyph of rawGlyphList(run)) {
      if (!glyph || typeof glyph !== 'object') continue;
      if (hasShadowDeclaration(readProp(glyph, 'textShadow').value) || hasShadowDeclaration(readProp(glyph, 'textShadows').value)) {
        failText(nodeId, 'glyph-text-shadow');
      }
      if (present(readProp(glyph, 'textFillColor').value)) failText(nodeId, 'glyph-text-fill');
      if (hasDecorationDeclaration(readProp(glyph, 'textDecoration').value)
        || hasDecorationDeclaration(readProp(glyph, 'text-decoration').value)) {
        failText(nodeId, 'glyph-text-decoration');
      }
      if (present(readProp(glyph, 'textGradient').value)) failText(nodeId, 'glyph-text-gradient');
    }
  }
}

function checkNormalizedRuns(runs, nodeId) {
  for (const run of runs) {
    if (run.textFillColor !== null && run.textFillColor !== undefined) failText(nodeId, 'run-text-fill');
    if (run.textStroke !== null && run.textStroke !== undefined) failText(nodeId, 'run-text-stroke');
    for (const glyph of run.glyphs) {
      if (glyph.textFillColor !== null && glyph.textFillColor !== undefined) failText(nodeId, 'glyph-text-fill');
      if (glyph.textDecoration !== undefined && glyph.textDecoration !== null) failText(nodeId, 'glyph-text-decoration');
    }
  }
}

function finiteTextureRef(value) {
  if (value === undefined || value === null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function stageTextRuns({ runs, nodeId, runRows, glyphRows, runsInfo, runMeta, nodeMetaInfo }) {
  let firstRunRow = 0xffffffff;
  const baseRunRow = runRows.length;
  for (let i = 0; i < runs.length; i += 1) {
    const run = runs[i];
    const meta = (runMeta && runMeta[i]) || {};
    const selectedFlags = Array.isArray(meta.selectedFlags) ? meta.selectedFlags : null;
    const runRow = new Uint32Array(RUN_STRIDE_U32);
    const glyphStart = glyphRows.length;
    for (let gi = 0; gi < run.glyphs.length; gi += 1) {
      const glyph = run.glyphs[gi];
      const grow = new Uint32Array(GLYPH_STRIDE_U32);
      const r = glyph.rect;
      grow[0] = f32Bits(r.x);
      grow[1] = f32Bits(r.y);
      grow[2] = f32Bits(r.w);
      grow[3] = f32Bits(r.h);
      const uvs = Array.isArray(glyph.uvs) && glyph.uvs.length >= 4 ? glyph.uvs : [0, 0, 1, 1];
      grow[4] = f32Bits(uvs[0]);
      grow[5] = f32Bits(uvs[1]);
      grow[6] = f32Bits(uvs[2]);
      grow[7] = f32Bits(uvs[3]);
      const glyphColor = glyph.color;
      const hasGlyphColor = Array.isArray(glyphColor) && glyphColor.length >= 4;
      if (hasGlyphColor) {
        grow[8] = f32Bits(glyphColor[0]);
        grow[9] = f32Bits(glyphColor[1]);
        grow[10] = f32Bits(glyphColor[2]);
        grow[11] = f32Bits(glyphColor[3]);
      }
      const glyphTex = finiteTextureRef(glyph.textureRef);
      const hasGlyphTex = glyphTex !== null;
      const selected = selectedFlags !== null && selectedFlags[gi] === true;
      grow[12] = ((hasGlyphColor ? 1 : 0) | (hasGlyphTex ? 2 : 0) | (selected ? 4 : 0)) >>> 0;
      grow[13] = f32Bits(hasGlyphTex ? glyphTex : 0);
      const stroke = glyph.textStroke;
      if (stroke && Array.isArray(stroke.color) && stroke.color.length >= 4) {
        grow[14] = f32Bits(finiteOr(stroke.width, 0));
        grow[15] = f32Bits(stroke.color[0]);
        grow[16] = f32Bits(stroke.color[1]);
        grow[17] = f32Bits(stroke.color[2]);
        grow[18] = f32Bits(stroke.color[3]);
      }
      grow[19] = 0;
      glyphRows.push(grow);
    }
    const glyphCount = glyphRows.length - glyphStart;
    const rr = run.rect;
    runRow[0] = f32Bits(rr.x);
    runRow[1] = f32Bits(rr.y);
    runRow[2] = f32Bits(rr.w);
    runRow[3] = f32Bits(rr.h);
    runRow[4] = glyphStart >>> 0;
    runRow[5] = glyphCount >>> 0;
    const runColor = run.color;
    const hasRunColor = Array.isArray(runColor) && runColor.length >= 4;
    const runTex = finiteTextureRef(run.textureRef);
    const hasRunTex = runTex !== null;
    runRow[6] = ((hasRunColor ? 1 : 0) | (hasRunTex ? 2 : 0) | 4) >>> 0;
    if (hasRunColor) {
      runRow[7] = f32Bits(runColor[0]);
      runRow[8] = f32Bits(runColor[1]);
      runRow[9] = f32Bits(runColor[2]);
      runRow[10] = f32Bits(runColor[3]);
    }
    runRow[11] = f32Bits(hasRunTex ? runTex : 0);
    runRow[12] = i < runs.length - 1 ? (baseRunRow + i + 1) >>> 0 : 0xffffffff;
    runRow[13] = (meta.decorationRef ?? 0) >>> 0;
    runRow[14] = (meta.ellipsisRef ?? 0) >>> 0;
    runRow[15] = 0;
    runRows.push(runRow);
    if (glyphCount > 0) {
      runsInfo.push({
        nodeId,
        text: run.text,
        rect: { x: rr.x, y: rr.y, w: rr.w, h: rr.h },
        glyphCount,
        meta: meta.info || null,
        nodeMeta: nodeMetaInfo || null,
      });
    }
    if (i === 0) firstRunRow = baseRunRow;
  }
  return firstRunRow;
}

// ---------------------------------------------------------------------------
// M268 S2c text metadata staging helpers
// ---------------------------------------------------------------------------

const TEXT_DECORATION_LINES_LIST = TEXT_DECORATION_MODES.LINES;
const TEXT_DECORATION_STYLES_LIST = TEXT_DECORATION_MODES.STYLES;
const DECO_LINE_CODE_BY_NAME = Object.freeze({ underline: 1, overline: 2, 'line-through': 3 });
const DECO_STYLE_CODE_BY_NAME = Object.freeze({ solid: 0, double: 1, dotted: 2, dashed: 3, wavy: 4 });
const DECO_LINE_NAME_BY_CODE = Object.freeze({ 1: 'underline', 2: 'overline', 3: 'line-through' });
const DECO_STYLE_NAME_BY_CODE = Object.freeze({ 0: 'solid', 1: 'double', 2: 'dotted', 3: 'dashed', 4: 'wavy' });
const DEFAULT_SELECTION_BACKGROUND = Object.freeze([0.2, 0.45, 0.85, 0.45]);

function clamp01Number(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return n < 0 ? 0 : (n > 1 ? 1 : n);
}

function stageColor4(value) {
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    if (value.length < 3) return null;
    const r = Number(value[0]);
    const g = Number(value[1]);
    const b = Number(value[2]);
    const a = value.length >= 4 ? Number(value[3]) : 1;
    if (![r, g, b, a].every(Number.isFinite)) return null;
    return [clamp01Number(r), clamp01Number(g), clamp01Number(b), clamp01Number(a)];
  }
  if (value && typeof value === 'object') {
    const r = value.r !== undefined ? value.r : value.R;
    const g = value.g !== undefined ? value.g : value.G;
    const b = value.b !== undefined ? value.b : value.B;
    const a = value.a !== undefined ? value.a : (value.A !== undefined ? value.A : (value.alpha !== undefined ? value.alpha : 1));
    if (![r, g, b, a].every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
    return [clamp01Number(r), clamp01Number(g), clamp01Number(b), clamp01Number(a)];
  }
  return null;
}

function emptyMetaRow(kind) {
  const row = new Uint32Array(TEXT_META_STRIDE_U32);
  row[0] = (TEXT_META_MAGIC | kind) >>> 0;
  return row;
}

function cloneSelectionRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const backgroundColor = record.backgroundColor !== undefined && record.backgroundColor !== null
    ? stageColor4(record.backgroundColor)
    : null;
  const color = record.color !== undefined && record.color !== null ? stageColor4(record.color) : null;
  if (!backgroundColor && !color) return null;
  return { backgroundColor, color };
}

function buildSelectionRow(record) {
  const row = emptyMetaRow(TEXT_META_KIND.SELECTION);
  let flags = 0;
  const bg = record && record.backgroundColor ? stageColor4(record.backgroundColor) : null;
  const fg = record && record.color ? stageColor4(record.color) : null;
  if (bg) flags |= 1;
  if (fg) flags |= 2;
  row[1] = flags >>> 0;
  if (bg) for (let i = 0; i < 4; i += 1) row[2 + i] = f32Bits(bg[i]);
  if (fg) for (let i = 0; i < 4; i += 1) row[6 + i] = f32Bits(fg[i]);
  return row;
}

function resolveDecorationMeta(record, baseColor) {
  if (!record || typeof record !== 'object' || !Array.isArray(record.lines) || record.lines.length === 0) return null;
  const color = record.color !== null && record.color !== undefined
    ? stageColor4(record.color)
    : (baseColor !== null && baseColor !== undefined ? stageColor4(baseColor) : null);
  const thickness = typeof record.thickness === 'number' && Number.isFinite(record.thickness) && record.thickness > 0
    ? record.thickness
    : null;
  const offset = typeof record.offset === 'number' && Number.isFinite(record.offset) ? record.offset : null;
  const style = typeof record.style === 'string' ? record.style : 'solid';
  return {
    record: { lines: record.lines.slice(), style, thickness, offset },
    color,
  };
}

function decorationLineStyleCodes(meta) {
  let lineCode = 0;
  let styleCode = 0;
  for (const line of meta.record.lines || []) {
    const code = DECO_LINE_CODE_BY_NAME[line];
    if (code) {
      lineCode = code;
      break;
    }
  }
  styleCode = DECO_STYLE_CODE_BY_NAME[meta.record.style] !== undefined ? DECO_STYLE_CODE_BY_NAME[meta.record.style] : 0;
  return { lineCode, styleCode };
}

function buildDecorationRow(meta) {
  const row = emptyMetaRow(TEXT_META_KIND.DECORATION);
  let lines = 0;
  for (const line of meta.record.lines || []) {
    const bit = TEXT_DECORATION_LINES_LIST.indexOf(line);
    if (bit >= 0) lines |= 1 << bit;
  }
  const styleName = TEXT_DECORATION_STYLES_LIST.includes(meta.record.style) ? meta.record.style : 'solid';
  const styleCode = DECO_STYLE_CODE_BY_NAME[styleName];
  let flags = (lines & 0xF) | ((styleCode & 0x7) << 4);
  if (meta.record.thickness !== null && meta.record.thickness !== undefined) flags |= 1 << 7;
  if (meta.record.offset !== null && meta.record.offset !== undefined) flags |= 1 << 8;
  const color = meta.color ? stageColor4(meta.color) : null;
  if (color) flags |= 1 << 9;
  row[1] = flags >>> 0;
  if (meta.record.thickness !== null && meta.record.thickness !== undefined) row[2] = f32Bits(meta.record.thickness);
  if (meta.record.offset !== null && meta.record.offset !== undefined) row[3] = f32Bits(meta.record.offset);
  if (color) for (let i = 0; i < 4; i += 1) row[4 + i] = f32Bits(color[i]);
  return row;
}

function buildTextPaintRow({ selectionRef = 0, gradientRef = 0 }) {
  const row = emptyMetaRow(TEXT_META_KIND.TEXT_PAINT);
  let flags = 0;
  if (selectionRef) flags |= 1;
  if (gradientRef) flags |= 2;
  row[1] = flags >>> 0;
  row[2] = selectionRef >>> 0;
  row[3] = gradientRef >>> 0;
  return row;
}

function resolveGradientStopOffsetsAdapter(entries) {
  const n = entries.length;
  if (n === 0) return [];
  const pos = entries.map((entry) => (typeof entry.offset === 'number' && Number.isFinite(entry.offset) ? entry.offset : null));
  if (n >= 2) {
    if (pos[0] === null) pos[0] = 0;
    if (pos[n - 1] === null) pos[n - 1] = 1;
  } else if (pos[0] === null) {
    pos[0] = 0;
  }
  let last = null;
  for (let i = 0; i < n; i += 1) {
    if (pos[i] === null) continue;
    if (last !== null && pos[i] < last) pos[i] = last;
    last = pos[i];
  }
  let i = 0;
  while (i < n) {
    if (pos[i] !== null) {
      i += 1;
      continue;
    }
    const start = i - 1;
    let end = i;
    while (end < n && pos[end] === null) end += 1;
    if (end >= n || start < 0) break;
    const p0 = pos[start];
    const p1 = pos[end];
    const span = end - start;
    for (let k = i; k < end; k += 1) pos[k] = p0 + ((p1 - p0) * (k - start)) / span;
    i = end;
  }
  let prev = 0;
  const out = [];
  for (let k = 0; k < n; k += 1) {
    let offset = clamp01Number(pos[k] === null ? 0 : pos[k]);
    if (offset < prev) offset = prev;
    prev = offset;
    out.push(offset);
  }
  return out;
}

function fillRepeatingStopPositionsAdapter(entries) {
  const n = entries.length;
  if (n === 0) return [];
  const pos = entries.map((entry) => (typeof entry.offset === 'number' && Number.isFinite(entry.offset) ? entry.offset : null));
  if (n >= 2) {
    if (pos[0] === null) pos[0] = 0;
    if (pos[n - 1] === null) pos[n - 1] = 1;
  } else if (pos[0] === null) {
    pos[0] = 0;
  }
  let last = null;
  for (let i = 0; i < n; i += 1) {
    if (pos[i] === null) continue;
    if (last !== null && pos[i] < last) pos[i] = last;
    last = pos[i];
  }
  let i = 0;
  while (i < n) {
    if (pos[i] !== null) {
      i += 1;
      continue;
    }
    const start = i - 1;
    let end = i;
    while (end < n && pos[end] === null) end += 1;
    if (end >= n || start < 0) {
      const fallback = start >= 0 ? pos[start] : (end < n ? pos[end] : 0);
      for (let k = i; k < n; k += 1) pos[k] = fallback;
      break;
    }
    const p0 = pos[start];
    const p1 = pos[end];
    const span = end - start;
    for (let k = i; k < end; k += 1) pos[k] = p0 + ((p1 - p0) * (k - start)) / span;
    i = end;
  }
  let prev = null;
  for (let k = 0; k < n; k += 1) {
    let v = pos[k];
    if (typeof v !== 'number' || !Number.isFinite(v)) v = prev === null ? 0 : prev;
    if (prev !== null && v < prev) v = prev;
    pos[k] = v;
    prev = v;
  }
  return pos;
}

function optionalFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readStopOffsetAdapter(stop) {
  const raw = stop.offset !== undefined && stop.offset !== null
    ? stop.offset
    : (stop.position !== undefined && stop.position !== null
      ? stop.position
      : (stop.pos !== undefined && stop.pos !== null ? stop.pos : null));
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    const pct = /^([+-]?(?:\d+\.?\d*|\.\d+))%$/.exec(trimmed);
    if (pct) {
      const v = Number(pct[1]) / 100;
      return Number.isFinite(v) ? v : null;
    }
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function parseRadialLengthAdapter(token) {
  if (typeof token !== 'string') return null;
  const t = token.trim().toLowerCase();
  if (!t) return null;
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|%)?$/.exec(t);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  return { value, percent: match[2] === '%' };
}

function radialAxisOffsetAdapter(edge, offsetPx, size) {
  if (edge === 'right' || edge === 'bottom') return size / 2 - offsetPx;
  return offsetPx - size / 2;
}

function parseRadialPositionAdapter(parts, w, h) {
  let horizontal = null;
  let vertical = null;
  let index = 0;
  const setHorizontal = (edge, spec) => {
    if (horizontal === null) horizontal = { edge, value: spec ? spec.value : 0, percent: spec ? spec.percent : false };
  };
  const setVertical = (edge, spec) => {
    if (vertical === null) vertical = { edge, value: spec ? spec.value : 0, percent: spec ? spec.percent : false };
  };
  const takeOffset = (edgeIndex) => {
    if (edgeIndex + 1 >= parts.length) return { spec: null, next: edgeIndex + 1 };
    const spec = parseRadialLengthAdapter(parts[edgeIndex + 1]);
    if (!spec) return { spec: null, next: edgeIndex + 1 };
    return { spec, next: edgeIndex + 2 };
  };
  while (index < parts.length) {
    const token = parts[index];
    if (token === 'center') {
      index += 1;
      continue;
    }
    if (token === 'left' || token === 'right') {
      const took = takeOffset(index);
      setHorizontal(token, took.spec);
      index = took.next;
      continue;
    }
    if (token === 'top' || token === 'bottom') {
      const took = takeOffset(index);
      setVertical(token, took.spec);
      index = took.next;
      continue;
    }
    const spec = parseRadialLengthAdapter(token);
    if (spec) {
      if (vertical === null && (horizontal !== null || index > 0)) setVertical('top', spec);
      else if (horizontal === null) setHorizontal('left', spec);
      else if (vertical === null) setVertical('top', spec);
    }
    index += 1;
  }
  let cx = 0;
  let cy = 0;
  if (horizontal) {
    const offsetPx = horizontal.percent ? (horizontal.value / 100) * w : horizontal.value;
    cx = radialAxisOffsetAdapter(horizontal.edge, offsetPx, w);
  }
  if (vertical) {
    const offsetPx = vertical.percent ? (vertical.value / 100) * h : vertical.value;
    cy = radialAxisOffsetAdapter(vertical.edge, offsetPx, h);
  }
  return { cx, cy };
}

// Mirror of JS `radialGeometryOf` (render-plan.mjs): descriptor grammar
// (`circle|ellipse|closest-side|farthest-side|closest-corner|farthest-corner`
// + `<size>`s + `at <position>`) and explicit radius/rx/ry/center fields.
function radialGeometryOfAdapter(gradient, w, h) {
  const ww = Math.max(0, optionalFiniteNumber(w) === null ? 0 : w);
  const hh = Math.max(0, optionalFiniteNumber(h) === null ? 0 : h);
  let centerX = gradient.centerX;
  let centerY = gradient.centerY;
  let shape = 'ellipse';
  let extent = 'farthest-corner';
  let descriptorRx = null;
  let descriptorRy = null;
  const descriptor = typeof gradient.descriptor === 'string' ? gradient.descriptor.trim().toLowerCase() : '';
  if (descriptor) {
    const atIndex = descriptor.search(/\bat\b/);
    const shapePart = atIndex >= 0 ? descriptor.slice(0, atIndex).trim() : descriptor;
    const positionPart = atIndex >= 0 ? descriptor.slice(atIndex + 2).trim() : '';
    const sizes = [];
    for (const tok of shapePart.split(/\s+/).filter(Boolean)) {
      if (tok === 'circle' || tok === 'ellipse') shape = tok;
      else if (tok === 'closest-side' || tok === 'farthest-side' || tok === 'closest-corner' || tok === 'farthest-corner') extent = tok;
      else {
        const spec = parseRadialLengthAdapter(tok);
        if (spec) sizes.push(spec);
      }
    }
    if (sizes.length === 1) {
      const only = sizes[0];
      if (only.percent) {
        descriptorRx = (only.value / 100) * ww;
        descriptorRy = (only.value / 100) * hh;
      } else {
        descriptorRx = only.value;
        descriptorRy = only.value;
      }
    } else if (sizes.length >= 2) {
      const rxSpec = sizes[0];
      const rySpec = sizes[1];
      descriptorRx = rxSpec.percent ? (rxSpec.value / 100) * ww : rxSpec.value;
      descriptorRy = rySpec.percent ? (rySpec.value / 100) * hh : rySpec.value;
    }
    if (positionPart) {
      const position = parseRadialPositionAdapter(positionPart.split(/\s+/).filter(Boolean), ww, hh);
      if (centerX === null || centerX === undefined) centerX = position.cx;
      if (centerY === null || centerY === undefined) centerY = position.cy;
    }
  }
  const cx = centerX !== null && centerX !== undefined ? (optionalFiniteNumber(centerX) === null ? 0 : centerX) : 0;
  const cy = centerY !== null && centerY !== undefined ? (optionalFiniteNumber(centerY) === null ? 0 : centerY) : 0;
  const dxLeft = Math.max(0, ww / 2 + cx);
  const dxRight = Math.max(0, ww / 2 - cx);
  const dyTop = Math.max(0, hh / 2 + cy);
  const dyBottom = Math.max(0, hh / 2 - cy);
  let rx = gradient.rx;
  let ry = gradient.ry;
  if ((rx === null || rx === undefined) && (ry === null || ry === undefined)
    && gradient.radius !== null && gradient.radius !== undefined) {
    rx = gradient.radius;
    ry = gradient.radius;
  }
  if (rx === null || rx === undefined) rx = descriptorRx;
  if (ry === null || ry === undefined) ry = descriptorRy;
  if (rx === null || ry === null) {
    let computedX;
    let computedY;
    if (shape === 'circle') {
      let r;
      if (extent === 'closest-side') {
        r = Math.min(dxLeft, dxRight, dyTop, dyBottom);
      } else if (extent === 'farthest-side') {
        r = Math.max(dxLeft, dxRight, dyTop, dyBottom);
      } else {
        const corners = [
          Math.hypot(dxLeft, dyTop), Math.hypot(dxLeft, dyBottom),
          Math.hypot(dxRight, dyTop), Math.hypot(dxRight, dyBottom),
        ];
        r = extent === 'closest-corner' ? Math.min.apply(null, corners) : Math.max.apply(null, corners);
      }
      computedX = r;
      computedY = r;
    } else if (extent === 'closest-side') {
      computedX = Math.min(dxLeft, dxRight);
      computedY = Math.min(dyTop, dyBottom);
    } else if (extent === 'farthest-side') {
      computedX = Math.max(dxLeft, dxRight);
      computedY = Math.max(dyTop, dyBottom);
    } else {
      const baseRx = extent === 'closest-corner' ? Math.min(dxLeft, dxRight) : Math.max(dxLeft, dxRight);
      const baseRy = extent === 'closest-corner' ? Math.min(dyTop, dyBottom) : Math.max(dyTop, dyBottom);
      const sRx = baseRx > 0 ? baseRx : 1;
      const sRy = baseRy > 0 ? baseRy : 1;
      const scales = [[dxLeft, dyTop], [dxLeft, dyBottom], [dxRight, dyTop], [dxRight, dyBottom]]
        .map((pair) => Math.hypot(pair[0] / sRx, pair[1] / sRy));
      const k = extent === 'closest-corner' ? Math.min.apply(null, scales) : Math.max.apply(null, scales);
      computedX = baseRx * k;
      computedY = baseRy * k;
    }
    if (rx === null) rx = computedX;
    if (ry === null) ry = computedY;
  }
  return {
    rx: Math.max(optionalFiniteNumber(rx) === null ? 0 : rx, 0.0001),
    ry: Math.max(optionalFiniteNumber(ry) === null ? 0 : ry, 0.0001),
    cx,
    cy,
  };
}

function buildTextGradient(rawGradient, frame, nodeId) {
  if (!rawGradient || typeof rawGradient !== 'object') return null;
  const kindRaw = rawGradient.kind !== undefined ? rawGradient.kind
    : (rawGradient.type !== undefined ? rawGradient.type : rawGradient.gradientType);
  const kind = kindRaw === 'radial' ? 'radial' : 'linear';
  const stopsRaw = Array.isArray(rawGradient.stops) ? rawGradient.stops : [];
  if (stopsRaw.length === 0) return null;
  const entries = [];
  for (const stop of stopsRaw) {
    let offset = null;
    let colorRaw = null;
    if (Array.isArray(stop) && stop.length >= 2) {
      const rawOffset = stop[0] === null || stop[0] === undefined ? null : Number(stop[0]);
      offset = Number.isFinite(rawOffset) ? rawOffset : null;
      colorRaw = stop[1];
    } else if (stop && typeof stop === 'object') {
      offset = readStopOffsetAdapter(stop);
      colorRaw = stop.color;
      if (stop.length && typeof stop.length === 'object') failText(nodeId, 'text-gradient-stop-length');
    } else {
      continue;
    }
    entries.push({ offset, color: stageColor4(colorRaw) || [0, 0, 0, 1] });
  }
  if (entries.length === 0) return null;
  if (entries.length > TEXT_GRADIENT_MAX_STOPS) failText(nodeId, 'text-gradient-stops', { stops: entries.length });
  const rawAngle = rawGradient.angle !== null ? rawGradient.angle : rawGradient.angleDeg;
  let angle = optionalFiniteNumber(rawAngle);
  if (angle === null) angle = optionalFiniteNumber(rawGradient.angleDeg);
  if (angle === null) {
    if (rawGradient.direction !== undefined || rawGradient.from !== undefined) {
      failText(nodeId, 'text-gradient-direction');
    }
    angle = 180;
  }
  const descriptor = typeof rawGradient.descriptor === 'string' ? rawGradient.descriptor : null;
  const rawRadius = optionalFiniteNumber(rawGradient.radius);
  const radius = rawRadius !== null && rawRadius > 0 ? rawRadius : null;
  const rxRaw = optionalFiniteNumber(rawGradient.rx);
  const ryRaw = optionalFiniteNumber(rawGradient.ry);
  const centerXRaw = optionalFiniteNumber(rawGradient.centerX !== undefined ? rawGradient.centerX : rawGradient.cx);
  const centerYRaw = optionalFiniteNumber(rawGradient.centerY !== undefined ? rawGradient.centerY : rawGradient.cy);
  const repeating = rawGradient.repeating === true;
  const offsets = repeating
    ? fillRepeatingStopPositionsAdapter(entries)
    : resolveGradientStopOffsetsAdapter(entries);
  const stops = entries.map((entry, i) => ({ offset: offsets[i], color: entry.color.slice() }));
  // The kernel descriptor carries resolved radial geometry (rx/ry/cx/cy) so
  // the kernel radial_geometry_of reproduces JS radialGeometryOf(descriptor).
  let stageRadius = radius;
  let stageRx = rxRaw;
  let stageRy = ryRaw;
  let stageCx = centerXRaw;
  let stageCy = centerYRaw;
  if (kind === 'radial') {
    const geom = radialGeometryOfAdapter({
      descriptor,
      centerX: centerXRaw,
      centerY: centerYRaw,
      rx: rxRaw,
      ry: ryRaw,
      radius,
    }, frame[2], frame[3]);
    stageRadius = null;
    stageRx = geom.rx;
    stageRy = geom.ry;
    stageCx = geom.cx;
    stageCy = geom.cy;
  }
  const row = emptyMetaRow(TEXT_META_KIND.TEXT_GRADIENT);
  row[1] = ((repeating ? 1 : 0) | (kind === 'radial' ? 2 : 0)) >>> 0;
  row[2] = f32Bits(angle);
  row[3] = stageRadius === null ? f32Bits(NaN) : f32Bits(stageRadius);
  row[4] = stageRx === null ? f32Bits(NaN) : f32Bits(stageRx);
  row[5] = stageRy === null ? f32Bits(NaN) : f32Bits(stageRy);
  row[6] = stageCx === null ? f32Bits(NaN) : f32Bits(stageCx);
  row[7] = stageCy === null ? f32Bits(NaN) : f32Bits(stageCy);
  for (let i = 0; i < 4; i += 1) row[8 + i] = f32Bits(frame[i]);
  row[12] = stops.length >>> 0;
  row[13] = 0;
  for (let i = 0; i < stops.length; i += 1) {
    const base = 14 + i * 5;
    row[base] = f32Bits(stops[i].offset);
    for (let k = 0; k < 4; k += 1) row[base + 1 + k] = f32Bits(stops[i].color[k]);
  }
  const normalized = {
    kind,
    stops,
    angle,
    descriptor,
    radius,
    rx: rxRaw,
    ry: ryRaw,
    centerX: centerXRaw,
    centerY: centerYRaw,
    repeating,
  };
  return { row, normalized, frame: frame.slice() };
}

function glyphCodePointOfAdapter(glyph) {
  if (!glyph) return undefined;
  if (glyph.codePoint !== undefined && glyph.codePoint !== null) return glyph.codePoint;
  if (typeof glyph.char === 'string' && glyph.char.length > 0) return glyph.char.codePointAt(0);
  return undefined;
}

function glyphUvsValidAdapter(glyph) {
  return Boolean(glyph) && Array.isArray(glyph.uvs) && glyph.uvs.length === 4
    && glyph.uvs.every((v) => typeof v === 'number' && Number.isFinite(v));
}

function glyphTextureRefAdapter(glyph) {
  if (!glyph) return null;
  const value = glyph.textureRef;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function normalizeEllipsisStroke(stroke) {
  if (!stroke || typeof stroke !== 'object') return null;
  const width = Number(stroke.width);
  const color = stageColor4(stroke.color);
  if (!(Number.isFinite(width) && width > 0) || !color || !(color[3] > 0)) return null;
  return { width, color };
}

function probeEllipsisGlyphAdapter(provider, providerCtx, layoutRect) {
  if (typeof provider !== 'function') return null;
  try {
    const synthetic = {
      nodeId: -123456789,
      nodeType: 3,
      tagName: '#TEXT',
      textContent: '\u2026\u2026',
      childNodes: [],
    };
    const probeCtx = { ...providerCtx, node: synthetic };
    const raw = provider(synthetic, probeCtx);
    if (raw === null || raw === undefined) return null;
    const probeRuns = normalizeTextRuns(synthetic, raw, layoutRect);
    const glyphs = [];
    for (const probeRun of probeRuns) {
      if (probeRun && Array.isArray(probeRun.glyphs)) {
        for (const glyph of probeRun.glyphs) glyphs.push(glyph);
      }
    }
    if (glyphs.length < 2) return null;
    const first = glyphs[0];
    const second = glyphs[1];
    const advance = second.rect.x - first.rect.x;
    if (glyphCodePointOfAdapter(first) !== 0x2026) return null;
    if (!glyphUvsValidAdapter(first)) return null;
    const page = glyphTextureRefAdapter(first);
    if (page === null) return null;
    if (!(Number.isFinite(advance) && advance > 0) || !(first.rect.w > 0 && first.rect.h > 0)) return null;
    const originX = layoutRect && Number.isFinite(layoutRect.x) ? layoutRect.x : 0;
    const originY = layoutRect && Number.isFinite(layoutRect.y) ? layoutRect.y : 0;
    return {
      uvs: first.uvs.slice(),
      textureRef: page,
      color: first.color ? stageColor4(first.color) : null,
      fill: first.textFillColor ? stageColor4(first.textFillColor) : null,
      stroke: first.textStroke ? normalizeEllipsisStroke(first.textStroke) : null,
      yRel: first.rect.y - originY,
      w: first.rect.w,
      h: first.rect.h,
      advance,
    };
  } catch (_probeError) {
    return null;
  }
}

function buildEllipsisRow({ rightEdge, advance, already, yRel, w, h, uvs, textureRef, color, stroke, fill, pinned }) {
  const row = emptyMetaRow(TEXT_META_KIND.ELLIPSIS);
  let flags = 0;
  if (color) flags |= 1;
  if (stroke) flags |= 2;
  if (yRel !== null && yRel !== undefined) flags |= 4;
  if (fill) flags |= 8;
  if (already) flags |= 16;
  row[1] = flags >>> 0;
  row[2] = f32Bits(rightEdge);
  const validAdvance = typeof advance === 'number' && Number.isFinite(advance) && advance > 0;
  row[3] = validAdvance ? f32Bits(advance) : f32Bits(NaN);
  if (yRel !== null && yRel !== undefined) row[4] = f32Bits(yRel);
  row[5] = f32Bits(w);
  row[6] = f32Bits(h);
  for (let i = 0; i < 4; i += 1) row[7 + i] = f32Bits(uvs[i]);
  row[11] = f32Bits(textureRef);
  if (color) for (let i = 0; i < 4; i += 1) row[12 + i] = f32Bits(color[i]);
  if (stroke) {
    row[16] = f32Bits(stroke.width);
    for (let i = 0; i < 4; i += 1) row[17 + i] = f32Bits(stroke.color[i]);
  }
  if (fill) for (let i = 0; i < 4; i += 1) row[21 + i] = f32Bits(fill[i]);
  row[25] = pinned === null || pinned === undefined ? 0xffffffff : (pinned >>> 0);
  return row;
}

function resolveEllipsisDescriptorForRun(run, { edge, getProbe, ellipsisText }) {
  const glyphs = run && Array.isArray(run.glyphs) ? run.glyphs : [];
  if (glyphs.length === 0 || !Number.isFinite(edge)) return null;
  const EPS = 0.01;
  const len = glyphs.length;
  const anchor = glyphs[0].rect.x;
  const penOriginX = run.rect && Number.isFinite(run.rect.x) ? run.rect.x : anchor;
  const penOriginY = run.rect && Number.isFinite(run.rect.y) ? run.rect.y : glyphs[0].rect.y;
  const penRight = (count) => {
    if (count <= 0) return 0;
    if (count < len) return glyphs[count].rect.x - anchor;
    const last = glyphs[len - 1];
    return last.rect.x + last.rect.w - anchor;
  };
  const probeOrNull = () => (typeof getProbe === 'function' ? getProbe() : null);
  const lastIsEllipsis = glyphCodePointOfAdapter(glyphs[len - 1]) === 0x2026;
  // JS resolveEllipsisGlyph scan: backwards for any U+2026 (last one wins);
  // advance is the next glyph's cell delta, else the provider probe advance.
  let ellipsisInfo = null;
  if (lastIsEllipsis) {
    ellipsisInfo = { glyph: glyphs[len - 1], index: len - 1, advance: null };
  } else {
    for (let i = len - 1; i >= 0; i -= 1) {
      const glyph = glyphs[i];
      if (glyphCodePointOfAdapter(glyph) !== 0x2026) continue;
      let advance = null;
      if (i + 1 < len) {
        const delta = glyphs[i + 1].rect.x - glyph.rect.x;
        if (Number.isFinite(delta) && delta > 0) advance = delta;
      }
      ellipsisInfo = { glyph, index: i, advance };
      break;
    }
  }
  // JS already-present keep-run branch: ONLY when the LAST glyph is U+2026.
  if (lastIsEllipsis) {
    const g = glyphs[len - 1];
    let advance = ellipsisInfo.advance;
    if (advance === null) {
      const probe = probeOrNull();
      advance = probe ? probe.advance : null;
    }
    const existingAdvance = typeof advance === 'number' && Number.isFinite(advance) && advance > 0 ? advance : null;
    const base = {
      rightEdge: edge,
      already: true,
      yRel: g.rect.y - penOriginY,
      w: g.rect.w,
      h: g.rect.h,
      uvs: glyphUvsValidAdapter(g) ? g.uvs.slice() : [0, 0, 1, 1],
      textureRef: glyphTextureRefAdapter(g) !== null ? glyphTextureRefAdapter(g) : 0,
      color: g.color ? stageColor4(g.color) : null,
      stroke: g.textStroke ? normalizeEllipsisStroke(g.textStroke) : null,
      fill: g.textFillColor ? stageColor4(g.textFillColor) : null,
      pinned: null,
    };
    if (existingAdvance === null) return { ...base, advance: null };
    const penEnd = penOriginX + penRight(len - 1) + existingAdvance;
    if (penEnd <= edge + EPS) return { ...base, advance: existingAdvance };
    // fall through to normal truncation (descriptor from the same glyph).
  }
  let overflowIndex = -1;
  for (let i = 0; i < len; i += 1) {
    if (penOriginX + penRight(i + 1) > edge + EPS) {
      overflowIndex = i;
      break;
    }
  }
  if (overflowIndex < 0) return null;
  // JS ellipsisDescriptor(): validated U+2026 glyph descriptor (any position)
  // when the run contains U+2026; otherwise the provider probe descriptor.
  let descriptor = null;
  if (ellipsisInfo) {
    const g = ellipsisInfo.glyph;
    let advance = ellipsisInfo.advance;
    if (advance === null) {
      const probe = probeOrNull();
      advance = probe ? probe.advance : null;
    }
    const page = glyphTextureRefAdapter(g);
    const advanceOk = typeof advance === 'number' && Number.isFinite(advance) && advance > 0;
    if (glyphUvsValidAdapter(g) && page !== null && advanceOk && g.rect.w > 0 && g.rect.h > 0) {
      descriptor = {
        uvs: g.uvs.slice(),
        textureRef: page,
        color: g.color ? stageColor4(g.color) : null,
        fill: g.textFillColor ? stageColor4(g.textFillColor) : null,
        stroke: g.textStroke ? normalizeEllipsisStroke(g.textStroke) : null,
        yRel: g.rect.y - penOriginY,
        w: g.rect.w,
        h: g.rect.h,
        advance,
      };
    }
  } else {
    const probe = probeOrNull();
    if (probe) {
      descriptor = {
        uvs: probe.uvs,
        textureRef: probe.textureRef,
        color: probe.color,
        fill: probe.fill,
        stroke: probe.stroke,
        yRel: probe.yRel,
        w: probe.w,
        h: probe.h,
        advance: probe.advance,
      };
    }
  }
  if (!descriptor) {
    let legacyIndex = -1;
    for (let i = 0; i < len; i += 1) {
      const rect = glyphs[i].rect;
      if (rect.x + rect.w > edge + EPS) {
        legacyIndex = i;
        break;
      }
    }
    if (legacyIndex < 0) legacyIndex = overflowIndex;
    const legacyGlyph = glyphs[legacyIndex] || glyphs[len - 1];
    const runTexture = typeof run.textureRef === 'number' && Number.isFinite(run.textureRef) && run.textureRef >= 0
      ? run.textureRef
      : 0;
    descriptor = {
      uvs: glyphUvsValidAdapter(legacyGlyph) ? legacyGlyph.uvs.slice() : [0, 0, 1, 1],
      textureRef: glyphTextureRefAdapter(legacyGlyph) !== null ? glyphTextureRefAdapter(legacyGlyph) : runTexture,
      color: legacyGlyph.color ? stageColor4(legacyGlyph.color) : null,
      fill: legacyGlyph.textFillColor ? stageColor4(legacyGlyph.textFillColor) : null,
      stroke: legacyGlyph.textStroke ? normalizeEllipsisStroke(legacyGlyph.textStroke) : null,
      yRel: legacyGlyph.rect.y - penOriginY,
      w: legacyGlyph.rect.w,
      h: legacyGlyph.rect.h,
      advance: legacyGlyph.rect.w,
    };
  }
  const advance = descriptor.advance;
  if (!(typeof advance === 'number' && Number.isFinite(advance) && advance > 0)) return null;
  let pinned = null;
  if (typeof ellipsisText === 'string' && ellipsisText.length > 0) {
    const chars = Array.from(typeof run.text === 'string' ? run.text : '');
    const layoutChars = Array.from(ellipsisText);
    if (layoutChars[layoutChars.length - 1] === '\u2026') {
      const layoutPrefix = layoutChars.slice(0, -1);
      let matches = layoutPrefix.length <= len;
      for (let i = 0; matches && i < layoutPrefix.length; i += 1) {
        if (chars[i] !== layoutPrefix[i]) matches = false;
      }
      if (matches) {
        const fitsWith = (count) => penOriginX + penRight(count) + advance <= edge + EPS;
        if (fitsWith(layoutPrefix.length)) pinned = layoutPrefix.length;
      }
    }
  }
  return {
    rightEdge: edge,
    advance,
    already: false,
    yRel: descriptor.yRel,
    w: descriptor.w,
    h: descriptor.h,
    uvs: descriptor.uvs,
    textureRef: descriptor.textureRef,
    color: descriptor.color,
    stroke: descriptor.stroke,
    fill: descriptor.fill,
    pinned,
  };
}

function selectionRangeEndpointAdapter(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : null;
  if (typeof value === 'string') {
    const n = Number(value.trim());
    return Number.isFinite(n) ? Math.trunc(n) : null;
  }
  if (value && typeof value === 'object') {
    const inner = value.offset !== undefined ? value.offset
      : (value.index !== undefined ? value.index : value.position);
    return selectionRangeEndpointAdapter(inner);
  }
  return null;
}

function selectionRangeFromValueAdapter(value) {
  try {
    if (!value || typeof value !== 'object') return null;
    let startRaw;
    let endRaw;
    if (Array.isArray(value) || ArrayBuffer.isView(value)) {
      if (value.length < 2) return null;
      startRaw = value[0];
      endRaw = value[1];
    } else {
      const pick = (...vals) => {
        for (const v of vals) if (v !== undefined) return v;
        return undefined;
      };
      startRaw = pick(value.startOffset, value.start, value.from, value.begin, value.offsetStart);
      endRaw = pick(value.endOffset, value.end, value.to, value.offsetEnd);
      if (startRaw === undefined || endRaw === undefined) return null;
    }
    let start = selectionRangeEndpointAdapter(startRaw);
    let end = selectionRangeEndpointAdapter(endRaw);
    if (start === null || end === null || start < 0 || end < 0) return null;
    if (end < start) {
      const swap = start;
      start = end;
      end = swap;
    }
    if (!(end > start)) return null;
    return { start, end };
  } catch (_e) {
    return null;
  }
}

function selectionInfoOfAdapter(raw) {
  let flag;
  let range = null;
  try {
    if (!raw || typeof raw !== 'object') return { flag, range };
    for (const key of ['selected', 'isSelected', 'inSelection', 'highlighted', 'selectionActive']) {
      const value = raw[key];
      if (value === undefined || value === null) continue;
      if (value === true) { flag = true; break; }
      if (value === false) { flag = false; break; }
      if (typeof value === 'string') {
        const t = value.trim().toLowerCase();
        if (t === 'true') { flag = true; break; }
        if (t === 'false') { flag = false; break; }
      }
    }
    range = selectionRangeFromValueAdapter(raw.selectionRange !== undefined ? raw.selectionRange
      : (raw.selectedRange !== undefined ? raw.selectedRange : raw.selection));
    if (flag === undefined) {
      const sel = raw.selection;
      if (sel === true) flag = true;
      else if (sel === false) flag = false;
      else if (typeof sel === 'string') {
        const t = sel.trim().toLowerCase();
        if (t === 'true') flag = true;
        else if (t === 'false') flag = false;
      }
      if (flag === undefined && raw.state === 'selected') flag = true;
    }
    return { flag, range };
  } catch (_e) {
    return { flag, range };
  }
}

function selectionFlagsForRunAdapter(run, node) {
  const glyphs = run && Array.isArray(run.glyphs) ? run.glyphs : [];
  let anyFlag = false;
  const flags = glyphs.map((glyph) => {
    const info = selectionInfoOfAdapter(glyph);
    if (info.flag !== undefined) anyFlag = true;
    return info.flag === true;
  });
  if (anyFlag) return flags;
  let range = null;
  let wholeRun = false;
  try {
    const runInfo = selectionInfoOfAdapter(run);
    const runRanges = [];
    if (runInfo.range) runRanges.push(runInfo.range);
    if (run && Array.isArray(run.selectionRanges)) {
      for (const entry of run.selectionRanges) {
        const parsed = selectionRangeFromValueAdapter(entry);
        if (parsed) runRanges.push(parsed);
      }
    }
    if (runRanges.length > 0) {
      const out = glyphs.map(() => false);
      for (const one of runRanges) {
        for (let i = Math.max(0, one.start); i < Math.min(one.end, glyphs.length); i += 1) out[i] = true;
      }
      return out;
    }
    if (runInfo.flag === true) wholeRun = true;
    else {
      const nodeInfo = selectionInfoOfAdapter(node);
      if (nodeInfo.range) range = nodeInfo.range;
      else if (nodeInfo.flag === true) wholeRun = true;
    }
  } catch (_e) {
    range = null;
    wholeRun = false;
  }
  if (wholeRun) return glyphs.map(() => true);
  if (!range) return glyphs.map(() => false);
  return glyphs.map((_, i) => i >= range.start && i < range.end);
}

function cloneGradientMirror(gradient) {
  if (!gradient || typeof gradient !== 'object') return null;
  return {
    kind: gradient.kind,
    stops: (gradient.stops || []).map((stop) => ({ offset: stop.offset, color: stop.color.slice() })),
    angle: gradient.angle,
    descriptor: gradient.descriptor === undefined ? null : gradient.descriptor,
    radius: gradient.radius === undefined ? null : gradient.radius,
    rx: gradient.rx === undefined ? null : gradient.rx,
    ry: gradient.ry === undefined ? null : gradient.ry,
    centerX: gradient.centerX === undefined ? null : gradient.centerX,
    centerY: gradient.centerY === undefined ? null : gradient.centerY,
    repeating: gradient.repeating === true,
  };
}

function hasPseudoInput(input) {
  // Only actual pseudo-element paint inputs count: a per-origin resolver
  // function, a non-empty descriptor array, or a non-empty Map/Set. The
  // runtime wires pseudo box-extras / background-layer providers from the
  // resolver unconditionally (e.g. StyleResolver.getBackgroundLayers), which
  // is harmless while no pseudo elements are requested.
  const value = input.pseudoElements;
  if (!present(value)) return false;
  if (typeof value === 'function') return true;
  if (Array.isArray(value)) return value.length > 0;
  if (value instanceof Map || value instanceof Set) return value.size > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return false;
}

function hasAnimationSamplingInput(input) {
  const keyframesFn = typeof input.keyframesOf === 'function' || typeof input.getKeyframes === 'function';
  if (typeof input.animationStyleOf === 'function') return true;
  if (present(input.transitionRegistry)) return true;
  if (typeof input.transitionStyleOf === 'function' || typeof input.getTransitionStyle === 'function') return true;
  const timeRaw = input.animationTimeMs !== undefined ? input.animationTimeMs : input.timeMs;
  if (keyframesFn && Number.isFinite(Number(timeRaw))) return true;
  return false;
}

function normalizeSegmentsInput(segments, env) {
  if (!isPlainRecord(segments)) {
    throw coreError(
      'render-plan segments input must be an object { stylesSegmentId, nodesSegmentId, childrenSegmentId, sideTablesSegmentId? }',
      RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
    );
  }
  if (env.coreAbiVersion !== CORE_ABI_VERSION_V3 || !env.handoffAvailable) {
    throw coreError(
      `render-plan handoff segments are unavailable (Core ABI ${env.coreAbiVersion}, handoffAvailable ${String(env.handoffAvailable)}; need ABI 3 + CAP_ARENA_HANDOFF 0x1000 and the segment consumer exports)`,
      RENDER_PLAN_CORE_ERROR.HANDOFF_UNAVAILABLE,
      {
        coreAbiVersion: env.coreAbiVersion,
        handoffAvailable: env.handoffAvailable,
        requiredCapability: CORE_HANDOFF_CAPABILITY,
      },
    );
  }
  const stylesSegmentId = requireSegmentId(segments.stylesSegmentId, 'stylesSegmentId');
  const nodesSegmentId = requireSegmentId(segments.nodesSegmentId, 'nodesSegmentId');
  const childrenSegmentId = requireSegmentId(segments.childrenSegmentId, 'childrenSegmentId');
  const sideRaw = segments.sideTablesSegmentId;
  const sideTablesSegmentId = sideRaw === undefined || sideRaw === null ? null : requireSegmentId(sideRaw, 'sideTablesSegmentId');
  return Object.freeze({ stylesSegmentId, nodesSegmentId, childrenSegmentId, sideTablesSegmentId });
}

export function preparePlanInput(input, env = {}) {
  if (!isObjectLike(input) || !isPlainRecord(input)) {
    throw coreError('render-plan core build input must be a plain object', RENDER_PLAN_CORE_ERROR.INVALID_INPUT);
  }
  if (!isObjectLike(input.root)) {
    throw coreError('render-plan core build input requires root', RENDER_PLAN_CORE_ERROR.INVALID_INPUT, { field: 'root' });
  }
  if (typeof input.styleOf !== 'function') {
    throw coreError('render-plan core build input requires styleOf(node)', RENDER_PLAN_CORE_ERROR.INVALID_INPUT, { field: 'styleOf' });
  }
  if (present(input.viewport) && !isPlainRecord(input.viewport)) {
    throw coreError('render-plan core build viewport must be an object', RENDER_PLAN_CORE_ERROR.INVALID_VIEWPORT);
  }
  const viewport = normalizeViewport(input.viewport);
  if (hasPseudoInput(input)) {
    failPreScan(
      'render-plan core staging does not support pseudo elements (no pseudo node kind in render kernel ABI v3)',
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_PSEUDO,
      { feature: 'pseudo' },
    );
  }
  const animationSamplingActive = hasAnimationSamplingInput(input);
  let segments = env.segments === undefined ? null : env.segments;
  if (segments === null && present(input.segments)) segments = input.segments;
  const normalizedSegments = segments === null ? null : normalizeSegmentsInput(segments, env);

  const styleOf = input.styleOf;
  const layoutOf = typeof input.layoutOf === 'function' ? input.layoutOf : defaultLayoutOf;
  const rawRowOf = typeof input.styleRecordV2Of === 'function'
    ? input.styleRecordV2Of
    : (typeof input.getStyleRecordV2 === 'function' ? input.getStyleRecordV2 : null);
  const extrasOf = typeof input.boxExtrasOf === 'function'
    ? input.boxExtrasOf
    : (typeof input.getBoxExtras === 'function' ? input.getBoxExtras : null);
  const rawTablesInput = input.styleRecordV2SideTables !== undefined
    ? input.styleRecordV2SideTables
    : (input.sideTablesV2 !== undefined ? input.sideTablesV2 : null);
  let tablesV2 = null;
  if (typeof rawTablesInput === 'function') {
    try {
      const value = rawTablesInput();
      if (isObjectLike(value)) tablesV2 = value;
    } catch (_sideTablesV2Error) {
      tablesV2 = null;
    }
  } else if (isObjectLike(rawTablesInput)) {
    tablesV2 = rawTablesInput;
  }
  const legacySideTables = isObjectLike(input.sideTables) ? input.sideTables : null;
  const backgroundLayersProvider = typeof input.backgroundLayersOf === 'function'
    ? input.backgroundLayersOf
    : (typeof input.getBackgroundLayers === 'function' ? input.getBackgroundLayers : null);
  const pseudoBackgroundLayersProvider = typeof input.pseudoBackgroundLayersOf === 'function'
    ? input.pseudoBackgroundLayersOf
    : (typeof input.getPseudoBackgroundLayers === 'function' ? input.getPseudoBackgroundLayers : null);
  const providerLayerCache = new Map();
  const providerPseudoLayerCache = new Map();
  function readProviderBackgroundLayers(node) {
    if (!backgroundLayersProvider) return null;
    if (providerLayerCache.has(node)) return providerLayerCache.get(node);
    let value = null;
    try {
      const raw = backgroundLayersProvider(node);
      if (Array.isArray(raw) && raw.length > 0) value = raw;
    } catch (_providerLayersError) {
      value = null;
    }
    providerLayerCache.set(node, value);
    return value;
  }
  function readProviderPseudoBackgroundLayers(node) {
    if (!pseudoBackgroundLayersProvider) return false;
    if (providerPseudoLayerCache.has(node)) return providerPseudoLayerCache.get(node);
    let found = false;
    for (const pseudo of ['::before', '::after']) {
      try {
        const raw = pseudoBackgroundLayersProvider(node, pseudo);
        if (Array.isArray(raw) && raw.length > 0) {
          found = true;
          break;
        }
      } catch (_providerPseudoLayersError) {
        // hostile provider: treat as absent
      }
    }
    providerPseudoLayerCache.set(node, found);
    return found;
  }
  const textProvider = typeof input.textRunsProvider === 'function'
    ? input.textRunsProvider
    : (typeof input.fontGlyphsOf === 'function' ? input.fontGlyphsOf : null);
  let svgResolver = null;
  if (typeof input.svgResourceOf === 'function') svgResolver = input.svgResourceOf;
  else if (input.svgRegistry && typeof input.svgRegistry.get === 'function') svgResolver = (node) => input.svgRegistry.get(node);
  else if (typeof input.getSvgResource === 'function') svgResolver = input.getSvgResource;
  else if (input.resourceMap && typeof input.resourceMap.svgResourceOf === 'function') svgResolver = input.resourceMap.svgResourceOf;

  const nodes = [];
  const styleRows = [];
  const runRows = [];
  const glyphRows = [];
  const runsInfo = [];
  const nodeTextShadowMeta = new Map();
  const stats = {
    nodes: 0,
    styleRows: 0,
    runs: 0,
    glyphs: 0,
    strippedHostOwnedWords: 0,
    rev1DowngradedRows: 0,
    sideTableWords: 0,
  };
  let guard = 0;

  function safeStyleOf(node) {
    try {
      const value = styleOf(node);
      return value === undefined ? null : value;
    } catch (_styleOfError) {
      return null;
    }
  }
  function readExtras(node) {
    if (!extrasOf) return undefined;
    try {
      return extrasOf(node);
    } catch (_extrasError) {
      return undefined;
    }
  }
  function readLayout(node) {
    try {
      return layoutOf(node);
    } catch (_layoutError) {
      return null;
    }
  }
  function readRow(node) {
    if (rawRowOf) {
      try {
        const row = rawRowOf(node, null);
        if (present(row)) return row;
      } catch (_rowError) {
        // fall through to node stamp
      }
    }
    const stamped = readProp(node, 'styleRecordV2').value;
    return present(stamped) ? stamped : null;
  }
  function normalizeRow(rawRow, nodeId) {
    const info = normalizeStyleRowForKernel(rawRow, env.coreAbiVersion, nodeId);
    styleRows.push(info.row);
    stats.strippedHostOwnedWords += info.stripped;
    if (info.revDowngraded) stats.rev1DowngradedRows += 1;
    return {
      index: styleRows.length - 1,
      row: info.row,
      originalRow: info.original,
    };
  }
  function safeNormalize(rawStyle, extras, v2Ctx) {
    try {
      return normalizeStyle(rawStyle, legacySideTables, extras, v2Ctx);
    } catch (error) {
      return normalizeStyle(null, legacySideTables, extras, undefined);
    }
  }
  function recordNodeTextShadowMeta(rec) {
    if (rec.nodeId < 0) return;
    if (nodeTextShadowMeta.has(rec.nodeId)) {
      nodeTextShadowMeta.set(rec.nodeId, null);
      return;
    }
    nodeTextShadowMeta.set(rec.nodeId, {
      opacity: rec.accumulatedOpacity,
      layers: rec.inheritedTextShadow,
    });
  }
  function walk(node, parentRec, ancestors, isRoot) {
    guard += 1;
    if (guard > 200000) {
      throw coreError('render-plan core staging tree walk exceeded node guard', RENDER_PLAN_CORE_ERROR.INVALID_INPUT);
    }
    if (!isObjectLike(node)) return null;
    const nodeId = nodeIdOf(node);
    const rawStyle = safeStyleOf(node);
    const extras = readExtras(node);
    const rawLayout = readLayout(node);
    const rect = normalizeRect(rawLayout);
    checkNodeResources(node, nodeId, svgResolver);
    if (rawLayout && typeof rawLayout === 'object' && !Array.isArray(rawLayout)) {
      const resolvedTransform = readProp(rawLayout, 'resolvedTransform').value;
      if (resolvedTransform !== null && resolvedTransform !== undefined) failBakedTransform(nodeId);
    }
    if (!isTextNodeNode(node)) {
      const rawRow = readRow(node);
      if (rawRow === null || rawRow === undefined) failStyle(nodeId, 'missing-style-record-v2');
      const styleInfo = normalizeRow(rawRow, nodeId);
      if (animationSamplingActive && (styleInfo.originalRow[116] >>> 0) !== 0) {
        failPreScan(
          `render-plan core staging requires host-sampled styles; node ${nodeId} carries animation/transition side rows (word 116) with active sampling inputs`,
          RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_ANIMATION,
          { nodeId, feature: 'animations' },
        );
      }
      const normalized = safeNormalize(rawStyle, extras, { words: styleInfo.originalRow, tables: tablesV2 });
      checkStyleSupport({
        nodeId,
        normalized,
        rawStyle,
        extras,
        row: styleInfo.row,
        rawLayout,
        providerLayers: readProviderBackgroundLayers(node),
        providerPseudoLayers: readProviderPseudoBackgroundLayers(node),
      });
      // M268 S2c element-level text paint inheritance context.
      let ownDecoration = null;
      if (normalized.textDecoration && typeof normalized.textDecoration === 'object'
        && Array.isArray(normalized.textDecoration.lines) && normalized.textDecoration.lines.length > 0) {
        ownDecoration = resolveDecorationMeta(normalized.textDecoration, normalized.color);
      }
      const inheritedDecoration = ownDecoration || (parentRec ? parentRec.inheritedDecoration : null);
      const ownSelection = normalized.selectionStyle ? cloneSelectionRecord(normalized.selectionStyle) : null;
      const inheritedSelection = ownSelection || (parentRec ? parentRec.inheritedSelection : null);
      let clipTextGradient = null;
      if (normalized.backgroundClip === 'text') {
        const layerList = Array.isArray(normalized.backgroundLayers) && normalized.backgroundLayers.length > 0;
        const row114 = styleInfo.originalRow ? (styleInfo.originalRow[114] >>> 0) : 0;
        if (layerList || row114 !== 0) failText(nodeId, 'background-clip-text-layers');
        if (normalized.gradRef !== null && normalized.gradRef !== undefined) {
          failText(nodeId, 'background-clip-text-gradient-ref');
        }
        if (normalized.textGradient && typeof normalized.textGradient === 'object'
          && rect && rect.w > 0 && rect.h > 0) {
          const frame = [rect.x, rect.y, rect.w, rect.h];
          const built = buildTextGradient(normalized.textGradient, frame, nodeId);
          if (built) {
            styleRows.push(built.row);
            clipTextGradient = { ref: styleRows.length, normalized: built.normalized, frame: built.frame };
          }
        }
      }
      const inheritedTextGradient = clipTextGradient || (parentRec ? parentRec.inheritedTextGradient : null);
      const ownClips = (normalized.overflowX !== undefined && (normalized.overflowX >>> 0) !== 0)
        || (normalized.overflowY !== undefined && (normalized.overflowY >>> 0) !== 0);
      const hasClip = ownClips || (parentRec ? parentRec.hasClip === true : false);
      // M296 S2i-0: f64 opacity accumulation + effective raw text-shadow layers
      // (mirrors the JS walker's ctx.opacity / inheritedTextShadow) so the
      // text-shadow table reattach can recompute layer alpha in f64 instead of
      // keeping the kernel table's f32-rounded alpha.
      const accumulatedOpacity = clamp01((parentRec ? parentRec.accumulatedOpacity : 1) * normalized.opacity);
      const ownTextShadow = Array.isArray(normalized.textShadowRef) && normalized.textShadowRef.length > 0
        ? normalized.textShadowRef
        : null;
      const inheritedTextShadow = ownTextShadow || (parentRec ? parentRec.inheritedTextShadow : null);
      const rec = {
        index: nodes.length,
        node,
        nodeId,
        kind: 0,
        parentIndex: parentRec ? parentRec.index : -1,
        styleRowIndex: styleInfo.index,
        stagedRow: styleInfo.row,
        originalRow: styleInfo.originalRow,
        runRow: 0xffffffff,
        rect,
        hasRect: rect !== null,
        children: [],
        normalized,
        rawStyle,
        inheritedDecoration,
        inheritedSelection,
        inheritedTextGradient,
        hasClip,
        accumulatedOpacity,
        inheritedTextShadow,
      };
      nodes.push(rec);
      recordNodeTextShadowMeta(rec);
      if (normalized.display === DISPLAY_NONE) return rec;
      const kids = childrenOf(node);
      if (kids.length > 0) {
        const nextAncestors = ancestors.concat(rec);
        for (const child of kids) {
          const childRec = walk(child, rec, nextAncestors, false);
          if (childRec) rec.children.push(childRec.index);
        }
      }
      return rec;
    }
    // Text node.
    let styleInfo = null;
    let shared = false;
    const ownRawRow = readRow(node);
    if (ownRawRow !== null && ownRawRow !== undefined) {
      styleInfo = normalizeRow(ownRawRow, nodeId);
    } else if (parentRec && (rawStyle === null || parentRec.rawStyle === rawStyle)) {
      styleInfo = { index: parentRec.styleRowIndex, row: parentRec.stagedRow, originalRow: parentRec.originalRow };
      shared = true;
    } else if (rawStyle !== null) {
      for (let i = ancestors.length - 1; i >= 0; i -= 1) {
        const ancestor = ancestors[i];
        if (ancestor.rawStyle === rawStyle) {
          styleInfo = { index: ancestor.styleRowIndex, row: ancestor.stagedRow, originalRow: ancestor.originalRow };
          shared = true;
          break;
        }
      }
    }
    if (styleInfo === null) failStyle(nodeId, 'missing-style-record-v2');
    const v2Ctx = styleInfo.originalRow ? { words: styleInfo.originalRow, tables: tablesV2 } : undefined;
    const ownNormalized = safeNormalize(rawStyle, extras, v2Ctx);
    const parentRawStyle = parentRec ? parentRec.rawStyle : null;
    const parentStyle = parentRec ? parentRec.normalized : null;
    const effectiveStyle = rawStyle !== null
      ? ((rawStyle === parentRawStyle && parentStyle) ? parentStyle : ownNormalized)
      : (parentStyle || safeNormalize(null, extras, undefined));
    checkStyleSupport({
      nodeId,
      normalized: effectiveStyle,
      rawStyle,
      extras,
      row: styleInfo.row,
      rawLayout,
    });
    let raw = null;
    const providerCtx = {
      node,
      style: effectiveStyle,
      rawStyle,
      rect,
      viewport: { width: viewport.width, height: viewport.height },
    };
    if (textProvider) {
      try {
        raw = textProvider(node, providerCtx);
      } catch (error) {
        throw coreError(
          `render-plan core text provider threw for node ${nodeId}: ${errorText(error)}`,
          RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
          { nodeId, cause: error },
        );
      }
    }
    checkRawRunFields(raw, nodeId);
    const runs = normalizeTextRuns(node, raw, rect);
    checkNormalizedRuns(runs, nodeId);
    // M268 S2c node-level text metadata (selection record + text gradient).
    const ownDecoration = (effectiveStyle.textDecoration && typeof effectiveStyle.textDecoration === 'object'
      && Array.isArray(effectiveStyle.textDecoration.lines) && effectiveStyle.textDecoration.lines.length > 0)
      ? resolveDecorationMeta(effectiveStyle.textDecoration, effectiveStyle.color)
      : null;
    const nodeDecoration = ownDecoration || (parentRec ? parentRec.inheritedDecoration : null);
    const ownSelection = effectiveStyle.selectionStyle ? cloneSelectionRecord(effectiveStyle.selectionStyle) : null;
    const nodeSelection = ownSelection || (parentRec ? parentRec.inheritedSelection : null);
    const nodeTextGradient = parentRec ? parentRec.inheritedTextGradient : null;
    let selectionRef = 0;
    if (nodeSelection) {
      styleRows.push(buildSelectionRow(nodeSelection));
      selectionRef = styleRows.length;
    }
    const gradientRef = nodeTextGradient ? nodeTextGradient.ref : 0;
    let textPaintRef = 0;
    if (selectionRef !== 0 || gradientRef !== 0) {
      styleRows.push(buildTextPaintRow({ selectionRef, gradientRef }));
      textPaintRef = styleRows.length;
    }
    // M268 S2c ellipsis layout contract: layout-flagged nowrap text node with
    // a content-width edge (no ancestor overflow clip; clipped layouts fail
    // closed because the edge is clipped to the ancestor clip rect in JS).
    let ellipsisContext = null;
    if (rawLayout && typeof rawLayout === 'object' && !Array.isArray(rawLayout)
      && readProp(rawLayout, 'ellipsis').value === true && rect) {
      const whiteSpace = effectiveStyle.whiteSpace;
      const softWrap = whiteSpace === 'normal' || whiteSpace === 'pre-wrap' || whiteSpace === 'prewrap'
        || whiteSpace === 'pre-line' || whiteSpace === 'preline' || whiteSpace === 'break-spaces';
      if (!softWrap) {
        if (parentRec && parentRec.hasClip === true) {
          failText(nodeId, 'ellipsis-clip');
        }
        const rawContentW = readProp(rawLayout, 'contentW').value;
        const rawContentX = readProp(rawLayout, 'contentX').value;
        const contentW = typeof rawContentW === 'number' && Number.isFinite(rawContentW) && rawContentW >= 0 ? rawContentW : null;
        const contentX = typeof rawContentX === 'number' && Number.isFinite(rawContentX) ? rawContentX : null;
        const edge = contentW !== null ? (contentX !== null ? contentX : rect.x) + contentW : rect.x + rect.w;
        let ellipsisText = null;
        const rawEllipsisText = readProp(rawLayout, 'ellipsisText').value;
        if (typeof rawEllipsisText === 'string') ellipsisText = rawEllipsisText;
        else {
          const linesRaw = readProp(rawLayout, 'lines').value;
          if (Array.isArray(linesRaw) && linesRaw[0] && typeof linesRaw[0].text === 'string') {
            ellipsisText = linesRaw[0].text;
          }
        }
        let probeResolved = false;
        let probeMemo = null;
        const getProbe = () => {
          if (!probeResolved) {
            probeResolved = true;
            probeMemo = probeEllipsisGlyphAdapter(textProvider, providerCtx, rect);
          }
          return probeMemo;
        };
        ellipsisContext = { edge, ellipsisText, getProbe };
      }
    }
    const nodeMetaInfo = {
      selectionRecord: nodeSelection,
      textGradient: nodeTextGradient ? { normalized: nodeTextGradient.normalized, frame: nodeTextGradient.frame } : null,
      fontSize: effectiveStyle.fontSize,
      decorations: [],
      textPaintRef,
    };
    const runMeta = [];
    for (const run of runs) {
      const selectedFlags = selectionFlagsForRunAdapter(run, node);
      let decorationMeta = null;
      if (run.textDecoration !== undefined) {
        let rec = null;
        try {
          rec = normalizeTextDecoration(run.textDecoration, {
            fontSize: effectiveStyle.fontSize,
            rootFontSize: 16,
            currentColor: run.color || effectiveStyle.color,
          });
        } catch (_decoError) {
          rec = null;
        }
        if (rec) decorationMeta = resolveDecorationMeta(rec, run.color || effectiveStyle.color);
      } else if (nodeDecoration) {
        decorationMeta = nodeDecoration;
      }
      let decorationRef = 0;
      let decorationInfo = null;
      if (decorationMeta) {
        styleRows.push(buildDecorationRow(decorationMeta));
        decorationRef = styleRows.length;
        const codes = decorationLineStyleCodes(decorationMeta);
        decorationInfo = {
          record: decorationMeta.record,
          color: decorationMeta.color,
          lineCode: codes.lineCode,
          styleCode: codes.styleCode,
          thickness: decorationMeta.record.thickness,
          offset: decorationMeta.record.offset,
          fontSize: effectiveStyle.fontSize,
        };
        nodeMetaInfo.decorations.push(decorationInfo);
      }
      let ellipsisRef = 0;
      if (ellipsisContext) {
        const resolved = resolveEllipsisDescriptorForRun(run, ellipsisContext);
        if (resolved) {
          styleRows.push(buildEllipsisRow(resolved));
          ellipsisRef = styleRows.length;
        }
      }
      runMeta.push({
        decorationRef,
        ellipsisRef,
        selectedFlags,
        info: { decoration: decorationInfo, ellipsis: ellipsisRef !== 0 },
      });
    }
    const runRow = stageTextRuns({ runs, nodeId, runRows, glyphRows, runsInfo, runMeta, nodeMetaInfo });
    const paintsText = runs.some((run) => Array.isArray(run.glyphs) && run.glyphs.length > 0);
    const distinctOwn = rawStyle !== null && rawStyle !== (parentRec ? parentRec.rawStyle : null);
    const accumulatedOpacity = clamp01(
      (parentRec ? parentRec.accumulatedOpacity : 1) * (distinctOwn ? effectiveStyle.opacity : 1),
    );
    const ownTextShadow = Array.isArray(effectiveStyle.textShadowRef) && effectiveStyle.textShadowRef.length > 0
      ? effectiveStyle.textShadowRef
      : null;
    const inheritedTextShadow = ownTextShadow || (parentRec ? parentRec.inheritedTextShadow : null);
    const rec = {
      index: nodes.length,
      node,
      nodeId,
      kind: 1,
      parentIndex: parentRec ? parentRec.index : -1,
      styleRowIndex: styleInfo.index,
      stagedRow: styleInfo.row,
      originalRow: styleInfo.originalRow,
      runRow,
      rect,
      hasRect: rect !== null,
      children: [],
      normalized: effectiveStyle,
      rawStyle,
      sharedRow: shared,
      paintsText,
      textPaintRef,
      accumulatedOpacity,
      inheritedTextShadow,
    };
    nodes.push(rec);
    recordNodeTextShadowMeta(rec);
    return rec;
  }

  walk(input.root, null, [], true);

  // P1-1: the render kernel attaches a resolved clip-shape (style word 111)
  // only to the owning element's own items; descendant clip-path propagation
  // (JS nodeParentIds/nodeClipShapes) is not modelled. Fail closed whenever a
  // clipped element has a staged descendant that would emit paint items
  // (box / gradient / shadow / filter / glyph).
  function stylePaintsItems(style) {
    if (!style || typeof style !== 'object') return false;
    if (Array.isArray(style.bgColor) && style.bgColor[3] > 0) return true;
    if (finiteOr(style.borderWidth, 0) > 0
      && (style.borderStyle >>> 0) !== 0
      && Array.isArray(style.borderColor)
      && style.borderColor[3] > 0) return true;
    if (style.shadowRef !== null && style.shadowRef !== undefined) return true;
    if (Array.isArray(style.textShadowRef) && style.textShadowRef.length > 0) return true;
    if (style.gradRef !== null && style.gradRef !== undefined) return true;
    if (Array.isArray(style.backgroundLayers) && style.backgroundLayers.length > 0) return true;
    if (Array.isArray(style.filter) && style.filter.length > 0) return true;
    if (Array.isArray(style.backdropFilter) && style.backdropFilter.length > 0) return true;
    if (finiteOr(style.backdropBlur, 0) > 0) return true;
    return false;
  }
  for (const clipped of nodes) {
    if (clipped.kind !== 0 || !clipped.originalRow || (clipped.originalRow[111] >>> 0) === 0) continue;
    const stack = [...clipped.children];
    while (stack.length > 0) {
      const idx = stack.pop();
      const descendant = nodes[idx];
      if (!descendant) continue;
      const paints = descendant.kind === 1
        ? descendant.paintsText === true
        : stylePaintsItems(descendant.normalized);
      if (paints) {
        failStyle(clipped.nodeId, 'clip-path-descendants', {
          clippedNodeId: clipped.nodeId,
          descendantNodeId: descendant.nodeId,
          descendantKind: descendant.kind === 1 ? 'text' : 'element',
        });
      }
      for (const childIndex of descendant.children) stack.push(childIndex);
    }
  }

  const nodeWords = new Uint32Array(nodes.length * NODE_STRIDE_U32);
  const childrenList = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const rec = nodes[i];
    const base = i * NODE_STRIDE_U32;
    const childStart = childrenList.length;
    for (const ci of rec.children) childrenList.push(ci);
    nodeWords[base] = rec.parentIndex < 0 ? 0xffffffff : rec.parentIndex >>> 0;
    nodeWords[base + 1] = childStart >>> 0;
    nodeWords[base + 2] = rec.children.length >>> 0;
    nodeWords[base + 3] = rec.nodeId < 0 ? 0xffffffff : (rec.nodeId | 0) >>> 0;
    nodeWords[base + 4] = rec.styleRowIndex >>> 0;
    nodeWords[base + 5] = rec.runRow >>> 0;
    nodeWords[base + 6] = rec.kind >>> 0;
    nodeWords[base + 7] = ((rec.hasRect ? 1 : 0) | (((rec.textPaintRef || 0) >>> 0) << 8)) >>> 0;
    if (rec.rect) {
      nodeWords[base + 8] = f32Bits(rec.rect.x);
      nodeWords[base + 9] = f32Bits(rec.rect.y);
      nodeWords[base + 10] = f32Bits(rec.rect.w);
      nodeWords[base + 11] = f32Bits(rec.rect.h);
    }
  }
  const childrenWords = Uint32Array.from(childrenList);
  const styleWords = new Uint32Array(styleRows.length * STYLE_STRIDE_U32);
  for (let i = 0; i < styleRows.length; i += 1) styleWords.set(styleRows[i], i * STYLE_STRIDE_U32);
  const runWords = new Uint32Array(runRows.length * RUN_STRIDE_U32);
  for (let i = 0; i < runRows.length; i += 1) runWords.set(runRows[i], i * RUN_STRIDE_U32);
  const glyphWords = new Uint32Array(glyphRows.length * GLYPH_STRIDE_U32);
  for (let i = 0; i < glyphRows.length; i += 1) glyphWords.set(glyphRows[i], i * GLYPH_STRIDE_U32);

  let ust1Words = null;
  if (tablesV2 !== null) {
    const cache = env.ust1Cache;
    if (cache && typeof cache.get === 'function' && cache.has(tablesV2)) {
      ust1Words = cache.get(tablesV2);
    } else {
      try {
        ust1Words = packUst1SideTables(tablesV2);
      } catch (error) {
        throw coreError(
          `render-plan core could not pack the StyleRecord v2 side tables into UST1: ${errorText(error)}`,
          RENDER_PLAN_CORE_ERROR.INVALID_INPUT,
          { cause: error, field: 'styleRecordV2SideTables' },
        );
      }
      if (cache && typeof cache.set === 'function') cache.set(tablesV2, ust1Words);
    }
  }
  stats.nodes = nodes.length;
  stats.styleRows = styleRows.length;
  stats.runs = runRows.length;
  stats.glyphs = glyphRows.length;
  stats.sideTableWords = ust1Words !== null ? ust1Words.length : EMPTY_UST1_WORDS.length;

  return {
    viewport,
    segments: normalizedSegments,
    nodeWords,
    childrenWords,
    styleWords,
    runWords,
    glyphWords,
    ust1Words,
    runsInfo,
    nodeTextShadowMeta,
    stats,
  };
}

// ---------------------------------------------------------------------------
// Output decoding (count-gated) and runtime plan assembly
// ---------------------------------------------------------------------------

const ITEM_OFF = Object.freeze({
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

const BATCH_OFF = Object.freeze({
  FIRST_INSTANCE: 0,
  INSTANCE_COUNT: 1,
  KIND: 2,
  TEXTURE_PAGE: 3,
  HAS_GRADIENT: 4,
  HAS_CLIP_PATH: 5,
  BYTE_OFFSET: 6,
  BYTE_LENGTH: 7,
});

const ITEM_MATRIX_OFF = Object.freeze({
  MATRIX: 0,
  ORIGIN: 6,
});

const CLIP_PATH_FLAG = 128;

function sliceAt(row, offset, length) {
  const out = new Array(length);
  for (let i = 0; i < length; i += 1) out[i] = row[offset + i];
  return out;
}

function decodeItemRows(itemWords) {
  const count = Math.floor(itemWords.length / ITEM_STRIDE_FLOATS);
  const out = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const row = itemWords.subarray(i * ITEM_STRIDE_FLOATS, (i + 1) * ITEM_STRIDE_FLOATS);
    const roleCode = Math.round(row[ITEM_OFF.ROLE]);
    const role = ROLE_NAME_BY_CODE[roleCode] || `role-${roleCode}`;
    out[i] = {
      kind: row[ITEM_OFF.KIND],
      role,
      roleCode,
      nodeId: row[ITEM_OFF.NODE_ID],
      rect: sliceAt(row, ITEM_OFF.RECT, 4),
      radius: sliceAt(row, ITEM_OFF.RADIUS, 4),
      radiusY: row[ITEM_OFF.RADIUS_Y_PRESENT] ? sliceAt(row, ITEM_OFF.RADIUS_Y, 4) : null,
      color: sliceAt(row, ITEM_OFF.COLOR, 4),
      borderColor: sliceAt(row, ITEM_OFF.BORDER_COLOR, 4),
      borderWidth: row[ITEM_OFF.BORDER_WIDTH],
      clipRect: row[ITEM_OFF.CLIP_PRESENT] ? sliceAt(row, ITEM_OFF.CLIP_RECT, 4) : null,
      textureRef: row[ITEM_OFF.TEXTURE_REF_PRESENT] ? row[ITEM_OFF.TEXTURE_REF] : null,
      texOrAtlasPage: row[ITEM_OFF.TEX_PAGE],
      glyphUvs: row[ITEM_OFF.GLYPH_UVS_PRESENT] ? sliceAt(row, ITEM_OFF.GLYPH_UVS, 4) : null,
      uvRect: row[ITEM_OFF.UV_RECT_PRESENT] ? sliceAt(row, ITEM_OFF.UV_RECT, 4) : null,
      auxHandle: row[ITEM_OFF.AUX_HANDLE],
      flags: row[ITEM_OFF.FLAGS],
      opacity: row[ITEM_OFF.OPACITY],
      extra: sliceAt(row, ITEM_OFF.EXTRA, 4),
      borderWidths: row[ITEM_OFF.BORDER_WIDTHS_PRESENT] ? sliceAt(row, ITEM_OFF.BORDER_WIDTHS, 4) : null,
      aExtra: row[ITEM_OFF.A_EXTRA_PRESENT] ? sliceAt(row, ITEM_OFF.A_EXTRA, 4) : null,
      borderStyle: row[ITEM_OFF.BORDER_STYLE_PRESENT] ? row[ITEM_OFF.BORDER_STYLE] : null,
      textStroke: row[ITEM_OFF.TEXT_STROKE_PRESENT]
        ? { width: row[ITEM_OFF.TEXT_STROKE_WIDTH], color: sliceAt(row, ITEM_OFF.TEXT_STROKE_COLOR, 4) }
        : null,
      pseudo: Math.round(row[ITEM_OFF.PSEUDO]),
      placeholder: Math.round(row[ITEM_OFF.PLACEHOLDER]),
      textMeta: Math.round(row[ITEM_OFF.TEXT_META]),
      textMeta2: Math.round(row[ITEM_OFF.TEXT_META2]),
    };
  }
  return out;
}

function decodeItemMatrixRows(itemMatrixWords) {
  const count = Math.floor(itemMatrixWords.length / ITEM_MATRIX_STRIDE_FLOATS);
  const out = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const base = i * ITEM_MATRIX_STRIDE_FLOATS;
    out[i] = {
      matrix: sliceAt(itemMatrixWords, base + ITEM_MATRIX_OFF.MATRIX, 6),
      origin: sliceAt(itemMatrixWords, base + ITEM_MATRIX_OFF.ORIGIN, 2),
    };
  }
  return out;
}

function decodeBatchRows(batchWords) {
  const count = Math.floor(batchWords.length / BATCH_STRIDE_U32);
  const out = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const base = i * BATCH_STRIDE_U32;
    out[i] = {
      firstInstance: batchWords[base + BATCH_OFF.FIRST_INSTANCE],
      instanceCount: batchWords[base + BATCH_OFF.INSTANCE_COUNT],
      kind: batchWords[base + BATCH_OFF.KIND] | 0,
      texturePage: batchWords[base + BATCH_OFF.TEXTURE_PAGE] | 0,
      hasGradient: batchWords[base + BATCH_OFF.HAS_GRADIENT] === 1,
      hasClipPath: batchWords[base + BATCH_OFF.HAS_CLIP_PATH] === 1,
      byteOffset: batchWords[base + BATCH_OFF.BYTE_OFFSET],
      byteLength: batchWords[base + BATCH_OFF.BYTE_LENGTH],
    };
  }
  return out;
}

function decodeClipShapeFromTable(table, slot) {
  if (!table || !Number.isInteger(slot) || slot < 0 || slot >= table.height) return null;
  const { data, width } = table;
  const rowBase = slot * width * 4;
  if (rowBase + 4 > data.length) return null;
  const kind = Math.round(data[rowBase]);
  const fillRule = Math.round(data[rowBase + 1]);
  const pointCount = Math.round(data[rowBase + 2]);
  if (kind === 1) {
    if (pointCount < 3) return null;
    const points = [];
    for (let i = 0; i < pointCount; i += 1) {
      const base = rowBase + (1 + i * 2) * 4;
      if (base + 1 >= data.length) return null;
      points.push([data[base], data[base + 1]]);
    }
    return { type: 'polygon', fillRule: fillRule === 1 ? 'evenodd' : 'nonzero', points };
  }
  if (kind === 2) {
    if (rowBase + 16 > data.length) return null;
    return {
      type: 'inset',
      rect: [data[rowBase + 4], data[rowBase + 5], data[rowBase + 6], data[rowBase + 7]],
      round: {
        horizontal: [data[rowBase + 8], data[rowBase + 9], data[rowBase + 10], data[rowBase + 11]],
        vertical: [data[rowBase + 12], data[rowBase + 13], data[rowBase + 14], data[rowBase + 15]],
      },
    };
  }
  if (kind === 3) {
    if (rowBase + 8 > data.length) return null;
    return { type: 'circle', center: [data[rowBase + 4], data[rowBase + 5]], radius: data[rowBase + 6] };
  }
  if (kind === 4) {
    if (rowBase + 8 > data.length) return null;
    return {
      type: 'ellipse',
      center: [data[rowBase + 4], data[rowBase + 5]],
      radiusX: data[rowBase + 6],
      radiusY: data[rowBase + 7],
    };
  }
  return null;
}

function buildTextRunsMirror(items, runsInfo, viewport) {
  if (!Array.isArray(runsInfo) || runsInfo.length === 0) return [];
  const glyphByNode = new Map();
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item.kind !== RENDER_KIND.GLYPH) continue;
    let list = glyphByNode.get(item.nodeId);
    if (!list) {
      list = [];
      glyphByNode.set(item.nodeId, list);
    }
    list.push(i);
  }
  const used = new Set();
  const out = [];
  for (const info of runsInfo) {
    const screen = [
      info.rect.x - viewport.scrollX,
      info.rect.y - viewport.scrollY,
      info.rect.w,
      info.rect.h,
    ];
    const candidates = glyphByNode.get(info.nodeId) || [];
    const inside = (idx) => {
      const r = items[idx].rect;
      const cx = r[0] + r[2] * 0.5;
      const cy = r[1] + r[3] * 0.5;
      return cx >= screen[0] - 0.5 && cx <= screen[0] + screen[2] + 0.5
        && cy >= screen[1] - 0.5 && cy <= screen[1] + screen[3] + 0.5;
    };
    let first = -1;
    for (const idx of candidates) {
      if (used.has(idx)) continue;
      if (inside(idx)) {
        first = idx;
        break;
      }
    }
    if (first < 0) continue;
    for (const idx of candidates) {
      if (inside(idx)) used.add(idx);
    }
    const entry = {
      text: info.text,
      rect: screen,
      glyphCount: info.glyphCount,
      source: 'air',
      instanceIndex: first,
      nodeId: info.nodeId,
    };
    if (info.meta && info.meta.ellipsis === true) {
      const ellipsisItems = candidates.filter((idx) => inside(idx)
        && (items[idx].textMeta & TEXT_META_ITEM.ELLIPSIS) !== 0);
      if (ellipsisItems.length > 0) {
        const chars = Array.from(typeof info.text === 'string' ? info.text : '');
        entry.text = chars.slice(0, Math.max(0, ellipsisItems.length - 1)).join('') + '\u2026';
        entry.glyphCount = ellipsisItems.length;
        entry.ellipsis = true;
      }
    }
    out.push(entry);
  }
  return out;
}

function decodeKernelOutputs(out) {
  const viewport = out.prepared.viewport;
  const items = decodeItemRows(out.itemWords);
  const matrices = decodeItemMatrixRows(out.itemMatrixWords);
  for (let i = 0; i < items.length; i += 1) {
    const matrixInfo = matrices[i];
    items[i].matrix = matrixInfo ? matrixInfo.matrix.slice() : [1, 0, 0, 1, 0, 0];
    if (matrixInfo && (matrixInfo.origin[0] !== 0 || matrixInfo.origin[1] !== 0)) {
      items[i].originPx = [matrixInfo.origin[0], matrixInfo.origin[1]];
    }
  }
  // Reattach text-shadow layers (stride 8: [itemIndex, x, y, blur, r, g, b, a]).
  // M296 S2i-0: the kernel table stores the layer alpha as f32 (rounded after
  // `clamp01(rawAlpha * opacity)`), which drifts by one f32 ulp from the JS
  // expander's f64 `scaledTextShadows` product at arbitrary opacity. Rebuild
  // the layers from the staged raw shadow row (x/y/blur/rgb f64) and recompute
  // alpha in f64 with the staged accumulated glyph opacity so reattached
  // layers match the JS plan oracle byte-for-byte. Fall back to the table row
  // whenever the raw layer sequence cannot be aligned 1:1 (invisible-layer
  // count mismatch, or unavailable/ambiguous staged meta).
  const rawTextShadowMeta = out.prepared ? out.prepared.nodeTextShadowMeta : null;
  const textShadowMeta = rawTextShadowMeta instanceof Map ? rawTextShadowMeta : null;
  const textShadowCount = Math.floor(out.textShadows.length / TEXT_SHADOW_STRIDE_FLOATS);
  const textShadowRowsByItem = new Map();
  for (let i = 0; i < textShadowCount; i += 1) {
    const base = i * TEXT_SHADOW_STRIDE_FLOATS;
    const itemIndex = Math.round(out.textShadows[base]);
    const rows = textShadowRowsByItem.get(itemIndex);
    if (rows) rows.push(base);
    else textShadowRowsByItem.set(itemIndex, [base]);
  }
  for (const [itemIndex, bases] of textShadowRowsByItem) {
    const item = items[itemIndex];
    if (!item) continue;
    let layers = null;
    const meta = textShadowMeta ? textShadowMeta.get(item.nodeId) : null;
    if (meta && Array.isArray(meta.layers) && meta.layers.length > 0) {
      const rebuilt = [];
      for (const raw of meta.layers) {
        const alpha = clamp01(raw.color[3] * meta.opacity);
        if (!(alpha > 0)) continue;
        rebuilt.push({
          x: raw.x,
          y: raw.y,
          blur: raw.blur,
          color: [raw.color[0], raw.color[1], raw.color[2], alpha],
        });
      }
      if (rebuilt.length === bases.length) layers = rebuilt;
    }
    if (!layers) {
      layers = bases.map((base) => ({
        x: out.textShadows[base + 1],
        y: out.textShadows[base + 2],
        blur: out.textShadows[base + 3],
        color: [
          out.textShadows[base + 4],
          out.textShadows[base + 5],
          out.textShadows[base + 6],
          out.textShadows[base + 7],
        ],
      }));
    }
    if (Array.isArray(item.textShadow)) item.textShadow.push(...layers);
    else item.textShadow = layers;
  }
  // Composite items reattach resolvedClipPath decoded from the clip table.
  if (out.clipTable) {
    for (const item of items) {
      if ((item.flags & CLIP_PATH_FLAG) === 0) continue;
      const composite = item.kind === RENDER_KIND.BACKDROP_BLUR
        || item.role === 'filter'
        || item.role === 'backdrop-blur';
      if (!composite) continue;
      const shape = decodeClipShapeFromTable(out.clipTable, Math.round(item.auxHandle));
      if (shape) item.resolvedClipPath = shape;
    }
  }
  // M268 S2c: reattach text decoration / selection / gradient / selected /
  // ellipsis metadata and materialize the textDecorations / selectionHighlights
  // mirrors from the staged descriptor info + item row word 70 bits.
  const nodeMetaMap = new Map();
  for (const info of out.prepared.runsInfo || []) {
    if (!info || !info.nodeMeta) continue;
    let entry = nodeMetaMap.get(info.nodeId);
    if (!entry) {
      entry = {
        selectionRecord: info.nodeMeta.selectionRecord || null,
        textGradient: info.nodeMeta.textGradient || null,
        decorations: [],
        fontSize: info.nodeMeta.fontSize || 16,
      };
      nodeMetaMap.set(info.nodeId, entry);
    }
    for (const deco of info.nodeMeta.decorations || []) {
      if (!entry.decorations.some((d) => d.lineCode === deco.lineCode && d.styleCode === deco.styleCode)) {
        entry.decorations.push(deco);
      }
    }
  }
  const textDecorations = [];
  const selectionHighlights = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const metaBits = item.textMeta | 0;
    if (item.role === 'glyph') {
      if ((metaBits & TEXT_META_ITEM.SELECTED) !== 0) item.selected = true;
      if ((metaBits & TEXT_META_ITEM.ELLIPSIS) !== 0) item.ellipsis = true;
      if ((metaBits & TEXT_META_ITEM.TEXT_GRADIENT) !== 0) {
        const nm = nodeMetaMap.get(item.nodeId);
        if (nm && nm.textGradient) {
          const cloned = cloneGradientMirror(nm.textGradient.normalized);
          if (cloned) item.textGradient = cloned;
        }
      }
    } else if (item.role === 'text-decoration') {
      const lineCode = (metaBits >> TEXT_META_ITEM.DECO_LINE_SHIFT) & 0x7;
      const styleCode = (metaBits >> TEXT_META_ITEM.DECO_STYLE_SHIFT) & 0x7;
      const line = DECO_LINE_NAME_BY_CODE[lineCode] || 'underline';
      const style = DECO_STYLE_NAME_BY_CODE[styleCode] || 'solid';
      const nm = nodeMetaMap.get(item.nodeId);
      let decoEntry = null;
      if (nm) {
        decoEntry = nm.decorations.find((d) => d.lineCode === lineCode && d.styleCode === styleCode)
          || nm.decorations[0]
          || null;
      }
      const fontSize = nm && nm.fontSize ? nm.fontSize : 16;
      const thickness = decoEntry && typeof decoEntry.thickness === 'number' && decoEntry.thickness > 0
        ? decoEntry.thickness
        : Math.max(1, fontSize * 0.05);
      const offset = decoEntry && typeof decoEntry.offset === 'number' ? decoEntry.offset : null;
      item.textDecoration = {
        line,
        style,
        color: item.color.slice(),
        thickness,
        offset,
      };
      const mirror = {
        nodeId: item.nodeId,
        itemIndex: i,
        line,
        style,
        rect: item.rect.slice(),
        color: item.color.slice(),
        thickness,
      };
      if (item.pseudo) mirror.pseudo = item.pseudo === 1 ? '::before' : '::after';
      textDecorations.push(mirror);
    } else if (item.role === 'selection') {
      const nm = nodeMetaMap.get(item.nodeId);
      const record = nm && nm.selectionRecord ? nm.selectionRecord : null;
      const foreground = record && record.color ? record.color.slice() : null;
      item.selectionStyle = record
        ? {
          backgroundColor: record.backgroundColor ? record.backgroundColor.slice() : null,
          color: foreground ? foreground.slice() : null,
        }
        : { backgroundColor: DEFAULT_SELECTION_BACKGROUND.slice(), color: null };
      const mirror = {
        nodeId: item.nodeId,
        itemIndex: i,
        rect: item.rect.slice(),
        color: item.color.slice(),
        backgroundColor: item.color.slice(),
      };
      if (foreground) mirror.foregroundColor = foreground;
      if (item.pseudo) mirror.pseudo = item.pseudo === 1 ? '::before' : '::after';
      selectionHighlights.push(mirror);
    }
  }
  const boxes = [];
  const backdropBlurs = [];
  const filters = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item.kind === RENDER_KIND.BOX && (item.role === 'background' || item.role === 'border')) {
      const box = {
        nodeId: item.nodeId,
        itemIndex: i,
        role: item.role,
        rect: item.rect.slice(),
        radius: item.radius.slice(),
        color: item.color.slice(),
        borderColor: item.borderColor.slice(),
        borderWidth: item.borderWidth,
      };
      if (item.radiusY) box.radiusY = item.radiusY.slice();
      boxes.push(box);
    }
    if (item.kind === RENDER_KIND.BACKDROP_BLUR) {
      const mirror = {
        nodeId: item.nodeId,
        itemIndex: i,
        bounds: item.rect.slice(),
        rect: item.rect.slice(),
        radius: item.radius.slice(),
        blur: item.extra[0],
        opacity: item.opacity,
      };
      if (item.radiusY) mirror.radiusY = item.radiusY.slice();
      if (item.resolvedClipPath) mirror.resolvedClipPath = item.resolvedClipPath;
      backdropBlurs.push(mirror);
    }
    if (item.role === 'filter') {
      const mirror = {
        nodeId: item.nodeId,
        itemIndex: i,
        bounds: item.rect.slice(),
        rect: item.rect.slice(),
        radius: item.radius.slice(),
        blur: item.extra[0],
        blurPx: item.extra[0],
        opacity: item.opacity,
      };
      if (item.radiusY) mirror.radiusY = item.radiusY.slice();
      filters.push(mirror);
    }
  }
  const textRuns = buildTextRunsMirror(items, out.prepared.runsInfo, viewport);
  const pageSet = new Set();
  for (const item of items) {
    pageSet.add(Number.isFinite(item.texOrAtlasPage) ? Math.max(0, Math.trunc(item.texOrAtlasPage)) : 0);
  }
  const plan = {
    items,
    boxes,
    textRuns,
    images: [],
    backdropBlurs,
    filters,
    groups: [],
    backgroundLayers: [],
    backgroundClipText: [],
    textDecorations,
    selectionHighlights,
    itemCount: items.length,
    texturePages: [...pageSet].sort((a, b) => a - b),
    gradTable: out.gradTable,
    clipTable: out.clipTable,
    viewport: {
      width: viewport.width,
      height: viewport.height,
      scrollX: viewport.scrollX,
      scrollY: viewport.scrollY,
      dpr: viewport.dpr,
    },
  };
  const fullFloatLength = out.instanceCount * INSTANCE_STRIDE_FLOATS;
  const packed = {
    buffer: out.instances,
    instanceCount: out.instanceCount,
    strideFloats: INSTANCE_STRIDE_FLOATS,
    byteLength: fullFloatLength * 4,
    floatLength: fullFloatLength,
    gradTable: out.gradTable,
  };
  if (out.clipTable) packed.clipTable = out.clipTable;

  const identityDrawMap = out.drawItems.length === items.length
    && out.drawItems.every((value, index) => value === index);
  let drawPlan = plan;
  let drawPacked = packed;
  if (!identityDrawMap) {
    const indexMap = new Int32Array(items.length).fill(-1);
    const drawItemsList = [];
    for (let d = 0; d < out.drawItems.length; d += 1) {
      const src = out.drawItems[d];
      if (src < 0 || src >= items.length) continue;
      indexMap[src] = drawItemsList.length;
      drawItemsList.push(items[src]);
    }
    const remapEntry = (entry, key) => {
      if (!entry || !Number.isInteger(entry[key])) return entry;
      const mapped = indexMap[entry[key]];
      return mapped >= 0 ? { ...entry, [key]: mapped } : null;
    };
    const remapList = (list, key) => list.map((entry) => remapEntry(entry, key)).filter((entry) => entry !== null);
    const drawPageSet = new Set();
    for (const item of drawItemsList) {
      drawPageSet.add(Number.isFinite(item.texOrAtlasPage) ? Math.max(0, Math.trunc(item.texOrAtlasPage)) : 0);
    }
    drawPlan = {
      ...plan,
      items: drawItemsList,
      boxes: remapList(boxes, 'itemIndex'),
      textRuns: remapList(textRuns, 'instanceIndex'),
      images: [],
      backgroundLayers: [],
      textDecorations: remapList(textDecorations, 'itemIndex'),
      selectionHighlights: remapList(selectionHighlights, 'itemIndex'),
      itemCount: drawItemsList.length,
      texturePages: [...drawPageSet].sort((a, b) => a - b),
    };
    let drawInstances = out.instances;
    if (out.instanceCount === items.length) {
      drawInstances = new Float32Array(drawItemsList.length * INSTANCE_STRIDE_FLOATS);
      for (let d = 0; d < drawItemsList.length; d += 1) {
        const src = out.drawItems[d];
        drawInstances.set(
          out.instances.subarray(src * INSTANCE_STRIDE_FLOATS, (src + 1) * INSTANCE_STRIDE_FLOATS),
          d * INSTANCE_STRIDE_FLOATS,
        );
      }
    }
    drawPacked = {
      buffer: drawInstances,
      instanceCount: drawInstances.length / INSTANCE_STRIDE_FLOATS,
      strideFloats: INSTANCE_STRIDE_FLOATS,
      byteLength: drawInstances.length * 4,
      floatLength: drawInstances.length,
      gradTable: out.gradTable,
    };
    if (out.clipTable) drawPacked.clipTable = out.clipTable;
  }
  const batches = decodeBatchRows(out.batchWords);
  return {
    ok: true,
    status: RENDER_PLAN_CORE_STATUS.OK,
    mode: 'kernel',
    planVersion: out.planVersion,
    itemCount: out.itemCount,
    instanceCount: out.instanceCount,
    batchCount: out.batchCount,
    drawItemCount: drawPlan.items.length,
    items,
    itemWords: out.itemWords,
    itemMatrices: matrices,
    itemMatrixWords: out.itemMatrixWords,
    instances: out.instances,
    batches,
    batchWords: out.batchWords,
    drawItems: out.drawItems,
    textShadows: out.textShadows,
    gradTable: out.gradTable,
    clipTable: out.clipTable,
    plan,
    drawPlan,
    drawPacked,
    packed,
    viewport: plan.viewport,
    stats: out.prepared.stats,
    unsupportedFeature: 0,
    unsupportedNode: -1,
    protocolError: '',
  };
}
