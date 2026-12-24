import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDrawPlan } from '../../src/render-plan/order.mjs';
import {
  DEFAULT_SLOT_SPAN,
  MAX_INSTANCE_BUFFER_BYTES,
  MAX_INSTANCE_STRIDE,
  TEX_STRIDE,
  VEC_STRIDE,
  buildFieldSubmissions,
  buildOrderIb,
  buildPackedSubmissions,
  computeFixedSlotByteOffset,
  computePackedByteOffset,
  computePoolSlotByteOffset,
  diffOrderIndex,
  resolveInstanceStride,
  resolveSlotSpan,
  validateStride,
} from '../../src/render-plan/order-ib.mjs';

const SLOT_SPAN = DEFAULT_SLOT_SPAN;

function mk(overrides = {}) {
  return {
    id: overrides.id !== undefined ? overrides.id : `i-${overrides.slotId}`,
    orderPath: [overrides.slotId],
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

function mixedPlan() {
  return buildDrawPlan([
    mk({ id: 'v1', slotId: 5, orderPath: [0], programFamily: 'vec-a' }),
    mk({ id: 't1', slotId: 9, orderPath: [1], programFamily: 'tex-b' }),
    mk({ id: 'v2', slotId: 8, orderPath: [2], programFamily: 'vec-a' }),
  ]);
}

test('buildOrderIb lays out non-overlapping pool regions and packed runs for mixed vec/tex strides', () => {
  const plan = mixedPlan();
  const ib = buildOrderIb(plan);
  assert.ok(ib.orderIndex instanceof Uint32Array);
  assert.deepEqual(Array.from(ib.orderIndex), [5, 9, 8]);
  assert.equal(ib.count, 3);

  assert.deepEqual(Array.from(ib.packToSlot), [5, 9, 8]);
  assert.deepEqual([...ib.slotToPack.entries()], [[5, 0], [9, 1], [8, 2]]);

  assert.equal(SLOT_SPAN, 256);
  assert.equal(ib.slotSpan, 256);
  assert.equal(resolveSlotSpan(VEC_STRIDE), 256);
  assert.equal(resolveSlotSpan(512), 512);
  assert.deepEqual(ib.slotRange.get(5), [0, 5 * SLOT_SPAN, VEC_STRIDE]);
  assert.deepEqual(ib.slotRange.get(8), [2, 8 * SLOT_SPAN, VEC_STRIDE]);
  assert.deepEqual(ib.slotRange.get(9), [1, 9 * SLOT_SPAN, TEX_STRIDE]);
  assert.equal(ib.slotRange.size, 3);

  assert.deepEqual(ib.poolRegions, [{
    key: 'slot-span',
    slotSpan: 256,
    poolRegionByteBase: 0,
    byteStart: 0,
    byteEnd: (9 + 1) * SLOT_SPAN,
    slotCount: 3,
    byteLength: (9 + 1) * SLOT_SPAN,
    strides: [208, 128],
  }]);
  assert.equal(ib.poolByteLength, (9 + 1) * SLOT_SPAN);
  assert.equal(ib.packedByteLength, 544);

  assert.deepEqual(ib.runs.map((run) => ({
    commandIndex: run.commandIndex,
    kind: run.kind,
    firstInstance: run.firstInstance,
    count: run.count,
    stride: run.stride,
    runStride: run.runStride,
    byteStart: run.byteStart,
    byteLength: run.byteLength,
    programFamily: run.programFamily,
    batchKeyWords: run.batchKeyWords,
  })), [
    { commandIndex: 0, kind: 'instanced', firstInstance: 0, count: 1, stride: 208, runStride: 208, byteStart: 0, byteLength: 208, programFamily: 'vec-a', batchKeyWords: plan.commands[0].batchKeyWords },
    { commandIndex: 1, kind: 'instanced', firstInstance: 1, count: 1, stride: 128, runStride: 128, byteStart: 208, byteLength: 128, programFamily: 'tex-b', batchKeyWords: plan.commands[1].batchKeyWords },
    { commandIndex: 2, kind: 'instanced', firstInstance: 2, count: 1, stride: 208, runStride: 208, byteStart: 336, byteLength: 208, programFamily: 'vec-a', batchKeyWords: plan.commands[2].batchKeyWords },
  ]);

  // Fixed pool ranges per stride never overlap.
  const poolIntervals = [];
  for (const [, [, poolOffset, stride]] of ib.slotRange) {
    poolIntervals.push([poolOffset, poolOffset + stride]);
  }
  poolIntervals.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < poolIntervals.length; i += 1) {
    assert.ok(poolIntervals[i][0] >= poolIntervals[i - 1][1], `pool ranges overlap: ${poolIntervals[i - 1]} vs ${poolIntervals[i]}`);
  }

  // Packed GPU ranges never overlap either, and differ from the fixed-pool layout.
  const packedIntervals = [];
  for (let packIndex = 0; packIndex < ib.count; packIndex += 1) {
    const run = ib.runs.find((candidate) => packIndex >= candidate.firstInstance && packIndex < candidate.firstInstance + candidate.count);
    const start = run.byteStart + (packIndex - run.firstInstance) * run.runStride;
    packedIntervals.push([start, start + run.runStride]);
  }
  packedIntervals.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < packedIntervals.length; i += 1) {
    assert.ok(packedIntervals[i][0] >= packedIntervals[i - 1][1], `packed ranges overlap: ${packedIntervals[i - 1]} vs ${packedIntervals[i]}`);
  }
  assert.deepEqual(packedIntervals, [[0, 208], [208, 336], [336, 544]]);
  assert.notDeepEqual(
    ib.slotRange.get(8)[1],
    ib.runs[2].byteStart,
    'fixed pool offset and packed byteStart are distinct coordinate spaces for slot 8',
  );
});

test('buildOrderIb run byteStart equals firstInstance * runStride for uniform-stride runs and honours base offsets', () => {
  const uniformPlan = {
    commands: [
      { kind: 'barrier', barrierKind: 'pass-island-open', count: 0, instanceIndices: [] },
      { kind: 'instanced', programFamily: 'vec-a', count: 2, instanceIndices: [7, 2], batchKeyWords: [1, 2, 3] },
      { kind: 'instanced', programFamily: 'vec-a', count: 1, instanceIndices: Uint32Array.of(4), batchKeyWords: [4, 5, 6] },
    ],
  };
  const ib = buildOrderIb(uniformPlan);
  assert.deepEqual(Array.from(ib.orderIndex), [7, 2, 4]);
  assert.deepEqual(ib.runs.map((run) => [run.firstInstance, run.count, run.runStride, run.byteStart, run.byteLength]), [
    [0, 2, 208, 0, 416],
    [2, 1, 208, 416, 208],
  ]);
  for (const run of ib.runs) {
    assert.equal(run.byteStart, run.firstInstance * run.runStride);
  }
  assert.equal(ib.packedByteLength, 624);
  assert.deepEqual(ib.poolRegions, [{
    key: 'slot-span',
    slotSpan: 256,
    poolRegionByteBase: 0,
    byteStart: 0,
    byteEnd: (7 + 1) * SLOT_SPAN,
    slotCount: 3,
    byteLength: (7 + 1) * SLOT_SPAN,
    strides: [208],
  }]);
  assert.deepEqual(ib.slotRange.get(7), [0, 7 * SLOT_SPAN, VEC_STRIDE]);
  assert.deepEqual(ib.slotRange.get(2), [1, 2 * SLOT_SPAN, VEC_STRIDE]);
  assert.deepEqual(ib.slotRange.get(4), [2, 4 * SLOT_SPAN, VEC_STRIDE]);

  const shifted = buildOrderIb(mixedPlan(), { baseByteOffset: 64, packedBaseByteOffset: 32 });
  assert.deepEqual(shifted.poolRegions, [{
    key: 'slot-span',
    slotSpan: 256,
    poolRegionByteBase: 64,
    byteStart: 64,
    byteEnd: 64 + (9 + 1) * SLOT_SPAN,
    slotCount: 3,
    byteLength: (9 + 1) * SLOT_SPAN,
    strides: [208, 128],
  }]);
  assert.equal(shifted.poolByteLength, 64 + (9 + 1) * SLOT_SPAN);
  assert.deepEqual(shifted.runs.map((run) => run.byteStart), [32, 240, 368]);
  assert.equal(shifted.packedByteLength, 576);
  assert.deepEqual(shifted.slotRange.get(5), [0, 64 + 5 * SLOT_SPAN, VEC_STRIDE]);
  assert.deepEqual(shifted.slotRange.get(8), [2, 64 + 8 * SLOT_SPAN, VEC_STRIDE]);
  assert.deepEqual(shifted.slotRange.get(9), [1, 64 + 9 * SLOT_SPAN, TEX_STRIDE]);
});

test('stride and pool/packed offset helpers validate alignment and buffer limits', () => {
  assert.equal(VEC_STRIDE, 208);
  assert.equal(TEX_STRIDE, 128);
  assert.equal(MAX_INSTANCE_STRIDE, 4096);
  assert.equal(MAX_INSTANCE_BUFFER_BYTES, 256 * 1024 * 1024);

  assert.equal(validateStride(208), 208);
  assert.equal(validateStride(128), 128);
  assert.throws(() => validateStride(209), RangeError);
  assert.throws(() => validateStride(0), RangeError);
  assert.throws(() => validateStride(4100), RangeError);
  assert.throws(() => validateStride(16, { maxStride: 12 }), RangeError);

  assert.equal(resolveInstanceStride('vec-a'), VEC_STRIDE);
  assert.equal(resolveInstanceStride('vec-filter-a'), VEC_STRIDE);
  assert.equal(resolveInstanceStride('tex-b'), TEX_STRIDE);
  assert.equal(resolveInstanceStride('clip:text'), TEX_STRIDE);
  assert.throws(() => resolveInstanceStride('kind-4'), RangeError);
  assert.equal(resolveInstanceStride(4, { reservedStride: 64 }), 64);

  assert.equal(computePoolSlotByteOffset(0, 0, 208), 0);
  assert.equal(computePoolSlotByteOffset(416, 1, 128), 544);
  assert.equal(computePoolSlotByteOffset(64, 3, 208), 688);
  assert.equal(computeFixedSlotByteOffset(3, 208), 624);
  assert.equal(computeFixedSlotByteOffset(3, 208, { baseByteOffset: 16 }), 640);
  assert.equal(computeFixedSlotByteOffset(3, 208, { poolRegionByteBase: 64 }), 688);
  assert.equal(computePackedByteOffset(2, 128), 256);
  assert.equal(computePackedByteOffset(2, 128, { byteStart: 32, packedBaseByteOffset: 32 }), 288);
  assert.throws(() => computePoolSlotByteOffset(2, 0, 208), RangeError);
  assert.throws(() => computeFixedSlotByteOffset(-1, 208), RangeError);
  assert.throws(() => computeFixedSlotByteOffset(1.5, 208), RangeError);
  assert.throws(() => computeFixedSlotByteOffset(1, 208, { baseByteOffset: 2 }), RangeError);
  assert.throws(() => computeFixedSlotByteOffset(1, 210), RangeError);
  assert.throws(() => computeFixedSlotByteOffset(0xffffffff, 208), RangeError);
  assert.throws(() => computeFixedSlotByteOffset(100, 208, { maxBufferBytes: 1000 }), RangeError);
  assert.throws(() => computePackedByteOffset(0xffffffff, 128), RangeError);
  assert.throws(() => computePackedByteOffset(0, 128, { byteStart: 2 }), RangeError);
});

test('buildOrderIb rejects malformed plans, duplicate slot ids and over-limit layouts', () => {
  assert.throws(() => buildOrderIb(null), TypeError);
  assert.throws(() => buildOrderIb({ commands: 'nope' }), TypeError);
  assert.throws(() => buildOrderIb({ commands: [{ kind: 'bogus', count: 1, instanceIndices: [1] }] }), RangeError);
  assert.throws(() => buildOrderIb({ commands: [{ kind: 'instanced', programFamily: 'vec-a', count: 2, instanceIndices: [1] }] }), RangeError);
  assert.throws(() => buildOrderIb({ commands: [{ kind: 'instanced', programFamily: 'vec-a', count: 0, instanceIndices: [] }] }), RangeError);
  assert.throws(() => buildOrderIb({
    commands: [
      { kind: 'instanced', programFamily: 'vec-a', count: 1, instanceIndices: [5] },
      { kind: 'single', programFamily: 'vec-a', count: 1, instanceIndices: [5] },
    ],
  }), /duplicate slotId/);
  assert.throws(() => buildOrderIb({
    commands: [{ kind: 'instanced', programFamily: 'vec-a', count: 1, instanceIndices: [1] }],
  }, { stride: 100, maxBufferBytes: 50 }), RangeError);
  assert.throws(() => buildOrderIb({
    commands: [{ kind: 'instanced', programFamily: 'vec-a', count: 1, instanceIndices: [1] }],
  }, { strideResolver: () => 209 }), RangeError);
  assert.throws(() => buildOrderIb({
    commands: [{ kind: 'instanced', programFamily: 'vec-a', count: 1, instanceIndices: [1] }],
  }, { baseByteOffset: 2 }), RangeError);
  assert.throws(() => buildOrderIb({
    commands: [{ kind: 'instanced', programFamily: 'vec-a', count: 1, instanceIndices: [1] }],
  }, { packedBaseByteOffset: 2 }), RangeError);

  const resolved = buildOrderIb({
    commands: [{ kind: 'instanced', programFamily: 'vec-a', count: 1, instanceIndices: [1] }],
  }, { strideResolver: () => 256 });
  assert.equal(resolved.slotRange.get(1)[2], 256);
  assert.equal(resolved.slotRange.get(1)[1], 256);
  assert.equal(resolved.runs[0].byteStart, 0);
});

test('buildPackedSubmissions maps dirty fields to packed GPU bytes, merges adjacent instances, and accepts pool coordinates', () => {
  const plan = mixedPlan();
  const ib = buildOrderIb(plan);

  const submissions = buildPackedSubmissions(ib, [
    { slotId: 5, ranges: [[0, 4]] },
    [9, 8, 24],
    { slotId: 8, start: 200, end: 208 },
    [8, [0, 8]],
  ]);
  assert.deepEqual(submissions, [
    { byteOffset: 0, byteLength: 4, start: 0, end: 4 },
    { byteOffset: 216, byteLength: 16, start: 216, end: 232 },
    { byteOffset: 336, byteLength: 8, start: 336, end: 344 },
    { byteOffset: 536, byteLength: 8, start: 536, end: 544 },
  ]);

  assert.deepEqual(buildPackedSubmissions(ib, new Map([[8, [[0, 4]]]])), [
    { byteOffset: 336, byteLength: 4, start: 336, end: 340 },
  ]);
  assert.deepEqual(buildPackedSubmissions(ib, { 5: [{ byteOffset: 8, byteLength: 4 }] }), [
    { byteOffset: 8, byteLength: 4, start: 8, end: 12 },
  ]);
  assert.deepEqual(buildPackedSubmissions(ib, [[5, 4, 12]]), [
    { byteOffset: 4, byteLength: 8, start: 4, end: 12 },
  ]);
  assert.deepEqual(buildPackedSubmissions(ib, [0, 4], { slotId: 8 }), [
    { byteOffset: 336, byteLength: 4, start: 336, end: 340 },
  ]);
  assert.deepEqual(buildPackedSubmissions(ib, [[0, 4], { offset: 4, length: 4 }], { slotId: 8 }), [
    { byteOffset: 336, byteLength: 8, start: 336, end: 344 },
  ]);

  // Pool byte coordinates (slot 8 fixed pool offset is slotId * stride, packed base is 336).
  const slot8PoolOffset = ib.slotRange.get(8)[1];
  assert.equal(slot8PoolOffset, 8 * SLOT_SPAN);
  assert.deepEqual(buildPackedSubmissions(ib, [{ slotId: 8, start: slot8PoolOffset + 8, end: slot8PoolOffset + 24 }]), [
    { byteOffset: 344, byteLength: 16, start: 344, end: 360 },
  ]);
  assert.deepEqual(buildPackedSubmissions(ib, [{ slotId: 8, start: slot8PoolOffset + 8, end: slot8PoolOffset + 24 }], { coordinateSpace: 'pool' }), [
    { byteOffset: 344, byteLength: 16, start: 344, end: 360 },
  ]);
  assert.deepEqual(buildPackedSubmissions(ib, [{ slotId: 8, start: 108, end: 124 }], { coordinateSpace: 'pool', poolByteOffset: 100 }), [
    { byteOffset: 344, byteLength: 16, start: 344, end: 360 },
  ]);
  assert.deepEqual(buildPackedSubmissions(ib, [{ slotId: 8, start: 108, end: 124 }], { poolByteOffset: 100 }), [
    { byteOffset: 344, byteLength: 16, start: 344, end: 360 },
  ]);
  assert.deepEqual(buildPackedSubmissions(ib, [{ slotId: 9, ranges: [[8, 24]] }], { coordinateSpace: 'instance' }), [
    { byteOffset: 216, byteLength: 16, start: 216, end: 232 },
  ]);
  assert.deepEqual(buildPackedSubmissions(ib, [{ slotId: 8, ranges: [[0, 0]] }]), []);
  assert.deepEqual(buildPackedSubmissions(ib, []), []);

  assert.throws(() => buildPackedSubmissions(ib, [{ slotId: 99, ranges: [[0, 4]] }]), /unknown slotId/);
  assert.throws(() => buildPackedSubmissions(ib, [{ slotId: 5, ranges: [[0, 300]] }]), RangeError);
  assert.throws(() => buildPackedSubmissions(ib, [{ slotId: 5, ranges: [[-4, 4]] }]), RangeError);
  assert.throws(() => buildPackedSubmissions(ib, [{ slotId: 5, ranges: [[0, 2.5]] }]), RangeError);
  assert.throws(() => buildPackedSubmissions(ib, [{ slotId: 5, ranges: [[0, 4]] }], { coordinateSpace: 'nonsense' }), RangeError);
  assert.throws(() => buildPackedSubmissions(ib, [{ slotId: 5, ranges: [{ start: 0 }] }]), TypeError);
  assert.throws(() => buildPackedSubmissions(ib, 'bad'), TypeError);
  assert.throws(() => buildPackedSubmissions(null, []), TypeError);

  const contiguous = buildDrawPlan([
    mk({ id: 'a', slotId: 5, orderPath: [0] }),
    mk({ id: 'b', slotId: 8, orderPath: [1] }),
  ]);
  const cib = buildOrderIb(contiguous);
  assert.equal(cib.runs.length, 1);
  assert.equal(cib.runs[0].count, 2);
  assert.deepEqual(cib.slotRange.get(5), [0, 5 * SLOT_SPAN, VEC_STRIDE]);
  assert.deepEqual(cib.slotRange.get(8), [1, 8 * SLOT_SPAN, VEC_STRIDE]);
  assert.deepEqual(buildPackedSubmissions(cib, [
    { slotId: 5, ranges: [[200, 208], [16, 24]] },
    { slotId: 8, ranges: [[0, 8], [40, 60]] },
  ]), [
    { byteOffset: 16, byteLength: 8, start: 16, end: 24 },
    { byteOffset: 200, byteLength: 16, start: 200, end: 216 },
    { byteOffset: 248, byteLength: 20, start: 248, end: 268 },
  ]);
});

test('P1-4 fixed pool offsets depend only on stable slotId/region base and never drift when slots are culled', () => {
  const fullPlan = buildDrawPlan([
    mk({ id: 's10', slotId: 10, orderPath: [0] }),
    mk({ id: 's11', slotId: 11, orderPath: [1] }),
    mk({ id: 's12', slotId: 12, orderPath: [2] }),
    mk({ id: 't8', slotId: 8, orderPath: [3], programFamily: 'tex-b' }),
    mk({ id: 't3', slotId: 3, orderPath: [4], programFamily: 'tex-b' }),
  ]);
  const fullIb = buildOrderIb(fullPlan);
  assert.equal(fullIb.slotRange.get(10)[1], 10 * SLOT_SPAN);
  assert.equal(fullIb.slotRange.get(11)[1], 11 * SLOT_SPAN);
  assert.equal(fullIb.slotRange.get(12)[1], 12 * SLOT_SPAN);
  assert.equal(fullIb.slotRange.get(8)[1], 8 * SLOT_SPAN);
  assert.equal(fullIb.slotRange.get(3)[1], 3 * SLOT_SPAN);

  const culledPlan = buildDrawPlan([
    mk({ id: 's10', slotId: 10, orderPath: [0] }),
    mk({ id: 's12', slotId: 12, orderPath: [1] }),
    mk({ id: 't3', slotId: 3, orderPath: [2], programFamily: 'tex-b' }),
  ]);
  const culledIb = buildOrderIb(culledPlan);
  for (const slotId of [10, 12, 3]) {
    assert.equal(
      culledIb.slotRange.get(slotId)[1],
      fullIb.slotRange.get(slotId)[1],
      `slot ${slotId} fixed pool offset must not drift when slot 11 / slot 8 are culled`,
    );
    assert.equal(culledIb.slotRange.get(slotId)[2], fullIb.slotRange.get(slotId)[2]);
  }
  const oldSlot12Pool = fullIb.slotRange.get(12)[1];
  const propagatedDirty = new Map([[12, [[oldSlot12Pool, oldSlot12Pool + 4]]]]);
  const submissions = buildPackedSubmissions(culledIb, propagatedDirty);
  assert.deepEqual(submissions, [{ byteOffset: 208, byteLength: 4, start: 208, end: 212 }]);

  const resolvedBase = buildOrderIb({
    commands: [{ kind: 'instanced', programFamily: 'vec-a', count: 1, instanceIndices: [5] }],
  }, { slotSpan: 512, poolSlotIndexResolver: (slot) => slot + 1 });
  assert.equal(resolvedBase.slotSpan, 512);
  assert.equal(resolvedBase.slotRange.get(5)[1], (5 + 1) * 512);
});

test('P1-4 auto coordinate space prioritizes explicit poolByteOffset even when range also fits 0..stride', () => {
  const twoTexPlan = {
    commands: [
      { kind: 'instanced', programFamily: 'tex-b', count: 1, instanceIndices: [8], batchKeyWords: [1, 0, 0] },
      { kind: 'instanced', programFamily: 'tex-b', count: 1, instanceIndices: [3], batchKeyWords: [2, 0, 0] },
    ],
  };
  const ib = buildOrderIb(twoTexPlan, { baseByteOffset: 64 });
  assert.equal(ib.runs[1].byteStart, 128);
  assert.equal(ib.runs[1].runStride, 128);

  const expected = [{ byteOffset: 136, byteLength: 16, start: 136, end: 152 }];
  assert.deepEqual(
    buildPackedSubmissions(ib, [{ slotId: 3, poolByteOffset: 64, start: 72, end: 88 }]),
    expected,
  );
  assert.deepEqual(
    buildPackedSubmissions(ib, [{ slotId: 3, start: 72, end: 88 }], { poolByteOffset: 64 }),
    expected,
  );
  assert.deepEqual(
    buildPackedSubmissions(ib, [{ slotId: 3, poolByteOffset: 64, start: 72, end: 88 }], { coordinateSpace: 'pool' }),
    expected,
  );
  assert.deepEqual(
    buildPackedSubmissions(ib, [{ slotId: 3, start: 72, end: 88 }], { coordinateSpace: 'instance' }),
    [{ byteOffset: 200, byteLength: 16, start: 200, end: 216 }],
    'only explicit coordinateSpace instance treats 72..88 as relative',
  );
});

test('buildFieldSubmissions aliases buildPackedSubmissions and keeps legacy single-slot descriptors packed-addressed', () => {
  const plan = mixedPlan();
  const ib = buildOrderIb(plan);
  const dirty = [
    { slotId: 5, ranges: [[0, 4]] },
    { slotId: 8, ranges: [[0, 8]] },
  ];
  assert.deepEqual(buildFieldSubmissions(ib, dirty), buildPackedSubmissions(ib, dirty));

  const legacyTuple = buildFieldSubmissions([1, 1456, 208], [[0, 16]], { slotId: 7 });
  assert.deepEqual(legacyTuple, [
    { byteOffset: 208, byteLength: 16, start: 208, end: 224, instanceOffset: 1, slotId: 7, stride: 208 },
  ]);
  const legacyTuplePool = buildFieldSubmissions([1, 1456, 208], [[1456, 1472]], { slotId: 7 });
  assert.deepEqual(legacyTuplePool, legacyTuple);

  const legacyDescriptor = buildFieldSubmissions({
    slotId: 5,
    instanceOffset: 2,
    firstInstance: 1,
    byteStart: 100,
    stride: 208,
    floatByteOffset: 500,
  }, [[0, 8]]);
  assert.deepEqual(legacyDescriptor, [
    { byteOffset: 308, byteLength: 8, start: 308, end: 316, instanceOffset: 2, slotId: 5, stride: 208 },
  ]);

  const legacyNumeric = buildFieldSubmissions(3, [[0, 4]], { stride: 128 });
  assert.equal(legacyNumeric[0].byteOffset, 3 * 128);
  assert.equal(legacyNumeric[0].byteLength, 4);
  assert.equal(legacyNumeric[0].stride, 128);

  assert.deepEqual(buildFieldSubmissions([0, 2080, 208], []), []);
  assert.throws(() => buildFieldSubmissions([0, 2080, 208], [[0, 209]]), RangeError);
  assert.throws(() => buildFieldSubmissions([0, 2080, 207], [[0, 4]]), RangeError);
  assert.throws(() => buildFieldSubmissions(null, [[0, 4]]), TypeError);
  assert.throws(() => buildFieldSubmissions(3, [[0, 4]]), /stride/);
  assert.throws(() => buildFieldSubmissions([0, 0, 208], [[0, 4]], { maxBufferBytes: 2 }), RangeError);
});

test('diffOrderIndex returns minimal changed ranges with index and byte offsets', () => {
  const base = [1, 2, 3, 4, 5, 6];
  assert.deepEqual(diffOrderIndex(base, base.slice()), []);
  assert.deepEqual(diffOrderIndex(base, [1, 9, 3, 4, 5, 6]), [
    { start: 1, end: 2, byteStart: 4, byteEnd: 8 },
  ]);
  assert.deepEqual(diffOrderIndex(base, [1, 9, 8, 4, 5, 7]), [
    { start: 1, end: 3, byteStart: 4, byteEnd: 12 },
    { start: 5, end: 6, byteStart: 20, byteEnd: 24 },
  ]);
  assert.deepEqual(diffOrderIndex([1, 2, 3, 4], [9, 2, 3, 8]), [
    { start: 0, end: 1, byteStart: 0, byteEnd: 4 },
    { start: 3, end: 4, byteStart: 12, byteEnd: 16 },
  ]);
  assert.deepEqual(diffOrderIndex([1, 2], [1, 2, 3, 4]), [
    { start: 2, end: 4, byteStart: 8, byteEnd: 16 },
  ]);
  assert.deepEqual(diffOrderIndex([1, 2, 3, 4], [1, 2]), [
    { start: 2, end: 4, byteStart: 8, byteEnd: 16 },
  ]);
  assert.deepEqual(diffOrderIndex([], [7]), [
    { start: 0, end: 1, byteStart: 0, byteEnd: 4 },
  ]);
  assert.deepEqual(diffOrderIndex(null, undefined), []);
  assert.deepEqual(diffOrderIndex([1, 2, 3], [1, 2, 4]), [
    { start: 2, end: 3, byteStart: 8, byteEnd: 12 },
  ]);

  const a = new Uint32Array([10, 20, 30, 40]);
  const b = new Uint32Array([10, 21, 30, 40, 50]);
  const beforeA = Array.from(a);
  assert.deepEqual(diffOrderIndex(a, b), [
    { start: 1, end: 2, byteStart: 4, byteEnd: 8 },
    { start: 4, end: 5, byteStart: 16, byteEnd: 20 },
  ]);
  assert.deepEqual(Array.from(a), beforeA);
  assert.deepEqual(diffOrderIndex(a, b, { bytesOnly: true }), [
    { start: 4, end: 8 },
    { start: 16, end: 20 },
  ]);

  assert.throws(() => diffOrderIndex([1, -1], [1, 2]), RangeError);
  assert.throws(() => diffOrderIndex([1, 2.5], [1, 2]), RangeError);
  assert.throws(() => diffOrderIndex([1, 2], [1, -2]), RangeError);
  assert.throws(() => diffOrderIndex('123', []), TypeError);
});

test('P2-4 uniform slot span prevents large-slot strand collisions and keeps small pools compact', () => {
  const smallTex = buildOrderIb({
    commands: [{ kind: 'instanced', programFamily: 'tex-b', count: 2, instanceIndices: [1, 2], batchKeyWords: [1, 0, 0] }],
  });
  assert.equal(smallTex.slotSpan, 256);
  assert.deepEqual(smallTex.slotRange.get(1), [0, 1 * 256, 128]);
  assert.deepEqual(smallTex.slotRange.get(2), [1, 2 * 256, 128]);
  assert.equal(smallTex.poolByteLength, 3 * 256);
  assert.ok(smallTex.poolByteLength < 1024, `small pool must not be inflated to ~1MiB (got ${smallTex.poolByteLength})`);

  const hugeVecAndTex = buildOrderIb({
    commands: [
      { kind: 'instanced', programFamily: 'vec-a', count: 1, instanceIndices: [5044], batchKeyWords: [1, 0, 0] },
      { kind: 'instanced', programFamily: 'tex-b', count: 1, instanceIndices: [5], batchKeyWords: [2, 0, 0] },
    ],
  });
  assert.deepEqual(hugeVecAndTex.slotRange.get(5044), [0, 5044 * 256, 208]);
  assert.deepEqual(hugeVecAndTex.slotRange.get(5), [1, 5 * 256, 128]);
  const vecInterval = [5044 * 256, 5044 * 256 + 208];
  const texInterval = [5 * 256, 5 * 256 + 128];
  assert.ok(vecInterval[1] <= texInterval[0] || texInterval[1] <= vecInterval[0], 'vec 5044 and tex 5 slot blocks never overlap');
  assert.equal(hugeVecAndTex.poolByteLength, (5044 + 1) * 256);

  const bigStride = buildOrderIb({
    commands: [{ kind: 'instanced', programFamily: 'vec-a', count: 1, instanceIndices: [1] }],
  }, { strideResolver: () => 512 });
  assert.equal(bigStride.slotSpan, 512);
  assert.equal(bigStride.slotRange.get(1)[1], 512);
  assert.throws(() => resolveSlotSpan(512, { slotSpan: 256 }), RangeError);

  const texOne = buildOrderIb({
    commands: [{ kind: 'instanced', programFamily: 'tex-b', count: 1, instanceIndices: [3] }],
  });
  assert.equal(texOne.runs[0].byteStart, 0);
  assert.deepEqual(
    buildPackedSubmissions(texOne, [{ slotId: 3, poolByteOffset: 64, start: 72, end: 88 }]),
    [{ byteOffset: 8, byteLength: 16, start: 8, end: 24 }],
    'explicit small poolByteOffset wins even when 72..88 fits both pool and instance ranges',
  );
  assert.deepEqual(
    buildPackedSubmissions(texOne, [{ slotId: 3, start: 16, end: 32 }]),
    [{ byteOffset: 16, byteLength: 16, start: 16, end: 32 }],
    'without poolByteOffset, in-instance range is instance-relative',
  );
});
