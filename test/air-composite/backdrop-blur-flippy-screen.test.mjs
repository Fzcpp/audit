import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL, approxArray, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';

function installTrackingGetUniform(env) {
  // The shared mock GL delegates uniform storage to program.uniformValues
  // but exposes no getUniform (real WebGL2 always does). Wrap it here with
  // an in-test getUniform that tracks what uniform1i actually uploaded, so
  // the required-uniform readback has real state to verify against.
  const gl = (env && env.gl) || env;
  const realUniform1i = gl.uniform1i.bind(gl);
  gl.uniform1i = (loc, v) => {
    const recorded = realUniform1i(loc, v);
    if (loc && loc.program && loc.name) loc.program.uniformValues.set(loc.name, v);
    return recorded;
  };
  gl.getUniform = (program, loc) => (loc && loc.program && loc.program.uniformValues.has(loc.name)
    ? loc.program.uniformValues.get(loc.name)
    : undefined);
  return env;
}

const blurMod = await import(srcModuleUrl('blur.mjs'));
const backdropMod = await import(srcModuleUrl('backdrop-blur-pass.mjs'));

const {
  buildSeparableKernel,
  shaderSources,
  runBackdropPass,
  computeBackdropComposite,
} = blurMod;
const { createBackdropBlurPass } = backdropMod;

// flippy-knife `.screen`: radial-gradient(..., rgba(12,22,32,.72), rgba(6,10,16,.94))
// with backdrop-filter: blur(5px). Tints are straight RGBA; rgb is 0..255 input.
const FLIPPY_SCREEN_TINT_START = [12 / 255, 22 / 255, 32 / 255, 0.72];
const FLIPPY_SCREEN_TINT_END = [6 / 255, 10 / 255, 16 / 255, 0.94];
const FLIPPY_SCREEN_ITEM = Object.freeze({
  kind: 8, // RENDER_KIND.BACKDROP_BLUR
  role: 'backdrop-blur',
  nodeId: 11,
  bounds: [0, 0, 390, 844],
  rect: [0, 0, 390, 844],
  radius: 0,
  blur: 5,
  opacity: 1,
  clipRect: null,
});

function requirePremultipliedHelpers() {
  for (const name of ['premultiplyRgba', 'unpremultiplyRgba', 'blurPremultipliedSample']) {
    assert.equal(typeof blurMod[name], 'function', `blur.mjs must export pure helper ${name}`);
  }
  return {
    premultiplyRgba: blurMod.premultiplyRgba,
    unpremultiplyRgba: blurMod.unpremultiplyRgba,
    blurPremultipliedSample: blurMod.blurPremultipliedSample,
  };
}

function assertUnitRgba(rgba, label) {
  assert.equal(rgba.length, 4, `${label}: 4 channels`);
  for (let i = 0; i < 4; i += 1) {
    assert.ok(Number.isFinite(rgba[i]), `${label}[${i}] finite, got ${rgba[i]}`);
    assert.ok(rgba[i] >= 0 && rgba[i] <= 1, `${label}[${i}] within [0,1], got ${rgba[i]}`);
  }
}

function assertByteRgba(rgba255, label) {
  assert.equal(rgba255.length, 4, `${label}: 4 channels`);
  for (let i = 0; i < 4; i += 1) {
    assert.ok(Number.isFinite(rgba255[i]), `${label}[${i}] finite, got ${rgba255[i]}`);
    assert.ok(rgba255[i] >= 0 && rgba255[i] <= 255, `${label}[${i}] within [0,255], got ${rgba255[i]}`);
  }
}

// Straight-alpha blur WITHOUT alpha weighting: the classic bug that blends
// transparent-black texels (0,0,0,0) into the RGB of neighbours.
function straightBlurNaive(taps) {
  let total = 0;
  for (const tap of taps) total += tap.weight;
  const out = [0, 0, 0, 0];
  for (const tap of taps) {
    const w = tap.weight / total;
    for (let i = 0; i < 4; i += 1) out[i] += tap.rgba[i] * w;
  }
  return out;
}

// Straight blur followed by a late premultiply: dark halo (unpremultiplied
// edge colour collapses toward black while alpha stays high).
function premultiplyAfterStraightBlur(taps) {
  const straight = straightBlurNaive(taps);
  return [straight[0] * straight[3], straight[1] * straight[3], straight[2] * straight[3], straight[3]];
}

// 2D separable gaussian over a unit-RGBA texel grid using the exported
// premultiplied-alpha sampling helper (texel coordinates clamped to the grid).
function blurGridPremultiplied(grid, width, height, kernel) {
  const { blurPremultipliedSample } = requirePremultipliedHelpers();
  const radius = (kernel.length - 1) >> 1;
  const out = new Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const taps = [];
      for (let dy = -radius; dy <= radius; dy += 1) {
        const sy = Math.min(height - 1, Math.max(0, y + dy));
        for (let dx = -radius; dx <= radius; dx += 1) {
          const sx = Math.min(width - 1, Math.max(0, x + dx));
          const weight = kernel[dy + radius] * kernel[dx + radius];
          taps.push({ rgba: grid[sy * width + sx], weight });
        }
      }
      out[y * width + x] = blurPremultipliedSample(taps);
    }
  }
  return out;
}

function stripGlslComments(source) {
  return String(source).replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
}

test('flippy screen blur: white square on transparent black never darkens into a halo (pure CPU premultiplied kernel)', () => {
  const { unpremultiplyRgba } = requirePremultipliedHelpers();
  const width = 19;
  const height = 19;
  const grid = new Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const inside = x >= 5 && x <= 13 && y >= 5 && y <= 13;
      grid[y * width + x] = inside ? [1, 1, 1, 1] : [0, 0, 0, 0];
    }
  }
  const kernel = buildSeparableKernel(1.5, 3);
  const blurred = blurGridPremultiplied(grid, width, height, kernel);

  for (let i = 0; i < blurred.length; i += 1) {
    assertUnitRgba(blurred[i], `blurred[${i}]`);
    assertByteRgba(blurred[i].map((v) => v * 255), `blurredBytes[${i}]`);
    const [r, g, b, a] = blurred[i];
    // Premultiplied alpha invariant: rgb never exceeds alpha.
    assert.ok(r <= a + 1e-12 && g <= a + 1e-12 && b <= a + 1e-12, `texel ${i}: rgb (${r},${g},${b}) must be <= alpha ${a}`);
    if (a > 1e-9) {
      // White shape on transparent black: every covered texel must stay white
      // once unpremultiplied (a dark halo would drop this below 1).
      const straight = unpremultiplyRgba(blurred[i]);
      for (let c = 0; c < 3; c += 1) {
        assert.ok(Math.abs(straight[c] - 1) < 1e-9, `texel ${i} unpremultiplied channel ${c} stays white, got ${straight[c]}`);
      }
      // rgb and alpha scale together (white has rgb == alpha in premultiplied form).
      assert.ok(Math.abs(r - a) < 1e-12 && Math.abs(g - a) < 1e-12 && Math.abs(b - a) < 1e-12, `texel ${i}: premult RGB equals alpha for white`);
    } else {
      assert.ok(Math.abs(r) < 1e-12 && Math.abs(g) < 1e-12 && Math.abs(b) < 1e-12, `texel ${i}: zero-alpha texel has zero premult RGB`);
    }
  }

  // Deep interior stays opaque white.
  const center = blurred[9 * width + 9];
  assert.ok(Math.abs(center[3] - 1) < 1e-12, `interior alpha ${center[3]} stays 1`);
  assert.ok(Math.abs(center[0] - 1) < 1e-12, `interior premult red ${center[0]} stays 1`);

  // Edge alpha fades smoothly outward: 0 < alpha < 1 right at the square border.
  const edge = blurred[9 * width + 14];
  assert.ok(edge[3] > 0.05 && edge[3] < 0.95, `border texel alpha ${edge[3]} is a partial fade, not a hard cut`);
  const outer = blurred[9 * width + 18];
  assert.ok(outer[3] < edge[3] && outer[3] >= 0, `alpha fades outward: outer ${outer[3]} < edge ${edge[3]}`);

  // Monotonic fade along the row starting from the interior.
  let prev = blurred[9 * width + 9][3];
  for (let x = 10; x < width; x += 1) {
    const a = blurred[9 * width + x][3];
    assert.ok(a <= prev + 1e-12, `alpha non-increasing at x=${x}: ${a} > ${prev}`);
    assert.ok(a >= 0 && a <= 1, `alpha in range at x=${x}: ${a}`);
    prev = a;
  }

  // Far transparent corner never bleeds colour/alpha.
  const corner = blurred[0];
  assert.ok(corner[3] < 1e-12 && corner[0] < 1e-12, `far corner stays transparent: ${corner}`);
});

test('flippy screen blur: translucent white texel blurs to premultiplied rgb=alpha (no bright veil, no dark post-premultiply)', () => {
  const { blurPremultipliedSample, unpremultiplyRgba } = requirePremultipliedHelpers();
  const taps = [
    { rgba: [1, 1, 1, 0.5], weight: 0.5 },
    { rgba: [0, 0, 0, 0], weight: 0.5 },
  ];
  const blurred = blurPremultipliedSample(taps);
  approxArray(blurred, [0.25, 0.25, 0.25, 0.25], 1e-12, 'premultiply before weighting: (rgb*a)/2 = 0.25, alpha = 0.25');
  assertUnitRgba(blurred, 'translucent blurred');
  const straight = unpremultiplyRgba(blurred);
  approxArray(straight, [1, 1, 1, 0.25], 1e-12, 'unpremultiplied colour stays white at the faded alpha');

  // Buggy straight-alpha blur keeps rgb=0.5 with alpha=0.25: premult rgb exceeds alpha (bright veil / halo).
  const naive = straightBlurNaive(taps);
  approxArray(naive, [0.5, 0.5, 0.5, 0.25], 1e-12, 'naive straight sum');
  assert.ok(naive[0] > naive[3] + 0.1, 'naive straight blur violates premult rgb <= alpha (the bug this guards against)');
  assert.ok(blurred[0] <= blurred[3] + 1e-12, 'fixed blur keeps rgb <= alpha');

  // Buggy premultiply-after-blur drops the unpremultiplied colour to 0.5 grey (dark halo).
  const dark = premultiplyAfterStraightBlur(taps);
  approxArray(dark, [0.125, 0.125, 0.125, 0.25], 1e-12, 'late premultiply reference');
  const darkStraight = unpremultiplyRgba(dark);
  approxArray(darkStraight, [0.5, 0.5, 0.5, 0.25], 1e-12, 'late premultiply darkens white to grey');
  assert.ok(straight[0] > darkStraight[0] + 0.4, 'fixed blur must not be the darkened-by-premultiply-after result');
});

test('flippy screen blur: transparent backdrop texels do not reduce blurred alpha-weighted colour', () => {
  const { blurPremultipliedSample, unpremultiplyRgba } = requirePremultipliedHelpers();
  const colored = [0.8, 0.4, 0.2, 0.6];
  const transparent = [0, 0, 0, 0];

  const oneOfFour = blurPremultipliedSample([
    { rgba: colored, weight: 0.25 },
    { rgba: transparent, weight: 0.25 },
    { rgba: transparent, weight: 0.25 },
    { rgba: transparent, weight: 0.25 },
  ]);
  approxArray(oneOfFour, [0.25 * 0.8 * 0.6, 0.25 * 0.4 * 0.6, 0.25 * 0.2 * 0.6, 0.25 * 0.6], 1e-12, 'alpha-weighted premultiplied sum');
  const straightOneOfFour = unpremultiplyRgba(oneOfFour);
  approxArray(straightOneOfFour.slice(0, 3), colored.slice(0, 3), 1e-12, 'transparent texels dilute alpha, not colour');
  assert.ok(Math.abs(straightOneOfFour[3] - 0.15) < 1e-12, 'alpha diluted to 0.25 * 0.6');

  // Two extra transparent texels halve the alpha but keep the unpremultiplied colour identical.
  const oneOfSix = blurPremultipliedSample([
    { rgba: colored, weight: 1 / 6 },
    { rgba: transparent, weight: 1 / 6 },
    { rgba: transparent, weight: 1 / 6 },
    { rgba: transparent, weight: 1 / 6 },
    { rgba: transparent, weight: 1 / 6 },
    { rgba: transparent, weight: 1 / 6 },
  ]);
  const straightOneOfSix = unpremultiplyRgba(oneOfSix);
  for (let c = 0; c < 3; c += 1) {
    assert.ok(Math.abs(straightOneOfSix[c] - colored[c]) < 1e-12, `channel ${c} colour unchanged with more transparent texels`);
    assert.ok(Math.abs(oneOfSix[c] - oneOfSix[3] * colored[c]) < 1e-12, `channel ${c} premult RGB = alpha * colour`);
  }
  assert.ok(Math.abs(straightOneOfSix[3] - 0.1) < 1e-12, 'alpha diluted to (1/6) * 0.6');

  // Already-premultiplied taps take the same linear path (used after the copy boundary).
  const premultInput = blurPremultipliedSample([
    { rgba: [0.8 * 0.6, 0.4 * 0.6, 0.2 * 0.6, 0.6], weight: 0.25 },
    { rgba: transparent, weight: 0.75 },
  ], { premultiplied: true });
  approxArray(premultInput, oneOfFour, 1e-12, 'premultiplied taps are summed linearly without re-multiplying alpha');
});

test('premultiplied helpers: clamp, round-trip and fail-closed validation', () => {
  const { premultiplyRgba, unpremultiplyRgba, blurPremultipliedSample } = requirePremultipliedHelpers();
  approxArray(premultiplyRgba([1, 0.5, 0, 0.5]), [0.5, 0.25, 0, 0.5], 1e-12);
  approxArray(premultiplyRgba([2, -1, 0.5, 2]), [1, 0, 0.5, 1], 1e-12, 'channels clamped to [0,1]');
  approxArray(unpremultiplyRgba([0.5, 0.25, 0, 0.5]), [1, 0.5, 0, 0.5], 1e-12);
  approxArray(unpremultiplyRgba([0.5, 0.5, 0.5, 0]), [0, 0, 0, 0], 1e-12, 'zero alpha unpremultiplies to transparent');
  const roundTrip = unpremultiplyRgba(premultiplyRgba([0.3, 0.6, 0.9, 0.4]));
  approxArray(roundTrip, [0.3, 0.6, 0.9, 0.4], 1e-12, 'premultiply/unpremultiply round-trip');

  assert.throws(() => premultiplyRgba([1, 2, 3]), TypeError);
  assert.throws(() => premultiplyRgba([1, 2, 3, Number.NaN]), RangeError);
  assert.throws(() => unpremultiplyRgba([1, Number.POSITIVE_INFINITY, 3, 1]), RangeError);
  assert.throws(() => unpremultiplyRgba('rgba'), TypeError);

  approxArray(blurPremultipliedSample([]), [0, 0, 0, 0], 1e-12, 'empty taps -> transparent');
  approxArray(blurPremultipliedSample([{ rgba: [1, 1, 1, 1], weight: 0 }]), [0, 0, 0, 0], 1e-12, 'zero total weight -> transparent');
  assert.throws(() => blurPremultipliedSample([{ rgba: [1, 1, 1, 1], weight: -1 }]), RangeError);
  assert.throws(() => blurPremultipliedSample([{ rgba: [1, 1, 1, 1], weight: Number.NaN }]), RangeError);
  assert.throws(() => blurPremultipliedSample([{ rgba: [1, 1, 1], weight: 1 }]), TypeError);
  assert.throws(() => blurPremultipliedSample('taps'), TypeError);
});

test('flippy screen blur: copy-pass bilinear downsample premultiplies each texel before weighting (no dark halo at block edges)', () => {
  const { blurPremultipliedSample, unpremultiplyRgba } = requirePremultipliedHelpers();
  // 2x2 half-res block straddling an opaque white shape and transparent black:
  // bilinear sample at the block centre weights all four texels by 0.25.
  const taps = [
    { rgba: [1, 1, 1, 1], weight: 0.25 },
    { rgba: [1, 1, 1, 1], weight: 0.25 },
    { rgba: [0, 0, 0, 0], weight: 0.25 },
    { rgba: [0, 0, 0, 0], weight: 0.25 },
  ];
  const premultBilinear = blurPremultipliedSample(taps);
  approxArray(premultBilinear, [0.5, 0.5, 0.5, 0.5], 1e-12, 'per-texel premultiplied bilinear: white at alpha .5');
  assert.ok(premultBilinear[0] <= premultBilinear[3] + 1e-12, 'premult rgb equals alpha');
  approxArray(unpremultiplyRgba(premultBilinear), [1, 1, 1, 0.5], 1e-12, 'unpremultiplied bilinear colour stays white');

  // Hardware LINEAR on the straight snapshot followed by premultiply would give
  // straight lerp (0.5,0.5,0.5,0.5) -> premult (0.25,0.25,0.25,0.5): a dark halo.
  const straightLerp = straightBlurNaive(taps);
  approxArray(straightLerp, [0.5, 0.5, 0.5, 0.5], 1e-12, 'straight lerp reference');
  const postPremult = premultiplyAfterStraightBlur(taps);
  approxArray(postPremult, [0.25, 0.25, 0.25, 0.5], 1e-12, 'straight-filtered then premultiplied reference');
  approxArray(unpremultiplyRgba(postPremult), [0.5, 0.5, 0.5, 0.5], 1e-12, 'that reference darkens white to grey');
  assert.ok(premultBilinear[0] > postPremult[0] + 0.2, 'premultiplied filtering must not darken the block edge');
});

test('shader sources: copy pass premultiplies straight snapshot once; blur passes stay linear; composite consumes premultiplied bg', () => {
  const copy = shaderSources.copyFragment;
  const copyCode = stripGlslComments(copy);
  assert.match(copy, /uniform\s+int\s+u_premultiply\s*;/, 'COPY_FRAGMENT declares u_premultiply');
  assert.match(copy, /u_premultiply\s*!=\s*1/, 'COPY_FRAGMENT premultiplies on the u_premultiply != 1 (GLSL-default) branch; == 1 is the straight opt-in');
  assert.match(copy, /vec4\(\s*c\.rgb\s*\*\s*c\.a\s*,\s*c\.a\s*\)/, 'COPY_FRAGMENT premultiplies rgb by alpha (straight -> premultiplied)');
  // Per-texel premultiply BEFORE bilinear weighting: manual 4-tap texelFetch
  // filter instead of hardware LINEAR on the straight snapshot.
  assert.match(copyCode, /texelFetch\(\s*u_texture\s*,/, 'COPY_FRAGMENT fetches raw texels for premultiplied filtering');
  assert.match(copyCode, /premultiplyAlpha\(\s*texelFetch\(\s*u_texture\s*,/, 'each fetched texel is premultiplied before weighting');
  assert.match(copyCode, /textureSize\(\s*u_texture\s*,\s*0\s*\)/, 'COPY_FRAGMENT reads the source texture size for texel-space bilinear weights');
  const premultBranch = copyCode.slice(copyCode.indexOf('if (u_premultiply != 1)'), copyCode.indexOf('return;'));
  assert.ok(premultBranch.length > 0, 'premultiplied branch present');
  assert.ok(!/texture\(\s*u_texture\s*,/.test(premultBranch), 'premultiplied branch must not use filtered texture() before alpha weighting');
  assert.ok(copyCode.includes('outColor = texture(u_texture, uv);'), 'u_premultiply == 1 straight opt-in keeps the filtered verbatim copy (non-backdrop callers only)');

  const composite = shaderSources.backdropCompositeFragment;
  const compositeCode = stripGlslComments(composite);
  assert.match(composite, /uniform\s+int\s+u_premultiplyBg\s*;/, 'BACKDROP_COMPOSITE_FRAGMENT declares u_premultiplyBg');
  // blur(0) skips the copy pass: the composite must premultiply each straight
  // texel BEFORE its bilinear weights (per-texel texelFetch), never multiply
  // the hardware-filtered straight sample after filtering.
  assert.match(compositeCode, /texelFetch\(\s*u_texture\s*,/, 'blur(0) composite fetches raw texels for premultiplied filtering');
  assert.match(compositeCode, /fetchPremultipliedBg\(\s*p\s*,/, 'each fetched texel is premultiplied before weighting');
  assert.ok(!/bg\s*=\s*vec4\(\s*bg\.rgb\s*\*\s*bg\.a\s*,\s*bg\.a\s*\)/.test(compositeCode), 'no post-filter bg.rgb * bg.a multiply (the dark-halo bug)');
  assert.match(compositeCode, /u_premultiplyBg\s*!=\s*1/, 'composite premultiplies on the u_premultiplyBg != 1 (GLSL-default) branch');
  assert.ok(compositeCode.includes('vec4 bg = texture(u_texture, uv);'), 'pinned sample line retained for the u_premultiplyBg == 1 consume-as-is path');

  // Intermediate blur passes sample already-premultiplied textures: they must
  // stay linear weighted sums and never multiply rgb by alpha a second time.
  for (const key of ['gaussianHorizontalFragment', 'gaussianVerticalFragment', 'dualKawaseDownFragment', 'dualKawaseUpFragment']) {
    const code = stripGlslComments(shaderSources[key]);
    assert.ok(!/\.rgb\s*\*\s*\w+\.a/.test(code), `${key} must not re-premultiply premultiplied intermediates`);
    assert.ok(!code.includes('gl_FragColor'), `${key} is GLSL ES 3.00`);
  }
});

test('runBackdropPass wiring: copy pass uploads u_premultiply=1 and composite consumes already-premultiplied bg (kawase + gaussian)', () => {
  for (const [algorithm, expectedKinds] of [
    ['kawase', ['copy', 'down', 'down', 'up', 'up', 'composite']],
    ['gaussian', ['copy', 'gaussianH', 'gaussianV', 'composite']],
  ]) {
    const env = installTrackingGetUniform(createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 }));
    env.gl.viewport(0, 0, 320, 240);
    const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
    const res = runBackdropPass({
      gl: env.gl,
      fboPool: pool,
      region: [20, 20, 160, 120],
      blurPx: 5,
      algorithm,
    });
    assert.deepEqual(env.errors, [], `${algorithm}: zero GL errors`);
    assert.equal(res.skipped, false);
    assert.deepEqual(res.passes.map((p) => p.kind), expectedKinds, `${algorithm}: pass chain unchanged`);
    const draws = env.state.drawHistory;
    assert.equal(draws.length, expectedKinds.length);
    assert.equal(draws[0].uniforms.u_premultiply, 0, `${algorithm}: snapshot copy uploads the GLSL-default premultiplied branch (0)`);
    for (let i = 1; i < draws.length - 1; i += 1) {
      assert.equal(draws[i].uniforms.u_premultiply, undefined, `${algorithm}: blur pass ${i} stays linear in premultiplied space`);
    }
    const comp = draws[draws.length - 1];
    assert.equal(comp.uniforms.u_premultiplyBg, 1, `${algorithm}: blurred bg is already premultiplied, composite uploads consume-as-is (1)`);
    assert.equal(pool.getStats().inUse, 0, `${algorithm}: no leaked pool handles`);
  }
});

test('runBackdropPass wiring: blur(0) skips the copy pass so the composite converts the raw straight snapshot once (sourceTexture and live snapshot)', () => {
  for (const useSourceTexture of [false, true]) {
    const env = installTrackingGetUniform(createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 }));
    env.gl.viewport(0, 0, 320, 240);
    const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
    const opts = { gl: env.gl, fboPool: pool, region: [20, 20, 160, 120], blurPx: 0 };
    if (useSourceTexture) opts.sourceTexture = env.createTexture();
    const res = runBackdropPass(opts);
    assert.deepEqual(env.errors, []);
    assert.deepEqual(res.passes.map((p) => p.kind), ['composite'], 'zero blur still emits a single composite draw');
    const comp = env.state.drawHistory[env.state.drawHistory.length - 1];
    assert.equal(comp.uniforms.u_premultiplyBg, 0, `${useSourceTexture ? 'sourceTexture' : 'snapshot'} + blur(0): composite uploads the GLSL-default premultiply branch (0) for straight texels`);
    assert.equal(pool.getStats().inUse, 0);
  }
});

test('review P2-1: blur(0) translucent edge texel near transparent black stays white (premultiply before filtering, never after)', () => {
  const { blurPremultipliedSample, unpremultiplyRgba, premultiplyRgba } = requirePremultipliedHelpers();
  // Translucent-white texel (1,1,1,0.5) adjacent to transparent black, sampled
  // at the shared edge (50/50 weights — the blur(0) bilinear midpoint).
  const taps = [
    { rgba: [1, 1, 1, 0.5], weight: 0.5 },
    { rgba: [0, 0, 0, 0], weight: 0.5 },
  ];
  const correct = blurPremultipliedSample(taps);
  approxArray(correct, [0.25, 0.25, 0.25, 0.25], 1e-12, 'per-texel premultiplied bilinear: rgb == alpha == 0.25');
  assert.ok(Math.abs(correct[0] - correct[3]) < 1e-12, 'premultiplied rgb equals alpha (white stays white)');
  approxArray(unpremultiplyRgba(correct), [1, 1, 1, 0.25], 1e-12, 'edge unpremultiplies to white, not darkened grey');

  // The old blur(0) mistake: hardware LINEAR mixes straight texels first, then
  // the composite multiplies by the already-filtered alpha -> rgb 0.125.
  const straightLerp = straightBlurNaive(taps);
  approxArray(straightLerp, [0.5, 0.5, 0.5, 0.25], 1e-12, 'hardware LINEAR straight mix');
  const oldPath = premultiplyRgba(straightLerp);
  approxArray(oldPath, [0.125, 0.125, 0.125, 0.25], 1e-12, 'premultiply-after-filter reference (dark halo)');
  assert.ok(correct[0] > oldPath[0] + 0.1, 'blur(0) path must yield premult rgb == alpha (0.25), not 0.125');

  // GLSL contract: the blur(0) branch fetches per-texel premultiplied and never
  // uses filtered texture() before the weights.
  const code = stripGlslComments(shaderSources.backdropCompositeFragment);
  assert.match(code, /texelFetch\(\s*u_texture\s*,/, 'composite blur(0) branch uses texelFetch');
  assert.match(code, /fetchPremultipliedBg\(\s*p\s*,/, 'composite premultiplies each fetched texel before weighting');
  assert.ok(!/bg\s*=\s*vec4\(\s*bg\.rgb\s*\*\s*bg\.a/.test(code), 'no post-filter bg.rgb * bg.a multiply remains');
  const branch = code.slice(code.indexOf('if (u_premultiplyBg != 1)'), code.indexOf('float t = u_tintColor.a;'));
  assert.ok(branch.length > 0, 'premultiplied branch present');
  assert.ok(!/texture\(\s*u_texture/.test(branch), 'premultiplied branch must not use filtered texture() before alpha weighting');
});

test('review P2-2: empty/clipped region result does not claim premultiplied conversion (honest provenance)', () => {
  const env = installTrackingGetUniform(createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 }));
  env.gl.viewport(0, 0, 320, 240);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });

  const outside = runBackdropPass({ gl: env.gl, fboPool: pool, region: [1000, 1000, 50, 50], blurPx: 5 });
  assert.equal(outside.skipped, true);
  assert.equal(outside.premultipliedAlpha, false, 'nothing sampled/converted => no premultiplied claim');
  assert.equal(outside.bgPremultipliedByComposite, false);
  assert.deepEqual(outside.passes, []);
  assert.equal(env.state.drawHistory.length, 0, 'no pass ran for the empty region');

  const zeroSize = runBackdropPass({ gl: env.gl, fboPool: pool, region: [20, 20, 0, 40], blurPx: 0 });
  assert.equal(zeroSize.skipped, true);
  assert.equal(zeroSize.premultipliedAlpha, false, 'zero-size region converts nothing');

  const ranZero = runBackdropPass({ gl: env.gl, fboPool: pool, region: [20, 20, 80, 60], blurPx: 0 });
  assert.equal(ranZero.skipped, false);
  assert.equal(ranZero.premultipliedAlpha, true, 'blur(0) composite conversion executed');
  assert.equal(ranZero.bgPremultipliedByComposite, true);

  const ranBlur = runBackdropPass({ gl: env.gl, fboPool: pool, region: [20, 20, 80, 60], blurPx: 5 });
  assert.equal(ranBlur.skipped, false);
  assert.equal(ranBlur.premultipliedAlpha, true, 'copy-pass conversion executed');
  assert.equal(ranBlur.bgPremultipliedByComposite, false);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('review P2-3 (r3 re-scoped): dropped u_premultiplyBg default-branch upload still draws premultiplied (blur(0)), handles released', () => {
  const env = installTrackingGetUniform(createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 }));
  env.gl.viewport(0, 0, 320, 240);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  // Stub that drops every uniform1i upload but still reports read-back state
  // (like a partial/mock GL): the pass must throw, not draw with GL default 0.
  const realUniform1i = env.gl.uniform1i.bind(env.gl);
  env.gl.uniform1i = () => {};
  env.gl.getUniform = () => 0;
  // r3 fix direction (a): u_premultiplyBg = 0 is the GLSL default premultiply
  // branch, so a dropped upload cannot draw straight — the draw proceeds on
  // the safe default instead of failing an honest partial GL.
  const res = runBackdropPass({ gl: env.gl, fboPool: pool, region: [20, 20, 160, 120], blurPx: 0 });
  assert.equal(res.premultipliedAlpha, true, 'blur(0) conversion rides on the GLSL default branch');
  env.gl.uniform1i = realUniform1i;
  delete env.gl.getUniform;
  assert.equal(env.state.drawHistory.length, 1, 'composite drew on the safe GLSL-default branch despite the dropped upload');
  assert.equal(pool.getStats().inUse, 0, 'snapshot handle released after the fail-closed throw');
});

test('review P2-3: dropped u_premultiply upload fails closed before the copy draw (blurPx > 0)', () => {
  const env = installTrackingGetUniform(createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 }));
  env.gl.viewport(0, 0, 320, 240);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const realUniform1i = env.gl.uniform1i.bind(env.gl);
  env.gl.uniform1i = () => {};
  env.gl.getUniform = () => 0;
  // The copy upload is now the GLSL-default premultiplied branch (safe if
  // dropped); the fail-closed proof guards the non-default composite
  // consume-as-is upload (u_premultiplyBg = 1), whose readback here is 0.
  assert.throws(
    () => runBackdropPass({ gl: env.gl, fboPool: pool, region: [20, 20, 160, 120], blurPx: 5 }),
    /uniform u_premultiplyBg upload failed \(expected 1, read back 0\)/,
    'dropped non-default composite upload must fail closed when getUniform proves the mismatch',
  );
  assert.ok(env.state.drawHistory.length < 6, 'chain aborted before the composite draw');
  env.gl.uniform1i = realUniform1i;
  delete env.gl.getUniform;
  assert.equal(pool.getStats().inUse, 0, 'handles released after the fail-closed throw');
});

test('runBackdropPass wiring: explicit sourceTexture with blurPx > 0 premultiplies through its copy pass and composite does not double-multiply', () => {
  const env = installTrackingGetUniform(createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 }));
  env.gl.viewport(0, 0, 320, 240);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const source = env.createTexture();
  const res = runBackdropPass({
    gl: env.gl,
    fboPool: pool,
    sourceTexture: source,
    region: [20, 20, 160, 120],
    blurPx: 5,
  });
  assert.deepEqual(env.errors, []);
  const draws = env.state.drawHistory;
  assert.equal(res.passes[0].kind, 'copy');
  assert.equal(draws[0].textures.u_texture, source);
  assert.equal(draws[0].uniforms.u_premultiply, 0, 'sourceTexture straight texels are premultiplied at the copy boundary (GLSL-default branch)');
  const comp = draws[draws.length - 1];
  assert.equal(comp.uniforms.u_premultiplyBg, 1, 'blur chain output is premultiplied; composite uploads consume-as-is');
  assert.equal(pool.getStats().inUse, 0);
});

test('flippy .screen wrapper: blur(5px) + rgba(12,22,32,.72) tint drives the premultiplied chain and premultiplied composite', () => {
  const env = installTrackingGetUniform(createMockGL({ defaultViewportWidth: 390, defaultViewportHeight: 844 }));
  env.gl.viewport(0, 0, 390, 844);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({
    gl: env.gl,
    fboPool: pool,
    tintColor: [12, 22, 32, 0.72],
  });
  const res = pass.apply([{ ...FLIPPY_SCREEN_ITEM }]);
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 1);
  assert.equal(res.items[0].blurPx, 5, 'CSS blur(5px) forwards blurPx = 5');
  assert.deepEqual(res.items[0].result.passes.map((p) => p.kind), ['copy', 'down', 'down', 'up', 'up', 'composite']);

  const draws = env.state.drawHistory;
  assert.equal(draws[0].uniforms.u_premultiply, 0, 'copy pass converts the straight snapshot texels (GLSL-default branch)');
  const comp = draws[draws.length - 1];
  assert.equal(comp.uniforms.u_premultiplyBg, 1, 'blurred bg already premultiplied; composite consumes as-is');
  approxArray(comp.uniforms.u_tintColor, FLIPPY_SCREEN_TINT_START, 1e-9, 'straight screen tint (rgb 0..255 -> 0..1, alpha .72)');
  assert.equal(comp.uniforms.u_opacity, 1);
  assert.deepEqual(comp.blendFunc, [GL.ONE, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE_MINUS_SRC_ALPHA], 'premultiplied over blending');
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);

  // blur(0) path through the same wrapper.
  env.state.drawHistory.length = 0;
  const zeroRes = pass.apply([{ ...FLIPPY_SCREEN_ITEM, blur: 0, nodeId: 12 }]);
  assert.equal(zeroRes.ok, true);
  assert.deepEqual(zeroRes.items[0].result.passes.map((p) => p.kind), ['composite']);
  const zeroComp = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.equal(zeroComp.uniforms.u_premultiplyBg, 0, 'zero blur: composite uploads the GLSL-default premultiply branch for straight texels');
  approxArray(zeroComp.uniforms.u_tintColor, FLIPPY_SCREEN_TINT_START, 1e-9);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('flippy .screen end-to-end CPU math: blurred translucent white backdrop under the dark radial tint has no dark halo and no bright veil', () => {
  const { blurPremultipliedSample, unpremultiplyRgba } = requirePremultipliedHelpers();
  // Backdrop behind the scrim: a translucent white sprite (alpha .5) over transparent black.
  const taps = [
    { rgba: [1, 1, 1, 0.5], weight: 0.5 },
    { rgba: [0, 0, 0, 0], weight: 0.5 },
  ];
  const blurred = blurPremultipliedSample(taps);
  const out = computeBackdropComposite({
    bg: blurred,
    tintColor: FLIPPY_SCREEN_TINT_START,
    coverage: 1,
    opacity: 1,
  });
  const t = FLIPPY_SCREEN_TINT_START[3];
  const expected = [
    FLIPPY_SCREEN_TINT_START[0] * t + blurred[0] * (1 - t),
    FLIPPY_SCREEN_TINT_START[1] * t + blurred[1] * (1 - t),
    FLIPPY_SCREEN_TINT_START[2] * t + blurred[2] * (1 - t),
    t + blurred[3] * (1 - t),
  ];
  approxArray(out, expected, 1e-12, 'premultiplied over: tint*t + blurredPremult*(1-t)');
  assert.ok(out[0] <= out[3] + 1e-12 && out[1] <= out[3] + 1e-12 && out[2] <= out[3] + 1e-12, 'composite output is valid premultiplied RGBA');
  assert.ok(out[3] <= 1 + 1e-12 && out[3] >= 0);

  // Reference against the buggy late-premultiply blur (dark halo): the fixed
  // edge must stay meaningfully brighter than the darkened reference.
  const darkBlurred = premultiplyAfterStraightBlur(taps);
  const outDark = computeBackdropComposite({ bg: darkBlurred, tintColor: FLIPPY_SCREEN_TINT_START, coverage: 1, opacity: 1 });
  assert.ok(out[0] > outDark[0] + 0.01, `fixed edge (${out[0]}) must not darken to the late-premultiply halo (${outDark[0]})`);
  assert.ok(unpremultiplyRgba(out)[0] > unpremultiplyRgba(outDark)[0] + 0.01, 'unpremultiplied edge colour is not pulled toward black');

  // Reference against the naive straight RGBA blur (rgb > alpha veil): the
  // fixed composite must be strictly below that over-bright ghost.
  const naiveBlurred = straightBlurNaive(taps);
  const outNaive = computeBackdropComposite({ bg: naiveBlurred, tintColor: FLIPPY_SCREEN_TINT_START, coverage: 1, opacity: 1 });
  assert.ok(out[0] < outNaive[0] - 0.01, `fixed composite (${out[0]}) must not carry the straight-blur veil (${outNaive[0]})`);

  // Opaque bright backdrop under the dark end-stop of the flippy gradient:
  // premultiplied bg [1,1,1,1] -> tint*.94 + 1*.06, fully opaque.
  const opaqueOut = computeBackdropComposite({
    bg: [1, 1, 1, 1],
    tintColor: FLIPPY_SCREEN_TINT_END,
    coverage: 1,
    opacity: 1,
  });
  approxArray(opaqueOut, [
    FLIPPY_SCREEN_TINT_END[0] * 0.94 + 0.06,
    FLIPPY_SCREEN_TINT_END[1] * 0.94 + 0.06,
    FLIPPY_SCREEN_TINT_END[2] * 0.94 + 0.06,
    1,
  ], 1e-12, 'opaque blurred backdrop + rgba(6,10,16,.94) tint');
});

test('review r2 P2-1 (r3 re-scoped limit): dropped u_premultiplyBg draws on the safe GLSL default when gl.getUniform is absent (blur(0))', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  // HONEST LIMIT (r3 option (a)+(b) hybrid, disclosed): the built-in mock GL
  // has no getUniform and its uniform1i is dropped here, so the default-branch
  // u_premultiplyBg = 0 upload is unprovable. That is safe by construction —
  // the un-uploaded GLSL state IS the premultiplying branch — so the pass
  // draws instead of throwing. The residual r2 guarded against (a dropped
  // upload drawing straight) is closed by the flipped default, not by proof.
  assert.equal(typeof env.gl.getUniform, 'undefined', 'mock GL starts without getUniform');
  const realUniform1i = env.gl.uniform1i.bind(env.gl);
  env.gl.uniform1i = () => {};
  let res;
  try {
    res = runBackdropPass({ gl: env.gl, fboPool: pool, region: [20, 20, 160, 120], blurPx: 0 });
  } finally {
    env.gl.uniform1i = realUniform1i;
  }
  assert.equal(res.premultipliedAlpha, true, 'blur(0) conversion executed on the GLSL-default branch');
  assert.equal(env.state.drawHistory.length, 1, 'composite drew on the safe default despite the dropped, unprovable upload');
  assert.equal(pool.getStats().inUse, 0, 'snapshot handle released after the fail-closed throw');
});

test('review r2 P2-1 (r3 re-scoped limit): dropped uploads draw on safe GLSL defaults when gl.getUniform is absent (blurPx > 0)', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  assert.equal(typeof env.gl.getUniform, 'undefined', 'mock GL starts without getUniform');
  const realUniform1i = env.gl.uniform1i.bind(env.gl);
  env.gl.uniform1i = () => {};
  let res;
  try {
    res = runBackdropPass({ gl: env.gl, fboPool: pool, region: [20, 20, 160, 120], blurPx: 5 });
  } finally {
    env.gl.uniform1i = realUniform1i;
  }
  // Record-free limit: with uniform1i dropped there is no getUniform and no
  // recorded state to prove against. The draw still happens and is correct:
  // copy rides the premultiplying default; the composite's seeded
  // consume-as-is state matches this path. A record-free wrapper that drops
  // the consume-as-is upload after a *different* prior draw could mis-branch
  // — that residual is disclosed in setUniform1iRequired, not claimed closed.
  assert.equal(res.premultipliedAlpha, true, 'copy-pass premultiply conversion executed on the GLSL-default branch');
  assert.ok(env.state.drawHistory.length >= 6, 'full chain drew on the safe defaults');
  assert.equal(pool.getStats().inUse, 0, 'handles released after the fail-closed throw');
});

test('review r2 P2-1: tracked getUniform proves an honest upload and draws normally (blurPx > 0 and blur(0))', () => {
  for (const blurPx of [5, 0]) {
    const env = installTrackingGetUniform(createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 }));
    env.gl.viewport(0, 0, 320, 240);
    const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
    const res = runBackdropPass({ gl: env.gl, fboPool: pool, region: [20, 20, 160, 120], blurPx });
    assert.equal(res.skipped, false);
    assert.equal(res.premultipliedAlpha, true);
    assert.ok(env.state.drawHistory.length > 0, 'verified uploads draw normally');
    assert.deepEqual(env.errors, []);
    assert.equal(pool.getStats().inUse, 0);
  }
});

test('review r2 P2-1 (r3 re-scoped): dropped u_premultiplyBg rides the GLSL default when getUniform returns undefined (blur(0))', () => {
  const env = installTrackingGetUniform(createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 }));
  env.gl.viewport(0, 0, 320, 240);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const realUniform1i = env.gl.uniform1i.bind(env.gl);
  env.gl.uniform1i = () => {};
  env.gl.getUniform = () => undefined;
  let res;
  try {
    // blur(0) uploads only the default branch (u_premultiplyBg = 0), which is
    // not a required upload: no readback is demanded, so an undefined
    // getUniform cannot turn the safe default into a failure.
    res = runBackdropPass({ gl: env.gl, fboPool: pool, region: [20, 20, 160, 120], blurPx: 0 });
  } finally {
    env.gl.uniform1i = realUniform1i;
    delete env.gl.getUniform;
  }
  assert.equal(res.premultipliedAlpha, true);
  assert.equal(env.state.drawHistory.length, 1, 'composite drew on the GLSL-default premultiply branch');
  assert.equal(pool.getStats().inUse, 0, 'snapshot handle released after the fail-closed throw');
});

test('review r3 P2-1 regression: honest assembly-mock GL (no getUniform, no uniformValues) draws blur(5px) flippy .screen backdrop', async () => {
  // Production caller path: test/air-assembly/helpers.mjs wraps its mock GL
  // with the framebuffer surface createBackdropBlurPass needs. That GL
  // records uniform1i as state.uniform_<name> and exposes neither
  // getUniform nor a program.uniformValues Map. The r2 fallback demanded
  // the Map record and threw before every copy draw, breaking all real
  // backdrop-filter blur through createBackdropBlurPass.
  const { createBackdropCapableGL2 } = await import('../air-assembly/helpers.mjs');
  const gl = createBackdropCapableGL2();
  assert.equal(typeof gl.getUniform, 'undefined', 'assembly mock GL exposes no getUniform proof channel');
  const pass = createBackdropBlurPass({ gl, tintColor: [12, 22, 32, 0.72] });
  const res = pass.apply([{ ...FLIPPY_SCREEN_ITEM }]);
  assert.equal(res.ok, true, `honest assembly GL must draw, got ${JSON.stringify(res.errors || res)}`);
  assert.equal(res.appliedCount, 1);
  assert.equal(res.items[0].result.premultipliedAlpha, true, 'copy-pass premultiply conversion executed');
  assert.ok(gl.__backdropState.passDraws.length >= 6, `blur chain drew (copy+down/down/up/up+composite), got ${gl.__backdropState.passDraws.length} draws`);

  // blur(0) through the same honest GL: composite premultiply branch draws too.
  gl.__backdropState.passDraws.length = 0;
  const zeroRes = pass.apply([{ ...FLIPPY_SCREEN_ITEM, blur: 0, nodeId: 13 }]);
  assert.equal(zeroRes.ok, true, `blur(0) must draw on the honest assembly GL, got ${JSON.stringify(zeroRes.errors || zeroRes)}`);
  assert.equal(zeroRes.items[0].result.premultipliedAlpha, true);
  assert.equal(zeroRes.items[0].result.bgPremultipliedByComposite, true);
  assert.ok(gl.__backdropState.passDraws.length >= 1, 'blur(0) composite drew');

  // runBackdropPass directly on the same GL shape (no tracking wrapper).
  const direct = runBackdropPass({ gl, region: [10, 10, 120, 90], blurPx: 5 });
  assert.equal(direct.skipped, false);
  assert.equal(direct.premultipliedAlpha, true);
});

test('M153: flat uniform state record mismatch fails closed before the composite draw', () => {
  // Flat-record GL shape (no getUniform, no program.uniformValues Map): an
  // own `state.uniform_<name>` record that disagrees with the required
  // upload must fail closed instead of being accepted as a record-free GL.
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  assert.equal(typeof env.gl.getUniform, 'undefined', 'mock GL starts without getUniform');
  const realUniform1i = env.gl.uniform1i.bind(env.gl);
  env.gl.__backdropState = { uniform_u_premultiplyBg: 0 };
  env.gl.uniform1i = () => {};
  try {
    assert.throws(
      () => runBackdropPass({ gl: env.gl, fboPool: pool, region: [20, 20, 160, 120], blurPx: 5 }),
      (err) => err instanceof Error
        && /uniform u_premultiplyBg upload failed \(expected 1, read back 0\)/.test(err.message),
      'flat-record mismatch on the required consume-as-is upload must fail closed before the composite draw',
    );
  } finally {
    env.gl.uniform1i = realUniform1i;
    delete env.gl.__backdropState;
  }
  assert.ok(env.state.drawHistory.length < 6, 'composite never drew with the stale flat uniform record');
  assert.equal(pool.getStats().inUse, 0, 'handles released after the fail-closed throw');
});

test('review r2 P2-1: dropped u_premultiplyBg consume-as-is fails closed when getUniform returns undefined (blurPx > 0)', () => {
  const env = installTrackingGetUniform(createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 }));
  env.gl.viewport(0, 0, 320, 240);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const realUniform1i = env.gl.uniform1i.bind(env.gl);
  env.gl.uniform1i = () => {};
  env.gl.getUniform = () => undefined;
  try {
    assert.throws(
      () => runBackdropPass({ gl: env.gl, fboPool: pool, region: [20, 20, 160, 120], blurPx: 5 }),
      /uniform u_premultiplyBg upload failed \(expected 1, read back undefined\)/,
      'an undefined readback on the required consume-as-is upload must fail closed before the composite draw',
    );
  } finally {
    env.gl.uniform1i = realUniform1i;
    delete env.gl.getUniform;
  }
  assert.ok(env.state.drawHistory.length < 6, 'composite never drew with the unproven consume-as-is upload');
  assert.equal(pool.getStats().inUse, 0, 'handles released after the fail-closed throw');
});
