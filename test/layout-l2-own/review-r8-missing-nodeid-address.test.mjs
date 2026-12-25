import test from 'node:test';
import assert from 'node:assert/strict';

import { createAuditKernelSession } from '../../kernel/session.mjs';
import { createOwnKernelLayoutBridge } from '../../src/layout-l2-own/bridge.mjs';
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
      { key: 30, parentKey: 20, order: 0, style: { display: 'block', width: '120px', height: '60px', paddingLeft: '4px', boxSizing: 'border-box' } },
      { key: 40, parentKey: 30, order: 0, style: { display: 'block', width: '60px', height: '25px', boxSizing: 'border-box' } },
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

test('R8/R7-P1-1: changedSlots addressed by nonexistent nodeId/kernelNodeId/key/nodeKey/id throws MISSING_NODE_REF on applyDelta envelope + bare array, sendDelta envelope + bare array, and updateInstance, with model/kernel/rects zero side effects; missing nodeId text likewise', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session });
  try {
    bridge.mount('m', buildTree(), { treeKey: 'r8-nodeid' });
    const beforeRects = bridge.getClientRects('m').map((r) => ({ ...r }));
    const fullBefore = session.stats.fullCount;
    const deltaBefore = session.stats.deltaCount;

    const stylePatch = { width: '88px' };
    const attempts = [
      ['applyDelta changedSlots style nodeId 999999', () => bridge.applyDelta('m', { changedSlots: [{ nodeId: 999999, style: stylePatch }] })],
      ['applyDelta changedSlots style kernelNodeId 999999', () => bridge.applyDelta('m', { changedSlots: [{ kernelNodeId: 999999, style: stylePatch }] })],
      // key-addressed slot items classify as raw ops, so the bridge rejects
      // them as unrecognized slot changes (never a silent success).
      ['applyDelta changedSlots style key ghost-key', () => bridge.applyDelta('m', { changedSlots: [{ key: 'ghost-key', style: stylePatch }] }), 'UNRECOGNIZED_SLOT_CHANGE'],
      ['applyDelta changedSlots style nodeKey ghost-key', () => bridge.applyDelta('m', { changedSlots: [{ nodeKey: 'ghost-key', style: stylePatch }] })],
      ['applyDelta changedSlots style id 999999', () => bridge.applyDelta('m', { changedSlots: [{ id: 999999, style: stylePatch }] })],
      ['applyDelta changedSlots text nodeId 999999', () => bridge.applyDelta('m', { changedSlots: [{ nodeId: 999999, text: 'hello' }] })],
      ['applyDelta bare array style nodeId 999999', () => bridge.applyDelta('m', [{ nodeId: 999999, style: stylePatch }])],
      // Real sendDelta signature: sendDelta(payload, ctx?) — bare array directly,
      // envelope as { instanceId, changedSlots/ops }. Routing needs ctx for multi-instance safety.
      ['sendDelta envelope changedSlots style nodeId 999999', () => bridge.sendDelta({ instanceId: 'm', changedSlots: [{ nodeId: 999999, style: stylePatch }] })],
      ['sendDelta bare array style nodeId 999999', () => bridge.sendDelta([{ nodeId: 999999, style: stylePatch }], { instanceId: 'm' })],
      ['sendDelta envelope changedSlots text nodeId 999999', () => bridge.sendDelta({ instanceId: 'm', changedSlots: [{ nodeId: 999999, text: 'hello' }] })],
      ['updateInstance changedSlots style nodeId 999999', () => bridge.updateInstance('m', { changedSlots: [{ nodeId: 999999, style: stylePatch }] })],
      ['updateInstance bare array style nodeId 999999', () => bridge.updateInstance('m', [{ nodeId: 999999, style: stylePatch }])],
    ];
    for (const [label, fn, code = 'MISSING_NODE_REF'] of attempts) {
      assertThrowsCode(fn, code, label, code === 'MISSING_NODE_REF' ? /does not exist/ : undefined);
      assertBridgeKernelInSync(bridge, session, 'r8-nodeid', 'm', [10, 20, 30, 40, 50], label);
    }
    assert.deepEqual(bridge.getClientRects('m').map((r) => ({ ...r })), beforeRects, 'rects unchanged after missing-nodeId attempts');
    assert.equal(session.stats.fullCount, fullBefore, 'no extra Full from rejected missing-nodeId patches');
    assert.equal(session.stats.deltaCount, deltaBefore, 'no kernel delta from rejected missing-nodeId patches');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('R8/R7-P1-1: descriptor layer — applySlotChangesToModel and applyRawPatchToModel changedSlots with nonexistent nodeId/key throw MISSING_NODE_REF and leave source model untouched; legal nodeId/key targeting hits the right node', async () => {
  const model = buildModelFromInput(buildTree());
  const stylePatch = { width: '88px' };

  assertThrowsCode(
    () => applySlotChangesToModel(model, [{ nodeId: 999999, style: stylePatch }]),
    'MISSING_NODE_REF',
    'descriptor slot style nodeId 999999',
    /does not exist/,
  );
  assertThrowsCode(
    () => applySlotChangesToModel(model, [{ nodeId: 999999, text: 'hello' }]),
    'MISSING_NODE_REF',
    'descriptor slot text nodeId 999999',
    /does not exist/,
  );
  assertThrowsCode(
    () => applySlotChangesToModel(model, [{ key: 'ghost-key', style: stylePatch }]),
    'MISSING_NODE_REF',
    'descriptor slot style key ghost-key',
    /does not exist/,
  );
  assertThrowsCode(
    () => applySlotChangesToModel(model, [{ kernelNodeId: 999999, style: stylePatch }]),
    'MISSING_NODE_REF',
    'descriptor slot style kernelNodeId 999999',
    /does not exist/,
  );
  assertThrowsCode(
    () => applyRawPatchToModel(model, { changedSlots: [{ nodeId: 999999, style: stylePatch }] }),
    'MISSING_NODE_REF',
    'descriptor raw-patch changedSlots style nodeId 999999',
    /does not exist/,
  );
  assertThrowsCode(
    () => applyRawPatchToModel(model, { changedSlots: [{ key: 'ghost-key', style: stylePatch }] }),
    'MISSING_NODE_REF',
    'descriptor raw-patch changedSlots style key ghost-key',
    /does not exist/,
  );
  assert.deepEqual(sortedNums(model.nodes.keys()), [10, 20, 30, 40, 50], 'descriptor source model keys unchanged');
  assert.equal(model.nodes.get(10).style.width, '300px', 'root style width untouched');
  assert.equal(model.nodes.get(20).style.width, '200px', 'node 20 style width untouched');

  // Legal control by model key: addressing node 20 by its key must land on node 20.
  const byKeyModel = buildModelFromInput(buildTree());
  const appliedByKey = applySlotChangesToModel(byKeyModel, [{ key: 20, style: { width: '88px' } }]);
  assert.equal(appliedByKey.model.nodes.get(20).style.width, '88px', 'key 20 style lands on node 20');
  assert.equal(appliedByKey.model.nodes.get(10).style.width, '300px', 'root untouched by legal key patch');

  // kernelNodeId is a kernel-namespace address: model kernel ids here are
  // 10->1, 20->2, 30->3, 40->4, 50->5. So kernelNodeId 20 does not exist even
  // though model key 20 does — it must throw, never silently land on key 20.
  assertThrowsCode(
    () => applySlotChangesToModel(buildModelFromInput(buildTree()), [{ kernelNodeId: 20, style: stylePatch }]),
    'MISSING_NODE_REF',
    'descriptor slot style kernelNodeId 20 (missing kernel id, existing model key)',
    /does not exist/,
  );
  // Legal kernelNodeId control: kernel id 2 is node key 20's kernel id.
  const kernelIdOf20 = buildModelFromInput(buildTree()).idByKey.get(20);
  const appliedByKernelId = applySlotChangesToModel(buildModelFromInput(buildTree()), [{ kernelNodeId: kernelIdOf20, style: { width: '88px' } }]);
  assert.equal(appliedByKernelId.model.nodes.get(20).style.width, '88px', 'kernelNodeId (real kernel id of 20) style lands on node 20');
  assert.equal(appliedByKernelId.model.nodes.get(10).style.width, '300px', 'root untouched by legal kernelNodeId patch');
});

test('R8/R7-P1-1: bare-array paint-only prop addressed by nonexistent key throws MISSING_NODE_REF (applyDelta/sendDelta/updateInstance) with zero side effects; legal nodeId/key paint and layout addressing still land on the right node', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session });
  try {
    bridge.mount('m', buildTree(), { treeKey: 'r8-paintkey' });
    const beforeRects = bridge.getClientRects('m').map((r) => ({ ...r }));
    const fullBefore = session.stats.fullCount;
    const deltaBefore = session.stats.deltaCount;
    const entry0 = bridge.getInstanceState('m');
    const idByKey = new Map(entry0.orderedKeys.map((k, i) => [k, entry0.nodeIds[i]]));

    const attempts = [
      ['applyDelta paint-only ghost key', () => bridge.applyDelta('m', [{ prop: 'opacity', value: '0.5', key: 'ghost-key' }])],
      ['sendDelta paint-only ghost key', () => bridge.sendDelta([{ prop: 'opacity', value: '0.5', key: 'ghost-key' }], { instanceId: 'm' })],
      ['sendDelta envelope ops paint-only ghost key', () => bridge.sendDelta({ instanceId: 'm', ops: [{ prop: 'opacity', value: '0.5', key: 'ghost-key' }] })],
      ['updateInstance paint-only ghost key', () => bridge.updateInstance('m', [{ prop: 'opacity', value: '0.5', key: 'ghost-key' }])],
      ['applyDelta paint-only nodeKey ghost-key', () => bridge.applyDelta('m', [{ prop: 'opacity', value: '0.5', nodeKey: 'ghost-key' }])],
      ['applyDelta paint-only nodeId 999999', () => bridge.applyDelta('m', [{ prop: 'opacity', value: '0.5', nodeId: 999999 }])],
      ['applyDelta paint-only kernelNodeId 20 (existing model key, missing kernel id)', () => bridge.applyDelta('m', [{ prop: 'opacity', value: '0.5', kernelNodeId: 20 }])],
      ['applyDelta prop width nodeId 999999', () => bridge.applyDelta('m', [{ prop: 'width', value: '88px', nodeId: 999999 }])],
      ['applyDelta prop width key ghost-key', () => bridge.applyDelta('m', [{ prop: 'width', value: '88px', key: 'ghost-key' }])],
      ['applyDelta prop width kernelNodeId 999999', () => bridge.applyDelta('m', [{ prop: 'width', value: '88px', kernelNodeId: 999999 }])],
    ];
    for (const [label, fn] of attempts) {
      assertThrowsCode(fn, 'MISSING_NODE_REF', label, /does not exist/);
      assertBridgeKernelInSync(bridge, session, 'r8-paintkey', 'm', [10, 20, 30, 40, 50], label);
    }
    assert.deepEqual(bridge.getClientRects('m').map((r) => ({ ...r })), beforeRects, 'rects unchanged after missing-key paint attempts');
    assert.equal(session.stats.fullCount, fullBefore, 'no extra Full from rejected missing-key paint patches');
    assert.equal(session.stats.deltaCount, deltaBefore, 'no kernel delta from rejected missing-key paint patches');

    // Legal controls: nodeId-addressed layout patch lands on node 20 (its width becomes 88px, root keeps 300px).
    // getClientRects returns { x, y, w, h } in orderedKeys order (no key field):
    // index 0 is root key 10, index 1 is node key 20.
    const rectBefore = bridge.getClientRects('m').map((r) => ({ ...r }));
    const node20KernelId = idByKey.get(20);
    const okLayout = bridge.applyDelta('m', { changedSlots: [{ nodeId: node20KernelId, style: { width: '88px' } }] });
    assert.equal(okLayout.ok, true, 'legal nodeId style patch succeeds');
    assert.equal(okLayout.kind, 'delta', 'legal nodeId style patch is a delta');
    const rectAfter = bridge.getClientRects('m');
    assert.equal(rectAfter[1].w, 88, 'node 20 rect width becomes 88px');
    assert.equal(rectAfter[0].w, rectBefore[0].w, 'root rect width unchanged by nodeId patch');

    // Legal key-addressed layout patch lands on node 20 by its model key, via
    // the prop form ({ prop, value, key }) which fieldPropOpsToSlotItems routes
    // with its key field intact.
    const okKey = bridge.applyDelta('m', [{ prop: 'width', value: '77px', key: 20 }]);
    assert.equal(okKey.ok, true, 'legal key style patch succeeds');
    const rectAfterKey = bridge.getClientRects('m');
    assert.equal(rectAfterKey[1].w, 77, 'node 20 rect width becomes 77px via key addressing');
    assert.equal(rectAfterKey[0].w, rectBefore[0].w, 'root rect width unchanged by key patch');

    // Legal paint-only addressing stays a silent no-op success (reused) without kernel delta.
    const deltaBeforeOk = session.stats.deltaCount;
    const okPaint = bridge.applyDelta('m', [{ prop: 'opacity', value: '0.5', nodeId: node20KernelId }]);
    assert.equal(okPaint.ok, true, 'legal nodeId paint-only op succeeds');
    assert.equal(session.stats.deltaCount, deltaBeforeOk, 'legal paint-only op sends no kernel delta');
    assertBridgeKernelInSync(bridge, session, 'r8-paintkey', 'm', [10, 20, 30, 40, 50], 'after legal addressing controls');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});
