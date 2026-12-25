import test from 'node:test';
import assert from 'node:assert/strict';

import { M1_GATE_IDS, evaluateM1Gates } from '../../src/perf-gate/evaluator.mjs';
import { evaluateCleanWindow } from '../../src/perf-gate/window-validator.mjs';
import {
  median, percentile, summarizeSamples, measureBatchLoop,
} from '../../src/perf-gate/latency-stats.mjs';

const TIMING_GATE_IDS = [
  M1_GATE_IDS.coldMountFrameMs,
  M1_GATE_IDS.hudL1SlotJsMs,
  M1_GATE_IDS.scrollDrawMsLiveBackdrop,
  M1_GATE_IDS.scrollDrawMsPrebakedBackdrop,
];

function makeValidMeta(overrides = {}) {
  return {
    drainTimedOut: false, slotsBeforeLock: 0, preSlotsBeforeLock: 0, postSlotsBeforeRelease: 0,
    preChromeCount: 0, postChromeCount: 0, foreignChromeMax: 0,
    lockCreatedByWrapper: true, lockHeldThroughout: true,
    lockMissingDuringRunCount: 0, outerLockMissingCount: 0,
    lockReleased: true, lockExistsAfterRelease: false, scriptExitCode: 0, pageErrorsTotal: 0,
    contextsOpenAtEnd: 0, openContextsAfterClose: 0, contextLeakMax: 0, contextTrackingValid: true,
    probesPass: true, preLockProbeRequired: true,
    probes: {
      preLock: { pass: true, maxDeviationPct: 6.2, ratioValues: [1.02, 0.99, 1.01] },
      preWindow: { pass: true, ratioValues: [1.03, 0.98, 1.04, 1.02, 1.01] },
      postWindow: { pass: true, ratioValues: [1.05, 1.02, 1.08, 0.97, 1.03] },
    },
    inLockPostDriftRatio: 1.05, outerPostDriftRatio: 0.97, postDriftRatio: 1.05,
    allLoadsOk: true, maxLoadPctObserved: 8.5, functionalPass: true,
    sampleCounts: { 'cold-deck': 16, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32 },
    ...overrides,
  };
}

function makePassingReport(overrides = {}) {
  return {
    milestone: 'M1', windowValid: true, exclusiveWindow: true,
    capabilities: { textRendering: true },
    frameMs: 20, kernelStep: 0, measureText: 0,
    hudL1: { slotJsMs: 0.05 }, maxBoxDelta: 0.5,
    vsChrome: { paint: 0.005, blob: 16, inkMass: 0.15, ink: 0.5 },
    irVsOld: { deltaGt4: 0, maxDelta: 2 },
    glDraw: { battleNoBackdrop: 40, battleTwoBackdrops: 120, scrollPrebakedBackdrop: 45, scrollLiveBackdrop: 100 },
    scroll: { liveBackdrop: { drawMsMean: 2.2 }, prebakedBackdrop: { drawMsMean: 1.0 } },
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

test('M195 回归：box 别名 maxDelta/value 与 samples.max 矛盾时失败关闭（不得小值掩盖大样本）', () => {
  for (const box of [
    { maxDelta: 0.1, samples: [0.9, 0.9], count: 2, validCount: 2 },
    { value: 0.1, samples: [0.9], count: 1, validCount: 1 },
    { maxDelta: 0.1, max: 0.1, samples: [0.9], count: 1, validCount: 1 },
  ]) {
    const r = makePassingReport({ box });
    delete r.maxBoxDelta;
    const res = evaluateM1Gates(r);
    assert.equal(
      gateOf(res, M1_GATE_IDS.maxBoxDelta).status, 'fail',
      `box 别名矛盾应 fail: ${JSON.stringify(box)}`,
    );
    assert.equal(res.overallPass, false);
  }

  // 一致的别名口径仍正常通过（零误伤）
  const ok = makePassingReport({ box: { maxDelta: 0.4, samples: [0.1, 0.4], count: 2, validCount: 2 } });
  delete ok.maxBoxDelta;
  assert.equal(gateOf(evaluateM1Gates(ok), M1_GATE_IDS.maxBoxDelta).status, 'pass');
});

test('M195 回归：有状态 getter 首读对齐、二读漂移不得 TOCTOU 洗绿（单次快照）', () => {
  let frameReads = 0;
  const frameStats = { mean: 100, count: 1, validCount: 1, samples: [100] };
  Object.defineProperty(frameStats, 'max', {
    get() { frameReads += 1; return frameReads === 1 ? 100 : 10; },
    enumerable: true,
  });
  const resFrame = evaluateM1Gates(makePassingReport({ frameMs: frameStats }));
  assert.equal(
    gateOf(resFrame, M1_GATE_IDS.coldMountFrameMs).status, 'fail',
    'frameMs max 首读 100 对齐 samples、二读 10 不得洗绿',
  );

  let slotReads = 0;
  const slotStats = { median: 0.02, samples: [0.9] };
  Object.defineProperty(slotStats, 'max', {
    get() { slotReads += 1; return slotReads === 1 ? 0.9 : 0.01; },
    enumerable: true,
  });
  const resSlot = evaluateM1Gates(makePassingReport({ hudL1: { slotJsMs: slotStats } }));
  assert.equal(
    gateOf(resSlot, M1_GATE_IDS.hudL1SlotJsMs).status, 'fail',
    'slotJsMs max 首读 0.9 对齐 samples、二读 0.01 不得洗绿',
  );

  // samples 元素有状态 getter：首/二读漂移同样不得洗绿（元素只读一次复制）
  let elemReads = 0;
  const driftSamples = [0];
  Object.defineProperty(driftSamples, '0', {
    get() { elemReads += 1; return elemReads === 1 ? 100 : 1; },
    enumerable: true,
  });
  const driftStats = { count: 1, validCount: 1, samples: driftSamples };
  Object.defineProperty(driftStats, 'max', {
    get() { return elemReads === 1 ? 100 : 1; },
    enumerable: true,
  });
  const resDrift = evaluateM1Gates(makePassingReport({ frameMs: driftStats }));
  assert.equal(
    gateOf(resDrift, M1_GATE_IDS.coldMountFrameMs).status, 'fail',
    'samples 元素首读 100、二读 1 与 max=1 配合不得洗绿',
  );
});

test('M195 回归：window-validator 容忍型检查字段 getter 抛错必须失败关闭，且不与 lock-lib 默认口径漂移', () => {
  for (const field of ['probesPass', 'foreignAccountingConsistent', 'allLoadsOk']) {
    const meta = makeValidMeta();
    Object.defineProperty(meta, field, {
      get() { throw new Error(`boom ${field}`); },
      enumerable: true,
    });
    let clean;
    assert.doesNotThrow(() => { clean = evaluateCleanWindow({ outerMeta: meta }); }, `${field} 抛错不得穿透`);
    assert.equal(clean.windowValid, false, `${field} getter 抛错不得判 windowValid=true`);
    assertTimingGatesNotMeasured(
      evaluateM1Gates(makePassingReport({ outerMeta: meta })),
      `${field} getter 抛错`,
    );
  }

  const noPreLock = makeValidMeta({
    probes: {
      preLock: undefined,
      preWindow: makeValidMeta().probes.preWindow,
      postWindow: makeValidMeta().probes.postWindow,
    },
  });
  Object.defineProperty(noPreLock, 'preLockProbeRequired', {
    get() { throw new Error('boom preLockProbeRequired'); },
    enumerable: true,
  });
  const cleanPreLock = evaluateCleanWindow({ outerMeta: noPreLock });
  assert.equal(cleanPreLock.windowValid, false, 'preLockProbeRequired 抛错且无 preLock 探针不得判通过');
});

test('M195 回归：循环引用 + 抛错 toString 的证据值不得让 safeStringify 二次抛错穿透', () => {
  const evil = { toString() { throw new Error('boom toString'); } };
  evil.self = evil;
  const meta = makeValidMeta({ slotsBeforeLock: evil });
  let clean;
  assert.doesNotThrow(() => { clean = evaluateCleanWindow({ outerMeta: meta }); });
  assert.equal(clean.windowValid, false);
  assert.ok(clean.failedChecks.includes('slotsBeforeLockZero'));
  assert.equal(typeof clean.reasons[0].message, 'string');
  assertTimingGatesNotMeasured(
    evaluateM1Gates(makePassingReport({ outerMeta: meta })),
    '循环引用/抛错 toString outerMeta',
  );
});

test('M195 回归：负延迟样本不得计入统计（与 evaluator 负数拒绝口径一致）', () => {
  const s = summarizeSamples([-5, 10, 10], { minSamples: 2 });
  assert.equal(s.invalidExcludedCount, 1);
  assert.equal(s.includedCount, 2);
  assert.equal(s.median, 10);
  assert.equal(s.min, 10);
});

test('M195 回归：measureBatchLoop 参数错误须在调用 fn 前失败（无副作用）', () => {
  let calls = 0;
  assert.throws(
    () => measureBatchLoop(2, 5, () => { calls += 1; }, { loadPcts: [10] }),
    RangeError,
  );
  assert.equal(calls, 0);
  assert.throws(
    () => measureBatchLoop(2, 5, () => { calls += 1; }, { minSamples: 0 }),
    RangeError,
  );
  assert.equal(calls, 0);
  assert.throws(
    () => measureBatchLoop(2, 5, () => { calls += 1; }, { maxLoadPct: 0 }),
    RangeError,
  );
  assert.equal(calls, 0);
});

test('M195-R1 回归 P2-A：median/percentile 元素只读一次快照（首读合法、二读漂移 NaN/小值不得污染结果）', () => {
  function driftArray(first, second) {
    let reads = 0;
    const arr = [0];
    Object.defineProperty(arr, '0', {
      get() { reads += 1; return reads === 1 ? first : second; },
      enumerable: true,
    });
    return { arr, reads: () => reads };
  }

  const nanDrift = driftArray(5, NaN);
  assert.equal(median(nanDrift.arr), 5, '首读 5、二读 NaN 不得返回 NaN');
  assert.equal(nanDrift.reads(), 1, 'median 元素应只读一次（单次快照）');

  const pctDrift = driftArray(5, NaN);
  assert.equal(percentile(pctDrift.arr, 50), 5, '首读 5、二读 NaN 不得返回 NaN');
  assert.equal(pctDrift.reads(), 1, 'percentile 元素应只读一次（单次快照）');

  const smallDrift = driftArray(100, 1);
  assert.equal(median(smallDrift.arr), 100, '首读 100、二读 1 不得静默采信第二次读数');
  assert.equal(smallDrift.reads(), 1);

  const pctSmallDrift = driftArray(100, 1);
  assert.equal(percentile(pctSmallDrift.arr, 50), 100, 'percentile 不得采信二读漂移值');
  assert.equal(pctSmallDrift.reads(), 1);
});

test('M195-R1 回归 P2-B：summarizeSamples 的 loadPcts 元素 getter 抛错转译为 invalidLoadExcludedCount 与 values 路径对称', () => {
  const loadPcts = [0, 0];
  Object.defineProperty(loadPcts, '0', {
    get() { throw new Error('load boom'); },
    enumerable: true,
  });
  let s;
  assert.doesNotThrow(
    () => { s = summarizeSamples([10, 20], { loadPcts, minSamples: 1 }); },
    'loadPcts getter 抛错不得裸穿透',
  );
  assert.equal(s.invalidLoadExcludedCount, 1);
  assert.equal(s.includedCount, 1);
  assert.equal(s.median, 20);
  assert.deepEqual(s.includedIndices, [1]);

  const loadPctsTail = [10, 0];
  Object.defineProperty(loadPctsTail, '1', {
    get() { throw new Error('load boom tail'); },
    enumerable: true,
  });
  const sTail = summarizeSamples([10, 20], { loadPcts: loadPctsTail, minSamples: 1 });
  assert.equal(sTail.invalidLoadExcludedCount, 1);
  assert.equal(sTail.includedCount, 1);
  assert.equal(sTail.median, 10);
});

test('M195 回归：median 元素 getter 抛错转译为带下标的 TypeError 而非裸穿透', () => {
  const evilArr = [1];
  Object.defineProperty(evilArr, '0', {
    get() { throw new Error('elem boom'); },
    enumerable: true,
  });
  assert.throws(() => median(evilArr), TypeError);
  try {
    median(evilArr);
    assert.fail('应抛错');
  } catch (err) {
    assert.match(err.message, /values\[0\]/);
    assert.match(err.message, /unreadable/);
  }
});
