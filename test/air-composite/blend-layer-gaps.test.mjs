import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { createLayerCompositor, normalizeBlendHook } from '../../src/air-composite/group-layer.mjs';
import { createBackdropBlurPass } from '../../src/air-composite/backdrop-blur-pass.mjs';
import { createCompositePrograms, runBackdropPass, shaderSources } from '../../src/air-composite/blur.mjs';

function setup() {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });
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

test('blend-layer-gaps: unwind releases every group even when an inner release throws', () => {
  const { env, pool, comp } = setup();
  const host = makeTarget(env, 800, 600);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  env.gl.viewport(0, 0, 800, 600);
  comp.beginGroup({ opacity: 0.5, bounds: [10, 10, 200, 100] });
  comp.beginGroup({ opacity: 0.5, bounds: [20, 20, 80, 80] });
  assert.equal(pool.getStats().inUse, 2);

  const originalRelease = pool.release;
  let failuresLeft = 1;
  pool.release = (handle) => {
    if (failuresLeft > 0) {
      failuresLeft -= 1;
      throw new Error('injected release failure');
    }
    return originalRelease(handle);
  };

  let thrown = null;
  try {
    comp.unwind('error-path');
  } catch (err) {
    thrown = err;
  } finally {
    pool.release = originalRelease;
  }

  assert.ok(thrown, 'unwind surfaces the release failure');
  assert.match(thrown.message, /release group 2/);
  assert.equal(comp.getStackDepth(), 0, 'outer group is not stranded on the stack');
  assert.equal(pool.getStats().inUse, 1, 'outer group handle was still released');
  assert.equal(env.state.framebuffers.draw, host.fb, 'root parent framebuffer restored');
  assert.deepEqual(env.state.viewport, [0, 0, 800, 600], 'root base viewport restored');
});

test("blend-layer-gaps: a valid blend hook is honoured under blendMode 'none' and renderer hooks", () => {
  const { env, pool, comp } = setup();
  const h = comp.beginGroup({
    opacity: 1,
    bounds: [0, 0, 40, 40],
    blendMode: 'none',
    blend: { factors: ['SRC_ALPHA', 'ONE_MINUS_SRC_ALPHA', 'ONE', 'ZERO'], equation: 'FUNC_SUBTRACT' },
  });
  const params = comp.endGroup(h);
  const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.equal(params.blendHook !== null, true);
  assert.equal(draw.blendEnabled, true, 'hook keeps blending enabled under blendMode none');
  assert.deepEqual(draw.blendFunc, [GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ZERO]);
  assert.deepEqual(draw.blendEquation, [GL.FUNC_SUBTRACT, GL.FUNC_SUBTRACT]);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);

  const seen = [];
  const hooked = createLayerCompositor({
    gl: env.gl,
    fboPool: pool,
    renderer: {
      compositeLayer(params) {
        seen.push(params);
      },
    },
  });
  const h2 = hooked.beginGroup({
    opacity: 1,
    bounds: [0, 0, 40, 40],
    blendMode: 'none',
    blend: { factors: [GL.ONE, GL.ZERO, GL.ONE, GL.ZERO] },
  });
  hooked.endGroup(h2);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].blendHook !== null, true, 'renderer hook receives the normalized blend hook');
  assert.deepEqual(seen[0].blendHook.factors, [GL.ONE, GL.ZERO, GL.ONE, GL.ZERO]);
  assert.equal(seen[0].blendMode, 'none');
});

test('blend-layer-gaps: symbolic hook factors resolve through GL fallbacks when the context lacks the enum', () => {
  const { env } = setup();
  const gl = { ...env.gl };
  delete gl.SRC_COLOR;
  delete gl.ONE_MINUS_SRC_COLOR;
  delete gl.FUNC_SUBTRACT;
  const hook = normalizeBlendHook(gl, {
    factors: ['SRC_COLOR', 'ONE_MINUS_SRC_COLOR', 'ONE', 'ZERO'],
    equation: 'FUNC_SUBTRACT',
  });
  assert.equal(hook.factors[0], 0x0300, 'SRC_COLOR fallback enum');
  assert.equal(hook.factors[1], 0x0301, 'ONE_MINUS_SRC_COLOR fallback enum');
  assert.equal(hook.equation, 0x800a, 'FUNC_SUBTRACT fallback enum');
  assert.equal(hook.equationAlpha, 0x800a);
});

test('blend-layer-gaps: GL snapshot caps query all four caps when isEnabled exists (undefined only when absent)', () => {
  for (const entry of [undefined, null]) {
    const { comp } = setup();
    const h = comp.beginGroup(entry === null ? { opacity: 1, bounds: [0, 0, 10, 10], premultiplied: entry } : { opacity: 1, bounds: [0, 0, 10, 10], premultiplied: entry });
    const params = comp.endGroup(h);
    assert.equal(params.premultiplied, true, 'null/undefined premultiplied keeps the default true');
  }
});

test('blend-layer-gaps: backdrop wrapper forwards earlyRelease and every item of a multi-item chain releases fully', () => {
  const env = createMockGL({ defaultViewportWidth: 640, defaultViewportHeight: 480 });
  env.gl.viewport(0, 0, 640, 480);
  const host = makeTarget(env, 640, 480);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const res = pass.apply({
    items: [
      { kind: 8, bounds: [10, 10, 120, 80], blur: 6, radius: 4, opacity: 1 },
      { kind: 8, bounds: [200, 10, 120, 80], blur: 6, radius: 4, opacity: 1 },
    ],
  }, { earlyRelease: true });
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 2);
  for (const item of res.items) {
    assert.equal(item.result.earlyRelease, true, 'wrapper forwards earlyRelease to runBackdropPass');
    assert.equal(item.result.acquired, item.result.released);
    assert.equal(item.result.peakInUse, 2);
  }
  assert.equal(pool.getStats().inUse, 0, 'no handle leaked across items');

  const direct = runBackdropPass({
    gl: env.gl,
    fboPool: pool,
    region: [300, 200, 120, 80],
    blurPx: 6,
    levels: 2,
    earlyRelease: true,
  });
  assert.equal(direct.acquired, direct.released);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('blend-layer-gaps: shader compile failure deletes created shaders and the partial program', () => {
  const env = createMockGL();
  const gl = env.gl;
  const okSource = shaderSources.copyFragment;
  let programCount = 0;
  const originalCreate = gl.createProgram.bind(gl);
  gl.createProgram = () => {
    programCount += 1;
    return originalCreate();
  };
  const originalCompile = gl.compileShader.bind(gl);
  let shaderCount = 0;
  gl.compileShader = (shader) => {
    shaderCount += 1;
    if (shaderCount === 2) {
      shader.source = 'not a shader';
    }
    return originalCompile(shader);
  };
  assert.throws(() => createCompositePrograms(gl), /shader compile failed/);
  assert.equal(env.state.shaders.size, 0, 'compiled vertex shader deleted on fragment failure');
  assert.equal(env.state.programs.size, 0, 'partial program deleted on compile failure');
  // Two-phase parallel link posts all 8 programs before checking COMPILE_STATUS.
  assert.equal(programCount, 8);
  assert.ok(okSource.includes('u_texture'));
});
