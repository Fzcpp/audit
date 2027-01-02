import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import {
  createLayerCompositor,
  classifyLayerBlendMode,
} from '../../src/air-composite/group-layer.mjs';

function setup() {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });
  return { env, pool, comp };
}

// G1 (blend hooks): ADR-037 group-layer requires blendEquationSeparate/blendFuncSeparate
// instead of silently falling back to non-separate entry points that drop alpha channels.
test('m693 blend: missing blendEquationSeparate fails closed with GROUP_LAYER_GL_CAPABILITY_MISSING and no fallback', () => {
  const { env, pool, comp } = setup();
  let blendEquationCalls = 0;
  const baseBlendEquation = env.gl.blendEquation.bind(env.gl);
  env.gl.blendEquation = (...args) => { blendEquationCalls += 1; return baseBlendEquation(...args); };
  env.gl.blendEquationSeparate = undefined;
  env.state.blendEquation = [GL.FUNC_SUBTRACT, GL.FUNC_SUBTRACT];
  assert.throws(
    () => comp.beginGroup({
      opacity: 1,
      bounds: [0, 0, 40, 40],
      blend: { factors: ['ONE', 'ZERO', 'ONE', 'ZERO'], equationSeparate: ['FUNC_SUBTRACT', 'FUNC_ADD'] },
    }),
    (err) => err.code === 'GROUP_LAYER_GL_CAPABILITY_MISSING' && /blendEquationSeparate/.test(err.message),
  );
  assert.equal(blendEquationCalls, 0, 'non-separate blendEquation fallback never runs');
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(comp.getStackDepth(), 0);
});

test('m693 blend: missing blendFuncSeparate fails closed with GROUP_LAYER_GL_CAPABILITY_MISSING and no fallback', () => {
  const { env, pool, comp } = setup();
  let blendFuncCalls = 0;
  const baseBlendFunc = env.gl.blendFunc.bind(env.gl);
  env.gl.blendFunc = (...args) => { blendFuncCalls += 1; return baseBlendFunc(...args); };
  delete env.gl.blendFuncSeparate;
  env.state.blendFunc = [9, 9, 9, 9];
  assert.throws(
    () => comp.beginGroup({
      opacity: 1,
      bounds: [0, 0, 40, 40],
      premultiplied: false,
      blend: { factors: ['SRC_ALPHA', 'ONE_MINUS_SRC_ALPHA', 'ONE', 'ZERO'] },
    }),
    (err) => err.code === 'GROUP_LAYER_GL_CAPABILITY_MISSING' && /blendFuncSeparate/.test(err.message),
  );
  assert.equal(blendFuncCalls, 0, 'non-separate blendFunc fallback never runs');
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(comp.getStackDepth(), 0);
  assert.deepEqual(env.errors, []);
});

// G2 (blend hooks): a blend hook used to satisfy ANY unsupported mode name, including
// typos. Only known CSS separable/non-separable modes may be satisfied by a hook.
test('m693 blend: unknown blend mode names stay unsupported even with a hook; known CSS modes still hook', () => {
  assert.equal(classifyLayerBlendMode('bogus-mode', { hasProgrammableHook: true }).supported, false);
  assert.equal(classifyLayerBlendMode('bogus-mode', { hasProgrammableHook: true }).mode, 'unsupported');
  assert.equal(classifyLayerBlendMode('bogus-mode').supported, false);
  assert.equal(classifyLayerBlendMode('multiply', { hasProgrammableHook: true }).supported, true);
  assert.equal(classifyLayerBlendMode('multiply').supported, true, 'M853: default shader path supports CSS modes');
  assert.equal(classifyLayerBlendMode('multiply', { hasProgrammableShaderPath: false }).supported, false);

  const { pool, comp } = setup();
  assert.throws(
    () => comp.beginGroup({
      opacity: 1,
      bounds: [0, 0, 20, 20],
      blendMode: 'bogus-mode',
      blend: { factors: ['ONE', 'ZERO', 'ONE', 'ZERO'] },
    }),
    (err) => err.code === 'ERR_UNSUPPORTED_BLEND_MODE' && err.unsupported === true,
  );
  assert.equal(pool.getStats().inUse, 0, 'rejected before FBO acquire');
  assert.equal(comp.getStackDepth(), 0);

  const h = comp.beginGroup({
    opacity: 1,
    bounds: [0, 0, 20, 20],
    blendMode: 'multiply',
    blend: { factors: ['ONE', 'ZERO', 'ONE', 'ZERO'] },
  });
  assert.equal(h.blendMode, 'hook');
  comp.endGroup(h);
  assert.equal(pool.getStats().inUse, 0);
});

// G3 (FBO lifecycle): clearIdle was the only lifecycle method that did not fail closed
// after dispose(). It now refuses like acquire/resize; dispose stays idempotent.
test('m693 fbo: clearIdle refuses after dispose like acquire/resize; dispose stays idempotent', () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });
  const h = pool.acquire({ width: 32, height: 32 });
  pool.release(h);
  assert.equal(pool.getStats().allocated, 1);
  pool.clearIdle();
  assert.equal(pool.getStats().allocated, 0, 'clearIdle frees the idle slot');
  pool.dispose();
  assert.equal(pool.getStats().disposed, true);
  assert.equal(pool.getStats().allocated, 0);
  assert.throws(() => pool.clearIdle(), /disposed/i);
  assert.throws(() => pool.acquire({ width: 16, height: 16 }), /disposed/i);
  assert.throws(() => pool.resize(256, 256), /disposed/i);
  pool.dispose();
  assert.equal(pool.getStats().disposed, true, 'second dispose is a no-op');
  assert.deepEqual(env.errors, []);
});

// G4 (group opacity isolation lifecycle): createLayerCompositor had no dispose(), so
// abandoning it with open groups leaked pooled FBOs until an explicit unwind(). dispose()
// unwinds (releasing FBOs, restoring root GL state), is idempotent, rejects new groups,
// and never disposes the caller-owned pool.
test('m693 group: dispose unwinds open groups, releases FBOs, rejects beginGroup, keeps caller pool alive', () => {
  const { env, pool, comp } = setup();
  env.gl.viewport(0, 0, 800, 600);
  const outer = comp.beginGroup({ opacity: 0.5, bounds: [0, 0, 80, 80] });
  comp.beginGroup({ opacity: 0.5, bounds: [10, 10, 40, 40] });
  assert.equal(comp.getStackDepth(), 2);
  assert.equal(pool.getStats().inUse, 2);
  assert.equal(outer.opacity, 0.5, 'nested group keeps its own opacity (isolation unchanged)');

  comp.dispose();
  assert.equal(comp.disposed, true);
  assert.equal(comp.getStats().disposed, true);
  assert.equal(comp.getStackDepth(), 0, 'dispose unwound every open group');
  assert.equal(pool.getStats().inUse, 0, 'all FBOs released');
  assert.equal(comp.getStats().leaked, 0);
  assert.equal(pool.disposed, false, 'caller-owned pool is not disposed by the compositor');
  assert.deepEqual(env.state.viewport, [0, 0, 800, 600], 'root viewport restored');

  assert.throws(
    () => comp.beginGroup({ opacity: 1, bounds: [0, 0, 10, 10] }),
    /disposed/i,
  );
  assert.equal(pool.getStats().inUse, 0, 'disposed beginGroup acquires nothing');
  comp.dispose();
  assert.equal(comp.disposed, true, 'second dispose is a no-op');
  assert.deepEqual(env.errors, []);
});
