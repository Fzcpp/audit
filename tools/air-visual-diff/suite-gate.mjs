/**
 * Sequential multi-game visual + structural regression gate (M1251).
 *
 * Runs the AIR sample runner once per suite entry (strictly sequentially —
 * exactly one Chrome at a time, `options.concurrency` is forced to 1), then
 * gates each entry fail-closed on:
 *   - scripted steps: `stepsPass !== false` (the runner report's `stepsPass`,
 *     or a top-level `stepsPass` / `steps` alias on injected results),
 *   - zero page/console errors (runner `report.console` counts, or flat
 *     `consoleErrorCount` / `pageErrorCount` / `errors` aliases),
 *   - boot mode: `diagnostics.mode` (or flat `mode`) must equal
 *     `entry.modeExpect` when specified (e.g. `webgl2-3d` for 3D games — a
 *     `canvas2d` fallback is a hard fail),
 *   - optional `entry.expectEval` JSON predicate over the run's eval
 *     evidence (e.g. a critical button rect with `width > 0 &&
 *     height > 0` and computed `display != none`). Evidence comes from the
 *     direct aliases (`expectEvalResult` / `evalResult` / `expectEval` on the
 *     run result, or on `report`) or — the real air-sample-runner shape —
 *     from `eval`-typed steps in `report.steps.list[].result` (the runner's
 *     `boundStepEvalResult` JSON string, decoded here). Evidence must match
 *     every predicate key, with `ok !== false` and, when present,
 *     `width`/`height` > 0 and `display !== 'none'`. When an entry sets
 *     `expectEvalExpr` (aliases `expectEvalExpression` / `evalExpr`), the
 *     default `runSample` injects a trailing `eval` step evaluating that
 *     expression in the game document (merged with `stepsPath` steps when
 *     present) and adopts the last eval step's result as
 *     `run.expectEvalResult`; without an expression, an eval step already in
 *     `stepsPath` supplies the evidence, and a missing eval result always
 *     fails closed,
 *   - and, per screen, `tol24 <= tol24Max` and `meanAbs <= meanAbsMax` where
 *     `tol24` is the fraction of pixels whose max per-channel delta exceeds
 *     24 (the reference PNG diff at tolerance 24) and `meanAbs` is the mean
 *     absolute per-channel delta — always from the injectable
 *     `compareImages(actualPng, expectedPng)` dep (default: decode both PNGs
 *     via air-gate `computeDiffStats` at tolerance 24). A screen requires a
 *     reference PNG (`originalPng`, or `--ref-dir` resolution); a
 *     self-asserted `screen.verdict` is never trusted and cannot bypass the
 *     comparison, and a compareImages call that yields no object-like stats
 *     with numeric `tol24` + `meanAbs` fails closed (a falsy return is never
 *     a pass).
 *
 * An entry passes iff all of its checks pass and every screen passes. The
 * suite aggregates into `<outDir>/suite-gate-report.json` (schema
 * `air-visual-diff-suite/1`, deterministic: no timestamps, sorted keys) and
 * a Chinese Markdown summary `<outDir>/suite-gate-report.md`. The CLI exits
 * 0 iff every entry passes, 1 otherwise, 2 on usage/config refusal.
 *
 *   node tools/air-visual-diff/suite-gate.mjs
 *     [--out-dir <out/...>] [--ref-dir <dir>] [--config <file.json>]
 *     [--game <id>]... [--fail-fast] [--help]
 *
 * `--ref-dir` makes `screen.originalPng` default to
 * `<ref-dir>/<gameId>/<screenName>.png` (overridable per screen via
 * `originalPng`; `--config` entries may also carry `referenceDir`).
 * `--config <file.json>` loads `{ entries: [...] }` (or a bare entries
 * array); without it the built-in `DEFAULT_SUITE` runs (optionally filtered
 * by repeatable `--game <id>`).
 *
 * In-process API: `runSuiteGate(options, deps)` — `deps.runSample(entry)`
 * and `deps.compareImages(actualPng, expectedPng)` are injectable so tests
 * run hermetically in pure Node with no Chrome. The default `runSample`
 * wraps `tools/air-sample-runner/run-sample.mjs` `runSample`, forwarding the
 * entry's `gameId`/`gameDir`/`stepsPath` (as `--steps-file` source) and
 * writing the per-entry runner report + screenshot under
 * `<outDir>/<entryId>/`; the default `compareImages` decodes PNG bytes (or
 * `{width,height,data}` images, or file paths) and returns
 * `{ tol24, meanAbsDiff, meanAbs, ...diffStats }`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { computeDiffStats } from '../air-gate/png-diff.mjs';
import { stableStringify } from './report.mjs';
import { runSample as defaultRunSampleImpl } from '../air-sample-runner/run-sample.mjs';
import { validateGameId, AUDIT_ROOT } from '../air-sample-runner/serve-sample.mjs';

export const MODULE_PATH = fileURLToPath(import.meta.url);
export const SUITE_GATE_SCHEMA = 'air-visual-diff-suite/1';
export const SUITE_GATE_SCHEMA_VERSION = 1;

/** Per-pixel max-channel-delta tolerance behind the `tol24` fraction. */
export const TOL24_THRESHOLD = 24;

/** Usage/config refusal (CLI exit 2, nothing written). */
export class UsageConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageConfigError';
    this.exitCode = 2;
  }
}

function isObjectLike(v) {
  return v !== null && typeof v === 'object';
}

function wrapUsage(err) {
  if (err instanceof UsageConfigError) return err;
  return new UsageConfigError(err && err.message ? err.message : String(err));
}

function numOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function escapeMdCell(value) {
  return String(value).replaceAll('|', '\\|').replaceAll('\n', ' ').replaceAll('\r', ' ');
}

/**
 * Built-in suite skeletons for the 9 registered games. `referenceDir` /
 * per-screen `originalPng` stay unset here so `--ref-dir` (or an entry's own
 * `referenceDir`) decides the baseline location at run time; thresholds are
 * skeleton defaults a baseline dir can tighten per game.
 */
export const DEFAULT_SUITE = Object.freeze([
  Object.freeze({
    id: 'boxhead-boot',
    gameId: 'boxhead',
    stepsPath: null,
    modeExpect: 'webgl2-3d',
    screens: Object.freeze([
      Object.freeze({ name: 'boot', tol24Max: 0.02, meanAbsMax: 4 }),
    ]),
  }),
  Object.freeze({
    id: 'brick-breaker-boot',
    gameId: 'brick-breaker',
    stepsPath: null,
    screens: Object.freeze([
      Object.freeze({ name: 'boot', tol24Max: 0.02, meanAbsMax: 4 }),
    ]),
  }),
  Object.freeze({
    id: 'clash-royale-boot',
    gameId: 'clash-royale',
    stepsPath: null,
    modeExpect: 'webgl2-3d',
    screens: Object.freeze([
      Object.freeze({ name: 'boot', tol24Max: 0.02, meanAbsMax: 4 }),
    ]),
  }),
  Object.freeze({
    id: 'crossy-road-boot',
    gameId: 'crossy-road',
    stepsPath: null,
    modeExpect: 'webgl2-3d',
    screens: Object.freeze([
      Object.freeze({ name: 'boot', tol24Max: 0.02, meanAbsMax: 4 }),
    ]),
  }),
  Object.freeze({
    id: 'flippy-knife-boot',
    gameId: 'flippy-knife',
    stepsPath: null,
    modeExpect: 'webgl2-3d',
    screens: Object.freeze([
      Object.freeze({ name: 'boot', tol24Max: 0.02, meanAbsMax: 4 }),
    ]),
  }),
  Object.freeze({
    id: 'fruit-ninja-boot',
    gameId: 'fruit-ninja',
    stepsPath: null,
    screens: Object.freeze([
      Object.freeze({ name: 'boot', tol24Max: 0.02, meanAbsMax: 4 }),
    ]),
  }),
  Object.freeze({
    id: 'metro-dash-boot',
    gameId: 'metro-dash',
    stepsPath: null,
    modeExpect: 'webgl2-3d',
    screens: Object.freeze([
      Object.freeze({ name: 'boot', tol24Max: 0.02, meanAbsMax: 4 }),
    ]),
  }),
  Object.freeze({
    id: 'random-dice-boot',
    gameId: 'random-dice',
    stepsPath: null,
    modeExpect: 'webgl2-3d',
    screens: Object.freeze([
      Object.freeze({ name: 'boot', tol24Max: 0.02, meanAbsMax: 4 }),
    ]),
  }),
  Object.freeze({
    id: 'sheep-sheep-boot',
    gameId: 'sheep-sheep',
    stepsPath: null,
    modeExpect: 'webgl2-3d',
    screens: Object.freeze([
      Object.freeze({ name: 'boot', tol24Max: 0.02, meanAbsMax: 4 }),
    ]),
  }),
]);

/**
 * Resolve suite entries against `options.refDir` / per-entry
 * `referenceDir`: a screen without `originalPng` (aliases: `referencePng`,
 * `expectedPng`) gets `<refDir>/<gameId>/<screenName>.png`. Pure — returns
 * fresh entry/screen objects, never mutates the input. `options.gameIds`
 * (repeatable `--game`) filters by `gameId` when non-empty.
 */
export function resolveSuiteEntries(entries, options = {}) {
  const opts = isObjectLike(options) ? options : {};
  if (!Array.isArray(entries)) {
    throw new UsageConfigError('entries must be an array');
  }
  const wanted = Array.isArray(opts.gameIds) && opts.gameIds.length > 0
    ? new Set(opts.gameIds.map((g) => String(g)))
    : null;
  const resolved = [];
  for (const raw of entries) {
    if (!isObjectLike(raw)) {
      throw new UsageConfigError(`suite entry must be an object, got ${JSON.stringify(raw)}`);
    }
    const gameId = raw.gameId !== undefined && raw.gameId !== null ? String(raw.gameId) : null;
    if (gameId) {
      try {
        validateGameId(gameId);
      } catch (err) {
        throw wrapUsage(err);
      }
    }
    if (wanted && gameId && !wanted.has(gameId)) continue;
    const refDir = raw.referenceDir
      ? String(raw.referenceDir)
      : (opts.refDir ? String(opts.refDir) : null);
    const screensIn = Array.isArray(raw.screens) ? raw.screens : [];
    const screens = screensIn.map((screen) => {
      if (!isObjectLike(screen)) return screen;
      const out = { ...screen };
      const explicit = out.originalPng ?? out.referencePng ?? out.expectedPng ?? null;
      if (explicit !== null && explicit !== undefined && String(explicit).trim() !== '') {
        out.originalPng = String(explicit);
      } else if (refDir && gameId && typeof out.name === 'string' && out.name.trim() !== '') {
        out.originalPng = path.join(refDir, gameId, `${out.name.trim()}.png`);
      }
      return out;
    });
    resolved.push({ ...raw, ...(gameId ? { gameId } : {}), screens });
  }
  return resolved;
}

function readStepsPass(run) {
  if (!isObjectLike(run)) return null;
  if (run.stepsPass === true || run.stepsPass === false) return run.stepsPass;
  const report = isObjectLike(run.report) ? run.report : null;
  if (report && (report.stepsPass === true || report.stepsPass === false)) return report.stepsPass;
  const steps = Array.isArray(run.steps) ? run.steps : (report && Array.isArray(report.steps) ? report.steps : null);
  if (steps && steps.length > 0) return steps.every((s) => s && s.ok === true);
  if (report && isObjectLike(report.steps) && Array.isArray(report.steps.list)) {
    // M27: an empty steps list is missing evidence, not a vacuous pass
    // (`every` on [] is true). Only a non-empty all-ok list is evidence.
    if (report.steps.list.length === 0) return null;
    return report.steps.list.every((s) => s && s.ok === true);
  }
  return null;
}

function readErrorCounts(run) {
  const report = run && isObjectLike(run.report) ? run.report : null;
  const consoleBlock = report && isObjectLike(report.console) ? report.console : null;
  const pick = (...values) => {
    for (const v of values) {
      if (typeof v === 'number' && Number.isFinite(v)) return v;
      if (Array.isArray(v)) return v.length;
    }
    return 0;
  };
  return {
    consoleErrorCount: pick(
      consoleBlock && consoleBlock.consoleErrorCount,
      run && run.consoleErrorCount,
      report && report.consoleErrorCount,
      consoleBlock && consoleBlock.errors,
      run && run.consoleErrors,
    ),
    pageErrorCount: pick(
      consoleBlock && consoleBlock.pageErrorCount,
      run && run.pageErrorCount,
      report && report.pageErrorCount,
      consoleBlock && consoleBlock.pageErrors,
      run && run.pageErrors,
    ),
  };
}

function readBootMode(run) {
  if (!isObjectLike(run)) return null;
  const report = isObjectLike(run.report) ? run.report : null;
  const diagnostics = report && isObjectLike(report.diagnostics) ? report.diagnostics : null;
  const candidates = [
    diagnostics && diagnostics.mode,
    report && report.mode,
    run.mode,
    diagnostics && diagnostics.state,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.length > 0) return c;
  }
  return null;
}

function wrapNonObjectEvalValue(value) {
  if (value === undefined || value === null) return null;
  if (isObjectLike(value) && !Array.isArray(value)) return value;
  if (typeof value === 'boolean') return { ok: value, value };
  if (typeof value === 'number' || typeof value === 'string' || Array.isArray(value)) return { value };
  return null;
}

/**
 * Decode one eval step's `result`. The real runner stores
 * `boundStepEvalResult(value)`: a JSON string for plain objects / arrays /
 * numbers / booleans (and the raw string for string values); injected fakes
 * may hand over the object directly.
 */
function parseEvalStepResult(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string') {
    if (raw.trim() === '') return { value: raw };
    try {
      return wrapNonObjectEvalValue(JSON.parse(raw));
    } catch {
      return { value: raw };
    }
  }
  return wrapNonObjectEvalValue(raw);
}

/**
 * Eval-step evidence in real-runner report order: `report.steps.list[]`
 * entries with `type === 'eval'` and `ok !== false` (other step types are
 * ignored; failed eval steps carry no `result` and stay excluded). Falls back
 * to `report.steps` / `run.steps` arrays for flatter shapes.
 */
function collectEvalStepEvidence(run) {
  if (!isObjectLike(run)) return [];
  const report = isObjectLike(run.report) ? run.report : null;
  const lists = [];
  if (report && isObjectLike(report.steps) && Array.isArray(report.steps.list)) lists.push(report.steps.list);
  if (report && Array.isArray(report.steps)) lists.push(report.steps);
  if (Array.isArray(run.steps)) lists.push(run.steps);
  for (const list of lists) {
    const out = [];
    for (const step of list) {
      if (!isObjectLike(step) || step.type !== 'eval' || step.ok === false) continue;
      const evidence = parseEvalStepResult(step.result);
      if (evidence) out.push(evidence);
    }
    if (out.length > 0) return out;
  }
  return [];
}

function readExpectEvidence(run, predicate = null) {
  if (!isObjectLike(run)) return null;
  const report = isObjectLike(run.report) ? run.report : null;
  const candidates = [
    run.expectEvalResult,
    run.evalResult,
    run.expectEval,
    report && report.expectEvalResult,
    report && report.evalResult,
    report && report.expectEval,
  ];
  for (const c of candidates) {
    if (isObjectLike(c)) return c;
  }
  const stepEvidence = collectEvalStepEvidence(run);
  if (stepEvidence.length === 0) return null;
  const keys = isObjectLike(predicate) ? Object.keys(predicate) : [];
  if (keys.length > 0) {
    for (let i = stepEvidence.length - 1; i >= 0; i -= 1) {
      const evidence = stepEvidence[i];
      if (keys.every((key) => Object.prototype.hasOwnProperty.call(evidence, key))) return evidence;
    }
  }
  return stepEvidence[stepEvidence.length - 1];
}

/**
 * Evaluate `entry.expectEval` (a JSON predicate string or object) against
 * the run's eval evidence (direct aliases or real-runner `report.steps.list`
 * eval results, see `readExpectEvidence`). Returns `{ checked, pass, reasons }`:
 * unchecked when the entry specifies no predicate; fail-closed when evidence
 * is missing. Every predicate key must deep-equal the evidence value (numbers
 * compared exactly); `ok === false` evidence always fails, and when the
 * evidence carries `width`/`height`/`display` they must satisfy the
 * critical-button contract (`width > 0`, `height > 0`, `display != none`)
 * regardless of the predicate keys.
 */
export function evaluateExpectEval(entry, run) {
  const raw = isObjectLike(entry) ? entry.expectEval : undefined;
  if (raw === undefined || raw === null || raw === '') return { checked: false, pass: true, reasons: [] };
  let predicate = raw;
  if (typeof raw === 'string') {
    try {
      predicate = JSON.parse(raw);
    } catch {
      return { checked: true, pass: false, reasons: [`expectEval is not valid JSON: ${raw.slice(0, 120)}`] };
    }
  }
  if (!isObjectLike(predicate)) {
    return { checked: true, pass: false, reasons: ['expectEval must be a JSON object predicate'] };
  }
  const evidence = readExpectEvidence(run, predicate);
  if (!evidence) {
    return { checked: true, pass: false, reasons: ['expectEval evidence missing on run result (fail-closed)'] };
  }
  const reasons = [];
  if (evidence.ok === false) reasons.push('expectEval evidence ok=false (critical element assertion failed)');
  if ('width' in evidence && !(typeof evidence.width === 'number' && evidence.width > 0)) {
    reasons.push(`expectEval evidence width must be > 0, got ${String(evidence.width)} (zero-size critical element)`);
  }
  if ('height' in evidence && !(typeof evidence.height === 'number' && evidence.height > 0)) {
    reasons.push(`expectEval evidence height must be > 0, got ${String(evidence.height)} (zero-size critical element)`);
  }
  if ('display' in evidence && evidence.display === 'none') {
    reasons.push('expectEval evidence display=none (critical element hidden)');
  }
  for (const [key, expected] of Object.entries(predicate)) {
    const actual = evidence[key];
    const equal = (isObjectLike(expected) || Array.isArray(expected))
      ? JSON.stringify(actual) === JSON.stringify(expected)
      : actual === expected;
    if (!equal) {
      reasons.push(`expectEval ${key}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
  }
  return { checked: true, pass: reasons.length === 0, reasons };
}

/**
 * Pure entry verdict (no I/O): structural checks only — steps, errors, boot
 * mode, expectEval. Screen pixel verdicts fold in via `screenVerdicts`.
 * Fail-closed: a null/non-object run, a failed report (`report.pass ===
 * false` / `ok === false` / non-zero `exitCode`), or missing evidence when
 * a check is requested all fail.
 */
export function evaluateEntryResult(entry, run, screenVerdicts = []) {
  const e = isObjectLike(entry) ? entry : {};
  const reasons = [];
  const screens = Array.isArray(screenVerdicts) ? screenVerdicts : [];
  if (!isObjectLike(run)) {
    reasons.push('runSample returned no result (fail-closed)');
  } else {
    const report = isObjectLike(run.report) ? run.report : null;
    if (typeof run.exitCode === 'number' && run.exitCode !== 0) {
      reasons.push(`runSample exit code ${run.exitCode}`);
    }
    if (report && report.pass === false) reasons.push('sample report pass=false');
    if (report && report.ok === false) reasons.push('sample report ok=false');
    if (run.ok === false && !reasons.some((r) => r.includes('exit code'))) {
      reasons.push('runSample ok=false');
    }
    const stepsPass = readStepsPass(run);
    if (stepsPass === false) reasons.push('stepsPass=false (scripted steps failed)');
    // M27 fail-closed: an entry that declares scripted steps (stepsPath /
    // stepsJson / steps) or an expectEvalExpr must carry measured
    // stepsPass === true evidence. `null` (absent / non-boolean / empty
    // steps list) previously passed silently — no evidence is not a pass.
    const expectsSteps = Boolean(e.stepsPath)
      || (e.stepsJson !== undefined && e.stepsJson !== null && e.stepsJson !== '')
      || Array.isArray(e.steps)
      || Boolean(resolveExpectEvalExpr(e));
    if (expectsSteps && stepsPass !== true) {
      reasons.push('steps evidence missing for entry with steps configured (fail-closed)');
    }
    const { consoleErrorCount, pageErrorCount } = readErrorCounts(run);
    if (consoleErrorCount > 0) reasons.push(`console errors reported: ${consoleErrorCount}`);
    if (pageErrorCount > 0) reasons.push(`page errors reported: ${pageErrorCount}`);
    if (e.modeExpect !== undefined && e.modeExpect !== null && String(e.modeExpect).trim() !== '') {
      const expectedMode = String(e.modeExpect).trim();
      const actualMode = readBootMode(run);
      if (actualMode === null) {
        reasons.push(`boot mode missing; expected modeExpect "${expectedMode}" (fail-closed)`);
      } else if (actualMode !== expectedMode) {
        reasons.push(`boot mode "${actualMode}" does not match modeExpect "${expectedMode}"`);
      }
    }
    const expectVerdict = evaluateExpectEval(e, run);
    for (const reason of expectVerdict.reasons) reasons.push(reason);
  }
  for (const screen of screens) {
    if (screen && screen.pass === false) {
      for (const reason of (Array.isArray(screen.reasons) ? screen.reasons : [])) {
        if (!reasons.includes(reason)) reasons.push(reason);
      }
      if (!Array.isArray(screen.reasons) || screen.reasons.length === 0) {
        reasons.push(`screen "${screen.name}" failed`);
      }
    }
  }
  return {
    id: typeof e.id === 'string' && e.id ? e.id : (typeof e.gameId === 'string' ? e.gameId : null),
    gameId: typeof e.gameId === 'string' && e.gameId ? e.gameId : null,
    modeExpect: e.modeExpect ?? null,
    pass: reasons.length === 0,
    ok: reasons.length === 0,
    reasons,
    screens,
  };
}

function readMeanAbs(stats) {
  if (!isObjectLike(stats)) return null;
  for (const key of ['meanAbs', 'meanAbsDiff', 'meanAbsdiff']) {
    const v = numOrNull(stats[key]);
    if (v !== null) return v;
  }
  return null;
}

function readTol24(stats) {
  if (!isObjectLike(stats)) return null;
  for (const key of ['tol24', 'tol24Ratio', 'tolerance24Ratio']) {
    const v = numOrNull(stats[key]);
    if (v !== null) return v;
  }
  return null;
}

async function loadPngBytes(input) {
  if (input === null || input === undefined) return null;
  if (typeof input === 'string') {
    return new Uint8Array(fs.readFileSync(input));
  }
  if (input instanceof Uint8Array || input instanceof ArrayBuffer || ArrayBuffer.isView(input)) {
    return input;
  }
  // Already-decoded { width, height, data } images pass through untouched.
  if (isObjectLike(input) && typeof input.width === 'number' && typeof input.height === 'number') {
    return input;
  }
  return input;
}

/**
 * Default `compareImages(actualPng, expectedPng)`: decode both PNGs (bytes,
 * decoded images, or file paths) and return tol24 stats at tolerance 24.
 * `tol24` is `diffRatio` at tolerance 24; `meanAbs`/`meanAbsDiff` is the
 * mean absolute per-channel delta.
 */
export async function defaultCompareImages(actualPng, expectedPng) {
  const [actual, expected] = await Promise.all([loadPngBytes(actualPng), loadPngBytes(expectedPng)]);
  const stats = computeDiffStats(actual, expected, { tolerance: TOL24_THRESHOLD });
  return {
    tol24: stats.diffRatio,
    meanAbsDiff: stats.meanAbsDiff,
    meanAbs: stats.meanAbsDiff,
    diffPixels: stats.diffPixels,
    diffRatio: stats.diffRatio,
    maxChannelDiff: stats.maxChannelDiff,
    inkMass: stats.inkMass,
    totalPixels: stats.totalPixels,
    tolerance: stats.tolerance,
    width: stats.width,
    height: stats.height,
  };
}

function defaultOutDir(options = {}) {
  if (options.outDir) return path.resolve(String(options.outDir));
  return path.resolve(AUDIT_ROOT, 'out', 'air-visual-diff', 'suite-gate');
}

function resolveExpectEvalExpr(entry) {
  if (!isObjectLike(entry)) return null;
  for (const key of ['expectEvalExpr', 'expectEvalExpression', 'evalExpr']) {
    const v = entry[key];
    if (typeof v === 'string' && v.trim() !== '') return v;
  }
  return null;
}

/**
 * Build the merged `stepsJson` for a default run: the entry's `stepsPath`
 * steps (when given) plus a trailing `eval` step carrying `expr`. Returns
 * `null` when the steps file cannot be merged; the caller then forwards
 * `stepsFile` untouched so the runner surfaces its canonical fail-closed
 * steps error (no eval evidence -> the gate still fails closed).
 */
function buildExpectEvalStepsJson(e, expr) {
  let base = [];
  if (e.stepsPath) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(String(e.stepsPath), 'utf8'));
    } catch {
      return null;
    }
    if (!Array.isArray(parsed)) return null;
    base = parsed;
  }
  return JSON.stringify([...base, { type: 'eval', expr }]);
}

/**
 * Default `runSample(entry)`: wraps the air-sample-runner's `runSample`,
 * writing the per-entry report/screenshot under `<outDir>/<entryId>/` (or the
 * entry's own `reportPath`/`screenshotPath` when given). `entry.stepsPath`
 * forwards as the runner's `--steps-file` source unless the entry also sets
 * `expectEvalExpr` (`expectEvalExpression` / `evalExpr`): then the steps are
 * merged with a trailing `{ type: 'eval', expr }` step (passed as the
 * runner's `stepsJson`) so the real runner evaluates the expression through
 * its game-document wrapper and records the result in `report.steps.list`.
 * The returned value keeps the runner's `{ report, exitCode, reportPath,
 * screenshotPath }` shape, adds `expectEvalResult` (the last eval step's
 * decoded result, when the run produced one) and `screenshotBytes` (read back
 * when present) for the pixel gate. `deps.runSample` is injectable for pure
 * Node tests (defaults to the real air-sample-runner `runSample`).
 */
export function makeDefaultRunSample(outDir, deps = {}) {
  const runSampleImpl = deps && typeof deps.runSample === 'function' ? deps.runSample : defaultRunSampleImpl;
  return async (entry) => {
    const e = isObjectLike(entry) ? entry : {};
    const gameId = e.gameId ? validateGameId(String(e.gameId)) : 'brick-breaker';
    const entryDir = path.join(outDir, String(e.id || gameId));
    const reportPath = e.reportPath ? path.resolve(String(e.reportPath)) : path.join(entryDir, 'report.json');
    const screenshotPath = e.screenshotPath
      ? path.resolve(String(e.screenshotPath))
      : path.join(entryDir, 'screenshot.png');
    const expectExpr = resolveExpectEvalExpr(e);
    const stepsJson = expectExpr ? buildExpectEvalStepsJson(e, expectExpr) : null;
    const result = await runSampleImpl({
      gameId,
      ...(e.gameDir ? { gameDir: String(e.gameDir) } : {}),
      ...(e.gamesRoot ? { gamesRoot: String(e.gamesRoot) } : {}),
      ...(stepsJson !== null
        ? { stepsJson }
        : (e.stepsPath ? { stepsFile: String(e.stepsPath) } : {})),
      reportPath,
      screenshotPath,
      ...(e.chromePath ? { chromePath: String(e.chromePath) } : {}),
      ...(e.width !== undefined ? { width: e.width } : {}),
      ...(e.height !== undefined ? { height: e.height } : {}),
      ...(e.dpr !== undefined ? { dpr: e.dpr } : {}),
      ...(e.timeoutMs !== undefined ? { timeoutMs: e.timeoutMs } : {}),
      ...(e.systemFonts !== undefined ? { systemFonts: e.systemFonts } : {}),
      ...(e.ignoreBrowserLocks !== undefined ? { ignoreBrowserLocks: e.ignoreBrowserLocks } : {}),
    });
    let screenshotBytes = null;
    if (result && typeof result.screenshotPath === 'string') {
      try {
        const buf = fs.readFileSync(result.screenshotPath);
        if (buf.byteLength > 0) screenshotBytes = new Uint8Array(buf);
      } catch { /* missing screenshot fails closed in the screen gate */ }
    }
    const evalEvidence = collectEvalStepEvidence(result);
    const adopted = evalEvidence.length > 0 ? evalEvidence[evalEvidence.length - 1] : null;
    return {
      ...result,
      ...(adopted ? { expectEvalResult: adopted } : {}),
      screenshotBytes,
    };
  };
}

function pickActualPng(entry, run, screen) {
  const names = [
    screen && screen.imagePath,
    screen && screen.screenshotPath,
    screen && screen.actualPng,
    screen && screen.path,
  ];
  for (const n of names) {
    if (n !== null && n !== undefined && String(n).trim() !== '') return n;
  }
  const perScreen = run && isObjectLike(run.screens) ? run.screens[screen && screen.name] : null;
  if (perScreen !== null && perScreen !== undefined) return perScreen;
  const checkpoints = run && Array.isArray(run.report && run.report.checkpoints)
    ? run.report.checkpoints
    : (run && Array.isArray(run.checkpoints) ? run.checkpoints : []);
  const hit = checkpoints.find((c) => c && screen && c.name === screen.name);
  if (hit && typeof hit.path === 'string') return hit.path;
  if (run && run.screenshotBytes !== null && run.screenshotBytes !== undefined) return run.screenshotBytes;
  if (run && typeof run.screenshotPath === 'string') return run.screenshotPath;
  return null;
}

function pickExpectedPng(screen) {
  if (!isObjectLike(screen)) return null;
  const v = screen.originalPng ?? screen.referencePng ?? screen.expectedPng ?? null;
  return v === null || v === undefined || String(v).trim() === '' ? null : v;
}

async function evaluateScreen(entry, run, screen, compareImages) {
  const s = isObjectLike(screen) ? screen : {};
  const name = typeof s.name === 'string' && s.name ? s.name : null;
  const reasons = [];
  const tol24Max = numOrNull(s.tol24Max);
  const meanAbsMax = numOrNull(s.meanAbsMax ?? s.meanAbsDiffMax);
  let stats = null;
  let compared = false;
  try {
    const expected = pickExpectedPng(s);
    const actual = pickActualPng(entry, run, s);
    if (expected === null) {
      reasons.push(`screen "${name}": reference PNG missing (set originalPng or --ref-dir) (fail-closed)`);
    } else if (actual === null || actual === undefined || actual === '') {
      reasons.push(`screen "${name}": actual screenshot missing from run result (fail-closed)`);
    } else {
      stats = await compareImages(actual, expected);
      compared = true;
    }
  } catch (err) {
    reasons.push(`screen "${name}": compare failed: ${err && err.message ? err.message : String(err)}`);
  }
  // Fail closed on any compare that produced no usable stats object — a
  // falsy return (null / undefined / 0) must never be treated as a pass.
  const statsObj = compared && isObjectLike(stats) ? stats : null;
  if (compared && statsObj === null) {
    reasons.push(
      stats === null || stats === undefined
        ? `screen "${name}": compareImages returned no stats (fail-closed)`
        : `screen "${name}": compareImages returned non-object stats (fail-closed)`,
    );
  }
  const tol24 = statsObj ? readTol24(statsObj) : null;
  const meanAbs = statsObj ? readMeanAbs(statsObj) : null;
  if (statsObj && tol24 === null) reasons.push(`screen "${name}": compareImages returned no tol24 (fail-closed)`);
  if (statsObj && meanAbs === null) reasons.push(`screen "${name}": compareImages returned no meanAbs (fail-closed)`);
  // Final-form fail-closed bounds (M48): a negative or >1 fraction, a negative
  // mean absolute delta, or a negative/out-of-range configured budget can
  // never turn a bad measurement into a green screen.
  if (tol24 !== null && (tol24 < 0 || tol24 > 1)) {
    reasons.push(`screen "${name}": tol24 ${tol24} outside [0, 1] (fail-closed)`);
  }
  if (meanAbs !== null && meanAbs < 0) {
    reasons.push(`screen "${name}": meanAbs ${meanAbs} must be >= 0 (fail-closed)`);
  }
  if (s.tol24Max !== undefined && s.tol24Max !== null && tol24Max === null) {
    reasons.push(`screen "${name}": tol24Max must be a finite number (fail-closed)`);
  }
  if (tol24Max !== null && (tol24Max < 0 || tol24Max > 1)) {
    reasons.push(`screen "${name}": tol24Max ${tol24Max} must be in [0, 1] (fail-closed)`);
  }
  if (s.meanAbsMax !== undefined && s.meanAbsMax !== null && meanAbsMax === null) {
    reasons.push(`screen "${name}": meanAbsMax must be a finite number (fail-closed)`);
  }
  if (meanAbsMax !== null && meanAbsMax < 0) {
    reasons.push(`screen "${name}": meanAbsMax ${meanAbsMax} must be >= 0 (fail-closed)`);
  }
  if (tol24 !== null && tol24Max !== null && tol24 > tol24Max) {
    reasons.push(`screen "${name}": tol24 ${tol24} exceeds tol24Max ${tol24Max}`);
  }
  if (meanAbs !== null && meanAbsMax !== null && meanAbs > meanAbsMax) {
    reasons.push(`screen "${name}": meanAbs ${meanAbs} exceeds meanAbsMax ${meanAbsMax}`);
  }
  if (tol24 !== null && tol24Max === null) {
    reasons.push(`screen "${name}": tol24Max not configured (fail-closed)`);
  }
  if (meanAbs !== null && meanAbsMax === null) {
    reasons.push(`screen "${name}": meanAbsMax not configured (fail-closed)`);
  }
  return {
    name,
    pass: reasons.length === 0,
    ok: reasons.length === 0,
    tol24,
    tol24Max,
    meanAbs,
    meanAbsMax,
    diffPixels: statsObj ? (numOrNull(statsObj.diffPixels) ?? null) : null,
    maxChannelDiff: statsObj ? (numOrNull(statsObj.maxChannelDiff) ?? null) : null,
    inkMass: statsObj ? (numOrNull(statsObj.inkMass) ?? null) : null,
    reasons,
  };
}

/**
 * Build the deterministic suite report + Chinese Markdown summary.
 * `entries` are evaluated entry verdicts (see `evaluateEntryResult`).
 */
export function buildSuiteReport(entryVerdicts = []) {
  // M27 fail-closed aggregation: an entry is green only when it claims
  // pass AND carries no reasons AND every screen is green with no
  // reasons. An empty verdict list is a failure (no evidence is not a
  // pass — mirrors runSuiteGate's non-empty-entries usage refusal and
  // buildMatrixSummary's empty-matrix false). Forged greens that flip
  // `pass` while leaving reasons/screens behind are refused here so a
  // hand-assembled verdict can never launder a failed entry or screen.
  const entries = (Array.isArray(entryVerdicts) ? entryVerdicts : []).map((e) => {
    const src = isObjectLike(e) ? e : {};
    const reasons = Array.isArray(src.reasons) ? src.reasons.slice() : [];
    const screens = (Array.isArray(src.screens) ? src.screens : []).map((s) => {
      const sSrc = isObjectLike(s) ? s : {};
      const sReasons = Array.isArray(sSrc.reasons) ? sSrc.reasons.slice() : [];
      const tol24Val = numOrNull(sSrc.tol24);
      const meanAbsVal = numOrNull(sSrc.meanAbs);
      const tol24MaxVal = numOrNull(sSrc.tol24Max);
      const meanAbsMaxVal = numOrNull(sSrc.meanAbsMax);
      if (sSrc.tol24 !== undefined && sSrc.tol24 !== null && tol24Val === null) {
        sReasons.push('tol24 must be a finite number (fail-closed)');
      }
      if (sSrc.meanAbs !== undefined && sSrc.meanAbs !== null && meanAbsVal === null) {
        sReasons.push('meanAbs must be a finite number (fail-closed)');
      }
      if (tol24Val !== null && (tol24Val < 0 || tol24Val > 1)) {
        sReasons.push(`tol24 ${tol24Val} outside [0, 1] (fail-closed)`);
      }
      if (meanAbsVal !== null && meanAbsVal < 0) {
        sReasons.push(`meanAbs ${meanAbsVal} must be >= 0 (fail-closed)`);
      }
      if (sSrc.tol24Max !== undefined && sSrc.tol24Max !== null && tol24MaxVal === null) {
        sReasons.push('tol24Max must be a finite number (fail-closed)');
      }
      if (tol24MaxVal !== null && (tol24MaxVal < 0 || tol24MaxVal > 1)) {
        sReasons.push(`tol24Max ${tol24MaxVal} must be in [0, 1] (fail-closed)`);
      }
      if (sSrc.meanAbsMax !== undefined && sSrc.meanAbsMax !== null && meanAbsMaxVal === null) {
        sReasons.push('meanAbsMax must be a finite number (fail-closed)');
      }
      if (meanAbsMaxVal !== null && meanAbsMaxVal < 0) {
        sReasons.push(`meanAbsMax ${meanAbsMaxVal} must be >= 0 (fail-closed)`);
      }
      if (tol24MaxVal !== null && tol24Val !== null && tol24Val > tol24MaxVal) {
        sReasons.push(`tol24 ${tol24Val} exceeds tol24Max ${tol24MaxVal} (fail-closed)`);
      }
      if (meanAbsMaxVal !== null && meanAbsVal !== null && meanAbsVal > meanAbsMaxVal) {
        sReasons.push(`meanAbs ${meanAbsVal} exceeds meanAbsMax ${meanAbsMaxVal} (fail-closed)`);
      }
      const sPass = sSrc.pass === true && sReasons.length === 0;
      return {
        name: sSrc.name ?? null,
        pass: sPass,
        ok: sPass,
        tol24: tol24Val,
        tol24Max: tol24MaxVal,
        meanAbs: meanAbsVal,
        meanAbsMax: meanAbsMaxVal,
        diffPixels: sSrc.diffPixels ?? null,
        maxChannelDiff: sSrc.maxChannelDiff ?? null,
        inkMass: sSrc.inkMass ?? null,
        reasons: sReasons,
      };
    });
    const pass = src.pass === true && reasons.length === 0 && screens.every((s) => s.pass === true);
    return {
      id: src.id ?? null,
      gameId: src.gameId ?? null,
      modeExpect: src.modeExpect ?? null,
      pass,
      ok: pass,
      reasons,
      screens,
    };
  });
  const pass = entries.length > 0 && entries.every((e) => e.pass === true);
  const failed = entries.filter((e) => e.pass !== true);
  return {
    schema: SUITE_GATE_SCHEMA,
    schemaVersion: SUITE_GATE_SCHEMA_VERSION,
    pass,
    ok: pass,
    windowValid: false,
    perfClaim: false,
    concurrency: 1,
    summary: {
      total: entries.length,
      passed: entries.length - failed.length,
      failed: failed.length,
      failedGameIds: failed.map((e) => e.gameId),
    },
    entries,
  };
}

export function buildSuiteMarkdownReport(report) {
  const r = isObjectLike(report) ? report : buildSuiteReport([]);
  const lines = [];
  lines.push('# AIR 视觉与结构回归门（suite-gate）');
  lines.push('');
  lines.push(`- schema: ${r.schema}`);
  lines.push(`- 结论: ${r.pass ? '通过' : '未通过'}（windowValid=false，perfClaim=false）`);
  lines.push(`- 条目: 共 ${r.summary.total} 项，通过 ${r.summary.passed} 项，未通过 ${r.summary.failed} 项`);
  lines.push('- 说明: 各游戏顺序执行（同一时刻只运行一个 Chrome），任一项失败则整套失败。');
  lines.push('');
  lines.push('| 条目 | 游戏 | 期望模式 | 结果 | 原因数 |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const e of r.entries) {
    lines.push(`| ${escapeMdCell(e.id || '')} | ${escapeMdCell(e.gameId || '')} | ${escapeMdCell(e.modeExpect || '未指定')} | ${e.pass ? '通过' : '未通过'} | ${e.reasons.length} |`);
  }
  lines.push('');
  for (const e of r.entries) {
    if (e.pass) continue;
    lines.push(`## 未通过: ${escapeMdCell(e.id || e.gameId || '(未命名)')}`);
    lines.push('');
    for (const reason of e.reasons) lines.push(`- ${escapeMdCell(reason)}`);
    lines.push('');
    const badScreens = e.screens.filter((s) => !s.pass);
    for (const s of badScreens) {
      lines.push(`### 屏幕: ${escapeMdCell(s.name || '')}（tol24 ${s.tol24 ?? 'n/a'} / 上限 ${s.tol24Max ?? 'n/a'}；meanAbs ${s.meanAbs ?? 'n/a'} / 上限 ${s.meanAbsMax ?? 'n/a'}）`);
      lines.push('');
      for (const reason of s.reasons) lines.push(`- ${escapeMdCell(reason)}`);
      lines.push('');
    }
  }
  const passedScreens = r.entries.length > 0 && r.entries.every((e) => e.pass);
  if (passedScreens) {
    lines.push('## 全部通过');
    lines.push('');
    lines.push('所有游戏的启动模式、关键断言与屏幕像素门均已通过。');
    lines.push('');
  }
  return lines.join('\n');
}

function writeReportFiles(outDirAbs, report) {
  fs.mkdirSync(outDirAbs, { recursive: true });
  const jsonPath = path.join(outDirAbs, 'suite-gate-report.json');
  const mdPath = path.join(outDirAbs, 'suite-gate-report.md');
  fs.writeFileSync(jsonPath, stableStringify(report) + '\n', 'utf8');
  fs.writeFileSync(mdPath, buildSuiteMarkdownReport(report), 'utf8');
  return { jsonPath, mdPath };
}

/**
 * Run the suite gate. Options:
 *   `{ entries, concurrency: 1 (forced), outDir, failFast = false,
 *      refDir?, referenceDir?, gameIds? }`
 * `deps.runSample(entry)` / `deps.compareImages(actual, expected)` default
 * to the real runner / PNG diff. Entries run strictly sequentially; a
 * throwing `runSample` fails that entry closed and (unless `failFast`)
 * the suite continues. Returns
 * `{ report, markdown, exitCode, pass, entries, outDir, jsonPath, mdPath }`.
 * Throws `UsageConfigError` on config defects (missing/empty entries)
 * before anything runs.
 */
export async function runSuiteGate(options = {}, deps = {}) {
  const opts = isObjectLike(options) ? options : {};
  const d = isObjectLike(deps) ? deps : {};
  let entries;
  try {
    const rawEntries = opts.entries !== undefined && opts.entries !== null
      ? opts.entries
      : DEFAULT_SUITE;
    entries = resolveSuiteEntries(rawEntries, {
      refDir: opts.refDir ?? opts.referenceDir ?? null,
      gameIds: opts.gameIds ?? null,
    });
  } catch (err) {
    throw wrapUsage(err);
  }
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new UsageConfigError('entries must be a non-empty array (got no suite entries; check --game filter / --config)');
  }
  // Sequential-only discipline: concurrency is accepted for API symmetry but
  // always forced to 1 (one Chrome at a time).
  const outDirAbs = path.resolve(opts.outDir ? String(opts.outDir) : defaultOutDir(opts));
  const runSampleFn = typeof d.runSample === 'function' ? d.runSample : makeDefaultRunSample(outDirAbs);
  const compareImagesFn = typeof d.compareImages === 'function' ? d.compareImages : defaultCompareImages;
  const failFast = opts.failFast === true;

  const verdicts = [];
  for (const entry of entries) {
    let run = null;
    let runError = null;
    try {
      run = await runSampleFn(entry);
    } catch (err) {
      runError = err;
      run = null;
    }
    const screensIn = Array.isArray(entry.screens) ? entry.screens : [];
    const screenVerdicts = [];
    for (const screen of screensIn) {
      if (runError) {
        const s = isObjectLike(screen) ? screen : {};
        screenVerdicts.push({
          name: typeof s.name === 'string' ? s.name : null,
          pass: false,
          ok: false,
          tol24: null,
          tol24Max: numOrNull(s.tol24Max),
          meanAbs: null,
          meanAbsMax: numOrNull(s.meanAbsMax ?? s.meanAbsDiffMax),
          diffPixels: null,
          maxChannelDiff: null,
          inkMass: null,
          reasons: [`screen "${s.name}": runSample threw: ${runError && runError.message ? runError.message : String(runError)}`],
        });
        continue;
      }
      screenVerdicts.push(await evaluateScreen(entry, run, screen, compareImagesFn));
    }
    const verdict = evaluateEntryResult(entry, run, screenVerdicts);
    if (runError) {
      verdict.reasons.unshift(`runSample threw: ${runError && runError.message ? runError.message : String(runError)}`);
      verdict.pass = false;
      verdict.ok = false;
    }
    verdicts.push(verdict);
    if (failFast && verdict.pass !== true) break;
  }

  const report = buildSuiteReport(verdicts);
  const { jsonPath, mdPath } = writeReportFiles(outDirAbs, report);
  return {
    report,
    markdown: buildSuiteMarkdownReport(report),
    exitCode: report.pass ? 0 : 1,
    pass: report.pass,
    entries: verdicts,
    outDir: outDirAbs,
    jsonPath,
    mdPath,
  };
}

/**
 * Parse suite-gate CLI args. Supports `--flag value` and `--flag=value`;
 * `--game` is repeatable, `--fail-fast` is a boolean flag. Unknown `--*`
 * flags throw (exit-2 class).
 */
export function parseSuiteGateArgs(argv = process.argv.slice(2)) {
  const options = { gameIds: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const rawArg = String(argv[i]);
    const eqIndex = rawArg.indexOf('=');
    const arg = eqIndex === -1 ? rawArg : rawArg.slice(0, eqIndex);
    const inline = eqIndex === -1 ? undefined : rawArg.slice(eqIndex + 1);
    const consume = () => {
      if (inline !== undefined) return inline;
      i += 1;
      const v = argv[i];
      if (v === undefined) throw new Error(`missing value for ${arg}`);
      return v;
    };
    switch (arg) {
      case '--out-dir': options.outDir = consume(); break;
      case '--out': options.outDir = consume(); break;
      case '--ref-dir': options.refDir = consume(); break;
      case '--reference-dir': options.refDir = consume(); break;
      case '--config': options.configPath = consume(); break;
      case '--game': options.gameIds.push(consume()); break;
      case '--fail-fast': options.failFast = true; break;
      case '--help':
      case '-h': options.help = true; break;
      default:
        if (arg.startsWith('--')) throw new Error(`unknown argument: ${arg}`);
        throw new Error(`unexpected positional argument: ${rawArg}`);
    }
  }
  if (options.gameIds.length === 0) delete options.gameIds;
  return options;
}

export function formatSuiteGateHelp() {
  return [
    'Usage: node tools/air-visual-diff/suite-gate.mjs [options]',
    '  --out-dir <out/...>      Report output directory (default: out/air-visual-diff/suite-gate)',
    '  --ref-dir <dir>          Baseline reference PNG root; screens resolve to <ref-dir>/<gameId>/<screen>.png',
    '  --config <file.json>     Suite config JSON: { entries: [...] } or a bare entries array',
    '  --game <id>              Only run this game (repeatable; default: all DEFAULT_SUITE games)',
    '  --fail-fast              Stop after the first failing entry',
    '  --help                   Show this help',
    '顺序执行：同一时刻只运行一个 Chrome（并发被强制为 1）。',
    '退出码：0 = 全部通过，1 = 任一条目未通过，2 = 用法/配置错误。',
  ].join('\n');
}

function loadConfigEntries(configPath) {
  let text;
  try {
    text = fs.readFileSync(path.resolve(String(configPath)), 'utf8');
  } catch (err) {
    throw new UsageConfigError(`config file unreadable: ${err && err.message ? err.message : String(err)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new UsageConfigError(`config JSON invalid: ${err && err.message ? err.message : String(err)}`);
  }
  if (Array.isArray(parsed)) return parsed;
  if (isObjectLike(parsed) && Array.isArray(parsed.entries)) return parsed.entries;
  throw new UsageConfigError('config must be a JSON array of entries or { entries: [...] }');
}

if (process.argv[1] && path.resolve(process.argv[1]) === MODULE_PATH) {
  (async () => {
    let options;
    try {
      options = parseSuiteGateArgs(process.argv.slice(2));
    } catch (err) {
      console.error(err && err.message ? err.message : String(err));
      console.error(formatSuiteGateHelp());
      process.exit(2);
      return;
    }
    if (options.help) {
      console.log(formatSuiteGateHelp());
      process.exit(0);
      return;
    }
    try {
      const entries = options.configPath ? loadConfigEntries(options.configPath) : undefined;
      const result = await runSuiteGate({
        ...(entries ? { entries } : {}),
        ...(options.outDir ? { outDir: options.outDir } : {}),
        ...(options.refDir ? { refDir: options.refDir } : {}),
        ...(options.gameIds ? { gameIds: options.gameIds } : {}),
        ...(options.failFast ? { failFast: true } : {}),
        concurrency: 1,
      });
      console.log(stableStringify({
        pass: result.report.pass,
        ok: result.report.ok,
        exitCode: result.exitCode,
        schema: result.report.schema,
        summary: result.report.summary,
        failed: result.report.entries.filter((e) => !e.pass).map((e) => ({ id: e.id, gameId: e.gameId, reasons: e.reasons.slice(0, 5) })),
        jsonPath: result.jsonPath,
        mdPath: result.mdPath,
      }));
      process.exit(result.exitCode);
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      if (err instanceof UsageConfigError || /entries must|config|unknown argument|missing value/.test(message)) {
        console.error(message);
        process.exit(2);
        return;
      }
      console.error(err && err.stack ? err.stack : message);
      process.exit(1);
    }
  })();
}
