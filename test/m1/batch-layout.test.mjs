import test from 'node:test';
import assert from 'node:assert/strict';

import {
  V_STRIDE,
  V_FLOATS,
  V_OFFSETS,
  V_ATTRS,
  MAX_VEC4_ATTRIBUTES,
  TOTAL_DECLARED_ATTRIBUTES,
  PRIM_MODE,
  normalizeRadii,
  flattenRadii,
  snapFillRect,
  computeRingGeometry,
  primParam,
  packFillInstance,
  packRingInstance,
  packGradientInstance,
  makeBatchKey,
  batchKeyEquals,
  buildRuns,
  runsOnly,
  mergeDirtyRanges,
} from '../../prototypes/batch/instance-layout.mjs';
import { ClipInterner, normalizeClipShape, CLIP_FLAGS } from '../../prototypes/batch/clip-intern.mjs';
import { InstancePool } from '../../prototypes/batch/instance-pool.mjs';
import {
  buildSceneModel,
  buildSlotInstance,
  computeOrderSlots,
  BASE_STATE,
  UPDATED_STATE,
} from '../../prototypes/batch/scene-spec.mjs';

const f32 = (value) => new Float32Array([value])[0];
const vecAt = (instance, byteOffset) => {
  const base = byteOffset / 4;
  return [instance[base], instance[base + 1], instance[base + 2], instance[base + 3]];
};

test('VecInstance layout matches 02 §5.1: 208 B stride, 13 vec4 attrs + a_pos (14 total)', () => {
  assert.equal(V_STRIDE, 208);
  assert.equal(V_FLOATS, 52);
  assert.equal(MAX_VEC4_ATTRIBUTES, 13);
  assert.equal(TOTAL_DECLARED_ATTRIBUTES, 14);
  assert.equal(V_ATTRS.length, 13);
  const expectedOffsets = [0, 16, 32, 48, 64, 80, 96, 112, 128, 144, 160, 176, 192];
  assert.deepEqual(V_ATTRS.map((a) => a.offset), expectedOffsets);
  assert.deepEqual(V_ATTRS.map((a) => a.location), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
  assert.equal(new Set(V_ATTRS.map((a) => a.name)).size, 13);
  assert.deepEqual(
    Object.values(V_OFFSETS),
    expectedOffsets,
  );
  assert.equal(V_ATTRS[V_ATTRS.length - 1].offset + 16, V_STRIDE);
});

test('primParam encodes primMode + subFlags*256 and rejects out-of-range values', () => {
  assert.equal(primParam(PRIM_MODE.FILL, 0), 0);
  assert.equal(primParam(PRIM_MODE.RING, 0), 1);
  assert.equal(primParam(PRIM_MODE.GRADIENT, 0), 2);
  assert.equal(primParam(PRIM_MODE.DASH_RING, 0), 3);
  assert.equal(primParam(2, 1), 258);
  assert.equal(primParam(15, 255), 15 + 255 * 256);
  assert.throws(() => primParam(16, 0), RangeError);
  assert.throws(() => primParam(0, 256), RangeError);
  assert.throws(() => primParam(1.5, 0), RangeError);
});

test('normalizeRadii / flattenRadii accept scalar, corner list and flat 8 values', () => {
  assert.deepEqual(normalizeRadii(7), [[7, 7], [7, 7], [7, 7], [7, 7]]);
  assert.deepEqual(
    normalizeRadii([[1, 2], [3, 4], [5, 6], [7, 8]]),
    [[1, 2], [3, 4], [5, 6], [7, 8]],
  );
  assert.deepEqual(normalizeRadii([1, 2, 3, 4, 5, 6, 7, 8]), [[1, 2], [3, 4], [5, 6], [7, 8]]);
  assert.deepEqual(flattenRadii([[1, 2], [3, 4], [5, 6], [7, 8]]), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.throws(() => normalizeRadii('x'), TypeError);
});

test('snapFillRect mirrors baseline fill() snapping incl. true-circle ceil + diameter pull-back', () => {
  // Integer axis-aligned rect: exact integer box, size = box size.
  assert.deepEqual(snapFillRect([16, 150, 108, 148], 14), {
    box: [16, 150, 124, 298],
    size: [108, 148],
    isCircle: false,
  });
  // Fractional rect: round(left/top), round(right/bottom) for non-circles.
  assert.deepEqual(snapFillRect([10.4, 20.6, 30.2, 40.3], 0), {
    box: [10, 21, 41, 61],
    size: [31, 40],
    isCircle: false,
  });
  // Non-axis-aligned rect is not snapped at all (frame()).
  assert.deepEqual(snapFillRect([10.4, 20.6, 30.2, 40.3], 12, false), {
    box: [10.4, 20.6, 10.4 + 30.2, 20.6 + 40.3],
    size: [30.2, 40.3],
    isCircle: false,
  });
  // True circle (radius >= min(w,h)/2 - 0.01): round+ceil then diameter pull-back.
  const circle = snapFillRect([10.2, 20.7, 24, 24], 12);
  assert.equal(circle.isCircle, true);
  assert.deepEqual(circle.size, [24, 24]);
  assert.equal(circle.box[2] - circle.box[0], 24);
  assert.equal(circle.box[3] - circle.box[1], 24);
  assert.deepEqual(circle.box, [10, 21, 34, 45]);
  // A fractional circle whose rounded+ceiled box already matches the diameter keeps it.
  const exact = snapFillRect([28, 329, 12, 12], 6);
  assert.equal(exact.isCircle, true);
  assert.deepEqual(exact.box, [28, 329, 40, 341]);
  assert.deepEqual(exact.size, [12, 12]);
});

test('computeRingGeometry derives per-side hole radii, hole size and hole offset', () => {
  const ring = computeRingGeometry([16, 16, 358, 112], 18, 2);
  assert.deepEqual(ring.insets, [2, 2, 2, 2]);
  assert.deepEqual(ring.holeRadii, [[16, 16], [16, 16], [16, 16], [16, 16]]);
  assert.deepEqual(ring.holeOffset, [0, 0]);
  assert.deepEqual(ring.holeSize, [354, 108]);

  const asymmetric = computeRingGeometry([0, 0, 100, 80], [[12, 10], [12, 10], [12, 10], [12, 10]], { left: 1, top: 2, right: 3, bottom: 4 });
  assert.deepEqual(asymmetric.insets, [1, 2, 3, 4]);
  assert.deepEqual(asymmetric.holeRadii, [[11, 8], [9, 8], [9, 6], [11, 6]]);
  assert.deepEqual(asymmetric.holeOffset, [-1, -1]);
  assert.deepEqual(asymmetric.holeSize, [96, 74]);

  const clamped = computeRingGeometry([0, 0, 20, 20], 3, 10);
  assert.deepEqual(clamped.holeRadii, [[0, 0], [0, 0], [0, 0], [0, 0]]);
  assert.deepEqual(clamped.holeSize, [0, 0]);
});

test('packFillInstance writes snapped rect, identity matrix, primMode 0 and color at 02 §5.1 offsets', () => {
  const color = [0.1, 0.2, 0.3, 0.9];
  const instance = packFillInstance({ rect: [16.4, 20.6, 30.2, 40.3], radii: 5, color, opacity: 0.75, covPow: 4 });
  assert.equal(instance.length, V_FLOATS);
  assert.equal(instance instanceof Float32Array, true);
  assert.deepEqual(vecAt(instance, V_OFFSETS.RECT), [16, 21, 47, 61]);
  assert.deepEqual(vecAt(instance, V_OFFSETS.MAT_LINEAR), [1, 0, 0, 1]);
  assert.deepEqual(vecAt(instance, V_OFFSETS.MAT_T_OPACITY_PRIM), [0, 0, 0.75, 0]);
  assert.deepEqual(vecAt(instance, V_OFFSETS.COLOR), color.map(f32));
  assert.deepEqual(vecAt(instance, V_OFFSETS.R01), [5, 5, 5, 5]);
  assert.deepEqual(vecAt(instance, V_OFFSETS.R23), [5, 5, 5, 5]);
  assert.deepEqual(vecAt(instance, V_OFFSETS.HOLE_COV_PARAM), [0, 0, 4, 0]);
  assert.deepEqual(vecAt(instance, V_OFFSETS.AUX0), [0, 0, 0, 0]);
  assert.deepEqual(vecAt(instance, V_OFFSETS.AUX2), [0, 0, 0, 0]);
});

test('packRingInstance keeps un-snapped frame rect and precomputes hole radii/offset + primMode 1', () => {
  const instance = packRingInstance({
    rect: [16.4, 20.6, 30.2, 40.3],
    radii: 6,
    color: [1, 0.5, 0.25, 1],
    insets: { left: 1, top: 2, right: 3, bottom: 4 },
  });
  assert.equal(instance.length, V_FLOATS);
  assert.deepEqual(vecAt(instance, V_OFFSETS.RECT), [16.4, 20.6, 46.6, 60.9].map(f32));
  assert.deepEqual(vecAt(instance, V_OFFSETS.MAT_T_OPACITY_PRIM), [0, 0, 1, 1]);
  assert.deepEqual(vecAt(instance, V_OFFSETS.COLOR), [1, 0.5, 0.25, 1]);
  assert.deepEqual(vecAt(instance, V_OFFSETS.INSETS), [1, 2, 3, 4]);
  assert.deepEqual(vecAt(instance, V_OFFSETS.HR01), [5, 4, 3, 4]);
  assert.deepEqual(vecAt(instance, V_OFFSETS.HR23), [3, 2, 5, 2]);
  assert.deepEqual(vecAt(instance, V_OFFSETS.HOLE_COV_PARAM), [-1, -1, 1, 0]);
});

test('packGradientInstance stores paramRow at V_HOLE_COV_PARAM.w and primMode 2', () => {
  const instance = packGradientInstance({ rect: [10, 20, 30, 40], radii: 8, paramRow: 3, opacity: 0.5 });
  assert.deepEqual(vecAt(instance, V_OFFSETS.RECT), [10, 20, 40, 60]);
  assert.deepEqual(vecAt(instance, V_OFFSETS.MAT_T_OPACITY_PRIM), [0, 0, 0.5, 2]);
  assert.deepEqual(vecAt(instance, V_OFFSETS.HOLE_COV_PARAM), [0, 0, 1, 3]);
  assert.deepEqual(vecAt(instance, V_OFFSETS.R01), [8, 8, 8, 8]);
  assert.throws(() => packGradientInstance({ rect: [0, 0, 1, 1], paramRow: -1 }), RangeError);
  assert.throws(() => packGradientInstance({ rect: [0, 0, 1, 1], paramRow: 1.5 }), RangeError);
});

test('makeBatchKey packs the 03 §2.3 integer triple without strings', () => {
  assert.deepEqual(makeBatchKey(), { w0: 0, w1: 0, w2: 0 });
  const key = makeBatchKey({
    programKind: 1,
    samplerMode: 2,
    targetId: 5,
    blendState: 1,
    scissorId: 0xab,
    fragVariant: 3,
    clipSetId: 0x12345678,
    texBinding: 0x1234,
    auxTexId: 0x56,
  });
  const expectedW0 = (1 | (2 << 3) | (5 << 6) | (1 << 12) | (0xab << 14) | (3 << 22)) >>> 0;
  assert.equal(key.w0, expectedW0);
  assert.equal(key.w1, 0x12345678);
  assert.equal(key.w2, (0x1234 | (0x56 << 16)) >>> 0);
  assert.equal(Object.isFrozen(key), true);
  assert.equal(batchKeyEquals(key, { ...key }), true);
  assert.equal(batchKeyEquals(key, { ...key, w1: 0x12345679 }), false);
  assert.equal(batchKeyEquals(makeBatchKey({ clipSetId: 1 }), makeBatchKey({ clipSetId: 2 })), false);
  assert.throws(() => makeBatchKey({ programKind: 8 }), RangeError);
  assert.throws(() => makeBatchKey({ clipSetId: -1 }), RangeError);
  assert.throws(() => makeBatchKey({ texBinding: 0x10000 }), RangeError);
});

test('buildRuns merges only adjacent equal batchKey triples; A A B A yields 3 runs', () => {
  const keys = {
    0: makeBatchKey({ clipSetId: 0 }),
    1: makeBatchKey({ clipSetId: 0 }),
    2: makeBatchKey({ clipSetId: 1 }),
    3: makeBatchKey({ clipSetId: 0 }),
  };
  const segments = buildRuns([0, 1, 2, 3], (slot) => keys[slot]);
  const runs = runsOnly(segments);
  assert.equal(runs.length, 3);
  assert.deepEqual(runs.map((run) => run.count), [2, 1, 1]);
  assert.deepEqual(runs.map((run) => run.firstInstance), [0, 2, 3]);
  assert.deepEqual(runs.map((run) => run.clipSetId), [0, 1, 0]);
  assert.deepEqual(runs.map((run) => run.slots), [[0, 1], [2], [3]]);
  assert.equal(segments.length, 3);

  // Same clipSetId but different programKind/targetId must split (full triple compared).
  const keyOfSlot = (slot) => slot;
  const mixed = buildRuns(
    [makeBatchKey({ clipSetId: 1 }), makeBatchKey({ clipSetId: 1, programKind: 1 }), makeBatchKey({ clipSetId: 1 })],
    keyOfSlot,
  );
  assert.equal(mixed.length, 3);
});

test('buildRuns never merges across barriers and keeps packed instance indices contiguous', () => {
  const keyA = makeBatchKey({ clipSetId: 1 });
  const keyB = makeBatchKey({ clipSetId: 2 });
  const order = [
    10,
    11,
    { barrier: true, kind: 'pass-island' },
    12,
    { barrier: true, kind: 'backdrop' },
    13,
    14,
  ];
  const segments = buildRuns(order, (slot) => (slot < 13 ? keyA : keyB));
  assert.deepEqual(segments.map((s) => s.type), ['run', 'barrier', 'run', 'barrier', 'run']);
  const runs = runsOnly(segments);
  assert.deepEqual(runs.map((run) => run.count), [2, 1, 2]);
  assert.deepEqual(runs.map((run) => run.firstInstance), [0, 2, 3]);
  const barriers = segments.filter((s) => s.type === 'barrier');
  assert.deepEqual(barriers.map((b) => b.kind), ['pass-island', 'backdrop']);
  assert.deepEqual(barriers.map((b) => b.packedIndex), [2, 3]);

  const empty = buildRuns([], () => keyA);
  assert.deepEqual(empty, []);
});

test('mergeDirtyRanges merges overlapping/adjacent ranges, sorts input and rejects malformed ranges', () => {
  assert.deepEqual(mergeDirtyRanges([{ start: 16, end: 32 }, { start: 0, end: 16 }]), [{ start: 0, end: 32 }]);
  assert.deepEqual(mergeDirtyRanges([[0, 8], [9, 12], [8, 9]]), [{ start: 0, end: 12 }]);
  assert.deepEqual(mergeDirtyRanges([{ start: 4, end: 4 }]), []);
  assert.deepEqual(mergeDirtyRanges([]), []);
  assert.throws(() => mergeDirtyRanges([{ start: 5, end: 2 }]), RangeError);
  assert.throws(() => mergeDirtyRanges([null]), TypeError);
});

test('ClipInterner value-interns clip chains: equal content -> same id, 0.01 change -> new id', () => {
  const interner = new ClipInterner();
  const outer = { rect: [16, 410, 190, 170], radii: 22 };
  const inner = { rect: [124, 440, 118, 86], radii: 16 };
  const idOuter = interner.internChain([outer]);
  const idInner = interner.internChain([outer, inner]);
  assert.equal(idOuter, 1);
  assert.equal(idInner, 2);
  assert.equal(interner.clipSetCount, 2);
  assert.equal(interner.shapeCount, 2);

  // Same numeric content with brand-new arrays/objects -> same ids (no array-reference sensitivity).
  const idOuterAgain = interner.internChain([{ rect: [16, 410, 190, 170], radii: [[22, 22], [22, 22], [22, 22], [22, 22]] }]);
  assert.equal(idOuterAgain, idOuter);
  const idInnerAgain = interner.internChain([
    { rect: [16.0, 410.0, 190.0, 170.0], radii: new Array(8).fill(22) },
    { rect: [124, 440, 118, 86], radii: 16, world: [1, 0, 0, 1, 0, 0] },
  ]);
  assert.equal(idInnerAgain, idInner);
  assert.equal(interner.clipSetCount, 2);

  // 0.01px change in rect / radii / world each produce a distinct id.
  const idOuterShift = interner.internChain([{ rect: [16.01, 410, 190, 170], radii: 22 }]);
  assert.notEqual(idOuterShift, idOuter);
  const idOuterRadius = interner.internChain([{ rect: [16, 410, 190, 170], radii: 22.01 }]);
  assert.notEqual(idOuterRadius, idOuter);
  const idWorld = interner.internChain([{ rect: [16, 410, 190, 170], radii: 22, world: [1, 0, 0, 1, 0.01, 0] }]);
  assert.notEqual(idWorld, idOuter);
  assert.equal(interner.clipSetCount, 5);

  // Chain order matters and parent memo shares prefix sets.
  const [shapeA, shapeB] = interner.getClipSet(idInner).chain;
  const reversed = interner.internChain([shapeB, shapeA]);
  assert.notEqual(reversed, idInner);
  assert.equal(interner.getClipSet(idInner).shapeCount, 2);
  assert.deepEqual(interner.getClipSet(idInner).chain.map((s) => s.templateIndex), [0, 1]);
  assert.equal(interner.getClipSet(0).shapeCount, 0);

  // -0 is normalized to +0; identity world with -0 still canonicalizes to identity.
  const negZero = normalizeClipShape({ rect: [-0, 0, 10, 10], radii: 0, world: [1, -0, 0, 1, -0, 0] });
  const posZero = normalizeClipShape({ rect: [0, 0, 10, 10], radii: 0 });
  assert.equal(negZero.key, posZero.key);
  assert.equal(negZero.flags & CLIP_FLAGS.HAS_WORLD, 0);
  assert.equal(negZero.flags & CLIP_FLAGS.IS_RADIUS_SHAPE, 1);

  // Flags distinguish clip-path shapes from radius shapes.
  const radiusShape = normalizeClipShape({ rect: [0, 0, 10, 10], radii: 0 });
  const clipShape = normalizeClipShape({ rect: [0, 0, 10, 10], radii: 0, isClipShape: true, isRadiusShape: false });
  assert.notEqual(radiusShape.key, clipShape.key);
  assert.equal(clipShape.flags, CLIP_FLAGS.IS_CLIP_SHAPE);
});

test('ClipInterner rejects NaN/Inf and invalid flag/rect inputs', () => {
  const interner = new ClipInterner();
  assert.throws(() => interner.internChain([{ rect: [Number.NaN, 0, 10, 10], radii: 0 }]), RangeError);
  assert.throws(() => interner.internChain([{ rect: [0, 0, Infinity, 10], radii: 0 }]), RangeError);
  assert.throws(() => interner.internChain([{ rect: [0, 0, 10, 10], radii: [1, 2, 3, 4, 5, 6, NaN, 8] }]), RangeError);
  assert.throws(() => normalizeClipShape({ rect: [0, 0, 10, 10], flags: 9 }), RangeError);
  assert.throws(() => normalizeClipShape({ rect: [0, 0, 10], radii: 0 }), TypeError);
  assert.throws(() => normalizeClipShape({ rect: [0, 0, 10, 10], radii: 0, world: [1, 0, 0, 1, 0] }), TypeError);
  assert.throws(() => interner.intern(99, { rect: [0, 0, 10, 10], radii: 0 }), RangeError);
});

test('InstancePool maps dirty vec4 blocks through slotToPack into merged byte ranges', () => {
  const model = buildSceneModel();
  const pool = new InstancePool(model.slots.length);
  for (const slot of model.slots) pool.addSlot(buildSlotInstance(slot, { ...BASE_STATE }));
  const order = computeOrderSlots(model.slots);
  assert.equal(pool.setOrder(order), true);
  const initial = pool.flush();
  assert.deepEqual(initial, [{ byteOffset: 0, byteLength: model.slots.length * V_STRIDE }]);
  assert.equal(pool.flush().length, 0);

  // Change selection + progress like the single update frame.
  const changedSlots = [...model.updateKeys.selectedCard, ...model.updateKeys.progress];
  let blocks = 0;
  for (const slotIndex of changedSlots) {
    blocks += pool.writeInstance(slotIndex, buildSlotInstance(model.slots[slotIndex], { ...UPDATED_STATE }));
  }
  assert.equal(blocks, 7);
  const ranges = pool.flush();
  assert.equal(ranges.length, 7);
  assert.equal(ranges.reduce((sum, range) => sum + range.byteLength, 0), 112);
  assert.ok(ranges.every((range) => range.byteLength === 16));
  for (let i = 1; i < ranges.length; i += 1) assert.ok(ranges[i].byteOffset > ranges[i - 1].byteOffset);
  // Verify the packed CPU bytes actually carry the new halo alpha for card 1 / card 2.
  const halo1Pack = pool.slotToPack[model.slots.findIndex((slot) => slot.name === 'card1.halo')];
  assert.ok(halo1Pack >= 0);
  const packedColorOffset = halo1Pack * V_FLOATS + V_OFFSETS.COLOR / 4;
  assert.equal(pool.packedF32[packedColorOffset + 3], 0);
  const halo2Pack = pool.slotToPack[model.slots.findIndex((slot) => slot.name === 'card2.halo')];
  assert.equal(pool.packedF32[halo2Pack * V_FLOATS + V_OFFSETS.COLOR / 4 + 3], f32(0.55));

  // Re-writing the same state produces zero dirty blocks/ranges.
  assert.equal(pool.writeInstance(changedSlots[0], buildSlotInstance(model.slots[changedSlots[0]], { ...UPDATED_STATE })), 0);
  assert.deepEqual(pool.flush(), []);

  // Changing two adjacent vec4 fields in one slot merges into one 32-byte range.
  const slot = model.slots.find((entry) => entry.name === 'panel.title');
  const source = buildSlotInstance(slot, { ...BASE_STATE });
  const modified = Float32Array.from(source);
  modified[V_OFFSETS.RECT / 4] += 2; // RECT block
  modified[V_OFFSETS.COLOR / 4] += 0.1; // COLOR block (non-adjacent to RECT -> separate ranges)
  assert.equal(pool.writeInstance(slot.index, modified), 2);
  const nonAdjacent = pool.flush();
  assert.equal(nonAdjacent.length, 2);

  const untouched = model.slots.find((entry) => entry.name === 'panel.accent');
  const adjacent = buildSlotInstance(untouched, { ...BASE_STATE });
  adjacent[V_OFFSETS.RECT / 4] += 5; // [0,16)
  adjacent[V_OFFSETS.MAT_LINEAR / 4] += 1; // [16,32) adjacent to RECT -> merge
  assert.equal(pool.writeInstance(untouched.index, adjacent), 2);
  const merged = pool.flush();
  assert.equal(merged.length, 1);
  assert.equal(merged[0].byteLength, 32);
});

test('packed bytes follow order changes when setOrder repacks (full range upload)', () => {
  const pool = new InstancePool(3);
  const base = (id) => {
    const instance = new Float32Array(V_FLOATS);
    instance[0] = id;
    return instance;
  };
  pool.addSlot(base(10));
  pool.addSlot(base(20));
  pool.addSlot(base(30));
  assert.equal(pool.setOrder([0, 1, 2]), true);
  assert.deepEqual(pool.flush(), [{ byteOffset: 0, byteLength: 3 * V_STRIDE }]);
  assert.equal(pool.setOrder([0, 1, 2]), false);
  assert.equal(pool.setOrder([2, 0, 1]), true);
  const repack = pool.flush();
  assert.deepEqual(repack, [{ byteOffset: 0, byteLength: 3 * V_STRIDE }]);
  assert.equal(pool.packedF32[0], 30);
  assert.equal(pool.packedF32[V_FLOATS], 10);
  assert.equal(pool.packedF32[V_FLOATS * 2], 20);
  // Dirty write on slot 2 (now pack 0) maps to byteOffset 0.
  const updated = base(31);
  assert.equal(pool.writeInstance(2, updated), 1);
  assert.deepEqual(pool.flush(), [{ byteOffset: 0, byteLength: 16 }]);
  assert.equal(pool.packedF32[0], 31);
});
