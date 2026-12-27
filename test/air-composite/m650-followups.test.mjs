import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { createLayerCompositor } from '../../src/air-composite/group-layer.mjs';
import { createCompositePipeline } from '../../src/air-composite/composite-pipeline.mjs';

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

test('m650: opacity null defaults to 1 like undefined (group is not silently skipped)', () => {
  const { env, pool, comp } = setup();
  const host = makeTarget(env, 800, 600);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  env.gl.viewport(0, 0, 800, 600);

  const h = comp.beginGroup({ opacity: null, bounds: [0, 0, 40, 40] });
  assert.equal(h.opacity, 1, 'null opacity keeps the default 1');
  const drawsBefore = env.state.drawHistory.length;
  const params = comp.endGroup(h);
  assert.equal(params.opacity, 1);
  assert.equal(params.skipped, undefined, 'null-opacity group composites, it is not skipped');
  assert.equal(env.state.drawHistory.length, drawsBefore + 1, 'composite quad drawn');
  assert.equal(pool.getStats().inUse, 0);

  // explicit 0 stays 0 (skip path unchanged)
  const h0 = comp.beginGroup({ opacity: 0, bounds: [0, 0, 40, 40] });
  assert.equal(h0.opacity, 0);
  const p0 = comp.endGroup(h0);
  assert.equal(p0.skipped, true);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m650: hooked CSS blend mode reports blendMode hook while cssBlendMode keeps the request', () => {
  const { env, pool, comp } = setup();
  const h = comp.beginGroup({
    opacity: 1,
    bounds: [0, 0, 40, 40],
    blendMode: 'multiply',
    blend: { factors: ['ONE', 'ZERO', 'ONE', 'ZERO'], equation: 'FUNC_SUBTRACT' },
  });
  assert.equal(h.blendMode, 'hook', 'entry records that a caller hook supplied the blend');
  assert.equal(h.cssBlendMode, 'multiply', 'requested CSS mode preserved');
  assert.equal(h.requestedBlendMode, 'multiply');
  env.state.drawHistory.length = 0;
  const params = comp.endGroup(h);
  assert.equal(params.blendMode, 'hook');
  assert.equal(params.cssBlendMode, 'multiply');
  const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.deepEqual(draw.blendFunc, [GL.ONE, GL.ZERO, GL.ONE, GL.ZERO]);
  assert.deepEqual(draw.blendEquation, [GL.FUNC_SUBTRACT, GL.FUNC_SUBTRACT]);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m650: opacity-0 skipped params carry the same passthrough shape as the drawn path', () => {
  const { pool, comp } = setup();
  const filter = { kind: 'filter-steps', steps: [] };
  const h = comp.beginGroup({
    opacity: 0,
    bounds: [0, 0, 40, 40],
    blendMode: 'none',
    blend: { factors: ['ONE', 'ZERO', 'ONE', 'ZERO'] },
    filter,
    radii: 8,
    clipPath: { kind: 'rounded-rect', radii: [4, 4, 4, 4] },
    stencil: { op: 'notequal' },
  });
  const params = comp.endGroup(h);
  assert.equal(params.skipped, true);
  assert.equal(params.blendHook !== null && typeof params.blendHook === 'object', true, 'blendHook present on skipped params');
  assert.deepEqual(params.blendHook.factors, [GL.ONE, GL.ZERO, GL.ONE, GL.ZERO]);
  // M872: group filters are normalized fail-closed at beginGroup (empty
  // stepwise descriptors collapse to the identity null instead of passing
  // through by reference); a real step chain surfaces as a normalized
  // descriptor on params (covered by m872-filter-exec tests).
  assert.equal(params.filter, null, 'empty filter-steps normalizes to identity (null), not raw passthrough');
  assert.deepEqual(params.radii, [8, 8, 8, 8]);
  assert.equal(params.clipPath !== null && typeof params.clipPath === 'object', true);
  assert.deepEqual(params.stencil, { op: 'notequal' });
  assert.equal(params.blendMode, 'none', 'supported mode keeps its name; hook travels in blendHook');
  assert.equal(pool.getStats().inUse, 0);
});

test('m650: factory earlyRelease reaches backdrop items through the composite pipeline', () => {
  const env = createMockGL({ defaultViewportWidth: 640, defaultViewportHeight: 480 });
  env.gl.viewport(0, 0, 640, 480);
  const host = makeTarget(env, 640, 480);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const plan = { items: [{ kind: 8, bounds: [10, 10, 120, 80], blur: 6, radius: 4, opacity: 1 }] };

  const standard = createCompositePipeline({ gl: env.gl, fboPool: pool });
  const r0 = standard.composite({ viewport: [0, 0, 640, 480], plan });
  assert.equal(r0.ok, true);
  assert.equal(r0.backdropResult.items[0].result.earlyRelease, false, 'default keeps full handle set');
  const standardPeak = r0.backdropResult.items[0].result.peakInUse;
  assert.ok(standardPeak >= 2, 'default chain holds snapshot+passes concurrently');

  const early = createCompositePipeline({ gl: env.gl, fboPool: pool, earlyRelease: true });
  const r1 = early.composite({ viewport: [0, 0, 640, 480], plan });
  assert.equal(r1.ok, true);
  assert.equal(r1.backdropResult.items[0].result.earlyRelease, true, 'factory earlyRelease forwarded');
  assert.equal(r1.backdropResult.items[0].result.acquired, r1.backdropResult.items[0].result.released);
  assert.ok(r1.backdropResult.items[0].result.peakInUse < standardPeak, 'earlyRelease lowers peak handles');
  assert.equal(pool.getStats().inUse, 0, 'no handle leaked');
  assert.deepEqual(env.errors, []);
});
