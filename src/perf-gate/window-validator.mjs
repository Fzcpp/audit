/**
 * 干净独占计时窗判定器（docs/06 §4.3，纯 JS browser-safe）。
 *
 * 与 tools/bench-baseline/lock-lib.mjs 的 evaluateWindowValid 对齐：
 * - 使用同一组 25 个检查键名与阈值（probe 比值 [0.75, 1.25]，preLock maxDeviationPct < 25，
 *   锁内/外层 post 漂移比 [0.75, 1.25]，负载 maxLoadPct < 60 等），因此 failedChecks 集合可直接与
 *   evaluateWindowValid(outerMeta).failedChecks 逐项对拍。
 * - lock-lib.mjs 依赖 node:path 只能在 Node 侧用，本文件不 import node:*，供浏览器侧报告裁决复用。
 * - 额外传入的 preWindowProbes / postWindowProbes / baselineProbes 只会追加更严格的校验（AND 合并），
 *   绝不会把 outerMeta 已判失败的检查翻转成通过。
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

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function ratioWithin(value, min, max) {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

function normalizeRatioList(input, baseline) {
  if (input === undefined || input === null) return null;
  if (isPlainObject(input)) {
    if (input.ratioValues !== undefined) return normalizeRatioList(input.ratioValues);
    if (input.ratios !== undefined && isPlainObject(input.ratios)) {
      return normalizeRatioList(Object.values(input.ratios));
    }
    if (input.values !== undefined) return normalizeRawValuesWithBaseline(input.values, input.baseline ?? baseline);
    if (input.value !== undefined) return normalizeRawValuesWithBaseline([input.value], input.baseline ?? baseline);
    return null;
  }
  if (!Array.isArray(input)) {
    if (typeof input === 'number') {
      return [input];
    }
    return null;
  }
  const out = [];
  for (let i = 0; i < input.length; i += 1) {
    const v = input[i];
    if (isPlainObject(v)) {
      const current = v.primaryUs ?? v.current ?? v.value ?? v.us ?? v.throughput;
      const base = v.baseline ?? v.base;
      if (typeof current !== 'number' || !Number.isFinite(current) || typeof base !== 'number' || !Number.isFinite(base) || base <= 0) {
        out.push(NaN);
      } else {
        out.push(current / base);
      }
    } else {
      out.push(v);
    }
  }
  return out;
}

function normalizeRawValuesWithBaseline(values, baseline) {
  if (!Array.isArray(values) || values.length === 0) return [];
  const out = [];
  for (let i = 0; i < values.length; i += 1) {
    const base = Array.isArray(baseline) ? baseline[i] : (isPlainObject(baseline) ? baseline.primaryUs ?? baseline.value : baseline);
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
  return Array.isArray(list) && list.length > 0
    && list.every((r) => ratioWithin(r, p.probeRatioMin, p.probeRatioMax));
}

function extraProbeWindowOk(extra, p, baseline) {
  if (extra === undefined || extra === null) return true;
  if (isPlainObject(extra) && extra.pass === false) return false;
  const ratios = normalizeRatioList(extra, baseline);
  if (ratios === null) return false;
  return ratioListOk(ratios, p);
}

function resolvePolicy(policy) {
  const src = isPlainObject(policy) ? policy : {};
  const minSampleCounts = {
    ...DEFAULT_WINDOW_POLICY.minSampleCounts,
    ...(isPlainObject(src.minSampleCounts) ? src.minSampleCounts : {}),
  };
  return {
    ...DEFAULT_WINDOW_POLICY,
    ...src,
    minSampleCounts,
  };
}

/**
 * 判定干净窗是否满足 windowValid=true。
 * @param {{ outerMeta?: object, preWindowProbes?: object|number[], postWindowProbes?: object|number[], baselineProbes?: object|number|number[], policy?: object }} [input]
 * @param {{ policy?: object }} [options]
 * @returns {{ windowValid: boolean, failedChecks: string[], checks: Record<string, boolean>, reasons: Array<{check: string, message: string}>, windowValidFailedChecks: string[] }}
 */
export function evaluateCleanWindow(input = {}, options = {}) {
  const spec = isPlainObject(input) ? input : {};
  const opts = isPlainObject(options) ? options : {};
  const m = isPlainObject(spec.outerMeta) ? spec.outerMeta : {};
  const p = resolvePolicy(opts.policy || spec.policy);
  const checks = {};

  checks.drainTimedOutFalse = m.drainTimedOut === false;
  checks.slotsBeforeLockZero = m.slotsBeforeLock === 0;
  checks.preSlotsBeforeLockZero = m.preSlotsBeforeLock === 0;
  checks.preChromeCountZero = m.preChromeCount === 0;
  checks.postChromeCountZero = m.postChromeCount === 0;
  checks.lockCreatedByWrapper = m.lockCreatedByWrapper === true;
  checks.lockHeldThroughout = (m.lockHeldThroughout === true || m.lockHeldThroughoutOuterRun === true)
    && (m.lockMissingDuringRunCount === 0 || m.lockMissingDuringRunCount === undefined)
    && (m.outerLockMissingCount === 0 || m.outerLockMissingCount === undefined);
  checks.lockMissingDuringRunCountZero = (m.lockMissingDuringRunCount ?? 0) === 0
    && (m.outerLockMissingCount ?? 0) === 0;
  checks.lockReleased = m.lockReleased === true;
  checks.lockExistsAfterReleaseFalse = m.lockExistsAfterRelease === false;
  checks.postSlotsBeforeReleaseZero = (m.postSlotsBeforeRelease ?? 0) === 0;
  checks.contextsClosedCleanly = (m.contextsOpenAtEnd ?? -1) === 0
    && (m.openContextsAfterClose ?? -1) === 0
    && (m.contextLeakMax ?? -1) === 0
    && m.contextTrackingValid === true;
  checks.foreignChromeMaxZero = m.foreignChromeMax === 0;
  checks.foreignAccountingConsistent = m.foreignAccountingConsistent !== false;
  checks.scriptExitCodeZero = m.scriptExitCode === 0;
  checks.pageErrorsTotalZero = m.pageErrorsTotal === 0;
  checks.functionalPass = m.functionalPass === true;

  const probes = isPlainObject(m.probes) ? m.probes : {};
  const baseline = spec.baselineProbes;
  const baselineRatios = isPlainObject(baseline) && Array.isArray(baseline.ratioValues)
    ? baseline.ratioValues
    : undefined;

  const preWindow = probes.preWindow;
  const postWindow = probes.postWindow;
  const preLockProbe = probes.preLock;

  const preWindowRatiosMeta = preWindow && Array.isArray(preWindow.ratioValues)
    ? preWindow.ratioValues
    : [];
  const postWindowRatiosMeta = postWindow && Array.isArray(postWindow.ratioValues)
    ? postWindow.ratioValues
    : [];

  let preWindowOk = !!preWindow && preWindow.pass === true
    && ratioListOk(preWindowRatiosMeta, p);
  let postWindowOk = !!postWindow && postWindow.pass === true
    && ratioListOk(postWindowRatiosMeta, p);

  // 仅当 outerMeta 未提供整个 probes 容器时才允许用独立参数补齐；
  // 若 outerMeta.probes 已提供但缺 preWindow/ratioValues，按 outerMeta 原样判 false（与 lock-lib 一致），
  // 其余情况下独立参数只作为附加 AND 约束，绝不洗绿 outerMeta。
  if (!m.probes && !preWindow && spec.preWindowProbes !== undefined && spec.preWindowProbes !== null) {
    const extraRatios = normalizeRatioList(spec.preWindowProbes, isPlainObject(baseline) ? baseline.preWindow : baseline);
    const extraPassFlag = isPlainObject(spec.preWindowProbes) ? spec.preWindowProbes.pass !== false : true;
    preWindowOk = extraPassFlag && ratioListOk(extraRatios, p);
  }
  if (!m.probes && !postWindow && spec.postWindowProbes !== undefined && spec.postWindowProbes !== null) {
    const extraRatios = normalizeRatioList(spec.postWindowProbes, isPlainObject(baseline) ? baseline.postWindow : baseline);
    const extraPassFlag = isPlainObject(spec.postWindowProbes) ? spec.postWindowProbes.pass !== false : true;
    postWindowOk = extraPassFlag && ratioListOk(extraRatios, p);
  }

  preWindowOk = preWindowOk && extraProbeWindowOk(
    spec.preWindowProbes,
    p,
    isPlainObject(baseline) ? baseline.preWindow : (baselineRatios || baseline),
  );
  postWindowOk = postWindowOk && extraProbeWindowOk(
    spec.postWindowProbes,
    p,
    isPlainObject(baseline) ? baseline.postWindow : (baselineRatios || baseline),
  );

  let preLockOk;
  if (!preLockProbe) {
    preLockOk = m.preLockProbeRequired !== true;
  } else {
    const preLockRatios = Array.isArray(preLockProbe.ratioValues) ? preLockProbe.ratioValues : [];
    preLockOk = preLockProbe.maxDeviationPct !== null
      && preLockProbe.maxDeviationPct !== undefined
      && typeof preLockProbe.maxDeviationPct === 'number'
      && Number.isFinite(preLockProbe.maxDeviationPct)
      && Math.abs(preLockProbe.maxDeviationPct) < p.preLockProbeMaxDeviationPct
      && ratioListOk(preLockRatios, p);
  }

  const inLockDrift = m.inLockPostDriftRatio ?? m.postDriftRatio;
  const outerDrift = m.outerPostDriftRatio ?? m.postDriftRatio;
  const inLockDriftOk = ratioWithin(inLockDrift, p.driftRatioMin, p.driftRatioMax);
  const outerDriftOk = ratioWithin(outerDrift, p.driftRatioMin, p.driftRatioMax);

  checks.probesPass = m.probesPass !== false && preWindowOk && postWindowOk && preLockOk;
  checks.preWindowProbeWithin25Pct = preWindowOk;
  checks.postWindowProbeWithin25Pct = postWindowOk;
  checks.preLockProbeWithinThreshold = preLockOk;
  checks.postDriftWithinThreshold = inLockDriftOk && outerDriftOk;

  const maxLoad = m.maxLoadPctObserved;
  checks.allLoadsOk = maxLoad === null || maxLoad === undefined
    ? m.allLoadsOk !== false
    : typeof maxLoad === 'number' && Number.isFinite(maxLoad) && maxLoad < p.maxLoadPct && m.allLoadsOk !== false;

  const sampleCounts = isPlainObject(m.sampleCounts) ? m.sampleCounts : {};
  checks.sampleCountsMeetMinimum = Object.entries(p.minSampleCounts).every(
    ([block, minN]) => (typeof sampleCounts[block] === 'number' ? sampleCounts[block] : 0) >= minN,
  );

  const failedChecks = Object.keys(checks).filter((key) => !checks[key]);
  const reasons = failedChecks.map((check) => ({
    check,
    message: `${check} 未满足（实测=${JSON.stringify(readCheckEvidence(check, m))}）`,
  }));

  return {
    windowValid: failedChecks.length === 0,
    failedChecks,
    windowValidFailedChecks: failedChecks.slice(),
    checks,
    reasons,
    exclusiveWindow: m.lockCreatedByWrapper === true
      && (m.lockHeldThroughout === true || m.lockHeldThroughoutOuterRun === true)
      && (m.lockMissingDuringRunCount ?? 0) === 0
      && (m.outerLockMissingCount ?? 0) === 0,
  };
}

function readCheckEvidence(check, m) {
  switch (check) {
    case 'drainTimedOutFalse': return m.drainTimedOut;
    case 'slotsBeforeLockZero': return m.slotsBeforeLock;
    case 'preSlotsBeforeLockZero': return m.preSlotsBeforeLock;
    case 'preChromeCountZero': return m.preChromeCount;
    case 'postChromeCountZero': return m.postChromeCount;
    case 'lockCreatedByWrapper': return m.lockCreatedByWrapper;
    case 'lockHeldThroughout': return m.lockHeldThroughout ?? m.lockHeldThroughoutOuterRun;
    case 'lockMissingDuringRunCountZero': return { lockMissingDuringRunCount: m.lockMissingDuringRunCount, outerLockMissingCount: m.outerLockMissingCount };
    case 'lockReleased': return m.lockReleased;
    case 'lockExistsAfterReleaseFalse': return m.lockExistsAfterRelease;
    case 'postSlotsBeforeReleaseZero': return m.postSlotsBeforeRelease;
    case 'contextsClosedCleanly': return { contextsOpenAtEnd: m.contextsOpenAtEnd, openContextsAfterClose: m.openContextsAfterClose, contextLeakMax: m.contextLeakMax, contextTrackingValid: m.contextTrackingValid };
    case 'foreignChromeMaxZero': return m.foreignChromeMax;
    case 'foreignAccountingConsistent': return m.foreignAccountingConsistent;
    case 'scriptExitCodeZero': return m.scriptExitCode;
    case 'pageErrorsTotalZero': return m.pageErrorsTotal;
    case 'functionalPass': return m.functionalPass;
    case 'probesPass': return m.probesPass;
    case 'allLoadsOk': return { maxLoadPctObserved: m.maxLoadPctObserved, allLoadsOk: m.allLoadsOk };
    case 'sampleCountsMeetMinimum': return m.sampleCounts;
    default: return undefined;
  }
}
