import test from 'node:test';
import assert from 'node:assert/strict';
import { planBackdropDrawSegments, createSegmentDrawPlan } from '../../src/air-runtime/runtime.mjs';
import { packRenderPlan } from '../../src/air-runtime/render-plan-pack.mjs';

function boxItem(nodeId, x = 0) {
  return { nodeId, kind: 1, role: 'fill', rect: [x, 0, 100, 40], color: [1, 0, 0, 1], opacity: 1 };
}

function backdropItem(nodeId) {
  return { nodeId, kind: 'BACKDROP_BLUR', role: 'backdrop-blur', blur: 8, rect: [0, 0, 200, 80], opacity: 1 };
}

test('planBackdropDrawSegments never routes excluded group items into backdropItems or filterItems', () => {
  const items = [boxItem(1), backdropItem(10), backdropItem(20), boxItem(21), backdropItem(22), boxItem(30)];
  const plan = { items, groups: [{ nodeId: 99, opacity: 0, itemStart: 2, itemEnd: 5 }] };
  const segs = planBackdropDrawSegments(plan, { excludeGroupContent: true });
  assert.ok(Array.isArray(segs) && segs.length > 0, 'segments produced');

  const backdropIndices = segs.flatMap((s) => s.backdropItems.map((b) => b.itemIndex));
  assert.deepEqual(backdropIndices, [1], 'only non-group backdrop item index 1 survives');

  const drawIndices = segs.flatMap((s) => s.drawItems.map((d) => d.fullIndex)).sort((a, b) => a - b);
  assert.deepEqual(drawIndices, [0, 5], 'drawItems only contain non-excluded non-backdrop items 0 and 5');

  for (const seg of segs) {
    const segPlan = createSegmentDrawPlan(plan, seg, null);
    assert.ok(segPlan, 'segment plan created');
    assert.equal(segPlan.items.length, seg.drawItems.length, 'segment plan items match segment drawItems');
    assert.equal(segPlan.itemCount, segPlan.items.length);
    const packed = packRenderPlan(segPlan, {});
    assert.equal(packed.instanceCount, segPlan.items.length, 'packRenderPlan instance count matches segment items length 1:1');
  }
});

test('excluded group backdrop items never synthesize backdrop runs', () => {
  const items = [boxItem(1), backdropItem(50), boxItem(51), boxItem(2)];
  const plan = { items, groups: [{ nodeId: 9, opacity: 0, itemStart: 1, itemEnd: 3 }] };
  const segs = planBackdropDrawSegments(plan, { excludeGroupContent: true });
  const backdropIndices = segs.flatMap((s) => s.backdropItems.map((b) => b.itemIndex));
  assert.deepEqual(backdropIndices, []);
});
