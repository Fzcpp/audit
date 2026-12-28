/**
 * Headless-Chrome capture for the AIR visual-diff tool (Node 20 built-ins only).
 *
 * Captures screenshots of:
 *   - the original game page served from `games/<id>/site` (static server in
 *     this module, loopback only), at a given viewport / devicePixelRatio, and
 *   - optionally the AIR1 rendered sample page produced by
 *     `tools/air-sample-runner/run-sample.mjs` (imported `runSample`; that tool
 *     plus `tools/air-demo/run-headless.mjs` are never edited here).
 *
 * Chrome is launched headless with an isolated temporary `--user-data-dir`
 * under OS Temp and driven over CDP (Node built-in `fetch` + the air-demo
 * `createCdpClient`, with the air-sample-runner's built-in RFC 6455 WebSocket
 * client injected so Node 20 works without `--experimental-websocket`).
 * Pure helpers (`resolveChromePath`, `buildChromeArgs`, `createCdpClient`,
 * `extractDevToolsWsUrl`, `acquireBrowserSlot`, `terminateChromeChild`,
 * `removeDirWithRetry`) are reused by import from `tools/air-demo/run-headless.mjs`.
 *
 * Browser-channel discipline matches air-demo: one `.team/slots/` slot via
 * atomic `wx` create, rename release, and refusal while `.team/chrome.lock`
 * or `.team/air-perf-active` exists. Capture is the functional gate only —
 * reports set `windowValid=false`, `perfClaim=false`. No bytes ever touch
 * `reports/`; callers pass output paths guarded by `assertVisualDiffPathAllowed`
 * (defined here, shared with `compare.mjs`).
 *
 * Frozen clock (M939, opt-in): `--frozen-clock [<seedMs>]` injects a virtual
 * clock init script via `Page.addScriptToEvaluateOnNewDocument` BEFORE
 * navigation, so `performance.now()`, `Date.now()`, `new Date()`,
 * `requestAnimationFrame` timestamps and `setTimeout`/`setInterval` deadlines
 * all read one deterministic virtual timeline starting at `seedMs` (bare
 * `--frozen-clock` = seed 0, matching the AIR runner's `--freeze-clock`).
 * Before the screenshot the virtual clock is advanced by `--advance-ms`
 * virtual ms (default: the `--settle-ms` value) in `--virtual-step-ms` steps
 * (default 16ms, exact remainder on the last step) via
 * `window.__advanceVirtual(stepMs)`. Inside each step, due virtual timers
 * fire at their virtual deadlines in `(due, insertionSeq)` order, then the
 * pending rAF batch fires once at the step's target instant. Game rAF
 * callbacks and virtual timers NEVER fire on real wall-clock/compositor
 * scheduling — host compositor frames do not tick the game, so tick count
 * and `dt` sequences are independent of host load. `advanceMs: 0` still
 * flushes one rAF batch at the seed (`__advanceVirtual(0)`) before the
 * screenshot so an initial frame is drawn. `--advance-ms` or
 * `--virtual-step-ms` without `--frozen-clock` imply seed 0.
 * Limitations disclosed: `Date` is wrapped by a `FrozenDate` function
 * (`Object.setPrototypeOf(FrozenDate, RealDate)`, `FrozenDate.prototype =
 * RealDate.prototype`, `RealDate.prototype.constructor = FrozenDate`, and
 * `Reflect.construct(RealDate, args, new.target)` for construction) so
 * `instanceof`, `class X extends Date`, static `Date.parse`/`Date.UTC` and
 * `Date.prototype.constructor` behave normally, but identity comparisons
 * against a pre-injection cached `Date` reference differ. Microtasks
 * (`Promise.then`, `queueMicrotask`) still run on real JS microtask turns
 * (drained between CDP steps), not synchronously inside `__advanceVirtual`.
 * Without the flag no init script is sent and the capture flow is
 * byte-identical to the legacy path.
 *
 * Scripted steps (M997, opt-in): `--steps-file <path>` / `--steps-json <json>`
 * execute the AIR sample runner's step vocabulary (`tools/air-sample-runner/
 * run-sample.mjs` M921/M978 `sanitizeSteps` schema — `wait`, `click`,
 * `pointer`, `key`, `wheel`, `screenshot`, `eval`, `preset`) against the REAL
 * document via CDP after load + `--wait-for`, before the settle/frozen-clock
 * advance and the final screenshot, so survey drivers run identical step
 * files on both arms. Two additive aliases are normalised before sanitising
 * for hand-rolled survey drivers: `{type:'sleep', ms|sleep|durationMs}` maps
 * to `wait`, `{type:'press'}` maps to `{type:'key', action:'press'}`, and
 * `eval` accepts `expression`/`code` as aliases of `expr`. Actions use real
 * CDP input (`Input.dispatchMouseEvent` at the element centre from
 * `getBoundingClientRect`, `Input.dispatchKeyEvent` keyDown/keyUp/char) with
 * an `el.click()` fallback when mouse dispatch itself fails; `eval` runs
 * `Runtime.evaluate` with `awaitPromise: true, returnByValue: true` and page
 * throws record `ok:false` without aborting the remaining steps.
 * `screenshot` steps capture `Page.captureScreenshot` after a short bounded
 * settle (per-step `settleMs` → `--step-screenshot-settle-ms` → 50ms, clamped
 * to <=200ms; never the main capture's multi-second rAF streak poll) into
 * `<stepsOutDir>/step-<NN>-<label>.png`. Under `--frozen-clock`, `wait` /
 * click-settle / screenshot-settle steps pump the virtual clock
 * (`__advanceVirtual`) instead of sleeping on the wall clock. Per-step
 * results ride back as `steps`/`stepsResults` + `stepsPass` (`null` when no
 * steps ran) + `stepScreenshots`; a failing step records `stepsPass:false`
 * but never aborts the capture (the final screenshot is still taken as
 * evidence).
 *
 * M1485 frozen-clock step timeline (documented exact sequence, mirrored by
 * the AIR arm via `buildAirArmOptions` + `planFrozenStepsTimeline`):
 *   1. the frozen init script pins vnow = seedMs BEFORE navigation, so the
 *      page loads at seedMs and NO virtual timer / rAF callback runs until
 *      the first `__advanceVirtual` call;
 *   2. scripted steps run at seedMs: a `click` before any wait happens at
 *      exactly seedMs (click `settleMs` default 0 pumps nothing; a positive
 *      `settleMs` pumps that many virtual ms via `__advanceVirtual` chunks);
 *      each `wait` with ms > 0 pumps exactly ms in virtualStepMs chunks with
 *      a shortened final remainder (`Math.min(step, remaining)`), e.g.
 *      wait 900 at 16ms = 56 x 16 + 4; each `screenshot` step pumps its
 *      effective settle (per-step settleMs or --step-screenshot-settle-ms,
 *      default 50ms, clamped <= 200ms) before capturing; `advance` is not an
 *      original step type (records unsupported step);
 *   3. after steps, `advanceMs` is pumped in the same virtualStepMs chunks
 *      (final chunk may be shorter so the total is exact);
 *   4. one final `__advanceVirtual(0)` rAF flush runs at the unchanged final
 *      instant, then the screenshot is captured.
 *   Final virtual instant = seedMs + sum(step pumps) + advanceMs. Example
 *   (seed 1000, advanceMs 2000, virtualStepMs 16):
 *   `[click #btn-campaign, wait 900]` -> click at 1000 -> wait to 1900 ->
 *   post advance 2000 -> final 3900; `[wait 2000, click, wait 1200]` ->
 *   wait to 3000 -> click at 3000 -> wait to 4200 -> post 2000 -> final 6200;
 *   zero-step menu cells -> final 1000 + advanceMs (3000 / 7000 for boxhead).
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  resolveChromePath,
  buildChromeArgs,
  createCdpClient,
  extractDevToolsWsUrl,
  acquireBrowserSlot,
  terminateChromeChild,
  removeDirWithRetry,
} from '../air-demo/run-headless.mjs';
import { resolveCdpWebSocketCtor } from '../air-sample-runner/ws-client.mjs';
import {
  runSample,
  assertReportPathAllowed,
  sanitizeSteps as sanitizeAirSteps,
  shapeStepResult,
  boundStepEvalResult,
  loadStepsSource as loadAirStepsSource,
  STEPS_MAX_COUNT,
  STEP_WAIT_MAX_MS,
} from '../air-sample-runner/run-sample.mjs';
import { validateGameId, resolveGameSiteDir, AUDIT_ROOT } from '../air-sample-runner/serve-sample.mjs';
import {
  planFrozenStepsTimeline,
  STEP_TIMELINE_SCREENSHOT_SETTLE_MAX_MS,
  STEP_TIMELINE_SCREENSHOT_DEFAULT_SETTLE_MS,
  STEP_TIMELINE_MAX_VIRTUAL_MS,
} from '../air-sample-runner/step-clock.mjs';

export const MODULE_PATH = fileURLToPath(import.meta.url);
export const CAPTURE_SCHEMA = 'air-visual-diff-capture/1';
export const DEFAULT_CAPTURE_TIMEOUT_MS = 30000;
export const DEFAULT_PAGE_SETTLE_MS = 1500;

/**
 * Frozen-clock virtual time (M939). Bare `--frozen-clock` pins at seed 0,
 * matching the AIR sample runner's `--freeze-clock` shorthand. The seed cap
 * mirrors run-sample's `FROZEN_CLOCK_MAX_MS` (one hour) so both arms accept
 * the same range; the step default mirrors browser-boot's 16ms frame step.
 */
export const FROZEN_CLOCK_DEFAULT_SEED_MS = 0;
export const FROZEN_CLOCK_MAX_MS = 3600000;
export const FROZEN_CLOCK_MAX_ADVANCE_MS = 3600000;
export const FROZEN_CLOCK_DEFAULT_STEP_MS = 16;
export const FROZEN_CLOCK_MAX_STEP_MS = 3600000;

/**
 * Validate a `--frozen-clock` seed token (CLI). Throws on junk, numbers
 * below 0 or above the cap; never silently snaps to 0.
 */
export function parseFrozenClockSeed(raw) {
  const n = Number(raw);
  if (typeof raw === 'string' && raw.trim() === '') {
    throw new Error(`--frozen-clock must be a finite number >= 0, got ${JSON.stringify(raw)}`);
  }
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    throw new Error(`--frozen-clock must be a finite number >= 0, got ${JSON.stringify(raw)}`);
  }
  if (!Number.isFinite(n) || n < 0 || n > FROZEN_CLOCK_MAX_MS) {
    throw new Error(`--frozen-clock must be a finite number >= 0 (<= ${FROZEN_CLOCK_MAX_MS}), got ${JSON.stringify(raw)}`);
  }
  return n;
}

/**
 * Sanitiser for programmatic frozen-clock options: returns a finite
 * in-range number or throws on present-but-invalid values. `undefined` /
 * `null` mean the option is absent (legacy live-clock path).
 */
function coerceFrozenNumber(raw, label, minExclusive, max) {
  const bound = minExclusive ? '> 0' : '>= 0';
  const msg = `${label} must be a finite number ${bound} (<= ${max}), got ${JSON.stringify(raw)}`;
  if (typeof raw !== 'number' && typeof raw !== 'string') throw new Error(msg);
  if (typeof raw === 'string' && raw.trim() === '') throw new Error(msg);
  const n = Number(raw);
  if (!Number.isFinite(n) || (minExclusive ? n <= 0 : n < 0) || n > max) throw new Error(msg);
  return n;
}

export function sanitizeFrozenClockOption(raw, label = 'frozenClockMs') {
  if (raw === undefined || raw === null) return null;
  return coerceFrozenNumber(raw, label, false, FROZEN_CLOCK_MAX_MS);
}

export function sanitizeFrozenAdvance(raw, fallback) {
  if (raw === undefined || raw === null) return fallback;
  return coerceFrozenNumber(raw, 'advanceMs', false, FROZEN_CLOCK_MAX_ADVANCE_MS);
}

export function sanitizeFrozenStep(raw, fallback = FROZEN_CLOCK_DEFAULT_STEP_MS) {
  if (raw === undefined || raw === null) return fallback;
  return coerceFrozenNumber(raw, 'virtualStepMs', true, FROZEN_CLOCK_MAX_STEP_MS);
}

export function parseFrozenAdvanceArg(raw, label = '--advance-ms') {
  const msg = `${label} must be a finite number >= 0 (<= ${FROZEN_CLOCK_MAX_ADVANCE_MS}), got ${JSON.stringify(raw)}`;
  if (typeof raw !== 'string' && typeof raw !== 'number') throw new Error(msg);
  if (typeof raw === 'string' && raw.trim() === '') throw new Error(msg);
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > FROZEN_CLOCK_MAX_ADVANCE_MS) throw new Error(msg);
  return n;
}

export function parseVirtualStepArg(raw, label = '--virtual-step-ms') {
  const msg = `${label} must be a finite number > 0 (<= ${FROZEN_CLOCK_MAX_STEP_MS}), got ${JSON.stringify(raw)}`;
  if (typeof raw !== 'string' && typeof raw !== 'number') throw new Error(msg);
  if (typeof raw === 'string' && raw.trim() === '') throw new Error(msg);
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n > FROZEN_CLOCK_MAX_STEP_MS) throw new Error(msg);
  return n;
}

/**
 * Resolve the frozen-clock options for one capture. Returns `null` when all
 * frozen options are absent (legacy path, zero side effects). When any of
 * `frozenClockMs`/`frozenClock`, `advanceMs`/`virtualAdvanceMs` or
 * `virtualStepMs`/`frozenStepMs` is given, returns `{ seedMs, advanceMs,
 * stepMs }` with `seedMs` defaulting to 0 and `advanceMs` defaulting to
 * `settleMs` (the virtual analogue of the legacy settle sleep). Throws on
 * invalid frozen options so callers fail closed before launching Chrome.
 */
export function resolveFrozenClockOptions(options = {}, settleMs = DEFAULT_PAGE_SETTLE_MS) {
  const opts = isObjectLike(options) ? options : {};
  const seed = sanitizeFrozenClockOption(
    opts.frozenClockMs !== undefined ? opts.frozenClockMs : opts.frozenClock,
    'frozenClockMs',
  );
  const hasAdvance = opts.advanceMs !== undefined || opts.virtualAdvanceMs !== undefined;
  const hasStep = opts.virtualStepMs !== undefined || opts.frozenStepMs !== undefined;
  if (seed === null && !hasAdvance && !hasStep) return null;
  const fallbackAdvance = Number.isInteger(settleMs) && settleMs >= 0 ? settleMs : DEFAULT_PAGE_SETTLE_MS;
  return {
    seedMs: seed === null ? FROZEN_CLOCK_DEFAULT_SEED_MS : seed,
    advanceMs: sanitizeFrozenAdvance(opts.advanceMs !== undefined ? opts.advanceMs : opts.virtualAdvanceMs, fallbackAdvance),
    stepMs: sanitizeFrozenStep(opts.virtualStepMs !== undefined ? opts.virtualStepMs : opts.frozenStepMs),
  };
}

/**
 * Build the frozen-clock init script injected before navigation (M939,
 * adapted from the M928 probe with deterministic pump-only scheduling).
 * One virtual timeline `vnow` starts at `seedMs`. `performance.now()`,
 * `performance.timeOrigin` (0, so `timeOrigin + now() === Date.now()`),
 * `Date.now()` and `new Date()` read it; `requestAnimationFrame` callbacks
 * fire ONLY from `__advanceVirtual(ms)` / `__setVirtual(t)` (never from host
 * compositor rAF), receiving `vnow` and firing at most once per pump call;
 * `setTimeout`/`setInterval` deadlines also live on `vnow` and fire at
 * `(due, insertionSeq)` order before the rAF batch at each advance target.
 * Interval timers re-arm from the firing instant (`vnow + delay`, min 1ms)
 * and timer callbacks per `__advanceVirtual` are capped (10000) to prevent
 * runaway catch-up storms. Returns the number of rAF callbacks fired.
 * `window.__virtualNow()` reads the clock, `window.__pendingRaf()` and
 * `window.__pendingTimers()` report queue sizes, and callback errors are
 * recorded on `window.__virtualClockErrors` (never rethrown into the page).
 */
export function buildFrozenClockInitScript(seedMs) {
  const seed = sanitizeFrozenClockOption(seedMs === undefined ? FROZEN_CLOCK_DEFAULT_SEED_MS : seedMs, 'seedMs');
  const json = JSON.stringify(seed === null ? FROZEN_CLOCK_DEFAULT_SEED_MS : seed);
  return [
    '(function () {',
    `  var vnow = ${json};`,
    '  var rafQueue = [];',
    '  var nextRafId = 1;',
    '  var timerQueue = [];',
    '  var nextTimerId = 1;',
    '  var timerSeq = 0;',
    '  var MAX_TIMER_FIRES_PER_STEP = 10000;',
    '  function recordError(e) {',
    '    try { (window.__virtualClockErrors = window.__virtualClockErrors || []).push(String((e && e.message) || e)); } catch (e2) {}',
    '  }',
    '  function normalizeDelay(d) {',
    '    var n = Number(d);',
    '    return Number.isFinite(n) && n > 0 ? n : 0;',
    '  }',
    '  function fireTimer(rec) {',
    '    try {',
    '      if (typeof rec.cb === "function") rec.cb.apply(null, rec.args);',
    '      else (0, eval)(String(rec.cb));',
    '    } catch (e) { recordError(e); }',
    '  }',
    '  function runDueTimers(target) {',
    '    var fired = 0;',
    '    while (fired < MAX_TIMER_FIRES_PER_STEP) {',
    '      var bestIdx = -1;',
    '      for (var i = 0; i < timerQueue.length; i++) {',
    '        var rec = timerQueue[i];',
    '        if (rec.due > target) continue;',
    '        if (bestIdx === -1 || rec.due < timerQueue[bestIdx].due || (rec.due === timerQueue[bestIdx].due && rec.seq < timerQueue[bestIdx].seq)) bestIdx = i;',
    '      }',
    '      if (bestIdx === -1) break;',
    '      var dueRec = timerQueue.splice(bestIdx, 1)[0];',
    '      if (dueRec.due > vnow) vnow = dueRec.due;',
    '      if (dueRec.interval > 0) {',
    '        dueRec.due = vnow + Math.max(1, dueRec.interval);',
    '        dueRec.seq = timerSeq++;',
    '        timerQueue.push(dueRec);',
    '      }',
    '      fired++;',
    '      fireTimer(dueRec);',
    '    }',
    '    return fired;',
    '  }',
    '  function fireRafBatch() {',
    '    var batch = rafQueue; rafQueue = [];',
    '    for (var i = 0; i < batch.length; i++) {',
    '      if (typeof batch[i].cb !== "function") continue;',
    '      try { batch[i].cb(vnow); } catch (e) { recordError(e); }',
    '    }',
    '    return batch.length;',
    '  }',
    '  window.requestAnimationFrame = function (cb) {',
    '    var id = nextRafId++;',
    '    rafQueue.push({ id: id, cb: cb });',
    '    return id;',
    '  };',
    '  window.cancelAnimationFrame = function (id) {',
    '    for (var i = 0; i < rafQueue.length; i++) {',
    '      if (rafQueue[i].id === id) { rafQueue.splice(i, 1); break; }',
    '    }',
    '  };',
    '  window.setTimeout = function (cb, delay) {',
    '    var id = nextTimerId++;',
    '    timerQueue.push({ id: id, cb: cb, args: Array.prototype.slice.call(arguments, 2), interval: 0, due: vnow + normalizeDelay(delay), seq: timerSeq++ });',
    '    return id;',
    '  };',
    '  window.setInterval = function (cb, delay) {',
    '    var id = nextTimerId++;',
    '    var d = Math.max(1, normalizeDelay(delay));',
    '    timerQueue.push({ id: id, cb: cb, args: Array.prototype.slice.call(arguments, 2), interval: d, due: vnow + d, seq: timerSeq++ });',
    '    return id;',
    '  };',
    '  window.clearTimeout = window.clearInterval = function (id) {',
    '    for (var i = 0; i < timerQueue.length; i++) {',
    '      if (timerQueue[i].id === id) { timerQueue.splice(i, 1); break; }',
    '    }',
    '  };',
    '  window.__advanceVirtual = function (ms) {',
    '    var n = Number(ms);',
    '    if (!Number.isFinite(n) || n < 0) throw new Error("advanceVirtual ms must be finite >= 0");',
    '    var target = vnow + n;',
    '    runDueTimers(target);',
    '    vnow = target;',
    '    return fireRafBatch();',
    '  };',
    '  window.__setVirtual = function (t) {',
    '    var n = Number(t);',
    '    if (!Number.isFinite(n)) throw new Error("setVirtual t must be finite");',
    '    if (n >= vnow) { runDueTimers(n); vnow = n; } else { vnow = n; }',
    '    return fireRafBatch();',
    '  };',
    '  window.__virtualNow = function () { return vnow; };',
    '  window.__pendingRaf = function () { return rafQueue.length; };',
    '  window.__pendingTimers = function () { return timerQueue.length; };',
    '  if (window.performance) {',
    '    try {',
    "      Object.defineProperty(window.performance, 'now', { value: function () { return vnow; }, configurable: true, writable: true });",
    '    } catch (e) {',
    '      try { window.performance.now = function () { return vnow; }; } catch (e2) {}',
    '    }',
    '    try {',
    "      Object.defineProperty(window.performance, 'timeOrigin', { value: 0, configurable: true });",
    '    } catch (e) {',
    '      try { window.performance.timeOrigin = 0; } catch (e2) {}',
    '    }',
    '  }',
    '  var RealDate = window.Date || Date;',
    '  function FrozenDate() {',
    '    if (!(this instanceof FrozenDate)) return new RealDate(vnow).toString();',
    '    var target = (typeof new.target === "function") ? new.target : FrozenDate;',
    '    var args = Array.prototype.slice.call(arguments);',
    '    if (args.length === 0) args = [vnow];',
    '    return Reflect.construct(RealDate, args, target);',
    '  }',
    '  try {',
    '    Object.setPrototypeOf(FrozenDate, RealDate);',
    '    FrozenDate.prototype = RealDate.prototype;',
    '    Object.defineProperty(RealDate.prototype, "constructor", { value: FrozenDate, writable: true, configurable: true });',
    '    FrozenDate.now = function () { return vnow; };',
    '    FrozenDate.parse = RealDate.parse;',
    '    FrozenDate.UTC = RealDate.UTC;',
    '    window.Date = FrozenDate;',
    '  } catch (e) {}',
    '})();',
    '',
  ].join('\n');
}

/**
 * Derive the budget for waiting on the new document's `load` signal from the
 * caller-supplied overall `timeoutMs`: honour the caller's budget in full
 * (a valid positive-integer `timeoutMs` passes through unchanged; anything
 * else falls back to `DEFAULT_CAPTURE_TIMEOUT_MS`). The budget stays finite —
 * the wait is still bounded and fail-closed (`timedOut: true`) — it is just
 * no longer hard-capped below the caller's request (the old
 * `min(timeoutMs, 10000)` made `--timeout-ms 120000` still time out at 10s).
 */
const positiveIntForLoadWait = (raw, fallback) => {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
};
export function derivePageLoadWaitMs(timeoutMs, fallback = DEFAULT_CAPTURE_TIMEOUT_MS) {
  return positiveIntForLoadWait(timeoutMs, positiveIntForLoadWait(fallback, DEFAULT_CAPTURE_TIMEOUT_MS));
}
export const DEFAULT_VIEWPORT = Object.freeze({ width: 1000, height: 900, dpr: 1 });

/**
 * Scripted steps (M997): mirror the AIR sample runner's step vocabulary
 * (`tools/air-sample-runner/run-sample.mjs` M921/M978 `sanitizeSteps`) on the
 * original-Chrome capture so identical step files drive both arms. The
 * per-step screenshot settle is clamped to <=200ms here (mission bound): the
 * AIR runner allows up to 10000ms, but the original capture must never burn
 * a multi-second rAF streak poll per screenshot step.
 */
export const STEPS_DEFAULT_MAX_WAIT_MS_ORIGINAL = 120000;
export const STEP_SCREENSHOT_SETTLE_MAX_MS_ORIGINAL = 200;
export const DEFAULT_STEP_SCREENSHOT_SETTLE_MS_ORIGINAL = 50;

function origStepsError(message) {
  const err = new Error(message);
  err.code = 'ORIGINAL_STEPS_INVALID';
  return err;
}

function parseOriginalStepsJsonText(text, sourceLabel) {
  let parsed;
  try {
    parsed = JSON.parse(String(text));
  } catch (err) {
    throw origStepsError(`invalid steps JSON in ${sourceLabel}: ${err && err.message ? err.message : String(err)}`);
  }
  if (!Array.isArray(parsed)) {
    throw origStepsError(`steps must be a JSON array in ${sourceLabel}`);
  }
  if (parsed.length > STEPS_MAX_COUNT) {
    throw origStepsError(`steps count ${parsed.length} exceeds maximum ${STEPS_MAX_COUNT} in ${sourceLabel}`);
  }
  return parsed;
}

/**
 * Normalise additive survey-driver aliases onto the AIR runner's canonical
 * step fields, then defer to the runner's own `sanitizeSteps` (single source
 * of truth for clamps/defaults): `sleep` -> `wait` (`ms`|`sleep`|
 * `durationMs`), `press` -> `{type:'key', action:'press'}`, and `eval`'s
 * `expression`/`code`/`script` -> `expr`. Unknown types pass through so the
 * sanitiser records them as `ok:false` failures instead of throwing.
 */
export function normalizeOriginalStepAliases(rawSteps) {
  if (!Array.isArray(rawSteps)) return rawSteps;
  return rawSteps.map((raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
    let type = '';
    try { type = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : ''; } catch { type = ''; }
    if (type === 'sleep') {
      const ms = raw.ms !== undefined ? raw.ms : (raw.sleep !== undefined ? raw.sleep : raw.durationMs);
      return { ...raw, type: 'wait', ms };
    }
    if (type === 'press') {
      return { ...raw, type: 'key', action: typeof raw.action === 'string' && raw.action ? raw.action : 'press' };
    }
    if (type === 'eval') {
      const expr = raw.expr !== undefined ? raw.expr : (raw.expression !== undefined ? raw.expression : (raw.code !== undefined ? raw.code : raw.script));
      return { ...raw, expr };
    }
    return raw;
  });
}

/**
 * Load scripted steps for the original capture from `--steps-file` /
 * `--steps-json` / programmatic `options.steps` (M997). `--steps-file` wins
 * when both are given (AIR runner parity). Returns `null` when no steps were
 * requested; otherwise `{ steps, source, path }` with RAW steps (sanitise
 * with `sanitizeOriginalSteps`). Malformed JSON / unreadable files throw an
 * `ORIGINAL_STEPS_INVALID` error (usage class) BEFORE any Chrome launch.
 */
export function loadOriginalStepsSource(options = {}) {
  const opts = isObjectLike(options) ? options : {};
  if (typeof opts.stepsFile === 'string' && opts.stepsFile.length > 0) {
    let text;
    try {
      text = fs.readFileSync(opts.stepsFile, 'utf8');
    } catch (err) {
      throw origStepsError(`cannot read steps file ${opts.stepsFile}: ${err && err.message ? err.message : String(err)}`);
    }
    return { steps: parseOriginalStepsJsonText(text, opts.stepsFile), source: 'file', path: opts.stepsFile };
  }
  if (typeof opts.stepsJson === 'string' && opts.stepsJson.length > 0) {
    return { steps: parseOriginalStepsJsonText(opts.stepsJson, '--steps-json'), source: 'inline', path: null };
  }
  if (Array.isArray(opts.steps)) {
    return { steps: opts.steps.slice(), source: 'options', path: null };
  }
  return null;
}

/**
 * Sanitise raw original-capture steps through the AIR runner's own
 * `sanitizeSteps` after alias normalisation (M997). Non-array input
 * sanitises to `[]` (never throws), mirroring the runner.
 */
export function sanitizeOriginalSteps(rawSteps) {
  return sanitizeAirSteps(normalizeOriginalStepAliases(rawSteps));
}

/** Sanitise a step-screenshot wall settle (M997): finite [0, 10000] wins, then clamped to <=200; junk -> null. */
export function sanitizeOriginalStepSettleMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.min(Math.trunc(value), STEP_SCREENSHOT_SETTLE_MAX_MS_ORIGINAL);
}

function parseStepScreenshotSettleArg(raw, label = '--step-screenshot-settle-ms') {
  const msg = `${label} must be a finite number >= 0 (<= ${STEP_SCREENSHOT_SETTLE_MAX_MS_ORIGINAL}), got ${JSON.stringify(raw)}`;
  if (typeof raw !== 'string' && typeof raw !== 'number') throw new Error(msg);
  if (typeof raw === 'string' && raw.trim() === '') throw new Error(msg);
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > STEP_SCREENSHOT_SETTLE_MAX_MS_ORIGINAL) throw new Error(msg);
  return n;
}

/** Sanitise + validate the programmatic step-screenshot settle option (<=200ms bound; throws on junk). */
export function sanitizeOriginalStepSettleOption(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'number' && typeof raw !== 'string') {
    throw new Error(`stepScreenshotSettleMs must be a finite number >= 0 (<= ${STEP_SCREENSHOT_SETTLE_MAX_MS_ORIGINAL}), got ${JSON.stringify(raw)}`);
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > STEP_SCREENSHOT_SETTLE_MAX_MS_ORIGINAL) {
    throw new Error(`stepScreenshotSettleMs must be a finite number >= 0 (<= ${STEP_SCREENSHOT_SETTLE_MAX_MS_ORIGINAL}), got ${JSON.stringify(raw)}`);
  }
  return n;
}

/** Sanitise the overall steps wall budget (M997): positive integer or the 120000ms default; throws on junk. */
export function sanitizeOriginalStepsTimeoutMs(raw) {
  if (raw === undefined || raw === null) return null;
  const n = Number(raw);
  if (typeof raw !== 'number' && typeof raw !== 'string') {
    throw new Error(`stepsTimeoutMs must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`stepsTimeoutMs must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return n;
}

function parseOriginalStepsLabel(rawLabel, index, type) {
  if (typeof rawLabel === 'string' && rawLabel.trim() !== '') return rawLabel.trim();
  if (typeof rawLabel === 'number' && Number.isFinite(rawLabel)) return String(rawLabel);
  return type || 'step';
}

/**
 * Deterministic per-step screenshot file name (M997):
 * `step-<NN>-<label>.png` with the 0-based index zero-padded to 2 digits
 * (keeps the mission's `step-XX` shape for indices < 100) and the label
 * sanitised to `[A-Za-z0-9_-]` (whitespace/other runs collapse to `-`,
 * leading/trailing dashes trimmed, empty falls back to the step type).
 */
export function originalStepScreenshotFileName(index, label, type) {
  const nn = String(Math.max(0, Math.trunc(Number(index) || 0))).padStart(2, '0');
  const raw = parseOriginalStepsLabel(label, index, type);
  const clean = raw.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  const safeLabel = clean.length > 0 ? clean : (type || 'step');
  return `step-${nn}-${safeLabel}.png`;
}

/**
 * Resolve a step-screenshot path under `outDir` (M997). Returns `null` for a
 * missing outDir (steps then record `ok:false` rather than writing into a
 * fabricated location) or a resolved path escaping the out dir.
 */
export function originalStepScreenshotPathFor(outDir, index, label, type) {
  if (typeof outDir !== 'string' || outDir.length === 0) return null;
  const base = path.resolve(outDir);
  const target = path.resolve(base, originalStepScreenshotFileName(index, label, type));
  if (!isPathInsideDir(base, target)) return null;
  return target;
}

const ORIG_STEP_SELECTOR_EXPRESSION_REALDOC = [
  'JSON.stringify((() => {',
  '  const doc = window.document || null;',
  '  if (!doc || typeof doc.querySelector !== "function") return { ok: false, error: "no document with querySelector available" };',
  '  let el = null;',
  '  try { el = doc.querySelector(window.__origStepsSelector); } catch (e) {',
  '    return { ok: false, error: "selector query failed: " + String(e && e.message ? e.message : e) };',
  '  }',
  '  if (!el) return { ok: false, error: "element not found for selector " + String(window.__origStepsSelector) };',
  '  let w = 0; let h = 0; let left = 0; let top = 0;',
  '  try {',
  '    if (typeof el.getBoundingClientRect === "function") {',
  '      const r = el.getBoundingClientRect();',
  '      if (r) { w = Number(r.width) || 0; h = Number(r.height) || 0; left = Number(r.left) || 0; top = Number(r.top) || 0; }',
  '    }',
  '  } catch (e) { return { ok: false, error: "rect read failed: " + String(e && e.message ? e.message : e) }; }',
  '  if (!(w > 0) || !(h > 0)) { w = Number(el.clientWidth) || 0; left = 0; }',
  '  if (!(w > 0) || !(h > 0)) { h = Number(el.clientHeight) || 0; top = 0; }',
  '  if (!(w > 0) || !(h > 0)) return { ok: false, error: "element has zero-size box" };',
  '  return { ok: true, x: left + w / 2, y: top + h / 2, width: w, height: h };',
  '})())',
].join('\n');

const ORIG_STEP_CLICK_FALLBACK_EXPRESSION = [
  'JSON.stringify((() => {',
  '  const doc = window.document || null;',
  '  if (!doc || typeof doc.querySelector !== "function") return { ok: false, error: "no document with querySelector available" };',
  '  let el = null;',
  '  try { el = doc.querySelector(window.__origStepsSelector); } catch (e) {',
  '    return { ok: false, error: "selector query failed: " + String(e && e.message ? e.message : e) };',
  '  }',
  '  if (!el) return { ok: false, error: "element not found for selector " + String(window.__origStepsSelector) };',
  '  if (typeof el.click !== "function") return { ok: false, error: "element has no click() method" };',
  '  try { el.click(); } catch (e) { return { ok: false, error: "element click() failed: " + String(e && e.message ? e.message : e) }; }',
  '  return { ok: true };',
  '})())',
].join('\n');

function parseOrigStepJsonValue(rawVal) {
  if (typeof rawVal !== 'string' || rawVal.length === 0) return null;
  try {
    const parsed = JSON.parse(rawVal);
    return isObjectLike(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function origStepButtonsFor(cdpType, button, explicitButtons) {
  if (explicitButtons !== null && explicitButtons !== undefined && Number.isFinite(explicitButtons)) return explicitButtons;
  if (cdpType === 'mousePressed') {
    if (button === 1) return 4;
    if (button === 2) return 2;
    if (button === 3) return 8;
    if (button === 4) return 16;
    return 1;
  }
  return 0;
}

function origStepResolveXY(step, viewport) {
  const vw = Number.isFinite(viewport && viewport.width) && viewport.width > 0 ? viewport.width : DEFAULT_VIEWPORT.width;
  const vh = Number.isFinite(viewport && viewport.height) && viewport.height > 0 ? viewport.height : DEFAULT_VIEWPORT.height;
  let x = step.x;
  let y = step.y;
  if ((x === null || x === undefined) && step.xf !== null && step.xf !== undefined && Number.isFinite(step.xf)) x = step.xf * vw;
  if ((y === null || y === undefined) && step.yf !== null && step.yf !== undefined && Number.isFinite(step.yf)) y = step.yf * vh;
  return {
    x: typeof x === 'number' && Number.isFinite(x) ? x : 0,
    y: typeof y === 'number' && Number.isFinite(y) ? y : 0,
  };
}

async function origStepAdvanceVirtual(cdp, sessionId, ms, stepMs) {
  const total = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? Math.trunc(ms) : 0;
  if (total <= 0) {
    const flush = await cdp.send('Runtime.evaluate', { expression: 'window.__advanceVirtual(0)', returnByValue: true }, sessionId);
    if (flush && flush.exceptionDetails) throw new Error('frozen-clock step advance failed (page exception)');
    return;
  }
  const step = typeof stepMs === 'number' && Number.isFinite(stepMs) && stepMs > 0 ? stepMs : FROZEN_CLOCK_DEFAULT_STEP_MS;
  let remaining = total;
  while (remaining > 0) {
    const delta = Math.min(step, remaining);
    const res = await cdp.send('Runtime.evaluate', {
      expression: `window.__advanceVirtual(${JSON.stringify(delta)})`,
      returnByValue: true,
    }, sessionId);
    if (res && res.exceptionDetails) throw new Error('frozen-clock step advance failed (page exception)');
    remaining -= delta;
  }
}

/**
 * Execute scripted steps sequentially against the REAL document in a live
 * CDP session (M997, mirror of the AIR runner's `executeRunnerSteps`).
 *
 * `ctx`: `{ cdp, sessionId, width, height, outDir, sleep?, now?,
 * writeFileSync?, mkdirSync?, stepsTimeoutMs?, stepScreenshotSettleMs?,
 * frozenClock?: { seedMs, advanceMs, stepMs } | null }`.
 * `sanitizedSteps`: output of `sanitizeOriginalSteps` (or the runner's
 * `sanitizeSteps`); raw arrays are tolerated by sanitising on the spot.
 * `startedAt`: ms epoch the overall steps budget starts at (defaults to now).
 *
 * Each step resolves a runner-shaped `shapeStepResult` record
 * (`{ index, type, ok, detail/error, elapsedMs, ... }`); failures never
 * throw — a step that exhausts the overall budget records `ok:false` and
 * the run stops (remaining steps are recorded failed 'steps budget
 * exhausted'), mirroring the runner. Screenshot steps additionally return
 * per-step screenshot records `{ index, type, label, path, fileName,
 * byteLength }`. Under a frozen clock, `wait`/click-settle/screenshot
 * settles pump `__advanceVirtual` instead of wall-sleeping.
 */
export async function executeOriginalSteps(ctx = {}, sanitizedSteps = [], startedAt) {
  const c = isObjectLike(ctx) ? ctx : {};
  const cdp = c.cdp;
  const sessionId = c.sessionId;
  const sleep = typeof c.sleep === 'function' ? c.sleep : ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = typeof c.now === 'function' ? c.now : Date.now;
  const writeFile = typeof c.writeFileSync === 'function' ? c.writeFileSync : fs.writeFileSync;
  const mkdir = typeof c.mkdirSync === 'function' ? c.mkdirSync : fs.mkdirSync;
  const viewport = {
    width: positiveInt(c.width, DEFAULT_VIEWPORT.width),
    height: positiveInt(c.height, DEFAULT_VIEWPORT.height),
  };
  const budgetMs = positiveInt(c.stepsTimeoutMs, STEPS_DEFAULT_MAX_WAIT_MS_ORIGINAL);
  let ctxStepSettleMs = DEFAULT_STEP_SCREENSHOT_SETTLE_MS_ORIGINAL;
  {
    const rawCtxSettle = Number(c.stepScreenshotSettleMs);
    const cleanCtxSettle = Number.isFinite(rawCtxSettle) ? sanitizeOriginalStepSettleMs(rawCtxSettle) : null;
    if (cleanCtxSettle !== null) ctxStepSettleMs = cleanCtxSettle;
  }
  const frozen = isObjectLike(c.frozenClock) ? c.frozenClock : null;
  const frozenStepMs = frozen && typeof frozen.stepMs === 'number' && Number.isFinite(frozen.stepMs) && frozen.stepMs > 0
    ? frozen.stepMs
    : FROZEN_CLOCK_DEFAULT_STEP_MS;
  const start = typeof startedAt === 'number' && Number.isFinite(startedAt) ? startedAt : now();
  const list = Array.isArray(sanitizedSteps) ? sanitizedSteps : [];
  const alreadySanitized = list.every((entry) => entry && typeof entry === 'object' && ('step' in entry || 'error' in entry));
  const workList = alreadySanitized ? list : sanitizeOriginalSteps(sanitizedSteps);
  const steps = [];
  const stepScreenshots = [];
  let timedOut = false;

  function finishStep(index, type, ok, fields = {}) {
    const rec = shapeStepResult({ index, type, ok, ...fields });
    steps.push(rec);
    return rec;
  }

  async function settleWallOrVirtual(ms) {
    if (!(typeof ms === 'number' && Number.isFinite(ms) && ms > 0)) return;
    if (frozen) {
      await origStepAdvanceVirtual(cdp, sessionId, ms, frozenStepMs);
    } else {
      await sleep(ms);
    }
  }

  for (let index = 0; index < workList.length; index += 1) {
    const entry = workList[index];
    const stepStart = now();
    const elapsed = () => now() - stepStart;
    if (now() - start > budgetMs) {
      timedOut = true;
      const type = entry && entry.ok && entry.step ? entry.step.type : ((entry && entry.rawType) || 'unknown');
      finishStep(index, type, false, { error: 'steps budget exhausted', elapsedMs: elapsed() });
      continue;
    }
    if (!entry || entry.ok !== true || !entry.step) {
      const type = (entry && entry.rawType) || 'unknown';
      finishStep(index, type, false, { error: (entry && entry.error) || 'invalid step', elapsedMs: elapsed() });
      continue;
    }
    const step = entry.step;
    try {
      if (step.type === 'preset') {
        finishStep(index, 'preset', true, { detail: 'seeded-before-navigation', elapsedMs: elapsed() });
      } else if (step.type === 'wait') {
        if (step.ms > 0) await settleWallOrVirtual(step.ms);
        finishStep(index, 'wait', true, { detail: `waited ${step.ms}ms`, elapsedMs: elapsed() });
      } else if (step.type === 'click') {
        if (!step.selector) {
          finishStep(index, 'click', false, { error: 'click step requires a selector', elapsedMs: elapsed() });
          continue;
        }
        await cdp.send('Runtime.evaluate', {
          expression: `window.__origStepsSelector = ${JSON.stringify(step.selector)};`,
          returnByValue: true,
        }, sessionId);
        const probeRes = await cdp.send('Runtime.evaluate', { expression: ORIG_STEP_SELECTOR_EXPRESSION_REALDOC, returnByValue: true }, sessionId);
        const probe = parseOrigStepJsonValue(probeRes && probeRes.result ? probeRes.result.value : null);
        if (!probe || probe.ok !== true) {
          finishStep(index, 'click', false, { error: (probe && probe.error) || 'selector probe failed', elapsedMs: elapsed() });
          continue;
        }
        const cx = Number(probe.x);
        const cy = Number(probe.y);
        if (!Number.isFinite(cx) || !Number.isFinite(cy)) {
          finishStep(index, 'click', false, { error: 'selector centre is not finite', elapsedMs: elapsed() });
          continue;
        }
        let via = 'cdp-mouse';
        try {
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mousePressed', x: cx, y: cy, button: 'left', buttons: 1, clickCount: 1,
          }, sessionId);
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mouseReleased', x: cx, y: cy, button: 'left', buttons: 0, clickCount: 1,
          }, sessionId);
        } catch (mouseErr) {
          let fallbackPassed = false;
          try {
            const fbRes = await cdp.send('Runtime.evaluate', { expression: ORIG_STEP_CLICK_FALLBACK_EXPRESSION, returnByValue: true }, sessionId);
            const fb = parseOrigStepJsonValue(fbRes && fbRes.result ? fbRes.result.value : null);
            if (fb && fb.ok === true) fallbackPassed = true;
          } catch {
            fallbackPassed = false;
          }
          if (!fallbackPassed) {
            finishStep(index, 'click', false, {
              error: `mouse dispatch failed: ${mouseErr && mouseErr.message ? mouseErr.message : String(mouseErr)}`,
              elapsedMs: elapsed(),
            });
            continue;
          }
          via = 'el-click-fallback';
        }
        if (step.settleMs > 0) await settleWallOrVirtual(step.settleMs);
        finishStep(index, 'click', true, {
          detail: `clicked ${step.selector} at (${Math.round(cx)}, ${Math.round(cy)})`,
          via,
          elapsedMs: elapsed(),
        });
      } else if (step.type === 'pointer') {
        const { x, y } = origStepResolveXY(step, viewport);
        const typeMap = { down: 'mousePressed', move: 'mouseMoved', up: 'mouseReleased', cancel: 'mouseCancelled' };
        const cdpType = typeMap[step.action] || 'mousePressed';
        const buttonNames = ['none', 'left', 'middle', 'right', 'back', 'forward'];
        const buttonName = buttonNames[Number.isFinite(step.button) ? Math.trunc(step.button) : 0] || 'none';
        const params = {
          type: cdpType,
          x,
          y,
          button: buttonName,
          buttons: origStepButtonsFor(cdpType, step.button, step.buttons),
          pointerType: step.pointerType,
        };
        if (cdpType === 'mousePressed' || cdpType === 'mouseReleased') params.clickCount = 1;
        try {
          await cdp.send('Input.dispatchMouseEvent', params, sessionId);
        } catch (err) {
          finishStep(index, 'pointer', false, { error: String(err && err.message ? err.message : err).slice(0, 500), elapsedMs: elapsed() });
          continue;
        }
        finishStep(index, 'pointer', true, { detail: `${cdpType} at (${Math.round(x)}, ${Math.round(y)})`, elapsedMs: elapsed() });
      } else if (step.type === 'key') {
        if (!step.key) {
          finishStep(index, 'key', false, { error: 'key step requires a key', elapsedMs: elapsed() });
          continue;
        }
        const modifiers = (step.ctrlKey ? 2 : 0) | (step.altKey ? 1 : 0) | (step.shiftKey ? 8 : 0) | (step.metaKey ? 4 : 0);
        const phases = step.action === 'press'
          ? ['keyDown', 'keyUp']
          : [step.action === 'down' ? 'keyDown' : 'keyUp'];
        let failed = false;
        for (const phase of phases) {
          const params = {
            type: phase,
            key: step.key,
            code: step.code || '',
            modifiers,
            windowsVirtualKeyCode: typeof step.keyCode === 'number' && Number.isFinite(step.keyCode) ? Math.trunc(step.keyCode) : 0,
          };
          if (phase === 'keyDown' && typeof step.key === 'string' && step.key.length === 1) params.text = step.key;
          try {
            await cdp.send('Input.dispatchKeyEvent', params, sessionId);
          } catch (err) {
            finishStep(index, 'key', false, { error: String(err && err.message ? err.message : err).slice(0, 500), elapsedMs: elapsed() });
            failed = true;
            break;
          }
          if (phase === 'keyDown' && typeof step.key === 'string' && step.key.length === 1 && step.key !== ' ') {
            try {
              await cdp.send('Input.dispatchKeyEvent', {
                type: 'char',
                key: step.key,
                code: step.code || '',
                text: step.key,
                unmodifiedText: step.key,
                modifiers,
              }, sessionId);
            } catch {
              // char is best-effort text insertion; keyDown already delivered the key.
            }
          }
        }
        if (!failed) {
          finishStep(index, 'key', true, { detail: `${step.action} ${step.key}${step.code ? ` (${step.code})` : ''}`, elapsedMs: elapsed() });
        }
      } else if (step.type === 'wheel') {
        const { x, y } = origStepResolveXY(step, viewport);
        try {
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mouseWheel', x, y, deltaX: step.deltaX, deltaY: step.deltaY,
          }, sessionId);
        } catch (err) {
          finishStep(index, 'wheel', false, { error: String(err && err.message ? err.message : err).slice(0, 500), elapsedMs: elapsed() });
          continue;
        }
        finishStep(index, 'wheel', true, { detail: `wheel (${step.deltaX}, ${step.deltaY}) at (${Math.round(x)}, ${Math.round(y)})`, elapsedMs: elapsed() });
      } else if (step.type === 'screenshot') {
        const label = parseOriginalStepsLabel(step.name, index, 'screenshot');
        const targetPath = originalStepScreenshotPathFor(c.outDir, index, label, 'screenshot');
        if (targetPath === null) {
          finishStep(index, 'screenshot', false, {
            error: typeof c.outDir === 'string' && c.outDir.length > 0
              ? 'step screenshot path escapes the out dir'
              : 'step screenshot requires an out dir (pass --out-dir / options.stepsOutDir)',
            elapsedMs: elapsed(),
          });
          continue;
        }
        const effectiveSettleMs = step.settleMs !== null && step.settleMs !== undefined
          && typeof step.settleMs === 'number' && Number.isFinite(step.settleMs)
          ? sanitizeOriginalStepSettleMs(step.settleMs) ?? DEFAULT_STEP_SCREENSHOT_SETTLE_MS_ORIGINAL
          : ctxStepSettleMs;
        if (effectiveSettleMs > 0) await settleWallOrVirtual(effectiveSettleMs);
        let shotBytes = null;
        let shotError = null;
        try {
          const shotRes = await cdp.send('Page.captureScreenshot', {
            format: 'png',
            fromSurface: true,
            captureBeyondViewport: false,
          }, sessionId);
          shotBytes = shotRes && shotRes.data ? new Uint8Array(Buffer.from(shotRes.data, 'base64')) : null;
          if (shotBytes && shotBytes.byteLength === 0) shotBytes = null;
        } catch (err) {
          shotError = err;
        }
        if (shotBytes === null) {
          const detail = shotError ? String(shotError.message || shotError) : 'empty capture';
          finishStep(index, 'screenshot', false, { error: `step screenshot capture failed: ${detail}`.slice(0, 500), elapsedMs: elapsed() });
          continue;
        }
        let writeError = null;
        try {
          mkdir(path.dirname(targetPath), { recursive: true });
          writeFile(targetPath, shotBytes);
        } catch (err) {
          writeError = err;
        }
        if (writeError) {
          finishStep(index, 'screenshot', false, { error: `step screenshot write failed: ${writeError && writeError.message ? writeError.message : String(writeError)}`.slice(0, 500), elapsedMs: elapsed() });
          continue;
        }
        const fileName = path.basename(targetPath);
        stepScreenshots.push({
          index,
          type: 'screenshot',
          label,
          path: targetPath,
          fileName,
          byteLength: shotBytes.byteLength,
        });
        finishStep(index, 'screenshot', true, {
          detail: `step screenshot ${fileName}`,
          checkpointName: label,
          checkpointPath: targetPath,
          byteLength: shotBytes.byteLength,
          stepSettleMs: effectiveSettleMs,
          elapsedMs: elapsed(),
        });
      } else if (step.type === 'eval') {
        if (!step.expr) {
          finishStep(index, 'eval', false, { error: 'eval step requires a non-empty expr', elapsedMs: elapsed() });
          continue;
        }
        let evalRes = null;
        let evalError = null;
        try {
          evalRes = await cdp.send('Runtime.evaluate', {
            expression: step.expr,
            awaitPromise: true,
            returnByValue: true,
          }, sessionId);
        } catch (err) {
          evalError = err;
        }
        if (evalError) {
          finishStep(index, 'eval', false, { error: String(evalError.message || evalError).slice(0, 500), elapsedMs: elapsed() });
          continue;
        }
        const details = evalRes && isObjectLike(evalRes.exceptionDetails) ? evalRes.exceptionDetails : null;
        if (details) {
          const ex = isObjectLike(details.exception) ? details.exception : null;
          const msg = (ex && typeof ex.description === 'string' && ex.description) || details.text || 'page exception';
          finishStep(index, 'eval', false, { error: String(msg).slice(0, 500), elapsedMs: elapsed() });
          continue;
        }
        const value = evalRes && evalRes.result ? evalRes.result.value : undefined;
        finishStep(index, 'eval', true, { result: boundStepEvalResult(value), elapsedMs: elapsed() });
      } else {
        finishStep(index, step.type, false, { error: `unsupported step type ${step.type}`, elapsedMs: elapsed() });
      }
    } catch (err) {
      finishStep(index, step.type, false, { error: String(err && err.message ? err.message : err).slice(0, 500), elapsedMs: elapsed() });
    }
  }

  return { steps, stepScreenshots, stepsPass: steps.every((s) => s.ok === true) && !timedOut, timedOut };
}
/**
 * Console-error policy: console errors fail closed like uncaught page errors,
 * except entries whose text matches one of these explicit allowlist patterns
 * (default: favicon fetch noise only). Override per call with
 * `options.consoleErrorAllowlist`.
 */
export const DEFAULT_CONSOLE_ERROR_ALLOWLIST = Object.freeze([/favicon\.ico/i]);

const CAPTURE_TEMP_PREFIX = 'air-visual-diff-';

/**
 * Return the console error entries that are NOT explicitly allowlisted.
 * Entries without a `type` are treated as error-level (CDP capture only
 * records error-level console/log entries).
 */
export function filterDisallowedConsoleErrors(consoleMessages, allowlist = DEFAULT_CONSOLE_ERROR_ALLOWLIST) {
  const list = Array.isArray(consoleMessages) ? consoleMessages : [];
  const patterns = Array.isArray(allowlist) ? allowlist : DEFAULT_CONSOLE_ERROR_ALLOWLIST;
  return list.filter((entry) => {
    if (entry && typeof entry === 'object' && typeof entry.type === 'string' && entry.type !== 'error') return false;
    const text = entry && typeof entry === 'object'
      ? String(entry.text !== undefined ? entry.text : (entry.message !== undefined ? entry.message : JSON.stringify(entry)))
      : String(entry);
    const url = entry && typeof entry === 'object' && typeof entry.url === 'string' ? entry.url : '';
    const regexTest = (re, s) => {
      if (re.global || re.sticky) re.lastIndex = 0;
      const ok = re.test(s);
      if (re.global || re.sticky) re.lastIndex = 0;
      return ok;
    };
    const matches = (pattern) => (
      pattern instanceof RegExp
        ? (regexTest(pattern, text) || (url !== '' && regexTest(pattern, url)))
        : (typeof pattern === 'string' && pattern.length > 0 && (text.includes(pattern) || (url !== '' && url.includes(pattern))))
    );
    return !patterns.some(matches);
  });
}

function isObjectLike(v) {
  return v !== null && typeof v === 'object';
}

function positiveInt(raw, fallback) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function positiveNumber(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function isDirectoryNonEmpty(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory() && fs.readdirSync(dirPath).length > 0;
  } catch {
    return false;
  }
}

function hasGameSite(gameDir) {
  if (!isDirectoryNonEmpty(gameDir)) return false;
  try {
    return fs.existsSync(resolveOriginalEntryFile(gameDir));
  } catch {
    return false;
  }
}

const MAIN_ROOT_CACHE = new Map();

function findMainRootViaGitCommonDir(cwd) {
  const startDir = path.resolve(cwd || process.cwd());
  if (MAIN_ROOT_CACHE.has(startDir)) return MAIN_ROOT_CACHE.get(startDir);
  let result = null;
  try {
    const commonDir = execFileSync(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      { cwd: startDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 },
    ).trim();
    if (commonDir) {
      const commonAbs = path.resolve(startDir, commonDir);
      // Worktrees point to `<mainRoot>/.git/worktrees/<name>`; main checkout points to `<mainRoot>/.git`.
      if (path.basename(path.dirname(commonAbs)) === 'worktrees') result = path.dirname(path.dirname(commonAbs));
      else result = path.dirname(commonAbs);
    }
  } catch {
    result = null;
  }
  if (MAIN_ROOT_CACHE.size >= 32) MAIN_ROOT_CACHE.clear();
  MAIN_ROOT_CACHE.set(startDir, result);
  return result;
}

/**
 * Resolve the games root directory for `--game <id>` without requiring every
 * game submodule to be populated. Priority:
 *   1. explicit `options.gamesRoot` (or `AUDIT_GAMES_ROOT` when `gamesRoot` omitted);
 *   2. `<AUDIT_ROOT>/../games` when `<gamesRoot>/<gameId>/site` exists;
 *   3. `<mainRepoRoot>/games` located via `git rev-parse --git-common-dir` when
 *      running inside a Tower worktree whose `../games` submodule dirs are empty;
 *   4. the default `<AUDIT_ROOT>/../games` (callers fail closed on missing site).
 */
export function resolveGamesRootForVisualDiff(options = {}, gameId = 'brick-breaker') {
  const opts = isObjectLike(options) ? options : {};
  const safeGameId = validateGameId(gameId === undefined || gameId === null ? 'brick-breaker' : String(gameId));
  const cwd = opts.cwd || process.cwd();
  const env = opts.env || process.env;
  const explicit = opts.gamesRoot !== undefined && opts.gamesRoot !== null && String(opts.gamesRoot).trim() !== ''
    ? opts.gamesRoot
    : (env && typeof env.AUDIT_GAMES_ROOT === 'string' && env.AUDIT_GAMES_ROOT.trim() !== '' ? env.AUDIT_GAMES_ROOT.trim() : null);
  if (explicit) return path.resolve(cwd, String(explicit));

  const siblingGames = path.resolve(AUDIT_ROOT, '..', 'games');
  if (hasGameSite(path.join(siblingGames, safeGameId, 'site'))) return siblingGames;

  const mainRoot = findMainRootViaGitCommonDir(cwd);
  if (mainRoot) {
    const mainGames = path.join(mainRoot, 'games');
    if (hasGameSite(path.join(mainGames, safeGameId, 'site'))) return mainGames;
  }
  return siblingGames;
}

/**
 * Resolve the original game site directory consistently for original capture
 * and the AIR sample runner: explicit `options.gameDir` (resolved against cwd)
 * wins; otherwise `<resolved gamesRoot>/<gameId>/site`. When falling back from
 * an empty worktree-local site to the main checkout's site, returns the main
 * checkout's `games` root as `gamesRoot` too so both arms serve the same site.
 */
export function resolveGameDirForVisualDiff(options = {}, gameId = 'brick-breaker') {
  const opts = isObjectLike(options) ? options : {};
  const safeGameId = validateGameId(gameId === undefined || gameId === null ? 'brick-breaker' : String(gameId));
  const cwd = opts.cwd || process.cwd();
  if (opts.gameDir !== undefined && opts.gameDir !== null && String(opts.gameDir).trim() !== '') {
    const gameDir = path.resolve(cwd, String(opts.gameDir));
    return { gameDir, gamesRoot: opts.gamesRoot ? path.resolve(cwd, String(opts.gamesRoot)) : null, explicitGameDir: true };
  }
  const gamesRoot = resolveGamesRootForVisualDiff(opts, safeGameId);
  const gameDir = path.resolve(gamesRoot, safeGameId, 'site');
  return { gameDir, gamesRoot, explicitGameDir: false };
}

function resolveProtectedGameDir(options = {}, gameId = 'brick-breaker') {
  const opts = isObjectLike(options) ? options : {};
  const safeGameId = validateGameId(gameId === undefined || gameId === null ? 'brick-breaker' : String(gameId));
  if (opts.gameDir) return path.resolve(String(opts.gameDir));
  const env = opts.env || process.env;
  if (opts.gamesRoot || (env && env.AUDIT_GAMES_ROOT)) {
    const gr = opts.gamesRoot ? path.resolve(String(opts.gamesRoot)) : path.resolve(env.AUDIT_GAMES_ROOT);
    return path.resolve(gr, safeGameId, 'site');
  }
  const resolved = resolveGameDirForVisualDiff(opts, safeGameId);
  return resolved.gameDir || resolveGameSiteDir(safeGameId, opts);
}

/**
 * Canonicalize a path for guards: resolve the deepest existing ancestor with
 * native `realpath` (which expands Windows 8.3 short names via
 * `GetFinalPathNameByHandleW`, plus junctions/symlinks) and re-append the
 * not-yet-existing tail. Falls back to JS `realpathSync` when the native
 * variant is unavailable/unusable.
 */
export function canonicalizePathForGuardNative(targetPath) {
  const resolved = path.resolve(String(targetPath));
  let current = resolved;
  const tail = [];
  for (;;) {
    try {
      const real = typeof fs.realpathSync.native === 'function'
        ? fs.realpathSync.native(current)
        : fs.realpathSync(current);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      try {
        const real = fs.realpathSync(current);
        return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
      } catch {
        const parent = path.dirname(current);
        if (parent === current) return resolved;
        tail.push(path.basename(current));
        current = parent;
      }
    }
  }
}

/**
 * Output-path guard for visual-diff artifacts. Delegates to the sample
 * runner's `assertReportPathAllowed` (reports/ refusal case-insensitive,
 * `out/` requirement, protected-input refusal) after native-realpath
 * canonicalization (symlinks, junctions and Windows 8.3 short names), with
 * this tool's protected input dirs layered on top.
 */
export function assertVisualDiffPathAllowed(targetPath, options = {}) {
  const canonical = canonicalizePathForGuardNative(targetPath);
  return assertReportPathAllowed(canonical, {
    protectedDirs: protectedVisualDiffInputDirs(options),
  });
}

/**
 * Directories the visual-diff tool must never write into: the resolved game
 * site (explicit `gameDir`, explicit `gamesRoot`/`AUDIT_GAMES_ROOT`, or
 * resolved worktree/main-checkout game site), the resolved games root (plus
 * `<AUDIT_ROOT>/../games`), and audit `src`/`crates`/`tools`/`test`/`reports`/`docs`
 * (canonicalized via native realpath).
 */
export function protectedVisualDiffInputDirs(options = {}, gameId = options.gameId || 'brick-breaker') {
  const dirs = [];
  const opts = isObjectLike(options) ? options : {};
  const safeGameId = validateGameId(gameId === undefined || gameId === null ? 'brick-breaker' : String(gameId));
  dirs.push(resolveProtectedGameDir(opts, safeGameId));
  const env = opts.env || process.env;
  const envGamesRoot = env && typeof env.AUDIT_GAMES_ROOT === 'string' && env.AUDIT_GAMES_ROOT.trim() !== '' ? env.AUDIT_GAMES_ROOT : null;
  if (opts.gamesRoot || envGamesRoot) {
    dirs.push(opts.gamesRoot ? path.resolve(String(opts.gamesRoot)) : path.resolve(envGamesRoot));
  }
  dirs.push(path.resolve(AUDIT_ROOT, '..', 'games'));
  dirs.push(resolveGamesRootForVisualDiff(opts, safeGameId));
  for (const sub of ['src', 'crates', 'tools', 'test', 'reports', 'docs']) {
    dirs.push(path.resolve(AUDIT_ROOT, sub));
  }
  return [...new Set(dirs.map((d) => canonicalizePathForGuardNative(d)))];
}

/**
 * Determine the URL the original capture should navigate to. Explicit
 * `options.url` wins; otherwise the game site under `options.gameDir` (or
 * `<gamesRoot>/<gameId>/site`) is served by the embedded static server
 * rooted at that directory and addressed as `<server>/` (entry resolution:
 * `index.html` -> `lowpoly.json` `entry` -> `game.html`).
 */
export function resolveOriginalEntryFile(gameDir) {
  const dir = path.resolve(String(gameDir));
  const candidates = [];
  candidates.push('index.html');
  try {
    const lowpolyPath = path.resolve(dir, '..', 'lowpoly.json');
    if (fs.existsSync(lowpolyPath)) {
      const parsed = JSON.parse(fs.readFileSync(lowpolyPath, 'utf8'));
      if (parsed && typeof parsed.entry === 'string') candidates.push(parsed.entry);
    }
  } catch {
    // Fall through to game.html.
  }
  candidates.push('game.html');
  for (const name of candidates) {
    if (!/^[A-Za-z0-9._-]+$/.test(name) || name === '.' || name === '..') continue;
    const full = path.join(dir, name);
    try {
      if (fs.statSync(full).isFile()) return full;
    } catch {
      // Try next candidate.
    }
  }
  return path.join(dir, 'index.html');
}

function resolveOriginalEntryFileSafe(gameDir) {
  try {
    return resolveOriginalEntryFile(gameDir);
  } catch {
    return null;
  }
}

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.map': 'application/json; charset=utf-8',
  '.glb': 'model/gltf-binary',
});

function mimeTypeFor(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return Object.prototype.hasOwnProperty.call(MIME_TYPES, ext) ? MIME_TYPES[ext] : 'application/octet-stream';
}

function isPathInsideDir(baseDir, candidatePath) {
  const base = path.resolve(baseDir).toLowerCase();
  const candidate = path.resolve(candidatePath).toLowerCase();
  if (candidate === base) return true;
  const prefix = base.endsWith(path.sep) ? base : base + path.sep;
  return candidate.startsWith(prefix);
}

/**
 * Minimal loopback static server for the original game site. Serves only
 * files inside `rootDir` (realpath-verified, no traversal), GET/HEAD only,
 * `cache-control: no-store`. Directory requests (`/` and paths ending in a
 * slash) resolve the entry file chosen by `resolveOriginalEntryFile`;
 * `/index.html` is served as the literal file inside the site.
 */
export async function startOriginalSiteServer(options = {}) {
  const host = options.host || '127.0.0.1';
  const port = Number.isInteger(options.port) && options.port >= 0 ? options.port : 0;
  const rootDir = path.resolve(String(options.gameDir || options.rootDir || '.'));
  const entryFile = options.entryFile ? path.resolve(options.entryFile) : resolveOriginalEntryFile(rootDir);

  const server = http.createServer((req, res) => {
    try {
      const method = String(req.method || 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('method not allowed\n');
        return;
      }
      const rawUrl = String(req.url || '/');
      const qIndex = rawUrl.indexOf('?');
      const rawPathname = qIndex === -1 ? rawUrl : rawUrl.slice(0, qIndex);
      let pathname;
      try {
        pathname = decodeURIComponent(rawPathname);
      } catch {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('malformed path\n');
        return;
      }
      if (pathname.includes('\0') || pathname.includes('\\')) {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('invalid path\n');
        return;
      }
      if (pathname === '/favicon.ico') {
        res.writeHead(204, { 'cache-control': 'no-store' });
        res.end();
        return;
      }
      let filePath;
      if (pathname === '/' || pathname.endsWith('/')) {
        // Directory requests resolve the entry file; `/index.html` is a literal file.
        const rel = pathname === '/' ? '' : pathname.replace(/^\/+/, '');
        filePath = rel ? path.join(rootDir, rel, path.basename(entryFile)) : entryFile;
      } else {
        filePath = path.join(rootDir, pathname.replace(/^\/+/, ''));
      }
      if (!isPathInsideDir(rootDir, filePath)) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('forbidden\n');
        return;
      }
      let realFile;
      try {
        const st = fs.statSync(filePath);
        if (!st.isFile()) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('not found\n');
          return;
        }
        realFile = fs.realpathSync(filePath);
        const realRoot = fs.realpathSync(rootDir);
        if (!isPathInsideDir(realRoot, realFile)) {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('forbidden: symlink escapes root\n');
          return;
        }
      } catch {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('not found\n');
        return;
      }
      const body = fs.readFileSync(realFile);
      res.writeHead(200, {
        'content-type': mimeTypeFor(realFile),
        'content-length': String(body.byteLength),
        'cache-control': 'no-store',
        'access-control-allow-origin': '*',
      });
      if (method === 'HEAD') res.end();
      else res.end(body);
    } catch (err) {
      if (!res.writableEnded) {
        try {
          res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
          res.end(`request failed: ${err && err.message ? err.message : String(err)}\n`);
        } catch {
          try { res.destroy(); } catch { /* ignore */ }
        }
      }
    }
  });

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  const address = server.address();
  const boundPort = address && typeof address === 'object' ? address.port : port;
  const url = `http://${host}:${boundPort}`;

  let closed = false;
  const close = () => new Promise((resolve, reject) => {
    if (closed) {
      resolve();
      return;
    }
    closed = true;
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close((err) => (err ? reject(err) : resolve()));
  });

  return { url, host, port: boundPort, server, close, rootDir, entryFile };
}

async function fetchJson(fetchFn, url, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Replace any `--force-device-scale-factor=` in the default Chrome args with
 * the requested DPR (mirrors the sample runner's `applyDprToChromeArgs`).
 * Also de-duplicates `extraChromeArgs` that repeat the flag.
 */
export function applyCaptureDprToChromeArgs(args, dpr) {
  const factor = positiveNumber(dpr, 1);
  const out = [];
  for (const arg of Array.isArray(args) ? args : []) {
    if (typeof arg === 'string' && arg.startsWith('--force-device-scale-factor=')) continue;
    out.push(arg);
  }
  const flag = `--force-device-scale-factor=${factor}`;
  const windowIdx = out.findIndex((a) => typeof a === 'string' && a.startsWith('--window-size='));
  if (windowIdx !== -1) out.splice(windowIdx + 1, 0, flag);
  else {
    const positionalIdx = out.findIndex((a) => typeof a === 'string' && !a.startsWith('--'));
    if (positionalIdx !== -1) out.splice(positionalIdx, 0, flag);
    else out.push(flag);
  }
  return out;
}

function normalizeConsoleMessage(params) {
  const p = isObjectLike(params) ? params : {};
  const args = Array.isArray(p.args) ? p.args : [];
  const text = args
    .map((a) => (a && a.value !== undefined ? String(a.value) : (a && a.description ? String(a.description) : '')))
    .join(' ');
  return { type: typeof p.type === 'string' ? p.type : 'log', text };
}

function normalizeLogEntryMessage(params) {
  const p = isObjectLike(params) ? params : {};
  const entry = isObjectLike(p.entry) ? p.entry : {};
  const url = typeof entry.url === 'string' && entry.url.length > 0 ? entry.url : null;
  const text = entry.text !== undefined ? String(entry.text) : 'log error';
  return { type: 'error', text: url ? `${text} (${url})` : text, ...(url ? { url } : {}) };
}

function normalizePageError(params) {
  const p = isObjectLike(params) ? params : {};
  const details = isObjectLike(p.exceptionDetails) ? p.exceptionDetails : {};
  const description = details.exception && typeof details.exception.description === 'string'
    ? details.exception.description
    : (typeof details.text === 'string' ? details.text : 'uncaught exception');
  return {
    text: description,
    url: typeof details.url === 'string' ? details.url : null,
    lineNumber: typeof details.lineNumber === 'number' ? details.lineNumber : null,
    columnNumber: typeof details.columnNumber === 'number' ? details.columnNumber : null,
  };
}

/**
 * True when `url` is the initial blank document Chrome opens (`about:blank`)
 * rather than a navigated document.
 */
function isBlankDocumentUrl(url) {
  return typeof url === 'string' && (url === 'about:blank' || url === '');
}

/**
 * CDP messages on a flattened session are dispatched by Chrome with the
 * sessionId that owns the target. Strictly match the attached `sessionId`:
 * browser-level events (no sessionId) and other targets/sessions (including
 * other pages/workers) must never satisfy this page's load or pollute its
 * console/page-error evidence. `expectedSessionId === undefined` (fakes or
 * non-flattened attach fallback) disables the session filter.
 */
function isAttachedPageSession(eventSessionId, expectedSessionId) {
  if (expectedSessionId === undefined || expectedSessionId === null || expectedSessionId === '') return true;
  return eventSessionId === expectedSessionId;
}

function findPageTarget(targetsResult) {
  const list = targetsResult && Array.isArray(targetsResult.targetInfos) ? targetsResult.targetInfos : [];
  const pages = list.filter((t) => t && t.type === 'page');
  return pages.find((t) => isBlankDocumentUrl(t.url)) || pages[0] || null;
}

function unwrapEvaluateValue(evalRes) {
  if (!evalRes || typeof evalRes !== 'object') return undefined;
  if (evalRes.exceptionDetails) return undefined;
  const result = isObjectLike(evalRes.result) ? evalRes.result : {};
  return result.value;
}

/**
 * Race a promise against a real wall-clock timer (never the injectable `sleep`,
 * which tests clamp to a few ms). The timer stays ref'd while pending: the
 * load promise may be the only outstanding work (e.g. fake-CDP tests with no
 * socket/child handles), and an unref'd timer would let the event loop drain
 * and abandon the race before `ms` elapses. `.finally()` always clears it, so
 * a resolved load never leaves a pending timer behind.
 */
function withWallClockTimeout(promise, ms, onTimeout) {
  let timer = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => {
      timer = null;
      resolve(typeof onTimeout === 'function' ? onTimeout() : 'timeout');
    }, ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  });
}

async function evaluateJson(cdp, expression, sessionId) {
  const res = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
  }, sessionId);
  const value = unwrapEvaluateValue(res);
  if (typeof value !== 'string' || value.length === 0) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/**
 * Capture one page screenshot in headless Chrome via CDP.
 *
 * Sequence:
 *   1. Attach to the blank `page` target (`Target.getTargets` +
 *      `Target.attachToTarget` flatten) and require an attached `sessionId`.
 *   2. Enable Page/Runtime/Log, set viewport (`Emulation.setDeviceMetricsOverride`),
 *      and read the pre-navigation main frame (`Page.getFrameTree`) to learn the
 *      initial `about:blank` loaderId so stale pre-navigation `load` lifecycle
 *      events are never mistaken for the new document's load.
 *   3. `Page.navigate`, verify no `errorText`, adopt its `frameId`/`loaderId`
 *      (and `Page.frameNavigated` main-frame updates).
 *   4. Wait for the new document's load signal: untagged `Page.loadEventFired`
 *      on the attached page session (CDP sends `{ timestamp }` only), or
 *      `Page.lifecycleEvent` `name === 'load'` matching the main `frameId` and
 *      current `loaderId` (when known). A document that already completed load
 *      before we started listening (`document.readyState === 'complete'` on
 *      the matching URL) is accepted instead of waiting the full budget.
 *      Missing load within the caller-honoured budget
 *      `derivePageLoadWaitMs(timeoutMs)` (a valid `timeoutMs` passes through
 *      unchanged — no 10s cap) is recorded as `timedOut: true`
 *      (fail-closed upstream), never silently diffed.
 *   5. Optional `waitForExpression` (bounded by the remaining `timeoutMs`
 *      budget) so callers can wait for app readiness before screenshotting.
 *   6. Settle `settleMs` (legacy real sleep; with a frozen clock, a
 *      deterministic virtual advance of `advanceMs` in `stepMs` steps plus
 *      a zero-delta `__advanceVirtual(0)` rAF flush instead — see
 *      `resolveFrozenClockOptions`), bring the target to front, wait two
 *      host rAFs (legacy path only, bounded with a `timeout` parameter; the
 *      frozen-clock path already pumped the draw rAFs at exact `vnow` and
 *      captures directly so virtualized rAF cannot hang the wait), then
 *      `Page.captureScreenshot` with
 *      `captureBeyondViewport: false` at `Emulation.setDeviceMetricsOverride`
 *      dimensions.
 *
 * Console errors and page errors are collected live from this attached session
 * only (`Log.entryAdded` preserves the failing `entry.url` so the favicon
 * allowlist works on real Chrome network-404 entries). Failures throw with
 * `err.partial` attached. `deps` supports injected `spawn`, `fetch`,
 * `cdpFactory`, `WebSocket`, `sleep` for hermetic tests.
 */
export async function capturePageInChrome(options, deps = {}) {
  const spawnFn = deps.spawn || spawn;
  const fetchFn = deps.fetch || fetch;
  const cdpFactory = deps.cdpFactory || createCdpClient;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const tmpRoot = options.tempRoot || os.tmpdir();
  const ownsUserDataDir = !options.userDataDir;
  const userDataDir = options.userDataDir || fs.mkdtempSync(path.join(tmpRoot, CAPTURE_TEMP_PREFIX));
  const timeoutMs = positiveInt(options.timeoutMs, DEFAULT_CAPTURE_TIMEOUT_MS);
  const settleMs = Number.isInteger(options.settleMs) && options.settleMs >= 0
    ? options.settleMs
    : DEFAULT_PAGE_SETTLE_MS;
  const frozenClock = resolveFrozenClockOptions(options, settleMs);
  // M997 scripted steps: resolve + sanitise BEFORE launch so a malformed
  // steps file is a usage refusal, never a half-run. `--steps-file` wins.
  let sanitizedSteps = null;
  let stepsSourceInfo = null;
  if (Array.isArray(options.__sanitizedSteps)) {
    sanitizedSteps = options.__sanitizedSteps;
    stepsSourceInfo = { source: 'options', path: null };
  } else if (options.steps !== undefined || options.stepsFile !== undefined || options.stepsJson !== undefined) {
    const loaded = loadOriginalStepsSource(options);
    sanitizedSteps = loaded ? sanitizeOriginalSteps(loaded.steps) : null;
    stepsSourceInfo = loaded ? { source: loaded.source, path: loaded.path } : null;
  }
  const stepsTimeoutMsOption = sanitizeOriginalStepsTimeoutMs(options.stepsTimeoutMs);
  const stepScreenshotSettleMsOption = sanitizeOriginalStepSettleOption(options.stepScreenshotSettleMs);
  const stepsOutDir = typeof options.stepsOutDir === 'string' && options.stepsOutDir.length > 0
    ? path.resolve(options.stepsOutDir)
    : (typeof options.outDir === 'string' && options.outDir.length > 0 ? path.resolve(options.outDir) : null);
  const width = positiveInt(options.width, DEFAULT_VIEWPORT.width);
  const height = positiveInt(options.height, DEFAULT_VIEWPORT.height);
  const dpr = positiveNumber(options.dpr, DEFAULT_VIEWPORT.dpr);
  const targetUrl = String(options.url || 'about:blank');

  const chromeArgs = applyCaptureDprToChromeArgs(buildChromeArgs({
    userDataDir,
    width,
    height,
    url: 'about:blank',
    extraArgs: options.extraChromeArgs,
  }), dpr);

  let child = null;
  let stderrText = '';
  let exited = false;
  let spawnError = null;
  let exitPromise = new Promise(() => {});
  let cdp = null;
  const partial = {
    url: targetUrl,
    screenshotBytes: null,
    consoleMessages: [],
    pageErrors: [],
    chromeVersion: null,
    timedOut: false,
    steps: null,
    stepsResults: null,
    stepsPass: null,
    stepsTimedOut: false,
    stepScreenshots: [],
    stepsSource: stepsSourceInfo,
  };

  try {
    child = spawnFn(options.chromePath, chromeArgs, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    exitPromise = new Promise((resolve) => {
      const settle = (code, signal) => {
        if (exited) return;
        exited = true;
        resolve({ code: code !== undefined && code !== null ? code : (spawnError ? -1 : null), signal: signal || null });
      };
      child.once('error', (err) => {
        if (!spawnError) spawnError = err;
        settle(typeof child.exitCode === 'number' ? child.exitCode : null, null);
      });
      child.once('exit', (code, signal) => settle(code, signal));
      child.once('close', (code, signal) => settle(code, signal));
    });
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', (d) => { stderrText = (stderrText + d.toString()).slice(-131072); });
    }
    if (child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.on('data', () => {});
    }

    const wsDeadline = Date.now() + Math.min(timeoutMs, 15000);
    let wsUrl = null;
    while (!wsUrl && Date.now() < wsDeadline) {
      if (spawnError) {
        const spawnErr = new Error(`Chrome spawn failed: ${spawnError.message || String(spawnError)}`);
        spawnErr.code = spawnError.code || 'CHROME_SPAWN_ERROR';
        spawnErr.partial = { ...partial, stderrTail: stderrText.slice(-400) };
        throw spawnErr;
      }
      wsUrl = extractDevToolsWsUrl(stderrText);
      if (wsUrl) break;
      const portFile = path.join(userDataDir, 'DevToolsActivePort');
      try {
        const content = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
        if (content.length >= 2 && content[0] && content[1]) {
          wsUrl = `ws://127.0.0.1:${content[0]}${content[1]}`;
          break;
        }
      } catch {
        // File not written yet.
      }
      if (exited) {
        throw new Error(`Chrome exited prematurely; stderr: ${stderrText.slice(-600)}`);
      }
      await sleep(50);
    }
    if (spawnError) {
      const spawnErr = new Error(`Chrome spawn failed: ${spawnError.message || String(spawnError)}`);
      spawnErr.code = spawnError.code || 'CHROME_SPAWN_ERROR';
      spawnErr.partial = { ...partial, stderrTail: stderrText.slice(-400) };
      throw spawnErr;
    }
    if (!wsUrl) throw new Error(`Timed out waiting for Chrome DevTools endpoint; stderr: ${stderrText.slice(-600)}`);

    let chromeVersion = null;
    try {
      const versionUrl = new URL('/json/version', wsUrl.replace(/^ws:/, 'http:')).href;
      const verInfo = await fetchJson(fetchFn, versionUrl, 5000);
      chromeVersion = verInfo && verInfo.Browser ? String(verInfo.Browser) : null;
      partial.chromeVersion = chromeVersion;
    } catch {
      // Version metadata optional; the WebSocket URL is enough.
    }

    const WebSocketCtor = resolveCdpWebSocketCtor(deps);
    cdp = cdpFactory(wsUrl, {
      callTimeoutMs: Math.max(10000, Math.min(timeoutMs, 60000)),
      WebSocket: WebSocketCtor,
    });
    await cdp.connect();

    const targets = await cdp.send('Target.getTargets');
    const pageTarget = findPageTarget(targets);
    if (!pageTarget) throw new Error('No page target found in Chrome');
    const attachResult = await cdp.send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true });
    const sessionId = attachResult && typeof attachResult.sessionId === 'string' && attachResult.sessionId.length > 0
      ? attachResult.sessionId
      : undefined;
    if (sessionId === undefined) throw new Error('Target.attachToTarget returned no sessionId');

    const consoleMessages = partial.consoleMessages;
    const pageErrors = partial.pageErrors;
    const isPageSession = (eventSessionId) => isAttachedPageSession(eventSessionId, sessionId);
    let loadFired = false;
    let navigationStarted = false;
    let mainFrameId = null;
    let preNavigationLoaderId = null;
    let navLoaderId = null;
    const pendingLifecycleLoads = [];
    let untaggedLoadPending = false;
    let resolveLoad;
    const loadPromise = new Promise((resolve) => { resolveLoad = resolve; });
    const markLoaded = () => {
      if (loadFired) return;
      loadFired = true;
      resolveLoad('loaded');
    };
    const tryResolveLoad = () => {
      if (loadFired || !navigationStarted) return;
      if (untaggedLoadPending) {
        markLoaded();
        return;
      }
      const match = pendingLifecycleLoads.some((item) => {
        if (mainFrameId !== null && item.frameId !== mainFrameId) return false;
        if (preNavigationLoaderId !== null && item.loaderId !== null && item.loaderId === preNavigationLoaderId) return false;
        if (navLoaderId !== null && item.loaderId !== null && item.loaderId !== navLoaderId) return false;
        return true;
      });
      if (match) markLoaded();
    };

    cdp.on('Runtime.consoleAPICalled', (p, eventSessionId) => {
      if (!isPageSession(eventSessionId)) return;
      const msg = normalizeConsoleMessage(p);
      if (msg.type === 'error') consoleMessages.push(msg);
    });
    cdp.on('Runtime.exceptionThrown', (p, eventSessionId) => {
      if (!isPageSession(eventSessionId)) return;
      pageErrors.push(normalizePageError(p));
    });
    cdp.on('Log.entryAdded', (p, eventSessionId) => {
      if (!isPageSession(eventSessionId)) return;
      const entry = (p && p.entry) || {};
      if (entry.level === 'error') consoleMessages.push(normalizeLogEntryMessage(p));
    });
    cdp.on('Inspector.targetCrashed', (_p, eventSessionId) => {
      if (!isPageSession(eventSessionId)) return;
      pageErrors.push({ text: 'Inspector.targetCrashed: renderer process crashed', url: null, lineNumber: null, columnNumber: null });
      markLoaded();
    });
    cdp.on('Page.frameNavigated', (p, eventSessionId) => {
      if (!isPageSession(eventSessionId)) return;
      const frame = p && p.frame;
      if (frame && typeof frame.id === 'string' && !frame.parentId) {
        mainFrameId = frame.id;
        const loaderId = typeof frame.loaderId === 'string' && frame.loaderId.length > 0 ? frame.loaderId : null;
        if (navigationStarted && loaderId && loaderId !== preNavigationLoaderId && navLoaderId === null) {
          navLoaderId = loaderId;
        }
        tryResolveLoad();
      }
    });
    cdp.on('Page.loadEventFired', (p, eventSessionId) => {
      if (!navigationStarted) return;
      if (!isPageSession(eventSessionId)) return;
      // CDP's Page.loadEventFired payload is `{ timestamp }` only and is emitted
      // for the main frame of the attached target session (subframe loads do
      // not emit Page.loadEventFired). Any non-spec `frameId` must still match
      // the main frame if known.
      const eventFrameId = p && typeof p.frameId === 'string' && p.frameId.length > 0 ? p.frameId : null;
      if (eventFrameId !== null && mainFrameId !== null && eventFrameId !== mainFrameId) return;
      untaggedLoadPending = true;
      tryResolveLoad();
    });
    cdp.on('Page.lifecycleEvent', (p, eventSessionId) => {
      if (!navigationStarted) return;
      if (!isPageSession(eventSessionId)) return;
      if (!p || p.name !== 'load') return;
      const frameId = typeof p.frameId === 'string' && p.frameId.length > 0 ? p.frameId : null;
      const loaderId = typeof p.loaderId === 'string' && p.loaderId.length > 0 ? p.loaderId : null;
      if (!frameId) return;
      if (preNavigationLoaderId !== null && loaderId !== null && loaderId === preNavigationLoaderId) return;
      // Retain only loads for non-initial loaderIds on a bounded ring; matching
      // against (mainFrameId, navLoaderId) happens in tryResolveLoad so events
      // arriving before Page.navigate's result are still attributed.
      if (pendingLifecycleLoads.length >= 32) pendingLifecycleLoads.shift();
      pendingLifecycleLoads.push({ frameId, loaderId });
      if (navLoaderId === null && loaderId !== null) navLoaderId = loaderId;
      tryResolveLoad();
    });

    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Page.setLifecycleEventsEnabled', { enabled: true }, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Log.enable', {}, sessionId);
    await cdp.send('Inspector.enable', {}, sessionId);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile: false }, sessionId);

    try {
      const tree = await cdp.send('Page.getFrameTree', {}, sessionId);
      const rootFrame = tree && tree.frameTree && tree.frameTree.frame;
      if (rootFrame && typeof rootFrame.id === 'string' && rootFrame.id.length > 0) {
        mainFrameId = rootFrame.id;
        if (typeof rootFrame.loaderId === 'string' && rootFrame.loaderId.length > 0) preNavigationLoaderId = rootFrame.loaderId;
      }
    } catch {
      // Page.getFrameTree unavailable: fall back to navigateResult.frameId.
    }

    if (frozenClock) {
      // M939: the virtual-clock init script must land before the first
      // navigation so every game script observes the frozen timeline.
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: buildFrozenClockInitScript(frozenClock.seedMs),
      }, sessionId);
    }

    navigationStarted = true;
    const navResult = await cdp.send('Page.navigate', { url: targetUrl }, sessionId);
    if (navResult && typeof navResult.frameId === 'string' && navResult.frameId) mainFrameId = navResult.frameId;
    if (navResult && typeof navResult.loaderId === 'string' && navResult.loaderId.length > 0) {
      navLoaderId = navResult.loaderId;
    }
    if (navResult && typeof navResult.errorText === 'string' && navResult.errorText.length > 0) {
      const navErr = new Error(`navigation failed: ${navResult.errorText} (${targetUrl})`);
      navErr.code = 'NAVIGATION_ERROR';
      navErr.partial = {
        ...partial,
        consoleMessages: [...consoleMessages],
        pageErrors: [...pageErrors],
        stderrTail: stderrText.slice(-400),
      };
      throw navErr;
    }
    tryResolveLoad();
    if (!loadFired && (!navResult || typeof navResult.loaderId !== 'string' || !navResult.loaderId)) {
      // Same-document navigation (e.g. hash-only change) emits no loaderId and
      // no loadEventFired; accept when the document is already complete.
      const state = await evaluateJson(cdp, 'JSON.stringify({ readyState: document.readyState })', sessionId);
      if (state && state.readyState === 'complete') markLoaded();
    }

    // Wait for the new document's load signal (bounded by a real wall-clock
    // timer so tests' clamped `sleep` never shortens the budget). The budget
    // honours the caller's `timeoutMs` in full; the wait stays finite and
    // fail-closed — it is simply no longer hard-capped below the request.
    const loadWaitMs = derivePageLoadWaitMs(timeoutMs);
    let timedOut = false;
    if (!loadFired) {
      const winner = await withWallClockTimeout(loadPromise, loadWaitMs, () => 'timeout');
      if (winner !== 'loaded' && !loadFired) timedOut = true;
    }
    partial.timedOut = timedOut;

    if (!timedOut && typeof options.waitForExpression === 'string' && options.waitForExpression.trim() !== '') {
      const expr = options.waitForExpression;
      const waitDeadline = Date.now() + Math.min(timeoutMs, 20000);
      let matched = false;
      while (Date.now() < waitDeadline) {
        try {
          const evalRes = await cdp.send('Runtime.evaluate', {
            expression: `Boolean(${expr})`,
            returnByValue: true,
          }, sessionId);
          if (unwrapEvaluateValue(evalRes) === true) {
            matched = true;
            break;
          }
        } catch {
          // Execution context may still be transitioning; retry until deadline.
        }
        if (pageErrors.length > 0) break;
        await sleep(100);
      }
      if (!matched) {
        const waitErr = new Error(`waitForExpression timed out: ${expr.slice(0, 200)}`);
        waitErr.code = 'WAIT_FOR_EXPRESSION_TIMEOUT';
        waitErr.partial = {
          ...partial,
          timedOut: true,
          consoleMessages: [...consoleMessages],
          pageErrors: [...pageErrors],
          stderrTail: stderrText.slice(-400),
        };
        partial.timedOut = true;
        throw waitErr;
      }
    }

    // M997 scripted steps: run after load + --wait-for, before the
    // settle/frozen advance, so step actions observe a ready document and
    // any post-interaction settle/frozen advance frames the final shot.
    // Step failures never throw (recorded ok:false, capture continues).
    if (!timedOut && Array.isArray(sanitizedSteps)) {
      try {
        const stepsResult = await executeOriginalSteps({
          cdp,
          sessionId,
          width,
          height,
          outDir: stepsOutDir,
          stepsTimeoutMs: stepsTimeoutMsOption === null ? undefined : stepsTimeoutMsOption,
          stepScreenshotSettleMs: stepScreenshotSettleMsOption === null ? undefined : stepScreenshotSettleMsOption,
          sleep,
          frozenClock,
        }, sanitizedSteps, Date.now());
        partial.steps = stepsResult.steps;
        partial.stepsResults = stepsResult.steps;
        partial.stepsPass = stepsResult.stepsPass;
        partial.stepsTimedOut = stepsResult.timedOut === true;
        partial.stepScreenshots = stepsResult.stepScreenshots;
      } catch (err) {
        const fallbackSteps = sanitizedSteps.map((entry, i) => shapeStepResult({
          index: i,
          type: (entry && entry.ok && entry.step ? entry.step.type : ((entry && entry.rawType) || 'unknown')),
          ok: false,
          error: `steps engine failed: ${err && err.message ? err.message : String(err)}`,
          elapsedMs: 0,
        }));
        partial.steps = fallbackSteps;
        partial.stepsResults = fallbackSteps;
        partial.stepsPass = false;
        partial.stepsTimedOut = false;
        partial.stepScreenshots = [];
      }
    }

    if (frozenClock) {
      // M939: deterministic virtual advance replaces the real settle sleep:
      // pump `advanceMs` in `stepMs` steps (final step may be shorter so
      // the total is exact). Game rAF callbacks and virtual timers fire
      // ONLY inside `__advanceVirtual`, never on host compositor rAF, so
      // host frame timing between CDP round-trips cannot add `dt=0` ticks.
      const totalAdvance = frozenClock.advanceMs;
      const step = frozenClock.stepMs;
      let remaining = totalAdvance;
      while (remaining > 0) {
        const delta = Math.min(step, remaining);
        const evalRes = await cdp.send('Runtime.evaluate', {
          expression: `window.__advanceVirtual(${JSON.stringify(delta)})`,
          returnByValue: true,
        }, sessionId);
        if (evalRes && evalRes.exceptionDetails) {
          throw new Error('frozen-clock virtual advance failed (page exception)');
        }
        remaining -= delta;
        // Yield briefly between steps so microtask-scheduled work and
        // promise chains scheduled by game callbacks settle before the next
        // virtual instant. Yields never tick rAF or virtual timers.
        await sleep(0);
      }
      // Flush one final rAF batch at the exact target virtual instant (even
      // when advanceMs is 0 or the game queued its draw call in a microtask
      // after the last step) so the frame drawn at `seed + advanceMs` is
      // painted before capture. Zero-delta advance never moves `vnow`.
      const flushRes = await cdp.send('Runtime.evaluate', {
        expression: 'window.__advanceVirtual(0)',
        returnByValue: true,
      }, sessionId);
      if (flushRes && flushRes.exceptionDetails) {
        throw new Error('frozen-clock final rAF flush failed (page exception)');
      }
    } else if (settleMs > 0) await sleep(settleMs);
    try { await cdp.send('Page.bringToFront', {}, sessionId); } catch { /* non-fatal */ }

    let screenshotBytes = null;
    try {
      if (frozenClock) {
        // Legacy double-rAF presentation wait would queue onto the virtual
        // pump and burn the 2s real timeout (and `setTimeout` is virtualized).
        // The pump above already fired the draw callbacks at the exact final
        // `vnow`; `Page.captureScreenshot({ fromSurface: true })` composites
        // the current DOM/canvas state directly without host rAF ticks.
      } else {
        const rafExpression = 'new Promise((r) => { let done = false; const finish = (v) => { if (!done) { done = true; r(v); } }; setTimeout(() => finish("timeout"), 2000); requestAnimationFrame(() => requestAnimationFrame(() => finish("raf"))); })';
        await cdp.send('Runtime.evaluate', {
          expression: rafExpression,
          awaitPromise: true,
          returnByValue: true,
          timeout: 4000,
        }, sessionId);
      }
      const shotRes = await cdp.send('Page.captureScreenshot', {
        format: 'png',
        fromSurface: true,
        captureBeyondViewport: false,
      }, sessionId);
      screenshotBytes = shotRes && shotRes.data ? new Uint8Array(Buffer.from(shotRes.data, 'base64')) : null;
    } catch (err) {
      // Screenshot failure surfaces through the partial snapshot.
      const wrapped = err instanceof Error ? err : new Error(String(err));
      wrapped.partial = { ...partial, screenshotBytes: null, stderrTail: stderrText.slice(-400) };
      throw wrapped;
    }
    partial.screenshotBytes = screenshotBytes;

    let pageState = null;
    try {
      pageState = await evaluateJson(cdp, 'JSON.stringify({ readyState: document.readyState, url: location.href, title: document.title, width: window.innerWidth, height: window.innerHeight, devicePixelRatio: window.devicePixelRatio })', sessionId);
    } catch {
      pageState = null;
    }

    return {
      ok: true,
      chromePath: options.chromePath,
      chromeVersion,
      chromeArgs,
      url: targetUrl,
      mainFrameId,
      loaderId: navLoaderId,
      screenshotBytes,
      pageState,
      consoleMessages,
      pageErrors,
      timedOut,
      steps: partial.steps,
      stepsResults: partial.stepsResults,
      stepsPass: partial.stepsPass,
      stepsTimedOut: partial.stepsTimedOut,
      stepScreenshots: partial.stepScreenshots,
      stepsSource: partial.stepsSource,
      ...(frozenClock ? { frozenClock } : {}),
      stderrTail: stderrText.slice(-400),
    };
  } catch (err) {
    if (err && typeof err === 'object') {
      if (!err.partial) {
        err.partial = { ...partial, stderrTail: stderrText.slice(-400) };
      } else {
        err.partial = {
          url: partial.url ?? err.partial.url ?? targetUrl,
          screenshotBytes: partial.screenshotBytes ?? err.partial.screenshotBytes ?? null,
          consoleMessages: partial.consoleMessages.length ? [...partial.consoleMessages] : (err.partial.consoleMessages || []),
          pageErrors: partial.pageErrors.length ? [...partial.pageErrors] : (err.partial.pageErrors || []),
          chromeVersion: partial.chromeVersion ?? err.partial.chromeVersion ?? null,
          timedOut: partial.timedOut === true || err.partial.timedOut === true,
          steps: partial.steps ?? err.partial.steps ?? null,
          stepsResults: partial.stepsResults ?? err.partial.stepsResults ?? null,
          stepsPass: partial.stepsPass ?? (err.partial.stepsPass !== undefined ? err.partial.stepsPass : null),
          stepsTimedOut: partial.stepsTimedOut === true || err.partial.stepsTimedOut === true,
          stepScreenshots: partial.stepScreenshots && partial.stepScreenshots.length ? [...partial.stepScreenshots] : (err.partial.stepScreenshots || []),
          stepsSource: partial.stepsSource ?? err.partial.stepsSource ?? null,
          stderrTail: err.partial.stderrTail || stderrText.slice(-400),
        };
      }
    }
    throw err;
  } finally {
    try { if (cdp) cdp.close(); } catch { /* ignore */ }
    try {
      await terminateChromeChild(child, exitPromise, options.killTimeoutMs ?? 3000, { spawnError, exited });
    } catch { /* ignore */ }
    if (ownsUserDataDir && !options.keepProfile) {
      removeDirWithRetry(userDataDir);
    }
  }
}

/**
 * Capture the original game page screenshot. Resolves
 * `{ ok, screenshotBytes, url, entryFile, chromeVersion, consoleMessages,
 * pageErrors, timedOut, error }` — never throws for capture failures
 * (fail-closed `ok: false` instead); argument errors (bad gameId) throw.
 * `deps.captureFn` / `deps.acquireSlotFn` / `deps.startServerFn` /
 * `deps.runSampleFn` allow pure tests to run without Chrome.
 */
export async function captureOriginalScreenshot(options = {}, deps = {}) {
  const opts = isObjectLike(options) ? options : {};
  const gameId = opts.gameId ? validateGameId(String(opts.gameId)) : null;
  if (!opts.url && !gameId && !opts.gameDir) {
    throw new TypeError('captureOriginalScreenshot needs --game <id>, --game-dir <dir>, or --url');
  }
  const width = positiveInt(opts.width, DEFAULT_VIEWPORT.width);
  const height = positiveInt(opts.height, DEFAULT_VIEWPORT.height);
  const dpr = positiveNumber(opts.dpr, DEFAULT_VIEWPORT.dpr);
  const timeoutMs = positiveInt(opts.timeoutMs, DEFAULT_CAPTURE_TIMEOUT_MS);

  let server = null;
  let slot = null;
  let resolvedGameDir = null;
  const fail = (error, partial = {}) => ({
    ok: false,
    // Fail-closed: a failed capture never hands back screenshot bytes for diffing.
    screenshotBytes: null,
    url: partial.url || null,
    entryFile: partial.entryFile || (resolvedGameDir ? resolveOriginalEntryFileSafe(resolvedGameDir) : null),
    gameDir: resolvedGameDir,
    chromeVersion: partial.chromeVersion || null,
    consoleMessages: Array.isArray(partial.consoleMessages) ? partial.consoleMessages : [],
    pageErrors: Array.isArray(partial.pageErrors) ? partial.pageErrors : [],
    timedOut: partial.timedOut === true,
    steps: Array.isArray(partial.steps) ? partial.steps : null,
    stepsResults: Array.isArray(partial.stepsResults) ? partial.stepsResults : (Array.isArray(partial.steps) ? partial.steps : null),
    stepsPass: partial.stepsPass === true ? true : (partial.stepsPass === false ? false : null),
    stepsTimedOut: partial.stepsTimedOut === true,
    stepScreenshots: Array.isArray(partial.stepScreenshots) ? partial.stepScreenshots : [],
    stepsSource: partial.stepsSource && typeof partial.stepsSource === 'object' ? partial.stepsSource : null,
    error: error && error.message ? error.message : String(error),
    // Diagnostics from the thrown capture error survive verbatim (e.g.
    // `stderrTail` from a Chrome spawn/nav failure) instead of being
    // dropped on this fail-closed arm.
    ...(typeof partial.stderrTail === 'string' ? { stderrTail: partial.stderrTail } : {}),
    ...(isObjectLike(partial) && Object.keys(partial).length > 0 ? { partial } : {}),
  });

  try {
    if (!opts.url) {
      const resolvedPaths = resolveGameDirForVisualDiff(opts, gameId);
      resolvedGameDir = resolvedPaths.gameDir;
      if (resolvedPaths.gamesRoot && !opts.gameDir) opts.gamesRoot = resolvedPaths.gamesRoot;
      const hasSite = (opts.existsSync || fs.existsSync)(resolvedGameDir);
      const entryCandidate = resolveOriginalEntryFileSafe(resolvedGameDir);
      const hasEntry = entryCandidate ? Boolean((opts.existsSync || fs.existsSync)(entryCandidate)) : false;
      if (!hasSite || !hasEntry) {
        return fail(new Error(
          `original game site not found: ${resolvedGameDir} (pass --game-dir or --games-root; in a Tower worktree pass the main checkout's games/brick-breaker/site)`,
        ));
      }
    }

    const env = opts.env || process.env;
    const chromeResolution = resolveChromePath({
      chromePath: opts.chromePath,
      env,
      existsSync: opts.existsSync,
      statSync: opts.statSync,
    });
    if (!chromeResolution.ok && !deps.captureFn) {
      return fail(new Error(`chrome-path-fail-closed: ${chromeResolution.reason}`));
    }
    const chromePath = chromeResolution.ok ? chromeResolution.path : (opts.chromePath || null);

    const acquireSlotFn = deps.acquireBrowserSlot || acquireBrowserSlot;
    slot = await acquireSlotFn({
      mainRoot: opts.mainRoot,
      cwd: opts.cwd || process.cwd(),
      ignoreBrowserLocks: opts.ignoreBrowserLocks === true,
      maxSlots: opts.maxSlots ?? 2,
      slotWaitMs: opts.slotWaitMs ?? 0,
      owner: 'air-visual-diff-m577',
    });
    if (!slot.ok) {
      return fail(new Error(`browser-slot-guard-refused: ${slot.reason}`));
    }

    let entryFile = null;
    let url = opts.url || null;
    if (!url) {
      const gameDir = resolvedGameDir;
      entryFile = resolveOriginalEntryFile(gameDir);
      const startServerFn = deps.startOriginalSiteServer || startOriginalSiteServer;
      server = await startServerFn({ gameDir, entryFile });
      url = `${server.url}/`;
    }

    const captureFn = deps.captureFn || capturePageInChrome;
    const captured = await captureFn({
      ...opts,
      gameDir: resolvedGameDir || opts.gameDir,
      chromePath,
      url,
      width,
      height,
      dpr,
      timeoutMs,
    }, deps);

    const stepsEvidence = isObjectLike(captured) ? {
      steps: Array.isArray(captured.steps) ? captured.steps : null,
      stepsResults: Array.isArray(captured.stepsResults) ? captured.stepsResults : (Array.isArray(captured.steps) ? captured.steps : null),
      stepsPass: captured.stepsPass === true ? true : (captured.stepsPass === false ? false : null),
      stepsTimedOut: captured.stepsTimedOut === true,
      stepScreenshots: Array.isArray(captured.stepScreenshots) ? captured.stepScreenshots : [],
      stepsSource: captured.stepsSource && typeof captured.stepsSource === 'object' ? captured.stepsSource : null,
    } : {
      steps: null, stepsResults: null, stepsPass: null, stepsTimedOut: false, stepScreenshots: [], stepsSource: null,
    };
    const partialEvidence = {
      url,
      entryFile,
      chromeVersion: captured ? captured.chromeVersion : null,
      consoleMessages: captured && Array.isArray(captured.consoleMessages) ? captured.consoleMessages : [],
      pageErrors: captured && Array.isArray(captured.pageErrors) ? captured.pageErrors : [],
      timedOut: captured ? captured.timedOut === true : false,
      ...stepsEvidence,
    };
    const failClosedReasons = [];
    if (!isObjectLike(captured)) {
      failClosedReasons.push('capture returned no result');
    } else {
      if (captured.ok !== true) failClosedReasons.push(`capture not ok: ${captured.error || 'ok !== true'}`);
      if (partialEvidence.timedOut && captured.ok !== false) failClosedReasons.push('page load timed out');
      if (partialEvidence.pageErrors.length > 0) {
        const first = partialEvidence.pageErrors[0];
        const text = first && typeof first === 'object'
          ? String(first.text !== undefined ? first.text : (first.message !== undefined ? first.message : JSON.stringify(first)))
          : String(first);
        failClosedReasons.push(`page errors (${partialEvidence.pageErrors.length}): ${text.slice(0, 240)}`);
      }
      const disallowedConsoleErrors = filterDisallowedConsoleErrors(
        partialEvidence.consoleMessages,
        opts.consoleErrorAllowlist,
      );
      if (disallowedConsoleErrors.length > 0) {
        const first = disallowedConsoleErrors[0];
        const text = first && typeof first === 'object' ? String(first.text !== undefined ? first.text : first.message || '') : String(first);
        failClosedReasons.push(`console errors (${disallowedConsoleErrors.length}): ${text.slice(0, 240)}`);
      }
    }
    const hasScreenshotBytes = Boolean(
      isObjectLike(captured)
      && captured.screenshotBytes instanceof Uint8Array
      && captured.screenshotBytes.byteLength > 0,
    );
    if (!hasScreenshotBytes) failClosedReasons.push('screenshot missing or empty (fail-closed)');
    const screenshotBytes = isObjectLike(captured) && captured.ok === true && failClosedReasons.length === 0
      && hasScreenshotBytes
      ? captured.screenshotBytes
      : null;
    if (failClosedReasons.length > 0) {
      return fail(new Error(failClosedReasons.join('; ')), partialEvidence);
    }

    return {
      ok: true,
      screenshotBytes,
      url,
      entryFile,
      gameDir: resolvedGameDir,
      chromeVersion: captured.chromeVersion || null,
      pageState: captured.pageState || null,
      consoleMessages: partialEvidence.consoleMessages,
      pageErrors: partialEvidence.pageErrors,
      timedOut: false,
      consoleErrors: [],
      steps: stepsEvidence.steps,
      stepsResults: stepsEvidence.stepsResults,
      stepsPass: stepsEvidence.stepsPass,
      stepsTimedOut: stepsEvidence.stepsTimedOut,
      stepScreenshots: stepsEvidence.stepScreenshots,
      stepsSource: stepsEvidence.stepsSource,
      ...(captured && isObjectLike(captured.frozenClock) ? { frozenClock: captured.frozenClock } : {}),
      error: null,
    };
  } catch (err) {
    const partial = err && typeof err === 'object' && err.partial && typeof err.partial === 'object' ? err.partial : {};
    return fail(err, partial);
  } finally {
    if (server) {
      try { await server.close(); } catch { /* ignore */ }
    }
    if (slot && typeof slot.release === 'function') {
      try { await slot.release(); } catch { /* ignore */ }
    }
  }
}

/**
 * M1485: frozen-clock steps timeline parity for the AIR arm. Given a frozen
 * clock seed plus an explicit `advanceMs` (and optional `virtualStepMs`,
 * steps via `steps` / `stepsJson` / `stepsFile` / `__sanitizedSteps`, or an
 * explicit `virtualTimeline` / `postStepsVirtualTarget`), the builder
 * computes the original capture's exact virtual timeline with
 * `planFrozenStepsTimeline` and forwards:
 *   - `minGameAgeMs` / `preStepsMinGameAgeMs` = boot-readiness gate ONLY
 *     (`preStepsTargetVirtualMs - seedMs`): `advanceMs` for zero-step cells
 *     (identical to the pre-M1485 single pump; preSteps === postSteps target)
 *     and `0` for step-bearing cells (steps begin at the seed instant like
 *     the original; a click before any wait occurs there, then each wait /
 *     click settle / screenshot settle pumps its exact virtual ms);
 *   - `postStepsVirtualTarget` = absolute final virtual instant
 *     `seedMs + sum(perStepPumpsMs) + advanceMs` pumped after the steps;
 *   - `virtualTimeline` = the pure planner result for evidence/tests;
 *   - `minFrames` = 1 default for frozen step-bearing cells (caller minFrames
 *     unset) so the seed frame is presented and the first scripted click
 *     runs at the seed virtual instant (zero-step cells unchanged).
 * Without `advanceMs` / `postStepsVirtualTarget` / `virtualTimeline` the
 * options pass through untouched (bare `frozenClockMs` keeps legacy
 * minFrames readiness exactly; legacy `--min-game-age-ms` keeps its meaning).
 * Original sequence example (seed 1000, advanceMs 2000, virtualStepMs 16):
 * steps `[click #btn-campaign, wait 900]` click at 1000 -> wait pumps
 * 56 x 16 + 4 = 900 -> vnow 1900 -> post advance 125 x 16 = 2000 -> final
 * 3900 (`origFinalVirtualMs`). AIR with `{ frozenClockMs: 1000, advanceMs:
 * 2000, virtualStepMs: 16, steps }` therefore gets `minGameAgeMs: 0` /
 * `preStepsMinGameAgeMs: 0`, `postStepsVirtualTarget: 3900`.
 */
function airTimelineNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  let n;
  try {
    n = typeof value === 'number' ? value : Number(value);
  } catch {
    return null;
  }
  return Number.isFinite(n) ? n : null;
}

function sanitizeAirTimelineTarget(value) {
  const n = airTimelineNumber(value);
  if (n === null || n < 0 || n > STEP_TIMELINE_MAX_VIRTUAL_MS) return null;
  return n;
}

/**
 * M1485: build the AIR arm runner options with the frozen-clock steps
 * timeline computed from `advanceMs` / `postStepsVirtualTarget` /
 * `virtualTimeline` (see the doc block above `captureAirSampleScreenshot`).
 * Pure (no clock/browser side effects; only reads a steps file when
 * `stepsFile` is given). Returns a copy; when no timeline input applies the
 * original option object is preserved unchanged.
 */
export function buildAirArmOptions(options = {}) {
  const opts = isObjectLike(options) ? options : {};
  const out = { ...opts };
  let seed = null;
  try {
    seed = sanitizeFrozenClockOption(
      opts.frozenClockMs !== undefined ? opts.frozenClockMs : opts.frozenClock,
      'frozenClockMs',
    );
  } catch {
    seed = null;
  }
  if (seed === null) return out;
  let virtualStepMs;
  const rawStep = opts.virtualStepMs !== undefined ? opts.virtualStepMs : opts.frozenStepMs;
  if (rawStep !== undefined && rawStep !== null) {
    try { virtualStepMs = sanitizeFrozenStep(rawStep); } catch { virtualStepMs = undefined; }
  }
  let advanceMs = null;
  const rawAdvance = opts.advanceMs !== undefined ? opts.advanceMs : opts.virtualAdvanceMs;
  if (rawAdvance !== undefined && rawAdvance !== null) {
    try { advanceMs = sanitizeFrozenAdvance(rawAdvance, 0); } catch { advanceMs = null; }
  }
  const explicitPost = sanitizeAirTimelineTarget(opts.postStepsVirtualTarget);
  const timelineIn = isObjectLike(opts.virtualTimeline) ? opts.virtualTimeline : null;
  const timelinePostTarget = timelineIn ? sanitizeAirTimelineTarget(timelineIn.postStepsTargetVirtualMs) : null;
  const timelineAdvance = timelineIn ? airTimelineNumber(timelineIn.advanceMs) : null;
  const hasTimelineInput = advanceMs !== null
    || explicitPost !== null
    || timelinePostTarget !== null
    || (timelineAdvance !== null && timelineAdvance >= 0);
  if (!hasTimelineInput) return out;
  let steps = [];
  if (Array.isArray(opts.__sanitizedSteps)) steps = opts.__sanitizedSteps.slice();
  else if (opts.steps !== undefined) steps = sanitizeAirSteps(opts.steps);
  else if (opts.stepsFile !== undefined || opts.stepsJson !== undefined) {
    try {
      const loaded = loadAirStepsSource(opts);
      steps = loaded ? sanitizeAirSteps(loaded.steps) : [];
    } catch {
      // Malformed steps file/JSON: leave the options untouched so the
      // runner reports its canonical fail-closed AIR_SAMPLE_STEPS_INVALID.
      return out;
    }
  }
  const rawShotSettle = airTimelineNumber(opts.stepScreenshotSettleMs);
  const screenshotSettleMs = rawShotSettle !== null && rawShotSettle >= 0
    ? Math.min(Math.trunc(rawShotSettle), STEP_TIMELINE_SCREENSHOT_SETTLE_MAX_MS)
    : STEP_TIMELINE_SCREENSHOT_DEFAULT_SETTLE_MS;
  let plan;
  if (timelinePostTarget !== null || explicitPost !== null) {
    const requestedPost = explicitPost !== null ? explicitPost : timelinePostTarget;
    const base = planFrozenStepsTimeline({ seedMs: seed, advanceMs: 0, steps, virtualStepMs, screenshotSettleMs });
    const pumpsTotal = base.expectedTotalVirtualMs - seed;
    const derivedAdvance = Math.max(0, requestedPost - seed - pumpsTotal);
    plan = planFrozenStepsTimeline({ seedMs: seed, advanceMs: derivedAdvance, steps, virtualStepMs, screenshotSettleMs });
  } else if (timelineAdvance !== null && timelineAdvance >= 0) {
    plan = planFrozenStepsTimeline({
      seedMs: seed,
      advanceMs: timelineAdvance,
      steps: Array.isArray(timelineIn.steps) ? timelineIn.steps : steps,
      virtualStepMs: airTimelineNumber(timelineIn.virtualStepMs) ?? virtualStepMs,
      screenshotSettleMs,
    });
  } else {
    plan = planFrozenStepsTimeline({
      seedMs: seed,
      advanceMs: advanceMs === null ? 0 : advanceMs,
      steps,
      virtualStepMs,
      screenshotSettleMs,
    });
  }
  let preAge = Math.max(0, plan.preStepsTargetVirtualMs - seed);
  if (timelineIn && timelineIn.preStepsTargetVirtualMs !== undefined) {
    const preT = sanitizeAirTimelineTarget(timelineIn.preStepsTargetVirtualMs);
    if (preT !== null) preAge = Math.max(0, preT - seed);
  }
  const explicitPre = airTimelineNumber(opts.preStepsMinGameAgeMs);
  const preStepsMinGameAgeMs = explicitPre !== null && explicitPre >= 0 ? explicitPre : preAge;
  out.minGameAgeMs = preStepsMinGameAgeMs;
  out.preStepsMinGameAgeMs = preStepsMinGameAgeMs;
  out.postStepsVirtualTarget = plan.postStepsTargetVirtualMs;
  out.virtualTimeline = {
    preStepsTargetVirtualMs: seed + preStepsMinGameAgeMs,
    postStepsTargetVirtualMs: plan.postStepsTargetVirtualMs,
    expectedTotalVirtualMs: plan.expectedTotalVirtualMs,
    perStepPumpsMs: plan.perStepPumpsMs.slice(),
  };
  // M1485 P1-1: frozen step-bearing cells default minFrames to 1 when the
  // caller did not set it. The original frozen capture clicks at seed with
  // zero game frames pre-rendered; rendering only the seed frame (minFrames=1,
  // with the readiness loop leaving the clock at the just-presented instant)
  // lets AIR's first click land at seed too. Zero-step cells keep the legacy
  // minFrames behavior (advanceMs-driven readiness pump), and an explicit
  // caller minFrames is always honored.
  if (steps.length > 0 && (opts.minFrames === undefined || opts.minFrames === null)) {
    out.minFrames = 1;
  }
  return out;
}

// Descriptive alias kept for callers/docs that refer to the AIR arm option
// builder as `airArmOptions`.
export const airArmOptions = buildAirArmOptions;

/**
 * Run the AIR sample runner for the given game and return its screenshot
 * bytes plus report summary. Delegates to `runSample` from
 * `tools/air-sample-runner/run-sample.mjs` (never edited here); the runner
 * enforces its own `out/`-only + `reports/`-refusal guard on its outputs.
 * `deps.runSampleFn` allows pure tests to inject a fake runner.
 *
 * Stale-screenshot protection: any pre-existing file at the requested
 * `options.screenshotPath` is deleted (after the visual-diff path guard
 * accepts it) before the runner starts, and bytes are accepted only when the
 * runner exits 0 with `report.pass === true`, `report.screenshot.present ===
 * true`, the returned path matches the requested screenshot path, and the
 * on-disk byteLength matches the report — so a failed run can never be diffed
 * against an earlier run's `air.png`.
 *
 * M1485: `options` is first passed through `buildAirArmOptions`, which adds
 * the frozen-clock steps timeline (`preStepsMinGameAgeMs`,
 * `postStepsVirtualTarget`, `virtualTimeline`) when `advanceMs` /
 * `postStepsVirtualTarget` / `virtualTimeline` is supplied with a frozen
 * seed; otherwise the options pass through unchanged.
 */
export async function captureAirSampleScreenshot(options = {}, deps = {}) {
  const opts = isObjectLike(options) ? options : {};
  const armOpts = buildAirArmOptions(opts);
  const gameId = opts.gameId ? validateGameId(String(opts.gameId)) : 'brick-breaker';
  const runSampleFn = deps.runSampleFn || runSample;
  const requestedScreenshotPath = typeof opts.screenshotPath === 'string' && opts.screenshotPath.trim() !== ''
    ? path.resolve(opts.screenshotPath)
    : null;
  if (requestedScreenshotPath) {
    let guardOk = false;
    try {
      assertVisualDiffPathAllowed(requestedScreenshotPath, {
        gameId,
        gameDir: opts.gameDir,
        gamesRoot: opts.gamesRoot,
      });
      guardOk = true;
    } catch {
      guardOk = false;
    }
    if (guardOk) {
      try { fs.rmSync(requestedScreenshotPath, { force: true }); } catch { /* best-effort stale cleanup */ }
    }
  }
  const resolvedPaths = resolveGameDirForVisualDiff(opts, gameId);
  const runnerOpts = {
    ...armOpts,
    gameId,
    ...(resolvedPaths.explicitGameDir || fs.existsSync(resolvedPaths.gameDir)
      ? { gameDir: resolvedPaths.gameDir }
      : {}),
    ...(resolvedPaths.gamesRoot ? { gamesRoot: resolvedPaths.gamesRoot } : {}),
    width: positiveInt(opts.width, DEFAULT_VIEWPORT.width),
    height: positiveInt(opts.height, DEFAULT_VIEWPORT.height),
    dpr: positiveNumber(opts.dpr, DEFAULT_VIEWPORT.dpr),
    systemFonts: opts.systemFonts === true,
    // Caller-supplied budgets must reach the runner verbatim: the overall
    // boot budget, the scripted-steps wall budget and the per-CDP-call
    // budget. Absent values stay absent (runner defaults unchanged).
    ...(opts.timeoutMs !== undefined && opts.timeoutMs !== null ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.stepsTimeoutMs !== undefined && opts.stepsTimeoutMs !== null ? { stepsTimeoutMs: opts.stepsTimeoutMs } : {}),
    ...(opts.cdpTimeoutMs !== undefined && opts.cdpTimeoutMs !== null ? { cdpTimeoutMs: opts.cdpTimeoutMs } : {}),
  };
  let result;
  try {
    result = await runSampleFn(runnerOpts, deps);
  } catch (err) {
    const code = err && err.exitCode === 2 ? 2 : 1;
    const partial = err && typeof err === 'object' && isObjectLike(err.partial) ? err.partial : null;
    return {
      ok: false,
      exitCode: code,
      screenshotBytes: null,
      screenshotPath: requestedScreenshotPath,
      reportPath: null,
      report: null,
      error: `air sample runner threw: ${err && err.message ? err.message : String(err)}`,
      // Never swallow runner diagnostics: the thrown partial (sample /
      // probe / console / page errors / stderrTail / timings) rides along
      // verbatim so callers can inspect the failure site.
      ...(partial ? { partial } : {}),
      ...(partial && typeof partial.stderrTail === 'string' ? { stderrTail: partial.stderrTail } : {}),
    };
  }
  const exitCode = result && typeof result.exitCode === 'number' ? result.exitCode : 1;
  const report = result && isObjectLike(result.report) ? result.report : null;
  const reportPass = report ? report.pass === true : false;
  const reportScreenshot = report && isObjectLike(report.screenshot) ? report.screenshot : null;
  const reportedScreenshotPath = result && typeof result.screenshotPath === 'string' && result.screenshotPath.trim() !== ''
    ? path.resolve(result.screenshotPath)
    : null;
  const pathMatches = requestedScreenshotPath === null
    ? true
    : (reportedScreenshotPath !== null
      && reportedScreenshotPath.toLowerCase() === requestedScreenshotPath.toLowerCase());

  let screenshotBytes = null;
  let error = null;
  if (exitCode !== 0) {
    error = `air sample runner failed (exit ${exitCode})`;
  } else if (!report) {
    error = 'air sample report missing (fail-closed)';
  } else if (!reportPass) {
    error = 'air sample report pass !== true (fail-closed)';
  } else if (!reportScreenshot || reportScreenshot.present !== true) {
    error = 'air sample report screenshot missing (present !== true, fail-closed)';
  } else if (!pathMatches) {
    error = `air sample screenshot path mismatch: expected ${requestedScreenshotPath}, got ${reportedScreenshotPath}`;
  } else if (!reportedScreenshotPath || !fs.existsSync(reportedScreenshotPath)) {
    error = 'air sample screenshot missing (fail-closed)';
  } else {
    try {
      const buf = fs.readFileSync(reportedScreenshotPath);
      if (buf.byteLength <= 0) {
        error = 'air sample screenshot empty (fail-closed)';
      } else if (typeof reportScreenshot.byteLength === 'number' && reportScreenshot.byteLength !== buf.byteLength) {
        error = `air sample screenshot byteLength mismatch: report ${reportScreenshot.byteLength}, file ${buf.byteLength} (stale or truncated, fail-closed)`;
      } else {
        screenshotBytes = new Uint8Array(buf);
      }
    } catch (err) {
      error = `air sample screenshot unreadable: ${err && err.message ? err.message : String(err)}`;
    }
  }

  return {
    ok: exitCode === 0 && reportPass && Boolean(screenshotBytes),
    exitCode,
    screenshotBytes,
    screenshotPath: result ? result.screenshotPath : null,
    reportPath: result ? result.reportPath : null,
    report,
    error,
  };
}

/**
 * Parse capture CLI args (shared shape with compare.mjs).
 * Supports both `--flag value` and `--flag=value` forms in tests via
 * `parseCompareArgs`; here `parseCaptureArgs` mirrors air-demo's runner
 * parsing (space-separated) used by standalone capture invocations.
 */
export function parseCaptureArgs(argv = process.argv.slice(2)) {
  const options = {};
  const positional = [];
  let sawOut = false;
  for (let i = 0; i < argv.length; i += 1) {
    const rawArg = String(argv[i]);
    const eqIndex = rawArg.indexOf('=');
    const arg = eqIndex === -1 ? rawArg : rawArg.slice(0, eqIndex);
    const inline = eqIndex === -1 ? undefined : rawArg.slice(eqIndex + 1);
    const next = () => {
      // Empty `--flag=` is a usage error, never a fallthrough to the next
      // argv token (which would silently swallow a following flag/value).
      if (inline !== undefined) {
        if (inline === '') throw new Error(`missing value for ${arg}`);
        return inline;
      }
      const v = argv[++i];
      if (v === undefined) throw new Error(`missing value for ${arg}`);
      return v;
    };
    const consumePositiveIntNumber = (label) => {
      const raw = next();
      if (String(raw).trim() === '') throw new Error(`${label} must be a finite number > 0, got ${JSON.stringify(raw)}`);
      const n = Number(raw);
      if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) throw new Error(`${label} must be a positive integer, got ${JSON.stringify(raw)}`);
      return n;
    };
    const consumeNonNegativeIntNumber = (label) => {
      const raw = next();
      if (String(raw).trim() === '') throw new Error(`${label} must be a finite number >= 0, got ${JSON.stringify(raw)}`);
      const n = Number(raw);
      if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) throw new Error(`${label} must be a non-negative integer, got ${JSON.stringify(raw)}`);
      return n;
    };
    const consumePositiveNumber = (label) => {
      const raw = next();
      if (String(raw).trim() === '') throw new Error(`${label} must be a finite number > 0, got ${JSON.stringify(raw)}`);
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 0) throw new Error(`${label} must be a finite number > 0, got ${JSON.stringify(raw)}`);
      return n;
    };
    const peekFrozenSeed = () => {
      // Bare `--frozen-clock` (no `=value`, next token absent or a flag)
      // pins at the default seed 0; an explicit numeric next-token is the
      // seed. `--frozen-clock=<junk>` stays a usage error via parse.
      if (inline !== undefined) return inline;
      const following = argv[i + 1];
      if (following === undefined) return null;
      if (String(following).trim() === '' || !Number.isFinite(Number(following))) return null;
      i += 1;
      return following;
    };
    switch (arg) {
      case '--game': options.gameId = next(); break;
      case '--game-dir': options.gameDir = next(); break;
      case '--games-root': options.gamesRoot = next(); break;
      case '--url': options.url = next(); break;
      case '--chrome': options.chromePath = next(); break;
      case '--out':
        if (sawOut) throw new Error('--out given more than once; pass only one output path');
        sawOut = true;
        options.screenshotPath = next(); break;
      case '--width': options.width = consumePositiveIntNumber('width'); break;
      case '--height': options.height = consumePositiveIntNumber('height'); break;
      case '--dpr': options.dpr = consumePositiveNumber('dpr'); break;
      case '--timeout-ms': options.timeoutMs = consumePositiveIntNumber('timeoutMs'); break;
      case '--settle-ms': options.settleMs = consumeNonNegativeIntNumber('settleMs'); break;
      case '--wait-for': options.waitForExpression = next(); break;
      case '--steps-file': options.stepsFile = next(); break;
      case '--steps-json': options.stepsJson = next(); break;
      case '--steps-timeout-ms': options.stepsTimeoutMs = consumePositiveIntNumber('stepsTimeoutMs'); break;
      case '--step-screenshot-settle-ms': options.stepScreenshotSettleMs = parseStepScreenshotSettleArg(next(), arg); break;
      case '--out-dir': options.stepsOutDir = next(); break;
      case '--frozen-clock': {
        const seedToken = peekFrozenSeed();
        options.frozenClockMs = seedToken === null ? FROZEN_CLOCK_DEFAULT_SEED_MS : parseFrozenClockSeed(seedToken);
        break;
      }
      case '--freeze-clock': options.frozenClockMs = FROZEN_CLOCK_DEFAULT_SEED_MS; break;
      case '--advance-ms': options.advanceMs = parseFrozenAdvanceArg(next(), arg); break;
      case '--virtual-step-ms': options.virtualStepMs = parseVirtualStepArg(next(), arg); break;
      case '--keep-profile': options.keepProfile = true; break;
      case '--ignore-browser-locks': options.ignoreBrowserLocks = true; break;
      case '--help':
      case '-h': options.help = true; break;
      default:
        if (typeof arg === 'string' && arg.startsWith('--')) throw new Error(`unknown argument: ${arg}`);
        positional.push(rawArg);
        break;
    }
  }
  if (positional.length > 1) {
    throw new Error(`expected at most one positional <out>, got ${positional.length}`);
  }
  if (positional.length > 0) {
    if (sawOut) throw new Error('positional out and --out both given; pass only one');
    options.positional = positional;
  }
  return options;
}

export function formatCaptureHelp() {
  return [
    'Usage: node tools/air-visual-diff/capture.mjs [options]',
    '  --game <id>              Original game id served from games/<id>/site (default: brick-breaker)',
    '  --game-dir <dir>         Explicit original game site directory',
    '  --games-root <dir>       Games root for --game resolution (default: AUDIT_GAMES_ROOT, <audit>/../games, or main checkout games)',
    '  --url <url>              Explicit page URL to capture (overrides --game serving)',
    '  --chrome <path>          Chrome executable (default: $CHROME or platform default)',
    '  --out <file.png>         Screenshot PNG path inside an out/ directory (default: out/air-visual-diff/<game>/original.png; reports/ and non-out paths refused)',
    '  --width <px>             Viewport width, positive integer (default: 1000)',
    '  --height <px>            Viewport height, positive integer (default: 900)',
    '  --dpr <n>                Device pixel ratio, finite number > 0 (default: 1)',
    '  --timeout-ms <ms>        Overall capture budget, positive integer (default: 30000)',
    '  --settle-ms <ms>         Post-load settle wait, non-negative integer (default: 1500)',
    '  --frozen-clock [<ms>]    Deterministic virtual clock pinned at <ms> (default: 0 when bare; capped at 3600000); replaces the settle sleep with a virtual advance of performance.now/Date.now/rAF/setTimeout/setInterval',
    '  --freeze-clock           Shorthand for --frozen-clock 0',
    '  --advance-ms <ms>        Virtual ms >= 0 to advance the frozen clock before screenshot (default: --settle-ms value; implies --frozen-clock 0 when given alone)',
    '  --virtual-step-ms <ms>   Virtual step size > 0 for the frozen-clock advance pump (default: 16; implies --frozen-clock 0 when given alone)',
    '  Frozen clock notes: rAF and timers fire ONLY from virtual pump steps (host compositor rAF never ticks game callbacks); Date.now/performance.now share one timeline (timeOrigin=0); microtasks drain between CDP steps on real turns.',
    '  <out>                    Positional alias for --out (refused when --out is also given, given twice, or multiple positionals given)',
    '  --wait-for <js-expr>     Optional JS boolean expression polled after load before screenshot',
    '  --steps-file <file.json> Scripted steps JSON array executed after load/--wait-for via real CDP input (M997; AIR runner step vocabulary; file wins over --steps-json)',
    '  --steps-json <json>      Scripted steps as an inline JSON array (M997; alternative to --steps-file)',
    '  --steps-timeout-ms <ms>  Overall scripted-steps wall budget (default: 120000)',
    '  --step-screenshot-settle-ms <ms> Wall settle before step screenshots, fast bounded path only (M997; default: 50; per-step settleMs overrides, clamped <=200)',
    '  --out-dir <dir>          Directory for step screenshots step-<NN>-<label>.png (default: directory of --out; required for screenshot steps)',
    '  --keep-profile           Keep temporary Chrome user-data-dir',
    '  --ignore-browser-locks   Skip .team lock/slot guard (testing only)',
    'Exit codes: 0 = captured, 1 = FAIL (fail-closed), 2 = usage/config refusal.',
  ].join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === MODULE_PATH) {
  (async () => {
    let options;
    try {
      options = parseCaptureArgs(process.argv.slice(2));
    } catch (err) {
      console.error(err && err.message ? err.message : String(err));
      console.error(formatCaptureHelp());
      process.exit(2);
      return;
    }
    if (options.help) {
      console.log(formatCaptureHelp());
      process.exit(0);
      return;
    }
    if (!options.gameId && !options.gameDir && !options.url) options.gameId = 'brick-breaker';
    const gameId = options.gameId || 'brick-breaker';
    const outPath = options.screenshotPath
      || (Array.isArray(options.positional) && options.positional[0])
      || path.join(AUDIT_ROOT, 'out', 'air-visual-diff', gameId, 'original.png');
    const explicitStepsOutDir = typeof options.stepsOutDir === 'string' && options.stepsOutDir.length > 0
      ? path.resolve(options.stepsOutDir)
      : null;
    try {
      assertVisualDiffPathAllowed(outPath, {
        gameId,
        gameDir: options.gameDir,
        gamesRoot: options.gamesRoot,
      });
      if (explicitStepsOutDir) {
        assertVisualDiffPathAllowed(path.join(explicitStepsOutDir, originalStepScreenshotFileName(0, 'probe', 'screenshot')), {
          gameId,
          gameDir: options.gameDir,
          gamesRoot: options.gamesRoot,
        });
      }
      // Fail fast on malformed steps JSON before launching Chrome.
      loadOriginalStepsSource(options);
    } catch (err) {
      console.error(err && err.message ? err.message : String(err));
      process.exit(2);
      return;
    }
    try {
      const stepsOutDir = explicitStepsOutDir || path.dirname(path.resolve(outPath));
      const result = await captureOriginalScreenshot({ ...options, gameId, stepsOutDir });
      if (!result.ok) {
        console.error(`capture failed: ${result.error}`);
        process.exit(1);
        return;
      }
      fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
      fs.writeFileSync(outPath, result.screenshotBytes);
      console.log(JSON.stringify({
        ok: true,
        gameId,
        url: result.url,
        entryFile: result.entryFile,
        chromeVersion: result.chromeVersion,
        screenshotBytes: result.screenshotBytes.byteLength,
        outPath: path.resolve(outPath),
        stepsPass: result.stepsPass !== undefined ? result.stepsPass : null,
        stepsResults: result.stepsResults || null,
        stepScreenshots: result.stepScreenshots || [],
      }, null, 2));
      process.exit(0);
    } catch (err) {
      if (err && typeof err.message === 'string' && /refusing to write|refusing to overwrite|gameId must/.test(err.message)) {
        console.error(err.message);
        process.exit(2);
        return;
      }
      console.error(err && err.stack ? err.stack : String(err));
      process.exit(1);
    }
  })();
}
