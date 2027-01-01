/**
 * AIR runtime frame scheduler (host frame request injected, no global timing APIs).
 *
 * - `markDirty(reason?)`: requests a frame at most once while a request is pending; repeated calls coalesce into
 *   the same pending frame (`coalesced` increments). Returns true when a new frame request was issued.
 * - `tick(timestamp)`: executes the pending frame (`onFrame(timestamp)`) and clears pending state. Stale ticks
 *   (no pending request) return false and do not invoke `onFrame`. Pending state is cleared before `onFrame`
 *   runs, so an exception inside `onFrame` propagates to the host without wedging the scheduler. A `markDirty`
 *   issued during `onFrame` (after the frame already collected/painted) therefore schedules the NEXT frame
 *   (`scheduled +1`, exactly one host request; repeats coalesce) which paints that change, and the scheduler
 *   goes idle once a frame runs clean (M1273).
 * - `stop()`: cancels the pending frame via `cancelFrame(handle)` when the host provided a handle.
 * - `takePending()`: claims a pending request for an externally driven frame (e.g. a direct renderFrame call),
 *   cancelling any host callback that was still scheduled.
 * - When no `requestFrame` function is supplied the scheduler runs in manual mode: `markDirty` records the
 *   pending request and the host drives frames with `tick(timestamp)`.
 * - Idle: without `markDirty`, `requestFrame` is never called.
 * - `stats` getter / `getStats()`: `{ scheduled, coalesced, framesExecuted, lastReason }`. While every counter is
 *   zero and `lastReason` is null the same frozen `EMPTY_STATS` snapshot is returned (idle polling allocates
 *   nothing); after any activity each call returns a fresh plain snapshot.
 *
 * rAF delivery contract (M1010): the host callback registered with
 * `requestFrame` is a one-shot, identity-bound wrapper — a host that fires a
 * cancelled or already-consumed callback (cancel race) cannot consume a
 * later pending frame early. The timestamp delivered to `onFrame` is the
 * host's frame timestamp verbatim (never a delta, never clamped except to
 * stay monotonically non-decreasing across frames); a non-finite host
 * timestamp falls back to the injected `now()`. A host whose `requestFrame`
 * throws rolls the pending claim back instead of wedging the scheduler.
 */
const EMPTY_STATS = Object.freeze({ scheduled: 0, coalesced: 0, framesExecuted: 0, lastReason: null });
const EMPTY_OPTIONS = Object.freeze({});

export function createFrameScheduler(options = EMPTY_OPTIONS) {
  const opts = options !== null && typeof options === 'object' ? options : EMPTY_OPTIONS;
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
  let generation = 0;
  let lastDeliveredTs = null;

  function resolveTimestamp(timestamp) {
    let ts = timestamp;
    if (typeof ts !== 'number' || !Number.isFinite(ts)) {
      if (now) ts = now();
    }
    // Monotonic non-decreasing delivery (DOMHighResTimeStamp): a backwards
    // host/virtual clock reading is held at the last delivered value; the
    // true wall gap is never otherwise altered (games clamp dt themselves).
    if (typeof ts === 'number' && Number.isFinite(ts)) {
      if (lastDeliveredTs !== null && ts < lastDeliveredTs) ts = lastDeliveredTs;
      lastDeliveredTs = ts;
    }
    return ts;
  }

  function tick(timestamp) {
    if (!pending) return false;
    pending = false;
    frameHandle = null;
    framesExecuted += 1;
    onFrame(resolveTimestamp(timestamp));
    return true;
  }

  function markDirty(reason) {
    const normalized = reason === undefined || reason === null
      ? null
      : typeof reason === 'string' ? reason : String(reason);
    if (pending) {
      coalesced += 1;
      if (normalized !== null) lastReason = normalized;
      return false;
    }
    generation += 1;
    const gen = generation;
    pending = true;
    lastReason = normalized;
    if (requestFrame) {
      let handle;
      try {
        handle = requestFrame((timestamp) => {
          if (!pending || gen !== generation) return false;
          pending = false;
          frameHandle = null;
          framesExecuted += 1;
          onFrame(resolveTimestamp(timestamp));
          return true;
        });
      } catch (err) {
        // Registration failed: roll the claim back (unless the host somehow
        // already consumed the frame synchronously before throwing) so the
        // scheduler is not wedged pending forever and a retry can succeed.
        if (pending && gen === generation) pending = false;
        throw err;
      }
      scheduled += 1;
      if (pending && gen === generation) frameHandle = handle === undefined ? null : handle;
      else frameHandle = null;
    } else {
      scheduled += 1;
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

  function invalidatePending() {
    generation += 1;
    pending = false;
  }

  function stop() {
    const wasPending = pending;
    if (wasPending) {
      invalidatePending();
      cancelCurrent();
    } else {
      frameHandle = null;
    }
    return wasPending;
  }

  function takePending() {
    if (!pending) return false;
    invalidatePending();
    cancelCurrent();
    return true;
  }

  function isPending() {
    return pending;
  }

  function getStats() {
    if (scheduled === 0 && coalesced === 0 && framesExecuted === 0 && lastReason === null) return EMPTY_STATS;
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
