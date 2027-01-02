// M1330 (imgreg-wave27-82as): image-registry key lifecycle invariants.
//
// Contract under test (from the wave-27 brief: "Image registry lifecycle
// must not evict shared entries prematurely or return stale failed state"):
//   - registerResource() creates the entry with one hold. acquire(key)
//     takes an additional shared hold (and loads). release(key) drops
//     exactly one hold: a single release against a doubly-held key MUST
//     keep the entry (texture intact, still loadable); only the FINAL
//     release (or releaseAll) evicts the entry and frees its texture.
//   - A failed entry must not return stale failed state to new holders:
//     acquire() on a settled-error entry clears the cached rejection and
//     retries the decode, while loadErrors stays cumulative and
//     getState()/getError()/getStats() reconcile. A fresh
//     registerResource() supersedes a failed generation the same way.
//     load()-only callers keep the historical same-generation cached
//     rejection replay (M692), pinned by the existing suites.
//   - Distinct keys (URLs) are isolated: holds, failures and evictions on
//     one key never affect another key.
//   - releaseAll() is the global teardown: it evicts every entry
//     regardless of hold count and invalidates in-flight loads.
//
// Single-hold semantics stay pinned too: a lone-hold release evicts, a
// re-register supersedes the previous descriptor, a resolved load
// memoizes. Pure Node only: the texture manager is a fake counting
// create/release calls; no GL, no Chrome.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createImageRegistry } from '../../src/air-texture/image-registry.mjs';

function makeFakeTextureManager() {
  let nextTexId = 1;
  const liveTexIds = new Set();
  const releasedTexIds = [];
  return {
    releasedTexIds,
    createTexture() {
      const texId = nextTexId;
      nextTexId += 1;
      liveTexIds.add(texId);
      return texId;
    },
    release(texId) {
      releasedTexIds.push(texId);
      liveTexIds.delete(texId);
    },
    liveCount() {
      return liveTexIds.size;
    },
    hasTex(texId) {
      return liveTexIds.has(texId);
    },
  };
}

function goodDescriptor(byte) {
  return { mime: 'image/png', bytes: new Uint8Array([byte]) };
}

function makeRegistry(decodeImageBytes, tm = makeFakeTextureManager()) {
  return {
    tm,
    registry: createImageRegistry({ textureManager: tm, decodeImageBytes }),
  };
}

function errorEntryCount(errorCodes) {
  return Object.values(errorCodes).reduce((sum, count) => sum + count, 0);
}

test('double acquire shares one entry: single release keeps it, final release evicts it', async () => {
  let decodeCalls = 0;
  const { registry, tm } = makeRegistry(async () => {
    decodeCalls += 1;
    return { image: { width: 2, height: 2 }, width: 2, height: 2 };
  });

  registry.registerResource('hero', goodDescriptor(1)); // hold 1 (register)
  const texId1 = await registry.acquire('hero');        // hold 2 (acquire + load)
  const texId2 = await registry.acquire('hero');        // hold 3 (acquire, ready replay)
  assert.equal(texId1, texId2, 'shared holders resolve to the same texture');
  assert.equal(decodeCalls, 1, 'shared entry decodes exactly once');
  assert.equal(tm.liveCount(), 1);

  // Each release drops exactly one hold; the entry survives until the last.
  assert.equal(registry.release('hero'), true);
  assert.equal(registry.has('hero'), true, 'first release of a three-hold key must keep the entry');
  assert.equal(registry.get('hero'), texId1, 'kept entry still serves its texture');
  assert.equal(registry.getState('hero'), 'ready');
  assert.equal(tm.hasTex(texId1), true, 'kept entry texture must not be released');
  assert.equal(tm.releasedTexIds.length, 0);

  assert.equal(registry.release('hero'), true);
  assert.equal(registry.has('hero'), true, 'second release (two holds left) still keeps the entry');
  assert.equal(registry.get('hero'), texId1);
  assert.equal(tm.hasTex(texId1), true);

  assert.equal(registry.release('hero'), true, 'final release removes the entry');
  assert.equal(registry.has('hero'), false);
  assert.equal(tm.hasTex(texId1), false, 'final release frees the texture');
  assert.deepEqual(tm.releasedTexIds, [texId1], 'texture released exactly once at eviction');
  assert.equal(registry.release('hero'), false, 'releasing an evicted key is a no-op');
});

test('acquire on a registered-but-unloaded key loads it under the shared hold', async () => {
  const { registry, tm } = makeRegistry(async () => ({ image: { width: 2, height: 2 }, width: 2, height: 2 }));

  registry.registerResource('icon', goodDescriptor(1));
  const texId = await registry.acquire('icon');
  assert.equal(registry.get('icon'), texId);
  assert.equal(registry.getState('icon'), 'ready');

  // register hold + acquire hold = 2: one release leaves a ready entry.
  assert.equal(registry.release('icon'), true);
  assert.equal(registry.has('icon'), true, 'single release must keep a doubly-held key');
  assert.equal(tm.hasTex(texId), true);

  assert.equal(registry.release('icon'), true);
  assert.equal(registry.has('icon'), false, 'final release evicts');
  assert.deepEqual(tm.releasedTexIds, [texId], 'texture released exactly once');
});

test('fresh acquire after a settled failure rejects with sticky error instead of retrying (ADR-037)', async () => {
  let attempt = 0;
  const { registry, tm } = makeRegistry(async () => {
    attempt += 1;
    if (attempt === 1) {
      const err = new Error('transient decode failure');
      err.code = 'ERR_TRANSIENT';
      throw err;
    }
    return { image: { width: 2, height: 2 }, width: 2, height: 2 };
  });

  registry.registerResource('flaky', goodDescriptor(1));
  await assert.rejects(registry.load('flaky'), /transient decode failure/);
  assert.equal(registry.getState('flaky'), 'error');
  assert.equal(attempt, 1);

  // load()-only replay would return the cached rejection (M692); a FRESH
  // HOLDER via acquire() must retry the decode instead.
  await assert.rejects(registry.acquire('flaky'), /transient decode failure/);
  assert.equal(attempt, 1, 'ADR-037: acquire must NOT silently retry a failed decode');
  assert.equal(registry.getState('flaky'), 'error');

  const stats = registry.getStats();
  assert.equal(stats.loads, 1);
  assert.equal(stats.loadErrors, 1);
  assert.equal(stats.states.ready, 0);
  assert.equal(stats.states.error, 1);
  assert.equal(errorEntryCount(stats.errorCodes), stats.states.error);
});

test('acquire lands on the latest failure, not a stale earlier error, when retries keep failing', async () => {
  let attempt = 0;
  const { registry } = makeRegistry(async () => {
    attempt += 1;
    const err = new Error(`failure ${attempt}`);
    err.code = 'ERR_DECODE';
    throw err;
  });

  registry.registerResource('unstable', goodDescriptor(1));
  await assert.rejects(registry.load('unstable'), /failure 1/);
  assert.equal(registry.getError('unstable').message, 'failure 1');

  await assert.rejects(registry.acquire('unstable'), /failure 1/);
  assert.equal(attempt, 1, 'acquire after a settled failure must NOT retry the decode');
  assert.equal(registry.getState('unstable'), 'error');
  assert.equal(registry.getError('unstable').message, 'failure 1');

  const stats = registry.getStats();
  assert.equal(stats.loads, 1);
  assert.equal(stats.loadErrors, 1);
  assert.equal(stats.states.error, 1);
  assert.deepEqual(stats.errorCodes, { ERR_DECODE: 1 });
  assert.equal(errorEntryCount(stats.errorCodes), stats.states.error);
});

test('shared failure: concurrent acquires share one flight and one recorded error', async () => {
  const gate = { promise: null, resolve: null, reject: null };
  gate.promise = new Promise((resolve, reject) => { gate.resolve = resolve; gate.reject = reject; });
  const boom = new Error('corrupt header');
  let decodeCalls = 0;
  const { registry, tm } = makeRegistry(async () => {
    decodeCalls += 1;
    await gate.promise;
    throw boom;
  });

  registry.registerResource('broken', goodDescriptor(1));
  const p1 = registry.acquire('broken');
  const p2 = registry.acquire('broken');
  assert.equal(p1, p2, 'in-flight shared acquires return the same promise');

  gate.reject(boom);
  await assert.rejects(p1, (err) => err === boom);
  await assert.rejects(p2, (err) => err === boom);
  assert.equal(decodeCalls, 1, 'shared flight decodes once');
  assert.equal(registry.getState('broken'), 'error');
  assert.equal(registry.getError('broken'), boom);
  assert.equal(tm.liveCount(), 0, 'failed flight creates no texture');

  const stats = registry.getStats();
  assert.equal(stats.loads, 1);
  assert.equal(stats.loadErrors, 1, 'shared failure counts once');
  assert.equal(stats.states.error, 1);
});

test('failed-entry holds drain one by one without evicting early', async () => {
  const { registry } = makeRegistry(async () => { throw new Error('always broken'); });

  registry.registerResource('broken', goodDescriptor(1)); // hold 1
  await assert.rejects(registry.acquire('broken'), /always broken/); // hold 2, settled error

  assert.equal(registry.release('broken'), true);
  assert.equal(registry.has('broken'), true, 'single release must keep a doubly-held failed entry');
  assert.equal(registry.getState('broken'), 'error');
  assert.ok(registry.getError('broken') instanceof Error);

  assert.equal(registry.release('broken'), true, 'final release evicts the failed entry');
  assert.equal(registry.has('broken'), false);
  assert.equal(registry.getError('broken'), undefined);
  assert.deepEqual(registry.getStats().errorCodes, {}, 'evicted failure leaves live errorCodes');
});

test('release during flight holds the entry until the last hold; late settle is recycled once', async () => {
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  let decodeCalls = 0;
  const { registry, tm } = makeRegistry(async () => {
    decodeCalls += 1;
    await gate;
    return { image: { width: 2, height: 2 }, width: 2, height: 2 };
  });

  registry.registerResource('slow', goodDescriptor(1)); // hold 1
  const p1 = registry.acquire('slow');                  // hold 2, in flight
  const p2 = registry.load('slow');                     // no-hold waiter on the same flight
  assert.equal(p1, p2, 'load() joins the in-flight shared promise');
  assert.equal(registry.getState('slow'), 'loading');

  // Dropping one hold mid-flight must not orphan the other holder.
  assert.equal(registry.release('slow'), true);
  assert.equal(registry.has('slow'), true, 'mid-flight release of one hold keeps the entry for the remaining holder');
  assert.equal(registry.getState('slow'), 'loading');

  releaseGate();
  const texId = await p1;
  assert.equal(await p2, texId, 'surviving holder still resolves to the same texture');
  assert.equal(decodeCalls, 1, 'shared flight decodes once');
  assert.equal(registry.get('slow'), texId);
  assert.equal(registry.getState('slow'), 'ready');

  // Final release evicts and frees the texture exactly once.
  assert.equal(registry.release('slow'), true);
  assert.equal(registry.has('slow'), false, 'last release evicts the completed entry');
  assert.equal(tm.hasTex(texId), false);
  assert.deepEqual(tm.releasedTexIds, [texId], 'texture released exactly once');
});

test('final release during flight invalidates the flight; late texture recycled, never returned', async () => {
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  const { registry, tm } = makeRegistry(async () => {
    await gate;
    return { image: { width: 2, height: 2 }, width: 2, height: 2 };
  });

  registry.registerResource('slow', goodDescriptor(1));
  const pending = registry.acquire('slow');

  assert.equal(registry.release('slow'), true); // drops acquire hold; register hold remains
  assert.equal(registry.has('slow'), true);
  assert.equal(registry.release('slow'), true); // final hold: evict mid-flight
  assert.equal(registry.has('slow'), false);

  releaseGate();
  await assert.rejects(pending, /released or replaced while loading/);
  assert.equal(tm.liveCount(), 0, 'late texture must be recycled, not leaked');
  assert.equal(registry.getStats().loadErrors, 1, 'invalidated settle counts as one load error');
});

test('re-register supersedes: old holders keep the key, new descriptor wins', async () => {
  let decodeCalls = 0;
  const { registry, tm } = makeRegistry(async (bytes) => {
    decodeCalls += 1;
    assert.equal(bytes[0], 2, 'replacement descriptor bytes win');
    return { image: { width: 3, height: 3 }, width: 3, height: 3 };
  });

  registry.registerResource('card', goodDescriptor(1));
  registry.registerResource('card', goodDescriptor(2));
  const texId = await registry.acquire('card');
  assert.equal(decodeCalls, 1, 'replacement descriptor decodes once');
  assert.equal(tm.liveCount(), 1);

  // holds: register(1, inherited by the superseding register) + acquire(2).
  assert.equal(registry.release('card'), true);
  assert.equal(registry.get('card'), texId, 'early release must not evict the replacement entry');
  assert.equal(tm.hasTex(texId), true);
  assert.equal(registry.has('card'), true, 'one hold remains');
  assert.equal(registry.release('card'), true, 'final release evicts');
  assert.equal(registry.has('card'), false);
  assert.equal(tm.hasTex(texId), false);
});

test('re-register after failure supersedes the failed generation (retry path stays)', async () => {
  let attempt = 0;
  const { registry } = makeRegistry(async () => {
    attempt += 1;
    if (attempt === 1) throw new Error('first descriptor broken');
    return { image: { width: 2, height: 2 }, width: 2, height: 2 };
  });

  registry.registerResource('retry', goodDescriptor(1));
  await assert.rejects(registry.load('retry'), /first descriptor broken/);
  assert.equal(registry.getState('retry'), 'error');

  registry.registerResource('retry', goodDescriptor(2));
  const texId = await registry.load('retry');
  assert.equal(attempt, 2, 're-registered descriptor retries the decode');
  assert.equal(registry.getState('retry'), 'ready');
  assert.equal(registry.getError('retry'), null);

  const stats = registry.getStats();
  assert.equal(stats.loads, 2);
  assert.equal(stats.loadErrors, 1, 'past failure stays in the cumulative count');
  assert.deepEqual(stats.errorCodes, {});
});

test('single-hold lifecycle is unchanged: lone release still evicts immediately', async () => {
  const { registry, tm } = makeRegistry(async () => ({ image: { width: 1, height: 1 }, width: 1, height: 1 }));

  registry.registerResource('solo', { source: { width: 1, height: 1 }, width: 1, height: 1 });
  const texId = await registry.load('solo');
  assert.equal(registry.get('solo'), texId);

  assert.equal(registry.release('solo'), true);
  assert.equal(registry.has('solo'), false, 'one hold out of one evicts on release');
  assert.equal(tm.hasTex(texId), false, 'lone-hold release frees the texture');
  assert.equal(registry.release('solo'), false, 'second release is an unknown-key no-op');
});

test('acquire unknown key rejects without taking a hold; release of unknown key is a no-op', async () => {
  const { registry } = makeRegistry(async () => ({ image: { width: 1, height: 1 }, width: 1, height: 1 }));

  await assert.rejects(registry.acquire('missing'), /unregistered resource/);
  assert.equal(registry.has('missing'), false);
  assert.equal(registry.release('missing'), false);
  assert.equal(registry.getStats().releases, 0, 'no-op acquire/release does not count');
});

test('distinct keys are isolated: holds, failures and evictions stay per key (URLs)', async () => {
  let decodeCalls = 0;
  const { registry, tm } = makeRegistry(async (bytes) => {
    decodeCalls += 1;
    if (bytes[0] === 9) throw new Error('bad url');
    return { image: { width: 2, height: 2 }, width: 2, height: 2 };
  });

  registry.registerResource('a.png', goodDescriptor(1));
  registry.registerResource('b.png', goodDescriptor(2));
  registry.registerResource('bad.png', goodDescriptor(9));

  const texA = await registry.acquire('a.png'); // holds a:2
  const texB = await registry.acquire('b.png'); // holds b:2
  assert.notEqual(texA, texB, 'distinct keys decode distinct textures');
  await assert.rejects(registry.acquire('bad.png'), /bad url/); // holds bad:2, error

  // Releasing a.png must not touch b.png or the failed entry.
  assert.equal(registry.release('a.png'), true);
  assert.equal(registry.has('a.png'), true, 'first release keeps a.png (one hold left)');
  assert.equal(registry.get('b.png'), texB, 'b.png untouched by a.png release');
  assert.equal(registry.getState('bad.png'), 'error', 'bad.png failure stays with bad.png');

  // Evicting a.png fully must not evict b.png.
  assert.equal(registry.release('a.png'), true);
  assert.equal(registry.has('a.png'), false);
  assert.equal(registry.has('b.png'), true, 'evicting a.png must not evict b.png');
  assert.equal(registry.get('b.png'), texB);
  assert.equal(tm.hasTex(texB), true, 'b.png texture survives a.png eviction');
  assert.equal(tm.hasTex(texA), false);

  const stats = registry.getStats();
  assert.equal(stats.resources, 2);
  assert.equal(stats.states.ready, 1);
  assert.equal(stats.states.error, 1);
  assert.equal(errorEntryCount(stats.errorCodes), stats.states.error);
  assert.equal(decodeCalls, 3, 'each distinct key decoded exactly once');
});

test('releaseAll evicts every entry regardless of hold count and frees textures once', async () => {
  const { registry, tm } = makeRegistry(async () => ({ image: { width: 2, height: 2 }, width: 2, height: 2 }));

  registry.registerResource('one', goodDescriptor(1));
  registry.registerResource('one', goodDescriptor(1));
  const texOne = await registry.acquire('one');
  registry.registerResource('two', goodDescriptor(2));
  const texTwo = await registry.acquire('two');

  registry.releaseAll();
  assert.equal(registry.has('one'), false, 'releaseAll drops multi-hold entries');
  assert.equal(registry.has('two'), false);
  assert.equal(tm.hasTex(texOne), false);
  assert.equal(tm.hasTex(texTwo), false);
  assert.equal(registry.getStats().resources, 0);
});

test('releaseAll invalidates an in-flight shared load and recycles its late texture once', async () => {
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  const { registry, tm } = makeRegistry(async () => {
    await gate;
    return { image: { width: 2, height: 2 }, width: 2, height: 2 };
  });

  registry.registerResource('slow', goodDescriptor(1));
  const p1 = registry.acquire('slow');
  const p2 = registry.load('slow');
  assert.equal(p1, p2, 'waiters share the in-flight promise');

  registry.releaseAll();
  assert.equal(registry.has('slow'), false);

  releaseGate();
  await assert.rejects(p1, /released or replaced while loading/);
  await assert.rejects(p2, /released or replaced while loading/);
  assert.equal(tm.liveCount(), 0, 'late texture must be recycled, not leaked');
  assert.equal(registry.getStats().loadErrors, 1, 'shared in-flight failure counts once');
});

test('throwing host release on final eviction keeps the entry held and retryable', async () => {
  let failRelease = true;
  const released = [];
  const registry = createImageRegistry({
    textureManager: {
      createTexture() { return 42; },
      release(id) {
        released.push(id);
        if (failRelease) throw new Error('release boom');
      },
    },
    decodeImageBytes: async () => ({ image: {}, width: 2, height: 2 }),
  });

  registry.registerResource('r', goodDescriptor(1));
  await registry.acquire('r'); // holds 2 (register + acquire)

  registry.release('r'); // drops acquire hold, entry kept
  assert.throws(() => registry.release('r'), (err) => err && err.name === 'ImageRegistryError' && err.code === 'ERR_AIR_TEXTURE_RELEASE_FAILED');
  assert.equal(registry.has('r'), true, 'failed final release leaves the entry intact');
  assert.equal(registry.get('r'), 42);
  assert.equal(registry.getStats().releases, 0, 'failed eviction is not counted');

  failRelease = false;
  assert.equal(registry.release('r'), true, 'retry completes the eviction');
  assert.equal(registry.has('r'), false);
  assert.equal(registry.getStats().releases, 1);
  assert.deepEqual(released, [42, 42]);
});

test('stats reconcile across holds, retries and evictions (loads/loadErrors/states)', async () => {
  let attempt = 0;
  const { registry, tm } = makeRegistry(async () => {
    attempt += 1;
    if (attempt === 1) throw new Error('first attempt fails');
    return { image: { width: 2, height: 2 }, width: 2, height: 2 };
  });

  registry.registerResource('k', goodDescriptor(1)); // hold 1
  await assert.rejects(registry.load('k'), /first attempt fails/);
  let stats = registry.getStats();
  assert.equal(stats.loads, 1);
  assert.equal(stats.loadErrors, 1);
  assert.equal(stats.states.error, 1);
  assert.equal(errorEntryCount(stats.errorCodes), stats.states.error);

  registry.registerResource('k', goodDescriptor(2));
  const texId = await registry.acquire('k');
  stats = registry.getStats();
  assert.equal(stats.loads, 2, 'retry counts as a new load attempt');
  assert.equal(stats.loadErrors, 1);
  assert.equal(stats.states.ready, 1);
  assert.deepEqual(stats.errorCodes, {});
  assert.equal(tm.hasTex(texId), true);

  registry.release('k');
  assert.equal(registry.has('k'), true, 'one hold remains after first release');
  assert.equal(registry.get('k'), texId);
  registry.release('k');
  assert.equal(registry.has('k'), false, 'final release evicts');
  assert.equal(tm.hasTex(texId), false);
});

test('releaseAll attempts every owned texture before throwing first wrapped failure with cause', async () => {
  const attempts = [];
  const firstBoom = new Error('first release boom');
  const registry = createImageRegistry({
    textureManager: {
      createTexture(opts) { return opts.width * 10; },
      release(id) {
        attempts.push(id);
        if (id === 10) throw firstBoom;
        if (id === 20) throw new Error('second release boom');
      },
    },
  });

  registry.registerResource('a', { source: {}, width: 1, height: 1 });
  registry.registerResource('b', { source: {}, width: 2, height: 1 });
  registry.registerResource('c', { source: {}, width: 3, height: 1 });
  await registry.load('a');
  await registry.load('b');
  await registry.load('c');

  assert.throws(
    () => registry.releaseAll(),
    (err) => err && err.name === 'ImageRegistryError'
      && err.code === 'ERR_AIR_TEXTURE_RELEASE_FAILED'
      && err.cause === firstBoom,
  );
  assert.deepEqual(attempts, [10, 20, 30], 'every owned texture handle is attempted in order');
  assert.equal(registry.getStats().resources, 0, 'registry cleared after releaseAll failure');
  assert.equal(registry.has('a'), false);
  assert.equal(registry.has('b'), false);
  assert.equal(registry.has('c'), false);
});

test('releaseAll surfaces ERR_AIR_TEXTURE_RELEASE_FAILED with original non-string-coercible cause', async () => {
  const hostile = Object.create(null);
  const evilString = {
    toString() { throw new Error('toString boom'); },
    valueOf() { throw new Error('valueOf boom'); },
  };
  for (const thrownValue of [hostile, evilString]) {
    const registry = createImageRegistry({
      textureManager: {
        createTexture() { return 7; },
        release() { throw thrownValue; },
      },
    });
    registry.registerResource('x', { source: {}, width: 1, height: 1 });
    await registry.load('x');

    assert.throws(
      () => registry.releaseAll(),
      (err) => err && err.name === 'ImageRegistryError'
        && err.code === 'ERR_AIR_TEXTURE_RELEASE_FAILED'
        && err.cause === thrownValue,
    );
    assert.equal(registry.getStats().resources, 0);

    registry.registerResource('y', { source: {}, width: 1, height: 1 });
    await registry.load('y');
    assert.throws(
      () => registry.release('y'),
      (err) => err && err.name === 'ImageRegistryError'
        && err.code === 'ERR_AIR_TEXTURE_RELEASE_FAILED'
        && err.cause === thrownValue,
    );
  }
});
