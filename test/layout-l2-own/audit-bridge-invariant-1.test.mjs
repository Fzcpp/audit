import test from 'node:test';
import assert from 'node:assert/strict';

import { createAuditKernelSession } from '../../kernel/session.mjs';
import { createOwnKernelLayoutBridge } from '../../src/layout-l2-own/bridge.mjs';
import { readOwnWasm, VIEWPORT } from './helpers.mjs';

function buildTree() {
  return {
    viewport: { ...VIEWPORT },
    nodes: [
      { key: 10, style: { display: 'block', width: '300px', height: '300px' } },
      { key: 20, parentKey: 10, order: 0, style: { display: 'block', width: '200px', height: '180px', boxSizing: 'border-box' } },
      { key: 50, parentKey: 10, order: 1, style: { display: 'block', width: '140px', height: '110px', boxSizing: 'border-box' } },
    ],
  };
}

async function mountFixture(treeKey) {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, viewport: VIEWPORT });
  bridge.mount('m', buildTree(), { treeKey });
  return { session, bridge };
}

test('M1189 c83 invariant: duplicate mount reused result describes the live instance (shape deltas + conflicting treeKey surfaced)', async () => {
  const { session, bridge } = await mountFixture('c83-reused-live');
  try {
    const entryBefore = bridge.getInstanceState('m');
    assert.deepEqual(entryBefore.orderedKeys, [10, 20, 50]);
    const fullBefore = session.stats.fullCount;
    const deltaBefore = session.stats.deltaCount;
    const mountCallsBefore = bridge.metrics.mountCalls;

    // Change node-set shape after the original mount (insert a node), so the
    // detached lastMountSummary still says nodeCount=3 while live geometry is 4.
    const ins = bridge.applyDelta('m', { ops: [{ op: 'insert', key: 60, parentKey: 10, order: 2, style: { display: 'block', width: '50px', height: '40px' } }] });
    assert.equal(ins.ok, true, `insert 60: ${ins.error ? ins.error.message : ''}`);
    const entryAfter = bridge.getInstanceState('m');
    assert.equal(entryAfter.nodeIds.length, 4, 'live entry has 4 nodes after insert');
    const liveWidth = bridge.getRelativeRect('m', 1).w;

    const again = bridge.mount('m', buildTree(), { treeKey: 'c83-reused-live' });
    assert.equal(again.reused, true);
    assert.equal(again.kind, 'reused');
    assert.equal(again.ok, true);
    assert.equal(again.instanceId, 'm');
    assert.equal(again.treeKey, 'c83-reused-live');
    assert.equal(again.nodeCount, 4, 'reused nodeCount matches live instance, not stale mount summary (3)');
    assert.equal(again.boxCount, 4, 'reused boxCount matches live SoA');
    assert.deepEqual(Array.from(again.nodeIds), entryAfter.nodeIds, 'reused nodeIds are live copies');
    assert.ok(again.soa && again.soa.boxCount === 4, 'reused soa is the live SoA');
    assert.equal(again.relativeRects.length, 16, 'reused relativeRects hold 4 boxes');
    assert.equal(bridge.metrics.mountCalls, mountCallsBefore, 'reuse does not increment mountCalls');
    assert.equal(session.stats.fullCount, fullBefore + ins.fullCallsThisOp + 0, 'reuse sent no kernel Full (insert delta accounted separately)');
    assert.equal(session.stats.deltaCount, deltaBefore + 1, 'reuse sent no kernel delta beyond the insert');
    assert.equal(bridge.getRelativeRect('m', 1).w, liveWidth, 'live rect unchanged by reuse');

    // Explicit different treeKey on duplicate mount: must surface, not silently ignore.
    const conflict = bridge.mount('m', buildTree(), { treeKey: 'c83-some-other-key' });
    assert.equal(conflict.reused, true);
    assert.equal(conflict.treeKey, 'c83-reused-live', 'live treeKey wins on reuse');
    assert.equal(conflict.conflictingTreeKey, true, 'requested different treeKey is surfaced');
    assert.equal(conflict.desiredTreeKey, 'c83-some-other-key');
    assert.equal(session.hasTree('c83-some-other-key'), false, 'no tree created for the conflicting key');
    assert.equal(bridge.getInstanceState('m').treeKey, 'c83-reused-live');

    // Mutating the reused result nodeIds copy must not corrupt live entry state.
    conflict.nodeIds.push(999999);
    assert.equal(bridge.getInstanceState('m').nodeIds.includes(999999), false, 'live nodeIds unaffected by result mutation');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('M1189 c83 invariant: setOrigin/setScrollOffset reject coercion-hostile values without corrupting origin/scroll', async () => {
  const { session, bridge } = await mountFixture('c83-coords');
  try {
    const rect0 = bridge.getRelativeRect('m', 0);
    assert.equal(rect0.x, 0);
    assert.equal(rect0.y, 0);

    // BigInt and hostile valueOf must not throw a raw TypeError from Number()
    // conversion nor silently write NaN/Infinity into origin/scroll. setOrigin
    // TypeError must come from its own finite check; setScrollOffset coerces to 0.
    assert.throws(() => bridge.setOrigin('m', 5n, 0), (err) => {
      assert.equal(err instanceof TypeError, true);
      assert.match(err.message, /must be finite/);
      return true;
    });
    assert.throws(() => bridge.setOrigin('m', { valueOf() { throw new Error('evil'); } }, 0), /must be finite/);
    assert.throws(() => bridge.setOrigin('m', 0, 1e40), (err) => {
      assert.equal(err instanceof TypeError, true);
      assert.match(err.message, /must be finite/);
      return true;
    });
    assert.equal(bridge.getInstanceState('m').originX, 0, 'originX unchanged after rejected setOrigin');
    assert.equal(bridge.getInstanceState('m').originY, 0, 'originY unchanged after rejected setOrigin');

    // Valid finite origins still work and -0 normalizes to +0.
    bridge.setOrigin('m', -0, -0);
    assert.equal(Object.is(bridge.getInstanceState('m').originX, -0), false, '-0 originX normalized to +0');
    assert.equal(Object.is(bridge.getInstanceState('m').originY, -0), false, '-0 originY normalized to +0');
    bridge.setOrigin('m', 12, 7);
    assert.equal(bridge.getInstanceState('m').originX, 12);
    assert.equal(bridge.getInstanceState('m').originY, 7);

    bridge.setScrollOffset('m', 5n, { valueOf() { throw new Error('evil'); } });
    assert.equal(bridge.getInstanceState('m').scrollX, 0, 'BigInt scrollX coerces to finite 0');
    assert.equal(bridge.getInstanceState('m').scrollY, 0, 'throwing valueOf scrollY coerces to finite 0');
    bridge.setScrollOffset('m', Infinity, NaN);
    assert.equal(bridge.getInstanceState('m').scrollX, 0, 'Infinity scrollX coerces to 0, never stored');
    assert.equal(Number.isFinite(bridge.getInstanceState('m').scrollX), true);
    assert.equal(Number.isFinite(bridge.getInstanceState('m').scrollY), true);

    // Options-carried scroll in setOrigin must keep the same no-Infinity
    // invariant as x/y: overflow / BigInt / throwing values keep the prior
    // finite scroll instead of storing Infinity/NaN (review P2-1).
    bridge.setScrollOffset('m', 10, 20);
    bridge.setOrigin('m', 0, 0, { scrollX: 1e40, scrollY: 5n });
    assert.equal(bridge.getInstanceState('m').scrollX, 10, 'setOrigin options scrollX 1e40 keeps prior finite scroll, not Infinity');
    assert.equal(bridge.getInstanceState('m').scrollY, 20, 'setOrigin options scrollY BigInt keeps prior finite scroll');
    assert.equal(Number.isFinite(bridge.getInstanceState('m').scrollX), true);
    assert.equal(Number.isFinite(bridge.getInstanceState('m').scrollY), true);
    assert.equal(Number.isFinite(bridge.getAbsoluteRect('m', 0).x), true, 'absolute rect stays finite after rejected options scroll');
    bridge.setOrigin('m', 0, 0, { scrollX: Infinity, scrollY: { valueOf() { throw new Error('evil'); } } });
    assert.equal(bridge.getInstanceState('m').scrollX, 10, 'setOrigin options scrollX Infinity keeps prior scroll');
    assert.equal(bridge.getInstanceState('m').scrollY, 20, 'setOrigin options scrollY throwing valueOf keeps prior scroll');
    bridge.setOrigin2('m', 0, 0, 1e40, -1e40);
    assert.equal(bridge.getInstanceState('m').scrollX, 10, 'setOrigin2 overflow scrollX keeps prior scroll');
    assert.equal(bridge.getInstanceState('m').scrollY, 20, 'setOrigin2 overflow scrollY keeps prior scroll');
    // Legal options scroll still applies (and -0 normalizes).
    bridge.setOrigin('m', 0, 0, { scrollX: 3, scrollY: -0 });
    assert.equal(bridge.getInstanceState('m').scrollX, 3);
    assert.equal(Object.is(bridge.getInstanceState('m').scrollY, -0), false, '-0 options scrollY normalized to +0');

    // Valid scroll still applies through the public read path.
    bridge.setOrigin('m', 0, 0);
    bridge.setScrollOffset('m', 10, 20);
    const abs = bridge.getAbsoluteRect('m', 0);
    assert.equal(abs.x, bridge.getRelativeRect('m', 0).x - 10, 'absolute x = relative - scrollX');
    assert.equal(abs.y, bridge.getRelativeRect('m', 0).y - 20, 'absolute y = relative - scrollY');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('M1189 c83 invariant: getRelativeRect/getRect reject fractional/negative indices instead of returning a fractional-addressed rect', async () => {
  const { session, bridge } = await mountFixture('c83-index');
  try {
    const ok1 = bridge.getRelativeRect('m', 1);
    assert.equal(ok1.w, 200, 'legal index 1 returns node 20 rect');

    for (const bad of [1.5, -1, NaN, Infinity, '1', null]) {
      assert.throws(() => bridge.getRelativeRect('m', bad), (err) => {
        assert.equal(err instanceof RangeError, true, `getRelativeRect(${String(bad)}) RangeError`);
        return true;
      });
      assert.throws(() => bridge.getRect('m', bad), (err) => {
        assert.equal(err instanceof RangeError, true, `getRect(${String(bad)}) RangeError`);
        return true;
      });
    }
    // Untouched legal reads still work after the rejections.
    assert.equal(bridge.getRelativeRect('m', 0).w, 300);
    assert.equal(bridge.getRect('m', 2).w, 140);
    assert.throws(() => bridge.getRelativeRect('m', 99), RangeError, 'out-of-range integer still RangeError');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('M1189 c83 invariant: hasTree/resolve failures are fail-closed (hostile refs never throw through boolean probes)', async () => {
  const { session, bridge } = await mountFixture('c83-hostile-ref');
  try {
    const hostile = {};
    Object.defineProperty(hostile, 'instanceId', { get() { throw new Error('evil getter'); } });
    assert.equal(bridge.hasTree(hostile), false, 'hasTree(hostile instanceId getter) is false, not a throw');
    assert.equal(bridge.hasInstance(hostile), false, 'hasInstance(hostile) is false');

    const evilToString = { toString() { throw new Error('evil toString'); } };
    assert.throws(() => bridge.getRect(evilToString, 0), (err) => {
      assert.match(err.message, /unknown or detached/);
      return true;
    }, 'requireEntry still throws the documented unknown-instance error');

    assert.equal(bridge.hasTree('c83-hostile-ref'), true, 'live treeKey still resolves');
    assert.equal(bridge.hasTree('never-mounted'), false);
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});
