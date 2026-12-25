import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  M1_THRESHOLDS,
  M1_GATE_IDS,
  evaluateM1Gates,
  renderSummaryMarkdown,
} from '../../src/perf-gate/evaluator.mjs';
import {
  evaluateCleanWindow,
  DEFAULT_WINDOW_POLICY,
} from '../../src/perf-gate/window-validator.mjs';
import {
  evaluateWindowValid,
  DEFAULT_WINDOW_POLICY as BENCH_DEFAULT_WINDOW_POLICY,
} from '../../tools/bench-baseline/lock-lib.mjs';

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
  assert.equal(res.allPass, false, `${label} allPass 必须为 false`);
  assert.equal(res.pass, false, `${label} pass 必须为 false`);
}

test('默认 policy 下 evaluateCleanWindow 与 lock-lib 检查键（24 项）及判定完全一致，且 DEFAULT_WINDOW_POLICY 未改动', () => {
  assert.deepEqual(DEFAULT_WINDOW_POLICY, BENCH_DEFAULT_WINDOW_POLICY);
  assert.equal(Object.isFrozen(DEFAULT_WINDOW_POLICY), true);
  assert.equal(Object.isFrozen(DEFAULT_WINDOW_POLICY.minSampleCounts), true);

  const metas = [
    makeValidMeta(),
    makeValidMeta({ drainTimedOut: true }),
    makeValidMeta({ maxLoadPctObserved: 60 }),
    makeValidMeta({ inLockPostDriftRatio: 1.26 }),
    makeValidMeta({ probes: { ...makeValidMeta().probes, preWindow: { pass: true, ratioValues: [1.3] } } }),
  ];
  for (const meta of metas) {
    const bench = evaluateWindowValid(meta, BENCH_DEFAULT_WINDOW_POLICY);
    const ours = evaluateCleanWindow({ outerMeta: meta }, { policy: DEFAULT_WINDOW_POLICY });
    assert.equal(ours.windowValid, bench.windowValid);
    assert.equal(Object.keys(ours.checks).length, Object.keys(bench.checks).length);
    assert.deepEqual(Object.keys(ours.checks), Object.keys(bench.checks));
    assert.deepEqual(ours.checks, bench.checks);
    assert.deepEqual([...ours.failedChecks].sort(), [...bench.failedChecks].sort());
    assert.deepEqual(ours.policy, DEFAULT_WINDOW_POLICY);
    assert.equal(ours.policyClamped, false);
    assert.deepEqual(ours.clampedPolicyKeys, []);
    assert.deepEqual(ours, {
      windowValid: bench.windowValid,
      failedChecks: ours.failedChecks,
      windowValidFailedChecks: ours.windowValidFailedChecks,
      checks: ours.checks,
      reasons: ours.reasons,
      exclusiveWindow: ours.exclusiveWindow,
    }, '非枚举提示字段不得破坏整对象 deepEqual');
  }
});

test('outerMeta 单缺陷注入矩阵：自报 windowValid:true 也全部被 evaluateM1Gates 拦截且 evaluateCleanWindow 判 false', () => {
  const baseProbes = makeValidMeta().probes;
  const defects = [
    { name: 'inLockPostDriftRatio=1.26', patch: { inLockPostDriftRatio: 1.26 } },
    { name: 'outerPostDriftRatio=0.74', patch: { outerPostDriftRatio: 0.74 } },
    { name: 'maxLoadPctObserved=60（严格 <60，等于 60 必 fail）', patch: { maxLoadPctObserved: 60 } },
    { name: 'maxLoadPctObserved=85', patch: { maxLoadPctObserved: 85 } },
    { name: 'probes.preWindow.ratioValues=[1.3]', patch: { probes: { ...baseProbes, preWindow: { pass: true, ratioValues: [1.3] } } } },
    { name: 'drainTimedOut=true', patch: { drainTimedOut: true } },
    { name: 'lockReleased=false', patch: { lockReleased: false } },
    { name: 'preLock 偏差 25% 边界（严格 <25）', patch: { probes: { ...baseProbes, preLock: { pass: true, maxDeviationPct: 25, ratioValues: [1.0] } } } },
    { name: 'postWindow 比值下界 0.74', patch: { probes: { ...baseProbes, postWindow: { pass: true, ratioValues: [0.74] } } } },
  ];

  for (const { name, patch } of defects) {
    const meta = makeValidMeta({ ...patch, windowValid: true, exclusiveWindow: true });
    const clean = evaluateCleanWindow({ outerMeta: meta });
    assert.equal(clean.windowValid, false, `${name}: evaluateCleanWindow 必须判 false`);
    assert.ok(clean.failedChecks.length > 0, `${name}: failedChecks 非空`);

    const reportMeta = evaluateM1Gates(makePassingReport({ windowValid: true, exclusiveWindow: true, outerMeta: meta }));
    assertTimingGatesNotMeasured(reportMeta, name);
    assert.equal(reportMeta.windowEvidenceSource, 'outerMeta-verified');
    assert.equal(reportMeta.summary.windowEvidenceSource, 'outerMeta-verified');
    assert.equal(reportMeta.windowValid, false);
    assert.match(reportMeta.windowEvidence.message, /report\.windowValid=true 与 outerMeta 实测失败项冲突/);
    assert.ok(Array.isArray(reportMeta.windowEvidence.failedChecks) && reportMeta.windowEvidence.failedChecks.length > 0);
    for (const id of TIMING_GATE_IDS) {
      const g = gateOf(reportMeta, id);
      assert.match(g.message, /report\.windowValid=true 与 outerMeta 实测失败项冲突/, `${name} message 应说明自报与实测冲突`);
      assert.ok(g.windowEvidence && Array.isArray(g.windowEvidence.failedChecks));
    }

    const optMeta = evaluateM1Gates(
      makePassingReport({ outerMeta: undefined }),
      { outerMeta: meta },
    );
    assertTimingGatesNotMeasured(optMeta, `${name} (options.outerMeta)`);

    const reportUndefWin = makePassingReport({ outerMeta: meta });
    delete reportUndefWin.windowValid;
    const resUndefWin = evaluateM1Gates(reportUndefWin);
    assertTimingGatesNotMeasured(resUndefWin, `${name} (report.windowValid 缺省但 meta.windowValid=true)`);
  }
});

test('AND 保守关系：自报 false 永不洗绿；requireExclusiveWindow=false 绝不绕过 outerMeta 或计时门独占证据', () => {
  const cleanMeta = makeValidMeta();
  const cleanRes = evaluateCleanWindow({ outerMeta: cleanMeta });
  assert.equal(cleanRes.windowValid, true);
  assert.equal(cleanRes.exclusiveWindow, true);

  const conservativeReport = evaluateM1Gates(makePassingReport({
    windowValid: false,
    exclusiveWindow: true,
    outerMeta: cleanMeta,
  }));
  assertTimingGatesNotMeasured(conservativeReport, 'report.windowValid=false 保守');
  assert.equal(conservativeReport.windowValid, false);

  const metaConservative = evaluateM1Gates(makePassingReport({
    windowValid: true,
    exclusiveWindow: true,
    outerMeta: makeValidMeta({ windowValid: false }),
  }));
  assertTimingGatesNotMeasured(metaConservative, 'meta.windowValid=false 保守');

  const dirtyMeta = makeValidMeta({ maxLoadPctObserved: 75 });
  const dirtyCannotWashByOptClean = evaluateM1Gates(
    makePassingReport({ outerMeta: dirtyMeta }),
    { outerMeta: makeValidMeta(), requireExclusiveWindow: false },
  );
  assertTimingGatesNotMeasured(dirtyCannotWashByOptClean, 'options.outerMeta 干净不得洗绿 report.outerMeta 脏证据');

  for (const lockPatch of [
    { lockCreatedByWrapper: false },
    { lockHeldThroughout: false, lockHeldThroughoutOuterRun: false },
    { lockMissingDuringRunCount: 1 },
    { outerLockMissingCount: 2 },
  ]) {
    const meta = makeValidMeta(lockPatch);
    const clean = evaluateCleanWindow({ outerMeta: meta });
    assert.equal(clean.windowValid, false);
    assert.equal(clean.exclusiveWindow, false);
    const res = evaluateM1Gates(makePassingReport({
      windowValid: true,
      exclusiveWindow: true,
      outerMeta: meta,
    }), { requireExclusiveWindow: false });
    assertTimingGatesNotMeasured(res, `requireExclusiveWindow=false 不得绕过 ${JSON.stringify(lockPatch)}`);
    assert.ok(res.warnings.some((w) => w.includes('requireExclusiveWindow')));
  }

  const exclFalseSelf = evaluateM1Gates(makePassingReport({
    windowValid: true,
    exclusiveWindow: false,
    outerMeta: makeValidMeta(),
  }), { requireExclusiveWindow: false });
  assertTimingGatesNotMeasured(exclFalseSelf, 'outerMeta 存在时自报 exclusiveWindow=false 与实测 AND');

  const exclFalseNoMeta = evaluateM1Gates(makePassingReport({
    windowValid: true,
    exclusiveWindow: false,
  }), { requireExclusiveWindow: false });
  assertTimingGatesNotMeasured(exclFalseNoMeta, '无 outerMeta 时 requireExclusiveWindow=false 也不放宽计时门');

  for (const badMeta of ['clean', 123, true, ['ok']]) {
    const res = evaluateM1Gates(makePassingReport({ outerMeta: badMeta }));
    assertTimingGatesNotMeasured(res, `非对象 outerMeta=${JSON.stringify(badMeta)} 失败关闭`);
    assert.equal(res.windowEvidenceSource, 'outerMeta-verified');
  }
});

test('合法全绿 outerMeta + report 自报 windowValid:true → 计时门正常 pass，zero false negative', () => {
  const meta = makeValidMeta({ windowValid: true, exclusiveWindow: true });
  const res = evaluateM1Gates(makePassingReport({ outerMeta: meta }));
  assert.equal(res.overallPass, true, JSON.stringify(res.gates.filter((g) => g.status !== 'pass')));
  assert.equal(res.allPass, true);
  assert.equal(res.passedCount, 17);
  assert.equal(res.failedCount, 0);
  assert.equal(res.notMeasuredCount, 0);
  assert.equal(res.windowEvidenceSource, 'outerMeta-verified');
  assert.equal(res.summary.windowEvidenceSource, 'outerMeta-verified');
  assert.equal(res.windowValid, true);
  assert.equal(res.exclusiveWindow, true);
  assert.equal(res.windowEvidence.verifiedWindowValid, true);
  assert.deepEqual(res.windowEvidence.failedChecks, []);

  const reportNoTopBool = makePassingReport({ outerMeta: makeValidMeta() });
  delete reportNoTopBool.windowValid;
  delete reportNoTopBool.exclusiveWindow;
  const resNoTopBool = evaluateM1Gates(reportNoTopBool, { outerMeta: undefined });
  assert.equal(resNoTopBool.overallPass, true, 'report 缺省自报布尔但 outerMeta 实测全绿时不误伤');

  const withBaseline = evaluateM1Gates(makePassingReport({
    outerMeta: meta,
    baselineProbes: { ratioValues: [1.0, 1.01, 0.99] },
  }));
  assert.equal(withBaseline.overallPass, true, '附带 report.baselineProbes 不影响合法干净窗');

  const selfDeclared = evaluateM1Gates(makePassingReport());
  assert.equal(selfDeclared.overallPass, true);
  assert.equal(selfDeclared.windowEvidenceSource, 'self-declared');
  assert.equal(selfDeclared.summary.windowEvidenceSource, 'self-declared');

  const relaxWindowPolicyAttempt = evaluateM1Gates(
    makePassingReport({ outerMeta: makeValidMeta({ maxLoadPctObserved: 80 }) }),
    { windowPolicy: { maxLoadPct: 95, driftRatioMax: 5 } },
  );
  assertTimingGatesNotMeasured(relaxWindowPolicyAttempt, 'options.windowPolicy 亦不可放宽 outerMeta 实测复核');
});

test('policy 只准收紧绝不放宽：放宽攻击被 clamp 回默认且标注 policyClamped/clampedPolicyKeys', () => {
  const overLimitMeta = makeValidMeta({
    maxLoadPctObserved: 85,
    inLockPostDriftRatio: 1.5,
    outerPostDriftRatio: 0.5,
    sampleCounts: { 'cold-deck': 5, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32 },
    probes: {
      ...makeValidMeta().probes,
      preWindow: { pass: true, ratioValues: [1.4, 0.4] },
      postWindow: { pass: true, ratioValues: [1.6] },
      preLock: { pass: true, maxDeviationPct: 40, ratioValues: [1.0] },
    },
  });

  const relaxPolicy = {
    maxLoadPct: 95,
    driftRatioMax: 5,
    driftRatioMin: 0.01,
    probeRatioMin: 0.01,
    probeRatioMax: 50,
    preLockProbeMaxDeviationPct: 80,
    minSampleCounts: { 'cold-deck': 0 },
  };
  const res = evaluateCleanWindow({ outerMeta: overLimitMeta }, { policy: relaxPolicy });
  assert.equal(res.windowValid, false);
  assert.equal(res.checks.allLoadsOk, false);
  assert.equal(res.checks.postDriftWithinThreshold, false);
  assert.equal(res.checks.preWindowProbeWithin25Pct, false);
  assert.equal(res.checks.postWindowProbeWithin25Pct, false);
  assert.equal(res.checks.preLockProbeWithinThreshold, false);
  assert.equal(res.checks.sampleCountsMeetMinimum, false);
  assert.equal(res.policyClamped, true);
  for (const key of ['maxLoadPct', 'driftRatioMax', 'driftRatioMin', 'probeRatioMin', 'probeRatioMax', 'preLockProbeMaxDeviationPct', 'minSampleCounts']) {
    assert.ok(res.clampedPolicyKeys.includes(key), `clampedPolicyKeys 应包含 ${key}，实际 ${JSON.stringify(res.clampedPolicyKeys)}`);
  }
  assert.deepEqual(res.policy, DEFAULT_WINDOW_POLICY);
  assert.deepEqual(relaxPolicy.minSampleCounts, { 'cold-deck': 0 }, '不得修改调用方传入的 policy 对象');
  assert.equal(DEFAULT_WINDOW_POLICY.maxLoadPct, 60);

  const singleRelaxCases = [
    { patch: { maxLoadPctObserved: 85 }, policy: { maxLoadPct: 95 }, failedKey: 'allLoadsOk' },
    { patch: { maxLoadPctObserved: 60 }, policy: { maxLoadPct: 60.0001 }, failedKey: 'allLoadsOk' },
    { patch: { inLockPostDriftRatio: 1.3 }, policy: { driftRatioMax: 2 }, failedKey: 'postDriftWithinThreshold' },
    { patch: { inLockPostDriftRatio: 0.5 }, policy: { driftRatioMin: 0.4 }, failedKey: 'postDriftWithinThreshold' },
    { patch: { probes: { ...makeValidMeta().probes, preWindow: { pass: true, ratioValues: [1.26] } } }, policy: { probeRatioMax: 1.3 }, failedKey: 'preWindowProbeWithin25Pct' },
    { patch: { probes: { ...makeValidMeta().probes, preWindow: { pass: true, ratioValues: [0.74] } } }, policy: { probeRatioMin: 0.74 }, failedKey: 'preWindowProbeWithin25Pct' },
    { patch: { probes: { ...makeValidMeta().probes, preLock: { pass: true, maxDeviationPct: 26, ratioValues: [1] } } }, policy: { preLockProbeMaxDeviationPct: 30 }, failedKey: 'preLockProbeWithinThreshold' },
    { patch: { sampleCounts: { 'cold-deck': 7, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32 } }, policy: { minSampleCounts: { 'cold-deck': 1 } }, failedKey: 'sampleCountsMeetMinimum' },
  ];
  for (const { patch, policy, failedKey } of singleRelaxCases) {
    const cleanDefault = evaluateCleanWindow({ outerMeta: makeValidMeta(patch) });
    const cleanRelax = evaluateCleanWindow({ outerMeta: makeValidMeta(patch) }, { policy });
    assert.equal(cleanDefault.windowValid, false);
    assert.equal(cleanRelax.windowValid, false, `放宽 policy=${JSON.stringify(policy)} 不得把 ${failedKey} 洗绿`);
    assert.equal(cleanRelax.checks[failedKey], false);
    assert.equal(cleanRelax.policyClamped, true);
  }

  const viaInputPolicy = evaluateCleanWindow({
    outerMeta: makeValidMeta({ maxLoadPctObserved: 85 }),
    policy: { maxLoadPct: 95 },
  });
  assert.equal(viaInputPolicy.windowValid, false, 'input.policy 同样不可放宽');
});

test('policy 合法收紧生效且 policyClamped=false，非法值回退 DEFAULT', () => {
  const tightLoad = evaluateCleanWindow(
    { outerMeta: makeValidMeta({ maxLoadPctObserved: 45 }) },
    { policy: { maxLoadPct: 40 } },
  );
  assert.equal(tightLoad.checks.allLoadsOk, false);
  assert.equal(tightLoad.windowValid, false, '收紧 maxLoadPct=40 能把 45% 负载判为 false');
  assert.equal(tightLoad.policy.maxLoadPct, 40);
  assert.equal(tightLoad.policyClamped, false);
  assert.deepEqual(tightLoad.clampedPolicyKeys, []);

  const tightDrift = evaluateCleanWindow(
    { outerMeta: makeValidMeta({ inLockPostDriftRatio: 1.15 }) },
    { policy: { driftRatioMax: 1.1, driftRatioMin: 0.9 } },
  );
  assert.equal(tightDrift.windowValid, false);
  assert.equal(tightDrift.policy.driftRatioMax, 1.1);
  assert.equal(tightDrift.policy.driftRatioMin, 0.9);
  assert.equal(tightDrift.policyClamped, false);

  const tightCounts = evaluateCleanWindow(
    { outerMeta: makeValidMeta({ sampleCounts: { 'cold-deck': 16, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32 } }) },
    { policy: { minSampleCounts: { 'cold-deck': 20 } } },
  );
  assert.equal(tightCounts.checks.sampleCountsMeetMinimum, false);
  assert.equal(tightCounts.windowValid, false);

  const tightPreLock = evaluateCleanWindow(
    { outerMeta: makeValidMeta() },
    { policy: { preLockProbeMaxDeviationPct: 6 } },
  );
  assert.equal(tightPreLock.checks.preLockProbeWithinThreshold, false);

  const invalidValues = [NaN, Infinity, -Infinity, -10, -0.5, '40', '', null, true, false, {}, []];
  for (const bad of invalidValues) {
    const r = evaluateCleanWindow(
      { outerMeta: makeValidMeta() },
      {
        policy: {
          maxLoadPct: bad,
          probeRatioMax: bad,
          preLockProbeMaxDeviationPct: bad,
          driftRatioMax: bad,
          probeRatioMin: bad,
          driftRatioMin: bad,
          minSampleCounts: { 'cold-deck': bad },
        },
      },
    );
    assert.deepEqual(r.policy, DEFAULT_WINDOW_POLICY, `非法值 ${String(bad)} 必须全部回退 DEFAULT`);
    assert.equal(r.windowValid, true, `非法 policy 值回退默认后全绿 meta 仍应通过: ${String(bad)}`);
  }

  const zeroUpper = evaluateCleanWindow({ outerMeta: makeValidMeta() }, { policy: { maxLoadPct: 0 } });
  assert.equal(zeroUpper.policy.maxLoadPct, 60, '0 非正数上限，回退默认');

  const negLower = evaluateCleanWindow({ outerMeta: makeValidMeta() }, { policy: { driftRatioMin: -0.5, probeRatioMin: -1 } });
  assert.equal(negLower.policy.driftRatioMin, 0.75);
  assert.equal(negLower.policy.probeRatioMin, 0.75);

  for (const nonObj of [null, 'x', 42, []]) {
    const r = evaluateCleanWindow({ outerMeta: makeValidMeta() }, { policy: nonObj });
    assert.deepEqual(r.policy, DEFAULT_WINDOW_POLICY);
    assert.equal(r.policyClamped, false);
  }

  const protoPolicy = Object.create({ maxLoadPct: 99 });
  const protoRes = evaluateCleanWindow({ outerMeta: makeValidMeta({ maxLoadPctObserved: 70 }) }, { policy: protoPolicy });
  assert.equal(protoRes.policy.maxLoadPct, 60, 'policy 原型链上的属性不被采纳');
  assert.equal(protoRes.windowValid, false);
});

test('options.thresholds 全量放宽攻击（超大值/嵌套混名/别名/pixels/glDrawLimits/scrollDrawMs）一律不生效', () => {
  const overReport = makePassingReport({
    frameMs: 35,
    kernelStep: 2,
    measureText: 3,
    hudL1: { slotJsMs: 0.2 },
    box: { maxBoxDelta: 1.5 },
    maxBoxDelta: undefined,
    vsChrome: { paint: 0.05, blob: 50, inkMass: 0.4, ink: 0.9 },
    irVsOld: { deltaGt4: 5, maxDelta: 9 },
    glDraw: { battleNoBackdrop: 80, battleTwoBackdrops: 300, scrollPrebakedBackdrop: 90, scrollLiveBackdrop: 200 },
    scroll: { liveBackdrop: { drawMsMean: 5.5 }, prebakedBackdrop: { drawMsMean: 3.3 } },
  });
  delete overReport.maxBoxDelta;

  const relaxThresholds = {
    frameMs: 9999, coldMountFrameMs: 9999, slotJsMs: 99, box: 99, maxBoxDelta: 99, maxBoxDeltaPx: 99,
    paintMax: 99, blobMax: 999, inkMassMax: 99, inkMax: 99,
    hudL1: { kernelStep: 999, kernelSteps: 999, measureText: 999, measureTextCalls: 999, slotJsMs: 99 },
    vsChrome: { paint: 99, paintMax: 99, blob: 999, blobMax: 999, inkMass: 99, inkMassMax: 99, ink: 99, inkMax: 99 },
    pixels: { vsChrome: { paint: 99, paintMax: 99, blob: 999, inkMass: 99, ink: 99 } },
    irVsOld: { deltaGt4: 99, 'delta>4': 99, maxDelta: 99 },
    glDraw: { battleNoBackdrop: 999, battleTwoBackdrops: 999, scrollPrebakedBackdrop: 999, scrollLiveBackdrop: 999 },
    glDrawLimits: { battleNoBackdrop: 999, battleTwoBackdrops: 999, scrollPrebakedBackdrop: 999, scrollLiveBackdrop: 999 },
    scrollDrawMsMean: { liveBackdrop: 99, prebakedBackdrop: 99 },
    scrollDrawMs: { liveBackdrop: 99, prebakedBackdrop: 99 },
  };

  const res = evaluateM1Gates(overReport, { thresholds: relaxThresholds });
  assert.equal(res.overallPass, false);
  assert.equal(res.allPass, false);
  assert.equal(res.failedCount, 17, `17 项门全部应 fail，实际失败 ${res.failedCount}，未失败：${JSON.stringify(res.gates.filter((g) => g.status !== 'fail'))}`);
  for (const g of res.gates) {
    assert.equal(g.status, 'fail', `${g.gateId} 不得被 thresholds 放宽洗绿`);
  }
  assert.equal(gateOf(res, M1_GATE_IDS.coldMountFrameMs).threshold, M1_THRESHOLDS.coldMountFrameMs);
  assert.equal(gateOf(res, M1_GATE_IDS.hudL1KernelStep).threshold, M1_THRESHOLDS.hudL1.kernelStep);
  assert.equal(gateOf(res, M1_GATE_IDS.hudL1MeasureText).threshold, M1_THRESHOLDS.hudL1.measureText);
  assert.equal(gateOf(res, M1_GATE_IDS.hudL1SlotJsMs).threshold, M1_THRESHOLDS.hudL1.slotJsMs);
  assert.equal(gateOf(res, M1_GATE_IDS.maxBoxDelta).threshold, M1_THRESHOLDS.box);
  assert.equal(gateOf(res, M1_GATE_IDS.vsChromePaint).threshold, M1_THRESHOLDS.paintMax);
  assert.equal(gateOf(res, M1_GATE_IDS.vsChromeBlob).threshold, M1_THRESHOLDS.blobMax);
  assert.equal(gateOf(res, M1_GATE_IDS.vsChromeInkMass).threshold, M1_THRESHOLDS.inkMassMax);
  assert.equal(gateOf(res, M1_GATE_IDS.vsChromeInk).threshold, M1_THRESHOLDS.inkMax);
  assert.equal(gateOf(res, M1_GATE_IDS.irVsOldDeltaGt4).threshold, M1_THRESHOLDS.irVsOld.deltaGt4);
  assert.equal(gateOf(res, M1_GATE_IDS.irVsOldMaxDelta).threshold, M1_THRESHOLDS.irVsOld.maxDelta);
  assert.equal(gateOf(res, M1_GATE_IDS.glDrawBattleNoBackdrop).threshold, 40);
  assert.equal(gateOf(res, M1_GATE_IDS.glDrawBattleTwoBackdrops).threshold, 120);
  assert.equal(gateOf(res, M1_GATE_IDS.glDrawScrollPrebakedBackdrop).threshold, 45);
  assert.equal(gateOf(res, M1_GATE_IDS.glDrawScrollLiveBackdrop).threshold, 100);
  assert.equal(gateOf(res, M1_GATE_IDS.scrollDrawMsLiveBackdrop).threshold, 2.2);
  assert.equal(gateOf(res, M1_GATE_IDS.scrollDrawMsPrebakedBackdrop).threshold, 1.0);

  const badTypes = evaluateM1Gates(makePassingReport({ frameMs: 18, maxBoxDelta: 0.4, vsChrome: { ...makePassingReport().vsChrome, inkMass: 0.12 } }), {
    thresholds: {
      frameMs: '100', coldMountFrameMs: NaN, box: Infinity, inkMassMax: '-0.5',
      hudL1: { slotJsMs: '0.5', kernelStep: 1 }, irVsOld: { maxDelta: null },
    },
  });
  assert.equal(gateOf(badTypes, M1_GATE_IDS.coldMountFrameMs).threshold, 20);
  assert.equal(gateOf(badTypes, M1_GATE_IDS.maxBoxDelta).threshold, 0.5);
  assert.equal(gateOf(badTypes, M1_GATE_IDS.vsChromeInkMass).threshold, 0.15);
  assert.equal(gateOf(badTypes, M1_GATE_IDS.hudL1SlotJsMs).threshold, 0.05);
  assert.equal(gateOf(badTypes, M1_GATE_IDS.hudL1KernelStep).threshold, 0);
  assert.equal(gateOf(badTypes, M1_GATE_IDS.irVsOldMaxDelta).threshold, 2);

  const stricter = evaluateM1Gates(makePassingReport({ frameMs: 18 }), { thresholds: { frameMs: 15 } });
  assert.equal(gateOf(stricter, M1_GATE_IDS.coldMountFrameMs).threshold, 15);
  assert.equal(gateOf(stricter, M1_GATE_IDS.coldMountFrameMs).status, 'fail');
});

test('extractForDefinition 抗 NaN/Infinity/负数/字符串/空数组/samples 注入与统计计数伪装', () => {
  for (const bad of [NaN, Infinity, -Infinity, -0.001, -1, '15', '', null, false, [10], [], { valueOf: () => 5 }]) {
    const r = makePassingReport({ frameMs: bad });
    delete r.coldMount;
    const res = evaluateM1Gates(r);
    assert.equal(gateOf(res, M1_GATE_IDS.coldMountFrameMs).status, 'fail', `frameMs=${String(bad)} 必须 fail`);
    assert.equal(res.overallPass, false);
  }

  for (const badSamples of [
    [10, NaN],
    [10, Infinity],
    [10, -Infinity],
    [10, -1],
    [10, '12'],
    [10, null],
    [],
    'not-array',
  ]) {
    const r1 = makePassingReport({ frameMs: { max: 12, mean: 10, count: 2, validCount: 2, samples: badSamples } });
    const res1 = evaluateM1Gates(r1);
    assert.equal(gateOf(res1, M1_GATE_IDS.coldMountFrameMs).status, 'fail', `frameMs samples=${JSON.stringify(badSamples)} 必须 fail`);
    assert.equal(gateOf(res1, M1_GATE_IDS.coldMountFrameMs).reason, 'invalid-samples');

    const r2 = makePassingReport({ hudL1: { slotJsMs: { median: 0.02, max: 0.04, samples: badSamples } } });
    assert.equal(gateOf(evaluateM1Gates(r2), M1_GATE_IDS.hudL1SlotJsMs).status, 'fail', `slotJsMs samples 必须 fail`);

    const r3 = makePassingReport({ box: { maxBoxDelta: 0.2, samples: badSamples } });
    delete r3.maxBoxDelta;
    assert.equal(gateOf(evaluateM1Gates(r3), M1_GATE_IDS.maxBoxDelta).status, 'fail', `box samples 必须 fail`);
  }

  const spoofedCounters = [
    { max: 10, nonFiniteCount: NaN },
    { max: 10, nonFiniteCount: '0' },
    { max: 10, invalidCount: '0' },
    { max: 10, invalidCount: -1 },
    { max: 10, nonFiniteCount: -1 },
    { max: 10, count: '10' },
    { max: 10, count: NaN },
    { max: 10, count: 10, validCount: '10' },
    { max: 10, count: 10, validCount: 10, samples: [] },
  ];
  for (const stats of spoofedCounters) {
    const res = evaluateM1Gates(makePassingReport({ frameMs: stats }));
    assert.equal(gateOf(res, M1_GATE_IDS.coldMountFrameMs).status, 'fail', `伪统计元数据必须 fail: ${JSON.stringify(stats)}`);
  }

  for (const badMedMax of [
    { median: NaN, max: 0.04 },
    { median: 0.02, max: NaN },
    { median: '0.01', max: 0.04 },
    { median: -0.01, max: 0.04 },
    { median: 0.01, max: -0.02 },
  ]) {
    const res = evaluateM1Gates(makePassingReport({ hudL1: { slotJsMs: badMedMax } }));
    assert.equal(gateOf(res, M1_GATE_IDS.hudL1SlotJsMs).status, 'fail', `bad median/max ${JSON.stringify(badMedMax)} 必须 fail`);
  }
});

test('__proto__ / 原型链污染注入拒绝：候选指标、阈值、outerMeta 证据均只读自有属性', () => {
  const protoOnlyMax = Object.create({ max: 0.001 });
  const resProtoMax = evaluateM1Gates(makePassingReport({ frameMs: protoOnlyMax }));
  assert.equal(gateOf(resProtoMax, M1_GATE_IDS.coldMountFrameMs).status, 'fail');
  assert.equal(gateOf(resProtoMax, M1_GATE_IDS.coldMountFrameMs).reason, 'missing');

  const jsonProtoOnly = JSON.parse('{"__proto__":{"max":0.001}}');
  assert.equal(gateOf(evaluateM1Gates(makePassingReport({ frameMs: jsonProtoOnly })), M1_GATE_IDS.coldMountFrameMs).status, 'fail');

  const jsonOwnProto = JSON.parse('{"__proto__":{"max":0.001},"max":20}');
  const ownRes = evaluateM1Gates(makePassingReport({ frameMs: jsonOwnProto }));
  assert.equal(gateOf(ownRes, M1_GATE_IDS.coldMountFrameMs).status, 'pass', 'JSON.parse 自有 __proto__ 键不污染原型，自有 max=20 正常裁决');
  assert.equal({}.max, undefined, 'Object.prototype 未被 __proto__ 键污染');

  const boxProtoOnly = Object.create({ maxBoxDelta: 0.1 });
  assert.equal(gateOf(evaluateM1Gates(makePassingReport({ box: boxProtoOnly })), M1_GATE_IDS.maxBoxDelta).status, 'fail');

  const protoOuterMeta = Object.create(makeValidMeta());
  assert.equal(evaluateCleanWindow({ outerMeta: protoOuterMeta }).windowValid, false, 'outerMeta 原型链上的证据字段不被采纳');

  const protoThresholds = Object.create({ frameMs: 999 });
  assert.equal(gateOf(evaluateM1Gates(makePassingReport(), { thresholds: protoThresholds }), M1_GATE_IDS.coldMountFrameMs).threshold, 20);

  const pollutedKeys = {
    windowValid: true,
    exclusiveWindow: true,
    kernelStep: 0,
    measureText: 0,
    slotJsMs: 0.001,
    maxBoxDelta: 0.01,
    paint: 0.0001,
    blob: 0,
    inkMass: 0.001,
    ink: 0.001,
    deltaGt4: 0,
    maxDelta: 0,
    battleNoBackdrop: 1,
    battleTwoBackdrops: 1,
    scrollPrebakedBackdrop: 1,
    scrollLiveBackdrop: 1,
    nonFiniteCount: 0,
  };
  try {
    for (const [k, v] of Object.entries(pollutedKeys)) {
      Object.defineProperty(Object.prototype, k, { value: v, writable: true, configurable: true, enumerable: true });
    }
    const resEmpty = evaluateM1Gates({});
    assert.equal(resEmpty.overallPass, false, 'Object.prototype 污染下空报告绝不 overallPass');
    for (const g of resEmpty.gates) {
      assert.notEqual(g.status, 'pass', `Object.prototype 污染下 ${g.gateId} 不得误判 pass`);
    }
    const cleanProtoPolluted = evaluateCleanWindow({ outerMeta: {} });
    assert.equal(cleanProtoPolluted.windowValid, false, 'Object.prototype 污染下空 outerMeta 不得 windowValid=true');
  } finally {
    for (const k of Object.keys(pollutedKeys)) {
      delete Object.prototype[k];
    }
  }
  assert.equal({}.kernelStep, undefined, '测试结束清理 Object.prototype 污染');
});

test('evaluateCleanWindow 遇到 BigInt / 循环引用样本元数据不抛错且失败关闭', () => {
  const circ = { 'cold-deck': 2 };
  circ.self = circ;
  const meta = makeValidMeta({ slotsBeforeLock: 1n, sampleCounts: circ });
  const clean = evaluateCleanWindow({ outerMeta: meta });
  assert.equal(clean.windowValid, false);
  assert.ok(clean.failedChecks.includes('slotsBeforeLockZero'));
  const m1 = evaluateM1Gates(makePassingReport({ outerMeta: meta }));
  assertTimingGatesNotMeasured(m1, 'BigInt/循环引用 outerMeta');
});

test('P2-1 回归：显式 outerMeta=null（report 或 options）失败关闭，outerMeta=undefined 走 self-declared', () => {
  for (const res of [
    evaluateM1Gates(makePassingReport({ outerMeta: null })),
    evaluateM1Gates(makePassingReport(), { outerMeta: null }),
    evaluateM1Gates(makePassingReport({ outerMeta: null }), { outerMeta: null }),
  ]) {
    assert.equal(res.windowEvidenceSource, 'outerMeta-verified');
    assert.equal(res.summary.windowEvidenceSource, 'outerMeta-verified');
    assert.equal(res.overallPass, false);
    assert.equal(res.allPass, false);
    assertTimingGatesNotMeasured(res, '显式 outerMeta=null');
  }

  for (const res of [
    evaluateM1Gates(makePassingReport({ outerMeta: undefined })),
    evaluateM1Gates({ ...makePassingReport(), outerMeta: undefined }),
    evaluateM1Gates(makePassingReport(), { outerMeta: undefined }),
    evaluateM1Gates({ ...makePassingReport(), outerMeta: undefined }, { outerMeta: undefined }),
  ]) {
    assert.equal(res.windowEvidenceSource, 'self-declared');
    assert.equal(res.summary.windowEvidenceSource, 'self-declared');
    assert.equal(res.overallPass, true);
  }
});

test('P2-2 回归：函数/Symbol/异常 toString 等 measured 值不导致 formatValue 或 Markdown 渲染抛错', () => {
  const throwingToString = { toString() { throw new Error('boom toString'); } };
  throwingToString.self = throwingToString;
  const inputs = [
    () => 0,
    Symbol('x'),
    { max: () => 1 },
    { max: Symbol('s') },
    throwingToString,
    { max: throwingToString },
  ];
  for (const val of inputs) {
    let res;
    assert.doesNotThrow(() => {
      res = evaluateM1Gates(makePassingReport({ frameMs: val }));
    }, `frameMs=${typeof val} 不得抛错`);
    assert.equal(res.overallPass, false);
    assert.equal(typeof res.summaryMarkdown, 'string');
    assert.ok(res.summaryMarkdown.length > 0);

    let md1;
    assert.doesNotThrow(() => { md1 = renderSummaryMarkdown(res); });
    assert.equal(typeof md1, 'string');
    assert.ok(md1.length > 0);

    let md2;
    assert.doesNotThrow(() => { md2 = renderSummaryMarkdown(res, res.gates, res.summary); });
    assert.equal(typeof md2, 'string');

    const weirdReport = makePassingReport({ frameMs: val, milestone: Symbol('milestone') });
    assert.doesNotThrow(() => {
      const r2 = evaluateM1Gates(weirdReport);
      assert.equal(typeof r2.summaryMarkdown, 'string');
      assert.equal(typeof renderSummaryMarkdown(r2), 'string');
    });
  }
});

test('src/perf-gate 额外静态守卫：无 process 全局引用、无 CR、无 node: 导入', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const srcDir = path.resolve(here, '..', '..', 'src', 'perf-gate');
  for (const file of fs.readdirSync(srcDir).filter((f) => f.endsWith('.mjs'))) {
    const raw = fs.readFileSync(path.join(srcDir, file), 'utf8');
    assert.ok(!raw.includes('\r'), `${file} 必须纯 LF`);
    assert.doesNotMatch(raw, /\bprocess\b/, `${file} 不得引用 process 全局`);
    assert.doesNotMatch(raw, /from\s+['"]node:/, `${file} 不得导入 node:`);
    assert.doesNotMatch(raw, /\bwindow\s*\./, `${file} 不得引用 window.`);
    assert.doesNotMatch(raw, /\bdocument\s*\./, `${file} 不得引用 document.`);
  }
});
