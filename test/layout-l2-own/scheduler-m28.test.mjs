import test from 'node:test';
import assert from 'node:assert/strict';

import { createAuditKernelSession } from '../../kernel/session.mjs';
import { LayoutScheduler, createLayoutScheduler } from '../../src/layout-scheduler/scheduler.mjs';
import {
  createOwnKernelLayoutBridge,
  createSchedulerOwnKernelAdapters,
  AUDIT_STATUS_RESYNC,
} from '../../src/layout-l2-own/bridge.mjs';
import { readOwnWasm } from './helpers.mjs';

function makeCardTemplate(width = 360, height = 100) {
  return {
    templateId: `m28.card.${width}`,
    nodes: [{
      key: 'root',
      tag: 'div',
      style: { display: 'flex', flexDirection: 'row', width: `${width}px`, height: `${height}px`, columnGap: '10px', boxSizing: 'border-box' },
      children: [
        { key: 'left', tag: 'div', style: { display: 'block', width: '80px', height: '40px', boxSizing: 'border-box' } },
        { key: 'right', tag: 'div', style: { display: 'block', width: '60px', height: '40px', boxSizing: 'border-box' } },
      ],
    }],
  };
}

function mountPair(bridge, options = {}) {
  const mA = bridge.mount('instA', makeCardTemplate(360, 100), {
    treeKey: options.treeKeyA || 'm28:treeA',
    originX: 10,
    originY: 20,
    registerInScheduler: false,
  });
  const mB = bridge.mount('instB', makeCardTemplate(240, 80), {
    treeKey: options.treeKeyB || 'm28:treeB',
    originX: 400,
    originY: 20,
    registerInScheduler: false,
  });
  assert.equal(mA.ok, true);
  assert.equal(mB.ok, true);
  return { mA, mB };
}

test('⑤ M28 LayoutScheduler real mount via createSchedulerOwnKernelAdapters: coalesces same-frame markLayout into one sendDelta; pure G0 / opacity / non-layout fields issue zero sendDelta', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  let manualClock = 1000;
  const bridge = createOwnKernelLayoutBridge({
    session,
    viewport: { width: 800, height: 600, dpr: 1 },
    now: () => manualClock,
  });

  try {
    mountPair(bridge);
    const adapters = createSchedulerOwnKernelAdapters(bridge);
    assert.equal(typeof adapters.sendFull, 'function');
    assert.equal(typeof adapters.sendDelta, 'function');
    assert.equal(typeof adapters.sessionAdapter.sendFull, 'function');
    assert.equal(typeof adapters.sessionAdapter.sendDelta, 'function');

    const scheduler = createLayoutScheduler({
      session: adapters.session,
      sessionAdapter: adapters.sessionAdapter,
      buildDeltaFn: adapters.buildDeltaFn,
      buildFullFn: adapters.buildFullFn,
      clock: () => manualClock,
    });

    // Route per-instance through bridge helpers so record buildDeltaFn and scheduler routing are both wired.
    bridge.registerInScheduler('instA', scheduler, { keepExternalSessionAdapter: true });
    bridge.registerInScheduler('instB', scheduler, { keepExternalSessionAdapter: true });
    bridge.scheduler = scheduler;
    scheduler.setViewport(800, 600, 16, { invalidateAll: false });

    const initFlush = scheduler.flush('initial-noop');
    assert.equal(initFlush.kernelDeltaCalls, 0, 'no initial layout needed right after mount');
    const fullCountBase = session.stats.fullCount;
    const deltaCountBase = session.stats.deltaCount;

    // (a) Three consecutive markLayout calls in the same frame on instA -> one kernel delta batch.
    const sendDeltaCalls = [];
    const rawSendDelta = adapters.sendDelta;
    const wrappedAdaptersSendDelta = (ops, ctx) => { sendDeltaCalls.push({ ops, ctx }); return rawSendDelta(ops, ctx); };
    scheduler.sessionAdapter = { ...adapters.sessionAdapter, sendDelta: wrappedAdaptersSendDelta };

    scheduler.markLayout('instA', [
      { op: 'UpsertStyle', styleId: 1001, style: { width: '120px', height: '40px' } },
      { op: 'SetStyle', nodeId: bridge.getInstanceState('instA').nodeIds[1], styleId: 1001 },
    ]);
    scheduler.markLayout('instA', [
      { op: 'UpsertStyle', styleId: 1002, style: { width: '150px', height: '40px' } },
      { op: 'SetStyle', nodeId: bridge.getInstanceState('instA').nodeIds[1], styleId: 1002 },
    ]);
    scheduler.markLayout('instA', [{ prop: 'height', value: '55px', nodeLocalIndex: 1 }]);

    const s1 = scheduler.flush('coalesced-frame');
    assert.equal(sendDeltaCalls.length, 1, 'three same-frame markLayout calls coalesced to exactly 1 sendDelta call');
    assert.equal(s1.kernelDeltaCalls, 1, 'scheduler kernelDeltaCalls == 1 for that flush');
    assert.equal(session.stats.deltaCount - deltaCountBase, 1, 'kernel ran 1 delta step');
    assert.equal(session.stats.fullCount, fullCountBase, 'kernel Full count unchanged');
    assert.equal(s1.failedInstanceIds.length, 0);

    const leftA = scheduler.getRect('instA', 1);
    const rightA = scheduler.getRect('instA', 2);
    assert.ok(Math.abs(leftA.w - 150) <= 0.01, `coalesced width from second delta preserved (got ${leftA.w})`);
    assert.ok(Math.abs(leftA.h - 55) <= 0.01, `coalesced height from third delta preserved (got ${leftA.h})`);
    assert.ok(Math.abs(rightA.x - 10 - 150 - 10) <= 0.01, `sibling right shifted to x=${rightA.x}`);

    // (b) Pure G0 panning via setOrigin -> zero sendDelta and zero kernel steps; rect shifts by exact offset.
    manualClock += 16;
    const deltaStepsBeforeG0 = session.stats.deltaCount;
    const sendDeltaBeforeG0 = sendDeltaCalls.length;
    scheduler.setOrigin('instA', 45, -30);
    const sG0 = scheduler.flush('g0-origin-shift');
    assert.equal(sendDeltaCalls.length, sendDeltaBeforeG0, 'G0 pan did not invoke adapter.sendDelta');
    assert.equal(sG0.metrics.kernelDeltaCalls, 1, 'scheduler cumulative kernelDeltaCalls unchanged by G0');
    assert.equal(sG0.metrics.kernelSteps, s1.metrics.kernelSteps, 'scheduler kernelSteps unchanged by G0');
    assert.equal(session.stats.deltaCount, deltaStepsBeforeG0, 'session.updateDelta not called for G0');
    const g0Rect = scheduler.getRect('instA', 0);
    assert.ok(Math.abs(g0Rect.x - 45) <= 1e-5 && Math.abs(g0Rect.y - (-30)) <= 1e-5, `G0 absolute origin [45,-30], got [${g0Rect.x},${g0Rect.y}]`);

    // Pure G0 via markLayout with geometryUnchanged: true
    scheduler.markLayout('instA', null, { geometryUnchanged: true });
    const sG0b = scheduler.flush('explicit-g0');
    assert.equal(sendDeltaCalls.length, sendDeltaBeforeG0, 'geometryUnchanged markLayout uses G0 path, no sendDelta');
    assert.ok(sG0b.metrics.g0Hits >= 1, 'G0 hit counted');
    assert.equal(session.stats.deltaCount, deltaStepsBeforeG0);

    // (c) Pure opacity (kind='layout' auto-demoted by M28 to field, and explicit kind='field')
    const opacityBeforeDelta = session.stats.deltaCount;
    scheduler.markLayout('instA', [{ prop: 'opacity', value: 0.5 }]);
    scheduler.markStyleChange('instA', { kind: 'layout', ops: [{ prop: 'opacity', value: 0.75 }] });
    const sOpacity = scheduler.flush('opacity-only');
    assert.equal(sendDeltaCalls.length, sendDeltaBeforeG0, 'pure opacity never calls sendDelta');
    assert.equal(session.stats.deltaCount, opacityBeforeDelta, 'pure opacity never calls kernel updateDelta');
    assert.ok(sOpacity.metrics.fieldOnlySkips >= 1, 'fieldOnlySkips incremented');

    // (d) Non-layout fields (kind='field' and kind='geom') -> 0 sendDelta.
    scheduler.markStyleChange('instA', { kind: 'field', ops: [{ prop: 'visibility', value: 'hidden' }] });
    scheduler.markField('instA');
    scheduler.markGeomChange('instA');
    scheduler.markStyleChange('instA', { kind: 'layout', ops: [{ prop: 'color', value: '#ff0000' }] });
    const sNonLayout = scheduler.flush('non-layout-fields');
    assert.equal(sendDeltaCalls.length, sendDeltaBeforeG0, 'field/geom/paint-only changes never call sendDelta');
    assert.equal(session.stats.deltaCount, opacityBeforeDelta, 'kernel delta count unchanged for field/geom changes');

    // (e) Instance isolation: instB untouched throughout and still live on its own kernel tree.
    const bRect = scheduler.getRect('instB', 0);
    assert.ok(Math.abs(bRect.x - 400) <= 0.01 && Math.abs(bRect.y - 20) <= 0.01 && Math.abs(bRect.w - 240) <= 0.01);
    assert.equal(session.sessionInfo('m28:treeA').live, true);
    assert.equal(session.sessionInfo('m28:treeB').live, true);

    // (f) treeKey routing: adapters route by ctx.record.treeKey when instanceId differs.
    const deltaBeforeB = session.stats.deltaCount;
    const bResp = adapters.sendDelta([
      { op: 'UpsertStyle', styleId: 2001, style: { width: '95px', height: '40px' } },
      { op: 'SetStyle', nodeId: bridge.getInstanceState('instB').nodeIds[1], styleId: 2001 },
    ], { record: { instanceId: 'instB', treeKey: 'm28:treeB' }, viewport: { width: 800, height: 600, dpr: 1 } });
    assert.equal(bResp.status, 0);
    assert.equal(bResp.treeKey, 'm28:treeB', 'routed to instB treeKey');
    assert.equal(session.stats.deltaCount - deltaBeforeB, 1);
    assert.equal(bridge.getInstanceState('instA').model.nodes.get('left').style.width, '150px', 'instA left style width still 150px (unchanged by instB op)');

    // (g) Simple-mode LayoutScheduler with adapters.sendFull / adapters.sendDelta directly on session:
    const simpleBridge = createOwnKernelLayoutBridge({ session: await createAuditKernelSession(readOwnWasm()) });
    simpleBridge.mount('s1', makeCardTemplate(300, 60), { treeKey: 'simple:1' });
    const simpleAdapters = createSchedulerOwnKernelAdapters(simpleBridge);
    const simpleSched = new LayoutScheduler({ session: simpleAdapters.session });
    const s1Entry = simpleBridge.getInstanceState('s1');
    simpleSched.registerInstance({
      instanceId: 's1',
      treeKey: 'simple:1',
      nodeIds: s1Entry.nodeIds.slice(),
      relativeRects: new Float32Array(s1Entry.geometryTable.relativeRects),
    });
    simpleSched.markLayout('s1', [
      { op: 'UpsertStyle', styleId: 3001, style: { width: '140px', height: '40px' } },
      { op: 'SetStyle', nodeId: s1Entry.nodeIds[1], styleId: 3001 },
    ]);
    const simpleFlush = simpleSched.flush('simple');
    assert.equal(simpleFlush.kernelDeltaCalls, 1);
    assert.equal(simpleFlush.fullFallbacks, 0);
    assert.ok(Math.abs(simpleSched.getRect('s1', 1).w - 140) <= 0.01);
    simpleBridge.disposeAll();
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('⑤b M28 scheduler real Full fallback when bridge self-heal returns non-ok or adapter.sendFull is invoked by LayoutScheduler', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, viewport: { width: 800, height: 600, dpr: 1 } });

  try {
    bridge.mount('fc', makeCardTemplate(360, 100), { treeKey: 'm28:fullcase', registerInScheduler: false });
    const adapters = createSchedulerOwnKernelAdapters(bridge);
    const scheduler = bridge.createScheduler({ sessionAdapter: adapters.sessionAdapter });
    bridge.registerInScheduler('fc', scheduler, { keepExternalSessionAdapter: true });
    scheduler.setViewport(800, 600, 16, { invalidateAll: false });

    // Force entry into a state where delta path fails and bridge Full retry also fails once -> scheduler should call adapter.sendFull (or L3).
    let failBridgeFullOnce = true;
    const origSessionMountTree = session.mountTree.bind(session);
    const origSessionUpdateDelta = session.updateDelta.bind(session);

    session.updateDelta = (tk, patch, opts) => {
      if (failBridgeFullOnce) {
        return { status: AUDIT_STATUS_RESYNC, needsFull: true, kind: 'delta', boxCount: 0, boxesSoA: null };
      }
      return origSessionUpdateDelta(tk, patch, opts);
    };
    session.mountTree = (tk, desc) => {
      if (failBridgeFullOnce) {
        failBridgeFullOnce = false; // first bridge Full fails, scheduler's own sendFull must recover on the second mountTree
        return { status: 2, boxCount: 0, boxesSoA: null, kind: 'full' };
      }
      return origSessionMountTree(tk, desc);
    };

    const fullBefore = session.stats.fullCount;
    scheduler.markLayout('fc', [
      { op: 'UpsertStyle', styleId: 5001, style: { width: '132px', height: '40px' } },
      { op: 'SetStyle', nodeId: bridge.getInstanceState('fc').nodeIds[1], styleId: 5001 },
    ]);
    const summary = scheduler.flush('m28-full-fallback');
    assert.equal(summary.failedInstanceIds.length, 0, 'scheduler recovered instance without faulting');
    assert.equal(summary.fullFallbacks >= 1, true, 'scheduler counted fullFallbacks');
    assert.equal(session.stats.fullCount - fullBefore, 1, 'recovered via one successful kernel Full after failed attempt');
    assert.equal(bridge.getInstanceState('fc').needsFullPending, false);
    assert.ok(Math.abs(scheduler.getRect('fc', 1).w - 132) <= 0.01, `scheduler Full restored width 132px (got ${scheduler.getRect('fc', 1).w})`);
    assert.equal(session.sessionInfo('m28:fullcase').live, true);

    // Direct sendFull/delta adapter contract with treeKey only (no instanceId):
    const directFullRes = adapters.sendFull({ treeKey: 'm28:fullcase', viewport: { width: 800, height: 600, dpr: 1 } }, { record: { instanceId: 'fc', treeKey: 'm28:fullcase' } });
    assert.equal(directFullRes.status, 0);
    assert.equal(directFullRes.fullSnapshot, true);
    assert.ok(directFullRes.boxesSoA && directFullRes.boxesSoA.boxCount === 3);
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});
