import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';

const BASE_SHA = '8af3cab29f07f0321006cf95a27db8d51891a256';

const {
  createLayerCompositor,
  shouldAllocateGroupLayer,
  computeGroupPaintBounds,
  resolveDefaultGroupBoundsKernel,
} = await import(srcModuleUrl('group-layer.mjs'));

function setup() {
  const env = createMockGL({ defaultViewportWidth: 800, defaultViewportHeight: 600 });
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool, viewport: [0, 0, 800, 600] });
  return { env, pool, comp };
}

test('group-layer fail-closed opt (BASE_SHA pin): host opacity getter throw propagates without FBO acquire', () => {
  assert.equal(typeof BASE_SHA, 'string');
  assert.equal(BASE_SHA.length, 40);
  const { comp } = setup();
  const boom = new Error('host opacity getter exploded');
  const opts = {
    bounds: [0, 0, 40, 40],
    get opacity() { throw boom; },
  };
  assert.throws(() => comp.beginGroup(opts), (err) => err === boom);
  assert.throws(() => shouldAllocateGroupLayer(opts), (err) => err === boom);
  assert.equal(comp.getStackDepth(), 0);
});

test('group-layer fail-closed opt: hostile child bounds and filter getters propagate instead of fallback sizing', () => {
  const { comp } = setup();
  const boundsBoom = new Error('child bounds getter fault');
  const child = {
    get bounds() { throw boundsBoom; },
  };
  assert.throws(
    () => computeGroupPaintBounds({ x: 0, y: 0, width: 10, height: 10 }, [child]),
    (err) => err === boundsBoom,
  );
  assert.throws(
    () => comp.beginGroup({ opacity: 0.5, children: [child] }),
    (err) => err === boundsBoom,
  );

  const filterBoom = new Error('child boxShadow getter fault');
  const shadowChild = {
    bounds: [0, 0, 10, 10],
    get boxShadow() { throw filterBoom; },
  };
  assert.throws(() => shouldAllocateGroupLayer({ opacity: 1, children: [shadowChild] }), (err) => err === filterBoom);
  assert.throws(() => comp.beginGroup({ opacity: 1, bounds: [0, 0, 10, 10], children: [shadowChild] }), (err) => err === filterBoom);
  assert.equal(comp.getStackDepth(), 0);
});

test('group-layer fail-closed opt: composite drawArrays GL fault restores bindings, releases FBOs, and throws typed cause chain', () => {
  const { env, pool, comp } = setup();
  const drawBoom = new Error('GL drawArrays device lost');
  env.gl.drawArrays = () => { throw drawBoom; };
  const callerFb = env.state.framebuffers.draw;
  const handle = comp.beginGroup({ opacity: 0.5, bounds: [10, 20, 40, 40], parentFramebuffer: null });
  assert.throws(
    () => comp.endGroup(handle),
    (err) => err.code === 'GROUP_COMPOSITE_DRAW_FAILED' && err.cause === drawBoom,
  );
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(comp.getStats().leaked, 0);
  assert.equal(env.state.framebuffers.draw, callerFb);
});

test('group-layer fail-closed opt: CSS blend snapshot GL fault never falls back to blit or unblended pass and releases leases', () => {
  const { env, pool, comp } = setup();
  const texBoom = new Error('copyTexSubImage2D failed');
  env.gl.copyTexSubImage2D = () => { throw texBoom; };
  const blitFallbackSpy = [];
  env.gl.blitFramebuffer = (...args) => { blitFallbackSpy.push(args); };
  const parentFb = env.createFramebuffer();
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, parentFb);
  const drawCallsBefore = env.callsTo('drawArrays').length;
  const handle = comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40], blendMode: 'multiply' });
  assert.throws(
    () => comp.endGroup(handle),
    (err) => err.code === 'GROUP_COMPOSITE_DRAW_FAILED' && err.cause === texBoom,
  );
  assert.equal(blitFallbackSpy.length, 0, 'blit fallback spy never called after copy failure');
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(comp.getStats().leaked, 0);
  assert.equal(env.callsTo('drawArrays').length, drawCallsBefore, 'unblended draw fallback never ran');
  assert.equal(env.state.framebuffers.draw, parentFb, 'parent draw framebuffer restored');
});

test('group-layer fail-closed opt: missing blendFuncSeparate rejects partial GL context instead of WebGL1 fallback', () => {
  const { env, pool } = setup();
  delete env.gl.blendFuncSeparate;
  const fallbackSpy = [];
  env.gl.blendFunc = (...args) => { fallbackSpy.push(args); };
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });
  assert.throws(
    () => comp.beginGroup({ opacity: 0.5, bounds: [0, 0, 40, 40] }),
    (err) => err.code === 'GROUP_LAYER_GL_CAPABILITY_MISSING',
  );
  assert.equal(typeof resolveDefaultGroupBoundsKernel, 'function');
  assert.equal(fallbackSpy.length, 0, 'non-separate blendFunc fallback spy never called');
});
