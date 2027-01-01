import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAIN_FRAGMENT_SHADER,
  SHADOW_GL_NODES,
  SHADOW_GL12_X,
  SHADOW_GL12_W,
  erfcApprox,
  gaussianTail,
  roundedBoxGaussianCoveragePx,
} from '../../src/air-render/shaders.mjs';

function extractFunctionSource(shader, signature) {
  const start = shader.indexOf(signature);
  assert.notEqual(start, -1, `shader contains ${signature}`);
  let depth = 0;
  let opened = false;
  for (let i = start; i < shader.length; i += 1) {
    const ch = shader[i];
    if (ch === '{') {
      depth += 1;
      opened = true;
    } else if (ch === '}') {
      depth -= 1;
      if (opened && depth === 0) return shader.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced braces in ${signature}`);
}

// Independent 12-point Gauss-Legendre reference matching the GLSL loop body and
// its non-constant uniform bound fallback.
function referenceShadowCoverage(px, py, hw, hh, rx, ry, sigma, uShadowNodeCount) {
  const bx = Math.max(hw, 0);
  const by = Math.max(hh, 0);
  if (sigma <= 0.05) {
    return roundedBoxGaussianCoveragePx(px, py, bx, by, rx, ry, sigma);
  }
  const lo = Math.max(-by, py - 4 * sigma);
  const hi = Math.min(by, py + 4 * sigma);
  if (hi <= lo) return 0;
  const mid = 0.5 * (lo + hi);
  const halfSpan = 0.5 * (hi - lo);
  const pdfScale = 0.3989422804014327 / sigma;
  let shadowCount = uShadowNodeCount;
  if (shadowCount < 1 || shadowCount > SHADOW_GL_NODES) {
    shadowCount = SHADOW_GL_NODES;
  }
  let sum = 0;
  for (let i = 0; i < shadowCount; i += 1) {
    const y = mid + halfSpan * SHADOW_GL12_X[i];
    const [left, right] = roundedBoxSliceReference(y, bx, by, rx, ry);
    if (right > left) {
      const gtL = 0.5 * erfcApprox((left - px) / (sigma * 1.41421356237));
      const gtR = 0.5 * erfcApprox((right - px) / (sigma * 1.41421356237));
      const sliceCov = gtL - gtR;
      const dy = py - y;
      sum += SHADOW_GL12_W[i] * Math.exp(-0.5 * dy * dy / (sigma * sigma)) * sliceCov;
    }
  }
  return Math.min(1, Math.max(0, sum * halfSpan * pdfScale));
}

function roundedBoxSliceReference(y, bx, by, rx, ry) {
  let left = -bx;
  let right = bx;
  if (rx[0] > 0 && ry[0] > 0 && y < -by + ry[0]) {
    const t = (y + by - ry[0]) / ry[0];
    left = -bx + rx[0] * (1 - Math.sqrt(Math.max(1 - t * t, 0)));
  } else if (rx[3] > 0 && ry[3] > 0 && y > by - ry[3]) {
    const t = (y - by + ry[3]) / ry[3];
    left = -bx + rx[3] * (1 - Math.sqrt(Math.max(1 - t * t, 0)));
  }
  if (rx[1] > 0 && ry[1] > 0 && y < -by + ry[1]) {
    const t = (y + by - ry[1]) / ry[1];
    right = bx - rx[1] * (1 - Math.sqrt(Math.max(1 - t * t, 0)));
  } else if (rx[2] > 0 && ry[2] > 0 && y > by - ry[2]) {
    const t = (y - by + ry[2]) / ry[2];
    right = bx - rx[2] * (1 - Math.sqrt(Math.max(1 - t * t, 0)));
  }
  return [left, right];
}

test('M829 shadow loop uses non-constant uniform bound uShadowNodeCount with 12-node fallback and unchanged body math', () => {
  assert.equal(SHADOW_GL_NODES, 12);
  const decl = 'uniform int uShadowNodeCount;';
  assert.equal(MAIN_FRAGMENT_SHADER.split(decl).length - 1, 1, 'uShadowNodeCount declared exactly once');

  const fn = extractFunctionSource(MAIN_FRAGMENT_SHADER, 'float roundedBoxGaussianCoverage(');
  assert.ok(!fn.includes('for (int i = 0; i < SHADOW_GL_NODES; i++) {'), 'loop is no longer bounded by const SHADOW_GL_NODES');
  assert.ok(fn.includes('int shadowCount = uShadowNodeCount;'), 'reads runtime uniform into local loop bound');
  assert.ok(fn.includes('shadowCount < 1 || shadowCount > SHADOW_GL_NODES'), 'out-of-range guard present');
  assert.ok(fn.includes('shadowCount = SHADOW_GL_NODES;'), 'fallback to SHADOW_GL_NODES = 12 present');
  assert.ok(fn.includes('for (int i = 0; i < shadowCount; i++) {'), 'loop bounded by non-constant shadowCount');

  const boundIdx = fn.indexOf('int shadowCount = uShadowNodeCount;');
  const loopIdx = fn.indexOf('for (int i = 0; i < shadowCount; i++) {');
  assert.ok(boundIdx !== -1 && boundIdx < loopIdx, 'shadowCount is declared before the loop header');
  const bodyStart = loopIdx + 'for (int i = 0; i < shadowCount; i++) {'.length;
  const body = fn.slice(bodyStart);
  assert.ok(body.includes('SHADOW_GL_X[i]'), 'loop body keeps SHADOW_GL_X[i]');
  assert.ok(body.includes('SHADOW_GL_W[i]'), 'loop body keeps SHADOW_GL_W[i]');
  assert.ok(body.includes('roundedBoxSliceBounds(y, halfSize, radiiX, radiiY)'), 'slice bounds call unchanged');
  assert.ok(body.includes('float sliceCov = gaussianTail(span.x - p.x, sigma) - gaussianTail(span.y - p.x, sigma);'));
  assert.ok(body.includes('sum += SHADOW_GL_W[i] * exp(-0.5 * dy * dy / (sigma * sigma)) * sliceCov;'));

  // Brace/paren balance across the whole fragment shader.
  let braces = 0;
  let parens = 0;
  for (const line of MAIN_FRAGMENT_SHADER.split('\n')) {
    const clean = line.replace(/\/\/.*$/, '');
    for (const ch of clean) {
      if (ch === '{') braces += 1;
      else if (ch === '}') braces -= 1;
      else if (ch === '(') parens += 1;
      else if (ch === ')') parens -= 1;
      assert.ok(braces >= 0 && parens >= 0, 'nesting never goes negative');
    }
  }
  assert.equal(braces, 0);
  assert.equal(parens, 0);
});

test('M829 shadow loop default (unset uniform = 0) and uShadowNodeCount = 12 produce identical 12-node results to CPU reference', () => {
  const cases = [
    { hw: 3.5, hh: 3.5, rx: [0, 0, 0, 0], ry: [0, 0, 0, 0], sigma: 4.2 },
    { hw: 100, hh: 30, rx: [12, 14, 16, 10], ry: [8, 10, 12, 9], sigma: 6.5 },
    { hw: 440, hh: 183.5, rx: [28, 28, 28, 28], ry: [28, 28, 28, 28], sigma: 22 },
    { hw: 40, hh: 25, rx: [24, 5, 18, 0], ry: [12, 20, 10, 0], sigma: 0.5 },
  ];
  const uniforms = [0, 12, -5, 99]; // 0 = default unset uniform -> fallback 12; 12 = explicit; others -> fallback 12
  for (const c of cases) {
    for (let xi = -4; xi <= 4; xi += 1) {
      for (let yi = -4; yi <= 4; yi += 1) {
        const px = xi * (c.hw / 3);
        const py = yi * (c.hh / 3);
        const expected = referenceShadowCoverage(px, py, c.hw, c.hh, c.rx, c.ry, c.sigma, 12);
        assert.ok(Number.isFinite(expected) && expected >= 0 && expected <= 1);
        for (const u of uniforms) {
          const actual = referenceShadowCoverage(px, py, c.hw, c.hh, c.rx, c.ry, c.sigma, u);
          assert.ok(Math.abs(actual - expected) <= 1e-15, `uniform ${u}: ${actual} === ${expected}`);
        }
        const cpu = roundedBoxGaussianCoveragePx(px, py, c.hw, c.hh, c.rx, c.ry, c.sigma);
        assert.ok(Math.abs(cpu - expected) <= 1e-12, `CPU mirror matches 12-node rule: ${cpu} vs ${expected}`);
      }
    }
  }
});

test('M829 shadow sigma <= 0.05 crisp fallback and symmetry stay intact', () => {
  assert.equal(gaussianTail(0.25, 0.05), 0.25);
  for (const sigma of [0.01, 0.05]) {
    for (const x of [-12, -4, 0, 4, 12]) {
      const a = roundedBoxGaussianCoveragePx(x, 0, 8, 6, [3, 3, 3, 3], [3, 3, 3, 3], sigma);
      const b = roundedBoxGaussianCoveragePx(-x, 0, 8, 6, [3, 3, 3, 3], [3, 3, 3, 3], sigma);
      assert.ok(Math.abs(a - b) < 1e-12, 'crisp path symmetric');
    }
  }
  const sigma = 7.3;
  const center = roundedBoxGaussianCoveragePx(0, 0, 50, 30, [20, 10, 15, 8], [18, 12, 14, 9], sigma);
  const offCenter = roundedBoxGaussianCoveragePx(18, 11, 50, 30, [20, 10, 15, 8], [18, 12, 14, 9], sigma);
  assert.ok(Number.isFinite(center) && center > 0.5 && center <= 1);
  assert.ok(Number.isFinite(offCenter) && offCenter > 0 && offCenter <= 1);
});
