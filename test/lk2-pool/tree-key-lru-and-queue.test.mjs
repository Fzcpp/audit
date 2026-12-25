import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PoolExhaustedError,
  StaleLeaseError,
  createTreeKeyPool,
} from '../../src/lk2-pool/tree-key-allocator.mjs';

test('wait-queue FIFO: queued acquires resolve in FIFO order on release, without unpinning owners', async () => {
  const pool = createTreeKeyPool({ size: 2, policy: 'wait-queue' });
  const a = pool.acquire('A');
  const b = pool.acquire('B');

  const order = [];
  const p1 = pool.acquireAsync('C').then((lease) => { order.push('C'); return lease; });
  const p2 = pool.acquireAsync('D').then((lease) => { order.push('D'); return lease; });
  const p3 = pool.acquireAsync('E').then((lease) => { order.push('E'); return lease; });
  assert.equal(pool.queueLength, 3);
  assert.throws(() => pool.acquire('sync-F'), PoolExhaustedError);

  pool.release(b.slotIndex, b.generation, 'B');
  const lC = await p1;
  assert.equal(lC.treeKey, b.treeKey);
  assert.ok(lC.generation > b.generation);
  assert.deepEqual(order, ['C']);
  assert.equal(pool.queueLength, 2);

  pool.release(a.slotIndex, a.generation, 'A');
  const lD = await p2;
  assert.equal(lD.treeKey, a.treeKey);
  assert.ok(lD.generation > a.generation);
  assert.equal(pool.queueLength, 1);

  pool.release(lC.slotIndex, lC.generation, 'C');
  const lE = await p3;
  assert.equal(lE.treeKey, lC.treeKey);
  assert.ok(lE.generation > lC.generation);
  assert.deepEqual(order, ['C', 'D', 'E']);
  assert.equal(pool.queueLength, 0);
});

test('wait-queue: AbortSignal cancels only the queued request and does not block later waiters', async () => {
  const pool = createTreeKeyPool({ size: 1, policy: 'wait-queue' });
  const only = pool.acquire('holder');
  const ctrl = new AbortController();
  const aborted = pool.acquireAsync('cancelled', { signal: ctrl.signal });
  const survivor = pool.acquireAsync('survivor');
  assert.equal(pool.queueLength, 2);
  ctrl.abort();
  await assert.rejects(aborted, (err) => err.name === 'AbortError');
  assert.equal(pool.queueLength, 1);

  pool.release(only.slotIndex, only.generation, 'holder');
  const lease = await survivor;
  assert.equal(lease.treeKey, only.treeKey);
  assert.equal(pool.queueLength, 0);
});

test('evict-lru evicts least-recently-used unpinned slot and bumps generation; pin protects active slots', () => {
  const pool = createTreeKeyPool({ size: 3, policy: 'evict-lru' });
  const a = pool.acquire('owner-A');
  const b = pool.acquire('owner-B');
  const c = pool.acquire('owner-C');

  pool.touch(a.slotIndex, a.generation, 'owner-A');
  pool.touch(b.slotIndex, b.generation, 'owner-B');
  pool.pin(c.slotIndex, c.generation, 'owner-C');

  const d = pool.acquire('owner-D');
  assert.equal(d.slotIndex, a.slotIndex, 'pinned c is skipped and LRU a is evicted');
  assert.equal(d.treeKey, a.treeKey);
  assert.ok(d.generation > a.generation);

  const evictedStatus = pool.checkLease(a.slotIndex, a.generation, 'owner-A');
  assert.equal(evictedStatus.ok, false);
  assert.equal(evictedStatus.status, 'evicted');
  assert.equal(evictedStatus.code, 'EVICTED');
  assert.equal(pool.checkLease(d.slotIndex, d.generation, 'owner-D').status, 'ok');

  assert.throws(() => pool.assertLease(a.slotIndex, a.generation, 'owner-A'), (err) => {
    assert.ok(err instanceof StaleLeaseError);
    return err.code === 'EVICTED';
  });

  pool.unpin(c.slotIndex, c.generation, 'owner-C');
  const e = pool.acquire('owner-E');
  assert.equal(e.slotIndex, b.slotIndex, 'once unpinned, b (older tick than c) becomes the LRU victim');
  assert.ok(e.generation > b.generation);

  pool.release(c.slotIndex, c.generation, 'owner-C');
  assert.throws(() => pool.pin(c.slotIndex, c.generation, 'owner-C'), StaleLeaseError);
});

test('evict-lru throws PoolExhaustedError when every slot is pinned, and pin/unpin refcounts are exact', () => {
  const pool = createTreeKeyPool({ size: 2, policy: 'evict-lru' });
  const a = pool.acquire('A', { pin: true });
  pool.pin(a.slotIndex, a.generation, 'A');
  const b = pool.acquire('B');

  const bNext = pool.acquire('C');
  assert.equal(bNext.slotIndex, b.slotIndex, 'unpinned b is evicted before any pinned slot');
  assert.ok(bNext.generation > b.generation);
  assert.equal(pool.checkLease(b.slotIndex, b.generation, 'B').status, 'evicted');

  pool.pin(bNext.slotIndex, bNext.generation, 'C');
  assert.throws(() => pool.acquire('D'), PoolExhaustedError, 'all slots pinned -> PoolExhaustedError');

  pool.unpin(a.slotIndex, a.generation, 'A');
  assert.equal(pool.isPinned(a.slotIndex, a.generation), true, 'refcount pin 1 + acquire pin 1 = 2, one unpin leaves 1');
  pool.unpin(a.slotIndex, a.generation, 'A');
  assert.equal(pool.isPinned(a.slotIndex, a.generation), false);

  pool.unpin(bNext.slotIndex, bNext.generation, 'C');
  pool.unpin(bNext.slotIndex, bNext.generation, 'C');
  const f = pool.acquire('F');
  assert.equal(pool.isPinned(f.slotIndex, f.generation), false);
});

test('evict-lru + wait queue: releasing unpinned slot serves FIFO waiter before any further eviction', async () => {
  const pool = createTreeKeyPool({ size: 1, policy: 'wait-queue' });
  const a = pool.acquire('one');
  const bPromise = pool.acquireAsync('two');
  const cPromise = pool.acquireAsync('three');
  pool.release(a.slotIndex, a.generation, 'one');
  const b = await bPromise;
  assert.equal(b.treeKey, a.treeKey);
  pool.release(b.slotIndex, b.generation, 'two');
  const c = await cPromise;
  assert.equal(c.treeKey, a.treeKey);
  assert.ok(c.generation > b.generation);
});

test('pool never creates unbounded tree_key strings across 1000 mount/unmount cycles (INV-12)', () => {
  const pool = createTreeKeyPool({ size: 4 });
  const knownKeys = new Set(pool.treeKeys);
  for (let i = 0; i < 1000; i += 1) {
    const lease = pool.acquire(`mount-${i}`);
    assert.ok(knownKeys.has(lease.treeKey));
    pool.release(lease.slotIndex, lease.generation, `mount-${i}`);
  }
  assert.equal(pool.ownedTreeKeys().length, 0);
  assert.equal(pool.activeCount, 0);
});

test('ownerId and option validation rejects empty, negative, NaN or non-integer arguments', () => {
  const pool = createTreeKeyPool({ size: 1 });
  for (const bad of ['', -1, 1.5, NaN, null, undefined, {}]) {
    assert.throws(() => pool.acquire(bad), TypeError);
  }
  const lease = pool.acquire(0);
  assert.throws(() => pool.release(-1, lease.generation, 0), RangeError);
  assert.throws(() => pool.release(99, lease.generation, 0), RangeError);
  assert.throws(() => pool.release(lease.slotIndex, 0, 0), RangeError);
  assert.throws(() => pool.release(lease.slotIndex, lease.generation, ''), TypeError);
});
