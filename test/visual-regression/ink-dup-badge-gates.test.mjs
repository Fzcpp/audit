import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DEFAULT_GATE_THRESHOLDS,
  evaluateCaseGate,
  countDuplicateRenderedTexts,
} from '../../tools/visual-regression/checks.mjs';

function goodMetrics(overrides = {}) {
  return {
    adapterKind: 'air1',
    bootPrecheckPass: true,
    auditPageErrors: [],
    recall: 1,
    fabricatedTexts: [],
    textOverlapCount: 0,
    duplicateRenderedCount: 0,
    comparableRatio: 1,
    degradedSnapshot: false,
    emptyRenderedText: false,
    air1PixelDiff: { pass: true, reasons: [], diffRatio: 0.001, meanAbsDiff: 0.5 },
    air1FlowPass: true,
    pageErrorsAfterClick: 0,
    ...overrides,
  };
}

test('M492 CP2-06 countDuplicateRenderedTexts：同字同 rect 双 source（中心距 0 被旧重叠豁免）计 1', () => {
  const r = { duplicateCount: 0 };
  void r;
  const res = countDuplicateRenderedTexts([
    { text: '新手指南', rect: [100, 100, 120, 20], source: 'webgl' },
    { text: '新手指南', rect: [100, 100, 120, 20], source: 'dom' },
  ]);
  assert.equal(res.duplicateCount, 1);
  assert.deepEqual(res.samples, ['新手指南']);
});

test('M492 CP2-07 countDuplicateRenderedTexts：不同字相邻/同矩形不计，长度<2 或单字符不计', () => {
  const r = countDuplicateRenderedTexts([
    { text: '开始游戏', rect: [10, 10, 100, 30] },
    { text: '退出游戏', rect: [10, 10, 100, 30] },
    { text: 'A', rect: [200, 10, 30, 30] },
    { text: 'A', rect: [200, 10, 30, 30] },
  ]);
  assert.equal(r.duplicateCount, 0);
});

test('M492 CP2-08 countDuplicateRenderedTexts：擦边重叠比 <0.8 不计，>=0.8 计', () => {
  const a = { text: '开始闯关', rect: [0, 0, 100, 20] };
  assert.equal(countDuplicateRenderedTexts([a, { ...a, rect: [25, 0, 100, 20] }]).duplicateCount, 0);
  assert.equal(countDuplicateRenderedTexts([a, { ...a, rect: [20, 0, 100, 20] }]).duplicateCount, 1);
});

test('M492 CP2-09 countDuplicateRenderedTexts：一方 occluded:true 跳过、规范化空白后相等也计', () => {
  const a = { text: '开始  闯关', rect: [0, 0, 100, 20] };
  const b = { text: '开始 闯关', rect: [0, 0, 100, 20], occluded: true };
  assert.equal(countDuplicateRenderedTexts([a, b]).duplicateCount, 0);
  b.occluded = false;
  assert.equal(countDuplicateRenderedTexts([a, b]).duplicateCount, 1);
  assert.equal(countDuplicateRenderedTexts(null).duplicateCount, 0);
});

test('M492 CP2-10 evaluateCaseGate：旧调用方未传 3 个新字段时三个新检查默认 true 且 pass 不变', () => {
  const th = { ...DEFAULT_GATE_THRESHOLDS };
  assert.equal(th.recallMin, 0.98);
  assert.equal(th.air1DiffRatioMax, 0.02);
  assert.equal(th.comparableAreaMinRatio, 1);
  const ev = evaluateCaseGate(goodMetrics());
  assert.equal(ev.pass, true);
  assert.equal(ev.checks.duplicateTextPass, true);
  assert.equal(ev.checks.air1BootPass, true);
  assert.equal(ev.checks.air1PixelPass, true);
});

test('M155 CP2-11 文字墨迹丢失（纯色块盖字）改由整页 tol24 像素门抓获；旧 flatText 助手已退役', async () => {
  const gate = await import('../../tools/visual-regression/checks.mjs');
  assert.equal(gate.findFlatTextRegions, undefined, 'findFlatTextRegions 已删除（overlay UI 截图口径退役）');
  const ev = evaluateCaseGate(goodMetrics({
    air1PixelDiff: { pass: false, reasons: ['AIR1 tol24 diffRatio 0.5 > 0.02'], diffRatio: 0.5, meanAbsDiff: 40 },
  }));
  assert.equal(ev.checks.air1PixelPass, false);
  assert.equal(ev.pass, false);
  assert.ok(ev.reasons.some((r) => r.includes('diffRatio')));
  assert.equal(evaluateCaseGate(goodMetrics({ flatTextCount: 1 })).pass, true, '旧 flatTextCount 字段被忽略，不再参与判定');
});

test('M492 CP2-13 evaluateCaseGate：duplicateRenderedCount>0 → duplicateTextPass=false 且整体 fail', () => {
  const ev = evaluateCaseGate(goodMetrics({ duplicateRenderedCount: 19, duplicateRenderedSamples: ['新手指南'] }));
  assert.equal(ev.checks.duplicateTextPass, false);
  assert.equal(ev.pass, false);
  assert.ok(ev.reasons.some((s) => s.includes('重复渲染')));
  assert.equal(evaluateCaseGate(goodMetrics({ duplicateRenderedCount: 0 })).pass, true);
});

test('M155 CP2-14 浮标点击门已退役：badge 助手删除、无 adapterKind 时 missing-adapter 红', async () => {
  const gate = await import('../../tools/visual-regression/main-screen-gate.mjs');
  assert.equal(gate.collectAuditBadgeClickableInPage, undefined);
  assert.equal(gate.collectAuditBadgeRectInPage, undefined);
  const bad = evaluateCaseGate(goodMetrics({ adapterKind: 'overlay' }));
  assert.equal(bad.pass, false);
  assert.ok(bad.reasons.some((r) => r.includes('missing-adapter')));
  assert.equal(evaluateCaseGate(goodMetrics({ badgeClickable: false })).pass, true, '旧 badgeClickable 字段被忽略');
});

test('M155 CP2-15 AIR1 硬门（recall/area<1/overlap/fabricated/pixel/flow）依然原样拦截', () => {
  assert.equal(evaluateCaseGate(goodMetrics({ recall: 0.9 })).checks.recallPass, false);
  assert.equal(evaluateCaseGate(goodMetrics({ comparableRatio: 0.2 })).checks.areaPass, false);
  assert.equal(evaluateCaseGate(goodMetrics({ textOverlapCount: 1 })).checks.overlapPass, false);
  assert.equal(evaluateCaseGate(goodMetrics({ fabricatedTexts: [{ text: 'label' }] })).checks.fabricatedPass, false);
  assert.equal(evaluateCaseGate(goodMetrics({
    air1PixelDiff: { pass: false, reasons: ['AIR1 tol24 diffRatio 0.5 > 0.02'], diffRatio: 0.5, meanAbsDiff: 9 },
  })).checks.air1PixelPass, false);
  assert.equal(evaluateCaseGate(goodMetrics({ air1FlowPass: null })).checks.air1FlowPass, null);
  assert.equal(evaluateCaseGate(goodMetrics({ air1FlowPass: null })).pass, false);
});
