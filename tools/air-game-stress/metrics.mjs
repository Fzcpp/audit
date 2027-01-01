/**
 * Pure metric aggregation helpers for the real-game stress runner.
 * No browser/fs access; all functions return null on empty/invalid inputs
 * (missing data is never turned into 0).
 */

/** Nearest-rank percentile (p in 0..100); null when no finite values. */
export function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  const idx = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[idx];
}

export function mean(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  let sum = 0;
  let n = 0;
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v)) { sum += v; n += 1; }
  }
  return n === 0 ? null : sum / n;
}

/** Summarise rAF ring snapshot: fps + callback duration & interval percentiles. */
export function summarizeRaf(snapshot, wallSec) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  const count = Number.isInteger(snapshot.count) ? snapshot.count : 0;
  const cbDur = Array.isArray(snapshot.cbDur) ? snapshot.cbDur : [];
  const intervals = Array.isArray(snapshot.intervals) ? snapshot.intervals : [];
  const fps = Number.isFinite(wallSec) && wallSec > 0 ? count / wallSec : null;
  return {
    fps: fps === null ? null : Math.round(fps * 1000) / 1000,
    callbackCount: count,
    totalCallbacks: Number.isInteger(snapshot.totalCallbacks) ? snapshot.totalCallbacks : null,
    truncated: snapshot.truncated === true,
    callbackDurationP50Ms: percentile(cbDur, 50),
    callbackDurationP95Ms: percentile(cbDur, 95),
    callbackDurationP99Ms: percentile(cbDur, 99),
    intervalP50Ms: percentile(intervals, 50),
    intervalP95Ms: percentile(intervals, 95),
    intervalP99Ms: percentile(intervals, 99),
    callbackDurationMeanMs: mean(cbDur),
  };
}

/**
 * Compute CPU ratios from two Performance.getMetrics maps (cumulative seconds).
 * Missing metric on either side yields null (never 0).
 */
export function computeCpuMetrics(before, after, wallSec) {
  const pick = (name) => {
    const b = before && typeof before[name] === 'number' ? before[name] : null;
    const a = after && typeof after[name] === 'number' ? after[name] : null;
    if (b === null || a === null) return null;
    const d = a - b;
    return Number.isFinite(d) && d >= 0 ? d : null;
  };
  const validWall = Number.isFinite(wallSec) && wallSec > 0;
  const ratio = (delta) => (delta !== null && validWall ? delta / wallSec : null);
  const task = pick('TaskDuration');
  const script = pick('ScriptDuration');
  const layout = pick('LayoutDuration');
  const style = pick('RecalcStyleDuration');
  return {
    wallSec: validWall ? wallSec : null,
    taskDurationSec: task,
    scriptDurationSec: script,
    layoutDurationSec: layout,
    recalcStyleDurationSec: style,
    taskBusyRatio: ratio(task),
    scriptRatio: ratio(script),
    layoutRatio: ratio(layout),
    recalcStyleRatio: ratio(style),
    layoutCountDelta: pick('LayoutCount'),
    recalcStyleCountDelta: pick('RecalcStyleCount'),
  };
}

/** Dispatch lag stats from recorded lag values (ms). */
export function summarizeDispatch(lags, eventCount, truncated) {
  const list = Array.isArray(lags) ? lags : [];
  return {
    eventCount: Number.isInteger(eventCount) ? eventCount : list.length,
    dispatchedCount: list.length,
    truncated: truncated === true,
    p50Ms: percentile(list, 50),
    p95Ms: percentile(list, 95),
    maxMs: list.length ? Math.max(...list) : null,
    meanMs: mean(list),
  };
}
