import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';

const { runBackdropPass, shaderSources, createCompositePrograms } = await import(srcModuleUrl('blur.mjs'));
const {
  createLayerCompositor,
  classifyLayerBlendMode,
  normalizeBlendHook,
} = await import(srcModuleUrl('group-layer.mjs'));
const { createBackdropBlurPass } = await import(srcModuleUrl('backdrop-blur-pass.mjs'));
const { createCompositePipeline } = await import(srcModuleUrl('composite-pipeline.mjs'));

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

function groupCompositeDraws(env) {
  const programs = createCompositePrograms(env.gl);
  return env.drawsWithProgram(programs.groupLayer);
}

test('clip-path F2: group shader declares u_radius/u_layerSizePx SDF and default program uploads clamped radii', () => {
  const src = shaderSources.groupLayerFragment;
  assert.ok(src.includes('uniform vec4 u_radius'), 'group fragment declares u_radius');
  assert.ok(src.includes('uniform vec2 u_layerSizePx'), 'group fragment declares u_layerSizePx');
  assert.ok(src.includes('roundedBoxSdf'), 'group fragment has rounded-box SDF');
  assert.ok(src.includes('cornerRadiusFor'), 'group fragment selects per-corner radius');
  assert.ok(src.includes('coverage'), 'group fragment applies coverage');

  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });
  const h = comp.beginGroup({ opacity: 1, bounds: [0, 0, 80, 40], radii: [100, 5, 9, 3] });
  const params = comp.endGroup(h);

  const draws = groupCompositeDraws(env);
  assert.equal(draws.length, 1);
  assert.deepEqual(draws[0].uniforms.u_radius, [20, 5, 9, 3], 'radii clamped to half min dimension (40/2=20)');
  assert.deepEqual(draws[0].uniforms.u_layerSizePx, [80, 40]);
  assert.deepEqual(params.radii, [20, 5, 9, 3]);
  assert.equal(params.clipPath, null);
  assert.equal(params.stencil, null);
  assert.deepEqual(env.errors, []);
});

test('clip-path F2: zero radii keeps coverage identity and clipPath record drives radii + stencil passthrough', () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });

  const h1 = comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40] });
  comp.endGroup(h1);
  const draws1 = groupCompositeDraws(env);
  assert.deepEqual(draws1[0].uniforms.u_radius, [0, 0, 0, 0], 'no radii opts upload zeros (coverage 1.0 in shader)');

  const stencilOpt = { func: 'NOTEQUAL', ref: 0 };
  const h2 = comp.beginGroup({
    opacity: 1,
    bounds: [0, 0, 60, 30],
    clipPath: { kind: 'rounded-rect', radii: [4, 6, 8, 10], mode: 'stencil' },
    stencil: stencilOpt,
  });
  const params2 = comp.endGroup(h2);
  const draws = groupCompositeDraws(env);
  assert.deepEqual(draws[1].uniforms.u_radius, [4, 6, 8, 10]);
  assert.deepEqual(params2.clipPath.radii, [4, 6, 8, 10]);
  assert.equal(params2.clipPath.mode, 'stencil');
  assert.equal(params2.stencil, stencilOpt);
  assert.deepEqual(env.errors, []);
});

test('blend hook G4: classify with hook supports CSS modes; beginGroup applies numeric and symbolic factors', () => {
  const plain = classifyLayerBlendMode('multiply', { hasProgrammableShaderPath: false });
  assert.equal(plain.supported, false);
  assert.equal(plain.mode, 'multiply');
  const hooked = classifyLayerBlendMode('multiply', { hasProgrammableHook: true });
  assert.equal(hooked.supported, true);
  assert.equal(hooked.mode, 'multiply');
  assert.equal(hooked.reason, null);

  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });

  const h = comp.beginGroup({
    opacity: 1,
    bounds: [0, 0, 40, 40],
    blendMode: 'multiply',
    blend: { factors: ['ONE', 'ZERO', 'ONE', 'ZERO'], equation: 'FUNC_ADD' },
  });
  const params = comp.endGroup(h);
  const draws = groupCompositeDraws(env);
  assert.deepEqual(draws[0].blendFunc, [GL.ONE, GL.ZERO, GL.ONE, GL.ZERO], 'symbolic hook factors applied');
  assert.deepEqual(draws[0].blendEquation, [GL.FUNC_ADD, GL.FUNC_ADD]);
  assert.deepEqual(params.blendHook.factors, [GL.ONE, GL.ZERO, GL.ONE, GL.ZERO]);

  const rolledBack = classifyLayerBlendMode('multiply', { hasProgrammableShaderPath: false });
  assert.equal(rolledBack.supported, false, 'no shader path and no hook stays unsupported (no silent degrade)');
  assert.deepEqual(env.errors, []);
});

test('blend hook G4: invalid hook shapes throw before any FBO acquire', () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });
  const before = pool.getStats().inUse;

  assert.throws(
    () => comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40], blend: { factors: ['ONE'] } }),
    /exactly 4/,
  );
  assert.throws(
    () => comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40], blend: { factors: ['ONE', 'ZERO', 'ONE', 'NOPE'] } }),
    /unknown blend factor/,
  );
  assert.throws(
    () => comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40], blend: { factors: [1, 0, 1, 0], equation: 'BOGUS' } }),
    /unknown blend equation/,
  );
  assert.throws(
    () => comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40], blend: 42 }),
    /expected \{ factors/,
  );
  assert.equal(pool.getStats().inUse, before, 'no FBO leaked by rejected hooks');
  assert.equal(comp.getStackDepth(), 0);

  const norm = normalizeBlendHook(env.gl, { factors: [GL_SRC(), GL.ZERO, GL.ONE, GL.ZERO] });
  function GL_SRC() { return GL.SRC_ALPHA; }
  assert.deepEqual(norm.factors, [GL.SRC_ALPHA, GL.ZERO, GL.ONE, GL.ZERO]);
  assert.equal(norm.equation, null);
});

test('ping-pong F1: earlyRelease lowers peakInUse and balances counters; default keeps full set until return', () => {
  function run(extra) {
    const env = createMockGL({ defaultViewportWidth: 640, defaultViewportHeight: 480 });
    env.gl.viewport(0, 0, 640, 480);
    const host = makeTarget(env, 640, 480);
    env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
    const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
    const res = runBackdropPass({
      gl: env.gl,
      fboPool: pool,
      region: [20, 30, 160, 90],
      blurPx: 6,
      levels: 2,
      ...extra,
    });
    assert.equal(res.acquired, res.released, 'every acquired handle released');
    assert.equal(pool.getStats().inUse, 0);
    assert.deepEqual(env.errors, []);
    return res;
  }

  const standard = run({});
  assert.equal(standard.earlyRelease, false);
  assert.equal(standard.acquired, 6, 'snapshot + 5 chain passes at levels=2');
  assert.equal(standard.peakInUse, 6, 'default holds every handle until return');

  const early = run({ earlyRelease: true });
  assert.equal(early.earlyRelease, true);
  assert.equal(early.acquired, 6);
  assert.equal(early.peakInUse, 2, 'ping-pong keeps only prev/next live (snapshot is the first working buffer)');
  assert.ok(early.peakInUse < standard.peakInUse);
  assert.equal(early.passCount, standard.passCount);
  assert.deepEqual(
    early.passes.map((p) => p.kind),
    standard.passes.map((p) => p.kind),
    'pass chain identical with early release',
  );

  const big = run({ earlyRelease: true, levels: 600 });
  assert.ok(big.acquired >= 1000, `anti-quadratic guard exercised ${big.acquired} handles`);
  assert.equal(big.peakInUse, 2);
  assert.equal(big.acquired, big.released);
});

test('clear-color F3: backdrop pass and composite pipeline restore caller COLOR_CLEAR_VALUE', () => {
  const env = createMockGL({ defaultViewportWidth: 640, defaultViewportHeight: 480 });
  env.gl.viewport(0, 0, 640, 480);
  const host = makeTarget(env, 640, 480);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  env.gl.clearColor(0.25, 0.5, 0.75, 1);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const fboPool = pool;
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool });
  const res = pass.apply({
    items: [{
      kind: 8,
      bounds: [10, 10, 120, 80],
      blur: 6,
      radius: 4,
      opacity: 1,
    }],
  });
  assert.equal(res.ok, true);
  assert.deepEqual(env.state.clearColor, [0.25, 0.5, 0.75, 1], 'caller clear color restored after backdrop wrapper');

  const pipeline = createCompositePipeline({
    gl: env.gl,
    layers: [{
      phase: 'present',
      run() {
        env.gl.clearColor(0.9, 0.8, 0.7, 0.6);
      },
    }],
  });
  const out = pipeline.composite({ viewport: [0, 0, 640, 480], plan: { items: [] } });
  assert.equal(out.ok, true);
  assert.deepEqual(env.state.clearColor, [0.25, 0.5, 0.75, 1], 'caller clear color restored after pipeline composite');
  pipeline.dispose();
  assert.deepEqual(env.errors, []);
});
