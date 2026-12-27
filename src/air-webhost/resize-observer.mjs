/**
 * Virtual-element-safe ResizeObserver for the virtual window (M787).
 *
 * Real webhost never exposed `win.ResizeObserver`, so a game doing
 * `new ResizeObserver(...).observe(app)` at top level (fruit-ninja) crashed
 * with "not a constructor" during production boot. This shim:
 *   - native elements forward to an injected (or env-provided) native
 *     ResizeObserver with the caller's callback, entries passing through
 *     untouched, and a native `observe` rejection falls back to virtual;
 *   - virtual (air-vnode) elements subscribe virtually: one asynchronous
 *     initial entry from the element's current rect, then the host-driven
 *     size check (host viewport resize and dispose) reports changes;
 *   - `unobserve`/`disconnect` are safe no-ops for unknown targets.
 * The class is created per host so dispose() disconnects every observer.
 */

const MAX_VIRTUAL_TARGETS = 64;

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function rectOf(target) {
  let width = 0;
  let height = 0;
  let left = 0;
  let top = 0;
  try {
    if (target && typeof target.getBoundingClientRect === 'function') {
      const rect = target.getBoundingClientRect();
      if (rect && typeof rect === 'object') {
        left = Number(rect.left) || 0;
        top = Number(rect.top) || 0;
        width = Number(rect.width) || 0;
        height = Number(rect.height) || 0;
      }
    }
  } catch { /* keep zero rect */ }
  if (!(width > 0) || !(height > 0)) {
    try {
      const cw = Number(target && target.clientWidth) || 0;
      const ch = Number(target && target.clientHeight) || 0;
      if (cw > 0) width = cw;
      if (ch > 0) height = ch;
    } catch { /* ignore unavailable client size */ }
  }
  if (!Number.isFinite(width) || width < 0) width = 0;
  if (!Number.isFinite(height) || height < 0) height = 0;
  if (!Number.isFinite(left)) left = 0;
  if (!Number.isFinite(top)) top = 0;
  return { width, height, left, top };
}

function virtualEntry(target, size) {
  const contentRect = {
    x: size.left,
    y: size.top,
    top: size.top,
    left: size.left,
    right: size.left + size.width,
    bottom: size.top + size.height,
    width: size.width,
    height: size.height,
  };
  const box = [{ inlineSize: size.width, blockSize: size.height }];
  return {
    target,
    contentRect,
    contentBoxSize: box,
    borderBoxSize: [{ inlineSize: size.width, blockSize: size.height }],
    devicePixelContentBoxSize: box,
  };
}

export function createResizeObserverService(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const nativeCtor = typeof opts.nativeCtor === 'function' ? opts.nativeCtor : null;
  const scheduleMicrotask = typeof opts.scheduleMicrotask === 'function' ? opts.scheduleMicrotask
    : (fn) => { Promise.resolve().then(() => fn()); };
  const reportError = typeof opts.onCallbackError === 'function' ? opts.onCallbackError : null;
  const isDisposed = typeof opts.isDisposed === 'function' ? opts.isDisposed : () => false;
  const doc = opts.doc && typeof opts.doc === 'object' ? opts.doc : null;

  const active = new Set();
  let disposed = false;

  function isHostDisposed() {
    if (disposed) return true;
    try { return Boolean(isDisposed()); } catch { return false; }
  }

  function isNativeElement(target) {
    if (!isObjectLike(target) || !nativeCtor) return false;
    // An element owned by this host's virtual document is virtual by
    // definition. Any other object with an Element shape is attempted
    // natively first and falls back to virtual on a native rejection.
    try {
      if (doc && target.ownerDocument === doc) return false;
    } catch { /* continue with shape probes */ }
    return typeof target.nodeType === 'number'
      && typeof target.getBoundingClientRect === 'function'
      && !('__isVirtualElementForResizeObserver' in target);
  }

  class AirResizeObserver {
    constructor(callback) {
      if (typeof callback !== 'function') {
        throw new TypeError("Failed to construct 'ResizeObserver': parameter 1 is not of type 'Function'.");
      }
      this._callback = callback;
      this._native = null;
      this._nativeTargets = new Set();
      this._virtualTargets = new Map();
      this._virtualOverflow = new Set();
      this._disconnected = false;
      active.add(this);
    }

    _deliver(entries) {
      if (this._disconnected || isHostDisposed()) return;
      try {
        this._callback(entries, this);
      } catch (err) {
        if (reportError) {
          try { reportError(err, this); } catch { /* ignore reporter failures */ }
        }
      }
    }

    _ensureNative() {
      if (this._native || !nativeCtor) return this._native;
      this._native = new nativeCtor((entries) => {
        if (this._disconnected) return;
        this._deliver(entries);
      });
      return this._native;
    }

    _scheduleInitial(target) {
      scheduleMicrotask(() => {
        if (this._disconnected || isHostDisposed()) return;
        const last = this._virtualTargets.get(target);
        if (!last) return;
        const size = rectOf(target);
        last.width = size.width;
        last.height = size.height;
        last.left = size.left;
        last.top = size.top;
        if (!last.pending) return;
        last.pending = false;
        this._deliver([virtualEntry(target, size)]);
      });
    }

    _subscribeVirtual(target) {
      if (this._virtualTargets.has(target) || this._virtualOverflow.has(target)) return;
      if (this._virtualTargets.size >= MAX_VIRTUAL_TARGETS) {
        this._virtualOverflow.add(target);
        return;
      }
      const size = rectOf(target);
      this._virtualTargets.set(target, { ...size, pending: true });
      this._scheduleInitial(target);
    }

    observe(target, observeOptions) {
      if (!isObjectLike(target)) {
        throw new TypeError("Failed to execute 'observe' on 'ResizeObserver': parameter 1 is not of type 'Element'.");
      }
      if (isHostDisposed()) return;
      this._disconnected = false;
      active.add(this);
      if (this._nativeTargets.has(target) || this._virtualTargets.has(target) || this._virtualOverflow.has(target)) {
        return;
      }
      if (nativeCtor && isNativeElement(target)) {
        try {
          const native = this._ensureNative();
          native.observe(target, observeOptions);
          this._nativeTargets.add(target);
          return;
        } catch { /* rejected native-looking target: subscribe virtually */ }
      }
      this._subscribeVirtual(target);
    }

    unobserve(target) {
      if (this._nativeTargets.has(target)) {
        this._nativeTargets.delete(target);
        if (this._native && typeof this._native.unobserve === 'function') {
          try { this._native.unobserve(target); } catch { /* best-effort */ }
        }
        if (this._nativeTargets.size === 0 && this._native) {
          try { this._native.disconnect(); } catch { /* best-effort */ }
          this._native = null;
        }
        return;
      }
      this._virtualTargets.delete(target);
      this._virtualOverflow.delete(target);
    }

    disconnect() {
      this._disconnected = true;
      this._nativeTargets.clear();
      this._virtualTargets.clear();
      this._virtualOverflow.clear();
      if (this._native) {
        try { this._native.disconnect(); } catch { /* best-effort */ }
        this._native = null;
      }
      active.delete(this);
    }

    _checkSizes() {
      if (this._disconnected || isHostDisposed()) return;
      if (this._virtualTargets.size === 0) return;
      const changed = [];
      for (const [target, last] of this._virtualTargets) {
        const size = rectOf(target);
        if (size.width !== last.width || size.height !== last.height) {
          last.width = size.width;
          last.height = size.height;
          last.left = size.left;
          last.top = size.top;
          last.pending = false;
          changed.push(virtualEntry(target, size));
        }
      }
      if (changed.length > 0) this._deliver(changed);
    }
  }

  try {
    Object.defineProperty(AirResizeObserver, 'name', { value: 'ResizeObserver', configurable: true });
  } catch { /* keep default class name */ }

  function checkSizes() {
    if (disposed || isHostDisposed()) return;
    for (const observer of [...active]) {
      try { observer._checkSizes(); } catch { /* one broken observer must not block others */ }
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const observer of [...active]) {
      try { observer.disconnect(); } catch { /* ignore */ }
    }
    active.clear();
  }

  return {
    ResizeObserver: AirResizeObserver,
    checkSizes,
    dispose,
  };
}
