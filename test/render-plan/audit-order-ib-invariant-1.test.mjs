import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFieldSubmissions,
  buildOrderIb,
  buildPackedSubmissions,
  computePackedByteOffset,
  computePoolSlotByteOffset,
  diffOrderIndex,
  resolveInstanceStride,
  resolveSlotSpan,
  validateStride,
} from '../../src/render-plan/order-ib.mjs';

// Public-contract hardening invariants: hostile inputs (throwing getters/proxies,
// throwing Symbol.toPrimitive, BigInt/Symbol/null-prototype values, -0, non-finite
// numbers, null opts) must fail closed with the documented TypeError/RangeError
// classes, never leak the raw getter/coercion error. Valid behavior is unchanged.

function hostile() {
  return {
    [Symbol.toPrimitive]() { throw new Error('toPrimitive boom'); },
    valueOf() { throw new Error('valueOf boom'); },
    toString() { throw new Error('toString boom'); },
  };
}

function withGetter(obj, key, fn) {
  Object.defineProperty(obj, key, { get: fn, enumerable: true, configurable: true });
  return obj;
}

function vecPlan() {
  return { commands: [{ kind: 'instanced', programFamily: 'vec-a', count: 1, instanceIndices: [5] }] };
}

function assertClosed(fn, label) {
  assert.throws(
    fn,
    (err) => err instanceof TypeError || err instanceof RangeError,
    label,
  );
}

test('stride helpers fail closed on hostile values instead of leaking coercion errors', () => {
  assertClosed(() => validateStride(hostile()), 'validateStride hostile');
  assertClosed(() => validateStride(new Proxy({}, { get() { throw new Error('proxy get'); } })), 'validateStride proxy');
  assertClosed(() => validateStride(Object.create(null)), 'validateStride null-prototype');
  assertClosed(() => validateStride(Symbol('stride')), 'validateStride symbol');
  assertClosed(() => validateStride(208n), 'validateStride bigint');

  assertClosed(() => resolveSlotSpan(hostile()), 'resolveSlotSpan hostile maxStride');
  assertClosed(() => resolveSlotSpan(Symbol('span')), 'resolveSlotSpan symbol maxStride');
  assertClosed(() => resolveSlotSpan(208n), 'resolveSlotSpan bigint maxStride');
  assertClosed(() => resolveSlotSpan('208'), 'resolveSlotSpan string maxStride');
  assertClosed(() => resolveSlotSpan(NaN), 'resolveSlotSpan NaN maxStride');
  assertClosed(() => resolveSlotSpan(Infinity), 'resolveSlotSpan Infinity maxStride');
  assertClosed(() => resolveSlotSpan(-1), 'resolveSlotSpan negative maxStride');
  assertClosed(() => resolveSlotSpan(1.5), 'resolveSlotSpan fractional maxStride');

  assertClosed(() => resolveInstanceStride(hostile()), 'resolveInstanceStride hostile family');
  assertClosed(() => resolveInstanceStride(4n), 'resolveInstanceStride bigint family');
});

test('opts getters and null/non-object opts fail closed across helpers', () => {
  assertClosed(() => resolveSlotSpan(208, { get slotSpan() { throw new Error('slotSpan boom'); } }), 'resolveSlotSpan opts getter');
  assertClosed(() => resolveSlotSpan(208, null), 'resolveSlotSpan null opts');
  assertClosed(() => resolveSlotSpan(208, 42), 'resolveSlotSpan numeric opts');

  assertClosed(() => validateStride(208, { get maxStride() { throw new Error('maxStride boom'); } }), 'validateStride opts getter');
  assertClosed(() => validateStride(208, null), 'validateStride null opts');

  assertClosed(() => resolveInstanceStride('vec-a', { get vecStride() { throw new Error('vecStride boom'); } }), 'resolveInstanceStride vecStride getter');
  assertClosed(() => resolveInstanceStride('vec-a', null), 'resolveInstanceStride null opts');

  assertClosed(() => computePoolSlotByteOffset(0, 1, 208, { get maxBufferBytes() { throw new Error('maxBufferBytes boom'); } }), 'computePool maxBufferBytes getter');
  assertClosed(() => computePoolSlotByteOffset(0, 1, 208, null), 'computePool null opts');
  assertClosed(() => computePackedByteOffset(1, 128, { get byteStart() { throw new Error('byteStart boom'); } }), 'computePacked byteStart getter');
  assertClosed(() => computePackedByteOffset(1, 128, null), 'computePacked null opts');

  // Valid behavior survives an explicit-undefined opts.
  assert.equal(resolveSlotSpan(208, undefined), 256);
  assert.equal(validateStride(208, undefined), 208);
  assert.equal(computePoolSlotByteOffset(0, 1, 208, undefined), 208);
});

test('offset helpers reject BigInt bases and normalize -0 bases to +0', () => {
  assertClosed(() => computePoolSlotByteOffset(0n, 1, 208), 'computePool bigint base');
  assertClosed(() => computePoolSlotByteOffset(0, 1n, 208), 'computePool bigint index');
  assertClosed(() => computePoolSlotByteOffset(0, 1, 208n), 'computePool bigint stride');
  assertClosed(() => computePackedByteOffset(1n, 128), 'computePacked bigint index');
  assertClosed(() => computePackedByteOffset(1, 128, { byteStart: 8n }), 'computePacked bigint byteStart');

  const pool = computePoolSlotByteOffset(-0, 1, 208);
  assert.equal(pool, 208);
  assert.equal(Object.is(pool, -0), false);
  const packed = computePackedByteOffset(-0, 128, { byteStart: -0 });
  assert.equal(packed, 0);
  assert.equal(Object.is(packed, -0), false);
  const packedBase = computePackedByteOffset(0, 128, { byteStart: -0 });
  assert.equal(Object.is(packedBase, -0), false);
});

test('buildOrderIb fails closed on hostile plan/command/opts access', () => {
  assertClosed(() => buildOrderIb(withGetter({}, 'commands', () => { throw new Error('commands boom'); })), 'plan.commands getter');
  const kindHostile = { programFamily: 'vec-a', instanceIndices: [1] };
  withGetter(kindHostile, 'kind', () => { throw new Error('kind boom'); });
  assertClosed(() => buildOrderIb({ commands: [kindHostile] }), 'command.kind getter');

  const indicesHostile = { kind: 'instanced', programFamily: 'vec-a' };
  withGetter(indicesHostile, 'instanceIndices', () => { throw new Error('instanceIndices boom'); });
  assertClosed(() => buildOrderIb({ commands: [indicesHostile] }), 'command.instanceIndices getter');

  const countHostile = { kind: 'instanced', programFamily: 'vec-a', instanceIndices: [1] };
  withGetter(countHostile, 'count', () => { throw new Error('count boom'); });
  assertClosed(() => buildOrderIb({ commands: [countHostile] }), 'command.count getter');

  const wordsHostile = { kind: 'instanced', programFamily: 'vec-a', instanceIndices: [1] };
  withGetter(wordsHostile, 'batchKeyWords', () => { throw new Error('batchKeyWords boom'); });
  assertClosed(() => buildOrderIb({ commands: [wordsHostile] }), 'command.batchKeyWords getter');

  assertClosed(() => buildOrderIb({ commands: [{ kind: hostile(), programFamily: 'vec-a', instanceIndices: [1] }] }), 'hostile kind');
  assertClosed(() => buildOrderIb({ commands: [{ kind: 'instanced', programFamily: 'vec-a', count: hostile(), instanceIndices: [1] }] }), 'hostile count');
  assertClosed(() => buildOrderIb({ commands: [{ kind: 'instanced', programFamily: 'vec-a', instanceIndices: [hostile()] }] }), 'hostile slot id');
  assertClosed(() => buildOrderIb({ commands: [{ kind: 'instanced', programFamily: 'vec-a', instanceIndices: [1n] }] }), 'bigint slot id');

  assertClosed(() => buildOrderIb(vecPlan(), { get stride() { throw new Error('stride boom'); } }), 'opts.stride getter');
  assertClosed(() => buildOrderIb(vecPlan(), { strideResolver() { throw new Error('resolver boom'); } }), 'throwing strideResolver');
  assertClosed(() => buildOrderIb(vecPlan(), { strideResolver: () => hostile() }), 'hostile strideResolver result');
  assertClosed(() => buildOrderIb(vecPlan(), { get poolSlotIndexResolver() { throw new Error('resolver boom'); } }), 'opts.poolSlotInstanceResolver getter');
  assertClosed(() => buildOrderIb(vecPlan(), { poolSlotIndexResolver() { throw new Error('resolver boom'); } }), 'throwing poolSlotIndexResolver');
  assertClosed(() => buildOrderIb(vecPlan(), { poolSlotIndexResolver: () => hostile() }), 'hostile pool resolver result');
  assertClosed(() => buildOrderIb(vecPlan(), {
    poolSlotIndexResolver: new Proxy({}, { get() { throw new Error('proxy boom'); } }),
  }), 'proxy poolSlotIndexResolver');
  assertClosed(() => buildOrderIb(vecPlan(), { get baseByteOffset() { throw new Error('base boom'); } }), 'opts.baseByteOffset getter');
  assertClosed(() => buildOrderIb(vecPlan(), { get packedBaseByteOffset() { throw new Error('packedBase boom'); } }), 'opts.packedBaseByteOffset getter');
  assertClosed(() => buildOrderIb(vecPlan(), { get slotSpan() { throw new Error('slotSpan boom'); } }), 'opts.slotSpan getter');
  assertClosed(() => buildOrderIb(vecPlan(), { get maxBufferBytes() { throw new Error('maxBufferBytes boom'); } }), 'opts.maxBufferBytes getter');

  // Valid plans still build, and -0 pool/packed bases normalize instead of leaking -0.
  const shifted = buildOrderIb(vecPlan(), { baseByteOffset: -0, packedBaseByteOffset: -0 });
  assert.equal(shifted.poolBaseByteOffset, 0);
  assert.equal(Object.is(shifted.poolBaseByteOffset, -0), false);
  assert.equal(Object.is(shifted.packedBaseByteOffset, -0), false);
  assert.equal(buildOrderIb(vecPlan()).count, 1);
});

test('buildOrderIb normalizes -0 slot ids to canonical +0', () => {
  const ib = buildOrderIb({ commands: [{ kind: 'instanced', programFamily: 'vec-a', instanceIndices: [-0] }] });
  assert.equal(ib.slotRange.has(0), true);
  assert.deepEqual(ib.slotRange.get(0), [0, 0, 208]);
  assert.deepEqual(Array.from(ib.orderIndex), [0]);
  assert.equal(Object.is(ib.orderIndex[0], -0), false);
});

test('buildOrderIb does not mutate the input plan or alias its batchKeyWords', () => {
  const cmd = { kind: 'instanced', programFamily: 'vec-a', instanceIndices: [3, 1], batchKeyWords: [9, 9, 9, 9] };
  const plan = { commands: [cmd] };
  const ib = buildOrderIb(plan);
  assert.deepEqual(cmd.instanceIndices, [3, 1]);
  assert.deepEqual(cmd.batchKeyWords, [9, 9, 9, 9]);
  assert.deepEqual(ib.runs[0].batchKeyWords, [9, 9, 9]);
  ib.runs[0].batchKeyWords[0] = 999;
  assert.equal(cmd.batchKeyWords[0], 9);
});

test('diffOrderIndex fails closed on hostile sequences and opts', () => {
  assertClosed(() => diffOrderIndex([hostile()], [1]), 'hostile prev element');
  assertClosed(() => diffOrderIndex([1], [hostile()]), 'hostile next element');
  assertClosed(() => diffOrderIndex([1n], [1]), 'bigint prev element');
  assertClosed(() => diffOrderIndex([1], [1], { get bytesOnly() { throw new Error('bytesOnly boom'); } }), 'opts.bytesOnly getter');

  const throwingLength = new Proxy([1, 2], {
    get(target, prop) {
      if (prop === 'length') throw new Error('length boom');
      return target[prop];
    },
  });
  assertClosed(() => diffOrderIndex(throwingLength, [1, 2]), 'proxy length getter');

  const elementGetter = [1, 2];
  withGetter(elementGetter, '0', () => { throw new Error('element boom'); });
  assertClosed(() => diffOrderIndex(elementGetter, [1, 2]), 'element getter');

  // -0 and +0 are the same u32 slot id: no change range, no input mutation.
  assert.deepEqual(diffOrderIndex([-0], [0]), []);
  const a = [1, 2, 3];
  const b = [1, 9, 3];
  assert.deepEqual(diffOrderIndex(a, b), [{ start: 1, end: 2, byteStart: 4, byteEnd: 8 }]);
  assert.deepEqual(a, [1, 2, 3]);
  assert.deepEqual(b, [1, 9, 3]);
  assert.deepEqual(diffOrderIndex(null, undefined), []);
});

test('buildPackedSubmissions fails closed on hostile dirty ranges, opts and ib access', () => {
  const ib = buildOrderIb(vecPlan());

  const entry = { ranges: [[0, 4]] };
  withGetter(entry, 'slotId', () => { throw new Error('slotId boom'); });
  assertClosed(() => buildPackedSubmissions(ib, [entry]), 'entry.slotId getter');

  assertClosed(() => buildPackedSubmissions(ib, [[0, 4]], { get slotId() { throw new Error('slotId boom'); } }), 'opts.slotId getter');
  assertClosed(() => buildPackedSubmissions(ib, [{ slotId: 5, ranges: [[0, 4]] }], { get coordinateSpace() { throw new Error('cs boom'); } }), 'opts.coordinateSpace getter');
  assertClosed(() => buildPackedSubmissions(ib, [{ slotId: 5, ranges: [[0, 4]] }], { get poolByteOffset() { throw new Error('poolByteOffset boom'); } }), 'opts.poolByteOffset getter');
  assertClosed(() => buildPackedSubmissions(ib, [{ slotId: 5, ranges: [[0, 4]] }], { get maxBufferBytes() { throw new Error('maxBufferBytes boom'); } }), 'opts.maxBufferBytes getter');

  const poolEntry = { slotId: 5, ranges: [[0, 4]] };
  withGetter(poolEntry, 'poolByteOffset', () => { throw new Error('poolByteOffset boom'); });
  assertClosed(() => buildPackedSubmissions(ib, [poolEntry]), 'entry.poolByteOffset getter');

  const range = {};
  withGetter(range, 'start', () => { throw new Error('start boom'); });
  Object.defineProperty(range, 'end', { value: 4, enumerable: true });
  assertClosed(() => buildPackedSubmissions(ib, [{ slotId: 5, ranges: [range] }]), 'range.start getter');

  assertClosed(() => buildPackedSubmissions(ib, new Map([[hostile(), [[0, 4]]]])), 'hostile Map slotId key');
  assertClosed(() => buildPackedSubmissions(ib, [{ slotId: 5, ranges: [[0n, 4]] }]), 'bigint range bound');
  assertClosed(() => buildPackedSubmissions(ib, [{ slotId: 5, ranges: [[0, NaN]] }]), 'NaN range bound');
  assertClosed(() => buildPackedSubmissions(ib, [{ slotId: 5, ranges: [[0, Infinity]] }]), 'Infinity range bound');

  const badIb = { slotRange: new Map(), slotToPack: new Map() };
  withGetter(badIb, 'runs', () => { throw new Error('runs boom'); });
  assertClosed(() => buildPackedSubmissions(badIb, []), 'ib.runs getter');

  // Valid mappings are unchanged, and -0 range bounds normalize to +0 byte offsets.
  assert.deepEqual(buildPackedSubmissions(ib, [{ slotId: 5, ranges: [[-0, 4]] }]), [
    { byteOffset: 0, byteLength: 4, start: 0, end: 4 },
  ]);
  assert.equal(Object.is(buildPackedSubmissions(ib, [{ slotId: 5, ranges: [[-0, 4]] }])[0].byteOffset, -0), false);
});

test('buildPackedSubmissions rejects prototype-pollution keys without polluting', () => {
  const ib = buildOrderIb(vecPlan());
  assertClosed(() => buildPackedSubmissions(ib, JSON.parse('{"__proto__":[[0,4]]}')), '__proto__ dirty key');
  assertClosed(() => buildPackedSubmissions(ib, { constructor: [[0, 4]] }), 'constructor dirty key');
  assertClosed(() => buildPackedSubmissions(ib, { prototype: [[0, 4]] }), 'prototype dirty key');
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);
});

test('buildFieldSubmissions fails closed on hostile descriptors, tuples and opts', () => {
  const descriptor = { stride: 208 };
  withGetter(descriptor, 'packIndex', () => { throw new Error('packIndex boom'); });
  assertClosed(() => buildFieldSubmissions(descriptor, [[0, 4]]), 'descriptor.packIndex getter');

  const strideDescriptor = {};
  withGetter(strideDescriptor, 'stride', () => { throw new Error('stride boom'); });
  assertClosed(() => buildFieldSubmissions(strideDescriptor, [[0, 4]]), 'descriptor.stride getter');

  const tuple = [0, 0, 208];
  withGetter(tuple, '0', () => { throw new Error('tuple element boom'); });
  assertClosed(() => buildFieldSubmissions(tuple, [[0, 4]]), 'tuple element getter');

  const lengthProxy = new Proxy([0, 0, 208], {
    get(target, prop) {
      if (prop === 'length') throw new Error('length boom');
      return target[prop];
    },
  });
  assertClosed(() => buildFieldSubmissions(lengthProxy, [[0, 4]]), 'tuple length getter');

  assertClosed(() => buildFieldSubmissions(3, [[0, 4]], { get stride() { throw new Error('stride boom'); } }), 'opts.stride getter');
  assertClosed(() => buildFieldSubmissions([hostile(), 0, 208], [[0, 4]]), 'hostile tuple element');

  const ibLikeHostile = {};
  withGetter(ibLikeHostile, 'slotRange', () => { throw new Error('slotRange boom'); });
  assertClosed(() => buildFieldSubmissions(ibLikeHostile, [[0, 4]]), 'ib-like slotRange getter');

  // Valid legacy descriptors still map to packed addresses.
  assert.deepEqual(buildFieldSubmissions([1, 1456, 208], [[0, 16]], { slotId: 7 }), [
    { byteOffset: 208, byteLength: 16, start: 208, end: 224, instanceOffset: 1, slotId: 7, stride: 208 },
  ]);
  assert.equal(buildFieldSubmissions(3, [[0, 4]], { stride: 128 })[0].byteOffset, 3 * 128);
});
