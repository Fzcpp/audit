import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createUnifiedCircuitCoordinator,
  UnifiedCircuitCoordinator,
} from '../../src/fallback-policy/circuit/circuit-coordinator.mjs';
import { TierController } from '../../src/runtime/fallback.mjs';
import { createMetrics, FALLBACK_REASON_CODES } from '../../src/runtime/metrics.mjs';

function makeClock(start = 0) {
  let now = start;
  return {
    clock: () => now,
    set(value) { now = value; },
    advance(ms) { now += ms; return now; },
  };
}

function hostileHandle() {
  const handle = { slotId: 9 };
  Object.defineProperty(handle, 'componentId', {
    enumerable: true,
    get() { throw new Error('bang-comp'); },
  });
  Object.defineProperty(handle, 'instanceId', {
    enumerable: true,
    get() { throw new Error('bang-inst'); },
  });
  return handle;
}

test('invariant: hostile handle getters degrade read paths to untracked instead of throwing alien errors (M1203-1)', () => {
  const coord = createUnifiedCircuitCoordinator({ clock: () => 0 });
  const handle = hostileHandle();
  assert.doesNotThrow(() => coord.isPinned(handle));
  assert.equal(coord.isPinned(handle), false);
  assert.doesNotThrow(() => coord.getComponentState(handle));
  assert.equal(coord.getComponentState(handle), null);
  assert.equal(coord.shouldAllowDelta(handle), true);
  assert.equal(coord.resetInstance(handle), false);

  const throwingSlot = {};
  Object.defineProperty(throwingSlot, 'slotId', {
    enumerable: true,
    get() { throw new Error('bang-slot'); },
  });
  assert.doesNotThrow(() => coord.isPinned(throwingSlot));
  assert.equal(coord.isPinned(throwingSlot), false);
  assert.equal(coord.getComponentState(throwingSlot), null);
});

test('invariant: a hostile clock never breaks tracked read paths (M1203-2)', () => {
  for (const badClock of [() => NaN, () => 'now', () => new Number(5), () => -Infinity]) {
    let bad = false;
    const coord = createUnifiedCircuitCoordinator({ clock: () => (bad ? badClock() : 0) });
    coord.registerComponent('tracked');
    bad = true;
    assert.doesNotThrow(() => coord.getComponentState('tracked'));
    assert.equal(coord.getComponentState('tracked').componentId, 'tracked');
    assert.doesNotThrow(() => coord.snapshot());
    assert.equal(coord.snapshot().trackedComponents, 1);
    assert.equal(coord.isPinned('untracked'), false);
    assert.equal(coord.getComponentState('untracked'), null);
  }

  const throwing = createUnifiedCircuitCoordinator({
    clock: () => { throw new Error('clock boom'); },
  });
  assert.equal(throwing.isPinned('untracked'), false);
  assert.equal(throwing.getComponentState('untracked'), null);
  assert.throws(() => throwing.recordL3Fallback('x'), TypeError);
  assert.throws(() => throwing.onVisibilityChange('y', true), TypeError);
});

test('invariant: constructor rejects hostile option getters and shapeless metrics with TypeError (M1203-3)', () => {
  for (const field of ['clock', 'windowMs', 'ringSize', 'metrics', 'onTransition']) {
    const options = {};
    Object.defineProperty(options, field, {
      enumerable: true,
      get() { throw new Error(`bang-${field}`); },
    });
    assert.throws(
      () => new UnifiedCircuitCoordinator(options),
      TypeError,
      `hostile options.${field} must surface as TypeError`,
    );
  }

  assert.throws(() => createUnifiedCircuitCoordinator({ clock: () => 0, metrics: {} }), TypeError);
  assert.throws(() => createUnifiedCircuitCoordinator({ clock: () => 0, metrics: [] }), TypeError);
  assert.throws(() => createUnifiedCircuitCoordinator({ clock: () => 0, metrics: 42 }), TypeError);
  assert.throws(() => createUnifiedCircuitCoordinator({ clock: () => 0, metrics: 'x' }), TypeError);
  assert.throws(() => createUnifiedCircuitCoordinator({ clock: () => 0, onTransition: 42 }), TypeError);

  const frozen = createMetrics();
  Object.freeze(frozen.tierCounts);
  assert.throws(() => createUnifiedCircuitCoordinator({ clock: () => 0, metrics: frozen }), TypeError);

  assert.doesNotThrow(() => createUnifiedCircuitCoordinator({ clock: () => 0, metrics: null }));
  assert.doesNotThrow(() => createUnifiedCircuitCoordinator({ clock: () => 0, metrics: createMetrics() }));
  assert.doesNotThrow(() => createUnifiedCircuitCoordinator({ clock: () => 0, onTransition: null }));
});

test('invariant: registerComponent rejects null/undefined ids exactly like the other write paths (M1203-4)', () => {
  const coord = createUnifiedCircuitCoordinator({ clock: () => 0 });
  assert.throws(() => coord.registerComponent(null), TypeError);
  assert.throws(() => coord.registerComponent(undefined), TypeError);
  assert.throws(() => coord.registerComponent(null, {}), TypeError);
  assert.equal(coord.snapshot().trackedComponents, 0, 'rejected registrations create no phantom state');

  assert.throws(() => coord.recordL3Fallback(null), TypeError);
  assert.throws(() => coord.recordChange(null, { tier: 3 }), TypeError);
  assert.throws(() => coord.onVisibilityChange(null, true), TypeError);
  assert.throws(() => coord.routeUpdate(null, () => ({ tier: 1 }), () => ({ tier: 3 })), TypeError);

  assert.equal(coord.isPinned(null), false);
  assert.equal(coord.getComponentState(null), null);
  assert.equal(coord.shouldAllowDelta(null), true);
  assert.equal(coord.getState(undefined), null);
  assert.equal(coord.snapshot().trackedComponents, 0, 'read paths never create instances');
});

test('invariant: hostile event getters degrade to OTHER / tier-3 instead of throwing alien errors (M1203-5)', () => {
  const coord = createUnifiedCircuitCoordinator({ clock: () => 0 });

  const hostileCode = { tier: 3 };
  Object.defineProperty(hostileCode, 'reasonCode', {
    enumerable: true,
    get() { throw new Error('bang-code'); },
  });
  assert.doesNotThrow(() => coord.recordL3Fallback('hostile-code', hostileCode));
  assert.equal(coord.getComponentState('hostile-code').lastReasonCode, FALLBACK_REASON_CODES.OTHER);

  const hostileReason = { tier: 3, reasonCode: FALLBACK_REASON_CODES.BRIDGE_REJECT };
  Object.defineProperty(hostileReason, 'reason', {
    enumerable: true,
    get() { throw new Error('bang-reason'); },
  });
  assert.doesNotThrow(() => coord.recordL3Fallback('hostile-reason', hostileReason));
  assert.equal(coord.getComponentState('hostile-reason').lastReasonCode, FALLBACK_REASON_CODES.BRIDGE_REJECT);

  const hostileTier = {};
  Object.defineProperty(hostileTier, 'tier', {
    enumerable: true,
    get() { throw new Error('bang-tier'); },
  });
  assert.doesNotThrow(() => coord.recordChange('hostile-tier', hostileTier));
  assert.equal(coord.getComponentState('hostile-tier').currentTier, 3);

  const bomb = new Proxy({}, {
    get() { throw new Error('bang-get'); },
    ownKeys() { throw new Error('bang-keys'); },
    getOwnPropertyDescriptor() { throw new Error('bang-desc'); },
  });
  assert.doesNotThrow(() => coord.recordL3Fallback('bomb', bomb));
  assert.equal(coord.getComponentState('bomb').lastReasonCode, FALLBACK_REASON_CODES.OTHER);
});

test('invariant: routeUpdate hostile thenables degrade synchronously instead of escaping (M1203-6)', async () => {
  const coord = createUnifiedCircuitCoordinator({ clock: () => 0 });
  coord.registerComponent('thenable-inst');

  const booby = { tier: 1, reason: 'ok' };
  Object.defineProperty(booby, 'then', {
    enumerable: true,
    get() { throw new Error('bang-then'); },
  });
  let out;
  assert.doesNotThrow(() => {
    out = coord.routeUpdate('thenable-inst', () => booby, () => assert.fail('l3Fn must not run'));
  });
  assert.equal(out, booby, 'throwing-then attempt result settles synchronously and verbatim');
  assert.equal(coord.getComponentState('thenable-inst').currentTier, 1);

  let l3Calls = 0;
  let routed;
  assert.doesNotThrow(() => {
    routed = coord.routeUpdate('thenable-inst', () => ({
      then() { throw new Error('then-boom'); },
    }), () => {
      l3Calls += 1;
      return { tier: 3 };
    });
  }, 'routeUpdate must not throw synchronously for a hostile thenable');
  assert.equal(typeof routed.then, 'function', 'hostile thenable still yields a thenable');
  const resolved = await routed;
  assert.equal(resolved.tier, 3, 'assimilation failure routes to l3Fn exactly once');
  assert.equal(l3Calls, 1);
});

test('invariant: hostile attempt errors and async rejections recover through l3Fn (M1203-7)', async () => {
  const coord = createUnifiedCircuitCoordinator({ clock: () => 0 });
  coord.registerComponent('err-inst');

  const hostileError = new Error('hostile failure');
  Object.defineProperty(hostileError, 'reasonCode', {
    enumerable: true,
    get() { throw new Error('bang-code'); },
  });
  Object.defineProperty(hostileError, 'message', {
    enumerable: true,
    get() { throw new Error('bang-message'); },
  });
  let syncOut;
  assert.doesNotThrow(() => {
    syncOut = coord.routeUpdate('err-inst', () => { throw hostileError; }, () => ({ tier: 3 }));
  });
  assert.equal(syncOut.tier, 3);
  assert.equal(coord.getComponentState('err-inst').lastReasonCode, FALLBACK_REASON_CODES.OTHER);

  const asyncOut = await coord.routeUpdate('err-inst', async () => { throw hostileError; }, () => ({ tier: 3 }));
  assert.equal(asyncOut.tier, 3);
});

test('invariant: settle surfaces normalized reason codes and never mutates caller results (M1203-8)', async () => {
  const coord = createUnifiedCircuitCoordinator({ clock: () => 0 });
  coord.registerComponent('norm-inst');

  const asyncBool = await coord.routeUpdate('norm-inst', async () => ({ tier: 3, reasonCode: true }), () => ({ tier: 3 }));
  assert.equal(asyncBool.reasonCode, FALLBACK_REASON_CODES.OTHER, 'boolean reasonCode surfaces as OTHER (11), never the raw boolean');
  assert.equal(coord.getComponentState('norm-inst').lastReasonCode, FALLBACK_REASON_CODES.OTHER);

  const hostileCode = { tier: 3 };
  Object.defineProperty(hostileCode, 'reasonCode', {
    enumerable: true,
    get() { throw new Error('bang-code'); },
  });
  const asyncHostile = await coord.routeUpdate('norm-inst', async () => hostileCode, () => ({ tier: 3 }));
  assert.equal(asyncHostile.tier, 3);
  assert.equal(asyncHostile.reasonCode, FALLBACK_REASON_CODES.OTHER);

  // Pinned bypass: l3Fn result is decorated as a fresh view; the caller object must not gain fields.
  for (let i = 0; i < 6; i += 1) coord.recordL3Fallback('norm-inst');
  const shared = { tier: 1, reason: 'shared' };
  const bypassed = coord.routeUpdate('norm-inst', () => assert.fail('attempt must not run'), () => shared);
  assert.equal(bypassed.action, 'bypass-l3');
  assert.equal(bypassed.pinned, true);
  assert.equal(shared.action, undefined, 'caller object must not gain coordinator fields');
  assert.equal(bypassed === shared, false);
});

test('invariant: throwing onTransition observers are isolated and recorded as hook errors (M1203-9)', () => {
  const coord = createUnifiedCircuitCoordinator({
    clock: () => 0,
    onTransition: () => { throw new Error('ot-boom'); },
  });
  assert.doesNotThrow(() => coord.registerComponent('obs-inst'));
  assert.doesNotThrow(() => coord.recordL3Fallback('obs-inst'));
  assert.doesNotThrow(() => coord.onVisibilityChange('obs-inst', false));
  assert.doesNotThrow(() => coord.onVisibilityChange('obs-inst', true));
  assert.equal(coord.getComponentState('obs-inst').visible, true);
  assert.ok(coord.getLastHookErrors().length >= 3, 'observer failures are recorded, not swallowed silently');
});

test('invariant: hostile metrics sinks never break L3 accounting (M1203-10)', () => {
  const throwing = createMetrics();
  throwing.recordFallback = () => { throw new Error('mf-boom'); };
  const coordA = createUnifiedCircuitCoordinator({ clock: () => 0, metrics: throwing });
  coordA.registerComponent('m-inst');
  assert.doesNotThrow(() => coordA.recordL3Fallback('m-inst', FALLBACK_REASON_CODES.BRIDGE_REJECT));
  assert.equal(coordA.getComponentState('m-inst').l3FallbackCount, 1);
  assert.equal(coordA.snapshot().fallbackEventsByReason.BRIDGE_REJECT, 1);

  const accessorMetrics = createMetrics();
  Object.defineProperty(accessorMetrics, 'snapshot', {
    enumerable: true,
    get() { throw new Error('bang-snap-get'); },
  });
  const coordB = createUnifiedCircuitCoordinator({ clock: () => 0, metrics: accessorMetrics });
  coordB.registerComponent('m-inst-2');
  assert.doesNotThrow(() => coordB.snapshot());
  assert.equal(coordB.snapshot().metrics, null);

  const throwingSnapshot = createMetrics();
  throwingSnapshot.snapshot = () => { throw new Error('snap-boom'); };
  const coordC = createUnifiedCircuitCoordinator({ clock: () => 0, metrics: throwingSnapshot });
  coordC.registerComponent('m-inst-3');
  assert.doesNotThrow(() => coordC.snapshot());
  assert.equal(coordC.snapshot().metrics, null);
});

test('invariant: TierController bridge reads degrade hostile handles to false/null (M1203-11)', () => {
  const time = makeClock(0);
  const tc = new TierController({ clock: time.clock, metrics: createMetrics() });
  const coord = createUnifiedCircuitCoordinator({ clock: time.clock });
  const bridge = coord.createTierControllerBridge(tc);

  const throwingSlot = {};
  Object.defineProperty(throwingSlot, 'slotId', {
    enumerable: true,
    get() { throw new Error('bang-slot'); },
  });
  assert.doesNotThrow(() => bridge.isPinned(throwingSlot));
  assert.equal(bridge.isPinned(throwingSlot), false);
  assert.doesNotThrow(() => bridge.getState(throwingSlot));
  assert.equal(bridge.getState(throwingSlot), null);

  const healthy = { slotId: 3 };
  bridge.attach(healthy);
  assert.equal(bridge.isPinned(healthy), false);
  assert.notEqual(bridge.getState(healthy), null);
});

test('invariant: hostile visibility events degrade to a defined visible state (M1203-12)', () => {
  const coord = createUnifiedCircuitCoordinator({ clock: () => 0 });
  coord.registerComponent('vis-inst');
  const hostile = {};
  Object.defineProperty(hostile, 'visible', {
    enumerable: true,
    get() { throw new Error('bang-vis'); },
  });
  Object.defineProperty(hostile, 'isVisible', {
    enumerable: true,
    get() { throw new Error('bang-is-vis'); },
  });
  assert.doesNotThrow(() => coord.onVisibilityChange('vis-inst', hostile));
  assert.equal(coord.getComponentState('vis-inst').visible, false);
});

test('locks: documented valid behavior is unchanged (M1203-13)', () => {
  const time = makeClock(0);
  const coord = createUnifiedCircuitCoordinator({ clock: time.clock });
  for (let i = 0; i < 5; i += 1) {
    time.advance(10);
    assert.equal(coord.recordL3Fallback('lock-inst').pinned, false);
  }
  time.advance(10);
  assert.equal(coord.recordL3Fallback('lock-inst').pinned, true);
  assert.equal(coord.isPinned('lock-inst'), true);
  assert.equal(coord.shouldAllowDelta('lock-inst'), false);
  assert.equal(coord.l3PinnedComponentsCount, 1);

  const routed = coord.routeUpdate('lock-inst', () => assert.fail('pinned must bypass'), () => ({ tier: 3 }));
  assert.equal(routed.action, 'bypass-l3');
  assert.equal(routed.pinned, true);

  coord.onVisibilityChange('lock-inst', false);
  assert.equal(coord.isPinned('lock-inst'), false);
  assert.equal(coord.getComponentState('lock-inst').l3EventsInWindow, 0);
  coord.onVisibilityChange('lock-inst', true);
  assert.equal(coord.recordL3Fallback('lock-inst').pinned, false);

  assert.equal(coord.recordL3Fallback('lock-inst', 'bridge_reject').reasonCode, FALLBACK_REASON_CODES.BRIDGE_REJECT);
  assert.equal(coord.recordL3Fallback('lock-inst', { reasonCode: '7' }).reasonCode, FALLBACK_REASON_CODES.BRIDGE_REJECT);
  assert.equal(coord.recordChange('lock-inst', { tier: 2, reasonCode: FALLBACK_REASON_CODES.L1_ADMISSION_FAIL }).tier, 2);
});
