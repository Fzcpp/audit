import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { createLayerCompositor, normalizeGroupOpacity } from '../../src/air-composite/group-layer.mjs';

function setup(options = {}) {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool, ...options });
  return { env, pool, comp };
}

function uniformUploads(env, name) {
  return env.callsTo('uniform1f').filter((c) => c.args[0] && c.args[0].name === name);
}

test('M987 opacity group: transparent clear, child alpha-neutral interior, single u_opacity + premult composite', () => {
  const { env, pool, comp } = setup();
  const h = comp.beginGroup({ opacity: 0.5, bounds: [10, 20, 100, 60] });
  assert.equal(h.opacity, 0.5);
  assert.equal(h.premultiplied, true);
  // (a) Group FBO cleared transparent; interior blend is plain premult-over
  // at full child strength — group opacity is installed nowhere for
  // children to multiply by.
  const clears = env.state.clearHistory.filter((r) => r.framebuffer === h.framebuffer);
  assert.equal(clears.length, 1, 'exactly one clear of the group FBO');
  assert.deepEqual(clears[0].clearColor, [0, 0, 0, 0], 'group cleared fully transparent');
  assert.equal(clears[0].mask & GL.COLOR_BUFFER_BIT, GL.COLOR_BUFFER_BIT);
  assert.deepEqual(env.state.blendFunc, [GL.ONE, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE_MINUS_SRC_ALPHA],
    'children accumulate with premult-over at their own alpha');
  assert.deepEqual(h.interiorBlend, [GL.ONE, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE_MINUS_SRC_ALPHA],
    'recorded interior blend carries no group-alpha multiplier');
  assert.equal(uniformUploads(env, 'u_opacity').length, 0, 'no opacity uniform touched during child phase');
  assert.equal(env.callsTo('drawArrays').length, 0, 'beginGroup only binds/clears the layer');

  env.clearCalls();
  env.calls.length = 0;
  const params = comp.endGroup(h);
  assert.equal(params.opacity, 0.5);
  assert.equal(params.alpha, 0.5, 'params expose the same single group alpha as opacity and alpha');
  assert.equal(params.skipped, undefined);
  const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.equal(draw.framebuffer, null, 'composites onto the parent (screen) target');
  assert.equal(draw.textures.u_texture, h.texture, 'samples the finished group texture');
  assert.equal(draw.uniforms.u_opacity, 0.5, 'group alpha uploaded exactly as u_opacity');
  assert.equal(uniformUploads(env, 'u_opacity').length, 1, 'group alpha uploaded ONCE at composite');
  assert.equal(uniformUploads(env, 'u_opacity')[0].args[1], 0.5);
  assert.equal(draw.uniforms.u_filterAlpha, 1, 'identity filter alpha (M872 contract): no second opacity multiply');
  assert.deepEqual(draw.blendFunc, [GL.ONE, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE_MINUS_SRC_ALPHA],
    'premultiplied group texture composites with ONE / ONE_MINUS_SRC_ALPHA');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('M987 opacity group: non-transparent caller clearColor is forced transparent for opacity<1 groups', () => {
  const { env, pool, comp } = setup();
  const h = comp.beginGroup({ opacity: 0.5, bounds: [0, 0, 40, 40], clearColor: [0.5, 0.25, 0.125, 1] });
  const rec = env.state.clearHistory[env.state.clearHistory.length - 1];
  assert.equal(rec.framebuffer, h.framebuffer);
  assert.deepEqual(rec.clearColor, [0, 0, 0, 0], 'opacity group starts (0,0,0,0) so overlaps cannot double-dim against a baked clear');
  comp.endGroup(h);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('M987 nested opacity groups: inner alpha applies into outer FBO, outer alpha only at screen composite', () => {
  const { env, pool, comp } = setup();
  const outer = comp.beginGroup({ opacity: 0.5, bounds: [0, 0, 400, 300] });
  const inner = comp.beginGroup({ opacity: 0.5, bounds: [50, 40, 120, 90] });
  assert.equal(inner.parentGroupId, outer.groupId);
  assert.deepEqual(env.state.blendFunc, [GL.ONE, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE_MINUS_SRC_ALPHA],
    'inner children still accumulate at full child alpha inside the inner FBO');

  env.calls.length = 0;
  env.state.drawHistory.length = 0;
  comp.endGroup(inner);
  assert.equal(env.state.drawHistory.length, 1);
  const innerDraw = env.state.drawHistory[0];
  assert.equal(innerDraw.framebuffer, outer.framebuffer, 'inner group composites into the OUTER layer FBO');
  assert.equal(innerDraw.textures.u_texture, inner.texture);
  assert.equal(innerDraw.uniforms.u_opacity, 0.5, 'inner alpha applied exactly once, here');
  assert.equal(innerDraw.uniforms.u_filterAlpha, 1, 'identity filter alpha: effective 0.5*0.5 comes from the two levels, not a squared uniform');
  assert.equal(uniformUploads(env, 'u_opacity').length, 1, 'one u_opacity upload for the inner composite');
  assert.deepEqual(innerDraw.blendFunc, [GL.ONE, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE_MINUS_SRC_ALPHA]);
  assert.deepEqual(env.state.blendFunc, [GL.ONE, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE_MINUS_SRC_ALPHA],
    'outer interior blend restored alpha-neutral after inner composite (never 0.5-multiplied child state)');
  assert.equal(env.state.framebuffers.draw, outer.framebuffer);

  env.calls.length = 0;
  comp.endGroup(outer);
  const outerDraw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.equal(outerDraw.framebuffer, null, 'outer group composites to screen');
  assert.equal(outerDraw.textures.u_texture, outer.texture);
  assert.equal(outerDraw.uniforms.u_opacity, 0.5, 'outer alpha applied once at screen composite');
  assert.equal(uniformUploads(env, 'u_opacity').length, 1);
  assert.deepEqual(outerDraw.blendFunc, [GL.ONE, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE_MINUS_SRC_ALPHA]);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(comp.getStats().leaked, 0);
  assert.deepEqual(env.errors, []);
});

test('M987 opacity=1 group: identity composite path (u_opacity 1, u_filterAlpha 1, premult blend)', () => {
  const { env, pool, comp } = setup();
  const h = comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40] });
  assert.equal(h.opacity, 1);
  comp.endGroup(h);
  const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.equal(draw.uniforms.u_opacity, 1, 'identity group alpha: no dimming applied zero or twice');
  assert.equal(draw.uniforms.u_filterAlpha, 1, 'identity filter alpha per M872 custom-program contract');
  assert.equal(draw.uniforms.u_filterStepCount, 0);
  assert.deepEqual(draw.blendFunc, [GL.ONE, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE_MINUS_SRC_ALPHA]);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('M987 alpha alias: beginGroup({ alpha }) composites at that alpha exactly once; explicit opacity wins', () => {
  const { env, pool, comp } = setup();
  const byAlpha = comp.beginGroup({ alpha: 0.5, bounds: [0, 0, 40, 40] });
  assert.equal(byAlpha.opacity, 0.5, 'alpha alias folded into the single group opacity');
  const p1 = comp.endGroup(byAlpha);
  assert.equal(p1.opacity, 0.5);
  assert.equal(p1.alpha, 0.5);
  assert.equal(env.state.drawHistory[env.state.drawHistory.length - 1].uniforms.u_opacity, 0.5);

  const both = comp.beginGroup({ opacity: 0.25, alpha: 0.75, bounds: [0, 0, 40, 40] });
  assert.equal(both.opacity, 0.25, 'explicit opacity wins over the alias');
  comp.endGroup(both);
  assert.equal(env.state.drawHistory[env.state.drawHistory.length - 1].uniforms.u_opacity, 0.25);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('M987 renderer hook path: params carry the single group alpha (opacity === alpha)', () => {
  const received = [];
  const { env, pool, comp } = setup({ renderer: { compositeLayer(p) { received.push(p); } } });
  const h = comp.beginGroup({ opacity: 0.5, bounds: [0, 0, 40, 40] });
  const params = comp.endGroup(h);
  assert.equal(received.length, 1);
  assert.equal(received[0], params);
  assert.equal(params.opacity, 0.5);
  assert.equal(params.alpha, 0.5);
  assert.equal(params.alpha, params.opacity, 'hook hosts see one consistent group alpha, applied once by the hook');
  assert.equal(env.callsTo('drawArrays').length, 0, 'hook owns the draw; compositor emits none');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('M987 hostile alpha: NaN/Infinity fail closed before acquire; hostile getters/Proxy propagate once before acquire', () => {
  const { env, pool, comp } = setup();
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 'abc']) {
    assert.throws(() => comp.beginGroup({ opacity: bad, bounds: [0, 0, 40, 40] }), RangeError, `opacity ${String(bad)}`);
    assert.throws(() => comp.beginGroup({ alpha: bad, bounds: [0, 0, 40, 40] }), RangeError, `alpha ${String(bad)}`);
    assert.equal(pool.getStats().inUse, 0, 'no FBO acquired for a non-finite alpha');
    assert.equal(comp.getStackDepth(), 0);
  }

  // Wrap numeric objects coerce once via Number().
  const wrapped = comp.beginGroup({ opacity: { valueOf() { return 0.5; } }, bounds: [0, 0, 40, 40] });
  assert.equal(wrapped.opacity, 0.5);
  comp.endGroup(wrapped);

  // Hostile getter: read exactly once, original error propagates before any FBO acquire.
  let reads = 0;
  const hostile = { bounds: [0, 0, 40, 40] };
  Object.defineProperty(hostile, 'opacity', {
    enumerable: true,
    get() { reads += 1; throw new Error('getter boom'); },
  });
  assert.throws(
    () => comp.beginGroup(hostile),
    (err) => err instanceof Error && err.message === 'getter boom',
  );
  assert.equal(reads, 1, 'opacity getter read exactly once');
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(comp.getStackDepth(), 0);

  // Proxy whose get trap throws on opacity: same fail-closed surface.
  const proxied = new Proxy({ bounds: [0, 0, 40, 40] }, {
    get(target, prop, receiver) {
      if (prop === 'opacity') throw new Error('proxy boom');
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.throws(
    () => comp.beginGroup(proxied),
    (err) => err instanceof Error && err.message === 'proxy boom',
  );
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(comp.getStackDepth(), 0);
  assert.deepEqual(env.errors, []);
});

test('M987 normalizeGroupOpacity: defaults, clamps, and fail-closed non-finite values', () => {
  assert.equal(normalizeGroupOpacity(undefined), 1);
  assert.equal(normalizeGroupOpacity(null), 1);
  assert.equal(normalizeGroupOpacity(0), 0);
  assert.equal(normalizeGroupOpacity(0.5), 0.5);
  assert.equal(normalizeGroupOpacity(1), 1);
  assert.equal(normalizeGroupOpacity(5), 1, 'clamped to [0,1]');
  assert.equal(normalizeGroupOpacity(-2), 0, 'clamped to [0,1]');
  assert.equal(normalizeGroupOpacity('0.25'), 0.25, 'numeric strings coerce like Number()');
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 'abc']) {
    assert.throws(() => normalizeGroupOpacity(bad), RangeError, `normalizeGroupOpacity(${String(bad)})`);
  }
});

test('M987 straight-alpha interior (premultiplied:false) keeps composite premult-over with single u_opacity', () => {
  const { env, pool, comp } = setup();
  const h = comp.beginGroup({ opacity: 0.5, bounds: [0, 0, 40, 40], premultiplied: false });
  assert.deepEqual(env.state.blendFunc, [GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE_MINUS_SRC_ALPHA],
    'straight-alpha children accumulate at their own alpha (no group multiplier)');
  comp.endGroup(h);
  const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.equal(draw.uniforms.u_opacity, 0.5);
  assert.equal(draw.uniforms.u_filterAlpha, 1);
  assert.deepEqual(draw.blendFunc, [GL.ONE, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE_MINUS_SRC_ALPHA],
    'group texture is premultiplied at composite regardless of interior mode');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});
