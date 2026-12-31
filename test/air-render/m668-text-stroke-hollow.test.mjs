import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  INSTANCE_FLAGS,
  INSTANCE_FLAGS_KNOWN_MASK,
  MAIN_FRAGMENT_SHADER,
} from '../../src/air-render/shaders.mjs';
import {
  createInstanceFields,
  RenderBatcher,
} from '../../src/air-render/batch.mjs';
import {
  packRenderPlan,
  renderPlanItemToInstanceFields,
} from '../air-runtime/oracle/render-plan-oracle.mjs';
import {
  createGlyphAtlas,
  emitGlyphQuads,
} from '../../src/air-font/glyph-atlas.mjs';
import {
  INSTANCE_ATTRIBS,
  INSTANCE_STRIDE_FLOATS,
  RENDER_KIND,
} from '../../src/air-contracts/instance-layout.mjs';

const PI = 3.14159265;
const RING_ANGLES = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => (i * Math.PI) / 4);

const clamp01 = (v) => (v < 0 ? 0 : (v > 1 ? 1 : v));

// GLSL source fragments mirrored by sampleStrokeFragment below; checked by the contract test
// so the CPU replica cannot silently drift from the shipped shader.
const GLSL_FORMULA_FRAGMENTS = Object.freeze([
  'float halfW = strokeW * 0.5;',
  'float soft = clamp(sdfRadius, 0.5, 1.0);',
  'float tapR = max(halfW + soft * 0.5, 1.0);',
  'vec2 uvSpan = vUVRect.zw - vUVRect.xy;',
  'vec2 uvDir = vec2(uvSpan.x, (flags & FLAG_UV_FLIP_Y) != 0 ? -uvSpan.y : uvSpan.y);',
  'vec2 pxToUv = uvDir / max(vSizePx.xy, vec2(1.0));',
  'vec4 covCh = coverageFromR ? vec4(1.0, 0.0, 0.0, 0.0) : vec4(0.0, 0.0, 0.0, 1.0);',
  'float avgCov = clamp(ringSum * 0.125, 0.0, 1.0);',
  'float dist = tapR * cos(avgCov * 3.14159265);',
  'float fillCov = clamp(texel.a, 0.0, 1.0);',
  'float strokeCov = clamp(0.5 - (abs(dist) - halfW) / soft, 0.0, 1.0);',
  'vec4 strokePremul = vec4(vBorderColor.rgb * vBorderColor.a, vBorderColor.a) * strokeCov;',
  'vec4 fillPremul = gradFill ? glyphGradientPremul(vLayoutPx, flags) * fillCov : toPremul(vColor) * fillCov;', // M820 gradient-aware fill (solid path preserved)
  'vec4 outC = (fillPremul + strokePremul * (1.0 - fillPremul.a)) * strokeBoxCov * clipCov;', // M820 gradient-aware box cov (== covOuter when solid)
]);

function makeR8Page(width, height, fillFn) {
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      data[y * width + x] = Math.round(clamp01(fillFn(x + 0.5, y + 0.5)) * 255);
    }
  }
  return { width, height, format: 'r8', data };
}

function makeRgba8Page(width, height, coverageFn, tint = [0, 1, 0]) {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const o = (y * width + x) * 4;
      // Deliberately non-white RGB so a wrong .r channel read is obvious.
      data[o] = Math.round(tint[0] * 255);
      data[o + 1] = Math.round(tint[1] * 255);
      data[o + 2] = Math.round(tint[2] * 255);
      data[o + 3] = Math.round(clamp01(coverageFn(x + 0.5, y + 0.5)) * 255);
    }
  }
  return { width, height, format: 'rgba8', data };
}

function sampleChannel(page, u, v, fromR) {
  const { width, height, data } = page;
  const x = clamp01(u) * width - 0.5;
  const y = clamp01(v) * height - 0.5;
  const x0 = Math.max(0, Math.min(width - 1, Math.floor(x)));
  const y0 = Math.max(0, Math.min(height - 1, Math.floor(y)));
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const fx = clamp01(x - x0);
  const fy = clamp01(y - y0);
  const ch = fromR ? 0 : 3;
  const stride = page.format === 'r8' ? 1 : 4;
  const p00 = data[(y0 * width + x0) * stride + ch] / 255;
  const p10 = data[(y0 * width + x1) * stride + ch] / 255;
  const p01 = data[(y1 * width + x0) * stride + ch] / 255;
  const p11 = data[(y1 * width + x1) * stride + ch] / 255;
  return (p00 * (1 - fx) + p10 * fx) * (1 - fy) + (p01 * (1 - fx) + p11 * fx) * fy;
}

// CPU replica of the GLYPH_STROKE branch in MAIN_FRAGMENT_SHADER for one quad pixel.
// Pixel is given by quadUv (0..1 within quad) and instance fields from batch/packers.
function sampleStrokeFragment(page, fields, quadUv, uDpr = 1, covOuter = 1, overrides = null) {
  const kind = Math.round(fields.aParams[0]);
  const flags = Math.round(fields.aParams[3]);
  assert.equal(kind, RENDER_KIND.GLYPH);
  assert.notEqual(flags & INSTANCE_FLAGS.GLYPH_STROKE, 0);

  const vUVRect = fields.aUVRect;
  const vSizePx = [fields.aPosSize[2] * uDpr, fields.aPosSize[3] * uDpr];
  const vExtra = fields.aExtra;
  const vBorderColor = fields.aBorderColor;
  const vColor = fields.aColor;

  const coverageFromR = (flags & INSTANCE_FLAGS.ALPHA_FROM_R) !== 0
    || (kind === RENDER_KIND.GLYPH && (flags & INSTANCE_FLAGS.GLYPH_RGBA) === 0);

  const uvCoord = (flags & INSTANCE_FLAGS.UV_FLIP_Y) !== 0
    ? [quadUv[0], 1 - quadUv[1]]
    : quadUv;
  const uv = [
    vUVRect[0] + uvCoord[0] * (vUVRect[2] - vUVRect[0]),
    vUVRect[1] + uvCoord[1] * (vUVRect[3] - vUVRect[1]),
  ];

  const sampleAt = (uvX, uvY) => {
    const raw = sampleChannel(page, uvX, uvY, coverageFromR);
    if (!coverageFromR) return raw; // rgba8 path uses texel.a
    return raw; // r8 path: coverageFromR sets texel = vec4(1,1,1,texel.r)
  };
  const texelA = coverageFromR ? sampleAt(uv[0], uv[1]) : sampleChannel(page, uv[0], uv[1], false);

  const strokeW = Math.max(vExtra[0] * uDpr, 0.0);
  const sdfRadius = Math.max(vExtra[1] * uDpr, 0.0001);
  const halfW = strokeW * 0.5;
  const soft = Math.min(Math.max(sdfRadius, 0.5), 1.0);
  const tapR = Math.max(halfW + soft * 0.5, 1.0);
  const uvSpan = [vUVRect[2] - vUVRect[0], vUVRect[3] - vUVRect[1]];
  const uvDir = [
    uvSpan[0],
    (flags & INSTANCE_FLAGS.UV_FLIP_Y) !== 0 ? -uvSpan[1] : uvSpan[1],
  ];
  const pxToUv = [
    uvDir[0] / Math.max(vSizePx[0], 1.0),
    uvDir[1] / Math.max(vSizePx[1], 1.0),
  ];
  // covCh = coverageFromR ? (1,0,0,0) : (0,0,0,1); texel channels are (1,1,1,texel.r) for R8.
  const covOf = (dx, dy) => {
    const su = uv[0] + dx * pxToUv[0];
    const sv = uv[1] + dy * pxToUv[1];
    return coverageFromR
      ? clamp01(sampleChannel(page, su, sv, true))
      : clamp01(sampleChannel(page, su, sv, false));
  };
  const offsets = [
    [tapR, 0],
    [-tapR, 0],
    [0, tapR],
    [0, -tapR],
    [tapR * 0.70710678, tapR * 0.70710678],
    [-tapR * 0.70710678, tapR * 0.70710678],
    [tapR * 0.70710678, -tapR * 0.70710678],
    [-tapR * 0.70710678, -tapR * 0.70710678],
  ];
  const ringSum = offsets.reduce((sum, [dx, dy]) => sum + covOf(dx, dy), 0);
  const avgCov = clamp01(ringSum * 0.125);
  const dist = tapR * Math.cos(avgCov * PI);
  const fillCov = clamp01(texelA);
  const strokeCov = overrides && overrides.legacyStrokeCov
    ? Math.max(fillCov, clamp01(texelA + strokeW / sdfRadius * 0.5))
    : clamp01(0.5 - (Math.abs(dist) - halfW) / soft);

  const strokePremul = [
    vBorderColor[0] * vBorderColor[3] * strokeCov,
    vBorderColor[1] * vBorderColor[3] * strokeCov,
    vBorderColor[2] * vBorderColor[3] * strokeCov,
    vBorderColor[3] * strokeCov,
  ];
  const fillPremul = [
    vColor[0] * vColor[3] * fillCov,
    vColor[1] * vColor[3] * fillCov,
    vColor[2] * vColor[3] * fillCov,
    vColor[3] * fillCov,
  ];
  return [0, 1, 2, 3].map((i) => (
    fillPremul[i] + strokePremul[i] * (1 - fillPremul[3])
  ) * covOuter);
}

function overBg(premul, bg) {
  return [0, 1, 2].map((i) => premul[i] + bg[i] * (1 - premul[3]));
}

const BRICK_STROKE = {
  width: 1.6,
  color: { r: 237 / 255, g: 245 / 255, b: 250 / 255, a: 0.75 },
};
const BRICK_STROKE_ARR = [237 / 255, 245 / 255, 250 / 255, 0.75];
const BG = [20 / 255, 24 / 255, 32 / 255];

test('M668 shader contract: contour-band GLSL fragments present, legacy additive inflation absent', () => {
  for (const frag of GLSL_FORMULA_FRAGMENTS) {
    assert.ok(MAIN_FRAGMENT_SHADER.includes(frag), `missing GLSL fragment: ${frag}`);
  }
  assert.equal(MAIN_FRAGMENT_SHADER.includes('inflatedCov'), false);
  assert.equal(MAIN_FRAGMENT_SHADER.includes('strokeW / sdfRadius * 0.5'), false);
  assert.equal(
    MAIN_FRAGMENT_SHADER.includes('(texel.a - 0.5) / sdfRadius + 0.5, 0.0, 1.0);'),
    false,
    'M613 P1-1 regression guard: SDF-remapped fill term stays absent',
  );
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float fillCov = clamp(texel.a, 0.0, 1.0);'));
  // Flag bit 6 and instance layout contract intact (44-float stride, known-mask covers bit 6).
  assert.equal(INSTANCE_FLAGS.GLYPH_STROKE, 64);
  assert.equal(INSTANCE_FLAGS_KNOWN_MASK & INSTANCE_FLAGS.GLYPH_STROKE, INSTANCE_FLAGS.GLYPH_STROKE);
});

test('M668 transparent fill (.title-outline): hollow outlines on background, zero grey box', () => {
  // Build a synthetic glyph cell mimicking a square outline character ("口"-like): outer
  // 28x28 ring of thickness 5px inside a 32x32 R8 cell (cell padding at borders), plus a
  // second identical cell placed beside it on the page to model adjacent shelf cells.
  const pageW = 128;
  const pageH = 64;
  const cellX0 = 2;
  const cellY0 = 2;
  const cellW = 32;
  const cellH = 32;
  const cell2X0 = 38; // second cell with 4px gap after cell 1 (2px padding each side)
  const glyphCoverage = (lx, ly) => {
    const inOuter = lx >= 2 && lx < 30 && ly >= 2 && ly < 30;
    const inInner = lx >= 7 && lx < 25 && ly >= 7 && ly < 25;
    return inOuter && !inInner ? 1 : 0;
  };
  const page = makeR8Page(pageW, pageH, (x, y) => {
    const c1 = x - cellX0;
    const y1 = y - cellY0;
    if (c1 >= 0 && c1 < cellW && y1 >= 0 && y1 < cellH) return glyphCoverage(c1, y1);
    const c2 = x - cell2X0;
    if (c2 >= 0 && c2 < cellW && y1 >= 0 && y1 < cellH) return glyphCoverage(c2, y1);
    return 0;
  });

  // emitGlyphQuads expands quad by width on all sides -> w=35.2, h=35.2 starting at cellX0-1.6.
  const quadRect = [cellX0 - 1.6, cellY0 - 1.6, cellW + 3.2, cellH + 3.2];
  const quadUvs = [
    quadRect[0] / pageW,
    quadRect[1] / pageH,
    (quadRect[0] + quadRect[2]) / pageW,
    (quadRect[1] + quadRect[3]) / pageH,
  ];
  const f = createInstanceFields({
    kind: RENDER_KIND.GLYPH,
    rect: quadRect,
    color: [0, 0, 0, 0],
    textStroke: BRICK_STROKE,
    uvRect: quadUvs,
  });
  assert.deepEqual(f.aColor, [0, 0, 0, 0]);
  assert.equal(f.aParams[3] & INSTANCE_FLAGS.GLYPH_STROKE, INSTANCE_FLAGS.GLYPH_STROKE);

  const renderAtLocal = (px, py, overrides = null) => {
    const u = (px - quadRect[0]) / quadRect[2];
    const v = (py - quadRect[1]) / quadRect[3];
    const premul = sampleStrokeFragment(page, f, [u, v], 1, 1, overrides);
    return { alpha: premul[3], screen: overBg(premul, BG) };
  };

  // 1) Padding far from contour (0.2px from quad edge = 1.4px outside cell edge) must be
  //    exact background (zero alpha) — the grey box is gone.
  for (const [px, py] of [
    [quadRect[0] + 0.2, quadRect[1] + 0.2],
    [quadRect[0] + quadRect[2] - 0.2, quadRect[1] + 0.2],
    [quadRect[0] + 0.2, quadRect[1] + quadRect[3] - 0.2],
    [quadRect[0] + quadRect[2] - 0.2, quadRect[1] + quadRect[3] - 0.2],
  ]) {
    const res = renderAtLocal(px, py);
    assert.ok(res.alpha < 1e-6, `padding corner must be transparent, got alpha ${res.alpha}`);
    for (let i = 0; i < 3; i += 1) assert.ok(Math.abs(res.screen[i] - BG[i]) < 1e-6);
  }

  // 2) Deep inside the hollow interior (character center, cell local (16, 16)) is exact background.
  const center = renderAtLocal(cellX0 + 16, cellY0 + 16);
  assert.ok(center.alpha < 1e-6, `glyph hollow center must be transparent, got alpha ${center.alpha}`);

  // 3) On the stroke band around the outer contour (local x = 1.8, y = 16) stroke is visible
  //    in the light-grey stroke color (~237,245,250 at a=0.75 -> brighter than background).
  const band = renderAtLocal(cellX0 + 1.8, cellY0 + 16);
  assert.ok(band.alpha > 0.4, `stroke contour should be visible, got alpha ${band.alpha}`);
  assert.ok(band.screen[0] > BG[0] + 0.3 && band.screen[2] > band.screen[0]);

  // 4) Mutation teeth: the old additive formula fails the conditions above on this very page:
  //    grey-box corner tint appears, and the interior of the 5px ink bar is solid stroke color
  //    right out to the inner contour (inner margin at x=7.5 is filled too).
  const legacyCorner = renderAtLocal(quadRect[0] + 0.2, quadRect[1] + 0.2, { legacyStrokeCov: true });
  assert.ok(legacyCorner.alpha > 0.3, 'legacy formula reproduced grey-box corner tint');
  const legacyBarInnerEdge = renderAtLocal(cellX0 + 6.5, cellY0 + 16, { legacyStrokeCov: true });
  assert.ok(legacyBarInnerEdge.alpha > 0.6, 'legacy formula filled bar inner edge solid');
  // Fixed shader paints only the band around both contours (c=2 outer, c=7 inner of the left bar);
  // between the band inner edge (c=7+1.55=8.55) and the counter there is clean background:
  assert.ok(renderAtLocal(cellX0 + 10.5, cellY0 + 16).alpha < 1e-6);

  // 5) Column profile across left bar: [background ... stroke peak ... background ...]
  const profile = [];
  for (let px = quadRect[0] + 0.5; px < cellX0 + 11; px += 0.5) {
    profile.push(renderAtLocal(px, cellY0 + 16).alpha);
  }
  assert.ok(Math.max(...profile) > 0.6, 'profile reaches strong stroke coverage');
  assert.equal(profile[0], 0, 'profile starts at zero alpha in outer margin');
  // Hollow gap after left bar (local x = 10..11 is outside band): alpha drops back to 0.
  const afterBar = renderAtLocal(cellX0 + 10.5, cellY0 + 16);
  assert.ok(afterBar.alpha < 1e-6, `inner margin past stroke band must be transparent, got ${afterBar.alpha}`);
});

test('M668 opaque fill + stroke: stroke drawn under fill, interior pure fill color, no outer halo leak', () => {
  const pageW = 64;
  const pageH = 64;
  // Solid circle radius 10 centered at (32, 32), anti-aliased edge over 1px.
  const page = makeR8Page(pageW, pageH, (x, y) => clamp01(10.5 - Math.hypot(x - 32, y - 32)));
  const quad = [14, 14, 36, 36];
  const f = createInstanceFields({
    kind: RENDER_KIND.GLYPH,
    rect: quad,
    color: [1, 0, 0, 1],
    textStroke: { width: 4, color: [1, 1, 1, 1] },
    uvRect: [quad[0] / pageW, quad[1] / pageH, (quad[0] + quad[2]) / pageW, (quad[1] + quad[3]) / pageH],
  });
  const pxAt = (x, y) => {
    const premul = sampleStrokeFragment(page, f, [(x - quad[0]) / quad[2], (y - quad[1]) / quad[3]]);
    return overBg(premul, BG).map((v) => +v.toFixed(4));
  };
  // Interior (32,32): pure red fill, stroke invisible under opaque fill.
  assert.deepEqual(pxAt(32, 32), [1, 0, 0]);
  assert.deepEqual(pxAt(28, 32), [1, 0, 0]);
  // Outer ring outside the ink contour (x=42.5 -> radius 10.5 device px from center, texelA=0
  // while within halfW=2 of contour): pure white stroke over background.
  const ring = pxAt(42.5, 32);
  assert.ok(ring[0] > 0.95 && ring[1] > 0.7 && ring[2] > 0.7, `outer stroke ring visible: ${ring}`);
  // Far outside (20,32 -> radius 12 from center, beyond halfW=2 + soft): background only.
  const outside = pxAt(18, 32);
  assert.ok(Math.abs(outside[0] - BG[0]) < 1e-3 && Math.abs(outside[1] - BG[1]) < 1e-3);
});

test('M668 channel & UV flip correctness: RGBA8 uses .a (GLYPH_RGBA), R8 uses .r, UV_FLIP_Y flips taps', () => {
  // Asymmetric coverage: ink occupies bottom half (y >= 32) of a 64x64 page.
  const covFn = (x, y) => (y >= 32 ? 1 : 0);
  const r8 = makeR8Page(64, 64, covFn);
  const rgba = makeRgba8Page(64, 64, covFn, [1, 0, 0]); // .r = 1 everywhere!

  const makeF = (extraFlags) => createInstanceFields({
    kind: RENDER_KIND.GLYPH,
    rect: [16, 16, 32, 32],
    color: [0, 0, 0, 0],
    textStroke: { width: 4, color: [1, 1, 1, 1] },
    uvRect: [0, 0, 1, 1],
    flags: extraFlags,
  });

  const rgbaF = makeF(INSTANCE_FLAGS.GLYPH_RGBA);
  const r8F = makeF(0);
  // Pixel at y=16 (top edge of quad, right on contour v=0.5): both must see contour and draw stroke.
  const rgbaMid = sampleStrokeFragment(rgba, rgbaF, [0.5, 0.5], 1, 1);
  const r8Mid = sampleStrokeFragment(r8, r8F, [0.5, 0.5], 1, 1);
  assert.ok(rgbaMid[3] > 0.5, `RGBA8 reads .a coverage (contour alpha > 0.5): ${rgbaMid}`);
  assert.ok(Math.abs(rgbaMid[3] - r8Mid[3]) < 0.02, `R8 and RGBA8 contour coverage agree: ${rgbaMid[3]} vs ${r8Mid[3]}`);

  // Pixel deep in upper half (v=0.25, 16px above contour): no stroke, transparent.
  const top = sampleStrokeFragment(rgba, rgbaF, [0.5, 0.25], 1, 1);
  assert.ok(top[3] < 1e-6, `upper transparent half stays empty: ${top}`);

  // With UV_FLIP_Y, v=0.25 maps to texture v=0.75 (inside ink). Interior must still be hollow
  // (fill alpha 0) and ring taps must respect flipped Y.
  const flippedF = makeF(INSTANCE_FLAGS.GLYPH_RGBA | INSTANCE_FLAGS.UV_FLIP_Y);
  const flippedTop = sampleStrokeFragment(rgba, flippedF, [0.5, 0.25], 1, 1);
  assert.ok(flippedTop[3] < 1e-6, 'flipped interior is still hollow');
  // With UV_FLIP_Y, v=0.75 maps to texture v=0.25 (16px above contour in texture space) -> also hollow!
  // The contour is still at quad v=0.5. Check symmetry of contour peak under flip.
  const contourFlipped = sampleStrokeFragment(rgba, flippedF, [0.5, 0.5], 1, 1);
  assert.ok(Math.abs(contourFlipped[3] - rgbaMid[3]) < 0.02, 'contour peak invariant under UV_FLIP_Y');

  // Mutation teeth for flip handling: on a slanted contour, quadUv [0.25, 0.375] maps to
  // texture (16, 24) unflipped (contour at x=16 is y=40 -> 16px away -> no stroke) but maps to
  // texture (16, 40) under UV_FLIP_Y (right on contour -> strong stroke).
  const slantCov = (x, y) => clamp01((y - 32 + (x - 32) * 0.5 + 0.5));
  const slantPage = makeRgba8Page(64, 64, slantCov);
  const unflipped = sampleStrokeFragment(slantPage, rgbaF, [0.25, 0.375], 1, 1);
  const flipped = sampleStrokeFragment(slantPage, flippedF, [0.25, 0.375], 1, 1);
  assert.ok(unflipped[3] < 1e-6 && flipped[3] > 0.5,
    `UV_FLIP_Y flips ring-tap lookup (${unflipped[3]} vs ${flipped[3]})`);
});

test('M668 DPR scaling: CSS stroke width invariant across DPR, interior hollow, shader multiplies uDpr', () => {
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float strokeW = max(vExtra.x * uDpr, 0.0);'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float sdfRadius = max(vExtra.y * uDpr, 0.0001);'));
  const page = makeR8Page(128, 64, (x, y) => (x >= 20 && x < 44 ? 1 : 0));
  const f = createInstanceFields({
    kind: RENDER_KIND.GLYPH,
    rect: [17, 0, 38, 38],
    color: [0, 0, 0, 0],
    textStroke: { width: 3, color: [0, 1, 0, 1] },
    uvRect: [17 / 128, 0, (17 + 38) / 128, 38 / 64],
  });
  // Center of quad (texture x=36) is 16 texels from the nearest contour at both DPR 1 and 2.
  const center2 = sampleStrokeFragment(page, f, [0.5, 0.5], 2, 1);
  assert.ok(center2[3] < 1e-6);
  // CSS offset profile from right contour (CSS x=44 -> quadUv.x = (44-17)/38 = 27/38):
  // band is 3 CSS px wide, so CSS width invariance holds (d changes in device px by uDpr and
  // halfW changes by the same factor).
  const contourUvX = 27 / 38;
  for (const cssOffset of [0, 0.8, 1.4, 2.5, 5]) {
    const a1 = sampleStrokeFragment(page, f, [contourUvX + cssOffset / 38, 0.5], 1, 1)[3];
    const a2 = sampleStrokeFragment(page, f, [contourUvX + cssOffset / 38, 0.5], 2, 1)[3];
    assert.ok(Math.abs(a1 - a2) < 0.12, `CSS offset ${cssOffset} similar at DPR1/2: ${a1} vs ${a2}`);
  }
  const onContour = sampleStrokeFragment(page, f, [contourUvX, 0.5], 1, 1)[3];
  const outsideBand = sampleStrokeFragment(page, f, [contourUvX + 5 / 38, 0.5], 1, 1)[3];
  assert.ok(onContour > 0.95 && outsideBand < 1e-6);
});

test('M668 end-to-end: .title-outline style -> emitGlyphQuads -> packRenderPlan & createInstanceFields agree', () => {
  const atlas = createGlyphAtlas({ maxWidth: 256, maxHeight: 128, padding: 2 });
  const cellW = 120;
  const cellH = 120;
  const cellData = new Uint8Array(cellW * cellH);
  for (let y = 0; y < cellH; y += 1) {
    for (let x = 0; x < cellW; x += 1) {
      const edge = x < 10 || x >= cellW - 10 || y < 10 || y >= cellH - 10;
      cellData[y * cellW + x] = edge ? 255 : 0;
    }
  }
  atlas.addGlyph({
    key: 'da', width: cellW, height: cellH, bearingX: 2, baselineY: 100, advancePx: 116, data: cellData,
  });
  atlas.addGlyph({
    key: 'zhuan', width: cellW, height: cellH, bearingX: 2, baselineY: 100, advancePx: 116, data: cellData,
  });
  const lines = [{
    baselineY: 100,
    glyphs: [
      { key: 'da', x: 0, advancePx: 114 },
      { key: 'zhuan', x: 114, advancePx: 114 }, // letter-spacing -.05em overlap
    ],
  }];
  const fill = [0, 0, 0, 0];
  const quads = emitGlyphQuads({
    lines,
    atlas,
    originX: 100,
    originY: 50,
    color: fill,
    textStroke: BRICK_STROKE,
  });
  assert.equal(quads.length, 2);
  for (const q of quads) assert.deepEqual(q.color, [0, 0, 0, 0]);

  const items = quads.map((q) => ({
    kind: RENDER_KIND.GLYPH,
    role: 'glyph',
    rect: [q.x, q.y, q.w, q.h],
    radius: [0, 0, 0, 0],
    color: q.color,
    borderColor: [0, 0, 0, 0],
    borderWidth: 0,
    glyphUvs: [q.u0, q.v0, q.u1, q.v1],
    texOrAtlasPage: q.pageIndex,
    flags: 0,
    opacity: 1,
    extra: [0, 0, 0, 0],
    textStroke: q.textStroke,
  }));

  const packed = packRenderPlan({ items, gradTable: null });
  assert.equal(packed.instanceCount, 2);
  const offExtra = INSTANCE_ATTRIBS.find((a) => a.name === 'aExtra').offsetFloats;
  const offBorder = INSTANCE_ATTRIBS.find((a) => a.name === 'aBorderColor').offsetFloats;
  const offColor = INSTANCE_ATTRIBS.find((a) => a.name === 'aColor').offsetFloats;
  const stride = INSTANCE_STRIDE_FLOATS;
  for (let i = 0; i < 2; i += 1) {
    const base = i * stride;
    const fBatch = createInstanceFields(items[i]);
    const fPlan = renderPlanItemToInstanceFields(items[i]);
    assert.deepEqual(fBatch.aParams, fPlan.aParams);
    assert.deepEqual(fBatch.aExtra, [1.6, 1.0, 0, 0]); // M820 narrowed batch default
    assert.deepEqual(fPlan.aExtra, [1.6, 1.5, 0, 0]); // packRenderPlan still encodes legacy 1.5 (out-of-scope follow-up)
    assert.deepEqual(fBatch.aBorderColor, fPlan.aBorderColor);
    assert.deepEqual(fBatch.aColor, [0, 0, 0, 0]);
    assert.equal(fBatch.aParams[3] & INSTANCE_FLAGS.GLYPH_STROKE, INSTANCE_FLAGS.GLYPH_STROKE);

    // Verify packed buffer slots match fields.
    assert.deepEqual(
      Array.from(packed.buffer.slice(base + offColor, base + offColor + 4)).map((v) => +v.toFixed(6)),
      [0, 0, 0, 0],
    );
    assert.equal(Math.round(packed.buffer[base + 23]) & INSTANCE_FLAGS.GLYPH_STROKE, INSTANCE_FLAGS.GLYPH_STROKE);
    assert.deepEqual(
      Array.from(packed.buffer.slice(base + offExtra, base + offExtra + 4)).map((v) => +v.toFixed(6)),
      [1.6, 1.5, 0, 0], // packRenderPlan legacy default (see above)
    );
    for (let k = 0; k < 4; k += 1) {
      assert.ok(Math.abs(packed.buffer[base + offBorder + k] - BRICK_STROKE_ARR[k]) < 1e-6);
    }
  }

  // Non-stroked sibling glyph stays legacy-clean (flags 0, extra zero, border zero).
  const plain = createInstanceFields({
    kind: RENDER_KIND.GLYPH,
    rect: [200, 50, 120, 120],
    color: [1, 0.69, 0.23, 1],
    uvRect: [0, 0, 0.5, 0.5],
  });
  assert.equal(plain.aParams[3], 0);
  assert.deepEqual(plain.aExtra, [0, 0, 0, 0]);
  assert.deepEqual(plain.aBorderColor, [0, 0, 0, 0]);
});

test('M668 hygiene and perf: LF, no node: imports, linear 2000-instance batching', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = fs.readFileSync(path.join(here, '../../src/air-render/shaders.mjs'), 'utf8');
  assert.ok(!src.includes('\r'), 'shaders.mjs stays LF');
  assert.ok(!/^import[^;]*node:/m.test(src), 'no node: imports in air-render sources');

  const specs = [];
  for (let i = 0; i < 2000; i += 1) {
    specs.push({
      kind: RENDER_KIND.GLYPH,
      rect: [i, 0, 30, 30],
      color: [0, 0, 0, 0],
      uvRect: [0, 0, 0.1, 0.1],
      textStroke: BRICK_STROKE,
    });
  }
  const t0 = Date.now();
  const out = new RenderBatcher().batch(specs);
  const elapsed = Date.now() - t0;
  assert.equal(out.count, 2000);
  assert.ok(elapsed < 2000, `2000-instance batch took ${elapsed}ms (quadratic suspected)`);
});
