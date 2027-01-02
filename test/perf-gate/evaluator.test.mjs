import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  M1_THRESHOLDS,
  M1_GATE_IDS,
  evaluateM1Gates,
} from '../../src/perf-gate/evaluator.mjs';
import { buildReportMetrics } from '../../tools/harness/metrics-adapter.mjs';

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

test('M1_THRESHOLDS 深度冻结且数值严格等于 docs/06 §2.3', () => {
  assert.equal(M1_THRESHOLDS.frameMs, 20);
  assert.equal(M1_THRESHOLDS.hudL1.kernelStep, 0);
  assert.equal(M1_THRESHOLDS.hudL1.measureText, 0);
  assert.equal(M1_THRESHOLDS.hudL1.slotJsMs, 0.05);
  assert.equal(M1_THRESHOLDS.box, 0.5);
  assert.equal(M1_THRESHOLDS.vsChrome.paint, 0.005);
  assert.equal(M1_THRESHOLDS.vsChrome.blob, 16);
  assert.equal(M1_THRESHOLDS.vsChrome.inkMass, 0.15);
  assert.equal(M1_THRESHOLDS.vsChrome.ink, 0.5);
  assert.equal(M1_THRESHOLDS.irVsOld.deltaGt4, 0);
  assert.equal(M1_THRESHOLDS.irVsOld.maxDelta, 2);
  assert.deepEqual(
    Object.values(M1_THRESHOLDS.glDraw),
    [40, 120, 45, 100],
  );
  assert.equal(M1_THRESHOLDS.scrollDrawMsMean.liveBackdrop, 2.2);
  assert.equal(M1_THRESHOLDS.scrollDrawMsMean.prebakedBackdrop, 1.0);

  assert.ok(Object.isFrozen(M1_THRESHOLDS));
  assert.ok(Object.isFrozen(M1_THRESHOLDS.hudL1));
  assert.ok(Object.isFrozen(M1_THRESHOLDS.vsChrome));
  assert.ok(Object.isFrozen(M1_THRESHOLDS.glDraw));
  assert.throws(() => { M1_THRESHOLDS.frameMs = 100; }, TypeError);
  assert.throws(() => { M1_THRESHOLDS.vsChrome.inkMass = 1; }, TypeError);
});

test('全部门恰好压在官方边界值上 → 全部 pass，overallPass=true，输出中文 Markdown 表', () => {
  const res = evaluateM1Gates(makePassingReport());
  assert.equal(res.overallPass, true);
  assert.equal(res.allPass, true);
  assert.equal(res.gates.length, 17);
  assert.equal(res.passedCount, 17);
  assert.equal(res.failedCount, 0);
  assert.equal(res.missingCount, 0);
  assert.equal(res.notApplicableCount, 0);
  for (const g of res.gates) {
    assert.equal(g.status, 'pass', `${g.gateId} 应 pass，实际 ${g.status}: ${g.message}`);
    assert.equal(typeof g.reason, 'string');
    assert.ok('measured' in g && 'threshold' in g);
  }
  assert.equal(typeof res.summaryMarkdown, 'string');
  assert.match(res.summaryMarkdown, /硬门|检查项|实测/);
  assert.match(res.summaryMarkdown, /\| gateId|门 ID|序号/);
  assert.ok(res.summaryMarkdown.includes(M1_GATE_IDS.vsChromeInkMass));
});

test('防假绿：frameMs 传 null / undefined / NaN / Infinity / "15" / "" / -1 都不得判 pass', () => {
  for (const bad of [null, undefined, NaN, Infinity, -Infinity, '15', '', -1, false]) {
    const report = makePassingReport({ frameMs: bad });
    delete report.coldMount;
    const res = evaluateM1Gates(report);
    const g = gateOf(res, M1_GATE_IDS.coldMountFrameMs);
    assert.equal(g.status, 'fail', `frameMs=${String(bad)} 不得 pass`);
    assert.notEqual(g.status, 'pass');
    assert.equal(res.overallPass, false, `frameMs=${String(bad)} 时 overallPass 必须为 false`);
  }
});

test('防假绿：缺 kernelStep / measureText 字段不得按 0 判 pass', () => {
  const r1 = makePassingReport();
  delete r1.kernelStep;
  const res1 = evaluateM1Gates(r1);
  const k1 = gateOf(res1, M1_GATE_IDS.hudL1KernelStep);
  assert.equal(k1.status, 'fail');
  assert.equal(k1.reason, 'missing');
  assert.equal(res1.overallPass, false);

  const r2 = makePassingReport();
  delete r2.measureText;
  const res2 = evaluateM1Gates(r2);
  const m2 = gateOf(res2, M1_GATE_IDS.hudL1MeasureText);
  assert.equal(m2.status, 'fail');
  assert.equal(m2.reason, 'missing');
  assert.equal(res2.overallPass, false);

  const resNull = evaluateM1Gates(makePassingReport({ kernelStep: null }));
  assert.equal(gateOf(resNull, M1_GATE_IDS.hudL1KernelStep).status, 'fail');
  assert.equal(gateOf(resNull, M1_GATE_IDS.hudL1KernelStep).reason, 'missing');
});

test('防假绿：其它必填指标缺失（maxBoxDelta / irVsOld.maxDelta / GL / drawMs）一律 fail 且 reason=missing', () => {
  const cases = [
    ['maxBoxDelta', M1_GATE_IDS.maxBoxDelta],
    ['irVsOld.maxDelta', M1_GATE_IDS.irVsOldMaxDelta],
    ['irVsOld.deltaGt4', M1_GATE_IDS.irVsOldDeltaGt4],
    ['glDraw.battleNoBackdrop', M1_GATE_IDS.glDrawBattleNoBackdrop],
    ['scroll.liveBackdrop.drawMsMean', M1_GATE_IDS.scrollDrawMsLiveBackdrop],
    ['hudL1.slotJsMs', M1_GATE_IDS.hudL1SlotJsMs],
  ];
  for (const [pathStr, gateId] of cases) {
    const report = makePassingReport();
    const parts = pathStr.split('.');
    const parent = parts.slice(0, -1).reduce((acc, k) => acc[k], report);
    delete parent[parts[parts.length - 1]];
    const res = evaluateM1Gates(report);
    const g = gateOf(res, gateId);
    assert.equal(g.status, 'fail', `${pathStr} 缺失应 fail`);
    assert.equal(g.reason, 'missing', `${pathStr} 缺失 reason 应为 missing`);
    assert.equal(res.overallPass, false);
  }
});

test('windowValid=false 或缺 exclusiveWindow 时，性能数字再低也绝不 overallPass=true', () => {
  const report = makePassingReport({
    windowValid: false,
    exclusiveWindow: true,
    frameMs: 0.1,
    hudL1: { slotJsMs: 0.0001 },
    scroll: { liveBackdrop: { drawMsMean: 0.01 }, prebakedBackdrop: { drawMsMean: 0.01 } },
  });
  const res = evaluateM1Gates(report);
  assert.equal(res.overallPass, false);
  assert.equal(res.allPass, false);
  for (const id of [
    M1_GATE_IDS.coldMountFrameMs,
    M1_GATE_IDS.hudL1SlotJsMs,
    M1_GATE_IDS.scrollDrawMsLiveBackdrop,
    M1_GATE_IDS.scrollDrawMsPrebakedBackdrop,
  ]) {
    const g = gateOf(res, id);
    assert.equal(g.status, 'not-measured', `${id} 应为 not-measured`);
    assert.equal(g.reason, 'unverified-window');
  }

  const r2 = makePassingReport();
  delete r2.exclusiveWindow;
  const res2 = evaluateM1Gates(r2);
  assert.equal(res2.overallPass, false);
  assert.equal(gateOf(res2, M1_GATE_IDS.coldMountFrameMs).status, 'not-measured');
  assert.equal(gateOf(res2, M1_GATE_IDS.coldMountFrameMs).reason, 'unverified-window');

  const r3 = makePassingReport({ windowValid: undefined, exclusiveWindow: undefined });
  assert.equal(evaluateM1Gates(r3).overallPass, false);
});

test('官方阈值逐项精确边界：paint 0.005/0.0051、inkMass 0.15/0.151、irVsOld deltaGt4=0 且 maxDelta=2', () => {
  const withVsChrome = (patch) => makePassingReport({
    vsChrome: { ...makePassingReport().vsChrome, ...patch },
  });
  assert.equal(gateOf(evaluateM1Gates(withVsChrome({ paint: 0.005 })), M1_GATE_IDS.vsChromePaint).status, 'pass');
  assert.equal(gateOf(evaluateM1Gates(withVsChrome({ paint: 0.0051 })), M1_GATE_IDS.vsChromePaint).status, 'fail');

  assert.equal(gateOf(evaluateM1Gates(withVsChrome({ inkMass: 0.15 })), M1_GATE_IDS.vsChromeInkMass).status, 'pass');
  assert.equal(gateOf(evaluateM1Gates(withVsChrome({ inkMass: 0.151 })), M1_GATE_IDS.vsChromeInkMass).status, 'fail');

  assert.equal(gateOf(evaluateM1Gates(withVsChrome({ blob: 16 })), M1_GATE_IDS.vsChromeBlob).status, 'pass');
  assert.equal(gateOf(evaluateM1Gates(withVsChrome({ blob: 17 })), M1_GATE_IDS.vsChromeBlob).status, 'fail');
  assert.equal(gateOf(evaluateM1Gates(withVsChrome({ ink: 0.5 })), M1_GATE_IDS.vsChromeInk).status, 'pass');
  assert.equal(gateOf(evaluateM1Gates(withVsChrome({ ink: 0.51 })), M1_GATE_IDS.vsChromeInk).status, 'fail');

  const okIr = evaluateM1Gates(makePassingReport({ irVsOld: { deltaGt4: 0, maxDelta: 2 } }));
  assert.equal(gateOf(okIr, M1_GATE_IDS.irVsOldDeltaGt4).status, 'pass');
  assert.equal(gateOf(okIr, M1_GATE_IDS.irVsOldMaxDelta).status, 'pass');

  const badDeltaGt4 = evaluateM1Gates(makePassingReport({ irVsOld: { deltaGt4: 1, maxDelta: 2 } }));
  assert.equal(gateOf(badDeltaGt4, M1_GATE_IDS.irVsOldDeltaGt4).status, 'fail');
  assert.equal(badDeltaGt4.overallPass, false);

  assert.equal(gateOf(evaluateM1Gates(makePassingReport({ irVsOld: { deltaGt4: 0, maxDelta: 2.1 } })), M1_GATE_IDS.irVsOldMaxDelta).status, 'fail');
  assert.equal(gateOf(evaluateM1Gates(makePassingReport({ irVsOld: { deltaGt4: -1, maxDelta: 2 } })), M1_GATE_IDS.irVsOldDeltaGt4).status, 'fail');

  assert.equal(gateOf(evaluateM1Gates(makePassingReport({ hudL1: { slotJsMs: 0.05 } })), M1_GATE_IDS.hudL1SlotJsMs).status, 'pass');
  assert.equal(gateOf(evaluateM1Gates(makePassingReport({ hudL1: { slotJsMs: 0.051 } })), M1_GATE_IDS.hudL1SlotJsMs).status, 'fail');
  assert.equal(gateOf(evaluateM1Gates(makePassingReport({ kernelStep: 1 })), M1_GATE_IDS.hudL1KernelStep).status, 'fail');
  assert.equal(gateOf(evaluateM1Gates(makePassingReport({ measureText: 1 })), M1_GATE_IDS.hudL1MeasureText).status, 'fail');
  assert.equal(gateOf(evaluateM1Gates(makePassingReport({ maxBoxDelta: 0.5 })), M1_GATE_IDS.maxBoxDelta).status, 'pass');
  assert.equal(gateOf(evaluateM1Gates(makePassingReport({ maxBoxDelta: 0.51 })), M1_GATE_IDS.maxBoxDelta).status, 'fail');

  const glPair = (patch) => makePassingReport({ glDraw: { ...makePassingReport().glDraw, ...patch } });
  assert.equal(gateOf(evaluateM1Gates(glPair({ battleNoBackdrop: 40.1 })), M1_GATE_IDS.glDrawBattleNoBackdrop).status, 'fail');
  assert.equal(gateOf(evaluateM1Gates(glPair({ battleTwoBackdrops: 120.1 })), M1_GATE_IDS.glDrawBattleTwoBackdrops).status, 'fail');
  assert.equal(gateOf(evaluateM1Gates(glPair({ scrollPrebakedBackdrop: 45.1 })), M1_GATE_IDS.glDrawScrollPrebakedBackdrop).status, 'fail');
  assert.equal(gateOf(evaluateM1Gates(glPair({ scrollLiveBackdrop: 100.1 })), M1_GATE_IDS.glDrawScrollLiveBackdrop).status, 'fail');

  const scrollPair = (live, pre) => makePassingReport({
    scroll: { liveBackdrop: { drawMsMean: live }, prebakedBackdrop: { drawMsMean: pre } },
  });
  assert.equal(gateOf(evaluateM1Gates(scrollPair(2.2, 1.0)), M1_GATE_IDS.scrollDrawMsLiveBackdrop).status, 'pass');
  assert.equal(gateOf(evaluateM1Gates(scrollPair(2.21, 1.0)), M1_GATE_IDS.scrollDrawMsLiveBackdrop).status, 'fail');
  assert.equal(gateOf(evaluateM1Gates(scrollPair(2.2, 1.01)), M1_GATE_IDS.scrollDrawMsPrebakedBackdrop).status, 'fail');
});

test('textRendering 与 ink / inkMass N/A 纪律', () => {
  const rTrueMissing = makePassingReport({ capabilities: { textRendering: true } });
  delete rTrueMissing.vsChrome.inkMass;
  const resTrue = evaluateM1Gates(rTrueMissing);
  const inkMassTrue = gateOf(resTrue, M1_GATE_IDS.vsChromeInkMass);
  assert.equal(inkMassTrue.status, 'fail');
  assert.equal(inkMassTrue.reason, 'missing');
  assert.equal(resTrue.overallPass, false);

  const rNoCap = makePassingReport({ capabilities: {} });
  delete rNoCap.vsChrome.inkMass;
  assert.equal(gateOf(evaluateM1Gates(rNoCap), M1_GATE_IDS.vsChromeInkMass).status, 'fail');

  const rTextModeOnly = makePassingReport({
    capabilities: { textRendering: true },
    textMode: 'disabled',
  });
  delete rTextModeOnly.vsChrome.inkMass;
  assert.equal(gateOf(evaluateM1Gates(rTextModeOnly), M1_GATE_IDS.vsChromeInkMass).status, 'fail');

  const rNa = makePassingReport({
    capabilities: { textRendering: false },
    textMode: 'disabled',
  });
  delete rNa.vsChrome.inkMass;
  delete rNa.vsChrome.ink;
  const resNa = evaluateM1Gates(rNa);
  assert.equal(gateOf(resNa, M1_GATE_IDS.vsChromeInkMass).status, 'notApplicable');
  assert.equal(gateOf(resNa, M1_GATE_IDS.vsChromeInk).status, 'notApplicable');
  assert.equal(resNa.notApplicableCount, 2);
  assert.equal(resNa.failedCount, 0);
  assert.equal(resNa.overallPass, true);

  const rNa2 = makePassingReport({
    capabilities: { textRendering: false },
    sceneKind: 'vector-only',
    ink: 'notApplicable',
    inkMass: 'notApplicable',
  });
  const rNa2Clean = { ...rNa2, vsChrome: { paint: 0.001, blob: 2 } };
  const resNa2 = evaluateM1Gates(rNa2Clean);
  assert.equal(resNa2.notApplicableCount, 2);
  assert.equal(resNa2.overallPass, true);

  const rFalseNoDeclare = makePassingReport({ capabilities: { textRendering: false } });
  delete rFalseNoDeclare.vsChrome.inkMass;
  assert.equal(gateOf(evaluateM1Gates(rFalseNoDeclare), M1_GATE_IDS.vsChromeInkMass).status, 'fail');
});

test('与 harness buildReportMetrics 结构衔接', () => {
  const adapted0 = buildReportMetrics({ frames: [{ kernelStepCalls: 0, canvasMeasureTextCalls: 0 }] });
  assert.equal(adapted0.frames[0].kernelStepCalls, 0);
  assert.equal(adapted0.frames[0].canvasMeasureTextCalls, 0);
  const r = makePassingReport({
    kernelStep: adapted0.frames[0].kernelStepCalls,
    measureText: adapted0.frames[0].canvasMeasureTextCalls,
  });
  r.frameMs = { mean: 12, p50: 11, p95: 18, max: 20, count: 10, validCount: 10, nonFiniteCount: 0 };
  r.hudL1 = { slotJsMs: { median: 0.04, mean: 0.042, max: 0.048, p95: 0.048, count: 100, validCount: 100, nonFiniteCount: 0 } };
  assert.equal(evaluateM1Gates(r).overallPass, true);

  const adapted1 = buildReportMetrics({ frames: [{ kernelStepCalls: 1, canvasMeasureTextCalls: 0 }] });
  const rDirty = makePassingReport({ kernelStep: adapted1.frames[0].kernelStepCalls });
  assert.equal(gateOf(evaluateM1Gates(rDirty), M1_GATE_IDS.hudL1KernelStep).status, 'fail');

  const rBadStats = makePassingReport();
  rBadStats.frameMs = { max: 10, count: 10, validCount: 9, nonFiniteCount: 1 };
  assert.equal(gateOf(evaluateM1Gates(rBadStats), M1_GATE_IDS.coldMountFrameMs).status, 'fail');

  const rStatsNull = makePassingReport();
  rStatsNull.frameMs = { max: null, mean: null, count: 0, validCount: 0 };
  assert.equal(gateOf(evaluateM1Gates(rStatsNull), M1_GATE_IDS.coldMountFrameMs).status, 'fail');
});

test('GL 门兼容 scenarios 数组/字典与 {glDrawCallsUi} / stats 包装', () => {
  const r = makePassingReport({
    glDraw: undefined,
    scenarios: [
      { id: 'battle-no-backdrop', gl: { glDrawCallsUi: { mean: 38, median: 36, count: 20, validCount: 20, nonFiniteCount: 0 } } },
      { id: 'battle-two-backdrops', glDrawCallsUi: 115 },
      { id: 'scroll-prebaked-backdrop', glDraw: { mean: 42, count: 30, validCount: 30 } },
      { id: 'scroll-live-backdrop', drawCalls: { mean: 95 } },
    ],
  });
  const res = evaluateM1Gates(r);
  assert.equal(res.overallPass, true, JSON.stringify(res.gates.filter((g) => g.status !== 'pass')));
  for (const id of [
    M1_GATE_IDS.glDrawBattleNoBackdrop,
    M1_GATE_IDS.glDrawBattleTwoBackdrops,
    M1_GATE_IDS.glDrawScrollPrebakedBackdrop,
    M1_GATE_IDS.glDrawScrollLiveBackdrop,
  ]) {
    assert.equal(gateOf(res, id).status, 'pass');
  }

  const rObj = makePassingReport({
    glDraw: {
      battleNoBackdrop: { glDrawCallsUi: 40 },
      battleTwoBackdrops: { mean: 120, count: 5, validCount: 5 },
      scrollPrebakedBackdrop: { glDrawCallsUi: { mean: 45, count: 5, validCount: 5 } },
      scrollLiveBackdrop: { mean: 100, count: 5, validCount: 5 },
    },
  });
  assert.equal(evaluateM1Gates(rObj).overallPass, true);
});

test('非对象 report 输入按缺失指标失败关闭且不抛错；统计计数自洽', () => {
  for (const bad of [null, undefined, 0, 'x', [], true]) {
    const res = evaluateM1Gates(bad);
    assert.equal(res.overallPass, false);
    assert.ok(res.failedCount + res.notMeasuredCount > 0);
  }
  const res = evaluateM1Gates(makePassingReport(), { only: [M1_GATE_IDS.coldMountFrameMs, M1_GATE_IDS.vsChromePaint] });
  assert.equal(res.gates.length, 2);
  assert.equal(res.overallPass, false);
  assert.equal(res.partial, true);
  assert.equal(res.gateSubsetPass, true);
  const full = evaluateM1Gates(makePassingReport());
  assert.equal(full.passedCount + full.failedCount + full.notMeasuredCount + full.notApplicableCount, full.gates.length);
});

test('P1-1 回归：禁止 options.thresholds 放宽阈值（含 inkMassMax/paintMax 别名与嵌套混名），仅允许更严格覆盖', () => {
  const report = makePassingReport({
    vsChrome: { ...makePassingReport().vsChrome, inkMass: 0.4, paint: 0.05 },
  });
  const res = evaluateM1Gates(report, { thresholds: { vsChrome: { inkMass: 0.5, paint: 0.1 } } });
  assert.equal(res.overallPass, false);
  assert.equal(gateOf(res, M1_GATE_IDS.vsChromeInkMass).status, 'fail');
  assert.equal(gateOf(res, M1_GATE_IDS.vsChromePaint).status, 'fail');
  assert.equal(gateOf(res, M1_GATE_IDS.vsChromeInkMass).threshold, 0.15);
  assert.equal(gateOf(res, M1_GATE_IDS.vsChromePaint).threshold, 0.005);
  assert.ok(res.warnings.length > 0);

  const aliasRes = evaluateM1Gates(report, { thresholds: { vsChrome: { inkMassMax: 0.9 }, inkMassMax: 0.8, paintMax: 0.5 } });
  assert.equal(gateOf(aliasRes, M1_GATE_IDS.vsChromeInkMass).threshold, 0.15);
  assert.equal(gateOf(aliasRes, M1_GATE_IDS.vsChromePaint).threshold, 0.005);
  assert.equal(aliasRes.overallPass, false);

  const rootMix = evaluateM1Gates(makePassingReport({ frameMs: 25, maxBoxDelta: 0.8 }), {
    thresholds: { frameMs: 999, coldMountFrameMs: 999, maxBoxDelta: 99, slotJsMs: 99 },
  });
  assert.equal(gateOf(rootMix, M1_GATE_IDS.coldMountFrameMs).status, 'fail');
  assert.equal(gateOf(rootMix, M1_GATE_IDS.maxBoxDelta).status, 'fail');
  const rootSlotBad = evaluateM1Gates(makePassingReport({ hudL1: { slotJsMs: 0.08 } }), { thresholds: { slotJsMs: 99 } });
  assert.equal(gateOf(rootSlotBad, M1_GATE_IDS.hudL1SlotJsMs).status, 'fail');
  assert.equal(gateOf(rootSlotBad, M1_GATE_IDS.hudL1SlotJsMs).threshold, 0.05);
  assert.equal(rootMix.overallPass, false);

  const stricter = evaluateM1Gates(makePassingReport({ vsChrome: { ...makePassingReport().vsChrome, inkMass: 0.12 } }), {
    thresholds: { vsChrome: { inkMassMax: 0.1, paint: 0.002 } },
  });
  assert.equal(gateOf(stricter, M1_GATE_IDS.vsChromeInkMass).threshold, 0.1);
  assert.equal(gateOf(stricter, M1_GATE_IDS.vsChromeInkMass).status, 'fail');
  assert.equal(gateOf(stricter, M1_GATE_IDS.vsChromePaint).threshold, 0.002);
});

test('P1-1 回归：only/include/exclude 删减门时 partial=true、overallPass 恒为 false、gateSubsetPass 如实反映子集', () => {
  const rBad = makePassingReport({
    vsChrome: { ...makePassingReport().vsChrome, inkMass: 0.5, paint: 0.1 },
  });
  const resExclude = evaluateM1Gates(rBad, { exclude: ['vs-chrome-ink-mass', 'vs-chrome-paint'] });
  assert.equal(resExclude.partial, true);
  assert.equal(resExclude.scope, 'subset');
  assert.equal(resExclude.overallPass, false);
  assert.equal(resExclude.allPass, false);
  assert.equal(resExclude.gateSubsetPass, true);
  assert.deepEqual([...resExclude.omittedGateIds].sort(), ['vs-chrome-ink-mass', 'vs-chrome-paint']);

  const resOnly = evaluateM1Gates(makePassingReport(), { only: [M1_GATE_IDS.vsChromePaint] });
  assert.equal(resOnly.partial, true);
  assert.equal(resOnly.overallPass, false);
  assert.equal(resOnly.gateSubsetPass, true);

  const resIncludeFail = evaluateM1Gates(makePassingReport({ maxBoxDelta: 0.9 }), {
    include: [M1_GATE_IDS.maxBoxDelta, M1_GATE_IDS.vsChromePaint],
  });
  assert.equal(resIncludeFail.partial, true);
  assert.equal(resIncludeFail.overallPass, false);
  assert.equal(resIncludeFail.gateSubsetPass, false);

  const fullExplicitFilter = evaluateM1Gates(makePassingReport(), {
    exclude: ['non-existent-gate-id-xyz'],
  });
  assert.equal(fullExplicitFilter.partial, false);
  assert.equal(fullExplicitFilter.scope, 'full');
  assert.equal(fullExplicitFilter.overallPass, true);
});

test('P1-2 回归：冷挂载峰值只认 stats.max（缺 max 判 missing/fail，绝不回退 p99/p95/mean）；标量直接判', () => {
  const statsNoMax = { mean: 5, p95: 19, p99: 19.5, count: 10, validCount: 10 };
  const res = evaluateM1Gates(makePassingReport({ frameMs: statsNoMax }));
  const g = gateOf(res, M1_GATE_IDS.coldMountFrameMs);
  assert.equal(g.status, 'fail');
  assert.equal(g.reason, 'missing');
  assert.equal(res.overallPass, false);

  assert.equal(gateOf(evaluateM1Gates(makePassingReport({ frameMs: { max: 20.01, mean: 5, p99: 19 } })), M1_GATE_IDS.coldMountFrameMs).status, 'fail');
  assert.equal(gateOf(evaluateM1Gates(makePassingReport({ frameMs: { max: 20, p99: 50 } })), M1_GATE_IDS.coldMountFrameMs).status, 'pass');
  assert.equal(gateOf(evaluateM1Gates(makePassingReport({ frameMs: 20 })), M1_GATE_IDS.coldMountFrameMs).status, 'pass');
  assert.equal(gateOf(evaluateM1Gates(makePassingReport({ frameMs: 20.01 })), M1_GATE_IDS.coldMountFrameMs).status, 'fail');
});

test('P1-2 回归：单槽 JS stats 必须同时提供 median(或 p50) 与 max 且双双 ≤0.05', () => {
  const noMax = { median: 0.02, mean: 0.03, count: 100, validCount: 100 };
  const resNoMax = evaluateM1Gates(makePassingReport({ hudL1: { slotJsMs: noMax } }));
  const gNoMax = gateOf(resNoMax, M1_GATE_IDS.hudL1SlotJsMs);
  assert.equal(gNoMax.status, 'fail');
  assert.equal(gNoMax.reason, 'missing');

  const maxOver = { max: 0.06, median: 0.01 };
  const resMaxOver = evaluateM1Gates(makePassingReport({ hudL1: { slotJsMs: maxOver } }));
  const gMaxOver = gateOf(resMaxOver, M1_GATE_IDS.hudL1SlotJsMs);
  assert.equal(gMaxOver.status, 'fail');
  assert.equal(gMaxOver.reason, 'threshold-exceeded');

  const noMedian = { max: 0.04, mean: 0.03 };
  assert.equal(gateOf(evaluateM1Gates(makePassingReport({ hudL1: { slotJsMs: noMedian } })), M1_GATE_IDS.hudL1SlotJsMs).status, 'fail');

  const okP50Max = { p50: 0.02, max: 0.05 };
  assert.equal(gateOf(evaluateM1Gates(makePassingReport({ hudL1: { slotJsMs: okP50Max } })), M1_GATE_IDS.hudL1SlotJsMs).status, 'pass');
  assert.equal(gateOf(evaluateM1Gates(makePassingReport({ hudL1: { slotJsMs: 0.04 } })), M1_GATE_IDS.hudL1SlotJsMs).status, 'pass');
});

test('P1-2 补充：滚动 drawMs 支持显式滚动段的 metrics.drawMs.mean，不误取非滚动段均值', () => {
  const base = makePassingReport();
  delete base.scroll;
  const rNoLabel = { ...base, metrics: { drawMs: { mean: 1.5, count: 10, validCount: 10 } } };
  assert.equal(gateOf(evaluateM1Gates(rNoLabel), M1_GATE_IDS.scrollDrawMsLiveBackdrop).status, 'fail');

  const rLiveScroll = {
    ...base,
    segment: 'deck-scroll-live-backdrop',
    backdropMode: 'live',
    metrics: { drawMs: { mean: 2.1, count: 100, validCount: 100, nonFiniteCount: 0 } },
  };
  assert.equal(gateOf(evaluateM1Gates(rLiveScroll), M1_GATE_IDS.scrollDrawMsLiveBackdrop).status, 'pass');
  assert.equal(gateOf(evaluateM1Gates(rLiveScroll), M1_GATE_IDS.scrollDrawMsPrebakedBackdrop).status, 'fail');

  const rSegments = {
    ...base,
    segments: [
      { segment: 'battle-60s', metrics: { drawMs: { mean: 0.1 } } },
      { segment: 'cr-scroll', backdropMode: 'live', metrics: { drawMs: { mean: 2.0 } } },
      { segment: 'cr-scroll', backdropMode: 'prebaked', metrics: { drawMs: { mean: 0.8 } } },
    ],
  };
  const resSeg = evaluateM1Gates(rSegments);
  const liveG = gateOf(resSeg, M1_GATE_IDS.scrollDrawMsLiveBackdrop);
  const preG = gateOf(resSeg, M1_GATE_IDS.scrollDrawMsPrebakedBackdrop);
  assert.equal(liveG.status, 'pass');
  assert.equal(preG.status, 'pass');
  assert.match(liveG.sourcePath, /segments/);
  assert.match(preG.sourcePath, /segments/);
});

test('P1-3 回归：GL draw stats 的 mean/median 允许小数（38.5 ≤ 40 pass），真实 buildReportMetrics 验证', () => {
  const built = buildReportMetrics([
    { glDrawCallsUi: 38 },
    { glDrawCallsUi: 39 },
  ]);
  assert.equal(built.metrics.glDrawCallsUi.mean, 38.5);
  const report = makePassingReport();
  delete report.glDraw;
  report.scenarios = {
    battleNoBackdrop: { glDrawCallsUi: built.metrics.glDrawCallsUi },
    battleTwoBackdrops: { glDrawCallsUi: { mean: 118.5, p50: 119.5, count: 10, validCount: 10, nonFiniteCount: 0 } },
    scrollPrebakedBackdrop: { glDrawCallsUi: { mean: 44.5, count: 10, validCount: 10 } },
    scrollLiveBackdrop: { glDrawCallsUi: { mean: 99.5, count: 10, validCount: 10 } },
  };
  const res = evaluateM1Gates(report);
  for (const id of [
    M1_GATE_IDS.glDrawBattleNoBackdrop,
    M1_GATE_IDS.glDrawBattleTwoBackdrops,
    M1_GATE_IDS.glDrawScrollPrebakedBackdrop,
    M1_GATE_IDS.glDrawScrollLiveBackdrop,
  ]) {
    assert.equal(gateOf(res, id).status, 'pass', `${id} 应通过，实际 ${gateOf(res, id).message}`);
  }
  assert.equal(res.overallPass, true);

  assert.equal(gateOf(evaluateM1Gates({ ...report, scenarios: { ...report.scenarios, battleNoBackdrop: { glDrawCallsUi: { mean: 40.1 } } } }), M1_GATE_IDS.glDrawBattleNoBackdrop).status, 'fail');
  assert.equal(gateOf(evaluateM1Gates(makePassingReport({ glDraw: { ...makePassingReport().glDraw, battleNoBackdrop: 38.5 } })), M1_GATE_IDS.glDrawBattleNoBackdrop).status, 'pass');
  assert.equal(gateOf(evaluateM1Gates(makePassingReport({ glDraw: { ...makePassingReport().glDraw, battleNoBackdrop: -1 } })), M1_GATE_IDS.glDrawBattleNoBackdrop).status, 'fail');
});

test('P2 盒门回归：携带 rectDiffCount / onlyReference / onlyAdapted > 0 时判 fail（防漏配/截断洗绿）', () => {
  for (const extra of [{ rectDiffCount: 1 }, { onlyReference: 2 }, { onlyAdapted: 1 }, { rectDiffCount: [1] }]) {
    const r = makePassingReport({
      box: { maxBoxDelta: 0.2, ...extra },
    });
    delete r.maxBoxDelta;
    const res = evaluateM1Gates(r);
    const g = gateOf(res, M1_GATE_IDS.maxBoxDelta);
    assert.equal(g.status, 'fail', JSON.stringify(extra));
    assert.equal(res.overallPass, false);
  }

  const cleanBox = makePassingReport({ box: { maxBoxDelta: 0.3, rectDiffCount: 0, onlyReference: 0, onlyAdapted: 0 } });
  delete cleanBox.maxBoxDelta;
  assert.equal(gateOf(evaluateM1Gates(cleanBox), M1_GATE_IDS.maxBoxDelta).status, 'pass');
});

test('src/perf-gate 源码 browser-safe：无 node:*、无 window/document 依赖、无 eval/new Function、纯 LF', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const srcDir = path.resolve(here, '..', '..', 'src', 'perf-gate');
  const files = fs.readdirSync(srcDir).filter((f) => f.endsWith('.mjs'));
  assert.ok(files.length >= 3);
  for (const file of files) {
    const raw = fs.readFileSync(path.join(srcDir, file), 'utf8');
    assert.ok(!raw.includes('\r'), `${file} 包含 CR 字符`);
    assert.doesNotMatch(raw, /from\s+['"]node:/);
    assert.doesNotMatch(raw, /\beval\s*\(/);
    assert.doesNotMatch(raw, /new\s+Function\b/);
    assert.doesNotMatch(raw, /\bwindow\s*\./);
    assert.doesNotMatch(raw, /\bdocument\s*\./);
  }
});
