// M853 (A2): `beginFrame({ keepFrameStats: true })` inside an open frame keeps
// the frame's cumulative draw stats while still resetting every per-segment GL
// state cache. The segmented draw path re-begins the frame once per segment
// (runtime.mjs segRebegin); before this option the re-begin ran the full
// `resetFrameStats` and the frame's reported drawCalls/drawMs were only the
// last segment's residue. Default `beginFrame()` behavior (fresh frame or
// plain in-frame re-begin) still resets stats exactly as before.
//
// Pure Node, mock GL only (test/air-render/mock-gl.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';

import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { packRenderPlan } from '../../src/air-runtime/render-plan-pack.mjs';
import { createMockGL2 } from './mock-gl.mjs';

const VP = Object.freeze({ width: 800, height: 600, dpr: 1 });

// Each box carries its own scissor rect: batches only merge instances whose
// scissor rect is identical (batch.mjs sameScissor), so a segment with N items
// emits N drawArraysInstanced calls.
function boxItems(count, startNode = 1, tag = 0) {
  const items = [];
  for (let i = 0; i < count; i += 1) {
    items.push({
      nodeId: startNode + i,
      kind: RENDER_KIND.BOX,
      role: 'background',
      rect: [i * 10, i * 5, 40, 30],
      color: [0.25, 0.5, 0.75, 1],
      opacity: 1,
      scissor: [tag * 100 + i * 20, 0, 15, 15],
    });
  }
  return items;
}

function segmentDraw(plan) {
  const packed = packRenderPlan(plan);
  const input = {
    ...plan,
    instances: packed.buffer,
    count: packed.instanceCount,
    instanceCount: packed.instanceCount,
    gradTable: null,
  };
  return { plan, packed, input };
}

function tickingClock() {
  let t = 1000;
  return () => {
    t += 1;
    return t;
  };
}

test('M853 A2: 3 segmented draws with keepFrameStats accumulate drawCalls/drawMs instead of resetting', () => {
  const gl = createMockGL2();
  const renderer = createWebGL2Renderer({ gl, width: VP.width, height: VP.height, now: tickingClock() });
  const segs = [
    segmentDraw({ items: boxItems(1, 1), gradTable: null }),
    segmentDraw({ items: boxItems(2, 11), gradTable: null }),
    segmentDraw({ items: boxItems(3, 21), gradTable: null }),
  ];
  let lastStats = null;
  renderer.beginFrame({ plan: segs[0].plan, packed: segs[0].packed, viewport: VP });
  for (let i = 0; i < segs.length; i += 1) {
    if (i > 0) {
      renderer.beginFrame({
        plan: segs[i].plan,
        packed: segs[i].packed,
        viewport: VP,
        segmentIndex: i,
        clear: false,
        keepFrameStats: true,
      });
    }
    lastStats = renderer.drawPlan(segs[i].input, segs[i].packed, { viewport: VP });
  }
  const endStats = renderer.endFrame();
  const draws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
  assert.equal(draws.length, 6, 'one draw call per segment batch (1 + 2 + 3 batches)');
  assert.equal(endStats.drawCalls, 6, 'drawCalls is the whole frame total, not the last segment');
  assert.equal(lastStats.drawCalls, 6, 'mid-frame lastFrame snapshot already carries the cumulative count');
  assert.equal(endStats.instanceCount, 6, 'instanceCount accumulates across segments');
  assert.ok(endStats.drawMs !== null && endStats.drawMs >= 0, 'drawMs is measured');
  assert.ok(endStats.drawMs >= (lastStats.drawMs || 0), 'drawMs never shrinks after a re-begin');
  assert.equal(endStats.drawCallsByReason.total, 6, 'reason totals sum to drawCalls');
});

test('M853 A2: default in-frame beginFrame() still resets stats (byte-identical default behavior)', () => {
  const gl = createMockGL2();
  const renderer = createWebGL2Renderer({ gl, width: VP.width, height: VP.height, now: tickingClock() });
  const segA = segmentDraw({ items: boxItems(2, 1), gradTable: null });
  const segB = segmentDraw({ items: boxItems(1, 41), gradTable: null });
  renderer.beginFrame({ plan: segA.plan, packed: segA.packed, viewport: VP });
  const first = renderer.drawPlan(segA.input, segA.packed, { viewport: VP });
  assert.equal(first.drawCalls, 2);
  // Plain in-frame re-begin without keepFrameStats keeps the historical reset.
  renderer.beginFrame({ plan: segB.plan, packed: segB.packed, viewport: VP, clear: false });
  const second = renderer.drawPlan(segB.input, segB.packed, { viewport: VP });
  assert.equal(second.drawCalls, 1, 'stats restarted at the second segment');
  const end = renderer.endFrame();
  assert.equal(end.drawCalls, 1, 'endFrame reflects only what was counted after the plain re-begin');
  const draws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
  assert.equal(draws.length, 3, 'GL draws themselves still happened (2 + 1)');
});

test('M853 A2: keepFrameStats still resets per-segment GL state caches and keeps all state re-applied', () => {
  const gl = createMockGL2();
  const renderer = createWebGL2Renderer({ gl, width: VP.width, height: VP.height, now: tickingClock() });
  const segA = segmentDraw({ items: boxItems(1, 51), gradTable: null });
  const segB = segmentDraw({ items: boxItems(1, 61), gradTable: null });
  renderer.beginFrame({ plan: segA.plan, packed: segA.packed, viewport: VP });
  renderer.drawPlan(segA.input, segA.packed, { viewport: VP });
  // Prime the per-frame caches with non-default sentinels, mirroring the
  // state a previous segment leaves behind.
  renderer._frameProgram = 'stale-program';
  renderer._frameTexture = 'stale-texture';
  renderer._frameGradTexture = 'stale-grad';
  renderer._frameClipTexture = 'stale-clip';
  renderer._lastClip[0] = 77;
  renderer._hasLastClip = true;
  renderer._uniformWriteCache.set('stale', 1);
  const drawsBefore = gl.state.draws.length;
  renderer.beginFrame({
    plan: segB.plan,
    packed: segB.packed,
    viewport: VP,
    segmentIndex: 1,
    clear: false,
    keepFrameStats: true,
  });
  assert.notEqual(renderer._frameProgram, 'stale-program', 'frame program cache reset per segment');
  assert.notEqual(renderer._frameTexture, 'stale-texture', 'frame texture cache reset per segment');
  assert.notEqual(renderer._frameGradTexture, 'stale-grad', 'gradient texture cache reset per segment');
  assert.notEqual(renderer._frameClipTexture, 'stale-clip', 'clip texture cache reset per segment');
  assert.equal(renderer._hasLastClip, false, 'last clip state reset per segment');
  assert.equal(renderer._uniformWriteCache.size, 0, 'uniform write cache cleared per segment');
  assert.equal(renderer._lastClip[0], 0, 'last clip rect reset per segment');
  const after = renderer.drawPlan(segB.input, segB.packed, { viewport: VP });
  assert.equal(after.drawCalls, 2, 'draw stats kept accumulating after the cache reset');
  assert.ok(gl.state.draws.length > drawsBefore, 'segment B genuinely issued GL draws after the re-begin');
  assert.equal(renderer.endFrame().drawCalls, 2);
});

test('M853 A2: keepFrameStats outside an open frame falls back to a normal frame start (stats start at 0)', () => {
  const gl = createMockGL2();
  const renderer = createWebGL2Renderer({ gl, width: VP.width, height: VP.height, now: tickingClock() });
  const seg = segmentDraw({ items: boxItems(2, 71), gradTable: null });
  // No previous frame is open: keepFrameStats must not resurrect a prior frame's counters.
  renderer.beginFrame({ plan: seg.plan, packed: seg.packed, viewport: VP, keepFrameStats: true });
  const stats = renderer.drawPlan(seg.input, seg.packed, { viewport: VP });
  assert.equal(stats.drawCalls, 2, 'fresh frame starts at zero even when keepFrameStats was passed');
});
