import test from 'node:test';
import assert from 'node:assert/strict';

import {
  M1_GATE_IDS,
  evaluateM1Gates,
  renderSummaryMarkdown,
} from '../../src/perf-gate/evaluator.mjs';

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

test('M1127 不变量：samples 求和溢出时不得放行 cherry-pick 标量（scroll mean 溢出假绿）', () => {
  const report = makePassingReport({
    scroll: {
      liveBackdrop: {
        drawMsMean: { mean: 0.001, samples: [1e308, 1e308], count: 2, validCount: 2 },
      },
      prebakedBackdrop: { drawMsMean: 1.0 },
    },
  });
  const res = evaluateM1Gates(report);
  const g = gateOf(res, M1_GATE_IDS.scrollDrawMsLiveBackdrop);
  assert.equal(g.status, 'fail');
  assert.equal(res.overallPass, false);
});

test('M1127 不变量：samples 求和溢出时不得放行 kernelStep sum=0（sum 溢出假绿）', () => {
  const report = makePassingReport({
    kernelStep: { sum: 0, samples: [1e308, 1e308], count: 2, validCount: 2 },
  });
  const res = evaluateM1Gates(report);
  const g = gateOf(res, M1_GATE_IDS.hudL1KernelStep);
  assert.equal(g.status, 'fail');
  assert.equal(res.overallPass, false);
});

test('M1127 不变量：samples 求和溢出时不得放行 vsChrome paint mean（溢出假绿）', () => {
  const report = makePassingReport({
    vsChrome: {
      paint: { mean: 0.001, samples: [1e308, 1e308], count: 2, validCount: 2 },
      blob: 16,
      inkMass: 0.15,
      ink: 0.5,
    },
  });
  const res = evaluateM1Gates(report);
  const g = gateOf(res, M1_GATE_IDS.vsChromePaint);
  assert.equal(g.status, 'fail');
  assert.equal(res.overallPass, false);
});

test('M1127 有效输入不回归：合法 samples 标量自洽仍可通过', () => {
  const report = makePassingReport({
    scroll: {
      liveBackdrop: {
        drawMsMean: { mean: 2.0, samples: [2.0, 2.0], count: 2, validCount: 2 },
      },
      prebakedBackdrop: { drawMsMean: 1.0 },
    },
  });
  const res = evaluateM1Gates(report);
  assert.equal(gateOf(res, M1_GATE_IDS.scrollDrawMsLiveBackdrop).status, 'pass');
});

test('M1127 不变量：segments 循环引用 backdropMode 不得让滚动段候选抛错穿透（后继合法段仍可采信）', () => {
  const cyclic = {};
  cyclic.self = cyclic;
  const report = makePassingReport({
    scroll: undefined,
    segments: [
      {
        segment: 'scroll-live',
        backdropMode: cyclic,
        metrics: { drawMs: { mean: 2.0, count: 10, validCount: 10 } },
      },
      {
        segment: 'cr-scroll',
        backdropMode: 'live',
        metrics: { drawMs: { mean: 2.0, count: 10, validCount: 10 } },
      },
    ],
  });
  const res = evaluateM1Gates(report);
  const g = gateOf(res, M1_GATE_IDS.scrollDrawMsLiveBackdrop);
  assert.equal(g.status, 'pass');
});

test('M1201 ADR-037：segments 第一段 metrics getter 抛错时抛带 cause 的类型化错误（不得误采信后继段）', () => {
  const boom = new Error('metrics boom');
  const badSeg = { segment: 'cr-scroll', backdropMode: 'live' };
  Object.defineProperty(badSeg, 'metrics', {
    get() { throw boom; },
  });
  let fallbackHits = 0;
  const report = makePassingReport({
    scroll: undefined,
    segments: [
      badSeg,
      {
        segment: 'cr-scroll-2',
        backdropMode: 'live',
        get metrics() { fallbackHits += 1; return { drawMs: { mean: 2.0, count: 10, validCount: 10 } }; },
      },
    ],
  });
  assert.throws(() => evaluateM1Gates(report), (err) => {
    assert.equal(err.name, 'PerfGateEvaluationError');
    assert.equal(err.code, 'PERF_GATE_EVALUATION_ERROR');
    assert.equal(err.cause, boom);
    return true;
  });
  assert.equal(fallbackHits, 0);
});

test('M1127 不变量：segments BigInt backdropMode 不得抛错穿透裁决（后继合法段仍可采信）', () => {
  const report = makePassingReport({
    scroll: undefined,
    segments: [
      {
        segment: 'cr-scroll',
        backdropMode: 5n,
        metrics: { drawMs: { mean: 2.0, count: 10, validCount: 10 } },
      },
      {
        segment: 'cr-scroll-2',
        backdropMode: 'live',
        metrics: { drawMs: { mean: 2.0, count: 10, validCount: 10 } },
      },
    ],
  });
  const res = evaluateM1Gates(report);
  const g = gateOf(res, M1_GATE_IDS.scrollDrawMsLiveBackdrop);
  assert.equal(g.status, 'pass');
});

test('M1127 不变量：用户伪造 __metricCandidate 的非字符串 sourcePath 不得泄漏为异形抛错载体', () => {
  const report = makePassingReport({
    frameMs: {
      __metricCandidate: true,
      value: 5,
      sourcePath: {
        toString() { throw new Error('evil toString'); },
      },
    },
  });
  delete report.coldMount;
  const res = evaluateM1Gates(report);
  const g = gateOf(res, M1_GATE_IDS.coldMountFrameMs);
  assert.equal(g.status, 'pass');
  assert.equal(typeof g.sourcePath === 'string' || g.sourcePath === null, true);
});

test('M1201 ADR-037：renderSummaryMarkdown 对 summary 抛错 getter 抛带 cause 的类型化错误', () => {
  const boom = new Error('overallPass boom');
  const summary = {};
  Object.defineProperty(summary, 'overallPass', {
    get() { throw boom; },
  });
  assert.throws(() => renderSummaryMarkdown(makePassingReport(), [], summary), (err) => {
    assert.equal(err.name, 'PerfGateEvaluationError');
    assert.equal(err.code, 'PERF_GATE_EVALUATION_ERROR');
    assert.equal(err.cause, boom);
    return true;
  });
});

test('M1201 ADR-037：renderSummaryMarkdown 对 gate 元素抛错 getter 抛带 cause 的类型化错误', () => {
  const boom = new Error('measured boom');
  const g = { gateId: 'x-gate', status: 'pass', threshold: 1, message: 'ok' };
  Object.defineProperty(g, 'measured', {
    get() { throw boom; },
  });
  assert.throws(() => renderSummaryMarkdown(makePassingReport(), [g], { overallPass: false }), (err) => {
    assert.equal(err.code, 'PERF_GATE_EVALUATION_ERROR');
    assert.equal(err.cause, boom);
    return true;
  });
});

test('M1127 不变量：renderSummaryMarkdown 对 report.gates 有状态 getter 只读一次（防二次读漂移抛错）', () => {
  const report = makePassingReport();
  let calls = 0;
  Object.defineProperty(report, 'gates', {
    get() {
      calls += 1;
      return calls === 1
        ? [{ gateId: 'stateful-gate', status: 'pass', measured: 1, threshold: 1, message: 'ok' }]
        : 'not-an-array';
    },
  });
  let md;
  assert.doesNotThrow(() => {
    md = renderSummaryMarkdown(report, null, { overallPass: true });
  });
  assert.equal(calls, 1);
  assert.match(md, /stateful-gate/);
});

test('M1201 ADR-037：renderSummaryMarkdown 对 gates 数组元素抛错 getter 抛带 cause 的类型化错误', () => {
  const boom = new Error('elem boom');
  const arr = [];
  Object.defineProperty(arr, '0', {
    get() { throw boom; },
  });
  assert.throws(() => renderSummaryMarkdown(makePassingReport(), arr, { overallPass: true }), (err) => {
    assert.equal(err.code, 'PERF_GATE_EVALUATION_ERROR');
    assert.equal(err.cause, boom);
    return true;
  });
});

test('M1201 ADR-037：renderSummaryMarkdown 对 gateId 抛错 getter 抛带 cause 的类型化错误', () => {
  const boom = new Error('gateId boom');
  const g = { status: 'pass', measured: 1, threshold: 1, message: 'ok' };
  Object.defineProperty(g, 'gateId', {
    get() { throw boom; },
  });
  assert.throws(() => renderSummaryMarkdown(makePassingReport(), [g], { overallPass: true }), (err) => {
    assert.equal(err.code, 'PERF_GATE_EVALUATION_ERROR');
    assert.equal(err.cause, boom);
    return true;
  });
});

test('M1127 有效输入不回归：renderSummaryMarkdown 正常门表保持可读', () => {
  const md = renderSummaryMarkdown(
    makePassingReport(),
    [{
      gateId: 'g1',
      label: '检查项',
      status: 'pass',
      measured: 1,
      threshold: 2,
      message: 'ok',
    }],
    {
      overallPass: true,
      passedCount: 1,
      failedCount: 0,
      notMeasuredCount: 0,
      notApplicableCount: 0,
      missingCount: 0,
      windowValid: true,
      exclusiveWindow: true,
      windowEvidenceSource: 'self-declared',
    },
  );
  assert.match(md, /g1/);
  assert.match(md, /PASS/);
});
