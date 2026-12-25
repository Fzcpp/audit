import test from 'node:test';
import assert from 'node:assert/strict';
import { SET_F32, SET_U32 } from '../../src/ir/slots.mjs';
import { DirtyTracker } from '../../src/runtime/dirty.mjs';
import { TierController } from '../../src/runtime/fallback.mjs';
import { createMetrics, FALLBACK_REASON_CODES } from '../../src/runtime/metrics.mjs';
import { createTemplateRegistry } from '../../src/runtime/templates.mjs';
import { InstanceStore } from '../../src/runtime/instances.mjs';

function makeStore() {
  const registry = createTemplateRegistry();
  registry.register({
    templateId: 'adv.store',
    componentShapeKey: 'shape:adv',
    skeletonElementCount: 0,
    fields: [
      { name: 'a', type: 'f32', default: 1.5, byteOffset: 0 },
      { name: 'c', type: 'u32', default: 7, byteOffset: 0 },
    ],
    slots: [{ name: 'progress', type: 'progress', fieldName: 'a' }],
  });
  return new InstanceStore(registry);
}

test('TierController: NaN clock is rejected before any counter mutation', () => {
  let now = 0;
  const metrics = createMetrics();
  const tc = new TierController({ clock: () => now, metrics });
  tc.attach({ slotId: 1 });
  for (let i = 0; i < 5; i += 1) {
    now = i * 10;
    tc.recordTier({ slotId: 1 }, 3, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED);
  }
  now = NaN;
  assert.throws(() => tc.recordTier({ slotId: 1 }, 3, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED), /clock must return a finite number/);
  const state = tc.getState({ slotId: 1 });
  assert.equal(state.l3FallbackCount, 5);
  assert.equal(state.l3ReasonCounts[FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED], 5);
  assert.equal(state.pinned, false);
  assert.equal(metrics.tierCounts.l3, 5);
  assert.equal(metrics.fallbackCounts[FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED], 5);
  now = 50;
  const sixth = tc.recordTier({ slotId: 1 }, 3, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED);
  assert.equal(sixth.circuitOpened, true);
  assert.equal(tc.getState({ slotId: 1 }).l3FallbackCount, 6);
});

test('TierController: non-finite clock rejects a tier-3 record without a tier transition', () => {
  const metrics = createMetrics();
  const tc = new TierController({ clock: () => Infinity, metrics });
  tc.attach({ slotId: 2 });
  assert.throws(() => tc.recordTier({ slotId: 2 }, 3, FALLBACK_REASON_CODES.OTHER), /clock must return a finite number/);
  assert.equal(tc.getState({ slotId: 2 }).currentTier, 1);
  assert.equal(tc.getState({ slotId: 2 }).l3FallbackCount, 0);
  assert.equal(metrics.tierCounts.l3, 0);
  assert.equal(metrics.tierCounts.l1ToL3, 0);
  assert.equal(metrics.fallbackCounts[FALLBACK_REASON_CODES.OTHER], 0);
});

test('InstanceStore.applyCompiledBatches: a failed batch leaves values and dirty untouched', () => {
  const store = makeStore();
  const h = store.mountInstance('adv.store');
  assert.throws(
    () => store.applyCompiledBatches(h, [
      { region: 'f32', viewKey: 'f32', poolByteOffset: 0, ops: [[SET_F32, 0, 11]], writeCount: 1 },
      { region: 'u32', viewKey: 'u32', poolByteOffset: 0, ops: [[SET_U32, 0, -5]], writeCount: 1 },
    ]),
    /SET_U32 value must be u32/,
  );
  assert.equal(store.readField(h, 'a'), 1.5);
  assert.equal(store.readField(h, 'c'), 7);
  assert.deepEqual(store.getDirty(h).dirtyRanges, []);
  assert.equal(store.getDirty(h).flags, 0);
});

test('InstanceStore.applyCompiledBatches: out-of-bounds batch leaves earlier values and dirty untouched', () => {
  const store = makeStore();
  const h = store.mountInstance('adv.store');
  assert.throws(
    () => store.applyCompiledBatches(h, [
      { region: 'f32', viewKey: 'f32', poolByteOffset: 0, ops: [[SET_F32, 0, 9]], writeCount: 1 },
      { region: 'f32', viewKey: 'f32', poolByteOffset: 0, ops: [[SET_F32, 4000, 1]], writeCount: 1 },
    ]),
    /out of bounds/,
  );
  assert.equal(store.readField(h, 'a'), 1.5);
  assert.deepEqual(store.getDirty(h).dirtyRanges, []);
});

test('InstanceStore.applyCompiledBatches: valid compiled batches still apply atomically', () => {
  const store = makeStore();
  const h = store.mountInstance('adv.store');
  const template = store.getTemplate(h);
  const res = store.applyCompiledBatches(h, [
    { region: 'f32', viewKey: 'f32', poolByteOffset: template.regions.f32.base, ops: [[SET_F32, 0, 3.25]], writeCount: 1 },
    { region: 'u32', viewKey: 'u32', poolByteOffset: template.regions.u32.base, ops: [[SET_U32, 0, 42]], writeCount: 1 },
  ]);
  assert.equal(res.writes, 2);
  assert.equal(store.readField(h, 'a'), 3.25);
  assert.equal(store.readField(h, 'c'), 42);
  assert.equal(store.getDirty(h).rawRangeCount, 2);
  assert.deepEqual(store.getDirty(h).dirtyRanges, [
    [template.fieldMap.get('a').blockOffset, template.fieldMap.get('a').blockOffset + 4],
    [template.fieldMap.get('c').blockOffset, template.fieldMap.get('c').blockOffset + 4],
  ]);
});

test('InstanceStore.applyCompiledBatches: successful batches preserve previously accumulated dirty', () => {
  const store = makeStore();
  const h = store.mountInstance('adv.store');
  const template = store.getTemplate(h);
  const aOff = template.fieldMap.get('a').blockOffset;
  const cOff = template.fieldMap.get('c').blockOffset;
  store.writeField(h, 'c', 9);
  assert.deepEqual(store.getDirty(h).dirtyRanges, [[cOff, cOff + 4]]);
  const res = store.applyCompiledBatches(h, [
    { region: 'f32', viewKey: 'f32', poolByteOffset: template.regions.f32.base, ops: [[SET_F32, 0, 3.25]], writeCount: 1 },
  ]);
  assert.equal(res.writes, 1);
  assert.equal(store.readField(h, 'a'), 3.25);
  assert.equal(store.readField(h, 'c'), 9);
  const dirty = store.getDirty(h);
  assert.equal(dirty.rawRangeCount, 2);
  assert.equal(dirty.counts.field, 2);
  assert.deepEqual(dirty.dirtyRanges, [[aOff, aOff + 4], [cOff, cOff + 4]]);
});

test('InstanceStore.applyCompiledBatches: empty batches preserve accumulated dirty', () => {
  const store = makeStore();
  const h = store.mountInstance('adv.store');
  const template = store.getTemplate(h);
  const cOff = template.fieldMap.get('c').blockOffset;
  store.writeField(h, 'c', 9);
  const res = store.applyCompiledBatches(h, []);
  assert.equal(res.writes, 0);
  const dirty = store.getDirty(h);
  assert.equal(dirty.rawRangeCount, 1);
  assert.equal(dirty.counts.field, 1);
  assert.deepEqual(dirty.dirtyRanges, [[cOff, cOff + 4]]);
});

test('DirtyTracker: whole-table replacement and append are reflected after a cached snapshot', () => {
  const tracker = new DirtyTracker();
  tracker.addFieldRange(0, 4);
  assert.deepEqual(tracker.snapshot().dirtyRanges, [[0, 4]]);
  tracker.addFieldRange(8, 12);
  assert.deepEqual(tracker.snapshot().dirtyRanges, [[0, 4], [8, 12]]);
  tracker.fieldRanges = [[0, 40]];
  assert.deepEqual(tracker.snapshot().dirtyRanges, [[0, 40]]);
});

test('DirtyTracker: snapshot output mutation does not corrupt later snapshots', () => {
  const tracker = new DirtyTracker();
  tracker.addFieldRange(0, 4);
  tracker.addFieldRange(8, 12);
  const first = tracker.snapshot();
  first.dirtyRanges[0][1] = 999;
  first.dirtyRanges.push([100, 200]);
  assert.deepEqual(tracker.snapshot().dirtyRanges, [[0, 4], [8, 12]]);
});
