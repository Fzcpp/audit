import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createUnifiedCircuitCoordinator,
  L3_WINDOW_MS,
  L3_PIN_THRESHOLD,
} from '../../src/fallback-policy/circuit/circuit-coordinator.mjs';
import { createFallbackPolicy } from '../../src/fallback-policy/policy.mjs';
import { createRuntime, updateProgressSlot, updateTextSlot, fallbackToL3 } from '../../src/runtime/slots-update.mjs';
import { TierController } from '../../src/runtime/fallback.mjs';
import { createMetrics, FALLBACK_REASON_CODES } from '../../src/runtime/metrics.mjs';
import { createLayoutScheduler } from '../../src/layout-scheduler/scheduler.mjs';

function makeClock(start = 0) {
  let now = start;
  return {
    clock: () => now,
    advance(ms) {
      now += ms;
      return now;
    },
    set(ms) {
      now = ms;
    },
  };
}

function createM20Runtime(clock, tc, advanceProvider) {
  const metrics = createMetrics();
  const controller = tc || new TierController({ clock, metrics });
  const runtime = createRuntime({
    clock,
    metrics,
    tierController: controller,
    advanceProvider: advanceProvider || (() => 40),
    templates: [
      {
        templateId: 'hud-card',
        componentShapeKey: 'hud-card',
        skeletonElementCount: 1,
        fields: [
          { name: 'progressValue', type: 'f32', offset: 0, default: 0 },
          { name: 'labelWidth', type: 'f32', offset: 4, default: 40 },
          { name: 'labelContent', type: 'u32', offset: 0, default: 0 },
          { name: 'visibleFlag', type: 'u16', offset: 0, default: 1 },
        ],
        slots: [
          { name: 'bar', type: 'progress', fieldName: 'progressValue' },
          { name: 'label', type: 'text', fieldName: 'labelWidth', contentFieldName: 'labelContent', intrinsicWidthIsolation: true },
          { name: 'vis', type: 'visibility', fieldName: 'visibleFlag' },
        ],
      },
    ],
  });
  return { runtime, tc: controller, metrics };
}

function createStubSession() {
  const calls = { delta: [], full: [] };
  let failNext = 0;
  let failAll = false;
  return {
    calls,
    get deltaCount() {
      return calls.delta.length;
    },
    get fullCount() {
      return calls.full.length;
    },
    failNextDelta(count = 1) {
      failNext = count;
    },
    setFailAll(flag) {
      failAll = flag;
    },
    sendDelta(ops) {
      calls.delta.push(ops);
      if (failAll || failNext > 0) {
        if (failNext > 0) failNext -= 1;
        return { status: 2 };
      }
      return { status: 0, relativeRects: [0, 0, 100, 20, 10, 4, 80, 12], boxIds: [101, 102] };
    },
    sendFull(descriptor) {
      calls.full.push(descriptor);
      if (failAll || failNext > 0) {
        if (failNext > 0) failNext -= 1;
        return { status: 2 };
      }
      return { status: 0, relativeRects: [0, 0, 100, 20, 10, 4, 80, 12], boxIds: [101, 102], fullSnapshot: true };
    },
  };
}

function registerSchedInstance(scheduler, id) {
  scheduler.registerInstance({
    instanceId: id,
    templateId: 'card-v1',
    relativeRects: [0, 0, 100, 20, 10, 4, 80, 12],
    width: 100,
    height: 20,
    cbW: 300,
    cbH: 600,
    textAdvancesKey: 'adv-0',
    metricsRev: 1,
    rootPx: 16,
    nodeIds: [101, 102],
  });
}

test('M2 negative case: 6 L3 failures in 1s pin component in coordinator, real M20 TierController and M28 LayoutScheduler; #7..#20 all bypass IR/Delta; offscreen unpins and remount recovers', () => {
  const time = makeClock(1000);
  const session = createStubSession();
  const { runtime, tc } = createM20Runtime(time.clock);
  const handle = runtime.mountInstance('hud-card');
  const otherHandle = runtime.mountInstance('hud-card');

  const scheduler = createLayoutScheduler({ session, clock: time.clock });
  registerSchedInstance(scheduler, 'comp-A');
  registerSchedInstance(scheduler, 'comp-B');

  const coordinator = createUnifiedCircuitCoordinator({
    clock: time.clock,
    tierController: tc,
    scheduler,
  });

  const bridgeTc = coordinator.createTierControllerBridge(tc);
  const bridgeScheduler = coordinator.createSchedulerBridge(scheduler);

  coordinator.registerComponent('comp-A', {
    componentId: 'comp-A',
    handle,
    instanceId: 'comp-A',
    tierController: tc,
    scheduler,
  });

  assert.equal(coordinator.isPinned('comp-A'), false);
  assert.equal(tc.isPinned(handle), false);
  assert.equal(bridgeTc.isPinned(handle), false);
  assert.equal(scheduler.getInstance('comp-A').pinnedL3, false);

  // 1..5: L3 failures through real M20 runtime entry (fallbackToL3 uses bridged tierController).
  // Also push L2->L3 kernel failures through bridgeScheduler.markLayout for #2 and #4 to prove scheduler-driven failures trip the same single source.
  const origRuntimeTc = runtime.tierController;
  runtime.tierController = bridgeTc;

  for (let i = 1; i <= 5; i += 1) {
    time.advance(20);
    const l3 = fallbackToL3(runtime, handle, FALLBACK_REASON_CODES.BRIDGE_REJECT);
    assert.equal(l3.pinnedL3, false, `fallback #${i} must not pin yet`);
    assert.equal(coordinator.isPinned('comp-A'), false, `coordinator not pinned at #${i}`);
    assert.equal(tc.isPinned(handle), false, `raw TierController not pinned at #${i}`);
    assert.equal(bridgeTc.isPinned(handle), false);
    assert.equal(scheduler.getInstance('comp-A').pinnedL3, false);
  }

  // 6th L3 failure (via coordinator recordL3Fallback from an L2 kernel failure path) trips >5 and syncs both M20 and M28.
  time.advance(20);
  session.setFailAll(true);
  bridgeScheduler.markLayout('comp-A', [{ op: 'SET_STYLE', nodeId: 101 }]);
  scheduler.flush('negative-trip-6');

  assert.equal(coordinator.isPinned('comp-A'), true, '6th L3 fallback (>5) must pin');
  assert.equal(coordinator.isPinned(handle), true, 'handle alias resolves to same pinned state');
  assert.equal(coordinator.getComponentState('comp-A').l3EventsInWindow >= 6, true);
  assert.equal(tc.isPinned(handle), true, 'M20 TierController pinned synchronized');
  assert.equal(bridgeTc.isPinned(handle), true, 'TierController bridge pinned');
  assert.equal(scheduler.getInstance('comp-A').pinnedL3, true, 'M28 LayoutScheduler record.pinnedL3 synchronized');
  assert.equal(scheduler.getInstance('comp-A').tier, 'L3');

  // Also drive direct scheduler L3 trigger on B? Keep B clean to verify isolation below.
  // 7..20 updates must all route to L3: IR attempt counter delta == 0 and kernel sendDelta delta == 0.
  const irAttemptsBefore = coordinator.getComponentState('comp-A').irAttemptCount;
  const deltaCallsBefore = session.deltaCount;
  const fullCallsBefore = session.fullCount;

  let l1OrL2Executed = 0;
  for (let round = 7; round <= 20; round += 1) {
    time.advance(30);
    const routed = coordinator.routeUpdate(
      'comp-A',
      () => {
        l1OrL2Executed += 1;
        return updateProgressSlot(runtime, handle, 'bar', round / 100);
      },
      ({ action }) => ({ tier: 3, reason: action === 'bypass-l3' ? 'circuit-open' : 'l3', domFallback: true, action }),
    );
    assert.equal(routed.tier, 3);
    assert.equal(routed.pinnedL3, true);
    assert.equal(routed.action, 'bypass-l3');

    // Direct bridge entry points must also refuse L2 delta and short-circuit.
    assert.equal(coordinator.shouldAllowDelta('comp-A'), false);
    assert.equal(coordinator.markLayout('comp-A', [{ op: 'X' }], {}, scheduler), false);
    assert.equal(coordinator.markStyleChange('comp-A', { kind: 'layout', ops: [{ op: 'Y' }] }, scheduler), false);

    // M20 update slots see pinned handle -> blocked L3, zero L1 writes.
    const u = updateProgressSlot(runtime, handle, 'bar', (round % 10) / 10);
    assert.equal(u.tier, 3);
    assert.equal(u.blocked, true);
    assert.equal(u.changed, false);
    const t = updateTextSlot(runtime, handle, 'label', `t${round}`);
    assert.equal(t.tier, 3);
    assert.equal(t.blocked, true);

    // Raw scheduler.markLayout also short-circuits in _processPinnedL3Record (never calls sendDelta).
    scheduler.markLayout('comp-A', [{ op: 'RAW', round }]);
  }
  scheduler.flush('pinned-7-20');

  assert.equal(l1OrL2Executed, 0, 'attemptFn (L1/L2 IR path) never executed while pinned');
  assert.equal(coordinator.getComponentState('comp-A').irAttemptCount - irAttemptsBefore, 0, 'coordinator IR attempt count unchanged');
  assert.equal(session.deltaCount - deltaCallsBefore, 0, 'LayoutScheduler sent zero session.sendDelta while pinned');
  assert.equal(session.fullCount - fullCallsBefore, 0, 'LayoutScheduler sent zero session.sendFull while pinned');
  assert.equal(runtime.readField(handle, 'progressValue'), 0, 'pinned component L1 progress slot never mutated');

  // Pin is sticky over long wall-clock time: 60 seconds later still pinned to L3 (no auto half-open).
  time.advance(60000);
  assert.equal(coordinator.isPinned('comp-A'), true, 'pin persists beyond 1s window and beyond cooldown until offscreen');
  assert.equal(tc.isPinned(handle), true, 'TierController pin persists until detach');

  // Isolation: component B (different component on same page) continues normal L1 and L2.
  const uB = updateProgressSlot(runtime, otherHandle, 'bar', 0.5);
  assert.equal(uB.tier, 1);
  assert.equal(uB.changed, true);
  assert.equal(runtime.readField(otherHandle, 'progressValue'), 0.5);

  const dBeforeB = session.deltaCount;
  session.setFailAll(false);
  bridgeScheduler.markLayout('comp-B', [{ op: 'SET_STYLE', nodeId: 101 }]);
  scheduler.flush('B-normal-L2');
  assert.equal(coordinator.isPinned('comp-B'), false);
  assert.equal(coordinator.shouldAllowDelta('comp-B'), true);
  assert.ok(session.deltaCount > dBeforeB, 'component B L2 delta sent normally while A is pinned');

  // Offscreen via unmount / visibility change releases pin on coordinator, M20 TierController and M28 scheduler, and clears window counters.
  const unpinRes = coordinator.onVisibilityChange('comp-A', false);
  assert.equal(unpinRes.unpinned, true);
  assert.equal(coordinator.isPinned('comp-A'), false);
  assert.equal(coordinator.isPinned(handle), false);
  assert.equal(tc.isPinned(handle), false, 'TierController unpinned on offscreen');
  assert.equal(tc.getState(handle), null, 'TierController detached state on offscreen');
  assert.equal(scheduler.getInstance('comp-A').pinnedL3, false, 'M28 unpinned on offscreen');
  assert.equal(scheduler.getInstance('comp-A').l3Timestamps.length, 0, 'M28 l3Timestamps cleared');
  assert.equal(coordinator.getComponentState('comp-A').l3EventsInWindow, 0, 'sliding window count reset to 0');
  assert.equal(coordinator.l3PinnedComponentsCount, 0);

  // Remount: normal L1/L2 routing recovers, even with only 0.5s elapsed since failures.
  time.advance(100);
  coordinator.onVisibilityChange('comp-A', true);
  assert.equal(coordinator.isPinned('comp-A'), false);
  const remountProgress = updateProgressSlot(runtime, handle, 'bar', 0.75);
  assert.equal(remountProgress.tier, 1, 'after remount L1 slot write works again');
  assert.equal(remountProgress.changed, true);

  const dBeforeRemount = session.deltaCount;
  scheduler.markLayout('comp-A', [{ op: 'SET_STYLE', nodeId: 101 }]);
  scheduler.flush('remount-L2');
  assert.equal(session.deltaCount, dBeforeRemount + 1, 'after remount L2 delta sent to kernel again');
  assert.equal(scheduler.getInstance('comp-A').tier, 'L2');

  runtime.unmountInstance(handle);
  assert.equal(coordinator.isPinned(handle), false);
  void origRuntimeTc;
});

test('synchronizeTarget({ tierController, scheduler, handleOrInstanceId }) writes authoritative pin state into raw M20 TierController and M28 LayoutScheduler via public APIs', () => {
  const time = makeClock(5000);
  const session = createStubSession();
  const { tc } = createM20Runtime(time.clock);
  const scheduler = createLayoutScheduler({ session, clock: time.clock });
  registerSchedInstance(scheduler, 'inst-x');
  const handle = { slotId: 42 };

  const coordinator = createUnifiedCircuitCoordinator({ clock: time.clock });
  for (let i = 0; i < 6; i += 1) {
    time.advance(10);
    coordinator.recordL3Fallback('comp-x', FALLBACK_REASON_CODES.EXTRA_KEY_CHANGE);
  }
  assert.equal(coordinator.isPinned('comp-x'), true);
  assert.equal(tc.isPinned(handle), false);

  // Bind explicit handle and scheduler instanceId via public synchronizeTarget method.
  const syncRes = coordinator.synchronizeTarget({
    tierController: tc,
    scheduler,
    handleOrInstanceId: 'comp-x',
    componentId: 'comp-x',
    handle,
    instanceId: 'inst-x',
  });
  assert.equal(syncRes.pinned, true);
  assert.equal(tc.isPinned(handle), true, 'raw TierController.isPinned(handle) now true via recordTier public API');
  assert.equal(scheduler.getInstance('inst-x').pinnedL3, true, 'scheduler record pinned via tripCircuit public API');
  assert.equal(coordinator.isPinned('inst-x'), true, 'instanceId alias resolves to pinned component');
  assert.equal(coordinator.isPinned(handle), true, 'handle alias resolves to pinned component');

  // Calling synchronizeTarget again is idempotent: no extra L3 events recorded.
  const tcL3Before = tc.getState(handle).l3FallbackCount;
  coordinator.synchronizeTarget({
    tierController: tc,
    scheduler,
    handleOrInstanceId: 'comp-x',
    componentId: 'comp-x',
    handle,
    instanceId: 'inst-x',
  });
  assert.equal(tc.getState(handle).l3FallbackCount, tcL3Before, 'idempotent sync does not inflate L3 fallback count');

  // Offscreen releases both sides even if targets were raw (unbridged).
  coordinator.onVisibilityChange('comp-x', false);
  assert.equal(tc.isPinned(handle), false);
  assert.equal(scheduler.getInstance('inst-x').pinnedL3, false);

  // Remount and re-pin through scheduler-internal L3 failures (real _enterL3 path via sendFull status=2), observed via onL3Fallback hook:
  coordinator.onVisibilityChange('comp-x', true);
  assert.equal(coordinator.shouldAllowDelta('comp-x'), true);
  coordinator.synchronizeTarget({
    scheduler,
    handleOrInstanceId: 'comp-x',
    componentId: 'comp-x',
    instanceId: 'inst-x',
  });
  session.setFailAll(true);
  for (let i = 1; i <= 6; i += 1) {
    time.advance(20);
    coordinator.markLayout('comp-x', [{ op: 'SET_STYLE' }], {}, scheduler);
    scheduler.flush('l2-to-l3');
    assert.equal(coordinator.isPinned('comp-x'), i >= 6, `scheduler L3 #${i} pin state`);
  }
  assert.equal(scheduler.getInstance('inst-x').pinnedL3, true);

  // unmount() with setVisible alias also releases.
  coordinator.setVisible('comp-x', false);
  assert.equal(coordinator.isPinned('comp-x'), false);
  assert.equal(scheduler.getInstance('inst-x').pinnedL3, false);
  assert.equal(L3_WINDOW_MS, 1000);
  assert.equal(L3_PIN_THRESHOLD, 5);
});

test('component isolation: component A circuit open never blocks sibling component B L1/L2, and B has its own independent sliding window', () => {
  const time = makeClock(0);
  const coord = createUnifiedCircuitCoordinator({ clock: time.clock });
  for (let i = 0; i < 6; i += 1) {
    time.advance(10);
    coord.recordL3Fallback('A', { reasonCode: FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED });
  }
  assert.equal(coord.isPinned('A'), true);
  assert.equal(coord.isPinned('B'), false);
  assert.equal(coord.isPinned('C'), false);

  // B does 10 L2 and L1 updates across 2s -> stays closed.
  for (let i = 0; i < 10; i += 1) {
    time.advance(150);
    const r1 = coord.recordChange('B', { tier: 2, reasonCode: FALLBACK_REASON_CODES.L1_ADMISSION_FAIL });
    assert.equal(r1.pinned, false);
    const r2 = coord.recordChange('B', { tier: 1, reasonCode: 0 });
    assert.equal(r2.tier, 1);
    assert.equal(coord.shouldAllowDelta('B'), true);
  }

  // B also trips independently on its own 6 L3 failures; C remains unaffected.
  time.advance(500);
  for (let i = 1; i <= 6; i += 1) {
    time.advance(10);
    const r = coord.recordL3Fallback('B', FALLBACK_REASON_CODES.BRIDGE_REJECT);
    assert.equal(r.pinned, i === 6);
  }
  assert.equal(coord.isPinned('A'), true);
  assert.equal(coord.isPinned('B'), true);
  assert.equal(coord.isPinned('C'), false);
  assert.equal(coord.l3PinnedComponentsCount, 2);
});

test('sliding 1s window boundaries: half-open (now-1000, now] membership, exact 1000ms expiry, ring of 6, and stale/future timestamps', () => {
  const time = makeClock(0);
  const coord = createUnifiedCircuitCoordinator({ clock: time.clock });

  // Boundary 1: 5 events at t=0,50,100,150,200; 6th at t=999 -> all 6 have age < 1000 -> pins.
  for (const t of [0, 50, 100, 150, 200]) {
    time.set(t);
    coord.recordL3Fallback('w1');
  }
  assert.equal(coord.getComponentState('w1').l3EventsInWindow, 5);
  time.set(999);
  const at999 = coord.recordL3Fallback('w1');
  assert.equal(at999.l3EventsInWindow, 6);
  assert.equal(at999.pinned, true, 't=999: all 6 events have age <=999ms -> count 6 > 5 -> pin');

  // Boundary 2: fresh component w2, 5 events at t=0..200; 6th at t=1000 exact: t=0 event has age 1000 (not < 1000) -> count 5 -> no pin.
  const time2 = makeClock(0);
  const coord2 = createUnifiedCircuitCoordinator({ clock: time2.clock });
  for (const t of [0, 50, 100, 150, 200]) {
    time2.set(t);
    coord2.recordL3Fallback('w2');
  }
  time2.set(1000);
  const exact1000 = coord2.recordL3Fallback('w2');
  assert.equal(exact1000.l3EventsInWindow, 5, 'event at t=0 expired at exact t=1000 (window is now-ts < 1000ms)');
  assert.equal(exact1000.pinned, false, 'count 5 is not >5 so circuit stays closed');

  // One more failure at the same timestamp t=1000: window now holds t=50,100,150,200,1000,1000 -> 6 events -> pins.
  const extraAt1000 = coord2.recordL3Fallback('w2');
  assert.equal(extraAt1000.l3EventsInWindow, 6);
  assert.equal(extraAt1000.pinned, true);

  // Old events outside 1s never count: w3 spreads 5 failures every 600ms (3s total) -> never reaches 6 in any 1s window.
  const time3 = makeClock(0);
  const coord3 = createUnifiedCircuitCoordinator({ clock: time3.clock });
  for (let i = 0; i < 12; i += 1) {
    const r = coord3.recordL3Fallback('w3', { nowMs: i * 600 });
    assert.equal(r.pinned, false, `spaced L3 #${i + 1} every 600ms never trips`);
    assert.ok(r.l3EventsInWindow <= 2);
  }

  // Ring buffer has fixed length 6 (O(1) overwrite) and never grows unbounded with repeated unpinned bursts.
  const time4 = makeClock(0);
  const coord4 = createUnifiedCircuitCoordinator({ clock: time4.clock });
  for (let cycle = 0; cycle < 50; cycle += 1) {
    for (let k = 0; k < 5; k += 1) {
      coord4.recordL3Fallback('w4', { nowMs: cycle * 2000 + k * 10 });
    }
    time4.set(cycle * 2000 + 100);
  }
  assert.equal(coord4.getComponentState('w4').l3EventsInWindow <= 5, true);
  assert.equal(coord4._components.get(coord4._resolveKey('w4')).tracker.timestamps.length, 6);
});

test('unmount() and mount() lifecycle helpers release pin and clear window counters symmetrically', () => {
  const time = makeClock(0);
  const coord = createUnifiedCircuitCoordinator({ clock: time.clock });
  for (let i = 0; i < 6; i += 1) {
    time.advance(5);
    coord.recordL3Fallback('life', FALLBACK_REASON_CODES.OTHER);
  }
  assert.equal(coord.isPinned('life'), true);
  const u = coord.unmount('life');
  assert.equal(u.unmounted, true);
  assert.equal(u.unpinned, true);
  assert.equal(coord.isPinned('life'), false);
  assert.equal(coord.getComponentState('life').l3EventsInWindow, 0);

  time.advance(100);
  coord.mount('life');
  assert.equal(coord.isPinned('life'), false);
  assert.equal(coord.shouldAllowDelta('life'), true);
  assert.equal(coord.recordL3Fallback('life').pinned, false);
});
