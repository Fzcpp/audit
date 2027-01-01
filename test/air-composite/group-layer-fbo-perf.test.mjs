import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';

const { createLayerCompositor } = await import(srcModuleUrl('group-layer.mjs'));

function setup(poolOptions = {}) {
  const env = createMockGL();
  env.gl.viewport(0, 0, 1280, 800);
  const pool = createFboPool({
    gl: env.gl,
    maxWidth: 2048,
    maxHeight: 2048,
    bucketSize: 32,
    ...poolOptions,
  });
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });
  return { env, pool, comp };
}

function drawGroupFrame(comp, bounds = [10, 20, 100, 80], extra = {}) {
  const handle = comp.beginGroup({ opacity: 0.75, bounds, ...extra });
  const params = comp.endGroup(handle);
  return { handle, params };
}

test('m588 pool reuse: same-size groups across frames allocate FBO/texture once', () => {
  const { env, pool, comp } = setup();
  const frames = 6;
  for (let i = 0; i < frames; i += 1) {
    drawGroupFrame(comp);
  }
  assert.equal(env.callsTo('createFramebuffer').length, 1, 'framebuffer created once across frames');
  assert.equal(env.callsTo('createTexture').length, 1, 'texture created once across frames');
  assert.equal(env.callsTo('deleteFramebuffer').length, 0, 'no per-frame framebuffer churn');
  const stats = pool.getStats();
  assert.equal(stats.allocated, 1);
  assert.equal(stats.inUse, 0);
  assert.equal(stats.allocationCount, 1);
  assert.equal(stats.reuseCount, frames - 1, 'every frame after the first reuses the idle slot');
  assert.equal(stats.free, 1);
  assert.equal(comp.getStats().leaked, 0);
  assert.deepEqual(env.errors, []);
});

test('m588 pool reuse: nested different-size groups keep distinct slots and never alias', () => {
  const { env, pool, comp } = setup();
  const outer = comp.beginGroup({ opacity: 0.5, bounds: [0, 0, 128, 64] });
  const inner = comp.beginGroup({ opacity: 0.5, bounds: [8, 8, 64, 32] });
  assert.notEqual(outer.slotId, inner.slotId, 'different bucket sizes get distinct slots');
  assert.notEqual(outer.framebuffer, inner.framebuffer);
  assert.notEqual(outer.texture, inner.texture);
  assert.ok(outer.width >= 128 && outer.height >= 64);
  assert.ok(inner.width >= 64 && inner.height >= 32);
  assert.equal(pool.getStats().inUse, 2);
  comp.endGroup(inner);
  comp.endGroup(outer);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(pool.getStats().allocated, 2);

  // Reopen both sizes in the next frame: both slots are reused, no new allocation.
  const createdFb = env.callsTo('createFramebuffer').length;
  const outer2 = comp.beginGroup({ opacity: 0.5, bounds: [0, 0, 128, 64] });
  const inner2 = comp.beginGroup({ opacity: 0.5, bounds: [8, 8, 64, 32] });
  assert.equal(outer2.slotId, outer.slotId);
  assert.equal(inner2.slotId, inner.slotId);
  comp.endGroup(inner2);
  comp.endGroup(outer2);
  assert.equal(env.callsTo('createFramebuffer').length, createdFb, 'second frame allocates nothing');
  assert.deepEqual(env.errors, []);
});

test('m588 pool caps: a size sweep stays within maxSlots and reuses after eviction', () => {
  const { env, pool, comp } = setup({ maxSlots: 4 });
  for (let w = 32; w <= 320; w += 32) {
    drawGroupFrame(comp, [0, 0, w, 32]);
    assert.ok(pool.getStats().allocated <= 4, `allocated ${pool.getStats().allocated} exceeds maxSlots`);
  }
  assert.equal(pool.getStats().allocated, 4);
  assert.ok(env.callsTo('deleteFramebuffer').length > 0, 'LRU eviction destroys excess idle slots');
  assert.equal(env.state.framebuffersCreated.size, 4);
  assert.equal(env.state.textures.size, 4);

  // A size that survived stays reusable: the most recent bucket reuses its slot.
  const before = env.callsTo('createFramebuffer').length;
  drawGroupFrame(comp, [0, 0, 320, 32]);
  assert.equal(env.callsTo('createFramebuffer').length, before, 'hot bucket reuses without realloc');
  assert.equal(comp.getStats().leaked, 0);
  assert.deepEqual(env.errors, []);
});

test('m588 pool state: release then reacquire returns a clean idle slot', () => {
  const { env, pool, comp } = setup();
  const { handle, params } = drawGroupFrame(comp);
  assert.equal(params.opacity, 0.75);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(pool.getStats().free, 1);
  const firstSlot = handle.slotId;

  // A fresh lease reuses the slot with clean binding state (no leaked binding
  // to the released framebuffer/texture) and a fresh lease identity.
  const next = pool.acquire({ width: handle.width, height: handle.height, needDepth: true });
  assert.equal(next.slotId, firstSlot);
  assert.notEqual(next, handle, 'lease object is minted per acquire');
  assert.notEqual(next.framebuffer, null);
  assert.notEqual(next.texture, null);
  assert.equal(pool.getStats().inUse, 1);
  assert.equal(env.state.framebuffers.draw, null, 'released slot is not left bound as draw target');
  pool.release(next);
  assert.equal(pool.getStats().inUse, 0);

  // The compositor keeps working after a manual release/reacquire cycle.
  const again = drawGroupFrame(comp);
  assert.equal(again.handle.slotId, firstSlot);
  assert.equal(env.callsTo('createFramebuffer').length, 1);
  assert.deepEqual(env.errors, []);
});

test('m588 equivalence: pooled reuse produces the same composite output as a cold pool', () => {
  const cold = setup();
  const warm = setup();
  const coldResult = drawGroupFrame(cold.comp, [12, 16, 96, 72], { radii: [6, 6, 6, 6] });
  drawGroupFrame(warm.comp, [12, 16, 96, 72], { radii: [6, 6, 6, 6] });
  const warmResult = drawGroupFrame(warm.comp, [12, 16, 96, 72], { radii: [6, 6, 6, 6] });

  assert.deepEqual(warmResult.params.rect, coldResult.params.rect);
  assert.deepEqual(warmResult.params.uvRect, coldResult.params.uvRect);
  assert.deepEqual(warmResult.params.quadMatrix, coldResult.params.quadMatrix);
  assert.deepEqual(warmResult.params.drawViewport, coldResult.params.drawViewport);
  assert.deepEqual(warmResult.params.radii, coldResult.params.radii);
  assert.equal(warmResult.params.opacity, coldResult.params.opacity);
  assert.equal(warmResult.params.width, coldResult.params.width);
  assert.equal(warmResult.params.height, coldResult.params.height);
  assert.equal(warm.comp.getStats().compositeDraws, 2, 'both warm frames composited');
  assert.equal(cold.comp.getStats().compositeDraws, 1, 'cold frame composited');
  assert.equal(warm.env.callsTo('createFramebuffer').length, 1, 'warm frame reused the slot');
  assert.equal(warm.env.callsTo('deleteFramebuffer').length, 0);
  assert.deepEqual(warm.env.errors, []);
  assert.deepEqual(cold.env.errors, []);
});

test('m588 clear dedupe: each non-skipped group clears exactly once and zero-opacity still skips', () => {
  const { env, pool, comp } = setup();
  const clearsBefore = env.state.clearHistory.length;
  drawGroupFrame(comp, [0, 0, 64, 64]);
  assert.equal(env.state.clearHistory.length - clearsBefore, 1, 'one offscreen clear per group');
  const skipHandle = comp.beginGroup({ opacity: 0, bounds: [0, 0, 64, 64] });
  comp.endGroup(skipHandle);
  assert.equal(env.state.clearHistory.length - clearsBefore, 1, 'opacity:0 group still issues no clear');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});
