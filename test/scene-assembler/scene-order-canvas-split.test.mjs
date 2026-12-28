// M1265: external canvas anchor splitting in scene-builder.
//
// Games render Three.js into an external WebGL canvas embedded in the page
// (above the page background, below the HUD DOM). The canvas anchor is a
// `canvasBarrier` template item; `buildDrawPlan` already emits such items as
// isolated canvas-split draw commands at their canonical sort position but
// never reorders them across the positioned bucket (`order.mjs`
// `makeComparator`: positioned partition first, then canonical sort). These
// tests drive the real `SceneBuilder` (`registerTemplateDrawItems` ->
// `addComponent` -> `commitFrame`) with overlapping rects and assert the
// cross-kind paint order `background < external canvas < HUD` survives:
//  - inside one component that mixes flow items with a positioned anchor,
//  - across components whose compOrder itself places a flow HUD above a
//    positioned background + positioned canvas anchor,
//  - with the anchor first (canvas below everything), where a draw-plan-only
//    check is vacuous because the anchor is invisible under the background --
//    so here the anchor item's visibility/off-screen position is pinned too.
// Same-kind sibling order at equal keys must keep insertion order so the fix
// is not allowed to over-bucket (sorting siblings by slotId/id would be a
// real behavior change).
// M1265 rework (round-1 review P2-1): the anchored plan handoff neutralizes
// sort fields before `buildDrawPlan`, which must not fail-open on invalid
// `zClass`/`zIndex` values that `order.mjs` rejects with RangeError/TypeError
// (previously a bogus zClass only threw on the unanchored path). Registration
// validates template fields up front and `_buildPlanItem` validates the
// resolved `extraItemFields` merge (all through one shared helper mirroring
// `order.mjs` normalizeZInfo precedence, incl. template-zIndex winning over
// an extra bogus zClass and `negative-z`/`positive-z` spellings). Barrier
// flag registration errors and the pinned order.mjs semantics that survive
// neutralization (textPass host linkage, dfsIndex sequence order, hidden
// anchors not triggering neutralization) are pinned alongside.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSceneBuilder } from '../../src/scene-assembler/scene-builder.mjs';
import { planItemIds } from '../../src/render-plan/order.mjs';

function drawKinds(plan) {
  return plan.commands.map((cmd) => cmd.kind);
}

function overlappingRect(x, y, w, h) {
  return [x, y, w, h];
}

// Overlapping rects: every item covers at least [50,50]-[150,150]... except the
// background which covers the whole viewport, so any reordering is visible.
const VP = [0, 0, 800, 600];

test('single component: positioned canvas anchor stays between background and flow HUD in draw order', () => {
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('scene', [
    { id: 'bg', localRect: overlappingRect(0, 0, 800, 600), primitiveKind: 'rect', programFamily: 'vec-a', subOrder: 0, positioned: false },
    { id: 'canvas', localRect: overlappingRect(0, 0, 800, 600), primitiveKind: 'rect', programFamily: 'vec-a', subOrder: 1, positioned: true, canvasBarrier: true },
    { id: 'hudBtn', localRect: overlappingRect(10, 10, 120, 40), primitiveKind: 'rect', programFamily: 'vec-a', subOrder: 2, positioned: false },
    { id: 'hudText', localRect: overlappingRect(10, 60, 200, 24), primitiveKind: 'rect', programFamily: 'vec-a', subOrder: 3, positioned: false },
  ]);
  builder.addComponent({ componentId: 's1', templateId: 'scene' });

  const frame = builder.commitFrame(VP);
  assert.deepEqual(planItemIds(frame.plan), ['s1::bg', 's1::canvas', 's1::hudBtn', 's1::hudText']);
  assert.deepEqual(drawKinds(frame.plan), ['instanced', 'canvas', 'instanced']);
  assert.deepEqual(frame.plan.commands.map((c) => c.count), [1, 1, 2]);
  assert.deepEqual(Array.from(frame.orderIndex), [0, 1, 2, 3]);
  assert.deepEqual(frame.runs.map((r) => r.kind), ['instanced', 'canvas', 'instanced']);
  assert.equal(frame.stats.canvasBarrierCount, 1);
  assert.equal(frame.stats.instanceCount, 4);
});

test('single component: liveBarrier anchor is split at its subOrder position too', () => {
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('scene', [
    { id: 'bg', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 0, positioned: false },
    { id: 'live', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 1, positioned: true, liveBarrier: true },
    { id: 'hud', localRect: overlappingRect(10, 10, 120, 40), programFamily: 'vec-a', subOrder: 2, positioned: false },
  ]);
  builder.addComponent({ componentId: 's1', templateId: 'scene' });

  const frame = builder.commitFrame(VP);
  assert.deepEqual(planItemIds(frame.plan), ['s1::bg', 's1::live', 's1::hud']);
  assert.deepEqual(drawKinds(frame.plan), ['instanced', 'live', 'instanced']);
  assert.deepEqual(Array.from(frame.orderIndex), [0, 1, 2]);
  assert.equal(frame.stats.liveBarrierCount, 1);
});

test('cross-component: flow HUD with higher component zIndex does not fall below positioned canvas anchor', () => {
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('bg', [
    { id: 'bgq', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 0, positioned: true },
  ]);
  builder.registerTemplateDrawItems('cv', [
    { id: 'anchor', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 0, positioned: true, canvasBarrier: true },
  ]);
  builder.registerTemplateDrawItems('hud', [
    { id: 'btn', localRect: overlappingRect(10, 10, 120, 40), programFamily: 'vec-a', subOrder: 0, positioned: false },
    { id: 'deco', localRect: overlappingRect(700, 500, 80, 60), programFamily: 'vec-a', subOrder: 1, positioned: true },
  ]);
  builder.addComponent({ componentId: 'cbg', templateId: 'bg', zIndex: 0 });
  builder.addComponent({ componentId: 'ccv', templateId: 'cv', zIndex: 1 });
  builder.addComponent({ componentId: 'chud', templateId: 'hud', zIndex: 2 });

  const frame = builder.commitFrame(VP);
  // Component order says bg(0) < canvas(1) < hud(2); the HUD's flow button must
  // not be pulled in front of the anchor by the positioned bucket partition.
  // The HUD's positioned decoration (same component, latest z) stays last.
  assert.deepEqual(planItemIds(frame.plan), ['cbg::bgq', 'ccv::anchor', 'chud::btn', 'chud::deco']);
  assert.deepEqual(drawKinds(frame.plan), ['instanced', 'canvas', 'instanced']);
  assert.deepEqual(Array.from(frame.orderIndex), [0, 1, 2, 3]);
  assert.deepEqual(frame.runs.map((r) => r.kind), ['instanced', 'canvas', 'instanced']);
});

test('canvas-first component (anchor below everything) keeps flow items after the anchor', () => {
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('scene', [
    { id: 'canvas', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 0, positioned: true, canvasBarrier: true },
    { id: 'hud', localRect: overlappingRect(10, 10, 120, 40), programFamily: 'vec-a', subOrder: 1, positioned: false },
  ]);
  builder.addComponent({ componentId: 's1', templateId: 'scene' });

  const frame = builder.commitFrame(VP);
  assert.deepEqual(planItemIds(frame.plan), ['s1::canvas', 's1::hud']);
  assert.deepEqual(drawKinds(frame.plan), ['canvas', 'instanced']);
  assert.deepEqual(Array.from(frame.orderIndex), [0, 1]);
  // Vacuity guard: without an anchor-first item the assertion above could pass
  // against a stale canvas that got culled out of the frame entirely.
  const canvasItem = frame.items.find((it) => it.id === 's1::canvas');
  assert.equal(canvasItem.visible, true);
  assert.deepEqual([...canvasItem.rect], [0, 0, 800, 600]);
});

test('mixed buckets: items before and after a positioned anchor keep their relative order, no kind-bucket hoisting', () => {
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('scene', [
    { id: 'bgDeep', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 0, positioned: false, zClass: 'negative' },
    { id: 'bg', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 1, positioned: false },
    { id: 'canvas', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 2, positioned: true, canvasBarrier: true },
    { id: 'hudPos', localRect: overlappingRect(10, 10, 120, 40), programFamily: 'vec-a', subOrder: 3, positioned: true, zClass: 'positive' },
    { id: 'hud', localRect: overlappingRect(10, 80, 300, 30), programFamily: 'vec-a', subOrder: 4, positioned: false },
  ]);
  builder.addComponent({ componentId: 's1', templateId: 'scene' });

  const frame = builder.commitFrame(VP);
  // Builder two-bucket semantics inside the component, canvas split spliced
  // into the flow segment at its subOrder seam: flow (negative first, then
  // zero by subOrder) -> positioned HUD last. The anchor must not be dragged
  // behind the flow HUD (covering it) nor hoisted ahead of the backgrounds.
  assert.deepEqual(planItemIds(frame.plan), ['s1::bgDeep', 's1::bg', 's1::canvas', 's1::hud', 's1::hudPos']);
});

test('canvas anchor inside a pass island does not escape the island', () => {
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('scene', [
    { id: 'bg', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 0, positioned: false, opacityGroupId: 7 },
    { id: 'canvas', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 1, positioned: true, canvasBarrier: true, opacityGroupId: 7 },
    { id: 'hud', localRect: overlappingRect(10, 10, 120, 40), programFamily: 'vec-a', subOrder: 2, positioned: false, opacityGroupId: 7 },
  ]);
  builder.addComponent({ componentId: 's1', templateId: 'scene' });

  const frame = builder.commitFrame(VP);
  assert.deepEqual(planItemIds(frame.plan), ['s1::bg', 's1::canvas', 's1::hud']);
  assert.deepEqual(drawKinds(frame.plan), ['barrier', 'instanced', 'barrier', 'canvas', 'barrier', 'instanced', 'barrier']);
  assert.deepEqual(Array.from(frame.orderIndex), [0, 1, 2]);
});

test('canvas anchor with negative zClass after a flow background stays after it', () => {
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('scene', [
    { id: 'bg', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 0, positioned: false },
    { id: 'canvas', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 1, positioned: true, canvasBarrier: true, zClass: 'negative' },
    { id: 'hud', localRect: overlappingRect(10, 10, 120, 40), programFamily: 'vec-a', subOrder: 2, positioned: false },
  ]);
  builder.addComponent({ componentId: 's1', templateId: 'scene' });

  const frame = builder.commitFrame(VP);
  assert.deepEqual(planItemIds(frame.plan), ['s1::bg', 's1::canvas', 's1::hud']);
  assert.deepEqual(Array.from(frame.orderIndex), [0, 1, 2]);
});

test('multiple canvas anchors interleave with ordinary items in subOrder order (no global canvas bucket)', () => {
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('scene', [
    { id: 'bg', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 0, positioned: false },
    { id: 'cv1', localRect: overlappingRect(0, 0, 400, 600), programFamily: 'vec-a', subOrder: 1, positioned: true, canvasBarrier: true },
    { id: 'hudA', localRect: overlappingRect(10, 10, 120, 40), programFamily: 'vec-a', subOrder: 2, positioned: false },
    { id: 'cv2', localRect: overlappingRect(400, 0, 400, 600), programFamily: 'vec-a', subOrder: 3, positioned: true, canvasBarrier: true },
    { id: 'hudB', localRect: overlappingRect(10, 80, 300, 30), programFamily: 'vec-a', subOrder: 4, positioned: false },
  ]);
  builder.addComponent({ componentId: 's1', templateId: 'scene' });

  const frame = builder.commitFrame(VP);
  assert.deepEqual(planItemIds(frame.plan), ['s1::bg', 's1::cv1', 's1::hudA', 's1::cv2', 's1::hudB']);
  assert.deepEqual(drawKinds(frame.plan), ['instanced', 'canvas', 'instanced', 'canvas', 'instanced']);
  assert.deepEqual(Array.from(frame.orderIndex), [0, 1, 2, 3, 4]);
  assert.equal(frame.stats.canvasBarrierCount, 2);
});

test('two canvas anchors from different components keep component (zIndex) order across the split', () => {
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('ca', [
    { id: 'anchorA', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 0, positioned: true, canvasBarrier: true },
  ]);
  builder.registerTemplateDrawItems('cb', [
    { id: 'anchorB', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 0, positioned: true, canvasBarrier: true },
  ]);
  builder.registerTemplateDrawItems('hud', [
    { id: 'btn', localRect: overlappingRect(10, 10, 120, 40), programFamily: 'vec-a', subOrder: 0, positioned: false },
  ]);
  builder.addComponent({ componentId: 'ca1', templateId: 'ca', zIndex: 0 });
  builder.addComponent({ componentId: 'cb1', templateId: 'cb', zIndex: 1 });
  builder.addComponent({ componentId: 'hud1', templateId: 'hud', zIndex: 2 });

  const frame = builder.commitFrame(VP);
  assert.deepEqual(planItemIds(frame.plan), ['ca1::anchorA', 'cb1::anchorB', 'hud1::btn']);
  assert.deepEqual(drawKinds(frame.plan), ['canvas', 'canvas', 'instanced']);
  assert.deepEqual(Array.from(frame.orderIndex), [0, 1, 2]);
});

test('non-anchor scenes are unchanged: equal-key siblings keep insertion order (no over-bucketing)', () => {
  // Same-key siblings with equal subOrder: draw-plan comparator ends at
  // compareIds, so scenes were already ordered by insertion. The fix must not
  // reorder these by slotId (which would break e.g. 'b1' inserted before 'a1').
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('a', [{ localRect: [0, 0, 10, 10], programFamily: 'vec-a' }]);
  builder.registerTemplateDrawItems('b', [{ localRect: [0, 0, 10, 10], programFamily: 'vec-a' }]);
  builder.registerTemplateDrawItems('c', [{ localRect: [0, 0, 10, 10], programFamily: 'vec-a' }]);
  builder.addComponent({ componentId: 'a1', templateId: 'a' });
  builder.addComponent({ componentId: 'b1', templateId: 'b' });
  builder.addComponent({ componentId: 'c1', templateId: 'c' });
  const frame = builder.commitFrame(VP);
  assert.deepEqual(planItemIds(frame.plan), ['a1::t0', 'b1::t0', 'c1::t0']);

  const b2 = createSceneBuilder();
  b2.registerTemplateDrawItems('a', [{ localRect: [0, 0, 10, 10], programFamily: 'vec-a' }]);
  b2.registerTemplateDrawItems('b', [{ localRect: [0, 0, 10, 10], programFamily: 'vec-a' }]);
  b2.registerTemplateDrawItems('c', [{ localRect: [0, 0, 10, 10], programFamily: 'vec-a' }]);
  b2.addComponent({ componentId: 'c1', templateId: 'c' });
  b2.addComponent({ componentId: 'a1', templateId: 'a' });
  b2.addComponent({ componentId: 'b1', templateId: 'b' });
  const frame2 = b2.commitFrame(VP);
  assert.deepEqual(planItemIds(frame2.plan), ['c1::t0', 'a1::t0', 'b1::t0']);

  const b3 = createSceneBuilder();
  b3.registerTemplateDrawItems('a', [{ localRect: [0, 0, 10, 10], programFamily: 'vec-a' }]);
  b3.registerTemplateDrawItems('b', [{ localRect: [0, 0, 10, 10], programFamily: 'vec-a' }]);
  b3.registerTemplateDrawItems('c', [{ localRect: [0, 0, 10, 10], programFamily: 'vec-a' }]);
  b3.addComponent({ componentId: 'b1', templateId: 'b' });
  b3.addComponent({ componentId: 'c1', templateId: 'c' });
  b3.addComponent({ componentId: 'a1', templateId: 'a' });
  const frame3 = b3.commitFrame(VP);
  assert.deepEqual(planItemIds(frame3.plan), ['b1::t0', 'c1::t0', 'a1::t0']);
});

// --- M1265 rework: fail-closed zClass/zIndex validation (round-1 P2-1) ---

function anchoredBuilder(hudExtra, anchorExtra = {}) {
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('scene', [
    { id: 'bg', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 0, positioned: false },
    { id: 'canvas', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 1, positioned: true, canvasBarrier: true, ...anchorExtra },
    { id: 'bogus', localRect: overlappingRect(10, 10, 120, 40), programFamily: 'vec-a', subOrder: 2, positioned: false, ...hudExtra },
  ]);
  builder.addComponent({ componentId: 's1', templateId: 'scene' });
  return builder;
}

test('invalid string zClass is rejected at registration even in an anchored scene (no neutralization fail-open)', () => {
  assert.throws(
    () => anchoredBuilder({ zClass: 'bogus' }),
    (err) => err instanceof RangeError && /zClass/.test(err.message),
  );
});

test('invalid zClass on the canvas anchor itself is rejected at registration', () => {
  assert.throws(
    () => anchoredBuilder({}, { zClass: 'bogus' }),
    (err) => err instanceof RangeError && /zClass/.test(err.message),
  );
});

test('invalid zClass injected via extraItemFields throws at commitFrame on the anchored path', () => {
  const builder = anchoredBuilder({ extraItemFields: { zClass: 'bogus' } });
  assert.throws(
    () => builder.commitFrame(VP),
    (err) => err instanceof RangeError && /zClass/.test(err.message),
  );
});

test('invalid zIndex values are rejected: bogus string at registration, extraItemFields override at commit', () => {
  assert.throws(
    () => anchoredBuilder({ zIndex: 'bogus' }),
    (err) => err instanceof RangeError && /zIndex/.test(err.message),
  );
  assert.throws(
    () => anchoredBuilder({ zIndex: NaN }),
    (err) => err instanceof RangeError && /zIndex/.test(err.message),
  );
  const builder = anchoredBuilder({ extraItemFields: { zIndex: 'bogus' } });
  assert.throws(
    () => builder.commitFrame(VP),
    (err) => err instanceof RangeError && /zIndex/.test(err.message),
  );
});

test('non-finite and non-string/non-number zClass values throw (NaN RangeError, boolean TypeError)', () => {
  assert.throws(
    () => anchoredBuilder({ zClass: NaN }),
    (err) => err instanceof RangeError && /zClass/.test(err.message),
  );
  assert.throws(
    () => anchoredBuilder({ zClass: true }),
    (err) => err instanceof TypeError && /zClass/.test(err.message),
  );
});

test('valid zClass spellings still register and keep anchored paint order (incl. numeric and zIndex-precedence cases)', () => {
  // zIndex present wins over zClass in order.mjs, so a bogus zClass string
  // alongside a finite zIndex is accepted there and must stay accepted here.
  const withBogusZClassButZIndex = anchoredBuilder({ zIndex: 2, zClass: 'bogus' });
  assert.deepEqual(planItemIds(withBogusZClassButZIndex.commitFrame(VP).plan), ['s1::bg', 's1::canvas', 's1::bogus']);

  for (const zClass of ['negative', 'Zero', ' pos ', '1', '0', '-1', 'neg', 'positive-z', 'normal', 'flow', 'textPass', 5]) {
    const frame = anchoredBuilder({ zClass }).commitFrame(VP);
    assert.equal(frame.stats.canvasBarrierCount, 1, `zClass=${JSON.stringify(zClass)}`);
    assert.ok(planItemIds(frame.plan).includes('s1::bogus'), `zClass=${JSON.stringify(zClass)}`);
  }
});

test('extraItemFields positioned override is rejected fail-closed on the anchored path', () => {
  const builder = anchoredBuilder({ extraItemFields: { positioned: 'yes' } });
  assert.throws(
    () => builder.commitFrame(VP),
    (err) => err instanceof TypeError && /positioned/.test(err.message),
  );
});

test('registration rejects non-boolean and mutually exclusive barrier flags (pinned)', () => {
  assert.throws(
    () => createSceneBuilder().registerTemplateDrawItems('scene', [
      { id: 'a', localRect: [0, 0, 10, 10], programFamily: 'vec-a', liveBarrier: 1 },
    ]),
    (err) => err instanceof TypeError && /liveBarrier/.test(err.message),
  );
  assert.throws(
    () => createSceneBuilder().registerTemplateDrawItems('scene', [
      { id: 'a', localRect: [0, 0, 10, 10], programFamily: 'vec-a', canvasBarrier: 'yes' },
    ]),
    (err) => err instanceof TypeError && /canvasBarrier/.test(err.message),
  );
  assert.throws(
    () => createSceneBuilder().registerTemplateDrawItems('scene', [
      { id: 'a', localRect: [0, 0, 10, 10], programFamily: 'vec-a', liveBarrier: true, canvasBarrier: true },
    ]),
    (err) => err instanceof RangeError && /mutually exclusive/.test(err.message),
  );
});

test('anchored textPass linkage survives neutralization: hostId label draws after its host (pinned)', () => {
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('scene', [
    { id: 'bg', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 0, positioned: false },
    { id: 'canvas', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 1, positioned: true, canvasBarrier: true },
    { id: 'host', localRect: overlappingRect(10, 10, 120, 40), programFamily: 'vec-a', subOrder: 2, positioned: false },
    { id: 'label', localRect: overlappingRect(10, 10, 120, 40), programFamily: 'vec-a', subOrder: 3, positioned: false, textPass: true, extraItemFields: { hostId: 's1::host' } },
  ]);
  builder.addComponent({ componentId: 's1', templateId: 'scene' });
  const frame = builder.commitFrame(VP);
  assert.deepEqual(planItemIds(frame.plan), ['s1::bg', 's1::canvas', 's1::host', 's1::label']);
});

test('anchored textPass label declared before its host keeps pre-anchor relative order (pinned)', () => {
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('scene', [
    { id: 'bg', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 0, positioned: false },
    { id: 'label', localRect: overlappingRect(10, 10, 120, 40), programFamily: 'vec-a', subOrder: 1, positioned: false, textPass: true },
    { id: 'canvas', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 2, positioned: true, canvasBarrier: true },
    { id: 'host', localRect: overlappingRect(10, 10, 120, 40), programFamily: 'vec-a', subOrder: 3, positioned: false },
  ]);
  builder.addComponent({ componentId: 's1', templateId: 'scene' });
  const frame = builder.commitFrame(VP);
  assert.deepEqual(planItemIds(frame.plan), ['s1::bg', 's1::label', 's1::canvas', 's1::host']);
});

test('extraItemFields dfsIndex sequence order still wins over builder subOrder under an anchor (pinned order.mjs semantics)', () => {
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('scene', [
    { id: 'bg', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 0, positioned: false, extraItemFields: { dfsIndex: 30 } },
    { id: 'canvas', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 1, positioned: true, canvasBarrier: true, extraItemFields: { dfsIndex: 20 } },
    { id: 'hud', localRect: overlappingRect(10, 10, 120, 40), programFamily: 'vec-a', subOrder: 2, positioned: false, extraItemFields: { dfsIndex: 10 } },
  ]);
  builder.addComponent({ componentId: 's1', templateId: 'scene' });
  const frame = builder.commitFrame(VP);
  // Pre-existing order.mjs useSequence semantics: when every item supplies a
  // sequence order the comparator follows it, not orderPath. Pinned so any
  // future change here is a deliberate, reviewed behavior change.
  assert.deepEqual(planItemIds(frame.plan), ['s1::hud', 's1::canvas', 's1::bg']);
});

test('hidden canvas anchor does not trigger neutralization or draw (pinned)', () => {
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('scene', [
    { id: 'bg', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 0, positioned: false },
    { id: 'canvas', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 1, positioned: true, canvasBarrier: true, opacity: 0 },
    { id: 'hud', localRect: overlappingRect(10, 10, 120, 40), programFamily: 'vec-a', subOrder: 2, positioned: false },
  ]);
  builder.addComponent({ componentId: 's1', templateId: 'scene' });
  const frame = builder.commitFrame(VP);
  assert.deepEqual(planItemIds(frame.plan), ['s1::bg', 's1::hud']);
  assert.equal(frame.stats.hiddenCount, 1);
  assert.equal(frame.stats.canvasBarrierCount, 0);
});

// --- M1265 P2-1 cleanup: single shared validator, order.mjs precedence strictly ---

test('template zIndex takes precedence over extraItemFields bogus zClass (order.mjs parity, anchored and unanchored)', () => {
  // order.mjs lets a finite zIndex win over zClass on the final plan item,
  // so a bogus extra zClass alongside a template zIndex must be accepted --
  // previously _buildPlanItem validated the extra zClass in isolation and
  // threw fail-closed-but-stricter-than-order.mjs on both paths.
  const anchored = anchoredBuilder({ zIndex: 5, extraItemFields: { zClass: 'bogus' } });
  assert.deepEqual(planItemIds(anchored.commitFrame(VP).plan), ['s1::bg', 's1::canvas', 's1::bogus']);

  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('scene', [
    { id: 'a', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 0, positioned: false },
    { id: 'b', localRect: overlappingRect(10, 10, 120, 40), programFamily: 'vec-a', subOrder: 1, positioned: false, zIndex: 5, extraItemFields: { zClass: 'bogus' } },
  ]);
  builder.addComponent({ componentId: 's1', templateId: 'scene' });
  const frame = builder.commitFrame(VP);
  assert.ok(planItemIds(frame.plan).includes('s1::b'));
});

test('extraItemFields zIndex:null re-exposes a bogus extra zClass to validation (precedence fall-through)', () => {
  const builder = anchoredBuilder({ zIndex: 5, extraItemFields: { zIndex: null, zClass: 'bogus' } });
  assert.throws(
    () => builder.commitFrame(VP),
    (err) => err instanceof RangeError && /zClass/.test(err.message),
  );
});

test("zClass 'negative-z'/'positive-z' spellings derive the same numeric z as order.mjs (negative phase first under an anchor)", () => {
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('scene', [
    { id: 'zero', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 0, positioned: false },
    { id: 'canvas', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 1, positioned: true, canvasBarrier: true },
    { id: 'negZ', localRect: overlappingRect(10, 10, 120, 40), programFamily: 'vec-a', subOrder: 2, positioned: false, zClass: 'negative-z' },
    { id: 'posZ', localRect: overlappingRect(10, 80, 200, 24), programFamily: 'vec-a', subOrder: 3, positioned: false, zClass: 'positive-z' },
  ]);
  builder.addComponent({ componentId: 's1', templateId: 'scene' });
  const frame = builder.commitFrame(VP);
  // Negative-z flow paints in the negative segment ahead of zero flow even
  // though its subOrder is higher; the anchor splices after the negative
  // segment at its subOrder seam among the remaining flow items.
  assert.deepEqual(planItemIds(frame.plan), ['s1::negZ', 's1::zero', 's1::canvas', 's1::posZ']);
  assert.equal(frame.items.find((it) => it.id === 's1::negZ').zIndex, -1);
  assert.equal(frame.items.find((it) => it.id === 's1::posZ').zIndex, 1);
});
