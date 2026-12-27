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

// G1 (blend hooks): when a context lacks blendEquationSeparate/blendFuncSeparate, the
// composite draw used to skip the upload entirely and keep stale caller blend state.
// The non-separate fallbacks (blendEquation/blendFunc) now carry the RGB channel.
test('m693 blend: missing blendEquationSeparate falls back to blendEquation (no stale equation)', () => {
  const { env, pool, comp } = setup();
  env.gl.blendEquationSeparate = undefined;
  env.state.blendEquation = [GL.FUNC_SUBTRACT, GL.FUNC_SUBTRACT];
  const h = comp.beginGroup({
    opacity: 1,
    bounds: [0, 0, 40, 40],
    blend: { factors: ['ONE', 'ZERO', 'ONE', 'ZERO'], equationSeparate: ['FUNC_SUBTRACT', 'FUNC_ADD'] },
  });
  comp.endGroup(h);
  const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.equal(draw.blendEquation[0], GL.FUNC_SUBTRACT, 'RGB equation reaches the draw via fallback');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);

  // No-hook default mode also resets to FUNC_ADD through the same fallback.
  env.state.blendEquation = [GL.FUNC_SUBTRACT, GL.FUNC_SUBTRACT];
  const h2 = comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40] });
  comp.endGroup(h2);
  const draw2 = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.equal(draw2.blendEquation[0], GL.FUNC_ADD, 'default FUNC_ADD applied via fallback');
  assert.equal(pool.getStats().inUse, 0);
});

test('m693 blend: missing blendFuncSeparate falls back to blendFunc for hook and interior draws', () => {
  const { env, pool, comp } = setup();
  delete env.gl.blendFuncSeparate;
  env.state.blendFunc = [9, 9, 9, 9];
  const h = comp.beginGroup({
    opacity: 1,
    bounds: [0, 0, 40, 40],
    premultiplied: false,
    blend: { factors: ['SRC_ALPHA', 'ONE_MINUS_SRC_ALPHA', 'ONE', 'ZERO'] },
  });
  assert.deepEqual(
    env.state.blendFunc.slice(0, 2),
    [GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA],
    'interior straight-alpha factors applied via fallback at beginGroup',
  );
  comp.endGroup(h);
  const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.deepEqual(draw.blendFunc.slice(0, 2), [GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA], 'hook factors applied via fallback at composite');
  assert.equal(pool.getStats().inUse, 0);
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
