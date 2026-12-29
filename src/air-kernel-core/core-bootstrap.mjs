/**
 * Pure JS bootstrap for a loaded unified persistent core
 * (`audit_core.wasm`, ADR-030).
 *
 * Consumes the M99 loader shape `{ exports, memory, capabilities }`, validates
 * the core-level contract fail-closed (`air_core_abi_version() === 1`, a valid
 * `air_core_capabilities()` mask that agrees with the supplied `capabilities`,
 * one shared memory matching `exports.memory`), gates the four namespaces
 * (`layout` / `style` / `render` / `font`) on their capability bits (M102
 * router contract) and builds explicit binding payloads for the existing
 * injection interfaces:
 *
 *   - `bindings.layout`      M113 layout options `{ layoutCore: coreBinding }`
 *                            for `createRustLayout` / `createLayoutEngine`.
 *   - `bindings.renderPlan`  M114 kernel options  `{ core: coreBinding }`
 *                            for `resolveRenderPlanKernel` /
 *                            `createRenderPlanKernel`.
 *   - `bindings.runtime`     M114 runtime deps    `{ unifiedCore: coreBinding }`
 *                            for `resolveRuntimeRenderPlanKernel(deps)` or
 *                            `createAirRuntime({ ...deps,
 *                            renderPlanKernelResolver: resolveRenderPlanKernel,
 *                            ...boot.bindings.runtime })`.
 *   - `bindings.style` / `bindings.font` — capability-gated namespace-scoped
 *     exports views + shared memory + M103 session registry (style), or the
 *     font namespace view (no session handle, ABI §1.6).
 *
 * `coreBinding` is `{ exports, memory, capabilities }`. Every binding is null
 * when its namespace capability bit is clear. Claiming a namespace without all
 * of its namespace exports, or with a wrong namespace ABI version, throws
 * `CoreBootstrapError` instead of producing a partial binding.
 *
 * `options.require` (`string` or array of namespace names) asserts the listed
 * namespaces are advertised and bound; a clear capability bit fails closed
 * with `CAPABILITY_MISSING`.
 *
 * M103/M104 wiring: `namespaces.<ns>.sessions` is the namespace's
 * `createSessionLifecycle` registry (layout/style/render; font is a single
 * process-global engine with no session handle). The top-level `arena`
 * (alias `rustOwnedArena`) is deliberately non-allocating metadata only
 * (`source: 'rust-owned'`, `owner: 'rust'`, `jsAllocates: false`, live
 * `capacityBytes` / `bufferByteLength`, plus the canonical Rust `CoreArena`
 * layout constants `slotAlign` / `maxAlign` / `minSlotCapacity` / `maxBytes`
 * / `slots` imported from `./core-arena-layout.mjs`): the canonical
 * allocator is the Rust-owned `CoreArena` inside `audit_core.wasm`
 * (`crates/audit-arena/src/lib.rs`, re-exported by
 * `crates/audit-core/src/arena.rs`), so JS must never bump-allocate over
 * `core.memory` — offset 0 is wasm static data and `__heap_base` is the
 * Rust heap, both of which a JS bump cursor starting at 0 would overwrite.
 *
 * Pure JS: imports only sibling `air-kernel-core` modules, no `node:`
 * built-ins, no DOM/host globals, no dynamic code generation, LF endings.
 * Bootstrap never switches process-wide defaults: callers opt in by injecting
 * the returned binding payloads explicitly.
 */

import {
  CORE_NAMESPACES,
  CORE_NAMESPACE_CAP,
  CORE_NAMESPACE_PREFIX,
  describeCapabilities,
  isKnownNamespace,
  validateCapabilities,
} from './capability-router.mjs';
import {
  CORE_ABI_VERSION,
  CORE_NAMESPACE_EXPORTS,
} from './core-loader.mjs';
import { createSessionLifecycle } from './session-lifecycle.mjs';
import {
  CORE_ARENA_DEFAULT_RESERVE_ALIGN,
  CORE_ARENA_JS_ALLOCATES,
  CORE_ARENA_MAX_ALIGN,
  CORE_ARENA_MAX_BYTES,
  CORE_ARENA_MIN_SLOT_CAPACITY,
  CORE_ARENA_OWNER,
  CORE_ARENA_SLOT_ALIGN,
  CORE_ARENA_SLOTS,
  CORE_ARENA_SOURCE,
} from './core-arena-layout.mjs';

export const CORE_BOOTSTRAP_SCHEMA = 'air-kernel-core-bootstrap/1';
export const CORE_BOOTSTRAP_NAMESPACES = CORE_NAMESPACES;

/** Namespace ABI versions (ABI.md §1.4); font has no version export. */
export const CORE_NAMESPACE_ABI_VERSION = Object.freeze({
  layout: 2,
  style: 1,
  render: 3,
  font: null,
});

export const CORE_NAMESPACE_ABI_EXPORT = Object.freeze({
  layout: 'air_layout_abi_version',
  style: 'air_style_abi_version',
  render: 'air_render_abi_version',
  font: null,
});

/** Session lifecycle export names per namespace; font has no session handle. */
export const CORE_NAMESPACE_SESSION = Object.freeze({
  layout: Object.freeze({
    namespace: 'air_layout',
    newExport: 'air_layout_session_new',
    freeExport: 'air_layout_session_free',
  }),
  style: Object.freeze({
    namespace: 'air_style',
    newExport: 'air_style_session_new',
    freeExport: 'air_style_session_free',
  }),
  render: Object.freeze({
    namespace: 'air_render',
    newExport: 'air_render_session_new',
    freeExport: 'air_render_session_free',
  }),
  font: null,
});

export const CORE_BOOTSTRAP_ERROR = Object.freeze({
  INVALID_OPTIONS: 'CORE_BOOTSTRAP_INVALID_OPTIONS',
  UNKNOWN_NAMESPACE: 'CORE_BOOTSTRAP_UNKNOWN_NAMESPACE',
  INVALID_CORE: 'CORE_BOOTSTRAP_INVALID_CORE',
  INVALID_EXPORTS: 'CORE_BOOTSTRAP_INVALID_EXPORTS',
  MEMORY_REQUIRED: 'CORE_BOOTSTRAP_MEMORY_REQUIRED',
  INVALID_MEMORY: 'CORE_BOOTSTRAP_INVALID_MEMORY',
  MEMORY_MISMATCH: 'CORE_BOOTSTRAP_MEMORY_MISMATCH',
  MISSING_EXPORT: 'CORE_BOOTSTRAP_MISSING_EXPORT',
  ABI_PROBE_FAILED: 'CORE_BOOTSTRAP_ABI_PROBE_FAILED',
  ABI_VERSION_MISMATCH: 'CORE_BOOTSTRAP_ABI_VERSION_MISMATCH',
  CAPABILITIES_INVALID: 'CORE_BOOTSTRAP_CAPABILITIES_INVALID',
  CAPABILITIES_MISMATCH: 'CORE_BOOTSTRAP_CAPABILITIES_MISMATCH',
  CAPABILITY_MISSING: 'CORE_BOOTSTRAP_CAPABILITY_MISSING',
  NAMESPACE_EXPORTS_MISSING: 'CORE_BOOTSTRAP_NAMESPACE_EXPORTS_MISSING',
  NAMESPACE_ABI_PROBE_FAILED: 'CORE_BOOTSTRAP_NAMESPACE_ABI_PROBE_FAILED',
  NAMESPACE_ABI_VERSION_MISMATCH: 'CORE_BOOTSTRAP_NAMESPACE_ABI_VERSION_MISMATCH',
  SESSION_INVALID: 'CORE_BOOTSTRAP_SESSION_INVALID',
  BINDING_UNAVAILABLE: 'CORE_BOOTSTRAP_BINDING_UNAVAILABLE',
});

/**
 * Non-allocating arena metadata: the canonical allocator is the Rust-owned
 * CoreArena (`crates/audit-arena/src/lib.rs`, re-exported by
 * `crates/audit-core/src/arena.rs`) inside the unified core, so this module
 * never builds a JS bump allocator over `core.memory`. Frozen metadata
 * reports the live backing capacity (re-read from `memory.buffer.byteLength`
 * on every access, because `memory.grow` detaches the old buffer and grows
 * the new one), mirrors the canonical Rust layout constants from
 * `./core-arena-layout.mjs` and explicitly forbids JS allocation over wasm
 * memory.
 */
export const CORE_BOOTSTRAP_ARENA_SOURCE = CORE_ARENA_SOURCE;
export const CORE_BOOTSTRAP_ARENA_OWNER = CORE_ARENA_OWNER;

function buildRustOwnedArenaMetadata(memory) {
  const metadata = {
    source: CORE_BOOTSTRAP_ARENA_SOURCE,
    owner: CORE_BOOTSTRAP_ARENA_OWNER,
    jsAllocates: CORE_ARENA_JS_ALLOCATES,
    slotAlign: CORE_ARENA_SLOT_ALIGN,
    maxAlign: CORE_ARENA_MAX_ALIGN,
    defaultReserveAlign: CORE_ARENA_DEFAULT_RESERVE_ALIGN,
    minSlotCapacity: CORE_ARENA_MIN_SLOT_CAPACITY,
    maxBytes: CORE_ARENA_MAX_BYTES,
    slots: CORE_ARENA_SLOTS,
    memory,
  };
  Object.defineProperties(metadata, {
    capacityBytes: {
      enumerable: true,
      get() {
        return memory.buffer.byteLength;
      },
    },
    bufferByteLength: {
      enumerable: true,
      get() {
        return memory.buffer.byteLength;
      },
    },
  });
  return Object.freeze(metadata);
}

const FLATTENED_DETAIL_KEYS = Object.freeze([
  'namespace',
  'exportName',
  'key',
  'scope',
  'source',
  'reason',
  'missing',
  'expected',
  'actual',
  'capabilities',
  'probeCapabilities',
  'capabilityBit',
  'supported',
]);

export class CoreBootstrapError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'CoreBootstrapError';
    this.code = code;
    this.errorCode = code;
    const detailObject = details && typeof details === 'object' ? { ...details } : {};
    this.details = Object.freeze(detailObject);
    for (const key of FLATTENED_DETAIL_KEYS) {
      if (detailObject[key] !== undefined) this[key] = detailObject[key];
    }
    if (detailObject.cause !== undefined) this.cause = detailObject.cause;
  }
}

function fail(code, message, details) {
  throw new CoreBootstrapError(message, code, details);
}

const OWN = Object.prototype.hasOwnProperty;

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function readProp(target, key) {
  try {
    return { ok: true, value: target[key] };
  } catch (error) {
    return { ok: false, error };
  }
}

function errorMessage(error) {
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

function isByteSource(value) {
  if (isArrayBufferLike(value)) return true;
  try {
    return ArrayBuffer.isView(value);
  } catch {
    return false;
  }
}

function validateMemoryObject(memory) {
  if (!isObjectLike(memory) || Array.isArray(memory)) {
    fail(
      CORE_BOOTSTRAP_ERROR.INVALID_MEMORY,
      `core-bootstrap: core.memory must be a WebAssembly memory-like object, got ${describeValue(memory)}`,
      { reason: 'not-object' },
    );
  }
  if (isByteSource(memory)) {
    fail(
      CORE_BOOTSTRAP_ERROR.INVALID_MEMORY,
      'core-bootstrap: core.memory must be a memory object exposing .buffer, not a bare buffer/view',
      { reason: 'not-memory' },
    );
  }
  const bufferRes = readProp(memory, 'buffer');
  if (!bufferRes.ok) {
    fail(
      CORE_BOOTSTRAP_ERROR.INVALID_MEMORY,
      `core-bootstrap: core.memory.buffer getter threw: ${errorMessage(bufferRes.error)}`,
      { reason: 'buffer-getter', cause: bufferRes.error },
    );
  }
  const buffer = bufferRes.value;
  if (!isArrayBufferLike(buffer)) {
    fail(
      CORE_BOOTSTRAP_ERROR.INVALID_MEMORY,
      'core-bootstrap: core.memory.buffer must be a non-empty ArrayBuffer',
      { reason: 'invalid-buffer' },
    );
  }
  const lengthRes = readProp(buffer, 'byteLength');
  const byteLength = lengthRes.ok ? lengthRes.value : undefined;
  if (typeof byteLength !== 'number' || !Number.isFinite(byteLength) || byteLength <= 0) {
    fail(
      CORE_BOOTSTRAP_ERROR.INVALID_MEMORY,
      'core-bootstrap: core.memory.buffer.byteLength must be a positive finite number',
      { reason: 'invalid-buffer-length' },
    );
  }
  return memory;
}

function readCoreField(core, key) {
  const result = readProp(core, key);
  if (!result.ok) {
    fail(
      CORE_BOOTSTRAP_ERROR.INVALID_CORE,
      `core-bootstrap: reading core.${key} threw: ${errorMessage(result.error)}`,
      { key, cause: result.error },
    );
  }
  return result.value;
}

function requireCoreFunction(exportsObj, name) {
  const result = readProp(exportsObj, name);
  if (!result.ok) {
    fail(
      CORE_BOOTSTRAP_ERROR.INVALID_EXPORTS,
      `core-bootstrap: reading export ${name} threw: ${errorMessage(result.error)}`,
      { exportName: name, scope: 'core', cause: result.error },
    );
  }
  if (typeof result.value !== 'function') {
    fail(
      CORE_BOOTSTRAP_ERROR.MISSING_EXPORT,
      `core-bootstrap: required core export ${name} is missing or not a function`,
      { exportName: name, scope: 'core', actual: typeof result.value },
    );
  }
  return result.value;
}

function probeCoreContract(exportsObj, providedMask) {
  const abiFn = requireCoreFunction(exportsObj, 'air_core_abi_version');
  const capsFn = requireCoreFunction(exportsObj, 'air_core_capabilities');
  let abiVersion;
  try {
    abiVersion = abiFn.call(exportsObj);
  } catch (error) {
    fail(
      CORE_BOOTSTRAP_ERROR.ABI_PROBE_FAILED,
      `core-bootstrap: air_core_abi_version() threw: ${errorMessage(error)}`,
      { exportName: 'air_core_abi_version', scope: 'core', cause: error },
    );
  }
  if (typeof abiVersion !== 'number' || !Number.isInteger(abiVersion) || abiVersion !== CORE_ABI_VERSION) {
    fail(
      CORE_BOOTSTRAP_ERROR.ABI_VERSION_MISMATCH,
      `core-bootstrap: unsupported unified core ABI version ${describeValue(abiVersion)} (expected ${CORE_ABI_VERSION})`,
      {
        scope: 'core',
        exportName: 'air_core_abi_version',
        expected: CORE_ABI_VERSION,
        actual: abiVersion,
      },
    );
  }
  let rawMask;
  try {
    rawMask = capsFn.call(exportsObj);
  } catch (error) {
    fail(
      CORE_BOOTSTRAP_ERROR.ABI_PROBE_FAILED,
      `core-bootstrap: air_core_capabilities() threw: ${errorMessage(error)}`,
      { exportName: 'air_core_capabilities', scope: 'core', cause: error },
    );
  }
  let probeMask;
  try {
    probeMask = validateCapabilities(rawMask);
  } catch (error) {
    fail(
      CORE_BOOTSTRAP_ERROR.CAPABILITIES_INVALID,
      `core-bootstrap: air_core_capabilities() returned an invalid mask: ${errorMessage(error)}`,
      { capabilities: rawMask, source: 'air_core_capabilities', cause: error },
    );
  }
  if (probeMask !== providedMask) {
    fail(
      CORE_BOOTSTRAP_ERROR.CAPABILITIES_MISMATCH,
      `core-bootstrap: core.capabilities mask ${providedMask} disagrees with air_core_capabilities() mask ${probeMask}`,
      { capabilities: providedMask, probeCapabilities: probeMask },
    );
  }
  return Object.freeze({ abiFn, capsFn });
}

function validateCoreInternal(core) {
  if (core === null || typeof core !== 'object' || Array.isArray(core)) {
    fail(
      CORE_BOOTSTRAP_ERROR.INVALID_CORE,
      `core-bootstrap: loaded core must be an object { exports, memory, capabilities }, got ${describeValue(core)}`,
      {},
    );
  }
  const exportsValue = readCoreField(core, 'exports');
  if (!isObjectLike(exportsValue) || Array.isArray(exportsValue)) {
    fail(
      CORE_BOOTSTRAP_ERROR.INVALID_EXPORTS,
      `core-bootstrap: core.exports must be a wasm exports object, got ${describeValue(exportsValue)}`,
      { reason: 'not-object' },
    );
  }
  const memoryValue = readCoreField(core, 'memory');
  if (memoryValue === undefined || memoryValue === null) {
    fail(CORE_BOOTSTRAP_ERROR.MEMORY_REQUIRED, 'core-bootstrap: core.memory is required', {});
  }
  validateMemoryObject(memoryValue);

  const exportsMemoryRes = readProp(exportsValue, 'memory');
  if (!exportsMemoryRes.ok) {
    fail(
      CORE_BOOTSTRAP_ERROR.INVALID_EXPORTS,
      `core-bootstrap: reading exports.memory threw: ${errorMessage(exportsMemoryRes.error)}`,
      { exportName: 'memory', cause: exportsMemoryRes.error },
    );
  }
  const exportsMemory = exportsMemoryRes.value;
  if (exportsMemory !== undefined && exportsMemory !== null && exportsMemory !== memoryValue) {
    fail(
      CORE_BOOTSTRAP_ERROR.MEMORY_MISMATCH,
      'core-bootstrap: core.memory and core.exports.memory are different objects',
      { reason: 'exports-vs-core' },
    );
  }

  const rawCapabilities = readCoreField(core, 'capabilities');
  let capabilities;
  try {
    capabilities = validateCapabilities(rawCapabilities);
  } catch (error) {
    fail(
      CORE_BOOTSTRAP_ERROR.CAPABILITIES_INVALID,
      `core-bootstrap: core.capabilities is invalid: ${errorMessage(error)}`,
      { capabilities: rawCapabilities, source: 'core.capabilities', cause: error },
    );
  }

  const coreProbes = probeCoreContract(exportsValue, capabilities);
  return { exports: exportsValue, memory: memoryValue, capabilities, coreProbes };
}

function normalizeRequireList(value) {
  if (value === undefined || value === null) return Object.freeze([]);
  let raw;
  if (typeof value === 'string') raw = [value];
  else if (Array.isArray(value)) raw = value.slice();
  else {
    fail(
      CORE_BOOTSTRAP_ERROR.INVALID_OPTIONS,
      `core-bootstrap: options.require must be a namespace name or an array of names, got ${describeValue(value)}`,
      { key: 'require' },
    );
  }
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !isKnownNamespace(item)) {
      fail(
        CORE_BOOTSTRAP_ERROR.UNKNOWN_NAMESPACE,
        `core-bootstrap: options.require contains unknown namespace ${describeValue(item)} (expected one of: ${CORE_NAMESPACES.join(', ')})`,
        { namespace: item },
      );
    }
    if (!out.includes(item)) out.push(item);
  }
  return Object.freeze(out);
}

function normalizeOptions(optionsInput) {
  if (optionsInput === undefined || optionsInput === null) {
    return Object.freeze({ require: Object.freeze([]) });
  }
  if (typeof optionsInput !== 'object' || Array.isArray(optionsInput)) {
    fail(
      CORE_BOOTSTRAP_ERROR.INVALID_OPTIONS,
      `core-bootstrap: options must be a plain object, got ${describeValue(optionsInput)}`,
      {},
    );
  }
  let keys;
  try {
    keys = Object.keys(optionsInput);
  } catch (error) {
    fail(
      CORE_BOOTSTRAP_ERROR.INVALID_OPTIONS,
      `core-bootstrap: options keys could not be enumerated: ${errorMessage(error)}`,
      { cause: error },
    );
  }
  for (const key of keys) {
    if (key !== 'require') {
      fail(
        CORE_BOOTSTRAP_ERROR.INVALID_OPTIONS,
        `core-bootstrap: unknown option ${JSON.stringify(key)} (supported: require)`,
        { key },
      );
    }
  }
  const requireRes = readProp(optionsInput, 'require');
  if (!requireRes.ok) {
    fail(
      CORE_BOOTSTRAP_ERROR.INVALID_OPTIONS,
      `core-bootstrap: reading options.require threw: ${errorMessage(requireRes.error)}`,
      { key: 'require', cause: requireRes.error },
    );
  }
  return Object.freeze({ require: normalizeRequireList(requireRes.value) });
}

function buildNamespaceView(namespace, values, coreProbes, memory) {
  const view = {};
  for (const name of CORE_NAMESPACE_EXPORTS[namespace]) view[name] = values[name];
  view.air_core_abi_version = coreProbes.abiFn;
  view.air_core_capabilities = coreProbes.capsFn;
  view.memory = memory;
  return Object.freeze(view);
}

function validateClaimedNamespace(namespace, exportsObj, coreProbes, memory) {
  const names = CORE_NAMESPACE_EXPORTS[namespace];
  const values = {};
  const missing = [];
  for (const name of names) {
    const result = readProp(exportsObj, name);
    if (!result.ok) {
      fail(
        CORE_BOOTSTRAP_ERROR.INVALID_EXPORTS,
        `core-bootstrap: reading export ${name} for namespace ${namespace} threw: ${errorMessage(result.error)}`,
        { namespace, exportName: name, cause: result.error },
      );
    }
    if (typeof result.value !== 'function') missing.push(name);
    else values[name] = result.value;
  }
  if (missing.length > 0) {
    fail(
      CORE_BOOTSTRAP_ERROR.NAMESPACE_EXPORTS_MISSING,
      `core-bootstrap: namespace ${namespace} capability bit ${CORE_NAMESPACE_CAP[namespace]} is set but required exports are missing or not callable: ${missing.join(', ')}`,
      { namespace, capabilityBit: CORE_NAMESPACE_CAP[namespace], missing },
    );
  }

  const abiVersionExport = CORE_NAMESPACE_ABI_EXPORT[namespace];
  let abiVersionActual = null;
  if (abiVersionExport !== null) {
    let rawVersion;
    try {
      rawVersion = values[abiVersionExport].call(exportsObj);
    } catch (error) {
      fail(
        CORE_BOOTSTRAP_ERROR.NAMESPACE_ABI_PROBE_FAILED,
        `core-bootstrap: ${namespace} ABI probe ${abiVersionExport}() threw: ${errorMessage(error)}`,
        { namespace, exportName: abiVersionExport, cause: error },
      );
    }
    const expected = CORE_NAMESPACE_ABI_VERSION[namespace];
    if (typeof rawVersion !== 'number' || !Number.isInteger(rawVersion) || rawVersion !== expected) {
      fail(
        CORE_BOOTSTRAP_ERROR.NAMESPACE_ABI_VERSION_MISMATCH,
        `core-bootstrap: namespace ${namespace} ABI version ${describeValue(rawVersion)} is unsupported (expected ${expected})`,
        { namespace, exportName: abiVersionExport, expected, actual: rawVersion },
      );
    }
    abiVersionActual = rawVersion;
  }

  const sessionSpec = CORE_NAMESPACE_SESSION[namespace];
  let sessions = null;
  if (sessionSpec) {
    try {
      sessions = createSessionLifecycle({
        namespace: sessionSpec.namespace,
        exports: exportsObj,
        newExport: sessionSpec.newExport,
        freeExport: sessionSpec.freeExport,
      });
    } catch (error) {
      fail(
        CORE_BOOTSTRAP_ERROR.SESSION_INVALID,
        `core-bootstrap: ${namespace} session lifecycle could not be bound: ${errorMessage(error)}`,
        { namespace, cause: error, source: error && error.code },
      );
    }
  }

  return {
    abiVersionActual,
    sessions,
    view: buildNamespaceView(namespace, values, coreProbes, memory),
  };
}

function unavailableDescriptor(namespace) {
  const sessionSpec = CORE_NAMESPACE_SESSION[namespace];
  return Object.freeze({
    namespace,
    prefix: CORE_NAMESPACE_PREFIX[namespace],
    capabilityBit: CORE_NAMESPACE_CAP[namespace],
    requiredExports: CORE_NAMESPACE_EXPORTS[namespace],
    claimed: false,
    available: false,
    reason: 'capability-bit-not-set',
    abiVersion: CORE_NAMESPACE_ABI_VERSION[namespace],
    abiVersionExport: CORE_NAMESPACE_ABI_EXPORT[namespace],
    abiVersionActual: null,
    sessionNamespace: sessionSpec ? sessionSpec.namespace : null,
    sessions: null,
    exports: null,
    binding: null,
  });
}

/**
 * Validate a loaded unified core `{ exports, memory, capabilities }` against
 * the core-level contract (ABI version probe, capability mask self-consistency
 * with `air_core_capabilities()`, shared memory identity). Returns a frozen
 * `{ exports, memory, capabilities }`; throws `CoreBootstrapError`.
 */
export function validateBootstrapCore(core) {
  const validated = validateCoreInternal(core);
  return Object.freeze({
    exports: validated.exports,
    memory: validated.memory,
    capabilities: validated.capabilities,
  });
}

/**
 * Bootstrap binding payloads for a loaded unified core.
 *
 * @param {{ exports: object, memory: object, capabilities: number }} core
 * @param {{ require?: string | string[] }} [options]
 * @returns {Readonly<object>} bootstrap object with per-namespace descriptors
 *   and M113/M114 injection bindings.
 */
export function bootstrapCore(core, options) {
  const opts = normalizeOptions(options);
  const validated = validateCoreInternal(core);
  const exportsObj = validated.exports;
  const memory = validated.memory;
  const mask = validated.capabilities;

  const parts = {};
  for (const namespace of CORE_NAMESPACES) {
    if ((mask & CORE_NAMESPACE_CAP[namespace]) !== 0) {
      parts[namespace] = validateClaimedNamespace(namespace, exportsObj, validated.coreProbes, memory);
    }
  }

  const coreBinding = Object.freeze({ exports: exportsObj, memory, capabilities: mask });
  const layoutBinding = parts.layout ? Object.freeze({ layoutCore: coreBinding }) : null;
  const styleBinding = parts.style
    ? Object.freeze({
      namespace: 'style',
      exports: parts.style.view,
      memory,
      capabilities: mask,
      sessionNamespace: CORE_NAMESPACE_SESSION.style.namespace,
      sessions: parts.style.sessions,
    })
    : null;
  const renderBinding = parts.render ? Object.freeze({ core: coreBinding }) : null;
  const runtimeBinding = parts.render ? Object.freeze({ unifiedCore: coreBinding }) : null;
  const fontBinding = parts.font
    ? Object.freeze({
      namespace: 'font',
      exports: parts.font.view,
      memory,
      capabilities: mask,
      sessionNamespace: null,
      sessions: null,
    })
    : null;

  const descriptors = {};
  for (const namespace of CORE_NAMESPACES) {
    const part = parts[namespace];
    if (!part) {
      descriptors[namespace] = unavailableDescriptor(namespace);
      continue;
    }
    let binding = null;
    if (namespace === 'layout') binding = layoutBinding;
    else if (namespace === 'style') binding = styleBinding;
    else if (namespace === 'render') binding = renderBinding;
    else binding = fontBinding;
    descriptors[namespace] = Object.freeze({
      namespace,
      prefix: CORE_NAMESPACE_PREFIX[namespace],
      capabilityBit: CORE_NAMESPACE_CAP[namespace],
      requiredExports: CORE_NAMESPACE_EXPORTS[namespace],
      claimed: true,
      available: true,
      reason: null,
      abiVersion: CORE_NAMESPACE_ABI_VERSION[namespace],
      abiVersionExport: CORE_NAMESPACE_ABI_EXPORT[namespace],
      abiVersionActual: part.abiVersionActual,
      sessionNamespace: CORE_NAMESPACE_SESSION[namespace] ? CORE_NAMESPACE_SESSION[namespace].namespace : null,
      sessions: part.sessions,
      exports: part.view,
      binding,
    });
  }
  const namespaces = Object.freeze(descriptors);
  const bindings = Object.freeze({
    layout: layoutBinding,
    style: styleBinding,
    renderPlan: renderBinding,
    runtime: runtimeBinding,
    font: fontBinding,
  });

  for (const namespace of opts.require) {
    const descriptor = namespaces[namespace];
    if (!descriptor.available) {
      fail(
        CORE_BOOTSTRAP_ERROR.CAPABILITY_MISSING,
        `core-bootstrap: namespace ${namespace} is required but capabilities mask ${mask} does not advertise bit ${descriptor.capabilityBit}`,
        { namespace, capabilityBit: descriptor.capabilityBit, capabilities: mask },
      );
    }
  }

  // Non-allocating metadata only: the Rust-owned CoreArena is canonical, so
  // JS never bump-allocates over core.memory (offset 0 / __heap_base). The
  // canonical layout constants come from ./core-arena-layout.mjs.
  const rustOwnedArena = buildRustOwnedArenaMetadata(memory);
  const arena = rustOwnedArena;

  const capabilitiesInfo = describeCapabilities(mask);
  const namespaceKeys = CORE_NAMESPACES.slice();

  const bootstrap = {
    schema: CORE_BOOTSTRAP_SCHEMA,
    abiVersion: CORE_ABI_VERSION,
    exports: exportsObj,
    memory,
    capabilities: mask,
    capabilitiesInfo,
    arena,
    rustOwnedArena,
    namespaces,
    bindings,
    canUse(namespace) {
      return typeof namespace === 'string' && OWN.call(CORE_NAMESPACE_CAP, namespace)
        && (mask & CORE_NAMESPACE_CAP[namespace]) !== 0;
    },
    isAvailable(namespace) {
      return typeof namespace === 'string' && OWN.call(CORE_NAMESPACE_CAP, namespace)
        && namespaces[namespace].available;
    },
    requireBinding(namespace) {
      if (typeof namespace !== 'string' || !OWN.call(CORE_NAMESPACE_CAP, namespace)) {
        fail(
          CORE_BOOTSTRAP_ERROR.UNKNOWN_NAMESPACE,
          `core-bootstrap: unknown namespace ${describeValue(namespace)} (expected one of: ${namespaceKeys.join(', ')})`,
          { namespace },
        );
      }
      const descriptor = namespaces[namespace];
      if (!descriptor.binding) {
        fail(
          CORE_BOOTSTRAP_ERROR.BINDING_UNAVAILABLE,
          `core-bootstrap: namespace ${namespace} has no binding (capabilities mask ${mask} lacks bit ${descriptor.capabilityBit})`,
          { namespace, capabilityBit: descriptor.capabilityBit, capabilities: mask },
        );
      }
      return descriptor.binding;
    },
    describe() {
      const summary = {};
      for (const namespace of namespaceKeys) {
        const descriptor = namespaces[namespace];
        summary[namespace] = Object.freeze({
          claimed: descriptor.claimed,
          available: descriptor.available,
          capabilityBit: descriptor.capabilityBit,
          abiVersion: descriptor.abiVersion,
          abiVersionActual: descriptor.abiVersionActual,
          sessionNamespace: descriptor.sessionNamespace,
        });
      }
      return Object.freeze({
        schema: CORE_BOOTSTRAP_SCHEMA,
        abiVersion: CORE_ABI_VERSION,
        capabilities: mask,
        capabilitiesInfo,
        namespaces: Object.freeze(summary),
        bindings: Object.freeze({
          layout: Boolean(layoutBinding),
          style: Boolean(styleBinding),
          renderPlan: Boolean(renderBinding),
          runtime: Boolean(runtimeBinding),
          font: Boolean(fontBinding),
        }),
      });
    },
  };
  return Object.freeze(bootstrap);
}

export default bootstrapCore;
