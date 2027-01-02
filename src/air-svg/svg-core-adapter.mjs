/**
 * Production adapter for the unified core SVG namespace (`air_svg_*`,
 * core ABI v5 only, `CAP_SVG 0x200`; older ABI cores fail closed).
 *
 * The host loads the unified persistent core through the existing
 * `src/air-kernel-core/core-loader.mjs` (`loadCoreWasm({ abi: 5 })`) or boot
 * resources and injects the resulting handle / namespace binding here; this
 * module never loads or instantiates wasm itself (no parallel standalone wasm
 * loader). Accepted binding shapes mirror the other namespace adapters
 * (`style-core-adapter`, `font-core-adapter`, `render-plan-core`):
 *   - a loaded core handle `{ exports, memory, capabilities }`
 *     (`loadCoreWasm` result, or a boot-resource namespace binding
 *     `namespaces.svg.binding` / `namespaces.svg.exports`);
 *   - a `{ exports, memory }` wrapper, a wasm `Instance`, or a raw exports
 *     table carrying the 9 `air_svg_*` functions + `air_core_*` probes;
 *   - alias keys `svgCore` / `core` / `unifiedCore` / `coreHandle`,
 *     `svgExports` / `exports` / `wasmExports` / `coreExports`,
 *     `svgInstance` / `instance` / `wasmInstance`,
 *     `svgMemory` / `memory` / `sharedMemory` / `wasmMemory` / `coreMemory`;
 *   - a prebuilt adapter (`svgCoreAdapter` / `svgAdapter` / `coreAdapter`).
 *
 * JS only packs inputs (`svg1-packer.mjs`) and copies outputs: the adapter
 * stages the SVG1 word stream into linear memory, calls
 * `air_svg_session_new` / `air_svg_input_ensure` / `air_svg_set_input` /
 * `air_svg_serialize` / `air_svg_output_len` / `air_svg_output_ptr` /
 * `air_svg_session_free`, copies the output bytes out and strictly decodes
 * UTF-8. Nothing is serialized or sanitized in JS.
 *
 * Fail-closed validation:
 *   - every binding source is normalized to one exports table + one shared
 *     memory; conflicting bindings / memories throw typed errors;
 *   - the unified-core probes are required: `air_core_abi_version()` must be
 *     the unified core ABI version 5 (dist), `air_core_capabilities()` a
 *     valid mask for ABI 5 (bit 0 reserved clear, no bits outside the dist
 *     known mask 0x7ffffffe) carrying `CAP_SVG` (0x200); a wrapper-declared
 *     capability mask must agree; a core lacking `CAP_SVG` fails closed with
 *     `SVG_CORE_ADAPTER_CAPABILITY_MISSING` before any SVG export is called;
 *   - all 9 `air_svg_*` exports must be callable and
 *     `air_svg_abi_version() === 1`;
 *   - the M393 `air_svg_query_*` surface (Cargo feature `svg-query`) is
 *     feature-detected on `createSvgCoreAdapter`: all 6 exports absent ->
 *     `adapter.queryKernel` is null; all 6 present -> `adapter.queryKernel`
 *     carries the query adapter (ABI version 1); a partial surface or a wrong
 *     `air_svg_query_abi_version()` fails closed with a typed
 *     `QUERY_EXPORTS_INVALID` / `QUERY_ABI_VERSION_MISMATCH` /
 *     `QUERY_PROBE_FAILED` error. `configureSvgCore` additionally requires a
 *     complete `adapter.queryKernel` on ABI 5 and fails closed otherwise;
 *   - every export call is guarded (traps -> `EXPORT_CALL_FAILED`; malformed
 *     status/pointer/length results -> typed errors), pointers are re-read
 *     from the live memory buffer after every call that may grow memory and
 *     bounds-checked, and sessions are always freed exactly once;
 *   - output is validated before it is returned: non-empty, pointer/length
 *     in bounds, strict UTF-8, root markup starts with `<svg` (malformed
 *     core output fails closed with `MALFORMED_OUTPUT` / `INVALID_UTF8`).
 *
 * A module-level default binding (`configureSvgCore`) lets a host install
 * the loaded core once for production entry points (`serializeSvgNode` from
 * `index.mjs`, `createSvgRasterCache`, `createSvgResourceRegistry`); explicit
 * per-call / per-factory `svgCore` / `core` / `unifiedCore` options win over
 * the configured default. `configureSvgCore` requires the `air_svg_query_*`
 * surface on ABI 5 and installs the SVG query kernel together with the core
 * adapter; a missing or incomplete query kernel fails closed with a typed
 * error and leaves any prior binding untouched (see `svg-query.mjs`
 * `configureSvgQueryKernel`). With no binding available every production
 * entry fails closed with `SVG_CORE_ADAPTER_CORE_REQUIRED`.
 *
 * Pure JS + WebAssembly only: no Node built-ins, no host globals, no
 * dynamic code generation, LF endings.
 */

import { decodeUtf8Strict, packSvg1 } from './svg1-packer.mjs';
import {
  SVG_QUERY_KERNEL_ABI_VERSION,
  SVG_QUERY_KERNEL_REQUIRED_FUNCTIONS,
  configureSvgQueryKernel,
  createSvgQueryKernelAdapter,
  getSvgQueryKernel,
} from './svg-query.mjs';

export const SVG_CORE_ADAPTER_NAME = 'svg-core-adapter';
export const SVG_CORE_NAMESPACE = 'svg';
export const SVG_CORE_BACKEND = 'unified-core';
export const SVG_CORE_ABI_VERSION = 1;
// S5-7b (M484): the SVG adapter binds unified core ABI v5 only (dist).
export const SVG_CORE_CORE_ABI_VERSION = 5;
export const SVG_CORE_CORE_ABI_VERSION_V5 = 5;
export const SVG_CORE_CORE_SUPPORTED_ABI_VERSIONS = Object.freeze([5]);
export const SVG_CORE_CAP_SVG = 0x200;
export const SVG_CORE_CAPABILITY = Object.freeze({
  RESERVED: 1 << 0,
  LAYOUT: 1 << 1,
  STYLE: 1 << 2,
  RENDER: 1 << 3,
  FONT: 1 << 4,
  SHARED_MEMORY: 1 << 5,
  ZERO_COPY_ARENA: 1 << 6,
  TEXT: 0x80,
  HIT_TEST: 0x100,
  SVG: 0x200,
  ANIM: 0x400,
  RENDER_EXT: 0x800,
  ARENA_HANDOFF: 0x1000,
  RENDER_FILTERS_GROUPS: 0x2000,
  RENDER_RESOURCES: 0x4000,
  RENDER_FILTER_MATRIX: 0x400000,
  RENDER_BG_GEOMETRY: 0x800000,
});
// S5-7b (M484): ABI 5 known capability mask (bits 1..30 = 0x7ffffffe), the
// exact mask reported by the committed dist core.
export const SVG_CORE_KNOWN_CAPABILITIES = 0x7ffffffe;
export const SVG_CORE_KNOWN_CAPABILITIES_V5 = 0x7ffffffe;
export const SVG_CORE_MAX_INPUT_BYTES = 64 * 1024 * 1024;
export const SVG_CORE_MAX_INPUT_WORDS = SVG_CORE_MAX_INPUT_BYTES / 4;

export const SVG_CORE_REQUIRED_FUNCTIONS = Object.freeze([
  'air_svg_abi_version',
  'air_svg_input_ensure',
  'air_svg_last_status',
  'air_svg_output_len',
  'air_svg_output_ptr',
  'air_svg_serialize',
  'air_svg_session_free',
  'air_svg_session_new',
  'air_svg_set_input',
]);

export const SVG_CORE_REQUIRED_EXPORTS = Object.freeze([
  'memory',
  ...SVG_CORE_REQUIRED_FUNCTIONS,
]);

// M403: SVG-1 query kernel surface (`air_svg_query_*`, Cargo feature
// `svg-query`, M393). Feature-detected on the unified core exports:
// `adapter.queryKernel` carries the query adapter when all 6 exports are
// present (null when all are absent on `createSvgCoreAdapter`); a partial
// surface or a wrong `air_svg_query_abi_version()` fails closed, and
// `configureSvgCore` requires the full query kernel on ABI 5.
export const SVG_CORE_QUERY_ABI_VERSION = SVG_QUERY_KERNEL_ABI_VERSION;
export const SVG_CORE_QUERY_REQUIRED_FUNCTIONS = Object.freeze([
  ...SVG_QUERY_KERNEL_REQUIRED_FUNCTIONS,
]);

export const SVG_CORE_STATUS = Object.freeze({
  OK: 0,
  BAD_HANDLE: 1,
  INVALID_ARGUMENT: 2,
  BAD_POINTER: 3,
  INPUT_NOT_SET: 4,
  DECODE_ERROR_BASE: 100,
  OPTION_ERROR_BASE: 200,
});

export const SVG_CORE_DECODE_ERROR = Object.freeze({
  BAD_MAGIC: 100,
  UNSUPPORTED_VERSION: 101,
  UNKNOWN_FLAGS: 102,
  TRUNCATED_HEADER: 103,
  TOTAL_WORDS_MISMATCH: 104,
  RESERVED_WORD_NON_ZERO: 105,
  OPTION_FIELD_INCONSISTENT: 106,
  SECTION_OUT_OF_BOUNDS: 107,
  SECTION_OVERLAP: 108,
  GAP_WORD_NON_ZERO: 109,
  STRING_POOL_SIZE_MISMATCH: 110,
  STRING_POOL_PADDING_NON_ZERO: 111,
  INVALID_UTF8: 112,
  DUPLICATE_STRING: 113,
  STRING_POOL_TOO_LARGE: 114,
  NODE_COUNT_INVALID: 115,
  NODE_ROW_INVALID: 116,
  ROOT_INVALID: 117,
  CHILD_LINK_INVALID: 118,
  ATTR_ROW_INVALID: 119,
  STYLE_ROW_INVALID: 120,
  CUSTOM_ROW_INVALID: 121,
  TREE_TOO_DEEP: 122,
  INPUT_TOO_LARGE: 123,
});

export const SVG_CORE_OPTION_ERROR = Object.freeze({
  INVALID_WIDTH_OPTION: 200,
  INVALID_HEIGHT_OPTION: 201,
  INVALID_COLOR_OPTION: 202,
  INVALID_OVERRIDE_COLOR_OPTION: 203,
});

export const SVG_CORE_ERROR = Object.freeze({
  INVALID_OPTIONS: 'SVG_CORE_ADAPTER_INVALID_OPTIONS',
  INVALID_SOURCE: 'SVG_CORE_ADAPTER_INVALID_SOURCE',
  SOURCE_REQUIRED: 'SVG_CORE_ADAPTER_SOURCE_REQUIRED',
  CORE_REQUIRED: 'SVG_CORE_ADAPTER_CORE_REQUIRED',
  INVALID_EXPORTS: 'SVG_CORE_ADAPTER_INVALID_EXPORTS',
  MISSING_EXPORTS: 'SVG_CORE_ADAPTER_MISSING_EXPORTS',
  INJECTION_CONFLICT: 'SVG_CORE_ADAPTER_INJECTION_CONFLICT',
  MEMORY_INVALID: 'SVG_CORE_ADAPTER_MEMORY_INVALID',
  MEMORY_MISMATCH: 'SVG_CORE_ADAPTER_MEMORY_MISMATCH',
  CORE_PROBES_MISSING: 'SVG_CORE_ADAPTER_CORE_PROBES_MISSING',
  CORE_PROBE_FAILED: 'SVG_CORE_ADAPTER_CORE_PROBE_FAILED',
  CORE_ABI_VERSION_MISMATCH: 'SVG_CORE_ADAPTER_CORE_ABI_VERSION_MISMATCH',
  CAPABILITIES_INVALID: 'SVG_CORE_ADAPTER_CAPABILITIES_INVALID',
  CAPABILITY_MISSING: 'SVG_CORE_ADAPTER_CAPABILITY_MISSING',
  ABI_PROBE_FAILED: 'SVG_CORE_ADAPTER_ABI_PROBE_FAILED',
  ABI_VERSION_MISMATCH: 'SVG_CORE_ADAPTER_ABI_VERSION_MISMATCH',
  INVALID_WORDS: 'SVG_CORE_ADAPTER_INVALID_WORDS',
  INPUT_TOO_LARGE: 'SVG_CORE_ADAPTER_INPUT_TOO_LARGE',
  INPUT_STAGE_FAILED: 'SVG_CORE_ADAPTER_INPUT_STAGE_FAILED',
  POINTER_INVALID: 'SVG_CORE_ADAPTER_POINTER_INVALID',
  SESSION_ALLOC_FAILED: 'SVG_CORE_ADAPTER_SESSION_ALLOC_FAILED',
  SESSION_FREE_FAILED: 'SVG_CORE_ADAPTER_SESSION_FREE_FAILED',
  EXPORT_CALL_FAILED: 'SVG_CORE_ADAPTER_EXPORT_CALL_FAILED',
  INVALID_RESULT: 'SVG_CORE_ADAPTER_INVALID_RESULT',
  INPUT_REJECTED: 'SVG_CORE_ADAPTER_INPUT_REJECTED',
  OPTION_REJECTED: 'SVG_CORE_ADAPTER_OPTION_REJECTED',
  BAD_HANDLE: 'SVG_CORE_ADAPTER_BAD_HANDLE',
  BAD_POINTER: 'SVG_CORE_ADAPTER_BAD_POINTER',
  SERIALIZE_FAILED: 'SVG_CORE_ADAPTER_SERIALIZE_FAILED',
  MALFORMED_OUTPUT: 'SVG_CORE_ADAPTER_MALFORMED_OUTPUT',
  INVALID_UTF8: 'SVG_CORE_ADAPTER_INVALID_UTF8',
  QUERY_EXPORTS_INVALID: 'SVG_CORE_ADAPTER_QUERY_EXPORTS_INVALID',
  QUERY_PROBE_FAILED: 'SVG_CORE_ADAPTER_QUERY_PROBE_FAILED',
  QUERY_ABI_VERSION_MISMATCH: 'SVG_CORE_ADAPTER_QUERY_ABI_VERSION_MISMATCH',
});

export const SVG_CORE_OPTION_KEYS = Object.freeze([
  'svgCoreAdapter', 'svgAdapter', 'coreAdapter',
  'svgCore', 'core', 'unifiedCore', 'coreHandle', 'svgCoreHandle',
  'svgExports', 'exports', 'wasmExports', 'coreExports',
  'svgInstance', 'instance', 'wasmInstance', 'coreInstance',
  'svgMemory', 'memory', 'sharedMemory', 'wasmMemory', 'coreMemory',
]);
const ADAPTER_KEYS = Object.freeze(['svgCoreAdapter', 'svgAdapter', 'coreAdapter']);
const CORE_KEYS = Object.freeze(['svgCore', 'core', 'unifiedCore', 'coreHandle', 'svgCoreHandle']);
const EXPORTS_KEYS = Object.freeze(['svgExports', 'exports', 'wasmExports', 'coreExports']);
const INSTANCE_KEYS = Object.freeze(['svgInstance', 'instance', 'wasmInstance', 'coreInstance']);
const MEMORY_KEYS = Object.freeze(['svgMemory', 'memory', 'sharedMemory', 'wasmMemory', 'coreMemory']);

const ADAPTER_BRAND = Symbol('svgCoreAdapter');

const FLATTENED_DETAIL_KEYS = Object.freeze([
  'source', 'sources', 'conflict', 'key', 'exportName', 'missing', 'abiVersion',
  'expected', 'actual', 'capabilities', 'probeCapabilities', 'requiredBit',
  'unknownBits', 'status', 'statusName', 'phase', 'reason', 'memoryBytes', 'ptr', 'length',
  'namespace',
]);

export class SvgCoreAdapterError extends Error {
  constructor(message, code = SVG_CORE_ERROR.INVALID_OPTIONS, details = undefined) {
    super(message);
    this.name = 'SvgCoreAdapterError';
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

function fail(message, code, details) {
  throw new SvgCoreAdapterError(message, code, details);
}

function invertCodeMap(map) {
  const out = {};
  for (const [name, code] of Object.entries(map)) out[code] = name;
  return Object.freeze(out);
}

const DECODE_ERROR_NAMES = invertCodeMap(SVG_CORE_DECODE_ERROR);
const OPTION_ERROR_NAMES = invertCodeMap(SVG_CORE_OPTION_ERROR);

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function describeValue(value) {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return `${typeof value} ${String(value)}`;
  }
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function errorText(error) {
  return error && error.message ? String(error.message) : String(error);
}

function safeRead(target, key) {
  try {
    return { ok: true, value: target[key] };
  } catch (error) {
    return { ok: false, error };
  }
}

function present(value) {
  return value !== undefined && value !== null;
}

function readKeys(source, keys) {
  const out = [];
  for (const key of keys) {
    const res = safeRead(source, key);
    if (!res.ok) {
      fail(
        `svg-core-adapter: options.${key} getter threw: ${errorText(res.error)}`,
        SVG_CORE_ERROR.INVALID_OPTIONS,
        { key, cause: res.error },
      );
    }
    if (present(res.value)) out.push({ key, value: res.value });
  }
  return out;
}

const ARRAY_BUFFER_BYTE_LENGTH = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get;
const SHARED_BUFFER_BYTE_LENGTH = typeof SharedArrayBuffer !== 'undefined'
  ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength').get
  : null;

function isArrayBufferLike(value) {
  if (!value || typeof value !== 'object' || ArrayBuffer.isView(value)) return false;
  const tag = Object.prototype.toString.call(value);
  let getter = null;
  if (tag === '[object ArrayBuffer]') getter = ARRAY_BUFFER_BYTE_LENGTH;
  else if (tag === '[object SharedArrayBuffer]') getter = SHARED_BUFFER_BYTE_LENGTH;
  else return false;
  if (!getter) return false;
  const length = getter.call(value);
  return typeof length === 'number' && Number.isFinite(length) && length >= 0;
}

function checkArrayBufferLike(value, source) {
  try {
    return isArrayBufferLike(value);
  } catch (error) {
    fail(
      `svg-core-adapter: buffer brand check for ${source} threw: ${errorText(error)}`,
      SVG_CORE_ERROR.MEMORY_INVALID,
      { source, reason: 'invalid-buffer', cause: error },
    );
  }
  return false;
}

function validateMemoryShape(memory, source) {
  if (!isObjectLike(memory) || Array.isArray(memory)) {
    fail(
      `svg-core-adapter: memory from ${source} must be a WebAssembly memory-like object with a buffer`,
      SVG_CORE_ERROR.MEMORY_INVALID,
      { source, reason: 'not-object' },
    );
  }
  if (checkArrayBufferLike(memory, source) || ArrayBuffer.isView(memory)) {
    fail(
      `svg-core-adapter: memory from ${source} must expose .buffer, not be a bare buffer or view`,
      SVG_CORE_ERROR.MEMORY_INVALID,
      { source, reason: 'not-memory' },
    );
  }
  const bufferRes = safeRead(memory, 'buffer');
  if (!bufferRes.ok) {
    fail(
      `svg-core-adapter: memory.buffer from ${source} threw: ${errorText(bufferRes.error)}`,
      SVG_CORE_ERROR.MEMORY_INVALID,
      { source, reason: 'buffer-getter', cause: bufferRes.error },
    );
  }
  if (!checkArrayBufferLike(bufferRes.value, source)) {
    fail(
      `svg-core-adapter: memory.buffer from ${source} must be a non-empty ArrayBuffer`,
      SVG_CORE_ERROR.MEMORY_INVALID,
      { source, reason: 'invalid-buffer' },
    );
  }
  const lenRes = safeRead(bufferRes.value, 'byteLength');
  if (!lenRes.ok) {
    fail(
      `svg-core-adapter: memory.buffer.byteLength from ${source} threw: ${errorText(lenRes.error)}`,
      SVG_CORE_ERROR.MEMORY_INVALID,
      { source, reason: 'byte-length-getter', cause: lenRes.error },
    );
  }
  const byteLength = lenRes.value;
  if (typeof byteLength !== 'number' || !Number.isFinite(byteLength) || byteLength <= 0) {
    fail(
      `svg-core-adapter: memory.buffer.byteLength from ${source} must be a positive finite number`,
      SVG_CORE_ERROR.MEMORY_INVALID,
      { source, reason: 'invalid-buffer-length' },
    );
  }
  return memory;
}

function readCapabilityMask(raw, source) {
  let value = raw;
  if (isObjectLike(value)) {
    const maskRes = safeRead(value, 'mask');
    if (!maskRes.ok || typeof maskRes.value !== 'number') {
      fail(
        `svg-core-adapter: ${source} capability object does not expose a numeric mask`,
        SVG_CORE_ERROR.CAPABILITIES_INVALID,
        { source, reason: 'not-a-number', cause: maskRes.error },
      );
    }
    value = maskRes.value;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    fail(
      `svg-core-adapter: ${source} returned an invalid capability mask (${describeValue(value)})`,
      SVG_CORE_ERROR.CAPABILITIES_INVALID,
      { source, reason: 'not-u32' },
    );
  }
  const mask = value >>> 0;
  if ((mask & SVG_CORE_CAPABILITY.RESERVED) !== 0) {
    fail(
      `svg-core-adapter: ${source} set reserved capability bit 0 (mask ${mask})`,
      SVG_CORE_ERROR.CAPABILITIES_INVALID,
      { source, reason: 'reserved-bit', capabilities: mask },
    );
  }
  const unknownBits = (mask & ~SVG_CORE_KNOWN_CAPABILITIES_V5) >>> 0;
  if (unknownBits !== 0) {
    fail(
      `svg-core-adapter: ${source} set unknown capability bits (mask ${mask}, unknown ${unknownBits})`,
      SVG_CORE_ERROR.CAPABILITIES_INVALID,
      { source, reason: 'unknown-bits', capabilities: mask, unknownBits },
    );
  }
  return mask;
}

function hasSvgExportFunction(value) {
  for (const key of ['air_svg_abi_version', 'air_core_capabilities', 'air_svg_session_new']) {
    const res = safeRead(value, key);
    if (!res.ok) return { __error: res.error };
    if (typeof res.value === 'function') return true;
  }
  return false;
}

function extractInjectedBinding(value) {
  if (!isObjectLike(value)) return null;
  const directExports = safeRead(value, 'exports');
  if (!directExports.ok) return { __error: directExports.error };
  const instance = safeRead(value, 'instance');
  if (!instance.ok) return { __error: instance.error };
  let nested = null;
  if (present(directExports.value)) {
    nested = directExports.value;
  } else if (present(instance.value)) {
    const instExports = safeRead(instance.value, 'exports');
    if (!instExports.ok) return { __error: instExports.error };
    if (present(instExports.value)) nested = instExports.value;
  }
  if (nested !== null) {
    if (!isObjectLike(nested)) return null;
    const capabilities = safeRead(value, 'capabilities');
    if (!capabilities.ok) return { __error: capabilities.error };
    let capsValue = capabilities.value;
    if (!present(capsValue)) {
      const alias = safeRead(value, 'airCoreCapabilities');
      if (!alias.ok) return { __error: alias.error };
      capsValue = alias.value;
    }
    const wrapperMem = safeRead(value, 'memory');
    if (!wrapperMem.ok) return { __error: wrapperMem.error };
    return {
      exports: nested,
      wrapperMemory: present(wrapperMem.value) ? wrapperMem.value : undefined,
      capabilities: present(capsValue) ? capsValue : undefined,
      wrapper: true,
    };
  }
  const looksLikeExports = hasSvgExportFunction(value);
  if (isObjectLike(looksLikeExports)) return looksLikeExports;
  if (looksLikeExports) {
    return {
      exports: value,
      wrapperMemory: undefined,
      capabilities: undefined,
      wrapper: false,
    };
  }
  return null;
}

function resolveBindingSources(options) {
  const entries = [];
  const adapterEntries = readKeys(options, ADAPTER_KEYS);
  if (adapterEntries.length > 0) {
    let chosen = adapterEntries[0];
    for (let i = 1; i < adapterEntries.length; i += 1) {
      if (adapterEntries[i].value !== chosen.value) {
        fail(
          `svg-core-adapter: options provide conflicting adapters (${adapterEntries.map((e) => e.key).join(', ')})`,
          SVG_CORE_ERROR.INJECTION_CONFLICT,
          { conflict: adapterEntries.map((e) => e.key) },
        );
      }
    }
    if (!isSvgCoreAdapter(chosen.value)) {
      fail(
        `svg-core-adapter: options.${chosen.key} must be a created svg-core-adapter instance`,
        SVG_CORE_ERROR.INVALID_SOURCE,
        { key: chosen.key },
      );
    }
    const other = readKeys(options, [...CORE_KEYS, ...EXPORTS_KEYS, ...INSTANCE_KEYS, ...MEMORY_KEYS]);
    if (other.length > 0) {
      fail(
        `svg-core-adapter: options combine a prebuilt adapter with core binding keys (${other.map((e) => e.key).join(', ')})`,
        SVG_CORE_ERROR.INJECTION_CONFLICT,
        { conflict: ['adapter', ...other.map((e) => e.key)] },
      );
    }
    return { adapter: chosen.value, entries: [] };
  }
  const exp = safeRead(options, 'exports');
  if (!exp.ok) {
    fail(
      `svg-core-adapter: options.exports getter threw: ${errorText(exp.error)}`,
      SVG_CORE_ERROR.INVALID_OPTIONS,
      { key: 'exports', cause: exp.error },
    );
  }
  const inst = safeRead(options, 'instance');
  if (!inst.ok) {
    fail(
      `svg-core-adapter: options.instance getter threw: ${errorText(inst.error)}`,
      SVG_CORE_ERROR.INVALID_OPTIONS,
      { key: 'instance', cause: inst.error },
    );
  }
  const wrapperShaped = present(exp.value) || present(inst.value);
  if (wrapperShaped) {
    const otherKeys = [
      ...readKeys(options, CORE_KEYS),
      ...readKeys(options, ['svgExports', 'wasmExports', 'coreExports']),
      ...readKeys(options, ['svgInstance', 'wasmInstance', 'coreInstance']),
    ];
    if (otherKeys.length > 0) {
      fail(
        `svg-core-adapter: options mix a wrapper binding ({ exports, memory }) with alias keys (${otherKeys.map((e) => e.key).join(', ')})`,
        SVG_CORE_ERROR.INJECTION_CONFLICT,
        { conflict: ['exports', ...otherKeys.map((e) => e.key)] },
      );
    }
    entries.push({ key: 'source', value: options });
    const memoryEntries = readKeys(options, ['svgMemory', 'sharedMemory', 'wasmMemory', 'coreMemory']);
    return { adapter: null, entries, memoryEntries };
  }
  for (const group of [CORE_KEYS, EXPORTS_KEYS, INSTANCE_KEYS]) {
    for (const entry of readKeys(options, group)) entries.push(entry);
  }
  const memoryEntries = readKeys(options, MEMORY_KEYS);
  if (entries.length === 0) {
    const looks = hasSvgExportFunction(options);
    if (isObjectLike(looks)) {
      fail(
        `svg-core-adapter: reading options export probe threw: ${errorText(looks.__error)}`,
        SVG_CORE_ERROR.INVALID_OPTIONS,
        { cause: looks.__error },
      );
    }
    const looksLikeBinding = looks === true;
    if (looksLikeBinding) {
      entries.push({ key: 'source', value: options });
    } else if (memoryEntries.length > 0) {
      fail(
        'svg-core-adapter: a shared memory was provided without the unified core exports',
        SVG_CORE_ERROR.SOURCE_REQUIRED,
        { sources: memoryEntries.map((e) => e.key) },
      );
    } else {
      fail(
        'svg-core-adapter: no unified core binding provided (expected a { exports, memory } handle, exports table, wasm instance, or svgCore/unifiedCore option)',
        SVG_CORE_ERROR.SOURCE_REQUIRED,
        { namespace: 'svg' },
      );
    }
  }
  return { adapter: null, entries, memoryEntries };
}

function probeCapabilities(exportsObj, wrapperMaskInputs = []) {
  const abiRes = safeRead(exportsObj, 'air_core_abi_version');
  const capsRes = safeRead(exportsObj, 'air_core_capabilities');
  if (!abiRes.ok) {
    fail(
      `svg-core-adapter: reading exports.air_core_abi_version threw: ${errorText(abiRes.error)}`,
      SVG_CORE_ERROR.INVALID_EXPORTS,
      { exportName: 'air_core_abi_version', cause: abiRes.error },
    );
  }
  if (!capsRes.ok) {
    fail(
      `svg-core-adapter: reading exports.air_core_capabilities threw: ${errorText(capsRes.error)}`,
      SVG_CORE_ERROR.INVALID_EXPORTS,
      { exportName: 'air_core_capabilities', cause: capsRes.error },
    );
  }
  if (typeof abiRes.value !== 'function' || typeof capsRes.value !== 'function') {
    const missing = [];
    if (typeof abiRes.value !== 'function') missing.push('air_core_abi_version');
    if (typeof capsRes.value !== 'function') missing.push('air_core_capabilities');
    fail(
      `svg-core-adapter: unified core probes are missing (${missing.join(', ')}); a standalone SVG kernel without the unified core capability mask is rejected fail-closed`,
      SVG_CORE_ERROR.CORE_PROBES_MISSING,
      { missing, namespace: 'svg' },
    );
  }
  let abiVersion;
  try {
    abiVersion = abiRes.value.call(exportsObj);
  } catch (error) {
    fail(
      `svg-core-adapter: air_core_abi_version() threw: ${errorText(error)}`,
      SVG_CORE_ERROR.CORE_PROBE_FAILED,
      { exportName: 'air_core_abi_version', cause: error },
    );
  }
  if (typeof abiVersion !== 'number' || !Number.isInteger(abiVersion)
    || SVG_CORE_CORE_SUPPORTED_ABI_VERSIONS.indexOf(abiVersion) === -1) {
    fail(
      `svg-core-adapter: unsupported unified core ABI version ${describeValue(abiVersion)} (expected ${SVG_CORE_CORE_SUPPORTED_ABI_VERSIONS.join(', ')})`,
      SVG_CORE_ERROR.CORE_ABI_VERSION_MISMATCH,
      {
        exportName: 'air_core_abi_version',
        expected: SVG_CORE_CORE_ABI_VERSION,
        supported: SVG_CORE_CORE_SUPPORTED_ABI_VERSIONS,
        actual: abiVersion,
        abiVersion,
      },
    );
  }
  let rawMask;
  try {
    rawMask = capsRes.value.call(exportsObj);
  } catch (error) {
    fail(
      `svg-core-adapter: air_core_capabilities() threw: ${errorText(error)}`,
      SVG_CORE_ERROR.CORE_PROBE_FAILED,
      { exportName: 'air_core_capabilities', cause: error },
    );
  }
  const probeMask = readCapabilityMask(rawMask, 'air_core_capabilities');
  // S5-7b (M484): wrapper masks are validated against the ABI 5 known mask.
  let wrapperMask = null;
  for (const raw of wrapperMaskInputs) {
    const parsed = readCapabilityMask(raw, 'wrapper.capabilities');
    if (wrapperMask !== null && wrapperMask !== parsed) {
      fail(
        'svg-core-adapter: conflicting wrapper capability masks provided',
        SVG_CORE_ERROR.CAPABILITIES_INVALID,
        { source: 'wrapper.capabilities', reason: 'conflict' },
      );
    }
    wrapperMask = parsed;
  }
  if (wrapperMask !== null && wrapperMask !== probeMask) {
    fail(
      `svg-core-adapter: wrapper capabilities mask ${wrapperMask} disagrees with air_core_capabilities() mask ${probeMask}`,
      SVG_CORE_ERROR.CAPABILITIES_INVALID,
      {
        source: 'wrapper.capabilities',
        reason: 'mask-mismatch',
        capabilities: wrapperMask,
        probeCapabilities: probeMask,
      },
    );
  }
  const mask = wrapperMask === null ? probeMask : wrapperMask;
  // A core without CAP_SVG fails closed as CAPABILITY_MISSING.
  if ((mask & SVG_CORE_CAP_SVG) === 0) {
    fail(
      `svg-core-adapter: unified core capabilities ${mask} do not advertise the SVG namespace capability (CAP_SVG ${SVG_CORE_CAP_SVG})`,
      SVG_CORE_ERROR.CAPABILITY_MISSING,
      {
        source: 'air_core_capabilities',
        capabilities: mask,
        requiredBit: SVG_CORE_CAP_SVG,
        namespace: 'svg',
      },
    );
  }
  return { capabilities: mask, coreAbiVersion: abiVersion };
}

function probeSvgExports(exportsObj) {
  const missing = [];
  const fns = {};
  for (const name of SVG_CORE_REQUIRED_FUNCTIONS) {
    const res = safeRead(exportsObj, name);
    if (!res.ok) {
      fail(
        `svg-core-adapter: reading exports.${name} threw: ${errorText(res.error)}`,
        SVG_CORE_ERROR.INVALID_EXPORTS,
        { exportName: name, cause: res.error },
      );
    }
    if (typeof res.value !== 'function') {
      missing.push(name);
    } else {
      fns[name] = res.value;
    }
  }
  if (missing.length > 0) {
    fail(
      `svg-core-adapter: core exports are missing or not callable: ${missing.join(', ')}`,
      SVG_CORE_ERROR.MISSING_EXPORTS,
      { missing, namespace: 'svg' },
    );
  }
  let abiVersion;
  try {
    abiVersion = fns.air_svg_abi_version.call(exportsObj);
  } catch (error) {
    fail(
      `svg-core-adapter: air_svg_abi_version() threw: ${errorText(error)}`,
      SVG_CORE_ERROR.ABI_PROBE_FAILED,
      { exportName: 'air_svg_abi_version', cause: error },
    );
  }
  if (typeof abiVersion !== 'number' || !Number.isInteger(abiVersion)
    || abiVersion !== SVG_CORE_ABI_VERSION) {
    fail(
      `svg-core-adapter: unsupported SVG namespace ABI version ${describeValue(abiVersion)} (expected ${SVG_CORE_ABI_VERSION})`,
      SVG_CORE_ERROR.ABI_VERSION_MISMATCH,
      {
        exportName: 'air_svg_abi_version',
        expected: SVG_CORE_ABI_VERSION,
        actual: abiVersion,
        abiVersion,
      },
    );
  }
}

function probeSvgQuerySurface(exportsObj, memory) {
  const present = [];
  const missing = [];
  const fns = {};
  for (const name of SVG_CORE_QUERY_REQUIRED_FUNCTIONS) {
    const res = safeRead(exportsObj, name);
    if (!res.ok) {
      fail(
        `svg-core-adapter: reading exports.${name} threw: ${errorText(res.error)}`,
        SVG_CORE_ERROR.INVALID_EXPORTS,
        { exportName: name, cause: res.error },
      );
    }
    if (typeof res.value === 'function') {
      present.push(name);
      fns[name] = res.value;
    } else {
      missing.push(name);
    }
  }
  if (present.length === 0) return null;
  if (missing.length > 0) {
    fail(
      `svg-core-adapter: core exposes an incomplete air_svg_query_* surface (missing ${missing.join(', ')})`,
      SVG_CORE_ERROR.QUERY_EXPORTS_INVALID,
      { missing, namespace: 'svg' },
    );
  }
  let abiVersion;
  try {
    abiVersion = fns.air_svg_query_abi_version.call(exportsObj);
  } catch (error) {
    fail(
      `svg-core-adapter: air_svg_query_abi_version() threw: ${errorText(error)}`,
      SVG_CORE_ERROR.QUERY_PROBE_FAILED,
      { exportName: 'air_svg_query_abi_version', cause: error },
    );
  }
  if (typeof abiVersion !== 'number' || !Number.isInteger(abiVersion)
    || abiVersion !== SVG_CORE_QUERY_ABI_VERSION) {
    fail(
      `svg-core-adapter: unsupported SVG query ABI version ${describeValue(abiVersion)} (expected ${SVG_CORE_QUERY_ABI_VERSION})`,
      SVG_CORE_ERROR.QUERY_ABI_VERSION_MISMATCH,
      {
        exportName: 'air_svg_query_abi_version',
        expected: SVG_CORE_QUERY_ABI_VERSION,
        actual: abiVersion,
        abiVersion,
      },
    );
  }
  try {
    return createSvgQueryKernelAdapter(exportsObj, memory);
  } catch (error) {
    fail(
      `svg-core-adapter: air_svg_query_* exports are unusable: ${errorText(error)}`,
      SVG_CORE_ERROR.QUERY_EXPORTS_INVALID,
      { namespace: 'svg', cause: error },
    );
  }
}

function selectMemory(exportsObj, candidates, memoryEntries) {
  const memories = [];
  const push = (source, value) => {
    if (!present(value)) return;
    memories.push({ source, value });
  };
  const exportsMemory = safeRead(exportsObj, 'memory');
  if (!exportsMemory.ok) {
    fail(
      `svg-core-adapter: reading exports.memory threw: ${errorText(exportsMemory.error)}`,
      SVG_CORE_ERROR.MEMORY_INVALID,
      { source: 'exports.memory', reason: 'memory-getter', cause: exportsMemory.error },
    );
  }
  if (present(exportsMemory.value)) {
    push('exports.memory', exportsMemory.value);
  }
  let wrapperSeen = false;
  for (const candidate of candidates) {
    if (!present(candidate.wrapperMemory)) continue;
    push(wrapperSeen ? 'injected.memory' : 'injected.memory', candidate.wrapperMemory);
    wrapperSeen = true;
  }
  for (const entry of memoryEntries) push(`options.${entry.key}`, entry.value);
  if (memories.length === 0) {
    fail(
      'svg-core-adapter: no shared linear memory found (exports.memory, wrapper memory, or memory option)',
      SVG_CORE_ERROR.MEMORY_INVALID,
      { reason: 'missing' },
    );
  }
  const seen = new Set();
  let chosen = null;
  let chosenSource = null;
  for (const entry of memories) {
    validateMemoryShape(entry.value, entry.source);
    if (isObjectLike(entry.value)) {
      if (seen.has(entry.value)) continue;
      seen.add(entry.value);
    }
    if (chosen === null) {
      chosen = entry.value;
      chosenSource = entry.source;
    } else {
      fail(
        `svg-core-adapter: conflicting shared memories injected (${chosenSource} vs ${entry.source})`,
        SVG_CORE_ERROR.MEMORY_MISMATCH,
        { sources: [chosenSource, entry.source] },
      );
    }
  }
  return chosen;
}

function statusNameOf(code) {
  if (DECODE_ERROR_NAMES[code]) return DECODE_ERROR_NAMES[code];
  if (OPTION_ERROR_NAMES[code]) return OPTION_ERROR_NAMES[code];
  switch (code) {
    case 0: return 'OK';
    case 1: return 'BAD_HANDLE';
    case 2: return 'INVALID_ARGUMENT';
    case 3: return 'BAD_POINTER';
    case 4: return 'INPUT_NOT_SET';
    default: return 'UNKNOWN';
  }
}

function mapStatusError(status, phase) {
  const name = statusNameOf(status);
  const details = { status, statusName: name, phase };
  if (status >= 100 && status <= 123) {
    return new SvgCoreAdapterError(
      `svg-core-adapter: SVG1 input rejected (status ${status} ${name})`,
      SVG_CORE_ERROR.INPUT_REJECTED,
      details,
    );
  }
  if (status >= 200 && status <= 203) {
    return new SvgCoreAdapterError(
      `svg-core-adapter: serializer option rejected (status ${status} ${name})`,
      SVG_CORE_ERROR.OPTION_REJECTED,
      details,
    );
  }
  if (status === 1) {
    return new SvgCoreAdapterError(
      `svg-core-adapter: core rejected an invalid session handle (status 1 BAD_HANDLE)`,
      SVG_CORE_ERROR.BAD_HANDLE,
      details,
    );
  }
  if (status === 2 || status === 3) {
    return new SvgCoreAdapterError(
      `svg-core-adapter: core rejected an invalid pointer/length argument (status ${status} ${name})`,
      SVG_CORE_ERROR.BAD_POINTER,
      details,
    );
  }
  if (status === 4) {
    return new SvgCoreAdapterError(
      'svg-core-adapter: air_svg_serialize reported no input stored',
      SVG_CORE_ERROR.SERIALIZE_FAILED,
      details,
    );
  }
  return new SvgCoreAdapterError(
    `svg-core-adapter: core returned unexpected status ${status} (${name})`,
    SVG_CORE_ERROR.SERIALIZE_FAILED,
    details,
  );
}

function requireU32Status(value, exportName) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new SvgCoreAdapterError(
      `svg-core-adapter: ${exportName}() returned an invalid status (${describeValue(value)})`,
      SVG_CORE_ERROR.INVALID_RESULT,
      { exportName, actual: value },
    );
  }
  return value;
}

function coerceWords(words) {
  if (words instanceof Uint32Array) return words;
  if (words instanceof Int32Array) {
    const out = new Uint32Array(words.length);
    for (let i = 0; i < words.length; i += 1) out[i] = words[i] >>> 0;
    return out;
  }
  if (Array.isArray(words)) {
    for (let i = 0; i < words.length; i += 1) {
      const w = words[i];
      if (typeof w !== 'number' || !Number.isInteger(w) || w < 0 || w > 0xffffffff) {
        fail(
          `svg-core-adapter: SVG1 input word ${i} must be an unsigned 32-bit integer`,
          SVG_CORE_ERROR.INVALID_WORDS,
          { reason: 'invalid-word', index: i },
        );
      }
    }
    const out = new Uint32Array(words.length);
    for (let i = 0; i < words.length; i += 1) out[i] = words[i];
    return out;
  }
  fail(
    'svg-core-adapter: SVG1 input must be an array of u32 words, Uint32Array, or Int32Array',
    SVG_CORE_ERROR.INVALID_WORDS,
    { reason: 'not-word-stream' },
  );
  return null;
}

export function isSvgCoreAdapter(value) {
  return Boolean(value) && typeof value === 'object' && value[ADAPTER_BRAND] === true;
}

function createAdapter(exportsObj, memory, capabilities, coreAbiVersion, queryKernel = null) {
  let disposed = false;
  const callExport = (name, args) => {
    const res = safeRead(exportsObj, name);
    if (!res.ok) {
      fail(
        `svg-core-adapter: reading core export ${name} threw: ${errorText(res.error)}`,
        SVG_CORE_ERROR.EXPORT_CALL_FAILED,
        { exportName: name, cause: res.error },
      );
    }
    const fn = res.value;
    if (typeof fn !== 'function') {
      fail(
        `svg-core-adapter: core export ${name} is missing or not callable`,
        SVG_CORE_ERROR.MISSING_EXPORTS,
        { exportName: name },
      );
    }
    try {
      return fn.apply(exportsObj, args);
    } catch (error) {
      fail(
        `svg-core-adapter: ${name}() threw: ${errorText(error)}`,
        SVG_CORE_ERROR.EXPORT_CALL_FAILED,
        { exportName: name, cause: error },
      );
    }
    return undefined;
  };

  const currentBuffer = () => {
    const res = safeRead(memory, 'buffer');
    if (!res.ok) {
      fail(
        'svg-core-adapter: reading shared memory buffer threw',
        SVG_CORE_ERROR.MEMORY_INVALID,
        { reason: 'invalid-buffer', cause: res.error },
      );
    }
    if (!checkArrayBufferLike(res.value, 'shared memory')) {
      fail(
        'svg-core-adapter: shared memory buffer is no longer a live ArrayBuffer',
        SVG_CORE_ERROR.MEMORY_INVALID,
        { reason: 'invalid-buffer' },
      );
    }
    return res.value;
  };

  const serializeWords = (words) => {
    if (disposed) {
      fail('svg-core-adapter: adapter is disposed', SVG_CORE_ERROR.INVALID_OPTIONS, { reason: 'disposed' });
    }
    const viewWords = coerceWords(words);
    const wordCount = viewWords.length;
    if (wordCount > SVG_CORE_MAX_INPUT_WORDS) {
      fail(
        `svg-core-adapter: SVG1 input ${wordCount} words exceeds the ${SVG_CORE_MAX_INPUT_BYTES} byte cap`,
        SVG_CORE_ERROR.INPUT_TOO_LARGE,
        { length: wordCount },
      );
    }
    const byteLen = wordCount * 4;
    const newHandle = callExport('air_svg_session_new', []);
    if (typeof newHandle !== 'number' || !Number.isInteger(newHandle)
      || newHandle <= 0 || newHandle > 0xffffffff) {
      fail(
        `svg-core-adapter: air_svg_session_new() returned an invalid handle (${describeValue(newHandle)})`,
        SVG_CORE_ERROR.SESSION_ALLOC_FAILED,
        { exportName: 'air_svg_session_new', actual: newHandle },
      );
    }
    const handle = newHandle;
    let result = null;
    let failure = null;
    try {
      let ptr = 0;
      if (wordCount > 0) {
        const ensurePtr = callExport('air_svg_input_ensure', [byteLen]);
        if (typeof ensurePtr !== 'number' || !Number.isInteger(ensurePtr)
          || ensurePtr <= 0 || ensurePtr > 0xffffffff) {
          fail(
            `svg-core-adapter: air_svg_input_ensure(${byteLen}) failed (${describeValue(ensurePtr)})`,
            SVG_CORE_ERROR.INPUT_STAGE_FAILED,
            { exportName: 'air_svg_input_ensure', length: byteLen, actual: ensurePtr },
          );
        }
        ptr = ensurePtr;
        let buffer = currentBuffer();
        let byteLength = buffer.byteLength;
        if (ptr > byteLength || byteLen > byteLength - ptr) {
          fail(
            `svg-core-adapter: staged input pointer ${ptr}+${byteLen} is outside linear memory (${byteLength} bytes)`,
            SVG_CORE_ERROR.POINTER_INVALID,
            { ptr, length: byteLen, memoryBytes: byteLength },
          );
        }
        const dataView = new DataView(buffer);
        for (let i = 0; i < wordCount; i += 1) {
          dataView.setUint32(ptr + i * 4, viewWords[i] >>> 0, true);
        }
        // Staging never grows memory for equal-size requests, but re-read
        // the live buffer before the call that consumes the pointer.
        buffer = currentBuffer();
        byteLength = buffer.byteLength;
        if (ptr > byteLength || byteLen > byteLength - ptr) {
          fail(
            `svg-core-adapter: staged input pointer ${ptr}+${byteLen} is outside linear memory (${byteLength} bytes)`,
            SVG_CORE_ERROR.POINTER_INVALID,
            { ptr, length: byteLen, memoryBytes: byteLength },
          );
        }
      }
      const setStatus = requireU32Status(
        callExport('air_svg_set_input', [handle, ptr, wordCount]),
        'air_svg_set_input',
      );
      if (setStatus !== SVG_CORE_STATUS.OK) {
        throw mapStatusError(setStatus, 'set_input');
      }
      const serializeStatus = requireU32Status(
        callExport('air_svg_serialize', [handle]),
        'air_svg_serialize',
      );
      if (serializeStatus !== SVG_CORE_STATUS.OK) {
        throw mapStatusError(serializeStatus, 'serialize');
      }
      const lastStatus = requireU32Status(
        callExport('air_svg_last_status', [handle]),
        'air_svg_last_status',
      );
      if (lastStatus !== SVG_CORE_STATUS.OK) {
        throw new SvgCoreAdapterError(
          `svg-core-adapter: air_svg_last_status() reported ${lastStatus} after a successful serialize`,
          SVG_CORE_ERROR.INVALID_RESULT,
          { exportName: 'air_svg_last_status', status: lastStatus, statusName: statusNameOf(lastStatus) },
        );
      }
      const lenRaw = callExport('air_svg_output_len', [handle]);
      if (typeof lenRaw !== 'number' || !Number.isInteger(lenRaw) || lenRaw < 0 || lenRaw > 0xffffffff) {
        throw new SvgCoreAdapterError(
          `svg-core-adapter: air_svg_output_len() returned an invalid length (${describeValue(lenRaw)})`,
          SVG_CORE_ERROR.INVALID_RESULT,
          { exportName: 'air_svg_output_len', actual: lenRaw },
        );
      }
      if (lenRaw === 0) {
        throw new SvgCoreAdapterError(
          'svg-core-adapter: core returned an empty output buffer for a successful serialize',
          SVG_CORE_ERROR.MALFORMED_OUTPUT,
          { reason: 'empty-output' },
        );
      }
      const outPtr = callExport('air_svg_output_ptr', [handle]);
      if (typeof outPtr !== 'number' || !Number.isInteger(outPtr)
        || outPtr <= 0 || outPtr > 0xffffffff) {
        throw new SvgCoreAdapterError(
          `svg-core-adapter: air_svg_output_ptr() returned an invalid pointer (${describeValue(outPtr)}) with length ${lenRaw}`,
          SVG_CORE_ERROR.MALFORMED_OUTPUT,
          { reason: 'invalid-output-pointer', ptr: outPtr, length: lenRaw },
        );
      }
      const buffer = currentBuffer();
      const memoryBytes = buffer.byteLength;
      if (outPtr > memoryBytes || lenRaw > memoryBytes - outPtr) {
        throw new SvgCoreAdapterError(
          `svg-core-adapter: output pointer ${outPtr}+${lenRaw} is outside linear memory (${memoryBytes} bytes)`,
          SVG_CORE_ERROR.MALFORMED_OUTPUT,
          { reason: 'output-out-of-bounds', ptr: outPtr, length: lenRaw, memoryBytes },
        );
      }
      const bytes = new Uint8Array(buffer, outPtr, lenRaw).slice();
      let markup;
      try {
        markup = decodeUtf8(bytes);
      } catch (error) {
        throw new SvgCoreAdapterError(
          `svg-core-adapter: core output is not valid UTF-8 (${errorText(error)})`,
          SVG_CORE_ERROR.INVALID_UTF8,
          { reason: 'invalid-utf8', length: lenRaw, cause: error },
        );
      }
      if (!/^<svg[\s/>]/.test(markup)) {
        throw new SvgCoreAdapterError(
          'svg-core-adapter: core output does not start with an <svg> root element',
          SVG_CORE_ERROR.MALFORMED_OUTPUT,
          { reason: 'root-not-svg', length: lenRaw },
        );
      }
      result = { markup, bytes, byteLength: lenRaw };
    } catch (error) {
      failure = error;
    }
    let freeFailure = null;
    try {
      const freeStatus = exportsObj.air_svg_session_free(handle);
      if (freeStatus !== 0 && failure === null) {
        freeFailure = new SvgCoreAdapterError(
          `svg-core-adapter: air_svg_session_free(${handle}) returned ${describeValue(freeStatus)}`,
          SVG_CORE_ERROR.SESSION_FREE_FAILED,
          { exportName: 'air_svg_session_free', status: freeStatus },
        );
      }
    } catch (error) {
      if (failure === null) {
        freeFailure = new SvgCoreAdapterError(
          `svg-core-adapter: air_svg_session_free() threw: ${errorText(error)}`,
          SVG_CORE_ERROR.EXPORT_CALL_FAILED,
          { exportName: 'air_svg_session_free', cause: error },
        );
      }
    }
    if (failure !== null) throw failure;
    if (freeFailure !== null) throw freeFailure;
    return result;
  };

  const adapter = {
    name: SVG_CORE_ADAPTER_NAME,
    namespace: SVG_CORE_NAMESPACE,
    backend: SVG_CORE_BACKEND,
    abiVersion: SVG_CORE_ABI_VERSION,
    coreAbiVersion,
    capabilities,
    exports: exportsObj,
    memory,
    queryKernel,
    hasQueryKernel: queryKernel !== null,
    queryAbiVersion: queryKernel === null ? null : queryKernel.abiVersion,
    serializeWords,
    serializeSvg1(words) {
      return serializeWords(words).markup;
    },
    serializePacked(words) {
      return serializeWords(words).markup;
    },
    serializeSvgNode(node, options = {}) {
      const words = packSvg1(node, options);
      return serializeWords(words).markup;
    },
    report() {
      return Object.freeze({
        adapter: SVG_CORE_ADAPTER_NAME,
        namespace: SVG_CORE_NAMESPACE,
        backend: SVG_CORE_BACKEND,
        abiVersion: SVG_CORE_ABI_VERSION,
        coreAbiVersion,
        capabilities,
        requiredBit: SVG_CORE_CAP_SVG,
        exports: SVG_CORE_REQUIRED_FUNCTIONS.length,
        queryKernel: queryKernel !== null,
        queryAbiVersion: queryKernel === null ? null : queryKernel.abiVersion,
        disposed,
      });
    },
    dispose() {
      if (disposed) return Object.freeze({ disposed: true, alreadyDisposed: true });
      disposed = true;
      return Object.freeze({ disposed: true, alreadyDisposed: false });
    },
  };
  Object.defineProperty(adapter, ADAPTER_BRAND, { value: true, enumerable: false });
  return Object.freeze(adapter);
}

const decodeUtf8 = decodeUtf8Strict;

/**
 * Create (validate) an SVG core adapter from a unified core binding or an
 * existing adapter. Fail-closed on every malformed / conflicting input and
 * when the core lacks `CAP_SVG`.
 */
export function createSvgCoreAdapter(options) {
  if (isSvgCoreAdapter(options)) return options;
  if (!isObjectLike(options) || Array.isArray(options)) {
    fail(
      `svg-core-adapter: options must be an object with a unified core binding, got ${describeValue(options)}`,
      SVG_CORE_ERROR.INVALID_OPTIONS,
    );
  }
  const resolved = resolveBindingSources(options);
  if (resolved.adapter !== null) return resolved.adapter;
  const entries = resolved.entries;
  const memoryEntries = resolved.memoryEntries || [];
  const candidates = [];
  for (const entry of entries) {
    const candidate = extractInjectedBinding(entry.value);
    if (candidate === null) {
      fail(
        `svg-core-adapter: ${entry.key} is not an exports table, wasm instance, bootstrap binding, or { exports, memory } handle`,
        SVG_CORE_ERROR.INVALID_SOURCE,
        { key: entry.key },
      );
    }
    if (candidate.__error !== undefined) {
      fail(
        `svg-core-adapter: reading ${entry.key} binding property threw: ${errorText(candidate.__error)}`,
        SVG_CORE_ERROR.INVALID_SOURCE,
        { key: entry.key, cause: candidate.__error },
      );
    }
    candidates.push({ key: entry.key, ...candidate });
  }
  const primary = candidates[0];
  for (let i = 1; i < candidates.length; i += 1) {
    if (candidates[i].exports !== primary.exports) {
      fail(
        `svg-core-adapter: options provide conflicting core bindings (${entries.map((e) => e.key).join(', ')})`,
        SVG_CORE_ERROR.INJECTION_CONFLICT,
        { conflict: entries.map((e) => e.key) },
      );
    }
  }
  const exportsObj = primary.exports;
  if (!isObjectLike(exportsObj) || Array.isArray(exportsObj)) {
    fail(
      `svg-core-adapter: core exports must be an object, got ${describeValue(exportsObj)}`,
      SVG_CORE_ERROR.INVALID_EXPORTS,
    );
  }
  // Capability / core ABI gate runs before any SVG export is touched: a core
  // without CAP_SVG fails closed even if it happens to expose odd exports.
  const wrapperCapabilities = [];
  for (const candidate of candidates) {
    if (!present(candidate.capabilities)) continue;
    wrapperCapabilities.push(candidate.capabilities);
  }
  const probe = probeCapabilities(exportsObj, wrapperCapabilities);
  probeSvgExports(exportsObj);
  const memory = selectMemory(exportsObj, candidates, memoryEntries);
  const queryKernel = probeSvgQuerySurface(exportsObj, memory);
  return createAdapter(
    exportsObj,
    memory,
    probe.capabilities,
    probe.coreAbiVersion,
    queryKernel,
  );
}

function extractCoreOptionValues(options) {
  const out = {};
  let any = false;
  for (const key of SVG_CORE_OPTION_KEYS) {
    const res = safeRead(options, key);
    if (!res.ok) {
      fail(
        `svg-core-adapter: options.${key} getter threw: ${errorText(res.error)}`,
        SVG_CORE_ERROR.INVALID_OPTIONS,
        { key, cause: res.error },
      );
    }
    if (present(res.value)) {
      out[key] = res.value;
      any = true;
    }
  }
  return any ? out : null;
}

/**
 * Snapshot the core-binding keys from an option bag (used by registry /
 * raster-cache / production serialize entry). Returns null when none present.
 */
export function extractSvgCoreOptions(options) {
  if (!isObjectLike(options) || Array.isArray(options)) return null;
  return extractCoreOptionValues(options);
}

let configuredAdapter = null;
let configuredQueryKernel = null;

const SVG_QUERY_KERNEL_REQUIRED_METHODS = Object.freeze([
  'resolveVarTokens',
  'resolveVarTokenValue',
  'customScope',
  'intrinsicSizeOf',
  'aspectRatioOf',
  'cssWidthPxOf',
  'resolvedStyleSignature',
]);

/**
 * Install the default unified-core binding used by production entry points.
 * On ABI 5 unified core the `air_svg_query_*` surface (svg-query) is required:
 * the SVG query helpers route through the kernel. A missing or partial query
 * kernel fails closed with a typed `SvgCoreAdapterError` (`QUERY_EXPORTS_INVALID`)
 * and leaves any previously configured adapter and active query kernel
 * untouched.
 */
export function configureSvgCore(source) {
  const adapter = createSvgCoreAdapter(source);
  const kernel = adapter && adapter.queryKernel;
  const missingMethods = kernel && (typeof kernel === 'object' || typeof kernel === 'function')
    ? SVG_QUERY_KERNEL_REQUIRED_METHODS.filter((name) => typeof kernel[name] !== 'function')
    : [...SVG_QUERY_KERNEL_REQUIRED_METHODS];
  if (!kernel || missingMethods.length > 0) {
    fail(
      kernel
        ? `svg-core-adapter: core query kernel is incomplete (missing methods ${missingMethods.join(', ')})`
        : 'svg-core-adapter: ABI 5 unified core must expose the air_svg_query_* query kernel surface',
      SVG_CORE_ERROR.QUERY_EXPORTS_INVALID,
      { missing: missingMethods, namespace: 'svg-query', reason: kernel ? 'incomplete-query-kernel' : 'query-kernel-required' },
    );
  }
  configureSvgQueryKernel(kernel);
  configuredAdapter = adapter;
  configuredQueryKernel = kernel;
  return adapter;
}

export function getConfiguredSvgCore() {
  return configuredAdapter;
}

export function clearConfiguredSvgCore() {
  configuredAdapter = null;
  if (configuredQueryKernel !== null && getSvgQueryKernel() === configuredQueryKernel) {
    configureSvgQueryKernel(null);
  }
  configuredQueryKernel = null;
}

/**
 * Resolve the adapter for a production call: explicit per-call / per-factory
 * binding options win over the module-configured default; with neither the
 * call fails closed with `SVG_CORE_ADAPTER_CORE_REQUIRED`.
 */
export function resolveSvgCoreAdapter(options) {
  if (isSvgCoreAdapter(options)) return options;
  if (isObjectLike(options) && !Array.isArray(options)) {
    const coreOptions = extractCoreOptionValues(options);
    if (coreOptions !== null) return createSvgCoreAdapter(coreOptions);
  }
  if (configuredAdapter !== null) return configuredAdapter;
  fail(
    'svg-core-adapter: no unified core bound; load the ABI v5 core via src/air-kernel-core core-loader and pass svgCore/unifiedCore or call configureSvgCore(core)',
    SVG_CORE_ERROR.CORE_REQUIRED,
    { namespace: 'svg', requiredBit: SVG_CORE_CAP_SVG },
  );
  return null;
}
