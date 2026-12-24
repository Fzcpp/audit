import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TRANSFORM_AXIS_ALIGNED,
  TRANSFORM_NON_AXIS_ALIGNED,
  buildGeometryStore,
  createGeometryTable,
  extractSoaEntries,
  isAxisAlignedMatrix,
  setTableOrigin,
  syncGeometryTableFromSoA,
} from '../../src/layout-l2/geometry-sync.mjs';
import { absoluteRect, relativeRect, setOffset } from '../../src/runtime/geometry.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';

test('extractSoaEntries parses SoA sparse dirty flags, fullSnapshot and plain Float32Array rects', () => {
  const soa = {
    capacity: 8,
    boxIds: new Uint32Array([11, 12, 13, 0, 0, 0, 0, 0]),
    boxFlags: new Uint8Array([3, 1, 0, 0, 0, 0, 0, 0]),
    boxRect: new Float32Array([
      0, 0, 200, 100,
      10, 10, 50, 40,
      70, 10, 60, 40,
      ...new Array(20).fill(0),
    ]),
    boxDirtyStamp: new Uint32Array([1, 2, 1, 0, 0, 0, 0, 0]),
    frameStamp: 2,
    fullSnapshot: false,
    flags: 0,
    status: 0,
    removedIds: new Uint32Array([99, ...new Array(7).fill(0)]),
    removedCount: 1,
  };
  const deltaExtract = extractSoaEntries(soa);
  assert.equal(deltaExtract.fullSnapshot, false);
  assert.deepEqual(deltaExtract.entries.map((e) => e.id), [12], 'only dirtyStamp===frameStamp extracted in delta');
  assert.deepEqual(deltaExtract.removedIds, [99]);

  const fullExtract = extractSoaEntries(soa, { fullSnapshot: true });
  assert.equal(fullExtract.entries.length, 3);

  const flat = extractSoaEntries(Float32Array.from([1, 2, 30, 40, 5, 6, 7, 8]), { nodeIds: [11, 12] });
  assert.deepEqual(flat.entries[1], { id: 12, rect: [5, 6, 7, 8] });
});

test('geometry table merges sparse deltas into retained relativeRects and translates exactly by G0 origin/scroll', () => {
  const table = createGeometryTable({
    nodeIds: [101, 102, 103],
    originX: 50,
    originY: 100,
  });
  syncGeometryTableFromSoA(table, {
    boxIds: [101, 102, 103, 0],
    boxRect: [10, 20, 200, 100, 10, 20, 60, 40, 80, 20, 50, 40, 0, 0, 0, 0],
    boxDirtyStamp: [1, 1, 1, 0],
    frameStamp: 1,
    fullSnapshot: true,
    flags: 1,
    status: 0,
  }, { kind: 'full' });

  assert.deepEqual([table.relativeRects[0], table.relativeRects[1], table.relativeRects[2], table.relativeRects[3]], [0, 0, 200, 100]);
  assert.deepEqual([table.relativeRects[4], table.relativeRects[5], table.relativeRects[6], table.relativeRects[7]], [0, 0, 60, 40], 'node 102 relative to root (10,20) is (0,0,60,40)');
  assert.deepEqual([table.relativeRects[8], table.relativeRects[9], table.relativeRects[10], table.relativeRects[11]], [70, 0, 50, 40]);

  // Delta only touches node 102 (kernelId 102 -> local index 1)
  syncGeometryTableFromSoA(table, {
    boxIds: [102, 0, 0, 0],
    boxRect: [10, 20, 90, 40, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    boxDirtyStamp: [2, 0, 0, 0],
    frameStamp: 2,
    fullSnapshot: false,
    flags: 0,
    status: 0,
  }, { kind: 'delta' });

  assert.equal(table.relativeRects[6], 90, 'node 102 updated to w=90');
  assert.equal(table.relativeRects[10], 50, 'node 103 width preserved (not zeroed by sparse delta)');

  const beforeScreen = table.screenRects.slice(0, 12);
  setTableOrigin(table, 50 + 12.5, 100 - 30.25);
  for (let i = 0; i < 3; i += 1) {
    assert.ok(Math.abs(table.screenRects[i * 4] - (beforeScreen[i * 4] + 12.5)) < 1e-6);
    assert.ok(Math.abs(table.screenRects[i * 4 + 1] - (beforeScreen[i * 4 + 1] - 30.25)) < 1e-6);
    assert.equal(table.screenRects[i * 4 + 2], beforeScreen[i * 4 + 2]);
    assert.equal(table.screenRects[i * 4 + 3], beforeScreen[i * 4 + 3]);
  }

  // Scroll offset subtracts on screenRects without touching relativeRects
  const relBefore = table.relativeRects.slice();
  setTableOrigin(table, 62.5, 69.75, 0, 15);
  assert.equal(table.screenRects[1], table.relativeRects[1] + (69.75 - 15));
  assert.deepEqual(Array.from(table.relativeRects), Array.from(relBefore));
});

test('geometry transform handling: axis-aligned matrices are simplified; non-axis-aligned matrices are explicitly flagged', () => {
  assert.equal(isAxisAlignedMatrix([1, 0, 0, 1, 10, 20]), true);
  assert.equal(isAxisAlignedMatrix([2, 0, 0, 2, 5, 5]), true);
  assert.equal(isAxisAlignedMatrix([0.7071, 0.7071, -0.7071, 0.7071, 0, 0]), false);

  const table = createGeometryTable({ nodeIds: [1, 2] });
  const soa = {
    boxIds: [1, 2],
    boxRect: [0, 0, 100, 50, 10, 10, 20, 20],
    boxDirtyStamp: [1, 1],
    frameStamp: 1,
    fullSnapshot: true,
    flags: 1,
    status: 0,
  };
  syncGeometryTableFromSoA(table, soa, {
    transforms: { 0: [1, 0, 0, 1, 15, -5], 1: [0.70710678, 0.70710678, -0.70710678, 0.70710678, 0, 0] },
  });
  assert.equal(table.transformMode, TRANSFORM_NON_AXIS_ALIGNED);
  assert.deepEqual(table.nonAxisAlignedNodes, [1], 'non-axis-aligned node explicitly listed for kernel/render transform path');
  // Axis-aligned translate applied to node 0 relative position (was 0,0):
  assert.equal(table.relativeRects[0], 15);
  assert.equal(table.relativeRects[1], -5);

  syncGeometryTableFromSoA(table, soa, { transforms: { 0: 'translate(8px, 6px)' } });
  assert.equal(table.transformMode, TRANSFORM_AXIS_ALIGNED);
  assert.equal(table.relativeRects[0], 8);
});

test('buildGeometryStore satisfies LayoutScheduler geometryStore contract and integrates with src/runtime absoluteRect/relativeRect', () => {
  const store = buildGeometryStore();
  const record = { instanceId: 'x', relativeRects: new Float32Array([0, 0, 40, 20]), originX: 10, originY: 5, absoluteRects: new Float32Array([10, 5, 40, 20]) };
  store.set('x', record);
  assert.equal(store.get('x'), record);
  assert.deepEqual(store.relativeRect('x', 0), { x: 0, y: 0, w: 40, h: 20 });
  assert.deepEqual(store.absoluteRect('x', 0), { x: 10, y: 5, w: 40, h: 20 });

  // With src/runtime handles: relativeRect / absoluteRect match src/runtime/geometry.mjs semantics
  const runtime = createRuntime({
    templates: [{
      templateId: 'g.box', componentShapeKey: 's-g', skeletonElementCount: 0,
      fields: [], slots: [],
    }],
  });
  const h = runtime.mountInstance('g.box', { 'rect.x0': 3, 'rect.y0': 4, 'rect.x1': 43, 'rect.y1': 24 });
  setOffset(h, 100, 200);

  assert.deepEqual(store.relativeRect(h), relativeRect(h));
  assert.deepEqual(store.absoluteRect(h), absoluteRect(h));
  assert.deepEqual(store.getBoundingClientRect(h), { x0: 103, y0: 204, x1: 143, y1: 224, width: 40, height: 20 });

  store.register('comp', { nodeIds: [1], relativeRects: new Float32Array([0, 0, 50, 30]), originX: 100, originY: 50 });
  assert.deepEqual(store.getBoundingClientRect('comp', 0), { x: 100, y: 50, w: 50, h: 30 });
  store.updateOrigin('comp', 120, 60);
  assert.deepEqual(store.getBoundingClientRect('comp', 0), { x: 120, y: 60, w: 50, h: 30 });
  store.delete('x');
  assert.equal(store.get('x'), undefined);
});
