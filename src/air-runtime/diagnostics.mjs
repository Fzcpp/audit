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
 *
 * Timing / counter semantics (M1035):
 *   - Timing fields are `null` when unmeasured (never fabricated `0`); a measured `0` stays `0`.
 *     Negative / NaN / Infinity inputs are treated as unmeasured (`null`), never propagated.
 *   - Optional `options.now` clock: `beginFrame()` samples it once at the outermost frame;
 *     `endFrame()` derives `frameMs` from the delta only when no valid `frameMs` was supplied.
 *     A non-monotonic delta clamps to `0`; a throwing / non-finite clock yields `null` (unmeasured).
 *   - Per-frame counters (`lastFrame.instanceCount/drawCalls/textureUploads`) reset every `endFrame()`
 *     (missing values become `0`, the count contract); cumulative counters (`frameCount`, `layoutCount`)
 *     only grow. `layoutCount` increments only when layout actually ran (`layoutRan` or a measured
 *     finite `layoutMs >= 0`), so an idle frame without layout keeps it flat. A negative/NaN `layoutMs`
 *     is unmeasured (`null`) and does not count as a layout run. Aborted frames count neither.
 *   - `snapshot()` returns fresh copies; `frozenSnapshot()` returns a deep-frozen snapshot that
 *     callers cannot mutate (attempts throw in strict mode / silently no-op otherwise).
 *   - `getCounts()` / `setCounts()` return a counts view whose field reads match the stored
 *     counts; `renderedRuns` is cloned when read (each read is an isolated copy), and the
 *     view serialises to the same plain object via `toJSON` (`JSON.stringify` parity).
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

function safeCount(value) {
  try {
    return isNonNegInt(value) ? value : 0;
  } catch {
    return 0;
  }
}

function safeNullableMs(value) {
  try {
    return nullableMs(value);
  } catch {
    return null;
  }
}

function safeRead(obj, key) {
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

function safeHasOwn(obj, key) {
  try {
    return Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

function readNowSafe(nowFn) {
  if (typeof nowFn !== 'function') return null;
  try {
    const value = nowFn();
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

function deltaMs(start, end) {
  if (typeof start !== 'number' || !Number.isFinite(start)) return null;
  if (typeof end !== 'number' || !Number.isFinite(end)) return null;
  const delta = end - start;
  if (!Number.isFinite(delta)) return null;
  return delta > 0 ? delta : 0;
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object') return value;
  for (const key of Object.keys(value)) {
    deepFreeze(value[key]);
  }
  return Object.freeze(value);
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

// M50: the collector stores only sanitized run entries, so read paths clone them
// without re-validating every field (a plain structural copy of the stored shape).
function copyRenderedRun(run) {
  const entry = { kind: run.kind, rect: [run.rect[0], run.rect[1], run.rect[2], run.rect[3]], instanceIndex: run.instanceIndex };
  if (typeof run.text === 'string') entry.text = run.text;
  return entry;
}

function copyRenderedRuns(runs) {
  const out = new Array(runs.length);
  for (let i = 0; i < runs.length; i += 1) out[i] = copyRenderedRun(runs[i]);
  return out;
}

// M50: counts read view. `renderedRuns` is cloned when read (the isolation contract
// is unchanged), so a caller that discards setCounts' return value (the runtime's
// per-frame call) does not pay for cloning the committed run list. Field reads match
// the previous plain counts object.
const COUNT_VIEW_RUNS = Symbol('countsRenderedRuns');
function CountsView(boxes, textRuns, glyphs, calls, alpha, runs) {
  this.drawnBoxes = boxes;
  this.drawnTextRuns = textRuns;
  this.drawnGlyphs = glyphs;
  this.drawCalls = calls;
  this.nonBlankSample = { alphaPixelRatio: alpha };
  this[COUNT_VIEW_RUNS] = runs;
}
Object.defineProperty(CountsView.prototype, 'renderedRuns', {
  enumerable: true,
  configurable: true,
  get: function renderedRuns() {
    return copyRenderedRuns(this[COUNT_VIEW_RUNS]);
  },
});
Object.defineProperty(CountsView.prototype, 'toJSON', {
  configurable: true,
  value: function toJSON() {
    return {
      drawnBoxes: this.drawnBoxes,
      drawnTextRuns: this.drawnTextRuns,
      drawnGlyphs: this.drawnGlyphs,
      drawCalls: this.drawCalls,
      nonBlankSample: { alphaPixelRatio: this.nonBlankSample.alphaPixelRatio },
      renderedRuns: copyRenderedRuns(this[COUNT_VIEW_RUNS]),
    };
  },
});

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
  const nowFn = options && typeof options.now === 'function' ? options.now : null;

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
  let frameStartNow = null;
  let frameDepth = 0;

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
        if (safeHasOwn(timings, key)) {
          timing[key] = safeNullableMs(safeRead(timings, key));
        }
      }
    }
    return copyTiming();
  }

  function beginFrame() {
    if (frameDepth === 0) {
      frameStartNow = readNowSafe(nowFn);
    }
    frameDepth += 1;
    inFlight = true;
    return frameCount + 1;
  }

  function endFrame(stats = {}) {
    const s = stats && typeof stats === 'object' ? stats : {};
    const isOutermost = frameDepth <= 1;
    if (frameDepth > 0) frameDepth -= 1;
    inFlight = frameDepth > 0;
    frameCount += 1;
    const layoutMs = safeNullableMs(safeRead(s, 'layoutMs'));
    const layoutRan = safeRead(s, 'layoutRan') === true || layoutMs !== null;
    if (layoutRan) layoutCount += 1;
    let frameMs = safeNullableMs(safeRead(s, 'frameMs'));
    if (frameMs === null && isOutermost && frameStartNow !== null) {
      frameMs = deltaMs(frameStartNow, readNowSafe(nowFn));
    }
    lastFrame = {
      frameMs,
      layoutMs,
      buildMs: safeNullableMs(safeRead(s, 'buildMs')),
      uploadMs: safeNullableMs(safeRead(s, 'uploadMs')),
      drawMs: safeNullableMs(safeRead(s, 'drawMs')),
      instanceCount: safeCount(safeRead(s, 'instanceCount')),
      drawCalls: safeCount(safeRead(s, 'drawCalls')),
      textureUploads: safeCount(safeRead(s, 'textureUploads')),
    };
    drawCalls = lastFrame.drawCalls;
    if (isOutermost) frameStartNow = null;
    return copyLastFrame();
  }

  function abortFrame() {
    if (frameDepth > 0) frameDepth -= 1;
    inFlight = frameDepth > 0;
    if (!inFlight) frameStartNow = null;
    return copyLastFrame();
  }

  function setCounts(counts = {}) {
    const c = counts && typeof counts === 'object' ? counts : {};
    if (safeHasOwn(c, 'drawnBoxes')) drawnBoxes = safeCount(safeRead(c, 'drawnBoxes'));
    if (safeHasOwn(c, 'drawnTextRuns')) drawnTextRuns = safeCount(safeRead(c, 'drawnTextRuns'));
    if (safeHasOwn(c, 'drawnGlyphs')) drawnGlyphs = safeCount(safeRead(c, 'drawnGlyphs'));
    if (safeHasOwn(c, 'drawCalls')) drawCalls = safeCount(safeRead(c, 'drawCalls'));
    if (safeHasOwn(c, 'renderedRuns')) renderedRuns = sanitizeRenderedRuns(safeRead(c, 'renderedRuns'));
    if (safeHasOwn(c, 'nonBlankAlphaRatio')) alphaPixelRatio = ratioOrZero(safeRead(c, 'nonBlankAlphaRatio'));
    return getCounts();
  }

  function getCounts() {
    return new CountsView(drawnBoxes, drawnTextRuns, drawnGlyphs, drawCalls, alphaPixelRatio, renderedRuns);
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
      renderedRuns: copyRenderedRuns(renderedRuns),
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
    if (publishFn) {
      try {
        publishFn(snap);
      } catch {
        // A throwing publisher must not corrupt collector state or escape publish().
      }
    }
    return snap;
  }

  function getLastPublished() {
    return lastPublished ? JSON.parse(JSON.stringify(lastPublished)) : null;
  }

  function frozenSnapshot() {
    return deepFreeze(snapshot());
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
    frozenSnapshot,
    publish,
    getLastPublished,
  };
}

export const DIAGNOSTICS_EXPORTS = Object.freeze({
  createDiagnosticsCollector,
  sanitizeRenderedRuns,
});
