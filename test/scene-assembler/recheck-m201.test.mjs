import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSceneBuilder,
  createNumericClipInterner,
  packRadiiFlat,
  VEC_OFFSETS,
} from '../../src/scene-assembler/scene-builder.mjs';
import { createUploadTracker } from '../../src/scene-assembler/dirty-upload.mjs';

test('M201 recheck: failed grow re-registration leaks no pool slots', () => {
  const b = createSceneBuilder();
  b.registerTemplateDrawItems('t', [{ localRect: [0, 0, 10, 10], programFamily: 'vec-a' }]);
  b.addComponent({ componentId: 'c', templateId: 't' });
  b.commitFrame([0, 0, 800, 600]);
  assert.throws(() => b.registerTemplateDrawItems('t', [
    { localRect: [0, 0, 10, 10], programFamily: 'vec-a' },
    { localRect: [20, 0, 10, 10], programFamily: 'vec-a', color: 'bogus-color' },
  ]), RangeError);
  assert.equal(b.getComponentInfo('c').instanceSlots.length, 1, 'old template still live after rollback');
  b.registerTemplateDrawItems('u', [{ localRect: [0, 0, 10, 10], programFamily: 'vec-a' }]);
  b.addComponent({ componentId: 'c2', templateId: 'u' });
  const f = b.commitFrame([0, 0, 800, 600]);
  const c2Slot = f.items.find((it) => it.id === 'c2::t0').slotId;
  assert.equal(c2Slot, 1, 'rolled-back allocation must be reused, not leaked');
  assert.equal(f.stats.totalSlotCount, 2);
});

test('M201 recheck: rect binding without defaultValue assembles and keeps static rect', () => {
  const b = createSceneBuilder();
  b.registerTemplateDrawItems('t', [{
    localRect: [0, 0, 10, 10],
    programFamily: 'vec-a',
    fieldBindings: [{ slotName: 'r', kind: 'rect', fieldByteOffset: 0 }],
  }]);
  b.addComponent({ componentId: 'c', templateId: 't' });
  const f = b.commitFrame([0, 0, 800, 600]);
  assert.equal(f.items.length, 1);
  const poolF32 = new Float32Array(b.poolBytes.buffer, b.poolBytes.byteOffset, 4);
  assert.deepEqual([...poolF32], [0, 0, 10, 10], 'unset rect binding leaves the static local rect in the pool');
  b.updateSlot('c', 'r', [5, 5, 20, 20]);
  const poolF32b = new Float32Array(b.poolBytes.buffer, b.poolBytes.byteOffset, 4);
  assert.deepEqual([...poolF32b], [5, 5, 25, 25], 'explicit rect value still writes edges');
});

test('M201 recheck: clearing a progress slot restores full track in plan and pool',
  () => {
    const b = createSceneBuilder();
    b.registerTemplateDrawItems('t', [{
      localRect: [0, 0, 100, 10],
      programFamily: 'vec-a',
      fieldBindings: [{ slotName: 'p', kind: 'progressWidth', fieldByteOffset: VEC_OFFSETS.RECT + 8, trackWidth: 100 }],
    }]);
    b.addComponent({ componentId: 'c', templateId: 't', slots: { p: 0.5 } });
    b.commitFrame([0, 0, 800, 600]);
    b.consumeUploads();
    const cleared = b.updateSlot('c', 'p', undefined);
    assert.equal(cleared.changed, true);
    const f = b.commitFrame([0, 0, 800, 600]);
    assert.deepEqual([...f.items[0].rect], [0, 0, 100, 10], 'plan rect returns to full track width');
    const poolX1 = new Float32Array(b.poolBytes.buffer, b.poolBytes.byteOffset, 4)[2];
    assert.equal(poolX1, 100, 'pool x1 returns to full track width');
    assert.deepEqual([...b.uploadTracker.getDirtyRangesBySlot().entries()]
      .map(([slot, ranges]) => [slot, ranges]), [[0, [[8, 12]]]], 'only the x1 field is dirty');
  });

test('M201 recheck r2: mismatched trackWidth keeps unset and cleared progress on the static local rect',
  () => {
    const b = createSceneBuilder();
    b.registerTemplateDrawItems('t', [{
      localRect: [0, 0, 100, 10],
      programFamily: 'vec-a',
      fieldBindings: [{
        slotName: 'p',
        kind: 'progressWidth',
        fieldByteOffset: VEC_OFFSETS.RECT + 8,
        trackWidth: 50,
      }],
    }]);
    b.addComponent({ componentId: 'unset', templateId: 't' });
    b.addComponent({ componentId: 'nullAtAssembly', templateId: 't', slots: { p: null } });
    b.addComponent({ componentId: 'set', templateId: 't', slots: { p: 0.5 } });
    const slotSpanF32 = b._poolSpan() / 4;
    const poolX1 = (slot) => new Float32Array(
      b.poolBytes.buffer,
      b.poolBytes.byteOffset,
      b.poolBytes.length / 4,
    )[slot * slotSpanF32 + 2];
    let f = b.commitFrame([0, 0, 800, 600]);
    const byId = (frame, id) => frame.items.find((it) => it.componentId === id);
    assert.deepEqual([...byId(f, 'unset').rect], [0, 0, 100, 10],
      'unset progress plan stays on the local rect width, not trackWidth');
    assert.equal(poolX1(0), 100, 'unset progress pool x1 matches plan width');
    assert.deepEqual([...byId(f, 'nullAtAssembly').rect], [0, 0, 100, 10],
      'null at assembly falls back to the local rect width');
    assert.equal(poolX1(1), 100, 'null at assembly pool x1 matches plan width');
    assert.deepEqual([...byId(f, 'set').rect], [0, 0, 25, 10], 'explicit progress scales trackWidth');
    assert.equal(poolX1(2), 25, 'explicit progress pool x1 scales trackWidth');

    b.consumeUploads();
    assert.equal(b.updateSlot('set', 'p', undefined).changed, true);
    f = b.commitFrame([0, 0, 800, 600]);
    assert.deepEqual([...byId(f, 'set').rect], [0, 0, 100, 10],
      'clearing with undefined returns the plan to the local rect width');
    assert.equal(poolX1(2), 100, 'cleared progress pool x1 matches plan width');
    assert.deepEqual([...b.uploadTracker.getDirtyRangesBySlot().entries()]
      .map(([slot, ranges]) => [slot, ranges]), [[2, [[8, 12]]]],
    'clear dirties only the x1 field of the cleared slot');
    assert.equal(byId(f, 'set').progress, undefined, 'cleared slot reports no progress override');

    b.consumeUploads();
    assert.equal(b.updateSlot('set', 'p', 0.5).changed, true);
    b.consumeUploads();
    assert.equal(b.updateSlot('set', 'p', null).changed, true);
    f = b.commitFrame([0, 0, 800, 600]);
    assert.deepEqual([...byId(f, 'set').rect], [0, 0, 100, 10],
      'clearing with null returns the plan to the local rect width');
    assert.equal(poolX1(2), 100, 'null clear pool x1 matches plan width');
    assert.deepEqual([...b.uploadTracker.getDirtyRangesBySlot().entries()]
      .map(([slot, ranges]) => [slot, ranges]), [[2, [[8, 12]]]],
    'null clear dirties only the x1 field of the cleared slot');
  });

test('M201 recheck r2: clearing a progress slot with defaultValue restores the default width',
  () => {
    const b = createSceneBuilder();
    b.registerTemplateDrawItems('t', [{
      localRect: [0, 0, 100, 10],
      programFamily: 'vec-a',
      fieldBindings: [{
        slotName: 'p',
        kind: 'progressWidth',
        fieldByteOffset: VEC_OFFSETS.RECT + 8,
        trackWidth: 80,
        defaultValue: 0.25,
      }],
    }]);
    b.addComponent({ componentId: 'c', templateId: 't' });
    const poolX1 = () => new Float32Array(
      b.poolBytes.buffer,
      b.poolBytes.byteOffset,
      b.poolBytes.length / 4,
    )[2];
    let f = b.commitFrame([0, 0, 800, 600]);
    assert.deepEqual([...f.items[0].rect], [0, 0, 20, 10], 'unset progress uses defaultValue');
    assert.equal(poolX1(), 20, 'unset pool x1 matches defaultValue width');
    assert.equal(f.items[0].progress, 0.25);

    b.consumeUploads();
    assert.equal(b.updateSlot('c', 'p', 0.5).changed, true);
    f = b.commitFrame([0, 0, 800, 600]);
    assert.deepEqual([...f.items[0].rect], [0, 0, 40, 10]);
    assert.equal(poolX1(), 40);

    b.consumeUploads();
    assert.equal(b.updateSlot('c', 'p', null).changed, true);
    f = b.commitFrame([0, 0, 800, 600]);
    assert.deepEqual([...f.items[0].rect], [0, 0, 20, 10],
      'cleared progress returns to the defaultValue width, not the full track');
    assert.equal(poolX1(), 20, 'cleared pool x1 matches defaultValue width');
    assert.equal(f.items[0].progress, 0.25);
    assert.deepEqual([...b.uploadTracker.getDirtyRangesBySlot().entries()]
      .map(([slot, ranges]) => [slot, ranges]), [[0, [[8, 12]]]],
    'default restore dirties only the x1 field');
  });

test('M201 recheck: renderGroupChain patch rejects non-array values atomically', () => {
  const b = createSceneBuilder();
  b.registerTemplateDrawItems('t', [{ localRect: [0, 0, 10, 10], programFamily: 'vec-a' }]);
  b.addComponent({ componentId: 'c', templateId: 't', originX: 7, originY: 8 });
  assert.throws(() => b.updateComponent('c', { renderGroupChain: 'abc' }), TypeError);
  assert.throws(() => b.updateComponent('c', { renderGroupChain: 7 }), TypeError);
  assert.equal(b.getComponentInfo('c').originX, 7, 'rejected patch leaves the component untouched');
  b.updateComponent('c', { renderGroupChain: [{ kind: 'opacity', key: 1 }] });
  const f = b.commitFrame([0, 0, 800, 600]);
  assert.deepEqual(f.items[0].renderGroupChain, [{ kind: 'opacity', key: 1 }]);
});

test('M201 recheck: extreme coordinates that overflow to Infinity are rejected', () => {
  const b = createSceneBuilder();
  assert.throws(() => b.registerTemplateDrawItems('bad', [
    { localRect: [1e308, 0, 1e308, 10], programFamily: 'vec-a' },
  ]), RangeError);
  const interner = createNumericClipInterner();
  assert.throws(() => interner.internClipSet([{ rect: [1e308, 0, 1e308, 10] }]), RangeError);
  assert.throws(() => interner.internClipSet([{ rect: { x: 1e308, y: 0, width: 1e308, height: 10 } }]), RangeError);
});

test('M201 recheck: markOriginDirty rejects unknown slots; batch marks are atomic', () => {
  const b = createSceneBuilder();
  b.registerTemplateDrawItems('t', [{ localRect: [0, 0, 10, 10], programFamily: 'vec-a' }]);
  b.addComponent({ componentId: 'c', templateId: 't' });
  b.commitFrame([0, 0, 800, 600]);
  b.consumeUploads();
  assert.throws(() => b.markOriginDirty(999), RangeError);
  assert.equal(b.uploadTracker.hasDirty, false, 'rejected mark leaves no dirty state');
  assert.throws(() => b.markOriginDirty('nope'), RangeError);
  b.markOriginDirty(0);
  assert.deepEqual([...b.uploadTracker.getDirtyRangesBySlot().keys()], [0], 'known raw slot still marks');

  const tracker = createUploadTracker(208);
  assert.throws(() => tracker.markOriginDirty([0, -1, 2]), RangeError);
  assert.deepEqual([...tracker.getDirtyRangesBySlot().keys()], [], 'invalid batch entry marks nothing');
  tracker.markOriginDirty([0, 2]);
  assert.deepEqual([...tracker.getDirtyRangesBySlot().keys()], [0, 2]);
});

test('M201 recheck: packRadiiFlat clamps negative radii to zero like clip canonicalization', () => {
  assert.deepEqual(packRadiiFlat(-5), [0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(packRadiiFlat([4, -2]), [4, 0, 4, 0, 4, 0, 4, 0]);
  assert.deepEqual(packRadiiFlat([-1, 2, 3, 4]), [0, 0, 2, 2, 3, 3, 4, 4]);
  const interner = createNumericClipInterner();
  const idNeg = interner.internClipSet([{ rect: [0, 0, 10, 10], radii: -5 }]);
  const idZero = interner.internClipSet([{ rect: [0, 0, 10, 10], radii: 0 }]);
  assert.equal(idNeg, idZero, 'clip and pack radii agree on negative clamping');
});
