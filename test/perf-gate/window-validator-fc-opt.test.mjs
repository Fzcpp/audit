import test from 'node:test';
import assert from 'node:assert/strict';

import {
  evaluateCleanWindow,
  DEFAULT_WINDOW_POLICY,
} from '../../src/perf-gate/window-validator.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';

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

function assertTypedFailClosed(fn, expectedCause) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof Error);
    assert.equal(err.name, 'WindowValidatorError');
    assert.equal(err.code, 'WINDOW_VALIDATOR_ERROR');
    assert.equal(err.cause, expectedCause);
    return true;
  });
}

test('BASE_SHA 锁定且公开 API 导出与签名保持不变', () => {
  assert.equal(BASE_SHA, '60fd7707415d3928815a1e07062d46d5e45c8c6e');
  assert.equal(typeof evaluateCleanWindow, 'function');
  assert.equal(evaluateCleanWindow.length, 0);
  assert.deepEqual(Object.keys(DEFAULT_WINDOW_POLICY), [
    'probeRatioMin',
    'probeRatioMax',
    'preLockProbeMaxDeviationPct',
    'driftRatioMin',
    'driftRatioMax',
    'maxLoadPct',
    'minSampleCounts',
  ]);
  assert.ok(Object.isFrozen(DEFAULT_WINDOW_POLICY));
});

test('真实变异负例：outerMeta 指标 getter 抛错抛带 cause 的 typed error 且兜底 clean 分支 0 次调用', () => {
  const boom = new Error('drainTimedOut getter crash');
  let fallbackCleanPathHits = 0;
  const meta = makeValidMeta();
  Object.defineProperty(meta, 'drainTimedOut', {
    configurable: true,
    get() {
      throw boom;
    },
  });
  Object.defineProperty(meta, 'allLoadsOk', {
    configurable: true,
    get() {
      fallbackCleanPathHits += 1;
      return true;
    },
  });
  assertTypedFailClosed(() => evaluateCleanWindow({ outerMeta: meta }), boom);
  assert.equal(fallbackCleanPathHits, 0);
});

test('真实变异负例：sampleCounts 子项 getter 抛错不得吞错回退默认 0', () => {
  const boom = new Error('sampleCounts item getter crash');
  const sampleCounts = {};
  Object.defineProperty(sampleCounts, 'cold-deck', {
    enumerable: true,
    get() { throw boom; },
  });
  assertTypedFailClosed(
    () => evaluateCleanWindow({ outerMeta: makeValidMeta({ sampleCounts }) }),
    boom,
  );
});

test('真实变异负例：policy 字段 getter 与探针元素 getter 抛错均以 typed error 失败关闭', () => {
  const boomPolicy = new Error('policy maxLoadPct getter crash');
  const policy = {};
  Object.defineProperty(policy, 'maxLoadPct', {
    enumerable: true,
    get() { throw boomPolicy; },
  });
  assertTypedFailClosed(
    () => evaluateCleanWindow({ outerMeta: makeValidMeta() }, { policy }),
    boomPolicy,
  );

  const boomElem = new Error('ratioValues index getter crash');
  const ratios = [1.0];
  Object.defineProperty(ratios, '0', {
    get() { throw boomElem; },
  });
  const meta = makeValidMeta({
    probes: {
      ...makeValidMeta().probes,
      preWindow: { pass: true, ratioValues: ratios },
    },
  });
  assertTypedFailClosed(() => evaluateCleanWindow({ outerMeta: meta }), boomElem);
});

test('非异常拒绝契约保留：脏元数据与非对象输入仍返回 windowValid:false 及 reasons 而不抛错', () => {
  const dirty = makeValidMeta({ drainTimedOut: true, functionalPass: false });
  const res = evaluateCleanWindow({ outerMeta: dirty });
  assert.equal(res.windowValid, false);
  assert.ok(res.failedChecks.includes('drainTimedOutFalse'));
  assert.ok(res.failedChecks.includes('functionalPass'));
  assert.ok(res.reasons.length >= 2);

  const empty = evaluateCleanWindow(null);
  assert.equal(empty.windowValid, false);
  assert.ok(empty.failedChecks.length > 0);
});
