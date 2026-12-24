import test from 'node:test';
import assert from 'node:assert/strict';

import {
  median,
  percentile,
  summarizeSamples,
  batchAmortizedDurationMs,
  measureBatchLoop,
} from '../../src/perf-gate/latency-stats.mjs';

test('median：奇偶样本正确、不改原数组、空数组/非有限/非数值抛错', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([42]), 42);
  const input = [5, 1, 4, 2, 3];
  median(input);
  assert.deepEqual(input, [5, 1, 4, 2, 3]);

  assert.throws(() => median([]), RangeError);
  assert.throws(() => median(null), TypeError);
  assert.throws(() => median([1, NaN]), TypeError);
  assert.throws(() => median([1, Infinity]), TypeError);
  assert.throws(() => median([1, '2']), TypeError);
  assert.throws(() => median([1, null]), TypeError);
});

test('percentile(sortedArr, p)：线性插值 p∈[0,100]，非法参数抛错', () => {
  const sorted = [10, 20, 30, 40];
  assert.equal(percentile(sorted, 0), 10);
  assert.equal(percentile(sorted, 100), 40);
  assert.equal(percentile(sorted, 50), 25);
  assert.equal(percentile(sorted, 25), 17.5);
  assert.equal(percentile(sorted, 75), 32.5);
  assert.equal(percentile([10], 73), 10);
  assert.equal(percentile([1, 2, 3, 4, 5], 95), 4.8);

  assert.throws(() => percentile([], 50), RangeError);
  assert.throws(() => percentile(sorted, -0.1), RangeError);
  assert.throws(() => percentile(sorted, 100.1), RangeError);
  assert.throws(() => percentile(sorted, NaN), RangeError);
  const unsorted = [30, 10, 20];
  assert.equal(percentile(unsorted, 50), 20);
  assert.deepEqual(unsorted, [30, 10, 20]);
  assert.throws(() => percentile([1, NaN], 50), TypeError);
  assert.throws(() => percentile([1, undefined], 50), TypeError);
});

test('summarizeSamples：loadPcts 剔除 >= maxLoadPct 过载样本，正常剔除后中位数正确', () => {
  const values = [10, 20, 30, 999, 40, 50];
  const loadPcts = [10, 20, 30, 60, 55, 25];
  const s = summarizeSamples(values, { loadPcts, maxLoadPct: 60 });
  assert.equal(s.excludedCount, 1);
  assert.equal(s.includedCount, 5);
  assert.equal(s.loadExcludedCount, 1);
  assert.equal(s.insufficient, false);
  assert.equal(s.median, 30);
  assert.equal(s.p50, 30);
  assert.equal(s.min, 10);
  assert.equal(s.max, 50);
  assert.equal(s.mean, (10 + 20 + 30 + 40 + 50) / 5);
});

test('summarizeSamples：剔除过载后数量不足最小门 → insufficient=true 且不返回假中位数', () => {
  const s = summarizeSamples([10, 20, 30, 40], {
    loadPcts: [10, 65, 80, 12],
    maxLoadPct: 60,
    minSamples: 3,
  });
  assert.equal(s.includedCount, 2);
  assert.equal(s.excludedCount, 2);
  assert.equal(s.insufficient, true);
  assert.equal(s.median, null);
  assert.equal(s.p50, null);
  assert.equal(s.mean, null);

  const allExcluded = summarizeSamples([10, 20], { loadPcts: [60, 90] });
  assert.equal(allExcluded.includedCount, 0);
  assert.equal(allExcluded.excludedCount, 2);
  assert.equal(allExcluded.insufficient, true);
  assert.equal(allExcluded.median, null);

  const exactMin = summarizeSamples([10, 20], { loadPcts: [10, 20], minSamples: 2 });
  assert.equal(exactMin.insufficient, false);
  assert.equal(exactMin.median, 15);
});

test('summarizeSamples：null/NaN/字符串绝不当作 0 参与中位数，loadPcts 长度不匹配抛错', () => {
  const s = summarizeSamples([5, null, undefined, NaN, '10', 15], { minSamples: 1 });
  assert.equal(s.includedCount, 2);
  assert.equal(s.median, 10);
  assert.equal(s.min, 5);

  const sInsufficient = summarizeSamples([1, null, NaN, '2'], { minSamples: 2 });
  assert.equal(sInsufficient.insufficient, true);
  assert.equal(sInsufficient.median, null);

  assert.throws(() => summarizeSamples([1, 2], { loadPcts: [10] }), RangeError);
  assert.throws(() => summarizeSamples([1, 2], { minSamples: 0 }), RangeError);
  assert.throws(() => summarizeSamples([1, 2], { maxLoadPct: 0 }), RangeError);
});

test('summarizeSamples：trimOutliers 剔除 Tukey IQR 极端离群值', () => {
  const values = [10, 10.1, 9.9, 10.2, 9.8, 10.05, 9.95, 10.15, 9.85, 10000];
  const plain = summarizeSamples(values);
  const trimmed = summarizeSamples(values, { trimOutliers: true });
  assert.equal(trimmed.trimmedOutlierCount, 1);
  assert.equal(trimmed.includedCount, 9);
  assert.ok(trimmed.median < 11);
  assert.ok(plain.max === 10000 && trimmed.max < 11);
});

test('batchAmortizedDurationMs：K 批与 updatesPerBatch 均摊正确', () => {
  const r1 = batchAmortizedDurationMs(100, 100, 1);
  assert.equal(r1.perBatchMs, 1);
  assert.equal(r1.perSlotMs, 1);
  assert.equal(r1.perUpdateMs, 1);
  assert.equal(r1.quantizationWarning, false);

  const r2 = batchAmortizedDurationMs(50, 100, 10);
  assert.equal(r2.perBatchMs, 0.5);
  assert.equal(r2.perUpdateMs, 0.05);
  assert.equal(r2.perSlotMs, 0.05);
  assert.equal(r2.quantizationWarning, false);

  const exactZero = batchAmortizedDurationMs(0, 100, 1);
  assert.equal(exactZero.perUpdateMs, 0);
  assert.equal(exactZero.quantizationWarning, true);
});

test('batchAmortizedDurationMs：elapsed < timerResolutionMs（默认 0.1ms）给出量化警告并建议增大 K 或 COOP/COEP', () => {
  const w = batchAmortizedDurationMs(0.05, 100, 1);
  assert.equal(w.quantizationWarning, true);
  assert.ok(Array.isArray(w.warnings) && w.warnings.length > 0);
  assert.match(w.warning, /K/);
  assert.match(w.warning, /COOP|COEP/);
  assert.match(w.warning, /0\.1/);

  const noWarn = batchAmortizedDurationMs(0.05, 100, 1, { timerResolutionMs: 0.01 });
  assert.equal(noWarn.quantizationWarning, false);

  const boundary = batchAmortizedDurationMs(0.1, 100, 1);
  assert.equal(boundary.quantizationWarning, false);
});

test('batchAmortizedDurationMs：非法输入一律抛错（K<=0、非整数、负/NaN/null elapsed）', () => {
  for (const k of [0, -1, 1.5, NaN, Infinity, null, undefined, '100']) {
    assert.throws(() => batchAmortizedDurationMs(10, k, 1), RangeError, `K=${String(k)} 应抛错`);
  }
  for (const elapsed of [-1, NaN, Infinity, null, undefined, '100']) {
    assert.throws(() => batchAmortizedDurationMs(elapsed, 100, 1), RangeError, `elapsed=${String(elapsed)} 应抛错`);
  }
  for (const u of [0, -1, NaN]) {
    assert.throws(() => batchAmortizedDurationMs(10, 100, u), RangeError);
  }
});

test('measureBatchLoop：注入 clock 测墙钟并返回均摊统计，fn 调用次数严格等于 iterations*K', () => {
  let nowMs = 1000;
  const clock = () => nowMs;
  const calls = [];
  const res = measureBatchLoop(4, 100, (globalIdx, batchIdx) => {
    calls.push([globalIdx, batchIdx]);
    nowMs += 0.5;
  }, { clock });

  assert.equal(calls.length, 400);
  assert.deepEqual(calls[0], [0, 0]);
  assert.deepEqual(calls[99], [99, 0]);
  assert.deepEqual(calls[100], [100, 1]);
  assert.deepEqual(calls[399], [399, 3]);

  assert.equal(res.totalElapsedMs, 200);
  assert.equal(res.totalCalls, 400);
  assert.equal(res.updatesPerBatch, 100);
  assert.equal(res.overallAmortizedMs, 0.5);
  assert.equal(res.perUpdateMs, 0.5);
  assert.ok(Math.abs(res.median - 0.5) < 1e-12);
  assert.equal(res.insufficient, false);
  assert.equal(res.quantizationWarning, false);
});

test('P2 回归：summarizeSamples 默认 minSamples=2（剔除到只剩 1 个样本判 insufficient）', () => {
  const s = summarizeSamples([10, 20, 30], { loadPcts: [10, 70, 80] });
  assert.equal(s.includedCount, 1);
  assert.equal(s.minSamples, 2);
  assert.equal(s.insufficient, true);
  assert.equal(s.median, null);

  const explicitOne = summarizeSamples([10, 20, 30], { loadPcts: [10, 70, 80], minSamples: 1 });
  assert.equal(explicitOne.insufficient, false);
  assert.equal(explicitOne.median, 10);
});

test('P2 回归：measureBatchLoop 提供只用保留批次的 includedAmortizedMs，并标明 perUpdateMs 是否含被剔除批次', () => {
  const loads = [10, 85, 10, 10];
  let now = 0;
  const clock = () => now;
  const res = measureBatchLoop(4, 10, (idx, batchIdx) => {
    now += batchIdx === 1 ? 10 : 1;
  }, { clock, loadPcts: loads, minSamples: 2 });

  assert.equal(res.includedCount, 3);
  assert.equal(res.excludedCount, 1);
  assert.equal(res.includedIndices && Array.isArray(res.includedIndices), true);
  assert.equal(res.includedBatchCount, 3);
  // 3 个保留批次各 10ms / (10 次*1 槽) = 1ms/次
  assert.ok(Math.abs(res.includedAmortizedMs - 1) < 1e-9, `includedAmortizedMs=${res.includedAmortizedMs}`);
  // 全批次总耗时 130ms / 40 次 = 3.25ms/次（含过载批次）
  assert.ok(Math.abs(res.perUpdateMs - 3.25) < 1e-9, `perUpdateMs=${res.perUpdateMs}`);
  assert.equal(res.perUpdateMsIncludesExcluded, true);
  assert.equal(res.perUpdateMsIncludesExcludedBatches, true);
  assert.match(res.perUpdateMsBasis, /including-excluded/);
  assert.ok(res.warnings.some((w) => w.includes('includedAmortizedMs')));

  // 样本不足时 includedAmortizedMs 为 null 而非假均摊
  const badRes = measureBatchLoop(4, 10, (idx, b) => { now += 1; }, {
    clock,
    loadPcts: [80, 85, 90, 10],
    minSamples: 2,
  });
  assert.equal(badRes.insufficient, true);
  assert.equal(badRes.includedAmortizedMs, null);
});

test('measureBatchLoop：支持 clock 对象注入、量化步长警告与默认时钟', () => {
  let tick = 0;
  const clockObj = { now: () => (tick += 10) };
  let counter = 0;
  const r = measureBatchLoop(3, 10, () => { counter += 1; }, { clock: clockObj, timerResolutionMs: 0.1 });
  assert.equal(counter, 30);
  assert.equal(r.quantizationWarning, false);

  let tinyNow = 0;
  const rTiny = measureBatchLoop(5, 100, () => {}, { clock: () => tinyNow, timerResolutionMs: 0.1 });
  assert.equal(rTiny.quantizationWarning, true);

  const rDefaultClock = measureBatchLoop(3, 50, (i) => { counter += i; });
  assert.equal(rDefaultClock.totalCalls, 150);
  assert.ok(Number.isFinite(rDefaultClock.perUpdateMs) && rDefaultClock.perUpdateMs >= 0);

  assert.throws(() => measureBatchLoop(0, 100, () => {}), RangeError);
  assert.throws(() => measureBatchLoop(1, 0, () => {}), RangeError);
  assert.throws(() => measureBatchLoop(1, 1, null), TypeError);
  let backwardsNow = 10;
  assert.throws(() => measureBatchLoop(1, 2, () => {}, { clock: () => (backwardsNow -= 5) }), RangeError);
});
