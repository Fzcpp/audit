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
 *     A non-monotonic delta clamps to `0`; a non-finite clock reading yields `null` (unmeasured),
 *     while a throwing clock fails closed with `DIAGNOSTICS_CLOCK_FAILED` (never swallowed).
 *   - ADR-037 fail-closed: throwing host getters / proxies on `endFrame` stats, `setCounts` counts,
 *     or `recordMountTimings` timings, and throwing `publish` callbacks, throw a `DiagnosticsError`
 *     with a stable UPPER_SNAKE `code` and `cause` (`DIAGNOSTICS_STATS_READ_FAILED`,
 *     `DIAGNOSTICS_COUNTS_READ_FAILED`, `DIAGNOSTICS_TIMINGS_READ_FAILED`,
 *     `DIAGNOSTICS_CLOCK_FAILED`, `DIAGNOSTICS_PUBLISH_FAILED`). Errors are never swallowed into
 *     fabricated `0` counts or skipped publishes. Non-exceptional invalid values (NaN/negative ms,
 *     non-integer counts) still sanitize per contract to `null` / `0`.
 *   - Per-frame counters (`lastFrame.instanceCount/drawCalls/textureUploads`) reset every `endFrame()`
 *     (missing values become `0`, the count contract); cumulative counters (`frameCount`, `layoutCount`)
 *     only grow. `layoutCount` increments only when layout actually ran (`layoutRan` or a measured
 *     finite `layoutMs >= 0`), so an idle frame without layout keeps it flat. A negative/NaN `layoutMs`
 *     is unmeasured (`null`) and does not count as a layout run. Aborted frames count neither.
 *   - `snapshot()` returns fresh copies; `renderedRuns` is an own enumerable accessor cloned when
 *     read (each read is an isolated copy of the committed run list, and a snapshot view keeps
 *     reading the list committed when it was taken); `frozenSnapshot()` returns a deep-frozen
 *     snapshot that callers cannot mutate (attempts throw in strict mode / silently no-op
 *     otherwise).
 *   - `getCounts()` / `setCounts()` return a plain counts object whose field reads match the
 *     stored counts; `renderedRuns` is an own enumerable accessor cloned when read (each read
 *     is an isolated copy), so `Object.keys` / spread / `structuredClone` /
 *     `assert.deepStrictEqual` all see it, exactly like the previous plain data object.
 */
import {
  AUDIT_ENGINE_TAG,
  RENDERED_RUN_KINDS,
  TIMING_REQUIRED_FIELDS,
} from '../air-contracts/diagnostics-contract.mjs';

const RENDERED_RUN_KIND_SET = new Set(RENDERED_RUN_KINDS);

function isNonNegInt(value) {
  return Number.isInteger(value) && value >= 0;
}

function nullableMs(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

class DiagnosticsError extends Error {
  constructor(code, message, cause) {
    super(message, { cause });
    this.name = 'DiagnosticsError';
    this.code = code;
  }
}

function safeRead(obj, key) {
  try {
    return obj[key];
  } catch (err) {
    throw new DiagnosticsError('DIAGNOSTICS_STATS_READ_FAILED', `Failed to read frame stats field "${key}"`, err);
  }
}

const hasOwnProperty = Object.prototype.hasOwnProperty;
const MISSING_OWN_VALUE = Symbol('diagnostics.missingOwnValue');

function readOwnValue(obj, key, code) {
  try {
    if (!hasOwnProperty.call(obj, key)) return MISSING_OWN_VALUE;
    return obj[key];
  } catch (err) {
    throw new DiagnosticsError(code, `Failed to read own property "${key}"`, err);
  }
}

function readNow(nowFn) {
  if (typeof nowFn !== 'function') return null;
  let value;
  try {
    value = nowFn();
  } catch (err) {
    throw new DiagnosticsError('DIAGNOSTICS_CLOCK_FAILED', 'Diagnostics clock callback threw', err);
  }
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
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
  if (!RENDERED_RUN_KIND_SET.has(run.kind)) return null;
  if (!Array.isArray(run.rect) || run.rect.length !== 4) return null;
  const rect = [0, 0, 0, 0];
  for (let i = 0; i < 4; i++) {
    const v = run.rect[i];
    if (typeof v !== 'number' || !Number.isFinite(v)) return null;
    rect[i] = v;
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
  const out = new Array(runs.length);
  let count = 0;
  for (let i = 0; i < runs.length; i += 1) {
    const entry = sanitizeRun(runs[i]);
    if (entry) out[count++] = entry;
  }
  out.length = count;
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

// M862: committed run lists are immutable — a view binds the committed array by
// reference, so later setCounts calls must never mutate it. The collector builds
// the next committed list with structural sharing: an entry already stored at the
// same slot whose fields are identical is reused as-is (zero allocation for
// unchanged runs), and only a changed run allocates a new private entry and rect.
// Private entries always carry all five fields (text is a string or undefined);
// copyRenderedRun only emits `text` when it is a string, so external output of
// runs without text stays `{ kind, rect, instanceIndex }`.
const EMPTY_RENDERED_RUNS = [];

function mergeRenderedRuns(prev, value) {
  if (!Array.isArray(value)) return prev.length === 0 ? prev : EMPTY_RENDERED_RUNS;
  const inputLength = value.length;
  const prevLength = prev.length;
  let out = null;
  let count = 0;
  let changed = prevLength !== inputLength;
  for (let i = 0; i < inputLength; i += 1) {
    const run = value[i];
    if (!run || typeof run !== 'object') continue;
    const kind = run.kind;
    if (!RENDERED_RUN_KIND_SET.has(kind)) continue;
    const rect = run.rect;
    if (!Array.isArray(rect) || rect.length !== 4) continue;
    const r0 = rect[0];
    if (typeof r0 !== 'number' || !Number.isFinite(r0)) continue;
    const r1 = rect[1];
    if (typeof r1 !== 'number' || !Number.isFinite(r1)) continue;
    const r2 = rect[2];
    if (typeof r2 !== 'number' || !Number.isFinite(r2)) continue;
    const r3 = rect[3];
    if (typeof r3 !== 'number' || !Number.isFinite(r3)) continue;
    const instanceIndex = run.instanceIndex;
    if (!isNonNegInt(instanceIndex)) continue;
    const textValue = run.text;
    const text = typeof textValue === 'string' ? textValue : undefined;
    let entry = null;
    if (count < prevLength) {
      const p = prev[count];
      if (
        p.kind === kind
        && p.instanceIndex === instanceIndex
        && p.text === text
        && p.rect[0] === r0
        && p.rect[1] === r1
        && p.rect[2] === r2
        && p.rect[3] === r3
      ) {
        entry = p;
      }
    }
    if (entry === null) {
      entry = { kind, rect: [r0, r1, r2, r3], instanceIndex, text };
      changed = true;
    }
    if (changed) {
      if (out === null) {
        out = new Array(inputLength);
        for (let j = 0; j < count; j += 1) out[j] = prev[j];
      }
      out[count] = entry;
    }
    count += 1;
  }
  if (count === 0) return prev.length === 0 ? prev : EMPTY_RENDERED_RUNS;
  if (!changed && count === prevLength) return prev;
  if (out === null) {
    out = new Array(count);
    for (let j = 0; j < count; j += 1) out[j] = prev[j];
  }
  out.length = count;
  return out;
}

// M50: counts object. `renderedRuns` is an own enumerable accessor cloned when
// read (the isolation contract is unchanged), so a caller that discards
// setCounts' return value (the runtime's per-frame call) does not pay for cloning
// the committed run list, while the value keeps plain-object enumeration
// semantics (`Object.keys` / spread / `structuredClone` / deep-strict equality
// all include `renderedRuns`, M50-r1).
// HOT09 / M862: the getter and its descriptor are module-level singletons and
// each view (counts or snapshot) binds its committed run list in a WeakMap, so
// building a view on the per-frame setCounts/getCounts/snapshot path allocates
// neither a closure nor a descriptor literal, and no run is cloned until read.
const countsRunsByView = new WeakMap();

function readCountsRenderedRuns() {
  const runs = countsRunsByView.get(this);
  return runs === undefined ? [] : copyRenderedRuns(runs);
}

const RENDERED_RUNS_ACCESSOR = Object.freeze({
  enumerable: true,
  configurable: true,
  get: readCountsRenderedRuns,
});

const EMPTY_FRAME_STATS = Object.freeze({});
const EMPTY_COUNT_INPUT = Object.freeze({});

function createCountsView(boxes, textRuns, glyphs, calls, alpha, runs) {
  const view = {
    drawnBoxes: boxes,
    drawnTextRuns: textRuns,
    drawnGlyphs: glyphs,
    drawCalls: calls,
    nonBlankSample: { alphaPixelRatio: alpha },
  };
  countsRunsByView.set(view, runs);
  Object.defineProperty(view, 'renderedRuns', RENDERED_RUNS_ACCESSOR);
  return view;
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
  let renderedRuns = EMPTY_RENDERED_RUNS;
  let lastFrameFrameMs = null;
  let lastFrameLayoutMs = null;
  let lastFrameBuildMs = null;
  let lastFrameUploadMs = null;
  let lastFrameDrawMs = null;
  let lastFrameInstanceCount = 0;
  let lastFrameDrawCalls = 0;
  let lastFrameTextureUploads = 0;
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
      frameMs: lastFrameFrameMs,
      layoutMs: lastFrameLayoutMs,
      buildMs: lastFrameBuildMs,
      uploadMs: lastFrameUploadMs,
      drawMs: lastFrameDrawMs,
      instanceCount: lastFrameInstanceCount,
      drawCalls: lastFrameDrawCalls,
      textureUploads: lastFrameTextureUploads,
    };
  }

  /**
   * Merge mount timings. Only keys present on `timings` are overwritten; missing / invalid values are recorded
   * as explicit null (never omitted).
   */
  function recordMountTimings(timings) {
    if (timings && typeof timings === 'object') {
      const next = [timing.bootPrewarmMs, timing.mountMs, timing.firstFrameMs];
      for (let i = 0; i < TIMING_REQUIRED_FIELDS.length; i += 1) {
        const value = readOwnValue(timings, TIMING_REQUIRED_FIELDS[i], 'DIAGNOSTICS_TIMINGS_READ_FAILED');
        if (value !== MISSING_OWN_VALUE) next[i] = nullableMs(value);
      }
      timing.bootPrewarmMs = next[0];
      timing.mountMs = next[1];
      timing.firstFrameMs = next[2];
    }
    return copyTiming();
  }

  function beginFrame() {
    if (frameDepth === 0) {
      frameStartNow = readNow(nowFn);
    }
    frameDepth += 1;
    inFlight = true;
    return frameCount + 1;
  }

  function endFrame(stats = EMPTY_FRAME_STATS) {
    const s = stats && typeof stats === 'object' ? stats : EMPTY_FRAME_STATS;
    const isOutermost = frameDepth <= 1;
    const layoutMs = nullableMs(safeRead(s, 'layoutMs'));
    const layoutRan = safeRead(s, 'layoutRan') === true || layoutMs !== null;
    let frameMs = nullableMs(safeRead(s, 'frameMs'));
    const buildMs = nullableMs(safeRead(s, 'buildMs'));
    const uploadMs = nullableMs(safeRead(s, 'uploadMs'));
    const drawMs = nullableMs(safeRead(s, 'drawMs'));
    const instanceCount = countOrZero(safeRead(s, 'instanceCount'));
    const frameDrawCalls = countOrZero(safeRead(s, 'drawCalls'));
    const textureUploads = countOrZero(safeRead(s, 'textureUploads'));
    if (frameMs === null && isOutermost && frameStartNow !== null) {
      frameMs = deltaMs(frameStartNow, readNow(nowFn));
    }
    if (frameDepth > 0) frameDepth -= 1;
    inFlight = frameDepth > 0;
    frameCount += 1;
    lastFrameLayoutMs = layoutMs;
    if (layoutRan) layoutCount += 1;
    lastFrameFrameMs = frameMs;
    lastFrameBuildMs = buildMs;
    lastFrameUploadMs = uploadMs;
    lastFrameDrawMs = drawMs;
    lastFrameInstanceCount = instanceCount;
    lastFrameDrawCalls = frameDrawCalls;
    lastFrameTextureUploads = textureUploads;
    drawCalls = frameDrawCalls;
    if (isOutermost) frameStartNow = null;
    return copyLastFrame();
  }

  function abortFrame() {
    if (frameDepth > 0) frameDepth -= 1;
    inFlight = frameDepth > 0;
    if (!inFlight) frameStartNow = null;
    return copyLastFrame();
  }

  function setCounts(counts = EMPTY_COUNT_INPUT) {
    const c = counts && typeof counts === 'object' ? counts : EMPTY_COUNT_INPUT;
    const code = 'DIAGNOSTICS_COUNTS_READ_FAILED';
    const vBoxes = readOwnValue(c, 'drawnBoxes', code);
    const vTextRuns = readOwnValue(c, 'drawnTextRuns', code);
    const vGlyphs = readOwnValue(c, 'drawnGlyphs', code);
    const vCalls = readOwnValue(c, 'drawCalls', code);
    const vRuns = readOwnValue(c, 'renderedRuns', code);
    const vAlpha = readOwnValue(c, 'nonBlankAlphaRatio', code);
    if (vBoxes !== MISSING_OWN_VALUE) drawnBoxes = countOrZero(vBoxes);
    if (vTextRuns !== MISSING_OWN_VALUE) drawnTextRuns = countOrZero(vTextRuns);
    if (vGlyphs !== MISSING_OWN_VALUE) drawnGlyphs = countOrZero(vGlyphs);
    if (vCalls !== MISSING_OWN_VALUE) drawCalls = countOrZero(vCalls);
    if (vRuns !== MISSING_OWN_VALUE) renderedRuns = mergeRenderedRuns(renderedRuns, vRuns);
    if (vAlpha !== MISSING_OWN_VALUE) alphaPixelRatio = ratioOrZero(vAlpha);
    return getCounts();
  }

  function getCounts() {
    return createCountsView(drawnBoxes, drawnTextRuns, drawnGlyphs, drawCalls, alphaPixelRatio, renderedRuns);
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

  // M862: same lazy pattern as createCountsView — the literal keeps the
  // renderedRuns key in its original position (placeholder redefined in place),
  // runs are only cloned when someone reads them, and the view binds the
  // committed run list of snapshot time (lists are never mutated in place, so a
  // later setCounts cannot leak into an older view).
  function snapshot() {
    const view = {
      engine: AUDIT_ENGINE_TAG,
      ready,
      frameCount,
      layoutCount,
      drawnBoxes,
      drawnTextRuns,
      drawnGlyphs,
      drawCalls,
      nonBlankSample: { alphaPixelRatio },
      renderedRuns: null,
      lastFrame: copyLastFrame(),
      timing: copyTiming(),
      error: lastError,
      errorCount,
      errorPhase,
      frameInFlight: inFlight,
    };
    countsRunsByView.set(view, renderedRuns);
    Object.defineProperty(view, 'renderedRuns', RENDERED_RUNS_ACCESSOR);
    return view;
  }

  function publish() {
    const snap = snapshot();
    lastPublished = snap;
    if (publishFn) {
      try {
        publishFn(snap);
      } catch (err) {
        throw new DiagnosticsError('DIAGNOSTICS_PUBLISH_FAILED', 'Diagnostics publish callback threw', err);
      }
    }
    return snap;
  }

  function getLastPublished() {
    return lastPublished ? JSON.parse(JSON.stringify(lastPublished)) : null;
  }

  function frozenSnapshot() {
    const view = snapshot();
    const runs = view.renderedRuns;
    countsRunsByView.delete(view);
    Object.defineProperty(view, 'renderedRuns', {
      value: runs,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    return deepFreeze(view);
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
