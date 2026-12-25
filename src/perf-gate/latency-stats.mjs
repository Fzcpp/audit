/**
 * 纯 JS 延迟统计与批摊薄计时工具（docs/06 §2.3、§7.2 单槽 ≤0.05ms 口径）。
 * browser-safe：不 import node:*，不访问 window/document；时钟可注入。
 */

export const DEFAULT_TIMER_RESOLUTION_MS = 0.1;
export const DEFAULT_MAX_LOAD_PCT = 60;
export const DEFAULT_MIN_SAMPLES = 2;

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function snapshotFiniteArray(values, name) {
  if (!Array.isArray(values)) {
    throw new TypeError(`${name} must be an array`);
  }
  if (values.length === 0) {
    throw new RangeError(`${name} must not be empty (refusing to return 0/null as fake data)`);
  }
  const snapshot = [];
  for (let i = 0; i < values.length; i += 1) {
    let element;
    try {
      element = values[i];
    } catch {
      throw new TypeError(`${name}[${i}] is unreadable (getter threw, refusing to trust it)`);
    }
    if (!isFiniteNumber(element)) {
      let shown;
      try { shown = String(element); } catch { shown = '[unprintable]'; }
      throw new TypeError(`${name}[${i}] must be a finite number, got ${shown}`);
    }
    snapshot.push(element);
  }
  return snapshot;
}

/**
 * 中位数：输入有限数值数组，不修改原数组；空数组/非有限元素抛错。
 * @param {number[]} values
 * @returns {number}
 */
export function median(values) {
  const snapshot = snapshotFiniteArray(values, 'values');
  const sorted = snapshot.slice().sort((a, b) => a - b);
  const n = sorted.length;
  const mid = Math.floor(n / 2);
  return n % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * 线性插值分位数（PERCENTILE.INC / R-7）：p ∈ [0, 100]。
 * 位置 rank = (p / 100) * (n - 1)，在 floor(rank) 与 ceil(rank) 间线性插值。
 * @param {number[]} sortedArr 有限数值数组（升序最佳；函数内会拷贝排序且不修改入参）
 * @param {number} p 百分位 [0, 100]
 * @returns {number}
 */
export function percentile(sortedArr, p) {
  const snapshot = snapshotFiniteArray(sortedArr, 'sortedArr');
  if (!isFiniteNumber(p) || p < 0 || p > 100) {
    throw new RangeError(`p must be a finite number in [0, 100], got ${String(p)}`);
  }
  const sorted = snapshot.slice().sort((a, b) => a - b);
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
}

function normalizeMinSamples(options) {
  const raw = options.minSamples ?? options.minSampleCount ?? options.minCount ?? options.minN ?? DEFAULT_MIN_SAMPLES;
  if (!Number.isInteger(raw) || raw < 1) {
    throw new RangeError(`minSamples must be a positive integer, got ${String(raw)}`);
  }
  return raw;
}

/**
 * 样本汇总：按负载剔除过载样本（loadPct >= maxLoadPct），可选 Tukey IQR 离群剔除。
 * 非数值/非有限样本从不当作 0 参与计算，计入 invalidExcludedCount 并在 includedCount 中排除。
 * 剔除后有效样本数 < minSamples 时返回 insufficient: true 且所有统计量为 null（绝不硬算中位数冒充通过）。
 *
 * @param {number[]} values
 * @param {{ loadPcts?: number[], maxLoadPct?: number, trimOutliers?: boolean, minSamples?: number }} [options]
 */
export function summarizeSamples(values, options = {}) {
  if (!Array.isArray(values)) {
    throw new TypeError('values must be an array');
  }
  const opts = options && typeof options === 'object' ? options : {};
  const maxLoadPct = opts.maxLoadPct === undefined ? DEFAULT_MAX_LOAD_PCT : opts.maxLoadPct;
  if (!isFiniteNumber(maxLoadPct) || maxLoadPct <= 0) {
    throw new RangeError(`maxLoadPct must be a positive finite number, got ${String(opts.maxLoadPct)}`);
  }
  const minSamples = normalizeMinSamples(opts);
  const trimOutliers = opts.trimOutliers === true;

  const hasLoadPcts = opts.loadPcts !== undefined && opts.loadPcts !== null;
  if (hasLoadPcts) {
    if (!Array.isArray(opts.loadPcts) || opts.loadPcts.length !== values.length) {
      throw new RangeError(`loadPcts must be an array with the same length as values (${values.length}), got ${Array.isArray(opts.loadPcts) ? opts.loadPcts.length : typeof opts.loadPcts}`);
    }
  }

  let loadExcludedCount = 0;
  let invalidLoadExcludedCount = 0;
  let invalidExcludedCount = 0;
  const includedAfterLoad = [];
  const keptIndices = [];

  for (let i = 0; i < values.length; i += 1) {
    if (hasLoadPcts) {
      let load;
      try {
        load = opts.loadPcts[i];
      } catch {
        invalidLoadExcludedCount += 1;
        continue;
      }
      if (!isFiniteNumber(load) || load < 0) {
        invalidLoadExcludedCount += 1;
        continue;
      }
      if (load >= maxLoadPct) {
        loadExcludedCount += 1;
        continue;
      }
    }
    let v;
    try {
      v = values[i];
    } catch {
      invalidExcludedCount += 1;
      continue;
    }
    if (!isFiniteNumber(v) || v < 0) {
      invalidExcludedCount += 1;
      continue;
    }
    includedAfterLoad.push(v);
    keptIndices.push(i);
  }

  let keptValues = includedAfterLoad;
  let keptIndicesFinal = keptIndices;
  let trimmedOutlierCount = 0;
  if (trimOutliers && includedAfterLoad.length > 0) {
    const sorted = includedAfterLoad.slice().sort((a, b) => a - b);
    const q1 = percentile(sorted, 25);
    const q3 = percentile(sorted, 75);
    const iqr = q3 - q1;
    if (iqr > 0) {
      const lowerFence = q1 - 1.5 * iqr;
      const upperFence = q3 + 1.5 * iqr;
      keptValues = [];
      keptIndicesFinal = [];
      for (let i = 0; i < includedAfterLoad.length; i += 1) {
        const v = includedAfterLoad[i];
        if (v >= lowerFence && v <= upperFence) {
          keptValues.push(v);
          keptIndicesFinal.push(keptIndices[i]);
        } else {
          trimmedOutlierCount += 1;
        }
      }
    }
  }

  const includedCount = keptValues.length;
  const excludedCount = values.length - includedCount;
  const insufficient = includedCount < minSamples;
  const base = {
    count: values.length,
    totalCount: values.length,
    includedCount,
    excludedCount,
    n: includedCount,
    loadExcludedCount,
    invalidLoadExcludedCount,
    invalidExcludedCount,
    trimmedOutlierCount,
    maxLoadPct,
    minSamples,
    trimOutliers,
    insufficient,
  };

  if (insufficient) {
    return {
      ...base,
      includedIndices: [],
      mean: null,
      median: null,
      p50: null,
      p95: null,
      p99: null,
      min: null,
      max: null,
      sum: null,
    };
  }

  const sorted = keptValues.slice().sort((a, b) => a - b);
  let sum = 0;
  for (const v of sorted) sum += v;
  const med = median(sorted);
  return {
    ...base,
    includedIndices: keptIndicesFinal.slice(),
    mean: sum / includedCount,
    median: med,
    p50: med,
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    min: sorted[0],
    max: sorted[includedCount - 1],
    sum,
  };
}

/**
 * 批摊薄计时：totalElapsedMs / repetitionsK 得每批均摊，再除以 updatesPerBatch 得单次/单槽均摊。
 * 当 totalElapsedMs < timerResolutionMs（默认 0.1ms，非 COOP/COEP 的 performance.now() 常见步长）时，
 * 标记 quantizationWarning: true 并给出「增大 K 或开启 COOP/COEP」建议。
 *
 * @param {number} totalElapsedMs 整段批循环墙钟总耗时（ms，非负有限）
 * @param {number} repetitionsK 批重复次数 K（正整数，>0）
 * @param {number} [updatesPerBatch=1] 每批包含的单槽/单次更新数（正有限数）
 * @param {{ timerResolutionMs?: number, crossOriginIsolated?: boolean }} [options]
 */
export function batchAmortizedDurationMs(totalElapsedMs, repetitionsK, updatesPerBatch = 1, options = {}) {
  const opts = typeof options === 'number'
    ? { timerResolutionMs: options }
    : (options && typeof options === 'object' ? options : {});
  if (!isFiniteNumber(totalElapsedMs) || totalElapsedMs < 0) {
    throw new RangeError(`totalElapsedMs must be a non-negative finite number, got ${String(totalElapsedMs)}`);
  }
  if (!isFiniteNumber(repetitionsK) || repetitionsK <= 0 || !Number.isInteger(repetitionsK)) {
    throw new RangeError(`repetitionsK (K) must be a positive integer (> 0), got ${String(repetitionsK)}`);
  }
  if (!isFiniteNumber(updatesPerBatch) || updatesPerBatch <= 0) {
    throw new RangeError(`updatesPerBatch must be a positive finite number, got ${String(updatesPerBatch)}`);
  }
  const timerResolutionMs = opts.timerResolutionMs === undefined
    ? DEFAULT_TIMER_RESOLUTION_MS
    : opts.timerResolutionMs;
  if (!isFiniteNumber(timerResolutionMs) || timerResolutionMs <= 0) {
    throw new RangeError(`timerResolutionMs must be a positive finite number, got ${String(opts.timerResolutionMs)}`);
  }

  const perBatchMs = totalElapsedMs / repetitionsK;
  const perUpdateMs = perBatchMs / updatesPerBatch;
  const quantizationWarning = totalElapsedMs < timerResolutionMs;
  const warnings = [];
  if (quantizationWarning) {
    warnings.push(
      `totalElapsedMs (${totalElapsedMs}ms) < timerResolutionMs (${timerResolutionMs}ms)：计时低于时钟量化步长（非 COOP/COEP 下 performance.now() 常为 0.1ms），结果受量化噪声支配；建议增大 K（如 K=100 或更高）摊薄，或开启 COOP/COEP（crossOriginIsolated）获取高精度时钟`,
    );
  }

  return {
    totalElapsedMs,
    repetitionsK,
    K: repetitionsK,
    updatesPerBatch,
    totalUpdates: repetitionsK * updatesPerBatch,
    perBatchMs,
    perUpdateMs,
    perSlotMs: perUpdateMs,
    perRepetitionMs: perBatchMs,
    amortizedMs: perUpdateMs,
    durationMs: perUpdateMs,
    timerResolutionMs,
    crossOriginIsolated: opts.crossOriginIsolated === true,
    quantizationWarning,
    warnings,
    warning: warnings[0] || null,
  };
}

function resolveClock(options) {
  const raw = options.clock;
  if (typeof raw === 'function') return raw;
  if (raw && typeof raw.now === 'function') return () => raw.now();
  if (typeof globalThis !== 'undefined' && globalThis.performance && typeof globalThis.performance.now === 'function') {
    return () => globalThis.performance.now();
  }
  return () => Date.now();
}

/**
 * 在调用方环境执行批循环测墙钟：共 iterations 轮，每轮在同一同步任务内调用 fn K 次。
 * fn 调用签名为 fn(globalCallIndex, batchIndex)。
 * @param {number} iterations 批轮数（正整数）
 * @param {number} K 每批调用 fn 的次数（正整数，如 100）
 * @param {(globalCallIndex: number, batchIndex: number) => void} fn 被测函数
 * @param {{ clock?: (() => number) | { now: () => number }, timerResolutionMs?: number, updatesPerFnCall?: number, loadPcts?: number[], minSamples?: number }} [options]
 */
export function measureBatchLoop(iterations, K, fn, options = {}) {
  if (!Number.isInteger(iterations) || iterations <= 0) {
    throw new RangeError(`iterations must be a positive integer, got ${String(iterations)}`);
  }
  if (!Number.isInteger(K) || K <= 0) {
    throw new RangeError(`K must be a positive integer, got ${String(K)}`);
  }
  if (typeof fn !== 'function') {
    throw new TypeError('fn must be a function');
  }
  const opts = typeof options === 'function'
    ? { clock: options }
    : (options && typeof options === 'object' ? options : {});
  const updatesPerFnCall = opts.updatesPerFnCall === undefined ? 1 : opts.updatesPerFnCall;
  if (!isFiniteNumber(updatesPerFnCall) || updatesPerFnCall <= 0) {
    throw new RangeError(`updatesPerFnCall must be a positive finite number, got ${String(opts.updatesPerFnCall)}`);
  }
  const clock = resolveClock(opts);
  const timerResolutionMs = opts.timerResolutionMs === undefined
    ? DEFAULT_TIMER_RESOLUTION_MS
    : opts.timerResolutionMs;
  if (!isFiniteNumber(timerResolutionMs) || timerResolutionMs <= 0) {
    throw new RangeError(`timerResolutionMs must be a positive finite number, got ${String(opts.timerResolutionMs)}`);
  }
  // 校验须在首次调用 fn 前完成：参数错误不得先产生时钟/被测函数副作用
  if (opts.loadPcts !== undefined && opts.loadPcts !== null) {
    if (!Array.isArray(opts.loadPcts) || opts.loadPcts.length !== iterations) {
      throw new RangeError(`loadPcts must be an array with the same length as iterations (${iterations}), got ${Array.isArray(opts.loadPcts) ? opts.loadPcts.length : typeof opts.loadPcts}`);
    }
  }
  if (opts.maxLoadPct !== undefined && (!isFiniteNumber(opts.maxLoadPct) || opts.maxLoadPct <= 0)) {
    throw new RangeError(`maxLoadPct must be a positive finite number, got ${String(opts.maxLoadPct)}`);
  }
  normalizeMinSamples(opts);

  const batchElapsedMs = [];
  const perBatchAmortizedMs = [];
  let totalElapsedMs = 0;
  let globalCallIndex = 0;
  let lowResolutionBatchCount = 0;

  for (let b = 0; b < iterations; b += 1) {
    const start = clock();
    if (!isFiniteNumber(start)) {
      throw new RangeError(`clock() returned non-finite value at batch ${b} start: ${String(start)}`);
    }
    for (let k = 0; k < K; k += 1) {
      fn(globalCallIndex, b);
      globalCallIndex += 1;
    }
    const end = clock();
    if (!isFiniteNumber(end)) {
      throw new RangeError(`clock() returned non-finite value at batch ${b} end: ${String(end)}`);
    }
    const elapsed = end - start;
    if (elapsed < 0) {
      throw new RangeError(`clock() went backwards in batch ${b}: elapsed=${elapsed}ms`);
    }
    batchElapsedMs.push(elapsed);
    totalElapsedMs += elapsed;
    if (elapsed < timerResolutionMs * (1 - 1e-9)) lowResolutionBatchCount += 1;
    perBatchAmortizedMs.push(elapsed / (K * updatesPerFnCall));
  }

  const summary = summarizeSamples(perBatchAmortizedMs, {
    loadPcts: opts.loadPcts,
    maxLoadPct: opts.maxLoadPct,
    minSamples: opts.minSamples === undefined ? DEFAULT_MIN_SAMPLES : opts.minSamples,
    trimOutliers: opts.trimOutliers === true,
  });
  const overall = batchAmortizedDurationMs(
    totalElapsedMs,
    iterations * K,
    updatesPerFnCall,
    { timerResolutionMs },
  );

  let includedElapsedMs = 0;
  for (const idx of summary.includedIndices) includedElapsedMs += batchElapsedMs[idx];
  const includedBatchCount = summary.includedIndices.length;
  const includedUpdates = includedBatchCount * K * updatesPerFnCall;
  const includedAmortizedMs = !summary.insufficient && includedBatchCount > 0
    ? includedElapsedMs / includedUpdates
    : null;
  const hasExcludedBatches = summary.excludedCount > 0;
  const warnings = overall.warnings.slice();
  if (hasExcludedBatches) {
    warnings.push(
      `已剔除 ${summary.excludedCount} 个过载/离群/无效批次；顶层 perUpdateMs/overallAmortizedMs 仍含被剔除批次耗时（全批次墙钟均摊），仅用保留批次计算的均摊见 includedAmortizedMs`,
    );
  }
  if (summary.insufficient) {
    warnings.push(`保留批次 ${includedBatchCount} < minSamples ${summary.minSamples}，样本不足（insufficient=true），includedAmortizedMs 置为 null`);
  }

  return {
    iterations,
    K,
    updatesPerBatch: K * updatesPerFnCall,
    totalCalls: globalCallIndex,
    totalUpdates: globalCallIndex * updatesPerFnCall,
    totalElapsedMs,
    batchElapsedMs,
    perBatchAmortizedMs,
    timerResolutionMs,
    quantizationWarning: overall.quantizationWarning || lowResolutionBatchCount > iterations / 2,
    overallQuantizationWarning: overall.quantizationWarning,
    lowResolutionBatchCount,
    overallAmortizedMs: overall.perUpdateMs,
    perUpdateMs: overall.perUpdateMs,
    amortizedMs: overall.perUpdateMs,
    perUpdateMsIncludesExcluded: hasExcludedBatches,
    perUpdateMsIncludesExcludedBatches: hasExcludedBatches,
    perUpdateMsBasis: hasExcludedBatches ? 'all-batches-including-excluded' : 'all-batches',
    includedAmortizedMs,
    includedElapsedMs,
    includedBatchCount,
    includedUpdates,
    includedIndices: summary.includedIndices,
    mean: summary.mean,
    median: summary.median,
    p50: summary.p50,
    p95: summary.p95,
    p99: summary.p99,
    min: summary.min,
    max: summary.max,
    insufficient: summary.insufficient,
    includedCount: summary.includedCount,
    excludedCount: summary.excludedCount,
    summary,
    warnings,
  };
}
