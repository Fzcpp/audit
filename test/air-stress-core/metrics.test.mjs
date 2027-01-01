import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAbbaSchedule,
  buildAbSchedule,
  computeBusyRatios,
  computeRatioBA,
  computeWindowStats,
  median,
  metricsMapToObject,
  percentile,
  quantileSummary,
  summarizeComparison,
  summarizeArmRuns,
} from '../../tools/air-stress-core/metrics.mjs';

test('percentile 分位数已知数组精确值（线性插值）', () => {
  const arr = [10, 20, 30, 40, 50];
  assert.equal(percentile(arr, 0), 10);
  assert.equal(percentile(arr, 50), 30);
  assert.equal(percentile(arr, 95), 48);
  assert.equal(percentile(arr, 99), 49.6);
  assert.equal(percentile(arr, 100), 50);

  const ten = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  assert.equal(percentile(ten, 50), 5.5);
  assert.ok(Math.abs(percentile(ten, 95) - 9.55) < 1e-9);
  assert.equal(median([5, 1, 3]), 3);
  assert.equal(median([4, 1, 3, 2]), 2.5);
});

test('空数组/非法输入 → null，绝不返回 0', () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile(null, 50), null);
  assert.equal(percentile([1, NaN, 3], 50), null);
  assert.equal(percentile([1, 2], -1), null);
  assert.equal(median([]), null);
  const q = quantileSummary([]);
  assert.deepEqual(q, { count: 0, p50: null, p95: null, p99: null, max: null });
});

test('ABBA 与 AB 顺序构造正确（A1,B1,B2,A2...）且中位不受顺序影响', () => {
  const abba = buildAbbaSchedule(1);
  assert.deepEqual(abba.map((x) => x.label), ['A', 'B', 'B', 'A']);
  assert.deepEqual(abba.map((x) => x.runIdx), [0, 0, 1, 1]);
  const abba2 = buildAbbaSchedule(2);
  assert.equal(abba2.length, 8);
  assert.deepEqual(abba2.slice(4).map((x) => x.label), ['A', 'B', 'B', 'A']);
  const ab = buildAbSchedule(2);
  assert.deepEqual(ab.map((x) => x.label), ['A', 'B', 'A', 'B']);
});

test('ΔTaskDuration 等 busy ratio 计算正确；负增量保护不输出负 busyRatio', () => {
  const m1 = { TaskDuration: 1.0, ScriptDuration: 0.5, LayoutDuration: 0.2, RecalcStyleDuration: 0.1 };
  const m2 = { TaskDuration: 2.5, ScriptDuration: 1.25, LayoutDuration: 0.3, RecalcStyleDuration: 0.2 };
  const r = computeBusyRatios(m1, m2, 1000, 5000);
  assert.equal(r.wallSec, 4);
  assert.equal(r.taskBusyRatio, 0.375);
  assert.ok(Math.abs(r.scriptRatio - 0.1875) < 1e-12);
  assert.deepEqual(r.unmeasuredFields, []);

  const neg = computeBusyRatios(
    { TaskDuration: 10, ScriptDuration: 5, LayoutDuration: 2, RecalcStyleDuration: 1 },
    { TaskDuration: 3, ScriptDuration: 6, LayoutDuration: 3, RecalcStyleDuration: 2 },
    0, 4000,
  );
  assert.equal(neg.taskBusyRatio, null);
  assert.ok(neg.unmeasuredFields.includes('TaskDuration'));
  assert.ok(neg.anomalies.some((s) => s.includes('negative')));
  assert.equal(neg.scriptRatio, 0.25);

  // Negative wall clock (counter reset) must not yield negative ratio:
  const negWall = computeBusyRatios(m1, m2, 5000, 1000);
  assert.equal(negWall.taskBusyRatio, null);
  assert.ok(negWall.unmeasuredFields.includes('wallSec'));
});

test('missing key 返回 null 并记入 unmeasuredFields，绝不填 0', () => {
  const r = computeWindowStats({
    map1: { TaskDuration: 1, ScriptDuration: 0.5, RecalcStyleDuration: 0.05 }, // LayoutDuration missing
    map2: { TaskDuration: 2, ScriptDuration: 1, RecalcStyleDuration: 0.1 },
    t1: 0, t2: 2000, idx1: 10, idx2: 110,
    rafDurationSamples: [], rafIntervalSamples: [],
    memory: {},
  });
  assert.equal(r.layoutRatio, null);
  assert.ok(r.unmeasuredFields.includes('LayoutDuration'));
  assert.equal(r.taskBusyRatio, 0.5);
  assert.equal(r.rafFps, 50);
  assert.equal(r.rafJsP50, null);
  assert.equal(r.rafJsMax, null);
  assert.ok(r.unmeasuredFields.includes('rafDurationSamples'));
  assert.ok(r.unmeasuredFields.includes('rafIntervalSamples'));

  const mapFromCdp = metricsMapToObject([{ name: 'TaskDuration', value: 0.25 }, { name: 'Bad', value: 'x' }]);
  assert.deepEqual(mapFromCdp, { TaskDuration: 0.25 });
});

test('B/A 中位与比值计算：audit 中位 / orig 中位（<1 表示 audit CPU 更少）', () => {
  const mk = (arm, vals) => vals.map((v, i) => ({
    arm, runIdx: i, gateOk: true,
    metrics: { taskBusyRatio: v, scriptRatio: v / 2, rafJsP50: v * 10 },
  }));
  const orig = summarizeArmRuns('orig', mk('orig', [0.4, 0.2, 0.3, 0.5]));
  const audit = summarizeArmRuns('audit', mk('audit', [0.1, 0.3, 0.2, 0.4]));
  assert.equal(orig.taskBusyRatio.median, 0.35);
  assert.equal(audit.taskBusyRatio.median, 0.25);
  const cmp = summarizeComparison(orig, audit);
  assert.ok(Math.abs(cmp.taskBusyRatio.ratioBA - (0.25 / 0.35)) < 1e-12);
  assert.equal(cmp.taskBusyRatio.lowerIsBetter, true);
  assert.equal(cmp.rafFps.lowerIsBetter, false);
  assert.equal(computeRatioBA(0, 0.5), null);
  assert.equal(computeRatioBA(null, 0.5), null);
});
