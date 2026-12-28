import test from 'node:test';
import assert from 'node:assert/strict';

import { createLk2LayoutBridge, createBoundedTreeKeyPool, MAX_TREE_KEY_POOL_SIZE } from '../../src/layout-l2/bridge.mjs';
import { createMockLk2Session, makeCardTemplate } from './helpers.mjs';

function makeBridge(extraOptions = {}) {
  const { session, state } = createMockLk2Session({ poolSize: 8 });
  const bridge = createLk2LayoutBridge({ lk2Session: session, ...extraOptions });
  return { bridge, session, state };
}

test('M1142 invariant: pool with a non-integer size is rejected instead of silently allocating a huge array', () => {
  assert.throws(() => createBoundedTreeKeyPool('k', { size: 2.5 }), RangeError);
  assert.throws(() => createBoundedTreeKeyPool('k', { size: 0 }), RangeError);
  assert.throws(() => createBoundedTreeKeyPool({ prefix: 'p:', size: 2.5 }), RangeError);
  assert.throws(() => createBoundedTreeKeyPool('k', { size: MAX_TREE_KEY_POOL_SIZE + 1 }), RangeError);
  const ok = createBoundedTreeKeyPool('k', { size: 2 });
  assert.deepEqual([...ok.keys], ['k0', 'k1']);
});

test('M1142 invariant: pool keys must be non-empty unique strings (empty/number/null/BigInt keys rejected)', () => {
  assert.throws(() => createBoundedTreeKeyPool(['']), /non-empty/);
  assert.throws(() => createBoundedTreeKeyPool([42]), /non-empty/);
  assert.throws(() => createBoundedTreeKeyPool([null]), /non-empty/);
  assert.throws(() => createBoundedTreeKeyPool([5n]), /non-empty/);
  assert.throws(() => createBoundedTreeKeyPool(['a', 'a']), /unique/);
});

test('M1142 invariant: pool acquire with a hostile preferred key (BigInt / throwing toPrimitive) throws the pool error, never a TypeError leak', () => {
  const pool = createBoundedTreeKeyPool(['k0', 'k1']);
  assert.throws(() => pool.acquire(5n), (err) => err.code === 'TREE_KEY_NOT_IN_POOL');
  const evil = { [Symbol.toPrimitive]() { throw new Error('evil primitive'); }, toString() { throw new Error('evil toString'); } };
  assert.throws(() => pool.acquire(evil), (err) => err.code === 'TREE_KEY_NOT_IN_POOL');
  assert.equal(pool.acquire(), 'k0');
  assert.equal(pool.acquire('k1'), 'k1');
});

test('M1142 invariant: clientRect with -0 / null / false localIndex never resolves to index 0', () => {
  const { bridge } = makeBridge();
  bridge.mount('A', makeCardTemplate());
  assert.throws(() => bridge.clientRect('A', -0), RangeError);
  assert.throws(() => bridge.clientRect('A', null), RangeError);
  assert.throws(() => bridge.clientRect('A', false), RangeError);
});

test('M1142 invariant: setScrollOffset with BigInt / throwing valueOf coerces to 0 instead of throwing', () => {
  const { bridge } = makeBridge();
  bridge.mount('A', makeCardTemplate(), { originX: 10, originY: 20 });
  const r1 = bridge.getRect('A', 0);
  bridge.setScrollOffset('A', 5n, { valueOf() { throw new Error('evil valueOf'); } });
  const r2 = bridge.getRect('A', 0);
  assert.equal(Number.isFinite(r2.x), true);
  assert.equal(Number.isFinite(r2.y), true);
  // 5n must not become a scroll offset of 5; scrolling by 0 keeps the rect origin.
  assert.equal(r2.x, r1.x);
  assert.equal(r2.y, r1.y);
});

test('M1142 invariant: setOrigin with a throwing valueOf throws a clean TypeError and never moves the origin', () => {
  const { bridge } = makeBridge();
  bridge.mount('A', makeCardTemplate(), { originX: 10, originY: 20 });
  const before = bridge.getRect('A', 0);
  assert.throws(
    () => bridge.setOrigin('A', { valueOf() { throw new Error('evil valueOf'); } }, 5),
    (err) => err instanceof TypeError && /finite/.test(err.message),
  );
  const after = bridge.getRect('A', 0);
  assert.equal(after.x, before.x);
  assert.equal(after.y, before.y);
});

test('M1142 invariant: setOrigin with -0 stores +0 (no negative zero leakage into rects)', () => {
  const { bridge } = makeBridge();
  bridge.mount('A', makeCardTemplate(), { originX: 10, originY: 20 });
  bridge.setOrigin('A', -0, -0);
  const entry = bridge.getInstanceState('A');
  assert.equal(Object.is(entry.originX, 0), true);
  assert.equal(Object.is(entry.originY, 0), true);
});

test('M1142 invariant: a session sendFull returning a status-0 response whose status getter throws is a decode error, not a crash', () => {
  const { bridge, session } = makeBridge();
  const evilResponse = {};
  Object.defineProperty(evilResponse, 'status', { get() { throw new Error('status boom'); } });
  session.sendFull = () => evilResponse;
  const m = bridge.mount('A', makeCardTemplate());
  assert.equal(m.ok, false);
  assert.equal(m.failed, true);
  assert.equal(bridge.getInstanceState('A').baseline, null);
});

test('M1142 invariant: a session sendDelta throwing an error with a BigInt status still falls back to Full', () => {
  const { bridge, session, state } = makeBridge();
  bridge.mount('A', makeCardTemplate());
  const fullBefore = state.fullCalls.length;
  const err = new Error('bigint status');
  err.code = 'PROTOCOL_ERROR';
  err.status = 5n;
  session.sendDelta = () => { throw err; };
  const res = bridge.applyDelta('A', [{ name: 'leftWidth', value: '150px' }]);
  assert.equal(res.ok, true);
  assert.equal(res.kind, 'full');
  assert.equal(res.fallback, true);
  assert.equal(state.fullCalls.length, fullBefore + 1);
});

test('M1142 invariant: string slot changes with __proto__ / constructor never pollute Object.prototype', () => {
  const { bridge } = makeBridge();
  bridge.mount('A', makeCardTemplate(), { slotValues: { leftWidth: '80px' } });
  const hostile = [
    { name: '__proto__', value: { polluted: 'yes' } },
    { name: 'constructor', value: 'polluted' },
  ];
  assert.throws(() => bridge.applyDelta('A', hostile), (err) => err.code === 'UNKNOWN_SLOT');
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);
  const entry = bridge.getInstanceState('A');
  assert.equal(Object.prototype.hasOwnProperty.call(entry.slotValues, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(entry.slotValues, 'constructor'), false);
  // The prototype was never mutated even when the descriptor path is forced.
  assert.throws(() => bridge.buildDeltaOps('A', hostile, { forceNeedsFull: true }), (err) => err.code === 'UNKNOWN_SLOT');
  assert.equal({}.polluted, undefined);
});

test('M1142 invariant: plain numeric (non-object) templateBytes are rejected by buildPatchedLk2TemplateFrame', () => {
  const { bridge } = makeBridge();
  assert.throws(() => bridge.buildPatchedLk2TemplateFrame(5n, 1, [], 42, { width: 640, height: 480, dpr: 2 }), TypeError);
  assert.throws(() => bridge.buildPatchedLk2TemplateFrame(42, 1, [], 42, { width: 640, height: 480, dpr: 2 }), TypeError);
  assert.throws(() => bridge.buildPatchedLk2TemplateFrame(null, 1, [], 42, { width: 640, height: 480, dpr: 2 }), TypeError);
});

test('M1142 invariant: a Proxy templateBytes whose length getter throws is rejected with a clean TypeError', () => {
  const { bridge } = makeBridge();
  const evilArray = new Proxy([], {
    get(target, prop) {
      if (prop === 'length') throw new Error('length boom');
      return Reflect.get(target, prop);
    },
  });
  assert.throws(() => bridge.buildPatchedLk2TemplateFrame(evilArray, 1, [], 42, { width: 640, height: 480, dpr: 2 }), TypeError);
});

test('M1142 invariant: runPatchedLk2Frame with a fractional or BigInt nodeBaseId throws RangeError without calling rawStep', () => {
  const { bridge, session } = makeBridge();
  let rawCalls = 0;
  session.rawStep = () => { rawCalls += 1; return { header: {}, result: { status: 0 } }; };
  assert.throws(() => bridge.runPatchedLk2Frame(new Uint8Array(64), { nodeBaseId: 1.5 }), RangeError);
  assert.throws(() => bridge.runPatchedLk2Frame(new Uint8Array(64), { nodeBaseId: 5n }), RangeError);
  assert.equal(rawCalls, 0);
});

test('M1142 invariant: mountPatchedTemplate without rawStep throws before mounting (no leaked instance or pool key)', () => {
  const { bridge, session } = makeBridge();
  assert.equal(typeof session.rawStep, 'undefined');
  assert.throws(
    () => bridge.mountPatchedTemplate('P', new Uint8Array(64), { nodes: [{ tag: 'div', style: { width: '10px', height: '10px' } }] }),
    /rawStep is required/,
  );
  assert.equal(bridge.hasInstance('P'), false);
  assert.equal(bridge.treeKeyPool.inUse, 0);
});

test('M1142 invariant: a session whose sendFull getter throws still constructs a clean TypeError', () => {
  const evilSession = {};
  Object.defineProperty(evilSession, 'sendFull', { get() { throw new Error('sendFull boom'); } });
  Object.defineProperty(evilSession, 'sendDelta', { get() { throw new Error('sendDelta boom'); } });
  assert.throws(() => createLk2LayoutBridge({ lk2Session: evilSession }), TypeError);
});

test('M1142 invariant: a throwing metricsRev function is treated as revision 0 and mount still succeeds', () => {
  const { bridge } = makeBridge({ metricsRev: () => { throw new Error('metrics boom'); } });
  const m = bridge.mount('A', makeCardTemplate());
  assert.equal(m.ok, true);
  assert.equal(bridge.getRect('A', 1).w, 80);
});

test('M1142 invariant: mount with a BigInt rootPx falls back to the default root size', () => {
  const { bridge } = makeBridge();
  const m = bridge.mount('A', makeCardTemplate(), { rootPx: 5n });
  assert.equal(m.ok, true);
  assert.equal(bridge.getInstanceState('A').rootPx, 16);
});

test('M1142 invariant: throwing registry/fontMetricsProvider option getters degrade to null', () => {
  const { session } = createMockLk2Session({ poolSize: 8 });
  const evilRegistryOptions = { lk2Session: session };
  Object.defineProperty(evilRegistryOptions, 'registry', { get() { throw new Error('reg boom'); } });
  let bridge1;
  assert.doesNotThrow(() => { bridge1 = createLk2LayoutBridge(evilRegistryOptions); });
  assert.equal(bridge1.mount('A', makeCardTemplate()).ok, true);

  const evilFontsOptions = { lk2Session: session };
  Object.defineProperty(evilFontsOptions, 'fontMetricsProvider', { get() { throw new Error('font boom'); } });
  let bridge2;
  assert.doesNotThrow(() => { bridge2 = createLk2LayoutBridge(evilFontsOptions); });
  assert.equal(bridge2.mount('B', makeCardTemplate()).ok, true);
});
