import test from 'node:test';
import assert from 'node:assert/strict';

import { createUnifiedCircuitCoordinator } from '../../src/fallback-policy/circuit/circuit-coordinator.mjs';
import { TierController } from '../../src/runtime/fallback.mjs';
import { createMetrics } from '../../src/runtime/metrics.mjs';
import { createRuntime, fallbackToL3, updateProgressSlot } from '../../src/runtime/slots-update.mjs';
import { createLayoutScheduler } from '../../src/layout-scheduler/scheduler.mjs';

function makeClock(start = 0) {
  let now = start;
  return { clock: () => now, advance(ms) { now += ms; return now; } };
}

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
  const time = makeClock(1000);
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

test('Repro A: literal synchronizeTarget(compB) before mounting unrelated component A never binds hA to compB nor lets compB L3 pin hA', () => {
  for (const variant of ['via-literal-sync', 'via-registerComponent', 'via-m28-register-only']) {
    const { time, tc, bridge, coord, runtime, sched } = makeStack({ bridgeInRuntime: true, withSchedulerOnCoord: true });
    sched.registerInstance(specFor('compB'));

    if (variant === 'via-literal-sync') {
      coord.synchronizeTarget({ tierController: bridge, scheduler: sched, handleOrInstanceId: 'compB' });
    } else if (variant === 'via-registerComponent') {
      coord.registerComponent('compB');
    }

    const hA = runtime.mountInstance('card'); // real slotId = 1
    assert.equal(hA.slotId, 1);
    // hA must NOT be bound into compB's state:
    assert.notEqual(coord._resolveState(hA), coord._resolveState('compB'), `${variant}: hA must not be in compB state`);

    for (let i = 0; i < 6; i += 1) {
      time.advance(10);
      coord.recordL3Fallback('compB', 5);
    }
    assert.equal(coord.isPinned('compB'), true, `${variant}: compB itself pins`);
    assert.equal(tc.isPinned(hA), false, `${variant}: innocent component A handle must NOT be pinned in TC`);
    assert.equal(bridge.isPinned(hA), false, `${variant}: bridge.isPinned(hA) must be false`);
    assert.equal(coord.isPinned(hA), false, `${variant}: coord.isPinned(hA) must be false`);

    const u = updateProgressSlot(runtime, hA, 'bar', 0.7);
    assert.equal(u.tier, 1, `${variant}: A's L1 updateProgressSlot must still succeed`);
    assert.equal(u.blocked, undefined);
    assert.equal(u.changed, true);
  }
});

test('Repro B: full sequence compB literal sync -> mount A -> explicit sync(compA,hA) -> mount B -> explicit sync(compB,hB) -> A 6 L3 -> only A pins on all four sides, 2 components tracked', () => {
  const { time, tc, bridge, coord, runtime, sched, session } = makeStack({ bridgeInRuntime: true });
  sched.registerInstance(specFor('compA'));
  sched.registerInstance(specFor('compB'));

  // Step 1: literal synchronizeTarget('compB') first:
  coord.synchronizeTarget({ tierController: bridge, scheduler: sched, handleOrInstanceId: 'compB' });
  // Step 2: mount A (hA, slotId=1):
  const hA = runtime.mountInstance('card');
  // Step 3: explicit correction pairing hA with compA:
  coord.synchronizeTarget({ tierController: bridge, scheduler: sched, handle: hA, componentId: 'compA' });
  // Step 4: mount B (hB, slotId=2):
  const hB = runtime.mountInstance('card');
  // Step 5: explicit pairing hB with compB:
  coord.synchronizeTarget({ tierController: bridge, scheduler: sched, handle: hB, componentId: 'compB' });

  // After explicit bindings, A and B must be completely separate states with correct handles and scheduler IDs:
  const stA = coord._resolveState('compA');
  const stB = coord._resolveState('compB');
  const stHA = coord._resolveState(hA);
  const stHB = coord._resolveState(hB);
  assert.equal(stA, stHA, 'compA state and hA state are identical');
  assert.equal(stB, stHB, 'compB state and hB state are identical');
  assert.notEqual(stA, stB, 'compA and compB are distinct states');
  assert.equal(stA.handles.has(hA), true);
  assert.equal(stA.handles.has(hB), false, 'hB must NOT be in compA handles');
  assert.equal(stB.handles.has(hB), true);
  assert.equal(stB.handles.has(hA), false, 'hA must NOT be in compB handles');
  assert.equal(coord.getComponentState('compA').componentId, 'compA');
  assert.equal(coord.getComponentState('compB').componentId, 'compB');

  // Step 6: Only A gets 6 real M20 L3 failures:
  for (let i = 1; i <= 6; i += 1) {
    time.advance(10);
    const r = fallbackToL3(runtime, hA, 5);
    assert.equal(r.pinnedL3, i === 6, `A L3 #${i} pinnedL3`);
  }

  assert.equal(coord.isPinned('compA'), true, 'coord.isPinned(compA) true');
  assert.equal(coord.isPinned(hA), true, 'coord.isPinned(hA) true');
  assert.equal(bridge.isPinned(hA), true, 'bridge.isPinned(hA) true');
  assert.equal(tc.isPinned(hA), true, 'tc.isPinned(hA) true');
  assert.equal(sched.getInstance('compA').pinnedL3, true, 'M28 compA record pinnedL3 true');
  assert.equal(sched.getInstance('compB').pinnedL3, false, 'M28 compB record must NOT be pinned');
  assert.equal(coord.isPinned('compB'), false, 'coord compB must NOT be pinned');
  assert.equal(coord.isPinned(hB), false, 'coord hB must NOT be pinned');
  assert.equal(tc.isPinned(hB), false, 'TC hB must NOT be pinned');
  assert.equal(bridge.isPinned(hB), false, 'bridge hB must NOT be pinned');

  assert.equal(coord.shouldAllowDelta('compA'), false, 'shouldAllowDelta compA false');
  assert.equal(coord.shouldAllowDelta(hA), false, 'shouldAllowDelta hA false');
  assert.equal(coord.shouldAllowDelta('compB'), true, 'shouldAllowDelta compB true');
  assert.equal(coord.shouldAllowDelta(hB), true, 'shouldAllowDelta hB true');

  assert.equal(coord._components.size, 2, '_components.size === 2');
  assert.equal(coord.snapshot().trackedComponents, 2, 'trackedComponents === 2');
  assert.equal(coord.l3PinnedComponentsCount, 1, 'l3PinnedComponentsCount === 1');
  assert.deepEqual(coord.snapshot().pinnedInstances, ['compA']);

  // Offscreen of A unpins A only, B stays healthy:
  session.fail = false;
  coord.onVisibilityChange('compA', false);
  assert.equal(coord.isPinned('compA'), false);
  assert.equal(tc.isPinned(hA), false);
  assert.equal(coord.isPinned('compB'), false);
  assert.equal(coord.shouldAllowDelta('compB'), true);
});

test('Explicit handle+componentId correction also splits handles from prior handleless misbinding even if hA had some L3 recorded', () => {
  const { time, tc, coord, bridge, runtime } = makeStack();
  const hA = runtime.mountInstance('card');
  // Do 2 L3 on hA (in its own handle-only state):
  fallbackToL3(runtime, hA, 5);
  time.advance(10);
  fallbackToL3(runtime, hA, 5);

  // Explicitly bind hA -> compA:
  coord.synchronizeTarget({ componentId: 'compA', handle: hA, instanceId: 'compA' });
  assert.equal(coord._resolveState('compA'), coord._resolveState(hA));
  assert.equal(coord._components.size, 1);

  // Now try to bind hB (a NEW different handle) -> compA? That would be two handles for one logical component, allowed only explicitly;
  // Instead verify binding hA -> different logicalId 'compC' splits hA away from compA:
  coord.synchronizeTarget({ componentId: 'compC', handle: hA, instanceId: 'compC' });
  assert.equal(coord._resolveState(hA), coord._resolveState('compC'));
  assert.notEqual(coord._resolveState(hA), coord._resolveState('compA'));
  assert.equal(coord.isPinned('compC'), false);
  assert.equal(coord.isPinned('compA'), false);
  assert.equal(tc.isPinned(hA), false);

  // Even with 2 handles on same state (synthetic), isPinned never clears pin when one handle is pinned in TC:
  for (let i = 0; i < 6; i += 1) {
    time.advance(10);
    fallbackToL3(runtime, hA, 5);
  }
  assert.equal(tc.isPinned(hA), true);
  assert.equal(coord.isPinned('compC'), true);
  assert.equal(coord.isPinned(hA), true);
  assert.equal(coord.shouldAllowDelta('compC'), false);
});

test('R3 Checks #2 & #3: all single-component literal synchronizeTarget orderings (mount-first, sync-first; bridge or raw TC; 3M28+3M20 and 3M20+3M28) converge to 1 state and pin all 5 ends, then offscreen unpins all', () => {
  for (const bridgeInRuntime of [true, false]) {
    for (const passBridge of [true, false]) {
      for (const order of ['mount-first', 'sync-first']) {
        for (const hArgKind of (order === 'mount-first' ? ['string', 'handle'] : ['string'])) {
          for (const seq of ['3M28+3M20', '3M20+3M28']) {
            const { time, tc, bridge, coord, runtime, sched, session } = makeStack({ bridgeInRuntime });
            session.fail = true;
            sched.registerInstance(specFor('card-1'));

            let h;
            if (order === 'mount-first') {
              h = runtime.mountInstance('card');
              coord.synchronizeTarget({
                tierController: passBridge ? bridge : tc,
                scheduler: sched,
                ...(hArgKind === 'handle' ? { handleOrInstanceId: h, componentId: 'card-1', instanceId: 'card-1' } : { handleOrInstanceId: 'card-1', handle: h, componentId: 'card-1', instanceId: 'card-1' }),
              });
            } else {
              coord.synchronizeTarget({ tierController: passBridge ? bridge : tc, scheduler: sched, handleOrInstanceId: 'card-1' });
              h = runtime.mountInstance('card');
              coord.synchronizeTarget({
                tierController: passBridge ? bridge : tc,
                scheduler: sched,
                handle: h,
                componentId: 'card-1',
                instanceId: 'card-1',
              });
            }

            if (seq === '3M28+3M20') {
              for (let i = 0; i < 3; i += 1) {
                time.advance(20);
                sched.markLayout('card-1', [{ op: 'SET_STYLE', nodeId: 101 }]);
                sched.flush('m28');
              }
              for (let i = 0; i < 3; i += 1) {
                time.advance(20);
                fallbackToL3(runtime, h, 5);
              }
            } else {
              for (let i = 0; i < 3; i += 1) {
                time.advance(20);
                fallbackToL3(runtime, h, 5);
              }
              for (let i = 0; i < 3; i += 1) {
                time.advance(20);
                sched.markLayout('card-1', [{ op: 'SET_STYLE', nodeId: 101 }]);
                sched.flush('m28');
              }
            }

            const label = `bridgeInRt=${bridgeInRuntime} passBridge=${passBridge} ${order} hArg=${hArgKind} ${seq}`;
            assert.equal(coord._components.size, 1, `${label}: tracked _components size 1`);
            assert.equal(coord.snapshot().trackedComponents, 1, `${label}: snapshot trackedComponents 1`);
            assert.equal(coord.isPinned('card-1'), true, `${label}: coord by id`);
            assert.equal(coord.isPinned(h), true, `${label}: coord by handle`);
            assert.equal(bridge.isPinned(h), true, `${label}: bridge pinned`);
            assert.equal(tc.isPinned(h), true, `${label}: raw tc pinned`);
            assert.equal(sched.getInstance('card-1').pinnedL3, true, `${label}: M28 pinned`);
            assert.equal(coord.shouldAllowDelta('card-1'), false, `${label}: delta denied`);
            assert.equal(coord.shouldAllowDelta(h), false, `${label}: delta denied by handle`);
            assert.equal(coord.l3PinnedComponentsCount, 1, `${label}: pinnedCount 1`);
            assert.deepEqual(coord.snapshot().pinnedInstances, ['card-1']);

            coord.onVisibilityChange('card-1', false);
            assert.equal(coord.isPinned('card-1'), false, `${label}: offscreen coord id`);
            assert.equal(coord.isPinned(h), false, `${label}: offscreen coord handle`);
            assert.equal(bridge.isPinned(h), false, `${label}: offscreen bridge`);
            assert.equal(tc.isPinned(h), false, `${label}: offscreen tc`);
            assert.equal(sched.getInstance('card-1').pinnedL3, false, `${label}: offscreen M28`);
          }
        }
      }
    }
  }
});

test('R3 Checks #3 preregistration sequences: registerComponent(inst-1, {instanceId:inst-1}) -> mount -> synchronizeTarget -> 6 L3, and hero sequence 1', () => {
  {
    const { time, runtime, coord, bridge, tc } = makeStack();
    coord.registerComponent('inst-1', { instanceId: 'inst-1' });
    const h = runtime.mountInstance('card');
    coord.synchronizeTarget({ componentId: 'inst-1', handle: h, instanceId: 'inst-1' });
    for (let i = 1; i <= 6; i += 1) {
      time.advance(10);
      fallbackToL3(runtime, h, 5);
    }
    assert.equal(coord._components.size, 1);
    assert.equal(coord.l3PinnedComponentsCount, 1);
    assert.deepEqual(coord.snapshot().pinnedInstances, ['inst-1']);
    assert.equal(coord.isPinned('inst-1'), true);
    assert.equal(coord.isPinned(h), true);
    assert.equal(bridge.isPinned(h), true);
    assert.equal(tc.isPinned(h), true);
  }

  {
    const { time, runtime, coord } = makeStack();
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
  }

  // M28-only preregistration with zero L3 on component A before A's own mount stays isolated (Checks #5 variant):
  {
    const { time, runtime, coord, tc, sched } = makeStack({ withSchedulerOnCoord: true });
    sched.registerInstance(specFor('compB'));
    const hA = runtime.mountInstance('card');
    // Do M28 L3 on compB (6 times) -> compB pins in M28 & coord, A remains unpinned:
    for (let i = 0; i < 6; i += 1) {
      time.advance(15);
      sched.markLayout('compB', [{ op: 'SET_STYLE', nodeId: 101 }]);
      sched.flush('m28-only');
    }
    assert.equal(sched.getInstance('compB').pinnedL3, true);
    assert.equal(coord.isPinned('compB'), true);
    assert.equal(tc.isPinned(hA), false, 'A handle still unpinned when compB L3 came from M28');
    assert.equal(coord.isPinned(hA), false);
  }
});
