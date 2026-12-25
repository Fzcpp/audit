import test from 'node:test';
import assert from 'node:assert/strict';

import { createAuditKernelSession } from '../../kernel/session.mjs';
import { createOwnKernelLayoutBridge } from '../../src/layout-l2-own/bridge.mjs';
import { applyLk2OpsToModel, applySlotChangesToModel, buildModelFromInput } from '../../src/layout-l2-own/descriptor.mjs';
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

test('R7 P1-1: LK2 SetStyle/SetText/InsertNode referencing missing table entries throw and leave model/kernel/rects untouched; valid upsert-then-reference still succeeds', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session });
  try {
    bridge.mount('m', buildTree(), { treeKey: 'r7-lk2' });
    const beforeRects = bridge.getClientRects('m').map((r) => ({ ...r }));
    const fullBefore = session.stats.fullCount;
    const deltaBefore = session.stats.deltaCount;
    const entry0 = bridge.getInstanceState('m');
    const idByKey = new Map(entry0.orderedKeys.map((k, i) => [k, entry0.nodeIds[i]]));

    const textBundle = {
      text: 'hi',
      inline: [{ kind: 'text', width: 20, ascent: 15, descent: 5, normalLineHeight: 20, strutAscent: 15, text: 'hi' }],
      textMetrics: { width: 20, ascent: 15, descent: 5, normalLineHeight: 20, xHeight: 8, strutAscent: 15 },
      fontMetrics: { ascent: 15, descent: 5, strutAscent: 15, normalLineHeight: 20, lineAscent: 15, lineBoxHeight: 20, primaryNormalLineHeight: 20, primaryLineAscent: 15 },
      metricsRev: 1,
    };

    const attempts = [
      ['LK2 SetStyle missing style 777777', 'MISSING_STYLE_REF', () => bridge.applyDelta('m', { ops: [{ op: 'SetStyle', nodeId: idByKey.get(20), styleId: 777777 }] })],
      ['LK2 SetText missing text 777777', 'MISSING_TEXT_REF', () => bridge.applyDelta('m', { ops: [{ op: 'SetText', nodeId: idByKey.get(20), textRef: 777777 }] })],
      ['LK2 InsertNode missing style 777777', 'MISSING_STYLE_REF', () => bridge.applyDelta('m', { ops: [{ op: 'InsertNode', record: { id: 98767, parentId: idByKey.get(10), order: 2, tag: 'div', styleId: 777777, textRef: 1 } }] })],
      ['LK2 InsertNode missing style 777778', 'MISSING_STYLE_REF', () => bridge.applyDelta('m', { ops: [{ op: 'InsertNode', record: { id: 98768, parentId: idByKey.get(10), order: 2, tag: 'div', styleId: 777778, textRef: 777777 } }] })],
      ['LK2 InsertNode firstLine missing style 777777', 'MISSING_STYLE_REF', () => bridge.applyDelta('m', { ops: [{ op: 'UpsertStyle', styleId: 777779, style: { display: 'block', width: '44px', height: '44px' } }, { op: 'InsertNode', record: { id: 98769, parentId: idByKey.get(10), order: 2, tag: 'div', styleId: 777779, textRef: 1, firstLine: { styleId: 777777 } } }] })],
      ['LK2 InsertNode identity reinsert missing style', 'MISSING_STYLE_REF', () => bridge.applyDelta('m', { ops: [{ op: 'InsertNode', record: { id: idByKey.get(20), parentId: idByKey.get(10), order: 0, tag: 'div', styleId: 777777, textRef: 1 } }] })],
    ];
    for (const [label, code, fn] of attempts) {
      assertThrowsCode(fn, code, label);
      assertBridgeKernelInSync(bridge, session, 'r7-lk2', 'm', [10, 20, 30, 40, 50], label);
    }
    assert.deepEqual(bridge.getClientRects('m').map((r) => ({ ...r })), beforeRects, 'rects unchanged after missing-table attempts');
    assert.equal(session.stats.fullCount, fullBefore, 'no extra Full from rejected missing-table patches');
    assert.equal(session.stats.deltaCount, deltaBefore, 'no kernel delta from rejected missing-table patches');

    // Descriptor layer directly: same rejections, source model untouched.
    const model = buildModelFromInput(buildTree());
    assertThrowsCode(() => applyLk2OpsToModel(model, [{ op: 'SetStyle', nodeId: 20, styleId: 777777 }]), 'MISSING_STYLE_REF', 'descriptor SetStyle missing style');
    assertThrowsCode(() => applyLk2OpsToModel(model, [{ op: 'SetText', nodeId: 20, textRef: 777777 }]), 'MISSING_TEXT_REF', 'descriptor SetText missing text');
    assert.deepEqual(sortedNums(model.nodes.keys()), [10, 20, 30, 40, 50], 'descriptor source model keys unchanged');

    // Valid controls: upsert then reference still succeeds (SetStyle + SetText + InsertNode).
    const okStyle = bridge.applyDelta('m', { ops: [{ op: 'UpsertStyle', styleId: 777778, style: { display: 'block', width: '123px', height: '180px' } }, { op: 'SetStyle', nodeId: idByKey.get(20), styleId: 777778 }] });
    assert.equal(okStyle.ok, true, 'valid upsert-then-SetStyle succeeds');
    const okText = bridge.applyDelta('m', { ops: [{ op: 'UpsertText', textId: 777778, bundle: textBundle }, { op: 'SetText', nodeId: idByKey.get(20), textRef: 777778 }] });
    assert.equal(okText.ok, true, 'valid upsert-then-SetText succeeds');
    const okInsert = bridge.applyDelta('m', { ops: [{ op: 'InsertNode', record: { id: 98770, parentId: idByKey.get(10), order: 2, tag: 'div', styleId: 777778, textRef: 777778 } }] });
    assert.equal(okInsert.ok, true, 'valid LK2 InsertNode with upserted refs succeeds');
    assertBridgeKernelInSync(bridge, session, 'r7-lk2', 'm', [10, 20, 30, 40, 50, 98770], 'after valid controls');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('R7 P1-2: out-of-range slot patch throws MISSING_NODE_REF on all entry forms with zero side effects; legal slot patches keep working', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session });
  try {
    bridge.mount('m', buildTree(), { treeKey: 'r7-slot' });
    const beforeRects = bridge.getClientRects('m').map((r) => ({ ...r }));
    const fullBefore = session.stats.fullCount;
    const deltaBefore = session.stats.deltaCount;

    const attempts = [
      ['applyDelta changedSlots style 999', () => bridge.applyDelta('m', { changedSlots: [{ nodeLocalIndex: 999, style: { width: '88px' } }] })],
      ['buildDeltaPatch changedSlots style 999', () => bridge.buildDeltaPatch('m', { changedSlots: [{ nodeLocalIndex: 999, style: { width: '88px' } }] })],
      ['applyDelta bare width prop 999', () => bridge.applyDelta('m', [{ prop: 'width', value: '88px', nodeLocalIndex: 999 }])],
      ['applyDelta bare paint-only opacity 999', () => bridge.applyDelta('m', [{ prop: 'opacity', value: '0.5', nodeLocalIndex: 999 }])],
      ['applyDelta changedSlots text 999', () => bridge.applyDelta('m', { changedSlots: [{ nodeLocalIndex: 999, text: 'hello' }] })],
      ['updateInstance changedSlots style 999', () => bridge.updateInstance('m', { changedSlots: [{ nodeLocalIndex: 999, style: { width: '88px' } }] })],
    ];
    for (const [label, fn] of attempts) {
      assertThrowsCode(fn, 'MISSING_NODE_REF', label, /does not exist/);
      assertBridgeKernelInSync(bridge, session, 'r7-slot', 'm', [10, 20, 30, 40, 50], label);
    }
    assert.deepEqual(bridge.getClientRects('m').map((r) => ({ ...r })), beforeRects, 'rects unchanged after out-of-range slot attempts');
    assert.equal(session.stats.fullCount, fullBefore, 'no extra Full from rejected slot patches');
    assert.equal(session.stats.deltaCount, deltaBefore, 'no kernel delta from rejected slot patches');

    // Descriptor layer directly: source model untouched.
    const model = buildModelFromInput(buildTree());
    assertThrowsCode(
      () => applySlotChangesToModel(model, [{ nodeLocalIndex: 999, style: { width: '88px' } }]),
      'MISSING_NODE_REF',
      'descriptor slot style 999',
    );
    assertThrowsCode(
      () => applySlotChangesToModel(model, [{ nodeLocalIndex: 999, text: 'hello' }]),
      'MISSING_NODE_REF',
      'descriptor slot text 999',
    );
    assert.deepEqual(sortedNums(model.nodes.keys()), [10, 20, 30, 40, 50], 'descriptor source model keys unchanged');

    // Valid controls: legal index 0 style patch and legal paint-only op still succeed.
    const okStyle = bridge.applyDelta('m', { changedSlots: [{ nodeLocalIndex: 0, style: { width: '310px' } }] });
    assert.equal(okStyle.ok, true, 'legal slot style patch succeeds');
    const okPaint = bridge.applyDelta('m', [{ prop: 'opacity', value: '0.5', nodeLocalIndex: 0 }]);
    assert.equal(okPaint.ok, true, 'legal paint-only prop succeeds');
    assertBridgeKernelInSync(bridge, session, 'r7-slot', 'm', [10, 20, 30, 40, 50], 'after legal slot controls');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});
