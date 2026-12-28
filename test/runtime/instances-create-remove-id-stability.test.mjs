import test from 'node:test';
import assert from 'node:assert/strict';

import { SET_F32, SET_U32 } from '../../src/ir/slots.mjs';
import { createTemplateRegistry } from '../../src/runtime/templates.mjs';
import { InstanceStore, resolveHandleRecord } from '../../src/runtime/instances.mjs';
import { DIRTY_FIELD } from '../../src/runtime/dirty.mjs';

// M1333 create -> remove -> create id-stability pins for
// src/runtime/instances.mjs. The store recycles the freed physical record
// (slotIndex) for the next mount, so the ONLY thing keeping a stale handle
// from aliasing the new instance is the monotonically increasing slotId
// (and templateId) checked in _requireRecord. These tests pin:
// - A removed handle never aliases the record recycled into B: every
//   handle-gated entry point rejects it as stale, and slot updates made
//   through B never touch A's logical instance (and vice versa).
// - slotIds are never reused across create/remove cycles, failed mounts,
//   or hostile templates that throw mid-allocating the record.
// - Bulk create/remove leaves no leaks: after removing everything the
//   store holds zero live instances, the free list holds every record
//   exactly once, and the next mount reuses a record without growing the
//   records array or resurrecting any old id/handle.
// Pure Node only - no browser.

function capture(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail('expected the call to throw');
}

function assertStale(fn) {
  const err = capture(fn);
  assert.ok(err instanceof Error && !(err instanceof TypeError), `stale must be plain Error, got ${err && err.constructor && err.constructor.name}: ${err && err.message}`);
  assert.match(err.message, /^InstanceStore: stale or unmounted handle \(slotId /);
  return err;
}

function makeStore() {
  const registry = createTemplateRegistry();
  const template = registry.register({
    templateId: 'stab.basic',
    componentShapeKey: 'shape:stab',
    skeletonElementCount: 0,
    fields: [
      { name: 'a', type: 'f32', default: 1.5, byteOffset: 0 },
      { name: 'c', type: 'u32', default: 7, byteOffset: 0 },
      { name: 's', type: 'i32', default: -3, byteOffset: 0 },
      { name: 'w', type: 'u16', default: 9, byteOffset: 0 },
      { name: 'b', type: 'u8', default: 2, byteOffset: 0 },
    ],
    slots: [
      { name: 'p', type: 'progress', fieldName: 'a' },
      { name: 'v', type: 'visibility' },
    ],
  });
  const store = new InstanceStore(registry);
  return { registry, template, store };
}

function assertFreeListClean(store) {
  // Every record is either live or on the free list exactly once (no
  // duplicate slot, no missing slot, no dead record stranded off-list).
  const free = [...store._freeList].sort((x, y) => x - y);
  const dead = store._records.filter((r) => !r.alive).map((r) => r.slotIndex).sort((x, y) => x - y);
  assert.deepEqual(free, dead, 'free list must hold exactly the dead slots, once each');
  assert.equal(new Set(store._freeList).size, store._freeList.length, 'free list must not contain a slot twice');
  assert.equal(store._freeList.length + store.mountedCount, store._records.length);
  for (const record of store._records) {
    const onFreeList = store._freeList.includes(record.slotIndex);
    assert.equal(onFreeList, !record.alive, `slot ${record.slotIndex} free-list membership must match liveness`);
    if (!record.alive) assert.equal(record.slotId, 0);
  }
}

test('removed handle A never aliases recycled B, and B updates never mutate A through any entry point', () => {
  const { template, store } = makeStore();
  const field = (name) => template.fieldMap.get(name);

  const a = store.mountInstance('stab.basic', { a: 11.5, c: 111 });
  const aView = store.getInstanceView(a);
  assert.equal(a.slotId, 1);

  const unmountInfo = store.unmountInstance(a);
  assert.deepEqual(unmountInfo, { slotId: 1, slotIndex: a.slotIndex });

  // The next mount recycles A's physical record (same slotIndex, same
  // typed-array views object for the same template) with a fresh slotId.
  const b = store.mountInstance('stab.basic', { a: 22.5, c: 222 });
  assert.equal(b.slotIndex, a.slotIndex, 'B recycles A record storage');
  assert.notEqual(b.slotId, a.slotId);
  assert.equal(b.slotId, 2);
  assert.equal(store.getInstanceView(b), aView, 'same record views object recycled');

  // Every handle-gated entry point rejects the stale A handle even though
  // its slotIndex now names a live record.
  const staleErr = assertStale(() => store.readField(a, 'a'));
  assert.equal(staleErr.message, `InstanceStore: stale or unmounted handle (slotId ${a.slotId})`);
  assertStale(() => store.readFieldByOffset(a, 'f32', field('a').offset));
  assertStale(() => store.writeField(a, 'a', 99));
  assertStale(() => store.writeFieldByOffset(a, 'u32', field('c').offset, 99));
  assertStale(() => store.writeSlotOps(a, [[SET_F32, field('a').offset, 99]]));
  assertStale(() => store.applyCompiledBatches(a, []));
  assertStale(() => store.getInstanceView(a));
  assertStale(() => store.getTemplate(a));
  assertStale(() => store.getG0State(a));
  assertStale(() => store.getDirty(a));
  assertStale(() => store.takeDirty(a));
  assertStale(() => store.clearDirty(a));
  assertStale(() => store.unmountInstance(a));
  assertStale(() => resolveHandleRecord(a));

  // Stale writes through A must not have leaked into B's record.
  assert.equal(store.readField(b, 'a'), 22.5);
  assert.equal(store.readField(b, 'c'), 222);
  assert.deepEqual(store.getDirty(b).dirtyRanges, []);

  // Updates through B mutate only B's logical instance; A stays stale
  // and B's values remain intact after the stale attempts above.
  store.writeField(b, 'a', 33.25);
  store.writeSlotOps(b, [[SET_U32, field('c').offset, 333]]);
  assert.equal(store.readField(b, 'a'), 33.25);
  assert.equal(store.readField(b, 'c'), 333);
  assertStale(() => store.readField(a, 'a'));
  assertStale(() => store.writeField(a, 'a', 0));

  // Unmounting B must not resurrect A either.
  store.unmountInstance(b);
  assert.equal(store.mountedCount, 0);
  assertStale(() => store.readField(a, 'a'));
  assertStale(() => store.readField(b, 'a'));

  // A third mount reuses the same storage again with the next fresh id;
  // both earlier handles stay stale forever. Version churn also must not
  // leak view contents: B's 33.25/333 are gone, defaults are restored.
  const c3 = store.mountInstance('stab.basic');
  assert.equal(c3.slotIndex, a.slotIndex);
  assert.equal(c3.slotId, 3);
  assert.equal(store.readField(c3, 'a'), 1.5);
  assert.equal(store.readField(c3, 'c'), 7);
  assertStale(() => store.readField(a, 'a'));
  assertStale(() => store.readField(b, 'a'));
  assertFreeListClean(store);
});

test('cross-template recycling: stale handle rejected when the slot is reborn under another template', () => {
  const registry = createTemplateRegistry();
  registry.register({
    templateId: 'stab.one',
    componentShapeKey: 'shape:one',
    skeletonElementCount: 0,
    fields: [{ name: 'a', type: 'f32', default: 1, byteOffset: 0 }],
    slots: [{ name: 'p', type: 'progress', fieldName: 'a' }, { name: 'v', type: 'visibility' }],
  });
  registry.register({
    templateId: 'stab.two',
    componentShapeKey: 'shape:two',
    skeletonElementCount: 0,
    fields: [{ name: 'x', type: 'f32', default: 2, byteOffset: 0 }, { name: 'y', type: 'f32', default: 3, byteOffset: 4 }],
    slots: [{ name: 'p', type: 'progress', fieldName: 'x' }, { name: 'v', type: 'visibility' }],
  });
  const store = new InstanceStore(registry);

  const a = store.mountInstance('stab.one', { a: 10 });
  store.unmountInstance(a);
  const b = store.mountInstance('stab.two', { x: 20 });
  assert.equal(b.slotIndex, a.slotIndex, 'storage recycles across templates too');
  assert.notEqual(b.slotId, a.slotId);
  assert.equal(b.templateId, 'stab.two');

  // Stale A is rejected on the slotId check before its templateId matters,
  // and writing through A must not corrupt B.
  assertStale(() => store.readField(a, 'a'));
  assertStale(() => store.writeField(a, 'a', 999));
  assertStale(() => store.getInstanceView(a));
  assert.equal(store.readField(b, 'x'), 20);
  assert.equal(store.readField(b, 'y'), 3);

  store.unmountInstance(b);
  assert.equal(store.mountedCount, 0);
  assertFreeListClean(store);
});

test('hand-forged stale handles cannot alias the recycled record', () => {
  const { store } = makeStore();
  const live = store.mountInstance('stab.basic');
  store.writeField(live, 'a', 5.5);
  store.unmountInstance(live);
  const reborn = store.mountInstance('stab.basic', { a: 6.5 });

  // Forging A's exact slotIndex/slotId shape does not alias the live record:
  // the slotId mismatch (and, for the right id, the exact id) is the gate.
  const forgedWrongId = { store, slotIndex: live.slotIndex, slotId: live.slotId, templateId: 'stab.basic' };
  assertStale(() => store.readField(forgedWrongId, 'a'));
  assertStale(() => store.writeField(forgedWrongId, 'a', -1));
  assert.equal(store.readField(reborn, 'a'), 6.5);

  // The precise live id resolves (sanity: forgeries above failed on id,
  // not on some unrelated gate), but the same id under a wrong slotIndex
  // or wrong templateId still fails.
  assert.equal(store.readField(reborn, 'a'), 6.5);
  assertStale(() => store.readField({ store, slotIndex: reborn.slotIndex + 7, slotId: reborn.slotId, templateId: 'stab.basic' }, 'a'));
  assertStale(() => store.readField({ store, slotIndex: reborn.slotIndex, slotId: reborn.slotId, templateId: 'stab.other' }, 'a'));
  assert.equal(store.readField(reborn, 'a'), 6.5);
});

test('failed initialSlotValues mounts burn an id but never leak a live slot or a reusable alias', () => {
  const { store } = makeStore();
  const keep = store.mountInstance('stab.basic', { a: 42 });
  assert.equal(keep.slotId, 1);
  // Warm one spare record so every failed mount below reuses freed
  // storage instead of appending a fresh record on its first attempt.
  const spare = store.mountInstance('stab.basic');
  store.unmountInstance(spare);

  // Each failed mount burns exactly one slotId (ids are never reused) and
  // releases its slot exactly once, so the next successful mount reuses
  // the freed storage with a strictly larger id.
  const failures = [
    () => store.mountInstance('stab.basic', { nope: 1 }),
    () => store.mountInstance('stab.basic', { a: NaN }),
    () => store.mountInstance('stab.basic', { c: -1 }),
    () => store.mountInstance('stab.basic', ['not', 'plain']),
  ];
  for (const fail of failures) {
    const beforeId = store._nextSlotId;
    const beforeRecords = store._records.length;
    const beforeFree = store._freeList.length;
    capture(fail);
    assert.equal(store._nextSlotId, beforeId + 1, 'failed mount burns exactly one id');
    assert.equal(store._records.length, beforeRecords, 'failed mount must not grow the records array');
    assert.equal(store._freeList.length, beforeFree, 'failed mount releases its slot exactly once');
    assert.equal(store.mountedCount, 1, 'failed mount must not leak a live slot');
    assertFreeListClean(store);
    assert.equal(store.readField(keep, 'a'), 42, 'surviving instance untouched by failed mounts');
  }

  // The next good mount gets a fresh, never-before-issued id and default
  // (not partially-written) values: aborted mounts wrote nothing visible.
  const next = store.mountInstance('stab.basic');
  assert.ok(next.slotId > keep.slotId + failures.length);
  assert.equal(store.readField(next, 'a'), 1.5);
  assert.equal(store.mountedCount, 2);
  assertFreeListClean(store);
});

test('bulk create/remove cycles never reuse an id and leave the map clean', () => {
  const { store } = makeStore();
  const seenIds = new Set();
  const allHandles = [];

  for (let round = 0; round < 4; round += 1) {
    const handles = [];
    for (let i = 0; i < 25; i += 1) {
      const h = store.mountInstance('stab.basic', { a: round * 100 + i });
      assert.ok(!seenIds.has(h.slotId), `slotId ${h.slotId} must never be reissued (round ${round}, i ${i})`);
      seenIds.add(h.slotId);
      handles.push(h);
      allHandles.push(h);
    }
    assert.equal(store.mountedCount, 25);
    // Write through every live handle, then remove them all.
    for (let i = 0; i < handles.length; i += 1) {
      store.writeField(handles[i], 'c', 1000 + i);
    }
    for (const h of handles) store.unmountInstance(h);
    assert.equal(store.mountedCount, 0);
    assertFreeListClean(store);
    // Every handle issued in earlier rounds is still stale after the
    // records have been recycled repeatedly.
    for (const h of allHandles) {
      assertStale(() => store.readField(h, 'a'));
    }
  }

  // After 100 create/remove pairs the records array has saturated at the
  // high-water mark (25) - no growth, no leak - and one more mount reuses
  // storage with the next id without growing it further.
  assert.equal(store._records.length, 25);
  assert.equal(seenIds.size, 100);
  const extra = store.mountInstance('stab.basic');
  assert.equal(store._records.length, 25);
  assert.ok(!seenIds.has(extra.slotId));
  assert.equal(extra.slotId, 101);
  assertFreeListClean(store);
  store.unmountInstance(extra);
  assert.equal(store.mountedCount, 0);
  assertFreeListClean(store);
});

test('hostile template throwing mid-allocation releases the slot exactly once and burns no id', () => {
  const registry = createTemplateRegistry();
  const real = registry.register({
    templateId: 'stab.hostile',
    componentShapeKey: 'shape:hostile',
    skeletonElementCount: 0,
    fields: [{ name: 'a', type: 'f32', default: 1.5, byteOffset: 0 }],
    slots: [{ name: 'p', type: 'progress', fieldName: 'a' }, { name: 'v', type: 'visibility' }],
  });
  const store = new InstanceStore(registry);

  const regionsThrower = Object.create(real);
  Object.defineProperty(regionsThrower, 'regions', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('HOSTILE-REGIONS'); },
  });
  const defaultsThrower = Object.create(real);
  Object.defineProperty(defaultsThrower, 'defaults', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('HOSTILE-DEFAULTS'); },
  });
  const hostileRegistry = {
    get(templateId) {
      if (templateId === 'evil.regions') return regionsThrower;
      if (templateId === 'evil.defaults') return defaultsThrower;
      return registry.get(templateId);
    },
  };
  const hostileStore = new InstanceStore(hostileRegistry);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    for (const evilId of ['evil.regions', 'evil.defaults']) {
      const beforeId = hostileStore._nextSlotId;
      const err = capture(() => hostileStore.mountInstance(evilId));
      assert.match(err.message, /HOSTILE-/, 'the template host error propagates untouched');
      assert.equal(hostileStore.mountedCount, 0, 'hostile mount must not leak a live slot');
      assert.equal(hostileStore._nextSlotId, beforeId, 'hostile mount before id assignment burns no id');
      assertFreeListClean(hostileStore);
    }
  }
  // Six failed attempts recycled the same single record every time.
  assert.equal(hostileStore._records.length, 1);
  assert.equal(hostileStore._freeList.length, 1);

  // The store is still fully usable: the first good mount takes the
  // recycled slot with slotId 1 (no id was burned by hostile attempts,
  // and no handle was ever issued for them, so nothing can alias id 1
  // except this live mount).
  const good = hostileStore.mountInstance('stab.hostile', { a: 8.5 });
  assert.equal(good.slotId, 1);
  assert.equal(good.slotIndex, 0);
  assert.equal(hostileStore.readField(good, 'a'), 8.5);
  store.writeField(store.mountInstance('stab.hostile'), 'a', 3.5);
  assert.equal(store.mountedCount, 1);
});

test('templateId flip-flop cannot split the record id from the handle id', () => {
  const registry = createTemplateRegistry();
  const real = registry.register({
    templateId: 'stab.flip',
    componentShapeKey: 'shape:flip',
    skeletonElementCount: 0,
    fields: [{ name: 'a', type: 'f32', default: 1.5, byteOffset: 0 }],
    slots: [{ name: 'p', type: 'progress', fieldName: 'a' }, { name: 'v', type: 'visibility' }],
  });
  let reads = 0;
  const flip = Object.create(real);
  Object.defineProperty(flip, 'templateId', {
    enumerable: true,
    configurable: true,
    get() {
      reads += 1;
      return reads === 1 ? 'stab.flip' : 'stab.other';
    },
  });
  const store = new InstanceStore({ get: (id) => (id === 'evil.flip' ? flip : registry.get(id)) });

  const h = store.mountInstance('evil.flip');
  assert.equal(h.templateId, 'stab.flip', 'handle binds the single snapshotted id');
  assert.equal(reads, 1, 'templateId must be snapshotted exactly once per mount');
  assert.equal(store.readField(h, 'a'), 1.5);
  assert.equal(store.getTemplate(h), flip, 'live record still carries the resolved template object');

  // The flipped value must not resolve against this handle.
  assertStale(() => store.readField({ store, slotIndex: h.slotIndex, slotId: h.slotId, templateId: 'stab.other' }, 'a'));

  // A template whose id read throws at snapshot time fails closed: slot
  // released exactly once, no id burned, no live record leaked.
  const throwing = Object.create(real);
  Object.defineProperty(throwing, 'templateId', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('HOSTILE-TID'); },
  });
  const store2 = new InstanceStore({ get: () => throwing });
  const err = capture(() => store2.mountInstance('evil.tid'));
  assert.ok(err instanceof TypeError, `snapshot failure must be contract TypeError, got ${err && err.constructor.name}`);
  assert.equal(err.message, 'mountInstance: template resolution failed');
  assert.equal(store2.mountedCount, 0);
  assert.equal(store2._nextSlotId, 1);
  assertFreeListClean(store2);
});

test('double unmount and remove-then-recreate churn keep exactly one live alias per slot', () => {
  const { store } = makeStore();
  const a = store.mountInstance('stab.basic');
  store.writeField(a, 'a', 7);
  assert.equal(store.getDirty(a).flags, DIRTY_FIELD);

  store.unmountInstance(a);
  // A second unmount of the same handle is stale, not a silent no-op, and
  // must not push the slot onto the free list a second time.
  assertStale(() => store.unmountInstance(a));
  assert.equal(store._freeList.filter((i) => i === a.slotIndex).length, 1);
  assertFreeListClean(store);

  // Recreate, dirty it, remove it: dirty state from A's life must not
  // survive into the recycled record, and A's stale handle cannot see it.
  const b = store.mountInstance('stab.basic');
  assert.equal(b.slotIndex, a.slotIndex);
  assert.deepEqual(store.getDirty(b).dirtyRanges, []);
  store.writeField(b, 'a', 8);
  assert.equal(store.getDirty(b).flags, DIRTY_FIELD);
  assertStale(() => store.takeDirty(a));
  assert.equal(store.getDirty(b).flags, DIRTY_FIELD, 'stale takeDirty must not clear the live record');
  store.unmountInstance(b);
  assert.equal(store.mountedCount, 0);
  assertFreeListClean(store);
});

test('interleaved live instances keep independent ids and records across churn', () => {
  const { store } = makeStore();
  const kept = store.mountInstance('stab.basic', { a: 100 });
  const ephemeral = store.mountInstance('stab.basic', { a: 200 });
  store.unmountInstance(ephemeral);

  const replacement = store.mountInstance('stab.basic', { a: 300 });
  assert.equal(replacement.slotIndex, ephemeral.slotIndex);
  assert.notEqual(replacement.slotIndex, kept.slotIndex);
  assert.equal(store.mountedCount, 2);

  // The long-lived instance is untouched by the churn around it, and the
  // removed ephemeral handle stays stale while both siblings are live.
  assert.equal(store.readField(kept, 'a'), 100);
  assert.equal(store.readField(replacement, 'a'), 300);
  assertStale(() => store.writeField(ephemeral, 'a', -1));
  assert.equal(store.readField(kept, 'a'), 100);
  assert.equal(store.readField(replacement, 'a'), 300);

  store.unmountInstance(kept);
  store.unmountInstance(replacement);
  assert.equal(store.mountedCount, 0);
  assertFreeListClean(store);
});
