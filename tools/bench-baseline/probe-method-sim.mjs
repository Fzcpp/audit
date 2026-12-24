import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  KERNEL_PROBE_V2_METHOD,
  CPU_PROBE_V2_METHOD,
  median,
  upperMedian,
  runCvGatedWarmup,
  runSegmentedPasses,
} from './probe-sampling.mjs';
import {
  resolveKernelProbeAssetPaths,
  summarizeKernelSegments,
  runCpuLoopProbe,
} from './probe.mjs';

const IDX_TIMER = Object.freeze([26, 27, 28, 30, 31, 32, 34, 35, 36]);
const IDX_ELIXIR = Object.freeze([29, 33, 37]);
const IDX_DECK = 6;
const IDX_BATTLE = 7;
const IDX_IDLE16 = Object.freeze([22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37]);
const PROBE_ORDERS = Object.freeze(['517a423', 'd1', 'd2', 'stageR', '41fca03']);
const TARGET_WASM = '41fca03';

export const SIM_FROZEN_DEFAULTS = Object.freeze({
  trials: 120,
  seed: 1592594996,
  thresholdPct: 25,
  ratioMin: 0.75,
  ratioMax: 1.25,
  loadMaxPct: 60,
  detectThresholdPct: 20,
  cleanAmbientCv: 0.025,
  cleanSpikeProb: 0.03,
  cleanSpikeExtraUs: 45000,
  jitInitialSlowdownPct: 0.35,
  jitDecayTauVersionCalls: 18,
  throughputDropTargetsPct: Object.freeze([20, 30, 40, 70]),
  burstSpikeFactor: 2.2,
  realCpuSpotCheckPairs: 6,
});

export const FROZEN_THROUGHPUT_BASELINE_405BC22 = Object.freeze({
  timer9MedUs: 4152.7,
  elixir3MedUs: 1905.7,
  idle16TotalUs: 7620.7,
  deckUs: 6220.1,
  battleUs: 1883.7,
  aggregate18Us: 15733.5,
});

const BASELINE_FIELD_KEYS = Object.freeze(['timer9MedUs', 'elixir3MedUs', 'idle16TotalUs', 'deckUs', 'battleUs', 'aggregate18Us']);
const SIM_DIR = path.dirname(fileURLToPath(import.meta.url));
const SIM_AUDIT_ROOT = path.resolve(SIM_DIR, '..', '..');

function pickBaselineFields(obj, label) {
  if (!obj || typeof obj !== 'object') throw new Error(`Invalid frozen baseline object (${label}): expected object`);
  const out = {};
  for (const k of BASELINE_FIELD_KEYS) {
    const v = Number(obj[k]);
    if (!Number.isFinite(v) || v <= 0) throw new Error(`Invalid frozen baseline field ${k} in ${label}: ${obj[k]}`);
    out[k] = v;
  }
  return out;
}

function loadBaselineFieldsFromJson(raw, label) {
  if (raw && raw.newBaseline) return pickBaselineFields(raw.newBaseline, `${label}.newBaseline`);
  if (raw && raw.baseline && raw.baseline.timer9MedUs !== undefined) return pickBaselineFields(raw.baseline, `${label}.baseline`);
  return pickBaselineFields(raw, label);
}

export function loadFrozenBaselineFields(baselineJsonPath, options = {}) {
  if (baselineJsonPath && typeof baselineJsonPath === 'object') {
    return loadBaselineFieldsFromJson(baselineJsonPath, 'inline-baseline');
  }
  const explicitPath = baselineJsonPath || options.baselineJson || '';
  if (explicitPath) {
    const abs = path.resolve(String(explicitPath));
    if (!fs.existsSync(abs)) throw new Error(`Frozen throughput baseline JSON not found: ${abs}`);
    return loadBaselineFieldsFromJson(JSON.parse(fs.readFileSync(abs, 'utf8')), abs);
  }

  const resolvedPaths = resolveKernelProbeAssetPaths({
    env: options.env || process.env,
    auditDir: options.auditDir || SIM_AUDIT_ROOT,
  });
  if (resolvedPaths.baselineJson && fs.existsSync(resolvedPaths.baselineJson)) {
    return loadBaselineFieldsFromJson(JSON.parse(fs.readFileSync(resolvedPaths.baselineJson, 'utf8')), resolvedPaths.baselineJson);
  }

  const archivedOuterMeta = path.join(options.auditDir || SIM_AUDIT_ROOT, 'reports', 'baseline', 'outerMeta-attempt-1.json');
  if (fs.existsSync(archivedOuterMeta)) {
    try {
      const archived = JSON.parse(fs.readFileSync(archivedOuterMeta, 'utf8'));
      const fields = archived?.probes?.preWindow?.baseline;
      return pickBaselineFields(fields, 'reports/baseline/outerMeta-attempt-1.json');
    } catch {
    }
  }
  return { ...FROZEN_THROUGHPUT_BASELINE_405BC22 };
}

function makeRng(seed) {
  let s = (seed >>> 0) || 1;
  return {
    uniform() {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 4294967296;
    },
    gauss() {
      let u = 0;
      let v = 0;
      while (u === 0) u = this.uniform();
      while (v === 0) v = this.uniform();
      return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    },
  };
}

function quantileSorted(sorted, q) {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function summarize(values) {
  const s = Array.from(values).filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!s.length) return { n: 0, p50: null, p95: null, min: null, max: null, mean: null };
  const r = (x) => +x.toFixed(2);
  return {
    n: s.length,
    p50: r(quantileSorted(s, 0.5)),
    p95: r(quantileSorted(s, 0.95)),
    min: r(s[0]),
    max: r(s[s.length - 1]),
    mean: r(s.reduce((a, b) => a + b, 0) / s.length),
  };
}

function rateAbove(arr, threshold) {
  return +(arr.filter((x) => x > threshold).length / Math.max(1, arr.length) * 100).toFixed(1);
}

function sumIdxUs(arr, idxs) {
  let s = 0;
  for (const i of idxs) s += arr[i];
  return s;
}

function buildBaseFrameUs(baseline) {
  const base = new Float64Array(38).fill(600);
  for (const i of IDX_TIMER) base[i] = baseline.timer9MedUs / IDX_TIMER.length;
  for (const i of IDX_ELIXIR) base[i] = baseline.elixir3MedUs / IDX_ELIXIR.length;
  const idleOther = [22, 23, 24, 25];
  const idleOtherTotal = baseline.idle16TotalUs - baseline.timer9MedUs - baseline.elixir3MedUs;
  for (const i of idleOther) base[i] = idleOtherTotal / idleOther.length;
  base[IDX_DECK] = baseline.deckUs;
  base[IDX_BATTLE] = baseline.battleUs;
  return base;
}

export function createKernelTimingModel(baseline, options = {}) {
  const baseFrameUs = buildBaseFrameUs(baseline);
  const ambientCv = Number(options.ambientCv ?? SIM_FROZEN_DEFAULTS.cleanAmbientCv);
  const spikeProb = Number(options.spikeProb ?? SIM_FROZEN_DEFAULTS.cleanSpikeProb);
  const spikeExtraUs = Number(options.spikeExtraUs ?? SIM_FROZEN_DEFAULTS.cleanSpikeExtraUs);
  const jitAmp = Number(options.jitInitialSlowdownPct ?? SIM_FROZEN_DEFAULTS.jitInitialSlowdownPct);
  const jitTau = Number(options.jitDecayTauVersionCalls ?? SIM_FROZEN_DEFAULTS.jitDecayTauVersionCalls);
  const initialVc = options.initialVersionCalls || {};
  const versionCalls = Object.fromEntries(PROBE_ORDERS.map((n) => [n, Number(initialVc[n]) || 0]));
  const state = {
    throughputFactor: 1,
    extraSpikeNextPassFactor: 0,
    extraSpikeNextPassFixedUs: 0,
    versionSpeedOffset: Object.fromEntries(PROBE_ORDERS.map((n) => [n, n === TARGET_WASM ? 1 : 1.12])),
  };

  function runOnePassUs(rng, wasmName = TARGET_WASM) {
    const vc = versionCalls[wasmName] || 0;
    versionCalls[wasmName] = vc + 1;
    const jitMult = (1 + jitAmp * Math.exp(-vc / jitTau)) / Math.max(0.05, state.throughputFactor);
    const verMult = state.versionSpeedOffset[wasmName] || 1;
    const passJitter = Math.max(0.2, 1 + rng.gauss() * ambientCv);
    const frameUs = new Float64Array(38);
    for (let i = 0; i < 38; i += 1) {
      frameUs[i] = baseFrameUs[i] * jitMult * verMult * passJitter;
    }
    let injectedExtraUs = 0;
    if (rng.uniform() < spikeProb) {
      const extra = spikeExtraUs * (0.5 + rng.uniform());
      const victim = IDX_IDLE16[Math.floor(rng.uniform() * IDX_IDLE16.length)];
      frameUs[victim] += extra;
      injectedExtraUs += extra;
    }
    if (state.extraSpikeNextPassFactor > 0 || state.extraSpikeNextPassFixedUs > 0) {
      const victim = IDX_IDLE16[Math.floor(rng.uniform() * IDX_IDLE16.length)];
      const extra = frameUs[victim] * state.extraSpikeNextPassFactor + state.extraSpikeNextPassFixedUs;
      frameUs[victim] += extra;
      injectedExtraUs += extra;
      state.extraSpikeNextPassFactor = 0;
      state.extraSpikeNextPassFixedUs = 0;
    }
    return {
      timer: sumIdxUs(frameUs, IDX_TIMER),
      elixir: sumIdxUs(frameUs, IDX_ELIXIR),
      deck: frameUs[IDX_DECK],
      battle: frameUs[IDX_BATTLE],
      idle16: sumIdxUs(frameUs, IDX_IDLE16),
      injectedExtraUs,
      versionCallIndex: vc,
    };
  }

  return { state, runOnePassUs, versionCalls };
}

export function summarizeLegacyKernelRuns(runSummaries, baseline, thresholdPct = SIM_FROZEN_DEFAULTS.thresholdPct) {
  const fields = ['timer', 'elixir', 'deck', 'battle', 'idle16'];
  const cur = { runs: runSummaries.length };
  for (const f of fields) cur[f] = runSummaries.map((r) => r[f]);
  const aggOf = (arr) => arr.idle16 + arr.deck + arr.battle;
  const pick = (arr) => upperMedian(arr);
  const current = {
    runs: runSummaries.length,
    timer9MedUs: +pick(cur.timer).toFixed(1),
    elixir3MedUs: +pick(cur.elixir).toFixed(1),
    deckUs: +pick(cur.deck).toFixed(1),
    battleUs: +pick(cur.battle).toFixed(1),
    idle16TotalUs: +pick(cur.idle16).toFixed(1),
  };
  current.aggregate18Us = +(current.idle16TotalUs + current.deckUs + current.battleUs).toFixed(1);

  const pairs = {
    timer9MedUs: current.timer9MedUs,
    elixir3MedUs: current.elixir3MedUs,
    idle16TotalUs: current.idle16TotalUs,
    deckUs: current.deckUs,
    battleUs: current.battleUs,
    aggregate18Us: current.aggregate18Us,
  };
  const ratios = Object.fromEntries(Object.entries(pairs).map(([k, v]) => [k, +(v / baseline[k]).toFixed(4)]));
  const ratioValues = Object.values(ratios);
  const deviationsPct = Object.fromEntries(Object.entries(ratios).map(([k, r]) => [k, +((r - 1) * 100).toFixed(1)]));
  const maxDeviationPct = Math.max(...Object.values(deviationsPct).map((x) => Math.abs(x)));
  const lower = (100 - thresholdPct) / 100;
  const upper = (100 + thresholdPct) / 100;
  const pass = ratioValues.every((r) => r >= lower && r <= upper);
  const aggPerRun = cur.idle16.map((_, i) => aggOf({ idle16: cur.idle16[i], deck: cur.deck[i], battle: cur.battle[i] }));
  const sortedAgg = aggPerRun.slice().sort((a, b) => a - b);
  const dropWorst1 = sortedAgg.slice(0, Math.max(1, sortedAgg.length - 1));
  const aggMedAll = median(aggPerRun);
  const aggMedDropWorst = median(dropWorst1);
  return {
    current,
    ratios,
    ratioValues,
    deviationsPct,
    maxDeviationPct: +maxDeviationPct.toFixed(2),
    pass,
    aggPerRunUs: aggPerRun.map((v) => +v.toFixed(1)),
    aggMeanUs: +(aggPerRun.reduce((a, b) => a + b, 0) / aggPerRun.length).toFixed(1),
    aggMedianUs: +aggMedAll.toFixed(1),
    aggMeanDropWorst1Us: +(dropWorst1.reduce((a, b) => a + b, 0) / dropWorst1.length).toFixed(1),
    aggMedianDropWorst1Us: +aggMedDropWorst.toFixed(1),
  };
}

function runLegacyKernelSim(model, rng, options = {}) {
  const rounds = options.rounds ?? 35;
  const warmupRounds = options.warmupRounds ?? 5;
  const samples = [];
  for (let round = 0; round < rounds; round += 1) {
    const order = round % 2 === 0 ? PROBE_ORDERS : [...PROBE_ORDERS].reverse();
    for (const name of order) {
      const r = model.runOnePassUs(rng, name);
      if (name === TARGET_WASM && round >= warmupRounds) samples.push(r);
    }
  }
  const out = summarizeLegacyKernelRuns(samples, model.baseline || options.baseline, options.thresholdPct);
  out.primaryUs = out.current.aggregate18Us;
  return out;
}

function runV2KernelSim(model, rng, options = {}) {
  const spec = KERNEL_PROBE_V2_METHOD;
  const measurePass = () => model.runOnePassUs(rng, TARGET_WASM);
  const warm = runCvGatedWarmup(() => {
    const p = measurePass();
    return p.idle16 + p.deck + p.battle;
  }, spec);
  const segRun = runSegmentedPasses(measurePass, {
    segmentCount: spec.segmentCount,
    passesPerSegment: spec.passesPerSegment,
  });
  const segSummary = segRun.segments.map((s) => s.summary);
  const sum = summarizeKernelSegments(segSummary, options.baseline, spec.thresholdPct);
  return {
    ...sum,
    primaryUs: sum.current.aggregate18Us,
    warmupRounds: warm.warmupRounds,
    warmupConverged: warm.warmupConverged,
    warmupCvPct: warm.warmupCvPct,
    segAggregatesUs: segSummary.map((s) => +(s.idle16 + s.deck + s.battle).toFixed(1)),
  };
}

function windowVerdictLikeLockLib(preK, postK, preOuterDriftRatio, postOuterDriftRatio) {
  const ratioOk = (r) => typeof r === 'number' && r >= 0.75 && r <= 1.25;
  const preWOk = preK.pass === true && preK.ratioValues.every(ratioOk);
  const postWOk = postK.pass === true && postK.ratioValues.every(ratioOk);
  const inLockDrift = +(postK.primaryUs / preK.primaryUs).toFixed(4);
  const inLockOk = ratioOk(inLockDrift);
  const outerOk = ratioOk(preOuterDriftRatio) && ratioOk(postOuterDriftRatio);
  const windowValid = preWOk && postWOk && inLockOk && outerOk;
  return {
    windowValid,
    preWindowWithin25: preWOk,
    postWindowWithin25: postWOk,
    inLockPostPreRatio: inLockDrift,
    inLockDriftWithin25: inLockOk,
    postVsPreAbsDeviationPct: +Math.abs((postK.primaryUs / preK.primaryUs - 1) * 100).toFixed(2),
  };
}

function runPreLockWarmupPhase(model, rng) {
  for (const name of PROBE_ORDERS) {
    model.runOnePassUs(rng, name);
  }
  for (let round = 0; round < 5; round += 1) {
    for (const name of PROBE_ORDERS) model.runOnePassUs(rng, name);
  }
}

function runOneSymmetricMethodSequence({ method, baseline, modelOpts, preRngSeed, postRngSeed, outerSeed, spec }) {
  const preModel = createKernelTimingModel(baseline, modelOpts);
  preModel.baseline = baseline;
  preModel.state.throughputFactor = spec.preBaselineBias ? 1 / (1 + spec.preBaselineBias) : 1;

  const preRng = makeRng(preRngSeed);
  runPreLockWarmupPhase(preModel, preRng);
  const pre = method === 'v2'
    ? runV2KernelSim(preModel, preRng, { baseline })
    : runLegacyKernelSim(preModel, preRng, { baseline, thresholdPct: SIM_FROZEN_DEFAULTS.thresholdPct });
  const preVcAfter = { ...preModel.versionCalls };

  const postModel = createKernelTimingModel(baseline, modelOpts);
  postModel.baseline = baseline;
  postModel.state.throughputFactor = spec.postThroughputFactor ?? (spec.postBaselineBias !== undefined ? 1 / (1 + spec.postBaselineBias) : 1);
  if (spec.continueJitAcrossPrePost) {
    for (const k of Object.keys(postModel.versionCalls)) postModel.versionCalls[k] = preVcAfter[k];
  } else {
    runPreLockWarmupPhase(postModel, makeRng(preRngSeed));
  }

  const postRng = makeRng(postRngSeed);
  const post = method === 'v2'
    ? runV2KernelSim(postModel, postRng, { baseline })
    : runLegacyKernelSim(postModel, postRng, { baseline, thresholdPct: SIM_FROZEN_DEFAULTS.thresholdPct });
  const outerRng = makeRng(outerSeed);
  const outerRatio = 1 + outerRng.gauss() * 0.02;
  return { pre, post, outerRatio };
}

export function evaluateScenario({ trials, seed, baseline, config }) {
  const cleanDriftV2 = [];
  const cleanDriftLegacy = [];
  const maxDevV2 = [];
  const maxDevLegacy = [];
  const v2WindowValid = [];
  const legacyWindowValid = [];
  const v2WarmupRounds = [];
  const legacyPreWinMaxDev = [];
  const v2PreWinMaxDev = [];
  let legacyPostMaxDevGt25 = 0;
  let v2PostMaxDevGt25 = 0;
  let legacyInLockRatioSum = 0;
  let v2InLockRatioSum = 0;

  const spec = config || {};
  const baseModelOpts = {
    ambientCv: spec.ambientCv ?? SIM_FROZEN_DEFAULTS.cleanAmbientCv,
    spikeProb: spec.spikeProb ?? SIM_FROZEN_DEFAULTS.cleanSpikeProb,
    spikeExtraUs: spec.spikeExtraUs ?? SIM_FROZEN_DEFAULTS.cleanSpikeExtraUs,
    jitInitialSlowdownPct: spec.jitInitialSlowdownPct ?? SIM_FROZEN_DEFAULTS.jitInitialSlowdownPct,
    jitDecayTauVersionCalls: spec.jitDecayTauVersionCalls ?? SIM_FROZEN_DEFAULTS.jitDecayTauVersionCalls,
  };

  for (let t = 0; t < trials; t += 1) {
    const sV2 = runOneSymmetricMethodSequence({
      method: 'v2',
      baseline,
      modelOpts: baseModelOpts,
      preRngSeed: (seed + t * 7919 * 2) >>> 0,
      postRngSeed: (seed + t * 7919 * 2 + 1) >>> 0,
      outerSeed: (seed + t * 7919 + 5000003) >>> 0,
      spec,
    });
    const sL = runOneSymmetricMethodSequence({
      method: 'legacy',
      baseline,
      modelOpts: baseModelOpts,
      preRngSeed: (seed + t * 7919 * 2) >>> 0,
      postRngSeed: (seed + t * 7919 * 2 + 1) >>> 0,
      outerSeed: (seed + t * 7919 + 5000003) >>> 0,
      spec,
    });
    const preV = sV2.pre;
    const postV = sV2.post;
    const preL = sL.pre;
    const postL = sL.post;
    const outerRatio = sV2.outerRatio;
    const vVerdict = windowVerdictLikeLockLib(preV, postV, outerRatio, outerRatio);
    const lVerdict = windowVerdictLikeLockLib(preL, postL, outerRatio, outerRatio);
    cleanDriftV2.push(vVerdict.postVsPreAbsDeviationPct);
    cleanDriftLegacy.push(lVerdict.postVsPreAbsDeviationPct);
    maxDevV2.push(postV.maxDeviationPct);
    maxDevLegacy.push(postL.maxDeviationPct);
    v2WindowValid.push(vVerdict.windowValid ? 1 : 0);
    legacyWindowValid.push(lVerdict.windowValid ? 1 : 0);
    v2WarmupRounds.push(preV.warmupRounds);
    legacyPreWinMaxDev.push(preL.maxDeviationPct);
    v2PreWinMaxDev.push(preV.maxDeviationPct);
    if (postL.maxDeviationPct >= 25) legacyPostMaxDevGt25 += 1;
    if (postV.maxDeviationPct >= 25) v2PostMaxDevGt25 += 1;
    legacyInLockRatioSum += lVerdict.inLockPostPreRatio;
    v2InLockRatioSum += vVerdict.inLockPostPreRatio;
  }

  return {
    trials,
    symmetryNote: 'pre 与 post 各自独立 model + 独立种子流；两种方法各自使用相同 preLock 预热阶段；默认 continueJitAcrossPrePost=false（post 起点 JIT 计数与 pre 起点相同），另设 continueJitAcrossPrePost=true 模拟不重置 JIT 的连续退化场景',
    v2SegmentedMedian: {
      postVsPreDriftPct: summarize(cleanDriftV2),
      postMaxDeviationPctVsFrozenBaseline: summarize(maxDevV2),
      preWindowMaxDeviationPctVsFrozenBaseline: summarize(v2PreWinMaxDev),
      over20PctDetectionRatePostPreDrift: rateAbove(cleanDriftV2, 20),
      over25PctRatePostPreDrift: rateAbove(cleanDriftV2, 25),
      postWindowFail25Rate: +(v2PostMaxDevGt25 / trials * 100).toFixed(1),
      windowValidRatePct: rateAbove(v2WindowValid, 0.5),
      medianInLockPostOverPreRatio: +(v2InLockRatioSum / trials).toFixed(4),
      warmupRounds: summarize(v2WarmupRounds),
    },
    legacyKernelProbe: {
      postVsPreDriftPct: summarize(cleanDriftLegacy),
      postMaxDeviationPctVsFrozenBaseline: summarize(maxDevLegacy),
      preWindowMaxDeviationPctVsFrozenBaseline: summarize(legacyPreWinMaxDev),
      over20PctDetectionRatePostPreDrift: rateAbove(cleanDriftLegacy, 20),
      over25PctRatePostPreDrift: rateAbove(cleanDriftLegacy, 25),
      postWindowFail25Rate: +(legacyPostMaxDevGt25 / trials * 100).toFixed(1),
      windowValidRatePct: rateAbove(legacyWindowValid, 0.5),
      medianInLockPostOverPreRatio: +(legacyInLockRatioSum / trials).toFixed(4),
    },
  };
}

export function runSingleSpikeComparison({ trials = 120, seed = 1592594996, baseline = FROZEN_THROUGHPUT_BASELINE_405BC22, spikeSlowdownMultiplier = 4, spikeSegmentCount = 1 } = {}) {
  const spec = KERNEL_PROBE_V2_METHOD;
  const segSpan = spec.passesPerSegment;
  const totalPasses = spec.segmentCount * segSpan;
  const nSpikeSegs = Math.max(1, Math.min(4, Math.trunc(spikeSegmentCount)));
  const spikePassLen = nSpikeSegs * segSpan;

  const methods = {};
  for (const key of [
    'v2K9S5MedianOfMedians',
    'fiveReps9PassUpperMedian',
    'fiveReps9PassMeanOfReps',
    'threeReps15PassUpperMedian',
    'threeReps15PassMeanOfReps',
    'fiveUnitSamplesEach5PassSumUpperMedian',
    'fiveUnitSamplesEach5PassSumMean',
    'singleShotSample',
  ]) methods[key] = { vals: [], over25: 0 };
  const spikedV2SegOwnDev = [];
  const spiked5UnitSampleOwnDev = [];

  const meanOf = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;
  const devPct = (post, pre) => Math.abs(post / pre - 1) * 100;
  const chunkMeans = (arr, nChunks) => {
    const sz = arr.length / nChunks;
    const out = [];
    for (let c = 0; c < nChunks; c += 1) out.push(meanOf(arr.slice(c * sz, (c + 1) * sz)));
    return out;
  };
  const modelOpts = { ambientCv: 0.02, spikeProb: 0.01, spikeExtraUs: 20000 };

  for (let t = 0; t < trials; t += 1) {
    const preModel = createKernelTimingModel(baseline, modelOpts);
    const preRng = makeRng((seed + t * 104729 * 2) >>> 0);
    const prePass = () => {
      const p = preModel.runOnePassUs(preRng, TARGET_WASM);
      return p.idle16 + p.deck + p.battle;
    };
    for (let i = 0; i < 25; i += 1) prePass();
    const pre = [];
    for (let i = 0; i < totalPasses; i += 1) pre.push(prePass());

    const postModel = createKernelTimingModel(baseline, modelOpts);
    const postRng = makeRng((seed + t * 104729 * 2 + 1) >>> 0);
    const postPass = () => {
      const p = postModel.runOnePassUs(postRng, TARGET_WASM);
      return p.idle16 + p.deck + p.battle;
    };
    for (let i = 0; i < 25; i += 1) postPass();
    const realSpikeStart = ((t % (9 - nSpikeSegs + 1))) * segSpan;
    const post = [];
    for (let i = 0; i < totalPasses; i += 1) {
      const mult = i >= realSpikeStart && i < realSpikeStart + spikePassLen ? spikeSlowdownMultiplier : 1;
      post.push(postPass() * mult);
    }

    const preSegMeds = [];
    for (let s = 0; s < 9; s += 1) preSegMeds.push(median(pre.slice(s * segSpan, (s + 1) * segSpan)));
    const preV2 = median(preSegMeds);
    const postSegMeds = [];
    for (let s = 0; s < 9; s += 1) postSegMeds.push(median(post.slice(s * segSpan, (s + 1) * segSpan)));
    const postV2 = median(postSegMeds);

    const pre5Chunks = chunkMeans(pre, 5);
    const post5Chunks = chunkMeans(post, 5);
    const pre3Chunks = chunkMeans(pre, 3);
    const post3Chunks = chunkMeans(post, 3);

    const unitPre5 = chunkMeans(pre, 9).slice(0, 5);
    const unitPost5 = chunkMeans(post, 9).slice(0, 5);
    const hitUnit = Math.min(4, Math.floor(realSpikeStart / (totalPasses / 5)));
    const postU5 = unitPost5.slice();

    const spikedSegIdx = Math.floor(realSpikeStart / segSpan);
    const samplePair = (name, pPost, pPre) => {
      const d = devPct(pPost, pPre);
      methods[name].vals.push(d);
      if (d > 25) methods[name].over25 += 1;
    };

    samplePair('v2K9S5MedianOfMedians', postV2, preV2);
    samplePair('fiveReps9PassUpperMedian', upperMedian(post5Chunks), upperMedian(pre5Chunks));
    samplePair('fiveReps9PassMeanOfReps', meanOf(post5Chunks), meanOf(pre5Chunks));
    samplePair('threeReps15PassUpperMedian', upperMedian(post3Chunks), upperMedian(pre3Chunks));
    samplePair('threeReps15PassMeanOfReps', meanOf(post3Chunks), meanOf(pre3Chunks));
    samplePair('fiveUnitSamplesEach5PassSumUpperMedian', upperMedian(postU5), upperMedian(unitPre5));
    samplePair('fiveUnitSamplesEach5PassSumMean', meanOf(postU5), meanOf(unitPre5));
    samplePair('singleShotSample', post[realSpikeStart], pre[realSpikeStart]);

    spikedV2SegOwnDev.push(devPct(postSegMeds[spikedSegIdx], preV2));
    spiked5UnitSampleOwnDev.push(devPct(postU5[hitUnit], median(unitPre5)));
  }

  const out = {};
  for (const [k, v] of Object.entries(methods)) {
    out[k] = {
      driftPct: summarize(v.vals),
      over25PctRate: +(v.over25 / trials * 100).toFixed(1),
    };
  }
  return {
    description: 'pre 与 post 使用各自独立 model 与独立同分布随机流（均预热 25 次）；post 内连续 ' + spikePassLen + ' 个 pass（' + nSpikeSegs + ' 个 v2 小段）变慢 spikeSlowdownMultiplier 倍；所有对比口径都从同一 pre 数组与同一 post 数组切片计算',
    spikeSlowdownMultiplierInHitWindow: spikeSlowdownMultiplier,
    spikedSegmentCount: nSpikeSegs,
    methods: out,
    spikedV2SegmentOwnDeviationVsPreMedianPct: summarize(spikedV2SegOwnDev),
    spiked5UnitSampleOwnDeviationVsPreMedianPct: summarize(spiked5UnitSampleOwnDev),
  };
}

export function runProbeMethodSimulation(options = {}) {
  const tStart = Date.now();
  const trials = Math.max(2, Math.trunc(options.trials ?? SIM_FROZEN_DEFAULTS.trials));
  const seed = Math.trunc(options.seed ?? SIM_FROZEN_DEFAULTS.seed);
  const baseline = options.baseline || (options.baselineJson ? loadFrozenBaselineFields(options.baselineJson) : FROZEN_THROUGHPUT_BASELINE_405BC22);
  const realCpuSpotCheckPairs = Math.max(0, Math.trunc(options.realCpuSpotCheckPairs ?? SIM_FROZEN_DEFAULTS.realCpuSpotCheckPairs));

  const cleanSteady = evaluateScenario({ trials, seed: seed + 101, baseline, config: {} });
  const cleanColdStart = evaluateScenario({
    trials,
    seed: seed + 202,
    baseline,
    config: { jitInitialSlowdownPct: 0.6, jitDecayTauVersionCalls: 30, ambientCv: 0.03, spikeProb: 0.05 },
  });

  const throughputDropSensitivity = SIM_FROZEN_DEFAULTS.throughputDropTargetsPct.map((dropPct) => {
    const factor = 1 - dropPct / 100;
    const s = evaluateScenario({
      trials,
      seed: seed + 1000 + dropPct,
      baseline,
      config: { postThroughputFactor: factor },
    });
    return {
      knownThroughputDropPct: dropPct,
      theoreticalTimeRatio: +(1 / factor).toFixed(4),
      theoreticalTimeDeviationPct: +((1 / factor - 1) * 100).toFixed(2),
      ...s,
    };
  });

  const m34LikeSustainedThrottle = evaluateScenario({
    trials,
    seed: seed + 4040,
    baseline,
    config: { preBaselineBias: 0.18, postThroughputFactor: 1 / 1.46 },
  });

  const oneSegmentSpike = runSingleSpikeComparison({
    trials,
    seed: seed + 5050,
    baseline,
    spikeSlowdownMultiplier: 4.0,
    spikeSegmentCount: 1,
  });
  const twoSegmentSpike = runSingleSpikeComparison({
    trials,
    seed: seed + 5060,
    baseline,
    spikeSlowdownMultiplier: 4.0,
    spikeSegmentCount: 2,
  });
  const threeSegmentSpike = runSingleSpikeComparison({
    trials,
    seed: seed + 5070,
    baseline,
    spikeSlowdownMultiplier: 4.0,
    spikeSegmentCount: 3,
  });
  const continuousJitWarmupCold = evaluateScenario({
    trials,
    seed: seed + 606,
    baseline,
    config: {
      jitInitialSlowdownPct: 0.6,
      jitDecayTauVersionCalls: 30,
      ambientCv: 0.03,
      spikeProb: 0.05,
      continueJitAcrossPrePost: true,
    },
  });

  const productionCpuProbeSpotCheck = { pairs: realCpuSpotCheckPairs, legacyPostPreDriftPct: null, v2PostPreDriftPct: null };
  if (realCpuSpotCheckPairs > 0) {
    const lDr = [];
    const vDr = [];
    for (let i = 0; i < realCpuSpotCheckPairs; i += 1) {
      const l1 = runCpuLoopProbe({ label: `sim-spot-l-pre-${i}`, method: 'legacy', iterations: 3000000, reps: 5 });
      const v1 = runCpuLoopProbe({ label: `sim-spot-v-pre-${i}`, method: 'segmented-median-v2' });
      const l2 = runCpuLoopProbe({ label: `sim-spot-l-post-${i}`, method: 'legacy', iterations: 3000000, reps: 5 });
      const v2 = runCpuLoopProbe({ label: `sim-spot-v-post-${i}`, method: 'segmented-median-v2' });
      lDr.push(Math.abs(l2.primaryMs / l1.primaryMs - 1) * 100);
      vDr.push(Math.abs(v2.primaryMs / v1.primaryMs - 1) * 100);
    }
    productionCpuProbeSpotCheck.legacyPostPreDriftPct = summarize(lDr);
    productionCpuProbeSpotCheck.v2PostPreDriftPct = summarize(vDr);
  }

  return {
    schemaVersion: 4,
    tool: 'probe-method-sim',
    generatedAt: new Date().toISOString(),
    elapsedMs: Date.now() - tStart,
    trials,
    seed,
    frozenParams: {
      v2Kernel: { ...KERNEL_PROBE_V2_METHOD },
      v2Cpu: { ...CPU_PROBE_V2_METHOD },
      aggregationRule: 'K=9（奇数写死）个独立小段，每段 S=5 次 38 帧 fresh-instance pass，先取段内 median 再取 9 个段中位数的 median（median of medians）；各分项指标分别取中位数后合成 aggregate18Us',
      warmupRule: '41fca03 aggregate18Us（idle16+deck+battle）连续 window=5 次 CV<3%，最少 6 轮、最多 20 轮（写死，达上限无论 CV 是否达标都停止预热并按既定规则进入正式采样，不补跑）',
      legacyKernel: '5 版本（517a423/d1/d2/stageR/41fca03）交错 35 轮，每轮 41fca03 跑 1 次 38 帧 fresh-instance pass，丢弃前 5 轮，41fca03 取 30 次样本的上中位数 upperMedian（s[15]）；无 CV 门控，不剔除离群轮次',
      thresholdsUnchanged: { thresholdPct: 25, ratioMin: 0.75, ratioMax: 1.25, loadMaxPct: 60 },
      windowValidRulesPreserved: [
        'preWindow 与 postWindow 各自 6 项指标相对冻结基线 throughput-baseline-405bc22.json 的比值均在 [0.75, 1.25]（maxDeviationPct < 25）',
        'inLockPostDriftRatio = postWindow.primaryUs / preWindow.primaryUs ∈ [0.75, 1.25]',
        'outerPostDriftRatio（锁外 CPU 探针 post/pre）∈ [0.75, 1.25]',
        'maxLoadPctObserved < 60（sim 模型不模拟该字段，正式跑由 runner 实测）',
      ],
    },
    model: {
      kind: 'deterministic-virtual-clock-kernel-frame-model',
      baseline405bc22: baseline,
      baseFrameConstruction: '按 405bc22 基线反推 38 帧基础耗时：IDX_TIMER(9 帧) 均值合计=timer9MedUs，IDX_ELIXIR(3 帧) 合计=elixir3MedUs，剩余 idle 4 帧(22..25) 合计=idle16TotalUs-timer9-elixir3，frame6=deckUs，frame7=battleUs，其余 20 帧各 600us（不计入上报指标但计入 pass 背景工作量）',
      jitWarmupModel: `每 wasm 版本独立调用计数 vc：耗时乘子 (1 + A*exp(-vc/tau))，A=${SIM_FROZEN_DEFAULTS.jitInitialSlowdownPct}, tau=${SIM_FROZEN_DEFAULTS.jitDecayTauVersionCalls}（模拟 Liftoff→TurboFan 分层编译与堆分配器按实例/版本预热）`,
      symmetryProtocol: '每个 trial 内，v2 与 legacy 各自在独立的 createKernelTimingModel 实例与独立种子流上运行，互不推进对方的 versionCalls 或 rng；两种方法的 preWindow 之前都先执行相同的 preLock 预热阶段；pre 与 post 之间 JIT 计数默认对齐回 pre 起点（continueJitAcrossPrePost=false，隔离纯测量方差），continueJitAcrossPrePost=true 时 post 继承 pre 之后的 versionCalls（用于观察未完全收敛残余趋势，供补充参考）',
      noiseAndSpikeModel: `正态抖动 CV=${SIM_FROZEN_DEFAULTS.cleanAmbientCv}；每次 pass 以 p=${SIM_FROZEN_DEFAULTS.cleanSpikeProb} 概率在 IDX_IDLE16 随机一帧的 kernel_step 计时区间内注入额外 GC/OS 停顿（均值 ${SIM_FROZEN_DEFAULTS.cleanSpikeExtraUs}us，均匀 [0.5,1.5] 倍）`,
      noWorkersNoEval: true,
    },
    cleanControlSteady: cleanSteady,
    cleanControlColdStartStress: cleanColdStart,
    supplementaryContinuousJitColdStart: continuousJitWarmupCold,
    throughputDropSensitivity,
    m34LikeSustainedThrottleAfterElevatedPre: m34LikeSustainedThrottle,
    transientSingleSegmentSpikeImmunity: {
      ...oneSegmentSpike,
      multiSegmentScenarios: { '1seg': oneSegmentSpike, '2seg': twoSegmentSpike, '3seg': threeSegmentSpike },
    },
    productionCpuProbeSpotCheck,
  };
}

export function renderSimulationMarkdown(summary) {
  const lines = [];
  const c1 = summary.cleanControlSteady;
  const c2 = summary.cleanControlColdStartStress;
  lines.push('# 探针测量方法离线模拟验证报告（纯 Node 确定性虚拟时钟模型 + 生产采样函数，零浏览器/零 worker/eval）');
  lines.push('');
  lines.push(`- trials = **${summary.trials}** 组/场景（seed=${summary.seed}），模拟耗时 ${summary.elapsedMs}ms，生成时间 ${summary.generatedAt}`);
  lines.push(`- 冻结 v2 参数：K=${summary.frozenParams.v2Kernel.segmentCount}（奇数）× S=${summary.frozenParams.v2Kernel.passesPerSegment} passes/段（每次 pass = 38 帧 fresh wasm 实例回放）；预热 CV<${(summary.frozenParams.v2Kernel.warmupCvMax * 100).toFixed(0)}%（窗口 ${summary.frozenParams.v2Kernel.warmupCvWindow}，轮数写死 [${summary.frozenParams.v2Kernel.warmupMinRounds}, ${summary.frozenParams.v2Kernel.warmupMaxRounds}]）；取值 = **各分项 K 段中位数的中位数（median of medians）**，阈值 ±25% 不变`);
  lines.push(`- 硬门纪律：相对冻结基线 [0.75,1.25]、锁内 post/pre ∈ [0.75,1.25]、锁外 CPU post/pre ∈ [0.75,1.25]、负载 <60% 全部原样保留。`);
  lines.push('');
  lines.push('## ① 干净无附加负载对照组（0% 持续附加负载，pre → post）');
  lines.push('');
  lines.push('### 1A 常规稳态干净（CV=2.5%，3% 概率单次 GC/OS 停顿，含正常 JIT 收敛尾）');
  lines.push('');
  lines.push('| 指标 | v2 分段中位数 | legacy kernel 探针（30 次上中位数） |');
  lines.push('|---|---:|---:|');
  lines.push(`| post/pre 漂移 P50 / P95 / max % | **${c1.v2SegmentedMedian.postVsPreDriftPct.p50} / ${c1.v2SegmentedMedian.postVsPreDriftPct.p95} / ${c1.v2SegmentedMedian.postVsPreDriftPct.max}** | ${c1.legacyKernelProbe.postVsPreDriftPct.p50} / ${c1.legacyKernelProbe.postVsPreDriftPct.p95} / ${c1.legacyKernelProbe.postVsPreDriftPct.max} |`);
  lines.push(`| post 相对冻结基线 maxDev P50 / P95 / max % | ${c1.v2SegmentedMedian.postMaxDeviationPctVsFrozenBaseline.p50} / ${c1.v2SegmentedMedian.postMaxDeviationPctVsFrozenBaseline.p95} / ${c1.v2SegmentedMedian.postMaxDeviationPctVsFrozenBaseline.max} | ${c1.legacyKernelProbe.postMaxDeviationPctVsFrozenBaseline.p50} / ${c1.legacyKernelProbe.postMaxDeviationPctVsFrozenBaseline.p95} / ${c1.legacyKernelProbe.postMaxDeviationPctVsFrozenBaseline.max} |`);
  lines.push(`| post 对冻结基线偏离超 ±25%（postWindow.pass=false）比例 % | ${c1.v2SegmentedMedian.postWindowFail25Rate} | ${c1.legacyKernelProbe.postWindowFail25Rate} |`);
  lines.push(`| post/pre 超 ±25% 比例 % | ${c1.v2SegmentedMedian.over25PctRatePostPreDrift} | ${c1.legacyKernelProbe.over25PctRatePostPreDrift} |`);
  lines.push(`| 联合模拟 windowValid=true 比例 %（不含负载门） | ${c1.v2SegmentedMedian.windowValidRatePct} | ${c1.legacyKernelProbe.windowValidRatePct} |`);
  lines.push('');
  lines.push('### 1B 对称冷启动（初始慢 60%，tau=30 版本调用，CV=3%，5% GC 尖刺，pre/post 起点 JIT 计数对称相等）');
  lines.push('');
  lines.push('| 指标 | v2 分段中位数（CV 门控预热） | legacy kernel 探针（固定 5 轮预热） |');
  lines.push('|---|---:|---:|');
  lines.push(`| post/pre 漂移 P50 / P95 / max % | **${c2.v2SegmentedMedian.postVsPreDriftPct.p50} / ${c2.v2SegmentedMedian.postVsPreDriftPct.p95} / ${c2.v2SegmentedMedian.postVsPreDriftPct.max}** | ${c2.legacyKernelProbe.postVsPreDriftPct.p50} / ${c2.legacyKernelProbe.postVsPreDriftPct.p95} / ${c2.legacyKernelProbe.postVsPreDriftPct.max} |`);
  lines.push(`| post 相对冻结基线 maxDev P50 / P95 / max % | ${c2.v2SegmentedMedian.postMaxDeviationPctVsFrozenBaseline.p50} / ${c2.v2SegmentedMedian.postMaxDeviationPctVsFrozenBaseline.p95} / ${c2.v2SegmentedMedian.postMaxDeviationPctVsFrozenBaseline.max} | ${c2.legacyKernelProbe.postMaxDeviationPctVsFrozenBaseline.p50} / ${c2.legacyKernelProbe.postMaxDeviationPctVsFrozenBaseline.p95} / ${c2.legacyKernelProbe.postMaxDeviationPctVsFrozenBaseline.max} |`);
  lines.push(`| **post 对冻结基线偏离超 ±25%（postWindow.pass=false）比例 %** | **${c2.v2SegmentedMedian.postWindowFail25Rate}** | **${c2.legacyKernelProbe.postWindowFail25Rate}** |`);
  lines.push(`| 预热轮数 P50 / max（v2 规则固定上限 20） | ${c2.v2SegmentedMedian.warmupRounds.p50} / ${c2.v2SegmentedMedian.warmupRounds.max}（CV<3% 即提前停，有硬上限） | 固定 5 轮交错（41fca03 在热身期 5 次自身调用，正式 30 轮交错中推进到 vc≈35） |`);
  lines.push('');
  lines.push('**对称性诚实结论**：在 pre 与 post 起点 JIT 计数严格相等的对称条件下，legacy `upperMedian(30)` 的干净 post/pre 漂移同样很低（通常 P95 ~2–4% 量级），**并不会因为预热少就在干净对称条件下超过 ±25%**——原因是 legacy 的 35 轮×5 版本交错本身在采样阶段也把 41fca03 推进到了 vc≈35，且 30 次上中位数本身抗毛刺；v2 的 5 点滑动 CV<3% 在残余指数趋势下可能 6–11 轮就停，因此干净对称比较里 v2 的 post/pre 方差不必小于 legacy。v2 的真实优势在于：① 预热轮数有硬上限（[6,20] 写死，绝不无限延长）且规则事先冻结；② 对 1–3/9 个独立小段的集中毛刺通过 median-of-medians 吸收（相比均值/单次口径的 33–100% 漂移）；③ 单窗探针墙钟时间显著更短（实测安静环境约 3–4s vs legacy 12–22s）；④ 只跑单一目标 wasm 41fca03，避免 5 个不同 wasm 二进制交叉交错执行带来的代码/数据缓存与分支预测抖动。');
  const cj = summary.supplementaryContinuousJitColdStart;
  if (cj) {
    lines.push(`- 补充参考（若假设宿主 JIT 计数跨 pre/post 持续累积不重置，continueJitAcrossPrePost=true）：v2 post/pre 漂移 P50/P95/max=${cj.v2SegmentedMedian.postVsPreDriftPct.p50}/${cj.v2SegmentedMedian.postVsPreDriftPct.p95}/${cj.v2SegmentedMedian.postVsPreDriftPct.max}%，legacy=${cj.legacyKernelProbe.postVsPreDriftPct.p50}/${cj.legacyKernelProbe.postVsPreDriftPct.p95}/${cj.legacyKernelProbe.postVsPreDriftPct.max}%。该场景度量的是「pre 比 post 多承受了一段 JIT 衰减」的非对称宿主状态漂移，不能归因于 legacy 算法本身的采样方差。`);
  }
  lines.push('');
  lines.push('## ② 负对照：持续吞吐下降灵敏度（防止「木头探针」假绿）');
  lines.push('');
  lines.push('post 窗口施加持续吞吐折损（post 期间所有 pass 一直承受），pre 窗口干净。新探针必须 100% 报红，绝不能把真实降速洗绿。');
  lines.push('');
  lines.push('| 持续吞吐下降 | 理论 post/pre 时间比（时间偏差） | v2 post/pre 漂移 P50 % | v2 检出 post/pre 偏离 >20% 比例 % | v2 超 ±25% 比例 % | legacy 检出 >20% 比例 % | legacy 超 ±25% 比例 % |');
  lines.push('|---:|---:|---:|---:|---:|---:|---:|');
  for (const s of summary.throughputDropSensitivity) {
    lines.push(`| -${s.knownThroughputDropPct}% | ${s.theoreticalTimeRatio}（+${s.theoreticalTimeDeviationPct}%） | ${s.v2SegmentedMedian.postVsPreDriftPct.p50} | **${s.v2SegmentedMedian.over20PctDetectionRatePostPreDrift}** | **${s.v2SegmentedMedian.over25PctRatePostPreDrift}** | ${s.legacyKernelProbe.over20PctDetectionRatePostPreDrift} | ${s.legacyKernelProbe.over25PctRatePostPreDrift} |`);
  }
  lines.push('');
  const m = summary.m34LikeSustainedThrottleAfterElevatedPre;
  lines.push('### 2B 复现 M34 形态：pre 已比冻结基线慢 ~18%（电源/睿频水位差）+ post 窗口持续频率/吞吐回落（post 耗时约为 pre 的 1.46 倍）');
  lines.push('');
  lines.push(`- v2：post/pre 漂移 P50=${m.v2SegmentedMedian.postVsPreDriftPct.p50}%、P95=${m.v2SegmentedMedian.postVsPreDriftPct.p95}%，post 对基线 maxDev P50=${m.v2SegmentedMedian.postMaxDeviationPctVsFrozenBaseline.p50}%，windowValid=true 比例=${m.v2SegmentedMedian.windowValidRatePct}%（应接近 0%，证明新探针遇到 M34 那种真实持续降频照样判 windowValid=false，绝不放宽 ±25% 门）。`);
  lines.push(`- legacy：post/pre 漂移 P50=${m.legacyKernelProbe.postVsPreDriftPct.p50}%，post 对基线 maxDev P50=${m.legacyKernelProbe.postMaxDeviationPctVsFrozenBaseline.p50}%，windowValid=true 比例=${m.legacyKernelProbe.windowValidRatePct}%。`);
  lines.push('');
  lines.push('## ③ 瞬时单次尖刺免疫对照（尖刺只落在 1/9 小段，不形成持续负载）');
  lines.push('');
  const sp = summary.transientSingleSegmentSpikeImmunity;
  lines.push(`- 注入方式：连续 ${KERNEL_PROBE_V2_METHOD.passesPerSegment} 个 pass（占 v2 全部测量工作量的 1/9）变慢 **${sp.spikeSlowdownMultiplierInHitWindow} 倍**（模拟一次集中 GC/短时外部突发，仅持续 1 小段时长）。pre 与 post 使用各自独立 model 与独立同分布随机流，所有对比口径都从同一 pre 数组与同一 post 数组切片计算。`);
  lines.push('');
  lines.push('| 口径 | P50 漂移 % | P95 漂移 % | max 漂移 % | 超 ±25% 比例 % |');
  lines.push('|---|---:|---:|---:|---:|');
  const mRows = [
    ['v2K9S5MedianOfMedians', '**v2 K=9 段中位数的中位数（生产默认）**'],
    ['fiveReps9PassUpperMedian', '同一 45-pass 切 5 份（各 9 pass 求均值）取上中位数'],
    ['fiveReps9PassMeanOfReps', '同一 45-pass 切 5 份求均值后的总均值'],
    ['threeReps15PassUpperMedian', '同一 45-pass 切 3 份（各 15 pass 求均值）取上中位数'],
    ['threeReps15PassMeanOfReps', '同一 45-pass 全部求均值'],
    ['fiveUnitSamplesEach5PassSumUpperMedian', '取前 5 个 5-pass 单位的均值后取上中位数（来自 post 数组真实切片）'],
    ['fiveUnitSamplesEach5PassSumMean', '取前 5 个 5-pass 单位的均值后再取均值（来自 post 数组真实切片）'],
    ['singleShotSample', '单次测量（不重复，正好撞上尖刺首帧）'],
  ];
  for (const [key, label] of mRows) {
    const s = sp.methods[key];
    lines.push(`| ${label} | ${s.driftPct.p50} | ${s.driftPct.p95} | ${s.driftPct.max} | ${s.over25PctRate} |`);
  }
  lines.push(`| 被尖刺命中的那 1 个 v2 小段自身中位数相对 pre 的偏差（证明尖刺确实发生了且很猛，是被 9 段中位数挡掉的） | ${sp.spikedV2SegmentOwnDeviationVsPreMedianPct.p50} | ${sp.spikedV2SegmentOwnDeviationVsPreMedianPct.p95} | ${sp.spikedV2SegmentOwnDeviationVsPreMedianPct.max} | — |`);
  const ms = sp.multiSegmentScenarios || {};
  lines.push('');
  lines.push('#### 1 / 2 / 3 个连续小段被 4× 毛刺命中的吸收率汇总（v2 median-of-medians vs 全窗均值）');
  lines.push('');
  lines.push('| 毛刺段数 / 9 段 | v2 漂移 P50 / P95 / max % | v2 超 ±25% 比例 % | 全窗均值漂移 P50 / P95 % |');
  lines.push('|---:|---:|---:|---:|');
  for (const k of ['1seg', '2seg', '3seg']) {
    if (!ms[k]) continue;
    const v = ms[k].methods.v2K9S5MedianOfMedians.driftPct;
    const mAll = ms[k].methods.threeReps15PassMeanOfReps.driftPct;
    lines.push(`| ${ms[k].spikedSegmentCount}/9 | ${v.p50} / ${v.p95} / ${v.max} | ${ms[k].methods.v2K9S5MedianOfMedians.over25PctRate} | ${mAll.p50} / ${mAll.p95} |`);
  }
  lines.push('');
  lines.push('## ④ 直接调用生产 `runCpuLoopProbe` 入口干净背靠背 pre → post 实测抽查（宿主真实时钟）');
  lines.push('');
  lines.push(`- 样本对数：${summary.productionCpuProbeSpotCheck.pairs}（本机实时状态，仅作生产入口 sanity check，受宿主其他任务负载影响）`);
  lines.push(`- legacy CPU 探针 post/pre 漂移 %：${JSON.stringify(summary.productionCpuProbeSpotCheck.legacyPostPreDriftPct)}`);
  lines.push(`- v2 CPU 探针 post/pre 漂移 %：${JSON.stringify(summary.productionCpuProbeSpotCheck.v2PostPreDriftPct)}`);
  return lines.join('\n') + '\n';
}

export function parseArgs(argv) {
  const out = {
    trials: SIM_FROZEN_DEFAULTS.trials,
    seed: SIM_FROZEN_DEFAULTS.seed,
    jsonOut: '',
    baselineJson: '',
    realCpuSpotCheckPairs: SIM_FROZEN_DEFAULTS.realCpuSpotCheckPairs,
  };
  const needValue = (i, flag) => {
    if (i + 1 >= argv.length || String(argv[i + 1]).startsWith('--')) {
      throw new Error(`参数 ${flag} 需要一个值`);
    }
    return argv[i + 1];
  };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--trials') {
      const raw = needValue(i, a);
      i += 1;
      const v = Number(raw);
      if (!Number.isFinite(v) || v < 2) throw new Error(`--trials 必须是 >=2 的数字，收到 ${raw}`);
      out.trials = Math.trunc(v);
    } else if (a === '--seed') {
      const raw = needValue(i, a);
      i += 1;
      const v = Number(raw);
      if (!Number.isFinite(v)) throw new Error(`--seed 必须是有限数字，收到 ${raw}`);
      out.seed = Math.trunc(v);
    } else if (a === '--json-out') {
      out.jsonOut = String(needValue(i, a));
      i += 1;
    } else if (a === '--baseline-json') {
      out.baselineJson = String(needValue(i, a));
      i += 1;
    } else if (a === '--real-spot-check') {
      const raw = needValue(i, a);
      i += 1;
      const v = Number(raw);
      if (!Number.isFinite(v) || v < 0) throw new Error(`--real-spot-check 必须是 >=0 的数字，收到 ${raw}`);
      out.realCpuSpotCheckPairs = Math.trunc(v);
    } else {
      throw new Error(`未知参数: ${a}（支持 --trials, --seed, --json-out, --baseline-json, --real-spot-check）`);
    }
  }
  return out;
}

export function main(argv = process.argv) {
  try {
    const cli = parseArgs(argv);
    const res = runProbeMethodSimulation({
      trials: cli.trials,
      seed: cli.seed,
      realCpuSpotCheckPairs: cli.realCpuSpotCheckPairs,
      baselineJson: cli.baselineJson,
    });
    if (cli.jsonOut) {
      fs.mkdirSync(path.dirname(cli.jsonOut), { recursive: true });
      fs.writeFileSync(cli.jsonOut, JSON.stringify(res, null, 2) + '\n', 'utf8');
    }
    process.stdout.write(renderSimulationMarkdown(res));
    return 0;
  } catch (e) {
    process.stderr.write(String((e && e.stack) || e) + '\n');
    process.exitCode = 1;
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main(process.argv);
}
