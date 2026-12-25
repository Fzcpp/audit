import test from 'node:test';
import assert from 'node:assert/strict';

import {
  NodeIdAllocator,
  StaleBlockError,
  createNodeIdAllocator,
} from '../../src/lk2-pool/node-id-allocator.mjs';
import {
  PoolExhaustedError,
  StaleLeaseError,
  TreeKeyPool,
  createTreeKeyPool,
} from '../../src/lk2-pool/tree-key-allocator.mjs';

// Adversarial audit (M138): borrow/return symmetry, aliasing traps, stale
// handles, repeat calls, cross-session interference, exhaustion ordering.
// Invariant under test: a return path must only ever release the exact
// borrow it was handed — never a later borrow of the same slot/address,
// never a foreign owner's object, never another pool's object.

function withTimeout(promise, ms) {
  return Promise.race([
    promise.then(
      (value) => ({ settled: 'resolved', value }),
      (error) => ({ settled: 'rejected', error }),
    ),
    new Promise((resolve) => setTimeout(() => resolve({ settled: 'pending' }), ms)),
  ]);
}

// ---------------------------------------------------------------------------
// NodeIdAllocator
// ---------------------------------------------------------------------------

test('D1: stale handle replay never frees the new same-owner block at the same baseId (ABA)', () => {
  const allocator = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  const stale = allocator.allocateBlock('owner-x', 10);
  allocator.freeBlock(stale);
  const current = allocator.allocateBlock('owner-x', 10);
  assert.equal(current.baseId, stale.baseId, 'same address reused by allocator');
  assert.notEqual(current, stale);

  assert.throws(() => allocator.freeBlock(stale), StaleBlockError, 'replaying the old handle must be rejected');
  assert.equal(allocator.owns('owner-x', current.baseId), true, 'current block survives stale replay');
  assert.equal(allocator.activeBlockCount, 1);

  // The sanctioned return forms still release the live block exactly once.
  assert.equal(allocator.freeBlock(current).freed, true);
  assert.equal(allocator.owns('owner-x', current.baseId), false);
  assert.throws(() => allocator.freeBlock(current), StaleBlockError, 'second return of the same handle is stale');
});

test('D3: a handle minted by another allocator instance cannot free this pool block', () => {
  const a = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  const b = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  const mine = a.allocateBlock('shared-owner', 10);
  const foreign = b.allocateBlock('shared-owner', 10);
  assert.equal(foreign.baseId, mine.baseId);

  assert.throws(() => b.freeBlock(mine), StaleBlockError);
  assert.equal(b.owns('shared-owner', foreign.baseId), true, 'foreign handle must not release b block');
  assert.equal(a.owns('shared-owner', mine.baseId), true, 'a block untouched');

  assert.equal(a.freeBlock(mine).freed, true);
  assert.equal(b.freeBlock(foreign).freed, true);
});

test('D2: handle is deeply immutable — nodeIds cannot be mutated through the alias', () => {
  const allocator = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  const handle = allocator.allocateBlock('owner-x', 3);
  assert.equal(Object.isFrozen(handle), true);
  assert.equal(Object.isFrozen(handle.nodeIds), true, 'nodeIds array itself is frozen');
  assert.throws(() => { handle.nodeIds[0] = 999999; }, TypeError);
  assert.throws(() => { handle.nodeIds.push(888); }, TypeError);
  assert.deepEqual(Array.from(handle), [handle.baseId, handle.baseId + 1, handle.baseId + 2]);
  assert.deepEqual([...handle.nodeIds], [handle.baseId, handle.baseId + 1, handle.baseId + 2]);
  allocator.freeBlock(handle);
});

test('object-form free matches the full handle identity (owner, baseId, nodeCount, span)', () => {
  const allocator = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  const handle = allocator.allocateBlock('victim', 10);
  const shape = () => ({
    ownerId: handle.ownerId, baseId: handle.baseId, nodeCount: handle.nodeCount,
    span: handle.span, alignTo: handle.alignTo,
  });

  assert.throws(() => allocator.freeBlock({ ...shape(), nodeCount: handle.nodeCount + 1 }), StaleBlockError);
  assert.throws(() => allocator.freeBlock({ ...shape(), span: handle.span + 256 }), StaleBlockError);
  assert.throws(() => allocator.freeBlock({ ownerId: 'victim', baseId: handle.baseId, nodeCount: 999 }), StaleBlockError,
    'a partial-shape lookalike must not free the block');
  assert.equal(allocator.owns('victim', handle.baseId), true, 'every mismatched shape leaves the block live');

  // A snapshot copy taken before free+realloc must not free the new block
  // when its recorded shape no longer matches the live record.
  const staleCopy = allocator.blocksOf('victim')[0];
  allocator.freeBlock(handle);
  const current = allocator.allocateBlock('victim', 300);
  assert.equal(current.baseId, handle.baseId);
  assert.throws(() => allocator.freeBlock(staleCopy), StaleBlockError, 'stale snapshot copy rejected');
  assert.equal(allocator.owns('victim', current.baseId), true);

  assert.equal(allocator.freeBlock(allocator.blocksOf('victim')[0]).freed, true,
    'a snapshot minted from the live block still frees it exactly once');
  assert.throws(() => allocator.freeBlock({
    ownerId: current.ownerId, baseId: current.baseId, nodeCount: current.nodeCount,
    span: current.span, alignTo: current.alignTo,
  }), StaleBlockError, 'hand-built shape copies carry no snapshot token and cannot free');
  assert.equal(allocator.owns('victim', current.baseId), false);

  // Bare {ownerId, baseId} carries exactly the authority of the two-arg form.
  const third = allocator.allocateBlock('victim', 10);
  assert.equal(allocator.freeBlock({ ownerId: 'victim', baseId: third.baseId }).freed, true);
  assert.equal(allocator.owns('victim', third.baseId), false);
});

test('D6: aligned minBaseId beyond the last valid base is rejected instead of an empty free range', () => {
  assert.throws(
    () => createNodeIdAllocator({ alignTo: 65536, minBaseId: 0x0fffff01, maxNodeId: 0x0fffffff }),
    RangeError,
    'alignUp(minBaseId) lands past maxNodeId — namespace can never allocate a base',
  );
  const ok = createNodeIdAllocator({ alignTo: 65536, minBaseId: 0x0ff00001, maxNodeId: 0x0fffffff });
  assert.equal(ok.freeRanges()[0].start, 0x0ff10000);
  const block = ok.allocateBlock('edge', 1);
  assert.equal(block.baseId % 65536, 0);
  ok.freeBlock(block);
});

test('node-id: invalid options shapes are rejected uniformly', () => {
  const allocator = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  for (const bad of [null, 'x', true, () => {}]) {
    assert.throws(() => allocator.allocateBlock('owner-x', 1, bad), TypeError);
  }
  assert.throws(() => allocator.freeBlock('owner-x', String(256)), RangeError);
  assert.equal(allocator.activeBlockCount, 0);
});

// ---------------------------------------------------------------------------
// TreeKeyPool
// ---------------------------------------------------------------------------

test('D4: acquire lease round-trips through every return path (release/leaf object forms)', async () => {
  const pool = createTreeKeyPool({ size: 2 });
  const lease = pool.acquire('owner-A');
  assert.equal(lease.ownerId, 'owner-A', 'lease carries its owner identity');
  assert.equal(pool.checkLease(lease).ok, true);
  assert.equal(pool.touch(lease).ok, true);
  assert.equal(pool.assertLease(lease).ok, true);
  pool.pin(lease);
  pool.unpin(lease);
  assert.deepEqual(pool.release(lease), { released: true }, 'release(lease) returns the borrowed slot');
  assert.equal(pool.activeCount, 0);
  assert.deepEqual(pool.release(lease), { released: false, reason: 'stale-lease' });

  // The object form must not let trailing args silently override identity.
  const second = pool.acquire('owner-B');
  assert.throws(() => pool.release(second, 9999, 'wrong-owner'), TypeError);
  assert.equal(pool.checkLease(second.slotIndex, second.generation, 'owner-B').ok, true);
  assert.deepEqual(pool.release(second.slotIndex, second.generation, 'owner-B'), { released: true });
});

test('lease objects are immutable aliases — caller mutation cannot retarget a return', () => {
  const pool = createTreeKeyPool({ size: 2 });
  const a = pool.acquire('owner-A');
  const b = pool.acquire('owner-B');
  assert.equal(Object.isFrozen(a), true);
  assert.throws(() => { a.slotIndex = b.slotIndex; }, TypeError);
  assert.throws(() => { a.generation = b.generation; }, TypeError);
  assert.throws(() => { a.ownerId = 'owner-B'; }, TypeError);
  assert.deepEqual(pool.release(a), { released: true });
  assert.equal(pool.checkLease(b.slotIndex, b.generation, 'owner-B').ok, true, 'tenant B untouched');
});

test('D5a: evict-lru waiter is served when the last pin drops (unpin wakes the queue)', async () => {
  const pool = createTreeKeyPool({ size: 1, policy: 'evict-lru' });
  const held = pool.acquire('holder', { pin: true });
  const waiterPromise = pool.acquireAsync('waiter');
  assert.equal(pool.queueLength, 1);

  pool.unpin(held);
  const served = await withTimeout(waiterPromise, 100);
  assert.equal(served.settled, 'resolved', 'waiter must not starve after unpin makes the slot evictable');
  assert.equal(served.value.treeKey, held.treeKey);
  assert.ok(served.value.generation > held.generation);
  assert.equal(pool.checkLease(held.slotIndex, held.generation, 'holder').status, 'evicted');
  assert.equal(pool.queueLength, 0);
});

test('D5b: queued waiter keeps FIFO priority — sync acquire cannot jump the queue and starve it', async () => {
  const pool = createTreeKeyPool({ size: 1, policy: 'evict-lru' });
  const held = pool.acquire('holder', { pin: true });
  const waiterPromise = pool.acquireAsync('waiter');
  assert.equal(pool.queueLength, 1);

  // While the only slot stays pinned, a synchronous borrower must not
  // consume the slot the queued waiter is promised — it is refused.
  assert.throws(() => pool.acquire('queue-jumper'), PoolExhaustedError);
  assert.equal(pool.queueLength, 1, 'refused sync borrower did not displace the waiter');

  pool.unpin(held.slotIndex, held.generation, 'holder');
  const served = await withTimeout(waiterPromise, 100);
  assert.equal(served.settled, 'resolved', 'original waiter is served, not the jumper');
  assert.equal(served.value.ownerId, 'waiter');
  assert.ok(served.value.generation > held.generation);
  assert.equal(pool.queueLength, 0);
});

test('D5c: repeated unpin-below-zero plus foreign pin/unpin cannot corrupt pin refcounts', () => {
  const pool = createTreeKeyPool({ size: 1, policy: 'evict-lru' });
  const lease = pool.acquire('victim');
  assert.throws(() => pool.pin(lease.slotIndex, lease.generation, 'bystander'), StaleLeaseError,
    'a non-owner cannot pin the victim slot');
  assert.throws(() => pool.unpin(lease.slotIndex, lease.generation, 'bystander'), StaleLeaseError);
  assert.equal(pool.inspectSlot(lease.slotIndex).pinCount, 0);

  assert.throws(() => pool.acquireAsync('other', 'pin'), TypeError);
  assert.equal(pool.queueLength, 0, 'rejected option shapes never enqueue phantom waiters');

  pool.pin(lease);
  pool.unpin(lease);
  pool.unpin(lease);
  assert.equal(pool.inspectSlot(lease.slotIndex).pinCount, 0, 'pinCount never goes negative');
  assert.equal(pool.isPinned(lease.slotIndex, lease.generation), false);
  const next = pool.acquire('next');
  assert.equal(next.slotIndex, lease.slotIndex, 'unpinned slot is evictable again');
  assert.ok(next.generation > lease.generation);
});

test('tree-key: constructor rejects array options and non-string options shapes', () => {
  assert.throws(() => createTreeKeyPool([]), TypeError);
  assert.throws(() => createTreeKeyPool((() => ({}))), TypeError);
  assert.throws(() => createTreeKeyPool('size=2'), TypeError);
});

// ---------------------------------------------------------------------------
// Zero-defect guards retained as regression anchors (already-true behavior).
// ---------------------------------------------------------------------------

test('pool instances are fully isolated — no cross-session lease/handle capture', () => {
  const p1 = createTreeKeyPool({ size: 1 });
  const p2 = createTreeKeyPool({ size: 1 });
  const foreignPoolLease = p2.acquire('shared-owner');
  const mine = p1.acquire('shared-owner');
  assert.equal(foreignPoolLease.slotIndex, mine.slotIndex);
  assert.equal(foreignPoolLease.generation, mine.generation);
  // Even with identical indices/generations, p1 must not accept p2 lease undo.
  assert.throws(() => p1.release(foreignPoolLease, 1, 'other-owner'), TypeError);

  const n1 = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  const n2 = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  const mineBlock = n1.allocateBlock('shared-owner', 4);
  const foreignBlock = n2.allocateBlock('shared-owner', 4);
  assert.throws(() => n1.freeBlock(foreignBlock), StaleBlockError);
  assert.equal(n1.owns('shared-owner', mineBlock.baseId), true);
  assert.equal(n2.owns('shared-owner', foreignBlock.baseId), true);
});

test('TreeKeyPool class export is directly constructible with symmetric behavior', () => {
  const pool = new TreeKeyPool({ size: 1 });
  const lease = pool.acquire('owner-A');
  assert.equal(pool.release(lease).released, true);
});

// ---------------------------------------------------------------------------
// R1-round-2 residuals (m138-rev-r1 P2-1/P2-2 + m138-rev-r2 P2-1/P2-2/P2-3)
// ---------------------------------------------------------------------------

test('R1-P2-1: a lease minted by another TreeKeyPool instance cannot release this pool slot (object form)', () => {
  const p1 = createTreeKeyPool({ size: 1 });
  const p2 = createTreeKeyPool({ size: 1 });
  const mine = p1.acquire('shared-owner');
  const foreign = p2.acquire('shared-owner');
  assert.equal(foreign.slotIndex, mine.slotIndex);
  assert.equal(foreign.generation, mine.generation);
  assert.equal(foreign.ownerId, mine.ownerId);

  assert.throws(() => p1.release(foreign), StaleLeaseError, 'foreign branded lease is rejected by identity, not by trailing args');
  assert.equal(p1.checkLease(mine).ok, true, 'p1 lease survives cross-pool release attempt');
  assert.equal(p2.checkLease(foreign).ok, true);
  assert.deepEqual(p1.release(mine), { released: true });
  assert.deepEqual(p2.release(foreign), { released: true });
});

test('R1-P2-1: branded lease checks reject foreign pools while plain positional shapes keep working', () => {
  const p1 = createTreeKeyPool({ size: 1 });
  const p2 = createTreeKeyPool({ size: 1 });
  const mine = p1.acquire('shared-owner');
  const foreign = p2.acquire('shared-owner');

  assert.throws(() => p1.checkLease(foreign), StaleLeaseError, 'foreign lease does not validate against p1');
  assert.equal(p1.checkLease(mine).ok, true);
  assert.throws(() => p1.assertLease(foreign), StaleLeaseError);
  assert.throws(() => p1.touch(foreign), StaleLeaseError);
  assert.throws(() => p1.pin(foreign), StaleLeaseError);
  assert.throws(() => p1.unpin(foreign), StaleLeaseError);
  assert.equal(p1.isPinned(foreign), false, 'foreign lease does not observe p1 pin state');
  assert.equal(p1.inspectSlot(mine.slotIndex).pinCount, 0, 'foreign pin attempt left no trace');

  // Positional form is an explicit (slotIndex, generation, ownerId) claim and
  // stays valid — the brand only binds the object form.
  assert.equal(p1.checkLease(mine.slotIndex, mine.generation, 'shared-owner').ok, true);
  assert.deepEqual(p1.release({ slotIndex: mine.slotIndex, generation: mine.generation, ownerId: 'shared-owner' }), { released: true },
    'plain-object shape without brand still works as a positional claim');
  assert.deepEqual(p2.release(foreign), { released: true });
});

test('R1-P2-2/R2-P2-1: stale blocksOf snapshot with identical shape cannot free the successor block', () => {
  const allocator = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  const first = allocator.allocateBlock('victim', 10);
  const snapshot = allocator.blocksOf('victim')[0];
  assert.deepEqual(
    { ownerId: snapshot.ownerId, baseId: snapshot.baseId, nodeCount: snapshot.nodeCount, span: snapshot.span, alignTo: snapshot.alignTo },
    { ownerId: first.ownerId, baseId: first.baseId, nodeCount: first.nodeCount, span: first.span, alignTo: first.alignTo },
  );
  allocator.freeBlock(first);
  const successor = allocator.allocateBlock('victim', 10);
  assert.equal(successor.baseId, first.baseId, 'successor reuses the same address with the identical shape');

  assert.throws(() => allocator.freeBlock(snapshot), StaleBlockError,
    'stale snapshot copy must not release the new block even when the shape matches exactly');
  assert.equal(allocator.owns('victim', successor.baseId), true, 'successor block survives stale snapshot replay');

  const fresh = allocator.blocksOf('victim')[0];
  assert.equal(allocator.freeBlock(fresh).freed, true, 'a snapshot taken from the live block still frees it exactly once');
  assert.equal(allocator.owns('victim', successor.baseId), false);
  assert.throws(() => allocator.freeBlock(fresh), StaleBlockError, 'replaying the same snapshot is stale after free');
});

test('R1-P2-2/R2-P2-1: listBlocks/findBlock snapshots cannot free a same-shape successor, but live snapshots can', () => {
  const allocator = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  const first = allocator.allocateBlock('victim', 10);
  const listed = allocator.listBlocks()[0];
  const found = allocator.findBlock(first.baseId);
  allocator.freeBlock(first);
  const successor = allocator.allocateBlock('victim', 10);
  assert.equal(successor.baseId, first.baseId);

  assert.throws(() => allocator.freeBlock(listed), StaleBlockError);
  assert.throws(() => allocator.freeBlock(found), StaleBlockError);
  assert.equal(allocator.owns('victim', successor.baseId), true);

  assert.equal(allocator.freeBlock(allocator.listBlocks()[0]).freed, true, 'fresh listBlocks snapshot frees the live block');
});

test('R2-P2-2: REJECT policy fails fast — acquireAsync rejects immediately and never enqueues', async () => {
  const pool = createTreeKeyPool({ size: 1, policy: 'reject' });
  const held = pool.acquire('holder');
  assert.equal(pool.policy, 'reject');

  const late = pool.acquireAsync('late');
  assert.equal(pool.queueLength, 0, 'REJECT must not queue a waiter');
  await assert.rejects(late, PoolExhaustedError);
  assert.equal(pool.queueLength, 0);

  assert.throws(() => pool.acquire('sync-late'), PoolExhaustedError);
  assert.equal(pool.checkLease(held).ok, true, 'holder untouched by rejected borrows');

  assert.deepEqual(pool.release(held), { released: true });
  const next = pool.acquire('next');
  assert.equal(next.slotIndex, held.slotIndex);
  assert.ok(next.generation > held.generation);
  assert.deepEqual(pool.release(next), { released: true });
});

test('R2-P2-3: dual-form calls are rejected by argument count, including explicit undefined trailing args', () => {
  const pool = createTreeKeyPool({ size: 1 });
  const lease = pool.acquire('owner-A');

  for (const invoke of [
    () => pool.release(lease, undefined, undefined),
    () => pool.release(lease, undefined),
    () => pool.checkLease(lease, undefined, undefined),
    () => pool.touch(lease, undefined, undefined),
    () => pool.assertLease(lease, undefined),
    () => pool.pin(lease, undefined, undefined),
    () => pool.unpin(lease, undefined),
    () => pool.isPinned(lease, undefined, undefined),
  ]) {
    assert.throws(invoke, TypeError, 'lease object plus any trailing positional argument is a dual-form call');
  }
  assert.equal(pool.checkLease(lease).ok, true, 'lease survives rejected dual-form calls');
  assert.deepEqual(pool.release(lease), { released: true });
});

// ---------------------------------------------------------------------------
// M194 second-pass residuals: NodeId snapshot instance binding, freeBlock
// dual-form symmetry with TreeKeyPool, constructor options honesty.
// ---------------------------------------------------------------------------

test('M194: cross-allocator snapshot with colliding sequence cannot free this pool block', () => {
  const a = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  const b = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  const aBlock = a.allocateBlock('shared-owner', 10);
  const bBlock = b.allocateBlock('shared-owner', 10);
  assert.equal(bBlock.baseId, aBlock.baseId);

  const foreignSnapshots = [
    b.blocksOf('shared-owner')[0],
    b.listBlocks()[0],
    b.findBlock(bBlock.baseId),
  ];
  for (const snap of foreignSnapshots) {
    assert.deepEqual(
      { ownerId: snap.ownerId, baseId: snap.baseId, nodeCount: snap.nodeCount, span: snap.span, alignTo: snap.alignTo },
      { ownerId: aBlock.ownerId, baseId: aBlock.baseId, nodeCount: aBlock.nodeCount, span: aBlock.span, alignTo: aBlock.alignTo },
      'foreign snapshot shape is indistinguishable from the live a block by fields alone',
    );
    assert.throws(() => a.freeBlock(snap), StaleBlockError, 'foreign snapshot must not free a block');
    assert.equal(a.owns('shared-owner', aBlock.baseId), true, 'a block survives foreign snapshot replay');
    assert.equal(b.owns('shared-owner', bBlock.baseId), true, 'b block untouched by a-side attempts');
  }

  // The very same snapshot object still frees its own pool block exactly once.
  assert.equal(b.freeBlock(foreignSnapshots[0]).freed, true);
  assert.equal(a.freeBlock(aBlock).freed, true);
});

test('M194: freeBlock rejects dual-form handle plus positional baseId (trailing arg never silently ignored)', () => {
  const allocator = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  const h1 = allocator.allocateBlock('victim', 10);
  const h2 = allocator.allocateBlock('victim', 10);

  assert.throws(() => allocator.freeBlock(h1, h2.baseId), TypeError);
  assert.throws(() => allocator.freeBlock(h1, undefined), TypeError);
  assert.equal(allocator.owns('victim', h1.baseId), true, 'rejected dual-form call freed nothing');
  assert.equal(allocator.owns('victim', h2.baseId), true);

  assert.equal(allocator.freeBlock(h1).freed, true);
  assert.equal(allocator.freeBlock(h2).freed, true);
});

test('M194: NodeIdAllocator constructor rejects array options', () => {
  assert.throws(() => createNodeIdAllocator([]), TypeError);
  assert.throws(() => new NodeIdAllocator([]), TypeError);
});

test('M194: spread copy of a live snapshot carries no snapshot token and cannot free', () => {
  const allocator = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  const handle = allocator.allocateBlock('victim', 10);
  const snap = allocator.blocksOf('victim')[0];

  assert.throws(() => allocator.freeBlock({ ...snap }), StaleBlockError);
  assert.equal(allocator.owns('victim', handle.baseId), true, 'token-less copy leaves the block live');
  assert.equal(allocator.freeBlock(snap).freed, true, 'the snapshot object itself still frees exactly once');
});

test('M194: numeric and string ownerIds are distinct identities (no coercion)', () => {
  const allocator = createNodeIdAllocator({ alignTo: 256, maxNodeId: 65536 });
  const handle = allocator.allocateBlock(1, 10);

  assert.throws(() => allocator.freeBlock('1', handle.baseId), StaleBlockError);
  assert.equal(allocator.owns(1, handle.baseId), true);
  assert.equal(allocator.owns('1', handle.baseId), false);
  assert.equal(allocator.freeBlock(1, handle.baseId).freed, true);
});
