/**
 * Timer and animation-frame services for the virtual window.
 *
 * - Injected scheduler: delegates setTimeout/clearTimeout to the scheduler
 *   (plus requestFrame/cancelFrame when present) so tests and hosts control
 *   time deterministically; setInterval re-arms a fresh timeout after each tick.
 * - Default: a queue driven by the virtual clock. Deadlines are always computed
 *   and compared with now() (never a rAF frame timestamp). The host passes the
 *   same resolveNow used by performance.now and virtual Date.now, so timer
 *   deadlines and Date.now advance on one shared timeline. When the platform
 *   offers requestFrame, frames pump due timers. When requestFrame is absent,
 *   an injected host timer (env.setTimeout) pumps the queue instead.
 * - Timers are bounded: an interval re-arms from the current time so a delayed
 *   frame cannot leave it permanently behind or cause a catch-up storm.
 *
 * - HTML timer semantics: extra arguments are forwarded to the callback,
 *   delays are Number()-coerced and clamped (NaN/negative/non-finite -> 0,
 *   values >= 2^32 wrap modulo 2^32), intervals clamp to a 1ms minimum,
 *   nested timeouts clamp to 4ms from nesting level 5, and setTimeout /
 *   setInterval share one ID pool so either clear function cancels either
 *   kind. One-shot timers leave the active set before their callback runs;
 *   intervals stay registered while their callback runs so self-clear works.
 *
 * Callback throws are reported to the configured onCallbackError/onError host
 * error hook; without a hook (or if the hook itself throws) the error propagates.
 * Host scheduler, clock, delay-coercion and cancel failures are never swallowed.
 * dispose() cancels every pending task.
 */

/**
 * HTML timer delay coercion: the delay is converted with Number() and clamped
 * at zero, so "100", NaN, negative and non-finite values all resolve to a
 * non-negative delay (0 for NaN/negative/non-finite). A zero delay never
 * produces a negative deadline, so the fake/virtual clock cannot tight-loop.
 */
function normalizeDelay(delay) {
  const n = Number(delay);
  return Number.isFinite(n) && n > 0 ? n % 4294967296 : 0;
}

/**
 * HTML timer interval coercion: the interval delay is clamped to at least the
 * 1ms minimum. A zero/negative/NaN interval therefore never spins the virtual
 * clock in an unbounded tight loop; setTimeout keeps the plain 0 clamp above.
 */
function normalizeIntervalDelay(delay) {
  const n = normalizeDelay(delay);
  return n < 1 ? 1 : n;
}

/**
 * HTML nesting clamp: after five nested timeouts the effective delay is at
 * least 4ms. The nesting level of a timer is the nesting level of the timer
 * whose callback scheduled it, plus one (a timer scheduled outside any timer
 * callback has level 0). Intervals are never nesting-clamped.
 */
function nestedDelay(delay, nestingLevel) {
  if (nestingLevel >= 5) return Math.max(delay, 4);
  return delay;
}

function pickFunction(...candidates) {
  for (const candidate of candidates) {
    if (typeof candidate === 'function') return candidate;
  }
  return null;
}

function compareDueRecords(a, b) {
  return (a.due - b.due) || (a.seq - b.seq);
}

/**
 * Platform-driven timer queue: setTimeout / setInterval / requestFrame over
 * injected platform.now + platform.requestFrame, or over injected host timer
 * functions when the platform has no frame hook.
 */
export function createPlatformTimerQueue(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const platform = opts.platform && typeof opts.platform === 'object' ? opts.platform : null;
  const now = typeof opts.now === 'function'
    ? opts.now
    : (platform && typeof platform.now === 'function' ? () => platform.now() : () => 0);
  const onError = typeof opts.onError === 'function' ? opts.onError : null;
  const hasPlatformFrame = !!(platform && typeof platform.requestFrame === 'function');
  const platformCancel = platform && typeof platform.cancelFrame === 'function'
    ? (handle) => platform.cancelFrame(handle)
    : null;
  const fallbackSetTimeout = pickFunction(opts.fallbackSetTimeout, opts.hostSetTimeout, opts.setTimeout);
  const fallbackClearTimeout = pickFunction(opts.fallbackClearTimeout, opts.hostClearTimeout, opts.clearTimeout);
  const usePump = !hasPlatformFrame && typeof fallbackSetTimeout === 'function';

  const records = new Map();
  let nextId = 1;
  let sequence = 0;
  let callbackNestingLevel = -1;
  let framePending = false;
  let frameHandle = null;
  let requestingFrame = false;
  let disposed = false;
  let running = false;
  let pumpHandle = null;
  let pumpScheduled = false;
  let pumpDue = 0;
  let pumpGeneration = 0;
  let pumpFloor = -Infinity;
  const platformFrameHandles = new Map();
  // Pending count outside the platform frame-handle map (M81): every
  // record except a platform-backed frame counts. Maintained alongside
  // `records` so hasQueueRecords() and the pump earliest-scan stay O(1)
  // instead of walking the whole queue on every add/cancel/frame.
  let pumpPendingCount = 0;
  let earliestDue = Infinity;
  // Removals and interval re-arms only mark the pump earliest stale; ensurePump
  // rescans at most once when it actually needs the value, so frame-driven
  // queues (no pump) never pay a full-map scan on the hot tick path.
  let earliestDirty = false;

  function currentNow() {
    const raw = now();
    if (!usePump) return raw;
    return raw < pumpFloor ? pumpFloor : raw;
  }

  function hasQueueRecords() {
    return pumpPendingCount > 0;
  }

  function recomputeEarliestDue() {
    let earliest = Infinity;
    for (const rec of records.values()) {
      if (rec.kind === 'frame' && platformFrameHandles.has(rec.id)) continue;
      if (rec.due < earliest) earliest = rec.due;
    }
    earliestDue = earliest;
    earliestDirty = false;
    return earliest;
  }

  function requestTick() {
    if (disposed || running) return;
    if (hasPlatformFrame) scheduleFrame();
    else if (usePump) ensurePump();
  }

  function addRecord(kind, cb, delay, args) {
    if (disposed) throw new Error('AirWebHost timer queue is disposed');
    const id = nextId;
    nextId += 1;
    const nestingLevel = kind === 'interval' ? 0 : callbackNestingLevel + 1;
    let d = kind === 'interval' ? normalizeIntervalDelay(delay) : normalizeDelay(delay);
    if (kind === 'timeout') d = nestedDelay(d, nestingLevel);
    const rec = {
      id,
      kind,
      cb,
      args,
      delay: d,
      nestingLevel,
      due: currentNow() + d,
      seq: sequence,
      counted: true,
    };
    sequence += 1;
    records.set(id, rec);
    pumpPendingCount += 1;
    if (!earliestDirty && rec.due < earliestDue) earliestDue = rec.due;
    try {
      requestTick();
    } catch (err) {
      records.delete(id);
      pumpPendingCount -= 1;
      if (rec.due === earliestDue) earliestDirty = true;
      throw err;
    }
    return id;
  }

  function invokeRecord(rec, time, frameTimestamp) {
    const previousNestingLevel = callbackNestingLevel;
    callbackNestingLevel = rec.nestingLevel;
    try {
      if (rec.kind === 'frame') {
        rec.cb(typeof frameTimestamp === 'number' && Number.isFinite(frameTimestamp) ? frameTimestamp : time);
      } else {
        rec.cb(...rec.args);
      }
    } catch (err) {
      if (onError) {
        onError(err, rec.kind);
      }
      if (!onError) {
        throw err;
      }
    } finally {
      callbackNestingLevel = previousNestingLevel;
    }
  }

  const dueScratch = [];
  let dueDepth = 0;

  function runDue(time, frameTimestamp) {
    // Platform-backed frames carry due Infinity and are skipped below, so an
    // empty pending count means there is nothing to collect or sort this tick.
    if (pumpPendingCount === 0) return;
    // Reuse one scratch array across ticks (reentrant frames get a private
    // one) so the hot tick path does not allocate and sort a fresh array.
    dueDepth += 1;
    const due = dueDepth === 1 ? dueScratch : [];
    due.length = 0;
    try {
      for (const rec of records.values()) {
        if (rec.kind === 'frame' && platformFrameHandles.has(rec.id)) continue;
        if (rec.due <= time) due.push(rec);
      }
      if (due.length > 1) due.sort(compareDueRecords);
      for (let i = 0; i < due.length; i += 1) {
        const rec = due[i];
        if (!records.has(rec.id)) continue;
        if (rec.kind === 'interval') {
          // Re-arm before invoking: the interval stays in the active map while
          // its callback runs, so clearTimeout/clearInterval(ownId) inside the
          // callback can remove it and it never fires again.
          const previousDue = rec.due;
          rec.due = time + rec.delay;
          if (previousDue === earliestDue) earliestDirty = true;
          else if (!earliestDirty && rec.due < earliestDue) earliestDue = rec.due;
          invokeRecord(rec, time, frameTimestamp);
        } else {
          // One-shot timers leave the active set before the callback runs, so
          // clearTimeout(ownId) inside the callback is a safe no-op and
          // re-scheduling from inside the callback works.
          const removedDue = rec.due;
          records.delete(rec.id);
          if (rec.counted) pumpPendingCount -= 1;
          if (removedDue === earliestDue) earliestDirty = true;
          invokeRecord(rec, time, frameTimestamp);
        }
      }
    } finally {
      due.length = 0;
      dueDepth -= 1;
    }
  }

  function onFrame(timestamp) {
    framePending = false;
    frameHandle = null;
    if (disposed) return;
    const time = now();
    running = true;
    try {
      runDue(time, typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : null);
    } finally {
      running = false;
      if (!disposed && hasQueueRecords() && !requestingFrame) scheduleFrame();
    }
  }

  function cancelPump() {
    if (!pumpScheduled) return;
    pumpGeneration += 1;
    const handle = pumpHandle;
    pumpScheduled = false;
    pumpHandle = null;
    pumpDue = 0;
    if (fallbackClearTimeout && handle !== null && handle !== undefined) {
      fallbackClearTimeout(handle);
    }
  }

  function onPump() {
    pumpScheduled = false;
    pumpHandle = null;
    pumpGeneration += 1;
    const targetDue = pumpDue;
    pumpDue = 0;
    if (disposed) return;
    const rawNow = now();
    const time = rawNow >= targetDue ? rawNow : targetDue;
    if (time > pumpFloor) pumpFloor = time;
    running = true;
    try {
      runDue(time, null);
    } finally {
      running = false;
      ensurePump();
    }
  }

  function ensurePump() {
    if (disposed || !usePump || running) return;
    if (pumpPendingCount === 0) {
      cancelPump();
      return;
    }
    // The maintained minimum replaces the per-add full-queue scan; it is
    // rescanned lazily (at most once per pump scheduling) when the record
    // holding it left or re-armed.
    if (earliestDirty) recomputeEarliestDue();
    const earliest = earliestDue;
    if (earliest === Infinity) {
      cancelPump();
      return;
    }
    const current = currentNow();
    const delay = earliest > current ? earliest - current : 0;
    const targetDue = current + delay;
    if (pumpScheduled && targetDue >= pumpDue) return;
    if (pumpScheduled) cancelPump();
    pumpGeneration += 1;
    const generation = pumpGeneration;
    pumpScheduled = true;
    pumpDue = targetDue;
    let handle;
    try {
      handle = fallbackSetTimeout(onPump, delay);
    } catch (err) {
      if (generation === pumpGeneration) {
        pumpScheduled = false;
        pumpHandle = null;
        pumpDue = 0;
      }
      throw new AirTimerError('AIR_TIMER_HOST_SCHEDULE_FAILED', 'Host setTimeout failed to schedule timer pump', err);
    }
    if (pumpScheduled && generation === pumpGeneration) {
      pumpHandle = handle === undefined ? null : handle;
    }
  }

  function scheduleFrame() {
    if (disposed || framePending || !hasQueueRecords() || !hasPlatformFrame) return;
    framePending = true;
    requestingFrame = true;
    let handle;
    try {
      handle = platform.requestFrame(onFrame);
    } catch (err) {
      framePending = false;
      requestingFrame = false;
      frameHandle = null;
      throw err;
    }
    requestingFrame = false;
    if (framePending) frameHandle = handle === undefined ? null : handle;
    else frameHandle = null;
  }

  function scheduleTimeout(cb, delay, args) {
    if (typeof cb !== 'function') throw new TypeError('setTimeout callback must be a function');
    return addRecord('timeout', cb, delay, args || []);
  }

  function scheduleInterval(cb, delay, args) {
    if (typeof cb !== 'function') throw new TypeError('setInterval callback must be a function');
    return addRecord('interval', cb, delay, args || []);
  }

  function clearTimer(id) {
    const rec = records.get(id);
    if (!rec) return;
    records.delete(id);
    if (rec.counted) {
      pumpPendingCount -= 1;
      if (rec.due === earliestDue) earliestDirty = true;
    }
    if (running) return;
    if (usePump) ensurePump();
  }

  function requestFrame(cb) {
    if (typeof cb !== 'function') throw new TypeError('requestFrame callback must be a function');
    if (hasPlatformFrame) {
      // Claim a queue ID up front and keep the platform handle in a side map:
      // the returned ID comes from the same pool as setTimeout/setInterval,
      // so it can never collide with a timer ID even if the platform reuses
      // its own small integer handles.
      const id = nextId;
      nextId += 1;
      records.set(id, {
        id,
        kind: 'frame',
        cb,
        args: [],
        delay: 0,
        nestingLevel: callbackNestingLevel + 1,
        due: Infinity,
        seq: sequence,
        counted: false,
      });
      sequence += 1;
      let handle;
      try {
        handle = platform.requestFrame((timestamp) => {
          if (!records.has(id)) return;
          records.delete(id);
          platformFrameHandles.delete(id);
          const previousNestingLevel = callbackNestingLevel;
          callbackNestingLevel = callbackNestingLevel + 1;
          try {
            cb(typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : now());
          } catch (err) {
            if (onError) {
              onError(err, 'frame');
            }
            if (!onError) {
              throw err;
            }
          } finally {
            callbackNestingLevel = previousNestingLevel;
          }
        });
      } catch (err) {
        records.delete(id);
        throw err;
      }
      platformFrameHandles.set(id, handle === undefined ? null : handle);
      return id;
    }
    return addRecord('frame', cb, 16, []);
  }

  // Frame records live in the same shared ID space as timer records, so a
  // queued frame can be cancelled through this path; a platform frame handle
  // (foreign ID space) is only forwarded to the platform canceller.
  function cancelFrame(id) {
    const rec = records.get(id);
    if (rec && rec.kind === 'frame') {
      if (platformFrameHandles.has(id)) {
        const handle = platformFrameHandles.get(id);
        platformFrameHandles.delete(id);
        clearTimer(id);
        if (platformCancel) {
          platformCancel(handle);
        }
        return;
      }
      clearTimer(id);
      return;
    }
    if (hasPlatformFrame && platformCancel) {
      platformCancel(id);
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    records.clear();
    pumpPendingCount = 0;
    earliestDue = Infinity;
    earliestDirty = false;
    try {
      if (platformCancel) {
        for (const handle of platformFrameHandles.values()) {
          platformCancel(handle);
        }
      }
      if (framePending && frameHandle !== null && platformCancel) {
        platformCancel(frameHandle);
      }
    } finally {
      platformFrameHandles.clear();
      framePending = false;
      frameHandle = null;
      cancelPump();
    }
  }

  return {
    setTimeout: (cb, delay, ...args) => scheduleTimeout(cb, delay, args),
    clearTimeout: clearTimer,
    setInterval: (cb, delay, ...args) => scheduleInterval(cb, delay, args),
    clearInterval: clearTimer,
    requestFrame,
    cancelFrame,
    dispose,
    pendingCount() { return records.size; },
  };
}

class AirTimerError extends Error {
  constructor(code, message, cause) {
    super(message, { cause });
    this.name = 'AirTimerError';
    this.code = code;
  }
}

/**
 * Unified timer service exposed on the virtual window.
 * Uses the injected scheduler when provided (using a platform queue
 * for missing primitives), tracks every task, and cancels them on dispose().
 * setTimeout, setInterval and requestAnimationFrame share one ID pool here,
 * so any of clearTimeout / clearInterval / cancelAnimationFrame cancels any
 * of them. Extra arguments are forwarded to timer callbacks, delays are
 * Number()-coerced and clamped at zero, intervals clamp to a 1ms minimum,
 * and nested timeouts clamp to 4ms from nesting level 5 (HTML semantics).
 */
export function createTimerService(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const platform = opts.platform && typeof opts.platform === 'object' ? opts.platform : null;
  const scheduler = opts.scheduler && typeof opts.scheduler === 'object' ? opts.scheduler : null;
  const now = typeof opts.now === 'function' ? opts.now : () => 0;
  const onCallbackError = typeof opts.onCallbackError === 'function' ? opts.onCallbackError : null;

  const schedulerHasTimeout = !!(scheduler && typeof scheduler.setTimeout === 'function');
  const ownedQueue = schedulerHasTimeout
    ? null
    : createPlatformTimerQueue({
      platform,
      now,
      onError: onCallbackError,
      hostSetTimeout: opts.hostSetTimeout,
      hostClearTimeout: opts.hostClearTimeout,
    });

  const rawSetTimeout = schedulerHasTimeout
    ? (cb, delay, args) => scheduler.setTimeout(cb, delay, ...args)
    : (cb, delay, args) => ownedQueue.setTimeout(cb, delay, ...args);
  const rawClearTimeout = schedulerHasTimeout
    ? (typeof scheduler.clearTimeout === 'function' ? (handle) => scheduler.clearTimeout(handle) : null)
    : (handle) => ownedQueue.clearTimeout(handle);

  let rawRequestFrame = null;
  let rawCancelFrame = null;
  if (scheduler && typeof scheduler.requestFrame === 'function') {
    rawRequestFrame = (cb) => scheduler.requestFrame(cb);
    rawCancelFrame = typeof scheduler.cancelFrame === 'function' ? (handle) => scheduler.cancelFrame(handle) : null;
  } else if (scheduler && typeof scheduler.requestAnimationFrame === 'function') {
    rawRequestFrame = (cb) => scheduler.requestAnimationFrame(cb);
    rawCancelFrame = typeof scheduler.cancelAnimationFrame === 'function'
      ? (handle) => scheduler.cancelAnimationFrame(handle)
      : null;
  }
  if (!rawRequestFrame && platform && typeof platform.requestFrame === 'function') {
    rawRequestFrame = (cb) => platform.requestFrame(cb);
    rawCancelFrame = typeof platform.cancelFrame === 'function' ? (handle) => platform.cancelFrame(handle) : null;
  }
  if (!rawRequestFrame && ownedQueue) {
    rawRequestFrame = (cb) => ownedQueue.requestFrame(cb);
    rawCancelFrame = (handle) => ownedQueue.cancelFrame(handle);
  }
  if (!rawRequestFrame) {
    rawRequestFrame = (cb) => rawSetTimeout(() => cb(now()), 16, []);
    rawCancelFrame = rawClearTimeout;
  }

  const tasks = new Map();
  let nextId = 1;
  let disposed = false;
  let callbackNestingLevel = -1;

  function assertAlive() {
    if (disposed) throw new Error('AirWebHost is disposed');
  }

  function unregister(id) {
    const task = tasks.get(id);
    if (!task) return null;
    tasks.delete(id);
    return task;
  }

  function cancelTask(id) {
    const task = unregister(id);
    if (task && task.cancel) {
      task.cancel();
    }
  }

  function scheduleTimeout(cb, delay, ...args) {
    assertAlive();
    if (typeof cb !== 'function') throw new TypeError('setTimeout callback must be a function');
    const id = nextId;
    nextId += 1;
    const nestingLevel = callbackNestingLevel + 1;
    const task = { kind: 'timeout', cancel: null, nestingLevel };
    tasks.set(id, task);
    let ran = false;
    const wrapped = () => {
      ran = true;
      if (!tasks.has(id)) return;
      // Remove from the active set before running the callback so that
      // clearTimeout(ownId) inside the callback is a safe no-op and
      // re-scheduling from inside the callback works.
      tasks.delete(id);
      const previousNestingLevel = callbackNestingLevel;
      callbackNestingLevel = nestingLevel;
      try {
        cb(...args);
      } catch (err) {
        if (onCallbackError) {
          onCallbackError(err, 'timeout');
        }
        if (!onCallbackError) {
          throw err;
        }
      } finally {
        callbackNestingLevel = previousNestingLevel;
      }
    };
    let primitive;
    try {
      primitive = rawSetTimeout(wrapped, nestedDelay(normalizeDelay(delay), nestingLevel), []);
    } catch (err) {
      tasks.delete(id);
      throw err;
    }
    if (!ran && tasks.has(id)) {
      task.cancel = rawClearTimeout ? () => rawClearTimeout(primitive) : null;
    }
    return id;
  }

  function scheduleInterval(cb, delay, ...args) {
    assertAlive();
    if (typeof cb !== 'function') throw new TypeError('setInterval callback must be a function');
    const id = nextId;
    nextId += 1;
    const d = normalizeIntervalDelay(delay);
    const task = { kind: 'interval', cancel: null, nestingLevel: 0 };
    tasks.set(id, task);
    function arm() {
      if (disposed || !tasks.has(id)) return;
      let fired = false;
      const tick = () => {
        fired = true;
        if (disposed || !tasks.has(id)) return;
        task.cancel = null;
        // The task stays registered while the callback runs, so
        // clearTimeout/clearInterval(ownId) inside the callback removes it;
        // the interval is only re-armed afterwards if still registered.
        const previousNestingLevel = callbackNestingLevel;
        callbackNestingLevel = task.nestingLevel;
        let completed = false;
        try {
          cb(...args);
          completed = true;
        } catch (err) {
          if (onCallbackError) {
            onCallbackError(err, 'interval');
            completed = true;
          }
          if (!onCallbackError) {
            throw err;
          }
        } finally {
          callbackNestingLevel = previousNestingLevel;
          if (!completed) tasks.delete(id);
        }
        if (!disposed && tasks.has(id)) arm();
      };
      let primitive;
      try {
        primitive = rawSetTimeout(tick, d, []);
      } catch (err) {
        tasks.delete(id);
        throw err;
      }
      if (!fired && tasks.has(id)) {
        task.cancel = rawClearTimeout ? () => rawClearTimeout(primitive) : null;
      }
    }
    arm();
    return id;
  }

  function clearTimer(id) {
    cancelTask(id);
  }

  function armFrame(task, id, cb) {
    let fired = false;
    const wrapped = (timestamp) => {
      fired = true;
      if (!tasks.has(id)) return;
      tasks.delete(id);
      const time = typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : now();
      const previousNestingLevel = callbackNestingLevel;
      callbackNestingLevel = task.nestingLevel;
      try {
        cb(time);
      } catch (err) {
        if (onCallbackError) {
          onCallbackError(err, 'animation-frame');
        }
        if (!onCallbackError) {
          throw err;
        }
      } finally {
        callbackNestingLevel = previousNestingLevel;
      }
    };
    let primitive;
    try {
      primitive = rawRequestFrame(wrapped);
    } catch (err) {
      tasks.delete(id);
      throw err;
    }
    if (!fired && tasks.has(id)) {
      task.cancel = rawCancelFrame ? () => rawCancelFrame(primitive) : null;
    }
  }

  function scheduleAnimationFrame(cb) {
    assertAlive();
    if (typeof cb !== 'function') throw new TypeError('requestAnimationFrame callback must be a function');
    const id = nextId;
    nextId += 1;
    const task = { kind: 'raf', cancel: null, nestingLevel: callbackNestingLevel + 1 };
    tasks.set(id, task);
    armFrame(task, id, cb);
    return id;
  }

  function cancelFrameTask(id) {
    cancelTask(id);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    // Deleting the current key during Map iteration is well defined, so the
    // disposed flag (which blocks new tasks) lets dispose cancel every tracked
    // task without snapshotting the keys into a temporary array.
    try {
      for (const id of tasks.keys()) cancelTask(id);
      if (ownedQueue) ownedQueue.dispose();
    } finally {
      tasks.clear();
    }
  }

  return {
    setTimeout: scheduleTimeout,
    clearTimeout: clearTimer,
    setInterval: scheduleInterval,
    clearInterval: clearTimer,
    requestAnimationFrame: scheduleAnimationFrame,
    cancelAnimationFrame: cancelFrameTask,
    dispose,
    pendingCount() { return tasks.size; },
  };
}
