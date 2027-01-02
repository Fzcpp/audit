import test from 'node:test';
import assert from 'node:assert/strict';

import { evaluateCleanWindow } from '../../src/perf-gate/window-validator.mjs';
import { evaluateWindowValid } from '../../tools/bench-baseline/lock-lib.mjs';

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

test('M1194 不变量（ADR-037）：revoked proxy ratioValues 抛带 cause 的 typed error 不洗绿', () => {
  const revoked = Proxy.revocable([], {});
  revoked.revoke();
  const meta = makeValidMeta({
    probes: {
      ...makeValidMeta().probes,
      preWindow: { pass: true, ratioValues: revoked.proxy },
    },
  });
  assert.throws(() => evaluateCleanWindow({ outerMeta: meta }), (err) => {
    assert.equal(err.name, 'WindowValidatorError');
    assert.equal(err.code, 'WINDOW_VALIDATOR_ERROR');
    assert.ok(err.cause instanceof TypeError);
    return true;
  });
});

test('M1194 不变量：循环引用 ratioValues 容器不得栈溢出穿透（深度上限失败关闭）', () => {
  const cyclic = { pass: true };
  cyclic.ratioValues = cyclic;
  let res;
  assert.doesNotThrow(() => {
    res = evaluateCleanWindow({ outerMeta: makeValidMeta(), preWindowProbes: cyclic });
  });
  assert.equal(res.windowValid, false);
});

test('M1194 不变量（ADR-037）：values 代理 length 抛错以带 cause 的 typed error 失败关闭', () => {
  const boom = new Error('len boom');
  const arr = new Proxy([], {
    get(t, p) {
      if (p === 'length') throw boom;
      return t[p];
    },
  });
  assert.throws(
    () => evaluateCleanWindow({
      outerMeta: makeValidMeta(),
      preWindowProbes: { values: arr, baseline: 100 },
    }),
    (err) => {
      assert.equal(err.name, 'WindowValidatorError');
      assert.equal(err.code, 'WINDOW_VALIDATOR_ERROR');
      assert.equal(err.cause, boom);
      return true;
    },
  );
});

test('M1194 不变量：preLock 自报 pass=false 不得洗绿（与 lock-lib 对拍）', () => {
  const meta = makeValidMeta({
    probes: {
      ...makeValidMeta().probes,
      preLock: { pass: false, maxDeviationPct: 1, ratioValues: [1.0] },
    },
  });
  const bench = evaluateWindowValid(meta);
  const ours = evaluateCleanWindow({ outerMeta: meta });
  assert.equal(bench.windowValid, false);
  assert.equal(ours.windowValid, false);
  assert.equal(ours.checks.preLockProbeWithinThreshold, false);
  assert.ok(ours.failedChecks.includes('preLockProbeWithinThreshold'));
});

test('M1194 不变量：preLock pass 为非布尔真值不得洗绿', () => {
  for (const badPass of [1, 'true', {}, []]) {
    const meta = makeValidMeta({
      probes: {
        ...makeValidMeta().probes,
        preLock: { pass: badPass, maxDeviationPct: 1, ratioValues: [1.0] },
      },
    });
    assert.equal(
      evaluateCleanWindow({ outerMeta: meta }).checks.preLockProbeWithinThreshold,
      false,
      `pass=${typeof badPass} 不得当作 true`,
    );
  }
});

test('M1194 不变量：附加探针 pass 为非布尔真值不得洗绿（extraProbeWindowOk）', () => {
  const res = evaluateCleanWindow({
    outerMeta: makeValidMeta(),
    preWindowProbes: { pass: 1, ratioValues: [1.0] },
  });
  assert.equal(res.windowValid, false);
  assert.equal(res.checks.preWindowProbeWithin25Pct, false);
});

test('M1194 不变量（ADR-037）：附加探针 pass getter 抛错以带 cause 的 typed error 失败关闭', () => {
  const boom = new Error('pass boom');
  const badExtra = {};
  Object.defineProperty(badExtra, 'pass', {
    get() { throw boom; },
    enumerable: true,
  });
  assert.throws(
    () => evaluateCleanWindow({ outerMeta: makeValidMeta(), preWindowProbes: badExtra }),
    (err) => {
      assert.equal(err.name, 'WindowValidatorError');
      assert.equal(err.code, 'WINDOW_VALIDATOR_ERROR');
      assert.equal(err.cause, boom);
      return true;
    },
  );
});

test('M1194 不变量：meta preWindow.ratioValues 有状态 getter 只读一次（防二次读洗绿）', () => {
  let calls = 0;
  const preWindow = { pass: true };
  Object.defineProperty(preWindow, 'ratioValues', {
    enumerable: true,
    get() {
      calls += 1;
      return calls === 1 ? [9.9] : [1.0];
    },
  });
  const meta = makeValidMeta({
    probes: { ...makeValidMeta().probes, preWindow },
  });
  const res = evaluateCleanWindow({ outerMeta: meta });
  assert.equal(calls, 1);
  assert.equal(res.checks.preWindowProbeWithin25Pct, false);
  assert.equal(res.windowValid, false);
});

test('M1194 不变量：meta lockCreatedByWrapper 有状态 getter 只读一次（checks 与 exclusiveWindow 一致）', () => {
  let calls = 0;
  const meta = makeValidMeta();
  Object.defineProperty(meta, 'lockCreatedByWrapper', {
    enumerable: true,
    get() {
      calls += 1;
      return calls === 1;
    },
  });
  const res = evaluateCleanWindow({ outerMeta: meta });
  assert.equal(calls, 1);
  assert.equal(res.checks.lockCreatedByWrapper, true);
  assert.equal(res.exclusiveWindow, true);
});

test('M1194 不变量：meta sampleCounts 有状态 getter 只读一次（防二次读洗绿）', () => {
  let calls = 0;
  const meta = makeValidMeta();
  const good = { 'cold-deck': 16, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32 };
  Object.defineProperty(meta, 'sampleCounts', {
    enumerable: true,
    get() {
      calls += 1;
      return calls === 1 ? {} : good;
    },
  });
  const res = evaluateCleanWindow({ outerMeta: meta });
  assert.equal(calls, 1);
  assert.equal(res.checks.sampleCountsMeetMinimum, false);
  assert.equal(res.windowValid, false);
});

test('M1194 不变量：options.policy=null 时仍采信 spec.policy 收紧（不得回退默认放宽）', () => {
  const meta = makeValidMeta({ maxLoadPctObserved: 50 });
  const res = evaluateCleanWindow(
    { outerMeta: meta, policy: { maxLoadPct: 10 } },
    { policy: null },
  );
  assert.equal(res.checks.allLoadsOk, false);
  assert.equal(res.windowValid, false);
});

test('M1194 不变量：options.policy 缺失时仍采信 spec.policy 收紧', () => {
  const meta = makeValidMeta({ maxLoadPctObserved: 50 });
  const res = evaluateCleanWindow(
    { outerMeta: meta, policy: { maxLoadPct: 10 } },
    {},
  );
  assert.equal(res.checks.allLoadsOk, false);
});

test('M1194 不变量：policyClampDetails.minSampleCounts.applied 不得与生效 policy 别名', () => {
  const res = evaluateCleanWindow(
    { outerMeta: makeValidMeta() },
    { policy: { minSampleCounts: { 'cold-deck': 1 } } },
  );
  const applied = res.policyClampDetails.minSampleCounts?.applied;
  assert.ok(applied && typeof applied === 'object');
  applied['cold-deck'] = 0;
  assert.equal(res.policy.minSampleCounts['cold-deck'], 8);
});

test('M1194 有效输入不回归：无 pass 字段的 preLock（数值合法）仍可通过', () => {
  const meta = makeValidMeta({
    probes: {
      ...makeValidMeta().probes,
      preLock: { maxDeviationPct: 1, ratioValues: [1.0] },
    },
  });
  assert.equal(evaluateCleanWindow({ outerMeta: meta }).checks.preLockProbeWithinThreshold, true);
});

test('M1194 有效输入不回归：无 pass 字段的附加探针（数值合法）仍可通过', () => {
  const res = evaluateCleanWindow({
    outerMeta: makeValidMeta(),
    preWindowProbes: { ratioValues: [1.0] },
  });
  assert.equal(res.windowValid, true);
});

test('M1194 有效输入不回归：options.policy 提供收紧时以 options 为准', () => {
  const meta = makeValidMeta({ maxLoadPctObserved: 50 });
  const res = evaluateCleanWindow({ outerMeta: meta }, { policy: { maxLoadPct: 10 } });
  assert.equal(res.checks.allLoadsOk, false);
});
