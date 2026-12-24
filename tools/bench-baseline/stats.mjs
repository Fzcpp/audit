export const FOUR_BLOCKS = Object.freeze([
  'cold-deck',
  'cold-battle',
  'steady-deck',
  'steady-battle',
]);

export const FOUR_BLOCK_LABELS = Object.freeze({
  'cold-deck': '冷首切卡组（标题→卡组）',
  'cold-battle': '冷首切对战（卡组→对战）',
  'steady-deck': '稳态回切卡组（标题→卡组）',
  'steady-battle': '稳态切对战（卡组→对战）',
});

export function roundTo(value, digits = 3) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return null;
  const factor = 10 ** digits;
  return Math.round(Number(value) * factor) / factor;
}

function finiteNumbers(values) {
  return (Array.isArray(values) ? values : [])
    .map((v) => (v === null || v === undefined || v === '' ? NaN : Number(v)))
    .filter((v) => Number.isFinite(v));
}

export function quantile(values, q) {
  if (!(q >= 0 && q <= 1)) throw new RangeError(`quantile q out of range: ${q}`);
  const a = finiteNumbers(values).sort((x, y) => x - y);
  if (!a.length) return null;
  const pos = (a.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return lo === hi ? a[lo] : a[lo] + (a[hi] - a[lo]) * (pos - lo);
}

export function median(values) {
  return quantile(values, 0.5);
}

export function summarize(values, digits = 3) {
  const vals = finiteNumbers(values);
  if (!vals.length) {
    return { n: 0, median: null, p50: null, p95: null, min: null, max: null, mean: null };
  }
  const med = median(vals);
  const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
  return {
    n: vals.length,
    median: roundTo(med, digits),
    p50: roundTo(med, digits),
    p95: roundTo(quantile(vals, 0.95), digits),
    min: roundTo(Math.min(...vals), digits),
    max: roundTo(Math.max(...vals), digits),
    mean: roundTo(mean, digits),
  };
}

export function pairedRatioSummary(aValues, bValues, digits = 4) {
  const a = Array.isArray(aValues) ? aValues : [];
  const b = Array.isArray(bValues) ? bValues : [];
  const n = Math.min(a.length, b.length);
  const ratios = [];
  const diffs = [];
  let winsA = 0;
  let winsB = 0;
  let ties = 0;
  for (let i = 0; i < n; i += 1) {
    const x = Number(a[i]);
    const y = Number(b[i]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    diffs.push(x - y);
    if (y !== 0) ratios.push(x / y);
    if (x < y) winsA += 1;
    else if (x > y) winsB += 1;
    else ties += 1;
  }
  return {
    n: diffs.length,
    medianRatio: roundTo(median(ratios), digits),
    medianDiff: roundTo(median(diffs), 3),
    winsA,
    winsB,
    ties,
    minRatio: roundTo(ratios.length ? Math.min(...ratios) : null, digits),
    maxRatio: roundTo(ratios.length ? Math.max(...ratios) : null, digits),
  };
}

export function pairwiseSamplesByKey(samplesA, samplesB, keyFn) {
  const indexB = new Map();
  for (const item of samplesB || []) {
    const k = keyFn(item);
    if (!indexB.has(k)) indexB.set(k, []);
    indexB.get(k).push(item);
  }
  const pairs = [];
  for (const item of samplesA || []) {
    const k = keyFn(item);
    const bucket = indexB.get(k);
    if (bucket && bucket.length) pairs.push([item, bucket.shift()]);
  }
  return pairs;
}

export function mutuallyExclusiveBare(row) {
  const frameMs = Number(row.frameMs) || 0;
  const layoutMs = Number(row.layoutMs) || 0;
  const paintMs = Number(row.paintMs) || 0;
  const collectMs = Number(row.collectMs) || 0;
  const drawMs = Number(row.drawMs) || 0;
  const remainderMs = frameMs - layoutMs - paintMs;
  return {
    layoutMs: roundTo(layoutMs, 3),
    C: roundTo(collectMs, 3),
    D: roundTo(paintMs - collectMs, 3),
    remainderMs: roundTo(remainderMs, 3),
    drawMsNestedInD: roundTo(drawMs, 3),
    frameMs: roundTo(frameMs, 3),
    identityResidual: roundTo(layoutMs + collectMs + (paintMs - collectMs) + remainderMs - frameMs, 6),
  };
}

export function mutuallyExclusiveTraced(row, peakTraceSum = {}) {
  const frameMs = Number(row.frameMs) || 0;
  const layoutMs = Number(row.layoutMs) || 0;
  const paintMs = Number(row.paintMs) || 0;
  const collectMs = Number(row.collectMs) || 0;
  const kernelMs = Number(peakTraceSum.kernelMs) || 0;
  const wasmMs = Number(peakTraceSum.wasmMs) || 0;
  const prepMs = Number(peakTraceSum.prepMs) || 0;
  const lp = layoutMs - kernelMs;
  const remainderMs = frameMs - layoutMs - paintMs;
  return {
    Lp: roundTo(lp, 3),
    K: roundTo(kernelMs, 3),
    C: roundTo(collectMs, 3),
    D: roundTo(paintMs - collectMs, 3),
    remainderMs: roundTo(remainderMs, 3),
    wasmMsSubsetOfK: roundTo(wasmMs, 3),
    prepMsSubsetOfLpApprox: roundTo(prepMs, 3),
    frameMs: roundTo(frameMs, 3),
    identityResidual: roundTo(lp + kernelMs + collectMs + (paintMs - collectMs) + remainderMs - frameMs, 6),
  };
}

export function abbaSequence(count) {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  const out = [];
  for (let base = 0; base < n; base += 4) {
    const pattern = ((base / 4) % 2 === 0)
      ? ['A', 'B', 'B', 'A']
      : ['B', 'A', 'A', 'B'];
    for (let i = 0; i < 4 && base + i < n; i += 1) out.push(pattern[i]);
  }
  return out;
}
