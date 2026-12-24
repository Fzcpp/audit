import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createUnifiedCircuitCoordinator,
  L3_WINDOW_MS,
  L3_PIN_THRESHOLD,
  CIRCUIT_DECISION,
} from '../../src/fallback-policy/circuit/circuit-coordinator.mjs';
import * as fallbackPolicyIndex from '../../src/fallback-policy/index.mjs';
import { createFallbackPolicy, FallbackPolicy, POLICY_STATE } from '../../src/fallback-policy/index.mjs';
import { TierController } from '../../src/runtime/fallback.mjs';
import { createMetrics, FALLBACK_REASON_CODES } from '../../src/runtime/metrics.mjs';
import { createRuntime, fallbackToL3, updateProgressSlot } from '../../src/runtime/slots-update.mjs';
import { createLayoutScheduler } from '../../src/layout-scheduler/scheduler.mjs';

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

function makeRuntimeWithBridge(coordinator, tc, time) {
  const bridge = coordinator.createTierControllerBridge(tc);
  const runtime = createRuntime({
    clock: time.clock,
    tierController: bridge,
    templates: [
      {
        templateId: 'bridge-card',
        componentShapeKey: 'bridge-card',
        skeletonElementCount: 1,
        fields: [
          { name: 'p', type: 'f32', offset: 0, default: 0 },
          { name: 'visibleFlag', type: 'u16', offset: 0, default: 1 },
        ],
        slots: [{ name: 'bar', type: 'progress', fieldName: 'p' }],
      },
    ],
  });
  return { runtime, bridge };
}

test('createRuntime({ tierController: coordinator.createTierControllerBridge(tc) }) works end-to-end without wrapping calls manually: unmountInstance triggers offscreen unpin', () => {
  const time = makeClock(1000);
  const tc = new TierController({ clock: time.clock, metrics: createMetrics() });
  const coordinator = createUnifiedCircuitCoordinator({ clock: time.clock, tierController: tc });
  const { runtime, bridge } = makeRuntimeWithBridge(coordinator, tc, time);

  const handle = runtime.mountInstance('bridge-card');
  assert.equal(runtime.tierController, bridge);

  for (let i = 1; i <= 5; i += 1) {
    time.advance(15);
    const r = fallbackToL3(runtime, handle, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED);
    assert.equal(r.pinnedL3, false);
    assert.equal(bridge.isPinned(handle), false);
  }
  time.advance(15);
  const sixth = fallbackToL3(runtime, handle, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED);
  assert.equal(sixth.pinnedL3, true);
  assert.equal(sixth.circuitOpened, true);
  assert.equal(coordinator.isPinned(handle), true);
  assert.equal(tc.isPinned(handle), true);

  // blockedResponse in M20 updateProgressSlot calls bridge.recordBlocked -> does not reset pin and never falls back to L1.
  for (let i = 0; i < 10; i += 1) {
    time.advance(50);
    const res = updateProgressSlot(runtime, handle, 'bar', 0.3);
    assert.equal(res.tier, 3);
    assert.equal(res.blocked, true);
  }
  assert.equal(runtime.tierController.getState(handle).blockedAttempts, 10);

  // runtime.unmountInstance calls tierController.detach(handle) which routes to coordinator.onVisibilityChange(handle, false).
  runtime.unmountInstance(handle);
  assert.equal(coordinator.isPinned(handle), false);
  assert.equal(tc.isPinned(handle), false);
  assert.equal(coordinator.l3PinnedComponentsCount, 0);

  // Mount a fresh instance (new slotId handle): starts clean on L1.
  const handle2 = runtime.mountInstance('bridge-card');
  const ok = updateProgressSlot(runtime, handle2, 'bar', 0.4);
  assert.equal(ok.tier, 1);
  assert.equal(ok.changed, true);
});

test('M55 FallbackPolicy bridge (createPolicyBridge / attachPolicy) keeps pin-until-offscreen instead of cooldown half-open, and stays consistent with coordinator', () => {
  const time = makeClock(0);
  const policy = createFallbackPolicy({ clock: time.clock, pinDurationMs: 1000, recoveryCooldownMs: 1000 });
  assert.ok(policy instanceof FallbackPolicy);
  assert.equal(policy.POLICY_STATE, undefined);

  const coordinator = createUnifiedCircuitCoordinator({ clock: time.clock });
  const policyBridge = coordinator.createPolicyBridge(policy);

  for (let i = 1; i <= 6; i += 1) {
    time.advance(10);
    const r = coordinator.recordL3Fallback('m55-a', FALLBACK_REASON_CODES.BRIDGE_REJECT);
    assert.equal(r.pinned, i === 6);
  }
  assert.equal(coordinator.isPinned('m55-a'), true);
  assert.equal(policy.isPinned('m55-a'), true);
  assert.equal(policyBridge.isPinned('m55-a'), true);
  assert.equal(policy.beforeUpdate('m55-a').action, 'bypass-l3');
  assert.equal(policyBridge.beforeUpdate('m55-a').untilOffscreen, true);

  // After 60s (way past M55's 5s pinDurationMs) it must STILL be pinned to L3 per §8.2 "钉在 L3 至离屏".
  time.advance(60000);
  assert.equal(coordinator.isPinned('m55-a'), true);
  assert.equal(policy.isPinned('m55-a'), true);
  assert.equal(policy.beforeUpdate('m55-a').action, 'bypass-l3');
  assert.equal(policyBridge.getState('m55-a').halfOpen, false);
  assert.equal(policyBridge.getState('m55-a').state, POLICY_STATE.OPEN);
  assert.equal(policyBridge.getState('m55-a').pinnedL3, true);

  // Offscreen releases on both coordinator and M55 policy.
  coordinator.onVisibilityChange('m55-a', false);
  assert.equal(coordinator.isPinned('m55-a'), false);
  assert.equal(policy.isPinned('m55-a'), false);
  assert.equal(policyBridge.isPinned('m55-a'), false);
  assert.equal(policy.getState('m55-a'), null);
});

test('routeSlotChange routes unpinned field->L1, layout->L2 scheduler markLayout, and pinned -> onL3 with zero delta', () => {
  const time = makeClock(0);
  const session = {
    deltas: 0,
    fulls: 0,
    sendDelta(ops) {
      this.deltas += 1;
      return { status: 0, relativeRects: [0, 0, 100, 20], boxIds: [1] };
    },
    sendFull() {
      this.fulls += 1;
      return { status: 0, relativeRects: [0, 0, 100, 20], boxIds: [1], fullSnapshot: true };
    },
  };
  const scheduler = createLayoutScheduler({ session, clock: time.clock });
  scheduler.registerInstance({
    instanceId: 'slot-comp',
    relativeRects: [0, 0, 100, 20],
    nodeIds: [1],
    width: 100,
    height: 20,
    cbW: 300,
    cbH: 600,
    textAdvancesKey: 'k',
    metricsRev: 1,
    rootPx: 16,
  });

  const coordinator = createUnifiedCircuitCoordinator({ clock: time.clock, scheduler });
  coordinator.synchronizeTarget({ scheduler, componentId: 'slot-comp', instanceId: 'slot-comp' });

  const l1 = coordinator.routeSlotChange('slot-comp', { kind: 'field' });
  assert.equal(l1.routed, 'L1');
  assert.equal(l1.deltaSent, false);

  const l2 = coordinator.routeSlotChange('slot-comp', { kind: 'layout', ops: [{ op: 'SET_STYLE', nodeId: 1 }] });
  assert.equal(l2.routed, 'L2');
  assert.equal(session.deltas, 1);

  for (let i = 0; i < 6; i += 1) {
    time.advance(10);
    coordinator.recordL3Fallback('slot-comp', FALLBACK_REASON_CODES.UNSUPPORTED_CSS_OR_TREE);
  }
  let l3Calls = 0;
  const l3 = coordinator.routeSlotChange('slot-comp', { kind: 'layout', ops: [{ op: 'SET_STYLE' }] }, {
    onL3(info) {
      l3Calls += 1;
      assert.equal(info.tier, 3);
      assert.equal(info.pinnedL3, true);
      return { tier: 3, handledByL3: true };
    },
  });
  assert.equal(l3.handledByL3, true);
  assert.equal(l3Calls, 1);

  const dBefore = session.deltas;
  coordinator.routeSlotChange('slot-comp', { kind: 'layout', ops: [{ op: 'SET_STYLE' }] });
  assert.equal(session.deltas, dBefore, 'pinned routeSlotChange sends no layout delta');
});

test('public exports and index re-exports keep 100% backward compatibility with M55 surface', () => {
  assert.equal(fallbackPolicyIndex.default, fallbackPolicyIndex.createFallbackPolicy);
  assert.equal(fallbackPolicyIndex.L3_WINDOW_MS, L3_WINDOW_MS);
  assert.equal(fallbackPolicyIndex.L3_PIN_THRESHOLD, L3_PIN_THRESHOLD);
  assert.equal(typeof fallbackPolicyIndex.FallbackPolicy, 'function');
  assert.equal(typeof fallbackPolicyIndex.POLICY_STATE, 'object');
  assert.equal(typeof fallbackPolicyIndex.FALLBACK_DIAGNOSES, 'object');
  assert.equal(typeof fallbackPolicyIndex.createUnifiedCircuitCoordinator, 'function');
  assert.equal(typeof fallbackPolicyIndex.UnifiedCircuitCoordinator, 'function');
  assert.equal(typeof fallbackPolicyIndex.createComponentProbeTracker, 'function');
  assert.equal(typeof fallbackPolicyIndex.createDirtyProbeLayout, 'function');
  assert.equal(CIRCUIT_DECISION.L3, 'L3');
});
