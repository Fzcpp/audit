import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_POLICY,
  GatePolicyError,
  evaluateArmGate,
  evaluateProbeSnapshot,
  evaluateScenarioGate,
  evaluateStressReport,
  parseHudClickCount,
  parseHudHashSeq,
  resolvePolicy,
} from '../../tools/air-stress-core/gate.mjs';

export function makeGreenArmResult(arm = 'orig') {
  const expectedTokens = ['S-42', 'H-42-a1b2c3d', 'C:5', 'P:probe-42'];
  const hashText = 'H-42-a1b2c3d';
  const renderedTextItems = [
    'S-42',
    hashText,
    'C:5',
    'P:probe-42',
    'header row of stress HUD',
  ];
  return {
    arm,
    runIdx: 0,
    ready: true,
    windowValid: false,
    gateOk: true,
    nonBlankRatio: 0.42,
    inputToVisualMs: 18.5,
    pageErrors: [],
    frameCountStart: arm === 'audit' ? 100 : null,
    frameCountEnd: arm === 'audit' ? 230 : null,
    frameCountDelta: arm === 'audit' ? 130 : null,
    metrics: {
      taskBusyRatio: 0.31,
      scriptRatio: 0.21,
      layoutRatio: 0.06,
      recalcStyleRatio: 0.04,
      rafCount: 150,
      rafFps: 50,
      rafJsSampleCount: 150,
      rafJsP50: 2.4,
      rafJsP95: 6.1,
      rafDurationSamples: [2.1, 2.3, 2.5, 2.9],
      rafIntervalSamples: [20, 20, 20],
      unmeasuredFields: [],
    },
    probe: evaluateProbeSnapshot({
      expectedTokens,
      previousExpectedTokens: ['S-41', 'H-41-f00dbee', 'C:5'],
      domSeqText: 'S-42',
      domHashText: hashText,
      domClicksText: 'C:5',
      renderedTextItems: arm === 'audit' ? [hashText, 'S-42', 'C:5', 'P:probe-42'] : renderedTextItems,
      hudLagMs: 40,
    }, arm),
  };
}

export function makeGreenReport() {
  const run = (arm, idx) => {
    const r = makeGreenArmResult(arm);
    r.runIdx = idx;
    return r;
  };
  return {
    schema: 'air-stress-core-report/1',
    windowValid: false,
    scenarios: [
      { id: 's1-dense-cards', windowValid: false, gateOk: true, runs: [run('orig', 0), run('audit', 0), run('audit', 1), run('orig', 1)] },
    ],
  };
}

test('全绿 report fixture 通过 gate，且 policy 深冻结不可变', () => {
  const report = makeGreenReport();
  const res = evaluateStressReport(report);
  assert.equal(res.ok, true, JSON.stringify(res.reasons) + JSON.stringify(res.scenarios[0].runs));
  assert.equal(res.windowValid, false);
  assert.equal(res.formalGatePassed, false);
  assert.ok(Object.isFrozen(DEFAULT_POLICY));
  assert.ok(Object.isFrozen(res.policy));
  assert.throws(() => { DEFAULT_POLICY.minTokenMatchRatio = 0.5; }, TypeError);
  assert.equal(DEFAULT_POLICY.minTokenMatchRatio, 0.99);
});

test('mutation a: nonBlankRatio=0 拒绝', () => {
  const r = makeGreenReport();
  r.scenarios[0].runs[0].nonBlankRatio = 0;
  const res = evaluateStressReport(r);
  assert.equal(res.ok, false);
  assert.ok(res.scenarios[0].runs.some((x) => !x.ok && x.reasons.some((s) => s.startsWith('non-blank'))));
});

test('mutation b: tokenMatchRatio 降到阈值下拒绝', () => {
  const r = makeGreenReport();
  r.scenarios[0].runs[0].probe.renderedTextAll = ['S-42', 'H-42-wronghash', 'C:5'];
  r.scenarios[0].runs[0].probe.tokenMatchRatio = 0.5;
  const res = evaluateStressReport(r);
  assert.equal(res.ok, false);
  const failed = res.scenarios[0].runs[0];
  assert.ok(failed.reasons.some((s) => s.startsWith('probe-token-match')));
});

test('mutation c: 删掉 TaskDuration 致 unmeasured 拒绝（不填 0）', () => {
  const r = makeGreenReport();
  r.scenarios[0].runs[0].metrics.unmeasuredFields.push('TaskDuration');
  r.scenarios[0].runs[0].metrics.taskBusyRatio = null;
  const res = evaluateStressReport(r);
  assert.equal(res.ok, false);
  assert.ok(res.scenarios[0].runs[0].reasons.some((s) => s.startsWith('core-metrics-measured')));
});

test('mutation d: 加入 pageError 拒绝', () => {
  const r = makeGreenReport();
  r.scenarios[0].runs[0].pageErrors = ['Uncaught TypeError: boom'];
  const res = evaluateStressReport(r);
  assert.equal(res.ok, false);
  assert.ok(res.scenarios[0].runs[0].reasons.some((s) => s.startsWith('no-page-errors')));
});

test('mutation e: expectedTokens 置空数组拒绝', () => {
  const r = makeGreenReport();
  r.scenarios[0].runs[1].probe.expectedTokens = [];
  const res = evaluateStressReport(r);
  assert.equal(res.ok, false);
  assert.ok(res.scenarios[0].runs[2].reasons.some((s) => s.startsWith('probe-expected-tokens')));
});

test('mutation f: audit frameCount 不增长拒绝', () => {
  const r = makeGreenReport();
  r.scenarios[0].runs[1].frameCountDelta = 0;
  r.scenarios[0].runs[1].frameCountEnd = r.scenarios[0].runs[1].frameCountStart;
  const res = evaluateStressReport(r);
  assert.equal(res.ok, false);
  assert.ok(res.scenarios[0].runs[2].reasons.some((s) => s.startsWith('audit-frame-progress')));
});

test('mutation g: inputToVisualMs=null（点击未呈现）拒绝', () => {
  const r = makeGreenReport();
  r.scenarios[0].runs[1].inputToVisualMs = null;
  const res = evaluateStressReport(r);
  assert.equal(res.ok, false);
  assert.ok(res.scenarios[0].runs[2].reasons.some((s) => s.startsWith('input-to-visual-measured')));
});

test('mutation h: HUD 陈旧 lagTicks 超限拒绝', () => {
  const r = makeGreenReport();
  const p = r.scenarios[0].runs[1].probe;
  p.hudLagMs = 99999;
  const res = evaluateStressReport(r);
  assert.equal(res.ok, false);
  const reasons = res.scenarios[0].runs[2].reasons.join(' | ');
  assert.ok(reasons.includes('probe-hud-freshness'), reasons);

  // tick lag beyond maxAllowedAuditLagTicks (64) also fails
  const r2 = makeGreenReport();
  const p2 = r2.scenarios[0].runs[1].probe;
  var oldSeq = p2.domSeq - 200;
  p2.renderedTextAll = ['S-' + oldSeq, 'H-' + oldSeq + '-feedbee', 'C:5', 'P:probe-old'];
  p2.renderedSeq = oldSeq;
  p2.lagTicks = 200;
  const res2 = evaluateStressReport(r2);
  assert.equal(res2.ok, false);
  assert.ok(res2.scenarios[0].runs[2].reasons.join(' | ').includes('probe-hud-freshness'));
});

test('mutation i: rAF 样本为空数组拒绝', () => {
  const r = makeGreenReport();
  r.scenarios[0].runs[0].metrics.rafDurationSamples = [];
  r.scenarios[0].runs[0].metrics.rafJsSampleCount = 0;
  r.scenarios[0].runs[0].metrics.rafJsP50 = null;
  const res = evaluateStressReport(r);
  assert.equal(res.ok, false);
  assert.ok(res.scenarios[0].runs[0].reasons.some((s) => s.startsWith('raf-samples-nonempty')));
});

test('mutation j: policyOverrides 放宽抛 GatePolicyError', () => {
  assert.throws(() => evaluateStressReport(makeGreenReport(), { minTokenMatchRatio: 0.5 }), GatePolicyError);
  assert.throws(() => evaluateStressReport(makeGreenReport(), { minNonBlankRatio: 0 }), GatePolicyError);
  assert.throws(() => evaluateStressReport(makeGreenReport(), { maxAllowedLagTicks: 10 }), GatePolicyError);
  assert.throws(() => evaluateStressReport(makeGreenReport(), { requireInputLatency: false }), GatePolicyError);
  assert.throws(() => evaluateStressReport(makeGreenReport(), { unknownPolicyKey: 1 }), GatePolicyError);
  // Tightening is allowed:
  const strict = resolvePolicy({ minTokenMatchRatio: 1, minNonBlankRatio: 0.1, maxAllowedLagTicks: 1 });
  assert.equal(strict.minTokenMatchRatio, 1);
  assert.equal(strict.minNonBlankRatio, 0.1);
  assert.equal(strict.maxAllowedLagTicks, 1);
  assert.ok(Object.isFrozen(strict));
});

test('自报 gateOk:true 但实测失败仍拒绝；自报 gateOk:false 与复核 true 取 AND', () => {
  const fakeTrue = makeGreenReport();
  fakeTrue.scenarios[0].runs[0].nonBlankRatio = 0.001;
  fakeTrue.scenarios[0].runs[0].gateOk = true;
  assert.equal(evaluateStressReport(fakeTrue).ok, false);

  const selfFalse = makeGreenReport();
  selfFalse.scenarios[0].runs[0].gateOk = false;
  const res = evaluateStressReport(selfFalse);
  assert.equal(res.ok, false, 'self gateOk=false must be AND-ed into verdict');
  assert.ok(res.scenarios[0].runs[0].reasons.includes('self-reported-gateOk-not-true'));
});

test('probe 新鲜度：允许 1~3 拍滞后（上一组完整命中），拒绝伪造 0 与陈旧画面', () => {
  const cur = ['S-42', 'H-42-abc1234', 'C:5'];
  const prev = ['S-41', 'H-41-def5678', 'C:5'];
  const lag1 = evaluateProbeSnapshot({
    expectedTokens: cur, previousExpectedTokens: prev,
    domSeqText: 'S-42', domHashText: 'H-42-abc1234', domClicksText: 'C:5',
    renderedTextItems: ['S-41', 'H-41-def5678', 'C:5', '动效#0'],
    hudLagMs: 120,
  }, 'audit');
  assert.equal(lag1.lagTicks, 1);
  assert.equal(lag1.tokenMatchRatio, 1);
  assert.equal(lag1.ok, true);

  const lagTooBig = evaluateProbeSnapshot({
    expectedTokens: cur, previousExpectedTokens: prev,
    domSeqText: 'S-42', domHashText: 'H-42-abc1234', domClicksText: 'C:5',
    renderedTextItems: ['S-10', 'H-10-old1234', 'C:5'],
    hudLagMs: 9000,
  }, 'audit');
  assert.equal(lagTooBig.ok, false);
  assert.ok(lagTooBig.reasons.includes('hud-lag-ms-exceeded') || lagTooBig.reasons.includes('hud-lag-out-of-range'), JSON.stringify(lagTooBig.reasons));

  assert.equal(parseHudHashSeq('H-42-abc1234'), 42);
  assert.equal(parseHudHashSeq('H-0-0000000'), 0);
  assert.equal(parseHudHashSeq('random text'), null);
  assert.equal(parseHudClickCount('C:0'), 0);
  assert.equal(parseHudClickCount('C:17'), 17);
});

test('audit 点击不响应（canvas 上 C: 计数落后于 DOM）即使 rAF 高也判 fail', () => {
  const a = makeGreenArmResult('audit');
  a.probe.renderedTextAll = ['S-41', 'H-41-abc1234', 'C:0', 'P:probe-41'];
  a.probe.domSeq = 42; a.probe.renderedSeq = 41; a.probe.lagTicks = 1;
  a.probe.domClickCount = 5; a.probe.renderedClickCount = 0; a.probe.clickLag = 5;
  a.probe.hudLagMs = 100;
  const res = evaluateArmGate(a, 'audit');
  assert.equal(res.ok, false);
  assert.ok(res.reasons.some((s) => s.startsWith('probe-click-consistency')));
});

test('场景级 gateOk 与 evaluateScenarioGate 交叉一致', () => {
  const report = makeGreenReport();
  const s = evaluateScenarioGate(report.scenarios[0]);
  assert.equal(s.gateOk, true);
  assert.equal(s.windowValid, false);
  assert.ok(s.comparison.taskBusyRatio);
});
