/**
 * Production adapter for the unified persistent core animation/transition
 * namespace (`air_anim_*`, core ABI v2/v3, `CAP_ANIM = 0x400`, namespace ABI 1).
 *
 * The adapter owns every host-side rule for the namespace and performs no
 * wasm loading of its own: a host injects an already-loaded unified core
 * handle (`{ exports, memory, capabilities }` from
 * `src/air-kernel-core/core-loader.mjs` / `core-bootstrap.mjs`), an explicit
 * exports table plus memory, a bootstrap binding, or raw wasm bytes/module
 * resolved through the existing `loadCoreWasm` helper (the loader probes the
 * core ABI v3 profile first, then v2, so both artifacts load).
 *
 * Fail-closed validation (`createAnimKernelAdapter` / `resolveAnimKernelAdapter`):
 *   - the unified-core probes `air_core_abi_version()` (supported core ABI
 *     versions 2 and 3; current 3, `CORE_ABI_VERSION_V3`) and
 *     `air_core_capabilities()` must be present and callable;
 *   - the capability mask is validated with `capability-router.mjs`
 *     (`validateCapabilities(..., { abi: coreAbiVersion })`: reserved bit 0
 *     clear, no bits outside the per-ABI known mask: v2 `0xffe` / v3
 *     `0x1ffe` incl. `CAP_ARENA_HANDOFF 0x1000`); a wrapper-supplied mask
 *     must agree with the probe;
 *   - `canUseCore(mask, 'anim', { abi: coreAbiVersion })` must be true: a
 *     core without `CAP_ANIM` (0x400) throws `CAPABILITY_MISSING`
 *     (fail-closed); a core ABI v1 core (no `air_anim_*` namespace) is
 *     rejected as `CORE_ABI_VERSION_MISMATCH`;
 *   - all 12 `air_anim_*` exports (the `core-loader` anim export table, shared
 *     by ABI v2 and v3) must be callable and `air_anim_abi_version()` must
 *     be 1;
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
 *   - `decodeRowOverrides(inputRow, outputRow, tables)` diffs an output row
 *     against its input row and returns the override object in the shape the
 *     production sampler returns (`opacity`, `transform`, colors,
 *     `borderWidths`/`borderWidth`, `borderStyle`, `radius`, `visibility`,
 *     `shadowRef`, `textShadowRef`), resolving transform/shadow refs through
 *     the decoded output UST1 tables; malformed output rows throw
 *     `MALFORMED_OUTPUT`;
 *   - `decodeSampleRowFields(row, tables)` decodes the full sampled paint
 *     fields (used by parity tests and the transition registry);
 *   - `decodeOutputSideTables(words)` decodes the output UST1 stream.
 *
 * `createAnimTransitionRegistry(options)` returns an adapter-backed
 * transition registry with the production registry surface (`advance`,
 * `inspect`, `pruneUnvisited`, `clear`, `size`): per element/pseudo entry the
 * kernel session holds the persistent registry, the static computed paint is
 * packed into a synthetic StyleRecord v2 row, transition records are packed
 * into a UST1 `animations` row, and `air_anim_sample` (flags bit1) produces
 * the interpolated row. The kernel ABI does not expose started/retargeted/
 * settled counters, so `advance()` reports `trackCount` (active override
 * kinds) and `runningCount` and zeroes for those three counters.
 *
 * Pure JS + WebAssembly only: no host module imports, no host globals, no
 * dynamic code generation, LF endings. Safe for Node, browser and WeChat
 * mini-game bundles.
 */

import {
  CORE_CAP_V2,
  CORE_CAP_V3,
  CORE_KNOWN_MASK_V2,
  CORE_KNOWN_MASK_V3,
  canUseCore,
  validateCapabilities,
  CapabilityRouterError,
} from '../air-kernel-core/capability-router.mjs';
import {
  CORE_ABI_VERSION_V2,
  CORE_ABI_VERSION_V3,
  CORE_NAMESPACE_EXPORTS_V3,
  CORE_MEMORY_EXPORT,
  loadCoreWasm,
} from '../air-kernel-core/core-loader.mjs';
import {
  encodeUst1,
  decodeUst1,
  asv2ToUst1,
} from '../air-contracts/ust1-codec.mjs';
import {
  createSideTables,
  SIDE_TABLE_KIND,
} from '../air-contracts/style-side-tables-core.mjs';
import {
  STYLE_RECORD_V2_STRIDE_WORDS,
} from '../air-contracts/style-record-v2.mjs';
import {
  STYLE_V2_PAINT_WORD,
  getStyleRecordV2Interner,
} from '../air-style/style-record-v2-emit.mjs';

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
// M270: core ABI v3 is the current unified core (caps 0x1ffe, CAP_ARENA_HANDOFF
// 0x1000); ABI v2 handles (caps 0xffe) stay accepted with their per-ABI known
// mask. ABI v1 cores never carried the `air_anim_*` namespace and stay
// rejected as CORE_ABI_VERSION_MISMATCH.
export const ANIM_KERNEL_CORE_ABI_VERSION = CORE_ABI_VERSION_V3;
export const ANIM_KERNEL_SUPPORTED_CORE_ABI_VERSIONS = Object.freeze([
  CORE_ABI_VERSION_V2,
  CORE_ABI_VERSION_V3,
]);
export const ANIM_KERNEL_CAPABILITY = CORE_CAP_V3.ANIM;
export const ANIM_KERNEL_KNOWN_CAPABILITIES = CORE_KNOWN_MASK_V3;
export const ANIM_KERNEL_KNOWN_CAPABILITIES_BY_ABI = Object.freeze({
  [CORE_ABI_VERSION_V2]: CORE_KNOWN_MASK_V2,
  [CORE_ABI_VERSION_V3]: CORE_KNOWN_MASK_V3,
});
export const ANIM_KERNEL_REQUIRED_EXPORTS = CORE_NAMESPACE_EXPORTS_V3.anim;
export const ANIM_KERNEL_STYLE_STRIDE_WORDS = STYLE_RECORD_V2_STRIDE_WORDS;
export const ANIM_KERNEL_NODE_STRIDE_WORDS = 8;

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
  const out = new Uint32Array(view.byteLength / 4);
  for (let i = 0; i < out.length; i += 1) {
    const base = i * 4;
    out[i] = (view[base] | (view[base + 1] << 8) | (view[base + 2] << 16) | (view[base + 3] << 24)) >>> 0;
  }
  return out;
}

function wordsToBytes(words) {
  const bytes = new Uint8Array(words.length * 4);
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i] >>> 0;
    const base = i * 4;
    bytes[base] = w & 0xff;
    bytes[base + 1] = (w >>> 8) & 0xff;
    bytes[base + 2] = (w >>> 16) & 0xff;
    bytes[base + 3] = (w >>> 24) & 0xff;
  }
  return bytes;
}

// ---------------------------------------------------------------------------
// Core validation
// ---------------------------------------------------------------------------

function readValidatedCapabilities(raw, source, abiVersion) {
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

  // Unified-core probes: supported ABI version (v2/v3) + capabilities
  // carrying CAP_ANIM (0x400) under that profile's known mask.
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
  // Try the current ABI v3 profile first, then v2: the loader validates each
  // artifact against one strict profile, and both v2 and v3 handles stay
  // accepted. ValidateAnimKernelCore re-validates the resulting handle.
  let lastError = null;
  for (const abi of [CORE_ABI_VERSION_V3, CORE_ABI_VERSION_V2]) {
    try {
      return loadCoreWasm({ ...loaderOptions, abi });
    } catch (error) {
      lastError = error;
    }
  }
  throw invalidSourceError(`${messagePrefix}: ${errorText(lastError)}`, { source: sourceKey, cause: lastError });
}

function extractCore(options) {
  if (options instanceof Uint8Array || options instanceof ArrayBuffer || ArrayBuffer.isView(options)) {
    return loadAnimCoreWasm({ wasmBytes: options }, 'wasmBytes', 'wasm bytes rejected by core loader');
  }
  if (!isObjectLike(options) || Array.isArray(options)) {
    throw invalidSourceError(`core source must be an object, got ${describeValue(options)}`);
  }
  if (OWN.call(options, 'adapter')) {
    const adapterVal = readProp(options, 'adapter').value;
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
    const value = readProp(options, key).value;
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
    const value = readProp(options, key).value;
    if (value === undefined || value === null) continue;
    const memory = OWN.call(options, 'memory') ? readProp(options, 'memory').value : undefined;
    const capabilities = OWN.call(options, 'capabilities') ? readProp(options, 'capabilities').value : undefined;
    return { exports: value, memory, capabilities };
  }
  for (const key of ['wasmBytes', 'coreWasmBytes', 'wasmModule']) {
    if (!OWN.call(options, key)) continue;
    const value = readProp(options, key).value;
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
    const nameRaw = readProp(block, 'name').value;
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
    const framesRaw = readProp(block, 'frames').value;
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
      const offset = Number(readProp(frame, 'offset').value);
      if (!Number.isFinite(offset) || offset < 0 || offset > 1) {
        throw adapterError(
          `anim-kernel: keyframe ${JSON.stringify(name)} frame ${j} offset must be finite in [0, 1]`,
          ANIM_KERNEL_ERROR.INVALID_KEYFRAMES,
          { index: i, label: name },
        );
      }
      const declarations = declarationsText(readProp(frame, 'declarations').value, `keyframe ${name} frame ${j}`);
      const timingRaw = readProp(frame, 'timingFunction').value;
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
  const stringWords = [];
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
  for (const bytes of poolEntries) {
    stringWords.push(bytes.length >>> 0);
    for (let i = 0; i < bytes.length; i += 4) {
      let word = 0;
      for (let j = 0; j < 4 && i + j < bytes.length; j += 1) word |= bytes[i + j] << (8 * j);
      stringWords.push(word >>> 0);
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
    for (let i = 0; i < 4; i += 1) out[pos + i] = row[i] >>> 0;
    pos += 4;
  }
  pos = stopOffset;
  for (const row of stopRows) {
    for (let i = 0; i < 4; i += 1) out[pos + i] = row[i] >>> 0;
    pos += 4;
  }
  for (let i = 0; i < stringWords.length; i += 1) out[poolOffset + i] = stringWords[i] >>> 0;
  return out;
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

function encodedUst1ToWords(bytes, label) {
  try {
    const decoded = decodeUst1(bytes);
    return { bytes, decoded };
  } catch (error) {
    throw adapterError(
      `anim-kernel: ${label} produced an invalid UST1 stream: ${errorText(error)}`,
      ANIM_KERNEL_ERROR.INVALID_SIDE_TABLES,
      { namespace: ANIM_KERNEL_NAMESPACE, cause: error },
    );
  }
}

/**
 * Pack animation side tables into UST1 v1 words (non-canonical, row ids
 * aligned with StyleRecord v2 side-ref words). Accepts:
 *   - null/undefined -> empty UST1 stream;
 *   - Uint32Array words / 4-aligned bytes -> copy;
 *   - decoded `{ tables, strings, styleCount? }` -> `encodeUst1`;
 *   - `{ tables, stringPools?, styleCount? }` or an ASV2 container
 *     (`createSideTables()` shape with the producer interner) -> `asv2ToUst1`.
 */
export function packUst1SideTables(input) {
  if (input === undefined || input === null) {
    const tables = createSideTables();
    return encodeUst1DecodedToWords({ tables, strings: [], styleCount: 0 }, 'empty side tables');
  }
  if (input instanceof Uint32Array) return input.slice();
  if (input instanceof Uint8Array || input instanceof ArrayBuffer || ArrayBuffer.isView(input)) {
    return bytesToWordsLittleEndian(input, 'side tables');
  }
  if (!isObjectLike(input) || Array.isArray(input)) {
    throw invalidInputError(`side tables input must be a UST1 doc, ASV2 container, bytes, or u32 words, got ${describeValue(input)}`);
  }
  const tablesRes = readProp(input, 'tables');
  if (tablesRes.ok && tablesRes.value !== undefined && tablesRes.value !== null) {
    const stringsRes = readProp(input, 'strings');
    if (stringsRes.ok && Array.isArray(stringsRes.value)) {
      const styleCount = finiteOr(readProp(input, 'styleCount').value, 0);
      return encodeUst1DecodedToWords(
        { tables: tablesRes.value, strings: stringsRes.value, styleCount: Math.max(0, Math.trunc(styleCount)) },
        'decoded side tables',
      );
    }
    const stringPoolsRes = readProp(input, 'stringPools');
    const styleCount = finiteOr(readProp(input, 'styleCount').value, 0);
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
  const { bytes: encoded } = encodedUst1ToWords(bytes, label);
  return bytesToWordsLittleEndian(encoded, label);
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
  const { bytes: encoded } = encodedUst1ToWords(bytes, 'ASV2 side tables');
  return bytesToWordsLittleEndian(encoded, 'ASV2 side tables');
}

/** Decode a UST1 word/byte stream into `{ tables, strings, ... }` or null. */
export function decodeOutputSideTables(input) {
  if (input === undefined || input === null) return null;
  let bytes;
  if (input instanceof Uint32Array) {
    if (input.length === 0) return null;
    bytes = wordsToBytes(input);
  } else if (input instanceof Uint8Array || input instanceof ArrayBuffer || ArrayBuffer.isView(input)) {
    if (input.byteLength === 0) return null;
    bytes = input instanceof ArrayBuffer
      ? new Uint8Array(input)
      : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  } else {
    throw invalidInputError(`UST1 input must be words or bytes, got ${describeValue(input)}`);
  }
  try {
    return decodeUst1(bytes);
  } catch (error) {
    throw adapterError(
      `anim-kernel: malformed output UST1 side tables: ${errorText(error)}`,
      ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
      { namespace: ANIM_KERNEL_NAMESPACE, cause: error },
    );
  }
}

// ---------------------------------------------------------------------------
// Row packing
// ---------------------------------------------------------------------------

/** Pack 128-word StyleRecord v2 rows into one flat u32 table. */
export function packStyleRows(rows) {
  if (rows === undefined || rows === null) return new Uint32Array(0);
  if (rows instanceof Uint32Array) {
    if (rows.length % STYLE_RECORD_V2_STRIDE_WORDS !== 0) {
      throw adapterError(
        `anim-kernel: style row table length ${rows.length} must be a multiple of ${STYLE_RECORD_V2_STRIDE_WORDS}`,
        ANIM_KERNEL_ERROR.INVALID_STYLE_ROWS,
        { namespace: ANIM_KERNEL_NAMESPACE },
      );
    }
    return rows.slice();
  }
  if (!Array.isArray(rows)) {
    throw adapterError(
      `anim-kernel: styleRows must be an array of 128-word rows or a flat Uint32Array, got ${describeValue(rows)}`,
      ANIM_KERNEL_ERROR.INVALID_STYLE_ROWS,
      { namespace: ANIM_KERNEL_NAMESPACE },
    );
  }
  const out = new Uint32Array(rows.length * STYLE_RECORD_V2_STRIDE_WORDS);
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!(row instanceof Uint32Array) && !Array.isArray(row)) {
      throw adapterError(
        `anim-kernel: style row ${i} must be a 128-word Uint32Array or array`,
        ANIM_KERNEL_ERROR.INVALID_STYLE_ROWS,
        { namespace: ANIM_KERNEL_NAMESPACE, index: i },
      );
    }
    if (row.length !== STYLE_RECORD_V2_STRIDE_WORDS) {
      throw adapterError(
        `anim-kernel: style row ${i} must carry ${STYLE_RECORD_V2_STRIDE_WORDS} words, got ${row.length}`,
        ANIM_KERNEL_ERROR.INVALID_STYLE_ROWS,
        { namespace: ANIM_KERNEL_NAMESPACE, index: i },
      );
    }
    for (let w = 0; w < STYLE_RECORD_V2_STRIDE_WORDS; w += 1) out[i * STYLE_RECORD_V2_STRIDE_WORDS + w] = row[w] >>> 0;
  }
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
export function packNodeRows(nodes) {
  if (nodes === undefined || nodes === null) return new Uint32Array(0);
  if (nodes instanceof Uint32Array) {
    if (nodes.length % ANIM_KERNEL_NODE_STRIDE_WORDS !== 0) {
      throw adapterError(
        `anim-kernel: node row table length ${nodes.length} must be a multiple of ${ANIM_KERNEL_NODE_STRIDE_WORDS}`,
        ANIM_KERNEL_ERROR.INVALID_TREE,
        { namespace: ANIM_KERNEL_NAMESPACE },
      );
    }
    return nodes.slice();
  }
  if (!Array.isArray(nodes)) {
    throw adapterError(
      `anim-kernel: nodeRows must be an array of node descriptors or flat Uint32Array, got ${describeValue(nodes)}`,
      ANIM_KERNEL_ERROR.INVALID_TREE,
      { namespace: ANIM_KERNEL_NAMESPACE },
    );
  }
  const out = new Uint32Array(nodes.length * ANIM_KERNEL_NODE_STRIDE_WORDS);
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (!isObjectLike(node) || Array.isArray(node)) {
      throw adapterError(
        `anim-kernel: node row ${i} must be an object`,
        ANIM_KERNEL_ERROR.INVALID_TREE,
        { namespace: ANIM_KERNEL_NAMESPACE, index: i },
      );
    }
    const base = i * ANIM_KERNEL_NODE_STRIDE_WORDS;
    const parent = readProp(node, 'parent').value;
    const childStart = readProp(node, 'childStart').value;
    const childCount = readProp(node, 'childCount').value;
    const nodeId = readProp(node, 'nodeId').value;
    const styleRow = readProp(node, 'styleRow').value;
    const pseudo = readProp(node, 'pseudo').value;
    out[base] = int32Word(parent === undefined ? -1 : parent, `node row ${i} parent`);
    out[base + 1] = u32Word(childStart === undefined ? 0 : childStart, `node row ${i} childStart`);
    out[base + 2] = u32Word(childCount === undefined ? 0 : childCount, `node row ${i} childCount`);
    out[base + 3] = int32Word(nodeId === undefined ? 0 : nodeId, `node row ${i} nodeId`);
    out[base + 4] = u32Word(styleRow === undefined ? 0 : styleRow, `node row ${i} styleRow`);
    out[base + 5] = pseudoCodeOf(pseudo) >>> 0;
    out[base + 6] = 0;
    out[base + 7] = 0;
  }
  return out;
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
  const matrix = readProp(row, 'matrix').value;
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
  const target = Number(readProp(row, 'target').value) >>> 0;
  const layers = readProp(row, 'layers').value;
  if (!Array.isArray(layers)) {
    throw adapterError('anim-kernel: malformed output: shadow row layers must be an array', ANIM_KERNEL_ERROR.MALFORMED_OUTPUT, { namespace: ANIM_KERNEL_NAMESPACE, label });
  }
  const layerNumber = (layer, key, fallback) => {
    const raw = readProp(layer, key).value;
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
    const raw = readProp(layer, 'color').value;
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
    inset: readProp(layer, 'inset').value === true,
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
    const boxCount = Number(readProp(row, 'boxLayers').value) >>> 0;
    const textCount = Number(readProp(row, 'textLayers').value) >>> 0;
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
 * sampled field changed.
 */
export function decodeRowOverrides(inputRowInput, outputRowInput, tablesOrDoc) {
  const inputRow = asRowWords(inputRowInput, 'input row');
  const outputRow = asRowWords(outputRowInput, 'output row');
  const tables = tablesView(tablesOrDoc);
  const overrides = {};

  const inOpacityKind = inputRow[WORD_OPACITY_KIND] >>> 0;
  const outOpacityKind = outputRow[WORD_OPACITY_KIND] >>> 0;
  if (inOpacityKind !== outOpacityKind || inputRow[WORD_OPACITY_VALUE] !== outputRow[WORD_OPACITY_VALUE]) {
    overrides.opacity = decodeOpacityWord(outOpacityKind, outputRow[WORD_OPACITY_VALUE], 'opacity');
  }
  const colorStart = WORD_COLOR_R;
  for (let i = 0; i < 4; i += 1) {
    if (inputRow[colorStart + i] !== outputRow[colorStart + i]) {
      overrides.color = decodeColorWords(outputRow, colorStart, 'color');
      break;
    }
  }
  const bgStart = WORD_BG_COLOR_R;
  for (let i = 0; i < 4; i += 1) {
    if (inputRow[bgStart + i] !== outputRow[bgStart + i]) {
      overrides.bgColor = decodeColorWords(outputRow, bgStart, 'bgColor');
      break;
    }
  }
  const borderColorStart = WORD_BORDER_COLOR_R;
  for (let i = 0; i < 4; i += 1) {
    if (inputRow[borderColorStart + i] !== outputRow[borderColorStart + i]) {
      overrides.borderColor = decodeColorWords(outputRow, borderColorStart, 'borderColor');
      break;
    }
  }
  let borderChanged = false;
  for (let i = 0; i < 8; i += 1) {
    if (inputRow[WORD_BORDER_TOP_WIDTH_UNIT + i] !== outputRow[WORD_BORDER_TOP_WIDTH_UNIT + i]) {
      borderChanged = true;
      break;
    }
  }
  if (borderChanged) {
    const borderWidths = decodeBorderWidths(outputRow, 'borderWidths');
    overrides.borderWidths = borderWidths;
    overrides.borderWidth = Math.max(borderWidths[0], borderWidths[1], borderWidths[2], borderWidths[3]);
  }
  if (inputRow[WORD_BORDER_STYLE] !== outputRow[WORD_BORDER_STYLE]) {
    overrides.borderStyle = validateEnumOutput(outputRow[WORD_BORDER_STYLE] >>> 0, 3, 'borderStyle');
  }
  let radiusChanged = false;
  for (let i = 0; i < 4; i += 1) {
    if (inputRow[WORD_RADIUS_TL + i] !== outputRow[WORD_RADIUS_TL + i]) {
      radiusChanged = true;
      break;
    }
  }
  if (radiusChanged) {
    overrides.radius = decodeRadiusWords(outputRow, 'radius');
  }
  if (inputRow[WORD_VISIBILITY] !== outputRow[WORD_VISIBILITY]) {
    overrides.visibility = validateEnumOutput(outputRow[WORD_VISIBILITY] >>> 0, 2, 'visibility');
  }
  const inTransformRef = sideRefOf(inputRow[WORD_TRANSFORM_REF]);
  const outTransformRef = sideRefOf(outputRow[WORD_TRANSFORM_REF]);
  if (inTransformRef !== outTransformRef) {
    overrides.transform = decodeTransformRow(tables, outTransformRef, 'transform');
  }
  const inShadowRef = sideRefOf(inputRow[WORD_SHADOW_REF]);
  const outShadowRef = sideRefOf(outputRow[WORD_SHADOW_REF]);
  if (inShadowRef !== outShadowRef) {
    const layers = decodeShadowRowLayers(tables, outShadowRef, 'shadow');
    overrides.shadowRef = layers.box;
    overrides.textShadowRef = layers.text;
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

function createSessionObject(binding) {
  const { exports: exportsObj, memory, fns } = binding;
  const ensureOpen = () => {
    if (disposed) {
      throw adapterError('anim-kernel: session has been disposed', ANIM_KERNEL_ERROR.DISPOSED, { namespace: ANIM_KERNEL_NAMESPACE });
    }
  };
  let disposed = false;
  let lastStatus = 0;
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
    lastStatus() {
      return lastStatus;
    },
    setSideTables(input) {
      ensureOpen();
      const words = packUst1SideTables(input);
      if (words.length === 0) {
        throw adapterError(
          'anim-kernel: side tables stream is empty (expected a UST1 stream)',
          ANIM_KERNEL_ERROR.INVALID_SIDE_TABLES,
          { namespace: ANIM_KERNEL_NAMESPACE },
        );
      }
      const ptr = stageWords(words);
      return callMutating(fns.setSideTables, 'air_anim_set_side_tables', [handle, ptr, words.length], 'set_side_tables');
    },
    setKeyframes(input) {
      ensureOpen();
      const words = encodeKey1Keyframes(input);
      const ptr = stageWords(words);
      return callMutating(fns.setKeyframes, 'air_anim_set_keyframes', [handle, ptr, words.length], 'set_keyframes');
    },
    sample(input = {}) {
      ensureOpen();
      if (!isObjectLike(input) || Array.isArray(input)) {
        throw invalidInputError('sample input must be an object');
      }
      const timeMs = Number(readProp(input, 'timeMs').value);
      if (!Number.isFinite(timeMs)) {
        throw adapterError(
          `anim-kernel: sample timeMs must be a finite number, got ${describeValue(readProp(input, 'timeMs').value)}`,
          ANIM_KERNEL_ERROR.INVALID_TIME,
          { namespace: ANIM_KERNEL_NAMESPACE },
        );
      }
      const rawFlags = readProp(input, 'flags').value;
      const flags = rawFlags === undefined ? 3 : Number(rawFlags);
      if (!Number.isInteger(flags) || flags < 0 || (flags & ~3) !== 0) {
        throw adapterError(
          `anim-kernel: sample flags must be 0..3, got ${describeValue(rawFlags)}`,
          ANIM_KERNEL_ERROR.INVALID_FLAGS,
          { namespace: ANIM_KERNEL_NAMESPACE },
        );
      }
      const styleWords = packStyleRows(readProp(input, 'styleRows').value);
      const nodeWords = packNodeRows(readProp(input, 'nodeRows').value);
      const styleBytes = styleWords.length * 4;
      const nodeBytes = nodeWords.length * 4;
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
        if (styleBytes > 0) {
          new Uint8Array(buffer, base, styleBytes).set(new Uint8Array(styleWords.buffer, styleWords.byteOffset, styleBytes));
        }
        if (nodeBytes > 0) {
          new Uint8Array(buffer, base + styleBytes, nodeBytes).set(new Uint8Array(nodeWords.buffer, nodeWords.byteOffset, nodeBytes));
        }
      }
      const stylesPtr = styleBytes > 0 ? base : 0;
      const nodesPtr = nodeBytes > 0 ? base + styleBytes : 0;
      const status = callExportFn(
        fns.sample,
        exportsObj,
        [handle, timeMs, stylesPtr, styleWords.length, nodesPtr, nodeWords.length, flags],
        'air_anim_sample',
        'sample',
      );
      lastStatus = status;
      if (status !== 0) throw statusError('sample', status);

      const expectedRows = nodeWords.length / ANIM_KERNEL_NODE_STRIDE_WORDS;
      const count = callExportFn(fns.stylesCount, exportsObj, [handle], 'air_anim_styles_count', 'read output');
      if (count !== expectedRows) {
        throw adapterError(
          `anim-kernel: malformed output: air_anim_styles_count ${count} does not match node row count ${expectedRows}`,
          ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
          { namespace: ANIM_KERNEL_NAMESPACE, expected: expectedRows, actual: count },
        );
      }
      let rows = [];
      if (count > 0) {
        const stylesPtrOut = callExportFn(fns.stylesPtr, exportsObj, [handle], 'air_anim_styles_ptr', 'read output');
        if (stylesPtrOut === 0) {
          throw adapterError(
            'anim-kernel: malformed output: air_anim_styles_ptr returned 0 for a non-empty row table',
            ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
            { namespace: ANIM_KERNEL_NAMESPACE },
          );
        }
        const buffer = requireMemory();
        const wordCount = count * STYLE_RECORD_V2_STRIDE_WORDS;
        checkRange(buffer, stylesPtrOut, wordCount * 4, 'air_anim_styles_ptr');
        const flat = new Uint32Array(buffer, stylesPtrOut, wordCount).slice();
        rows = [];
        for (let i = 0; i < count; i += 1) {
          rows.push(flat.slice(i * STYLE_RECORD_V2_STRIDE_WORDS, (i + 1) * STYLE_RECORD_V2_STRIDE_WORDS));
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
      const sideTables = sideWords.length > 0 ? decodeOutputSideTables(sideWords) : null;
      return {
        status: 0,
        flags,
        timeMs,
        rows,
        sideTablesWords: sideWords,
        sideTables,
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

function buildAdapter(binding) {
  const { memory } = binding;
  const adapter = {
    schema: ANIM_KERNEL_ADAPTER_SCHEMA,
    namespace: ANIM_KERNEL_NAMESPACE,
    abiVersion: binding.namespaceAbiVersion,
    coreAbiVersion: binding.coreAbiVersion,
    capabilityBit: ANIM_KERNEL_CAPABILITY,
    capabilities: binding.capabilities,
    memory,
    createSession() {
      return createSessionObject(binding);
    },
    sampleOnce(input = {}) {
      if (!isObjectLike(input) || Array.isArray(input)) {
        throw invalidInputError('sampleOnce input must be an object');
      }
      const session = createSessionObject(binding);
      try {
        const ust1 = readProp(input, 'ust1').value;
        if (ust1 !== undefined && ust1 !== null) session.setSideTables(ust1);
        const keyframes = readProp(input, 'keyframes').value;
        if (keyframes !== undefined && keyframes !== null) session.setKeyframes(keyframes);
        return session.sample({
          timeMs: readProp(input, 'timeMs').value,
          styleRows: readProp(input, 'styleRows').value,
          nodeRows: readProp(input, 'nodeRows').value,
          flags: readProp(input, 'flags').value,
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

function linearEasingFields() {
  return {
    easingKind: 1,
    easingKeyword: 1,
    bezierX1: 0,
    bezierY1: 0,
    bezierX2: 0,
    bezierY2: 0,
    stepsCount: 0,
    stepsPosition: 0,
  };
}

function parseTransitionEasing(timing) {
  const text = typeof timing === 'string' ? timing.trim() : '';
  if (text === '') return linearEasingFields();
  const low = text.toLowerCase();
  if (OWN.call(EASING_KEYWORD_CODES, low)) {
    return {
      easingKind: 1,
      easingKeyword: EASING_KEYWORD_CODES[low],
      bezierX1: 0,
      bezierY1: 0,
      bezierX2: 0,
      bezierY2: 0,
      stepsCount: 0,
      stepsPosition: 0,
    };
  }
  const bezierMatch = /^cubic-bezier\(([^)]*)\)$/i.exec(text);
  if (bezierMatch) {
    const nums = bezierMatch[1].split(',').map((p) => Number(p.trim()));
    if (nums.length !== 4 || !nums.every(Number.isFinite)) return linearEasingFields();
    if (nums[0] < 0 || nums[0] > 1 || nums[2] < 0 || nums[2] > 1) return linearEasingFields();
    return {
      easingKind: 2,
      easingKeyword: 0,
      bezierX1: Math.fround(nums[0]),
      bezierY1: Math.fround(nums[1]),
      bezierX2: Math.fround(nums[2]),
      bezierY2: Math.fround(nums[3]),
      stepsCount: 0,
      stepsPosition: 0,
    };
  }
  const stepsMatch = /^steps\(([^)]*)\)$/i.exec(text);
  if (stepsMatch) {
    const parts = stepsMatch[1].split(',').map((p) => p.trim());
    const count = Number(parts[0]);
    if (!Number.isInteger(count) || count < 1) return linearEasingFields();
    const posToken = (parts.length > 1 ? parts[1] : 'end').toLowerCase();
    const stepsPosition = STEPS_POSITION_CODES[posToken];
    if (stepsPosition === undefined) return linearEasingFields();
    if (stepsPosition === 3 && count < 2) return linearEasingFields();
    return {
      easingKind: 3,
      easingKeyword: 0,
      bezierX1: 0,
      bezierY1: 0,
      bezierX2: 0,
      bezierY2: 0,
      stepsCount: count,
      stepsPosition,
    };
  }
  return linearEasingFields();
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
    if (!isObjectLike(record) || Array.isArray(record)) continue;
    const rawProperty = record.property === undefined || record.property === null ? 'all' : record.property;
    if (typeof rawProperty !== 'string') continue;
    const property = rawProperty.trim();
    if (property === '') continue;
    const propertyKey = property.toLowerCase();
    if (propertyKey === 'none') continue;
    const propertyId = intern(propertyKey);
    const durationRaw = Number(record.duration === undefined ? 0 : record.duration);
    const delayRaw = Number(record.delay === undefined ? 0 : record.delay);
    const duration = Number.isFinite(durationRaw) && durationRaw > 0 ? Math.fround(durationRaw) : 0;
    const delay = Number.isFinite(delayRaw) ? Math.fround(delayRaw) : 0;
    const timingRaw = typeof record.timingFunction === 'string' && record.timingFunction.trim()
      ? record.timingFunction.trim()
      : 'ease';
    const easing = parseTransitionEasing(timingRaw);
    entries.push({
      entryKind: 2,
      keyframesRef: 0,
      propertyId,
      duration: Number.isFinite(duration) ? duration : 0,
      delay: Number.isFinite(delay) ? delay : 0,
      ...easing,
      iterationKind: 0,
      iterationCount: 0,
      direction: 0,
      fillMode: 0,
      playState: 0,
      easingStops: [],
    });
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

function createTransitionEntryState(adapter) {
  return {
    session: adapter.createSession(),
    signature: null,
    decodedTables: null,
    computed: null,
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
    const res = entry.session.sample({
      timeMs: nowMs,
      styleRows: [row],
      nodeRows: [{ nodeId: 1, styleRow: 0, pseudo: 0 }],
      flags: 2,
    });
    entry.computed = cloneComputedSnapshot(computed);
    const outTables = res.sideTables ? res.sideTables.tables : entry.decodedTables;
    const rowOverrides = decodeRowOverrides(row, res.rows[0], outTables);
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
      tracks: [],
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
  let decoded;
  try {
    decoded = decodeUst1(bytes);
  } catch (error) {
    throw adapterError(
      `anim-kernel: transition input UST1 decode failed: ${errorText(error)}`,
      ANIM_KERNEL_ERROR.INVALID_SIDE_TABLES,
      { namespace: ANIM_KERNEL_NAMESPACE, cause: error },
    );
  }
  void decoded;
  return bytesToWordsLittleEndian(bytes, 'transition input UST1');
}

export default createAnimKernelAdapter;
