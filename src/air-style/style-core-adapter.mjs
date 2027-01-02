/**
 * Pure JS adapter for the style kernel namespace (`air_style_*`) driven by an
 * injected unified core `{ exports, memory }` pair (or a standalone style
 * exports injection).
 *
 * The adapter consumes the 15 required style namespace session/record exports
 * of the unified persistent core (`CORE_STYLE_EXPORTS_V5` superset in
 * `src/air-kernel-core/core-loader.mjs`, or standalone style wasm when no
 * unified-core probes are present) plus one shared linear memory:
 *
 *   air_style_abi_version / session_new / session_free / input_ensure /
 *   input_ptr / register_rules / set_tree / resolve / node_count /
 *   styles_ptr / errors_ptr / recomputed_count / side_bytes_ptr /
 *   side_bytes_len / side_row_count.
 *
 * Optional `selector-parse` surface (VNODE-1b, M392): when the injected
 * exports also carry all 8 `air_style_selector_*` functions (Cargo feature
 * `selector-parse`, unified core `crates/audit-core/dist/audit_core.wasm`) and
 * `air_style_selector_abi_version()` returns 1, the adapter exposes a
 * kernel-backed selector parser (`selectorParser` / `parseSelector` /
 * `parseSelectorList`, see `selector.mjs`). Selector parsing is kernel-only
 * (M499): the adapter keeps no JS oracle fallback, so when the 8 exports are
 * absent (partial surfaces included) the adapter still builds for its
 * non-selector features, `selectorParseAvailable` is false and
 * `parseSelector` / `parseSelectorList` throw the typed
 * `STYLE_CORE_ADAPTER_SELECTOR_KERNEL_UNAVAILABLE` error instead of parsing
 * in JS. A full surface with a wrong selector ABI version, a throwing probe
 * or a throwing export getter fails closed at creation time.
 *
 * Session lifecycle: `createSession()` allocates a style session handle and
 * returns a fail-closed session object with `registerRules(bytes)`,
 * `setTree(bytes)`, `resolve()`, readers (`readOutputs`, `readRecords`,
 * `readErrors`, `readSideBytes`, `readSideRowCounts`) and `dispose()`.
 * `resolve(input)` runs a one-shot session and always releases it.
 *
 * Readers return the 128-word StyleRecord v2 rows (copied out as
 * `Uint32Array(128)`), per-row error codes plus typed `nodeErrors`, and the
 * raw SST1 side-table bytes (format-agnostic copy; no SST1 decoding here) with
 * the 12 `air_style_side_row_count` row counts.
 *
 * Fail-closed validation:
 *   - injection sources normalize to one exports table and one shared memory;
 *     differing bindings or memories throw typed errors;
 *   - all 15 required `air_style_*` functions must be callable and
 *     `air_style_abi_version()` must be `STYLE_KERNEL_ABI_VERSION` (1);
 *   - memory must be a WebAssembly.Memory-like object with a live ArrayBuffer;
 *     every pointer/length pair is bounds- and alignment-checked, and the
 *     memory buffer is re-read after every call that may grow it;
 *   - a unified-core surface (explicit core wrapper, `air_core_*` probes,
 *     wrapper capabilities, or other namespace exports) must expose both
 *     `air_core_abi_version` (must be the unified core ABI version 5;
 *     older ABI cores fail closed as `CORE_ABI_VERSION_MISMATCH`) and
 *     `air_core_capabilities` with reserved bit 0 clear, no unknown bits
 *     against the dist known mask 0x7ffffffe (bits 1..30), and the STYLE
 *     bit (bit 2) set;
 *   - ABI statuses map to typed errors: APR1 1..9, AST1 100+, 10 bad handle,
 *     11 out-of-bounds, 20 rules not set, 21 tree not set.
 *
 * Binding / report interface: `STYLE_CORE_DEFAULT_RESOLVER` is `'kernel'`.
 * `resolveStyleCoreAdapter(options)` returns `null` when no core source is
 * injected (unbound signal only, never a JS-resolver fallback); invalid
 * option types or invalid sources throw typed fail-closed errors.
 * `getStyleCoreAdapterReport(options)` returns a frozen report describing
 * either the validated adapter (`mode: 'unified-core'` or `'standalone'`) or
 * the unbound report (`mode: 'kernel'`, `available: false`,
 * `reason: 'no-core-source'`), and `adapter.report()` reports the active
 * adapter state.
 *
 * Pure JS + WebAssembly only: no Node built-ins, no host globals, no
 * dynamic code generation, LF endings.
 */

import { STYLE_RECORD_V2_STRIDE_WORDS } from '../air-contracts/style-record-v2.mjs';
import { SIDE_TABLE_KIND } from '../air-contracts/style-side-tables-core.mjs';
import {
  SELECTOR_KERNEL_ABI_VERSION,
  SELECTOR_KERNEL_DIALECT,
  SELECTOR_KERNEL_ERROR,
  SELECTOR_KERNEL_FUNCTION_EXPORTS,
  SelectorError,
  SelectorKernelError,
  createSelectorKernelParser,
  hasSelectorKernelExports,
} from './selector.mjs';

export const STYLE_CORE_ADAPTER_NAME = 'style-core-adapter';
export const STYLE_CORE_NAMESPACE = 'style';
/** Kernel is the default style resolver; there is no JS resolver fallback. */
export const STYLE_CORE_DEFAULT_RESOLVER = 'kernel';
/** `air_core_abi_version()` accepted value (S5-7b: unified core ABI v5 only). */
export const STYLE_CORE_ABI_VERSION = 5;
/** Historical core ABI v4 constant (M376); ABI 4 cores are rejected (`CORE_ABI_VERSION_MISMATCH`). */
/** Core ABI version v5 (M444): adds bits 22/23; M456 adds bits 24/25; M518 adds bits 26..30, caps 0x7ffffffe. */
export const STYLE_CORE_ABI_VERSION_V5 = 5;
/** Core ABI versions this adapter accepts: v5 only (S5-7b, M484). */
export const STYLE_CORE_SUPPORTED_ABI_VERSIONS = Object.freeze([5]);
/** `air_style_abi_version()` expected value. */
export const STYLE_KERNEL_ABI_VERSION = 1;
/** StyleRecord v2 words per node row (128). */
export const STYLE_CORE_RECORD_WORDS = STYLE_RECORD_V2_STRIDE_WORDS;
/** Number of typed side tables (12). */
export const STYLE_CORE_SIDE_TABLE_COUNT = SIDE_TABLE_KIND.length;
export const STYLE_CORE_SIDE_TABLE_KINDS = SIDE_TABLE_KIND;

// M531: per-row kernel node index side channel. Every `readSessionOutputs`
// slices the 128-word StyleRecord v2 rows in node order from
// `air_style_styles_ptr`; the row instance's 0-based position in that table is
// the exact `nodeIndex` the style kernel's clip reference-box map keys on
// (`air_style_clip_refbox_map_ptr` / `_len`, `[nodeIndex, code, ...]` pairs;
// node 0 = root node). The index rides a WeakMap keyed by the exact
// Uint32Array instance so it never appears in the row words and is GC'd with
// the row; rows decoded from other sources (JS emitter, binary UST1) carry no
// entry and read as `undefined`.
const STYLE_CORE_ROW_INDEX = new WeakMap();
const NODE_ERROR_INFO_CACHE = new Map();

function describeStyleCoreNodeErrorCached(rowCode) {
  const cached = NODE_ERROR_INFO_CACHE.get(rowCode);
  if (cached !== undefined) return cached;
  const info = describeStyleCoreNodeError(rowCode);
  if (NODE_ERROR_INFO_CACHE.size < 64) NODE_ERROR_INFO_CACHE.set(rowCode, info);
  return info;
}

/** Record the 0-based kernel row index for a sliced StyleRecord v2 row. */
export function setStyleCoreRowIndex(words, index) {
  if (!words || typeof words !== 'object') return false;
  if (!Number.isInteger(index) || index < 0) return false;
  STYLE_CORE_ROW_INDEX.set(words, index);
  return true;
}

/** Read the 0-based kernel row index attached to a StyleRecord v2 row. */
export function getStyleCoreRowIndex(words) {
  if (!words || typeof words !== 'object') return undefined;
  const value = STYLE_CORE_ROW_INDEX.get(words);
  return Number.isInteger(value) ? value : undefined;
}

/** Unified core capability bits (mirrors capability-router.mjs / audit-core). */
export const STYLE_CORE_CAPABILITY = Object.freeze({
  RESERVED: 1,
  LAYOUT: 2,
  STYLE: 4,
  RENDER: 8,
  FONT: 16,
  SHARED_MEMORY: 32,
  ZERO_COPY_ARENA: 64,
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
  LAYOUT_STICKY_V1: 0x1000000,
  STYLE_SELECTOR_QUERY: 0x2000000,
  RENDER_FILTER_STEP_MATRIX: 0x4000000,
  RENDER_BG_CONIC: 0x8000000,
  RENDER_GROUP_BOUNDS: 0x10000000,
  STYLE_VALUES_PARSE: 0x20000000,
  STYLE_INLINE_PARSE: 0x40000000,
});

// S5-7b (M484): ABI 5 known capability mask (bits 1..30 = 0x7ffffffe), the
// exact mask reported by the committed dist core. The v3/v4 constants are
// kept as exported historical values only; validation always uses the ABI 5
// mask.
export const STYLE_CORE_KNOWN_CAPABILITIES = 0x7ffffffe;
export const STYLE_CORE_KNOWN_CAPABILITIES_V5 = 0x7ffffffe;

const APR1_ERROR = Object.freeze({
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

const TREE_ERROR = Object.freeze({
  MAGIC: 1,
  VERSION: 2,
  TRUNCATED: 3,
  LIMIT: 4,
  BAD_PARENT: 5,
  BAD_KIND: 6,
  BAD_FLAG: 7,
});

/** The 15 required `air_style_*` session/record exports (subset of core-loader `CORE_STYLE_EXPORTS_V5`). */
export const STYLE_CORE_FUNCTION_EXPORTS = Object.freeze([
  'air_style_abi_version',
  'air_style_errors_ptr',
  'air_style_input_ensure',
  'air_style_input_ptr',
  'air_style_node_count',
  'air_style_recomputed_count',
  'air_style_register_rules',
  'air_style_resolve',
  'air_style_session_free',
  'air_style_session_new',
  'air_style_set_tree',
  'air_style_side_bytes_len',
  'air_style_side_bytes_ptr',
  'air_style_side_row_count',
  'air_style_styles_ptr',
]);

/** The shared memory export name plus the 15 style function exports. */
export const STYLE_CORE_REQUIRED_EXPORTS = Object.freeze([
  'memory',
  ...STYLE_CORE_FUNCTION_EXPORTS,
]);

/**
 * Optional `selector-parse` feature exports (VNODE-1b, M392): the 8
 * `air_style_selector_*` functions. Feature-detected on the injected exports;
 * not required, never part of STYLE_CORE_FUNCTION_EXPORTS / REQUIRED_EXPORTS.
 */
export const STYLE_CORE_SELECTOR_FUNCTION_EXPORTS = SELECTOR_KERNEL_FUNCTION_EXPORTS;
/** `air_style_selector_abi_version()` expected value. */
export const STYLE_CORE_SELECTOR_ABI_VERSION = SELECTOR_KERNEL_ABI_VERSION;
/** Selector dialect codes (`0` style, `1` query). */
export const STYLE_CORE_SELECTOR_DIALECT = SELECTOR_KERNEL_DIALECT;

export const STYLE_CORE_STATUS = Object.freeze({
  OK: 0,
  BAD_HANDLE: 10,
  OUT_OF_BOUNDS: 11,
  RULES_NOT_SET: 20,
  TREE_NOT_SET: 21,
  TREE_ERROR_BASE: 100,
});

export const STYLE_CORE_APR1_ERROR = APR1_ERROR;
export const STYLE_CORE_TREE_ERROR = TREE_ERROR;

export const STYLE_CORE_NODE_ERROR = Object.freeze({
  NONE: 0,
  NON_REPRESENTABLE: 1,
  UNSUPPORTED: 2,
});

export const STYLE_CORE_ADAPTER_ERROR = Object.freeze({
  INVALID_OPTIONS: 'STYLE_CORE_ADAPTER_INVALID_OPTIONS',
  INVALID_SOURCE: 'STYLE_CORE_ADAPTER_INVALID_SOURCE',
  INVALID_EXPORTS: 'STYLE_CORE_ADAPTER_INVALID_EXPORTS',
  MISSING_EXPORTS: 'STYLE_CORE_ADAPTER_MISSING_EXPORTS',
  INJECTION_CONFLICT: 'STYLE_CORE_ADAPTER_INJECTION_CONFLICT',
  MEMORY_INVALID: 'STYLE_CORE_ADAPTER_MEMORY_INVALID',
  MEMORY_MISMATCH: 'STYLE_CORE_ADAPTER_MEMORY_MISMATCH',
  ABI_PROBE_FAILED: 'STYLE_CORE_ADAPTER_ABI_PROBE_FAILED',
  ABI_VERSION_MISMATCH: 'STYLE_CORE_ADAPTER_ABI_VERSION_MISMATCH',
  CORE_PROBES_MISSING: 'STYLE_CORE_ADAPTER_CORE_PROBES_MISSING',
  CORE_PROBE_FAILED: 'STYLE_CORE_ADAPTER_CORE_PROBE_FAILED',
  CORE_ABI_VERSION_MISMATCH: 'STYLE_CORE_ADAPTER_CORE_ABI_VERSION_MISMATCH',
  CAPABILITIES_INVALID: 'STYLE_CORE_ADAPTER_CAPABILITIES_INVALID',
  CAPABILITY_UNSUPPORTED: 'STYLE_CORE_ADAPTER_CAPABILITY_UNSUPPORTED',
  INVALID_BYTES: 'STYLE_CORE_ADAPTER_INVALID_BYTES',
  EXPORT_CALL_FAILED: 'STYLE_CORE_ADAPTER_EXPORT_CALL_FAILED',
  ABI_VIOLATION: 'STYLE_CORE_ADAPTER_ABI_VIOLATION',
  APR1_REJECTED: 'STYLE_CORE_ADAPTER_APR1_REJECTED',
  TREE_REJECTED: 'STYLE_CORE_ADAPTER_TREE_REJECTED',
  BAD_HANDLE: 'STYLE_CORE_ADAPTER_BAD_HANDLE',
  OUT_OF_BOUNDS: 'STYLE_CORE_ADAPTER_OUT_OF_BOUNDS',
  RULES_NOT_SET: 'STYLE_CORE_ADAPTER_RULES_NOT_SET',
  TREE_NOT_SET: 'STYLE_CORE_ADAPTER_TREE_NOT_SET',
  RESOLVE_FAILED: 'STYLE_CORE_ADAPTER_RESOLVE_FAILED',
  SESSION_ALLOC_FAILED: 'STYLE_CORE_ADAPTER_SESSION_ALLOC_FAILED',
  NODE_NON_REPRESENTABLE: 'STYLE_CORE_ADAPTER_NODE_NON_REPRESENTABLE',
  NODE_UNSUPPORTED: 'STYLE_CORE_ADAPTER_NODE_UNSUPPORTED',
  NODE_ERROR: 'STYLE_CORE_ADAPTER_NODE_ERROR',
  NOT_RESOLVED: 'STYLE_CORE_ADAPTER_NOT_RESOLVED',
  DISPOSED: 'STYLE_CORE_ADAPTER_DISPOSED',
  LIVE_SESSIONS: 'STYLE_CORE_ADAPTER_LIVE_SESSIONS',
  SELECTOR_ABI_VERSION_MISMATCH: 'STYLE_CORE_ADAPTER_SELECTOR_ABI_VERSION_MISMATCH',
  SELECTOR_PROBE_FAILED: 'STYLE_CORE_ADAPTER_SELECTOR_PROBE_FAILED',
  SELECTOR_DIALECT_UNSUPPORTED: 'STYLE_CORE_ADAPTER_SELECTOR_DIALECT_UNSUPPORTED',
  SELECTOR_KERNEL_UNAVAILABLE: 'STYLE_CORE_ADAPTER_SELECTOR_KERNEL_UNAVAILABLE',
});

const FLATTENED_DETAIL_KEYS = Object.freeze([
  'operation',
  'exportName',
  'status',
  'expected',
  'actual',
  'abiVersion',
  'supported',
  'missing',
  'capabilities',
  'unknownBits',
  'requiredBit',
  'namespace',
  'source',
  'sources',
  'reason',
  'conflict',
  'nodeIndex',
  'nodeErrors',
  'rowErrorCode',
  'nodeCount',
  'apr1Code',
  'apr1Name',
  'jsKind',
  'treeCode',
  'treeName',
  'handles',
  'live',
  'probe',
  'ptr',
  'length',
  'memoryBytes',
  'label',
  'inputPtr',
  'explicitCore',
  'type',
  'key',
  'dialect',
]);

export class StyleCoreAdapterError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'StyleCoreAdapterError';
    this.code = code;
    const detailObject = details && typeof details === 'object' ? { ...details } : {};
    this.status = detailObject.status === undefined ? null : detailObject.status;
    this.details = Object.freeze(detailObject);
    for (const key of FLATTENED_DETAIL_KEYS) {
      if (detailObject[key] !== undefined) this[key] = detailObject[key];
    }
    if (detailObject.cause !== undefined) this.cause = detailObject.cause;
  }
}

function invertCodeMap(map) {
  const out = {};
  for (const [name, code] of Object.entries(map)) out[code] = name;
  return Object.freeze(out);
}

const APR1_ERROR_NAMES = invertCodeMap(APR1_ERROR);
const TREE_ERROR_NAMES = invertCodeMap(TREE_ERROR);
const NODE_ERROR_NAMES = invertCodeMap(STYLE_CORE_NODE_ERROR);

const NODE_ERROR_MESSAGES = Object.freeze({
  1: 'non-representable in the rev-0 128-word StyleRecord v2 schema',
  2: 'unsupported feature in the style kernel slice',
});

const CORE_KEYS = Object.freeze(['styleCore', 'core', 'unifiedCore']);
const EXPORTS_KEYS = Object.freeze([
  'styleExports',
  'styleKernelExports',
  'styleWasmExports',
  'exports',
  'wasmExports',
  'coreExports',
]);
const INSTANCE_KEYS = Object.freeze([
  'styleInstance',
  'styleKernelInstance',
  'styleWasmInstance',
  'wasmInstance',
  'instance',
]);
const MEMORY_KEYS = Object.freeze([
  'memory',
  'sharedMemory',
  'wasmMemory',
  'styleMemory',
  'coreMemory',
]);
const CAPABILITIES_OPTION_KEYS = Object.freeze(['capabilities', 'airCoreCapabilities']);
const ALL_OPTION_KEYS = Object.freeze([
  ...CORE_KEYS,
  ...EXPORTS_KEYS,
  ...INSTANCE_KEYS,
  ...MEMORY_KEYS,
  ...CAPABILITIES_OPTION_KEYS,
]);
const MARKER_EXPORT_KEYS = Object.freeze([
  'air_style_abi_version',
  'air_style_session_new',
  'air_core_abi_version',
  'air_core_capabilities',
]);
const OTHER_NAMESPACE_PREFIXES = Object.freeze(['air_layout_', 'air_render_', 'fs_']);

function errorText(err) {
  return err && err.message ? String(err.message) : String(err);
}

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function present(value) {
  return value !== undefined && value !== null;
}

function readProp(target, key) {
  try {
    return { ok: true, value: target[key] };
  } catch (error) {
    return { ok: false, error };
  }
}

function isArrayBufferLike(buffer, requireNonEmpty = false) {
  if (!buffer || typeof buffer !== 'object') return false;
  try {
    const tag = Object.prototype.toString.call(buffer);
    if (tag !== '[object ArrayBuffer]' && tag !== '[object SharedArrayBuffer]') return false;
    const length = buffer.byteLength;
    if (typeof length !== 'number' || !Number.isFinite(length)) return false;
    return requireNonEmpty ? length > 0 : length >= 0;
  } catch (_bufferError) {
    return false;
  }
}

function isBytesLike(value) {
  if (!value || typeof value !== 'object') return false;
  try {
    if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(value)) return true;
    const tag = Object.prototype.toString.call(value);
    return tag === '[object ArrayBuffer]' || tag === '[object SharedArrayBuffer]';
  } catch (_bytesError) {
    return false;
  }
}

function normalizeBytes(value, label) {
  if (value === null || value === undefined) {
    throw new StyleCoreAdapterError(
      `style core adapter: ${label} bytes are required`,
      STYLE_CORE_ADAPTER_ERROR.INVALID_BYTES,
      { label, reason: 'missing' },
    );
  }
  let bytes = null;
  try {
    if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(value)) {
      bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    } else {
      const tag = Object.prototype.toString.call(value);
      if (tag === '[object ArrayBuffer]' || tag === '[object SharedArrayBuffer]') {
        bytes = new Uint8Array(value);
      }
    }
  } catch (error) {
    throw new StyleCoreAdapterError(
      `style core adapter: ${label} bytes could not be read: ${errorText(error)}`,
      STYLE_CORE_ADAPTER_ERROR.INVALID_BYTES,
      { label, cause: error },
    );
  }
  if (bytes === null) {
    throw new StyleCoreAdapterError(
      `style core adapter: ${label} must be a Uint8Array, ArrayBuffer, or ArrayBufferView`,
      STYLE_CORE_ADAPTER_ERROR.INVALID_BYTES,
      { label },
    );
  }
  if (bytes.byteLength > 0xffffffff) {
    throw new StyleCoreAdapterError(
      `style core adapter: ${label} exceeds the 32-bit wasm ABI length limit`,
      STYLE_CORE_ADAPTER_ERROR.INVALID_BYTES,
      { label, byteLength: bytes.byteLength },
    );
  }
  return bytes;
}

function validateMemoryValue(value, source) {
  if (!isObjectLike(value)) {
    throw new StyleCoreAdapterError(
      `style core adapter: memory from ${source} must be a WebAssembly memory-like object`,
      STYLE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      { source, reason: 'not-object' },
    );
  }
  if ((typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(value)) || isArrayBufferLike(value)) {
    throw new StyleCoreAdapterError(
      `style core adapter: memory from ${source} must expose .buffer, not be a bare buffer/view`,
      STYLE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      { source, reason: 'not-memory' },
    );
  }
  const bufferRes = readProp(value, 'buffer');
  if (!bufferRes.ok) {
    throw new StyleCoreAdapterError(
      `style core adapter: memory.buffer getter from ${source} threw: ${errorText(bufferRes.error)}`,
      STYLE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      { source, reason: 'buffer-getter', cause: bufferRes.error },
    );
  }
  if (!isArrayBufferLike(bufferRes.value, true)) {
    throw new StyleCoreAdapterError(
      `style core adapter: memory buffer from ${source} must be a non-empty ArrayBuffer`,
      STYLE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      { source, reason: 'invalid-buffer' },
    );
  }
  return value;
}

function currentMemoryBuffer(memory) {
  let buffer;
  try {
    buffer = memory.buffer;
  } catch (error) {
    throw new StyleCoreAdapterError(
      `style core adapter: memory.buffer getter threw: ${errorText(error)}`,
      STYLE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      { reason: 'buffer-getter', cause: error },
    );
  }
  if (!isArrayBufferLike(buffer, true)) {
    throw new StyleCoreAdapterError(
      'style core adapter: memory buffer must be a non-empty ArrayBuffer',
      STYLE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      { reason: 'invalid-buffer' },
    );
  }
  return buffer;
}

/**
 * Typed description of a per-row kernel error code (0 OK, 1 non-representable,
 * 2 unsupported, other non-zero unknown).
 */
export function describeStyleCoreNodeError(code) {
  const numeric = typeof code === 'number' && Number.isInteger(code) && code >= 0 ? code : -1;
  if (numeric === 0) {
    return Object.freeze({ code: 0, name: 'NONE', errorCode: null, message: null });
  }
  const name = NODE_ERROR_NAMES[numeric] || 'UNKNOWN';
  let errorCode = STYLE_CORE_ADAPTER_ERROR.NODE_ERROR;
  if (numeric === STYLE_CORE_NODE_ERROR.NON_REPRESENTABLE) {
    errorCode = STYLE_CORE_ADAPTER_ERROR.NODE_NON_REPRESENTABLE;
  } else if (numeric === STYLE_CORE_NODE_ERROR.UNSUPPORTED) {
    errorCode = STYLE_CORE_ADAPTER_ERROR.NODE_UNSUPPORTED;
  }
  const message = NODE_ERROR_MESSAGES[numeric] || `unknown style core row error ${numeric}`;
  return Object.freeze({ code: numeric, name, errorCode, message });
}

/**
 * JS error constructor name for an APR1 status code (6/7 -> TypeError, other
 * 1..9 -> RangeError, 0/other -> null), mirroring `Apr1Error::js_kind`.
 */
export function apr1StatusToJsErrorName(status) {
  const code = Number(status);
  if (!Number.isInteger(code)) return null;
  if (code === APR1_ERROR.BAD_TAG || code === APR1_ERROR.BAD_VALUE) return 'TypeError';
  if (code >= 1 && code <= 9) return 'RangeError';
  return null;
}

// ---------------------------------------------------------------------------
// Injection classification and validation
// ---------------------------------------------------------------------------

function hasRawExportsShape(value) {
  for (const key of MARKER_EXPORT_KEYS) {
    const result = readProp(value, key);
    if (!result.ok) {
      throw new StyleCoreAdapterError(
        `style core adapter: reading exports.${key} threw: ${errorText(result.error)}`,
        STYLE_CORE_ADAPTER_ERROR.INVALID_EXPORTS,
        { exportName: key, cause: result.error },
      );
    }
    if (result.value !== undefined) return true;
  }
  let keys;
  try {
    keys = Object.keys(value);
  } catch (error) {
    throw new StyleCoreAdapterError(
      `style core adapter: exports keys could not be read: ${errorText(error)}`,
      STYLE_CORE_ADAPTER_ERROR.INVALID_EXPORTS,
      { cause: error },
    );
  }
  return keys.some((key) => key.startsWith('air_style_') || key.startsWith('air_core_'));
}

function readOptionEntries(options) {
  const entries = {};
  for (const key of ALL_OPTION_KEYS) {
    const result = readProp(options, key);
    if (!result.ok) {
      throw new StyleCoreAdapterError(
        `style core adapter: options.${key} getter threw: ${errorText(result.error)}`,
        STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        { key, cause: result.error },
      );
    }
    if (present(result.value)) entries[key] = result.value;
  }
  return entries;
}

function classifyInjection(options) {
  if (hasRawExportsShape(options)) return { kind: 'raw', value: options };
  const entries = readOptionEntries(options);
  const candidates = [];
  const groups = [
    ['core', CORE_KEYS],
    ['exports', EXPORTS_KEYS],
    ['instance', INSTANCE_KEYS],
  ];
  for (const [group, keys] of groups) {
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(entries, key)) {
        candidates.push({ key, group, explicitCore: group === 'core', value: entries[key] });
      }
    }
  }
  const memoryPresent = MEMORY_KEYS.some((key) => Object.prototype.hasOwnProperty.call(entries, key));
  if (candidates.length === 0 && !memoryPresent) return { kind: 'none' };
  return { kind: 'config', entries, candidates, memoryPresent };
}

function extractInjectedBinding(value, key, explicitCore) {
  if (!isObjectLike(value)) {
    throw new StyleCoreAdapterError(
      `style core adapter: injected ${key} is not an exports table, wasm instance, or { exports, memory } binding`,
      STYLE_CORE_ADAPTER_ERROR.INVALID_EXPORTS,
      { source: key, reason: 'not-object' },
    );
  }
  const nestedRes = readProp(value, 'exports');
  if (!nestedRes.ok) {
    throw new StyleCoreAdapterError(
      `style core adapter: injected ${key}.exports getter threw: ${errorText(nestedRes.error)}`,
      STYLE_CORE_ADAPTER_ERROR.INVALID_EXPORTS,
      { source: key, field: 'exports', cause: nestedRes.error },
    );
  }
  let exportsValue = value;
  let wrapperMemory;
  let capabilities;
  if (present(nestedRes.value)) {
    if (!isObjectLike(nestedRes.value)) {
      throw new StyleCoreAdapterError(
        `style core adapter: injected ${key}.exports must be an exports object`,
        STYLE_CORE_ADAPTER_ERROR.INVALID_EXPORTS,
        { source: key, reason: 'invalid-nested-exports' },
      );
    }
    exportsValue = nestedRes.value;
    const memoryRes = readProp(value, 'memory');
    if (!memoryRes.ok) {
      throw new StyleCoreAdapterError(
        `style core adapter: injected ${key}.memory getter threw: ${errorText(memoryRes.error)}`,
        STYLE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
        { source: key, reason: 'memory-getter', cause: memoryRes.error },
      );
    }
    wrapperMemory = memoryRes.value;
    const capRes = readProp(value, 'capabilities');
    if (!capRes.ok) {
      throw new StyleCoreAdapterError(
        `style core adapter: injected ${key}.capabilities getter threw: ${errorText(capRes.error)}`,
        STYLE_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
        { source: key, reason: 'getter-threw', cause: capRes.error },
      );
    }
    capabilities = capRes.value;
    if (!present(capabilities)) {
      const altRes = readProp(value, 'airCoreCapabilities');
      if (!altRes.ok) {
        throw new StyleCoreAdapterError(
          `style core adapter: injected ${key}.airCoreCapabilities getter threw: ${errorText(altRes.error)}`,
          STYLE_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
          { source: key, reason: 'getter-threw', cause: altRes.error },
        );
      }
      capabilities = altRes.value;
    }
  }
  return {
    exports: exportsValue,
    wrapperMemory,
    capabilities,
    explicitCore,
  };
}

function readStyleFunctions(exportsObj) {
  const fns = {};
  const missing = [];
  for (const name of STYLE_CORE_FUNCTION_EXPORTS) {
    const result = readProp(exportsObj, name);
    if (!result.ok) {
      throw new StyleCoreAdapterError(
        `style core adapter: reading exports.${name} threw: ${errorText(result.error)}`,
        STYLE_CORE_ADAPTER_ERROR.INVALID_EXPORTS,
        { exportName: name, cause: result.error },
      );
    }
    if (typeof result.value !== 'function') missing.push(name);
    else fns[name] = result.value;
  }
  if (missing.length > 0) {
    throw new StyleCoreAdapterError(
      `style core adapter: wasm is missing required air_style_* exports: ${missing.join(', ')}`,
      STYLE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      { missing },
    );
  }
  return fns;
}

function checkStyleAbiVersion(exportsObj, fns) {
  let version;
  try {
    version = fns.air_style_abi_version.call(exportsObj);
  } catch (error) {
    throw new StyleCoreAdapterError(
      `style core adapter: air_style_abi_version() threw: ${errorText(error)}`,
      STYLE_CORE_ADAPTER_ERROR.ABI_PROBE_FAILED,
      { operation: 'air_style_abi_version', cause: error },
    );
  }
  if (typeof version !== 'number' || !Number.isInteger(version) || version !== STYLE_KERNEL_ABI_VERSION) {
    throw new StyleCoreAdapterError(
      `style core adapter: unsupported style ABI version ${String(version)} (expected ${STYLE_KERNEL_ABI_VERSION})`,
      STYLE_CORE_ADAPTER_ERROR.ABI_VERSION_MISMATCH,
      { abiVersion: version, expected: STYLE_KERNEL_ABI_VERSION },
    );
  }
}

function validateCapabilitiesMask(raw, source) {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > 0xffffffff) {
    throw new StyleCoreAdapterError(
      `style core adapter: ${source} returned an invalid capability mask ${String(raw)}`,
      STYLE_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
      { source, capabilities: raw, reason: 'not-u32' },
    );
  }
  const mask = raw >>> 0;
  if ((mask & STYLE_CORE_CAPABILITY.RESERVED) !== 0) {
    throw new StyleCoreAdapterError(
      `style core adapter: ${source} set the reserved capability bit 0 (mask ${mask})`,
      STYLE_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
      { source, capabilities: mask, reason: 'reserved-bit-set' },
    );
  }
  const unknownBits = (mask & ~STYLE_CORE_KNOWN_CAPABILITIES_V5) >>> 0;
  if (unknownBits !== 0) {
    throw new StyleCoreAdapterError(
      `style core adapter: ${source} set unknown capability bits ${unknownBits} (mask ${mask})`,
      STYLE_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
      { source, capabilities: mask, unknownBits, reason: 'unknown-bits' },
    );
  }
  if ((mask & STYLE_CORE_CAPABILITY.STYLE) === 0) {
    throw new StyleCoreAdapterError(
      `style core adapter: ${source} mask ${mask} does not include the style namespace bit (${STYLE_CORE_CAPABILITY.STYLE})`,
      STYLE_CORE_ADAPTER_ERROR.CAPABILITY_UNSUPPORTED,
      {
        source,
        capabilities: mask,
        namespace: 'style',
        requiredBit: STYLE_CORE_CAPABILITY.STYLE,
        reason: 'namespace-bit-missing',
      },
    );
  }
  return mask;
}

function validateUnifiedCoreContract(exportsObj, candidates, explicitCore, optionCapabilities) {
  const abiRes = readProp(exportsObj, 'air_core_abi_version');
  if (!abiRes.ok) {
    throw new StyleCoreAdapterError(
      `style core adapter: reading exports.air_core_abi_version threw: ${errorText(abiRes.error)}`,
      STYLE_CORE_ADAPTER_ERROR.INVALID_EXPORTS,
      { exportName: 'air_core_abi_version', cause: abiRes.error },
    );
  }
  const capsRes = readProp(exportsObj, 'air_core_capabilities');
  if (!capsRes.ok) {
    throw new StyleCoreAdapterError(
      `style core adapter: reading exports.air_core_capabilities threw: ${errorText(capsRes.error)}`,
      STYLE_CORE_ADAPTER_ERROR.INVALID_EXPORTS,
      { exportName: 'air_core_capabilities', cause: capsRes.error },
    );
  }
  const probePresent = abiRes.value !== undefined || capsRes.value !== undefined;
  let keys;
  try {
    keys = Object.keys(exportsObj);
  } catch (error) {
    throw new StyleCoreAdapterError(
      `style core adapter: exports keys could not be read: ${errorText(error)}`,
      STYLE_CORE_ADAPTER_ERROR.INVALID_EXPORTS,
      { cause: error },
    );
  }
  const otherNamespaces = keys.some((key) => OTHER_NAMESPACE_PREFIXES.some((prefix) => key.startsWith(prefix)));
  const wrapperCapabilities = [];
  for (const entry of candidates) {
    if (present(entry.candidate.capabilities)) {
      wrapperCapabilities.push({ label: `injected.${entry.key}.capabilities`, value: entry.candidate.capabilities });
    }
  }
  if (optionCapabilities && typeof optionCapabilities === 'object') {
    for (const key of CAPABILITIES_OPTION_KEYS) {
      if (present(optionCapabilities[key])) {
        wrapperCapabilities.push({ label: `options.${key}`, value: optionCapabilities[key] });
      }
    }
  }
  const unifiedSurface = explicitCore || probePresent || wrapperCapabilities.length > 0 || otherNamespaces;
  if (!unifiedSurface) {
    return { mode: 'standalone', coreAbiVersion: null, capabilities: null };
  }
  const missing = [];
  if (typeof abiRes.value !== 'function') missing.push('air_core_abi_version');
  if (typeof capsRes.value !== 'function') missing.push('air_core_capabilities');
  if (missing.length > 0) {
    throw new StyleCoreAdapterError(
      `style core adapter: unified-core exports are missing ${missing.join(', ')}`,
      STYLE_CORE_ADAPTER_ERROR.CORE_PROBES_MISSING,
      { missing, explicitCore: Boolean(explicitCore) },
    );
  }
  let coreAbi;
  try {
    coreAbi = abiRes.value.call(exportsObj);
  } catch (error) {
    throw new StyleCoreAdapterError(
      `style core adapter: air_core_abi_version() threw: ${errorText(error)}`,
      STYLE_CORE_ADAPTER_ERROR.CORE_PROBE_FAILED,
      { probe: 'air_core_abi_version', cause: error },
    );
  }
  if (typeof coreAbi !== 'number' || !Number.isInteger(coreAbi) || STYLE_CORE_SUPPORTED_ABI_VERSIONS.indexOf(coreAbi) === -1) {
    throw new StyleCoreAdapterError(
      `style core adapter: unsupported air_core ABI version ${String(coreAbi)} (expected ${STYLE_CORE_SUPPORTED_ABI_VERSIONS.join(', ')})`,
      STYLE_CORE_ADAPTER_ERROR.CORE_ABI_VERSION_MISMATCH,
      { abiVersion: coreAbi, expected: STYLE_CORE_ABI_VERSION, supported: STYLE_CORE_SUPPORTED_ABI_VERSIONS },
    );
  }
  let rawMask;
  try {
    rawMask = capsRes.value.call(exportsObj);
  } catch (error) {
    throw new StyleCoreAdapterError(
      `style core adapter: air_core_capabilities() threw: ${errorText(error)}`,
      STYLE_CORE_ADAPTER_ERROR.CORE_PROBE_FAILED,
      { probe: 'air_core_capabilities', cause: error },
    );
  }
  const exportMask = validateCapabilitiesMask(rawMask, 'air_core_capabilities');
  let wrapperMask = null;
  for (const entry of wrapperCapabilities) {
    let raw = entry.value;
    if (typeof raw !== 'number' && isObjectLike(raw)) {
      const maskRes = readProp(raw, 'mask');
      if (!maskRes.ok) {
        throw new StyleCoreAdapterError(
          `style core adapter: ${entry.label}.mask getter threw: ${errorText(maskRes.error)}`,
          STYLE_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
          { source: entry.label, reason: 'mask-getter', cause: maskRes.error },
        );
      }
      raw = maskRes.value;
    }
    const mask = validateCapabilitiesMask(raw, entry.label);
    if (wrapperMask === null) {
      wrapperMask = mask;
    } else if (wrapperMask !== mask) {
      throw new StyleCoreAdapterError(
        `style core adapter: injected capability masks disagree (${wrapperMask} vs ${mask})`,
        STYLE_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
        { reason: 'wrapper-mismatch', expected: wrapperMask, actual: mask },
      );
    }
  }
  if (wrapperMask !== null && wrapperMask !== exportMask) {
    throw new StyleCoreAdapterError(
      `style core adapter: injected capability mask ${wrapperMask} disagrees with air_core_capabilities() mask ${exportMask}`,
      STYLE_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
      { reason: 'wrapper-vs-export', expected: exportMask, actual: wrapperMask },
    );
  }
  return { mode: 'unified-core', coreAbiVersion: coreAbi, capabilities: exportMask };
}

function resolveMemoryBinding(optionEntries, exportsObj, candidates) {
  const entries = [];
  const exportsMemoryRes = readProp(exportsObj, 'memory');
  if (!exportsMemoryRes.ok) {
    throw new StyleCoreAdapterError(
      `style core adapter: exports.memory getter threw: ${errorText(exportsMemoryRes.error)}`,
      STYLE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      { reason: 'exports-memory-getter', source: 'exports.memory', cause: exportsMemoryRes.error },
    );
  }
  if (present(exportsMemoryRes.value)) {
    entries.push({ source: 'exports.memory', value: exportsMemoryRes.value });
  }
  for (const entry of candidates) {
    if (present(entry.candidate.wrapperMemory)) {
      entries.push({ source: `injected.${entry.key}.memory`, value: entry.candidate.wrapperMemory });
    }
  }
  for (const key of MEMORY_KEYS) {
    if (present(optionEntries[key])) {
      entries.push({ source: `options.${key}`, value: optionEntries[key] });
    }
  }
  const validated = [];
  for (const entry of entries) {
    validateMemoryValue(entry.value, entry.source);
    if (!validated.some((seen) => seen.value === entry.value)) validated.push(entry);
  }
  if (validated.length === 0) {
    throw new StyleCoreAdapterError(
      'style core adapter: a shared memory is required (exports.memory or an injected memory option)',
      STYLE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      { reason: 'missing' },
    );
  }
  const chosen = validated[0];
  for (let i = 1; i < validated.length; i += 1) {
    throw new StyleCoreAdapterError(
      `style core adapter: conflicting shared memories injected (${chosen.source} vs ${validated[i].source})`,
      STYLE_CORE_ADAPTER_ERROR.MEMORY_MISMATCH,
      { reason: 'conflict', sources: [chosen.source, validated[i].source] },
    );
  }
  return { memory: chosen.value, source: chosen.source };
}

// ---------------------------------------------------------------------------
// Optional selector-parse surface (VNODE-1b, M392)
// ---------------------------------------------------------------------------

/**
 * Probe the 8 `air_style_selector_*` exports and return the missing names.
 * Throws `SelectorKernelError` (INVALID_EXPORTS) when reading an export getter
 * throws, so a hostile exports table fails closed at creation time.
 */
function inspectSelectorSurface(exportsObj) {
  const missing = [];
  for (const name of SELECTOR_KERNEL_FUNCTION_EXPORTS) {
    const res = readProp(exportsObj, name);
    if (!res.ok) {
      throw new SelectorKernelError(
        `selector kernel: reading exports.${name} threw: ${errorText(res.error)}`,
        SELECTOR_KERNEL_ERROR.INVALID_EXPORTS,
        { exportName: name, cause: res.error },
      );
    }
    if (typeof res.value !== 'function') missing.push(name);
  }
  return missing;
}

function detectSelectorSurface(exportsObj, memory) {
  // M499: selector parsing is kernel-only. A full 8-export surface is built
  // through createSelectorKernelParser (fail-closed on a wrong selector ABI
  // version, a throwing probe or an invalid memory). A missing / partial
  // surface is recorded as unavailable so non-selector adapter features keep
  // working, while the selector exports' getters are still probed here: a
  // throwing getter on a full surface fails closed at creation time with
  // INVALID_EXPORTS.
  if (!hasSelectorKernelExports(exportsObj)) {
    let missing;
    try {
      missing = inspectSelectorSurface(exportsObj);
    } catch (error) {
      throw new StyleCoreAdapterError(
        `style core adapter: ${error.message}`,
        STYLE_CORE_ADAPTER_ERROR.INVALID_EXPORTS,
        { exportName: error.exportName, cause: error.cause || error },
      );
    }
    if (missing.length === 0) {
      throw new StyleCoreAdapterError(
        'style core adapter: selector surface detection disagreed with hasSelectorKernelExports',
        STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION,
        { missing: Object.freeze([]) },
      );
    }
    return { available: false, parser: null, abiVersion: null, missing: Object.freeze(missing) };
  }
  let parser;
  try {
    parser = createSelectorKernelParser({ exports: exportsObj, memory });
  } catch (error) {
    if (error instanceof SelectorKernelError) {
      if (error.code === SELECTOR_KERNEL_ERROR.ABI_VERSION_MISMATCH) {
        throw new StyleCoreAdapterError(
          `style core adapter: unsupported selector ABI version ${String(error.abiVersion)} (expected ${error.expected})`,
          STYLE_CORE_ADAPTER_ERROR.SELECTOR_ABI_VERSION_MISMATCH,
          { abiVersion: error.abiVersion, expected: error.expected, cause: error },
        );
      }
      if (error.code === SELECTOR_KERNEL_ERROR.EXPORT_CALL_FAILED) {
        throw new StyleCoreAdapterError(
          `style core adapter: ${error.message}`,
          STYLE_CORE_ADAPTER_ERROR.SELECTOR_PROBE_FAILED,
          { operation: error.exportName, exportName: error.exportName, cause: error.cause || error },
        );
      }
      if (error.code === SELECTOR_KERNEL_ERROR.INVALID_EXPORTS) {
        throw new StyleCoreAdapterError(
          `style core adapter: ${error.message}`,
          STYLE_CORE_ADAPTER_ERROR.INVALID_EXPORTS,
          { exportName: error.exportName, cause: error.cause || error },
        );
      }
      if (error.code === SELECTOR_KERNEL_ERROR.INVALID_MEMORY) {
        throw new StyleCoreAdapterError(
          `style core adapter: ${error.message}`,
          STYLE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
          { cause: error },
        );
      }
      throw new StyleCoreAdapterError(
        `style core adapter: selector parser detection failed: ${error.message}`,
        STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION,
        { cause: error },
      );
    }
    throw error;
  }
  return { available: true, parser, abiVersion: parser.abiVersion, missing: Object.freeze([]) };
}

/**
 * Resolve the M402 kernel selector parser for a unified-core handle
 * (`{ exports, memory }`) or raw wasm exports table so hosts can inject it
 * into the JS `StyleResolver` (M477). Returns the kernel parser when the
 * binding advertises all 8 `air_style_selector_*` exports with selector ABI
 * 1; returns null when the selector-parse surface is absent (partial
 * surfaces included) so hosts keep their own default selector parsing (M499:
 * the adapter itself has no JS selector-parse fallback). A complete surface
 * with a wrong selector ABI version or a throwing probe fails closed with
 * `StyleCoreAdapterError` (same mapping as `createStyleCoreAdapter`).
 *
 * @param {object|null|undefined} source core handle, adapter, or raw exports
 * @returns {object|null} frozen kernel parser or null
 */
export function resolveStyleCoreSelectorParser(source) {
  if (!isObjectLike(source)) return null;
  let exportsObj = null;
  const exportsRes = readProp(source, 'exports');
  if (exportsRes.ok && isObjectLike(exportsRes.value)) {
    exportsObj = exportsRes.value;
  } else if (hasSelectorKernelExports(source)) {
    exportsObj = source;
  } else {
    return null;
  }
  if (!hasSelectorKernelExports(exportsObj)) return null;
  let memory;
  const memRes = readProp(source, 'memory');
  if (memRes.ok && memRes.value !== undefined) memory = memRes.value;
  if (memory === undefined) {
    const exportsMemRes = readProp(exportsObj, 'memory');
    if (exportsMemRes.ok) memory = exportsMemRes.value;
  }
  const surface = detectSelectorSurface(exportsObj, memory);
  return surface.available ? surface.parser : null;
}

function buildAdapterFromClassification(classified) {
  let optionEntries = {};
  let rawCandidates;
  if (classified.kind === 'raw') {
    rawCandidates = [{
      key: 'rawExports',
      group: 'exports',
      explicitCore: false,
      value: classified.value,
    }];
  } else {
    optionEntries = classified.entries;
    rawCandidates = classified.candidates;
  }
  if (rawCandidates.length === 0) {
    const memoryEntries = MEMORY_KEYS
      .filter((key) => Object.prototype.hasOwnProperty.call(optionEntries, key))
      .map((key) => ({ source: `options.${key}`, value: optionEntries[key] }));
    for (const entry of memoryEntries) validateMemoryValue(entry.value, entry.source);
    let chosen = null;
    for (const entry of memoryEntries) {
      if (chosen === null) chosen = entry;
      else if (chosen.value !== entry.value) {
        throw new StyleCoreAdapterError(
          `style core adapter: conflicting shared memories injected (${chosen.source} vs ${entry.source})`,
          STYLE_CORE_ADAPTER_ERROR.MEMORY_MISMATCH,
          { reason: 'conflict', sources: [chosen.source, entry.source] },
        );
      }
    }
    throw new StyleCoreAdapterError(
      `style core adapter: shared memory was injected without style wasm exports (missing: ${STYLE_CORE_FUNCTION_EXPORTS.join(', ')})`,
      STYLE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      { missing: STYLE_CORE_FUNCTION_EXPORTS.slice(), reason: 'memory-without-exports' },
    );
  }
  const candidates = rawCandidates.map((entry) => ({
    key: entry.key,
    group: entry.group,
    explicitCore: entry.explicitCore,
    candidate: extractInjectedBinding(entry.value, entry.key, entry.explicitCore),
  }));
  const primary = candidates[0];
  for (let i = 1; i < candidates.length; i += 1) {
    if (candidates[i].candidate.exports !== primary.candidate.exports) {
      throw new StyleCoreAdapterError(
        `style core adapter: options provide conflicting wasm injection bindings (${rawCandidates.map((entry) => entry.key).join(', ')})`,
        STYLE_CORE_ADAPTER_ERROR.INJECTION_CONFLICT,
        { conflict: rawCandidates.map((entry) => entry.key) },
      );
    }
  }
  const exportsObj = primary.candidate.exports;
  const memoryBinding = resolveMemoryBinding(optionEntries, exportsObj, candidates);
  const fns = readStyleFunctions(exportsObj);
  checkStyleAbiVersion(exportsObj, fns);
  const explicitCore = candidates.some((entry) => entry.explicitCore);
  const coreContract = validateUnifiedCoreContract(exportsObj, candidates, explicitCore, optionEntries);
  const selector = detectSelectorSurface(exportsObj, memoryBinding.memory);
  return makeStyleCoreAdapter({
    exports: exportsObj,
    functions: fns,
    memory: memoryBinding.memory,
    memorySource: memoryBinding.source,
    mode: coreContract.mode,
    coreAbiVersion: coreContract.coreAbiVersion,
    capabilities: coreContract.capabilities,
    selector,
    source: primary.key,
  });
}

// ---------------------------------------------------------------------------
// Status mapping
// ---------------------------------------------------------------------------

function statusError(operation, status) {
  const code = status >>> 0;
  if (code === 0) return null;
  if (operation === 'registerRules') {
    if (code >= 1 && code <= 9) {
      const name = APR1_ERROR_NAMES[code] || 'UNKNOWN';
      return new StyleCoreAdapterError(
        `style core adapter: registerRules rejected APR1 input: ${name} (status ${code})`,
        STYLE_CORE_ADAPTER_ERROR.APR1_REJECTED,
        { operation, status: code, apr1Code: code, apr1Name: name, jsKind: apr1StatusToJsErrorName(code) },
      );
    }
    if (code === STYLE_CORE_STATUS.BAD_HANDLE) {
      return new StyleCoreAdapterError(
        `style core adapter: registerRules reported a bad session handle (status ${code})`,
        STYLE_CORE_ADAPTER_ERROR.BAD_HANDLE,
        { operation, status: code },
      );
    }
    if (code === STYLE_CORE_STATUS.OUT_OF_BOUNDS) {
      return new StyleCoreAdapterError(
        `style core adapter: registerRules rejected out-of-bounds input (status ${code})`,
        STYLE_CORE_ADAPTER_ERROR.OUT_OF_BOUNDS,
        { operation, status: code },
      );
    }
    return new StyleCoreAdapterError(
      `style core adapter: registerRules failed with unexpected status ${code}`,
      STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION,
      { operation, status: code },
    );
  }
  if (operation === 'setTree') {
    if (code === STYLE_CORE_STATUS.BAD_HANDLE) {
      return new StyleCoreAdapterError(
        `style core adapter: setTree reported a bad session handle (status ${code})`,
        STYLE_CORE_ADAPTER_ERROR.BAD_HANDLE,
        { operation, status: code },
      );
    }
    if (code === STYLE_CORE_STATUS.OUT_OF_BOUNDS) {
      return new StyleCoreAdapterError(
        `style core adapter: setTree rejected out-of-bounds input (status ${code})`,
        STYLE_CORE_ADAPTER_ERROR.OUT_OF_BOUNDS,
        { operation, status: code },
      );
    }
    if (code >= STYLE_CORE_STATUS.TREE_ERROR_BASE) {
      const treeCode = code - STYLE_CORE_STATUS.TREE_ERROR_BASE;
      const name = TREE_ERROR_NAMES[treeCode] || 'UNKNOWN';
      return new StyleCoreAdapterError(
        `style core adapter: setTree rejected AST1 input: ${name} (status ${code})`,
        STYLE_CORE_ADAPTER_ERROR.TREE_REJECTED,
        { operation, status: code, treeCode, treeName: name },
      );
    }
    return new StyleCoreAdapterError(
      `style core adapter: setTree failed with unexpected status ${code}`,
      STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION,
      { operation, status: code },
    );
  }
  if (operation === 'resolve') {
    if (code === STYLE_CORE_STATUS.BAD_HANDLE) {
      return new StyleCoreAdapterError(
        `style core adapter: resolve reported a bad session handle (status ${code})`,
        STYLE_CORE_ADAPTER_ERROR.BAD_HANDLE,
        { operation, status: code },
      );
    }
    if (code === STYLE_CORE_STATUS.RULES_NOT_SET) {
      return new StyleCoreAdapterError(
        `style core adapter: resolve requires registered APR1 rules (status ${code})`,
        STYLE_CORE_ADAPTER_ERROR.RULES_NOT_SET,
        { operation, status: code },
      );
    }
    if (code === STYLE_CORE_STATUS.TREE_NOT_SET) {
      return new StyleCoreAdapterError(
        `style core adapter: resolve requires a set AST1 tree (status ${code})`,
        STYLE_CORE_ADAPTER_ERROR.TREE_NOT_SET,
        { operation, status: code },
      );
    }
    return new StyleCoreAdapterError(
      `style core adapter: resolve failed with status ${code}`,
      STYLE_CORE_ADAPTER_ERROR.RESOLVE_FAILED,
      { operation, status: code },
    );
  }
  return new StyleCoreAdapterError(
    `style core adapter: ${operation} failed with status ${code}`,
    STYLE_CORE_ADAPTER_ERROR.RESOLVE_FAILED,
    { operation, status: code },
  );
}

function abiViolation(message, details = {}) {
  return new StyleCoreAdapterError(
    `style core adapter ABI violation: ${message}`,
    STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION,
    details,
  );
}

function nodeErrorsError(result) {
  const first = result.nodeErrors[0];
  let code = STYLE_CORE_ADAPTER_ERROR.NODE_ERROR;
  if (first.code === STYLE_CORE_NODE_ERROR.NON_REPRESENTABLE) {
    code = STYLE_CORE_ADAPTER_ERROR.NODE_NON_REPRESENTABLE;
  } else if (first.code === STYLE_CORE_NODE_ERROR.UNSUPPORTED) {
    code = STYLE_CORE_ADAPTER_ERROR.NODE_UNSUPPORTED;
  }
  return new StyleCoreAdapterError(
    `style core adapter resolve produced ${result.nodeErrors.length} typed node error(s) (first: node ${first.nodeIndex} ${first.name})`,
    code,
    {
      operation: 'resolve',
      rowErrorCode: first.code,
      nodeIndex: first.nodeIndex,
      nodeErrors: result.nodeErrors,
      nodeCount: result.nodeCount,
    },
  );
}

// ---------------------------------------------------------------------------
// Adapter factory
// ---------------------------------------------------------------------------

const ADAPTER_INSTANCES = new WeakSet();

function makeStyleCoreAdapter(binding) {
  const exportsObj = binding.exports;
  const fns = binding.functions;
  const memory = binding.memory;
  const selector = binding.selector;
  const live = new Map();
  let disposed = false;
  let totalAllocated = 0;
  let totalFreed = 0;

  function assertOpen(operation) {
    if (disposed) {
      throw new StyleCoreAdapterError(
        `style core adapter has been disposed (${operation})`,
        STYLE_CORE_ADAPTER_ERROR.DISPOSED,
        { operation },
      );
    }
  }

  function exportCallError(name, error) {
    return new StyleCoreAdapterError(
      `style core adapter: ${name}() threw: ${errorText(error)}`,
      STYLE_CORE_ADAPTER_ERROR.EXPORT_CALL_FAILED,
      { operation: name, exportName: name, cause: error },
    );
  }

  function requireU32(name, raw) {
    if (typeof raw !== 'number' || !Number.isInteger(raw)) {
      throw abiViolation(
        `${name}() returned non-integer value ${typeof raw === 'number' ? String(raw) : typeof raw}`,
        { exportName: name, actual: raw },
      );
    }
    return raw >>> 0;
  }

  function callU32_0(name) {
    let raw;
    try {
      raw = fns[name].call(exportsObj);
    } catch (error) {
      throw exportCallError(name, error);
    }
    return requireU32(name, raw);
  }

  function callU32_1(name, a0) {
    let raw;
    try {
      raw = fns[name].call(exportsObj, a0);
    } catch (error) {
      throw exportCallError(name, error);
    }
    return requireU32(name, raw);
  }

  function callU32_2(name, a0, a1) {
    let raw;
    try {
      raw = fns[name].call(exportsObj, a0, a1);
    } catch (error) {
      throw exportCallError(name, error);
    }
    return requireU32(name, raw);
  }

  function callU32_3(name, a0, a1, a2) {
    let raw;
    try {
      raw = fns[name].call(exportsObj, a0, a1, a2);
    } catch (error) {
      throw exportCallError(name, error);
    }
    return requireU32(name, raw);
  }

  function bufferNow() {
    return currentMemoryBuffer(memory);
  }

  function writeInput(bytes) {
    const length = bytes.length;
    const ptr = callU32_1('air_style_input_ensure', length);
    if (ptr === 0) {
      throw abiViolation(
        `air_style_input_ensure(${length}) returned pointer 0 (input staging failed closed: over the 64 MiB arena cap or allocation failure)`,
        { exportName: 'air_style_input_ensure', ptr, length, reason: 'input-ensure-failed' },
      );
    }
    const currentPtr = callU32_0('air_style_input_ptr');
    if (ptr !== currentPtr) {
      throw abiViolation(
        `air_style_input_ptr() returned ${currentPtr} after air_style_input_ensure(${length}) returned ${ptr}`,
        { ptr, inputPtr: currentPtr, length },
      );
    }
    if (length > 0) {
      // Refresh the memory view after staging: the arena may have grown the
      // wasm linear memory during input_ensure, detaching any earlier buffer.
      const buffer = bufferNow();
      if (!Number.isSafeInteger(ptr + length) || ptr + length > buffer.byteLength) {
        throw abiViolation(
          `input scratch (ptr=${ptr}, len=${length}) exceeds wasm memory (${buffer.byteLength} bytes)`,
          { ptr, length, memoryBytes: buffer.byteLength },
        );
      }
      let view;
      try {
        view = new Uint8Array(buffer, ptr, length);
      } catch (error) {
        throw abiViolation('input scratch view could not be created', { ptr, length, cause: error });
      }
      view.set(bytes);
    }
    return ptr;
  }

  function readSessionOutputs(handle) {
    const nodeCount = callU32_1('air_style_node_count', handle);
    const recomputedCount = callU32_1('air_style_recomputed_count', handle);
    const stylesPtr = callU32_1('air_style_styles_ptr', handle);
    const errorsPtr = callU32_1('air_style_errors_ptr', handle);
    const sidePtr = callU32_1('air_style_side_bytes_ptr', handle);
    const sideLen = callU32_1('air_style_side_bytes_len', handle);

    const buffer = bufferNow();
    const records = new Array(nodeCount);
    const errors = new Array(nodeCount);
    const nodeErrors = [];
    if (nodeCount > 0) {
      const recordWords = nodeCount * STYLE_CORE_RECORD_WORDS;
      const recordBytes = recordWords * 4;
      const errorBytes = nodeCount * 4;
      if (!Number.isSafeInteger(recordWords) || !Number.isSafeInteger(recordBytes)) {
        throw abiViolation('record byte size overflow', { nodeCount });
      }
      if (stylesPtr === 0) {
        throw abiViolation('air_style_styles_ptr returned 0 with a non-empty node count', { nodeCount });
      }
      if (stylesPtr % 4 !== 0) {
        throw abiViolation(`air_style_styles_ptr ${stylesPtr} is not 4-byte aligned`, { ptr: stylesPtr, nodeCount });
      }
      if (stylesPtr + recordBytes > buffer.byteLength) {
        throw abiViolation('style records exceed wasm memory', {
          ptr: stylesPtr,
          nodeCount,
          length: recordBytes,
          memoryBytes: buffer.byteLength,
        });
      }
      if (errorsPtr === 0) {
        throw abiViolation('air_style_errors_ptr returned 0 with a non-empty node count', { nodeCount });
      }
      if (errorsPtr % 4 !== 0) {
        throw abiViolation(`air_style_errors_ptr ${errorsPtr} is not 4-byte aligned`, { ptr: errorsPtr, nodeCount });
      }
      if (errorsPtr + errorBytes > buffer.byteLength) {
        throw abiViolation('node error rows exceed wasm memory', {
          ptr: errorsPtr,
          nodeCount,
          length: errorBytes,
          memoryBytes: buffer.byteLength,
        });
      }
      let flat;
      let errorView;
      try {
        flat = new Uint32Array(buffer, stylesPtr, recordWords);
        errorView = new Uint32Array(buffer, errorsPtr, nodeCount);
      } catch (error) {
        throw abiViolation('record typed views could not be created', { cause: error });
      }
      const words = STYLE_CORE_RECORD_WORDS;
      for (let i = 0, offset = 0; i < nodeCount; i += 1, offset += words) {
        const row = flat.slice(offset, offset + words);
        setStyleCoreRowIndex(row, i);
        records[i] = row;
        const rowCode = errorView[i] >>> 0;
        errors[i] = rowCode;
        if (rowCode !== 0) {
          const info = describeStyleCoreNodeErrorCached(rowCode);
          nodeErrors.push(Object.freeze({
            nodeIndex: i,
            code: rowCode,
            name: info.name,
            errorCode: info.errorCode,
            message: info.message,
          }));
        }
      }
    }

    let sideBytes = new Uint8Array(0);
    if (sideLen > 0) {
      if (sidePtr === 0) {
        throw abiViolation('air_style_side_bytes_ptr returned 0 with non-empty side bytes', { length: sideLen });
      }
      if (!Number.isSafeInteger(sidePtr + sideLen) || sidePtr + sideLen > buffer.byteLength) {
        throw abiViolation('side-table dump exceeds wasm memory', {
          ptr: sidePtr,
          length: sideLen,
          memoryBytes: buffer.byteLength,
        });
      }
      try {
        sideBytes = new Uint8Array(sideLen);
        sideBytes.set(new Uint8Array(buffer, sidePtr, sideLen));
      } catch (error) {
        throw abiViolation('side-table dump view could not be created', { ptr: sidePtr, length: sideLen, cause: error });
      }
    }

    const sideRowCounts = new Array(STYLE_CORE_SIDE_TABLE_COUNT);
    for (let kind = 0; kind < STYLE_CORE_SIDE_TABLE_COUNT; kind += 1) {
      sideRowCounts[kind] = callU32_2('air_style_side_row_count', handle, kind);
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
      sideRowCounts,
    };
  }

  function prevRowMatchesOf(reuseCache, nodeCount) {
    return reuseCache !== null
      && reuseCache.nodeCount === nodeCount
      && Array.isArray(reuseCache.records)
      && reuseCache.records.length === nodeCount;
  }

  function readSessionOutputsReusingRows(handle, reuseCache) {
    const nodeCount = callU32_1('air_style_node_count', handle);
    const recomputedCount = callU32_1('air_style_recomputed_count', handle);
    const stylesPtr = callU32_1('air_style_styles_ptr', handle);
    const errorsPtr = callU32_1('air_style_errors_ptr', handle);
    const sidePtr = callU32_1('air_style_side_bytes_ptr', handle);
    const sideLen = callU32_1('air_style_side_bytes_len', handle);

    const buffer = bufferNow();
    const records = new Array(nodeCount);
    const errors = new Array(nodeCount);
    const nodeErrors = [];
    const prevMatches = prevRowMatchesOf(reuseCache, nodeCount);
    const prevRows = prevMatches ? reuseCache.records : null;
    const prevCodes = prevMatches ? reuseCache.codes : null;
    const prevNodeErrorByIndex = prevMatches ? reuseCache.nodeErrorByIndex : null;
    const nextCodes = new Uint32Array(nodeCount);
    const nextNodeErrorByIndex = new Array(nodeCount).fill(null);

    if (nodeCount > 0) {
      const recordWords = nodeCount * 128;
      const recordBytes = recordWords * 4;
      const errorBytes = nodeCount * 4;
      if (!Number.isSafeInteger(recordWords) || !Number.isSafeInteger(recordBytes)) {
        throw abiViolation('record byte size overflow', { nodeCount });
      }
      if (stylesPtr === 0) {
        throw abiViolation('air_style_styles_ptr returned 0 with a non-empty node count', { nodeCount });
      }
      if (stylesPtr % 4 !== 0) {
        throw abiViolation(`air_style_styles_ptr ${stylesPtr} is not 4-byte aligned`, { ptr: stylesPtr, nodeCount });
      }
      if (stylesPtr + recordBytes > buffer.byteLength) {
        throw abiViolation('style records exceed wasm memory', {
          ptr: stylesPtr,
          nodeCount,
          length: recordBytes,
          memoryBytes: buffer.byteLength,
        });
      }
      if (errorsPtr === 0) {
        throw abiViolation('air_style_errors_ptr returned 0 with a non-empty node count', { nodeCount });
      }
      if (errorsPtr % 4 !== 0) {
        throw abiViolation(`air_style_errors_ptr ${errorsPtr} is not 4-byte aligned`, { ptr: errorsPtr, nodeCount });
      }
      if (errorsPtr + errorBytes > buffer.byteLength) {
        throw abiViolation('node error rows exceed wasm memory', {
          ptr: errorsPtr,
          nodeCount,
          length: errorBytes,
          memoryBytes: buffer.byteLength,
        });
      }
      let flat;
      let errorView;
      try {
        flat = new Uint32Array(buffer, stylesPtr, recordWords);
        errorView = new Uint32Array(buffer, errorsPtr, nodeCount);
      } catch (error) {
        throw abiViolation('record typed views could not be created', { cause: error });
      }
      for (let i = 0, offset = 0; i < nodeCount; i += 1, offset += 128) {
        const prevRow = prevRows !== null ? prevRows[i] : null;
        let row = prevRow;
        if (!(prevRow instanceof Uint32Array) || prevRow.length !== 128) {
          row = flat.slice(offset, offset + 128);
          setStyleCoreRowIndex(row, i);
        } else {
          for (let k = 0; k < 128; k += 1) {
            if (prevRow[k] !== flat[offset + k]) {
              row = flat.slice(offset, offset + 128);
              setStyleCoreRowIndex(row, i);
              break;
            }
          }
        }
        records[i] = row;
        const rowCode = errorView[i];
        errors[i] = rowCode;
        nextCodes[i] = rowCode;
        if (rowCode !== 0) {
          const cached = prevCodes !== null && prevCodes[i] === rowCode && prevNodeErrorByIndex !== null
            ? prevNodeErrorByIndex[i]
            : null;
          let record = cached !== null && cached !== undefined ? cached : null;
          if (record === null) {
            const info = describeStyleCoreNodeErrorCached(rowCode);
            record = Object.freeze({
              nodeIndex: i,
              code: rowCode,
              name: info.name,
              errorCode: info.errorCode,
              message: info.message,
            });
          }
          nextNodeErrorByIndex[i] = record;
          nodeErrors.push(record);
        }
      }
    }

    let sideBytes = new Uint8Array(0);
    if (sideLen > 0) {
      if (sidePtr === 0) {
        throw abiViolation('air_style_side_bytes_ptr returned 0 with non-empty side bytes', { length: sideLen });
      }
      if (!Number.isSafeInteger(sidePtr + sideLen) || sidePtr + sideLen > buffer.byteLength) {
        throw abiViolation('side-table dump exceeds wasm memory', {
          ptr: sidePtr,
          length: sideLen,
          memoryBytes: buffer.byteLength,
        });
      }
      try {
        sideBytes = new Uint8Array(sideLen);
        sideBytes.set(new Uint8Array(buffer, sidePtr, sideLen));
      } catch (error) {
        throw abiViolation('side-table dump view could not be created', { ptr: sidePtr, length: sideLen, cause: error });
      }
    }

    const sideRowCounts = new Array(STYLE_CORE_SIDE_TABLE_COUNT);
    for (let kind = 0; kind < STYLE_CORE_SIDE_TABLE_COUNT; kind += 1) {
      sideRowCounts[kind] = callU32_2('air_style_side_row_count', handle, kind);
    }

    reuseCache.records = records.slice();
    reuseCache.codes = nextCodes;
    reuseCache.nodeErrorByIndex = nextNodeErrorByIndex;
    reuseCache.nodeCount = nodeCount;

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
      sideRowCounts,
    };
  }

  function makeSession(handle) {
    let sessionDisposed = false;
    let resolved = false;
    const outputReuseCache = {
      records: null,
      codes: null,
      nodeErrorByIndex: null,
      nodeCount: -1,
      wordScratch: null,
    };

    function assertSession(operation) {
      if (sessionDisposed) {
        throw new StyleCoreAdapterError(
          `style core session is disposed (${operation})`,
          STYLE_CORE_ADAPTER_ERROR.DISPOSED,
          { operation, scope: 'session' },
        );
      }
    }

    function registerRules(bytes) {
      assertSession('registerRules');
      const input = normalizeBytes(bytes, 'rules');
      const ptr = writeInput(input);
      resolved = false;
      const status = callU32_3('air_style_register_rules', handle, ptr, input.length);
      if (status !== 0) throw statusError('registerRules', status);
      return session;
    }

    function setTree(bytes) {
      assertSession('setTree');
      const input = normalizeBytes(bytes, 'tree');
      const ptr = writeInput(input);
      resolved = false;
      const status = callU32_3('air_style_set_tree', handle, ptr, input.length);
      if (status !== 0) throw statusError('setTree', status);
      return session;
    }

    function setTreeWithDirtyHint(treeBytes, dirtyIndices) {
      assertSession('setTree');
      const input = normalizeBytes(treeBytes, 'tree');
      const hasHint = dirtyIndices !== undefined && dirtyIndices !== null;
      if (hasHint && !Array.isArray(dirtyIndices) && !ArrayBuffer.isView(dirtyIndices)) {
        throw new StyleCoreAdapterError(
          'style core adapter: dirtyIndices must be an array or typed array when provided',
          STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
          { operation: 'setTreeWithDirtyHint', label: 'dirtyIndices' },
        );
      }
      const count = hasHint ? dirtyIndices.length : 0;
      const totalLength = 4 + input.length + 4 + count * 4;
      if (!Number.isSafeInteger(totalLength) || totalLength > 0x7fffffff) {
        throw statusError('setTree', STYLE_CORE_STATUS.OUT_OF_BOUNDS);
      }
      const packed = new Uint8Array(totalLength);
      const view = new DataView(packed.buffer);
      view.setUint32(0, input.length, true);
      packed.set(input, 4);
      view.setUint32(4 + input.length, count >>> 0, true);
      for (let i = 0; i < count; i += 1) {
        const rawIdx = dirtyIndices[i];
        if (typeof rawIdx !== 'number' || !Number.isInteger(rawIdx) || rawIdx < 0 || rawIdx > 0xffffffff) {
          throw new StyleCoreAdapterError(
            `style core adapter: dirtyIndices[${i}] must be a u32 node index`,
            STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
            { operation: 'setTreeWithDirtyHint', label: 'dirtyIndices', index: i, actual: rawIdx },
          );
        }
        view.setUint32(8 + input.length + i * 4, rawIdx >>> 0, true);
      }
      const ptr = writeInput(packed);
      resolved = false;
      const status = callU32_3('air_style_set_tree', handle, ptr, (totalLength | 0x80000000) >>> 0);
      if (status !== 0) throw statusError('setTree', status);
      return session;
    }

    function resolve() {
      assertSession('resolve');
      resolved = false;
      const status = callU32_1('air_style_resolve', handle);
      if (status !== 0) throw statusError('resolve', status);
      resolved = true;
      return session;
    }

    function resolveDirtyHint() {
      return resolve();
    }

    function readOutputsWithReuse(reuseCache) {
      assertSession('readOutputs');
      if (!resolved) {
        throw new StyleCoreAdapterError(
          'style core session has no resolved output; call resolve() first',
          STYLE_CORE_ADAPTER_ERROR.NOT_RESOLVED,
          { operation: 'readOutputs' },
        );
      }
      if (reuseCache !== undefined && reuseCache !== null
        && (typeof reuseCache !== 'object' || Array.isArray(reuseCache))) {
        throw new StyleCoreAdapterError(
          'style core adapter: readOutputsWithReuse cache must be an object when provided',
          STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
          { operation: 'readOutputsWithReuse', label: 'reuseCache' },
        );
      }
      return readSessionOutputsReusingRows(handle, reuseCache || outputReuseCache);
    }

    function readOutputs() {
      assertSession('readOutputs');
      if (!resolved) {
        throw new StyleCoreAdapterError(
          'style core session has no resolved output; call resolve() first',
          STYLE_CORE_ADAPTER_ERROR.NOT_RESOLVED,
          { operation: 'readOutputs' },
        );
      }
      return readSessionOutputs(handle);
    }

    function readRecords() {
      return readOutputs().records;
    }

    function readErrors() {
      return readOutputs().errors;
    }

    function readSideBytes() {
      return readOutputs().sideBytes;
    }

    function readSideRowCounts() {
      return readOutputs().sideRowCounts;
    }

    function dispose() {
      if (sessionDisposed) return false;
      let failure = null;
      try {
        fns.air_style_session_free.call(exportsObj, handle);
      } catch (error) {
        failure = new StyleCoreAdapterError(
          `style core adapter: air_style_session_free() threw: ${errorText(error)}`,
          STYLE_CORE_ADAPTER_ERROR.EXPORT_CALL_FAILED,
          { operation: 'air_style_session_free', exportName: 'air_style_session_free', cause: error },
        );
      } finally {
        sessionDisposed = true;
        resolved = false;
        outputReuseCache.records = null;
        outputReuseCache.codes = null;
        outputReuseCache.nodeErrorByIndex = null;
        outputReuseCache.nodeCount = -1;
        outputReuseCache.wordScratch = null;
        live.delete(handle);
        totalFreed += 1;
      }
      if (failure !== null) throw failure;
      return true;
    }

    const session = {
      get handle() { return sessionDisposed ? 0 : handle; },
      get disposed() { return sessionDisposed; },
      get resolved() { return resolved && !sessionDisposed; },
      registerRules,
      setTree,
      setTreeWithDirtyHint,
      resolve,
      resolveDirtyHint,
      readOutputs,
      readOutputsWithReuse,
      readRecords,
      readErrors,
      readSideBytes,
      readSideRowCounts,
      dispose,
    };
    return session;
  }

  function createSession() {
    assertOpen('createSession');
    let raw;
    try {
      raw = fns.air_style_session_new.call(exportsObj);
    } catch (error) {
      throw new StyleCoreAdapterError(
        `style core adapter: air_style_session_new() threw: ${errorText(error)}`,
        STYLE_CORE_ADAPTER_ERROR.SESSION_ALLOC_FAILED,
        { operation: 'createSession', exportName: 'air_style_session_new', cause: error },
      );
    }
    if (typeof raw !== 'number' || !Number.isInteger(raw)) {
      throw abiViolation('air_style_session_new() returned a non-integer handle', {
        exportName: 'air_style_session_new',
        actual: raw,
      });
    }
    const handle = raw >>> 0;
    if (handle === 0) {
      throw new StyleCoreAdapterError(
        'style core adapter: air_style_session_new() returned handle 0 (allocation failed)',
        STYLE_CORE_ADAPTER_ERROR.SESSION_ALLOC_FAILED,
        { operation: 'createSession', exportName: 'air_style_session_new' },
      );
    }
    if (live.has(handle)) {
      throw abiViolation(`air_style_session_new() returned already-live handle ${handle}`, {
        exportName: 'air_style_session_new',
        handle,
      });
    }
    totalAllocated += 1;
    const session = makeSession(handle);
    live.set(handle, session);
    return session;
  }

  function selectorParserError(error, operation) {
    if (error instanceof SelectorError) return error;
    if (error instanceof SelectorKernelError) {
      let code = STYLE_CORE_ADAPTER_ERROR.ABI_VIOLATION;
      if (error.code === SELECTOR_KERNEL_ERROR.EXPORT_CALL_FAILED) code = STYLE_CORE_ADAPTER_ERROR.EXPORT_CALL_FAILED;
      else if (error.code === SELECTOR_KERNEL_ERROR.OUT_OF_BOUNDS) code = STYLE_CORE_ADAPTER_ERROR.OUT_OF_BOUNDS;
      else if (error.code === SELECTOR_KERNEL_ERROR.INVALID_MEMORY) code = STYLE_CORE_ADAPTER_ERROR.MEMORY_INVALID;
      else if (error.code === SELECTOR_KERNEL_ERROR.INVALID_EXPORTS) code = STYLE_CORE_ADAPTER_ERROR.INVALID_EXPORTS;
      else if (error.code === SELECTOR_KERNEL_ERROR.MISSING_EXPORTS) code = STYLE_CORE_ADAPTER_ERROR.MISSING_EXPORTS;
      else if (error.code === SELECTOR_KERNEL_ERROR.INVALID_OPTIONS) code = STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS;
      else if (error.code === SELECTOR_KERNEL_ERROR.DIALECT_UNSUPPORTED) code = STYLE_CORE_ADAPTER_ERROR.SELECTOR_DIALECT_UNSUPPORTED;
      const details = { operation, cause: error, selectorCode: error.code };
      for (const key of ['exportName', 'status', 'dialect', 'ptr', 'length', 'memoryBytes', 'missing']) {
        if (error[key] !== undefined) details[key] = error[key];
      }
      return new StyleCoreAdapterError(
        `style core adapter: ${operation} failed: ${error.message}`,
        code,
        details,
      );
    }
    return error;
  }

  function parseSelector(text, dialect = SELECTOR_KERNEL_DIALECT.STYLE) {
    assertOpen('parseSelector');
    const dialectCode = dialect === undefined ? SELECTOR_KERNEL_DIALECT.STYLE : dialect;
    if (selector.parser !== null) {
      try {
        return selector.parser.parse(text, dialectCode);
      } catch (error) {
        throw selectorParserError(error, 'parseSelector');
      }
    }
    // M499: no JS selector-parse fallback. Without the kernel parser the
    // adapter fails closed with a typed error instead of returning a
    // JS-parsed AST.
    if (dialectCode === SELECTOR_KERNEL_DIALECT.QUERY) {
      throw new StyleCoreAdapterError(
        'style core adapter: query-dialect selector parsing requires the selector-parse kernel exports',
        STYLE_CORE_ADAPTER_ERROR.SELECTOR_DIALECT_UNSUPPORTED,
        { operation: 'parseSelector', dialect: dialectCode },
      );
    }
    if (dialectCode !== SELECTOR_KERNEL_DIALECT.STYLE) {
      throw new StyleCoreAdapterError(
        `style core adapter: unknown selector dialect ${String(dialect)}`,
        STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        { operation: 'parseSelector', dialect },
      );
    }
    throw new StyleCoreAdapterError(
      'style core adapter: selector parsing requires the selector-parse kernel exports (the adapter has no JS selector-parse fallback)',
      STYLE_CORE_ADAPTER_ERROR.SELECTOR_KERNEL_UNAVAILABLE,
      {
        operation: 'parseSelector',
        dialect: dialectCode,
        missing: selector.missing.slice(),
      },
    );
  }

  function parseSelectorList(text) {
    return parseSelector(text, SELECTOR_KERNEL_DIALECT.STYLE).ast;
  }

  function parseResolveArgs(input, maybeTree, maybeOptions) {
    if (isBytesLike(input)) {
      const options = isObjectLike(maybeOptions) ? maybeOptions : {};
      return { rules: input, tree: maybeTree, options };
    }
    if (isObjectLike(input)) {
      const rulesRes = readProp(input, 'rules');
      if (!rulesRes.ok) {
        throw new StyleCoreAdapterError(
          `style core adapter: resolve input.rules getter threw: ${errorText(rulesRes.error)}`,
          STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
          { key: 'rules', cause: rulesRes.error },
        );
      }
      const treeRes = readProp(input, 'tree');
      if (!treeRes.ok) {
        throw new StyleCoreAdapterError(
          `style core adapter: resolve input.tree getter threw: ${errorText(treeRes.error)}`,
          STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
          { key: 'tree', cause: treeRes.error },
        );
      }
      let rules = rulesRes.value;
      if (rules === undefined) {
        const altRules = readProp(input, 'rulesBytes');
        if (!altRules.ok) {
          throw new StyleCoreAdapterError(
            `style core adapter: resolve input.rulesBytes getter threw: ${errorText(altRules.error)}`,
            STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
            { key: 'rulesBytes', cause: altRules.error },
          );
        }
        rules = altRules.value;
      }
      let tree = treeRes.value;
      if (tree === undefined) {
        const altTree = readProp(input, 'treeBytes');
        if (!altTree.ok) {
          throw new StyleCoreAdapterError(
            `style core adapter: resolve input.treeBytes getter threw: ${errorText(altTree.error)}`,
            STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
            { key: 'treeBytes', cause: altTree.error },
          );
        }
        tree = altTree.value;
      }
      return { rules, tree, options: input };
    }
    throw new StyleCoreAdapterError(
      'style core adapter: resolve expects ({ rules, tree }) bytes or (rulesBytes, treeBytes)',
      STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { operation: 'resolve' },
    );
  }

  function resolveOneShot(input, maybeTree, maybeOptions) {
    assertOpen('resolve');
    const parsed = parseResolveArgs(input, maybeTree, maybeOptions);
    const hasRules = present(parsed.rules);
    const hasTree = present(parsed.tree);
    if (!hasRules || !hasTree) {
      const missing = [];
      if (!hasRules) missing.push('rules');
      if (!hasTree) missing.push('tree');
      throw new StyleCoreAdapterError(
        `style core adapter resolve requires ${missing.join(' and ')} bytes`,
        STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        { operation: 'resolve', missing },
      );
    }
    const allowRes = readProp(parsed.options, 'allowNodeErrors');
    if (!allowRes.ok) {
      throw new StyleCoreAdapterError(
        `style core adapter: resolve allowNodeErrors getter threw: ${errorText(allowRes.error)}`,
        STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        { operation: 'resolve', key: 'allowNodeErrors', cause: allowRes.error },
      );
    }
    const allowNodeErrors = allowRes.value === true;
    const session = createSession();
    let result;
    try {
      session.registerRules(parsed.rules);
      session.setTree(parsed.tree);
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

  function stats() {
    return Object.freeze({
      namespace: STYLE_CORE_NAMESPACE,
      live: live.size,
      totalAllocated,
      totalFreed,
      disposed,
    });
  }

  function hasCapability(bit) {
    if (binding.capabilities === null || binding.capabilities === undefined) return false;
    if (typeof bit !== 'number' || !Number.isInteger(bit) || bit <= 0 || bit > 0xffffffff) return false;
    const masked = bit >>> 0;
    return (((binding.capabilities >>> 0) & masked) >>> 0) === masked;
  }

  function report() {
    const active = !disposed;
    const memoryBytes = bufferNow().byteLength;
    const capabilities = binding.capabilities;
    const reportObject = {
      namespace: STYLE_CORE_NAMESPACE,
      adapter: STYLE_CORE_ADAPTER_NAME,
      available: true,
      active,
      useCore: active,
      fallback: !active,
      reason: active ? null : 'disposed',
      defaultResolver: STYLE_CORE_DEFAULT_RESOLVER,
      mode: binding.mode,
      source: binding.source,
      abiVersion: STYLE_KERNEL_ABI_VERSION,
      coreAbiVersion: binding.coreAbiVersion,
      capabilities,
      hasStyleCapability: capabilities !== null
        && ((capabilities & STYLE_CORE_CAPABILITY.STYLE) === STYLE_CORE_CAPABILITY.STYLE),
      recordWords: STYLE_CORE_RECORD_WORDS,
      sideTableCount: STYLE_CORE_SIDE_TABLE_COUNT,
      memoryBytes,
      sessions: Object.freeze({ live: live.size, totalAllocated, totalFreed }),
      disposed,
    };
    // Non-enumerable (like render-plan-core's feature probes) so exact-shape
    // `{ ...report }` consumers keep their key set while callers can still
    // read `report.selectorParseAvailable`.
    Object.defineProperty(reportObject, 'selectorParseAvailable', {
      value: selector.available,
      enumerable: false,
    });
    return Object.freeze(reportObject);
  }

  function dispose(disposeOptions) {
    if (disposed) return false;
    let force = false;
    if (disposeOptions !== undefined && disposeOptions !== null) {
      if (!isObjectLike(disposeOptions)) {
        throw new StyleCoreAdapterError(
          'style core adapter: dispose options must be an object when provided',
          STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
          { key: 'disposeOptions', type: typeof disposeOptions },
        );
      }
      const forceRes = readProp(disposeOptions, 'force');
      if (!forceRes.ok) {
        throw new StyleCoreAdapterError(
          `style core adapter: dispose options.force getter threw: ${errorText(forceRes.error)}`,
          STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
          { key: 'force', cause: forceRes.error },
        );
      }
      force = forceRes.value === true;
    }
    if (live.size > 0 && !force) {
      const handles = [...live.keys()];
      throw new StyleCoreAdapterError(
        `style core adapter has ${live.size} live session(s); dispose them or pass { force: true }`,
        STYLE_CORE_ADAPTER_ERROR.LIVE_SESSIONS,
        { operation: 'dispose', live: live.size, handles },
      );
    }
    let firstError = null;
    if (live.size > 0) {
      const sessions = [...live.values()];
      for (const session of sessions) {
        try {
          session.dispose();
        } catch (error) {
          if (firstError === null) firstError = error;
        }
      }
    }
    disposed = true;
    if (firstError !== null) throw firstError;
    return true;
  }

  const adapter = {
    get namespace() { return STYLE_CORE_NAMESPACE; },
    get mode() { return binding.mode; },
    get abiVersion() { return STYLE_KERNEL_ABI_VERSION; },
    get coreAbiVersion() { return binding.coreAbiVersion; },
    get capabilities() { return binding.capabilities; },
    get source() { return binding.source; },
    get exports() { return exportsObj; },
    get memory() { return memory; },
    get disposed() { return disposed; },
    get selectorParseAvailable() { return selector.available; },
    get selectorParser() { return disposed ? null : selector.parser; },
    hasCapability,
    createSession,
    resolve: resolveOneShot,
    parseSelector,
    parseSelectorList,
    stats,
    report,
    describe: report,
    dispose,
  };
  Object.freeze(adapter);
  ADAPTER_INSTANCES.add(adapter);
  return adapter;
}

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

function makeFallbackReport() {
  const reportObject = {
    namespace: STYLE_CORE_NAMESPACE,
    adapter: STYLE_CORE_ADAPTER_NAME,
    available: false,
    active: false,
    useCore: false,
    fallback: true,
    reason: 'no-core-source',
    defaultResolver: STYLE_CORE_DEFAULT_RESOLVER,
    mode: STYLE_CORE_DEFAULT_RESOLVER,
    source: null,
    abiVersion: STYLE_KERNEL_ABI_VERSION,
    coreAbiVersion: null,
    capabilities: null,
    hasStyleCapability: false,
    recordWords: STYLE_CORE_RECORD_WORDS,
    sideTableCount: STYLE_CORE_SIDE_TABLE_COUNT,
    memoryBytes: 0,
    sessions: Object.freeze({ live: 0, totalAllocated: 0, totalFreed: 0 }),
    disposed: false,
  };
  Object.defineProperty(reportObject, 'selectorParseAvailable', {
    value: false,
    enumerable: false,
  });
  return Object.freeze(reportObject);
}

/**
 * True when `value` is an adapter created by this module.
 */
export function isStyleCoreAdapter(value) {
  return isObjectLike(value) && ADAPTER_INSTANCES.has(value);
}

/**
 * Resolve an optional style core adapter from injected options. Returns
 * `null` as the unbound signal when no core source is supplied (the default
 * resolver is `'kernel'`; this adapter never selects a JS resolver fallback).
 * Any supplied source is validated fail-closed before an adapter is returned.
 */
export function resolveStyleCoreAdapter(options) {
  if (options === undefined || options === null) return null;
  if (isStyleCoreAdapter(options)) {
    if (options.disposed) {
      throw new StyleCoreAdapterError(
        'style core adapter has been disposed',
        STYLE_CORE_ADAPTER_ERROR.DISPOSED,
      );
    }
    return options;
  }
  if (!isObjectLike(options)) {
    throw new StyleCoreAdapterError(
      `style core adapter options must be an object (received ${typeof options})`,
      STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { type: typeof options },
    );
  }
  const classified = classifyInjection(options);
  if (classified.kind === 'none') return null;
  return buildAdapterFromClassification(classified);
}

/**
 * Create a validated style core adapter from an injected unified core
 * `{ exports, memory }` pair, a wrapper/instance/exports table, or a raw
 * exports table. Throws `INVALID_SOURCE` when no source is supplied.
 */
export function createStyleCoreAdapter(options) {
  if (options === undefined || options === null) {
    throw new StyleCoreAdapterError(
      'style core adapter source is required (injected unified-core exports + memory or a style exports table)',
      STYLE_CORE_ADAPTER_ERROR.INVALID_SOURCE,
    );
  }
  if (isStyleCoreAdapter(options)) {
    if (options.disposed) {
      throw new StyleCoreAdapterError(
        'style core adapter has been disposed',
        STYLE_CORE_ADAPTER_ERROR.DISPOSED,
      );
    }
    return options;
  }
  if (!isObjectLike(options)) {
    throw new StyleCoreAdapterError(
      `style core adapter options must be an object (received ${typeof options})`,
      STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { type: typeof options },
    );
  }
  const classified = classifyInjection(options);
  if (classified.kind === 'none') {
    throw new StyleCoreAdapterError(
      'style core adapter source is required (injected unified-core exports + memory or a style exports table)',
      STYLE_CORE_ADAPTER_ERROR.INVALID_SOURCE,
    );
  }
  return buildAdapterFromClassification(classified);
}

/**
 * Report interface for the style core adapter. Returns the unbound report
 * (`mode: 'kernel'`, `defaultResolver: 'kernel'`, `available: false`) when no
 * core source is supplied, otherwise the validated adapter report.
 * Invalid core sources still throw fail-closed typed errors.
 */
export function getStyleCoreAdapterReport(options) {
  if (isStyleCoreAdapter(options)) return options.report();
  if (options === undefined || options === null) return makeFallbackReport();
  if (!isObjectLike(options)) {
    throw new StyleCoreAdapterError(
      `style core adapter options must be an object (received ${typeof options})`,
      STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { type: typeof options },
    );
  }
  const classified = classifyInjection(options);
  if (classified.kind === 'none') return makeFallbackReport();
  return buildAdapterFromClassification(classified).report();
}

export default createStyleCoreAdapter;
