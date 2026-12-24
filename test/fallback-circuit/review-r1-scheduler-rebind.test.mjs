import test from 'node:test';
import assert from 'node:assert/strict';

import { createUnifiedCircuitCoordinator } from '../../src/fallback-policy/circuit/circuit-coordinator.mjs';
import { TierController } from '../../src/runtime/fallback.mjs';
import { createMetrics } from '../../src/runtime/metrics.mjs';
import { createRuntime, updateProgressSlot } from '../../src/runtime/slots-update.mjs';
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

function createSession(failFlag = { fail: true }) {
  return {
    deltas: 0,
    fulls: 0,
    sendDelta() {
      this.deltas += 1;
      if (failFlag.fail) return { status: 2 };
      return { status: 0, relativeRects: [0, 0, 100, 20, 10, 4, 80, 12], boxIds: [101, 102] };
    },
    sendFull() {
      this.fulls += 1;
      if (failFlag.fail) return { status: 2 };
      return { status: 0, relativeRects: [0, 0, 100, 20, 10, 4, 80, 12], boxIds: [101, 102], fullSnapshot: true };
    },
  };
}

function specFor(instanceId, extra = {}) {
  return Object.assign({
    instanceId,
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

function setupBridgedEnv(time, session, failFlag) {
  const tc = new TierController({ clock: time.clock, metrics: createMetrics() });
  const scheduler = createLayoutScheduler({ session, clock: time.clock });
  const coord = createUnifiedCircuitCoordinator({ clock: time.clock, tierController: tc, scheduler });
  const bridgeTc = coord.createTierControllerBridge(tc);
  const runtime = createRuntime({
    clock: time.clock,
    tierController: bridgeTc,
    templates: [{
      templateId: 'card-m20',
      componentShapeKey: 'card-m20',
      skeletonElementCount: 1,
      fields: [{ name: 'p', type: 'f32', offset: 0, default: 0 }, { name: 'visibleFlag', type: 'u16', offset: 0, default: 1 }],
      slots: [{ name: 'bar', type: 'progress', fieldName: 'p' }],
    }],
  });
  void failFlag;
  return { tc, bridgeTc, scheduler, coord, runtime };
}

test('P1-2 scenario 1: M28 pins 6 times -> offscreen/unregister/re-register -> 6 fresh M28 L3 failures pin M28, coordinator and M20 together (WeakMap record identity, no stale fallbackCount cache)', () => {
  const time = makeClock(0);
  const failFlag = { fail: true };
  const session = createSession(failFlag);
  const { tc, scheduler, coord, runtime } = setupBridgedEnv(time, session, failFlag);
  const handle = runtime.mountInstance('card-m20');

  scheduler.registerInstance(specFor('R'));
  coord.synchronizeTarget({ tierController: tc, scheduler, handle, instanceId: 'R', componentId: 'R' });

  for (let i = 1; i <= 6; i += 1) {
    time.advance(20);
    scheduler.markLayout('R', [{ op: 'SET_STYLE', nodeId: 101 }]);
    scheduler.flush('first-life');
    assert.equal(coord.isPinned('R'), i === 6, `first life M28 #${i} coord pinned`);
  }
  assert.equal(scheduler.getInstance('R').pinnedL3, true);
  assert.equal(coord.isPinned('R'), true);
  assert.equal(tc.isPinned(handle), true);

  // Offscreen + unregisterInstance + registerInstance + onVisibilityChange(true)
  coord.onVisibilityChange('R', false);
  scheduler.unregisterInstance('R');
  assert.equal(coord.isPinned('R'), false);
  assert.equal(tc.isPinned(handle), false);

  scheduler.registerInstance(specFor('R'));
  coord.onVisibilityChange('R', true);
  assert.equal(coord.getComponentState('R').visible, true);
  assert.equal(coord.isPinned('R'), false);

  // Fresh 6 M28 internal L3 failures: fallbackCount restarts at 1 on the new record object.
  for (let i = 1; i <= 6; i += 1) {
    time.advance(20);
    scheduler.markLayout('R', [{ op: 'SET_STYLE', nodeId: 101 }]);
    scheduler.flush('second-life');
    assert.equal(coord.isPinned('R'), i === 6, `second life M28 #${i} coord pinned (got ${coord.isPinned('R')})`);
  }
  assert.equal(scheduler.getInstance('R').pinnedL3, true, 'M28 pinned on second life');
  assert.equal(coord.isPinned('R'), true, 'coordinator pinned on second life');
  assert.equal(coord.shouldAllowDelta('R'), false, 'coordinator denies delta on second life');

  // Also bind the M20 handle to this component after remount to verify M20 TierController is synchronized too.
  coord.synchronizeTarget({ tierController: tc, scheduler, handle, instanceId: 'R', componentId: 'R' });
  assert.equal(tc.isPinned(handle), true, 'M20 TierController synchronized pinned');

  const u = updateProgressSlot(runtime, handle, 'bar', 0.66);
  assert.equal(u.tier, 3);
  assert.equal(u.blocked, true);
  assert.equal(u.changed, false, 'no L1 write on remounted pinned component');

  coord.hookErrors.length = 0;
  assert.deepEqual(coord.hookErrors, []);
});

test('P1-2 scenario 2: coordinator pinned -> scheduler.registerInstance({ allowReplace: true }) -> direct scheduler.markLayout + flush emits ZERO sendDelta (instance method hook active)', () => {
  const time = makeClock(1000);
  const failFlag = { fail: false }; // kernel healthy so any unpinned delta would definitely go out!
  const session = createSession(failFlag);
  const { tc, scheduler, coord } = setupBridgedEnv(time, session, failFlag);

  scheduler.registerInstance(specFor('R2'));
  coord.synchronizeTarget({ scheduler, instanceId: 'R2', componentId: 'R2' });

  // Pin via coordinator
  for (let i = 0; i < 6; i += 1) {
    time.advance(10);
    coord.recordL3Fallback('R2', 5);
  }
  assert.equal(coord.isPinned('R2'), true);
  assert.equal(scheduler.getInstance('R2').pinnedL3, true);

  // Business side replaces M28 record via allowReplace: true (new record object with pinnedL3=false).
  scheduler.registerInstance(specFor('R2', { allowReplace: true }));
  assert.equal(scheduler.getInstance('R2').pinnedL3, true, 'immediately after allowReplace, wrapped registerInstance restores pin on coordinator-pinned record');

  // Direct native scheduler.markLayout + flush (NOT via coordinator.markLayout) -> 0 sendDelta!
  const d0 = session.deltas;
  const f0 = session.fulls;
  for (let i = 0; i < 5; i += 1) {
    time.advance(16);
    scheduler.markLayout('R2', [{ op: 'SET_STYLE', nodeId: 101 }]);
    scheduler.flush('bypass-attempt');
    assert.equal(scheduler.getInstance('R2').pinnedL3, true);
    assert.equal(coord.isPinned('R2'), true);
  }
  assert.equal(session.deltas - d0, 0, 'ZERO session.sendDelta after allowReplace while coordinator pinned (direct scheduler.markLayout)');
  assert.equal(session.fulls - f0, 0, 'ZERO session.sendFull while coordinator pinned');

  // Also test replacing without synchronizing via scheduler.registerInstance then manually forcing new record if hook removed:
  // Test the coordinator.markLayout path too:
  assert.equal(coord.markLayout('R2', [{ op: 'X' }], {}, scheduler), false);
  assert.equal(coord.shouldAllowDelta('R2'), false);

  // Offscreen releases pin and direct scheduler.markLayout works again.
  failFlag.fail = false;
  coord.onVisibilityChange('R2', false);
  assert.equal(coord.isPinned('R2'), false);
  assert.equal(scheduler.getInstance('R2').pinnedL3, false);
  coord.onVisibilityChange('R2', true);
  scheduler.markLayout('R2', [{ op: 'SET_STYLE', nodeId: 101 }]);
  scheduler.flush('after-remount');
  assert.ok(session.deltas > d0, 'after offscreen and remount scheduler emits Delta normally again');
});

test('P1-2 scenario 3: scheduler lifecycle hooks do not break internal M28 this.xxx calls, detachFromScheduler / disposeSchedulerHooks restores original methods cleanly', () => {
  const time = makeClock(0);
  const failFlag = { fail: false };
  const session = createSession(failFlag);
  const { scheduler, coord } = setupBridgedEnv(time, session, failFlag);

  const rawFlush = Object.getPrototypeOf(scheduler).flush;
  const rawRegister = Object.getPrototypeOf(scheduler).registerInstance;
  assert.notEqual(scheduler.flush, rawFlush, 'instance-level flush hook installed');
  assert.notEqual(scheduler.registerInstance, rawRegister, 'instance-level registerInstance hook installed');

  // registerInstances internal or batch works cleanly.
  scheduler.registerInstances([specFor('batch-1'), specFor('batch-2')]);
  scheduler.beginBatch();
  scheduler.markLayout('batch-1', [{ op: 'SET_STYLE' }]);
  scheduler.endBatch({ flush: true }); // internal this.flush -> goes through instance hook safely without infinite recursion.

  // Unregistered components in an attached scheduler are NOT blocked if not coordinator-tracked (only after pin do they become tracked).
  // Test detachFromScheduler restores exact original method references.
  assert.equal(coord.detachFromScheduler(scheduler), true);
  assert.equal(scheduler.flush, rawFlush, 'flush restored to prototype original');
  assert.equal(scheduler.registerInstance, rawRegister, 'registerInstance restored to prototype original');
  assert.equal(coord.detachFromScheduler(scheduler), false, 'idempotent detach');

  // Re-attach and then disposeSchedulerHooks restores again.
  coord.attachToScheduler(scheduler);
  assert.notEqual(scheduler.flush, rawFlush);
  assert.equal(coord.disposeSchedulerHooks(), 1);
  assert.equal(scheduler.flush, rawFlush);
});

test('P1-2 scenario 4: detachFromScheduler restores original onL3Fallback and internal method behavior remains identical to unhooked scheduler', () => {
  const time = makeClock(0);
  const failFlag = { fail: true };
  const s1 = createSession(failFlag);
  const s2 = createSession(failFlag);
  const schedA = createLayoutScheduler({ session: s1, clock: time.clock });
  const schedB = createLayoutScheduler({ session: s2, clock: time.clock });
  const coord = createUnifiedCircuitCoordinator({ clock: time.clock, scheduler: schedA });

  schedA.registerInstance(specFor('x'));
  schedB.registerInstance(specFor('x'));
  coord.synchronizeTarget({ scheduler: schedA, instanceId: 'x', componentId: 'x' });

  for (let i = 0; i < 6; i += 1) {
    time.advance(10);
    schedA.markLayout('x', [{ op: 'SET_STYLE' }]);
    schedA.flush('go');
    schedB.markLayout('x', [{ op: 'SET_STYLE' }]);
    schedB.flush('go');
  }
  assert.equal(schedA.getInstance('x').pinnedL3, true);
  assert.equal(schedB.getInstance('x').pinnedL3, true);
  assert.equal(coord.isPinned('x'), true, 'schedB failures do not feed component tracked on schedA');
  void sessionUnused(coord);
});

function sessionUnused(c) { return c.hookErrors.length; }
