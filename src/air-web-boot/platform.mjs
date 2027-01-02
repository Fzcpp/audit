/**
 * Virtual document / window / platform helpers for air-web-boot (pure JS, no host globals).
 *
 * - `createFrameQueue()`: pending frame callback map used as the requestFrame/cancelFrame sink
 *   for the virtual webhost platform. Boot drains it once per tick before upload + assembly
 *   render, so game requestAnimationFrame callbacks and webhost timer pumps run first.
 * - `createBootClock({ now, virtual, startTime })` (M640): boot-level virtual clock.
 *   One monotonic tick instant shared by rAF drains, webhost timers, assembly
 *   frames and presents. Live mode passes the source through; virtual mode pins
 *   the instant so harnesses can scrub with `setTime`.
 * - `createBootPlatform(hostOrAccessor, queue, clock?)`: delegates the 13-method AirHostPlatform contract
 *   to the injected host (or a `() => host` accessor so a recreated owned host is picked up
 *   live) while routing requestFrame/cancelFrame into the boot queue and `now()` into the
 *   boot clock when one is supplied.
 * - `normalizeViewportInput`, `resolveInitialViewport`, `readPlatformViewport`: viewport parsing.
 * - `createFrameLoop(host, deps, onTick)`: raw host rAF loop used by boot.start(); the host's
 *   own requestFrame is used for the loop so draining the boot queue never recurses into it.
 */

import { AIR_WEB_BOOT_ERROR, airWebBootError, errorMessage } from './errors.mjs';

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

/**
 * Read the host platform viewport. `fallback` (default 800x600 dpr 1) applies only when the
 * host exposes no `getViewport()`; a throwing or invalid host viewport fails closed typed.
 */
export function readPlatformViewport(host, fallback = DEFAULT_BOOT_VIEWPORT) {
  if (host && typeof host.getViewport === 'function') {
    let raw;
    try {
      raw = host.getViewport();
    } catch (err) {
      throw airWebBootError(AIR_WEB_BOOT_ERROR.VIEWPORT_INVALID, `air-web-boot: host getViewport() failed: ${errorMessage(err)}`, { cause: err });
    }
    const parsed = normalizeViewportInput(raw);
    if (parsed) return parsed;
    throw airWebBootError(AIR_WEB_BOOT_ERROR.VIEWPORT_INVALID, 'air-web-boot: host getViewport() returned an invalid viewport', {
      cause: new TypeError('host getViewport() must return positive finite width/height/dpr'),
    });
  }
  return normalizeViewportInput(fallback) || { ...DEFAULT_BOOT_VIEWPORT };
}

/**
 * Resolve the boot viewport from an explicit option (object, function or `{width,height,dpr}`),
 * the host platform viewport, or the default. Invalid option shapes report `{ ok: false }`;
 * a throwing option/host function fails closed with a typed error carrying `cause`.
 */
export function resolveInitialViewport(viewportOption, host) {
  if (typeof viewportOption === 'function') {
    let value;
    try {
      value = viewportOption();
    } catch (err) {
      throw airWebBootError(AIR_WEB_BOOT_ERROR.VIEWPORT_INVALID, `air-web-boot: viewport option function threw: ${errorMessage(err)}`, { cause: err });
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
/**
 * Boot-level virtual clock (M640). One monotonic instant shared by every
 * consumer of a tick: game rAF arguments, webhost timers, the assembly
 * frame timestamp and the present step. Modes:
 *  - `live` (default): `now()` always reads the injected source (deps/host/
 *    env chain owned by boot), so existing callers observe identical values;
 *    `tick(ts)` still records the instant and clamps it against the last
 *    tick instant once a tick has happened - before the first tick `now()`
 *    is a pure pass-through and the seed does not floor the first explicit
 *    tick. `setTime` is virtual-only: in live mode it fails closed instead
 *    of half-pinning reads while arming the tick floor (M640 r1).
 *  - `virtual` (`options.virtualTime`): `now()` returns the pinned tick
 *    instant without consulting the source, so screenshot/present harnesses
 *    can scrub deterministically. `setTime(ts)` rewinds deliberately.
 *    Before the first tick or scrub with no `startTime` seed, the first
 *    `now()` read memoizes the source value once so init-time and game-script
 *    reads all observe one pinned instant instead of following a moving source
 *    until `render()` is first called (M680 C1).
 * `tick(ts?)` with any finite `ts` (including negative values, matching the
 * pre-M640 `render(ts)` pass-through) uses it verbatim as the candidate;
 * otherwise the pinned instant (virtual) or source value (live) is used.
 * A configured source that throws or returns a non-finite value fails closed
 * with a typed `AirWebBootError` carrying `cause` — never a 0 or last-instant
 * substitute.
 * Backwards movement from an established tick instant is clamped to that
 * instant (counted in `clampedTicks`); `setTime` is the only API that may
 * move backwards. `dispose()` is idempotent: afterwards `tick`/`setTime`
 * throw and `now()` keeps returning the instant captured at dispose in
 * both modes, so post-dispose diagnostics stay readable and stable.
 *
 * Held mode (M763, `hold: true`): `holdAt(ts)` freezes the game-visible
 * instant at the candidate of the episode's first gated tick; while held,
 * `tick(ts)` returns the frozen instant (candidates are absorbed, not
 * clamped-counted) and `now()` returns it in both modes. `releaseHold()`
 * grows `holdOffsetMs` by (raw candidate − raw freeze) and the clock
 * resumes from the frozen instant. After a release (M763 r2) raw-axis
 * candidates — live source readings and explicit stamps in live mode,
 * explicit stamps in virtual mode — are rebased by the accumulated
 * `holdOffsetMs` in `tick()`/`now()` (`game = raw − holdOffsetMs`), so
 * the first post-release frame reports the normal frame interval rather
 * than the whole hold gap as one giant delta; virtual pinned reads
 * already carry the game instant and stay untouched. Gate-budget code
 * keeps reading the raw wall via `rawNow()`. In virtual mode `setTime`
 * clears the accumulated offset (a deliberate scrub repositions on the
 * game axis, and while held also rewinds the frozen instant with it).
 */
export function createBootClock(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const source = typeof opts.now === 'function' ? opts.now : null;
  const virtual = opts.virtual === true;
  const seed = typeof opts.startTime === 'number' && Number.isFinite(opts.startTime) && opts.startTime >= 0
    ? opts.startTime
    : null;
  let current = seed;
  let hasTicked = false;
  let disposed = false;
  let frozenAtDispose = null;
  let ticks = 0;
  let clampedTicks = 0;
  let scrubs = 0;
  // M763 held mode (opt-in): while held, tick()/now() report the frozen
  // instant; the raw candidate keeps advancing so release can fold the
  // whole gap into holdOffsetMs (game-visible time resumes from frozen).
  const holdEnabled = opts.hold === true;
  let held = false;
  let heldAtMs = null;
  let holdOffsetMs = 0;
  let heldTicksCounted = 0;
  let heldRawBaseMs = null;
  let lastCandidateRaw = null;

  function readSource() {
    if (!source) {
      throw airWebBootError('AIR_WEB_BOOT_CLOCK_SOURCE_FAILED', 'air-web-boot: boot clock has no time source', {
        cause: new TypeError('boot clock source is not a function'),
      });
    }
    let v;
    try {
      v = source();
    } catch (err) {
      throw airWebBootError('AIR_WEB_BOOT_CLOCK_SOURCE_FAILED', `air-web-boot: boot clock source threw: ${errorMessage(err)}`, { cause: err });
    }
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw airWebBootError('AIR_WEB_BOOT_CLOCK_SOURCE_INVALID', 'air-web-boot: boot clock source returned a non-finite timestamp', {
        cause: new TypeError(`expected finite number timestamp, got ${typeof v}`),
      });
    }
    return v;
  }

  function rawNow() {
    if (disposed) return frozenAtDispose;
    if (virtual) {
      // While held, the raw standpoint is the last absorbed candidate:
      // the pinned `current` is the frozen game-visible instant, and
      // source readings never advance a virtual clock.
      if (held) return lastCandidateRaw === null ? heldAtMs : lastCandidateRaw;
      if (current === null) current = readSource();
      return current;
    }
    return readSource();
  }

  function now() {
    // Post-dispose reads are frozen at the dispose instant in both modes
    // (M640 r1): live mode must stop consulting the source here or
    // diagnostics silently drift after teardown.
    if (disposed) return frozenAtDispose;
    // M763: while held, game-visible reads stay at the frozen instant in
    // both modes (gate budget code reads rawNow() instead).
    if (held) return heldAtMs;
    if (virtual) {
      if (current === null) current = readSource();
      return current;
    }
    // Live mode stays a pure pass-through (pre-M640 semantics): every read
    // consults the source chain, and the tick floor below only clamps
    // explicit tick timestamps against the previous tick instant - never
    // against mid-init source readings pooled from layout/resize passes.
    // M763 r2: after a released hold folds into holdOffsetMs, live source
    // readings are raw wall, so game-visible now() rebase them by the
    // accumulated offset (`game = raw − holdOffsetMs`) instead of pinning
    // to `current` — which only held until the next tick and then let the
    // whole hold gap leak in as one giant delta. Rebased reads stay
    // monotonic against the frozen resume point (offset folded at release
    // time only grows), and tick() starts from the same rebased axis.
    const v = readSource();
    return holdEnabled && holdOffsetMs > 0 ? v - holdOffsetMs : v;
  }

  function assertAlive(op) {
    if (disposed) throw new Error(`air-web-boot: boot clock is disposed (${op})`);
  }

  // M763 r2: game-visible candidate for a raw-axis reading — subtract the
  // accumulated released-hold offset so the hold gap never reappears as a
  // delta. Applies to live source readings and to explicit stamps (live
  // and virtual), which callers supply on the raw axis. Virtual pinned
  // reads (no explicit stamp, not held) already carry the game instant and
  // are never rebased.
  function rebaseCandidate(raw, explicit) {
    if (!holdEnabled || holdOffsetMs <= 0 || raw === null) return raw;
    if (!explicit && virtual) return raw;
    return raw - holdOffsetMs;
  }

  function tick(timestamp) {
    assertAlive('tick');
    let candidate = null;
    let explicit = false;
    // Any finite caller timestamp is honored verbatim, including negatives:
    // pre-M640 `render(ts)` passed `typeof number && Number.isFinite(ts)`
    // straight through, and the clock preserves that contract instead of
    // silently substituting the source for negative inputs (M640 r1).
    // M763 r2 exception: in held mode with a folded offset, explicit stamps
    // arrive on the raw wall axis and are rebased (see rebaseCandidate) so
    // the first post-release tick reports the normal frame interval.
    if (typeof timestamp === 'number' && Number.isFinite(timestamp)) {
      candidate = timestamp;
      explicit = true;
    } else if (virtual) {
      // Pinned mode: a tick without an explicit instant keeps the current
      // virtual time (seeded from the source only before the first tick).
      candidate = current === null ? readSource() : current;
    } else {
      candidate = readSource();
    }
    lastCandidateRaw = candidate;
    const previous = current;
    if (!held) candidate = rebaseCandidate(candidate, explicit);
    // M763: held ticks absorb the candidate — the game-visible instant
    // stays frozen (no clamp counted: the candidate is intentionally
    // discarded, and releaseHold() will fold the gap into holdOffsetMs).
    // NOTE: `current` stays at the freeze point; the pre-hold previous
    // (the freeze) is what release-time math anchors on, so do not
    // rewrite it here — heldAtMs already carries the frozen instant.
    if (held) {
      ticks += 1;
      heldTicksCounted += 1;
      return { timestamp: heldAtMs, advanced: false, deltaMs: 0, held: true };
    }
    // The monotonic floor compares tick instants only (never a bare seed):
    // a source reading taken before any tick (init-time layout/resize
    // passes consult the source freely) must not poison a later
    // caller-supplied timestamp. In live mode an explicit timestamp below
    // the seed therefore still wins when no tick has happened yet.
    if (previous !== null && hasTicked && candidate < previous) {
      clampedTicks += 1;
      candidate = previous;
    }
    current = candidate;
    hasTicked = true;
    ticks += 1;
    return {
      timestamp: current,
      advanced: previous === null || current > previous,
      deltaMs: previous === null ? 0 : current - previous,
    };
  }

  function setTime(timestamp) {
    assertAlive('setTime');
    // Virtual-only scrub (M640 r1): arming the floor in live mode while
    // reads stay pass-through made `now()` ignore the scrub yet poison the
    // next explicit tick. Fail closed so callers opt into virtualTime to
    // pin reads instead of observing a half-scrubbed clock.
    if (!virtual) {
      throw new Error('air-web-boot: setVirtualTime requires a virtual boot clock (options.virtualTime); live now() is a pass-through and cannot be scrubbed');
    }
    if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp < 0) {
      throw new RangeError(`air-web-boot: setVirtualTime requires a finite non-negative timestamp, got ${String(timestamp)}`);
    }
    const previous = current;
    current = timestamp;
    hasTicked = true;
    scrubs += 1;
    // M763: a deliberate scrub repositions on the game axis and cancels
    // the accumulated hold offset (scrubbing is the only backwards-moving
    // API); while held it also rewinds the frozen instant with the clock
    // so the armed freeze tracks the scrubbed position.
    if (held) {
      heldAtMs = timestamp;
      heldRawBaseMs = timestamp;
      lastCandidateRaw = timestamp;
    }
    if (holdEnabled) holdOffsetMs = 0;
    return {
      timestamp: current,
      advanced: previous === null || current > previous,
      deltaMs: previous === null ? 0 : current - previous,
    };
  }

  // M763 hold control. `holdAt()` freezes at the episode's first gated
  // instant (boot passes that tick's candidate); `releaseHold()` folds
  // (raw candidate − frozen) into holdOffsetMs and resumes game-visible
  // time from the frozen point. Holding while already held, or releasing
  // while not held, is a no-op.
  function holdAt(timestamp) {
    assertAlive('holdAt');
    if (!holdEnabled) return { held: false, timestamp: current };
    if (held) return { held: true, timestamp: heldAtMs, heldTicks: heldTicksCounted };
    let freeze = null;
    let rawFreeze = null;
    if (typeof timestamp === 'number' && Number.isFinite(timestamp)) {
      freeze = timestamp;
      // Explicit stamps arrive on the raw wall axis; the game-visible
      // freeze is the rebased instant (M763 r2, repeat episodes).
      rawFreeze = timestamp;
      freeze = rebaseCandidate(timestamp, true);
    } else if (current !== null) {
      freeze = current;
      rawFreeze = current + holdOffsetMs;
    } else {
      const v = readSource();
      rawFreeze = v;
      freeze = rebaseCandidate(v, false);
    }
    held = true;
    heldAtMs = freeze;
    heldRawBaseMs = rawFreeze;
    lastCandidateRaw = rawFreeze;
    heldTicksCounted = 0;
    return { held: true, timestamp: heldAtMs };
  }

  function releaseHold(atTimestamp) {
    if (disposed) return { held: false, holdOffsetMs, timestamp: frozenAtDispose };
    if (!held) return { held: false, holdOffsetMs, timestamp: current };
    let rawCandidate = null;
    if (typeof atTimestamp === 'number' && Number.isFinite(atTimestamp)) rawCandidate = atTimestamp;
    else if (virtual) rawCandidate = lastCandidateRaw === null
      ? (current === null ? null : current + holdOffsetMs)
      : lastCandidateRaw;
    else rawCandidate = readSource();
    const frozen = heldAtMs === null ? 0 : heldAtMs;
    // Raw base: the raw instant the hold froze at. In live mode the raw
    // source keeps advancing past release, so gap is lastCandidateRaw
    // (or the explicit at-timestamp) minus the raw base; both sides are
    // on the raw axis (heldRawBaseMs carries rawFreeze from holdAt), so
    // the folded gap is holdOffsetMs-scale regardless of repeat episodes.
    let rawBase = heldRawBaseMs;
    if (rawBase === null) rawBase = frozen + holdOffsetMs;
    let gap = 0;
    if (rawCandidate !== null && rawCandidate !== undefined && Number.isFinite(rawCandidate) && rawCandidate > rawBase) {
      gap = rawCandidate - rawBase;
    } else if (lastCandidateRaw !== null && lastCandidateRaw > rawBase
      && (rawCandidate === null || rawCandidate === undefined || !Number.isFinite(rawCandidate))) {
      gap = lastCandidateRaw - rawBase;
    }
    holdOffsetMs += gap;
    held = false;
    heldAtMs = null;
    heldRawBaseMs = null;
    heldTicksCounted = 0;
    current = frozen;
    return { held: false, holdOffsetMs, timestamp: frozen, heldGapMs: gap };
  }

  function holdStats() {
    return {
      holdEnabled,
      held,
      heldAt: heldAtMs,
      holdOffsetMs,
      heldTicks: heldTicksCounted,
      lastCandidateRaw,
    };
  }

  function dispose() {
    if (disposed) return { disposed: true, alreadyDisposed: true };
    // Capture the last instant before freezing: the ticked value when one
    // exists, else a single final source read (throwing/non-finite sources
    // fail closed), else the seed when no source was configured.
    frozenAtDispose = current !== null
      ? current
      : (source ? readSource() : (seed === null ? 0 : seed));
    disposed = true;
    return { disposed: true, alreadyDisposed: false };
  }

  return {
    now,
    tick,
    setTime,
    dispose,
    isDisposed: () => disposed,
    isVirtual: () => virtual,
    getStats() {
      return {
        virtual,
        disposed,
        timestamp: now(),
        lastTickTimestamp: current,
        hasTicked,
        ticks,
        clampedTicks,
        scrubs,
        // M763: held-clock diagnostics (holdOffsetMs is the accumulated
        // raw − game-visible offset across released holds).
        holdEnabled,
        held,
        heldAt: heldAtMs,
        holdOffsetMs,
        heldTicks: heldTicksCounted,
        rawTimestamp: rawNow(),
      };
    },
    // M763 hold control (no-ops unless created with `hold: true`).
    holdAt,
    releaseHold,
    holdStats,
    isHeld: () => held,
    rawNow,
  };
}

export function createFrameQueue() {
  let nextId = 1;
  const pending = new Map();
  let added = 0;
  let cancelled = 0;
  let drained = 0;
  let invoked = 0;
  let callbackErrors = 0;
  let disposed = false;

  function add(cb) {
    if (typeof cb !== 'function') throw new TypeError('requestFrame requires a callback function');
    if (disposed) throw new Error('air-web-boot: frame queue is disposed');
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
    if (disposed) return { drained: 0, invoked: 0, errors: 0 };
    if (pending.size === 0) return { drained: 0, invoked: 0, errors: 0 };
    const entries = Array.from(pending.entries());
    pending.clear();
    drained += 1;
    let count = 0;
    let errors = 0;
    for (const [, cb] of entries) {
      // A callback may dispose the queue mid-drain; stop invoking the rest of
      // the snapshot once disposed (M680 Q1).
      if (disposed) break;
      count += 1;
      invoked += 1;
      try {
        cb(timestamp);
      } catch (err) {
        callbackErrors += 1;
        throw airWebBootError('AIR_WEB_BOOT_FRAME_CALLBACK_FAILED', `air-web-boot: frame callback failed: ${errorMessage(err)}`, { cause: err });
      }
    }
    return { drained: count, invoked: count, errors };
  }

  function clear() {
    pending.clear();
  }

  function dispose() {
    if (disposed) return { disposed: true, alreadyDisposed: true };
    disposed = true;
    pending.clear();
    return { disposed: true, alreadyDisposed: false };
  }

  return {
    add,
    cancel,
    drain,
    clear,
    dispose,
    isDisposed: () => disposed,
    size: () => pending.size,
    getStats() {
      return { added, cancelled, drained, invoked, callbackErrors, pending: pending.size, disposed };
    },
  };
}

/**
 * Boot platform wrapper over the injected host (or a host accessor function, so an
 * owned host recreated for WebGL2 context attributes is picked up live). Request frame
 * callbacks are queued into the supplied frame queue so the boot render pass controls
 * their ordering.
 */
export function createBootPlatform(hostOrAccessor, queue, clock = null) {
  const rawGetHost = typeof hostOrAccessor === 'function' ? hostOrAccessor : () => hostOrAccessor;
  const getHost = () => {
    try {
      return rawGetHost();
    } catch (err) {
      throw airWebBootError(AIR_WEB_BOOT_ERROR.HOST_FAILED, `air-web-boot: host accessor failed: ${errorMessage(err)}`, { cause: err });
    }
  };
  const platform = {};
  for (const name of PLATFORM_METHOD_NAMES) {
    if (name === 'requestFrame' || name === 'cancelFrame' || name === 'now') continue;
    const probe = getHost();
    if (probe && typeof probe[name] === 'function') {
      platform[name] = (...args) => {
        const activeHost = getHost();
        if (!activeHost || typeof activeHost[name] !== 'function') {
          throw airWebBootError(AIR_WEB_BOOT_ERROR.HOST_FAILED, `air-web-boot: host platform missing ${name}()`);
        }
        return activeHost[name](...args);
      };
    }
  }
  // M640: `now()` delegates to the boot clock when one is supplied so webhost
  // timers, assembly phase timing and the frame tick share one instant.
  // Live clock reads delegate to the clock source; without a clock the host
  // is consulted directly and a throwing/missing host now() fails closed.
  if (clock && typeof clock.now === 'function') {
    platform.now = () => clock.now();
  } else {
    const hostProbeNow = getHost();
    if (hostProbeNow && typeof hostProbeNow.now === 'function') {
      platform.now = () => {
        const activeHost = getHost();
        if (!activeHost || typeof activeHost.now !== 'function') {
          throw airWebBootError(AIR_WEB_BOOT_ERROR.HOST_FAILED, 'air-web-boot: host platform missing now()');
        }
        try {
          return activeHost.now();
        } catch (err) {
          throw airWebBootError(AIR_WEB_BOOT_ERROR.HOST_FAILED, `air-web-boot: host now() failed: ${errorMessage(err)}`, { cause: err });
        }
      };
    }
  }
  platform.requestFrame = (cb) => queue.add(cb);
  platform.cancelFrame = (id) => queue.cancel(id);
  const hostProbe = getHost();
  if (hostProbe && typeof hostProbe.publishDiagnostics === 'function') {
    platform.publishDiagnostics = (snapshot) => {
      const activeHost = getHost();
      if (!activeHost || typeof activeHost.publishDiagnostics !== 'function') {
        throw airWebBootError(AIR_WEB_BOOT_ERROR.HOST_FAILED, 'air-web-boot: host platform missing publishDiagnostics()');
      }
      try {
        return activeHost.publishDiagnostics(snapshot);
      } catch (err) {
        throw airWebBootError(AIR_WEB_BOOT_ERROR.HOST_FAILED, `air-web-boot: host publishDiagnostics() failed: ${errorMessage(err)}`, { cause: err });
      }
    };
  }
  if (hostProbe && typeof hostProbe.readDiagnostics === 'function') {
    platform.readDiagnostics = () => {
      const activeHost = getHost();
      if (!activeHost || typeof activeHost.readDiagnostics !== 'function') {
        throw airWebBootError(AIR_WEB_BOOT_ERROR.HOST_FAILED, 'air-web-boot: host platform missing readDiagnostics()');
      }
      try {
        return activeHost.readDiagnostics();
      } catch (err) {
        throw airWebBootError(AIR_WEB_BOOT_ERROR.HOST_FAILED, `air-web-boot: host readDiagnostics() failed: ${errorMessage(err)}`, { cause: err });
      }
    };
  }
  return platform;
}

/**
 * Frame loop driver over the raw host rAF (or injected deps.requestFrame/cancelFrame).
 * `start()` requests frames until `stop()`. Tick, scheduling and cancellation
 * failures fail closed: loop state is stopped deterministically and a typed
 * error carrying `cause` is thrown (never swallowed or rescheduled).
 */
export function createFrameLoop(host, deps, onTick, onError) {
  const request = deps && typeof deps.requestFrame === 'function'
    ? (cb) => deps.requestFrame(cb)
    : ((cb) => {
      if (!host || typeof host.requestFrame !== 'function') {
        throw airWebBootError(AIR_WEB_BOOT_ERROR.HOST_FAILED, 'host.requestFrame is unavailable');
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
        active = false;
        generation += 1;
        handle = null;
        if (typeof onError === 'function') {
          onError(err);
        }
        throw airWebBootError(AIR_WEB_BOOT_ERROR.FRAME_FAILED, `air-web-boot: frame loop tick failed: ${errorMessage(err)}`, { cause: err });
      }
      if (active && gen === generation) schedule();
    };
    let requested;
    try {
      requested = request(callback);
    } catch (err) {
      throw airWebBootError(AIR_WEB_BOOT_ERROR.HOST_FAILED, `air-web-boot: host requestFrame failed: ${errorMessage(err)}`, { cause: err });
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
      try {
        cancel(pending);
      } catch (err) {
        throw airWebBootError(AIR_WEB_BOOT_ERROR.HOST_FAILED, `air-web-boot: host cancelFrame failed: ${errorMessage(err)}`, { cause: err });
      }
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
