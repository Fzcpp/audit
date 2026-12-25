import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RENDER_BOX_TOLERANCE_PX,
  INTERNAL_MAX_DELTA,
  NATIVE_MIN_SAMPLES,
  DEFAULT_TRAVEL_RATIO_MIN,
  DEFAULT_TRAVEL_RATIO_MAX,
  VS_CHROME_THRESHOLDS,
  computeBoxDelta,
  resolveMetric,
  evaluateBudget,
  evaluateGate,
  evaluateRenderChecks,
  evaluateSampleValidity,
  evaluateValidity,
} from '../../tools/harness/gate-checks.mjs';
import { buildReportMetrics } from '../../tools/harness/metrics-adapter.mjs';

const FAILURE_CODES = (result) => result.failures.map((f) => f.code);
const approx = (actual, expected, eps = 1e-9) => {
  assert.equal(typeof actual, 'number');
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${expected}, got ${actual}`);
};

function makeMetrics() {
  return {
    sampleCount: 10,
    windowValid: true,
    metrics: {
      frameMs: { mean: 18, p50: 17, p95: 22, max: 25, min: 12, validCount: 10, count: 10, nullCount: 0, nonFiniteCount: 0, invalidCount: 0 },
      drawMs: { mean: 1.5, p95: 2.0, max: 2.5, min: 1, validCount: 10, count: 10, nullCount: 0, nonFiniteCount: 0, invalidCount: 0 },
      kernelStepCalls: { mean: 0, p95: 0, max: 0, min: 0, validCount: 10, count: 10, nullCount: 0, nonFiniteCount: 0, invalidCount: 0 },
      zeroSamples: { mean: null, p95: null, max: null, min: null, validCount: 0, count: 0, nullCount: 0, nonFiniteCount: 0, invalidCount: 0 },
      nullValue: { mean: null, p95: null, max: null, min: null, validCount: 2, count: 2, nullCount: 2, nonFiniteCount: 0, invalidCount: 2 },
      nanValue: { mean: NaN, p95: NaN, max: NaN, min: NaN, validCount: 1, count: 1, nullCount: 0, nonFiniteCount: 1, invalidCount: 1 },
      poisoned: { mean: 5, p95: 5, max: 5, min: 4, validCount: 4, count: 5, nullCount: 0, nonFiniteCount: 1, invalidCount: 1 },
      negativeMetric: { mean: -1, p95: 1, max: 1, min: -1, validCount: 5, count: 5, nullCount: 0, nonFiniteCount: 0, invalidCount: 0 },
      negativeMin: { mean: 2, p95: 2, max: 2, min: -1, validCount: 5, count: 5, nullCount: 0, nonFiniteCount: 0, invalidCount: 0 },
      fewSamples: { mean: 5, p95: 5, max: 5, min: 5, validCount: 2, count: 2, nullCount: 0, nonFiniteCount: 0, invalidCount: 0 },
      partialNull: { mean: 10, p95: 10, max: 10, min: 10, validCount: 5, count: 10, nullCount: 5, nonFiniteCount: 0, invalidCount: 5 },
    },
  };
}

// ---------------------------------------------------------------------------
// computeBoxDelta
// ---------------------------------------------------------------------------

test('computeBoxDelta：keyed 配对（与数组顺序无关）、比较 w/h、容差 0.5px、baselineKnownDiff 扣减', () => {
  assert.equal(RENDER_BOX_TOLERANCE_PX, 0.5);
  const ref = [
    { key: 'card-1', x: 10, y: 20, w: 100, h: 140 },
    { key: 'card-2', x: 120, y: 20, w: 100, h: 140 },
  ];
  const candReordered = [
    { key: 'card-2', x: 120, y: 20, w: 100, h: 140 },
    { key: 'card-1', x: 10, y: 20, w: 100, h: 140 },
  ];
  const zero = computeBoxDelta(ref, candReordered);
  assert.equal(zero.ok, true);
  assert.equal(zero.compared, 2);
  assert.equal(zero.maxBoxDelta, 0);
  assert.equal(zero.excessMaxBoxDelta, 0);
  assert.equal(zero.rectDiffCount, 0);
  assert.equal(zero.suspect, false);

  // 只改 w（旧 perf-cases 漏比项）也必须被抓到
  const wider = candReordered.map((b) => (b.key === 'card-1' ? { ...b, w: 100.75 } : b));
  const wDiff = computeBoxDelta(ref, wider);
  assert.equal(wDiff.ok, true);
  assert.equal(wDiff.maxBoxDelta, 0.75);
  assert.equal(wDiff.excessMaxBoxDelta, 0.75);
  assert.equal(wDiff.rectDiffCount, 1);
  assert.equal(wDiff.rawRectDiffCount, 1);
  assert.equal(wDiff.suspect, true);

  // 恰为 0.5px：不超过容差 → 不算 suspect
  const half = candReordered.map((b) => (b.key === 'card-1' ? { ...b, h: 140.5 } : b));
  const halfRes = computeBoxDelta(ref, half);
  assert.equal(halfRes.ok, true);
  assert.equal(halfRes.maxBoxDelta, 0.5);
  assert.equal(halfRes.rectDiffCount, 0);
  assert.equal(halfRes.rawRectDiffCount, 0);
  assert.equal(halfRes.suspect, false);

  // baselineKnownBoxDelta 扣减：原始 0.9px，已知差异 0.5px → 超出 0.4px ≤ 0.5 → 不 suspect
  const known = computeBoxDelta(ref, candReordered.map((b) => (b.key === 'card-1' ? { ...b, x: 10.9 } : b)), { baselineKnownBoxDelta: 0.5 });
  assert.equal(known.ok, true);
  approx(known.maxBoxDelta, 0.9);
  approx(known.excessMaxBoxDelta, 0.4);
  assert.equal(known.rectDiffCount, 0);
  assert.equal(known.rawRectDiffCount, 1);
  assert.equal(known.suspect, false);
});

test('computeBoxDelta：空集合/缺 key/重复 key/数量不等/非法坐标/非法容差全部明确失败（绝不 null 放行）', () => {
  const empty = computeBoxDelta([], [{ key: 'a', x: 0, y: 0, w: 1, h: 1 }]);
  assert.equal(empty.ok, false);
  assert.equal(empty.error, 'EMPTY_BOX_SET');
  assert.equal(empty.maxBoxDelta, null);
  assert.equal(computeBoxDelta([], []).error, 'EMPTY_BOX_SET');

  const missingKey = computeBoxDelta([{ x: 0, y: 0, w: 1, h: 1 }], [{ key: 'a', x: 0, y: 0, w: 1, h: 1 }]);
  assert.equal(missingKey.ok, false);
  assert.equal(missingKey.error, 'BOX_KEY_MISSING');

  const dup = computeBoxDelta(
    [{ key: 'a', x: 0, y: 0, w: 1, h: 1 }, { key: 'a', x: 1, y: 0, w: 1, h: 1 }],
    [{ key: 'a', x: 0, y: 0, w: 1, h: 1 }],
  );
  assert.equal(dup.ok, false);
  assert.equal(dup.error, 'DUPLICATE_BOX_KEY');

  const mismatch = computeBoxDelta(
    [{ key: 'a', x: 0, y: 0, w: 1, h: 1 }, { key: 'b', x: 0, y: 0, w: 1, h: 1 }],
    [{ key: 'a', x: 0, y: 0, w: 1, h: 1 }, { key: 'c', x: 0, y: 0, w: 1, h: 1 }],
  );
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error, 'BOX_SET_MISMATCH');
  assert.deepEqual(mismatch.onlyReference, ['b']);
  assert.deepEqual(mismatch.onlyCandidate, ['c']);

  const short = computeBoxDelta(
    [{ key: 'a', x: 0, y: 0, w: 1, h: 1 }, { key: 'b', x: 0, y: 0, w: 1, h: 1 }],
    [{ key: 'a', x: 0, y: 0, w: 1, h: 1 }],
  );
  assert.equal(short.ok, false, '长度不等不得按 min 静默截断');
  assert.equal(short.error, 'BOX_SET_MISMATCH');

  const badBox = computeBoxDelta([{ key: 'a', x: 0, y: 0, w: NaN, h: 1 }], [{ key: 'a', x: 0, y: 0, w: 1, h: 1 }]);
  assert.equal(badBox.ok, false);
  assert.equal(badBox.error, 'INVALID_BOX');

  assert.equal(computeBoxDelta(null, []).error, 'INVALID_BOX_LIST');
  assert.equal(computeBoxDelta([], [], { tolerance: -1 }).error, 'INVALID_TOLERANCE');
});

// ---------------------------------------------------------------------------
// resolveMetric / evaluateBudget / evaluateGate
// ---------------------------------------------------------------------------

test('resolveMetric：支持 report.metrics / 点路径 / stat 字段 / scalar，未知指标与未知 stat 明确失败', () => {
  const metrics = makeMetrics();
  const r1 = resolveMetric(metrics, { metric: 'frameMs', stat: 'p95' });
  assert.equal(r1.ok, true);
  assert.equal(r1.value, 22);
  assert.equal(r1.stat, 'p95');
  assert.equal(r1.statsMeta.validCount, 10);

  const r2 = resolveMetric(metrics, { metric: 'frameMs.p95' });
  assert.equal(r2.ok, true);
  assert.equal(r2.value, 22);

  const r3 = resolveMetric(metrics, { metric: 'frameMs', agg: 'median' });
  assert.equal(r3.ok, true);
  assert.equal(r3.stat, 'p50');
  assert.equal(r3.value, 17);

  const r4 = resolveMetric({ frameMs: 12 }, { metric: 'frameMs' });
  assert.equal(r4.ok, true);
  assert.equal(r4.value, 12);
  assert.equal(r4.statsMeta, null);

  const unknown = resolveMetric(metrics, { metric: 'doesNotExist' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'UNKNOWN_METRIC');

  const unknownStat = resolveMetric(metrics, { metric: 'frameMs', stat: 'p42' });
  assert.equal(unknownStat.ok, false);
  assert.equal(unknownStat.code, 'UNKNOWN_METRIC');

  const scalarStat = resolveMetric({ frameMs: 12 }, { metric: 'frameMs', stat: 'p95' });
  assert.equal(scalarStat.ok, false);
  assert.equal(scalarStat.code, 'METRIC_MISSING');

  assert.equal(resolveMetric(metrics, { metric: '' }).code, 'UNKNOWN_METRIC');
  assert.equal(resolveMetric(null, { metric: 'frameMs' }).code, 'METRIC_MISSING');
});

test('evaluateBudget：正常通过/超限失败；null/undefined/NaN/Infinity/负值/未知指标/未知 op/不可达阈值一律 FAIL', () => {
  const metrics = makeMetrics();
  const pass = evaluateBudget({ id: 'frame-p95', metric: 'frameMs', stat: 'p95', op: '<=', limit: 25, confirmed: true, minSamples: 10 }, metrics);
  assert.equal(pass.pass, true);
  assert.equal(pass.code, 'OK');
  assert.equal(pass.value, 22);
  assert.equal(pass.sampleCount, 10);
  assert.equal(pass.comparisonPass, true);

  const passPath = evaluateBudget({ metric: 'frameMs.p95', op: '<=', limit: 22, confirmed: true }, metrics);
  assert.equal(passPath.pass, true);

  const exceeded = evaluateBudget({ metric: 'frameMs', stat: 'p95', op: '<=', limit: 20, confirmed: true }, metrics);
  assert.equal(exceeded.pass, false);
  assert.equal(exceeded.code, 'BUDGET_EXCEEDED');
  assert.equal(exceeded.comparisonPass, false);

  const lowerBound = evaluateBudget({ metric: 'kernelStepCalls', stat: 'max', op: '<=', limit: 0, confirmed: true }, metrics);
  assert.equal(lowerBound.pass, true);

  // 未确认预算不得静默跳过
  const unconfirmed = evaluateBudget({ metric: 'frameMs', stat: 'p95', op: '<=', limit: 25 }, metrics);
  assert.equal(unconfirmed.pass, false);
  assert.equal(unconfirmed.code, 'UNCONFIRMED_BUDGET');
  const unconfirmedOptOut = evaluateBudget(
    { metric: 'frameMs', stat: 'p95', op: '<=', limit: 25 },
    metrics,
    { requireConfirmed: false },
  );
  assert.equal(unconfirmedOptOut.pass, true);

  // null / undefined 值
  const zero = evaluateBudget({ metric: 'zeroSamples', stat: 'mean', op: '<=', limit: 10, confirmed: true }, metrics);
  assert.equal(zero.pass, false);
  assert.ok(FAILURE_CODES(zero).includes('NO_MATCHING_SAMPLES'));

  const nullVal = evaluateBudget({ metric: 'nullValue', stat: 'mean', op: '<=', limit: 10, confirmed: true }, metrics);
  assert.equal(nullVal.pass, false);
  assert.ok(FAILURE_CODES(nullVal).includes('METRIC_MISSING'));

  const missingMetric = evaluateBudget({ metric: 'nope', stat: 'p95', op: '<=', limit: 10, confirmed: true }, metrics);
  assert.equal(missingMetric.pass, false);
  assert.equal(missingMetric.code, 'UNKNOWN_METRIC');

  const missingOnScalar = evaluateBudget({ metric: 'frameMs.undefinedThing', op: '<=', limit: 10, confirmed: true }, metrics);
  assert.equal(missingOnScalar.pass, false);
  assert.equal(missingOnScalar.code, 'UNKNOWN_METRIC');

  const directNull = evaluateBudget({ metric: 'frameMs', op: '<=', limit: 10, confirmed: true }, { frameMs: null });
  assert.equal(directNull.pass, false);
  assert.equal(directNull.code, 'METRIC_MISSING');

  const directUndefined = evaluateBudget({ metric: 'frameMs', op: '<=', limit: 10, confirmed: true }, { frameMs: undefined });
  assert.equal(directUndefined.pass, false);
  assert.equal(directUndefined.code, 'METRIC_MISSING');

  // NaN / Infinity
  const nan = evaluateBudget({ metric: 'nanValue', stat: 'mean', op: '<=', limit: 10, confirmed: true }, metrics);
  assert.equal(nan.pass, false);
  assert.equal(nan.code, 'METRIC_NON_FINITE');

  const poisoned = evaluateBudget({ metric: 'poisoned', stat: 'mean', op: '<=', limit: 10, confirmed: true }, metrics);
  assert.equal(poisoned.pass, false, '有限均值但存在 NaN 样本也必须失败');
  assert.ok(FAILURE_CODES(poisoned).includes('METRIC_NON_FINITE'));

  const inf = evaluateBudget({ metric: 'frameMs', op: '<=', limit: 10, confirmed: true }, { frameMs: Infinity });
  assert.equal(inf.pass, false);
  assert.equal(inf.code, 'METRIC_NON_FINITE');

  const nanScalar = evaluateBudget({ metric: 'frameMs', op: '<=', limit: 10, confirmed: true }, { frameMs: NaN });
  assert.equal(nanScalar.pass, false);
  assert.equal(nanScalar.code, 'METRIC_NON_FINITE');

  // 负值指标
  const negative = evaluateBudget({ metric: 'negativeMetric', stat: 'mean', op: '<=', limit: 10, confirmed: true }, metrics);
  assert.equal(negative.pass, false);
  assert.equal(negative.code, 'METRIC_NEGATIVE');

  const negativeMin = evaluateBudget({ metric: 'negativeMin', stat: 'mean', op: '<=', limit: 10, confirmed: true }, metrics);
  assert.equal(negativeMin.pass, false, '均值非负但样本 min<0 也必须失败');
  assert.equal(negativeMin.code, 'METRIC_NEGATIVE');

  const allowNeg = evaluateBudget({ metric: 'negativeMetric', stat: 'mean', op: '<=', limit: 0, confirmed: true, allowNegative: true }, metrics);
  assert.equal(allowNeg.pass, true, 'delta 类允许负值时显式放行');

  // 样本数不足 / 0 匹配
  const few = evaluateBudget({ metric: 'fewSamples', stat: 'mean', op: '<=', limit: 10, confirmed: true, minSamples: 5 }, metrics);
  assert.equal(few.pass, false);
  assert.equal(few.code, 'INSUFFICIENT_SAMPLES');

  const zeroReport = evaluateBudget({ metric: 'frameMs', stat: 'p95', op: '<=', limit: 25, confirmed: true }, { ...metrics, sampleCount: 0 });
  assert.equal(zeroReport.pass, false);
  assert.ok(FAILURE_CODES(zeroReport).includes('NO_MATCHING_SAMPLES'));

  const unknownSampleCount = evaluateBudget({ metric: 'frameMs', op: '<=', limit: 25, confirmed: true, minSamples: 5 }, { frameMs: 10 });
  assert.equal(unknownSampleCount.pass, false);
  assert.equal(unknownSampleCount.code, 'INSUFFICIENT_SAMPLES');

  // 未知 op / 无效/不可达 limit
  const badOp = evaluateBudget({ metric: 'frameMs', stat: 'p95', op: '~=', limit: 25, confirmed: true }, metrics);
  assert.equal(badOp.pass, false);
  assert.equal(badOp.code, 'UNKNOWN_OP');

  for (const badLimit of [undefined, null, NaN, '25', Infinity, -Infinity]) {
    const res = evaluateBudget({ metric: 'frameMs', stat: 'p95', op: '<=', limit: badLimit, confirmed: true }, metrics);
    assert.equal(res.pass, false, `limit=${String(badLimit)} 必须失败`);
    assert.ok(['INVALID_LIMIT', 'UNREACHABLE_LIMIT'].includes(res.code), `limit=${String(badLimit)} code=${res.code}`);
  }
  const negLimitUpper = evaluateBudget({ metric: 'frameMs', stat: 'p95', op: '<=', limit: -1, confirmed: true }, metrics);
  assert.equal(negLimitUpper.pass, false);
  assert.equal(negLimitUpper.code, 'UNREACHABLE_LIMIT');
  const negLimitLower = evaluateBudget({ metric: 'frameMs', stat: 'p95', op: '>=', limit: -1, confirmed: true }, metrics);
  assert.equal(negLimitLower.pass, false);
  assert.equal(negLimitLower.code, 'INVALID_LIMIT');

  const explicitUnreachable = evaluateBudget({ metric: 'frameMs', stat: 'p95', op: '<=', limit: 25, confirmed: true, unreachable: true }, metrics);
  assert.equal(explicitUnreachable.pass, false);
  assert.equal(explicitUnreachable.code, 'UNREACHABLE_BUDGET');

  const badMin = evaluateBudget({ metric: 'frameMs', stat: 'p95', op: '<=', limit: 25, confirmed: true, minSamples: 0 }, metrics);
  assert.equal(badMin.pass, false);
  assert.equal(badMin.code, 'INVALID_BUDGET');

  // requireComplete 默认 true：null 样本/validCount!==count 必须拒绝；仅显式允许并写明规则才放宽
  const partialDefault = evaluateBudget({ metric: 'partialNull', stat: 'mean', op: '<=', limit: 15, confirmed: true }, metrics);
  assert.equal(partialDefault.pass, false, '默认 requireComplete=true，null 样本必须失败');
  assert.ok(FAILURE_CODES(partialDefault).includes('METRIC_MISSING'));
  const partialExplicitNoRule = evaluateBudget({ metric: 'partialNull', stat: 'mean', op: '<=', limit: 15, confirmed: true, requireComplete: false }, metrics);
  assert.equal(partialExplicitNoRule.pass, false, 'requireComplete:false 未写清允许规则仍不得放宽');
  const partialAllowMissingNoRule = evaluateBudget({ metric: 'partialNull', stat: 'mean', op: '<=', limit: 15, confirmed: true, allowMissing: true }, metrics);
  assert.equal(partialAllowMissingNoRule.pass, false);
  const partialAllowedRule = evaluateBudget(
    { metric: 'partialNull', stat: 'mean', op: '<=', limit: 15, confirmed: true, allowMissing: true, allowMissingRule: '只有点击帧提供 wallToSettled，非点击帧允许缺失' },
    metrics,
  );
  assert.equal(partialAllowedRule.pass, true);
  const partialAllowedRequireFalse = evaluateBudget(
    { metric: 'partialNull', stat: 'mean', op: '<=', limit: 15, confirmed: true, requireComplete: false, missingRule: 'explicit non-click frames may omit' },
    metrics,
  );
  assert.equal(partialAllowedRequireFalse.pass, true);
  const partialStrict = evaluateBudget({ metric: 'partialNull', stat: 'mean', op: '<=', limit: 15, confirmed: true, requireComplete: true }, metrics);
  assert.equal(partialStrict.pass, false);
  assert.ok(FAILURE_CODES(partialStrict).includes('METRIC_MISSING'));

  const invalidCountStats = evaluateBudget(
    { metric: 'invalidCountOnly', stat: 'max', op: '<=', limit: 0, confirmed: true },
    { metrics: { invalidCountOnly: { mean: 0, max: 0, min: 0, validCount: 5, count: 5, nullCount: 0, nonFiniteCount: 0, invalidCount: 2 } } },
  );
  assert.equal(invalidCountStats.pass, false, 'invalidCount>0 默认必须失败');
  assert.ok(FAILURE_CODES(invalidCountStats).includes('METRIC_MISSING'));

  assert.equal(evaluateBudget(null, metrics).pass, false);
});

test('evaluateBudget / evaluateGate P1-1 反例：100 帧仅 5 帧有 kernelStepCalls（95 null、max=0）必须 fail', () => {
  const frames = Array.from({ length: 100 }, (_, i) => ({ frameMs: 10 + (i % 3), frameIndex: i }));
  const domainFrames = Array.from({ length: 5 }, (_, i) => ({
    frame: i + 1,
    kernelStepCalls: 0,
    canvasMeasureTextCalls: 0,
  }));
  const report = buildReportMetrics({
    frames,
    domainSnapshot: { frames: domainFrames },
  });
  const kStats = report.metrics.kernelStepCalls;
  assert.equal(kStats.count, 100);
  assert.equal(kStats.validCount, 5);
  assert.equal(kStats.nullCount, 95);
  assert.equal(kStats.max, 0);

  const budgets = [
    { id: 'kernel-step-zero', metric: 'kernelStepCalls', stat: 'max', op: '<=', limit: 0, confirmed: true },
    { id: 'measure-text-zero', metric: 'canvasMeasureTextCalls', stat: 'max', op: '<=', limit: 0, confirmed: true },
  ];
  const single = evaluateBudget(budgets[0], report);
  assert.equal(single.pass, false);
  assert.ok(FAILURE_CODES(single).includes('METRIC_MISSING'));
  assert.ok(single.message.includes('nullCount=95'));
  const gate = evaluateGate(budgets, report);
  assert.equal(gate.pass, false, '95% 帧未测到 kernel_step 的窗口不得通过 L1 kernel_step=0/measureText=0 门');
  assert.equal(gate.failed, 2);

  // 只有显式写入允许规则才可放宽（且仍需样本数/取值合法）
  const explicitAllow = evaluateBudget(
    { ...budgets[0], allowMissing: true, allowMissingRule: 'only 5 warm-up frames sampled in unit fixture' },
    report,
  );
  assert.equal(explicitAllow.pass, true);
});

test('evaluateBudget P2 残余：stats 对象缺 count/validCount 元数据时默认 strict 必 fail；完整 adapter stats 正常 PASS', () => {
  const budget = { metric: 'kernelStepCalls', stat: 'max', op: '<=', limit: 0, confirmed: true, minSamples: 10 };

  // ① 只有 count、没有 validCount → 无法确认完整样本计数 → fail
  const countOnly = evaluateBudget(budget, { metrics: { kernelStepCalls: { mean: 0, max: 0, count: 100 } } });
  assert.equal(countOnly.pass, false);
  assert.equal(countOnly.code, 'INSUFFICIENT_SAMPLES');
  assert.ok(FAILURE_CODES(countOnly).includes('INSUFFICIENT_SAMPLES'));

  // ② 同时缺 count 与 validCount → fail（minSamples 不得回退 reportSampleCount 或默认通过）
  const noCounts = evaluateBudget(budget, { metrics: { kernelStepCalls: { mean: 0, max: 0 } } });
  assert.equal(noCounts.pass, false);
  assert.equal(noCounts.code, 'INSUFFICIENT_SAMPLES');
  // 即使未显式 minSamples，缺元数据也不得在 requireComplete 默认 strict 下通过
  const noCountsDefaultMin = evaluateBudget(
    { metric: 'kernelStepCalls', stat: 'max', op: '<=', limit: 0, confirmed: true },
    { metrics: { kernelStepCalls: { mean: 0, max: 0 } } },
  );
  assert.equal(noCountsDefaultMin.pass, false);
  assert.equal(noCountsDefaultMin.code, 'INSUFFICIENT_SAMPLES');
  // 带 report.sampleCount 也不得掩盖 stats 元数据缺失
  const noCountsReportSample = evaluateBudget(
    budget,
    { sampleCount: 100, metrics: { kernelStepCalls: { mean: 0, max: 0 } } },
  );
  assert.equal(noCountsReportSample.pass, false);
  assert.equal(noCountsReportSample.code, 'INSUFFICIENT_SAMPLES');

  // 仅 requireComplete:false 且写明允许规则时才允许回退 count/reportSampleCount
  const relaxed = evaluateBudget(
    { ...budget, requireComplete: false, missingRule: 'synthetic legacy stats lack validCount; count is authoritative' },
    { metrics: { kernelStepCalls: { mean: 0, max: 0, count: 100 } } },
  );
  assert.equal(relaxed.pass, true);

  // ③ 标准 metrics-adapter 产出的完整 stats（全有效样本）仍正常 PASS
  const frames = Array.from({ length: 10 }, () => ({ frameMs: 10, kernelStepCalls: 0, canvasMeasureTextCalls: 0 }));
  const report = buildReportMetrics({ frames, windowValid: true });
  const kp = report.metrics.kernelStepCalls;
  assert.equal(kp.count, 10);
  assert.equal(kp.validCount, 10);
  assert.equal(kp.nullCount, 0);
  assert.equal(kp.nonFiniteCount, 0);
  assert.equal(kp.invalidCount, 0);
  const standard = evaluateBudget(budget, report);
  assert.equal(standard.pass, true, JSON.stringify(standard.failures));
  assert.equal(standard.code, 'OK');
  assert.equal(standard.sampleCount, 10);
  const gate = evaluateGate([
    budget,
    { metric: 'canvasMeasureTextCalls', stat: 'max', op: '<=', limit: 0, confirmed: true, minSamples: 10 },
  ], report);
  assert.equal(gate.pass, true, JSON.stringify(gate.failures));
});

test('evaluateGate：空预算/未知指标/windowValid=false 全部失败，全过才 PASS', () => {
  const metrics = makeMetrics();
  const budgets = [
    { id: 'frame-p95', metric: 'frameMs', stat: 'p95', op: '<=', limit: 25, confirmed: true, minSamples: 10 },
    { id: 'draw-mean', metric: 'drawMs', stat: 'mean', op: '<=', limit: 2.2, confirmed: true, minSamples: 10 },
    { id: 'kernel-zero', metric: 'kernelStepCalls', stat: 'max', op: '<=', limit: 0, confirmed: true },
  ];
  const pass = evaluateGate(budgets, metrics);
  assert.equal(pass.pass, true);
  assert.equal(pass.total, 3);
  assert.equal(pass.passed, 3);
  assert.equal(pass.failed, 0);
  assert.equal(pass.windowValid, true);

  const empty = evaluateGate([], metrics);
  assert.equal(empty.pass, false);
  assert.equal(empty.failures[0].code, 'NO_BUDGETS');

  const unknown = evaluateGate([{ metric: 'mystery', op: '<=', limit: 1, confirmed: true }], metrics);
  assert.equal(unknown.pass, false);
  assert.equal(unknown.failed, 1);
  assert.equal(unknown.failures[0].code, 'UNKNOWN_METRIC');

  const zeroMatched = evaluateGate([{ metric: 'zeroSamples', stat: 'mean', op: '<=', limit: 1, confirmed: true }], metrics);
  assert.equal(zeroMatched.pass, false);
  assert.ok(zeroMatched.failures.some((f) => f.code === 'NO_MATCHING_SAMPLES'));

  const exceed = evaluateGate([...budgets, { metric: 'frameMs', stat: 'max', op: '<=', limit: 20, confirmed: true }], metrics);
  assert.equal(exceed.pass, false);
  assert.equal(exceed.failed, 1);

  const windowFalse = evaluateGate(budgets, { ...metrics, windowValid: false });
  assert.equal(windowFalse.pass, false);
  assert.ok(windowFalse.failures.some((f) => f.code === 'WINDOW_INVALID'));

  const requireWindow = evaluateGate(budgets, { ...metrics, windowValid: null }, { requireWindowValid: true });
  assert.equal(requireWindow.pass, false);
  assert.ok(requireWindow.failures.some((f) => f.code === 'WINDOW_INVALID'));
});

test('M210 evaluateGate 窗口门默认失败关闭：windowValid 缺失/null/异形值/ false 一律拒绝，空样本报告拒绝', () => {
  const metrics = makeMetrics();
  const budgets = [
    { id: 'frame-p95', metric: 'frameMs', stat: 'p95', op: '<=', limit: 25, confirmed: true, minSamples: 10 },
  ];
  // 显式 false 永远拒绝，即使 requireWindowValid:false
  for (const opts of [{}, { requireWindowValid: true }, { requireWindowValid: false }]) {
    const r = evaluateGate(budgets, { ...metrics, windowValid: false }, opts);
    assert.equal(r.pass, false, `windowValid=false opts=${JSON.stringify(opts)} 必须拒绝`);
    assert.ok(r.failures.some((f) => f.code === 'WINDOW_INVALID'));
  }
  // 缺失 / null / 异形值：默认（requireWindowValid 未传）必须拒绝
  const badWindows = [undefined, null, 0, 1, 'true', 'false', {}, []];
  for (const value of badWindows) {
    const m = { ...metrics };
    if (value === undefined) delete m.windowValid;
    else m.windowValid = value;
    const r = evaluateGate(budgets, m);
    assert.equal(r.pass, false, `windowValid=${JSON.stringify(value)} 默认必须拒绝`);
    assert.ok(r.failures.some((f) => f.code === 'WINDOW_INVALID'), `windowValid=${JSON.stringify(value)} failed=${JSON.stringify(r.failures.map((f) => f.code))}`);
  }
  // 显式 opt-out（requireWindowValid:false）只允许非 false 的缺省值；true 正常通过
  const optOut = evaluateGate(budgets, { ...metrics, windowValid: null }, { requireWindowValid: false });
  assert.equal(optOut.pass, true, JSON.stringify(optOut.failures));
  const okTrue = evaluateGate(budgets, metrics);
  assert.equal(okTrue.pass, true);

  // 空样本报告（0 帧、windowValid 未声明）必须拒绝
  const emptyReport = buildReportMetrics({ frames: [] });
  assert.equal(emptyReport.sampleCount, 0);
  assert.equal(emptyReport.windowValid, null);
  const emptyGate = evaluateGate(budgets, emptyReport);
  assert.equal(emptyGate.pass, false);
  assert.ok(emptyGate.failures.some((f) => f.code === 'WINDOW_INVALID'));
  assert.ok(emptyGate.failures.some((f) => f.code === 'NO_MATCHING_SAMPLES' || f.code === 'METRIC_MISSING' || f.code === 'INSUFFICIENT_SAMPLES'));

  // 空预算 / 非数组预算同样拒绝
  assert.equal(evaluateGate([], metrics).pass, false);
  assert.equal(evaluateGate(null, metrics).pass, false);
  assert.equal(evaluateGate([{ metric: 'frameMs', stat: 'p95', op: '<=', limit: 25, confirmed: true }], { ...metrics, windowValid: undefined }).pass, false);
});

// ---------------------------------------------------------------------------
// evaluateRenderChecks / 负例有牙
// ---------------------------------------------------------------------------

const stableBoxes = [
  { key: 'hud-elixir', x: 10, y: 20, w: 80, h: 24 },
  { key: 'card-0', x: 100, y: 500, w: 90, h: 120 },
];

test('renderChecks fake-noop：必须被 engagement 拒绝才算负例通过；engaged=true / 缺失 engaged 判失败', () => {
  const okNoop = evaluateRenderChecks([{ id: 'fake-noop', kind: 'fake-noop', engaged: false }]);
  assert.equal(okNoop.pass, true);
  assert.equal(okNoop.fakeNoopUnexpectedlyEngaged, false);
  assert.equal(okNoop.negativeControlUnexpectedlyValid, false);
  const check = okNoop.checks[0];
  assert.equal(check.engaged, false);
  assert.equal(check.expectEngaged, false);

  const badNoop = evaluateRenderChecks([{ id: 'fake-noop', kind: 'fake-noop', engaged: true, excessMaxBoxDelta: 0 }]);
  assert.equal(badNoop.pass, false);
  assert.equal(badNoop.fakeNoopUnexpectedlyEngaged, true);
  assert.equal(badNoop.negativeControlUnexpectedlyValid, true);
  assert.ok(FAILURE_CODES(badNoop).includes('FAKE_NOOP_ENGAGED'));

  const missingEngaged = evaluateRenderChecks([{ id: 'fake-noop', kind: 'fake-noop' }]);
  assert.equal(missingEngaged.pass, false);
  assert.ok(FAILURE_CODES(missingEngaged).includes('ENGAGEMENT_MISSING'));
});

test('renderChecks fake-render-break：translateY(10px) 盒差→suspect 且负例通过；无差异/无证据判负例失效', () => {
  const brokenBoxes = stableBoxes.map((b) => ({ ...b, y: b.y + 10 }));
  const okBreak = evaluateRenderChecks([
    {
      id: 'fake-render-break',
      kind: 'fake-render-break',
      engaged: true,
      boxes: { reference: stableBoxes, candidate: brokenBoxes },
    },
  ]);
  assert.equal(okBreak.pass, true, JSON.stringify(okBreak.failures));
  assert.equal(okBreak.fakeRenderBreakMissed, false);
  assert.equal(okBreak.suspectCount, 1);
  const c = okBreak.checks[0];
  assert.equal(c.expectSuspect, true);
  assert.equal(c.renderRegressionSuspect, true);
  assert.equal(c.excessMaxBoxDelta, 10);
  assert.equal(c.maxBoxDelta, 10);
  assert.equal(c.rectDiffCount, 2);

  // 直接 excessMaxBoxDelta / maxBoxDelta 形式同样有牙
  const directExcess = evaluateRenderChecks([{ id: 'neg-direct', kind: 'fake-render-break', engaged: true, excessMaxBoxDelta: 0.9 }]);
  assert.equal(directExcess.pass, true);
  assert.equal(directExcess.checks[0].renderRegressionSuspect, true);

  const directMax = evaluateRenderChecks([{ id: 'neg-max', kind: 'fake-render-break', engaged: true, maxBoxDelta: 0.8 }]);
  assert.equal(directMax.pass, true);

  // 负例没有差异 → 负例失效
  const missed = evaluateRenderChecks([
    {
      id: 'fake-render-break-noop',
      kind: 'fake-render-break',
      engaged: true,
      boxes: { reference: stableBoxes, candidate: stableBoxes.map((b) => ({ ...b })) },
    },
  ]);
  assert.equal(missed.pass, false);
  assert.equal(missed.fakeRenderBreakMissed, true);
  assert.ok(FAILURE_CODES(missed).includes('NEGATIVE_CONTROL_NOT_SUSPECT'));

  // 负例没有有效盒证据（空集合）→ 不得当作 suspect 通过
  const invalidEvidence = evaluateRenderChecks([
    { id: 'neg-empty', kind: 'fake-render-break', engaged: true, boxes: { reference: [], candidate: [] } },
  ]);
  assert.equal(invalidEvidence.pass, false);
  assert.ok(FAILURE_CODES(invalidEvidence).includes('EMPTY_BOX_SET'));
  assert.ok(FAILURE_CODES(invalidEvidence).includes('NEGATIVE_CONTROL_NOT_SUSPECT'));

  // 负例未生效（engaged=false）→ 失败
  const notEngaged = evaluateRenderChecks([
    { id: 'neg-off', kind: 'fake-render-break', engaged: false, excessMaxBoxDelta: 10 },
  ]);
  assert.equal(notEngaged.pass, false);
  assert.ok(FAILURE_CODES(notEngaged).includes('VARIANT_NOT_ENGAGED'));
});

test('renderChecks 正向变体：盒差 ≤0.5px 通过，w 超差/像素超内部门/vsChrome 超阈值判 suspect', () => {
  const within = evaluateRenderChecks([
    {
      id: 'good-variant',
      engaged: true,
      boxes: { reference: stableBoxes, candidate: stableBoxes.map((b, i) => (i === 0 ? { ...b, x: b.x + 0.4 } : { ...b })) },
      excessDiffPixels: 0,
      maxDelta: 2,
    },
  ]);
  assert.equal(within.pass, true);
  assert.equal(within.checks[0].renderRegressionSuspect, false);
  approx(within.checks[0].maxBoxDelta, 0.4);
  assert.equal(within.checks[0].excessDiffPixels, 0);
  assert.equal(within.checks[0].maxDelta, 2);

  const widthBreak = evaluateRenderChecks([
    {
      id: 'width-break',
      engaged: true,
      boxes: { reference: stableBoxes, candidate: stableBoxes.map((b, i) => (i === 1 ? { ...b, w: b.w + 0.75 } : { ...b })) },
    },
  ]);
  assert.equal(widthBreak.pass, false);
  assert.equal(widthBreak.unexpectedSuspect, true);
  assert.equal(widthBreak.checks[0].excessMaxBoxDelta, 0.75);
  assert.ok(FAILURE_CODES(widthBreak).includes('RENDER_REGRESSION_SUSPECT'));

  const pixelBreak = evaluateRenderChecks([
    { id: 'pixel-break', engaged: true, boxes: { reference: stableBoxes, candidate: stableBoxes.map((b) => ({ ...b })) }, maxDelta: 3 },
  ]);
  assert.equal(pixelBreak.pass, false);
  assert.ok(FAILURE_CODES(pixelBreak).includes('RENDER_REGRESSION_SUSPECT'));

  const excessDiff = evaluateRenderChecks([
    { id: 'excess-diff', engaged: true, boxes: { reference: stableBoxes, candidate: stableBoxes.map((b) => ({ ...b })) }, excessDiffPixels: 1 },
  ]);
  assert.equal(excessDiff.pass, false);

  const invalidPixel = evaluateRenderChecks([
    { id: 'bad-pixel', engaged: true, boxes: { reference: stableBoxes, candidate: stableBoxes.map((b) => ({ ...b })) }, maxDelta: -1 },
  ]);
  assert.equal(invalidPixel.pass, false);
  assert.ok(FAILURE_CODES(invalidPixel).includes('PIXEL_METRIC_INVALID'));

  const chromePass = evaluateRenderChecks([
    {
      id: 'chrome-pass',
      mode: 'vsChrome',
      engaged: true,
      vsChrome: {
        paint: VS_CHROME_THRESHOLDS.paint,
        blob: VS_CHROME_THRESHOLDS.blob,
        inkMass: VS_CHROME_THRESHOLDS.inkMass,
        ink: VS_CHROME_THRESHOLDS.ink,
      },
    },
  ]);
  assert.equal(chromePass.pass, true);

  const chromeBreak = evaluateRenderChecks([
    {
      id: 'chrome-break',
      mode: 'vsChrome',
      engaged: true,
      vsChrome: { paint: 0.006, blob: 2, inkMass: 0.1, ink: 0.2 },
    },
  ]);
  assert.equal(chromeBreak.pass, false);
  assert.ok(FAILURE_CODES(chromeBreak).includes('RENDER_REGRESSION_SUSPECT'));

  const chromeMissing = evaluateRenderChecks([
    { id: 'chrome-missing', mode: 'vsChrome', engaged: true, vsChrome: { paint: 0.001 } },
  ]);
  assert.equal(chromeMissing.pass, false);
  assert.ok(FAILURE_CODES(chromeMissing).includes('PIXEL_METRIC_MISSING'));
});

test('renderChecks 结构错误：空列表、缺 engagement、缺 render evidence、engaged=false 变体均失败', () => {
  assert.equal(evaluateRenderChecks([]).pass, false);
  assert.equal(evaluateRenderChecks(null).pass, false);
  assert.equal(evaluateRenderChecks([]).failures[0].code, 'NO_RENDER_CHECKS');

  const noEvidence = evaluateRenderChecks([{ id: 'empty', engaged: true }]);
  assert.equal(noEvidence.pass, false);
  assert.ok(FAILURE_CODES(noEvidence).includes('NO_RENDER_EVIDENCE'));

  const missingEng = evaluateRenderChecks([{ id: 'v', boxes: { reference: stableBoxes, candidate: stableBoxes.map((b) => ({ ...b })) } }]);
  assert.equal(missingEng.pass, false);
  assert.ok(FAILURE_CODES(missingEng).includes('ENGAGEMENT_MISSING'));

  const notEngaged = evaluateRenderChecks([{ id: 'v', engaged: false, boxes: { reference: stableBoxes, candidate: stableBoxes.map((b) => ({ ...b })) } }]);
  assert.equal(notEngaged.pass, false);
  assert.ok(FAILURE_CODES(notEngaged).includes('VARIANT_NOT_ENGAGED'));

  const explicitSuspect = evaluateRenderChecks([{ id: 'v', engaged: true, suspect: true, excessMaxBoxDelta: 0 }]);
  assert.equal(explicitSuspect.pass, false);
  assert.ok(FAILURE_CODES(explicitSuspect).includes('RENDER_REGRESSION_SUSPECT'));

  const mixed = evaluateRenderChecks([
    { id: 'noop', kind: 'fake-noop', engaged: false },
    { id: 'break', kind: 'fake-render-break', engaged: true, boxes: { reference: stableBoxes, candidate: stableBoxes.map((b) => ({ ...b, y: b.y + 10 })) } },
    { id: 'good', engaged: true, boxes: { reference: stableBoxes, candidate: stableBoxes.map((b) => ({ ...b })) } },
  ]);
  assert.equal(mixed.pass, true);
  assert.equal(mixed.total, 3);
  assert.equal(mixed.passed, 3);
  assert.equal(mixed.suspectCount, 1);
});

// ---------------------------------------------------------------------------
// evaluateSampleValidity
// ---------------------------------------------------------------------------

function validPairs(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: `pair-${i}`,
    armA: { valid: true, travelPx: 100, travelRatio: 1 },
    armB: { valid: true, travelPx: 100, travelRatio: 1 },
  }));
}

function validNative(count) {
  return Array.from({ length: count }, (_, i) => ({ id: `native-${i}`, valid: true, travelPx: 100, paired: true }));
}

test('renderChecks 负例只信计算超差：自报 suspect/renderRegressionSuspect 不能单独让 fake-render-break 通过', () => {
  const selfReported = evaluateRenderChecks([
    { id: 'neg-self-report', kind: 'fake-render-break', engaged: true, suspect: true, excessMaxBoxDelta: 0, maxDelta: 0 },
  ]);
  assert.equal(selfReported.pass, false);
  assert.equal(selfReported.checks[0].selfReportedSuspect, true);
  assert.equal(selfReported.checks[0].computedSuspect, false);
  assert.equal(selfReported.fakeRenderBreakMissed, true);
  assert.ok(FAILURE_CODES(selfReported).includes('NEGATIVE_CONTROL_NOT_SUSPECT'));

  const selfReportedWithEqualBoxes = evaluateRenderChecks([
    {
      id: 'neg-self-report-boxes',
      kind: 'fake-render-break',
      engaged: true,
      renderRegressionSuspect: true,
      boxes: { reference: stableBoxes, candidate: stableBoxes.map((b) => ({ ...b })) },
    },
  ]);
  assert.equal(selfReportedWithEqualBoxes.pass, false);
  assert.ok(FAILURE_CODES(selfReportedWithEqualBoxes).includes('NEGATIVE_CONTROL_NOT_SUSPECT'));

  const computedTeeth = evaluateRenderChecks([
    { id: 'neg-computed-10', kind: 'fake-render-break', engaged: true, excessMaxBoxDelta: 10, maxDelta: 0 },
  ]);
  assert.equal(computedTeeth.pass, true);
  assert.equal(computedTeeth.checks[0].computedSuspect, true);

  const computedRealBoxes = evaluateRenderChecks([
    {
      id: 'neg-computed-boxes',
      kind: 'fake-render-break',
      engaged: true,
      boxes: { reference: stableBoxes, candidate: stableBoxes.map((b) => ({ ...b, y: b.y + 10 })) },
    },
  ]);
  assert.equal(computedRealBoxes.pass, true);
  assert.equal(computedRealBoxes.checks[0].computedSuspect, true);
});

test('evaluateSampleValidity：轨迹样本必须显式 travelPx>0；缺失/布尔占位/零负非数/悬殊两臂一律 invalid', () => {
  assert.equal(DEFAULT_TRAVEL_RATIO_MIN, 0.9);
  assert.equal(DEFAULT_TRAVEL_RATIO_MAX, 1.11);

  // reviewer 反例 1：无 travelPx 的 {valid:true} 样本 + 全 true 占位
  const noTravelPairs = Array.from({ length: 10 }, (_, i) => ({ id: `p${i}`, armA: { valid: true }, armB: { valid: true } }));
  const noTravelNative = Array.from({ length: 10 }, () => ({ valid: true }));
  const noTravel = evaluateSampleValidity({ pairs: noTravelPairs, native: noTravelNative });
  assert.equal(noTravel.valid, false);
  assert.ok(noTravel.reasons.some((r) => r.code === 'TRAVEL_MISSING'));
  assert.ok(noTravel.reasons.some((r) => r.code === 'NATIVE_TRAVEL_MISSING'));
  assert.equal(noTravel.nativeValidCount, 0);
  assert.ok(noTravel.validPairCount === 0);

  // 布尔 true 占位不接受
  const boolPlaceholder = evaluateSampleValidity({
    pairs: Array.from({ length: 8 }, () => ({ armA: true, armB: true })),
    native: Array.from({ length: 8 }, () => true),
  });
  assert.equal(boolPlaceholder.valid, false);
  assert.equal(boolPlaceholder.validPairCount, 0);
  assert.equal(boolPlaceholder.nativeValidCount, 0);

  // reviewer 反例 2：两臂 travelPx 100 vs 5000（行程比 0.02 远低于 [0.9,1.11]）
  const widePairs = validPairs(8);
  widePairs[0].armA.travelPx = 100;
  widePairs[0].armB.travelPx = 5000;
  const wide = evaluateSampleValidity({ pairs: widePairs, native: validNative(8) });
  assert.equal(wide.valid, false);
  assert.ok(wide.reasons.some((r) => r.code === 'WORKLOAD_MISMATCH'));

  // 即使自报 pair.travelRatio=1，两臂悬殊仍由 compute ratio 抓出
  const lyingRatio = validPairs(8);
  lyingRatio[1].travelRatio = 1;
  lyingRatio[1].armA.travelPx = 100;
  lyingRatio[1].armB.travelPx = 5000;
  const lying = evaluateSampleValidity({ pairs: lyingRatio, native: validNative(8) });
  assert.equal(lying.valid, false);
  assert.ok(lying.reasons.some((r) => r.code === 'WORKLOAD_MISMATCH'));

  // 默认区间 [0.9, 1.11] 边界：100/90=0.9 通过，100/89 失败
  const boundaryOk = validPairs(8);
  boundaryOk[0].armA.travelPx = 100;
  boundaryOk[0].armB.travelPx = 90;
  assert.equal(evaluateSampleValidity({ pairs: boundaryOk, native: validNative(8) }).valid, true);
  const boundaryBad = validPairs(8);
  boundaryBad[0].armA.travelPx = 100;
  boundaryBad[0].armB.travelPx = 89;
  assert.equal(evaluateSampleValidity({ pairs: boundaryBad, native: validNative(8) }).valid, false);

  // 缺失/null/0/负/NaN/字符串 travelPx 全 invalid
  for (const bad of [undefined, null, 0, -1, NaN, Infinity, '100']) {
    const badArmPairs = validPairs(8);
    badArmPairs[0].armA.travelPx = bad;
    const r = evaluateSampleValidity({ pairs: badArmPairs, native: validNative(8) });
    assert.equal(r.valid, false, `arm travelPx=${String(bad)} 应 invalid`);
    const r2 = evaluateSampleValidity({
      pairs: validPairs(8),
      native: validNative(8).map((s, i) => (i === 0 ? { ...s, travelPx: bad } : s)),
    });
    assert.equal(r2.valid, false, `native travelPx=${String(bad)} 应 invalid`);
  }

  // 显式 opt-out 非轨迹场景：requireTravelPx:false 时缺少 travelPx 可 valid
  const optOut = evaluateSampleValidity(
    { pairs: noTravelPairs, native: noTravelNative },
    { requireTravelPx: false, minNativeSamples: 8 },
  );
  assert.equal(optOut.valid, true, JSON.stringify(optOut.reasons));
  assert.equal(optOut.travelRequired, false);
  // opt-out 下显式提供的非法 travelPx 仍 invalid
  const optOutBad = evaluateSampleValidity(
    { pairs: [{ armA: { valid: true, travelPx: 0 }, armB: { valid: true } }], native: validNative(8) },
    { requireTravelPx: false },
  );
  assert.equal(optOutBad.valid, false);
});

test('evaluateSampleValidity：native 样本数要求 max(8, ceil(pairs/2))；不足/0 次即 valid=false', () => {
  assert.equal(evaluateValidity, evaluateSampleValidity);
  assert.equal(NATIVE_MIN_SAMPLES, 8);

  const ok8 = evaluateSampleValidity({ pairs: validPairs(8), native: validNative(8) });
  assert.equal(ok8.valid, true, JSON.stringify(ok8.reasons));
  assert.equal(ok8.pairCount, 8);
  assert.equal(ok8.validPairCount, 8);
  assert.equal(ok8.nativeValidCount, 8);
  assert.equal(ok8.nativeRequired, 8);
  assert.equal(ok8.nativeAdjacentCount, 8);

  // 20 对要求 max(8, 10)=10
  const ok20 = evaluateSampleValidity({ pairs: validPairs(20), native: validNative(10) });
  assert.equal(ok20.valid, true);
  assert.equal(ok20.nativeRequired, 10);
  const bad20 = evaluateSampleValidity({ pairs: validPairs(20), native: validNative(9) });
  assert.equal(bad20.valid, false);
  assert.ok(bad20.reasons.some((r) => r.code === 'NATIVE_SAMPLES_INSUFFICIENT'));

  // 只有 1 个 native（旧 perf-cases 只跑 1 次）→ 不足
  const oneNative = evaluateSampleValidity({ pairs: validPairs(2), native: [{ valid: true, travelPx: 100 }] });
  assert.equal(oneNative.valid, false);
  assert.equal(oneNative.nativeRequired, 8);
  assert.ok(oneNative.reasons.some((r) => r.code === 'NATIVE_SAMPLES_INSUFFICIENT'));

  // native 0 个 / 缺失
  const zeroNative = evaluateSampleValidity({ pairs: validPairs(4), native: [] });
  assert.equal(zeroNative.valid, false);
  assert.ok(zeroNative.reasons.some((r) => r.code === 'NATIVE_SAMPLES_INSUFFICIENT'));
  const missingNative = evaluateSampleValidity({ pairs: validPairs(4) });
  assert.equal(missingNative.valid, false);

  // native 传单个对象（非数组）只算 1 个 → 不足
  const singleNative = evaluateSampleValidity({ pairs: validPairs(1), native: { valid: true, travelPx: 100 } });
  assert.equal(singleNative.valid, false);
  assert.equal(singleNative.nativeCount, 1);
});

test('evaluateSampleValidity：未配对/单臂缺失/零行程/无效样本/workloadMismatch 一律 valid=false', () => {
  // pair 缺 B 臂（未配对）
  const unpairedPair = validPairs(8);
  unpairedPair[2] = { id: 'pair-2', armA: { valid: true, travelPx: 100 }, armB: null };
  const resUnpaired = evaluateSampleValidity({ pairs: unpairedPair, native: validNative(8) });
  assert.equal(resUnpaired.valid, false);
  assert.equal(resUnpaired.unpairedCount, 1);
  assert.ok(resUnpaired.reasons.some((r) => r.code === 'UNPAIRED_SAMPLE'));

  const declaredUnpaired = validPairs(8);
  declaredUnpaired[0] = { ...declaredUnpaired[0], unpaired: true };
  const resDeclared = evaluateSampleValidity({ pairs: declaredUnpaired, native: validNative(8) });
  assert.equal(resDeclared.valid, false);
  assert.ok(resDeclared.reasons.some((r) => r.code === 'UNPAIRED_SAMPLE'));

  // native 样本声明未配对
  const nativeUnpaired = validNative(8);
  nativeUnpaired[4] = { valid: true, travelPx: 100, paired: false };
  const resNativeUnpaired = evaluateSampleValidity({ pairs: validPairs(8), native: nativeUnpaired });
  assert.equal(resNativeUnpaired.valid, false);
  assert.ok(resNativeUnpaired.reasons.some((r) => r.code === 'NATIVE_UNPAIRED'));

  // requireNativePaired：
  const noPairFlag = evaluateSampleValidity(
    { pairs: validPairs(8), native: Array.from({ length: 8 }, () => ({ valid: true, travelPx: 100 })) },
    { requireNativePaired: true },
  );
  assert.equal(noPairFlag.valid, false);
  const withPairFlag = evaluateSampleValidity({ pairs: validPairs(8), native: validNative(8) }, { requireNativePaired: true });
  assert.equal(withPairFlag.valid, true);

  // zero-travel/native null travelPx
  const zeroTravel = validNative(8);
  zeroTravel[1] = { valid: true, travelPx: 0, paired: true };
  const resZeroTravel = evaluateSampleValidity({ pairs: validPairs(8), native: zeroTravel });
  assert.equal(resZeroTravel.valid, false);
  assert.ok(resZeroTravel.reasons.some((r) => r.code === 'NATIVE_ZERO_TRAVEL'));

  const armZeroTravel = validPairs(8);
  armZeroTravel[0].armA.travelPx = 0;
  const resArmZero = evaluateSampleValidity({ pairs: armZeroTravel, native: validNative(8) });
  assert.equal(resArmZero.valid, false);
  assert.ok(resArmZero.reasons.some((r) => r.code === 'SAMPLE_INVALID'));

  // functionalOk=false / valid=false
  const functionalFail = validPairs(8);
  functionalFail[3].armB = { valid: true, functionalOk: false, travelPx: 100 };
  assert.equal(evaluateSampleValidity({ pairs: functionalFail, native: validNative(8) }).valid, false);

  const pairInvalid = validPairs(8);
  pairInvalid[0].valid = false;
  assert.equal(evaluateSampleValidity({ pairs: pairInvalid, native: validNative(8) }).valid, false);

  // workloadMismatch / travelRatio 越界
  const mismatch = validPairs(8);
  mismatch[1].workloadMismatch = true;
  const resMismatch = evaluateSampleValidity({ pairs: mismatch, native: validNative(8) });
  assert.equal(resMismatch.valid, false);
  assert.ok(resMismatch.reasons.some((r) => r.code === 'WORKLOAD_MISMATCH'));

  const ratioOut = validPairs(8);
  ratioOut[0].armA.travelRatio = 1.5;
  assert.equal(evaluateSampleValidity({ pairs: ratioOut, native: validNative(8) }).valid, false);

  const pairRatioOut = validPairs(8);
  pairRatioOut[0].travelRatio = 0.5;
  const resPairRatio = evaluateSampleValidity({ pairs: pairRatioOut, native: validNative(8) });
  assert.equal(resPairRatio.valid, false);
  assert.ok(resPairRatio.reasons.some((r) => r.code === 'WORKLOAD_MISMATCH'));

  // 空 pairs / 非法输入 / minPairs
  assert.equal(evaluateSampleValidity({ pairs: [], native: validNative(8) }).valid, false);
  assert.equal(evaluateSampleValidity(null).valid, false);
  assert.ok(evaluateSampleValidity(null).reasons.some((r) => r.code === 'INVALID_INPUT'));
  const minPairs = evaluateSampleValidity({ pairs: validPairs(2), native: validNative(8) }, { minPairs: 4 });
  assert.equal(minPairs.valid, false);
  assert.ok(minPairs.reasons.some((r) => r.code === 'INSUFFICIENT_PAIRS'));

  // 自定义 native 阈值（可降低仅用于受控测试）
  const custom = evaluateSampleValidity({ pairs: validPairs(2), native: validNative(2) }, { minNativeSamples: 2 });
  assert.equal(custom.valid, true);
  assert.equal(custom.nativeRequired, 2);
});

test('对抗：resolveMetric 不得把原型链成员当幻影指标（constructor/toString/__proto__）', () => {
  const metrics = makeMetrics();
  for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    const r = resolveMetric(metrics, { metric: name });
    assert.equal(r.ok, false, `metric=${name} 不应 resolve 成功`);
    assert.equal(r.code, 'UNKNOWN_METRIC', `metric=${name} code=${r.code}`);
  }
  const nested = resolveMetric(metrics, { metric: 'metrics.toString' });
  assert.equal(nested.ok, false);
  assert.equal(nested.code, 'UNKNOWN_METRIC');
  const nested2 = resolveMetric(metrics, { metric: 'metrics.constructor' });
  assert.equal(nested2.ok, false);
  assert.equal(nested2.code, 'UNKNOWN_METRIC');
  // 预算端到端同样失败关闭（不得因原型函数值假通过）
  const budget = evaluateBudget({ metric: 'toString', op: '<=', limit: 1e18, confirmed: true }, metrics);
  assert.equal(budget.pass, false);
  assert.equal(budget.code, 'UNKNOWN_METRIC');
  // 正常自有指标不受影响
  const good = resolveMetric(metrics, { metric: 'frameMs', stat: 'p95' });
  assert.equal(good.ok, true);
  assert.equal(good.value, 22);
});
