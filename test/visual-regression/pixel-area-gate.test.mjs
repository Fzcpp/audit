import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_GATE_THRESHOLDS,
  resolveGateThresholds,
  evaluateCaseGate,
} from '../../tools/visual-regression/checks.mjs';
import { evaluateAir1PixelDiff } from '../../tools/visual-regression/air1.mjs';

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

function goodAir1Metrics(overrides = {}) {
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
    air1PixelDiff: { pass: true, reasons: [], diffRatio: 0, meanAbsDiff: 0 },
    air1FlowPass: true,
    pageErrorsAfterClick: 0,
    ...overrides,
  };
}

test('M155 ① 整页对拍：identical frames pass；大面积差异经 tol24 门判红（无掩码可藏）', () => {
  const width = 100;
  const height = 100;
  const original = solidImage(width, height, [20, 20, 20]);
  const same = solidImage(width, height, [20, 20, 20]);
  const pixel = evaluateAir1PixelDiff(original, same, DEFAULT_GATE_THRESHOLDS);
  assert.equal(pixel.pass, true, JSON.stringify(pixel.reasons));
  assert.equal(pixel.metrics.diffRatio, 0);
  assert.equal(pixel.metrics.countedPixels, width * height, '整帧计数，无掩码跳过');

  const gate = evaluateCaseGate(goodAir1Metrics({
    air1PixelDiff: { pass: pixel.pass, reasons: pixel.reasons, diffRatio: pixel.metrics.diffRatio, meanAbsDiff: pixel.metrics.meanAbsDiff },
  }));
  assert.equal(gate.pass, true, JSON.stringify(gate.reasons));
  assert.equal(gate.checks.areaPass, true);

  // 40x50 全异色块在整页对拍下无掩码可藏：diffRatio=0.2 > 0.02 必红
  const auditImg = solidImage(width, height, [20, 20, 20]);
  for (let y = 0; y < 50; y += 1) {
    for (let x = 0; x < 40; x += 1) {
      const o = (y * width + x) * 4;
      auditImg.data[o] = 240; auditImg.data[o + 1] = 10; auditImg.data[o + 2] = 10;
    }
  }
  const pixelRed = evaluateAir1PixelDiff(original, auditImg, DEFAULT_GATE_THRESHOLDS);
  assert.equal(pixelRed.pass, false);
  assert.ok(pixelRed.metrics.diffRatio > 0.02);
});

test('M155 ② comparableRatio < 1（缩帧/掩码空门）硬判 fail，硬地板 1 不可被 thresholds 放宽', () => {
  const shrunk = evaluateCaseGate(goodAir1Metrics({ comparableRatio: 0.4 }));
  assert.equal(shrunk.pass, false);
  assert.equal(shrunk.checks.areaPass, false);
  assert.ok(shrunk.reasons.some((r) => r.includes('可比像素面积占比')));

  const bypass = evaluateCaseGate(
    goodAir1Metrics({ comparableRatio: 0.3 }),
    { thresholds: { comparableAreaMinRatio: 0 } },
  );
  assert.equal(bypass.pass, false, '硬地板 1 不可被 options.thresholds 放宽');

  const missing = evaluateCaseGate(goodAir1Metrics({ comparableRatio: undefined }));
  assert.equal(missing.pass, false);
  assert.equal(missing.checks.areaPass, false);

  // resolveGateThresholds 对 comparableAreaMinRatio 只准收紧（抬高），默认恒 1
  assert.equal(DEFAULT_GATE_THRESHOLDS.comparableAreaMinRatio, 1);
  const relaxed = resolveGateThresholds({ comparableAreaMinRatio: 0.15 });
  assert.equal(relaxed.thresholds.comparableAreaMinRatio, 1);
  assert.ok(relaxed.notes.length >= 1);
  const tightened = resolveGateThresholds({ comparableAreaMinRatio: 1 });
  assert.equal(tightened.thresholds.comparableAreaMinRatio, 1);
});

test('M155 ③ 旧 paint/blob/徽标掩码助手已退役：导出缺席且整页门不读 paintRatio/blobMax', async () => {
  const gate = await import('../../tools/visual-regression/main-screen-gate.mjs');
  assert.equal(gate.buildUiPixelMaskRects, undefined);
  assert.equal(gate.buildMaskRects, undefined);
  assert.equal(gate.maskedPixelCount, undefined);
  assert.equal(gate.buildDiffMaskPng, undefined);
  // 旧 overlay 指标即使齐全也救不了 missing-adapter（无 adapterKind 时整门红）
  const legacy = evaluateCaseGate({
    recall: 1, fabricatedTexts: [], textOverlapCount: 0,
    paintRatio: 0, blobMax: 0, comparableRatio: 1, degradedSnapshot: false,
  });
  assert.equal(legacy.pass, false);
  assert.ok(legacy.reasons.some((r) => r.includes('missing-adapter')));
});
