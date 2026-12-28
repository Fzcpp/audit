import test from 'node:test';
import assert from 'node:assert/strict';
import {
  KernelSoaRenderBridge,
  createKernelSoaRenderBridge,
  uploadPoolRangesWithBufferUploader,
  buildPackedSubmissionsForPlan,
  PRIM_MODE,
} from '../../src/render-plan/soa/kernel-soa-bridge.mjs';
import {
  createRecordingMockGL,
  makeSyntheticSoa,
} from '../render-plan-soa/test-utils.mjs';

const RED = [1, 0, 0, 1];

function smallSoa() {
  return makeSyntheticSoa([{ nodeKey: 'a', x: 0, y: 0, w: 10, h: 10 }]);
}

function fakeUploader() {
  const calls = [];
  return {
    calls,
    writeBytes(dstOffset, src, byteLength) {
      calls.push({ dstOffset, byteLength, src });
    },
    flushUploads() {
      return { calls: calls.length, bytesUploaded: calls.reduce((acc, c) => acc + c.byteLength, 0), fullUploads: 0 };
    },
  };
}

function proxyWithThrowingTrap(label) {
  return new Proxy({}, {
    get(_target, prop) {
      throw new Error(`revoked ${label} for ${String(prop)}`);
    },
  });
}

test('invariant-1: constructor rejects hostile / non-object options and array options', () => {
  assert.throws(() => createKernelSoaRenderBridge(null), TypeError);
  assert.throws(() => createKernelSoaRenderBridge([]), TypeError);
  assert.throws(() => createKernelSoaRenderBridge('bridge'), TypeError);
  assert.throws(() => createKernelSoaRenderBridge(42), TypeError);
  assert.throws(() => createKernelSoaRenderBridge(Symbol('o')), TypeError);
  assert.throws(() => createKernelSoaRenderBridge(10n), TypeError);
  assert.throws(() => createKernelSoaRenderBridge(() => {}), TypeError);
  assert.throws(() => new KernelSoaRenderBridge(new Uint8Array(4)), TypeError);
});

test('invariant-1: constructor accepts null-prototype options objects', () => {
  const opts = Object.create(null);
  opts.capacitySlots = 8;
  const bridge = createKernelSoaRenderBridge(opts);
  assert.equal(bridge.capacitySlots, 8);
  assert.equal(bridge.mode, 'pool');
});

test('invariant-1: constructor validates falsy enum spellings instead of falling back via ||', () => {
  assert.throws(() => createKernelSoaRenderBridge({ mode: '' }), RangeError);
  assert.throws(() => createKernelSoaRenderBridge({ mode: 0 }), RangeError);
  assert.throws(() => createKernelSoaRenderBridge({ mode: false }), RangeError);
  assert.throws(() => createKernelSoaRenderBridge({ mode: {} }), RangeError);
  assert.throws(() => createKernelSoaRenderBridge({ overflowPolicy: '' }), RangeError);
  assert.throws(() => createKernelSoaRenderBridge({ overflowPolicy: 0 }), RangeError);
  assert.throws(() => createKernelSoaRenderBridge({ overflowPolicy: false }), RangeError);
  assert.throws(() => createKernelSoaRenderBridge({ overflowPolicy: {} }), RangeError);
  assert.throws(() => createKernelSoaRenderBridge({ model: '' }), RangeError);
  assert.throws(() => createKernelSoaRenderBridge({ model: 0 }), RangeError);
  assert.throws(() => createKernelSoaRenderBridge({ model: false }), RangeError);
  assert.throws(() => createKernelSoaRenderBridge({ model: {} }), RangeError);
  assert.throws(() => createKernelSoaRenderBridge({ model: 'whole' }), RangeError);
});

test('invariant-1: constructor validates valid enumerations and defaults', () => {
  const packed = createKernelSoaRenderBridge({ model: 'packed', mode: 'pool' });
  assert.equal(packed.defaultModel, 'packed');
  const fixed = createKernelSoaRenderBridge({ model: 'fixed-slot' });
  assert.equal(fixed.defaultModel, 'fixed-slot');
  const grow = createKernelSoaRenderBridge({ overflowPolicy: 'grow' });
  assert.equal(grow.overflowPolicy, 'grow');
  const count = createKernelSoaRenderBridge({ overflowPolicy: 'count' });
  assert.equal(count.overflowPolicy, 'count');
  // null is the conventional "unset" spelling: falls back to documented defaults.
  const nulls = createKernelSoaRenderBridge({ mode: null, model: null, overflowPolicy: null });
  assert.equal(nulls.mode, 'pool');
  assert.equal(nulls.defaultModel, 'packed');
  assert.equal(nulls.overflowPolicy, 'count');
});

test('invariant-1: integer options reject NaN/Infinity/BigInt/string/boolean/trailing alias junk', () => {
  const bad = [NaN, Infinity, -Infinity, -1, 1.5, '4', true, 10n, {}, [], Symbol('n')];
  for (const value of bad) {
    assert.throws(() => createKernelSoaRenderBridge({ slotSpan: value }), RangeError, `slotSpan ${String(value)}`);
    assert.throws(() => createKernelSoaRenderBridge({ capacitySlots: value }), RangeError, `capacitySlots ${String(value)}`);
    assert.throws(() => createKernelSoaRenderBridge({ poolByteOffset: value === 1.5 ? 1.5 : value }), RangeError, `poolByteOffset ${String(value)}`);
  }
  // Alias junk: invalid value under the alias must fail, not be silently skipped.
  assert.throws(() => createKernelSoaRenderBridge({ poolSlotCapacity: -2 }), RangeError);
  assert.throws(() => createKernelSoaRenderBridge({ capacity: 0 }), RangeError);
  assert.throws(() => createKernelSoaRenderBridge({ mergeGapBytes: -1 }), RangeError);
  assert.throws(() => createKernelSoaRenderBridge({ maxMergeGapBytes: NaN }), RangeError);
  assert.throws(() => createKernelSoaRenderBridge({ uploaderMergeGapBytes: Infinity }), RangeError);
  assert.throws(() => createKernelSoaRenderBridge({ gpuByteOffset: -4 }), RangeError);
  assert.throws(() => createKernelSoaRenderBridge({ packedBaseByteOffset: 2.5 }), RangeError);
  // 0 is valid for *_ByteOffset / *MergeGapBytes
  const zero = createKernelSoaRenderBridge({ poolByteOffset: 0, maxMergeGapBytes: 0 });
  assert.equal(zero.poolByteOffset, 0);
  // -0 is a valid non-negative integer spelling (normalizes to +0)
  const negZero = createKernelSoaRenderBridge({ poolByteOffset: -0 });
  assert.equal(negZero.poolByteOffset, 0);
  assert.ok(!Object.is(negZero.poolByteOffset, -0));
});

test('invariant-1: slotSpan must stay positive and 4-byte aligned', () => {
  assert.throws(() => createKernelSoaRenderBridge({ slotSpan: 0 }), RangeError);
  assert.throws(() => createKernelSoaRenderBridge({ slotSpan: -256 }), RangeError);
  assert.throws(() => createKernelSoaRenderBridge({ slotSpan: 250 }), RangeError);
  assert.throws(() => createKernelSoaRenderBridge({ slotSpan: 6 }), RangeError);
  const ok = createKernelSoaRenderBridge({ slotSpan: 256, capacitySlots: 2 });
  assert.equal(ok.slotSpan, 256);
});

test('invariant-1: throwing getters and proxies in options surface as bridge TypeError', () => {
  const throwingMode = {};
  Object.defineProperty(throwingMode, 'mode', {
    enumerable: true,
    get() { throw new Error('boom-mode'); },
  });
  assert.throws(() => createKernelSoaRenderBridge(throwingMode), TypeError);

  const throwingCapacity = {};
  Object.defineProperty(throwingCapacity, 'capacitySlots', {
    enumerable: true,
    get() { throw new Error('boom-capacity'); },
  });
  assert.throws(() => createKernelSoaRenderBridge(throwingCapacity), TypeError);

  assert.throws(() => createKernelSoaRenderBridge(proxyWithThrowingTrap('options')), TypeError);
});

test('invariant-1: throwing Symbol.toPrimitive yields TypeError, not the raw hostile error', () => {
  const hostile = {
    [Symbol.toPrimitive]() { throw new Error('hostile-toPrimitive'); },
  };
  assert.throws(() => createKernelSoaRenderBridge({ capacitySlots: hostile }), RangeError);
  assert.throws(() => createKernelSoaRenderBridge({ mode: hostile }), RangeError);
  assert.throws(() => createKernelSoaRenderBridge({ slotSpan: hostile }), RangeError);

  const hostileToString = {
    toString() { throw new Error('hostile-toString'); },
  };
  assert.throws(() => createKernelSoaRenderBridge({ capacitySlots: hostileToString }), RangeError);
});

test('invariant-1: constructor validates clipInterner / slotCache / sceneBuilder / gl / uploader shapes', () => {
  assert.throws(() => createKernelSoaRenderBridge({ clipInterner: {} }), TypeError);
  assert.throws(() => createKernelSoaRenderBridge({ clipInterner: { internClipSet: 'x' } }), TypeError);
  assert.throws(() => createKernelSoaRenderBridge({ clipInterner: 42 }), TypeError);
  const okInternerBridge = createKernelSoaRenderBridge({ clipInterner: { internClipSet: () => 0 } });
  assert.equal(typeof okInternerBridge.clipInterner.internClipSet, 'function');

  assert.throws(() => createKernelSoaRenderBridge({ slotCache: {} }), TypeError);
  assert.throws(() => createKernelSoaRenderBridge({ slotCache: [] }), TypeError);
  assert.throws(() => createKernelSoaRenderBridge({ slotCache: 42 }), TypeError);
  const sharedCache = createKernelSoaRenderBridge({ slotCache: new Map() });
  assert.ok(sharedCache.slotCache instanceof Map);

  assert.throws(() => createKernelSoaRenderBridge({ mode: 'scene-builder', sceneBuilder: {} }), TypeError);
  assert.throws(() => createKernelSoaRenderBridge({ mode: 'scene-builder', sceneBuilder: { commitFrame: 1 } }), TypeError);
  assert.throws(() => createKernelSoaRenderBridge({ sceneBuilder: 42 }), TypeError);

  assert.throws(() => createKernelSoaRenderBridge({ sceneBuilderOptions: 42 }), TypeError);
  assert.throws(() => createKernelSoaRenderBridge({ sceneBuilderOptions: 'opts' }), TypeError);
  assert.throws(() => createKernelSoaRenderBridge({ sceneBuilderOptions: [] }), TypeError);
  assert.throws(() => createKernelSoaRenderBridge({ uploaderOptions: 42, gl: createRecordingMockGL() }), TypeError);
  assert.throws(() => createKernelSoaRenderBridge({ uploaderOptions: [], gl: createRecordingMockGL() }), TypeError);

  assert.throws(() => createKernelSoaRenderBridge({ uploader: {} }), TypeError);
  assert.throws(() => createKernelSoaRenderBridge({ uploader: { writeBytes() {} } }), TypeError);
  assert.throws(() => createKernelSoaRenderBridge({ uploader: 42 }), TypeError);
  assert.throws(() => createKernelSoaRenderBridge({ gl: 42 }), TypeError);

  const fake = fakeUploader();
  const uploaderBridge = createKernelSoaRenderBridge({ uploader: fake });
  assert.equal(uploaderBridge.uploader, fake);
  assert.equal(uploaderBridge.hasGpuUploader, true);
});

test('invariant-1: constructor snapshots options (later caller mutation does not leak)', () => {
  const opts = { capacitySlots: 8, slotSpan: 256, overflowPolicy: 'count', mode: 'pool' };
  const bridge = createKernelSoaRenderBridge(opts);
  opts.capacitySlots = 999;
  opts.slotSpan = 4;
  opts.overflowPolicy = 'grow';
  opts.mode = 'scene-builder';
  assert.equal(bridge.capacitySlots, 8);
  assert.equal(bridge.slotSpan, 256);
  assert.equal(bridge.overflowPolicy, 'count');
  assert.equal(bridge.mode, 'pool');
});

test('invariant-1: getPoolSlotForKey / getSlotIdForKey tolerate hostile keys without throwing', () => {
  const bridge = createKernelSoaRenderBridge({ capacitySlots: 4 });
  bridge.update(smallSoa(), { a: { instanceSlot: 0, colorRgba: RED } });
  assert.equal(bridge.getPoolSlotForKey('a'), 0);
  assert.equal(bridge.getPoolSlotForKey('missing'), null);
  assert.equal(bridge.getPoolSlotForKey('__proto__'), null);
  assert.equal(bridge.getPoolSlotForKey('constructor'), null);
  assert.equal(bridge.getSlotIdForKey('missing'), null);
  for (const key of [undefined, null, 0, -1, NaN, 10n, {}, [], Symbol('k')]) {
    assert.equal(bridge.getPoolSlotForKey(key), null, `getPoolSlotForKey(${String(key)})`);
    assert.equal(bridge.getSlotIdForKey(key), null, `getSlotIdForKey(${String(key)})`);
  }
});

test('invariant-1: uploadPoolRangesWithBufferUploader validates uploader/pool/ranges/mergeGap', () => {
  const pool = new Uint8Array(64);
  const uploader = fakeUploader();

  assert.throws(() => uploadPoolRangesWithBufferUploader(null, pool, []), TypeError);
  assert.throws(() => uploadPoolRangesWithBufferUploader({}, pool, []), TypeError);
  assert.throws(() => uploadPoolRangesWithBufferUploader({ writeBytes() {} }, pool, []), TypeError);
  assert.throws(() => uploadPoolRangesWithBufferUploader({ flushUploads() {} }, pool, []), TypeError);
  assert.throws(() => uploadPoolRangesWithBufferUploader(uploader, null, []), TypeError);
  assert.throws(() => uploadPoolRangesWithBufferUploader(uploader, 'bytes', []), TypeError);
  assert.throws(() => uploadPoolRangesWithBufferUploader(uploader, pool, 42), TypeError);
  assert.throws(() => uploadPoolRangesWithBufferUploader(uploader, pool, 'ranges'), TypeError);

  assert.throws(() => uploadPoolRangesWithBufferUploader(uploader, pool, [[0, 8]], { mergeGapBytes: -1 }), RangeError);
  assert.throws(() => uploadPoolRangesWithBufferUploader(uploader, pool, [[0, 8]], { mergeGapBytes: NaN }), RangeError);
  assert.throws(() => uploadPoolRangesWithBufferUploader(uploader, pool, [[0, 8]], { mergeGapBytes: 1.5 }), RangeError);
  assert.throws(() => uploadPoolRangesWithBufferUploader(uploader, pool, [[0, 8]], { mergeGapBytes: 10n }), RangeError);
  assert.throws(() => uploadPoolRangesWithBufferUploader(uploader, pool, [[0, 8]], { poolByteOffset: -1 }), RangeError);
  assert.throws(() => uploadPoolRangesWithBufferUploader(uploader, pool, [[0, 8]], { gpuByteOffset: Infinity }), RangeError);

  // out-of-range / reversed / fractional / NaN ranges fail closed
  assert.throws(() => uploadPoolRangesWithBufferUploader(uploader, pool, [[0, 65]]), RangeError);
  assert.throws(() => uploadPoolRangesWithBufferUploader(uploader, pool, [[-4, 8]]), RangeError);
  assert.throws(() => uploadPoolRangesWithBufferUploader(uploader, pool, [[8, 0]]), RangeError);
  assert.throws(() => uploadPoolRangesWithBufferUploader(uploader, pool, [[0.5, 8]]), RangeError);
  assert.throws(() => uploadPoolRangesWithBufferUploader(uploader, pool, [[NaN, 8]]), RangeError);
  assert.throws(() => uploadPoolRangesWithBufferUploader(uploader, pool, [[0, Infinity]]), RangeError);
  assert.throws(() => uploadPoolRangesWithBufferUploader(uploader, pool, [null]), TypeError);
  assert.throws(() => uploadPoolRangesWithBufferUploader(uploader, pool, [{ byteOffset: 0 }]), RangeError);
  assert.throws(() => uploadPoolRangesWithBufferUploader(uploader, pool, [{ byteOffset: 0, byteLength: -1 }]), RangeError);
  assert.throws(() => uploadPoolRangesWithBufferUploader(uploader, pool, [{ byteEnd: 8 }]), RangeError);

  assert.equal(uploader.calls.length, 0, 'failed validation must not write any GPU bytes');
});

test('invariant-1: uploadPoolRangesWithBufferUploader is atomic — invalid late range does not flush earlier writes', () => {
  const pool = new Uint8Array(64);
  const uploader = fakeUploader();
  assert.throws(
    () => uploadPoolRangesWithBufferUploader(uploader, pool, [[0, 8], [8, 9999]]),
    RangeError,
  );
  assert.equal(uploader.calls.length, 0);
});

test('invariant-1: uploadPoolRangesWithBufferUploader tolerates null options and valid range shapes', () => {
  const pool = new Uint8Array(64);
  pool.fill(7);
  const uploader = fakeUploader();
  const res = uploadPoolRangesWithBufferUploader(uploader, pool, [[0, 4], { byteOffset: 4, byteLength: 4 }, { byteOffset: 8, byteEnd: 12 }], null);
  assert.deepEqual(res.ranges, [[0, 12]]);
  assert.equal(res.bytesUploaded, 12);

  const emptyUploader = fakeUploader();
  const empty = uploadPoolRangesWithBufferUploader(emptyUploader, pool, undefined, {});
  assert.deepEqual(empty.ranges, []);
  assert.equal(empty.bytesUploaded, 0);
});

test('invariant-1: attachGpu validates inputs and never swallows a half-shaped uploader', () => {
  const bridge = createKernelSoaRenderBridge({ capacitySlots: 8 });
  assert.throws(() => bridge.attachGpu(null), TypeError);
  assert.throws(() => bridge.attachGpu(undefined), TypeError);
  assert.throws(() => bridge.attachGpu(42), TypeError);
  assert.throws(() => bridge.attachGpu('gl'), TypeError);
  assert.throws(() => bridge.attachGpu({}), TypeError);
  assert.throws(() => bridge.attachGpu({ writeBytes() {} }), TypeError);
  assert.throws(() => bridge.attachGpu({ flushUploads() {} }), TypeError);
  assert.equal(bridge.hasGpuUploader, false);

  const gl = createRecordingMockGL();
  const uploader = bridge.attachGpu(gl);
  assert.equal(bridge.uploader, uploader);
  assert.equal(bridge.hasGpuUploader, true);
});

test('invariant-1: attachGpu rejects throwing getters without corrupting current uploader', () => {
  const bridge = createKernelSoaRenderBridge({ capacitySlots: 8 });
  const before = bridge.uploader;
  assert.throws(() => bridge.attachGpu(proxyWithThrowingTrap('attach-target')), TypeError);
  assert.equal(bridge.uploader, before);
  assert.equal(bridge.hasGpuUploader, false);
});

test('invariant-1: syncGpu validates model / options / boxesSoA, and throws TypeError when no plan source', () => {
  const bridge = createKernelSoaRenderBridge({ capacitySlots: 8 });
  assert.throws(() => bridge.syncGpu(), Error);
  assert.throws(
    () => bridge.syncGpu(),
    (err) => err instanceof Error && !(err instanceof RangeError) && /no gpu-uploader/.test(err.message),
  );

  const glBridge = createKernelSoaRenderBridge({ gl: createRecordingMockGL(), capacitySlots: 8 });
  glBridge.update(smallSoa(), { a: { instanceSlot: 0, colorRgba: RED } });
  assert.throws(() => glBridge.syncGpu({ model: '' }), RangeError);
  assert.throws(() => glBridge.syncGpu({ model: 0 }), RangeError);
  assert.throws(() => glBridge.syncGpu({ model: false }), RangeError);
  assert.throws(() => glBridge.syncGpu({ model: {} }), RangeError);
  assert.throws(() => glBridge.syncGpu({ model: 'whole' }), RangeError);
  assert.throws(() => glBridge.syncGpu({ mergeGapBytes: -1 }), RangeError);
  assert.throws(() => glBridge.syncGpu({ mergeGapBytes: NaN }), RangeError);
  assert.throws(() => glBridge.syncGpu(42), TypeError);
  assert.throws(() => glBridge.syncGpu([]), TypeError);
  assert.throws(() => glBridge.syncGpu('packed'), TypeError);
  assert.throws(() => glBridge.flushUploads(42), TypeError);
  assert.throws(() => glBridge.uploadDirty([]), TypeError);
  // null options / null model = unset -> default packed path still works
  assert.equal(glBridge.syncGpu(null).model, 'packed');
  assert.equal(glBridge.flushUploads(null).model, 'packed');
  assert.equal(glBridge.uploadDirty(null).model, 'packed');
  const sync = glBridge.syncGpu({ model: null });
  assert.equal(sync.model, 'packed');
});

test('invariant-1: syncGpu without prior update/commitFrame source fails closed with TypeError', () => {
  const bridge = createKernelSoaRenderBridge({ gl: createRecordingMockGL(), capacitySlots: 8 });
  assert.throws(() => bridge.syncGpu(), (err) => err instanceof TypeError && /no boxesSoA/.test(err.message));
  assert.throws(() => bridge.commitFrame(), (err) => err instanceof TypeError && /no boxesSoA/.test(err.message));
});

test('invariant-1: commitFrame / buildDrawPlan / update tolerate null options objects without leaking raw errors', () => {
  const bridge = createKernelSoaRenderBridge({ capacitySlots: 8 });
  bridge.update(smallSoa(), { a: { instanceSlot: 0, colorRgba: RED } }, null);
  const frame = bridge.commitFrame(null);
  assert.equal(frame.stats.instanceCount, 1);
  const plan = bridge.buildDrawPlan(null);
  assert.equal(plan.stats.instanceCount, 1);
  assert.throws(() => bridge.commitFrame(42), TypeError);
  assert.throws(() => bridge.commitFrame('viewport'), TypeError);
  assert.throws(() => bridge.update(smallSoa(), { a: {} }, 42), TypeError);
  assert.throws(() => bridge.update(smallSoa(), { a: {} }, 'opts'), TypeError);
});

test('invariant-1: getDirtyByteRanges / consumeUploads validate mergeGap and options', () => {
  const bridge = createKernelSoaRenderBridge({ capacitySlots: 8 });
  bridge.update(smallSoa(), { a: { instanceSlot: 0, colorRgba: RED } });
  assert.throws(() => bridge.getDirtyByteRanges({ mergeGapBytes: -1 }), RangeError);
  assert.throws(() => bridge.getDirtyByteRanges({ mergeGapBytes: NaN }), RangeError);
  assert.throws(() => bridge.getDirtyByteRanges({ mergeGapBytes: 1.5 }), RangeError);
  assert.throws(() => bridge.getDirtyByteRanges(42), TypeError);
  assert.throws(() => bridge.getDirtyByteRanges([]), TypeError);
  assert.throws(() => bridge.consumeUploads(42), TypeError);
  assert.throws(() => bridge.consumeUploads({ maxMergeGapBytes: -1 }), RangeError);
  const ok = bridge.getDirtyByteRanges({ mergeGapBytes: 0 });
  assert.ok(ok.poolByteRanges.length >= 0);
  const okNull = bridge.getDirtyByteRanges(null);
  assert.ok(okNull.poolByteRanges.length >= 0);
});

test('invariant-1: buildPackedSubmissionsForPlan validates plan / dirtyRangesBySlot / opts', () => {
  assert.throws(() => buildPackedSubmissionsForPlan(null, new Map(), {}), TypeError);
  assert.throws(() => buildPackedSubmissionsForPlan({}, new Map(), {}), TypeError);
  assert.throws(() => buildPackedSubmissionsForPlan({ commands: [] }, null, {}), TypeError);
  assert.throws(() => buildPackedSubmissionsForPlan({ commands: [] }, new Map(), 42), TypeError);
  assert.throws(() => buildPackedSubmissionsForPlan({ commands: [] }, new Map(), 'opts'), TypeError);
  const ok = buildPackedSubmissionsForPlan({ commands: [] }, new Map(), null);
  assert.deepEqual(ok, []);
});

test('invariant-1: PRIM_MODE is frozen and immutable', () => {
  assert.equal(Object.isFrozen(PRIM_MODE), true);
  assert.deepEqual({ ...PRIM_MODE }, {
    FILL: 0,
    RING: 1,
    GRADIENT: 2,
    DASH_RING: 3,
    SHADOW_TEXTURE: 4,
  });
  assert.throws(() => { PRIM_MODE.FILL = 99; }, TypeError);
  assert.equal(PRIM_MODE.FILL, 0);
});

test('invariant-1: exported constants survive hostile mutation attempts', () => {
  // PRIM_MODE is the only mutable-looking exported constant owned by this file;
  // the re-exported strides/offsets come from frozen upstream tables and are
  // asserted frozen in their own modules. Here we only pin that this module
  // does not hand out a shared mutable options object.
  const bridge = createKernelSoaRenderBridge({ capacitySlots: 4 });
  assert.throws(() => { bridge.options.capacitySlots = -1; }, TypeError);
  assert.equal(bridge.capacitySlots, 4);
});
