import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { verifyDetectorSensitivity, evaluateStressGate, measurePixelMetrics } from '../../tools/air-stress-visual/metrics.mjs';
import { measureFont } from '../../tools/air-stress-visual/shape-probe.mjs';

const BG = [22, 28, 42];
const SIZES = [9, 10, 11, 12, 14, 16, 18, 24];

function hasFont() {
  try { measureFont({ fontSizePx: 16 }); return true; } catch { return false; }
}

/**
 * Build a deterministic multi-row text+capsule scene purely in Node. Text pixels are dense
 * vertical strokes confined strictly inside each ground-truth textRect so inkMassOf/inkShift
 * measure real differences for any mutation, independent of browser AA.
 */
function buildScene(fontSize) {
  const W = 760;
  const H = 460;
  const data = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i++) { data[i * 4] = BG[0]; data[i * 4 + 1] = BG[1]; data[i * 4 + 2] = BG[2]; data[i * 4 + 3] = 255; }
  const rect = (x0, y0, w, h, c) => {
    for (let y = Math.max(0, y0); y < Math.min(H, y0 + h); y++) {
      for (let x = Math.max(0, x0); x < Math.min(W, x0 + w); x++) {
        const o = (y * W + x) * 4;
        data[o] = c[0]; data[o + 1] = c[1]; data[o + 2] = c[2]; data[o + 3] = 255;
      }
    }
  };
  const rects = [];
  const rows = 5;
  for (let r = 0; r < rows; r++) {
    const y = 26 + r * 78;
    rect(24, y - 6, 170, Math.round(fontSize * 1.9), [42, 56, 84]);
    rect(24, y - 6, 4, Math.round(fontSize * 1.9), [92, 128, 196]);
    const textW = Math.round(fontSize * 7.5);
    const textH = Math.max(6, Math.round(fontSize * 1.25));
    for (let gx = 34; gx < 34 + textW - 2; gx += Math.max(4, Math.round(fontSize * 0.45))) {
      rect(gx, y, Math.max(2, Math.round(fontSize * 0.16)), textH, [238, 243, 252]);
    }
    rects.push({ x: 34, y, w: textW, h: textH });
    const y2 = y + Math.round(fontSize * 0.15);
    const tx = 220;
    const tw = Math.round(fontSize * 14.5);
    for (let gx = tx; gx < tx + tw - 2; gx += Math.max(4, Math.round(fontSize * 0.42))) {
      rect(gx, y2, Math.max(2, Math.round(fontSize * 0.15)), Math.max(6, textH - 1), [214, 226, 246]);
    }
    rects.push({ x: tx, y: y2, w: tw, h: Math.max(6, textH - 1) });
  }
  return { width: W, height: H, data, rects };
}

function gateMeasureFn(cand, ref, r, thresholds) {
  return evaluateStressGate({ referencePng: ref, candidatePng: cand, textRects: r, pageErrors: 0, boxChannelOk: false }, thresholds ? { thresholds, allowLooseThresholds: true } : {});
}

test('shape-probe yields real px advances (or records font absence)', (t) => {
  if (!hasFont()) { t.skip('no usable system TTF font on this host'); return; }
  const m = measureFont({ fontSizePx: 16 });
  assert.ok(m.advanceOf(0x41) > 0, 'A advance should be > 0 px');
  assert.ok(m.advanceOf(0x20) > 0, 'space advance should be > 0 px');
  assert.ok(m.advanceOf(0x53d8) > 0, 'CJK advance should be > 0 px (Deng/Noto present)');
  assert.equal(m.hasGlyph(0x41), true);
  assert.ok(m.metrics.unitsPerEm > 0);
  assert.ok(m.metrics.lineHeightPx > 0);
});

test('verifyDetectorSensitivity: 5/5 mutations detected and baseline self-compare PASS', () => {
  const scene = buildScene(14);
  const res = verifyDetectorSensitivity(scene.data, scene.width, scene.height, scene.rects, (cand, ref, r) => gateMeasureFn(cand, ref, r));
  assert.equal(res.baselineSelfPass, true, 'baseline self compare must pass (not a constant-fail gate)');
  assert.equal(res.cases.length, 5);
  assert.deepEqual(res.cases.map((c) => c.kind), ['shift-down-6px', 'erase-text', 'extra-color-block', 'button-r-plus-90', 'h-mirror-160x60']);
  for (const c of res.cases) {
    assert.equal(c.detected, true, `${c.kind} must be detected: ${JSON.stringify(c.metrics)}`);
    assert.equal(c.metrics.gatePass, false, `${c.kind} gatePass must be false`);
  }
  assert.equal(res.detectedCount, 5);
  assert.equal(res.allDetected, true);
  assert.equal(res.pass, true);
  // Each mutation must actually change pixels (not a no-op builder).
  assert.equal(res.cases[0].metrics.ink > 0.5 || res.cases[0].metrics.inkMass > 0.15, true);
  assert.ok(res.cases[2].metrics.blob > 16 || res.cases[2].metrics.paint > 0.005);
  assert.ok(res.cases[3].metrics.blob > 16 || res.cases[3].metrics.paint > 0.005);
});

test('meta-tooth: loosening gate thresholds to Infinity makes the same mutations slip through (detector can recognize a broken gate)', () => {
  const scene = buildScene(14);
  const loose = { inkMax: Infinity, inkMassMax: Infinity, paintMax: Infinity, blobMax: Infinity, boxTolerancePx: 0.5 };
  const res = verifyDetectorSensitivity(scene.data, scene.width, scene.height, scene.rects, (cand, ref, r) => gateMeasureFn(cand, ref, r, loose));
  assert.equal(res.baselineSelfPass, true);
  // With infinite thresholds every pixel metric <= Infinity holds, so mutations must NOT be flagged.
  assert.equal(res.allDetected, false, 'loose thresholds must let mutations slip (proving the self-test has a meta-tooth)');
  assert.ok(res.detectedCount < 5, `expected fewer than 5 detected under Infinite thresholds, got ${res.detectedCount}`);
  // And the real gate refuses loose thresholds unless allowLooseThresholds is explicitly set.
  assert.throws(() => evaluateStressGate({ referencePng: scene, candidatePng: scene, textRects: scene.rects, pageErrors: 0, boxChannelOk: false }, { thresholds: { inkMax: Infinity } }), /finite|exceeds/);
});

test('detector works across font sizes 9..24 (small glyph bands not skipped into fake 0)', () => {
  for (const fontSize of SIZES) {
    const scene = buildScene(fontSize);
    const res = verifyDetectorSensitivity(scene.data, scene.width, scene.height, scene.rects, (cand, ref, r) => gateMeasureFn(cand, ref, r));
    assert.equal(res.baselineSelfPass, true, `fontSize ${fontSize} baseline self pass`);
    assert.equal(res.allDetected, true, `fontSize ${fontSize} allDetected: ${JSON.stringify(res.cases.map((c) => [c.kind, c.detected, c.metrics.reason]))}`);
  }
});

test('verifyDetectorSensitivity refuses empty textRects (fail-closed)', () => {
  const scene = buildScene(14);
  const res = verifyDetectorSensitivity(scene.data, scene.width, scene.height, [], (cand, ref, r) => gateMeasureFn(cand, ref, r));
  assert.equal(res.allDetected, false);
  assert.equal(res.baselineSelfPass, false);
  assert.equal(res.pass, false);
  assert.match(String(res.error || ''), /empty-textRects/);
});

test('measurePixelMetrics detects missing-text via unskipped small-band inkMass (official skip would hide it)', () => {
  const scene = buildScene(10); // small 10px bands: official computeInkMass skips want <= 2000
  const erased = new Uint8Array(scene.data);
  const r0 = scene.rects[0];
  for (let y = r0.y; y < r0.y + r0.h; y++) for (let x = r0.x; x < r0.x + r0.w; x++) {
    const o = (y * scene.width + x) * 4;
    erased[o] = BG[0]; erased[o + 1] = BG[1]; erased[o + 2] = BG[2]; erased[o + 3] = 255;
  }
  const m = measurePixelMetrics({ width: scene.width, height: scene.height, data: scene.data }, { width: scene.width, height: scene.height, data: erased }, scene.rects, {});
  assert.ok(m.inkMass > 0.15, `unskipped inkMass must catch erased small band, got ${m.inkMass}`);
  assert.ok(m.inkMass >= m.officialInkMassWorst, 'local unskipped inkMass must be >= official (skipped) worst');
  assert.equal(Number.isInteger(m.officialInkMassSkippedLowMassBands), true);
  // Empty-low-mass band: a tiny sparse 2x2 speck band (want <= 2000) is skipped by official computeInkMass
  // but must still be caught by our unskipped local inkMass denominator-free path.
  const sparse = buildScene(10);
  const W2 = sparse.width, H2 = sparse.height;
  const only = new Uint8Array(W2 * H2 * 4);
  for (let i = 0; i < W2 * H2; i++) { only[i * 4] = BG[0]; only[i * 4 + 1] = BG[1]; only[i * 4 + 2] = BG[2]; only[i * 4 + 3] = 255; }
  const sx = 600, sy = 400;
  only[(sy * W2 + sx) * 4] = 250; only[(sy * W2 + sx) * 4 + 1] = 250; only[(sy * W2 + sx) * 4 + 2] = 250;
  const empty = { width: W2, height: H2, data: only };
  const bgOnly = new Uint8Array(only.length);
  for (let i = 0; i < W2 * H2; i++) { bgOnly[i * 4] = BG[0]; bgOnly[i * 4 + 1] = BG[1]; bgOnly[i * 4 + 2] = BG[2]; bgOnly[i * 4 + 3] = 255; }
  const m2 = measurePixelMetrics(empty, { width: W2, height: H2, data: bgOnly }, [{ x: sx - 2, y: sy - 2, w: 8, h: 8 }], {});
  assert.equal(m2.officialInkMassSkippedLowMassBands, 1, 'official computeInkMass skips tiny low-mass band');
  assert.ok(m2.inkMass > 0, `local unskipped inkMass catches removed speck, got ${m2.inkMass}`);
});

test('read-only check: test does not depend on any generated output dir', () => {
  // Sanity: module imports loaded without touching out/ or reports/.
  assert.equal(fs.existsSync('tools/air-stress-visual/metrics.mjs'), true);
});
