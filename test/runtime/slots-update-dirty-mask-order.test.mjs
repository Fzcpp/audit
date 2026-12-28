import test from 'node:test';
import assert from 'node:assert/strict';
import { createRuntime } from '../../src/runtime/slots-update.mjs';

// Sparse slot-update invariants: a slot bound to field index i at byte offset
// i*stride must write exactly that field (index*stride+fieldOffset), never a
// neighbour, and the dirty mask must track the update in sorted order. Five
// progress fields at byte offsets 0..16 (stride 4) give slots 0..4 whose
// neighbours carry distinct sentinel defaults, so any stride/offset slip is
// visible as a wrong index changing. A visibility slot adds a second region
// (u16) whose block offset sorts after the f32 ranges.

const DEFAULTS = [0.1, 0.2, 0.3, 0.4, 0.5];
const STRIDE = 4;

function rowDescriptor() {
  return {
    templateId: 'row.five',
    componentShapeKey: 'shape:row-five',
    skeletonElementCount: 5,
    fields: DEFAULTS.map((value, i) => ({
      name: `p${i}`,
      type: 'f32',
      default: value,
      byteOffset: i * STRIDE,
    })),
    slots: [
      ...DEFAULTS.map((_, i) => ({ name: `s${i}`, type: 'progress', fieldName: `p${i}` })),
      { name: 'vis', type: 'visibility' },
    ],
  };
}

function sparseDescriptor() {
  // Same five values but the slots sit on every other field: slot field
  // indices are 0, 2, 4 with gap fields (indices 1, 3) between them. A
  // stride bug that collapsed the gap would land on the gap index.
  return {
    templateId: 'row.sparse',
    componentShapeKey: 'shape:row-sparse',
    skeletonElementCount: 3,
    fields: [
      { name: 'a', type: 'f32', default: 0.11, byteOffset: 0 },
      { name: 'gap1', type: 'f32', default: 0.22, byteOffset: 4 },
      { name: 'b', type: 'f32', default: 0.33, byteOffset: 8 },
      { name: 'gap2', type: 'f32', default: 0.44, byteOffset: 12 },
      { name: 'c', type: 'f32', default: 0.55, byteOffset: 16 },
    ],
    slots: [
      { name: 'sa', type: 'progress', fieldName: 'a' },
      { name: 'sb', type: 'progress', fieldName: 'b' },
      { name: 'sc', type: 'progress', fieldName: 'c' },
    ],
  };
}

function makeRuntime() {
  return createRuntime({ templates: [rowDescriptor(), sparseDescriptor()] });
}

function fieldIndex(runtime, templateId, fieldName) {
  return runtime.registry.get(templateId).fieldMap.get(fieldName).index;
}

test('updating only slot index 3 writes exactly index 3 and leaves 0,1,2,4 untouched', () => {
  const runtime = makeRuntime();
  const h = runtime.mountInstance('row.five');
  const view = runtime.getInstanceView(h);
  const tpl = runtime.registry.get('row.five');

  for (let i = 0; i < 5; i += 1) {
    const slot = tpl.slotMap.get(`s${i}`);
    assert.equal(slot.fieldIndex, i, `s${i} fieldIndex`);
    assert.equal(slot.fieldOffset, i * STRIDE, `s${i} fieldOffset`);
    assert.equal(slot.blockOffset, i * STRIDE, `s${i} blockOffset`);
    assert.equal(view.f32[fieldIndex(runtime, 'row.five', `p${i}`)], Math.fround(DEFAULTS[i]));
  }
  assert.deepEqual(runtime.getDirty(h).dirtyRanges, []);

  const res = runtime.updateProgressSlot(h, 's3', 0.9);
  assert.equal(res.tier, 1);
  assert.equal(res.changed, true);
  assert.equal(res.value, Math.fround(0.9));
  assert.equal(res.writes, 1);
  assert.deepEqual(res.dirtyRanges, [[12, 16]]);
  assert.equal(view.f32[3], Math.fround(0.9));
  for (const i of [0, 1, 2, 4]) {
    assert.equal(view.f32[i], Math.fround(DEFAULTS[i]), `neighbour index ${i} untouched`);
  }

  const snap = runtime.getDirty(h);
  assert.equal(snap.field, true);
  assert.equal(snap.layout, false);
  assert.equal(snap.geom, false);
  assert.equal(snap.flags, 4);
  assert.deepEqual(snap.dirtyRanges, [[12, 16]]);
});

test('repeated updates to the same slot: latest value wins, single merged dirty range', () => {
  const runtime = makeRuntime();
  const h = runtime.mountInstance('row.five');
  const view = runtime.getInstanceView(h);

  for (const value of [0.6, 0.75, 0.85, 0.15]) {
    const res = runtime.updateProgressSlot(h, 's3', value);
    assert.equal(res.changed, true);
    assert.equal(view.f32[3], Math.fround(value));
    assert.deepEqual(res.dirtyRanges, [[12, 16]]);
  }
  assert.equal(view.f32[3], Math.fround(0.15));
  for (const i of [0, 1, 2, 4]) {
    assert.equal(view.f32[i], Math.fround(DEFAULTS[i]), `index ${i} untouched after repeats`);
  }
  const snap = runtime.getDirty(h);
  assert.deepEqual(snap.dirtyRanges, [[12, 16]], 'repeated writes merge to one range');
  assert.equal(snap.rawRangeCount, 4, 'raw log keeps every write; merged view dedups');

  const again = runtime.updateProgressSlot(h, 's3', 0.15);
  assert.equal(again.changed, false, 'same-value short-circuits');
  assert.equal(again.reason, 'same-value');
  assert.equal(again.writes, 0);
  assert.equal(view.f32[3], Math.fround(0.15));
});

test('out-of-range slots and values are rejected without corrupting any slot', () => {
  const runtime = makeRuntime();
  const h = runtime.mountInstance('row.five');
  const view = runtime.getInstanceView(h);
  const before = Array.from(view.f32);

  assert.throws(() => runtime.updateProgressSlot(h, 's5', 0.5), /unknown slot 's5'/);
  assert.throws(() => runtime.updateProgressSlot(h, 's99', 0.5), /unknown slot 's99'/);
  assert.throws(() => runtime.updateProgressSlot(h, '', 0.5), /non-empty string/);
  assert.throws(() => runtime.updateProgressSlot(h, 's3', 1.5), /within \[0, 1\]/);
  assert.throws(() => runtime.updateProgressSlot(h, 's3', -0.5), /within \[0, 1\]/);
  assert.throws(() => runtime.updateProgressSlot(h, 's3', NaN), /finite number/);
  assert.throws(() => runtime.updateProgressSlot(h, 's-1', 0.5), /unknown slot 's-1'/);
  assert.throws(() => runtime.updateProgressSlot(h, 'vis', 0.5), /has type 'visibility', expected 'progress'/);

  assert.deepEqual(Array.from(view.f32), before, 'no slot value changed after rejections');
  assert.deepEqual(runtime.getDirty(h).dirtyRanges, [], 'no dirty range recorded after rejections');
  assert.equal(runtime.getDirty(h).flags, 0);

  // The instance still accepts a valid update afterwards.
  runtime.updateProgressSlot(h, 's3', 0.9);
  assert.equal(view.f32[3], Math.fround(0.9));
  assert.deepEqual(runtime.getDirty(h).dirtyRanges, [[12, 16]]);
});

test('sparse stride: slot on field index 2 skips gap indices 1 and 3', () => {
  const runtime = makeRuntime();
  const h = runtime.mountInstance('row.sparse');
  const view = runtime.getInstanceView(h);
  const tpl = runtime.registry.get('row.sparse');

  assert.equal(tpl.slotMap.get('sa').fieldIndex, 0);
  assert.equal(tpl.slotMap.get('sb').fieldIndex, 2);
  assert.equal(tpl.slotMap.get('sc').fieldIndex, 4);

  const res = runtime.updateProgressSlot(h, 'sb', 0.99);
  assert.equal(res.changed, true);
  assert.equal(view.f32[2], Math.fround(0.99), 'middle slot lands on index 2 (2*4+0)');
  assert.equal(view.f32[0], Math.fround(0.11), 'index 0 untouched');
  assert.equal(view.f32[1], Math.fround(0.22), 'gap index 1 untouched');
  assert.equal(view.f32[3], Math.fround(0.44), 'gap index 3 untouched');
  assert.equal(view.f32[4], Math.fround(0.55), 'index 4 untouched');
  assert.deepEqual(res.dirtyRanges, [[8, 12]]);
});

test('dirty ranges stay sorted by block offset regardless of update order', () => {
  const runtime = makeRuntime();
  const h = runtime.mountInstance('row.five');
  const view = runtime.getInstanceView(h);

  runtime.updateProgressSlot(h, 's4', 0.91);
  runtime.updateProgressSlot(h, 's2', 0.92);
  runtime.updateProgressSlot(h, 's0', 0.93);
  assert.deepEqual(runtime.getDirty(h).dirtyRanges, [[0, 4], [8, 12], [16, 20]]);
  assert.equal(runtime.getDirty(h).rawRangeCount, 3);

  const vis = runtime.updateVisibilitySlot(h, 'vis', false);
  assert.equal(vis.changed, true);
  assert.deepEqual(vis.dirtyRanges, [[0, 4], [8, 12], [16, 20], [40, 42]], 'u16 range sorts after f32 ranges');
  assert.equal(view.u16[runtime.registry.get('row.five').fieldMap.get('visibleFlag').index], 0);

  runtime.updateProgressSlot(h, 's1', 0.94);
  assert.deepEqual(runtime.getDirty(h).dirtyRanges, [[0, 12], [16, 20], [40, 42]], 'adjacent ranges merge, order preserved');
  assert.equal(view.f32[0], Math.fround(0.93));
  assert.equal(view.f32[1], Math.fround(0.94));
  assert.equal(view.f32[2], Math.fround(0.92));
  assert.equal(view.f32[3], Math.fround(0.4), 'index 3 never written');
  assert.equal(view.f32[4], Math.fround(0.91));

  const taken = runtime.takeDirty(h);
  assert.equal(taken.field, true);
  assert.equal(taken.layout, false);
  assert.equal(taken.geom, false);
  assert.deepEqual(taken.dirtyRanges, [[0, 12], [16, 20], [40, 42]]);
  const after = runtime.getDirty(h);
  assert.deepEqual(after.dirtyRanges, []);
  assert.equal(after.flags, 0);
  assert.equal(after.rawRangeCount, 0);
});

test('updates to one instance never touch another instance, and stale handles cannot corrupt a reused slot', () => {
  const runtime = makeRuntime();
  const a = runtime.mountInstance('row.five');
  const b = runtime.mountInstance('row.five');
  const viewA = runtime.getInstanceView(a);
  const viewB = runtime.getInstanceView(b);

  runtime.updateProgressSlot(b, 's3', 0.33);
  assert.equal(viewB.f32[3], Math.fround(0.33));
  assert.equal(viewA.f32[3], Math.fround(0.4), 'instance A untouched');
  assert.deepEqual(runtime.getDirty(b).dirtyRanges, [[12, 16]]);
  assert.deepEqual(runtime.getDirty(a).dirtyRanges, []);
  runtime.takeDirty(b);

  runtime.unmountInstance(b);
  const c = runtime.mountInstance('row.five');
  assert.equal(c.slotIndex, b.slotIndex, 'record reused after unmount');
  const viewC = runtime.getInstanceView(c);
  assert.deepEqual(Array.from(viewC.f32.slice(0, 5)), DEFAULTS.map((v) => Math.fround(v)));
  assert.deepEqual(runtime.getDirty(c).dirtyRanges, []);

  assert.throws(() => runtime.updateProgressSlot(b, 's3', 0.123), /stale or unmounted/);
  assert.deepEqual(
    Array.from(viewC.f32.slice(0, 5)),
    DEFAULTS.map((v) => Math.fround(v)),
    'stale handle write did not reach the reused record',
  );
  assert.deepEqual(runtime.getDirty(c).dirtyRanges, []);
});
