import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';

const { createLayerCompositor } = await import(srcModuleUrl('group-layer.mjs'));

function setup(options = {}) {
  const env = createMockGL();
  env.gl.viewport(0, 0, 1280, 800);
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool, ...options });
  return { env, pool, comp };
}

const STATE_MUTATORS = [
  'bindFramebuffer', 'viewport', 'clearColor', 'clear', 'enable', 'disable',
  'blendFunc', 'blendFuncSeparate', 'blendEquation', 'blendEquationSeparate',
  'useProgram', 'bindVertexArray', 'activeTexture', 'bindTexture', 'scissor', 'drawArrays',
];

function mutatorCallCount(env) {
  let total = 0;
  for (const name of STATE_MUTATORS) total += env.callsTo(name).length;
  return total;
}

test('zero-opacity group: skips FBO clear/bind, blend setup and composite draw while keeping the drawn params contract', () => {
  const { env, pool, comp } = setup();
  const drawn = comp.endGroup(comp.beginGroup({ opacity: 0.5, bounds: [5, 6, 40, 30], radii: [4, 4, 4, 4] }));
  assert.equal(env.state.drawHistory.length, 1);
  assert.equal(pool.getStats().inUse, 0);
  env.clearCalls();
  const drawsBefore = env.state.drawHistory.length;
  const clearsBefore = env.state.clearHistory.length;
  const fbBefore = env.state.framebuffers.draw;
  const viewportBefore = env.state.viewport.slice();

  const handle = comp.beginGroup({ opacity: 0, bounds: [5, 6, 40, 30], radii: [4, 4, 4, 4] });
  assert.equal(handle.opacity, 0);
  assert.equal(handle.skipped, true, 'entry is marked skipped for callers that rasterize group content');
  assert.equal(handle.transparent, true);
  assert.equal(comp.getStackDepth(), 1);
  assert.equal(mutatorCallCount(env), 0, 'zero-opacity beginGroup issues no GL state mutation');
  assert.equal(env.state.framebuffers.draw, fbBefore);
  assert.deepEqual(env.state.viewport, viewportBefore);
  assert.equal(env.state.clearHistory.length, clearsBefore, 'no offscreen clear for a discarded group');

  const params = comp.endGroup(handle);
  assert.equal(mutatorCallCount(env), 0, 'zero-opacity endGroup issues no GL state mutation');
  assert.equal(env.state.drawHistory.length, drawsBefore, 'zero composite draws');
  assert.equal(params.skipped, true);
  assert.equal(params.transparent, true);
  assert.equal(params.opacity, 0);
  assert.equal(params.alpha, 0);
  assert.deepEqual(params.rect, drawn.rect);
  assert.deepEqual(params.uvRect, drawn.uvRect);
  assert.deepEqual(params.quadMatrix, drawn.quadMatrix);
  assert.deepEqual(params.drawViewport, drawn.drawViewport);
  assert.equal(params.framebuffer, drawn.framebuffer);
  for (const key of Object.keys(drawn)) {
    assert.ok(key in params, `skipped params keep drawn key ${key}`);
  }
  const stats = comp.getStats();
  assert.equal(stats.skippedDraws, 1);
  assert.equal(stats.skippedGroups, 1);
  assert.equal(stats.compositeDraws, 1);
  assert.equal(stats.drawCalls, 1);
  assert.equal(stats.acquireCount, stats.releaseCount);
  assert.equal(stats.leaked, 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('zero-opacity fast path covers negative opacity (clamped to 0) and the alpha alias', () => {
  const { env, pool, comp } = setup();
  comp.endGroup(comp.beginGroup({ opacity: 0.5, bounds: [0, 0, 40, 40] }));
  const cases = [
    { opacity: -2, bounds: [0, 0, 40, 40] },
    { alpha: 0, bounds: [0, 0, 40, 40] },
    { opacity: 0, alpha: 0.9, bounds: [0, 0, 40, 40] },
  ];
  for (const opts of cases) {
    env.clearCalls();
    const drawsBefore = env.state.drawHistory.length;
    const h = comp.beginGroup(opts);
    assert.equal(h.opacity, 0);
    assert.equal(h.skipped, true);
    const p = comp.endGroup(h);
    assert.equal(p.skipped, true);
    assert.equal(p.opacity, 0);
    assert.equal(env.state.drawHistory.length, drawsBefore);
    assert.equal(mutatorCallCount(env), 0);
    assert.equal(pool.getStats().inUse, 0);
  }
  const stats = comp.getStats();
  assert.equal(stats.skippedDraws, 3);
  assert.equal(stats.skippedGroups, 3);
  assert.equal(stats.compositeDraws, 1);
  assert.equal(stats.acquireCount, 4);
  assert.equal(stats.releaseCount, 4);
  assert.deepEqual(env.errors, []);
});

test('opacity 0.5, 1 and absent/null opacity keep the full drawn path', () => {
  const { env, pool, comp } = setup();
  const cases = [
    [{ opacity: 0.5, bounds: [10, 20, 100, 60] }, 0.5, false],
    [{ opacity: 1, bounds: [10, 20, 100, 60] }, 1, false],
    [{ opacity: null, bounds: [10, 20, 100, 60] }, 1, false],
    [{ bounds: [10, 20, 100, 60] }, 1, false],
  ];
  for (const [opts, expectedOpacity, isSkipped] of cases) {
    env.clearCalls();
    const drawsBefore = env.state.drawHistory.length;
    const h = comp.beginGroup(opts);
    assert.equal(h.opacity, expectedOpacity);
    assert.equal(h.skipped, isSkipped ? true : undefined);
    assert.ok(env.callsTo('clear').length >= 1, 'drawn group clears its layer FBO');
    const p = comp.endGroup(h);
    assert.equal(env.state.drawHistory.length, drawsBefore + 1, 'composite quad drawn');
    assert.equal(p.skipped, undefined);
    assert.equal(p.transparent, undefined);
    assert.equal(p.opacity, expectedOpacity);
    const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
    assert.equal(draw.uniforms.u_opacity, expectedOpacity);
    assert.equal(pool.getStats().inUse, 0);
  }
  const stats = comp.getStats();
  assert.equal(stats.compositeDraws, 4);
  assert.equal(stats.skippedDraws, 0);
  assert.equal(stats.skippedGroups, 0);
  assert.equal(stats.acquireCount, 4);
  assert.equal(stats.releaseCount, 4);
  assert.deepEqual(env.errors, []);
});

test('zero-opacity group calls no composite renderer hook but still fires onBeginGroup/onEndGroup', () => {
  const compositeCalls = [];
  const beginCalls = [];
  const endCalls = [];
  const { env, pool, comp } = setup({
    renderer: {
      compositeLayer(params) { compositeCalls.push(params); },
      compositeGroup(params) { compositeCalls.push(params); },
      onBeginGroup(entry) { beginCalls.push(entry.groupId); },
      onEndGroup(entry) { endCalls.push(entry.groupId); },
    },
  });
  const drawn = comp.endGroup(comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40] }));
  const skipped = comp.endGroup(comp.beginGroup({ opacity: 0, bounds: [0, 0, 40, 40] }));
  assert.equal(compositeCalls.length, 1, 'renderer receives no composite for opacity 0');
  assert.equal(compositeCalls[0].opacity, 1);
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.transparent, true);
  assert.equal(drawn.skipped, undefined);
  assert.equal(beginCalls.length, 2);
  assert.equal(endCalls.length, 2);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(env.state.drawHistory.length, 0, 'renderer hook owns the draw; no raw GL draw');
  assert.deepEqual(env.errors, []);
});

test('nested zero-opacity group emits no composite draw and unwind restores caller state when the outer group is zero opacity', () => {
  const { env, pool, comp } = setup();
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, null);
  env.gl.viewport(0, 0, 1280, 800);

  const outer = comp.beginGroup({ opacity: 0.5, bounds: [0, 0, 200, 150] });
  const inner = comp.beginGroup({ opacity: 0, bounds: [10, 10, 80, 60] });
  assert.equal(inner.skipped, true);
  env.clearCalls();
  const drawsBefore = env.state.drawHistory.length;
  const innerParams = comp.endGroup(inner);
  assert.equal(innerParams.skipped, true);
  assert.equal(env.state.drawHistory.length, drawsBefore, 'skipped inner group draws nothing');
  assert.equal(env.state.framebuffers.draw, outer.framebuffer, 'outer layer target intact');
  assert.equal(pool.getStats().inUse, 1);
  comp.endGroup(outer);
  assert.equal(env.state.drawHistory.length, drawsBefore + 1, 'outer group composites once');
  assert.equal(pool.getStats().inUse, 0);

  const outerZero = comp.beginGroup({ opacity: 0, bounds: [0, 0, 200, 150] });
  comp.beginGroup({ opacity: 0.5, bounds: [10, 10, 80, 60] });
  assert.equal(comp.unwind('zero-outer-test').length, 2);
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(env.state.framebuffers.draw, null, 'caller framebuffer restored through skipped outer group');
  assert.deepEqual(env.state.viewport, [0, 0, 1280, 800]);
  assert.ok(outerZero.skipped);
  assert.deepEqual(env.errors, []);
});

test('per-frame params arrays are not shared between groups and repeated zero-opacity groups stay balanced', () => {
  const { env, pool, comp } = setup();
  const p1 = comp.endGroup(comp.beginGroup({ opacity: 0.5, bounds: [0, 0, 40, 30] }));
  const p2 = comp.endGroup(comp.beginGroup({ opacity: 0.5, bounds: [10, 10, 80, 60] }));
  for (const key of ['rect', 'uvRect', 'quadMatrix', 'contentMatrix', 'drawViewport', 'layerSize', 'frameSize', 'placementRect', 'viewport']) {
    assert.notEqual(p1[key], p2[key], `params.${key} must not alias across groups`);
  }
  for (let i = 0; i < 200; i += 1) {
    const h = comp.beginGroup({ opacity: i % 2 === 0 ? 0 : 0.5, bounds: [i % 50, i % 30, 40, 30] });
    const p = comp.endGroup(h);
    if (i % 2 === 0) assert.equal(p.skipped, true);
    else assert.equal(p.skipped, undefined);
  }
  const stats = comp.getStats();
  assert.equal(stats.opened, 202);
  assert.equal(stats.closed, 202);
  assert.equal(stats.skippedDraws, 100);
  assert.equal(stats.skippedGroups, 100);
  assert.equal(stats.compositeDraws, 102);
  assert.equal(stats.acquireCount, stats.releaseCount);
  assert.equal(stats.leaked, 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});
