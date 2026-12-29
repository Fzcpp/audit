/**
 * Air sample runner — real original-game page boot in headless Chrome (M553).
 *
 * Serves a sample game site (default `games/brick-breaker/site` via `--game` /
 * `--game-dir`) plus the audit `src/` + `crates/` ESM trees with `serve-sample.mjs`, launches
 * local Chrome headless with an isolated temporary `--user-data-dir` under OS Temp, attaches
 * over Chrome DevTools Protocol using Node built-ins only (`fetch` + a WebSocket implementation:
 * injected `deps.WebSocket`, the host global `WebSocket` on Node >= 22, or the built-in RFC 6455
 * client in `ws-client.mjs` over `node:net`/`node:crypto` so Node 20 works without
 * `--experimental-websocket`; no Playwright, no third-party dependencies), navigates to the
 * generated runner page, evaluates until `window.__airSample.ready` is set, then collects:
 *   - `window.__airSample` (ready / error / diagnostics / zeroDom / frameCount / mode /
 *     runtimeErrors / runtimeErrorCount / webhostErrorCount)
 *   - live page DOM probe (`window.__airSampleProbe()`)
 *   - CDP `Runtime.consoleAPICalled` errors + `Runtime.exceptionThrown` page errors
 *   - `Page.captureScreenshot` PNG bytes (M566: captured on a presented frame, retried after
 *     another rAF when empty/throwing, then falling back to the AIR screen canvas
 *     `toDataURL('image/png')`; the runner URL requests `preserve-drawing-buffer=1` so the
 *     boot WebGL2 context keeps its last frame readable for webgl2-3d games)
 *   - optional scripted step sequence (`--steps-file` / `--steps-json`, M921): after
 *     `window.__airSample.ready`, JSON steps run sequentially through the boot's input
 *     bridge (`__airSampleBoot.inputBridge.handleInput`, virtual CSS px) and CDP —
 *     `wait` / `click` (selector centre in the virtual document) / `pointer` / `key` /
 *     `wheel` / `screenshot` (PNG checkpoint + metrics snapshot under
 *     `<outDir>/checkpoints/`; M978 fast settle — no stage-stability wait on
 *     animated canvases, optional wall settle via per-step `settleMs` /
 *     `--step-screenshot-settle-ms`, recorded as additive `stepSettleMs`) /
 *     `eval` (M978 game-document binding: evaluated with
 *     `(boot, document, gameWindow, window)` args where `document` is the
 *     game's virtual document `boot.window.document` — host `window` stays
 *     bound unchanged so `__airSample` host reads keep working; element
 *     results serialize to a `{tagName,id,textContent,className}` summary,
 *     never `'{}'`) / `advance` (M998 deterministic virtual-clock frame
 *     pump: `{type:'advance', frames?, frameMs?, ms?, simTime?, until?,
 *     maxFrames?}` advances the game virtual clock by exactly `frameMs`
 *     per simulated frame and drains the game's rAF queue, independent of
 *     SwiftShader wall render speed; records `framesRun`/`simNowMs`/
 *     `untilMet` plus the r2 degradation evidence `scrubbed` (live boots
 *     cannot scrub the clock — `simNowMs` is then a wall reading),
 *     `drainedFrames`, `loopPaused`/`loopRestarted`/`loopWasStarted`/`driverResynced`;
 *     pauses the boot host loop during the pump with batched macrotask
 *     yields so host ticks cannot interleave extra frames; the M938
 *     frozen-driver lattice resync needs a browser-boot hook and is a
 *     documented limitation, see step-clock.mjs) / `preset` (storage seeded
 *     before navigation + before game scripts). Step failures never throw the run: they
 *     are recorded per-step and surfaced as `report.steps` / `report.checkpoints` /
 *     `report.stepsPass` fields (`stepsPass` is `null` when no steps ran).
 *     M1485 frozen-clock steps parity: when the runner page reported a frozen
 *     clock and steps ran, executeRunnerSteps pauses the boot host loop, pumps
 *     each `wait` / click `settleMs > 0` / screenshot effective settle by its
 *     exact virtual ms through the page hook `window.__airSamplePumpFrozen`
 *     (16ms chunks + shortened final remainder, microtask flush per step,
 *     `GAME_AGE_PUMP_BATCH`-frame batched macrotask yields) instead of
 *     wall-sleeping, then pumps the exact remaining delta to
 *     `postStepsVirtualTarget` (`seed + stepPumps + advanceMs`) and runs one
 *     presenting `boot.render` at the reached instant before the screenshot;
 *     captureSampleInChrome resumes the host loop in finally after the late
 *     poll. `--advance-ms <ms>` (with `--frozen-clock` + steps) computes the
 *     original-parity timeline via `planFrozenStepsTimeline`: boot readiness
 *     pumps only to the pre-steps target (seed for step-bearing cells,
 *     seed+advanceMs for zero-step cells), and `report.frozenTimeline`
 *     records `{ loopPaused, startVirtualMs, afterStepsVirtualMs,
 *     postStepsPumpedMs, finalVirtualMs, overshootMs, withinOneFrame }`.
 *     `advance` steps inside the sequence keep their own explicit pump and
 *     are accounted for by reading the page's current virtual instant before
 *     the post-steps pump (no double-add); `STEP_ADVANCE_EXPRESSION` only
 *     restarts a host loop it actually stopped (`loopWasStarted`) and
 *     `executeRunnerSteps` defensively re-pauses after an advance step while
 *     frozen steps are active, so the boot loop stays stopped (`boot.started
 *     === false`, driver pending host rAF registrations === 0) through the
 *     final screenshot. Frozen step-bearing timeline runs default
 *     `minFrames` to 1 when the caller leaves it unset
 *     (`resolveEffectiveMinFrames`; runner URL `min-frames=1`), so only the
 *     seed frame renders before the steps and the first scripted click runs
 *     at the exact seed virtual instant (explicit caller `minFrames` is
 *     honored; zero-step cells keep the legacy default). BuildRunnerUrl also
 *     emits `pause-frozen-on-ready=1` for frozen step-bearing timeline runs
 *     only; browser-boot reads it (options or `?pause-frozen-on-ready=`
 *     fallback), stops the frozen boot loop at readiness BEFORE
 *     `sample.ready = true`, and captureSampleInChrome's finally resumes the
 *     loop after the screenshot, so host rAF ticks during the ready poll +
 *     DOM probe window cannot drift the click/startVirtualMs past the seed.
 *     Legacy `--min-game-age-ms` keeps its documented boot-readiness meaning
 *     (pre-steps gate only).
 *     M1412/M1512 strict hard gate: `report.pass` is true IFF every hard gate holds — the
 *     existing readiness/script/diagnostics/runtime/zeroDom/console gates are
 *     reason/failure-free, `report.screenshot.present === true` with non-empty bytes
 *     and `screenshot.errors` empty/absent, the capture did not come from the
 *     canvas-toDataURL fallback rescue (`screenshot.fallback !== true`, the same path
 *     also recorded as `via === 'canvas-toDataURL'`; `present: true` stays byte-length
 *     honest while the fallback is flagged as a failing gate),
 *     `screenshot.settleStable !== false` (a failed stage settle records an error;
 *     `null` is tolerated only when no error was recorded, e.g. a non-stage canvas
 *     page whose settle never ran), any requested scripted steps pass
 *     (`report.stepsPass === true`,
 *     `report.stepsTimedOut !== true`, `steps.timedOut !== true`, no failed/asserting
 *     step, checkpoint metrics present), and — when golden pixel flags are
 *     supplied — the pixel gate passes (`report.pixel.pass === true`). Eval steps
 *     whose result is an object with `ok: false` are recorded as failed assertion
 *     steps; screenshot checkpoint steps require `metrics.present === true`, no
 *     capture errors and no canvas-toDataURL fallback.
 * Optional golden pixel gate (M1412): repeatable `--checkpoint-golden
 * <checkpointName>=<pngPath>` and optional `--golden <png>` compare each named
 * checkpoint PNG (from `report.checkpoints[].path` or
 * `<outDir>/checkpoints/<name>.png`) and/or the final screenshot against the
 * reference PNG with `computeVisualDiff` (diffRatio at tolerance 0 plus a fixed
 * tolerance-24 ratio and meanAbsDiff), recording `report.pixel = { tolerance,
 * pass, checkpoints: [{ name, path, golden, diffRatio, tol24Ratio,
 * diffRatioPct, meanAbsDiff, pass, missing? }], final? }`. `--pixel-tol
 * <number>` (default 24) is the maximum allowed diff percentage
 * (`diffRatio * 100 <= pixelTol`). Every requested checkpoint golden must
 * exist and its checkpoint screenshot must exist in the run results (otherwise
 * `missing: true`, `pixel.pass = false`, `report.pass = false`). When no golden
 * flag is supplied `report.pixel` is omitted and the pixel gate never blocks
 * non-golden diagnostic runs; golden CI/gate callers pass
 * `--checkpoint-golden` (and/or `--golden`).
 * The runner viewport `--width/--height/--dpr` is applied to Chrome itself
 * (`--force-device-scale-factor=<dpr>` + `Emulation.setDeviceMetricsOverride`) as well as to the
 * page config; junk CLI values for `--width/--height/--dpr/--timeout-ms/--cdp-timeout-ms/--min-frames` are refused
 * as usage errors (exit 2) instead of silently falling back to defaults. The report's
 * `diagnostics` block copies the boot's full present-counter split (M609: canvas2d
 * `uploadedFrames`/`presentedFrames` plus `sharedGlFrames`/`sharedGlPresentedFrames` for
 * `webgl2-3d`, and `presentSkipped`/`presentErrors`) so a zero-presenter-counter `webgl2-3d`
 * PASS no longer reads as "never presented". Evidence fails closed: missing / failed game scripts (`diagnostics.scripts.failed`
 * > 0), boot diagnostics errors (`diagnostics.errors` non-empty, `errorCount > 0`), a
 * `sample.error` while `ready === true`, accumulated post-boot runtime errors
 * (`sample.runtimeErrors` / `runtimeErrorCount` / `webhostErrorCount`), and CDP console /
 * exceptionThrown errors (including events emitted after the sample became ready, captured via
 * a late sample poll and the live CDP listeners) all fail the report.
 * Pure helpers (Chrome resolution, CDP client, slot guard, child termination, profile cleanup)
 * are reused by import from `tools/air-demo/run-headless.mjs`; that module is never edited.
 *
 * The report is written only under an `out/` directory (default
 * `<repo>/out/air-sample-runner/<game>/report.json`, or `--out <path>` inside `out/`); `reports/`
 * is refused fail-closed (case-insensitive, including alias parameters), paths outside an `out/`
 * directory are refused, and input-protected inputs (resolved game site, games root, audit
 * `src`/`crates`/`tools`/`test`/`reports`/`docs`) are never overwritten; existing ancestor
 * symlinks/junctions are canonicalized (`realpath`) before the checks. Exit codes: 0 = sample
 * ready with zero-DOM evidence clean, 1 = any failure, 2 = usage/config refusal (unknown
 * arguments, refused output path).
 *
 * Usage:
 *   node tools/air-sample-runner/run-sample.mjs [--game <id>] [--game-dir <dir>]
 *     [--games-root <dir>] [--chrome <path>] [--out <report.json>] [--screenshot <shot.png>]
 *     [--timeout-ms <ms>] [--cdp-timeout-ms <ms>] [--width W --height H] [--dpr N] [--min-frames N]
 *     [--pin-render-scale 0.5|0.75|1] [--pin-auto-quality off] [--hold-clock|--no-hold-clock]
 *     [--audio|--no-audio] [--standalone|--embedded] [--frozen-clock <ms>|--freeze-clock|--no-frozen-clock]
 *     [--min-game-age-ms <ms>] [--pre-steps-min-game-age-ms <ms>]
 *     [--advance-ms <ms>] [--virtual-step-ms <ms>] [--post-steps-virtual-target <ms>]
 *     [--settle-ms <ms>]
 *     [--script-errors throw|record] [--keep-profile] [--ignore-browser-locks]
 *     [--steps-file <steps.json>|--steps-json <json>] [--steps-timeout-ms <ms>]
 *     [--step-screenshot-settle-ms <ms>]
 *     [--checkpoint-golden <name>=<png>]... [--golden <png>] [--pixel-tol <number>]
 *
 * Environment:
 *   CHROME   path to Chrome executable (fallback when --chrome omitted)
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startSampleServer, validateGameId, resolveGameSiteDir, AUDIT_ROOT } from './serve-sample.mjs';
import {
  captureSampleScreenshot,
  sanitizeStepSettleMs,
  DEFAULT_STEP_SCREENSHOT_SETTLE_MS as IMPORTED_DEFAULT_STEP_SCREENSHOT_SETTLE_MS,
  STEP_SCREENSHOT_SETTLE_MAX_MS as IMPORTED_STEP_SCREENSHOT_SETTLE_MAX_MS,
} from './screenshot.mjs';
import { resolveCdpWebSocketCtor } from './ws-client.mjs';
import { computeVisualDiff } from '../air-visual-diff/diff.mjs';
import {
  resolveAdvancePlan,
  STEP_ADVANCE_EXPRESSION,
  STEP_ADVANCE_MAX_FRAMES_CAP,
  STEP_ADVANCE_YIELD_BATCH,
  planFrozenStepsTimeline,
  frozenStepPumpMs,
  frozenVirtualPumpDeltas,
  STEP_TIMELINE_DEFAULT_VIRTUAL_STEP_MS,
  STEP_TIMELINE_SCREENSHOT_SETTLE_MAX_MS,
  STEP_TIMELINE_SCREENSHOT_DEFAULT_SETTLE_MS,
  STEP_TIMELINE_MAX_VIRTUAL_MS,
} from './step-clock.mjs';
import {
  resolveChromePath,
  buildChromeArgs,
  createCdpClient,
  extractDevToolsWsUrl,
  acquireBrowserSlot,
  terminateChromeChild,
  removeDirWithRetry,
} from '../air-demo/run-headless.mjs';
import { spawn } from 'node:child_process';

export const MODULE_PATH = fileURLToPath(import.meta.url);
export const SAMPLE_REPORT_SCHEMA = 'air-sample-runner/1';
export const DEFAULT_RUNNER_TIMEOUT_MS = 30000;
export const DEFAULT_CDP_CALL_TIMEOUT_MS = 10000;
export const DEFAULT_RUNNER_VIEWPORT = Object.freeze({ width: 1000, height: 900, dpr: 1 });
export const DEFAULT_MIN_FRAMES = 3;
// M904: the per-CDP-call timeout (`cdp.send` reject timer) — raised from the
// old hard 10000ms cap, which failed closed on heavy real-Chrome boots (Three
// compile under external load) mid-poll after a few frames. The default now
// scales with the overall boot budget (see `resolveCdpTimeoutMs`); the legacy
// 10000 above is kept only as the exported floor/default constant name.
export const DEFAULT_CDP_TIMEOUT_MS = 30000;
export const MIN_CDP_TIMEOUT_MS = 1000;
export const MAX_CDP_TIMEOUT_MS = 600000;

const RUNNER_TEMP_PREFIX = 'air-sample-runner-';

function isObjectLike(v) {
  return v !== null && typeof v === 'object';
}

function stableSortObject(value) {
  if (Array.isArray(value)) return value.map(stableSortObject);
  if (isObjectLike(value) && !Array.isArray(value)) {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = stableSortObject(value[key]);
    return out;
  }
  return value;
}

export function stableStringify(value) {
  return JSON.stringify(stableSortObject(value), null, 2);
}

function positiveInt(raw, fallback) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function positiveNumber(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * M904: resolve the effective per-CDP-call timeout (the `cdp.send` reject
 * timer in `createCdpClient`, which surfaces as
 * `CDP Runtime.evaluate timed out after <ms>ms`).
 *
 * Precedence: an explicit positive-integer `cdpTimeoutMs` (CLI
 * `--cdp-timeout-ms` or programmatic `options.cdpTimeoutMs`) wins verbatim —
 * bounded only by the sanity [MIN, MAX] clamp so a typo cannot hang a run
 * forever. Without one, the timeout scales with the overall boot budget:
 * `min(timeoutMs, DEFAULT_CDP_TIMEOUT_MS)` so the default 30000ms boot budget
 * yields a tolerant 30000ms per-call window (vs the old hard 10000ms cap),
 * while a smaller `--timeout-ms` (fast unit tests) keeps a proportionally
 * smaller window. Junk explicit values fall back to the scaled default,
 * mirroring `positiveInt` semantics elsewhere in this module.
 */
export function resolveCdpTimeoutMs(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const explicit = Number(opts.cdpTimeoutMs);
  if (Number.isInteger(explicit) && explicit > 0) {
    return Math.min(Math.max(explicit, MIN_CDP_TIMEOUT_MS), MAX_CDP_TIMEOUT_MS);
  }
  const overall = positiveInt(opts.timeoutMs, DEFAULT_RUNNER_TIMEOUT_MS);
  return Math.min(overall, DEFAULT_CDP_TIMEOUT_MS);
}

/**
 * Default `out/` root for sample reports: `<audit>/out/air-sample-runner` (or `options.outRoot`).
 * Anchored at this module's audit root (not cwd) so relative `--game brick-breaker` invocations
 * from any directory still write beside the audit tree and never under `reports/`.
 */
export function defaultOutDirForGame(options = {}) {
  const root = options && options.outRoot
    ? path.resolve(String(options.outRoot))
    : path.resolve(AUDIT_ROOT, 'out', 'air-sample-runner');
  return root;
}

/**
 * Canonicalize a path against existing filesystem ancestors: resolves the deepest existing
 * ancestor through `realpathSync` and re-appends the not-yet-existing tail. Used by the output
 * guard so symlinks/junctions into `reports/` or protected inputs cannot bypass the checks.
 */
export function canonicalizePathForGuard(targetPath) {
  const resolved = path.resolve(targetPath);
  let current = resolved;
  const tail = [];
  for (;;) {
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

function directorySegmentsLower(resolvedPath) {
  const segments = path.resolve(resolvedPath).split(/[\\/]+/).filter(Boolean);
  return segments.slice(0, -1).map((s) => s.toLowerCase());
}

function assertNoReportsSegment(resolvedPath) {
  const lowered = path.resolve(resolvedPath).split(/[\\/]+/).filter(Boolean).map((s) => s.toLowerCase());
  const dirSegments = lowered.slice(0, -1);
  for (const segment of dirSegments) {
    if (segment === 'reports') {
      throw new Error(`refusing to write sample report under reports/: ${resolvedPath}`);
    }
  }
  if ((lowered[lowered.length - 1] || '') === 'reports') {
    throw new Error(`refusing to write sample report under reports/: ${resolvedPath}`);
  }
}

/**
 * Guard: sample outputs must live inside an `out/` directory, must never be written under any
 * `reports/` tree, and must never overwrite the game site / audit source inputs. Windows
 * case-insensitive comparison; `reports` is matched as a whole path segment (also a `reports`
 * basename). Lexical and realpath-canonicalized paths are both checked so symlinks/junctions
 * into `reports/`, protected inputs, or outside `out/` are refused. All alias parameters
 * (`--out`, `--screenshot`, positional) flow through this single check.
 */
export function assertReportPathAllowed(reportPath, options = {}) {
  if (typeof reportPath !== 'string' || reportPath.trim() === '') {
    throw new TypeError('report path is required');
  }
  const resolved = path.resolve(reportPath);
  const canonical = canonicalizePathForGuard(resolved);
  const candidates = canonical.toLowerCase() === resolved.toLowerCase() ? [resolved] : [resolved, canonical];

  for (const candidate of candidates) {
    assertNoReportsSegment(candidate);
    if (!directorySegmentsLower(candidate).includes('out')) {
      throw new Error(`refusing to write sample output outside an out/ directory: ${candidate}`);
    }
  }

  const protectedDirs = Array.isArray(options.protectedDirs) ? options.protectedDirs : [];
  for (const dir of protectedDirs) {
    if (typeof dir !== 'string' || dir.trim() === '') continue;
    const protectedResolved = path.resolve(dir);
    const protectedCanonical = canonicalizePathForGuard(protectedResolved);
    for (const protectedPath of [protectedResolved, protectedCanonical]) {
      for (const candidate of candidates) {
        if (isPathInsideCaseInsensitive(protectedPath, candidate) || candidate.toLowerCase() === protectedPath.toLowerCase()) {
          throw new Error(`refusing to overwrite input-protected path: ${candidate} (under ${protectedPath})`);
        }
      }
    }
  }
  return resolved;
}

function isPathInsideCaseInsensitive(baseDir, candidatePath) {
  const base = path.resolve(baseDir).toLowerCase();
  const candidate = path.resolve(candidatePath).toLowerCase();
  if (candidate === base) return false;
  const prefix = base.endsWith(path.sep) ? base : base + path.sep;
  return candidate.startsWith(prefix);
}

/**
 * Compute the input directories the sample runner must never write into: the resolved sample
 * game site (explicit `--game-dir` or default `<gamesRoot>/<id>/site`), the games root, and the
 * audit source/report trees.
 */
export function protectedSampleInputDirs(options = {}, gameId = 'brick-breaker') {
  const dirs = [];
  const resolvedGameDir = options.gameDir
    ? path.resolve(String(options.gameDir))
    : resolveGameSiteDir(gameId, options);
  dirs.push(resolvedGameDir);
  const gamesRoot = options.gamesRoot
    ? path.resolve(String(options.gamesRoot))
    : path.resolve(AUDIT_ROOT, '..', 'games');
  dirs.push(gamesRoot);
  for (const sub of ['src', 'crates', 'tools', 'test', 'reports', 'docs']) {
    dirs.push(path.resolve(AUDIT_ROOT, sub));
  }
  return [...new Set(dirs.map((d) => path.resolve(d)))];
}

// ---------------------------------------------------------------------------
// M921: scripted steps (--steps-file / --steps-json)
// ---------------------------------------------------------------------------

export const STEPS_MAX_COUNT = 500;
export const STEPS_DEFAULT_MAX_WAIT_MS = 120000;
export const STEP_WAIT_MAX_MS = 120000;
export const STEP_SETTLE_MAX_MS = 30000;
export const STEP_EVAL_MAX_CHARS = 20000;
export const STEP_EVAL_RESULT_CAP = 2000;
export const CHECKPOINT_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
export const CHECKPOINTS_DIR_NAME = 'checkpoints';

// M978: step screenshot fast settle. Per-step `settleMs` (bounded
// [0, 10000]) overrides the runner-wide `--step-screenshot-settle-ms`
// default (50ms); both feed `captureSampleScreenshot`'s `stepSettleMs`
// wall sleep on the fast path only. The main initial/final captures keep
// the legacy streak settle + `--settle-ms` untouched.
export const STEP_SCREENSHOT_SETTLE_MAX_MS = IMPORTED_STEP_SCREENSHOT_SETTLE_MAX_MS;
export const DEFAULT_STEP_SCREENSHOT_SETTLE_MS = IMPORTED_DEFAULT_STEP_SCREENSHOT_SETTLE_MS;

// M998: deterministic virtual-clock frame advance (`advance` step). Pure
// plan/expression logic lives in `step-clock.mjs`; these caps are re-exported
// here so step consumers see one `run-sample.mjs` surface (same doctrine as
// the M978 screenshot-settle constants above).
export { resolveAdvancePlan, STEP_ADVANCE_EXPRESSION } from './step-clock.mjs';
export {
  STEP_ADVANCE_DEFAULT_FRAME_MS,
  STEP_ADVANCE_DEFAULT_MAX_FRAMES,
  STEP_ADVANCE_MAX_FRAMES_CAP,
  STEP_ADVANCE_MAX_MS_CAP,
  STEP_ADVANCE_YIELD_BATCH,
} from './step-clock.mjs';
// M1485: frozen-clock steps timeline planner + exact pump helpers (pure
// step-clock.mjs; re-exported here so callers/tests can import the planner
// from run-sample.mjs or browser-boot.mjs).
export {
  planFrozenStepsTimeline,
  frozenStepPumpMs,
  frozenVirtualPumpDeltas,
  STEP_TIMELINE_DEFAULT_VIRTUAL_STEP_MS,
  STEP_TIMELINE_SCREENSHOT_SETTLE_MAX_MS,
  STEP_TIMELINE_SCREENSHOT_DEFAULT_SETTLE_MS,
  STEP_TIMELINE_MAX_VIRTUAL_MS,
} from './step-clock.mjs';

function safeStepField(obj, key) {
  try {
    return obj != null ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function stepsError(message) {
  const err = new Error(message);
  err.code = 'AIR_SAMPLE_STEPS_INVALID';
  return err;
}

function parseStepsJsonText(text, sourceLabel) {
  let parsed;
  try {
    parsed = JSON.parse(String(text));
  } catch (err) {
    throw stepsError(`invalid steps JSON in ${sourceLabel}: ${err && err.message ? err.message : String(err)}`);
  }
  if (!Array.isArray(parsed)) {
    throw stepsError(`steps must be a JSON array in ${sourceLabel}`);
  }
  if (parsed.length > STEPS_MAX_COUNT) {
    throw stepsError(`steps count ${parsed.length} exceeds maximum ${STEPS_MAX_COUNT} in ${sourceLabel}`);
  }
  return parsed;
}

/**
 * Load scripted steps from `--steps-file` / `--steps-json` (M921). Both
 * sources are parsed (and validated downstream) BEFORE any navigation so a
 * malformed steps file is a usage error (exit 2), never a half-run.
 * `--steps-file` wins when both are given. Missing/unreadable files refuse
 * with the offending path named.
 */
export function loadStepsSource(options = {}, deps = {}) {
  const opts = isObjectLike(options) ? options : {};
  const readFileSync = typeof deps.readFileSync === 'function' ? deps.readFileSync : fs.readFileSync;
  if (typeof opts.stepsFile === 'string' && opts.stepsFile.length > 0) {
    let text;
    try {
      text = readFileSync(opts.stepsFile, 'utf8');
    } catch (err) {
      throw stepsError(`cannot read steps file ${opts.stepsFile}: ${err && err.message ? err.message : String(err)}`);
    }
    return { steps: parseStepsJsonText(text, opts.stepsFile), source: 'file', path: opts.stepsFile };
  }
  if (typeof opts.stepsJson === 'string' && opts.stepsJson.length > 0) {
    return { steps: parseStepsJsonText(opts.stepsJson, '--steps-json'), source: 'inline', path: null };
  }
  if (Array.isArray(opts.steps)) {
    return { steps: opts.steps.slice(), source: 'options', path: null };
  }
  return null;
}

function clampStepMs(value, fallback, max) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback;
  return Math.min(Math.trunc(value), max);
}

function finiteStepNumber(value, fallback) {
  let n;
  try {
    n = typeof value === 'number' ? value : Number(value);
  } catch {
    return fallback;
  }
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Sanitise a checkpoint screenshot name (M921): `[A-Za-z0-9_-]+` only.
 * Traversal (`../`, separators, dots, spaces) refuses with `null` — the
 * resulting path can then never escape `<outDir>/checkpoints/`.
 */
export function sanitizeCheckpointName(name) {
  if (typeof name !== 'string' || name.length === 0) return null;
  if (!CHECKPOINT_NAME_PATTERN.test(name)) return null;
  return name;
}

/**
 * Resolve a checkpoint PNG path under `<outDir>/checkpoints/` (M921).
 * Returns `null` for an unsanitised name or a resolved path that escapes
 * the checkpoints directory (defence in depth beyond the name pattern).
 */
export function checkpointPathForName(outDir, name) {
  const clean = sanitizeCheckpointName(name);
  if (clean === null || typeof outDir !== 'string' || outDir.length === 0) return null;
  const base = path.resolve(outDir, CHECKPOINTS_DIR_NAME);
  const target = path.resolve(base, `${clean}.png`);
  if (!isPathInsideCaseInsensitive(base, target)) return null;
  return target;
}

// ---------------------------------------------------------------------------
// M1412: golden pixel gate options + evaluation
// ---------------------------------------------------------------------------

export const DEFAULT_PIXEL_TOLERANCE = 24;
export const PIXEL_TOL24_TOLERANCE = 24;

/** Parse `--pixel-tol <number>` (finite >= 0; max allowed diffRatio percentage). */
export function parsePixelTolArg(raw) {
  const n = typeof raw === 'string' && raw.trim() === '' ? Number.NaN : Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`--pixel-tol must be a finite non-negative number, got ${JSON.stringify(raw)}`);
  }
  return n;
}

/** Parse one `--checkpoint-golden <checkpointName>=<pngPath>` argument. */
export function parseCheckpointGoldenArg(raw) {
  const text = typeof raw === 'string' ? raw : '';
  const eq = text.indexOf('=');
  if (eq <= 0) {
    throw new Error(`--checkpoint-golden must be <checkpointName>=<pngPath>, got ${JSON.stringify(raw)}`);
  }
  const name = text.slice(0, eq).trim();
  const golden = text.slice(eq + 1).trim();
  const clean = sanitizeCheckpointName(name);
  if (clean === null) {
    throw new Error(`--checkpoint-golden checkpoint name must match ${CHECKPOINT_NAME_PATTERN}, got ${JSON.stringify(name)}`);
  }
  if (!golden) {
    throw new Error(`--checkpoint-golden golden PNG path missing in ${JSON.stringify(raw)}`);
  }
  return { name: clean, golden };
}

/**
 * Normalize programmatic / CLI checkpoint golden options into
 * `{ checkpoints: [{ name, golden }], problems: [] }`. Accepts an array of
 * `{ name, golden }` objects, "name=path" strings, or a plain `{ name: path }`
 * map; duplicate/invalid entries are reported in `problems` (callers fail
 * closed) instead of throwing. Never throws.
 */
export function normalizeCheckpointGoldens(raw) {
  const checkpoints = [];
  const problems = [];
  if (raw === undefined || raw === null) return { checkpoints, problems };
  const entries = [];
  if (Array.isArray(raw)) {
    for (const item of raw) entries.push(item);
  } else if (isObjectLike(raw)) {
    for (const key of Object.keys(raw)) entries.push({ name: key, golden: raw[key] });
  } else {
    problems.push(`checkpointGoldens must be an array or object, got ${typeof raw}`);
    return { checkpoints, problems };
  }
  const seen = new Set();
  for (const item of entries) {
    let name = null;
    let golden = null;
    if (typeof item === 'string') {
      const eq = item.indexOf('=');
      if (eq <= 0) {
        problems.push(`invalid checkpoint golden entry ${JSON.stringify(item)} (expected name=path)`);
        continue;
      }
      name = item.slice(0, eq).trim();
      golden = item.slice(eq + 1).trim();
    } else if (isObjectLike(item)) {
      name = typeof item.name === 'string' ? item.name.trim() : null;
      golden = typeof item.golden === 'string' ? item.golden.trim() : null;
    } else {
      problems.push('invalid checkpoint golden entry');
      continue;
    }
    const clean = sanitizeCheckpointName(name);
    if (clean === null) {
      problems.push(`invalid checkpoint golden name ${JSON.stringify(name)}`);
      continue;
    }
    if (!golden) {
      problems.push(`checkpoint golden path missing for ${clean}`);
      continue;
    }
    if (seen.has(clean)) {
      problems.push(`duplicate checkpoint golden name ${clean}`);
      continue;
    }
    seen.add(clean);
    checkpoints.push({ name: clean, golden });
  }
  return { checkpoints, problems };
}

function readFileBytesSafe(readFileSync, filePath) {
  try {
    const data = readFileSync(filePath);
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    return null;
  } catch {
    return null;
  }
}

function diffAgainstGolden(goldenBytes, actualBytes) {
  const zero = computeVisualDiff(goldenBytes, actualBytes, { tolerance: 0 });
  const tol24 = computeVisualDiff(goldenBytes, actualBytes, { tolerance: PIXEL_TOL24_TOLERANCE });
  const diffRatio = typeof zero.diffRatio === 'number' && Number.isFinite(zero.diffRatio) ? zero.diffRatio : null;
  const tol24Ratio = typeof tol24.diffRatio === 'number' && Number.isFinite(tol24.diffRatio) ? tol24.diffRatio : null;
  const meanAbsDiff = typeof zero.meanAbsDiff === 'number' && Number.isFinite(zero.meanAbsDiff) ? zero.meanAbsDiff : null;
  return {
    diffRatio,
    tol24Ratio,
    diffRatioPct: diffRatio === null ? null : Math.round(diffRatio * 10000) / 100,
    meanAbsDiff,
  };
}

function shapePixelEntryFailure(base, extra) {
  return {
    ...base,
    diffRatio: null,
    tol24Ratio: null,
    diffRatioPct: null,
    meanAbsDiff: null,
    pass: false,
    ...extra,
  };
}

function compareBytesToGolden({ base, actualBytes, actualMissing, goldenRaw, tolerance, readFileSync }) {
  const goldenPath = path.resolve(goldenRaw);
  if (actualMissing || !(actualBytes instanceof Uint8Array) || actualBytes.byteLength === 0) {
    const label = base && base.name === 'final' ? 'final screenshot' : 'checkpoint screenshot';
    return shapePixelEntryFailure({ ...base, golden: goldenPath }, { missing: true, error: `${label} missing from run results` });
  }
  const goldenBytes = readFileBytesSafe(readFileSync, goldenPath);
  if (!goldenBytes || goldenBytes.byteLength === 0) {
    return shapePixelEntryFailure({ ...base, golden: goldenPath }, { goldenMissing: true, error: `golden PNG missing or unreadable: ${goldenPath}` });
  }
  let diff;
  try {
    diff = diffAgainstGolden(goldenBytes, actualBytes);
  } catch (err) {
    return shapePixelEntryFailure({ ...base, golden: goldenPath }, { error: `visual diff failed: ${err && err.message ? err.message : String(err)}` });
  }
  const pass = typeof diff.diffRatio === 'number' && diff.diffRatio * 100 <= tolerance;
  return {
    ...base,
    golden: goldenPath,
    ...diff,
    pass,
  };
}

/**
 * M1412 golden pixel gate. Evaluates each requested checkpoint golden (and
 * the optional final `--golden`) against the run results with
 * `computeVisualDiff`:
 *   - checkpoint screenshot path resolves from the matching
 *     `checkpoints[]` entry `.path`, else `<outDir>/checkpoints/<name>.png`;
 *     the checkpoint name must exist in the run's checkpoint results AND the
 *     PNG must be readable, otherwise `missing: true`, `pass: false`;
 *   - the golden PNG must exist/readable/decodable, otherwise `pass: false`
 *     (`goldenMissing: true` when unreadable);
 *   - `diffRatio` is computed at tolerance 0 (any differing pixel),
 *     `tol24Ratio` at the fixed tolerance 24, `diffRatioPct = diffRatio*100`
 *     (2 decimals), `meanAbsDiff` from the tolerance-0 diff;
 *   - `pass` iff `diffRatio * 100 <= tolerance` (tolerance defaults to
 *     `DEFAULT_PIXEL_TOLERANCE` 24).
 * Returns `null` when neither checkpoint goldens nor a final golden are
 * requested (non-golden diagnostic runs are never blocked by pixel). Never
 * throws. `input`: `{ checkpoints, checkpointGoldens, goldenPath, golden,
 * screenshotBytes, screenshotPath, outDir, tolerance, readFileSync }`.
 */
export function evaluateSamplePixelGate(input = {}) {
  const src = isObjectLike(input) ? input : {};
  const readFileSync = typeof src.readFileSync === 'function' ? src.readFileSync : fs.readFileSync;
  const normalized = normalizeCheckpointGoldens(src.checkpointGoldens);
  const rawGoldenInput = src.goldenPath !== undefined ? src.goldenPath : src.golden;
  let goldenPath = null;
  const problems = [...normalized.problems];
  if (rawGoldenInput !== undefined && rawGoldenInput !== null) {
    if (typeof rawGoldenInput !== 'string' || rawGoldenInput.trim() === '') {
      problems.push(`golden path must be a non-blank string, got ${JSON.stringify(rawGoldenInput)}`);
    } else {
      goldenPath = rawGoldenInput.trim();
    }
  }
  const rawTol = src.tolerance;
  let tolerance = DEFAULT_PIXEL_TOLERANCE;
  if (rawTol !== undefined && rawTol !== null) {
    const n = Number(rawTol);
    if (!Number.isFinite(n) || n < 0 || typeof rawTol === 'boolean') {
      problems.push(`pixel tolerance must be a finite non-negative number, got ${JSON.stringify(rawTol)}`);
    } else {
      tolerance = n;
    }
  }
  const rawCheckpointInput = src.checkpointGoldens;
  const hadCheckpointInput = rawCheckpointInput !== undefined && rawCheckpointInput !== null
    && !(Array.isArray(rawCheckpointInput) && rawCheckpointInput.length === 0)
    && !(isObjectLike(rawCheckpointInput) && !Array.isArray(rawCheckpointInput) && Object.keys(rawCheckpointInput).length === 0);
  const requested = hadCheckpointInput || (rawGoldenInput !== undefined && rawGoldenInput !== null);
  if (!requested) return null;

  const checkpoints = Array.isArray(src.checkpoints) ? src.checkpoints : [];
  const outDir = typeof src.outDir === 'string' && src.outDir.length > 0 ? src.outDir : null;
  const entries = [];
  for (const req of normalized.checkpoints) {
    const record = checkpoints.find((cp) => isObjectLike(cp) && cp.name === req.name) || null;
    let targetPath = record && typeof record.path === 'string' && record.path.trim() !== ''
      ? path.resolve(record.path)
      : null;
    if (targetPath === null && outDir !== null) targetPath = checkpointPathForName(outDir, req.name);
    const base = { name: req.name, path: targetPath };
    if (!record) {
      entries.push(shapePixelEntryFailure({ ...base, golden: path.resolve(req.golden) }, { missing: true, error: `checkpoint "${req.name}" missing from run results` }));
      continue;
    }
    const actualBytes = targetPath ? readFileBytesSafe(readFileSync, targetPath) : null;
    entries.push(compareBytesToGolden({
      base,
      actualBytes,
      actualMissing: targetPath === null || !actualBytes || actualBytes.byteLength === 0,
      goldenRaw: req.golden,
      tolerance,
      readFileSync,
    }));
  }
  // Malformed checkpoint golden entries fail closed as explicit failing entries.
  for (const problem of normalized.problems) {
    entries.push(shapePixelEntryFailure(
      { name: null, path: null, golden: null },
      { error: problem },
    ));
  }
  let finalEntry;
  if (goldenPath !== null) {
    const actualBytes = src.screenshotBytes instanceof Uint8Array && src.screenshotBytes.byteLength > 0
      ? src.screenshotBytes
      : null;
    finalEntry = compareBytesToGolden({
      base: {
        name: 'final',
        path: typeof src.screenshotPath === 'string' && src.screenshotPath.length > 0 ? path.resolve(src.screenshotPath) : null,
      },
      actualBytes,
      actualMissing: actualBytes === null,
      goldenRaw: goldenPath,
      tolerance,
      readFileSync,
    });
  } else if (rawGoldenInput !== undefined && rawGoldenInput !== null) {
    finalEntry = shapePixelEntryFailure(
      { name: 'final', path: null, golden: null },
      { error: policyProblemsMessage(problems) },
    );
  }
  const allPass = problems.length === 0
    && entries.every((e) => e.pass === true)
    && (finalEntry === undefined || finalEntry.pass === true);
  const pixel = {
    tolerance,
    pass: allPass,
    checkpoints: entries,
  };
  if (finalEntry !== undefined) pixel.final = finalEntry;
  if (problems.length > 0) pixel.errors = [...problems];
  return pixel;
}

function policyProblemsMessage(problems) {
  return Array.isArray(problems) && problems.length > 0 ? problems.join('; ') : 'invalid golden configuration';
}

const VALID_STEP_TYPES = new Set(['wait', 'click', 'pointer', 'key', 'wheel', 'screenshot', 'eval', 'preset', 'advance']);
const POINTER_STEP_ACTIONS = new Set(['down', 'move', 'up', 'cancel']);
const KEY_STEP_ACTIONS = new Set(['down', 'up', 'press']);
const POINTER_TYPES = new Set(['mouse', 'pen', 'touch']);

// Sensible `code` defaults for common `key` values (M921): the bridge
// contract leaves `code` optional, but real games branch on `e.code`.
const KEY_CODE_DEFAULTS = Object.freeze({
  ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown', ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight',
  Enter: 'Enter', Escape: 'Escape', ' ': 'Space', Spacebar: 'Space',
  Tab: 'Tab', Backspace: 'Backspace', Delete: 'Delete',
  w: 'KeyW', a: 'KeyA', s: 'KeyS', d: 'KeyD',
  W: 'KeyW', A: 'KeyA', S: 'KeyS', D: 'KeyD',
  '1': 'Digit1', '2': 'Digit2', '3': 'Digit3', '4': 'Digit4', '5': 'Digit5',
  '6': 'Digit6', '7': 'Digit7', '8': 'Digit8', '9': 'Digit9', '0': 'Digit0',
});

export function defaultKeyCode(key, explicitCode) {
  if (typeof explicitCode === 'string' && explicitCode.length > 0) return explicitCode;
  if (typeof key !== 'string' || key.length === 0) return '';
  if (Object.prototype.hasOwnProperty.call(KEY_CODE_DEFAULTS, key)) return KEY_CODE_DEFAULTS[key];
  if (key.length === 1) {
    const ch = key;
    if (/[a-zA-Z]/.test(ch)) return `Key${ch.toUpperCase()}`;
    if (/[0-9]/.test(ch)) return `Digit${ch}`;
    if (ch === ' ') return 'Space';
  }
  return '';
}

/**
 * Validate + sanitise one raw step object into the runner's clamped shape.
 * Hostile inputs never throw: throwing getters, NaN/Infinity, objects with
 * hostile `valueOf`/`Symbol` all degrade to documented fallbacks (the
 * `type` read is the only hard gate — an unreadable/unknown type sanitises
 * to `ok:false` at execution time rather than failing parse).
 * Returns `{ ok:true, step }` or `{ ok:false, error }`.
 */
export function sanitizeStep(raw, index) {
  const rawObj = isObjectLike(raw) && !Array.isArray(raw) ? raw : {};
  let type = '';
  try { type = typeof rawObj.type === 'string' ? rawObj.type.trim().toLowerCase() : ''; } catch { type = ''; }
  // M998: `action: "advance"` is accepted as an alias discriminator when no
  // (valid) `type` is present — `pointer`/`key` steps already use `action`
  // as their sub-discriminator, so `advance` follows that convention.
  if (!VALID_STEP_TYPES.has(type)) {
    let actionType = '';
    try { actionType = typeof rawObj.action === 'string' ? rawObj.action.trim().toLowerCase() : ''; } catch { actionType = ''; }
    if (actionType === 'advance') type = 'advance';
  }
  if (!VALID_STEP_TYPES.has(type)) {
    return { ok: false, error: `step ${index}: unsupported type ${JSON.stringify(type || null)}` };
  }
  const step = { type };
  if (type === 'wait') {
    step.ms = clampStepMs(safeStepField(raw, 'ms'), 0, STEP_WAIT_MAX_MS);
  } else if (type === 'click') {
    const selector = safeStepField(raw, 'selector');
    step.selector = typeof selector === 'string' ? selector : '';
    step.settleMs = clampStepMs(safeStepField(raw, 'settleMs'), 0, STEP_SETTLE_MAX_MS);
  } else if (type === 'pointer') {
    let action = safeStepField(raw, 'action');
    action = typeof action === 'string' ? action.trim().toLowerCase() : '';
    step.action = POINTER_STEP_ACTIONS.has(action) ? action : 'down';
    step.x = finiteStepNumber(safeStepField(raw, 'x'), null);
    step.y = finiteStepNumber(safeStepField(raw, 'y'), null);
    step.xf = finiteStepNumber(safeStepField(raw, 'xf'), null);
    step.yf = finiteStepNumber(safeStepField(raw, 'yf'), null);
    step.button = finiteStepNumber(safeStepField(raw, 'button'), 0);
    step.buttons = finiteStepNumber(safeStepField(raw, 'buttons'), null);
    step.pointerId = finiteStepNumber(safeStepField(raw, 'pointerId'), 1);
    const pType = safeStepField(raw, 'pointerType');
    step.pointerType = typeof pType === 'string' && POINTER_TYPES.has(pType.trim().toLowerCase())
      ? pType.trim().toLowerCase()
      : 'mouse';
  } else if (type === 'key') {
    let action = safeStepField(raw, 'action');
    action = typeof action === 'string' ? action.trim().toLowerCase() : '';
    step.action = KEY_STEP_ACTIONS.has(action) ? action : 'press';
    const key = safeStepField(raw, 'key');
    step.key = typeof key === 'string' ? key : '';
    step.code = defaultKeyCode(step.key, safeStepField(raw, 'code'));
    step.keyCode = finiteStepNumber(safeStepField(raw, 'keyCode'), null);
    step.ctrlKey = safeStepField(raw, 'ctrlKey') === true;
    step.shiftKey = safeStepField(raw, 'shiftKey') === true;
    step.altKey = safeStepField(raw, 'altKey') === true;
    step.metaKey = safeStepField(raw, 'metaKey') === true;
  } else if (type === 'wheel') {
    step.x = finiteStepNumber(safeStepField(raw, 'x'), null);
    step.y = finiteStepNumber(safeStepField(raw, 'y'), null);
    step.xf = finiteStepNumber(safeStepField(raw, 'xf'), null);
    step.yf = finiteStepNumber(safeStepField(raw, 'yf'), null);
    step.deltaX = finiteStepNumber(safeStepField(raw, 'deltaX'), 0);
    step.deltaY = finiteStepNumber(safeStepField(raw, 'deltaY'), 0);
    step.deltaMode = finiteStepNumber(safeStepField(raw, 'deltaMode'), 0);
  } else if (type === 'screenshot') {
    step.name = sanitizeCheckpointName(safeStepField(raw, 'name'));
    step.rawName = safeStepField(raw, 'name');
    // M978: optional per-step fast-settle wall ms: finite values clamp to
    // [0, 10000] (same clamp doctrine as wait/click settles); absent/junk
    // -> null meaning "use the runner-wide --step-screenshot-settle-ms".
    const rawShotSettle = safeStepField(raw, 'settleMs');
    let shotSettle = null;
    if (rawShotSettle !== null && rawShotSettle !== undefined) {
      try {
        const n = typeof rawShotSettle === 'number' ? rawShotSettle : Number(rawShotSettle);
        shotSettle = Number.isFinite(n)
          ? Math.min(Math.max(Math.trunc(n), 0), STEP_SCREENSHOT_SETTLE_MAX_MS)
          : null;
      } catch { shotSettle = null; }
    }
    step.settleMs = shotSettle;
  } else if (type === 'eval') {
    const expr = safeStepField(raw, 'expr');
    step.expr = typeof expr === 'string' ? expr.slice(0, STEP_EVAL_MAX_CHARS) : '';
  } else if (type === 'advance') {
    // M998: deterministic virtual-clock frame advance. The raw field values
    // ride along for `resolveAdvancePlan` (which owns clamping/derivation);
    // `until` is bounded exactly like an `eval` expression. Hostile getters
    // degrade per-field via `safeStepField` (only non-objects throw there,
    // and that is caught).
    step.frames = safeStepField(raw, 'frames');
    step.frameMs = safeStepField(raw, 'frameMs');
    step.stepMs = safeStepField(raw, 'stepMs');
    step.ms = safeStepField(raw, 'ms');
    step.simTime = safeStepField(raw, 'simTime');
    step.maxFrames = safeStepField(raw, 'maxFrames');
    const untilRaw = safeStepField(raw, 'until');
    step.until = typeof untilRaw === 'string' && untilRaw.length > 0
      ? untilRaw.slice(0, STEP_EVAL_MAX_CHARS)
      : null;
    step.action = 'advance';
  } else if (type === 'preset') {
    const preset = safeStepField(raw, 'preset');
    const source = isObjectLike(preset) && !Array.isArray(preset) ? preset : raw;
    step.localStorage = {};
    step.sessionStorage = {};
    for (const storeName of ['localStorage', 'sessionStorage']) {
      const src = safeStepField(source, storeName);
      if (!isObjectLike(src) || Array.isArray(src)) continue;
      let keys = [];
      try { keys = Object.keys(src); } catch { continue; }
      let count = 0;
      for (const key of keys) {
        if (count >= 64) break;
        if (typeof key !== 'string' || key.length === 0 || key.length > 256) continue;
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
        step[storeName][key] = v.length > 20000 ? v.slice(0, 20000) : v;
        count += 1;
      }
    }
  }
  return { ok: true, step };
}

/**
 * Sanitise a whole steps array: non-array input sanitises to `[]` (never
 * throws), each entry to `{ raw?, ok, step?, error? }` — invalid entries
 * become recorded failures at execution time instead of parse refusals.
 */
export function sanitizeSteps(rawSteps) {
  if (!Array.isArray(rawSteps)) return [];
  const out = [];
  for (let i = 0; i < rawSteps.length; i += 1) {
    let raw = rawSteps[i];
    let sanitized = null;
    try {
      sanitized = sanitizeStep(raw, i);
    } catch (err) {
      sanitized = { ok: false, error: `step ${i}: ${err && err.message ? err.message : String(err)}` };
    }
    if (sanitized && sanitized.ok) {
      out.push({ ok: true, step: sanitized.step });
    } else {
      let rawType = null;
      try { rawType = raw && typeof raw.type === 'string' ? raw.type : null; } catch { rawType = null; }
      out.push({ ok: false, error: (sanitized && sanitized.error) || `step ${i}: invalid step`, rawType });
    }
  }
  return out;
}

/**
 * Extract the storage preset from a sanitised steps list (M921): the first
 * valid `preset` step's sanitised stores. Used before navigation so the
 * preset is seeded before game scripts run.
 */
export function extractStoragePreset(sanitizedSteps) {
  const preset = { localStorage: {}, sessionStorage: {} };
  if (!Array.isArray(sanitizedSteps)) return preset;
  for (const entry of sanitizedSteps) {
    if (entry && entry.ok === true && entry.step && entry.step.type === 'preset') {
      preset.localStorage = { ...entry.step.localStorage };
      preset.sessionStorage = { ...entry.step.sessionStorage };
      return preset;
    }
  }
  return preset;
}

/**
 * Is this (page-side summarised or Node-side stub) value element-like?
 * DOM/VNode elements JSON-stringify to `'{}'` (no enumerable own props), so
 * the eval wrapper summarises them in-page; this Node-side guard mirrors it
 * for direct stub values passed through `boundStepEvalResult`.
 */
export function isElementLikeStepResult(value) {
  if (!value || typeof value !== 'object') return false;
  const tag = value.tagName;
  const nodeType = value.nodeType;
  return (typeof tag === 'string' && tag.length > 0)
    || nodeType === 1
    || (typeof value.textContent === 'string' && typeof value.className === 'string');
}

/**
 * Bounded serialisation of an `eval` step result (M921; M978 element safety):
 * strings truncate; element-like values (DOM/VNode) become a concise
 * `{tagName, id, textContent, className}` summary — never `'{}'`; everything
 * else JSON-stringifies (falls back to String) and truncates. In-page
 * already-summarised objects (own `__airElementSummary: true`) pass through
 * as their summary fields. Never throws.
 */
export function boundStepEvalResult(value) {
  if (typeof value === 'string') return value.slice(0, STEP_EVAL_RESULT_CAP);
  if (value === undefined) return null;
  if (value !== null && typeof value === 'object') {
    const isSummary = value.__airElementSummary === true;
    if (isSummary || isElementLikeStepResult(value)) {
      try {
        const summary = {
          tagName: typeof value.tagName === 'string' ? value.tagName : null,
          id: typeof value.id === 'string' ? value.id : (value.id == null ? null : String(value.id)),
          textContent: typeof value.textContent === 'string' ? value.textContent.slice(0, STEP_EVAL_RESULT_CAP) : null,
          className: typeof value.className === 'string'
            ? value.className.slice(0, 500)
            : (value.className && typeof value.className.baseVal === 'string' ? value.className.baseVal.slice(0, 500) : null),
        };
        if (isSummary) return JSON.stringify(summary).slice(0, STEP_EVAL_RESULT_CAP);
        return JSON.stringify({ element: summary }).slice(0, STEP_EVAL_RESULT_CAP);
      } catch {
        try { return String(value).slice(0, STEP_EVAL_RESULT_CAP); } catch { return '[unserialisable]'; }
      }
    }
  }
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    try { text = String(value); } catch { text = '[unserialisable]'; }
  }
  if (typeof text !== 'string') text = String(value);
  return text.slice(0, STEP_EVAL_RESULT_CAP);
}

/**
 * Shape one executed step result (M921): `{ index, type, ok, detail/error,
 * elapsedMs }` plus checkpoint extras. Bounded + hostile-safe.
 */
export function shapeStepResult(entry = {}) {
  const e = isObjectLike(entry) ? entry : {};
  const out = {
    index: typeof e.index === 'number' && Number.isFinite(e.index) ? e.index : 0,
    type: typeof e.type === 'string' && e.type.length > 0 ? e.type : 'unknown',
    ok: e.ok === true,
    detail: typeof e.detail === 'string' ? e.detail.slice(0, 500) : null,
    error: typeof e.error === 'string' ? e.error.slice(0, 500) : null,
    elapsedMs: typeof e.elapsedMs === 'number' && Number.isFinite(e.elapsedMs) && e.elapsedMs >= 0
      ? Math.round(e.elapsedMs)
      : 0,
  };
  if (e.result !== undefined) out.result = e.result;
  if (typeof e.checkpointName === 'string') out.checkpointName = e.checkpointName;
  if (typeof e.checkpointPath === 'string') out.checkpointPath = e.checkpointPath;
  if (typeof e.byteLength === 'number' && Number.isFinite(e.byteLength)) out.byteLength = e.byteLength;
  if (typeof e.via === 'string') out.via = e.via;
  if (typeof e.handled === 'boolean') out.handled = e.handled;
  // M978 additive: effective fast-settle wall ms for screenshot steps.
  if (typeof e.stepSettleMs === 'number' && Number.isFinite(e.stepSettleMs) && e.stepSettleMs >= 0) {
    out.stepSettleMs = Math.round(e.stepSettleMs);
  }
  // M998 additive: deterministic advance evidence (`framesRun` simulated
  // frames actually pumped, final virtual `simNowMs`, whether the `until`
  // predicate stopped the step early).
  if (typeof e.framesRun === 'number' && Number.isFinite(e.framesRun) && e.framesRun >= 0) {
    out.framesRun = Math.trunc(e.framesRun);
  }
  if (typeof e.simNowMs === 'number' && Number.isFinite(e.simNowMs)) {
    out.simNowMs = Math.round(e.simNowMs);
  }
  if (typeof e.untilMet === 'boolean') out.untilMet = e.untilMet;
  // M998 r2 additive: degradation/process evidence from the pump. `scrubbed`
  // distinguishes a virtual-clock scrub from a live (non-virtual) boot where
  // `simNowMs` is a wall-clock reading and can disagree with the last drain
  // timestamp; `loopPaused`/`loopRestarted`/`loopWasStarted`/`driverResynced`
  // show whether the host loop was paused around the pump (and only restarted
  // when it was actually running beforehand), whether the frozen-driver
  // resync hook (browser-boot follow-up, see step-clock.mjs) was present.
  if (typeof e.scrubbed === 'boolean') out.scrubbed = e.scrubbed;
  if (typeof e.drainedFrames === 'number' && Number.isFinite(e.drainedFrames) && e.drainedFrames >= 0) {
    out.drainedFrames = Math.trunc(e.drainedFrames);
  }
  if (typeof e.loopPaused === 'boolean') out.loopPaused = e.loopPaused;
  if (typeof e.loopRestarted === 'boolean') out.loopRestarted = e.loopRestarted;
  if (typeof e.loopWasStarted === 'boolean') out.loopWasStarted = e.loopWasStarted;
  if (typeof e.driverResynced === 'boolean') out.driverResynced = e.driverResynced;
  // M1412 additive: explicit assertion verdict fields (when a caller records
  // them) so buildSampleReport's hard gate can fail an ok:true step whose
  // assertion failed.
  if (typeof e.assertionPass === 'boolean') out.assertionPass = e.assertionPass;
  if (typeof e.assertFailed === 'boolean') out.assertFailed = e.assertFailed;
  if (isObjectLike(e.assertion) && typeof e.assertion.pass === 'boolean') {
    out.assertion = { pass: e.assertion.pass };
  }
  return out;
}

/**
 * Shape one checkpoint record (M921): `{ name, path, byteLength, via,
 * metrics }` where `metrics` is the bounded `__airSample` snapshot read at
 * checkpoint time (frame/instance/glyph counters, never fabricated).
 */
export function shapeCheckpoint(entry = {}) {
  const e = isObjectLike(entry) ? entry : {};
  const metrics = isObjectLike(e.metrics) ? e.metrics : {};
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    name: typeof e.name === 'string' ? e.name : null,
    path: typeof e.path === 'string' ? e.path : null,
    byteLength: typeof e.byteLength === 'number' && Number.isFinite(e.byteLength) ? e.byteLength : 0,
    via: typeof e.via === 'string' ? e.via : null,
    metrics: {
      frameCount: num(metrics.frameCount),
      mode: typeof metrics.mode === 'string' ? metrics.mode : null,
      instanceCount: num(metrics.instanceCount),
      drawnGlyphs: num(metrics.drawnGlyphs),
      drawnBoxes: num(metrics.drawnBoxes),
      drawnTextRuns: num(metrics.drawnTextRuns),
      drawCalls: num(metrics.drawCalls),
      textureUploads: num(metrics.textureUploads),
      runtimeErrorCount: num(metrics.runtimeErrorCount),
      present: metrics.present === true,
    },
  };
}

/**
 * M1412 strict step verdict: returns a short failure reason string when a
 * shaped step must count as failed for the hard gate, else null. A step is
 * failed when `ok !== true`, when an eval step's JSON result is an object
 * carrying `ok: false` (the eval-assertion result convention — e.g.
 * suite-gate expectEval expressions returning `{ok:false,...}`), or when the
 * step carries an explicit failing assertion verdict.
 */
function stepHardGateFailure(step) {
  if (!isObjectLike(step) || step.ok !== true) return 'step failed';
  if (!VALID_STEP_TYPES.has(step.type)) return `unsupported step type ${JSON.stringify(step.type === undefined ? null : step.type)}`;
  if (step.type === 'eval' && typeof step.result === 'string') {
    try {
      const parsed = JSON.parse(step.result);
      if (isObjectLike(parsed) && parsed.ok === false) return 'eval assertion failed (result ok=false)';
    } catch {
      // Plain string results are not assertion objects.
    }
  }
  if (isObjectLike(step.assertion) && step.assertion.pass === false) return 'assertion failed';
  if (step.assertionPass === false) return 'assertion failed';
  if (step.assertFailed === true) return 'assertion failed';
  return null;
}

function requirePositiveIntArg(arg, raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${arg} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return n;
}

function requirePositiveNumberArg(arg, raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`${arg} must be a positive number, got ${JSON.stringify(raw)}`);
  }
  return n;
}

// M738: pin the game's own render scale to its offered ladder (boxhead video
// settings 0.5/0.75/1). Anything above the ladder top would upscale past
// native resolution and is refused as a usage error, never silently accepted.
export const PINNABLE_RENDER_SCALES = Object.freeze([0.5, 0.75, 1]);

export function parsePinRenderScaleArg(raw) {
  const n = Number(raw);
  const snapped = Number.isFinite(n)
    ? PINNABLE_RENDER_SCALES.find((s) => Math.abs(s - n) < 1e-9)
    : undefined;
  if (snapped === undefined) {
    throw new Error(`--pin-render-scale must be one of 0.5, 0.75, 1, got ${JSON.stringify(raw)}`);
  }
  return snapped;
}

// M816 (M796 gap #5): frozen-clock seed cap, shared with the runner page and
// browser boot (one hour of virtual ms). `--frozen-clock <ms>` refuses junk
// as a usage error, never silently snaps to 0.
export const FROZEN_CLOCK_MAX_MS = 3600000;

export function parseFrozenClockArg(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > FROZEN_CLOCK_MAX_MS) {
    throw new Error(`--frozen-clock must be a finite non-negative number of ms (<= ${FROZEN_CLOCK_MAX_MS}), got ${JSON.stringify(raw)}`);
  }
  return n;
}

// M816 (M796 gap #5): sanitiser for a frozen-clock value arriving as a JSON
// number (report/options/poll layer): finite non-negative within the cap
// survives verbatim, anything else is null (never fabricated).
export function sanitizeFrozenClockMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > FROZEN_CLOCK_MAX_MS) return null;
  return value;
}

// M938: minimum game-clock age before readiness + screenshot wall settle.
// `--min-game-age-ms <ms>` holds `window.__airSample.ready` until the
// game-visible clock has advanced that far past the stage-ready instant
// (frozen mode pumps synthesized +16ms ticks; live mode waits out real
// frames) — default 0 keeps the legacy frame-count readiness exactly.
// `--settle-ms <ms>` sleeps that long before the first screenshot capture
// (parity with the original capture tool's post-load settle). Both refuse
// junk as usage errors (exit 2), never silently snap to defaults; the
// report/options sanitiser below mirrors the frozen-clock cap doctrine.
export const MIN_GAME_AGE_MAX_MS = 3600000;
export const DEFAULT_MIN_GAME_AGE_MS = 0;
export const SETTLE_MAX_MS = 300000;
export const DEFAULT_SETTLE_MS = 0;

export function parseMinGameAgeArg(raw) {
  const n = typeof raw === 'string' && raw.trim() === '' ? Number.NaN : Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > MIN_GAME_AGE_MAX_MS) {
    throw new Error(`--min-game-age-ms must be a finite non-negative number of ms (<= ${MIN_GAME_AGE_MAX_MS}), got ${JSON.stringify(raw)}`);
  }
  return n;
}

export function parseSettleMsArg(raw) {
  const n = typeof raw === 'string' && raw.trim() === '' ? Number.NaN : Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > SETTLE_MAX_MS) {
    throw new Error(`--settle-ms must be a finite non-negative number of ms (<= ${SETTLE_MAX_MS}), got ${JSON.stringify(raw)}`);
  }
  return n;
}

// M978: `--step-screenshot-settle-ms` — bounded [0, 10000] wall settle for
// step screenshot checkpoints only (default 50ms). Junk refuses as a usage
// error (exit 2), never silently snaps. Mirrors the screenshot.mjs bound.
export function parseStepScreenshotSettleMsArg(raw) {
  const n = typeof raw === 'string' && raw.trim() === '' ? Number.NaN : Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > STEP_SCREENSHOT_SETTLE_MAX_MS) {
    throw new Error(`--step-screenshot-settle-ms must be a finite non-negative number of ms (<= ${STEP_SCREENSHOT_SETTLE_MAX_MS}), got ${JSON.stringify(raw)}`);
  }
  return n;
}

export function sanitizeMinGameAgeMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MIN_GAME_AGE_MAX_MS) return null;
  return value;
}

export function sanitizeSettleMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > SETTLE_MAX_MS) return null;
  return value;
}

// M1485: frozen-clock steps timeline parity options.
// `--advance-ms` / `--virtual-step-ms` mirror capture.mjs's original frozen
// flags; `--pre-steps-min-game-age-ms` is an explicit boot-readiness gate
// (pre-steps only); `--post-steps-virtual-target <ms>` is an explicit
// absolute virtual instant pumped after scripted steps. When advanceMs is
// supplied with a frozen clock + steps, `resolveFrozenTimelineOptions`
// computes the original-parity timeline through `planFrozenStepsTimeline`.
export const POST_STEPS_VIRTUAL_TARGET_MAX_MS = STEP_TIMELINE_MAX_VIRTUAL_MS;
export const ADVANCE_MS_MAX = MIN_GAME_AGE_MAX_MS;
export const VIRTUAL_STEP_MS_MAX = MIN_GAME_AGE_MAX_MS;

function parseFiniteTimelineArg(raw, label, minExclusive, max) {
  const bound = minExclusive ? '> 0' : '>= 0';
  const msg = `${label} must be a finite number ${bound} (<= ${max}), got ${JSON.stringify(raw)}`;
  if (typeof raw !== 'string' && typeof raw !== 'number') throw new Error(msg);
  if (typeof raw === 'string' && raw.trim() === '') throw new Error(msg);
  const n = Number(raw);
  if (!Number.isFinite(n) || (minExclusive ? n <= 0 : n < 0) || n > max) throw new Error(msg);
  return n;
}

export function parseAdvanceMsArg(raw, label = '--advance-ms') {
  return parseFiniteTimelineArg(raw, label, false, ADVANCE_MS_MAX);
}

export function parsePreStepsMinGameAgeArg(raw, label = '--pre-steps-min-game-age-ms') {
  return parseFiniteTimelineArg(raw, label, false, MIN_GAME_AGE_MAX_MS);
}

export function parseVirtualStepMsArg(raw, label = '--virtual-step-ms') {
  return parseFiniteTimelineArg(raw, label, true, VIRTUAL_STEP_MS_MAX);
}

export function parsePostStepsVirtualTargetArg(raw, label = '--post-steps-virtual-target') {
  return parseFiniteTimelineArg(raw, label, false, POST_STEPS_VIRTUAL_TARGET_MAX_MS);
}

export function sanitizePostStepsVirtualTarget(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > POST_STEPS_VIRTUAL_TARGET_MAX_MS) return null;
  return value;
}

export function sanitizeVirtualStepMsOption(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > VIRTUAL_STEP_MS_MAX) return null;
  return value;
}

function timelineNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  let n;
  try {
    n = typeof value === 'number' ? value : Number(value);
  } catch {
    return null;
  }
  return Number.isFinite(n) ? n : null;
}

/**
 * M1485: resolve the frozen-clock steps timeline options for one runner
 * request. Returns `null` when the frozen clock is live (no seed) or when no
 * explicit timeline input (`advanceMs` / `virtualAdvanceMs`,
 * `postStepsVirtualTarget`, or `virtualTimeline`) is present — a legacy
 * `--min-game-age-ms`-only invocation keeps its documented meaning (boot
 * readiness gate only; frozen `wait`/click-settle steps still pump the
 * frozen clock virtually instead of wall-sleeping).
 *
 * Precedence:
 *   - post-steps target: explicit `postStepsVirtualTarget` >
 *     `virtualTimeline.postStepsTargetVirtualMs` > derived from `advanceMs`;
 *   - boot-readiness pre-steps gate: explicit `preStepsMinGameAgeMs` >
 *     explicit legacy `minGameAgeMs` > planner `preStepsTarget - seed`
 *     (0 for step-bearing cells, advanceMs for zero-step cells);
 *   - when an explicit post target is supplied without advanceMs, advanceMs
 *     is derived as max(0, target - seed - sum(perStepPumpsMs)).
 *
 * Returns `{ seedMs, virtualStepMs, preStepsMinGameAgeMs,
 * preStepsTargetVirtualMs, postStepsTargetVirtualMs, postStepsVirtualTarget,
 * expectedTotalVirtualMs, perStepPumpsMs }`.
 */
export function resolveFrozenTimelineOptions(options = {}, stepsInput = null) {
  const opts = isObjectLike(options) ? options : {};
  const seed = sanitizeFrozenClockMs(typeof opts.frozenClockMs === 'number' ? opts.frozenClockMs : null);
  if (seed === null) return null;
  let virtualStepMs = STEP_TIMELINE_DEFAULT_VIRTUAL_STEP_MS;
  const cleanStep = sanitizeVirtualStepMsOption(opts.virtualStepMs !== undefined ? opts.virtualStepMs : opts.frozenStepMs);
  if (cleanStep !== null) virtualStepMs = cleanStep;
  let steps = [];
  if (Array.isArray(stepsInput)) steps = stepsInput;
  else if (Array.isArray(opts.__sanitizedSteps)) steps = opts.__sanitizedSteps;
  else if (Array.isArray(opts.steps)) steps = sanitizeSteps(opts.steps);
  const shotSettleRaw = timelineNumber(opts.stepScreenshotSettleMs);
  const screenshotSettleMs = shotSettleRaw !== null && shotSettleRaw >= 0
    ? Math.min(Math.trunc(shotSettleRaw), STEP_TIMELINE_SCREENSHOT_SETTLE_MAX_MS)
    : STEP_TIMELINE_SCREENSHOT_DEFAULT_SETTLE_MS;
  const rawAdvance = opts.advanceMs !== undefined ? opts.advanceMs : opts.virtualAdvanceMs;
  const advanceNum = timelineNumber(rawAdvance);
  const advanceClean = advanceNum !== null && advanceNum >= 0 && advanceNum <= ADVANCE_MS_MAX ? advanceNum : null;
  const explicitPost = sanitizePostStepsVirtualTarget(opts.postStepsVirtualTarget);
  const timelineIn = isObjectLike(opts.virtualTimeline) ? opts.virtualTimeline : null;
  let timelineTarget = null;
  let timelinePre = null;
  if (timelineIn) {
    if (sanitizePostStepsVirtualTarget(timelineIn.postStepsTargetVirtualMs) !== null) {
      timelineTarget = sanitizePostStepsVirtualTarget(timelineIn.postStepsTargetVirtualMs);
      if (timelineIn.preStepsTargetVirtualMs !== undefined) {
        timelinePre = sanitizePostStepsVirtualTarget(timelineIn.preStepsTargetVirtualMs);
      }
    } else if (timelineNumber(timelineIn.advanceMs) !== null) {
      const planIn = planFrozenStepsTimeline({
        seedMs: timelineNumber(timelineIn.seedMs) !== null ? timelineIn.seedMs : seed,
        advanceMs: timelineIn.advanceMs,
        steps: Array.isArray(timelineIn.steps) ? timelineIn.steps : steps,
        virtualStepMs: timelineNumber(timelineIn.virtualStepMs) ?? virtualStepMs,
        screenshotSettleMs,
      });
      timelineTarget = planIn.postStepsTargetVirtualMs;
      timelinePre = planIn.preStepsTargetVirtualMs;
    }
  }
  const requestedPost = explicitPost !== null ? explicitPost : timelineTarget;
  if (requestedPost === null && advanceClean === null) return null;
  let plan;
  if (requestedPost !== null) {
    const base = planFrozenStepsTimeline({ seedMs: seed, advanceMs: 0, steps, virtualStepMs, screenshotSettleMs });
    const pumpsTotal = base.expectedTotalVirtualMs - seed;
    const derivedAdvance = Math.max(0, requestedPost - seed - pumpsTotal);
    plan = planFrozenStepsTimeline({ seedMs: seed, advanceMs: derivedAdvance, steps, virtualStepMs, screenshotSettleMs });
  } else {
    plan = planFrozenStepsTimeline({ seedMs: seed, advanceMs: advanceClean, steps, virtualStepMs, screenshotSettleMs });
  }
  const computedPreAge = plan.preStepsTargetVirtualMs - seed;
  const timelinePreAge = timelinePre !== null ? Math.max(0, timelinePre - seed) : computedPreAge;
  const explicitPre = sanitizeMinGameAgeMs(opts.preStepsMinGameAgeMs);
  const legacyPre = sanitizeMinGameAgeMs(opts.minGameAgeMs);
  const preStepsMinGameAgeMs = explicitPre !== null
    ? explicitPre
    : (legacyPre !== null ? legacyPre : timelinePreAge);
  return {
    seedMs: seed,
    virtualStepMs,
    preStepsMinGameAgeMs,
    preStepsTargetVirtualMs: seed + preStepsMinGameAgeMs,
    postStepsTargetVirtualMs: plan.postStepsTargetVirtualMs,
    postStepsVirtualTarget: plan.postStepsTargetVirtualMs,
    expectedTotalVirtualMs: plan.expectedTotalVirtualMs,
    perStepPumpsMs: plan.perStepPumpsMs,
  };
}

/**
 * M1485 P1-1: effective `minFrames` for one runner request. An explicit
 * valid positive-integer `minFrames` always wins. When the caller did not set
 * it (undefined/null), frozen step-bearing timeline runs default to 1 (only
 * the seed frame is rendered so the first scripted click runs at the seed
 * virtual instant, matching the original frozen capture); zero-step cells
 * and legacy runs keep the default of 3.
 */
export function resolveEffectiveMinFrames(options = {}, timeline = null) {
  const opts = isObjectLike(options) ? options : {};
  if (Number.isInteger(opts.minFrames) && opts.minFrames >= 1) return opts.minFrames;
  const unset = opts.minFrames === undefined || opts.minFrames === null;
  const timelineHasSteps = isObjectLike(timeline)
    && Array.isArray(timeline.perStepPumpsMs)
    && timeline.perStepPumpsMs.length > 0;
  if (unset && timelineHasSteps) return 1;
  return DEFAULT_MIN_FRAMES;
}

export function parseSampleArgs(argv = process.argv.slice(2)) {
  const options = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`missing value for ${arg}`);
      return v;
    };
    switch (arg) {
      case '--game': options.gameId = next(); break;
      case '--game-dir': options.gameDir = next(); break;
      case '--games-root': options.gamesRoot = next(); break;
      case '--chrome': options.chromePath = next(); break;
      case '--out': options.reportPath = next(); break;
      case '--screenshot': options.screenshotPath = next(); break;
      case '--timeout-ms': options.timeoutMs = requirePositiveIntArg(arg, next()); break;
      case '--cdp-timeout-ms': options.cdpTimeoutMs = requirePositiveIntArg(arg, next()); break;
      case '--width': options.width = requirePositiveIntArg(arg, next()); break;
      case '--height': options.height = requirePositiveIntArg(arg, next()); break;
      case '--dpr': options.dpr = requirePositiveNumberArg(arg, next()); break;
      case '--min-frames': options.minFrames = requirePositiveIntArg(arg, next()); break;
      case '--pin-render-scale': options.pinRenderScale = parsePinRenderScaleArg(next()); break;
      case '--pin-auto-quality': {
        const value = next().trim().toLowerCase();
        if (value === 'off' || value === '0' || value === 'false' || value === 'disable' || value === 'disabled') {
          options.pinAutoQuality = false;
        } else if (value === 'on' || value === '1' || value === 'true' || value === 'enable' || value === 'enabled') {
          options.pinAutoQuality = true;
        } else {
          throw new Error(`--pin-auto-quality must be "off" or "on", got ${JSON.stringify(value)}`);
        }
        break;
      }
      case '--script-errors': {
        const value = next();
        if (value !== 'throw' && value !== 'record') {
          throw new Error(`--script-errors must be "throw" or "record", got ${JSON.stringify(value)}`);
        }
        options.scriptErrors = value;
        break;
      }
      // M812: --hold-clock forwards the M763 opt-in held clock; --no-hold-clock
      // explicitly leaves it off (the boot default). Values are refused, never
      // silently consumed as the next argument.
      case '--hold-clock': options.holdClockWhileMediaGated = true; break;
      case '--no-hold-clock': options.holdClockWhileMediaGated = false; break;
      case '--audio': options.audio = true; break;
      // M812 (M736-B3): the runner installs the WebAudio shim by default;
      // --no-audio is the explicit opt-out.
      case '--no-audio': options.audio = false; break;
      // M816 (M796 gap #4): --standalone presents the virtual game window as
      // top-level (hub-exit affordances hidden); --embedded keeps the default
      // iframe presentation. Bare flags consume nothing.
      case '--standalone': options.standalone = true; options.embedded = false; break;
      case '--embedded': options.embedded = true; options.standalone = false; break;
      // M816 (M796 gaps #4/#5): `--no-embedded` aliases --standalone;
      // `--no-standalone` aliases --embedded.
      case '--no-embedded': options.embedded = false; options.standalone = true; break;
      case '--no-standalone': options.standalone = false; options.embedded = true; break;
      // M816 (M796 gap #5): frozen-clock capture pin (0..FROZEN_CLOCK_MAX_MS).
      // `--freeze-clock` is the zero-seed shorthand; `--no-frozen-clock`
      // explicitly leaves the live clock (never consumes the next argument).
      case '--frozen-clock': options.frozenClockMs = parseFrozenClockArg(next()); break;
      case '--freeze-clock': options.frozenClockMs = 0; break;
      case '--no-frozen-clock': options.frozenClockMs = null; break;
      // M938: game-clock age gate + screenshot wall settle. Both refuse
      // junk as usage errors (exit 2), never silently snap to defaults.
      case '--min-game-age-ms': options.minGameAgeMs = parseMinGameAgeArg(next()); break;
      case '--settle-ms': options.settleMs = parseSettleMsArg(next()); break;
      // M1485: frozen-clock steps timeline parity options (mirror the
      // original capture's --advance-ms / --virtual-step-ms plus explicit
      // pre-steps readiness gate and post-steps virtual target).
      case '--pre-steps-min-game-age-ms': options.preStepsMinGameAgeMs = parsePreStepsMinGameAgeArg(next()); break;
      case '--advance-ms': options.advanceMs = parseAdvanceMsArg(next()); break;
      case '--virtual-step-ms': options.virtualStepMs = parseVirtualStepMsArg(next()); break;
      case '--post-steps-virtual-target': options.postStepsVirtualTarget = parsePostStepsVirtualTargetArg(next()); break;
      case '--keep-profile': options.keepProfile = true; break;
      case '--ignore-browser-locks': options.ignoreBrowserLocks = true; break;
      case '--system-fonts': options.systemFonts = true; break;
      case '--fonts-dir': options.fontsDir = next(); break;
      // M921: scripted steps. --steps-file and --steps-json are mutually
      // exclusive at the CLI layer (file wins programmatically); the file /
      // inline JSON is parsed and validated by runSample before navigation
      // (missing file / invalid JSON / non-array steps = usage error).
      case '--steps-file': options.stepsFile = next(); break;
      case '--steps-json': options.stepsJson = next(); break;
      case '--steps-timeout-ms': options.stepsTimeoutMs = requirePositiveIntArg(arg, next()); break;
      case '--step-screenshot-settle-ms': options.stepScreenshotSettleMs = parseStepScreenshotSettleMsArg(next()); break;
      // M1412: golden pixel gate (repeatable checkpoint goldens, optional final
      // golden, pixel tolerance percentage default 24). Malformed values refuse
      // as usage errors (exit 2) rather than silently skipping the gate.
      case '--checkpoint-golden': {
        const parsed = parseCheckpointGoldenArg(next());
        if (!Array.isArray(options.checkpointGoldens)) options.checkpointGoldens = [];
        if (options.checkpointGoldens.some((g) => g.name === parsed.name)) {
          throw new Error(`duplicate --checkpoint-golden checkpoint name ${JSON.stringify(parsed.name)}`);
        }
        options.checkpointGoldens.push(parsed);
        break;
      }
      case '--golden': {
        const value = next();
        if (typeof value !== 'string' || value.trim() === '') {
          throw new Error(`--golden must be a non-blank PNG path, got ${JSON.stringify(value)}`);
        }
        options.goldenPath = value;
        break;
      }
      case '--pixel-tol': options.pixelTol = parsePixelTolArg(next()); break;
      case '--help':
      case '-h': options.help = true; break;
      default:
        if (typeof arg === 'string' && arg.startsWith('--')) throw new Error(`unknown argument: ${arg}`);
        positional.push(arg);
        break;
    }
  }
  if (positional.length > 0) options.positional = positional;
  return options;
}

export function formatSampleHelp() {
  return [
    'Usage: node tools/air-sample-runner/run-sample.mjs [options]',
    '  --game <id>              Sample game id served from games/<id>/site (default: brick-breaker)',
    '  --game-dir <dir>         Explicit sample game site directory (overrides --game resolution)',
    '  --games-root <dir>       Games root for --game resolution (default: <audit>/../games)',
    '  --chrome <path>          Chrome executable (default: $CHROME or platform default)',
    '  --out <file.json>        Report JSON path inside an out/ directory (default: out/air-sample-runner/<game>/report.json; reports/ and non-out paths refused)',
    '  --screenshot <file.png>  Screenshot PNG path inside an out/ directory (default: alongside report as screenshot.png)',
    '  --timeout-ms <ms>        Overall boot/ready wait budget (default: 30000)',
    '  --cdp-timeout-ms <ms>    Per-CDP-call timeout (Runtime.evaluate etc.; default: min(--timeout-ms, 30000))',
    '  --width <px>             Runner viewport width (default: 1000)',
    '  --height <px>            Runner viewport height (default: 900)',
    '  --dpr <n>                Runner device pixel ratio applied to Chrome emulation and page config (default: 1)',
    '  --min-frames <n>         Rendered frames required for ready (default: 3)',
    '  --pin-render-scale <n>   Pin the game render-scale setting to 0.5|0.75|1 before capture for deterministic captures (default: unpinned)',
    '  --pin-auto-quality <m>   Pin the adaptive quality ladder: off disables it, on leaves it enabled (default: unpinned)',
    '  --hold-clock             Forward holdClockWhileMediaGated=true (M763 held clock while media-gated; default: off)',
    '  --no-hold-clock          Explicitly leave the held clock off (boot default)',
    '  --audio                  Install the WebAudio shim (default: installed; see --no-audio)',
    '  --no-audio               Opt out of the default WebAudio shim install (M812)',
    '  --standalone             Present the virtual game window as top-level so hub-exit affordances stay hidden (M816; default: embedded)',
    '  --embedded               Keep the default embedded (iframe) presentation (M816)',
    '  --frozen-clock <ms>      Pin the boot virtual clock at <ms> for deterministic canvas-phase captures (M816 gap #5; default: live clock)',
    '  --freeze-clock           Shorthand for --frozen-clock 0 (M816)',
    '  --no-frozen-clock        Explicitly leave the live clock (M816)',
    '  --min-game-age-ms <ms>   Hold ready until the game clock advanced >= <ms> past stage-ready (M938; frozen pumps exact +16ms/remainder chunks to the target with 0ms overshoot, live waits real frames; default: 0 = legacy frame-count readiness)',
    '  --pre-steps-min-game-age-ms <ms> Explicit pre-steps boot-readiness gate (M1485; wins over the timeline-computed pre-steps target; alias of --min-game-age-ms)',
    '  --advance-ms <ms>        M1485 original-parity post-steps virtual advance (frozen only): with --frozen-clock and steps computes planFrozenStepsTimeline — boot pumps only to preStepsTarget (seed for step-bearing cells, seed+advanceMs for zero-step cells), wait/click-settle/screenshot steps pump the frozen clock virtually in 16ms+remainder chunks, then post-steps pumps the exact remaining delta to seed + stepPumps + advanceMs',
    '  --virtual-step-ms <ms>   Virtual step size for the timeline planner (default: 16; AIR frozen driver frames stay on the 16ms lattice)',
    '  --post-steps-virtual-target <ms> Explicit absolute virtual instant pumped after scripted steps (M1485; overrides the advanceMs-derived post target)',
    '  --settle-ms <ms>         Sleep <ms> wall-clock before the screenshot capture (M938; default: 0 = no sleep)',
    '  --script-errors <mode>   throw (default, fail-closed) or record (still fails closed on script/boot diagnostics errors)',
    '  --keep-profile           Keep temporary Chrome user-data-dir',
    '  --ignore-browser-locks   Skip .team lock/slot guard (testing only)',
    '  --system-fonts           Serve local system fonts (Windows Fonts msyh/segoeui/...) read-only at /fonts/manifest for font-metric parity',
    '  --fonts-dir <dir>        System fonts directory for --system-fonts (default: <SystemRoot>/Fonts)',
    '  --steps-file <file.json> Scripted steps JSON array executed after __airSample.ready, sequentially (M921; file wins over --steps-json)',
    '  --steps-json <json>      Scripted steps as an inline JSON array (M921; alternative to --steps-file)',
    '  --steps-timeout-ms <ms>  Overall scripted-steps wall budget (default: 120000; per-step waits clamp to [0,120000])',
    '  --step-screenshot-settle-ms <ms> Wall settle before step screenshot checkpoints, fast path only (M978; default: 50; per-step settleMs overrides, bounded [0,10000])',
    '  --checkpoint-golden <name>=<png> Repeatable golden PNG for a named screenshot checkpoint (M1412; report.pixel checkpoints; every requested golden + checkpoint must exist)',
    '  --golden <png>           Golden PNG for the final screenshot (M1412; report.pixel.final)',
    '  --pixel-tol <number>     Max allowed diff percentage (diffRatio*100) for golden comparisons (M1412; default: 24)',
    '                           Strict hard gate: report.pass requires capture health, empty screenshot.errors, no canvas-toDataURL fallback (screenshot.fallback !== true), settleStable !== false, stepsPass === true and stepsTimedOut !== true when steps ran (steps.timedOut false, no failed/asserting step, checkpoint metrics present) and report.pixel.pass === true when golden flags are supplied; report.pixel is omitted otherwise',
    '                           eval steps: document = game virtual document, bare getComputedStyle = game virtual getComputedStyle, window = host (use bare getComputedStyle(el) or gameWindow.getComputedStyle(el) for virtual elements)',
    'Exit codes: 0 = sample ready, 1 = FAIL (fail-closed), 2 = usage/config refusal.',
  ].join('\n');
}

/**
 * Resolve output paths for a run. Defaults live under `<audit>/out/air-sample-runner/<game>/`
 * (never `reports/`). Positional first argument is accepted as an `--out` alias.
 */
export function resolveSampleOutputPaths(options = {}, deps = {}) {
  const gameId = options.gameId || 'brick-breaker';
  validateGameId(gameId);
  const defaultOutDir = options.outDir || path.join(defaultOutDirForGame(options), gameId);
  const aliasOut = Array.isArray(options.positional) && options.positional.length > 0 && !options.reportPath
    ? options.positional[0]
    : null;
  const reportPath = options.reportPath || aliasOut || path.join(defaultOutDir, 'report.json');
  const screenshotPath = options.screenshotPath || path.join(path.dirname(path.resolve(reportPath)), 'screenshot.png');
  return {
    reportPath: path.resolve(reportPath),
    screenshotPath: path.resolve(screenshotPath),
    outDir: path.dirname(path.resolve(reportPath)),
  };
}

function normalizeConsoleMessage(params) {
  const p = isObjectLike(params) ? params : {};
  const args = Array.isArray(p.args) ? p.args : [];
  const text = args
    .map((a) => (a && a.value !== undefined ? String(a.value) : (a && a.description ? String(a.description) : '')))
    .join(' ');
  return { type: typeof p.type === 'string' ? p.type : 'log', text };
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
 * Parse the JSON string produced by the in-page `window.__airSample` poll. Returns the
 * normalized sample record or `null` when the page has not published `__airSample` yet.
 * Runtime error entries (`runtimeErrors` / `runtimeErrorCount` / `webhostErrorCount`) are
 * preserved so post-boot failures fail the report closed.
 */
export function parseSamplePollValue(rawVal) {
  if (typeof rawVal !== 'string' || rawVal.length === 0) return null;
  let parsed;
  try {
    parsed = JSON.parse(rawVal);
  } catch {
    return null;
  }
  if (!isObjectLike(parsed) || parsed.present !== true) return null;
  const runtimeErrors = Array.isArray(parsed.runtimeErrors)
    ? parsed.runtimeErrors.filter((e) => isObjectLike(e)).slice(0, 32).map((e) => ({
      source: typeof e.source === 'string' ? e.source : null,
      phase: typeof e.phase === 'string' ? e.phase : null,
      message: e.message !== undefined ? String(e.message).slice(0, 400) : null,
    }))
    : [];
  return {
    ready: parsed.ready === true,
    error: parsed.error || null,
    diagnostics: parsed.diagnostics || null,
    zeroDom: parsed.zeroDom || null,
    frameCount: typeof parsed.frameCount === 'number' ? parsed.frameCount : null,
    mode: typeof parsed.mode === 'string' ? parsed.mode : null,
    baseUrl: typeof parsed.baseUrl === 'string' ? parsed.baseUrl : null,
    runtimeErrors,
    runtimeErrorCount: typeof parsed.runtimeErrorCount === 'number' ? parsed.runtimeErrorCount : runtimeErrors.length,
    webhostErrorCount: typeof parsed.webhostErrorCount === 'number' ? parsed.webhostErrorCount : null,
    qualityPin: isObjectLike(parsed.qualityPin)
      ? {
        renderScale: typeof parsed.qualityPin.renderScale === 'number' && Number.isFinite(parsed.qualityPin.renderScale)
          ? parsed.qualityPin.renderScale
          : null,
        autoQuality: typeof parsed.qualityPin.autoQuality === 'boolean' ? parsed.qualityPin.autoQuality : null,
      }
      : { renderScale: null, autoQuality: null },
    // M812: resolved audio request + forwarded boot flags from the in-page
    // runner (null when the page never published them — pre-M812 boots).
    audioRequested: typeof parsed.audioRequested === 'boolean' ? parsed.audioRequested : null,
    // M816: resolved embedded presentation + frozen-clock seed (null when the
    // page never published them — pre-M816 boots; junk never fabricates).
    embedded: typeof parsed.embedded === 'boolean' ? parsed.embedded : null,
    frozenClockMs: sanitizeFrozenClockMs(parsed.frozenClockMs),
    // M1485 R3: frozen boot loop paused at readiness (step-bearing timeline).
    pauseFrozenOnReady: typeof parsed.pauseFrozenOnReady === 'boolean' ? parsed.pauseFrozenOnReady : null,
    // M938: game-age gate + measured age (null on pre-M938 boots; junk
    // never fabricates an age).
    minGameAgeMs: sanitizeMinGameAgeMs(parsed.minGameAgeMs),
    gameAgeMs: typeof parsed.gameAgeMs === 'number' && Number.isFinite(parsed.gameAgeMs) && parsed.gameAgeMs >= 0
      ? parsed.gameAgeMs
      : null,
    gameAgePumpedFrames: typeof parsed.gameAgePumpedFrames === 'number'
      && Number.isInteger(parsed.gameAgePumpedFrames) && parsed.gameAgePumpedFrames >= 0
      ? parsed.gameAgePumpedFrames
      : null,
    // Runner-measured wall span when the page echoes it (the host runner
    // overwrites with its own navigation->screenshot measurement; junk
    // never fabricates a span).
    wallToSettled: typeof parsed.wallToSettled === 'number' && Number.isFinite(parsed.wallToSettled) && parsed.wallToSettled >= 0
      ? parsed.wallToSettled
      : (isObjectLike(parsed.timings) && typeof parsed.timings.wallToSettled === 'number'
        && Number.isFinite(parsed.timings.wallToSettled) && parsed.timings.wallToSettled >= 0
        ? parsed.timings.wallToSettled
        : null),
    // M16: normalize the boot-published timings mirror so junk phase values
    // never reach report consumers verbatim. Only keys the page actually
    // published survive (deep-equal friendly); each ms value must be a
    // finite >= 0 number or it becomes honest null.
    timings: isObjectLike(parsed.timings)
      ? Object.fromEntries(
        ['frameMs', 'layoutMs', 'layoutRan', 'planMs', 'buildMs', 'glUploadMs', 'uploadMs', 'drawMs', 'backdropMs', 'wallToSettled']
          .filter((key) => key in parsed.timings)
          .map((key) => [key, key === 'layoutRan'
            ? (typeof parsed.timings[key] === 'boolean' ? parsed.timings[key] : null)
            : measuredMsOrNull(parsed.timings[key])]),
      )
      : null,
    bootOptions: isObjectLike(parsed.bootOptions)
      ? {
        holdClockWhileMediaGated: typeof parsed.bootOptions.holdClockWhileMediaGated === 'boolean'
          ? parsed.bootOptions.holdClockWhileMediaGated
          : null,
        // M812 round-2 (review P2-2): bounded shaping — boolean-or-plain-object
        // or null; junk (string/number/array) never flows into the report.
        ...('audio' in parsed.bootOptions
          ? { audio: shapedAudioValue(parsed.bootOptions.audio) }
          : {}),
      }
      : null,
  };
}

/**
 * Reduce raw CDP console/pageerror events into the report's console evidence block.
 * Only `error`-typed console messages count as failures; page errors always count.
 */
export function shapeConsoleEvidence({ consoleMessages = [], pageErrors = [] } = {}) {
  const messages = Array.isArray(consoleMessages) ? consoleMessages : [];
  const errors = messages
    .filter((m) => m && (m.type === 'error' || m.level === 'error'))
    .map((m) => (typeof m.text === 'string' ? m.text : String(m.text ?? '')));
  const pageList = (Array.isArray(pageErrors) ? pageErrors : []).map((e) => (
    typeof e === 'string' ? { text: e } : { text: e && e.text ? String(e.text) : String(e) }
  ));
  return {
    consoleErrorCount: errors.length,
    pageErrorCount: pageList.length,
    consoleErrors: errors,
    pageErrors: pageList,
    pass: errors.length === 0 && pageList.length === 0,
  };
}

/**
 * Shape the zero-DOM evidence from the in-page probe. Pass requires: exactly one visible
 * canvas (the AIR screen canvas), zero visible non-canvas elements, and the boot's own
 * `zeroDom` summary (when present) agreeing.
 */
export function shapeZeroDomEvidence(probe, sampleZeroDom) {
  const reasons = [];
  if (!isObjectLike(probe)) {
    return { pass: false, reasons: ['page DOM probe missing (fail-closed)'], probe: null };
  }
  if (probe.canvasCount !== 1) reasons.push(`canvasCount must be 1, got ${probe.canvasCount}`);
  if (probe.visibleCanvasCount !== 1) reasons.push(`visibleCanvasCount must be 1, got ${probe.visibleCanvasCount}`);
  if (probe.canvasId !== 'air-canvas') reasons.push(`canvasId must be "air-canvas", got ${JSON.stringify(probe.canvasId)}`);
  if (probe.canvasVisible !== true) reasons.push('screen canvas must be visible');
  if (probe.visibleNonCanvasCount !== 0) reasons.push(`visibleNonCanvasCount must be 0, got ${probe.visibleNonCanvasCount}`);
  if (Array.isArray(probe.visibleNonCanvas) && probe.visibleNonCanvas.length > 0) {
    reasons.push(`visible non-canvas elements present: ${probe.visibleNonCanvas.slice(0, 8).join(', ')}`);
  }
  if (isObjectLike(sampleZeroDom) && typeof sampleZeroDom.pass === 'boolean' && sampleZeroDom.pass !== true) {
    reasons.push('boot zeroDom summary reported pass=false');
  }
  return {
    pass: reasons.length === 0,
    reasons,
    probe: {
      canvasCount: probe.canvasCount ?? null,
      visibleCanvasCount: probe.visibleCanvasCount ?? null,
      canvasId: probe.canvasId ?? null,
      canvasVisible: probe.canvasVisible ?? null,
      visibleNonCanvasCount: probe.visibleNonCanvasCount ?? null,
      visibleNonCanvas: Array.isArray(probe.visibleNonCanvas) ? probe.visibleNonCanvas.slice() : [],
    },
  };
}

/**
 * Shape the boot diagnostics summary (frames / mode / scripts / errors) for the report.
 * Never fabricates numbers: missing fields stay `null` and unready fails closed upstream.
 * The full present-counter split is copied when the boot reports it (M609): `uploadedFrames` /
 * `presentedFrames` are canvas2d presenter counters and stay 0 in `webgl2-3d`, where rendered
 * frames count into `sharedGlFrames` / `sharedGlPresentedFrames` instead; `presentSkipped` /
 * `presentErrors` are recorded for attribution (a persistent present throw also surfaces in
 * `diagnostics.errors`, which `buildSampleReport` gates on). Media-gate evidence (M713):
 * `mediaGatedFrames` mirrors `frames.mediaGatedFrames` (boot M683 R5); `pendingGameCallbacks`
 * mirrors `lastFrame.pendingGameCallbacks` (the gated frame result) and falls back to
 * `frameQueue.pending` when the last frame was not a gated frame — never fabricated.
 * Media/image evidence (M728, follow-up to M696 gap #2/#5): `imageResources` carries a trimmed,
 * bounded copy of the boot's media snapshot (`pending` / `gatedFrames` / gate timing counts,
 * `docImages` loader counters, `svg` registry counters incl. `error` + `renderPlanSupported`,
 * texture `uploaded`/`failed`/`pages`) so a standard sample report shows e.g. svg
 * `error=14/renderPlanSupported=false` or a timed-out gate without a raw-diagnostics probe.
 * Per-source diagnostics (M766, M760 #4): the same block also exposes `gate.pendingSince`
 * (raw ms timestamp, may be `null` when nothing is pending), `svg.lastError` /
 * `textures.lastError` as bounded strings (`null` when clear; never the raw error object),
 * capped `docImages.pendingSources` / `svg.pendingSources` lists (first 5 entries, entry URLs/
 * keys truncated to 240 chars, full count in `...Total`; `null` when the boot omits the list —
 * never fabricated), the `resourceMap` counters (`size` / `syncedSvg` / `syncedDoc` /
 * `aliasedDoc` / `replaced` / `removed`), and the `baseUrl` block (`url` / `cached` /
 * `resolves` / `liveDocImages` / `scanPending`) the boot publishes beside them — all
 * recorded-only like the M728 counters. Held-clock / composite evidence (M808,
 * M737/M763 + M715): the gate block also copies `heldTicks` / `heldMsLast` /
 * `heldMsTotal` and the opt-in held-clock fields (`holdClock` / `clockHeld` /
 * `heldElapsedMs` / `heldMs`), and the frames split copies `compositeCalls` /
 * `compositeBackdropRuns` / `loopTicks` — all recorded-only, junk stays `null`.
 * Segmented-snapshot evidence (M1426): the frames split also copies
 * `compositeSnapshotCalls` / `compositeSnapshotBackdropRuns` from
 * `diagnostics.frames`, and a bounded `backdropGates` summary (six primitive
 * fields: `hasCompositeSnapshotFn` / `compositeHookSnapshotCallCount` /
 * `compositeHookSnapshotResultType` / `compositeHookCallCount` /
 * `lastSplitReason` / `fullPlanBackdropBlursLen`) rides beside them — absent
 * on pre-M1206 boots stays `null`, junk stays `null`, never fabricated.
 * Assembly evidence
 * (M728, M696 root-cause #1): `assembly` carries the runtime snapshot's `lastFrame` counters
 * (`instanceCount` / `drawCalls` / `textureUploads`, normally under
 * `diagnostics.assembly.diagnostics.lastFrame` or `diagnostics.assembly.stats.lastFrame`) plus
 * `drawnBoxes` / `drawnTextRuns` / `drawnGlyphs`, so `instanceCount=0` on a pass is visible
 * instead of reading as healthy. `layout` / `documentSync` carry their stats counters
 * (`boxes` / `pairedNodes` / `syncedRecords` / `styleRecords`) for the same reason. Audio
 * evidence (M812, M736-B3 follow-up): `audio` carries the boot's WebAudio-shim counters
 * (`enabled` / `installed` / `disposed` / `contextCount` / `nodeCount` / `bufferCount` /
 * `edgeCount`), or `null` when the boot omits them. Held-clock evidence (M812, M763/M737):
 * `clockHold` carries `{ holdClock, clockHeld, heldElapsedMs, heldMs, heldTicks,
 * heldMsLast, heldMsTotal, holdOffsetMs }` — the gate flags/counters from
 * `imageResources.gate` plus the boot clock's `holdOffsetMs`. M763 boots always publish
 * the gate and the clock, so `clockHold` is only populated when hold was enabled or ever
 * active (`holdClock === true`, `clockHeld === true`, any held/offset counter > 0);
 * default-off M763 runs and pre-M763 boots both read `null` here, while the raw gate
 * fields still ride inside `imageResources.gate`. All shaped
 * fields are recorded-only (never fail the report by themselves, M622/M713 precedent); missing
 * or junk values stay `null`, never fabricated.
 */
function finiteOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

// M938: bounded game-age shaping for the diagnostics summary. The age is
// recorded-only (never fails the report by itself); junk/absent stays null.
function gameAgeOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

// Real measured timings (recorded-only, never gates): a value survives only
// when it is a finite, non-negative number the boot actually measured. Junk,
// negatives, NaN/Infinity and absent values stay `null` — never fabricated 0.
function measuredMsOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

function firstMeasuredMs(...values) {
  for (const v of values) {
    const n = measuredMsOrNull(v);
    if (n !== null) return n;
  }
  return null;
}

/**
 * Shape the measured last-frame timings for the report. Sources (first
 * finite >= 0 wins, in order): the flat `diagnostics.lastFrame` the boot
 * publishes (`frameMs` / `layoutMs` / `buildMs` / `uploadMs` / `drawMs` /
 * `planMs` / `backdropMs` — runtime measures these around real phases and
 * leaves unmeasured phases `null`), the boot `diagnostics.timing` summary
 * mirror, the nested `lastFrame.timing` mirror, then the assembly
 * `diagnostics`/`stats` `lastFrame` mirrors. `glUploadMs` is the GL upload
 * phase (`uploadMs`); `planMs`/`backdropMs` have no dedicated boot phase
 * timer today (the runtime folds plan-build+pack into `buildMs` and runs
 * backdrop work inside the draw segment), so they read those fields when a
 * boot publishes them and otherwise stay honest `null` beside the retained
 * `buildMs` trace. `layoutRan` distinguishes a measured `layoutMs: 0` on an
 * idle frame from an unmeasured `null` (boot publishes both faithfully).
 * Recorded-only: never fails the report by itself.
 */
export function shapeTimingsSummary(sample, captured = {}) {
  const s = isObjectLike(sample) ? sample : {};
  // M16: a captureFn / partial may carry the runner wall span on the captured
  // envelope instead of the sample (e.g. timeout partials); fall back to it
  // when the sample itself has none.
  const capturedWall = isObjectLike(captured) && typeof captured.wallToSettled === 'number'
    && Number.isFinite(captured.wallToSettled) && captured.wallToSettled >= 0
    ? captured.wallToSettled
    : null;
  const diag = isObjectLike(s.diagnostics) ? s.diagnostics : null;
  const lastFrame = diag && isObjectLike(diag.lastFrame) ? diag.lastFrame : null;
  const timing = diag && isObjectLike(diag.timing) ? diag.timing : null;
  const nestedTiming = lastFrame && isObjectLike(lastFrame.timing) ? lastFrame.timing : null;
  const assembly = diag && isObjectLike(diag.assembly) ? diag.assembly : null;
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
    frameMs: firstMeasuredMs(...read('frameMs')),
    layoutMs: firstMeasuredMs(...read('layoutMs')),
    layoutRan: layoutRanValue === undefined ? null : layoutRanValue,
    planMs: firstMeasuredMs(...read('planMs')),
    buildMs: firstMeasuredMs(...read('buildMs')),
    glUploadMs: firstMeasuredMs(...read('glUploadMs'), ...read('uploadMs')),
    uploadMs: firstMeasuredMs(...read('uploadMs'), ...read('glUploadMs')),
    drawMs: firstMeasuredMs(...read('drawMs')),
    backdropMs: firstMeasuredMs(...read('backdropMs')),
    // Runner-side wall span (navigation -> screenshot bytes in hand),
    // measured in captureSampleInChrome and attached to the sample poll;
    // absent on captureFn-injected / pre-timing runs stays null.
    wallToSettled: measuredMsOrNull(s.wallToSettled) ?? capturedWall,
  };
}

// M812 round-2 (review P2-2): the boot audio surface is boolean-or-plain-object
// (`options.audio` / `options.installAudio` in air-web-boot; anything else is
// refused there). Report shaping mirrors that contract: only a boolean or a
// non-array plain object survives verbatim, everything else becomes `null`.
function isPlainAudioValue(v) {
  return typeof v === 'boolean'
    || (v !== null && typeof v === 'object' && !Array.isArray(v));
}

function shapedAudioValue(v) {
  return isPlainAudioValue(v) ? v : null;
}

// M728: bounded counter shaping for the media/assembly/layout evidence blocks. Only finite
// numbers, booleans and short strings survive. M766 adds the per-source lists, lastError
// strings and resourceMap/baseUrl blocks below, each bounded the same way (never verbatim).
const COUNT_BLOCK_BOOL_FIELDS = new Set([
  'timedOut', 'renderPlanSupported', 'cached', 'scanPending',
  // M808: M737/M763 held-clock booleans on the gate block.
  'holdClock', 'clockHeld',
]);

function shapeCountBlock(src, fields) {
  if (!isObjectLike(src) || Array.isArray(src)) return null;
  const out = {};
  for (const field of fields) {
    const v = src[field];
    // Field kind is fixed by the boot contract: the boolean fields above are
    // booleans, everything else in these blocks is a finite counter. Reading
    // a number field as a string (or vice versa) is junk evidence and stays
    // null.
    if (COUNT_BLOCK_BOOL_FIELDS.has(field)) {
      out[field] = typeof v === 'boolean' ? v : null;
    } else if (typeof v === 'number') {
      out[field] = finiteOrNull(v);
    } else {
      out[field] = null;
    }
  }
  return out;
}

const IMAGE_RESOURCES_FIELDS = {
  // M766: `pendingSince` joins the gate counters (raw boot ms timestamp; null when idle).
  // M808/M812: M737 held-clock counters (`heldTicks`/`heldMsLast`/`heldMsTotal`) and the
  // M763 opt-in held clock (`holdClock`/`clockHeld` booleans + `heldElapsedMs`/
  // `heldMs`) join them — previously dropped, so a media-gate hold absorbing the
  // game's frame delta (M715) was invisible in a standard sample report.
  gate: ['timeoutMs', 'pendingSince', 'elapsedMs', 'timedOut', 'oldestPendingAgeMs', 'timeouts', 'failOpenFrames', 'heldTicks', 'heldMsLast', 'heldMsTotal', 'holdClock', 'clockHeld', 'heldElapsedMs', 'heldMs'],
  docImages: ['loadCalls', 'decoded', 'failed', 'pending', 'fetchCalls', 'decodeCalls', 'dataUrlCalls'],
  svg: ['entries', 'pending', 'ready', 'error', 'decodeInFlight', 'decodedTotal', 'failedTotal', 'renderPlanSupported'],
  textures: ['uploaded', 'failed', 'pages', 'poolFree', 'poolRetired', 'reused', 'highWater'],
  resourceMap: ['size', 'syncedSvg', 'syncedDoc', 'aliasedDoc', 'replaced', 'removed'],
  baseUrl: ['cached', 'resolves', 'liveDocImages', 'scanPending'],
};

// M766 (M760 #4): bounded per-source / error shaping for the media snapshot. The boot
// publishes `docImages.pendingSources` (`{id, src, url, startedAt, ageMs}`) and
// `svg.pendingSources` (`{key, startedAt, ageMs}`) so a hung load is attributable to a
// concrete source without a raw-diagnostics probe; `svg.lastError` / `textures.lastError`
// are the boot's last-error strings (or null when clear). Only the first 5 entries and
// short string fields survive; the full list length is kept in `...Total` so truncation
// is visible. A missing/non-array list stays null (never fabricated from the counter).
const PENDING_SOURCES_CAP = 5;
const PENDING_SOURCE_URL_CAP = 240;
const LAST_ERROR_CAP = 240;

function boundedStringOrNull(v, cap) {
  return typeof v === 'string' ? v.slice(0, cap) : null;
}

function shapeDocPendingSources(list) {
  if (!Array.isArray(list)) return null;
  return list.slice(0, PENDING_SOURCES_CAP).map((entry) => {
    if (!isObjectLike(entry)) return null;
    return {
      id: typeof entry.id === 'string' || typeof entry.id === 'number' ? entry.id : null,
      src: boundedStringOrNull(entry.src, PENDING_SOURCE_URL_CAP),
      url: boundedStringOrNull(entry.url, PENDING_SOURCE_URL_CAP),
      startedAt: finiteOrNull(entry.startedAt),
      ageMs: finiteOrNull(entry.ageMs),
    };
  }).filter((entry) => entry !== null);
}

function shapeSvgPendingSources(list) {
  if (!Array.isArray(list)) return null;
  return list.slice(0, PENDING_SOURCES_CAP).map((entry) => {
    if (!isObjectLike(entry)) return null;
    return {
      key: boundedStringOrNull(entry.key, PENDING_SOURCE_URL_CAP),
      startedAt: finiteOrNull(entry.startedAt),
      ageMs: finiteOrNull(entry.ageMs),
    };
  }).filter((entry) => entry !== null);
}

function shapeLastError(v) {
  if (typeof v === 'string') return v.slice(0, LAST_ERROR_CAP);
  if (v === null || v === undefined) return null;
  if (isObjectLike(v)) {
    const message = typeof v.message === 'string' && v.message.length > 0 ? v.message : null;
    const code = typeof v.code === 'string' && v.code.length > 0 ? v.code : null;
    const text = message && code ? `${code}: ${message}` : (message || code);
    // Junk/empty error objects stay null rather than fabricating '[object Object]'.
    return text ? text.slice(0, LAST_ERROR_CAP) : null;
  }
  return null;
}

function shapeImageResourcesSummary(imageResources) {
  if (!isObjectLike(imageResources)) return null;
  const out = {
    state: typeof imageResources.state === 'string' ? imageResources.state.slice(0, 64) : null,
    pending: finiteOrNull(imageResources.pending),
    gatedFrames: finiteOrNull(imageResources.gatedFrames),
  };
  for (const [section, fields] of Object.entries(IMAGE_RESOURCES_FIELDS)) {
    const src = imageResources[section];
    const shaped = shapeCountBlock(src, fields);
    if (section === 'baseUrl') {
      out.baseUrl = shaped
        ? { url: boundedStringOrNull(src.url, PENDING_SOURCE_URL_CAP), ...shaped }
        : null;
    } else if (section === 'docImages') {
      out.docImages = shaped
        ? {
          ...shaped,
          pendingSources: shapeDocPendingSources(src.pendingSources),
          pendingSourcesTotal: Array.isArray(src.pendingSources) ? src.pendingSources.length : null,
        }
        : null;
    } else if (section === 'svg') {
      out.svg = shaped
        ? {
          ...shaped,
          lastError: shapeLastError(src.lastError),
          pendingSources: shapeSvgPendingSources(src.pendingSources),
          pendingSourcesTotal: Array.isArray(src.pendingSources) ? src.pendingSources.length : null,
        }
        : null;
    } else if (section === 'textures') {
      out.textures = shaped ? { ...shaped, lastError: shapeLastError(src.lastError) } : null;
    } else {
      out[section] = shaped;
    }
  }
  return out;
}

/**
 * Shape the live stage backing evidence (M738): the boot-time `screenCanvas`
 * snapshot (`diagnostics.screenCanvas.width/height`, `round(viewport × dpr)`;
 * the AIR host canvas at boot size), the zero-DOM probe's current stage canvas
 * backing (`zeroDom.stageBacking`, read at refresh time; `#stage` when a
 * game-owned renderer canvas exists, else `#air-canvas`, else the largest
 * visible canvas since M738 round 2), and the screenshot settle poll's last
 * read (`captured.stageBacking`, the size the PNG was taken at, with the
 * `canvasId` it observed). All recorded-only; absent/junk values stay null,
 * never fabricated, and a mismatch between the boot snapshot and the live
 * backing is visible instead of silently absorbed by a later CDP downscale.
 * Comparing `boot*` (host canvas) against `live*`/`settle*` (game stage
 * canvas) shows a resize whenever the game renderer diverges from boot size.
 */
function shapeStageSummary(diag, sampleZeroDom, capturedStageBacking) {
  const boot = diag && isObjectLike(diag.screenCanvas) ? diag.screenCanvas : null;
  const probe = sampleZeroDom && isObjectLike(sampleZeroDom.stageBacking) ? sampleZeroDom.stageBacking : null;
  const settle = isObjectLike(capturedStageBacking) ? capturedStageBacking : null;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
  const bootW = boot ? num(boot.width) : null;
  const bootH = boot ? num(boot.height) : null;
  const live = probe
    ? {
      width: num(probe.width),
      height: num(probe.height),
      clientWidth: num(probe.clientWidth),
      clientHeight: num(probe.clientHeight),
      canvasId: typeof probe.canvasId === 'string' && probe.canvasId.length > 0 ? probe.canvasId : null,
    }
    : null;
  const liveW = live ? live.width : null;
  const liveH = live ? live.height : null;
  const settleBacking = settle
    ? {
      width: num(settle.width),
      height: num(settle.height),
      canvasId: typeof settle.canvasId === 'string' && settle.canvasId.length > 0 ? settle.canvasId : null,
    }
    : null;
  const resizedAfterBoot = bootW !== null && liveW !== null && bootH !== null && liveH !== null
    ? (bootW !== liveW || bootH !== liveH)
    : null;
  return {
    bootWidth: bootW,
    bootHeight: bootH,
    bootDpr: boot ? num(boot.dpr) : null,
    liveWidth: liveW,
    liveHeight: liveH,
    liveClientWidth: live ? live.clientWidth : null,
    liveClientHeight: live ? live.clientHeight : null,
    liveCanvasId: live ? live.canvasId : null,
    settleWidth: settleBacking ? settleBacking.width : null,
    settleHeight: settleBacking ? settleBacking.height : null,
    settleCanvasId: settleBacking ? settleBacking.canvasId : null,
    resizedAfterBoot,
  };
}

function shapeAssemblySummary(assembly) {
  if (!isObjectLike(assembly)) return null;
  const asmDiag = isObjectLike(assembly.diagnostics) ? assembly.diagnostics : null;
  const asmStats = isObjectLike(assembly.stats) ? assembly.stats : null;
  const asmLastFrame = (asmDiag && isObjectLike(asmDiag.lastFrame) ? asmDiag.lastFrame : null)
    || (asmStats && isObjectLike(asmStats.lastFrame) ? asmStats.lastFrame : null);
  const lastInstanceCount = finiteOrNull(asmStats ? asmStats.lastInstanceCount : null);
  return {
    present: true,
    engine: asmDiag && typeof asmDiag.engine === 'string' ? asmDiag.engine.slice(0, 64) : null,
    frameCount: finiteOrNull(asmDiag ? asmDiag.frameCount : null),
    layoutCount: finiteOrNull(asmDiag ? asmDiag.layoutCount : null),
    drawnBoxes: finiteOrNull(asmDiag ? asmDiag.drawnBoxes : null),
    drawnTextRuns: finiteOrNull(asmDiag ? asmDiag.drawnTextRuns : null),
    drawnGlyphs: finiteOrNull(asmDiag ? asmDiag.drawnGlyphs : null),
    errorCount: finiteOrNull(asmDiag ? asmDiag.errorCount : null),
    // `instanceCount` comes from the runtime lastFrame (diagnostics first, stats fallback);
    // `lastInstanceCount` is the assembly stats twin — recorded separately, never merged.
    instanceCount: asmLastFrame ? finiteOrNull(asmLastFrame.instanceCount) : lastInstanceCount,
    lastInstanceCount,
    drawCalls: asmLastFrame ? finiteOrNull(asmLastFrame.drawCalls) : finiteOrNull(asmDiag ? asmDiag.drawCalls : null),
    textureUploads: asmLastFrame ? finiteOrNull(asmLastFrame.textureUploads) : null,
  };
}

// M812 (M736-B3): bounded shaping of the boot's WebAudio-shim counters
// (`diagnostics.audio`). Only booleans and finite counters survive; a missing
// or non-object block stays `null` (pre-shim boots / fake boots), never
// fabricated zeros. Recorded-only.
function shapeAudioSummary(audio) {
  if (!isObjectLike(audio) || Array.isArray(audio)) return null;
  const bool = (v) => (typeof v === 'boolean' ? v : null);
  return {
    enabled: bool(audio.enabled),
    installed: bool(audio.installed),
    disposed: bool(audio.disposed),
    contextCount: finiteOrNull(audio.contextCount),
    nodeCount: finiteOrNull(audio.nodeCount),
    bufferCount: finiteOrNull(audio.bufferCount),
    edgeCount: finiteOrNull(audio.edgeCount),
  };
}

// M812 round-2 (review P2-1): bounded shaping of the held-clock episode. Gate
// flags/counters come from `imageResources.gate` (already trimmed by
// `shapeImageResourcesSummary`); `holdOffsetMs` comes from the boot clock's
// stats (`diagnostics.clock.holdOffsetMs`). Real M763 boots always publish the
// gate (held.* always defined) and the clock (`holdOffsetMs` initialised 0), so
// "a source exists" cannot distinguish a default-off run from a pre-M763 boot:
// a run that requested hold but never held would read as zeros either way. The
// block is therefore populated only when there is evidence hold was enabled or
// ever active (`holdClock === true`, `clockHeld === true`, or any held/offset
// counter > 0); otherwise it stays `null` and the raw gate fields still ride
// inside `imageResources.gate`. Recorded-only.
function shapeClockHoldSummary(imageResources, clock) {
  const gate = imageResources && isObjectLike(imageResources.gate) ? imageResources.gate : null;
  const holdOffsetMs = clock && isObjectLike(clock) ? finiteOrNull(clock.holdOffsetMs) : null;
  const bool = (v) => (typeof v === 'boolean' ? v : null);
  const sum = {
    holdClock: gate ? bool(gate.holdClock) : null,
    clockHeld: gate ? bool(gate.clockHeld) : null,
    heldElapsedMs: gate ? finiteOrNull(gate.heldElapsedMs) : null,
    heldMs: gate ? finiteOrNull(gate.heldMs) : null,
    heldTicks: gate ? finiteOrNull(gate.heldTicks) : null,
    heldMsLast: gate ? finiteOrNull(gate.heldMsLast) : null,
    heldMsTotal: gate ? finiteOrNull(gate.heldMsTotal) : null,
    holdOffsetMs,
  };
  const everActive = sum.holdClock === true
    || sum.clockHeld === true
    || (sum.heldElapsedMs || 0) > 0
    || (sum.heldMs || 0) > 0
    || (sum.heldTicks || 0) > 0
    || (sum.heldMsLast || 0) > 0
    || (sum.heldMsTotal || 0) > 0
    || (sum.holdOffsetMs || 0) > 0;
  return everActive ? sum : null;
}

// M1426: bounded backdrop-gate evidence for the shaped report. The boot
// publishes a fixed set of primitive fields on `diagnostics.backdropGates`
// (M1206 exact-key pin); only these six survive shaping — booleans / finite
// numbers / short strings only, everything else (arrays, functions, nested
// objects, errors) is dropped. Absent/junk source stays `null`.
function shapeBackdropGatesSummary(gates) {
  if (!isObjectLike(gates) || Array.isArray(gates)) return null;
  return {
    hasCompositeSnapshotFn: typeof gates.hasCompositeSnapshotFn === 'boolean' ? gates.hasCompositeSnapshotFn : null,
    compositeHookSnapshotCallCount: finiteOrNull(gates.compositeHookSnapshotCallCount),
    compositeHookSnapshotResultType: boundedStringOrNull(gates.compositeHookSnapshotResultType, 32),
    compositeHookCallCount: finiteOrNull(gates.compositeHookCallCount),
    lastSplitReason: boundedStringOrNull(gates.lastSplitReason, 32),
    fullPlanBackdropBlursLen: finiteOrNull(gates.fullPlanBackdropBlursLen),
  };
}

export function shapeDiagnosticsSummary(sample, captured = {}) {
  const s = isObjectLike(sample) ? sample : {};
  const diag = isObjectLike(s.diagnostics) ? s.diagnostics : null;
  const frames = diag && isObjectLike(diag.frames) ? diag.frames : null;
  const lastFrame = diag && isObjectLike(diag.lastFrame) ? diag.lastFrame : null;
  const frameQueue = diag && isObjectLike(diag.frameQueue) ? diag.frameQueue : null;
  const scripts = diag && isObjectLike(diag.scripts) ? diag.scripts : null;
  const runtimeErrors = Array.isArray(s.runtimeErrors) ? s.runtimeErrors : [];
  const frameCount = typeof s.frameCount === 'number' && Number.isFinite(s.frameCount)
    ? s.frameCount
    : (frames && typeof frames.renderedFrames === 'number' ? frames.renderedFrames : null);
  // M812 round-2 (review nit): shape the media snapshot once — the clock-hold
  // shaper reads the same trimmed gate instead of re-shaping a second copy.
  const shapedImageResources = diag ? shapeImageResourcesSummary(diag.imageResources) : null;
  return {
    present: diag !== null,
    version: diag && typeof diag.version === 'string' ? diag.version : null,
    state: diag && typeof diag.state === 'string' ? diag.state : null,
    mode: typeof s.mode === 'string' ? s.mode : (diag && typeof diag.mode === 'string' ? diag.mode : null),
    frameCount,
    runtimeErrorCount: typeof s.runtimeErrorCount === 'number' && Number.isFinite(s.runtimeErrorCount)
      ? Math.max(s.runtimeErrorCount, runtimeErrors.length)
      : runtimeErrors.length,
    webhostErrorCount: typeof s.webhostErrorCount === 'number' && Number.isFinite(s.webhostErrorCount)
      ? s.webhostErrorCount
      : null,
    renderedFrames: frames && typeof frames.renderedFrames === 'number' && Number.isFinite(frames.renderedFrames) ? frames.renderedFrames : null,
    renderCalls: frames && typeof frames.renderCalls === 'number' && Number.isFinite(frames.renderCalls) ? frames.renderCalls : null,
    uploadCalls: frames && typeof frames.uploadCalls === 'number' && Number.isFinite(frames.uploadCalls) ? frames.uploadCalls : null,
    uploadedFrames: frames && typeof frames.uploadedFrames === 'number' && Number.isFinite(frames.uploadedFrames) ? frames.uploadedFrames : null,
    presentCalls: frames && typeof frames.presentCalls === 'number' && Number.isFinite(frames.presentCalls) ? frames.presentCalls : null,
    presentedFrames: frames && typeof frames.presentedFrames === 'number' && Number.isFinite(frames.presentedFrames) ? frames.presentedFrames : null,
    sharedGlFrames: frames && typeof frames.sharedGlFrames === 'number' && Number.isFinite(frames.sharedGlFrames) ? frames.sharedGlFrames : null,
    sharedGlPresentedFrames: frames && typeof frames.sharedGlPresentedFrames === 'number' && Number.isFinite(frames.sharedGlPresentedFrames) ? frames.sharedGlPresentedFrames : null,
    presentSkipped: frames && typeof frames.presentSkipped === 'number' && Number.isFinite(frames.presentSkipped) ? frames.presentSkipped : null,
    presentErrors: frames && typeof frames.presentErrors === 'number' && Number.isFinite(frames.presentErrors) ? frames.presentErrors : null,
    // M808: composite present split (M737 default-pipeline forwards) + loop
    // ticks — recorded-only like the M622 present counters above; absent on
    // pre-M737 boots stays null, never fabricated.
    compositeCalls: frames && typeof frames.compositeCalls === 'number' && Number.isFinite(frames.compositeCalls) ? frames.compositeCalls : null,
    compositeBackdropRuns: frames && typeof frames.compositeBackdropRuns === 'number' && Number.isFinite(frames.compositeBackdropRuns) ? frames.compositeBackdropRuns : null,
    // M1426: segmented-snapshot split (pre-draw snapshot() path) — recorded-
    // only like the classic counters above; absent on pre-M1426 boots stays
    // null, never fabricated.
    compositeSnapshotCalls: frames && typeof frames.compositeSnapshotCalls === 'number' && Number.isFinite(frames.compositeSnapshotCalls) ? frames.compositeSnapshotCalls : null,
    compositeSnapshotBackdropRuns: frames && typeof frames.compositeSnapshotBackdropRuns === 'number' && Number.isFinite(frames.compositeSnapshotBackdropRuns) ? frames.compositeSnapshotBackdropRuns : null,
    loopTicks: frames && typeof frames.loopTicks === 'number' && Number.isFinite(frames.loopTicks) ? frames.loopTicks : null,
    mediaGatedFrames: frames && typeof frames.mediaGatedFrames === 'number' && Number.isFinite(frames.mediaGatedFrames) ? frames.mediaGatedFrames : null,
    pendingGameCallbacks: lastFrame && typeof lastFrame.pendingGameCallbacks === 'number' && Number.isFinite(lastFrame.pendingGameCallbacks)
      ? lastFrame.pendingGameCallbacks
      : (frameQueue && typeof frameQueue.pending === 'number' && Number.isFinite(frameQueue.pending) ? frameQueue.pending : null),
    scripts: scripts
      ? {
        executed: typeof scripts.executed === 'number' ? scripts.executed : null,
        failed: typeof scripts.failed === 'number' ? scripts.failed : null,
        skipped: typeof scripts.skipped === 'number' ? scripts.skipped : null,
      }
      : null,
    errorCount: diag && Array.isArray(diag.errors) ? diag.errors.length : null,
    errors: diag && Array.isArray(diag.errors)
      ? diag.errors.slice(0, 5).map((e) => {
        if (e && typeof e === 'object' && typeof e.message === 'string') return e.message;
        return String(e);
      })
      : null,
    baseUrl: diag && typeof diag.baseUrl === 'string' ? diag.baseUrl : (typeof s.baseUrl === 'string' ? s.baseUrl : null),
    viewport: diag && isObjectLike(diag.viewport) ? diag.viewport : null,
    // M728 evidence blocks (recorded-only, see shapeDiagnosticsSummary doc): media snapshot,
    // assembly lastFrame counters, layout/documentSync stats. Absent sources stay null.
    imageResources: shapedImageResources,
    stage: shapeStageSummary(diag, s.zeroDom, s.stageBacking),
    assembly: diag ? shapeAssemblySummary(diag.assembly) : null,
    layout: diag ? shapeCountBlock(diag.layout, ['captures', 'boxes', 'providerCalls', 'hits', 'runtimeHits', 'runtimeQueries', 'fallbackHits', 'rootFallback', 'misses', 'pairedNodes']) : null,
    documentSync: diag ? shapeCountBlock(diag.documentSync, ['pairedNodes', 'syncedRecords', 'styleRecords']) : null,
    // M812: WebAudio-shim counters + held-clock episode (recorded-only; see the
    // shapers above). Absent sources stay null, never fabricated.
    audio: diag ? shapeAudioSummary(diag.audio) : null,
    clockHold: diag ? shapeClockHoldSummary(shapedImageResources, diag.clock) : null,
    // M938: game-clock age evidence (recorded-only; absent on pre-M938
    // boots, never fabricated).
    minGameAgeMs: sanitizeMinGameAgeMs(s.minGameAgeMs),
    gameAgeMs: gameAgeOrNull(s.gameAgeMs),
    gameAgePumpedFrames: typeof s.gameAgePumpedFrames === 'number'
      && Number.isInteger(s.gameAgePumpedFrames) && s.gameAgePumpedFrames >= 0
      ? s.gameAgePumpedFrames
      : null,
    // M1426: bounded backdrop-gate summary from the raw diagnostics
    // (recorded-only; absent on pre-M1206 boots stays null).
    backdropGates: diag ? shapeBackdropGatesSummary(diag.backdropGates) : null,
    // Measured last-frame timings (recorded-only; see shapeTimingsSummary).
    // Fields are present on every summary: unmeasured phases read null.
    timings: shapeTimingsSummary(s, captured),
  };
}

/**
 * Build the deterministic sample report from captured evidence. Pure: no timestamps, no random
 * values. `captured`: `{ gameId, baseUrl, sample, probe, consoleMessages, pageErrors,
 * screenshotBytes, chromePath, chromeVersion, timedOut, runnerError }`.
 *
 * Fail-closed (M1412 strict hard gate): failed game scripts
 * (`diagnostics.scripts.failed > 0`), boot diagnostics errors
 * (`diagnostics.errors` non-empty), a `sample.error` while `ready === true`,
 * accumulated post-boot runtime errors (`sample.runtimeErrors` /
 * `runtimeErrorCount` / `webhostErrorCount`), CDP console/page errors, or
 * missing diagnostics all fail the report even if frames rendered. Additional
 * hard gates: non-empty `screenshot.errors` (capture/settle/frame-wait/CDP
 * timeouts and errors, including a canvas fallback rescue), a canvas-toDataURL
 * fallback rescue (`screenshot.fallback === true` / `via === 'canvas-toDataURL'`,
 * flagged by the `screenshot-fallback` failure even when no errors were
 * recorded), missing/empty screenshot bytes, `screenshot.settleStable === false`
 * (`null` tolerated only with no recorded errors), any requested scripted-steps
 * failure/timeout/assertion failure/checkpoint metrics gap (`report.stepsPass`
 * and `report.stepsTimedOut` mirror the strict verdict; `stepsPass === false` or
 * `stepsTimedOut === true` always fails), and — when golden pixel flags are
 * supplied — `pixel.pass !== true`. `report.pixel` is omitted when no golden
 * flags were supplied.
 */
function shapeFrozenTimelineEvidence(raw) {
  if (!isObjectLike(raw)) return null;
  const r = raw;
  const numOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    enabled: r.enabled === true,
    seedMs: numOrNull(r.seedMs),
    preStepsMinGameAgeMs: numOrNull(r.preStepsMinGameAgeMs),
    preStepsTargetVirtualMs: numOrNull(r.preStepsTargetVirtualMs),
    postStepsVirtualTarget: numOrNull(r.postStepsVirtualTarget),
    expectedTotalVirtualMs: numOrNull(r.expectedTotalVirtualMs),
    appliedStepPumpsMs: Array.isArray(r.appliedStepPumpsMs)
      ? r.appliedStepPumpsMs.slice(0, 500).map((v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0))
      : null,
    loopPaused: r.loopPaused === true,
    startVirtualMs: numOrNull(r.startVirtualMs),
    afterStepsVirtualMs: numOrNull(r.afterStepsVirtualMs),
    postStepsPumpedMs: numOrNull(r.postStepsPumpedMs),
    finalVirtualMs: numOrNull(r.finalVirtualMs),
    overshootMs: numOrNull(r.overshootMs),
    withinOneFrame: typeof r.withinOneFrame === 'boolean' ? r.withinOneFrame : null,
    present: isObjectLike(r.present)
      ? {
        ok: r.present.ok === true,
        virtualNowMs: numOrNull(r.present.virtualNowMs),
        rendered: typeof r.present.rendered === 'boolean' ? r.present.rendered : null,
        ...(typeof r.present.error === 'string' ? { error: r.present.error.slice(0, 200) } : {}),
      }
      : null,
    error: typeof r.error === 'string' ? r.error.slice(0, 300) : null,
  };
}

/**
 * M16: summarize a run's per-phase timings for hardware-window comparison.
 * `timings` is the shaped block from `diagnostics.timings` (or a raw
 * lastFrame-shaped object). Every phase is reported with an honest measured
 * flag: a finite >= 0 number is measured, everything else (absent, junk,
 * negative, NaN/Infinity, null) is null with `*Measured: false` -- never a
 * fabricated 0. Percentages are null unless both numerator and denominator
 * are measured and the denominator is > 0. Recorded-only; never gates.
 */
export function summarizePhaseTimings(timings) {
  const t = isObjectLike(timings) ? timings : {};
  const phase = (value) => {
    const ms = measuredMsOrNull(value);
    return { ms, measured: ms !== null };
  };
  const pct = (num, den) => {
    const n = measuredMsOrNull(num);
    const d = measuredMsOrNull(den);
    if (n === null || d === null || d <= 0) return null;
    const v = (n / d) * 100;
    return Number.isFinite(v) ? v : null;
  };
  const frameMs = measuredMsOrNull(t.frameMs);
  return {
    frameMs: phase(t.frameMs),
    layoutMs: phase(t.layoutMs),
    planMs: phase(t.planMs),
    buildMs: measuredMsOrNull(t.buildMs),
    glUploadMs: phase(measuredMsOrNull(t.glUploadMs) !== null ? t.glUploadMs : t.uploadMs),
    drawMs: phase(t.drawMs),
    backdropMs: phase(t.backdropMs),
    wallToSettledMs: phase(t.wallToSettled),
    layoutRan: typeof t.layoutRan === 'boolean' ? t.layoutRan : null,
    layoutShareOfFramePct: pct(t.layoutMs, frameMs),
    drawShareOfFramePct: pct(t.drawMs, frameMs),
    planShareOfFramePct: pct(t.planMs, frameMs),
    glUploadShareOfFramePct: pct(
      measuredMsOrNull(t.glUploadMs) !== null ? t.glUploadMs : t.uploadMs,
      frameMs,
    ),
    backdropShareOfFramePct: pct(t.backdropMs, frameMs),
  };
}

export function buildSampleReport(captured = {}, options = {}) {
  const cap = isObjectLike(captured) ? captured : {};
  const opts = isObjectLike(options) ? options : {};
  const reasons = [];
  const failures = [];

  const gameId = typeof cap.gameId === 'string' && cap.gameId ? cap.gameId : null;
  if (!gameId) {
    reasons.push('gameId missing (fail-closed)');
    failures.push('game-id');
  }

  const sample = isObjectLike(cap.sample) ? cap.sample : null;
  if (!sample) {
    reasons.push('window.__airSample missing (fail-closed)');
    failures.push('sample');
  } else if (sample.ready !== true) {
    const errText = sample.error && sample.error.message ? sample.error.message : 'not ready';
    reasons.push(`sample not ready: ${errText}`);
    failures.push('sample-ready');
  } else if (isObjectLike(sample.error)) {
    const errText = sample.error.message ? sample.error.message : JSON.stringify(sample.error);
    reasons.push(`sample.error present despite ready=true: ${String(errText).slice(0, 240)}`);
    failures.push('sample-error');
  }
  if (cap.timedOut === true) {
    reasons.push('runner timed out waiting for window.__airSample.ready (fail-closed)');
    failures.push('timeout');
  }
  if (typeof cap.runnerError === 'string' && cap.runnerError.length > 0) {
    reasons.push(`runner exception: ${cap.runnerError.slice(0, 300)}`);
    failures.push('runner-exception');
  }

  const diagnostics = shapeDiagnosticsSummary(sample, cap);
  const frameCount = diagnostics.frameCount;
  const minFrames = positiveInt(options.minFrames, DEFAULT_MIN_FRAMES);
  if (sample && sample.ready === true) {
    if (typeof frameCount !== 'number' || !Number.isFinite(frameCount)) {
      reasons.push('diagnostics.frameCount missing (fail-closed)');
      failures.push('frame-count');
    } else if (frameCount < minFrames) {
      reasons.push(`frameCount ${frameCount} below minimum ${minFrames}`);
      failures.push('frame-count');
    }
  }
  if (diagnostics.scripts && typeof diagnostics.scripts.failed === 'number' && diagnostics.scripts.failed > 0) {
    const executed = typeof diagnostics.scripts.executed === 'number' ? diagnostics.scripts.executed : 'unknown';
    reasons.push(`game script failures: ${diagnostics.scripts.failed} of ${executed} script(s) failed`);
    failures.push('script-errors');
  }
  if (typeof diagnostics.errorCount === 'number' && diagnostics.errorCount > 0) {
    const samples = Array.isArray(diagnostics.errors) ? diagnostics.errors.slice(0, 3).join(' | ') : '';
    reasons.push(`boot diagnostics errors: ${diagnostics.errorCount}${samples ? ` (${samples.slice(0, 300)})` : ''}`);
    failures.push('diagnostics-errors');
  }
  const runtimeErrorList = sample && Array.isArray(sample.runtimeErrors) ? sample.runtimeErrors : [];
  const runtimeErrorCount = sample && typeof sample.runtimeErrorCount === 'number' && Number.isFinite(sample.runtimeErrorCount)
    ? Math.max(sample.runtimeErrorCount, runtimeErrorList.length)
    : runtimeErrorList.length;
  const webhostErrorCount = sample && typeof sample.webhostErrorCount === 'number' && Number.isFinite(sample.webhostErrorCount)
    ? sample.webhostErrorCount
    : 0;
  if (runtimeErrorCount > 0 || webhostErrorCount > 0) {
    const total = Math.max(runtimeErrorCount, webhostErrorCount);
    const first = runtimeErrorList[0];
    const firstText = isObjectLike(first)
      ? `${typeof first.phase === 'string' && first.phase ? `${first.phase}: ` : ''}${first.message !== undefined ? String(first.message) : ''}`
      : (first !== undefined && first !== null ? String(first) : '');
    const detail = firstText
      ? ` (${firstText.slice(0, 300)})`
      : (webhostErrorCount > 0 ? ` (webhost reported ${webhostErrorCount} error(s))` : '');
    reasons.push(`post-boot runtime errors: ${total}${detail}`);
    failures.push('runtime-errors');
  }
  if (sample && sample.ready === true && diagnostics.present !== true) {
    reasons.push('boot diagnostics missing for ready sample (fail-closed)');
    failures.push('diagnostics');
  }

  const zeroDom = shapeZeroDomEvidence(cap.probe, sample ? sample.zeroDom : null);
  if (!zeroDom.pass) {
    reasons.push(...zeroDom.reasons.map((r) => `zero-dom: ${r}`));
    failures.push('zero-dom');
  }

  const consoleEvidence = shapeConsoleEvidence({
    consoleMessages: cap.consoleMessages,
    pageErrors: cap.pageErrors,
  });
  if (!consoleEvidence.pass) {
    if (consoleEvidence.consoleErrorCount > 0) reasons.push(`console errors reported: ${consoleEvidence.consoleErrorCount}`);
    if (consoleEvidence.pageErrorCount > 0) reasons.push(`uncaught page errors reported: ${consoleEvidence.pageErrorCount}`);
    for (const e of consoleEvidence.pageErrors.slice(0, 5)) reasons.push(`page-error: ${e.text.slice(0, 240)}`);
    failures.push('console');
  }

  const screenshotBytes = cap.screenshotBytes instanceof Uint8Array ? cap.screenshotBytes : null;
  const shotMeta = isObjectLike(cap.screenshot) ? cap.screenshot : {};
  const screenshotVia = typeof cap.screenshotVia === 'string'
    ? cap.screenshotVia
    : (typeof shotMeta.via === 'string' ? shotMeta.via : null);
  // M1512: the canvas-toDataURL rescue path is a hard-gate failure even when a
  // caller supplies a fallback capture with no recorded error strings; the
  // `fallback` flag is derived from any explicit flag or the capture `via`.
  const screenshotFallback = cap.screenshotFallback === true
    || shotMeta.fallback === true
    || screenshotVia === 'canvas-toDataURL';
  const attemptsRaw = Number(cap.screenshotAttempts !== undefined ? cap.screenshotAttempts : shotMeta.attempts);
  const screenshotAttempts = Number.isFinite(attemptsRaw) && attemptsRaw > 0 ? Math.trunc(attemptsRaw) : 0;
  const errorsSource = Array.isArray(cap.screenshotErrors)
    ? cap.screenshotErrors
    : (Array.isArray(shotMeta.errors) ? shotMeta.errors : []);
  const screenshotErrors = errorsSource.slice(0, 8).map((entry) => String(entry).slice(0, 240));
  const screenshotStageBacking = isObjectLike(cap.stageBacking)
    ? cap.stageBacking
    : (isObjectLike(shotMeta.stageBacking) ? shotMeta.stageBacking : null);
  const screenshotSettle = isObjectLike(cap.screenshotSettle)
    ? cap.screenshotSettle
    : (isObjectLike(shotMeta.settle) ? shotMeta.settle : null);
  const screenshot = screenshotBytes && screenshotBytes.byteLength > 0
    ? {
      present: true,
      byteLength: screenshotBytes.byteLength,
      via: screenshotVia,
      fallback: screenshotFallback,
      attempts: screenshotAttempts,
      errors: screenshotErrors,
      stageBacking: screenshotStageBacking
        ? {
          width: finiteOrNull(screenshotStageBacking.width),
          height: finiteOrNull(screenshotStageBacking.height),
          canvasId: typeof screenshotStageBacking.canvasId === 'string' && screenshotStageBacking.canvasId.length > 0
            ? screenshotStageBacking.canvasId
            : null,
        }
        : { width: null, height: null, canvasId: null },
      settleStable: screenshotSettle && typeof screenshotSettle.stable === 'boolean'
        ? screenshotSettle.stable
        : null,
      settlePolls: screenshotSettle && typeof screenshotSettle.polls === 'number' && Number.isFinite(screenshotSettle.polls)
        ? screenshotSettle.polls
        : null,
      settleMs: typeof shotMeta.settleMs === 'number' ? sanitizeSettleMs(shotMeta.settleMs) : null,
    }
    : {
      present: false,
      byteLength: 0,
      via: screenshotVia,
      fallback: screenshotFallback,
      attempts: screenshotAttempts,
      errors: screenshotErrors,
      stageBacking: screenshotStageBacking
        ? {
          width: finiteOrNull(screenshotStageBacking.width),
          height: finiteOrNull(screenshotStageBacking.height),
          canvasId: typeof screenshotStageBacking.canvasId === 'string' && screenshotStageBacking.canvasId.length > 0
            ? screenshotStageBacking.canvasId
            : null,
        }
        : { width: null, height: null, canvasId: null },
      settleStable: screenshotSettle && typeof screenshotSettle.stable === 'boolean'
        ? screenshotSettle.stable
        : null,
      settlePolls: screenshotSettle && typeof screenshotSettle.polls === 'number' && Number.isFinite(screenshotSettle.polls)
        ? screenshotSettle.polls
        : null,
      settleMs: typeof shotMeta.settleMs === 'number' ? sanitizeSettleMs(shotMeta.settleMs) : null,
    };
  if (!screenshot.present) {
    reasons.push('screenshot missing or empty (fail-closed)');
    failures.push('screenshot');
  }

  // M1412 strict hard gate: any screenshot capture / settle / frame-wait /
  // CDP timeout or error recorded on the screenshot evidence fails the report
  // even when bytes were returned (e.g. a canvas-toDataURL rescue after CDP
  // errors, or a settle timeout followed by a best-effort capture). An absent
  // settle (`settleStable === null`, no errors recorded) is tolerated for
  // legitimate non-stage canvas pages; `settleStable === false` always fails.
  if (screenshotErrors.length > 0) {
    reasons.push(`screenshot capture recorded errors: ${screenshotErrors.length} (${screenshotErrors[0].slice(0, 240)})`);
    failures.push('screenshot-errors');
  }
  if (screenshot.settleStable === false) {
    reasons.push('screenshot stage settle failed (settleStable=false)');
    failures.push('screenshot-settle');
  }
  if (screenshotFallback) {
    reasons.push(`screenshot captured via canvas-toDataURL fallback rescue (via=${JSON.stringify(screenshotVia)}); fallback captures never pass`);
    failures.push('screenshot-fallback');
  }

  const checkpoints = Array.isArray(cap.checkpoints) ? cap.checkpoints.map((c) => shapeCheckpoint(c)) : null;
  if (Array.isArray(checkpoints)) {
    const badMetrics = checkpoints.filter((cp) => !cp || !cp.metrics || cp.metrics.present !== true);
    if (badMetrics.length > 0) {
      reasons.push(`checkpoint metrics missing (metrics.present !== true): ${badMetrics.map((cp) => (cp && cp.name) || '?').join(', ').slice(0, 240)}`);
      failures.push('checkpoint-metrics');
    }
  }

  // M1412/M1512 strict steps gate: whenever steps were requested (count > 0,
  // a non-empty list, stepsTimedOut or an explicit stepsPass=false), stepsPass
  // must be true, steps.timedOut false, no step may have failed (including an
  // eval step whose JSON result is an object with ok:false — the assertion
  // result convention — or a step carrying a failing assertion verdict), and a
  // caller-reported stepsPass=false can never be overridden by a clean list.
  const stepsList = (() => {
    const src = Array.isArray(cap.steps) ? cap.steps : null;
    const count = typeof opts.stepsCount === 'number' && Number.isFinite(opts.stepsCount)
      ? Math.trunc(opts.stepsCount)
      : (typeof cap.stepsCount === 'number' && Number.isFinite(cap.stepsCount)
        ? Math.trunc(cap.stepsCount)
        : (src ? src.length : 0));
    const timedOut = cap.stepsTimedOut === true;
    if (src === null && count === 0 && !timedOut && cap.stepsPass !== false) return null;
    const list = (src || []).map((entry) => shapeStepResult(entry));
    const failedCount = list.filter((s) => stepHardGateFailure(s) !== null).length;
    const pass = count > 0 && list.length === count && !timedOut && failedCount === 0 && cap.stepsPass !== false;
    return { list, count, pass, timedOut };
  })();
  const stepsPass = stepsList === null
    ? null
    : ((stepsList.count === 0 && stepsList.list.length === 0)
      ? (stepsList.timedOut === true || cap.stepsPass === false ? false : null)
      : stepsList.pass);
  if (stepsList !== null && (stepsList.count > 0 || stepsList.list.length > 0 || stepsList.timedOut === true || cap.stepsPass === false)) {
    if (stepsList.timedOut === true) {
      reasons.push('scripted steps timed out (steps.timedOut=true)');
      failures.push('steps-timeout');
    }
    const failedSteps = stepsList.list.filter((s) => stepHardGateFailure(s) !== null);
    const countMismatch = stepsList.list.length !== stepsList.count || stepsList.count <= 0;
    if (stepsList.pass !== true || stepsPass === false || failedSteps.length > 0 || countMismatch) {
      const first = failedSteps[0] || null;
      const failDesc = first
        ? `step ${first.index} (${first.type}) ${stepHardGateFailure(first)}${first.error ? `: ${first.error}` : ''}`
        : (countMismatch
          ? (stepsList.count <= 0 && stepsList.list.length === 0
            ? (stepsList.timedOut === true ? 'steps timed out with no step records' : 'stepsPass=false reported with no step records')
            : `recorded ${stepsList.list.length} of ${stepsList.count} requested step(s)`)
          : 'stepsPass !== true');
      reasons.push(`scripted steps failed: ${failedSteps.length || 1} failing (${String(failDesc).slice(0, 240)})`);
      failures.push('steps-failed');
    }
  }

  // M1412 golden pixel gate: only active when --checkpoint-golden / --golden
  // were supplied; omitted (null) for non-golden diagnostic runs.
  const pixelGate = evaluateSamplePixelGate({
    checkpoints,
    checkpointGoldens: opts.checkpointGoldens !== undefined ? opts.checkpointGoldens : cap.checkpointGoldens,
    goldenPath: opts.goldenPath !== undefined
      ? opts.goldenPath
      : (opts.golden !== undefined ? opts.golden : cap.goldenPath),
    screenshotBytes,
    screenshotPath: typeof opts.screenshotPath === 'string' ? opts.screenshotPath : null,
    outDir: typeof opts.outDir === 'string' ? opts.outDir : (typeof cap.outDir === 'string' ? cap.outDir : null),
    tolerance: opts.pixelTol !== undefined
      ? opts.pixelTol
      : (opts.pixelTolerance !== undefined ? opts.pixelTolerance : cap.pixelTol),
  });
  if (pixelGate && pixelGate.pass !== true) {
    const failedEntries = [...pixelGate.checkpoints, ...(pixelGate.final ? [pixelGate.final] : [])]
      .filter((e) => e && e.pass !== true);
    const entryDetails = failedEntries.map((e) => {
      const label = e.name === null || e.name === undefined ? 'checkpoint' : e.name;
      if (e.missing === true) return `${label}: missing`;
      if (e.error) return `${label}: ${e.error}`;
      return `${label}: diffRatioPct ${e.diffRatioPct}% > tolerance ${pixelGate.tolerance}%`;
    }).slice(0, 4).join('; ');
    const topErrors = Array.isArray(pixelGate.errors) && pixelGate.errors.length > 0 ? pixelGate.errors.join('; ') : '';
    const detail = [entryDetails, topErrors].filter(Boolean).join('; ') || 'pixel gate failed';
    reasons.push(`pixel gate failed (tolerance ${pixelGate.tolerance}%): ${detail.slice(0, 400)}`);
    failures.push('pixel');
  }

  const pass = reasons.length === 0 && failures.length === 0;
  // M812 round-2 (review P2-2/P2-3): `runnerConfig` is the *effective* config,
  // not the bare CLI request. Page-reported values win when the sample carries
  // them (the runner page / browser-boot resolve page-side opt-outs the CLI
  // never saw); CLI `options` fill in only what the page did not publish. All
  // audio values pass the boolean-or-plain-object gate, so junk never lands in
  // the report verbatim.
  //   - audio: sample.audioRequested (resolved boolean) when published, else a
  //     validated `bootOptions.audio`, else a validated `opts.audio`, else the
  //     runner default `true` (M736-B3 installs the shim).
  //   - hold-clock: `bootOptions.holdClockWhileMediaGated` when a boolean,
  //     else `opts.holdClockWhileMediaGated === true`, else `false` (boot default).
  const sampleAudioRequested = sample && typeof sample.audioRequested === 'boolean'
    ? sample.audioRequested
    : null;
  const sampleBootOptions = sample && isObjectLike(sample.bootOptions) ? sample.bootOptions : null;
  const sampleBootAudio = sampleBootOptions && 'audio' in sampleBootOptions
    ? shapedAudioValue(sampleBootOptions.audio)
    : null;
  const effectiveAudio = sampleAudioRequested !== null
    ? sampleAudioRequested
    : (sampleBootAudio !== null
      ? sampleBootAudio
      : (opts.audio === undefined || opts.audio === null ? true : shapedAudioValue(opts.audio)));
  const sampleHoldClock = sampleBootOptions && typeof sampleBootOptions.holdClockWhileMediaGated === 'boolean'
    ? sampleBootOptions.holdClockWhileMediaGated
    : null;
  const effectiveHoldClock = sampleHoldClock !== null
    ? sampleHoldClock
    : opts.holdClockWhileMediaGated === true;
  // M816 (M796 gaps #4/#5): effective embedded presentation + frozen-clock
  // seed — page-reported values win over the CLI request (same round-2
  // doctrine as the audio/hold-clock derivation above). Embedded defaults to
  // `true` (the runner-page default); the frozen seed stays `null` (live
  // clock) unless a sanitised value was actually published/requested.
  const sampleEmbedded = sample && typeof sample.embedded === 'boolean' ? sample.embedded : null;
  const effectiveEmbedded = sampleEmbedded !== null
    ? sampleEmbedded
    : !(opts.embedded === false || opts.standalone === true);
  const sampleFrozenClockMs = sample && typeof sample.frozenClockMs === 'number'
    ? sanitizeFrozenClockMs(sample.frozenClockMs)
    : null;
  const effectiveFrozenClockMs = sampleFrozenClockMs !== null
    ? sampleFrozenClockMs
    : sanitizeFrozenClockMs(opts.frozenClockMs);
  // M938: effective game-age gate + wall settle (page-reported values win
  // over the CLI request, same doctrine). `minGameAgeMs` records 0 for the
  // legacy default when no source published one; `settleMs` falls back to
  // 0 (no sleep) — junk at every layer sanitises out, never a wait.
  const sampleMinGameAgeMs = sample && typeof sample.minGameAgeMs === 'number'
    ? sanitizeMinGameAgeMs(sample.minGameAgeMs)
    : null;
  const requestedPreStepsMinGameAgeMs = sanitizeMinGameAgeMs(opts.preStepsMinGameAgeMs);
  const effectiveMinGameAgeMs = sampleMinGameAgeMs !== null
    ? sampleMinGameAgeMs
    : (requestedPreStepsMinGameAgeMs ?? sanitizeMinGameAgeMs(opts.minGameAgeMs) ?? DEFAULT_MIN_GAME_AGE_MS);
  const requestedPostStepsVirtualTarget = sanitizePostStepsVirtualTarget(opts.postStepsVirtualTarget);
  const sampleSettleMs = sample && typeof sample.settleMs === 'number'
    ? sanitizeSettleMs(sample.settleMs)
    : null;
  const capturedSettleMs = typeof cap.settleMs === 'number' ? sanitizeSettleMs(cap.settleMs) : null;
  const screenshotSettleMs = typeof shotMeta.settleMs === 'number'
    ? sanitizeSettleMs(shotMeta.settleMs)
    : null;
  const effectiveSettleMs = sampleSettleMs ?? capturedSettleMs ?? screenshotSettleMs
    ?? (sanitizeSettleMs(opts.settleMs) ?? DEFAULT_SETTLE_MS);
  return {
    schema: SAMPLE_REPORT_SCHEMA,
    pass,
    ok: pass,
    gameId,
    baseUrl: typeof cap.baseUrl === 'string' ? cap.baseUrl : null,
    windowValid: false,
    perfClaim: false,
    evidenceLayers: ['L1-local-headless-chrome-functional', 'non-perf-window', 'windowValid=false'],
    runnerConfig: {
      width: positiveInt(opts.width, DEFAULT_RUNNER_VIEWPORT.width),
      height: positiveInt(opts.height, DEFAULT_RUNNER_VIEWPORT.height),
      dpr: positiveNumber(opts.dpr, DEFAULT_RUNNER_VIEWPORT.dpr),
      minFrames,
      scriptErrors: opts.scriptErrors === 'record' ? 'record' : 'throw',
      pinRenderScale: typeof opts.pinRenderScale === 'number' && Number.isFinite(opts.pinRenderScale)
        ? PINNABLE_RENDER_SCALES.find((s) => Math.abs(s - opts.pinRenderScale) < 1e-9) ?? null
        : null,
      pinAutoQuality: typeof opts.pinAutoQuality === 'boolean' ? opts.pinAutoQuality : null,
      // M812 round-2: effective plumbing config (page-reported values win over
      // the CLI request — see the derivation above). Hold-clock stays an always-
      // boolean boot-default-mirroring flag; audio is boolean-or-plain-object
      // or `null` when every source was junk (never verbatim junk).
      holdClockWhileMediaGated: effectiveHoldClock,
      audio: effectiveAudio,
      // M816: effective determinism config (page-reported values win — see
      // the derivation above). `embedded` is always boolean; `frozenClockMs`
      // is the sanitised seed or `null` for the live clock.
      embedded: effectiveEmbedded,
      frozenClockMs: effectiveFrozenClockMs,
      minGameAgeMs: effectiveMinGameAgeMs,
      // M1485: recorded additively only when a frozen steps timeline was
      // requested (pre-steps readiness gate + absolute post-steps target).
      ...(requestedPreStepsMinGameAgeMs !== null ? { preStepsMinGameAgeMs: requestedPreStepsMinGameAgeMs } : {}),
      ...(requestedPostStepsVirtualTarget !== null ? { postStepsVirtualTarget: requestedPostStepsVirtualTarget } : {}),
      settleMs: effectiveSettleMs,
      // M904: effective per-CDP-call timeout that was (or would be) used for
      // this run — explicit --cdp-timeout-ms wins, otherwise scaled from the
      // overall boot budget (see resolveCdpTimeoutMs). The older hard
      // 10000ms cap is gone, so functional sampling under external Chrome
      // load no longer fails closed mid-poll on that value alone.
      cdpTimeoutMs: resolveCdpTimeoutMs(opts),
    },
    // M1412/M1512: strict steps evidence. `steps` records every executed step
    // (preset steps pre-navigation are pre-marked `ok:true` detail
    // 'seeded-before-navigation'); `stepsPass` is `true` only when steps were
    // requested and every step succeeded with no timeout — `null` when no
    // steps ran; `stepsTimedOut` mirrors `steps.timedOut` at the top level so
    // downstream gates can cross-check the self-report. `pass` above hard-gates
    // on stepsPass/stepsTimedOut whenever steps were requested.
    steps: stepsList,
    stepsPass,
    stepsTimedOut: stepsList === null ? false : stepsList.timedOut === true,
    checkpoints,
    // M1485: frozen-clock scripted-steps timeline evidence (additive; absent
    // when no frozen step pump ran). `finalVirtualMs` / `overshootMs` prove
    // the post-steps horizon landed on the original-equivalent target.
    ...(isObjectLike(cap.frozenTimeline) ? { frozenTimeline: shapeFrozenTimelineEvidence(cap.frozenTimeline) } : {}),
    // M1412: golden pixel gate evidence (omitted when no golden flags were
    // supplied; `report.pixel.pass === true` is required inside `pass` when
    // present).
    ...(pixelGate ? { pixel: pixelGate } : {}),
    qualityPin: sample && isObjectLike(sample.qualityPin)
      ? {
        renderScale: typeof sample.qualityPin.renderScale === 'number' && Number.isFinite(sample.qualityPin.renderScale)
          ? sample.qualityPin.renderScale
          : null,
        autoQuality: typeof sample.qualityPin.autoQuality === 'boolean' ? sample.qualityPin.autoQuality : null,
      }
      : { renderScale: null, autoQuality: null },
    // M812: what the in-page runner actually requested (from the CDP poll).
    // `audioRequested` is the resolved boolean (null when the page never
    // reached boot construction); `bootOptions` is the forwarded-flag record
    // (`{ holdClockWhileMediaGated }`, plus `audio` when explicitly set).
    audioRequested: sampleAudioRequested,
    // M816: the in-page resolved embedded presentation + frozen-clock seed
    // (null when the page never published them — pre-M816 boots).
    embedded: sampleEmbedded,
    frozenClockMs: sampleFrozenClockMs,
    // M938: the in-page resolved game-age gate + measured age + pumped
    // frozen ticks (null when the page never published them). `settleMs`
    // rides the effective wall settle used for this capture.
    minGameAgeMs: sampleMinGameAgeMs,
    gameAgeMs: diagnostics.gameAgeMs,
    gameAgePumpedFrames: diagnostics.gameAgePumpedFrames,
    settleMs: effectiveSettleMs,
    bootOptions: sampleBootOptions
      ? {
        holdClockWhileMediaGated: typeof sampleBootOptions.holdClockWhileMediaGated === 'boolean'
          ? sampleBootOptions.holdClockWhileMediaGated
          : null,
        // M812 round-2 (P2-2): same bounded validation as the poll parser.
        ...('audio' in sampleBootOptions ? { audio: shapedAudioValue(sampleBootOptions.audio) } : {}),
      }
      : null,
    chromePath: typeof cap.chromePath === 'string' ? cap.chromePath : null,
    chromeVersion: typeof cap.chromeVersion === 'string' ? cap.chromeVersion : null,
    diagnostics,
    runtimeErrors: {
      count: runtimeErrorCount,
      webhostErrorCount,
      errors: runtimeErrorList.slice(0, 10).map((e) => {
        if (isObjectLike(e)) {
          return {
            source: typeof e.source === 'string' ? e.source : null,
            phase: typeof e.phase === 'string' ? e.phase : null,
            message: e.message !== undefined ? String(e.message).slice(0, 400) : null,
          };
        }
        return { source: null, phase: null, message: String(e).slice(0, 400) };
      }),
    },
    sampleError: sample && isObjectLike(sample.error)
      ? { name: sample.error.name ?? null, code: sample.error.code ?? null, message: sample.error.message ?? null }
      : null,
    zeroDom: {
      pass: zeroDom.pass,
      probe: zeroDom.probe,
      reasons: zeroDom.reasons,
    },
    console: consoleEvidence,
    // Measured timings mirror (recorded-only; same object as
    // `diagnostics.timings`): `frameMs`/`layoutMs`/`drawMs`/`glUploadMs`
    // come from the boot's measured last frame, `planMs`/`backdropMs` are
    // honest null until a boot phase timer publishes them, and
    // `wallToSettled` is the runner's navigation->screenshot wall span.
    timings: diagnostics.timings,
    // M16 recorded-only phase summary (never gates; see summarizePhaseTimings).
    phaseTimings: summarizePhaseTimings(diagnostics.timings),
    screenshot,
    // M808: orphan-profile evidence (recorded-only; never fails the report —
    // a leftover temp profile is sweepable, not a sample failure). Absent on
    // captureFn-injected / pre-M808 flows stays the no-attempt null shape.
    profileCleanup: shapeProfileCleanupEvidence(
      isObjectLike(cap.profileCleanup) ? cap.profileCleanup : null,
      {
        keepProfile: cap.profileCleanupKept === true,
        ownsUserDataDir: cap.profileCleanupCallerOwned === true ? false : undefined,
        userDataDir: typeof cap.profileCleanupPath === 'string' ? cap.profileCleanupPath : null,
      },
    ),
    timedOut: cap.timedOut === true,
    failedChecks: [...new Set(failures)],
    reasons,
  };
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
 * Apply the runner device pixel ratio to Chrome CLI args: replaces any existing
 * `--force-device-scale-factor=` from `buildChromeArgs` (which hardcodes 1) with the requested
 * factor so the page `window.devicePixelRatio` and emulated viewport agree.
 */
export function applyDprToChromeArgs(args, dpr) {
  const factor = positiveNumber(dpr, 1);
  const out = [];
  for (const arg of Array.isArray(args) ? args : []) {
    if (typeof arg === 'string' && arg.startsWith('--force-device-scale-factor=')) continue;
    out.push(arg);
  }
  const flag = `--force-device-scale-factor=${factor}`;
  const windowIdx = out.findIndex((a) => typeof a === 'string' && a.startsWith('--window-size='));
  if (windowIdx !== -1) {
    out.splice(windowIdx + 1, 0, flag);
  } else {
    const positionalIdx = out.findIndex((a) => typeof a === 'string' && !a.startsWith('--'));
    if (positionalIdx !== -1) out.splice(positionalIdx, 0, flag);
    else out.push(flag);
  }
  return out;
}

/**
 * Shape the profile-cleanup evidence for the report (M808 orphan-chrome
 * follow-up). `removeDirWithRetry` (air-demo) reports `removed` from a final
 * `existsSync`, but every caller discarded it, so a profile that survived
 * cleanup (Chrome still holding handles past the kill window, AV scan on
 * Windows) was invisible. The shaped block keeps the bounded facts only:
 * whether cleanup was attempted, whether the directory is gone, whether the
 * profile was kept on purpose (`--keep-profile}`) or caller-owned, and the
 * removal result when the helper returned one. Junk/auto results stay
 * `null`/`false` — never fabricated.
 */
export function shapeProfileCleanupEvidence(cleanup, options = {}) {
  const opts = isObjectLike(options) ? options : {};
  const keptProfile = opts.keepProfile === true;
  const callerOwned = opts.ownsUserDataDir === false;
  if (keptProfile || callerOwned) {
    return {
      attempted: false,
      removed: null,
      keptProfile,
      callerOwned,
      path: typeof opts.userDataDir === 'string' && opts.userDataDir.length > 0 ? opts.userDataDir : null,
    };
  }
  const attempted = cleanup !== null && cleanup !== undefined;
  return {
    attempted,
    removed: attempted && isObjectLike(cleanup) && typeof cleanup.removed === 'boolean' ? cleanup.removed : null,
    keptProfile: false,
    callerOwned: false,
    path: typeof opts.userDataDir === 'string' && opts.userDataDir.length > 0 ? opts.userDataDir : null,
  };
}

/**
 * Remove one stale runner temp profile (M808 orphan sweep): only directories
 * named with the runner prefix directly under `tmpRoot` are touched, and
 * only when `isAlive(pid)` reports the recorded owner dead. `pid` comes from
 * an optional `air-sample-runner.pid` marker file the runner writes into its
 * fresh profile; profiles with no marker or a live owner are left alone
 * (concurrent runners share the temp root). Returns a bounded summary
 * `{ scanned, removed, skippedLive, skippedNoPid, errors }` — recorded-only,
 * never throws.
 */
export function sweepStaleRunnerProfiles(options = {}) {
  const opts = isObjectLike(options) ? options : {};
  const tmpRoot = typeof opts.tempRoot === 'string' && opts.tempRoot.length > 0 ? opts.tempRoot : os.tmpdir();
  const minAgeMs = Number.isFinite(opts.minAgeMs) && opts.minAgeMs >= 0 ? opts.minAgeMs : 0;
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const isAlive = typeof opts.isAlive === 'function'
    ? opts.isAlive
    : (pid) => {
      if (!Number.isInteger(pid) || pid <= 0) return false;
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return Boolean(err && err.code === 'EPERM');
      }
    };
  const removeDir = typeof opts.removeDirFn === 'function' ? opts.removeDirFn : removeDirWithRetry;
  const summary = { scanned: 0, removed: 0, skippedLive: 0, skippedNoPid: 0, errors: 0 };
  let entries = [];
  try {
    entries = fs.readdirSync(tmpRoot, { withFileTypes: true });
  } catch {
    return summary;
  }
  for (const entry of entries) {
    if (!entry || typeof entry.name !== 'string' || !entry.name.startsWith(RUNNER_TEMP_PREFIX)) continue;
    if (entry.isFile && typeof entry.isFile === 'function' && !entry.isDirectory()) continue;
    const dirPath = path.join(tmpRoot, entry.name);
    summary.scanned += 1;
    try {
      const stat = fs.statSync(dirPath);
      if (!stat.isDirectory()) continue;
      if (minAgeMs > 0 && now - stat.mtimeMs < minAgeMs) continue;
    } catch {
      summary.errors += 1;
      continue;
    }
    let pid = null;
    try {
      const raw = fs.readFileSync(path.join(dirPath, 'air-sample-runner.pid'), 'utf8').trim();
      const parsed = Number(raw);
      if (Number.isInteger(parsed) && parsed > 0) pid = parsed;
    } catch {
      pid = null;
    }
    if (pid === null) {
      summary.skippedNoPid += 1;
      continue;
    }
    let alive = false;
    try {
      alive = isAlive(pid) === true;
    } catch {
      alive = false;
    }
    if (alive) {
      summary.skippedLive += 1;
      continue;
    }
    try {
      const result = removeDir(dirPath);
      if (result && result.removed === true) summary.removed += 1;
      else summary.errors += 1;
    } catch {
      summary.errors += 1;
    }
  }
  return summary;
}

// M921: in-page dispatch helper. All scripted-step inputs travel through
// the boot's input bridge (`__airSampleBoot.inputBridge.handleInput`) which
// consumes HostInputEvent-shaped plain objects: `x`/`y` are logical CSS px
// (virtual document coordinates, no DPR scaling — see air-platform
// input-transform), `pointerType` defaults to 'mouse', `pointerId` to 1
// (touch 0). The bridge itself synthesises compat mousedown/mousemove/
// mouseup + click (+ dblclick/auxclick) from pointer events, so the runner
// dispatches ONLY pointer events through handleInput. The helper returns
// `{ ok, handled, error }` JSON — page exceptions degrade to ok:false,
// never a throw across the CDP boundary.
export const STEP_DISPATCH_EXPRESSION = [
  'JSON.stringify((() => {',
  '  const boot = window.__airSampleBoot || null;',
  '  const bridge = boot && boot.inputBridge ? boot.inputBridge : null;',
  '  if (!bridge || typeof bridge.handleInput !== "function") {',
  '    return { ok: false, error: "input bridge unavailable (boot.inputBridge.handleInput missing)" };',
  '  }',
  '  try {',
  '    const handled = bridge.handleInput(window.__airSampleStepEvent);',
  '    return { ok: true, handled: handled === true };',
  '  } catch (e) {',
  '    return { ok: false, error: String(e && e.message ? e.message : e) };',
  '  }',
  '})())',
].join('\n');

// M921: selector centre probe. Query runs in the VIRTUAL document
// (`__airSampleBoot.window.document`, falling back to its `webhost.document`
// then the global `window.document`); the centre comes from
// getBoundingClientRect with a clientWidth/clientHeight fallback. Zero-size
// boxes refuse (never click at a fabricated 0,0).
export const STEP_SELECTOR_EXPRESSION = [
  'JSON.stringify((() => {',
  '  const boot = window.__airSampleBoot || null;',
  '  let doc = null;',
  '  const vwin = boot && boot.window && typeof boot.window === "object" ? boot.window : null;',
  '  if (vwin && vwin.document && typeof vwin.document.querySelector === "function") doc = vwin.document;',
  '  if (!doc && boot && boot.webhost && boot.webhost.document && typeof boot.webhost.document.querySelector === "function") doc = boot.webhost.document;',
  '  if (!doc && boot && boot.webhost && boot.webhost.window && boot.webhost.window.document && typeof boot.webhost.window.document.querySelector === "function") doc = boot.webhost.window.document;',
  '  if (!doc && window.document && typeof window.document.querySelector === "function") doc = window.document;',
  '  if (!doc) return { ok: false, error: "no document with querySelector available" };',
  '  let el = null;',
  '  try { el = doc.querySelector(window.__airSampleStepSelector); } catch (e) {',
  '    return { ok: false, error: "selector query failed: " + String(e && e.message ? e.message : e) };',
  '  }',
  '  if (!el) return { ok: false, error: "element not found for selector " + String(window.__airSampleStepSelector) };',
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

// M978: game-document eval wrapper (one generated Function-free expression).
// Binding: `document` = game's virtual document (boot.window.document,
// falling back to webhost documents then host document — same ladder as the
// selector probe); `window` stays the HOST globalThis so existing
// expressions reading `__airSample` on the host keep working; the game's
// virtual window is bound as BOTH `gameWindow` and `win` aliases, and the
// boot object as `boot`. The user expression runs inside `new Function`
// with the four names as parameters, so `document.getElementById('tutorial')`
// queries the game document. Results are summarised in-page BEFORE
// returnByValue crosses back: element-like values (tagName/nodeType === 1)
// become `{__airElementSummary:true, tagName, id, textContent, className}` —
// never `'{}'`; promises/thenables are awaited (the call uses
// awaitPromise); page throws become `{__airEvalError:true, error}` records,
// never an exceptionDetails crash of the steps loop. JSON-serializable
// values pass through unchanged. The expression source is staged on
// `window.__airSampleStepEvalExpr` so the generated function text carries
// only fixed wrapper code (quote-safe for arbitrary user expressions).
// M1067: bare `getComputedStyle` is shadowed by a wrapper parameter bound to
// the game virtual window's `getComputedStyle` (falling back to
// `boot.webhost.getComputedStyle` / `computedStyleService.getComputedStyle`
// when `boot.window.getComputedStyle` is absent). Host `window` and
// `globalThis` stay untouched, so `window.__airSample` reads keep working
// and `window.getComputedStyle(...)` is never silently rebound; pass
// `gameWindow.getComputedStyle(...)` (or bare `getComputedStyle(...)`) for
// virtual elements explicitly.
export const STEP_EVAL_WRAPPER_EXPRESSION = [
  // No outer JSON.stringify: the IIFE is async, so stringifying would
  // serialise the Promise itself to '{}'. CDP awaitPromise resolves the
  // promise and returnByValue carries the plain result object back.
  '(async () => {',
  '  const boot = window.__airSampleBoot || null;',
  '  const gameWindow = boot && boot.window && typeof boot.window === "object" ? boot.window : null;',
  '  let doc = null;',
  '  if (gameWindow && gameWindow.document) doc = gameWindow.document;',
  '  if (!doc && boot && boot.webhost && boot.webhost.document) doc = boot.webhost.document;',
  '  if (!doc && boot && boot.webhost && boot.webhost.window && boot.webhost.window.document) doc = boot.webhost.window.document;',
  '  if (!doc) doc = window.document;',
  '  const win = gameWindow;',
  '  function pickVirtualGetComputedStyle() {',
  '    if (gameWindow && typeof gameWindow.getComputedStyle === "function") return gameWindow.getComputedStyle.bind(gameWindow);',
  '    if (boot && boot.webhost && typeof boot.webhost.getComputedStyle === "function") return boot.webhost.getComputedStyle.bind(boot.webhost);',
  '    if (boot && boot.webhost && boot.webhost.computedStyleService && typeof boot.webhost.computedStyleService.getComputedStyle === "function") return boot.webhost.computedStyleService.getComputedStyle.bind(boot.webhost.computedStyleService);',
  '    if (doc && doc.defaultView && typeof doc.defaultView.getComputedStyle === "function") return doc.defaultView.getComputedStyle.bind(doc.defaultView);',
  '    return null;',
  '  }',
  '  const virtualGetComputedStyle = pickVirtualGetComputedStyle();',
  '  function gameGetComputedStyle(el, pseudo) {',
  '    if (virtualGetComputedStyle) return virtualGetComputedStyle(el, pseudo);',
  '    if (typeof window.getComputedStyle === "function") return window.getComputedStyle(el, pseudo);',
  '    throw new TypeError("no getComputedStyle available in page");',
  '  }',
  '  function summarizeElement(el) {',
  '    try {',
  '      const cn = el.className;',
  '      return {',
  '        __airElementSummary: true,',
  '        tagName: typeof el.tagName === "string" ? el.tagName : null,',
  '        id: typeof el.id === "string" ? el.id : (el.id == null ? null : String(el.id)),',
  '        textContent: typeof el.textContent === "string" ? el.textContent.slice(0, 2000) : null,',
  '        className: typeof cn === "string" ? cn.slice(0, 500) : (cn && typeof cn.baseVal === "string" ? cn.baseVal.slice(0, 500) : null),',
  '      };',
  '    } catch (e) { return { __airElementSummary: true, tagName: null, id: null, textContent: null, className: null }; }',
  '  }',
  '  function isElementLike(v) {',
  '    if (!v || typeof v !== "object") return false;',
  '    try { return (typeof v.tagName === "string" && v.tagName.length > 0) || v.nodeType === 1; } catch (e) { return false; }',
  '  }',
  '  try {',
  '    const fn = new Function("boot", "document", "gameWindow", "win", "getComputedStyle", "return (" + window.__airSampleStepEvalExpr + "\\n);");',
  '    let value = fn(boot, doc, gameWindow, win, gameGetComputedStyle);',
  '    if (value && (typeof value === "object" || typeof value === "function") && typeof value.then === "function") {',
  '      value = await value;',
  '    }',
  '    if (isElementLike(value)) return summarizeElement(value);',
  '    if (Array.isArray(value)) {',
  '      const els = [];',
  '      for (let i = 0; i < value.length && i < 50; i += 1) { if (isElementLike(value[i])) els.push(summarizeElement(value[i])); }',
  '      if (els.length > 0) return { __airElementArray: true, elements: els };',
  '      return value;',
  '    }',
  '    return value === undefined ? null : value;',
  '  } catch (e) {',
  '    return { __airEvalError: true, error: String(e && e.message ? e.message : e), name: e && e.name ? String(e.name) : null };',
  '  }',
  '})()',
].join('\n');

// M921: per-checkpoint metrics snapshot. Reads the live `__airSample`
// record (polled shape: frameCount/mode/runtimeErrorCount + diagnostics
// assembly counters), never fabricating absent values (null).
export const STEP_METRICS_EXPRESSION = [
  'JSON.stringify((() => {',
  '  const s = window.__airSample || null;',
  '  if (!s) return { present: false };',
  '  try { if (typeof s.refreshDiagnostics === "function") s.refreshDiagnostics(); } catch (e) {}',
  '  const d = s.diagnostics && typeof s.diagnostics === "object" ? s.diagnostics : null;',
  '  const asm = d && d.assembly && typeof d.assembly === "object" ? d.assembly : null;',
  '  const asmDiag = asm && asm.diagnostics && typeof asm.diagnostics === "object" ? asm.diagnostics : null;',
  '  const asmStats = asm && asm.stats && typeof asm.stats === "object" ? asm.stats : null;',
  '  const lastFrame = (asmDiag && asmDiag.lastFrame && typeof asmDiag.lastFrame === "object" ? asmDiag.lastFrame : null)',
  '    || (asmStats && asmStats.lastFrame && typeof asmStats.lastFrame === "object" ? asmStats.lastFrame : null);',
  '  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);',
  '  return {',
  '    present: true,',
  '    frameCount: num(s.frameCount),',
  '    mode: typeof s.mode === "string" ? s.mode : null,',
  '    instanceCount: lastFrame ? num(lastFrame.instanceCount) : null,',
  '    drawnGlyphs: asmDiag ? num(asmDiag.drawnGlyphs) : null,',
  '    drawnBoxes: asmDiag ? num(asmDiag.drawnBoxes) : null,',
  '    drawnTextRuns: asmDiag ? num(asmDiag.drawnTextRuns) : null,',
  '    drawCalls: lastFrame ? num(lastFrame.drawCalls) : null,',
  '    textureUploads: lastFrame ? num(lastFrame.textureUploads) : null,',
  '    runtimeErrorCount: num(s.runtimeErrorCount),',
  '  };',
  '})())',
].join('\n');

// M1485: frozen-clock step pump expressions. The page-side hooks are
// installed by browser-boot.mjs when a frozen clock is pinned; when they are
// absent (live boot, caller-driven frozen loop, or minimal fakes) the
// helpers return `null` / `{ ok:false, error:'frozen-*-unavailable' }` and
// executeRunnerSteps falls back to the legacy wall-clock behavior.
export const STEP_FROZEN_PAUSE_EXPRESSION = [
  '(() => {',
  '  const fn = window.__airSamplePauseFrozen;',
  '  if (typeof fn !== "function") return { ok: false, error: "frozen-pause-unavailable" };',
  '  try {',
  '    const r = fn();',
  '    return r && typeof r === "object" ? r : { ok: false, error: "frozen-pause-no-result" };',
  '  } catch (e) { return { ok: false, error: String(e && e.message ? e.message : e) }; }',
  '})()',
].join('\n');

export const STEP_FROZEN_RESUME_EXPRESSION = [
  '(() => {',
  '  const fn = window.__airSampleResumeFrozen;',
  '  if (typeof fn !== "function") return { ok: false, error: "frozen-resume-unavailable" };',
  '  try {',
  '    const r = fn();',
  '    return r && typeof r === "object" ? r : { ok: false, error: "frozen-resume-no-result" };',
  '  } catch (e) { return { ok: false, error: String(e && e.message ? e.message : e) }; }',
  '})()',
].join('\n');

export const STEP_FROZEN_STATE_EXPRESSION = [
  '(() => {',
  '  const fn = window.__airSampleFrozenState;',
  '  if (typeof fn !== "function") return { ok: false, error: "frozen-state-unavailable" };',
  '  try {',
  '    const r = fn();',
  '    return r && typeof r === "object" ? r : { ok: false, error: "frozen-state-no-result" };',
  '  } catch (e) { return { ok: false, error: String(e && e.message ? e.message : e) }; }',
  '})()',
].join('\n');

export const STEP_FROZEN_PRESENT_EXPRESSION = [
  '(() => {',
  '  const fn = window.__airSamplePresentFrozen;',
  '  if (typeof fn !== "function") return { ok: false, error: "frozen-present-unavailable" };',
  '  try {',
  '    const r = fn();',
  '    return r && typeof r === "object" ? r : { ok: false, error: "frozen-present-no-result" };',
  '  } catch (e) { return { ok: false, error: String(e && e.message ? e.message : e) }; }',
  '})()',
].join('\n');

export const STEP_FROZEN_PUMP_EXPRESSION = [
  '(async () => {',
  '  const fn = window.__airSamplePumpFrozen;',
  '  if (typeof fn !== "function") return { ok: false, error: "frozen-pump-unavailable" };',
  '  try {',
  '    const r = await fn(window.__airSampleStepPumpMs, window.__airSampleStepPumpOptions || {});',
  '    return r && typeof r === "object" ? r : { ok: false, error: "frozen-pump-no-result" };',
  '  } catch (e) { return { ok: false, error: String(e && e.message ? e.message : e) }; }',
  '})()',
].join('\n');

async function evaluateStepResultObject(cdp, sessionId, expression, awaitPromise = false) {
  if (!cdp || typeof cdp.send !== 'function') return null;
  let res;
  try {
    res = await cdp.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
    }, sessionId);
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
  if (res && isObjectLike(res.exceptionDetails)) {
    const ex = isObjectLike(res.exceptionDetails.exception) ? res.exceptionDetails.exception : null;
    const msg = (ex && typeof ex.description === 'string' && ex.description) || res.exceptionDetails.text || 'page exception';
    return { ok: false, error: String(msg).slice(0, 400) };
  }
  const raw = res && res.result ? res.result.value : null;
  if (isObjectLike(raw)) return raw;
  if (typeof raw === 'string' && raw.length > 0) {
    try {
      const parsed = JSON.parse(raw);
      if (isObjectLike(parsed)) return parsed;
    } catch { /* non-JSON string result: treat as unavailable */ }
  }
  return null;
}

/** M1485: pause the frozen boot host loop (cancels the pending host rAF tick). */
export async function pauseFrozenLoopInPage(cdp, sessionId) {
  return evaluateStepResultObject(cdp, sessionId, STEP_FROZEN_PAUSE_EXPRESSION, false);
}

/** M1485: resume the frozen boot host loop after the final screenshot. */
export async function resumeFrozenLoopInPage(cdp, sessionId) {
  return evaluateStepResultObject(cdp, sessionId, STEP_FROZEN_RESUME_EXPRESSION, false);
}

/** M1485: read `{ ok, frozen, paused, nowMs, seedMs, driver }` from the page. */
export async function readFrozenStateInPage(cdp, sessionId) {
  return evaluateStepResultObject(cdp, sessionId, STEP_FROZEN_STATE_EXPRESSION, false);
}

/** M1485: run one presenting boot.render at the reached frozen instant. */
export async function presentFrozenInPage(cdp, sessionId) {
  return evaluateStepResultObject(cdp, sessionId, STEP_FROZEN_PRESENT_EXPRESSION, false);
}

/**
 * M1485: pump the page's frozen game clock by exactly `ms` virtual ms. Stages
 * the numeric ms + options on window globals (quote-safe) then awaits
 * `window.__airSamplePumpFrozen(ms, options)`. Resolves the hook result
 * object (`{ ok:true, pumpedMs, pumpedFrames, yields, virtualNowMs, paused }`
 * or `{ ok:false, error }`), or `null` when the hook is absent (minimal
 * boots / fake CDP) so callers can fall back to wall-clock behavior.
 */
export async function pumpFrozenVirtualInPage(cdp, sessionId, ms, options = {}) {
  if (!cdp || typeof cdp.send !== 'function') return null;
  const value = typeof ms === 'number' ? ms : Number(ms);
  if (!Number.isFinite(value) || value < 0) return { ok: false, error: 'invalid-ms' };
  const opts = isObjectLike(options) && !Array.isArray(options) ? options : {};
  let stageRes;
  try {
    stageRes = await cdp.send('Runtime.evaluate', {
      expression: `(() => { window.__airSampleStepPumpMs = ${JSON.stringify(value)}; window.__airSampleStepPumpOptions = ${JSON.stringify(opts)}; return true; })()`,
      returnByValue: true,
    }, sessionId);
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
  if (stageRes && isObjectLike(stageRes.exceptionDetails)) {
    return { ok: false, error: String(stageRes.exceptionDetails.text || 'frozen pump staging failed') };
  }
  return evaluateStepResultObject(cdp, sessionId, STEP_FROZEN_PUMP_EXPRESSION, true);
}

function parseStepJsonValue(rawVal) {
  if (typeof rawVal !== 'string' || rawVal.length === 0) return null;
  try {
    const parsed = JSON.parse(rawVal);
    return isObjectLike(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function resolveStepXY(step, viewport) {
  const vw = Number.isFinite(viewport && viewport.width) && viewport.width > 0 ? viewport.width : DEFAULT_RUNNER_VIEWPORT.width;
  const vh = Number.isFinite(viewport && viewport.height) && viewport.height > 0 ? viewport.height : DEFAULT_RUNNER_VIEWPORT.height;
  let x = step.x;
  let y = step.y;
  if ((x === null || x === undefined) && step.xf !== null && step.xf !== undefined && Number.isFinite(step.xf)) x = step.xf * vw;
  if ((y === null || y === undefined) && step.yf !== null && step.yf !== undefined && Number.isFinite(step.yf)) y = step.yf * vh;
  return {
    x: typeof x === 'number' && Number.isFinite(x) ? x : 0,
    y: typeof y === 'number' && Number.isFinite(y) ? y : 0,
  };
}

function stepButtonsFor(actionType, button, explicitButtons) {
  if (explicitButtons !== null && explicitButtons !== undefined && Number.isFinite(explicitButtons)) return explicitButtons;
  if (actionType === 'pointerdown' || actionType === 'mousedown') {
    if (button === 1) return 4;
    if (button === 2) return 2;
    if (button === 3) return 8;
    if (button === 4) return 16;
    return 1;
  }
  return 0;
}

/**
 * Execute scripted steps sequentially against a live CDP session (M921).
 *
 * `ctx`: `{ cdp, sessionId, width, height, outDir, sleep?, now?, writeFileSync?, mkdirSync?, stepsTimeoutMs? }`.
 * `sanitizedSteps`: output of `sanitizeSteps`.
 * `startedAt`: ms epoch the overall steps budget starts at (defaults to now).
 *
 * Each step resolves a `shapeStepResult` record plus (for screenshots) a
 * `shapeCheckpoint` entry; failures never throw — a step that exhausts the
 * overall budget records `ok:false` and the run stops (remaining steps are
 * recorded as failed 'steps budget exhausted'). `preset` steps are
 * recorded `ok:true` detail 'seeded-before-navigation' (the storage was
 * seeded pre-navigation; there is nothing to dispatch post-ready).
 * `captureSampleScreenshot` failures record `ok:false` with the capture
 * error detail instead of fabricating a checkpoint.
 *
 * M978: screenshot steps take the fast settle path (`.stepSettleMs` precedence:
 * per-step `settleMs` → `ctx.stepScreenshotSettleMs` →
 * `DEFAULT_STEP_SCREENSHOT_SETTLE_MS` 50). `eval` steps run through
 * `STEP_EVAL_WRAPPER_EXPRESSION` (game-document binding, element-result
 * summaries, page throws as `ok:false` records). Bare `getComputedStyle`
 * inside `eval` resolves to the game virtual window's `getComputedStyle`
 * (M1067); `window` stays host so `window.getComputedStyle` is still host's
 * (use bare `getComputedStyle(el)` or `gameWindow.getComputedStyle(el)`
 * for virtual elements).
 *
 * M998: `advance` steps run `STEP_ADVANCE_EXPRESSION` (plan staged on
 * `window.__airSampleStepAdvance` / `...Until`): the page pump pauses the
 * boot host loop (`boot.stop()`/`boot.start()`), scrubs the boot virtual
 * clock by exactly `frameMs` per frame and drains the game rAF queue,
 * flushing microtasks between frames and yielding a bounded 0ms macrotask
 * only once per `STEP_ADVANCE_YIELD_BATCH` frames (M938 batch precedent),
 * so host ticks cannot interleave extra drains; the optional `until`
 * predicate sees the same game virtual document/window binding as `eval`,
 * must return a synchronous verdict (thenables are reported as
 * `untilError`, never awaited), and stops the step early (bounded by
 * `maxFrames`, default 600; `frames: 0` with `until` runs to `maxFrames`).
 * Results record `framesRun` / `simNowMs` / `untilMet` plus `scrubbed` /
 * `drainedFrames` / `loopPaused` / `loopRestarted` / `driverResynced`.
 * Frozen-driver lattice resync after an advance needs a browser-boot
 * hook (`boot.resyncFrozenDriver`, absent today) — documented limitation
 * in step-clock.mjs, tracked as a follow-up finding.
 *
 * M1485 frozen steps context (`ctx.frozenPump`, supplied by
 * captureSampleInChrome when the page reported a frozen clock seed): for
 * non-empty step lists the host loop is paused via
 * `window.__airSamplePauseFrozen()`, `wait` / click `settleMs > 0` /
 * screenshot effective settle pump the frozen virtual clock by their exact
 * ms through `window.__airSamplePumpFrozen(ms)` (16ms chunks + shortened
 * remainder, microtask flush per step, `GAME_AGE_PUMP_BATCH`-frame batched
 * yields) instead of wall-sleeping, each pumped step presents a frame at the
 * reached instant, `advance` steps keep their own explicit pump (recorded in
 * `appliedStepPumpsMs`; the advance expression only restarts a loop it
 * actually stopped (`loopWasStarted`) so an already-paused frozen loop stays
 * stopped, and a defensive re-pause follows every advance step while frozen
 * steps are active), and after the loop the exact remaining delta to
 * `postStepsVirtualTarget` is pumped from the page's current virtual instant
 * (advance steps are therefore accounted for, never double-added), followed
 * by one presenting `boot.render` at the target. The loop stays paused for
 * the caller's final screenshot (`captureSampleInChrome` resumes it in
 * finally after the late sample poll). The returned result carries additive
 * `virtualTimeline` evidence `{ enabled, seedMs, preStepsMinGameAgeMs,
 * postStepsVirtualTarget, expectedTotalVirtualMs, perStepPumpsMs,
 * appliedStepPumpsMs, loopPaused, startVirtualMs, afterStepsVirtualMs,
 * postStepsPumpedMs, finalVirtualMs, overshootMs, withinOneFrame, present,
 * error }`. With no `frozenPump`, an empty list, or missing page hooks the
 * function behaves exactly as before (wall sleeps).
 */
export async function executeRunnerSteps(ctx = {}, sanitizedSteps = [], startedAt) {
  const c = isObjectLike(ctx) ? ctx : {};
  const cdp = c.cdp;
  const sessionId = c.sessionId;
  const sleep = typeof c.sleep === 'function' ? c.sleep : ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = typeof c.now === 'function' ? c.now : Date.now;
  const writeFile = typeof c.writeFileSync === 'function' ? c.writeFileSync : fs.writeFileSync;
  const mkdir = typeof c.mkdirSync === 'function' ? c.mkdirSync : fs.mkdirSync;
  const viewport = {
    width: positiveInt(c.width, DEFAULT_RUNNER_VIEWPORT.width),
    height: positiveInt(c.height, DEFAULT_RUNNER_VIEWPORT.height),
  };
  const budgetMs = positiveInt(c.stepsTimeoutMs, STEPS_DEFAULT_MAX_WAIT_MS);
  // M978: runner-wide step screenshot wall settle (bounded [0, 10000]);
  // junk/out-of-range sanitises to the 50ms default. Per-step settleMs wins.
  let ctxStepSettleMs = DEFAULT_STEP_SCREENSHOT_SETTLE_MS;
  {
    let rawCtxSettle = Number.NaN;
    try { rawCtxSettle = Number(c.stepScreenshotSettleMs); } catch { rawCtxSettle = Number.NaN; }
    const cleanCtxSettle = sanitizeStepSettleMs(rawCtxSettle);
    if (cleanCtxSettle !== null) ctxStepSettleMs = cleanCtxSettle;
  }
  const start = typeof startedAt === 'number' && Number.isFinite(startedAt) ? startedAt : now();
  const steps = [];
  const checkpoints = [];
  let timedOut = false;
  const list = Array.isArray(sanitizedSteps) ? sanitizedSteps : [];
  // M1485 frozen-clock steps pump context (supplied by captureSampleInChrome
  // when the page reported a frozen clock). When active, the host loop is
  // paused for the whole scripted-step run: wait/click-settle/screenshot
  // settles pump the frozen virtual clock by their exact ms (16ms chunks +
  // final remainder) instead of wall-sleeping, and after the loop the exact
  // remaining delta to `postStepsVirtualTarget` is pumped before presenting
  // the final pose for the screenshot. Callers that omit `frozenPump` (or
  // empty step lists) keep the legacy wall-clock behavior byte-for-byte.
  const frozenPump = isObjectLike(c.frozenPump) && c.frozenPump.enabled === true ? c.frozenPump : null;
  let frozenTimeline = null;
  let frozenStepsActive = false;

  async function frozenPumpStep(ms) {
    const value = typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? ms : 0;
    if (value <= 0) return { used: false };
    const res = await pumpFrozenVirtualInPage(cdp, sessionId, value);
    if (res && res.ok === true) return { used: true, ok: true, result: res };
    if (res && res.ok === false && typeof res.error === 'string'
      && res.error !== 'frozen-pump-unavailable') {
      return { used: true, ok: false, error: res.error };
    }
    return { used: false };
  }

  async function frozenPresentNow() {
    if (!frozenStepsActive) return null;
    const pres = await presentFrozenInPage(cdp, sessionId);
    if (frozenTimeline) {
      if (pres && pres.ok === true) {
        frozenTimeline.present = {
          ok: true,
          virtualNowMs: typeof pres.virtualNowMs === 'number' && Number.isFinite(pres.virtualNowMs) ? pres.virtualNowMs : null,
          rendered: pres.rendered === true,
        };
      } else if (pres && pres.ok === false) {
        frozenTimeline.present = { ok: false, error: pres.error || null };
      }
    }
    return pres;
  }

  if (frozenPump && list.length > 0) {
    const pauseRes = await pauseFrozenLoopInPage(cdp, sessionId);
    if (pauseRes && pauseRes.ok === true) {
      frozenStepsActive = true;
      const postTarget = sanitizePostStepsVirtualTarget(frozenPump.postStepsVirtualTarget);
      const expectedTarget = sanitizePostStepsVirtualTarget(frozenPump.expectedTotalVirtualMs);
      const seedMs = typeof frozenPump.seedMs === 'number' && Number.isFinite(frozenPump.seedMs) ? frozenPump.seedMs : null;
      const preStepsMinGameAgeMs = typeof frozenPump.preStepsMinGameAgeMs === 'number' && Number.isFinite(frozenPump.preStepsMinGameAgeMs)
        ? frozenPump.preStepsMinGameAgeMs
        : null;
      frozenTimeline = {
        enabled: true,
        seedMs,
        preStepsMinGameAgeMs,
        preStepsTargetVirtualMs: seedMs !== null && preStepsMinGameAgeMs !== null
          ? seedMs + preStepsMinGameAgeMs
          : null,
        postStepsVirtualTarget: postTarget,
        expectedTotalVirtualMs: expectedTarget,
        perStepPumpsMs: Array.isArray(frozenPump.perStepPumpsMs) ? frozenPump.perStepPumpsMs.slice() : null,
        appliedStepPumpsMs: new Array(list.length).fill(0),
        loopPaused: true,
        startVirtualMs: null,
        afterStepsVirtualMs: null,
        postStepsPumpedMs: 0,
        finalVirtualMs: null,
        overshootMs: null,
        present: null,
        error: null,
      };
      const startState = await readFrozenStateInPage(cdp, sessionId);
      if (startState && startState.ok === true && typeof startState.nowMs === 'number' && Number.isFinite(startState.nowMs)) {
        frozenTimeline.startVirtualMs = startState.nowMs;
      }
    } else {
      const err = pauseRes && typeof pauseRes.error === 'string' ? pauseRes.error : 'frozen-pause-unavailable';
      const unavailable = !pauseRes || err === 'frozen-pause-unavailable' || err === 'frozen-driver-unavailable';
      frozenTimeline = {
        enabled: false,
        loopPaused: false,
        error: unavailable ? 'frozen-hooks-unavailable' : err,
      };
    }
  }

  async function dispatchInputEvent(event) {
    // CDP Runtime.evaluate places the event on the page global first
    // (object identity preserved, no JSON stringification of the plain
    // HostInputEvent), then runs the dispatch probe.
    await cdp.send('Runtime.evaluate', {
      expression: `window.__airSampleStepEvent = ${JSON.stringify(event)};`,
      returnByValue: true,
    }, sessionId);
    const res = await cdp.send('Runtime.evaluate', { expression: STEP_DISPATCH_EXPRESSION, returnByValue: true }, sessionId);
    return parseStepJsonValue(res && res.result ? res.result.value : null);
  }

  function finishStep(index, type, ok, fields = {}) {
    const rec = shapeStepResult({ index, type, ok, ...fields });
    steps.push(rec);
    return rec;
  }

  for (let index = 0; index < list.length; index += 1) {
    const entry = list[index];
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
        if (step.ms > 0) {
          if (frozenStepsActive) {
            // M1485: pump the frozen virtual clock by the wait's exact ms
            // (16ms chunks + shortened remainder) instead of wall-sleeping;
            // per-frame horizon checks make the landed instant exact.
            const vp = await frozenPumpStep(step.ms);
            if (vp.used && vp.ok) {
              if (frozenTimeline) frozenTimeline.appliedStepPumpsMs[index] += step.ms;
              await frozenPresentNow();
            } else if (vp.used && !vp.ok) {
              finishStep(index, 'wait', false, { error: `frozen virtual pump failed: ${vp.error}`, elapsedMs: elapsed() });
              continue;
            } else {
              await sleep(step.ms);
            }
          } else {
            await sleep(step.ms);
          }
        }
        finishStep(index, 'wait', true, { detail: `waited ${step.ms}ms`, elapsedMs: elapsed() });
      } else if (step.type === 'click') {
        if (!step.selector) {
          finishStep(index, 'click', false, { error: 'click step requires a selector', elapsedMs: elapsed() });
          continue;
        }
        await cdp.send('Runtime.evaluate', {
          expression: `window.__airSampleStepSelector = ${JSON.stringify(step.selector)};`,
          returnByValue: true,
        }, sessionId);
        const probeRes = await cdp.send('Runtime.evaluate', { expression: STEP_SELECTOR_EXPRESSION, returnByValue: true }, sessionId);
        const probe = parseStepJsonValue(probeRes && probeRes.result ? probeRes.result.value : null);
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
        const down = await dispatchInputEvent({
          type: 'pointerdown', x: cx, y: cy, button: 0, buttons: 1,
          pointerId: 1, pointerType: 'mouse', isPrimary: true,
        });
        if (!down || down.ok !== true) {
          finishStep(index, 'click', false, { error: (down && down.error) || 'pointerdown dispatch failed', elapsedMs: elapsed() });
          continue;
        }
        const up = await dispatchInputEvent({
          type: 'pointerup', x: cx, y: cy, button: 0, buttons: 0,
          pointerId: 1, pointerType: 'mouse', isPrimary: true,
        });
        if (!up || up.ok !== true) {
          finishStep(index, 'click', false, { error: (up && up.error) || 'pointerup dispatch failed', elapsedMs: elapsed() });
          continue;
        }
        if (step.settleMs > 0) {
          if (frozenStepsActive) {
            // Original capture pumps click settleMs through __advanceVirtual
            // when settleMs > 0; mirror with the exact frozen virtual pump.
            const vp = await frozenPumpStep(step.settleMs);
            if (vp.used && vp.ok) {
              if (frozenTimeline) frozenTimeline.appliedStepPumpsMs[index] += step.settleMs;
              await frozenPresentNow();
            } else if (vp.used && !vp.ok) {
              finishStep(index, 'click', false, { error: `frozen virtual pump failed: ${vp.error}`, elapsedMs: elapsed() });
              continue;
            } else {
              await sleep(step.settleMs);
            }
          } else {
            await sleep(step.settleMs);
          }
        }
        finishStep(index, 'click', true, { detail: `clicked ${step.selector} at (${Math.round(cx)}, ${Math.round(cy)})`, handled: up.handled === true, elapsedMs: elapsed() });
      } else if (step.type === 'pointer') {
        const { x, y } = resolveStepXY(step, viewport);
        const typeMap = { down: 'pointerdown', move: 'pointermove', up: 'pointerup', cancel: 'pointercancel' };
        const evType = typeMap[step.action] || 'pointerdown';
        const res = await dispatchInputEvent({
          type: evType, x, y, button: step.button,
          buttons: stepButtonsFor(evType, step.button, step.buttons),
          pointerId: step.pointerId, pointerType: step.pointerType, isPrimary: true,
        });
        if (!res || res.ok !== true) {
          finishStep(index, 'pointer', false, { error: (res && res.error) || 'pointer dispatch failed', elapsedMs: elapsed() });
        } else {
          finishStep(index, 'pointer', true, { detail: `${evType} at (${Math.round(x)}, ${Math.round(y)})`, handled: res.handled === true, elapsedMs: elapsed() });
        }
      } else if (step.type === 'key') {
        if (!step.key) {
          finishStep(index, 'key', false, { error: 'key step requires a key', elapsedMs: elapsed() });
          continue;
        }
        const base = {
          key: step.key, code: step.code,
          ctrlKey: step.ctrlKey, shiftKey: step.shiftKey, altKey: step.altKey, metaKey: step.metaKey,
        };
        if (step.keyCode !== null && step.keyCode !== undefined) base.keyCode = step.keyCode;
        const phases = step.action === 'press' ? ['keydown', 'keyup'] : [step.action === 'down' ? 'keydown' : 'keyup'];
        let failed = false;
        let lastHandled = false;
        for (const phase of phases) {
          const res = await dispatchInputEvent({ type: phase, ...base });
          if (!res || res.ok !== true) {
            finishStep(index, 'key', false, { error: (res && res.error) || `${phase} dispatch failed`, elapsedMs: elapsed() });
            failed = true;
            break;
          }
          lastHandled = res.handled === true;
        }
        if (!failed) {
          finishStep(index, 'key', true, { detail: `${step.action} ${step.key}${step.code ? ` (${step.code})` : ''}`, handled: lastHandled, elapsedMs: elapsed() });
        }
      } else if (step.type === 'wheel') {
        const { x, y } = resolveStepXY(step, viewport);
        const res = await dispatchInputEvent({
          type: 'wheel', x, y, deltaX: step.deltaX, deltaY: step.deltaY, deltaMode: step.deltaMode,
        });
        if (!res || res.ok !== true) {
          finishStep(index, 'wheel', false, { error: (res && res.error) || 'wheel dispatch failed', elapsedMs: elapsed() });
        } else {
          finishStep(index, 'wheel', true, { detail: `wheel (${step.deltaX}, ${step.deltaY}) at (${Math.round(x)}, ${Math.round(y)})`, handled: res.handled === true, elapsedMs: elapsed() });
        }
      } else if (step.type === 'screenshot') {
        if (step.name === null) {
          finishStep(index, 'screenshot', false, { error: `invalid checkpoint name ${JSON.stringify(step.rawName === undefined ? null : step.rawName)} (must match ${CHECKPOINT_NAME_PATTERN})`, elapsedMs: elapsed() });
          continue;
        }
        const targetPath = checkpointPathForName(c.outDir, step.name);
        if (targetPath === null) {
          finishStep(index, 'screenshot', false, { error: 'checkpoint path escapes the out dir checkpoints/', elapsedMs: elapsed() });
          continue;
        }
        // M978: effective fast-settle ms for this checkpoint (per-step
        // settleMs wins over the runner-wide flag/default).
        const effectiveStepSettleMs = step.settleMs !== null && step.settleMs !== undefined
          && typeof step.settleMs === 'number' && Number.isFinite(step.settleMs)
          ? step.settleMs
          : ctxStepSettleMs;
        // M1485: under the frozen-clock step pump the original capture
        // pumps the effective screenshot settle through __advanceVirtual
        // before capturing (clamped <= 200ms); mirror that with the exact
        // frozen virtual pump + a presenting render, and pass 0 wall settle
        // to captureSampleScreenshot so no wall sleep is duplicated.
        if (frozenStepsActive) {
          const pumpMs = Math.min(Math.max(Math.trunc(effectiveStepSettleMs), 0), STEP_TIMELINE_SCREENSHOT_SETTLE_MAX_MS);
          if (pumpMs > 0) {
            const vp = await frozenPumpStep(pumpMs);
            if (vp.used && vp.ok) {
              if (frozenTimeline) frozenTimeline.appliedStepPumpsMs[index] += pumpMs;
              await frozenPresentNow();
            } else if (vp.used && !vp.ok) {
              finishStep(index, 'screenshot', false, { error: `frozen virtual pump failed: ${vp.error}`, checkpointName: step.name, elapsedMs: elapsed() });
              continue;
            }
          }
        }
        let shot = null;
        let shotError = null;
        try {
          shot = await captureSampleScreenshot(cdp, sessionId, {
            // M978 fast step settle: bypass the stage-stability streak poll
            // (never ~60s on an animated canvas); per-step settleMs overrides
            // the runner-wide --step-screenshot-settle-ms (default 50).
            stepFastSettle: true,
            stepSettleMs: frozenStepsActive
              ? 0
              : (typeof step.settleMs === 'number' && Number.isFinite(step.settleMs)
                ? step.settleMs
                : ctxStepSettleMs),
            settleMs: c.settleMs,
            sleep: c.sleep,
          });
        } catch (err) {
          shotError = err;
        }
        const bytes = shot && shot.bytes instanceof Uint8Array && shot.bytes.byteLength > 0 ? shot.bytes : null;
        const shotErrors = shot && Array.isArray(shot.errors) ? shot.errors.map((e) => String(e)) : [];
        if (bytes === null) {
          const detail = shotError ? String(shotError.message || shotError) : (shotErrors[0] || 'empty capture');
          finishStep(index, 'screenshot', false, { error: `checkpoint capture failed: ${detail}`, elapsedMs: elapsed() });
          continue;
        }
        // M1412 strict hard gate: a checkpoint capture that recorded any error
        // (settle/frame-wait/capture timeout, retry error, fallback rescue) is
        // a failed step even when bytes came back.
        if (shotErrors.length > 0) {
          finishStep(index, 'screenshot', false, {
            error: `checkpoint capture recorded errors: ${shotErrors[0].slice(0, 400)}`,
            checkpointName: step.name,
            elapsedMs: elapsed(),
          });
          continue;
        }
        // M1512: a checkpoint capture that fell back to canvas toDataURL is a
        // failed step even when no error strings were recorded.
        if (shot.fallback === true || shot.via === 'canvas-toDataURL') {
          finishStep(index, 'screenshot', false, {
            error: 'checkpoint capture fell back to canvas toDataURL (fallback rescue is not a passing checkpoint)',
            checkpointName: step.name,
            elapsedMs: elapsed(),
          });
          continue;
        }
        let metrics = null;
        try {
          const mRes = await cdp.send('Runtime.evaluate', { expression: STEP_METRICS_EXPRESSION, returnByValue: true }, sessionId);
          metrics = parseStepJsonValue(mRes && mRes.result ? mRes.result.value : null);
        } catch {
          metrics = null;
        }
        // M1412 strict hard gate: a checkpoint without a live __airSample
        // metrics snapshot (metrics.present !== true) is a failed step and
        // never yields a fabricated checkpoint record.
        if (metrics === null || metrics.present !== true) {
          finishStep(index, 'screenshot', false, {
            error: `checkpoint metrics unavailable (metrics.present !== true): ${step.name}`,
            checkpointName: step.name,
            elapsedMs: elapsed(),
          });
          continue;
        }
        let writeError = null;
        try {
          mkdir(path.dirname(targetPath), { recursive: true });
          writeFile(targetPath, bytes);
        } catch (err) {
          writeError = err;
        }
        if (writeError) {
          finishStep(index, 'screenshot', false, { error: `checkpoint write failed: ${writeError && writeError.message ? writeError.message : String(writeError)}`, elapsedMs: elapsed() });
          continue;
        }
        const checkpoint = shapeCheckpoint({
          name: step.name,
          path: targetPath,
          byteLength: bytes.byteLength,
          via: typeof shot.via === 'string' ? shot.via : null,
          metrics,
        });
        checkpoints.push(checkpoint);
        finishStep(index, 'screenshot', true, {
          detail: `checkpoint ${step.name}.png`,
          checkpointName: step.name,
          checkpointPath: targetPath,
          byteLength: bytes.byteLength,
          via: checkpoint.via,
          stepSettleMs: effectiveStepSettleMs,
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
          // M978: stage the user expression, then run the game-document
          // wrapper (document = boot virtual doc; window stays host).
          // Page throws surface as __airEvalError records in the value, and
          // any CDP exceptionDetails are still honoured as ok:false.
          await cdp.send('Runtime.evaluate', {
            expression: `window.__airSampleStepEvalExpr = ${JSON.stringify(step.expr)};`,
            returnByValue: true,
          }, sessionId);
          evalRes = await cdp.send('Runtime.evaluate', {
            expression: STEP_EVAL_WRAPPER_EXPRESSION,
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
        const value = evalRes && evalRes.result ? evalRes.result.value : null;
        if (value && typeof value === 'object' && value.__airEvalError === true) {
          finishStep(index, 'eval', false, { error: String(value.error || 'page exception').slice(0, 500), elapsedMs: elapsed() });
          continue;
        }
        // M1412 strict hard gate: an eval step returning an assertion object
        // with `ok: false` is a failed assertion step (never ok:true).
        if (isObjectLike(value) && value.ok === false) {
          const assertionDetail = typeof value.error === 'string' && value.error.length > 0
            ? `: ${value.error.slice(0, 400)}`
            : '';
          finishStep(index, 'eval', false, {
            error: `eval assertion failed${assertionDetail}`,
            result: boundStepEvalResult(value),
            elapsedMs: elapsed(),
          });
          continue;
        }
        finishStep(index, 'eval', true, { result: boundStepEvalResult(value), elapsedMs: elapsed() });
      } else if (step.type === 'advance') {
        // M998: deterministic virtual-clock frame pump. The plan resolves
        // frames/frameMs/ms/maxFrames/until (see step-clock.mjs); the page
        // expression pauses the boot host loop, scrubs
        // `boot.setVirtualTime(start + (i+1)*frameMs)` and drains
        // `boot.frameQueue` per frame, so game `update(dt)` sees exactly
        // `frameMs` regardless of SwiftShader wall speed. Surfaced results
        // also carry the r2 pump evidence (`scrubbed`/`drainedFrames`/
        // `loopPaused`/`loopRestarted`/`driverResynced`) so a live boot
        // (clock not scrubbed, `simNowMs` a wall reading) is visible to
        // consumers instead of silent. `frames: 0` + `until` (no nominal
        // duration) runs to `maxFrames` — pinned by the m998 wiring tests.
        const plan = resolveAdvancePlan(step);
        const budget = plan.until !== null
          ? Math.min(Math.max(plan.frames, 0) > 0 ? plan.frames : plan.maxFrames, plan.maxFrames)
          : plan.frames;
        const cappedBudget = Math.min(budget, STEP_ADVANCE_MAX_FRAMES_CAP);
        let advRes = null;
        let advError = null;
        try {
          await cdp.send('Runtime.evaluate', {
            expression: `window.__airSampleStepAdvance = ${JSON.stringify({ frames: plan.frames, frameMs: plan.frameMs, ms: plan.ms, exactMs: plan.exactMsTarget, maxFrames: plan.maxFrames, budget: cappedBudget, yieldBatch: STEP_ADVANCE_YIELD_BATCH })};`,
            returnByValue: true,
          }, sessionId);
          await cdp.send('Runtime.evaluate', {
            expression: `window.__airSampleStepAdvanceUntil = ${JSON.stringify(plan.until)};`,
            returnByValue: true,
          }, sessionId);
          advRes = await cdp.send('Runtime.evaluate', {
            expression: STEP_ADVANCE_EXPRESSION,
            awaitPromise: true,
            returnByValue: true,
          }, sessionId);
        } catch (err) {
          advError = err;
        }
        if (advError) {
          finishStep(index, 'advance', false, { error: String(advError.message || advError).slice(0, 500), elapsedMs: elapsed() });
          continue;
        }
        const advDetails = advRes && isObjectLike(advRes.exceptionDetails) ? advRes.exceptionDetails : null;
        if (advDetails) {
          const ex = isObjectLike(advDetails.exception) ? advDetails.exception : null;
          const msg = (ex && typeof ex.description === 'string' && ex.description) || advDetails.text || 'page exception';
          finishStep(index, 'advance', false, { error: String(msg).slice(0, 500), elapsedMs: elapsed() });
          continue;
        }
        const advValue = advRes && advRes.result ? advRes.result.value : null;
        if (!advValue || typeof advValue !== 'object') {
          finishStep(index, 'advance', false, { error: 'advance pump returned no result', elapsedMs: elapsed() });
          continue;
        }
        const framesRun = typeof advValue.framesRun === 'number' && Number.isFinite(advValue.framesRun)
          ? Math.trunc(advValue.framesRun) : 0;
        const simNowMs = typeof advValue.simNowMs === 'number' && Number.isFinite(advValue.simNowMs)
          ? advValue.simNowMs : null;
        const untilMet = advValue.untilMet === true;
        const untilError = typeof advValue.untilError === 'string' && advValue.untilError.length > 0
          ? advValue.untilError : null;
        const scrubbed = advValue.scrubbed === true;
        const drainedFrames = typeof advValue.drainedFrames === 'number' && Number.isFinite(advValue.drainedFrames) && advValue.drainedFrames >= 0
          ? Math.trunc(advValue.drainedFrames) : 0;
        const loopPaused = advValue.loopPaused === true;
        const loopRestarted = advValue.loopRestarted === true;
        const loopWasStarted = advValue.loopWasStarted === true;
        const driverResynced = advValue.driverResynced === true;
        const evidence = { scrubbed, drainedFrames, loopPaused, loopRestarted, loopWasStarted, driverResynced };
        const detail = `advanced ${framesRun} frame(s) x ${plan.frameMs}ms`
          + (untilMet ? ' (until met)' : '')
          + (scrubbed ? '' : ' (clock not scrubbed)');
        if (frozenStepsActive && frozenTimeline) {
          // M1485: account the advance step's actual virtual pump so the
          // post-steps delta (computed from the page's current instant) does
          // not double-add it. Nominal planned ms sits in perStepPumpsMs.
          const advStart = typeof advValue.startNowMs === 'number' && Number.isFinite(advValue.startNowMs) ? advValue.startNowMs : null;
          const advNow = typeof advValue.simNowMs === 'number' && Number.isFinite(advValue.simNowMs) ? advValue.simNowMs : null;
          const actualAdvanceMs = advStart !== null && advNow !== null ? Math.max(0, advNow - advStart) : 0;
          frozenTimeline.appliedStepPumpsMs[index] += actualAdvanceMs;
        }
        if (advValue.ok === true) {
          finishStep(index, 'advance', true, {
            detail, framesRun, simNowMs, untilMet, ...evidence, elapsedMs: elapsed(),
          });
        } else {
          finishStep(index, 'advance', false, {
            error: untilError || (typeof advValue.error === 'string' ? advValue.error : 'advance pump failed'),
            detail, framesRun, simNowMs, untilMet, ...evidence, elapsedMs: elapsed(),
          });
        }
        // M1485 P1-2 defensive re-pause: an advance step must never leave
        // the host loop running while frozen steps are active (the expression
        // itself only restarts a loop it stopped; this covers any boot that
        // somehow reports a running loop after the pump).
        if (frozenStepsActive && frozenTimeline) {
          const rePause = await pauseFrozenLoopInPage(cdp, sessionId);
          if (rePause && rePause.ok === true && rePause.stopped === true) {
            frozenTimeline.rePausedAfterAdvance = (frozenTimeline.rePausedAfterAdvance || 0) + 1;
          } else if (rePause && rePause.ok === false && typeof rePause.error === 'string'
            && rePause.error !== 'frozen-pause-unavailable' && rePause.error !== 'frozen-driver-unavailable') {
            frozenTimeline.error = frozenTimeline.error || `frozen re-pause failed: ${rePause.error}`;
          }
        }
      } else {
        finishStep(index, step.type, false, { error: `unsupported step type ${step.type}`, elapsedMs: elapsed() });
      }
    } catch (err) {
      finishStep(index, step.type, false, { error: String(err && err.message ? err.message : err).slice(0, 500), elapsedMs: elapsed() });
    }
  }

  // M1485: post-steps exact horizon pump + presenting render. Runs after the
  // step loop (even when a step failed, mirroring the original capture which
  // still pumps advanceMs before its final screenshot). Uses the page's
  // current virtual instant so explicit `advance` steps inside the sequence
  // are accounted for without double-pumping: delta = target - currentNow.
  if (frozenStepsActive && frozenTimeline) {
    try {
      const afterState = await readFrozenStateInPage(cdp, sessionId);
      if (afterState && afterState.ok === true && typeof afterState.nowMs === 'number' && Number.isFinite(afterState.nowMs)) {
        frozenTimeline.afterStepsVirtualMs = afterState.nowMs;
      }
      const postTarget = frozenTimeline.postStepsVirtualTarget;
      if (postTarget !== null && typeof frozenTimeline.afterStepsVirtualMs === 'number') {
        const delta = postTarget - frozenTimeline.afterStepsVirtualMs;
        if (delta > 1e-9) {
          const vp = await frozenPumpStep(delta);
          if (vp.used && vp.ok) {
            frozenTimeline.postStepsPumpedMs = delta;
          } else if (vp.used && !vp.ok) {
            frozenTimeline.error = `post-steps frozen pump failed: ${vp.error}`;
          } else {
            frozenTimeline.error = frozenTimeline.error || 'post-steps frozen pump unavailable';
          }
        } else if (delta < -1e-9) {
          frozenTimeline.overshootMs = -delta;
        }
      }
      // Present the pumped pose at the final instant before the screenshot.
      await frozenPresentNow();
      const finalState = await readFrozenStateInPage(cdp, sessionId);
      if (finalState && finalState.ok === true && typeof finalState.nowMs === 'number' && Number.isFinite(finalState.nowMs)) {
        frozenTimeline.finalVirtualMs = finalState.nowMs;
        if (postTarget !== null) {
          frozenTimeline.overshootMs = Math.max(0, finalState.nowMs - postTarget);
          frozenTimeline.withinOneFrame = frozenTimeline.overshootMs <= STEP_TIMELINE_DEFAULT_VIRTUAL_STEP_MS;
        }
      }
    } catch (err) {
      frozenTimeline.error = String(err && err.message ? err.message : err).slice(0, 300);
    }
  }

  const result = { steps, checkpoints, stepsPass: steps.every((s) => s.ok === true) && !timedOut, timedOut };
  if (frozenTimeline) result.virtualTimeline = frozenTimeline;
  return result;
}


/**
 * Capture evidence from a real Chrome via CDP. All child handles (CDP socket, Chrome process,
 * temp profile) are cleaned up in `finally`; failures throw with an attached `partial` snapshot
 * so the caller still writes a fail-closed report from whatever evidence exists.
 * `deps` supports injected `spawn`, `fetch`, `cdpFactory`, `WebSocket`, `sleep` for pure tests;
 * the default WebSocket resolves to host global WebSocket or the built-in Node 20 RFC 6455
 * client (`ws-client.mjs`).
 */
export async function captureSampleInChrome(options, deps = {}) {
  const spawnFn = deps.spawn || spawn;
  const fetchFn = deps.fetch || fetch;
  const cdpFactory = deps.cdpFactory || createCdpClient;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const tmpRoot = options.tempRoot || os.tmpdir();
  // M808: best-effort stale-profile sweep before creating ours (recorded
  // nowhere; dead-owner marker dirs only, never concurrent live runners).
  if (options.sweepStaleProfiles !== false) {
    try {
      sweepStaleRunnerProfiles({ tempRoot: tmpRoot });
    } catch { /* sweep is best-effort cleanup only */ }
  }
  const ownsUserDataDir = !options.userDataDir;
  const userDataDir = options.userDataDir || fs.mkdtempSync(path.join(tmpRoot, RUNNER_TEMP_PREFIX));
  // M808: record the owner pid in a freshly created profile so a later run
  // can sweep profiles orphaned by a killed runner (see
  // sweepStaleRunnerProfiles). Caller-owned dirs are never tagged or swept.
  if (ownsUserDataDir) {
    try {
      fs.writeFileSync(path.join(userDataDir, 'air-sample-runner.pid'), `${process.pid}\n`, 'utf8');
    } catch { /* marker is best-effort; missing marker simply never sweeps */ }
  }
  let profileCleanupResult = null;
  let returnedResult = null;
  const timeoutMs = positiveInt(options.timeoutMs, DEFAULT_RUNNER_TIMEOUT_MS);
  // M904: per-CDP-call timeout (explicit --cdp-timeout-ms wins; otherwise
  // scaled from the overall boot budget — never the old hard 10000ms cap for
  // functional sampling). Threaded into the CDP client factory and recorded
  // on the result so the report can surface the effective value.
  const cdpTimeoutMs = resolveCdpTimeoutMs(options);
  const width = positiveInt(options.width, DEFAULT_RUNNER_VIEWPORT.width);
  const height = positiveInt(options.height, DEFAULT_RUNNER_VIEWPORT.height);
  const dpr = positiveNumber(options.dpr, DEFAULT_RUNNER_VIEWPORT.dpr);

  const chromeArgs = applyDprToChromeArgs(buildChromeArgs({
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
    sample: null,
    probe: null,
    screenshotBytes: null,
    screenshot: null,
    consoleMessages: [],
    pageErrors: [],
    chromeVersion: null,
    timedOut: false,
    profileCleanup: null,
    profileCleanupKept: options.keepProfile === true,
    profileCleanupCallerOwned: !ownsUserDataDir,
    profileCleanupPath: userDataDir,
  };
  // M1485: tracks whether the in-page frozen boot loop was paused for the
  // scripted steps so the finally block always resumes it after the late poll.
  let frozenLoopPausedInPage = false;
  let cdpSessionId = null;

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
    cdp = cdpFactory(wsUrl, { callTimeoutMs: cdpTimeoutMs, WebSocket: WebSocketCtor });
    await cdp.connect();

    const targets = await cdp.send('Target.getTargets');
    const pageTarget = (targets.targetInfos || []).find((t) => t.type === 'page');
    if (!pageTarget) throw new Error('No page target found in Chrome');
    const attachedTarget = await cdp.send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true });
    const sessionId = attachedTarget && attachedTarget.sessionId ? attachedTarget.sessionId : null;
    cdpSessionId = sessionId;

    const consoleMessages = partial.consoleMessages;
    const pageErrors = partial.pageErrors;
    cdp.on('Runtime.consoleAPICalled', (p) => {
      const msg = normalizeConsoleMessage(p);
      if (msg.type === 'error') consoleMessages.push(msg);
    });
    cdp.on('Runtime.exceptionThrown', (p) => {
      pageErrors.push(normalizePageError(p));
    });
    cdp.on('Log.entryAdded', (p) => {
      const entry = (p && p.entry) || {};
      if (entry.level === 'error') {
        consoleMessages.push({ type: 'error', text: entry.text || 'log error' });
      }
    });

    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Log.enable', {}, sessionId);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile: false }, sessionId);

    // Wall-clock origin for the measured navigation->screenshot span
    // recorded as `wallToSettled` (recorded-only; never gates). Frozen-clock
    // runs still measure real wall time — the virtual timeline is the game's
    // render phase, not the host cost of producing the screenshot.
    const navigationWallMs = Date.now();
    await cdp.send('Page.navigate', { url: options.url }, sessionId);

    // Poll window.__airSample until ready, error, or deadline.
    const bootDeadline = Date.now() + timeoutMs;
    let sample = null;
    let timedOut = false;
    const pollExpression = [
      'JSON.stringify((() => {',
      '  const s = window.__airSample || null;',
      '  if (!s) return { present: false };',
      '  if (typeof s.refreshDiagnostics === "function") { try { s.refreshDiagnostics(); } catch (e) {} }',
      '  const errors = Array.isArray(s.runtimeErrors) ? s.runtimeErrors.slice(0, 32) : [];',
      '  return {',
      '    present: true,',
      '    ready: s.ready === true,',
      '    error: s.error || null,',
      '    diagnostics: s.diagnostics || null,',
      '    zeroDom: s.zeroDom || null,',
      '    frameCount: typeof s.frameCount === "number" ? s.frameCount : null,',
      '    mode: typeof s.mode === "string" ? s.mode : null,',
      '    baseUrl: typeof s.baseUrl === "string" ? s.baseUrl : null,',
      '    runtimeErrors: errors,',
      '    runtimeErrorCount: typeof s.runtimeErrorCount === "number" ? s.runtimeErrorCount : null,',
      '    webhostErrorCount: typeof s.webhostErrorCount === "number" ? s.webhostErrorCount : null,',
      '    qualityPin: s.qualityPin && typeof s.qualityPin === "object" ? s.qualityPin : { renderScale: null, autoQuality: null },',
      '    audioRequested: typeof s.audioRequested === "boolean" ? s.audioRequested : null,',
      '    embedded: typeof s.embedded === "boolean" ? s.embedded : null,',
      '    frozenClockMs: typeof s.frozenClockMs === "number" ? s.frozenClockMs : null,',
      '    pauseFrozenOnReady: typeof s.pauseFrozenOnReady === "boolean" ? s.pauseFrozenOnReady : null,',
      '    minGameAgeMs: typeof s.minGameAgeMs === "number" ? s.minGameAgeMs : null,',
      '    gameAgeMs: typeof s.gameAgeMs === "number" ? s.gameAgeMs : null,',
      '    gameAgePumpedFrames: typeof s.gameAgePumpedFrames === "number" ? s.gameAgePumpedFrames : null,',
      '    timings: s.timings && typeof s.timings === "object" ? s.timings : null,',
      '    wallToSettled: typeof s.wallToSettled === "number" ? s.wallToSettled : null,',
      '    bootOptions: s.bootOptions && typeof s.bootOptions === "object" ? s.bootOptions : null',
      '  };',
      '})())',
    ].join('\n');
    while (Date.now() < bootDeadline) {
      const evalRes = await cdp.send('Runtime.evaluate', { expression: pollExpression, returnByValue: true }, sessionId);
      const rawVal = evalRes && evalRes.result ? evalRes.result.value : null;
      const parsed = parseSamplePollValue(rawVal);
      if (parsed) {
        sample = parsed;
        partial.sample = sample;
        if (sample.ready) break;
        if (sample.error) break;
      }
      await sleep(100);
    }
    if (sample && sample.pauseFrozenOnReady === true) {
      // M1485 R3: the page paused its frozen boot loop at readiness for
      // frozen step-bearing timeline runs; ensure captureSampleInChrome's
      // finally resumes it after the screenshot even if step execution is
      // skipped or fails before returning a virtualTimeline record.
      frozenLoopPausedInPage = true;
    }
    if (!sample || sample.ready !== true) {
      timedOut = !(sample && sample.error);
      partial.timedOut = timedOut;
    }

    // Live page DOM probe (real document) for zero-DOM evidence.
    let probe = null;
    try {
      const probeRes = await cdp.send('Runtime.evaluate', {
        expression: 'JSON.stringify(window.__airSampleProbe ? window.__airSampleProbe() : null)',
        returnByValue: true,
      }, sessionId);
      const rawProbe = probeRes && probeRes.result ? probeRes.result.value : null;
      if (typeof rawProbe === 'string' && rawProbe.length > 0) {
        probe = JSON.parse(rawProbe);
      }
    } catch {
      probe = null;
    }
    partial.probe = probe;

    // M921: scripted steps run AFTER the ready poll (and the zero-DOM probe)
    // and BEFORE the final screenshot so the capture reflects the stepped
    // game state (menus navigated, HUD visible). Step failures never throw:
    // they are recorded and the capture continues fail-closed as before.
    let stepsResult = null;
    const stepsInput = Array.isArray(options.__sanitizedSteps)
      ? options.__sanitizedSteps
      : (options.steps === undefined ? null : sanitizeSteps(options.steps));
    if (Array.isArray(stepsInput)) {
      // M1485: frozen-clock steps pump context. When the page reported a
      // frozen clock seed, executeRunnerSteps pauses the boot host loop,
      // pumps wait/click-settle/screenshot settles by exact virtual ms, and
      // pumps the post-steps target (resolved from options.__frozenTimeline /
      // options.advanceMs / options.postStepsVirtualTarget) before the final
      // screenshot. The host loop is resumed in finally after the late poll.
      const resolvedTimeline = isObjectLike(options.__frozenTimeline)
        ? options.__frozenTimeline
        : resolveFrozenTimelineOptions(options, stepsInput);
      const frozenPumpCtx = sample && typeof sample.frozenClockMs === 'number' && Number.isFinite(sample.frozenClockMs)
        ? {
          enabled: true,
          seedMs: sample.frozenClockMs,
          postStepsVirtualTarget: resolvedTimeline
            ? resolvedTimeline.postStepsVirtualTarget
            : sanitizePostStepsVirtualTarget(options.postStepsVirtualTarget),
          expectedTotalVirtualMs: resolvedTimeline ? resolvedTimeline.expectedTotalVirtualMs : null,
          preStepsMinGameAgeMs: resolvedTimeline ? resolvedTimeline.preStepsMinGameAgeMs : null,
          virtualStepMs: resolvedTimeline ? resolvedTimeline.virtualStepMs : STEP_TIMELINE_DEFAULT_VIRTUAL_STEP_MS,
          perStepPumpsMs: resolvedTimeline ? resolvedTimeline.perStepPumpsMs.slice() : null,
        }
        : null;
      try {
        stepsResult = await executeRunnerSteps({
          cdp,
          sessionId,
          width,
          height,
          outDir: options.outDir || null,
          stepsTimeoutMs: options.stepsTimeoutMs,
          sleep,
          settleStableReads: options.settleStableReads,
          settleMaxPolls: options.settleMaxPolls,
          settleMs: options.settleMs,
          stepScreenshotSettleMs: options.stepScreenshotSettleMs,
          frozenPump: frozenPumpCtx,
        }, stepsInput, Date.now());
      } catch (err) {
        stepsResult = {
          steps: stepsInput.map((entry, i) => shapeStepResult({
            index: i,
            type: (entry && entry.ok && entry.step ? entry.step.type : ((entry && entry.rawType) || 'unknown')),
            ok: false,
            error: `steps engine failed: ${err && err.message ? err.message : String(err)}`,
            elapsedMs: 0,
          })),
          checkpoints: [],
          stepsPass: false,
          timedOut: false,
        };
      }
      partial.steps = stepsResult.steps;
      partial.checkpoints = stepsResult.checkpoints;
      partial.stepsTimedOut = stepsResult.timedOut === true;
      partial.stepsCount = stepsInput.length;
      if (isObjectLike(stepsResult.virtualTimeline)) {
        partial.frozenTimeline = stepsResult.virtualTimeline;
        if (stepsResult.virtualTimeline.loopPaused === true) frozenLoopPausedInPage = true;
      }
    }

    // Screenshot after a compositor-presented frame (retry + canvas toDataURL fallback).
    // Capture provenance (`via`, `attempts`, `errors`) travels into the report so a fallback
    // rescue or a fail-closed empty capture is auditable instead of silently swallowed.
    let screenshotBytes = null;
    let screenshotMeta = { via: null, fallback: false, attempts: 0, errors: [], stageBacking: { width: null, height: null, canvasId: null }, settle: { stable: null, polls: null }, settleMs: sanitizeSettleMs(options.settleMs) ?? 0 };
    try {
      const shot = await captureSampleScreenshot(cdp, sessionId, {
        settleStableReads: options.settleStableReads,
        settleMaxPolls: options.settleMaxPolls,
        settleMs: options.settleMs,
        sleep,
      });
      screenshotBytes = shot && shot.bytes instanceof Uint8Array && shot.bytes.byteLength > 0 ? shot.bytes : null;
      if (shot && typeof shot === 'object') {
        screenshotMeta = {
          via: typeof shot.via === 'string' ? shot.via : null,
          fallback: shot.fallback === true || shot.via === 'canvas-toDataURL',
          attempts: typeof shot.attempts === 'number' && Number.isFinite(shot.attempts) ? shot.attempts : 0,
          errors: Array.isArray(shot.errors) ? shot.errors.slice(0, 8) : [],
          stageBacking: isObjectLike(shot.stageBacking) ? shot.stageBacking : { width: null, height: null, canvasId: null },
          settle: isObjectLike(shot.settle) ? shot.settle : { stable: null, polls: null },
          settleMs: sanitizeSettleMs(typeof shot.settleMs === 'number' ? shot.settleMs : options.settleMs) ?? 0,
        };
      }
    } catch (err) {
      screenshotBytes = null;
      screenshotMeta = {
        via: null,
        fallback: false,
        attempts: 0,
        errors: [err && err.message ? String(err.message) : String(err)],
        stageBacking: { width: null, height: null, canvasId: null },
        settle: { stable: null, polls: null },
        settleMs: sanitizeSettleMs(options.settleMs) ?? 0,
      };
    }
    partial.screenshotBytes = screenshotBytes;
    partial.screenshot = screenshotMeta;
    // Measured wall span: navigation start -> screenshot attempt settled
    // (bytes in hand or capture failed). Recorded-only; the span is only
    // published when screenshot bytes were actually captured.
    const settledWallToSettledMs = screenshotBytes && screenshotBytes.byteLength > 0
      ? Math.max(0, Date.now() - navigationWallMs)
      : null;
    if (settledWallToSettledMs !== null) partial.wallToSettled = settledWallToSettledMs;
    if (sample && isObjectLike(screenshotMeta.stageBacking)) {
      sample.stageBacking = screenshotMeta.stageBacking;
      if (settledWallToSettledMs !== null) sample.wallToSettled = settledWallToSettledMs;
      partial.sample = sample;
    }

    // Re-poll the live sample after the screenshot wait so post-ready runtime failures
    // (e.g. a game loop that throws on a later frame) are collected before the report.
    try {
      const lateRes = await cdp.send('Runtime.evaluate', { expression: pollExpression, returnByValue: true }, sessionId);
      const late = parseSamplePollValue(lateRes && lateRes.result ? lateRes.result.value : null);
      if (late && sample) {
        if (!sample.error && late.error) sample.error = late.error;
        if (late.diagnostics) sample.diagnostics = late.diagnostics;
        if (typeof late.frameCount === 'number') sample.frameCount = late.frameCount;
        if (typeof late.mode === 'string' && late.mode) sample.mode = late.mode;
        if (late.runtimeErrors.length >= (sample.runtimeErrors || []).length) sample.runtimeErrors = late.runtimeErrors;
        if (typeof late.runtimeErrorCount === 'number') sample.runtimeErrorCount = Math.max(late.runtimeErrorCount, sample.runtimeErrorCount || 0);
        if (typeof late.webhostErrorCount === 'number') sample.webhostErrorCount = Math.max(late.webhostErrorCount, sample.webhostErrorCount || 0);
        if (isObjectLike(late.qualityPin)) sample.qualityPin = late.qualityPin;
        if (typeof late.audioRequested === 'boolean') sample.audioRequested = late.audioRequested;
        if (typeof late.embedded === 'boolean') sample.embedded = late.embedded;
        if (typeof late.frozenClockMs === 'number') sample.frozenClockMs = late.frozenClockMs;
        if (typeof late.minGameAgeMs === 'number') sample.minGameAgeMs = late.minGameAgeMs;
        if (typeof late.gameAgeMs === 'number') sample.gameAgeMs = late.gameAgeMs;
        if (typeof late.gameAgePumpedFrames === 'number') sample.gameAgePumpedFrames = late.gameAgePumpedFrames;
        if (isObjectLike(late.bootOptions)) sample.bootOptions = late.bootOptions;
        // Keep the runner-measured wall span (the in-page value, when a
        // future boot publishes one, never overwrites the host measurement).
        if (typeof sample.wallToSettled !== 'number' && typeof late.wallToSettled === 'number') {
          sample.wallToSettled = late.wallToSettled;
        }
        partial.sample = sample;
      }
    } catch {
      // Keep the pre-screenshot sample snapshot.
    }

    const result = {
      chromePath: options.chromePath,
      chromeVersion,
      chromeArgs,
      cdpTimeoutMs,
      settleMs: sanitizeSettleMs(options.settleMs) ?? 0,
      dpr,
      sample,
      probe,
      screenshotBytes,
      screenshot: screenshotMeta,
      consoleMessages,
      pageErrors,
      timedOut,
      steps: stepsResult ? stepsResult.steps : null,
      checkpoints: stepsResult ? stepsResult.checkpoints : null,
      stepsPass: stepsResult ? stepsResult.stepsPass : null,
      stepsTimedOut: stepsResult ? stepsResult.timedOut === true : false,
      stepsCount: stepsResult ? stepsResult.steps.length : 0,
      ...(typeof partial.wallToSettled === 'number' ? { wallToSettled: partial.wallToSettled } : {}),
      ...(isObjectLike(partial.frozenTimeline) ? { frozenTimeline: partial.frozenTimeline } : {}),
      profileCleanup: null,
      profileCleanupKept: options.keepProfile === true,
      profileCleanupCallerOwned: !ownsUserDataDir,
      profileCleanupPath: userDataDir,
      stderrTail: stderrText.slice(-400),
    };
    // M808: cleanup runs in `finally` after this value is built; keep the
    // live ref so the finally block can attach the removal result before
    // the caller reads it (return-value mutation through a shared ref).
    returnedResult = result;
    return result;
  } catch (err) {
    if (err && typeof err === 'object') {
      if (!err.partial) {
        err.partial = { ...partial, stderrTail: stderrText.slice(-400) };
      } else {
        err.partial = {
          sample: partial.sample ?? err.partial.sample ?? null,
          probe: partial.probe ?? err.partial.probe ?? null,
          screenshotBytes: partial.screenshotBytes ?? err.partial.screenshotBytes ?? null,
          screenshot: partial.screenshot ?? err.partial.screenshot ?? null,
          consoleMessages: partial.consoleMessages.length ? [...partial.consoleMessages] : (err.partial.consoleMessages || []),
          pageErrors: partial.pageErrors.length ? [...partial.pageErrors] : (err.partial.pageErrors || []),
          chromeVersion: partial.chromeVersion ?? err.partial.chromeVersion ?? null,
          timedOut: partial.timedOut === true || err.partial.timedOut === true,
          steps: partial.steps ?? err.partial.steps ?? null,
          checkpoints: partial.checkpoints ?? err.partial.checkpoints ?? null,
          stepsTimedOut: partial.stepsTimedOut === true || err.partial.stepsTimedOut === true,
          stepsCount: partial.stepsCount ?? err.partial.stepsCount ?? 0,
          // M16: keep the runner wall span on the timeout/partial path too
          // (it was only spread on the success result, so a timed-out run's
          // report lost the one wall span that was actually measured).
          ...((typeof partial.wallToSettled === 'number' && Number.isFinite(partial.wallToSettled) && partial.wallToSettled >= 0)
            || (typeof err.partial.wallToSettled === 'number' && Number.isFinite(err.partial.wallToSettled) && err.partial.wallToSettled >= 0)
            ? { wallToSettled: (typeof partial.wallToSettled === 'number' && Number.isFinite(partial.wallToSettled) && partial.wallToSettled >= 0)
                ? partial.wallToSettled
                : err.partial.wallToSettled }
            : {}),
          ...(isObjectLike(partial.frozenTimeline) || isObjectLike(err.partial.frozenTimeline)
            ? { frozenTimeline: partial.frozenTimeline ?? err.partial.frozenTimeline ?? null }
            : {}),
          profileCleanup: partial.profileCleanup ?? err.partial.profileCleanup ?? null,
          profileCleanupKept: partial.profileCleanupKept === true || err.partial.profileCleanupKept === true,
          profileCleanupCallerOwned: partial.profileCleanupCallerOwned === true || err.partial.profileCleanupCallerOwned === true,
          profileCleanupPath: partial.profileCleanupPath ?? err.partial.profileCleanupPath ?? null,
          stderrTail: err.partial.stderrTail || stderrText.slice(-400),
        };
      }
    }
    throw err;
  } finally {
    // M1485: resume the frozen boot host loop paused for scripted steps
    // (after the final screenshot and late sample poll so no host rAF tick
    // could drift the captured virtual instant).
    if (frozenLoopPausedInPage && cdp) {
      try {
        await cdp.send('Runtime.evaluate', { expression: STEP_FROZEN_RESUME_EXPRESSION, returnByValue: true }, cdpSessionId);
      } catch { /* best-effort resume before teardown */ }
      frozenLoopPausedInPage = false;
    }
    try { if (cdp) cdp.close(); } catch { /* ignore */ }
    try {
      await terminateChromeChild(child, exitPromise, options.killTimeoutMs ?? 3000, { spawnError, exited });
    } catch { /* ignore */ }
    if (ownsUserDataDir && !options.keepProfile) {
      try {
        profileCleanupResult = removeDirWithRetry(userDataDir);
      } catch {
        profileCleanupResult = null;
      }
      partial.profileCleanup = profileCleanupResult;
      partial.profileCleanupKept = false;
      partial.profileCleanupCallerOwned = false;
      partial.profileCleanupPath = userDataDir;
    } else {
      partial.profileCleanup = null;
      partial.profileCleanupKept = options.keepProfile === true;
      partial.profileCleanupCallerOwned = !ownsUserDataDir;
      partial.profileCleanupPath = userDataDir;
    }
    if (returnedResult && typeof returnedResult === 'object') {
      returnedResult.profileCleanup = partial.profileCleanup;
      returnedResult.profileCleanupKept = partial.profileCleanupKept;
      returnedResult.profileCleanupCallerOwned = partial.profileCleanupCallerOwned;
      returnedResult.profileCleanupPath = partial.profileCleanupPath;
    }
  }
}

export function buildRunnerUrl(serverUrl, options) {
  const params = new URLSearchParams();
  if (options.gameId) params.set('game', options.gameId);
  params.set('width', String(positiveInt(options.width, DEFAULT_RUNNER_VIEWPORT.width)));
  params.set('height', String(positiveInt(options.height, DEFAULT_RUNNER_VIEWPORT.height)));
  params.set('dpr', String(positiveNumber(options.dpr, DEFAULT_RUNNER_VIEWPORT.dpr)));
  // M1485 P1-1: frozen step-bearing timeline runs default min-frames to 1
  // when the caller left minFrames unset (explicit minFrames always wins).
  const urlTimeline = isObjectLike(options.__frozenTimeline)
    ? options.__frozenTimeline
    : resolveFrozenTimelineOptions(options, Array.isArray(options.__sanitizedSteps) ? options.__sanitizedSteps : null);
  params.set('min-frames', String(resolveEffectiveMinFrames(options, urlTimeline)));
  // M1485 R3: pause-frozen-on-ready for frozen step-bearing timeline runs
  // only (perStepPumpsMs.length > 0): the page stops its frozen boot frame
  // loop at readiness BEFORE sample.ready is published, so host rAF ticks
  // during the runner's ready poll + DOM probe window cannot advance the
  // frozen clock past the seed. Zero-step legacy frozen runs never receive
  // this query parameter.
  const pauseFrozenOnReady = isObjectLike(urlTimeline)
    && Array.isArray(urlTimeline.perStepPumpsMs)
    && urlTimeline.perStepPumpsMs.length > 0;
  if (pauseFrozenOnReady) params.set('pause-frozen-on-ready', '1');
  params.set('timeout-ms', String(positiveInt(options.timeoutMs, DEFAULT_RUNNER_TIMEOUT_MS)));
  params.set('script-errors', options.scriptErrors === 'record' ? 'record' : 'throw');
  params.set('preserve-drawing-buffer', options.preserveDrawingBuffer === false ? '0' : '1');
  if (typeof options.pinRenderScale === 'number' && Number.isFinite(options.pinRenderScale)) {
    params.set('pin-render-scale', String(options.pinRenderScale));
  }
  if (typeof options.pinAutoQuality === 'boolean') {
    params.set('pin-auto-quality', options.pinAutoQuality ? '1' : '0');
  }
  // M812: hold clock on request only (default off mirrors the boot default);
  // audio opt-out only (`--no-audio` / `audio: false`) — the default install is
  // left implicit so the runner page's resolved default applies.
  if (options.holdClockWhileMediaGated === true) {
    params.set('hold-clock', '1');
  }
  if (options.audio === false) {
    params.set('audio', '0');
  }
  // M816 (M796 gap #4): standalone presentation on request only
  // (`--standalone` / `embedded: false`) — the default embedded presentation
  // stays implicit so the runner page's resolved default applies.
  if (options.embedded === false || options.standalone === true) {
    params.set('embedded', '0');
  }
  // M816 (M796 gap #5): frozen-clock pin on request only (sanitised numeric
  // seed; `--no-frozen-clock` leaves the live clock implicit).
  const frozenClockMs = sanitizeFrozenClockMs(options.frozenClockMs);
  if (frozenClockMs !== null) {
    params.set('frozen-clock', String(frozenClockMs));
  }
  // M938: game-age gate on request only (sanitised; 0/default stays
  // implicit so the runner page's resolved default applies). M1485: an
  // explicit pre-steps readiness gate (`preStepsMinGameAgeMs`) wins over the
  // legacy `minGameAgeMs` value for the runner URL.
  const explicitPreStepsAge = sanitizeMinGameAgeMs(options.preStepsMinGameAgeMs);
  const minGameAgeMs = explicitPreStepsAge !== null ? explicitPreStepsAge : sanitizeMinGameAgeMs(options.minGameAgeMs);
  if (minGameAgeMs !== null && minGameAgeMs > 0) {
    params.set('min-game-age-ms', String(minGameAgeMs));
  }
  // M921: storage preset from scripted steps — seeded in-page before game
  // scripts run. Only a non-empty sanitised preset is spelled into the URL.
  const preset = options.storagePreset;
  if (preset && typeof preset === 'object'
    && ((preset.localStorage && Object.keys(preset.localStorage).length > 0)
      || (preset.sessionStorage && Object.keys(preset.sessionStorage).length > 0))) {
    params.set('preset', JSON.stringify({
      localStorage: preset.localStorage || {},
      sessionStorage: preset.sessionStorage || {},
    }));
  }
  return `${serverUrl.replace(/\/+$/, '')}/runner?${params.toString()}`;
}

/**
 * Full sample-run orchestration. Returns `{ report, exitCode, reportPath, screenshotPath }`.
 * Always writes the report (fail-closed) except for usage refusals (exit code 2, no write).
 * `deps.captureFn` / `deps.acquireSlotFn` / `deps.startServerFn` allow pure tests to run the
 * whole flow with fakes and no Chrome.
 */
export async function runSample(options = {}, deps = {}) {
  const gameId = validateGameId(options.gameId || 'brick-breaker');
  const outPaths = resolveSampleOutputPaths({ ...options, gameId });
  const protectedDirs = protectedSampleInputDirs(options, gameId);
  assertReportPathAllowed(outPaths.reportPath, { protectedDirs });
  assertReportPathAllowed(outPaths.screenshotPath, { protectedDirs });

  // M921: parse scripted steps BEFORE slot/server/chrome work so a missing
  // file, invalid JSON, or non-array steps fails as a usage refusal
  // (exit-2 class) without launching anything.
  const loadedSteps = loadStepsSource(options, deps);
  const sanitizedSteps = loadedSteps ? sanitizeSteps(loadedSteps.steps) : null;
  const storagePreset = sanitizedSteps ? extractStoragePreset(sanitizedSteps) : null;
  const effectiveOptions = {
    ...options,
    ...(sanitizedSteps ? { __sanitizedSteps: sanitizedSteps, stepsCount: sanitizedSteps.length } : {}),
    ...(storagePreset && (Object.keys(storagePreset.localStorage).length > 0
      || Object.keys(storagePreset.sessionStorage).length > 0)
      ? { storagePreset }
      : {}),
    outDir: outPaths.outDir,
    screenshotPath: outPaths.screenshotPath,
  };
  // M1485: resolve the frozen-clock steps timeline once (before the runner
  // URL is built) so the boot readiness gate receives ONLY the pre-steps
  // target (min-game-age-ms) while the post-steps target rides into
  // captureSampleInChrome -> executeRunnerSteps. Unset/legacy invocations
  // (no advanceMs/postStepsVirtualTarget/virtualTimeline) resolve to null
  // and keep their documented `--min-game-age-ms` behavior.
  const resolvedFrozenTimeline = resolveFrozenTimelineOptions(effectiveOptions, sanitizedSteps);
  if (resolvedFrozenTimeline) {
    effectiveOptions.__frozenTimeline = resolvedFrozenTimeline;
    effectiveOptions.preStepsMinGameAgeMs = resolvedFrozenTimeline.preStepsMinGameAgeMs;
    effectiveOptions.minGameAgeMs = resolvedFrozenTimeline.preStepsMinGameAgeMs;
    effectiveOptions.postStepsVirtualTarget = resolvedFrozenTimeline.postStepsVirtualTarget;
    // M1485 P1-1: frozen step-bearing cells default minFrames to 1 when the
    // caller did not set it (seed frame only -> first click at seed).
    if (effectiveOptions.minFrames === undefined || effectiveOptions.minFrames === null) {
      effectiveOptions.minFrames = resolveEffectiveMinFrames(effectiveOptions, resolvedFrozenTimeline);
    }
  }

  const writeOutputs = (report, screenshotBytes) => {
    fs.mkdirSync(path.dirname(outPaths.reportPath), { recursive: true });
    fs.writeFileSync(outPaths.reportPath, stableStringify(report) + '\n', 'utf8');
    if (screenshotBytes && screenshotBytes.byteLength > 0) {
      fs.mkdirSync(path.dirname(outPaths.screenshotPath), { recursive: true });
      fs.writeFileSync(outPaths.screenshotPath, screenshotBytes);
    }
  };

  const env = options.env || process.env;
  const chromeResolution = resolveChromePath({
    chromePath: options.chromePath,
    env,
    existsSync: options.existsSync,
    statSync: options.statSync,
  });
  if (!chromeResolution.ok && !deps.captureFn) {
    const report = buildSampleReport({
      gameId,
      chromePath: null,
      sample: null,
      probe: null,
      screenshotBytes: null,
      consoleMessages: [],
      pageErrors: [],
      runnerError: `chrome-path-fail-closed: ${chromeResolution.reason}`,
    }, effectiveOptions);
    report.chromePathCandidate = chromeResolution.path;
    writeOutputs(report, null);
    return { report, exitCode: 1, reportPath: outPaths.reportPath, screenshotPath: outPaths.screenshotPath };
  }

  const acquireSlotFn = deps.acquireBrowserSlot || acquireBrowserSlot;
  const slot = await acquireSlotFn({
    mainRoot: options.mainRoot,
    cwd: options.cwd || process.cwd(),
    ignoreBrowserLocks: options.ignoreBrowserLocks === true,
    maxSlots: options.maxSlots ?? 2,
    slotWaitMs: options.slotWaitMs ?? 0,
    owner: 'air-sample-runner-m553',
  });
  if (!slot.ok) {
    const report = buildSampleReport({
      gameId,
      chromePath: chromeResolution.ok ? chromeResolution.path : (options.chromePath || null),
      sample: null,
      probe: null,
      screenshotBytes: null,
      consoleMessages: [],
      pageErrors: [],
      runnerError: `browser-slot-guard-refused: ${slot.reason}`,
    }, effectiveOptions);
    writeOutputs(report, null);
    return { report, exitCode: 1, reportPath: outPaths.reportPath, screenshotPath: outPaths.screenshotPath, slot };
  }

  let server = null;
  let captured = null;
  let report;
  let screenshotBytesOut = null;
  try {
    const startServerFn = deps.startServerFn || startSampleServer;
    server = await startServerFn({
      gameId,
      gameDir: options.gameDir,
      gamesRoot: options.gamesRoot,
      port: 0,
      host: '127.0.0.1',
      systemFonts: options.systemFonts === true,
      ...(typeof options.fontsDir === 'string' && options.fontsDir.length > 0 ? { fontsDir: options.fontsDir } : {}),
    });
    const url = buildRunnerUrl(server.url, { ...effectiveOptions, gameId });

    if (deps.captureFn) {
      captured = await deps.captureFn({ ...effectiveOptions, gameId, chromePath: chromeResolution.ok ? chromeResolution.path : (options.chromePath || null), url, serverUrl: server.url });
    } else {
      captured = await captureSampleInChrome({ ...effectiveOptions, gameId, chromePath: chromeResolution.path, url }, deps);
    }
    if (captured && captured.screenshotBytes) screenshotBytesOut = captured.screenshotBytes;

    report = buildSampleReport({
      gameId,
      baseUrl: server.url,
      chromePath: (captured && captured.chromePath) || chromeResolution.path || null,
      chromeVersion: (captured && captured.chromeVersion) || null,
      sample: (captured && captured.sample) || null,
      probe: (captured && captured.probe) || null,
      stageBacking: (captured && captured.screenshot && isObjectLike(captured.screenshot.stageBacking))
        ? captured.screenshot.stageBacking
        : null,
      screenshotBytes: screenshotBytesOut,
      screenshot: (captured && captured.screenshot) || null,
      consoleMessages: (captured && captured.consoleMessages) || [],
      pageErrors: (captured && captured.pageErrors) || [],
      profileCleanup: (captured && isObjectLike(captured.profileCleanup)) ? captured.profileCleanup : null,
      profileCleanupKept: captured && captured.profileCleanupKept === true,
      profileCleanupCallerOwned: captured && captured.profileCleanupCallerOwned === true,
      profileCleanupPath: (captured && typeof captured.profileCleanupPath === 'string') ? captured.profileCleanupPath : null,
      timedOut: captured && captured.timedOut === true,
      steps: (captured && Array.isArray(captured.steps)) ? captured.steps : null,
      checkpoints: (captured && Array.isArray(captured.checkpoints)) ? captured.checkpoints : null,
      stepsTimedOut: captured && captured.stepsTimedOut === true,
      ...(captured && isObjectLike(captured.frozenTimeline) ? { frozenTimeline: captured.frozenTimeline } : {}),
    }, effectiveOptions);
  } catch (err) {
    const partial = err && typeof err === 'object' && err.partial && typeof err.partial === 'object' ? err.partial : {};
    if (partial.screenshotBytes) screenshotBytesOut = partial.screenshotBytes;
    report = buildSampleReport({
      gameId,
      baseUrl: server ? server.url : null,
      chromePath: chromeResolution.ok ? chromeResolution.path : (options.chromePath || null),
      chromeVersion: typeof partial.chromeVersion === 'string' ? partial.chromeVersion : null,
      sample: partial.sample || null,
      probe: partial.probe || null,
      stageBacking: partial.screenshot && isObjectLike(partial.screenshot.stageBacking)
        ? partial.screenshot.stageBacking
        : null,
      screenshotBytes: partial.screenshotBytes || null,
      screenshot: partial.screenshot || null,
      consoleMessages: Array.isArray(partial.consoleMessages) ? partial.consoleMessages : [],
      pageErrors: Array.isArray(partial.pageErrors) ? partial.pageErrors : [],
      profileCleanup: isObjectLike(partial.profileCleanup) ? partial.profileCleanup : null,
      profileCleanupKept: partial.profileCleanupKept === true,
      profileCleanupCallerOwned: partial.profileCleanupCallerOwned === true,
      profileCleanupPath: typeof partial.profileCleanupPath === 'string' ? partial.profileCleanupPath : null,
      timedOut: partial.timedOut === true,
      // M16: thread the partial wall span into the fail-closed report so a
      // timeout still records wallToSettled instead of dropping it.
      ...(typeof partial.wallToSettled === 'number' && Number.isFinite(partial.wallToSettled) && partial.wallToSettled >= 0
        ? { wallToSettled: partial.wallToSettled }
        : {}),
      steps: Array.isArray(partial.steps) ? partial.steps : null,
      checkpoints: Array.isArray(partial.checkpoints) ? partial.checkpoints : null,
      stepsTimedOut: partial.stepsTimedOut === true,
      ...(isObjectLike(partial.frozenTimeline) ? { frozenTimeline: partial.frozenTimeline } : {}),
      runnerError: err && err.message ? err.message : String(err),
    }, effectiveOptions);
    if (err && err.code) report.captureErrorCode = String(err.code);
  } finally {
    if (server) {
      try { await server.close(); } catch { /* ignore */ }
    }
    if (slot && typeof slot.release === 'function') {
      try { await slot.release(); } catch { /* ignore */ }
    }
  }

  writeOutputs(report, screenshotBytesOut);
  return { report, exitCode: report.pass ? 0 : 1, reportPath: outPaths.reportPath, screenshotPath: outPaths.screenshotPath, slot };
}

if (process.argv[1] && path.resolve(process.argv[1]) === MODULE_PATH) {
  (async () => {
    let options;
    try {
      options = parseSampleArgs(process.argv.slice(2));
    } catch (err) {
      console.error(err && err.message ? err.message : String(err));
      console.error(formatSampleHelp());
      process.exit(2);
      return;
    }
    if (options.help) {
      console.log(formatSampleHelp());
      process.exit(0);
      return;
    }
    try {
      const result = await runSample(options);
      console.log(stableStringify({
        pass: result.report.pass,
        ok: result.report.ok,
        exitCode: result.exitCode,
        gameId: result.report.gameId,
        diagnostics: result.report.diagnostics,
        zeroDom: { pass: result.report.zeroDom.pass, probe: result.report.zeroDom.probe },
        console: { consoleErrorCount: result.report.console.consoleErrorCount, pageErrorCount: result.report.console.pageErrorCount },
        stepsPass: result.report.stepsPass,
        steps: result.report.steps,
        checkpoints: result.report.checkpoints,
        pixel: result.report.pixel ?? null,
        screenshot: result.report.screenshot,
        failedChecks: result.report.failedChecks,
        reasons: result.report.reasons.slice(0, 10),
        reportPath: result.reportPath,
        screenshotPath: result.screenshotPath,
      }));
      process.exit(result.exitCode);
    } catch (err) {
      if (err && (err.code === 'AIR_SAMPLE_STEPS_INVALID'
        || (typeof err.message === 'string' && /refusing to write|refusing to overwrite|gameId must|must match/.test(err.message)))) {
        console.error(err.message);
        process.exit(2);
        return;
      }
      console.error(err && err.stack ? err.stack : String(err));
      process.exit(1);
    }
  })();
}
