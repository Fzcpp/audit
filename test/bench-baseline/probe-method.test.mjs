import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PROBE_METHOD_SEGMENTED_V2,
  PROBE_METHOD_LEGACY,
  KERNEL_PROBE_V2_METHOD,
  CPU_PROBE_V2_METHOD,
  normalizeProbeMethod,
  median,
  upperMedian,
  coefficientOfVariation,
  runCvGatedWarmup,
  runSegmentedPasses,
} from '../../tools/bench-baseline/probe-sampling.mjs';
import {
  summarizeKernelSegments,
  runCpuLoopProbe,
  runKernelStepProbe,
  runKernelStepProbeV2,
  KERNEL_PROBE_ASSET_PATHS,
} from '../../tools/bench-baseline/probe.mjs';
import {
  PROTOCOL_POLICY,
  parseWrapperArgs,
} from '../../tools/bench-baseline/wrapper.mjs';
import {
  evaluateWindowValid,
  DEFAULT_WINDOW_POLICY,
} from '../../tools/bench-baseline/lock-lib.mjs';
import {
  loadFrozenBaselineFields,
  runProbeMethodSimulation,
  runSingleSpikeComparison,
  summarizeLegacyKernelRuns,
  parseArgs as parseSimArgs,
} from '../../tools/bench-baseline/probe-method-sim.mjs';
import { spawnSync } from 'node:child_process';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const TOOLS_DIR = path.join(AUDIT_ROOT, 'tools', 'bench-baseline');

function makeWindowMetaFromProbes(preK, postK, extra = {}) {
  const withRatioValues = (p) => (p ? { ...p, ratioValues: Array.isArray(p.ratioValues) ? p.ratioValues : Object.values(p.ratios || {}) } : null);
  const preW = withRatioValues(preK);
  const postW = withRatioValues(postK);
  return {
    drainTimedOut: false,
    slotsBeforeLock: 0,
    preSlotsBeforeLock: 0,
    postSlotsBeforeRelease: 0,
    preChromeCount: 0,
    postChromeCount: 0,
    foreignChromeMax: 0,
    lockCreatedByWrapper: true,
    lockHeldThroughout: true,
    lockMissingDuringRunCount: 0,
    lockReleased: true,
    lockExistsAfterRelease: false,
    scriptExitCode: 0,
    pageErrorsTotal: 0,
    contextsOpenAtEnd: 0,
    openContextsAfterClose: 0,
    contextLeakMax: 0,
    contextTrackingValid: true,
    functionalPass: true,
    probesPass: preW.pass === true && postW.pass === true,
    preLockProbeRequired: false,
    probes: { preWindow: preW, postWindow: postW, preLock: null },
    inLockPostDriftRatio: +(postK.primaryUs / preK.primaryUs).toFixed(4),
    outerPostDriftRatio: 1.0,
    maxLoadPctObserved: 10,
    allLoadsOk: true,
    sampleCounts: { 'cold-deck': 16, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32 },
    ...extra,
  };
}

test('冻结参数与 ±25% / [0.75,1.25] / 60% 硬门阈值保持原值且采样规则事先写死', () => {
  assert.equal(PROBE_METHOD_SEGMENTED_V2, 'segmented-median-v2');
  assert.equal(KERNEL_PROBE_V2_METHOD.segmentCount, 9);
  assert.equal(KERNEL_PROBE_V2_METHOD.passesPerSegment, 5);
  assert.equal(KERNEL_PROBE_V2_METHOD.segmentCount % 2, 1);
  assert.equal(KERNEL_PROBE_V2_METHOD.passesPerSegment % 2, 1);
  assert.equal(KERNEL_PROBE_V2_METHOD.warmupMinRounds, 6);
  assert.equal(KERNEL_PROBE_V2_METHOD.warmupMaxRounds, 20);
  assert.equal(KERNEL_PROBE_V2_METHOD.warmupCvWindow, 5);
  assert.equal(KERNEL_PROBE_V2_METHOD.warmupCvMax, 0.03);
  assert.equal(KERNEL_PROBE_V2_METHOD.thresholdPct, 25);

  assert.equal(CPU_PROBE_V2_METHOD.segmentCount, 9);
  assert.equal(CPU_PROBE_V2_METHOD.passesPerSegment, 5);
  assert.equal(CPU_PROBE_V2_METHOD.thresholdPct, 25);

  assert.equal(DEFAULT_WINDOW_POLICY.probeRatioMin, 0.75);
  assert.equal(DEFAULT_WINDOW_POLICY.probeRatioMax, 1.25);
  assert.equal(DEFAULT_WINDOW_POLICY.preLockProbeMaxDeviationPct, 25);
  assert.equal(DEFAULT_WINDOW_POLICY.driftRatioMin, 0.75);
  assert.equal(DEFAULT_WINDOW_POLICY.driftRatioMax, 1.25);
  assert.equal(DEFAULT_WINDOW_POLICY.maxLoadPct, 60);
  assert.equal(PROTOCOL_POLICY.probeRatioMin, 0.75);
  assert.equal(PROTOCOL_POLICY.probeRatioMax, 1.25);
  assert.equal(PROTOCOL_POLICY.driftRatioMin, 0.75);
  assert.equal(PROTOCOL_POLICY.driftRatioMax, 1.25);
  assert.equal(PROTOCOL_POLICY.maxLoadPct, 60);
  assert.equal(PROTOCOL_POLICY.preLockProbeMaxDeviationPct, 25);
  assert.equal(PROTOCOL_POLICY.probeMethod, PROBE_METHOD_SEGMENTED_V2);

  assert.equal(normalizeProbeMethod(undefined), PROBE_METHOD_SEGMENTED_V2);
  assert.equal(normalizeProbeMethod('v2'), PROBE_METHOD_SEGMENTED_V2);
  assert.equal(normalizeProbeMethod('legacy'), PROBE_METHOD_LEGACY);
  assert.throws(() => normalizeProbeMethod('unknown-method'), /未知探针方法/);

  assert.equal(parseWrapperArgs(['node', 'wrapper.mjs']).probeMethod, PROBE_METHOD_SEGMENTED_V2);
  assert.equal(parseWrapperArgs(['node', 'wrapper.mjs', '--probe-method', 'legacy']).probeMethod, PROBE_METHOD_LEGACY);
});

test('CV 门控预热：达到 CV<3% 后按 minRounds 提前停止；始终不收敛时严格停在 maxRounds 不补跑', () => {
  let calls = 0;
  const conv = runCvGatedWarmup(() => {
    calls += 1;
    return 1000 + (calls % 2 === 0 ? 1 : -1);
  }, { warmupMinRounds: 6, warmupMaxRounds: 20, warmupCvWindow: 5, warmupCvMax: 0.03 });
  assert.equal(calls, 6);
  assert.equal(conv.warmupRounds, 6);
  assert.equal(conv.warmupConverged, true);
  assert.ok(conv.warmupCvPct < 3);
  assert.equal(conv.warmupWindowValues.length, 5);

  let nonConvCalls = 0;
  const nonConv = runCvGatedWarmup(() => {
    nonConvCalls += 1;
    return nonConvCalls % 2 === 0 ? 1000 : 3000;
  }, { warmupMinRounds: 6, warmupMaxRounds: 20, warmupCvWindow: 5, warmupCvMax: 0.03 });
  assert.equal(nonConvCalls, 20);
  assert.equal(nonConv.warmupRounds, 20);
  assert.equal(nonConv.warmupConverged, false);
});

test('runSegmentedPasses：K=9 奇数段 × 段内 median → 跨段 median，拒绝偶数段/偶数 pass 歧义', () => {
  const seq = [100, 101, 99, 102, 98, 200, 201, 199, 202, 198, 50, 51, 49, 52, 48, 100, 100, 100, 100, 100, 101, 101, 101, 101, 101, 99, 99, 99, 99, 99, 102, 102, 102, 102, 102, 98, 98, 98, 98, 98, 100, 100, 100, 100, 100];
  let i = 0;
  const res = runSegmentedPasses(() => ({ v: seq[i++] }), { segmentCount: 9, passesPerSegment: 5 });
  assert.equal(res.segments.length, 9);
  assert.equal(res.allPasses.length, 45);
  assert.equal(res.overall.v, median(res.segments.map((s) => s.summary.v)));
  assert.throws(() => runSegmentedPasses(() => 1, { segmentCount: 8, passesPerSegment: 5 }), /奇数/);
  assert.throws(() => runSegmentedPasses(() => 1, { segmentCount: 9, passesPerSegment: 4 }), /奇数/);
  assert.ok(coefficientOfVariation([100, 102, 98, 101, 99]) < 0.03);
});

test('summarizeKernelSegments：偶发单段 4× 尖刺被 9 段中位数吸收且过 ±25% 门，持续 -30% 吞吐下降必判 windowValid=false', () => {
  const baseline = loadFrozenBaselineFields();
  const baseSeg = { timer: baseline.timer9MedUs, elixir: baseline.elixir3MedUs, idle16: baseline.idle16TotalUs, deck: baseline.deckUs, battle: baseline.battleUs, passCount: 5 };

  const cleanSegs = Array.from({ length: 9 }, () => ({ ...baseSeg }));
  const spikeSegs = cleanSegs.map((s, idx) => (idx === 4 ? { timer: s.timer * 4, elixir: s.elixir * 4, idle16: s.idle16 * 4, deck: s.deck * 4, battle: s.battle * 4, passCount: 5 } : { ...s }));
  const cleanSum = summarizeKernelSegments(cleanSegs, baseline, 25);
  const spikeSum = summarizeKernelSegments(spikeSegs, baseline, 25);
  assert.deepEqual(spikeSum.current, cleanSum.current);
  assert.equal(spikeSum.pass, true);
  assert.ok(spikeSum.maxDeviationPct < 25);
  assert.equal(evaluateWindowValid(makeWindowMetaFromProbes(cleanSum, spikeSum), DEFAULT_WINDOW_POLICY).windowValid, true);

  const slowSegs = Array.from({ length: 9 }, () => ({
    timer: baseSeg.timer / 0.7,
    elixir: baseSeg.elixir / 0.7,
    idle16: baseSeg.idle16 / 0.7,
    deck: baseSeg.deck / 0.7,
    battle: baseSeg.battle / 0.7,
    passCount: 5,
  }));
  const slowSum = summarizeKernelSegments(slowSegs, baseline, 25);
  assert.equal(slowSum.pass, false);
  assert.ok(slowSum.maxDeviationPct > 40);
  const verdict = evaluateWindowValid(makeWindowMetaFromProbes(cleanSum, slowSum), DEFAULT_WINDOW_POLICY);
  assert.equal(verdict.windowValid, false);
  assert.ok(verdict.failedChecks.includes('probesPass'));
  assert.ok(verdict.failedChecks.includes('postWindowProbeWithin25Pct'));

  const legacyPre = summarizeLegacyKernelRuns(Array.from({ length: 30 }, (_, i) => ({ timer: baseSeg.timer * (1 + (i % 3 - 1) * 0.01), elixir: baseSeg.elixir, idle16: baseSeg.idle16, deck: baseSeg.deck, battle: baseSeg.battle })), baseline);
  assert.equal(legacyPre.ratioValues.length, 6);
  assert.equal(typeof legacyPre.primaryUs, 'undefined');
});

test('runCpuLoopProbe / runKernelStepProbe 向后兼容字段与回退路径完整（纯 Node 无浏览器）', () => {
  const legacy = runCpuLoopProbe({ label: 'unit-legacy-cpu', method: 'legacy', iterations: 100000, reps: 5 });
  for (const k of ['mode', 'method', 'label', 'ts', 'elapsedMs', 'iterations', 'timesMs', 'primaryMs', 'primaryUs', 'maxDeviationPct', 'thresholdPct', 'pass']) {
    assert.ok(k in legacy, `legacy 缺少字段 ${k}`);
  }
  assert.equal(legacy.thresholdPct, 25);
  assert.equal(legacy.method, PROBE_METHOD_LEGACY);
  assert.equal(legacy.timesMs.length, 5);

  const v2 = runCpuLoopProbe({ label: 'unit-v2-cpu', method: 'segmented-median-v2', iterations: 50000 });
  for (const k of ['mode', 'method', 'label', 'ts', 'elapsedMs', 'iterations', 'timesMs', 'segmentMediansMs', 'segmentCount', 'passesPerSegment', 'warmupRounds', 'primaryMs', 'primaryUs', 'maxDeviationPct', 'thresholdPct', 'pass']) {
    assert.ok(k in v2, `v2 缺少字段 ${k}`);
  }
  assert.equal(v2.method, PROBE_METHOD_SEGMENTED_V2);
  assert.equal(v2.segmentCount, 9);
  assert.equal(v2.segmentMediansMs.length, 9);
  assert.equal(v2.timesMs.length, 9);
  assert.equal(v2.thresholdPct, 25);
  assert.ok(v2.primaryMs > 0);

  const fb = runKernelStepProbe({ label: 'unit-kernel-fallback', paths: { framesPath: '/nonexistent/frames.json', wasmDir: '/nonexistent', baselineJson: '/nonexistent/base.json' }, iterations: 30000 });
  assert.equal(fb.fallbackReason, 'kernel-probe-assets-unavailable');
  assert.ok(fb.primaryMs > 0);
});

test('离线对称确定性模拟（60 组，纯 Node 无 worker）：干净组低漂移、持续负载检出、1–3 段瞬时尖刺免疫', () => {
  const t0 = Date.now();
  const sim = runProbeMethodSimulation({ trials: 60, realCpuSpotCheckPairs: 0, seed: 1592594996 });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 4000, `模拟耗时应远小于 4s，实测 ${elapsed}ms`);
  assert.equal(sim.model.noWorkersNoEval, true);

  const c1 = sim.cleanControlSteady;
  for (const m of [c1.v2SegmentedMedian, c1.legacyKernelProbe]) {
    assert.ok(m.postVsPreDriftPct.p95 < 10, `对称干净组 P95=${m.postVsPreDriftPct.p95}% 应 <10%`);
    assert.ok(m.postVsPreDriftPct.max < 10, `对称干净组 max=${m.postVsPreDriftPct.max}% 应 <10%`);
    assert.equal(m.over25PctRatePostPreDrift, 0);
  }

  const c2 = sim.cleanControlColdStartStress;
  assert.ok(c2.v2SegmentedMedian.postVsPreDriftPct.p95 < 10, `对称冷启动 v2 P95=${c2.v2SegmentedMedian.postVsPreDriftPct.p95}% 应 <10%`);
  assert.ok(c2.legacyKernelProbe.postVsPreDriftPct.p95 < 10, `对称冷启动 legacy P95=${c2.legacyKernelProbe.postVsPreDriftPct.p95}% 同样应 <10%`);
  assert.ok(c2.v2SegmentedMedian.warmupRounds.max <= KERNEL_PROBE_V2_METHOD.warmupMaxRounds);
  assert.ok(c2.legacyKernelProbe.postWindowFail25Rate > c2.v2SegmentedMedian.postWindowFail25Rate,
    `残余预热尾导致 legacy 对基线水位偏离 >25% 的比例（${c2.legacyKernelProbe.postWindowFail25Rate}%）应高于 v2（${c2.v2SegmentedMedian.postWindowFail25Rate}%）`);

  for (const s of sim.throughputDropSensitivity) {
    if (s.knownThroughputDropPct >= 30) {
      assert.equal(s.v2SegmentedMedian.over20PctDetectionRatePostPreDrift, 100, `-${s.knownThroughputDropPct}% 吞吐下降必须 100% 检出 >20% 偏离`);
      assert.equal(s.v2SegmentedMedian.over25PctRatePostPreDrift, 100, `-${s.knownThroughputDropPct}% 吞吐下降必须 100% 触发超 ±25% 门`);
    }
  }
  assert.equal(sim.m34LikeSustainedThrottleAfterElevatedPre.v2SegmentedMedian.windowValidRatePct, 0);

  const sp = sim.transientSingleSegmentSpikeImmunity;
  for (const key of ['1seg', '2seg', '3seg']) {
    const sc = sp.multiSegmentScenarios[key];
    assert.equal(sc.methods.v2K9S5MedianOfMedians.over25PctRate, 0, `${key} 毛刺下 v2 超 ±25% 应为 0%`);
    assert.ok(sc.methods.v2K9S5MedianOfMedians.driftPct.max < 15);
  }
  assert.ok(sp.methods.threeReps15PassMeanOfReps.over25PctRate >= 50);
  assert.ok(sp.methods.singleShotSample.over25PctRate >= 50);

  const spDirect = runSingleSpikeComparison({ trials: 30, seed: 42, spikeSlowdownMultiplier: 4, spikeSegmentCount: 1 });
  assert.equal(spDirect.methods.v2K9S5MedianOfMedians.over25PctRate, 0);
  assert.ok(spDirect.methods.fiveUnitSamplesEach5PassSumMean.over25PctRate > spDirect.methods.v2K9S5MedianOfMedians.over25PctRate);
});

test('probe-method-sim CLI 解析：--seed 生效、未知参数与非法值抛错并非零退出', () => {
  const parsed = parseSimArgs(['node', 'probe-method-sim.mjs', '--trials', '120', '--seed', '12345', '--real-spot-check', '0']);
  assert.equal(parsed.seed, 12345);
  assert.equal(parsed.trials, 120);
  assert.equal(parsed.realCpuSpotCheckPairs, 0);
  assert.throws(() => parseSimArgs(['node', 'x.mjs', '--bogus-flag']), /未知参数/);
  assert.throws(() => parseSimArgs(['node', 'x.mjs', '--seed']), /需要一个值/);
  assert.throws(() => parseSimArgs(['node', 'x.mjs', '--seed', 'abc']), /有限数字/);
  assert.throws(() => parseSimArgs(['node', 'x.mjs', '--trials', '1']), />=2/);

  const scriptPath = path.join(TOOLS_DIR, 'probe-method-sim.mjs');
  const okRun = spawnSync(process.execPath, [scriptPath, '--trials', '2', '--seed', '12345', '--real-spot-check', '0'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(okRun.status, 0, okRun.stderr);
  assert.ok(okRun.stdout.includes('seed=12345'));

  const badFlagRun = spawnSync(process.execPath, [scriptPath, '--bogus-flag'], { encoding: 'utf8', timeout: 30000 });
  assert.notEqual(badFlagRun.status, 0);
  assert.ok(String(badFlagRun.stderr).includes('未知参数'));
});

test('runKernelStepProbeV2 status 失败重试使用全新实例（不在污染实例上重放）', () => {
  const created = [];
  const timesFilled = [];
  const res = runKernelStepProbeV2({
    label: 'unit-retry-fresh-instance',
    createInstance: () => {
      const tag = { id: created.length + 1 };
      created.push(tag);
      return tag;
    },
    runPassTimes: (apiObj, timesUs) => {
      timesUs.fill(1000);
      timesFilled.push(apiObj.id);
      if (apiObj.id % 2 === 1) return false;
      return true;
    },
  });
  assert.ok(res.pass === true || typeof res.pass === 'boolean');
  assert.ok(created.length >= 2);
  for (let i = 0; i + 1 < created.length; i += 2) {
    assert.equal(timesFilled[i], created[i].id, '第 1 次 attempt 必须用第 1 个实例');
    assert.equal(timesFilled[i + 1], created[i + 1].id, '第 2 次 attempt 必须换用下一个全新实例');
    assert.notEqual(created[i], created[i + 1]);
  }
  assert.equal(timesFilled.length % 2, 0, '全部 pass 都应在第 2 次全新实例重试后成功');
});

test('runKernelStepProbeV2 连续两次 status 失败拒绝计入样本并抛错（真实资产路径存在时）', (t) => {
  if (!KERNEL_PROBE_ASSET_PATHS || !fs.existsSync(KERNEL_PROBE_ASSET_PATHS.framesPath)) return t.skip('kernel 资产不可用，跳过');
  let calls = 0;
  const instances = new Set();
  assert.throws(() => runKernelStepProbeV2({
    label: 'unit-retry-always-fail',
    createInstance: () => {
      const obj = { seq: ++calls };
      instances.add(obj);
      return obj;
    },
    runPassTimes: () => false,
  }), /LKO2 status != 0/);
  assert.equal(calls, 2, '单个 pass 最多尝试 2 次（原始实例 1 个 + 全新重试实例 1 个）即抛错，不无限重掷');
  assert.equal(instances.size, 2);
});

test('M34 两次归档 outerMeta 只读取证：postWindow.maxDeviationPct 是相对冻结基线的偏离而非 post/pre 漂移', () => {
  const dir = path.join(AUDIT_ROOT, 'reports', 'baseline');
  const a1 = JSON.parse(fs.readFileSync(path.join(dir, 'outerMeta-attempt-1.json'), 'utf8'));
  const a2 = JSON.parse(fs.readFileSync(path.join(dir, 'outerMeta-attempt-2.json'), 'utf8'));

  assert.equal(a1.probes.postWindow.maxDeviationPct, 50.6);
  assert.equal(a2.probes.postWindow.maxDeviationPct, 51.2);
  for (const a of [a1, a2]) {
    const pw = a.probes.preWindow;
    const po = a.probes.postWindow;
    assert.equal(po.current.runs, 30);
    assert.equal(po.rounds, 35);
    assert.equal(po.warmupRounds, 5);
    assert.equal(Object.keys(po.ratios).length, 6);
    const maxKey = Object.entries(po.ratios).reduce((best, [k, r]) => (Math.abs(r - 1) > Math.abs(po.ratios[best] - 1) ? k : best), 'aggregate18Us');
    assert.equal(maxKey, a === a1 ? 'timer9MedUs' : 'elixir3MedUs');
    assert.ok(Math.abs(po.ratios[maxKey] - 1) * 100 - po.maxDeviationPct < 0.2);

    const restRatios = Object.entries(po.ratios)
      .filter(([k]) => k !== maxKey)
      .map(([, r]) => r)
      .sort((a, b) => a - b);
    const remMeanDevPct = restRatios.reduce((s, r) => s + (r - 1) * 100, 0) / restRatios.length;
    if (a === a1) {
      assert.ok(Math.abs(remMeanDevPct - 47.444) < 1e-3, `A1 去掉最大项后其余 5 项平均偏离应为 47.444%，实测 ${remMeanDevPct}`);
    } else {
      assert.ok(Math.abs(remMeanDevPct - 46.378) < 1e-3, `A2 去掉最大项后其余 5 项平均偏离应为 46.378%，实测 ${remMeanDevPct}`);
    }

    const postPreAggregate = +(po.primaryUs / pw.primaryUs).toFixed(4);
    assert.ok(Math.abs(postPreAggregate - a.inLockPostDriftRatio) < 1e-4);
    assert.ok(postPreAggregate < 1.26);
  }

  assert.equal(a1.inLockPostDriftRatio, 1.2552);
  assert.equal(a1.outerPostDriftRatio, 0.9636);
  assert.equal(a1.maxLoadPctObserved, 74.64);
  assert.deepEqual(a1.windowValidFailedChecks, ['probesPass', 'postWindowProbeWithin25Pct', 'postDriftWithinThreshold', 'allLoadsOk']);

  assert.equal(a2.inLockPostDriftRatio, 1.2174);
  assert.equal(a2.outerPostDriftRatio, 1.3069);
  assert.equal(a2.maxLoadPctObserved, 34.77);
  assert.deepEqual(a2.windowValidFailedChecks, ['probesPass', 'postWindowProbeWithin25Pct', 'postDriftWithinThreshold']);

  assert.deepEqual(a1.probes.outerPostCpu.timesMs, [76.328, 78.328, 85.713, 79.599, 79.451]);
  assert.equal(upperMedian(a1.probes.outerPostCpu.timesMs), 79.451);
});

test('bench-baseline 全部工具脚本无 eval( / new Function( / worker_threads，LF 行尾', () => {
  const files = fs.readdirSync(TOOLS_DIR).filter((f) => f.endsWith('.mjs'));
  assert.ok(files.includes('probe-method-sim.mjs'));
  assert.ok(files.includes('probe-sampling.mjs'));
  for (const f of files) {
    const raw = fs.readFileSync(path.join(TOOLS_DIR, f));
    assert.ok(!raw.includes(0x0d), `${f} 含 CR 字符（必须纯 LF）`);
    const text = raw.toString('utf8');
    assert.ok(!/\beval\s*\(/.test(text), `${f} 含 eval(`);
    assert.ok(!/new\s+Function\s*\(/.test(text), `${f} 含 new Function(`);
    assert.ok(!/worker_threads/.test(text), `${f} 不应引入 worker_threads（避免多线程争抢与孤儿线程）`);
  }
});
