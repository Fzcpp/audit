import test from 'node:test';
import assert from 'node:assert/strict';
import { srcModuleUrl } from './helpers.mjs';

const blurMod = await import(srcModuleUrl('blur.mjs'));
const {
  buildSeparableKernel,
  backdropFilterPassPlan,
  MAX_GAUSSIAN_KERNEL_RADIUS,
  MAX_GAUSSIAN_KERNEL_TAPS,
} = blurMod;

function sum(arr) {
  return arr.reduce((acc, v) => acc + v, 0);
}

function variance(kernel) {
  const r = (kernel.length - 1) / 2;
  return kernel.reduce((acc, w, i) => acc + (i - r) * (i - r) * w, 0);
}

function referenceKernel(sigma, radius) {
  const raw = [];
  let total = 0;
  for (let i = -radius; i <= radius; i += 1) {
    const w = Math.exp(-(i * i) / (2 * sigma * sigma));
    raw.push(w);
    total += w;
  }
  return raw.map((w) => w / total);
}

test('m1014: fractional sigma is not rounded (neighbour ratios match exp(-1/(2*sigma^2)))', () => {
  for (const sigma of [0.5, 0.75, 1.5]) {
    const kernel = buildSeparableKernel(sigma);
    const centre = (kernel.length - 1) >> 1;
    const ratio = kernel[centre + 1] / kernel[centre];
    const expected = Math.exp(-1 / (2 * sigma * sigma));
    assert.ok(Math.abs(ratio - expected) < 1e-12, `sigma=${sigma} ratio ${ratio} vs ${expected}`);
    // A rounded sigma (0.5 -> 1) would give ratio exp(-0.5)=0.607, far away.
    assert.ok(Math.abs(ratio - Math.exp(-0.5)) > 0.05, `sigma=${sigma} must not degenerate to sigma=1`);
  }
});

test('m1014: kernel weights match hand-computed Gaussian for fractional sigmas', () => {
  for (const sigma of [0.5, 0.75, 1.5]) {
    const radius = Math.ceil(sigma * 3);
    const kernel = buildSeparableKernel(sigma, radius);
    const expected = referenceKernel(sigma, radius);
    assert.equal(kernel.length, expected.length, `sigma=${sigma} length`);
    for (let i = 0; i < kernel.length; i += 1) {
      assert.ok(Math.abs(kernel[i] - expected[i]) < 1e-12, `sigma=${sigma} tap ${i}: ${kernel[i]} vs ${expected[i]}`);
    }
  }
});

test('m1014: total weight sums to 1 within float tolerance after truncation (no energy loss)', () => {
  for (const sigma of [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 5, 10, 25]) {
    const kernel = buildSeparableKernel(sigma);
    assert.ok(kernel.every((w) => Number.isFinite(w) && w >= 0), `sigma=${sigma} finite non-negative`);
    assert.ok(Math.abs(sum(kernel) - 1) < 1e-12, `sigma=${sigma} sum ${sum(kernel)}`);
    // Tight truncation (radius 1) must still renormalize to exactly 1.
    const tight = buildSeparableKernel(sigma, 1);
    assert.ok(Math.abs(sum(tight) - 1) < 1e-12, `sigma=${sigma} radius=1 sum ${sum(tight)}`);
  }
});

test('m1014: impulse response is symmetric', () => {
  for (const sigma of [0.5, 0.75, 1.5, 2]) {
    for (const radius of [undefined, 1, 2]) {
      const kernel = radius === undefined ? buildSeparableKernel(sigma) : buildSeparableKernel(sigma, radius);
      for (let i = 0; i < kernel.length; i += 1) {
        assert.ok(Math.abs(kernel[i] - kernel[kernel.length - 1 - i]) <= 1e-15,
          `sigma=${sigma} radius=${radius} mirror at ${i}`);
      }
    }
  }
});

test('m1014: integrated variance tracks sigma^2 for sigma >= 1 and grows monotonically', () => {
  for (const sigma of [1, 1.5, 2, 3, 5]) {
    const v = variance(buildSeparableKernel(sigma));
    const ratio = v / (sigma * sigma);
    // +/-3sigma truncation + integer-grid sampling lose a few per cent; the
    // band below is the observed discrete behaviour with margin, and it
    // rejects a rounded-sigma kernel (sigma=0.75 rounded to 1 gives v~1).
    assert.ok(ratio > 0.95 && ratio < 1.05, `sigma=${sigma} var/sigma^2=${ratio}`);
  }
  const widths = [0.5, 0.75, 1, 1.5, 2].map((sigma) => Math.sqrt(variance(buildSeparableKernel(sigma))));
  for (let i = 1; i < widths.length; i += 1) {
    assert.ok(widths[i] > widths[i - 1], `effective width must grow: ${widths.join(', ')}`);
  }
  // sigma=0.5 on the integer grid is genuinely narrower than sigma^2
  // (sampled-Gaussian variance 0.215 vs 0.25) but must stay a real halo,
  // not a delta: neighbour tap carries >10% of centre weight.
  const k05 = buildSeparableKernel(0.5);
  const c05 = (k05.length - 1) >> 1;
  assert.ok(k05[c05 + 1] / k05[c05] > 0.1, 'sigma=0.5 neighbour ratio > 0.1 (halo, not delta)');
  assert.ok(variance(k05) > 0.15 && variance(k05) < 0.25, `sigma=0.5 variance ${variance(k05)}`);
});

test('m1014: tiny sigma never yields NaN weights (2*sigma*sigma underflow regression)', () => {
  for (const sigma of [1e-200, 1e-100, Number.MIN_VALUE]) {
    const kernel = buildSeparableKernel(sigma);
    assert.ok(kernel.every((w) => Number.isFinite(w)), `sigma=${sigma} kernel must be finite: ${kernel}`);
    assert.ok(Math.abs(sum(kernel) - 1) < 1e-12, `sigma=${sigma} sum ${sum(kernel)}`);
    // Sub-pixel sigma is a delta within float32: centre dominates.
    const centre = kernel[(kernel.length - 1) >> 1];
    assert.ok(centre > 0.99, `sigma=${sigma} centre ${centre}`);
  }
});

test('m1014: large sigma default radius clamps to the 64-tap budget instead of throwing', () => {
  for (const sigma of [22, 25, 100]) {
    const kernel = buildSeparableKernel(sigma);
    assert.equal(kernel.length, MAX_GAUSSIAN_KERNEL_TAPS, `sigma=${sigma} length`);
    assert.ok(Math.abs(sum(kernel) - 1) < 1e-12, `sigma=${sigma} sum`);
    assert.ok(kernel.every((w) => Number.isFinite(w) && w > 0), `sigma=${sigma} finite positive`);
  }
  // sigma=21 needs ceil(63)=63 taps half-width: still under the cap, unclamped.
  assert.equal(buildSeparableKernel(21).length, 127);
  // Explicit over-budget radius stays fail-closed (existing contract).
  assert.throws(() => buildSeparableKernel(2, 1000), RangeError);
  assert.throws(() => buildSeparableKernel(100, MAX_GAUSSIAN_KERNEL_RADIUS + 1), RangeError);
  // At the cap exactly: allowed.
  assert.equal(buildSeparableKernel(100, MAX_GAUSSIAN_KERNEL_RADIUS).length, MAX_GAUSSIAN_KERNEL_TAPS);
});

test('m1014: non-numeric sigma/radius coercion is rejected (no silent Number() fallback)', () => {
  for (const bad of ['', '2', true, [2], Number.NaN, Infinity]) {
    assert.throws(() => buildSeparableKernel(bad), RangeError, `sigma=${String(bad)}`);
  }
  for (const badRadius of ['3', null, true, Number.NaN]) {
    assert.throws(() => buildSeparableKernel(2, badRadius), RangeError, `radius=${String(badRadius)}`);
  }
  // Missing/zero/negative sigma keeps the documented delta result.
  assert.deepEqual(buildSeparableKernel(undefined), [1]);
  assert.deepEqual(buildSeparableKernel(null), [1]);
  assert.deepEqual(buildSeparableKernel(0), [1]);
  assert.deepEqual(buildSeparableKernel(-2), [1]);
});

test('m1014: small blurPx plans H+V gaussian passes (sigma=blurPx/2 stays fractional)', () => {
  for (const blurPx of [0.5, 1, 2]) {
    const plan = backdropFilterPassPlan({
      rect: [10, 10, 100, 80],
      blurPx,
      viewportWidth: 400,
      viewportHeight: 300,
      algorithm: 'gaussian',
    });
    assert.deepEqual(plan.passes.map((p) => p.kind), ['copy', 'gaussianH', 'gaussianV'], `blurPx=${blurPx}`);
    assert.equal(plan.blurPx, blurPx);
    // The kernel runBackdropPass builds for this plan (sigma = blurPx/2,
    // radiusCap = ceil(3*sigma) clamped) must be normalized and non-delta
    // for blurPx >= 1 (sigma >= 0.5).
    const sigma = blurPx / 2;
    const radiusCap = Math.min(MAX_GAUSSIAN_KERNEL_RADIUS, Math.ceil(sigma * 3));
    const kernel = buildSeparableKernel(sigma, radiusCap);
    assert.ok(Math.abs(sum(kernel) - 1) < 1e-12, `blurPx=${blurPx} kernel sum`);
    if (blurPx >= 1) {
      const centre = (kernel.length - 1) >> 1;
      assert.ok(kernel[centre + 1] / kernel[centre] > 0.1, `blurPx=${blurPx} halo present`);
    }
  }
});
