import test from 'node:test';
import assert from 'node:assert/strict';

import { createUnifiedCircuitCoordinator } from '../../src/fallback-policy/circuit/circuit-coordinator.mjs';
import { TierController } from '../../src/runtime/fallback.mjs';
import { createMetrics, FALLBACK_REASON_CODES } from '../../src/runtime/metrics.mjs';
import { createRuntime, fallbackToL3, updateProgressSlot } from '../../src/runtime/slots-update.mjs';
import { createLayoutScheduler } from '../../src/layout-scheduler/scheduler.mjs';

function makeClock(start = 0) {
  let now = start;
  return { clock: () => now, advance(ms) { now += ms; return now; }, set(v) { now = v; } };
}

function makeStack() {
  const time = makeClock(1000);
  const tcMetrics = createMetrics();
  const tc = new TierController({ clock: time.clock, metrics: tcMetrics });
  const session = {
    deltas: 0,
    fulls: 0,
    fail: true,
    sendFull() {
      this.fulls += 1;
      if (this.fail) return { status: 2 };
      return { status: 0, relativeRects: [0, 0, 100, 20, 10, 4, 80, 12], boxIds: [101, 102], fullSnapshot: true };
    },
    sendDelta() {
      this.deltas += 1;
      if (this.fail) return { status: 2 };
      return { status: 0, relativeRects: [0, 0, 100, 20, 10, 4, 80, 12], boxIds: [101, 102] };
    },
  };
  const sched = createLayoutScheduler({ session, clock: time.clock });
  const coord = createUnifiedCircuitCoordinator({ clock: time.clock, tierController: tc });
  const bridge = coord.createTierControllerBridge(tc);
  const runtime = createRuntime({
    clock: time.clock,
    tierController: bridge,
    templates: [{
      templateId: 'card',
      componentShapeKey: 'card',
      skeletonElementCount: 1,
      fields: [
        { name: 'p', type: 'f32', offset: 0, default: 0 },
        { name: 'visibleFlag', type: 'u16', offset: 0, default: 1 },
      ],
      slots: [{ name: 'bar', type: 'progress', fieldName: 'p' }],
    }],
  });
  return { time, tc, coord, bridge, runtime, sched, session };
}

function specFor(id, extra = {}) {
  return Object.assign({
    instanceId: id,
    templateId: 'card',
    relativeRects: [0, 0, 100, 20, 10, 4, 80, 12],
    width: 100,
    height: 20,
    cbW: 300,
    cbH: 600,
    textAdvancesKey: 'k',
    metricsRev: 1,
    rootPx: 16,
    nodeIds: [101, 102],
  }, extra);
}

test('P1-1 literal synchronizeTarget contract (handleOrInstanceId string and handle object): 3 M28 + 3 M20 L3 in 1s trip unified pin across all ends, and onVisibilityChange unpins all', () => {
  for (const handleArgKind of ['string-id', 'handle-object', 'string-id-pre-mount-then-sync']) {
    const { time, tc, coord, bridge, runtime, sched, session } = makeStack();
    session.fail = true;
    sched.registerInstance(specFor('card-1'));

    let h;
    if (handleArgKind === 'string-id-pre-mount-then-sync') {
      h = runtime.mountInstance('card');
      coord.synchronizeTarget({ tierController: bridge, scheduler: sched, handleOrInstanceId: 'card-1' });
      coord.synchronizeTarget({ tierController: bridge, scheduler: sched, handle: h, componentId: 'card-1', instanceId: 'card-1' });
    } else if (handleArgKind === 'string-id') {
      h = runtime.mountInstance('card');
      coord.synchronizeTarget({ tierController: bridge, scheduler: sched, handleOrInstanceId: 'card-1' });
      coord.synchronizeTarget({ tierController: bridge, scheduler: sched, handle: h, componentId: 'card-1', instanceId: 'card-1' });
    } else {
      h = runtime.mountInstance('card');
      coord.synchronizeTarget({ tierController: bridge, scheduler: sched, handleOrInstanceId: h, componentId: 'card-1', instanceId: 'card-1' });
    }

    // 3 M28 internal L3 fallbacks:
    for (let i = 0; i < 3; i += 1) {
      time.advance(20);
      sched.markLayout('card-1', [{ op: 'SET_STYLE', nodeId: 101 }]);
      sched.flush('m28-part');
    }
    // 3 M20 real L3 fallbacks:
    for (let i = 0; i < 3; i += 1) {
      time.advance(20);
      fallbackToL3(runtime, h, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED);
    }

    assert.equal(coord._components.size, 1, `${handleArgKind}: exactly ONE state in _components`);
    assert.equal(coord.snapshot().trackedComponents, 1, `${handleArgKind}: snapshot trackedComponents = 1`);
    assert.equal(coord.isPinned('card-1'), true, `${handleArgKind}: coord.isPinned('card-1') === true`);
    assert.equal(coord.isPinned(h), true, `${handleArgKind}: coord.isPinned(h) === true`);
    assert.equal(bridge.isPinned(h), true, `${handleArgKind}: bridge.isPinned(h) === true`);
    assert.equal(tc.isPinned(h), true, `${handleArgKind}: tc.isPinned(h) === true`);
    assert.equal(sched.getInstance('card-1').pinnedL3, true, `${handleArgKind}: M28 record.pinnedL3 === true`);
    assert.equal(coord.shouldAllowDelta('card-1'), false);
    assert.equal(coord.shouldAllowDelta(h), false);
    assert.equal(coord.markLayout('card-1', [{ op: 'X' }], {}, sched), false);
    assert.equal(coord.l3PinnedComponentsCount, 1);
    assert.equal(coord.snapshot().l3PinnedComponentsCount, 1);
    assert.equal(coord.snapshot().pinnedInstances.length, 1);
    assert.deepEqual(coord.snapshot().pinnedInstances, ['card-1']);

    // Offscreen via instanceId must unpin all four sides:
    coord.onVisibilityChange('card-1', false);
    assert.equal(coord.isPinned('card-1'), false, `${handleArgKind}: offscreen unpin coord by id`);
    assert.equal(coord.isPinned(h), false, `${handleArgKind}: offscreen unpin coord by handle`);
    assert.equal(bridge.isPinned(h), false, `${handleArgKind}: offscreen unpin bridge`);
    assert.equal(tc.isPinned(h), false, `${handleArgKind}: offscreen unpin tc`);
    assert.equal(sched.getInstance('card-1').pinnedL3, false, `${handleArgKind}: offscreen unpin M28`);
  }

  // Explicit scheduler record handle binding (if scheduler record exposes handle property) works too:
  {
    const { time, tc, coord, bridge, runtime, sched } = makeStack();
    const h = runtime.mountInstance('card');
    sched.registerInstance(specFor('sched-inst', {}));
    // Attach a custom record handle reference on M28 record object (allowed public field bag):
    sched.getInstance('sched-inst').handle = h;
    coord.synchronizeTarget({ tierController: bridge, scheduler: sched, handleOrInstanceId: 'sched-inst' });
    for (let i = 1; i <= 6; i += 1) {
      time.advance(20);
      const r = fallbackToL3(runtime, h, 5);
      assert.equal(r.pinnedL3, i === 6);
    }
    assert.equal(coord.isPinned('sched-inst'), true);
    assert.equal(coord.isPinned(h), true);
    assert.equal(coord._components.size, 1);
  }
});

test('P1-1 orphan merge & canonical state uniqueness: pre-register logical ID then mount & bind handle keeps _components size 1, l3PinnedComponentsCount 1, pinnedInstances unique', () => {
  // Pre-registration scenario from task brief:
  {
    const { time, runtime, coord } = makeStack();
    coord.registerComponent('inst-1', { instanceId: 'inst-1' });
    const h = runtime.mountInstance('card'); // bridge.attach(h) may auto-adopt or create temp handle state; then explicit sync merges
    coord.synchronizeTarget({ componentId: 'inst-1', handle: h, instanceId: 'inst-1' });
    for (let i = 1; i <= 6; i += 1) {
      time.advance(10);
      fallbackToL3(runtime, h, 5);
    }
    assert.equal(coord._components.size, 1);
    assert.equal(new Set(coord._components.values()).size, 1, 'no duplicate state object references in _components');
    assert.equal(coord.l3PinnedComponentsCount, 1);
    assert.equal(coord.snapshot().trackedComponents, 1);
    assert.deepEqual(coord.snapshot().pinnedInstances, ['inst-1']);
  }

  // Reviewer sequence 1: registerComponent('hero') -> mount -> registerComponent('hero', { handle: h }) -> 6 L3:
  {
    const { time, runtime, coord, bridge, tc } = makeStack();
    coord.registerComponent('hero');
    const h = runtime.mountInstance('card');
    coord.registerComponent('hero', { handle: h });
    for (let i = 1; i <= 6; i += 1) {
      time.advance(10);
      fallbackToL3(runtime, h, 5);
    }
    assert.equal(coord._components.size, 1);
    assert.equal(coord.l3PinnedComponentsCount, 1);
    assert.deepEqual(coord.snapshot().pinnedInstances, ['hero']);
    assert.equal(coord.isPinned('hero'), true);
    assert.equal(coord.isPinned(h), true);
    assert.equal(bridge.isPinned(h), true);
    assert.equal(tc.isPinned(h), true);
  }

  // Reviewer sequence 2 with scheduler pre-registration:
  {
    const { time, runtime, coord, bridge, sched } = makeStack();
    sched.registerInstance(specFor('inst-2'));
    coord.registerComponent('inst-1', { instanceId: 'inst-1', scheduler: sched });
    const h = runtime.mountInstance('card');
    // Pre-bind handle separately first to create a distinct handle-only orphan, then link via synchronizeTarget:
    coord.synchronizeTarget({ tierController: bridge, handleOrInstanceId: h, autoAdoptOrphan: false });
    assert.ok(coord._components.size >= 1);
    coord.synchronizeTarget({ tierController: bridge, scheduler: sched, handle: h, instanceId: 'inst-1', componentId: 'inst-1' });
    for (let i = 1; i <= 6; i += 1) {
      time.advance(10);
      fallbackToL3(runtime, h, 5);
    }
    assert.equal(coord._components.size, 1, 'merged all orphan states for same physical component into single entry');
    assert.equal(coord.l3PinnedComponentsCount, 1);
    assert.deepEqual(coord.snapshot().pinnedInstances, ['inst-1']);
  }

  // Safety against false merge: when two distinct named components A and B have their own separate handles, never merge them on bridge.attach:
  {
    const { time, runtime, coord } = makeStack();
    coord.registerComponent('comp-A');
    coord.registerComponent('comp-B');
    const hA = runtime.mountInstance('card');
    const hB = runtime.mountInstance('card');
    coord.synchronizeTarget({ componentId: 'comp-A', handle: hA });
    coord.synchronizeTarget({ componentId: 'comp-B', handle: hB });
    assert.equal(coord._components.size, 2, 'two distinct components stay 2 separate states');
    for (let i = 1; i <= 6; i += 1) {
      time.advance(10);
      fallbackToL3(runtime, hA, 5);
    }
    assert.equal(coord.isPinned('comp-A'), true);
    assert.equal(coord.isPinned('comp-B'), false);
    assert.equal(coord.isPinned(hB), false);
    assert.equal(coord.l3PinnedComponentsCount, 1);
  }

  // Ring timestamps from pre-registration window merge properly: 3 L3 on handle state + 3 L3 on id state within 1s -> pin at 6.
  {
    const { time, runtime, coord } = makeStack();
    const h = runtime.mountInstance('card');
    // Do 3 L3 on handle without pre-linking, and 3 L3 on 'log-1' (handleless):
    for (let i = 0; i < 3; i += 1) { time.advance(15); fallbackToL3(runtime, h, 5); }
    // Explicitly record 3 L3 for logical component 'log-1' via coordinator (handleless because recordL3Fallback('log-1') has no handle):
    const c2 = createUnifiedCircuitCoordinator({ clock: time.clock });
    void c2;
    for (let i = 0; i < 3; i += 1) { time.advance(15); coord.recordL3Fallback('log-1', 5); }
    // Two separate states now (one handle-only with 3 L3, one 'log-1' handleless with 3 L3). Explicit sync merges and merges timestamps:
    coord.synchronizeTarget({ componentId: 'log-1', handle: h, instanceId: 'log-1' });
    assert.equal(coord._components.size, 1);
    assert.equal(coord.isPinned(h), true, 'merged 3+3 = 6 L3 events in window triggers immediate pin on merge');
    assert.equal(coord.isPinned('log-1'), true);
    assert.equal(coord.l3PinnedComponentsCount, 1);
  }
});

test('P1-2 business numeric ID vs M20 slotId namespace isolation & primitive-safe bookkeeping', () => {
  // 1) coord.recordL3Fallback(1, 5) x6 -> 0 throws, victim real M20 instance with slotId===1 untouched.
  {
    const { time, runtime, coord, tc } = makeStack();
    const victim = runtime.mountInstance('card');
    assert.equal(victim.slotId, 1, 'victim instance has M20 slotId 1');
    assert.equal(tc.isPinned(victim), false);

    for (let i = 1; i <= 6; i += 1) {
      assert.doesNotThrow(() => {
        const r = coord.recordL3Fallback(1, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED);
        assert.equal(r.reasonCode, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED);
      }, `call #${i} with numeric componentId=1 must never throw`);
      if (i < 6) assert.equal(coord.isPinned(1), false);
      else assert.equal(coord.isPinned(1), true, 'coordinator pins componentId=1 by its own >5 rule');
    }
    assert.equal(tc.isPinned(victim), false, 'real slotId=1 instance in TierController is NOT pinned');
    const u = updateProgressSlot(runtime, victim, 'bar', 0.5);
    assert.equal(u.tier, 1, 'victim L1 slot update still works');
    assert.equal(u.changed, true);
    assert.equal(runtime.readField(victim, 'p'), 0.5);

    // Also pure numeric componentId equal to an existing slotId without victim mount on state:
    for (let k = 0; k < 6; k += 1) assert.doesNotThrow(() => coord.recordL3Fallback(42, 7));
    assert.equal(coord.isPinned(42), true);
    assert.equal(tc.isPinned(42), false, 'numeric slotId 42 in TC is not touched unless explicitly bound');
  }

  // 2) Real M28 LayoutScheduler with numeric instanceId: 100 -> 6 internal L3 -> hookErrors 0, metrics correct, pin true.
  {
    const { time, coord, sched } = makeStack();
    sched.registerInstance(specFor(100));
    assert.doesNotThrow(() => {
      coord.synchronizeTarget({ scheduler: sched, instanceId: 100, componentId: 100 });
    });
    const l3Before = coord.metrics.tierCounts.l3;
    for (let i = 1; i <= 6; i += 1) {
      time.advance(20);
      sched.markLayout(100, [{ op: 'SET_STYLE', nodeId: 101 }]);
      sched.flush('numeric-m28');
    }
    assert.equal(coord.hookErrors.length, 0, 'hookErrors must be empty for numeric M28 instanceId');
    assert.equal(coord.metrics.tierCounts.l3 - l3Before, 6, 'coordinator own metrics.tierCounts.l3 incremented exactly 6 times');
    assert.equal(coord.isPinned(100), true);
    assert.equal(sched.getInstance(100).pinnedL3, true);
    assert.equal(coord.getComponentState(100).l3EventsInWindow >= 6, true);
  }

  // 3) Explicit numeric slotId passed to bridge methods works with 0 WeakMap TypeError:
  {
    const { time, tc, bridge } = makeStack();
    assert.doesNotThrow(() => bridge.attach(43));
    assert.doesNotThrow(() => {
      const r = bridge.recordTier(45, 3, 5);
      assert.equal(r.tier, 3);
    });
    assert.equal(tc.getState(43) !== null, true);
    assert.equal(tc.getState(45).l3FallbackCount, 1);
    for (let i = 0; i < 5; i += 1) {
      time.advance(10);
      bridge.recordTier(45, 3, 5);
    }
    assert.equal(bridge.isPinned(45), true, 'numeric slotId 45 pinned on bridge after 6 L3');
    assert.equal(tc.isPinned(45), true, 'raw TC slotId 45 pinned');

    // registerComponent with explicit numeric handle option does not throw:
    assert.doesNotThrow(() => bridge.attach(43));
  }
});

test('P2-1: onVisibilityChange(id, false) emits onTransition circuit-reset-offscreen (or offscreen) events exactly once', () => {
  const events = [];
  const time = makeClock(0);
  const coord = createUnifiedCircuitCoordinator({
    clock: time.clock,
    onTransition(ev) { events.push(ev); },
  });
  for (let i = 0; i < 6; i += 1) {
    time.advance(10);
    coord.recordL3Fallback('p1', 5);
  }
  assert.equal(coord.isPinned('p1'), true);
  events.length = 0;
  coord.onVisibilityChange('p1', false);
  const resetEvents = events.filter((e) => e.type === 'circuit-reset-offscreen');
  assert.equal(resetEvents.length, 1, 'exactly one circuit-reset-offscreen event emitted on offscreen after pin');
  assert.equal(resetEvents[0].pinned, false);

  events.length = 0;
  coord.onVisibilityChange('p1', false); // already offscreen & unpinned
  const offEvents = events.filter((e) => e.type === 'offscreen' || e.type === 'circuit-reset-offscreen');
  assert.equal(offEvents.length, 1, 'offscreen event emitted once');
});

test('P2-2 & P2-3: non-shared metrics pinned bypass tierCounts.l3 matches TC metrics (10 after 6 L3 + 4 bypass), shared metrics not doubled, and reasonCode 0 (OK) consistency', () => {
  for (const shared of [false, true]) {
    const time = makeClock(0);
    const sharedMetrics = createMetrics();
    const tc = new TierController({ clock: time.clock, metrics: shared ? sharedMetrics : createMetrics() });
    const coord = createUnifiedCircuitCoordinator({
      clock: time.clock,
      tierController: tc,
      metrics: shared ? sharedMetrics : createMetrics(),
    });
    const bridge = coord.createTierControllerBridge(tc);
    const h = { slotId: 12 };

    for (let i = 0; i < 6; i += 1) {
      time.advance(10);
      bridge.recordTier(h, 3, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED);
    }
    // 4 pinned bypass calls via bridge.recordTier (and recordBlocked):
    for (let k = 0; k < 4; k += 1) {
      time.advance(10);
      bridge.recordTier(h, 3, 5);
    }

    assert.equal(tc.metrics.tierCounts.l3, 10, `shared=${shared}: TC tierCounts.l3 = 10`);
    assert.equal(coord.metrics.tierCounts.l3, 10, `shared=${shared}: coord own tierCounts.l3 = 10 (6 L3 + 4 bypass)`);
    assert.equal(coord.metrics.fallbackCounts[FALLBACK_REASON_CODES.CIRCUIT_OPEN], 4);
    assert.equal(coord.metrics.fallbackCounts[FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED], 6);
    assert.equal(coord.fallbackEventsByReason.CIRCUIT_OPEN, 4);
    assert.equal(coord.fallbackEventsByReason.BOX_TOLERANCE_EXCEEDED, 6);

    // routeUpdate bypass also increments own metrics non-shared:
    const ownBefore = coord.metrics.tierCounts.l3;
    coord.routeUpdate('p-route', () => ({ tier: 3 }), () => ({ tier: 3 })); // 1 L3 -> not pinned
    // Pin 'p-route' with 5 more L3:
    for (let i = 0; i < 5; i += 1) coord.recordL3Fallback('p-route', 5);
    const bBefore = coord.metrics.tierCounts.l3;
    coord.routeUpdate('p-route', () => ({ tier: 1 }), () => ({ tier: 3, dom: true }));
    assert.equal(coord.metrics.tierCounts.l3, bBefore + 1, `shared=${shared}: routeUpdate pinned bypass increments metrics.tierCounts.l3 by exactly 1`);
    void ownBefore;
  }

  // routeUpdate bypass without TC handle (pure coordinator) non-shared metrics also increments own tierCounts.l3:
  {
    const time = makeClock(0);
    const coord = createUnifiedCircuitCoordinator({ clock: time.clock, metrics: createMetrics() });
    for (let i = 0; i < 6; i += 1) coord.recordL3Fallback('pr', 5);
    const before = coord.metrics.tierCounts.l3;
    coord.routeUpdate('pr', () => ({ tier: 1 }), () => ({ tier: 3 }));
    assert.equal(coord.metrics.tierCounts.l3, before + 1, 'pure routeUpdate pinned bypass increments own tierCounts.l3');
  }

  // P2-3: reasonCode 0 (OK) passed to recordL3Fallback maps consistently to OTHER in BOTH fallbackEventsByReason and metrics.fallbackCounts, OK stays 0:
  {
    const time = makeClock(0);
    const ownM = createMetrics();
    const coord = createUnifiedCircuitCoordinator({ clock: time.clock, metrics: ownM });
    const r = coord.recordL3Fallback('ok-test', 0);
    assert.equal(r.reasonCode, FALLBACK_REASON_CODES.OTHER, 'OK(0) L3 event maps to OTHER reason code');
    assert.equal(coord.fallbackEventsByReason.OK, 0, 'fallbackEventsByReason.OK does NOT increment');
    assert.equal(coord.fallbackEventsByReason.OTHER, 1, 'fallbackEventsByReason.OTHER increments by 1');
    assert.equal(ownM.fallbackCounts[FALLBACK_REASON_CODES.OK], 0, 'metrics.fallbackCounts[OK] stays 0');
    assert.equal(ownM.fallbackCounts[FALLBACK_REASON_CODES.OTHER], 1, 'metrics.fallbackCounts[OTHER] = 1, consistent with fallbackEventsByReason');
  }
});
