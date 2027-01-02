/**
 * 干净独占计时窗判定器（docs/06 §4.3，纯 JS browser-safe）。
 *
 * 与 tools/bench-baseline/lock-lib.mjs 的 evaluateWindowValid 对齐：
 * - 使用与 lock-lib 完全一致的 24 个检查键名与默认阈值（probe 比值 [0.75, 1.25]，preLock maxDeviationPct < 25，
 *   锁内/外层 post 漂移比 [0.75, 1.25]，负载 maxLoadPct < 60 等），因此默认策略下 failedChecks 集合可直接与
 *   evaluateWindowValid(outerMeta).failedChecks 逐项对拍。
 * - lock-lib.mjs 依赖 node:path 只能在 Node 侧用，本文件不 import node:*，供浏览器侧报告裁决复用。
 * - 额外传入的 preWindowProbes / postWindowProbes / baselineProbes 只会追加更严格的校验（AND 合并），
 *   绝不会把 outerMeta 已判失败的检查翻转成通过。
 * - policy 只准收紧、绝不放宽：上限取 Math.min、下限与 minSampleCounts 取 Math.max，非法值回退 DEFAULT。
 */

export const DEFAULT_WINDOW_POLICY = Object.freeze({
  probeRatioMin: 0.75,
  probeRatioMax: 1.25,
  preLockProbeMaxDeviationPct: 25,
  driftRatioMin: 0.75,
  driftRatioMax: 1.25,
  maxLoadPct: 60,
  minSampleCounts: Object.freeze({
    'cold-deck': 8,
    'cold-battle': 8,
    'steady-deck': 16,
    'steady-battle': 16,
  }),
});

const safeIsArray = Array.isArray;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !safeIsArray(value);
}

class WindowValidatorError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'WindowValidatorError';
    this.code = 'WINDOW_VALIDATOR_ERROR';
  }
}

function toSafeClampString(value) {
  return String(value);
}

function ratioWithin(value, min, max) {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

const RATIO_DEPTH_LIMIT = 4;

function normalizeRatioList(input, baseline, depth = 0) {
  if (input === undefined || input === null) return null;
  if (depth > RATIO_DEPTH_LIMIT) return [NaN];
  if (isPlainObject(input)) {
    const ratioValues = input.ratioValues;
    if (ratioValues !== undefined) return normalizeRatioList(ratioValues, baseline, depth + 1);
    const ratios = input.ratios;
    if (ratios !== undefined && isPlainObject(ratios)) {
      return normalizeRatioList(Object.values(ratios), baseline, depth + 1);
    }
    const values = input.values;
    if (values !== undefined) {
      return normalizeRawValuesWithBaseline(values, input.baseline ?? baseline);
    }
    const singleValue = input.value;
    if (singleValue !== undefined) {
      return normalizeRawValuesWithBaseline([singleValue], input.baseline ?? baseline);
    }
    return null;
  }
  if (!safeIsArray(input)) {
    if (typeof input === 'number') {
      return [input];
    }
    return null;
  }
  const out = [];
  const len = input.length;
  if (typeof len !== 'number' || !Number.isInteger(len) || len < 0) return [NaN];
  for (let i = 0; i < len; i += 1) {
    const v = input[i];
    if (isPlainObject(v)) {
      const cur = v.primaryUs ?? v.current;
      const cur2 = cur === undefined ? v.value : cur;
      const cur3 = cur2 === undefined ? v.us : cur2;
      const cur4 = cur3 === undefined ? v.throughput : cur3;
      const base = v.baseline ?? v.base;
      if (typeof cur4 !== 'number' || !Number.isFinite(cur4) || typeof base !== 'number' || !Number.isFinite(base) || base <= 0) {
        out.push(NaN);
      } else {
        out.push(cur4 / base);
      }
    } else {
      out.push(v);
    }
  }
  return out;
}

function ownValueOrUndefined(obj, key) {
  if (!hasOwnKey(obj, key)) return undefined;
  return obj[key];
}

function normalizeRawValuesWithBaseline(values, baseline) {
  if (!safeIsArray(values)) return [];
  const len = values.length;
  if (len === 0) return [];
  if (typeof len !== 'number' || !Number.isInteger(len) || len < 0) return [NaN];
  const out = [];
  for (let i = 0; i < len; i += 1) {
    let base;
    if (safeIsArray(baseline)) {
      base = baseline[i];
    } else if (isPlainObject(baseline)) {
      base = baseline.primaryUs ?? baseline.value;
    } else {
      base = baseline;
    }
    const cur = values[i];
    if (typeof cur !== 'number' || !Number.isFinite(cur) || typeof base !== 'number' || !Number.isFinite(base) || base <= 0) {
      out.push(NaN);
    } else {
      out.push(cur / base);
    }
  }
  return out;
}

function ratioListOk(list, p) {
  if (!safeIsArray(list)) return false;
  const len = list.length;
  if (typeof len !== 'number' || !Number.isInteger(len) || len === 0) return false;
  for (let i = 0; i < len; i += 1) {
    if (!ratioWithin(list[i], p.probeRatioMin, p.probeRatioMax)) return false;
  }
  return true;
}

function extraProbeWindowOk(extra, p, baseline) {
  if (extra === undefined || extra === null) return true;
  if (isPlainObject(extra)) {
    const passFlag = ownValueOrUndefined(extra, 'pass');
    if (passFlag !== undefined && passFlag !== true) return false;
  }
  const ratios = normalizeRatioList(extra, baseline);
  if (ratios === null) return false;
  return ratioListOk(ratios, p);
}

const hasOwnKey = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function ownProp(obj, key) {
  if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) return undefined;
  if (!hasOwnKey(obj, key)) return undefined;
  return obj[key];
}

function safeStringify(value) {
  return JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? String(v) : v));
}

function strictNotFalse(meta, key) {
  return ownProp(meta, key) !== false;
}

function isPositiveFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isNonNegativeInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function defineHidden(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: false,
    writable: false,
    configurable: false,
  });
}

/**
 * 只准收紧、绝不放宽的窗口策略解析。
 * - 上限类（probeRatioMax / preLockProbeMaxDeviationPct / driftRatioMax / maxLoadPct）：
 *   有效正有限数取 Math.min(DEFAULT, raw)，非法值回退 DEFAULT。
 * - 下限类（probeRatioMin / driftRatioMin）：
 *   有效正有限数取 Math.max(DEFAULT, raw)，非法值回退 DEFAULT。
 * - minSampleCounts 各项：非负整数取 Math.max(DEFAULT_ITEM, raw)，非法值回退 DEFAULT。
 * 返回值附带非枚举 policyClamped / clampedPolicyKeys / policyClampDetails，
 * 不影响 assert.deepEqual 与对象展开，保持与 lock-lib 默认策略完全同形。
 */
function resolvePolicy(policy) {
  const src = isPlainObject(policy) ? policy : {};
  const def = DEFAULT_WINDOW_POLICY;
  const clampedPolicyKeys = [];
  const policyClampDetails = {};

  const markClamped = (key, requested, applied, reason) => {
    if (!clampedPolicyKeys.includes(key)) clampedPolicyKeys.push(key);
    policyClampDetails[key] = {
      requested: typeof requested === 'number' || typeof requested === 'string' || typeof requested === 'boolean' || requested === null
        ? requested
        : toSafeClampString(requested),
      applied: isPlainObject(applied) ? { ...applied } : applied,
      defaultValue: key.startsWith('minSampleCounts.')
        ? def.minSampleCounts[key.slice('minSampleCounts.'.length)]
        : def[key],
      reason,
    };
  };

  const resolveUpper = (key) => {
    const d = def[key];
    const raw = hasOwnKey(src, key) ? src[key] : undefined;
    if (raw === undefined) return d;
    if (!isPositiveFinite(raw)) {
      markClamped(key, raw, d, 'invalid-value-fallback-default');
      return d;
    }
    const applied = Math.min(d, raw);
    if (applied !== raw) markClamped(key, raw, applied, 'relaxation-clamped-to-default');
    return applied;
  };

  const resolveLower = (key) => {
    const d = def[key];
    const raw = hasOwnKey(src, key) ? src[key] : undefined;
    if (raw === undefined) return d;
    if (!isPositiveFinite(raw)) {
      markClamped(key, raw, d, 'invalid-value-fallback-default');
      return d;
    }
    const applied = Math.max(d, raw);
    if (applied !== raw) markClamped(key, raw, applied, 'relaxation-clamped-to-default');
    return applied;
  };

  const srcCountsRaw = hasOwnKey(src, 'minSampleCounts') ? src.minSampleCounts : undefined;
  const srcCounts = isPlainObject(srcCountsRaw) ? srcCountsRaw : null;
  if (hasOwnKey(src, 'minSampleCounts') && srcCountsRaw !== undefined && srcCounts === null) {
    markClamped('minSampleCounts', srcCountsRaw, def.minSampleCounts, 'invalid-container-fallback-default');
  }
  const minSampleCounts = {};
  for (const block of Object.keys(def.minSampleCounts)) {
    const d = def.minSampleCounts[block];
    const raw = srcCounts && hasOwnKey(srcCounts, block) ? srcCounts[block] : undefined;
    if (raw === undefined) {
      minSampleCounts[block] = d;
      continue;
    }
    if (!isNonNegativeInt(raw)) {
      minSampleCounts[block] = d;
      markClamped(`minSampleCounts.${block}`, raw, d, 'invalid-value-fallback-default');
      markClamped('minSampleCounts', srcCountsRaw, minSampleCounts, 'item-clamped');
      continue;
    }
    const applied = Math.max(d, raw);
    minSampleCounts[block] = applied;
    if (applied !== raw) {
      markClamped(`minSampleCounts.${block}`, raw, applied, 'relaxation-clamped-to-default');
      markClamped('minSampleCounts', srcCountsRaw, minSampleCounts, 'item-clamped');
    }
  }

  const resolved = {
    probeRatioMin: resolveLower('probeRatioMin'),
    probeRatioMax: resolveUpper('probeRatioMax'),
    preLockProbeMaxDeviationPct: resolveUpper('preLockProbeMaxDeviationPct'),
    driftRatioMin: resolveLower('driftRatioMin'),
    driftRatioMax: resolveUpper('driftRatioMax'),
    maxLoadPct: resolveUpper('maxLoadPct'),
    minSampleCounts,
  };

  defineHidden(resolved, 'policyClamped', clampedPolicyKeys.length > 0);
  defineHidden(resolved, 'clampedPolicyKeys', clampedPolicyKeys);
  defineHidden(resolved, 'policyClampDetails', policyClampDetails);
  return resolved;
}

/**
 * 判定干净窗是否满足 windowValid=true。
 * @param {{ outerMeta?: object, preWindowProbes?: object|number[], postWindowProbes?: object|number[], baselineProbes?: object|number|number[], policy?: object }} [input]
 * @param {{ policy?: object }} [options]
 * @returns {{ windowValid: boolean, failedChecks: string[], checks: Record<string, boolean>, reasons: Array<{check: string, message: string}>, windowValidFailedChecks: string[] }}
 */
export function evaluateCleanWindow(input = {}, options = {}) {
  try {
    return evaluateCleanWindowImpl(input, options);
  } catch (err) {
    if (err instanceof WindowValidatorError) throw err;
    throw new WindowValidatorError('window validation failed', { cause: err });
  }
}

function evaluateCleanWindowImpl(input, options) {
  const spec = isPlainObject(input) ? input : {};
  const opts = isPlainObject(options) ? options : {};
  const mRaw = ownProp(spec, 'outerMeta');
  const m = isPlainObject(mRaw) ? mRaw : {};
  const optsPolicy = ownProp(opts, 'policy');
  const specPolicy = ownProp(spec, 'policy');
  const p = resolvePolicy(optsPolicy !== undefined && optsPolicy !== null ? optsPolicy : specPolicy);
  const checks = {};

  checks.drainTimedOutFalse = ownProp(m, 'drainTimedOut') === false;
  checks.slotsBeforeLockZero = ownProp(m, 'slotsBeforeLock') === 0;
  checks.preSlotsBeforeLockZero = ownProp(m, 'preSlotsBeforeLock') === 0;
  checks.preChromeCountZero = ownProp(m, 'preChromeCount') === 0;
  checks.postChromeCountZero = ownProp(m, 'postChromeCount') === 0;
  const lockCreatedByWrapperRaw = ownProp(m, 'lockCreatedByWrapper');
  checks.lockCreatedByWrapper = lockCreatedByWrapperRaw === true;
  const lockMissing = ownProp(m, 'lockMissingDuringRunCount');
  const outerLockMissing = ownProp(m, 'outerLockMissingCount');
  checks.lockHeldThroughout = (ownProp(m, 'lockHeldThroughout') === true || ownProp(m, 'lockHeldThroughoutOuterRun') === true)
    && (lockMissing === 0 || lockMissing === undefined)
    && (outerLockMissing === 0 || outerLockMissing === undefined);
  checks.lockMissingDuringRunCountZero = (lockMissing ?? 0) === 0
    && (outerLockMissing ?? 0) === 0;
  checks.lockReleased = ownProp(m, 'lockReleased') === true;
  checks.lockExistsAfterReleaseFalse = ownProp(m, 'lockExistsAfterRelease') === false;
  checks.postSlotsBeforeReleaseZero = (ownProp(m, 'postSlotsBeforeRelease') ?? 0) === 0;
  checks.contextsClosedCleanly = (ownProp(m, 'contextsOpenAtEnd') ?? -1) === 0
    && (ownProp(m, 'openContextsAfterClose') ?? -1) === 0
    && (ownProp(m, 'contextLeakMax') ?? -1) === 0
    && ownProp(m, 'contextTrackingValid') === true;
  checks.foreignChromeMaxZero = ownProp(m, 'foreignChromeMax') === 0;
  checks.foreignAccountingConsistent = strictNotFalse(m, 'foreignAccountingConsistent');
  checks.scriptExitCodeZero = ownProp(m, 'scriptExitCode') === 0;
  checks.pageErrorsTotalZero = ownProp(m, 'pageErrorsTotal') === 0;
  checks.functionalPass = ownProp(m, 'functionalPass') === true;

  const mProbes = ownProp(m, 'probes');
  const probes = isPlainObject(mProbes) ? mProbes : {};
  const baseline = ownProp(spec, 'baselineProbes');
  const baselineRatiosRaw = isPlainObject(baseline) ? ownProp(baseline, 'ratioValues') : undefined;
  const baselineRatios = baselineRatiosRaw !== undefined && safeIsArray(baselineRatiosRaw)
    ? baselineRatiosRaw
    : undefined;

  const preWindow = ownProp(probes, 'preWindow');
  const postWindow = ownProp(probes, 'postWindow');
  const preLockProbe = ownProp(probes, 'preLock');

  const preWindowRatiosRaw = preWindow ? ownProp(preWindow, 'ratioValues') : undefined;
  const preWindowRatiosMeta = preWindowRatiosRaw !== undefined && safeIsArray(preWindowRatiosRaw)
    ? preWindowRatiosRaw
    : [];
  const postWindowRatiosRaw = postWindow ? ownProp(postWindow, 'ratioValues') : undefined;
  const postWindowRatiosMeta = postWindowRatiosRaw !== undefined && safeIsArray(postWindowRatiosRaw)
    ? postWindowRatiosRaw
    : [];

  let preWindowOk = !!preWindow && ownProp(preWindow, 'pass') === true
    && ratioListOk(preWindowRatiosMeta, p);
  let postWindowOk = !!postWindow && ownProp(postWindow, 'pass') === true
    && ratioListOk(postWindowRatiosMeta, p);

  // 仅当 outerMeta 未提供整个 probes 容器时才允许用独立参数补齐；
  // 若 outerMeta.probes 已提供但缺 preWindow/ratioValues，按 outerMeta 原样判 false（与 lock-lib 一致），
  // 其余情况下独立参数只作为附加 AND 约束，绝不洗绿 outerMeta。
  const specPreWindowProbes = ownProp(spec, 'preWindowProbes');
  const specPostWindowProbes = ownProp(spec, 'postWindowProbes');
  if (!mProbes && !preWindow && specPreWindowProbes !== undefined && specPreWindowProbes !== null) {
    const extraRatios = normalizeRatioList(specPreWindowProbes, isPlainObject(baseline) ? ownProp(baseline, 'preWindow') : baseline);
    const prePassRaw = isPlainObject(specPreWindowProbes) ? ownProp(specPreWindowProbes, 'pass') : undefined;
    const extraPassFlag = isPlainObject(specPreWindowProbes)
      ? (prePassRaw === undefined || prePassRaw === true)
      : true;
    preWindowOk = extraPassFlag && ratioListOk(extraRatios, p);
  }
  if (!mProbes && !postWindow && specPostWindowProbes !== undefined && specPostWindowProbes !== null) {
    const extraRatios = normalizeRatioList(specPostWindowProbes, isPlainObject(baseline) ? ownProp(baseline, 'postWindow') : baseline);
    const postPassRaw = isPlainObject(specPostWindowProbes) ? ownProp(specPostWindowProbes, 'pass') : undefined;
    const extraPassFlag = isPlainObject(specPostWindowProbes)
      ? (postPassRaw === undefined || postPassRaw === true)
      : true;
    postWindowOk = extraPassFlag && ratioListOk(extraRatios, p);
  }

  preWindowOk = preWindowOk && extraProbeWindowOk(
    specPreWindowProbes,
    p,
    isPlainObject(baseline) ? ownProp(baseline, 'preWindow') : (baselineRatios || baseline),
  );
  postWindowOk = postWindowOk && extraProbeWindowOk(
    specPostWindowProbes,
    p,
    isPlainObject(baseline) ? ownProp(baseline, 'postWindow') : (baselineRatios || baseline),
  );

  let preLockOk;
  if (!preLockProbe) {
    preLockOk = ownProp(m, 'preLockProbeRequired') !== true;
  } else {
    const preLockRatiosRaw = ownProp(preLockProbe, 'ratioValues');
    const preLockRatios = preLockRatiosRaw !== undefined && safeIsArray(preLockRatiosRaw) ? preLockRatiosRaw : [];
    const preLockDev = ownProp(preLockProbe, 'maxDeviationPct');
    const preLockPassRaw = ownProp(preLockProbe, 'pass');
    preLockOk = (preLockPassRaw === undefined || preLockPassRaw === true)
      && preLockDev !== null
      && preLockDev !== undefined
      && typeof preLockDev === 'number'
      && Number.isFinite(preLockDev)
      && Math.abs(preLockDev) < p.preLockProbeMaxDeviationPct
      && ratioListOk(preLockRatios, p);
  }

  const inLockDrift = ownProp(m, 'inLockPostDriftRatio') ?? ownProp(m, 'postDriftRatio');
  const outerDrift = ownProp(m, 'outerPostDriftRatio') ?? ownProp(m, 'postDriftRatio');
  const inLockDriftOk = ratioWithin(inLockDrift, p.driftRatioMin, p.driftRatioMax);
  const outerDriftOk = ratioWithin(outerDrift, p.driftRatioMin, p.driftRatioMax);

  checks.probesPass = strictNotFalse(m, 'probesPass') && preWindowOk && postWindowOk && preLockOk;
  checks.preWindowProbeWithin25Pct = preWindowOk;
  checks.postWindowProbeWithin25Pct = postWindowOk;
  checks.preLockProbeWithinThreshold = preLockOk;
  checks.postDriftWithinThreshold = inLockDriftOk && outerDriftOk;

  const maxLoad = ownProp(m, 'maxLoadPctObserved');
  checks.allLoadsOk = maxLoad === null || maxLoad === undefined
    ? strictNotFalse(m, 'allLoadsOk')
    : typeof maxLoad === 'number' && Number.isFinite(maxLoad) && maxLoad >= 0 && maxLoad < p.maxLoadPct && strictNotFalse(m, 'allLoadsOk');

  const sampleCountsRaw = ownProp(m, 'sampleCounts');
  const sampleCounts = isPlainObject(sampleCountsRaw) ? sampleCountsRaw : {};
  checks.sampleCountsMeetMinimum = Object.keys(p.minSampleCounts).every((block) => {
    const minN = p.minSampleCounts[block];
    if (!hasOwnKey(sampleCounts, block)) return 0 >= minN;
    const observed = sampleCounts[block];
    return (typeof observed === 'number' && Number.isFinite(observed) ? observed : 0) >= minN;
  });

  const failedChecks = Object.keys(checks).filter((key) => !checks[key]);
  const reasons = failedChecks.map((check) => ({
    check,
    message: `${check} 未满足（实测=${safeStringify(readCheckEvidence(check, m))}）`,
  }));

  const result = {
    windowValid: failedChecks.length === 0,
    failedChecks,
    windowValidFailedChecks: failedChecks.slice(),
    checks,
    reasons,
    exclusiveWindow: lockCreatedByWrapperRaw === true
      && (ownProp(m, 'lockHeldThroughout') === true || ownProp(m, 'lockHeldThroughoutOuterRun') === true)
      && (lockMissing ?? 0) === 0
      && (outerLockMissing ?? 0) === 0,
  };
  defineHidden(result, 'policyClamped', p.policyClamped === true);
  defineHidden(result, 'clampedPolicyKeys', Array.isArray(p.clampedPolicyKeys) ? p.clampedPolicyKeys.slice() : []);
  defineHidden(result, 'policyClampDetails', p.policyClampDetails || {});
  defineHidden(result, 'policy', p);
  return result;
}

function readCheckEvidence(check, m) {
  switch (check) {
    case 'drainTimedOutFalse': return ownProp(m, 'drainTimedOut');
    case 'slotsBeforeLockZero': return ownProp(m, 'slotsBeforeLock');
    case 'preSlotsBeforeLockZero': return ownProp(m, 'preSlotsBeforeLock');
    case 'preChromeCountZero': return ownProp(m, 'preChromeCount');
    case 'postChromeCountZero': return ownProp(m, 'postChromeCount');
    case 'lockCreatedByWrapper': return ownProp(m, 'lockCreatedByWrapper');
    case 'lockHeldThroughout': return ownProp(m, 'lockHeldThroughout') ?? ownProp(m, 'lockHeldThroughoutOuterRun');
    case 'lockMissingDuringRunCountZero': return { lockMissingDuringRunCount: ownProp(m, 'lockMissingDuringRunCount'), outerLockMissingCount: ownProp(m, 'outerLockMissingCount') };
    case 'lockReleased': return ownProp(m, 'lockReleased');
    case 'lockExistsAfterReleaseFalse': return ownProp(m, 'lockExistsAfterRelease');
    case 'postSlotsBeforeReleaseZero': return ownProp(m, 'postSlotsBeforeRelease');
    case 'contextsClosedCleanly': return { contextsOpenAtEnd: ownProp(m, 'contextsOpenAtEnd'), openContextsAfterClose: ownProp(m, 'openContextsAfterClose'), contextLeakMax: ownProp(m, 'contextLeakMax'), contextTrackingValid: ownProp(m, 'contextTrackingValid') };
    case 'foreignChromeMaxZero': return ownProp(m, 'foreignChromeMax');
    case 'foreignAccountingConsistent': return ownProp(m, 'foreignAccountingConsistent');
    case 'scriptExitCodeZero': return ownProp(m, 'scriptExitCode');
    case 'pageErrorsTotalZero': return ownProp(m, 'pageErrorsTotal');
    case 'functionalPass': return ownProp(m, 'functionalPass');
    case 'probesPass': return ownProp(m, 'probesPass');
    case 'allLoadsOk': return { maxLoadPctObserved: ownProp(m, 'maxLoadPctObserved'), allLoadsOk: ownProp(m, 'allLoadsOk') };
    case 'sampleCountsMeetMinimum': return undefined;
    default: return undefined;
  }
}
