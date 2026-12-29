/**
 * Final-form AIR canvas visual/pixel regression gate (M48).
 *
 * Final-form contract (ADR-028 / ADR-030): a game renders into ONE visible
 * WebGL2 `<canvas>` (the shared pipeline `PIPELINE_MODE = 'webgl2'` in
 * `src/air-web-boot/boot.mjs`, or the AIR1 native runtime engine tag
 * `'air-native'`) with zero visible non-canvas DOM UI. This module composes
 * the existing fail-closed pixel, recall, diagnostics and render-run checks
 * into one deterministic `air-final-form-gate/1` verdict — thresholds are
 * NEVER relaxed, a missing golden or missing expected text list fails closed,
 * and unknown options/threshold keys fail closed.
 *
 * Two pure/injectable entry points (neither ever launches a browser itself):
 *   - `evaluateFinalFormGate(input, options)` — pure, synchronous, never
 *     throws; identical inputs produce deep-equal, JSON-stable reports.
 *   - `runFinalFormGate(options, deps)` — async orchestrator over an injected
 *     `deps.runBrowserGateFn` (defaults to `runBrowserGate` from
 *     `./browser-gate.mjs`, which itself only calls the injected `driver`)
 *     and/or `deps.evaluateSampleGateFn` (defaults to `evaluateSampleGate`
 *     from `./sample-gate.mjs`). Browser tests inject fake drivers only.
 *
 * Pixel hook (`pixel` check): when `originalBytes`/`airBytes` (or
 * `goldenPng`/`screenshotBytes`) are supplied, pixels are ALWAYS recomputed
 * from bytes — a caller-supplied `pixelVerdict`/`visualDiff` never substitutes
 * for byte-derived evidence, and supplying conflicting summary fields fails
 * closed. Default pixel thresholds are the strict zeros from
 * `DEFAULT_SAMPLE_GATE_THRESHOLDS` (tolerance 0). Callers may pass explicit
 * `thresholds` / `pixelThresholds` (e.g. AA budgets for cross-engine font AA),
 * which are validated by `evaluatePixelGate` (unknown keys and out-of-range
 * limits fail closed; thresholds are never tightened or relaxed silently).
 *
 * Pipeline mode policy: the final-form web pipeline reports
 * `diagnostics.mode === 'webgl2'` (or `report.mode === 'webgl2'`), and the
 * AIR1 native runtime probe (`probe.diagnostics`) reports
 * `engine === 'air-native'`. An explicit `modeExpect` (e.g. `'webgl2'` or
 * `'webgl2-3d'`) tightens `mode` to that exact string when present; a
 * `'canvas2d'` fallback mode always fails. Screenshot fallback captures
 * (`via === 'canvas-toDataURL'` or `fallback === true`) always fail closed.
 */

import { computeDiffStats, evaluatePixelGate } from './png-diff.mjs';
import { evaluateRecallGate, strictRecallPass } from './recall.mjs';
import { checkDiagnosticsSnapshot } from './diagnostics-check.mjs';
import { evaluateRenderRunGate, assertNoDomUiEvidence } from './render-run-check.mjs';
import {
  runBrowserGate as defaultRunBrowserGate,
  buildBrowserProbeScript,
  BROWSER_GATE_IDS,
  BROWSER_GATE_CONFIG_KEYS,
  exitCodeForReport as browserGateExitCode,
} from './browser-gate.mjs';
import { DEFAULT_SAMPLE_GATE_THRESHOLDS } from './sample-gate.mjs';

export const FINAL_FORM_GATE_SCHEMA = 'air-final-form-gate/1';
export const FINAL_FORM_GATE_SCHEMA_VERSION = 1;
export const FINAL_FORM_WEB_PIPELINE_MODE = 'webgl2';
export const FINAL_FORM_NATIVE_ENGINE = 'air-native';
export const FINAL_FORM_SCREEN_CANVAS_ID = 'air-canvas';

export const FINAL_FORM_GATE_CHECK_IDS = Object.freeze([
  'config',
  'sample',
  'zero-dom',
  'mode',
  'diagnostics',
  'render-runs',
  'recall',
  'pixel',
]);

const PIXEL_THRESHOLD_KEYS = Object.freeze([
  'maxDiffPixels', 'maxDiffRatio', 'maxChannelDiff', 'maxInkMass',
]);
const SAMPLE_THRESHOLD_KEYS = Object.freeze([
  ...PIXEL_THRESHOLD_KEYS, 'maxHotspotTiles', 'tolerance',
]);
const INPUT_KEYS = Object.freeze([
  'gameId',
  'sampleReport',
  'report',
  'probe',
  'diagnostics',
  'zeroDom',
  'screenshot',
  'originalBytes',
  'airBytes',
  'goldenPng',
  'screenshotBytes',
  'pixelThresholds',
  'thresholds',
  'tolerance',
  'modeExpect',
  'canvasId',
  'expectedRuns',
  'expected',
  'recallThresholds',
  'browserGateReport',
  'sampleGateReport',
  'extraReasons',
]);
const OPTION_KEYS = Object.freeze([
  'gameId',
  'pixelThresholds',
  'thresholds',
  'tolerance',
  'modeExpect',
  'canvasId',
  'expectedRuns',
  'expected',
  'recallThresholds',
  'requireRecall',
  'requireRenderedRuns',
  'requireReady',
  'minFrameCount',
  'allowCanvasToDataUrl',
  'browserGateConfig',
  'probe',
]);

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  try {
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function own(obj, key) {
  return obj !== null && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
}

function describeValue(value) {
  if (typeof value === 'string') return JSON.stringify(value.length > 120 ? `${value.slice(0, 120)}...` : value);
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function errorMessage(err) {
  try {
    if (err && typeof err.message === 'string') return err.message.slice(0, 500);
    return String(err).slice(0, 500);
  } catch {
    return 'unreadable error';
  }
}

function numOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  return null;
}

function checkUnknownKeys(obj, allowed, label, reasons) {
  if (!isPlainObject(obj)) return;
  let keys = [];
  try {
    keys = Object.keys(obj);
  } catch (err) {
    reasons.push(`${label} keys could not be read: ${errorMessage(err)}`);
    return;
  }
  for (const key of keys) {
    if (!allowed.includes(key)) reasons.push(`unknown ${label} option: ${key}`);
  }
}

function resolvePixelThresholds(src, opts, reasons) {
  const merged = { ...DEFAULT_SAMPLE_GATE_THRESHOLDS };
  const candidates = [
    ['input.thresholds', src.thresholds],
    ['input.pixelThresholds', src.pixelThresholds],
    ['options.thresholds', opts.thresholds],
    ['options.pixelThresholds', opts.pixelThresholds],
  ];
  for (const [label, raw] of candidates) {
    if (raw === undefined || raw === null) continue;
    if (!isPlainObject(raw)) {
      reasons.push(`${label} must be a plain object, got ${describeValue(raw)}`);
      continue;
    }
    for (const key of Object.keys(raw)) {
      if (!SAMPLE_THRESHOLD_KEYS.includes(key)) {
        reasons.push(`unknown pixel threshold key in ${label}: ${key}`);
      } else if (raw[key] !== undefined) {
        merged[key] = raw[key];
      }
    }
  }
  const rawTol = src.tolerance !== undefined ? src.tolerance : opts.tolerance;
  if (rawTol !== undefined) merged.tolerance = rawTol;

  for (const key of PIXEL_THRESHOLD_KEYS) {
    const v = merged[key];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
      reasons.push(`pixel threshold ${key} must be a finite number >= 0, got ${describeValue(v)}`);
    }
  }
  if (!Number.isInteger(merged.maxDiffPixels)) {
    reasons.push(`pixel threshold maxDiffPixels must be an integer >= 0, got ${describeValue(merged.maxDiffPixels)}`);
  }
  if (typeof merged.maxDiffRatio === 'number' && merged.maxDiffRatio > 1) {
    reasons.push(`pixel threshold maxDiffRatio must be <= 1, got ${describeValue(merged.maxDiffRatio)}`);
  }
  if (typeof merged.maxChannelDiff === 'number' && merged.maxChannelDiff > 255) {
    reasons.push(`pixel threshold maxChannelDiff must be <= 255, got ${describeValue(merged.maxChannelDiff)}`);
  }
  if (typeof merged.maxInkMass === 'number' && merged.maxInkMass > 1) {
    reasons.push(`pixel threshold maxInkMass must be <= 1, got ${describeValue(merged.maxInkMass)}`);
  }
  if (typeof merged.tolerance !== 'number' || !Number.isFinite(merged.tolerance)
    || merged.tolerance < 0 || merged.tolerance > 255) {
    reasons.push(`pixel threshold tolerance must be a finite number in [0, 255], got ${describeValue(merged.tolerance)}`);
  }
  const pixelThresholds = {};
  for (const key of PIXEL_THRESHOLD_KEYS) pixelThresholds[key] = merged[key];
  return { pixelThresholds, tolerance: merged.tolerance, resolved: merged };
}

function resolveRecallThresholds(src, opts, reasons) {
  const hasRecallSource = (src.expectedRuns !== undefined && src.expectedRuns !== null)
    || (src.expected !== undefined && src.expected !== null)
    || (opts.expectedRuns !== undefined && opts.expectedRuns !== null)
    || (opts.expected !== undefined && opts.expected !== null)
    || (src.recallThresholds !== undefined && src.recallThresholds !== null)
    || (opts.recallThresholds !== undefined && opts.recallThresholds !== null);
  if (!hasRecallSource) return { thresholds: null, present: false };

  const merged = {};
  let badShape = false;
  for (const [label, raw] of [
    ['input.recallThresholds', src.recallThresholds],
    ['options.recallThresholds', opts.recallThresholds],
  ]) {
    if (raw === undefined || raw === null) continue;
    if (!isPlainObject(raw)) {
      reasons.push(`${label} must be a plain object, got ${describeValue(raw)}`);
      badShape = true;
      continue;
    }
    for (const [k, v] of Object.entries(raw)) {
      if (Object.hasOwn(merged, k) && merged[k] !== v) {
        reasons.push(`conflicting recallThresholds.${k} between input and options`);
      }
      merged[k] = v;
    }
  }
  if (opts.requireRecall === true) {
    merged.threshold = 1;
    merged.maxMissing = 0;
    merged.requireNoMissing = true;
  }
  if (badShape) return { thresholds: merged, present: true };
  const probe = strictRecallPass({ recall: 1, missing: [], missingCount: 0, expectedTotal: 0, matched: 0 }, merged);
  for (const r of probe.reasons) reasons.push(`recallThresholds: ${r}`);
  return { thresholds: merged, present: true };
}

function makeCheck(id, pass, reasons, extra = {}) {
  return { id, pass: Boolean(pass), status: 'evaluated', reasons: [...reasons], ...extra };
}

function extractEvidence(src, report, probe) {
  const reportSample = isPlainObject(src.sampleReport) ? src.sampleReport : (isPlainObject(src.report) ? src.report : null);
  const r = report || reportSample;
  const zeroDomBlock = isPlainObject(src.zeroDom) ? src.zeroDom : (r && isPlainObject(r.zeroDom) ? r.zeroDom : null);
  const zeroDomProbe = zeroDomBlock && isPlainObject(zeroDomBlock.probe) ? zeroDomBlock.probe : null;
  const z = {};
  const fields = [
    'canvasCount', 'visibleCanvasCount', 'canvasId', 'canvasVisible',
    'visibleNonCanvasCount', 'visibleNonCanvas', 'queryLog',
  ];
  for (const f of fields) {
    if (probe && own(probe, f) && probe[f] !== undefined) z[f] = probe[f];
    else if (zeroDomProbe && own(zeroDomProbe, f) && zeroDomProbe[f] !== undefined) z[f] = zeroDomProbe[f];
  }
  const diagnostics = isPlainObject(src.diagnostics) ? src.diagnostics
    : (probe && isPlainObject(probe.diagnostics) ? probe.diagnostics : null);
  const screenshot = isPlainObject(src.screenshot) ? src.screenshot
    : (r && isPlainObject(r.screenshot) ? r.screenshot : null);
  return { zeroDom: z, zeroDomBlock, diagnostics, screenshot, report: r };
}

function evaluateZeroDom(z, canvasId, zeroDomBlock) {
  const reasons = [];
  if (zeroDomBlock && own(zeroDomBlock, 'pass') && zeroDomBlock.pass !== true) {
    reasons.push(`sample report zeroDom.pass must be true, got ${describeValue(zeroDomBlock.pass)}`);
  }
  const probeEvidence = {
    canvasCount: own(z, 'canvasCount') ? z.canvasCount : undefined,
    visibleNonCanvas: own(z, 'visibleNonCanvas') ? z.visibleNonCanvas
      : (z.visibleNonCanvasCount === 0 ? [] : undefined),
    queryLog: own(z, 'queryLog') ? z.queryLog : [],
  };
  if (!own(z, 'queryLog')) {
    reasons.push('zero-DOM queryLog evidence missing (fail-closed)');
  }
  const verdict = assertNoDomUiEvidence(probeEvidence);
  reasons.push(...verdict.failures);
  if (z.visibleNonCanvasCount !== 0 && z.visibleNonCanvasCount !== undefined) {
    reasons.push(`visibleNonCanvasCount must be 0, got ${describeValue(z.visibleNonCanvasCount)}`);
  }
  if (!own(z, 'visibleNonCanvasCount')) {
    reasons.push('visibleNonCanvasCount missing from zero-DOM evidence (fail-closed)');
  }
  if (z.visibleCanvasCount !== 1) {
    reasons.push(`visibleCanvasCount must be 1, got ${describeValue(z.visibleCanvasCount)}`);
  }
  if (z.canvasId !== canvasId) {
    reasons.push(`canvasId must be ${JSON.stringify(canvasId)}, got ${describeValue(z.canvasId)}`);
  }
  if (z.canvasVisible !== true) {
    reasons.push(`canvasVisible must be true, got ${describeValue(z.canvasVisible)}`);
  }
  return [...new Set(reasons)];
}

function failClosedReport(message, checkIds = FINAL_FORM_GATE_CHECK_IDS) {
  const reason = `final-form gate evaluation failed closed: ${message}`;
  const checks = {};
  for (const id of checkIds) checks[id] = makeCheck(id, false, [reason]);
  return {
    schema: FINAL_FORM_GATE_SCHEMA,
    schemaVersion: FINAL_FORM_GATE_SCHEMA_VERSION,
    pass: false,
    ok: false,
    windowValid: false,
    perfClaim: false,
    gameId: null,
    mode: null,
    engine: null,
    thresholds: { ...DEFAULT_SAMPLE_GATE_THRESHOLDS },
    checks,
    failedChecks: [...checkIds],
    reasons: checkIds.map((id) => `${id}: ${reason}`),
  };
}

/**
 * Pure final-form gate evaluation. Never throws, never reads clocks or
 * launches processes. `input` evidence sources (any combination; when both
 * `__audit` probe diagnostics and a sample runner report are supplied they
 * cross-check each other and conflicts fail closed):
 *   - `sampleReport` (or `report`): `air-sample-runner/1` report,
 *   - `probe`: `collectAirBrowserEvidenceInPage` result (carries `diagnostics`),
 *   - `diagnostics` / `zeroDom` / `screenshot`: direct overrides (conflicts
 *     with report fields fail closed rather than mask),
 *   - `originalBytes` + `airBytes` (or `goldenPng` + `screenshotBytes`) for the
 *     recomputed pixel gate,
 *   - `browserGateReport`: optional prior `runBrowserGate` report whose gates
 *     must all pass (forged `ok: true` over failed gates fails closed).
 */
export function evaluateFinalFormGate(input = {}, options = {}) {
  try {
    return evaluateFinalFormGateInner(input, options);
  } catch (err) {
    return failClosedReport(errorMessage(err));
  }
}

function evaluateFinalFormGateInner(input, options) {
  const inputShapeOk = isPlainObject(input);
  const optionsShapeOk = isPlainObject(options);
  const src = inputShapeOk ? input : {};
  const opts = optionsShapeOk ? options : {};

  // ---- config check ----
  const configReasons = [];
  if (!inputShapeOk) configReasons.push(`input must be a plain object, got ${describeValue(input)}`);
  if (!optionsShapeOk) configReasons.push(`options must be a plain object, got ${describeValue(options)}`);
  checkUnknownKeys(src, INPUT_KEYS, 'input', configReasons);
  checkUnknownKeys(opts, OPTION_KEYS, 'options', configReasons);
  if (src.browserGateConfig !== undefined || opts.browserGateConfig !== undefined) {
    const cfg = src.browserGateConfig !== undefined ? src.browserGateConfig : opts.browserGateConfig;
    if (!isPlainObject(cfg)) {
      configReasons.push('browserGateConfig must be a plain object when supplied');
    } else {
      for (const key of Object.keys(cfg)) {
        if (!BROWSER_GATE_CONFIG_KEYS.includes(key)) {
          configReasons.push(`unknown browserGateConfig option: ${key}`);
        }
      }
    }
  }
  if (src.allowCanvasToDataUrl !== undefined && opts.allowCanvasToDataUrl !== undefined
    && src.allowCanvasToDataUrl !== opts.allowCanvasToDataUrl) {
    configReasons.push('allowCanvasToDataUrl supplied on both input and options with conflicting values');
  }
  const allowCanvasToDataUrl = opts.allowCanvasToDataUrl !== undefined
    ? opts.allowCanvasToDataUrl : src.allowCanvasToDataUrl;
  if (allowCanvasToDataUrl !== undefined && allowCanvasToDataUrl !== false) {
    configReasons.push('final-form gate never allows canvas-toDataURL fallback screenshots (allowCanvasToDataUrl must be false)');
  }
  for (const [label, v] of [
    ['requireRecall', opts.requireRecall],
    ['requireRenderedRuns', opts.requireRenderedRuns],
    ['requireReady', opts.requireReady],
  ]) {
    if (v !== undefined && typeof v !== 'boolean') configReasons.push(`${label} must be a boolean when present`);
  }
  if (opts.minFrameCount !== undefined && (!Number.isInteger(opts.minFrameCount) || opts.minFrameCount < 0)) {
    configReasons.push('minFrameCount must be an integer >= 0 when present');
  }

  const { pixelThresholds, tolerance, resolved: resolvedThresholds } = resolvePixelThresholds(src, opts, configReasons);
  const recallThresholdInfo = resolveRecallThresholds(src, opts, configReasons);
  const pixelConfigOk = configReasons.length === 0;

  const canvasIdRaw = src.canvasId !== undefined ? src.canvasId : opts.canvasId;
  const canvasId = canvasIdRaw === undefined ? FINAL_FORM_SCREEN_CANVAS_ID : canvasIdRaw;
  if (typeof canvasId !== 'string' || canvasId.length === 0) {
    configReasons.push(`canvasId must be a non-empty string, got ${describeValue(canvasIdRaw)}`);
  }
  const modeExpectRaw = src.modeExpect !== undefined ? src.modeExpect : opts.modeExpect;
  if (modeExpectRaw !== undefined && (typeof modeExpectRaw !== 'string' || modeExpectRaw.trim() === '')) {
    configReasons.push(`modeExpect must be a non-blank string when present, got ${describeValue(modeExpectRaw)}`);
  }
  const modeExpect = typeof modeExpectRaw === 'string' && modeExpectRaw.trim() !== '' ? modeExpectRaw.trim() : null;

  const reportInput = own(src, 'sampleReport') ? src.sampleReport : (own(src, 'report') ? src.report : undefined);
  const report = isPlainObject(reportInput) ? reportInput : null;
  const probe = isPlainObject(src.probe) ? src.probe : null;
  const { zeroDom: z, zeroDomBlock, diagnostics, screenshot } = extractEvidence(src, report, probe);
  const engineName = diagnostics && typeof diagnostics.engine === 'string' ? diagnostics.engine : null;

  const modeValues = [];
  if (report && own(report, 'mode') && report.mode !== undefined && report.mode !== null) modeValues.push(['report.mode', report.mode]);
  if (report && isPlainObject(report.diagnostics) && own(report.diagnostics, 'mode')
    && report.diagnostics.mode !== undefined && report.diagnostics.mode !== null) {
    modeValues.push(['report.diagnostics.mode', report.diagnostics.mode]);
  }
  if (report && isPlainObject(report.diagnostics) && typeof report.diagnostics.engine === 'string'
    && report.diagnostics.engine !== FINAL_FORM_NATIVE_ENGINE) {
    modeValues.push(['report.diagnostics.engine', `engine:${report.diagnostics.engine}`]);
  }
  if (probe && own(probe, 'mode') && probe.mode !== undefined && probe.mode !== null) modeValues.push(['probe.mode', probe.mode]);

  // ---- sample / browser-gate evidence check ----
  const sampleReasons = [];
  if (reportInput !== undefined && reportInput !== null && !report) {
    sampleReasons.push(`sampleReport must be a plain object, got ${describeValue(reportInput)}`);
  }
  if (report) {
    if (report.schema !== 'air-sample-runner/1') {
      sampleReasons.push(`sample report schema must be "air-sample-runner/1", got ${describeValue(report.schema)}`);
    }
    if (report.pass !== true) sampleReasons.push(`sample report pass must be true, got ${describeValue(report.pass)}`);
    if (report.ok !== true) sampleReasons.push(`sample report ok must be true, got ${describeValue(report.ok)}`);
    if (Array.isArray(report.failedChecks) && report.failedChecks.length > 0) {
      sampleReasons.push(`sample report failedChecks non-empty: ${report.failedChecks.join(', ')}`);
    }
    if (Array.isArray(report.reasons) && report.reasons.length > 0) {
      sampleReasons.push(`sample report reasons non-empty: ${report.reasons.slice(0, 3).join('; ')}`);
    }
    if (report.stepsPass === false) sampleReasons.push('sample report stepsPass === false');
    if (report.stepsTimedOut === true) sampleReasons.push('sample report stepsTimedOut === true');
  }
  const browserGateReport = isPlainObject(src.browserGateReport) ? src.browserGateReport : null;
  if (src.browserGateReport !== undefined && src.browserGateReport !== null && !browserGateReport) {
    sampleReasons.push('browserGateReport must be a plain object when supplied');
  }
  if (browserGateReport) {
    if (browserGateReport.schema !== 'air-browser-gate/1') {
      sampleReasons.push(`browserGateReport schema must be "air-browser-gate/1", got ${describeValue(browserGateReport.schema)}`);
    }
    if (browserGateReport.ok !== true || browserGateExitCode(browserGateReport) !== 0) {
      sampleReasons.push('browserGateReport did not pass (ok/exitCode cross-check failed, fail-closed)');
    }
    if (!Array.isArray(browserGateReport.gates)) {
      sampleReasons.push('browserGateReport.gates must be an array (fail-closed)');
    } else {
      for (const id of BROWSER_GATE_IDS) {
        const g = browserGateReport.gates.find((entry) => entry && entry.id === id);
        if (!g || g.pass !== true) sampleReasons.push(`browserGateReport gate ${id} missing or not passing`);
      }
    }
  }

  // ---- zero-dom check ----
  const zeroDomReasons = evaluateZeroDom(z, canvasId, zeroDomBlock);

  // ---- mode check ----
  const modeReasons = [];
  if (modeValues.length === 0 && !diagnostics) {
    modeReasons.push('final-form pipeline mode/engine evidence missing (fail-closed)');
  }
  const modeEntries = modeValues.filter(([, v]) => typeof v === 'string' && !v.startsWith('engine:'));
  for (const [label, v] of modeValues) {
    if (typeof v === 'string' && v.startsWith('engine:')) {
      modeReasons.push(`report.diagnostics.engine must be "${FINAL_FORM_NATIVE_ENGINE}", got ${JSON.stringify(v.slice(7))}`);
    } else if (typeof v !== 'string' || v.length === 0) {
      modeReasons.push(`${label} must be a non-empty string, got ${describeValue(v)}`);
    } else if (v === 'canvas2d') {
      modeReasons.push(`${label} is canvas2d fallback (final-form requires WebGL2 canvas pipeline)`);
    }
  }
  const canonicalMode = modeEntries.length > 0 ? modeEntries[0][1] : null;
  for (let i = 1; i < modeEntries.length; i++) {
    const [label, value] = modeEntries[i];
    if (value !== modeEntries[0][1]) {
      modeReasons.push(`${label} (${JSON.stringify(value)}) conflicts with ${modeEntries[0][0]} (${JSON.stringify(modeEntries[0][1])})`);
    }
  }
  if (modeExpect) {
    const nativeCanvasSatisfiesWebgl = modeExpect === FINAL_FORM_WEB_PIPELINE_MODE
      && canonicalMode === null && engineName === FINAL_FORM_NATIVE_ENGINE;
    if (canonicalMode !== modeExpect && !nativeCanvasSatisfiesWebgl) {
      modeReasons.push(`pipeline mode ${JSON.stringify(canonicalMode)} does not match modeExpect ${JSON.stringify(modeExpect)}`);
    }
  } else if (canonicalMode !== null) {
    if (canonicalMode !== FINAL_FORM_WEB_PIPELINE_MODE) {
      modeReasons.push(`pipeline mode must be "${FINAL_FORM_WEB_PIPELINE_MODE}" for final-form canvas path (got ${JSON.stringify(canonicalMode)})`);
    }
  }
  const engine = engineName;
  if (diagnostics && engine !== FINAL_FORM_NATIVE_ENGINE) {
    modeReasons.push(`diagnostics.engine must be "${FINAL_FORM_NATIVE_ENGINE}", got ${describeValue(engine)}`);
  }
  if (modeEntries.length === 0 && diagnostics && engine === FINAL_FORM_NATIVE_ENGINE) {
    for (let i = modeReasons.length - 1; i >= 0; i--) {
      if (modeReasons[i].includes('pipeline mode/engine evidence missing')) modeReasons.splice(i, 1);
    }
  }
  if (src.diagnostics !== undefined && src.diagnostics !== null && !isPlainObject(src.diagnostics)) {
    modeReasons.push('input.diagnostics must be a plain object when supplied');
  }

  // ---- diagnostics check ----
  const diagnosticsReasons = [];
  const requireRenderedRuns = opts.requireRenderedRuns !== false;
  const requireReady = opts.requireReady !== false;
  if (diagnostics) {
    const check = checkDiagnosticsSnapshot(diagnostics, { requireRenderedRuns });
    diagnosticsReasons.push(...check.errors);
    if (requireReady && diagnostics.ready !== true) diagnosticsReasons.push('diagnostics.ready must be true');
    if (opts.minFrameCount !== undefined && !(diagnostics.frameCount >= opts.minFrameCount)) {
      diagnosticsReasons.push(`diagnostics.frameCount ${describeValue(diagnostics.frameCount)} below minFrameCount ${opts.minFrameCount}`);
    }
  } else if (report) {
    if (!isPlainObject(report.diagnostics) || report.diagnostics.present !== true) {
      diagnosticsReasons.push('sample report boot diagnostics missing (present !== true, fail-closed)');
    } else {
      const rd = report.diagnostics;
      if (numOrNull(rd.frameCount) === null || rd.frameCount < 1) {
        diagnosticsReasons.push(`sample report diagnostics.frameCount must be a positive finite number, got ${describeValue(rd.frameCount)}`);
      }
      if (numOrNull(rd.errorCount) === null || rd.errorCount !== 0) {
        diagnosticsReasons.push(`sample report diagnostics.errorCount must be 0, got ${describeValue(rd.errorCount)}`);
      }
      if (isPlainObject(rd.scripts) && numOrNull(rd.scripts.failed) !== 0) {
        diagnosticsReasons.push(`sample report diagnostics.scripts.failed must be 0, got ${describeValue(rd.scripts.failed)}`);
      }
    }
  } else {
    diagnosticsReasons.push('final-form diagnostics evidence missing (fail-closed)');
  }
  const sampleDiag = report && isPlainObject(report.diagnostics) ? report.diagnostics : null;
  if (diagnostics && sampleDiag && numOrNull(sampleDiag.frameCount) !== null
    && diagnostics.frameCount !== sampleDiag.frameCount) {
    diagnosticsReasons.push(`diagnostics.frameCount ${describeValue(diagnostics.frameCount)} conflicts with sample report frameCount ${sampleDiag.frameCount}`);
  }

  // ---- render-runs check ----
  const renderRunReasons = [];
  let instanceCount = 0;
  if (diagnostics) {
    const rr = evaluateRenderRunGate(diagnostics, { requireRenderedRuns });
    instanceCount = rr.instanceCount;
    if (!rr.pass) renderRunReasons.push(...rr.reasons);
  } else if (requireRenderedRuns) {
    renderRunReasons.push('renderedRuns evidence missing (no __audit diagnostics snapshot; fail-closed)');
  }

  // ---- screenshot hygiene (folded into sample check) ----
  if (screenshot) {
    if (screenshot.fallback === true || screenshot.via === 'canvas-toDataURL') {
      sampleReasons.push('screenshot captured via canvas-toDataURL fallback (fail-closed)');
    } else if (own(screenshot, 'fallback') && screenshot.fallback !== undefined && typeof screenshot.fallback !== 'boolean') {
      sampleReasons.push('screenshot.fallback must be a boolean when present');
    }
    if (screenshot.settleStable === false) sampleReasons.push('screenshot.settleStable === false');
    if (Array.isArray(screenshot.errors) && screenshot.errors.length > 0) {
      sampleReasons.push(`screenshot.errors non-empty: ${screenshot.errors.slice(0, 3).join('; ')}`);
    } else if (own(screenshot, 'errors') && screenshot.errors !== null && !Array.isArray(screenshot.errors)) {
      sampleReasons.push('screenshot.errors must be an array when present');
    }
    if (own(screenshot, 'present') && screenshot.present !== true) {
      sampleReasons.push('screenshot.present must be true');
    }
  }

  // ---- recall check ----
  const recallReasons = [];
  let recallMetrics = null;
  const expectedRuns = src.expectedRuns !== undefined ? src.expectedRuns
    : (src.expected !== undefined ? src.expected
      : (opts.expectedRuns !== undefined ? opts.expectedRuns : opts.expected));
  const renderedRuns = diagnostics && Array.isArray(diagnostics.renderedRuns)
    ? diagnostics.renderedRuns
    : (probe && Array.isArray(probe.renderedRuns) ? probe.renderedRuns : null);
  if (expectedRuns === undefined || expectedRuns === null) {
    recallReasons.push('final-form strict recall requires expectedRuns (non-empty list of expected text runs) (fail-closed)');
  } else if (!renderedRuns) {
    recallReasons.push('recall gate requires renderedRuns array from diagnostics (fail-closed)');
  } else {
    const verdict = evaluateRecallGate(expectedRuns, renderedRuns, recallThresholdInfo.thresholds || {});
    recallReasons.push(...verdict.reasons);
    recallMetrics = {
      expectedTotal: verdict.expectedTotal,
      renderedTotal: verdict.renderedTotal,
      matched: verdict.matched,
      recall: verdict.recall,
      precision: verdict.precision,
      missing: Array.isArray(verdict.missing) ? [...verdict.missing] : [],
      missingCount: verdict.missingCount,
      falseExtraCount: verdict.falseExtraCount,
    };
  }

  // ---- pixel check (recomputed from bytes only) ----
  const pixelReasons = pixelConfigOk ? [] : ['pixel configuration invalid (see config check reasons)'];
  const originalBytesInput = src.originalBytes !== undefined ? src.originalBytes : src.goldenPng;
  const airBytesInput = src.airBytes !== undefined ? src.airBytes : src.screenshotBytes;
  const hasOriginalInput = originalBytesInput !== undefined && originalBytesInput !== null;
  const hasAirInput = airBytesInput !== undefined && airBytesInput !== null;
  let pixelStats = null;
  if (!hasOriginalInput || !hasAirInput) {
    pixelReasons.push('final-form pixel gate requires both golden/original and AIR screenshot PNG bytes (fail-closed)');
  } else if (pixelConfigOk) {
    const originalBytes = toBytes(originalBytesInput);
    const airBytes = toBytes(airBytesInput);
    if (!originalBytes || originalBytes.byteLength === 0) {
      pixelReasons.push('original/golden PNG bytes missing, empty or not a typed byte buffer');
    }
    if (!airBytes || airBytes.byteLength === 0) {
      pixelReasons.push('AIR screenshot PNG bytes missing, empty or not a typed byte buffer');
    }
    if (originalBytes && originalBytes.byteLength > 0 && airBytes && airBytes.byteLength > 0) {
      try {
        const stats = computeDiffStats(originalBytes, airBytes, { tolerance });
        const gateStats = {
          width: stats.width,
          height: stats.height,
          totalPixels: stats.totalPixels,
          diffPixels: stats.diffPixels,
          diffRatio: stats.diffRatio,
          maxChannelDiff: stats.maxChannelDiff,
          inkMass: stats.inkMass,
          meanAbsDiff: stats.meanAbsDiff,
          tolerance: stats.tolerance,
        };
        const gateThresholds = {};
        for (const k of PIXEL_THRESHOLD_KEYS) gateThresholds[k] = pixelThresholds[k];
        const verdict = evaluatePixelGate(gateStats, gateThresholds);
        pixelReasons.push(...verdict.reasons);
        pixelStats = {
          width: stats.width,
          height: stats.height,
          totalPixels: stats.totalPixels,
          tolerance: stats.tolerance,
          diffPixels: stats.diffPixels,
          diffRatio: stats.diffRatio,
          maxChannelDiff: stats.maxChannelDiff,
          meanAbsDiff: stats.meanAbsDiff,
          inkMass: stats.inkMass,
          diffBoundingBox: stats.diffBoundingBox,
        };
        // Cross-check dimensions against screenshot evidence when supplied.
        if (screenshot && typeof screenshot.width === 'number' && screenshot.width !== stats.width) {
          pixelReasons.push(`screenshot.width ${screenshot.width} disagrees with decoded AIR PNG width ${stats.width}`);
        }
        if (screenshot && typeof screenshot.height === 'number' && screenshot.height !== stats.height) {
          pixelReasons.push(`screenshot.height ${screenshot.height} disagrees with decoded AIR PNG height ${stats.height}`);
        }
      } catch (err) {
        pixelReasons.push(`pixel diff computation failed: ${errorMessage(err)}`);
      }
    }
  }

  // Cross-check screenshot byte digests against report screenshot block when byteLength is given.
  const airByteArr = toBytes(airBytesInput);
  if (screenshot && airByteArr && airByteArr.byteLength > 0
    && typeof screenshot.byteLength === 'number' && Number.isInteger(screenshot.byteLength)
    && screenshot.byteLength !== airByteArr.byteLength) {
    sampleReasons.push(`supplied AIR PNG byteLength ${airByteArr.byteLength} does not match sample report screenshot.byteLength ${screenshot.byteLength} (stale, fail-closed)`);
  }

  const extraReasons = Array.isArray(src.extraReasons)
    ? src.extraReasons.filter((r) => typeof r === 'string' && r.length > 0)
    : [];

  const checks = {
    config: makeCheck('config', configReasons.length === 0, configReasons),
    sample: makeCheck('sample', sampleReasons.length === 0, sampleReasons, {
      reportPresent: Boolean(report),
      browserGatePresent: Boolean(browserGateReport),
    }),
    'zero-dom': makeCheck('zero-dom', zeroDomReasons.length === 0, zeroDomReasons),
    mode: makeCheck('mode', modeReasons.length === 0, modeReasons, {
      mode: canonicalMode,
      engine,
      modeExpect,
    }),
    diagnostics: makeCheck('diagnostics', diagnosticsReasons.length === 0, diagnosticsReasons),
    'render-runs': makeCheck('render-runs', renderRunReasons.length === 0, renderRunReasons, { instanceCount }),
    recall: makeCheck('recall', recallReasons.length === 0, recallReasons, { recall: recallMetrics }),
    pixel: makeCheck('pixel', pixelReasons.length === 0, pixelReasons, {
      stats: pixelStats,
      thresholds: { ...pixelThresholds },
    }),
  };
  const failedChecks = FINAL_FORM_GATE_CHECK_IDS.filter((id) => checks[id].pass !== true);
  const reasons = [
    ...FINAL_FORM_GATE_CHECK_IDS.flatMap((id) => checks[id].reasons.map((r) => `${id}: ${r}`)),
    ...extraReasons,
  ];
  const pass = failedChecks.length === 0 && extraReasons.length === 0;
  return {
    schema: FINAL_FORM_GATE_SCHEMA,
    schemaVersion: FINAL_FORM_GATE_SCHEMA_VERSION,
    pass,
    ok: pass,
    windowValid: false,
    perfClaim: false,
    gameId: (report && typeof report.gameId === 'string' && report.gameId) || (typeof src.gameId === 'string' && src.gameId ? src.gameId : null),
    mode: canonicalMode,
    engine,
    thresholds: { ...resolvedThresholds },
    checks,
    failedChecks,
    reasons,
  };
}

/**
 * Exit code helper for `air-final-form-gate/1`: 0 only when schema matches,
 * `pass === true && ok === true`, `failedChecks` is an empty array,
 * `reasons` is an empty array and every canonical check is present,
 * `pass === true` with an empty `reasons` array (no extra/unknown checks).
 */
export function exitCodeForFinalFormGateReport(report) {
  if (!isPlainObject(report)) return 1;
  if (report.schema !== FINAL_FORM_GATE_SCHEMA) return 1;
  if (report.pass !== true || report.ok !== true) return 1;
  if (!Array.isArray(report.failedChecks) || report.failedChecks.length !== 0) return 1;
  if (!Array.isArray(report.reasons) || report.reasons.length !== 0) return 1;
  if (!isPlainObject(report.checks)) return 1;
  for (const key of Object.keys(report.checks)) {
    if (!FINAL_FORM_GATE_CHECK_IDS.includes(key)) return 1;
  }
  for (const id of FINAL_FORM_GATE_CHECK_IDS) {
    const check = report.checks[id];
    if (!isPlainObject(check) || check.id !== id || check.pass !== true) return 1;
    if (!Array.isArray(check.reasons) || check.reasons.length !== 0) return 1;
    if (check.status !== undefined && check.status !== 'evaluated') return 1;
  }
  return 0;
}

/**
 * Injectable orchestrator that runs `deps.runBrowserGateFn` (default:
 * `runBrowserGate` over the caller's injected `driver` — never launches a
 * browser itself) with `strictConfig: true`, `requirePixelGate: true`,
 * `requireRecall: true` and caller pixel/recall thresholds, then folds the
 * resulting report + screenshot bytes into `evaluateFinalFormGate`.
 *
 * Options: `{ driver, browserGateConfig, goldenPng, originalBytes, airBytes,
 * expectedRuns, recallThresholds, pixelThresholds, thresholds, tolerance,
 * modeExpect, canvasId, sampleReport, runBrowserGateArgs }`.
 */
export async function runFinalFormGate(options = {}, deps = {}) {
  try {
    const opts = isPlainObject(options) ? options : {};
    const d = isPlainObject(deps) ? deps : {};
    const runBrowserGateFn = typeof d.runBrowserGateFn === 'function' ? d.runBrowserGateFn : defaultRunBrowserGate;
    const baseConfig = isPlainObject(opts.browserGateConfig) ? opts.browserGateConfig : {};
    const goldenInput = opts.goldenPng !== undefined ? opts.goldenPng : opts.originalBytes;
    const rawPixelThresholds = opts.pixelThresholds !== undefined ? opts.pixelThresholds
      : (isPlainObject(opts.thresholds) ? opts.thresholds : undefined);
    const pixelThresholds = isPlainObject(rawPixelThresholds)
      ? Object.fromEntries(Object.entries(rawPixelThresholds).filter(([k]) => PIXEL_THRESHOLD_KEYS.includes(k)))
      : rawPixelThresholds;
    const recallThresholds = opts.recallThresholds !== undefined
      ? opts.recallThresholds
      : { threshold: 1, maxMissing: 0, requireNoMissing: true };
    const config = {
      ...baseConfig,
      strictConfig: true,
      requirePixelGate: true,
      requireRecall: true,
      requireReady: true,
      requireRenderedRuns: true,
      requireZeroConsoleErrors: true,
      ...(goldenInput !== undefined ? { goldenPng: goldenInput } : {}),
      ...(pixelThresholds !== undefined ? { pixelThresholds } : {}),
      ...(opts.tolerance !== undefined ? { pixelTolerance: opts.tolerance } : {}),
      recallThresholds,
      expectedRuns: opts.expectedRuns !== undefined ? opts.expectedRuns : opts.expected,
      ...(opts.canvasId !== undefined ? { canvasId: opts.canvasId } : {}),
    };
    const browserReport = await runBrowserGateFn({
      driver: opts.driver,
      config,
    });
    const screenshotBytes = typeof d.screenshotBytesFn === 'function'
      ? await d.screenshotBytesFn()
      : (opts.airBytes !== undefined ? opts.airBytes : await readDriverScreenshot(opts.driver));

    let fullProbe = isPlainObject(opts.probe) ? opts.probe : null;
    if (!fullProbe && isPlainObject(opts.driver) && typeof opts.driver.evaluate === 'function') {
      try {
        const rawProbe = await opts.driver.evaluate(buildBrowserProbeScript({
          canvasId: opts.canvasId || FINAL_FORM_SCREEN_CANVAS_ID,
        }));
        fullProbe = typeof rawProbe === 'string' ? JSON.parse(rawProbe) : rawProbe;
        if (!isPlainObject(fullProbe)) fullProbe = null;
      } catch {
        fullProbe = null;
      }
    }
    const zd = browserReport && isPlainObject(browserReport.evidence) && isPlainObject(browserReport.evidence.zeroDom)
      ? browserReport.evidence.zeroDom : null;
    const composedProbe = isPlainObject(fullProbe) && isPlainObject(fullProbe.diagnostics)
      ? fullProbe
      : {
        canvasCount: zd ? zd.canvasCount : undefined,
        visibleCanvasCount: browserReport && isPlainObject(browserReport.metrics) ? browserReport.metrics.visibleCanvasCount : undefined,
        canvasId: browserReport && isPlainObject(browserReport.metrics) ? browserReport.metrics.canvasId : undefined,
        canvasVisible: undefined,
        visibleNonCanvasCount: browserReport && isPlainObject(browserReport.metrics) ? browserReport.metrics.visibleNonCanvasCount : undefined,
        visibleNonCanvas: zd ? zd.visibleNonCanvas : undefined,
        queryLog: zd ? zd.queryLog : undefined,
        diagnostics: browserReport && isPlainObject(browserReport.evidence) ? browserReport.evidence.diagnostics : undefined,
      };
    return evaluateFinalFormGate({
      gameId: opts.gameId,
      probe: composedProbe,
      sampleReport: opts.sampleReport,
      browserGateReport: browserReport,
      goldenPng: goldenInput,
      screenshotBytes,
      pixelThresholds: opts.pixelThresholds,
      thresholds: opts.thresholds,
      tolerance: opts.tolerance,
      modeExpect: opts.modeExpect,
      canvasId: opts.canvasId,
      expectedRuns: opts.expectedRuns !== undefined ? opts.expectedRuns : opts.expected,
      recallThresholds: opts.recallThresholds,
      extraReasons: browserReport && browserReport.ok === false
        ? [`browser-gate failed: ${(browserReport.gates || []).filter((g) => !g || g.pass !== true).map((g) => (g && g.id) || '?').join(', ')}`]
        : [],
    });
  } catch (err) {
    return failClosedReport(errorMessage(err));
  }
}

async function readDriverScreenshot(driver) {
  if (!driver || typeof driver.screenshotPng !== 'function') return undefined;
  try {
    return await driver.screenshotPng();
  } catch {
    return undefined;
  }
}
