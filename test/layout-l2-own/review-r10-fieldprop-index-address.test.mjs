import test from 'node:test';
import assert from 'node:assert/strict';

import { createAuditKernelSession } from '../../kernel/session.mjs';
import { createLayoutScheduler } from '../../src/layout-scheduler/scheduler.mjs';
import { createOwnKernelLayoutBridge, createSchedulerOwnKernelAdapters } from '../../src/layout-l2-own/bridge.mjs';
import { applyRawPatchToModel, applySlotChangesToModel, buildModelFromInput } from '../../src/layout-l2-own/descriptor.mjs';
import { readOwnWasm, VIEWPORT } from './helpers.mjs';

function sortedNums(values) {
  return Array.from(values).slice().sort((a, b) => Number(a) - Number(b));
}

function buildTree() {
  return {
    viewport: { ...VIEWPORT },
    nodes: [
      { key: 10, style: { display: 'block', width: '300px', height: '300px' } },
      { key: 20, parentKey: 10, order: 0, style: { display: 'block', width: '200px', height: '180px', paddingLeft: '6px', boxSizing: 'border-box' } },
      { key: 50, parentKey: 10, order: 1, style: { display: 'block', width: '140px', height: '110px', paddingLeft: '9px', boxSizing: 'border-box' } },
    ],
  };
}

function sessionCommittedNodes(session, treeKey) {
  const rec = session._trees && session._trees.get(treeKey);
  assert.ok(rec, `session record exists for ${treeKey}`);
  return rec.nodes;
}

function assertBridgeKernelInSync(bridge, session, treeKey, instanceId, expectedKeys, label) {
  const entry = bridge.getInstanceState(instanceId);
  assert.deepEqual(sortedNums(entry.model.nodes.keys()), expectedKeys, `${label}: bridge model keys`);
  assert.deepEqual(sortedNums(sessionCommittedNodes(session, treeKey).keys()), expectedKeys, `${label}: kernel record.nodes keys`);
  assert.equal(bridge.getClientRects(instanceId).length, expectedKeys.length, `${label}: rects count`);
  assert.equal(session.sessionInfo(treeKey).nodeCount, expectedKeys.length, `${label}: sessionInfo nodeCount`);
}

function assertThrowsCode(fn, code, label, match) {
  assert.throws(fn, (err) => {
    assert.equal(err.code, code, `${label}: error code`);
    if (match) assert.match(err.message, match, `${label}: message`);
    return true;
  }, `${label}: must throw ${code}`);
}

test('R10/P1-1: bare-array field-prop addressed by missing index throws MISSING_NODE_REF on all bridge entry points with zero side effects', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session });
  try {
    bridge.mount('m', buildTree(), { treeKey: 'r10-fieldprop-index' });
    const beforeRects = bridge.getClientRects('m').map((r) => ({ ...r }));
    const fullBefore = session.stats.fullCount;
    const deltaBefore = session.stats.deltaCount;

    const attempts = [
      ['applyDelta bare-array prop width index 999', () => bridge.applyDelta('m', [{ prop: 'width', value: '88px', index: 999 }])],
      ['sendDelta bare-array prop width index 999', () => bridge.sendDelta([{ prop: 'width', value: '88px', index: 999 }], { instanceId: 'm' })],
      ['updateInstance bare-array prop width index 999', () => bridge.updateInstance('m', [{ prop: 'width', value: '88px', index: 999 }])],
      ['applyDelta bare-array property width index 999', () => bridge.applyDelta('m', [{ property: 'width', value: '88px', index: 999 }])],
      ['sendDelta bare-array property width index 999', () => bridge.sendDelta([{ property: 'width', value: '88px', index: 999 }], { instanceId: 'm' })],
      ['updateInstance bare-array property width index 999', () => bridge.updateInstance('m', [{ property: 'width', value: '88px', index: 999 }])],
      ['applyDelta bare-array width index -1', () => bridge.applyDelta('m', [{ prop: 'width', value: '88px', index: -1 }])],
      ['applyDelta bare-array width index 1.5', () => bridge.applyDelta('m', [{ prop: 'width', value: '88px', index: 1.5 }])],
      ['applyDelta bare-array paint opacity index 999', () => bridge.applyDelta('m', [{ prop: 'opacity', value: '0.5', index: 999 }])],
      ['sendDelta bare-array paint opacity index 999', () => bridge.sendDelta([{ prop: 'opacity', value: '0.5', index: 999 }], { instanceId: 'm' })],
      ['updateInstance bare-array paint opacity index 999', () => bridge.updateInstance('m', [{ prop: 'opacity', value: '0.5', index: 999 }])],
      ['applyDelta bare-array paint opacity index -1', () => bridge.applyDelta('m', [{ prop: 'opacity', value: '0.5', index: -1 }])],
      ['mixed valid-root index 0 then missing index 999', () => bridge.applyDelta('m', [
        { prop: 'width', value: '299px', index: 0 },
        { prop: 'width', value: '88px', index: 999 },
      ])],
    ];
    for (const [label, fn] of attempts) {
      assertThrowsCode(fn, 'MISSING_NODE_REF', label, /does not exist/);
      assertBridgeKernelInSync(bridge, session, 'r10-fieldprop-index', 'm', [10, 20, 50], label);
    }
    assert.deepEqual(bridge.getClientRects('m').map((r) => ({ ...r })), beforeRects, 'rects unchanged after missing-index field-prop attempts');
    assert.equal(session.stats.fullCount, fullBefore, 'no extra Full from rejected missing-index patches');
    assert.equal(session.stats.deltaCount, deltaBefore, 'no kernel delta from rejected missing-index patches');

    // Legal controls: index is a local-node address. index 1 is node 20.
    const rectBefore = bridge.getClientRects('m').map((r) => ({ ...r }));
    const ok1 = bridge.applyDelta('m', [{ prop: 'width', value: '88px', index: 1 }]);
    assert.equal(ok1.ok, true, 'legal index 1 patch succeeds');
    assert.equal(ok1.kind, 'delta', 'legal index 1 patch is a delta');
    let rects = bridge.getClientRects('m');
    assert.equal(rects[1].w, 88, 'node 20 rect width becomes 88px via index addressing');
    assert.equal(rects[0].w, rectBefore[0].w, 'root rect width unchanged by legal index patch');

    const ok2 = bridge.applyDelta('m', [{ property: 'width', value: '66px', index: 1 }]);
    assert.equal(ok2.ok, true, 'legal property+index patch succeeds');
    rects = bridge.getClientRects('m');
    assert.equal(rects[1].w, 66, 'node 20 rect width becomes 66px via property+index addressing');
    assert.equal(rects[0].w, rectBefore[0].w, 'root rect width unchanged by property+index patch');

    // Legal paint-only control: a valid local index must not throw.
    const paintBefore = bridge.getClientRects('m').map((r) => ({ ...r }));
    const paintOk = bridge.applyDelta('m', [{ prop: 'opacity', value: '0.5', index: 1 }]);
    assert.equal(paintOk.ok, true, 'legal paint-only index patch succeeds');
    assert.equal(paintOk.kind, 'reused', 'legal paint-only index patch is reused');
    assert.deepEqual(bridge.getClientRects('m').map((r) => ({ ...r })), paintBefore, 'legal paint-only index patch does not move rects');
    assertBridgeKernelInSync(bridge, session, 'r10-fieldprop-index', 'm', [10, 20, 50], 'after legal index controls');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('R10/P1-1 descriptor layer: slot prop addressed by missing index throws and leaves source model untouched; legal index targets node 20', () => {
  const model = buildModelFromInput(buildTree());

  for (const [label, badIndex] of [['index 999', 999], ['index -1', -1], ['index 1.5', 1.5]]) {
    assertThrowsCode(
      () => applySlotChangesToModel(model, [{ prop: 'width', value: '88px', hasExplicitValue: true, index: badIndex }]),
      'MISSING_NODE_REF',
      `descriptor slot prop ${label}`,
      /does not exist/,
    );
    assertThrowsCode(
      () => applySlotChangesToModel(model, [{ property: 'width', value: '88px', hasExplicitValue: true, index: badIndex }]),
      'MISSING_NODE_REF',
      `descriptor slot property ${label}`,
      /does not exist/,
    );
  }
  assert.deepEqual(sortedNums(model.nodes.keys()), [10, 20, 50], 'descriptor source model keys unchanged');
  assert.equal(model.nodes.get(10).style.width, '300px', 'root style width untouched');
  assert.equal(model.nodes.get(20).style.width, '200px', 'node 20 style width untouched');

  const byIndex = applySlotChangesToModel(buildModelFromInput(buildTree()), [{ prop: 'width', value: '77px', hasExplicitValue: true, index: 1 }]);
  assert.equal(byIndex.model.nodes.get(20).style.width, '77px', 'index 1 style lands on node 20');
  assert.equal(byIndex.model.nodes.get(10).style.width, '300px', 'root untouched by legal index patch');
});

test('R10/P1-1 raw layer: raw ops prop addressed by missing index throws MISSING_NODE_REF with zero mutations; legal index targets node 20', () => {
  const model = buildModelFromInput(buildTree());

  for (const [label, ops] of [
    ['raw ops prop width index 999', [{ prop: 'width', value: '88px', index: 999 }]],
    ['raw ops property width index 999', [{ property: 'width', value: '88px', index: 999 }]],
    ['raw ops prop width index -1', [{ prop: 'width', value: '88px', index: -1 }]],
    ['raw ops prop width index 1.5', [{ prop: 'width', value: '88px', index: 1.5 }]],
    ['raw ops wrapped prop width index 999', { ops: [{ prop: 'width', value: '88px', index: 999 }] }],
  ]) {
    assertThrowsCode(
      () => applyRawPatchToModel(model, ops),
      'MISSING_NODE_REF',
      label,
      /does not exist/,
    );
  }
  assert.deepEqual(sortedNums(model.nodes.keys()), [10, 20, 50], 'raw source model keys unchanged');
  assert.equal(model.nodes.get(10).style.width, '300px', 'root style width untouched after raw missing-index attempts');
  assert.equal(model.nodes.get(20).style.width, '200px', 'node 20 style width untouched after raw missing-index attempts');

  const byIndex = applyRawPatchToModel(buildModelFromInput(buildTree()), [{ prop: 'width', value: '77px', index: 1 }]);
  assert.equal(byIndex.model.nodes.get(20).style.width, '77px', 'raw index 1 style lands on node 20');
  assert.equal(byIndex.model.nodes.get(10).style.width, '300px', 'root untouched by legal raw index patch');

  const byWrappedIndex = applyRawPatchToModel(buildModelFromInput(buildTree()), { ops: [{ prop: 'width', value: '66px', index: 1 }] });
  assert.equal(byWrappedIndex.model.nodes.get(20).style.width, '66px', 'wrapped raw index 1 style lands on node 20');
  assert.equal(byWrappedIndex.model.nodes.get(10).style.width, '300px', 'root untouched by legal wrapped raw index patch');
});

test('R10/P1-1 M28: scheduler markLayout with bare-array field-prop missing index throws MISSING_NODE_REF at flush with no kernel delta', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  let manualClock = 1000;
  const bridge = createOwnKernelLayoutBridge({
    session,
    viewport: { width: 800, height: 600, dpr: 1 },
    now: () => manualClock,
  });
  try {
    bridge.mount('m', buildTree(), { treeKey: 'r10-fieldprop-index-m28', registerInScheduler: false });
    const adapters = createSchedulerOwnKernelAdapters(bridge);
    const scheduler = createLayoutScheduler({
      session: adapters.session,
      sessionAdapter: adapters.sessionAdapter,
      buildDeltaFn: adapters.buildDeltaFn,
      buildFullFn: adapters.buildFullFn,
      clock: () => manualClock,
    });
    bridge.registerInScheduler('m', scheduler, { keepExternalSessionAdapter: true });
    bridge.scheduler = scheduler;
    scheduler.setViewport(800, 600, 16, { invalidateAll: false });
    scheduler.flush('initial-noop');
    const beforeRects = bridge.getClientRects('m').map((r) => ({ ...r }));
    const fullBefore = session.stats.fullCount;
    const deltaBefore = session.stats.deltaCount;

    assertThrowsCode(
      () => {
        scheduler.markLayout('m', [{ prop: 'width', value: '88px', index: 999 }]);
        scheduler.flush();
      },
      'MISSING_NODE_REF',
      'M28 markLayout bare field-prop index 999',
      /does not exist/,
    );
    assert.deepEqual(bridge.getClientRects('m').map((r) => ({ ...r })), beforeRects, 'M28 rects unchanged after missing-index flush');
    assert.equal(session.stats.fullCount, fullBefore, 'M28 no extra Full from rejected missing-index patch');
    assert.equal(session.stats.deltaCount, deltaBefore, 'M28 no kernel delta from rejected missing-index patch');
    assertBridgeKernelInSync(bridge, session, 'r10-fieldprop-index-m28', 'm', [10, 20, 50], 'M28 missing-index');

    scheduler.markLayout('m', [{ prop: 'width', value: '88px', index: 1 }]);
    scheduler.flush();
    const rects = bridge.getClientRects('m');
    assert.equal(rects[1].w, 88, 'M28 legal index 1 lands on node 20');
    assert.equal(rects[0].w, beforeRects[0].w, 'M28 root unchanged by legal index patch');
    assert.equal(session.stats.deltaCount, deltaBefore + 1, 'M28 legal index patch sent exactly one kernel delta');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});
