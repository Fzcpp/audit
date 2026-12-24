import test from 'node:test';
import assert from 'node:assert/strict';
import {
  attachComputedCache,
  getComputedStyleBridged,
  invalidateComputedScoped,
  isComputedCacheStale,
} from '../../src/dom-bridge/computed-cache.mjs';
import { createFakeDomEnv } from './helpers.mjs';

function link(parent, child) {
  parent._children.push(child);
  child.parentElement = parent;
  child.parentNode = parent;
  return child;
}

test('computed-cache: clean pre-attached _computed is returned with 100% identical reference and zero cascade calls', () => {
  const env = createFakeDomEnv();
  const node = env.makeNode('div');
  const computed = Object.freeze({ color: 'red', fontSize: '16px', display: 'block' });
  attachComputedCache(node, {
    computed,
    contextSignature: 'ctx-A',
    ruleRev: 3,
    mediaEpoch: 2,
    containerEpoch: 1,
    inheritedVarsRef: node.parentElement,
  });

  let hostCalls = 0;
  const hostResolve = () => { hostCalls += 1; return { color: 'blue' }; };
  const opts = { contextSignature: 'ctx-A', ruleRev: 3, mediaEpoch: 2, containerEpoch: 1, parentVarsRef: node.parentElement };

  const out1 = getComputedStyleBridged(node, hostResolve, opts);
  const out2 = getComputedStyleBridged(node, hostResolve, opts);
  assert.equal(out1, computed);
  assert.equal(out2, computed);
  assert.equal(node._computed, computed);
  assert.equal(hostCalls, 0);
  assert.equal(env.calls.markDirty, 0);
  assert.equal(env.calls.invalidateComputed, 0);
});

test('computed-cache: metadata mismatch (contextSignature/ruleRev/mediaEpoch/containerEpoch/parentVarsRef) triggers host recompute and writeback', () => {
  const dims = ['contextSignature', 'ruleRev', 'mediaEpoch', 'containerEpoch', 'parentVarsRef'];
  for (const dim of dims) {
    const env = createFakeDomEnv();
    const node = env.makeNode('div');
    const initial = { color: 'red', fontSize: '16px' };
    const meta = { contextSignature: 1, ruleRev: 2, mediaEpoch: 3, containerEpoch: 4, parentVarsRef: 5 };
    attachComputedCache(node, { computed: initial, ...meta });

    const opts = { ...meta, [dim]: dim === 'parentVarsRef' ? 99 : 'changed-' + dim };
    assert.equal(isComputedCacheStale(node, opts), true, `${dim} mismatch must be stale`);

    let calls = 0;
    const next = { color: 'blue', fontSize: '16px' };
    const out = getComputedStyleBridged(node, () => { calls += 1; return next; }, opts);
    assert.equal(calls, 1, `${dim} mismatch must call hostResolveComputedStyle`);
    assert.equal(out, next);
    assert.equal(node._computed, next, 'must write recomputed value back to node._computed');

    // Next read with matching meta hits cache again.
    const cached = getComputedStyleBridged(node, () => { calls += 1; return { ...next }; }, opts);
    assert.equal(calls, 1);
    assert.equal(cached, next);
  }
});

test('computed-cache: unchanged recompute preserves reference (sameComputedStyle) and non-inherited changes do not bump inheritRev', () => {
  const env = createFakeDomEnv();
  const node = env.makeNode('div');
  const prev = { color: 'red', fontSize: '16px', backgroundColor: 'blue', important: new Set(), _inheritsColor: false };
  attachComputedCache(node, {
    computed: prev,
    contextSignature: 'c1', ruleRev: 1, mediaEpoch: 1, containerEpoch: 1, inheritedVarsRef: 0,
  });
  node.inheritRev = 7;

  // Self invalid (like non-inherited style write) but re-resolve produces identical values.
  node._selfStyleInvalid = true;
  const same = getComputedStyleBridged(node, () => ({
    color: 'red', fontSize: '16px', backgroundColor: 'blue', important: new Set(), _inheritsColor: false,
  }), { contextSignature: 'c1', ruleRev: 1, mediaEpoch: 1, containerEpoch: 1, inheritedVarsRef: 0 });
  assert.equal(same, prev, 'sameComputedStyle equivalent keeps old reference');
  assert.equal(node.inheritRev, 7, 'unchanged inherited values must not bump inheritRev');

  // Non-inherited background change: returns new _computed, inheritRev still unchanged.
  node._selfStyleInvalid = true;
  const nonInh = getComputedStyleBridged(node, () => ({
    color: 'red', fontSize: '16px', backgroundColor: 'green', important: new Set(), _inheritsColor: false,
  }), { contextSignature: 'c1', ruleRev: 1, mediaEpoch: 1, containerEpoch: 1, inheritedVarsRef: 0 });
  assert.notEqual(nonInh, prev);
  assert.equal(node.inheritRev, 7);

  // Inherited color change bumps inheritRev so descendants lazily refresh.
  node._selfStyleInvalid = true;
  const child = link(node, env.makeNode('span'));
  child._computed = { color: 'red' };
  child._computedInheritRev = 7;
  attachComputedCache(child, { computed: { color: 'red' }, contextSignature: 'c1', ruleRev: 1, mediaEpoch: 1, containerEpoch: 1 });
  child._computedInheritRev = 7;

  getComputedStyleBridged(node, () => ({
    color: 'white', fontSize: '16px', backgroundColor: 'green', important: new Set(), _inheritsColor: false,
  }), { contextSignature: 'c1', ruleRev: 1, mediaEpoch: 1, containerEpoch: 1 });
  assert.equal(node.inheritRev, 8);
  assert.equal(child._computedInheritRev, 7);
  assert.equal(isComputedCacheStale(child, { contextSignature: 'c1', ruleRev: 1, mediaEpoch: 1, containerEpoch: 1 }), true);
});

test('computed-cache: child resolution ensures stale parent is fresh first (never inherits stale parent._computed)', () => {
  const env = createFakeDomEnv();
  const parent = env.makeNode('div');
  const child = env.makeNode('span');
  link(parent, child);

  attachComputedCache(parent, { computed: { color: 'red' }, ruleRev: 1 });
  attachComputedCache(child, { computed: { color: 'red' }, ruleRev: 1 });

  // Parent ruleRev is stale at ruleRev=2, child stamped ruleRev=2 (e.g. pre-populated wrong meta or self flag).
  parent._selfStyleInvalid = true;
  child._computedRuleRev = 1;

  const order = [];
  const out = getComputedStyleBridged(child, (n) => {
    order.push(n === parent ? 'parent' : 'child');
    const pColor = n.parentElement ? n.parentElement._computed.color : 'blue';
    return { color: pColor, fontSize: '16px' };
  }, { ruleRev: 2 });

  assert.deepEqual(order, ['parent', 'child'], 'stale parent resolved before child');
  assert.equal(out.color, 'blue', 'child must inherit FRESH parent color, not stale red');
});

test('computed-cache: readonly option returns a read-only Proxy without mutating target._computed', () => {
  const env = createFakeDomEnv();
  const node = env.makeNode('div');
  const computed = { color: 'red' };
  attachComputedCache(node, { computed, ruleRev: 1 });
  const out = getComputedStyleBridged(node, () => ({}), { ruleRev: 1, readonly: true });
  assert.notEqual(out, computed);
  assert.equal(out.color, 'red');
  assert.throws(() => { out.color = 'blue'; }, TypeError);
  assert.equal(computed.color, 'red');
  assert.equal(node._computed, computed);
});

test('computed-cache: invalidateComputedScoped prunes by mismatch meta, non-inherited scope, boundary, and variable usage — never blindly nulls _computed', () => {
  const env = createFakeDomEnv();
  const root = env.makeNode('div');
  const branchA = link(root, env.makeNode('section'));
  const branchB = link(root, env.makeNode('section'));
  const leafA1 = link(branchA, env.makeNode('span'));
  const leafA2 = link(branchA, env.makeNode('span'));
  const leafB1 = link(branchB, env.makeNode('span'));

  for (const n of [root, branchA, branchB, leafA1, leafA2, leafB1]) {
    attachComputedCache(n, {
      computed: Object.freeze({ color: 'black' }),
      contextSignature: 'ctx-1',
      ruleRev: 10,
      mediaEpoch: 1,
      containerEpoch: 1,
      inheritedVarsRef: 1,
    });
  }

  // 1) Non-inherited inline change on leafA1: only leafA1 gets flagged; nothing gets _computed=null, no sibling touched.
  invalidateComputedScoped(leafA1, 'style', { property: 'backgroundColor', affectsInherited: false });
  assert.equal(leafA1._selfStyleInvalid, true);
  assert.equal(leafA1._computed !== null, true, '_computed reference kept on node for lazy validation');
  assert.equal(branchA._selfStyleInvalid, false);
  assert.equal(leafA2._selfStyleInvalid, false);
  assert.equal(leafB1._selfStyleInvalid, false);

  // 2) Media epoch change from root where only branchA has mediaEpoch mismatch: branchB skipped.
  branchB._computedMediaEpoch = 2; // pretend branchB subtree already computed at epoch 2
  leafB1._computedMediaEpoch = 2;
  const res = invalidateComputedScoped(root, 'media', { mediaEpoch: 2 });
  assert.equal(root._selfStyleInvalid, true);
  assert.equal(branchA._selfStyleInvalid, true);
  assert.equal(leafA2._selfStyleInvalid, true);
  assert.equal(branchB._selfStyleInvalid, false, 'branchB already matching mediaEpoch=2 is not invalidated');
  assert.equal(leafB1._selfStyleInvalid, false);
  assert.ok(res.skippedClean >= 2, 'branchB and leafB1 skipped cleanly');

  // 3) Boundary pruning: stop at branchA boundary selector.
  for (const n of [root, branchA, branchB, leafA1, leafA2, leafB1]) n._selfStyleInvalid = false;
  invalidateComputedScoped(root, { reason: 'ruleRev', ruleRev: 99, boundarySelector: 'section' });
  assert.equal(root._selfStyleInvalid, true);
  assert.equal(branchA._selfStyleInvalid, true);
  assert.equal(leafA2._selfStyleInvalid, false, 'inside pruned boundary branch leaf must stay untouched');

  // 4) Custom-property scoped invalidation: only nodes referencing var(--p) in subtree.
  for (const n of [root, branchA, branchB, leafA1, leafA2, leafB1]) n._selfStyleInvalid = false;
  leafA2.style._values.width = 'calc(var(--p) * 1px)';
  invalidateComputedScoped(root, { reason: 'var', variable: '--p', affectsInherited: true });
  assert.equal(leafA2._selfStyleInvalid, true);
  assert.equal(leafB1._selfStyleInvalid, false);

  // None of the cached _computed objects were nulled out (unlike tree.js:5076).
  for (const n of [root, branchA, branchB, leafA1, leafA2, leafB1]) assert.notEqual(n._computed, null);
});

test('computed-cache: invalidateComputedSelf is O(1) without traversing children', () => {
  const env = createFakeDomEnv();
  const root = env.makeNode('div');
  const child = link(root, env.makeNode('span'));
  attachComputedCache(root, { computed: { color: 'black' }, ruleRev: 1 });
  attachComputedCache(child, { computed: { color: 'black' }, ruleRev: 1 });

  invalidateComputedScoped(root, 'self');
  assert.equal(root._selfStyleInvalid, true);
  assert.equal(child._selfStyleInvalid, false);
  assert.notEqual(root._computed, null);
});

test('computed-cache: epoch-only invalidateComputedScoped(root, "media") touches only media-bound nodes and leaves _computed references intact', () => {
  const env = createFakeDomEnv();
  const root = env.makeNode('div');
  const mediaChild = link(root, env.makeNode('div'));
  const mediaGrandChild = link(mediaChild, env.makeNode('span'));
  for (const n of [root, mediaChild, mediaGrandChild]) {
    attachComputedCache(n, { computed: { color: 'red' }, mediaEpoch: 1, ruleRev: 5 });
  }
  const res = invalidateComputedScoped(root, 'media');
  assert.equal(root._selfStyleInvalid, true);
  assert.equal(mediaChild._selfStyleInvalid, true);
  assert.equal(mediaGrandChild._selfStyleInvalid, true);
  assert.ok(res.affected.includes(mediaChild));
  for (const n of [root, mediaChild, mediaGrandChild]) assert.notEqual(n._computed, null);
});
