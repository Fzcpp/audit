import test from 'node:test';
import assert from 'node:assert/strict';

import {
  StaleBlockError,
  createNodeIdAllocator,
} from '../../src/lk2-pool/node-id-allocator.mjs';

// Round-2 regression tests for the M1158 review findings:
//  - own accessors yielding `undefined` must be read exactly once (no
//    prototype-fallback re-read letting a flip getter smuggle a value),
//  - owns()/freeBlock object form must resolve prototype-chain fields the
//    same way options do (class getters, Object.create prototypes).

test('M1158-18: own accessors returning undefined are read exactly once and default (no fallback re-read)', () => {
  let alignReads = 0;
  const options = {};
  Object.defineProperty(options, 'alignTo', {
    get() { alignReads += 1; return alignReads === 1 ? undefined : 256; },
  });
  Object.defineProperty(options, 'maxNodeId', { value: 65536 });
  const allocator = createNodeIdAllocator(options);
  assert.equal(allocator.alignTo, 1, 'flip-undefined own accessor defaults instead of smuggling the second value');
  assert.equal(alignReads, 1, 'own accessor invoked exactly once');

  let countReads = 0;
  const counting = {};
  Object.defineProperty(counting, 'alignTo', { get() { countReads += 1; return undefined; } });
  const second = createNodeIdAllocator(counting);
  assert.equal(second.alignTo, 1);
  assert.equal(countReads, 1, 'undefined-returning getter read once, not re-read via source[key]');

  // An own undefined does not fall through to the prototype either.
  const proto = { alignTo: 64 };
  const shadow = Object.create(proto);
  Object.defineProperty(shadow, 'alignTo', { value: undefined });
  assert.equal(createNodeIdAllocator(shadow).alignTo, 1, 'present own undefined wins over inherited value');

  // Same single-read rule for allocateBlock options.
  const pool = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  let allocReads = 0;
  const allocOptions = {};
  Object.defineProperty(allocOptions, 'alignTo', {
    get() { allocReads += 1; return allocReads === 1 ? undefined : 512; },
  });
  const block = pool.allocateBlock('o', 1, allocOptions);
  assert.equal(block.alignTo, 256, 'undefined own alignTo keeps pool default');
  assert.equal(allocReads, 1);
});

test('M1158-19: owns() resolves inherited and class nodeId accessors', () => {
  const allocator = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  const handle = allocator.allocateBlock('o', 10);

  const proto = { get nodeId() { return handle.baseId; } };
  assert.equal(allocator.owns('o', Object.create(proto)), true, 'prototype getter resolves');

  class Wrapper { get nodeId() { return handle.baseId; } }
  assert.equal(allocator.owns('o', new Wrapper()), true, 'class getter resolves');

  const protoThrow = {};
  Object.defineProperty(protoThrow, 'nodeId', { get() { throw new TypeError('boom-proto'); } });
  assert.equal(allocator.owns('o', Object.create(protoThrow)), false, 'throwing inherited getter fails closed');

  // Own-present undefined wins: no inherited fallback, result false.
  const shadowed = Object.create(proto);
  Object.defineProperty(shadowed, 'nodeId', { value: undefined });
  assert.equal(allocator.owns('o', shadowed), false);

  // Own value still wins over the prototype.
  const ownWins = Object.create(proto);
  Object.defineProperty(ownWins, 'nodeId', { value: handle.baseId + 1 });
  assert.equal(allocator.owns('o', ownWins), true);
});

test('M1158-20: freeBlock object form resolves inherited fields and shape fields', () => {
  const allocator = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });

  // Bare {ownerId, baseId} inherited from the prototype keeps the bare
  // authority: it frees the block (base behaviour).
  const first = allocator.allocateBlock('o', 10);
  const bareProto = Object.create({ ownerId: 'o', baseId: first.baseId });
  assert.equal(allocator.freeBlock(bareProto).freed, true, 'inherited bare ownerId/baseId frees');
  assert.equal(allocator.owns('o', first.baseId), false);

  // Class instance: ownerId on the instance, baseId a prototype getter.
  const second = allocator.allocateBlock('o', 10);
  class BareHandle {
    constructor(ownerId) { this.ownerId = ownerId; }
    get baseId() { return second.baseId; }
  }
  assert.equal(allocator.freeBlock(new BareHandle('o')).freed, true, 'class-inherited baseId frees');

  // Snapshot-shaped fields inherited from the prototype are detected as
  // shape-form and fail closed (no token), freeing nothing.
  const third = allocator.allocateBlock('o', 10);
  const snapProto = Object.create({
    ownerId: 'o', baseId: third.baseId,
    nodeCount: third.nodeCount, span: third.span, alignTo: third.alignTo,
  });
  assert.throws(() => allocator.freeBlock(snapProto), StaleBlockError);
  assert.equal(allocator.owns('o', third.baseId), true, 'inherited snapshot shape without token frees nothing');

  // Hand-built shape with own owner/base and inherited shape fields: the
  // identity phase reads the inherited fields once and still fails closed.
  const partial = { ownerId: 'o', baseId: third.baseId };
  Object.defineProperty(partial, 'nodeCount', { get() { return third.nodeCount; } });
  assert.throws(() => allocator.freeBlock(partial), StaleBlockError);
  assert.equal(allocator.freeBlock(third).freed, true);
});

test('M1158-21: freeBlock read-once holds for undefined-flip claim fields', () => {
  const allocator = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  const handle = allocator.allocateBlock('o', 10);
  let ownerReads = 0;
  const flip = { nodeCount: handle.nodeCount, span: handle.span, alignTo: handle.alignTo, baseId: handle.baseId };
  Object.defineProperty(flip, 'ownerId', {
    get() { ownerReads += 1; return ownerReads === 1 ? undefined : 'o'; },
  });
  // First (only) read yields undefined, so the claim fails validation and
  // the flip getter never gets a second chance to claim ownership.
  assert.throws(() => allocator.freeBlock(flip), TypeError);
  assert.equal(ownerReads, 1);
  assert.equal(allocator.owns('o', handle.baseId), true);
});
