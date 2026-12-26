import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_GATE_THRESHOLDS,
  resolveGateThresholds,
  normalizeText,
  isPureNumberText,
  isRequiredSourceText,
  computeRecall,
  findFabricatedTexts,
  countTextOverlaps,
  computeMaskedPaintDiff,
  computeMaxBlob,
  evaluateCaseGate,
  buildGateSummary,
} from '../../tools/visual-regression/checks.mjs';

// ---- 好样例夹具：文字全命中、无编造、无重叠、像素差低 -----------------------
const goodSourceTexts = [
  { text: '皇室战争', rect: [100, 60, 220, 44] },
  { text: '开始游戏', rect: [520, 640, 240, 56] },
  { text: '对战模式', rect: [100, 140, 160, 28] },
];
const goodRendered = [
  { text: '皇室战争', rect: [100, 60, 220, 44], source: 'dom' },
  { text: '开始游戏', rect: [520, 640, 240, 56], source: 'webgl' },
  { text: '对战模式', rect: [100, 140, 160, 28], source: 'dom' },
];

function solidImage(width, height, rgb) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = rgb[0];
    data[i * 4 + 1] = rgb[1];
    data[i * 4 + 2] = rgb[2];
    data[i * 4 + 3] = 255;
  }
  return { width, height, data };
}

function paintRect(image, x, y, w, h, rgb) {
  for (let yy = y; yy < y + h; yy += 1) {
    for (let xx = x; xx < x + w; xx += 1) {
      const o = (yy * image.width + xx) * 4;
      image.data[o] = rgb[0];
      image.data[o + 1] = rgb[1];
      image.data[o + 2] = rgb[2];
    }
  }
  return image;
}

test('M494 C1 好样例：recall=1、无编造、无重叠、低像素差 → pass=true', () => {
  const recall = computeRecall(goodSourceTexts, goodRendered);
  assert.equal(recall.recall, 1);
  assert.equal(recall.missingTexts.length, 0);
  const fabricated = findFabricatedTexts(
    goodRendered.filter((t) => t.source === 'webgl'),
    goodSourceTexts,
    '皇室战争 开始游戏 对战模式',
  );
  assert.equal(fabricated.length, 0);
  const overlaps = countTextOverlaps(goodRendered);
  assert.equal(overlaps.textOverlapCount, 0);

  const width = 640;
  const height = 400;
  const original = solidImage(width, height, [30, 32, 40]);
  const auditImg = solidImage(width, height, [30, 32, 40]);
  paintRect(auditImg, 20, 20, 10, 5, [90, 92, 100]); // 掩码外小差异 50px
  const paint = computeMaskedPaintDiff(original, auditImg, []);
  assert.equal(paint.paintDiffPixels, 50);
  assert.equal(paint.blobMax, 50);
  assert.ok(paint.paintRatio <= DEFAULT_GATE_THRESHOLDS.paintRatioMax);

  const evaluation = evaluateCaseGate({
    recall: recall.recall,
    fabricatedTexts: fabricated,
    textOverlapCount: overlaps.textOverlapCount,
    paintRatio: paint.paintRatio,
    blobMax: paint.blobMax,
    comparableAreaRatio: paint.comparableAreaRatio,
    degradedSnapshot: false,
    pageErrorsAfterClick: 0,
  });
  assert.equal(evaluation.pass, true, JSON.stringify(evaluation.reasons));
  assert.equal(evaluation.checks.recallPass, true);
});

test('M494 C2 重叠负例：两不同文本框交叠 60% → textOverlapCount>0 且 pass=false', () => {
  const rendered = [
    { text: '皇室战争', rect: [100, 100, 200, 40], source: 'dom' },
    { text: '开始游戏', rect: [180, 112, 200, 40], source: 'webgl' },
  ];
  // 交叠宽 120、高 28 → 3360；min 面积 8000 → ratio 0.42（构造时中心距须过 0.35*高 门）
  const overlaps = countTextOverlaps(rendered);
  assert.ok(overlaps.textOverlapCount > 0, '必须抓出重叠对');
  assert.ok(overlaps.textOverlaps[0].ratio > 0.25);
  const evaluation = evaluateCaseGate({
    recall: 1,
    fabricatedTexts: [],
    textOverlapCount: overlaps.textOverlapCount,
    paintRatio: 0.01,
    blobMax: 10,
    pageErrorsAfterClick: 0,
  });
  assert.equal(evaluation.pass, false);
  assert.ok(evaluation.reasons.some((r) => r.includes('重叠')));
});

test('M494 C2b 同文重复上报不误判：同 text 且 rect 几乎全等 → overlap=0', () => {
  const rendered = [
    { text: '皇室战争', rect: [100, 100, 200, 40], source: 'dom' },
    { text: '皇室战争', rect: [102, 100, 200, 40], source: 'webgl' },
  ];
  const overlaps = countTextOverlaps(rendered);
  assert.equal(overlaps.textOverlapCount, 0);
});

test('M494 C3 编造占位负例：WebGL 画 label/value/cost/name → fabricatedTexts 非空且 pass=false', () => {
  const fabricated = findFabricatedTexts(
    [
      { text: 'label', rect: [10, 10, 60, 20], source: 'webgl' },
      { text: 'value', rect: [10, 40, 60, 20], source: 'webgl' },
      { text: 'cost', rect: [10, 70, 60, 20], source: 'webgl' },
      { text: 'name', rect: [10, 100, 60, 20], source: 'webgl' },
      { text: '开始游戏', rect: [520, 640, 240, 56], source: 'webgl' },
      { text: '42', rect: [10, 130, 40, 20], source: 'webgl' },
    ],
    goodSourceTexts,
    '皇室战争 开始游戏 对战模式',
  );
  const texts = fabricated.map((f) => f.text);
  assert.deepEqual(new Set(texts), new Set(['label', 'value', 'cost', 'name']));
  assert.ok(!texts.includes('42'), '纯数字不入编造拦截（口径如实）');
  assert.ok(!texts.includes('开始游戏'), '源文本出现过的 WebGL 文本不算编造');

  const evaluation = evaluateCaseGate({
    recall: 1,
    fabricatedTexts: fabricated,
    textOverlapCount: 0,
    paintRatio: 0.01,
    blobMax: 10,
    pageErrorsAfterClick: 0,
  });
  assert.equal(evaluation.pass, false);
  assert.ok(evaluation.reasons.some((r) => r.includes('编造')));
});

test('M494 C3b 原版全文出现过的字符串不误判编造（innerText 兜底）', () => {
  const fabricated = findFabricatedTexts(
    [{ text: '圣水', rect: [10, 10, 80, 24], source: 'webgl' }],
    goodSourceTexts,
    '皇室战争 圣水 耗尽',
  );
  assert.equal(fabricated.length, 0);
});

test('M494 C4 缺字负例：源有「开始对战」而 Audit 缺失 → recall 低且 pass=false', () => {
  const sources = [
    { text: '皇室战争', rect: [100, 60, 220, 44] },
    { text: '开始对战', rect: [520, 640, 240, 56] },
  ];
  const rendered = [{ text: '皇室战争', rect: [100, 60, 220, 44], source: 'dom' }];
  const recall = computeRecall(sources, rendered);
  assert.equal(recall.recall, 0.5);
  assert.deepEqual(recall.missingTexts.map((m) => m.text), ['开始对战']);
  const evaluation = evaluateCaseGate({
    recall: recall.recall,
    fabricatedTexts: [],
    textOverlapCount: 0,
    paintRatio: 0.01,
    blobMax: 10,
    pageErrorsAfterClick: 0,
  });
  assert.equal(evaluation.pass, false);
  assert.ok(evaluation.reasons.some((r) => r.includes('recall')));
});

test('M494 C4b 单字符装饰符号不强求 recall（长度<2 且非中文）', () => {
  const sources = [
    { text: '皇室战争', rect: [100, 60, 220, 44] },
    { text: '★', rect: [10, 10, 20, 20] },
    { text: '：', rect: [30, 10, 16, 16] },
  ];
  const recall = computeRecall(sources, [{ text: '皇室战争', rect: [100, 60, 220, 44], source: 'dom' }]);
  assert.equal(recall.total, 1);
  assert.equal(recall.recall, 1);
  assert.equal(isRequiredSourceText({ text: '★' }), false);
  assert.equal(isRequiredSourceText({ text: '战' }), true, '单中文字符含中文 → 计入应覆盖');
});

test('M494 C5 掩码：canvas 区大面积不同不计入，掩码外差异正常计入；blobMax 连通块正确', () => {
  const width = 200;
  const height = 120;
  const canvasMask = [{ x: 0, y: 0, w: 120, h: 120 }];
  const original = solidImage(width, height, [10, 10, 10]);
  const auditImg = solidImage(width, height, [10, 10, 10]);
  // canvas 区整体变色（3D 背景动画）——应被掩码跳过
  paintRect(auditImg, 0, 0, 120, 120, [220, 220, 220]);
  // 掩码外两块：12x10=120 连通块 + 5x5=25 连通块
  paintRect(auditImg, 150, 10, 12, 10, [200, 0, 0]);
  paintRect(auditImg, 150, 60, 5, 5, [0, 200, 0]);
  const paint = computeMaskedPaintDiff(original, auditImg, canvasMask);
  assert.equal(paint.paintDiffPixels, 120 + 25);
  assert.equal(paint.blobMax, 120);
  assert.equal(paint.maskedPixels, 120 * 120);
  assert.equal(paint.comparedPixels, width * height - 120 * 120);

  // 无掩码时 canvas 差异全计入（对照证明掩码在生效）
  const unmasked = computeMaskedPaintDiff(original, auditImg, []);
  assert.ok(unmasked.paintDiffPixels > paint.paintDiffPixels);
  assert.equal(unmasked.blobMax, 120 * 120);
});

test('M494 C5b computeMaxBlob 4 邻域连通：对角不连通、L 形连通计全块', () => {
  const grid = new Uint8Array(4 * 3);
  // (0,0) 与 (1,1) 对角相邻但不连通（各自孤立）；右下 L 形 (2,2)(3,2)(3,1) 三连通
  grid[0] = 1;
  grid[1 * 4 + 1] = 1;
  grid[2 * 4 + 2] = 1;
  grid[2 * 4 + 3] = 1;
  grid[1 * 4 + 3] = 1;
  assert.equal(computeMaxBlob(grid, 4, 3), 3);
  assert.equal(computeMaxBlob(new Uint8Array(12), 4, 3), 0);
});

test('M494 C5c 尺寸不一致 fail-closed 抛错（CLI 判该 case 失败，不伪造比对结果）', () => {
  assert.throws(
    () => computeMaskedPaintDiff(solidImage(10, 10, [0, 0, 0]), solidImage(12, 10, [0, 0, 0]), []),
    /尺寸不一致/,
  );
});

test('M494 C6 阈值只准收紧：放宽请求被夹回默认并记 notes；收紧生效', () => {
  const relaxed = resolveGateThresholds({ paintRatioMax: 0.5, blobMaxPixels: 99999, recallMin: 0.1 });
  assert.equal(relaxed.thresholds.paintRatioMax, DEFAULT_GATE_THRESHOLDS.paintRatioMax);
  assert.equal(relaxed.thresholds.blobMaxPixels, DEFAULT_GATE_THRESHOLDS.blobMaxPixels);
  assert.equal(relaxed.thresholds.recallMin, DEFAULT_GATE_THRESHOLDS.recallMin);
  assert.ok(relaxed.notes.length >= 3);

  const tightened = resolveGateThresholds({ paintRatioMax: 0.02, blobMaxPixels: 500, recallMin: 1 });
  assert.equal(tightened.thresholds.paintRatioMax, 0.02);
  assert.equal(tightened.thresholds.blobMaxPixels, 500);
  assert.equal(tightened.thresholds.recallMin, 1);
  assert.equal(tightened.notes.length, 0);

  // 收紧后的阈值真的让中段指标判 fail（方向正确：更严）
  const mid = { recall: 0.99, fabricatedTexts: [], textOverlapCount: 0, paintRatio: 0.05, blobMax: 1000, comparableAreaRatio: 1 };
  assert.equal(evaluateCaseGate(mid).pass, true);
  assert.equal(evaluateCaseGate(mid, { thresholds: tightened.thresholds }).pass, false);
});

test('M494 C6b 非法阈值覆盖 fail-closed 回退默认（不静默放宽）', () => {
  const r = resolveGateThresholds({ paintRatioMax: '松', blobMaxPixels: -1, recallMin: NaN });
  assert.equal(r.thresholds.paintRatioMax, DEFAULT_GATE_THRESHOLDS.paintRatioMax);
  assert.equal(r.thresholds.blobMaxPixels, DEFAULT_GATE_THRESHOLDS.blobMaxPixels);
  assert.equal(r.thresholds.recallMin, DEFAULT_GATE_THRESHOLDS.recallMin);
  assert.ok(r.notes.length >= 3);
});

test('M494 C7 degradedSnapshot 默认判 fail 并标 unverified；显式允许时文本检查放行但像素仍严', () => {
  const metrics = {
    recall: 1,
    fabricatedTexts: [],
    textOverlapCount: 0,
    paintRatio: 0.01,
    blobMax: 10,
    comparableAreaRatio: 1,
    degradedSnapshot: true,
  };
  const strict = evaluateCaseGate(metrics);
  assert.equal(strict.pass, false);
  assert.ok(strict.unverified.length > 0);
  assert.equal(strict.checks.recallPass, false);

  const allowed = evaluateCaseGate(metrics, { allowDegradedSnapshot: true });
  assert.equal(allowed.pass, true);
  assert.equal(allowed.unverified.length, 0);

  const allowedBadPaint = evaluateCaseGate({ ...metrics, paintRatio: 0.5 }, { allowDegradedSnapshot: true });
  assert.equal(allowedBadPaint.pass, false, '降级放行不放宽像素硬门');
});

test('M494 C7b bootError 直接判 fail；指标缺失 fail-closed 不抛错', () => {
  const boot = evaluateCaseGate({
    recall: 1, fabricatedTexts: [], textOverlapCount: 0, paintRatio: 0, blobMax: 0,
    bootError: '__auditAdapter.ready 超时',
  });
  assert.equal(boot.pass, false);
  assert.ok(boot.reasons.some((r) => r.includes('boot')));

  for (const bad of [null, {}, { recall: NaN }, { recall: 1 }]) {
    const r = evaluateCaseGate(bad);
    assert.equal(r.pass, false, `metrics=${JSON.stringify(bad)} 须 fail-closed`);
  }
});

test('M494 C8 buildGateSummary：全过 pass=true；含降级默认不 pass；显式允许降级可 pass', () => {
  const good = [{ pass: true, metrics: {} }, { pass: true, metrics: {} }];
  assert.deepEqual(buildGateSummary(good), {
    totalCases: 2, passedCases: 2, failedCases: 0, degradedCases: 0, pass: true,
  });
  const withDegraded = [{ pass: true, metrics: { degradedSnapshot: true } }];
  assert.equal(buildGateSummary(withDegraded).pass, false);
  assert.equal(buildGateSummary(withDegraded, { allowDegradedSnapshot: true }).pass, true);
  assert.equal(buildGateSummary([]).pass, false, '空 cases 不冒充通过');
  assert.equal(buildGateSummary([{ pass: false, metrics: {} }]).pass, false);
});

test('M494 C9 纯数字与规范化口径（编造拦截的前置判定）', () => {
  assert.equal(isPureNumberText('42'), true);
  assert.equal(isPureNumberText('1,024'), true);
  assert.equal(isPureNumberText('99.5%'), true);
  assert.equal(isPureNumberText('label'), false);
  assert.equal(isPureNumberText('3 星'), false, '含非数字字符不算纯数字');
  assert.equal(normalizeText('  开始\n 游戏 '), '开始 游戏');
  assert.equal(normalizeText('   '), null);
  assert.equal(normalizeText(42), null);
});

test('M494 C10 recall 几何口径：文字一致但位置远离不算命中（防错位假绿）', () => {
  const sources = [{ text: '开始游戏', rect: [520, 640, 240, 56] }];
  const rendered = [{ text: '开始游戏', rect: [10, 10, 240, 56], source: 'dom' }];
  const recall = computeRecall(sources, rendered);
  assert.equal(recall.recall, 0);
  assert.equal(recall.missingTexts.length, 1);

  // 中心点落入即命中（IoU 低但中心在框内）
  const near = [{ text: '开始游戏', rect: [600, 650, 240, 56], source: 'dom' }];
  assert.equal(computeRecall(sources, near).recall, 1);
});
