/**
 * Virtual-element-safe ResizeObserver for the virtual window (M787).
 *
 * Real webhost never exposed `win.ResizeObserver`, so a game doing
 * `new ResizeObserver(...).observe(app)` at top level (fruit-ninja) crashed
 * with "not a constructor" during production boot. This shim:
 *   - native elements forward to an injected (or env-provided) native
 *     ResizeObserver with the caller's callback (entries pass through
 *     `_deliver`, so callback errors are routed to `onCallbackError` when
 *     provided, otherwise rethrown), and a native `observe` rejection cleans
 *     up partial registration and throws fail-closed with no virtual fallback;
 *   - virtual (air-vnode) elements subscribe virtually: one asynchronous
 *     initial entry from the element's current rect (even at 0x0 — the
 *     initial observation always fires), then the host-driven size check
 *     (host resize) reports changes synchronously into the callback
 *     (delivery is immediate, as entries pass through `_deliver`; a throwing
 *     callback is routed to `onCallbackError` when provided, otherwise
 *     rethrown so failures never pass silently);
 *   - `unobserve`/`disconnect` are safe no-ops for unknown targets.
 * `options.getDevicePixelRatio(target)` sizes `devicePixelContentBoxSize`
 * (defaults to the native content size when no getter is supplied).
 * The class is created per host so dispose() disconnects every observer.
 *
 * M1011 hardening (spec-aligned virtual delivery):
 *   - the injected layout rect is authoritative: a zero axis from
 *     `getBoundingClientRect` is a real size and is never backfilled from
 *     `clientWidth`/`clientHeight` (backfill only when no rect exists), so
 *     a stale pre-layout client size cannot resurrect a phantom box;
 *   - when computed style is reachable through the target's view, entries
 *     subtract padding/border: `contentRect`/`contentBoxSize` report the
 *     content box and `borderBoxSize` the border box (with no style
 *     surface both equal the rect size, as before);
 *   - `observe(target, { box })` selects which box gates notifications
 *     (`content-box` default, `border-box`, or
 *     `device-pixel-content-box`); entries still carry every size, and an
 *     unknown box value throws `TypeError` (native targets keep forwarding
 *     the option verbatim);
 *   - multiple changes between checks coalesce into one entry per target
 *     with the latest size;
 *   - a frame-level loop guard bounds re-entrant delivery: a re-entrant
 *     `checkSizes` from inside a callback is dropped synchronously instead
 *     of recursing; when a callback changed another observed target, the
 *     service schedules at most one follow-up pass on a microtask so that
 *     change is delivered without unbounded recursion (changes to the target
 *     just delivered wait for the next external check, mirroring the spec
 *     loop protection);
 *   - re-observing an already-observed virtual target updates its `box`
 *     option without firing another initial entry.
 * The 64-target virtual cap keeps excess targets silently unreported
 * (they can subscribe after a slot frees — see `observe`).
 */

const MAX_VIRTUAL_TARGETS = 64;
const BOX_CONTENT = 'content-box';
const BOX_BORDER = 'border-box';
const BOX_DEVICE_PIXEL = 'device-pixel-content-box';

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function normalizeBox(value) {
  if (value === undefined || value === null || value === BOX_CONTENT) return BOX_CONTENT;
  if (value === BOX_BORDER || value === BOX_DEVICE_PIXEL) return value;
  throw new TypeError(`Failed to execute 'observe' on 'ResizeObserver': unknown box option '${String(value)}'`);
}

function readBoxOption(observeOptions) {
  if (isObjectLike(observeOptions)) return normalizeBox(observeOptions.box);
  return BOX_CONTENT;
}

function rectOf(target) {
  let width = 0;
  let height = 0;
  let left = 0;
  let top = 0;
  let hasRect = false;
  if (target && typeof target.getBoundingClientRect === 'function') {
    const rect = target.getBoundingClientRect();
    if (rect && typeof rect === 'object') {
      hasRect = true;
      left = Number(rect.left) || 0;
      top = Number(rect.top) || 0;
      width = Number(rect.width) || 0;
      height = Number(rect.height) || 0;
    }
  }
  if (!hasRect && target) {
    // No rect provider at all: client size is the only size signal left.
    width = Number(target.clientWidth) || 0;
    height = Number(target.clientHeight) || 0;
  }
  if (!Number.isFinite(width) || width < 0) width = 0;
  if (!Number.isFinite(height) || height < 0) height = 0;
  if (!Number.isFinite(left)) left = 0;
  if (!Number.isFinite(top)) top = 0;
  return { width, height, left, top };
}

function pxValue(style, name) {
  let raw;
  if (style && typeof style.getPropertyValue === 'function') raw = style.getPropertyValue(name);
  else if (style && typeof style === 'object') raw = style[name];
  const value = typeof raw === 'number' ? raw : Number.parseFloat(String(raw == null ? '' : raw));
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function insetsOf(target) {
  // Padding/border insets from computed style when the target's view exposes
  // one; zero when no style surface is reachable (rect-size fallback).
  const view = target && target.ownerDocument && target.ownerDocument.defaultView;
  if (!view || typeof view.getComputedStyle !== 'function') return null;
  const style = view.getComputedStyle(target);
  if (!style) return null;
  return {
    paddingLeft: pxValue(style, 'padding-left'),
    paddingRight: pxValue(style, 'padding-right'),
    paddingTop: pxValue(style, 'padding-top'),
    paddingBottom: pxValue(style, 'padding-bottom'),
    borderLeft: pxValue(style, 'border-left-width'),
    borderRight: pxValue(style, 'border-right-width'),
    borderTop: pxValue(style, 'border-top-width'),
    borderBottom: pxValue(style, 'border-bottom-width'),
  };
}

function measureOf(target) {
  const rect = rectOf(target);
  const insets = insetsOf(target);
  const horizontal = insets ? insets.paddingLeft + insets.paddingRight + insets.borderLeft + insets.borderRight : 0;
  const vertical = insets ? insets.paddingTop + insets.paddingBottom + insets.borderTop + insets.borderBottom : 0;
  const contentWidth = Math.max(0, rect.width - horizontal);
  const contentHeight = Math.max(0, rect.height - vertical);
  const insetLeft = insets ? insets.borderLeft + insets.paddingLeft : 0;
  const insetTop = insets ? insets.borderTop + insets.paddingTop : 0;
  return {
    // Border-box geometry.
    width: rect.width,
    height: rect.height,
    left: rect.left,
    top: rect.top,
    // Content-box geometry.
    contentWidth,
    contentHeight,
    contentLeft: rect.left + insetLeft,
    contentTop: rect.top + insetTop,
  };
}

function virtualEntry(target, measure, devicePixelRatio) {
  const contentRect = {
    x: measure.contentLeft,
    y: measure.contentTop,
    top: measure.contentTop,
    left: measure.contentLeft,
    right: measure.contentLeft + measure.contentWidth,
    bottom: measure.contentTop + measure.contentHeight,
    width: measure.contentWidth,
    height: measure.contentHeight,
  };
  const dpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  const deviceWidth = Math.round(measure.contentWidth * dpr);
  const deviceHeight = Math.round(measure.contentHeight * dpr);
  return {
    target,
    contentRect,
    contentBoxSize: [{ inlineSize: measure.contentWidth, blockSize: measure.contentHeight }],
    borderBoxSize: [{ inlineSize: measure.width, blockSize: measure.height }],
    devicePixelContentBoxSize: [{ inlineSize: deviceWidth, blockSize: deviceHeight }],
  };
}

export function createResizeObserverService(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const nativeCtor = typeof opts.nativeCtor === 'function' ? opts.nativeCtor : null;
  const scheduleMicrotask = typeof opts.scheduleMicrotask === 'function' ? opts.scheduleMicrotask
    : (fn) => { Promise.resolve().then(() => fn()); };
  const reportError = typeof opts.onCallbackError === 'function' ? opts.onCallbackError : null;
  const getDevicePixelRatio = typeof opts.getDevicePixelRatio === 'function' ? opts.getDevicePixelRatio : null;
  const isDisposed = typeof opts.isDisposed === 'function' ? opts.isDisposed : () => false;
  const doc = opts.doc && typeof opts.doc === 'object' ? opts.doc : null;

  const active = new Set();
  let disposed = false;
  let delivering = false;
  let followUpQueued = false;
  let pendingFollowUpsLeft = 0;

  function isHostDisposed() {
    if (disposed) return true;
    return Boolean(isDisposed());
  }

  function isNativeElement(target) {
    if (!isObjectLike(target) || !nativeCtor) return false;
    // An element owned by this host's virtual document is virtual by
    // definition. Any other object with an Element shape is observed
    // natively, and a native rejection throws fail-closed.
    if (doc && target.ownerDocument === doc) return false;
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
      // catch-audit-allow: L2-explicit-callback callback errors routed to caller-supplied options.onCallbackError; reporter throws propagate
      try {
        this._callback(entries, this);
      } catch (err) {
        if (reportError) {
          reportError(err, this);
          return;
        }
        if (err instanceof Error) throw err;
        throw new Error('ResizeObserver callback threw a non-Error value', { cause: err });
      }
    }

    _writeRecord(record, measure, dpr) {
      record.width = measure.width;
      record.height = measure.height;
      record.left = measure.left;
      record.top = measure.top;
      record.contentWidth = measure.contentWidth;
      record.contentHeight = measure.contentHeight;
      record.contentLeft = measure.contentLeft;
      record.contentTop = measure.contentTop;
      record.deviceWidth = Math.round(measure.contentWidth * dpr);
      record.deviceHeight = Math.round(measure.contentHeight * dpr);
    }

    _syncRecord(record, target) {
      const measure = measureOf(target);
      this._writeRecord(record, measure, this._devicePixelRatio(target));
      return measure;
    }

    _recordChanged(record, measure, dpr) {
      if (record.box === BOX_DEVICE_PIXEL) {
        return Math.round(measure.contentWidth * dpr) !== record.deviceWidth
          || Math.round(measure.contentHeight * dpr) !== record.deviceHeight;
      }
      if (record.box === BOX_BORDER) {
        return measure.width !== record.width || measure.height !== record.height;
      }
      return measure.contentWidth !== record.contentWidth
        || measure.contentHeight !== record.contentHeight;
    }

    _measureChanged(record, target) {
      const measure = measureOf(target);
      const dpr = this._devicePixelRatio(target);
      const changed = this._recordChanged(record, measure, dpr);
      // Refresh the last-reported snapshot for ungated axes (e.g. a
      // border-box observer tracks content drift without notifying); a
      // changed target is written here so `_checkSizes` reuses this
      // measure instead of measuring the target a second time.
      this._writeRecord(record, measure, dpr);
      return changed ? { measure, dpr } : null;
    }

    takeRecords() {
      // Entries are delivered immediately on observe/host-resize, so there
      // is never a pending queue to drain (M857 contract). Drain the
      // attached native observer when one is present (native-only target
      // sets); virtual targets always report [] here so a pending initial
      // entry still reaches the callback on its microtask.
      if (this._native && typeof this._native.takeRecords === 'function') {
        return this._native.takeRecords();
      }
      return [];
    }

    _devicePixelRatio(target) {
      if (!getDevicePixelRatio) return 1;
      const value = Number(getDevicePixelRatio(target));
      return Number.isFinite(value) && value > 0 ? value : 1;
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
        const record = this._virtualTargets.get(target);
        if (!record || !record.pending) return;
        record.pending = false;
        const measure = this._syncRecord(record, target);
        this._deliver([virtualEntry(target, measure, this._devicePixelRatio(target))]);
        maybeScheduleFollowUp(new Set([target]), 1);
      });
    }

    _subscribeVirtual(target, box) {
      if (this._virtualTargets.has(target)) return;
      if (this._virtualOverflow.has(target)) this._virtualOverflow.delete(target);
      if (this._virtualTargets.size >= MAX_VIRTUAL_TARGETS) {
        this._virtualOverflow.add(target);
        return;
      }
      const measure = measureOf(target);
      const dpr = this._devicePixelRatio(target);
      this._virtualTargets.set(target, {
        box,
        width: measure.width,
        height: measure.height,
        left: measure.left,
        top: measure.top,
        contentWidth: measure.contentWidth,
        contentHeight: measure.contentHeight,
        contentLeft: measure.contentLeft,
        contentTop: measure.contentTop,
        deviceWidth: Math.round(measure.contentWidth * dpr),
        deviceHeight: Math.round(measure.contentHeight * dpr),
        pending: true,
      });
      this._scheduleInitial(target);
    }

    observe(target, observeOptions) {
      if (!isObjectLike(target)) {
        throw new TypeError("Failed to execute 'observe' on 'ResizeObserver': parameter 1 is not of type 'Element'.");
      }
      if (isHostDisposed()) return;
      this._disconnected = false;
      active.add(this);
      const box = readBoxOption(observeOptions);
      const existing = this._virtualTargets.get(target);
      if (existing) {
        existing.box = box;
        return;
      }
      if (this._nativeTargets.has(target)) {
        return;
      }
      // Overflow targets stay subscribed-but-silent until a slot frees;
      // fall through so re-observe retries virtual subscription.
      if (this._virtualOverflow.has(target)
        && !(nativeCtor && isNativeElement(target))) {
        this._subscribeVirtual(target, box);
        return;
      }
      if (nativeCtor && isNativeElement(target)) {
        const native = this._ensureNative();
        try {
          native.observe(target, observeOptions);
        } catch (err) {
          this._nativeTargets.delete(target);
          if (this._native) {
            if (typeof this._native.unobserve === 'function') this._native.unobserve(target);
            if (this._nativeTargets.size === 0) {
              const attached = this._native;
              this._native = null;
              if (typeof attached.disconnect === 'function') attached.disconnect();
            }
          }
          if (err instanceof Error) throw err;
          throw new Error("Failed to execute 'observe' on 'ResizeObserver': native observe failed", { cause: err });
        }
        this._nativeTargets.add(target);
        return;
      }
      this._subscribeVirtual(target, box);
    }

    unobserve(target) {
      if (this._nativeTargets.has(target)) {
        this._nativeTargets.delete(target);
        if (this._native && typeof this._native.unobserve === 'function') {
          this._native.unobserve(target);
        }
        if (this._nativeTargets.size === 0 && this._native) {
          const attached = this._native;
          this._native = null;
          if (typeof attached.disconnect === 'function') attached.disconnect();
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
      const attached = this._native;
      this._native = null;
      if (attached && typeof attached.disconnect === 'function') attached.disconnect();
      active.delete(this);
    }

    _checkSizes(delivered) {
      if (this._disconnected || isHostDisposed()) return;
      if (this._virtualTargets.size === 0) return;
      const changed = [];
      for (const [target, record] of this._virtualTargets) {
        if (record.pending) continue;
        const result = this._measureChanged(record, target);
        if (result) {
          changed.push(virtualEntry(target, result.measure, result.dpr));
        }
      }
      const count = changed.length;
      if (count > 0) {
        if (delivered) {
          for (let i = 0; i < count; i += 1) delivered.add(changed[i].target);
        }
        this._deliver(changed);
      }
    }

    _hasPendingChangeOutside(excluded) {
      if (this._disconnected || isHostDisposed()) return false;
      for (const [target, record] of this._virtualTargets) {
        if (record.pending || excluded.has(target)) continue;
        const measure = measureOf(target);
        const dpr = this._devicePixelRatio(target);
        if (this._recordChanged(record, measure, dpr)) return true;
      }
      return false;
    }
  }

  Object.defineProperty(AirResizeObserver, 'name', { value: 'ResizeObserver', configurable: true });

  function hasPendingChangeOutside(excluded) {
    for (const observer of active) {
      if (observer._hasPendingChangeOutside(excluded)) return true;
    }
    return false;
  }

  function runFollowUp() {
    followUpQueued = false;
    if (disposed || isHostDisposed()) return;
    runPass(pendingFollowUpsLeft);
  }

  function queueFollowUp(followUpsLeft) {
    if (followUpQueued) return;
    followUpQueued = true;
    pendingFollowUpsLeft = followUpsLeft;
    scheduleMicrotask(runFollowUp);
  }

  function maybeScheduleFollowUp(delivered, followUpsLeft) {
    if (disposed || isHostDisposed() || followUpsLeft <= 0) return;
    if (!hasPendingChangeOutside(delivered)) return;
    queueFollowUp(followUpsLeft - 1);
  }

  function runPass(followUpsLeft) {
    delivering = true;
    const delivered = new Set();
    try {
      for (const observer of [...active]) {
        observer._checkSizes(delivered);
      }
    } finally {
      delivering = false;
    }
    maybeScheduleFollowUp(delivered, followUpsLeft);
  }

  function checkSizes() {
    if (disposed || isHostDisposed()) return;
    // Loop guard: a callback that resizes its target and re-enters
    // checkSizes synchronously must not recurse. The re-entrant call is
    // dropped; a change to a *different* observed target is picked up by
    // the single bounded microtask follow-up pass above, and changes to the
    // target just delivered wait for the next external check (host resize /
    // frame), mirroring the spec's loop protection.
    if (delivering) return;
    runPass(1);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    followUpQueued = false;
    const observers = [...active];
    const box = { err: null };
    const runFrom = (s) => {
      let i = s;
      try {
        for (; i < observers.length; i++) observers[i].disconnect();
        return box.err;
      } catch (e) {
        if (box.err === null) box.err = e;
        throw runFrom(i + 1);
      }
    };
    try {
      runFrom(0);
    } finally {
      active.clear();
    }
  }

  return {
    ResizeObserver: AirResizeObserver,
    checkSizes,
    dispose,
  };
}
