/**
 * JS session lifecycle wrapper for the unified air kernel core.
 *
 * The Rust kernels allocate sessions behind a `*_session_new` / `*_session_free`
 * export pair (e.g. `air_layout_session_new`/`air_layout_session_free`,
 * `air_render_session_new`/`air_render_session_free`). Those exports are
 * deliberately tolerant in Rust: `session_free(0)` and freeing an unknown
 * handle are silent no-ops, so a JS double-free or use-after-free bug is
 * invisible at the ABI boundary. This module puts a fail-closed JS layer in
 * front of an injected exports object:
 *
 *   - `allocate()` calls the core `new` export and wraps the returned u32
 *     handle in an opaque, frozen JS handle object. A `0` return (allocation
 *     failure) throws instead of leaking a bogus handle.
 *   - Handles are generation-tagged: every allocation on a registry gets a
 *     fresh monotonically increasing generation, so a stale handle object can
 *     never alias a later session that happens to reuse the same u32 slot.
 *   - Reference counting: `retain()` / `release()` let several owners share
 *     one session; the core `free` export fires exactly once, when the count
 *     reaches zero. Releasing past zero is a double-free error, not a no-op.
 *   - `use(handle)` validates a handle before the caller issues core calls
 *     and returns the live u32 core handle; unknown, foreign, or freed
 *     handles throw (`UNKNOWN_HANDLE` / `USE_AFTER_FREE` / `DOUBLE_FREE` /
 *     `HANDLE_FOREIGN`).
 *   - Leak guard: `assertNoLeaks()` / `disposeAll()` fail closed while any
 *     session is still live; `stats()` exposes live counts for diagnostics.
 *
 * The exports object is injected (never imported), so the same wrapper works
 * against any kernel namespace and against plain mocks in tests. Pure JS: no
 * `node:` imports, no host globals beyond `Object`/`Error`/`Set`/`Map`.
 *
 * Handle identity: handles are frozen plain objects carrying
 * `{ namespace, generation, coreHandle }` plus a non-enumerable symbol brand.
 * The brand + registry membership make forged look-alike objects fail closed
 * as unknown handles. `coreHandle` is exposed for the caller to pass to other
 * core exports; it is only meaningful while `use()` accepts the handle.
 */

export const SESSION_LIFECYCLE_ERROR = Object.freeze({
  INVALID_OPTIONS: 'AIR_KERNEL_SESSION_INVALID_OPTIONS',
  EXPORTS_REQUIRED: 'AIR_KERNEL_SESSION_EXPORTS_REQUIRED',
  EXPORT_MISSING: 'AIR_KERNEL_SESSION_EXPORT_MISSING',
  ALLOCATE_FAILED: 'AIR_KERNEL_SESSION_ALLOCATE_FAILED',
  UNKNOWN_HANDLE: 'AIR_KERNEL_SESSION_UNKNOWN_HANDLE',
  HANDLE_FOREIGN: 'AIR_KERNEL_SESSION_HANDLE_FOREIGN',
  USE_AFTER_FREE: 'AIR_KERNEL_SESSION_USE_AFTER_FREE',
  DOUBLE_FREE: 'AIR_KERNEL_SESSION_DOUBLE_FREE',
  LEAK: 'AIR_KERNEL_SESSION_LEAK',
  DISPOSED: 'AIR_KERNEL_SESSION_DISPOSED',
});

export class AirKernelSessionError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'AirKernelSessionError';
    this.code = code;
    this.errorCode = code;
    if (details && typeof details === 'object') {
      this.details = details;
      if (details.cause !== undefined) this.cause = details.cause;
    }
  }
}

export function airKernelSessionError(code, message, details = undefined) {
  return new AirKernelSessionError(code, message, details);
}

const HANDLE_BRAND = Symbol('airKernelSessionHandle');

function fail(code, message, details) {
  throw new AirKernelSessionError(code, message, details);
}

function isHandleLike(value) {
  return value !== null
    && typeof value === 'object'
    && value[HANDLE_BRAND] === true;
}

/**
 * Create a lifecycle registry bound to one kernel namespace.
 *
 * @param {object} options
 * @param {string} options.namespace - logical namespace name recorded on
 *   every handle/error and used to resolve default export names.
 * @param {object} options.exports - injected core exports object.
 * @param {string} [options.newExport] - allocation export name
 *   (default: `${namespace}_session_new`); must return a non-zero u32.
 * @param {string} [options.freeExport] - release export name
 *   (default: `${namespace}_session_free`); called exactly once per session.
 * @param {number} [options.maxLive] - optional positive cap on live sessions;
 *   allocating past the cap throws `LEAK` instead of growing unbounded.
 * @param {boolean} [options.strict] - when true (default), `releaseAll()` /
 *   `dispose()` fail closed on leaked sessions; when false they force-free.
 */
export function createSessionLifecycle(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    fail(SESSION_LIFECYCLE_ERROR.INVALID_OPTIONS, 'session-lifecycle: options must be an object');
  }
  const namespace = typeof options.namespace === 'string' && options.namespace.length > 0
    ? options.namespace
    : null;
  if (namespace === null) {
    fail(SESSION_LIFECYCLE_ERROR.INVALID_OPTIONS, 'session-lifecycle: options.namespace (non-empty string) is required');
  }
  const coreExports = options.exports;
  if (coreExports === null || typeof coreExports !== 'object') {
    fail(SESSION_LIFECYCLE_ERROR.EXPORTS_REQUIRED, `session-lifecycle(${namespace}): injected core exports object is required`);
  }
  const newExport = typeof options.newExport === 'string' && options.newExport.length > 0
    ? options.newExport
    : `${namespace}_session_new`;
  const freeExport = typeof options.freeExport === 'string' && options.freeExport.length > 0
    ? options.freeExport
    : `${namespace}_session_free`;
  if (typeof coreExports[newExport] !== 'function') {
    fail(SESSION_LIFECYCLE_ERROR.EXPORT_MISSING, `session-lifecycle(${namespace}): core export ${newExport} is missing or not a function`, { exportName: newExport });
  }
  if (typeof coreExports[freeExport] !== 'function') {
    fail(SESSION_LIFECYCLE_ERROR.EXPORT_MISSING, `session-lifecycle(${namespace}): core export ${freeExport} is missing or not a function`, { exportName: freeExport });
  }
  let maxLive = Infinity;
  if (options.maxLive !== undefined) {
    if (!Number.isInteger(options.maxLive) || options.maxLive < 1) {
      fail(SESSION_LIFECYCLE_ERROR.INVALID_OPTIONS, 'session-lifecycle: options.maxLive must be a positive integer when given');
    }
    maxLive = options.maxLive;
  }
  const strict = options.strict !== false;

  // Live entries keyed by handle object identity. Freed handles are removed;
  // a WeakMap-free Map is used so assertNoLeaks can enumerate deterministically
  // in allocation order (insertion order).
  const live = new Map();
  // Generations of handles already freed through this registry, kept so a
  // second release/use of the *same* handle object reports DOUBLE_FREE /
  // USE_AFTER_FREE instead of UNKNOWN_HANDLE. Bounded by the number of frees
  // the caller performs; handles are tiny frozen numbers.
  const freedGenerations = new Set();
  let nextGeneration = 1;
  let disposed = false;
  let totalAllocated = 0;
  let totalFreed = 0;

  function describeHandle(handle) {
    if (isHandleLike(handle)) {
      return { namespace: handle.namespace, generation: handle.generation, coreHandle: handle.coreHandle };
    }
    return { namespace: null, generation: null, coreHandle: null };
  }

  function resolveLive(handle, action) {
    if (disposed) {
      fail(SESSION_LIFECYCLE_ERROR.DISPOSED, `session-lifecycle(${namespace}): registry is disposed; cannot ${action}`, describeHandle(handle));
    }
    if (!isHandleLike(handle)) {
      fail(SESSION_LIFECYCLE_ERROR.UNKNOWN_HANDLE, `session-lifecycle(${namespace}): unknown session handle passed to ${action}`, describeHandle(handle));
    }
    if (handle.namespace !== namespace) {
      fail(SESSION_LIFECYCLE_ERROR.HANDLE_FOREIGN, `session-lifecycle(${namespace}): handle belongs to namespace ${handle.namespace}; cannot ${action}`, describeHandle(handle));
    }
    const entry = live.get(handle);
    if (entry === undefined) {
      if (freedGenerations.has(handle.generation)) {
        fail(
          action === 'release' || action === 'free'
            ? SESSION_LIFECYCLE_ERROR.DOUBLE_FREE
            : SESSION_LIFECYCLE_ERROR.USE_AFTER_FREE,
          `session-lifecycle(${namespace}): session generation ${handle.generation} was already freed (core handle ${handle.coreHandle})`,
          describeHandle(handle),
        );
      }
      fail(SESSION_LIFECYCLE_ERROR.UNKNOWN_HANDLE, `session-lifecycle(${namespace}): handle generation ${handle.generation} is not registered here`, describeHandle(handle));
    }
    return entry;
  }

  function callCoreFree(coreHandle) {
    // The Rust free exports tolerate unknown handles, but this wrapper has
    // already validated the handle, so a throw here is a real core fault:
    // propagate it unchanged (fail-closed) rather than swallowing.
    coreExports[freeExport](coreHandle >>> 0);
  }

  function finalizeFree(entry) {
    live.delete(entry.handle);
    freedGenerations.add(entry.handle.generation);
    totalFreed += 1;
    callCoreFree(entry.handle.coreHandle);
  }

  function allocate() {
    if (disposed) {
      fail(SESSION_LIFECYCLE_ERROR.DISPOSED, `session-lifecycle(${namespace}): registry is disposed; cannot allocate`);
    }
    if (live.size >= maxLive) {
      fail(SESSION_LIFECYCLE_ERROR.LEAK, `session-lifecycle(${namespace}): live session cap ${maxLive} reached; refusing to allocate (possible leak)`, { live: live.size, maxLive });
    }
    let coreHandle;
    try {
      coreHandle = coreExports[newExport]() >>> 0;
    } catch (cause) {
      fail(SESSION_LIFECYCLE_ERROR.ALLOCATE_FAILED, `session-lifecycle(${namespace}): core export ${newExport} threw during allocation`, { cause: cause instanceof Error ? cause.message : String(cause), cause });
    }
    if (coreHandle === 0) {
      fail(SESSION_LIFECYCLE_ERROR.ALLOCATE_FAILED, `session-lifecycle(${namespace}): core export ${newExport} returned 0 (allocation failed)`);
    }
    const generation = nextGeneration;
    nextGeneration += 1;
    const handle = Object.create(null);
    Object.defineProperty(handle, HANDLE_BRAND, { value: true, enumerable: false });
    handle.namespace = namespace;
    handle.generation = generation;
    handle.coreHandle = coreHandle;
    Object.freeze(handle);
    live.set(handle, { handle, refCount: 1 });
    totalAllocated += 1;
    return handle;
  }

  function retain(handle) {
    const entry = resolveLive(handle, 'retain');
    entry.refCount += 1;
    return handle;
  }

  function release(handle) {
    const entry = resolveLive(handle, 'release');
    entry.refCount -= 1;
    if (entry.refCount > 0) return false;
    finalizeFree(entry);
    return true;
  }

  function use(handle) {
    const entry = resolveLive(handle, 'use');
    return entry.handle.coreHandle >>> 0;
  }

  function refCount(handle) {
    return resolveLive(handle, 'refCount').refCount;
  }

  function isLive(handle) {
    return isHandleLike(handle) && handle.namespace === namespace && live.has(handle);
  }

  function liveHandles() {
    return [...live.keys()];
  }

  function stats() {
    let liveRefs = 0;
    for (const entry of live.values()) liveRefs += entry.refCount;
    return Object.freeze({
      namespace,
      live: live.size,
      liveRefs,
      totalAllocated,
      totalFreed,
      nextGeneration,
      disposed,
      maxLive: maxLive === Infinity ? null : maxLive,
    });
  }

  function assertNoLeaks() {
    if (live.size === 0) return stats();
    const leaked = liveHandles().map((h) => ({ generation: h.generation, coreHandle: h.coreHandle }));
    fail(SESSION_LIFECYCLE_ERROR.LEAK, `session-lifecycle(${namespace}): ${live.size} session(s) still live: ${leaked.map((l) => `gen=${l.generation}/core=${l.coreHandle}`).join(', ')}`, { leaked });
  }

  function releaseAll() {
    // Snapshot first: finalizeFree mutates `live` during iteration.
    const entries = [...live.values()];
    if (strict && entries.length > 0) {
      assertNoLeaks(); // throws LEAK with the leaked list; unreachable past this line
    }
    for (const entry of entries) {
      entry.refCount = 0;
      finalizeFree(entry);
    }
    return stats();
  }

  function dispose() {
    if (disposed) return stats();
    if (strict) assertNoLeaks(); // throws while live; registry stays usable
    else releaseAll();
    disposed = true;
    return stats();
  }

  return Object.freeze({
    namespace,
    allocate,
    retain,
    release,
    use,
    refCount,
    isLive,
    liveHandles,
    assertNoLeaks,
    releaseAll,
    dispose,
    stats,
  });
}

export default createSessionLifecycle;
