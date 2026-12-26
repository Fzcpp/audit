/**
 * Virtual document / window / platform helpers for air-web-boot (pure JS, no host globals).
 *
 * - `createFrameQueue()`: pending frame callback map used as the requestFrame/cancelFrame sink
 *   for the virtual webhost platform. Boot drains it once per tick before upload + assembly
 *   render, so game requestAnimationFrame callbacks and webhost timer pumps run first.
 * - `createBootPlatform(hostOrAccessor, queue)`: delegates the 13-method AirHostPlatform contract
 *   to the injected host (or a `() => host` accessor so a recreated owned host is picked up
 *   live) while routing requestFrame/cancelFrame into the boot queue.
 * - `normalizeViewportInput`, `resolveInitialViewport`, `readPlatformViewport`: viewport parsing.
 * - `createFrameLoop(host, deps, onTick)`: raw host rAF loop used by boot.start(); the host's
 *   own requestFrame is used for the loop so draining the boot queue never recurses into it.
 */

export const DEFAULT_BOOT_VIEWPORT = Object.freeze({ width: 800, height: 600, dpr: 1 });

export const PLATFORM_METHOD_NAMES = Object.freeze([
  'getScreenCanvas',
  'getWebGL2Context',
  'getViewport',
  'now',
  'requestFrame',
  'cancelFrame',
  'loadFont',
  'rasterizeGlyph',
  'decodeImage',
  'fetchBytes',
  'onInput',
  'onResize',
  'createDocumentShim',
]);

export function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

export function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Normalize a viewport-like value (`{width,height,dpr}`, `{innerWidth,innerHeight,devicePixelRatio}`)
 * to positive finite numbers. Returns null when the input itself is unusable.
 */
export function normalizeViewportInput(raw) {
  if (!isObjectLike(raw)) return null;
  const wRaw = raw.width !== undefined ? raw.width : raw.innerWidth;
  const hRaw = raw.height !== undefined ? raw.height : raw.innerHeight;
  const dprRaw = raw.dpr !== undefined
    ? raw.dpr
    : (raw.devicePixelRatio !== undefined ? raw.devicePixelRatio : 1);
  const width = Number(wRaw);
  const height = Number(hRaw);
  const dpr = Number(dprRaw);
  if (!Number.isFinite(width) || width <= 0) return null;
  if (!Number.isFinite(height) || height <= 0) return null;
  if (!Number.isFinite(dpr) || dpr <= 0) return null;
  return { width, height, dpr };
}

/** Read the host platform viewport, falling back to `fallback` (default 800x600 dpr 1). */
export function readPlatformViewport(host, fallback = DEFAULT_BOOT_VIEWPORT) {
  const base = normalizeViewportInput(fallback) || { ...DEFAULT_BOOT_VIEWPORT };
  if (host && typeof host.getViewport === 'function') {
    try {
      const parsed = normalizeViewportInput(host.getViewport());
      if (parsed) return parsed;
    } catch {
      // Fall through to the cached fallback viewport.
    }
  }
  return base;
}

/**
 * Resolve the boot viewport from an explicit option (object, function or `{width,height,dpr}`),
 * the host platform viewport, or the default.
 */
export function resolveInitialViewport(viewportOption, host) {
  if (typeof viewportOption === 'function') {
    let value;
    try {
      value = viewportOption();
    } catch (err) {
      return { ok: false, reason: `viewport function threw: ${err && err.message ? err.message : String(err)}` };
    }
    const parsed = normalizeViewportInput(value);
    if (!parsed) return { ok: false, reason: 'viewport function returned an invalid viewport' };
    return { ok: true, viewport: parsed };
  }
  if (viewportOption !== undefined && viewportOption !== null) {
    const parsed = normalizeViewportInput(viewportOption);
    if (!parsed) return { ok: false, reason: 'viewport must have positive width/height and dpr' };
    return { ok: true, viewport: parsed };
  }
  const live = readPlatformViewport(host, DEFAULT_BOOT_VIEWPORT);
  if (!live || live.width <= 0 || live.height <= 0) {
    return { ok: true, viewport: { ...DEFAULT_BOOT_VIEWPORT } };
  }
  return { ok: true, viewport: live };
}

/**
 * Queue of pending requestFrame callbacks (in registration order). `drain` snapshots and clears
 * before invoking so callbacks that re-register run on the next tick rather than recursively.
 */
export function createFrameQueue() {
  let nextId = 1;
  const pending = new Map();
  let added = 0;
  let cancelled = 0;
  let drained = 0;
  let invoked = 0;
  let callbackErrors = 0;

  function add(cb) {
    if (typeof cb !== 'function') throw new TypeError('requestFrame requires a callback function');
    const id = nextId;
    nextId += 1;
    pending.set(id, cb);
    added += 1;
    return id;
  }

  function cancel(id) {
    if (pending.delete(id)) {
      cancelled += 1;
      return true;
    }
    return false;
  }

  function drain(timestamp) {
    if (pending.size === 0) return { drained: 0, invoked: 0, errors: 0 };
    const entries = Array.from(pending.entries());
    pending.clear();
    drained += 1;
    let count = 0;
    let errors = 0;
    for (const [, cb] of entries) {
      count += 1;
      invoked += 1;
      try {
        cb(timestamp);
      } catch {
        errors += 1;
        callbackErrors += 1;
      }
    }
    return { drained: count, invoked: count, errors };
  }

  function clear() {
    pending.clear();
  }

  return {
    add,
    cancel,
    drain,
    clear,
    size: () => pending.size,
    getStats() {
      return { added, cancelled, drained, invoked, callbackErrors, pending: pending.size };
    },
  };
}

/**
 * Boot platform wrapper over the injected host (or a host accessor function, so an
 * owned host recreated for WebGL2 context attributes is picked up live). Request frame
 * callbacks are queued into the supplied frame queue so the boot render pass controls
 * their ordering.
 */
export function createBootPlatform(hostOrAccessor, queue) {
  const getHost = typeof hostOrAccessor === 'function' ? hostOrAccessor : () => hostOrAccessor;
  const platform = {};
  for (const name of PLATFORM_METHOD_NAMES) {
    if (name === 'requestFrame' || name === 'cancelFrame') continue;
    const probe = getHost();
    if (probe && typeof probe[name] === 'function') {
      platform[name] = (...args) => {
        const activeHost = getHost();
        if (!activeHost || typeof activeHost[name] !== 'function') {
          throw new Error(`air-web-boot: host platform missing ${name}()`);
        }
        return activeHost[name](...args);
      };
    }
  }
  platform.requestFrame = (cb) => queue.add(cb);
  platform.cancelFrame = (id) => queue.cancel(id);
  const hostProbe = getHost();
  if (hostProbe && typeof hostProbe.publishDiagnostics === 'function') {
    platform.publishDiagnostics = (snapshot) => {
      const activeHost = getHost();
      return activeHost && typeof activeHost.publishDiagnostics === 'function'
        ? activeHost.publishDiagnostics(snapshot) : snapshot;
    };
  }
  if (hostProbe && typeof hostProbe.readDiagnostics === 'function') {
    platform.readDiagnostics = () => {
      const activeHost = getHost();
      return activeHost && typeof activeHost.readDiagnostics === 'function'
        ? activeHost.readDiagnostics() : null;
    };
  }
  return platform;
}

/**
 * Frame loop driver over the raw host rAF (or injected deps.requestFrame/cancelFrame).
 * `start(tick)` requests frames until `stop()`. A throwing tick does not break the loop
 * (the error is forwarded to `onError`).
 */
export function createFrameLoop(host, deps, onTick, onError) {
  const request = deps && typeof deps.requestFrame === 'function'
    ? (cb) => deps.requestFrame(cb)
    : ((cb) => {
      if (!host || typeof host.requestFrame !== 'function') {
        throw new Error('host.requestFrame is unavailable');
      }
      return host.requestFrame(cb);
    });
  const cancel = deps && typeof deps.cancelFrame === 'function'
    ? (handle) => deps.cancelFrame(handle)
    : ((handle) => {
      if (host && typeof host.cancelFrame === 'function') host.cancelFrame(handle);
    });

  let active = false;
  let handle = null;
  let generation = 0;
  let ticks = 0;
  let errors = 0;

  function schedule() {
    if (!active) return;
    const gen = generation;
    let fired = false;
    const callback = (timestamp) => {
      fired = true;
      if (!active || gen !== generation) return;
      handle = null;
      ticks += 1;
      try {
        onTick(timestamp);
      } catch (err) {
        errors += 1;
        if (typeof onError === 'function') {
          try { onError(err); } catch { /* ignore error reporter failures */ }
        }
      }
      if (active && gen === generation) schedule();
    };
    let requested;
    try {
      requested = request(callback);
    } catch (err) {
      if (fired) return;
      throw err;
    }
    if (!fired) handle = requested === undefined ? null : requested;
  }

  function start() {
    if (active) return false;
    active = true;
    generation += 1;
    try {
      schedule();
    } catch (err) {
      active = false;
      generation += 1;
      throw err;
    }
    return true;
  }

  function stop() {
    if (!active) return false;
    active = false;
    generation += 1;
    const pending = handle;
    handle = null;
    if (pending !== null) {
      try { cancel(pending); } catch { /* ignore cancel failures */ }
    }
    return true;
  }

  return {
    start,
    stop,
    isActive: () => active,
    getStats() {
      return { active, ticks, errors };
    },
  };
}
