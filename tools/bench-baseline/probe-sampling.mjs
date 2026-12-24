export const PROBE_METHOD_SEGMENTED_V2 = 'segmented-median-v2';
export const PROBE_METHOD_LEGACY = 'legacy';
export const PROBE_METHODS = Object.freeze([PROBE_METHOD_SEGMENTED_V2, PROBE_METHOD_LEGACY]);

export const KERNEL_PROBE_V2_METHOD = Object.freeze({
  methodId: PROBE_METHOD_SEGMENTED_V2,
  wasmVersion: '41fca03',
  segmentCount: 9,
  passesPerSegment: 5,
  warmupMinRounds: 6,
  warmupMaxRounds: 20,
  warmupCvWindow: 5,
  warmupCvMax: 0.03,
  thresholdPct: 25,
});

export const CPU_PROBE_V2_METHOD = Object.freeze({
  methodId: PROBE_METHOD_SEGMENTED_V2,
  segmentCount: 9,
  passesPerSegment: 5,
  aluIterationsPerPass: 1000000,
  scanPassesPerPass: 4,
  workArrayLength: 8192,
  workSeed: 0x9e3779b9,
  warmupMinRounds: 4,
  warmupMaxRounds: 12,
  warmupCvWindow: 3,
  warmupCvMax: 0.03,
  thresholdPct: 25,
});

export function normalizeProbeMethod(method) {
  if (method === undefined || method === null || method === '') return PROBE_METHOD_SEGMENTED_V2;
  const m = String(method);
  if (m === PROBE_METHOD_SEGMENTED_V2 || m === 'v2') return PROBE_METHOD_SEGMENTED_V2;
  if (m === PROBE_METHOD_LEGACY || m === 'legacy') return PROBE_METHOD_LEGACY;
  throw new Error(`未知探针方法 method: ${m}（支持 ${PROBE_METHODS.join(', ')}）`);
}

export function median(values) {
  const arr = (Array.isArray(values) || ArrayBuffer.isView(values) ? Array.from(values) : [])
    .filter((x) => typeof x === 'number' && Number.isFinite(x))
    .sort((a, b) => a - b);
  if (!arr.length) return 0;
  const mid = arr.length >> 1;
  return arr.length % 2 === 1 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
}

export function upperMedian(values) {
  const arr = (Array.isArray(values) ? values : []).slice().sort((a, b) => a - b);
  if (!arr.length) return 0;
  return arr[Math.floor(arr.length / 2)];
}

export function mean(values) {
  const arr = Array.from(values || []).filter((x) => typeof x === 'number' && Number.isFinite(x));
  if (!arr.length) return 0;
  let s = 0;
  for (const x of arr) s += x;
  return s / arr.length;
}

export function coefficientOfVariation(values) {
  const arr = Array.from(values || []).filter((x) => typeof x === 'number' && Number.isFinite(x));
  if (arr.length < 2) return Infinity;
  const m = mean(arr);
  if (!(m > 0)) return Infinity;
  let sq = 0;
  for (const x of arr) sq += (x - m) * (x - m);
  return Math.sqrt(sq / arr.length) / m;
}

export function maxAbsDeviationFromPct(values, center) {
  const arr = Array.from(values || []).filter((x) => typeof x === 'number' && Number.isFinite(x));
  if (!arr.length || !(center > 0)) return 0;
  let m = 0;
  for (const v of arr) {
    const d = Math.abs(v / center - 1) * 100;
    if (d > m) m = d;
  }
  return m;
}

export function runCvGatedWarmup(measureOnce, options) {
  const minRounds = Math.max(1, Math.trunc(options.warmupMinRounds));
  const maxRounds = Math.max(minRounds, Math.trunc(options.warmupMaxRounds));
  const cvWindow = Math.max(2, Math.min(minRounds, Math.trunc(options.warmupCvWindow)));
  const cvMax = Number(options.warmupCvMax);
  const windowValues = [];
  let lastCv = null;
  let converged = false;
  let rounds = 0;
  for (let r = 0; r < maxRounds; r += 1) {
    const v = Number(measureOnce(r));
    if (!Number.isFinite(v) || !(v > 0)) {
      windowValues.length = 0;
      windowValues.push(NaN);
    } else {
      windowValues.push(v);
      if (windowValues.length > cvWindow) windowValues.shift();
    }
    rounds += 1;
    if (rounds >= minRounds && windowValues.length === cvWindow && windowValues.every((x) => Number.isFinite(x))) {
      const cv = coefficientOfVariation(windowValues);
      lastCv = cv;
      if (cv < cvMax) {
        converged = true;
        break;
      }
    }
  }
  return {
    warmupRounds: rounds,
    warmupConverged: converged,
    warmupCvPct: lastCv !== null && Number.isFinite(lastCv) ? +(lastCv * 100).toFixed(3) : null,
    warmupWindowValues: windowValues.slice(),
  };
}

export function runSegmentedPasses(measurePass, options) {
  const segmentCount = Math.max(1, Math.trunc(options.segmentCount));
  const passesPerSegment = Math.max(1, Math.trunc(options.passesPerSegment));
  if (segmentCount % 2 === 0 || passesPerSegment % 2 === 0) {
    throw new Error(`runSegmentedPasses 要求奇数段数与奇数段内次数以保证唯一中位数，收到 K=${segmentCount}, S=${passesPerSegment}`);
  }
  const onSegmentStart = typeof options.onSegmentStart === 'function' ? options.onSegmentStart : null;
  const onPassStart = typeof options.onPassStart === 'function' ? options.onPassStart : null;
  const segments = [];
  const allPasses = [];
  for (let s = 0; s < segmentCount; s += 1) {
    if (onSegmentStart) onSegmentStart(s);
    const passResults = [];
    for (let k = 0; k < passesPerSegment; k += 1) {
      if (onPassStart) onPassStart(s, k);
      const raw = measurePass(s, k);
      const pr = (raw !== null && typeof raw === 'object') ? raw : { value: Number(raw) };
      passResults.push(pr);
      allPasses.push(pr);
    }
    const metricKeys = Object.keys(passResults[0] || {});
    const segSummary = {};
    for (const key of metricKeys) {
      const vals = passResults.map((p) => Number(p[key])).filter((x) => Number.isFinite(x));
      segSummary[key] = vals.length ? median(vals) : NaN;
    }
    segSummary.passCount = passResults.length;
    segments.push({ index: s, passes: passResults, summary: segSummary });
  }
  const metricKeys = Object.keys(segments[0]?.summary || {}).filter((k) => k !== 'passCount');
  const overall = {};
  for (const key of metricKeys) {
    overall[key] = median(segments.map((seg) => seg.summary[key]));
  }
  return { overall, metricKeys, segments, allPasses };
}
