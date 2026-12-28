// M1126 — invariant hardening for src/dom-bridge/computed-cache.mjs.
// Hostile edges only: function targets, throwing accessors, revoked proxies,
// cyclic/deep structures, NaN/±0, inheritRev overflow, nullish options and
// host-contract violations. Each test below goes RED on the unhardened code
// (verified by stashing the hardened source back to the pre-M1126 version)
// and GREEN on the hardened code; the module suite (computed-cache.test.mjs,
// review-r1-regressions.test.mjs, source-scan.test.mjs,
// typora-baseline-integration.test.mjs) stays GREEN throughout.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  attachComputedCache,
  checkComputedFreshness,
  ensureAncestorsFresh,
  getComputedStyleBridged,
  inheritedComputedEqual,
  invalidateComputedScoped,
  invalidateComputedSelf,
  isComputedCacheStale,
  sameComputedValues,
} from '../../src/dom-bridge/computed-cache.mjs';

function revocableComputed(obj) {
  const box = Proxy.revocable(obj, {});
  box.revoke();
  return box.proxy;
}

// Element-like callable: `typeof fn === 'function'` must be accepted everywhere
// an element object is accepted (getComputedStyleBridged already allowed it
// while checkComputedFreshness / attachComputedCache rejected functions).
test('invariant m1126: function targets are accepted by freshness checks (and stay stale-correct)', () => {
  const fn = function () {};
  fn._computed = { color: 'red' };
  fn._computedRuleRev = 1;
  fn.inheritRev = 0;
  const fresh = checkComputedFreshness(fn, { ruleRev: 1 });
  assert.equal(fresh.fresh, true);
  assert.equal(isComputedCacheStale(fn, { ruleRev: 1 }), false);
  assert.equal(isComputedCacheStale(fn, { ruleRev: 2 }), true);
  // attach + bridged get must also work without a TypeError.
  const fn2 = function () {};
  attachComputedCache(fn2, { computed: { color: 'red' }, ruleRev: 2 });
  assert.equal(checkComputedFreshness(fn2, { ruleRev: 2 }).fresh, true);
  const out = getComputedStyleBridged(fn, () => ({ color: 'blue' }), { ruleRev: 1 });
  assert.equal(out.color, 'red', 'fresh function target must hit the cache');
});

test('invariant m1126: throwing _computed/_selfStyleInvalid accessors report stale instead of leaking', () => {
  const evilComputed = {};
  Object.defineProperty(evilComputed, '_computed', {
    enumerable: true,
    get() { throw new Error('boom-computed'); },
  });
  const r1 = checkComputedFreshness(evilComputed, {});
  assert.equal(r1.fresh, false);
  assert.deepEqual(r1.reasons, ['unreadable-target']);
  assert.equal(isComputedCacheStale(evilComputed, {}), true);

  const evilSelf = { _computed: { color: 'red' } };
  Object.defineProperty(evilSelf, '_selfStyleInvalid', {
    enumerable: true,
    get() { throw new Error('boom-self'); },
  });
  assert.equal(isComputedCacheStale(evilSelf, {}), true);
  const r2 = checkComputedFreshness(evilSelf, {});
  assert.equal(r2.fresh, false);
  assert.deepEqual(r2.reasons, ['unreadable-target']);

  const revoked = revocableComputed({ _computed: { color: 'red' } });
  const r3 = checkComputedFreshness(revoked, {});
  assert.equal(r3.fresh, false);
  assert.deepEqual(r3.reasons, ['unreadable-target']);
});

test('invariant m1126: throwing computed-bag getters compare unequal, never throw', () => {
  const evil = { fontSize: '1px' };
  Object.defineProperty(evil, 'color', {
    enumerable: true,
    get() { throw new Error('boom-get'); },
  });
  const plain = { color: 'red', fontSize: '1px' };
  assert.equal(sameComputedValues(evil, plain), false);
  assert.equal(inheritedComputedEqual(evil, plain), false);

  // Throwing ownKeys trap against a plain bag.
  const ownKeysEvil = new Proxy({ color: 'red' }, {
    ownKeys() { throw new Error('boom-ownkeys'); },
  });
  assert.equal(sameComputedValues({ color: 'red' }, ownKeysEvil), false);

  // Revoked proxy as the second bag.
  const rev = revocableComputed({ color: 'red' });
  assert.equal(sameComputedValues({ color: 'red' }, rev), false);
  assert.equal(sameComputedValues(rev, { color: 'red' }), false);
  // Identical-reference shortcut still holds.
  assert.equal(sameComputedValues(rev, rev), true);
});

test('invariant m1126: NaN and -0 compare consistently at every depth', () => {
  assert.equal(sameComputedValues({ x: NaN }, { x: NaN }), true);
  assert.equal(sameComputedValues({ x: -0 }, { x: 0 }), false);
  assert.equal(sameComputedValues({ x: 0 }, { x: -0 }), false);
  assert.equal(inheritedComputedEqual({ color: NaN }, { color: NaN }), true);
  assert.equal(sameComputedValues({ arr: [{ x: NaN }] }, { arr: [{ x: NaN }] }), true);
  assert.equal(sameComputedValues({ arr: [{ x: -0 }] }, { arr: [{ x: 0 }] }), false);
  assert.equal(
    sameComputedValues({ color: 'r', _vars: { x: NaN } }, { color: 'r', _vars: { x: NaN } }),
    true,
  );
});

test('invariant m1126: cyclic array values do not overflow; pairs compare by structure', () => {
  const makeCyclic = (n) => {
    const arr = [n];
    arr.push(arr);
    return { v: arr };
  };
  // A cyclic self-referential array would RangeError (call-stack overflow)
  // in the unguarded recursion.
  assert.equal(sameComputedValues(makeCyclic(1), makeCyclic(1)), true);
  assert.equal(sameComputedValues(makeCyclic(1), makeCyclic(2)), false);
});

test('invariant m1126: inheritRev ceiling wraps to 0 and NaN revisions sanitize', () => {
  const host = () => ({ color: 'blue' });
  const ceil = {
    _computed: { color: 'red' },
    _selfStyleInvalid: true,
    _computedRuleRev: 1,
    inheritRev: 2147483647,
  };
  const out = getComputedStyleBridged(ceil, host, { ruleRev: 1 });
  assert.equal(out.color, 'blue');
  assert.equal(Number.isFinite(ceil.inheritRev), true);
  // Freshness contract: the wrap must not alias the pre-bump revision
  // (a descendant stamped at the ceiling would otherwise look fresh).
  assert.notEqual(ceil.inheritRev, 2147483647);

  const nanRev = {
    _computed: { color: 'red' },
    _selfStyleInvalid: true,
    _computedRuleRev: 1,
    inheritRev: NaN,
  };
  getComputedStyleBridged(nanRev, host, { ruleRev: 1 });
  assert.equal(Number.isFinite(nanRev.inheritRev), true);

  const attached = {};
  attachComputedCache(attached, { computed: { color: 'red' }, selfInheritRev: Infinity });
  assert.equal(attached.inheritRev, 0);
});

test('invariant m1126: cyclic parent chains terminate (self-parent and mutual cycles)', () => {
  const selfParent = { _computed: { color: 'r' }, _computedTouched: true, inheritRev: 0 };
  selfParent.parentElement = selfParent;
  assert.doesNotThrow(() => ensureAncestorsFresh(selfParent, () => ({ color: 'x' }), {}));
  assert.doesNotThrow(() => getComputedStyleBridged(selfParent, () => ({ color: 'x' }), {}));

  const a = { _computed: { color: 'r' }, _computedTouched: true, inheritRev: 0 };
  const b = { _computed: { color: 'r' }, _computedTouched: true, inheritRev: 0 };
  a.parentElement = b;
  b.parentElement = a;
  assert.doesNotThrow(() => ensureAncestorsFresh(a, () => ({ color: 'x' }), {}));
});

test('invariant m1126: hostResolveComputedStyle returning a non-object fails fast with TypeError', () => {
  for (const bad of [null, 42, 'red', true]) {
    const node = { _computed: { color: 'red' }, _selfStyleInvalid: true, inheritRev: 0 };
    assert.throws(
      () => getComputedStyleBridged(node, () => bad, { ruleRev: 1 }),
      { name: 'TypeError', message: /must return a computed-style object/ },
    );
    // Nothing was written back over the previous cache entry.
    assert.deepEqual(node._computed, { color: 'red' });
  }
  // Parity: undefined keeps its distinct Error (pre-existing contract).
  const node2 = { _computed: { color: 'red' }, _selfStyleInvalid: true, inheritRev: 0 };
  assert.throws(
    () => getComputedStyleBridged(node2, () => undefined, {}),
    { name: 'Error', message: /returned undefined/ },
  );
});

test('invariant m1126: nullish options bags are inert ({}), never a leaked accessor TypeError', () => {
  const attached = {};
  assert.doesNotThrow(() => attachComputedCache(attached, null));
  assert.equal(attached._computed, null);

  const checkTarget = { _computed: { color: 'red' } };
  assert.equal(checkComputedFreshness(checkTarget, null).fresh, true);
  assert.equal(isComputedCacheStale(checkTarget, null), false);

  const getTarget = { _computed: { color: 'red' }, _selfStyleInvalid: true, inheritRev: 0 };
  const out = getComputedStyleBridged(getTarget, () => ({ color: 'blue' }), null);
  assert.equal(out.color, 'blue');

  assert.doesNotThrow(() => ensureAncestorsFresh({ _computed: { a: 1 } }, () => ({}), null));

  const invTarget = { _computed: { a: 1 }, _computedTouched: true, _inheritDirtyCandidate: false };
  assert.equal(invalidateComputedSelf(invTarget, null), true);
  assert.equal(invTarget._computedInvalid, true);
  assert.equal(invTarget._computedInvalidReason, 'self');
});

test('invariant m1126: throwing sameComputed/sameInherited hooks degrade to "changed", never leak', () => {
  const node = {
    _computed: { color: 'red', fontSize: '16px' },
    _selfStyleInvalid: true,
    inheritRev: 5,
  };
  const prev = node._computed;
  const out = getComputedStyleBridged(
    node,
    () => ({ color: 'red', fontSize: '16px' }),
    { sameComputed() { throw new Error('boom-same'); } },
  );
  assert.equal(out.color, 'red');
  // Equal values were NOT trusted from a throwing hook: fresh object chosen.
  assert.notEqual(out, prev);

  const node2 = {
    _computed: { color: 'red' },
    _selfStyleInvalid: true,
    inheritRev: 5,
  };
  getComputedStyleBridged(
    node2,
    () => ({ color: 'red' }),
    { sameInherited() { throw new Error('boom-inh'); } },
  );
  // Throwing sameInherited must count as "changed": revision bumps by one.
  assert.equal(node2.inheritRev, 6);
});

test('invariant m1126: non-function sameComputed override is a programmer-error TypeError', () => {
  const node = { _computed: { color: 'red' }, _selfStyleInvalid: true, inheritRev: 0 };
  assert.throws(
    () => getComputedStyleBridged(node, () => ({ color: 'blue' }), { sameComputed: 42 }),
    { name: 'TypeError', message: /sameComputed must be a function/ },
  );
  const node2 = { _computed: { color: 'red' }, _selfStyleInvalid: true, inheritRev: 0 };
  assert.throws(
    () => getComputedStyleBridged(node2, () => ({ color: 'blue' }), { sameInherited: 'x' }),
    { name: 'TypeError', message: /sameInherited must be a function/ },
  );
});

test('invariant m1126: attachComputedCache rejects only truly invalid nodes, accepts functions and nullish options', () => {
  assert.throws(() => attachComputedCache(null, {}), { name: 'TypeError', message: /must be an object/ });
  assert.throws(() => attachComputedCache(42, {}), { name: 'TypeError', message: /must be an object/ });
  assert.throws(() => attachComputedCache('x', {}), { name: 'TypeError', message: /must be an object/ });

  const fn = function () {};
  const ret = attachComputedCache(fn, { computed: { color: 'red' }, ruleRev: 3 });
  assert.equal(ret.color, 'red');
  assert.equal(fn._computedRuleRev, 3);
  assert.equal(checkComputedFreshness(fn, { ruleRev: 3 }).fresh, true);

  // Frozen (non-extensible) nodes: write is genuinely impossible — fail fast
  // with TypeError instead of a silent no-op.
  const frozenNode = Object.freeze({});
  assert.throws(
    () => attachComputedCache(frozenNode, { computed: { a: 1 } }),
    { name: 'TypeError' },
  );
});

test('invariant m1126: revoke-safe readonly view still refuses writes', () => {
  const node = { _computed: { color: 'red' }, _computedRuleRev: 1, inheritRev: 0 };
  const out = getComputedStyleBridged(node, () => ({}), { ruleRev: 1, readonly: true });
  assert.equal(out.color, 'red');
  assert.throws(() => { out.color = 'blue'; }, TypeError);
  assert.equal(node._computed.color, 'red');
});

test('invariant m1126: scoped invalidation survives throwing predicates and mutating child lists', () => {
  const mk = () => ({ _computed: { color: 'r' }, _computedTouched: true, inheritRev: 0, _children: [] });

  // Throwing predicate: conservative (invalidate) instead of leaking.
  const proot = mk();
  const pchild = mk();
  proot._children.push(pchild);
  const r1 = invalidateComputedScoped(proot, { predicate() { throw new Error('boom-pred'); } });
  assert.equal(r1.visited, 2);
  assert.equal(r1.invalidated, 2);
  assert.equal(proot._selfStyleInvalid, true);
  assert.equal(pchild._selfStyleInvalid, true);

  // Predicate mutates the child list mid-traversal: the traversal works on a
  // snapshot, so the newly pushed child is still visited exactly once and
  // the loop terminates.
  const mroot = mk();
  const mchild = mk();
  const mnew = mk();
  mroot._children.push(mchild);
  const r2 = invalidateComputedScoped(mroot, {
    predicate(n) {
      if (n === mroot) mroot._children.push(mnew);
      return true;
    },
  });
  assert.equal(r2.visited, 3);
  assert.equal(r2.invalidated, 3);
  assert.equal(r2.affected.filter((n) => n === mnew).length, 1);
  assert.equal(mnew._selfStyleInvalid, true);
});

test('invariant m1126: scoped invalidation terminates on cyclic child graphs', () => {
  const c1 = { _computed: { color: 'r' }, _computedTouched: true, inheritRev: 0, _children: [] };
  const c2 = { _computed: { color: 'r' }, _computedTouched: true, inheritRev: 0, _children: [] };
  c1._children.push(c2);
  c2._children.push(c1);
  const res = invalidateComputedScoped(c1, 'self');
  assert.equal(res.visited, 1, 'self-scope visits only the root');
  assert.equal(res.invalidated, 1);

  // Full traversal over a cycle must also terminate with each node once.
  const res2 = invalidateComputedScoped(c1, { reason: 'scoped' });
  assert.equal(res2.visited, 2);
  assert.equal(res2.affected.filter((n) => n === c1).length, 1);
  assert.equal(res2.affected.filter((n) => n === c2).length, 1);
});

test('invariant m1126-r1: throwing pseudoElement accessor still ensures ancestor freshness (no stale child)', () => {
  const parent = {
    _computed: { color: 'red' },
    _selfStyleInvalid: true,
    _computedTouched: true,
    _computedRuleRev: 1,
    inheritRev: 0,
    _children: [],
  };
  const child = {
    _computed: { color: 'red' },
    _computedTouched: true,
    _computedRuleRev: 1,
    inheritRev: 0,
    _computedInheritRev: 0,
    parentElement: parent,
    _children: [],
  };
  parent._children.push(child);
  const opts = { ruleRev: 1 };
  Object.defineProperty(opts, 'pseudoElement', {
    enumerable: true,
    get() { throw new Error('boom-pseudo'); },
  });
  let parentServed = false;
  const out = getComputedStyleBridged(child, (n) => {
    if (n === parent) {
      parentServed = true;
      return { color: 'blue', _vars: { '--c': 'blue' } };
    }
    // Child host resolution inherits from whatever the parent cache now holds.
    const inheritedVars = parent._computed && parent._computed._vars;
    return { color: inheritedVars ? inheritedVars['--c'] : 'red', _vars: inheritedVars };
  }, opts);
  // The unreadable pseudoElement degrades to the normal element path, and the
  // normal path includes ensuring ancestors are fresh before the child check:
  // the dirty parent must be resolved (bumping its inheritRev) so the child
  // can no longer look fresh against stale inherited values.
  assert.equal(parentServed, true);
  assert.equal(parent._computed.color, 'blue');
  assert.notEqual(parent.inheritRev, 0);
  assert.equal(out.color, 'blue', 'child must follow the refreshed parent, not serve stale red');
});

test('invariant m1126-r1: revoked-proxy varNames degrades instead of leaking a foreign TypeError', () => {
  const root = { _computed: { color: 'r' }, _computedTouched: true, inheritRev: 0, _children: [] };
  const revoked = revocableComputed(['--x']);
  const res = invalidateComputedScoped(root, { variable: '--x', varNames: revoked });
  assert.equal(res.visited, 1);
  assert.equal(res.invalidated, 1);
  assert.equal(root._selfStyleInvalid, true);
  assert.equal(root._inheritDirtyCandidate, true, 'variable fallback still marks the var dimension');

  // A spec whose varNames accessor throws funnels to the same degradation.
  const root2 = { _computed: { color: 'r' }, _computedTouched: true, inheritRev: 0, _children: [] };
  const spec = { variable: '--y' };
  Object.defineProperty(spec, 'varNames', {
    enumerable: true,
    get() { throw new Error('boom-varnames'); },
  });
  assert.doesNotThrow(() => invalidateComputedScoped(root2, spec));
});

test('invariant m1126-r1: function-typed invalidateComputedSelf detail still invalidates', () => {
  for (const key of ['forceFlag', 'reason', 'affectsInherited', 'hasVar']) {
    const node = { _computed: { color: 'r' }, _computedTouched: true, inheritRev: 0 };
    const detail = {};
    detail[key] = () => 'fn';
    assert.equal(invalidateComputedSelf(node, detail), true, `${key} fn-value must not no-op`);
    assert.equal(node._selfStyleInvalid, true);
    assert.equal(node._computedInvalid, true);
    assert.equal(node._computedInvalidReason, 'self', 'non-string reason coerces to self');
  }
  const node = { _computed: { color: 'r' }, _computedTouched: true, inheritRev: 0 };
  assert.equal(invalidateComputedSelf(node, { affectsInherited: () => true }), true);
  assert.equal(node._inheritDirtyCandidate, true, 'function flag follows normal truthiness');
});

test('invariant m1126-r1: changes.reason must not re-scope an explicit string reason argument', () => {
  const root = {
    _computed: { color: 'r' }, _computedTouched: true, inheritRev: 0, _computedMediaEpoch: 1, _children: [],
  };
  const child = {
    _computed: { color: 'r' }, _computedTouched: true, inheritRev: 0, _computedMediaEpoch: 1, _children: [], parentElement: root,
  };
  root._children.push(child);
  const res = invalidateComputedScoped(root, 'media', { reason: 'rules', mediaEpoch: 2 });
  assert.equal(res.reason, 'media', 'explicit string argument wins over the changes bag');
  assert.equal(child._selfStyleInvalid, true);
  assert.equal(child._computedInvalidReason, 'media');

  // Object-form reason still derives its label from the spec bag itself.
  const root2 = { _computed: { color: 'r' }, _computedTouched: true, inheritRev: 0, _children: [] };
  const res2 = invalidateComputedScoped(root2, { reason: 'rules', ruleRev: 2 });
  assert.equal(res2.reason, 'rules');
});

test('invariant m1126: var-scoped invalidation survives throwing style/_vars accessors', () => {
  const root = { _children: [], _computed: { color: 'r' }, _computedTouched: true, inheritRev: 0 };
  const child = {
    _computed: { color: 'r' },
    _computedTouched: true,
    inheritRev: 0,
    _children: [],
    parentElement: root,
  };
  Object.defineProperty(child, 'style', {
    enumerable: true,
    get() { throw new Error('boom-style'); },
  });
  root._children.push(child);
  const res = invalidateComputedScoped(root, { reason: 'var', variable: '--p', affectsInherited: true });
  assert.equal(res.visited, 2);
  // The unreadable branch cannot be proven var-free, so it stays conservatively
  // un-pruned, but the plain root is the only node proven to reference nothing.
  assert.equal(root._selfStyleInvalid, true);

  const proot = { _children: [], _computed: { color: 'r' }, _computedTouched: true, inheritRev: 0 };
  const pchild = {
    _computed: { color: 'r' },
    _computedTouched: true,
    inheritRev: 0,
    _children: [],
    parentElement: proot,
  };
  const vars = {};
  Object.defineProperty(vars, 'width', {
    enumerable: true,
    get() { throw new Error('boom-vars'); },
  });
  pchild._vars = vars;
  proot._children.push(pchild);
  assert.doesNotThrow(() => invalidateComputedScoped(proot, { reason: 'var', variable: '--p' }));
});
