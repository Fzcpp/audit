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
import { runSample, assertReportPathAllowed } from '../air-sample-runner/run-sample.mjs';
import { validateGameId, resolveGameSiteDir, AUDIT_ROOT } from '../air-sample-runner/serve-sample.mjs';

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
    error: error && error.message ? error.message : String(error),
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

    const partialEvidence = {
      url,
      entryFile,
      chromeVersion: captured ? captured.chromeVersion : null,
      consoleMessages: captured && Array.isArray(captured.consoleMessages) ? captured.consoleMessages : [],
      pageErrors: captured && Array.isArray(captured.pageErrors) ? captured.pageErrors : [],
      timedOut: captured ? captured.timedOut === true : false,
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
 */
export async function captureAirSampleScreenshot(options = {}, deps = {}) {
  const opts = isObjectLike(options) ? options : {};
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
    ...opts,
    gameId,
    ...(resolvedPaths.explicitGameDir || fs.existsSync(resolvedPaths.gameDir)
      ? { gameDir: resolvedPaths.gameDir }
      : {}),
    ...(resolvedPaths.gamesRoot ? { gamesRoot: resolvedPaths.gamesRoot } : {}),
    width: positiveInt(opts.width, DEFAULT_VIEWPORT.width),
    height: positiveInt(opts.height, DEFAULT_VIEWPORT.height),
    dpr: positiveNumber(opts.dpr, DEFAULT_VIEWPORT.dpr),
    systemFonts: opts.systemFonts === true,
  };
  let result;
  try {
    result = await runSampleFn(runnerOpts, deps);
  } catch (err) {
    const code = err && err.exitCode === 2 ? 2 : 1;
    return {
      ok: false,
      exitCode: code,
      screenshotBytes: null,
      screenshotPath: requestedScreenshotPath,
      reportPath: null,
      report: null,
      error: `air sample runner threw: ${err && err.message ? err.message : String(err)}`,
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
    try {
      assertVisualDiffPathAllowed(outPath, {
        gameId,
        gameDir: options.gameDir,
        gamesRoot: options.gamesRoot,
      });
    } catch (err) {
      console.error(err && err.message ? err.message : String(err));
      process.exit(2);
      return;
    }
    try {
      const result = await captureOriginalScreenshot({ ...options, gameId });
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
