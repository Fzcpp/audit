import test from 'node:test';
import assert from 'node:assert/strict';

import {
  M1_GATE_IDS,
  M1_THRESHOLDS,
  evaluateM1Gates,
  renderSummaryMarkdown,
} from '../../src/perf-gate/evaluator.mjs';

const BASE_SHA = '8af3cab29f07f0321006cf95a27db8d51891a256';

function makePassingReport() {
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
    vsChrome: { paint: 0.005, blob: 16, inkMass: 0.15, ink: 0.5 },
    irVsOld: { deltaGt4: 0, maxDelta: 2 },
    glDraw: { battleNoBackdrop: 40, battleTwoBackdrops: 120, scrollPrebakedBackdrop: 45, scrollLiveBackdrop: 100 },
    scroll: { liveBackdrop: { drawMsMean: 2.2 }, prebakedBackdrop: { drawMsMean: 1.0 } },
  };
}

function assertTypedFailClosed(fn, expectedCause) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof Error);
    assert.equal(err.name, 'PerfGateEvaluationError');
    assert.equal(err.code, 'PERF_GATE_EVALUATION_ERROR');
    assert.equal(err.cause, expectedCause);
    return true;
  });
}

test('BASE_SHA 锁定且公开 API 签名与硬门阈值保持不变', () => {
  assert.equal(BASE_SHA, '8af3cab29f07f0321006cf95a27db8d51891a256');
  assert.equal(evaluateM1Gates.length, 1);
  assert.equal(renderSummaryMarkdown.length, 3);
  assert.equal(M1_THRESHOLDS.frameMs, 20);
  assert.equal(M1_THRESHOLDS.hudL1.slotJsMs, 0.05);
  assert.equal(M1_THRESHOLDS.box, 0.5);
  assert.equal(M1_THRESHOLDS.vsChrome.inkMass, 0.15);
  assert.equal(M1_THRESHOLDS.irVsOld.maxDelta, 2);
});

test('真实变异负例：report 顶层 Proxy get 陷阱抛错时抛带 cause 的类型化错误且回退路径调用 0 次', () => {
  const boom = new Error('proxy get trap boom');
  let fallbackHits = 0;
  let reads = 0;
  const target = makePassingReport();
  const proxy = new Proxy(target, {
    get(t, key, receiver) {
      reads += 1;
      if (key === 'coldMount' || key === 'frameMs') throw boom;
      return Reflect.get(t, key, receiver);
    },
  });
  const original = target.frameMs;
  Object.defineProperty(target, 'frameMs', {
    configurable: true,
    get() {
      fallbackHits += 1;
      return original;
    },
  });
  assertTypedFailClosed(() => evaluateM1Gates(proxy), boom);
  assert.ok(reads > 0);
  assert.equal(fallbackHits, 0);
});

test('真实变异负例：kernelStep stats 内部 getter 抛错不得吞错回退默认 0 或后续候选', () => {
  const boom = new Error('stats samples getter crash');
  let fallbackHits = 0;
  const stats = { count: 5, validCount: 5 };
  Object.defineProperty(stats, 'samples', {
    get() { throw boom; },
  });
  const report = makePassingReport();
  report.hudL1 = {};
  Object.defineProperty(report.hudL1, 'kernelStep', {
    get() { return stats; },
  });
  Object.defineProperty(report, 'kernelSteps', {
    get() {
      fallbackHits += 1;
      return 0;
    },
  });
  assertTypedFailClosed(() => evaluateM1Gates(report), boom);
  assert.equal(fallbackHits, 0);
});

test('真实变异负例：options.thresholds getter 与 segments 元素 getter 抛错均失败关闭抛出', () => {
  const boomThreshold = new Error('threshold getter crash');
  const opts = {};
  Object.defineProperty(opts, 'thresholds', {
    get() { throw boomThreshold; },
  });
  assertTypedFailClosed(() => evaluateM1Gates(makePassingReport(), opts), boomThreshold);

  const boomElem = new Error('array index getter crash');
  const segments = [];
  segments.length = 1;
  Object.defineProperty(segments, '0', { get() { throw boomElem; } });
  const report = { ...makePassingReport(), scroll: undefined, segments };
  assertTypedFailClosed(() => evaluateM1Gates(report), boomElem);
});

test('非异常拒绝契约保留：超阈值与缺失指标仍返回 pass:false 结果而非抛错或伪造 0', () => {
  const over = makePassingReport();
  over.frameMs = 25;
  delete over.kernelStep;
  const res = evaluateM1Gates(over);
  assert.equal(res.overallPass, false);
  assert.equal(res.pass, false);
  const frameGate = res.gates.find((g) => g.gateId === M1_GATE_IDS.coldMountFrameMs);
  assert.equal(frameGate.status, 'fail');
  assert.equal(frameGate.measured, 25);
  const kernelGate = res.gates.find((g) => g.gateId === M1_GATE_IDS.hudL1KernelStep);
  assert.equal(kernelGate.status, 'fail');
  assert.equal(kernelGate.reason, 'missing');
  assert.equal(kernelGate.measured, null);
});
