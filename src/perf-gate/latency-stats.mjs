/**
 * 纯 JS 延迟统计与批摊薄计时工具（docs/06 §2.3、§7.2 单槽 ≤0.05ms 口径）。
 * browser-safe：不 import node:*，不直接访问 window/document；时钟可注入
 * （默认时钟经 ES2018-safe 宿主全局探测取 performance.now）。
 */

export const DEFAULT_TIMER_RESOLUTION_MS = 0.1;
export const DEFAULT_MAX_LOAD_PCT = 60;
export const DEFAULT_MIN_SAMPLES = 2;

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

const READ_FAILED = Symbol('latency-stats-read-failed');

function safeGet(obj, key) {
  try {
    return obj[key];
  } catch {
    return READ_FAILED;
  }
}

function showValue(value) {
  try {
    return String(value);
  } catch {
    return '[unprintable]';
  }
}

function readOption(options, key) {
  const value = safeGet(options, key);
  if (value === READ_FAILED) {
    throw new RangeError(`options.${key} is unreadable (getter threw, refusing to trust it)`);
  }
  return value;
}

function safeArrayLength(arr) {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isInteger(len) && len >= 0 ? len : -1;
  } catch {
    return -1;
  }
}

function averageOfTwo(a, b) {
  const sum = a + b;
  return Number.isFinite(sum) ? sum / 2 : a / 2 + b / 2;
}

function snapshotFiniteArray(values, name) {
  if (!Array.isArray(values)) {
    throw new TypeError(`${name} must be an array`);
  }
  const length = safeArrayLength(values);
  if (length < 0) {
    throw new TypeError(`${name} length is unreadable (getter threw, refusing to trust it)`);
  }
  if (length === 0) {
    throw new RangeError(`${name} must not be empty (refusing to return 0/null as fake data)`);
  }
  const snapshot = [];
  for (let i = 0; i < length; i += 1) {
    let element;
    try {
      element = values[i];
    } catch {
      throw new TypeError(`${name}[${i}] is unreadable (getter threw, refusing to trust it)`);
    }
    if (!isFiniteNumber(element)) {
      throw new TypeError(`${name}[${i}] must be a finite number, got ${showValue(element)}`);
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
  return n % 2 === 1 ? sorted[mid] : averageOfTwo(sorted[mid - 1], sorted[mid]);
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
    throw new RangeError(`p must be a finite number in [0, 100], got ${showValue(p)}`);
  }
  const sorted = snapshot.slice().sort((a, b) => a - b);
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return sorted[lo];
  const diff = sorted[hi] - sorted[lo];
  if (Number.isFinite(diff)) return sorted[lo] + diff * (rank - lo);
  return sorted[lo] * (1 - (rank - lo)) + sorted[hi] * (rank - lo);
}

function normalizeMinSamples(options) {
  let raw = readOption(options, 'minSamples');
  if (raw === undefined || raw === null) {
    raw = readOption(options, 'minSampleCount');
    if (raw === undefined || raw === null) {
      raw = readOption(options, 'minCount');
      if (raw === undefined || raw === null) {
        raw = readOption(options, 'minN');
        if (raw === undefined || raw === null) raw = DEFAULT_MIN_SAMPLES;
      }
    }
  }
  if (!Number.isSafeInteger(raw) || raw < 1) {
    throw new RangeError(`minSamples must be a positive integer, got ${showValue(raw)}`);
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
  const maxLoadPctRaw = readOption(opts, 'maxLoadPct');
  const maxLoadPct = maxLoadPctRaw === undefined ? DEFAULT_MAX_LOAD_PCT : maxLoadPctRaw;
  if (!isFiniteNumber(maxLoadPct) || maxLoadPct <= 0) {
    throw new RangeError(`maxLoadPct must be a positive finite number, got ${showValue(maxLoadPctRaw)}`);
  }
  const minSamples = normalizeMinSamples(opts);
  const trimOutliers = readOption(opts, 'trimOutliers') === true;

  const valuesLength = safeArrayLength(values);
  if (valuesLength < 0) {
    throw new TypeError('values length is unreadable (getter threw, refusing to trust it)');
  }
  const loadPctsRaw = readOption(opts, 'loadPcts');
  const hasLoadPcts = loadPctsRaw !== undefined && loadPctsRaw !== null;
  let loadPcts = null;
  if (hasLoadPcts) {
    loadPcts = loadPctsRaw;
    const loadPctsLength = Array.isArray(loadPcts) ? safeArrayLength(loadPcts) : -1;
    if (!Array.isArray(loadPcts) || loadPctsLength !== valuesLength) {
      throw new RangeError(`loadPcts must be an array with the same length as values (${valuesLength}), got ${Array.isArray(loadPcts) ? (loadPctsLength < 0 ? 'unreadable' : loadPctsLength) : typeof loadPcts}`);
    }
  }

  let loadExcludedCount = 0;
  let invalidLoadExcludedCount = 0;
  let invalidExcludedCount = 0;
  const includedAfterLoad = [];
  const keptIndices = [];

  for (let i = 0; i < valuesLength; i += 1) {
    if (hasLoadPcts) {
      let load;
      try {
        load = loadPcts[i];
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
  const excludedCount = valuesLength - includedCount;
  const insufficient = includedCount < minSamples;
  const base = {
    count: valuesLength,
    totalCount: valuesLength,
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
  let scaledSum = 0;
  for (const v of sorted) {
    sum += v;
    scaledSum += v / includedCount;
  }
  const med = median(sorted);
  return {
    ...base,
    includedIndices: keptIndicesFinal.slice(),
    mean: Number.isFinite(sum) ? sum / includedCount : scaledSum,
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
    throw new RangeError(`totalElapsedMs must be a non-negative finite number, got ${showValue(totalElapsedMs)}`);
  }
  if (!Number.isSafeInteger(repetitionsK) || repetitionsK <= 0) {
    throw new RangeError(`repetitionsK (K) must be a positive integer (> 0), got ${showValue(repetitionsK)}`);
  }
  if (!isFiniteNumber(updatesPerBatch) || updatesPerBatch <= 0) {
    throw new RangeError(`updatesPerBatch must be a positive finite number, got ${showValue(updatesPerBatch)}`);
  }
  const timerResolutionMsRaw = readOption(opts, 'timerResolutionMs');
  const timerResolutionMs = timerResolutionMsRaw === undefined
    ? DEFAULT_TIMER_RESOLUTION_MS
    : timerResolutionMsRaw;
  if (!isFiniteNumber(timerResolutionMs) || timerResolutionMs <= 0) {
    throw new RangeError(`timerResolutionMs must be a positive finite number, got ${showValue(timerResolutionMsRaw)}`);
  }

  const totalUpdates = repetitionsK * updatesPerBatch;
  if (!Number.isFinite(totalUpdates) || totalUpdates <= 0) {
    throw new RangeError(`totalUpdates must be a positive finite number, got ${showValue(totalUpdates)} (repetitionsK * updatesPerBatch overflowed)`);
  }
  const perBatchMs = totalElapsedMs / repetitionsK;
  const perUpdateMs = perBatchMs / updatesPerBatch;
  if (!Number.isFinite(perUpdateMs)) {
    throw new RangeError(`perUpdateMs must be a finite number, got ${showValue(perUpdateMs)} (totalElapsedMs / repetitionsK / updatesPerBatch overflowed)`);
  }
  const crossOriginIsolated = readOption(opts, 'crossOriginIsolated') === true;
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
    totalUpdates,
    perBatchMs,
    perUpdateMs,
    perSlotMs: perUpdateMs,
    perRepetitionMs: perBatchMs,
    amortizedMs: perUpdateMs,
    durationMs: perUpdateMs,
    timerResolutionMs,
    crossOriginIsolated,
    quantizationWarning,
    warnings,
    warning: warnings[0] || null,
  };
}

// ES2018-safe host global lookup: WeChat exposes GameGlobal and lacks the
// ES2019+ global-object builtin; browser hosts expose window/self and Node
// exposes global. Never reference the ES2019+ builtin here.
function resolveHostGlobal() {
  if (typeof GameGlobal !== 'undefined' && GameGlobal) return GameGlobal;
  if (typeof window !== 'undefined' && window) return window;
  if (typeof self !== 'undefined' && self) return self;
  if (typeof global !== 'undefined' && global) return global;
  return null;
}

function resolveClock(rawClock) {
  if (typeof rawClock === 'function') return rawClock;
  if (rawClock && (typeof rawClock === 'object' || typeof rawClock === 'function')) {
    const nowFn = safeGet(rawClock, 'now');
    if (nowFn === READ_FAILED) {
      throw new RangeError('options.clock.now is unreadable (getter threw, refusing to trust it)');
    }
    if (typeof nowFn === 'function') return () => nowFn.call(rawClock);
  }
  const hostGlobal = resolveHostGlobal();
  if (hostGlobal && hostGlobal.performance && typeof hostGlobal.performance.now === 'function') {
    return () => hostGlobal.performance.now();
  }
  return () => Date.now();
}

function callClock(clock, batchIndex, phase) {
  try {
    return clock();
  } catch {
    throw new RangeError(`clock() threw at batch ${batchIndex} ${phase} (refusing to trust it)`);
  }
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
  if (!Number.isSafeInteger(iterations) || iterations <= 0) {
    throw new RangeError(`iterations must be a positive integer, got ${showValue(iterations)}`);
  }
  if (!Number.isSafeInteger(K) || K <= 0) {
    throw new RangeError(`K must be a positive integer, got ${showValue(K)}`);
  }
  if (typeof fn !== 'function') {
    throw new TypeError('fn must be a function');
  }
  const opts = typeof options === 'function'
    ? { clock: options }
    : (options && typeof options === 'object' ? options : {});
  const updatesPerFnCallRaw = readOption(opts, 'updatesPerFnCall');
  const updatesPerFnCall = updatesPerFnCallRaw === undefined ? 1 : updatesPerFnCallRaw;
  if (!isFiniteNumber(updatesPerFnCall) || updatesPerFnCall <= 0) {
    throw new RangeError(`updatesPerFnCall must be a positive finite number, got ${showValue(updatesPerFnCallRaw)}`);
  }
  const totalRepetitionsSafe = iterations * K;
  if (!Number.isSafeInteger(totalRepetitionsSafe) || totalRepetitionsSafe <= 0) {
    throw new RangeError(`iterations * K must be a safe positive integer, got ${showValue(totalRepetitionsSafe)}`);
  }
  const totalUpdatesPrecheck = totalRepetitionsSafe * updatesPerFnCall;
  if (!Number.isFinite(totalUpdatesPrecheck) || totalUpdatesPrecheck <= 0) {
    throw new RangeError(`totalUpdates must be a positive finite number, got ${showValue(totalUpdatesPrecheck)} (iterations * K * updatesPerFnCall overflowed)`);
  }
  const clockRaw = readOption(opts, 'clock');
  const clock = resolveClock(clockRaw);
  if (clockRaw !== undefined && clockRaw !== null && typeof clockRaw !== 'function'
    && !(typeof clockRaw === 'object' && typeof safeGet(clockRaw, 'now') === 'function')) {
    if (!(safeGet(clockRaw, 'now') === READ_FAILED)) {
      throw new RangeError('options.clock must be a function or an object with a now() function');
    }
  }
  const timerResolutionMsRaw = readOption(opts, 'timerResolutionMs');
  const timerResolutionMs = timerResolutionMsRaw === undefined
    ? DEFAULT_TIMER_RESOLUTION_MS
    : timerResolutionMsRaw;
  if (!isFiniteNumber(timerResolutionMs) || timerResolutionMs <= 0) {
    throw new RangeError(`timerResolutionMs must be a positive finite number, got ${showValue(timerResolutionMsRaw)}`);
  }
  // 校验须在首次调用 fn 前完成：参数错误不得先产生时钟/被测函数副作用
  const loadPctsRaw = readOption(opts, 'loadPcts');
  if (loadPctsRaw !== undefined && loadPctsRaw !== null) {
    const loadPctsLength = Array.isArray(loadPctsRaw) ? safeArrayLength(loadPctsRaw) : -1;
    if (!Array.isArray(loadPctsRaw) || loadPctsLength !== iterations) {
      throw new RangeError(`loadPcts must be an array with the same length as iterations (${iterations}), got ${Array.isArray(loadPctsRaw) ? (loadPctsLength < 0 ? 'unreadable' : loadPctsLength) : typeof loadPctsRaw}`);
    }
  }
  const maxLoadPctRaw = readOption(opts, 'maxLoadPct');
  if (maxLoadPctRaw !== undefined && (!isFiniteNumber(maxLoadPctRaw) || maxLoadPctRaw <= 0)) {
    throw new RangeError(`maxLoadPct must be a positive finite number, got ${showValue(maxLoadPctRaw)}`);
  }
  const trimOutliersRaw = readOption(opts, 'trimOutliers');
  normalizeMinSamples(opts);

  const batchElapsedMs = [];
  const perBatchAmortizedMs = [];
  let totalElapsedMs = 0;
  let globalCallIndex = 0;
  let lowResolutionBatchCount = 0;

  for (let b = 0; b < iterations; b += 1) {
    const start = callClock(clock, b, 'start');
    if (!isFiniteNumber(start)) {
      throw new RangeError(`clock() returned non-finite value at batch ${b} start: ${showValue(start)}`);
    }
    for (let k = 0; k < K; k += 1) {
      fn(globalCallIndex, b);
      globalCallIndex += 1;
    }
    const end = callClock(clock, b, 'end');
    if (!isFiniteNumber(end)) {
      throw new RangeError(`clock() returned non-finite value at batch ${b} end: ${showValue(end)}`);
    }
    const elapsed = end - start;
    if (!Number.isFinite(elapsed)) {
      throw new RangeError(`clock() elapsed is non-finite at batch ${b}: elapsed=${showValue(elapsed)}ms`);
    }
    if (elapsed < 0) {
      throw new RangeError(`clock() went backwards in batch ${b}: elapsed=${elapsed}ms`);
    }
    batchElapsedMs.push(elapsed);
    totalElapsedMs += elapsed;
    if (!Number.isFinite(totalElapsedMs)) {
      throw new RangeError(`totalElapsedMs overflowed to a non-finite value at batch ${b}`);
    }
    if (elapsed < timerResolutionMs * (1 - 1e-9)) lowResolutionBatchCount += 1;
    const perBatchAmortized = elapsed / (K * updatesPerFnCall);
    if (!Number.isFinite(perBatchAmortized)) {
      throw new RangeError(`perBatchAmortizedMs overflowed to a non-finite value at batch ${b}`);
    }
    perBatchAmortizedMs.push(perBatchAmortized);
  }

  const summary = summarizeSamples(perBatchAmortizedMs, {
    loadPcts: loadPctsRaw,
    maxLoadPct: maxLoadPctRaw,
    minSamples: opts.minSamples === undefined ? DEFAULT_MIN_SAMPLES : readOption(opts, 'minSamples'),
    trimOutliers: trimOutliersRaw === true,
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
