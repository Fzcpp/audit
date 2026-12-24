import test from 'node:test';
import assert from 'node:assert/strict';

import {
  COORD_COMPONENT_RELATIVE,
  COORD_SCREEN_ABSOLUTE,
  COORD_SPACES,
  normalizeRect,
  validateRect,
  isRect,
  normalizeRectTuple,
  rectToTuple,
  localToScreen,
  screenToLocal,
  convertRectSpace,
  rectsIntersect,
  intersectRects,
  unionRects,
  subtractRect,
  subtractRects,
  mergeByteRanges,
} from '../../src/contracts/geometry.mjs';

import {
  SET_F32,
  SET_U32,
  SET_VISIBLE,
  PATCH_VALUE_TYPES,
  APPLY_STATE_PATCH,
  applySlotOps,
  mergeDirtyRanges,
} from '../../src/ir/slots.mjs';

import { DirtyTracker } from '../../src/runtime/dirty.mjs';
import {
  relativeRect as runtimeRelativeRect,
  absoluteRect as runtimeAbsoluteRect,
  setOffset as runtimeSetOffset,
} from '../../src/runtime/geometry.mjs';

test('normalizeRect / validateRect / normalizeRectTuple validate finite values and non-negative sizes', () => {
  assert.deepEqual(normalizeRect({ x: 1, y: 2, width: 30, height: 40 }), { x: 1, y: 2, width: 30, height: 40 });
  assert.deepEqual(normalizeRect({ x: 0, y: 0, width: 0, height: 0 }), { x: 0, y: 0, width: 0, height: 0 });
  assert.deepEqual(normalizeRectTuple([5, -6, 7, 8]), { x: 5, y: -6, width: 7, height: 8 });
  assert.deepEqual(normalizeRectTuple(new Float32Array([1, 2, 3, 4])), { x: 1, y: 2, width: 3, height: 4 });
  assert.deepEqual(rectToTuple({ x: 1, y: 2, width: 3, height: 4 }), [1, 2, 3, 4]);
  assert.equal(validateRect({ x: 0, y: 0, width: 1, height: 1 }), true);
  assert.equal(isRect({ x: 0, y: 0, width: -1, height: 1 }), false);
  assert.ok(Object.isFrozen(normalizeRect({ x: 0, y: 0, width: 1, height: 1 })));

  // Negative width/height rejected unless explicitly allowed.
  assert.throws(() => normalizeRect({ x: 0, y: 0, width: -1, height: 10 }), RangeError);
  assert.throws(() => normalizeRect({ x: 0, y: 0, width: 10, height: -1 }), RangeError);
  assert.deepEqual(
    normalizeRect({ x: 10, y: 10, width: -5, height: 10 }, { allowNegativeSize: true }),
    { x: 10, y: 10, width: -5, height: 10 },
  );

  for (const bad of [NaN, Infinity, -Infinity, undefined, '10', null]) {
    assert.throws(() => normalizeRect({ x: bad, y: 0, width: 1, height: 1 }), TypeError);
    assert.throws(() => normalizeRect({ x: 0, y: bad, width: 1, height: 1 }), TypeError);
    assert.throws(() => normalizeRect({ x: 0, y: 0, width: bad, height: 1 }), TypeError);
    assert.throws(() => normalizeRect({ x: 0, y: 0, width: 1, height: bad }), TypeError);
  }
  assert.throws(() => normalizeRectTuple([1, 2, 3]), RangeError);
  assert.throws(() => normalizeRectTuple([1, 2, 3, 4, 5]), RangeError);
  assert.throws(() => normalizeRectTuple('1,2,3,4'), TypeError);
});

test('localToScreen / screenToLocal align with component-relative and screen-absolute spaces and validate f32 offsets', () => {
  assert.equal(COORD_COMPONENT_RELATIVE, 'component-relative');
  assert.equal(COORD_SCREEN_ABSOLUTE, 'screen-absolute');
  assert.deepEqual(COORD_SPACES, ['component-relative', 'screen-absolute']);

  const local = { x: 10, y: 20, width: 100, height: 50 };
  const screen = localToScreen(local, 5.5, -3.25);
  assert.deepEqual(screen, { x: 15.5, y: 16.75, width: 100, height: 50 });
  assert.deepEqual(screenToLocal(screen, 5.5, -3.25), local);
  assert.deepEqual(
    convertRectSpace(local, COORD_COMPONENT_RELATIVE, COORD_SCREEN_ABSOLUTE, 5.5, -3.25),
    screen,
  );
  assert.deepEqual(
    convertRectSpace(screen, COORD_SCREEN_ABSOLUTE, COORD_COMPONENT_RELATIVE, 5.5, -3.25),
    local,
  );

  // f32 step rounding matches runtime geometry convention.
  const rounded = localToScreen({ x: 0.1, y: 0.1, width: 10, height: 5 }, 0.2, 0.3);
  assert.equal(rounded.x, Math.fround(Math.fround(0.1) + Math.fround(0.2)));
  assert.equal(rounded.y, Math.fround(Math.fround(0.1) + Math.fround(0.3)));

  // Offsets must be finite and representable in f32 (|value| <= f32 max, finite after fround).
  for (const badOffset of [NaN, Infinity, -Infinity, 1e40, -1e40, '10', null, undefined]) {
    assert.throws(() => localToScreen(local, badOffset, 0), /offset|origin|finite|f32/i);
    assert.throws(() => screenToLocal(local, 0, badOffset), /offset|origin|finite|f32/i);
  }
  assert.throws(() => convertRectSpace(local, 'dom', 'screen-absolute', 0, 0), RangeError);
});

test('contract coordinate transforms agree with real runtime/geometry.mjs absoluteRect/relativeRect on mock handles', () => {
  // Mock store compatible with resolveHandleRecord in src/runtime/instances.mjs:
  // handle.store._requireRecord(handle) returns { views: { f32 }, template: { fieldMap }, g0 }.
  function makeMockHandle({ x0, y0, x1, y1 }, offsetX = 0, offsetY = 0) {
    const fieldMap = new Map([
      ['rect.x0', { index: 0 }],
      ['rect.y0', { index: 1 }],
      ['rect.x1', { index: 2 }],
      ['rect.y1', { index: 3 }],
    ]);
    const f32 = Float32Array.from([x0, y0, x1, y1]);
    const record = {
      views: { f32 },
      template: { fieldMap },
      g0: { offsetX: Math.fround(offsetX), offsetY: Math.fround(offsetY), valid: true, metricsRev: 0, rootPx: 16 },
      dirty: new DirtyTracker(),
    };
    const handle = {
      slotId: 1,
      slotIndex: 0,
      templateId: 'mock.box',
      store: {
        _requireRecord(h) {
          if (h !== handle) throw new Error('stale handle');
          return record;
        },
      },
    };
    return { handle, record };
  }

  const fixtures = [
    { base: { x0: 10, y0: 20, x1: 110, y1: 70 }, ox: 5.5, oy: -3.25 },
    { base: { x0: 0.1, y0: 0.1, x1: 10.3, y1: 5.7 }, ox: 0.2, oy: 0.3 },
    { base: { x0: 1.123456, y0: 2.654321, x1: 33.987654, y1: 44.123457 }, ox: 100.12345, oy: -55.98765 },
    { base: { x0: -30.25, y0: 12.75, x1: 19.5, y1: 80.125 }, ox: -12.5, oy: 40.25 },
  ];

  for (const { base, ox, oy } of fixtures) {
    const { handle } = makeMockHandle(base, ox, oy);
    const rel = runtimeRelativeRect(handle);
    const abs = runtimeAbsoluteRect(handle);

    // Baseline check before setOffset (zero offset path) as well:
    const { handle: zeroHandle } = makeMockHandle(base, 0, 0);
    assert.deepEqual(runtimeAbsoluteRect(zeroHandle), runtimeRelativeRect(zeroHandle));

    // Convert runtime {x0,y0,x1,y1,width,height} to canonical Rect {x,y,width,height} and apply localToScreen.
    const relCanonical = normalizeRect({ x: rel.x0, y: rel.y0, width: rel.width, height: rel.height });
    const converted = localToScreen(relCanonical, ox, oy);
    assert.equal(converted.x, abs.x0);
    assert.equal(converted.y, abs.y0);
    assert.ok(Math.abs(converted.width - abs.width) <= 0.5, 'width within <=0.5px G0 box gate');
    assert.ok(Math.abs(converted.height - abs.height) <= 0.5, 'height within <=0.5px G0 box gate');

    // Round-trip screenToLocal recovers the relative origin within f32 rounding (G0 <=0.5px box gate).
    // Note: a+b rounds away low bits, so screenToLocal is not bit-exact for non-dyadic fractions.
    const back = screenToLocal({ x: abs.x0, y: abs.y0, width: abs.width, height: abs.height }, ox, oy);
    assert.ok(Math.abs(back.x - rel.x0) <= 1e-5, `round-trip x error ${Math.abs(back.x - rel.x0)}`);
    assert.ok(Math.abs(back.y - rel.y0) <= 1e-5, `round-trip y error ${Math.abs(back.y - rel.y0)}`);

    // Exact dyadic rects + dyadic offsets are bit-exact reversible in f32:
    const dyadic = { x: 0.25, y: 0.5, width: 8, height: 4 };
    const exactRoundTrip = screenToLocal(localToScreen(dyadic, 8, -16), 8, -16);
    assert.deepEqual(exactRoundTrip, dyadic);

    // Also verify via setOffset (which marks DIRTY_GEOM = 2 on the DirtyTracker).
    const { handle: h2, record } = makeMockHandle(base, 0, 0);
    runtimeSetOffset(h2, ox, oy);
    assert.equal(record.dirty.flags, 2); // DIRTY_GEOM in DirtyTracker bitmask
    const abs2 = runtimeAbsoluteRect(h2);
    const converted2 = localToScreen({ x: rel.x0, y: rel.y0, width: rel.width, height: rel.height }, ox, oy);
    assert.equal(converted2.x, abs2.x0);
    assert.equal(converted2.y, abs2.y0);
  }
});

test('rectangle intersection / union / difference helpers work on canonical Rect', () => {
  const a = { x: 0, y: 0, width: 10, height: 10 };
  const b = { x: 5, y: 5, width: 10, height: 10 };
  assert.equal(rectsIntersect(a, b), true);
  assert.deepEqual(intersectRects(a, b), { x: 5, y: 5, width: 5, height: 5 });
  assert.deepEqual(unionRects(a, b), { x: 0, y: 0, width: 15, height: 15 });
  assert.equal(intersectRects(a, { x: 10, y: 0, width: 5, height: 5 }), null);
  assert.equal(rectsIntersect(a, { x: 10, y: 0, width: 5, height: 5 }), false);

  const minus = subtractRect(a, b);
  assert.deepEqual(minus, [
    { x: 0, y: 0, width: 10, height: 5 },
    { x: 0, y: 5, width: 5, height: 5 },
  ]);
  assert.deepEqual(subtractRects(a, [{ x: 0, y: 0, width: 20, height: 20 }]), []);
});

test('mergeByteRanges merges applySlotOps raw dirtyRanges identically to mergeDirtyRanges and DirtyTracker snapshot', () => {
  // 1. Fresh [] passed to applySlotOps: pushDirty pushes { start, end } objects into pool byte coordinates.
  const target = { f32: new Float32Array(16), poolByteOffset: 100 };
  const ops = [
    [SET_F32, 24, 1.5],   // [124, 128)
    [SET_F32, 0, 2.5],    // [100, 104)
    [SET_F32, 4, 3.5],    // [104, 108)
    [SET_F32, 12, 4.5],   // [112, 116)
    [SET_F32, 40, 5.5],   // [140, 144)
  ];
  const rawDirty = [];
  applySlotOps(target, ops, rawDirty);
  assert.equal(rawDirty.length, ops.length, 'applySlotOps emits raw unmerged ranges into the array');

  const expectedFromMergeDirtyRanges = mergeDirtyRanges(rawDirty);
  const mergedObjects = mergeByteRanges(rawDirty);
  assert.deepEqual(mergedObjects, expectedFromMergeDirtyRanges);
  assert.deepEqual(mergedObjects, [
    { start: 100, end: 108 },
    { start: 112, end: 116 },
    { start: 124, end: 128 },
    { start: 140, end: 144 },
  ]);

  // Input array is not mutated.
  const rawSnapshot = rawDirty.map((r) => ({ ...r }));
  mergeByteRanges(rawDirty);
  assert.deepEqual(rawDirty, rawSnapshot);

  // 2. Tuple array input: mergeByteRanges returns [start, end] tuples matching mergeDirtyRanges tuple mode.
  const tupleDirty = [];
  applySlotOps(target, ops, tupleDirty); // starts empty -> objects
  const seedTupleDirty = [[0, 1]];
  applySlotOps(target, ops, seedTupleDirty); // non-empty and last is Array -> pushes [start, end] tuples
  const tuplesOnly = seedTupleDirty.slice(1);
  const expectedTuples = mergeDirtyRanges(tuplesOnly);
  const mergedTuples = mergeByteRanges(tuplesOnly);
  assert.ok(Array.isArray(mergedTuples[0]), 'tuple input produces tuple output');
  assert.deepEqual(mergedTuples, expectedTuples);

  // 3. DirtyTracker.addFieldRange + mergeDirtyRanges end-to-end consistency (InstanceStore absorbScratchDirty path).
  const tracker = new DirtyTracker();
  for (const r of rawDirty) tracker.addFieldRange(r.start, r.end);
  const trackerSnapshot = tracker.snapshot();
  assert.equal(trackerSnapshot.flags, 4); // DIRTY_MASK.FIELD
  // DirtyTracker.fieldRanges stores [start, end] tuples, so its snapshot().dirtyRanges is tuples,
  // whereas mergeByteRanges(objectInput) returns {start,end} objects by default. Verify both match
  // element-by-element and that explicit format converts losslessly.
  assert.deepEqual(trackerSnapshot.dirtyRanges, mergeByteRanges(rawDirty, 0, { format: 'tuple' }));
  assert.deepEqual(mergeByteRanges(trackerSnapshot.dirtyRanges, 0, { format: 'object' }), mergedObjects);
  assert.deepEqual(trackerSnapshot.dirtyRanges, mergeDirtyRanges(rawDirty).map(({ start, end }) => [start, end]));
});

test('mergeByteRanges supports maxGap bridging, half-open boundaries, mixed formats and strict validation', () => {
  const ranges = [[0, 4], [10, 14], [20, 24], [4, 8]];
  // Sorted: [0,4], [4,8], [10,14], [20,24]; gaps between groups are 0 (touch), 2 and 6.
  assert.deepEqual(mergeByteRanges(ranges, 0, { format: 'tuple' }), [[0, 8], [10, 14], [20, 24]]);
  assert.deepEqual(mergeByteRanges(ranges, 1, { format: 'tuple' }), [[0, 8], [10, 14], [20, 24]]);
  assert.deepEqual(mergeByteRanges(ranges, 2, { format: 'tuple' }), [[0, 14], [20, 24]]);
  assert.deepEqual(mergeByteRanges(ranges, 5, { format: 'tuple' }), [[0, 14], [20, 24]]);
  assert.deepEqual(mergeByteRanges(ranges, 6, { format: 'tuple' }), [[0, 24]]);
  assert.deepEqual(mergeByteRanges(ranges, 10, { format: 'tuple' }), [[0, 24]]);

  // Half-open touching intervals [0,4) and [4,8) do not overlap for maxGap=0? They touch at 4;
  // mergeDirtyRanges merges touching intervals (`interval[0] <= last[1]`), which we match:
  assert.deepEqual(mergeByteRanges([[0, 4], [4, 8]], 0, { format: 'tuple' }), mergeDirtyRanges([[0, 4], [4, 8]]));

  // Duplicate / overlapping / contained intervals collapse properly.
  assert.deepEqual(mergeByteRanges([[10, 20], [12, 14], [0, 30], [5, 6]], 0, { format: 'tuple' }), [[0, 30]]);
  assert.deepEqual(mergeByteRanges([], 0, { format: 'tuple' }), []);
  assert.deepEqual(mergeByteRanges(null), []);
  assert.deepEqual(mergeByteRanges([[5, 5], [2, 2]]), [], 'empty intervals skipped like mergeDirtyRanges');

  // startByte/endByte and byteOffset/byteLength forms
  assert.deepEqual(mergeByteRanges([{ startByte: 0, endByte: 4 }, { byteOffset: 4, byteLength: 4 }]), [{ start: 0, end: 8 }]);

  // maxByteLength bound check
  assert.throws(() => mergeByteRanges([[0, 65]], 0, { maxByteLength: 64 }), RangeError);
  assert.deepEqual(mergeByteRanges([[0, 64]], 0, { maxByteLength: 64 }), [[0, 64]]);

  for (const bad of [[-1, 4], [4, 2], [0.5, 4], [0, NaN], [0, Infinity], [0, 4, 5], ['0', 4]]) {
    if (bad.length === 3 && bad[2] === 5) continue; // extra tuple elements are tolerated like mergeDirtyRanges
    assert.throws(() => mergeByteRanges([bad]), RangeError);
  }
  assert.throws(() => mergeByteRanges([null]), TypeError);
  assert.throws(() => mergeByteRanges([{}]), TypeError);
  assert.throws(() => mergeByteRanges([[0, 4]], -1), RangeError);
  assert.throws(() => mergeByteRanges([[0, 4]], 1.5), RangeError);
});

test('mergeByteRanges composes with real InstanceStore writeSlotOps dirtyRanges across regions', async () => {
  const { createRuntime } = await import('../../src/runtime/slots-update.mjs');
  const runtime = createRuntime({
    templates: [{
      templateId: 'contract.slots',
      componentShapeKey: 'shape:contract',
      skeletonElementCount: 0,
      fields: [
        { name: 'a', type: 'f32', offset: 0, default: 0 },
        { name: 'b', type: 'f32', offset: 4, default: 0 },
        { name: 'vis', type: 'u16', offset: 0, default: 1 },
      ],
      slots: [],
    }],
  });
  const h = runtime.mountInstance('contract.slots');
  const r1 = runtime.store.writeSlotOps(h, [[SET_F32, 4, 2], [SET_F32, 0, 1]]);
  assert.ok(Array.isArray(r1.dirtyRanges));
  // InstanceStore snapshot merges via mergeDirtyRanges; mergeByteRanges is idempotent on merged results.
  assert.deepEqual(mergeByteRanges(r1.dirtyRanges), r1.dirtyRanges);
  assert.ok(PATCH_VALUE_TYPES.F32 === 1);
  assert.ok(APPLY_STATE_PATCH === 4);
  assert.ok(SET_VISIBLE === 5);
});

test('P2-1 regression: localToScreen / screenToLocal throw RangeError when arithmetic overflows finite f32', () => {
  assert.throws(() => localToScreen({ x: 3e38, y: 0, width: 1, height: 1 }, 3e38, 0), RangeError);
  assert.throws(() => localToScreen({ x: 0, y: 3e38, width: 1, height: 1 }, 0, 3e38), RangeError);
  assert.throws(() => localToScreen({ x: -3e38, y: 0, width: 1, height: 1 }, -3e38, 0), RangeError);
  assert.throws(() => screenToLocal({ x: 3e38, y: 0, width: 1, height: 1 }, -3e38, 0), RangeError);
  assert.throws(() => screenToLocal({ x: 0, y: -3e38, width: 1, height: 1 }, 0, 3e38), RangeError);
  assert.throws(() => convertRectSpace({ x: 3e38, y: 0, width: 1, height: 1 }, 'component-relative', 'screen-absolute', 3e38, 0), RangeError);
  // Near f32 max but still finite result succeeds and stays finite f32.
  const ok = localToScreen({ x: 1e38, y: 0, width: 1, height: 1 }, 1e38, 0);
  assert.ok(Number.isFinite(ok.x) && Number.isFinite(ok.y));
  assert.equal(ok.x, Math.fround(ok.x));
});
