import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateGate,
  evaluateArmEquivalence,
  resolvePolicy,
  GatePolicyError,
  DEFAULT_POLICY,
  MEANINGLESS_REASON,
  GATE_SCHEMA,
  REQUIRED_METRIC_PATHS,
} from '../../tools/air-game-stress/gate.mjs';

function makeGreenArm(overrides = {}) {
  const metrics = {
    cpu: {
      taskBusyRatio: 0.42,
      scriptRatio: 0.18,
      layoutRatio: 0.03,
      recalcStyleRatio: 0.01,
    },
    raf: {
      fps: 50,
      callbackDurationP50Ms: 1.2,
      callbackDurationP95Ms: 3.4,
      callbackDurationP99Ms: 5.6,
      intervalP50Ms: 20,
      intervalP95Ms: 21,
      intervalP99Ms: 24,
    },
    dispatch: { p50Ms: 2, p95Ms: 6, maxMs: 15 },
    motionRatio: 0.25,
    nonBlankRatio: 0.6,
    pageErrors: [],
    renderedText: '圣水 5\n3:00\n得分 120',
    unmeasuredFields: [],
  };
  const base = {
    game: 'clash-royale',
    arm: 'orig',
    enteredGameplay: true,
    enteredVia: 'click',
    metrics,
    selfReported: { enteredGameplay: true },
  };
  // shallow-merged overrides with deep merge for metrics when provided
  const out = { ...base, ...overrides };
  if (overrides.metrics && typeof overrides.metrics === 'object') {
    out.metrics = { ...metrics, ...overrides.metrics };
  }
  if (overrides.selfReported === undefined) out.selfReported = { enteredGameplay: out.enteredGameplay === true };
  return out;
}

function makeGreenPair() {
  return { orig: makeGreenArm({ arm: 'orig' }), audit: makeGreenArm({ arm: 'audit' }) };
}

test('synthetic all-green pair passes with meaningful:true and schema tag', () => {
  const res = evaluateGate(makeGreenPair(), {});
  assert.equal(res.schema, GATE_SCHEMA);
  assert.equal(res.equivalenceOk, true);
  assert.equal(res.gateOk, true);
  assert.equal(res.meaningful, true);
  assert.equal(res.meaningfulReason, null);
  assert.equal(res.perArm.orig.ok, true);
  assert.equal(res.perArm.audit.ok, true);
  assert.ok(res.performanceComparison, 'comparison present when meaningful');
  assert.equal(res.performanceComparison.fps.orig, 50);
  assert.equal(res.performanceComparison.fps.ratioAuditOverOrig, 1);
});

test('mutation a: enteredGameplay=false rejected even with rafFps=120', () => {
  const pair = makeGreenPair();
  pair.audit = makeGreenArm({
    arm: 'audit',
    enteredGameplay: false,
    metrics: { raf: { ...makeGreenArm().metrics.raf, fps: 120 } },
  });
  pair.audit.selfReported = { enteredGameplay: false };
  const res = evaluateGate(pair, {});
  assert.equal(res.equivalenceOk, false);
  assert.equal(res.gateOk, false);
  assert.equal(res.meaningful, false);
  assert.equal(res.meaningfulReason, MEANINGLESS_REASON);
  assert.equal(res.performanceComparison, null, 'no performance comparison when not meaningful');
  assert.ok(res.perArm.audit.reasons.some((r) => r.includes('enteredGameplay')));
});

test('mutation a2: selfReported enteredGameplay=false conflicts even if recompute flag true', () => {
  const pair = makeGreenPair();
  pair.audit.selfReported = { enteredGameplay: false };
  const res = evaluateGate(pair, {});
  assert.equal(res.equivalenceOk, false);
  assert.ok(res.perArm.audit.reasons.some((r) => r.includes('selfReported')));
});

test('mutation b: motionRatio=0 dead frame rejected', () => {
  const pair = makeGreenPair();
  pair.audit.metrics.motionRatio = 0;
  const res = evaluateGate(pair, {});
  assert.equal(res.equivalenceOk, false);
  assert.ok(res.perArm.audit.reasons.some((r) => r.includes('motionRatio')));
});

test('mutation c: nonBlankRatio=0 rejected', () => {
  const pair = makeGreenPair();
  pair.orig.metrics.nonBlankRatio = 0;
  const res = evaluateGate(pair, {});
  assert.equal(res.equivalenceOk, false);
  assert.ok(res.perArm.orig.reasons.some((r) => r.includes('nonBlankRatio')));
});

test('mutation d: missing TaskDuration (taskBusyRatio null) rejected, not treated as 0', () => {
  const pair = makeGreenPair();
  pair.orig.metrics.cpu.taskBusyRatio = null;
  const res = evaluateGate(pair, {});
  assert.equal(res.equivalenceOk, false);
  assert.ok(res.perArm.orig.reasons.some((r) => r.includes('taskBusyRatio')));
  // and explicit unmeasuredFields listing it is also rejected
  const pair2 = makeGreenPair();
  pair2.audit.metrics.unmeasuredFields = ['metrics.cpu.taskBusyRatio'];
  const res2 = evaluateGate(pair2, {});
  assert.equal(res2.equivalenceOk, false);
  assert.ok(res2.perArm.audit.reasons.some((r) => r.includes('unmeasuredFields')));
});

test('mutation e: non-empty pageErrors rejected; missing pageErrors array rejected', () => {
  const pair = makeGreenPair();
  pair.audit.metrics.pageErrors = ['TypeError: x is not a function'];
  const res = evaluateGate(pair, {});
  assert.equal(res.equivalenceOk, false);
  assert.ok(res.perArm.audit.reasons.some((r) => r.includes('pageErrors')));

  const pair2 = makeGreenPair();
  pair2.audit.metrics.pageErrors = null;
  const res2 = evaluateGate(pair2, {});
  assert.equal(res2.equivalenceOk, false);
  assert.ok(res2.perArm.audit.reasons.some((r) => r.includes('pageErrors')));
});

test('mutation f: empty HUD renderedText rejected for either arm', () => {
  const pair = makeGreenPair();
  pair.audit.metrics.renderedText = '   ';
  const res = evaluateGate(pair, {});
  assert.equal(res.equivalenceOk, false);
  assert.ok(res.perArm.audit.reasons.some((r) => r.includes('renderedText')));
  const pair2 = makeGreenPair();
  pair2.orig.metrics.renderedText = '';
  const res2 = evaluateGate(pair2, {});
  assert.equal(res2.equivalenceOk, false);
  assert.ok(res2.perArm.orig.reasons.some((r) => r.includes('renderedText')));
});

test('mutation g: policyOverrides loosening minMotionRatio throws GatePolicyError', () => {
  assert.throws(() => resolvePolicy({ minMotionRatio: DEFAULT_POLICY.minMotionRatio - 0.001 }), GatePolicyError);
  assert.throws(() => evaluateGate(makeGreenPair(), { policyOverrides: { minMotionRatio: 0.001 } }), GatePolicyError);
  assert.throws(() => resolvePolicy({ minNonBlankRatio: 0 }), GatePolicyError);
  assert.throws(() => resolvePolicy({ maxPageErrors: 5 }), GatePolicyError);
  assert.throws(() => resolvePolicy({ unknownKey: 1 }), GatePolicyError);
  assert.throws(() => resolvePolicy({ minMotionRatio: NaN }), GatePolicyError);
  // tightening is allowed
  const tightened = resolvePolicy({ minMotionRatio: 0.05, minNonBlankRatio: 0.1, maxPageErrors: 0 });
  assert.equal(tightened.minMotionRatio, 0.05);
  assert.equal(tightened.minNonBlankRatio, 0.1);
  assert.equal(tightened.maxPageErrors, 0);
});

test('three-fold fps difference with one arm not entered => meaningful=false with explicit reason', () => {
  const pair = makeGreenPair();
  pair.orig = makeGreenArm({ arm: 'orig', metrics: { raf: { ...makeGreenArm().metrics.raf, fps: 30 } } });
  pair.audit = makeGreenArm({ arm: 'audit', enteredGameplay: false, metrics: { raf: { ...makeGreenArm().metrics.raf, fps: 90 } } });
  pair.audit.selfReported = { enteredGameplay: false };
  const res = evaluateGate(pair, {});
  assert.equal(res.equivalenceOk, false);
  assert.equal(res.meaningful, false);
  assert.equal(res.meaningfulReason, MEANINGLESS_REASON);
  assert.equal(res.performanceComparison, null);
});

test('missing arm or missing metric path fails closed for all REQUIRED_METRIC_PATHS', () => {
  const empty = evaluateGate({ orig: undefined, audit: makeGreenArm() }, {});
  assert.equal(empty.equivalenceOk, false);
  for (const path of REQUIRED_METRIC_PATHS) {
    const arm = makeGreenArm();
    let cur = arm;
    for (let i = 0; i < path.length - 1; i += 1) cur = cur[path[i]];
    delete cur[path[path.length - 1]];
    const ev = evaluateArmEquivalence(arm, {});
    assert.equal(ev.ok, false, `deleting ${path.join('.')} must fail`);
  }
});
