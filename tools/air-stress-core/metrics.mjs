/**
 * Pure statistics and window metric derivation for the DOM stress benchmark.
 * Zero I/O, zero browser globals. Unmeasured values are always null and listed in
 * unmeasuredFields — never fabricated 0.
 */

export const CORE_DURATION_METRICS = Object.freeze([
  'TaskDuration',
  'ScriptDuration',
  'LayoutDuration',
  'RecalcStyleDuration',
]);

export const RATIO_KEYS_BY_DURATION = Object.freeze({
  TaskDuration: 'taskBusyRatio',
  ScriptDuration: 'scriptRatio',
  LayoutDuration: 'layoutRatio',
  RecalcStyleDuration: 'recalcStyleRatio',
});

export const COMPARISON_METRICS = Object.freeze([
  'taskBusyRatio',
  'scriptRatio',
  'layoutRatio',
  'recalcStyleRatio',
  'rafJsP50',
  'rafJsP95',
  'rafFps',
  'inputToVisualMs',
  'longTaskCount',
]);

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

export function percentile(values, p) {
  if (values === null || values === undefined) return null;
  const isArr = Array.isArray(values);
  const isTyped = ArrayBuffer.isView(values) && !(values instanceof DataView);
  if (!isArr && !isTyped) return null;
  if (values.length === 0) return null;
  if (!isFiniteNumber(p) || p < 0 || p > 100) return null;
  const sorted = Array.from(values);
  for (let i = 0; i < sorted.length; i += 1) {
    if (!isFiniteNumber(sorted[i])) return null;
  }
  sorted.sort((a, b) => a - b);
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
}

export function median(values) {
  return percentile(values, 50);
}

export function quantileSummary(values) {
  if (values === null || values === undefined) {
    return { count: 0, p50: null, p95: null, p99: null, max: null };
  }
  const isArr = Array.isArray(values);
  const isTyped = ArrayBuffer.isView(values) && !(values instanceof DataView);
  if ((!isArr && !isTyped) || values.length === 0) {
    return { count: isArr || isTyped ? 0 : null, p50: null, p95: null, p99: null, max: null };
  }
  const arr = Array.from(values);
  for (let i = 0; i < arr.length; i += 1) {
    if (!isFiniteNumber(arr[i])) {
      return { count: arr.length, p50: null, p95: null, p99: null, max: null };
    }
  }
  const sorted = arr.slice().sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted[sorted.length - 1],
  };
}

export function metricsMapToObject(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  const list = Array.isArray(input) ? input : (Array.isArray(input.metrics) ? input.metrics : null);
  if (list) {
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      if (typeof item.name !== 'string' || !item.name) continue;
      if (isFiniteNumber(item.value)) out[item.name] = item.value;
    }
    return out;
  }
  for (const key of Object.keys(input)) {
    const v = input[key];
    if (isFiniteNumber(v)) out[key] = v;
  }
  return out;
}

export function computeBusyRatios(map1Input, map2Input, t1Ms, t2Ms) {
  const map1 = metricsMapToObject(map1Input);
  const map2 = metricsMapToObject(map2Input);
  const unmeasuredFields = [];
  const anomalies = [];
  const ratios = {
    taskBusyRatio: null,
    scriptRatio: null,
    layoutRatio: null,
    recalcStyleRatio: null,
  };
  const deltas = {
    deltaTaskDuration: null,
    deltaScriptDuration: null,
    deltaLayoutDuration: null,
    deltaRecalcStyleDuration: null,
  };

  const wallSec = (isFiniteNumber(t1Ms) && isFiniteNumber(t2Ms)) ? (t2Ms - t1Ms) / 1000 : null;
  const wallOk = wallSec !== null && Number.isFinite(wallSec) && wallSec > 0;
  if (!wallOk) {
    unmeasuredFields.push('wallSec');
    anomalies.push('non-positive-or-unmeasured-wall-seconds');
  }

  const deltaKeyByDuration = {
    TaskDuration: 'deltaTaskDuration',
    ScriptDuration: 'deltaScriptDuration',
    LayoutDuration: 'deltaLayoutDuration',
    RecalcStyleDuration: 'deltaRecalcStyleDuration',
  };

  for (const key of CORE_DURATION_METRICS) {
    const ratioKey = RATIO_KEYS_BY_DURATION[key];
    const v1 = map1[key];
    const v2 = map2[key];
    if (!isFiniteNumber(v1) || !isFiniteNumber(v2)) {
      unmeasuredFields.push(key);
      continue;
    }
    const delta = v2 - v1;
    if (!Number.isFinite(delta) || delta < 0) {
      unmeasuredFields.push(key);
      anomalies.push(`${key}:negative-or-nonfinite-delta`);
      continue;
    }
    deltas[deltaKeyByDuration[key]] = delta;
    if (wallOk) {
      const ratio = delta / wallSec;
      if (Number.isFinite(ratio) && ratio >= 0) ratios[ratioKey] = ratio;
      else {
        unmeasuredFields.push(key);
        anomalies.push(`${key}:non-finite-ratio`);
      }
    } else {
      unmeasuredFields.push(key);
    }
  }

  return { wallSec: wallOk ? wallSec : null, ...ratios, ...deltas, unmeasuredFields, anomalies };
}

export function computeWindowStats(input = {}) {
  const busy = computeBusyRatios(input.map1, input.map2, input.t1, input.t2);
  const unmeasuredFields = busy.unmeasuredFields.slice();
  const addUnmeasured = (name) => {
    if (!unmeasuredFields.includes(name)) unmeasuredFields.push(name);
  };

  const idx1 = input.idx1;
  const idx2 = input.idx2;
  const rafCount = (isFiniteNumber(idx1) && isFiniteNumber(idx2)) ? (idx2 - idx1) : null;
  let rafFps = null;
  if (rafCount !== null && rafCount >= 0 && busy.wallSec !== null && busy.wallSec > 0) {
    rafFps = rafCount / busy.wallSec;
  } else {
    addUnmeasured('rafCount');
  }
  if (rafFps === null) addUnmeasured('rafFps');

  const durSummary = quantileSummary(input.rafDurationSamples);
  if (durSummary.p50 === null || durSummary.p95 === null || durSummary.p99 === null || durSummary.max === null) {
    addUnmeasured('rafDurationSamples');
  }

  const intervalSummary = quantileSummary(input.rafIntervalSamples);
  if (intervalSummary.p50 === null || intervalSummary.p95 === null || intervalSummary.p99 === null) {
    addUnmeasured('rafIntervalSamples');
  }

  const memory = input.memory && typeof input.memory === 'object' ? input.memory : {};
  const jsHeapStart = isFiniteNumber(memory.jsHeapUsedStart) ? memory.jsHeapUsedStart : null;
  const jsHeapEnd = isFiniteNumber(memory.jsHeapUsedEnd) ? memory.jsHeapUsedEnd : null;
  const jsHeapDelta = (jsHeapStart !== null && jsHeapEnd !== null) ? (jsHeapEnd - jsHeapStart) : null;

  return {
    wallMs: busy.wallSec !== null ? busy.wallSec * 1000 : null,
    wallSec: busy.wallSec,
    taskBusyRatio: busy.taskBusyRatio,
    scriptRatio: busy.scriptRatio,
    layoutRatio: busy.layoutRatio,
    recalcStyleRatio: busy.recalcStyleRatio,
    deltaTaskDuration: busy.deltaTaskDuration,
    deltaScriptDuration: busy.deltaScriptDuration,
    deltaLayoutDuration: busy.deltaLayoutDuration,
    deltaRecalcStyleDuration: busy.deltaRecalcStyleDuration,
    rafCount,
    rafFps,
    rafJsSampleCount: durSummary.count,
    rafJsP50: durSummary.p50,
    rafJsP95: durSummary.p95,
    rafJsP99: durSummary.p99,
    rafJsMax: durSummary.max,
    rafIntervalSampleCount: intervalSummary.count,
    rafIntervalP50: intervalSummary.p50,
    rafIntervalP95: intervalSummary.p95,
    rafIntervalP99: intervalSummary.p99,
    unmeasuredFields,
    anomalies: busy.anomalies,
    memory: {
      jsHeapUsedStart: jsHeapStart,
      jsHeapUsedEnd: jsHeapEnd,
      jsHeapUsedDelta: jsHeapDelta,
      jsHeapTotalEnd: isFiniteNumber(memory.jsHeapTotalEnd) ? memory.jsHeapTotalEnd : null,
      measured: jsHeapDelta !== null,
    },
  };
}

export function buildAbbaSchedule(pairs = 1) {
  const p = Number.isInteger(pairs) && pairs > 0 ? Math.min(pairs, 100) : 1;
  const out = [];
  const perArmIdx = { orig: 0, audit: 0 };
  let position = 0;
  for (let i = 0; i < p; i += 1) {
    for (const arm of ['orig', 'audit', 'audit', 'orig']) {
      out.push({
        arm,
        label: arm === 'orig' ? 'A' : 'B',
        orderLabel: `${arm === 'orig' ? 'A' : 'B'}${position + 1}`,
        abbaPosition: position,
        runIdx: perArmIdx[arm],
        globalRunIdx: position,
      });
      perArmIdx[arm] += 1;
      position += 1;
    }
  }
  return out;
}

export function buildAbSchedule(repeats = 1) {
  const r = Number.isInteger(repeats) && repeats > 0 ? Math.min(repeats, 100) : 1;
  const out = [];
  const perArmIdx = { orig: 0, audit: 0 };
  let position = 0;
  for (let i = 0; i < r; i += 1) {
    for (const arm of ['orig', 'audit']) {
      out.push({
        arm,
        label: arm === 'orig' ? 'A' : 'B',
        orderLabel: `${arm === 'orig' ? 'A' : 'B'}${position + 1}`,
        abbaPosition: position,
        runIdx: perArmIdx[arm],
        globalRunIdx: position,
      });
      perArmIdx[arm] += 1;
      position += 1;
    }
  }
  return out;
}

export function summarizeNumericField(samples, extractor) {
  const values = [];
  let sawNull = false;
  for (const s of samples) {
    const v = extractor(s);
    if (isFiniteNumber(v)) values.push(v);
    else sawNull = true;
  }
  return {
    median: values.length > 0 ? median(values) : null,
    p50: values.length > 0 ? percentile(values, 50) : null,
    min: values.length > 0 ? Math.min(...values) : null,
    max: values.length > 0 ? Math.max(...values) : null,
    measuredCount: values.length,
    totalCount: samples.length,
    anyUnmeasured: sawNull,
  };
}

export function summarizeArmRuns(arm, runs) {
  const list = Array.isArray(runs) ? runs : [];
  const metric = (key) => summarizeNumericField(list, (r) => {
    const m = r && r.metrics ? r.metrics : {};
    return r && r[key] !== undefined ? r[key] : m[key];
  });
  return {
    arm,
    runCount: list.length,
    runOkCount: list.filter((r) => r && r.gateOk === true).length,
    gateOk: list.length > 0 && list.every((r) => r && r.gateOk === true),
    taskBusyRatio: metric('taskBusyRatio'),
    scriptRatio: metric('scriptRatio'),
    layoutRatio: metric('layoutRatio'),
    recalcStyleRatio: metric('recalcStyleRatio'),
    rafFps: metric('rafFps'),
    rafJsP50: metric('rafJsP50'),
    rafJsP95: metric('rafJsP95'),
    inputToVisualMs: metric('inputToVisualMs'),
    nonBlankRatio: metric('nonBlankRatio'),
    tokenMatchRatio: metric('tokenMatchRatio'),
    lagTicks: metric('lagTicks'),
    longTaskCount: metric('longTaskCount'),
  };
}

export function computeRatioBA(origMedian, auditMedian) {
  if (!isFiniteNumber(origMedian) || !isFiniteNumber(auditMedian)) return null;
  if (origMedian === 0) return null;
  const r = auditMedian / origMedian;
  return Number.isFinite(r) ? r : null;
}

export function summarizeComparison(origSummary, auditSummary) {
  const out = {};
  for (const key of COMPARISON_METRICS) {
    const a = origSummary && origSummary[key] ? origSummary[key].median : null;
    const b = auditSummary && auditSummary[key] ? auditSummary[key].median : null;
    out[key] = {
      origMedian: isFiniteNumber(a) ? a : null,
      auditMedian: isFiniteNumber(b) ? b : null,
      ratioBA: computeRatioBA(a, b),
      deltaBMinusA: (isFiniteNumber(a) && isFiniteNumber(b)) ? (b - a) : null,
      lowerIsBetter: key !== 'rafFps',
      vsyncImmune: key === 'taskBusyRatio' || key === 'scriptRatio' || key === 'layoutRatio' || key === 'recalcStyleRatio' || key === 'rafJsP50' || key === 'rafJsP95' || key === 'inputToVisualMs',
    };
  }
  return out;
}
