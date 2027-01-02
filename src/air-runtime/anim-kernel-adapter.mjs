/**
 * Production adapter for the unified persistent core animation/transition
 * namespace (`air_anim_*`, core ABI v5 only, `CAP_ANIM = 0x400`,
 * namespace ABI 1). Older ABI cores fail closed.
 *
 * The adapter owns every host-side rule for the namespace and performs no
 * wasm loading of its own: a host injects an already-loaded unified core
 * handle (`{ exports, memory, capabilities }` from
 * `src/air-kernel-core/core-loader.mjs` / boot resources), an explicit
 * exports table plus memory, a bootstrap binding, or raw wasm bytes/module
 * resolved through the existing `loadCoreWasm` helper (the loader selects the
 * core ABI v5 profile, the only accepted artifact).
 *
 * Fail-closed validation (`createAnimKernelAdapter` / `resolveAnimKernelAdapter`):
 *   - the unified-core probes `air_core_abi_version()` (must be the unified
 *     core ABI version 5, `CORE_ABI_VERSION_V5`; v1..v4 cores are rejected as
 *     `CORE_ABI_VERSION_MISMATCH`) and `air_core_capabilities()` must be
 *     present and callable;
 *   - the capability mask is validated with the same rules as
 *     `capability-router.mjs` (`validateCapabilities(..., { abi: 5 })`:
 *     reserved bit 0 clear, no bits outside the dist known mask `0x7ffffffe`
 *     incl. bits 22/23 `CAP_RENDER_FILTER_MATRIX 0x400000` and
 *     `CAP_RENDER_BG_GEOMETRY 0x800000` plus bits 24/25
 *     `CAP_LAYOUT_STICKY_V1 0x1000000`, `CAP_STYLE_SELECTOR_QUERY 0x2000000`,
 *     `CAP_RENDER_FILTER_STEP_MATRIX 0x4000000`, `CAP_RENDER_BG_CONIC
 *     0x8000000`, `CAP_RENDER_GROUP_BOUNDS 0x10000000`,
 *     `CAP_STYLE_VALUES_PARSE 0x20000000` and `CAP_STYLE_INLINE_PARSE
 *     0x40000000`);
 *     a wrapper-supplied mask must agree with the probe;
 *   - `canUseCore(mask, 'anim', { abi: 5 })` must be true: a core without
 *     `CAP_ANIM` (0x400) throws `CAPABILITY_MISSING` (fail-closed);
 *   - all 12 `air_anim_*` exports (the `core-loader` v5 anim export table) must
 *     be callable and `air_anim_abi_version()` must be 1;
 *   - one shared memory-like object (`buffer` with positive byteLength) must
 *     resolve without conflict (`exports.memory` or the injected memory).
 *
 * Input packing ("KEY1/UST1 core format"):
 *   - `packUst1SideTables(input)` encodes a non-canonical UST1 v1 stream from
 *     a decoded `{ tables, strings, styleCount }` stream, an ASV2
 *     side-tables container (string ids resolved through the producer
 *     interner, `asv2ToUst1`), raw bytes, or u32 words;
 *   - `encodeKey1Keyframes(input)` builds a KEY1 keyframes blob from
 *     `{ keyframes: [{ name, frames: [{ offset, declarations, timingFunction? }] }] }`
 *     (declarations object or raw CSS declaration string) or passes through
 *     prebuilt u32 words; `keyframesFromLookup(lookup, names)` gathers the
 *     production keyframes provider entries for a name list;
 *   - `packStyleRows(rows)` / `packNodeRows(nodes)` serialize 128-word
 *     StyleRecord v2 rows and 8-word AnimNodeRow records.
 *
 * Output decoding:
 *   - `decodeRowOverrides(inputRow, outputRow, tables, overrideMask?)` diffs
 *     an output row against its input row and returns the override object in
 *     the shape the production sampler returns (`opacity`, `transform`,
 *     colors, `borderWidths`/`borderWidth`, `borderStyle`, `radius`,
 *     `visibility`, `shadowRef`, `textShadowRef`), resolving transform/shadow
 *     refs through the decoded output UST1 tables; malformed output rows
 *     throw `MALFORMED_OUTPUT`. When an `ANM1` `overrideMask` is supplied
 *     (number or `{ overrideMask }`), every set bit emits its override even
 *     when the sampled value equals the static row (discrete overrides), and
 *     row-diff changes are still unioned in;
 *   - `decodeSampleRowFields(row, tables)` decodes the full sampled paint
 *     fields (used by parity tests and the transition registry);
 *   - `decodeOutputSideTables(words)` decodes the output UST1 stream.
 *
 * Opt-in `anim-v2` extension (`SAMPLE_FLAG_CONTEXT = 4` ANC1 context input,
 * `SAMPLE_FLAG_METADATA = 8` ANM1 metadata output; `crates/audit-anim-kernel`
 * Cargo feature `anim-v2`, core `ABI.md`):
 *   - the adapter feature-probes the bound core on a fresh session with
 *     `air_anim_sample(handle, 0, 0, 0, 0, 0, 8)`: an `anim-v2` core accepts
 *     the flag and returns `SIDE_TABLES_NOT_SET` (3), a default core rejects
 *     it with `INVALID_ARGUMENT` (2). The result is cached on the adapter as
 *     `animV2Supported` / `animV2ProbeStatus` (also `report()` and
 *     `probeAnimV2Support(source)`);
 *   - `encodeAnimContextTable(context, nodeRows)` builds the 16-word ANC1
 *     header (magic `0x31434E41`, version 1, nodeCount, contextFlags bit0
 *     viewport / bit1 rootFontSize / bit2 startMs / bit3 pauseElapsed,
 *     pauseEntryCount, f64 viewport width/height, rootFontSize, startMs) +
 *     AnimNodeRows + sorted 8-word pause entries (`{ nodeRow, recordIndex,
 *     elapsedMs }`, strictly ascending by `(nodeRow, recordIndex)`), with
 *     fail-closed validation mirroring `extension.rs::parse_context_table`;
 *   - `sample({ context, metadata })` / flags bits 2/3 stage the ANC1 table as
 *     the node table and decode the ANM1 block appended after the sampled
 *     rows (`styles_ptr + styles_count * 128` words, including the empty-tree
 *     header case) into `result.metadata` (`{ totals, nodes, tracks }`);
 *   - on a core without `anim-v2` the supported flags mask stays `0x3`
 *     (bits 2/3 raise `INVALID_FLAGS` with `animV2Supported: false`), and
 *     explicit `context` / `metadata: true` requests raise the typed
 *     `ANIM_V2_UNAVAILABLE` error (fail-closed);
 *   - `decodeAnimMetadataBlock(words, { expectedNodeCount? })` validates and
 *     decodes an ANM1 block (header totals, per-node 12-word records, active
 *     track records with easing/from/to values) fail-closed.
 *
 * `createAnimTransitionRegistry(options)` returns an adapter-backed
 * transition registry with the production registry surface (`advance`,
 * `inspect`, `pruneUnvisited`, `clear`, `size`): per element/pseudo entry the
 * kernel session holds the persistent registry, the static computed paint is
 * packed into a synthetic StyleRecord v2 row, transition records are packed
 * into a UST1 `animations` row, and `air_anim_sample` (flags bit1) produces
 * the interpolated row. When the bound core supports `anim-v2`, `advance()`
 * samples with flags `2 | 8` (transitions + metadata) and reports the real
 * ANM1 counters (`startedCount`/`retargetedCount`/`settledCount`/
 * `trackCount`/`runningCount`), per-node override masks (discrete overrides)
 * and `inspect().tracks`; on a default (anim-v1) core it falls back to flags
 * `2`, derives `trackCount` from the sampled override fields, and reports
 * zeroes for the three transition counters and `tracks: []`.
 *
 * Pure JS + WebAssembly only: no host module imports, no host globals, no
 * dynamic code generation, LF endings. Safe for Node, browser and WeChat
 * mini-game bundles.
 */

import {
  CORE_CAP_V5,
  canUseCore,
  validateCapabilities,
  CapabilityRouterError,
} from '../air-kernel-core/capability-router.mjs';
import {
  CORE_ABI_VERSION_V5,
  CORE_NAMESPACE_EXPORTS_V5,
  CORE_MEMORY_EXPORT,
  loadCoreWasm,
} from '../air-kernel-core/core-loader.mjs';
import {
  encodeUst1,
  decodeUst1,
  decodeUst1FrozenShared,
  asv2ToUst1,
} from '../air-contracts/ust1-codec.mjs';
import {
  createSideTables,
  SIDE_TABLE_KIND,
  SIDE_V2_ANIMATION_DIRECTION,
  SIDE_V2_ANIMATION_ENTRY_KIND,
  SIDE_V2_FILL_MODE,
  SIDE_V2_ITERATION_KIND,
  SIDE_V2_PLAY_STATE,
  STYLE_V2_PAINT_WORD,
  getStyleRecordV2Interner,
} from '../air-contracts/style-side-tables-core.mjs';
import {
  STYLE_RECORD_V2_STRIDE_WORDS,
} from '../air-contracts/style-record-v2.mjs';

const WORD_BORDER_TOP_WIDTH_UNIT = 35;
const WORD_BORDER_TOP_WIDTH_VALUE = 36;
const WORD_OPACITY_KIND = 83;
const WORD_OPACITY_VALUE = 84;
const WORD_BORDER_STYLE = STYLE_V2_PAINT_WORD.BORDER_STYLE;
const WORD_VISIBILITY = STYLE_V2_PAINT_WORD.VISIBILITY;
const WORD_BG_COLOR_R = STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R;
const WORD_COLOR_R = STYLE_V2_PAINT_WORD.COLOR_R;
const WORD_BORDER_COLOR_R = STYLE_V2_PAINT_WORD.BORDER_COLOR_R;
const WORD_RADIUS_TL = STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_LEFT;
const WORD_SHADOW_REF = 109;
const WORD_TRANSFORM_REF = 110;
const WORD_ANIMATIONS_REF = 116;

export const ANIM_KERNEL_ADAPTER_SCHEMA = 'anim-kernel-adapter/1';
export const ANIM_KERNEL_NAMESPACE = 'anim';
export const ANIM_KERNEL_ABI_VERSION = 1;
// S5-7b (M484): the anim adapter binds unified core ABI v5 only (dist,
// known capability mask 0x7ffffffe). Older ABI cores (v1..v4) fail closed as
// CORE_ABI_VERSION_MISMATCH.
export const ANIM_KERNEL_CORE_ABI_VERSION = CORE_ABI_VERSION_V5;
export const ANIM_KERNEL_CORE_ABI_VERSION_V5 = 5;
export const ANIM_KERNEL_SUPPORTED_CORE_ABI_VERSIONS = Object.freeze([
  ANIM_KERNEL_CORE_ABI_VERSION_V5,
]);
export const ANIM_KERNEL_CAPABILITY = CORE_CAP_V5.ANIM;
export const ANIM_KERNEL_KNOWN_CAPABILITIES = 0x7ffffffe;
export const ANIM_KERNEL_KNOWN_CAPABILITIES_V5 = 0x7ffffffe;
export const ANIM_KERNEL_KNOWN_CAPABILITIES_BY_ABI = Object.freeze({
  [ANIM_KERNEL_CORE_ABI_VERSION_V5]: ANIM_KERNEL_KNOWN_CAPABILITIES_V5,
});
export const ANIM_KERNEL_REQUIRED_EXPORTS = CORE_NAMESPACE_EXPORTS_V5.anim;
export const ANIM_KERNEL_STYLE_STRIDE_WORDS = STYLE_RECORD_V2_STRIDE_WORDS;
export const ANIM_KERNEL_NODE_STRIDE_WORDS = 8;

/** `air_anim_sample` flag bits (base 0..1; bits 2/3 are the opt-in anim-v2 extension). */
export const ANIM_KERNEL_SAMPLE_FLAGS = Object.freeze({
  ANIMATIONS: 1 << 0,
  TRANSITIONS: 1 << 1,
  CONTEXT: 1 << 2,
  METADATA: 1 << 3,
});
export const ANIM_KERNEL_SAMPLE_FLAGS_BASE = 0x3;
export const ANIM_KERNEL_SAMPLE_FLAGS_ANIM_V2 = 0xf;
export const ANIM_KERNEL_ANIM_V2_PROBE_FLAGS = ANIM_KERNEL_SAMPLE_FLAGS.METADATA;

/** `ANC1` context input block (SAMPLE_FLAG_CONTEXT), mirroring extension.rs. */
export const ANIM_KERNEL_CONTEXT = Object.freeze({
  MAGIC: 0x31434e41,
  VERSION: 1,
  HEADER_WORDS: 16,
  FLAG_VIEWPORT: 1 << 0,
  FLAG_ROOT_FONT_SIZE: 1 << 1,
  FLAG_START_MS: 1 << 2,
  FLAG_PAUSE_ELAPSED: 1 << 3,
  FLAGS_KNOWN: 0xf,
  PAUSE_ENTRY_WORDS: 8,
  DEFAULT_ROOT_FONT_SIZE: 16,
});

/** `ANM1` metadata output block (SAMPLE_FLAG_METADATA), mirroring extension.rs. */
export const ANIM_KERNEL_METADATA = Object.freeze({
  MAGIC: 0x314d4e41,
  VERSION: 1,
  HEADER_WORDS: 16,
  NODE_RECORD_WORDS: 12,
  TRACK_RECORD_PREFIX_WORDS: 16,
  TRACK_KIND_COUNT: 10,
});

/** `ANM1` per-node overrideMask bits (and the row-diff override kinds they cover). */
export const ANIM_KERNEL_OVERRIDE_BITS = Object.freeze({
  OPACITY: 1 << 0,
  TRANSFORM: 1 << 1,
  COLOR: 1 << 2,
  BG_COLOR: 1 << 3,
  BORDER_COLOR: 1 << 4,
  BORDER_WIDTH: 1 << 5,
  BORDER_STYLE: 1 << 6,
  RADIUS: 1 << 7,
  VISIBILITY: 1 << 8,
  SHADOW: 1 << 9,
  TEXT_SHADOW: 1 << 10,
});
export const ANIM_KERNEL_OVERRIDE_MASK_KNOWN = 0x7ff;
export const ANIM_KERNEL_TRANSITION_MASK_KNOWN = 0x3ff;

/** Transition override kinds in `TransKind::index()` order. */
export const ANIM_KERNEL_TRANSITION_KINDS = Object.freeze([
  'opacity', 'transform', 'color', 'bgColor', 'borderColor', 'borderWidth', 'borderStyle', 'radius', 'visibility', 'shadow',
]);

const ANIM_KERNEL_EASING_KEYWORDS = Object.freeze({
  1: 'linear',
  2: 'ease',
  3: 'ease-in',
  4: 'ease-out',
  5: 'ease-in-out',
  6: 'step-start',
  7: 'step-end',
});

const ANIM_KERNEL_STEPS_POSITIONS = Object.freeze({
  1: 'jump-start',
  2: 'jump-end',
  3: 'jump-none',
  4: 'jump-both',
  5: 'start',
  6: 'end',
});

/** Status codes returned by the `air_anim_*` exports (mirror ABI.md). */
export const ANIM_KERNEL_STATUS = Object.freeze({
  OK: 0,
  INVALID_HANDLE: 1,
  INVALID_ARGUMENT: 2,
  SIDE_TABLES_NOT_SET: 3,
  INVALID_SIDE_TABLES: 4,
  INVALID_KEYFRAMES: 5,
  INVALID_STYLE_ROWS: 6,
  INVALID_TREE: 7,
  INTERNAL_ERROR: 8,
});

const STATUS_ERROR_CODES = Object.freeze({
  1: 'INVALID_HANDLE',
  2: 'INVALID_ARGUMENT',
  3: 'SIDE_TABLES_NOT_SET',
  4: 'INVALID_SIDE_TABLES',
  5: 'INVALID_KEYFRAMES',
  6: 'INVALID_STYLE_ROWS',
  7: 'INVALID_TREE',
  8: 'INTERNAL_ERROR',
});

export const ANIM_KERNEL_ERROR = Object.freeze({
  INVALID_OPTIONS: 'ANIM_KERNEL_ADAPTER_INVALID_OPTIONS',
  INVALID_SOURCE: 'ANIM_KERNEL_ADAPTER_INVALID_SOURCE',
  INVALID_EXPORTS: 'ANIM_KERNEL_ADAPTER_INVALID_EXPORTS',
  MISSING_EXPORTS: 'ANIM_KERNEL_ADAPTER_MISSING_EXPORTS',
  EXPORT_CALL_FAILED: 'ANIM_KERNEL_ADAPTER_EXPORT_CALL_FAILED',
  MEMORY_INVALID: 'ANIM_KERNEL_ADAPTER_MEMORY_INVALID',
  MEMORY_MISMATCH: 'ANIM_KERNEL_ADAPTER_MEMORY_MISMATCH',
  CORE_PROBES_MISSING: 'ANIM_KERNEL_ADAPTER_CORE_PROBES_MISSING',
  CORE_ABI_VERSION_MISMATCH: 'ANIM_KERNEL_ADAPTER_CORE_ABI_VERSION_MISMATCH',
  CAPABILITIES_INVALID: 'ANIM_KERNEL_ADAPTER_CAPABILITIES_INVALID',
  CAPABILITIES_MISMATCH: 'ANIM_KERNEL_ADAPTER_CAPABILITIES_MISMATCH',
  CAPABILITY_MISSING: 'ANIM_KERNEL_ADAPTER_CAPABILITY_MISSING',
  ABI_VERSION_MISMATCH: 'ANIM_KERNEL_ADAPTER_ABI_VERSION_MISMATCH',
  SESSION_ALLOC_FAILED: 'ANIM_KERNEL_ADAPTER_SESSION_ALLOC_FAILED',
  DISPOSED: 'ANIM_KERNEL_ADAPTER_DISPOSED',
  STAGING_FAILED: 'ANIM_KERNEL_ADAPTER_STAGING_FAILED',
  INVALID_INPUT: 'ANIM_KERNEL_ADAPTER_INVALID_INPUT',
  INVALID_TIME: 'ANIM_KERNEL_ADAPTER_INVALID_TIME',
  INVALID_FLAGS: 'ANIM_KERNEL_ADAPTER_INVALID_FLAGS',
  INVALID_SIDE_TABLES: 'ANIM_KERNEL_ADAPTER_INVALID_SIDE_TABLES',
  INVALID_KEYFRAMES: 'ANIM_KERNEL_ADAPTER_INVALID_KEYFRAMES',
  INVALID_STYLE_ROWS: 'ANIM_KERNEL_ADAPTER_INVALID_STYLE_ROWS',
  INVALID_TREE: 'ANIM_KERNEL_ADAPTER_INVALID_TREE',
  MALFORMED_OUTPUT: 'ANIM_KERNEL_ADAPTER_MALFORMED_OUTPUT',
  INVALID_HANDLE: 'ANIM_KERNEL_ADAPTER_INVALID_HANDLE',
  INVALID_ARGUMENT: 'ANIM_KERNEL_ADAPTER_INVALID_ARGUMENT',
  SIDE_TABLES_NOT_SET: 'ANIM_KERNEL_ADAPTER_SIDE_TABLES_NOT_SET',
  INTERNAL_ERROR: 'ANIM_KERNEL_ADAPTER_INTERNAL_ERROR',
  CORE_REQUIRED: 'ANIM_KERNEL_ADAPTER_CORE_REQUIRED',
  ANIM_V2_UNAVAILABLE: 'ANIM_KERNEL_ADAPTER_ANIM_V2_UNAVAILABLE',
  INVALID_CONTEXT: 'ANIM_KERNEL_ADAPTER_INVALID_CONTEXT',
});

const FLATTENED_DETAIL_KEYS = Object.freeze([
  'operation',
  'exportName',
  'status',
  'statusName',
  'expected',
  'supported',
  'actual',
  'missing',
  'capabilities',
  'capabilityBit',
  'namespace',
  'reason',
  'source',
  'index',
  'label',
  'key',
]);

export class AnimKernelAdapterError extends Error {
  constructor(message, code = ANIM_KERNEL_ERROR.INVALID_OPTIONS, details = {}) {
    super(message);
    this.name = 'AnimKernelAdapterError';
    this.code = code;
    this.errorCode = code;
    const info = details && typeof details === 'object' ? { ...details } : {};
    this.details = Object.freeze(info);
    for (const key of FLATTENED_DETAIL_KEYS) {
      if (info[key] !== undefined) this[key] = info[key];
    }
    if (info.cause !== undefined) this.cause = info.cause;
  }
}

function adapterError(message, code, details = {}) {
  return new AnimKernelAdapterError(message, code, details);
}

export function isAnimKernelAdapterError(error) {
  return error instanceof AnimKernelAdapterError
    && typeof error.code === 'string'
    && error.name === 'AnimKernelAdapterError';
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const OWN = Object.prototype.hasOwnProperty;
const MAX_U32 = 0xffffffff;
const MAX_I32 = 0x7fffffff;
const MIN_I32 = -0x80000000;

const F32_SCRATCH = new Float32Array(1);
const U32_SCRATCH = new Uint32Array(F32_SCRATCH.buffer);

function f32Bits(value) {
  F32_SCRATCH[0] = value;
  return U32_SCRATCH[0] >>> 0;
}

function f32Value(bits) {
  U32_SCRATCH[0] = bits >>> 0;
  return F32_SCRATCH[0];
}

const HOST_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

const F64_SCRATCH = new Float64Array(1);
const F64_WORDS = new Uint32Array(F64_SCRATCH.buffer);

function pushF64Words(out, index, value) {
  F64_SCRATCH[0] = value;
  if (HOST_LITTLE_ENDIAN) {
    out[index] = F64_WORDS[0] >>> 0;
    out[index + 1] = F64_WORDS[1] >>> 0;
  } else {
    out[index] = F64_WORDS[1] >>> 0;
    out[index + 1] = F64_WORDS[0] >>> 0;
  }
}

function f64FromWords(words, index) {
  if (HOST_LITTLE_ENDIAN) {
    F64_WORDS[0] = words[index] >>> 0;
    F64_WORDS[1] = words[index + 1] >>> 0;
  } else {
    F64_WORDS[0] = words[index + 1] >>> 0;
    F64_WORDS[1] = words[index] >>> 0;
  }
  return F64_SCRATCH[0];
}

function cleanZero(value) {
  return value === 0 ? 0 : value;
}

function clamp01(value) {
  if (!Number.isFinite(value) || value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function finiteOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function isArrayBufferLike(value) {
  if (!value || typeof value !== 'object') return false;
  try {
    if (value instanceof ArrayBuffer) return true;
    if (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer) return true;
    const tag = Object.prototype.toString.call(value);
    return tag === '[object ArrayBuffer]' || tag === '[object SharedArrayBuffer]';
  } catch {
    return false;
  }
}

function readProp(target, key) {
  try {
    return { ok: true, value: target[key] };
  } catch (error) {
    return { ok: false, error };
  }
}

// Allocation-free equivalent of `readPropValue(target, key)`: returns the
// property value, or `undefined` when the read throws (matching the `.value`
// of the `{ ok: false, error }` record).
function readPropValue(target, key) {
  try {
    return target[key];
  } catch {
    return undefined;
  }
}

function errorText(error) {
  try {
    return error && error.message ? error.message : String(error);
  } catch {
    return 'unprintable error';
  }
}

function describeValue(value) {
  if (value === null) return 'null';
  if (typeof value === 'number') return `number ${String(value)}`;
  if (typeof value === 'bigint') return `bigint ${String(value)}`;
  try {
    if (Array.isArray(value)) return 'array';
  } catch {
    return 'unprintable value';
  }
  return typeof value;
}

function invalidSourceError(message, details = {}) {
  return adapterError(
    `anim-kernel: ${message}`,
    ANIM_KERNEL_ERROR.INVALID_SOURCE,
    { namespace: ANIM_KERNEL_NAMESPACE, ...details },
  );
}

function invalidInputError(message, details = {}) {
  return adapterError(
    `anim-kernel: ${message}`,
    ANIM_KERNEL_ERROR.INVALID_INPUT,
    { namespace: ANIM_KERNEL_NAMESPACE, ...details },
  );
}

function invalidContextError(message, details = {}) {
  return adapterError(
    `anim-kernel: invalid anim-v2 context: ${message}`,
    ANIM_KERNEL_ERROR.INVALID_CONTEXT,
    { namespace: ANIM_KERNEL_NAMESPACE, ...details },
  );
}

function metadataFail(message, details = {}) {
  return adapterError(
    `anim-kernel: malformed ANM1 metadata: ${message}`,
    ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
    { namespace: ANIM_KERNEL_NAMESPACE, ...details },
  );
}

function statusError(operation, status, details = {}) {
  const statusName = STATUS_ERROR_CODES[status] || 'UNKNOWN';
  const code = ANIM_KERNEL_ERROR[statusName] || ANIM_KERNEL_ERROR.INTERNAL_ERROR;
  return adapterError(
    `anim-kernel: ${operation} failed with status ${status} (${statusName})`,
    code,
    { namespace: ANIM_KERNEL_NAMESPACE, operation, status, statusName, ...details },
  );
}

function validateMemoryObject(memory, label) {
  if (!isObjectLike(memory) || Array.isArray(memory)) {
    throw adapterError(
      `anim-kernel: ${label} must be a memory-like object exposing .buffer, got ${describeValue(memory)}`,
      ANIM_KERNEL_ERROR.MEMORY_INVALID,
      { namespace: ANIM_KERNEL_NAMESPACE, label, reason: 'not-object' },
    );
  }
  const bufferRes = readProp(memory, 'buffer');
  if (!bufferRes.ok) {
    throw adapterError(
      `anim-kernel: ${label}.buffer threw: ${errorText(bufferRes.error)}`,
      ANIM_KERNEL_ERROR.MEMORY_INVALID,
      { namespace: ANIM_KERNEL_NAMESPACE, label, cause: bufferRes.error },
    );
  }
  if (!isArrayBufferLike(bufferRes.value)) {
    throw adapterError(
      `anim-kernel: ${label}.buffer must be an ArrayBuffer, got ${describeValue(bufferRes.value)}`,
      ANIM_KERNEL_ERROR.MEMORY_INVALID,
      { namespace: ANIM_KERNEL_NAMESPACE, label, reason: 'invalid-buffer' },
    );
  }
  const lenRes = readProp(bufferRes.value, 'byteLength');
  if (!lenRes.ok || typeof lenRes.value !== 'number' || !Number.isFinite(lenRes.value) || lenRes.value <= 0) {
    throw adapterError(
      `anim-kernel: ${label}.buffer.byteLength must be a positive finite number`,
      ANIM_KERNEL_ERROR.MEMORY_INVALID,
      { namespace: ANIM_KERNEL_NAMESPACE, label, reason: 'invalid-buffer-length' },
    );
  }
  return memory;
}

function callExportFn(fn, exportsObj, args, exportName, operation) {
  let value;
  try {
    value = Reflect.apply(fn, exportsObj, args);
  } catch (error) {
    throw adapterError(
      `anim-kernel: ${operation} ${exportName}() threw: ${errorText(error)}`,
      ANIM_KERNEL_ERROR.EXPORT_CALL_FAILED,
      { namespace: ANIM_KERNEL_NAMESPACE, exportName, operation, cause: error },
    );
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_U32) {
    throw adapterError(
      `anim-kernel: ${operation} ${exportName}() must return a u32 integer, got ${describeValue(value)}`,
      ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
      { namespace: ANIM_KERNEL_NAMESPACE, exportName, operation, actual: value },
    );
  }
  return value >>> 0;
}

function bytesToWordsLittleEndian(bytes, label) {
  let view;
  try {
    if (bytes instanceof ArrayBuffer) view = new Uint8Array(bytes);
    else if (ArrayBuffer.isView(bytes)) view = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    else throw invalidInputError(`${label} must be a byte source`);
  } catch (error) {
    if (error instanceof AnimKernelAdapterError) throw error;
    throw invalidInputError(`${label} must be a byte source`);
  }
  if (view.byteLength % 4 !== 0) {
    throw invalidInputError(`${label} byte length ${view.byteLength} must be 4-byte aligned`);
  }
  const count = view.byteLength / 4;
  if (HOST_LITTLE_ENDIAN && (view.byteOffset & 3) === 0) {
    return new Uint32Array(view.buffer, view.byteOffset, count).slice();
  }
  const data = new DataView(view.buffer, view.byteOffset, view.byteLength);
  const out = new Uint32Array(count);
  for (let i = 0; i < count; i += 1) out[i] = data.getUint32(i * 4, true);
  return out;
}

function wordsToBytes(words) {
  const bytes = new Uint8Array(words.length * 4);
  if (HOST_LITTLE_ENDIAN) {
    new Uint32Array(bytes.buffer).set(words);
    return bytes;
  }
  const data = new DataView(bytes.buffer);
  for (let i = 0; i < words.length; i += 1) data.setUint32(i * 4, words[i] >>> 0, true);
  return bytes;
}

function wordsEqual(a, b) {
  if (a === null || b === null || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Core validation
// ---------------------------------------------------------------------------

function readValidatedCapabilities(raw, source, abiVersion) {
  // S5-7b (M484): only the ABI 5 profile is accepted (known mask 0x7ffffffe);
  // the router's validateCapabilities enforces the same fail-closed rules (u32,
  // reserved bit 0 clear, no unknown bits).
  if (abiVersion !== ANIM_KERNEL_CORE_ABI_VERSION_V5) {
    throw adapterError(
      `anim-kernel: invalid capabilities from ${source}: unsupported core ABI version ${String(abiVersion)} (expected 5)`,
      ANIM_KERNEL_ERROR.CORE_ABI_VERSION_MISMATCH,
      { namespace: ANIM_KERNEL_NAMESPACE, source, abiVersion },
    );
  }
  try {
    return validateCapabilities(raw, { abi: abiVersion });
  } catch (error) {
    if (error instanceof CapabilityRouterError) {
      throw adapterError(
        `anim-kernel: invalid capabilities from ${source}: ${error.message}`,
        ANIM_KERNEL_ERROR.CAPABILITIES_INVALID,
        {
          namespace: ANIM_KERNEL_NAMESPACE,
          source,
          capabilities: raw,
          cause: error,
          reason: error.code,
        },
      );
    }
    throw adapterError(
      `anim-kernel: invalid capabilities from ${source}: ${errorText(error)}`,
      ANIM_KERNEL_ERROR.CAPABILITIES_INVALID,
      { namespace: ANIM_KERNEL_NAMESPACE, source, capabilities: raw, cause: error },
    );
  }
}

/**
 * Validate a unified-core handle against the `air_anim_*` namespace contract.
 * Returns a frozen `{ exports, memory, capabilities, coreAbiVersion,
 * namespaceAbiVersion, fns }` binding or throws `AnimKernelAdapterError`.
 */
export function validateAnimKernelCore(core) {
  if (core === null || typeof core !== 'object' || Array.isArray(core)) {
    throw invalidSourceError(
      `unified core binding must be an object { exports, memory, capabilities }, got ${describeValue(core)}`,
    );
  }
  const exportsRes = readProp(core, 'exports');
  if (!exportsRes.ok) {
    throw invalidSourceError(`reading core.exports threw: ${errorText(exportsRes.error)}`, { cause: exportsRes.error });
  }
  const exportsObj = exportsRes.value;
  if (!isObjectLike(exportsObj) || Array.isArray(exportsObj)) {
    throw adapterError(
      `anim-kernel: core.exports must be a wasm exports object, got ${describeValue(exportsObj)}`,
      ANIM_KERNEL_ERROR.INVALID_EXPORTS,
      { namespace: ANIM_KERNEL_NAMESPACE },
    );
  }
  const memoryRes = readProp(core, 'memory');
  if (!memoryRes.ok) {
    throw invalidSourceError(`reading core.memory threw: ${errorText(memoryRes.error)}`, { cause: memoryRes.error });
  }
  const memory = validateMemoryObject(memoryRes.value, 'core.memory');
  const exportsMemoryRes = readProp(exportsObj, CORE_MEMORY_EXPORT);
  if (!exportsMemoryRes.ok) {
    throw adapterError(
      `anim-kernel: reading exports.${CORE_MEMORY_EXPORT} threw: ${errorText(exportsMemoryRes.error)}`,
      ANIM_KERNEL_ERROR.INVALID_EXPORTS,
      { namespace: ANIM_KERNEL_NAMESPACE, exportName: CORE_MEMORY_EXPORT, cause: exportsMemoryRes.error },
    );
  }
  if (exportsMemoryRes.value !== undefined && exportsMemoryRes.value !== null
    && exportsMemoryRes.value !== memory) {
    throw adapterError(
      'anim-kernel: core.memory and core.exports.memory are different objects',
      ANIM_KERNEL_ERROR.MEMORY_MISMATCH,
      { namespace: ANIM_KERNEL_NAMESPACE, reason: 'exports-vs-core' },
    );
  }

  // Unified-core probes: ABI version 5 + capabilities carrying CAP_ANIM
  // (0x400) under the dist known mask.
  const abiProbeRes = readProp(exportsObj, 'air_core_abi_version');
  const capsProbeRes = readProp(exportsObj, 'air_core_capabilities');
  if (!abiProbeRes.ok || !capsProbeRes.ok) {
    throw adapterError(
      'anim-kernel: reading air_core_* probes threw',
      ANIM_KERNEL_ERROR.EXPORT_CALL_FAILED,
      {
        namespace: ANIM_KERNEL_NAMESPACE,
        cause: !abiProbeRes.ok ? abiProbeRes.error : capsProbeRes.error,
      },
    );
  }
  if (typeof abiProbeRes.value !== 'function' || typeof capsProbeRes.value !== 'function') {
    throw adapterError(
      'anim-kernel: unified core probes air_core_abi_version / air_core_capabilities are missing (standalone artifacts are not accepted)',
      ANIM_KERNEL_ERROR.CORE_PROBES_MISSING,
      {
        namespace: ANIM_KERNEL_NAMESPACE,
        missing: [
          ...(typeof abiProbeRes.value === 'function' ? [] : ['air_core_abi_version']),
          ...(typeof capsProbeRes.value === 'function' ? [] : ['air_core_capabilities']),
        ],
      },
    );
  }
  const coreAbi = callExportFn(abiProbeRes.value, exportsObj, [], 'air_core_abi_version', 'validate core');
  if (ANIM_KERNEL_SUPPORTED_CORE_ABI_VERSIONS.indexOf(coreAbi) === -1) {
    throw adapterError(
      `anim-kernel: unsupported unified core ABI version ${coreAbi} (expected ${ANIM_KERNEL_SUPPORTED_CORE_ABI_VERSIONS.join(' or ')})`,
      ANIM_KERNEL_ERROR.CORE_ABI_VERSION_MISMATCH,
      {
        namespace: ANIM_KERNEL_NAMESPACE,
        exportName: 'air_core_abi_version',
        expected: ANIM_KERNEL_CORE_ABI_VERSION,
        supported: ANIM_KERNEL_SUPPORTED_CORE_ABI_VERSIONS,
        actual: coreAbi,
      },
    );
  }
  const rawCaps = callExportFn(capsProbeRes.value, exportsObj, [], 'air_core_capabilities', 'validate core');
  const probeMask = readValidatedCapabilities(rawCaps, 'air_core_capabilities', coreAbi);
  const wrapperCapsRes = readProp(core, 'capabilities');
  if (!wrapperCapsRes.ok) {
    throw invalidSourceError(`reading core.capabilities threw: ${errorText(wrapperCapsRes.error)}`, { cause: wrapperCapsRes.error });
  }
  let mask = probeMask;
  if (wrapperCapsRes.value !== undefined && wrapperCapsRes.value !== null) {
    const wrapperMask = readValidatedCapabilities(wrapperCapsRes.value, 'core.capabilities', coreAbi);
    if (wrapperMask !== probeMask) {
      throw adapterError(
        `anim-kernel: core.capabilities mask ${wrapperMask} disagrees with air_core_capabilities() mask ${probeMask}`,
        ANIM_KERNEL_ERROR.CAPABILITIES_MISMATCH,
        {
          namespace: ANIM_KERNEL_NAMESPACE,
          capabilities: wrapperMask,
          actual: probeMask,
        },
      );
    }
    mask = wrapperMask;
  }
  let animAllowed = false;
  try {
    animAllowed = canUseCore(mask, ANIM_KERNEL_NAMESPACE, { abi: coreAbi });
  } catch (error) {
    throw adapterError(
      `anim-kernel: capability routing failed: ${errorText(error)}`,
      ANIM_KERNEL_ERROR.CAPABILITIES_INVALID,
      { namespace: ANIM_KERNEL_NAMESPACE, capabilities: mask, cause: error },
    );
  }
  if (!animAllowed) {
    throw adapterError(
      `anim-kernel: unified core capabilities mask 0x${mask.toString(16)} lacks CAP_ANIM (bit 0x400); refusing to bind`,
      ANIM_KERNEL_ERROR.CAPABILITY_MISSING,
      {
        namespace: ANIM_KERNEL_NAMESPACE,
        capabilities: mask,
        capabilityBit: ANIM_KERNEL_CAPABILITY,
        requiredBit: ANIM_KERNEL_CAPABILITY,
      },
    );
  }

  const fns = {};
  const missing = [];
  for (const name of ANIM_KERNEL_REQUIRED_EXPORTS) {
    const res = readProp(exportsObj, name);
    if (!res.ok) {
      throw adapterError(
        `anim-kernel: reading export ${name} threw: ${errorText(res.error)}`,
        ANIM_KERNEL_ERROR.INVALID_EXPORTS,
        { namespace: ANIM_KERNEL_NAMESPACE, exportName: name, cause: res.error },
      );
    }
    if (typeof res.value !== 'function') missing.push(name);
    else fns[name] = res.value;
  }
  if (missing.length > 0) {
    throw adapterError(
      `anim-kernel: core is missing ${missing.length} required air_anim_* export(s): ${missing.join(', ')}`,
      ANIM_KERNEL_ERROR.MISSING_EXPORTS,
      { namespace: ANIM_KERNEL_NAMESPACE, missing },
    );
  }
  const abiVersion = callExportFn(fns.air_anim_abi_version, exportsObj, [], 'air_anim_abi_version', 'validate namespace');
  if (abiVersion !== ANIM_KERNEL_ABI_VERSION) {
    throw adapterError(
      `anim-kernel: unsupported air_anim_* namespace ABI version ${abiVersion} (expected ${ANIM_KERNEL_ABI_VERSION})`,
      ANIM_KERNEL_ERROR.ABI_VERSION_MISMATCH,
      {
        namespace: ANIM_KERNEL_NAMESPACE,
        exportName: 'air_anim_abi_version',
        expected: ANIM_KERNEL_ABI_VERSION,
        actual: abiVersion,
      },
    );
  }
  return Object.freeze({
    namespace: ANIM_KERNEL_NAMESPACE,
    exports: exportsObj,
    memory,
    capabilities: mask,
    coreAbiVersion: coreAbi,
    namespaceAbiVersion: abiVersion,
    fns: Object.freeze({
      sessionNew: fns.air_anim_session_new,
      sessionFree: fns.air_anim_session_free,
      inputEnsure: fns.air_anim_input_ensure,
      setSideTables: fns.air_anim_set_side_tables,
      setKeyframes: fns.air_anim_set_keyframes,
      sample: fns.air_anim_sample,
      stylesPtr: fns.air_anim_styles_ptr,
      stylesCount: fns.air_anim_styles_count,
      sideTablesPtr: fns.air_anim_side_tables_ptr,
      sideTablesWordCount: fns.air_anim_side_tables_word_count,
      lastStatus: fns.air_anim_last_status,
    }),
  });
}

// ---------------------------------------------------------------------------
// Source resolution
// ---------------------------------------------------------------------------

function isBootstrapResult(value) {
  if (!isObjectLike(value) || !isObjectLike(value.bindings)) return false;
  return OWN.call(value.bindings, 'anim') || OWN.call(value, 'namespaces');
}

function extractCoreFromValue(value, label) {
  if (!isObjectLike(value) || Array.isArray(value)) {
    throw invalidSourceError(`${label} must be a core binding, bootstrap result, exports table, or wasm bytes`, { source: label });
  }
  if (isBootstrapResult(value)) {
    const bindings = value.bindings;
    const binding = readProp(bindings, 'anim');
    if (!binding.ok || binding.value === null || binding.value === undefined) {
      throw adapterError(
        'anim-kernel: bootstrap result does not advertise the anim namespace (CAP_ANIM missing)',
        ANIM_KERNEL_ERROR.CAPABILITY_MISSING,
        { namespace: ANIM_KERNEL_NAMESPACE, capabilityBit: ANIM_KERNEL_CAPABILITY },
      );
    }
    return extractCoreFromValue(binding.value, `${label}.bindings.anim`);
  }
  const exportsRes = readProp(value, 'exports');
  if (exportsRes.ok && exportsRes.value !== undefined && exportsRes.value !== null) {
    const memoryRes = readProp(value, 'memory');
    const capsRes = readProp(value, 'capabilities');
    return {
      exports: exportsRes.value,
      memory: memoryRes.ok ? memoryRes.value : undefined,
      capabilities: capsRes.ok ? capsRes.value : undefined,
    };
  }
  throw invalidSourceError(`${label} does not expose a core exports table`, { source: label });
}

function loadAnimCoreWasm(loaderOptions, sourceKey, messagePrefix) {
  // S5-7b (M484): only the ABI v5 profile is accepted (dist); older core
  // artifacts fail closed. ValidateAnimKernelCore re-validates the handle.
  try {
    return loadCoreWasm({ ...loaderOptions, abi: ANIM_KERNEL_CORE_ABI_VERSION_V5 });
  } catch (error) {
    throw invalidSourceError(`${messagePrefix}: ${errorText(error)}`, { source: sourceKey, cause: error });
  }
}

function extractCore(options) {
  if (options instanceof Uint8Array || options instanceof ArrayBuffer || ArrayBuffer.isView(options)) {
    return loadAnimCoreWasm({ wasmBytes: options }, 'wasmBytes', 'wasm bytes rejected by core loader');
  }
  if (!isObjectLike(options) || Array.isArray(options)) {
    throw invalidSourceError(`core source must be an object, got ${describeValue(options)}`);
  }
  if (OWN.call(options, 'adapter')) {
    const adapterVal = readPropValue(options, 'adapter');
    if (adapterVal !== undefined && adapterVal !== null) {
      if (isAnimKernelAdapter(adapterVal)) return adapterVal;
      const nested = extractCore(adapterVal);
      if (nested !== null) return nested;
    }
  }
  if (OWN.call(options, 'bootstrap') && options.bootstrap !== undefined && options.bootstrap !== null) {
    return extractCoreFromValue(options.bootstrap, 'options.bootstrap');
  }
  for (const key of ['core', 'unifiedCore', 'animCore', 'animKernel', 'animKernelAdapter', 'binding']) {
    if (!OWN.call(options, key)) continue;
    const value = readPropValue(options, key);
    if (value === undefined || value === null) continue;
    if (isAnimKernelAdapter(value)) return value;
    if (isObjectLike(value) && (OWN.call(value, 'bootstrap') || OWN.call(value, 'core') || OWN.call(value, 'unifiedCore'))) {
      const nested = extractCore(value);
      if (nested !== null) return nested;
    }
    return extractCoreFromValue(value, `options.${key}`);
  }
  for (const key of ['exports', 'wasmExports', 'coreExports']) {
    if (!OWN.call(options, key)) continue;
    const value = readPropValue(options, key);
    if (value === undefined || value === null) continue;
    const memory = OWN.call(options, 'memory') ? readPropValue(options, 'memory') : undefined;
    const capabilities = OWN.call(options, 'capabilities') ? readPropValue(options, 'capabilities') : undefined;
    return { exports: value, memory, capabilities };
  }
  for (const key of ['wasmBytes', 'coreWasmBytes', 'wasmModule']) {
    if (!OWN.call(options, key)) continue;
    const value = readPropValue(options, key);
    if (value === undefined || value === null) continue;
    const loaderOptions = {};
    loaderOptions[key === 'coreWasmBytes' ? 'wasmBytes' : key] = value;
    return loadAnimCoreWasm(loaderOptions, key, 'wasm source rejected by core loader');
  }
  return null;
}

// ---------------------------------------------------------------------------
// KEY1 keyframes packing
// ---------------------------------------------------------------------------

function utf8Bytes(text, label) {
  const out = [];
  for (let i = 0; i < text.length; i += 1) {
    let cp = text.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff) {
      if (i + 1 >= text.length) {
        throw adapterError(`anim-kernel: ${label} contains a lone UTF-16 surrogate`, ANIM_KERNEL_ERROR.INVALID_KEYFRAMES, { label });
      }
      const next = text.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) {
        throw adapterError(`anim-kernel: ${label} contains a lone UTF-16 surrogate`, ANIM_KERNEL_ERROR.INVALID_KEYFRAMES, { label });
      }
      cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
      i += 1;
    } else if (cp >= 0xdc00 && cp <= 0xdfff) {
      throw adapterError(`anim-kernel: ${label} contains a lone UTF-16 surrogate`, ANIM_KERNEL_ERROR.INVALID_KEYFRAMES, { label });
    }
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return out;
}

function declarationsText(declarations, label) {
  if (declarations === undefined || declarations === null) return '';
  if (typeof declarations === 'string') return declarations;
  if (typeof declarations !== 'object' || Array.isArray(declarations)) {
    throw adapterError(
      `anim-kernel: ${label} declarations must be an object or a CSS declaration string`,
      ANIM_KERNEL_ERROR.INVALID_KEYFRAMES,
      { label },
    );
  }
  const parts = [];
  for (const key of Object.keys(declarations)) {
    const value = declarations[key];
    if (value === undefined || value === null) continue;
    const prop = String(key).trim();
    if (prop === '') {
      throw adapterError(`anim-kernel: ${label} has an empty declaration property`, ANIM_KERNEL_ERROR.INVALID_KEYFRAMES, { label });
    }
    parts.push(`${prop}: ${String(value)}`);
  }
  return parts.join('; ');
}

function normalizeKeyframeBlocks(input) {
  let rawList = null;
  if (input instanceof Map) {
    rawList = [];
    for (const [name, frames] of input) rawList.push({ name, frames });
  } else if (Array.isArray(input)) {
    rawList = input;
  } else if (isObjectLike(input)) {
    if (Array.isArray(input.keyframes)) rawList = input.keyframes;
    else {
      rawList = [];
      for (const key of Object.keys(input)) rawList.push({ name: key, frames: input[key] });
    }
  }
  if (rawList === null) {
    throw adapterError(
      `anim-kernel: keyframes must be a spec { keyframes: [...] }, an array of blocks, a Map, or a name lookup, got ${describeValue(input)}`,
      ANIM_KERNEL_ERROR.INVALID_KEYFRAMES,
    );
  }
  const blocks = [];
  const seen = new Set();
  for (let i = 0; i < rawList.length; i += 1) {
    const block = rawList[i];
    if (!isObjectLike(block) || Array.isArray(block)) {
      throw adapterError(`anim-kernel: keyframe block ${i} must be an object`, ANIM_KERNEL_ERROR.INVALID_KEYFRAMES, { index: i });
    }
    const nameRaw = readPropValue(block, 'name');
    if (typeof nameRaw !== 'string') {
      throw adapterError(`anim-kernel: keyframe block ${i} name must be a string`, ANIM_KERNEL_ERROR.INVALID_KEYFRAMES, { index: i });
    }
    const name = nameRaw.trim();
    if (name === '') {
      throw adapterError(`anim-kernel: keyframe block ${i} name must be non-empty`, ANIM_KERNEL_ERROR.INVALID_KEYFRAMES, { index: i });
    }
    const key = name.toLowerCase();
    if (seen.has(key)) {
      throw adapterError(
        `anim-kernel: duplicate keyframe name ${JSON.stringify(name)}`,
        ANIM_KERNEL_ERROR.INVALID_KEYFRAMES,
        { index: i, label: name },
      );
    }
    seen.add(key);
    const framesRaw = readPropValue(block, 'frames');
    if (!Array.isArray(framesRaw) || framesRaw.length === 0) {
      throw adapterError(
        `anim-kernel: keyframe ${JSON.stringify(name)} must carry at least one frame`,
        ANIM_KERNEL_ERROR.INVALID_KEYFRAMES,
        { index: i, label: name },
      );
    }
    const frames = [];
    for (let j = 0; j < framesRaw.length; j += 1) {
      const frame = framesRaw[j];
      if (!isObjectLike(frame) || Array.isArray(frame)) {
        throw adapterError(
          `anim-kernel: keyframe ${JSON.stringify(name)} frame ${j} must be an object`,
          ANIM_KERNEL_ERROR.INVALID_KEYFRAMES,
          { index: i, label: name },
        );
      }
      const offset = Number(readPropValue(frame, 'offset'));
      if (!Number.isFinite(offset) || offset < 0 || offset > 1) {
        throw adapterError(
          `anim-kernel: keyframe ${JSON.stringify(name)} frame ${j} offset must be finite in [0, 1]`,
          ANIM_KERNEL_ERROR.INVALID_KEYFRAMES,
          { index: i, label: name },
        );
      }
      const declarations = declarationsText(readPropValue(frame, 'declarations'), `keyframe ${name} frame ${j}`);
      const timingRaw = readPropValue(frame, 'timingFunction');
      let timingFunction = null;
      if (timingRaw !== undefined && timingRaw !== null) {
        if (typeof timingRaw !== 'string') {
          throw adapterError(
            `anim-kernel: keyframe ${JSON.stringify(name)} frame ${j} timingFunction must be a string`,
            ANIM_KERNEL_ERROR.INVALID_KEYFRAMES,
            { index: i, label: name },
          );
        }
        if (timingRaw.trim() !== '') timingFunction = timingRaw;
      }
      frames.push({ offset, declarations, timingFunction });
    }
    blocks.push({ name, frames });
  }
  return blocks;
}

/**
 * Encode a KEY1 keyframes blob (u32 words, little-endian) from a keyframe
 * spec, an array of `{ name, frames }` blocks, a Map keyed by name, or a
 * name -> frames lookup object. Prebuilt u32 words / 4-aligned bytes pass
 * through as a copy.
 */
export function encodeKey1Keyframes(input) {
  return encodeKey1WordsMemoized(input).slice();
}

const KEY1_MEMO_LIMIT = 128;
const key1FrozenMemo = new WeakMap();
// Mutable-keyframe memo entries store the exact token list (never joined into a
// string) so NUL-containing keys/values can never collide with each other.
const key1TokenEntries = [];
const KEY1_TOKEN_SCRATCH = [];

function isPlainObjectOrArray(value) {
  if (Array.isArray(value)) return true;
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Returns true only when `value` and every reachable plain object/array
// container are Object.freeze'd. Maps/Sets/typed arrays never count as deeply
// frozen because freezing a Map does not freeze its entries.
// Once an object graph passes this check it is permanently immutable (frozen
// objects cannot be unfrozen and their properties cannot be reassigned), so
// verified roots are memoized in `DEEP_FROZEN_VERIFIED` for O(1) repeat checks.
const DEEP_FROZEN_VERIFIED = new WeakSet();

function checkDeepFrozen(value, seen) {
  if (value === null || typeof value !== 'object') return true;
  if (DEEP_FROZEN_VERIFIED.has(value)) return true;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof Map || value instanceof Set) {
    return false;
  }
  if (seen.has(value)) return true;
  if (!Object.isFrozen(value)) return false;
  seen.add(value);
  try {
    for (const key of Object.keys(value)) {
      if (!checkDeepFrozen(value[key], seen)) return false;
    }
  } catch (_err) {
    return false;
  }
  DEEP_FROZEN_VERIFIED.add(value);
  return true;
}

function isDeeplyFrozenPureData(value) {
  if (value === null || typeof value !== 'object') return false;
  return checkDeepFrozen(value, new Set());
}

// Writes an exact token list into KEY1_TOKEN_SCRATCH and returns its length
// (every value slot is preceded by a distinct tag token so adjacent strings
// cannot blur into each other), or -1 on shapes outside the plain-data fast
// path so the uncached encoder produces the canonical validation error.
function writeKey1SpecTokens(input) {
  let rawList = null;
  if (input instanceof Map) {
    rawList = [];
    for (const [name, frames] of input) rawList.push({ name, frames });
  } else if (Array.isArray(input)) {
    rawList = input;
  } else if (isObjectLike(input)) {
    if (Array.isArray(input.keyframes)) rawList = input.keyframes;
    else {
      rawList = [];
      for (const key of Object.keys(input)) rawList.push({ name: key, frames: input[key] });
    }
  }
  if (rawList === null || rawList.length > 65536) return -1;
  KEY1_TOKEN_SCRATCH.length = 0;
  KEY1_TOKEN_SCRATCH.push('k', rawList.length);
  try {
    for (let i = 0; i < rawList.length; i += 1) {
      const block = rawList[i];
      if (!isObjectLike(block) || Array.isArray(block) || typeof block.name !== 'string') return -1;
      const framesRaw = block.frames;
      if (!Array.isArray(framesRaw) || framesRaw.length === 0) return -1;
      KEY1_TOKEN_SCRATCH.push('b', block.name, 'n', framesRaw.length);
      for (let j = 0; j < framesRaw.length; j += 1) {
        const frame = framesRaw[j];
        if (!isObjectLike(frame) || Array.isArray(frame)) return -1;
        const offset = Number(frame.offset);
        if (!Number.isFinite(offset)) return -1;
        KEY1_TOKEN_SCRATCH.push('o', offset);
        const decl = frame.declarations;
        if (decl === undefined || decl === null) {
          KEY1_TOKEN_SCRATCH.push('d0');
        } else if (typeof decl === 'string') {
          KEY1_TOKEN_SCRATCH.push('ds', decl);
        } else if (isPlainObjectOrArray(decl) && !Array.isArray(decl)) {
          const keys = Object.keys(decl);
          KEY1_TOKEN_SCRATCH.push('do', keys.length);
          for (let k = 0; k < keys.length; k += 1) {
            const key = keys[k];
            const v = decl[key];
            if (v === undefined || v === null) continue;
            KEY1_TOKEN_SCRATCH.push('k', key, 'v', String(v));
          }
          KEY1_TOKEN_SCRATCH.push('de');
        } else {
          return -1;
        }
        const timing = frame.timingFunction;
        if (timing !== undefined && timing !== null && typeof timing !== 'string') return -1;
        const tText = timing === undefined || timing === null || timing.trim() === '' ? null : timing;
        KEY1_TOKEN_SCRATCH.push(tText === null ? 't0' : 'ts', tText === null ? '' : tText);
      }
    }
  } catch (_err) {
    return -1;
  }
  return KEY1_TOKEN_SCRATCH.length;
}

function encodeKey1WordsUncached(input) {
  if (input instanceof Uint32Array) return input.slice();
  if (input instanceof Uint8Array || input instanceof ArrayBuffer || ArrayBuffer.isView(input)) {
    return bytesToWordsLittleEndian(input, 'keyframes');
  }
  const blocks = normalizeKeyframeBlocks(input);
  const strings = [];
  const ids = new Map();
  const keyframeRows = [];
  const stopRows = [];
  let totalStringBytes = 0;
  // Pool words are sized directly from the UTF-8 byte lengths: each entry is
  // a length word followed by little-endian 32-bit chunks of its bytes.
  let stringWordCount = 0;
  // Intern in deterministic first-use order: name, then per-frame declaration
  // and timing strings (matching the reference KEY1 test encoder).
  const poolEntries = [];
  const internWithPool = (text, label) => {
    if (ids.has(text)) return ids.get(text);
    const bytes = utf8Bytes(text, label);
    totalStringBytes += bytes.length;
    if (totalStringBytes > 64 * 1024 * 1024) {
      throw adapterError('anim-kernel: KEY1 string pool exceeds 64 MiB', ANIM_KERNEL_ERROR.INVALID_KEYFRAMES);
    }
    strings.push(text);
    ids.set(text, strings.length);
    poolEntries.push(bytes);
    stringWordCount += 1 + ((bytes.length + 3) >>> 2);
    return strings.length;
  };
  for (const block of blocks) {
    const nameId = internWithPool(block.name, `keyframe name ${block.name}`);
    const start = stopRows.length;
    for (const frame of block.frames) {
      const declId = internWithPool(frame.declarations, `keyframe ${block.name} declaration`);
      const timingId = frame.timingFunction === null
        ? 0
        : internWithPool(frame.timingFunction, `keyframe ${block.name} timing function`);
      const rounded = Math.fround(frame.offset);
      const offsetBits = rounded === 0 ? 0 : f32Bits(rounded);
      stopRows.push([offsetBits, declId, timingId, 0]);
    }
    keyframeRows.push([nameId, start, block.frames.length, 0]);
  }
  if (strings.length > 65536) {
    throw adapterError('anim-kernel: KEY1 string count exceeds 65536', ANIM_KERNEL_ERROR.INVALID_KEYFRAMES);
  }
  if (keyframeRows.length > 65536) {
    throw adapterError('anim-kernel: KEY1 keyframe count exceeds 65536', ANIM_KERNEL_ERROR.INVALID_KEYFRAMES);
  }
  if (stopRows.length > 1048576) {
    throw adapterError('anim-kernel: KEY1 stop count exceeds 1048576', ANIM_KERNEL_ERROR.INVALID_KEYFRAMES);
  }
  const stringWords = new Uint32Array(stringWordCount);
  let sw = 0;
  for (const bytes of poolEntries) {
    stringWords[sw] = bytes.length >>> 0;
    sw += 1;
    for (let i = 0; i < bytes.length; i += 4) {
      let word = 0;
      for (let j = 0; j < 4 && i + j < bytes.length; j += 1) word |= bytes[i + j] << (8 * j);
      stringWords[sw] = word >>> 0;
      sw += 1;
    }
  }
  const keyframeOffset = 12;
  const stopOffset = keyframeOffset + keyframeRows.length * 4;
  const poolOffset = stopOffset + stopRows.length * 4;
  const total = poolOffset + stringWords.length;
  if (total > 16 * 1024 * 1024) {
    throw adapterError('anim-kernel: KEY1 blob exceeds 16 Mi words', ANIM_KERNEL_ERROR.INVALID_KEYFRAMES);
  }
  const out = new Uint32Array(total);
  out[0] = 0x3159454b;
  out[1] = 1;
  out[2] = 0;
  out[3] = total;
  out[4] = strings.length;
  out[5] = strings.length > 0 ? poolOffset : 0;
  out[6] = keyframeRows.length;
  out[7] = keyframeRows.length > 0 ? keyframeOffset : 0;
  out[8] = stopRows.length;
  out[9] = stopRows.length > 0 ? stopOffset : 0;
  out[10] = 0;
  out[11] = 0;
  let pos = keyframeOffset;
  for (const row of keyframeRows) {
    out.set(row, pos);
    pos += 4;
  }
  pos = stopOffset;
  for (const row of stopRows) {
    out.set(row, pos);
    pos += 4;
  }
  if (stringWords.length > 0) out.set(stringWords, poolOffset);
  return out;
}

// Module-private canonical words cache. Returned arrays are owned by the memo
// and must never be mutated by callers; public encodeKey1Keyframes slices them
// and session.setKeyframes copies them into wasm input memory on every write.
function encodeKey1WordsMemoized(input) {
  if (input instanceof Uint32Array) return input.slice();
  if (input instanceof Uint8Array || input instanceof ArrayBuffer || ArrayBuffer.isView(input)) {
    return bytesToWordsLittleEndian(input, 'keyframes');
  }
  if (!isObjectLike(input)) return encodeKey1WordsUncached(input);
  if (isDeeplyFrozenPureData(input)) {
    const hit = key1FrozenMemo.get(input);
    if (hit !== undefined) return hit;
    const words = encodeKey1WordsUncached(input);
    key1FrozenMemo.set(input, words);
    return words;
  }
  const count = writeKey1SpecTokens(input);
  if (count >= 0) {
    for (let i = 0; i < key1TokenEntries.length; i += 1) {
      const stored = key1TokenEntries[i];
      if (stored.tokens.length !== count) continue;
      let eq = true;
      for (let j = 0; j < count; j += 1) {
        if (stored.tokens[j] !== KEY1_TOKEN_SCRATCH[j]) { eq = false; break; }
      }
      if (eq) {
        key1TokenEntries.splice(i, 1);
        key1TokenEntries.push(stored);
        return stored.words;
      }
    }
  }
  const words = encodeKey1WordsUncached(input);
  if (count >= 0) {
    if (key1TokenEntries.length >= KEY1_MEMO_LIMIT) key1TokenEntries.shift();
    key1TokenEntries.push({ tokens: KEY1_TOKEN_SCRATCH.slice(), words });
  }
  return words;
}

/**
 * Gather keyframe blocks for `names` from a production keyframes provider
 * (function/Map/array/object lookup). Missing or empty lookups are skipped
 * (the kernel then resolves no frames for that name, matching the JS
 * provider lookup).
 */
export function keyframesFromLookup(lookup, names) {
  const keyframes = [];
  if (typeof lookup !== 'function') return { keyframes };
  const seen = new Set();
  for (const rawName of names || []) {
    if (typeof rawName !== 'string') continue;
    const name = rawName.trim();
    if (name === '') continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    let frames = null;
    try {
      frames = lookup(rawName);
    } catch {
      frames = null;
    }
    if (Array.isArray(frames) && frames.length > 0) keyframes.push({ name, frames });
  }
  return { keyframes };
}

// ---------------------------------------------------------------------------
// UST1 side-table packing
// ---------------------------------------------------------------------------

function looksLikeAsv2Container(value) {
  if (!isObjectLike(value) || Array.isArray(value)) return false;
  for (const kind of SIDE_TABLE_KIND) {
    const res = readProp(value, kind);
    if (!res.ok || !Array.isArray(res.value)) return false;
  }
  return true;
}

function stringPoolsFromInterner(tables) {
  let interner;
  try {
    interner = getStyleRecordV2Interner(tables);
  } catch (error) {
    throw adapterError(
      `anim-kernel: cannot read side-table string interner: ${errorText(error)}`,
      ANIM_KERNEL_ERROR.INVALID_SIDE_TABLES,
      { namespace: ANIM_KERNEL_NAMESPACE, cause: error },
    );
  }
  const reverse = (map) => {
    const out = new Map();
    if (map instanceof Map) {
      for (const [text, id] of map) {
        if (typeof id === 'number' && Number.isInteger(id) && id > 0 && typeof text === 'string') out.set(id, text);
      }
    }
    return out;
  };
  return {
    resources: reverse(interner.resources),
    fontFamilies: reverse(interner.fontFamilies),
    keyframes: reverse(interner.keyframes),
    properties: reverse(interner.properties),
    gridLineNames: reverse(interner.gridLineNames),
  };
}

// ---------------------------------------------------------------------------
// UST1 pack memo (module-private canonical words + encoded bytes)
// ---------------------------------------------------------------------------
// Two cache layers keep unchanged side-table inputs off encodeUst1/asv2ToUst1
// and off decodeUst1FrozenShared / deepFreezeUst1:
//   - deep-frozen plain inputs (decoded UST1 docs from decodeUst1FrozenShared or
//     kernel-resolver freezeSideTablesDeep containers): WeakMap by identity,
//     after `sideTablesFrozenSafe` verifies no Map/Set/typed-array is reachable
//     (an unfrozen Map or interner attached to a frozen ASV2 container is
//     treated as mutable and takes the value-key path instead);
//   - mutable plain inputs: bounded LRU keyed by a lossless JSON value key over
//     every field encodeUst1 / asv2ToUst1 consumes (including string pools and
//     any live producer interner Maps).
// Cached words/bytes never leave module internals by reference: packUst1SideTables
// hands out `words.slice()` and session.setSideTables stages a copy into wasm
// memory (never holding a wasm memory view).

const UST1_PACK_MEMO_LIMIT = 64;
const ust1FrozenMemo = new WeakMap();
// Bounded array of { tokens, entry } compared element-by-element: cache hits
// allocate no strings at all and verify every token value (no hash collisions).
const ust1TokenEntries = [];
let emptyUst1Packed = null;



// Reusable scratch buffer + integer cursor so token verification allocates no
// arrays on the hot path. `SIDE_TOKEN_ANCESTORS` tracks only active ancestor
// object identities by depth (array index writes instead of Set add/delete).
const SIDE_TOKEN_SCRATCH = [];
const SIDE_TOKEN_ANCESTORS = [];
let sideTokenCursor = 0;

function pushSideTokens(value, depth) {
  if (value === undefined) {
    SIDE_TOKEN_SCRATCH[sideTokenCursor++] = 'u';
    return;
  }
  if (value === null) {
    SIDE_TOKEN_SCRATCH[sideTokenCursor++] = 'n';
    return;
  }
  const t = typeof value;
  if (t === 'number') {
    SIDE_TOKEN_SCRATCH[sideTokenCursor++] = 'd';
    SIDE_TOKEN_SCRATCH[sideTokenCursor++] = value;
    return;
  }
  if (t === 'string') {
    SIDE_TOKEN_SCRATCH[sideTokenCursor++] = 's';
    SIDE_TOKEN_SCRATCH[sideTokenCursor++] = value;
    return;
  }
  if (t === 'boolean') {
    SIDE_TOKEN_SCRATCH[sideTokenCursor++] = value ? 'b1' : 'b0';
    return;
  }
  if (t !== 'object' || depth > 20) throw new TypeError('non-plain side-table value');
  for (let a = 0; a < depth; a += 1) {
    if (SIDE_TOKEN_ANCESTORS[a] === value) throw new TypeError('cyclic side-table value');
  }
  SIDE_TOKEN_ANCESTORS[depth] = value;
  if (value instanceof Map) {
    SIDE_TOKEN_SCRATCH[sideTokenCursor++] = 'M';
    SIDE_TOKEN_SCRATCH[sideTokenCursor++] = value.size;
    for (const entry of value) {
      pushSideTokens(entry[0], depth + 1);
      pushSideTokens(entry[1], depth + 1);
    }
    SIDE_TOKEN_ANCESTORS[depth] = null;
    return;
  }
  if (!isPlainObjectOrArray(value)) throw new TypeError('non-plain side-table object');
  if (Array.isArray(value)) {
    SIDE_TOKEN_SCRATCH[sideTokenCursor++] = '[';
    SIDE_TOKEN_SCRATCH[sideTokenCursor++] = value.length;
    for (let i = 0; i < value.length; i += 1) pushSideTokens(value[i], depth + 1);
  } else {
    const keys = Object.keys(value);
    SIDE_TOKEN_SCRATCH[sideTokenCursor++] = '{';
    SIDE_TOKEN_SCRATCH[sideTokenCursor++] = keys.length;
    for (let i = 0; i < keys.length; i += 1) {
      SIDE_TOKEN_SCRATCH[sideTokenCursor++] = keys[i];
      pushSideTokens(value[keys[i]], depth + 1);
    }
  }
  SIDE_TOKEN_ANCESTORS[depth] = null;
}

function pushPoolTokens(pool) {
  if (pool === undefined || pool === null) {
    SIDE_TOKEN_SCRATCH[sideTokenCursor++] = 'p0';
    return;
  }
  pushSideTokens(pool, 0);
}

function pushInternerTokens(tables) {
  const interner = getStyleRecordV2Interner(tables);
  SIDE_TOKEN_SCRATCH[sideTokenCursor++] = 'I';
  for (const key of ['resources', 'fontFamilies', 'keyframes', 'properties', 'gridLineNames']) {
    const map = interner[key];
    pushSideTokens(map instanceof Map ? map : null, 0);
  }
}

function pushPoolObjectTokens(spRaw) {
  if (!isObjectLike(spRaw) || Array.isArray(spRaw)) {
    if (spRaw instanceof Map) {
      pushSideTokens(spRaw, 0);
      return;
    }
    throw new TypeError('non-plain stringPools');
  }
  SIDE_TOKEN_SCRATCH[sideTokenCursor++] = 'P';
  for (const key of ['resources', 'fontFamilies', 'keyframes', 'properties', 'gridLineNames']) {
    pushPoolTokens(spRaw[key]);
  }
}

// True when packUst1SideTables(input) never consults the mutable producer
// interner (decoded `{tables, strings}` docs, explicit `stringPools` wrappers,
// or pooled tables where pools come from the input itself).
function ust1InputUsesExplicitStrings(input) {
  if (!isObjectLike(input) || Array.isArray(input)) return false;
  const tablesVal = readPropValue(input, 'tables');
  if (tablesVal !== undefined && tablesVal !== null) {
    const stringsVal = readPropValue(input, 'strings');
    if (Array.isArray(stringsVal)) return true;
    const stringPoolsVal = readPropValue(input, 'stringPools');
    return stringPoolsVal !== undefined && stringPoolsVal !== null;
  }
  return false;
}

// Returns token count (writes into SIDE_TOKEN_SCRATCH[0..count-1]), or -1 when
// the value is not a plain-data UST1/ASV2 candidate (or serialization throws).
function writeUst1Tokens(input) {
  try {
    sideTokenCursor = 0;
    if (input === undefined || input === null) {
      SIDE_TOKEN_SCRATCH[sideTokenCursor++] = 'empty';
      return sideTokenCursor;
    }
    if (!isObjectLike(input) || Array.isArray(input)) return -1;
    const tablesVal = readPropValue(input, 'tables');
    if (tablesVal !== undefined && tablesVal !== null) {
      const stringsVal = readPropValue(input, 'strings');
      const styleCount = Math.max(0, Math.trunc(finiteOr(readPropValue(input, 'styleCount'), 0)));
      if (Array.isArray(stringsVal)) {
        SIDE_TOKEN_SCRATCH[sideTokenCursor++] = 'd';
        pushSideTokens(tablesVal, 0);
        pushSideTokens(stringsVal, 0);
        SIDE_TOKEN_SCRATCH[sideTokenCursor++] = 'c';
        SIDE_TOKEN_SCRATCH[sideTokenCursor++] = styleCount;
        return sideTokenCursor;
      }
      const spRaw = readPropValue(input, 'stringPools');
      SIDE_TOKEN_SCRATCH[sideTokenCursor++] = 'a';
      pushSideTokens(tablesVal, 0);
      if (spRaw === undefined || spRaw === null) {
        if (!looksLikeAsv2Container(tablesVal)) return -1;
        pushInternerTokens(tablesVal);
      } else {
        pushPoolObjectTokens(spRaw);
      }
      SIDE_TOKEN_SCRATCH[sideTokenCursor++] = 'c';
      SIDE_TOKEN_SCRATCH[sideTokenCursor++] = styleCount;
      return sideTokenCursor;
    }
    if (looksLikeAsv2Container(input)) {
      SIDE_TOKEN_SCRATCH[sideTokenCursor++] = 'c';
      pushSideTokens(input, 0);
      pushInternerTokens(input);
      return sideTokenCursor;
    }
  } catch (_err) {
    return -1;
  }
  return -1;
}

// UST1 words are immutable snapshots for downstream staging: setSideTables
// copies them into wasm input memory on every write. Exported packUst1SideTables
// returns a fresh slice so external mutation can never poison the memo.
function packUst1WordsMemoized(input) {
  if (input === undefined || input === null) {
    if (emptyUst1Packed === null) {
      const tables = createSideTables();
      const words = encodeUst1DecodedToWords({ tables, strings: [], styleCount: 0 }, 'empty side tables');
      emptyUst1Packed = { words, bytes: wordsToBytes(words) };
    }
    return emptyUst1Packed;
  }
  if (input instanceof Uint32Array || input instanceof Uint8Array || input instanceof ArrayBuffer || ArrayBuffer.isView(input)) {
    return null;
  }
  if (!isObjectLike(input) || Array.isArray(input)) return null;
  if (isDeeplyFrozenPureData(input) && ust1InputUsesExplicitStrings(input)) {
    const hit = ust1FrozenMemo.get(input);
    if (hit !== undefined) return hit;
    const words = packUst1SideTablesUncached(input);
    const entry = { words, bytes: wordsToBytes(words) };
    ust1FrozenMemo.set(input, entry);
    return entry;
  }
  const count = writeUst1Tokens(input);
  if (count >= 0) {
    for (let i = 0; i < ust1TokenEntries.length; i += 1) {
      const stored = ust1TokenEntries[i];
      if (stored.tokens.length !== count) continue;
      let eq = true;
      for (let j = 0; j < count; j += 1) {
        if (stored.tokens[j] !== SIDE_TOKEN_SCRATCH[j]) { eq = false; break; }
      }
      if (eq) return stored.entry;
    }
  }
  const words = packUst1SideTablesUncached(input);
  const entry = { words, bytes: wordsToBytes(words) };
  if (count >= 0) {
    if (ust1TokenEntries.length >= UST1_PACK_MEMO_LIMIT) ust1TokenEntries.shift();
    ust1TokenEntries.push({ tokens: SIDE_TOKEN_SCRATCH.slice(0, count), entry });
  }
  return entry;
}

export function packUst1SideTables(input) {
  if (input === undefined || input === null) return packUst1WordsMemoized(null).words.slice();
  if (input instanceof Uint32Array) return input.slice();
  if (input instanceof Uint8Array || input instanceof ArrayBuffer || ArrayBuffer.isView(input)) {
    return bytesToWordsLittleEndian(input, 'side tables');
  }
  const memo = packUst1WordsMemoized(input);
  if (memo !== null) return memo.words.slice();
  return packUst1SideTablesUncached(input);
}

function packUst1SideTablesUncached(input) {
  if (!isObjectLike(input) || Array.isArray(input)) {
    throw invalidInputError(`side tables input must be a UST1 doc, ASV2 container, bytes, or u32 words, got ${describeValue(input)}`);
  }
  const tablesRes = readProp(input, 'tables');
  if (tablesRes.ok && tablesRes.value !== undefined && tablesRes.value !== null) {
    const stringsRes = readProp(input, 'strings');
    if (stringsRes.ok && Array.isArray(stringsRes.value)) {
      const styleCount = finiteOr(readPropValue(input, 'styleCount'), 0);
      return encodeUst1DecodedToWords(
        { tables: tablesRes.value, strings: stringsRes.value, styleCount: Math.max(0, Math.trunc(styleCount)) },
        'decoded side tables',
      );
    }
    const stringPoolsRes = readProp(input, 'stringPools');
    const styleCount = finiteOr(readPropValue(input, 'styleCount'), 0);
    return encodeAsv2ContainerToWords(
      tablesRes.value,
      stringPoolsRes.ok ? stringPoolsRes.value : undefined,
      Math.max(0, Math.trunc(styleCount)),
    );
  }
  if (looksLikeAsv2Container(input)) {
    return encodeAsv2ContainerToWords(input, undefined, 0);
  }
  throw invalidInputError('side tables input does not carry a `tables` stream or ASV2 table arrays');
}

function encodeUst1DecodedToWords(doc, label) {
  let bytes;
  try {
    bytes = encodeUst1({ tables: doc.tables, strings: doc.strings, styleCount: doc.styleCount }, { canonical: false });
  } catch (error) {
    throw adapterError(
      `anim-kernel: encoding ${label} as UST1 failed: ${errorText(error)}`,
      ANIM_KERNEL_ERROR.INVALID_SIDE_TABLES,
      { namespace: ANIM_KERNEL_NAMESPACE, cause: error },
    );
  }
  return bytesToWordsLittleEndian(bytes, label);
}

function encodeAsv2ContainerToWords(tables, stringPoolsInput, styleCount) {
  let stringPools = stringPoolsInput;
  if (stringPools === undefined || stringPools === null) {
    if (!looksLikeAsv2Container(tables)) {
      throw invalidInputError('side tables `tables` must be an ASV2 container with the 12 typed table arrays');
    }
    stringPools = stringPoolsFromInterner(tables);
  }
  let bytes;
  try {
    bytes = asv2ToUst1(tables, { stringPools, styleCount, canonical: false });
  } catch (error) {
    throw adapterError(
      `anim-kernel: converting ASV2 side tables to UST1 failed: ${errorText(error)}`,
      ANIM_KERNEL_ERROR.INVALID_SIDE_TABLES,
      { namespace: ANIM_KERNEL_NAMESPACE, cause: error },
    );
  }
  return bytesToWordsLittleEndian(bytes, 'ASV2 side tables');
}

const OUTPUT_SIDE_TABLES_CACHE_LIMIT = 16;
const OUTPUT_SIDE_TABLES_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const outputSideTablesWordCache = new Map();
let outputSideTablesWordCacheBytes = 0;

const OUTPUT_SIDE_TABLES_LARGE_MIN_BYTES = 16 * 1024;
const OUTPUT_SIDE_TABLES_LARGE_CACHE_LIMIT = 64;
const OUTPUT_SIDE_TABLES_LARGE_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const OUTPUT_SIDE_TABLES_TEMPLATE_LIMIT = 8;
const outputSideTablesLargeCache = new Map();
let outputSideTablesLargeEntryCount = 0;
let outputSideTablesLargeBytes = 0;
let outputSideTablesLargeTick = 0;
const outputSideTablesTemplates = [];

function hashUst1BytesForOutputCache(bytes) {
  let hash = 0x811c9dc5;
  const prime = 0x01000193;
  const length = bytes.length;
  let i = 0;
  const bulkEnd = length - 3;
  for (; i < bulkEnd; i += 4) {
    hash = Math.imul(hash ^ bytes[i], prime);
    hash = Math.imul(hash ^ bytes[i + 1], prime);
    hash = Math.imul(hash ^ bytes[i + 2], prime);
    hash = Math.imul(hash ^ bytes[i + 3], prime);
  }
  hash >>>= 0;
  for (; i < length; i += 1) hash = Math.imul(hash ^ bytes[i], prime) >>> 0;
  return hash >>> 0;
}

function ust1BytesEqualExact(a, b) {
  const length = a.byteLength;
  if (length !== b.byteLength) return false;
  if (a === b) return true;
  if (((a.byteOffset | b.byteOffset) & 3) === 0) {
    const wordsA = new Uint32Array(a.buffer, a.byteOffset, length >>> 2);
    const wordsB = new Uint32Array(b.buffer, b.byteOffset, length >>> 2);
    const count = wordsA.length;
    let i = 0;
    const bulkEnd = count - 7;
    for (; i < bulkEnd; i += 8) {
      if (
        wordsA[i] !== wordsB[i]
        || wordsA[i + 1] !== wordsB[i + 1]
        || wordsA[i + 2] !== wordsB[i + 2]
        || wordsA[i + 3] !== wordsB[i + 3]
        || wordsA[i + 4] !== wordsB[i + 4]
        || wordsA[i + 5] !== wordsB[i + 5]
        || wordsA[i + 6] !== wordsB[i + 6]
        || wordsA[i + 7] !== wordsB[i + 7]
      ) return false;
    }
    for (; i < count; i += 1) if (wordsA[i] !== wordsB[i]) return false;
    return true;
  }
  for (let i = 0; i < length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function ust1TreeEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
    const length = a.length;
    if (length !== b.length) return false;
    for (let i = 0; i < length; i += 1) {
      const va = a[i];
      const vb = b[i];
      if (Object.is(va, vb)) continue;
      if (va === null || vb === null || typeof va !== 'object' || typeof vb !== 'object') return false;
      if (!ust1TreeEqual(va, vb)) return false;
    }
    return true;
  }
  if (Array.isArray(b) || Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  let countA = 0;
  for (const key in a) {
    if (!OWN.call(a, key)) continue;
    countA += 1;
    const va = a[key];
    const vb = b[key];
    if (Object.is(va, vb)) {
      if (!OWN.call(b, key)) return false;
    } else {
      if (!OWN.call(b, key) || !ust1TreeEqual(a[key], b[key])) return false;
    }
  }
  let countB = 0;
  for (const key in b) {
    if (OWN.call(b, key)) countB += 1;
  }
  return countA === countB;
}

function freezeUnsharedUst1(root) {
  if (root === null || typeof root !== 'object' || Object.isFrozen(root)) return;
  const pending = [root];
  while (pending.length > 0) {
    const node = pending.pop();
    if (node === null || typeof node !== 'object' || Object.isFrozen(node)) continue;
    Object.freeze(node);
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) pending.push(node[i]);
    } else {
      for (const key of Object.keys(node)) pending.push(node[key]);
    }
  }
}

const OUTPUT_SIDE_TABLES_COMPARE_TEMPLATE_LIMIT = 2;

function shareFrozenHeader(header, templates) {
  for (let t = 0; t < templates.length; t += 1) {
    const tpl = templates[t].header;
    if (ust1TreeEqual(header, tpl)) return tpl;
  }
  Object.freeze(header);
  return header;
}

function shareFrozenDirectory(directory, templates) {
  for (let i = 0; i < directory.length; i += 1) {
    const entry = directory[i];
    for (let t = 0; t < templates.length; t += 1) {
      const tplDir = templates[t].directory;
      const candidate = i < tplDir.length ? tplDir[i] : undefined;
      if (candidate !== undefined && candidate !== entry && ust1TreeEqual(entry, candidate)) {
        directory[i] = candidate;
        break;
      }
    }
  }
  if (templates.length > 0) {
    const primaryDir = templates[0].directory;
    if (primaryDir.length === directory.length) {
      let allShared = true;
      for (let i = 0; i < directory.length; i += 1) {
        if (directory[i] !== primaryDir[i]) { allShared = false; break; }
      }
      if (allShared) return primaryDir;
    }
  }
  for (let i = 0; i < directory.length; i += 1) {
    if (!Object.isFrozen(directory[i])) Object.freeze(directory[i]);
  }
  Object.freeze(directory);
  return directory;
}

function shareFrozenTableRows(rows, kind, templates) {
  const limit = templates.length < OUTPUT_SIDE_TABLES_COMPARE_TEMPLATE_LIMIT
    ? templates.length
    : OUTPUT_SIDE_TABLES_COMPARE_TEMPLATE_LIMIT;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    for (let t = 0; t < limit; t += 1) {
      const tplRows = templates[t].tables[kind];
      const candidate = i < tplRows.length ? tplRows[i] : undefined;
      if (candidate !== undefined && candidate !== row && ust1TreeEqual(row, candidate)) {
        rows[i] = candidate;
        break;
      }
    }
  }
  if (limit > 0) {
    const primaryRows = templates[0].tables[kind];
    if (primaryRows.length === rows.length) {
      let allShared = true;
      for (let i = 0; i < rows.length; i += 1) {
        if (rows[i] !== primaryRows[i]) { allShared = false; break; }
      }
      if (allShared) return primaryRows;
    }
  }
  for (let i = 0; i < rows.length; i += 1) {
    if (!Object.isFrozen(rows[i])) freezeUnsharedUst1(rows[i]);
  }
  Object.freeze(rows);
  return rows;
}

function shareFrozenStrings(strings, templates) {
  for (let t = 0; t < templates.length; t += 1) {
    const tplStrings = templates[t].strings;
    if (tplStrings.length !== strings.length) continue;
    let equal = true;
    for (let i = 0; i < strings.length; i += 1) {
      if (strings[i] !== tplStrings[i]) { equal = false; break; }
    }
    if (equal) return tplStrings;
  }
  Object.freeze(strings);
  return strings;
}

function freezeOutputSideTablesWithSharing(doc, templates) {
  doc.header = shareFrozenHeader(doc.header, templates);
  doc.directory = shareFrozenDirectory(doc.directory, templates);
  const tables = doc.tables;
  for (const kind of SIDE_TABLE_KIND) {
    tables[kind] = shareFrozenTableRows(tables[kind], kind, templates);
  }
  if (templates.length > 0) {
    const primaryTables = templates[0].tables;
    let allShared = true;
    for (const kind of SIDE_TABLE_KIND) {
      if (tables[kind] !== primaryTables[kind]) { allShared = false; break; }
    }
    if (allShared) doc.tables = primaryTables;
    else Object.freeze(tables);
  } else {
    Object.freeze(tables);
  }
  doc.strings = shareFrozenStrings(doc.strings, templates);
  Object.freeze(doc);
  return doc;
}

function rememberOutputSideTablesTemplate(doc) {
  const idx = outputSideTablesTemplates.indexOf(doc);
  if (idx === 0) return;
  if (idx > 0) outputSideTablesTemplates.splice(idx, 1);
  outputSideTablesTemplates.unshift(doc);
  if (outputSideTablesTemplates.length > OUTPUT_SIDE_TABLES_TEMPLATE_LIMIT) {
    outputSideTablesTemplates.length = OUTPUT_SIDE_TABLES_TEMPLATE_LIMIT;
  }
}

function evictOutputSideTablesLarge() {
  while (
    outputSideTablesLargeEntryCount > OUTPUT_SIDE_TABLES_LARGE_CACHE_LIMIT
    || outputSideTablesLargeBytes > OUTPUT_SIDE_TABLES_LARGE_CACHE_MAX_BYTES
  ) {
    let oldestKey;
    let oldestBucket;
    let oldestIndex = -1;
    let oldestTick = Infinity;
    for (const [key, bucket] of outputSideTablesLargeCache) {
      for (let i = 0; i < bucket.length; i += 1) {
        if (bucket[i].lastUsed < oldestTick) {
          oldestTick = bucket[i].lastUsed;
          oldestKey = key;
          oldestBucket = bucket;
          oldestIndex = i;
        }
      }
    }
    if (oldestIndex < 0) break;
    const removed = oldestBucket.splice(oldestIndex, 1)[0];
    if (oldestBucket.length === 0) outputSideTablesLargeCache.delete(oldestKey);
    outputSideTablesLargeEntryCount -= 1;
    outputSideTablesLargeBytes -= removed.bytes.byteLength;
  }
}

function decodeLargeOutputSideTablesShared(bytes) {
  const byteLength = bytes.byteLength;
  const hash = hashUst1BytesForOutputCache(bytes);
  const mapKey = (hash ^ Math.imul(byteLength >>> 0, 0x9e3779b1)) >>> 0;
  const bucket = outputSideTablesLargeCache.get(mapKey);
  if (bucket !== undefined) {
    for (let i = 0; i < bucket.length; i += 1) {
      const entry = bucket[i];
      if (entry.hash === hash && entry.byteLength === byteLength && ust1BytesEqualExact(entry.bytes, bytes)) {
        entry.lastUsed = ++outputSideTablesLargeTick;
        rememberOutputSideTablesTemplate(entry.value);
        return entry.value;
      }
    }
  }
  const value = decodeUst1(bytes, { uncached: true });
  freezeOutputSideTablesWithSharing(value, outputSideTablesTemplates);
  rememberOutputSideTablesTemplate(value);
  if (byteLength > OUTPUT_SIDE_TABLES_LARGE_CACHE_MAX_BYTES) return value;
  const storedBytes = bytes.slice();
  const entry = { hash, byteLength, bytes: storedBytes, value, lastUsed: ++outputSideTablesLargeTick };
  if (bucket !== undefined) bucket.push(entry);
  else outputSideTablesLargeCache.set(mapKey, [entry]);
  outputSideTablesLargeEntryCount += 1;
  outputSideTablesLargeBytes += storedBytes.byteLength;
  evictOutputSideTablesLarge();
  return value;
}

function decodeUst1OutputBytes(bytes) {
  if (bytes.byteLength < OUTPUT_SIDE_TABLES_LARGE_MIN_BYTES) return decodeUst1FrozenShared(bytes);
  return decodeLargeOutputSideTablesShared(bytes);
}

function outputSideTablesDecodeError(error) {
  const rawText = errorText(error);
  const uncachedPrefix = 'decodeUst1: ';
  const text = rawText.startsWith(uncachedPrefix)
    ? `decodeUst1FrozenShared: ${rawText.slice(uncachedPrefix.length)}`
    : rawText;
  return adapterError(
    `anim-kernel: malformed output UST1 side tables: ${text}`,
    ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
    { namespace: ANIM_KERNEL_NAMESPACE, cause: error },
  );
}

function hashUst1WordsForOutputCache(words) {
  let hash = 0x811c9dc5;
  const length = words.length;
  const prime = 0x01000193;
  const bulkEnd = length - 7;
  let i = 0;
  for (; i < bulkEnd; i += 8) {
    hash = Math.imul(hash ^ words[i], prime);
    hash = Math.imul(hash ^ words[i + 1], prime);
    hash = Math.imul(hash ^ words[i + 2], prime);
    hash = Math.imul(hash ^ words[i + 3], prime);
    hash = Math.imul(hash ^ words[i + 4], prime);
    hash = Math.imul(hash ^ words[i + 5], prime);
    hash = Math.imul(hash ^ words[i + 6], prime);
    hash = Math.imul(hash ^ words[i + 7], prime);
  }
  hash >>>= 0;
  for (; i < length; i += 1) hash = Math.imul(hash ^ words[i], prime) >>> 0;
  return hash >>> 0;
}

function decodeOutputSideTablesFromWords(words) {
  const wordLength = words.length;
  const hash = hashUst1WordsForOutputCache(words);
  const mapKey = (hash ^ Math.imul(wordLength >>> 0, 0x9e3779b1)) >>> 0;
  const candidate = outputSideTablesWordCache.get(mapKey);
  if (
    candidate !== undefined
    && candidate.hash === hash
    && candidate.wordLength === wordLength
    && wordsEqual(candidate.words, words)
  ) {
    outputSideTablesWordCache.delete(mapKey);
    outputSideTablesWordCache.set(mapKey, candidate);
    return candidate.value;
  }
  const snapshot = words.slice();
  let value;
  try {
    const bytes = HOST_LITTLE_ENDIAN
      ? new Uint8Array(snapshot.buffer, 0, snapshot.byteLength)
      : wordsToBytes(snapshot);
    value = decodeUst1OutputBytes(bytes);
  } catch (error) {
    throw outputSideTablesDecodeError(error);
  }
  if (candidate !== undefined) {
    outputSideTablesWordCache.delete(mapKey);
    outputSideTablesWordCacheBytes -= candidate.bytes;
  }
  outputSideTablesWordCache.set(mapKey, { hash, wordLength, bytes: snapshot.byteLength, words: snapshot, value });
  outputSideTablesWordCacheBytes += snapshot.byteLength;
  while (
    outputSideTablesWordCache.size > OUTPUT_SIDE_TABLES_CACHE_LIMIT
    || outputSideTablesWordCacheBytes > OUTPUT_SIDE_TABLES_CACHE_MAX_BYTES
  ) {
    const oldestKey = outputSideTablesWordCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = outputSideTablesWordCache.get(oldestKey);
    outputSideTablesWordCache.delete(oldestKey);
    outputSideTablesWordCacheBytes -= oldest.bytes;
  }
  return value;
}

/** Decode a UST1 word/byte stream into `{ tables, strings, ... }` or null (deeply frozen; equal byte streams share references via bounded content memoization). */
export function decodeOutputSideTables(input) {
  if (input === undefined || input === null) return null;
  if (input instanceof Uint32Array) {
    if (input.length === 0) return null;
    return decodeOutputSideTablesFromWords(input);
  }
  let bytes;
  if (input instanceof Uint8Array || input instanceof ArrayBuffer || ArrayBuffer.isView(input)) {
    if (input.byteLength === 0) return null;
    bytes = input instanceof ArrayBuffer
      ? new Uint8Array(input)
      : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  } else {
    throw invalidInputError(`UST1 input must be words or bytes, got ${describeValue(input)}`);
  }
  try {
    return decodeUst1OutputBytes(bytes);
  } catch (error) {
    throw outputSideTablesDecodeError(error);
  }
}

// ---------------------------------------------------------------------------
// Row packing
// ---------------------------------------------------------------------------

/** Pack 128-word StyleRecord v2 rows into one flat u32 table. */
function styleRowsWordLength(rows) {
  if (rows === undefined || rows === null) return 0;
  if (rows instanceof Uint32Array) {
    if (rows.length % STYLE_RECORD_V2_STRIDE_WORDS !== 0) {
      throw adapterError(
        `anim-kernel: style row table length ${rows.length} must be a multiple of ${STYLE_RECORD_V2_STRIDE_WORDS}`,
        ANIM_KERNEL_ERROR.INVALID_STYLE_ROWS,
        { namespace: ANIM_KERNEL_NAMESPACE },
      );
    }
    return rows.length;
  }
  if (!Array.isArray(rows)) {
    throw adapterError(
      `anim-kernel: styleRows must be an array of 128-word rows or a flat Uint32Array, got ${describeValue(rows)}`,
      ANIM_KERNEL_ERROR.INVALID_STYLE_ROWS,
      { namespace: ANIM_KERNEL_NAMESPACE },
    );
  }
  return rows.length * STYLE_RECORD_V2_STRIDE_WORDS;
}

// Writes `rows` into `out` (capacity >= styleRowsWordLength(rows)) and returns
// the word count written. Callers that pass an oversized scratch buffer must
// only read the returned prefix.
function writeStyleRowsInto(rows, out) {
  if (rows === undefined || rows === null) return 0;
  if (rows instanceof Uint32Array) {
    out.set(rows, 0);
    return rows.length;
  }
  const stride = STYLE_RECORD_V2_STRIDE_WORDS;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!(row instanceof Uint32Array) && !Array.isArray(row)) {
      throw adapterError(
        `anim-kernel: style row ${i} must be a 128-word Uint32Array or array`,
        ANIM_KERNEL_ERROR.INVALID_STYLE_ROWS,
        { namespace: ANIM_KERNEL_NAMESPACE, index: i },
      );
    }
    if (row.length !== stride) {
      throw adapterError(
        `anim-kernel: style row ${i} must carry ${stride} words, got ${row.length}`,
        ANIM_KERNEL_ERROR.INVALID_STYLE_ROWS,
        { namespace: ANIM_KERNEL_NAMESPACE, index: i },
      );
    }
    const base = i * stride;
    if (row instanceof Uint32Array && base + stride <= out.length) {
      out.set(row, base);
    } else {
      for (let w = 0; w < stride; w += 1) out[base + w] = row[w] >>> 0;
    }
  }
  return rows.length * stride;
}

export function packStyleRows(rows) {
  if (rows === undefined || rows === null) return new Uint32Array(0);
  if (rows instanceof Uint32Array) {
    styleRowsWordLength(rows);
    return rows.slice();
  }
  const words = styleRowsWordLength(rows);
  const out = new Uint32Array(words);
  writeStyleRowsInto(rows, out);
  return out;
}

/** Map a pseudo-element selector (or code) to the AnimNodeRow pseudo code. */
export function pseudoCodeOf(pseudo) {
  if (pseudo === undefined || pseudo === null || pseudo === false || pseudo === '') return 0;
  if (typeof pseudo === 'number') {
    if (pseudo === 0 || pseudo === 1 || pseudo === 2) return pseudo;
    throw invalidInputError(`pseudo code must be 0, 1, or 2, got ${pseudo}`);
  }
  if (typeof pseudo === 'string') {
    const key = pseudo.trim().toLowerCase();
    if (key === '' || key === 'none') return 0;
    if (key === '::before' || key === ':before' || key === 'before') return 1;
    if (key === '::after' || key === ':after' || key === 'after') return 2;
    throw invalidInputError(`unsupported pseudo selector ${JSON.stringify(pseudo)} (expected ::before or ::after)`);
  }
  throw invalidInputError(`pseudo must be a selector string or code, got ${describeValue(pseudo)}`);
}

function int32Word(value, label) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < MIN_I32 || n > MAX_I32) {
    throw adapterError(`anim-kernel: ${label} must be an i32 integer, got ${describeValue(value)}`, ANIM_KERNEL_ERROR.INVALID_TREE, { namespace: ANIM_KERNEL_NAMESPACE, label });
  }
  return n >>> 0;
}

function u32Word(value, label) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > MAX_U32) {
    throw adapterError(`anim-kernel: ${label} must be a u32 integer, got ${describeValue(value)}`, ANIM_KERNEL_ERROR.INVALID_TREE, { namespace: ANIM_KERNEL_NAMESPACE, label });
  }
  return n >>> 0;
}

/**
 * Pack AnimNodeRow records (stride 8 u32: parent i32, child_start,
 * child_count, node_id i32, style_row, pseudo, flags, reserved). Accepts
 * node descriptor objects `{ nodeId, styleRow, pseudo, parent, childStart,
 * childCount }` or prebuilt flat u32 words.
 */
const NODE_ROW_FIELDS = Object.freeze([
  Object.freeze({ key: 'parent', signed: true, fallback: -1 }),
  Object.freeze({ key: 'childStart', signed: false, fallback: 0 }),
  Object.freeze({ key: 'childCount', signed: false, fallback: 0 }),
  Object.freeze({ key: 'nodeId', signed: true, fallback: 0 }),
  Object.freeze({ key: 'styleRow', signed: false, fallback: 0 }),
]);

function nodeRowWord(value, index, field) {
  const n = Number(value);
  const min = field.signed ? MIN_I32 : 0;
  const max = field.signed ? MAX_I32 : MAX_U32;
  if (!Number.isInteger(n) || n < min || n > max) {
    const label = `node row ${index} ${field.key}`;
    throw adapterError(
      `anim-kernel: ${label} must be a${field.signed ? 'n i32' : ' u32'} integer, got ${describeValue(value)}`,
      ANIM_KERNEL_ERROR.INVALID_TREE,
      { namespace: ANIM_KERNEL_NAMESPACE, label },
    );
  }
  return n >>> 0;
}

function nodeRowsWordLength(nodes) {
  if (nodes === undefined || nodes === null) return 0;
  if (nodes instanceof Uint32Array) {
    if (nodes.length % ANIM_KERNEL_NODE_STRIDE_WORDS !== 0) {
      throw adapterError(
        `anim-kernel: node row table length ${nodes.length} must be a multiple of ${ANIM_KERNEL_NODE_STRIDE_WORDS}`,
        ANIM_KERNEL_ERROR.INVALID_TREE,
        { namespace: ANIM_KERNEL_NAMESPACE },
      );
    }
    return nodes.length;
  }
  if (!Array.isArray(nodes)) {
    throw adapterError(
      `anim-kernel: nodeRows must be an array of node descriptors or flat Uint32Array, got ${describeValue(nodes)}`,
      ANIM_KERNEL_ERROR.INVALID_TREE,
      { namespace: ANIM_KERNEL_NAMESPACE },
    );
  }
  return nodes.length * ANIM_KERNEL_NODE_STRIDE_WORDS;
}

function writeNodeRowsInto(nodes, out, outOffset = 0) {
  if (nodes === undefined || nodes === null) return 0;
  if (nodes instanceof Uint32Array) {
    out.set(nodes, outOffset);
    return nodes.length;
  }
  const stride = ANIM_KERNEL_NODE_STRIDE_WORDS;
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (!isObjectLike(node) || Array.isArray(node)) {
      throw adapterError(
        `anim-kernel: node row ${i} must be an object`,
        ANIM_KERNEL_ERROR.INVALID_TREE,
        { namespace: ANIM_KERNEL_NAMESPACE, index: i },
      );
    }
    const base = outOffset + i * stride;
    for (let f = 0; f < NODE_ROW_FIELDS.length; f += 1) {
      const field = NODE_ROW_FIELDS[f];
      const raw = readPropValue(node, field.key);
      out[base + f] = nodeRowWord(raw === undefined ? field.fallback : raw, i, field);
    }
    out[base + 5] = pseudoCodeOf(readPropValue(node, 'pseudo')) >>> 0;
    out[base + 6] = 0;
    out[base + 7] = 0;
  }
  return nodes.length * stride;
}

export function packNodeRows(nodes) {
  if (nodes === undefined || nodes === null) return new Uint32Array(0);
  if (nodes instanceof Uint32Array) {
    nodeRowsWordLength(nodes);
    return nodes.slice();
  }
  const out = new Uint32Array(nodeRowsWordLength(nodes));
  writeNodeRowsInto(nodes, out);
  return out;
}

// ---------------------------------------------------------------------------
// anim-v2: ANC1 context input / ANM1 metadata output
// ---------------------------------------------------------------------------

function contextNumber(obj, key, fallback, label) {
  const raw = readPropValue(obj, key);
  if (raw === undefined || raw === null) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw invalidContextError(`${label} must be a finite number, got ${describeValue(raw)}`, { label });
  }
  return n;
}

/**
 * Encode the `ANC1` context node table (`SAMPLE_FLAG_CONTEXT`, bit 2): the
 * 16-word header, the 8-word AnimNodeRows, and the trailing 8-word pause
 * entries. `context` fields:
 *   - `viewport` `{ width, height }` (or `viewportWidth` / `viewportHeight`),
 *     finite and non-negative, default `0, 0`;
 *   - `rootFontSize`, finite and non-negative, default `16`;
 *   - `startMs`, finite, default `0`;
 *   - `pauseElapsed` array of `{ nodeRow | nodeRowIndex, recordIndex,
 *     elapsedMs }` sorted strictly ascending by `(nodeRow, recordIndex)` with
 *     `nodeRow < nodeRows.length`;
 *   - optional `contextFlags` / `flags` explicit presence mask (0..15); when
 *     omitted the presence bits derive from non-default values exactly like
 *     `extension.rs::encode_context_table`. Non-default values whose flag bit
 *     is clear are rejected fail-closed.
 * `nodeRows` accepts the same shapes as `packNodeRows` (descriptor array or
 * flat u32 words).
 */
function writeAnimContextTableInto(contextInput, nodeWords, nodeWordCount, out) {
  const nodeCount = nodeWordCount / ANIM_KERNEL_NODE_STRIDE_WORDS;
  const context = contextInput === undefined || contextInput === null ? {} : contextInput;
  if (!isObjectLike(context) || Array.isArray(context)) {
    throw invalidContextError(`context must be an object, got ${describeValue(contextInput)}`);
  }
  let viewportWidth = 0;
  let viewportHeight = 0;
  const viewportRaw = readPropValue(context, 'viewport');
  if (viewportRaw !== undefined && viewportRaw !== null) {
    if (!isObjectLike(viewportRaw) || Array.isArray(viewportRaw)) {
      throw invalidContextError(`context.viewport must be an object, got ${describeValue(viewportRaw)}`);
    }
    viewportWidth = contextNumber(viewportRaw, 'width', 0, 'viewport.width');
    viewportHeight = contextNumber(viewportRaw, 'height', 0, 'viewport.height');
  }
  viewportWidth = contextNumber(context, 'viewportWidth', viewportWidth, 'viewportWidth');
  viewportHeight = contextNumber(context, 'viewportHeight', viewportHeight, 'viewportHeight');
  if (viewportWidth < 0 || viewportHeight < 0) {
    throw invalidContextError('viewport dimensions must be non-negative', { viewportWidth, viewportHeight });
  }
  viewportWidth = cleanZero(viewportWidth);
  viewportHeight = cleanZero(viewportHeight);
  let rootFontSize = contextNumber(context, 'rootFontSize', ANIM_KERNEL_CONTEXT.DEFAULT_ROOT_FONT_SIZE, 'rootFontSize');
  if (rootFontSize < 0) {
    throw invalidContextError('rootFontSize must be non-negative', { rootFontSize });
  }
  rootFontSize = cleanZero(rootFontSize);
  const startMs = cleanZero(contextNumber(context, 'startMs', 0, 'startMs'));
  const pauseRaw = readPropValue(context, 'pauseElapsed');
  const pauseList = pauseRaw !== undefined && pauseRaw !== null ? pauseRaw : null;
  const pauseCount = pauseList !== null ? pauseList.length : 0;
  if (pauseList !== null && !Array.isArray(pauseList)) {
    throw invalidContextError(`pauseElapsed must be an array, got ${describeValue(pauseRaw)}`);
  }
  let prevNodeRow = 0;
  let prevRecordIndex = 0;
  let hasPrevious = false;
  for (let i = 0; i < pauseCount; i += 1) {
    const entry = pauseList[i];
    if (!isObjectLike(entry) || Array.isArray(entry)) {
      throw invalidContextError(`pause entry ${i} must be an object`, { index: i });
    }
    const nodeRowRaw = readPropValue(entry, 'nodeRow');
    const nodeRowValue = nodeRowRaw === undefined || nodeRowRaw === null
      ? readPropValue(entry, 'nodeRowIndex')
      : nodeRowRaw;
    const nodeRow = Number(nodeRowValue);
    if (!Number.isInteger(nodeRow) || nodeRow < 0 || nodeRow > MAX_U32) {
      throw invalidContextError(`pause entry ${i} nodeRow must be a u32 integer, got ${describeValue(nodeRowValue)}`, { index: i });
    }
    if (nodeRow >= nodeCount) {
      throw invalidContextError(
        `pause entry ${i} nodeRow ${nodeRow} is out of range (nodeCount ${nodeCount})`,
        { index: i, nodeRow, expected: nodeCount },
      );
    }
    const recordIndexRaw = readPropValue(entry, 'recordIndex');
    const recordIndex = Number(recordIndexRaw);
    if (!Number.isInteger(recordIndex) || recordIndex < 0 || recordIndex > MAX_U32) {
      throw invalidContextError(`pause entry ${i} recordIndex must be a u32 integer, got ${describeValue(recordIndexRaw)}`, { index: i });
    }
    const elapsedRaw = readPropValue(entry, 'elapsedMs');
    const elapsedMs = Number(elapsedRaw);
    if (elapsedRaw === undefined || elapsedRaw === null || !Number.isFinite(elapsedMs)) {
      throw invalidContextError(`pause entry ${i} elapsedMs must be a finite number, got ${describeValue(elapsedRaw)}`, { index: i });
    }
    if (hasPrevious && (nodeRow < prevNodeRow || (nodeRow === prevNodeRow && recordIndex <= prevRecordIndex))) {
      throw invalidContextError(
        'pause entries must be strictly ascending by (nodeRow, recordIndex) with no duplicates',
        { index: i, nodeRow, recordIndex },
      );
    }
    prevNodeRow = nodeRow;
    prevRecordIndex = recordIndex;
    hasPrevious = true;
  }
  const explicitRaw = OWN.call(context, 'contextFlags')
    ? readPropValue(context, 'contextFlags')
    : readPropValue(context, 'flags');
  let flags = 0;
  if (explicitRaw !== undefined && explicitRaw !== null) {
    const n = Number(explicitRaw);
    if (!Number.isInteger(n) || n < 0 || n > MAX_U32 || (n & ~ANIM_KERNEL_CONTEXT.FLAGS_KNOWN) !== 0) {
      throw invalidContextError(
        `contextFlags must be within 0..${ANIM_KERNEL_CONTEXT.FLAGS_KNOWN}, got ${describeValue(explicitRaw)}`,
      );
    }
    flags = n >>> 0;
  } else {
    if (viewportWidth !== 0 || viewportHeight !== 0) flags |= ANIM_KERNEL_CONTEXT.FLAG_VIEWPORT;
    if (rootFontSize !== ANIM_KERNEL_CONTEXT.DEFAULT_ROOT_FONT_SIZE) flags |= ANIM_KERNEL_CONTEXT.FLAG_ROOT_FONT_SIZE;
    if (startMs !== 0) flags |= ANIM_KERNEL_CONTEXT.FLAG_START_MS;
    if (pauseCount > 0) flags |= ANIM_KERNEL_CONTEXT.FLAG_PAUSE_ELAPSED;
  }
  if ((flags & ANIM_KERNEL_CONTEXT.FLAG_PAUSE_ELAPSED) === 0 && pauseCount > 0) {
    throw invalidContextError('pause entries require the pauseElapsed context flag (bit 3)');
  }
  if ((flags & ANIM_KERNEL_CONTEXT.FLAG_VIEWPORT) === 0 && (viewportWidth !== 0 || viewportHeight !== 0)) {
    throw invalidContextError('non-zero viewport values require the viewport context flag (bit 0)', { viewportWidth, viewportHeight });
  }
  if ((flags & ANIM_KERNEL_CONTEXT.FLAG_ROOT_FONT_SIZE) === 0 && rootFontSize !== ANIM_KERNEL_CONTEXT.DEFAULT_ROOT_FONT_SIZE) {
    throw invalidContextError('non-default rootFontSize requires the rootFontSize context flag (bit 1)', { rootFontSize });
  }
  if ((flags & ANIM_KERNEL_CONTEXT.FLAG_START_MS) === 0 && startMs !== 0) {
    throw invalidContextError('non-zero startMs requires the startMs context flag (bit 2)', { startMs });
  }
  const total = ANIM_KERNEL_CONTEXT.HEADER_WORDS + nodeWordCount + pauseCount * ANIM_KERNEL_CONTEXT.PAUSE_ENTRY_WORDS;
  if (nodeCount > MAX_U32 || pauseCount > MAX_U32 || total > MAX_U32) {
    throw invalidContextError('context table exceeds u32 limits');
  }
  out[0] = ANIM_KERNEL_CONTEXT.MAGIC;
  out[1] = ANIM_KERNEL_CONTEXT.VERSION;
  out[2] = ANIM_KERNEL_CONTEXT.HEADER_WORDS;
  out[3] = nodeCount;
  out[4] = flags;
  out[5] = pauseCount;
  out[6] = 0;
  out[7] = 0;
  pushF64Words(out, 8, viewportWidth);
  pushF64Words(out, 10, viewportHeight);
  pushF64Words(out, 12, rootFontSize);
  pushF64Words(out, 14, startMs);
  for (let i = 0; i < nodeWordCount; i += 1) out[ANIM_KERNEL_CONTEXT.HEADER_WORDS + i] = nodeWords[i];
  let pos = ANIM_KERNEL_CONTEXT.HEADER_WORDS + nodeWordCount;
  for (let i = 0; i < pauseCount; i += 1) {
    const entry = pauseList[i];
    out[pos] = Number(readPropValue(entry, 'nodeRow') === undefined || readPropValue(entry, 'nodeRow') === null ? readPropValue(entry, 'nodeRowIndex') : readPropValue(entry, 'nodeRow'));
    out[pos + 1] = Number(readPropValue(entry, 'recordIndex'));
    pushF64Words(out, pos + 2, cleanZero(Number(readPropValue(entry, 'elapsedMs'))));
    out[pos + 4] = 0;
    out[pos + 5] = 0;
    out[pos + 6] = 0;
    out[pos + 7] = 0;
    pos += ANIM_KERNEL_CONTEXT.PAUSE_ENTRY_WORDS;
  }
  return total;
}

export function encodeAnimContextTable(contextInput, nodeRows) {
  const packed = packNodeRows(nodeRows);
  const pauseRaw = isObjectLike(contextInput) && !Array.isArray(contextInput) ? readPropValue(contextInput, 'pauseElapsed') : undefined;
  const pauseCount = Array.isArray(pauseRaw) ? pauseRaw.length : 0;
  const out = new Uint32Array(ANIM_KERNEL_CONTEXT.HEADER_WORDS + packed.length + pauseCount * ANIM_KERNEL_CONTEXT.PAUSE_ENTRY_WORDS);
  writeAnimContextTableInto(contextInput, packed, packed.length, out);
  return out;
}

function metadataWords(input) {
  if (input instanceof Uint32Array) return input;
  if (Array.isArray(input)) {
    const out = new Uint32Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      const word = Number(input[i]);
      if (!Number.isInteger(word) || word < 0 || word > MAX_U32) {
        throw metadataFail(`word ${i} must be a u32 integer, got ${describeValue(input[i])}`, { index: i });
      }
      out[i] = word >>> 0;
    }
    return out;
  }
  if (input instanceof Uint8Array || input instanceof ArrayBuffer || ArrayBuffer.isView(input)) {
    if (input.byteLength % 4 !== 0) {
      throw metadataFail(`byte length ${input.byteLength} must be 4-byte aligned`);
    }
    return bytesToWordsLittleEndian(input, 'metadata words');
  }
  throw metadataFail(`expected a u32 word table, got ${describeValue(input)}`);
}

function decodeTrackEasing(words, pos) {
  const kind = words[pos] >>> 0;
  const keyword = words[pos + 1] >>> 0;
  const b0 = words[pos + 2] >>> 0;
  const b1 = words[pos + 3] >>> 0;
  const b2 = words[pos + 4] >>> 0;
  const b3 = words[pos + 5] >>> 0;
  const stepsCount = words[pos + 6] >>> 0;
  const stepsPosition = words[pos + 7] >>> 0;
  if (kind === 1) {
    if (keyword < 1 || keyword > 7 || b0 !== 0 || b1 !== 0 || b2 !== 0 || b3 !== 0 || stepsCount !== 0 || stepsPosition !== 0) {
      throw metadataFail('invalid keyword easing record', { pos });
    }
    return {
      kind: 1,
      keyword,
      bezierX1: 0,
      bezierY1: 0,
      bezierX2: 0,
      bezierY2: 0,
      stepsCount: 0,
      stepsPosition: 0,
      timingFunction: ANIM_KERNEL_EASING_KEYWORDS[keyword],
    };
  }
  if (kind === 2) {
    const x1 = f32Value(b0);
    const y1 = f32Value(b1);
    const x2 = f32Value(b2);
    const y2 = f32Value(b3);
    if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) throw metadataFail('non-finite cubic-bezier easing', { pos });
    if (x1 < 0 || x1 > 1 || x2 < 0 || x2 > 1) throw metadataFail('cubic-bezier x control points must be in [0, 1]', { pos });
    if (keyword !== 0 || stepsCount !== 0 || stepsPosition !== 0) throw metadataFail('invalid cubic-bezier easing record', { pos });
    return {
      kind: 2,
      keyword: 0,
      bezierX1: x1,
      bezierY1: y1,
      bezierX2: x2,
      bezierY2: y2,
      stepsCount: 0,
      stepsPosition: 0,
      timingFunction: `cubic-bezier(${x1}, ${y1}, ${x2}, ${y2})`,
    };
  }
  if (kind === 3) {
    if (keyword !== 0 || b0 !== 0 || b1 !== 0 || b2 !== 0 || b3 !== 0) throw metadataFail('invalid steps easing record', { pos });
    if (stepsCount < 1) throw metadataFail('steps easing count must be >= 1', { pos });
    if (stepsPosition < 1 || stepsPosition > 6) throw metadataFail('steps easing position is invalid', { pos });
    if (stepsPosition === 3 && stepsCount < 2) throw metadataFail('jump-none steps easing requires count >= 2', { pos });
    return {
      kind: 3,
      keyword: 0,
      bezierX1: 0,
      bezierY1: 0,
      bezierX2: 0,
      bezierY2: 0,
      stepsCount,
      stepsPosition,
      timingFunction: `steps(${stepsCount}, ${ANIM_KERNEL_STEPS_POSITIONS[stepsPosition]})`,
    };
  }
  throw metadataFail(`unknown easing kind ${kind}`, { pos, kind });
}

function decodeTrackValue(kind, words, pos, end) {
  if (kind === 0 || kind === 5) {
    if (pos + 2 > end) throw metadataFail('truncated scalar track value', { pos });
    const value = f64FromWords(words, pos);
    if (!Number.isFinite(value)) throw metadataFail('non-finite scalar track value', { pos });
    return { value, next: pos + 2 };
  }
  if (kind === 1) {
    if (pos + 12 > end) throw metadataFail('truncated transform track value', { pos });
    const value = new Array(6);
    for (let i = 0; i < 6; i += 1) {
      const v = f64FromWords(words, pos + i * 2);
      if (!Number.isFinite(v)) throw metadataFail('non-finite transform track value', { pos });
      value[i] = v;
    }
    return { value, next: pos + 12 };
  }
  if (kind === 2 || kind === 3 || kind === 4 || kind === 7) {
    if (pos + 8 > end) {
      throw metadataFail(kind === 7 ? 'truncated radius track value' : 'truncated color track value', { pos });
    }
    const label = kind === 7 ? 'non-finite radius track value' : 'non-finite color track value';
    const value = new Array(4);
    for (let i = 0; i < 4; i += 1) {
      const v = f64FromWords(words, pos + i * 2);
      if (!Number.isFinite(v)) throw metadataFail(label, { pos });
      value[i] = v;
    }
    return { value, next: pos + 8 };
  }
  if (kind === 6 || kind === 8) {
    if (pos + 1 > end) throw metadataFail('truncated discrete track value', { pos });
    return { value: words[pos] >>> 0, next: pos + 1 };
  }
  if (kind === 9) {
    if (pos + 1 > end) throw metadataFail('truncated shadow track value', { pos });
    const layerCount = words[pos] >>> 0;
    let cursor = pos + 1;
    if (layerCount > Math.floor((end - cursor) / 17)) {
      throw metadataFail('shadow track layer count exceeds record bounds', { pos, layerCount });
    }
    const layers = new Array(layerCount);
    for (let i = 0; i < layerCount; i += 1) {
      const x = f64FromWords(words, cursor);
      const y = f64FromWords(words, cursor + 2);
      const blur = f64FromWords(words, cursor + 4);
      const spread = f64FromWords(words, cursor + 6);
      const c0 = f64FromWords(words, cursor + 8);
      const c1 = f64FromWords(words, cursor + 10);
      const c2 = f64FromWords(words, cursor + 12);
      const c3 = f64FromWords(words, cursor + 14);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(blur) || !Number.isFinite(spread)
        || !Number.isFinite(c0) || !Number.isFinite(c1) || !Number.isFinite(c2) || !Number.isFinite(c3)) {
        throw metadataFail('non-finite shadow track layer value', { pos });
      }
      const insetWord = words[cursor + 16] >>> 0;
      if (insetWord !== 0 && insetWord !== 1) throw metadataFail('shadow track layer inset must be 0 or 1', { pos });
      layers[i] = { x, y, blur, spread, color: [c0, c1, c2, c3], inset: insetWord === 1 };
      cursor += 17;
    }
    return { value: layers, next: cursor };
  }
  throw metadataFail(`unknown track kind ${kind}`, { pos, kind });
}

function decodeTrackRecord(words, pos, end, nodeIndex) {
  if (pos + ANIM_KERNEL_METADATA.TRACK_RECORD_PREFIX_WORDS > end) {
    throw metadataFail('truncated track record prefix', { pos, nodeIndex });
  }
  const kind = words[pos] >>> 0;
  if (kind >= ANIM_KERNEL_METADATA.TRACK_KIND_COUNT) {
    throw metadataFail(`invalid track kind ${kind}`, { pos, nodeIndex, kind });
  }
  const recordWords = words[pos + 1] >>> 0;
  if (recordWords < ANIM_KERNEL_METADATA.TRACK_RECORD_PREFIX_WORDS || pos + recordWords > end) {
    throw metadataFail('track recordWords exceeds metadata block bounds', { pos, nodeIndex, recordWords });
  }
  const recordEnd = pos + recordWords;
  const startTimeMs = f64FromWords(words, pos + 2);
  const durationMs = f64FromWords(words, pos + 4);
  const delayMs = f64FromWords(words, pos + 6);
  if (!Number.isFinite(startTimeMs) || !Number.isFinite(durationMs) || !Number.isFinite(delayMs)) {
    throw metadataFail('non-finite track timing', { pos, nodeIndex });
  }
  const easing = decodeTrackEasing(words, pos + 8);
  const fromDecoded = decodeTrackValue(kind, words, pos + 16, recordEnd);
  const toDecoded = decodeTrackValue(kind, words, fromDecoded.next, recordEnd);
  if (toDecoded.next !== recordEnd) {
    throw metadataFail(
      'track recordWords does not match the decoded value sizes',
      { pos, nodeIndex, recordWords, expected: toDecoded.next - pos },
    );
  }
  return {
    track: {
      kind,
      property: ANIM_KERNEL_TRANSITION_KINDS[kind],
      from: fromDecoded.value,
      to: toDecoded.value,
      startTimeMs,
      durationMs,
      delayMs,
      easing: {
        kind: easing.kind,
        keyword: easing.keyword,
        bezierX1: easing.bezierX1,
        bezierY1: easing.bezierY1,
        bezierX2: easing.bezierX2,
        bezierY2: easing.bezierY2,
        stepsCount: easing.stepsCount,
        stepsPosition: easing.stepsPosition,
      },
      timingFunction: easing.timingFunction,
      recordWords,
    },
    next: recordEnd,
  };
}
/**
 * Decode + validate an `ANM1` metadata block (`SAMPLE_FLAG_METADATA`, bit 3;
 * 16-word header + per-node 12-word records + active track records, mirroring
 * `extension.rs::encode_metadata_block`). Fail-closed: bad magic/version/
 * lengths/reserved words, non-sequential track offsets, unknown mask bits,
 * malformed easing/track records or mismatched header totals throw
 * `MALFORMED_OUTPUT`. Options: `{ expectedNodeCount }` cross-checks the
 * header node count against the sampled row count.
 */
export function decodeAnimMetadataBlock(input, options = {}) {
  const words = metadataWords(input);
  const headerWords = ANIM_KERNEL_METADATA.HEADER_WORDS;
  if (words.length < headerWords) {
    throw metadataFail(`block length ${words.length} is shorter than the ${headerWords}-word header`, { actual: words.length });
  }
  if ((words[0] >>> 0) !== ANIM_KERNEL_METADATA.MAGIC) {
    throw metadataFail(`magic 0x${(words[0] >>> 0).toString(16)} is not ANM1 (0x${ANIM_KERNEL_METADATA.MAGIC.toString(16)})`, { actual: words[0] >>> 0 });
  }
  if ((words[1] >>> 0) !== ANIM_KERNEL_METADATA.VERSION) {
    throw metadataFail(`unsupported metadata version ${words[1] >>> 0}`, { actual: words[1] >>> 0 });
  }
  if ((words[2] >>> 0) !== headerWords) {
    throw metadataFail(`headerWords ${words[2] >>> 0} must be ${headerWords}`, { actual: words[2] >>> 0 });
  }
  if ((words[4] >>> 0) !== ANIM_KERNEL_METADATA.NODE_RECORD_WORDS) {
    throw metadataFail(`nodeRecordWords ${words[4] >>> 0} must be ${ANIM_KERNEL_METADATA.NODE_RECORD_WORDS}`, { actual: words[4] >>> 0 });
  }
  if ((words[12] >>> 0) !== 0) {
    throw metadataFail(`metadataFlags 0x${(words[12] >>> 0).toString(16)} must be 0`, { actual: words[12] >>> 0 });
  }
  if ((words[14] >>> 0) !== 0 || (words[15] >>> 0) !== 0) {
    throw metadataFail('reserved header words 14..15 must be 0');
  }
  const nodeCount = words[3] >>> 0;
  const tracksOffsetWords = words[5] >>> 0;
  const tracksWordCount = words[6] >>> 0;
  const totalStartedCount = words[7] >>> 0;
  const totalRetargetedCount = words[8] >>> 0;
  const totalSettledCount = words[9] >>> 0;
  const totalRunningCount = words[10] >>> 0;
  const trackRecordCount = words[11] >>> 0;
  const totalWords = words[13] >>> 0;
  const expectedTotal = headerWords + nodeCount * ANIM_KERNEL_METADATA.NODE_RECORD_WORDS + tracksWordCount;
  if (totalWords !== expectedTotal) {
    throw metadataFail(
      `totalWords ${totalWords} does not match 16 + nodeCount*12 + tracksWordCount (${expectedTotal})`,
      { expected: expectedTotal, actual: totalWords },
    );
  }
  if (words.length !== totalWords) {
    throw metadataFail(`block length ${words.length} does not match totalWords ${totalWords}`, { expected: totalWords, actual: words.length });
  }
  const recordsEnd = headerWords + nodeCount * ANIM_KERNEL_METADATA.NODE_RECORD_WORDS;
  if (tracksWordCount === 0) {
    if (tracksOffsetWords !== 0) {
      throw metadataFail(`tracksOffsetWords must be 0 when tracksWordCount is 0, got ${tracksOffsetWords}`, { actual: tracksOffsetWords });
    }
  } else if (tracksOffsetWords !== recordsEnd) {
    throw metadataFail(`tracksOffsetWords ${tracksOffsetWords} must be ${recordsEnd}`, { expected: recordsEnd, actual: tracksOffsetWords });
  }
  const expectedNodeCount = options && options.expectedNodeCount !== undefined && options.expectedNodeCount !== null
    ? Number(options.expectedNodeCount)
    : null;
  if (expectedNodeCount !== null && nodeCount !== expectedNodeCount) {
    throw metadataFail(
      `header nodeCount ${nodeCount} does not match sampled row count ${expectedNodeCount}`,
      { expected: expectedNodeCount, actual: nodeCount },
    );
  }
  const nodes = [];
  const allTracks = [];
  let trackCursor = tracksWordCount === 0 ? recordsEnd : tracksOffsetWords;
  let sumStarted = 0;
  let sumRetargeted = 0;
  let sumSettled = 0;
  let sumRunning = 0;
  let sumTrackRecords = 0;
  let sumTrackWords = 0;
  for (let i = 0; i < nodeCount; i += 1) {
    const base = headerWords + i * ANIM_KERNEL_METADATA.NODE_RECORD_WORDS;
    const overrideMask = words[base] >>> 0;
    if ((overrideMask & ~ANIM_KERNEL_OVERRIDE_MASK_KNOWN) !== 0) {
      throw metadataFail(`node ${i} overrideMask 0x${overrideMask.toString(16)} has unknown bits`, { index: i, overrideMask });
    }
    const transitionMask = words[base + 1] >>> 0;
    if ((transitionMask & ~ANIM_KERNEL_TRANSITION_MASK_KNOWN) !== 0) {
      throw metadataFail(`node ${i} transitionMask 0x${transitionMask.toString(16)} has unknown bits`, { index: i, transitionMask });
    }
    const startedCount = words[base + 2] >>> 0;
    const retargetedCount = words[base + 3] >>> 0;
    const settledCount = words[base + 4] >>> 0;
    const trackCount = words[base + 5] >>> 0;
    const runningCount = words[base + 6] >>> 0;
    const trackRecordOffset = words[base + 7] >>> 0;
    const nodeTrackRecordCount = words[base + 8] >>> 0;
    const nodeId = words[base + 9] | 0;
    const pseudo = words[base + 10] >>> 0;
    if (pseudo > 2) throw metadataFail(`node ${i} pseudo ${pseudo} is invalid`, { index: i, pseudo });
    if ((words[base + 11] >>> 0) !== 0) throw metadataFail(`node ${i} reserved word must be 0`, { index: i });
    if (runningCount > 1) throw metadataFail(`node ${i} runningCount ${runningCount} must be 0 or 1`, { index: i });
    if (runningCount !== (trackCount > 0 ? 1 : 0)) {
      throw metadataFail(`node ${i} runningCount ${runningCount} disagrees with trackCount ${trackCount}`, { index: i });
    }
    const tracks = [];
    if (nodeTrackRecordCount === 0) {
      if (trackRecordOffset !== 0) {
        throw metadataFail(`node ${i} trackRecordOffset must be 0 when trackRecordCount is 0`, { index: i });
      }
    } else {
      if (trackRecordOffset !== trackCursor) {
        throw metadataFail(
          `node ${i} trackRecordOffset ${trackRecordOffset} is not sequential (expected ${trackCursor})`,
          { index: i, expected: trackCursor, actual: trackRecordOffset },
        );
      }
      for (let j = 0; j < nodeTrackRecordCount; j += 1) {
        const decoded = decodeTrackRecord(words, trackCursor, totalWords, i);
        tracks.push(decoded.track);
        allTracks.push(decoded.track);
        trackCursor = decoded.next;
        sumTrackWords = (sumTrackWords + decoded.track.recordWords) >>> 0;
      }
    }
    if (tracks.length !== trackCount) {
      throw metadataFail(`node ${i} trackCount ${trackCount} does not match ${tracks.length} encoded track(s)`, { index: i });
    }
    sumStarted = (sumStarted + startedCount) >>> 0;
    sumRetargeted = (sumRetargeted + retargetedCount) >>> 0;
    sumSettled = (sumSettled + settledCount) >>> 0;
    sumRunning = (sumRunning + runningCount) >>> 0;
    sumTrackRecords = (sumTrackRecords + nodeTrackRecordCount) >>> 0;
    nodes.push({
      nodeId,
      pseudo,
      overrideMask,
      transitionMask,
      startedCount,
      retargetedCount,
      settledCount,
      trackCount,
      runningCount,
      trackRecordOffset,
      trackRecordCount: nodeTrackRecordCount,
      tracks,
    });
  }
  if (trackCursor !== recordsEnd + tracksWordCount) {
    throw metadataFail('track records do not consume tracksWordCount', { expected: recordsEnd + tracksWordCount, actual: trackCursor });
  }
  if (sumTrackWords !== tracksWordCount) {
    throw metadataFail(`sum of track recordWords ${sumTrackWords} does not match tracksWordCount ${tracksWordCount}`);
  }
  if (sumTrackRecords !== trackRecordCount) {
    throw metadataFail(`header trackRecordCount ${trackRecordCount} does not match per-node total ${sumTrackRecords}`);
  }
  if (sumStarted !== totalStartedCount) {
    throw metadataFail(`header totalStartedCount ${totalStartedCount} does not match per-node total ${sumStarted}`);
  }
  if (sumRetargeted !== totalRetargetedCount) {
    throw metadataFail(`header totalRetargetedCount ${totalRetargetedCount} does not match per-node total ${sumRetargeted}`);
  }
  if (sumSettled !== totalSettledCount) {
    throw metadataFail(`header totalSettledCount ${totalSettledCount} does not match per-node total ${sumSettled}`);
  }
  if (sumRunning !== totalRunningCount) {
    throw metadataFail(`header totalRunningCount ${totalRunningCount} does not match per-node total ${sumRunning}`);
  }
  return {
    magic: ANIM_KERNEL_METADATA.MAGIC,
    version: ANIM_KERNEL_METADATA.VERSION,
    headerWords,
    nodeCount,
    nodeRecordWords: ANIM_KERNEL_METADATA.NODE_RECORD_WORDS,
    tracksOffsetWords,
    tracksWordCount,
    totalStartedCount,
    totalRetargetedCount,
    totalSettledCount,
    totalRunningCount,
    trackRecordCount,
    metadataFlags: 0,
    totalWords,
    totals: {
      startedCount: totalStartedCount,
      retargetedCount: totalRetargetedCount,
      settledCount: totalSettledCount,
      runningCount: totalRunningCount,
      trackRecordCount,
    },
    nodes,
    tracks: allTracks,
  };
}

// ---------------------------------------------------------------------------
// Output decoding
// ---------------------------------------------------------------------------

function asRowWords(row, label) {
  if (row instanceof Uint32Array) {
    if (row.length < STYLE_RECORD_V2_STRIDE_WORDS) {
      throw adapterError(`anim-kernel: ${label} must carry ${STYLE_RECORD_V2_STRIDE_WORDS} words, got ${row.length}`, ANIM_KERNEL_ERROR.MALFORMED_OUTPUT, { namespace: ANIM_KERNEL_NAMESPACE, label });
    }
    return row.length === STYLE_RECORD_V2_STRIDE_WORDS ? row : row.slice(0, STYLE_RECORD_V2_STRIDE_WORDS);
  }
  if (Array.isArray(row) || ArrayBuffer.isView(row)) {
    if (row.length < STYLE_RECORD_V2_STRIDE_WORDS) {
      throw adapterError(`anim-kernel: ${label} must carry ${STYLE_RECORD_V2_STRIDE_WORDS} words, got ${row.length}`, ANIM_KERNEL_ERROR.MALFORMED_OUTPUT, { namespace: ANIM_KERNEL_NAMESPACE, label });
    }
    const out = new Uint32Array(STYLE_RECORD_V2_STRIDE_WORDS);
    for (let i = 0; i < STYLE_RECORD_V2_STRIDE_WORDS; i += 1) out[i] = row[i] >>> 0;
    return out;
  }
  throw adapterError(`anim-kernel: ${label} must be a 128-word row, got ${describeValue(row)}`, ANIM_KERNEL_ERROR.MALFORMED_OUTPUT, { namespace: ANIM_KERNEL_NAMESPACE, label });
}

function tablesView(tablesOrDoc) {
  if (!isObjectLike(tablesOrDoc)) {
    return { transforms: null, shadows: null };
  }
  const inner = readProp(tablesOrDoc, 'tables');
  const tables = inner.ok && isObjectLike(inner.value) ? inner.value : tablesOrDoc;
  const transforms = readProp(tables, 'transforms');
  const shadows = readProp(tables, 'shadows');
  return {
    transforms: transforms.ok && Array.isArray(transforms.value) ? transforms.value : null,
    shadows: shadows.ok && Array.isArray(shadows.value) ? shadows.value : null,
  };
}

const REF_NONE = 0xffffffff;

function sideRefOf(word) {
  const w = word >>> 0;
  return w === 0 || w === REF_NONE ? 0 : w;
}

function outputF32(word, label) {
  const value = f32Value(word);
  if (!Number.isFinite(value)) {
    throw adapterError(
      `anim-kernel: malformed output row: ${label} is not finite (0x${(word >>> 0).toString(16)})`,
      ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
      { namespace: ANIM_KERNEL_NAMESPACE, label },
    );
  }
  return value;
}

function decodeTransformRow(tables, ref, label) {
  if (ref === 0) return [1, 0, 0, 1, 0, 0];
  if (!tables.transforms || ref > tables.transforms.length) {
    throw adapterError(
      `anim-kernel: malformed output: transform ref ${ref} out of range`,
      ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
      { namespace: ANIM_KERNEL_NAMESPACE, label },
    );
  }
  const row = tables.transforms[ref - 1];
  const matrix = readPropValue(row, 'matrix');
  if (!Array.isArray(matrix) || matrix.length !== 6) {
    throw adapterError(
      'anim-kernel: malformed output: transform row matrix must have 6 values',
      ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
      { namespace: ANIM_KERNEL_NAMESPACE, label },
    );
  }
  return matrix.map((v, i) => {
    const n = Number(v);
    if (!Number.isFinite(n)) {
      throw adapterError(
        `anim-kernel: malformed output: transform matrix[${i}] is not finite`,
        ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
        { namespace: ANIM_KERNEL_NAMESPACE, label },
      );
    }
    return n;
  });
}

function decodeShadowRowLayers(tables, ref, label) {
  const empty = { box: [], text: [] };
  if (ref === 0) return empty;
  if (!tables.shadows || ref > tables.shadows.length) {
    throw adapterError(
      `anim-kernel: malformed output: shadow ref ${ref} out of range`,
      ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
      { namespace: ANIM_KERNEL_NAMESPACE, label },
    );
  }
  const row = tables.shadows[ref - 1];
  if (!isObjectLike(row)) {
    throw adapterError('anim-kernel: malformed output: shadow row is not an object', ANIM_KERNEL_ERROR.MALFORMED_OUTPUT, { namespace: ANIM_KERNEL_NAMESPACE, label });
  }
  const target = Number(readPropValue(row, 'target')) >>> 0;
  const layers = readPropValue(row, 'layers');
  if (!Array.isArray(layers)) {
    throw adapterError('anim-kernel: malformed output: shadow row layers must be an array', ANIM_KERNEL_ERROR.MALFORMED_OUTPUT, { namespace: ANIM_KERNEL_NAMESPACE, label });
  }
  const layerNumber = (layer, key, fallback) => {
    const raw = readPropValue(layer, key);
    if (raw === undefined || raw === null) return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n)) {
      throw adapterError(
        `anim-kernel: malformed output: ${label}.${key} is not finite`,
        ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
        { namespace: ANIM_KERNEL_NAMESPACE, label },
      );
    }
    return n;
  };
  const layerColor = (layer) => {
    const raw = readPropValue(layer, 'color');
    if (!Array.isArray(raw) || raw.length < 4) {
      throw adapterError(
        `anim-kernel: malformed output: ${label}.color must have 4 values`,
        ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
        { namespace: ANIM_KERNEL_NAMESPACE, label },
      );
    }
    return [0, 1, 2, 3].map((i) => {
      const n = Number(raw[i]);
      if (!Number.isFinite(n)) {
        throw adapterError(
          `anim-kernel: malformed output: ${label}.color[${i}] is not finite`,
          ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
          { namespace: ANIM_KERNEL_NAMESPACE, label },
        );
      }
      return clamp01(n);
    });
  };
  const boxLayer = (layer) => ({
    x: layerNumber(layer, 'offsetX', 0),
    y: layerNumber(layer, 'offsetY', 0),
    blur: Math.max(0, layerNumber(layer, 'blur', 0)),
    spread: layerNumber(layer, 'spread', 0),
    color: layerColor(layer),
    inset: readPropValue(layer, 'inset') === true,
  });
  const textLayer = (layer) => {
    const color = layerColor(layer);
    if (!(color[3] > 0)) return null;
    return {
      x: layerNumber(layer, 'offsetX', 0),
      y: layerNumber(layer, 'offsetY', 0),
      blur: Math.max(0, layerNumber(layer, 'blur', 0)),
      color,
    };
  };
  if (target === 1) {
    return { box: layers.map(boxLayer), text: [] };
  }
  if (target === 2) {
    return { box: [], text: layers.map(textLayer).filter(Boolean) };
  }
  if (target === 3) {
    const boxCount = Number(readPropValue(row, 'boxLayers')) >>> 0;
    const textCount = Number(readPropValue(row, 'textLayers')) >>> 0;
    if (boxCount + textCount !== layers.length) {
      throw adapterError('anim-kernel: malformed output: shadow row boxLayers/textLayers mismatch', ANIM_KERNEL_ERROR.MALFORMED_OUTPUT, { namespace: ANIM_KERNEL_NAMESPACE, label });
    }
    return {
      box: layers.slice(0, boxCount).map(boxLayer),
      text: layers.slice(boxCount, boxCount + textCount).map(textLayer).filter(Boolean),
    };
  }
  throw adapterError(`anim-kernel: malformed output: shadow row target ${target} is invalid`, ANIM_KERNEL_ERROR.MALFORMED_OUTPUT, { namespace: ANIM_KERNEL_NAMESPACE, label });
}

function decodeOpacityWord(kind, valueWord, label) {
  if (kind === 0) return 1;
  if (kind === 1) return clamp01(outputF32(valueWord, label));
  throw adapterError(`anim-kernel: malformed output: ${label} kind ${kind} is invalid`, ANIM_KERNEL_ERROR.MALFORMED_OUTPUT, { namespace: ANIM_KERNEL_NAMESPACE, label });
}

function decodeColorWords(row, start, label) {
  return [0, 1, 2, 3].map((i) => clamp01(outputF32(row[start + i], `${label}[${i}]`)));
}

function decodeBorderWidths(row, label) {
  const widths = [0, 0, 0, 0];
  for (let i = 0; i < 4; i += 1) {
    const unit = row[WORD_BORDER_TOP_WIDTH_UNIT + i * 2] >>> 0;
    if (unit === 0) widths[i] = 0;
    else if (unit === 1) widths[i] = Math.max(0, outputF32(row[WORD_BORDER_TOP_WIDTH_VALUE + i * 2], `${label}[${i}]`));
    else widths[i] = 0;
  }
  return widths;
}

function decodeRadiusWords(row, label) {
  return [0, 1, 2, 3].map((i) => Math.max(0, outputF32(row[WORD_RADIUS_TL + i], `${label}[${i}]`)));
}

function validateEnumOutput(value, max, label) {
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw adapterError(
      `anim-kernel: malformed output: ${label} ${value} is invalid`,
      ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
      { namespace: ANIM_KERNEL_NAMESPACE, label },
    );
  }
  return value;
}

/** Decode the full sampled paint fields of one output row. */
export function decodeSampleRowFields(rowInput, tablesOrDoc) {
  const row = asRowWords(rowInput, 'output row');
  const tables = tablesView(tablesOrDoc);
  const opacity = decodeOpacityWord(row[WORD_OPACITY_KIND] >>> 0, row[WORD_OPACITY_VALUE], 'opacity');
  const borderWidths = decodeBorderWidths(row, 'borderWidths');
  const borderWidth = Math.max(borderWidths[0], borderWidths[1], borderWidths[2], borderWidths[3]);
  const transformRef = sideRefOf(row[WORD_TRANSFORM_REF]);
  const transform = decodeTransformRow(tables, transformRef, 'transform');
  const shadowRef = sideRefOf(row[WORD_SHADOW_REF]);
  const shadows = decodeShadowRowLayers(tables, shadowRef, 'shadow');
  return {
    opacity,
    transform,
    color: decodeColorWords(row, WORD_COLOR_R, 'color'),
    bgColor: decodeColorWords(row, WORD_BG_COLOR_R, 'bgColor'),
    borderColor: decodeColorWords(row, WORD_BORDER_COLOR_R, 'borderColor'),
    borderWidths,
    borderWidth,
    borderStyle: validateEnumOutput(row[WORD_BORDER_STYLE] >>> 0, 3, 'borderStyle'),
    radius: decodeRadiusWords(row, 'radius'),
    visibility: validateEnumOutput(row[WORD_VISIBILITY] >>> 0, 2, 'visibility'),
    boxShadow: shadows.box,
    textShadow: shadows.text,
  };
}

/**
 * Diff an output row against its input row and return the override object in
 * the production sampler's shape (`{}` fields omitted), or `null` when no
 * sampled field changed. An optional `overrideMask` (u32 within `0x7ff`, or
 * `{ overrideMask }`) is the `ANM1` per-node mask of override kinds the
 * kernel applied: every set bit emits its override even when the sampled
 * value equals the static row (discrete overrides), and row-diff changes are
 * still unioned in so a missing mask bit never drops a changed field.
 */
export function decodeRowOverrides(inputRowInput, outputRowInput, tablesOrDoc, overrideMaskInput) {
  const inputRow = asRowWords(inputRowInput, 'input row');
  const outputRow = asRowWords(outputRowInput, 'output row');
  const tables = tablesView(tablesOrDoc);
  const overrides = {};
  let maskRaw = overrideMaskInput;
  if (isObjectLike(maskRaw) && !Array.isArray(maskRaw) && !ArrayBuffer.isView(maskRaw)) {
    maskRaw = readPropValue(maskRaw, 'overrideMask');
  }
  let mask = null;
  if (maskRaw !== undefined && maskRaw !== null) {
    const n = Number(maskRaw);
    if (!Number.isInteger(n) || n < 0 || n > MAX_U32 || (n & ~ANIM_KERNEL_OVERRIDE_MASK_KNOWN) !== 0) {
      throw invalidInputError(
        `overrideMask must be a u32 within 0x${ANIM_KERNEL_OVERRIDE_MASK_KNOWN.toString(16)}, got ${describeValue(overrideMaskInput)}`,
      );
    }
    mask = n >>> 0;
  }
  const masked = (bit) => mask !== null && (mask & bit) !== 0;

  const inOpacityKind = inputRow[WORD_OPACITY_KIND] >>> 0;
  const outOpacityKind = outputRow[WORD_OPACITY_KIND] >>> 0;
  if (masked(ANIM_KERNEL_OVERRIDE_BITS.OPACITY)
    || inOpacityKind !== outOpacityKind || inputRow[WORD_OPACITY_VALUE] !== outputRow[WORD_OPACITY_VALUE]) {
    overrides.opacity = decodeOpacityWord(outOpacityKind, outputRow[WORD_OPACITY_VALUE], 'opacity');
  }
  const colorStart = WORD_COLOR_R;
  let colorChanged = masked(ANIM_KERNEL_OVERRIDE_BITS.COLOR);
  if (!colorChanged) {
    for (let i = 0; i < 4; i += 1) {
      if (inputRow[colorStart + i] !== outputRow[colorStart + i]) {
        colorChanged = true;
        break;
      }
    }
  }
  if (colorChanged) overrides.color = decodeColorWords(outputRow, colorStart, 'color');
  const bgStart = WORD_BG_COLOR_R;
  let bgChanged = masked(ANIM_KERNEL_OVERRIDE_BITS.BG_COLOR);
  if (!bgChanged) {
    for (let i = 0; i < 4; i += 1) {
      if (inputRow[bgStart + i] !== outputRow[bgStart + i]) {
        bgChanged = true;
        break;
      }
    }
  }
  if (bgChanged) overrides.bgColor = decodeColorWords(outputRow, bgStart, 'bgColor');
  const borderColorStart = WORD_BORDER_COLOR_R;
  let borderColorChanged = masked(ANIM_KERNEL_OVERRIDE_BITS.BORDER_COLOR);
  if (!borderColorChanged) {
    for (let i = 0; i < 4; i += 1) {
      if (inputRow[borderColorStart + i] !== outputRow[borderColorStart + i]) {
        borderColorChanged = true;
        break;
      }
    }
  }
  if (borderColorChanged) overrides.borderColor = decodeColorWords(outputRow, borderColorStart, 'borderColor');
  let borderChanged = masked(ANIM_KERNEL_OVERRIDE_BITS.BORDER_WIDTH);
  if (!borderChanged) {
    for (let i = 0; i < 8; i += 1) {
      if (inputRow[WORD_BORDER_TOP_WIDTH_UNIT + i] !== outputRow[WORD_BORDER_TOP_WIDTH_UNIT + i]) {
        borderChanged = true;
        break;
      }
    }
  }
  if (borderChanged) {
    const borderWidths = decodeBorderWidths(outputRow, 'borderWidths');
    overrides.borderWidths = borderWidths;
    overrides.borderWidth = Math.max(borderWidths[0], borderWidths[1], borderWidths[2], borderWidths[3]);
  }
  if (masked(ANIM_KERNEL_OVERRIDE_BITS.BORDER_STYLE)
    || inputRow[WORD_BORDER_STYLE] !== outputRow[WORD_BORDER_STYLE]) {
    overrides.borderStyle = validateEnumOutput(outputRow[WORD_BORDER_STYLE] >>> 0, 3, 'borderStyle');
  }
  let radiusChanged = masked(ANIM_KERNEL_OVERRIDE_BITS.RADIUS);
  if (!radiusChanged) {
    for (let i = 0; i < 4; i += 1) {
      if (inputRow[WORD_RADIUS_TL + i] !== outputRow[WORD_RADIUS_TL + i]) {
        radiusChanged = true;
        break;
      }
    }
  }
  if (radiusChanged) overrides.radius = decodeRadiusWords(outputRow, 'radius');
  if (masked(ANIM_KERNEL_OVERRIDE_BITS.VISIBILITY)
    || inputRow[WORD_VISIBILITY] !== outputRow[WORD_VISIBILITY]) {
    overrides.visibility = validateEnumOutput(outputRow[WORD_VISIBILITY] >>> 0, 2, 'visibility');
  }
  const inTransformRef = sideRefOf(inputRow[WORD_TRANSFORM_REF]);
  const outTransformRef = sideRefOf(outputRow[WORD_TRANSFORM_REF]);
  if (masked(ANIM_KERNEL_OVERRIDE_BITS.TRANSFORM) || inTransformRef !== outTransformRef) {
    overrides.transform = decodeTransformRow(tables, outTransformRef, 'transform');
  }
  const inShadowRef = sideRefOf(inputRow[WORD_SHADOW_REF]);
  const outShadowRef = sideRefOf(outputRow[WORD_SHADOW_REF]);
  const shadowBit = masked(ANIM_KERNEL_OVERRIDE_BITS.SHADOW);
  const textShadowBit = masked(ANIM_KERNEL_OVERRIDE_BITS.TEXT_SHADOW);
  const shadowRefChanged = inShadowRef !== outShadowRef;
  if (shadowBit || textShadowBit || shadowRefChanged) {
    const layers = decodeShadowRowLayers(tables, outShadowRef, 'shadow');
    if (mask === null || shadowBit || shadowRefChanged) overrides.shadowRef = layers.box;
    if (mask === null || textShadowBit || shadowRefChanged) overrides.textShadowRef = layers.text;
  }
  return Object.keys(overrides).length > 0 ? overrides : null;
}

// ---------------------------------------------------------------------------
// Kernel session
// ---------------------------------------------------------------------------

function checkRange(buffer, ptr, bytes, label) {
  if (ptr % 4 !== 0) {
    throw adapterError(
      `anim-kernel: ${label} pointer ${ptr} is not 4-byte aligned`,
      ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
      { namespace: ANIM_KERNEL_NAMESPACE, label },
    );
  }
  if (ptr + bytes > buffer.byteLength) {
    throw adapterError(
      `anim-kernel: ${label} range [${ptr}, ${ptr + bytes}) exceeds memory (${buffer.byteLength} bytes)`,
      ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
      { namespace: ANIM_KERNEL_NAMESPACE, label },
    );
  }
}

function createSessionObject(binding, animV2Supported = false) {
  const { exports: exportsObj, memory, fns } = binding;
  const supportedFlags = animV2Supported ? ANIM_KERNEL_SAMPLE_FLAGS_ANIM_V2 : ANIM_KERNEL_SAMPLE_FLAGS_BASE;
  const ensureOpen = () => {
    if (disposed) {
      throw adapterError('anim-kernel: session has been disposed', ANIM_KERNEL_ERROR.DISPOSED, { namespace: ANIM_KERNEL_NAMESPACE });
    }
  };
  let disposed = false;
  let lastStatus = 0;
  let stagedSideTablesWords = null;
  let stagedKeyframesWords = null;
  let sampleStyleScratch = new Uint32Array(0);
  let sampleNodeScratch = new Uint32Array(0);
  let sampleContextScratch = new Uint32Array(0);
  let handle = callExportFn(fns.sessionNew, exportsObj, [], 'air_anim_session_new', 'create session');
  if (handle === 0) {
    throw adapterError(
      'anim-kernel: air_anim_session_new() returned 0 (session allocation failed)',
      ANIM_KERNEL_ERROR.SESSION_ALLOC_FAILED,
      { namespace: ANIM_KERNEL_NAMESPACE, exportName: 'air_anim_session_new' },
    );
  }

  const requireMemory = () => {
    const buffer = memory.buffer;
    if (!isArrayBufferLike(buffer) || buffer.byteLength <= 0) {
      throw adapterError(
        'anim-kernel: core memory buffer is not an ArrayBuffer',
        ANIM_KERNEL_ERROR.MEMORY_INVALID,
        { namespace: ANIM_KERNEL_NAMESPACE },
      );
    }
    return buffer;
  };

  const callMutating = (fn, name, args, operation) => {
    const status = callExportFn(fn, exportsObj, args, name, operation);
    lastStatus = status;
    if (status !== 0) throw statusError(operation, status);
    return status;
  };

  const stageWords = (words) => {
    const bytes = words.length * 4;
    const ptr = callExportFn(fns.inputEnsure, exportsObj, [bytes], 'air_anim_input_ensure', 'stage input');
    if (bytes > 0) {
      if (ptr === 0) {
        throw adapterError(
          `anim-kernel: air_anim_input_ensure(${bytes}) returned 0`,
          ANIM_KERNEL_ERROR.STAGING_FAILED,
          { namespace: ANIM_KERNEL_NAMESPACE, actual: bytes },
        );
      }
      const buffer = requireMemory();
      checkRange(buffer, ptr, bytes, 'air_anim_input_ensure');
      new Uint8Array(buffer, ptr, bytes).set(new Uint8Array(words.buffer, words.byteOffset, bytes));
    }
    return ptr;
  };

  const session = {
    get disposed() {
      return disposed;
    },
    get handle() {
      return handle;
    },
    get animV2Supported() {
      return animV2Supported === true;
    },
    get supportedFlags() {
      return supportedFlags;
    },
    lastStatus() {
      return lastStatus;
    },
    setSideTables(input) {
      ensureOpen();
      const memo = packUst1WordsMemoized(input);
      const words = memo !== null
        ? memo.words
        : (input instanceof Uint32Array ? input : packUst1SideTables(input));
      if (words.length === 0) {
        throw adapterError(
          'anim-kernel: side tables stream is empty (expected a UST1 stream)',
          ANIM_KERNEL_ERROR.INVALID_SIDE_TABLES,
          { namespace: ANIM_KERNEL_NAMESPACE },
        );
      }
      // Identical words were already decoded into this session by a successful
      // air_anim_set_side_tables call. Re-setting is idempotent in the kernel
      // (it only replaces side_tables/animation_rows and clears output scratch,
      // never the transition registry or keyframes), so skip re-decoding in wasm
      // after verifying word-by-word equality.
      if (wordsEqual(stagedSideTablesWords, words)) return 0;
      const ptr = stageWords(words);
      const status = callMutating(fns.setSideTables, 'air_anim_set_side_tables', [handle, ptr, words.length], 'set_side_tables');
      stagedSideTablesWords = words.slice();
      return status;
    },
    setKeyframes(input) {
      ensureOpen();
      const words = encodeKey1WordsMemoized(input);
      if (wordsEqual(stagedKeyframesWords, words)) return 0;
      const ptr = stageWords(words);
      const status = callMutating(fns.setKeyframes, 'air_anim_set_keyframes', [handle, ptr, words.length], 'set_keyframes');
      stagedKeyframesWords = words.slice();
      return status;
    },
    sample(input = {}) {
      ensureOpen();
      if (!isObjectLike(input) || Array.isArray(input)) {
        throw invalidInputError('sample input must be an object');
      }
      const timeMs = Number(readPropValue(input, 'timeMs'));
      if (!Number.isFinite(timeMs)) {
        throw adapterError(
          `anim-kernel: sample timeMs must be a finite number, got ${describeValue(readPropValue(input, 'timeMs'))}`,
          ANIM_KERNEL_ERROR.INVALID_TIME,
          { namespace: ANIM_KERNEL_NAMESPACE },
        );
      }
      const rawFlags = readPropValue(input, 'flags');
      const parsedFlags = rawFlags === undefined ? ANIM_KERNEL_SAMPLE_FLAGS_BASE : Number(rawFlags);
      if (!Number.isInteger(parsedFlags) || parsedFlags < 0 || parsedFlags > MAX_U32
        || (parsedFlags & ~supportedFlags) !== 0) {
        const flagsNum = Number(parsedFlags);
        const flagsValue = Number.isFinite(flagsNum) ? flagsNum : undefined;
        const wantsAnimV2Bits = Number.isInteger(flagsNum) && (flagsNum & (ANIM_KERNEL_SAMPLE_FLAGS.CONTEXT | ANIM_KERNEL_SAMPLE_FLAGS.METADATA)) !== 0;
        throw adapterError(
          `anim-kernel: sample flags must be within 0..0x${supportedFlags.toString(16)} (got ${describeValue(rawFlags)}${wantsAnimV2Bits && !animV2Supported ? '; anim-v2 is not enabled in this core' : ''})`,
          ANIM_KERNEL_ERROR.INVALID_FLAGS,
          {
            namespace: ANIM_KERNEL_NAMESPACE,
            flags: flagsValue,
            supportedFlags,
            animV2Supported: animV2Supported === true,
            reason: wantsAnimV2Bits && !animV2Supported ? 'anim-v2-unavailable' : 'unknown-flag-bits',
          },
        );
      }
      const metadataRaw = readPropValue(input, 'metadata');
      if (metadataRaw !== undefined && metadataRaw !== null && typeof metadataRaw !== 'boolean') {
        throw invalidInputError('sample metadata option must be a boolean');
      }
      const metadataRequested = metadataRaw === true;
      const skipSideTablesDecodeRaw = readPropValue(input, 'skipSideTablesDecode');
      if (skipSideTablesDecodeRaw !== undefined && skipSideTablesDecodeRaw !== null && typeof skipSideTablesDecodeRaw !== 'boolean') {
        throw invalidInputError('sample skipSideTablesDecode option must be a boolean');
      }
      const skipSideTablesDecode = skipSideTablesDecodeRaw === true;
      const contextRaw = readPropValue(input, 'context');
      const contextProvided = contextRaw !== undefined && contextRaw !== null;
      if (contextProvided && (!isObjectLike(contextRaw) || Array.isArray(contextRaw))) {
        throw invalidContextError(`sample context must be an object, got ${describeValue(contextRaw)}`);
      }
      if ((contextProvided || metadataRequested) && !animV2Supported) {
        throw adapterError(
          `anim-kernel: anim-v2 is unavailable on this core (${contextProvided ? 'context' : ''}${contextProvided && metadataRequested ? ' + ' : ''}${metadataRequested ? 'metadata' : ''} requested; probe status ${ANIM_KERNEL_STATUS.INVALID_ARGUMENT})`,
          ANIM_KERNEL_ERROR.ANIM_V2_UNAVAILABLE,
          {
            namespace: ANIM_KERNEL_NAMESPACE,
            animV2Supported: false,
            probeStatus: ANIM_KERNEL_STATUS.INVALID_ARGUMENT,
            contextRequested: contextProvided,
            metadataRequested,
          },
        );
      }
      let flags = parsedFlags;
      if (contextProvided) flags |= ANIM_KERNEL_SAMPLE_FLAGS.CONTEXT;
      if (metadataRequested) flags |= ANIM_KERNEL_SAMPLE_FLAGS.METADATA;
      const styleRowsRaw = readPropValue(input, 'styleRows');
      const styleWordCount = styleRowsWordLength(styleRowsRaw);
      if (sampleStyleScratch.length !== styleWordCount) sampleStyleScratch = new Uint32Array(styleWordCount);
      writeStyleRowsInto(styleRowsRaw, sampleStyleScratch);
      const nodeRowsRaw = readPropValue(input, 'nodeRows');
      const packedNodeWordCount = nodeRowsWordLength(nodeRowsRaw);
      const expectedRows = packedNodeWordCount / ANIM_KERNEL_NODE_STRIDE_WORDS;
      const wantsContext = (flags & ANIM_KERNEL_SAMPLE_FLAGS.CONTEXT) !== 0;
      const wantsMetadata = (flags & ANIM_KERNEL_SAMPLE_FLAGS.METADATA) !== 0;
      if (sampleNodeScratch.length !== packedNodeWordCount) sampleNodeScratch = new Uint32Array(packedNodeWordCount);
      writeNodeRowsInto(nodeRowsRaw, sampleNodeScratch);
      let nodeWordCount = packedNodeWordCount;
      if (wantsContext) {
        const pauseRaw = contextProvided ? readPropValue(contextRaw, 'pauseElapsed') : undefined;
        const pauseCount = Array.isArray(pauseRaw) ? pauseRaw.length : 0;
        const contextCapacity = ANIM_KERNEL_CONTEXT.HEADER_WORDS + packedNodeWordCount + pauseCount * ANIM_KERNEL_CONTEXT.PAUSE_ENTRY_WORDS;
        if (sampleContextScratch.length < contextCapacity) sampleContextScratch = new Uint32Array(Math.max(contextCapacity, sampleContextScratch.length * 2, 1024));
        nodeWordCount = writeAnimContextTableInto(contextProvided ? contextRaw : {}, sampleNodeScratch, packedNodeWordCount, sampleContextScratch);
      }
      const styleBytes = styleWordCount * 4;
      const nodeBytes = nodeWordCount * 4;
      const totalBytes = styleBytes + nodeBytes;
      const base = callExportFn(fns.inputEnsure, exportsObj, [totalBytes], 'air_anim_input_ensure', 'stage sample inputs');
      if (totalBytes > 0) {
        if (base === 0) {
          throw adapterError(
            `anim-kernel: air_anim_input_ensure(${totalBytes}) returned 0`,
            ANIM_KERNEL_ERROR.STAGING_FAILED,
            { namespace: ANIM_KERNEL_NAMESPACE, actual: totalBytes },
          );
        }
        const buffer = requireMemory();
        checkRange(buffer, base, totalBytes, 'air_anim_input_ensure');
        if (styleWordCount > 0) {
          new Uint32Array(buffer, base, styleWordCount).set(sampleStyleScratch);
        }
        if (nodeWordCount > 0) {
          const nodeSrc = wantsContext ? sampleContextScratch : sampleNodeScratch;
          const dstNodes = new Uint32Array(buffer, base + styleBytes, nodeWordCount);
          if (nodeSrc.length === nodeWordCount) dstNodes.set(nodeSrc);
          else for (let i = 0; i < nodeWordCount; i += 1) dstNodes[i] = nodeSrc[i];
        }
      }
      const stylesPtr = styleBytes > 0 ? base : 0;
      const nodesPtr = nodeBytes > 0 ? base + styleBytes : 0;
      const status = callExportFn(
        fns.sample,
        exportsObj,
        [handle, timeMs, stylesPtr, styleWordCount, nodesPtr, nodeWordCount, flags],
        'air_anim_sample',
        'sample',
      );
      lastStatus = status;
      if (status !== 0) throw statusError('sample', status, { flags });

      const count = callExportFn(fns.stylesCount, exportsObj, [handle], 'air_anim_styles_count', 'read output');
      if (count !== expectedRows) {
        throw adapterError(
          `anim-kernel: malformed output: air_anim_styles_count ${count} does not match node row count ${expectedRows}`,
          ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
          { namespace: ANIM_KERNEL_NAMESPACE, expected: expectedRows, actual: count },
        );
      }
      const rows = new Array(count);
      let metadata = null;
      if (count > 0 || wantsMetadata) {
        const stylesPtrOut = callExportFn(fns.stylesPtr, exportsObj, [handle], 'air_anim_styles_ptr', 'read output');
        if (stylesPtrOut === 0) {
          throw adapterError(
            `anim-kernel: malformed output: air_anim_styles_ptr returned 0 for ${count > 0 ? 'a non-empty row table' : 'a metadata block'}`,
            ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
            { namespace: ANIM_KERNEL_NAMESPACE },
          );
        }
        const buffer = requireMemory();
        const rowWordCount = count * STYLE_RECORD_V2_STRIDE_WORDS;
        if (count > 0) {
          checkRange(buffer, stylesPtrOut, rowWordCount * 4, 'air_anim_styles_ptr');
          const rowStride = STYLE_RECORD_V2_STRIDE_WORDS;
          const outputWords = new Uint32Array(buffer, stylesPtrOut, rowWordCount);
          for (let i = 0; i < count; i += 1) {
            const row = new Uint32Array(rowStride);
            const srcBase = i * rowStride;
            for (let w = 0; w < rowStride; w += 1) row[w] = outputWords[srcBase + w];
            rows[i] = row;
          }
        }
        if (wantsMetadata) {
          const metaPtr = stylesPtrOut + rowWordCount * 4;
          checkRange(buffer, metaPtr, ANIM_KERNEL_METADATA.HEADER_WORDS * 4, 'air_anim_styles_ptr metadata header');
          const headerView = new Uint32Array(buffer, metaPtr, ANIM_KERNEL_METADATA.HEADER_WORDS).slice();
          if (headerView[0] !== ANIM_KERNEL_METADATA.MAGIC) {
            throw metadataFail(`magic 0x${(headerView[0] >>> 0).toString(16)} is not ANM1 after the sampled rows`);
          }
          if (headerView[1] !== ANIM_KERNEL_METADATA.VERSION) {
            throw metadataFail(`unsupported metadata version ${headerView[1] >>> 0} after the sampled rows`);
          }
          if (headerView[2] !== ANIM_KERNEL_METADATA.HEADER_WORDS) {
            throw metadataFail(`headerWords ${headerView[2] >>> 0} must be ${ANIM_KERNEL_METADATA.HEADER_WORDS}`);
          }
          if (headerView[3] !== count) {
            throw metadataFail(`header nodeCount ${headerView[3] >>> 0} does not match sampled row count ${count}`);
          }
          const totalWords = headerView[13] >>> 0;
          if (totalWords < ANIM_KERNEL_METADATA.HEADER_WORDS) {
            throw metadataFail(`totalWords ${totalWords} is smaller than the 16-word header`);
          }
          checkRange(buffer, metaPtr, totalWords * 4, 'air_anim_styles_ptr metadata');
          const metaWords = new Uint32Array(buffer, metaPtr, totalWords).slice();
          metadata = decodeAnimMetadataBlock(metaWords, { expectedNodeCount: count });
        }
      }
      const sideCount = callExportFn(fns.sideTablesWordCount, exportsObj, [handle], 'air_anim_side_tables_word_count', 'read output');
      let sideWords = new Uint32Array(0);
      if (sideCount > 0) {
        const sidePtr = callExportFn(fns.sideTablesPtr, exportsObj, [handle], 'air_anim_side_tables_ptr', 'read output');
        if (sidePtr === 0) {
          throw adapterError(
            'anim-kernel: malformed output: air_anim_side_tables_ptr returned 0 for a non-empty side-table stream',
            ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
            { namespace: ANIM_KERNEL_NAMESPACE },
          );
        }
        const buffer = requireMemory();
        checkRange(buffer, sidePtr, sideCount * 4, 'air_anim_side_tables_ptr');
        sideWords = new Uint32Array(buffer, sidePtr, sideCount).slice();
      }
      const last = callExportFn(fns.lastStatus, exportsObj, [handle], 'air_anim_last_status', 'read output');
      if (last !== 0) {
        throw adapterError(
          `anim-kernel: malformed output: air_anim_last_status ${last} after a successful sample`,
          ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
          { namespace: ANIM_KERNEL_NAMESPACE, actual: last },
        );
      }
      const sideTables = (!skipSideTablesDecode && sideWords.length > 0) ? decodeOutputSideTables(sideWords) : null;
      return {
        status: 0,
        flags,
        timeMs,
        rows,
        sideTablesWords: sideWords,
        sideTables,
        metadata,
        lastStatus: last,
      };
    },
    dispose() {
      if (disposed) return false;
      const status = callExportFn(fns.sessionFree, exportsObj, [handle], 'air_anim_session_free', 'dispose session');
      if (status !== 0) throw statusError('dispose session', status);
      disposed = true;
      handle = 0;
      return true;
    },
  };
  return session;
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

const ANIM_KERNEL_ADAPTERS = new WeakSet();

export function isAnimKernelAdapter(value) {
  return isObjectLike(value) && ANIM_KERNEL_ADAPTERS.has(value);
}

function runAnimV2Probe(binding) {
  const { exports: exportsObj, fns } = binding;
  const handle = callExportFn(fns.sessionNew, exportsObj, [], 'air_anim_session_new', 'probe anim-v2');
  if (handle === 0) {
    throw adapterError(
      'anim-kernel: air_anim_session_new() returned 0 while probing anim-v2 support (session allocation failed)',
      ANIM_KERNEL_ERROR.SESSION_ALLOC_FAILED,
      { namespace: ANIM_KERNEL_NAMESPACE, exportName: 'air_anim_session_new' },
    );
  }
  let status;
  try {
    status = callExportFn(
      fns.sample,
      exportsObj,
      [handle, 0, 0, 0, 0, 0, ANIM_KERNEL_ANIM_V2_PROBE_FLAGS],
      'air_anim_sample',
      'probe anim-v2',
    );
  } finally {
    try {
      callExportFn(fns.sessionFree, exportsObj, [handle], 'air_anim_session_free', 'probe anim-v2');
    } catch {
      // best-effort release of the probe session
    }
  }
  if (status === ANIM_KERNEL_STATUS.SIDE_TABLES_NOT_SET) {
    return Object.freeze({ supported: true, status, flags: ANIM_KERNEL_ANIM_V2_PROBE_FLAGS });
  }
  if (status === ANIM_KERNEL_STATUS.INVALID_ARGUMENT) {
    return Object.freeze({ supported: false, status, flags: ANIM_KERNEL_ANIM_V2_PROBE_FLAGS });
  }
  throw adapterError(
    `anim-kernel: anim-v2 probe air_anim_sample(flags=${ANIM_KERNEL_ANIM_V2_PROBE_FLAGS}) returned unexpected status ${status} (expected 3 accepted or 2 rejected)`,
    ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
    { namespace: ANIM_KERNEL_NAMESPACE, exportName: 'air_anim_sample', operation: 'probe anim-v2', status },
  );
}

/**
 * Feature-probe a unified-core source (or adapter) for the opt-in `anim-v2`
 * extension: runs `air_anim_sample(handle, 0, 0, 0, 0, 0, 8)` on a fresh
 * session (no side tables) where an `anim-v2` core returns status 3
 * (`SIDE_TABLES_NOT_SET`, flags accepted) and a default core returns status 2
 * (`INVALID_ARGUMENT`, flags rejected). Returns `{ supported, status, flags }`.
 */
export function probeAnimV2Support(options) {
  const adapter = resolveAnimKernelAdapter(options);
  if (adapter === null) {
    throw invalidSourceError('probeAnimV2Support requires a unified-core source');
  }
  return Object.freeze({
    supported: adapter.animV2Supported === true,
    status: adapter.animV2ProbeStatus,
    flags: ANIM_KERNEL_ANIM_V2_PROBE_FLAGS,
  });
}

function buildAdapter(binding) {
  const { memory } = binding;
  const probe = runAnimV2Probe(binding);
  const animV2Supported = probe.supported === true;
  const adapter = {
    schema: ANIM_KERNEL_ADAPTER_SCHEMA,
    namespace: ANIM_KERNEL_NAMESPACE,
    abiVersion: binding.namespaceAbiVersion,
    coreAbiVersion: binding.coreAbiVersion,
    capabilityBit: ANIM_KERNEL_CAPABILITY,
    capabilities: binding.capabilities,
    animV2Supported,
    animV2ProbeStatus: probe.status,
    memory,
    createSession() {
      return createSessionObject(binding, animV2Supported);
    },
    sampleOnce(input = {}) {
      if (!isObjectLike(input) || Array.isArray(input)) {
        throw invalidInputError('sampleOnce input must be an object');
      }
      const session = createSessionObject(binding, animV2Supported);
      try {
        const ust1 = readPropValue(input, 'ust1');
        if (ust1 !== undefined && ust1 !== null) session.setSideTables(ust1);
        const keyframes = readPropValue(input, 'keyframes');
        if (keyframes !== undefined && keyframes !== null) session.setKeyframes(keyframes);
        return session.sample({
          timeMs: readPropValue(input, 'timeMs'),
          styleRows: readPropValue(input, 'styleRows'),
          nodeRows: readPropValue(input, 'nodeRows'),
          flags: readPropValue(input, 'flags'),
          context: readPropValue(input, 'context'),
          metadata: readPropValue(input, 'metadata'),
        });
      } finally {
        session.dispose();
      }
    },
    hasCapability() {
      return true;
    },
    report() {
      return Object.freeze({
        schema: ANIM_KERNEL_ADAPTER_SCHEMA,
        namespace: ANIM_KERNEL_NAMESPACE,
        abiVersion: binding.namespaceAbiVersion,
        coreAbiVersion: binding.coreAbiVersion,
        capabilities: binding.capabilities,
        capabilityBit: ANIM_KERNEL_CAPABILITY,
        animV2Supported,
        animV2ProbeStatus: probe.status,
        memoryByteLength: memory.buffer.byteLength,
      });
    },
  };
  ANIM_KERNEL_ADAPTERS.add(adapter);
  return Object.freeze(adapter);
}

export function createAnimKernelAdapter(options) {
  const resolved = resolveAnimKernelAdapter(options);
  if (resolved === null) {
    throw invalidSourceError('createAnimKernelAdapter requires a unified-core source');
  }
  return resolved;
}

export function resolveAnimKernelAdapter(options) {
  if (options === undefined || options === null) return null;
  if (isAnimKernelAdapter(options)) return options;
  const core = extractCore(options);
  if (core === null) {
    throw invalidSourceError(
      'no unified-core source supplied (expected core/unifiedCore/exports+memory/bootstrap/wasmBytes)',
    );
  }
  if (isAnimKernelAdapter(core)) return core;
  return buildAdapter(validateAnimKernelCore(core));
}

// ---------------------------------------------------------------------------
// Adapter-backed transition registry
// ---------------------------------------------------------------------------

function cloneComputedSnapshot(computed) {
  if (!isObjectLike(computed)) return null;
  const cloneArray = (value, n, fallback) => {
    if (!Array.isArray(value)) return fallback.slice();
    const out = fallback.slice();
    for (let i = 0; i < n; i += 1) {
      const num = Number(value[i]);
      if (Number.isFinite(num)) out[i] = num;
    }
    return out;
  };
  const shadowRaw = Array.isArray(computed.shadow) ? computed.shadow : [];
  return {
    opacity: clamp01(finiteOr(computed.opacity, 1)),
    transform: cloneArray(computed.transform, 6, [1, 0, 0, 1, 0, 0]),
    color: cloneArray(computed.color, 4, [0, 0, 0, 1]),
    bgColor: cloneArray(computed.bgColor, 4, [0, 0, 0, 0]),
    borderColor: cloneArray(computed.borderColor, 4, [0, 0, 0, 1]),
    borderWidth: Math.max(0, finiteOr(computed.borderWidth, 0)),
    borderStyle: Number.isFinite(Number(computed.borderStyle)) ? Math.trunc(Number(computed.borderStyle)) : 0,
    radius: cloneArray(computed.radius, 4, [0, 0, 0, 0]),
    visibility: Number.isFinite(Number(computed.visibility)) ? Math.trunc(Number(computed.visibility)) : 0,
    shadow: shadowRaw.map((layer) => {
      const color = cloneArray(layer && layer.color, 4, [0, 0, 0, 0]);
      return {
        x: finiteOr(layer && layer.x, 0),
        y: finiteOr(layer && layer.y, 0),
        blur: Math.max(0, finiteOr(layer && layer.blur, 0)),
        spread: finiteOr(layer && layer.spread, 0),
        color,
        inset: Boolean(layer && layer.inset === true),
      };
    }),
  };
}

const EASING_KEYWORD_CODES = Object.freeze({
  linear: 1,
  ease: 2,
  'ease-in': 3,
  'ease-out': 4,
  'ease-in-out': 5,
  'step-start': 6,
  'step-end': 7,
});

const STEPS_POSITION_CODES = Object.freeze({
  'jump-start': 1,
  'jump-end': 2,
  'jump-none': 3,
  'jump-both': 4,
  start: 5,
  end: 6,
});

const EASING_PARSE_SCRATCH = {
  easingKind: 1,
  easingKeyword: 1,
  bezierX1: 0,
  bezierY1: 0,
  bezierX2: 0,
  bezierY2: 0,
  stepsCount: 0,
  stepsPosition: 0,
};

function setLinearEasingFields(out) {
  out.easingKind = 1;
  out.easingKeyword = 1;
  out.bezierX1 = 0;
  out.bezierY1 = 0;
  out.bezierX2 = 0;
  out.bezierY2 = 0;
  out.stepsCount = 0;
  out.stepsPosition = 0;
  return out;
}

function parseTransitionEasingInto(timing, out) {
  const text = typeof timing === 'string' ? timing.trim() : '';
  if (text === '') return setLinearEasingFields(out);
  const low = text.toLowerCase();
  if (OWN.call(EASING_KEYWORD_CODES, low)) {
    out.easingKind = 1;
    out.easingKeyword = EASING_KEYWORD_CODES[low];
    out.bezierX1 = 0;
    out.bezierY1 = 0;
    out.bezierX2 = 0;
    out.bezierY2 = 0;
    out.stepsCount = 0;
    out.stepsPosition = 0;
    return out;
  }
  const bezierMatch = /^cubic-bezier\(([^)]*)\)$/i.exec(text);
  if (bezierMatch) {
    const inner = bezierMatch[1];
    const p1 = inner.indexOf(',');
    const p2 = p1 < 0 ? -1 : inner.indexOf(',', p1 + 1);
    const p3 = p2 < 0 ? -1 : inner.indexOf(',', p2 + 1);
    if (p1 < 0 || p2 < 0 || p3 < 0 || inner.indexOf(',', p3 + 1) >= 0) return setLinearEasingFields(out);
    const n0 = Number(inner.slice(0, p1).trim());
    const n1 = Number(inner.slice(p1 + 1, p2).trim());
    const n2 = Number(inner.slice(p2 + 1, p3).trim());
    const n3 = Number(inner.slice(p3 + 1).trim());
    if (!Number.isFinite(n0) || !Number.isFinite(n1) || !Number.isFinite(n2) || !Number.isFinite(n3)) return setLinearEasingFields(out);
    if (n0 < 0 || n0 > 1 || n2 < 0 || n2 > 1) return setLinearEasingFields(out);
    out.easingKind = 2;
    out.easingKeyword = 0;
    out.bezierX1 = Math.fround(n0);
    out.bezierY1 = Math.fround(n1);
    out.bezierX2 = Math.fround(n2);
    out.bezierY2 = Math.fround(n3);
    out.stepsCount = 0;
    out.stepsPosition = 0;
    return out;
  }
  const stepsMatch = /^steps\(([^)]*)\)$/i.exec(text);
  if (stepsMatch) {
    const inner = stepsMatch[1];
    const comma = inner.indexOf(',');
    const count = Number(comma < 0 ? inner.trim() : inner.slice(0, comma).trim());
    if (!Number.isInteger(count) || count < 1) return setLinearEasingFields(out);
    const posToken = (comma < 0 ? 'end' : inner.slice(comma + 1).trim()).toLowerCase();
    const stepsPosition = STEPS_POSITION_CODES[posToken];
    if (stepsPosition === undefined) return setLinearEasingFields(out);
    if (stepsPosition === 3 && count < 2) return setLinearEasingFields(out);
    out.easingKind = 3;
    out.easingKeyword = 0;
    out.bezierX1 = 0;
    out.bezierY1 = 0;
    out.bezierX2 = 0;
    out.bezierY2 = 0;
    out.stepsCount = count;
    out.stepsPosition = stepsPosition;
    return out;
  }
  return setLinearEasingFields(out);
}

const ANIMATION_DIRECTION_CODES = Object.freeze({
  normal: SIDE_V2_ANIMATION_DIRECTION.normal,
  reverse: SIDE_V2_ANIMATION_DIRECTION.reverse,
  alternate: SIDE_V2_ANIMATION_DIRECTION.alternate,
  'alternate-reverse': SIDE_V2_ANIMATION_DIRECTION.alternateReverse,
});

const ANIMATION_FILL_MODE_CODES = Object.freeze({
  none: SIDE_V2_FILL_MODE.none,
  forwards: SIDE_V2_FILL_MODE.forwards,
  backwards: SIDE_V2_FILL_MODE.backwards,
  both: SIDE_V2_FILL_MODE.both,
});

const ANIMATION_PLAY_STATE_CODES = Object.freeze({
  running: SIDE_V2_PLAY_STATE.running,
  paused: SIDE_V2_PLAY_STATE.paused,
});

function keywordCode(raw, table) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') return undefined;
  return table[raw.trim().toLowerCase()];
}

function animationRecordEntry(record, internString) {
  if (!isObjectLike(record) || Array.isArray(record)) return null;
  const nameRaw = readPropValue(record, 'name');
  let keyframesRef = 0;
  if (typeof nameRaw === 'string') {
    const trimmed = nameRaw.trim();
    if (trimmed !== '' && trimmed.toLowerCase() !== 'none') keyframesRef = internString(trimmed);
  } else if (nameRaw !== undefined && nameRaw !== null) {
    return null;
  }
  const durationProp = readPropValue(record, 'duration');
  const delayProp = readPropValue(record, 'delay');
  const durationRaw = Number(durationProp === undefined ? 0 : durationProp);
  const delayRaw = Number(delayProp === undefined ? 0 : delayProp);
  if (!Number.isFinite(durationRaw) || durationRaw < 0 || !Number.isFinite(delayRaw)) return null;
  const iterationRaw = readPropValue(record, 'iterationCount');
  let iterationKind = SIDE_V2_ITERATION_KIND.finite;
  let iterationCount = 1;
  if (typeof iterationRaw === 'string' && iterationRaw.trim().toLowerCase() === 'infinite') {
    iterationKind = SIDE_V2_ITERATION_KIND.infinite;
    iterationCount = 0;
  } else if (iterationRaw === undefined || iterationRaw === null) {
    iterationCount = 1;
  } else {
    const n = Number(iterationRaw);
    if (!Number.isFinite(n) || !(n > 0)) return null;
    iterationCount = Math.fround(n);
  }
  const direction = keywordCode(readPropValue(record, 'direction'), ANIMATION_DIRECTION_CODES)
    ?? SIDE_V2_ANIMATION_DIRECTION.normal;
  const fillMode = keywordCode(readPropValue(record, 'fillMode'), ANIMATION_FILL_MODE_CODES)
    ?? SIDE_V2_FILL_MODE.none;
  const playState = keywordCode(readPropValue(record, 'playState'), ANIMATION_PLAY_STATE_CODES)
    ?? SIDE_V2_PLAY_STATE.running;
  const timingRaw = readPropValue(record, 'timingFunction');
  const trimmedTiming = typeof timingRaw === 'string' ? timingRaw.trim() : '';
  const timing = trimmedTiming !== '' ? trimmedTiming : 'ease';
  const easing = parseTransitionEasingInto(timing, EASING_PARSE_SCRATCH);
  return {
    entryKind: SIDE_V2_ANIMATION_ENTRY_KIND.animation,
    keyframesRef,
    propertyId: 0,
    duration: Math.fround(durationRaw),
    delay: Math.fround(delayRaw),
    easingKind: easing.easingKind,
    easingKeyword: easing.easingKeyword,
    bezierX1: easing.bezierX1,
    bezierY1: easing.bezierY1,
    bezierX2: easing.bezierX2,
    bezierY2: easing.bezierY2,
    stepsCount: easing.stepsCount,
    stepsPosition: easing.stepsPosition,
    iterationKind,
    iterationCount,
    direction,
    fillMode,
    playState,
    easingStops: [],
  };
}

function transitionRecordEntry(record, internString) {
  if (!isObjectLike(record) || Array.isArray(record)) return null;
  const rawProperty = readPropValue(record, 'property');
  const propertyRaw = rawProperty === undefined || rawProperty === null ? 'all' : rawProperty;
  if (typeof propertyRaw !== 'string') return null;
  const property = propertyRaw.trim();
  if (property === '') return null;
  const propertyKey = property.toLowerCase();
  if (propertyKey === 'none') return null;
  const durationRaw = Number(readPropValue(record, 'duration') === undefined ? 0 : readPropValue(record, 'duration'));
  const delayRaw = Number(readPropValue(record, 'delay') === undefined ? 0 : readPropValue(record, 'delay'));
  if (!Number.isFinite(durationRaw) || durationRaw < 0 || !Number.isFinite(delayRaw)) return null;
  const timingRaw = readPropValue(record, 'timingFunction');
  const timing = typeof timingRaw === 'string' && timingRaw.trim() ? timingRaw.trim() : 'ease';
  const easing = parseTransitionEasingInto(timing, EASING_PARSE_SCRATCH);
  return {
    entryKind: SIDE_V2_ANIMATION_ENTRY_KIND.transition,
    keyframesRef: 0,
    propertyId: internString(propertyKey),
    duration: Math.fround(durationRaw > 0 ? durationRaw : 0),
    delay: Math.fround(delayRaw),
    easingKind: easing.easingKind,
    easingKeyword: easing.easingKeyword,
    bezierX1: easing.bezierX1,
    bezierY1: easing.bezierY1,
    bezierX2: easing.bezierX2,
    bezierY2: easing.bezierY2,
    stepsCount: easing.stepsCount,
    stepsPosition: easing.stepsPosition,
    iterationKind: SIDE_V2_ITERATION_KIND.unset,
    iterationCount: 0,
    direction: SIDE_V2_ANIMATION_DIRECTION.unset,
    fillMode: SIDE_V2_FILL_MODE.unset,
    playState: SIDE_V2_PLAY_STATE.unset,
    easingStops: [],
  };
}

/**
 * Synthesize one UST1 `animations` side-table row from structured animation /
 * transition records (the `v2AnimationStyleFromRow` / resolver
 * `getAnimationStyle()` shape: `{ animations?: [...], transitions?: [...] }`).
 * Animation entries (kind 1) are emitted first in record order, then
 * transition entries (kind 2); `internString(text)` returns a 1-based UST1
 * string-pool id for keyframe names and transition properties. Returns
 * `{ entries }` or null when no valid record produces an entry. Malformed
 * records are skipped (matching the JS path's record resolution), never
 * coerced into a partial row.
 */
export function buildAnimationsRowEntries(animationStyle, internString) {
  if (!isObjectLike(animationStyle) || Array.isArray(animationStyle)) return null;
  if (typeof internString !== 'function') {
    throw invalidInputError('buildAnimationsRowEntries requires an internString(text) function');
  }
  const entries = [];
  const animationsRaw = readPropValue(animationStyle, 'animations');
  if (animationsRaw !== null && animationsRaw !== undefined) {
    if (Array.isArray(animationsRaw)) {
      for (let i = 0; i < animationsRaw.length; i += 1) {
        const entry = animationRecordEntry(animationsRaw[i], internString);
        if (entry !== null) entries.push(entry);
      }
    } else {
      const entry = animationRecordEntry(animationsRaw, internString);
      if (entry !== null) entries.push(entry);
    }
  }
  const transitionsRaw = readPropValue(animationStyle, 'transitions');
  if (transitionsRaw !== null && transitionsRaw !== undefined) {
    if (Array.isArray(transitionsRaw)) {
      for (let i = 0; i < transitionsRaw.length; i += 1) {
        const entry = transitionRecordEntry(transitionsRaw[i], internString);
        if (entry !== null) entries.push(entry);
      }
    } else {
      const entry = transitionRecordEntry(transitionsRaw, internString);
      if (entry !== null) entries.push(entry);
    }
  }
  if (entries.length === 0) return null;
  return { entries };
}

function unsetLengthToken() {
  return { unit: 0, value: 0, pxTerm: 0 };
}

function buildTransitionInputs(computedInput, transitionRecords) {
  const computed = cloneComputedSnapshot(computedInput);
  const row = new Uint32Array(STYLE_RECORD_V2_STRIDE_WORDS);
  row[0] = 0;
  row[WORD_OPACITY_KIND] = 1;
  row[WORD_OPACITY_VALUE] = f32Bits(computed.opacity);
  for (let i = 0; i < 4; i += 1) {
    if (computed.borderWidth > 0) {
      row[WORD_BORDER_TOP_WIDTH_UNIT + i * 2] = 1;
      row[WORD_BORDER_TOP_WIDTH_VALUE + i * 2] = f32Bits(computed.borderWidth);
    }
  }
  const borderStyle = computed.borderStyle;
  if (!Number.isInteger(borderStyle) || borderStyle < 0 || borderStyle > 3) {
    throw invalidInputError(`transition computed.borderStyle must be 0..3, got ${describeValue(computedInput.borderStyle)}`);
  }
  row[WORD_BORDER_STYLE] = borderStyle;
  const visibility = computed.visibility;
  if (!Number.isInteger(visibility) || visibility < 0 || visibility > 2) {
    throw invalidInputError(`transition computed.visibility must be 0..2, got ${describeValue(computedInput.visibility)}`);
  }
  row[WORD_VISIBILITY] = visibility;
  for (let i = 0; i < 4; i += 1) {
    row[WORD_BG_COLOR_R + i] = f32Bits(clamp01(computed.bgColor[i]));
    row[WORD_COLOR_R + i] = f32Bits(clamp01(computed.color[i]));
    row[WORD_BORDER_COLOR_R + i] = f32Bits(clamp01(computed.borderColor[i]));
    row[WORD_RADIUS_TL + i] = f32Bits(Math.max(0, computed.radius[i]));
  }
  const tables = createSideTables();
  tables.transforms = [{
    matrix: computed.transform.map((v) => Math.fround(v)),
    originX: unsetLengthToken(),
    originY: unsetLengthToken(),
    originZ: unsetLengthToken(),
    translatePercentX: 0,
    translatePercentY: 0,
    translatePercentCrossX: 0,
    translatePercentCrossY: 0,
    perspective: unsetLengthToken(),
  }];
  row[WORD_TRANSFORM_REF] = 1;
  if (computed.shadow.length > 0) {
    tables.shadows = [{
      target: 1,
      boxLayers: 0,
      textLayers: 0,
      layers: computed.shadow.map((layer) => ({
        offsetX: Math.fround(layer.x),
        offsetY: Math.fround(layer.y),
        blur: Math.fround(Math.max(0, layer.blur)),
        spread: Math.fround(layer.spread),
        color: layer.color.map((c) => Math.fround(clamp01(c))),
        inset: layer.inset === true,
      })),
    }];
    row[WORD_SHADOW_REF] = 1;
  }
  const strings = [];
  const stringIds = new Map();
  const intern = (text) => {
    const existing = stringIds.get(text);
    if (existing !== undefined) return existing;
    strings.push(text);
    stringIds.set(text, strings.length);
    return strings.length;
  };
  const entries = [];
  const records = Array.isArray(transitionRecords) ? transitionRecords : [];
  for (const record of records) {
    const entry = transitionRecordEntry(record, intern);
    if (entry !== null) entries.push(entry);
  }
  if (entries.length > 0) {
    tables.animations = [{ entries }];
    row[WORD_ANIMATIONS_REF] = 1;
  }
  // The transition side tables carry the transform matrix / shadow layers in
  // `tables.transforms` / `tables.shadows` (the synthetic row always points at
  // ref 1), so the signature must cover the whole table content: a
  // transform-only or box-shadow-only change leaves every row word identical.
  const signature = `${Array.from(row).join(',')}|${strings.join('\u0001')}|${JSON.stringify(entries)}|${JSON.stringify(tables)}`;
  return { row, tables, strings, signature };
}

function cloneTrackValue(value) {
  if (Array.isArray(value)) {
    return value.map((item) => (isObjectLike(item) && !Array.isArray(item)
      ? { ...item, color: Array.isArray(item.color) ? item.color.slice() : item.color }
      : item));
  }
  return value;
}

function cloneTrackSnapshot(track) {
  return {
    kind: track.kind,
    property: track.property,
    from: cloneTrackValue(track.from),
    to: cloneTrackValue(track.to),
    startTimeMs: track.startTimeMs,
    durationMs: track.durationMs,
    delayMs: track.delayMs,
    easing: { ...track.easing },
    timingFunction: track.timingFunction,
    recordWords: track.recordWords,
  };
}

function createTransitionEntryState(adapter) {
  return {
    session: adapter.createSession(),
    signature: null,
    decodedTables: null,
    computed: null,
    tracks: [],
  };
}

function transitionResult(overrides, trackCount) {
  return {
    overrides,
    runningCount: trackCount > 0 ? 1 : 0,
    trackCount,
    startedCount: 0,
    retargetedCount: 0,
    settledCount: 0,
  };
}

const EMPTY_TRANSITION_RESULT = Object.freeze({
  overrides: null,
  runningCount: 0,
  trackCount: 0,
  startedCount: 0,
  retargetedCount: 0,
  settledCount: 0,
});

/**
 * Create an adapter-backed CSS transition registry. Options:
 *   - any `createAnimKernelAdapter` source (`core`/`unifiedCore`/`exports`+
 *     `memory`/`bootstrap`/`wasmBytes`) binds a core eagerly (fail-closed);
 *   - `resolveAdapter` — zero-argument function returning an adapter (or
 *     core source) resolved lazily on `advance()` when no explicit core was
 *     bound; every `advance({ animKernelAdapter })` input may also inject
 *     the adapter for that call (the plan builder passes its resolved
 *     adapter).
 * Without a resolvable core, `advance()` returns the inert empty result
 * (no overrides, zero counters, no state) so plans stay static; the JS
 * sampler is never used as a production fallback. An injected core source
 * that lacks `CAP_ANIM` fails closed (`CAPABILITY_MISSING`).
 */
export function createAnimTransitionRegistry(options = {}) {
  if (options === undefined || options === null) options = {};
  if (!isObjectLike(options) || Array.isArray(options)) {
    throw invalidInputError('transition registry options must be an object');
  }
  let boundAdapter = null;
  const resolveAdapterOption = readProp(options, 'resolveAdapter');
  if (resolveAdapterOption.ok && resolveAdapterOption.value !== undefined && resolveAdapterOption.value !== null) {
    if (typeof resolveAdapterOption.value !== 'function') {
      throw invalidInputError('transition registry resolveAdapter must be a function');
    }
  }
  const resolveAdapterFn = resolveAdapterOption.ok && typeof resolveAdapterOption.value === 'function'
    ? resolveAdapterOption.value
    : null;
  for (const key of ['adapter', 'core', 'unifiedCore', 'animCore', 'exports', 'wasmExports', 'bootstrap', 'wasmBytes', 'wasmModule']) {
    if (!OWN.call(options, key)) continue;
    if (options[key] === undefined || options[key] === null) continue;
    boundAdapter = resolveAnimKernelAdapter({ [key]: options[key] });
    if (boundAdapter !== null) break;
  }
  const entries = new Map();

  const resolveCallAdapter = (input) => {
    if (isAnimKernelAdapter(input)) return input;
    if (isObjectLike(input) && input.animKernelAdapter !== undefined && input.animKernelAdapter !== null) {
      return resolveAnimKernelAdapter(input.animKernelAdapter);
    }
    if (boundAdapter !== null) return boundAdapter;
    if (resolveAdapterFn !== null) {
      const resolved = resolveAdapterFn();
      if (resolved === null || resolved === undefined) return null;
      return resolveAnimKernelAdapter(resolved);
    }
    return null;
  };

  function advance(input = {}) {
    const node = isObjectLike(input) ? input.node : null;
    const computed = isObjectLike(input) ? input.computed : null;
    const timeMs = Number(isObjectLike(input) ? input.timeMs : NaN);
    if (!isObjectLike(input) || !isObjectLike(node) || Array.isArray(node) || !isObjectLike(computed) || !Number.isFinite(timeMs)) {
      return { ...EMPTY_TRANSITION_RESULT };
    }
    const origin = Number.isFinite(Number(input.startMs)) ? Number(input.startMs) : 0;
    const nowMs = timeMs - origin;
    const pseudoKey = typeof input.pseudo === 'string' && input.pseudo.length > 0 ? input.pseudo : '';
    const adapter = resolveCallAdapter(input);
    if (adapter === null) return { ...EMPTY_TRANSITION_RESULT };
    let byPseudo = entries.get(node);
    if (!byPseudo) {
      byPseudo = new Map();
      entries.set(node, byPseudo);
    }
    let entry = byPseudo.get(pseudoKey);
    if (!entry) {
      entry = createTransitionEntryState(adapter);
      byPseudo.set(pseudoKey, entry);
    }
    const transitionRecords = Array.isArray(input.transitionRecords) ? input.transitionRecords : null;
    const { row, tables, strings, signature } = buildTransitionInputs(computed, transitionRecords);
    if (entry.signature !== signature) {
      const words = encodeResolvedUst1Words(tables, strings);
      entry.session.setSideTables(words);
      entry.signature = signature;
      entry.decodedTables = { tables, strings };
    }
    const animV2 = adapter.animV2Supported === true;
    const res = entry.session.sample({
      timeMs: nowMs,
      styleRows: [row],
      nodeRows: [{ nodeId: 1, styleRow: 0, pseudo: 0 }],
      flags: animV2
        ? (ANIM_KERNEL_SAMPLE_FLAGS.TRANSITIONS | ANIM_KERNEL_SAMPLE_FLAGS.METADATA)
        : ANIM_KERNEL_SAMPLE_FLAGS.TRANSITIONS,
    });
    entry.computed = cloneComputedSnapshot(computed);
    let nodeMeta = null;
    if (animV2) {
      const metadata = res.metadata;
      if (!metadata || !Array.isArray(metadata.nodes) || metadata.nodes.length !== 1
        || metadata.nodes[0].nodeId !== 1 || metadata.nodes[0].pseudo !== 0) {
        throw adapterError(
          'anim-kernel: malformed output: ANM1 metadata missing or not for the sampled registry node (nodeId 1, pseudo 0)',
          ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
          { namespace: ANIM_KERNEL_NAMESPACE, operation: 'transition_registry' },
        );
      }
      nodeMeta = metadata.nodes[0];
    }
    const outTables = res.sideTables ? res.sideTables.tables : entry.decodedTables;
    const rowOverrides = decodeRowOverrides(row, res.rows[0], outTables, nodeMeta ? nodeMeta.overrideMask : undefined);
    let overrides = null;
    if (rowOverrides) {
      overrides = {};
      if (rowOverrides.opacity !== undefined) overrides.opacity = rowOverrides.opacity;
      if (rowOverrides.transform !== undefined) overrides.transform = rowOverrides.transform;
      if (rowOverrides.color !== undefined) overrides.color = rowOverrides.color;
      if (rowOverrides.bgColor !== undefined) overrides.bgColor = rowOverrides.bgColor;
      if (rowOverrides.borderColor !== undefined) overrides.borderColor = rowOverrides.borderColor;
      if (rowOverrides.borderWidth !== undefined) overrides.borderWidth = rowOverrides.borderWidth;
      if (rowOverrides.borderStyle !== undefined) overrides.borderStyle = rowOverrides.borderStyle;
      if (rowOverrides.radius !== undefined) overrides.radius = rowOverrides.radius;
      if (rowOverrides.visibility !== undefined) overrides.visibility = rowOverrides.visibility;
      if (rowOverrides.shadowRef !== undefined) {
        overrides.shadow = rowOverrides.shadowRef.map((layer) => ({ ...layer, color: layer.color.slice() }));
      }
      if (Object.keys(overrides).length === 0) overrides = null;
    }
    if (nodeMeta) {
      entry.tracks = nodeMeta.tracks.map(cloneTrackSnapshot);
      return {
        overrides,
        runningCount: nodeMeta.runningCount,
        trackCount: nodeMeta.trackCount,
        startedCount: nodeMeta.startedCount,
        retargetedCount: nodeMeta.retargetedCount,
        settledCount: nodeMeta.settledCount,
      };
    }
    entry.tracks = [];
    const trackCount = overrides ? Object.keys(overrides).length : 0;
    return transitionResult(overrides, trackCount);
  }

  function inspect(node, pseudo) {
    if (!isObjectLike(node)) return null;
    const byPseudo = entries.get(node);
    if (!byPseudo) return null;
    const pseudoKey = typeof pseudo === 'string' && pseudo.length > 0 ? pseudo : '';
    const entry = byPseudo.get(pseudoKey);
    if (!entry) return null;
    return {
      computed: entry.computed ? cloneComputedSnapshot(entry.computed) : null,
      tracks: Array.isArray(entry.tracks) ? entry.tracks.map(cloneTrackSnapshot) : [],
    };
  }

  function pruneUnvisited(seen) {
    let seenSet = null;
    if (seen instanceof Set) seenSet = seen;
    else if (seen instanceof Map) seenSet = new Set(seen.keys());
    else if (Array.isArray(seen)) seenSet = new Set(seen);
    else if (seen && typeof seen[Symbol.iterator] === 'function') {
      try {
        seenSet = new Set(seen);
      } catch {
        return 0;
      }
    }
    if (!seenSet) return 0;
    let removed = 0;
    for (const [node, byPseudo] of entries) {
      if (seenSet.has(node)) continue;
      for (const entry of byPseudo.values()) {
        removed += 1;
        try {
          entry.session.dispose();
        } catch {
          // best-effort release; the handle is already gone from the map
        }
      }
      entries.delete(node);
    }
    return removed;
  }

  function clear() {
    for (const byPseudo of entries.values()) {
      for (const entry of byPseudo.values()) {
        try {
          entry.session.dispose();
        } catch {
          // best-effort release
        }
      }
    }
    entries.clear();
  }

  function dispose() {
    clear();
  }

  const registry = {
    advance,
    inspect,
    pruneUnvisited,
    clear,
    dispose,
    get size() {
      let count = 0;
      for (const byPseudo of entries.values()) count += byPseudo.size;
      return count;
    },
  };
  return registry;
}

function encodeResolvedUst1Words(tables, strings) {
  let bytes;
  try {
    bytes = encodeUst1({ tables, strings, styleCount: 0 }, { canonical: false });
  } catch (error) {
    throw adapterError(
      `anim-kernel: transition input UST1 encode failed: ${errorText(error)}`,
      ANIM_KERNEL_ERROR.INVALID_SIDE_TABLES,
      { namespace: ANIM_KERNEL_NAMESPACE, cause: error },
    );
  }
  return bytesToWordsLittleEndian(bytes, 'transition input UST1');
}

export default createAnimKernelAdapter;
