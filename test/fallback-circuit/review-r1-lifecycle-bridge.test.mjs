import test from 'node:test';
import assert from 'node:assert/strict';

import { createUnifiedCircuitCoordinator } from '../../src/fallback-policy/circuit/circuit-coordinator.mjs';
import { TierController } from '../../src/runtime/fallback.mjs';
import { createMetrics, FALLBACK_REASON_CODES } from '../../src/runtime/metrics.mjs';
import { createRuntime, fallbackToL3, updateProgressSlot } from '../../src/runtime/slots-update.mjs';

function makeClock(start = 0) {
  let now = start;
  return {
    clock: () => now,
    advance(ms) {
      now += ms;
      return now;
    },
  };
}

function makeRuntime(clock, tc, extraTcOption) {
  const opts = {
    clock,
    templates: [
      {
        templateId: 'life-card',
        componentShapeKey: 'life-card',
        skeletonElementCount: 1,
        fields: [
          { name: 'p', type: 'f32', offset: 0, default: 0 },
          { name: 'visibleFlag', type: 'u16', offset: 0, default: 1 },
        ],
        slots: [{ name: 'bar', type: 'progress', fieldName: 'p' }],
      },
    ],
  };
  if (extraTcOption) opts.tierController = extraTcOption;
  else opts.tierController = tc;
  return createRuntime(opts);
}

test('P1-1a: after bridge.detach(h) / onVisibilityChange(false), bridge.attach(h) and registerComponent(..., { visible: true }) restore visible and a fresh 6 L3 failures pin on all three sides', () => {
  for (const mode of ['bridge.detach+bridge.attach', 'onVisibilityChange+bridge.attach', 'coord.unmount+registerComponent', 'coord.detach+registerComponentNoVisible']) {
    const time = makeClock(1000);
    const tc = new TierController({ clock: time.clock, metrics: createMetrics() });
    const coord = createUnifiedCircuitCoordinator({ clock: time.clock, tierController: tc });
    const bridge = coord.createTierControllerBridge(tc);
    const runtime = makeRuntime(time.clock, tc, bridge);
    const h = runtime.mountInstance('life-card');

    for (let i = 0; i < 6; i += 1) {
      time.advance(10);
      fallbackToL3(runtime, h, FALLBACK_REASON_CODES.BRIDGE_REJECT);
    }
    assert.equal(bridge.isPinned(h), true, `${mode}: initial pin`);
    assert.equal(coord.isPinned(h), true);
    assert.equal(tc.isPinned(h), true);

    // First offscreen detach/unmount
    if (mode === 'bridge.detach+bridge.attach') {
      bridge.detach(h);
      assert.equal(coord.isPinned(h), false);
      bridge.attach(h);
    } else if (mode === 'onVisibilityChange+bridge.attach') {
      coord.onVisibilityChange(h, false);
      bridge.attach(h);
    } else if (mode === 'coord.unmount+registerComponent') {
      coord.unmount(h);
      coord.registerComponent(h, { handle: h, visible: true, tierController: tc });
    } else {
      coord.onVisibilityChange(h, false);
      // Re-register component explicitly (without visible flag -> explicit re-registration restores visible)
      coord.registerComponent('comp-re', { handle: h, tierController: tc });
      assert.equal(coord.getComponentState(h).visible, true, `${mode}: registerComponent on existing state restores visible`);
    }

    assert.equal(coord.getComponentState(h).visible, true, `${mode}: state.visible restored to true`);
    assert.equal(bridge.isPinned(h), false, `${mode}: unpinned after remount`);
    assert.equal(coord.getComponentState(h).l3EventsInWindow, 0, `${mode}: window count cleared after remount`);

    // Now trigger 6 L3 failures on the remounted component: #1..5 must NOT pin, #6 MUST pin on all three ends.
    for (let i = 1; i <= 5; i += 1) {
      time.advance(10);
      const r = fallbackToL3(runtime, h, FALLBACK_REASON_CODES.BRIDGE_REJECT);
      assert.equal(r.pinnedL3, false, `${mode}: remount L3 #${i} not pinned`);
      assert.notEqual(r.action, 'offscreen');
      assert.equal(coord.isPinned(h), false, `${mode}: coord not ignoredOffscreen at #${i}`);
      assert.equal(tc.isPinned(h), false);
    }
    time.advance(10);
    const sixth = fallbackToL3(runtime, h, FALLBACK_REASON_CODES.BRIDGE_REJECT);
    assert.equal(sixth.pinnedL3, true, `${mode}: 6th L3 on remount pins bridge result`);
    assert.equal(bridge.isPinned(h), true, `${mode}: bridge pinned`);
    assert.equal(coord.isPinned(h), true, `${mode}: coordinator pinned`);
    assert.equal(tc.isPinned(h), true, `${mode}: raw TierController pinned`);
    assert.notEqual(tc.getState(h), null);
  }

  // Also verify explicit visible:true on registerComponent revives a previously offscreen state.
  const time = makeClock(0);
  const coord = createUnifiedCircuitCoordinator({ clock: time.clock });
  coord.registerComponent('rv', { visible: true });
  coord.onVisibilityChange('rv', false);
  assert.equal(coord.getComponentState('rv').visible, false);
  coord.registerComponent('rv', { visible: true });
  assert.equal(coord.getComponentState('rv').visible, true);
  for (let i = 1; i <= 6; i += 1) {
    time.advance(10);
    const r = coord.recordL3Fallback('rv', { reasonCode: 5, nowMs: time.clock() });
    assert.notEqual(r.action, 'offscreen');
    assert.equal(r.pinned, i === 6);
  }
});

test('P1-1b: constructor injection createRuntime({ tierController: bridge }) full lifecycle unpins on runtime.unmountInstance; post-hoc runtime.tierController = bridge self-heals via getState()===null', () => {
  // A. Constructor injection: full clean lifecycle.
  {
    const time = makeClock(100);
    const metrics = createMetrics();
    const tc = new TierController({ clock: time.clock, metrics });
    const coord = createUnifiedCircuitCoordinator({ clock: time.clock, tierController: tc });
    const bridge = coord.createTierControllerBridge(tc);
    const runtime = createRuntime({
      clock: time.clock,
      tierController: bridge,
      templates: [{
        templateId: 'lc',
        componentShapeKey: 'lc',
        skeletonElementCount: 1,
        fields: [{ name: 'p', type: 'f32', offset: 0, default: 0 }, { name: 'visibleFlag', type: 'u16', offset: 0, default: 1 }],
        slots: [{ name: 'bar', type: 'progress', fieldName: 'p' }],
      }],
    });
    const h = runtime.mountInstance('lc');
    for (let i = 0; i < 6; i += 1) {
      time.advance(10);
      fallbackToL3(runtime, h, 5);
    }
    assert.equal(coord.isPinned(h), true);
    assert.equal(tc.isPinned(h), true);

    runtime.unmountInstance(h);
    assert.equal(tc.isPinned(h), false);
    assert.equal(tc.getState(h), null);
    assert.equal(bridge.isPinned(h), false);
    assert.equal(coord.isPinned(h), false);

    // Remount fresh handle via bridge and pin again 6 failures.
    const h2 = runtime.mountInstance('lc');
    for (let i = 1; i <= 6; i += 1) {
      time.advance(10);
      const r = fallbackToL3(runtime, h2, 5);
      assert.equal(r.pinnedL3, i === 6);
    }
    assert.equal(bridge.isPinned(h2), true);
    assert.equal(coord.isPinned(h2), true);
    assert.equal(tc.isPinned(h2), true);
  }

  // B. Post-hoc assignment: createRuntime captures constructor tc in mount/unmount closures (slots-update.mjs:418,428).
  // When unmountInstance calls rawTc.detach(h) directly, bridge self-heals via base.getState(h) === null so all sides agree.
  {
    const time = makeClock(200);
    const metrics = createMetrics();
    const tc = new TierController({ clock: time.clock, metrics });
    const coord = createUnifiedCircuitCoordinator({ clock: time.clock, tierController: tc });
    const bridge = coord.createTierControllerBridge(tc);
    const runtime = createRuntime({
      clock: time.clock,
      tierController: tc, // NOTE: constructor captures raw tc
      templates: [{
        templateId: 'lc',
        componentShapeKey: 'lc',
        skeletonElementCount: 1,
        fields: [{ name: 'p', type: 'f32', offset: 0, default: 0 }, { name: 'visibleFlag', type: 'u16', offset: 0, default: 1 }],
        slots: [{ name: 'bar', type: 'progress', fieldName: 'p' }],
      }],
    });
    runtime.tierController = bridge; // post-hoc assignment after createRuntime
    const h = runtime.mountInstance('lc');
    for (let i = 0; i < 6; i += 1) {
      time.advance(10);
      fallbackToL3(runtime, h, 5);
    }
    assert.equal(tc.isPinned(h), true);
    assert.equal(coord.isPinned(h), true);

    runtime.unmountInstance(h); // calls rawTc.detach(h) directly, not bridge.detach
    assert.equal(tc.getState(h), null);
    assert.equal(tc.isPinned(h), false);
    // Bridge / coordinator reconcile on next query rather than staying permanently pinned:
    assert.equal(bridge.isPinned(h), false, 'bridge self-heals to false after underlying rawTc.detach');
    assert.equal(coord.isPinned(h), false, 'coordinator self-heals to false after underlying rawTc.detach');
    assert.equal(coord.isPinned(h), bridge.isPinned(h), 'coordinator and bridge isPinned consistent');
    assert.equal(coord.isPinned(h), tc.isPinned(h), 'coordinator and rawTC isPinned consistent');
  }
});

test('P1-3: bridge.recordTier writes underlying base TierController EXACTLY ONCE per call -> l3FallbackCount and metrics.tierCounts.l3 go 1,2,3,4,5,6 (never 7), #7+ increments blockedAttempts only', () => {
  const time = makeClock(5000);
  const metrics = createMetrics();
  const tc = new TierController({ clock: time.clock, metrics });
  const coord = createUnifiedCircuitCoordinator({ clock: time.clock });
  const bridge = coord.createTierControllerBridge(tc);
  const handle = { slotId: 77 };

  for (let i = 1; i <= 5; i += 1) {
    time.advance(20);
    const r = bridge.recordTier(handle, 3, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED);
    assert.equal(r.pinnedL3, false, `bridge #${i} not pinned`);
    assert.equal(tc.getState(handle).l3FallbackCount, i, `raw TC l3FallbackCount === ${i} at step ${i}`);
    assert.equal(metrics.tierCounts.l3, i, `metrics.tierCounts.l3 === ${i} at step ${i}`);
    assert.equal(tc.isPinned(handle), false);
    assert.equal(bridge.isPinned(handle), false);
    assert.equal(coord.isPinned(handle), false);
  }

  time.advance(20);
  const sixth = bridge.recordTier(handle, 3, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED);
  assert.equal(sixth.pinnedL3, true);
  assert.equal(sixth.circuitOpened, true);
  assert.equal(tc.getState(handle).l3FallbackCount, 6, 'raw TC l3FallbackCount must be 6 after 6th bridge call (not 7)');
  assert.equal(metrics.tierCounts.l3, 6, 'metrics.tierCounts.l3 must be 6 after 6th bridge call (not 7)');
  assert.equal(metrics.tierCounts.circuitOpened, 1);
  assert.equal(metrics.fallbackCounts[FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED], 6);
  assert.equal(tc.getState(handle).l3EventsInWindow, 6);
  assert.equal(coord.isPinned(handle), true);
  assert.equal(tc.isPinned(handle), true);
  assert.equal(bridge.isPinned(handle), true);

  // #7..#12 while pinned: blockedAttempts increments, ring/l3FallbackCount/metrics stay exact (or follow M20 recordBlocked semantics).
  for (let k = 7; k <= 12; k += 1) {
    time.advance(10);
    const b = bridge.recordTier(handle, 3, 5);
    assert.equal(b.blocked, true);
    assert.equal(b.pinnedL3, true);
    assert.equal(tc.getState(handle).l3FallbackCount, 6, `step #${k}: L3 window events never grow while blocked`);
    assert.equal(tc.getState(handle).l3EventsInWindow, 6);
    assert.equal(tc.getState(handle).blockedAttempts, k - 6);
  }
  assert.equal(coord.fallbackEventsByReason.BOX_TOLERANCE_EXCEEDED, 6);
  assert.equal(coord.fallbackEventsByReason.CIRCUIT_OPEN, 6);
});

test('P2-1: synchronizeTarget({ tierController: bridge, handle }) never recurses into bridge.detach -> no stack overflow, real rawTc is unpinned consistently', () => {
  const time = makeClock(0);
  const tc = new TierController({ clock: time.clock, metrics: createMetrics() });
  const coord = createUnifiedCircuitCoordinator({ clock: time.clock });
  const bridge = coord.createTierControllerBridge(tc);
  const handle = { slotId: 5 };

  // Pre-pin rawTc externally (6 direct base.recordTier calls, coordinator unaware).
  for (let i = 0; i < 6; i += 1) {
    time.advance(10);
    tc.recordTier(handle, 3, 5);
  }
  assert.equal(tc.isPinned(handle), true);

  // Pass bridge itself as tierController target to synchronizeTarget: unwraps to rawTc, no recursion, no visible detach.
  let syncRet;
  assert.doesNotThrow(() => {
    syncRet = coord.synchronizeTarget({ tierController: bridge, handle });
  }, 'synchronizeTarget with bridge must return normally without stack overflow');

  assert.equal(tc.isPinned(handle), true, 'visible sync preserves underlying TC pin (pin-until-offscreen)');
  assert.equal(bridge.isPinned(handle), true);
  assert.equal(coord.isPinned(handle), true);
  assert.equal(syncRet.pinned, true);
  assert.deepEqual(syncRet.errors || [], []);

  coord.onVisibilityChange(handle, false);
  assert.equal(tc.isPinned(handle), false);
  assert.equal(coord.isPinned(handle), false);
  coord.onVisibilityChange(handle, true);
  assert.doesNotThrow(() => coord.synchronizeTarget({ tierController: bridge, handle }));

  // Also test when coordinator IS pinned and passed bridge + handle -> syncs pin into rawTc cleanly without stack overflow.
  for (let i = 0; i < 6; i += 1) {
    time.advance(10);
    coord.recordL3Fallback(handle, { reasonCode: 5, nowMs: time.clock() });
  }
  assert.equal(coord.isPinned(handle), true);
  const syncPinned = coord.synchronizeTarget({ tierController: bridge, handle });
  assert.equal(syncPinned.pinned, true);
  assert.equal(tc.isPinned(handle), true, 'rawTc pinned when coordinator pinned');

  // Passing bridge into bind / registerComponent unwraps properly too.
  assert.doesNotThrow(() => coord.registerComponent('other', { handle, tierController: bridge }));
  assert.equal(coord.isPinned('other'), true);
});

test('P2-3: recordL3Fallback / recordFallback reasonCode parsing is unambiguous for strings, 2-arg valid enums, 3-arg numeric codes, objects, and updates metrics + fallbackEventsByReason accurately', () => {
  const time = makeClock(10000);
  const metrics = createMetrics();
  const tc = new TierController({ clock: time.clock, metrics });
  const coord = createUnifiedCircuitCoordinator({ clock: time.clock, tierController: tc, metrics: createMetrics() });

  // 2-arg string name:
  const r1 = coord.recordL3Fallback('x', 'BRIDGE_REJECT');
  assert.equal(r1.reasonCode, FALLBACK_REASON_CODES.BRIDGE_REJECT);
  // 2-arg valid reason code number (7 = BRIDGE_REJECT, 5 = BOX_TOLERANCE_EXCEEDED):
  const r2 = coord.recordL3Fallback('x', FALLBACK_REASON_CODES.BRIDGE_REJECT);
  assert.equal(r2.reasonCode, FALLBACK_REASON_CODES.BRIDGE_REJECT, '2-arg numeric valid enum (7) is reasonCode, not timestamp');
  const r3 = coord.recordL3Fallback('x', 5);
  assert.equal(r3.reasonCode, 5, 'recordL3Fallback("x", 5) -> reasonCode 5');
  const r4 = coord.recordFallback('x', 5);
  assert.equal(r4.reasonCode, 5, 'recordFallback("x", 5) -> reasonCode 5');

  // 3-arg (componentId, reasonCode, nowMs):
  const r5 = coord.recordL3Fallback('x', 5, time.clock());
  assert.equal(r5.reasonCode, 5);
  // Even 3rd arg undefined explicitly with 2nd numeric code via recordFallback wrapper:
  const r6 = coord.recordFallback('x', 8, undefined);
  assert.equal(r6.reasonCode, 8, 'recordFallback("x", 8, undefined) keeps reasonCode 8');

  // Put code 8 via object BEFORE pinning on a fresh component 'z' to test object reasonCode parsing:
  const zObj = coord.recordL3Fallback('z', { reasonCode: 'UNSUPPORTED_CSS_OR_TREE', nowMs: time.clock() });
  assert.equal(zObj.reasonCode, FALLBACK_REASON_CODES.UNSUPPORTED_CSS_OR_TREE);

  // Object form for CIRCUIT_OPEN/etc reasonCode on a fresh component:
  const zObj2 = coord.recordL3Fallback('z', { reasonCode: 8 });
  assert.equal(zObj2.reasonCode, 8);

  // Numeric timestamp outside enum range (e.g. > 11) treated as timestamp:
  time.advance(50);
  const tsNow = time.clock();
  time.advance(5000);
  const r8 = coord.recordL3Fallback('y', tsNow);
  assert.equal(r8.reasonCode, FALLBACK_REASON_CODES.OTHER);
  // Evaluate count at tsNow explicitly via object timestamp:
  const r8b = coord.recordL3Fallback('y2', { nowMs: tsNow });
  assert.equal(r8b.l3EventsInWindow, 1, 'object { nowMs } timestamp form works unambiguously');

  // 'x' sequence: #1 code7, #2 code7, #3 code5, #4 code5, #5 code5, #6 code8 (6th -> pins at >5!), #7 ('z' separate; let's call 'x' once more) -> bypass.
  assert.equal(coord.isPinned('x'), true, "'x' pinned after 6 L3 failures");
  const x7 = coord.recordL3Fallback('x', 8);
  assert.equal(x7.reasonCode, FALLBACK_REASON_CODES.CIRCUIT_OPEN, '7th L3 on already-pinned x is CIRCUIT_OPEN bypass');
  assert.equal(x7.blocked, true);

  assert.equal(coord.fallbackEventsByReason.BRIDGE_REJECT, 2);
  assert.equal(coord.fallbackEventsByReason.BOX_TOLERANCE_EXCEEDED, 3);
  assert.equal(coord.fallbackEventsByReason.UNSUPPORTED_CSS_OR_TREE, 3); // r6 (code 8 on x) + zObj + zObj2
  assert.equal(coord.fallbackEventsByReason.OTHER, 2); // r8 (y) + r8b (y2)
  assert.equal(coord.fallbackEventsByReason.CIRCUIT_OPEN, 1); // x7 bypass

  // Own metrics (non-shared createMetrics()) updated accurately.
  const ownMetrics = coord.metrics;
  assert.equal(ownMetrics.fallbackCounts[FALLBACK_REASON_CODES.BRIDGE_REJECT], 2);
  assert.equal(ownMetrics.fallbackCounts[FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED], 3);
  assert.equal(ownMetrics.fallbackCounts[FALLBACK_REASON_CODES.UNSUPPORTED_CSS_OR_TREE], 3);
  assert.equal(ownMetrics.fallbackCounts[FALLBACK_REASON_CODES.OTHER], 2);
  assert.equal(ownMetrics.fallbackCounts[FALLBACK_REASON_CODES.CIRCUIT_OPEN], 1);
  assert.equal(ownMetrics.tierCounts.l3, 11, '10 non-blocked L3 events (6 on x, 2 on z, 1 on y, 1 on y2) + 1 bypass = 11');

  // When coordinator.metrics IS the same object as TierController's metrics, no double counting occurs:
  const sharedMetrics = createMetrics();
  const tc2 = new TierController({ clock: time.clock, metrics: sharedMetrics });
  const coord2 = createUnifiedCircuitCoordinator({ clock: time.clock, tierController: tc2, metrics: sharedMetrics });
  for (let i = 1; i <= 6; i += 1) {
    time.advance(10);
    coord2.recordL3Fallback('s', 7);
  }
  assert.equal(sharedMetrics.tierCounts.l3, 6, 'shared metrics tierCounts.l3 equals exactly 6 after 6 events');
  assert.equal(sharedMetrics.fallbackCounts[7], 6, 'shared fallbackCounts[7] equals 6');
  assert.equal(coord2.fallbackEventsByReason.BRIDGE_REJECT, 6);
});

test('§8.2 M2 metrics precision: 8 continuous L3 failures in 1s via bridge recordTier keep fallbackEventsByReason, TC fallbackCounts and tierCounts consistent and exact', () => {
  const time = makeClock(0);
  const metrics = createMetrics();
  const tc = new TierController({ clock: time.clock, metrics });
  const coord = createUnifiedCircuitCoordinator({ clock: time.clock, metrics: createMetrics() });
  const bridge = coord.createTierControllerBridge(tc);
  const h = { slotId: 101 };

  for (let i = 1; i <= 8; i += 1) {
    time.advance(50); // 8 events across 400ms < 1000ms window
    bridge.recordTier(h, 3, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED);
    if (i <= 5) assert.equal(bridge.isPinned(h), false, `i=${i} not pinned`);
    else assert.equal(bridge.isPinned(h), true, `i=${i} pinned from 6th onward`);
  }
  assert.equal(bridge.isPinned(h), true);
  assert.equal(tc.isPinned(h), true);
  assert.equal(coord.isPinned(h), true);

  // IR attempt count stops growing after pin: simulate 20 slot updates blocked by bridge
  let irAttempts = 0;
  for (let k = 0; k < 20; k += 1) {
    if (!bridge.isPinned(h)) irAttempts += 1;
    else bridge.recordBlocked(h);
  }
  assert.equal(irAttempts, 0, 'IR attempts after pin = 0');

  // Precise reason aggregation:
  assert.equal(coord.fallbackEventsByReason.BOX_TOLERANCE_EXCEEDED, 6, 'root reason counted exactly 6 times');
  // CIRCUIT_OPEN counted for 2 bridge-bypassed events (#7,#8) + 20 explicit recordBlocked = 22
  assert.equal(coord.fallbackEventsByReason.CIRCUIT_OPEN, 2 + 20);
  // TC metrics reason counts:
  assert.equal(metrics.fallbackCounts[FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED], 6);
  assert.equal(metrics.fallbackCounts[FALLBACK_REASON_CODES.CIRCUIT_OPEN], 2 + 20);
  assert.equal(tc.getState(h).l3FallbackCount, 6);
  assert.equal(tc.getState(h).l3EventsInWindow, 6);
  assert.equal(tc.getState(h).blockedAttempts, 22);
  assert.equal(coord.getComponentState(h).l3EventsInWindow, 6, 'post-pin bypasses do not inflate window ring count');
});
