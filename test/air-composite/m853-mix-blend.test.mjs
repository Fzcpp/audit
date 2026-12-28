import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';

const {
  createLayerCompositor,
  classifyLayerBlendMode,
  normalizeLayerBlendMode,
  LINEAR_BLEND_ID_BY_MODE,
  LINEAR_BLEND_MODES,
  computeCssBlendColor,
  composeCssBlendPremult,
  groupLayerShaderSources,
} = await import(srcModuleUrl('group-layer.mjs'));

function setup(options = {}) {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool, ...options });
  return { env, pool, comp };
}

function makeTarget(env, width, height) {
  const tex = env.createTexture();
  env.gl.bindTexture(env.gl.TEXTURE_2D, tex);
  env.gl.texStorage2D(env.gl.TEXTURE_2D, 1, env.gl.RGBA8, width, height);
  env.gl.bindTexture(env.gl.TEXTURE_2D, null);
  const fb = env.createFramebuffer();
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, fb);
  env.gl.framebufferTexture2D(env.gl.DRAW_FRAMEBUFFER, env.gl.COLOR_ATTACHMENT0, env.gl.TEXTURE_2D, tex, 0);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, null);
  return { tex, fb };
}

function approxArray(actual, expected, eps = 1e-9, label = 'array') {
  assert.equal(actual.length, expected.length, `${label} length`);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= eps, `${label}[${i}]: expected ${expected[i]}, got ${actual[i]}`);
  }
}

test('m853: all 15 CSS blend modes classify to their shader ids and reject unknown names', () => {
  assert.deepEqual(LINEAR_BLEND_MODES, [
    'multiply', 'screen', 'overlay', 'darken', 'lighten',
    'color-dodge', 'color-burn', 'hard-light', 'soft-light',
    'difference', 'exclusion', 'hue', 'saturation', 'color', 'luminosity',
  ]);
  for (const mode of LINEAR_BLEND_MODES) {
    const info = classifyLayerBlendMode(mode);
    assert.equal(info.supported, true, `${mode} supported via shader path`);
    assert.equal(info.mode, mode);
    assert.equal(info.cssBlendMode, mode);
    assert.equal(normalizeLayerBlendMode(mode), mode);
    assert.equal(classifyLayerBlendMode(mode.toUpperCase()).mode, mode, `${mode} case-insensitive`);
    assert.ok(LINEAR_BLEND_ID_BY_MODE[mode] >= 1 && LINEAR_BLEND_ID_BY_MODE[mode] <= 15, `${mode} id`);
  }
  assert.equal(LINEAR_BLEND_ID_BY_MODE.normal, 0);
  const noPath = classifyLayerBlendMode('multiply', { hasProgrammableShaderPath: false });
  assert.equal(noPath.supported, false);
  assert.equal(noPath.mode, 'multiply');
  assert.match(noPath.reason, /multiply/);
  assert.equal(classifyLayerBlendMode('bogus-mode').supported, false);
  assert.equal(classifyLayerBlendMode('bogus-mode', { hasProgrammableHook: true }).supported, false);
});

test('m853: JS reference blend math matches W3C separable and non-separable definitions', () => {
  const cb = [0.6, 0.4, 0.5];
  const cs = [0.8, 0.2, 0.5];
  approxArray(computeCssBlendColor(cb, cs, 'multiply'), [0.48, 0.08, 0.25], 1e-12, 'multiply');
  approxArray(computeCssBlendColor(cb, cs, 'screen'), [0.92, 0.52, 0.75], 1e-12, 'screen');
  approxArray(computeCssBlendColor(cb, cs, 'overlay'), [1 - 2 * 0.4 * 0.2, 2 * 0.4 * 0.2, 1 - 2 * 0.5 * 0.5], 1e-12, 'overlay');
  approxArray(computeCssBlendColor(cb, cs, 'darken'), [0.6, 0.2, 0.5], 1e-12, 'darken');
  approxArray(computeCssBlendColor(cb, cs, 'lighten'), [0.8, 0.4, 0.5], 1e-12, 'lighten');
  approxArray(computeCssBlendColor([0, 0.5, 1], [0.5, 0.5, 0.5], 'color-dodge'), [0, 1, 1], 1e-12, 'color-dodge edge');
  approxArray(computeCssBlendColor([1, 0.5, 0], [0.5, 0.5, 0.5], 'color-burn'), [1, 0, 0], 1e-12, 'color-burn edge');
  approxArray(computeCssBlendColor(cb, cs, 'hard-light'), [1 - 2 * 0.4 * 0.2, 2 * 0.4 * 0.2, 2 * 0.5 * 0.5], 1e-12, 'hard-light');
  approxArray(computeCssBlendColor(cb, cs, 'difference'), [0.2, 0.2, 0], 1e-12, 'difference');
  approxArray(computeCssBlendColor(cb, cs, 'exclusion'), [0.44, 0.44, 0.5], 1e-12, 'exclusion');
  const hue = computeCssBlendColor(cb, cs, 'hue');
  const lum = (c) => 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2];
  assert.ok(Math.abs(lum(hue) - lum(cb)) < 1e-9, 'hue preserves backdrop luminance');
  const sat = (c) => Math.max(...c) - Math.min(...c);
  assert.ok(Math.abs(sat(hue) - sat(cb)) < 1e-9, 'hue preserves backdrop saturation');
  const col = computeCssBlendColor(cb, cs, 'color');
  assert.ok(Math.abs(lum(col) - lum(cb)) < 1e-9, 'color preserves backdrop luminance');
  assert.ok(Math.abs(sat(col) - sat(cs)) < 1e-9, 'color takes source saturation');
  const lumi = computeCssBlendColor(cb, cs, 'luminosity');
  assert.ok(Math.abs(lum(lumi) - lum(cs)) < 1e-9, 'luminosity takes source luminance');
  const soft = computeCssBlendColor([0.5, 0.5, 0.5], [1, 0, 0.5], 'soft-light');
  approxArray(soft, [Math.sqrt(0.5), 0.25, 0.5], 1e-12, 'soft-light');
});

test('m853: composeCssBlendPremult applies the generalised source-over alpha terms', () => {
  const opaque = composeCssBlendPremult({
    backdropPremult: [0.1, 0.2, 0.3], backdropAlpha: 1,
    sourcePremult: [0.4, 0.1, 0.0], sourceAlpha: 1,
    mode: 'multiply',
  });
  // cb=[0.1,0.2,0.3], cs=[0.4,0.1,0] -> multiply [0.04,0.02,0], ao=1
  approxArray(opaque.rgb, [0.04, 0.02, 0], 1e-12, 'opaque multiply rgb');
  assert.equal(opaque.alpha, 1);

  const half = composeCssBlendPremult({
    backdropPremult: [0.1, 0.2, 0.3], backdropAlpha: 0.5,
    sourcePremult: [0.2, 0.05, 0.0], sourceAlpha: 0.5,
    mode: 'multiply',
  });
  // cb=[0.2,0.4,0.6], cs=[0.4,0.1,0], blended=[0.08,0.04,0], ao=0.75
  // co = 0.5*0.5*cs + 0.25*blended + 0.5*0.5*cb = [0.1+0.02+0.05, 0.025+0.01+0.1, 0+0+0.15]
  approxArray(half.rgb, [0.17, 0.135, 0.15], 1e-12, 'half-alpha multiply rgb');
  assert.equal(half.alpha, 0.75);

  const clearBackdrop = composeCssBlendPremult({
    backdropPremult: [0, 0, 0], backdropAlpha: 0,
    sourcePremult: [0.2, 0.05, 0.0], sourceAlpha: 0.5,
    mode: 'multiply',
  });
  approxArray(clearBackdrop.rgb, [0.2, 0.05, 0], 1e-12, 'transparent backdrop reduces to source-over');
  assert.equal(clearBackdrop.alpha, 0.5);
});

test('m853: shader source declares the backdrop sampler, blend uniforms and all 15 ids', () => {
  const frag = groupLayerShaderSources.fragment;
  for (const needle of ['u_backdrop', 'u_blendId', 'u_premult', 'u_backdropRect', 'u_backdropPremult', 'u_matrix']) {
    assert.ok(frag.includes(needle), `fragment declares ${needle}`);
  }
  for (let id = 1; id <= 15; id += 1) {
    assert.ok(frag.includes(`id == ${id}`), `fragment implements id ${id}`);
  }
  assert.ok(frag.includes('softLightD'), 'soft-light curve present');
  assert.ok(frag.includes('setLum') && frag.includes('setSat'), 'non-separable helpers present');
  assert.ok(frag.includes('u_backdropFrameSize'), 'fragment declares u_backdropFrameSize (frame dims, not placement dims)');
  assert.ok(frag.includes('/ backdropFrame.'), 'backdrop UV divides by the frame dims (bucket padding aware)');
});

test('m853-r1: shader-blend draw uploads u_layerSize (vertex quad size) and u_backdropFrameSize (frame dims)', () => {
  const { env, pool, comp } = setup();
  const host = makeTarget(env, 800, 600);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  env.gl.viewport(0, 0, 800, 600);

  // Non-multiple-of-32 placement: the pool bucket rounds 40x40 -> 64x64.
  const h = comp.beginGroup({ opacity: 1, bounds: [10, 20, 40, 40], blendMode: 'multiply' });
  env.clearCalls();
  env.state.drawHistory.length = 0;
  env.state.copyHistory.length = 0;
  const params = comp.endGroup(h);

  const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.deepEqual(draw.uniforms.u_layerSize, [40, 40], 'u_layerSize uploaded on the blend path (vertex shader quad size)');
  assert.deepEqual(draw.uniforms.u_layerSizePx, [40, 40], 'fragment layer size still uploaded');
  assert.equal(params.backdropFrameWidth, 64, 'backdrop frame width is the bucket size');
  assert.equal(params.backdropFrameHeight, 64, 'backdrop frame height is the bucket size');
  assert.deepEqual(draw.uniforms.u_backdropFrameSize, [64, 64], 'shader samples the backdrop with frame dims, not placement dims');
  // M1433: the 40x40 snapshot is copied bottom-left anchored into the 64x64
  // bucket (content rows 0..39, padY = 24). u_backdropRect.y anchors the
  // shader's 1 - (page.y - y) / frame.y mapping on that band: y = y1 - bucketH
  // = 60 - 64 = -4, so page.y in [20, 60] maps to v in [0, 40/64].
  assert.deepEqual(draw.uniforms.u_backdropRect, [10, 20 + 40 - 64, 40, 40],
    'u_backdropRect.y anchors the sampling window on the bottom-left snapshot band (y1 - bucketH)');
  assert.deepEqual(params.backdropRect, [10, 20, 40, 40], 'params.backdropRect stays the placement rect');
  {
    const rect = draw.uniforms.u_backdropRect;
    const frame = draw.uniforms.u_backdropFrameSize;
    for (const [pageX, pageY] of [[10.5, 20.5], [30, 40], [49.5, 59.5]]) {
      const u = (pageX - rect[0]) / frame[0];
      const v = 1 - (pageY - rect[1]) / frame[1];
      assert.ok(v >= 0 && v <= 40 / 64, `page (${pageX}, ${pageY}): sampled v ${v} inside copied content band [0, 40/64]`);
      assert.ok(Math.abs(u * frame[0] - (pageX - 10)) < 1, 'sampled backdrop texel column is 1:1 (< 1 texel)');
      assert.ok(Math.abs(v * frame[1] - (60 - pageY)) < 1, 'sampled backdrop texel row is 1:1 (< 1 texel)');
      assert.ok(v * frame[1] >= 0 && v * frame[1] <= 40, 'sampled backdrop texel stays inside copied rows [0, 40]');
    }
    // Negative control: the literal placement y0 upload shifts page (10.5, 20.5)
    // upward by padY = 24 texels into the uncleared padding rows.
    const legacyRow = (1 - (20.5 - 20) / 64) * 64;
    assert.ok(Math.abs(legacyRow - (60 - 20.5) - 24) < 1e-9, 'legacy upload sampled 24 texels above the copied content');
  }
  // The acquired backdrop FBO is cleared to transparent black before the copy.
  const copyIdx = env.calls.findIndex((c) => c.method === 'copyTexSubImage2D');
  const clearIdx = env.calls.findIndex((c) => c.method === 'clear' && (c.args[0] & GL.COLOR_BUFFER_BIT) === GL.COLOR_BUFFER_BIT);
  assert.ok(copyIdx >= 0 && clearIdx >= 0 && clearIdx < copyIdx, 'backdrop bucket cleared before the copyTexSubImage2D snapshot');
  assert.ok(env.state.clearHistory.some((r) => r.mask & GL.COLOR_BUFFER_BIT && r.scissorTest === false
    && r.clearColor[0] === 0 && r.clearColor[1] === 0 && r.clearColor[2] === 0 && r.clearColor[3] === 0),
  'backdrop clear is unscissored transparent black');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);

  // M1433: blitFramebuffer fallback produces the identical UV placement
  // (same dst (0,0,40,40), same uploaded backdrop uniforms) and clears first.
  {
    const { env: envB, pool: poolB, comp: compB } = setup();
    const hostB = makeTarget(envB, 800, 600);
    envB.gl.bindFramebuffer(envB.gl.DRAW_FRAMEBUFFER, hostB.fb);
    envB.gl.viewport(0, 0, 800, 600);
    const savedCopy = envB.gl.copyTexSubImage2D;
    delete envB.gl.copyTexSubImage2D;
    try {
      const hB = compB.beginGroup({ opacity: 1, bounds: [10, 20, 40, 40], blendMode: 'multiply' });
      envB.clearCalls();
      envB.state.drawHistory.length = 0;
      envB.state.blitHistory.length = 0;
      compB.endGroup(hB);
      const drawB = envB.state.drawHistory[envB.state.drawHistory.length - 1];
      assert.deepEqual(drawB.uniforms.u_backdropFrameSize, draw.uniforms.u_backdropFrameSize,
        'blit path uploads the same u_backdropFrameSize');
      assert.deepEqual(drawB.uniforms.u_backdropRect, draw.uniforms.u_backdropRect,
        'blit path uploads the same u_backdropRect sampling anchor');
      assert.equal(envB.state.blitHistory.length, 1, 'blit fallback issued one blitFramebuffer');
      assert.deepEqual(envB.state.blitHistory[0].dst, [0, 0, 40, 40], 'blit destination matches the copy placement');
      const blitIdx = envB.calls.findIndex((c) => c.method === 'blitFramebuffer');
      const clearIdxB = envB.calls.findIndex((c) => c.method === 'clear' && (c.args[0] & GL.COLOR_BUFFER_BIT) === GL.COLOR_BUFFER_BIT);
      assert.ok(blitIdx >= 0 && clearIdxB >= 0 && clearIdxB < blitIdx, 'backdrop bucket cleared before the blitFramebuffer snapshot');
      assert.equal(poolB.getStats().inUse, 0);
      assert.deepEqual(envB.errors, []);
    } finally {
      envB.gl.copyTexSubImage2D = savedCopy;
    }
  }
});

test('m853-r1: stale u_layerSize is not reused across a normal group then a blend group', () => {
  const { env, pool, comp } = setup();
  const host = makeTarget(env, 800, 600);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  env.gl.viewport(0, 0, 800, 600);

  const normal = comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40] });
  env.state.drawHistory.length = 0;
  comp.endGroup(normal);
  const normalDraw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.deepEqual(normalDraw.uniforms.u_layerSize, [40, 40], 'normal draw uploads its layer size');

  const blend = comp.beginGroup({ opacity: 1, bounds: [5, 5, 30, 30], blendMode: 'overlay' });
  env.state.drawHistory.length = 0;
  comp.endGroup(blend);
  const blendDraw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.deepEqual(blendDraw.uniforms.u_layerSize, [30, 30], 'blend draw uploads its own layer size, not a stale [40, 40]');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m853-r1: prototype-chain blend mode names classify unsupported and fail closed at beginGroup', () => {
  for (const name of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    const info = classifyLayerBlendMode(name);
    assert.equal(info.supported, false, `${name} unsupported`);
    assert.equal(info.mode, 'unsupported', `${name} mode is 'unsupported', not a prototype value`);
  }
  assert.equal(normalizeLayerBlendMode('constructor'), 'unsupported');
  assert.equal(LINEAR_BLEND_ID_BY_MODE.constructor, undefined, 'no prototype lookup on the id map');
  assert.equal(LINEAR_BLEND_ID_BY_MODE.__proto__, undefined, 'no __proto__ lookup on the id map');

  const { env, pool, comp } = setup();
  const host = makeTarget(env, 800, 600);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  env.gl.viewport(0, 0, 800, 600);
  for (const name of ['constructor', '__proto__']) {
    assert.throws(
      () => comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40], blendMode: name }),
      (err) => err.code === 'ERR_UNSUPPORTED_BLEND_MODE' && err.unsupported === true,
      `${name} throws ERR_UNSUPPORTED_BLEND_MODE`,
    );
    assert.equal(comp.getStackDepth(), 0, 'stack stays balanced');
    assert.equal(pool.getStats().inUse, 0, 'no FBO acquired');
  }
  assert.deepEqual(env.errors, []);
});

test('m853-r1: offscreen placements are intersected with the parent frame before the snapshot; fully offscreen fails closed', () => {
  const { env, pool, comp } = setup();
  const host = makeTarget(env, 800, 600);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  env.gl.viewport(0, 0, 800, 600);

  // Partially offscreen (negative page origin): the snapshot source rect must stay inside
  // the parent attachment (800x600). Mock records INVALID_VALUE for out-of-bounds copies.
  const off = comp.beginGroup({ opacity: 1, bounds: [-20, -10, 60, 60], blendMode: 'multiply' });
  env.state.drawHistory.length = 0;
  env.state.copyHistory.length = 0;
  const offParams = comp.endGroup(off);
  assert.deepEqual(offParams.backdropRect, [0, 0, 40, 50], 'placement intersected with [0, 0, 800, 600]');
  assert.equal(env.state.copyHistory.length, 1);
  assert.equal(env.state.copyHistory[0].srcX, 0, 'copy source x inside the attachment');
  assert.equal(env.state.copyHistory[0].srcY, 600 - 50, 'copy source y inside the attachment');
  assert.equal(env.state.copyHistory[0].width, 40);
  assert.equal(env.state.copyHistory[0].height, 50);
  assert.deepEqual(env.errors, [], 'no INVALID_VALUE from an out-of-bounds copy');

  // Fully offscreen: no visible backdrop region -> fail closed in endGroup, stack released.
  const out = comp.beginGroup({ opacity: 1, bounds: [900, 700, 40, 40], blendMode: 'multiply' });
  assert.throws(() => comp.endGroup(out), /no visible backdrop region/);
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0, 'layer FBO released after fail-closed throw');
  assert.equal(env.state.framebuffers.draw, host.fb, 'host FBO restored');
  assert.deepEqual(env.errors, []);
});

test('m853-r1: rotated placement intersects the parent frame before snapshotting', () => {
  const { env, pool, comp } = setup();
  const host = makeTarget(env, 800, 600);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  env.gl.viewport(0, 0, 800, 600);

  // 90-degree rotation about the origin: the 40x40 layer at (10, 20) lands at
  // x in [-60, -20], y in [10, 50] — fully offscreen in x -> fail closed, no copy.
  const rot = comp.beginGroup({
    opacity: 1,
    bounds: [10, 20, 40, 40],
    blendMode: 'screen',
    matrix: [0, 1, -1, 0, 0, 0],
  });
  env.state.copyHistory.length = 0;
  assert.throws(() => comp.endGroup(rot), /no visible backdrop region/);
  assert.equal(env.state.copyHistory.length, 0, 'no out-of-bounds snapshot attempted');
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m853-r1: partial 2x-scale overflow is clipped to the frame instead of failing open', () => {
  const { env, pool, comp } = setup();
  const host = makeTarget(env, 800, 600);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  env.gl.viewport(0, 0, 800, 600);

  // 2x scale at the right edge: placement [700, 500, 200, 200] overflows the 800x600
  // frame; the snapshot covers only [700, 500, 100, 100].
  const h = comp.beginGroup({
    opacity: 1,
    bounds: [0, 0, 100, 100],
    blendMode: 'multiply',
    matrix: [2, 0, 0, 2, 700, 500],
  });
  env.state.copyHistory.length = 0;
  const params = comp.endGroup(h);
  assert.deepEqual(params.backdropRect, [700, 500, 100, 100], 'scaled placement clipped to the frame');
  assert.equal(env.state.copyHistory.length, 1);
  assert.equal(env.state.copyHistory[0].width, 100);
  assert.equal(env.state.copyHistory[0].height, 100);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, [], 'no INVALID_VALUE from an out-of-bounds copy');
});

test('m853-r1: JS reference helpers reject garbage channels instead of emitting NaN/partial colours', () => {
  assert.throws(() => computeCssBlendColor(null, [0.5, 0.5, 0.5], 'multiply'), TypeError);
  assert.throws(() => computeCssBlendColor([0.5, 0.5, 0.5], undefined, 'multiply'), TypeError);
  assert.throws(() => computeCssBlendColor([0.5, 0.5], [0.5, 0.5, 0.5], 'multiply'), RangeError);
  assert.throws(() => computeCssBlendColor([0.5, NaN, 0.5], [0.5, 0.5, 0.5], 'multiply'), RangeError);
  assert.throws(() => computeCssBlendColor([0.5, 0.5, 0.5], ['', 0.5, 0.5], 'multiply'), RangeError);
  assert.deepEqual(
    computeCssBlendColor([1, 0.5, 0.25], [0.5, 0.5, 0.5], 'multiply'),
    [0.5, 0.25, 0.125],
    'valid triple still computes',
  );

  assert.throws(
    () => composeCssBlendPremult({
      backdropPremult: [0.1, 0.2, 0.3], backdropAlpha: NaN,
      sourcePremult: [0.1, 0.2, 0.3], sourceAlpha: 1, mode: 'multiply',
    }),
    RangeError,
  );
  assert.throws(
    () => composeCssBlendPremult({
      backdropPremult: [0.1, 0.2, 0.3], backdropAlpha: 1,
      sourcePremult: [0.1, 0.2, 0.3], sourceAlpha: '0.5', mode: 'multiply',
    }),
    RangeError,
  );
  const ok = composeCssBlendPremult({
    backdropPremult: [0.1, 0.2, 0.3], backdropAlpha: 1,
    sourcePremult: [0.1, 0.2, 0.3], sourceAlpha: 1, mode: 'multiply',
  });
  assert.ok(ok.rgb.every(Number.isFinite), 'valid premult inputs stay finite');
});

test('m853-r1: empty-string blendMode falls back to a valid mixBlendMode alias', () => {
  const { env, pool, comp } = setup();
  const host = makeTarget(env, 800, 600);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  env.gl.viewport(0, 0, 800, 600);

  const h = comp.beginGroup({ opacity: 1, bounds: [0, 0, 30, 30], blendMode: '', mixBlendMode: 'screen' });
  assert.equal(h.cssBlendMode, 'screen', 'alias honored when blendMode is empty');
  assert.equal(h.blendId, 2);
  comp.endGroup(h);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m853: endGroup snapshots the backdrop and draws multiply/overlay with BLEND off and ONE/ZERO factors', () => {
  for (const [mode, id] of [['multiply', 1], ['overlay', 3], ['soft-light', 9], ['luminosity', 15]]) {
    const { env, pool, comp } = setup();
    const host = makeTarget(env, 800, 600);
    env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
    env.gl.viewport(0, 0, 800, 600);

    const h = comp.beginGroup({ opacity: 1, bounds: [10, 20, 40, 40], blendMode: mode });
    assert.equal(h.blendMode, mode, `${mode} entry mode`);
    assert.equal(h.cssBlendMode, mode);
    assert.equal(h.blendId, id, `${mode} blendId`);
    env.state.drawHistory.length = 0;
    env.state.copyHistory.length = 0;
    const params = comp.endGroup(h);

    assert.equal(params.blendId, id);
    assert.equal(params.cssBlendMode, mode);
    assert.equal(params.mixBlendMode, mode);
    assert.deepEqual(params.backdropRect, [10, 20, 40, 40], `${mode} backdropRect is the placement`);
    assert.ok(params.backdropTexture, `${mode} backdrop texture recorded`);
    assert.equal(params.backdropFrameWidth >= 40 && params.backdropFrameHeight >= 40, true);
    assert.equal(env.state.copyHistory.length, 1, `${mode} snapshot via copyTexSubImage2D`);
    assert.equal(env.state.copyHistory[0].readFramebuffer, host.fb, `${mode} copy reads parent FBO`);
    assert.equal(env.state.copyHistory[0].width, 40);
    assert.equal(env.state.copyHistory[0].height, 40);

    const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
    assert.equal(draw.blendEnabled, false, `${mode} shader pass draws with BLEND off`);
    assert.deepEqual(draw.blendFunc, [GL.ONE, GL.ZERO, GL.ONE, GL.ZERO], `${mode} ONE/ZERO replace factors`);
    assert.equal(draw.uniforms.u_blendId, id, `${mode} u_blendId uniform`);
    assert.equal(draw.uniforms.u_premult, 1);
    assert.equal(draw.uniforms.u_backdropPremult, 1);
    assert.deepEqual(draw.uniforms.u_backdropRect, [10, 20 + 40 - 64, 40, 40],
      `${mode} u_backdropRect anchors the sampling window on the bottom-left snapshot band (y1 - bucketH)`);
    assert.equal(draw.uniforms.u_backdrop !== undefined, true, 'backdrop sampler bound');
    assert.equal(draw.textures.u_backdrop, params.backdropTexture, 'backdrop texture sampled');
    assert.equal(draw.textures.u_texture, h.texture, 'layer texture still sampled');
    assert.equal(draw.framebuffer, host.fb, `${mode} draw targets parent FBO`);
    assert.equal(pool.getStats().inUse, 0, `${mode} layer + backdrop handles released`);
    assert.equal(env.state.framebuffers.draw, host.fb, `${mode} host FBO restored`);
    assert.deepEqual(env.state.viewport, [0, 0, 800, 600]);
    assert.deepEqual(env.errors, []);
  }
});

test('m853: mixBlendMode alias and straight-alpha (premultiplied:false) groups route through the same shader path', () => {
  const { env, pool, comp } = setup();
  const host = makeTarget(env, 800, 600);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  env.gl.viewport(0, 0, 800, 600);

  const h = comp.beginGroup({ opacity: 1, bounds: [0, 0, 30, 30], mixBlendMode: 'screen', premultiplied: false });
  assert.equal(h.blendMode, 'screen');
  assert.equal(h.cssBlendMode, 'screen');
  env.state.drawHistory.length = 0;
  comp.endGroup(h);
  const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.equal(draw.uniforms.u_blendId, 2, 'screen id via mixBlendMode alias');
  assert.equal(draw.uniforms.u_premult, 0, 'straight-alpha source is not unpremultiplied twice');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m853: caller blend hook still wins over the shader path for CSS modes', () => {
  const { env, pool, comp } = setup();
  const host = makeTarget(env, 800, 600);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  env.gl.viewport(0, 0, 800, 600);

  const h = comp.beginGroup({
    opacity: 1,
    bounds: [0, 0, 40, 40],
    blendMode: 'multiply',
    blend: { factors: ['SRC_ALPHA', 'ONE_MINUS_SRC_ALPHA', 'ONE', 'ZERO'], equation: 'FUNC_SUBTRACT' },
  });
  assert.equal(h.blendMode, 'hook');
  assert.equal(h.cssBlendMode, 'multiply');
  assert.equal(h.blendId, 0);
  env.state.drawHistory.length = 0;
  env.state.copyHistory.length = 0;
  comp.endGroup(h);
  const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.equal(env.state.copyHistory.length, 0, 'hook path takes no backdrop snapshot');
  assert.equal(draw.blendEnabled, true, 'hook keeps fixed-function blending on');
  assert.deepEqual(draw.blendFunc, [GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ZERO]);
  assert.deepEqual(draw.blendEquation, [GL.FUNC_SUBTRACT, GL.FUNC_SUBTRACT]);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m853: renderer compositeLayer hook receives blend metadata without a snapshot draw', () => {
  const seen = [];
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const comp = createLayerCompositor({
    gl: env.gl,
    fboPool: pool,
    renderer: {
      compositeLayer(params) {
        seen.push(params);
      },
    },
  });
  const host = makeTarget(env, 800, 600);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  env.gl.viewport(0, 0, 800, 600);
  env.state.copyHistory.length = 0;

  const h = comp.beginGroup({ opacity: 1, bounds: [5, 5, 30, 30], blendMode: 'difference' });
  assert.equal(h.blendMode, 'difference');
  assert.equal(h.blendId, 10);
  comp.endGroup(h);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].blendId, 10);
  assert.equal(seen[0].cssBlendMode, 'difference');
  assert.equal(seen[0].backdropTexture, null, 'renderer hook owns the backdrop; no snapshot taken');
  assert.equal(env.state.copyHistory.length, 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m853: nested CSS blend snapshots the parent layer FBO', () => {
  const { env, pool, comp } = setup();
  const host = makeTarget(env, 800, 600);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  env.gl.viewport(0, 0, 800, 600);

  const outer = comp.beginGroup({ opacity: 1, bounds: [0, 0, 200, 200] });
  const inner = comp.beginGroup({ opacity: 1, bounds: [10, 10, 50, 50], blendMode: 'darken' });
  env.state.copyHistory.length = 0;
  env.state.drawHistory.length = 0;
  const innerParams = comp.endGroup(inner);
  assert.equal(env.state.copyHistory[0].readFramebuffer, outer.fboHandle.framebuffer, 'snapshot reads parent layer FBO');
  assert.equal(innerParams.blendId, 4);
  const outerParams = comp.endGroup(outer);
  assert.equal(outerParams.blendId, 0, 'outer normal group stays on the fixed-function path');
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(env.state.framebuffers.draw, host.fb);
  assert.deepEqual(env.errors, []);
});

test('m853-r2: nested blend group crossing the parent layer edge clips the snapshot to the parent attachment', () => {
  const { env, pool, comp } = setup();
  const host = makeTarget(env, 800, 600);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  env.gl.viewport(0, 0, 800, 600);

  // Outer normal group [0, 0, 200, 200] rasterizes into a bucket-rounded
  // 224x224 layer FBO addressed through a root-sized negative-offset viewport.
  // The inner multiply group [190, 190, 40, 40] crosses the outer rect's
  // right/bottom edges: the snapshot source must be clipped to the parent
  // attachment viewport mapping instead of copying from outside it
  // (INVALID_VALUE) and blending against an unwritten backdrop.
  const outer = comp.beginGroup({ opacity: 1, bounds: [0, 0, 200, 200] });
  assert.deepEqual([outer.width, outer.height], [224, 224], 'outer layer FBO bucket size');
  const inner = comp.beginGroup({ opacity: 1, bounds: [190, 190, 40, 40], blendMode: 'multiply' });
  assert.deepEqual(inner.parentViewport, [0, -400, 800, 600], 'root-sized offset viewport over the parent layer');
  assert.deepEqual(inner.parentAttachmentSize, [224, 224], 'parent attachment size recorded on the entry');
  env.state.copyHistory.length = 0;
  const innerParams = comp.endGroup(inner);
  assert.equal(innerParams.blendId, 1);
  assert.deepEqual(innerParams.backdropRect, [190, 190, 34, 10], 'placement clipped to the parent attachment page region');
  assert.deepEqual(innerParams.parentAttachmentSize, [224, 224]);
  assert.equal(env.state.copyHistory.length, 1, 'in-attachment snapshot copy recorded');
  assert.equal(env.state.copyHistory[0].readFramebuffer, outer.fboHandle.framebuffer, 'snapshot reads parent layer FBO');
  assert.equal(env.state.copyHistory[0].srcX, 190, 'copy source x inside the parent attachment');
  assert.equal(env.state.copyHistory[0].srcY, 0, 'copy source y inside the parent attachment');
  assert.equal(env.state.copyHistory[0].width, 34);
  assert.equal(env.state.copyHistory[0].height, 10);
  assert.deepEqual(env.errors, [], 'no INVALID_VALUE from an out-of-attachment copy');

  comp.endGroup(outer);
  assert.equal(pool.getStats().inUse, 0, 'layer + backdrop handles released');
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(env.state.framebuffers.draw, host.fb, 'host FBO restored');
  assert.deepEqual(env.errors, []);
});

test('m853-r2: nested blend group fully outside the parent layer fails closed with state restored', () => {
  const { env, pool, comp } = setup();
  const host = makeTarget(env, 800, 600);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  env.gl.viewport(0, 0, 800, 600);

  const outer = comp.beginGroup({ opacity: 1, bounds: [0, 0, 200, 200] });
  const inner = comp.beginGroup({ opacity: 1, bounds: [300, 300, 40, 40], blendMode: 'multiply' });
  env.state.copyHistory.length = 0;
  assert.throws(() => comp.endGroup(inner), /no visible backdrop region/, 'empty intersection fails closed instead of blending against an unwritten backdrop');
  assert.equal(env.state.copyHistory.length, 0, 'no out-of-attachment snapshot attempted');
  assert.equal(comp.getStackDepth(), 1, 'outer group still open after the fail-closed throw');
  assert.equal(pool.getStats().inUse, 1, 'inner layer FBO released; only the outer layer remains');

  comp.endGroup(outer);
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0, 'outer layer released');
  assert.equal(env.state.framebuffers.draw, host.fb, 'host FBO restored');
  assert.deepEqual(env.state.viewport, [0, 0, 800, 600], 'host viewport restored');
  assert.deepEqual(env.errors, [], 'no INVALID_VALUE recorded');
});

test('m853: CSS blend over the default framebuffer snapshots via blitFramebuffer', () => {
  const { env, pool, comp } = setup();
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, null);
  env.gl.viewport(0, 0, 800, 600);

  const h = comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40], blendMode: 'screen', parentFramebuffer: null });
  env.state.blitHistory.length = 0;
  env.state.drawHistory.length = 0;
  const params = comp.endGroup(h);
  assert.equal(params.blendId, 2);
  assert.equal(env.state.blitHistory.length, 1, 'default-FB snapshot via blit');
  assert.equal(env.state.blitHistory[0].drawFramebuffer !== null, true);
  const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.equal(draw.framebuffer, null, 'composite draws to the default framebuffer');
  assert.equal(draw.uniforms.u_blendId, 2);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m853: fail-closed when no backdrop snapshot path exists; unknown modes throw before acquire', () => {
  const { env, pool, comp } = setup();
  const host = makeTarget(env, 800, 600);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  env.gl.viewport(0, 0, 800, 600);

  assert.throws(
    () => comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40], blendMode: 'bogus-mode' }),
    (err) => err.code === 'ERR_UNSUPPORTED_BLEND_MODE' && err.unsupported === true,
  );
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(comp.getStackDepth(), 0);

  const savedCopy = env.gl.copyTexSubImage2D;
  const savedBlit = env.gl.blitFramebuffer;
  delete env.gl.copyTexSubImage2D;
  delete env.gl.blitFramebuffer;
  try {
    const h = comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40], blendMode: 'multiply' });
    assert.throws(() => comp.endGroup(h), /requires copyTexSubImage2D or blitFramebuffer/);
    assert.equal(comp.getStackDepth(), 0);
    assert.equal(pool.getStats().inUse, 0, 'layer FBO released after fail-closed throw');
    assert.equal(env.state.framebuffers.draw, host.fb, 'host FBO restored after throw');
  } finally {
    env.gl.copyTexSubImage2D = savedCopy;
    env.gl.blitFramebuffer = savedBlit;
  }
  assert.deepEqual(env.errors, []);
});
