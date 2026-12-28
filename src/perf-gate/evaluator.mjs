/**
 * M1 运行指标与预算硬门裁决器（docs/06 §2.1、§2.3、§5、§7.2，纯 JS browser-safe）。
 *
 * 核心纪律：失败关闭（fail-closed），输入仅为测量 JSON，不启动浏览器。
 * - 绝不用 JS 隐式转换（null <= 20、"" <= 20、"15" <= 20）放行：
 *   所有数值门先做 typeof v === 'number' && Number.isFinite(v) 与非负检查。
 * - 缺失（undefined / null / 空统计）一律 status='fail'、reason='missing'（计入 missingCount）。
 * - windowValid !== true 或 exclusiveWindow !== true 时，性能计时类门 status='not-measured'、
 *   reason='unverified-window'；overallPass / allPass 只有在全部适用门均为 pass（或 notApplicable）
 *   且至少一门 pass 时才为 true。
 * - 提供 outerMeta 原始证据时必须经 evaluateCleanWindow 现场复核，并与自报 windowValid /
 *   exclusiveWindow 取 AND（任一方 false 即 false）；options.requireExclusiveWindow === false
 *   绝不放宽计时硬门的独占窗要求。
 * - ink / inkMass 只有在 report.capabilities.textRendering === false 且明确声明
 *   textMode:'disabled' / notApplicable / 纯矢量无文本时才允许 notApplicable。
 */

import { evaluateCleanWindow } from './window-validator.mjs';

const READ_FAILED = Symbol('perf-gate-read-failed');

function safeGet(obj, key) {
  try {
    return obj[key];
  } catch {
    return READ_FAILED;
  }
}

const hasOwn = (obj, key) => {
  try {
    return Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
};

function isPlainObject(value) {
  try {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  } catch {
    return false;
  }
}

function ownProp(obj, key) {
  if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) return undefined;
  if (!hasOwn(obj, key)) return undefined;
  return safeGet(obj, key);
}

function safeIsArray(value) {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function safeArrayLength(value) {
  try {
    const len = value.length;
    return typeof len === 'number' && Number.isInteger(len) && len >= 0 ? len : -1;
  } catch {
    return -1;
  }
}

function safeArrayIncludes(arr, target) {
  const len = safeArrayLength(arr);
  if (len < 0) return false;
  for (let i = 0; i < len; i += 1) {
    if (safeGet(arr, i) === target) return true;
  }
  return false;
}

function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    for (const key of Object.keys(obj)) deepFreeze(obj[key]);
    Object.freeze(obj);
  }
  return obj;
}

const hudL1Thresholds = deepFreeze({
  kernelStep: 0,
  measureText: 0,
  slotJsMs: 0.05,
});
const vsChromeThresholds = deepFreeze({
  paint: 0.005,
  blob: 16,
  inkMass: 0.15,
  ink: 0.5,
  paintMax: 0.005,
  blobMax: 16,
  inkMassMax: 0.15,
  inkMax: 0.5,
});
const irVsOldThresholds = deepFreeze({
  deltaGt4: 0,
  maxDelta: 2,
});
const glDrawThresholds = deepFreeze({
  battleNoBackdrop: 40,
  battleTwoBackdrops: 120,
  scrollPrebakedBackdrop: 45,
  scrollLiveBackdrop: 100,
});
const scrollDrawMsThresholds = deepFreeze({
  liveBackdrop: 2.2,
  prebakedBackdrop: 1.0,
});

/**
 * M1 官方硬门阈值（严格按 docs/06 §2.3，深冻结不可变）。
 */
export const M1_THRESHOLDS = deepFreeze({
  frameMs: 20,
  coldMountFrameMs: 20,
  slotJsMs: 0.05,
  box: 0.5,
  maxBoxDelta: 0.5,
  paintMax: 0.005,
  blobMax: 16,
  inkMassMax: 0.15,
  inkMax: 0.5,
  hudL1: hudL1Thresholds,
  vsChrome: vsChromeThresholds,
  irVsOld: irVsOldThresholds,
  glDraw: glDrawThresholds,
  glDrawLimits: glDrawThresholds,
  scrollDrawMsMean: scrollDrawMsThresholds,
  scrollDrawMs: scrollDrawMsThresholds,
});

export const M1_GATE_IDS = deepFreeze({
  coldMountFrameMs: 'cold-mount-frame-ms',
  hudL1KernelStep: 'hud-l1-kernel-step',
  hudL1MeasureText: 'hud-l1-measure-text',
  hudL1SlotJsMs: 'hud-l1-slot-js-ms',
  maxBoxDelta: 'box-max-delta',
  vsChromePaint: 'vs-chrome-paint',
  vsChromeBlob: 'vs-chrome-blob',
  vsChromeInkMass: 'vs-chrome-ink-mass',
  vsChromeInk: 'vs-chrome-ink',
  irVsOldDeltaGt4: 'ir-vs-old-delta-gt4',
  irVsOldMaxDelta: 'ir-vs-old-max-delta',
  glDrawBattleNoBackdrop: 'gl-draw-battle-no-backdrop',
  glDrawBattleTwoBackdrops: 'gl-draw-battle-two-backdrops',
  glDrawScrollPrebakedBackdrop: 'gl-draw-scroll-prebaked-backdrop',
  glDrawScrollLiveBackdrop: 'gl-draw-scroll-live-backdrop',
  scrollDrawMsLiveBackdrop: 'scroll-draw-ms-live-backdrop',
  scrollDrawMsPrebakedBackdrop: 'scroll-draw-ms-prebaked-backdrop',
});

const GATE_LABELS = {
  'cold-mount-frame-ms': '冷挂载峰值 frameMs (ms)',
  'hud-l1-kernel-step': 'HUD L1 kernel_step 次数',
  'hud-l1-measure-text': 'HUD L1 canvas measureText 次数',
  'hud-l1-slot-js-ms': 'HUD L1 单槽 JS 耗时 (ms)',
  'box-max-delta': '盒最大偏差 maxBoxDelta (px)',
  'vs-chrome-paint': '对 Chrome paint 色差占比',
  'vs-chrome-blob': '对 Chrome 最大连通块 blob',
  'vs-chrome-ink-mass': '对 Chrome inkMass 墨重比容差',
  'vs-chrome-ink': '对 Chrome ink 墨迹剖面位移',
  'ir-vs-old-delta-gt4': '内部 irVsOld delta>4 像素数',
  'ir-vs-old-max-delta': '内部 irVsOld maxDelta 最大灰阶差',
  'gl-draw-battle-no-backdrop': 'GL draw：对战无实时 backdrop',
  'gl-draw-battle-two-backdrops': 'GL draw：对战保留 2 个实时 backdrop',
  'gl-draw-scroll-prebaked-backdrop': 'GL draw：卡组滚动预烘 backdrop',
  'gl-draw-scroll-live-backdrop': 'GL draw：卡组滚动实时 backdrop',
  'scroll-draw-ms-live-backdrop': '滚动 drawMs 均值：实时 backdrop (ms)',
  'scroll-draw-ms-prebaked-backdrop': '滚动 drawMs 均值：预烘 backdrop (ms)',
};

function readPath(root, path) {
  const parts = path.split('.');
  let cur = root;
  for (const part of parts) {
    if (!isPlainObject(cur) && !safeIsArray(cur)) return undefined;
    if (!hasOwn(cur, part)) return undefined;
    const next = safeGet(cur, part);
    if (next === READ_FAILED) return READ_FAILED;
    cur = next;
  }
  return cur;
}

function presenceOf(obj, key) {
  if (!isPlainObject(obj)) return { present: false, failed: false, value: undefined };
  if (!hasOwn(obj, key)) return { present: false, failed: false, value: undefined };
  const value = safeGet(obj, key);
  if (value === READ_FAILED) return { present: true, failed: true, value: undefined };
  return { present: true, failed: false, value };
}

// 同一 stats 对象全部字段只读取一次并冻结成快照：防有状态 getter 首读与 samples 对齐、裁决读漂移的 TOCTOU 洗绿。
const STATS_SNAPSHOT_KEYS = [
  'samples', 'count', 'validCount', 'nonFiniteCount', 'invalidCount',
  'sum', 'mean', 'max', 'min', 'median', 'p50', 'p95', 'p99',
  'maxBoxDelta', 'maxDelta', 'delta', 'value',
];

function snapshotStatsCtx(stats) {
  const snap = Object.create(null);
  for (const k of STATS_SNAPSHOT_KEYS) snap[k] = presenceOf(stats, k);
  // samples 元素同样只读一次并复制为普通数组，避免逐下标复核时二次读取有状态元素 getter
  const samplesInfo = snap.samples;
  if (samplesInfo && samplesInfo.present && !samplesInfo.failed && safeIsArray(samplesInfo.value)) {
    const len = safeArrayLength(samplesInfo.value);
    if (len >= 0) {
      const copy = [];
      for (let i = 0; i < len; i += 1) copy.push(safeGet(samplesInfo.value, i));
      snap.samples = { present: true, failed: false, value: copy };
    }
  }
  return { snap };
}

function snapField(ctx, key) {
  if (ctx && ctx.snap && ctx.snap[key]) return ctx.snap[key];
  return null;
}

function snapFirst(ctx, keys) {
  for (const key of keys) {
    const info = snapField(ctx, key);
    if (!info || !info.present) continue;
    if (info.failed) return { present: true, value: undefined, key, failed: true };
    if (info.value !== undefined) return { present: true, value: info.value, key };
  }
  return { present: false, value: undefined, key: null };
}

function snapAll(ctx, keys) {
  const out = [];
  for (const key of keys) {
    const info = snapField(ctx, key);
    if (!info || !info.present) continue;
    if (info.failed) out.push({ key, value: READ_FAILED, failed: true });
    else if (info.value !== undefined) out.push({ key, value: info.value, failed: false });
  }
  return out;
}

function statsSamplesProblem(stats, ctx) {
  let samples;
  let len;
  const snapSamples = snapField(ctx, 'samples');
  if (snapSamples) {
    if (!snapSamples.present || snapSamples.value === undefined) return null;
    if (snapSamples.failed) return 'stats.samples 无法读取（getter 抛错，拒绝采信标量统计）';
    samples = snapSamples.value;
    if (!safeIsArray(samples)) return 'stats.samples 不是数组';
    len = safeArrayLength(samples);
  } else {
    const samplesInfo = presenceOf(stats, 'samples');
    if (!samplesInfo.present || samplesInfo.value === undefined) return null;
    if (samplesInfo.failed) return 'stats.samples 无法读取（getter 抛错，拒绝采信标量统计）';
    samples = samplesInfo.value;
    if (!safeIsArray(samples)) return 'stats.samples 不是数组';
    len = safeArrayLength(samples);
  }
  if (len < 0) return 'stats.samples 长度无法读取';
  if (len === 0) return 'stats.samples 为空数组（拒绝空样本冒充统计）';
  for (let i = 0; i < len; i += 1) {
    const sv = safeGet(samples, i);
    if (typeof sv !== 'number' || !Number.isFinite(sv)) {
      return `stats.samples[${i}] 不是有限数值（${formatValue(sv === READ_FAILED ? '[unreadable]' : sv)}）`;
    }
    if (sv < 0) return `stats.samples[${i}] 不能为负数（实测 ${sv}）`;
  }
  const countInfo = snapField(ctx, 'count') || presenceOf(stats, 'count');
  if (countInfo.present && typeof countInfo.value === 'number' && Number.isInteger(countInfo.value) && countInfo.value >= 0 && countInfo.value !== len) {
    return `stats.samples 长度 ${len} 与 count ${countInfo.value} 不一致（拒绝 cherry-pick 样本）`;
  }
  const validInfo = snapField(ctx, 'validCount') || presenceOf(stats, 'validCount');
  if (validInfo.present && typeof validInfo.value === 'number' && Number.isInteger(validInfo.value) && validInfo.value >= 0 && validInfo.value !== len) {
    return `stats.samples 长度 ${len} 与 validCount ${validInfo.value} 不一致（拒绝 cherry-pick 样本）`;
  }
  return null;
}

function allFiniteNonNegative(samplesArr, len) {
  for (let i = 0; i < len; i += 1) {
    const sv = safeGet(samplesArr, i);
    if (sv === READ_FAILED || typeof sv !== 'number' || !Number.isFinite(sv) || sv < 0) return false;
  }
  return true;
}

function statsConsistencyProblem(stats, ctx) {
  if (!isPlainObject(stats)) return null;
  let samplesArr;
  let len;
  const snapSamples = snapField(ctx, 'samples');
  if (snapSamples) {
    if (!snapSamples.present || snapSamples.value === undefined || !safeIsArray(snapSamples.value)) return null;
    samplesArr = snapSamples.value;
    len = safeArrayLength(samplesArr);
  } else {
    const samplesInfo = presenceOf(stats, 'samples');
    if (!samplesInfo.present || samplesInfo.value === undefined || !safeIsArray(samplesInfo.value)) return null;
    samplesArr = samplesInfo.value;
    len = safeArrayLength(samplesArr);
  }
  if (len < 0) return 'stats.samples 长度无法读取';
  if (!allFiniteNonNegative(samplesArr, len)) return null;
  const sorted = [];
  for (let i = 0; i < len; i += 1) sorted.push(safeGet(samplesArr, i));
  const sortedCopy = sorted.slice().sort((a, b) => a - b);
  let sum = 0;
  for (const v of sortedCopy) sum += v;
  if (!Number.isFinite(sum)) return 'stats.samples 求和溢出为非有限值（拒绝采信标量统计）';
  const computed = new Map();
  computed.set('sum', sum);
  if (len > 0) {
    computed.set('mean', sum / len);
    computed.set('max', sortedCopy[len - 1]);
    computed.set('min', sortedCopy[0]);
    const mid = Math.floor(len / 2);
    const median = len % 2 === 1 ? sortedCopy[mid] : (sortedCopy[mid - 1] + sortedCopy[mid]) / 2;
    computed.set('median', median);
    computed.set('p50', median);
    computed.set('p95', percentileFromSorted(sortedCopy, 95));
    computed.set('p99', percentileFromSorted(sortedCopy, 99));
  }
  for (const [key, expected] of computed) {
    const info = snapField(ctx, key) || presenceOf(stats, key);
    if (!info.present || info.value === undefined) continue;
    if (info.failed) return `stats ${key} 无法读取（getter 抛错，拒绝采信）`;
    if (typeof info.value !== 'number' || !Number.isFinite(info.value)) {
      return `stats ${key} 不是有限数值（${formatValue(info.value)}），与 samples 实算矛盾`;
    }
    const tolerance = Math.max(1e-9, Math.abs(expected) * 1e-9);
    if (Math.abs(info.value - expected) > tolerance) {
      return `stats ${key}=${info.value} 与 samples 实算 ${expected} 矛盾（拒绝 cherry-pick 标量）`;
    }
  }
  for (const aliasKey of ['maxBoxDelta', 'maxDelta', 'delta', 'value']) {
    const info = snapField(ctx, aliasKey) || presenceOf(stats, aliasKey);
    if (!info.present || info.value === undefined) continue;
    if (info.failed) return `stats ${aliasKey} 无法读取（getter 抛错，拒绝采信）`;
    if (!computed.has('max')) continue;
    const expected = computed.get('max');
    if (typeof info.value !== 'number' || !Number.isFinite(info.value)) {
      return `stats ${aliasKey} 不是有限数值（${formatValue(info.value)}），与 samples 实算矛盾`;
    }
    const tolerance = Math.max(1e-9, Math.abs(expected) * 1e-9);
    if (Math.abs(info.value - expected) > tolerance) {
      return `stats ${aliasKey}=${info.value} 与 samples 实算 max ${expected} 矛盾（拒绝 cherry-pick 标量）`;
    }
  }
  return null;
}

function percentileFromSorted(sorted, p) {
  if (sorted.length === 0) return null;
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
}

function isStatsLike(obj) {
  if (!isPlainObject(obj)) return false;
  return hasOwn(obj, 'mean') || hasOwn(obj, 'p50') || hasOwn(obj, 'p95') || hasOwn(obj, 'max') || hasOwn(obj, 'validCount')
    || hasOwn(obj, 'nonFiniteCount') || hasOwn(obj, 'median');
}

function statsMetaProblem(stats, ctx) {
  if (!isPlainObject(stats)) return null;
  for (const key of ['nonFiniteCount', 'invalidCount']) {
    const info = snapField(ctx, key) || presenceOf(stats, key);
    if (!info.present || info.value === undefined) continue;
    if (info.failed) return `stats ${key} 无法读取（getter 抛错，拒绝采信）`;
    const v = info.value;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || !Number.isInteger(v)) {
      return `stats ${key} 不是非负整数（${formatValue(v)}）`;
    }
    if (v > 0) {
      return key === 'nonFiniteCount' ? 'stats contains non-finite samples' : 'stats contains invalid samples';
    }
  }
  for (const key of ['count', 'validCount']) {
    const info = snapField(ctx, key) || presenceOf(stats, key);
    if (!info.present || info.value === undefined) continue;
    if (info.failed) return `stats ${key} 无法读取（getter 抛错，拒绝采信）`;
    const v = info.value;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || !Number.isInteger(v)) {
      return `stats ${key} 不是非负整数（${formatValue(v)}）`;
    }
  }
  const effectiveCtx = ctx || snapshotStatsCtx(stats);
  const samplesProblem = statsSamplesProblem(stats, effectiveCtx);
  if (samplesProblem) return samplesProblem;
  const consistencyProblem = statsConsistencyProblem(stats, effectiveCtx);
  if (consistencyProblem) return consistencyProblem;
  const countInfo = snapField(effectiveCtx, 'count') || presenceOf(stats, 'count');
  const validInfo = snapField(effectiveCtx, 'validCount') || presenceOf(stats, 'validCount');
  if (countInfo.present && countInfo.value === 0) return 'stats matched 0 samples';
  if (validInfo.present && validInfo.value === 0) return 'stats validCount is 0';
  if (countInfo.present && validInfo.present && countInfo.value !== undefined && validInfo.value !== undefined && validInfo.value !== countInfo.value) {
    return `stats incomplete (validCount=${validInfo.value}, count=${countInfo.value})`;
  }
  return null;
}

function findInScenarioCollection(collection, names) {
  if (safeIsArray(collection)) {
    const len = safeArrayLength(collection);
    if (len < 0) return undefined;
    for (let i = 0; i < len; i += 1) {
      const entry = safeGet(collection, i);
      if (!isPlainObject(entry)) continue;
      const id = ownProp(entry, 'id') ?? ownProp(entry, 'scenario') ?? ownProp(entry, 'name') ?? ownProp(entry, 'key') ?? ownProp(entry, 'label');
      if (typeof id === 'string' && names.includes(id)) return entry;
    }
    return undefined;
  }
  if (isPlainObject(collection)) {
    for (const name of names) {
      if (hasOwn(collection, name)) {
        const hit = safeGet(collection, name);
        return hit === READ_FAILED ? { __perfGateUnreadable: true } : hit;
      }
    }
  }
  return undefined;
}

function pickFromContainers(report, containers, keys) {
  for (const c of containers) {
    if (!isPlainObject(c)) continue;
    for (const k of keys) {
      if (hasOwn(c, k)) {
        const v = safeGet(c, k);
        if (v === READ_FAILED) return READ_FAILED;
        if (v !== undefined) return v;
      }
    }
  }
  return undefined;
}

function resolveCandidates(report, candidates) {
  let sawUnreadable = false;
  for (const getter of candidates) {
    let out;
    try {
      out = getter(report);
    } catch {
      sawUnreadable = true;
      continue;
    }
    if (out === READ_FAILED) {
      sawUnreadable = true;
      continue;
    }
    if (isPlainObject(out) && hasOwn(out, '__metricCandidate')) {
      const wrappedValue = safeGet(out, 'value');
      if (wrappedValue === READ_FAILED) {
        sawUnreadable = true;
        continue;
      }
      if (wrappedValue !== undefined) {
        const sourcePath = safeGet(out, 'sourcePath');
        const safeSourcePath = sourcePath === READ_FAILED || typeof sourcePath !== 'string' ? null : sourcePath;
        return { found: true, value: wrappedValue, sourcePath: safeSourcePath, unreadable: sawUnreadable };
      }
      continue;
    }
    if (out !== undefined) return { found: true, value: out, sourcePath: null, unreadable: sawUnreadable };
  }
  return { found: false, value: undefined, sourcePath: null, unreadable: sawUnreadable };
}

function wrapCandidate(value, sourcePath) {
  if (value === undefined) return undefined;
  if (value === READ_FAILED) return READ_FAILED;
  return { __metricCandidate: true, value, sourcePath };
}

function firstOwnPresent(raw, keys, ctx) {
  if (!isPlainObject(raw)) return { present: false, value: undefined, key: null };
  const fromSnap = snapFirst(ctx, keys);
  if (fromSnap && (fromSnap.present || ctx)) return fromSnap;
  for (const key of keys) {
    if (!hasOwn(raw, key)) continue;
    const value = safeGet(raw, key);
    if (value === READ_FAILED) return { present: true, value: undefined, key, failed: true };
    if (value !== undefined) return { present: true, value, key };
  }
  return { present: false, value: undefined, key: null };
}

function allOwnPresent(raw, keys, ctx) {
  if (!isPlainObject(raw)) return [];
  if (ctx) return snapAll(ctx, keys);
  const out = [];
  for (const key of keys) {
    if (!hasOwn(raw, key)) continue;
    const value = safeGet(raw, key);
    if (value === READ_FAILED) {
      out.push({ key, value: READ_FAILED, failed: true });
    } else if (value !== undefined) {
      out.push({ key, value, failed: false });
    }
  }
  return out;
}

function extractForDefinition(raw, def) {
  // NaN 标量同样拒绝采信（与 stats 对象 NaN 口径一致，防 NaN 经标量路径冒充合法值）
  if (typeof raw === 'number' && Number.isNaN(raw)) {
    return { values: [], measured: raw, missingReason: null, problem: '指标值是 NaN（拒绝采信）' };
  }
  if (raw === READ_FAILED) {
    return { values: [], measured: null, missingReason: null, problem: '指标无法读取（getter 抛错，拒绝采信）' };
  }
  if (isPlainObject(raw) && hasOwn(raw, '__perfGateUnreadable')) {
    return { values: [], measured: null, missingReason: null, problem: '指标无法读取（getter 抛错，拒绝采信）' };
  }
  const statMode = def.statMode;
  // 每份 stats 只快照一次：校验与裁决共用同一批读数（有状态 getter 第二读不得漂移）
  const statsCtx = isPlainObject(raw) ? snapshotStatsCtx(raw) : null;
  if (statMode === 'max-only') {
    if (isPlainObject(raw)) {
      const problem = statsMetaProblem(raw, statsCtx);
      if (problem) return { values: [], measured: null, missingReason: null, problem };
      const maxInfo = snapField(statsCtx, 'max') || presenceOf(raw, 'max');
      if (maxInfo.failed) return { values: [], measured: null, missingReason: null, problem: '统计 max 无法读取（getter 抛错，拒绝采信）' };
      if (!maxInfo.present || maxInfo.value === undefined || maxInfo.value === null) {
        return { values: [], measured: null, missingReason: '统计对象缺少 max（峰值）字段，禁止回退 p99/p95/mean', problem: null };
      }
      return { values: [maxInfo.value], measured: maxInfo.value, missingReason: null, problem: null };
    }
    return { values: [raw], measured: raw, missingReason: null, problem: null };
  }

  if (statMode === 'median-and-max') {
    if (isPlainObject(raw)) {
      const problem = statsMetaProblem(raw, statsCtx);
      if (problem) return { values: [], measured: null, missingReason: null, problem };
      const med = firstOwnPresent(raw, ['median', 'p50'], statsCtx);
      if (med.failed) return { values: [], measured: null, missingReason: null, problem: '统计 median/p50 无法读取（getter 抛错，拒绝采信）' };
      if (!med.present || med.value === null) {
        return { values: [], measured: null, missingReason: '统计对象缺少 median/p50 字段', problem: null };
      }
      const maxInfo = snapField(statsCtx, 'max') || presenceOf(raw, 'max');
      if (maxInfo.failed) return { values: [], measured: null, missingReason: null, problem: '统计 max 无法读取（getter 抛错，拒绝采信）' };
      if (!maxInfo.present || maxInfo.value === undefined || maxInfo.value === null) {
        return { values: [], measured: med.value, missingReason: '统计对象缺少 max 字段（docs/06 §7.2 要求 median 与 max 同时 ≤0.05ms）', problem: null };
      }
      return { values: [med.value, maxInfo.value], measured: med.value, maxValue: maxInfo.value, missingReason: null, problem: null };
    }
    return { values: [raw], measured: raw, missingReason: null, problem: null };
  }

  if (statMode === 'box') {
    if (isPlainObject(raw)) {
      const extraProblems = [];
      const checkZeroCount = (val, label) => {
        if (val === READ_FAILED) {
          extraProblems.push(`${label} 无法读取（getter 抛错）`);
          return;
        }
        if (val === undefined) return;
        if (safeIsArray(val)) {
          const len = safeArrayLength(val);
          if (len < 0) extraProblems.push(`${label} 长度无法读取`);
          else if (len > 0) extraProblems.push(`${label} 非空（${len} 项）`);
          return;
        }
        if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
          extraProblems.push(`${label} 不是非负有限数值（${formatValue(val)}）`);
          return;
        }
        if (val !== 0) extraProblems.push(`${label}=${val} > 0`);
      };
      checkZeroCount(ownProp(raw, 'rectDiffCount'), 'rectDiffCount');
      checkZeroCount(ownProp(raw, 'onlyReference'), 'onlyReference');
      checkZeroCount(ownProp(raw, 'onlyAdapted'), 'onlyAdapted');
      if (extraProblems.length > 0) {
        return { values: [], measured: null, missingReason: null, problem: extraProblems.join('；'), problemReason: 'box-mismatch' };
      }
      const statsProblem = statsMetaProblem(raw, statsCtx);
      if (statsProblem) return { values: [], measured: null, missingReason: null, problem: statsProblem };
      const found = firstOwnPresent(raw, ['maxBoxDelta', 'maxDelta', 'max', 'delta', 'value'], statsCtx);
      if (found.failed) return { values: [], measured: null, missingReason: null, problem: '盒统计字段无法读取（getter 抛错，拒绝采信）' };
      if (!found.present || found.value === null) {
        return { values: [], measured: null, missingReason: '盒对象缺少 maxBoxDelta/max 数值字段', problem: null };
      }
      return { values: [found.value], measured: found.value, missingReason: null, problem: null };
    }
    return { values: [raw], measured: raw, missingReason: null, problem: null };
  }

  if (!isPlainObject(raw)) {
    return { values: [raw], measured: raw, missingReason: null, problem: null };
  }

  const problem = statsMetaProblem(raw, statsCtx);
  if (problem) return { values: [], measured: null, missingReason: null, problem };

  const statNames = def.statNames || ['mean'];
  if (statMode === 'sum-and-max' || statNames[0] === 'sum') {
    const foundAll = allOwnPresent(raw, ['sum', 'max'], statsCtx);
    if (foundAll.some((f) => f.failed)) {
      return { values: [], measured: null, missingReason: null, problem: '统计 sum/max 无法读取（getter 抛错，拒绝采信）' };
    }
    const values = foundAll.map((f) => f.value);
    if (values.length === 0) {
      return { values: [], measured: null, missingReason: '统计对象缺少 sum/max 计数', problem: null };
    }
    return { values, measured: values[0], missingReason: null, problem: null };
  }

  const foundAll = allOwnPresent(raw, statNames, statsCtx);
  if (foundAll.some((f) => f.failed)) {
    return { values: [], measured: null, missingReason: null, problem: '统计字段无法读取（getter 抛错，拒绝采信）' };
  }
  if (foundAll.length === 0) {
    return { values: [], measured: null, missingReason: `统计对象缺少必需字段 ${statNames.join('/')}`, problem: null };
  }
  return { values: foundAll.map((f) => f.value), measured: foundAll[0].value, missingReason: null, problem: null };
}

function toSafeString(value) {
  try {
    return String(value);
  } catch {
    try {
      return Object.prototype.toString.call(value);
    } catch {
      return '[unprintable]';
    }
  }
}

function formatValue(value) {
  if (value === READ_FAILED) return '[unreadable]';
  if (typeof value === 'number') return Number.isNaN(value) ? 'NaN' : String(value);
  if (value === undefined) return 'undefined';
  try {
    const s = JSON.stringify(value);
    return typeof s === 'string' ? s : toSafeString(value);
  } catch {
    return toSafeString(value);
  }
}

function unwrapGlDrawValue(value) {
  if (value === undefined || value === null || value === READ_FAILED) return value;
  if (typeof value === 'number' || isStatsLike(value)) return value;
  if (isPlainObject(value)) {
    for (const key of ['glDrawCallsUi', 'drawCallsUi', 'glDrawCalls', 'drawCalls', 'uiDrawCalls', 'glDraw', 'value']) {
      if (!hasOwn(value, key)) continue;
      const inner = safeGet(value, key);
      if (inner === READ_FAILED) return READ_FAILED;
      if (inner !== undefined) return inner;
    }
  }
  return value;
}

function pickScenario(container, scenarioNames) {
  const hit = findInScenarioCollection(container, scenarioNames);
  if (hit === undefined) return undefined;
  return unwrapGlDrawValue(hit);
}

function glCandidates(report, scenarioNames, flatKeys, groupKeys) {
  return [
    ...flatKeys.map((key) => (r) => {
      if (!isPlainObject(r) || !hasOwn(r, key)) return undefined;
      const raw = safeGet(r, key);
      return raw === READ_FAILED ? READ_FAILED : unwrapGlDrawValue(raw);
    }),
    ...groupKeys.map((group) => (r) => (isPlainObject(ownProp(r, group)) ? pickScenario(ownProp(r, group), scenarioNames) : undefined)),
    (r) => {
      const groups = [
        ownProp(r, 'gl'),
        ownProp(r, 'glCounts'),
        ownProp(r, 'glDraw'),
        ownProp(r, 'glDrawCalls'),
        ownProp(r, 'glDrawCallsUi'),
        readPath(r, 'metrics.glDrawCallsUi'),
        ownProp(r, 'metrics'),
        readPath(r, 'capabilities.glDraw'),
      ];
      for (const g of groups) {
        const picked = isPlainObject(g) ? pickScenario(g, scenarioNames) : undefined;
        if (picked !== undefined) return picked;
      }
      return undefined;
    },
    (r) => {
      const entry = findInScenarioCollection(ownProp(r, 'scenarios'), scenarioNames)
        ?? findInScenarioCollection(ownProp(r, 'scenes'), scenarioNames)
        ?? findInScenarioCollection(ownProp(r, 'cases'), scenarioNames);
      if (!isPlainObject(entry)) return undefined;
      const raw = pickFromContainers(entry, [entry, ownProp(entry, 'gl'), ownProp(entry, 'glCounts'), ownProp(entry, 'metrics')], ['glDrawCallsUi', 'drawCallsUi', 'glDrawCalls', 'drawCalls', 'glDraw', 'drawCallsMean']);
      return unwrapGlDrawValue(raw);
    },
  ];
}

function isScrollSegmentContainer(container) {
  if (!isPlainObject(container)) return false;
  if (ownProp(container, 'isScrollSegment') === true || ownProp(container, 'sceneKind') === 'scroll') return true;
  const tags = ['segment', 'tag', 'scene', 'scenario', 'label', 'id', 'name'].map((k) => ownProp(container, k));
  return tags.some((t) => typeof t === 'string' && /scroll|滚动/i.test(t));
}

function findScenarioEntryByNames(collection, names) {
  if (safeIsArray(collection)) {
    const len = safeArrayLength(collection);
    if (len < 0) return undefined;
    for (let i = 0; i < len; i += 1) {
      const entry = safeGet(collection, i);
      if (!isPlainObject(entry)) continue;
      const id = ownProp(entry, 'id') ?? ownProp(entry, 'scenario') ?? ownProp(entry, 'name') ?? ownProp(entry, 'key') ?? ownProp(entry, 'label');
      if (typeof id === 'string' && names.includes(id)) return entry;
    }
    return undefined;
  }
  if (isPlainObject(collection)) {
    for (const name of names) {
      if (!hasOwn(collection, name)) continue;
      const hit = safeGet(collection, name);
      if (hit === READ_FAILED) return { __perfGateUnreadable: true };
      if (isPlainObject(hit)) return hit;
    }
  }
  return undefined;
}

function scrollDrawMsCandidates(r, modeKey, modeLabel) {
  const sceneKeys = modeKey === 'live'
    ? ['liveBackdrop', 'scroll-live-backdrop', 'scrollLive', 'scroll-live', 'scrollRealtimeBackdrop', 'live-backdrop']
    : ['prebakedBackdrop', 'scroll-prebaked-backdrop', 'scrollPrebaked', 'scroll-prebaked', 'scrollPrebake', 'prebaked-backdrop'];
  const objDraw = (obj, basePath) => {
    if (!isPlainObject(obj)) return undefined;
    if (hasOwn(obj, 'drawMsMean')) {
      const meanVal = safeGet(obj, 'drawMsMean');
      if (meanVal === READ_FAILED) return READ_FAILED;
      if (meanVal !== undefined) return wrapCandidate(meanVal, `${basePath}.drawMsMean`);
    }
    if (hasOwn(obj, 'drawMs')) {
      const drawVal = safeGet(obj, 'drawMs');
      if (drawVal === READ_FAILED) return READ_FAILED;
      if (drawVal !== undefined) return wrapCandidate(drawVal, `${basePath}.drawMs`);
    }
    return undefined;
  };
  const shortKey = modeKey === 'live' ? 'liveBackdrop' : 'prebakedBackdrop';
  return [
    (x) => objDraw(readPath(x, `scroll.${shortKey}`), `scroll.${shortKey}`),
    (x) => wrapCandidate(readPath(x, `scrollDrawMsMean.${shortKey}`), `scrollDrawMsMean.${shortKey}`),
    (x) => wrapCandidate(readPath(x, `scrollDrawMs.${shortKey}`), `scrollDrawMs.${shortKey}`),
    (x) => wrapCandidate(readPath(x, `drawMsMean.${shortKey}`), `drawMsMean.${shortKey}`),
    (x) => wrapCandidate(readPath(x, `scroll.drawMs.${shortKey}`), `scroll.drawMs.${shortKey}`),
    (x) => wrapCandidate(readPath(x, `scroll.drawMsMean.${shortKey}`), `scroll.drawMsMean.${shortKey}`),
    (x) => wrapCandidate(ownProp(x, modeKey === 'live' ? 'drawMsLiveBackdrop' : 'drawMsPrebakedBackdrop'), modeKey === 'live' ? 'drawMsLiveBackdrop' : 'drawMsPrebakedBackdrop'),
    (x) => wrapCandidate(ownProp(x, modeKey === 'live' ? 'scrollLiveDrawMsMean' : 'scrollPrebakedDrawMsMean'), modeKey === 'live' ? 'scrollLiveDrawMsMean' : 'scrollPrebakedDrawMsMean'),
    // metrics.drawMs / scroll.drawMs 仅在显式声明滚动段身份与对应 backdropMode 时采用，避免混入非滚动段均值
    (x) => {
      const candidates = [
        { obj: ownProp(x, 'metrics'), path: 'metrics', parent: x },
        { obj: ownProp(x, 'scroll'), path: 'scroll', parent: x },
        { obj: x, path: '', parent: x },
      ];
      for (const { obj, path, parent } of candidates) {
        if (!isPlainObject(obj) || !hasOwn(obj, 'drawMs')) continue;
        const drawVal = safeGet(obj, 'drawMs');
        if (drawVal === READ_FAILED) return READ_FAILED;
        if (drawVal === undefined) continue;
        let merged;
        try {
          merged = { ...parent, ...obj };
        } catch {
          continue;
        }
        if (ownProp(merged, 'backdropMode') === modeKey && isScrollSegmentContainer(merged)) {
          return wrapCandidate(drawVal, path ? `${path}.drawMs` : 'drawMs');
        }
      }
      return undefined;
    },
    (x) => {
      const segments = ownProp(x, 'segments');
      const segList = safeIsArray(segments)
        ? (() => {
          const len = safeArrayLength(segments);
          if (len < 0) return [];
          const out = [];
          for (let i = 0; i < len; i += 1) out.push({ seg: safeGet(segments, i), path: `segments[${i}]` });
          return out;
        })()
        : (isPlainObject(segments) ? (() => {
          let entries;
          try {
            entries = Object.entries(segments);
          } catch {
            return [];
          }
          return entries.map(([k, seg]) => ({ seg, path: `segments.${k}` }));
        })() : []);
      for (const { seg, path } of segList) {
        if (seg === READ_FAILED) return READ_FAILED;
        let segScroll;
        try {
          segScroll = isScrollSegmentContainer(seg);
        } catch {
          return READ_FAILED;
        }
        if (!segScroll) continue;
        const metricsObj = ownProp(seg, 'metrics');
        if (metricsObj === READ_FAILED) return READ_FAILED;
        const sub = findScenarioEntryByNames(ownProp(seg, 'scenarios') ?? ownProp(seg, 'scenes') ?? ownProp(seg, 'byBackdrop'), sceneKeys);
        if (sub) {
          const subMetrics = ownProp(sub, 'metrics');
          if (subMetrics === READ_FAILED) return READ_FAILED;
          const safeId = ownProp(sub, 'id') ?? ownProp(sub, 'segment') ?? shortKey;
          const safeSubBase = typeof safeId === 'string' ? safeId : shortKey;
          const v = objDraw(subMetrics ?? sub, `${path}.${safeSubBase}`);
          if (v) return v;
        }
        const modeText = JSON.stringify(['backdropMode', 'backdrop', 'id', 'segment', 'tag', 'name', 'label'].map((k) => {
          const v = ownProp(seg, k);
          return typeof v === 'string' ? v : '';
        }));
        const matchesMode = modeKey === 'live'
          ? /live|realtime|实时/i.test(modeText) && !/prebake|prebaked|预烘/i.test(modeText)
          : /prebake|prebaked|预烘/i.test(modeText);
        if (matchesMode) {
          const v = objDraw(metricsObj ?? seg, `${path}.metrics`);
          if (v) return v;
        }
      }
      const entry = findInScenarioCollection(ownProp(x, 'scenarios'), sceneKeys) ?? findInScenarioCollection(ownProp(x, 'scenes'), sceneKeys);
      if (entry) {
        const entryMetrics = ownProp(entry, 'metrics');
        if (entryMetrics === READ_FAILED) return READ_FAILED;
        const rawId = ownProp(entry, 'id') ?? ownProp(entry, 'segment') ?? ownProp(entry, 'name') ?? shortKey;
        const safeId = typeof rawId === 'string' ? rawId : shortKey;
        return objDraw(entryMetrics ?? entry, `scenarios.${safeId}`);
      }
      return undefined;
    },
  ];
}

function buildGateDefinitions(t) {
  return [
    {
      gateId: M1_GATE_IDS.coldMountFrameMs,
      kind: 'timing-upper',
      op: '<=',
      limit: t.coldMountFrameMs,
      thresholdLabel: `<= ${t.coldMountFrameMs}`,
      statMode: 'max-only',
      statNames: ['max'],
      candidates: [
        (x) => readPath(x, 'coldMount.frameMs'),
        (x) => readPath(x, 'coldMount.peakFrameMs'),
        (x) => readPath(x, 'coldMount.peak.frameMs'),
        (x) => readPath(x, 'coldMountFrameMs'),
        (x) => readPath(x, 'coldMountPeakFrameMs'),
        (x) => readPath(x, 'peakFrameMs'),
        (x) => readPath(x, 'frameMs'),
        (x) => readPath(x, 'metrics.frameMs'),
      ],
    },
    {
      gateId: M1_GATE_IDS.hudL1KernelStep,
      kind: 'count-exact',
      op: '===',
      limit: t.hudL1.kernelStep,
      thresholdLabel: `=== ${t.hudL1.kernelStep}`,
      integer: true,
      statNames: ['sum'],
      candidates: [
        (r) => readPath(r, 'hudL1.kernelStep'),
        (r) => readPath(r, 'hudL1.kernelSteps'),
        (r) => readPath(r, 'hudL1.kernelStepCalls'),
        (r) => readPath(r, 'hudL1.kernel_step'),
        (r) => readPath(r, 'hudL1.layoutKernelSteps'),
        (r) => readPath(r, 'kernelStep'),
        (r) => readPath(r, 'kernelSteps'),
        (r) => readPath(r, 'kernelStepCalls'),
        (r) => readPath(r, 'layoutKernelSteps'),
        (r) => readPath(r, 'kernel_step'),
        (r) => readPath(r, 'domain.kernelStepCalls'),
        (r) => readPath(r, 'metrics.kernelStepCalls'),
        (r) => readPath(r, 'metrics.layoutKernelSteps'),
      ],
    },
    {
      gateId: M1_GATE_IDS.hudL1MeasureText,
      kind: 'count-exact',
      op: '===',
      limit: t.hudL1.measureText,
      thresholdLabel: `=== ${t.hudL1.measureText}`,
      integer: true,
      statNames: ['sum'],
      candidates: [
        (r) => readPath(r, 'hudL1.measureText'),
        (r) => readPath(r, 'hudL1.measureTextCalls'),
        (r) => readPath(r, 'hudL1.canvasMeasureTextCalls'),
        (r) => readPath(r, 'measureText'),
        (r) => readPath(r, 'measureTextCalls'),
        (r) => readPath(r, 'canvasMeasureTextCalls'),
        (r) => readPath(r, 'domain.canvasMeasureTextCalls'),
        (r) => readPath(r, 'metrics.canvasMeasureTextCalls'),
        (r) => readPath(r, 'metrics.measureTextCalls'),
      ],
    },
    {
      gateId: M1_GATE_IDS.hudL1SlotJsMs,
      kind: 'timing-upper',
      op: '<=',
      limit: t.hudL1.slotJsMs,
      thresholdLabel: `<= ${t.hudL1.slotJsMs}`,
      statMode: 'median-and-max',
      statNames: ['median', 'p50'],
      candidates: [
        (r) => readPath(r, 'hudL1.slotJsMs'),
        (r) => readPath(r, 'hudL1.singleSlotJsMs'),
        (r) => readPath(r, 'hudL1.slotJsMsPerSlot'),
        (r) => readPath(r, 'hudL1.jsMs'),
        (r) => readPath(r, 'hudL1.amortizedJsMs'),
        (r) => readPath(r, 'hudL1.perSlotMs'),
        (r) => readPath(r, 'hudL1SlotJsMs'),
        (r) => readPath(r, 'slotJsMs'),
        (r) => readPath(r, 'singleSlotJsMs'),
        (r) => readPath(r, 'slotUpdateJsMs'),
        (r) => readPath(r, 'l1SlotJsMs'),
      ],
    },
    {
      gateId: M1_GATE_IDS.maxBoxDelta,
      kind: 'non-timing-upper',
      statMode: 'box',
      op: '<=',
      limit: t.box,
      thresholdLabel: `<= ${t.box}`,
      statNames: ['maxBoxDelta', 'max'],
      candidates: [
        (r) => { const b = ownProp(r, 'box'); return isPlainObject(b) || Array.isArray(b) ? b : undefined; },
        (r) => ownProp(r, 'box'),
        (r) => { const b = ownProp(r, 'boxGate'); return isPlainObject(b) ? b : undefined; },
        (r) => { const g = ownProp(r, 'geometry'); return isPlainObject(g) ? g : undefined; },
        (r) => (isPlainObject(r) && (hasOwn(r, 'maxBoxDelta') || hasOwn(r, 'boxDelta')) ? r : undefined),
        (r) => readPath(r, 'maxBoxDelta'),
        (r) => readPath(r, 'boxDelta'),
      ],
    },
    ...['paint', 'blob', 'inkMass', 'ink'].map((metric) => ({
      gateId: M1_GATE_IDS[`vsChrome${metric[0].toUpperCase()}${metric.slice(1)}`],
      kind: metric === 'ink' || metric === 'inkMass' ? 'ink-metric' : 'non-timing-upper',
      inkKey: metric === 'ink' || metric === 'inkMass' ? metric : null,
      op: '<=',
      limit: t.vsChrome?.[metric],
      thresholdLabel: `<=${t.vsChrome?.[metric]}`,
      integer: metric === 'blob',
      statNames: metric === 'inkMass' || metric === 'paint' ? ['max', 'p95', 'mean'] : ['max', 'p95', 'mean'],
      candidates: [
        (r) => readPath(r, `vsChrome.${metric}`),
        (r) => readPath(r, `pixels.vsChrome.${metric}`),
        (r) => readPath(r, `pixel.vsChrome.${metric}`),
        (r) => readPath(r, `chrome.${metric}`),
        (r) => readPath(r, `vsChrome.${metric === 'paint' ? 'paintRatio' : metric}`),
        (r) => (hasOwn(r, metric) && typeof r[metric] === 'number' ? r[metric] : undefined),
        (r) => readPath(r, `metrics.${metric}`),
      ],
    })),
    {
      gateId: M1_GATE_IDS.irVsOldDeltaGt4,
      kind: 'non-timing-exact',
      op: '===',
      limit: t.irVsOld.deltaGt4,
      thresholdLabel: `=== ${t.irVsOld.deltaGt4}`,
      integer: true,
      statNames: ['sum'],
      candidates: [
        (r) => readPath(r, 'irVsOld.deltaGt4'),
        (r) => readPath(r, 'irVsOld.delta>4'),
        (r) => readPath(r, 'irVsOld.diffGt4Pixels'),
        (r) => readPath(r, 'irVsOld.pixelsGt4'),
        (r) => readPath(r, 'irVsOld.excessDiffPixels'),
        (r) => readPath(r, 'internal.irVsOld.deltaGt4'),
        (r) => readPath(r, 'pixels.irVsOld.deltaGt4'),
        (r) => readPath(r, 'deltaGt4'),
      ],
    },
    {
      gateId: M1_GATE_IDS.irVsOldMaxDelta,
      kind: 'non-timing-upper',
      op: '<=',
      limit: t.irVsOld.maxDelta,
      thresholdLabel: `<= ${t.irVsOld.maxDelta}`,
      statNames: ['max'],
      candidates: [
        (r) => readPath(r, 'irVsOld.maxDelta'),
        (r) => readPath(r, 'irVsOld.maxChannelDelta'),
        (r) => readPath(r, 'internal.irVsOld.maxDelta'),
        (r) => readPath(r, 'pixels.irVsOld.maxDelta'),
      ],
    },
    {
      gateId: M1_GATE_IDS.glDrawBattleNoBackdrop,
      kind: 'non-timing-upper',
      op: '<=',
      limit: t.glDraw.battleNoBackdrop,
      thresholdLabel: `<= ${t.glDraw.battleNoBackdrop}`,
      integer: false,
      statNames: ['mean', 'median', 'p50'],
      candidates: (r) => glCandidates(
        r,
        ['battleNoBackdrop', 'battle-no-backdrop', 'noRealtimeBackdrop', 'battle', 'noBackdropBattle'],
        ['glDrawBattleNoBackdrop', 'glBattleNoBackdrop'],
        ['glDraw', 'glDrawLimits', 'gl', 'scenarios', 'scenes'],
      ),
    },
    {
      gateId: M1_GATE_IDS.glDrawBattleTwoBackdrops,
      kind: 'non-timing-upper',
      op: '<=',
      limit: t.glDraw.battleTwoBackdrops,
      thresholdLabel: `<= ${t.glDraw.battleTwoBackdrops}`,
      integer: false,
      statNames: ['mean', 'median', 'p50'],
      candidates: (r) => glCandidates(
        r,
        ['battleTwoBackdrops', 'battle-2-backdrops', 'battle-two-backdrops', 'twoBackdrops', 'battleTwoRealtimeBackdrops', 'battle-2-realtime-backdrop', 'battle2Backdrop'],
        ['glDrawBattleTwoBackdrops', 'glBattleTwoBackdrops'],
        ['glDraw', 'glDrawLimits', 'gl', 'scenarios', 'scenes'],
      ),
    },
    {
      gateId: M1_GATE_IDS.glDrawScrollPrebakedBackdrop,
      kind: 'non-timing-upper',
      op: '<=',
      limit: t.glDraw.scrollPrebakedBackdrop,
      thresholdLabel: `<= ${t.glDraw.scrollPrebakedBackdrop}`,
      integer: false,
      statNames: ['mean', 'median', 'p50'],
      candidates: (r) => glCandidates(
        r,
        ['scrollPrebakedBackdrop', 'scroll-prebaked-backdrop', 'scrollPrebaked', 'scroll-prebake', 'deckScrollPrebaked', 'deck-scroll-prebaked', 'prebakedBackdrop', 'prebakeBackdrop'],
        ['glDrawScrollPrebakedBackdrop', 'glScrollPrebaked'],
        ['glDraw', 'glDrawLimits', 'gl', 'scenarios', 'scenes'],
      ),
    },
    {
      gateId: M1_GATE_IDS.glDrawScrollLiveBackdrop,
      kind: 'non-timing-upper',
      op: '<=',
      limit: t.glDraw.scrollLiveBackdrop,
      thresholdLabel: `<= ${t.glDraw.scrollLiveBackdrop}`,
      integer: false,
      statNames: ['mean', 'median', 'p50'],
      candidates: (r) => glCandidates(
        r,
        ['scrollLiveBackdrop', 'scroll-live-backdrop', 'scrollLive', 'scrollRealtimeBackdrop', 'scroll-realtime-backdrop', 'deckScrollLive', 'deck-scroll-live', 'liveBackdrop', 'realtimeBackdrop'],
        ['glDrawScrollLiveBackdrop', 'glScrollLive'],
        ['glDraw', 'glDrawLimits', 'gl', 'scenarios', 'scenes'],
      ),
    },
    {
      gateId: M1_GATE_IDS.scrollDrawMsLiveBackdrop,
      kind: 'timing-upper',
      op: '<=',
      limit: t.scrollDrawMsMean.liveBackdrop,
      thresholdLabel: `<= ${t.scrollDrawMsMean.liveBackdrop}`,
      statNames: ['mean'],
      candidates: (r) => scrollDrawMsCandidates(r, 'live', '实时 backdrop'),
    },
    {
      gateId: M1_GATE_IDS.scrollDrawMsPrebakedBackdrop,
      kind: 'timing-upper',
      op: '<=',
      limit: t.scrollDrawMsMean.prebakedBackdrop,
      thresholdLabel: `<= ${t.scrollDrawMsMean.prebakedBackdrop}`,
      statNames: ['mean'],
      candidates: (r) => scrollDrawMsCandidates(r, 'prebaked', '预烘 backdrop'),
    },
  ];
}

function explicitNaRequested(report, def, options) {
  if (def.kind !== 'ink-metric') return { allowed: false };
  const capabilitiesRaw = ownProp(report, 'capabilities');
  if (capabilitiesRaw === READ_FAILED) return { allowed: false };
  const capabilities = isPlainObject(capabilitiesRaw) ? capabilitiesRaw : {};
  const textRenderingFalse = ownProp(capabilities, 'textRendering') === false;
  if (!textRenderingFalse) return { allowed: false };

  const inkKey = def.inkKey;
  const reportTextMode = ownProp(report, 'textMode');
  const explicitTextMode = reportTextMode === 'disabled'
    || ownProp(reportTextMode, inkKey) === 'disabled'
    || ownProp(options, 'textMode') === 'disabled';
  const sceneIsVectorOnly = ownProp(report, 'sceneKind') === 'vector-only'
    || ownProp(report, 'sceneType') === 'vector-only'
    || ownProp(report, 'pureVector') === true
    || ownProp(report, 'hasText') === false
    || ownProp(report, 'vectorOnly') === true
    || ownProp(capabilities, 'sceneHasText') === false;

  const reportVsChrome = ownProp(report, 'vsChrome');
  const reportNotApplicable = ownProp(report, 'notApplicable');
  const optNotApplicable = ownProp(options, 'notApplicable');
  const fieldExplicitNa = ownProp(report, inkKey) === 'notApplicable'
    || ownProp(report, inkKey) === 'N/A'
    || ownProp(reportVsChrome, inkKey) === 'notApplicable'
    || ownProp(reportVsChrome, inkKey) === 'N/A'
    || ownProp(report, inkKey + 'Applicable') === false
    || ownProp(reportVsChrome, inkKey + 'Applicable') === false
    || ownProp(reportNotApplicable, inkKey) === true
    || (safeIsArray(reportNotApplicable) && safeArrayIncludes(reportNotApplicable, inkKey))
    || ownProp(optNotApplicable, inkKey) === true;

  const basisOk = explicitTextMode || sceneIsVectorOnly || fieldExplicitNa;
  if (basisOk) {
    return {
      allowed: true,
      basis: explicitTextMode
        ? 'textMode="disabled" 且 capabilities.textRendering=false'
        : (sceneIsVectorOnly
          ? '纯矢量无文本场景且 capabilities.textRendering=false'
          : '显式声明 notApplicable 且 capabilities.textRendering=false'),
    };
  }
  return { allowed: false };
}

function toTriBool(value) {
  if (value === true) return true;
  if (value === false) return false;
  return null;
}

function buildWindowEvidence(windowInfo) {
  return {
    source: windowInfo.source,
    windowValid: windowInfo.windowValid,
    exclusiveWindow: windowInfo.exclusiveWindow,
    verifiedWindowValid: windowInfo.verifiedWindowValid,
    verifiedExclusiveWindow: windowInfo.verifiedExclusiveWindow,
    selfDeclaredWindowValid: windowInfo.selfDeclaredWindowValid,
    selfDeclaredExclusiveWindow: windowInfo.selfDeclaredExclusiveWindow,
    failedChecks: windowInfo.failedChecks.slice(),
    conflict: windowInfo.conflict === true,
    message: windowInfo.detailMessage,
  };
}

/**
 * 解析计时门窗口上下文：
 * - 有 outerMeta（report.outerMeta 或 options.outerMeta）时，必须用 evaluateCleanWindow 现场复核原始证据，
 *   再与自报 windowValid / exclusiveWindow 取 AND（绝不轻信自报 true，也绝不把自报 false 洗成 true）。
 * - options.windowPolicy 仅经 evaluateCleanWindow 内部只准收紧的 resolvePolicy 生效，默认即官方策略。
 * - options.requireExclusiveWindow === false 从不放宽计时门的独占窗硬条件。
 */
function resolveWindowContext(report, options) {
  const reportMeta = ownProp(report, 'outerMeta');
  const optMeta = ownProp(options, 'outerMeta');
  const reportWin = ownProp(report, 'windowValid');
  const reportExcl = ownProp(report, 'exclusiveWindow');
  const hasReportMeta = reportMeta !== undefined;
  const hasOptMeta = optMeta !== undefined;
  const reportWinUnreadable = reportWin === READ_FAILED;
  const reportExclUnreadable = reportExcl === READ_FAILED;
  const metaUnreadable = reportMeta === READ_FAILED || optMeta === READ_FAILED;

  if (!hasReportMeta && !hasOptMeta) {
    const windowValid = reportWin === true;
    const exclusiveWindow = reportExcl === true;
    const badParts = [];
    if (!windowValid) badParts.push('windowValid !== true');
    if (!exclusiveWindow) badParts.push('未声明 exclusiveWindow=true');
    const detailMessage = badParts.length > 0
      ? `${badParts.join('；')}（证据来源：self-declared 纯自报，未提供 outerMeta 原始证据）`
      : 'windowValid=true 且 exclusiveWindow=true（证据来源：self-declared 纯自报，未提供 outerMeta 原始证据）';
    const winInfo = {
      windowValid,
      exclusiveWindow,
      source: 'self-declared',
      verifiedWindowValid: null,
      verifiedExclusiveWindow: null,
      selfDeclaredWindowValid: toTriBool(reportWin),
      selfDeclaredExclusiveWindow: toTriBool(reportExcl),
      failedChecks: [],
      conflict: false,
      detailMessage,
    };
    winInfo.evidence = buildWindowEvidence(winInfo);
    return winInfo;
  }

  const metaInputs = [];
  if (hasOptMeta) metaInputs.push({ origin: 'options.outerMeta', meta: optMeta });
  if (hasReportMeta && !(hasOptMeta && optMeta === reportMeta)) {
    metaInputs.push({ origin: 'report.outerMeta', meta: reportMeta });
  }

  const reportBaseline = ownProp(report, 'baselineProbes');
  const baselinePart = reportBaseline !== undefined ? { baselineProbes: reportBaseline } : {};
  const winPolicy = ownProp(options, 'windowPolicy');
  if (metaUnreadable || reportWinUnreadable || reportExclUnreadable) {
    const which = [
      metaUnreadable ? 'outerMeta' : null,
      reportWinUnreadable ? 'report.windowValid' : null,
      reportExclUnreadable ? 'report.exclusiveWindow' : null,
    ].filter(Boolean).join(', ');
    const winInfo = {
      windowValid: false,
      exclusiveWindow: false,
      source: 'outerMeta-verified',
      verifiedWindowValid: false,
      verifiedExclusiveWindow: false,
      selfDeclaredWindowValid: reportWinUnreadable ? null : toTriBool(reportWin),
      selfDeclaredExclusiveWindow: reportExclUnreadable ? null : toTriBool(reportExcl),
      failedChecks: [],
      conflict: false,
      detailMessage: `${which} 无法读取（getter 抛错，outerMeta 复核失败关闭）`,
    };
    winInfo.evidence = buildWindowEvidence(winInfo);
    return winInfo;
  }

  const verifiedList = metaInputs.map(({ origin, meta }) => {
    const plain = isPlainObject(meta);
    const res = evaluateCleanWindow(
      { outerMeta: plain ? meta : {}, ...baselinePart },
      { policy: winPolicy },
    );
    return { origin, meta: plain ? meta : {}, plainObject: plain, res };
  });

  const verifiedWindowValid = verifiedList.every((v) => v.res.windowValid === true);
  const verifiedExclusiveWindow = verifiedList.every((v) => v.res.exclusiveWindow === true);
  const failedChecks = [];
  for (const v of verifiedList) {
    for (const key of v.res.failedChecks) {
      if (!failedChecks.includes(key)) failedChecks.push(key);
    }
  }

  const metaSelfWinFalse = verifiedList.some((v) => v.plainObject && ownProp(v.meta, 'windowValid') === false);
  const metaSelfWinTrue = verifiedList.some((v) => v.plainObject && ownProp(v.meta, 'windowValid') === true);
  const metaSelfExclFalse = verifiedList.some((v) => v.plainObject && ownProp(v.meta, 'exclusiveWindow') === false);
  const metaSelfWinInvalid = verifiedList.some((v) => {
    if (!v.plainObject || !hasOwn(v.meta, 'windowValid')) return false;
    const val = ownProp(v.meta, 'windowValid');
    return val !== true && val !== false;
  });
  const metaSelfExclInvalid = verifiedList.some((v) => {
    if (!v.plainObject || !hasOwn(v.meta, 'exclusiveWindow')) return false;
    const val = ownProp(v.meta, 'exclusiveWindow');
    return val !== true && val !== false;
  });
  const reportWinInvalid = reportWin !== undefined && reportWin !== true && reportWin !== false;
  const reportExclInvalid = reportExcl !== undefined && reportExcl !== true && reportExcl !== false;

  const windowValid = verifiedWindowValid && reportWin !== false && !reportWinInvalid && !metaSelfWinFalse && !metaSelfWinInvalid;
  const exclusiveWindow = verifiedExclusiveWindow && reportExcl !== false && !reportExclInvalid && !metaSelfExclFalse && !metaSelfExclInvalid;

  const conflictReport = reportWin === true && !verifiedWindowValid;
  const conflictMeta = metaSelfWinTrue && !verifiedWindowValid;
  const conflict = conflictReport || conflictMeta || (reportWin === true && !windowValid);

  const parts = [];
  if (conflictReport) {
    parts.push(`report.windowValid=true 与 outerMeta 实测失败项冲突（failedChecks=${failedChecks.join(', ') || 'unknown'}）`);
  } else if (!verifiedWindowValid) {
    const nonObjOrigins = verifiedList.filter((v) => !v.plainObject).map((v) => v.origin);
    const nonObjNote = nonObjOrigins.length > 0 ? `（非对象 outerMeta：${nonObjOrigins.join(', ')}）` : '';
    parts.push(`outerMeta 实测复核 windowValid=false${nonObjNote}（failedChecks=${failedChecks.join(', ') || 'unknown'}）`);
  }
  if (conflictMeta && !conflictReport) {
    parts.push('meta.windowValid=true 与 outerMeta 实测失败项冲突');
  }
  if (reportWin === false && verifiedWindowValid) {
    parts.push('report.windowValid=false 自报更保守');
  } else if (metaSelfWinFalse && verifiedWindowValid) {
    parts.push('outerMeta.windowValid=false 自报更保守');
  }
  if ((reportWinInvalid || metaSelfWinInvalid) && verifiedWindowValid) {
    parts.push('自报 windowValid 不是布尔真值（1/"true"/{}/[] 等异形值），拒绝采信为 true');
  }
  if (!exclusiveWindow && verifiedWindowValid) {
    const invalidNote = reportExclInvalid ? '（report.exclusiveWindow 异形自报拒绝采信）' : '';
    parts.push(`独占锁证据未同时满足${invalidNote}：report.exclusiveWindow=${toSafeString(reportExcl)}，outerMeta 实测 exclusiveWindow=${verifiedExclusiveWindow}`);
  }
  if (parts.length === 0) {
    parts.push('outerMeta 实测复核与自报窗口证据一致（windowValid=true，exclusiveWindow=true）');
  }
  const detailMessage = parts.join('；');

  const winInfo = {
    windowValid,
    exclusiveWindow,
    source: 'outerMeta-verified',
    verifiedWindowValid,
    verifiedExclusiveWindow,
    selfDeclaredWindowValid: toTriBool(reportWin),
    selfDeclaredExclusiveWindow: toTriBool(reportExcl),
    failedChecks,
    conflict,
    detailMessage,
  };
  winInfo.evidence = buildWindowEvidence(winInfo);
  return winInfo;
}

function evaluateSingleGate(def, report, t, options, windowInfo) {
  const label = GATE_LABELS[def.gateId] || def.gateId;
  const threshold = def.limit;
  const base = {
    gateId: def.gateId,
    label,
    measured: null,
    threshold,
    sourcePath: null,
  };

  const na = explicitNaRequested(report, def, options);
  if (na.allowed) {
    return {
      ...base,
      status: 'notApplicable',
      reason: 'notApplicable',
      detail: na.basis,
      message: `不适用：${na.basis}`,
    };
  }

  const isTimingGate = def.kind === 'timing-upper';
  if (isTimingGate) {
    const wOk = windowInfo.windowValid === true && windowInfo.exclusiveWindow === true;
    if (!wOk) {
      return {
        ...base,
        status: 'not-measured',
        reason: 'unverified-window',
        message: `性能计时门未在有效独占窗内验证：${windowInfo.detailMessage}`,
        windowEvidence: windowInfo.evidence,
      };
    }
  }

  const candidateGetters = typeof def.candidates === 'function'
    ? def.candidates(report)
    : def.candidates;
  const found = resolveCandidates(report, safeIsArray(candidateGetters) ? candidateGetters : []);
  base.sourcePath = found.sourcePath || null;

  if (found.unreadable) {
    return {
      ...base,
      status: 'fail',
      measured: null,
      reason: 'invalid-samples',
      message: `${label} 不满足：指标无法读取（getter 抛错，拒绝采信其他候选的标量值）`,
    };
  }
  if (found.value === READ_FAILED) {
    return {
      ...base,
      status: 'fail',
      measured: null,
      reason: 'invalid-samples',
      message: `${label} 不满足：指标无法读取（getter 抛错，拒绝采信）`,
    };
  }

  if (!found.found || found.value === undefined || found.value === null || found.value === 'notApplicable' || found.value === 'N/A') {
    return {
      ...base,
      status: 'fail',
      measured: found.value === undefined ? null : found.value,
      reason: 'missing',
      message: `missing：缺少指标 ${label}（${def.gateId}）`,
    };
  }

  const extracted = extractForDefinition(found.value, def);
  if (extracted.problem) {
    return {
      ...base,
      status: 'fail',
      measured: extracted.measured,
      reason: extracted.problemReason || 'invalid-samples',
      message: `${label} 不满足：${extracted.problem}`,
    };
  }
  if (extracted.missingReason) {
    return {
      ...base,
      status: 'fail',
      measured: extracted.measured,
      reason: 'missing',
      message: `missing：${label} ${extracted.missingReason}`,
    };
  }

  const valuesToCheck = Array.isArray(extracted.values) ? extracted.values : [];
  if (valuesToCheck.length === 0) {
    return {
      ...base,
      status: 'fail',
      measured: null,
      reason: 'missing',
      message: `missing：${label} 提取数值集为空（空样本/空值集拒绝放行）`,
    };
  }
  for (const v of valuesToCheck) {
    if (!isFiniteNumber(v)) {
      return {
        ...base,
        status: 'fail',
        measured: typeof v === 'number' || typeof v === 'string' ? v : null,
        reason: v === undefined || v === null ? 'missing' : 'invalid-value',
        message: `${label} 不是有限数值（收到 ${formatValue(v)}，typeof=${typeof v}）`,
      };
    }
    if (v < 0) {
      return {
        ...base,
        status: 'fail',
        measured: v,
        reason: 'negative-value',
        message: `${label} 不能为负数（实测 ${v}）`,
      };
    }
    if (def.integer && !Number.isInteger(v)) {
      return {
        ...base,
        status: 'fail',
        measured: v,
        reason: 'not-integer',
        message: `${label} 必须为整数计数（实测 ${v}）`,
      };
    }
  }

  if (def.op === '<=') {
    const failedVal = valuesToCheck.find((v) => !(v <= threshold));
    const pass = failedVal === undefined;
    const detailText = def.statMode === 'median-and-max' && valuesToCheck.length === 2
      ? `median=${valuesToCheck[0]}, max=${valuesToCheck[1]}`
      : `${valuesToCheck[0]}`;
    return {
      ...base,
      measured: extracted.measured,
      status: pass ? 'pass' : 'fail',
      reason: pass ? 'ok' : 'threshold-exceeded',
      message: pass
        ? `${label} (${detailText}) 满足 <= ${threshold}`
        : `${label} (${detailText}) 超出阈值 <= ${threshold}`,
    };
  }

  const failedEq = valuesToCheck.find((v) => !(v === threshold));
  const passEq = failedEq === undefined;
  return {
    ...base,
    measured: valuesToCheck[0],
    status: passEq ? 'pass' : 'fail',
    reason: passEq ? 'ok' : 'nonzero-count',
    message: passEq
      ? `${label} = ${valuesToCheck[0]}，满足 === ${threshold}`
      : `${label} = ${failedEq}，要求严格等于 ${threshold}`,
  };
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function firstFiniteIn(obj, keys) {
  if (!isPlainObject(obj)) return undefined;
  for (const k of keys) {
    if (!hasOwn(obj, k)) continue;
    const v = safeGet(obj, k);
    if (v === READ_FAILED) return READ_FAILED;
    if (v !== undefined) return v;
  }
  return undefined;
}

function thresholdRaw(label, raw, official, warnings) {
  if (raw === READ_FAILED) {
    warnings.push(`阈值覆盖 ${label} 无法读取（getter 抛错），已忽略并使用官方值 ${official}`);
    return undefined;
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    warnings.push(`阈值覆盖 ${label}=${toSafeString(raw)} 非非负有限数值，已忽略并使用官方值 ${official}`);
    return undefined;
  }
  return raw;
}

function resolveStrictThresholds(userThresholds) {
  const warnings = [];
  if (userThresholds === undefined || userThresholds === null) {
    return { thresholds: M1_THRESHOLDS, warnings };
  }
  if (!isPlainObject(userThresholds)) {
    warnings.push(`options.thresholds 非对象（${typeof userThresholds}），已忽略并锁定官方 M1_THRESHOLDS`);
    return { thresholds: M1_THRESHOLDS, warnings };
  }

  const tryStrict = (label, rawInput, official, direction) => {
    const raw = thresholdRaw(label, rawInput, official, warnings);
    if (raw === undefined) return official;
    const isStricter = direction === 'upper' ? raw <= official : raw >= official;
    if (!isStricter) {
      warnings.push(`阈值覆盖 ${label}=${raw} 比官方硬门 ${official} 更宽松（禁止放宽），已忽略并保持官方值 ${official}`);
      return official;
    }
    if (raw < official || (direction === 'lower' && raw > official)) {
      warnings.push(`阈值 ${label} 采用更严格覆盖值 ${raw}（官方硬门为 ${official}）`);
    }
    return raw;
  };

  const ut = userThresholds;
  const coldFrame = firstFiniteIn(ut, ['coldMountFrameMs', 'frameMs']);
  const utHud = ownProp(ut, 'hudL1');
  const slotJs = firstFiniteIn(ut, ['slotJsMs']) ?? firstFiniteIn(utHud, ['slotJsMs']);
  const box = firstFiniteIn(ut, ['box', 'maxBoxDelta', 'maxBoxDeltaPx']);

  const copyOwnSafe = (target, src) => {
    if (!isPlainObject(src)) return target;
    let keys;
    try {
      keys = Object.keys(src);
    } catch {
      return target;
    }
    for (const k of keys) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      const v = safeGet(src, k);
      target[k] = v === READ_FAILED ? READ_FAILED : v;
    }
    return target;
  };

  const hudSrc = isPlainObject(utHud) ? utHud : {};
  const utPixels = ownProp(ut, 'pixels');
  const vsSrc = copyOwnSafe({}, ownProp(ut, 'vsChrome'));
  copyOwnSafe(vsSrc, isPlainObject(utPixels) ? ownProp(utPixels, 'vsChrome') : undefined);
  const utIr = ownProp(ut, 'irVsOld');
  const irSrc = isPlainObject(utIr) ? utIr : {};
  const utGl = ownProp(ut, 'glDraw');
  const utGlLimits = ownProp(ut, 'glDrawLimits');
  const glSrc = isPlainObject(utGl) ? utGl : (isPlainObject(utGlLimits) ? utGlLimits : {});
  const utScMean = ownProp(ut, 'scrollDrawMsMean');
  const utSc = ownProp(ut, 'scrollDrawMs');
  const scSrc = isPlainObject(utScMean) ? utScMean : (isPlainObject(utSc) ? utSc : {});

  const frameMsVal = tryStrict('coldMountFrameMs/frameMs', coldFrame, 20, 'upper');
  const slotJsVal = tryStrict('hudL1.slotJsMs', slotJs, 0.05, 'upper');
  const boxVal = tryStrict('box/maxBoxDelta', box, 0.5, 'upper');
  const kernelStepVal = tryStrict('hudL1.kernelStep', firstFiniteIn(hudSrc, ['kernelStep', 'kernelSteps']), 0, 'upper');
  const measureTextVal = tryStrict('hudL1.measureText', firstFiniteIn(hudSrc, ['measureText', 'measureTextCalls']), 0, 'upper');

  const paintRaw = firstFiniteIn(vsSrc, ['paint', 'paintMax']);
  const blobRaw = firstFiniteIn(vsSrc, ['blob', 'blobMax']);
  const inkMassRaw = firstFiniteIn(vsSrc, ['inkMass', 'inkMassMax']);
  const inkRaw = firstFiniteIn(vsSrc, ['ink', 'inkMax']);
  const paintVal = tryStrict('vsChrome.paint/paintMax', paintRaw === READ_FAILED ? READ_FAILED : (paintRaw ?? ownProp(ut, 'paintMax')), 0.005, 'upper');
  const blobVal = tryStrict('vsChrome.blob/blobMax', blobRaw === READ_FAILED ? READ_FAILED : (blobRaw ?? ownProp(ut, 'blobMax')), 16, 'upper');
  const inkMassVal = tryStrict('vsChrome.inkMass/inkMassMax', inkMassRaw === READ_FAILED ? READ_FAILED : (inkMassRaw ?? ownProp(ut, 'inkMassMax')), 0.15, 'upper');
  const inkVal = tryStrict('vsChrome.ink/inkMax', inkRaw === READ_FAILED ? READ_FAILED : (inkRaw ?? ownProp(ut, 'inkMax')), 0.5, 'upper');

  const deltaGt4Val = tryStrict('irVsOld.deltaGt4', firstFiniteIn(irSrc, ['deltaGt4', 'delta>4']), 0, 'upper');
  const maxDeltaVal = tryStrict('irVsOld.maxDelta', firstFiniteIn(irSrc, ['maxDelta']), 2, 'upper');

  const gl1 = tryStrict('glDraw.battleNoBackdrop', firstFiniteIn(glSrc, ['battleNoBackdrop', 'battle-no-backdrop']), 40, 'upper');
  const gl2 = tryStrict('glDraw.battleTwoBackdrops', firstFiniteIn(glSrc, ['battleTwoBackdrops', 'battle-two-backdrops']), 120, 'upper');
  const gl3 = tryStrict('glDraw.scrollPrebakedBackdrop', firstFiniteIn(glSrc, ['scrollPrebakedBackdrop', 'scroll-prebaked-backdrop']), 45, 'upper');
  const gl4 = tryStrict('glDraw.scrollLiveBackdrop', firstFiniteIn(glSrc, ['scrollLiveBackdrop', 'scroll-live-backdrop']), 100, 'upper');

  const scLive = tryStrict('scrollDrawMsMean.liveBackdrop', firstFiniteIn(scSrc, ['liveBackdrop', 'live']), 2.2, 'upper');
  const scPre = tryStrict('scrollDrawMsMean.prebakedBackdrop', firstFiniteIn(scSrc, ['prebakedBackdrop', 'prebaked']), 1.0, 'upper');

  const t = deepFreeze({
    frameMs: frameMsVal,
    coldMountFrameMs: frameMsVal,
    slotJsMs: slotJsVal,
    box: boxVal,
    maxBoxDelta: boxVal,
    paintMax: paintVal,
    blobMax: blobVal,
    inkMassMax: inkMassVal,
    inkMax: inkVal,
    hudL1: {
      kernelStep: kernelStepVal,
      measureText: measureTextVal,
      slotJsMs: slotJsVal,
    },
    vsChrome: {
      paint: paintVal,
      blob: blobVal,
      inkMass: inkMassVal,
      ink: inkVal,
      paintMax: paintVal,
      blobMax: blobVal,
      inkMassMax: inkMassVal,
      inkMax: inkVal,
    },
    irVsOld: {
      deltaGt4: deltaGt4Val,
      maxDelta: maxDeltaVal,
    },
    glDraw: {
      battleNoBackdrop: gl1,
      battleTwoBackdrops: gl2,
      scrollPrebakedBackdrop: gl3,
      scrollLiveBackdrop: gl4,
    },
    glDrawLimits: {
      battleNoBackdrop: gl1,
      battleTwoBackdrops: gl2,
      scrollPrebakedBackdrop: gl3,
      scrollLiveBackdrop: gl4,
    },
    scrollDrawMsMean: {
      liveBackdrop: scLive,
      prebakedBackdrop: scPre,
    },
    scrollDrawMs: {
      liveBackdrop: scLive,
      prebakedBackdrop: scPre,
    },
  });
  return { thresholds: t, warnings };
}

function firstDefinedNumber(list) {
  for (const v of list) {
    if (v === READ_FAILED) continue;
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (isStatsLike(v)) {
      for (const k of ['median', 'p50', 'mean', 'max']) {
        if (!hasOwn(v, k)) continue;
        const sv = safeGet(v, k);
        if (typeof sv === 'number' && Number.isFinite(sv)) return sv;
      }
    }
  }
  return null;
}

function renderSafeGet(obj, key) {
  const v = safeGet(obj, key);
  return v === READ_FAILED ? undefined : v;
}

function snapshotGateArray(arr) {
  if (!safeIsArray(arr)) return [];
  const len = safeArrayLength(arr);
  if (len < 0) return [];
  const out = [];
  for (let i = 0; i < len; i += 1) out.push(safeGet(arr, i));
  return out;
}

export function renderSummaryMarkdown(report, gates, summary) {
  const r = isPlainObject(report) ? report : {};
  const gatesRaw = safeIsArray(gates) ? gates : ownProp(r, 'gates');
  const resolvedGates = snapshotGateArray(gatesRaw);
  const reportedSummaryRaw = ownProp(r, 'summary');
  const reportedSummary = isPlainObject(reportedSummaryRaw) ? reportedSummaryRaw : null;
  const resolvedSummary = isPlainObject(summary) ? summary : (reportedSummary ?? r);
  const lines = [];
  const milestoneRaw = ownProp(r, 'milestone');
  const milestone = milestoneRaw === READ_FAILED || milestoneRaw === undefined || milestoneRaw === null || milestoneRaw === '' ? 'M1' : milestoneRaw;
  lines.push(`## ${toSafeString(milestone)} 运行指标与硬门裁决汇总`);
  lines.push('');
  lines.push(`- 总体结论：**${renderSafeGet(resolvedSummary, 'overallPass') ? 'PASS（通过）' : 'FAIL / 未达标'}**`);
  if (renderSafeGet(resolvedSummary, 'partial')) {
    lines.push(`- 评估范围：**子集评估（partial=true，scope='subset'）**，overallPass 恒为 false；所选子集门结论 gateSubsetPass=${toSafeString(renderSafeGet(resolvedSummary, 'gateSubsetPass'))}`);
  }
  lines.push(`- 门统计：共 ${resolvedGates.length} 项，pass=${toSafeString(renderSafeGet(resolvedSummary, 'passedCount'))}，fail=${toSafeString(renderSafeGet(resolvedSummary, 'failedCount'))}，not-measured=${toSafeString(renderSafeGet(resolvedSummary, 'notMeasuredCount'))}，notApplicable=${toSafeString(renderSafeGet(resolvedSummary, 'notApplicableCount'))}（其中 missing=${toSafeString(renderSafeGet(resolvedSummary, 'missingCount'))}）`);
  lines.push(`- 窗口状态：windowValid=${toSafeString(renderSafeGet(resolvedSummary, 'windowValid'))}，exclusiveWindow=${toSafeString(renderSafeGet(resolvedSummary, 'exclusiveWindow'))}，windowEvidenceSource=${toSafeString(renderSafeGet(resolvedSummary, 'windowEvidenceSource'))}`);
  lines.push('');
  lines.push('| 序号 | 门 ID | 检查项 | 阈值 | 实测值 | 状态 | 原因说明 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  resolvedGates.forEach((g, idx) => {
    if (g === READ_FAILED || !isPlainObject(g)) {
      lines.push(`| ${idx + 1} | \`[unreadable]\` |  |  | — |  |  |`);
      return;
    }
    const gateId = renderSafeGet(g, 'gateId');
    const labelText = renderSafeGet(g, 'label') || gateId;
    const measuredRaw = renderSafeGet(g, 'measured');
    const measuredText = (measuredRaw === null || measuredRaw === undefined
      ? '—'
      : formatValue(measuredRaw)).replace(/\|/g, '\\|');
    const reasonText = renderSafeGet(g, 'reason');
    const messageText = renderSafeGet(g, 'message');
    const msg = toSafeString(messageText || reasonText || '').replace(/\|/g, '\\|');
    lines.push(`| ${idx + 1} | \`${toSafeString(gateId)}\` | ${toSafeString(labelText)} | ${toSafeString(renderSafeGet(g, 'threshold'))} | ${measuredText} | ${toSafeString(renderSafeGet(g, 'status'))} | ${msg} |`);
  });
  lines.push('');
  return lines.join('\n');
}

/**
 * 评估 M1 硬门。
 *
 * @param {object} report 测量 JSON（纯数据）
 * @param {{ thresholds?: object, only?: string[], include?: string[], exclude?: string[], notApplicable?: object, textMode?: string, requireExclusiveWindow?: boolean, outerMeta?: object, windowPolicy?: object }} [options]
 */
export function evaluateM1Gates(report, options = {}) {
  const r = isPlainObject(report) ? report : {};
  const opts = isPlainObject(options) ? options : {};
  const thresholdsRaw = ownProp(opts, 'thresholds');
  const { thresholds: t, warnings } = resolveStrictThresholds(thresholdsRaw === READ_FAILED ? null : thresholdsRaw);
  if (ownProp(opts, 'requireExclusiveWindow') === false) {
    warnings.push('options.requireExclusiveWindow=false 已忽略：性能计时硬门始终要求 windowValid=true 且 exclusiveWindow=true，存在 outerMeta 时亦不绕过实测独占锁证据');
  }

  const definitions = buildGateDefinitions(t);
  const onlyRaw = ownProp(opts, 'only');
  const includeRaw = ownProp(opts, 'include');
  const excludeRaw = ownProp(opts, 'exclude');
  const hasFilterOption = onlyRaw !== undefined || includeRaw !== undefined || excludeRaw !== undefined;
  const toFilterSet = (raw) => {
    if (!safeIsArray(raw)) return null;
    const len = safeArrayLength(raw);
    if (len <= 0) return null;
    const set = new Set();
    for (let i = 0; i < len; i += 1) {
      const token = safeGet(raw, i);
      set.add(token === READ_FAILED ? '[unreadable-filter-token]' : token);
    }
    return set.size > 0 ? set : null;
  };
  const only = toFilterSet(onlyRaw);
  const include = toFilterSet(includeRaw);
  const exclude = toFilterSet(excludeRaw);

  const canonicalIds = new Set(definitions.map((d) => d.gateId));
  const aliasByGateId = new Map();
  for (const key of Object.keys(M1_GATE_IDS)) aliasByGateId.set(M1_GATE_IDS[key], key);
  const matchGateFilter = (gateId, token) => {
    if (token === gateId) return true;
    return aliasByGateId.get(gateId) === token;
  };

  const selectedDefs = definitions.filter((d) => {
    const matchesAny = (set) => {
      if (!set) return false;
      for (const token of set) if (matchGateFilter(d.gateId, token)) return true;
      return false;
    };
    if (only && !matchesAny(only)) return false;
    if (include && !matchesAny(include)) return false;
    if (exclude && matchesAny(exclude)) return false;
    return true;
  });

  const omittedGateIds = definitions.map((d) => d.gateId).filter((id) => !selectedDefs.some((s) => s.gateId === id));
  const partial = selectedDefs.length !== definitions.length;
  if (partial || (hasFilterOption && !partial)) {
    if (partial) {
      warnings.push(`门子集评估（partial=true，删减门=${omittedGateIds.join(', ')}）：overallPass 恒为 false，子集结论见 gateSubsetPass`);
    } else {
      warnings.push('传入了 only/include/exclude 过滤选项但未删减任何门（partial=false），按完整 M1 硬门集评估');
    }
  }

  for (const set of [only, include, exclude]) {
    if (!set) continue;
    for (const token of set) {
      const isKnown = typeof token === 'string' && (canonicalIds.has(token) || hasOwn(M1_GATE_IDS, token));
      if (!isKnown) warnings.push(`未知门过滤标识 ${toSafeString(token)}（已忽略）`);
    }
  }

  const windowInfo = resolveWindowContext(r, opts);
  const gates = selectedDefs.map((def) => evaluateSingleGate(def, r, t, opts, windowInfo));

  let passedCount = 0;
  let failedCount = 0;
  let missingCount = 0;
  let notApplicableCount = 0;
  let notMeasuredCount = 0;
  for (const g of gates) {
    if (g.status === 'pass') passedCount += 1;
    else if (g.status === 'fail') {
      failedCount += 1;
      if (g.reason === 'missing') missingCount += 1;
    } else if (g.status === 'notApplicable') notApplicableCount += 1;
    else if (g.status === 'not-measured') notMeasuredCount += 1;
  }

  const applicableCount = passedCount + failedCount + notMeasuredCount;
  const subsetPass = gates.length > 0
    && applicableCount > 0
    && passedCount === applicableCount
    && failedCount === 0
    && notMeasuredCount === 0
    && missingCount === 0;
  const overallPass = !partial && subsetPass;
  const gateSubsetPass = partial ? subsetPass : overallPass;

  const summary = {
    overallPass,
    allPass: overallPass,
    pass: overallPass,
    gateSubsetPass,
    partial,
    scope: partial ? 'subset' : 'full',
    omittedGateIds,
    passedCount,
    failedCount,
    missingCount,
    notApplicableCount,
    notMeasuredCount,
    applicableCount,
    totalCount: gates.length,
    windowValid: windowInfo.windowValid,
    exclusiveWindow: windowInfo.exclusiveWindow,
    windowEvidenceSource: windowInfo.source,
    windowEvidence: windowInfo.evidence,
    summaryMarkdown: '',
  };
  summary.summaryMarkdown = renderSummaryMarkdown(r, gates, summary);

  const disclosure = {
    rowT: firstDefinedNumber([ownProp(r, 'rowT'), readPath(r, 'coldMount.rowT'), readPath(r, 'coldMount.rowTMs'), readPath(r, 'metrics.rowT')]),
    wallToSettled: firstDefinedNumber([ownProp(r, 'wallToSettled'), readPath(r, 'coldMount.wallToSettled'), readPath(r, 'metrics.wallToSettled')]),
    syncMs: firstDefinedNumber([ownProp(r, 'syncMs'), readPath(r, 'coldMount.syncMs'), readPath(r, 'metrics.syncMs')]),
    gpuMs: firstDefinedNumber([ownProp(r, 'gpuMs'), readPath(r, 'scroll.gpuMs'), readPath(r, 'metrics.gpuMs')]),
    frameIntervalP95: firstDefinedNumber([ownProp(r, 'frameIntervalP95'), readPath(r, 'scroll.frameIntervalP95'), readPath(r, 'metrics.frameIntervalP95')]),
  };

  return {
    ...summary,
    gates,
    results: gates,
    thresholds: t,
    warnings,
    summary,
    disclosure,
  };
}
