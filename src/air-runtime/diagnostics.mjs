/**
 * AIR runtime diagnostics collector.
 *
 * Produces snapshots that satisfy `air-contracts/diagnostics-contract.mjs` (`validateDiagnosticsSnapshot`):
 *   - engine = "air-native", ready boolean, monotonic frameCount / layoutCount;
 *   - lastFrame always carries all 8 required fields: timing fields are a finite number >= 0 or null (never omitted,
 *     never faked as 0 when unmeasured), counts are integers >= 0;
 *   - timing always carries bootPrewarmMs / mountMs / firstFrameMs (number or null);
 *   - renderedRuns items are strictly `{ kind, rect, text?, instanceIndex }` — any caller-supplied `occluded`
 *     property is dropped so snapshots always pass validation;
 *   - nonBlankSample.alphaPixelRatio is always a finite number in [0, 1];
 *   - `error` / `errorCount` expose the most recent frame failure (null / 0 when none).
 */
import {
  AUDIT_ENGINE_TAG,
  RENDERED_RUN_KINDS,
  TIMING_REQUIRED_FIELDS,
} from '../air-contracts/diagnostics-contract.mjs';

function isNonNegInt(value) {
  return Number.isInteger(value) && value >= 0;
}

function nullableMs(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function countOrZero(value) {
  return isNonNegInt(value) ? value : 0;
}

function ratioOrZero(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function sanitizeRun(run) {
  if (!run || typeof run !== 'object') return null;
  if (!RENDERED_RUN_KINDS.includes(run.kind)) return null;
  if (!Array.isArray(run.rect) || run.rect.length !== 4) return null;
  const rect = [];
  for (let i = 0; i < 4; i++) {
    const v = run.rect[i];
    if (typeof v !== 'number' || !Number.isFinite(v)) return null;
    rect.push(v);
  }
  if (!isNonNegInt(run.instanceIndex)) return null;
  const entry = { kind: run.kind, rect, instanceIndex: run.instanceIndex };
  if (typeof run.text === 'string') entry.text = run.text;
  return entry;
}

/**
 * Pure: sanitize renderedRuns, stripping any non-contract fields (including self-reported `occluded`).
 */
export function sanitizeRenderedRuns(runs) {
  if (!Array.isArray(runs)) return [];
  const out = [];
  for (const run of runs) {
    const entry = sanitizeRun(run);
    if (entry) out.push(entry);
  }
  return out;
}

function emptyLastFrame() {
  return {
    frameMs: null,
    layoutMs: null,
    buildMs: null,
    uploadMs: null,
    drawMs: null,
    instanceCount: 0,
    drawCalls: 0,
    textureUploads: 0,
  };
}

function emptyTiming() {
  return {
    bootPrewarmMs: null,
    mountMs: null,
    firstFrameMs: null,
  };
}

/**
 * Create a diagnostics collector. `publish` (optional) is invoked with every snapshot produced by `publish()`.
 */
export function createDiagnosticsCollector(options = {}) {
  const publishFn = options && typeof options.publish === 'function' ? options.publish : null;

  let ready = false;
  let inFlight = false;
  let frameCount = 0;
  let layoutCount = 0;
  let drawnBoxes = 0;
  let drawnTextRuns = 0;
  let drawnGlyphs = 0;
  let drawCalls = 0;
  let alphaPixelRatio = 0;
  let renderedRuns = [];
  let lastFrame = emptyLastFrame();
  let timing = emptyTiming();
  let lastError = null;
  let errorCount = 0;
  let errorPhase = null;
  let lastPublished = null;

  function copyTiming() {
    return {
      bootPrewarmMs: timing.bootPrewarmMs,
      mountMs: timing.mountMs,
      firstFrameMs: timing.firstFrameMs,
    };
  }

  function copyLastFrame() {
    return {
      frameMs: lastFrame.frameMs,
      layoutMs: lastFrame.layoutMs,
      buildMs: lastFrame.buildMs,
      uploadMs: lastFrame.uploadMs,
      drawMs: lastFrame.drawMs,
      instanceCount: lastFrame.instanceCount,
      drawCalls: lastFrame.drawCalls,
      textureUploads: lastFrame.textureUploads,
    };
  }

  /**
   * Merge mount timings. Only keys present on `timings` are overwritten; missing / invalid values are recorded
   * as explicit null (never omitted).
   */
  function recordMountTimings(timings) {
    if (timings && typeof timings === 'object') {
      for (const key of TIMING_REQUIRED_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(timings, key)) {
          timing[key] = nullableMs(timings[key]);
        }
      }
    }
    return copyTiming();
  }

  function beginFrame() {
    inFlight = true;
    return frameCount + 1;
  }

  function endFrame(stats = {}) {
    const s = stats && typeof stats === 'object' ? stats : {};
    inFlight = false;
    frameCount += 1;
    const layoutRan = s.layoutRan === true || (typeof s.layoutMs === 'number' && Number.isFinite(s.layoutMs));
    if (layoutRan) layoutCount += 1;
    lastFrame = {
      frameMs: nullableMs(s.frameMs),
      layoutMs: nullableMs(s.layoutMs),
      buildMs: nullableMs(s.buildMs),
      uploadMs: nullableMs(s.uploadMs),
      drawMs: nullableMs(s.drawMs),
      instanceCount: countOrZero(s.instanceCount),
      drawCalls: countOrZero(s.drawCalls),
      textureUploads: countOrZero(s.textureUploads),
    };
    drawCalls = lastFrame.drawCalls;
    return copyLastFrame();
  }

  function abortFrame() {
    inFlight = false;
    return copyLastFrame();
  }

  function setCounts(counts = {}) {
    const c = counts && typeof counts === 'object' ? counts : {};
    if (Object.prototype.hasOwnProperty.call(c, 'drawnBoxes')) drawnBoxes = countOrZero(c.drawnBoxes);
    if (Object.prototype.hasOwnProperty.call(c, 'drawnTextRuns')) drawnTextRuns = countOrZero(c.drawnTextRuns);
    if (Object.prototype.hasOwnProperty.call(c, 'drawnGlyphs')) drawnGlyphs = countOrZero(c.drawnGlyphs);
    if (Object.prototype.hasOwnProperty.call(c, 'drawCalls')) drawCalls = countOrZero(c.drawCalls);
    if (Object.prototype.hasOwnProperty.call(c, 'renderedRuns')) renderedRuns = sanitizeRenderedRuns(c.renderedRuns);
    if (Object.prototype.hasOwnProperty.call(c, 'nonBlankAlphaRatio')) alphaPixelRatio = ratioOrZero(c.nonBlankAlphaRatio);
    return getCounts();
  }

  function getCounts() {
    return {
      drawnBoxes,
      drawnTextRuns,
      drawnGlyphs,
      drawCalls,
      nonBlankSample: { alphaPixelRatio },
      renderedRuns: sanitizeRenderedRuns(renderedRuns),
    };
  }

  function setReady(flag) {
    ready = flag === true;
    return ready;
  }

  function recordError(error, meta = {}) {
    errorCount += 1;
    let message;
    if (typeof error === 'string') message = error;
    else if (error && typeof error.message === 'string') message = error.message;
    else message = String(error);
    lastError = message;
    errorPhase = meta && typeof meta.phase === 'string' ? meta.phase : null;
    return { error: lastError, errorCount, phase: errorPhase };
  }

  function clearError() {
    lastError = null;
    errorPhase = null;
    return true;
  }

  function snapshot() {
    return {
      engine: AUDIT_ENGINE_TAG,
      ready,
      frameCount,
      layoutCount,
      drawnBoxes,
      drawnTextRuns,
      drawnGlyphs,
      drawCalls,
      nonBlankSample: { alphaPixelRatio },
      renderedRuns: sanitizeRenderedRuns(renderedRuns),
      lastFrame: copyLastFrame(),
      timing: copyTiming(),
      error: lastError,
      errorCount,
      errorPhase,
      frameInFlight: inFlight,
    };
  }

  function publish() {
    const snap = snapshot();
    lastPublished = snap;
    if (publishFn) publishFn(snap);
    return snap;
  }

  function getLastPublished() {
    return lastPublished ? JSON.parse(JSON.stringify(lastPublished)) : null;
  }

  return {
    recordMountTimings,
    beginFrame,
    endFrame,
    abortFrame,
    setCounts,
    getCounts,
    setReady,
    recordError,
    clearError,
    snapshot,
    publish,
    getLastPublished,
  };
}

export const DIAGNOSTICS_EXPORTS = Object.freeze({
  createDiagnosticsCollector,
  sanitizeRenderedRuns,
});
