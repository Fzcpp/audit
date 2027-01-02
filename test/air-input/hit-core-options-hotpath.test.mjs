/**
 * HOTB08 — hit-core-adapter hotpath: `hitTestDocument`, `collectHitElementsAtPoint`,
 * `setScene` and `testAt` normalize the caller's options object on every call.
 * The adapter now WeakMap-caches that normalized pack-options object per input
 * object, so a reused (unchanged) options object is not re-read/re-copied on
 * every hit test. These tests lock in the cache behaviour with a property-read
 * counting Proxy (deterministic, no wall-clock thresholds) and verify the
 * exported signatures and typed error-code semantics are preserved.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import * as hitAdapterModule from '../../src/air-input/hit-core-adapter.mjs';
import {
  createHitCoreAdapter,
  HitCoreAdapterError,
  HIT_CORE_ADAPTER_ERROR,
} from '../../src/air-input/hit-core-adapter.mjs';

const CORE_MODULE = new WebAssembly.Module(
  new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url))),
);

function instantiateCore(overrides = null) {
  const instance = new WebAssembly.Instance(CORE_MODULE, {});
  const base = instance.exports;
  return {
    exports: overrides ? { ...base, ...overrides } : base,
    memory: base.memory,
    capabilities: base.air_core_capabilities(),
  };
}

function fakeEl(name, tag, children = [], box = null) {
  const node = {
    nodeType: 1,
    _tagLower: tag,
    tagName: tag.toUpperCase(),
    name,
    childNodes: children,
    style: {},
  };
  if (box) node._layoutRect = () => box;
  return node;
}

const ROOT_BOX = { x: 0, y: 0, width: 100, height: 100 };
const CHILD_BOX = { x: 0, y: 0, width: 20, height: 20 };
const layoutOf = (n) => (n && n.name === 'child' ? CHILD_BOX : n && n.name === 'root' ? ROOT_BOX : null);

function makeScene() {
  const child = fakeEl('child', 'div', [], CHILD_BOX);
  const root = fakeEl('root', 'div', [child], ROOT_BOX);
  return { doc: { documentElement: root }, root, child };
}

function readCountingProxy(target) {
  const reads = new Map();
  const proxy = new Proxy(target, {
    get(t, key, receiver) {
      reads.set(key, (reads.get(key) || 0) + 1);
      return Reflect.get(t, key, receiver);
    },
  });
  return { proxy, reads };
}

test('HOTB08 exported signatures and adapter surface are unchanged', () => {
  assert.equal(typeof hitAdapterModule.createHitCoreAdapter, 'function');
  assert.equal(typeof hitAdapterModule.validateHitCore, 'function');
  assert.equal(typeof hitAdapterModule.HitCoreAdapterError, 'function');
  assert.equal(typeof hitAdapterModule.HIT_CORE_ADAPTER_ERROR, 'object');
  assert.equal(hitAdapterModule.createHitCoreAdapter.length, 1);

  const adapter = createHitCoreAdapter({ core: instantiateCore() });
  try {
    assert.ok(Object.isFrozen(adapter));
    for (const name of ['setScene', 'testAt', 'hitTestDocument', 'collectHitElementsAtPoint', 'report', 'dispose']) {
      assert.equal(typeof adapter[name], 'function', `${name} must remain a function`);
    }
    assert.equal(adapter.hitTestDocument.length, 1);
    assert.equal(adapter.collectHitElementsAtPoint.length, 4);
    assert.equal(adapter.testAt.length, 2);
  } finally {
    adapter.dispose();
  }
});

test('HOTB08 hitTestDocument normalizes a reused options object once (WeakMap cache)', () => {
  const adapter = createHitCoreAdapter({ core: instantiateCore() });
  try {
    const { doc, root, child } = makeScene();
    const { proxy, reads } = readCountingProxy({ doc, x: 10, y: 10, getLayoutOf: layoutOf });

    const first = adapter.hitTestDocument(proxy);
    assert.ok(first, 'boxed nested element must be hit');
    assert.equal(first.target, child, 'topmost child is the hit target');
    assert.ok(first.path.includes(root) && first.path.includes(child), 'path carries the element chain');
    assert.equal(first.path[first.path.length - 1], child, 'path ends at the topmost hit');
    const firstReads = reads.get('getLayoutOf');
    assert.ok(firstReads >= 1 && firstReads <= 2, 'first call reads the option once while normalizing');

    for (let i = 0; i < 64; i += 1) {
      const again = adapter.hitTestDocument(proxy);
      assert.equal(again.target, child, `call ${i + 2} keeps the same target`);
    }
    assert.equal(reads.get('getLayoutOf'), firstReads, 'reused options object is never re-normalized');
    assert.equal(reads.get('doc'), 65, 'input fields are still read every call (proxy liveness)');

    const fresh = readCountingProxy({ doc, x: 10, y: 10, getLayoutOf: layoutOf });
    assert.equal(adapter.hitTestDocument(fresh.proxy).target, child);
    const freshReads = fresh.reads.get('getLayoutOf');
    assert.ok(freshReads >= 1 && freshReads <= 2, 'a distinct options object gets its own normalization');
    for (let i = 0; i < 8; i += 1) adapter.hitTestDocument(fresh.proxy);
    assert.equal(fresh.reads.get('getLayoutOf'), freshReads, 'second object is cached independently');
    assert.equal(reads.get('getLayoutOf'), firstReads, 'normalizing another object does not disturb the first entry');
  } finally {
    adapter.dispose();
  }
});

test('HOTB08 hitTestDocument returns a fresh path array on every call', () => {
  const adapter = createHitCoreAdapter({ core: instantiateCore() });
  try {
    const { doc, child } = makeScene();
    const { proxy } = readCountingProxy({ doc, x: 10, y: 10, getLayoutOf: layoutOf });
    const first = adapter.hitTestDocument(proxy);
    const pathRef = first.path;
    pathRef.length = 0;
    const second = adapter.hitTestDocument(proxy);
    assert.notEqual(second.path, pathRef, 'each result owns its path array');
    assert.ok(second.path.length > 0, 'mutating a previous result does not corrupt the next one');
    assert.equal(second.path[second.path.length - 1], child);
  } finally {
    adapter.dispose();
  }
});

test('HOTB08 collectHitElementsAtPoint caches reused input objects and keeps hits stable', () => {
  const adapter = createHitCoreAdapter({ core: instantiateCore() });
  try {
    const { doc, child } = makeScene();
    const { proxy, reads } = readCountingProxy({ doc, x: 10, y: 10, getLayoutOf: layoutOf });
    const hits = adapter.collectHitElementsAtPoint(proxy);
    assert.ok(Array.isArray(hits));
    assert.ok(hits.includes(child), 'child element is collected');
    const firstReads = reads.get('getLayoutOf');
    assert.ok(firstReads >= 1 && firstReads <= 2);
    for (let i = 0; i < 16; i += 1) {
      const again = adapter.collectHitElementsAtPoint(proxy);
      assert.notEqual(again, hits, 'hit arrays are fresh per call');
      assert.deepEqual(again.map((n) => n.name), hits.map((n) => n.name));
    }
    assert.equal(reads.get('getLayoutOf'), firstReads, 'collect input object options are cached too');
  } finally {
    adapter.dispose();
  }
});

test('HOTB08 setScene and testAt reuse cached options while keeping token checks', () => {
  const adapter = createHitCoreAdapter({ core: instantiateCore() });
  try {
    const { doc, child } = makeScene();
    const sceneOpts = readCountingProxy({ getLayoutOf: layoutOf });
    const scene = adapter.setScene(doc, sceneOpts.proxy);
    assert.ok(scene && typeof scene.token === 'string' && scene.token.length > 0);
    const sceneReads = sceneOpts.reads.get('getLayoutOf');
    assert.ok(sceneReads >= 1 && sceneReads <= 2);
    const again = adapter.setScene(doc, sceneOpts.proxy);
    assert.equal(again.token, scene.token, 'cached options keep the same scene fingerprint');
    assert.equal(sceneOpts.reads.get('getLayoutOf'), sceneReads, 'setScene does not re-normalize the reused options');

    const atOpts = readCountingProxy({ doc, expectedToken: scene.token, getLayoutOf: layoutOf });
    assert.equal(adapter.testAt(10, 10, atOpts.proxy).target, child);
    const atReads = atOpts.reads.get('getLayoutOf');
    assert.ok(atReads >= 1 && atReads <= 2, 'testAt normalizes its options once');
    assert.equal(adapter.testAt(10, 10, atOpts.proxy).target, child);
    assert.equal(adapter.testAt(10, 10, atOpts.proxy).target, child);
    assert.equal(atOpts.reads.get('getLayoutOf'), atReads, 'testAt caches options for the same object');

    const staleOpts = readCountingProxy({ expectedToken: 'stale-token', getLayoutOf: layoutOf });
    assert.throws(
      () => adapter.testAt(10, 10, staleOpts.proxy),
      (err) => err instanceof HitCoreAdapterError && err.code === HIT_CORE_ADAPTER_ERROR.STALE_SCENE,
      'stale expectedToken still rejects with STALE_SCENE',
    );
  } finally {
    adapter.dispose();
  }
});

test('HOTB08 typed error codes and fail-closed invalid-input errors survive option caching', () => {
  const adapter = createHitCoreAdapter({ core: instantiateCore() });
  try {
    const { doc } = makeScene();
    const stale = readCountingProxy({ doc, x: 10, y: 10, getLayoutOf: layoutOf, sceneToken: 'bogus-token' });
    assert.throws(
      () => adapter.hitTestDocument(stale.proxy),
      (err) => err instanceof HitCoreAdapterError
        && err.code === HIT_CORE_ADAPTER_ERROR.STALE_SCENE
        && err.sceneToken === 'bogus-token',
      'expected scene token mismatch rejects as STALE_SCENE',
    );
    const staleReads = stale.reads.get('getLayoutOf');
    assert.ok(staleReads >= 1 && staleReads <= 2, 'rejected input is normalized once');
    for (let i = 0; i < 3; i += 1) {
      assert.throws(
        () => adapter.hitTestDocument(stale.proxy),
        (err) => err instanceof HitCoreAdapterError
          && err.code === HIT_CORE_ADAPTER_ERROR.STALE_SCENE
          && err.sceneToken === 'bogus-token',
        'expected scene token mismatch rejects as STALE_SCENE on every call',
      );
    }
    assert.equal(stale.reads.get('getLayoutOf'), staleReads, 'the rejected input object is still cached only once');

    const invalidCalls = [
      () => adapter.hitTestDocument(null),
      () => adapter.hitTestDocument({ doc, x: Number.NaN, y: 10 }),
      () => adapter.hitTestDocument({ doc, x: 10 }),
      () => adapter.collectHitElementsAtPoint(null, 1, 1),
      () => adapter.collectHitElementsAtPoint(doc, Number.NaN, 0),
    ];
    for (const call of invalidCalls) {
      assert.throws(
        call,
        (err) => err instanceof HitCoreAdapterError && err.code === HIT_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      );
    }
  } finally {
    adapter.dispose();
  }

  const rejected = createHitCoreAdapter({ core: instantiateCore({ air_hit_set_scene: () => 2 }) });
  try {
    const { doc } = makeScene();
    const { proxy, reads } = readCountingProxy({ doc, x: 10, y: 10, getLayoutOf: layoutOf });
    for (let i = 0; i < 2; i += 1) {
      assert.throws(
        () => rejected.hitTestDocument(proxy),
        (err) => err instanceof HitCoreAdapterError && err.code === HIT_CORE_ADAPTER_ERROR.SCENE_REJECTED,
        'air_hit_set_scene rejection stays SCENE_REJECTED',
      );
    }
    assert.ok(reads.get('getLayoutOf') <= 2, 'SCENE_REJECTED path does not re-normalize cached options');
  } finally {
    rejected.dispose();
  }

  const faulted = createHitCoreAdapter({ core: instantiateCore({ air_hit_test: () => 2 }) });
  try {
    const { doc } = makeScene();
    const { proxy, reads } = readCountingProxy({ doc, x: 10, y: 10, getLayoutOf: layoutOf });
    for (let i = 0; i < 2; i += 1) {
      assert.throws(
        () => faulted.hitTestDocument(proxy),
        (err) => err instanceof HitCoreAdapterError && err.code === HIT_CORE_ADAPTER_ERROR.TEST_REJECTED,
        'air_hit_test rejection stays TEST_REJECTED',
      );
    }
    assert.ok(reads.get('getLayoutOf') <= 2, 'TEST_REJECTED path does not re-normalize cached options');
  } finally {
    faulted.dispose();
  }

  const disposable = createHitCoreAdapter({ core: instantiateCore() });
  disposable.dispose();
  assert.throws(
    () => disposable.hitTestDocument({ doc: makeScene().doc, x: 10, y: 10 }),
    (err) => err instanceof HitCoreAdapterError && err.code === HIT_CORE_ADAPTER_ERROR.DISPOSED,
    'disposed adapter still rejects with DISPOSED',
  );
});
