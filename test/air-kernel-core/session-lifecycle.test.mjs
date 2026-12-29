import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  SESSION_LIFECYCLE_ERROR as E,
  AirKernelSessionError,
  createSessionLifecycle,
} from '../../src/air-kernel-core/session-lifecycle.mjs';

// Mock injected core exports mimicking the Rust `*_session_new/free` pair:
// new returns a monotonic non-zero u32, free records calls and tolerates
// unknown handles (like the real Rust exports).
function mockExports(namespace = 'air_layout') {
  let next = 1;
  const freed = [];
  const exp = {
    [`${namespace}_session_new`]() {
      const h = next;
      next += 1;
      return h;
    },
    [`${namespace}_session_free`](handle) {
      freed.push(handle >>> 0);
      return handle !== 0 ? 1 : 0;
    },
  };
  return { exp, freed, peekNext: () => next };
}

function expectCode(fn, code) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof AirKernelSessionError, `expected AirKernelSessionError, got ${err}`);
    assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
    return true;
  });
}

test('M103: createSessionLifecycle validates options and injected exports', () => {
  expectCode(() => createSessionLifecycle(), E.INVALID_OPTIONS);
  expectCode(() => createSessionLifecycle(null), E.INVALID_OPTIONS);
  expectCode(() => createSessionLifecycle({ namespace: '', exports: {} }), E.INVALID_OPTIONS);
  expectCode(() => createSessionLifecycle({ namespace: 'air_layout' }), E.EXPORTS_REQUIRED);
  expectCode(() => createSessionLifecycle({ namespace: 'air_layout', exports: 'nope' }), E.EXPORTS_REQUIRED);
  expectCode(() => createSessionLifecycle({ namespace: 'air_layout', exports: {} }), E.EXPORT_MISSING);
  expectCode(
    () => createSessionLifecycle({ namespace: 'air_layout', exports: { air_layout_session_new: () => 1 } }),
    E.EXPORT_MISSING,
  );
  const { exp } = mockExports();
  expectCode(() => createSessionLifecycle({ namespace: 'air_layout', exports: exp, maxLive: 0 }), E.INVALID_OPTIONS);
  expectCode(() => createSessionLifecycle({ namespace: 'air_layout', exports: exp, maxLive: 1.5 }), E.INVALID_OPTIONS);
});

test('M103: allocate wraps a non-zero core handle with deterministic generation ids', () => {
  const { exp, freed } = mockExports();
  const lc = createSessionLifecycle({ namespace: 'air_layout', exports: exp });
  const h1 = lc.allocate();
  const h2 = lc.allocate();
  assert.equal(h1.namespace, 'air_layout');
  assert.equal(h1.generation, 1);
  assert.equal(h1.coreHandle, 1);
  assert.equal(h2.generation, 2);
  assert.equal(h2.coreHandle, 2);
  assert.ok(Object.isFrozen(h1));
  assert.equal(lc.use(h1), 1);
  assert.equal(lc.use(h2), 2);
  assert.equal(lc.refCount(h1), 1);
  assert.equal(lc.isLive(h1), true);
  assert.deepEqual(freed, []);
  assert.equal(lc.release(h1), true);
  assert.equal(lc.release(h2), true);
  assert.deepEqual(freed, [1, 2]);
  assert.deepEqual(lc.stats(), {
    namespace: 'air_layout', live: 0, liveRefs: 0, totalAllocated: 2, totalFreed: 2,
    nextGeneration: 3, disposed: false, maxLive: null,
  });
});

test('M103: allocation failure (core returns 0 or throws) fails closed', () => {
  const zero = createSessionLifecycle({
    namespace: 'air_layout',
    exports: { air_layout_session_new: () => 0, air_layout_session_free: () => {} },
  });
  expectCode(() => zero.allocate(), E.ALLOCATE_FAILED);
  assert.equal(zero.stats().live, 0);
  assert.equal(zero.stats().totalAllocated, 0);

  const throwing = createSessionLifecycle({
    namespace: 'air_layout',
    exports: {
      air_layout_session_new: () => { throw new Error('oom'); },
      air_layout_session_free: () => {},
    },
  });
  assert.throws(() => throwing.allocate(), (err) => {
    assert.equal(err.code, E.ALLOCATE_FAILED);
    assert.equal(err.cause.message, 'oom');
    return true;
  });
  assert.equal(throwing.stats().live, 0);
});

test('M103: reference counting defers the core free until the last release', () => {
  const { exp, freed } = mockExports();
  const lc = createSessionLifecycle({ namespace: 'air_layout', exports: exp });
  const h = lc.allocate();
  lc.retain(h);
  lc.retain(h);
  assert.equal(lc.refCount(h), 3);
  assert.equal(lc.release(h), false);
  assert.deepEqual(freed, []);
  assert.equal(lc.isLive(h), true);
  assert.equal(lc.release(h), false);
  assert.deepEqual(freed, []);
  assert.equal(lc.release(h), true);
  assert.deepEqual(freed, [1]);
  assert.equal(lc.isLive(h), false);
  assert.equal(lc.stats().liveRefs, 0);
});

test('M103: double-free, use-after-free and retain-after-free fail closed', () => {
  const { exp, freed } = mockExports();
  const lc = createSessionLifecycle({ namespace: 'air_layout', exports: exp });
  const h = lc.allocate();
  assert.equal(lc.release(h), true);
  expectCode(() => lc.release(h), E.DOUBLE_FREE);
  expectCode(() => lc.use(h), E.USE_AFTER_FREE);
  expectCode(() => lc.retain(h), E.USE_AFTER_FREE);
  expectCode(() => lc.refCount(h), E.USE_AFTER_FREE);
  // The core free export fired exactly once despite the failed retries.
  assert.deepEqual(freed, [1]);
});

test('M103: unknown, forged and foreign handles fail closed', () => {
  const { exp } = mockExports('air_layout');
  const { exp: renderExp } = mockExports('air_render');
  const lc = createSessionLifecycle({ namespace: 'air_layout', exports: exp });
  const render = createSessionLifecycle({ namespace: 'air_render', exports: renderExp });
  const foreign = render.allocate();

  expectCode(() => lc.use(null), E.UNKNOWN_HANDLE);
  expectCode(() => lc.use(undefined), E.UNKNOWN_HANDLE);
  expectCode(() => lc.use(1), E.UNKNOWN_HANDLE);
  expectCode(() => lc.use({ namespace: 'air_layout', generation: 1, coreHandle: 1 }), E.UNKNOWN_HANDLE);
  expectCode(() => lc.release({}), E.UNKNOWN_HANDLE);
  expectCode(() => lc.use(foreign), E.HANDLE_FOREIGN);
  expectCode(() => lc.release(foreign), E.HANDLE_FOREIGN);
  assert.equal(lc.isLive(foreign), false);
  assert.equal(lc.isLive(null), false);
  assert.equal(render.release(foreign), true);
});

test('M103: a stale handle never aliases a later allocation reusing the core slot', () => {
  // Core reuses slot 1 after it is freed (like air_render_session_new).
  let calls = 0;
  const exp = {
    air_render_session_new: () => { calls += 1; return calls === 1 ? 1 : 1; },
    air_render_session_free: () => 1,
  };
  const lc = createSessionLifecycle({ namespace: 'air_render', exports: exp });
  const stale = lc.allocate();
  assert.equal(lc.release(stale), true);
  const fresh = lc.allocate();
  assert.equal(fresh.coreHandle, 1);
  assert.equal(fresh.generation, 2);
  expectCode(() => lc.use(stale), E.USE_AFTER_FREE);
  expectCode(() => lc.release(stale), E.DOUBLE_FREE);
  assert.equal(lc.use(fresh), 1);
  assert.equal(lc.release(fresh), true);
});

test('M103: leak guard — assertNoLeaks / strict dispose / maxLive cap', () => {
  const { exp, freed } = mockExports();
  const lc = createSessionLifecycle({ namespace: 'air_layout', exports: exp });
  const h1 = lc.allocate();
  const h2 = lc.allocate();
  assert.throws(() => lc.assertNoLeaks(), (err) => {
    assert.equal(err.code, E.LEAK);
    assert.deepEqual(err.details.leaked, [
      { generation: 1, coreHandle: 1 },
      { generation: 2, coreHandle: 2 },
    ]);
    return true;
  });
  // Strict dispose refuses and the registry stays usable.
  expectCode(() => lc.dispose(), E.LEAK);
  assert.equal(lc.stats().disposed, false);
  assert.equal(lc.release(h1), true);
  assert.equal(lc.release(h2), true);
  lc.assertNoLeaks();
  assert.deepEqual(freed, [1, 2]);

  const capped = createSessionLifecycle({ namespace: 'air_layout', exports: mockExports().exp, maxLive: 1 });
  const only = capped.allocate();
  expectCode(() => capped.allocate(), E.LEAK);
  assert.equal(capped.release(only), true);
  const again = capped.allocate();
  assert.equal(again.generation, 2);
  assert.equal(capped.release(again), true);
});

test('M103: non-strict releaseAll/dispose force-frees live sessions exactly once', () => {
  const { exp, freed } = mockExports();
  const lc = createSessionLifecycle({ namespace: 'air_layout', exports: exp, strict: false });
  const h1 = lc.allocate();
  const h2 = lc.allocate();
  lc.retain(h2);
  const s = lc.releaseAll();
  assert.equal(s.live, 0);
  assert.deepEqual(freed, [1, 2]);
  expectCode(() => lc.release(h1), E.DOUBLE_FREE);

  const lc2 = createSessionLifecycle({ namespace: 'air_layout', exports: mockExports().exp, strict: false });
  const h3 = lc2.allocate();
  lc2.dispose();
  assert.equal(lc2.stats().disposed, true);
  assert.equal(lc2.isLive(h3), false);
  expectCode(() => lc2.use(h3), E.DISPOSED);
  expectCode(() => lc2.allocate(), E.DISPOSED);
  // dispose is idempotent.
  assert.equal(lc2.dispose().disposed, true);
});

test('M103: custom new/free export names are honoured', () => {
  const freed = [];
  const lc = createSessionLifecycle({
    namespace: 'custom_ns',
    exports: {
      make_one: () => 7,
      drop_one: (h) => { freed.push(h); },
    },
    newExport: 'make_one',
    freeExport: 'drop_one',
  });
  const h = lc.allocate();
  assert.equal(lc.use(h), 7);
  assert.equal(lc.release(h), true);
  assert.deepEqual(freed, [7]);
});

test('M103: a throwing core free propagates (fail-closed, not swallowed)', () => {
  const lc = createSessionLifecycle({
    namespace: 'air_layout',
    exports: {
      air_layout_session_new: () => 5,
      air_layout_session_free: () => { throw new Error('core free boom'); },
    },
  });
  const h = lc.allocate();
  assert.throws(() => lc.release(h), /core free boom/);
  // The entry was already finalized locally, so it is not double-freed.
  assert.equal(lc.isLive(h), false);
  expectCode(() => lc.release(h), E.DOUBLE_FREE);
});

test('M103: source has no node: imports', () => {
  const src = readFileSync(new URL('../../src/air-kernel-core/session-lifecycle.mjs', import.meta.url), 'utf8');
  assert.equal(/from\s+['"]node:/.test(src), false);
  assert.equal(/import\s*\(['"]node:/.test(src), false);
  assert.equal(/require\s*\(/.test(src), false);
});
