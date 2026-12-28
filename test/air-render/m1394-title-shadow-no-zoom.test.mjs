import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createInstanceFields,
  expandGlyphTextShadowSpecs,
  textShadowGaussianTaps,
  MAX_TEXT_SHADOW_BLUR_PX,
  TEXT_SHADOW_SPLAT_MIN_BLUR_PX,
  TEXT_SHADOW_SPLAT_TAPS,
} from '../../src/air-render/batch.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { INSTANCE_FLAGS } from '../../src/air-render/shaders.mjs';

const STROKE_BIT = INSTANCE_FLAGS.GLYPH_STROKE;

function closeTo(actual, expected, eps = 1e-6, msg) {
  assert.ok(typeof actual === 'number' && Number.isFinite(actual),
    `${msg || 'value'}: expected finite number, got ${actual}`);
  assert.ok(Math.abs(actual - expected) <= eps,
    `${msg || 'value'}: expected ${expected}, got ${actual} (eps ${eps})`);
}

function closeArray(actual, expected, eps = 1e-6, msg) {
  assert.ok(actual && typeof actual.length === 'number', msg || 'expected array-like');
  assert.equal(actual.length, expected.length, msg);
  for (let i = 0; i < expected.length; i += 1) {
    closeTo(actual[i], expected[i], eps, `${msg || 'array'}[${i}]`);
  }
}

// M1394 survey shape: flippy / fruit-ninja `.title-outline` hollow stroked
// glyph cell with a 36px blur text-shadow. The legacy expansion grew the
// quad rect by blur while keeping uvRect fixed (1.735x magnification) and
// emitted a duplicate hollow GLYPH_STROKE copy.
const TITLE_SPEC = {
  kind: RENDER_KIND.GLYPH,
  rect: [295.4, 257.3, 98, 98],
  uvRect: [0.076, 0, 0.172, 0.096],
  color: [0, 0, 0, 0],
  textStroke: { width: 2, color: [1, 0.796, 0.388, 1] },
  textShadow: [{ x: 0, y: 0, blur: 36, color: [1, 0.796, 0.388, 0.18] }],
};

// Screen-space quad width divided by the fixed atlas UV span is the implied
// page width actually sampled per screen pixel: exact 1:1 coverage keeps it
// equal to the base glyph; enlarged quads with fixed UV inflate it.
function pageWidthFromFields(fields) {
  const uvSpan = Math.abs(fields.aUVRect[2] - fields.aUVRect[0]);
  assert.ok(uvSpan > 0, 'non-zero UV span');
  return fields.aPosSize[2] / uvSpan;
}

function strokeInstanceCount(out) {
  let count = 0;
  for (const spec of out) {
    if ((createInstanceFields(spec).aParams[3] & STROKE_BIT) !== 0) count += 1;
  }
  return count;
}

function compositeAlpha(alphas) {
  return 1 - alphas.reduce((acc, a) => acc * (1 - a), 1);
}

test('M1394 hollow title blur 36: shadow taps stay natural 98x98 (zero magnification), UV fixed, single stroke', () => {
  const out = expandGlyphTextShadowSpecs(TITLE_SPEC);
  assert.equal(out.length, TEXT_SHADOW_SPLAT_TAPS + 1, '24 Gaussian splat taps + single fill');
  assert.equal(out[out.length - 1], TITLE_SPEC, 'hollow fill identity last');
  const baseFields = createInstanceFields(TITLE_SPEC);
  const basePageW = pageWidthFromFields(baseFields);
  assert.ok(Math.abs(basePageW - 98 / 0.096) < 1e-6, 'base implied page width = natural 1:1 sampling');

  // Hollow stroke dedup: exactly one GLYPH_STROKE instance per glyph.
  assert.equal(strokeInstanceCount(out), 1, 'exactly one GLYPH_STROKE instance (0.74/opaque stroke composites once)');
  const fillFields = createInstanceFields(out[out.length - 1]);
  assert.equal(fillFields.aParams[3] & STROKE_BIT, STROKE_BIT, 'the fill carries the single stroke pass');
  assert.equal(fillFields.aExtra[0], 2, 'stroke width verbatim');
  closeArray(fillFields.aColor, [0, 0, 0, 0], 0, 'hollow fill remains transparent');

  const shadowAlphas = [];
  const sigma = 36 / 2;
  for (let i = 0; i < out.length - 1; i += 1) {
    const copy = out[i];
    const f = createInstanceFields(copy);
    assert.equal(f.aParams[3] & STROKE_BIT, 0, `shadow ${i}: flags=0 coverage path, no GLYPH_STROKE`);
    assert.equal(copy.textStroke, undefined, `shadow ${i}: no stroke payload`);
    assert.equal(copy.textShadow, undefined, `shadow ${i}: no recursive textShadow payload`);
    assert.equal(copy.kind, RENDER_KIND.GLYPH, `shadow ${i}: stays GLYPH`);
    closeArray(f.aPosSize.slice(2), [98, 98], 0, `shadow ${i}: natural quad size 98x98 (never enlarged)`);
    closeArray(f.aUVRect, baseFields.aUVRect, 1e-9, `shadow ${i}: uvRect identical to base (no UV stretch)`);
    closeArray(copy.uvRect, TITLE_SPEC.uvRect, 0, `shadow ${i}: source uvRect preserved`);
    closeTo(pageWidthFromFields(f), basePageW, 1e-3, `shadow ${i}: page width unchanged (zero magnification)`);
    // Offset from base center is a Gaussian tap inside the splat radius.
    const centerX = f.aPosSize[0] + f.aPosSize[2] / 2;
    const centerY = f.aPosSize[1] + f.aPosSize[3] / 2;
    const baseCenterX = TITLE_SPEC.rect[0] + TITLE_SPEC.rect[2] / 2;
    const baseCenterY = TITLE_SPEC.rect[1] + TITLE_SPEC.rect[3] / 2;
    const dist = Math.hypot(centerX - baseCenterX, centerY - baseCenterY);
    assert.ok(dist <= 2.2 * sigma + 1e-6, `shadow ${i}: tap inside 2.2*sigma radius`);
    closeArray(f.aColor.slice(0, 3), [1, 0.796, 0.388], 1e-9, `shadow ${i}: tinted with layer rgb`);
    assert.ok(f.aColor[3] > 0 && f.aColor[3] < 0.18, `shadow ${i}: per-tap alpha strictly below layer alpha`);
    shadowAlphas.push(f.aColor[3]);
  }
  // Multiplicative per-tap alphas: full-overlap peak = layerAlpha exactly
  // (never over-bright), while a single tap stays faint.
  const peak = compositeAlpha(shadowAlphas);
  assert.ok(peak <= 0.18 + 1e-6, 'full-overlap peak alpha never exceeds layer alpha');
  closeTo(peak, 0.18, 1e-6, 'full-overlap peak alpha equals layer alpha');
  for (let i = 1; i < shadowAlphas.length; i += 1) {
    assert.ok(shadowAlphas[i] >= shadowAlphas[i - 1] - 1e-12,
      `tap alpha non-decreasing inward (${i})`);
  }
  assert.ok(shadowAlphas[0] < shadowAlphas[12] && shadowAlphas[12] < shadowAlphas[20],
    'outer/middle/inner Gaussian rings strictly ordered');
});

test('M1394 hard shadow blur 0: one sharp natural-size copy at (+3,+4), uvRect unchanged', () => {
  const hardSpec = {
    ...TITLE_SPEC,
    textShadow: [{ x: 3, y: 4, blur: 0, color: [1, 0.796, 0.388, 0.18] }],
  };
  const out = expandGlyphTextShadowSpecs(hardSpec);
  assert.equal(out.length, 2, 'exactly one sharp shadow copy + fill');
  assert.equal(out[1], hardSpec, 'fill identity last');
  assert.equal(strokeInstanceCount(out), 1, 'single GLYPH_STROKE instance');
  const baseFields = createInstanceFields(hardSpec);
  const copy = out[0];
  const f = createInstanceFields(copy);
  closeArray(copy.rect, [295.4 + 3, 257.3 + 4, 98, 98], 1e-9, 'hard copy natural size shifted by (dx,dy)');
  closeArray(f.aPosSize, [298.4, 261.3, 98, 98], 1e-4, 'packed natural quad at (+3,+4)');
  closeTo((f.aPosSize[0] + 49) - (295.4 + 49), 3, 1e-4, 'center shifted x by +3');
  closeTo((f.aPosSize[1] + 49) - (257.3 + 49), 4, 1e-4, 'center shifted y by +4');
  closeArray(f.aUVRect, baseFields.aUVRect, 1e-9, 'uvRect unchanged');
  closeTo(pageWidthFromFields(f), pageWidthFromFields(baseFields), 1e-3, 'page width unchanged');
  assert.equal(f.aParams[3] & STROKE_BIT, 0, 'hard shadow carries no stroke bit');
  closeArray(f.aColor, [1, 0.796, 0.388, 0.18], 1e-9, 'hard shadow alpha = layer alpha');

  // Sub-half-pixel positive blur collapses to the same single sharp copy.
  const tiny = expandGlyphTextShadowSpecs({
    ...TITLE_SPEC,
    textShadow: [{ x: 3, y: 4, blur: TEXT_SHADOW_SPLAT_MIN_BLUR_PX * 0.5, color: [1, 0.796, 0.388, 0.18] }],
  });
  assert.equal(tiny.length, 2, 'sub-half-pixel blur: single sharp copy');
  closeArray(tiny[0].rect, [298.4, 261.3, 98, 98], 1e-9, 'tiny blur keeps natural size at layer offset');
});

test('M1394 blur 4: Gaussian splat, no legacy rect growth (natural 98x98 everywhere)', () => {
  const spec = {
    ...TITLE_SPEC,
    textShadow: [{ x: 5, y: -3, blur: 4, color: [1, 0.796, 0.388, 0.18] }],
  };
  const out = expandGlyphTextShadowSpecs(spec);
  assert.equal(out.length, TEXT_SHADOW_SPLAT_TAPS + 1, '24 Gaussian taps + fill');
  const baseFields = createInstanceFields(spec);
  const basePageW = pageWidthFromFields(baseFields);
  const sigma = 4 / 2;
  const alphas = [];
  for (let i = 0; i < out.length - 1; i += 1) {
    const f = createInstanceFields(out[i]);
    closeArray(f.aPosSize.slice(2), [98, 98], 0, `blur=4 tap ${i}: natural quad size`);
    closeArray(f.aUVRect, baseFields.aUVRect, 1e-9, `blur=4 tap ${i}: uvRect fixed`);
    closeTo(pageWidthFromFields(f), basePageW, 1e-3, `blur=4 tap ${i}: zero magnification`);
    const dx = (f.aPosSize[0] + 49) - (295.4 + 49) - 5;
    const dy = (f.aPosSize[1] + 49) - (257.3 + 49) + 3;
    assert.ok(Math.hypot(dx, dy) <= 2.2 * sigma + 1e-5, `blur=4 tap ${i}: inside 2.2*sigma`);
    alphas.push(f.aColor[3]);
  }
  closeTo(compositeAlpha(alphas), 0.18, 1e-6, 'blur=4 composite peak alpha = layer alpha');
});

test('M1397 non-hollow stroke + shadow: single combined stroke pass, no duplicate hollow stroke copy', () => {
  const spec = {
    kind: RENDER_KIND.GLYPH,
    rect: [10, 20, 30, 34],
    uvRect: [0, 0, 0.25, 0.25],
    color: [1, 1, 1, 1],
    textStroke: { width: 2, color: [0, 1, 0, 1] },
    textShadow: [{ x: 0, y: 0, blur: 12, color: [0, 0, 0, 0.5] }],
  };
  const out = expandGlyphTextShadowSpecs(spec);
  assert.equal(out.length, TEXT_SHADOW_SPLAT_TAPS + 1, '24 taps + fill only');
  assert.equal(out[out.length - 1], spec, 'fill identity last');
  assert.equal(strokeInstanceCount(out), 1, 'exactly one GLYPH_STROKE instance');
  for (const shadow of out.slice(0, -1)) {
    const f = createInstanceFields(shadow);
    assert.equal(f.aParams[3] & STROKE_BIT, 0, 'shadow tap no stroke');
    closeArray(f.aPosSize.slice(2), [30, 34], 0, 'shadow tap natural quad size');
  }
  const fillFields = createInstanceFields(spec);
  assert.equal(fillFields.aParams[3] & STROKE_BIT, STROKE_BIT, 'fill carries the single stroke pass');
  closeArray(fillFields.aColor, [1, 1, 1, 1], 0, 'fill color intact');
});

test('M1397 textShadowGaussianTaps: normalized weights, exact peak alpha, deterministic bounded kernel', () => {
  for (const blur of [NaN, Infinity, -5, 0, undefined, null, 'x']) {
    const single = textShadowGaussianTaps(blur, 0.5);
    assert.equal(single.length, 1, `blur ${String(blur)}: single sharp copy`);
    assert.deepEqual(single[0], { dx: 0, dy: 0, alphaFactor: 0.5 }, `blur ${String(blur)}: sharp offset 0 alpha`);
  }
  const below = textShadowGaussianTaps(TEXT_SHADOW_SPLAT_MIN_BLUR_PX - 1e-6, 0.5);
  assert.equal(below.length, 1, 'sub-threshold positive blur stays a single sharp copy');
  assert.deepEqual(below[0], { dx: 0, dy: 0, alphaFactor: 0.5 });
  const atThreshold = textShadowGaussianTaps(TEXT_SHADOW_SPLAT_MIN_BLUR_PX, 0.5);
  assert.equal(atThreshold.length, TEXT_SHADOW_SPLAT_TAPS, 'threshold blur uses the full 24-tap kernel');

  for (const blur of [0.5, 4, 18, 36, 38, 256]) {
    for (const alpha of [0.18, 0.1, 0.3, 0.5, 0.74, 1]) {
      const taps = textShadowGaussianTaps(blur, alpha);
      assert.equal(taps.length, TEXT_SHADOW_SPLAT_TAPS, `blur ${blur}: 24 taps`);
      const sigma = blur / 2;
      let sumDx = 0;
      let sumDy = 0;
      let maxR = 0;
      for (const tap of taps) {
        assert.ok(Number.isFinite(tap.dx) && Number.isFinite(tap.dy) && Number.isFinite(tap.alphaFactor));
        assert.ok(tap.alphaFactor > 0 && tap.alphaFactor <= alpha + 1e-12, 'tap alpha in (0, layerAlpha]');
        const dist = Math.hypot(tap.dx, tap.dy);
        maxR = Math.max(maxR, dist);
        assert.ok(dist <= 2.2 * sigma + 1e-9, 'tap inside 2.2*sigma');
        sumDx += tap.dx;
        sumDy += tap.dy;
      }
      closeTo(maxR, 2 * sigma, Math.max(1e-9, sigma * 1e-9), 'outer ring at 2*sigma');
      closeTo(sumDx, 0, Math.max(1e-9, sigma * 1e-9), 'kernel x-symmetric');
      closeTo(sumDy, 0, Math.max(1e-9, sigma * 1e-9), 'kernel y-symmetric');
      const peak = 1 - taps.reduce((acc, tap) => acc * (1 - tap.alphaFactor), 1);
      assert.ok(peak <= alpha + 1e-6, `blur ${blur} alpha ${alpha}: peak never over-bright`);
      closeTo(peak, alpha, 1e-6, `blur ${blur} alpha ${alpha}: exact peak alpha`);
    }
  }
  // Deterministic and clamped to MAX_TEXT_SHADOW_BLUR_PX.
  assert.deepEqual(textShadowGaussianTaps(36, 0.18), textShadowGaussianTaps(36, 0.18));
  const huge = textShadowGaussianTaps(1e9, 0.5);
  const clampedMax = Math.max(...huge.map((tap) => Math.hypot(tap.dx, tap.dy)));
  closeTo(clampedMax, 2 * (MAX_TEXT_SHADOW_BLUR_PX / 2), 1e-6, 'blur clamped to MAX_TEXT_SHADOW_BLUR_PX');
  // Zero layer alpha emits a single zero-alpha copy rather than 24 invisible taps.
  const zeroAlpha = textShadowGaussianTaps(36, 0);
  assert.equal(zeroAlpha.length, 1);
  assert.equal(zeroAlpha[0].alphaFactor, 0);
});
