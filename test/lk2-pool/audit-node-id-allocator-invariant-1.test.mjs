import test from 'node:test';
import assert from 'node:assert/strict';

import {
  NodeIdAllocator,
  NodeIdRangeExhaustedError,
  StaleBlockError,
  createNodeIdAllocator,
  writeNodeIdsSlot,
} from '../../src/lk2-pool/node-id-allocator.mjs';

// M1158 invariant hardening: hostile-input contract for the public surface of
// node-id-allocator. Every case below pins a documented invariant:
//  - validation errors are always TypeError/RangeError with controlled text
//    (never a raw TypeError from template interpolation of a hostile value),
//  - option/handle fields are read exactly once through own-property
//    descriptors, so throwing getters, revoked-shape proxies and
//    flip-on-second-read getters cannot leak ad-hoc errors or smuggle a
//    mismatched identity past the freeBlock guard,
//  - a failed free/allocate never mutates pool state,
//  - snapshots returned by findBlock/blocksOf/listBlocks are frozen, so a
//    caller cannot rewrite identity fields after minting.

function fakeRevoked(target) {
  const boom = () => { throw new TypeError('revoked-proxy'); };
  return new Proxy(target, {
    get: boom, set: boom, has: boom, ownKeys: boom,
    getOwnPropertyDescriptor: boom, defineProperty: boom,
    deleteProperty: boom, getPrototypeOf: boom, setPrototypeOf: boom,
    isExtensible: boom, preventExtensions: boom, apply: boom, construct: boom,
  });
}

function throwingGetterObject(entries) {
  const obj = {};
  for (const [key, err] of Object.entries(entries)) {
    Object.defineProperty(obj, key, { get() { throw err; } });
  }
  return obj;
}

test('M1158-1: invalid ownerId values never leak hostile toString/Symbol.toPrimitive errors', () => {
  const allocator = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  const badToString = { toString() { throw new TypeError('boom-ts'); } };
  const badPrimitive = { [Symbol.toPrimitive]() { throw new TypeError('boom-prim'); } };
  const isControlled = (err) => err instanceof TypeError && !String(err.message).startsWith('boom-');
  for (const bad of [badToString, badPrimitive, Symbol('owner'), 10n, {}, [], null]) {
    assert.throws(() => allocator.allocateBlock(bad, 1), isControlled);
    assert.throws(() => allocator.freeAll(bad), isControlled);
    assert.throws(() => allocator.blocksOf(bad), isControlled);
    assert.throws(() => allocator.owns(bad, 256), isControlled);
    assert.throws(() => allocator.ownsInBlock(bad, 256, 256), isControlled);
  }
  assert.equal(allocator.activeBlockCount, 0, 'rejected owners allocate nothing');
});

test('M1158-2: invalid numeric options render a controlled RangeError (no Symbol/BigInt/hostile interpolation leak)', () => {
  const hostile = { toString() { throw new TypeError('boom-ts'); } };
  for (const bad of [Symbol('x'), 256n, hostile, { valueOf() { throw new TypeError('boom-vo'); } }]) {
    assert.throws(() => createNodeIdAllocator({ alignTo: bad }), RangeError);
    assert.throws(() => createNodeIdAllocator({ minBaseId: bad }), RangeError);
    assert.throws(() => createNodeIdAllocator({ maxNodeId: bad }), RangeError);
    assert.throws(() => createNodeIdAllocator({ defaultBlockSize: bad }), RangeError);
  }
  const allocator = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  for (const bad of [Symbol('x'), 5n, hostile, NaN, Infinity, -Infinity, -0, 1.5, '5', null, true]) {
    assert.throws(() => allocator.allocateBlock('o', bad), RangeError);
    assert.throws(() => allocator.allocateBlock('o', 1, bad === null || bad === true ? bad : 1), bad === null || bad === true ? TypeError : RangeError);
  }
  assert.throws(() => allocator.allocateBlock('o', 1, { alignTo: hostile }), RangeError);
  assert.equal(allocator.activeBlockCount, 0);
});

test('M1158-3: constructor reads each option field exactly once', () => {
  const counts = { alignTo: 0, minBaseId: 0, maxNodeId: 0, maxNodeBaseId: 0, defaultBlockSize: 0 };
  const options = {};
  const values = { alignTo: 256, minBaseId: 1, maxNodeId: 65536, maxNodeBaseId: 123, defaultBlockSize: 0 };
  for (const key of Object.keys(values)) {
    Object.defineProperty(options, key, { get() { counts[key] += 1; return values[key]; } });
  }
  const allocator = createNodeIdAllocator(options);
  assert.equal(allocator.alignTo, 256);
  assert.equal(allocator.maxNodeId, 65536);
  assert.deepEqual(counts, { alignTo: 1, minBaseId: 1, maxNodeId: 1, maxNodeBaseId: 0, defaultBlockSize: 1 },
    'maxNodeBaseId is only consulted when maxNodeId is absent, and every consulted field is read once');
});

test('M1158-4: allocateBlock reads option alignTo/exactSpan exactly once', () => {
  const allocator = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  let alignReads = 0;
  let exactReads = 0;
  const options = {};
  Object.defineProperty(options, 'alignTo', { get() { alignReads += 1; return 512; } });
  Object.defineProperty(options, 'exactSpan', { get() { exactReads += 1; return true; } });
  const block = allocator.allocateBlock('o', 10, options);
  assert.equal(block.alignTo, 512);
  assert.equal(block.span, 10, 'exactSpan honoured');
  assert.equal(alignReads, 1);
  assert.equal(exactReads, 1);
});

test('M1158-5: throwing option getters surface as TypeError with a controlled message, never the raw getter error', () => {
  const cases = [
    () => createNodeIdAllocator(throwingGetterObject({ alignTo: new TypeError('boom-align') })),
    () => createNodeIdAllocator(throwingGetterObject({ minBaseId: new TypeError('boom-min') })),
    () => createNodeIdAllocator(throwingGetterObject({ maxNodeId: new TypeError('boom-max') })),
    () => createNodeIdAllocator(throwingGetterObject({ defaultBlockSize: new TypeError('boom-def') })),
  ];
  for (const fn of cases) {
    assert.throws(fn, (err) => err instanceof TypeError && !String(err.message).startsWith('boom-'));
  }
  const allocator = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  assert.throws(() => allocator.allocateBlock('o', 1, throwingGetterObject({ alignTo: new TypeError('boom-ao') })), TypeError);
  assert.throws(() => allocator.allocateBlock('o', 1, throwingGetterObject({ exactSpan: new TypeError('boom-ex') })), TypeError);
  assert.equal(allocator.activeBlockCount, 0, 'failed option reads allocate nothing');
});

test('M1158-6: option objects that cannot be inspected fail closed with TypeError', () => {
  assert.throws(() => createNodeIdAllocator(fakeRevoked({ alignTo: 256 })), TypeError);
  const tagged = { alignTo: 256 };
  Object.defineProperty(tagged, Symbol.toStringTag, { get() { throw new TypeError('boom-tag'); } });
  assert.throws(() => createNodeIdAllocator(tagged), TypeError);
  const allocator = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  assert.throws(() => allocator.allocateBlock('o', 1, fakeRevoked({ alignTo: 256 })), TypeError);
  assert.equal(allocator.activeBlockCount, 0);
});

test('M1158-7: inherited and class accessors still resolve (own-absent falls back to the prototype chain)', () => {
  const proto = {};
  Object.defineProperty(proto, 'alignTo', { get() { return 64; } });
  Object.defineProperty(proto, 'maxNodeId', { get() { return 4096; } });
  const fromProto = createNodeIdAllocator(Object.create(proto));
  assert.equal(fromProto.alignTo, 64);
  assert.equal(fromProto.maxNodeId, 4096);

  class OptionsShape {
    constructor() { this.alignTo = 128; }
    get maxNodeId() { return 8192; }
  }
  const fromClass = createNodeIdAllocator(new OptionsShape());
  assert.equal(fromClass.alignTo, 128);
  assert.equal(fromClass.maxNodeId, 8192);

  // An own undefined value does not fall through to the prototype, matching
  // the original `options.field === undefined` defaulting rule only when the
  // own field is absent/undefined-valued data or an accessor returning
  // undefined; verify a plain own value still wins over the prototype.
  const shadowed = Object.create(proto);
  Object.defineProperty(shadowed, 'alignTo', { value: 32 });
  assert.equal(createNodeIdAllocator(shadowed).alignTo, 32);

  // allocateBlock options inherit the same rule.
  const allocator = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  class AllocOptions { get alignTo() { return 512; } }
  assert.equal(allocator.allocateBlock('o', 1, new AllocOptions()).alignTo, 512);
});

test('M1158-8: freeBlock object form with throwing own getters fails with TypeError and frees nothing', () => {
  const allocator = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  const handle = allocator.allocateBlock('o', 10);

  const boomOwner = {};
  Object.defineProperty(boomOwner, 'ownerId', { get() { throw new TypeError('boom-owner'); } });
  Object.defineProperty(boomOwner, 'baseId', { value: handle.baseId });
  assert.throws(() => allocator.freeBlock(boomOwner), TypeError);
  assert.equal(allocator.owns('o', handle.baseId), true);

  const boomBase = { ownerId: 'o' };
  Object.defineProperty(boomBase, 'baseId', { get() { throw new TypeError('boom-base'); } });
  Object.defineProperty(boomBase, 'nodeCount', { value: handle.nodeCount });
  assert.throws(() => allocator.freeBlock(boomBase), TypeError);
  assert.equal(allocator.owns('o', handle.baseId), true);

  // getOwnPropertyDescriptor itself throws (proxy trap): fail closed.
  const gopdBoom = new Proxy({ ownerId: 'o', baseId: handle.baseId }, {
    getOwnPropertyDescriptor(target, key) {
      if (key === 'nodeCount') throw new TypeError('boom-gopd');
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  assert.throws(() => allocator.freeBlock(gopdBoom), TypeError);
  assert.equal(allocator.owns('o', handle.baseId), true);

  assert.throws(() => allocator.freeBlock(fakeRevoked({ ownerId: 'o', baseId: handle.baseId })), TypeError);
  assert.equal(allocator.owns('o', handle.baseId), true);
  assert.equal(allocator.activeBlockCount, 1);
});

test('M1158-9: freeBlock shape getters that throw during identity verification are StaleBlockError, block survives', () => {
  const allocator = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  const handle = allocator.allocateBlock('o', 10);
  const shape = { ownerId: 'o', baseId: handle.baseId, span: handle.span, alignTo: handle.alignTo };
  Object.defineProperty(shape, 'nodeCount', { get() { throw new TypeError('boom-nodeCount'); } });
  assert.throws(() => allocator.freeBlock(shape), StaleBlockError);
  assert.equal(allocator.owns('o', handle.baseId), true, 'live block untouched by hostile shape');
  assert.equal(allocator.freeBlock(handle).freed, true);
});

test('M1158-10: freeBlock reads object-form ownerId/baseId exactly once (flip getters cannot smuggle identity)', () => {
  const allocator = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  const handle = allocator.allocateBlock('o', 10);
  let ownerReads = 0;
  let baseReads = 0;
  const flip = { nodeCount: handle.nodeCount, span: handle.span, alignTo: handle.alignTo };
  Object.defineProperty(flip, 'ownerId', { get() { ownerReads += 1; return ownerReads === 1 ? 'o' : 'evil'; } });
  Object.defineProperty(flip, 'baseId', { get() { baseReads += 1; return handle.baseId; } });
  // The claim values are threaded into identity verification, so each field
  // is read exactly once in total; the hand-built shape still fails the
  // snapshot-token check and frees nothing.
  assert.throws(() => allocator.freeBlock(flip), StaleBlockError);
  assert.equal(ownerReads, 1, 'ownerId is read exactly once, threaded claim-to-identity');
  assert.equal(baseReads, 1, 'baseId is read exactly once, threaded claim-to-identity');
  assert.equal(allocator.owns('o', handle.baseId), true);
});

test('M1158-11: owns() never throws for unreadable nodeId wrappers and keeps the ownerId check first', () => {
  const allocator = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  const handle = allocator.allocateBlock('o', 10);
  const throwingNodeId = {};
  Object.defineProperty(throwingNodeId, 'nodeId', { get() { throw new TypeError('boom-node'); } });
  assert.equal(allocator.owns('o', throwingNodeId), false);
  assert.equal(allocator.owns('o', fakeRevoked({ nodeId: handle.baseId })), false);
  // Invalid ownerId still wins over the nodeId read (documented order:
  // assertOwnerId runs before nodeId is touched).
  assert.throws(() => allocator.owns(null, throwingNodeId), TypeError);
  assert.throws(() => allocator.owns({}, handle.baseId), TypeError);
  // Plain wrapper objects keep working.
  assert.equal(allocator.owns('o', { nodeId: handle.baseId }), true);
  assert.equal(allocator.owns('o', { nodeId: handle.baseId + 1 }), true);
});

test('M1158-12: snapshots from findBlock/blocksOf/listBlocks are frozen against caller mutation', () => {
  const allocator = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  const handle = allocator.allocateBlock('o', 10);
  for (const snap of [allocator.findBlock(handle.baseId), allocator.blocksOf('o')[0], allocator.listBlocks()[0]]) {
    assert.equal(Object.isFrozen(snap), true);
    assert.throws(() => { snap.baseId = 999999; }, TypeError);
    assert.throws(() => { snap.ownerId = 'evil'; }, TypeError);
    assert.throws(() => { snap.nodeCount = 1; }, TypeError);
  }
  assert.equal(allocator.owns('o', handle.baseId), true, 'internal record unaffected by snapshot mutation attempts');
  assert.equal(allocator.freeBlock(allocator.blocksOf('o')[0]).freed, true, 'frozen live snapshot still frees exactly once');
});

test('M1158-13: error constructors tolerate hostile info objects', () => {
  const exhaustedInfo = {};
  Object.defineProperty(exhaustedInfo, 'nodeCount', { get() { throw new TypeError('boom-info'); } });
  const exhausted = new NodeIdRangeExhaustedError('capacity', exhaustedInfo);
  assert.equal(exhausted.code, 'NODE_ID_RANGE_EXHAUSTED');
  assert.equal(exhausted.nodeCount, undefined);
  assert.equal(exhausted.name, 'NodeIdRangeExhaustedError');
  assert.ok(exhausted instanceof RangeError);

  const staleInfo = {};
  Object.defineProperty(staleInfo, 'baseId', { get() { throw new TypeError('boom-info2'); } });
  const stale = new StaleBlockError('stale', staleInfo);
  assert.equal(stale.code, 'STALE_NODE_BLOCK');
  assert.equal('baseId' in stale, false);

  const staleOk = new StaleBlockError('stale', { baseId: 256 });
  assert.equal(staleOk.baseId, 256);
});

test('M1158-14: baseId validation errors render hostile values without leaking', () => {
  const allocator = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  const handle = allocator.allocateBlock('o', 10);
  const hostile = { toString() { throw new TypeError('boom-ts'); } };
  for (const bad of [Symbol('b'), 256n, hostile, '256', 1.5, NaN, Infinity, null, undefined, -0]) {
    assert.throws(() => allocator.freeBlock('o', bad), RangeError);
  }
  assert.equal(allocator.owns('o', handle.baseId), true, 'no failed free released the block');
  assert.equal(allocator.freeBlock(handle).freed, true);
});

test('M1158-15: writeNodeIdsSlot keeps its documented happy path and rejects hostile inputs with controlled errors', () => {
  const buf = new Uint8Array(8).fill(0xee);
  const ret = writeNodeIdsSlot(buf, 0, 256);
  assert.equal(ret, buf);
  assert.deepEqual([...buf.slice(0, 5)], [0x80, 0x82, 0x80, 0x80, 0x00]);

  for (const badId of [Symbol('id'), 1.5, NaN, -1, 0x100000000, '256', null]) {
    assert.throws(() => writeNodeIdsSlot(new Uint8Array(8), 0, badId), RangeError);
  }
  // BigInt/object nodeIds are rejected rather than coerced.
  assert.throws(() => writeNodeIdsSlot(new Uint8Array(8), 0, 256n), RangeError);
  assert.throws(() => writeNodeIdsSlot(new Uint8Array(8), 0, { toString() { throw new TypeError('boom'); } }), RangeError);
  for (const badOffset of [-1, 1.5, NaN, '0', null, undefined]) {
    assert.throws(() => writeNodeIdsSlot(new Uint8Array(8), badOffset, 1), RangeError);
  }
  assert.throws(() => writeNodeIdsSlot(new Uint8Array(8), Symbol('off'), 1), RangeError);
  assert.throws(() => writeNodeIdsSlot(null, 0, 1), TypeError);
  assert.throws(() => writeNodeIdsSlot([0, 0, 0, 0, 0], 0, 1), TypeError);
  assert.throws(() => writeNodeIdsSlot(fakeRevoked(new Uint8Array(8)), 0, 1), TypeError);

  // Failed writes leave the buffer untouched.
  const untouched = new Uint8Array(8).fill(0xee);
  assert.throws(() => writeNodeIdsSlot(untouched, 0, -1), RangeError);
  assert.ok([...untouched].every((b) => b === 0xee));
});

test('M1158-16: valid documented behavior is preserved (align/defaultBlockSize/inheritance-free happy paths)', () => {
  const withDefault = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536, defaultBlockSize: 16 });
  assert.equal(withDefault.allocateBlock('o').nodeCount, 16);
  assert.equal(withDefault.allocateBlock('o', undefined).nodeCount, 16);

  const plain = new NodeIdAllocator({ alignTo: 100, maxNodeId: 350 });
  assert.deepEqual(plain.freeRanges(), [{ start: 100, end: 351 }]);
  assert.throws(() => plain.allocateBlock('a', 10, { alignTo: 150 }), RangeError);

  const numericOpt = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  assert.equal(numericOpt.allocateBlock('o', 1, 512).alignTo, 512);
  assert.throws(() => numericOpt.allocateBlock('o', 1, NaN), RangeError);
  assert.throws(() => numericOpt.allocateBlock('o', 1, null), TypeError);

  // null-prototype options objects are plain objects.
  const nullProto = Object.create(null);
  nullProto.alignTo = 4;
  assert.equal(createNodeIdAllocator(nullProto).alignTo, 4);

  // Class instances with a [object Object] tag keep working (original rule).
  class PlainShape { constructor() { this.alignTo = 8; } }
  assert.equal(createNodeIdAllocator(new PlainShape()).alignTo, 8);
});

test('M1158-17: prototype-pollution shaped ownerIds and option keys stay inert', () => {
  const allocator = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  for (const owner of ['__proto__', 'constructor', 'prototype']) {
    const handle = allocator.allocateBlock(owner, 2);
    assert.equal(allocator.owns(owner, handle.baseId), true);
    assert.equal(allocator.freeBlock(handle).freed, true);
  }
  assert.equal({}.polluted, undefined);
  const poisoned = JSON.parse('{"alignTo":256,"maxNodeId":65536,"__proto__":{"polluted":1}}');
  const fromJson = createNodeIdAllocator(poisoned);
  assert.equal(fromJson.alignTo, 256);
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);
});
