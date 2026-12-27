import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import {
  createLayerCompositor,
  normalizeMatrix2D,
  classifyLayerBlendMode,
  normalizeLayerBlendMode,
} from '../../src/air-composite/group-layer.mjs';
import { createBackdropBlurPass } from '../../src/air-composite/backdrop-blur-pass.mjs';

function setup() {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });
  return { env, pool, comp };
}

// M667 GAP-A: normalizeMatrix2D finite validation must cover 9/16/object paths, not only len-6.
test('m667: normalizeMatrix2D rejects non-finite elements on 9/16/object paths', () => {
  assert.deepEqual(normalizeMatrix2D([1, 0, 0, 1, 0, 0]), [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(normalizeMatrix2D({ a: 1, b: 0, c: 0, d: 0, e: 0, f: 0 }), [1, 0, 0, 0, 0, 0]);
  const m16 = new Array(16).fill(0); m16[0] = 1; m16[5] = 1; m16[10] = 1; m16[15] = 1;
  assert.deepEqual(normalizeMatrix2D(m16), [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(normalizeMatrix2D([1, 0, 0, 0, 1, 0, 0, 0, 1]), [1, 0, 0, 1, 0, 0]);

  const bad16 = new Array(16).fill(0); bad16[5] = Number.NaN;
  assert.throws(() => normalizeMatrix2D(bad16), RangeError);
  assert.throws(() => normalizeMatrix2D([1, 0, 0, 0, Infinity, 0, 0, 0, 1]), RangeError);
  assert.throws(() => normalizeMatrix2D({ a: 1, b: 0, c: 0, d: Number.NaN, e: 0, f: 0 }), RangeError);
  assert.throws(() => normalizeMatrix2D({ a: 1, b: 0, c: 0, d: 1, tx: Infinity, ty: 0 }), RangeError);
  assert.throws(() => normalizeMatrix2D([1, 0, 0, Number.NaN, 0, 0]), RangeError);
  assert.deepEqual(normalizeMatrix2D(undefined), [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(normalizeMatrix2D(null), [1, 0, 0, 1, 0, 0]);
});

// M667 GAP-B: empty/whitespace blendMode string is the CSS initial value (normal), not an error.
test('m667: empty or whitespace blendMode defaults to premult-over like null', () => {
  for (const empty of ['', '   ', ' \t\n ']) {
    const info = classifyLayerBlendMode(empty);
    assert.equal(info.mode, 'premult-over');
    assert.equal(info.supported, true);
    assert.equal(info.cssBlendMode, 'normal');
    assert.equal(normalizeLayerBlendMode(empty), 'premult-over');
  }
  // Regression: real modes unchanged.
  assert.equal(normalizeLayerBlendMode('normal'), 'premult-over');
  assert.equal(normalizeLayerBlendMode('plus-lighter'), 'plus-lighter');
  assert.equal(normalizeLayerBlendMode('multiply'), 'unsupported');
  assert.equal(classifyLayerBlendMode('multiply').supported, false);
  // End-to-end: beginGroup with empty blendMode must not throw or leak.
  const { pool, comp } = setup();
  const h = comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40], blendMode: '' });
  const params = comp.endGroup(h);
  assert.equal(params.blendMode, 'premult-over');
  assert.equal(pool.getStats().inUse, 0);
});

// M667 GAP-C: invalid clearColor must fail closed before any handle is retained or GL state corrupted.
test('m667: beginGroup rejects short/non-finite clearColor without leaking FBOs or corrupting state', () => {
  const { env, pool, comp } = setup();
  const callerCC = [0.11, 0.22, 0.33, 1];
  env.gl.clearColor(...callerCC);
  env.gl.viewport(0, 0, 640, 480);

  for (const bad of [[1, 0], [0, 0, 0, Number.NaN], [0, 0, 0], 'red', 42]) {
    assert.throws(
      () => comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40], clearColor: bad }),
      (err) => err instanceof TypeError || err instanceof RangeError,
    );
    assert.equal(pool.getStats().inUse, 0, `no FBO leaked for clearColor=${String(bad)}`);
    assert.equal(comp.getStackDepth(), 0);
    assert.deepEqual(env.state.clearColor, callerCC, 'caller clearColor untouched on failure');
    assert.deepEqual(env.state.viewport, [0, 0, 640, 480]);
  }
  // Valid clearColor still accepted and cleared to it.
  const h = comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40], clearColor: [0.5, 0.25, 0.125, 1] });
  assert.deepEqual(env.state.clearColor, [0.5, 0.25, 0.125, 1]);
  comp.endGroup(h);
  assert.deepEqual(env.state.clearColor, callerCC, 'caller clearColor restored after valid group');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

// M667 GAP-D: createSlot must clean up the framebuffer when createTexture throws (and vice versa).
test('m667: fbo-pool createSlot cleans up partial resources when texture creation throws', () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });
  const beforeFb = env.state.framebuffersCreated.size;
  const origCreateTex = env.gl.createTexture;
  env.gl.createTexture = () => { throw new Error('context lost'); };
  assert.throws(() => pool.acquire({ width: 32, height: 32 }), /context lost/);
  env.gl.createTexture = origCreateTex;
  assert.equal(env.state.framebuffersCreated.size, beforeFb, 'orphan framebuffer deleted');
  assert.ok(env.callsTo('deleteFramebuffer').length >= 1, 'deleteFramebuffer called for partial slot');
  assert.equal(pool.getStats().allocated, 0);
  assert.equal(pool.getStats().inUse, 0);
  // Pool still usable after the failure.
  const h = pool.acquire({ width: 32, height: 32 });
  pool.release(h);
  assert.equal(pool.getStats().inUse, 0);

  // Symmetric: createFramebuffer throws -> no texture created, stats clean, bindings restored.
  const env2 = createMockGL();
  const pool2 = createFboPool({ gl: env2.gl, maxWidth: 512, maxHeight: 512 });
  const origCreateFb = env2.gl.createFramebuffer;
  env2.gl.createFramebuffer = () => { throw new Error('fb failed'); };
  assert.throws(() => pool2.acquire({ width: 32, height: 32 }), /fb failed/);
  env2.gl.createFramebuffer = origCreateFb;
  assert.equal(pool2.getStats().allocated, 0);
  assert.equal(env2.state.textures.size, 0, 'no texture allocated when framebuffer creation fails');
});

// M667 GAP-E: disposed backdrop pass fails closed via structured error in both modes (documented contract).
test('m667: disposed backdrop pass throws DISPOSED even with throwOnError false', () => {
  const env = createMockGL();
  const pass = createBackdropBlurPass({ gl: env.gl, throwOnError: false });
  pass.dispose();
  assert.equal(pass.disposed, true);
  assert.throws(
    () => pass.apply([{ kind: 8, bounds: [0, 0, 10, 10], blur: 2 }]),
    (err) => err.name === 'BackdropBlurPassError' && /DISPOSED/.test(err.code),
  );
  pass.dispose(); // idempotent
  assert.equal(pass.disposed, true);
});
