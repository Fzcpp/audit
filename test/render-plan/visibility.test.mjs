import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CULL_MARGIN,
  DEFAULT_CULL_MARGIN,
  cullByViewport,
  cullItemsByViewport,
  filterVisibleItems,
  isRectVisible,
  normalizeRect,
  normalizeViewport,
  validateCullMargin,
} from '../../src/render-plan/visibility.mjs';
import { buildDrawPlan } from '../../src/render-plan/order.mjs';
import { buildOrderIb } from '../../src/render-plan/order-ib.mjs';

function mkItem(overrides = {}) {
  return {
    id: overrides.id !== undefined ? overrides.id : `i-${overrides.slotId}`,
    slotId: overrides.slotId,
    orderPath: overrides.orderPath !== undefined ? overrides.orderPath : [overrides.slotId],
    positioned: false,
    zClass: 'zero',
    programFamily: 'vec-a',
    blendMode: 'straight-alpha',
    textureSet: 0,
    clipSetId: 0,
    scissorId: 0,
    primitiveKind: 'rect',
    primMode: 0,
    visible: true,
    ...overrides,
  };
}

test('isRectVisible uses inclusive intersection, [x,y,w,h] arrays, and DEFAULT_CULL_MARGIN=96', () => {
  assert.equal(CULL_MARGIN, 96);
  assert.equal(DEFAULT_CULL_MARGIN, 96);
  assert.equal(validateCullMargin(undefined), 96);
  assert.equal(validateCullMargin(0), 0);

  const viewport = { x: 0, y: 0, width: 100, height: 100 };
  assert.deepEqual(normalizeViewport(viewport), { x0: 0, y0: 0, x1: 100, y1: 100, width: 100, height: 100 });
  assert.deepEqual(normalizeViewport([0, 0, 100, 100]), normalizeViewport({ x0: 0, y0: 0, x1: 100, y1: 100 }));
  assert.deepEqual(normalizeViewport([10, 20, 100, 50]), { x0: 10, y0: 20, x1: 110, y1: 70, width: 100, height: 50 });

  assert.equal(isRectVisible([0, 0, 10, 10], viewport, 0), true);
  assert.equal(isRectVisible({ x0: -10, y0: 0, x1: 0, y1: 50 }, viewport, 0), true, 'touching left edge keeps visible');
  assert.equal(isRectVisible({ x0: 100, y0: 0, x1: 120, y1: 10 }, viewport, 0), true, 'touching right edge keeps visible');
  assert.equal(isRectVisible({ x0: 100, y0: 100, x1: 120, y1: 120 }, viewport, 0), true, 'touching corner keeps visible');
  assert.equal(isRectVisible({ x0: 100.001, y0: 100.001, x1: 120, y1: 120 }, viewport, 0), false);
  assert.equal(isRectVisible([100.01, 0, 20, 10], viewport, 0), false);
  assert.equal(isRectVisible([-20, 0, 30, 50], viewport, 0), true, 'half outside is visible');
  assert.equal(isRectVisible({ x0: -30, y0: 0, x1: -1, y1: 10 }, viewport, 0), false);
  assert.equal(isRectVisible({ x0: 0, y0: 0, x1: 0, y1: 0 }, viewport, 0), true);

  assert.equal(isRectVisible({ x0: -30, y0: 0, x1: -5, y1: 10 }, viewport, 0), false);
  assert.equal(isRectVisible({ x0: -30, y0: 0, x1: -5, y1: 10 }, viewport, 4), false);
  assert.equal(isRectVisible({ x0: -30, y0: 0, x1: -5, y1: 10 }, viewport, 5), true);
  assert.equal(isRectVisible([-30, 0, 25, 10], viewport, 20), true);

  // Default cullMargin is 96 (scene.js CULL_MARGIN): items 0..96px outside stay visible unless 0 is passed.
  const justOutside = { x0: 101, y0: 0, x1: 105, y1: 10 };
  assert.equal(isRectVisible(justOutside, viewport), true);
  assert.equal(isRectVisible(justOutside, viewport, 0), false);
  assert.equal(isRectVisible({ x0: 197, y0: 0, x1: 200, y1: 10 }, viewport), false);

  const offsetViewport = normalizeViewport({ x: -10, y: -10, w: 20, h: 20 });
  assert.equal(offsetViewport.x0, -10);
  assert.equal(offsetViewport.x1, 10);
  assert.equal(isRectVisible({ x0: 9, y0: 9, x1: 12, y1: 12 }, offsetViewport, 0), true);
  assert.equal(isRectVisible({ x0: 10.01, y0: 10.01, x1: 12, y1: 12 }, offsetViewport, 0), false);

  const normalized = normalizeRect({ x: 10, y: 20, width: 5, height: 6 });
  assert.deepEqual(normalized, { x0: 10, y0: 20, x1: 15, y1: 26, width: 5, height: 6 });
  assert.deepEqual(normalizeRect([10, 20, 5, 6]), normalized);
  assert.deepEqual(normalizeRect({ x0: 10, y0: 20, x1: 15, y1: 26 }), normalized);
  assert.deepEqual(normalizeRect([30, 40, 20, 20]), { x0: 30, y0: 40, x1: 50, y1: 60, width: 20, height: 20 });

  assert.throws(() => normalizeViewport(null), TypeError);
  assert.throws(() => normalizeViewport({ width: 10 }), RangeError);
  assert.throws(() => normalizeViewport({ width: -1, height: 10 }), RangeError);
  assert.throws(() => validateCullMargin(-1), RangeError);
  assert.throws(() => validateCullMargin(Number.NaN), RangeError);
  assert.throws(() => isRectVisible([0, 0, 1, 1], viewport, -2), RangeError);
  assert.throws(() => normalizeRect('bad'), TypeError);
});

test('cullItemsByViewport parses geometry [x,y,w,h], defaults to 96 margin, and keeps culled slot ids', () => {
  const edgeItem = { id: 'edge-item', slotId: 1, geometry: [40, 10, 15, 20] };
  const edgeResult = cullItemsByViewport([edgeItem], { x: 50, y: 0, width: 100, height: 100 }, { cullMargin: 0 });
  assert.equal(edgeResult.culledCount, 0);
  assert.equal(edgeResult.visibleCount, 1);
  assert.equal(edgeResult.visible[0], edgeItem, 'geometry=[40,10,15,20] spans x 40..55 and overlaps viewport x>=50');

  const items = [
    { id: 'a', slotId: 1, rect: [10, 10, 10, 10] },
    { id: 'b', slotId: 2, rect: [200, 0, 100, 10] },
    { id: 'c', slotId: 3, rect: [0, 0, 10, 10] },
    { id: 'd', slotId: 4 },
    { id: 'e', slotId: 5, rect: [1, 2, 2, 2], visible: false },
    { id: 'f', slotId: 6, rect: [1, 2] },
    { id: 'g', slotId: 7, geometry: [90, 90, 30, 30] },
    { id: 'h', slotId: 8, geometry: { x: 150, y: 0, width: 10, height: 10 } },
  ];
  const snapshot = JSON.stringify(items);

  const defaultResult = cullItemsByViewport(items, [0, 0, 100, 100]);
  assert.equal(defaultResult.cullMargin, 96);
  assert.equal(defaultResult.unboundedCount, 2);
  assert.deepEqual(defaultResult.culled.map((entry) => entry.id), ['b', 'e']);
  assert.deepEqual(defaultResult.visible.map((item) => item.id), ['a', 'c', 'd', 'f', 'g', 'h']);

  const result = cullItemsByViewport(items, [0, 0, 100, 100], { cullMargin: 0 });
  assert.equal(JSON.stringify(items), snapshot);
  assert.deepEqual(result.visible.map((item) => item.id), ['a', 'c', 'd', 'f', 'g']);
  assert.deepEqual(result.culled.map((entry) => entry.id), ['b', 'e', 'h']);
  assert.deepEqual(result.culled.map((entry) => entry.reason), ['outside-viewport', 'hidden', 'outside-viewport']);
  assert.deepEqual(result.culled.map((entry) => entry.slotId), [2, 5, 8]);
  assert.deepEqual(result.culledSlotIds, [2, 5, 8]);
  assert.equal(result.visibleCount, 5);
  assert.equal(result.culledCount, 3);
  assert.equal(result.unboundedCount, 2);
  assert.equal(result.cullMargin, 0);
  assert.equal(result.culled[0].item, items[1]);

  const expanded = cullItemsByViewport(items, [0, 0, 100, 100], { cullMargin: 150 });
  assert.equal(expanded.culledCount, 1);
  assert.deepEqual(expanded.culled.map((entry) => entry.id), ['e']);
  assert.equal(expanded.visibleCount, 7);

  const aliased = cullItemsByViewport(items, { width: 100, height: 100 }, { margin: 0 });
  assert.deepEqual(aliased.culled.map((entry) => entry.id), ['b', 'e', 'h']);
  assert.equal(filterVisibleItems, cullItemsByViewport);
  assert.equal(cullByViewport, cullItemsByViewport);
  assert.throws(() => cullItemsByViewport('no', [0, 0, 1, 1]), TypeError);
  assert.throws(() => cullItemsByViewport([null], [0, 0, 1, 1]), TypeError);
});

test('culled items keep their logical slot ids when consumed by draw plan and order IB', () => {
  const items = [
    mkItem({ id: 's5', slotId: 5, orderPath: [0], rect: [10, 10, 10, 10] }),
    mkItem({ id: 's6', slotId: 6, orderPath: [1], rect: [500, 500, 20, 20] }),
    mkItem({ id: 's7', slotId: 7, orderPath: [2], rect: [30, 30, 60, 60] }),
  ];
  const cull = cullItemsByViewport(items, { width: 100, height: 100 }, { cullMargin: 0 });
  assert.deepEqual(cull.culledSlotIds, [6]);
  const plan = buildDrawPlan(cull.visible);
  assert.equal(plan.commands.length, 1);
  assert.equal(plan.commands[0].kind, 'instanced');
  assert.deepEqual(Array.from(plan.commands[0].instanceIndices), [5, 7]);
  assert.equal(plan.stats.instanceCount, 2);
  const ib = buildOrderIb(plan);
  assert.deepEqual(Array.from(ib.orderIndex), [5, 7]);
  assert.equal(ib.slotRange.has(6), false);
  assert.deepEqual(ib.slotRange.get(7), [1, 7 * 256, 208]);
});

test('P2-5 world / transform.matrix transforms geometry corners before culling', () => {
  const moved = {
    id: 'moved',
    slotId: 1,
    geometry: [300, 10, 50, 50],
    world: [1, 0, 0, 1, -250, 0],
    transform: { matrix: [1, 0, 0, 1, -250, 0], origin: [0, 0] },
  };
  const defaultResult = cullItemsByViewport([moved], { width: 100, height: 100 });
  assert.equal(defaultResult.culledCount, 0);
  assert.deepEqual(defaultResult.visible, [moved]);
  const zeroMargin = cullItemsByViewport([moved], { width: 100, height: 100 }, { cullMargin: 0 });
  assert.equal(zeroMargin.culledCount, 0, 'transformed box is x 50..100, y 10..60 inside viewport');

  const matrixOnly = {
    id: 'matrix-only',
    slotId: 2,
    geometry: [300, 10, 50, 50],
    transform: { matrix: [1, 0, 0, 1, -250, 0], origin: [0, 0] },
  };
  assert.equal(cullItemsByViewport([matrixOnly], { width: 100, height: 100 }).culledCount, 0);

  const movedAway = {
    id: 'away',
    slotId: 3,
    geometry: [10, 10, 10, 10],
    world: [1, 0, 0, 1, 500, 0],
  };
  assert.equal(cullItemsByViewport([movedAway], { width: 100, height: 100 }).culledCount, 1);

  const rectWins = {
    id: 'rect-wins',
    slotId: 4,
    rect: [10, 10, 10, 10],
    geometry: [300, 10, 50, 50],
    world: [1, 0, 0, 1, 500, 0],
  };
  assert.equal(cullItemsByViewport([rectWins], { width: 100, height: 100 }, { cullMargin: 0 }).culledCount, 0);
});
