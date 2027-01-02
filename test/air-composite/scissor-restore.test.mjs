import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';

const { runBackdropPass } = await import(srcModuleUrl('blur.mjs'));
const { createLayerCompositor } = await import(srcModuleUrl('group-layer.mjs'));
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

function mutateScissor(env) {
  env.gl.scissor(1, 2, 50, 60);
  env.gl.disable(env.gl.SCISSOR_TEST);
}

test('scissor-restore: group-layer endGroup restores caller scissor box and enable bit', () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });
  env.gl.scissor(11, 22, 300, 200);
  env.gl.enable(env.gl.SCISSOR_TEST);

  const h = comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40] });
  mutateScissor(env);
  comp.endGroup(h);

  assert.deepEqual(env.state.scissorBox, [11, 22, 300, 200], 'caller scissor box restored after endGroup');
  assert.equal(env.state.enabled.has(env.gl.SCISSOR_TEST), true, 'caller SCISSOR_TEST enable restored');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('scissor-restore: group-layer unwind restores caller scissor box for nested groups', () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });
  env.gl.scissor(5, 6, 70, 80);
  env.gl.enable(env.gl.SCISSOR_TEST);

  comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40] });
  comp.beginGroup({ opacity: 1, bounds: [0, 0, 24, 24] });
  mutateScissor(env);
  const released = comp.unwind('test');

  assert.equal(released.length, 2);
  assert.deepEqual(env.state.scissorBox, [5, 6, 70, 80], 'caller scissor box restored after unwind');
  assert.equal(env.state.enabled.has(env.gl.SCISSOR_TEST), true);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('scissor-restore: blur runBackdropPass restores caller scissor box mutated during the pass', () => {
  const env = createMockGL({ defaultViewportWidth: 640, defaultViewportHeight: 480 });
  env.gl.viewport(0, 0, 640, 480);
  const host = makeTarget(env, 640, 480);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  env.gl.scissor(11, 22, 333, 222);
  env.gl.enable(env.gl.SCISSOR_TEST);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });

  const origCopy = env.gl.copyTexSubImage2D;
  env.gl.copyTexSubImage2D = function mutatedCopy(...args) {
    const r = origCopy.apply(this, args);
    env.gl.scissor(7, 8, 90, 80);
    return r;
  };

  const res = runBackdropPass({
    gl: env.gl,
    fboPool: pool,
    region: [20, 30, 160, 90],
    blurPx: 6,
  });

  assert.equal(res.skipped, false);
  assert.deepEqual(env.errors, []);
  assert.deepEqual(env.state.scissorBox, [11, 22, 333, 222], 'caller scissor box restored after backdrop pass');
  assert.equal(env.state.enabled.has(env.gl.SCISSOR_TEST), true, 'caller SCISSOR_TEST enable restored');
  assert.equal(pool.getStats().inUse, 0);
});

test('scissor-restore: composite-pipeline layer scissor mutation is rolled back on success and on layer failure', () => {
  const env = createMockGL({ defaultViewportWidth: 640, defaultViewportHeight: 480 });
  const host = makeTarget(env, 640, 480);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  env.gl.scissor(13, 14, 210, 120);
  env.gl.enable(env.gl.SCISSOR_TEST);

  const okPipeline = createCompositePipeline({
    gl: env.gl,
    layers: [{
      phase: 'present',
      run() {
        env.gl.scissor(9, 9, 99, 99);
        env.gl.disable(env.gl.SCISSOR_TEST);
      },
    }],
  });
  const ok = okPipeline.composite({ viewport: [0, 0, 640, 480], plan: { items: [] } });
  assert.equal(ok.ok, true);
  assert.deepEqual(env.state.scissorBox, [13, 14, 210, 120], 'caller scissor box restored after successful composite');
  assert.equal(env.state.enabled.has(env.gl.SCISSOR_TEST), true);

  assert.throws(
    () => createCompositePipeline({ gl: env.gl, errorMode: 'return', layers: [] }),
    (err) => err.name === 'CompositePipelineError'
      && err.code === 'ERR_AIR_COMPOSITE_PIPELINE_INVALID_OPTIONS',
  );

  const failPipeline = createCompositePipeline({
    gl: env.gl,
    layers: [{
      phase: 'present',
      run() {
        env.gl.scissor(3, 3, 33, 33);
        env.gl.disable(env.gl.SCISSOR_TEST);
        throw new Error('layer boom');
      },
    }],
  });
  assert.throws(
    () => failPipeline.composite({ viewport: [0, 0, 640, 480], plan: { items: [] } }),
    (err) => err.name === 'CompositePipelineError'
      && err.code === 'ERR_AIR_COMPOSITE_PIPELINE_LAYER_FAILED'
      && err.cause
      && err.cause.message === 'layer boom',
  );
  assert.deepEqual(env.state.scissorBox, [13, 14, 210, 120], 'caller scissor box restored after failed composite');
  assert.equal(env.state.enabled.has(env.gl.SCISSOR_TEST), true);
  okPipeline.dispose();
  failPipeline.dispose();
  assert.deepEqual(env.errors, []);
});
