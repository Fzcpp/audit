// M27: evaluatePixelGate fail-closed hardening — forged/inconsistent
// stats and malformed thresholds must never pass. Pure Node, no browser.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  computeDiffStats,
  evaluatePixelGate,
} from '../../tools/air-gate/png-diff.mjs';

const LOOSE = { maxDiffPixels: 1000, maxDiffRatio: 1, maxChannelDiff: 255, maxInkMass: 1 };

function tinyImage(width, height, fill) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = fill[0]; data[i * 4 + 1] = fill[1]; data[i * 4 + 2] = fill[2]; data[i * 4 + 3] = fill[3];
  }
  return { width, height, data };
}

test('M27 pixel gate: genuine diffs pass loose thresholds at tolerance 0 and with residue at tolerance > 0', () => {
  const a = tinyImage(2, 2, [10, 10, 10, 255]);
  const b = tinyImage(2, 2, [10, 10, 10, 255]);
  b.data[0] = 12; // one channel differs by 2
  // tolerance 0: counted diff, magnitudes consistent.
  const s0 = computeDiffStats(a, b, { tolerance: 0 });
  assert.equal(s0.diffPixels, 1);
  assert.equal(evaluatePixelGate(s0, LOOSE).pass, true, JSON.stringify(evaluatePixelGate(s0, LOOSE).reasons));
  // tolerance 4: sub-tolerance residue (diffPixels 0, magnitudes <= 4) is legitimate.
  const s4 = computeDiffStats(a, b, { tolerance: 4 });
  assert.equal(s4.diffPixels, 0);
  assert.equal(s4.tolerance, 4);
  assert.equal(s4.maxChannelDiff, 2);
  assert.equal(evaluatePixelGate(s4, LOOSE).pass, true, JSON.stringify(evaluatePixelGate(s4, LOOSE).reasons));
  // identical images pass strict zero thresholds.
  const sSame = computeDiffStats(a, a, { tolerance: 0 });
  assert.equal(evaluatePixelGate(sSame, { maxDiffPixels: 0, maxDiffRatio: 0, maxChannelDiff: 0, maxInkMass: 0 }).pass, true);
});

test('M27 pixel gate: forged magnitudes beside diffPixels 0 fail closed (tolerance absent or 0)', () => {
  const forged = { diffPixels: 0, diffRatio: 0, maxChannelDiff: 50, inkMass: 0.5, meanAbsDiff: 5, totalPixels: 100 };
  const verdict = evaluatePixelGate(forged, LOOSE);
  assert.equal(verdict.pass, false);
  assert.ok(verdict.reasons.some((r) => r.includes('maxChannelDiff')), verdict.reasons.join('; '));
  assert.ok(verdict.reasons.some((r) => r.includes('inkMass')), verdict.reasons.join('; '));
  const withTol0 = evaluatePixelGate({ ...forged, tolerance: 0 }, LOOSE);
  assert.equal(withTol0.pass, false);
});

test('M27 pixel gate: residue beyond the declared tolerance fails closed', () => {
  const forged = { diffPixels: 0, diffRatio: 0, maxChannelDiff: 99, inkMass: 0.9, meanAbsDiff: 50, totalPixels: 100, tolerance: 4 };
  const verdict = evaluatePixelGate(forged, LOOSE);
  assert.equal(verdict.pass, false);
  assert.ok(verdict.reasons.some((r) => r.includes('exceeds tolerance')), verdict.reasons.join('; '));
});

test('M27 pixel gate: counted diffs with zero magnitudes fail closed', () => {
  const forged = { diffPixels: 1, diffRatio: 0.01, maxChannelDiff: 255, inkMass: 0, meanAbsDiff: 0, totalPixels: 100, tolerance: 0 };
  const verdict = evaluatePixelGate(forged, LOOSE);
  assert.equal(verdict.pass, false);
  assert.ok(verdict.reasons.some((r) => r.includes('inkMass')), verdict.reasons.join('; '));
  // maxChannelDiff at/below tolerance with counted pixels is inconsistent too.
  const underTol = { diffPixels: 1, diffRatio: 0.01, maxChannelDiff: 2, inkMass: 0.001, meanAbsDiff: 0.1, totalPixels: 100, tolerance: 4 };
  assert.equal(evaluatePixelGate(underTol, LOOSE).pass, false);
});

test('M27 pixel gate: malformed thresholds fail closed instead of being ignored', () => {
  const stats = { diffPixels: 0, diffRatio: 0, maxChannelDiff: 0, inkMass: 0, meanAbsDiff: 0, totalPixels: 100, tolerance: 0 };
  // null / array thresholds: fail closed, never throw through.
  assert.equal(evaluatePixelGate(stats, null).pass, false);
  assert.equal(evaluatePixelGate(stats, []).pass, false);
  // unknown key
  const unknown = evaluatePixelGate(stats, { ...LOOSE, bogus: 1 });
  assert.equal(unknown.pass, false);
  assert.ok(unknown.reasons.some((r) => r.includes('unknown threshold key')), unknown.reasons.join('; '));
  // out-of-range limits
  assert.equal(evaluatePixelGate(stats, { maxDiffPixels: 0, maxDiffRatio: 2, maxChannelDiff: 0, maxInkMass: 0 }).pass, false);
  assert.equal(evaluatePixelGate(stats, { maxDiffPixels: 0, maxDiffRatio: 0, maxChannelDiff: 300, maxInkMass: 0 }).pass, false);
  assert.equal(evaluatePixelGate(stats, { maxDiffPixels: 0, maxDiffRatio: 0, maxChannelDiff: 0, maxInkMass: 1.5 }).pass, false);
  // non-integer maxDiffPixels
  assert.equal(evaluatePixelGate(stats, { maxDiffPixels: 1.5, maxDiffRatio: 0, maxChannelDiff: 0, maxInkMass: 0 }).pass, false);
  // thresholds at the physical maxima are accepted (no tightening of the ladder).
  assert.equal(evaluatePixelGate(stats, LOOSE).pass, true);
});

test('M27 pixel gate: prototype-named unknown threshold keys fail closed (constructor/toString/__proto__)', () => {
  const stats = { diffPixels: 0, diffRatio: 0, maxChannelDiff: 0, inkMass: 0, meanAbsDiff: 0, totalPixels: 100, tolerance: 0 };
  // `in` would match these via Object.prototype; an own-property check must
  // still classify them as unknown keys and fail closed.
  for (const key of ['constructor', 'toString', '__proto__']) {
    const thresholds = JSON.parse(JSON.stringify({ ...LOOSE, [key]: 1 }));
    // Object literal spread keeps `__proto__` as an own key in JS; the JSON
    // round-trip above also proves the caller-config (JSON) shape fails.
    const verdict = evaluatePixelGate(stats, thresholds);
    assert.equal(verdict.pass, false, `${key} must fail closed`);
    assert.ok(
      verdict.reasons.some((r) => r.includes('unknown threshold key') && r.includes(key)),
      `${key}: ${verdict.reasons.join('; ')}`,
    );
  }
  // The four genuine limit keys pass the unknown-key check (no tightening).
  assert.equal(evaluatePixelGate(stats, LOOSE).pass, true);
});

test('M27 pixel gate: invalid stats.tolerance fails closed', () => {
  const stats = { diffPixels: 0, diffRatio: 0, maxChannelDiff: 0, inkMass: 0, meanAbsDiff: 0, totalPixels: 100, tolerance: 300 };
  const verdict = evaluatePixelGate(stats, LOOSE);
  assert.equal(verdict.pass, false);
  assert.ok(verdict.reasons.some((r) => r.includes('tolerance')), verdict.reasons.join('; '));
});
