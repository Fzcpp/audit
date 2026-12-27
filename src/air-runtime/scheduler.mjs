/**
 * AIR runtime frame scheduler (host frame request injected, no global timing APIs).
 *
 * - `markDirty(reason?)`: requests a frame at most once while a request is pending; repeated calls coalesce into
 *   the same pending frame (`coalesced` increments). Returns true when a new frame request was issued.
 * - `tick(timestamp)`: executes the pending frame (`onFrame(timestamp)`) and clears pending state. Stale ticks
 *   (no pending request) return false and do not invoke `onFrame`. Pending state is cleared before `onFrame`
 *   runs, so an exception inside `onFrame` propagates to the host without wedging the scheduler.
 * - `stop()`: cancels the pending frame via `cancelFrame(handle)` when the host provided a handle.
 * - `takePending()`: claims a pending request for an externally driven frame (e.g. a direct renderFrame call),
 *   cancelling any host callback that was still scheduled.
 * - When no `requestFrame` function is supplied the scheduler runs in manual mode: `markDirty` records the
 *   pending request and the host drives frames with `tick(timestamp)`.
 * - Idle: without `markDirty`, `requestFrame` is never called.
 * - `stats` getter / `getStats()`: `{ scheduled, coalesced, framesExecuted, lastReason }`.
 */
export function createFrameScheduler(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const requestFrame = typeof opts.requestFrame === 'function' ? opts.requestFrame : null;
  const cancelFrame = typeof opts.cancelFrame === 'function' ? opts.cancelFrame : null;
  const onFrame = opts.onFrame;
  const now = typeof opts.now === 'function' ? opts.now : null;
  if (typeof onFrame !== 'function') {
    throw new TypeError('createFrameScheduler: onFrame must be a function');
  }

  let pending = false;
  let frameHandle = null;
  let scheduled = 0;
  let coalesced = 0;
  let framesExecuted = 0;
  let lastReason = null;

  function normalizeReason(reason) {
    return reason === undefined || reason === null ? null : String(reason);
  }

  function tick(timestamp) {
    if (!pending) return false;
    pending = false;
    frameHandle = null;
    framesExecuted += 1;
    const ts = timestamp === undefined && now ? now() : timestamp;
    onFrame(ts);
    return true;
  }

  function markDirty(reason) {
    const normalized = normalizeReason(reason);
    if (pending) {
      coalesced += 1;
      if (normalized !== null) lastReason = normalized;
      return false;
    }
    pending = true;
    scheduled += 1;
    lastReason = normalized;
    if (requestFrame) {
      const handle = requestFrame(tick);
      if (pending) frameHandle = handle === undefined ? null : handle;
      else frameHandle = null;
    }
    return true;
  }

  function cancelCurrent() {
    const handle = frameHandle;
    frameHandle = null;
    if (handle !== null && handle !== undefined && cancelFrame) {
      try {
        cancelFrame(handle);
      } catch (_cancelError) {
        // Cancellation is best-effort: pending state is already cleared, so a
        // throwing host cancel must not wedge stop()/takePending() callers.
      }
    }
    return handle;
  }

  function stop() {
    const wasPending = pending;
    pending = false;
    if (wasPending) cancelCurrent();
    else frameHandle = null;
    return wasPending;
  }

  function takePending() {
    if (!pending) return false;
    pending = false;
    cancelCurrent();
    return true;
  }

  function isPending() {
    return pending;
  }

  function getStats() {
    return { scheduled, coalesced, framesExecuted, lastReason };
  }

  return {
    markDirty,
    tick,
    stop,
    takePending,
    isPending,
    getStats,
    get stats() {
      return getStats();
    },
  };
}

export const SCHEDULER_EXPORTS = Object.freeze({
  createFrameScheduler,
});
