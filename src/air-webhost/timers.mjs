/**
 * Timer and animation-frame services for the virtual window.
 *
 * - Injected scheduler: delegates setTimeout/clearTimeout to the scheduler
 *   (plus requestFrame/cancelFrame when present) so tests and hosts control
 *   time deterministically; setInterval re-arms a fresh timeout after each tick.
 * - Default: a queue driven by the virtual clock. Deadlines are always computed
 *   and compared with now() (never a rAF frame timestamp). When the platform
 *   offers requestFrame, frames pump due timers. When requestFrame is absent,
 *   an injected host timer (env.setTimeout fallback) pumps the queue instead.
 * - Timers are bounded: an interval re-arms from the current time so a delayed
 *   frame cannot leave it permanently behind or cause a catch-up storm.
 *
 * Callbacks are wrapped so throws are routed to onCallbackError instead of
 * escaping into the scheduler. dispose() cancels every pending task.
 */

function normalizeDelay(delay) {
  const n = Number(delay);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function pickFunction(...candidates) {
  for (const candidate of candidates) {
    if (typeof candidate === 'function') return candidate;
  }
  return null;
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

  function currentNow() {
    const raw = now();
    if (!usePump) return raw;
    return raw < pumpFloor ? pumpFloor : raw;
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
    const d = normalizeDelay(delay);
    const rec = {
      id,
      kind,
      cb,
      args,
      delay: d,
      due: currentNow() + d,
      seq: sequence,
    };
    sequence += 1;
    records.set(id, rec);
    requestTick();
    return id;
  }

  function invokeRecord(rec, time, frameTimestamp) {
    try {
      if (rec.kind === 'frame') {
        rec.cb(typeof frameTimestamp === 'number' && Number.isFinite(frameTimestamp) ? frameTimestamp : time);
      } else {
        rec.cb(...rec.args);
      }
    } catch (err) {
      if (onError) {
        try { onError(err, rec.kind); } catch { /* ignore */ }
      }
    }
  }

  function runDue(time, frameTimestamp) {
    const due = [];
    for (const rec of records.values()) {
      if (rec.due <= time) due.push(rec);
    }
    due.sort((a, b) => (a.due - b.due) || (a.seq - b.seq));
    for (const rec of due) {
      if (!records.has(rec.id)) continue;
      if (rec.kind === 'interval') {
        invokeRecord(rec, time, frameTimestamp);
        if (records.has(rec.id)) rec.due = time + rec.delay;
      } else {
        records.delete(rec.id);
        invokeRecord(rec, time, frameTimestamp);
      }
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
    }
    if (!disposed && records.size > 0 && !requestingFrame) scheduleFrame();
  }

  function cancelPump() {
    if (!pumpScheduled) return;
    pumpGeneration += 1;
    const handle = pumpHandle;
    pumpScheduled = false;
    pumpHandle = null;
    pumpDue = 0;
    if (fallbackClearTimeout && handle !== null && handle !== undefined) {
      try { fallbackClearTimeout(handle); } catch { /* ignore */ }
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
    }
    ensurePump();
  }

  function ensurePump() {
    if (disposed || !usePump || running) return;
    if (records.size === 0) {
      cancelPump();
      return;
    }
    let earliest = Infinity;
    for (const rec of records.values()) {
      if (rec.due < earliest) earliest = rec.due;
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
      if (onError) {
        try { onError(err, 'timeout'); } catch { /* ignore */ }
      }
      return;
    }
    if (pumpScheduled && generation === pumpGeneration) {
      pumpHandle = handle === undefined ? null : handle;
    }
  }

  function scheduleFrame() {
    if (disposed || framePending || records.size === 0 || !hasPlatformFrame) return;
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
    if (!records.delete(id)) return;
    if (running) return;
    if (usePump) ensurePump();
  }

  function requestFrame(cb) {
    if (typeof cb !== 'function') throw new TypeError('requestFrame callback must be a function');
    if (hasPlatformFrame) {
      return platform.requestFrame((timestamp) => {
        cb(typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : now());
      });
    }
    return addRecord('frame', cb, 16, []);
  }

  function cancelFrame(id) {
    if (hasPlatformFrame) {
      if (platformCancel) {
        try { platformCancel(id); } catch { /* ignore platform cancel failures */ }
      }
      return;
    }
    clearTimer(id);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    records.clear();
    cancelPump();
    if (framePending && frameHandle !== null && platformCancel) {
      try { platformCancel(frameHandle); } catch { /* ignore */ }
    }
    framePending = false;
    frameHandle = null;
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

/**
 * Unified timer service exposed on the virtual window.
 * Uses the injected scheduler when provided (falling back to a platform queue
 * for missing primitives), tracks every task, and cancels them on dispose().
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

  function assertAlive() {
    if (disposed) throw new Error('AirWebHost is disposed');
  }

  function reportCallbackError(err, kind) {
    if (!onCallbackError) return;
    try { onCallbackError(err, kind); } catch { /* ignore error reporter failures */ }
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
      try { task.cancel(); } catch { /* ignore injected cancel failures */ }
    }
  }

  function scheduleTimeout(cb, delay, ...args) {
    assertAlive();
    if (typeof cb !== 'function') throw new TypeError('setTimeout callback must be a function');
    const id = nextId;
    nextId += 1;
    const task = { kind: 'timeout', cancel: null };
    tasks.set(id, task);
    let ran = false;
    const wrapped = () => {
      ran = true;
      if (!tasks.has(id)) return;
      tasks.delete(id);
      try { cb(...args); } catch (err) { reportCallbackError(err, 'timeout'); }
    };
    let primitive;
    try {
      primitive = rawSetTimeout(wrapped, normalizeDelay(delay), []);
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
    const d = normalizeDelay(delay);
    const task = { kind: 'interval', cancel: null };
    tasks.set(id, task);
    function arm() {
      if (disposed || !tasks.has(id)) return;
      let fired = false;
      const tick = () => {
        fired = true;
        if (disposed || !tasks.has(id)) return;
        task.cancel = null;
        try { cb(...args); } catch (err) { reportCallbackError(err, 'interval'); }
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
      try { cb(time); } catch (err) { reportCallbackError(err, 'animation-frame'); }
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
    const task = { kind: 'raf', cancel: null };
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
    for (const id of [...tasks.keys()]) cancelTask(id);
    tasks.clear();
    if (ownedQueue) ownedQueue.dispose();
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
