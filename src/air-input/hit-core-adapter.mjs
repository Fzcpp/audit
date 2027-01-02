/**
 * Production adapter for the unified core `air_hit_*` hit-test namespace
 * (core ABI v5 only, `CAP_HIT_TEST = 0x100`, `crates/audit-hit-kernel` linked
 * into `crates/audit-core/dist/audit_core.wasm`).
 *
 * The adapter consumes an injected unified core handle `{ exports, memory,
 * capabilities }` (or the core exports object) validated through the existing
 * `src/air-kernel-core` loader/capability contract:
 *
 *   - `air_core_abi_version()` must be the unified core ABI version 5
 *     (`HIT_CORE_ABI_VERSION`, dist); older ABI cores (v1..v4) fail closed
 *     as `HIT_CORE_ADAPTER_CORE_ABI_VERSION_MISMATCH`;
 *   - `air_core_capabilities()` is a valid ABI 5 mask (reserved bit 0 clear,
 *     no bits outside the dist known mask 0x7ffffffe) and agrees with the
 *     supplied `capabilities` when both are present;
 *   - the HIT_TEST capability bit (`0x100`) must be set — a core without it
 *     fails closed with `HIT_CORE_ADAPTER_CAPABILITY_MISSING`;
 *   - all 11 `air_hit_*` exports (CORE_HIT_EXPORTS) must be callable and
 *     `air_hit_abi_version() === 1`.
 *
 * Session lifecycle: one `air_hit_session_new()` handle is held per adapter
 * and released by `dispose()`. `setScene(doc, packOptions)` packs the live
 * tree and calls `air_hit_set_scene`; `hitTestDocument` /
 * `collectHitElementsAtPoint` pack the live tree on every call and only
 * re-upload the scene when its fingerprint changed, so live layout/style/tree
 * mutations are always reflected (no stale scene). Packing routes through the
 * private memoized packer attached to `packHit1` (per-document scene cache
 * verified input-by-input and word-by-word against the previous packed
 * buffer), so an unchanged tree skips encoding and only pays a light walk.
 *
 * Fail-closed rules:
 *   - missing capability, wrong core/kernel ABI, missing exports, bad memory
 *     or staging failure throw typed `HitCoreAdapterError`s;
 *   - non-zero `air_hit_set_scene` status throws `SCENE_REJECTED` and clears
 *     the adapter's scene state (a rejected scene never leaves the previous
 *     scene testable);
 *   - non-zero `air_hit_test` status or a `last_status` disagreement throws
 *     `TEST_REJECTED` / `MALFORMED_OUTPUT`;
 *   - result rows are validated against the packed node count, pointer
 *     bounds/alignment and element-only path rows; any violation throws
 *     `MALFORMED_OUTPUT` instead of returning corrupt rows;
 *   - `testAt` with `checkFresh` re-packs the live tree and throws
 *     `STALE_SCENE` when the live scene no longer matches the uploaded one;
 *   - missing/malformed `hitTestDocument` / `collectHitElementsAtPoint` input
 *     and throwing option/binding getters fail closed with `INVALID_OPTIONS`
 *     (or `INVALID_CORE` / `MEMORY_INVALID` / `CAPABILITIES_INVALID`) carrying
 *     `cause`; only a pointer missing all elements returns `null` / `[]`;
 *   - `dispose()` frees the wasm session once and propagates traps or non-zero
 *     free statuses as `EXPORT_CALL_FAILED` instead of swallowing them.
 *
 * Pure JS + WebAssembly only: no `node:` imports, no host globals, no
 * dynamic code generation, LF endings.
 */

import {
  CORE_ABI_VERSION_V5,
  CORE_CAPABILITY_BITS_V5,
  CORE_HIT_EXPORTS,
} from '../air-kernel-core/core-loader.mjs';
import { packHit1 } from './hit1-pack.mjs';

export const HIT_CORE_ADAPTER_NAME = 'hit-core-adapter';
export const HIT_CORE_NAMESPACE = 'hit';
// S5-7b (M484): the hit-test adapter binds unified core ABI v5 only (dist,
// known capability mask 0x7ffffffe). Older ABI cores (v1..v4) fail closed as
// CORE_ABI_VERSION_MISMATCH.
export const HIT_CORE_ABI_VERSION = CORE_ABI_VERSION_V5;
export const HIT_CORE_ABI_VERSION_V5 = 5;
export const HIT_CORE_KNOWN_CAPABILITIES_V5 = 0x7ffffffe;
export const HIT_CORE_SUPPORTED_ABI_VERSIONS = Object.freeze([
  HIT_CORE_ABI_VERSION_V5,
]);
export const HIT_KERNEL_ABI_VERSION = 1;
export const HIT_CORE_CAPABILITY_HIT_TEST = CORE_CAPABILITY_BITS_V5.HIT_TEST;
export const HIT_CORE_FUNCTION_EXPORTS = CORE_HIT_EXPORTS;
export const HIT_CORE_REQUIRED_EXPORTS = Object.freeze([
  'memory',
  ...CORE_HIT_EXPORTS,
]);

export const HIT_CORE_STATUS = Object.freeze({
  OK: 0,
  INVALID_HANDLE: 1,
  INVALID_ARGUMENT: 2,
  NO_SCENE: 3,
  NON_FINITE_POINT: 4,
  HIT1_BAD_MAGIC: 10,
  HIT1_BAD_VERSION: 11,
  HIT1_BAD_FLAGS: 12,
  HIT1_BAD_LAYOUT: 13,
  HIT1_OUT_OF_RANGE: 14,
  HIT1_BAD_ROW: 15,
  HIT1_NON_FINITE_GEOMETRY: 16,
});

function objectFromEntries(entries) {
  const out = {};
  for (const [key, value] of entries) {
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

const STATUS_NAMES = Object.freeze(objectFromEntries(
  Object.entries(HIT_CORE_STATUS).map(([name, code]) => [code, name]),
));

export const HIT_CORE_ADAPTER_ERROR = Object.freeze({
  INVALID_OPTIONS: 'HIT_CORE_ADAPTER_INVALID_OPTIONS',
  CORE_REQUIRED: 'HIT_CORE_ADAPTER_CORE_REQUIRED',
  INVALID_CORE: 'HIT_CORE_ADAPTER_INVALID_CORE',
  INVALID_EXPORTS: 'HIT_CORE_ADAPTER_INVALID_EXPORTS',
  MISSING_EXPORTS: 'HIT_CORE_ADAPTER_MISSING_EXPORTS',
  MEMORY_INVALID: 'HIT_CORE_ADAPTER_MEMORY_INVALID',
  MEMORY_MISMATCH: 'HIT_CORE_ADAPTER_MEMORY_MISMATCH',
  ABI_PROBE_FAILED: 'HIT_CORE_ADAPTER_ABI_PROBE_FAILED',
  CORE_ABI_VERSION_MISMATCH: 'HIT_CORE_ADAPTER_CORE_ABI_VERSION_MISMATCH',
  CAPABILITIES_INVALID: 'HIT_CORE_ADAPTER_CAPABILITIES_INVALID',
  CAPABILITIES_MISMATCH: 'HIT_CORE_ADAPTER_CAPABILITIES_MISMATCH',
  CAPABILITY_MISSING: 'HIT_CORE_ADAPTER_CAPABILITY_MISSING',
  HIT_ABI_PROBE_FAILED: 'HIT_CORE_ADAPTER_HIT_ABI_PROBE_FAILED',
  HIT_ABI_VERSION_MISMATCH: 'HIT_CORE_ADAPTER_HIT_ABI_VERSION_MISMATCH',
  SESSION_ALLOC_FAILED: 'HIT_CORE_ADAPTER_SESSION_ALLOC_FAILED',
  INVALID_BYTES: 'HIT_CORE_ADAPTER_INVALID_BYTES',
  STAGING_FAILED: 'HIT_CORE_ADAPTER_STAGING_FAILED',
  SCENE_REJECTED: 'HIT_CORE_ADAPTER_SCENE_REJECTED',
  NO_SCENE: 'HIT_CORE_ADAPTER_NO_SCENE',
  TEST_REJECTED: 'HIT_CORE_ADAPTER_TEST_REJECTED',
  MALFORMED_OUTPUT: 'HIT_CORE_ADAPTER_MALFORMED_OUTPUT',
  STALE_SCENE: 'HIT_CORE_ADAPTER_STALE_SCENE',
  EXPORT_CALL_FAILED: 'HIT_CORE_ADAPTER_EXPORT_CALL_FAILED',
  DISPOSED: 'HIT_CORE_ADAPTER_DISPOSED',
});

const FLATTENED_DETAIL_KEYS = Object.freeze([
  'exportName',
  'operation',
  'status',
  'statusName',
  'expected',
  'actual',
  'missing',
  'capabilities',
  'requiredBit',
  'namespace',
  'sceneToken',
  'liveToken',
  'nodeCount',
  'row',
  'ptr',
  'count',
  'memoryBytes',
  'reason',
]);

export class HitCoreAdapterError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'HitCoreAdapterError';
    this.code = code;
    this.errorCode = code;
    const detailObject = details && typeof details === 'object' ? { ...details } : {};
    this.status = detailObject.status === undefined ? null : detailObject.status;
    this.details = Object.freeze(detailObject);
    for (const key of FLATTENED_DETAIL_KEYS) {
      if (detailObject[key] !== undefined) this[key] = detailObject[key];
    }
    if (detailObject.cause !== undefined) this.cause = detailObject.cause;
  }
}

function fail(code, message, details = {}) {
  throw new HitCoreAdapterError(message, code, details);
}

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function safeGet(target, key) {
  try {
    return { ok: true, value: target[key] };
  } catch (error) {
    return { ok: false, error };
  }
}

function errorMessage(error) {
  return error && error.message ? error.message : String(error);
}

// S5-7b (M484): ABI 5-only capability validation against the dist known
// mask 0x7ffffffe (u32, reserved bit 0 clear, no unknown bits).
function validateHitCapabilities(raw) {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > 0xffffffff) {
    throw new Error(`air_core_capabilities must be a uint32 integer, got ${String(raw)}`);
  }
  const mask = raw >>> 0;
  if ((mask & 1) !== 0) {
    throw new Error(`air_core_capabilities sets the reserved bit 0 (mask ${mask}); reserved bits must be 0`);
  }
  const unknown = (mask & ~HIT_CORE_KNOWN_CAPABILITIES_V5) >>> 0;
  if (unknown !== 0) {
    throw new Error(`air_core_capabilities carries unknown bits ${unknown.toString(16)} (mask ${mask}); refusing to route on an unrecognised mask`);
  }
  return mask;
}

function statusName(status) {
  return STATUS_NAMES[status] || `STATUS_${String(status)}`;
}

const ARRAY_BUFFER_BYTE_LENGTH = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get;
const SHARED_BUFFER_BYTE_LENGTH = typeof SharedArrayBuffer !== 'undefined'
  ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength').get
  : null;

function isArrayBufferLike(value) {
  if (!value || typeof value !== 'object' || ArrayBuffer.isView(value)) return false;
  const tag = Object.prototype.toString.call(value);
  if (tag === '[object ArrayBuffer]') {
    return typeof ARRAY_BUFFER_BYTE_LENGTH.call(value) === 'number';
  }
  if (tag === '[object SharedArrayBuffer]' && SHARED_BUFFER_BYTE_LENGTH) {
    return typeof SHARED_BUFFER_BYTE_LENGTH.call(value) === 'number';
  }
  return false;
}

function checkArrayBufferLike(value, label) {
  try {
    return isArrayBufferLike(value);
  } catch (error) {
    fail(
      HIT_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      `hit-core-adapter: ${label} buffer brand check threw: ${errorMessage(error)}`,
      { reason: 'invalid-buffer', cause: error },
    );
  }
  return false;
}

function validateMemory(memory) {
  if (!isObjectLike(memory) || Array.isArray(memory)) {
    fail(
      HIT_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      `hit-core-adapter: memory must be a WebAssembly.Memory-like object, got ${typeof memory}`,
      { reason: 'not-object' },
    );
  }
  const bufferRes = safeGet(memory, 'buffer');
  if (!bufferRes.ok) {
    fail(
      HIT_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      `hit-core-adapter: reading memory.buffer threw: ${errorMessage(bufferRes.error)}`,
      { reason: 'buffer-getter', cause: bufferRes.error },
    );
  }
  if (!checkArrayBufferLike(bufferRes.value, 'memory.buffer')) {
    fail(
      HIT_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      'hit-core-adapter: memory.buffer must be an ArrayBuffer',
      { reason: 'invalid-buffer' },
    );
  }
  return memory;
}

function resolveRawCore(options) {
  if (!isObjectLike(options) || Array.isArray(options)) {
    fail(
      HIT_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      'hit-core-adapter: options must be a plain object carrying a core handle',
      {},
    );
  }
  const keys = ['core', 'unifiedCore', 'hitCore'];
  for (const key of keys) {
    const res = safeGet(options, key);
    if (!res.ok) {
      fail(HIT_CORE_ADAPTER_ERROR.INVALID_OPTIONS, `hit-core-adapter: reading options.${key} threw: ${errorMessage(res.error)}`, { reason: 'getter-threw', cause: res.error });
    }
    if (res.value !== undefined && res.value !== null) return res.value;
  }
  for (const key of ['exports', 'hitExports', 'wasmExports']) {
    const res = safeGet(options, key);
    if (!res.ok) {
      fail(HIT_CORE_ADAPTER_ERROR.INVALID_OPTIONS, `hit-core-adapter: reading options.${key} threw: ${errorMessage(res.error)}`, { reason: 'getter-threw', cause: res.error });
    }
    if (res.value !== undefined && res.value !== null) return res.value;
  }
  return null;
}

function normalizeCoreBinding(options) {
  const raw = resolveRawCore(options);
  if (raw === null) {
    fail(
      HIT_CORE_ADAPTER_ERROR.CORE_REQUIRED,
      'hit-core-adapter: a unified core handle ({ exports, memory, capabilities } or exports) is required',
      {},
    );
  }
  let exportsObj = raw;
  let providedMemory;
  let providedCapabilities;
  if (isObjectLike(raw) && !Array.isArray(raw)) {
    const expRes = safeGet(raw, 'exports');
    if (!expRes.ok) {
      fail(HIT_CORE_ADAPTER_ERROR.INVALID_CORE, `hit-core-adapter: reading core.exports threw: ${errorMessage(expRes.error)}`, { reason: 'exports-getter', cause: expRes.error });
    }
    if (isObjectLike(expRes.value) && !Array.isArray(expRes.value)) {
      exportsObj = expRes.value;
      const memRes = safeGet(raw, 'memory');
      if (!memRes.ok) {
        fail(HIT_CORE_ADAPTER_ERROR.MEMORY_INVALID, `hit-core-adapter: reading core.memory threw: ${errorMessage(memRes.error)}`, { reason: 'memory-getter', cause: memRes.error });
      }
      providedMemory = memRes.value;
      const capRes = safeGet(raw, 'capabilities');
      if (!capRes.ok) {
        fail(HIT_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID, `hit-core-adapter: reading core.capabilities threw: ${errorMessage(capRes.error)}`, { reason: 'capabilities-getter', cause: capRes.error });
      }
      providedCapabilities = capRes.value;
    }
  }
  if (!isObjectLike(exportsObj) || Array.isArray(exportsObj)) {
    fail(
      HIT_CORE_ADAPTER_ERROR.INVALID_EXPORTS,
      'hit-core-adapter: core exports must be a wasm exports object',
      {},
    );
  }

  let memory = providedMemory;
  if (memory === undefined || memory === null) {
    const memRes = safeGet(exportsObj, 'memory');
    if (!memRes.ok) {
      fail(HIT_CORE_ADAPTER_ERROR.MEMORY_INVALID, `hit-core-adapter: reading exports.memory threw: ${errorMessage(memRes.error)}`, { reason: 'memory-getter', cause: memRes.error });
    }
    memory = memRes.value;
  }
  if (memory === undefined || memory === null) {
    fail(HIT_CORE_ADAPTER_ERROR.MEMORY_INVALID, 'hit-core-adapter: core memory export is missing', {});
  }
  validateMemory(memory);
  const expMemRes = safeGet(exportsObj, 'memory');
  if (!expMemRes.ok) {
    fail(HIT_CORE_ADAPTER_ERROR.MEMORY_INVALID, `hit-core-adapter: reading exports.memory threw: ${errorMessage(expMemRes.error)}`, { reason: 'memory-getter', cause: expMemRes.error });
  }
  if (expMemRes.value !== undefined && expMemRes.value !== null && expMemRes.value !== memory) {
    fail(
      HIT_CORE_ADAPTER_ERROR.MEMORY_MISMATCH,
      'hit-core-adapter: core.memory and exports.memory are different objects',
      { reason: 'exports-vs-core' },
    );
  }

  const abiFnRes = safeGet(exportsObj, 'air_core_abi_version');
  if (!abiFnRes.ok || typeof abiFnRes.value !== 'function') {
    fail(
      HIT_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      'hit-core-adapter: air_core_abi_version export is missing or not callable',
      { exportName: 'air_core_abi_version', missing: ['air_core_abi_version'], cause: abiFnRes.error },
    );
  }
  let abiVersion;
  try {
    abiVersion = abiFnRes.value.call(exportsObj);
  } catch (error) {
    fail(HIT_CORE_ADAPTER_ERROR.ABI_PROBE_FAILED, `hit-core-adapter: air_core_abi_version() threw: ${errorMessage(error)}`, { exportName: 'air_core_abi_version', cause: error });
  }
  if (HIT_CORE_SUPPORTED_ABI_VERSIONS.indexOf(abiVersion) === -1) {
    fail(
      HIT_CORE_ADAPTER_ERROR.CORE_ABI_VERSION_MISMATCH,
      `hit-core-adapter: unified core ABI version ${String(abiVersion)} is unsupported (expected ${HIT_CORE_SUPPORTED_ABI_VERSIONS.join(', ')})`,
      {
        exportName: 'air_core_abi_version',
        expected: HIT_CORE_ABI_VERSION,
        supported: HIT_CORE_SUPPORTED_ABI_VERSIONS,
        actual: abiVersion,
      },
    );
  }

  const capsFnRes = safeGet(exportsObj, 'air_core_capabilities');
  if (!capsFnRes.ok || typeof capsFnRes.value !== 'function') {
    fail(
      HIT_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      'hit-core-adapter: air_core_capabilities export is missing or not callable',
      { exportName: 'air_core_capabilities', missing: ['air_core_capabilities'], cause: capsFnRes.error },
    );
  }
  let rawCaps;
  try {
    rawCaps = capsFnRes.value.call(exportsObj);
  } catch (error) {
    fail(HIT_CORE_ADAPTER_ERROR.ABI_PROBE_FAILED, `hit-core-adapter: air_core_capabilities() threw: ${errorMessage(error)}`, { exportName: 'air_core_capabilities', cause: error });
  }
  let probeMask;
  try {
    probeMask = validateHitCapabilities(rawCaps);
  } catch (error) {
    fail(
      HIT_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
      `hit-core-adapter: air_core_capabilities() returned an invalid ABI v5 mask: ${errorMessage(error)}`,
      { capabilities: rawCaps, cause: error },
    );
  }
  if (providedCapabilities !== undefined && providedCapabilities !== null) {
    let suppliedMask;
    try {
      suppliedMask = validateHitCapabilities(providedCapabilities);
    } catch (error) {
      fail(
        HIT_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
        `hit-core-adapter: core.capabilities is invalid: ${errorMessage(error)}`,
        { capabilities: providedCapabilities, cause: error },
      );
    }
    if (suppliedMask !== probeMask) {
      fail(
        HIT_CORE_ADAPTER_ERROR.CAPABILITIES_MISMATCH,
        `hit-core-adapter: core.capabilities ${suppliedMask} disagrees with air_core_capabilities() ${probeMask}`,
        { capabilities: suppliedMask, actual: probeMask },
      );
    }
  }
  if ((probeMask & HIT_CORE_CAPABILITY_HIT_TEST) === 0) {
    fail(
      HIT_CORE_ADAPTER_ERROR.CAPABILITY_MISSING,
      `hit-core-adapter: unified core does not advertise CAP_HIT_TEST (0x${HIT_CORE_CAPABILITY_HIT_TEST.toString(16)}) in mask 0x${probeMask.toString(16)}`,
      { capabilities: probeMask, requiredBit: HIT_CORE_CAPABILITY_HIT_TEST, namespace: HIT_CORE_NAMESPACE },
    );
  }

  const missing = [];
  const fns = {};
  for (const name of CORE_HIT_EXPORTS) {
    const res = safeGet(exportsObj, name);
    if (!res.ok) {
      fail(
        HIT_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
        `hit-core-adapter: reading exports.${name} threw: ${errorMessage(res.error)}`,
        { exportName: name, missing: [name], cause: res.error },
      );
    }
    if (typeof res.value !== 'function') {
      missing.push(name);
      continue;
    }
    fns[name] = res.value;
  }
  if (missing.length > 0) {
    fail(
      HIT_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      `hit-core-adapter: CAP_HIT_TEST is set but required air_hit_* exports are missing: ${missing.join(', ')}`,
      { namespace: HIT_CORE_NAMESPACE, missing },
    );
  }
  let kernelAbi;
  try {
    kernelAbi = fns.air_hit_abi_version.call(exportsObj);
  } catch (error) {
    fail(
      HIT_CORE_ADAPTER_ERROR.HIT_ABI_PROBE_FAILED,
      `hit-core-adapter: air_hit_abi_version() threw: ${errorMessage(error)}`,
      { exportName: 'air_hit_abi_version', cause: error },
    );
  }
  if (kernelAbi !== HIT_KERNEL_ABI_VERSION) {
    fail(
      HIT_CORE_ADAPTER_ERROR.HIT_ABI_VERSION_MISMATCH,
      `hit-core-adapter: air_hit_abi_version() returned ${String(kernelAbi)} (expected ${HIT_KERNEL_ABI_VERSION})`,
      { exportName: 'air_hit_abi_version', expected: HIT_KERNEL_ABI_VERSION, actual: kernelAbi },
    );
  }

  return Object.freeze({
    exports: exportsObj,
    memory,
    capabilities: probeMask,
    abiVersion,
    fns,
  });
}

function callExport(fns, exportsObj, name, args, errorCode = HIT_CORE_ADAPTER_ERROR.EXPORT_CALL_FAILED) {
  try {
    return fns[name].apply(exportsObj, args);
  } catch (error) {
    fail(
      errorCode,
      `hit-core-adapter: ${name}() threw: ${errorMessage(error)}`,
      { exportName: name, cause: error },
    );
  }
}

function validateWordArray(words) {
  if (!words || typeof words !== 'object' || typeof words.length !== 'number') {
    fail(HIT_CORE_ADAPTER_ERROR.INVALID_BYTES, 'hit-core-adapter: scene words must be a Uint32Array', {});
  }
  if (words.length < 16) {
    fail(HIT_CORE_ADAPTER_ERROR.INVALID_BYTES, `hit-core-adapter: scene words truncated (${words.length} < 16)`, { reason: 'truncated' });
  }
}

const PACKED_SCENE_MEMO_KEY = Symbol.for('audit.hit1-pack.memo');
const memoPackHit1 = typeof packHit1[PACKED_SCENE_MEMO_KEY] === 'function'
  ? packHit1[PACKED_SCENE_MEMO_KEY]
  : packHit1;

/**
 * Create a production hit-test adapter bound to a unified core handle.
 *
 * @param {{ core?: object, unifiedCore?: object, hitCore?: object,
 *   exports?: object, memory?: object, capabilities?: number }} options
 * @returns {Readonly<object>} adapter
 */
export function createHitCoreAdapter(options) {
  const binding = normalizeCoreBinding(options);
  const { exports: ex, memory, capabilities, abiVersion, fns } = binding;

  const newHandle = callExport(fns, ex, 'air_hit_session_new', []);
  if (typeof newHandle !== 'number' || !Number.isInteger(newHandle) || newHandle <= 0) {
    fail(
      HIT_CORE_ADAPTER_ERROR.SESSION_ALLOC_FAILED,
      `hit-core-adapter: air_hit_session_new() returned invalid handle ${String(newHandle)}`,
      { actual: newHandle },
    );
  }
  const handle = newHandle >>> 0;
  let disposed = false;
  let scene = null; // { token, fingerprint, nodeCount, nodes }
  let lastDisposeStatus = null;

  function ensureLive() {
    if (disposed) {
      fail(HIT_CORE_ADAPTER_ERROR.DISPOSED, 'hit-core-adapter: adapter has been disposed', {});
    }
  }

  function readMemoryBytes() {
    const buffer = memory.buffer;
    if (!checkArrayBufferLike(buffer, 'memory.buffer')) {
      fail(HIT_CORE_ADAPTER_ERROR.MEMORY_INVALID, 'hit-core-adapter: memory.buffer is not an ArrayBuffer', {});
    }
    return buffer.byteLength;
  }

  function uploadScene(words) {
    validateWordArray(words);
    const byteLength = words.length * 4;
    const ptr = callExport(fns, ex, 'air_hit_input_ensure', [byteLength]);
    if (typeof ptr !== 'number' || !Number.isInteger(ptr) || ptr === 0 || ptr < 0) {
      fail(
        HIT_CORE_ADAPTER_ERROR.STAGING_FAILED,
        `hit-core-adapter: air_hit_input_ensure(${byteLength}) returned invalid pointer ${String(ptr)}`,
        { exportName: 'air_hit_input_ensure', ptr, count: words.length },
      );
    }
    const memoryBytes = readMemoryBytes();
    if (ptr % 4 !== 0 || ptr + byteLength > memoryBytes) {
      fail(
        HIT_CORE_ADAPTER_ERROR.STAGING_FAILED,
        `hit-core-adapter: staging pointer ${ptr} (+${byteLength}) is out of bounds/alignment (memory ${memoryBytes})`,
        { exportName: 'air_hit_input_ensure', ptr, memoryBytes },
      );
    }
    new Uint32Array(memory.buffer, ptr, words.length).set(words);
    const status = callExport(fns, ex, 'air_hit_set_scene', [handle, ptr, words.length]);
    if (status !== HIT_CORE_STATUS.OK) {
      scene = null;
      fail(
        HIT_CORE_ADAPTER_ERROR.SCENE_REJECTED,
        `hit-core-adapter: air_hit_set_scene rejected the HIT1 scene with ${statusName(status)} (${String(status)})`,
        { exportName: 'air_hit_set_scene', status, statusName: statusName(status) },
      );
    }
    const lastStatus = callExport(fns, ex, 'air_hit_last_status', [handle]);
    if (lastStatus !== status) {
      scene = null;
      fail(
        HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT,
        `hit-core-adapter: air_hit_last_status() returned ${String(lastStatus)} after set_scene status ${String(status)}`,
        { exportName: 'air_hit_last_status', status: lastStatus, expected: status },
      );
    }
  }

  const packOptionsCache = new WeakMap();

  function readOption(input, key) {
    try {
      return input[key];
    } catch (error) {
      fail(
        HIT_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        `hit-core-adapter: reading option ${key} threw: ${errorMessage(error)}`,
        { reason: 'option-getter', cause: error },
      );
    }
    return undefined;
  }

  function packOptionsOf(input) {
    if (!input || typeof input !== 'object') return {};
    let cached = packOptionsCache.get(input);
    if (cached === undefined) {
      const base = {};
      for (const key of ['getLayoutOf', 'styleOf', 'boxExtrasOf', 'getBoxExtras', 'getSideTables']) {
        const fn = readOption(input, key);
        if (typeof fn === 'function') base[key] = fn;
      }
      cached = base;
      packOptionsCache.set(input, cached);
    }
    const sideTables = readOption(input, 'sideTables');
    if (sideTables !== undefined) {
      const out = Object.assign({}, cached);
      out.sideTables = sideTables;
      return out;
    }
    return cached;
  }

  function uploadPacked(packed) {
    validateWordArray(packed.words);
    if (scene && scene.token === packed.fingerprint && scene.nodeCount === packed.nodeCount) {
      scene.nodes = packed.nodes;
      return scene;
    }
    uploadScene(packed.words);
    scene = {
      token: packed.fingerprint,
      fingerprint: packed.fingerprint,
      nodeCount: packed.nodeCount,
      nodes: packed.nodes,
    };
    return scene;
  }

  function packAndUpload(doc, packOptions, expectedToken) {
    const packed = memoPackHit1(doc, packOptions);
    if (expectedToken !== undefined && expectedToken !== null && expectedToken !== packed.fingerprint) {
      fail(
        HIT_CORE_ADAPTER_ERROR.STALE_SCENE,
        `hit-core-adapter: expected scene token ${String(expectedToken)} but the live scene packed to ${packed.fingerprint}`,
        { sceneToken: expectedToken, liveToken: packed.fingerprint },
      );
    }
    return uploadPacked(packed);
  }

  function readResultList(countName, ptrName, activeScene, kind) {
    const count = callExport(fns, ex, countName, [handle]);
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
      fail(
        HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT,
        `hit-core-adapter: ${countName}() returned invalid count ${String(count)}`,
        { exportName: countName, count },
      );
    }
    if (count > activeScene.nodeCount) {
      fail(
        HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT,
        `hit-core-adapter: ${countName}() returned ${count} rows for ${activeScene.nodeCount} nodes`,
        { exportName: countName, count, nodeCount: activeScene.nodeCount },
      );
    }
    if (count === 0) {
      const ptr = callExport(fns, ex, ptrName, [handle]);
      if (ptr !== 0) {
        fail(
          HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT,
          `hit-core-adapter: ${ptrName}() returned non-null pointer ${String(ptr)} for count 0`,
          { exportName: ptrName, ptr, count: 0 },
        );
      }
      return [];
    }
    const ptr = callExport(fns, ex, ptrName, [handle]);
    if (typeof ptr !== 'number' || !Number.isInteger(ptr) || ptr <= 0) {
      fail(
        HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT,
        `hit-core-adapter: ${ptrName}() returned invalid pointer ${String(ptr)} for count ${count}`,
        { exportName: ptrName, ptr, count },
      );
    }
    const memoryBytes = readMemoryBytes();
    if (ptr % 4 !== 0 || ptr + count * 4 > memoryBytes) {
      fail(
        HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT,
        `hit-core-adapter: ${ptrName}() pointer ${ptr} (+${count * 4}) is out of bounds/alignment (memory ${memoryBytes})`,
        { exportName: ptrName, ptr, count, memoryBytes },
      );
    }
    const rows = Array.from(new Uint32Array(memory.buffer, ptr, count));
    const seen = new Set();
    for (const row of rows) {
      if (row >= activeScene.nodeCount) {
        fail(
          HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT,
          `hit-core-adapter: ${countName}() row ${row} is out of range (${activeScene.nodeCount} nodes)`,
          { exportName: countName, row, nodeCount: activeScene.nodeCount },
        );
      }
      if (kind === 'hits') {
        if (seen.has(row)) {
          fail(
            HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT,
            `hit-core-adapter: ${countName}() returned duplicate hit row ${row}`,
            { exportName: countName, row },
          );
        }
        seen.add(row);
      }
      const node = activeScene.nodes[row];
      if (!node || typeof node !== 'object') {
        fail(
          HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT,
          `hit-core-adapter: ${countName}() row ${row} has no packed node`,
          { exportName: countName, row },
        );
      }
      if (kind === 'path') {
        let nt;
        try {
          nt = node.nodeType;
        } catch (error) {
          fail(
            HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT,
            `hit-core-adapter: reading packed node ${row} nodeType threw: ${errorMessage(error)}`,
            { exportName: countName, row, cause: error },
          );
        }
        if (nt !== 1) {
          fail(
            HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT,
            `hit-core-adapter: ${countName}() path row ${row} is not an element node`,
            { exportName: countName, row },
          );
        }
      }
    }
    return rows;
  }

  function runTest(activeScene, x, y, collectAll) {
    const flags = collectAll ? 1 : 0;
    const status = callExport(fns, ex, 'air_hit_test', [handle, x, y, flags]);
    if (status !== HIT_CORE_STATUS.OK) {
      fail(
        HIT_CORE_ADAPTER_ERROR.TEST_REJECTED,
        `hit-core-adapter: air_hit_test(${String(x)}, ${String(y)}, ${flags}) returned ${statusName(status)} (${String(status)})`,
        { exportName: 'air_hit_test', status, statusName: statusName(status) },
      );
    }
    const lastStatus = callExport(fns, ex, 'air_hit_last_status', [handle]);
    if (lastStatus !== status) {
      fail(
        HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT,
        `hit-core-adapter: air_hit_last_status() returned ${String(lastStatus)} after test status ${String(status)}`,
        { exportName: 'air_hit_last_status', status: lastStatus, expected: status },
      );
    }
    const hitRows = readResultList('air_hit_hit_count', 'air_hit_hits_ptr', activeScene, 'hits');
    if (!collectAll && hitRows.length > 1) {
      fail(
        HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT,
        `hit-core-adapter: single-hit mode returned ${hitRows.length} hits`,
        { exportName: 'air_hit_hit_count', count: hitRows.length },
      );
    }
    const pathRows = readResultList('air_hit_path_count', 'air_hit_path_ptr', activeScene, 'path');
    if (hitRows.length === 0 && pathRows.length !== 0) {
      fail(
        HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT,
        `hit-core-adapter: path has ${pathRows.length} rows with no hit`,
        { exportName: 'air_hit_path_count', count: pathRows.length },
      );
    }
    if (hitRows.length > 0) {
      if (pathRows.length === 0) {
        fail(
          HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT,
          'hit-core-adapter: hit present but path is empty',
          { exportName: 'air_hit_path_count', count: 0 },
        );
      }
      if (pathRows[pathRows.length - 1] !== hitRows[0]) {
        fail(
          HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT,
          `hit-core-adapter: path target row ${pathRows[pathRows.length - 1]} does not match topmost hit row ${hitRows[0]}`,
          { exportName: 'air_hit_path_ptr', row: pathRows[pathRows.length - 1], expected: hitRows[0] },
        );
      }
    }
    return {
      hitRows,
      pathRows,
      hits: hitRows.map((r) => activeScene.nodes[r]),
      path: pathRows.map((r) => activeScene.nodes[r]),
    };
  }

  function setScene(doc, options = {}) {
    ensureLive();
    if (!doc || typeof doc !== 'object') {
      fail(HIT_CORE_ADAPTER_ERROR.INVALID_OPTIONS, 'hit-core-adapter: setScene requires a document object', {});
    }
    const packed = memoPackHit1(doc, packOptionsOf(options));
    if (scene && scene.token === packed.fingerprint && scene.nodeCount === packed.nodeCount) {
      scene.nodes = packed.nodes;
    } else {
      uploadScene(packed.words);
      scene = {
        token: packed.fingerprint,
        fingerprint: packed.fingerprint,
        nodeCount: packed.nodeCount,
        nodes: packed.nodes,
      };
    }
    return Object.freeze({
      token: packed.fingerprint,
      fingerprint: packed.fingerprint,
      nodeCount: packed.nodeCount,
      styleCount: packed.styleCount,
      boxCount: packed.boxCount,
      transformCount: packed.transformCount,
    });
  }

  function testAt(x, y, options = {}) {
    ensureLive();
    if (!scene) {
      fail(HIT_CORE_ADAPTER_ERROR.NO_SCENE, 'hit-core-adapter: testAt requires a scene (call setScene first)', {});
    }
    const opts = options && typeof options === 'object' ? options : {};
    if (opts.expectedToken !== undefined && opts.expectedToken !== null && opts.expectedToken !== scene.token) {
      fail(
        HIT_CORE_ADAPTER_ERROR.STALE_SCENE,
        `hit-core-adapter: expected scene token ${String(opts.expectedToken)} but uploaded token is ${scene.token}`,
        { sceneToken: opts.expectedToken, liveToken: scene.token },
      );
    }
    let activeScene = scene;
    if (opts.doc && typeof opts.doc === 'object') {
      const fresh = memoPackHit1(opts.doc, packOptionsOf(opts));
      if (opts.checkFresh !== false && fresh.fingerprint !== scene.token) {
        fail(
          HIT_CORE_ADAPTER_ERROR.STALE_SCENE,
          `hit-core-adapter: live scene token ${fresh.fingerprint} no longer matches uploaded scene ${scene.token}`,
          { sceneToken: scene.token, liveToken: fresh.fingerprint },
        );
      }
      if (opts.checkFresh === false) activeScene = uploadPacked(fresh);
    }
    const collectAll = opts.collectAll === true;
    const result = runTest(activeScene, x, y, collectAll);
    return {
      target: result.hitRows.length > 0 ? result.hits[0] : null,
      path: result.path,
      hits: result.hits,
      hitRows: result.hitRows,
      pathRows: result.pathRows,
    };
  }

  function resolveHitInput(input, label) {
    if (!input || typeof input !== 'object') {
      fail(HIT_CORE_ADAPTER_ERROR.INVALID_OPTIONS, `hit-core-adapter: ${label} requires an input object`, {});
    }
    const doc = readOption(input, 'doc') || readOption(input, 'rootDocument') || readOption(input, 'root') || null;
    if (!doc || typeof doc !== 'object') {
      fail(HIT_CORE_ADAPTER_ERROR.INVALID_OPTIONS, `hit-core-adapter: ${label} requires a document object`, { reason: 'missing-doc' });
    }
    const x = readOption(input, 'x');
    const y = readOption(input, 'y');
    if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) {
      fail(
        HIT_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        `hit-core-adapter: ${label} requires finite numeric x and y coordinates`,
        { reason: 'invalid-coordinates', actual: typeof x === 'number' && Number.isFinite(x) ? y : x },
      );
    }
    const sceneToken = readOption(input, 'sceneToken');
    const expectedToken = sceneToken !== undefined ? sceneToken : readOption(input, 'expectedSceneToken');
    return { doc, x, y, expectedToken };
  }

  function hitTestDocument(input) {
    ensureLive();
    const { doc, x, y, expectedToken } = resolveHitInput(input, 'hitTestDocument');
    const activeScene = packAndUpload(doc, packOptionsOf(input), expectedToken);
    const result = runTest(activeScene, x, y, false);
    if (result.hitRows.length === 0) return null;
    return { target: result.hits[0], path: result.path };
  }

  function collectHitElementsAtPoint(docOrInput, x, y, options) {
    ensureLive();
    let input;
    const wrappedDoc = docOrInput && typeof docOrInput === 'object' ? readOption(docOrInput, 'doc') : undefined;
    if (wrappedDoc && typeof wrappedDoc === 'object') {
      input = docOrInput;
    } else {
      input = { doc: docOrInput, x, y, ...(options && typeof options === 'object' ? options : {}) };
    }
    const { doc, x: px, y: py, expectedToken } = resolveHitInput(input, 'collectHitElementsAtPoint');
    const activeScene = packAndUpload(doc, packOptionsOf(input), expectedToken);
    const result = runTest(activeScene, px, py, true);
    return result.hits.slice();
  }

  function report() {
    return Object.freeze({
      name: HIT_CORE_ADAPTER_NAME,
      namespace: HIT_CORE_NAMESPACE,
      abiVersion,
      kernelAbiVersion: HIT_KERNEL_ABI_VERSION,
      capabilities,
      hasHitTest: true,
      sessionActive: !disposed,
      scene: scene ? Object.freeze({ token: scene.token, nodeCount: scene.nodeCount }) : null,
      lastDisposeStatus,
    });
  }

  function dispose() {
    if (disposed) return false;
    disposed = true;
    scene = null;
    let status;
    try {
      status = fns.air_hit_session_free.call(ex, handle);
    } catch (error) {
      fail(
        HIT_CORE_ADAPTER_ERROR.EXPORT_CALL_FAILED,
        `hit-core-adapter: air_hit_session_free() threw: ${errorMessage(error)}`,
        { exportName: 'air_hit_session_free', cause: error },
      );
    }
    lastDisposeStatus = status;
    if (status !== HIT_CORE_STATUS.OK) {
      fail(
        HIT_CORE_ADAPTER_ERROR.EXPORT_CALL_FAILED,
        `hit-core-adapter: air_hit_session_free(${handle}) returned ${String(status)}`,
        { exportName: 'air_hit_session_free', status, statusName: statusName(status) },
      );
    }
    return true;
  }

  return Object.freeze({
    name: HIT_CORE_ADAPTER_NAME,
    namespace: HIT_CORE_NAMESPACE,
    abiVersion,
    kernelAbiVersion: HIT_KERNEL_ABI_VERSION,
    capabilities,
    handle,
    setScene,
    testAt,
    hitTestDocument,
    collectHitElementsAtPoint,
    report,
    dispose,
  });
}

/**
 * Validate a unified core handle for the hit-test namespace without creating
 * a session. Returns a frozen summary; throws `HitCoreAdapterError`.
 */
export function validateHitCore(options) {
  const binding = normalizeCoreBinding(options);
  return Object.freeze({
    abiVersion: binding.abiVersion,
    kernelAbiVersion: HIT_KERNEL_ABI_VERSION,
    capabilities: binding.capabilities,
    hasHitTest: true,
  });
}
