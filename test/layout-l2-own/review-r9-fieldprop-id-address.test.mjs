import test from 'node:test';
import assert from 'node:assert/strict';

import { createAuditKernelSession } from '../../kernel/session.mjs';
import { createOwnKernelLayoutBridge } from '../../src/layout-l2-own/bridge.mjs';
import { applySlotChangesToModel, buildModelFromInput } from '../../src/layout-l2-own/descriptor.mjs';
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

test('R9/P1-1: bare-array field-prop addressed by nonexistent id throws MISSING_NODE_REF on applyDelta/sendDelta/updateInstance with zero side effects', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session });
  try {
    bridge.mount('m', buildTree(), { treeKey: 'r9-fieldprop-id' });
    const beforeRects = bridge.getClientRects('m').map((r) => ({ ...r }));
    const fullBefore = session.stats.fullCount;
    const deltaBefore = session.stats.deltaCount;
    const entry0 = bridge.getInstanceState('m');
    const idByKey = new Map(entry0.orderedKeys.map((k, i) => [k, entry0.nodeIds[i]]));

    const attempts = [
      ['applyDelta bare-array prop width id 999999', () => bridge.applyDelta('m', [{ prop: 'width', value: '88px', id: 999999 }])],
      ['sendDelta bare-array prop width id 999999', () => bridge.sendDelta([{ prop: 'width', value: '88px', id: 999999 }], { instanceId: 'm' })],
      ['sendDelta envelope ops prop width id 999999', () => bridge.sendDelta({ instanceId: 'm', ops: [{ prop: 'width', value: '88px', id: 999999 }] })],
      ['updateInstance bare-array prop width id 999999', () => bridge.updateInstance('m', [{ prop: 'width', value: '88px', id: 999999 }])],
      // property alias spelling takes the same field-prop path.
      ['applyDelta bare-array property width id 999999', () => bridge.applyDelta('m', [{ property: 'width', value: '88px', id: 999999 }])],
    ];
    for (const [label, fn] of attempts) {
      assertThrowsCode(fn, 'MISSING_NODE_REF', label, /does not exist/);
      assertBridgeKernelInSync(bridge, session, 'r9-fieldprop-id', 'm', [10, 20, 50], label);
    }
    assert.deepEqual(bridge.getClientRects('m').map((r) => ({ ...r })), beforeRects, 'rects unchanged after missing-id field-prop attempts');
    assert.equal(session.stats.fullCount, fullBefore, 'no extra Full from rejected missing-id patches');
    assert.equal(session.stats.deltaCount, deltaBefore, 'no kernel delta from rejected missing-id patches');

    // Legal control 1: id is a model-key address (resolveExistingModelKey:
    // nodes.has first, then keyById). Model key 20 must land on node 20.
    const rectBefore = bridge.getClientRects('m').map((r) => ({ ...r }));
    const okByModelKey = bridge.applyDelta('m', [{ prop: 'width', value: '88px', id: 20 }]);
    assert.equal(okByModelKey.ok, true, 'legal id (model key 20) patch succeeds');
    assert.equal(okByModelKey.kind, 'delta', 'legal id patch is a delta');
    let rects = bridge.getClientRects('m');
    assert.equal(rects[1].w, 88, 'node 20 rect width becomes 88px via id addressing');
    assert.equal(rects[0].w, rectBefore[0].w, 'root rect width unchanged by legal id patch');

    // Legal control 2: the kernel id of node 20 resolves through keyById to
    // model key 20, so it must also land on node 20.
    const okByKernelId = bridge.applyDelta('m', [{ prop: 'width', value: '66px', id: idByKey.get(20) }]);
    assert.equal(okByKernelId.ok, true, 'legal id (kernel id of 20) patch succeeds');
    rects = bridge.getClientRects('m');
    assert.equal(rects[1].w, 66, 'node 20 rect width becomes 66px via kernel-id addressing');
    assert.equal(rects[0].w, rectBefore[0].w, 'root rect width unchanged by kernel-id patch');
    assertBridgeKernelInSync(bridge, session, 'r9-fieldprop-id', 'm', [10, 20, 50], 'after legal id controls');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('R9/P1-1 descriptor layer: slot prop item addressed by nonexistent id throws MISSING_NODE_REF and leaves source model untouched; legal id targets the right node', () => {
  const model = buildModelFromInput(buildTree());

  assertThrowsCode(
    () => applySlotChangesToModel(model, [{ prop: 'width', value: '88px', hasExplicitValue: true, id: 999999 }]),
    'MISSING_NODE_REF',
    'descriptor slot prop id 999999',
    /does not exist/,
  );
  assertThrowsCode(
    () => applySlotChangesToModel(model, [{ property: 'width', value: '88px', hasExplicitValue: true, id: 999999 }]),
    'MISSING_NODE_REF',
    'descriptor slot property id 999999',
    /does not exist/,
  );
  assert.deepEqual(sortedNums(model.nodes.keys()), [10, 20, 50], 'descriptor source model keys unchanged');
  assert.equal(model.nodes.get(10).style.width, '300px', 'root style width untouched');
  assert.equal(model.nodes.get(20).style.width, '200px', 'node 20 style width untouched');

  // Legal control by model key: id 20 lands on node 20.
  const byModelKey = applySlotChangesToModel(buildModelFromInput(buildTree()), [{ prop: 'width', value: '88px', hasExplicitValue: true, id: 20 }]);
  assert.equal(byModelKey.model.nodes.get(20).style.width, '88px', 'id 20 (model key) style lands on node 20');
  assert.equal(byModelKey.model.nodes.get(10).style.width, '300px', 'root untouched by legal id patch');

  // Legal control by kernel id: kernel id of 20 resolves through keyById.
  const kernelIdOf20 = buildModelFromInput(buildTree()).idByKey.get(20);
  const byKernelId = applySlotChangesToModel(buildModelFromInput(buildTree()), [{ prop: 'width', value: '66px', hasExplicitValue: true, id: kernelIdOf20 }]);
  assert.equal(byKernelId.model.nodes.get(20).style.width, '66px', 'id (kernel id of 20) style lands on node 20');
  assert.equal(byKernelId.model.nodes.get(10).style.width, '300px', 'root untouched by legal kernel-id patch');

  // Explicit local index keeps priority over id: a valid local index form must
  // keep working even when it also carries an (unresolvable) id field.
  const byLocal = applySlotChangesToModel(buildModelFromInput(buildTree()), [
    { prop: 'width', value: '77px', hasExplicitValue: true, id: 999999, nodeLocalIndex: 1 },
  ]);
  assert.equal(byLocal.model.nodes.get(20).style.width, '77px', 'nodeLocalIndex keeps priority over id');
  assert.equal(byLocal.model.nodes.get(10).style.width, '300px', 'root untouched by local-index patch');
});
