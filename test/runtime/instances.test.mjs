import test from 'node:test';
import assert from 'node:assert/strict';
import {
  APPLY_STATE_PATCH,
  SET_F32,
  SET_I32,
  SET_U32,
  SET_VISIBLE,
} from '../../src/ir/slots.mjs';
import { createTemplateRegistry } from '../../src/runtime/templates.mjs';
import { InstanceStore } from '../../src/runtime/instances.mjs';
import { DIRTY_FIELD, DIRTY_GEOM } from '../../src/runtime/dirty.mjs';

function makeDescriptor(overrides = {}) {
  return {
    templateId: 'store.basic',
    componentShapeKey: 'shape:store',
    skeletonElementCount: 1,
    fields: [
      { name: 'a', type: 'f32', default: 1.5 },
      { name: 'b', type: 'f32', default: 0 },
      { name: 'cu32', type: 'u32', default: 7 },
      { name: 'si32', type: 'i32', default: -3 },
      { name: 'u16v', type: 'u16', default: 9 },
      { name: 'u8v', type: 'u8', default: 2 },
    ],
    slots: [
      { name: 'progress', type: 'progress', fieldName: 'a' },
      { name: 'vis', type: 'visibility' },
    ],
    ...overrides,
  };
}

function makeStore(overrides = {}) {
  const registry = createTemplateRegistry();
  const template = registry.register(makeDescriptor(overrides));
  const store = new InstanceStore(registry);
  return { registry, template, store };
}

function mergeExpected(ranges) {
  const sorted = ranges.slice().sort((x, y) => (x[0] - y[0]) || (x[1] - y[1]));
  const out = [];
  for (const interval of sorted) {
    const last = out[out.length - 1];
    if (last && interval[0] <= last[1]) {
      if (interval[1] > last[1]) last[1] = interval[1];
    } else {
      out.push([interval[0], interval[1]]);
    }
  }
  return out;
}

test('mountInstance initializes typed views from defaults and initialSlotValues', () => {
  const { template, store } = makeStore();
  const h = store.mountInstance('store.basic', {
    a: 2.25,
    cu32: 42,
    si32: -2147483648,
    u16v: 65535,
    u8v: 255,
    'rect.x1': 120,
  });
  assert.equal(store.mountedCount, 1);
  assert.equal(h.slotId, 1);
  assert.equal(h.templateId, 'store.basic');
  assert.ok(Object.isFrozen(h));
  const view = store.getInstanceView(h);
  const f = (name) => template.fieldMap.get(name).index;
  assert.equal(view.f32[f('a')], 2.25);
  assert.equal(view.f32[f('b')], 0);
  assert.equal(view.f32[f('rect.x1')], 120);
  assert.equal(view.u32[f('cu32')], 42);
  assert.equal(view.u32[f('content')], 0);
  assert.equal(view.i32[f('si32')], -2147483648);
  assert.equal(view.u16[f('u16v')], 65535);
  assert.equal(view.u16[f('visibleFlag')], 1);
  assert.equal(view.u8[f('u8v')], 255);
  assert.ok(view.f32 instanceof Float32Array);
  assert.ok(view.u32 instanceof Uint32Array);
  assert.ok(view.i32 instanceof Int32Array);
  assert.ok(view.u16 instanceof Uint16Array);
  assert.ok(view.u8 instanceof Uint8Array);
  assert.equal(store.readField(h, 'a'), 2.25);
  assert.equal(store.readFieldByOffset(h, 'u16', template.fieldMap.get('u16v').offset), 65535);
  assert.deepEqual(store.getDirty(h), {
    flags: 0,
    layout: false,
    geom: false,
    field: false,
    dirtyRanges: [],
    rawRangeCount: 0,
    counts: { layout: 0, geom: 0, field: 0 },
  });

  assert.throws(() => store.mountInstance('missing.template'), /unknown template 'missing.template'/);
  assert.throws(() => store.mountInstance('store.basic', { nope: 1 }), /unknown field 'nope'/);
  assert.equal(store.mountedCount, 1);
  assert.throws(() => store.mountInstance('store.basic', { a: NaN }), /must not be NaN/);
  assert.equal(store.mountedCount, 1);
});

test('mountInstance rolls back failed initialSlotValues without leaking a live slot', () => {
  const { store } = makeStore();
  assert.throws(() => store.mountInstance('store.basic', { nope: 5 }), /unknown field 'nope'/);
  assert.equal(store.mountedCount, 0);
  const h = store.mountInstance('store.basic');
  assert.equal(store.mountedCount, 1);
  assert.equal(h.slotId, 2);
  assert.equal(h.slotIndex, 0);
  assert.equal(h.store, store);
});

test('unmountInstance tombstones handles, recycles storage and never reuses slotId', () => {
  const { template, store } = makeStore();
  const h1 = store.mountInstance('store.basic', { a: 9.5 });
  const h1b = store.mountInstance('store.basic');
  assert.equal(h1.slotId, 1);
  assert.equal(h1b.slotId, 2);
  assert.notEqual(h1.slotIndex, h1b.slotIndex);
  assert.equal(store.readField(h1, 'a'), 9.5);
  assert.equal(store.readField(h1b, 'a'), 1.5);
  const view = store.getInstanceView(h1);

  const info = store.unmountInstance(h1);
  assert.equal(info.slotId, 1);
  assert.equal(store.mountedCount, 1);
  assert.throws(() => store.getInstanceView(h1), /stale or unmounted handle/);
  assert.throws(() => store.readField(h1, 'a'), /stale or unmounted handle/);
  assert.throws(() => store.writeField(h1, 'a', 1), /stale or unmounted handle/);
  assert.throws(() => store.unmountInstance(h1), /stale or unmounted handle/);

  const h2 = store.mountInstance('store.basic');
  assert.equal(h2.slotId, 3);
  assert.notEqual(h2.slotId, h1.slotId);
  assert.equal(h2.slotIndex, h1.slotIndex);
  const view2 = store.getInstanceView(h2);
  assert.equal(view2, view, 'physical slot recycles preallocated typed-array views for the same template');
  assert.equal(view2.f32[template.fieldMap.get('a').index], 1.5);
  assert.throws(() => store.getInstanceView(h1), /stale or unmounted handle/);

  const second = makeStore();
  assert.throws(() => second.store.getInstanceView(h1), /invalid instance handle/);
  assert.throws(() => store.readField(null, 'a'), /invalid instance handle/);
});

test('writeField writes exact typed values, skips same value and records exact field dirty ranges', () => {
  const { template, store } = makeStore();
  const h = store.mountInstance('store.basic');
  const field = (name) => template.fieldMap.get(name);
  const view = store.getInstanceView(h);

  const same = store.writeField(h, 'a', 1.5);
  assert.equal(same.changed, false);
  assert.equal(same.writes, 0);
  assert.deepEqual(store.getDirty(h).dirtyRanges, []);

  const res = store.writeField(h, 'a', 0.1);
  assert.equal(res.changed, true);
  assert.equal(res.writes, 1);
  assert.equal(res.field, 'a');
  assert.equal(res.byteOffset, field('a').offset);
  assert.equal(res.blockOffset, field('a').blockOffset);
  assert.equal(view.f32[field('a').index], Math.fround(0.1));
  let dirty = store.getDirty(h);
  assert.equal(dirty.flags, DIRTY_FIELD);
  assert.equal(dirty.field, true);
  assert.equal(dirty.layout, false);
  assert.equal(dirty.geom, false);
  assert.deepEqual(dirty.dirtyRanges, [[field('a').blockOffset, field('a').blockOffset + 4]]);
  assert.equal(dirty.rawRangeCount, 1);
  assert.equal(dirty.counts.field, 1);
  const taken = store.takeDirty(h);
  assert.deepEqual(taken.dirtyRanges, [[field('a').blockOffset, field('a').blockOffset + 4]]);
  assert.deepEqual(store.getDirty(h).dirtyRanges, []);
  assert.equal(store.takeDirty(h).flags, 0);

  store.writeField(h, 'cu32', 0xdeadbeef);
  assert.equal(view.u32[field('cu32').index], 0xdeadbeef);
  assert.deepEqual(store.takeDirty(h).dirtyRanges, [[field('cu32').blockOffset, field('cu32').blockOffset + 4]]);

  store.writeField(h, 'si32', -2147483648);
  assert.equal(view.i32[field('si32').index], -2147483648);
  assert.deepEqual(store.takeDirty(h).dirtyRanges, [[field('si32').blockOffset, field('si32').blockOffset + 4]]);

  store.writeField(h, 'u16v', 65535);
  assert.equal(view.u16[field('u16v').index], 65535);
  assert.deepEqual(store.takeDirty(h).dirtyRanges, [[field('u16v').blockOffset, field('u16v').blockOffset + 2]]);

  store.writeField(h, 'u8v', 255);
  assert.equal(view.u8[field('u8v').index], 255);
  assert.deepEqual(store.takeDirty(h).dirtyRanges, [[field('u8v').blockOffset, field('u8v').blockOffset + 1]]);

  const byOffset = store.writeFieldByOffset(h, 'f32', field('a').offset, 2.5);
  assert.equal(byOffset.changed, true);
  assert.equal(view.f32[field('a').index], 2.5);
  store.takeDirty(h);

  assert.throws(() => store.writeField(h, 'missing', 1), /unknown field 'missing'/);
  assert.throws(() => store.writeField(h, 'cu32', -1), /expected u32 integer/);
  assert.throws(() => store.writeField(h, 'u16v', 70000), /expected u16 integer/);
  assert.throws(() => store.writeField(h, 'u8v', 300), /expected u8 integer/);
  assert.throws(() => store.writeField(h, 'si32', 0x80000000), /expected i32 integer/);
  assert.throws(() => store.writeFieldByOffset(h, 'f32', 2, 1), /no declared 'f32' field at offset 2/);
  assert.equal(view.u32[field('cu32').index], 0xdeadbeef);
  assert.deepEqual(store.getDirty(h).dirtyRanges, []);
});

test('writeSlotOps routes mixed slot opcodes through applySlotOps and merges dirty ranges', () => {
  const { template, store } = makeStore();
  const h = store.mountInstance('store.basic');
  const field = (name) => template.fieldMap.get(name);
  const view = store.getInstanceView(h);

  const result = store.writeSlotOps(h, [
    [SET_F32, field('a').offset, 3.5],
    { op: SET_F32, byteOffset: field('b').offset, value: 4.5 },
    [SET_U32, field('cu32').offset, 123],
    { op: SET_I32, byteOffset: field('si32').offset, value: -99 },
    [APPLY_STATE_PATCH, [[field('u16v').blockOffset, 'u16', 321]]],
    { op: APPLY_STATE_PATCH, patches: [[field('u8v').blockOffset, 'u8', 7]] },
    [SET_VISIBLE, field('visibleFlag').offset, false],
  ]);
  assert.equal(result.changed, true);
  assert.equal(result.writes, 7);
  assert.equal(result.appliedOps, 7);
  assert.equal(view.f32[field('a').index], 3.5);
  assert.equal(view.f32[field('b').index], 4.5);
  assert.equal(view.u32[field('cu32').index], 123);
  assert.equal(view.i32[field('si32').index], -99);
  assert.equal(view.u16[field('u16v').index], 321);
  assert.equal(view.u16[field('visibleFlag').index], 0);
  assert.equal(view.u8[field('u8v').index], 7);

  const expectedMerged = mergeExpected([
    [field('a').blockOffset, field('a').blockOffset + 4],
    [field('b').blockOffset, field('b').blockOffset + 4],
    [field('cu32').blockOffset, field('cu32').blockOffset + 4],
    [field('si32').blockOffset, field('si32').blockOffset + 4],
    [field('u16v').blockOffset, field('u16v').blockOffset + 2],
    [field('visibleFlag').blockOffset, field('visibleFlag').blockOffset + 2],
    [field('u8v').blockOffset, field('u8v').blockOffset + 1],
  ]);
  const dirty = store.getDirty(h);
  assert.deepEqual(dirty.dirtyRanges, expectedMerged);
  assert.equal(dirty.flags, DIRTY_FIELD);
  assert.equal(dirty.field, true);
  assert.equal(store.takeDirty(h).dirtyRanges.length, expectedMerged.length);
  assert.equal(store.getDirty(h).flags, 0);
});

test('writeSlotOps validates all ops before writing and rejects undeclared or malformed targets', () => {
  const { template, store } = makeStore();
  const h = store.mountInstance('store.basic');
  const field = (name) => template.fieldMap.get(name);
  const view = store.getInstanceView(h);

  assert.throws(
    () => store.writeSlotOps(h, [
      [SET_F32, field('a').offset, 9.5],
      [SET_F32, 1000, 1],
    ]),
    /out of bounds|no declared/,
  );
  assert.equal(view.f32[field('a').index], 1.5);
  assert.deepEqual(store.getDirty(h).dirtyRanges, []);

  assert.throws(
    () => store.writeSlotOps(h, [
      [SET_U32, field('cu32').offset, 5],
      [APPLY_STATE_PATCH, [[3, 'f32', 1]]],
    ]),
    /no declared field at blockOffset 3/,
  );
  assert.equal(view.u32[field('cu32').index], 7);
  assert.deepEqual(store.getDirty(h).dirtyRanges, []);

  assert.throws(
    () => store.writeSlotOps(h, [[APPLY_STATE_PATCH, [[field('cu32').blockOffset, 'f32', 1]]]]),
    /does not match field 'cu32' type 'u32'/,
  );
  assert.throws(
    () => store.writeSlotOps(h, [[SET_F32, 2, 1]]),
    /not 4-byte aligned/,
  );
  assert.throws(
    () => store.writeSlotOps(h, [{ op: APPLY_STATE_PATCH, table: 'bad' }]),
    /requires an iterable patch table/,
  );
  assert.throws(() => store.writeSlotOps(h, 'nope'), /ops must be an iterable/);
  assert.throws(() => store.writeSlotOps(h, [[77, 0, 1]]), /unknown slot opcode 77/);
  assert.throws(
    () => store.writeSlotOps(h, [{ op: SET_F32, byteOffset: field('a').offset, value: NaN }]),
    /must not be NaN/,
  );

  assert.throws(
    () => store.writeSlotOps(h, [[SET_VISIBLE, field('visibleFlag').offset]]),
    /requires all three elements/,
  );
  assert.throws(
    () => store.writeSlotOps(h, [[SET_VISIBLE, field('u16v').offset, 1]]),
    /SET_VISIBLE must target 'visibleFlag'/,
  );
  assert.throws(
    () => store.writeSlotOps(h, [[SET_VISIBLE, field('visibleFlag').offset, 2]]),
    /visibility value must be boolean or 0\/1/,
  );
  const viaIndex = store.writeSlotOps(h, [{ op: SET_VISIBLE, index: field('visibleFlag').index, value: true }]);
  assert.equal(viaIndex.writes, 1);
  assert.equal(view.u16[field('visibleFlag').index], 1);
  assert.deepEqual(store.takeDirty(h).dirtyRanges, [[field('visibleFlag').blockOffset, field('visibleFlag').blockOffset + 2]]);
});

test('store dirty snapshot includes LAYOUT/GEOM channel flags marked independently of fields', () => {
  const { store } = makeStore();
  const h = store.mountInstance('store.basic');
  store.clearDirty(h);
  const record = store._requireRecord(h);
  record.dirty.mark(DIRTY_GEOM);
  const snapshot = store.getDirty(h);
  assert.equal(snapshot.geom, true);
  assert.equal(snapshot.field, false);
  assert.equal(snapshot.layout, false);
  assert.equal(snapshot.flags, DIRTY_GEOM);
  assert.deepEqual(snapshot.dirtyRanges, []);
});
