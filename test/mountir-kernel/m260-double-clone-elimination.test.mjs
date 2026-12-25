import test from 'node:test';
import assert from 'node:assert/strict';

import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import {
  MountIRKernelBridge,
  buildLayoutModel,
} from '../../prototypes/mountir/own-kernel-bridge.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import { createHudBundle, buildHudInstances } from '../../prototypes/mountir/presets.mjs';
import { readOwnKernelWasm } from './helpers.mjs';

function syntheticProvider() {
  return createSyntheticAdvanceTable({
    fontSizePx: 20,
    digitAdvance: 12,
    colonAdvance: 6,
    defaultAdvance: 11,
    spaceAdvance: 6,
  });
}

function flexTree() {
  return [
    { key: 'row', tag: 'div', style: { display: 'flex', width: '320px', height: '64px', columnGap: '12px' }, children: [
      { key: 'label', tag: 'span', style: { fontSize: '20px', lineHeight: '24px', flexShrink: '1' }, text: 'Hi' },
      { key: 'bar', tag: 'div', style: { width: '260px', height: '32px', flexShrink: '1' } },
    ] },
    { key: 'footer', tag: 'div', style: { width: '80px', height: '20px' } },
  ];
}

function serializeModel(model) {
  return JSON.stringify({
    viewport: model.viewport,
    nodes: model.nodes.map((n) => ({
      key: n.key,
      parentKey: n.parentKey === undefined ? null : n.parentKey,
      order: n.order === undefined ? null : n.order,
      tag: n.tag,
      style: n.style,
      text: n.text === undefined ? null : n.text,
      textBundleText: n.textBundle ? n.textBundle.text : null,
    })),
    roots: model.roots.map((n) => n.key),
  });
}

function serializeStoredModel(model) {
  return JSON.stringify({
    viewport: model.viewport,
    nodes: model.nodes.map((n) => ({
      key: n.key,
      parentKey: n.parentKey === undefined ? null : n.parentKey,
      order: n.order === undefined ? null : n.order,
      tag: n.tag,
      style: n.style,
      text: n.text === undefined ? null : n.text,
      textBundle: n.textBundle === undefined ? null : n.textBundle,
      advances: n.advances === undefined ? null : n.advances,
      children: (n.children || []).map((c) => c.key),
    })),
    byKeyOrder: [...model.byKey.keys()],
    roots: model.roots.map((n) => n.key),
  });
}

function deepCopy(value) {
  return JSON.parse(JSON.stringify(value));
}

async function createBridge() {
  return MountIRKernelBridge.create({
    wasmBytes: readOwnKernelWasm(),
    textProvider: syntheticProvider(),
  });
}

test('M260 layoutFull stores the built model by ref (no mount-time deep clone)', async () => {
  const bridge = await createBridge();
  try {
    // Already-model input path: stored ref is the caller's model object itself.
    const model = buildLayoutModel(flexTree(), { viewport: { width: 400, height: 200, dpr: 1 }, textProvider: syntheticProvider() });
    const res = bridge.layoutFull('ref-model', model, { viewport: { width: 400, height: 200, dpr: 1 } });
    assert.equal(res.status, 0);
    assert.equal(bridge.getTreeModelRef('ref-model'), model, 'stored model is the exact object passed to layoutFull');
    assert.equal(res.model, model, 'layoutFull result.model is the stored ref (not a clone)');

    // Raw-nodes path: the internally built model is stored by ref and exposed via result.model.
    const res2 = bridge.layoutFull('ref-raw', flexTree(), { viewport: { width: 400, height: 200, dpr: 1 } });
    assert.equal(res2.status, 0);
    assert.equal(bridge.getTreeModelRef('ref-raw'), res2.model, 'raw-node mount stores the built model without cloning');
    assert.equal(bridge._trees.get('ref-raw').model, res2.model);
    assert.equal(bridge._trees.get('ref-raw').descriptor, undefined, 'no stored mount descriptor snapshot on the tree record');
  } finally {
    bridge.disposeAll();
  }
});

test('M260 layoutDelta is clone-on-write: previous model untouched, untouched siblings shared, boxes track Clean Full', async () => {
  const bridge = await createBridge();
  try {
    const res = bridge.layoutFull('cow', flexTree(), { viewport: { width: 400, height: 200, dpr: 1 } });
    assert.equal(res.status, 0);
    const prevModel = bridge.getTreeModelRef('cow');
    const prevSnapshot = serializeModel(prevModel);
    const prevFooter = prevModel.byKey.get('footer');
    const prevLabel = prevModel.byKey.get('label');

    // 1) Text + style patch on label/bar only.
    const d1 = bridge.layoutDelta('cow', { nodes: [
      { key: 'label', text: 'hello flex brothers' },
      { key: 'bar', style: { width: '200px' } },
    ] });
    assert.equal(d1.ok, true);
    assert.equal(d1.kernelPatchKind, 'delta');
    assert.equal(d1.prevModel, prevModel, 'delta result.prevModel is the previous stored ref');
    const after1 = bridge.getTreeModelRef('cow');
    assert.notEqual(after1, prevModel, 'delta commits a new model object');
    assert.equal(d1.model, after1, 'delta result.model is the newly stored ref');
    assert.equal(serializeModel(prevModel), prevSnapshot, 'previous model is byte-identical after COW delta (no leak into prev)');
    assert.equal(after1.byKey.get('footer'), prevFooter, 'untouched sibling node object is shared (structural sharing, no full clone)');
    assert.notEqual(after1.byKey.get('label'), prevLabel, 'touched node is cloned on write');
    assert.equal(prevLabel.text, 'Hi', 'prev label text unchanged');
    assert.equal(after1.byKey.get('label').text, 'hello flex brothers');
    assert.equal(prevModel.byKey.get('bar').style.width, '260px', 'prev bar style unchanged');
    assert.equal(after1.byKey.get('bar').style.width, '200px');
    assert.equal(bridge.compareWithCleanFull('cow').ok, true, 'after text/style delta matches Clean Full');

    // 2) Insert + move + remove keep the same COW guarantees.
    const beforeInsert = bridge.getTreeModelRef('cow');
    const beforeInsertSnapshot = serializeModel(beforeInsert);
    const d2 = bridge.layoutDelta('cow', { ops: [{ op: 'InsertNode', record: { key: 'badge', parentKey: 'row', order: 1, tag: 'div', style: { width: '40px', height: '15px' } } }] });
    assert.equal(d2.ok, true);
    assert.equal(serializeModel(beforeInsert), beforeInsertSnapshot, 'insert does not mutate previous model');
    assert.ok(bridge.getTreeModelRef('cow').byKey.has('badge'));
    assert.equal(bridge.compareWithCleanFull('cow').ok, true, 'after insert matches Clean Full');

    const beforeMove = bridge.getTreeModelRef('cow');
    const beforeMoveSnapshot = serializeModel(beforeMove);
    const d3 = bridge.layoutDelta('cow', { nodes: [{ key: 'badge', parentKey: 'row', order: 2 }] });
    assert.equal(d3.ok, true);
    assert.equal(serializeModel(beforeMove), beforeMoveSnapshot, 'move does not mutate previous model');
    const rowAfterMove = bridge.getTreeModelRef('cow').byKey.get('row');
    assert.deepEqual(rowAfterMove.children.map((c) => c.key), ['label', 'bar', 'badge'], 'badge moved to order 2');
    assert.equal(bridge.compareWithCleanFull('cow').ok, true, 'after move matches Clean Full');

    const beforeRemove = bridge.getTreeModelRef('cow');
    const beforeRemoveSnapshot = serializeModel(beforeRemove);
    const d4 = bridge.layoutDelta('cow', { remove: ['badge'] });
    assert.equal(d4.ok, true);
    assert.equal(serializeModel(beforeRemove), beforeRemoveSnapshot, 'remove does not mutate previous model');
    assert.equal(bridge.getTreeModelRef('cow').byKey.has('badge'), false);
    assert.equal(bridge.compareWithCleanFull('cow').ok, true, 'after remove matches Clean Full');

    // 3) setChildrenOrder + viewport patches.
    const beforeReorder = bridge.getTreeModelRef('cow');
    const beforeReorderSnapshot = serializeModel(beforeReorder);
    const d5 = bridge.layoutDelta('cow', { ops: [{ op: 'SetChildrenOrder', parentKey: 'row', childKeys: ['bar', 'label'] }] });
    assert.equal(d5.ok, true);
    assert.equal(serializeModel(beforeReorder), beforeReorderSnapshot, 'reorder does not mutate previous model');
    assert.deepEqual(bridge.getTreeModelRef('cow').byKey.get('row').children.map((c) => c.key), ['bar', 'label']);
    assert.equal(bridge.compareWithCleanFull('cow').ok, true, 'after reorder matches Clean Full');

    const beforeVp = bridge.getTreeModelRef('cow');
    const d6 = bridge.layoutDelta('cow', { viewport: { width: 500, height: 300, dpr: 1 } });
    assert.equal(d6.ok, true);
    assert.equal(beforeVp.viewport.width, 400, 'prev viewport object untouched by viewport patch');
    assert.equal(bridge.getTreeModelRef('cow').viewport.width, 500);
    assert.equal(bridge.compareWithCleanFull('cow').ok, true, 'after viewport patch matches Clean Full');

    // 4) A patch that throws leaves the stored model object and content untouched.
    const stableRef = bridge.getTreeModelRef('cow');
    const stableSnapshot = serializeModel(stableRef);
    assert.throws(
      () => bridge.layoutDelta('cow', { ops: [{ op: 'BogusOp', key: 'label' }] }),
      /unsupported op/,
    );
    assert.equal(bridge.getTreeModelRef('cow'), stableRef, 'throwing patch does not replace the stored model');
    assert.equal(serializeModel(stableRef), stableSnapshot, 'throwing patch does not mutate the stored model');
  } finally {
    bridge.disposeAll();
  }
});

test('M260 getTreeModel still returns an isolated clone (deep mutation does not leak into stored model)', async () => {
  const bridge = await createBridge();
  try {
    bridge.layoutFull('iso', flexTree(), { viewport: { width: 400, height: 200, dpr: 1 } });
    const stored = bridge.getTreeModelRef('iso');
    const clone = bridge.getTreeModel('iso');
    assert.notEqual(clone, stored);
    assert.notEqual(clone.byKey, stored.byKey);
    const storedLabel = stored.byKey.get('label');
    const cloneLabel = clone.byKey.get('label');
    assert.notEqual(cloneLabel, storedLabel);
    assert.notEqual(cloneLabel.style, storedLabel.style);
    assert.notEqual(cloneLabel.textBundle, storedLabel.textBundle);

    const widthBefore = storedLabel.style.width;
    cloneLabel.style.width = '9999px';
    cloneLabel.text = 'mutated';
    if (cloneLabel.textBundle && cloneLabel.textBundle.inline && cloneLabel.textBundle.inline[0]) {
      cloneLabel.textBundle.inline[0].advances = [999];
    }
    clone.byKey.delete('bar');
    clone.nodes.length = 0;
    assert.equal(storedLabel.style.width, widthBefore, 'clone style mutation does not leak');
    assert.notEqual(storedLabel.text, 'mutated', 'clone text mutation does not leak');
    assert.ok(stored.byKey.has('bar'), 'clone byKey deletion does not leak');
    assert.ok(stored.nodes.length > 0, 'clone nodes truncation does not leak');
  } finally {
    bridge.disposeAll();
  }
});

test('M260 controller mirror is a byKey view over the bridge model; l1Eligible follows live style (L1->L2->L1)', async () => {
  const tp = createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11, spaceAdvance: 6 });
  const page = createMountIRPageApi({ kernelMode: 'own-rust', kernelWasmBytes: readOwnKernelWasm(), textProvider: tp });
  await page.ready;
  try {
    page.mountIR(createHudBundle(), buildHudInstances({ handCount: 5 }));
    const ctrl = page.ownKernelController;
    const refModel = ctrl.bridge.getTreeModelRef(ctrl.treeKey);

    // Mirror is a view (identity), not a per-node copy.
    assert.equal(ctrl.tree.nodesByKey, refModel.byKey, 'tree.nodesByKey is the bridge model byKey (no mirror clone)');
    assert.equal(ctrl.tree.nodes, refModel.nodes, 'tree.nodes is the bridge model nodes array (no mirror clone)');
    assert.equal(ctrl.tree.roots, refModel.roots, 'tree.roots is the bridge model roots array');
    assert.equal(ctrl.tree.viewport, refModel.viewport, 'tree.viewport is the bridge model viewport');

    const meta = ctrl.tree.nodeMeta.get('hud::timerText');
    assert.ok(meta && meta.isText && meta.slotName === 'timer');
    const timerStyle = refModel.byKey.get('hud::timerText').style;
    const fixedWidth = timerStyle.width;
    assert.ok(typeof fixedWidth === 'string' && fixedWidth.endsWith('px'), `timer starts fixed-width, got ${fixedWidth}`);

    // L1 path: zero kernel calls.
    const c0 = ctrl.getKernelCounters();
    const r1 = page.updateSlot('hud', 'timer', '8:45');
    assert.equal(r1.tier, 1);
    assert.equal(r1.kernelCalled, false);
    const c1 = ctrl.getKernelCounters();
    assert.equal(c1.updateDeltaCalls - c0.updateDeltaCalls, 0, 'L1 updateSlot makes no updateDelta call');
    assert.equal(c1.auditStepCalls - c0.auditStepCalls, 0, 'L1 updateSlot makes no audit_step call');

    // Break L1 eligibility live (width auto): meta flips, next update routes to L2.
    page.applyLayoutPatch({ ops: [{ op: 'SetStyle', key: 'hud::timerText', style: { width: 'auto', whiteSpace: 'normal' } }] });
    assert.equal(meta.l1Eligible, false, 'l1Eligible side table follows live style after width:auto patch');
    assert.equal(ctrl.tree.nodesByKey, ctrl.bridge.getTreeModelRef(ctrl.treeKey).byKey, 'mirror view tracks the new committed model after delta');
    const r2 = page.updateSlot('hud', 'timer', '9:99');
    assert.equal(r2.tier, 2, 'updateSlot routes to L2 after eligibility loss');
    assert.equal(ctrl.computeKernelBoxReport().ok, true);

    // Restore fixed px + nowrap: L1 eligibility returns live.
    page.applyLayoutPatch({ ops: [{ op: 'SetStyle', key: 'hud::timerText', style: { width: fixedWidth, whiteSpace: 'nowrap' } }] });
    assert.equal(meta.l1Eligible, true, 'l1Eligible side table restored after fixed-width patch');
    const c2 = ctrl.getKernelCounters();
    const r3 = page.updateSlot('hud', 'timer', '7:30');
    assert.equal(r3.tier, 1, 'updateSlot returns to L1 after eligibility restore');
    const c3 = ctrl.getKernelCounters();
    assert.equal(c3.updateDeltaCalls - c2.updateDeltaCalls, 0, 'restored L1 makes no updateDelta call');
    assert.equal(ctrl.computeKernelBoxReport().ok, true);

    // buildCurrentLayoutTree reflects slot text without mutating the stored model.
    const cur = ctrl.buildCurrentLayoutTree();
    const timerNode = cur.nodes.find((n) => n.key === 'hud::timerText');
    assert.equal(timerNode.text, '7:30');
    assert.equal(ctrl.bridge.getTreeModelRef(ctrl.treeKey).byKey.get('hud::timerText').text !== '7:30', true, 'L1 text stays out of the kernel model (buildCurrentLayoutTree copy only)');
  } finally {
    page.dispose();
  }
});

test('M260-R2 full-snapshot / ops:Full then text delta keeps stored textBundle byte-identical to the old clone impl', async () => {
  const bridge = await createBridge();
  try {
    const cases = [
      {
        name: 'array-full',
        full: () => flexTree(),
        textPatch: () => ({ nodes: [{ key: 'label', text: 'final' }] }),
        finalText: 'final',
      },
      {
        name: 'fullsnapshot',
        full: () => ({ __fullSnapshot: true, nodes: flexTree() }),
        textPatch: () => ({ ops: [{ op: 'SetText', key: 'label', text: 'after' }] }),
        finalText: 'after',
      },
      {
        name: 'ops-full',
        full: () => ({ ops: [{ op: 'Full' }], full: { nodes: flexTree() } }),
        textPatch: () => ({ ops: [{ op: 'SetText', key: 'label', text: 'afterops' }] }),
        finalText: 'afterops',
      },
    ];
    for (const c of cases) {
      const tk = `m260r2-${c.name}`;
      bridge.layoutFull(tk, flexTree(), { viewport: { width: 400, height: 200, dpr: 1 } });
      const fullRes = bridge.layoutDelta(tk, c.full());
      assert.equal(fullRes.ok, true, `${c.name}: full delta ok`);
      // The COW mount path must carry the text provider on the stored model (old clone impl carried it via cloneModel's textBundle snapshot + diff side effect).
      assert.equal(bridge.getTreeModelRef(tk).textProvider, bridge.textProvider, `${c.name}: stored model keeps the bridge textProvider after full`);
      const textRes = bridge.layoutDelta(tk, c.textPatch());
      assert.equal(textRes.ok, true, `${c.name}: text delta ok`);
      const stored = bridge.getTreeModelRef(tk);
      const label = stored.byKey.get('label');
      assert.equal(label.text, c.finalText, `${c.name}: stored label text`);
      assert.ok(label.textBundle, `${c.name}: stored label keeps a textBundle after the text delta (P2-1 regression)`);
      assert.equal(label.textBundle.text, c.finalText, `${c.name}: stored textBundle text matches`);
      assert.equal(bridge.compareWithCleanFull(tk).ok, true, `${c.name}: boxes match Clean Full after text delta`);
      // Stored-model bytes equal a direct fresh mount of the final tree (what the old clone impl produced).
      const direct = await createBridge();
      try {
        const finalTree = flexTree();
        finalTree[0].children[0].text = c.finalText;
        direct.layoutFull(tk, finalTree, { viewport: { width: 400, height: 200, dpr: 1 } });
        assert.equal(serializeStoredModel(stored), serializeStoredModel(direct.getTreeModelRef(tk)), `${c.name}: stored model bytes equal direct-mount final tree`);
      } finally {
        direct.disposeAll();
      }
    }
    // Literal pin of the old-impl kernel patch for the array-full -> text sequence (guards patch serialization drift).
    const tk = 'm260r2-literal';
    bridge.layoutFull(tk, flexTree(), { viewport: { width: 400, height: 200, dpr: 1 } });
    bridge.layoutDelta(tk, flexTree());
    const lit = bridge.layoutDelta(tk, { nodes: [{ key: 'label', text: 'final' }] });
    assert.deepEqual(lit.appliedKernelPatch, {
      nodes: [{
        key: 'label',
        textBundle: {
          text: 'final',
          inline: [{
            kind: 'text', width: 55, ascent: 19.200000762939453, descent: 4.800000190734863,
            normalLineHeight: 24, trimWidth: 55, strutAscent: 19.200000762939453, text: 'final',
            textOffset: 0, advances: [11, 11, 11, 11, 11], lineAscent: 19.200000762939453,
            lineBoxHeight: 24, advanceOnly: false, naturalLineHeight: 24,
          }],
          textMetrics: {
            width: 55, ascent: 19.200000762939453, descent: 4.800000190734863, normalLineHeight: 24,
            xHeight: 10, strutAscent: 19.200000762939453, lineAscent: 19.200000762939453,
            lineBoxHeight: 24,
          },
          fontMetrics: {
            ascent: 19.200000762939453, descent: 4.800000190734863, strutAscent: 19.200000762939453,
            normalLineHeight: 24, lineAscent: 19.200000762939453, lineBoxHeight: 24,
            primaryNormalLineHeight: 24, primaryLineAscent: 19.200000762939453,
          },
          metricsRev: 1,
        },
      }],
    }, 'appliedKernelPatch for array-full -> text delta matches the old clone impl literal');
  } finally {
    bridge.disposeAll();
  }
});

test('M260-R2 multi-step patch sequence (add/remove/L1/L2) stored bytes equal direct-mount final tree; remove order is DFS', async () => {
  const bridge = await createBridge();
  try {
    // Bridge-level multi-step sequence ending in a forceFull (old impl stored cloneModel(nextModel) there).
    bridge.layoutFull('mix', flexTree(), { viewport: { width: 400, height: 200, dpr: 1 } });
    bridge.layoutDelta('mix', { nodes: [{ key: 'label', text: 'hello' }, { key: 'bar', style: { width: '200px' } }] });
    bridge.layoutDelta('mix', { ops: [{ op: 'InsertNode', record: { key: 'badge', parentKey: 'row', order: 1, tag: 'div', style: { width: '40px', height: '15px' } } }] });
    bridge.layoutDelta('mix', { nodes: [{ key: 'badge', parentKey: 'row', order: 2 }] });
    bridge.layoutDelta('mix', { ops: [{ op: 'SetChildrenOrder', parentKey: 'row', childKeys: ['bar', 'label'] }] });
    bridge.layoutDelta('mix', { viewport: { width: 500, height: 300, dpr: 1 } });
    bridge.layoutDelta('mix', { remove: ['badge'] });
    const forced = bridge.layoutDelta('mix', { forceFull: true, nodes: [{ key: 'label', text: 'forced' }] });
    assert.equal(forced.ok, true);
    assert.equal(bridge.compareWithCleanFull('mix').ok, true, 'multi-step sequence boxes match Clean Full');
    const mixFinal = [
      { key: 'row', tag: 'div', style: { display: 'flex', width: '320px', height: '64px', columnGap: '12px' }, children: [
        { key: 'bar', tag: 'div', style: { width: '200px', height: '32px', flexShrink: '1' } },
        { key: 'label', tag: 'span', style: { fontSize: '20px', lineHeight: '24px', flexShrink: '1' }, text: 'forced' },
      ] },
      { key: 'footer', tag: 'div', style: { width: '80px', height: '20px' } },
    ];
    const direct = await createBridge();
    try {
      direct.layoutFull('mix', mixFinal, { viewport: { width: 500, height: 300, dpr: 1 } });
      assert.equal(serializeStoredModel(bridge.getTreeModelRef('mix')), serializeStoredModel(direct.getTreeModelRef('mix')), 'multi-step stored model bytes equal direct-mount final tree');
    } finally {
      direct.disposeAll();
    }

    // Bulk-remove order: prev byKey is rebuilt in DFS order, so appliedKernelPatch.remove is DFS order (as after cloneModel) — no insertion-order drift.
    const nestTree = [
      { key: 'row', tag: 'div', style: { display: 'flex', width: '320px', height: '80px', columnGap: '12px' }, children: [
        { key: 'label', tag: 'span', style: { fontSize: '20px', lineHeight: '24px' }, text: 'Hi', children: [
          { key: 'inner', tag: 'span', style: { fontSize: '20px', lineHeight: '24px' }, text: 'in' },
        ] },
      ] },
      { key: 'bar', tag: 'div', style: { width: '260px', height: '32px' } },
      { key: 'nest', tag: 'div', style: { width: '100px', height: '40px' }, children: [
        { key: 'nestKid', tag: 'div', style: { width: '50px', height: '10px' } },
      ] },
    ];
    bridge.layoutFull('rm', nestTree, { viewport: { width: 400, height: 200, dpr: 1 } });
    bridge.layoutDelta('rm', { nodes: [{ key: 'extra', parentKey: 'row', order: 1, tag: 'div', style: { width: '40px', height: '15px' } }] });
    const rmRes = bridge.layoutDelta('rm', { remove: ['row', 'nest'] });
    assert.equal(rmRes.ok, true);
    assert.deepEqual(rmRes.appliedKernelPatch.remove, ['row', 'label', 'inner', 'extra', 'nest', 'nestKid'], 'bulk remove order is DFS (cloneModel parity, P2-2)');
    assert.deepEqual([...bridge.getTreeModelRef('rm').byKey.keys()], ['bar']);
    assert.equal(bridge.compareWithCleanFull('rm').ok, true, 'after bulk remove matches Clean Full');
  } finally {
    bridge.disposeAll();
  }
});
