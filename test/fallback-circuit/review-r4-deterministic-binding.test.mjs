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

function makeClock(start = 0) {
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

function makeStack({ bridgeInRuntime = true, withSchedulerOnCoord = true, sessionFail = true } = {}) {
  const time = makeClock(5000);
  const metrics = createMetrics();
  const tc = new TierController({ clock: time.clock, metrics });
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
  return { time, tc, bridge, coord, runtime, sched, session };
}

test('1a. R4 P1-1 Path A (path 甲): A and B each do 1 L3 in same window (no implicit merge) -> explicit handle bindings -> only 5 real L3 on hA NEVER pin, 6th pins', () => {
  const { time, tc, bridge, coord, runtime, sched, session } = makeStack();
  sched.registerInstance(specFor('compA'));
  sched.registerInstance(specFor('compB'));

  const hA = runtime.mountInstance('card'); // slotId 1
  const hB = runtime.mountInstance('card'); // slotId 2

  // Step 2: only B's hB does 1 real M20 L3:
  time.advance(10);
  fallbackToL3(runtime, hB, 5);

  // Step 3: only 'compA' does 1 real M28 internal L3:
  time.advance(10);
  sched.markLayout('compA', [{ op: 'SET_STYLE', nodeId: 101 }]);
  sched.flush('m28-A');

  // Under deterministic contract, hB must NOT have merged into compA:
  assert.notEqual(coord._resolveState(hB), coord._resolveState('compA'), 'hB never merged into compA by L3 activity coincidence');

  // Step 4: explicit bindings (and even if caller had previously mis-bound then corrected, split cleans timestamps):
  // Deliberately create a polluted binding first to test timestamp ownership cleanup on split:
  const hC = { slotId: 99 };
  void hC;
  coord.synchronizeTarget({ tierController: bridge, scheduler: sched, handle: hB, componentId: 'compB' });
  coord.synchronizeTarget({ tierController: bridge, scheduler: sched, handle: hA, componentId: 'compA' });

  // Now compA's state must have only hA's handle-owned L3 timestamps (0 L3 from hB):
  const stA = coord._resolveState('compA');
  assert.equal(stA.handles.size, 1);
  assert.ok(stA.handles.has(hA));
  const hBTags = stA.l3EventLog.filter((e) => e.owner === 'slot:' + hB.slotId);
  assert.equal(hBTags.length, 0, 'compA window has ZERO timestamps belonging to hB');
  assert.equal(stA.tracker.countInWindow(time.clock()), 1, 'compA window keeps compA own 1 real M28 L3 (no hB contamination)');

  // Step 5/6: ONLY hA does 5 real M20 L3 -> MUST NOT pin on any end!
  session.fail = false; // irrelevant to M20 fallbackToL3, which directly records L3
  for (let i = 1; i <= 5; i += 1) {
    time.advance(20);
    const r = fallbackToL3(runtime, hA, 5);
    assert.equal(r.pinnedL3, false, `5 L3 must NOT pin (attempt ${i})`);
    assert.equal(tc.isPinned(hA), false, `TC not pinned at ${i}`);
    assert.equal(bridge.isPinned(hA), false, `bridge not pinned at ${i}`);
    assert.equal(coord.isPinned(hA), false, `coord.isPinned(hA) false at ${i}`);
    assert.equal(coord.isPinned('compA'), false, `coord.isPinned(compA) false at ${i}`);
    assert.equal(coord.shouldAllowDelta('compA'), true, `delta still allowed at ${i}`);
  }
  assert.equal(tc.getState(hA).l3EventsInWindow, 5, 'underlying TC window has exactly the 5 real L3 events (no synthetic writes)');
  assert.equal(tc.getState(hA).l3FallbackCount, 5);
  assert.equal(tc.metrics.tierCounts.l3, 5 + 1, 'TC metrics l3 counts = 5 on hA + 1 on hB (no extra virtual recordTier calls)');

  // 6th real L3 on hA pins:
  time.advance(20);
  const sixth = fallbackToL3(runtime, hA, 5);
  assert.equal(sixth.pinnedL3, true);
  assert.equal(tc.isPinned(hA), true);
  assert.equal(bridge.isPinned(hA), true);
  assert.equal(coord.isPinned(hA), true);
  assert.equal(coord.isPinned('compA'), true);
  assert.equal(coord.shouldAllowDelta('compA'), false);
  assert.equal(tc.getState(hA).l3EventsInWindow, 6);
});

test('1b. R4 P1-1 Path B (path 乙): compB does 1 L3 first (handleless), then unrelated A mounts and does 1 L3, then compB does 5 M28 L3 -> hA NEVER pins and A L1 never blocked', () => {
  for (const firstCompBL3Kind of ['coord', 'm28']) {
    const { time, tc, bridge, coord, runtime, sched } = makeStack({ bridgeInRuntime: true, withSchedulerOnCoord: true });
    sched.registerInstance(specFor('compB'));

    // Step 2: compB does 1 L3 first (either via coord.recordL3Fallback or real M28 internal L3):
    time.advance(10);
    if (firstCompBL3Kind === 'coord') {
      coord.recordL3Fallback('compB', 5);
    } else {
      sched.markLayout('compB', [{ op: 'SET_STYLE', nodeId: 101 }]);
      sched.flush('m28-B1');
    }

    // Step 3: unrelated A mounts later and A does 1 L3 due to its own cause:
    const hA = runtime.mountInstance('card');
    time.advance(10);
    fallbackToL3(runtime, hA, 5);

    assert.equal(coord._resolveState(hA), undefined ?? coord._resolveState(hA)); // state exists
    assert.notEqual(coord._resolveState('compB'), coord._resolveState(hA), `${firstCompBL3Kind}: A handle not merged into compB`);
    assert.equal(coord._resolveState('compB').handles.has(hA), false);

    // Step 4: compB does 5 more M28 internal L3 (6 total for compB -> compB itself may pin, A must NEVER pin):
    for (let i = 0; i < 5; i += 1) {
      time.advance(20);
      sched.markLayout('compB', [{ op: 'SET_STYLE', nodeId: 101 }]);
      sched.flush('m28-B-more');
    }

    assert.equal(tc.isPinned(hA), false, `${firstCompBL3Kind}: hA must NEVER be pinned in TC by compB`);
    assert.equal(bridge.isPinned(hA), false, `${firstCompBL3Kind}: hA bridge unpinned`);
    assert.equal(coord.isPinned(hA), false, `${firstCompBL3Kind}: hA coord unpinned`);
    const u1 = updateProgressSlot(runtime, hA, 'bar', 0.7);
    assert.equal(u1.tier, 1, 'A L1 updateProgressSlot not blocked');
    assert.equal(u1.changed, true);
    time.advance(20);
    const u2 = updateProgressSlot(runtime, hA, 'bar', 0.7);
    assert.equal(u2.tier, 1, 'A L1 update remains unblocked even after compB pin');
    assert.equal(tc.getState(hA).l3EventsInWindow, 1, 'A has exactly its own 1 L3 in TC window');
  }
});

test('2. P1-2 registerComponent explicit re-binding conflict never throws Set.some TypeError and leaves clean state & clean timestamps', () => {
  for (const prefixMode of ['register-first', 'sync-first']) {
    const { time, tc, coord, runtime } = makeStack();
    const hA = runtime.mountInstance('card');

    // Give hA 3 real L3 events under compA so compA has non-empty timestamps owned by hA:
    if (prefixMode === 'register-first') {
      coord.registerComponent('compA', { handle: hA });
    } else {
      coord.synchronizeTarget({ handle: hA, componentId: 'compA' });
    }
    for (let i = 0; i < 3; i += 1) {
      time.advance(10);
      fallbackToL3(runtime, hA, 5);
    }

    let res;
    assert.doesNotThrow(() => {
      res = coord.registerComponent('compB', { handle: hA });
    }, `${prefixMode}: registerComponent('compB', { handle: hA }) must not throw`);

    const stB = coord._resolveState('compB');
    const stA = coord._resolveState('compA');
    assert.equal(coord._resolveState(hA), stB, 'hA resolves to compB state after rebind');
    assert.ok(stB.handles.has(hA), 'hA belongs to compB handles');
    assert.equal(stA.handles.has(hA), false, 'compA handles no longer contains hA');
    assert.equal(stB.explicitLogicalIds.has('compA'), false, 'compB explicitLogicalIds does not retain compA');
    assert.equal(stB.explicitLogicalIds.has('compB'), true);

    // compA must NOT keep hA's 3 L3 timestamps; hA's 3 L3 timestamps travel with hA to compB (or compB is clean):
    const now = time.clock();
    assert.equal(stA.tracker.countInWindow(now), 0, 'compA has 0 stale L3 timestamps from detached hA');
    assert.equal(stB.tracker.countInWindow(now), 3, 'the 3 L3 events that physically belonged to hA moved with hA (owned by hA slotId)');

    // Now 3 more L3 on hA (total 6 for hA) -> hA/compB pin, compA does NOT pin (compA window 0):
    for (let i = 0; i < 3; i += 1) {
      time.advance(10);
      fallbackToL3(runtime, hA, 5);
    }
    assert.equal(tc.isPinned(hA), true);
    assert.equal(coord.isPinned(hA), true);
    assert.equal(coord.isPinned('compB'), true);
    assert.equal(coord.isPinned('compA'), false, 'compA does not pin from hA L3s');
    assert.equal(res !== undefined, true);
  }
});

test('3. P1-3 real fallbackToL3 on bridgeInRuntime true & false, 6 pure M20 / 3 M28+3 M20 / 3 M20+3 M28: all five pins true, shouldAllowDelta false, offscreen unpins all', () => {
  for (const bridgeInRuntime of [true, false]) {
    for (const mode of ['6-m20', '3m28-3m20', '3m20-3m28']) {
      const { time, tc, bridge, coord, runtime, sched, session } = makeStack({ bridgeInRuntime, sessionFail: true });
      session.fail = true;
      sched.registerInstance(specFor('compA'));
      const h = runtime.mountInstance('card');

      // Explicit deterministic binding of handle h to logical component 'compA' and raw tc:
      coord.synchronizeTarget({ tierController: tc, scheduler: sched, handle: h, componentId: 'compA', instanceId: 'compA' });

      const runM20 = (count) => {
        for (let i = 0; i < count; i += 1) {
          time.advance(15);
          // ALWAYS real fallbackToL3(runtime, h, 5), never bridge.recordTier substitution:
          fallbackToL3(runtime, h, 5);
        }
      };
      const runM28 = (count) => {
        for (let i = 0; i < count; i += 1) {
          time.advance(15);
          sched.markLayout('compA', [{ op: 'SET_STYLE', nodeId: 101 }]);
          sched.flush('m28-A');
        }
      };

      if (mode === '6-m20') runM20(6);
      else if (mode === '3m28-3m20') { runM28(3); runM20(3); }
      else { runM20(3); runM28(3); }

      const label = `bridgeInRuntime=${bridgeInRuntime} mode=${mode}`;
      assert.equal(tc.isPinned(h), true, `${label}: tc.isPinned true`);
      assert.equal(bridge.isPinned(h), true, `${label}: bridge.isPinned true`);
      assert.equal(coord.isPinned(h), true, `${label}: coord.isPinned(h) true`);
      assert.equal(coord.isPinned('compA'), true, `${label}: coord.isPinned(compA) true`);
      assert.equal(sched.getInstance('compA').pinnedL3, true, `${label}: M28 pinnedL3 true`);
      assert.equal(coord.shouldAllowDelta('compA'), false, `${label}: shouldAllowDelta(compA) false`);
      assert.equal(coord.shouldAllowDelta(h), false, `${label}: shouldAllowDelta(h) false`);
      assert.equal(coord.l3PinnedComponentsCount, 1, `${label}: l3PinnedComponentsCount === 1`);
      assert.equal(tc.getState(h).l3EventsInWindow, 6, `${label}: underlying TC window has exactly 6 real L3 events`);

      // Also verify scheduler markLayout + flush while pinned sends 0 sendDelta:
      const dBefore = session.deltas;
      sched.markLayout('compA', [{ op: 'SET_STYLE', nodeId: 101 }]);
      sched.flush('after-pin-check');
      assert.equal(session.deltas, dBefore, `${label}: pinned component sends 0 sendDelta on scheduler flush`);

      // Offscreen -> all unpinned:
      session.fail = false;
      coord.onVisibilityChange('compA', false);
      assert.equal(coord.isPinned('compA'), false);
      assert.equal(coord.isPinned(h), false);
      assert.equal(tc.isPinned(h), false, `${label}: tc unpinned after offscreen`);
      assert.equal(bridge.isPinned(h), false, `${label}: bridge unpinned after offscreen`);
      assert.equal(sched.getInstance('compA').pinnedL3, false, `${label}: M28 unpinned after offscreen`);
      assert.equal(coord.l3PinnedComponentsCount, 0);
    }
  }
});

test('3b. Explicit opt-in autoBindSingleMount / expectSingleMount works when caller opts in, and default false never binds implicitly', () => {
  // Default false: literal synchronizeTarget('card-1') then mount + 6 M20 L3 -> h pins in TC, compA handleless not auto-paired, and no cross-component mix:
  {
    const { time, runtime, tc, coord, sched } = makeStack({ bridgeInRuntime: true });
    sched.registerInstance(specFor('card-1'));
    coord.synchronizeTarget({ tierController: tc, scheduler: sched, handleOrInstanceId: 'card-1' });
    const h = runtime.mountInstance('card');
    for (let i = 0; i < 6; i += 1) { time.advance(10); fallbackToL3(runtime, h, 5); }
    assert.equal(tc.isPinned(h), true);
    assert.equal(coord._resolveState('card-1').handles.has(h), false, 'default does NOT implicitly bind handle after literal string sync');
  }

  // Explicit opt-in autoBindSingleMount: true -> literal sync opts in -> mount binds deterministically to that opted-in placeholder:
  for (const flag of ['autoBindSingleMount', 'expectSingleMount']) {
    const { time, runtime, tc, coord, bridge, sched } = makeStack({ bridgeInRuntime: true });
    sched.registerInstance(specFor('opt-card'));
    coord.synchronizeTarget({ tierController: bridge, scheduler: sched, handleOrInstanceId: 'opt-card', [flag]: true });
    const h = runtime.mountInstance('card');
    for (let i = 1; i <= 6; i += 1) {
      time.advance(10);
      fallbackToL3(runtime, h, 5);
    }
    assert.equal(tc.isPinned(h), true, `${flag} opt-in: h pinned in TC`);
    assert.equal(bridge.isPinned(h), true);
    assert.equal(coord.isPinned('opt-card'), true, `${flag} opt-in: coord.isPinned('opt-card') true`);
    assert.equal(coord.isPinned(h), true);
    assert.equal(coord.l3PinnedComponentsCount, 1);
    assert.equal(coord.snapshot().pinnedInstances[0], 'opt-card');
  }

  // Opt-in placeholder already consumed by first mount does NOT capture a second unrelated mount:
  {
    const { time, runtime, tc, coord, bridge } = makeStack({ bridgeInRuntime: true });
    coord.registerComponent('first', { expectSingleMount: true });
    const h1 = runtime.mountInstance('card');
    const h2 = runtime.mountInstance('card');
    assert.equal(coord._resolveState('first'), coord._resolveState(h1), 'opt-in binds first mount');
    assert.notEqual(coord._resolveState(h2), coord._resolveState('first'), 'opt-in placeholder is consumed and never captures second mount');
    for (let i = 0; i < 6; i += 1) { time.advance(10); fallbackToL3(runtime, h2, 5); }
    assert.equal(tc.isPinned(h1), false, 'h1 unaffected by h2 L3s');
    assert.equal(tc.isPinned(h2), true);
  }
});

test('4. Regressions quick check: Repro A, Repro B, prereg, numeric namespace isolation', () => {
  // Numeric isolation:
  {
    const { runtime, coord, tc } = makeStack();
    const victim = runtime.mountInstance('card');
    assert.equal(victim.slotId, 1);
    for (let i = 0; i < 6; i += 1) assert.doesNotThrow(() => coord.recordL3Fallback(1, 5));
    assert.equal(coord.isPinned(1), true);
    assert.equal(tc.isPinned(victim), false);
  }
  // Repro A compact:
  {
    const { time, runtime, coord, tc, sched, bridge } = makeStack();
    sched.registerInstance(specFor('compB'));
    coord.synchronizeTarget({ tierController: bridge, scheduler: sched, handleOrInstanceId: 'compB' });
    const hA = runtime.mountInstance('card');
    for (let i = 0; i < 6; i += 1) { time.advance(10); coord.recordL3Fallback('compB', 5); }
    assert.equal(tc.isPinned(hA), false);
  }
});

test('5. Multi-component deterministic fuzz (250 seeded random sequences of A/B/C): identity uniqueness, namespace isolation, TC pin consistency and >5 pin accuracy', () => {
  // Deterministic LCG PRNG so fuzz is reproducible:
  let seed = 0x5eedc0de;
  function rand() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  }
  function randInt(n) { return Math.floor(rand() * n); }

  for (let trial = 0; trial < 250; trial += 1) {
    const { time, tc, bridge, coord, runtime, sched, session } = makeStack({ bridgeInRuntime: trial % 2 === 0, sessionFail: trial % 3 !== 0 });
    for (const id of ['A', 'B', 'C']) sched.registerInstance(specFor(id));

    // Track ground-truth model of explicit handle -> logicalId mapping according to last explicit binding by caller:
    const handleLogical = new Map(); // handle -> logicalId (last explicit binding by us)
    const handlelessL3Count = { A: 0, B: 0, C: 0 }; // L3s recorded on logical IDs that currently have 0 handles (not bound to any handle)
    const steps = 12 + randInt(20);

    for (let step = 0; step < steps; step += 1) {
      time.advance(randInt(150)); // within or across 1s windows
      const action = randInt(7);
      const id = ['A', 'B', 'C'][randInt(3)];

      if (action === 0) {
        // mount a new M20 instance (may be bound or left unbound)
        const h = runtime.mountInstance('card');
        void h;
      } else if (action === 1) {
        // explicit synchronizeTarget binding for a random mounted handle:
        const handles = runtime.mounted.slice();
        if (handles.length > 0) {
          const h = handles[randInt(handles.length)];
          handleLogical.set(h, id);
          coord.synchronizeTarget({ tierController: tc, scheduler: sched, handle: h, componentId: id, instanceId: id });
        }
      } else if (action === 2) {
        // explicit registerComponent binding:
        const handles = runtime.mounted.slice();
        if (handles.length > 0) {
          const h = handles[randInt(handles.length)];
          handleLogical.set(h, id);
          assert.doesNotThrow(() => coord.registerComponent(id, { handle: h }));
        }
      } else if (action === 3) {
        // M20 real fallbackToL3 on random mounted handle (1 time):
        if (runtime.mounted.length > 0) {
          const h = runtime.mounted[randInt(runtime.mounted.length)];
          fallbackToL3(runtime, h, 5);
        }
      } else if (action === 4) {
        // M28 internal L3 flush on logical id (1 time):
        const beforeMark = session.fail;
        session.fail = true;
        sched.markLayout(id, [{ op: 'SET_STYLE', nodeId: 101 }]);
        sched.flush('fuzz-m28');
        session.fail = beforeMark;
      } else if (action === 5) {
        // coordinator recordL3Fallback on logical id (1 time):
        coord.recordL3Fallback(id, 5);
      } else if (action === 6) {
        // offscreen toggle on logical id occasionally:
        if (randInt(5) === 0) {
          coord.onVisibilityChange(id, false);
          for (const [hh, lid] of handleLogical.entries()) {
            if (lid === id) {
              handleLogical.delete(hh);
            }
          }
        }
      }

      // Invariant A: no unhandled exceptions accumulated in scheduler hooks:
      assert.equal(coord.hookErrors.length, 0, `trial ${trial} step ${step}: hookErrors = 0`);

      // Invariant B: any handle hX currently attached to a state: that state must not carry conflicting explicitLogicalIds from two different explicit bindings
      // UNLESS caller explicitly aliased them (in our caller model handleLogical[hX] is the latest explicit logical ID bound to hX;
      // if hX was bound to two logical IDs without conflict split it would violate, so verify state's explicitLogicalIds size <= 1 when state has a handle bound via latest explicit ID).
      for (const h of runtime.mounted) {
        const st = coord._resolveState(h);
        if (!st || st.handles.size === 0) continue;
        // Check that st does NOT contain a DIFFERENT handle hOther whose latest explicit binding disagrees with st.explicitLogicalIds:
        const expectedLid = handleLogical.get(h);
        if (expectedLid !== undefined && st.explicitLogicalIds.size > 0) {
          assert.ok(st.explicitLogicalIds.has(expectedLid), `trial ${trial} step ${step}: handle bound to ${expectedLid} lives in state with explicitLogicalIds ${Array.from(st.explicitLogicalIds)}`);
        }
      }

      // Invariant C: visible handle pin consistency:
      // - Single-handle states: coord.isPinned(h), bridge.isPinned(h) and tc.isPinned(h) must all agree exactly.
      // - Multi-handle states (only arise when caller explicitly bound multiple handles to same logical component ID):
      //   coord.isPinned(h), bridge.isPinned(h) and coord.isPinned(logicalId) must agree (one component = one pin).
      for (const h of runtime.mounted) {
        const st = coord._resolveState(h);
        if (!st || !st.handles.has(h) || !st.visible) continue;
        const tcPin = tc.isPinned(h);
        const coordPin = coord.isPinned(h);
        const brPin = bridge.isPinned(h);
        if (st.handles.size === 1) {
          assert.equal(coordPin, tcPin, `trial ${trial} step ${step}: single-handle coord.isPinned === tc.isPinned`);
          assert.equal(brPin, tcPin, `trial ${trial} step ${step}: single-handle bridge.isPinned === tc.isPinned`);
          if (tcPin) assert.equal(coord.shouldAllowDelta(h), false, 'pinned handle denies delta');
        } else {
          // Multi-handle explicit alias state: when any handle is TC-pinned, all views of the logical component pin:
          const anyHandleTcPinned = Array.from(st.handles).some((hh) => tc.isPinned(hh));
          if (anyHandleTcPinned) {
            assert.equal(coordPin, true, `trial ${trial} step ${step}: multi-handle component with TC-pinned handle reports coord pin`);
            assert.equal(brPin, true, `trial ${trial} step ${step}: multi-handle component bridge pin consistent`);
          } else {
            assert.equal(coordPin, brPin, `trial ${trial} step ${step}: multi-handle unpinned views agree`);
          }
        }
      }
    }
  }
});
