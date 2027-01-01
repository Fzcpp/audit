import test from 'node:test';
import assert from 'node:assert/strict';
import { encodePng, decodePng, computeDiffStats } from '../../tools/air-gate/png-diff.mjs';
import { measurePixelMetrics, evaluateStressGate, normalizeTextRects } from '../../tools/air-stress-visual/metrics.mjs';

const W = 128;
const H = 64;
const BG = [20, 26, 40, 255];

function makeImage() {
  const data = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    data[i * 4] = BG[0]; data[i * 4 + 1] = BG[1]; data[i * 4 + 2] = BG[2]; data[i * 4 + 3] = 255;
  }
  const fill = (x0, y0, w, h, c) => {
    for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) {
      const o = (y * W + x) * 4;
      data[o] = c[0]; data[o + 1] = c[1]; data[o + 2] = c[2]; data[o + 3] = 255;
    }
  };
  // Three white "text block" rectangles.
  for (const x of [12, 46, 84]) {
    for (let gx = x; gx < x + 26; gx += 5) fill(gx, 22, 3, 12, [236, 242, 252]);
  }
  return { width: W, height: H, data };
}

const RECTS = [
  { x: 12, y: 20, w: 28, h: 16 },
  { x: 46, y: 20, w: 28, h: 16 },
  { x: 84, y: 20, w: 28, h: 16 },
];

test('encodePng/decodePng roundtrip preserves RGBA pixels and shape', () => {
  const img = makeImage();
  const png = encodePng(img);
  const dec = decodePng(png);
  assert.equal(dec.width, W);
  assert.equal(dec.height, H);
  assert.equal(dec.data.length, W * H * 4);
  assert.deepEqual(Array.from(dec.data.subarray(0, 64)), Array.from(img.data.subarray(0, 64)));
  for (let i = 0; i < img.data.length; i++) {
    if (dec.data[i] !== img.data[i]) assert.fail(`pixel byte mismatch at ${i}`);
  }
});

test('non-empty textRects: 5px vertical shift yields non-zero ink and inkMass above thresholds (not fake 0)', () => {
  const base = makeImage();
  const shifted = makeImage();
  // Shift the middle text block down by 5px (clear source band first).
  const rx = 46, ry = 20, rw = 28, rh = 16;
  for (let y = ry - 2; y < ry + rh + 8; y++) {
    for (let x = rx - 2; x < rx + rw + 2; x++) {
      const o = (y * W + x) * 4;
      shifted.data[o] = BG[0]; shifted.data[o + 1] = BG[1]; shifted.data[o + 2] = BG[2]; shifted.data[o + 3] = 255;
    }
  }
  for (let y = ry; y < ry + rh; y++) {
    for (let x = rx; x < rx + rw; x++) {
      const s = (y * W + x) * 4;
      const d = ((y + 5) * W + x) * 4;
      shifted.data[d] = base.data[s]; shifted.data[d + 1] = base.data[s + 1];
      shifted.data[d + 2] = base.data[s + 2]; shifted.data[d + 3] = base.data[s + 3];
    }
  }
  const m = measurePixelMetrics(base, shifted, RECTS, {});
  assert.equal(m.measured, true);
  assert.equal(m.textRectCount, 3);
  assert.ok(m.ink > 0.5, `expected ink > 0.5 for 5px shift, got ${m.ink}`);
  assert.ok(m.inkMass > 0.15, `expected inkMass > 0.15 for erased/shifted glyph block, got ${m.inkMass}`);
  const g = evaluateStressGate({ referencePng: base, candidatePng: shifted, textRects: RECTS, pageErrors: 0, boxChannelOk: false });
  assert.equal(g.gatePass, false);
  assert.equal(g.textRectsNonEmpty, true);
  assert.ok(g.failures.some((f) => f.metric === 'ink' || f.metric === 'inkMass'));

  // Self comparison with identical image passes with every metric 0.
  const self = evaluateStressGate({ referencePng: base, candidatePng: base, textRects: RECTS, pageErrors: 0, boxChannelOk: false });
  assert.equal(self.gatePass, true, `self compare failed: ${JSON.stringify(self.reasons)}`);
  assert.equal(self.ink, 0);
  assert.equal(self.inkMass, 0);
  assert.equal(self.paint, 0);
  assert.equal(self.blob, 0);
});

test('empty textRects fails closed (refuses gate pass, metrics stay null/unmeasured)', () => {
  const base = makeImage();
  const changed = makeImage();
  changed.data[((20 * W) + 14) * 4] = 255;
  const g = evaluateStressGate({ referencePng: base, candidatePng: changed, textRects: [], pageErrors: 0, boxChannelOk: false });
  assert.equal(g.gatePass, false);
  assert.equal(g.textRectsNonEmpty, false);
  assert.equal(g.ink, null);
  assert.equal(g.inkMass, null);
  assert.equal(g.paint, null);
  assert.equal(g.blob, null);
  assert.ok(g.reasons.some((r) => r.includes('empty-textRects')));
  assert.ok(g.unmeasured.includes('ink'));
  const m = measurePixelMetrics(base, changed, [], {});
  assert.equal(m.measured, false);
  assert.equal(m.ink, null);
  // normalizeTextRects drops invalid rects, so all-invalid also becomes empty and cannot pass.
  assert.deepEqual(normalizeTextRects([{ x: NaN, y: 0, w: 5, h: 5 }, { x: 0, y: 0, w: 0, h: 10 }, null]), []);
  const gBad = evaluateStressGate({ referencePng: base, candidatePng: base, textRects: [{ x: 0, y: 0, w: 0, h: 0 }], pageErrors: 0, boxChannelOk: false });
  assert.equal(gBad.gatePass, false);
});

test('diff stats and inkMass are non-zero on color-shifted button region (paint/blob channel active)', () => {
  const base = makeImage();
  const tinted = makeImage();
  for (let y = 20; y < 40; y++) {
    for (let x = 8; x < 44; x++) {
      const o = (y * W + x) * 4;
      tinted.data[o] = Math.min(255, tinted.data[o] + 90);
    }
  }
  const stats = computeDiffStats(tinted, base, { tolerance: 0 });
  assert.ok(stats.diffPixels > 0);
  assert.ok(stats.inkMass > 0);
  const g = evaluateStressGate({ referencePng: base, candidatePng: tinted, textRects: RECTS, pageErrors: 0, boxChannelOk: false });
  assert.equal(g.gatePass, false);
  assert.ok(g.paint > 0 || g.blob > 0 || g.inkMass > 0.15, `expected paint/blob/inkMass failure, got paint=${g.paint} blob=${g.blob} inkMass=${g.inkMass}`);
});
