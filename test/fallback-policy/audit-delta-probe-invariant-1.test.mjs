import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createDirtyProbeLayout,
  createComponentProbeTracker,
  EMPTY_PROBE_RESULT,
} from '../../src/fallback-policy/circuit/delta-probe.mjs';
import { SET_F32, APPLY_STATE_PATCH } from '../../src/ir/slots.mjs';

function makeLayout() {
  return createDirtyProbeLayout({
    slots: [
      { slotId: 'a', blockOffset: 0, size: 4 },
      { slotId: 'b', blockOffset: 4, size: 4 },
    ],
  });
}

function evilToString() {
  return {
    toString() { throw new Error('BOOM'); },
    valueOf() { throw new Error('BOOM'); },
    [Symbol.toPrimitive]() { throw new Error('BOOM'); },
  };
}

function throwingGetter(prop, label = 'x') {
  const obj = {};
  Object.defineProperty(obj, prop, {
    enumerable: true,
    configurable: true,
    get() { throw new Error('BOOM ' + label); },
  });
  return obj;
}

function assertProbeError(fn, pattern) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'expected a throw');
  assert.ok(
    caught instanceof TypeError || caught instanceof RangeError,
    `expected TypeError/RangeError, got ${caught && caught.constructor ? caught.constructor.name : typeof caught}: ${caught && caught.message}`,
  );
  if (pattern) assert.match(String(caught.message), pattern);
  assert.notEqual(String(caught.message), 'BOOM');
  return caught;
}

test('symbols, throwing toString and throwing getters surface as probe errors, never raw BOOM', () => {
  const evil = evilToString();
  assertProbeError(() => createComponentProbeTracker({ ringSize: evil }), /ringSize/);
  assertProbeError(() => createComponentProbeTracker({ windowMs: evil }), /windowMs/);
  assertProbeError(() => createComponentProbeTracker().recordL3Fallback(evil), /recordL3Fallback/);
  assertProbeError(() => createComponentProbeTracker().countInWindow(evil), /countInWindow/);
  assertProbeError(() => createDirtyProbeLayout({ slots: [{ slotId: 'a', blockOffset: 0 }], coordinateSpace: evil }), /coordinateSpace/);
  assertProbeError(() => createDirtyProbeLayout({ slots: [{ slotId: 'a', blockOffset: 0 }], coordinateSpace: Symbol('x') }), /coordinateSpace/);
  assertProbeError(() => makeLayout().collectFromSlotIndices([Symbol('x')]), /Slot index out of range/);
  assertProbeError(() => makeLayout().getSlotId(Symbol('x')), /getSlotId/);
  assertProbeError(() => makeLayout().getSlotId(1n), /getSlotId/);
  assertProbeError(() => createDirtyProbeLayout({ slots: [evil] }), /DirtyProbeLayout/);
  assertProbeError(() => createDirtyProbeLayout({ slots: throwingGetter('blockOffset') }), /DirtyProbeLayout|slot descriptor/);
  assertProbeError(() => makeLayout().collectChangedSlots(throwingGetter('dirtyRanges')), /collectChangedSlots|input/);
  assertProbeError(() => makeLayout().collectFromSlotOps([{ get op() { throw new Error('BOOM'); } }]), /collectFromSlotOps|slot op/);
  assertProbeError(() => makeLayout().collectFromRegionRangesMap(throwingGetter('f32')), /collectFromRegionRangesMap|region ranges/);
});

test('pool bases and patch bases must be non-negative integers', () => {
  assertProbeError(() => makeLayout().collectFromDirtyRanges([[0, 4]], [], { poolByteOffset: -100 }), /poolByteOffset/);
  assertProbeError(() => makeLayout().collectFromDirtyRanges([[0, 4]], [], { poolByteOffset: NaN }), /poolByteOffset/);
  assertProbeError(() => makeLayout().collectFromDirtyRanges([[0, 4]], [], { poolByteOffset: 1.5 }), /poolByteOffset/);
  assertProbeError(() => makeLayout().collectFromDirtyRanges([[0, 4]], [], { poolByteOffset: evilToString() }), /poolByteOffset|could not be read/);
  assertProbeError(() => makeLayout().collectFromDirtyRanges([[0, 4]], [], { poolByteOffset: 5n }), /poolByteOffset/);
  assertProbeError(() => makeLayout().collectFromSlotOps([[SET_F32, 0, 1]], [], { poolByteOffset: -4 }), /poolByteOffset/);
  assertProbeError(() => makeLayout().collectFromSlotOps([[APPLY_STATE_PATCH, evilToString(), [[0, 'f32', 1]]]]), /patch base|could not be read/);
  assertProbeError(() => makeLayout().collectFromSlotOps([{ op: APPLY_STATE_PATCH, baseByteOffset: evilToString(), patches: [[0, 'f32', 1]] }]), /patch base|could not be read/);
  assertProbeError(() => makeLayout().collectFromSlotOps({ ops: [[SET_F32, 0, 1]], poolByteOffset: evilToString() }), /poolByteOffset|could not be read/);
  assertProbeError(() => makeLayout().collectFromSlotOps({ ops: [[SET_F32, 0, 1]], coordinateSpace: evilToString() }), /coordinateSpace/);
});

test('float and bigint typed arrays are rejected as flat range / slot-index inputs', () => {
  assertProbeError(() => makeLayout().collectFromDirtyRanges(new Float64Array([0, 4])), /float typed arrays|integer byte offsets|invalid half-open range/);
  assertProbeError(() => makeLayout().collectFromDirtyRanges(new Float32Array([0, 4])), /float typed arrays|integer byte offsets|invalid half-open range/);
  assertProbeError(() => makeLayout().collectFromDirtyRanges(new Float64Array([0.5, 4.5])), /float typed arrays|integer byte offsets|invalid half-open range/);
  assertProbeError(() => makeLayout().collectFromDirtyRanges(new BigUint64Array([0n, 4n])), /invalid half-open range|float typed arrays|integer byte offsets/);
  assertProbeError(() => makeLayout().collectFromSlotIndices(new Float64Array([0])), /float typed arrays|not valid slot indices/);
  assertProbeError(() => makeLayout().collectFromSlotIndices([0n]), /Slot index out of range/);
  assertProbeError(() => makeLayout().collectFromDirtyRanges([[0n, 4n]]), /invalid range/);
  // Integer typed arrays keep working.
  assert.deepEqual(makeLayout().collectFromDirtyRanges(new Int32Array([0, 4])), ['a']);
  assert.deepEqual(makeLayout().collectFromDirtyRanges(new Uint8Array([0, 4])), ['a']);
  assert.deepEqual(makeLayout().collectFromDirtyRanges(new Int16Array([0, 4])), ['a']);
  assert.deepEqual(makeLayout().collectFromSlotIndices(new Int32Array([1])), ['b']);
});

test('regions map entries must be non-null objects with non-negative integer base/bytes/count/size', () => {
  assertProbeError(() => createDirtyProbeLayout({ slots: [{ slotId: 'a', blockOffset: 0 }], regions: { f32: 5 } }), /regions\.f32/);
  assertProbeError(() => createDirtyProbeLayout({ slots: [{ slotId: 'a', blockOffset: 0 }], regions: { f32: 'x' } }), /regions\.f32/);
  assertProbeError(() => createDirtyProbeLayout({ slots: [{ slotId: 'a', blockOffset: 0 }], regions: { f32: { base: -1, bytes: 4 } } }), /regions\.f32\.base/);
  assertProbeError(() => createDirtyProbeLayout({ slots: [{ slotId: 'a', blockOffset: 0 }], regions: { f32: { base: 0, bytes: evilToString() } } }), /regions\.f32\.bytes|could not be read/);
  assertProbeError(() => createDirtyProbeLayout({ slots: [{ slotId: 'a', blockOffset: 0 }], regions: { f32: { base: 1.5 } } }), /regions\.f32\.base/);
  assertProbeError(() => createDirtyProbeLayout({ slots: [{ slotId: 'a', blockOffset: 0 }], regions: { f32: { base: 0n } } }), /regions\.f32\.base/);
  assertProbeError(() => createDirtyProbeLayout({ slots: [{ slotId: 'a', blockOffset: 0 }], regions: 5 }), /regions must be an object/);
  // A null region entry and a minimal { base } region remain valid.
  const ok = createDirtyProbeLayout({ slots: [{ slotId: 'a', blockOffset: 0 }], regions: { f32: null, u32: { base: 0 } } });
  assert.deepEqual(ok.collectFromDirtyRanges([[0, 4]], []), ['a']);
});

test('sparse holes in descriptor slots and dirty ranges are rejected, never crash or fabricate', () => {
  assertProbeError(() => createDirtyProbeLayout({ slots: [,] }), /DirtyProbeLayout\[0\]|slot descriptor/);
  assertProbeError(() => createDirtyProbeLayout({ slots: [{ slotId: 'a', blockOffset: 0 }, ,] }), /slot descriptor/);
  assertProbeError(() => makeLayout().collectFromDirtyRanges([,]), /invalid range/);
  assertProbeError(() => makeLayout().collectFromDirtyRanges([[0, 4], ,]), /invalid range/);
  assertProbeError(() => makeLayout().collectFromSlotIndices([,]), /Slot index out of range/);
});

test('out buffers must be real arrays; null/undefined fall back to the default buffer', () => {
  assertProbeError(() => makeLayout().collectFromDirtyRanges([[0, 4]], null, { poolByteOffset: 0 }), /out must be an array/);
  assertProbeError(() => makeLayout().collectFromDirtyRanges([[0, 4]], 'x'), /out must be an array|required.*out|out/);
  assertProbeError(() => makeLayout().collectFromDirtyRanges([[0, 4]], Object.freeze([])), /could not be read|out/);
  assertProbeError(() => makeLayout().collectFromDirtyRanges([[0, 4]], new Int32Array(2)), /out must be an array/);
  assertProbeError(() => makeLayout().collectFromDirtyRanges([[0, 4]], new DataView(new ArrayBuffer(8))), /out must be an array/);
  assertProbeError(() => makeLayout().collectFromDirtyRanges([[0, 4]], { length: 0, poolByteOffset: -1 }), /poolByteOffset/);
  // A plain object in the out slot is the documented 2-arg options shorthand.
  assert.deepEqual(makeLayout().collectFromDirtyRanges([[0, 4]], { length: 0 }), ['a']);
  assertProbeError(() => makeLayout().collectFromSlotOps([[SET_F32, 0, 1]], 'x'), /out must be an array/);
  assertProbeError(() => makeLayout().collectFromSlotIndices([0], 42), /out must be an array/);
  // undefined out still uses the default buffer.
  assert.deepEqual(makeLayout().collectFromDirtyRanges([[0, 4]], undefined), ['a']);
});

test('slot-index inputs accept string names from the layout map, including __proto__/constructor', () => {
  const named = createDirtyProbeLayout({
    slotKey: 'name',
    slots: [
      { name: '__proto__', blockOffset: 0 },
      { name: 'constructor', blockOffset: 4 },
    ],
  });
  assert.deepEqual(named.collectFromSlotIndices(['__proto__'], []), ['__proto__']);
  assert.deepEqual(named.collectFromSlotIndices(['constructor'], []), ['constructor']);
  assert.deepEqual(named.collectChangedSlots(new Set(['__proto__']), []), ['__proto__']);
  const bySlotIds = createDirtyProbeLayout({
    slots: [{ blockOffset: 0 }, { blockOffset: 4 }],
    slotIds: ['__proto__', 'constructor'],
  });
  assert.deepEqual(bySlotIds.collectFromSlotIndices(new Set(['__proto__']), []), ['__proto__']);
  assert.deepEqual(bySlotIds.collectFromSlotIndices(new Set(['constructor']), []), ['constructor']);
  // No prototype pollution through names or region maps.
  assert.equal({}.polluted, undefined);
  const layout = makeLayout();
  const map = {};
  Object.defineProperty(map, '__proto__', { value: [[0, 4]], enumerable: true, configurable: true });
  assert.deepEqual(layout.collectFromRegionRangesMap(map, []), []);
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);
});

test('collectChangedSlots distinguishes slot-index arrays from range arrays honestly', () => {
  // [0, 1] as integer indices in range -> slot ids a, b.
  assert.deepEqual(makeLayout().collectChangedSlots([0, 1], []), ['a', 'b']);
  // [0, 4] cannot be slot indices (4 out of range) -> treated as a dirty range -> slot a.
  assert.deepEqual(makeLayout().collectChangedSlots([0, 4], []), ['a']);
  // Out-of-range index arrays still route to ranges and return [] rather than throwing slot errors.
  assert.deepEqual(makeLayout().collectChangedSlots([99, 100], []), []);
});

test('getState tolerates non-number timestamps by falling back to the total count, numbers delegate to countInWindow', () => {
  const tracker = createComponentProbeTracker();
  tracker.recordL3Fallback(100);
  tracker.recordL3Fallback(200);
  assert.equal(tracker.getState().l3EventsInWindow, 2);
  assert.equal(tracker.getState(undefined).l3EventsInWindow, 2);
  assert.equal(tracker.getState(null).l3EventsInWindow, 2);
  assert.equal(tracker.getState('later').l3EventsInWindow, 2);
  assert.equal(tracker.getState(Symbol('x')).l3EventsInWindow, 2);
  assert.equal(tracker.getState(10n).l3EventsInWindow, 2);
  assert.equal(tracker.getState(evilToString()).l3EventsInWindow, 2);
  assert.equal(tracker.getState(150).l3EventsInWindow, 1);
  assertProbeError(() => tracker.getState(NaN), /countInWindow/);
  assertProbeError(() => tracker.getState(Infinity), /countInWindow/);
});

test('tracker constructor validates an injected layout shape', () => {
  assertProbeError(() => createComponentProbeTracker({ layout: {} }), /layout must be/);
  assertProbeError(() => createComponentProbeTracker({ layout: 42 }), /layout must be/);
  assertProbeError(() => createComponentProbeTracker({ layout: { collectChangedSlots: 'x' } }), /layout must be/);
  const real = createComponentProbeTracker({ layout: makeLayout() });
  assert.deepEqual(real.probe([[0, 4]]), ['a']);
});

test('review round-1 P2 regressions: Float16Array absence, throwing length proxies, prefix-spoofed errors', () => {
  const lengthThrowingProxy = (error) => new Proxy([], {
    get(target, prop, receiver) {
      if (prop === 'length') throw error;
      return Reflect.get(target, prop, receiver);
    },
  });
  // (P2-1) Float16Array only exists on Node >= 22; the declared floor is Node 20.
  // Deleting the global must not turn the float-rejection paths into a raw
  // ReferenceError, and integer views must keep working.
  const savedFloat16 = globalThis.Float16Array;
  delete globalThis.Float16Array;
  try {
    assert.equal(typeof globalThis.Float16Array, 'undefined');
    assertProbeError(() => makeLayout().collectFromDirtyRanges(new Float64Array([0, 4])), /float typed arrays/);
    assertProbeError(() => makeLayout().collectFromSlotIndices(new Float64Array([0])), /float typed arrays/);
    assert.deepEqual(makeLayout().collectFromSlotIndices(new Uint32Array([0])), ['a']);
    assert.deepEqual(makeLayout().collectFromDirtyRanges(new Int32Array([0, 4])), ['a']);
  } finally {
    if (savedFloat16) globalThis.Float16Array = savedFloat16;
  }
  // (P2-2a) Constructor slotCount read of a length-throwing array proxy.
  assertProbeError(() => createDirtyProbeLayout({ slots: lengthThrowingProxy(new Error('BOOM')) }), /slot count could not be read/);
  assertProbeError(() => createDirtyProbeLayout({ slots: lengthThrowingProxy(new RangeError('collectFromDirtyRanges: BOOM')) }), /slot count could not be read/);
  // (P2-2b) Tracker layout construction through the same proxy.
  assertProbeError(() => createComponentProbeTracker({ slots: lengthThrowingProxy(new Error('BOOM')) }), /slot count could not be read/);
  // (P2-2c) Out buffers whose length get throws, across the collect entry points.
  assertProbeError(() => makeLayout().collectFromDirtyRanges([[0, 4]], lengthThrowingProxy(new Error('BOOM'))), /out could not be read/);
  assertProbeError(() => makeLayout().collectFromSlotIndices([0], lengthThrowingProxy(new Error('BOOM'))), /out could not be read/);
  assertProbeError(() => makeLayout().collectChangedSlots([0], lengthThrowingProxy(new Error('BOOM'))), /out could not be read/);
  assertProbeError(() => makeLayout().collectFromSlotOps([[1, 0, 1]], lengthThrowingProxy(new Error('BOOM'))), /out could not be read/);
  // Prefix spoofing: a hostile getter that mimics an own probe error message
  // must be wrapped, never rethrown verbatim.
  const spoofedOps = { get ops() { throw new Error('collectFromSlotOps: BOOM'); } };
  const spoofedError = assertProbeError(() => makeLayout().collectFromSlotOps(spoofedOps, []), /could not be read/);
  assert.notEqual(spoofedError.message, 'collectFromSlotOps: BOOM');
  const spoofedType = { get changedSlotIndices() { throw new TypeError('collectFromSlotOps: BOOM'); } };
  assertProbeError(() => createComponentProbeTracker({ layout: makeLayout() }).probe(spoofedType), /could not be read/);
});

test('probe() without a layout rejects non-iterable and sparse inputs honestly', () => {
  const tracker = createComponentProbeTracker();
  assert.deepEqual(tracker.probe([]), EMPTY_PROBE_RESULT);
  assertProbeError(() => tracker.probe(42), /probe: expected an iterable/);
  assertProbeError(() => tracker.probe(true), /probe: expected an iterable/);
  assertProbeError(() => tracker.probe(Symbol('x')), /probe: expected an iterable/);
  assertProbeError(() => tracker.probe({ get changedSlotIndices() { throw new Error('BOOM'); } }), /probe input|could not be read/);
});

test('valid documented behavior is preserved: ops forms, region maps, patches and empty probes', () => {
  const layout = makeLayout();
  assert.deepEqual(layout.collectFromSlotOps([[SET_F32, 0, 1.5]], [], { coordinateSpace: 'instance-block' }), ['a']);
  assert.deepEqual(layout.collectFromSlotOps([{ op: SET_F32, index: 1 }], [], { coordinateSpace: 'instance-block' }), ['b']);
  assert.deepEqual(layout.collectFromSlotOps([[APPLY_STATE_PATCH, [[0, 'f32', 1]]]]), ['a']);
  assert.deepEqual(layout.collectFromSlotOps([[APPLY_STATE_PATCH, 0, [[4, 'f32', 1]]]]), ['b']);
  assert.deepEqual(layout.collectFromSlotOps([{ op: APPLY_STATE_PATCH, baseByteOffset: 0, patches: [[4, 'f32', 1]] }]), ['b']);
  assert.deepEqual(layout.collectFromSlotOps([{ op: 999999 }]), []);
  assert.deepEqual(layout.collectFromDirtyRanges([[0, 4]], { poolByteOffset: 0 }), ['a']);
  assert.deepEqual(layout.collectFromDirtyRanges([[16, 20]], { poolByteOffset: 16 }), ['a']);
  const regionLayout = createDirtyProbeLayout({
    regions: { f32: { base: 0, bytes: 8 } },
    slots: [{ slotId: 'a', blockOffset: 0, fieldType: 'f32' }],
  });
  assert.deepEqual(regionLayout.collectFromRegionRanges('f32', [[0, 4]], []), ['a']);
  assert.deepEqual(regionLayout.collectFromRegionRanges(1, [[0, 4]], []), ['a']);
  assert.deepEqual(regionLayout.collectFromRegionRangesMap({ f32: [[0, 4]] }, []), ['a']);
  // Map inputs are unsupported (not a plain region map) and collect nothing.
  assert.deepEqual(makeLayout().collectFromRegionRangesMap(new Map([['f32', [[0, 4]]]]), []), []);
  // Iterator range inputs keep working.
  assert.deepEqual(makeLayout().collectFromDirtyRanges(new Set([[0, 4]]), []), ['a']);
  assert.deepEqual(makeLayout().collectFromDirtyRanges((function* () { yield [4, 8]; })(), []), ['b']);
  // getSlotId / -0 handling.
  assert.equal(makeLayout().getSlotId(0), 'a');
  assert.equal(makeLayout().getSlotId(-0), 'a');
  assert.deepEqual(makeLayout().collectFromSlotIndices([-0], []), ['a']);
  assert.deepEqual(makeLayout().collectFromDirtyRanges([[-0, 4]], []), ['a']);
});
