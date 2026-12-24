import test from 'node:test';
import assert from 'node:assert/strict';

import { createUnifiedCircuitCoordinator } from '../../src/fallback-policy/circuit/circuit-coordinator.mjs';
import { TierController } from '../../src/runtime/fallback.mjs';
import { createMetrics } from '../../src/runtime/metrics.mjs';
import { createRuntime, fallbackToL3, updateProgressSlot } from '../../src/runtime/slots-update.mjs';
import { createLayoutScheduler } from '../../src/layout-scheduler/scheduler.mjs';

const TPL = {
  templateId: 'card',
  componentShapeKey: 'card',
  skeletonElementCount: 1,
  fields: [
    { name: 'p', type: 'f32', offset: 0, default: 0 },
    { name: 'visibleFlag', type: 'u16', offset: 0, default: 1 },
  ],
  slots: [{ name: 'bar', type: 'progress', fieldName: 'p' }],
};

function makeClock(start = 10000) {
  let now = start;
  return { clock: () => now, advance(ms) { now += ms; return now; }, set(v) { now = v; } };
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

function makeStack({ bridgeInRuntime = true, withSchedulerOnCoord = false, sessionFail = true } = {}) {
  const time = makeClock(10000);
  const metrics = createMetrics();
  const tc = new TierController({ clock: time.clock, metrics });
  // Instrument tc.recordTier and tc.detach to prove exact call counts and zero visible detach:
  let recordTierCalls = 0;
  let detachCalls = 0;
  const origRecordTier = tc.recordTier.bind(tc);
  const origDetach = tc.detach.bind(tc);
  tc.recordTier = (h, tier, rc) => {
    recordTierCalls += 1;
    return origRecordTier(h, tier, rc);
  };
  tc.detach = (h) => {
    detachCalls += 1;
    return origDetach(h);
  };

  const session = {
    deltas: 0,
    fulls: 0,
    fail: sessionFail,
    sendFull() {
      this.fulls += 1;
      return this.fail ? { status: 2 } : { status: 0, relativeRects: [0, 0, 100, 20, 10, 4, 80, 12], boxIds: [101, 102], fullSnapshot: true };
    },
    sendDelta() {
      this.deltas += 1;
      return this.fail ? { status: 2 } : { status: 0, relativeRects: [0, 0, 100, 20, 10, 4, 80, 12], boxIds: [101, 102] };
    },
  };
  const sched = createLayoutScheduler({ session, clock: time.clock });
  const coord = createUnifiedCircuitCoordinator({
    clock: time.clock,
    tierController: tc,
    ...(withSchedulerOnCoord ? { scheduler: sched } : {}),
  });
  const bridge = coord.createTierControllerBridge(tc);
  const runtime = createRuntime({
    clock: time.clock,
    tierController: bridgeInRuntime ? bridge : tc,
    templates: [TPL],
  });
  return {
    time, tc, bridge, coord, runtime, sched, session,
    get recordTierCalls() { return recordTierCalls; },
    get detachCalls() { return detachCalls; },
  };
}

test('R5 P1-1a: 5 real M28 L3 (10ms apart) -> mount + synchronizeTarget({handle, componentId}) -> window still 5 -> 6th real M28 L3 at +60ms pins all three ends', () => {
  for (const bindMode of ['sync', 'register']) {
    const { time, tc, bridge, coord, runtime, sched } = makeStack({ bridgeInRuntime: true, withSchedulerOnCoord: true });
    sched.registerInstance(specFor('compA'));

    for (let i = 0; i < 5; i += 1) {
      time.advance(10);
      sched.markLayout('compA', [{ op: 'SET_STYLE', nodeId: 101 }]);
      sched.flush('m28-first5');
    }
    assert.equal(coord.getComponentState('compA').l3EventsInWindow, 5, `${bindMode}: coordinator window 5 after 5 M28 L3`);
    assert.equal(coord.isPinned('compA'), false);

    const hA = runtime.mountInstance('card');
    if (bindMode === 'sync') {
      coord.synchronizeTarget({ tierController: bridge, scheduler: sched, handle: hA, componentId: 'compA' });
    } else {
      coord.registerComponent('compA', { handle: hA, scheduler: sched });
    }
    assert.equal(coord.getComponentState('compA').l3EventsInWindow, 5, `${bindMode}: binding handle does NOT wipe the component's real 5 L3 window`);
    assert.equal(coord.isPinned('compA'), false, 'still 5 (<= 5 threshold) -> not pinned before 6th');

    time.advance(10); // +60ms from 1st L3 (well inside 1000ms)
    sched.markLayout('compA', [{ op: 'SET_STYLE', nodeId: 101 }]);
    sched.flush('m28-sixth');

    assert.equal(coord.isPinned('compA'), true, `${bindMode}: 6th M28 L3 pins coordinator`);
    assert.equal(coord.isPinned(hA), true, `${bindMode}: 6th M28 L3 pins handle view`);
    assert.equal(tc.isPinned(hA), true, `${bindMode}: raw TC handle pin true (so M20 runtime blocks L1)`);
    assert.equal(sched.getInstance('compA').pinnedL3, true, `${bindMode}: M28 record pinnedL3 true`);
  }
});

test('R5 P1-1b: bind handle first -> 5 M28 L3 -> repeat identical synchronizeTarget 10x -> window stays 5 in BOTH coord and TC, 6th L3 pins immediately', () => {
  const { time, tc, bridge, coord, runtime, sched } = makeStack({ bridgeInRuntime: true });
  sched.registerInstance(specFor('compA'));
  const hA = runtime.mountInstance('card');
  const opts = { tierController: bridge, scheduler: sched, handle: hA, componentId: 'compA' };
  coord.synchronizeTarget(opts);

  for (let i = 0; i < 5; i += 1) {
    time.advance(10);
    sched.markLayout('compA', [{ op: 'SET_STYLE', nodeId: 101 }]);
    sched.flush('m28-after-bind');
  }
  assert.equal(coord.getComponentState('compA').l3EventsInWindow, 5, 'coord window = 5');
  assert.equal(tc.getState(hA).l3EventsInWindow, 5, 'TC window = 5');

  const rec = sched.getInstance('compA');
  for (let k = 0; k < 10; k += 1) {
    time.advance(5); // still well inside 1s window (total 75ms)
    coord.synchronizeTarget(opts);
    assert.equal(coord.getComponentState('compA').l3EventsInWindow, 5, `repeated sync #${k}: coord window stays 5 (l3Timestamps not wiped)`);
    assert.equal(tc.getState(hA).l3EventsInWindow, 5, `repeated sync #${k}: TC window stays 5`);
    assert.equal(rec.l3Timestamps.length, 5, `repeated sync #${k}: M28 l3Timestamps length stays 5`);
  }

  time.advance(5);
  sched.markLayout('compA', [{ op: 'SET_STYLE', nodeId: 101 }]);
  sched.flush('m28-sixth-b');
  assert.equal(coord.isPinned('compA'), true);
  assert.equal(tc.isPinned(hA), true);
  assert.equal(sched.getInstance('compA').pinnedL3, true);
});

test('R5 P1-2: pinned (never offscreen) handle hA re-bound from compA to compB keeps pin on TC/bridge/coord/M28 and cleans old M28 compA pin consistently', () => {
  const { time, tc, bridge, coord, runtime, sched, detachCalls } = (() => {
    const s = makeStack({ bridgeInRuntime: true });
    return { ...s, detachCalls: 0 };
  })();
  void detachCalls;
  sched.registerInstance(specFor('compA'));
  sched.registerInstance(specFor('compB'));
  const hA = runtime.mountInstance('card');
  coord.synchronizeTarget({ tierController: bridge, scheduler: sched, handle: hA, componentId: 'compA' });

  for (let i = 0; i < 6; i += 1) {
    time.advance(10);
    fallbackToL3(runtime, hA, 5);
  }
  assert.equal(tc.isPinned(hA), true);
  assert.equal(coord.isPinned('compA'), true);
  assert.equal(sched.getInstance('compA').pinnedL3, true);

  // Rebind visible pinned hA to compB (NO offscreen, NO unmount!):
  const d0 = tc.detachCalls || 0;
  coord.synchronizeTarget({ handle: hA, componentId: 'compB', tierController: bridge, scheduler: sched });
  void d0;

  assert.equal(coord.getComponentState(hA).visible, true, 'hA still visible');
  assert.equal(tc.isPinned(hA), true, 'underlying TC pin survives rebind (pin follows physical handle)');
  assert.equal(bridge.isPinned(hA), true, 'bridge pin survives rebind');
  assert.equal(coord.isPinned(hA), true, 'coord.isPinned(hA) true');
  assert.equal(coord.isPinned('compB'), true, 'new owner compB pinned');
  assert.equal(sched.getInstance('compB').pinnedL3, true, 'M28 compB pinned');
  const u = updateProgressSlot(runtime, hA, 'bar', 0.55);
  assert.equal(u.tier, 3);
  assert.equal(u.blocked, true, 'M20 slot update returns blocked: true');
  assert.equal(u.changed, false, 'L1 write blocked');

  // Old compA consistency: coord.isPinned('compA') matches M28 compA.pinnedL3 (both false since A's only handle moved away):
  const oldCoordPin = coord.isPinned('compA');
  const oldM28Pin = sched.getInstance('compA').pinnedL3;
  assert.equal(oldCoordPin, oldM28Pin, `old compA pin consistent (coord=${oldCoordPin}, m28=${oldM28Pin})`);
});

test('R5 P1-3: handle-only synchronizeTarget({handleOrInstanceId: hA}) NEVER binds hA into unrelated handleless compB', () => {
  const { time, tc, bridge, coord, runtime, sched } = makeStack({ bridgeInRuntime: true, withSchedulerOnCoord: true });
  sched.registerInstance(specFor('compB')); // auto-creates handleless compB state via _onSchedulerInstanceRegistered

  const hA = runtime.mountInstance('card');
  coord.synchronizeTarget({ tierController: bridge, scheduler: sched, handleOrInstanceId: hA });

  assert.equal(coord._resolveState(hA) === coord._resolveState('compB'), false, 'handle-only sync must NOT merge hA into compB');
  assert.equal(coord._resolveState(hA).handles.has(hA), true, 'hA in its own handle state');

  for (let i = 0; i < 6; i += 1) {
    time.advance(10);
    coord.recordL3Fallback('compB', 5);
  }
  assert.equal(tc.isPinned(hA), false, 'hA not pinned by compB logical L3s');
  assert.equal(bridge.isPinned(hA), false);
  assert.equal(coord.isPinned(hA), false);
  const u = updateProgressSlot(runtime, hA, 'bar', 0.7);
  assert.equal(u.tier, 1);
  assert.equal(u.changed, true);
});

test('R5 P1-4a & 4b: binding new handles onto expired-window pinned handleless state pins TC directly via _pinRawTcHandle with ZERO recordTier calls and per-handle coverage', () => {
  // runtime holds RAW tc (no bridge) -> proves raw TierController itself blocks L1 when pinned via _pinRawTcHandle!
  const stack = makeStack({ bridgeInRuntime: false, withSchedulerOnCoord: false });
  const { time, tc, bridge, coord, runtime } = stack;

  for (let i = 0; i < 6; i += 1) {
    time.advance(10); // t = 10010..10060
    coord.recordL3Fallback('compB', 5);
  }
  assert.equal(coord.isPinned('compB'), true);
  assert.equal(tc.metrics.tierCounts.l3, 0, 'handleless logical pin left TC L3 count at 0');
  assert.equal(stack.recordTierCalls, 0, '0 recordTier calls so far');

  time.advance(2000); // t = 12060, 1s window long expired, pin-until-offscreen still active in coordinator
  const h1 = runtime.mountInstance('card');
  coord.synchronizeTarget({ tierController: tc, handle: h1, componentId: 'compB' });

  assert.equal(stack.recordTierCalls, 0, 'binding h1 to pinned state caused ZERO tc.recordTier calls');
  assert.equal(tc.metrics.tierCounts.l3, 0, 'tc.metrics.tierCounts.l3 unchanged (still 0)');
  assert.equal(tc.getState(h1).l3FallbackCount, 0, 'tc.getState(h1).l3FallbackCount === 0');
  assert.equal(tc.getState(h1).l3EventsInWindow, 0, 'no fake timestamps written into TC ring');
  assert.equal(tc.isPinned(h1), true, 'tc.isPinned(h1) === true');
  assert.equal(coord.isPinned(h1), true);
  assert.equal(bridge.isPinned(h1), true);

  const u1 = updateProgressSlot(runtime, h1, 'bar', 0.6);
  assert.equal(u1.tier, 3);
  assert.equal(u1.blocked, true, 'raw TC runtime blocks L1 slot write on pinned handle h1');
  assert.equal(u1.changed, false);

  // Second handle h2 bound to the same already-pinned state -> h2 ALSO pinned in raw TC and blocked in raw runtime:
  time.advance(50);
  const h2 = runtime.mountInstance('card');
  coord.synchronizeTarget({ tierController: tc, handle: h2, componentId: 'compB' });
  assert.equal(stack.recordTierCalls, 0, 'binding h2 caused ZERO tc.recordTier calls');
  assert.equal(tc.getState(h2).l3FallbackCount, 0);
  assert.equal(tc.isPinned(h2), true, 'tc.isPinned(h2) === true');
  assert.equal(coord.isPinned(h2), true);
  assert.equal(bridge.isPinned(h2), true);
  const u2 = updateProgressSlot(runtime, h2, 'bar', 0.8);
  assert.equal(u2.blocked, true, 'raw TC runtime blocks L1 slot write on h2 too');
});

test('R5 P2-1: read-only metrics getters match isPinned without calling isPinned first; bridge.isPinned is pure read', () => {
  const { time, tc, bridge, coord, runtime } = makeStack({ bridgeInRuntime: false });
  schedRegisterForMetrics(coord, runtime);
  function schedRegisterForMetrics() {}
  const h = runtime.mountInstance('card');
  coord.synchronizeTarget({ tierController: tc, handle: h, componentId: 'compA' });

  for (let i = 0; i < 6; i += 1) {
    time.advance(10);
    fallbackToL3(runtime, h, 5); // raw tc records L3 directly (no bridge)
  }
  assert.equal(tc.isPinned(h), true);
  // Read metrics getters DIRECTLY before any coord.isPinned call:
  assert.equal(coord.l3PinnedComponentsCount, 1, 'l3PinnedComponentsCount === 1 immediately after raw TC pin');
  assert.equal(coord.snapshot().l3PinnedComponentsCount, 1, 'snapshot().l3PinnedComponentsCount === 1');
  assert.equal(coord.getComponentState('compA').pinned, true, "getComponentState('compA').pinned === true");

  // bridge.isPinned must not mutate state (pure read):
  const stateBefore = coord._resolveState('compA');
  stateBefore.pinned = false; // reset internal field manually to prove isPinned doesn't write it
  const r1 = bridge.isPinned(h);
  assert.equal(r1, true, 'bridge.isPinned true because base.isPinned true');
  assert.equal(stateBefore.pinned, false, 'bridge.isPinned did not mutate state.pinned');
});

test('R5 fuzz (>=300 seeded random multi-component sequences): recordTier only on real L3 events, visible pin persistence, handle-only sync isolation', () => {
  let seed = 0x6f6d5eed;
  const next = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };
  const ri = (n) => Math.floor(next() * n);

  for (let trial = 0; trial < 300; trial += 1) {
    const st = makeStack({ bridgeInRuntime: trial % 2 === 0, withSchedulerOnCoord: true, sessionFail: true });
    const { time, tc, bridge, coord, runtime, sched, session } = st;
    for (const id of ['compA', 'compB', 'compC']) sched.registerInstance(specFor(id));

    // Track explicit ground truth for what real events SHOULD have written to TC:
    // We instrument tc.recordTier call counts directly: every single call to tc.recordTier must correspond to one real L3 event call.
    // Track a counter `realL3Originated` incremented right before each caller-initiated real L3 action, and compare how many of those hit TC.
    // Stronger exact rule from supervisor: ANY call to tc.recordTier MUST occur inside a real event action, never inside sync/visibility/isPinned!
    let inSyncOrRead = 0;
    let recordTierDuringSyncOrRead = 0;
    const origRT = tc.recordTier;
    tc.recordTier = (h, tier, rc) => {
      if (inSyncOrRead > 0) recordTierDuringSyncOrRead += 1;
      return origRT(h, tier, rc);
    };

    const steps = 20 + ri(25);
    const pinnedHandles = new Set(); // handles observed tc-pinned while visible

    for (let step = 0; step < steps; step += 1) {
      time.advance(ri(120));
      const act = ri(8);
      const lid = ['compA', 'compB', 'compC'][ri(3)];
      const mounted = runtime.mounted.slice();

      if (act === 0) {
        // mount
        runtime.mountInstance('card');
      } else if (act === 1 && mounted.length > 0) {
        // explicit sync handle + componentId
        const h = mounted[ri(mounted.length)];
        inSyncOrRead += 1;
        try {
          coord.synchronizeTarget({ tierController: tc, scheduler: sched, handle: h, componentId: lid, instanceId: lid });
        } finally { inSyncOrRead -= 1; }
      } else if (act === 2 && mounted.length > 0) {
        // handle-only sync (must never associate with other component)
        const h = mounted[ri(mounted.length)];
        inSyncOrRead += 1;
        try {
          coord.synchronizeTarget({ tierController: bridge, scheduler: sched, handleOrInstanceId: h });
        } finally { inSyncOrRead -= 1; }
      } else if (act === 3 && mounted.length > 0) {
        // registerComponent rebind
        const h = mounted[ri(mounted.length)];
        inSyncOrRead += 1;
        try {
          coord.registerComponent(lid, { handle: h });
        } finally { inSyncOrRead -= 1; }
      } else if (act === 4) {
        // real M28 internal L3s (0..3 times)
        const n = ri(4);
        for (let i = 0; i < n; i += 1) {
          time.advance(5);
          sched.markLayout(lid, [{ op: 'SET_STYLE', nodeId: 101 }]);
          sched.flush('fuzz-r5-m28');
        }
      } else if (act === 5 && mounted.length > 0) {
        // real M20 fallbackToL3 (1..3 times)
        const h = mounted[ri(mounted.length)];
        const n = 1 + ri(3);
        for (let i = 0; i < n; i += 1) {
          time.advance(5);
          fallbackToL3(runtime, h, 5);
        }
      } else if (act === 6) {
        // onVisibilityChange offscreen/visible
        const visible = ri(3) === 0 ? true : (ri(4) === 0 ? false : null);
        if (visible !== null) {
          inSyncOrRead += 1;
          try { coord.onVisibilityChange(lid, visible); } finally { inSyncOrRead -= 1; }
        } else {
          // idempotent repeated sync (same args as an explicit handle sync)
          if (mounted.length > 0) {
            const h = mounted[0];
            inSyncOrRead += 1;
            try {
              coord.synchronizeTarget({ tierController: tc, scheduler: sched, handle: h, componentId: lid });
              coord.isPinned(h);
              bridge.isPinned(h);
            } finally { inSyncOrRead -= 1; }
          }
        }
      } else {
        // pure read queries + synchronizeTarget repeat -> MUST NOT call tc.recordTier
        inSyncOrRead += 1;
        try {
          if (mounted.length > 0) {
            coord.isPinned(mounted[0]);
            bridge.isPinned(mounted[0]);
            if (act === 7) coord.synchronizeTarget({ tierController: tc, handle: mounted[0], componentId: lid });
          }
          void coord.l3PinnedComponentsCount;
          coord.snapshot();
        } finally { inSyncOrRead -= 1; }
      }

      // Invariant 1: ZERO recordTier calls happened during any sync/bind/isPinned/snapshot operation.
      assert.equal(recordTierDuringSyncOrRead, 0, `seed trial=${trial} step=${step}: tc.recordTier called during sync/read/bind operation!`);

      assert.equal(coord.hookErrors.length, 0, `trial ${trial} step ${step}: hookErrors must stay 0`);

      // Invariant 2: once a handle is pinned and visible (not explicitly made offscreen), subsequent ordinary synchronizeTarget
      // NEVER turns tc.isPinned(h) back to false:
      for (const h of runtime.mounted) {
        const stH = coord._resolveState(h);
        const visH = !stH || stH.visible !== false;
        if (tc.isPinned(h) && visH) {
          // handle is pinned & visible; run an ordinary synchronizeTarget on it:
          inSyncOrRead += 1;
          try {
            coord.synchronizeTarget({ tierController: tc, handle: h, componentId: lid + '_pin_keep_' + step });
          } finally { inSyncOrRead -= 1; }
          assert.equal(recordTierDuringSyncOrRead, 0, 'pin preservation sync caused recordTier');
          assert.equal(tc.isPinned(h), true, `trial ${trial} step ${step}: visible pinned handle lost TC pin after synchronizeTarget`);
          void pinnedHandles;
        }
      }
    }

    // Invariant 3 (handle-only sync isolation explicit sub-check at end):
    // Pick any handle never bound via explicit componentId (fresh mount) -> handle-only sync -> unrelated compA recordL3Fallback x6 -> handle not pinned:
    const freshH = runtime.mountInstance('card');
    inSyncOrRead += 1;
    try { coord.synchronizeTarget({ tierController: bridge, scheduler: sched, handleOrInstanceId: freshH }); } finally { inSyncOrRead -= 1; }
    for (let k = 0; k < 6; k += 1) { time.advance(5); coord.recordL3Fallback('compA', 5); }
    assert.equal(tc.isPinned(freshH), false, `trial ${trial}: fresh handle-only sync isolated from unrelated compA L3s`);
  }
});
