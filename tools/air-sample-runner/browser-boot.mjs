/**
 * Browser-side boot for the air sample runner (M553).
 *
 * Runs in a real headless Chrome page served by `serve-sample.mjs`. Builds the real browser
 * environment (document / window / performance / requestAnimationFrame / cancelAnimationFrame /
 * FontFace / fetch / createImageBitmap / ResizeObserver / Blob / DecompressionStream) from the page
 * globals, then calls `createAirGameBoot` from `/src/air-web-boot/index.mjs` with `baseUrl`
 * pointing at the sample game site (`<origin>/game/<id>/`). The boot defaults to the unified
 * persistent core (`/crates/audit-core/dist/audit_core.wasm`, with the `.wasm.br` twin enabled
 * through M109 mirror fallback); the legacy standalone shaper / layout kernel are fetched only
 * when a caller explicitly opts into the legacy path (`legacyWasm: true`, `shaperUrl` /
 * `?shaper=`, or explicit `shaperWasmBytes`). The original game page (HTML/CSS/scripts) is fetched through the
 * same origin; its scripts execute inside the virtual document (VirtualDocument + webhost),
 * while the real page document only ever hosts the single AIR screen canvas.
 *
 * Evidence surface: `window.__airSample` is the live sample record
 * `{ ready, error, diagnostics, zeroDom, frameCount, mode, baseUrl, runtimeErrors,
 * runtimeErrorCount, webhostErrorCount, qualityPin, audioRequested, bootOptions }` carrying two methods
 * (`refreshDiagnostics()` re-reads boot diagnostics, runtime error sources and DOM probe,
 * `dispose()` disposes the boot and removes the real-window error listeners); the JSON
 * fields are refreshed as the boot settles and `JSON.stringify(window.__airSample)`
 * serializes only the data fields. `qualityPin` (M738) records the deterministic-capture
 * pin the runner requested (`{ renderScale, autoQuality }`, `null` per unset axis) so the
 * report can state whether the capture ran pinned or at the game's live settings.
 * `audioRequested` (M812) records whether the WebAudio shim was requested for this boot
 * (`true` by the runner default, `false` only on explicit opt-out), and `bootOptions`
 * (M812) records the runner-forwarded boot flags (`{ holdClockWhileMediaGated }`, and
 * `audio` when explicitly set by the caller) so the Node report can attribute a capture.
 * `embedded` (M816) records the resolved iframe presentation (`true` by default; `false`
 * patches the virtual window's parent/top to itself before boot so hub-exit
 * affordances stay hidden, matching a standalone Chrome original), and
 * `frozenClockMs` (M816, null unless pinned) records the frozen-clock capture
 * seed forwarded as the boot's `virtualTime`, and `frozenClockDriver`
 * (`'installed'` / `'caller'` / null) plus `frozenClockFrames` record whether
 * the runner's deterministic frame driver synthesized the loop ticks from
 * that seed (M816 round 2: a seed alone is superseded by the first real host
 * rAF timestamp, so frozen mode installs `deps.requestFrame` sequencing
 * `seed + frameIndex * 16` and scrubs the boot clock per tick).
 * `minGameAgeMs` (M938, default 0 = legacy frame-count readiness) additionally
 * holds `ready` until the game-visible clock has advanced at least that far
 * past the stage-ready instant (right after `boot.start()`): in frozen mode
 * the runner pumps extra synthesized game-clock steps (`advanceGameClockStep`,
 * +16ms each on the shared driver clock + `boot.frameQueue.drain`, batched
 * with macrotask yields and finished by one presenting `boot.render`) after
 * `minFrames` is reached; in live mode it waits out real host frames.
 * `gameAgeMs` records the measured
 * game-clock age at readiness (null until the baseline exists), and
 * `gameAgePumpedFrames` counts the extra frozen ticks pumped. In frozen
 * mode a shared controllable clock (`createControllableClock`) is forwarded
 * as the boot's `options.clock` and advanced in lockstep with the frame
 * driver, so the boot clock source, the virtual `performance.now()` chain
 * and rAF callback timestamps all read the same advancing virtual timeline
 * (M928 fix targets 1–2). The `?min-game-age-ms=` runner query is read here
 * as a fallback when the page config carries no `minGameAgeMs`.
 *
 * M1485 frozen-clock post-steps parity: `advanceGameClockStep(boot,
 * stepOverrideMs)` accepts an exact partial delta (the final 4ms remainder of
 * a 900ms wait after 56 x 16ms steps), and `minGameAgeMs` is pumped with
 * exact remaining-distance chunks so `gameAgeMs` lands on the target with
 * 0ms overshoot (no lattice rounding, and no extra host rAF tick after the
 * target is reached). The frozen readability loop no longer scrubs the boot
 * clock to the NEXT lattice instant after a host frame: the clock stays at
 * the just-presented frame timestamp, so a minFrames=1 frozen readiness ends
 * with `boot.now() === seed` and a scripted click runs at the seed instant
 * (matching the original capture; first pump step -> seed + 16 with dt 16ms).
 * `window.__airSamplePauseFrozen()` re-stops a running boot loop if it was
 * somehow restarted while the paused flag was set. When the resolved
 * `pauseFrozenOnReady` flag is active (`options.pauseFrozenOnReady: true` or
 * the `?pause-frozen-on-ready=1` runner query, emitted by buildRunnerUrl only
 * for frozen step-bearing timeline runs) the readiness loop calls
 * `boot.stop()` and sets `frozenLoopState.paused = true` BEFORE the
 * presenting render / `sample.ready = true`, so no host rAF can tick the
 * frozen clock during the runner's ready poll + DOM probe window; zero-step
 * legacy frozen runs never set the flag. `window.__airSamplePauseFrozen()`
 * is then idempotent (`alreadyPaused: true`) and
 * `window.__airSampleResumeFrozen()` restarts the loop after the screenshot. When a frozen clock is
 * pinned the page also exposes
 * `window.__airSamplePauseFrozen()` / `__airSampleResumeFrozen()`,
 * `window.__airSamplePumpFrozen(ms, options)` (exact 16ms + remainder chunks
 * draining `boot.frameQueue` at each instant, microtask flush per step,
 * `GAME_AGE_PUMP_BATCH`-frame batched macrotask yields),
 * `window.__airSamplePresentFrozen()` (one presenting `boot.render` at the
 * reached instant, mirroring the original final `__advanceVirtual(0)` flush)
 * and `window.__airSampleFrozenState()` (`{ nowMs, paused, seedMs, driver }`).
 * The Node runner uses these to pump scripted `wait` / click-settle /
 * screenshot-settle steps and the post-steps `postStepsVirtualTarget` under
 * the frozen driver instead of wall-sleeping, leaving the host loop paused
 * through the final screenshot so host rAF ticks cannot drift the captured
 * virtual instant. `planFrozenStepsTimeline` (pure, from step-clock.mjs) is
 * re-exported here; its zero-step shape keeps `preStepsTarget ===
 * postStepsTarget === seed + advanceMs` identical to the previous single
 * readiness pump.
 * `window.__airSampleProbe()` returns the live page DOM probe (canvas count, visible non-canvas
 * elements) consumed by the Node CDP runner.
 *
 * Script evaluation: `createAirGameBoot` requires an injected evaluator. `evaluateGameScript`
 * compiles each game script with `new Function` (never ambient `eval` on the page global scope)
 * and shadows the standard browser globals as parameters bound to the *virtual* window, so bare
 * `document` / `window` / `location` / timer references inside game code resolve to the virtual
 * host instead of leaking into the real runner page. Standard Web APIs the virtual window does
 * not provide (`fetch`, `Request`, `URL`, `URLSearchParams`, `Headers`, `Response`, `Blob`,
 * `Image`, `getComputedStyle`, `queueMicrotask`, `atob`/`btoa`, event constructors, ...) fall
 * back to the injected ambient page globals instead of being shadowed to `undefined`; `fetch`
 * and `Request` are re-anchored at the game base URL so relative game asset URLs resolve under
 * `/game/<id>/` instead of the real runner page URL (`/runner`), while `fetch(request)` keeps
 * the Request as the fetch input so method/headers/body/credentials are preserved. Timers and
 * DOM remain exclusively virtual. `ResizeObserver` is wrapped virtual-safe (M762): the injected
 * native observer brand-rejects air-vnode virtual elements, so `observe` tries the native
 * observer first and falls back to a virtual subscription (one asynchronous initial entry)
 * instead of aborting the game script at boot. Each script element gets its own function scope (top-level
 * `var`/`let` do not leak between script elements the way a classic browser would share them);
 * bundled single-file games are unaffected.
 *
 * Script/runtime failures fail closed: `scriptErrors` defaults to `'throw'` (the upstream boot
 * default) and even with `'record'` the boot fails when diagnostics report failed scripts or
 * boot errors, so `window.__airSample.ready` is never `true` for a game whose scripts failed.
 * Post-boot runtime failures fail closed too: `boot.webhost.errors` (rAF / timer / interval /
 * lifecycle callbacks), virtual console error entries, listener exceptions routed through the
 * virtual event targets (document / window / element listeners, including `DOMContentLoaded`),
 * and real page window `error` / `unhandledrejection` events are accumulated into
 * `sample.runtimeErrors` (`runtimeErrorCount` / `webhostErrorCount`) and checked before
 * `sample.ready` is set. Each entry is `{ source, phase, message }`; `source` is one of
 * `webhost`, `virtual-console`, `virtual-event`, `virtual-document`, `virtual-window`,
 * `window`, `unhandledrejection`.
 *
 * Browser module: zero `node:` imports, no third-party dependencies. All host capabilities are
 * reached through the injected `globals` object (defaults to `globalThis`) so pure Node tests
 * can drive this module with a fake page.
 */

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import {
  planFrozenStepsTimeline,
  frozenStepPumpMs,
  frozenVirtualPumpDeltas,
  STEP_TIMELINE_DEFAULT_VIRTUAL_STEP_MS,
  STEP_TIMELINE_SCREENSHOT_SETTLE_MAX_MS,
  STEP_TIMELINE_SCREENSHOT_DEFAULT_SETTLE_MS,
} from './step-clock.mjs';

// M1485: frozen steps timeline planner helpers are re-exported here so both
// browser-boot consumers and tests can import the planner from either
// browser-boot.mjs or run-sample.mjs (single implementation: pure
// step-clock.mjs, zero node: imports).
export {
  planFrozenStepsTimeline,
  frozenStepPumpMs,
  frozenVirtualPumpDeltas,
  STEP_TIMELINE_DEFAULT_VIRTUAL_STEP_MS,
  STEP_TIMELINE_SCREENSHOT_SETTLE_MAX_MS,
  STEP_TIMELINE_SCREENSHOT_DEFAULT_SETTLE_MS,
};

export const SAMPLE_BROWSER_BOOT_VERSION = 'air-sample-browser-boot/1';
export const CORE_WASM_PATH = '/crates/audit-core/dist/audit_core.wasm';
export const CORE_WASM_BR_PATH = `${CORE_WASM_PATH}.br`;
export const LEGACY_SHAPER_WASM_PATH = '/crates/audit-font-shaper/dist/audit_font_shaper.wasm';
export const SYSTEM_FONTS_MANIFEST_PATH = '/fonts/manifest';
export const DEFAULT_SAMPLE_VIEWPORT = Object.freeze({ width: 1000, height: 900, dpr: 1 });
export const DEFAULT_MIN_FRAMES = 3;
export const DEFAULT_BOOT_TIMEOUT_MS = 15000;
export const MAX_RUNTIME_ERRORS = 32;

// M738 determinism: the render scales a game may offer in its own settings
// (boxhead video ladder). A runner pin outside the ladder is refused here as
// well as at the runner-page query layer so direct `bootSampleInPage` callers
// cannot upscale past native resolution either.
export const PINNABLE_RENDER_SCALES = Object.freeze([0.5, 0.75, 1]);

function snapPinnableRenderScale(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const snapped = PINNABLE_RENDER_SCALES.find((s) => Math.abs(s - n) < 1e-9);
  return snapped === undefined ? null : snapped;
}

// M816 (M796 gap #4): frozen-clock seed sanitiser, capped at one hour of
// virtual ms. `true` pins at 0; a finite non-negative number within the cap
// survives; anything else is null (live clock). Mirrors the runner-page
// query parser so direct `bootSampleInPage` callers cannot pin past the cap.
export const FROZEN_CLOCK_MAX_MS = 3600000;

export function sanitizeFrozenClockMs(value) {
  if (value === true) return 0;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > FROZEN_CLOCK_MAX_MS) return null;
  return value;
}

// M816 (M796 gap #4): resolved embedded presentation. Default `true` (the
// webhost always installs an embedded parent/top proxy). Only an explicit
// `embedded: false` option or `standalone: true` resolves standalone.
function resolveEmbeddedPresentation(options) {
  if (options.embedded === false || options.standalone === true) return false;
  return true;
}

// M816 round 2 (M796 gap #5): deterministic frozen-clock frame loop.
// `boot.start()` drives frames over the raw host rAF (real Chrome rAF in the
// runner), and the boot clock honors every finite explicit tick verbatim, so
// a `virtualTime` seed alone is superseded by the first real rAF timestamp
// and the capture lands at real elapsed time, not at the requested phase.
// In frozen mode the runner therefore owns frame scheduling: it installs a
// deterministic `deps.requestFrame` that defers each loop registration to a
// real host rAF (so the compositor still presents and CDP screenshots keep
// working) but invokes the tick callback with a synthesized timestamp from
// the frozen sequence `seed + frameIndex * stepMs`, and scrubs the boot
// clock via `boot.setVirtualTime` before each tick so `performance.now()` /
// the game rAF argument / the present instant all read the frozen phase.
// The sequence advances by exactly one step per *invoked* loop tick and is
// unbounded (no cap against the seed's hour ceiling — only the seed itself
// is capped), so long frame waits keep advancing deterministically instead
// of truncating. `cancelFrame` mirrors host cancellation so `boot.stop()` /
// `dispose()` drop the pending real rAF instead of leaking a tick.
// A caller-supplied `deps.requestFrame`/`cancelFrame` pair wins verbatim
// (the runner installs nothing and the boot keeps caller semantics); a
// single supplied half is completed with the host-scheduled pass-through
// so the loop never silently mixes synthesized and host timestamps.
export const FROZEN_CLOCK_FRAME_STEP_MS = 16;

// M938: minimum game-clock age before `ready` (default 0 keeps the legacy
// frame-count readiness exactly). The age is measured on the game-visible
// clock (`boot.now()`, falling back to the shared frozen driver clock)
// between the stage-ready instant (immediately after `boot.start()`) and
// the moment `ready` is published; the threshold is capped at one hour of
// virtual ms, mirroring the frozen-clock seed cap. Junk/negative/NaN/hostile
// values sanitise to 0 (never throw, never fabricate a wait).
export const MIN_GAME_AGE_MAX_MS = 3600000;
export const DEFAULT_MIN_GAME_AGE_MS = 0;
export const GAME_AGE_PUMP_BATCH = 12;

function minGameAgeNumberOrNull(value) {
  let n;
  try {
    n = typeof value === 'number' ? value : Number(value);
  } catch {
    return null;
  }
  return Number.isFinite(n) && n >= 0 && n <= MIN_GAME_AGE_MAX_MS ? n : null;
}

export function sanitizeMinGameAgeMs(value) {
  const n = minGameAgeNumberOrNull(value);
  return n === null ? DEFAULT_MIN_GAME_AGE_MS : n;
}

/**
 * Parse a `?min-game-age-ms=` runner query value (M938). Absent/junk values
 * resolve to the 0 default (legacy readiness), never a fabricated wait.
 */
export function parseMinGameAgeQueryValue(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return DEFAULT_MIN_GAME_AGE_MS;
  return sanitizeMinGameAgeMs(Number(raw.trim()));
}

/**
 * Resolve the effective minimum game age for one boot (M938): an explicit
 * valid `options.minGameAgeMs` wins; an explicit junk value falls through to
 * the runner-page `?min-game-age-ms=` query (read from the page globals,
 * since the generated runner page config may not carry the key); anything
 * else resolves to the 0 default. Never throws on hostile globals.
 */
export function resolveMinGameAgeMs(options, globals) {
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.minGameAgeMs !== undefined && opts.minGameAgeMs !== null) {
    const explicit = minGameAgeNumberOrNull(opts.minGameAgeMs);
    if (explicit !== null) return explicit;
  }
  try {
    const search = globals && globals.location && typeof globals.location.search === 'string'
      ? globals.location.search
      : '';
    if (search) {
      return parseMinGameAgeQueryValue(new URLSearchParams(search).get('min-game-age-ms'));
    }
  } catch {
    // Hostile location/search: fall through to the default.
  }
  return DEFAULT_MIN_GAME_AGE_MS;
}

const PAUSE_FROZEN_ON_READY_TRUE_VALUES = new Set(['1', 'true', 'on', 'yes']);
const PAUSE_FROZEN_ON_READY_FALSE_VALUES = new Set(['0', 'false', 'off', 'no', '']);

/**
 * M1485 R3: resolve the `pause-frozen-on-ready` flag for one boot. Explicit
 * valid boolean `options.pauseFrozenOnReady` wins; otherwise the runner-page
 * `?pause-frozen-on-ready=1` query (read from the page globals, same fallback
 * pattern as `resolveMinGameAgeMs` because the generated runner page config
 * does not carry the key) enables it. `buildRunnerUrl` only emits the query
 * for frozen step-bearing timeline runs, so zero-step legacy frozen runs
 * never set it. Junk values and hostile globals resolve to `false`.
 */
export function resolvePauseFrozenOnReady(options, globals) {
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.pauseFrozenOnReady === true) return true;
  if (opts.pauseFrozenOnReady === false) return false;
  try {
    const search = globals && globals.location && typeof globals.location.search === 'string'
      ? globals.location.search
      : '';
    if (search) {
      const raw = new URLSearchParams(search).get('pause-frozen-on-ready');
      if (typeof raw === 'string') {
        const value = raw.trim().toLowerCase();
        if (PAUSE_FROZEN_ON_READY_TRUE_VALUES.has(value)) return true;
        if (PAUSE_FROZEN_ON_READY_FALSE_VALUES.has(value)) return false;
      }
    }
  } catch {
    // Hostile location/search: fall through to false.
  }
  return false;
}

/**
 * Shared controllable clock for frozen captures (M938). `now()` returns the
 * current virtual instant; `advance(ms)` moves it forward by a positive
 * finite delta (junk deltas are no-ops, so `now()` never throws and never
 * goes backwards via `advance`); `set(ms)` scrubs to a finite non-negative
 * instant (the frame driver uses it to stay in lockstep with the tick
 * sequence). The seed sanitises exactly like a frozen-clock seed (junk
 * starts at 0). Forwarded to the boot as `options.clock`, this object is
 * the boot clock's source chain head, so pre-first-tick reads, the virtual
 * `performance.now()` chain and rAF timestamps share one timeline.
 */
export function createControllableClock(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const seed = sanitizeFrozenClockMs(opts.seed ?? opts.startTime ?? opts.frozenClockMs);
  let current = seed === null ? 0 : seed;
  let advances = 0;
  let sets = 0;
  return {
    now: () => current,
    advance(ms) {
      const delta = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : 0;
      current += delta;
      advances += 1;
      return current;
    },
    set(ms) {
      if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) {
        current = ms;
        sets += 1;
      }
      return current;
    },
    seed,
    getStats() {
      return { seed, now: current, advances, sets };
    },
  };
}

/**
 * Read the game-visible instant for age accounting (M938): `boot.now()`
 * first (the boot virtual clock both `performance.now()` and rAF timestamps
 * already follow), then the shared frozen driver clock. Hostile/throwing
 * clocks degrade to `null` (never throws).
 */
export function bootNowMs(boot, clock) {
  try {
    if (boot && typeof boot.now === 'function') {
      const v = boot.now();
      if (typeof v === 'number' && Number.isFinite(v)) return v;
    }
  } catch {
    // Fall through to the shared clock.
  }
  try {
    if (clock && typeof clock.now === 'function') {
      const v = clock.now();
      if (typeof v === 'number' && Number.isFinite(v)) return v;
    }
  } catch {
    // No readable game clock.
  }
  return null;
}

export function createFrozenFrameDriver(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const seed = sanitizeFrozenClockMs(opts.seed ?? opts.frozenClockMs ?? opts.virtualTime);
  const stepMs = typeof opts.stepMs === 'number' && Number.isFinite(opts.stepMs) && opts.stepMs > 0
    ? opts.stepMs
    : FROZEN_CLOCK_FRAME_STEP_MS;
  const schedule = typeof opts.schedule === 'function'
    ? opts.schedule
    : (typeof opts.requestHostFrame === 'function'
      ? opts.requestHostFrame
      : (typeof opts.requestAnimationFrame === 'function' ? opts.requestAnimationFrame : null));
  const cancelHost = typeof opts.cancelHostFrame === 'function'
    ? opts.cancelHostFrame
    : (typeof opts.cancelAnimationFrame === 'function' ? opts.cancelAnimationFrame : null);
  const sharedClock = opts.clock && typeof opts.clock === 'object' && typeof opts.clock.now === 'function'
    && typeof opts.clock.advance === 'function' && typeof opts.clock.set === 'function'
    ? opts.clock
    : null;
  let frameIndex = 0;
  let nextId = 1;
  const pending = new Map();
  let disposed = false;

  function timestampForIndex(index) {
    return (seed === null ? 0 : seed) + index * stepMs;
  }

  // M938: keep the shared controllable clock on the frozen sequence — the
  // instant the tick callback is about to present. Best-effort only.
  function syncSharedClock(instant) {
    if (!sharedClock) return;
    try { sharedClock.set(instant); } catch { /* ignore */ }
  }

  function requestFrame(callback) {
    if (disposed) throw new Error('air-sample-runner: frozen frame driver is disposed');
    if (typeof callback !== 'function') throw new TypeError('requestFrame requires a callback function');
    const id = nextId;
    nextId += 1;
    let hostId = null;
    const fire = () => {
      if (disposed || !pending.has(id)) return;
      pending.delete(id);
      const index = frameIndex;
      frameIndex += 1;
      syncSharedClock(timestampForIndex(index));
      callback(timestampForIndex(index));
    };
    pending.set(id, { callback, fire, hostId });
    if (schedule) {
      try {
        hostId = schedule(fire);
      } catch {
        hostId = null;
      }
      const rec = pending.get(id);
      if (rec) rec.hostId = hostId;
    } else {
      // No host scheduler available (pure-Node fakes): still defer to a
      // macrotask so start()/stop() ordering matches a real rAF. The tick
      // timestamp stays synthesized from the frozen sequence either way.
      const timer = setTimeout(fire, 0);
      const rec = pending.get(id);
      if (rec) rec.hostId = timer;
    }
    return id;
  }

  function cancelFrame(id) {
    const rec = pending.get(id);
    if (!rec) return false;
    pending.delete(id);
    if (cancelHost && rec.hostId !== null && rec.hostId !== undefined) {
      try { cancelHost(rec.hostId); } catch { /* ignore */ }
    } else if (!schedule && rec.hostId !== null && rec.hostId !== undefined) {
      try { clearTimeout(rec.hostId); } catch { /* ignore */ }
    }
    return true;
  }

  // Scrub the boot clock to the instant the *next* loop tick will present,
  // so reads between frames (e.g. the runner's own settle poll) observe the
  // frozen phase the screenshot is about to capture. Best-effort only:
  // fake boots without setVirtualTime, disposed boots, and live clocks
  // (caller supplied virtualTime=false) simply skip the scrub.
  function syncBootClock(boot) {
    // M938: the shared clock always tracks the next presented instant, even
    // when the boot cannot be scrubbed (live/caller/fake boots).
    syncSharedClock(timestampForIndex(frameIndex));
    if (!boot || typeof boot.setVirtualTime !== 'function') return false;
    try {
      boot.setVirtualTime(timestampForIndex(frameIndex));
      return true;
    } catch {
      return false;
    }
  }

  // M938: pump exactly one extra synthesized frame tick *without* a host
  // frame: advance the frozen sequence by one step, keep the shared
  // controllable clock and the boot clock on the new instant, and invoke
  // the pending loop registration (if any) with that timestamp. Returns the
  // new instant, or `null` when disposed. The pending registration is
  // consumed exactly like a host-fired tick, so the boot loop re-registers
  // through the host scheduler for its next frame as usual.
  function advanceOneFrame(boot) {
    if (disposed) return null;
    let rec = null;
    for (const candidate of pending.values()) {
      rec = candidate;
      break;
    }
    if (rec) {
      // Detach the host handle first so a real host rAF cannot double-fire
      // the same registration after the pump consumed it. The pump presents
      // exactly the instant a host firing would have presented next, so the
      // clock shared with the game advances by one frozen step only.
      if (cancelHost && rec.hostId !== null && rec.hostId !== undefined) {
        try { cancelHost(rec.hostId); } catch { /* ignore */ }
      } else if (!schedule && rec.hostId !== null && rec.hostId !== undefined) {
        try { clearTimeout(rec.hostId); } catch { /* ignore */ }
      }
      rec.fire();
    } else {
      // No registration pending: still step the frozen sequence by one so
      // successive pumps keep the clock moving (e.g. a boot whose loop
      // registered nothing yet). The clock tracks this instant.
      const instant = timestampForIndex(frameIndex);
      frameIndex += 1;
      syncSharedClock(instant);
    }
    if (boot) syncBootClock(boot);
    return timestampForIndex(frameIndex - 1);
  }

  // M938: advance the game-visible clock by one frozen step and run the
  // game's rAF callbacks (`boot.frameQueue.drain`) at that exact instant
  // WITHOUT invoking a full AIR `boot.render` (layout + assembly + present)
  // on every intermediate tick. On software GL (SwiftShader) full AIR frames
  // cost ~1s of wall time each, whereas queueing game ticks directly paces
  // the GPU at its own raster throughput (~16s for 94 ticks) instead of
  // ~100s. The boot's own frame-loop registration in `pending` is left
  // untouched so its host-rAF chain never breaks; `frameIndex` moves strictly
  // past the pumped instant so any host tick that fires on a yield continues
  // forward on the frozen lattice and never rewinds `boot.now()`. Boots
  // without a `frameQueue` (minimal fakes) fall back to `advanceOneFrame`.
  //
  // M1485: `stepOverrideMs` allows an exact partial delta (e.g. the 4ms
  // remainder of a 900ms wait after 56 x 16ms steps) to advance the
  // game-visible clock by exactly that delta instead of snapping up to the
  // next full lattice instant. `frameIndex` still moves strictly past the
  // reached instant (floor((stepInstant - seed) / stepMs) + 1) so a later
  // host rAF tick presents at the next lattice instant strictly AFTER the
  // partial pump and can never rewind `boot.now()`.
  function advanceGameClockStep(boot, stepOverrideMs) {
    if (disposed) return null;
    const override = typeof stepOverrideMs === 'number' && Number.isFinite(stepOverrideMs) && stepOverrideMs > 0
      ? stepOverrideMs
      : null;
    const delta = override === null ? stepMs : override;
    const curNow = bootNowMs(boot, sharedClock);
    const nextScheduled = timestampForIndex(frameIndex);
    const stepInstant = curNow !== null ? curNow + delta : nextScheduled;
    syncSharedClock(stepInstant);
    if (boot && typeof boot.setVirtualTime === 'function') {
      try { boot.setVirtualTime(stepInstant); } catch { /* ignore */ }
    }
    const seedBase = seed === null ? 0 : seed;
    const minIndex = Math.floor((stepInstant - seedBase) / stepMs) + 1;
    if (Number.isFinite(minIndex) && frameIndex < minIndex) frameIndex = minIndex;
    const queue = boot && boot.frameQueue;
    if (queue && typeof queue.drain === 'function') {
      try { queue.drain(stepInstant); } catch { /* queue implementations absorb callback errors */ }
      return stepInstant;
    }
    advanceOneFrame(boot);
    return stepInstant;
  }

  function dispose() {
    if (disposed) return { disposed: true, alreadyDisposed: true };
    disposed = true;
    for (const id of [...pending.keys()]) cancelFrame(id);
    pending.clear();
    return { disposed: true, alreadyDisposed: false };
  }

  return {
    requestFrame,
    cancelFrame,
    syncBootClock,
    advanceOneFrame,
    advanceGameClockStep,
    clock: sharedClock,
    dispose,
    isDisposed: () => disposed,
    timestampForIndex,
    getStats() {
      return {
        seed,
        stepMs,
        frameIndex,
        pending: pending.size,
        disposed,
        nextTimestamp: timestampForIndex(frameIndex),
      };
    },
  };
}

/**
 * M1485: synchronous exact frozen-clock pump helper. Advances the
 * game-visible clock by exactly `ms` using `driver.advanceGameClockStep` in
 * `stepMs` chunks plus a shortened final remainder (900 -> 56 x 16 + 4),
 * draining the game's rAF queue / virtual timers at every chunk instant
 * without a host frame. The browser page hook
 * (`window.__airSamplePumpFrozen`) uses the same chunking with microtask
 * flushes and batched macrotask yields for real hosts; this export lets pure
 * Node tests drive the exact same pump logic without a browser.
 *
 * Returns `{ ok, pumpedMs, pumpedFrames, virtualNowMs, ... }`; never throws
 * on hostile `ms` (invalid values return `ok: false`).
 */
export function pumpFrozenVirtualClock(driver, boot, ms, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const total = typeof ms === 'number' ? ms : Number(ms);
  if (!Number.isFinite(total) || total < 0 || total > FROZEN_CLOCK_MAX_MS) {
    return { ok: false, error: 'invalid-ms', pumpedMs: 0, pumpedFrames: 0, virtualNowMs: null };
  }
  if (!driver || typeof driver.advanceGameClockStep !== 'function') {
    return { ok: false, error: 'frozen-driver-unavailable', pumpedMs: 0, pumpedFrames: 0, virtualNowMs: null };
  }
  let stepMs = STEP_TIMELINE_DEFAULT_VIRTUAL_STEP_MS;
  if (typeof opts.stepMs === 'number' && Number.isFinite(opts.stepMs) && opts.stepMs > 0) {
    stepMs = opts.stepMs;
  } else if (typeof driver.getStats === 'function') {
    const stats = driver.getStats();
    if (stats && typeof stats.stepMs === 'number' && stats.stepMs > 0) stepMs = stats.stepMs;
  }
  let remaining = total;
  let pumpedFrames = 0;
  let lastInstant = null;
  while (remaining > 1e-9) {
    const delta = Math.min(stepMs, remaining);
    const instant = driver.advanceGameClockStep(boot, delta);
    if (instant === null) {
      return {
        ok: false,
        error: 'frozen-driver-disposed',
        pumpedMs: total - remaining,
        pumpedFrames,
        virtualNowMs: lastInstant !== null ? lastInstant : bootNowMs(boot, driver.clock),
      };
    }
    lastInstant = instant;
    remaining = Math.max(0, remaining - delta);
    pumpedFrames += 1;
    if (typeof opts.onFrame === 'function') {
      try { opts.onFrame(instant, pumpedFrames); } catch { /* observer failures ignore */ }
    }
  }
  const nowMs = bootNowMs(boot, driver.clock);
  return {
    ok: true,
    pumpedMs: total,
    pumpedFrames,
    virtualNowMs: nowMs !== null ? nowMs : lastInstant,
  };
}

/**
 * Present the virtual game window as standalone (M816, M796 gap #4): patch
 * `win.parent` / `win.top` to the window itself *before* any game script
 * runs, so iframe checks (`window.parent !== window`) read top-level exactly
 * like a standalone Chrome original and hub-exit affordances stay hidden
 * (boxhead's embedded-only「返回游戏厅」label swap, fruit-ninja's footer exit
 * button). The embedded parent proxy (and its postMessage sink) is left
 * untouched — only the window's own parent/top references move, mirroring
 * the self-references a top-level window carries. Best-effort: a frozen or
 * throwing window keeps its presentation and boot proceeds (the resolved
 * flag is still recorded on the sample). Returns true when the patch took.
 */
export function applyStandalonePresentationToVirtualWindow(winRef) {
  if (!isObjectLike(winRef)) return false;
  try {
    winRef.parent = winRef;
  } catch { /* frozen window: keep the embedded presentation */ }
  try {
    winRef.top = winRef;
  } catch { /* frozen window: keep the embedded presentation */ }
  return winRef.parent === winRef && winRef.top === winRef;
}

// Stage canvas ids preferred by `readStageBackingSize` (M738 round 2): a
// game-owned renderer canvas on the real page (`#stage` for boxhead) beats
// the AIR host canvas (`#air-canvas`), whose backing only reflects the
// boot-time screen size. When neither preferred id is sized, the largest
// visible canvas wins; visibility uses the same rect + computed-style check
// as the zero-DOM probe below.
const STAGE_BACKING_CANVAS_IDS = Object.freeze(['stage', 'air-canvas']);

/**
 * Pick the stage canvas for a backing read (shared by `readStageBackingSize`
 * and the zero-DOM probe's `stageBacking`, M738 round 2): preferred id
 * (`#stage`, then `#air-canvas`) with a sized backing, else the largest
 * visible sized canvas, else null. `sized` is `width > 0 && height > 0`.
 */
function pickStageCanvas(canvases, doc) {
  const sized = (c) => c && typeof c.width === 'number' && Number.isFinite(c.width) && c.width > 0
    && typeof c.height === 'number' && Number.isFinite(c.height) && c.height > 0;
  for (const id of STAGE_BACKING_CANVAS_IDS) {
    const found = (canvases || []).find((c) => c && String(c.id) === id && sized(c));
    if (found) return found;
  }
  let best = null;
  for (const canvas of canvases || []) {
    if (!sized(canvas) || !isVisiblyRendered(canvas, doc)) continue;
    if (!best || canvas.width * canvas.height > best.width * best.height) best = canvas;
  }
  return best;
}

/**
 * Live stage backing size read from the real stage canvas (`#stage` when a
 * game-owned renderer canvas exists, else `#air-canvas`, else the largest
 * visible canvas): `{ width, height, clientWidth, clientHeight, canvasId }`
 * with finite-or-null values, or `null` when no canvas exists yet. Unlike the
 * boot's `screenCanvasSize` snapshot (sized once at boot), this reads the
 * canvas's *current* backing store, so a game that resized its stage after
 * boot (boxhead `renderer.setSize` / auto-quality pixel-ratio changes) is
 * reported at the size the screenshot actually captured.
 */
export function readStageBackingSize(documentRef) {
  const doc = documentRef;
  if (!doc || typeof doc.getElementsByTagName !== 'function') return null;
  let canvases = [];
  try {
    canvases = Array.from(doc.getElementsByTagName('canvas') || []);
  } catch {
    return null;
  }
  const canvas = pickStageCanvas(canvases, doc);
  if (!canvas) return null;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
  return {
    width: num(canvas.width),
    height: num(canvas.height),
    clientWidth: num(canvas.clientWidth),
    clientHeight: num(canvas.clientHeight),
    canvasId: canvas.id !== undefined && canvas.id !== null && String(canvas.id) !== '' ? String(canvas.id) : null,
  };
}

const SAMPLE_ERROR_CODES = Object.freeze({
  BASE_URL_REQUIRED: 'SAMPLE_BASE_URL_REQUIRED',
  ENV_UNAVAILABLE: 'SAMPLE_ENV_UNAVAILABLE',
  FETCH_UNAVAILABLE: 'SAMPLE_FETCH_UNAVAILABLE',
  SHAPER_FETCH_FAILED: 'SAMPLE_SHAPER_FETCH_FAILED',
  FRAME_TIMEOUT: 'SAMPLE_BOOT_TIMEOUT',
  SCRIPT_FAILED: 'SAMPLE_SCRIPT_FAILED',
});

function sampleError(code, message, cause) {
  const err = new Error(message);
  err.name = 'AirSampleBootError';
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

function errorMessageOf(err) {
  if (err && typeof err.message === 'string') return err.message;
  return String(err);
}

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function safeJsonClone(value) {
  if (value === null || value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return null;
  }
}

function measuredMsOrNullBoot(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

function firstMeasuredMsBoot(...values) {
  for (const v of values) {
    const n = measuredMsOrNullBoot(v);
    if (n !== null) return n;
  }
  return null;
}

/**
 * Publish the boot's measured last-frame timings on the sample record
 * (`sample.timings`, refreshed by every `refresh()`). Sources mirror the
 * Node report shaper: flat `diagnostics.lastFrame`, then `diagnostics.timing`,
 * then the nested `lastFrame.timing`, then the assembly `lastFrame` mirrors.
 * `glUploadMs` aliases the measured `uploadMs`. `planMs`/`backdropMs` have no
 * dedicated boot phase timer (plan-build+pack folds into `buildMs`; backdrop
 * work runs inside the draw segment), so they read a published field when one
 * exists and otherwise stay honest `null` beside the retained `buildMs`.
 * Unmeasured/junk values stay `null`, never fabricated `0` (a measured `0`
 * with `layoutRan` distinguishes an idle frame from a missing sample).
 */
export function shapeBootTimings(diag) {
  const d = isObjectLike(diag) ? diag : null;
  const lastFrame = d && isObjectLike(d.lastFrame) ? d.lastFrame : null;
  const timing = d && isObjectLike(d.timing) ? d.timing : null;
  const nestedTiming = lastFrame && isObjectLike(lastFrame.timing) ? lastFrame.timing : null;
  const assembly = d && isObjectLike(d.assembly) ? d.assembly : null;
  const asmDiag = assembly && isObjectLike(assembly.diagnostics) ? assembly.diagnostics : null;
  const asmStats = assembly && isObjectLike(assembly.stats) ? assembly.stats : null;
  const asmLastFrame = (asmDiag && isObjectLike(asmDiag.lastFrame) ? asmDiag.lastFrame : null)
    || (asmStats && isObjectLike(asmStats.lastFrame) ? asmStats.lastFrame : null);
  const asmTiming = (asmDiag && isObjectLike(asmDiag.timing) ? asmDiag.timing : null)
    || (asmStats && isObjectLike(asmStats.timing) ? asmStats.timing : null);
  const read = (key) => [
    lastFrame ? lastFrame[key] : undefined,
    timing ? timing[key] : undefined,
    nestedTiming ? nestedTiming[key] : undefined,
    asmLastFrame ? asmLastFrame[key] : undefined,
    asmTiming ? asmTiming[key] : undefined,
  ];
  const layoutRanValue = [lastFrame, nestedTiming, asmLastFrame]
    .map((src) => (src ? src.layoutRan : undefined))
    .find((v) => typeof v === 'boolean');
  return {
    frameMs: firstMeasuredMsBoot(...read('frameMs')),
    layoutMs: firstMeasuredMsBoot(...read('layoutMs')),
    layoutRan: layoutRanValue === undefined ? null : layoutRanValue,
    planMs: firstMeasuredMsBoot(...read('planMs')),
    buildMs: firstMeasuredMsBoot(...read('buildMs')),
    glUploadMs: firstMeasuredMsBoot(...read('glUploadMs'), ...read('uploadMs')),
    uploadMs: firstMeasuredMsBoot(...read('uploadMs'), ...read('glUploadMs')),
    drawMs: firstMeasuredMsBoot(...read('drawMs')),
    backdropMs: firstMeasuredMsBoot(...read('backdropMs')),
    wallToSettled: null,
  };
}

function nowMsFrom(globals) {
  const perf = globals && globals.performance;
  if (perf && typeof perf.now === 'function') {
    try {
      const v = perf.now();
      if (typeof v === 'number' && Number.isFinite(v)) return v;
    } catch {
      // Fall through to Date.now.
    }
  }
  return Date.now();
}

/**
 * Resolve the unified core wasm URL for a game base URL. Absolute http(s) base URLs contribute
 * their origin; anything else falls back to a same-origin absolute path. Mirrors the legacy
 * shaper resolver below and `resolveCoreWasmUrlCandidates` in `src/air-web-boot/resources.mjs`.
 */
export function resolveCoreWasmUrl(baseUrl) {
  if (typeof baseUrl === 'string' && /^https?:\/\//i.test(baseUrl)) {
    try {
      const origin = new URL(baseUrl).origin;
      if (origin && origin !== 'null') return `${origin}${CORE_WASM_PATH}`;
    } catch {
      // Fall through to the relative absolute path.
    }
  }
  return CORE_WASM_PATH;
}

/**
 * Resolve the legacy standalone FontShaper wasm URL for a game base URL. Kept only for the
 * explicit legacy opt-in (`legacyWasm: true` / `?shaper=`); the default boot path uses the
 * unified core (`resolveCoreWasmUrl`) and never fetches this standalone artifact.
 */
export function resolveShaperWasmUrl(baseUrl) {
  if (typeof baseUrl === 'string' && /^https?:\/\//i.test(baseUrl)) {
    try {
      const origin = new URL(baseUrl).origin;
      if (origin && origin !== 'null') return `${origin}${LEGACY_SHAPER_WASM_PATH}`;
    } catch {
      // Fall through to the relative absolute path.
    }
  }
  return LEGACY_SHAPER_WASM_PATH;
}

/**
 * Wrap a fetch function so relative URLs resolve against the game base URL instead of the
 * runner page URL (the virtual game location is `<origin>/game/<id>/`, the real page is
 * `/runner`). Absolute and special-scheme URLs pass through `new URL` unchanged. Request
 * inputs stay Request objects (passing the original request through, or rebasing it with
 * `RequestCtor` only when its URL is not already under the base) so method, headers, body,
 * credentials and signal survive; the caller's `init` is forwarded.
 */
export function createBaseResolvingFetch(fetchFn, baseUrl, RequestCtor) {
  if (typeof fetchFn !== 'function') {
    throw new TypeError('createBaseResolvingFetch requires a fetch function');
  }
  const hasBase = typeof baseUrl === 'string' && baseUrl.length > 0;
  const resolveUrl = (value) => {
    if (!hasBase) return value;
    try {
      return new URL(value, baseUrl).href;
    } catch {
      return value;
    }
  };
  return function baseResolvingFetch(url, init) {
    if (typeof url === 'string') {
      return fetchFn(resolveUrl(url), init);
    }
    if (isObjectLike(url) && typeof url.url === 'string') {
      const resolved = resolveUrl(url.url);
      if (resolved !== url.url && typeof RequestCtor === 'function') {
        try {
          return fetchFn(new RequestCtor(resolved, url), init);
        } catch {
          // Uncopyable request: fall through to the original request so its fields survive.
        }
      }
      return fetchFn(url, init);
    }
    return fetchFn(url, init);
  };
}

/**
 * Wrap a Request constructor so relative URL inputs resolve against the virtual game base URL
 * (`<origin>/game/<id>/`) instead of the real runner page URL (`/runner`). Three.js FileLoader
 * calls `new Request(relativeAssetUrl, init)`; the native constructor resolves against the real
 * page document, dropping the `/game/<id>/` mount prefix (404s). Absolute URLs and non-string
 * Request inputs pass through unchanged.
 */
export function createBaseResolvingRequest(RequestCtor, baseUrl) {
  if (typeof RequestCtor !== 'function') return null;
  const hasBase = typeof baseUrl === 'string' && baseUrl.length > 0;
  const resolveUrl = (value) => {
    if (!hasBase || typeof value !== 'string' || value.length === 0) return value;
    try {
      return new URL(value, baseUrl).href;
    } catch {
      return value;
    }
  };
  const resolveInput = (input) => {
    if (typeof input === 'string') return resolveUrl(input);
    if (isObjectLike(input) && typeof input.href === 'string' && typeof input.protocol === 'string' && typeof input.pathname === 'string') {
      return resolveUrl(input.href);
    }
    return input;
  };
  try {
    class BaseResolvingRequest extends RequestCtor {
      constructor(input, init) {
        super(resolveInput(input), init);
      }
    }
    try {
      Object.defineProperty(BaseResolvingRequest, 'name', { value: 'Request', configurable: true });
    } catch {
      // Keep the default class name when the constructor is not configurable.
    }
    return BaseResolvingRequest;
  } catch {
    const fallbackRequest = function Request(input, init) {
      return new RequestCtor(resolveInput(input), init);
    };
    return fallbackRequest;
  }
}

/**
 * Wrap a ResizeObserver constructor so observing a non-native (air-vnode virtual) element never
 * aborts game boot (M762; M755 fruit-ninja in real Chrome). A native observer brand-rejects
 * virtual elements — `observe(app)` throws a TypeError before paint — so the wrapper:
 *   - forwards native-element observes to a lazily created native observer with the caller's
 *     callback (entries pass through untouched), unobserving a never-natively-observed target
 *     as a no-op and disconnecting the native observer when nothing native remains;
 *   - subscribes virtual elements virtually: one asynchronous initial entry built from the
 *     element's current rect (matching Chrome's first-report contract), then size changes are
 *     polled on `options.onFrame` (`requestAnimationFrame` by default) and reported when the
 *     content size changes — mirroring the shim's observe-once behavior without throwing;
 *   - catches a native `observe` rejection and re-subscribes that target virtually, so even a
 *     native-looking target the host realm rejects cannot kill the script.
 * Options: `onFrame(cb)` frame hook (default: ambient
 * `requestAnimationFrame` when present, else a `setTimeout` fallback), `scheduleMicrotask(fn)`
 * (default `queueMicrotask` when present), `maxVirtualTargets` (cap on virtual polling fan-out,
 * default 64; excess virtual observes subscribe silently and never report). Returns `null` when
 * there is no native constructor to wrap and no virtual subscription is possible — callers treat
 * that as "ResizeObserver unavailable", matching the pre-shim behavior.
 *
 * Why not a pure virtual-only ResizeObserver? `createBrowserHost.onResize` observes the real
 * screen canvas through `env.ResizeObserver`; routing that through a purely virtual shim would
 * silently degrade host resize to window-resize. The hybrid wrapper keeps real elements native.
 */
export function createVirtualSafeResizeObserver(NativeResizeObserver, options = {}) {
  const opts = isObjectLike(options) ? options : {};
  const scheduleMicrotask = typeof opts.scheduleMicrotask === 'function' ? opts.scheduleMicrotask
    : (typeof queueMicrotask === 'function' ? (fn) => queueMicrotask(fn) : (fn) => { Promise.resolve().then(fn); });
  const onFrame = typeof opts.onFrame === 'function' ? opts.onFrame
    : (typeof requestAnimationFrame === 'function'
      ? (cb) => requestAnimationFrame(cb)
      : (cb) => setTimeout(cb, 16));
  const maxVirtualTargets = Number.isInteger(opts.maxVirtualTargets) && opts.maxVirtualTargets >= 1
    ? opts.maxVirtualTargets
    : 64;

  const hasNative = typeof NativeResizeObserver === 'function';
  if (!hasNative && opts.virtualOnly !== true) return null;

  const isNativeElement = (target) => {
    if (!isObjectLike(target) || !hasNative) return false;
    // A virtual (air-vnode) element advertises itself with a numeric nodeType and a layout
    // surface; a real Element of the ambient realm also does. Prefer the realm check when the
    // ambient Element constructor is reachable: a virtual element is never an instance of it.
    try {
      const ElementCtor = typeof Element !== 'undefined' ? Element : null;
      if (ElementCtor && target instanceof ElementCtor) {
        // Still virtual-shaped (nodeType + ownerDocument mismatch)? Trust instanceof.
        return true;
      }
      if (ElementCtor) return false;
    } catch {
      // Fall through to the shape probes below.
    }
    return typeof target.nodeType === 'number' && typeof target.getBoundingClientRect === 'function'
      && !('__isVirtualElementForResizeObserver' in target);
  };

  function virtualRectOf(target) {
    let width = 0;
    let height = 0;
    try {
      if (target && typeof target.getBoundingClientRect === 'function') {
        const rect = target.getBoundingClientRect();
        if (rect && typeof rect === 'object') {
          width = Number(rect.width) || 0;
          height = Number(rect.height) || 0;
        }
      }
    } catch {
      // Keep the zero rect.
    }
    if (!(width > 0) || !(height > 0)) {
      const cw = Number(target && target.clientWidth) || 0;
      const ch = Number(target && target.clientHeight) || 0;
      if (cw > 0) width = cw;
      if (ch > 0) height = ch;
    }
    return { width, height };
  }

  function virtualEntry(target, size) {
    const contentRect = {
      x: 0, y: 0, top: 0, left: 0, right: size.width, bottom: size.height,
      width: size.width, height: size.height,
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

  class VirtualSafeResizeObserver {
    constructor(callback) {
      if (typeof callback !== 'function') {
        throw new TypeError("Failed to construct 'ResizeObserver': parameter 1 is not of type 'Function'.");
      }
      this._callback = callback;
      this._native = null;
      this._nativeTargets = new Set();
      this._virtualTargets = new Map(); // target -> { width, height } last reported size
      this._virtualOverflow = new Set(); // subscribed virtually but never polled (cap)
      this._frameHandle = null;
      this._frameScheduled = false;
      this._disconnected = false;
    }

    _ensureNative() {
      if (this._native || !hasNative) return this._native;
      this._native = new NativeResizeObserver((entries, observer) => {
        if (this._disconnected) return;
        this._callback(entries, this);
      });
      return this._native;
    }

    _scheduleInitial(target) {
      scheduleMicrotask(() => {
        if (this._disconnected || !this._virtualTargets.has(target)) return;
        const size = virtualRectOf(target);
        this._virtualTargets.set(target, size);
        try {
          this._callback([virtualEntry(target, size)], this);
        } catch {
          // A throwing game callback must not surface as an unhandled rejection on the
          // runner page; boot/runtime error surfaces already record listener throws.
        }
        this._scheduleFramePoll();
      });
    }

    _scheduleFramePoll() {
      if (this._frameScheduled || this._disconnected || this._virtualTargets.size === 0) return;
      this._frameScheduled = true;
      const handle = onFrame(() => {
        this._frameScheduled = false;
        this._frameHandle = null;
        if (this._disconnected) return;
        const changed = [];
        for (const target of Array.from(this._virtualTargets.keys())) {
          const last = this._virtualTargets.get(target);
          if (!last) continue;
          const size = virtualRectOf(target);
          if (size.width !== last.width || size.height !== last.height) {
            this._virtualTargets.set(target, size);
            changed.push(virtualEntry(target, size));
          }
        }
        if (changed.length > 0 && !this._disconnected) {
          try {
            this._callback(changed, this);
          } catch {
            // Same rationale as the initial report.
          }
        }
        if (!this._disconnected && this._virtualTargets.size > 0) this._scheduleFramePoll();
      });
      this._frameHandle = handle === undefined ? null : handle;
    }

    _subscribeVirtual(target) {
      if (this._virtualTargets.has(target) || this._virtualOverflow.has(target)) return;
      if (this._virtualTargets.size >= maxVirtualTargets) {
        this._virtualOverflow.add(target);
        return;
      }
      this._virtualTargets.set(target, virtualRectOf(target));
      this._scheduleInitial(target);
    }

    observe(target, observeOptions) {
      if (!isObjectLike(target)) {
        throw new TypeError("Failed to execute 'observe' on 'ResizeObserver': parameter 1 is not of type 'Element'.");
      }
      this._disconnected = false;
      if (this._nativeTargets.has(target) || this._virtualTargets.has(target) || this._virtualOverflow.has(target)) {
        return;
      }
      if (hasNative && isNativeElement(target)) {
        try {
          const native = this._ensureNative();
          native.observe(target, observeOptions);
          this._nativeTargets.add(target);
          return;
        } catch {
          // The host realm rejected a native-looking target: fall through to virtual.
        }
      }
      this._subscribeVirtual(target);
    }

    unobserve(target) {
      if (this._nativeTargets.has(target)) {
        this._nativeTargets.delete(target);
        if (this._native) {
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
    }
  }

  try {
    Object.defineProperty(VirtualSafeResizeObserver, 'name', { value: 'ResizeObserver', configurable: true });
  } catch {
    // Keep the default class name when the constructor is not configurable.
  }
  return VirtualSafeResizeObserver;
}

/**
 * Resolve a server-relative path (e.g. `/fonts/manifest` or `/fonts/segoeui.ttf`) against the
 * origin of an absolute game base URL; relative base URLs or absolute targets pass through.
 */
export function resolveFontsManifestUrl(baseUrl, manifestUrl) {
  const target = typeof manifestUrl === 'string' && manifestUrl.trim() !== '' ? manifestUrl.trim() : null;
  if (!target) return null;
  if (/^https?:\/\//i.test(target)) return target;
  if (typeof baseUrl === 'string' && /^https?:\/\//i.test(baseUrl)) {
    try {
      return new URL(target, new URL(baseUrl).origin).href;
    } catch {
      return target;
    }
  }
  return target;
}

/**
 * Normalize one manifest font entry's weight/style/faceIndex into the descriptors the
 * shaper face stack and the host `FontFace` registration both consume (weight clamped to
 * the CSS 1-1000 range, style whitelisted to normal/italic/oblique, faceIndex a
 * non-negative integer). Exported for tests; `loadSystemFontFaces` and
 * `createResilientFontLoader` share it so a manifest `weight: 900` / `style: 'italic'`
 * entry registers the same descriptor everywhere.
 */
export function normalizeSystemFontDescriptor(entry) {
  const rawWeight = Number(entry && entry.weight);
  const weight = Number.isFinite(rawWeight) && rawWeight >= 1 && rawWeight <= 1000 ? rawWeight : 400;
  const style = entry && (entry.style === 'italic' || entry.style === 'oblique') ? entry.style : 'normal';
  const faceIndex = entry && Number.isInteger(entry.faceIndex) && entry.faceIndex >= 0 ? entry.faceIndex : 0;
  return { weight, style, faceIndex };
}

/**
 * FontFace descriptors for one system font face. Browsers read the weight/style from the
 * font bytes themselves unless told otherwise, so a variable font
 * (`bahnschrift.ttf`/`CascadiaCode.ttf`) registered without descriptors collapses to its
 * default instance (400) and `900 48px Bahnschrift` rasterizes synthetic-bold 400 glyphs.
 * Passing the manifest weight/style makes each registered face match its CSS weight/style
 * selection. `faceIndex` is deliberately not a FontFace descriptor: browsers reject TrueType
 * collections in `FontFace`, so collection faces (`.ttc`, e.g. `msyh.ttc` face 0/1) are
 * skipped by the loader below and the `faceIndex` only routes the shaper's metric opening.
 */
export function systemFontFaceDescriptors(face) {
  const { weight, style } = normalizeSystemFontDescriptor(face);
  return { weight: String(weight), style };
}

/**
 * Load the opt-in system font manifest and its font files through `env.fetch` for local
 * pixel-parity tests (serve-sample `/fonts/manifest` + `/fonts/<file>`). Fail-open: any
 * manifest/network/parse failure yields an empty face list so the sample still boots.
 * Returns `{ manifestUrl, enabled, faces: [{ family, bytes, weight, style, faceIndex }],
 * files, skipped }`. Bytes are fetched once per file URL and shared across face descriptors.
 */
export async function loadSystemFontFaces(options = {}) {
  const opts = isObjectLike(options) ? options : {};
  const env = isObjectLike(opts.env) ? opts.env : null;
  const fetchFn = typeof opts.fetch === 'function'
    ? opts.fetch
    : (env && typeof env.fetch === 'function' ? (url, init) => env.fetch(url, init) : null);
  const manifestTarget = typeof opts.manifestUrl === 'string' && opts.manifestUrl.trim() !== ''
    ? opts.manifestUrl.trim()
    : SYSTEM_FONTS_MANIFEST_PATH;
  const manifestUrl = resolveFontsManifestUrl(opts.baseUrl, manifestTarget);
  const result = { manifestUrl, enabled: false, faces: [], files: 0, skipped: [] };
  if (!manifestUrl || !fetchFn) return result;
  let manifest = null;
  try {
    const res = await fetchFn(manifestUrl);
    if (!res || res.ok === false || (typeof res.status === 'number' && res.status >= 400)) return result;
    let text = null;
    if (typeof res.text === 'function') text = await res.text();
    else if (typeof res.json === 'function') text = JSON.stringify(await res.json());
    if (typeof text !== 'string' || text.trim() === '') return result;
    manifest = JSON.parse(text);
  } catch {
    return result;
  }
  const entries = manifest && Array.isArray(manifest.fonts)
    ? manifest.fonts
    : (Array.isArray(manifest) ? manifest : []);
  result.enabled = true;
  const fileCache = new Map();
  function loadFontFile(entry) {
    let url = null;
    if (typeof entry.url === 'string' && entry.url.trim() !== '') url = entry.url.trim();
    else if (typeof entry.file === 'string' && entry.file.trim() !== '') url = `/fonts/${entry.file.trim()}`;
    if (!url) return Promise.resolve(null);
    const absolute = resolveFontsManifestUrl(opts.baseUrl, url);
    if (!absolute) return Promise.resolve(null);
    if (fileCache.has(absolute)) return fileCache.get(absolute);
    const pending = (async () => {
      try {
        const res = await fetchFn(absolute);
        if (!res || res.ok === false || (typeof res.status === 'number' && res.status >= 400)) return null;
        if (typeof res.arrayBuffer !== 'function') return null;
        const buf = await res.arrayBuffer();
        if (buf instanceof Uint8Array) return buf;
        if (buf instanceof ArrayBuffer) return new Uint8Array(buf);
        if (ArrayBuffer.isView(buf)) return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        return null;
      } catch {
        return null;
      }
    })();
    fileCache.set(absolute, pending);
    return pending;
  }
  for (let i = 0; i < entries.length; i += 1) {
    const entry = isObjectLike(entries[i]) ? entries[i] : null;
    if (!entry || typeof entry.family !== 'string' || entry.family.trim() === '') {
      result.skipped.push({ index: i, reason: 'invalid-entry' });
      continue;
    }
    const bytes = await loadFontFile(entry);
    if (!bytes || bytes.byteLength === 0) {
      result.skipped.push({ index: i, family: entry.family.trim(), reason: 'fetch-failed' });
      continue;
    }
    const { weight, style, faceIndex } = normalizeSystemFontDescriptor(entry);
    result.faces.push({ family: entry.family.trim(), bytes, weight, style, faceIndex });
  }
  result.files = fileCache.size;
  return result;
}

/**
 * Host font registration that tolerates a browser FontFace rejecting a source (e.g. TrueType
 * collections for installed Windows families). The assembly's shaper already opened the face
 * for metrics; a skipped host registration resolves (never rejects) so boot stays ready and
 * canvas glyph rasterization falls back to the host-installed family name.
 *
 * Weight/style: the assembly's `platform.loadFont(family, bytes)` contract carries no
 * weight/style, so descriptors are resolved here from (a) an explicit third argument
 * (`loadFont(family, bytes, { weight, style, faceIndex })` or a bare weight/style), or
 * (b) the system faces bound via `createResilientFontLoader(env, faces)` — matched by
 * family + the exact shared `bytes` object first (variable-font files such as
 * `bahnschrift.ttf` register once per declared weight, in manifest order), then by family
 * + byte length. A resolved descriptor is passed to the `FontFace` constructor so a
 * `900 48px Bahnschrift` / `700 12px "Cascadia Code"` stack rasterizes the matching face
 * instead of synthetic-bold 400; hosts that reject the descriptor argument fall back to
 * the legacy two-argument construction. `faceIndex` never reaches `FontFace` (browsers
 * reject collections, which skip below); it only routes the shaper's metric opening.
 * Calls with no resolvable descriptor keep the legacy `{ family }` result shape.
 */
export function createResilientFontLoader(env, systemFaces) {
  const scope = isObjectLike(env) ? env : {};
  const boundFaces = Array.isArray(systemFaces) ? systemFaces.filter((face) => isObjectLike(face)) : [];
  // Per (family, bytes-identity) FIFO queues of bound face descriptors, in manifest
  // order, plus a per-family FIFO as a fallback for copied byte buffers.
  const byIdentity = new Map();
  const byFamily = new Map();
  for (const face of boundFaces) {
    if (typeof face.family !== 'string' || face.family === '') continue;
    const descriptor = normalizeSystemFontDescriptor(face);
    const familyFaces = byFamily.get(face.family);
    if (familyFaces) familyFaces.push({ face, descriptor });
    else byFamily.set(face.family, [{ face, descriptor }]);
    if (face.bytes !== undefined && face.bytes !== null) {
      let perFamily = byIdentity.get(face.family);
      if (!perFamily) {
        perFamily = new Map();
        byIdentity.set(face.family, perFamily);
      }
      const queue = perFamily.get(face.bytes);
      if (queue) queue.push(descriptor);
      else perFamily.set(face.bytes, [descriptor]);
    }
  }
  function resolveDescriptor(family, bytes, view, explicit) {
    if (explicit !== undefined && explicit !== null) {
      if (typeof explicit === 'number' || typeof explicit === 'string') {
        return normalizeSystemFontDescriptor(
          typeof explicit === 'number' ? { weight: explicit } : { style: explicit },
        );
      }
      if (isObjectLike(explicit)) return normalizeSystemFontDescriptor(explicit);
    }
    const perFamily = byIdentity.get(family);
    if (perFamily) {
      for (const key of [bytes, view]) {
        const queue = perFamily.get(key);
        if (queue && queue.length > 0) return queue.shift();
      }
    }
    const familyQueue = byFamily.get(family);
    if (familyQueue) {
      const index = familyQueue.findIndex((entry) => {
        const entryBytes = entry.face.bytes;
        const entryLength = entryBytes && typeof entryBytes.byteLength === 'number'
          ? entryBytes.byteLength
          : (ArrayBuffer.isView(entryBytes) ? entryBytes.byteLength : null);
        return entryLength !== null && entryLength === view.byteLength;
      });
      if (index !== -1) {
        const [entry] = familyQueue.splice(index, 1);
        return entry.descriptor;
      }
    }
    return null;
  }
  return async function loadFontResilient(family, bytes, faceDescriptor) {
    if (typeof family !== 'string' || family.length === 0) return { family, skipped: true, reason: 'invalid-family' };
    let view = null;
    if (bytes instanceof Uint8Array) view = bytes;
    else if (bytes instanceof ArrayBuffer) view = new Uint8Array(bytes);
    else if (ArrayBuffer.isView(bytes)) view = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (!view || view.byteLength === 0) return { family, skipped: true, reason: 'invalid-bytes' };
    // TrueType collection (ttcf) magic: browsers reject collections in FontFace; the system
    // family is already installed for rasterization. The collection's faceIndex routing
    // (e.g. msyh.ttc faces 0/1) stays shaper-side for metrics.
    if (view.byteLength >= 4 && view[0] === 0x74 && view[1] === 0x74 && view[2] === 0x63 && view[3] === 0x66) {
      return { family, skipped: true, reason: 'font-collection' };
    }
    const descriptor = resolveDescriptor(family, bytes, view, faceDescriptor);
    try {
      const FontFaceCtor = scope.FontFace;
      const fonts = scope.realDocument && scope.realDocument.fonts;
      if (typeof FontFaceCtor !== 'function' || !fonts || typeof fonts.add !== 'function') {
        return { family, skipped: true, reason: 'fontface-unavailable' };
      }
      let face = null;
      if (descriptor) {
        try {
          face = new FontFaceCtor(family, view, systemFontFaceDescriptors(descriptor));
        } catch {
          face = new FontFaceCtor(family, view);
        }
      } else {
        face = new FontFaceCtor(family, view);
      }
      if (face && typeof face.load === 'function') await face.load();
      fonts.add(face);
      return descriptor ? { family, weight: descriptor.weight, style: descriptor.style } : { family };
    } catch (err) {
      return { family, skipped: true, reason: errorMessageOf(err) };
    }
  };
}

/**
 * Build the injected browser env expected by `createBrowserHost(env)` (and therefore by
 * `createAirGameBoot`) from explicit page globals. `globals` defaults to `globalThis`;
 * pure Node tests inject a fake page object.
 */
export function createBrowserEnvFromPage(globals, baseUrl) {
  const g = globals !== undefined && globals !== null ? globals : globalThis;
  if (!isObjectLike(g)) {
    throw sampleError(SAMPLE_ERROR_CODES.ENV_UNAVAILABLE, 'createBrowserEnvFromPage: globals object is required');
  }
  const doc = g.document;
  if (!doc || typeof doc.createElement !== 'function') {
    throw sampleError(
      SAMPLE_ERROR_CODES.ENV_UNAVAILABLE,
      'createBrowserEnvFromPage: globals.document with createElement is required',
    );
  }
  const win = isObjectLike(g.window) ? g.window : g;
  const env = {
    document: doc,
    realDocument: doc,
    window: win,
    globalThis: g,
    performance: g.performance,
    FontFace: g.FontFace,
    // M762: keep the host's own canvas observation native (createBrowserHost.onResize),
    // but a host that hands this env's observer to virtual elements gets the same
    // virtual-safe fallback instead of a boot-aborting TypeError.
    ResizeObserver: typeof g.ResizeObserver === 'function'
      ? createVirtualSafeResizeObserver(g.ResizeObserver)
      : g.ResizeObserver,
    Blob: g.Blob,
    location: g.location,
  };
  const rafTarget = typeof win.requestAnimationFrame === 'function' ? win : g;
  if (typeof rafTarget.requestAnimationFrame === 'function') {
    env.requestAnimationFrame = (cb) => rafTarget.requestAnimationFrame(cb);
  }
  const cafTarget = typeof win.cancelAnimationFrame === 'function' ? win : g;
  if (typeof cafTarget.cancelAnimationFrame === 'function') {
    env.cancelAnimationFrame = (id) => cafTarget.cancelAnimationFrame(id);
  }
  if (typeof g.fetch === 'function') {
    const requestCtor = typeof g.Request === 'function' ? g.Request : null;
    env.fetch = createBaseResolvingFetch((url, init) => g.fetch(url, init), baseUrl, requestCtor);
  }
  if (typeof g.createImageBitmap === 'function') {
    env.createImageBitmap = (blob, options) => g.createImageBitmap(blob, options);
  }
  // M183/M109: expose the browser decompressor so the boot's unified-core
  // loader can fall back to the `.wasm.br` twin when the plain `.wasm` fetch
  // fails (resources.mjs reads only injected env constructors, never ambient
  // globals).
  if (typeof g.DecompressionStream === 'function') {
    env.DecompressionStream = g.DecompressionStream;
  }
  // Forward virtual console calls to the real page console so game `console.error` reaches CDP
  // `Runtime.consoleAPICalled` evidence instead of only the virtual host entry list.
  if (isObjectLike(g.console)) env.console = g.console;
  return env;
}

/**
 * Legacy-only: fetch the standalone FontShaper wasm bytes through the env fetch for the explicit
 * legacy opt-in path. Fails closed with `SAMPLE_SHAPER_FETCH_FAILED` on HTTP errors.
 */
export async function fetchShaperWasmBytes(env, baseUrl, shaperUrl) {
  if (!env || typeof env.fetch !== 'function') {
    throw sampleError(SAMPLE_ERROR_CODES.FETCH_UNAVAILABLE, 'fetchShaperWasmBytes: env.fetch is required');
  }
  const url = typeof shaperUrl === 'string' && shaperUrl.length > 0 ? shaperUrl : resolveShaperWasmUrl(baseUrl);
  let res;
  try {
    res = await env.fetch(url);
  } catch (err) {
    throw sampleError(
      SAMPLE_ERROR_CODES.SHAPER_FETCH_FAILED,
      `failed to fetch FontShaper wasm from ${url}: ${errorMessageOf(err)}`,
      err,
    );
  }
  if (!res || res.ok === false) {
    throw sampleError(
      SAMPLE_ERROR_CODES.SHAPER_FETCH_FAILED,
      `failed to fetch FontShaper wasm from ${url} (${res ? res.status : 'no-response'})`,
    );
  }
  if (typeof res.arrayBuffer !== 'function') {
    throw sampleError(SAMPLE_ERROR_CODES.SHAPER_FETCH_FAILED, `FontShaper wasm response for ${url} has no arrayBuffer()`);
  }
  const buf = await res.arrayBuffer();
  if (buf instanceof Uint8Array) return buf;
  if (buf instanceof ArrayBuffer) return new Uint8Array(buf);
  if (ArrayBuffer.isView(buf)) return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  throw sampleError(SAMPLE_ERROR_CODES.SHAPER_FETCH_FAILED, `FontShaper wasm response for ${url} is not binary data`);
}

/**
 * Standard browser globals shadowed as parameters when evaluating game scripts. Each is bound to
 * the corresponding property of the virtual window first; when the virtual window does not
 * supply it, standard Web APIs fall back to the ambient page globals (see `evaluateGameScript`)
 * while DOM/timer globals stay virtual-only so game code cannot reach the real page's timers.
 */
export const EVALUATOR_SHADOW_GLOBALS = Object.freeze([
  'window', 'document', 'self', 'globalThis', 'location', 'navigator',
  'localStorage', 'sessionStorage',
  'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask',
  'fetch', 'performance', 'console',
  'Request', 'Headers', 'Response',
  'innerWidth', 'innerHeight', 'devicePixelRatio', 'addEventListener', 'removeEventListener', 'dispatchEvent',
  'HTMLElement', 'Element', 'Node', 'Event', 'CustomEvent', 'ErrorEvent',
  'MouseEvent', 'KeyboardEvent', 'PointerEvent', 'WheelEvent', 'TouchEvent', 'FocusEvent', 'InputEvent',
  'Image', 'Audio', 'Option', 'URL', 'URLSearchParams', 'Blob', 'File', 'FileReader', 'FormData',
  'XMLHttpRequest', 'atob', 'btoa', 'structuredClone',
  'alert', 'confirm', 'prompt', 'getComputedStyle', 'matchMedia',
  'MutationObserver', 'ResizeObserver', 'IntersectionObserver', 'FontFace',
  'CanvasRenderingContext2D', 'WebGLRenderingContext', 'WebGL2RenderingContext', 'OffscreenCanvas',
]);

const FORCE_SELF_GLOBALS = Object.freeze(['window', 'self', 'globalThis']);

// Globals that must resolve only to the virtual window: resolving them to the real runner page
// would let game code reach the real document, real timers, or the real console/metadata.
export const EVALUATOR_VIRTUAL_ONLY_GLOBALS = Object.freeze([
  'window', 'document', 'self', 'globalThis', 'location', 'navigator',
  'localStorage', 'sessionStorage',
  'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  'performance', 'console',
  'innerWidth', 'innerHeight', 'devicePixelRatio', 'addEventListener', 'removeEventListener',
  'dispatchEvent', 'matchMedia',
]);

const VIRTUAL_ONLY_SET = new Set(EVALUATOR_VIRTUAL_ONLY_GLOBALS);

// Ambient functions that brand-check their receiver (Window methods) are bound to the ambient
// page globals so strict-mode game scripts can call them bare without "Illegal invocation".
const AMBIENT_BOUND_METHODS = new Set([
  'getComputedStyle', 'queueMicrotask', 'atob', 'btoa', 'alert', 'confirm', 'prompt',
]);

/**
 * Evaluator injected into `createAirGameBoot`: compiles the game script text with
 * `new Function` and invokes it with `this === win` plus one parameter per shadow global.
 * `window`/`self`/`globalThis` always bind to the virtual window; other names bind to
 * `win[name]` when the virtual host provides a defined value, standard Web APIs the virtual
 * host lacks (`fetch` base-resolved against `options.baseUrl`, `URL`, `URLSearchParams`,
 * `Blob`, `Image`, `getComputedStyle`, `queueMicrotask`, `atob`/`btoa`, event constructors, ...)
 * fall back to `options.ambient` (the page globals), and DOM/timer names stay virtual-only
 * (`undefined` when the virtual window lacks them). `meta.src` (when present) is appended as a
 * `sourceURL` comment so Chrome stacks point at the served game file.
 */
export function evaluateGameScript(code, win, meta, options = {}) {
  if (!isObjectLike(win)) {
    throw new TypeError('evaluateGameScript requires the virtual window object');
  }
  const opts = isObjectLike(options) ? options : {};
  const ambient = isObjectLike(opts.ambient) ? opts.ambient : (typeof globalThis !== 'undefined' ? globalThis : {});
  const baseUrl = typeof opts.baseUrl === 'string' && opts.baseUrl.length > 0
    ? opts.baseUrl
    : (meta && typeof meta.baseUrl === 'string' ? meta.baseUrl : null);
  let ambientFetch = null;
  let ambientRequest = null;
  let ambientRequestResolved = false;
  let ambientResizeObserver = null;
  let ambientResizeObserverResolved = false;
  const resolveGlobal = (name) => {
    if (FORCE_SELF_GLOBALS.includes(name)) return win;
    let present = false;
    let value;
    try {
      if (name in win && win[name] !== undefined) {
        value = win[name];
        present = true;
      }
    } catch {
      present = false;
    }
    if (present) return value;
    if (VIRTUAL_ONLY_SET.has(name)) return undefined;
    if (name === 'fetch') {
      if (typeof ambient.fetch !== 'function') return undefined;
      if (!ambientFetch) {
        const requestCtor = typeof ambient.Request === 'function' ? ambient.Request : null;
        ambientFetch = createBaseResolvingFetch((url, init) => ambient.fetch(url, init), baseUrl, requestCtor);
      }
      return ambientFetch;
    }
    if (name === 'Request') {
      if (!ambientRequestResolved) {
        ambientRequestResolved = true;
        const ctor = typeof ambient.Request === 'function' ? ambient.Request : null;
        ambientRequest = ctor ? createBaseResolvingRequest(ctor, baseUrl) : null;
      }
      return ambientRequest === null ? undefined : ambientRequest;
    }
    if (name === 'ResizeObserver') {
      // M762: the ambient native observer brand-rejects virtual elements; wrap it so a
      // game's observe(virtualApp) subscribes virtually instead of aborting boot.
      if (!ambientResizeObserverResolved) {
        ambientResizeObserverResolved = true;
        const ctor = typeof ambient.ResizeObserver === 'function' ? ambient.ResizeObserver : null;
        ambientResizeObserver = ctor ? createVirtualSafeResizeObserver(ctor) : null;
      }
      return ambientResizeObserver === null ? undefined : ambientResizeObserver;
    }
    try {
      if (!(name in ambient)) return undefined;
      const value = ambient[name];
      if (typeof value === 'function' && AMBIENT_BOUND_METHODS.has(name)) return value.bind(ambient);
      return value;
    } catch {
      return undefined;
    }
  };
  const args = EVALUATOR_SHADOW_GLOBALS.map(resolveGlobal);
  let body = String(code);
  const src = meta && typeof meta.src === 'string' ? meta.src : null;
  if (src) body += `\n//# sourceURL=${src.replace(/[\s]/g, '')}`;
  const fn = new Function(...EVALUATOR_SHADOW_GLOBALS, body);
  return fn.apply(win, args);
}

function rectOf(el) {
  if (el && typeof el.getBoundingClientRect === 'function') {
    try {
      const raw = el.getBoundingClientRect();
      if (raw && typeof raw === 'object') {
        return {
          width: Number(raw.width) || 0,
          height: Number(raw.height) || 0,
        };
      }
    } catch {
      // Fall through to client dimensions.
    }
  }
  return {
    width: Number(el && el.clientWidth) || 0,
    height: Number(el && el.clientHeight) || 0,
  };
}

function isVisiblyRendered(el, doc) {
  const rect = rectOf(el);
  if (!(rect.width > 0 && rect.height > 0)) return false;
  let style = el && el.style && typeof el.style === 'object' ? el.style : null;
  const view = doc && doc.defaultView;
  if (view && typeof view.getComputedStyle === 'function' && el && typeof el === 'object') {
    try {
      const computed = view.getComputedStyle(el);
      if (computed && typeof computed === 'object') style = computed;
    } catch {
      // Keep the inline style reading.
    }
  }
  if (style) {
    if (style.display === 'none') return false;
    if (style.visibility === 'hidden' || style.visibility === 'collapse') return false;
  }
  return true;
}

function collectElements(root, out) {
  if (!root || typeof root !== 'object') return out;
  const children = root.children;
  if (children && typeof children.length === 'number') {
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (child && typeof child === 'object') out.push(child);
      collectElements(child, out);
    }
  }
  return out;
}

/**
 * Live page DOM probe over the *real* runner page document. Only the AIR screen canvas may be
 * visibly rendered; any visible non-canvas element is zero-DOM evidence failure material. The
 * returned shape matches the probe fields `tools/air-demo/eval.mjs` `evaluateZeroDom` consumes.
 */
export function collectPageDomEvidence(documentRef) {
  const doc = documentRef;
  const probe = {
    canvasCount: 0,
    visibleCanvasCount: 0,
    canvasId: null,
    canvasVisible: false,
    canvas: null,
    visibleNonCanvasCount: 0,
    visibleNonCanvas: [],
    visibleNonCanvasTruncated: false,
    queryLog: [],
    queryLogSource: 'page-dom-scan',
  };
  if (!doc || typeof doc.getElementsByTagName !== 'function') return probe;

  let canvases = [];
  try {
    canvases = Array.from(doc.getElementsByTagName('canvas') || []);
  } catch {
    canvases = [];
  }
  probe.canvasCount = canvases.length;

  let screenCanvas = null;
  for (const canvas of canvases) {
    const rect = rectOf(canvas);
    const descriptor = {
      id: canvas && canvas.id !== undefined && canvas.id !== null ? String(canvas.id) : null,
      width: Number(canvas && canvas.width) || 0,
      height: Number(canvas && canvas.height) || 0,
      clientWidth: Number(canvas && canvas.clientWidth) || 0,
      clientHeight: Number(canvas && canvas.clientHeight) || 0,
      rectWidth: rect.width,
      rectHeight: rect.height,
      visible: isVisiblyRendered(canvas, doc),
    };
    if (descriptor.visible) probe.visibleCanvasCount += 1;
    if (!screenCanvas || (descriptor.id === 'air-canvas' && screenCanvas.id !== 'air-canvas')) {
      screenCanvas = descriptor;
    }
  }
  if (screenCanvas) {
    probe.canvas = screenCanvas;
    probe.canvasId = screenCanvas.id;
    probe.canvasVisible = screenCanvas.visible === true;
  }
  // Stage backing (M738 round 2): the same picker as `readStageBackingSize`
  // (`#stage`, then `#air-canvas`, then the largest visible canvas), so this
  // evidence describes the game's renderer canvas rather than always the
  // AIR host canvas, which cannot observe render-scale/tier resizes.
  const stageCanvas = pickStageCanvas(canvases, doc);
  probe.stageBacking = stageCanvas
    ? {
      width: Number(stageCanvas.width) || 0,
      height: Number(stageCanvas.height) || 0,
      clientWidth: Number(stageCanvas.clientWidth) || 0,
      clientHeight: Number(stageCanvas.clientHeight) || 0,
      canvasId: stageCanvas.id !== undefined && stageCanvas.id !== null && String(stageCanvas.id) !== ''
        ? String(stageCanvas.id)
        : null,
    }
    : null;

  const bodyElements = [];
  if (doc.body && typeof doc.body === 'object') collectElements(doc.body, bodyElements);
  // `collectElements` walks children recursively via the helper above; the body itself is not
  // a UI element, so only descendants are considered.
  for (const el of bodyElements) {
    const tag = String((el && (el.tagName || el.nodeName)) || '').toUpperCase();
    if (!tag || tag === 'CANVAS' || tag === 'SCRIPT') continue;
    if (isVisiblyRendered(el, doc)) probe.visibleNonCanvas.push(tag);
  }
  probe.visibleNonCanvasCount = probe.visibleNonCanvas.length;
  return probe;
}

function zeroDomFromProbe(probe) {
  const stage = probe && isObjectLike(probe.stageBacking) ? probe.stageBacking : null;
  return {
    pass: probe.visibleNonCanvasCount === 0 && probe.canvasCount >= 1,
    canvasCount: probe.canvasCount,
    visibleCanvasCount: probe.visibleCanvasCount,
    visibleNonCanvasCount: probe.visibleNonCanvasCount,
    visibleNonCanvas: probe.visibleNonCanvas.slice(),
    canvasId: probe.canvasId,
    canvasVisible: probe.canvasVisible,
    // Stage backing comes from the same picker as `readStageBackingSize`
    // (M738 round 2), so the probe and the exported read cannot diverge.
    // `width`/`height` are recorded 0-or-null verbatim; shaping in run-sample
    // treats 0 as absent, same as before.
    stageBacking: stage
      ? {
        width: typeof stage.width === 'number' && Number.isFinite(stage.width) ? stage.width : null,
        height: typeof stage.height === 'number' && Number.isFinite(stage.height) ? stage.height : null,
        clientWidth: typeof stage.clientWidth === 'number' && Number.isFinite(stage.clientWidth) ? stage.clientWidth : null,
        clientHeight: typeof stage.clientHeight === 'number' && Number.isFinite(stage.clientHeight) ? stage.clientHeight : null,
        canvasId: typeof stage.canvasId === 'string' && stage.canvasId !== '' ? stage.canvasId : null,
      }
      : null,
  };
}

/**
 * Apply the runner's deterministic-capture quality pin to the virtual window
 * *before* any game script runs (M738). Games such as boxhead read their own
 * persisted settings (`bh_settings_v1` in `localStorage`, surfaced through
 * `BH.settings`) at module init and multiply `renderScale` into the renderer
 * pixel ratio; an adaptive auto-quality ladder then re-scales by frame time,
 * so two unpinned runs capture at different backing sizes. The pin:
 *   - writes `renderScale` / `autoQuality` through `BH.settings.set` when the
 *     game's settings API exists (the game's own `bh:settings` handler then
 *     re-applies the pinned pixel ratio), and
 *   - merges the same keys into any existing `bh_settings_v1` record (and a
 *     `bh_settings_v1` record seeded from scratch when none exists) in the
 *     virtual `localStorage`, for games that read the raw record instead.
 * Only keys that are actually pinned are touched; a missing settings API or
 * storage is skipped silently (recorded-only pin). Returns the applied pin
 * `{ renderScale, autoQuality }` with `null` per unpinned axis.
 */
export function applyQualityPinToVirtualWindow(winRef, pin) {
  const applied = { renderScale: null, autoQuality: null };
  if (!isObjectLike(winRef) || !isObjectLike(pin)) return applied;
  const renderScale = pin.renderScale !== undefined && pin.renderScale !== null
    ? snapPinnableRenderScale(pin.renderScale)
    : null;
  const autoQuality = typeof pin.autoQuality === 'boolean' ? pin.autoQuality : null;
  if (renderScale === null && autoQuality === null) return applied;
  const settingsApi = isObjectLike(winRef.BH) && isObjectLike(winRef.BH.settings)
    && typeof winRef.BH.settings.set === 'function'
    ? winRef.BH.settings
    : null;
  if (settingsApi) {
    try {
      if (renderScale !== null) settingsApi.set('renderScale', renderScale);
    } catch { /* recorded-only pin: a throwing settings API must not fail boot */ }
    try {
      if (autoQuality !== null) settingsApi.set('autoQuality', autoQuality);
    } catch { /* recorded-only pin */ }
  }
  const storage = winRef.localStorage;
  if (isObjectLike(storage) && typeof storage.getItem === 'function' && typeof storage.setItem === 'function') {
    try {
      const raw = storage.getItem('bh_settings_v1');
      let record = {};
      if (typeof raw === 'string' && raw.length > 0) {
        try {
          const parsed = JSON.parse(raw);
          if (isObjectLike(parsed) && !Array.isArray(parsed)) record = parsed;
        } catch { /* corrupt seed: start from an empty record */ }
      }
      let touched = false;
      if (renderScale !== null) { record.renderScale = renderScale; touched = true; }
      if (autoQuality !== null) { record.autoQuality = autoQuality; touched = true; }
      if (touched) storage.setItem('bh_settings_v1', JSON.stringify(record));
    } catch { /* recorded-only pin */ }
  }
  applied.renderScale = renderScale;
  applied.autoQuality = autoQuality;
  return applied;
}

// M921: storage preset seeding for scripted runner steps. A
// `{type:'preset', localStorage:{...}, sessionStorage:{...}}` step must land
// BEFORE any game script runs (games read persisted settings such as
// `bh_settings_v1` at module init), so the preset travels with the runner
// page config and is applied inside the evaluator wrapper below — the same
// pre-script injection point the quality pin uses — rather than through a
// post-boot eval. Only string/number/boolean values survive (numbers and
// booleans String()-converted, mirroring Storage semantics); entries are
// capped so a hostile preset cannot bloat the page config.
export const STORAGE_PRESET_MAX_ENTRIES = 64;
export const STORAGE_PRESET_MAX_KEY_CHARS = 256;
export const STORAGE_PRESET_MAX_VALUE_CHARS = 20000;

export function sanitizeStoragePreset(value) {
  const out = { localStorage: {}, sessionStorage: {} };
  if (!isObjectLike(value) || Array.isArray(value)) return out;
  for (const storeName of ['localStorage', 'sessionStorage']) {
    let src = null;
    try { src = value[storeName]; } catch { continue; }
    if (!isObjectLike(src) || Array.isArray(src)) continue;
    let count = 0;
    let keys = [];
    try { keys = Object.keys(src); } catch { continue; }
    for (const key of keys) {
      if (count >= STORAGE_PRESET_MAX_ENTRIES) break;
      if (typeof key !== 'string' || key.length === 0 || key.length > STORAGE_PRESET_MAX_KEY_CHARS) continue;
      let v;
      try { v = src[key]; } catch { continue; }
      if (typeof v === 'string') {
        // verbatim
      } else if (typeof v === 'number' && Number.isFinite(v)) {
        v = String(v);
      } else if (typeof v === 'boolean') {
        v = String(v);
      } else {
        continue;
      }
      out[storeName][key] = v.length > STORAGE_PRESET_MAX_VALUE_CHARS
        ? v.slice(0, STORAGE_PRESET_MAX_VALUE_CHARS)
        : v;
      count += 1;
    }
  }
  return out;
}

/**
 * Write a storage preset into the virtual window's `localStorage` /
 * `sessionStorage` before game scripts run (M921). Best-effort per entry:
 * a missing/throwing store or a throwing `setItem` skips that entry instead
 * of aborting boot. Returns the applied counts `{ localStorage, sessionStorage }`.
 */
export function applyStoragePresetToVirtualWindow(winRef, preset) {
  const applied = { localStorage: 0, sessionStorage: 0 };
  if (!isObjectLike(winRef)) return applied;
  const clean = sanitizeStoragePreset(preset);
  for (const storeName of ['localStorage', 'sessionStorage']) {
    const entries = clean[storeName];
    const keys = Object.keys(entries);
    if (keys.length === 0) continue;
    let storage = null;
    try { storage = winRef[storeName]; } catch { storage = null; }
    if (!isObjectLike(storage) || typeof storage.setItem !== 'function') continue;
    for (const key of keys) {
      try {
        storage.setItem(key, entries[key]);
        applied[storeName] += 1;
      } catch { /* per-entry best effort: a throwing store must not abort boot */ }
    }
  }
  return applied;
}

/**
 * Inspect boot diagnostics and collected runtime errors for script/initialization/runtime
 * failures that must fail the sample closed. `extraErrors` accepts an array of runtime error
 * records (or a sample object carrying `runtimeErrors`). Returns a human-readable reason
 * string, or `null` when no failure is recorded.
 */
export function sampleFailureFromDiagnostics(diagnostics, extraErrors) {
  const issues = [];
  if (isObjectLike(diagnostics)) {
    const scripts = isObjectLike(diagnostics.scripts) ? diagnostics.scripts : null;
    if (scripts && typeof scripts.failed === 'number' && scripts.failed > 0) {
      const entries = Array.isArray(scripts.entries) ? scripts.entries : [];
      const failedEntry = entries.find((entry) => entry && entry.status === 'failed');
      const src = failedEntry && typeof failedEntry.src === 'string' && failedEntry.src.length > 0
        ? ` (${failedEntry.src})`
        : '';
      issues.push(`${scripts.failed} game script(s) failed${src}`);
    }
    if (Array.isArray(diagnostics.errors) && diagnostics.errors.length > 0) {
      const first = diagnostics.errors[0];
      const firstMessage = isObjectLike(first) && typeof first.message === 'string'
        ? first.message
        : String(first);
      issues.push(`${diagnostics.errors.length} boot error(s): ${firstMessage}`);
    }
  }
  const runtimeList = Array.isArray(extraErrors)
    ? extraErrors
    : (isObjectLike(extraErrors) && Array.isArray(extraErrors.runtimeErrors) ? extraErrors.runtimeErrors : []);
  if (runtimeList.length > 0) {
    const first = runtimeList[0];
    const firstMessage = isObjectLike(first)
      ? `${typeof first.phase === 'string' && first.phase ? `${first.phase}: ` : ''}${first.message !== undefined ? String(first.message) : ''}`
      : String(first);
    issues.push(`${runtimeList.length} runtime error(s): ${firstMessage}`);
  }
  return issues.length > 0 ? issues.join('; ') : null;
}

/**
 * Boot one sample game in the current page and publish `window.__airSample`.
 *
 * Options:
 *   baseUrl        (required) game site URL, e.g. `<origin>/game/brick-breaker/`
 *   globals        page globals (default `globalThis`)
 *   env            prebuilt env (default `createBrowserEnvFromPage(globals, baseUrl)`)
 *   coreWasmUrl / coreWasm / unifiedCore  explicit unified-core source forms forwarded to
 *                  `createAirGameBoot` (mutually exclusive). Default: the root-served
 *                  `/crates/audit-core/dist/audit_core.wasm` resolved from `baseUrl` with the
 *                  `.wasm.br` twin fallback enabled (`options.wasmBr` defaults to true).
 *   legacyWasm     true opts into the legacy standalone path: fetches the standalone
 *                  FontShaper wasm (or uses `shaperWasmBytes`/`options.shaper`) and forwards
 *                  `legacyWasm: true` so the standalone layout kernel is auto-loaded.
 *   shaperWasmBytes / shaperUrl   legacy-only overrides (explicit shaper bytes or URL; passing
 *                  either opts into the legacy standalone path; the default unified-core boot
 *                  never fetches the standalone shaper)
 *   fetchText/fetchBytes          injected loaders (default env.fetch)
 *   evaluator      script evaluator `(code, win, meta)` (default `evaluateGameScript` with
 *                  ambient page globals + `baseUrl`)
 *   createBoot     `createAirGameBoot` factory override (tests)
 *   viewport       `{width,height,dpr}` (default 1000x900 dpr 1)
 *   mode           boot mode (default `auto`)
 *   fontsManifestUrl / fonts  opt-in system font manifest URL (`/fonts/manifest`) loaded through
 *                  env.fetch; served faces are passed as `fontFaces` (+ resilient `loadFont`)
 *                  into `createAirGameBoot` so metrics use the real font faces instead of the
 *                  0.5em fallback
 *   scriptErrors   `throw` (default, fail-closed) or `record` (record and continue; the sample
 *                  still fails closed when diagnostics report failed scripts/boot errors)
 *   minFrames      rendered frames required for `ready` (default 3)
 *   timeoutMs      frame wait budget (default 15000)
 *   preserveDrawingBuffer  true merges `preserveDrawingBuffer: true` into
 *                  `bootOptions.contextAttributes` (M566 runner screenshot request; existing
 *                  caller context attributes are kept, `preserveDrawingBuffer` is forced true)
 *   pinRenderScale  pin the game's own render-scale setting to a ladder value
 *                  (0.5/0.75/1) before game scripts run (M738 determinism; values
 *                  outside the ladder are refused — treated as unset)
 *   pinAutoQuality  `false` disables the game's adaptive auto-quality tier
 *                  ladder before game scripts run (M738); `true` leaves it on
 *   audio          WebAudio shim request (M812 follow-up to M736-B3): `true`
 *                  (default when unset) installs the air-audio shim on the
 *                  virtual window before game scripts run; `false` opts out.
 *                  An options object forwards to the shim (with `enabled:false`
 *                  / `install:false` opting out); an explicit `bootOptions.audio`
 *                  or `bootOptions.installAudio` wins over this key. Recorded
 *                  on the sample as `audioRequested`.
 *   holdClockWhileMediaGated  `true` forwards the M763 opt-in held clock into
 *                  `createAirGameBoot` (default `false`); an explicit
 *                  `bootOptions.holdClockWhileMediaGated` wins. Recorded on
 *                  the sample as `bootOptions.holdClockWhileMediaGated`.
 *   embedded       iframe presentation (default `true`): `false` (or
 *                  `standalone: true`) patches the virtual window's
 *                  parent/top to itself before game scripts run so hub-exit
 *                  affordances stay hidden (M816, M796 gap #4). Recorded on
 *                  the sample as `embedded`.
 *   frozenClockMs  frozen-clock capture seed (M816, M796 gap #5): a finite
 *                  non-negative number (capped at `FROZEN_CLOCK_MAX_MS`)
 *                  forwarded as the boot's `virtualTime` so the game-visible
 *                  clock pins for deterministic canvas-phase captures; `true`
 *                  pins at 0 (also via the `frozenClock: true` shorthand).
 *                  An explicit `bootOptions.virtualTime` wins. Recorded on
 *                  the sample as `frozenClockMs` (null when unset/junk).
 *                  Frozen mode also installs a deterministic frame driver
 *                  (M816 round 2): `deps.requestFrame` still defers to a real
 *                  host rAF but synthesizes tick timestamps
 *                  `seed + frameIndex * 16`, and the boot clock is scrubbed
 *                  via `setVirtualTime` so the phase holds through the
 *                  runner's real capture path. A caller-supplied
 *                  `deps.requestFrame` wins verbatim (recorded as
 *                  `frozenClockDriver: 'caller'`; installed synthesis is
 *                  `'installed'`).
 *   minGameAgeMs   minimum game-clock age before `ready` (M938, default
 *                  0 = legacy frame-count readiness). Measured on the
 *                  game-visible clock between the stage-ready instant
 *                  (right after `boot.start()`) and readiness: frozen
 *                  mode pumps extra synthesized +16ms game ticks via
 *                  `advanceGameClockStep`, live mode waits out real host
 *                  frames. Junk sanitises to 0; a
 *                  `?min-game-age-ms=` runner-page query is the fallback
 *                  when no explicit value is given. Recorded on the
 *                  sample as `minGameAgeMs` / `gameAgeMs` /
 *                  `gameAgePumpedFrames`.
 *   bootOptions    extra `options` forwarded to `createAirGameBoot`
 *
 * Resolves `{ sample, boot, env }`. On failure the sample records `{ message, code }`, the
 * error is rethrown with `err.sample` attached, and `window.__airSample` still exposes the
 * partial evidence (fail-closed for the Node runner).
 */
export async function bootSampleInPage(options = {}) {
  const globals = options.globals !== undefined && options.globals !== null ? options.globals : globalThis;
  const baseUrl = options.baseUrl;
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') {
    throw sampleError(SAMPLE_ERROR_CODES.BASE_URL_REQUIRED, 'bootSampleInPage: options.baseUrl (game site URL) is required');
  }
  const win = isObjectLike(globals.window) ? globals.window : globals;
  const doc = globals.document;
  const mode = typeof options.mode === 'string' && options.mode.length > 0 ? options.mode : 'auto';
  const minFrames = Number.isInteger(options.minFrames) && options.minFrames >= 1 ? options.minFrames : DEFAULT_MIN_FRAMES;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_BOOT_TIMEOUT_MS;

  let boot = null;
  const runtimeErrors = [];
  let runtimeErrorTotal = 0;
  const sample = {
    ready: false,
    error: null,
    diagnostics: null,
    zeroDom: null,
    frameCount: 0,
    mode,
    baseUrl,
    runtimeErrors: [],
    runtimeErrorCount: 0,
    webhostErrorCount: 0,
    qualityPin: { renderScale: null, autoQuality: null },
    // Unified core evidence (M183): mirrored from boot diagnostics `core`
    // (`{ enabled, source, url, capabilities }`); null until the boot publishes.
    core: null,
    // M921: storage preset applied counts (zeros until the evaluator seeds
    // the preset before the first game script).
    storagePreset: { localStorage: 0, sessionStorage: 0 },
    // M812: runner-resolved audio request (filled when boot options are built
    // below; stays null only for a sample that never reaches boot construction).
    audioRequested: null,
    // M816: resolved embedded presentation + frozen-clock seed (filled when
    // boot options are built below; true/null defaults mirror the runner page).
    embedded: true,
    frozenClockMs: null,
    // M816 round 2: deterministic frozen-clock driver state. `installed`
    // when the runner synthesized loop timestamps from the seed, `caller`
    // when a caller-supplied deps.requestFrame won, null when unfrozen.
    frozenClockDriver: null,
    frozenClockFrames: 0,
    // M938: minimum game-clock age gate (0 = legacy frame-count readiness)
    // and the measured game-clock age at readiness (null until the
    // stage-ready baseline exists; stays null for pre-M938 boots).
    minGameAgeMs: DEFAULT_MIN_GAME_AGE_MS,
    gameAgeMs: null,
    gameAgePumpedFrames: 0,
    // M1485 R3: pause-frozen-on-ready request resolved for this boot and
    // whether the frozen loop was actually stopped at readiness.
    pauseFrozenOnReady: false,
    frozenPausedOnReady: false,
    // Measured last-frame timings (refreshed from boot diagnostics; all-null
    // until a frame publishes them). `wallToSettled` is filled by the Node
    // runner (host wall clock); the page never fabricates it.
    timings: {
      frameMs: null, layoutMs: null, layoutRan: null, planMs: null, buildMs: null,
      glUploadMs: null, uploadMs: null, drawMs: null, backdropMs: null, wallToSettled: null,
    },
    bootOptions: { holdClockWhileMediaGated: false },
  };

  function recordRuntimeError(source, phase, message) {
    runtimeErrorTotal += 1;
    if (runtimeErrors.length >= MAX_RUNTIME_ERRORS) return;
    let text;
    if (message && typeof message === 'object') {
      text = typeof message.message === 'string' ? message.message : errorMessageOf(message);
    } else if (message === undefined || message === null) {
      text = '';
    } else {
      text = String(message);
    }
    runtimeErrors.push({
      source: String(source || 'runtime'),
      phase: String(phase || 'error'),
      message: text.slice(0, 400),
    });
  }

  // Real page window errors / unhandled rejections never enter the virtual host error list;
  // listen on the actual page window (and the globals object when distinct) so they fail the
  // sample closed too.
  const realWin = isObjectLike(globals.window) ? globals.window : globals;
  const pageListenerTargets = [];
  for (const target of [realWin, globals]) {
    if (isObjectLike(target) && typeof target.addEventListener === 'function' && !pageListenerTargets.includes(target)) {
      pageListenerTargets.push(target);
    }
  }
  const onPageError = (event) => {
    const e = isObjectLike(event) ? event : {};
    const err = isObjectLike(e.error) ? e.error : null;
    const message = typeof e.message === 'string' && e.message.length > 0
      ? e.message
      : (err && typeof err.message === 'string' ? err.message : String(e.error === undefined ? 'window error' : e.error));
    recordRuntimeError('window', 'error', message);
  };
  const onPageRejection = (event) => {
    const e = isObjectLike(event) ? event : {};
    const reason = 'reason' in e ? e.reason : e;
    const message = isObjectLike(reason) && typeof reason.message === 'string' ? reason.message : String(reason);
    recordRuntimeError('unhandledrejection', 'unhandledrejection', message);
  };
  for (const target of pageListenerTargets) {
    try {
      target.addEventListener('error', onPageError);
      target.addEventListener('unhandledrejection', onPageRejection);
    } catch {
      // Ignore targets that reject listeners.
    }
  }
  function removePageListeners() {
    for (const target of pageListenerTargets) {
      try {
        if (typeof target.removeEventListener === 'function') {
          target.removeEventListener('error', onPageError);
          target.removeEventListener('unhandledrejection', onPageRejection);
        }
      } catch {
        // Ignore.
      }
    }
  }

  // Instrument the virtual window/document listener entry points and air-vnode's event error
  // handler (element listeners) so post-evaluation listener throws (e.g. DOMContentLoaded)
  // are recorded instead of being swallowed by the virtual event dispatch. Installed from the
  // default evaluator before each script runs and idempotent per target.
  const wrappedListenerTargets = new WeakSet();
  const hookedVirtualDocs = new WeakSet();
  const captureOf = (opts) => (typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture));
  function wrapVirtualListenerTarget(target, label) {
    if (!isObjectLike(target) || wrappedListenerTargets.has(target)) return;
    if (typeof target.addEventListener !== 'function') return;
    wrappedListenerTargets.add(target);
    const cache = new Map();
    const keyOf = (type, opts) => `${String(type)}:${captureOf(opts) ? '1' : '0'}`;
    const originalAdd = target.addEventListener;
    const originalRemove = typeof target.removeEventListener === 'function' ? target.removeEventListener : null;
    try {
      target.addEventListener = function airSampleWrappedAdd(type, listener, opts) {
        const isFunctionListener = typeof listener === 'function';
        const isObjectListener = !isFunctionListener
          && isObjectLike(listener)
          && typeof listener.handleEvent === 'function';
        if (!isFunctionListener && !isObjectListener) return originalAdd.call(this, type, listener, opts);
        const key = keyOf(type, opts);
        let bucket = cache.get(key);
        if (!bucket) {
          bucket = new Map();
          cache.set(key, bucket);
        }
        let wrapped = bucket.get(listener);
        if (!wrapped) {
          wrapped = function airSampleWrappedListener(event) {
            try {
              if (isFunctionListener) return listener.call(this, event);
              return listener.handleEvent.call(listener, event);
            } catch (err) {
              recordRuntimeError(label, String(type), err);
              throw err;
            }
          };
          bucket.set(listener, wrapped);
        }
        return originalAdd.call(this, type, wrapped, opts);
      };
      if (originalRemove) {
        target.removeEventListener = function airSampleWrappedRemove(type, listener, opts) {
          const bucket = cache.get(keyOf(type, opts));
          const wrapped = bucket ? bucket.get(listener) : null;
          return originalRemove.call(this, type, wrapped || listener, opts);
        };
      }
    } catch {
      // Non-writable target: skip instrumentation.
    }
  }
  function installVirtualErrorHooks(winRef) {
    if (!isObjectLike(winRef)) return;
    const doc = isObjectLike(winRef.document) ? winRef.document : null;
    if (doc && !hookedVirtualDocs.has(doc)) {
      hookedVirtualDocs.add(doc);
      const previous = typeof doc._eventErrorHandler === 'function' ? doc._eventErrorHandler : null;
      const hook = (err, event, target) => {
        if (target !== winRef && target !== doc) {
          recordRuntimeError('virtual-event', isObjectLike(event) && typeof event.type === 'string' ? event.type : 'event', err);
        }
        if (previous) {
          try { return previous(err, event, target); } catch { /* ignore */ }
        }
        return undefined;
      };
      try {
        doc._eventErrorHandler = hook;
      } catch {
        // Non-writable handler: listener wrappers still cover document/window listeners.
      }
    }
    wrapVirtualListenerTarget(winRef, 'virtual-window');
    if (doc) wrapVirtualListenerTarget(doc, 'virtual-document');
  }

  let webhostErrorCursor = 0;
  let consoleEntryCursor = 0;
  function snapshotRuntimeSources() {
    const wh = boot && isObjectLike(boot.webhost) ? boot.webhost : null;
    if (!wh) return;
    if (Array.isArray(wh.errors)) {
      for (let i = webhostErrorCursor; i < wh.errors.length; i += 1) {
        const rec = isObjectLike(wh.errors[i]) ? wh.errors[i] : {};
        const message = rec.message !== undefined && rec.message !== null
          ? rec.message
          : (rec.error !== undefined ? rec.error : String(wh.errors[i]));
        recordRuntimeError('webhost', typeof rec.phase === 'string' && rec.phase ? rec.phase : 'error', message);
      }
      webhostErrorCursor = Math.max(webhostErrorCursor, wh.errors.length);
      sample.webhostErrorCount = wh.errors.length;
    }
    const whConsole = isObjectLike(wh.console) ? wh.console : null;
    const entries = whConsole && Array.isArray(whConsole.entries) ? whConsole.entries : null;
    if (entries) {
      for (let i = consoleEntryCursor; i < entries.length; i += 1) {
        const entry = entries[i];
        if (!isObjectLike(entry) || entry.level !== 'error') continue;
        const args = Array.isArray(entry.args) ? entry.args : [];
        // Window listener errors are already recorded verbatim by the wrapper above.
        if (typeof args[0] === 'string' && args[0].startsWith('window event listener threw:')) continue;
        const text = args.map((arg) => {
          if (typeof arg === 'string') return arg;
          if (arg && typeof arg.message === 'string') return arg.message;
          try { return JSON.stringify(arg); } catch { return String(arg); }
        }).join(' ');
        recordRuntimeError('virtual-console', 'console-error', text || 'console.error');
      }
      consoleEntryCursor = Math.max(consoleEntryCursor, entries.length);
    }
  }

  function refresh() {
    if (boot && typeof boot.getDiagnostics === 'function') {
      try {
        const diag = boot.getDiagnostics();
        sample.diagnostics = safeJsonClone(diag);
        if (diag && diag.frames && typeof diag.frames.renderedFrames === 'number') {
          sample.frameCount = diag.frames.renderedFrames;
        }
        if (diag && typeof diag.mode === 'string' && diag.mode.length > 0) sample.mode = diag.mode;
        sample.core = diag && isObjectLike(diag.core) ? safeJsonClone(diag.core) : null;
        // Measured timings ride the same refresh as diagnostics so the Node
        // poll (and direct page readers) see the latest presented frame.
        // The host-measured `wallToSettled`, when the runner attached one,
        // survives the refresh verbatim.
        const priorWallToSettled = sample.timings && typeof sample.timings.wallToSettled === 'number'
          && Number.isFinite(sample.timings.wallToSettled) && sample.timings.wallToSettled >= 0
          ? sample.timings.wallToSettled
          : null;
        sample.timings = { ...shapeBootTimings(diag), wallToSettled: priorWallToSettled };
      } catch {
        // Keep the previous diagnostics snapshot.
      }
    }
    try {
      snapshotRuntimeSources();
    } catch {
      // Keep previously collected runtime errors.
    }
    sample.runtimeErrors = runtimeErrors.slice();
    sample.runtimeErrorCount = runtimeErrorTotal;
    if (doc) {
      try {
        sample.zeroDom = zeroDomFromProbe(collectPageDomEvidence(doc));
      } catch {
        sample.zeroDom = null;
      }
    }
    return sample;
  }

  sample.refreshDiagnostics = () => refresh().diagnostics;
  // M816 round 2: the frozen-clock driver is built below next to the boot
  // options (after `boot` exists); the dispose closure reaches it through
  // this ref so teardown order stays driver-then-boot.
  const frozenDriverRef = { current: null };
  function refreshFrozenClockStats() {
    const driver = frozenDriverRef.current;
    if (!driver) return;
    try {
      sample.frozenClockFrames = driver.getStats().frameIndex;
    } catch {
      // Keep the last recorded count.
    }
  }

  sample.dispose = () => {
    removePageListeners();
    // M816 round 2: drop any pending synthesized tick before disposing the
    // boot so a late host rAF can never render into a disposed boot.
    try { if (frozenDriverRef.current) frozenDriverRef.current.dispose(); } catch { /* ignore */ }
    try {
      return boot && typeof boot.dispose === 'function' ? boot.dispose() : { disposed: false };
    } catch {
      return { disposed: false };
    }
  };

  win.__airSample = sample;
  if (doc && typeof doc === 'object') {
    win.__airSampleProbe = () => collectPageDomEvidence(doc);
  }

  try {
    const env = options.env || createBrowserEnvFromPage(globals, baseUrl);
    const callerBootOptions = isObjectLike(options.bootOptions) && !Array.isArray(options.bootOptions)
      ? options.bootOptions
      : {};
    const hasExplicitCoreForm = (options.coreWasmUrl !== undefined && options.coreWasmUrl !== null)
      || (options.coreWasm !== undefined && options.coreWasm !== null)
      || (options.unifiedCore !== undefined && options.unifiedCore !== null)
      || (callerBootOptions.coreWasmUrl !== undefined && callerBootOptions.coreWasmUrl !== null)
      || (callerBootOptions.coreWasm !== undefined && callerBootOptions.coreWasm !== null)
      || (callerBootOptions.unifiedCore !== undefined && callerBootOptions.unifiedCore !== null);
    const hasLegacyShaperBytes = options.shaperWasmBytes !== undefined && options.shaperWasmBytes !== null;
    const hasLegacyShaperUrl = typeof options.shaperUrl === 'string' && options.shaperUrl.length > 0;
    const hasLegacyShaperObject = callerBootOptions.shaper !== undefined && callerBootOptions.shaper !== null;
    const legacyFlag = callerBootOptions.legacyWasm !== undefined && callerBootOptions.legacyWasm !== null
      ? callerBootOptions.legacyWasm === true
      : options.legacyWasm === true;
    const legacyWasmRequested = legacyFlag || hasLegacyShaperBytes || hasLegacyShaperUrl || hasLegacyShaperObject;
    const legacyWasmActive = legacyWasmRequested && !hasExplicitCoreForm;
    let shaperWasmBytes = hasLegacyShaperBytes ? options.shaperWasmBytes : null;
    if (legacyWasmActive && shaperWasmBytes === null && !hasLegacyShaperObject) {
      shaperWasmBytes = await fetchShaperWasmBytes(
        env,
        baseUrl,
        hasLegacyShaperUrl ? options.shaperUrl : undefined,
      );
    }
    const fontsManifestRaw = options.fontsManifestUrl !== undefined && options.fontsManifestUrl !== null
      ? options.fontsManifestUrl
      : (options.fonts === true ? SYSTEM_FONTS_MANIFEST_PATH : (typeof options.fonts === 'string' ? options.fonts : null));
    let systemFonts = null;
    if (fontsManifestRaw) {
      try {
        systemFonts = await loadSystemFontFaces({ env, baseUrl, manifestUrl: fontsManifestRaw });
      } catch {
        systemFonts = null;
      }
    }

    const createBoot = typeof options.createBoot === 'function' ? options.createBoot : createAirGameBoot;
    const customEvaluator = typeof options.evaluator === 'function' ? options.evaluator : null;
    const qualityPinRequest = {
      ...(options.pinRenderScale !== undefined && options.pinRenderScale !== null
        ? { renderScale: options.pinRenderScale } : {}),
      ...(typeof options.pinAutoQuality === 'boolean' ? { autoQuality: options.pinAutoQuality } : {}),
    };
    // M816 (M796 gap #4): standalone presentation is patched onto the virtual
    // window before the first game script can run its iframe check.
    const embeddedPresentation = resolveEmbeddedPresentation(options);
    sample.embedded = embeddedPresentation;
    // M921: sanitised storage preset — applied inside the same pre-script
    // evaluator wrapper as the quality pin (before the first game script
    // reads persisted settings), never after boot.
    const storagePresetRequest = sanitizeStoragePreset(options.storagePreset);
    const hasStoragePreset = Object.keys(storagePresetRequest.localStorage).length > 0
      || Object.keys(storagePresetRequest.sessionStorage).length > 0;
    const evaluator = (code, winRef, meta) => {
      installVirtualErrorHooks(winRef);
      if (!embeddedPresentation) applyStandalonePresentationToVirtualWindow(winRef);
      // M921: seed localStorage/sessionStorage before game scripts run.
      if (hasStoragePreset) {
        sample.storagePreset = applyStoragePresetToVirtualWindow(winRef, storagePresetRequest);
      }
      // M738: pin deterministically before the first game script reads its settings.
      sample.qualityPin = applyQualityPinToVirtualWindow(winRef, qualityPinRequest);
      if (customEvaluator) return customEvaluator(code, winRef, meta);
      return evaluateGameScript(code, winRef, meta, { ambient: globals, baseUrl });
    };
    const scriptErrors = options.scriptErrors === 'record' ? 'record' : 'throw';
    const bootOptions = {
      ...(options.bootOptions && typeof options.bootOptions === 'object' ? options.bootOptions : {}),
      // Runner-owned keys always win over caller extras.
      evaluator,
      mode,
      scriptErrors,
    };
    if (legacyWasmActive) {
      if (bootOptions.legacyWasm === undefined || bootOptions.legacyWasm === null) bootOptions.legacyWasm = true;
    }
    if (bootOptions.wasmBr === undefined && bootOptions.allowWasmBr === undefined) {
      bootOptions.wasmBr = true;
    }
    // M812 (M736-B3): the sample runner installs the WebAudio shim by default
    // (`audio: true`) unless the caller explicitly opts out. Precedence mirrors
    // the boot's own surface: an explicit `bootOptions.audio` /
    // `bootOptions.installAudio` (already spread above) wins, then the
    // top-level `options.audio` request, then the default. Never clobbers a
    // caller-provided shim-options object.
    const callerAudio = bootOptions.audio !== undefined && bootOptions.audio !== null
      ? bootOptions.audio
      : (bootOptions.installAudio !== undefined && bootOptions.installAudio !== null ? bootOptions.installAudio : undefined);
    const audioRequest = callerAudio !== undefined
      ? callerAudio
      : (options.audio !== undefined && options.audio !== null ? options.audio : true);
    if (callerAudio === undefined) bootOptions.audio = audioRequest;
    sample.audioRequested = audioRequest !== false
      && !(isObjectLike(audioRequest) && !Array.isArray(audioRequest) && typeof audioRequest !== 'function'
        && (audioRequest.enabled === false || audioRequest.install === false));
    // M812 (M763 follow-up): forward the opt-in held clock. An explicit
    // `bootOptions.holdClockWhileMediaGated` (already spread) wins over the
    // top-level request and is forwarded verbatim (non-boolean junk fails
    // closed at boot factory time); unset forwards the top-level request.
    if (bootOptions.holdClockWhileMediaGated === undefined || bootOptions.holdClockWhileMediaGated === null) {
      bootOptions.holdClockWhileMediaGated = options.holdClockWhileMediaGated === true;
    }
    sample.bootOptions = {
      holdClockWhileMediaGated: bootOptions.holdClockWhileMediaGated === true,
      ...(callerAudio !== undefined ? { audio: callerAudio } : (options.audio !== undefined && options.audio !== null ? { audio: options.audio } : {})),
    };
    // M816 (M796 gap #5): frozen-clock capture. An explicit
    // `bootOptions.virtualTime` (already spread) wins verbatim and is recorded
    // when it sanitises; otherwise the top-level `frozenClockMs` request (or
    // the `frozenClock: true` boolean shorthand) pins the boot virtual clock
    // at that seed. Unset/junk leaves the live clock untouched.
    const callerVirtualTime = bootOptions.virtualTime !== undefined && bootOptions.virtualTime !== null
      ? bootOptions.virtualTime
      : undefined;
    const frozenClockRequest = options.frozenClockMs !== undefined && options.frozenClockMs !== null
      ? options.frozenClockMs
      : (options.frozenClock === true ? true : undefined);
    const frozenClockMs = callerVirtualTime !== undefined
      ? sanitizeFrozenClockMs(callerVirtualTime === true ? 0 : callerVirtualTime)
      : sanitizeFrozenClockMs(frozenClockRequest);
    sample.frozenClockMs = frozenClockMs;
    if (callerVirtualTime === undefined && frozenClockMs !== null) {
      bootOptions.virtualTime = frozenClockMs;
    }
    // M816 round 2 (M796 gap #5): in frozen mode the runner owns frame
    // scheduling. A `virtualTime` seed alone does not hold the phase: the
    // boot frame loop ticks over the raw host rAF and the boot clock honors
    // every finite explicit timestamp verbatim, so the first real Chrome
    // rAF timestamp supersedes the seed. Install a deterministic
    // `deps.requestFrame` that still defers to a real host rAF (compositor
    // present + CDP screenshot keep working) but invokes the loop callback
    // with synthesized timestamps `seed + frameIndex * 16`. A caller-
    // supplied `deps.requestFrame` wins verbatim and is recorded as
    // `caller`; a supplied half is completed with the host pass-through so
    // synthesized and host timestamps never mix. Skipped when the caller
    // pinned `virtualTime: false` (live clock) — frozenClockMs sanitises
    // that to null above, so only a real seed lands here.
    // M938: minimum game-clock age gate. Resolved before the frozen driver
    // is built (it also decides whether a shared controllable clock is
    // needed); recorded on the sample either way (0 = legacy readiness).
    const minGameAgeMs = resolveMinGameAgeMs(options, globals);
    sample.minGameAgeMs = minGameAgeMs;
    // M1485 R3: pause-frozen-on-ready flag (only meaningful with a pinned
    // frozen clock; resolved from explicit option or the runner query).
    const pauseFrozenOnReady = frozenClockMs !== null && resolvePauseFrozenOnReady(options, globals);
    sample.pauseFrozenOnReady = pauseFrozenOnReady;
    // M938 frozen clock wiring (M928 fix targets 1-2): in frozen mode a
    // shared controllable clock whose `now()` IS the current frozen instant
    // is forwarded as the boot's `options.clock` unless the caller already
    // supplied one. The boot uses it as its clock source head (pre-first-
    // tick reads, `boot.now()` in live mode), and the frame driver advances
    // it in lockstep with `seed + frameIndex * 16`, so virtual
    // `performance.now()` / rAF callback timestamps / `boot.now()` all read
    // the same advancing virtual timeline with exact 16ms deltas. In
    // virtual mode the boot still pins webhost `performance.now()` to its
    // own pinned clock (boot.mjs M680 C2), and the driver scrubs that clock
    // (`setVirtualTime`) to the same instants — the two advance together.
    let frozenClock = null;
    let frozenDriver = null;
    if (frozenClockMs !== null) {
      const callerClock = bootOptions.clock !== undefined && bootOptions.clock !== null
        ? bootOptions.clock
        : (options.clock !== undefined && options.clock !== null ? options.clock : undefined);
      frozenClock = callerClock === undefined
        ? createControllableClock({ seed: frozenClockMs })
        : callerClock;
      if (callerClock === undefined) bootOptions.clock = frozenClock;
      else if (bootOptions.clock === undefined || bootOptions.clock === null) bootOptions.clock = callerClock;
    }
    if (frozenClockMs !== null) {
      const callerDeps = isObjectLike(bootOptions.deps) && !Array.isArray(bootOptions.deps)
        ? bootOptions.deps
        : null;
      const callerRequestFrame = callerDeps && typeof callerDeps.requestFrame === 'function'
        ? callerDeps.requestFrame
        : null;
      const callerCancelFrame = callerDeps && typeof callerDeps.cancelFrame === 'function'
        ? callerDeps.cancelFrame
        : null;
      if (callerRequestFrame) {
        sample.frozenClockDriver = 'caller';
      } else {
        const hostRequestFrame = typeof env.requestAnimationFrame === 'function'
          ? (cb) => env.requestAnimationFrame(cb)
          : null;
        const hostCancelFrame = typeof env.cancelAnimationFrame === 'function'
          ? (id) => env.cancelAnimationFrame(id)
          : null;
        frozenDriver = createFrozenFrameDriver({
          seed: frozenClockMs,
          schedule: hostRequestFrame,
          cancelHostFrame: hostCancelFrame,
          clock: frozenClock,
        });
        frozenDriverRef.current = frozenDriver;
        bootOptions.deps = {
          ...(callerDeps || {}),
          requestFrame: frozenDriver.requestFrame,
          cancelFrame: callerCancelFrame || frozenDriver.cancelFrame,
        };
        sample.frozenClockDriver = 'installed';
      }
    }
    if (options.preserveDrawingBuffer === true) {
      const callerAttrs = isObjectLike(bootOptions.contextAttributes) && !Array.isArray(bootOptions.contextAttributes)
        ? bootOptions.contextAttributes
        : {};
      bootOptions.contextAttributes = { ...callerAttrs, preserveDrawingBuffer: true };
    }
    if (systemFonts && systemFonts.faces.length > 0) {
      const callerFaces = Array.isArray(bootOptions.fontFaces) ? bootOptions.fontFaces.slice() : null;
      const callerHasBytes = bootOptions.fontBytes !== undefined && bootOptions.fontBytes !== null;
      let appliedSystemFaces = false;
      if (callerFaces) {
        bootOptions.fontFaces = callerFaces.concat(systemFonts.faces);
        appliedSystemFaces = true;
      } else if (!callerHasBytes) {
        bootOptions.fontFaces = systemFonts.faces.slice();
        appliedSystemFaces = true;
      }
      if (appliedSystemFaces && typeof bootOptions.loadFont !== 'function') {
        bootOptions.loadFont = createResilientFontLoader(env, systemFonts.faces);
      }
    }
    const bootInput = {
      env,
      baseUrl,
      options: bootOptions,
    };
    if (shaperWasmBytes !== null) bootInput.shaperWasmBytes = shaperWasmBytes;
    if (hasExplicitCoreForm) {
      if (options.coreWasmUrl !== undefined && options.coreWasmUrl !== null) bootInput.coreWasmUrl = options.coreWasmUrl;
      if (options.coreWasm !== undefined && options.coreWasm !== null) bootInput.coreWasm = options.coreWasm;
      if (options.unifiedCore !== undefined && options.unifiedCore !== null) bootInput.unifiedCore = options.unifiedCore;
    } else if (!legacyWasmActive) {
      bootInput.coreWasmUrl = resolveCoreWasmUrl(baseUrl);
    }
    if (options.viewport && typeof options.viewport === 'object') bootInput.viewport = { ...options.viewport };
    else bootInput.viewport = { ...DEFAULT_SAMPLE_VIEWPORT };
    if (typeof options.fetchText === 'function') bootInput.fetchText = options.fetchText;
    if (typeof options.fetchBytes === 'function') bootInput.fetchBytes = options.fetchBytes;

    boot = createBoot(bootInput);
    win.__airSampleBoot = boot;
    // M1485: frozen-clock step/post-steps pump hook. Installed only when the
    // boot pinned a frozen clock; when the driver is caller-owned
    // (`frozenClockDriver: 'caller'`) or live, the hooks report
    // `frozen-driver-unavailable` and callers fall back to their previous
    // behavior. The Node CDP runner calls these to pause the host loop,
    // pump exact virtual ms during scripted `wait`/click-settle steps and
    // after the steps, present the pumped pose, then resume the host loop
    // after the final screenshot.
    const frozenLoopState = { paused: false };
    function liveFrozenDriver() {
      const driver = frozenDriverRef.current;
      if (!driver) return null;
      if (typeof driver.isDisposed === 'function' && driver.isDisposed()) return null;
      return driver;
    }
    function installFrozenPumpHooks() {
      if (typeof win !== 'object' && typeof win !== 'function') return;
      win.__airSamplePauseFrozen = function () {
        const driver = liveFrozenDriver();
        if (!driver) return { ok: false, error: 'frozen-driver-unavailable' };
        // M1485 P1-2 defensive re-pause: if the boot loop is somehow running
        // again (e.g. boot.started === true) while our paused flag is still
        // set, stop it again instead of returning a stale already-paused
        // result that leaves a live host rAF registration drifting the clock.
        const bootRunning = !!(boot && boot.started === true);
        if (frozenLoopState.paused && !bootRunning) return { ok: true, paused: true, alreadyPaused: true };
        let stopped = false;
        try {
          if (boot && typeof boot.stop === 'function') stopped = boot.stop() !== false;
        } catch {
          stopped = false;
        }
        frozenLoopState.paused = true;
        return { ok: true, paused: true, stopped, alreadyPaused: false, wasRunning: bootRunning };
      };
      win.__airSampleResumeFrozen = function () {
        const driver = liveFrozenDriver();
        if (!driver) return { ok: false, error: 'frozen-driver-unavailable' };
        if (!frozenLoopState.paused) return { ok: true, paused: false, alreadyRunning: true };
        let started = false;
        try {
          if (boot && typeof boot.start === 'function' && boot.disposed !== true) {
            const pendingStart = boot.start();
            if (pendingStart && typeof pendingStart.catch === 'function') pendingStart.catch(() => {});
            started = true;
          }
        } catch {
          started = false;
        }
        frozenLoopState.paused = false;
        return { ok: true, paused: false, started };
      };
      win.__airSampleFrozenState = function () {
        const driver = liveFrozenDriver();
        const nowMs = bootNowMs(boot, frozenClock);
        return {
          ok: true,
          frozen: driver !== null,
          paused: frozenLoopState.paused,
          nowMs,
          seedMs: frozenClockMs,
          driver: driver && typeof driver.getStats === 'function' ? driver.getStats() : null,
        };
      };
      win.__airSamplePresentFrozen = function () {
        const driver = liveFrozenDriver();
        if (!driver) return { ok: false, error: 'frozen-driver-unavailable' };
        if (!boot || boot.disposed === true || typeof boot.render !== 'function') {
          return { ok: false, error: 'boot-render-unavailable' };
        }
        const at = bootNowMs(boot, frozenClock);
        try {
          // Presentation tick at the reached instant: drains the pending game
          // rAF registration once at the unchanged instant (mirrors the
          // original final __advanceVirtual(0) flush) and updates the AIR
          // overlay / canvas before the CDP screenshot.
          const rendered = boot.render(at === null ? undefined : at);
          return {
            ok: true,
            virtualNowMs: bootNowMs(boot, frozenClock),
            rendered: !!(rendered && rendered.rendered === true),
          };
        } catch (err) {
          return { ok: false, error: errorMessageOf(err) };
        }
      };
      win.__airSamplePumpFrozen = async function (ms, options) {
        const driver = liveFrozenDriver();
        if (!driver) {
          return { ok: false, error: 'frozen-driver-unavailable', pumpedMs: 0, pumpedFrames: 0, virtualNowMs: bootNowMs(boot, frozenClock) };
        }
        const opts = options && typeof options === 'object' ? options : {};
        const targetMs = typeof ms === 'number' ? ms : Number(ms);
        if (!Number.isFinite(targetMs) || targetMs < 0 || targetMs > FROZEN_CLOCK_MAX_MS) {
          return { ok: false, error: 'invalid-ms', pumpedMs: 0, pumpedFrames: 0, virtualNowMs: bootNowMs(boot, frozenClock) };
        }
        let stepMs = typeof opts.stepMs === 'number' && Number.isFinite(opts.stepMs) && opts.stepMs > 0
          ? opts.stepMs
          : null;
        if (stepMs === null && typeof driver.getStats === 'function') {
          const stats = driver.getStats();
          if (stats && typeof stats.stepMs === 'number' && stats.stepMs > 0) stepMs = stats.stepMs;
        }
        if (stepMs === null) stepMs = FROZEN_CLOCK_FRAME_STEP_MS;
        const yieldBatch = Number.isInteger(opts.yieldBatch) && opts.yieldBatch >= 1
          ? opts.yieldBatch
          : GAME_AGE_PUMP_BATCH;
        let remaining = targetMs;
        let pumpedFrames = 0;
        let yields = 0;
        let lastInstant = bootNowMs(boot, frozenClock);
        while (remaining > 1e-9) {
          const delta = Math.min(stepMs, remaining);
          const instant = driver.advanceGameClockStep(boot, delta);
          if (instant === null) {
            return {
              ok: false,
              error: 'frozen-driver-disposed',
              pumpedMs: targetMs - remaining,
              pumpedFrames,
              yields,
              virtualNowMs: lastInstant,
            };
          }
          lastInstant = instant;
          remaining = Math.max(0, remaining - delta);
          pumpedFrames += 1;
          // Flush microtasks queued by game callbacks before the next step.
          await Promise.resolve();
          // Batched 0ms macrotask yield (GAME_AGE_PUMP_BATCH frames) so host
          // timers / CDP / observers can progress; the boot loop is paused by
          // the caller so no host rAF tick can advance the frozen clock here.
          if (pumpedFrames % yieldBatch === 0 && remaining > 1e-9) {
            yields += 1;
            await new Promise((resolve) => { setTimeout(resolve, 0); });
          }
        }
        try {
          if (typeof sample.refreshDiagnostics === 'function') sample.refreshDiagnostics();
        } catch { /* best-effort diagnostics refresh */ }
        try {
          if (typeof driver.getStats === 'function') sample.frozenClockFrames = driver.getStats().frameIndex;
        } catch { /* ignore */ }
        const nowAfter = bootNowMs(boot, frozenClock);
        return {
          ok: true,
          pumpedMs: targetMs,
          pumpedFrames,
          yields,
          virtualNowMs: nowAfter !== null ? nowAfter : lastInstant,
          paused: frozenLoopState.paused,
        };
      };
    }
    if (frozenClockMs !== null) installFrozenPumpHooks();
    await boot.init();
    // M816 round 2: in frozen mode the boot clock starts at the seed; scrub
    // it there explicitly so pre-start reads (init-time game code) and the
    // first loop tick share the frozen phase instead of the first real
    // host rAF timestamp. Best-effort: caller-driven loops and live clocks
    // skip this.
    if (frozenDriver) frozenDriver.syncBootClock(boot);
    await boot.start();
    refreshFrozenClockStats();

    const requestFrame = typeof env.requestAnimationFrame === 'function'
      ? (cb) => env.requestAnimationFrame(cb)
      : (cb) => setTimeout(cb, 0);
    // Frozen mode waits on the real host rAF (compositor still advances) but
    // budgets on real elapsed time from the page clock, never on the frozen
    // game clock — otherwise a synthesized timeline could spin the raw
    // loop forever after the wall budget expires (or instant-timeout).
    //
    // M938 game-age gate (default 0 = legacy readiness exactly): the age
    // baseline is the game-visible instant right after `boot.start()` (the
    // stage-ready instant, before the first waited frame). When
    // `minGameAgeMs > 0`, the loop additionally waits until the game clock
    // has advanced at least that far past the baseline: frozen mode pumps
    // synthesized game-clock steps (`advanceGameClockStep`, +16ms each on
    // `boot.now()` / virtual `performance.now()` + game rAF drain) in
    // batches of `GAME_AGE_PUMP_BATCH` with a macrotask yield between
    // batches, then runs one presenting `boot.render` at the reached age;
    // live mode (and a caller-driven frozen loop) waits out real host
    // frames. The deadline stays wall-clock based, so a game clock that
    // never advances still times out fail-closed instead of spinning.
    const ageBaselineMs = bootNowMs(boot, frozenClock);
    function refreshGameAge() {
      const nowGameMs = bootNowMs(boot, frozenClock);
      sample.gameAgeMs = ageBaselineMs !== null && nowGameMs !== null
        ? Math.max(0, nowGameMs - ageBaselineMs)
        : null;
      return sample.gameAgeMs;
    }
    refreshGameAge();
    const deadline = nowMsFrom(globals) + timeoutMs;
    for (;;) {
      refresh();
      refreshFrozenClockStats();
      const diagnosticFailure = sampleFailureFromDiagnostics(sample.diagnostics, runtimeErrors);
      if (diagnosticFailure) {
        throw sampleError(SAMPLE_ERROR_CODES.SCRIPT_FAILED, `sample boot reported failures: ${diagnosticFailure}`);
      }
      if (sample.frameCount >= minFrames) {
        const ageMs = refreshGameAge();
        if (minGameAgeMs <= 0 || (ageMs !== null && ageMs >= minGameAgeMs)) break;
        if (nowMsFrom(globals) >= deadline) {
          throw sampleError(
            SAMPLE_ERROR_CODES.FRAME_TIMEOUT,
            `timed out after ${timeoutMs}ms waiting for ${minGameAgeMs}ms game age (gameAgeMs=${ageMs === null ? 'null' : Math.round(ageMs)}, frameCount=${sample.frameCount})`,
          );
        }
        if (frozenDriver) {
          // M1485 exact-horizon pump: advance the game clock by the exact
          // remaining age in chunks of at most one driver step (`stepMs`,
          // default 16ms) with a shortened final chunk for non-multiple
          // targets (e.g. 1234 -> 77 x 16 + 2) so the reached age lands on
          // minGameAgeMs exactly instead of rounding up to the next lattice
          // point. At most GAME_AGE_PUMP_BATCH frames run before one
          // macrotask yield (letting CDP polls, timers and the GPU command
          // channel progress); each frame drains `boot.frameQueue` at its
          // exact instant. The horizon is checked after EVERY frame, and
          // once the reached age hits the target the outer loop breaks
          // immediately without another yield, so a host rAF tick during a
          // yield cannot push the clock past the target. Yields are also
          // skipped when the remaining distance is within one batch (<=
          // GAME_AGE_PUMP_BATCH * stepMs): the final stretch then runs
          // synchronously and a host tick cannot cross the target.
          const driverStats = typeof frozenDriver.getStats === 'function' ? frozenDriver.getStats() : null;
          const stepSize = driverStats && typeof driverStats.stepMs === 'number' && driverStats.stepMs > 0
            ? driverStats.stepMs
            : FROZEN_CLOCK_FRAME_STEP_MS;
          let remaining = ageMs === null ? minGameAgeMs : Math.max(0, minGameAgeMs - ageMs);
          let pumpedThisRound = 0;
          while (pumpedThisRound < GAME_AGE_PUMP_BATCH && remaining > 1e-9) {
            const delta = Math.min(stepSize, remaining);
            const instant = frozenDriver.advanceGameClockStep(boot, delta);
            if (instant === null) {
              throw sampleError(SAMPLE_ERROR_CODES.FRAME_TIMEOUT, 'timed out waiting for game age: frozen frame driver is disposed');
            }
            sample.gameAgePumpedFrames += 1;
            pumpedThisRound += 1;
            remaining = Math.max(0, remaining - delta);
            const batchAge = refreshGameAge();
            if (batchAge !== null) {
              remaining = Math.max(0, minGameAgeMs - batchAge);
              if (batchAge >= minGameAgeMs) break;
            }
          }
          refreshFrozenClockStats();
          const reachedAge = refreshGameAge();
          if (reachedAge !== null && reachedAge >= minGameAgeMs) break;
          if (remaining > stepSize * GAME_AGE_PUMP_BATCH) {
            await new Promise((resolve) => { setTimeout(resolve, 0); });
          }
          continue;
        }
        // Live mode / caller-driven loop: fall through to the host-frame
        // wait below so real frames carry the clock forward.
      }
      if (nowMsFrom(globals) >= deadline) {
        throw sampleError(
          SAMPLE_ERROR_CODES.FRAME_TIMEOUT,
          `timed out after ${timeoutMs}ms waiting for ${minFrames} rendered frames (frameCount=${sample.frameCount})`,
        );
      }
      await new Promise((resolve) => { requestFrame(() => resolve()); });
      // M1485 P1-1: do NOT scrub the boot clock to the NEXT frozen lattice
      // instant after a host frame. The just-presented frame already left
      // `boot.now()` / the shared clock at its exact timestamp (`seed + n *
      // stepMs`), so breaking the readiness loop here leaves the game-visible
      // instant at the last PRESENTED frame (with minFrames=1: exactly the
      // seed). This lets scripted steps start at seed like the original
      // frozen capture (click @ seed) and lets the first frozen pump step
      // advance seed -> seed + 16 with a 16ms game dt instead of skipping the
      // scrubbed-to-next instant and delivering a doubled 32ms dt.
      if (frozenDriver) refreshFrozenClockStats();
      refreshGameAge();
    }
    refreshGameAge();
    // M1485 R3: stop the frozen boot frame loop the moment readiness is
    // reached (BEFORE the presenting render and BEFORE `sample.ready = true`)
    // when pause-frozen-on-ready is active. The Node runner polls
    // `window.__airSample.ready` with a wall sleep and then probes the DOM
    // before executeRunnerSteps pauses the loop; every host rAF firing in
    // that window would advance the frozen clock by 16ms and shift the first
    // click to seed + 16k. `boot.stop()` cancels the pending host rAF through
    // the frozen driver (driver.pending === 0); `frozenLoopState.paused` is
    // set so `window.__airSamplePauseFrozen()` is idempotent
    // (`{ ok:true, paused:true, alreadyPaused:true }`) and
    // `window.__airSampleResumeFrozen()` (called by captureSampleInChrome's
    // finally after the screenshot) restarts the loop from the exact current
    // frozen clock without jumping ahead.
    if (pauseFrozenOnReady && frozenDriver) {
      let stopped = false;
      try {
        if (boot && typeof boot.stop === 'function') stopped = boot.stop() !== false;
      } catch {
        stopped = false;
      }
      frozenLoopState.paused = true;
      sample.frozenPausedOnReady = stopped;
      refreshFrozenClockStats();
    }
    // Present the pumped game state once at the reached age (flushes the
    // queued GL commands and draws the latest pose before `ready`).
    if (sample.gameAgePumpedFrames > 0 && boot && boot.disposed !== true && typeof boot.render === 'function') {
      const presentAt = bootNowMs(boot, frozenClock);
      boot.render(presentAt === null ? undefined : presentAt);
      refreshGameAge();
    }

    refresh();
    const finalFailure = sampleFailureFromDiagnostics(sample.diagnostics, runtimeErrors);
    if (finalFailure) {
      throw sampleError(SAMPLE_ERROR_CODES.SCRIPT_FAILED, `sample boot reported failures: ${finalFailure}`);
    }
    sample.ready = true;
    refresh();
    win.__airSample = sample;
    return { sample, boot, env };
  } catch (err) {
    sample.ready = false;
    sample.error = {
      name: err && err.name ? String(err.name) : 'Error',
      code: err && err.code ? String(err.code) : null,
      message: errorMessageOf(err),
    };
    try { refresh(); } catch { /* keep partial evidence */ }
    removePageListeners();
    win.__airSample = sample;
    if (err && typeof err === 'object') err.sample = sample;
    throw err;
  }
}
