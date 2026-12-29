/**
 * M47: sample-runner-backed executor adapter for the M30 ABBA paired runner.
 *
 * `runAbbaPairedRunner` (abba-runner.mjs) is DI-only: the caller supplies
 * `executeRun({ run, arm, runIndex }) => { timings }`. This module supplies a
 * real `executeRun` backed by the air sample runner
 * (`tools/air-sample-runner/run-sample.mjs`, `runSample`): each scheduled ABBA
 * run boots one sample page (headless Chrome via CDP) and reduces the sample
 * report's measured phase timings to the `{ timings }` record the M30 runner
 * validates and reduces (M16 `summarizeAbbaComparison`).
 *
 * Honesty / fail-closed contract (mirrors the M30 runner doctrine):
 * - Timings come only from the sample report's own measured blocks
 *   (`report.timings`, falling back to `report.diagnostics.timings`). A phase
 *   the boot did not publish (absent/null/junk) is OMITTED from the record, so
 *   the reducer reports it as honest null with n=0 -- never a fabricated 0.
 *   A measured 0 survives verbatim. `glUploadMs`/`uploadMs` are the same phase
 *   under two names: a measured `glUploadMs` wins, a lone `uploadMs` maps to
 *   `glUploadMs`, and two *different* measured values fail closed (throw)
 *   instead of silently picking one.
 * - A sample report that did not pass its own strict hard gate
 *   (`report.pass !== true`) throws: a failed boot's timings are never paired.
 *   The runner turns the throw into `valid:false, comparison:null` -- no
 *   partial comparison is fabricated.
 * - `windowValid` NEVER propagates from a sample report. The sample runner is
 *   a functional (non-perf-window) harness: `buildSampleReport` hardcodes
 *   `windowValid:false` / `perfClaim:false`. A report claiming either true is
 *   foreign/forged evidence and throws. The ABBA comparison's `windowValid`
 *   comes only from the enclosing clean-window claim passed to
 *   `runAbbaPairedRunner` (`input.windowValid`), exactly as before.
 * - A report with no timings block at all throws (a passing report always
 *   carries the shaped timings block; its absence means foreign evidence).
 * - Per-run output paths are derived here (`<outDir>/run-<NNNN>-<arm>/report.json`)
 *   so scheduled runs can never overwrite each other; caller-supplied
 *   `reportPath`/`screenshotPath`/`outDir`/`positional` in base or per-arm
 *   options are refused at creation time (function-resolved arm options are
 *   refused at run time).
 *
 * The real `runSample` module is imported lazily on first execution (and only
 * then), so importing this module -- and unit-testing it with an injected
 * fake `runSampleFn` -- never launches a browser. The default module is
 * `../air-sample-runner/run-sample.mjs` relative to this file; inject
 * `deps.runSampleFn` (or `deps.importModuleFn` + `deps.moduleUrl`) to drive
 * the adapter with mocks.
 *
 * Public surface:
 *   createSampleRunnerExecuteRun(options, deps) -> { executeRun, records }
 *   createArmDispatchExecuteRun(executorsByArm)   -> { executeRun, records }
 *   extractSampleTimings(report)                   -> measured timings record
 * `records` is a bounded in-memory log (one entry per scheduled run) of
 * `{ runIndex, arm, reportPath, exitCode, pass, measuredPhases }` on success
 * or `{ runIndex, arm, reportPath, error }` on failure -- evidence pointers
 * only, never timings themselves (timings flow through the M30 record).
 */

import path from 'node:path';

export const SAMPLE_REPORT_SCHEMA = 'air-sample-runner/1';
export const ABBA_SAMPLE_EXECUTOR_OPTION_KEYS = Object.freeze(['armOptions', 'baseOptions', 'outDir', 'runSampleFn']);
export const ABBA_SAMPLE_EXECUTOR_DEP_KEYS = Object.freeze(['runSampleFn', 'importModuleFn', 'moduleUrl']);
export const DISALLOWED_SAMPLE_OPTION_KEYS = Object.freeze(['reportPath', 'screenshotPath', 'outDir', 'positional']);

// Phase keys the sample runner's shaped timings block may publish (mirror of
// shapeTimingsSummary in run-sample.mjs). Anything outside this set in a
// report is ignored here and rejected downstream by the M30 runner's own
// allowlist if it ever reached a record -- it never does.
const SAMPLE_TIMING_MS_KEYS = Object.freeze([
  'frameMs', 'layoutMs', 'planMs', 'buildMs', 'glUploadMs', 'uploadMs', 'drawMs', 'backdropMs', 'wallToSettled',
]);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function show(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value);
  } catch {
    try {
      return String(value);
    } catch {
      return '[unprintable]';
    }
  }
}

function measuredMsOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function isReportsSegmentPath(resolvedPath) {
  return path.resolve(resolvedPath).split(/[\\/]+/).some((seg) => seg.toLowerCase() === 'reports');
}

function checkUnknownKeys(obj, allowed, subject, problems) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      problems.push(`${subject} has unknown key ${show(key)} (allowed: ${allowed.join(', ')})`);
    }
  }
}

function checkDisallowedOptionKeys(obj, subject, problems) {
  for (const key of DISALLOWED_SAMPLE_OPTION_KEYS) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      problems.push(`${subject} must not set ${show(key)}: per-run output paths are derived by the executor (got ${show(obj[key])})`);
    }
  }
}

function configError(problems) {
  const err = new TypeError(`invalid sample-runner executor configuration: ${problems.join('; ')}`);
  err.code = 'ABBA_SAMPLE_EXECUTOR_CONFIG_INVALID';
  err.problems = problems.slice();
  return err;
}

function sampleRunError(message) {
  const err = new Error(message);
  err.code = 'ABBA_SAMPLE_RUN_FAILED';
  return err;
}

/**
 * Sanitize an arm label for use in a per-run output directory name. Labels
 * are caller-chosen strings; anything outside `[A-Za-z0-9_-]` folds to `_`
 * (traversal sequences become harmless names, and the run index prefix keeps
 * every directory unique regardless).
 */
export function sanitizeArmLabelForPath(arm) {
  const clean = typeof arm === 'string' ? arm.replace(/[^A-Za-z0-9_-]+/g, '_') : '';
  return clean.length > 0 ? clean : 'arm';
}

/**
 * Extract the measured phase timings from one sample report into the flat
 * `{ timings }` vocabulary the M30 runner accepts. Only measured values
 * survive (finite >= 0 numbers; boolean `layoutRan`); absent/null/junk
 * phases are omitted (honest unmeasured), never fabricated as 0. Throws on
 * foreign evidence: wrong schema, a `windowValid`/`perfClaim` claim the
 * sample runner never makes, or a missing/non-object timings block.
 * `report.pass` gating lives in the executor (it needs the run context for
 * the error message); callers using this helper directly still get the
 * schema/claim/timings-block checks.
 */
export function extractSampleTimings(report) {
  if (report === null || typeof report !== 'object' || Array.isArray(report)) {
    throw sampleRunError(`sample report must be an object (got ${show(report)})`);
  }
  if (report.schema !== undefined && report.schema !== SAMPLE_REPORT_SCHEMA) {
    throw sampleRunError(`sample report schema ${show(report.schema)} is not ${show(SAMPLE_REPORT_SCHEMA)} (foreign report refused)`);
  }
  if (report.windowValid === true || report.perfClaim === true) {
    throw sampleRunError('sample report claims windowValid/perfClaim=true; the sample runner is a non-perf-window harness and never makes that claim (forged/foreign evidence refused)');
  }
  const diagTimings = report.diagnostics && typeof report.diagnostics === 'object' && !Array.isArray(report.diagnostics)
    ? report.diagnostics.timings
    : undefined;
  const block = report.timings !== undefined ? report.timings : diagTimings;
  if (block === null || typeof block !== 'object' || Array.isArray(block)) {
    throw sampleRunError('sample report carries no timings block (report.timings / report.diagnostics.timings); phase timings cannot be fabricated');
  }
  const timings = {};
  for (const key of SAMPLE_TIMING_MS_KEYS) {
    if (key === 'glUploadMs' || key === 'uploadMs') continue; // handled as one phase below
    const ms = measuredMsOrNull(block[key]);
    if (ms !== null) timings[key] = ms;
  }
  const glUploadMs = measuredMsOrNull(block.glUploadMs);
  const uploadMs = measuredMsOrNull(block.uploadMs);
  if (glUploadMs !== null && uploadMs !== null && glUploadMs !== uploadMs) {
    throw sampleRunError(`sample report publishes conflicting glUploadMs (${glUploadMs}) and uploadMs (${uploadMs}) for the same phase; refusing to pick one`);
  }
  const upload = glUploadMs !== null ? glUploadMs : uploadMs;
  if (upload !== null) timings.glUploadMs = upload;
  if (typeof block.layoutRan === 'boolean') timings.layoutRan = block.layoutRan;
  return timings;
}

function reportOrThrow(result) {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    throw sampleRunError(`sample runner returned a non-object result (got ${show(result)})`);
  }
  const report = Object.prototype.hasOwnProperty.call(result, 'report') ? result.report : result;
  if (report === null || typeof report !== 'object' || Array.isArray(report)) {
    throw sampleRunError(`sample runner result carries no report object (got ${show(report)})`);
  }
  if (report.pass !== true) {
    const reasonBits = [];
    if (Array.isArray(report.reasons)) reasonBits.push(...report.reasons.slice(0, 3).map((r) => String(r).slice(0, 240)));
    if (Array.isArray(report.failedChecks)) reasonBits.push(`failedChecks: ${report.failedChecks.slice(0, 6).join(', ')}`);
    const detail = reasonBits.length > 0 ? `: ${reasonBits.join(' | ').slice(0, 600)}` : '';
    throw sampleRunError(`sample report did not pass its hard gate (pass=${show(report.pass)}); its timings are refused${detail}`);
  }
  return report;
}

function validateStaticOptionObject(value, subject, problems) {
  if (!isPlainObject(value)) {
    problems.push(`${subject} must be a plain options object (got ${show(value)})`);
    return null;
  }
  checkDisallowedOptionKeys(value, subject, problems);
  return { ...value };
}

/**
 * Create the sample-runner-backed `executeRun` for `runAbbaPairedRunner`.
 *
 * options:
 *   outDir       (required) base directory for per-run sample reports;
 *                resolved absolute, `reports/` segment refused.
 *   armOptions   per-arm sample options: a plain map `{ [armLabel]: options }`
 *                (values may also be functions `({arm, runIndex, run}) => options`)
 *                or a single function `(armCtx) => options` for every arm.
 *   baseOptions  shared sample options merged under the per-arm options
 *                (per-arm wins). At least one of armOptions/baseOptions is
 *                required -- an executor with no sample options at all would
 *                silently boot the sample runner's default game for every arm.
 *   runSampleFn  optional injected `runSample(options) => { report, ... }`
 *                (also accepted as `deps.runSampleFn`; deps wins). Without
 *                either, the real module is lazily imported on first run.
 * deps:
 *   importModuleFn (moduleUrl) => Promise<module> -- lazy-import seam for tests.
 *   moduleUrl      override for the sample-runner module URL.
 *
 * Throws TypeError (code ABBA_SAMPLE_EXECUTOR_CONFIG_INVALID) on any invalid
 * configuration -- creation fails fast instead of failing mid-schedule.
 */
export function createSampleRunnerExecuteRun(options = {}, deps = {}) {
  const problems = [];
  if (!isPlainObject(options)) {
    throw configError([`options must be a plain object (got ${show(options)})`]);
  }
  if (!isPlainObject(deps)) {
    throw configError([`deps must be a plain object (got ${show(deps)})`]);
  }
  checkUnknownKeys(options, ABBA_SAMPLE_EXECUTOR_OPTION_KEYS, 'options', problems);
  checkUnknownKeys(deps, ABBA_SAMPLE_EXECUTOR_DEP_KEYS, 'deps', problems);

  const outDirRaw = options.outDir;
  let outDir = null;
  if (typeof outDirRaw !== 'string' || outDirRaw.trim() === '') {
    problems.push(`options.outDir must be a non-empty string (got ${show(outDirRaw)})`);
  } else {
    outDir = path.resolve(outDirRaw);
    if (isReportsSegmentPath(outDir)) {
      problems.push(`options.outDir must not be under a reports/ directory (case-insensitive): ${outDir}`);
    }
  }

  let baseOptions = null;
  if (options.baseOptions !== undefined) {
    baseOptions = validateStaticOptionObject(options.baseOptions, 'options.baseOptions', problems);
  }

  let armOptionsFn = null;
  let armOptionsMap = null;
  if (options.armOptions !== undefined) {
    if (typeof options.armOptions === 'function') {
      armOptionsFn = options.armOptions;
    } else if (isPlainObject(options.armOptions)) {
      armOptionsMap = {};
      for (const [label, value] of Object.entries(options.armOptions)) {
        if (label.length === 0) {
          problems.push('options.armOptions keys must be non-empty arm labels');
          continue;
        }
        if (typeof value === 'function') {
          armOptionsMap[label] = value;
        } else {
          const checked = validateStaticOptionObject(value, `options.armOptions[${show(label)}]`, problems);
          if (checked !== null) armOptionsMap[label] = checked;
        }
      }
    } else {
      problems.push(`options.armOptions must be a plain map of arm label -> options or a function (got ${show(options.armOptions)})`);
    }
  }
  if (armOptionsFn === null && armOptionsMap === null && baseOptions === null) {
    problems.push('at least one of options.armOptions / options.baseOptions is required (an executor with no sample options would boot the sample runner default game for every arm)');
  }

  const injectedRunSample = typeof deps.runSampleFn === 'function'
    ? deps.runSampleFn
    : (typeof options.runSampleFn === 'function' ? options.runSampleFn : null);
  if (options.runSampleFn !== undefined && typeof options.runSampleFn !== 'function') {
    problems.push(`options.runSampleFn must be a function when provided (got ${show(options.runSampleFn)})`);
  }
  if (deps.runSampleFn !== undefined && typeof deps.runSampleFn !== 'function') {
    problems.push(`deps.runSampleFn must be a function when provided (got ${show(deps.runSampleFn)})`);
  }
  if (deps.importModuleFn !== undefined && typeof deps.importModuleFn !== 'function') {
    problems.push(`deps.importModuleFn must be a function when provided (got ${show(deps.importModuleFn)})`);
  }
  if (deps.moduleUrl !== undefined && (typeof deps.moduleUrl !== 'string' || deps.moduleUrl.length === 0)) {
    problems.push(`deps.moduleUrl must be a non-empty string when provided (got ${show(deps.moduleUrl)})`);
  }
  if (problems.length > 0) throw configError(problems);

  const moduleUrl = typeof deps.moduleUrl === 'string' && deps.moduleUrl.length > 0
    ? deps.moduleUrl
    : new URL('../air-sample-runner/run-sample.mjs', import.meta.url).href;
  const importModuleFn = typeof deps.importModuleFn === 'function' ? deps.importModuleFn : null;

  const records = [];
  let runSamplePromise = null;
  async function resolveRunSampleFn() {
    if (injectedRunSample !== null) return injectedRunSample;
    if (runSamplePromise === null) {
      runSamplePromise = (async () => {
        const mod = importModuleFn !== null ? await importModuleFn(moduleUrl) : await import(moduleUrl);
        if (!mod || typeof mod.runSample !== 'function') {
          throw sampleRunError(`sample-runner module ${show(moduleUrl)} does not export a runSample function`);
        }
        return mod.runSample;
      })();
    }
    return runSamplePromise;
  }

  function resolveArmOptions(armCtx) {
    let armOpts = null;
    if (armOptionsFn !== null) {
      armOpts = armOptionsFn(Object.freeze({ ...armCtx }));
    } else if (armOptionsMap !== null) {
      if (!Object.prototype.hasOwnProperty.call(armOptionsMap, armCtx.arm)) {
        throw sampleRunError(`no sample options configured for arm ${show(armCtx.arm)} (configured arms: ${Object.keys(armOptionsMap).join(', ') || '(none)'})`);
      }
      const value = armOptionsMap[armCtx.arm];
      armOpts = typeof value === 'function' ? value(Object.freeze({ ...armCtx })) : value;
    }
    if (armOpts === null || armOpts === undefined) armOpts = {};
    if (!isPlainObject(armOpts)) {
      throw sampleRunError(`sample options for arm ${show(armCtx.arm)} must resolve to a plain object (got ${show(armOpts)})`);
    }
    const localProblems = [];
    checkDisallowedOptionKeys(armOpts, `sample options for arm ${show(armCtx.arm)}`, localProblems);
    if (localProblems.length > 0) {
      throw sampleRunError(localProblems.join('; '));
    }
    return armOpts;
  }

  async function executeRun(arg) {
    const armCtx = {
      arm: arg && typeof arg === 'object' ? arg.arm : undefined,
      runIndex: arg && typeof arg === 'object' ? arg.runIndex : undefined,
      run: arg && typeof arg === 'object' ? (arg.run ?? null) : null,
    };
    if (typeof armCtx.arm !== 'string' || armCtx.arm.length === 0) {
      throw sampleRunError(`executeRun requires a non-empty arm label (got ${show(armCtx.arm)})`);
    }
    if (!Number.isInteger(armCtx.runIndex) || armCtx.runIndex < 0) {
      throw sampleRunError(`executeRun requires a non-negative integer runIndex for the per-run output path (got ${show(armCtx.runIndex)})`);
    }
    const reportPath = path.join(
      outDir,
      `run-${String(armCtx.runIndex).padStart(4, '0')}-${sanitizeArmLabelForPath(armCtx.arm)}`,
      'report.json',
    );
    try {
      const armOpts = resolveArmOptions(armCtx);
      const sampleOptions = { ...(baseOptions ?? {}), ...armOpts, reportPath };
      const runSampleFn = await resolveRunSampleFn();
      const result = await runSampleFn(sampleOptions);
      const report = reportOrThrow(result);
      const timings = extractSampleTimings(report);
      const exitCode = result && typeof result === 'object' && !Array.isArray(result)
        && typeof result.exitCode === 'number' && Number.isFinite(result.exitCode)
        ? result.exitCode
        : null;
      records.push({
        runIndex: armCtx.runIndex,
        arm: armCtx.arm,
        reportPath,
        exitCode,
        pass: true,
        measuredPhases: Object.keys(timings).filter((k) => k !== 'layoutRan').length,
      });
      return { timings };
    } catch (err) {
      records.push({
        runIndex: armCtx.runIndex,
        arm: armCtx.arm,
        reportPath,
        error: err && err.message ? String(err.message).slice(0, 400) : String(err),
      });
      throw err;
    }
  }

  return { executeRun, records };
}

/**
 * Compose per-arm `executeRun` functions into one dispatching executor for
 * `runAbbaPairedRunner`: the arm label from the schedule selects the executor
 * (an arm can never relabel itself -- the M30 runner passes the planned arm,
 * and a missing executor for a scheduled arm throws instead of falling back
 * to the other arm's numbers).
 *
 * `executorsByArm`: plain map `{ [armLabel]: executeRun }` with >= 1 entry.
 * Returns `{ executeRun, records }` where records logs `{ runIndex, arm }`
 * per dispatched run (per-executor detail stays with each executor).
 */
export function createArmDispatchExecuteRun(executorsByArm) {
  const problems = [];
  if (!isPlainObject(executorsByArm)) {
    throw configError([`executorsByArm must be a plain map of arm label -> executeRun function (got ${show(executorsByArm)})`]);
  }
  const entries = Object.entries(executorsByArm);
  if (entries.length === 0) {
    problems.push('executorsByArm must configure at least one arm executor');
  }
  for (const [label, fn] of entries) {
    if (label.length === 0) problems.push('executorsByArm keys must be non-empty arm labels');
    if (typeof fn !== 'function') problems.push(`executorsByArm[${show(label)}] must be an executeRun function (got ${show(fn)})`);
  }
  if (problems.length > 0) throw configError(problems);

  const byArm = { ...executorsByArm };
  const records = [];
  async function executeRun(arg) {
    const arm = arg && typeof arg === 'object' ? arg.arm : undefined;
    const runIndex = arg && typeof arg === 'object' ? arg.runIndex : undefined;
    if (typeof arm !== 'string' || arm.length === 0 || !Object.prototype.hasOwnProperty.call(byArm, arm)) {
      throw sampleRunError(`no executor configured for arm ${show(arm)} (configured arms: ${Object.keys(byArm).join(', ')})`);
    }
    records.push({ runIndex: Number.isInteger(runIndex) ? runIndex : null, arm });
    return byArm[arm](arg);
  }
  return { executeRun, records };
}
