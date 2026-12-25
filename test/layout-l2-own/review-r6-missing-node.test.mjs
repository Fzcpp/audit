import test from 'node:test';
import assert from 'node:assert/strict';

import { createAuditKernelSession } from '../../kernel/session.mjs';
import { createOwnKernelLayoutBridge } from '../../src/layout-l2-own/bridge.mjs';
import { applyRawPatchToModel, buildModelFromInput } from '../../src/layout-l2-own/descriptor.mjs';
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

function assertMissingNodeRefThrows(fn, label) {
  assert.throws(fn, (err) => {
    assert.equal(err.code, 'MISSING_NODE_REF', `${label}: error code`);
    assert.match(err.message, /does not exist/, `${label}: error message mentions missing node`);
    return true;
  }, `${label}: must throw`);
}

test('R6 P1-1: style/text patch to never-existing ghost node throws MISSING_NODE_REF on all patch forms and leaves model/kernel/rects untouched (no orphan root)', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session });
  try {
    bridge.mount('m', buildTree(), { treeKey: 'r6-ghost' });
    const beforeRects = bridge.getClientRects('m').map((r) => ({ ...r }));
    const fullBefore = session.stats.fullCount;
    const deltaBefore = session.stats.deltaCount;
    const attempts = [
      ['updateInstance patch.nodes ghost', () => bridge.updateInstance('m', { nodes: [{ key: 'ghost', style: { width: '10px', height: '10px' } }] })],
      ['applyDelta patch.nodes ghost', () => bridge.applyDelta('m', { nodes: [{ key: 'ghost', style: { width: '10px', height: '10px' } }] })],
      ['applyDelta ops style 999', () => bridge.applyDelta('m', { ops: [{ op: 'style', key: 999, style: { width: '10px' } }] })],
      ['applyDelta ops setstyle 999', () => bridge.applyDelta('m', { ops: [{ op: 'setstyle', key: 999, style: { width: '10px' } }] })],
      ['applyDelta ops settext 999', () => bridge.applyDelta('m', { ops: [{ op: 'settext', key: 999, text: 'hi' }] })],
      ['sendDelta ops style 999 + ctx', () => bridge.sendDelta({ ops: [{ op: 'style', key: 999, style: { width: '10px' } }] }, { instanceId: 'm' })],
      ['sendDelta bare style 999 + ctx', () => bridge.sendDelta([{ op: 'style', key: 999, style: { width: '10px' } }], { instanceId: 'm' })],
      ['updateInstance bare style 999', () => bridge.updateInstance('m', [{ op: 'style', key: 999, style: { width: '10px' } }])],
      ['applyDelta bare style 999', () => bridge.applyDelta('m', [{ op: 'style', key: 999, style: { width: '10px' } }])],
    ];
    for (const [label, fn] of attempts) {
      assertMissingNodeRefThrows(fn, label);
      assertBridgeKernelInSync(bridge, session, 'r6-ghost', 'm', [10, 20, 30, 40, 50], label);
    }
    assert.deepEqual(bridge.getClientRects('m').map((r) => ({ ...r })), beforeRects, 'rects unchanged after all ghost attempts');
    assert.equal(session.stats.fullCount, fullBefore, 'no extra Full from rejected ghost patches');
    assert.equal(session.stats.deltaCount, deltaBefore, 'no kernel delta from rejected ghost patches');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('R6 P1-1: style patch to cascade-deleted node throws MISSING_NODE_REF and does not resurrect an orphan root', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session });
  try {
    bridge.mount('m', buildTree(), { treeKey: 'r6-deleted' });
    const rm = bridge.applyDelta('m', { ops: [{ op: 'remove', key: 20 }] });
    assert.equal(rm.ok, true);
    assertBridgeKernelInSync(bridge, session, 'r6-deleted', 'm', [10, 50], 'after cascade remove 20');

    assertMissingNodeRefThrows(
      () => bridge.updateInstance('m', { nodes: [{ key: 40, style: { width: '99px' } }] }),
      'style deleted 40 via patch.nodes',
    );
    assertBridgeKernelInSync(bridge, session, 'r6-deleted', 'm', [10, 50], 'after deleted-40 style attempt');

    assertMissingNodeRefThrows(
      () => bridge.applyDelta('m', { ops: [{ op: 'style', key: 30, style: { width: '99px' } }] }),
      'style deleted 30 via raw op',
    );
    assertBridgeKernelInSync(bridge, session, 'r6-deleted', 'm', [10, 50], 'after deleted-30 style attempt');

    // Same-patch remove + style of removed node must reject as a whole, not half-apply.
    assertMissingNodeRefThrows(
      () => bridge.updateInstance('m', { remove: [50], nodes: [{ key: 50, style: { width: '99px' } }] }),
      'same-patch remove 50 + style 50',
    );
    assertBridgeKernelInSync(bridge, session, 'r6-deleted', 'm', [10, 50], 'after same-patch remove+style attempt');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('R6 P1-1: descriptor-level patch.nodes/remove/op missing targets throw MISSING_NODE_REF and input model is untouched', () => {
  const model = buildModelFromInput(buildTree());
  const attempts = [
    ['patch.nodes ghost', { nodes: [{ key: 'ghost', style: { width: '10px' } }] }],
    ['patch.remove missing', { remove: [999] }],
    ['patch.removeKeys missing', { removeKeys: [999] }],
    ['raw style ghost', { ops: [{ op: 'style', key: 999, style: { width: '10px' } }] }],
    ['raw setstyle ghost', { ops: [{ op: 'setstyle', key: 999, style: { width: '10px' } }] }],
    ['raw settext ghost', { ops: [{ op: 'settext', key: 999, text: 'hi' }] }],
    ['raw remove missing', { ops: [{ op: 'remove', key: 999 }] }],
    ['raw move missing target', { ops: [{ op: 'move', key: 999, parentKey: 10, order: 0 }] }],
    ['raw move missing parent', { ops: [{ op: 'move', key: 20, parentKey: 999, order: 0 }] }],
    ['raw insert missing parent', { ops: [{ op: 'insert', key: 'new1', parentKey: 'nope', order: 0, style: { display: 'block', width: '50px', height: '50px' } }] }],
    ['patch.nodes new missing parent', { nodes: [{ key: 'n2', parentKey: 'nope', order: 1, style: { display: 'block', width: '50px', height: '50px' } }] }],
    ['patch.nodes existing missing parent', { nodes: [{ key: 20, parentKey: 999, style: { width: '88px' } }] }],
    ['prop missing explicit key', { ops: [{ prop: 'width', value: '99px', key: 'ghost' }] }],
    ['prop missing localIndex', { ops: [{ prop: 'width', value: '99px', nodeLocalIndex: 999 }] }],
    ['setchildrenorder missing child', { ops: [{ op: 'setchildrenorder', key: 10, childKeys: ['ghost'] }] }],
  ];
  for (const [label, patch] of attempts) {
    assertMissingNodeRefThrows(() => applyRawPatchToModel(model, patch, {}), label);
    assert.deepEqual(sortedNums(model.nodes.keys()), [10, 20, 30, 40, 50], `${label}: source model keys unchanged`);
  }
});

test('R6 P1-2: remove-then-move in one batch throws MISSING_NODE_REF (no silent drop); move-then-remove still succeeds with survivors intact', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session });
  try {
    bridge.mount('m', buildTree(), { treeKey: 'r6-order' });
    const beforeRects = bridge.getClientRects('m').map((r) => ({ ...r }));

    assertMissingNodeRefThrows(
      () => bridge.applyDelta('m', { ops: [{ op: 'remove', key: 20 }, { op: 'move', key: 30, parentKey: 50, order: 0 }] }),
      'remove-then-move via applyDelta',
    );
    assertBridgeKernelInSync(bridge, session, 'r6-order', 'm', [10, 20, 30, 40, 50], 'after rejected remove-then-move');
    assert.deepEqual(bridge.getClientRects('m').map((r) => ({ ...r })), beforeRects, 'rects unchanged after rejected remove-then-move');

    assertMissingNodeRefThrows(
      () => bridge.sendDelta({ ops: [{ op: 'remove', key: 20 }, { op: 'move', key: 30, parentKey: 50, order: 0 }] }, { instanceId: 'm' }),
      'remove-then-move via sendDelta',
    );
    assertBridgeKernelInSync(bridge, session, 'r6-order', 'm', [10, 20, 30, 40, 50], 'after rejected sendDelta remove-then-move');

    const ok = bridge.applyDelta('m', { ops: [{ op: 'move', key: 30, parentKey: 50, order: 0 }, { op: 'remove', key: 20 }] });
    assert.equal(ok.ok, true);
    assertBridgeKernelInSync(bridge, session, 'r6-order', 'm', [10, 30, 40, 50], 'after move-then-remove');
    const rec = sessionCommittedNodes(session, 'r6-order');
    assert.equal(rec.get(30).parentKey, 50, '30 survives under 50 after move-then-remove');
    assert.equal(rec.get(40).parentKey, 30, '40 survives under 30 after move-then-remove');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('R6 P1-1 LK2: SetStyle/SetText/RemoveSubtree/MoveNode/InsertNode/SetChildrenOrder against missing nodes throw MISSING_NODE_REF (baseline STATE_INVALID alignment) with model/kernel/rects unchanged', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session });
  try {
    bridge.mount('m', buildTree(), { treeKey: 'r6-lk2' });
    // Resolve the bridge's kernel ids for 10/20 so valid-reference controls below use real ids.
    const entry0 = bridge.getInstanceState('m');
    const idByKey = new Map(entry0.orderedKeys.map((k, i) => [k, entry0.nodeIds[i]]));
    const beforeRects = bridge.getClientRects('m').map((r) => ({ ...r }));

    const textBundle = {
      text: 'hi',
      inline: [{ kind: 'text', width: 20, ascent: 15, descent: 5, normalLineHeight: 20, strutAscent: 15, text: 'hi' }],
      textMetrics: { width: 20, ascent: 15, descent: 5, normalLineHeight: 20, xHeight: 8, strutAscent: 15 },
      fontMetrics: { ascent: 15, descent: 5, strutAscent: 15, normalLineHeight: 20, lineAscent: 15, lineBoxHeight: 20, primaryNormalLineHeight: 20, primaryLineAscent: 15 },
      metricsRev: 1,
    };

    const attempts = [
      ['LK2 SetStyle missing 999', () => bridge.applyDelta('m', { ops: [{ op: 'UpsertStyle', styleId: 424242, style: { width: '99px' } }, { op: 'SetStyle', nodeId: 999, styleId: 424242 }] })],
      ['LK2 SetText missing 999', () => bridge.applyDelta('m', { ops: [{ op: 'UpsertText', textId: 424242, bundle: textBundle }, { op: 'SetText', nodeId: 999, textRef: 424242 }] })],
      ['LK2 RemoveSubtree missing 999', () => bridge.applyDelta('m', { ops: [{ op: 'RemoveSubtree', nodeId: 999 }] })],
      ['LK2 MoveNode missing target 999', () => bridge.applyDelta('m', { ops: [{ op: 'MoveNode', nodeId: 999, parentId: idByKey.get(10), order: 0 }] })],
      ['LK2 MoveNode missing parent 999', () => bridge.applyDelta('m', { ops: [{ op: 'MoveNode', nodeId: idByKey.get(20), parentId: 999, order: 0 }] })],
      ['LK2 InsertNode missing parent 999', () => bridge.applyDelta('m', { ops: [{ op: 'UpsertStyle', styleId: 424243, style: { width: '99px', display: 'block', height: '50px' } }, { op: 'InsertNode', record: { id: 98765, parentId: 999, order: 1, tag: 'div', styleId: 424243, textRef: 1 } }] })],
      ['LK2 SetChildrenOrder missing child 999', () => bridge.applyDelta('m', { ops: [{ op: 'SetChildrenOrder', parentId: idByKey.get(10), childIds: [999] }] })],
      ['LK2 remove-then-move same batch', () => bridge.applyDelta('m', { ops: [{ op: 'RemoveSubtree', nodeId: idByKey.get(20) }, { op: 'MoveNode', nodeId: idByKey.get(30), parentId: idByKey.get(50), order: 0 }] })],
    ];
    for (const [label, fn] of attempts) {
      assertMissingNodeRefThrows(fn, label);
      assertBridgeKernelInSync(bridge, session, 'r6-lk2', 'm', [10, 20, 30, 40, 50], label);
    }
    assert.deepEqual(bridge.getClientRects('m').map((r) => ({ ...r })), beforeRects, 'rects unchanged after LK2 missing-node attempts');

    // Valid-reference control: LK2 SetStyle on an existing node still works after the rejections.
    const ok = bridge.applyDelta('m', { ops: [{ op: 'UpsertStyle', styleId: 424244, style: { display: 'block', width: '123px', height: '180px' } }, { op: 'SetStyle', nodeId: idByKey.get(20), styleId: 424244 }] });
    assert.equal(ok.ok, true, 'valid LK2 SetStyle still succeeds');
    assertBridgeKernelInSync(bridge, session, 'r6-lk2', 'm', [10, 20, 30, 40, 50], 'after valid LK2 SetStyle control');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('R6 explicit insert controls: legitimate patch.nodes/raw/LK2 inserts still create nodes in model+kernel+rects (strictness does not kill valid creates)', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session });
  try {
    bridge.mount('m', buildTree(), { treeKey: 'r6-insert' });

    const r1 = bridge.updateInstance('m', { nodes: [{ key: 'newKid', parentKey: 10, order: 2, style: { display: 'block', width: '50px', height: '50px' } }] });
    assert.equal(r1.ok, true);
    assert.equal(bridge.getClientRects('m').length, 6, 'rects grew to 6 after patch.nodes legit insert');
    assert.equal(session.sessionInfo('r6-insert').nodeCount, 6, 'kernel nodeCount is 6');
    // Explicit key-set checks (sortedNums only handles numeric keys, so verify string keys directly):
    assert.ok(bridge.getInstanceState('m').model.nodes.has('newKid'), 'bridge model has newKid');
    assert.ok(sessionCommittedNodes(session, 'r6-insert').has('newKid'), 'kernel has newKid');
    assert.equal(sessionCommittedNodes(session, 'r6-insert').get('newKid').parentKey, 10, 'newKid parent is 10 in kernel');

    const r2 = bridge.applyDelta('m', { ops: [{ op: 'insert', key: 'newKid2', parentKey: 10, order: 3, style: { display: 'block', width: '50px', height: '50px' } }] });
    assert.equal(r2.ok, true);
    assert.ok(bridge.getInstanceState('m').model.nodes.has('newKid2'), 'bridge model has newKid2');
    assert.ok(sessionCommittedNodes(session, 'r6-insert').has('newKid2'), 'kernel has newKid2');

    // LK2 InsertNode with a valid existing parent still creates.
    const entry = bridge.getInstanceState('m');
    const idOf10 = entry.nodeIds[entry.orderedKeys.indexOf(10)];
    const r3 = bridge.applyDelta('m', { ops: [{ op: 'UpsertStyle', styleId: 424245, style: { display: 'block', width: '33px', height: '33px' } }, { op: 'InsertNode', record: { id: 98766, parentId: idOf10, order: 4, tag: 'div', styleId: 424245, textRef: 1 } }] });
    assert.equal(r3.ok, true, 'valid LK2 InsertNode succeeds');
    assert.equal(bridge.getClientRects('m').length, 8, 'rects grew to 8 after three legit inserts');
    assert.equal(session.sessionInfo('r6-insert').nodeCount, 8, 'kernel nodeCount is 8');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});
