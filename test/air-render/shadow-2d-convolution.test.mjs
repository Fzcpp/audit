/**
 * M1510 — box-shadow true 2D Gaussian convolution (shadow2dgauss).
 *
 * Pure Node (no Chrome): independent brute-force 2D Gaussian quadrature oracle
 * + JS mirror of the exact GLSL chord-slab formula (12-point Gauss-Legendre
 * over horizontal erfc-integrated slices, truncation at +-4 sigma).
 *
 * Covers:
 * 1. M1495 brick-breaker 7x7 CAMPAIGN dot deltaR benchmark (2 outer layers,
 *    bg #05080f, rgba(255,176,58,.1/.5)) vs Chrome and legacy 1D SDF tail;
 * 2. half-plane limit convergence to 1D gaussianTail;
 * 3. x/y mirror symmetry for symmetric (circular and elliptical) radii;
 * 4. large-sigma/small-shape coverage vs numerical integral (not half-plane);
 * 5. sigma <= 0.05 crisp boxCoverage path exactness (zero-blur shadows);
 * 6. non-uniform / elliptical corner radii + inset shadow complement oracle;
 * 7. outer-shadow quad boundary coverage < 0.5/255 (no rectangular seam);
 * 8. shader constants/loop bound/formula substring drift guards.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAIN_VERTEX_SHADER,
  MAIN_FRAGMENT_SHADER,
  SHADOW_GL_NODES,
  SHADOW_GL12_X,
  SHADOW_GL12_W,
  boxCoveragePx,
  erfcApprox,
  gaussianTail,
  roundedBoxGaussianCoveragePx,
  roundedBoxSliceBoundsPx,
  sdEllipticalRoundedBoxPx,
} from '../../src/air-render/shaders.mjs';

function shape(halfW, halfH, radiiX, radiiY = radiiX) {
  return { halfW, halfH, radiiX, radiiY };
}

function close(actual, expected, tolerance, label) {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label}: ${actual} != ${expected} (tol ${tolerance})`,
  );
}

// ---------------------------------------------------------------------------
// Independent brute-force 2D midpoint Gaussian quadrature oracle.
// Integrates exp(-|p-q|^2 / (2 sigma^2)) / (2 pi sigma^2) over the rounded
// box indicator (ellipse corner inequalities, no SDF/chord/erfc/GL code).
// Window clipped to box and +-4.5 sigma around p (tail < 7e-6).
// ---------------------------------------------------------------------------
function insideShape(box, qx, qy) {
  const ax = Math.abs(qx);
  const ay = Math.abs(qy);
  if (ax > box.halfW || ay > box.halfH) return false;
  const corner = qy < 0 ? (qx < 0 ? 0 : 1) : (qx < 0 ? 3 : 2);
  const rx = box.radiiX[corner];
  const ry = box.radiiY[corner];
  if (!(rx > 0 && ry > 0)) return true;
  if (ax <= box.halfW - rx || ay <= box.halfH - ry) return true;
  const u = (ax - (box.halfW - rx)) / rx;
  const v = (ay - (box.halfH - ry)) / ry;
  return u * u + v * v <= 1;
}

function bruteCoveragePx(box, px, py, sigma, spacingFactor = 40) {
  const radius = 4.5 * sigma;
  const x0 = Math.max(-box.halfW, px - radius);
  const x1 = Math.min(box.halfW, px + radius);
  const y0 = Math.max(-box.halfH, py - radius);
  const y1 = Math.min(box.halfH, py + radius);
  if (!(x1 > x0) || !(y1 > y0)) return 0;
  const h = sigma / spacingFactor;
  const nx = Math.ceil((x1 - x0) / h);
  const ny = Math.ceil((y1 - y0) / h);
  const dx = (x1 - x0) / nx;
  const dy = (y1 - y0) / ny;
  const wx = new Float64Array(nx);
  const wy = new Float64Array(ny);
  const inv2 = 0.5 / (sigma * sigma);
  for (let i = 0; i < nx; i += 1) {
    const d = px - (x0 + (i + 0.5) * dx);
    wx[i] = Math.exp(-d * d * inv2);
  }
  for (let j = 0; j < ny; j += 1) {
    const d = py - (y0 + (j + 0.5) * dy);
    wy[j] = Math.exp(-d * d * inv2);
  }
  let sum = 0;
  for (let j = 0; j < ny; j += 1) {
    const qy = y0 + (j + 0.5) * dy;
    const wj = wy[j];
    for (let i = 0; i < nx; i += 1) {
      const qx = x0 + (i + 0.5) * dx;
      if (insideShape(box, qx, qy)) sum += wx[i] * wj;
    }
  }
  return (sum / (2 * Math.PI * sigma * sigma)) * dx * dy;
}

// ---------------------------------------------------------------------------
// Outer-shadow compositing mirror (matches GLSL OUTER_SHADOW branch at dpr).
// ---------------------------------------------------------------------------
function outerShadowLayerCoverage(layer, model, point, box, dpr = 1) {
  const blurPx = Math.max(layer.blur * dpr, 0);
  const spreadPx = layer.spread * dpr;
  const offsetX = layer.offsetX * dpr;
  const offsetY = layer.offsetY * dpr;
  const halfW = box.halfW * dpr;
  const halfH = box.halfH * dpr;
  const radiiX = box.radiiX.map((v) => v * dpr);
  const radiiY = box.radiiY.map((v) => v * dpr);
  const b = [Math.max(halfW + spreadPx, 0), Math.max(halfH + spreadPx, 0)];
  const rx = radiiX.map((v) => Math.max(v + spreadPx, 0));
  const ry = radiiY.map((v) => Math.max(v + spreadPx, 0));
  const px = point.x * dpr - offsetX;
  const py = point.y * dpr - offsetY;
  const sigma = blurPx * 0.5;
  const coverage = model === 'legacy1d'
    ? gaussianTail(sdEllipticalRoundedBoxPx(px, py, b[0], b[1], rx, ry), sigma)
    : roundedBoxGaussianCoveragePx(px, py, b[0], b[1], rx, ry, sigma);
  const interior = boxCoveragePx(point.x * dpr, point.y * dpr, halfW, halfH, radiiX, radiiY);
  return coverage * (1 - interior);
}

function compositeOuterDeltaR(layers, model, point, box, dpr = 1) {
  const bg = [5 / 255, 8 / 255, 15 / 255]; // --bg #05080f
  let rgb = bg.slice();
  // CSS first-listed layer paints on top; AIR emits them in reverse order.
  for (let i = layers.length - 1; i >= 0; i -= 1) {
    const layer = layers[i];
    const mask = outerShadowLayerCoverage(layer, model, point, box, dpr);
    const a = layer.alpha * mask;
    const src = layer.rgb.map((v) => v / 255);
    rgb = rgb.map((c, k) => src[k] * a + c * (1 - a));
  }
  return (rgb[0] - bg[0]) * 255;
}

// M1495 golden anchor: brick-breaker `.eyebrow i` 7x7 dot, border-radius 50%,
// box-shadow: 0 0 0 4px rgba(255,176,58,.1), 0 0 18px rgba(255,176,58,.5).
const CAMPAIGN_DOT = shape(3.5, 3.5, [3.5, 3.5, 3.5, 3.5]);
const CAMPAIGN_SHADOW_LAYERS = [
  { blur: 0, spread: 4, offsetX: 0, offsetY: 0, rgb: [255, 176, 58], alpha: 0.1 },
  { blur: 18, spread: 0, offsetX: 0, offsetY: 0, rgb: [255, 176, 58], alpha: 0.5 },
];
const CAMPAIGN_DISTANCES = [4.65, 6.65, 8.65, 10.65, 12.65, 14.65, 16.65];
const CHROME_DELTA_R = [5, 5, 3, 1, 1, 1, 0];
const LEGACY_1D_AIR_DELTA_R = [34, 25, 18, 13, 8, 5, 3];

test('M1510 (1): 7x7 CAMPAIGN dot deltaR matches Chrome 2D convolution while legacy 1D model fails', () => {
  const points = CAMPAIGN_DISTANCES.map((d) => ({ x: 0, y: -(3.5 + d) }));
  const newDeltaR = points.map((pt) => compositeOuterDeltaR(CAMPAIGN_SHADOW_LAYERS, '2d', pt, CAMPAIGN_DOT));
  // Layer 1 (spread 4, blur 0) is a crisp radius-7.5 circle; at d >= 4.65 it
  // lies outside the point (distance 8.15 > 7.5 + 0.5 AA), so it contributes 0.
  const topLayer = outerShadowLayerCoverage(CAMPAIGN_SHADOW_LAYERS[0], '2d', points[0], CAMPAIGN_DOT);
  assert.equal(topLayer, 0, 'crisp spread layer does not cover d=4.65');

  assert.deepEqual(newDeltaR.map((v) => Math.round(v)), [6, 5, 4, 3, 2, 1, 1],
    `2D predictions rounded to 1/255: ${newDeltaR.map((v) => v.toFixed(2)).join(', ')}`);
  for (let i = 0; i < CAMPAIGN_DISTANCES.length; i += 1) {
    assert.ok(
      Math.abs(newDeltaR[i] - CHROME_DELTA_R[i]) <= 2,
      `d=${CAMPAIGN_DISTANCES[i]}: 2D deltaR ${newDeltaR[i].toFixed(2)} vs Chrome ${CHROME_DELTA_R[i]}`,
    );
  }

  const meanAbsNew = newDeltaR.reduce((s, v, i) => s + Math.abs(v - CHROME_DELTA_R[i]), 0) / newDeltaR.length;
  const meanAbsOldMeasured = LEGACY_1D_AIR_DELTA_R
    .reduce((s, v, i) => s + Math.abs(v - CHROME_DELTA_R[i]), 0) / LEGACY_1D_AIR_DELTA_R.length;
  assert.ok(meanAbsNew < 1.5, `2D mean |deltaR - Chrome| = ${meanAbsNew.toFixed(3)} should be < 1.5`);
  assert.ok(meanAbsOldMeasured > 8, `legacy measured mean error = ${meanAbsOldMeasured.toFixed(2)}`);
  assert.ok(meanAbsNew * 5 < meanAbsOldMeasured,
    `2D mean error (${meanAbsNew.toFixed(3)}) must be far below legacy (${meanAbsOldMeasured.toFixed(2)})`);

  // Teeth: the old 1D SDF-tail formula would fail the same per-point bound.
  const oldDeltaR = points.map((pt) => compositeOuterDeltaR(CAMPAIGN_SHADOW_LAYERS, 'legacy1d', pt, CAMPAIGN_DOT));
  for (let i = 0; i < CAMPAIGN_DISTANCES.length; i += 1) {
    assert.ok(
      Math.abs(oldDeltaR[i] - CHROME_DELTA_R[i]) > 2,
      `legacy 1D must FAIL per-point bound at d=${CAMPAIGN_DISTANCES[i]}: ${oldDeltaR[i].toFixed(2)} vs ${CHROME_DELTA_R[i]}`,
    );
  }
  const meanAbsOldPred = oldDeltaR.reduce((s, v, i) => s + Math.abs(v - CHROME_DELTA_R[i]), 0) / oldDeltaR.length;
  assert.ok(meanAbsOldPred > 10, `legacy 1D model mean error = ${meanAbsOldPred.toFixed(2)}`);
  assert.ok(meanAbsOldPred > meanAbsNew * 10, 'legacy mean error > 10x 2D mean error');
  // The reconstructed legacy formula stays within M1495 measurement noise of
  // the recorded AIR numbers [34,25,18,13,8,5,3].
  const legacyReconstructionMax = oldDeltaR.reduce(
    (m, v, i) => Math.max(m, Math.abs(v - LEGACY_1D_AIR_DELTA_R[i])),
    0,
  );
  assert.ok(legacyReconstructionMax <= 5,
    `legacy 1D formula vs M1495 AIR numbers max diff ${legacyReconstructionMax.toFixed(2)}`);
});

test('M1510 (2): large rounded-box edge converges to the 1D half-plane gaussianTail within 0.002', () => {
  const big = shape(1000, 1000, [40, 40, 40, 40]);
  const sigma = 20;
  let maxDiff = 0;
  for (const d of [-40, -25, -10, -2, 0, 2, 10, 25, 40]) {
    const expected = gaussianTail(d, sigma);
    const actual = roundedBoxGaussianCoveragePx(0, -1000 - d, big.halfW, big.halfH, big.radiiX, big.radiiY, sigma);
    const diff = Math.abs(actual - expected);
    maxDiff = Math.max(maxDiff, diff);
    assert.ok(diff <= 0.002, `d=${d}: 2D coverage ${actual} vs half-plane ${expected} (diff ${diff})`);
  }
  assert.ok(maxDiff < 0.001, `half-plane max diff ${maxDiff}`);
});

test('M1510 (3): symmetric circular/elliptical radii preserve x and y mirror symmetry', () => {
  const cases = [
    { box: shape(80, 50, [18, 18, 18, 18]), sigma: 14 },
    { box: shape(70, 45, [30, 30, 30, 30], [12, 12, 12, 12]), sigma: 16 },
    { box: shape(60, 60, [24, 24, 24, 24]), sigma: 9 },
  ];
  const points = [
    [0, 0], [13, -27], [55, 20], [-40, 30], [70, 0], [0, -45], [-70, 45], [70, 45],
  ];
  for (const { box, sigma } of cases) {
    for (const [x, y] of points) {
      const base = roundedBoxGaussianCoveragePx(x, y, box.halfW, box.halfH, box.radiiX, box.radiiY, sigma);
      const mirrorX = roundedBoxGaussianCoveragePx(-x, y, box.halfW, box.halfH, box.radiiX, box.radiiY, sigma);
      const mirrorY = roundedBoxGaussianCoveragePx(x, -y, box.halfW, box.halfH, box.radiiX, box.radiiY, sigma);
      close(mirrorX, base, 1e-9, `x-mirror (${x},${y})`);
      close(mirrorY, base, 1e-9, `y-mirror (${x},${y})`);
    }
  }
});

test('M1510 (4): large-sigma small-shape coverage matches numerical integral, not half-plane tail', () => {
  const dot = shape(3.5, 3.5, [3.5, 3.5, 3.5, 3.5]);
  const sigma = 25;
  const px = 0;
  const py = -(3.5 + 4.65);
  const mirror = roundedBoxGaussianCoveragePx(px, py, dot.halfW, dot.halfH, dot.radiiX, dot.radiiY, sigma);
  const oracle = bruteCoveragePx(dot, px, py, sigma, 40);
  const halfPlane = gaussianTail(4.65, sigma);
  assert.ok(Math.abs(mirror - oracle) <= 0.002, `mirror ${mirror} vs oracle ${oracle}`);
  assert.ok(halfPlane > 0.4, `half-plane tail at d=4.65, sigma=25 is ${halfPlane}`);
  assert.ok(mirror < 0.012, `small-shape coverage ${mirror} must stay tiny`);
  assert.ok(mirror * 10 < halfPlane, `2D coverage ${mirror} must be far below half-plane ${halfPlane}`);
});

test('M1510 (5): sigma <= 0.05 keeps exact crisp boxCoverage path for zero-blur shadows', () => {
  const cases = [
    shape(3.5, 3.5, [3.5, 3.5, 3.5, 3.5]),
    shape(100, 30, [12, 12, 12, 12]),
    shape(90, 50, [30, 14, 22, 8], [10, 24, 12, 26]),
    shape(40, 25, [0, 0, 0, 0]),
  ];
  const points = [[0, 0], [3.7, -3.2], [0, 30], [100, 30], [99.8, 29.8], [20, -20], [-90, -50]];
  for (const box of cases) {
    for (const [x, y] of points) {
      const crisp = boxCoveragePx(x, y, box.halfW, box.halfH, box.radiiX, box.radiiY);
      for (const sigma of [0, 0.02, 0.05, -1]) {
        assert.equal(
          roundedBoxGaussianCoveragePx(x, y, box.halfW, box.halfH, box.radiiX, box.radiiY, sigma),
          crisp,
          `sigma=${sigma} must return crisp boxCoverage at (${x},${y})`,
        );
      }
    }
  }

  // Crisp zero-blur spread layer: dot 7x7 + spread 4 => radius 7.5 circle.
  const crispLayer = { blur: 0, spread: 4, offsetX: 0, offsetY: 0, rgb: [255, 176, 58], alpha: 1 };
  assert.equal(outerShadowLayerCoverage(crispLayer, '2d', { x: 0, y: -7.0 }, CAMPAIGN_DOT), 1);
  assert.equal(outerShadowLayerCoverage(crispLayer, '2d', { x: 0, y: -7.5 }, CAMPAIGN_DOT), 0.5);
  close(outerShadowLayerCoverage(crispLayer, '2d', { x: 0, y: -7.6 }, CAMPAIGN_DOT), 0.4, 1e-12, 'outside AA edge');
});

test('M1510 (6): non-uniform and elliptical corner radii match brute-force 2D Gaussian oracle', () => {
  const cases = [
    {
      name: 'dot 7x7 r3.5 sigma9',
      box: shape(3.5, 3.5, [3.5, 3.5, 3.5, 3.5]),
      sigma: 9,
      points: [[0, -8.15], [0, -12.15], [2, -8.15], [-2.5, -8.0], [0, 0]],
    },
    {
      name: 'dot spread4 r7.5 sigma9',
      box: shape(7.5, 7.5, [7.5, 7.5, 7.5, 7.5]),
      sigma: 9,
      points: [[0, -12.15], [0, -20], [5, -9], [0, 0]],
    },
    {
      name: 'card 200x60 r12 sigma10',
      box: shape(100, 30, [12, 12, 12, 12]),
      sigma: 10,
      points: [[0, -35], [93, 33], [99, 25], [0, 0], [-82, 22]],
    },
    {
      name: 'panel 880x367 r16 sigma12',
      box: shape(440, 183.5, [16, 16, 16, 16]),
      sigma: 12,
      points: [[0, -190], [435, 180], [431, 178.5], [0, 0], [-380, 150]],
    },
    {
      name: 'non-uniform circular corners sigma14',
      box: shape(100, 60, [4, 20, 12, 30]),
      sigma: 14,
      points: [[96, 56], [-96, -56], [95, -55], [-95, 55], [0, 0]],
    },
    {
      name: 'elliptical corners sigma15',
      box: shape(90, 50, [30, 14, 22, 8], [10, 24, 12, 26]),
      sigma: 15,
      points: [[87, 47], [-87, -47], [86, -46], [-86, 46], [0, 0]],
    },
    {
      name: 'extreme elliptical corners sigma20',
      box: shape(40, 25, [35, 2, 20, 1], [4, 22, 8, 18]),
      sigma: 20,
      points: [[38, 23], [-38, -23], [36, -22], [-36, 22], [0, 0]],
    },
  ];
  let maxErr = 0;
  let worst = '';
  for (const c of cases) {
    for (const [x, y] of c.points) {
      const mirror = roundedBoxGaussianCoveragePx(x, y, c.box.halfW, c.box.halfH, c.box.radiiX, c.box.radiiY, c.sigma);
      const oracle = bruteCoveragePx(c.box, x, y, c.sigma, 40);
      assert.ok(Number.isFinite(mirror) && mirror >= 0 && mirror <= 1, `${c.name} (${x},${y}) mirror ${mirror} in [0,1]`);
      const err = Math.abs(mirror - oracle);
      if (err > maxErr) {
        maxErr = err;
        worst = `${c.name} (${x},${y}): mirror ${mirror} oracle ${oracle}`;
      }
      assert.ok(err <= 0.002, `${c.name} (${x},${y}): mirror ${mirror} oracle ${oracle} err ${err}`);
    }
  }
  assert.ok(maxErr <= 0.002, `max coverage error ${maxErr} at ${worst}`);
  // Chord bounds sanity for elliptical corner radii at the top edge y=-50:
  // TL (rx=30, ry=10) reaches x = -90+30 = -60; TR (rx=14, ry=24) reaches
  // x = 90-14 = 76.
  const ellipseBox = shape(90, 50, [30, 14, 22, 8], [10, 24, 12, 26]);
  const [topLeft, topRight] = roundedBoxSliceBoundsPx(-50, ellipseBox.halfW, ellipseBox.halfH, ellipseBox.radiiX, ellipseBox.radiiY);
  close(topLeft, -60, 1e-9, 'TL ellipse bound at top edge');
  close(topRight, 76, 1e-9, 'TR ellipse bound at top edge');
});

test('M1510 (6b): inset shadow complement coverage (1 - C) * insideCov matches brute-force oracle', () => {
  const box = shape(100, 50, [12, 12, 12, 12]);
  const spread = 6;
  const offsetX = 4;
  const offsetY = 6;
  const sigma = 20 * 0.5;
  const hole = shape(100 - spread, 50 - spread, [12 - spread, 12 - spread, 12 - spread, 12 - spread]);
  // Shader INSET_SHADOW branch mirror: hollowCov = 2D coverage of hole shape
  // centered at offsetPx; shadowMask = (1 - hollowCov) * insideCov.
  const insetMask = (x, y) => {
    const insideCov = boxCoveragePx(x, y, box.halfW, box.halfH, box.radiiX, box.radiiY);
    const hollowCov = roundedBoxGaussianCoveragePx(
      x - offsetX, y - offsetY, hole.halfW, hole.halfH, hole.radiiX, hole.radiiY, sigma,
    );
    return (1 - hollowCov) * insideCov;
  };
  const points = [
    [0, -49], [0, 49], [98, 0], [-98, 0], [93, -43], [-93, -43], [93, 43], [-93, 43], [0, 0], [50, 30],
  ];
  let sawTransition = false;
  let maxErr = 0;
  for (const [x, y] of points) {
    const insideCov = boxCoveragePx(x, y, box.halfW, box.halfH, box.radiiX, box.radiiY);
    const mirror = insetMask(x, y);
    const oracleHole = bruteCoveragePx(hole, x - offsetX, y - offsetY, sigma, 40);
    const oracle = (1 - oracleHole) * insideCov;
    const err = Math.abs(mirror - oracle);
    maxErr = Math.max(maxErr, err);
    assert.ok(err <= 0.002, `inset (${x},${y}): mirror ${mirror} oracle ${oracle} err ${err}`);
    if (mirror > 0.15 && mirror < 0.85) sawTransition = true;
  }
  assert.ok(sawTransition, 'inset oracle case includes a partial transition region');
  assert.ok(maxErr <= 0.002, `inset max error ${maxErr}`);
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float hollowCov = roundedBoxGaussianCoverage(vLocalPx - offsetPx, b,'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('shadowMask = (1.0 - hollowCov) * insideCov;'));
});

test('M1510 (7): outer-shadow quad boundary coverage stays below 0.5/255 (0.002)', () => {
  const expandSnippet = 'expand = max(aExtra.x, 0.0) * 1.5 + abs(aExtra.y) + length(aExtra.zw) + 1.0;';
  assert.ok(MAIN_VERTEX_SHADER.includes(expandSnippet), 'test mirrors the actual vertex quad expansion formula');
  const cases = [
    { name: 'dot blur18 spread0', halfW: 3.5, halfH: 3.5, r: 3.5, blur: 18, spread: 0, ox: 0, oy: 0 },
    { name: 'dot blur18 spread4', halfW: 3.5, halfH: 3.5, r: 3.5, blur: 18, spread: 4, ox: 0, oy: 0 },
    { name: 'card blur20', halfW: 100, halfH: 30, r: 12, blur: 20, spread: 0, ox: 0, oy: 0 },
    { name: 'panel blur24', halfW: 440, halfH: 183.5, r: 16, blur: 24, spread: 0, ox: 0, oy: 0 },
    { name: 'badge blur24 offset(4,6)', halfW: 12, halfH: 12, r: 6, blur: 24, spread: 0, ox: 4, oy: 6 },
    { name: 'badge blur64 spread8 offset(-10,15)', halfW: 8, halfH: 8, r: 8, blur: 64, spread: 8, ox: -10, oy: 15 },
  ];
  const limit = 0.5 / 255;
  for (const dpr of [1, 2]) {
    for (const c of cases) {
      const expand = Math.max(c.blur, 0) * 1.5 + Math.abs(c.spread) + Math.hypot(c.ox, c.oy) + 1.0;
      const quadHalfX = (c.halfW + expand) * dpr;
      const quadHalfY = (c.halfH + expand) * dpr;
      const bx = Math.max(c.halfW + c.spread, 0) * dpr;
      const by = Math.max(c.halfH + c.spread, 0) * dpr;
      const rPx = Math.max(c.r + c.spread, 0) * dpr;
      const radii = [rPx, rPx, rPx, rPx];
      const sigma = c.blur * dpr * 0.5;
      const ox = c.ox * dpr;
      const oy = c.oy * dpr;
      let maxCov = 0;
      const steps = 40;
      for (let k = 0; k <= steps; k += 1) {
        const t = -1 + (2 * k) / steps;
        const perimeter = [
          [t * quadHalfX, -quadHalfY], [t * quadHalfX, quadHalfY],
          [-quadHalfX, t * quadHalfY], [quadHalfX, t * quadHalfY],
        ];
        for (const [x, y] of perimeter) {
          const cov = roundedBoxGaussianCoveragePx(x - ox, y - oy, bx, by, radii, radii, sigma);
          if (cov > maxCov) maxCov = cov;
        }
      }
      assert.ok(maxCov < limit, `${c.name} dpr=${dpr}: boundary coverage ${maxCov} must be < 0.5/255 (${limit})`);
      assert.ok(maxCov <= 0.002, `${c.name} dpr=${dpr}: boundary coverage ${maxCov} must be <= 0.002`);
    }
  }
});

test('M1510 (8): shader constants, fixed loop bound and chord-slab formula cannot drift from JS mirror', () => {
  const fragment = MAIN_FRAGMENT_SHADER;
  assert.equal(SHADOW_GL_NODES, 12);
  assert.equal(SHADOW_GL12_X.length, 12);
  assert.equal(SHADOW_GL12_W.length, 12);
  assert.ok(fragment.includes('vec2 roundedBoxSliceBounds(float y, vec2 halfSize, vec4 radiiX, vec4 radiiY) {'));
  assert.ok(fragment.includes('float roundedBoxGaussianCoverage(vec2 p, vec2 halfSize, vec4 radiiX, vec4 radiiY, float sigma) {'));
  assert.ok(fragment.includes(`const int SHADOW_GL_NODES = ${SHADOW_GL_NODES};`));
  assert.ok(fragment.includes(
    `const float SHADOW_GL_X[${SHADOW_GL_NODES}] = float[${SHADOW_GL_NODES}](${SHADOW_GL12_X.join(', ')});`,
  ));
  assert.ok(fragment.includes(
    `const float SHADOW_GL_W[${SHADOW_GL_NODES}] = float[${SHADOW_GL_NODES}](${SHADOW_GL12_W.join(', ')});`,
  ));
  for (const v of [...SHADOW_GL12_X, ...SHADOW_GL12_W]) {
    assert.ok(fragment.includes(String(v)), `GLSL contains quadrature literal ${String(v)}`);
  }
  assert.ok(fragment.includes('for (int i = 0; i < shadowCount; i++) {'), 'non-constant shadow loop bound with 12-node fallback');
  assert.ok(fragment.includes('shadowCount = SHADOW_GL_NODES;'), 'shadow loop fallback keeps SHADOW_GL_NODES node count');
  assert.ok(fragment.includes('float lo = max(-by, p.y - 4.0 * sigma);'));
  assert.ok(fragment.includes('float hi = min(by, p.y + 4.0 * sigma);'));
  assert.ok(fragment.includes('float pdfScale = 0.3989422804014327 / sigma;'));
  assert.ok(fragment.includes(
    'float sliceCov = gaussianTail(span.x - p.x, sigma) - gaussianTail(span.y - p.x, sigma);',
  ));
  // erfcApprox A&S 7.1.26 coefficients mirrored by JS erfcApprox.
  for (const coefficient of [
    '0.3275911', '0.254829592', '-0.284496736', '1.421413741', '-1.453152027', '1.061405429', '1.41421356237',
  ]) {
    assert.ok(fragment.includes(coefficient), `erfcApprox constant ${coefficient} present`);
  }
  const erfcZeroPointSeven = erfcApprox(0.7);
  assert.ok(erfcZeroPointSeven > 0.3 && erfcZeroPointSeven < 0.34, `erfcApprox(0.7)=${erfcZeroPointSeven}`);
  // Mirror wrapper semantics: gaussianTail still crisp below sigma 0.05.
  assert.equal(gaussianTail(0.25, 0.05), 0.25);
  assert.equal(gaussianTail(-4, 0.01), 1);
  const crispBranches = fragment.split('if (sigma <= 0.05) {').length - 1;
  assert.ok(crispBranches >= 4, `crisp sigma <= 0.05 fallbacks present, saw ${crispBranches}`);
  const covCalls = fragment.split('roundedBoxGaussianCoverage(vLocalPx - offsetPx, b,').length - 1;
  assert.equal(covCalls, 2, 'outer + inset shadow branches use true 2D coverage');
  assert.ok(fragment.includes('max(radiiPx + vec4(spreadPx), vec4(0.0)), max(radiiYPx + vec4(spreadPx), vec4(0.0)), sigma);'));
  assert.ok(fragment.includes('max(radiiPx - vec4(spreadPx), vec4(0.0)), max(radiiYPx - vec4(spreadPx), vec4(0.0)), sigma);'));
  assert.ok(fragment.includes('float d = sdRoundedBox(vLocalPx - offsetPx, b,'));
  assert.ok(fragment.includes('float dHollow = sdRoundedBox(vLocalPx - offsetPx, b,'));
  assert.ok(fragment.includes('shadowMask *= (1.0 - interior);'));
  assert.equal(fragment.split('float a = vColor.a * shadowMask * clipCov;').length - 1, 2);
  assert.equal(fragment.split('outColor = vec4(vColor.rgb * a, a);').length - 1, 2);
  assert.equal(/\berf\(/.test(fragment), false, 'no erf builtin in GLSL');
  // Helper mirror agrees with the exported JS bounds for every quadrant.
  for (const [y, hw, hh, rx, ry] of [
    [-40, 90, 50, [30, 14, 22, 8], [10, 24, 12, 26]],
    [40, 90, 50, [30, 14, 22, 8], [10, 24, 12, 26]],
    [-20, 100, 30, [12, 12, 12, 12], [12, 12, 12, 12]],
  ]) {
    const [left, right] = roundedBoxSliceBoundsPx(y, hw, hh, rx, ry);
    assert.ok(left < right, `slice [${left}, ${right}] at y=${y}`);
    assert.ok(left >= -hw - 1e-9 && right <= hw + 1e-9);
  }
});
