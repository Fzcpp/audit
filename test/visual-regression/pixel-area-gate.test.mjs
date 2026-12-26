import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_GATE_THRESHOLDS,
  MIN_COMPARABLE_AREA_RATIO,
  resolveGateThresholds,
  computeMaskedPaintDiff,
  evaluateCaseGate,
} from '../../tools/visual-regression/checks.mjs';
import { buildUiPixelMaskRects } from '../../tools/visual-regression/main-screen-gate.mjs';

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

const goodTextMetrics = () => ({
  recall: 1,
  fabricatedTexts: [],
  textOverlapCount: 0,
  degradedSnapshot: false,
  pageErrorsAfterClick: 0,
});

test('M500 ① 差异只在被遮区域：paintDiffPixels=0，面积字段按真实 mask 计算', () => {
  const width = 100;
  const height = 100;
  const original = solidImage(width, height, [20, 20, 20]);
  const auditImg = solidImage(width, height, [20, 20, 20]);
  // 左上 40x50 = 2000px 完全不同，但全部落在掩码内
  paintRect(auditImg, 0, 0, 40, 50, [240, 10, 10]);
  const mask = [{ x: 0, y: 0, w: 40, h: 50 }];
  const paint = computeMaskedPaintDiff(original, auditImg, mask);
  assert.equal(paint.paintDiffPixels, 0);
  assert.equal(paint.paintRatio, 0);
  assert.equal(paint.blobMax, 0);
  assert.equal(paint.totalPixels, 10000);
  assert.equal(paint.maskedPixels, 2000);
  assert.equal(paint.comparablePixels, 8000);
  assert.equal(paint.comparableRatio, 0.8);
  assert.equal(paint.comparableAreaRatio, 0.8);

  const gate = evaluateCaseGate({
    ...goodTextMetrics(),
    paintRatio: paint.paintRatio,
    blobMax: paint.blobMax,
    comparableRatio: paint.comparableRatio,
  });
  assert.equal(gate.pass, true, JSON.stringify(gate.reasons));
  assert.equal(gate.checks.areaPass, true);
});

test('M500 ② 全屏或大面积掩码（comparableRatio < 0.5）不再空门假绿：evaluateCaseGate 硬判 fail', () => {
  const width = 200;
  const height = 100;
  const original = solidImage(width, height, [10, 10, 10]);
  const auditImg = solidImage(width, height, [250, 250, 250]);
  // 全屏掩码：差异再大 paintRatio 也是 0
  const full = computeMaskedPaintDiff(original, auditImg, [{ x: 0, y: 0, w: width, h: height }]);
  assert.equal(full.paintDiffPixels, 0);
  assert.equal(full.paintRatio, 0);
  assert.equal(full.comparableRatio, 0);
  const fullGate = evaluateCaseGate({
    ...goodTextMetrics(),
    paintRatio: full.paintRatio,
    blobMax: full.blobMax,
    comparableRatio: full.comparableRatio,
  });
  assert.equal(fullGate.pass, false, '全屏掩码可比面积 0 必须 fail');
  assert.equal(fullGate.checks.areaPass, false);
  assert.equal(fullGate.checks.paintPass, true, 'paintRatio 本身确实为 0，但面积硬门拦截');
  assert.ok(fullGate.reasons.some((r) => r.includes('可比像素面积占比 < 0.5')));

  // 60% 被遮（只剩 40% 可比）：同样 fail
  const sixty = computeMaskedPaintDiff(original, auditImg, [{ x: 0, y: 0, w: 120, h: height }]);
  assert.equal(sixty.comparableRatio, 0.4);
  const sixtyGate = evaluateCaseGate({
    ...goodTextMetrics(),
    paintRatio: sixty.paintRatio,
    blobMax: sixty.blobMax,
    comparableAreaRatio: sixty.comparableAreaRatio,
  });
  assert.equal(sixtyGate.pass, false);

  // 即使调用方显式传宽松 thresholds.comparableAreaMinRatio=0 也不能把硬地板压到 0.5 以下
  const bypass = evaluateCaseGate({
    ...goodTextMetrics(),
    paintRatio: 0,
    blobMax: 0,
    comparableRatio: 0.3,
  }, { thresholds: { comparableAreaMinRatio: 0 } });
  assert.equal(bypass.pass, false, '硬地板 0.5 不可被 options.thresholds 放宽');

  // 缺失面积指标 fail-closed
  const missing = evaluateCaseGate({
    ...goodTextMetrics(),
    paintRatio: 0,
    blobMax: 0,
  });
  assert.equal(missing.pass, false);
  assert.equal(missing.checks.areaPass, false);

  // 恰好 0.5 边界通过
  const half = evaluateCaseGate({
    ...goodTextMetrics(),
    paintRatio: 0,
    blobMax: 0,
    comparableRatio: MIN_COMPARABLE_AREA_RATIO,
  });
  assert.equal(half.pass, true, JSON.stringify(half.reasons));

  // comparableAreaMinRatio 在 resolveGateThresholds 里只准收紧（调高），不可调低放宽
  assert.equal(MIN_COMPARABLE_AREA_RATIO, 0.5);
  assert.equal(DEFAULT_GATE_THRESHOLDS.comparableAreaMinRatio, 0.5);
  const relaxed = resolveGateThresholds({ comparableAreaMinRatio: 0.15 });
  assert.equal(relaxed.thresholds.comparableAreaMinRatio, 0.5);
  assert.ok(relaxed.notes.length >= 1);
  const tightened = resolveGateThresholds({ comparableAreaMinRatio: 0.8 });
  assert.equal(tightened.thresholds.comparableAreaMinRatio, 0.8);
});

test('M500 ③ 未遮区域颜色不同：paintRatio 真实 > 0，超阈值时 fail', () => {
  const width = 100;
  const height = 100;
  const original = solidImage(width, height, [30, 30, 30]);
  const auditImg = solidImage(width, height, [30, 30, 30]);
  // 未被遮区域改 20%（2000px）→ paintRatio = 0.2 > 0.08，blobMax = 2000 <= 2500（单由 paintRatio 拦截）
  paintRect(auditImg, 10, 10, 50, 40, [230, 30, 30]);
  assert.deepEqual(buildUiPixelMaskRects({ x: 90, y: 90, w: 20, h: 20 }, width, height, 0), [{ x: 90, y: 90, w: 10, h: 10 }], 'pad=0 徽标掩码裁剪到视口内');
  const badgeMask = buildUiPixelMaskRects({ x: 90, y: 90, w: 20, h: 20 }, width, height);
  assert.deepEqual(badgeMask, [{ x: 66, y: 66, w: 34, h: 34 }], '默认 24px 阴影外扩并裁剪到视口内');
  const paint = computeMaskedPaintDiff(original, auditImg, badgeMask);
  assert.ok(paint.paintRatio > 0, '未遮区域差异必须反映到 paintRatio');
  assert.ok(paint.paintRatio > DEFAULT_GATE_THRESHOLDS.paintRatioMax);
  assert.equal(paint.paintDiffPixels, 2000);
  assert.equal(paint.comparableRatio, (10000 - 34 * 34) / 10000);

  const gate = evaluateCaseGate({
    ...goodTextMetrics(),
    paintRatio: paint.paintRatio,
    blobMax: paint.blobMax,
    comparableRatio: paint.comparableRatio,
  });
  assert.equal(gate.pass, false);
  assert.equal(gate.checks.paintPass, false);
  assert.equal(gate.checks.areaPass, true);
  assert.ok(gate.reasons.some((r) => r.includes('paintRatio')));

  // 无徽标时不产生兜底大掩码（仅遮真实存在的浮标）
  assert.deepEqual(buildUiPixelMaskRects(null, width, height), []);
  assert.deepEqual(buildUiPixelMaskRects({ x: 0, y: 0, w: 0, h: 0 }, width, height), []);
});
