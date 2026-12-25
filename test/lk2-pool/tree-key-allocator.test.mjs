import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_FORBIDDEN_PREFIXES,
  DEFAULT_MAX_TREE_KEY_BYTES,
  POOL_POLICIES,
  PoolExhaustedError,
  StaleLeaseError,
  TreeKeyPool,
  createTreeKeyPool,
} from '../../src/lk2-pool/tree-key-allocator.mjs';
import {
  DEFAULT_L2_POOL_PREFIX,
  DEFAULT_L2_POOL_SIZE,
  Lk2SessionError,
  MAX_TREE_KEY_POOL_SIZE,
  assertTreeKeyPoolDisjoint,
} from '../../src/lk2/session.mjs';
import { decodeUtf8, encodeUtf8 } from '../../src/ir/bytes.mjs';

function utf8ByteLength(str) {
  return encodeUtf8(str).byteLength;
}

test('createTreeKeyPool defaults align with Lk2Session pool constants and enforce UTF-8 byte length', () => {
  const pool = createTreeKeyPool();
  assert.ok(pool instanceof TreeKeyPool);
  assert.equal(pool.size, DEFAULT_L2_POOL_SIZE);
  assert.equal(pool.prefix, DEFAULT_L2_POOL_PREFIX);
  assert.equal(pool.maxSize, MAX_TREE_KEY_POOL_SIZE);
  assert.equal(pool.maxKeyBytes, DEFAULT_MAX_TREE_KEY_BYTES);
  assert.equal(pool.policy, POOL_POLICIES.WAIT_QUEUE);
  assert.deepEqual(pool.treeKeys, Array.from({ length: 8 }, (_, i) => `ir:l2:${i}`));
  assert.equal(pool.freeCount, 8);
  assert.equal(pool.activeCount, 0);
  for (const key of pool.treeKeys) {
    assert.ok(utf8ByteLength(key) <= 32);
    assert.equal(decodeUtf8(encodeUtf8(key)), key);
  }

  const multibyte = createTreeKeyPool({ prefix: '树:组件:', size: 12 });
  assert.deepEqual(multibyte.treeKeys[11], '树:组件:11');
  for (const key of multibyte.treeKeys) {
    assert.ok(utf8ByteLength(key) <= 32, `UTF-8 bytes for ${key} <= 32`);
  }
});

test('key length, pool size, maxSize and forbidden/reserved collisions throw at construction', () => {
  assert.throws(() => createTreeKeyPool({ prefix: 'a'.repeat(32), size: 2 }), (err) => err.code === 'TREE_KEY_TOO_LONG');
  assert.throws(() => createTreeKeyPool({ prefix: '🚀'.repeat(9), size: 2 }), (err) => err.code === 'TREE_KEY_TOO_LONG');
  assert.throws(() => createTreeKeyPool({ prefix: 'ok:', size: 5, maxSize: 4 }), RangeError);
  assert.throws(() => createTreeKeyPool({ size: 0 }), RangeError);
  assert.throws(() => createTreeKeyPool({ size: MAX_TREE_KEY_POOL_SIZE + 1 }), RangeError);
  assert.throws(() => createTreeKeyPool({ maxSize: MAX_TREE_KEY_POOL_SIZE + 1, size: 8 }), RangeError);

  for (const forbidden of DEFAULT_FORBIDDEN_PREFIXES) {
    assert.throws(
      () => createTreeKeyPool({ prefix: forbidden, size: 2 }),
      (err) => err instanceof Lk2SessionError && err.code === 'TREE_KEY_FORBIDDEN_PREFIX',
    );
  }
  assert.throws(
    () => createTreeKeyPool({ prefix: 'ir:l2:', size: 2, reservedKeys: new Set(['ir:l2:1']) }),
    (err) => err instanceof Lk2SessionError && err.code === 'TREE_KEY_OVERLAP',
  );
  assert.throws(
    () => createTreeKeyPool({ prefix: 'ir:l2:', size: 3, reservedKeys: ['ir:l2:0'] }),
    (err) => err.code === 'TREE_KEY_OVERLAP',
  );
  const ok = createTreeKeyPool({ prefix: 'ir:l2:', size: 2, reservedKeys: ['ir:l2:2', 'ir:l2:9', 'main'] });
  assert.deepEqual(ok.treeKeys, ['ir:l2:0', 'ir:l2:1']);
  assert.equal(assertTreeKeyPoolDisjoint(ok.treeKeys, ok.reservedKeys), true);
});

test('acquire/release leases carry monotonically increasing generation per slot', () => {
  const pool = createTreeKeyPool({ size: 2, policy: 'wait-queue' });
  const a = pool.acquire('comp-A');
  const b = pool.acquire('comp-B');
  assert.notEqual(a.treeKey, b.treeKey);
  assert.deepEqual(a, { slotIndex: 0, treeKey: 'ir:l2:0', generation: 1, ownerId: 'comp-A' });
  assert.deepEqual(b, { slotIndex: 1, treeKey: 'ir:l2:1', generation: 1, ownerId: 'comp-B' });

  assert.deepEqual(pool.release(a.slotIndex, a.generation, 'comp-A'), { released: true });
  const c = pool.acquire('comp-C');
  assert.equal(c.slotIndex, a.slotIndex);
  assert.equal(c.treeKey, a.treeKey);
  assert.equal(c.generation, a.generation + 1);
  assert.equal(pool.checkLease(a.slotIndex, a.generation, 'comp-A').ok, false);
  assert.equal(pool.checkLease(c.slotIndex, c.generation, 'comp-C').status, 'ok');
});

test('double-free ABA regression: old lease release after slot reuse never releases the new tenant slot', () => {
  const pool = createTreeKeyPool({ size: 2, policy: 'wait-queue' });
  const a = pool.acquire('owner-A');
  const b = pool.acquire('owner-B');
  const pThird = pool.acquireAsync('owner-C');
  assert.equal(pool.queueLength, 1);

  pool.release(a.slotIndex, a.generation, 'owner-A');
  return pThird.then((c) => {
    assert.equal(c.slotIndex, a.slotIndex);
    assert.equal(c.treeKey, a.treeKey);
    assert.ok(c.generation > a.generation);

    assert.deepEqual(pool.release(a.slotIndex, a.generation, 'owner-A'), { released: false, reason: 'stale-lease' });
    assert.deepEqual(pool.release(a.slotIndex, c.generation, 'owner-A'), { released: false, reason: 'stale-lease' });
    assert.deepEqual(pool.release(a.slotIndex, a.generation, 'owner-C'), { released: false, reason: 'stale-lease' });
    assert.deepEqual(pool.release(a.slotIndex, a.generation, 'wrong-owner'), { released: false, reason: 'stale-lease' });
    assert.deepEqual(pool.release({ ...c, ownerId: 'wrong-owner' }), { released: false, reason: 'stale-lease' }, 'wrong ownerId on lease object rejected');
    assert.deepEqual(pool.release({ slotIndex: c.slotIndex, generation: c.generation, ownerId: 'owner-C' }), { released: true });

    const reused = pool.acquire('owner-D');
    assert.equal(reused.slotIndex, c.slotIndex);
    assert.ok(reused.generation > c.generation);
    assert.deepEqual(pool.release(c.slotIndex, c.generation, 'owner-C'), { released: false, reason: 'stale-lease' });
    assert.equal(pool.checkLease(reused.slotIndex, reused.generation, 'owner-D').ok, true);
    assert.equal(pool.checkLease(b.slotIndex, b.generation, 'owner-B').ok, true, 'unrelated tenant b untouched');
  });
});

test('StaleLeaseError is thrown when throwOnStale=true, without touching current tenant', () => {
  const pool = createTreeKeyPool({ size: 1, throwOnStale: true });
  const first = pool.acquire('first');
  pool.release(first.slotIndex, first.generation, 'first');
  const second = pool.acquire('second');
  assert.throws(() => pool.release(first.slotIndex, first.generation, 'first'), StaleLeaseError);
  assert.equal(pool.checkLease(second.slotIndex, second.generation, 'second').ok, true);
});
