/**
 * audit 自有严格门禁判定（docs/06 §2/§4/§5/§6，修掉旧 perf-cases 的假绿缺陷）。
 *
 * 核心原则：失败关闭（fail-closed）。
 * - null / undefined / NaN / ±Infinity / 负值 / 未知指标 / 未知 op / 无效或不可达阈值 /
 *   样本数不足 / 0 匹配样本 / 未确认预算 → 明确 FAIL，绝不静默 PASS。
 * - 渲染负例（fake-noop / fake-render-break）必须有真实 evidence：
 *   fake-noop 必须被 engagement 拒绝；fake-render-break 必须被 excessMaxBoxDelta > 0.5px
 *   或像素差判 suspect，否则判负例失效。
 * - 样本有效性：native 样本不足（≥ max(8, ceil(pairs/2))）或未配对 → valid=false。
 */

export const RENDER_BOX_TOLERANCE_PX = 0.5;
export const INTERNAL_MAX_DELTA = 2;
export const INTERNAL_MAX_EXCESS_DIFF_PIXELS = 0;
export const NATIVE_MIN_SAMPLES = 8;
export const NATIVE_MIN_PAIR_FRACTION = 0.5;
export const DEFAULT_TRAVEL_RATIO_MIN = 0.9;
export const DEFAULT_TRAVEL_RATIO_MAX = 1.11;

export const VS_CHROME_THRESHOLDS = Object.freeze({
  paint: 0.005,
  blob: 16,
  inkMass: 0.15,
  ink: 0.5,
});

const VALID_OPS = new Set(['<=', '<', '>=', '>', '==', '===', '!=', '!==']);
const UPPER_OPS = new Set(['<=', '<']);
const LOWER_OPS = new Set(['>=', '>']);

const STAT_KEYS = new Set([
  'mean', 'p50', 'p95', 'p99', 'min', 'max', 'sum',
  'count', 'validCount', 'nullCount', 'nonFiniteCount', 'invalidCount',
]);
const STAT_ALIASES = {
  avg: 'mean',
  median: 'p50',
  q50: 'p50',
  q95: 'p95',
  q99: 'p99',
  maximum: 'max',
  minimum: 'min',
};

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegativeFinite(value) {
  return isFiniteNumber(value) && value >= 0;
}

function compareValue(value, op, limit) {
  switch (op) {
    case '<=': return value <= limit;
    case '<': return value < limit;
    case '>=': return value >= limit;
    case '>': return value > limit;
    case '==': return value == limit; // eslint-disable-line eqeqeq
    case '===': return value === limit;
    case '!=': return value != limit; // eslint-disable-line eqeqeq
    case '!==': return value !== limit;
    default: return null;
  }
}

// ---------------------------------------------------------------------------
// 盒差（keyed 配对；严禁按下标 zip、漏比 w、空集合放行）
// ---------------------------------------------------------------------------

function boxKeyOf(box, keyField) {
  if (!isPlainObject(box)) return undefined;
  const fields = [keyField, 'key', 'id', 'path', 'name'].filter(Boolean);
  for (const field of fields) {
    if (box[field] !== undefined && box[field] !== null && (typeof box[field] === 'string' || typeof box[field] === 'number')) {
      return String(box[field]);
    }
  }
  return undefined;
}

function boxAxesOf(box) {
  if (!isPlainObject(box)) return null;
  const x = box.x;
  const y = box.y;
  const w = box.w !== undefined ? box.w : box.width;
  const h = box.h !== undefined ? box.h : box.height;
  if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(w) || !isFiniteNumber(h)) return null;
  return { x, y, w, h };
}

/**
 * 计算两组盒的 keyed 差值。空集合 / 缺 key / 重复 key / 数量不等 / 字段非法都会失败，
 * 绝不返回 null 静默放行。
 * @param {Array<object>} referenceBoxes
 * @param {Array<object>} candidateBoxes
 * @param {{ keyField?: string, tolerance?: number, baselineKnownBoxDelta?: number }} [options]
 */
export function computeBoxDelta(referenceBoxes, candidateBoxes, options = {}) {
  const tolerance = options.tolerance === undefined ? RENDER_BOX_TOLERANCE_PX : options.tolerance;
  const baselineKnownBoxDelta = options.baselineKnownBoxDelta === undefined ? 0 : options.baselineKnownBoxDelta;
  const keyField = options.keyField || 'key';
  if (!isFiniteNumber(tolerance) || tolerance < 0) {
    return {
      ok: false,
      error: 'INVALID_TOLERANCE',
      message: `box tolerance must be a non-negative finite number, got ${String(options.tolerance)}`,
      compared: 0,
      maxBoxDelta: null,
      excessMaxBoxDelta: null,
      rectDiffCount: null,
      rawRectDiffCount: null,
      onlyReference: [],
      onlyCandidate: [],
    };
  }
  if (!isFiniteNumber(baselineKnownBoxDelta) || baselineKnownBoxDelta < 0) {
    return {
      ok: false,
      error: 'INVALID_BASELINE_KNOWN_DIFF',
      message: `baselineKnownBoxDelta must be a non-negative finite number, got ${String(options.baselineKnownBoxDelta)}`,
      compared: 0,
      maxBoxDelta: null,
      excessMaxBoxDelta: null,
      rectDiffCount: null,
      rawRectDiffCount: null,
      onlyReference: [],
      onlyCandidate: [],
    };
  }
  if (!Array.isArray(referenceBoxes) || !Array.isArray(candidateBoxes)) {
    return {
      ok: false,
      error: 'INVALID_BOX_LIST',
      message: 'referenceBoxes and candidateBoxes must be arrays',
      compared: 0,
      maxBoxDelta: null,
      excessMaxBoxDelta: null,
      rectDiffCount: null,
      rawRectDiffCount: null,
      onlyReference: [],
      onlyCandidate: [],
    };
  }
  if (referenceBoxes.length === 0 || candidateBoxes.length === 0) {
    return {
      ok: false,
      error: 'EMPTY_BOX_SET',
      message: `empty box set cannot pass box gate (reference=${referenceBoxes.length}, candidate=${candidateBoxes.length})`,
      compared: 0,
      maxBoxDelta: null,
      excessMaxBoxDelta: null,
      rectDiffCount: null,
      rawRectDiffCount: null,
      onlyReference: [],
      onlyCandidate: [],
    };
  }

  const buildMap = (boxes, side) => {
    const map = new Map();
    for (let i = 0; i < boxes.length; i += 1) {
      const box = boxes[i];
      if (!isPlainObject(box)) {
        return { error: 'INVALID_BOX', message: `${side}[${i}] is not an object` };
      }
      const key = boxKeyOf(box, keyField);
      if (key === undefined) {
        return { error: 'BOX_KEY_MISSING', message: `${side}[${i}] has no key/id/path/name; index zip pairing is forbidden` };
      }
      if (map.has(key)) {
        return { error: 'DUPLICATE_BOX_KEY', message: `${side} has duplicate box key ${JSON.stringify(key)}` };
      }
      const axes = boxAxesOf(box);
      if (!axes) {
        return { error: 'INVALID_BOX', message: `${side}[${i}] (${key}) must have finite numeric x/y/w/h` };
      }
      map.set(key, axes);
    }
    return { map };
  };

  const refBuilt = buildMap(referenceBoxes, 'reference');
  if (refBuilt.error) {
    return {
      ok: false,
      error: refBuilt.error,
      message: refBuilt.message,
      compared: 0,
      maxBoxDelta: null,
      excessMaxBoxDelta: null,
      rectDiffCount: null,
      rawRectDiffCount: null,
      onlyReference: [],
      onlyCandidate: [],
    };
  }
  const candBuilt = buildMap(candidateBoxes, 'candidate');
  if (candBuilt.error) {
    return {
      ok: false,
      error: candBuilt.error,
      message: candBuilt.message,
      compared: 0,
      maxBoxDelta: null,
      excessMaxBoxDelta: null,
      rectDiffCount: null,
      rawRectDiffCount: null,
      onlyReference: [],
      onlyCandidate: [],
    };
  }
  const refMap = refBuilt.map;
  const candMap = candBuilt.map;
  const onlyReference = [];
  const onlyCandidate = [];
  for (const key of refMap.keys()) if (!candMap.has(key)) onlyReference.push(key);
  for (const key of candMap.keys()) if (!refMap.has(key)) onlyCandidate.push(key);
  if (onlyReference.length > 0 || onlyCandidate.length > 0) {
    return {
      ok: false,
      error: 'BOX_SET_MISMATCH',
      message: `box key sets differ (onlyReference=${onlyReference.length}, onlyCandidate=${onlyCandidate.length})`,
      compared: 0,
      maxBoxDelta: null,
      excessMaxBoxDelta: null,
      rectDiffCount: null,
      rawRectDiffCount: null,
      onlyReference,
      onlyCandidate,
    };
  }

  let maxBoxDelta = 0;
  let rawRectDiffCount = 0;
  let rectDiffCount = 0;
  const perAxisMax = { dx: 0, dy: 0, dw: 0, dh: 0 };
  for (const [key, ref] of refMap) {
    const cand = candMap.get(key);
    const dx = Math.abs(ref.x - cand.x);
    const dy = Math.abs(ref.y - cand.y);
    const dw = Math.abs(ref.w - cand.w);
    const dh = Math.abs(ref.h - cand.h);
    if (dx > perAxisMax.dx) perAxisMax.dx = dx;
    if (dy > perAxisMax.dy) perAxisMax.dy = dy;
    if (dw > perAxisMax.dw) perAxisMax.dw = dw;
    if (dh > perAxisMax.dh) perAxisMax.dh = dh;
    const boxDelta = Math.max(dx, dy, dw, dh);
    if (boxDelta > maxBoxDelta) maxBoxDelta = boxDelta;
    if (dx > tolerance || dy > tolerance || dw > tolerance || dh > tolerance) rawRectDiffCount += 1;
    const excessBoxDelta = Math.max(0, boxDelta - baselineKnownBoxDelta);
    if (excessBoxDelta > tolerance) rectDiffCount += 1;
  }
  const excessMaxBoxDelta = Math.max(0, maxBoxDelta - baselineKnownBoxDelta);

  return {
    ok: true,
    error: null,
    message: null,
    compared: refMap.size,
    maxBoxDelta,
    excessMaxBoxDelta,
    rectDiffCount,
    rawRectDiffCount,
    tolerance,
    baselineKnownBoxDelta,
    perAxisMax,
    suspect: rectDiffCount > 0 || excessMaxBoxDelta > tolerance,
    onlyReference: [],
    onlyCandidate: [],
  };
}

// ---------------------------------------------------------------------------
// 指标解析与预算判定
// ---------------------------------------------------------------------------

function lookupPath(root, pathStr) {
  const parts = String(pathStr).split('.');
  let current = root;
  for (let i = 0; i < parts.length; i += 1) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return { found: false, existed: false, value: undefined };
    }
    if (!Object.prototype.hasOwnProperty.call(current, parts[i])) {
      return { found: false, existed: false, value: undefined };
    }
    current = current[parts[i]];
    if (i === parts.length - 1) {
      return { found: true, existed: true, value: current };
    }
  }
  return { found: false, existed: false, value: undefined };
}

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isStatsLike(value) {
  if (!isPlainObject(value)) return false;
  return ['mean', 'p50', 'p95', 'p99', 'min', 'max', 'validCount', 'nonFiniteCount'].some((key) => hasOwn(value, key));
}

function normalizeStatKey(stat) {
  if (stat === undefined || stat === null) return undefined;
  const key = String(stat);
  return STAT_ALIASES[key] || key;
}

function makeResolveFailure(code, message, metricPath) {
  return { ok: false, code, message, metricPath, value: undefined, stat: null, statsMeta: null };
}

/**
 * 从 metrics（报告对象或 metrics 映射）解析预算目标指标。
 * @param {object} metrics
 * @param {{ metric?: string, stat?: string, quantile?: string, agg?: string }} budget
 */
export function resolveMetric(metrics, budget) {
  if (!isPlainObject(metrics)) {
    return makeResolveFailure('METRIC_MISSING', 'metrics object is missing or not an object', budget && budget.metric);
  }
  if (!budget || typeof budget !== 'object' || typeof budget.metric !== 'string' || budget.metric.trim() === '') {
    return makeResolveFailure('UNKNOWN_METRIC', 'budget.metric must be a non-empty string', budget && budget.metric);
  }
  const metricName = budget.metric.trim();
  const explicitStat = normalizeStatKey(budget.stat ?? budget.quantile ?? budget.agg ?? budget.aggregate);
  const metricsRoot = isPlainObject(metrics.metrics) ? metrics.metrics : null;
  const reportSampleCount = isFiniteNumber(metrics.sampleCount) ? metrics.sampleCount : null;

  const candidates = [];
  if (metricName.includes('.')) {
    if (metricsRoot) candidates.push({ root: metricsRoot, path: metricName });
    candidates.push({ root: metrics, path: metricName });
    if (explicitStat) {
      if (metricsRoot) candidates.push({ root: metricsRoot, path: `${metricName}.${explicitStat}` });
      candidates.push({ root: metrics, path: `${metricName}.${explicitStat}` });
    }
  } else {
    if (metricsRoot && hasOwn(metricsRoot, metricName)) {
      candidates.push({ root: metricsRoot, path: metricName });
    }
    if (hasOwn(metrics, metricName)) {
      candidates.push({ root: metrics, path: metricName });
    }
    // 兼容旧式嵌套指标路径（如 engine.avg.runBuilds）作为 metric 名：仅在根上按整体路径找
  }

  let resolved = null;
  for (const candidate of candidates) {
    const hit = lookupPath(candidate.root, candidate.path);
    if (hit.found) {
      resolved = hit;
      break;
    }
  }
  if (!resolved) {
    return makeResolveFailure('UNKNOWN_METRIC', `unknown metric ${JSON.stringify(metricName)}`, metricName);
  }

  const target = resolved.value;
  if (isStatsLike(target)) {
    if (explicitStat !== undefined) {
      if (!hasOwn(target, explicitStat)) {
        return makeResolveFailure('UNKNOWN_METRIC', `unknown stat ${JSON.stringify(explicitStat)} for metric ${JSON.stringify(metricName)}`, metricName);
      }
    }
    const statKey = explicitStat || 'mean';
    const value = target[statKey];
    return {
      ok: true,
      code: null,
      message: null,
      metricPath: `${metricName}.${statKey}`,
      metric: metricName,
      stat: statKey,
      value,
      statsMeta: {
        count: isFiniteNumber(target.count) ? target.count : null,
        validCount: isFiniteNumber(target.validCount) ? target.validCount : null,
        nullCount: isFiniteNumber(target.nullCount) ? target.nullCount : null,
        nonFiniteCount: isFiniteNumber(target.nonFiniteCount) ? target.nonFiniteCount : null,
        invalidCount: isFiniteNumber(target.invalidCount) ? target.invalidCount : null,
        min: typeof target.min === 'number' ? target.min : null,
        max: typeof target.max === 'number' ? target.max : null,
      },
      reportSampleCount,
    };
  }

  if (isPlainObject(target)) {
    return makeResolveFailure('METRIC_INVALID_TYPE', `metric ${JSON.stringify(metricName)} resolved to a non-stat object`, metricName);
  }
  if (explicitStat !== undefined) {
    return makeResolveFailure('METRIC_MISSING', `metric ${JSON.stringify(metricName)} is scalar; stat ${JSON.stringify(explicitStat)} is unavailable`, metricName);
  }
  return {
    ok: true,
    code: null,
    message: null,
    metricPath: metricName,
    metric: metricName,
    stat: null,
    value: target,
    statsMeta: null,
    reportSampleCount,
  };
}

function resolveBudgetLimit(budget) {
  if (!isPlainObject(budget)) return { present: false, limit: undefined };
  if (budget.limit !== undefined) return { present: true, limit: budget.limit, key: 'limit' };
  if (budget.threshold !== undefined) return { present: true, limit: budget.threshold, key: 'threshold' };
  if (budget.max !== undefined) return { present: true, limit: budget.max, key: 'max' };
  if (budget.min !== undefined) return { present: true, limit: budget.min, key: 'min' };
  return { present: false, limit: undefined };
}

function budgetFailure(code, message, extra = {}) {
  return { code, message, ...extra };
}

const MISSING_RULE_KEYS = [
  'allowMissingRule',
  'missingRule',
  'missingPolicy',
  'missingReason',
  'allowMissingReason',
  'missingAllowedReason',
];

function hasExplicitMissingRule(budget, options) {
  if (isPlainObject(budget) && isPlainObject(budget.missing) && budget.missing.allowed === true) {
    const nestedRule = budget.missing.rule ?? budget.missing.reason;
    if (typeof nestedRule === 'string' && nestedRule.trim() !== '') return true;
  }
  if (isPlainObject(budget)) {
    for (const key of MISSING_RULE_KEYS) {
      if (typeof budget[key] === 'string' && budget[key].trim() !== '') return true;
    }
  }
  return typeof options.allowMissingRule === 'string' && options.allowMissingRule.trim() !== '';
}

/**
 * 评估单条预算。返回详细结果，失败关闭。
 * 默认 requireComplete=true：stats 中只要存在 null/invalid 样本或 validCount!==count 就拒绝；
 * 仅当预算显式声明 requireComplete:false / allowMissing:true（或 options.requireCompleteSamples:false）
 * 且提供明确允许规则字符串（allowMissingRule / missingRule 等）时才放宽。
 * @param {object} budget
 * @param {object} metrics
 * @param {{ minSamples?: number, allowNegativeMetric?: boolean, requireConfirmed?: boolean, requireCompleteSamples?: boolean, allowMissingRule?: string, sampleCount?: number }} [options]
 */
export function evaluateBudget(budget, metrics, options = {}) {
  const failures = [];
  const requireConfirmed = options.requireConfirmed !== false;
  const allowNegative = options.allowNegativeMetric === true || (isPlainObject(budget) && budget.allowNegative === true);
  const explicitRelax = (isPlainObject(budget) && (budget.requireComplete === false || budget.allowMissing === true))
    || options.requireCompleteSamples === false
    || options.allowMissing === true;
  const missingRuleProvided = hasExplicitMissingRule(budget, options);
  const requireComplete = !(explicitRelax && missingRuleProvided);

  if (!isPlainObject(budget)) {
    return {
      id: null,
      metric: null,
      stat: null,
      op: null,
      limit: null,
      value: null,
      sampleCount: null,
      minSamples: null,
      comparisonPass: false,
      pass: false,
      code: 'INVALID_BUDGET',
      message: 'budget must be an object',
      failures: [budgetFailure('INVALID_BUDGET', 'budget must be an object')],
    };
  }

  const id = budget.id ?? budget.label ?? null;
  const metricName = typeof budget.metric === 'string' && budget.metric.trim() !== '' ? budget.metric.trim() : null;
  const op = budget.op ?? budget.operator ?? (budget.max !== undefined ? '<=' : (budget.min !== undefined ? '>=' : '<='));
  const limitInfo = resolveBudgetLimit(budget);
  const minSamplesSpecified = budget.minSamples !== undefined || budget.sampleCount !== undefined || options.minSamples !== undefined;
  const rawMinSamples = budget.minSamples ?? budget.sampleCount ?? options.minSamples ?? 1;
  const minSamples = Number.isInteger(rawMinSamples) && rawMinSamples > 0 ? rawMinSamples : null;

  if (requireConfirmed && budget.confirmed !== true) {
    failures.push(budgetFailure('UNCONFIRMED_BUDGET', `budget ${JSON.stringify(id ?? metricName)} is not confirmed:true (refusing to silently skip or pass unconfirmed budget)`));
  }
  if (!metricName) {
    failures.push(budgetFailure('UNKNOWN_METRIC', 'budget.metric must be a non-empty string'));
  }
  if (!VALID_OPS.has(op)) {
    failures.push(budgetFailure('UNKNOWN_OP', `unknown operator ${JSON.stringify(op)}`));
  }
  if (minSamples === null) {
    failures.push(budgetFailure('INVALID_BUDGET', `minSamples must be a positive integer, got ${JSON.stringify(rawMinSamples)}`));
  }
  if (budget.unreachable === true || budget.reachable === false) {
    failures.push(budgetFailure('UNREACHABLE_BUDGET', 'budget is explicitly marked unreachable'));
  }
  if (!limitInfo.present) {
    failures.push(budgetFailure('INVALID_LIMIT', 'budget.limit (or threshold/max/min) is required'));
  } else if (typeof limitInfo.limit !== 'number' || Number.isNaN(limitInfo.limit)) {
    failures.push(budgetFailure('INVALID_LIMIT', `budget limit must be a finite number, got ${String(limitInfo.limit)}`));
  } else if (!Number.isFinite(limitInfo.limit)) {
    failures.push(budgetFailure('UNREACHABLE_LIMIT', `budget limit must be finite (Infinity/ -Infinity makes the gate meaningless), got ${String(limitInfo.limit)}`));
  } else if (!allowNegative && limitInfo.limit < 0) {
    if (UPPER_OPS.has(op) || op === '==' || op === '===') {
      failures.push(budgetFailure('UNREACHABLE_LIMIT', `negative limit ${limitInfo.limit} is unreachable for non-negative metric ${JSON.stringify(metricName)}`));
    } else if (LOWER_OPS.has(op) || op === '!=' || op === '!==') {
      failures.push(budgetFailure('INVALID_LIMIT', `negative limit ${limitInfo.limit} is invalid for non-negative metric ${JSON.stringify(metricName)}`));
    }
  }

  let value = null;
  let resolved = { ok: false, code: metricName ? 'UNKNOWN_METRIC' : 'UNKNOWN_METRIC', message: 'metric not resolved', metricPath: metricName, statsMeta: null, reportSampleCount: null, stat: null };
  if (metricName) {
    resolved = resolveMetric(metrics, budget);
    if (!resolved.ok) {
      failures.push(budgetFailure(resolved.code, resolved.message));
    } else {
      value = resolved.value;
      const meta = resolved.statsMeta;
      if (meta && ((meta.validCount !== null && meta.validCount === 0) || (meta.count !== null && meta.count === 0))) {
        failures.push(budgetFailure('NO_MATCHING_SAMPLES', `metric ${JSON.stringify(resolved.metricPath)} matched 0 samples`));
      }
      if (value === null || value === undefined) {
        if (!(meta && ((meta.validCount !== null && meta.validCount === 0) || (meta.count !== null && meta.count === 0)))) {
          failures.push(budgetFailure('METRIC_MISSING', `metric ${JSON.stringify(resolved.metricPath)} is ${String(value)}`));
        }
      } else if (typeof value !== 'number') {
        failures.push(budgetFailure('METRIC_INVALID_TYPE', `metric ${JSON.stringify(resolved.metricPath)} is not numeric (${typeof value})`));
      } else if (Number.isNaN(value) || !Number.isFinite(value)) {
        failures.push(budgetFailure('METRIC_NON_FINITE', `metric ${JSON.stringify(resolved.metricPath)} is non-finite (${String(value)})`));
      } else {
        if (meta && meta.nonFiniteCount !== null && meta.nonFiniteCount > 0) {
          failures.push(budgetFailure('METRIC_NON_FINITE', `metric ${JSON.stringify(resolved.metricPath)} has ${meta.nonFiniteCount} non-finite sample(s)`));
        }
        if (requireComplete && meta) {
          const hasCount = meta.count !== null && meta.count !== undefined;
          const hasValidCount = meta.validCount !== null && meta.validCount !== undefined;
          if (!hasCount || !hasValidCount) {
            failures.push(budgetFailure(
              'INSUFFICIENT_SAMPLES',
              `metric ${JSON.stringify(resolved.metricPath)} stats missing required sample metadata (count=${String(meta.count)}, validCount=${String(meta.validCount)}); cannot confirm complete samples with requireComplete=true`,
            ));
          }
          const nullCount = meta.nullCount !== null && meta.nullCount !== undefined ? meta.nullCount : 0;
          const invalidCount = meta.invalidCount !== null && meta.invalidCount !== undefined ? meta.invalidCount : 0;
          const incomplete = hasCount && hasValidCount && meta.validCount !== meta.count;
          if (nullCount > 0 || invalidCount > 0 || incomplete) {
            failures.push(budgetFailure(
              'METRIC_MISSING',
              `metric ${JSON.stringify(resolved.metricPath)} has incomplete samples (validCount=${String(meta.validCount)}, count=${String(meta.count)}, nullCount=${String(meta.nullCount)}, invalidCount=${String(meta.invalidCount)}) and requireComplete is true`,
            ));
          }
        }
        if (!allowNegative) {
          if (value < 0) {
            failures.push(budgetFailure('METRIC_NEGATIVE', `metric ${JSON.stringify(resolved.metricPath)}=${value} is negative`));
          } else if (meta && typeof meta.min === 'number' && meta.min < 0) {
            failures.push(budgetFailure('METRIC_NEGATIVE', `metric ${JSON.stringify(resolved.metricPath)} has negative sample min=${meta.min}`));
          }
        }
      }

      let sampleCount = null;
      if (meta) {
        const hasValidCount = meta.validCount !== null && meta.validCount !== undefined;
        const hasCount = meta.count !== null && meta.count !== undefined;
        if (requireComplete) {
          // 默认严格模式只认 stats.validCount；禁止回退 count/reportSampleCount 掩盖缺失元数据。
          sampleCount = hasValidCount ? meta.validCount : null;
        } else {
          sampleCount = hasValidCount ? meta.validCount : (hasCount ? meta.count : resolved.reportSampleCount);
        }
      } else {
        sampleCount = resolved.reportSampleCount;
        if (sampleCount === null && isFiniteNumber(options.sampleCount)) sampleCount = options.sampleCount;
      }
      if (resolved.reportSampleCount !== null && resolved.reportSampleCount !== undefined) {
        const hasValidCount = !meta || meta.validCount !== null && meta.validCount !== undefined;
        if (resolved.reportSampleCount === 0) {
          sampleCount = 0;
        } else if ((!meta || !requireComplete || hasValidCount) && (sampleCount === null || resolved.reportSampleCount < sampleCount)) {
          sampleCount = resolved.reportSampleCount;
        }
      }
      if (sampleCount !== null && sampleCount < 0) {
        failures.push(budgetFailure('INVALID_BUDGET', `sample count cannot be negative (${sampleCount})`));
      } else if (sampleCount === 0) {
        if (!failures.some((f) => f.code === 'NO_MATCHING_SAMPLES')) {
          failures.push(budgetFailure('NO_MATCHING_SAMPLES', `metric ${JSON.stringify(resolved.metricPath)} matched 0 samples`));
        }
      } else if (minSamples !== null) {
        if (sampleCount === null) {
          if (minSamplesSpecified || minSamples > 1) {
            failures.push(budgetFailure('INSUFFICIENT_SAMPLES', `sample count unavailable for ${JSON.stringify(resolved.metricPath)} but minSamples=${minSamples}`));
          }
        } else if (sampleCount < minSamples) {
          failures.push(budgetFailure('INSUFFICIENT_SAMPLES', `metric ${JSON.stringify(resolved.metricPath)} has ${sampleCount} valid sample(s), requires >= ${minSamples}`));
        }
      }
    }
  }

  let comparisonPass = false;
  if (failures.length === 0) {
    const compared = compareValue(value, op, limitInfo.limit);
    comparisonPass = compared === true;
    if (!comparisonPass) {
      failures.push(budgetFailure('BUDGET_EXCEEDED', `${resolved.metricPath}=${value} fails ${op} ${limitInfo.limit}`));
    }
  }

  return {
    id,
    metric: metricName,
    metricPath: resolved ? resolved.metricPath : metricName,
    stat: resolved ? resolved.stat : null,
    op,
    limit: limitInfo.present ? limitInfo.limit : null,
    value: typeof value === 'number' || value === null ? value : String(value),
    sampleCount: resolved && resolved.statsMeta
      ? (resolved.statsMeta.validCount !== null ? resolved.statsMeta.validCount : resolved.statsMeta.count)
      : (resolved && resolved.reportSampleCount !== null ? resolved.reportSampleCount : (isFiniteNumber(options.sampleCount) ? options.sampleCount : null)),
    minSamples,
    comparisonPass,
    pass: failures.length === 0,
    code: failures.length ? failures[0].code : 'OK',
    message: failures.length ? failures.map((f) => f.message).join('; ') : 'pass',
    failures,
  };
}

/**
 * 评估一组预算。空预算数组/0 匹配样本一律失败。
 * 窗口门默认失败关闭：metrics.windowValid 必须严格为 true（缺失/null/异形值/ false 均拒绝）；
 * 仅显式传 options.requireWindowValid === false 时才跳过该检查（windowValid=false 仍永远拒绝）。
 * @param {object[]} budgets
 * @param {object} metrics
 * @param {{ requireWindowValid?: boolean }} [options]
 */
export function evaluateGate(budgets, metrics, options = {}) {
  const failures = [];
  if (!Array.isArray(budgets) || budgets.length === 0) {
    failures.push(budgetFailure('NO_BUDGETS', 'budget list is empty or not an array (0 evaluated budgets cannot pass)'));
    return {
      pass: false,
      total: 0,
      passed: 0,
      failed: 0,
      failures,
      results: [],
      windowValid: isPlainObject(metrics) ? (metrics.windowValid ?? null) : null,
    };
  }
  const results = budgets.map((budget) => evaluateBudget(budget, metrics, options));
  for (const result of results) {
    for (const failure of result.failures) {
      failures.push({ ...failure, budgetId: result.id, metric: result.metric });
    }
  }
  const windowValid = isPlainObject(metrics) ? (metrics.windowValid ?? null) : null;
  const requireWindowValid = options.requireWindowValid !== false;
  if (isPlainObject(metrics) && metrics.windowValid === false) {
    failures.push(budgetFailure('WINDOW_INVALID', 'metrics.windowValid is false; window cannot be used for gate decisions'));
  } else if (requireWindowValid && windowValid !== true) {
    failures.push(budgetFailure('WINDOW_INVALID', `windowValid must be true (got ${String(windowValid)})`));
  }
  const passed = results.filter((r) => r.pass).length;
  return {
    pass: failures.length === 0 && passed === results.length,
    total: results.length,
    passed,
    failed: results.length - passed,
    failures,
    results,
    windowValid,
  };
}

// ---------------------------------------------------------------------------
// 渲染门 / 负例有牙（fake-noop、fake-render-break、excessMaxBoxDelta suspect）
// ---------------------------------------------------------------------------

function readPixelEvidence(check, options) {
  const failures = [];
  const pixelSource = isPlainObject(check.pixels) ? check.pixels : check;
  const chromeSource = isPlainObject(check.vsChrome) ? check.vsChrome : (isPlainObject(check.chrome) ? check.chrome : check);
  const mode = check.mode || (isPlainObject(check.vsChrome) || isPlainObject(check.chrome) ? 'vsChrome' : 'internal');

  const readMetric = (source, keys) => {
    for (const key of keys) {
      if (source && source[key] !== undefined) return { present: true, key, value: source[key] };
    }
    return { present: false, key: null, value: undefined };
  };

  const diffRaw = readMetric(pixelSource, ['diffPixels']);
  const excessRaw = readMetric(pixelSource, ['excessDiffPixels', 'deltaGt4', 'diffPixelsGt4', 'gt4Pixels']);
  const maxDeltaRaw = readMetric(pixelSource, ['maxDelta', 'maxChannelDelta']);

  let pixelEvaluated = false;
  let pixelSuspect = false;
  let diffPixels = null;
  let excessDiffPixels = null;
  let maxDelta = null;

  const validateOptionalNonNegative = (raw, label) => {
    if (!raw.present) return null;
    pixelEvaluated = true;
    if (!isNonNegativeFinite(raw.value)) {
      failures.push(budgetFailure('PIXEL_METRIC_INVALID', `${label} must be a non-negative finite number, got ${String(raw.value)}`));
      pixelSuspect = true;
      return null;
    }
    return raw.value;
  };
  diffPixels = validateOptionalNonNegative(diffRaw, 'diffPixels');
  excessDiffPixels = validateOptionalNonNegative(excessRaw, 'excessDiffPixels');
  maxDelta = validateOptionalNonNegative(maxDeltaRaw, 'maxDelta');

  if (excessDiffPixels !== null && excessDiffPixels > INTERNAL_MAX_EXCESS_DIFF_PIXELS) {
    pixelSuspect = true;
  }
  if (maxDelta !== null && maxDelta > (options.maxDeltaThreshold === undefined ? INTERNAL_MAX_DELTA : options.maxDeltaThreshold)) {
    pixelSuspect = true;
  }

  let chromeEvaluated = false;
  let chromeSuspect = false;
  let chromeThresholdsHit = [];
  const thresholds = { ...VS_CHROME_THRESHOLDS, ...(options.vsChromeThresholds || {}) };
  const chromeKeys = ['paint', 'blob', 'inkMass', 'ink'];
  const chromeValues = {};
  for (const key of chromeKeys) {
    if (chromeSource && chromeSource[key] !== undefined) {
      chromeEvaluated = true;
      pixelEvaluated = true;
      const v = chromeSource[key];
      chromeValues[key] = v;
      if (!isNonNegativeFinite(v)) {
        failures.push(budgetFailure('PIXEL_METRIC_INVALID', `vsChrome ${key} must be a non-negative finite number, got ${String(v)}`));
        chromeSuspect = true;
      } else if (v > thresholds[key]) {
        chromeSuspect = true;
        chromeThresholdsHit.push({ metric: key, value: v, limit: thresholds[key] });
      }
    }
  }
  if (mode === 'vsChrome') {
    chromeEvaluated = true;
    pixelEvaluated = true;
    for (const key of chromeKeys) {
      if (chromeValues[key] === undefined) {
        failures.push(budgetFailure('PIXEL_METRIC_MISSING', `vsChrome metric ${key} is missing (all of paint/blob/inkMass/ink are required)`));
        chromeSuspect = true;
      }
    }
  }

  return {
    pixelEvaluated,
    pixelSuspect,
    diffPixels,
    excessDiffPixels,
    maxDelta,
    chromeEvaluated,
    chromeSuspect,
    chromeThresholdsHit,
    chromeValues,
    failures,
  };
}

function extractBoxInputs(check) {
  if (check.boxes && typeof check.boxes === 'object' && !Array.isArray(check.boxes)) {
    const find = (keys) => keys.map((k) => check.boxes[k]).find((v) => Array.isArray(v));
    const ref = find(['reference', 'referenceBoxes', 'baseline', 'baselineBoxes', 'before', 'beforeBoxes', 'ref']);
    const cand = find(['candidate', 'candidateBoxes', 'adapted', 'adaptedBoxes', 'after', 'afterBoxes', 'actual']);
    if (ref && cand) return { reference: ref, candidate: cand };
    if (ref || cand) return { reference: ref || [], candidate: cand || [], partial: true };
  }
  const ref = [check.referenceBoxes, check.baselineBoxes, check.beforeBoxes, check.refBoxes].find((v) => Array.isArray(v));
  const cand = [check.candidateBoxes, check.adaptedBoxes, check.afterBoxes, check.actualBoxes].find((v) => Array.isArray(v));
  if (ref && cand) return { reference: ref, candidate: cand };
  if (ref || cand) return { reference: ref || [], candidate: cand || [], partial: true };
  return null;
}

function evaluateSingleRenderCheck(check, index, options) {
  const failures = [];
  const tolerance = options.maxBoxDeltaTolerance === undefined ? RENDER_BOX_TOLERANCE_PX : options.maxBoxDeltaTolerance;
  if (!isPlainObject(check)) {
    return {
      id: `check-${index}`,
      kind: 'invalid',
      pass: false,
      engaged: null,
      renderRegressionSuspect: false,
      excessMaxBoxDelta: null,
      maxBoxDelta: null,
      rectDiffCount: null,
      failures: [budgetFailure('INVALID_RENDER_CHECK', `render check[${index}] must be an object`)],
      flags: {},
    };
  }
  const id = check.id ?? check.name ?? `check-${index}`;
  const kind = check.kind ?? check.type ?? 'variant';
  const isFakeNoop = kind === 'fake-noop' || check.expectNoop === true || check.expectEngagement === false;
  const expectSuspect = kind === 'fake-render-break' || check.expectSuspect === true || check.expectRenderRegression === true;

  // --- engagement ---
  let engaged = null;
  if (typeof check.engaged === 'boolean') engaged = check.engaged;
  else if (isPlainObject(check.engagement) && typeof check.engagement.engaged === 'boolean') engaged = check.engagement.engaged;
  const requireEngagement = options.requireEngagement !== false
    || isFakeNoop
    || kind === 'fake-render-break'
    || check.expectEngaged !== undefined
    || typeof check.engaged === 'boolean';
  const expectEngaged = isFakeNoop ? false : (check.expectEngaged === undefined ? true : check.expectEngaged !== false);
  let fakeNoopUnexpectedlyEngaged = false;

  if (engaged === null) {
    if (requireEngagement) {
      failures.push(budgetFailure('ENGAGEMENT_MISSING', `check ${JSON.stringify(id)} has no boolean engaged/engagement.engaged evidence`));
    }
  } else if (engaged !== expectEngaged) {
    if (isFakeNoop && engaged === true) {
      failures.push(budgetFailure('FAKE_NOOP_ENGAGED', `fake-noop check ${JSON.stringify(id)} unexpectedly reports engaged=true (fake switch was not rejected by engagement)`));
      fakeNoopUnexpectedlyEngaged = true;
    } else if (expectEngaged === true && engaged === false) {
      failures.push(budgetFailure('VARIANT_NOT_ENGAGED', `variant check ${JSON.stringify(id)} reports engaged=false; ablated change did not take effect`));
    } else if (expectEngaged === false && engaged === true) {
      failures.push(budgetFailure('FAKE_NOOP_ENGAGED', `negative control check ${JSON.stringify(id)} unexpectedly engaged`));
    }
  }

  // --- box evidence ---
  let boxEvaluated = false;
  let boxEvidenceValid = true;
  let boxSuspect = false;
  let maxBoxDelta = null;
  let excessMaxBoxDelta = null;
  let rectDiffCount = null;
  let rawRectDiffCount = null;
  let boxesCompared = null;

  const baselineKnown = check.baselineKnownBoxDelta !== undefined
    ? check.baselineKnownBoxDelta
    : (isPlainObject(check.baselineKnownDiff) && check.baselineKnownDiff.maxBoxDelta !== undefined
      ? check.baselineKnownDiff.maxBoxDelta
      : (options.baselineKnownBoxDelta === undefined ? 0 : options.baselineKnownBoxDelta));

  const boxInputs = extractBoxInputs(check);
  if (boxInputs) {
    boxEvaluated = true;
    const delta = computeBoxDelta(boxInputs.reference, boxInputs.candidate, {
      keyField: options.keyField || check.keyField,
      tolerance,
      baselineKnownBoxDelta: baselineKnown,
    });
    if (!delta.ok) {
      boxEvidenceValid = false;
      failures.push(budgetFailure(delta.error, delta.message));
      boxSuspect = false;
    } else {
      boxesCompared = delta.compared;
      maxBoxDelta = delta.maxBoxDelta;
      excessMaxBoxDelta = delta.excessMaxBoxDelta;
      rectDiffCount = delta.rectDiffCount;
      rawRectDiffCount = delta.rawRectDiffCount;
      boxSuspect = delta.rectDiffCount > 0 || delta.excessMaxBoxDelta > tolerance;
    }
  } else if (check.excessMaxBoxDelta !== undefined) {
    boxEvaluated = true;
    const v = check.excessMaxBoxDelta;
    if (!isNonNegativeFinite(v)) {
      boxEvidenceValid = false;
      failures.push(budgetFailure('BOX_METRIC_INVALID', `excessMaxBoxDelta must be a non-negative finite number, got ${String(v)}`));
    } else {
      excessMaxBoxDelta = v;
      maxBoxDelta = isFiniteNumber(baselineKnown) ? v + Math.max(0, baselineKnown) : v;
      const rectRaw = check.rectDiffCount;
      if (rectRaw !== undefined) {
        if (!isNonNegativeFinite(rectRaw) || !Number.isInteger(rectRaw)) {
          boxEvidenceValid = false;
          failures.push(budgetFailure('BOX_METRIC_INVALID', `rectDiffCount must be a non-negative integer, got ${String(rectRaw)}`));
        } else {
          rectDiffCount = rectRaw;
        }
      } else {
        rectDiffCount = excessMaxBoxDelta > tolerance ? 1 : 0;
      }
      boxSuspect = excessMaxBoxDelta > tolerance || (isFiniteNumber(rectDiffCount) && rectDiffCount > 0);
    }
  } else if (check.maxBoxDelta !== undefined) {
    boxEvaluated = true;
    const v = check.maxBoxDelta;
    if (!isNonNegativeFinite(v)) {
      boxEvidenceValid = false;
      failures.push(budgetFailure('BOX_METRIC_INVALID', `maxBoxDelta must be a non-negative finite number, got ${String(v)}`));
    } else {
      maxBoxDelta = v;
      const base = isFiniteNumber(baselineKnown) && baselineKnown >= 0 ? baselineKnown : 0;
      excessMaxBoxDelta = Math.max(0, v - base);
      const rectRaw = check.rectDiffCount;
      if (rectRaw !== undefined) {
        if (!isNonNegativeFinite(rectRaw) || !Number.isInteger(rectRaw)) {
          boxEvidenceValid = false;
          failures.push(budgetFailure('BOX_METRIC_INVALID', `rectDiffCount must be a non-negative integer, got ${String(rectRaw)}`));
        } else {
          rectDiffCount = rectRaw;
        }
      } else {
        rectDiffCount = excessMaxBoxDelta > tolerance ? 1 : 0;
      }
      rawRectDiffCount = v > tolerance ? 1 : 0;
      boxSuspect = excessMaxBoxDelta > tolerance || (isFiniteNumber(rectDiffCount) && rectDiffCount > 0);
    }
  }

  // --- pixel evidence ---
  const pixel = readPixelEvidence(check, options);
  for (const failure of pixel.failures) failures.push(failure);
  const pixelSuspect = pixel.pixelSuspect || pixel.chromeSuspect;
  const pixelEvidenceValid = !pixel.failures.some((f) => f.code === 'PIXEL_METRIC_INVALID' || f.code === 'PIXEL_METRIC_MISSING');

  const evidenceValid = boxEvidenceValid && pixelEvidenceValid;
  const selfReportedSuspect = check.renderRegressionSuspect === true || check.suspect === true;
  const computedSuspect = (boxEvidenceValid && boxSuspect) || (pixelEvidenceValid && pixelSuspect);
  const renderRegressionSuspect = computedSuspect || selfReportedSuspect;

  if (!isFakeNoop && !boxEvaluated && !pixel.pixelEvaluated) {
    failures.push(budgetFailure('NO_RENDER_EVIDENCE', `check ${JSON.stringify(id)} provides neither box nor pixel evidence; cannot verify render`));
  }

  let negativeControlMissed = false;
  if (expectSuspect) {
    // 负例有牙只认经 computeBoxDelta / 像素阈值独立算出的 suspect，自报 flag 不能充当证据。
    if (!computedSuspect || !evidenceValid) {
      negativeControlMissed = true;
      failures.push(budgetFailure(
        'NEGATIVE_CONTROL_NOT_SUSPECT',
        `negative control ${JSON.stringify(id)} was not judged suspect by computed render evidence (computedSuspect=${computedSuspect}, selfReportedSuspect=${selfReportedSuspect}, evidenceValid=${evidenceValid})`,
      ));
    }
  } else if (!isFakeNoop && renderRegressionSuspect) {
    const detail = [];
    if (boxSuspect) detail.push(`excessMaxBoxDelta=${excessMaxBoxDelta} (tolerance=${tolerance}, rectDiffCount=${rectDiffCount})`);
    if (pixel.chromeSuspect) detail.push(`vsChrome thresholds exceeded: ${pixel.chromeThresholdsHit.map((x) => `${x.metric}=${x.value}>${x.limit}`).join(', ') || 'missing metrics'}`);
    if (pixel.pixelSuspect) detail.push(`internal pixel evidence exceeds gate (excessDiffPixels=${String(pixel.excessDiffPixels)}, maxDelta=${String(pixel.maxDelta)})`);
    failures.push(budgetFailure('RENDER_REGRESSION_SUSPECT', `check ${JSON.stringify(id)} judged render regression suspect: ${detail.join('; ') || 'explicit suspect flag'}`));
  }

  // fake-noop 仅由 engagement 拒绝判定；若同时显式 engaged=false 但渲染仍被破坏则记录但不算负例失败
  const dedupedFailures = [];
  const seen = new Set();
  for (const failure of failures) {
    const k = `${failure.code}|${failure.message}`;
    if (!seen.has(k)) {
      seen.add(k);
      dedupedFailures.push(failure);
    }
  }

  return {
    id,
    kind,
    pass: dedupedFailures.length === 0,
    engaged,
    expectEngaged,
    expectSuspect,
    renderRegressionSuspect,
    computedSuspect,
    selfReportedSuspect,
    excessMaxBoxDelta,
    maxBoxDelta,
    rectDiffCount,
    rawRectDiffCount,
    boxesCompared,
    boxEvaluated,
    boxEvidenceValid,
    pixelEvaluated: pixel.pixelEvaluated,
    pixelSuspect,
    chromeSuspect: pixel.chromeSuspect,
    chromeValues: pixel.chromeValues,
    diffPixels: pixel.diffPixels,
    excessDiffPixels: pixel.excessDiffPixels,
    maxDelta: pixel.maxDelta,
    failures: dedupedFailures,
    flags: {
      fakeNoopUnexpectedlyEngaged,
      negativeControlMissed,
      unexpectedSuspect: !expectSuspect && !isFakeNoop && renderRegressionSuspect,
    },
  };
}

/**
 * 评估渲染检查列表（含 fake-noop / fake-render-break 负例有牙检查）。
 * @param {object[]|{checks: object[]}} input
 * @param {{ maxBoxDeltaTolerance?: number, maxDeltaThreshold?: number, requireEngagement?: boolean, baselineKnownBoxDelta?: number, keyField?: string, vsChromeThresholds?: object }} [options]
 */
export function evaluateRenderChecks(input, options = {}) {
  const checks = Array.isArray(input) ? input : (isPlainObject(input) && Array.isArray(input.checks) ? input.checks : null);
  if (!checks || checks.length === 0) {
    const failures = [budgetFailure('NO_RENDER_CHECKS', 'render check list is empty or missing (0 checks cannot pass)')];
    return {
      pass: false,
      total: 0,
      passed: 0,
      failed: 0,
      suspectCount: 0,
      checks: [],
      failures,
      fakeNoopUnexpectedlyEngaged: false,
      fakeRenderBreakMissed: false,
      unexpectedSuspect: false,
      negativeControlUnexpectedlyValid: false,
    };
  }
  const results = checks.map((check, index) => evaluateSingleRenderCheck(check, index, options));
  const failures = [];
  for (const result of results) {
    for (const failure of result.failures) {
      failures.push({ ...failure, checkId: result.id });
    }
  }
  const passed = results.filter((r) => r.pass).length;
  const suspectCount = results.filter((r) => r.renderRegressionSuspect).length;
  const fakeNoopUnexpectedlyEngaged = results.some((r) => r.flags.fakeNoopUnexpectedlyEngaged);
  const fakeRenderBreakMissed = results.some((r) => r.expectSuspect && r.flags.negativeControlMissed);
  const unexpectedSuspect = results.some((r) => r.flags.unexpectedSuspect);
  return {
    pass: failures.length === 0 && passed === results.length,
    total: results.length,
    passed,
    failed: results.length - passed,
    suspectCount,
    checks: results,
    failures,
    fakeNoopUnexpectedlyEngaged,
    fakeRenderBreakMissed,
    unexpectedSuspect,
    negativeControlUnexpectedlyValid: fakeNoopUnexpectedlyEngaged || fakeRenderBreakMissed,
  };
}

// ---------------------------------------------------------------------------
// 样本有效性（native 样本不足 / 未配对 / 行程无效 → valid=false）
// ---------------------------------------------------------------------------

function armPresent(arm) {
  return arm !== undefined && arm !== null && arm !== false;
}

function travelRequiredByOptions(options) {
  return !(options.requireTravelPx === false || options.trajectory === false);
}

function validateTravelPxValue(value) {
  if (value === undefined || value === null) {
    return { ok: false, code: 'TRAVEL_MISSING', message: 'travelPx is required (missing/null)' };
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return { ok: false, code: 'TRAVEL_INVALID', message: `travelPx must be a finite number > 0, got ${String(value)}` };
  }
  if (value <= 0) {
    return { ok: false, code: 'TRAVEL_INVALID', message: `travelPx must be > 0, got ${value}` };
  }
  return { ok: true, value };
}

function validateArm(arm, options, label) {
  if (!armPresent(arm)) return { valid: false, category: 'sample', code: 'SAMPLE_INVALID', message: `${label} is missing` };
  if (!isPlainObject(arm)) {
    return { valid: false, category: 'sample', code: 'SAMPLE_INVALID', message: `${label} must be an object (boolean placeholder true/false is rejected)` };
  }
  if (arm.valid === false || arm.functionalOk === false || arm.invalid === true) {
    return { valid: false, category: 'sample', code: 'SAMPLE_INVALID', message: `${label} is marked invalid/functionalOk=false` };
  }
  if (arm.workloadMismatch === true) {
    return { valid: false, category: 'workload', code: 'WORKLOAD_MISMATCH', message: `${label} is marked workloadMismatch` };
  }
  if (arm.unpaired === true || arm.paired === false) {
    return { valid: false, category: 'sample', code: 'SAMPLE_INVALID', message: `${label} is declared unpaired` };
  }
  const requireTravel = travelRequiredByOptions(options);
  if (requireTravel || arm.travelPx !== undefined) {
    const travel = validateTravelPxValue(arm.travelPx);
    if (!travel.ok) {
      return {
        valid: false,
        category: 'travel',
        code: travel.code,
        message: `${label} ${travel.message}${requireTravel ? ' (trajectory requires explicit travelPx)' : ''}`,
      };
    }
  }
  if (arm.travelRatio !== undefined) {
    const lo = options.minTravelRatio ?? DEFAULT_TRAVEL_RATIO_MIN;
    const hi = options.maxTravelRatio ?? DEFAULT_TRAVEL_RATIO_MAX;
    if (!isFiniteNumber(arm.travelRatio) || arm.travelRatio < lo || arm.travelRatio > hi) {
      return { valid: false, category: 'ratio', code: 'WORKLOAD_MISMATCH', message: `${label} travelRatio=${String(arm.travelRatio)} outside [${lo}, ${hi}]` };
    }
  }
  return { valid: true, travelPx: arm.travelPx };
}

function validateNativeSample(sample, options, label) {
  if (!armPresent(sample)) return { valid: false, code: 'SAMPLE_INVALID', message: `${label} is missing` };
  if (!isPlainObject(sample)) {
    return { valid: false, code: 'SAMPLE_INVALID', message: `${label} must be an object (boolean placeholder is rejected)` };
  }
  if (sample.valid === false || sample.functionalOk === false || sample.invalid === true) {
    return { valid: false, code: 'SAMPLE_INVALID', message: `${label} is marked invalid/functionalOk=false` };
  }
  if (sample.workloadMismatch === true) {
    return { valid: false, code: 'WORKLOAD_MISMATCH', message: `${label} is marked workloadMismatch` };
  }
  if (sample.unpaired === true || sample.paired === false) {
    return { valid: false, code: 'NATIVE_UNPAIRED', message: `${label} is declared unpaired` };
  }
  if (options.requireNativePaired === true && sample.paired !== true) {
    return { valid: false, code: 'NATIVE_UNPAIRED', message: `${label} is missing paired:true (requireNativePaired=true)` };
  }
  const requireTravel = travelRequiredByOptions(options);
  if (requireTravel || sample.travelPx !== undefined) {
    const travel = validateTravelPxValue(sample.travelPx);
    if (!travel.ok) {
      if (travel.code === 'TRAVEL_MISSING') {
        return { valid: false, code: 'NATIVE_TRAVEL_MISSING', message: `${label} ${travel.message} (trajectory requires explicit travelPx)` };
      }
      return { valid: false, code: 'NATIVE_ZERO_TRAVEL', message: `${label} ${travel.message}` };
    }
  }
  return { valid: true };
}

function extractPairArms(pair) {
  if (!isPlainObject(pair)) return { a: undefined, b: undefined };
  if (Array.isArray(pair.arms)) return { a: pair.arms[0], b: pair.arms[1] };
  const a = pair.armA !== undefined ? pair.armA
    : (pair.a !== undefined ? pair.a
      : (pair.before !== undefined ? pair.before : pair.off));
  const b = pair.armB !== undefined ? pair.armB
    : (pair.b !== undefined ? pair.b
      : (pair.after !== undefined ? pair.after : pair.on));
  return { a, b };
}

/**
 * 样本有效性判定：native 样本数、未配对、行程/工作负载不一致、pair 缺失等 → valid=false。
 * @param {{ pairs?: object[], native?: object[]|object }} input
 * @param {{ minNativeSamples?: number, minNativeAdjacent?: number, requireNativePaired?: boolean, minTravelRatio?: number, maxTravelRatio?: number, minPairs?: number, requireTravelPx?: boolean, trajectory?: boolean }} [options]
 * 轨迹/滚动场景默认 requireTravelPx=true：每个 arm 与 native 必须提供有限数且 >0 的 travelPx；
 * 仅当显式传 requireTravelPx:false（或 trajectory:false）时允许非轨迹样本省略 travelPx。
 */
export function evaluateSampleValidity(input, options = {}) {
  const reasons = [];
  const addReason = (code, message, extra = {}) => {
    reasons.push({ code, message, ...extra });
  };
  if (!isPlainObject(input)) {
    addReason('INVALID_INPUT', 'sample validity input must be an object');
    return {
      valid: false,
      reasons,
      pairCount: 0,
      validPairCount: 0,
      invalidPairCount: 0,
      unpairedCount: 0,
      nativeCount: 0,
      nativeValidCount: 0,
      nativeRequired: NATIVE_MIN_SAMPLES,
      nativeAdjacentCount: 0,
      nativeUnpairedCount: 0,
    };
  }

  const pairs = Array.isArray(input.pairs) ? input.pairs : [];
  if (pairs.length === 0) {
    addReason('NO_PAIRS', 'pairs list is empty or missing');
  }
  if (input.paired === false || input.unpaired === true) {
    addReason('UNPAIRED_SAMPLE', 'sample set is declared unpaired');
  }

  let validPairCount = 0;
  let invalidPairCount = 0;
  let unpairedCount = 0;
  const loRatio = options.minTravelRatio ?? DEFAULT_TRAVEL_RATIO_MIN;
  const hiRatio = options.maxTravelRatio ?? DEFAULT_TRAVEL_RATIO_MAX;

  for (let i = 0; i < pairs.length; i += 1) {
    const pair = pairs[i];
    if (!isPlainObject(pair)) {
      invalidPairCount += 1;
      addReason('INVALID_PAIR', `pair[${i}] must be an object`, { index: i });
      continue;
    }
    let pairInvalid = false;
    if (pair.valid === false || pair.functionalOk === false || pair.invalid === true) {
      pairInvalid = true;
      addReason('SAMPLE_INVALID', `pair[${i}] is marked invalid/functionalOk=false`, { index: i });
    }
    if (pair.workloadMismatch === true) {
      pairInvalid = true;
      addReason('WORKLOAD_MISMATCH', `pair[${i}] is marked workloadMismatch`, { index: i });
    }
    if (pair.travelRatio !== undefined) {
      if (!isFiniteNumber(pair.travelRatio) || pair.travelRatio < loRatio || pair.travelRatio > hiRatio) {
        pairInvalid = true;
        addReason('WORKLOAD_MISMATCH', `pair[${i}] travelRatio=${String(pair.travelRatio)} outside [${loRatio}, ${hiRatio}]`, { index: i });
      }
    }
    const arms = extractPairArms(pair);
    const declaredUnpaired = pair.unpaired === true || pair.paired === false;
    const missingArm = !armPresent(arms.a) || !armPresent(arms.b);
    if (declaredUnpaired || missingArm) {
      pairInvalid = true;
      unpairedCount += 1;
      addReason('UNPAIRED_SAMPLE', `pair[${i}] is unpaired or missing an arm`, { index: i });
    } else {
      const aRes = validateArm(arms.a, options, `pair[${i}].armA`);
      const bRes = validateArm(arms.b, options, `pair[${i}].armB`);
      if (!aRes.valid || !bRes.valid) {
        pairInvalid = true;
        for (const [label, res] of [['armA', aRes], ['armB', bRes]]) {
          if (res.valid) continue;
          if (res.code === 'WORKLOAD_MISMATCH') {
            addReason('WORKLOAD_MISMATCH', `pair[${i}].${label}: ${res.message}`, { index: i });
          } else if (res.code === 'TRAVEL_MISSING' || res.code === 'TRAVEL_INVALID') {
            addReason(res.code, `pair[${i}].${label}: ${res.message}`, { index: i });
            addReason('SAMPLE_INVALID', `pair[${i}].${label}: ${res.message}`, { index: i });
          } else {
            addReason('SAMPLE_INVALID', `pair[${i}].${label}: ${res.message}`, { index: i });
          }
        }
      } else {
        // 两臂均有合法 travelPx 时，由两臂自行计算对称行程比（落在 [0,1]），防止自报 travelRatio 掩盖悬殊行程。
        const aPx = arms.a.travelPx;
        const bPx = arms.b.travelPx;
        if (isFiniteNumber(aPx) && aPx > 0 && isFiniteNumber(bPx) && bPx > 0) {
          const computedRatio = Math.min(aPx, bPx) / Math.max(aPx, bPx);
          if (computedRatio < loRatio || computedRatio > hiRatio) {
            pairInvalid = true;
            addReason(
              'WORKLOAD_MISMATCH',
              `pair[${i}] computed arm travel ratio ${computedRatio} (armA.travelPx=${aPx}, armB.travelPx=${bPx}) outside [${loRatio}, ${hiRatio}]`,
              { index: i },
            );
          }
        }
      }
    }
    if (pairInvalid) invalidPairCount += 1;
    else validPairCount += 1;
  }

  if (options.minPairs !== undefined) {
    if (!Number.isInteger(options.minPairs) || options.minPairs < 1) {
      addReason('INVALID_OPTIONS', `minPairs must be a positive integer, got ${String(options.minPairs)}`);
    } else if (pairs.length < options.minPairs) {
      addReason('INSUFFICIENT_PAIRS', `pair count ${pairs.length} < minPairs ${options.minPairs}`);
    }
  }

  let nativeList = [];
  const rawNative = input.native ?? input.nativeSamples ?? input.nativeArm;
  if (Array.isArray(rawNative)) nativeList = rawNative;
  else if (rawNative !== undefined && rawNative !== null) nativeList = [rawNative];
  let nativeValidCount = 0;
  let nativeAdjacentCount = 0;
  let nativeUnpairedCount = 0;
  for (let i = 0; i < nativeList.length; i += 1) {
    const sample = nativeList[i];
    const declaredUnpaired = isPlainObject(sample) && (sample.unpaired === true || sample.paired === false);
    if (declaredUnpaired) {
      nativeUnpairedCount += 1;
      addReason('NATIVE_UNPAIRED', `native sample[${i}] is declared unpaired`, { index: i });
      continue;
    }
    if (isPlainObject(sample) && (sample.paired === true || sample.pairId !== undefined)) {
      nativeAdjacentCount += 1;
    }
    const nativeRes = validateNativeSample(sample, options, `native[${i}]`);
    if (!nativeRes.valid) {
      addReason(nativeRes.code, `native sample[${i}] is invalid: ${nativeRes.message}`, { index: i });
      if (nativeRes.code === 'NATIVE_TRAVEL_MISSING' || nativeRes.code === 'NATIVE_ZERO_TRAVEL') {
        addReason('SAMPLE_INVALID', `native sample[${i}] travel validation failed: ${nativeRes.message}`, { index: i });
      }
      continue;
    }
    nativeValidCount += 1;
  }

  const minNativeBase = options.minNativeSamples === undefined ? NATIVE_MIN_SAMPLES : options.minNativeSamples;
  if (!Number.isInteger(minNativeBase) || minNativeBase < 0) {
    addReason('INVALID_OPTIONS', `minNativeSamples must be a non-negative integer, got ${String(options.minNativeSamples)}`);
  }
  const pairFraction = options.nativePairFraction === undefined ? NATIVE_MIN_PAIR_FRACTION : options.nativePairFraction;
  if (!isFiniteNumber(pairFraction) || pairFraction < 0) {
    addReason('INVALID_OPTIONS', `nativePairFraction must be a non-negative finite number, got ${String(options.nativePairFraction)}`);
  }
  const nativeRequired = Math.max(minNativeBase, Math.ceil(pairs.length * pairFraction));
  if (nativeValidCount < nativeRequired) {
    addReason('NATIVE_SAMPLES_INSUFFICIENT', `valid native samples ${nativeValidCount} < required ${nativeRequired} (minNativeSamples=${minNativeBase}, pairs=${pairs.length}, fraction=${pairFraction})`);
  }
  if (options.requireNativePaired === true && nativeAdjacentCount < nativeValidCount) {
    // 已在逐样本里因 paired !== true 被过滤为 invalid；这里补充原因
    if (!reasons.some((r) => r.code === 'NATIVE_UNPAIRED')) {
      addReason('NATIVE_UNPAIRED', 'requireNativePaired=true but some native samples are not paired');
    }
  }
  if (options.minNativeAdjacent !== undefined) {
    if (!Number.isInteger(options.minNativeAdjacent) || options.minNativeAdjacent < 0) {
      addReason('INVALID_OPTIONS', `minNativeAdjacent must be a non-negative integer, got ${String(options.minNativeAdjacent)}`);
    } else if (nativeAdjacentCount < options.minNativeAdjacent) {
      addReason('NATIVE_ADJACENT_INSUFFICIENT', `adjacent paired native samples ${nativeAdjacentCount} < ${options.minNativeAdjacent}`);
    }
  }

  const travelRequired = travelRequiredByOptions(options);
  return {
    valid: reasons.length === 0,
    reasons,
    pairCount: pairs.length,
    validPairCount,
    invalidPairCount,
    unpairedCount,
    nativeCount: nativeList.length,
    nativeValidCount,
    nativeRequired,
    nativeAdjacentCount,
    nativeUnpairedCount,
    travelRequired,
    travelRatioRange: [loRatio, hiRatio],
  };
}

/** evaluateSampleValidity 的别名。 */
export const evaluateValidity = evaluateSampleValidity;
