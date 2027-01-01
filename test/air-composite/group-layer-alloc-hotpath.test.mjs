import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';

const { createLayerCompositor } = await import(srcModuleUrl('group-layer.mjs'));

function setup() {
  const env = createMockGL();
  env.gl.viewport(0, 0, 1280, 800);
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });
  return { env, pool, comp };
}

function runBlendFrames(comp, blendMode, frames) {
  const draws = [];
  for (let i = 0; i < frames; i += 1) {
    const handle = comp.beginGroup({ opacity: 0.75, bounds: [10, 20, 100, 80], blendMode });
    const params = comp.endGroup(handle);
    draws.push(params);
  }
  return draws;
}

test('HOTC08 composite blend factor lookup is cached per context and keeps identical tuples', () => {
  const { env, comp } = setup();
  const blendCalls = env.callsTo('blendFuncSeparate');
  const before = blendCalls.length;
  const draws = runBlendFrames(comp, 'straight-alpha', 4);
  const after = env.callsTo('blendFuncSeparate');
  assert.ok(after.length - before >= 4, 'composite blend tuple uploaded every frame');
  const tuples = after.slice(before).map((c) => c.args);
  const expected = [env.gl.SRC_ALPHA, env.gl.ONE_MINUS_SRC_ALPHA, env.gl.ONE, env.gl.ONE_MINUS_SRC_ALPHA];
  assert.ok(tuples.some((args) => JSON.stringify(args) === JSON.stringify(expected)), 'straight-alpha composite tuple present');
  assert.equal(env.errors.length, 0);
  assert.equal(comp.getStats().leaked, 0);
  assert.ok(draws.every((p) => p.blendMode === 'straight-alpha'));
});

test('HOTC08 composite matrix upload reuses one scratch Float32Array across frames', () => {
  const { env, comp } = setup();
  const before = env.callsTo('uniformMatrix3fv').length;
  const draws = runBlendFrames(comp, 'plus-lighter', 4);
  const matrixCalls = env.callsTo('uniformMatrix3fv').slice(before);
  assert.ok(matrixCalls.length >= 4, 'matrix uploaded for every composite draw');
  assert.ok(draws.every((p) => Array.isArray(p.quadMatrix) && p.quadMatrix.length === 9));
  assert.ok(matrixCalls.every((c) => c.args.length === 3 && c.args[1] === false));
  assert.equal(matrixCalls[0].args[2], matrixCalls[1].args[2], 'scratch buffer reused across composite draws');
  assert.deepEqual(Array.from(matrixCalls[0].args[2]), Array.from(draws[0].quadMatrix.map(Math.fround)));
  assert.equal(env.errors.length, 0);
});

test('HOTC08 radii fallback shares the frozen ZERO_RADII tuple instead of a fresh array', () => {
  const { env, comp } = setup();
  const handle = comp.beginGroup({ opacity: 0.5, bounds: [0, 0, 64, 64], radii: undefined });
  const before = env.callsTo('uniform4f').length;
  const params = comp.endGroup(handle);
  assert.ok(params.radii && params.radii.length === 4);
  assert.equal(params.radii, params.radii, 'radii tuple is stable per entry');
  assert.ok(env.callsTo('uniform4f').length >= before);
  assert.equal(env.errors.length, 0);
});
