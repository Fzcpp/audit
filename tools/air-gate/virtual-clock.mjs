/**
 * Deterministic virtual frame clock for driving rAF-based runtimes
 * without real timers. Frame timestamps are monotonic; callbacks run in
 * request order; a callback that re-requests a frame is scheduled for
 * the next tick, never re-entered synchronously.
 *
 * Cancellation matches browser rAF semantics within a tick: a callback
 * stays in the pending map until its turn, so a sibling callback in the
 * same batch can cancel it (cancelFrame returns true and it never runs).
 */
const DEFAULT_FRAME_DELTA_MS = 16.666666666666668;

function assertDelta(deltaMs, label) {
  if (typeof deltaMs !== 'number' || !Number.isFinite(deltaMs) || deltaMs < 0) {
    throw new RangeError(`${label} deltaMs must be a finite number >= 0, got ${deltaMs}`);
  }
}

export function createVirtualClock(options = {}) {
  const startTimeMs = options.startTimeMs !== undefined ? options.startTimeMs : 0;
  if (typeof startTimeMs !== 'number' || !Number.isFinite(startTimeMs) || startTimeMs < 0) {
    throw new RangeError(`startTimeMs must be a finite number >= 0, got ${startTimeMs}`);
  }
  let nowMs = startTimeMs;
  let nextId = 1;
  const pending = new Map();

  function now() {
    return nowMs;
  }

  function requestFrame(callback) {
    if (typeof callback !== 'function') {
      throw new TypeError('requestFrame callback must be a function');
    }
    const id = nextId++;
    pending.set(id, callback);
    return id;
  }

  function cancelFrame(id) {
    return pending.delete(id);
  }

  function pendingCount() {
    return pending.size;
  }

  function tick(deltaMs = DEFAULT_FRAME_DELTA_MS) {
    assertDelta(deltaMs, 'tick');
    nowMs += deltaMs;
    const timestamp = nowMs;
    // Snapshot the ids for this frame; callbacks requested during the batch
    // (including by an executing callback) land in pending and run next tick.
    // Entries stay in pending until their turn so siblings can cancel them.
    const batchIds = [...pending.keys()];
    const results = [];
    let executed = 0;
    for (const id of batchIds) {
      if (!pending.has(id)) continue; // cancelled earlier in this same batch
      const callback = pending.get(id);
      pending.delete(id);
      executed += 1;
      results.push(callback(timestamp));
    }
    return { timestamp, executed, results };
  }

  function runFrames(count, deltaMs = DEFAULT_FRAME_DELTA_MS) {
    if (!Number.isInteger(count) || count < 0) {
      throw new RangeError(`runFrames count must be an integer >= 0, got ${count}`);
    }
    const timestamps = [];
    for (let i = 0; i < count; i++) {
      const step = tick(deltaMs);
      timestamps.push(step.timestamp);
    }
    return timestamps;
  }

  function reset(nextStartMs = startTimeMs) {
    if (typeof nextStartMs !== 'number' || !Number.isFinite(nextStartMs) || nextStartMs < 0) {
      throw new RangeError(`reset startTimeMs must be a finite number >= 0, got ${nextStartMs}`);
    }
    nowMs = nextStartMs;
    pending.clear();
    // Keep ids monotonic across resets so stale ids never alias new frames.
  }

  return {
    now,
    requestFrame,
    cancelFrame,
    tick,
    runFrames,
    pendingCount,
    reset,
    // rAF-shaped aliases for drop-in runtime driving.
    requestAnimationFrame: requestFrame,
    cancelAnimationFrame: cancelFrame,
  };
}

/**
 * Creates a driver that advances a virtual clock for exactly frameCount
 * ticks of deltaMs each. Each tick advances virtual time by deltaMs and
 * runs whatever runtime rAF callbacks are pending for that frame in request
 * order at the new timestamp; onFrame is then invoked once per tick with the
 * same timestamp (after that tick's runtime callbacks).
 *
 * Timestamps are deterministic: [start + delta, start + 2*delta, ...,
 * start + frameCount*delta], and total elapsed virtual time is always
 * frameCount * delta regardless of how many callbacks the runtime queues per
 * frame or whether it keeps re-requesting frames in a perpetual loop. Any
 * callbacks still pending after the last tick remain queued in the clock.
 */
export function createFrameDriver(clock) {
  if (
    !clock ||
    typeof clock.requestFrame !== 'function' ||
    typeof clock.tick !== 'function' ||
    typeof clock.now !== 'function'
  ) {
    throw new TypeError('createFrameDriver expects a virtual clock (see createVirtualClock)');
  }
  return function driveFrames(frameCount, deltaMs, onFrame) {
    if (!Number.isInteger(frameCount) || frameCount < 0) {
      throw new RangeError(`frameCount must be an integer >= 0, got ${frameCount}`);
    }
    const stepDelta = deltaMs === undefined ? DEFAULT_FRAME_DELTA_MS : deltaMs;
    assertDelta(stepDelta, 'driveFrames');
    if (onFrame !== undefined && typeof onFrame !== 'function') {
      throw new TypeError('onFrame must be a function when provided');
    }
    const timestamps = [];
    for (let i = 0; i < frameCount; i++) {
      const step = clock.tick(stepDelta);
      timestamps.push(step.timestamp);
      if (typeof onFrame === 'function') onFrame(step.timestamp, step);
    }
    return timestamps;
  };
}
