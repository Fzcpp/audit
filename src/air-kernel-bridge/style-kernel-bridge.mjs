/**
 * Standalone JS adapter for the style kernel namespace linked into the unified
 * core (`crates/audit-core/dist/audit_core.wasm`, core ABI 5, 0 imports).
 * The former standalone artifact (`crates/audit-style-kernel/dist/audit_style_kernel.wasm`)
 * is retired; `STYLE_KERNEL_WASM_RELATIVE_PATH` now points at the unified core.
 *
 * Pure ESM leaf for browser and WeChat mini-game bundles: zero host built-ins,
 * zero DOM access, zero host encoding globals, no dynamic code generation, LF
 * endings. The adapter never touches a filesystem: callers supply the committed
 * wasm bytes (bundled/embedded bytes via `wasmBytes` / `embeddedBytes`), a
 * `loadBytes` function (sync or async) returning those bytes, a
 * `WebAssembly.Module`, already-instantiated exports, or a unified-core
 * `{ exports, memory }` binding. Unified-core bindings are accepted as:
 *   - `styleKernelCore` / `core` / `unifiedCore`: a `{ exports, memory }`
 *     wrapper, a `WebAssembly.Instance`, or a raw exports table;
 *   - `wasmExports` / `styleKernelExports` / `coreExports` / `exports` and
 *     `wasmInstance` / `styleKernelInstance` / `instance`;
 *   - `memory` / `sharedMemory` / `wasmMemory` / `styleKernelMemory` /
 *     `coreMemory` (shared linear memory; must match any memory carried by
 *     the exports/binding);
 *   - a `loadBytes` / `loadWasmBytes` loader returning any of the above
 *     shapes (sync or async).
 * Aliases that normalize to the same exports table and memory object are one
 * binding; conflicting bindings or memories fail closed with typed errors.
 *
 * ABI surface consumed (mirrors `crates/audit-style-kernel/src/abi.rs`):
 *   air_style_abi_version / session_new / session_free / input_ensure /
 *   input_ptr / register_rules / set_tree / resolve / node_count /
 *   styles_ptr / errors_ptr / recomputed_count / side_bytes_ptr /
 *   side_bytes_len / side_row_count.
 *
 * Inputs: APR1 v1 precompiled rules bytes (native decode) + AST1 tree snapshot
 * bytes (encoded here by `encodeTree`, byte-identical to the M15 test harness;
 * optional `safeAreaInsets` sets `TREE_FLAG_SAFE_AREA_INSETS` and appends the
 * four f64 insets top/right/bottom/left after the header flags, M236).
 * Outputs: one 128-word StyleRecord v2 row per AST1 node (copied out as
 * `Uint32Array`s), per-row typed error codes, the non-canonical UST1 v1
 * side-table stream decoded into the raw JS emitter row shapes (including the
 * M236 gridTracks rows) plus the string intern pools (`resources`,
 * `fontFamilies`, `keyframes`, `properties`, and the optional `gridLineNames`
 * pool when named grid lines exist), and `sideRowCounts` cross-checked against
 * the decoded tables. `decodeSideTables` magic-dispatches: `UST1` streams use
 * `decodeUst1SideTables`; legacy `SST1` v2 dumps (committed `audit-core`
 * dist until its next rebuild, migration tests) stay decodable through the
 * legacy SST1 decoder (accepting gridTracks rows and the optional fifth
 * `gridLineNames` pool too).
 *
 * Fail-closed semantics: invalid wasm sources, missing exports, bad ABI
 * version, rejected APR1/AST1 inputs, ABI status errors and out-of-slice node
 * errors all surface as `StyleKernelError` with a stable `code` (and the wasm
 * numeric `status` where applicable); no error is collapsed into a silent
 * default. Row errors 1/2 keep the kernel's zeroed record and are reported in
 * `result.nodeErrors`; `resolve()` throws unless `allowNodeErrors: true`.
 *
 * M254 handoff: when the injected core is ABI v3 or v4 (v3-or-better) with
 * `CAP_ARENA_HANDOFF` and
 * `air_style_publish_segments` / `air_style_segment_id`,
 * `session.publishSegments()` / `session.segmentId(kind)` and
 * `bridge.resolveToSegments()` publish the resolved output as `STYLE_ROWS`
 * (kind 1) / `STYLE_UST1` (kind 2) handoff segments and return ids without
 * slicing rows or decoding UST1 to JS; v1/v2/standalone bindings fail closed
 * with `HANDOFF_UNAVAILABLE`. `resolve()` / `readOutputs()` stay the JS-output
 * path.
 *
 * M264 content-info: a standalone style kernel built with the default-off
 * `content-info` cargo feature (M252) exposes three extra exports
 * (`air_style_content_count` / `air_style_content_ptr` /
 * `air_style_content_len`) carrying a per-node `SCT1` v1 content table
 * (`decodeSct1ContentTable`). When all three exports are present,
 * `readOutputs()` decodes the table fail-closed and adds `contentRows`
 * (array aligned with the AST1 node index: `null` for absent rows, otherwise
 * `{ kind, raw, text, unsupported }`), `contentTable` and `contentBytes`;
 * when none are present these fields are `undefined` (not an error). A
 * partial export surface fails closed with `MISSING_EXPORT`. The committed
 * default / `abi-v3` dist and the unified-core profiles do not enable
 * `content-info`, so their bindings keep `contentInfoAvailable === false`.
 */

import { SIDE_TABLE_KIND } from '../air-contracts/style-side-tables-core.mjs';
import { STYLE_RECORD_V2_STRIDE_WORDS } from '../air-contracts/style-record-v2.mjs';
import { UST1_FLAG_CANONICAL_SORTED_ROWS, decodeUst1 } from '../air-contracts/ust1-codec.mjs';
import { CORE_WASM_RELATIVE_PATH } from '../air-kernel-core/core-loader.mjs';
import {
  CORE_HANDOFF_CAPABILITY,
  CORE_HANDOFF_KNOWN_CAPABILITIES,
  SEGMENT_KIND,
  styleStatusToSegmentError,
} from '../air-kernel-core/handoff-segments.mjs';

export const STYLE_KERNEL_WASM_RELATIVE_PATH = CORE_WASM_RELATIVE_PATH;
export const STYLE_KERNEL_ABI_VERSION = 1;
export const STYLE_KERNEL_HANDOFF_EXPORTS = Object.freeze([
  'air_style_publish_segments',
  'air_style_segment_id',
]);
export const STYLE_KERNEL_HANDOFF_STATUS = Object.freeze({
  OK: 0,
  BAD_HANDLE: 10,
  OUTPUT_NOT_RESOLVED: 22,
  ERROR_BASE: 31,
  ERROR_MAX: 41,
});
export const STYLE_KERNEL_HANDOFF_SEGMENT_KIND = Object.freeze({
  STYLE_ROWS: SEGMENT_KIND.STYLE_ROWS,
  STYLE_UST1: SEGMENT_KIND.STYLE_UST1,
});
export const STYLE_KERNEL_CORE_CAP_STYLE = 1 << 2;
export const STYLE_KERNEL_CORE_KNOWN_MASK_V2 = 0xffe;
export const STYLE_KERNEL_CORE_KNOWN_MASK_V3 = CORE_HANDOFF_KNOWN_CAPABILITIES;
// M376: core ABI v4 adds CAP_RENDER_FILTERS_GROUPS 0x2000 and
// CAP_RENDER_RESOURCES 0x4000 -> known mask 0x7ffe.
export const STYLE_KERNEL_CORE_KNOWN_MASK_V4 = 0x7ffe;
// ABI 5 (the only committed core profile since M483) keeps bits 1..30 known
// (0x7ffffffe); the retired v2/v3/v4 masks above stay as historical constants.
export const STYLE_KERNEL_CORE_KNOWN_MASK_V5 = CORE_HANDOFF_KNOWN_CAPABILITIES;
export const STYLE_KERNEL_RECORD_WORDS = STYLE_RECORD_V2_STRIDE_WORDS;
export const STYLE_KERNEL_SIDE_TABLE_COUNT = SIDE_TABLE_KIND.length;
export const STYLE_KERNEL_SST1_VERSION = 2;
export const STYLE_KERNEL_SST1_STRING_POOLS = Object.freeze(['resources', 'fontFamilies', 'keyframes', 'properties']);
export const STYLE_KERNEL_SST1_STRING_POOL_COUNT = STYLE_KERNEL_SST1_STRING_POOLS.length;
export const STYLE_KERNEL_SST1_GRID_LINE_NAMES_POOL = 'gridLineNames';
export const STYLE_KERNEL_SST1_STRING_POOL_COUNT_WITH_GRID_LINE_NAMES = STYLE_KERNEL_SST1_STRING_POOL_COUNT + 1;
export const STYLE_KERNEL_UST1_MAGIC = 'UST1';
export const STYLE_KERNEL_UST1_VERSION = 1;
export const STYLE_KERNEL_SCT1_MAGIC = 'SCT1';
export const STYLE_KERNEL_SCT1_VERSION = 1;
export const STYLE_KERNEL_SCT1_HEADER_BYTES = 24;
export const STYLE_KERNEL_SCT1_ROW_BYTES = 16;
export const STYLE_KERNEL_SCT1_FLAGS_KNOWN = 0;
export const STYLE_KERNEL_CONTENT_KIND = Object.freeze({
  ABSENT: 0,
  STRING: 1,
  NONE: 2,
  NORMAL: 3,
  UNSUPPORTED: 4,
});
export const STYLE_KERNEL_CONTENT_KIND_NAMES = Object.freeze({
  1: 'string',
  2: 'none',
  3: 'normal',
  4: 'unsupported',
});
export const STYLE_KERNEL_CONTENT_UNSUPPORTED_CODE_NAMES = Object.freeze({
  1: 'attr',
  2: 'counter',
  3: 'counters',
  4: 'url',
  5: 'open-quote',
  6: 'close-quote',
  7: 'no-open-quote',
  8: 'no-close-quote',
});
export const STYLE_KERNEL_CONTENT_EXPORTS = Object.freeze([
  'air_style_content_count',
  'air_style_content_ptr',
  'air_style_content_len',
]);

export const TREE_FLAG_UA_DEFAULTS = 1 << 0;
export const TREE_FLAG_SCHEMA_REV1 = 1 << 1;
export const TREE_FLAG_SAFE_AREA_INSETS = 1 << 2;
export const TREE_FLAG_SCHEMA_REV2 = 1 << 4;
export const TREE_FLAG_SCHEMA_REV3 = 1 << 5;

export const STYLE_KERNEL_REQUIRED_EXPORTS = Object.freeze([
  'memory',
  'air_style_abi_version',
  'air_style_session_new',
  'air_style_session_free',
  'air_style_input_ensure',
  'air_style_input_ptr',
  'air_style_register_rules',
  'air_style_set_tree',
  'air_style_resolve',
  'air_style_node_count',
  'air_style_styles_ptr',
  'air_style_errors_ptr',
  'air_style_recomputed_count',
  'air_style_side_bytes_ptr',
  'air_style_side_bytes_len',
  'air_style_side_row_count',
]);

export const STYLE_KERNEL_STATUS = Object.freeze({
  OK: 0,
  BAD_HANDLE: 10,
  OUT_OF_BOUNDS: 11,
  RULES_NOT_SET: 20,
  TREE_NOT_SET: 21,
  SIDE_ENCODE_FAILED: 30,
  TREE_ERROR_BASE: 100,
});

export const STYLE_KERNEL_APR1_ERROR = Object.freeze({
  TRUNCATED: 1,
  BAD_MAGIC: 2,
  BAD_VERSION: 3,
  BAD_FLAGS: 4,
  LIMIT: 5,
  BAD_TAG: 6,
  BAD_VALUE: 7,
  NON_FINITE: 8,
  TRAILING: 9,
});

export const STYLE_KERNEL_TREE_ERROR = Object.freeze({
  MAGIC: 1,
  VERSION: 2,
  TRUNCATED: 3,
  LIMIT: 4,
  BAD_PARENT: 5,
  BAD_KIND: 6,
  BAD_FLAG: 7,
});

export const STYLE_KERNEL_NODE_ERROR = Object.freeze({
  NONE: 0,
  NON_REPRESENTABLE: 1,
  UNSUPPORTED: 2,
});

export const STYLE_KERNEL_ERROR = Object.freeze({
  INVALID_OPTIONS: 'STYLE_KERNEL_INVALID_OPTIONS',
  INVALID_WASM_SOURCE: 'STYLE_KERNEL_INVALID_WASM_SOURCE',
  WASM_UNAVAILABLE: 'STYLE_KERNEL_WASM_UNAVAILABLE',
  WASM_COMPILE_FAILED: 'STYLE_KERNEL_WASM_COMPILE_FAILED',
  WASM_INSTANTIATE_FAILED: 'STYLE_KERNEL_WASM_INSTANTIATE_FAILED',
  ASYNC_LOAD_REQUIRED: 'STYLE_KERNEL_ASYNC_LOAD_REQUIRED',
  MISSING_EXPORT: 'STYLE_KERNEL_MISSING_EXPORT',
  ABI_VERSION_MISMATCH: 'STYLE_KERNEL_ABI_VERSION_MISMATCH',
  INVALID_BYTES: 'STYLE_KERNEL_INVALID_BYTES',
  INVALID_TREE: 'STYLE_KERNEL_INVALID_TREE',
  APR1_REJECTED: 'STYLE_KERNEL_APR1_REJECTED',
  TREE_REJECTED: 'STYLE_KERNEL_TREE_REJECTED',
  BAD_HANDLE: 'STYLE_KERNEL_BAD_HANDLE',
  OUT_OF_BOUNDS: 'STYLE_KERNEL_OUT_OF_BOUNDS',
  RULES_NOT_SET: 'STYLE_KERNEL_RULES_NOT_SET',
  TREE_NOT_SET: 'STYLE_KERNEL_TREE_NOT_SET',
  RESOLVE_FAILED: 'STYLE_KERNEL_RESOLVE_FAILED',
  NODE_NON_REPRESENTABLE: 'STYLE_KERNEL_NODE_NON_REPRESENTABLE',
  NODE_UNSUPPORTED: 'STYLE_KERNEL_NODE_UNSUPPORTED',
  NODE_ERROR: 'STYLE_KERNEL_NODE_ERROR',
  NOT_RESOLVED: 'STYLE_KERNEL_NOT_RESOLVED',
  DISPOSED: 'STYLE_KERNEL_DISPOSED',
  SST1_INVALID: 'STYLE_KERNEL_SST1_INVALID',
  UST1_INVALID: 'STYLE_KERNEL_UST1_INVALID',
  SCT1_INVALID: 'STYLE_KERNEL_SCT1_INVALID',
  SCX1_INVALID: 'STYLE_KERNEL_SCX1_INVALID',
  SCR1_INVALID: 'STYLE_KERNEL_SCR1_INVALID',
  SIDE_ENCODE_FAILED: 'STYLE_KERNEL_SIDE_ENCODE_FAILED',
  ABI_VIOLATION: 'STYLE_KERNEL_ABI_VIOLATION',
  INJECTION_CONFLICT: 'STYLE_KERNEL_INJECTION_CONFLICT',
  MEMORY_INVALID: 'STYLE_KERNEL_MEMORY_INVALID',
  MEMORY_CONFLICT: 'STYLE_KERNEL_MEMORY_CONFLICT',
  HANDOFF_UNAVAILABLE: 'STYLE_KERNEL_HANDOFF_UNAVAILABLE',
  HANDOFF_REJECTED: 'STYLE_KERNEL_HANDOFF_REJECTED',
});

function invertCodeMap(map) {
  const out = {};
  for (const [name, code] of Object.entries(map)) out[code] = name;
  return Object.freeze(out);
}

const APR1_ERROR_NAMES = invertCodeMap(STYLE_KERNEL_APR1_ERROR);
const TREE_ERROR_NAMES = invertCodeMap(STYLE_KERNEL_TREE_ERROR);
const NODE_ERROR_NAMES = invertCodeMap(STYLE_KERNEL_NODE_ERROR);

const NODE_ERROR_MESSAGES = Object.freeze({
  1: 'non-representable in the rev-0 128-word StyleRecord v2 schema',
  2: 'unsupported feature in the style kernel slice',
});

const PSEUDO_BITS = Object.freeze({
  hover: 1 << 0,
  active: 1 << 1,
  focus: 1 << 2,
  'focus-visible': 1 << 3,
  'focus-within': 1 << 4,
  disabled: 1 << 5,
  checked: 1 << 6,
  enabled: 1 << 7,
});

const INTERNAL_EXPORTS = Symbol('styleKernelBridgeExports');

export class StyleKernelError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'StyleKernelError';
    this.code = code;
    const detailObject = details && typeof details === 'object' ? { ...details } : {};
    const status = detailObject.status === undefined ? null : detailObject.status;
    this.status = status;
    this.details = Object.freeze(detailObject);
    if (detailObject.cause !== undefined) this.cause = detailObject.cause;
  }
}

/**
 * Typed description of a per-row kernel error code (0 OK, 1 non-representable,
 * 2 unsupported).
 */
export function describeStyleKernelNodeError(code) {
  const numeric = typeof code === 'number' && Number.isInteger(code) && code >= 0 ? code : -1;
  if (numeric === 0) {
    return Object.freeze({ code: 0, name: 'NONE', errorCode: null, message: null });
  }
  const name = NODE_ERROR_NAMES[numeric] || 'UNKNOWN';
  let errorCode = STYLE_KERNEL_ERROR.NODE_ERROR;
  if (numeric === STYLE_KERNEL_NODE_ERROR.NON_REPRESENTABLE) errorCode = STYLE_KERNEL_ERROR.NODE_NON_REPRESENTABLE;
  else if (numeric === STYLE_KERNEL_NODE_ERROR.UNSUPPORTED) errorCode = STYLE_KERNEL_ERROR.NODE_UNSUPPORTED;
  const message = NODE_ERROR_MESSAGES[numeric] || `unknown style kernel row error ${numeric}`;
  return Object.freeze({ code: numeric, name, errorCode, message });
}

/**
 * JS error constructor name matching `decodePrecompiledRules` for an APR1
 * status code (6/7 -> TypeError, the other 1..9 -> RangeError, 0/other -> null),
 * mirroring `Apr1Error::js_kind` in `crates/audit-style-kernel/src/apr1.rs`.
 */
export function apr1StatusToJsErrorName(status) {
  const code = Number(status);
  if (!Number.isInteger(code)) return null;
  if (code === STYLE_KERNEL_APR1_ERROR.BAD_TAG || code === STYLE_KERNEL_APR1_ERROR.BAD_VALUE) return 'TypeError';
  if (code >= 1 && code <= 9) return 'RangeError';
  return null;
}

// ---------------------------------------------------------------------------
// Byte / source helpers
// ---------------------------------------------------------------------------

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function isThenable(value) {
  return isObjectLike(value) && typeof value.then === 'function';
}

function isArrayBuffer(value) {
  return typeof ArrayBuffer !== 'undefined' && value instanceof ArrayBuffer;
}

function isBytesLike(value) {
  return value instanceof Uint8Array
    || isArrayBuffer(value)
    || (typeof ArrayBuffer !== 'undefined' && typeof ArrayBuffer.isView === 'function' && ArrayBuffer.isView(value));
}

function errorMessage(err) {
  return err && err.message ? String(err.message) : String(err);
}

function normalizeInputBytes(value, label) {
  let bytes;
  if (value instanceof Uint8Array) {
    bytes = value;
  } else if (isArrayBuffer(value)) {
    bytes = new Uint8Array(value);
  } else if (typeof ArrayBuffer !== 'undefined' && typeof ArrayBuffer.isView === 'function' && ArrayBuffer.isView(value)) {
    bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  } else {
    throw new StyleKernelError(
      `${label} must be a Uint8Array, ArrayBuffer, or ArrayBufferView`,
      STYLE_KERNEL_ERROR.INVALID_BYTES,
      { label },
    );
  }
  if (bytes.byteLength > 0xffffffff) {
    throw new StyleKernelError(
      `${label} exceeds the 32-bit wasm ABI length limit`,
      STYLE_KERNEL_ERROR.INVALID_BYTES,
      { label, byteLength: bytes.byteLength },
    );
  }
  return bytes;
}

function normalizeWasmBytes(value, label = 'wasmBytes') {
  if (value instanceof Uint8Array) return value;
  if (isArrayBuffer(value)) return new Uint8Array(value);
  if (typeof ArrayBuffer !== 'undefined' && typeof ArrayBuffer.isView === 'function' && ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const b = value[i];
      if (!Number.isInteger(b) || b < 0 || b > 255) {
        throw new StyleKernelError(
          `${label} array element ${i} is not a byte`,
          STYLE_KERNEL_ERROR.INVALID_WASM_SOURCE,
          { label, index: i },
        );
      }
    }
    return Uint8Array.from(value);
  }
  throw new StyleKernelError(
    `${label} must be a Uint8Array, ArrayBuffer, ArrayBufferView, WebAssembly.Module, or byte array`,
    STYLE_KERNEL_ERROR.INVALID_WASM_SOURCE,
    { label },
  );
}

function resolveWebAssembly(options) {
  for (const key of ['WebAssembly', 'webAssembly', 'WebAssemblyModule', 'webAssemblyModule']) {
    const candidate = options[key];
    if (candidate !== undefined && candidate !== null) return candidate;
  }
  return typeof WebAssembly !== 'undefined' ? WebAssembly : null;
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

const CORE_INJECTION_KEYS = Object.freeze(['styleKernelCore', 'core', 'unifiedCore']);
const EXPORTS_INJECTION_KEYS = Object.freeze([
  'wasmExports',
  'styleKernelExports',
  'coreExports',
  'exports',
]);
const INSTANCE_INJECTION_KEYS = Object.freeze([
  'wasmInstance',
  'styleKernelInstance',
  'instance',
]);
const MEMORY_INJECTION_KEYS = Object.freeze([
  'memory',
  'sharedMemory',
  'wasmMemory',
  'styleKernelMemory',
  'coreMemory',
]);

function isMemoryLike(value) {
  return isObjectLike(value) && 'buffer' in value;
}

function withFallbackMemory(exportsObj, memory) {
  if (!exportsObj || exportsObj.memory !== undefined || !memory) return exportsObj;
  const wrapped = {};
  for (const key of Object.keys(exportsObj)) wrapped[key] = exportsObj[key];
  wrapped.memory = memory;
  return wrapped;
}

function extractBinding(value) {
  if (!isObjectLike(value)) return null;
  const nestedInstance = value.instance;
  if (isObjectLike(nestedInstance) && isObjectLike(nestedInstance.exports)) {
    return { exports: nestedInstance.exports, wrapperMemory: value.memory };
  }
  const directExports = value.exports;
  if (isObjectLike(directExports)) {
    if (isObjectLike(directExports.exports) && typeof directExports.air_style_abi_version !== 'function') {
      return {
        exports: directExports.exports,
        wrapperMemory: value.memory !== undefined ? value.memory : directExports.memory,
      };
    }
    return { exports: directExports, wrapperMemory: value.memory };
  }
  if (typeof value.air_style_abi_version === 'function') {
    return { exports: value, wrapperMemory: undefined };
  }
  return null;
}

function extractExports(value) {
  const binding = extractBinding(value);
  if (!binding) return null;
  return withFallbackMemory(binding.exports, binding.wrapperMemory);
}

function asyncLoadRequired() {
  return new StyleKernelError(
    'style kernel wasm loading is asynchronous; use createStyleKernelBridgeAsync or pass resolved bytes/exports',
    STYLE_KERNEL_ERROR.ASYNC_LOAD_REQUIRED,
    { operation: 'load' },
  );
}

function finalizeBinding(bindings, options) {
  const primary = bindings[0];
  for (let i = 1; i < bindings.length; i += 1) {
    if (bindings[i].exports !== primary.exports) {
      const conflict = bindings.map((entry) => entry.key);
      throw new StyleKernelError(
        `style kernel options provide conflicting wasm injection bindings (${conflict.join(', ')})`,
        STYLE_KERNEL_ERROR.INJECTION_CONFLICT,
        { operation: 'load', conflict },
      );
    }
  }
  const memoryEntries = [];
  for (const key of MEMORY_INJECTION_KEYS) {
    const value = options[key];
    if (value !== undefined && value !== null) memoryEntries.push({ key, value });
  }
  const memoryCandidates = [];
  const push = (source, value) => {
    if (value !== undefined && value !== null) memoryCandidates.push({ source, value });
  };
  push('exports.memory', primary.exports.memory);
  for (const entry of bindings) push(`${entry.key}.memory`, entry.wrapperMemory);
  for (const entry of memoryEntries) push(entry.key, entry.value);
  const seen = new Set();
  let memory = null;
  let memorySource = null;
  for (const candidate of memoryCandidates) {
    if (isObjectLike(candidate.value)) {
      if (seen.has(candidate.value)) continue;
      seen.add(candidate.value);
    }
    if (!isMemoryLike(candidate.value)) {
      throw new StyleKernelError(
        `style kernel memory from ${candidate.source} is not a WebAssembly.Memory-like object with a buffer`,
        STYLE_KERNEL_ERROR.MEMORY_INVALID,
        { operation: 'load', source: candidate.source },
      );
    }
    if (memory === null) {
      memory = candidate.value;
      memorySource = candidate.source;
    } else {
      throw new StyleKernelError(
        `style kernel options provide conflicting shared memories (${memorySource} vs ${candidate.source})`,
        STYLE_KERNEL_ERROR.MEMORY_CONFLICT,
        { operation: 'load', sources: [memorySource, candidate.source] },
      );
    }
  }
  return memory ? withFallbackMemory(primary.exports, memory) : primary.exports;
}

function resolveDirectBinding(options) {
  const bindings = [];
  for (const key of [...CORE_INJECTION_KEYS, ...EXPORTS_INJECTION_KEYS, ...INSTANCE_INJECTION_KEYS]) {
    const value = options[key];
    if (value === undefined || value === null) continue;
    if (isThenable(value)) throw asyncLoadRequired();
    const binding = extractBinding(value);
    if (!binding) {
      throw new StyleKernelError(
        `style kernel ${key} is not an exports table, wasm instance, or { exports, memory } binding`,
        STYLE_KERNEL_ERROR.INVALID_WASM_SOURCE,
        { operation: 'load', source: key },
      );
    }
    bindings.push({ key, exports: binding.exports, wrapperMemory: binding.wrapperMemory });
  }
  if (bindings.length === 0) {
    let hasMemory = false;
    for (const key of MEMORY_INJECTION_KEYS) {
      if (options[key] !== undefined && options[key] !== null) {
        hasMemory = true;
        break;
      }
    }
    if (hasMemory) {
      throw new StyleKernelError(
        'style kernel shared memory was provided without wasm exports',
        STYLE_KERNEL_ERROR.INVALID_WASM_SOURCE,
        { operation: 'load' },
      );
    }
    return null;
  }
  return finalizeBinding(bindings, options);
}

async function resolveDirectBindingAsync(options) {
  let merged = options;
  for (const key of [...CORE_INJECTION_KEYS, ...EXPORTS_INJECTION_KEYS, ...INSTANCE_INJECTION_KEYS]) {
    const value = options[key];
    if (value === undefined || value === null || !isThenable(value)) continue;
    if (merged === options) merged = { ...options };
    merged[key] = await value;
  }
  return resolveDirectBinding(merged);
}

function resolveSourceBinding(source, options) {
  if (!isObjectLike(source) || isBytesLike(source) || Array.isArray(source)) return null;
  if (isThenable(source)) return null;
  if (isWasmModuleLike(source, resolveWebAssembly(options))) return null;
  const binding = extractBinding(source);
  if (!binding) return null;
  return finalizeBinding(
    [{ key: 'wasm source', exports: binding.exports, wrapperMemory: binding.wrapperMemory }],
    options,
  );
}

function pickSource(options) {
  const candidates = [
    options.wasmModule,
    options.styleKernelWasmModule,
    options.module,
    options.wasmBytes,
    options.embeddedBytes,
    options.styleKernelWasmBytes,
    options.bytes,
    options.wasm,
  ];
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate !== null) return candidate;
  }
  return undefined;
}

function pickLoader(options) {
  if (options.loadBytes !== undefined && options.loadBytes !== null) return options.loadBytes;
  if (options.loadWasmBytes !== undefined && options.loadWasmBytes !== null) return options.loadWasmBytes;
  return undefined;
}

function missingSourceError() {
  return new StyleKernelError(
    `style kernel wasm source is required: pass wasmBytes/embeddedBytes, a loadBytes function, a module, or exports (${STYLE_KERNEL_WASM_RELATIVE_PATH})`,
    STYLE_KERNEL_ERROR.INVALID_WASM_SOURCE,
    { operation: 'load', expectedPath: STYLE_KERNEL_WASM_RELATIVE_PATH },
  );
}

function compileErrorFrom(err) {
  const isCompile = err && err.name === 'CompileError';
  return new StyleKernelError(
    `style kernel wasm ${isCompile ? 'compilation' : 'instantiation'} failed: ${errorMessage(err)}`,
    isCompile ? STYLE_KERNEL_ERROR.WASM_COMPILE_FAILED : STYLE_KERNEL_ERROR.WASM_INSTANTIATE_FAILED,
    { operation: 'load', cause: err },
  );
}

function loadStyleKernelExportsSync(options) {
  const direct = resolveDirectBinding(options);
  if (direct) return direct;
  let source = pickSource(options);
  const loader = pickLoader(options);
  if (loader !== undefined) {
    if (isThenable(loader)) throw asyncLoadRequired();
    if (typeof loader !== 'function') {
      throw new StyleKernelError(
        'loadBytes must be a function returning wasm bytes (or a Uint8Array/ArrayBuffer)',
        STYLE_KERNEL_ERROR.INVALID_WASM_SOURCE,
        { operation: 'load' },
      );
    }
    const loaded = loader();
    if (isThenable(loaded)) throw asyncLoadRequired();
    source = loaded;
  }
  if (source === undefined || source === null) throw missingSourceError();
  if (isThenable(source)) throw asyncLoadRequired();
  return instantiateStyleKernelSync(source, options);
}

async function loadStyleKernelExportsAsync(options) {
  const direct = await resolveDirectBindingAsync(options);
  if (direct) return direct;
  let source = pickSource(options);
  const loader = pickLoader(options);
  if (loader !== undefined) {
    let loaded;
    if (isThenable(loader)) loaded = await loader;
    else if (typeof loader === 'function') loaded = await loader();
    else {
      throw new StyleKernelError(
        'loadBytes must be a function returning wasm bytes (or a Uint8Array/ArrayBuffer)',
        STYLE_KERNEL_ERROR.INVALID_WASM_SOURCE,
        { operation: 'load' },
      );
    }
    source = loaded;
  }
  if (source === undefined || source === null) throw missingSourceError();
  source = await source;
  if (source === undefined || source === null) throw missingSourceError();
  return instantiateStyleKernelAsync(source, options);
}

function instantiateStyleKernelSync(source, options) {
  const sourceBinding = resolveSourceBinding(source, options);
  if (sourceBinding) return sourceBinding;
  const WA = resolveWebAssembly(options);
  if (typeof options.instantiate === 'function') {
    let out;
    try {
      out = options.instantiate(source);
    } catch (err) {
      throw compileErrorFrom(err);
    }
    if (isThenable(out)) throw asyncLoadRequired();
    const exportsObj = extractExports(out);
    if (!exportsObj) {
      throw new StyleKernelError(
        'style kernel instantiate function returned no wasm exports',
        STYLE_KERNEL_ERROR.WASM_INSTANTIATE_FAILED,
        { operation: 'load' },
      );
    }
    return exportsObj;
  }
  if (isWasmModuleLike(source, WA)) {
    if (!WA || typeof WA.Instance !== 'function') {
      throw new StyleKernelError(
        'WebAssembly.Instance is unavailable to instantiate a wasm module',
        STYLE_KERNEL_ERROR.WASM_UNAVAILABLE,
        { operation: 'load' },
      );
    }
    try {
      const instance = new WA.Instance(source, {});
      const exportsObj = extractExports(instance);
      if (!exportsObj) {
        throw new StyleKernelError(
          'style kernel wasm instance exposes no exports',
          STYLE_KERNEL_ERROR.WASM_INSTANTIATE_FAILED,
          { operation: 'load' },
        );
      }
      return exportsObj;
    } catch (err) {
      if (err instanceof StyleKernelError) throw err;
      throw compileErrorFrom(err);
    }
  }
  const bytes = normalizeWasmBytes(source, 'wasmBytes');
  if (!WA) {
    throw new StyleKernelError(
      'WebAssembly is unavailable; pass WebAssembly or wasm exports',
      STYLE_KERNEL_ERROR.WASM_UNAVAILABLE,
      { operation: 'load' },
    );
  }
  if (typeof WA.Module !== 'function') {
    throw new StyleKernelError(
      'WebAssembly.Module is unavailable; use createStyleKernelBridgeAsync or inject exports',
      STYLE_KERNEL_ERROR.WASM_UNAVAILABLE,
      { operation: 'load' },
    );
  }
  let module;
  try {
    module = new WA.Module(bytes);
  } catch (err) {
    throw compileErrorFrom(err);
  }
  if (typeof WA.Instance === 'function') {
    try {
      const instance = new WA.Instance(module, {});
      const exportsObj = extractExports(instance);
      if (!exportsObj) {
        throw new StyleKernelError(
          'style kernel wasm instance exposes no exports',
          STYLE_KERNEL_ERROR.WASM_INSTANTIATE_FAILED,
          { operation: 'load' },
        );
      }
      return exportsObj;
    } catch (err) {
      if (err instanceof StyleKernelError) throw err;
      throw compileErrorFrom(err);
    }
  }
  if (typeof WA.instantiate === 'function') {
    let out;
    try {
      out = WA.instantiate(module, {});
    } catch (err) {
      throw compileErrorFrom(err);
    }
    if (isThenable(out)) throw asyncLoadRequired();
    const exportsObj = extractExports(out);
    if (!exportsObj) {
      throw new StyleKernelError(
        'style kernel wasm instantiate returned no exports',
        STYLE_KERNEL_ERROR.WASM_INSTANTIATE_FAILED,
        { operation: 'load' },
      );
    }
    return exportsObj;
  }
  throw new StyleKernelError(
    'WebAssembly.Instance is unavailable; use createStyleKernelBridgeAsync',
    STYLE_KERNEL_ERROR.WASM_UNAVAILABLE,
    { operation: 'load' },
  );
}

async function instantiateStyleKernelAsync(source, options) {
  const sourceBinding = resolveSourceBinding(source, options);
  if (sourceBinding) return sourceBinding;
  const WA = resolveWebAssembly(options);
  if (typeof options.instantiate === 'function') {
    let out;
    try {
      out = await options.instantiate(source);
    } catch (err) {
      throw compileErrorFrom(err);
    }
    const exportsObj = extractExports(out);
    if (!exportsObj) {
      throw new StyleKernelError(
        'style kernel instantiate function returned no wasm exports',
        STYLE_KERNEL_ERROR.WASM_INSTANTIATE_FAILED,
        { operation: 'load' },
      );
    }
    return exportsObj;
  }
  if (isWasmModuleLike(source, WA)) {
    if (WA && typeof WA.instantiate === 'function') {
      try {
        const out = await WA.instantiate(source, {});
        const exportsObj = extractExports(out);
        if (!exportsObj) {
          throw new StyleKernelError(
            'style kernel wasm instantiate returned no exports',
            STYLE_KERNEL_ERROR.WASM_INSTANTIATE_FAILED,
            { operation: 'load' },
          );
        }
        return exportsObj;
      } catch (err) {
        if (err instanceof StyleKernelError) throw err;
        throw compileErrorFrom(err);
      }
    }
    if (WA && typeof WA.Instance === 'function') {
      try {
        const instance = new WA.Instance(source, {});
        const exportsObj = extractExports(instance);
        if (!exportsObj) {
          throw new StyleKernelError(
            'style kernel wasm instance exposes no exports',
            STYLE_KERNEL_ERROR.WASM_INSTANTIATE_FAILED,
            { operation: 'load' },
          );
        }
        return exportsObj;
      } catch (err) {
        if (err instanceof StyleKernelError) throw err;
        throw compileErrorFrom(err);
      }
    }
    throw new StyleKernelError(
      'WebAssembly instantiation is unavailable for the provided module',
      STYLE_KERNEL_ERROR.WASM_UNAVAILABLE,
      { operation: 'load' },
    );
  }
  const bytes = normalizeWasmBytes(source, 'wasmBytes');
  if (!WA) {
    throw new StyleKernelError(
      'WebAssembly is unavailable; pass WebAssembly or wasm exports',
      STYLE_KERNEL_ERROR.WASM_UNAVAILABLE,
      { operation: 'load' },
    );
  }
  if (typeof WA.instantiate === 'function') {
    try {
      const out = await WA.instantiate(bytes, {});
      const exportsObj = extractExports(out);
      if (!exportsObj) {
        throw new StyleKernelError(
          'style kernel wasm instantiate returned no exports',
          STYLE_KERNEL_ERROR.WASM_INSTANTIATE_FAILED,
          { operation: 'load' },
        );
      }
      return exportsObj;
    } catch (err) {
      if (err instanceof StyleKernelError) throw err;
      throw compileErrorFrom(err);
    }
  }
  return instantiateStyleKernelSync(bytes, options);
}

function normalizeBridgeOptions(options, factoryName) {
  if (options === undefined || options === null) return {};
  if (typeof options === 'function') return { loadBytes: options };
  if (isBytesLike(options) || Array.isArray(options)) return { wasmBytes: options };
  if (isThenable(options)) return { wasmBytes: options };
  if (typeof options === 'object') {
    if (typeof options.air_style_abi_version === 'function') return { wasmExports: options };
    if (isWasmModuleLike(options, typeof WebAssembly !== 'undefined' ? WebAssembly : null)) {
      return { wasmModule: options };
    }
    return options;
  }
  throw new StyleKernelError(
    `${factoryName} options must be an object, wasm bytes, a wasm module, wasm exports, or a loadBytes function`,
    STYLE_KERNEL_ERROR.INVALID_OPTIONS,
    { operation: 'load' },
  );
}

function validateStyleKernelExports(exportsObj) {
  if (!isObjectLike(exportsObj)) {
    throw new StyleKernelError(
      'style kernel wasm exports object is missing',
      STYLE_KERNEL_ERROR.INVALID_WASM_SOURCE,
      { operation: 'validate' },
    );
  }
  const missing = [];
  for (const name of STYLE_KERNEL_REQUIRED_EXPORTS) {
    if (name === 'memory') {
      const memory = exportsObj.memory;
      if (!isObjectLike(memory) || !('buffer' in memory)) missing.push('memory');
    } else if (typeof exportsObj[name] !== 'function') {
      missing.push(name);
    }
  }
  if (missing.length > 0) {
    throw new StyleKernelError(
      `style kernel wasm is missing required exports: ${missing.join(', ')}`,
      STYLE_KERNEL_ERROR.MISSING_EXPORT,
      { operation: 'validate', missing },
    );
  }
  let version;
  try {
    version = exportsObj.air_style_abi_version() >>> 0;
  } catch (err) {
    throw new StyleKernelError(
      `style kernel air_style_abi_version() failed: ${errorMessage(err)}`,
      STYLE_KERNEL_ERROR.ABI_VIOLATION,
      { operation: 'validate', cause: err },
    );
  }
  if (version !== STYLE_KERNEL_ABI_VERSION) {
    throw new StyleKernelError(
      `style kernel ABI version ${version} is not supported (expected ${STYLE_KERNEL_ABI_VERSION})`,
      STYLE_KERNEL_ERROR.ABI_VERSION_MISMATCH,
      { operation: 'validate', expected: STYLE_KERNEL_ABI_VERSION, actual: version },
    );
  }
  inspectStyleKernelCoreContract(exportsObj);
  inspectStyleKernelContentExports(exportsObj);
  return exportsObj;
}

/**
 * Inspect the optional unified-core probes and ABI v3 handoff exports on a
 * style kernel exports table. Standalone v1/v2 artifacts carry neither and
 * stay on the staged JS output path; a unified core abi 3 must advertise
 * `CAP_ARENA_HANDOFF` and both handoff exports (fail-closed), and any other
 * core ABI version has handoff segments unavailable (no silent downgrade).
 */
function inspectStyleKernelCoreContract(exportsObj) {
  const publishValue = exportsObj.air_style_publish_segments;
  const idValue = exportsObj.air_style_segment_id;
  const hasPublish = typeof publishValue === 'function';
  const hasId = typeof idValue === 'function';
  if (hasPublish !== hasId) {
    const missing = hasPublish ? 'air_style_segment_id' : 'air_style_publish_segments';
    throw new StyleKernelError(
      `style kernel handoff exports are incomplete (missing ${missing})`,
      STYLE_KERNEL_ERROR.MISSING_EXPORT,
      { operation: 'validate', missing: [missing] },
    );
  }
  const abiRaw = exportsObj.air_core_abi_version;
  const capsRaw = exportsObj.air_core_capabilities;
  if (abiRaw === undefined && capsRaw === undefined) {
    return Object.freeze({
      core: false,
      abiVersion: null,
      capabilities: null,
      handoffAvailable: hasPublish && hasId,
    });
  }
  const missingProbes = [];
  if (typeof abiRaw !== 'function') missingProbes.push('air_core_abi_version');
  if (typeof capsRaw !== 'function') missingProbes.push('air_core_capabilities');
  if (missingProbes.length > 0) {
    throw new StyleKernelError(
      `style kernel unified core exports are missing ${missingProbes.join(', ')}`,
      STYLE_KERNEL_ERROR.MISSING_EXPORT,
      { operation: 'validate', missing: missingProbes },
    );
  }
  let abiVersion;
  try {
    abiVersion = abiRaw.call(exportsObj);
  } catch (err) {
    throw new StyleKernelError(
      `style kernel air_core_abi_version() threw: ${errorMessage(err)}`,
      STYLE_KERNEL_ERROR.ABI_VIOLATION,
      { operation: 'validate', cause: err },
    );
  }
  if (!Number.isInteger(abiVersion) || abiVersion !== 5) {
    throw new StyleKernelError(
      `style kernel unified core ABI version ${String(abiVersion)} is unsupported (expected 5; core ABI 1-4 profiles are retired)`,
      STYLE_KERNEL_ERROR.ABI_VERSION_MISMATCH,
      { operation: 'validate', abiVersion },
    );
  }
  let rawMask;
  try {
    rawMask = capsRaw.call(exportsObj);
  } catch (err) {
    throw new StyleKernelError(
      `style kernel air_core_capabilities() threw: ${errorMessage(err)}`,
      STYLE_KERNEL_ERROR.ABI_VIOLATION,
      { operation: 'validate', cause: err },
    );
  }
  if (typeof rawMask !== 'number' || !Number.isInteger(rawMask) || rawMask < 0 || rawMask > 0xffffffff) {
    throw new StyleKernelError(
      `style kernel air_core_capabilities() returned an invalid mask: ${String(rawMask)}`,
      STYLE_KERNEL_ERROR.ABI_VIOLATION,
      { operation: 'validate', capabilities: rawMask, reason: 'not-u32' },
    );
  }
  const mask = rawMask >>> 0;
  if ((mask & 1) !== 0) {
    throw new StyleKernelError(
      `style kernel air_core_capabilities() set reserved bit 0 (mask ${mask})`,
      STYLE_KERNEL_ERROR.ABI_VIOLATION,
      { operation: 'validate', capabilities: mask, reason: 'reserved-bit-set' },
    );
  }
  const knownMask = abiVersion === 5
    ? STYLE_KERNEL_CORE_KNOWN_MASK_V5
    : abiVersion === 4 ? STYLE_KERNEL_CORE_KNOWN_MASK_V4 : STYLE_KERNEL_CORE_KNOWN_MASK_V3;
  const unknownBits = (mask & ~knownMask) >>> 0;
  if (unknownBits !== 0) {
    throw new StyleKernelError(
      `style kernel air_core_capabilities() set unknown bits ${unknownBits} (mask ${mask})`,
      STYLE_KERNEL_ERROR.ABI_VIOLATION,
      { operation: 'validate', capabilities: mask, reason: 'unknown-bits', unknownBits },
    );
  }
  if ((mask & STYLE_KERNEL_CORE_CAP_STYLE) === 0) {
    throw new StyleKernelError(
      `style kernel capability mask ${mask} lacks the style namespace bit (${STYLE_KERNEL_CORE_CAP_STYLE})`,
      STYLE_KERNEL_ERROR.ABI_VIOLATION,
      { operation: 'validate', capabilities: mask, reason: 'style-capability-missing' },
    );
  }
  if (abiVersion >= 3) {
    if ((mask & CORE_HANDOFF_CAPABILITY) === 0) {
      throw new StyleKernelError(
        `style kernel core ABI ${abiVersion} capability mask ${mask} lacks CAP_ARENA_HANDOFF (${CORE_HANDOFF_CAPABILITY})`,
        STYLE_KERNEL_ERROR.HANDOFF_UNAVAILABLE,
        { operation: 'validate', capabilities: mask, requiredBit: CORE_HANDOFF_CAPABILITY },
      );
    }
    if (!hasPublish || !hasId) {
      throw new StyleKernelError(
        `style kernel core ABI ${abiVersion} exports are missing air_style_publish_segments / air_style_segment_id`,
        STYLE_KERNEL_ERROR.MISSING_EXPORT,
        { operation: 'validate', missing: ['air_style_publish_segments', 'air_style_segment_id'] },
      );
    }
  }
  return Object.freeze({
    core: true,
    abiVersion,
    capabilities: mask,
    handoffAvailable: abiVersion >= 3 && hasPublish && hasId && (mask & CORE_HANDOFF_CAPABILITY) !== 0,
  });
}

function statusError(operation, status) {
  const code = status >>> 0;
  if (code === 0) return null;
  if (operation === 'register_rules') {
    if (code >= 1 && code <= 9) {
      const name = APR1_ERROR_NAMES[code] || 'UNKNOWN';
      return new StyleKernelError(
        `style kernel register_rules rejected APR1 input: ${name} (status ${code})`,
        STYLE_KERNEL_ERROR.APR1_REJECTED,
        { operation, status: code, apr1Code: code, apr1Name: name, jsKind: apr1StatusToJsErrorName(code) },
      );
    }
    if (code === STYLE_KERNEL_STATUS.BAD_HANDLE) {
      return new StyleKernelError(
        `style kernel register_rules reported a bad session handle (status ${code})`,
        STYLE_KERNEL_ERROR.BAD_HANDLE,
        { operation, status: code },
      );
    }
    if (code === STYLE_KERNEL_STATUS.OUT_OF_BOUNDS) {
      return new StyleKernelError(
        `style kernel register_rules rejected out-of-bounds input (status ${code})`,
        STYLE_KERNEL_ERROR.OUT_OF_BOUNDS,
        { operation, status: code },
      );
    }
    return new StyleKernelError(
      `style kernel register_rules failed with unexpected status ${code}`,
      STYLE_KERNEL_ERROR.ABI_VIOLATION,
      { operation, status: code },
    );
  }
  if (operation === 'set_tree') {
    if (code === STYLE_KERNEL_STATUS.BAD_HANDLE) {
      return new StyleKernelError(
        `style kernel set_tree reported a bad session handle (status ${code})`,
        STYLE_KERNEL_ERROR.BAD_HANDLE,
        { operation, status: code },
      );
    }
    if (code === STYLE_KERNEL_STATUS.OUT_OF_BOUNDS) {
      return new StyleKernelError(
        `style kernel set_tree rejected out-of-bounds input (status ${code})`,
        STYLE_KERNEL_ERROR.OUT_OF_BOUNDS,
        { operation, status: code },
      );
    }
    if (code >= STYLE_KERNEL_STATUS.TREE_ERROR_BASE) {
      const treeCode = code - STYLE_KERNEL_STATUS.TREE_ERROR_BASE;
      const name = TREE_ERROR_NAMES[treeCode] || 'UNKNOWN';
      return new StyleKernelError(
        `style kernel set_tree rejected AST1 input: ${name} (status ${code})`,
        STYLE_KERNEL_ERROR.TREE_REJECTED,
        { operation, status: code, treeCode, treeName: name },
      );
    }
    return new StyleKernelError(
      `style kernel set_tree failed with unexpected status ${code}`,
      STYLE_KERNEL_ERROR.ABI_VIOLATION,
      { operation, status: code },
    );
  }
  if (operation === 'resolve') {
    if (code === STYLE_KERNEL_STATUS.BAD_HANDLE) {
      return new StyleKernelError(
        `style kernel resolve reported a bad session handle (status ${code})`,
        STYLE_KERNEL_ERROR.BAD_HANDLE,
        { operation, status: code },
      );
    }
    if (code === STYLE_KERNEL_STATUS.RULES_NOT_SET) {
      return new StyleKernelError(
        `style kernel resolve requires registered APR1 rules (status ${code})`,
        STYLE_KERNEL_ERROR.RULES_NOT_SET,
        { operation, status: code },
      );
    }
    if (code === STYLE_KERNEL_STATUS.TREE_NOT_SET) {
      return new StyleKernelError(
        `style kernel resolve requires a set AST1 tree (status ${code})`,
        STYLE_KERNEL_ERROR.TREE_NOT_SET,
        { operation, status: code },
      );
    }
    if (code === STYLE_KERNEL_STATUS.SIDE_ENCODE_FAILED) {
      return new StyleKernelError(
        `style kernel resolve failed to encode the UST1 side-table stream (status ${code})`,
        STYLE_KERNEL_ERROR.SIDE_ENCODE_FAILED,
        { operation, status: code },
      );
    }
    return new StyleKernelError(
      `style kernel resolve failed with unexpected status ${code}`,
      STYLE_KERNEL_ERROR.RESOLVE_FAILED,
      { operation, status: code },
    );
  }
  return new StyleKernelError(
    `style kernel ${operation} failed with status ${code}`,
    STYLE_KERNEL_ERROR.RESOLVE_FAILED,
    { operation, status: code },
  );
}

function abiViolation(message, details = {}) {
  return new StyleKernelError(`style kernel ABI violation: ${message}`, STYLE_KERNEL_ERROR.ABI_VIOLATION, details);
}

function writeInput(exportsObj, bytes) {
  const ptr = exportsObj.air_style_input_ensure(bytes.length) >>> 0;
  if (bytes.length > 0) {
    if (ptr === 0) {
      throw abiViolation('air_style_input_ensure returned pointer 0 for non-empty input', {
        ptr,
        length: bytes.length,
      });
    }
    const buffer = exportsObj.memory.buffer;
    if (ptr + bytes.length > buffer.byteLength) {
      throw abiViolation(
        `input scratch (ptr=${ptr}, len=${bytes.length}) exceeds wasm memory (${buffer.byteLength} bytes)`,
        { ptr, length: bytes.length, memoryBytes: buffer.byteLength },
      );
    }
    new Uint8Array(buffer, ptr, bytes.length).set(bytes);
  }
  return ptr;
}

// ---------------------------------------------------------------------------
// AST1 tree snapshot encoder (mirrors crates/audit-style-kernel/src/tree.rs)
// ---------------------------------------------------------------------------

class ByteWriter {
  constructor(initialCapacity = 256) {
    this.buffer = new Uint8Array(initialCapacity > 0 ? initialCapacity : 256);
    this.length = 0;
  }

  ensure(extra) {
    const needed = this.length + extra;
    if (needed <= this.buffer.length) return;
    let capacity = this.buffer.length;
    while (capacity < needed) capacity *= 2;
    const next = new Uint8Array(capacity);
    next.set(this.buffer.subarray(0, this.length));
    this.buffer = next;
  }

  u8(value) {
    this.ensure(1);
    this.buffer[this.length] = value & 0xff;
    this.length += 1;
  }

  u32(value) {
    this.ensure(4);
    const b = this.buffer;
    const o = this.length;
    const v = value >>> 0;
    b[o] = v & 0xff;
    b[o + 1] = (v >>> 8) & 0xff;
    b[o + 2] = (v >>> 16) & 0xff;
    b[o + 3] = (v >>> 24) & 0xff;
    this.length = o + 4;
  }

  i32(value) {
    this.u32(value >>> 0);
  }

  f64(value) {
    this.ensure(8);
    new DataView(this.buffer.buffer, this.buffer.byteOffset + this.length, 8).setFloat64(0, Number(value), true);
    this.length += 8;
  }

  ascii(text) {
    this.ensure(text.length);
    for (let i = 0; i < text.length; i += 1) {
      this.buffer[this.length + i] = text.charCodeAt(i) & 0xff;
    }
    this.length += text.length;
  }

  string(value) {
    const text = String(value);
    this.u32(text.length);
    this.ensure(text.length * 2);
    let o = this.length;
    for (let i = 0; i < text.length; i += 1) {
      const unit = text.charCodeAt(i);
      this.buffer[o] = unit & 0xff;
      this.buffer[o + 1] = (unit >>> 8) & 0xff;
      o += 2;
    }
    this.length = o;
  }

  toUint8Array() {
    return this.buffer.slice(0, this.length);
  }
}

function isElementNode(node) {
  return typeof node.tagName === 'string' && node.tagName.length > 0 && node.tagName[0] !== '#';
}

function treeEncodeError(message, details = {}) {
  return new StyleKernelError(`encodeTree: ${message}`, STYLE_KERNEL_ERROR.INVALID_TREE, details);
}

function collectTreeEntries(root) {
  const entries = [];
  const visit = (node, parentIndex) => {
    if (!node || typeof node !== 'object') {
      throw treeEncodeError('tree nodes must be objects', { parentIndex });
    }
    const index = entries.length;
    entries.push({ node, parentIndex });
    const children = node.childNodes || [];
    for (const child of children) visit(child, index);
  };
  visit(root, -1);
  return entries;
}

function pseudoBitsOf(node) {
  const states = node.__pseudoStates;
  if (!states) return 0;
  let bits = 0;
  for (const state of states) {
    const bit = PSEUDO_BITS[String(state).toLowerCase()];
    if (bit) bits |= bit;
  }
  return bits;
}

/**
 * Encode a resolver virtual tree (`doc()` / `el()` / `textNode()` from
 * `test/air-style/helpers.mjs`) into AST1 bytes. Byte-identical to the M15
 * test harness (`test/air-style-kernel/tree-encode.mjs`).
 *
 * @param {object} root
 * @param {{viewport?:{width:number,height:number}, defaultFontSize?:number, uaDefaults?:boolean, schemaRev?:0|1|2|3, safeAreaInsets?:{top?:number,right?:number,bottom?:number,left?:number}|number[]}} [options]
 *   `schemaRev: 1` sets `TREE_FLAG_SCHEMA_REV1` so the style kernel emits
 *   StyleRecord v2 rev1 words 120-125; `schemaRev: 2` sets
 *   `TREE_FLAG_SCHEMA_REV1 | TREE_FLAG_SCHEMA_REV2` (bit4 wins over bit1 in
 *   the kernel) so rows with extras-only declarations emit rev2 words 126/127
 *   (extras-free rows stay byte-identical rev1); `schemaRev: 3` sets
 *   `TREE_FLAG_SCHEMA_REV1 | TREE_FLAG_SCHEMA_REV2 | TREE_FLAG_SCHEMA_REV3`
 *   (bit5 wins) so rev3 rows carry word 126 bit 20 `background-clip: text`;
 *   default (0 / omitted) keeps rev0.
 *   `safeAreaInsets` (M236) sets `TREE_FLAG_SAFE_AREA_INSETS` and appends the
 *   four f64 insets (top, right, bottom, left) right after the header flags;
 *   omitted keeps the pre-M236 flag-clear byte layout (zero insets).
 * @returns {Uint8Array}
 */
export function encodeTree(root, options = {}) {
  if (!root || typeof root !== 'object') {
    throw treeEncodeError('root must be an object node');
  }
  const opts = options && typeof options === 'object' ? options : {};
  const viewport = opts.viewport || { width: 0, height: 0 };
  const defaultFontSize = opts.defaultFontSize === undefined ? 16 : opts.defaultFontSize;
  const schemaRev = opts.schemaRev === undefined ? 0 : opts.schemaRev;
  if (schemaRev !== 0 && schemaRev !== 1 && schemaRev !== 2 && schemaRev !== 3) {
    throw treeEncodeError('schemaRev must be 0, 1, 2 or 3', { schemaRev: opts.schemaRev });
  }
  let safeArea = null;
  if (opts.safeAreaInsets !== undefined && opts.safeAreaInsets !== null) {
    const raw = opts.safeAreaInsets;
    const readInset = (key, index) => {
      const value = Array.isArray(raw) ? raw[index] : raw[key];
      if (value === undefined) return 0;
      const numeric = Number(value);
      if (!Number.isFinite(numeric)) {
        throw treeEncodeError(`safeAreaInsets.${key} must be finite`, { key, value });
      }
      return numeric > 0 ? numeric : 0;
    };
    safeArea = [readInset('top', 0), readInset('right', 1), readInset('bottom', 2), readInset('left', 3)];
  }
  const flags = (opts.uaDefaults === false ? 0 : TREE_FLAG_UA_DEFAULTS)
    | (schemaRev === 3
      ? TREE_FLAG_SCHEMA_REV1 | TREE_FLAG_SCHEMA_REV2 | TREE_FLAG_SCHEMA_REV3
      : (schemaRev === 2
        ? TREE_FLAG_SCHEMA_REV1 | TREE_FLAG_SCHEMA_REV2
        : (schemaRev === 1 ? TREE_FLAG_SCHEMA_REV1 : 0)))
    | (safeArea !== null ? TREE_FLAG_SAFE_AREA_INSETS : 0);
  const entries = collectTreeEntries(root);
  const writer = new ByteWriter(64 + entries.length * 64);
  writer.ascii('AST1');
  writer.u32(1);
  writer.u32(entries.length);
  writer.f64(viewport.width || 0);
  writer.f64(viewport.height || 0);
  writer.f64(defaultFontSize);
  writer.u32(flags);
  if (safeArea !== null) {
    for (const inset of safeArea) writer.f64(inset);
  }
  for (const { node, parentIndex } of entries) {
    writer.i32(parentIndex);
    let kind = 0;
    if (node.tagName === '#DOCUMENT') kind = 2;
    else if (node.tagName === '#TEXT' || node.tagName === '#CDATA_SECTION_NODE') kind = 1;
    else if (node.tagName === '#COMMENT') kind = 3;
    writer.u8(kind);
    let nodeFlags = 0;
    if (isElementNode(node)) {
      if (node.disabled === true) nodeFlags |= 1;
      if (node.checked === true) nodeFlags |= 2;
    }
    const text = typeof node.textContent === 'string' ? node.textContent : '';
    const hasChildren = Array.isArray(node.childNodes) && node.childNodes.length > 0;
    if (kind === 1) {
      if (text.length > 0) nodeFlags |= 4;
    } else if (!hasChildren && text.length > 0) {
      nodeFlags |= 4;
    }
    writer.u32(nodeFlags);
    writer.u32(pseudoBitsOf(node));
    writer.string(typeof node.tagName === 'string' ? node.tagName : '');
    writer.string(typeof node.id === 'string' ? node.id : '');
    writer.string(typeof node.className === 'string' ? node.className : '');
    const attrs = node.attributes && typeof node.attributes === 'object' ? node.attributes : {};
    const attrEntries = Object.entries(attrs);
    writer.u32(attrEntries.length);
    for (const [key, value] of attrEntries) {
      writer.string(String(key));
      writer.string(value === true ? '' : String(value));
    }
    const inline = [];
    const style = node.style;
    if (typeof style === 'string') {
      throw treeEncodeError('string style not supported in this PoC adapter');
    }
    if (style && typeof style === 'object') {
      for (const key of Object.keys(style)) {
        if (key === 'cssText' || key === 'length') continue;
        const val = style[key];
        if (val === null || val === undefined || typeof val === 'function') continue;
        if (typeof val === 'object') {
          if (val.value !== undefined && val.value !== null) {
            inline.push([key, String(val.value), val.important === true]);
          }
          continue;
        }
        inline.push([key, String(val), false]);
      }
    }
    writer.u32(inline.length);
    for (const [prop, value, important] of inline) {
      writer.string(prop);
      writer.string(value);
      writer.u8(important ? 1 : 0);
    }
  }
  return writer.toUint8Array();
}

/** Map each element node to its AST1 pre-order node index. */
export function collectElementNodeIndices(root) {
  if (!root || typeof root !== 'object') {
    throw treeEncodeError('root must be an object node');
  }
  const out = [];
  let index = 0;
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    const current = index;
    index += 1;
    if (isElementNode(node)) out.push({ node, index: current });
    for (const child of node.childNodes || []) walk(child);
  };
  walk(root);
  return out;
}

// ---------------------------------------------------------------------------
// SST1 side-table decoder (mirrors crates/audit-style-kernel/src/side_tables.rs)
// ---------------------------------------------------------------------------

function sstError(message, details = {}) {
  return new StyleKernelError(`style kernel SST1 side tables invalid: ${message}`, STYLE_KERNEL_ERROR.SST1_INVALID, details);
}

class SstReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.offset = 0;
  }

  get remaining() {
    return this.bytes.length - this.offset;
  }

  ensure(n) {
    if (n < 0 || this.offset + n > this.bytes.length) {
      throw sstError(`truncated at offset ${this.offset} (need ${n}, have ${this.remaining})`, {
        offset: this.offset,
        need: n,
        remaining: this.remaining,
      });
    }
  }

  ascii(n) {
    this.ensure(n);
    let text = '';
    for (let i = 0; i < n; i += 1) text += String.fromCharCode(this.bytes[this.offset + i]);
    this.offset += n;
    return text;
  }

  u8() {
    this.ensure(1);
    const value = this.bytes[this.offset];
    this.offset += 1;
    return value;
  }

  bool() {
    const value = this.u8();
    if (value !== 0 && value !== 1) {
      throw sstError(`invalid boolean byte ${value} at offset ${this.offset - 1}`, { offset: this.offset - 1, value });
    }
    return value === 1;
  }

  u32() {
    this.ensure(4);
    const value = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return value;
  }

  f64() {
    this.ensure(8);
    const value = this.view.getFloat64(this.offset, true);
    this.offset += 8;
    return value;
  }

  color() {
    return [this.f64(), this.f64(), this.f64(), this.f64()];
  }

  string() {
    const units = this.u32();
    this.ensure(units * 2);
    let out = '';
    for (let i = 0; i < units; i += 1) {
      const offset = this.offset + i * 2;
      out += String.fromCharCode(this.bytes[offset] | (this.bytes[offset + 1] << 8));
    }
    this.offset += units * 2;
    return out;
  }

  length() {
    const value = this.f64();
    const unit = this.u32();
    const hasPxTerm = this.bool();
    const out = { value, unit };
    if (hasPxTerm) out.pxTerm = this.f64();
    return out;
  }

  axis() {
    const kind = this.u32();
    const keyword = this.u32();
    const unit = this.u32();
    const value = this.f64();
    const hasPxTerm = this.bool();
    const out = { kind, keyword, unit, value };
    if (hasPxTerm) out.pxTerm = this.f64();
    return out;
  }

  count(minBytes = 4) {
    const start = this.offset;
    const n = this.u32();
    const minimum = minBytes > 0 ? minBytes : 1;
    if (n > Math.floor(this.remaining / minimum)) {
      throw sstError(`count ${n} exceeds remaining ${this.remaining} bytes at offset ${start}`, {
        offset: start,
        count: n,
        remaining: this.remaining,
      });
    }
    return n;
  }
}

/**
 * Legacy SST1 v2 side-table decoder (migration path; `audit-core` dist and
 * historical dumps). Mirrors `crates/audit-style-kernel/src/side_tables.rs`
 * (M236 gridTracks rows + optional fifth `gridLineNames` pool).
 *
 * Fail-closed: bad magic, any version other than
 * `STYLE_KERNEL_SST1_VERSION` (including legacy v1 dumps), wrong table/pool
 * counts, invalid booleans, truncation and trailing bytes throw
 * `STYLE_KERNEL_SST1_INVALID`.
 */
function decodeSst1SideTables(bytes) {
  const input = normalizeInputBytes(bytes, 'sideBytes');
  const r = new SstReader(input);
  const magic = r.ascii(4);
  if (magic !== 'SST1') throw sstError(`bad magic ${JSON.stringify(magic)}`, { offset: 0 });
  const version = r.u32();
  if (version !== STYLE_KERNEL_SST1_VERSION) {
    throw sstError(
      `unsupported SST1 version ${version} (expected ${STYLE_KERNEL_SST1_VERSION})`,
      {
        offset: 4,
        versionMismatch: true,
        expectedVersion: STYLE_KERNEL_SST1_VERSION,
        actualVersion: version,
      },
    );
  }
  const tableCount = r.u32();
  if (tableCount !== STYLE_KERNEL_SIDE_TABLE_COUNT) {
    throw sstError(`unexpected table count ${tableCount} (expected ${STYLE_KERNEL_SIDE_TABLE_COUNT})`, { offset: 8 });
  }
  const tables = {};
  for (const kind of SIDE_TABLE_KIND) tables[kind] = [];

  for (let i = 0, n = r.count(4); i < n; i += 1) {
    const kind = r.u32();
    const angle = { value: r.f64(), unit: r.u32() };
    const center = { x: r.length(), y: r.length() };
    const end = { x: r.length(), y: r.length() };
    const shape = r.u32();
    const sizeKind = r.u32();
    const sizeX = r.length();
    const sizeY = r.length();
    const stops = [];
    for (let j = 0, sn = r.count(4); j < sn; j += 1) {
      stops.push({ offset: r.length(), color: r.color() });
    }
    tables.gradients.push({ kind, angle, center, end, shape, sizeKind, sizeX, sizeY, stops });
  }

  for (let i = 0, n = r.count(4); i < n; i += 1) {
    const target = r.u32();
    const boxLayers = r.u32();
    const textLayers = r.u32();
    const layers = [];
    for (let j = 0, ln = r.count(4); j < ln; j += 1) {
      layers.push({
        offsetX: r.f64(),
        offsetY: r.f64(),
        blur: r.f64(),
        spread: r.f64(),
        color: r.color(),
        inset: r.bool(),
      });
    }
    tables.shadows.push({ target, boxLayers, textLayers, layers });
  }

  for (let i = 0, n = r.count(4); i < n; i += 1) {
    const matrix = [r.f64(), r.f64(), r.f64(), r.f64(), r.f64(), r.f64()];
    const originX = r.length();
    const originY = r.length();
    const originZ = r.length();
    const translatePercentX = r.f64();
    const translatePercentY = r.f64();
    const translatePercentCrossX = r.f64();
    const translatePercentCrossY = r.f64();
    const perspective = r.length();
    tables.transforms.push({
      matrix,
      originX,
      originY,
      originZ,
      translatePercentX,
      translatePercentY,
      translatePercentCrossX,
      translatePercentCrossY,
      perspective,
    });
  }

  for (let i = 0, n = r.count(4); i < n; i += 1) {
    const kind = r.u32();
    const fillRule = r.u32();
    const points = [];
    for (let j = 0, pn = r.count(4); j < pn; j += 1) {
      points.push({ x: r.length(), y: r.length() });
    }
    const insetTop = r.length();
    const insetRight = r.length();
    const insetBottom = r.length();
    const insetLeft = r.length();
    const roundHorizontal = [];
    for (let j = 0, hn = r.count(4); j < hn; j += 1) roundHorizontal.push(r.length());
    const roundVertical = [];
    for (let j = 0, vn = r.count(4); j < vn; j += 1) roundVertical.push(r.length());
    const radius = r.axis();
    const radiusX = r.axis();
    const radiusY = r.axis();
    const positionX = r.axis();
    const positionY = r.axis();
    const refBoxX = r.f64();
    const refBoxY = r.f64();
    const refBoxW = r.f64();
    const refBoxH = r.f64();
    tables.clipShapes.push({
      kind,
      fillRule,
      points,
      insetTop,
      insetRight,
      insetBottom,
      insetLeft,
      roundHorizontal,
      roundVertical,
      radius,
      radiusX,
      radiusY,
      positionX,
      positionY,
      refBoxX,
      refBoxY,
      refBoxW,
      refBoxH,
    });
  }

  for (const kindName of ['filters', 'backdropFilters']) {
    const rows = [];
    for (let i = 0, n = r.count(4); i < n; i += 1) {
      const steps = [];
      for (let j = 0, sn = r.count(4); j < sn; j += 1) {
        steps.push({
          kind: r.u32(),
          value: r.f64(),
          resourceId: r.u32(),
          shadowRef: r.u32(),
          offsetX: r.f64(),
          offsetY: r.f64(),
          blur: r.f64(),
          color: r.color(),
        });
      }
      rows.push({ steps });
    }
    tables[kindName] = rows;
  }

  for (let i = 0, n = r.count(4); i < n; i += 1) {
    const layers = [];
    for (let j = 0, ln = r.count(4); j < ln; j += 1) {
      layers.push({
        kind: r.u32(),
        color: r.color(),
        gradientRef: r.u32(),
        imageRef: r.u32(),
        sizeKind: r.u32(),
        sizeX: r.length(),
        sizeY: r.length(),
        positionX: r.axis(),
        positionY: r.axis(),
        repeatX: r.u32(),
        repeatY: r.u32(),
        clip: r.u32(),
        origin: r.u32(),
        attachment: r.u32(),
      });
    }
    tables.backgroundLayers.push({ layers });
  }

  const readTrackNode = (depth) => {
    if (depth > 64) throw sstError('grid track nesting exceeds depth 64', { offset: r.offset, depth });
    const kind = r.u32();
    const unit = r.u32();
    const value = r.f64();
    const pxTerm = r.bool() ? r.f64() : 0;
    const countKind = r.u32();
    const count = r.u32();
    const min = r.bool() ? readTrackNode(depth + 1) : null;
    const max = r.bool() ? readTrackNode(depth + 1) : null;
    const fitValue = r.bool() ? readTrackNode(depth + 1) : null;
    const tracks = [];
    for (let i = 0, n = r.count(10); i < n; i += 1) tracks.push(readTrackNode(depth + 1));
    const nameIds = [];
    for (let i = 0, n = r.count(4); i < n; i += 1) nameIds.push(r.u32());
    return { kind, unit, value, pxTerm, countKind, count, min, max, fitValue, tracks, nameIds };
  };
  const readTrackList = () => {
    const out = [];
    for (let i = 0, n = r.count(12); i < n; i += 1) out.push(readTrackNode(0));
    return out;
  };
  const readGridLine = () => ({ kind: r.u32(), value: r.u32(), name: r.u32() });
  for (let i = 0, n = r.count(12); i < n; i += 1) {
    const axis = r.u32();
    const tracks = readTrackList();
    const columnTracks = readTrackList();
    const rowTracks = readTrackList();
    const autoFlow = r.u32();
    const columnStart = readGridLine();
    const columnEnd = readGridLine();
    const rowStart = readGridLine();
    const rowEnd = readGridLine();
    const flags = r.u32();
    const autoColumns = readTrackList();
    const autoRows = readTrackList();
    tables.gridTracks.push({
      axis,
      tracks,
      columnTracks,
      rowTracks,
      autoFlow,
      columnStart,
      columnEnd,
      rowStart,
      rowEnd,
      flags,
      autoColumns,
      autoRows,
    });
  }
  for (let i = 0, n = r.count(4); i < n; i += 1) {
    const entries = [];
    for (let j = 0, en = r.count(4); j < en; j += 1) {
      const entry = {
        entryKind: r.u32(),
        keyframesRef: r.u32(),
        propertyId: r.u32(),
        duration: r.f64(),
        delay: r.f64(),
        easingKind: r.u32(),
        easingKeyword: r.u32(),
        bezierX1: r.f64(),
        bezierY1: r.f64(),
        bezierX2: r.f64(),
        bezierY2: r.f64(),
        stepsCount: r.u32(),
        stepsPosition: r.u32(),
        iterationKind: r.u32(),
        iterationCount: r.f64(),
        direction: r.u32(),
        fillMode: r.u32(),
        playState: r.u32(),
        easingStops: [],
      };
      for (let k = 0, sn = r.count(8); k < sn; k += 1) entry.easingStops.push(r.f64());
      entries.push(entry);
    }
    tables.animations.push({ entries });
  }

  for (let i = 0, n = r.count(4); i < n; i += 1) {
    const row = {
      hasTextStroke: r.bool(),
      textStrokeWidth: r.f64(),
      textStrokeColor: r.color(),
      hasTextFillColor: r.bool(),
      textFillColor: r.color(),
      fontVariantNumericMask: r.u32(),
      fontFamilyId: r.u32(),
      fontStyle: r.u32(),
      whiteSpace: r.u32(),
      wordBreak: r.u32(),
      overflowWrap: r.u32(),
    };
    const flexBasisKind = r.u32();
    if (flexBasisKind !== 0) {
      row.flexBasisKind = flexBasisKind;
      row.flexBasisValue = r.f64();
      row.flexBasisPxTerm = r.f64();
    }
    tables.textExtras.push(row);
  }

  for (let i = 0, n = r.count(4); i < n; i += 1) {
    tables.tableStyles.push({
      tableLayout: r.u32(),
      borderCollapse: r.u32(),
      borderSpacingX: r.length(),
      borderSpacingY: r.length(),
      borderSpacingCount: r.u32(),
      captionSide: r.u32(),
      emptyCells: r.u32(),
    });
  }

  for (let i = 0, n = r.count(4); i < n; i += 1) {
    tables.images.push({
      resourceId: r.u32(),
      intrinsicWidth: r.f64(),
      intrinsicHeight: r.f64(),
      objectFit: r.u32(),
      objectPositionX: r.axis(),
      objectPositionY: r.axis(),
    });
  }

  const poolCountOffset = r.offset;
  const poolCount = r.u32();
  if (poolCount !== STYLE_KERNEL_SST1_STRING_POOL_COUNT
    && poolCount !== STYLE_KERNEL_SST1_STRING_POOL_COUNT_WITH_GRID_LINE_NAMES) {
    throw sstError(
      `unexpected string pool count ${poolCount} (expected ${STYLE_KERNEL_SST1_STRING_POOL_COUNT} or ${STYLE_KERNEL_SST1_STRING_POOL_COUNT_WITH_GRID_LINE_NAMES})`,
      {
        offset: poolCountOffset,
        poolCount,
        expected: STYLE_KERNEL_SST1_STRING_POOL_COUNT,
        expectedWithGridLineNames: STYLE_KERNEL_SST1_STRING_POOL_COUNT_WITH_GRID_LINE_NAMES,
      },
    );
  }
  for (const poolName of STYLE_KERNEL_SST1_STRING_POOLS) {
    const pool = [];
    for (let i = 0, n = r.count(4); i < n; i += 1) pool.push(r.string());
    tables[poolName] = pool;
  }
  if (poolCount === STYLE_KERNEL_SST1_STRING_POOL_COUNT_WITH_GRID_LINE_NAMES) {
    const pool = [];
    for (let i = 0, n = r.count(4); i < n; i += 1) pool.push(r.string());
    tables[STYLE_KERNEL_SST1_GRID_LINE_NAMES_POOL] = pool;
  }

  if (r.offset !== input.length) {
    throw sstError(`trailing bytes: ${input.length - r.offset}`, { offset: r.offset, trailing: input.length - r.offset });
  }
  return tables;
}

// ---------------------------------------------------------------------------
// UST1 side-table decoder (non-canonical insertion-order stream)
// ---------------------------------------------------------------------------

function ustError(message, details = {}) {
  return new StyleKernelError(`style kernel UST1 side tables invalid: ${message}`, STYLE_KERNEL_ERROR.UST1_INVALID, details);
}

function cloneUstLength(len) {
  const out = { value: len.value, unit: len.unit };
  if (len.pxTerm !== undefined) out.pxTerm = len.pxTerm;
  return out;
}

function cloneUstAxis(axis) {
  const out = { kind: axis.kind, keyword: axis.keyword, unit: axis.unit, value: axis.value };
  if (axis.pxTerm !== undefined) out.pxTerm = axis.pxTerm;
  return out;
}

function mapUst1SideTables(decoded) {
  const header = decoded.header;
  const tables = decoded.tables;
  const strings = decoded.strings;
  if ((header.flags & UST1_FLAG_CANONICAL_SORTED_ROWS) !== 0) {
    throw ustError('canonical UST1 streams cannot be mapped to insertion-order StyleRecord row ids', {
      flags: header.flags,
    });
  }
  const categoryIds = {
    resources: new Set(),
    fontFamilies: new Set(),
    keyframes: new Set(),
    properties: new Set(),
    gridLineNames: new Set(),
  };
  // The UST1 stream carries one deduplicated pool, so a StringId may be
  // referenced by several categories (e.g. a keyframe name that also names a
  // transition property or a font family, or a grid line name shared with a
  // custom property). Every StringId must still be claimed by at least one
  // category.
  const referenced = new Set();
  const claim = (category, id, context) => {
    if (id === 0) return;
    if (!Number.isInteger(id) || id < 0 || id > strings.length) {
      throw ustError(`string reference ${id} out of range (limit ${strings.length}) at ${context}`, {
        context,
        stringId: id,
        limit: strings.length,
      });
    }
    categoryIds[category].add(id);
    referenced.add(id);
  };
  for (const row of tables.images) claim('resources', row.resourceId, 'images.resourceId');
  for (const kind of ['filters', 'backdropFilters']) {
    for (const row of tables[kind]) {
      for (const step of row.steps) claim('resources', step.resourceId, `${kind}.steps.resourceId`);
    }
  }
  for (const row of tables.textExtras) claim('fontFamilies', row.fontFamilyId, 'textExtras.fontFamilyId');
  for (const row of tables.animations) {
    for (const entry of row.entries) {
      claim('keyframes', entry.keyframesRef, 'animations.keyframesRef');
      claim('properties', entry.propertyId, 'animations.propertyId');
    }
  }
  const claimTrackNames = (node, context) => {
    for (const id of node.nameIds) claim('gridLineNames', id, `${context}.nameIds`);
    for (const field of ['min', 'max', 'fitValue']) {
      const child = node[field];
      if (child !== null && child !== undefined) claimTrackNames(child, `${context}.${field}`);
    }
    for (const child of node.tracks) claimTrackNames(child, `${context}.tracks`);
  };
  for (const row of tables.gridTracks) {
    for (const lineKey of ['columnStart', 'columnEnd', 'rowStart', 'rowEnd']) {
      const line = row[lineKey];
      if (line) claim('gridLineNames', line.name, `gridTracks.${lineKey}.name`);
    }
    for (const [listKey, list] of [
      ['tracks', row.tracks],
      ['columnTracks', row.columnTracks],
      ['rowTracks', row.rowTracks],
      ['autoColumns', row.autoColumns],
      ['autoRows', row.autoRows],
    ]) {
      if (!Array.isArray(list)) continue;
      for (const node of list) claimTrackNames(node, `gridTracks.${listKey}`);
    }
  }
  for (let id = 1; id <= strings.length; id += 1) {
    if (!referenced.has(id)) {
      throw ustError(`string id ${id} is not referenced by any string category`, {
        stringId: id,
        value: strings[id - 1],
      });
    }
  }
  const buildCategory = (category) => {
    const ids = Array.from(categoryIds[category]).sort((a, b) => a - b);
    const pool = ids.map((id) => strings[id - 1]);
    const map = new Map(ids.map((id, index) => [id, index + 1]));
    return { pool, map };
  };
  const pools = {
    resources: buildCategory('resources'),
    fontFamilies: buildCategory('fontFamilies'),
    keyframes: buildCategory('keyframes'),
    properties: buildCategory('properties'),
    gridLineNames: buildCategory('gridLineNames'),
  };
  const remap = (category, id, context) => {
    if (id === 0) return 0;
    const mapped = pools[category].map.get(id);
    if (mapped === undefined) {
      throw ustError(`string reference ${id} is not in category ${category} at ${context}`, {
        context,
        stringId: id,
        category,
      });
    }
    return mapped;
  };

  const out = {};
  out.gradients = tables.gradients.map((row) => ({
    kind: row.kind,
    angle: cloneUstLength(row.angle),
    center: { x: cloneUstLength(row.center.x), y: cloneUstLength(row.center.y) },
    end: { x: cloneUstLength(row.end.x), y: cloneUstLength(row.end.y) },
    shape: row.shape,
    sizeKind: row.sizeKind,
    sizeX: cloneUstLength(row.sizeX),
    sizeY: cloneUstLength(row.sizeY),
    stops: row.stops.map((stop) => ({
      offset: cloneUstLength(stop.offset),
      color: stop.color.slice(),
    })),
  }));
  out.shadows = tables.shadows.map((row) => ({
    target: row.target,
    boxLayers: row.boxLayers === undefined ? 0 : row.boxLayers,
    textLayers: row.textLayers === undefined ? 0 : row.textLayers,
    layers: row.layers.map((layer) => ({
      offsetX: layer.offsetX,
      offsetY: layer.offsetY,
      blur: layer.blur,
      spread: layer.spread,
      color: layer.color.slice(),
      inset: layer.inset,
    })),
  }));
  out.transforms = tables.transforms.map((row) => ({
    matrix: row.matrix.slice(),
    originX: cloneUstLength(row.originX),
    originY: cloneUstLength(row.originY),
    originZ: cloneUstLength(row.originZ),
    translatePercentX: row.translatePercentX,
    translatePercentY: row.translatePercentY,
    translatePercentCrossX: row.translatePercentCrossX === undefined ? 0 : row.translatePercentCrossX,
    translatePercentCrossY: row.translatePercentCrossY === undefined ? 0 : row.translatePercentCrossY,
    perspective: cloneUstLength(row.perspective),
  }));
  out.clipShapes = tables.clipShapes.map((row) => ({
    kind: row.kind,
    fillRule: row.fillRule,
    points: row.points.map((point) => ({ x: cloneUstLength(point.x), y: cloneUstLength(point.y) })),
    insetTop: cloneUstLength(row.insetTop),
    insetRight: cloneUstLength(row.insetRight),
    insetBottom: cloneUstLength(row.insetBottom),
    insetLeft: cloneUstLength(row.insetLeft),
    roundHorizontal: row.roundHorizontal.map(cloneUstLength),
    roundVertical: row.roundVertical.map(cloneUstLength),
    radius: cloneUstAxis(row.radius),
    radiusX: cloneUstAxis(row.radiusX),
    radiusY: cloneUstAxis(row.radiusY),
    positionX: cloneUstAxis(row.positionX),
    positionY: cloneUstAxis(row.positionY),
    refBoxX: row.refBoxX,
    refBoxY: row.refBoxY,
    refBoxW: row.refBoxW,
    refBoxH: row.refBoxH,
  }));
  for (const kind of ['filters', 'backdropFilters']) {
    out[kind] = tables[kind].map((row) => ({
      steps: row.steps.map((step) => ({
        kind: step.kind,
        value: step.value,
        resourceId: remap('resources', step.resourceId, `${kind}.steps.resourceId`),
        shadowRef: step.shadowRef,
        offsetX: step.offsetX,
        offsetY: step.offsetY,
        blur: step.blur,
        color: step.color.slice(),
      })),
    }));
  }
  out.backgroundLayers = tables.backgroundLayers.map((row) => ({
    layers: row.layers.map((layer) => ({
      kind: layer.kind,
      color: layer.color.slice(),
      gradientRef: layer.gradientRef,
      imageRef: layer.imageRef,
      sizeKind: layer.sizeKind,
      sizeX: cloneUstLength(layer.sizeX),
      sizeY: cloneUstLength(layer.sizeY),
      positionX: cloneUstAxis(layer.positionX),
      positionY: cloneUstAxis(layer.positionY),
      repeatX: layer.repeatX,
      repeatY: layer.repeatY,
      clip: layer.clip,
      origin: layer.origin,
      attachment: layer.attachment,
    })),
  }));
  const remapTrack = (node) => {
    const mapped = { ...node };
    mapped.min = node.min === null || node.min === undefined ? null : remapTrack(node.min);
    mapped.max = node.max === null || node.max === undefined ? null : remapTrack(node.max);
    mapped.fitValue = node.fitValue === null || node.fitValue === undefined ? null : remapTrack(node.fitValue);
    mapped.tracks = node.tracks.map(remapTrack);
    mapped.nameIds = node.nameIds.map((id) => remap('gridLineNames', id, 'gridTracks.track.nameIds'));
    return mapped;
  };
  const remapLine = (line, context) => ({
    ...line,
    name: remap('gridLineNames', line.name, context),
  });
  out.gridTracks = tables.gridTracks.map((row) => {
    const raw = {
      axis: row.axis,
      tracks: row.tracks.map(remapTrack),
      columnTracks: (row.columnTracks === undefined ? [] : row.columnTracks).map(remapTrack),
      rowTracks: (row.rowTracks === undefined ? [] : row.rowTracks).map(remapTrack),
    };
    if (row.autoFlow !== undefined && row.autoFlow !== 0) raw.autoFlow = row.autoFlow;
    for (const lineKey of ['columnStart', 'columnEnd', 'rowStart', 'rowEnd']) {
      const line = row[lineKey];
      if (line && (line.kind !== 0 || line.value !== 0 || line.name !== 0)) {
        raw[lineKey] = remapLine(line, `gridTracks.${lineKey}.name`);
      }
    }
    if (row.flags !== undefined && row.flags !== 0) raw.flags = row.flags;
    if (Array.isArray(row.autoColumns) && row.autoColumns.length !== 0) {
      raw.autoColumns = row.autoColumns.map(remapTrack);
    }
    if (Array.isArray(row.autoRows) && row.autoRows.length !== 0) {
      raw.autoRows = row.autoRows.map(remapTrack);
    }
    return raw;
  });
  out.animations = tables.animations.map((row) => ({
    entries: row.entries.map((entry) => ({
      entryKind: entry.entryKind,
      keyframesRef: remap('keyframes', entry.keyframesRef, 'animations.keyframesRef'),
      propertyId: remap('properties', entry.propertyId, 'animations.propertyId'),
      duration: entry.duration,
      delay: entry.delay,
      easingKind: entry.easingKind,
      easingKeyword: entry.easingKeyword,
      bezierX1: entry.bezierX1,
      bezierY1: entry.bezierY1,
      bezierX2: entry.bezierX2,
      bezierY2: entry.bezierY2,
      stepsCount: entry.stepsCount,
      stepsPosition: entry.stepsPosition,
      iterationKind: entry.iterationKind,
      iterationCount: entry.iterationCount,
      direction: entry.direction,
      fillMode: entry.fillMode,
      playState: entry.playState,
      easingStops: entry.easingStops.slice(),
    })),
  }));
  out.textExtras = tables.textExtras.map((row) => {
    if (row.fontChainId !== undefined && row.fontChainId !== 0) {
      throw ustError(`textExtras fontChainId ${row.fontChainId} is not representable in raw JS rows`, {
        fontChainId: row.fontChainId,
      });
    }
    const flexBasisKind = row.flexBasisKind === undefined ? 0 : row.flexBasisKind;
    const flexBasisValue = row.flexBasisValue === undefined ? 0 : row.flexBasisValue;
    const flexBasisPxTerm = row.flexBasisPxTerm === undefined ? 0 : row.flexBasisPxTerm;
    if (flexBasisKind === 0 && (flexBasisValue !== 0 || flexBasisPxTerm !== 0)) {
      throw ustError('textExtras flexBasisValue/flexBasisPxTerm set with flexBasisKind 0', {
        flexBasisValue,
        flexBasisPxTerm,
      });
    }
    const mapped = {
      hasTextStroke: row.hasTextStroke,
      textStrokeWidth: row.textStrokeWidth,
      textStrokeColor: row.textStrokeColor.slice(),
      hasTextFillColor: row.hasTextFillColor,
      textFillColor: row.textFillColor.slice(),
      fontVariantNumericMask: row.fontVariantNumericMask,
      fontFamilyId: remap('fontFamilies', row.fontFamilyId, 'textExtras.fontFamilyId'),
      fontStyle: row.fontStyle,
      whiteSpace: row.whiteSpace,
      wordBreak: row.wordBreak,
      overflowWrap: row.overflowWrap,
    };
    if (flexBasisKind !== 0) {
      mapped.flexBasisKind = flexBasisKind;
      mapped.flexBasisValue = flexBasisValue;
      mapped.flexBasisPxTerm = flexBasisPxTerm;
    }
    return mapped;
  });
  out.tableStyles = tables.tableStyles.map((row) => ({
    tableLayout: row.tableLayout,
    borderCollapse: row.borderCollapse,
    borderSpacingX: cloneUstLength(row.borderSpacingX),
    borderSpacingY: cloneUstLength(row.borderSpacingY),
    borderSpacingCount: row.borderSpacingCount,
    captionSide: row.captionSide,
    emptyCells: row.emptyCells,
  }));
  out.images = tables.images.map((row) => ({
    resourceId: remap('resources', row.resourceId, 'images.resourceId'),
    intrinsicWidth: row.intrinsicWidth,
    intrinsicHeight: row.intrinsicHeight,
    objectFit: row.objectFit,
    objectPositionX: cloneUstAxis(row.objectPositionX),
    objectPositionY: cloneUstAxis(row.objectPositionY),
  }));
  out.resources = pools.resources.pool;
  out.fontFamilies = pools.fontFamilies.pool;
  out.keyframes = pools.keyframes.pool;
  out.properties = pools.properties.pool;
  // M236: grid line names are a fifth UST1 category. The key is only exposed
  // when the pool is non-empty so streams without named grid lines keep the
  // legacy four-pool decoded shape.
  if (pools.gridLineNames.pool.length > 0) out.gridLineNames = pools.gridLineNames.pool;
  return out;
}

/**
 * Decode a non-canonical UST1 v1 side-table stream (the live
 * `air_style_side_bytes_ptr/len` payload) into the raw JS row shapes that
 * mirror the Rust `air_style_resolve` emitter tables (including the M236 gridTracks
 * rows with autoFlow / placement GridLines / flags / autoColumns / autoRows)
 * plus the string intern pools (`resources`, `fontFamilies`, `keyframes`,
 * `properties`, and the optional `gridLineNames` pool when named grid lines
 * exist) as ordered arrays (1-based ids = index + 1).
 *
 * The UST1 stream carries one deduplicated string pool; the category pools are
 * reconstructed fail-closed from the row references: a StringId may be claimed
 * by several categories (each category pool lists its claimed ids in ascending
 * StringId order mapped to local 1-based ids), while an unreferenced StringId,
 * an out-of-range reference, a canonical (sorted) stream or any UST1
 * codec/validation error throws `STYLE_KERNEL_UST1_INVALID`.
 */
export function decodeUst1SideTables(bytes) {
  const input = normalizeInputBytes(bytes, 'sideBytes');
  let decoded;
  try {
    decoded = decodeUst1(input);
  } catch (err) {
    throw ustError(errorMessage(err), { cause: err });
  }
  if (decoded.header.magic !== 0x31545355) {
    throw ustError(`bad UST1 magic 0x${(decoded.header.magic >>> 0).toString(16)}`, { magic: decoded.header.magic });
  }
  if (decoded.header.version !== STYLE_KERNEL_UST1_VERSION) {
    throw ustError(
      `unsupported UST1 version ${decoded.header.version} (expected ${STYLE_KERNEL_UST1_VERSION})`,
      { version: decoded.header.version, expectedVersion: STYLE_KERNEL_UST1_VERSION },
    );
  }
  return mapUst1SideTables(decoded);
}

/**
 * Decode a side-table payload (`air_style_side_bytes_ptr/len`) into the raw
 * JS emitter row shapes plus the string intern pools (`resources`,
 * `fontFamilies`, `keyframes`, `properties`, and the optional `gridLineNames`
 * pool when named grid lines exist). Magic-dispatches:
 * `UST1` streams go through `decodeUst1SideTables`; legacy `SST1` v2 dumps
 * stay decodable through the legacy SST1 decoder. Any other magic or a
 * malformed payload throws `STYLE_KERNEL_SST1_INVALID` /
 * `STYLE_KERNEL_UST1_INVALID`.
 */
export function decodeSideTables(bytes) {
  const input = normalizeInputBytes(bytes, 'sideBytes');
  if (input.length >= 4) {
    const magic = String.fromCharCode(input[0], input[1], input[2], input[3]);
    if (magic === STYLE_KERNEL_UST1_MAGIC) return decodeUst1SideTables(input);
    if (magic === 'SST1') return decodeSst1SideTables(input);
    throw sstError(`bad magic ${JSON.stringify(magic)}`, { offset: 0 });
  }
  return decodeSst1SideTables(input);
}

// ---------------------------------------------------------------------------
// SCT1 content-table decoder (content-info feature, M252 / M264)
// ---------------------------------------------------------------------------

function sct1Error(message, details = {}) {
  return new StyleKernelError(`style kernel SCT1 content table invalid: ${message}`, STYLE_KERNEL_ERROR.SCT1_INVALID, details);
}

/**
 * Strict UTF-8 decode of `bytes[start..start+length)` (RFC 3629 well-formed
 * byte sequences, no BOM stripping, no replacement characters). Any invalid
 * lead byte, truncated sequence, bad continuation, overlong encoding,
 * surrogate code point or code point above U+10FFFF throws `SCT1_INVALID`.
 */
function decodeSct1Utf8(bytes, start, length) {
  const end = start + length;
  const chunks = [];
  let i = start;
  while (i < end) {
    const b0 = bytes[i];
    if (b0 < 0x80) {
      chunks.push(String.fromCharCode(b0));
      i += 1;
      continue;
    }
    let cp;
    let need;
    let min;
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      cp = b0 & 0x1f;
      need = 1;
      min = 0x80;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      cp = b0 & 0x0f;
      need = 2;
      min = 0x800;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      cp = b0 & 0x07;
      need = 3;
      min = 0x10000;
    } else {
      throw sct1Error(`bad UTF-8 lead byte 0x${b0.toString(16)} at string offset ${i - start}`, {
        offset: i,
        stringOffset: i - start,
        reason: 'utf8-lead',
      });
    }
    if (i + need >= end) {
      throw sct1Error(`truncated UTF-8 sequence at string offset ${i - start}`, {
        offset: i,
        stringOffset: i - start,
        reason: 'utf8-truncated',
      });
    }
    for (let k = 1; k <= need; k += 1) {
      const b = bytes[i + k];
      if ((b & 0xc0) !== 0x80) {
        throw sct1Error(`invalid UTF-8 continuation byte at string offset ${i - start + k}`, {
          offset: i + k,
          stringOffset: i - start + k,
          reason: 'utf8-continuation',
        });
      }
      cp = (cp << 6) | (b & 0x3f);
    }
    if (cp < min) {
      throw sct1Error(`overlong UTF-8 sequence at string offset ${i - start}`, {
        offset: i,
        stringOffset: i - start,
        reason: 'utf8-overlong',
      });
    }
    if (cp > 0x10ffff) {
      throw sct1Error(`UTF-8 code point out of range at string offset ${i - start}`, {
        offset: i,
        stringOffset: i - start,
        reason: 'utf8-range',
      });
    }
    if (cp >= 0xd800 && cp <= 0xdfff) {
      throw sct1Error(`UTF-8 surrogate code point at string offset ${i - start}`, {
        offset: i,
        stringOffset: i - start,
        reason: 'utf8-surrogate',
      });
    }
    if (cp <= 0xffff) {
      chunks.push(String.fromCharCode(cp));
    } else {
      const value = cp - 0x10000;
      chunks.push(String.fromCharCode(0xd800 + (value >> 10), 0xdc00 + (value & 0x3ff)));
    }
    i += need + 1;
  }
  return chunks.join('');
}

/**
 * Decode an `SCT1` v1 content table (mirrors `decode_content_table` in
 * `crates/audit-style-kernel/src/content.rs`) into per-node ContentInfo rows.
 *
 * Wire layout (little-endian):
 *   header (24 B): magic `SCT1`, version u32 = 1, node_count u32,
 *     string_count u32, pool_bytes u32, flags u32 (0; unknown bits fail),
 *   pool: `string_count` entries of `u32 byte_len` + UTF-8 bytes, 1-based ids
 *     in encounter order (id 0 is the empty string),
 *   rows: `node_count` x 16 B (`kind`, `raw_id`, `text_id`,
 *     `unsupported_codes` nibbles, lowest nibble first, 0 terminates).
 *
 * Fail-closed: bad magic/version/flags, truncated or mismatched pool/row
 * sections, trailing bytes, unknown row kinds (only 0..4), out-of-range string
 * ids, invalid UTF-8 and bad unsupported-code nibbles throw `SCT1_INVALID`
 * (non-byte input throws `INVALID_BYTES`).
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} bytes
 * @returns {{version:number, flags:number, nodeCount:number, stringCount:number, poolBytes:number, rows:Array<null|{kind:string, raw:string, text:string, unsupported:string[]}>}}
 */
export function decodeSct1ContentTable(bytes) {
  const input = normalizeInputBytes(bytes, 'contentBytes');
  if (input.length < STYLE_KERNEL_SCT1_HEADER_BYTES) {
    throw sct1Error(`truncated header (${input.length} bytes, need ${STYLE_KERNEL_SCT1_HEADER_BYTES})`, {
      byteLength: input.length,
      need: STYLE_KERNEL_SCT1_HEADER_BYTES,
      reason: 'truncated-header',
    });
  }
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const magic = String.fromCharCode(input[0], input[1], input[2], input[3]);
  if (magic !== STYLE_KERNEL_SCT1_MAGIC) {
    throw sct1Error(`bad magic ${JSON.stringify(magic)}`, {
      offset: 0,
      magic,
      expectedMagic: STYLE_KERNEL_SCT1_MAGIC,
      reason: 'bad-magic',
    });
  }
  const version = view.getUint32(4, true);
  if (version !== STYLE_KERNEL_SCT1_VERSION) {
    throw sct1Error(`unsupported SCT1 version ${version} (expected ${STYLE_KERNEL_SCT1_VERSION})`, {
      offset: 4,
      version,
      expectedVersion: STYLE_KERNEL_SCT1_VERSION,
      reason: 'bad-version',
    });
  }
  const nodeCount = view.getUint32(8, true);
  const stringCount = view.getUint32(12, true);
  const poolBytes = view.getUint32(16, true);
  const flags = view.getUint32(20, true);
  if ((flags & ~STYLE_KERNEL_SCT1_FLAGS_KNOWN) !== 0) {
    throw sct1Error(`unknown SCT1 flags 0x${(flags >>> 0).toString(16)}`, {
      offset: 20,
      flags,
      reason: 'unknown-flags',
    });
  }
  if (stringCount > (poolBytes >>> 2)) {
    throw sct1Error(`string count ${stringCount} exceeds pool bytes ${poolBytes}`, {
      offset: 12,
      stringCount,
      poolBytes,
      reason: 'string-count',
    });
  }
  const poolEnd = STYLE_KERNEL_SCT1_HEADER_BYTES + poolBytes;
  if (!Number.isSafeInteger(poolEnd) || poolEnd > input.length) {
    throw sct1Error(`truncated string pool (pool_bytes=${poolBytes}, need ${poolEnd}, have ${input.length})`, {
      offset: STYLE_KERNEL_SCT1_HEADER_BYTES,
      poolBytes,
      poolEnd,
      byteLength: input.length,
      reason: 'truncated-pool',
    });
  }
  const pool = new Array(stringCount + 1);
  pool[0] = '';
  let offset = STYLE_KERNEL_SCT1_HEADER_BYTES;
  for (let i = 0; i < stringCount; i += 1) {
    if (offset + 4 > poolEnd) {
      throw sct1Error(`truncated string length ${i + 1} at offset ${offset}`, {
        offset,
        index: i + 1,
        reason: 'truncated-pool-length',
      });
    }
    const len = view.getUint32(offset, true);
    offset += 4;
    if (offset + len > poolEnd) {
      throw sct1Error(`truncated string ${i + 1} at offset ${offset}`, {
        offset,
        index: i + 1,
        length: len,
        poolEnd,
        reason: 'truncated-pool-entry',
      });
    }
    pool[i + 1] = decodeSct1Utf8(input, offset, len);
    offset += len;
  }
  if (offset !== poolEnd) {
    throw sct1Error(`pool length mismatch: consumed ${offset - STYLE_KERNEL_SCT1_HEADER_BYTES} of ${poolBytes} bytes`, {
      offset,
      poolEnd,
      poolBytes,
      reason: 'pool-length',
    });
  }
  const rowBytes = nodeCount * STYLE_KERNEL_SCT1_ROW_BYTES;
  const rowsEnd = poolEnd + rowBytes;
  if (!Number.isSafeInteger(rowBytes) || !Number.isSafeInteger(rowsEnd) || rowsEnd !== input.length) {
    throw sct1Error(`row bytes mismatch: expected ${rowsEnd} bytes, have ${input.length}`, {
      offset: poolEnd,
      nodeCount,
      expectedEnd: rowsEnd,
      byteLength: input.length,
      reason: 'row-bytes',
    });
  }
  const rows = new Array(nodeCount);
  let pos = poolEnd;
  for (let i = 0; i < nodeCount; i += 1) {
    const rowOffset = pos;
    const kind = view.getUint32(pos, true);
    const rawId = view.getUint32(pos + 4, true);
    const textId = view.getUint32(pos + 8, true);
    let codes = view.getUint32(pos + 12, true);
    pos += STYLE_KERNEL_SCT1_ROW_BYTES;
    if (kind > STYLE_KERNEL_CONTENT_KIND.UNSUPPORTED) {
      throw sct1Error(`unknown content row kind ${kind} at row ${i}`, {
        offset: rowOffset,
        row: i,
        kind,
        reason: 'row-kind',
      });
    }
    if (rawId > stringCount) {
      throw sct1Error(`row ${i} raw_id ${rawId} exceeds string count ${stringCount}`, {
        offset: rowOffset + 4,
        row: i,
        rawId,
        stringCount,
        reason: 'string-id',
      });
    }
    if (textId > stringCount) {
      throw sct1Error(`row ${i} text_id ${textId} exceeds string count ${stringCount}`, {
        offset: rowOffset + 8,
        row: i,
        textId,
        stringCount,
        reason: 'string-id',
      });
    }
    const unsupported = [];
    while (codes !== 0) {
      const code = codes & 0xf;
      const name = STYLE_KERNEL_CONTENT_UNSUPPORTED_CODE_NAMES[code];
      if (code === 0 || name === undefined) {
        throw sct1Error(`row ${i} has bad unsupported code nibble ${code}`, {
          offset: rowOffset + 12,
          row: i,
          code,
          reason: 'unsupported-code',
        });
      }
      unsupported.push(name);
      codes >>>= 4;
    }
    if (kind === STYLE_KERNEL_CONTENT_KIND.ABSENT) {
      rows[i] = null;
    } else {
      rows[i] = {
        kind: STYLE_KERNEL_CONTENT_KIND_NAMES[kind],
        raw: pool[rawId],
        text: pool[textId],
        unsupported,
      };
    }
  }
  return {
    version,
    flags,
    nodeCount,
    stringCount,
    poolBytes,
    rows,
  };
}

/**
 * Inspect the optional `content-info` exports (`air_style_content_count`,
 * `air_style_content_ptr`, `air_style_content_len`). Returns a frozen
 * `{ available, missing }` descriptor: `available: false` when none of the
 * three exports exist (default / `abi-v3` / unified-core profiles),
 * `available: true` when all three are callable, and throws
 * `MISSING_EXPORT` on a partial or non-callable surface (fail-closed).
 */
export function inspectStyleKernelContentExports(exportsObj) {
  if (!isObjectLike(exportsObj)) {
    throw new StyleKernelError(
      'style kernel exports object is missing',
      STYLE_KERNEL_ERROR.INVALID_WASM_SOURCE,
      { operation: 'validate' },
    );
  }
  let defined = 0;
  const missing = [];
  for (const name of STYLE_KERNEL_CONTENT_EXPORTS) {
    const value = exportsObj[name];
    if (value === undefined || value === null) {
      missing.push(name);
    } else if (typeof value !== 'function') {
      defined += 1;
      missing.push(name);
    } else {
      defined += 1;
    }
  }
  if (defined === 0) {
    return Object.freeze({ available: false, missing: Object.freeze([]) });
  }
  if (missing.length > 0) {
    throw new StyleKernelError(
      `style kernel content-info exports are incomplete (missing or non-callable: ${missing.join(', ')})`,
      STYLE_KERNEL_ERROR.MISSING_EXPORT,
      { operation: 'validate', missing, exportGroup: 'content-info', partial: true },
    );
  }
  return Object.freeze({ available: true, missing: Object.freeze([]) });
}

/**
 * Read and decode the session-owned `SCT1` v1 content table through the
 * `air_style_content_count` / `air_style_content_ptr` / `air_style_content_len`
 * exports. Returns `undefined` when the binding does not expose the
 * `content-info` exports (not an error). When the exports are present,
 * pointer/length/count anomalies fail closed with typed errors
 * (`ABI_VIOLATION` / `SCT1_INVALID` / `MEMORY_INVALID`).
 *
 * @param {object} exportsObj style kernel exports table (or adapter exports)
 * @param {number} handle live session handle
 * @param {{buffer:ArrayBuffer}} [memory] optional shared memory override
 * @returns {undefined|{bytes:Uint8Array, version:number, flags:number, nodeCount:number, stringCount:number, poolBytes:number, rows:Array<null|{kind:string, raw:string, text:string, unsupported:string[]}>}}
 */
export function readStyleKernelContentTable(exportsObj, handle, memory = undefined) {
  const contract = inspectStyleKernelContentExports(exportsObj);
  if (!contract.available) return undefined;
  const callU32 = (name, ...args) => {
    let raw;
    try {
      raw = exportsObj[name].call(exportsObj, ...args);
    } catch (err) {
      throw abiViolation(`${name}() threw: ${errorMessage(err)}`, { exportName: name, cause: err });
    }
    if (typeof raw !== 'number' || !Number.isInteger(raw)) {
      throw abiViolation(
        `${name}() returned non-integer value ${typeof raw === 'number' ? String(raw) : typeof raw}`,
        { exportName: name, actual: raw },
      );
    }
    return raw >>> 0;
  };
  const count = callU32('air_style_content_count', handle);
  const ptr = callU32('air_style_content_ptr', handle);
  const len = callU32('air_style_content_len', handle);
  if (len === 0) {
    throw abiViolation(
      'air_style_content_len returned 0 for a content-info kernel after resolve (expected a 24-byte SCT1 header)',
      { operation: 'readOutputs', ptr, length: len, count },
    );
  }
  if (ptr === 0) {
    throw abiViolation(
      'air_style_content_ptr returned 0 with non-empty SCT1 content bytes',
      { operation: 'readOutputs', ptr, length: len, count },
    );
  }
  const mem = memory !== undefined && memory !== null ? memory : exportsObj.memory;
  if (!isObjectLike(mem) || !('buffer' in mem)) {
    throw new StyleKernelError(
      'style kernel SCT1 content table requires a wasm memory with a buffer',
      STYLE_KERNEL_ERROR.MEMORY_INVALID,
      { operation: 'readOutputs', reason: 'content-memory-missing' },
    );
  }
  const buffer = mem.buffer;
  if (!buffer || typeof buffer.byteLength !== 'number' || !Number.isSafeInteger(ptr + len) || ptr + len > buffer.byteLength) {
    throw abiViolation(
      'SCT1 content table exceeds wasm memory',
      { operation: 'readOutputs', ptr, length: len, memoryBytes: buffer && typeof buffer.byteLength === 'number' ? buffer.byteLength : null },
    );
  }
  const bytes = new Uint8Array(buffer, ptr, len).slice();
  const decoded = decodeSct1ContentTable(bytes);
  if (decoded.nodeCount !== count) {
    throw abiViolation(
      `air_style_content_count ${count} does not match SCT1 header node_count ${decoded.nodeCount}`,
      { operation: 'readOutputs', count, nodeCount: decoded.nodeCount },
    );
  }
  return {
    bytes,
    version: decoded.version,
    flags: decoded.flags,
    nodeCount: decoded.nodeCount,
    stringCount: decoded.stringCount,
    poolBytes: decoded.poolBytes,
    rows: decoded.rows,
  };
}

// ---------------------------------------------------------------------------
// SCX1 computed-extras / SCR1 raw custom-property tables (M591 producer, M112)
// ---------------------------------------------------------------------------
//
// Wire formats mirror `crates/audit-style-kernel/src/computed_extras.rs`
// (`encode_scx1_table` / `encode_scr1_table` and the strict Rust decoders).
//
// SCX1 v1 (little-endian):
//   header 24 B: [0] magic b"SCX1" (0x31584353), [1] version = 1,
//     [2] nodeCount, [3] stringCount, [4] poolBytes (unpacked byte length of
//     the string pool = sum of 4 + utf8Len), [5] header flags = 0;
//   pool at byte 24: stringCount records of [u32 byteLen][UTF-8 bytes] packed
//     with no padding; string id 0 is the empty string (never stored), ids
//     1..=stringCount are the interned strings;
//   rows start at rowsOffset = 24 + align4(poolBytes) (the 0..3 padding bytes
//     between pool end and rowsOffset must be 0); nodeCount rows of 48 u32
//     words (192 B each), total length = rowsOffset + nodeCount * 192 exactly.

export const STYLE_KERNEL_SCX1_MAGIC = 'SCX1';
export const STYLE_KERNEL_SCX1_MAGIC_U32 = 0x31584353;
export const STYLE_KERNEL_SCX1_VERSION = 1;
export const STYLE_KERNEL_SCX1_HEADER_BYTES = 24;
export const STYLE_KERNEL_SCX1_STRIDE_U32 = 48;
export const STYLE_KERNEL_SCX1_ROW_BYTES = STYLE_KERNEL_SCX1_STRIDE_U32 * 4;
export const STYLE_KERNEL_SCX1_FLAG = Object.freeze({
  TRANSLATE_RAW: 1 << 0,
  ROTATE_RAW: 1 << 1,
  SCALE_RAW: 1 << 2,
  PERSPECTIVE_RAW: 1 << 3,
  OUTLINE_COLOR_SPECIFIED: 1 << 4,
  OUTLINE_WIDTH_SPECIFIED: 1 << 5,
});
export const STYLE_KERNEL_SCX1_FLAGS_KNOWN = 0x3f;
/** Frozen cursor keyword table: code 1..=36 maps to index code - 1; 0/1 = 'auto'. */
export const STYLE_KERNEL_SCX1_CURSOR_KEYWORDS = Object.freeze([
  'auto', 'default', 'none', 'context-menu', 'help', 'pointer', 'progress', 'wait',
  'cell', 'crosshair', 'text', 'vertical-text', 'alias', 'copy', 'move', 'no-drop',
  'not-allowed', 'e-resize', 'n-resize', 'ne-resize', 'nw-resize', 's-resize',
  'se-resize', 'sw-resize', 'w-resize', 'ew-resize', 'ns-resize', 'nesw-resize',
  'nwse-resize', 'col-resize', 'row-resize', 'all-scroll', 'zoom-in', 'zoom-out',
  'grab', 'grabbing',
]);
export const STYLE_KERNEL_SCX1_DIRECTION_NAMES = Object.freeze({ 0: 'ltr', 1: 'ltr', 2: 'rtl' });
export const STYLE_KERNEL_SCX1_WRITING_MODE_NAMES = Object.freeze({
  0: 'horizontal-tb', 1: 'horizontal-tb', 2: 'vertical-rl', 3: 'vertical-lr',
  4: 'sideways-rl', 5: 'sideways-lr',
});
export const STYLE_KERNEL_SCX1_WORD_SPACING_KINDS = Object.freeze({ 0: 'normal', 1: 'px', 2: 'percent' });
export const STYLE_KERNEL_SCX1_OUTLINE_COLOR_MODES = Object.freeze({ 0: 'rgba', 1: 'currentcolor' });
export const STYLE_KERNEL_SCX1_TRANSLATE_KINDS = Object.freeze({ 0: 'none', 1: 'xy', 2: 'xyz' });
export const STYLE_KERNEL_SCX1_ROTATE_KINDS = Object.freeze({ 0: 'none', 1: 'angle' });
export const STYLE_KERNEL_SCX1_SCALE_KINDS = Object.freeze({ 0: 'none', 1: 'x', 2: 'xy', 3: 'xyz' });
export const STYLE_KERNEL_SCX1_PERSPECTIVE_KINDS = Object.freeze({ 0: 'none', 1: 'px' });
/** SCX1 words `[32..41]` math-string order (camelCase consumer keys). */
export const STYLE_KERNEL_SCX1_MATH_PROPERTIES = Object.freeze([
  'width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight', 'left', 'right', 'top', 'bottom',
]);
export const STYLE_KERNEL_EXTRAS_EXPORTS = Object.freeze([
  'air_style_extras_count',
  'air_style_extras_ptr',
  'air_style_extras_len',
]);
export const STYLE_KERNEL_EXTRAS_STRIDE_EXPORT = 'air_style_extras_stride_u32';

// SCR1 v1 (little-endian):
//   header 20 B: [0] magic b"SCR1" (0x31524353), [1] version = 1,
//     [2] entryCount E, [3] stringCount, [4] poolByteLen (unpacked);
//   entries at byte 20: E records of 5 u32 words ([rowIndex, nameStringId,
//     valueStringId, flags = 0, reserved = 0]); name ids are 1..=stringCount
//     with a '--' prefix and length >= 3; value id 0 is the empty string;
//     rowIndex is strictly non-decreasing and < node count;
//   pool at poolOffset = 20 + E * 20: same packed [u32 len][UTF-8] records;
//   total length = poolOffset + poolByteLen exactly.

export const STYLE_KERNEL_SCR1_MAGIC = 'SCR1';
export const STYLE_KERNEL_SCR1_MAGIC_U32 = 0x31524353;
export const STYLE_KERNEL_SCR1_VERSION = 1;
export const STYLE_KERNEL_SCR1_HEADER_BYTES = 20;
export const STYLE_KERNEL_SCR1_STRIDE_U32 = 5;
export const STYLE_KERNEL_SCR1_ENTRY_BYTES = STYLE_KERNEL_SCR1_STRIDE_U32 * 4;
export const STYLE_KERNEL_CUSTOM_PROPS_EXPORTS = Object.freeze([
  'air_style_custom_props_count',
  'air_style_custom_props_ptr',
  'air_style_custom_props_len',
]);
export const STYLE_KERNEL_CUSTOM_PROPS_STRIDE_EXPORT = 'air_style_custom_props_stride_u32';

function scx1Error(message, details = {}) {
  return new StyleKernelError(`style kernel SCX1 computed-extras table invalid: ${message}`, STYLE_KERNEL_ERROR.SCX1_INVALID, details);
}

function scr1Error(message, details = {}) {
  return new StyleKernelError(`style kernel SCR1 raw custom-props table invalid: ${message}`, STYLE_KERNEL_ERROR.SCR1_INVALID, details);
}

/**
 * Strict UTF-8 decode of `bytes[start..start+length)` with an injectable error
 * factory (same RFC 3629 rules as `decodeSct1Utf8`: no BOM stripping, no
 * replacement characters; overlongs, surrogates, truncated sequences and code
 * points above U+10FFFF fail closed).
 */
function decodeScxUtf8(bytes, start, length, errorFactory) {
  const end = start + length;
  const chunks = [];
  let i = start;
  while (i < end) {
    const b0 = bytes[i];
    if (b0 < 0x80) {
      chunks.push(String.fromCharCode(b0));
      i += 1;
      continue;
    }
    let cp;
    let need;
    let min;
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      cp = b0 & 0x1f;
      need = 1;
      min = 0x80;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      cp = b0 & 0x0f;
      need = 2;
      min = 0x800;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      cp = b0 & 0x07;
      need = 3;
      min = 0x10000;
    } else {
      throw errorFactory(`bad UTF-8 lead byte 0x${b0.toString(16)} at string offset ${i - start}`, {
        offset: i,
        stringOffset: i - start,
        reason: 'utf8-lead',
      });
    }
    if (i + need >= end) {
      throw errorFactory(`truncated UTF-8 sequence at string offset ${i - start}`, {
        offset: i,
        stringOffset: i - start,
        reason: 'utf8-truncated',
      });
    }
    for (let k = 1; k <= need; k += 1) {
      const b = bytes[i + k];
      if ((b & 0xc0) !== 0x80) {
        throw errorFactory(`invalid UTF-8 continuation byte at string offset ${i - start + k}`, {
          offset: i + k,
          stringOffset: i - start + k,
          reason: 'utf8-continuation',
        });
      }
      cp = (cp << 6) | (b & 0x3f);
    }
    if (cp < min) {
      throw errorFactory(`overlong UTF-8 sequence at string offset ${i - start}`, {
        offset: i,
        stringOffset: i - start,
        reason: 'utf8-overlong',
      });
    }
    if (cp > 0x10ffff) {
      throw errorFactory(`UTF-8 code point out of range at string offset ${i - start}`, {
        offset: i,
        stringOffset: i - start,
        reason: 'utf8-range',
      });
    }
    if (cp >= 0xd800 && cp <= 0xdfff) {
      throw errorFactory(`UTF-8 surrogate code point at string offset ${i - start}`, {
        offset: i,
        stringOffset: i - start,
        reason: 'utf8-surrogate',
      });
    }
    if (cp <= 0xffff) {
      chunks.push(String.fromCharCode(cp));
    } else {
      const value = cp - 0x10000;
      chunks.push(String.fromCharCode(0xd800 + (value >> 10), 0xdc00 + (value & 0x3ff)));
    }
    i += need + 1;
  }
  return chunks.join('');
}

/**
 * Decode the packed SCX1/SCR1 string pool: `stringCount` records of
 * `[u32 byteLen][UTF-8 bytes]` starting at `start`, consuming exactly
 * `poolBytes` bytes. Returns a 1-based lookup array where `strings[0] === ''`
 * and `strings[id]` is the decoded string for id `1..=stringCount`.
 */
function decodeScxPool(bytes, view, start, stringCount, poolBytes, errorFactory, label) {
  const poolEnd = start + poolBytes;
  if (!Number.isSafeInteger(poolEnd) || poolEnd > bytes.length) {
    throw errorFactory(`truncated ${label} string pool (poolBytes=${poolBytes}, need ${poolEnd}, have ${bytes.length})`, {
      offset: start,
      poolBytes,
      poolEnd,
      byteLength: bytes.length,
      reason: 'truncated-pool',
    });
  }
  if (stringCount > (poolBytes >>> 2)) {
    throw errorFactory(`string count ${stringCount} exceeds pool bytes ${poolBytes}`, {
      offset: start,
      stringCount,
      poolBytes,
      reason: 'string-count',
    });
  }
  const strings = new Array(stringCount + 1);
  strings[0] = '';
  let offset = start;
  for (let i = 0; i < stringCount; i += 1) {
    if (offset + 4 > poolEnd) {
      throw errorFactory(`truncated string length ${i + 1} at offset ${offset}`, {
        offset,
        index: i + 1,
        reason: 'truncated-pool-length',
      });
    }
    const len = view.getUint32(offset, true);
    offset += 4;
    if (offset + len > poolEnd) {
      throw errorFactory(`truncated string ${i + 1} at offset ${offset}`, {
        offset,
        index: i + 1,
        length: len,
        poolEnd,
        reason: 'truncated-pool-entry',
      });
    }
    strings[i + 1] = decodeScxUtf8(bytes, offset, len, errorFactory);
    offset += len;
  }
  if (offset !== poolEnd) {
    throw errorFactory(`pool length mismatch: consumed ${offset - start} of ${poolBytes} bytes`, {
      offset,
      poolEnd,
      poolBytes,
      reason: 'pool-length',
    });
  }
  return { strings, poolEnd };
}

function scxStringAt(strings, id, errorFactory, context) {
  if (id === 0) return '';
  if (id >= strings.length) {
    throw errorFactory(`string id ${id} out of range (stringCount ${strings.length - 1}) at ${context}`, {
      context,
      stringId: id,
      stringCount: strings.length - 1,
      reason: 'string-id',
    });
  }
  return strings[id];
}

function readScxFiniteF32(view, offset, errorFactory, context) {
  const value = view.getFloat32(offset, true);
  if (!Number.isFinite(value)) {
    throw errorFactory(`non-finite f32 value at ${context}`, { context, reason: 'non-finite' });
  }
  return value;
}

/**
 * Strict SCX1 v1 computed-extras decoder (mirrors `decode_scx1_table` in
 * `crates/audit-style-kernel/src/computed_extras.rs`).
 *
 * Fail-closed (`SCX1_INVALID`): bad magic/version/header flags, truncated or
 * mismatched pool, nonzero pool padding, wrong total byte length, unknown row
 * flag bits, out-of-range enum codes / color channels, out-of-range string
 * ids, cursor URL prefix not ending in `", "`, nonzero reserved words,
 * non-finite f32 slots and invalid UTF-8. Non-byte input throws `INVALID_BYTES`.
 *
 * Row shape (frozen, camelCase):
 *   `{ flags, translateRaw, rotateRaw, scaleRaw, perspectiveRaw,
 *      outlineColorSpecified, outlineWidthSpecified, cursorCode, cursorKeyword,
 *      cursorUrlPrefix, cursor, directionCode, direction, writingModeCode,
 *      writingMode, wordSpacingKind, wordSpacingKindName, wordSpacingValue,
 *      outlineWidthPx, outlineOffsetPx, outlineColor: {r,g,b,a},
 *      outlineColorMode, outlineColorModeName,
 *      translate: {kind, kindName, x, y, z, raw},
 *      rotate: {kind, kindName, deg, raw},
 *      scale: {kind, kindName, x, y, z, raw},
 *      perspective: {kind, kindName, px, raw},
 *      math: {width, height, minWidth, maxWidth, minHeight, maxHeight,
 *             left, right, top, bottom},  // string or null when stringId 0
 *      mathStrings: [10 x (string|null)],
 *      origMarginPx: [top, right, bottom, left], marginAutoMask,
 *      marginAuto: {top, right, bottom, left} }`
 * `cursor` is the CSS `cursor` value: `cursorUrlPrefix + cursorKeyword`
 * (empty prefix for keyword-only cursors; a non-empty prefix always ends with
 * `", "`). `strings` is the decoded pool with `strings[0] === ''` and
 * `strings[id]` for 1-based ids.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} bytes
 * @returns {{version:number, flags:number, nodeCount:number, stringCount:number, poolBytes:number, rowsOffset:number, strings:string[], rows:object[]}}
 */
export function decodeStyleExtrasTable(bytes) {
  const input = normalizeInputBytes(bytes, 'extrasBytes');
  if (input.length < STYLE_KERNEL_SCX1_HEADER_BYTES) {
    throw scx1Error(`truncated header (${input.length} bytes, need ${STYLE_KERNEL_SCX1_HEADER_BYTES})`, {
      byteLength: input.length,
      need: STYLE_KERNEL_SCX1_HEADER_BYTES,
      reason: 'truncated-header',
    });
  }
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const magic = String.fromCharCode(input[0], input[1], input[2], input[3]);
  if (magic !== STYLE_KERNEL_SCX1_MAGIC) {
    throw scx1Error(`bad magic ${JSON.stringify(magic)}`, {
      offset: 0,
      magic,
      expectedMagic: STYLE_KERNEL_SCX1_MAGIC,
      reason: 'bad-magic',
    });
  }
  const version = view.getUint32(4, true);
  if (version !== STYLE_KERNEL_SCX1_VERSION) {
    throw scx1Error(`unsupported SCX1 version ${version} (expected ${STYLE_KERNEL_SCX1_VERSION})`, {
      offset: 4,
      version,
      expectedVersion: STYLE_KERNEL_SCX1_VERSION,
      reason: 'bad-version',
    });
  }
  const nodeCount = view.getUint32(8, true);
  const stringCount = view.getUint32(12, true);
  const poolBytes = view.getUint32(16, true);
  const headerFlags = view.getUint32(20, true);
  if (headerFlags !== 0) {
    throw scx1Error(`nonzero header flags 0x${headerFlags.toString(16)}`, {
      offset: 20,
      flags: headerFlags,
      reason: 'header-flags',
    });
  }
  const { strings, poolEnd } = decodeScxPool(
    input,
    view,
    STYLE_KERNEL_SCX1_HEADER_BYTES,
    stringCount,
    poolBytes,
    scx1Error,
    'SCX1',
  );
  const rowsOffset = STYLE_KERNEL_SCX1_HEADER_BYTES + Math.ceil(poolBytes / 4) * 4;
  if (!Number.isSafeInteger(rowsOffset) || rowsOffset < poolEnd || rowsOffset > input.length) {
    throw scx1Error(`bad rows offset ${rowsOffset} (pool end ${poolEnd}, byte length ${input.length})`, {
      rowsOffset,
      poolEnd,
      byteLength: input.length,
      reason: 'rows-offset',
    });
  }
  for (let p = poolEnd; p < rowsOffset; p += 1) {
    if (input[p] !== 0) {
      throw scx1Error(`nonzero pool padding byte 0x${input[p].toString(16)} at offset ${p}`, {
        offset: p,
        value: input[p],
        reason: 'pool-padding',
      });
    }
  }
  const rowBytes = nodeCount * STYLE_KERNEL_SCX1_ROW_BYTES;
  const expectedLen = rowsOffset + rowBytes;
  if (!Number.isSafeInteger(rowBytes) || !Number.isSafeInteger(expectedLen) || expectedLen !== input.length) {
    throw scx1Error(`total length mismatch: expected ${expectedLen} bytes, have ${input.length}`, {
      rowsOffset,
      nodeCount,
      expectedLen,
      byteLength: input.length,
      reason: 'total-length',
    });
  }

  const rows = new Array(nodeCount);
  const f32Offsets = [6, 7, 8, 15, 16, 17, 21, 25, 26, 28, 30, 42, 43, 44, 45];
  for (let i = 0; i < nodeCount; i += 1) {
    const base = rowsOffset + i * STYLE_KERNEL_SCX1_ROW_BYTES;
    const w = new Array(STYLE_KERNEL_SCX1_STRIDE_U32);
    for (let k = 0; k < STYLE_KERNEL_SCX1_STRIDE_U32; k += 1) w[k] = view.getUint32(base + k * 4, true);
    if ((w[0] & ~STYLE_KERNEL_SCX1_FLAGS_KNOWN) !== 0) {
      throw scx1Error(`row ${i} has unknown flag bits 0x${w[0].toString(16)}`, {
        row: i,
        flags: w[0],
        knownMask: STYLE_KERNEL_SCX1_FLAGS_KNOWN,
        reason: 'row-flags',
      });
    }
    if (w[1] > 36 || w[3] > 2 || w[4] > 5 || w[5] > 2 || w[13] > 1) {
      throw scx1Error(`row ${i} has an out-of-range enum code`, {
        row: i,
        cursorCode: w[1],
        directionCode: w[3],
        writingModeCode: w[4],
        wordSpacingKind: w[5],
        outlineColorMode: w[13],
        reason: 'enum-range',
      });
    }
    if (w[14] > 2 || w[20] > 1 || w[24] > 3 || w[29] > 1) {
      throw scx1Error(`row ${i} has an out-of-range transform kind`, {
        row: i,
        translateKind: w[14],
        rotateKind: w[20],
        scaleKind: w[24],
        perspectiveKind: w[29],
        reason: 'enum-range',
      });
    }
    for (let c = 0; c < 4; c += 1) {
      if (w[9 + c] > 255) {
        throw scx1Error(`row ${i} color channel ${c} ${w[9 + c]} exceeds 255`, {
          row: i,
          channel: c,
          value: w[9 + c],
          reason: 'color-range',
        });
      }
    }
    if (w[18] !== 0 || w[22] !== 0 || w[47] !== 0) {
      throw scx1Error(`row ${i} reserved word is nonzero`, {
        row: i,
        words: { 18: w[18], 22: w[22], 47: w[47] },
        reason: 'reserved-nonzero',
      });
    }
    if ((w[46] & ~0xf) !== 0) {
      throw scx1Error(`row ${i} marginAutoMask 0x${w[46].toString(16)} sets reserved bits`, {
        row: i,
        marginAutoMask: w[46],
        reason: 'reserved-nonzero',
      });
    }
    for (const slot of f32Offsets) {
      if (!Number.isFinite(view.getFloat32(base + slot * 4, true))) {
        throw scx1Error(`row ${i} non-finite f32 at word ${slot}`, {
          row: i,
          word: slot,
          reason: 'non-finite',
        });
      }
    }
    const cursorUrlPrefix = scxStringAt(strings, w[2], scx1Error, `row ${i} cursorUrlPrefix`);
    if (cursorUrlPrefix !== '' && !cursorUrlPrefix.endsWith(', ')) {
      throw scx1Error(`row ${i} cursor URL prefix must end with ', '`, {
        row: i,
        stringId: w[2],
        value: cursorUrlPrefix,
        reason: 'cursor-prefix',
      });
    }
    const rawStrings = {
      translate: scxStringAt(strings, w[19], scx1Error, `row ${i} translateRaw`),
      rotate: scxStringAt(strings, w[23], scx1Error, `row ${i} rotateRaw`),
      scale: scxStringAt(strings, w[27], scx1Error, `row ${i} scaleRaw`),
      perspective: scxStringAt(strings, w[31], scx1Error, `row ${i} perspectiveRaw`),
    };
    const math = {};
    const mathStrings = new Array(STYLE_KERNEL_SCX1_MATH_PROPERTIES.length);
    for (let m = 0; m < STYLE_KERNEL_SCX1_MATH_PROPERTIES.length; m += 1) {
      const id = w[32 + m];
      const text = scxStringAt(strings, id, scx1Error, `row ${i} math ${STYLE_KERNEL_SCX1_MATH_PROPERTIES[m]}`);
      const value = id === 0 ? null : text;
      math[STYLE_KERNEL_SCX1_MATH_PROPERTIES[m]] = value;
      mathStrings[m] = value;
    }
    const flags = w[0];
    const cursorCode = w[1];
    const cursorKeyword = STYLE_KERNEL_SCX1_CURSOR_KEYWORDS[Math.max(cursorCode, 1) - 1];
    const directionCode = w[3];
    const writingModeCode = w[4];
    const wordSpacingKind = w[5];
    const outlineColorMode = w[13];
    const translateKind = w[14];
    const rotateKind = w[20];
    const scaleKind = w[24];
    const perspectiveKind = w[29];
    const marginAutoMask = w[46];
    rows[i] = Object.freeze({
      flags,
      translateRaw: (flags & STYLE_KERNEL_SCX1_FLAG.TRANSLATE_RAW) !== 0,
      rotateRaw: (flags & STYLE_KERNEL_SCX1_FLAG.ROTATE_RAW) !== 0,
      scaleRaw: (flags & STYLE_KERNEL_SCX1_FLAG.SCALE_RAW) !== 0,
      perspectiveRaw: (flags & STYLE_KERNEL_SCX1_FLAG.PERSPECTIVE_RAW) !== 0,
      outlineColorSpecified: (flags & STYLE_KERNEL_SCX1_FLAG.OUTLINE_COLOR_SPECIFIED) !== 0,
      outlineWidthSpecified: (flags & STYLE_KERNEL_SCX1_FLAG.OUTLINE_WIDTH_SPECIFIED) !== 0,
      cursorCode,
      cursorKeyword,
      cursorUrlPrefix,
      cursor: cursorUrlPrefix + cursorKeyword,
      directionCode,
      direction: STYLE_KERNEL_SCX1_DIRECTION_NAMES[directionCode],
      writingModeCode,
      writingMode: STYLE_KERNEL_SCX1_WRITING_MODE_NAMES[writingModeCode],
      wordSpacingKind,
      wordSpacingKindName: STYLE_KERNEL_SCX1_WORD_SPACING_KINDS[wordSpacingKind],
      wordSpacingValue: readScxFiniteF32(view, base + 6 * 4, scx1Error, `row ${i} wordSpacingValue`),
      outlineWidthPx: readScxFiniteF32(view, base + 7 * 4, scx1Error, `row ${i} outlineWidthPx`),
      outlineOffsetPx: readScxFiniteF32(view, base + 8 * 4, scx1Error, `row ${i} outlineOffsetPx`),
      outlineColor: Object.freeze({ r: w[9], g: w[10], b: w[11], a: w[12] }),
      outlineColorMode,
      outlineColorModeName: STYLE_KERNEL_SCX1_OUTLINE_COLOR_MODES[outlineColorMode],
      translate: Object.freeze({
        kind: translateKind,
        kindName: STYLE_KERNEL_SCX1_TRANSLATE_KINDS[translateKind],
        x: readScxFiniteF32(view, base + 15 * 4, scx1Error, `row ${i} translateX`),
        y: readScxFiniteF32(view, base + 16 * 4, scx1Error, `row ${i} translateY`),
        z: readScxFiniteF32(view, base + 17 * 4, scx1Error, `row ${i} translateZ`),
        raw: rawStrings.translate,
      }),
      rotate: Object.freeze({
        kind: rotateKind,
        kindName: STYLE_KERNEL_SCX1_ROTATE_KINDS[rotateKind],
        deg: readScxFiniteF32(view, base + 21 * 4, scx1Error, `row ${i} rotateDeg`),
        raw: rawStrings.rotate,
      }),
      scale: Object.freeze({
        kind: scaleKind,
        kindName: STYLE_KERNEL_SCX1_SCALE_KINDS[scaleKind],
        x: readScxFiniteF32(view, base + 25 * 4, scx1Error, `row ${i} scaleX`),
        y: readScxFiniteF32(view, base + 26 * 4, scx1Error, `row ${i} scaleY`),
        z: readScxFiniteF32(view, base + 28 * 4, scx1Error, `row ${i} scaleZ`),
        raw: rawStrings.scale,
      }),
      perspective: Object.freeze({
        kind: perspectiveKind,
        kindName: STYLE_KERNEL_SCX1_PERSPECTIVE_KINDS[perspectiveKind],
        px: readScxFiniteF32(view, base + 30 * 4, scx1Error, `row ${i} perspectivePx`),
        raw: rawStrings.perspective,
      }),
      math: Object.freeze(math),
      mathStrings: Object.freeze(mathStrings),
      origMarginPx: Object.freeze([
        readScxFiniteF32(view, base + 42 * 4, scx1Error, `row ${i} origMarginTop`),
        readScxFiniteF32(view, base + 43 * 4, scx1Error, `row ${i} origMarginRight`),
        readScxFiniteF32(view, base + 44 * 4, scx1Error, `row ${i} origMarginBottom`),
        readScxFiniteF32(view, base + 45 * 4, scx1Error, `row ${i} origMarginLeft`),
      ]),
      marginAutoMask,
      marginAuto: Object.freeze({
        top: (marginAutoMask & 1) !== 0,
        right: (marginAutoMask & 2) !== 0,
        bottom: (marginAutoMask & 4) !== 0,
        left: (marginAutoMask & 8) !== 0,
      }),
    });
  }
  return {
    version,
    flags: headerFlags,
    nodeCount,
    stringCount,
    poolBytes,
    rowsOffset,
    strings: Object.freeze(strings),
    rows: Object.freeze(rows),
  };
}

/**
 * Strict SCR1 v1 raw custom-property decoder (mirrors `decode_scr1_table` in
 * `crates/audit-style-kernel/src/computed_extras.rs`).
 *
 * Fail-closed (`SCR1_INVALID`): bad magic/version, truncated header/pool,
 * wrong total byte length, nonzero entry flags/reserved word, non-monotonic
 * rowIndex, rowIndex >= `expectedNodeCount` (when supplied), name id 0 or out
 * of range, name not starting with `'--'` / shorter than 3 chars, value id out
 * of range and invalid UTF-8. Non-byte input throws `INVALID_BYTES`.
 *
 * Returns `{ version, entryCount, stringCount, poolBytes, poolOffset,
 * strings, entries, byRow }` where `strings[0] === ''` (1-based ids),
 * `entries` is a frozen flat array of frozen `{ rowIndex, name, value, flags }`
 * records in wire order, and `byRow` is a `Map<rowIndex, Map<name, value>>`
 * (rows without entries are absent from the map).
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} bytes
 * @param {number} [expectedNodeCount] when provided, every entry rowIndex must be `< expectedNodeCount`
 */
export function decodeStyleCustomPropsTable(bytes, expectedNodeCount = undefined) {
  const input = normalizeInputBytes(bytes, 'customPropsBytes');
  if (expectedNodeCount !== undefined
    && (typeof expectedNodeCount !== 'number' || !Number.isInteger(expectedNodeCount) || expectedNodeCount < 0)) {
    throw scr1Error(`expectedNodeCount must be a non-negative integer (got ${String(expectedNodeCount)})`, {
      expectedNodeCount,
      reason: 'expected-node-count',
    });
  }
  if (input.length < STYLE_KERNEL_SCR1_HEADER_BYTES) {
    throw scr1Error(`truncated header (${input.length} bytes, need ${STYLE_KERNEL_SCR1_HEADER_BYTES})`, {
      byteLength: input.length,
      need: STYLE_KERNEL_SCR1_HEADER_BYTES,
      reason: 'truncated-header',
    });
  }
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const magic = String.fromCharCode(input[0], input[1], input[2], input[3]);
  if (magic !== STYLE_KERNEL_SCR1_MAGIC) {
    throw scr1Error(`bad magic ${JSON.stringify(magic)}`, {
      offset: 0,
      magic,
      expectedMagic: STYLE_KERNEL_SCR1_MAGIC,
      reason: 'bad-magic',
    });
  }
  const version = view.getUint32(4, true);
  if (version !== STYLE_KERNEL_SCR1_VERSION) {
    throw scr1Error(`unsupported SCR1 version ${version} (expected ${STYLE_KERNEL_SCR1_VERSION})`, {
      offset: 4,
      version,
      expectedVersion: STYLE_KERNEL_SCR1_VERSION,
      reason: 'bad-version',
    });
  }
  const entryCount = view.getUint32(8, true);
  const stringCount = view.getUint32(12, true);
  const poolBytes = view.getUint32(16, true);
  const poolOffset = STYLE_KERNEL_SCR1_HEADER_BYTES + entryCount * STYLE_KERNEL_SCR1_ENTRY_BYTES;
  const expectedLen = poolOffset + poolBytes;
  if (!Number.isSafeInteger(poolOffset) || !Number.isSafeInteger(expectedLen) || expectedLen !== input.length) {
    throw scr1Error(`total length mismatch: expected ${expectedLen} bytes, have ${input.length}`, {
      entryCount,
      poolOffset,
      poolBytes,
      expectedLen,
      byteLength: input.length,
      reason: 'total-length',
    });
  }
  const { strings, poolEnd } = decodeScxPool(
    input,
    view,
    poolOffset,
    stringCount,
    poolBytes,
    scr1Error,
    'SCR1',
  );
  if (poolEnd !== input.length) {
    throw scr1Error(`pool end ${poolEnd} does not match byte length ${input.length}`, {
      poolEnd,
      byteLength: input.length,
      reason: 'pool-length',
    });
  }
  const entries = new Array(entryCount);
  const byRow = new Map();
  let prevRow = null;
  for (let i = 0; i < entryCount; i += 1) {
    const base = STYLE_KERNEL_SCR1_HEADER_BYTES + i * STYLE_KERNEL_SCR1_ENTRY_BYTES;
    const rowIndex = view.getUint32(base, true);
    const nameId = view.getUint32(base + 4, true);
    const valueId = view.getUint32(base + 8, true);
    const flags = view.getUint32(base + 12, true);
    const reserved = view.getUint32(base + 16, true);
    if (flags !== 0 || reserved !== 0) {
      throw scr1Error(`entry ${i} flags/reserved word is nonzero`, {
        entry: i,
        flags,
        reserved,
        reason: 'entry-reserved',
      });
    }
    if (expectedNodeCount !== undefined && rowIndex >= expectedNodeCount) {
      throw scr1Error(`entry ${i} rowIndex ${rowIndex} is outside node count ${expectedNodeCount}`, {
        entry: i,
        rowIndex,
        nodeCount: expectedNodeCount,
        reason: 'row-index',
      });
    }
    if (prevRow !== null && rowIndex < prevRow) {
      throw scr1Error(`entry ${i} rowIndex ${rowIndex} decreases from ${prevRow}`, {
        entry: i,
        rowIndex,
        previousRowIndex: prevRow,
        reason: 'row-order',
      });
    }
    prevRow = rowIndex;
    if (nameId === 0 || nameId > stringCount) {
      throw scr1Error(`entry ${i} name string id ${nameId} out of range (stringCount ${stringCount})`, {
        entry: i,
        stringId: nameId,
        stringCount,
        reason: 'name-string-id',
      });
    }
    const name = strings[nameId];
    if (!name.startsWith('--') || name.length < 3) {
      throw scr1Error(`entry ${i} custom property name ${JSON.stringify(name)} must start with '--' and have length >= 3`, {
        entry: i,
        name,
        reason: 'name-format',
      });
    }
    if (valueId > stringCount) {
      throw scr1Error(`entry ${i} value string id ${valueId} out of range (stringCount ${stringCount})`, {
        entry: i,
        stringId: valueId,
        stringCount,
        reason: 'value-string-id',
      });
    }
    const value = valueId === 0 ? '' : strings[valueId];
    entries[i] = Object.freeze({ rowIndex, name, value, flags });
    let rowMap = byRow.get(rowIndex);
    if (rowMap === undefined) {
      rowMap = new Map();
      byRow.set(rowIndex, rowMap);
    }
    rowMap.set(name, value);
  }
  return {
    version,
    entryCount,
    stringCount,
    poolBytes,
    poolOffset,
    strings: Object.freeze(strings),
    entries: Object.freeze(entries),
    byRow,
  };
}

function inspectStyleKernelOptionalExportGroup(exportsObj, requiredNames, strideExport, exportGroup) {
  if (!isObjectLike(exportsObj)) {
    throw new StyleKernelError(
      'style kernel exports object is missing',
      STYLE_KERNEL_ERROR.INVALID_WASM_SOURCE,
      { operation: 'validate' },
    );
  }
  let defined = 0;
  const missing = [];
  for (const name of requiredNames) {
    const value = exportsObj[name];
    if (value === undefined || value === null) {
      missing.push(name);
    } else if (typeof value !== 'function') {
      defined += 1;
      missing.push(name);
    } else {
      defined += 1;
    }
  }
  if (strideExport !== undefined) {
    const stride = exportsObj[strideExport];
    if (stride !== undefined && stride !== null) {
      defined += 1;
      if (typeof stride !== 'function') missing.push(strideExport);
    }
  }
  if (defined === 0) {
    return Object.freeze({ available: false, missing: Object.freeze([]) });
  }
  if (missing.length > 0) {
    throw new StyleKernelError(
      `style kernel ${exportGroup} exports are incomplete (missing or non-callable: ${missing.join(', ')})`,
      STYLE_KERNEL_ERROR.MISSING_EXPORT,
      { operation: 'validate', missing, exportGroup, partial: true },
    );
  }
  return Object.freeze({ available: true, missing: Object.freeze([]) });
}

/**
 * Inspect the optional `computed-extras` exports (`air_style_extras_count`,
 * `air_style_extras_ptr`, `air_style_extras_len`, optional
 * `air_style_extras_stride_u32`). Mirrors `inspectStyleKernelContentExports`:
 * `{ available: false }` when none are present, `{ available: true }` when the
 * trio is callable, `MISSING_EXPORT` (details.partial === true,
 * details.exportGroup === 'computed-extras') on a partial/non-callable surface.
 */
export function inspectStyleKernelExtrasExports(exportsObj) {
  return inspectStyleKernelOptionalExportGroup(
    exportsObj,
    STYLE_KERNEL_EXTRAS_EXPORTS,
    STYLE_KERNEL_EXTRAS_STRIDE_EXPORT,
    'computed-extras',
  );
}

/**
 * Inspect the optional raw custom-property exports
 * (`air_style_custom_props_count`, `air_style_custom_props_ptr`,
 * `air_style_custom_props_len`, optional `air_style_custom_props_stride_u32`).
 * Same contract as `inspectStyleKernelExtrasExports` with exportGroup
 * `'custom-props'`.
 */
export function inspectStyleKernelCustomPropsExports(exportsObj) {
  return inspectStyleKernelOptionalExportGroup(
    exportsObj,
    STYLE_KERNEL_CUSTOM_PROPS_EXPORTS,
    STYLE_KERNEL_CUSTOM_PROPS_STRIDE_EXPORT,
    'custom-props',
  );
}

function makeU32ExportCaller(exportsObj, groupLabel) {
  return (name, ...args) => {
    let raw;
    try {
      raw = exportsObj[name].call(exportsObj, ...args);
    } catch (err) {
      throw abiViolation(`${name}() threw: ${errorMessage(err)}`, { exportName: name, cause: err });
    }
    if (typeof raw !== 'number' || !Number.isInteger(raw)) {
      throw abiViolation(
        `${name}() returned non-integer value ${typeof raw === 'number' ? String(raw) : typeof raw}`,
        { exportName: name, actual: raw, exportGroup: groupLabel },
      );
    }
    return raw >>> 0;
  };
}

function sliceSessionTableBytes(exportsObj, memory, ptr, len, label, groupLabel) {
  if (len === 0) {
    throw abiViolation(
      `${label} returned 0 for a ${groupLabel} kernel after resolve`,
      { operation: 'readOutputs', ptr, length: len, exportGroup: groupLabel },
    );
  }
  if (ptr === 0) {
    throw abiViolation(
      `${label} returned 0 with non-empty ${groupLabel} bytes`,
      { operation: 'readOutputs', ptr, length: len, exportGroup: groupLabel },
    );
  }
  const mem = memory !== undefined && memory !== null ? memory : exportsObj.memory;
  if (!isObjectLike(mem) || !('buffer' in mem)) {
    throw new StyleKernelError(
      `style kernel ${groupLabel} table requires a wasm memory with a buffer`,
      STYLE_KERNEL_ERROR.MEMORY_INVALID,
      { operation: 'readOutputs', reason: `${groupLabel}-memory-missing` },
    );
  }
  const buffer = mem.buffer;
  if (!buffer || typeof buffer.byteLength !== 'number' || !Number.isSafeInteger(ptr + len) || ptr + len > buffer.byteLength) {
    throw abiViolation(
      `${groupLabel} table exceeds wasm memory`,
      {
        operation: 'readOutputs',
        ptr,
        length: len,
        memoryBytes: buffer && typeof buffer.byteLength === 'number' ? buffer.byteLength : null,
        exportGroup: groupLabel,
      },
    );
  }
  return new Uint8Array(buffer, ptr, len).slice();
}

/**
 * Read and decode the session-owned `SCX1` v1 computed-extras table through
 * the `air_style_extras_count` / `air_style_extras_ptr` /
 * `air_style_extras_len` exports (plus the optional
 * `air_style_extras_stride_u32` accessor, required to return 48 when present).
 * Returns `undefined` when the binding does not expose the `computed-extras`
 * exports (not an error). When present, pointer/length/count/stride anomalies
 * fail closed with typed `ABI_VIOLATION` / `SCX1_INVALID` / `MEMORY_INVALID`.
 *
 * Note: the producer stores the table in a `Vec<u8>`, so `ptr` is only
 * byte-aligned; the table is copied out with `Uint8Array.slice` and read with
 * `DataView`, so no 4-byte pointer alignment is required.
 *
 * @param {object} exportsObj style kernel exports table (or adapter exports)
 * @param {number} handle live session handle
 * @param {{buffer:ArrayBuffer}} [memory] optional shared memory override
 * @returns {undefined|{bytes:Uint8Array, version:number, flags:number, nodeCount:number, stringCount:number, poolBytes:number, rowsOffset:number, strings:string[], rows:object[]}}
 */
export function readStyleKernelExtrasTable(exportsObj, handle, memory = undefined) {
  const contract = inspectStyleKernelExtrasExports(exportsObj);
  if (!contract.available) return undefined;
  const callU32 = makeU32ExportCaller(exportsObj, 'computed-extras');
  if (typeof exportsObj.air_style_extras_stride_u32 === 'function') {
    const stride = callU32('air_style_extras_stride_u32');
    if (stride !== STYLE_KERNEL_SCX1_STRIDE_U32) {
      throw abiViolation(
        `air_style_extras_stride_u32 returned ${stride} (expected ${STYLE_KERNEL_SCX1_STRIDE_U32})`,
        { operation: 'readOutputs', exportName: 'air_style_extras_stride_u32', stride },
      );
    }
  }
  const count = callU32('air_style_extras_count', handle);
  const ptr = callU32('air_style_extras_ptr', handle);
  const len = callU32('air_style_extras_len', handle);
  if (typeof exportsObj.air_style_node_count === 'function') {
    const nodeCount = callU32('air_style_node_count', handle);
    if (count !== nodeCount) {
      throw abiViolation(
        `air_style_extras_count ${count} does not match air_style_node_count ${nodeCount}`,
        { operation: 'readOutputs', count, nodeCount },
      );
    }
  }
  const bytes = sliceSessionTableBytes(exportsObj, memory, ptr, len, 'air_style_extras_len', 'computed-extras');
  const decoded = decodeStyleExtrasTable(bytes);
  if (decoded.nodeCount !== count) {
    throw abiViolation(
      `air_style_extras_count ${count} does not match SCX1 header node_count ${decoded.nodeCount}`,
      { operation: 'readOutputs', count, nodeCount: decoded.nodeCount },
    );
  }
  return {
    bytes,
    version: decoded.version,
    flags: decoded.flags,
    nodeCount: decoded.nodeCount,
    stringCount: decoded.stringCount,
    poolBytes: decoded.poolBytes,
    rowsOffset: decoded.rowsOffset,
    strings: decoded.strings,
    rows: decoded.rows,
  };
}

/**
 * Read and decode the session-owned `SCR1` v1 raw custom-property table
 * through the `air_style_custom_props_count` / `air_style_custom_props_ptr` /
 * `air_style_custom_props_len` exports (plus the optional
 * `air_style_custom_props_stride_u32` accessor, required to return 5 when
 * present). Returns `undefined` when the binding does not expose the
 * `custom-props` exports (not an error), otherwise a fresh
 * `Map<rowIndex, Map<name, rawValueString>>` (rows without custom properties
 * are absent; an empty table is an empty Map). Pointer/length/count/stride
 * anomalies and malformed SCR1 bytes fail closed with typed errors.
 *
 * @param {object} exportsObj style kernel exports table (or adapter exports)
 * @param {number} handle live session handle
 * @param {{buffer:ArrayBuffer}} [memory] optional shared memory override
 * @param {number} [expectedNodeCount] node count bound for entry rowIndex (defaults to `air_style_node_count(handle)` when exported)
 * @returns {undefined|Map<number, Map<string, string>>}
 */
export function readStyleKernelCustomPropsTable(exportsObj, handle, memory = undefined, expectedNodeCount = undefined) {
  const contract = inspectStyleKernelCustomPropsExports(exportsObj);
  if (!contract.available) return undefined;
  const callU32 = makeU32ExportCaller(exportsObj, 'custom-props');
  if (typeof exportsObj.air_style_custom_props_stride_u32 === 'function') {
    const stride = callU32('air_style_custom_props_stride_u32');
    if (stride !== STYLE_KERNEL_SCR1_STRIDE_U32) {
      throw abiViolation(
        `air_style_custom_props_stride_u32 returned ${stride} (expected ${STYLE_KERNEL_SCR1_STRIDE_U32})`,
        { operation: 'readOutputs', exportName: 'air_style_custom_props_stride_u32', stride },
      );
    }
  }
  const count = callU32('air_style_custom_props_count', handle);
  const ptr = callU32('air_style_custom_props_ptr', handle);
  const len = callU32('air_style_custom_props_len', handle);
  let nodeBound = expectedNodeCount;
  if (nodeBound === undefined && typeof exportsObj.air_style_node_count === 'function') {
    nodeBound = callU32('air_style_node_count', handle);
  }
  const bytes = sliceSessionTableBytes(
    exportsObj,
    memory,
    ptr,
    len,
    'air_style_custom_props_len',
    'custom-props',
  );
  const decoded = decodeStyleCustomPropsTable(bytes, nodeBound);
  if (decoded.entryCount !== count) {
    throw abiViolation(
      `air_style_custom_props_count ${count} does not match SCR1 header entryCount ${decoded.entryCount}`,
      { operation: 'readOutputs', count, entryCount: decoded.entryCount },
    );
  }
  return decoded.byRow;
}

// ---------------------------------------------------------------------------
// Session / bridge
// ---------------------------------------------------------------------------

function readSessionOutputs(exportsObj, handle) {
  const nodeCount = exportsObj.air_style_node_count(handle) >>> 0;
  const recomputedCount = exportsObj.air_style_recomputed_count(handle) >>> 0;
  const stylesPtr = exportsObj.air_style_styles_ptr(handle) >>> 0;
  const errorsPtr = exportsObj.air_style_errors_ptr(handle) >>> 0;
  const sidePtr = exportsObj.air_style_side_bytes_ptr(handle) >>> 0;
  const sideLen = exportsObj.air_style_side_bytes_len(handle) >>> 0;

  const buffer = exportsObj.memory.buffer;
  const records = [];
  const errors = [];
  if (nodeCount > 0) {
    const recordWords = nodeCount * STYLE_KERNEL_RECORD_WORDS;
    const recordBytes = recordWords * 4;
    const errorBytes = nodeCount * 4;
    if (stylesPtr === 0) {
      throw abiViolation('air_style_styles_ptr returned 0 with a non-empty node count', { nodeCount });
    }
    if (stylesPtr % 4 !== 0) {
      throw abiViolation(`air_style_styles_ptr ${stylesPtr} is not 4-byte aligned`, { stylesPtr, nodeCount });
    }
    if (!Number.isSafeInteger(recordBytes) || stylesPtr + recordBytes > buffer.byteLength) {
      throw abiViolation('style records exceed wasm memory', {
        stylesPtr,
        nodeCount,
        recordBytes,
        memoryBytes: buffer.byteLength,
      });
    }
    if (errorsPtr === 0) {
      throw abiViolation('air_style_errors_ptr returned 0 with a non-empty node count', { nodeCount });
    }
    if (errorsPtr % 4 !== 0) {
      throw abiViolation(`air_style_errors_ptr ${errorsPtr} is not 4-byte aligned`, { errorsPtr, nodeCount });
    }
    if (errorsPtr + errorBytes > buffer.byteLength) {
      throw abiViolation('node error rows exceed wasm memory', {
        errorsPtr,
        nodeCount,
        errorBytes,
        memoryBytes: buffer.byteLength,
      });
    }
    const flat = new Uint32Array(buffer, stylesPtr, recordWords);
    for (let i = 0; i < nodeCount; i += 1) {
      records.push(flat.slice(i * STYLE_KERNEL_RECORD_WORDS, (i + 1) * STYLE_KERNEL_RECORD_WORDS));
    }
    const errorView = new Uint32Array(buffer, errorsPtr, nodeCount);
    for (let i = 0; i < nodeCount; i += 1) errors.push(errorView[i] >>> 0);
  }

  let sideBytes = new Uint8Array(0);
  if (sideLen > 0) {
    if (sidePtr === 0) {
      throw abiViolation('air_style_side_bytes_ptr returned 0 with non-empty side bytes', { sideLen });
    }
    if (sidePtr + sideLen > buffer.byteLength) {
      throw abiViolation('side-table dump exceeds wasm memory', {
        sidePtr,
        sideLen,
        memoryBytes: buffer.byteLength,
      });
    }
    sideBytes = new Uint8Array(buffer, sidePtr, sideLen).slice();
  }

  const sideTables = sideLen > 0 ? decodeSideTables(sideBytes) : null;
  const sideRowCounts = new Array(STYLE_KERNEL_SIDE_TABLE_COUNT);
  for (let kind = 0; kind < STYLE_KERNEL_SIDE_TABLE_COUNT; kind += 1) {
    const count = exportsObj.air_style_side_row_count(handle, kind) >>> 0;
    sideRowCounts[kind] = count;
    if (sideTables) {
      const tableKind = SIDE_TABLE_KIND[kind];
      const rows = sideTables[tableKind];
      const decodedCount = Array.isArray(rows) ? rows.length : -1;
      if (decodedCount !== count) {
        throw abiViolation(
          `side-table row count mismatch for ${tableKind}: wasm=${count} decoded=${decodedCount}`,
          { kind, table: tableKind, wasmCount: count, decodedCount },
        );
      }
    }
  }

  const nodeErrors = [];
  for (let i = 0; i < errors.length; i += 1) {
    const rowCode = errors[i];
    if (rowCode === 0) continue;
    const info = describeStyleKernelNodeError(rowCode);
    nodeErrors.push(Object.freeze({
      nodeIndex: i,
      code: rowCode,
      name: info.name,
      errorCode: info.errorCode,
      message: info.message,
    }));
  }

  // M264: content-info feature kernels expose air_style_content_*. Absent
  // exports leave the content fields undefined (not an error); a present
  // surface is decoded fail-closed and must align with air_style_node_count.
  const contentTable = readStyleKernelContentTable(exportsObj, handle);
  if (contentTable !== undefined && contentTable.nodeCount !== nodeCount) {
    throw abiViolation(
      `SCT1 content row count ${contentTable.nodeCount} does not match node count ${nodeCount}`,
      { operation: 'readOutputs', nodeCount, contentNodeCount: contentTable.nodeCount },
    );
  }

  return {
    status: 0,
    rulesStatus: 0,
    treeStatus: 0,
    abiVersion: STYLE_KERNEL_ABI_VERSION,
    nodeCount,
    recomputedCount,
    records,
    errors,
    nodeErrors,
    errorCount: nodeErrors.length,
    ok: nodeErrors.length === 0,
    sideBytes,
    sideTables,
    sideRowCounts,
    contentBytes: contentTable === undefined ? undefined : contentTable.bytes,
    contentTable,
    contentRows: contentTable === undefined ? undefined : contentTable.rows,
  };
}

function readNodeErrorsOnly(exportsObj, handle) {
  const nodeCount = exportsObj.air_style_node_count(handle) >>> 0;
  if (nodeCount === 0) return [];
  const errorsPtr = exportsObj.air_style_errors_ptr(handle) >>> 0;
  const buffer = exportsObj.memory.buffer;
  if (errorsPtr === 0) {
    throw abiViolation('air_style_errors_ptr returned 0 with a non-empty node count', { nodeCount });
  }
  if (errorsPtr % 4 !== 0) {
    throw abiViolation(`air_style_errors_ptr ${errorsPtr} is not 4-byte aligned`, { errorsPtr, nodeCount });
  }
  if (errorsPtr + nodeCount * 4 > buffer.byteLength) {
    throw abiViolation('node error rows exceed wasm memory', {
      errorsPtr,
      nodeCount,
      errorBytes: nodeCount * 4,
      memoryBytes: buffer.byteLength,
    });
  }
  const view = new Uint32Array(buffer, errorsPtr, nodeCount);
  const nodeErrors = [];
  for (let i = 0; i < nodeCount; i += 1) {
    const rowCode = view[i] >>> 0;
    if (rowCode === 0) continue;
    const info = describeStyleKernelNodeError(rowCode);
    nodeErrors.push(Object.freeze({
      nodeIndex: i,
      code: rowCode,
      name: info.name,
      errorCode: info.errorCode,
      message: info.message,
    }));
  }
  return nodeErrors;
}

function nodeErrorsError(result) {
  const first = result.nodeErrors[0];
  let code = STYLE_KERNEL_ERROR.NODE_ERROR;
  if (first.code === STYLE_KERNEL_NODE_ERROR.NON_REPRESENTABLE) code = STYLE_KERNEL_ERROR.NODE_NON_REPRESENTABLE;
  else if (first.code === STYLE_KERNEL_NODE_ERROR.UNSUPPORTED) code = STYLE_KERNEL_ERROR.NODE_UNSUPPORTED;
  return new StyleKernelError(
    `style kernel resolve produced ${result.nodeErrors.length} typed node error(s) (first: node ${first.nodeIndex} ${first.name})`,
    code,
    {
      operation: 'resolve',
      rowErrorCode: first.code,
      nodeIndex: first.nodeIndex,
      nodeErrors: result.nodeErrors,
      nodeIndexes: result.nodeErrors.map((entry) => entry.nodeIndex),
      nodeCount: result.nodeCount,
    },
  );
}

export class StyleKernelSession {
  constructor(exportsObj, handle, coreContract = null) {
    this._exports = exportsObj;
    this._handle = handle >>> 0;
    this._disposed = false;
    this._resolved = false;
    this._coreContract = coreContract;
  }

  get handle() {
    return this._disposed ? 0 : this._handle;
  }

  get disposed() {
    return this._disposed;
  }

  get resolved() {
    return this._resolved && !this._disposed;
  }

  get contentInfoAvailable() {
    return inspectStyleKernelContentExports(this._exports).available;
  }

  get extrasInfoAvailable() {
    return inspectStyleKernelExtrasExports(this._exports).available;
  }

  get customPropsAvailable() {
    return inspectStyleKernelCustomPropsExports(this._exports).available;
  }

  get exports() {
    return this._exports;
  }

  _contract() {
    if (!this._coreContract) this._coreContract = inspectStyleKernelCoreContract(this._exports);
    return this._coreContract;
  }

  get coreAbiVersion() {
    return this._contract().abiVersion;
  }

  get capabilities() {
    return this._contract().capabilities;
  }

  get handoffAvailable() {
    return this._contract().handoffAvailable;
  }

  _requireHandoff(operation) {
    const contract = this._contract();
    if (!contract.handoffAvailable
      || typeof this._exports.air_style_publish_segments !== 'function'
      || typeof this._exports.air_style_segment_id !== 'function') {
      throw new StyleKernelError(
        `style kernel handoff segments are unavailable (core ABI ${String(contract.abiVersion)}, capabilities ${String(contract.capabilities)}; need core ABI 5 + CAP_ARENA_HANDOFF and publish/segment_id exports)`,
        STYLE_KERNEL_ERROR.HANDOFF_UNAVAILABLE,
        {
          operation,
          coreAbiVersion: contract.abiVersion,
          capabilities: contract.capabilities,
          requiredBit: CORE_HANDOFF_CAPABILITY,
        },
      );
    }
  }

  _assertActive(operation) {
    if (this._disposed) {
      throw new StyleKernelError(
        `style kernel session is disposed (${operation})`,
        STYLE_KERNEL_ERROR.DISPOSED,
        { operation },
      );
    }
  }

  registerRules(bytes) {
    this._assertActive('registerRules');
    const input = normalizeInputBytes(bytes, 'rules');
    const ptr = writeInput(this._exports, input);
    const status = this._exports.air_style_register_rules(this._handle, ptr, input.length) >>> 0;
    if (status !== 0) throw statusError('register_rules', status);
    this._resolved = false;
    return this;
  }

  setTree(bytes) {
    this._assertActive('setTree');
    const input = normalizeInputBytes(bytes, 'tree');
    const ptr = writeInput(this._exports, input);
    const status = this._exports.air_style_set_tree(this._handle, ptr, input.length) >>> 0;
    if (status !== 0) throw statusError('set_tree', status);
    this._resolved = false;
    return this;
  }

  resolve() {
    this._assertActive('resolve');
    const status = this._exports.air_style_resolve(this._handle) >>> 0;
    if (status !== 0) throw statusError('resolve', status);
    this._resolved = true;
    return this;
  }

  readOutputs() {
    this._assertActive('readOutputs');
    if (!this._resolved) {
      throw new StyleKernelError(
        'style kernel session has no resolved output; call resolve() first',
        STYLE_KERNEL_ERROR.NOT_RESOLVED,
        { operation: 'readOutputs' },
      );
    }
    return readSessionOutputs(this._exports, this._handle);
  }

  /**
   * Publish the resolved node rows (`STYLE_ROWS` kind 1) and UST1 side-table
   * stream (`STYLE_UST1` kind 2) to the ABI v3 handoff registry and return
   * their live segment ids (ABI §11.8). Kernel-to-kernel consumers read the
   * segments directly; this path never slices rows or decodes UST1 to JS.
   * The session must stay alive until consumers copy the segments.
   */
  publishSegments() {
    this._assertActive('publishSegments');
    this._requireHandoff('publishSegments');
    if (!this._resolved) {
      throw new StyleKernelError(
        'style kernel session has no resolved output; call resolve() first',
        STYLE_KERNEL_ERROR.NOT_RESOLVED,
        { operation: 'publishSegments' },
      );
    }
    const status = this._exports.air_style_publish_segments(this._handle) >>> 0;
    if (status !== 0) {
      if (status === STYLE_KERNEL_HANDOFF_STATUS.OUTPUT_NOT_RESOLVED) {
        throw new StyleKernelError(
          'style kernel publish_segments rejected: output not resolved (status 22)',
          STYLE_KERNEL_ERROR.NOT_RESOLVED,
          { operation: 'publishSegments', status },
        );
      }
      if (status === STYLE_KERNEL_HANDOFF_STATUS.BAD_HANDLE) {
        throw new StyleKernelError(
          'style kernel publish_segments rejected: bad handle (status 10)',
          STYLE_KERNEL_ERROR.BAD_HANDLE,
          { operation: 'publishSegments', status },
        );
      }
      const segment = styleStatusToSegmentError(status);
      if (segment) {
        throw new StyleKernelError(
          `style kernel publish_segments rejected: ${segment.name} (status ${status})`,
          STYLE_KERNEL_ERROR.HANDOFF_REJECTED,
          {
            operation: 'publishSegments',
            status,
            segmentError: segment.code,
            segmentErrorName: segment.name,
          },
        );
      }
      throw statusError('publish_segments', status);
    }
    const rowsId = this._exports.air_style_segment_id(this._handle, STYLE_KERNEL_HANDOFF_SEGMENT_KIND.STYLE_ROWS) >>> 0;
    const ust1Id = this._exports.air_style_segment_id(this._handle, STYLE_KERNEL_HANDOFF_SEGMENT_KIND.STYLE_UST1) >>> 0;
    if (rowsId === 0 || ust1Id === 0) {
      throw abiViolation(
        `air_style_publish_segments succeeded but segment ids are incomplete (rows=${rowsId}, ust1=${ust1Id})`,
        { rowsId, ust1Id },
      );
    }
    return Object.freeze({ rowsId, ust1Id, rowsSegmentId: rowsId, ust1SegmentId: ust1Id });
  }

  /** Live segment id for `kind` 1 (`STYLE_ROWS`) or 2 (`STYLE_UST1`); 0 when none. */
  segmentId(kind) {
    this._assertActive('segmentId');
    this._requireHandoff('segmentId');
    let numeric;
    if (typeof kind === 'string') {
      const upper = kind.toUpperCase();
      numeric = upper === 'STYLE_ROWS' || upper === 'ROWS' ? SEGMENT_KIND.STYLE_ROWS
        : (upper === 'STYLE_UST1' || upper === 'UST1' ? SEGMENT_KIND.STYLE_UST1 : null);
    } else if (kind === SEGMENT_KIND.STYLE_ROWS || kind === SEGMENT_KIND.STYLE_UST1) {
      numeric = kind;
    } else {
      numeric = null;
    }
    if (numeric === null) {
      throw new StyleKernelError(
        `style kernel segmentId expects STYLE_ROWS (1) or STYLE_UST1 (2), got ${String(kind)}`,
        STYLE_KERNEL_ERROR.INVALID_OPTIONS,
        { operation: 'segmentId', kind },
      );
    }
    return this._exports.air_style_segment_id(this._handle, numeric) >>> 0;
  }

  dispose() {
    if (this._disposed) return;
    const handle = this._handle;
    try {
      this._exports.air_style_session_free(handle);
    } finally {
      this._disposed = true;
      this._resolved = false;
      this._handle = 0;
    }
  }
}

/**
 * Live kernel-to-kernel handle returned by `StyleKernelBridge.resolveToSegments`:
 * owns the style session (segments stay live until `dispose()`) and the
 * published `STYLE_ROWS` / `STYLE_UST1` segment ids. No JS row slice and no
 * UST1 decode happens on this path.
 */
export class StyleKernelSegmentHandle {
  constructor(session, ids) {
    this._session = session;
    this._rowsId = ids.rowsId;
    this._ust1Id = ids.ust1Id;
  }

  get handle() {
    return this._session.handle;
  }

  get rowsId() {
    return this._session.disposed ? 0 : this._rowsId;
  }

  get ust1Id() {
    return this._session.disposed ? 0 : this._ust1Id;
  }

  get rowsSegmentId() {
    return this.rowsId;
  }

  get ust1SegmentId() {
    return this.ust1Id;
  }

  get nodeCount() {
    return this._session.disposed ? 0 : (this._session._exports.air_style_node_count(this._session._handle) >>> 0);
  }

  get disposed() {
    return this._session.disposed;
  }

  segmentId(kind) {
    return this._session.segmentId(kind);
  }

  publishSegments() {
    const ids = this._session.publishSegments();
    this._rowsId = ids.rowsId;
    this._ust1Id = ids.ust1Id;
    return ids;
  }

  dispose() {
    this._session.dispose();
  }
}

function parseResolveArgs(input, maybeTree, maybeOptions) {
  if (isBytesLike(input)) {
    return {
      rules: input,
      tree: maybeTree,
      options: maybeOptions && typeof maybeOptions === 'object' ? maybeOptions : {},
    };
  }
  if (input && typeof input === 'object') {
    const rules = input.rules !== undefined ? input.rules : input.rulesBytes;
    const tree = input.tree !== undefined ? input.tree : input.treeBytes;
    return { rules, tree, options: input };
  }
  throw new StyleKernelError(
    'resolve expects ({ rules, tree }) bytes or (rulesBytes, treeBytes)',
    STYLE_KERNEL_ERROR.INVALID_OPTIONS,
    { operation: 'resolve' },
  );
}

export class StyleKernelBridge {
  constructor(options = {}) {
    const opts = normalizeBridgeOptions(options, 'createStyleKernelBridge');
    const exportsObj = opts[INTERNAL_EXPORTS] !== undefined
      ? opts[INTERNAL_EXPORTS]
      : loadStyleKernelExportsSync(opts);
    this._exports = validateStyleKernelExports(exportsObj);
    this._coreContract = inspectStyleKernelCoreContract(this._exports);
    this._contentContract = inspectStyleKernelContentExports(this._exports);
    this._extrasContract = inspectStyleKernelExtrasExports(this._exports);
    this._customPropsContract = inspectStyleKernelCustomPropsExports(this._exports);
    if (opts.handoffRequired === true && !this._coreContract.handoffAvailable) {
      throw new StyleKernelError(
        `style kernel handoff segments are required but unavailable (core ABI ${String(this._coreContract.abiVersion)}, capabilities ${String(this._coreContract.capabilities)})`,
        STYLE_KERNEL_ERROR.HANDOFF_UNAVAILABLE,
        {
          operation: 'load',
          coreAbiVersion: this._coreContract.abiVersion,
          capabilities: this._coreContract.capabilities,
          requiredBit: CORE_HANDOFF_CAPABILITY,
        },
      );
    }
  }

  static async load(options = {}) {
    return createStyleKernelBridgeAsync(options);
  }

  get abiVersion() {
    return STYLE_KERNEL_ABI_VERSION;
  }

  get wasmRelativePath() {
    return STYLE_KERNEL_WASM_RELATIVE_PATH;
  }

  get coreAbiVersion() {
    return this._coreContract.abiVersion;
  }

  get capabilities() {
    return this._coreContract.capabilities;
  }

  get handoffAvailable() {
    return this._coreContract.handoffAvailable;
  }

  get contentInfoAvailable() {
    return this._contentContract.available;
  }

  get extrasInfoAvailable() {
    return this._extrasContract.available;
  }

  get customPropsAvailable() {
    return this._customPropsContract.available;
  }

  get exports() {
    return this._exports;
  }

  createSession() {
    const handle = this._exports.air_style_session_new() >>> 0;
    if (handle === 0) {
      throw abiViolation('air_style_session_new returned handle 0');
    }
    return new StyleKernelSession(this._exports, handle, this._coreContract);
  }

  resolve(input, maybeTree, maybeOptions) {
    const { rules, tree, options } = parseResolveArgs(input, maybeTree, maybeOptions);
    const missing = [];
    if (rules === undefined || rules === null) missing.push('rules');
    if (tree === undefined || tree === null) missing.push('tree');
    if (missing.length > 0) {
      throw new StyleKernelError(
        `style kernel resolve requires ${missing.join(' and ')} bytes`,
        STYLE_KERNEL_ERROR.INVALID_OPTIONS,
        { operation: 'resolve', missing },
      );
    }
    const allowNodeErrors = options.allowNodeErrors === true;
    const session = this.createSession();
    let result;
    try {
      session.registerRules(rules);
      session.setTree(tree);
      session.resolve();
      result = session.readOutputs();
    } finally {
      session.dispose();
    }
    if (result.nodeErrors.length > 0 && !allowNodeErrors) {
      throw nodeErrorsError(result);
    }
    return result;
  }

  /**
   * Kernel-to-kernel handoff entry: resolve `{ rules, tree }` and publish the
   * output as `STYLE_ROWS` (kind 1) / `STYLE_UST1` (kind 2) handoff segments,
   * returning a live `StyleKernelSegmentHandle` with the segment ids and owning
   * session. No style row slice and no UST1 decode-to-JS happens on this path.
   * Fail-closed: throws `HANDOFF_UNAVAILABLE` when the core is not ABI v3 with
   * `CAP_ARENA_HANDOFF`; there is no fallback to the staged JS output path.
   * Per-node error rows are still rejected unless `allowNodeErrors: true`.
   */
  resolveToSegments(input, maybeTree, maybeOptions) {
    const { rules, tree, options } = parseResolveArgs(input, maybeTree, maybeOptions);
    const missing = [];
    if (rules === undefined || rules === null) missing.push('rules');
    if (tree === undefined || tree === null) missing.push('tree');
    if (missing.length > 0) {
      throw new StyleKernelError(
        `style kernel resolveToSegments requires ${missing.join(' and ')} bytes`,
        STYLE_KERNEL_ERROR.INVALID_OPTIONS,
        { operation: 'resolveToSegments', missing },
      );
    }
    const allowNodeErrors = options.allowNodeErrors === true;
    const session = this.createSession();
    try {
      session.registerRules(rules);
      session.setTree(tree);
      session.resolve();
      const nodeErrors = readNodeErrorsOnly(this._exports, session.handle);
      if (nodeErrors.length > 0 && !allowNodeErrors) {
        throw nodeErrorsError({ nodeErrors, nodeCount: session._exports.air_style_node_count(session._handle) >>> 0 });
      }
      const ids = session.publishSegments();
      return new StyleKernelSegmentHandle(session, ids);
    } catch (err) {
      session.dispose();
      throw err;
    }
  }
}

export function createStyleKernelBridge(options = {}) {
  return new StyleKernelBridge(options);
}

export async function createStyleKernelBridgeAsync(options = {}) {
  const opts = normalizeBridgeOptions(options, 'createStyleKernelBridgeAsync');
  const exportsObj = await loadStyleKernelExportsAsync(opts);
  return new StyleKernelBridge({ [INTERNAL_EXPORTS]: exportsObj, handoffRequired: opts.handoffRequired === true });
}

export default createStyleKernelBridge;
