import test from 'node:test';
import assert from 'node:assert/strict';

import {
  M1_GATE_IDS,
  evaluateM1Gates,
  renderSummaryMarkdown,
} from '../../src/perf-gate/evaluator.mjs';
import {
  evaluateCleanWindow,
} from '../../src/perf-gate/window-validator.mjs';
import {
  summarizeSamples,
} from '../../src/perf-gate/latency-stats.mjs';

const TIMING_GATE_IDS = [
  M1_GATE_IDS.coldMountFrameMs,
  M1_GATE_IDS.hudL1SlotJsMs,
  M1_GATE_IDS.scrollDrawMsLiveBackdrop,
  M1_GATE_IDS.scrollDrawMsPrebakedBackdrop,
];

function makeValidMeta(overrides = {}) {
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
    outerLockMissingCount: 0,
    lockReleased: true,
    lockExistsAfterRelease: false,
    scriptExitCode: 0,
    pageErrorsTotal: 0,
    contextsOpenAtEnd: 0,
    openContextsAfterClose: 0,
    contextLeakMax: 0,
    contextTrackingValid: true,
    probesPass: true,
    preLockProbeRequired: true,
    probes: {
      preLock: { pass: true, maxDeviationPct: 6.2, ratioValues: [1.02, 0.99, 1.01] },
      preWindow: { pass: true, ratioValues: [1.03, 0.98, 1.04, 1.02, 1.01] },
      postWindow: { pass: true, ratioValues: [1.05, 1.02, 1.08, 0.97, 1.03] },
    },
    inLockPostDriftRatio: 1.05,
    outerPostDriftRatio: 0.97,
    postDriftRatio: 1.05,
    allLoadsOk: true,
    maxLoadPctObserved: 8.5,
    functionalPass: true,
    sampleCounts: {
      'cold-deck': 16,
      'cold-battle': 16,
      'steady-deck': 32,
      'steady-battle': 32,
    },
    ...overrides,
  };
}

function makePassingReport(overrides = {}) {
  return {
    milestone: 'M1',
    windowValid: true,
    exclusiveWindow: true,
    capabilities: { textRendering: true },
    frameMs: 20,
    kernelStep: 0,
    measureText: 0,
    hudL1: { slotJsMs: 0.05 },
    maxBoxDelta: 0.5,
    vsChrome: {
      paint: 0.005,
      blob: 16,
      inkMass: 0.15,
      ink: 0.5,
    },
    irVsOld: {
      deltaGt4: 0,
      maxDelta: 2,
    },
    glDraw: {
      battleNoBackdrop: 40,
      battleTwoBackdrops: 120,
      scrollPrebakedBackdrop: 45,
      scrollLiveBackdrop: 100,
    },
    scroll: {
      liveBackdrop: { drawMsMean: 2.2 },
      prebakedBackdrop: { drawMsMean: 1.0 },
    },
    ...overrides,
  };
}

function gateOf(res, gateId) {
  const found = res.gates.find((g) => g.gateId === gateId);
  assert.ok(found, `gate ${gateId} must exist`);
  return found;
}

function assertTimingGatesNotMeasured(res, label = '') {
  for (const id of TIMING_GATE_IDS) {
    const g = gateOf(res, id);
    assert.equal(g.status, 'not-measured', `${label} ${id} 应为 not-measured，实际 ${g.status} (${g.message})`);
    assert.equal(g.reason, 'unverified-window', `${label} ${id} reason 应为 unverified-window`);
  }
  assert.equal(res.overallPass, false, `${label} overallPass 必须为 false`);
}

test('M142 对抗：抛错 getter / 不可迭代迭代器不得穿透裁决器（失败关闭而非抛错）', () => {
  const throwingMetric = makePassingReport();
  Object.defineProperty(throwingMetric, 'frameMs', {
    get() { throw new Error('getter boom'); },
    enumerable: true,
  });
  let res;
  assert.doesNotThrow(() => { res = evaluateM1Gates(throwingMetric); });
  assert.equal(res.overallPass, false);
  assert.equal(gateOf(res, M1_GATE_IDS.coldMountFrameMs).status, 'fail');

  const throwingCapabilities = makePassingReport();
  delete throwingCapabilities.vsChrome.inkMass;
  Object.defineProperty(throwingCapabilities, 'capabilities', {
    get() { throw new Error('cap boom'); },
    enumerable: true,
  });
  assert.doesNotThrow(() => { res = evaluateM1Gates(throwingCapabilities); });
  assert.equal(gateOf(res, M1_GATE_IDS.vsChromeInkMass).status, 'fail', 'capabilities 不可读不得冒充 notApplicable');
  assert.equal(res.overallPass, false);

  const throwingThresholds = {};
  Object.defineProperty(throwingThresholds, 'frameMs', {
    get() { throw new Error('th boom'); },
    enumerable: true,
  });
  assert.doesNotThrow(() => { res = evaluateM1Gates(makePassingReport(), { thresholds: throwingThresholds }); });
  assert.equal(gateOf(res, M1_GATE_IDS.coldMountFrameMs).threshold, 20);
  assert.equal(res.overallPass, true, '阈值 getter 抛错回退官方阈值，合法报告仍应通过');

  const throwingOptionsMeta = {};
  Object.defineProperty(throwingOptionsMeta, 'outerMeta', {
    get() { throw new Error('opt boom'); },
    enumerable: true,
  });
  assert.doesNotThrow(() => { res = evaluateM1Gates(makePassingReport(), throwingOptionsMeta); });
  assertTimingGatesNotMeasured(res, 'options.outerMeta getter 抛错');

  const throwingMeta = makeValidMeta();
  Object.defineProperty(throwingMeta, 'maxLoadPctObserved', {
    get() { throw new Error('meta boom'); },
    enumerable: true,
  });
  let clean;
  assert.doesNotThrow(() => { clean = evaluateCleanWindow({ outerMeta: throwingMeta }); });
  assert.equal(clean.windowValid, false);
  assert.doesNotThrow(() => { res = evaluateM1Gates(makePassingReport({ outerMeta: throwingMeta })); });
  assertTimingGatesNotMeasured(res, 'outerMeta 字段 getter 抛错');

  const throwingProbes = makeValidMeta();
  Object.defineProperty(throwingProbes, 'probes', {
    get() { throw new Error('probes boom'); },
    enumerable: true,
  });
  assert.doesNotThrow(() => { clean = evaluateCleanWindow({ outerMeta: throwingProbes }); });
  assert.equal(clean.windowValid, false);

  const throwingReportWindow = makePassingReport({ outerMeta: makeValidMeta() });
  Object.defineProperty(throwingReportWindow, 'windowValid', {
    get() { throw new Error('win boom'); },
    enumerable: true,
  });
  assert.doesNotThrow(() => { res = evaluateM1Gates(throwingReportWindow); }, 'report.windowValid getter 抛错不得穿透');
  assert.equal(res.windowValid, false);
  assertTimingGatesNotMeasured(res, 'report.windowValid getter 抛错');

  assert.doesNotThrow(() => {
    res = evaluateM1Gates(makePassingReport(), { only: [Object.create(null)] });
  }, 'null 原型过滤标识不得抛错');
  assert.equal(res.overallPass, false);
  assert.equal(res.partial, true);

  const badPolicy = {};
  Object.defineProperty(badPolicy, 'maxLoadPct', {
    get() { throw new Error('pol boom'); },
    enumerable: true,
  });
  assert.doesNotThrow(() => { clean = evaluateCleanWindow({ outerMeta: makeValidMeta() }, { policy: badPolicy }); });
  assert.equal(clean.windowValid, true, 'policy getter 抛错回退默认策略，全绿 meta 仍应通过');

  const badExtra = {};
  Object.defineProperty(badExtra, 'pass', {
    get() { throw new Error('pass boom'); },
    enumerable: true,
  });
  assert.doesNotThrow(() => {
    clean = evaluateCleanWindow({ outerMeta: makeValidMeta(), preWindowProbes: badExtra });
  }, '附加探针 getter 抛错不得穿透');
  assert.equal(clean.windowValid, false);
});

test('M142 对抗：stats.samples 与 headline 统计互相矛盾时失败关闭（防 cherry-pick 洗绿）', () => {
  const contradictedFrame = makePassingReport({
    frameMs: { max: 19, mean: 30, count: 3, validCount: 3, samples: [30, 30, 30] },
  });
  const resFrame = evaluateM1Gates(contradictedFrame);
  assert.equal(gateOf(resFrame, M1_GATE_IDS.coldMountFrameMs).status, 'fail');
  assert.equal(resFrame.overallPass, false);

  const contradictedMax = makePassingReport({
    frameMs: { max: 19, count: 2, validCount: 2, samples: [5, 25] },
  });
  assert.equal(gateOf(evaluateM1Gates(contradictedMax), M1_GATE_IDS.coldMountFrameMs).status, 'fail');

  const countMismatch = makePassingReport({
    frameMs: { max: 19, count: 2, validCount: 2, samples: [1, 2, 3, 4, 5] },
  });
  assert.equal(gateOf(evaluateM1Gates(countMismatch), M1_GATE_IDS.coldMountFrameMs).status, 'fail');

  const contradictedSlot = makePassingReport({
    hudL1: { slotJsMs: { median: 0.02, max: 0.04, samples: [0.5, 0.5] } },
  });
  assert.equal(gateOf(evaluateM1Gates(contradictedSlot), M1_GATE_IDS.hudL1SlotJsMs).status, 'fail');

  const contradictedBoxReport = makePassingReport({
    box: { maxBoxDelta: 0.2, count: 1, validCount: 1, samples: [0.9] },
  });
  delete contradictedBoxReport.maxBoxDelta;
  assert.equal(gateOf(evaluateM1Gates(contradictedBoxReport), M1_GATE_IDS.maxBoxDelta).status, 'fail');

  const consistent = makePassingReport({
    frameMs: { max: 20, mean: 12, count: 3, validCount: 3, samples: [10, 6, 20] },
  });
  assert.equal(gateOf(evaluateM1Gates(consistent), M1_GATE_IDS.coldMountFrameMs).status, 'pass');
});

test('M142 对抗：稀疏 ratioValues 的空洞不得被 every 跳过当作全绿', () => {
  const sparsePreWindow = makeValidMeta({
    probes: {
      ...makeValidMeta().probes,
      preWindow: { pass: true, ratioValues: [1.0, , 1.5] },
    },
  });
  const clean = evaluateCleanWindow({ outerMeta: sparsePreWindow });
  assert.equal(clean.checks.preWindowProbeWithin25Pct, false);
  assert.equal(clean.windowValid, false);

  const sparsePreLock = makeValidMeta({
    probes: {
      ...makeValidMeta().probes,
      preLock: { pass: true, maxDeviationPct: 1, ratioValues: [,] },
    },
  });
  assert.equal(evaluateCleanWindow({ outerMeta: sparsePreLock }).checks.preLockProbeWithinThreshold, false);
});

test('M142 对抗：负负载不得判过（maxLoadPctObserved 负值、loadPcts 负值）', () => {
  const negativeLoadMeta = makeValidMeta({ maxLoadPctObserved: -50 });
  const clean = evaluateCleanWindow({ outerMeta: negativeLoadMeta });
  assert.equal(clean.checks.allLoadsOk, false, '负负载是非法证据，不得判 allLoadsOk=true');
  assert.equal(clean.windowValid, false);

  const res = evaluateM1Gates(makePassingReport({ outerMeta: negativeLoadMeta }));
  assertTimingGatesNotMeasured(res, '负负载 outerMeta');

  const summary = summarizeSamples([10, 20, 30], { loadPcts: [-100, 10, 10] });
  assert.equal(summary.invalidLoadExcludedCount, 1, '负负载样本应计入 invalidLoadExcludedCount');
  assert.equal(summary.includedCount, 2);
  assert.equal(summary.median, 25);
});

test('M142 对抗：self-declared 与 outerMeta-verified 口径不得混淆（异形自报假值、meta 自报异形值）', () => {
  for (const bad of [1, 'true', {}, [], Symbol('win'), () => true]) {
    const res = evaluateM1Gates(makePassingReport({ windowValid: bad, exclusiveWindow: bad }));
    assert.equal(res.overallPass, false, `自报 ${typeof bad} 不得当真`);
    assert.equal(res.windowEvidenceSource, 'self-declared');
    assert.equal(res.windowEvidence.verifiedWindowValid, null);
    assert.equal(res.windowEvidence.verifiedExclusiveWindow, null);
  }

  const metaTruthies = evaluateM1Gates(makePassingReport({
    outerMeta: makeValidMeta({ windowValid: {}, exclusiveWindow: 1 }),
  }));
  assert.equal(metaTruthies.windowEvidenceSource, 'outerMeta-verified');
  assert.equal(metaTruthies.windowValid, false, 'meta 自报异形真值不得覆盖实测 AND 结果为 false');
  assert.equal(metaTruthies.exclusiveWindow, false);
  assertTimingGatesNotMeasured(metaTruthies, 'meta 自报异形值');

  const selfDeclared = evaluateM1Gates(makePassingReport());
  assert.equal(selfDeclared.windowEvidenceSource, 'self-declared');
  assert.equal(selfDeclared.summary.windowEvidenceSource, 'self-declared');
  assert.equal(selfDeclared.windowEvidence.source, 'self-declared');
  assert.equal(selfDeclared.windowEvidence.verifiedWindowValid, null);
  assert.match(selfDeclared.windowEvidence.message, /self-declared/);

  const md = renderSummaryMarkdown(selfDeclared);
  assert.match(md, /self-declared/);
});

test('M142 对抗：多统计字段并存时不得只校验第一个（GL mean/median、vsChrome paint p95/mean）', () => {
  const glBadMedian = makePassingReport({
    glDraw: {
      battleNoBackdrop: { mean: 1, median: 200, count: 10, validCount: 10 },
      battleTwoBackdrops: 120,
      scrollPrebakedBackdrop: 45,
      scrollLiveBackdrop: 100,
    },
  });
  const glRes = evaluateM1Gates(glBadMedian);
  assert.equal(gateOf(glRes, M1_GATE_IDS.glDrawBattleNoBackdrop).status, 'fail', 'GL median 超门不得被 mean 小值掩盖');
  assert.equal(glRes.overallPass, false);

  const paintBadMean = makePassingReport({
    vsChrome: { paint: { p95: 0.004, mean: 0.006 }, blob: 16, inkMass: 0.15, ink: 0.5 },
  });
  assert.equal(
    gateOf(evaluateM1Gates(paintBadMean), M1_GATE_IDS.vsChromePaint).status,
    'fail',
    'paint mean 超门不得被 p95 小值掩盖',
  );

  const glBadP50 = makePassingReport({
    glDraw: {
      battleNoBackdrop: { mean: 1, p50: 200, count: 10, validCount: 10 },
      battleTwoBackdrops: 120,
      scrollPrebakedBackdrop: 45,
      scrollLiveBackdrop: 100,
    },
  });
  assert.equal(gateOf(evaluateM1Gates(glBadP50), M1_GATE_IDS.glDrawBattleNoBackdrop).status, 'fail');
});
