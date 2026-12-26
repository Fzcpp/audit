/**
 * Shared deterministic fakes for air-webhost tests (pure Node, no eval).
 */

export function createFakeScheduler(initialNow = 0) {
  let now = initialNow;
  let nextTimerId = 1;
  let nextFrameId = 1;
  let sequence = 0;
  const timers = new Map();
  const frames = new Map();
  const cancelledTimers = [];
  const cancelledFrames = [];

  function setTimeoutFn(cb, delay = 0, ...args) {
    const id = nextTimerId;
    nextTimerId += 1;
    const d = Number.isFinite(Number(delay)) && Number(delay) > 0 ? Number(delay) : 0;
    timers.set(id, { cb, args, due: now + d, seq: sequence });
    sequence += 1;
    return id;
  }

  function clearTimeoutFn(id) {
    cancelledTimers.push(id);
    timers.delete(id);
  }

  function requestFrameFn(cb) {
    const id = nextFrameId;
    nextFrameId += 1;
    frames.set(id, cb);
    return id;
  }

  function cancelFrameFn(id) {
    cancelledFrames.push(id);
    frames.delete(id);
  }

  function advance(ms) {
    const target = now + ms;
    let guard = 0;
    while (true) {
      let hit = null;
      for (const [id, rec] of timers) {
        if (rec.due > target) continue;
        if (hit === null || rec.due < hit.rec.due || (rec.due === hit.rec.due && rec.seq < hit.rec.seq)) {
          hit = { id, rec };
        }
      }
      if (!hit) break;
      timers.delete(hit.id);
      now = hit.rec.due;
      hit.rec.cb(...hit.rec.args);
      guard += 1;
      if (guard > 10000) throw new Error('fake scheduler advance guard exceeded');
    }
    now = target;
    return now;
  }

  function runFrames(timestamp) {
    const entries = [...frames.entries()];
    frames.clear();
    const time = typeof timestamp === 'number' ? timestamp : now;
    for (const [, cb] of entries) cb(time);
    return entries.length;
  }

  return {
    now() { return now; },
    setTimeout: setTimeoutFn,
    clearTimeout: clearTimeoutFn,
    requestFrame: requestFrameFn,
    cancelFrame: cancelFrameFn,
    advance,
    runFrames,
    pendingTimers() { return timers.size; },
    pendingFrames() { return frames.size; },
    timers,
    frames,
    cancelledTimers,
    cancelledFrames,
  };
}

export function createFakePlatform(options = {}) {
  let now = options.start === undefined ? 0 : options.start;
  let nextFrameId = 1;
  const frames = new Map();
  return {
    now() { return now; },
    requestFrame(cb) {
      const id = nextFrameId;
      nextFrameId += 1;
      frames.set(id, cb);
      return id;
    },
    cancelFrame(id) {
      frames.delete(id);
    },
    setNow(value) { now = value; },
    advanceNow(ms) { now += ms; },
    runFrames(timestamp) {
      const entries = [...frames.entries()];
      frames.clear();
      const time = typeof timestamp === 'number' ? timestamp : now;
      for (const [, cb] of entries) cb(time);
      return entries.length;
    },
    pendingFrames() { return frames.size; },
    frames,
  };
}

export function createRecordingEvaluator(handlers = {}) {
  const calls = [];
  function evaluate(code, context, meta) {
    const record = {
      code,
      meta: { ...meta },
      thisIsWindow: this === context,
      contextIsWindow: context === context.window,
      context,
    };
    calls.push(record);
    if (typeof handlers.before === 'function') handlers.before(record);
    if (typeof handlers.run === 'function') return handlers.run(record, code, context, meta);
    return undefined;
  }
  return { evaluate, calls };
}
