import test from 'node:test';
import assert from 'node:assert/strict';

import {
  beginSafeAreaPass,
  endSafeAreaPass,
  getSafeAreaInsets,
  invalidateSafeAreaCache,
} from '../../src/viewport-env/safe-area.mjs';
import { createEnvState } from '../../src/viewport-env/env-state.mjs';

const EDGES = ['top', 'right', 'bottom', 'left'];
const ZERO = { top: 0, right: 0, bottom: 0, left: 0 };

// Pre-optimization reader: the original `readEdgeRawSource` lookup order
// (camel -> kebab -> safeAreaInsets[edge] -> safeArea[edge] -> safeArea[kebab]
// -> nested env camel/kebab/safeAreaInsets/safeArea), all wrapped in the
// baseline try/catch readProp/hasOwn guards.
function refHasOwn(obj, key) {
  if (obj === null || obj === undefined || (typeof obj !== 'object' && typeof obj !== 'function')) return false;
  try { return Object.prototype.hasOwnProperty.call(obj, key); } catch { return false; }
}
function refRead(obj, key) {
  try { return obj[key]; } catch { return undefined; }
}
function refEdge(env, edge) {
  const camel = `safeAreaInset${edge[0].toUpperCase()}${edge.slice(1)}`;
  const kebab = `safe-area-inset-${edge}`;
  if (refHasOwn(env, camel)) { const v = refRead(env, camel); if (v !== undefined) return v; }
  if (refHasOwn(env, kebab)) { const v = refRead(env, kebab); if (v !== undefined) return v; }
  const sai = refRead(env, 'safeAreaInsets');
  if (sai && typeof sai === 'object' && refHasOwn(sai, edge)) { const v = refRead(sai, edge); if (v !== undefined) return v; }
  const sa = refRead(env, 'safeArea');
  if (sa && typeof sa === 'object') {
    if (refHasOwn(sa, edge)) { const v = refRead(sa, edge); if (v !== undefined) return v; }
    if (refHasOwn(sa, kebab)) { const v = refRead(sa, kebab); if (v !== undefined) return v; }
  }
  const ne = refRead(env, 'env');
  if (ne && typeof ne === 'object') {
    if (refHasOwn(ne, camel)) { const v = refRead(ne, camel); if (v !== undefined) return v; }
    if (refHasOwn(ne, kebab)) { const v = refRead(ne, kebab); if (v !== undefined) return v; }
    const nsai = refRead(ne, 'safeAreaInsets');
    if (nsai && typeof nsai === 'object' && refHasOwn(nsai, edge)) { const v = refRead(nsai, edge); if (v !== undefined) return v; }
    const nsa = refRead(ne, 'safeArea');
    if (nsa && typeof nsa === 'object') {
      if (refHasOwn(nsa, edge)) { const v = refRead(nsa, edge); if (v !== undefined) return v; }
      if (refHasOwn(nsa, kebab)) { const v = refRead(nsa, kebab); if (v !== undefined) return v; }
    }
  }
  return undefined;
}
function refPx(raw) {
  let n;
  try { n = Number(raw); } catch { return 0; }
  return Number.isFinite(n) && n > 0 ? n : 0;
}
function refInsets(env) {
  if (!env || typeof env !== 'object') return { ...ZERO };
  return {
    top: refEdge(env, 'top') === undefined ? 0 : refPx(refEdge(env, 'top')),
    right: refEdge(env, 'right') === undefined ? 0 : refPx(refEdge(env, 'right')),
    bottom: refEdge(env, 'bottom') === undefined ? 0 : refPx(refEdge(env, 'bottom')),
    left: refEdge(env, 'left') === undefined ? 0 : refPx(refEdge(env, 'left')),
  };
}

test('pass-opt: same-reference in-place safeAreaInsets mutation invalidates immediately', () => {
  const insets = { top: 10, right: 2, bottom: 3, left: 4 };
  const env = { width: 390, height: 844, safeAreaInsets: insets };
  const first = getSafeAreaInsets(env);
  assert.deepEqual(first, { top: 10, right: 2, bottom: 3, left: 4 });
  assert.equal(Object.isFrozen(first), true);
  assert.equal(getSafeAreaInsets(env), first, 'unchanged primitives reuse the same frozen object');

  insets.top = 47;
  const second = getSafeAreaInsets(env);
  assert.notEqual(second, first, 'in-place top mutation returns a fresh frozen result');
  assert.deepEqual(second, { top: 47, right: 2, bottom: 3, left: 4 });
  assert.equal(Object.isFrozen(second), true);
  assert.equal(first.top, 10, 'previously returned snapshot stays untouched');

  insets.left = 0;
  insets.right = 0;
  insets.bottom = 0;
  const third = getSafeAreaInsets(env);
  assert.notEqual(third, second);
  assert.deepEqual(third, { top: 47, right: 0, bottom: 0, left: 0 });

  // Restoring the original tuple re-creates the frozen snapshot (the memo holds
  // only the latest tuple per env, exactly like the pre-optimization entry), and
  // repeated reads of the restored tuple then reuse that new identity.
  insets.right = 2; insets.bottom = 3; insets.left = 4;
  const restored = getSafeAreaInsets(env);
  assert.notEqual(restored, first, 'reverted tuple rebuilds a fresh frozen snapshot');
  assert.deepEqual(restored, { top: 47, right: 2, bottom: 3, left: 4 });
  assert.equal(getSafeAreaInsets(env), restored, 'unchanged reverted tuple is stable again');

  insets.top = 10;
  const back = getSafeAreaInsets(env);
  assert.deepEqual(back, { top: 10, right: 2, bottom: 3, left: 4 });
  assert.notEqual(back, first);
  assert.equal(getSafeAreaInsets(env), back);
});

test('pass-opt: nested env value change invalidates immediately', () => {
  const nested = { safeAreaInsets: { top: 5, right: 6, bottom: 7, left: 8 } };
  const env = { width: 390, height: 844, env: nested };
  const first = getSafeAreaInsets(env);
  assert.deepEqual(first, { top: 5, right: 6, bottom: 7, left: 8 });
  assert.equal(getSafeAreaInsets(env), first);

  nested.safeAreaInsets.bottom = 22;
  const second = getSafeAreaInsets(env);
  assert.notEqual(second, first);
  assert.equal(second.bottom, 22);
  assert.equal(getSafeAreaInsets(env), second);

  // Reverting the nested scalar rebuilds a fresh frozen snapshot (memo holds
  // only the latest tuple per env), then stays stable while unchanged.
  nested.safeAreaInsets.bottom = 7;
  const reverted = getSafeAreaInsets(env);
  assert.notEqual(reverted, first, 'reverted nested scalar rebuilds the snapshot');
  assert.deepEqual(reverted, { top: 5, right: 6, bottom: 7, left: 8 });
  assert.equal(getSafeAreaInsets(env), reverted);

  // Nested camel override inside env, then clear -> fall back to env map.
  nested.safeAreaInsetTop = 30;
  const third = getSafeAreaInsets(env);
  assert.equal(third.top, 30);
  delete nested.safeAreaInsetTop;
  const cleared = getSafeAreaInsets(env);
  assert.deepEqual(cleared, { top: 5, right: 6, bottom: 7, left: 8 });
  assert.notEqual(cleared, third);
  assert.equal(getSafeAreaInsets(env), cleared);

  // Swapping to a new nested object whose values changed invalidates by raw compare.
  env.env = { safeAreaInsets: { top: 1, right: 6, bottom: 7, left: 8 } };
  const fourth = getSafeAreaInsets(env);
  assert.notEqual(fourth, cleared);
  assert.equal(fourth.top, 1);
});

test('pass-opt: getter and Proxy inputs mirror the baseline and are never served stale', () => {
  // Getter-backed plain object: outside a pass every call re-reads,
  // and a changed getter value shows up immediately.
  let reads = 0;
  let current = 12;
  const getterEnv = {};
  Object.defineProperty(getterEnv, 'safeAreaInsetTop', {
    get() { reads += 1; return current; },
    enumerable: true,
    configurable: true,
  });
  reads = 0;
  const g1 = getSafeAreaInsets(getterEnv);
  assert.deepEqual(g1, { top: 12, right: 0, bottom: 0, left: 0 });
  assert.equal(reads, 1, 'plain getter edge read exactly once per call');
  current = 33;
  const g2 = getSafeAreaInsets(getterEnv);
  assert.deepEqual(g2, { top: 33, right: 0, bottom: 0, left: 0 });
  assert.notEqual(g2, g1);

  // Non-plain prototype (class accessor with backing own property): the
  // own-check-first reader sees the own accessor and stays consistent.
  let ownReads = 0;
  class Hostile {
    get top() { ownReads += 1000; return 999; }
  }
  const classEnv = new Hostile();
  Object.defineProperty(classEnv, 'safeAreaInsetTop', {
    get() { ownReads += 1; return 21; },
    enumerable: true,
    configurable: true,
  });
  assert.deepEqual(getSafeAreaInsets(classEnv), { top: 21, right: 0, bottom: 0, left: 0 });
  assert.equal(ownReads, 1, 'inherited prototype getter is never invoked');

  // Prototype-only camel property is ignored (own property required) and the
  // inherited getter is not called on the non-plain object.
  let inheritedReads = 0;
  const proto = { get safeAreaInsetTop() { inheritedReads += 1; return 77; } };
  const inheritedEnv = Object.create(proto);
  inheritedEnv.safeAreaInsetBottom = 9;
  assert.deepEqual(getSafeAreaInsets(inheritedEnv), { top: 0, right: 0, bottom: 9, left: 0 });
  assert.equal(inheritedReads, 0, 'inherited accessor never invoked for non-plain objects');

  // Proxy whose traps throw: baseline readProp/hasOwn swallow, result all 0,
  // and no cache entry may be poisoned for later calls.
  let trapCalls = 0;
  const throwingProxy = new Proxy({}, {
    getOwnPropertyDescriptor() { trapCalls += 1; throw new Error('descriptor trap'); },
    get() { trapCalls += 1; throw new Error('get trap'); },
  });
  assert.deepEqual(getSafeAreaInsets(throwingProxy), ZERO);
  assert.deepEqual(getSafeAreaInsets(throwingProxy), ZERO);
  assert.ok(trapCalls > 0, 'throwing proxy goes through the guarded slow path');

  // Proxy that reports a stable value through get but throws on own checks:
  // baseline readProp on `env[camel]` still returns the get trap value only
  // when hasOwn passes; a throwing hasOwn yields 0 exactly like the baseline.
  let ownTrapCalls = 0;
  const hasThrowingProxy = new Proxy({ safeAreaInsetTop: 44 }, {
    getOwnPropertyDescriptor() { ownTrapCalls += 1; throw new Error('gopd boom'); },
    get(target, key) { return Reflect.get(target, key); },
  });
  assert.deepEqual(getSafeAreaInsets(hasThrowingProxy), refInsets(hasThrowingProxy));
  assert.equal(getSafeAreaInsets(hasThrowingProxy).top, 0);

  // Proxy whose get trap is stateful: each call sees the current value and
  // the memo never serves a stale tuple for non-primitive/divergent results.
  let virtualTop = 3;
  const statefulProxy = new Proxy({ right: 1 }, {
    get(target, key, receiver) {
      if (key === 'safeAreaInsetTop') return virtualTop;
      return Reflect.get(target, key, receiver);
    },
    getOwnPropertyDescriptor(target, key) {
      if (key === 'safeAreaInsetTop') return { value: virtualTop, enumerable: true, configurable: true, writable: true };
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  assert.equal(getSafeAreaInsets(statefulProxy).top, 3);
  virtualTop = 8;
  assert.equal(getSafeAreaInsets(statefulProxy).top, 8, 'stateful proxy mutation visible immediately');
  virtualTop = 3;
  assert.equal(getSafeAreaInsets(statefulProxy).top, 3);
});

test('pass-opt: null/undefined/non-object inputs return the frozen zero insets unchanged', () => {
  for (const input of [null, undefined, 0, 42, 'safe', true, Symbol('env'), 10n, () => {}]) {
    const out = getSafeAreaInsets(input);
    assert.deepEqual(out, ZERO);
    assert.equal(Object.isFrozen(out), true);
  }
  const zero = getSafeAreaInsets(null);
  for (let i = 0; i < 5; i++) assert.equal(getSafeAreaInsets(undefined), zero, 'shared frozen zero singleton');
});

test('pass-opt: result is frozen with the exact key order and matches the baseline across shapes', () => {
  const shapes = [
    {},
    { width: 390, height: 844 },
    { safeAreaInsets: { top: 1, right: 2, bottom: 3, left: 4 } },
    { safeAreaInsetTop: 10, safeAreaInsetRight: 11, safeAreaInsetBottom: 12, safeAreaInsetLeft: 13 },
    { 'safe-area-inset-top': 20, 'safe-area-inset-right': 21, 'safe-area-inset-bottom': 22, 'safe-area-inset-left': 23 },
    { safeArea: { top: 40, right: 41, bottom: 42, left: 43 } },
    { safeArea: { 'safe-area-inset-top': 50, 'safe-area-inset-right': 51, 'safe-area-inset-bottom': 52, 'safe-area-inset-left': 53 } },
    { safeAreaInsetTop: 10, 'safe-area-inset-top': 999, safeAreaInsets: { top: 888, right: 31 } },
    { safeAreaInsetTop: undefined, 'safe-area-inset-top': '25', safeAreaInsets: { top: 777 } },
    { safeAreaInsetTop: -5, safeAreaInsetRight: 0, safeAreaInsetBottom: Number.NaN, safeAreaInsetLeft: '12.5' },
    { safeAreaInsetTop: '18px', safeAreaInsetRight: '16', safeAreaInsetBottom: Infinity, safeAreaInsetLeft: null },
    { safeAreaInsetTop: Symbol('top'), safeAreaInsetRight: { valueOf() { throw new Error('boom'); } }, safeAreaInsets: { bottom: Symbol('b'), left: 17 } },
    { env: { safeAreaInsets: { top: 5, right: 6, bottom: 7, left: 8 } } },
    { env: { safeAreaInsetTop: 9, safeArea: { 'safe-area-inset-left': 4 } } },
    { env: { env: {} } },
    Object.assign(Object.create(null), { safeAreaInsetTop: 4, safeAreaInsets: { top: 2 } }),
    Object.assign(Object.create({ safeAreaInsetTop: 777, top: 666, safeArea: { top: 555 } }), { safeAreaInsets: { top: 4 } }),
    { get safeAreaInsetBottom() { throw new Error('provider offline'); }, safeAreaInsetTop: 11, get safeAreaInsets() { throw new Error('trap'); } },
    [1, 2, 3, 4],
  ];
  for (const shape of shapes) {
    const actual = getSafeAreaInsets(shape);
    const expected = refInsets(shape);
    assert.deepEqual({ ...actual }, expected, JSON.stringify(Object.keys(shape)));
    assert.equal(Object.keys(actual).join(','), 'top,right,bottom,left', 'key order preserved');
    assert.equal(Object.isFrozen(actual), true);
    assert.equal(Object.getPrototypeOf(actual), Object.prototype);
  }
  // Exotic prototype object with data properties still resolves through own checks.
  const exotic = Object.create({ safeAreaInsetTop: 5 });
  exotic.safeAreaInsetLeft = 7;
  assert.deepEqual(getSafeAreaInsets(exotic), refInsets(exotic));
  assert.equal(getSafeAreaInsets(exotic).top, 0);
  assert.equal(getSafeAreaInsets(exotic).left, 7);
});

test('pass-opt: pass cache shares the frozen identity and re-reads after invalidation', () => {
  let reads = 0;
  let current = 12;
  const env = {};
  Object.defineProperty(env, 'safeAreaInsetTop', {
    get() { reads += 1; return current; },
    enumerable: true,
    configurable: true,
  });
  beginSafeAreaPass();
  try {
    reads = 0;
    const first = getSafeAreaInsets(env);
    for (let i = 0; i < 1000; i++) assert.equal(getSafeAreaInsets(env), first);
    assert.equal(reads, 1, 'one provider read serves the whole pass');
    assert.equal(first.top, 12);
    invalidateSafeAreaCache(env);
    const second = getSafeAreaInsets(env);
    assert.equal(reads, 2, 'explicit invalidation refreshes within the pass');
    assert.notEqual(second, first, 'invalidation forces a fresh frozen snapshot');
    assert.deepEqual(second, first);
    assert.equal(getSafeAreaInsets(env), second, 'the rebuilt snapshot is cached for the rest of the pass');
  } finally {
    endSafeAreaPass();
  }

  // Outside the pass, every read validates the raw scalars again.
  reads = 0;
  current = 44;
  const outside = getSafeAreaInsets(env);
  assert.equal(outside.top, 44);
  assert.ok(reads >= 1);
  invalidateSafeAreaCache(env);
  const outsideRebuilt = getSafeAreaInsets(env);
  assert.deepEqual(outsideRebuilt, outside);
  assert.equal(getSafeAreaInsets(env), outsideRebuilt);

  // Nested pass depth: inner end does not drop the outer pass cache.
  beginSafeAreaPass();
  try {
    reads = 0;
    const outerFirst = getSafeAreaInsets(env);
    beginSafeAreaPass();
    endSafeAreaPass();
    assert.equal(getSafeAreaInsets(env), outerFirst);
    assert.equal(reads, 1, 'outer pass cache survives inner end');
  } finally {
    endSafeAreaPass();
  }
});

test('pass-opt: EnvState viewport resolves and invalidates through the optimized reader', () => {
  const env = createEnvState({ width: 390, height: 844, safeAreaInsets: { top: 20, bottom: 30 } });
  const first = getSafeAreaInsets(env);
  assert.deepEqual(first, { top: 20, right: 0, bottom: 30, left: 0 });
  assert.equal(Object.isFrozen(first), true);
  for (let i = 0; i < 50; i++) assert.equal(getSafeAreaInsets(env), first);

  env.setSafeAreaInset('left', 19);
  const second = getSafeAreaInsets(env);
  assert.notEqual(second, first);
  assert.equal(second.left, 19);
  env.setSafeAreaInsets({ top: 5, right: 6, bottom: 7, left: 8 });
  const third = getSafeAreaInsets(env);
  assert.deepEqual(third, { top: 5, right: 6, bottom: 7, left: 8 });
  assert.notEqual(third, second);
  env.setViewport({ width: 500, height: 700, safeAreaInsets: { top: 9, right: 0, bottom: 1, left: 0 } });
  const fourth = getSafeAreaInsets(env);
  assert.deepEqual(fourth, { top: 9, right: 0, bottom: 1, left: 0 });
  assert.notEqual(fourth, third);
});
