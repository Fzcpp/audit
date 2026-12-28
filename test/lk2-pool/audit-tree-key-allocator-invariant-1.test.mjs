import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PoolExhaustedError,
  StaleLeaseError,
  createTreeKeyPool,
} from '../../src/lk2-pool/tree-key-allocator.mjs';

// M1159 invariant hardening: hostile inputs must fail with the module's own
// TypeError/RangeError (never a leaked getter/Proxy/Symbol.toPrimitive throw),
// numeric -0 must be canonicalized, generations must be safe integers, and
// lease-shaped objects must be read exactly once per operation.

function throwsType(fn, pattern) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof TypeError, `expected TypeError, got ${err?.constructor?.name}: ${err?.message}`);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
}

function throwsRange(fn, pattern) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof RangeError, `expected RangeError, got ${err?.constructor?.name}: ${err?.message}`);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
}

test('ownerId validation never leaks Symbol.toPrimitive / toString throws', () => {
  const pool = createTreeKeyPool({ size: 1 });
  const evilPrim = {};
  Object.defineProperty(evilPrim, Symbol.toPrimitive, {
    get() { throw new Error('BOOM-getter-toPrimitive'); },
  });
  throwsType(() => pool.acquire(evilPrim), /ownerId must be/);
  throwsType(() => pool.acquire({ toString() { throw new Error('BOOM-toString'); } }), /ownerId must be/);
  throwsType(() => pool.acquire(Object.create(null)), /ownerId must be/);
  assert.equal(pool.activeCount, 0);
});

test('numeric and boxed ownerIds are rejected without coercion; -0 canonicalizes to 0', () => {
  const pool = createTreeKeyPool({ size: 2 });
  throwsType(() => pool.acquire(10n), /ownerId must be/);
  throwsType(() => pool.acquire(Symbol('x')), /ownerId must be/);
  throwsType(() => pool.acquire(new String('A')), /ownerId must be/);
  throwsType(() => pool.acquire(new Number(0)), /ownerId must be/);
  throwsType(() => pool.acquire(Infinity), /ownerId must be/);

  const lease = pool.acquire(-0);
  assert.ok(Object.is(lease.ownerId, 0), '-0 ownerId canonicalized to +0');
  assert.equal(pool.checkLease(lease.slotIndex, lease.generation, -0).ok, true);
  assert.deepEqual(pool.release(lease.slotIndex, lease.generation, -0), { released: true });
});

test('slotIndex -0 canonicalizes; BigInt/string slotIndex and generation are RangeError', () => {
  const pool = createTreeKeyPool({ size: 2 });
  const lease = pool.acquire('A');
  const checked = pool.checkLease(-0, lease.generation, 'A');
  assert.equal(checked.ok, true);
  assert.ok(Object.is(checked.slotIndex, 0), 'checkLease echoes +0 slotIndex');

  throwsRange(() => pool.release(BigInt(lease.slotIndex), lease.generation, 'A'));
  throwsRange(() => pool.release('0', lease.generation, 'A'));
  throwsRange(() => pool.release(lease.slotIndex, BigInt(lease.generation), 'A'));
  throwsRange(() => pool.release(lease.slotIndex, Number.MAX_SAFE_INTEGER + 2, 'A'));
  assert.equal(pool.checkLease(lease).ok, true, 'rejected releases leave the lease live');
  assert.deepEqual(pool.release(-0, lease.generation, 'A'), { released: true });
});

test('generation must be a positive safe integer in check/touch/assert/pin/unpin/isPinned', () => {
  const pool = createTreeKeyPool({ size: 1 });
  const lease = pool.acquire('A');
  for (const bad of [NaN, Infinity, -Infinity, 0, -1, 1.5, '1', 1n, null]) {
    throwsRange(() => pool.checkLease(lease.slotIndex, bad, 'A'), /generation/);
    throwsRange(() => pool.pin(lease.slotIndex, bad, 'A'), /generation/);
    throwsRange(() => pool.unpin(lease.slotIndex, bad, 'A'), /generation/);
    throwsRange(() => pool.isPinned(lease.slotIndex, bad));
  }
  // Positional undefined generation means "no generation claimed" (the
  // documented slot-only probe form): check/touch report stale-lelease,
  // assertLease throws StaleLeaseError, isPinned reports false for a free
  // slot. None of them may touch pin state.
  assert.equal(pool.isPinned(lease.slotIndex), false);
  assert.equal(pool.checkLease(lease.slotIndex, undefined, 'A').status, 'stale-lease');
  assert.equal(pool.touch(lease.slotIndex, undefined, 'A').status, 'stale-lease');
  assert.throws(() => pool.assertLease(lease.slotIndex, undefined, 'A'), StaleLeaseError);
  assert.equal(pool.checkLease(lease).ok, true);
  assert.equal(pool.inspectSlot(lease.slotIndex).pinCount, 0);
});

test('throwing lease getters surface as TypeError and never touch slot state', () => {
  const pool = createTreeKeyPool({ size: 2 });
  const lease = pool.acquire('A');
  const other = pool.acquire('B');

  const evilSlot = { generation: lease.generation, ownerId: 'A' };
  Object.defineProperty(evilSlot, 'slotIndex', { get() { throw new Error('BOOM-slotIndex'); } });
  throwsType(() => pool.release(evilSlot), /failed to read/);
  throwsType(() => pool.checkLease(evilSlot), /failed to read/);
  throwsType(() => pool.pin(evilSlot), /failed to read/);

  const evilGen = { slotIndex: lease.slotIndex, ownerId: 'A' };
  Object.defineProperty(evilGen, 'generation', { get() { throw new Error('BOOM-generation'); } });
  throwsType(() => pool.release(evilGen), /failed to read/);
  throwsType(() => pool.pin(evilGen), /failed to read/);

  const evilOwner = { slotIndex: lease.slotIndex, generation: lease.generation };
  Object.defineProperty(evilOwner, 'ownerId', { get() { throw new Error('BOOM-ownerId'); } });
  throwsType(() => pool.checkLease(evilOwner), /failed to read/);
  throwsType(() => pool.release(evilOwner), /failed to read/);

  const proxy = new Proxy({}, { get() { throw new Error('BOOM-proxy'); } });
  throwsType(() => pool.release(proxy), /failed to read/);
  throwsType(() => pool.isPinned(proxy), /failed to read/);

  assert.equal(pool.checkLease(lease).ok, true);
  assert.equal(pool.checkLease(other).ok, true);
  assert.equal(pool.activeCount, 2);
});

test('lease-shaped objects are read exactly once per operation (change-between-reads cannot retarget)', () => {
  const pool = createTreeKeyPool({ size: 2 });
  const a = pool.acquire('A');
  const b = pool.acquire('B');
  const tickA = pool.inspectSlot(a.slotIndex).lastUsedTick;
  const tickB = pool.inspectSlot(b.slotIndex).lastUsedTick;

  let slotReads = 0;
  let genReads = 0;
  const evil = {};
  Object.defineProperty(evil, 'slotIndex', {
    get() { slotReads += 1; return slotReads === 1 ? a.slotIndex : b.slotIndex; },
  });
  Object.defineProperty(evil, 'generation', {
    get() { genReads += 1; return genReads === 1 ? a.generation : b.generation; },
  });
  Object.defineProperty(evil, 'ownerId', { get() { return 'A'; } });

  const touched = pool.touch(evil);
  assert.equal(touched.ok, true);
  assert.equal(touched.slotIndex, a.slotIndex);
  assert.equal(touched.treeKey, a.treeKey);
  assert.equal(slotReads, 1, 'touch reads slotIndex once');
  assert.equal(genReads, 1, 'touch reads generation once');
  assert.ok(pool.inspectSlot(a.slotIndex).lastUsedTick > tickA, 'slot A was touched');
  assert.equal(pool.inspectSlot(b.slotIndex).lastUsedTick, tickB, 'slot B untouched');
});

test('foreign-brand error path does not re-read throwing slotIndex (StaleLeaseError stays typed)', () => {
  const mine = createTreeKeyPool({ size: 1 });
  const foreign = createTreeKeyPool({ size: 1 });
  const foreignLease = foreign.acquire('shared-owner');
  const sym = Object.getOwnPropertySymbols(foreignLease)[0];
  assert.equal(typeof sym, 'symbol');

  const evilForeign = {};
  Object.defineProperty(evilForeign, sym, { get() { return foreign; } });
  Object.defineProperty(evilForeign, 'slotIndex', { get() { throw new Error('BOOM-foreign-slot'); } });
  Object.defineProperty(evilForeign, 'generation', { get() { return 1; } });
  Object.defineProperty(evilForeign, 'ownerId', { get() { return 'shared-owner'; } });

  assert.throws(() => mine.release(evilForeign), (err) => {
    assert.ok(err instanceof StaleLeaseError, `expected StaleLeaseError, got ${err?.constructor?.name}: ${err?.message}`);
    assert.match(err.message, /different TreeKeyPool/);
    return true;
  });
});

test('constructor options: throwing getters and evil numerics fail with module TypeError/RangeError', () => {
  const evilPrefix = {};
  Object.defineProperty(evilPrefix, 'prefix', { get() { throw new Error('BOOM-prefix'); } });
  // Options object itself must stay plain for this module; the field getter is what explodes.
  throwsType(() => createTreeKeyPool(evilPrefix), /failed to read option prefix/);

  const proxyOpts = new Proxy({}, { get() { throw new Error('BOOM-proxy-opt'); } });
  throwsType(() => createTreeKeyPool(proxyOpts), /options must be an object/);

  const evilSize = { toString() { throw new Error('BOOM-size'); }, valueOf() { return 1; } };
  throwsRange(() => createTreeKeyPool({ size: evilSize }), /size/);
  throwsRange(() => createTreeKeyPool({ size: 1, maxKeyBytes: Infinity }), /maxKeyBytes/);
  throwsRange(() => createTreeKeyPool({ size: 1, policy: Symbol('p') }), /policy/);
  throwsType(() => createTreeKeyPool({ size: 1, prefix: Symbol('p') }), /prefix/);
  throwsType(() => createTreeKeyPool({ size: 1, prefix: 10n }), /prefix/);
});

test('reservedKeys/forbiddenPrefixes: throwing entries are TypeError; __proto__/constructor keys are inert data', () => {
  const arr = ['ok'];
  Object.defineProperty(arr, '1', { get() { throw new Error('BOOM-arr'); } });
  throwsType(() => createTreeKeyPool({ size: 1, reservedKeys: arr }), /failed to read entry/);

  const proxyArr = new Proxy(['x'], { get() { throw new Error('BOOM-arr-proxy'); } });
  throwsType(() => createTreeKeyPool({ size: 1, reservedKeys: proxyArr }), /failed to read/);

  function* gen() { yield 'x'; }
  throwsType(() => createTreeKeyPool({ size: 1, reservedKeys: gen() }), /expected string, array or Set/);

  const pool = createTreeKeyPool({
    size: 2,
    prefix: 'p:',
    reservedKeys: ['__proto__', 'constructor'],
    forbiddenPrefixes: ['__proto__'],
  });
  assert.deepEqual(pool.treeKeys, ['p:0', 'p:1']);
  assert.deepEqual([...pool.reservedKeys], ['__proto__', 'constructor']);
  assert.equal({}.polluted, undefined, 'no prototype pollution');
  assert.equal(Object.prototype.polluted, undefined);
});

test('constructor does not mutate caller options or list inputs (defensive copies)', () => {
  const reserved = ['x', 'y'];
  const forbidden = ['zz'];
  const opts = { size: 1, prefix: 'p:', reservedKeys: reserved, forbiddenPrefixes: forbidden };
  const before = JSON.stringify(opts);
  const pool = createTreeKeyPool(opts);
  assert.equal(JSON.stringify(opts), before, 'options object untouched');
  reserved.push('ZZZ');
  forbidden.push('p:');
  assert.deepEqual([...pool.reservedKeys], ['x', 'y']);
  assert.deepEqual([...pool.forbiddenPrefixes], ['zz']);
});

test('acquire options: only pin===true pins; array/Date/string options are TypeError; getters are TypeError', () => {
  const pool = createTreeKeyPool({ size: 3 });
  assert.equal(pool.isPinned(pool.acquire('A', { pin: 'false' })), false, "string 'false' must not pin");
  assert.equal(pool.isPinned(pool.acquire('B', { pin: 1 })), false, 'pin 1 must not pin');
  assert.equal(pool.isPinned(pool.acquire('C', { pin: true })), true);

  throwsType(() => pool.acquire('D', []), /object or boolean/);
  throwsType(() => pool.acquire('D', new Date()), /object or boolean/);
  throwsType(() => pool.acquire('D', 'pin'), /object or boolean/);

  const evilPin = {};
  Object.defineProperty(evilPin, 'pin', { get() { throw new Error('BOOM-pin'); } });
  throwsType(() => pool.acquire('E', evilPin), /failed to read option pin/);

  const evilSignal = {};
  Object.defineProperty(evilSignal, 'signal', { get() { throw new Error('BOOM-signal'); } });
  throwsType(() => pool.acquire('E', evilSignal), /failed to read option signal/);
});

test('throwOnStale requires === true (truthy strings do not enable throwing)', () => {
  const pool = createTreeKeyPool({ size: 1, throwOnStale: 'false' });
  const lease = pool.acquire('A');
  assert.deepEqual(pool.release(lease), { released: true });
  assert.deepEqual(pool.release(lease), { released: false, reason: 'stale-lease' });
});

test('signal handling: throwing aborted is a typed TypeError; non-signal values are ignored', async () => {
  const pool = createTreeKeyPool({ size: 1 });
  const badSignal = {};
  Object.defineProperty(badSignal, 'aborted', { get() { throw new Error('BOOM-aborted'); } });
  badSignal.addEventListener = () => {};
  throwsType(() => pool.acquire('A', { signal: badSignal }), /failed to read aborted/);
  assert.equal(pool.activeCount, 0, 'failed acquire consumes no slot or generation');

  const lease = pool.acquire('A', { signal: 42 });
  assert.equal(lease.ownerId, 'A', 'non-object signal is ignored (no abort state to read)');
  assert.deepEqual(pool.release(lease), { released: true });

  // acquireAsync validates synchronously (matching the established contract):
  // invalid owner/options throw TypeError immediately instead of rejecting.
  throwsType(() => pool.acquireAsync('', {}), /ownerId must be/);
  throwsType(() => pool.acquireAsync('A', 'pin'), /object or boolean/);
  throwsType(() => pool.acquireAsync('A', { signal: badSignal }), /failed to read aborted/);
  assert.equal(pool.queueLength, 0);
});

test('acquireAsync reads signal.aborted exactly once (flip-after-read cannot abort a granted lease)', async () => {
  const pool = createTreeKeyPool({ size: 1 });
  let reads = 0;
  const flip = {};
  Object.defineProperty(flip, 'aborted', { get() { reads += 1; return reads > 1; } });
  flip.addEventListener = () => {};
  const lease = await pool.acquireAsync('X', { signal: flip });
  assert.equal(lease.ownerId, 'X');
  assert.equal(reads, 1, 'aborted read exactly once');
  assert.equal(pool.activeCount, 1);
  assert.deepEqual(pool.release(lease), { released: true });
});

test('acquireAsync with throwing addEventListener still queues and resolves on release', async () => {
  const pool = createTreeKeyPool({ size: 1 });
  const held = pool.acquire('holder');
  const badAdd = { addEventListener() { throw new Error('BOOM-add'); }, aborted: false };
  const pending = pool.acquireAsync('B', { signal: badAdd });
  assert.equal(pool.queueLength, 1, 'waiter is queued despite the throwing addEventListener');
  pool.release(held);
  const lease = await pending;
  assert.equal(lease.treeKey, held.treeKey);
  assert.equal(lease.ownerId, 'B');
});

test('queued acquireAsync still honours PoolExhaustedError shape when pool is drained', async () => {
  const pool = createTreeKeyPool({ size: 1, policy: 'reject' });
  pool.acquire('holder');
  await assert.rejects(pool.acquireAsync('late'), PoolExhaustedError);
  assert.equal(pool.queueLength, 0);
});
