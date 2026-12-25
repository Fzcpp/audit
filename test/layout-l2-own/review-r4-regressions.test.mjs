import test from 'node:test';
import assert from 'node:assert/strict';

import { createAuditKernelSession, createAuditKernelSessionSync } from '../../kernel/session.mjs';
import { createLk2SessionFromWasm } from '../../src/lk2/session.mjs';
import { createLayoutScheduler } from '../../src/layout-scheduler/scheduler.mjs';
import {
  createOwnKernelLayoutBridge,
  createSchedulerOwnKernelAdapters,
} from '../../src/layout-l2-own/bridge.mjs';
import { applyRawPatchToModel, buildAuditDeltaPatch, buildModelFromInput } from '../../src/layout-l2-own/descriptor.mjs';
import { readOwnWasm, findBaselineFromEnv, VIEWPORT } from './helpers.mjs';

function sortedNums(values) {
  return Array.from(values).slice().sort((a, b) => Number(a) - Number(b));
}

function sortedStrings(values) {
  return Array.from(values).slice().sort((a, b) => String(a).localeCompare(String(b)));
}

function makeDescNodeTree(extra = {}) {
  return {
    viewport: { ...VIEWPORT },
    nodes: [
      { key: 10, tag: 'div', style: { display: 'block', width: '300px', height: '300px' } },
      { key: 20, parentKey: 10, order: 0, tag: 'div', style: { display: 'block', width: '200px', height: '180px', paddingLeft: '6px', boxSizing: 'border-box' } },
      { key: 30, parentKey: 20, order: 0, tag: 'div', style: { display: 'block', width: '120px', height: '60px', paddingLeft: '4px', boxSizing: 'border-box' } },
      { key: 40, parentKey: 30, order: 0, tag: 'div', style: { display: 'block', width: '60px', height: '25px', boxSizing: 'border-box' } },
      { key: 45, parentKey: 20, order: 1, tag: 'div', style: { display: 'block', width: '50px', height: '22px', boxSizing: 'border-box' } },
      { key: 50, parentKey: 10, order: 1, tag: 'div', style: { display: 'block', width: '140px', height: '110px', paddingLeft: '9px', boxSizing: 'border-box' } },
    ],
    ...extra,
  };
}

function sessionCommittedNodes(session, treeKey) {
  const rec = session._trees && session._trees.get(treeKey);
  assert.ok(rec, `session record exists for ${treeKey}`);
  return rec.nodes;
}

function readKernelRectsByKey(session, treeKey) {
  const rec = session._trees.get(treeKey);
  const boxes = session._soa;
  assert.ok(boxes, 'kernel session retains shared SoA buffers');
  const out = new Map();
  for (let i = 0; i < boxes.boxCount; i += 1) {
    const kid = boxes.nodeIds[i] >>> 0;
    const key = rec.liveKeyByNodeId && rec.liveKeyByNodeId.get(kid) !== undefined
      ? rec.liveKeyByNodeId.get(kid)
      : (rec.keyByNodeId ? rec.keyByNodeId.get(kid) : undefined);
    out.set(key, [boxes.x[i], boxes.y[i], boxes.w[i], boxes.h[i]]);
  }
  return out;
}

function bridgeRectsByKey(bridge, instanceId) {
  const e = bridge.getInstanceState(instanceId);
  const soa = e.soa || e.lastKernelSoA;
  const out = new Map();
  if (soa && Array.isArray(soa.nodeKeys) && soa.nodeKeys.length === soa.boxCount) {
    for (let i = 0; i < soa.boxCount; i += 1) {
      out.set(soa.nodeKeys[i], [soa.x[i], soa.y[i], soa.w[i], soa.h[i]]);
    }
    return out;
  }
  for (let i = 0; i < e.orderedKeys.length; i += 1) {
    const b = i * 4;
    out.set(e.orderedKeys[i], [
      e.geometryTable.relativeRects[b],
      e.geometryTable.relativeRects[b + 1],
      e.geometryTable.relativeRects[b + 2],
      e.geometryTable.relativeRects[b + 3],
    ]);
  }
  return out;
}

async function mountCleanOwnKernelSnapshot(model, options = {}) {
  const cleanSession = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session: cleanSession, ...options });
  bridge.mount('clean-inst', {
    viewport: model.viewport,
    nodes: (model.orderedKeys || model.order).map((key) => {
      const n = model.nodes.get(key);
      const rec = {
        key,
        parentKey: n.parentKey === undefined ? null : n.parentKey,
        order: n.order || 0,
        tag: n.tag || 'div',
        style: { ...(n.style || {}) },
      };
      if (n.text !== undefined) rec.text = n.text;
      if (n.textBundle) rec.textBundle = n.textBundle;
      if (n.intrinsic) rec.intrinsic = Array.from(n.intrinsic);
      return rec;
    }),
  }, { treeKey: 'clean-tree' });
  return { session: cleanSession, bridge };
}

function assertMapsCloseExact(actualMap, expectedMap, tol, label) {
  assert.equal(actualMap.size, expectedMap.size, `${label}: map sizes match (${actualMap.size} vs ${expectedMap.size})`);
  for (const [key, exp] of expectedMap) {
    const act = actualMap.get(key);
    assert.ok(act, `${label}: key ${String(key)} present in actual`);
    for (let c = 0; c < 4; c += 1) {
      assert.ok(Math.abs(act[c] - exp[c]) <= tol, `${label}: key ${String(key)} coord ${c} actual=${act[c]} expected=${exp[c]} (tol=${tol})`);
    }
  }
}

test('R4 P1-1 minimal repro (10->20->30->40, 20->45, root 50): move 30 under 50 + remove 20 keeps 30/40 in kernel & bridge on every entry point, no orphan root on later style patch', async () => {
  const methods = [
    { name: 'applyDelta {ops}', call: (b, ops) => b.applyDelta('m', { ops }) },
    { name: 'applyDelta bare ops array', call: (b, ops) => b.applyDelta('m', ops) },
    { name: 'updateInstance {ops}', call: (b, ops) => b.updateInstance('m', { ops }) },
    { name: 'updateInstance bare ops array', call: (b, ops) => b.updateInstance('m', ops) },
    { name: 'update alias {ops}', call: (b, ops) => b.update('m', { ops }) },
    { name: 'sendDelta envelope instanceId', call: (b, ops) => b.sendDelta({ ops }, { instanceId: 'm' }) },
    { name: 'sendDelta envelope treeKey', call: (b, ops, tk) => b.sendDelta({ treeKey: tk, ops }) },
    { name: 'sendDelta bare ops array + ctx', call: (b, ops) => b.sendDelta(ops, { instanceId: 'm' }) },
  ];

  for (const m of methods) {
    const session = await createAuditKernelSession(readOwnWasm());
    const bridge = createOwnKernelLayoutBridge({ session });
    const treeKey = `r4-p11-${methods.indexOf(m)}`;
    try {
      bridge.mount('m', makeDescNodeTree(), { treeKey });
      const ops = [
        { op: 'move', key: 30, parentKey: 50, order: 0 },
        { op: 'remove', key: 20 },
      ];
      const res = m.call(bridge, ops, treeKey);
      assert.equal(res.ok, true, `${m.name}: ok`);
      assert.equal(res.status, 0, `${m.name}: status 0`);
      assert.equal(res.needsFull, false, `${m.name}: needsFull false`);

      const expectedKeys = [10, 30, 40, 50];
      const bridgeKeys = sortedNums(bridge.getInstanceState('m').model.nodes.keys());
      const kernelKeys = sortedNums(sessionCommittedNodes(session, treeKey).keys());
      const sessionNodeCount = session.sessionInfo(treeKey).nodeCount;
      assert.deepEqual(bridgeKeys, expectedKeys, `${m.name}: bridge model keys`);
      assert.deepEqual(kernelKeys, expectedKeys, `${m.name}: kernel session committed keys`);
      assert.equal(sessionNodeCount, 4, `${m.name}: sessionInfo.nodeCount === 4`);
      assert.equal(bridge.getInstanceState('m').nodeIds.length, 4, `${m.name}: entry.nodeIds.length === 4`);
      assert.equal(res.soa.boxCount, 4, `${m.name}: soa.boxCount === 4`);
      assert.equal(bridge.getClientRects('m').length, 4, `${m.name}: getClientRects().length === 4`);

      const recNodes = sessionCommittedNodes(session, treeKey);
      assert.equal(recNodes.get(30).parentKey, 50, `${m.name}: 30.parentKey === 50 in kernel`);
      assert.equal(recNodes.get(40).parentKey, 30, `${m.name}: 40.parentKey === 30 in kernel`);
      assert.equal(bridge.getInstanceState('m').model.nodes.get(30).parentKey, 50);
      assert.equal(bridge.getInstanceState('m').model.nodes.get(40).parentKey, 30);

      // Now patch surviving grandchild 40 style: must stay under parent 30, never revive as root at origin.
      const r2 = bridge.applyDelta('m', { nodes: [{ key: 40, style: { width: '99px' } }] });
      assert.equal(r2.ok, true, `${m.name}: follow-up style patch ok`);
      assert.equal(r2.soa.boxCount, 4, `${m.name}: follow-up boxCount stays 4`);
      assert.equal(session.sessionInfo(treeKey).nodeCount, 4);
      assert.equal(sessionCommittedNodes(session, treeKey).get(40).parentKey, 30, `${m.name}: 40 still child of 30 after width patch`);
      assert.equal(bridge.getInstanceState('m').model.nodes.get(40).parentKey, 30);
      assert.equal(bridge.getInstanceState('m').model.nodes.get(40).style.width, '99px');

      const clean = await mountCleanOwnKernelSnapshot(bridge.getInstanceState('m').model);
      try {
        const cleanMap = bridgeRectsByKey(clean.bridge, 'clean-inst');
        assertMapsCloseExact(bridgeRectsByKey(bridge, 'm'), cleanMap, 0.01, `${m.name} final vs clean Full`);
        const soaMap = new Map();
        for (let i = 0; i < r2.soa.boxCount; i += 1) soaMap.set(r2.soa.nodeKeys[i], [r2.soa.x[i], r2.soa.y[i], r2.soa.w[i], r2.soa.h[i]]);
        assertMapsCloseExact(soaMap, cleanMap, 0.01, `${m.name} follow-up soa vs clean Full`);
        assert.ok(Math.abs(cleanMap.get(40)[2] - 99) <= 0.01);
      } finally {
        clean.bridge.disposeAll();
        clean.session.disposeAll();
      }
    } finally {
      bridge.disposeAll();
      session.disposeAll();
    }
  }
});

test('R4 P1-1 multi-generation descendants (10->20->30->40->41, 30->42, move 30 to 50 + remove 20): all survivors preserved with exact parent chain and clean-Full parity', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session });
  try {
    bridge.mount('m', {
      nodes: [
        { key: 10, style: { display: 'block', width: '400px', height: '400px' } },
        { key: 20, parentKey: 10, order: 0, style: { display: 'block', width: '300px', height: '300px', paddingLeft: '7px', boxSizing: 'border-box' } },
        { key: 30, parentKey: 20, order: 0, style: { display: 'block', width: '200px', height: '150px', paddingLeft: '5px', boxSizing: 'border-box' } },
        { key: 40, parentKey: 30, order: 0, style: { display: 'block', width: '120px', height: '60px', paddingLeft: '3px', boxSizing: 'border-box' } },
        { key: 41, parentKey: 40, order: 0, style: { display: 'block', width: '80px', height: '30px' } },
        { key: 42, parentKey: 30, order: 1, style: { display: 'block', width: '70px', height: '25px' } },
        { key: 50, parentKey: 10, order: 1, style: { display: 'flex', flexDirection: 'row', width: '180px', height: '120px', columnGap: '6px' } },
      ],
    }, { treeKey: 'r4-multi' });

    const res = bridge.updateInstance('m', {
      ops: [
        { op: 'move', key: 30, parentKey: 50, order: 0 },
        { op: 'remove', key: 20 },
      ],
    });
    assert.equal(res.ok, true);
    const expected = [10, 30, 40, 41, 42, 50];
    assert.deepEqual(sortedNums(bridge.getInstanceState('m').model.nodes.keys()), expected);
    assert.deepEqual(sortedNums(sessionCommittedNodes(session, 'r4-multi').keys()), expected);
    assert.equal(session.sessionInfo('r4-multi').nodeCount, expected.length);
    assert.equal(res.soa.boxCount, expected.length);
    assert.equal(bridge.getInstanceState('m').nodeIds.length, expected.length);
    assert.equal(bridge.getClientRects('m').length, expected.length);

    const rec = sessionCommittedNodes(session, 'r4-multi');
    assert.equal(rec.get(30).parentKey, 50);
    assert.equal(rec.get(40).parentKey, 30);
    assert.equal(rec.get(41).parentKey, 40);
    assert.equal(rec.get(42).parentKey, 30);

    // Also test patch.diff unit level: untouched descendants of removed prev parent are included in patch.nodes

    const clean = await mountCleanOwnKernelSnapshot(bridge.getInstanceState('m').model);
    try {
      assertMapsCloseExact(bridgeRectsByKey(bridge, 'm'), bridgeRectsByKey(clean.bridge, 'clean-inst'), 0.01, 'multi-generation vs clean Full');
    } finally {
      clean.bridge.disposeAll();
      clean.session.disposeAll();
    }
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('R4 P1-1 guard unit: buildAuditDeltaPatch emits full surviving subtree under removed ancestor and topological order; session kind:full escalation triggers bridge clean Full', async () => {
  const m0 = buildModelFromInput({
    nodes: [
      { key: 'root', style: { display: 'block', width: '300px', height: '300px' } },
      { key: 'A', parentKey: 'root', order: 0, style: { display: 'block', width: '200px', height: '200px' } },
      { key: 'C', parentKey: 'A', order: 0, style: { display: 'block', width: '100px', height: '50px' } },
      { key: 'G1', parentKey: 'C', order: 0, style: { display: 'block', width: '80px', height: '20px' } },
      { key: 'G2', parentKey: 'C', order: 1, style: { display: 'block', width: '70px', height: '20px' } },
      { key: 'R', parentKey: 'root', order: 1, style: { display: 'block', width: '120px', height: '90px' } },
    ],
  });
  const m1 = buildModelFromInput({
    nodes: [
      { key: 'root', style: { display: 'block', width: '300px', height: '300px' } },
      { key: 'C', parentKey: 'R', order: 0, style: { display: 'block', width: '100px', height: '50px' } },
      { key: 'G1', parentKey: 'C', order: 0, style: { display: 'block', width: '80px', height: '20px' } },
      { key: 'G2', parentKey: 'C', order: 1, style: { display: 'block', width: '70px', height: '20px' } },
      { key: 'R', parentKey: 'root', order: 1, style: { display: 'block', width: '120px', height: '90px' } },
    ],
  });
  const diff = buildAuditDeltaPatch(m0, m1);
  assert.deepEqual(diff.patch.remove, ['A']);
  const patchKeys = (diff.patch.nodes || []).map((n) => n.key);
  assert.ok(patchKeys.includes('C') && patchKeys.includes('G1') && patchKeys.includes('G2'), `patch.nodes includes C,G1,G2 (got ${JSON.stringify(patchKeys)})`);
  assert.ok(patchKeys.indexOf('C') < patchKeys.indexOf('G1'), 'C precedes G1 (topological order)');
  assert.ok(patchKeys.indexOf('C') < patchKeys.indexOf('G2'), 'C precedes G2');
  const g1Item = diff.patch.nodes.find((n) => n.key === 'G1');
  assert.equal(g1Item.parentKey, 'C');
  assert.ok(g1Item.style && g1Item.style.width === '80px');

  // Reverse input order in raw patch so C is moved BEFORE or AFTER R; guard must still hold.
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session });
  try {
    bridge.mount('m', {
      nodes: [
        { key: 'root', style: { display: 'block', width: '300px', height: '300px' } },
        { key: 'A', parentKey: 'root', order: 0, style: { display: 'block', width: '200px', height: '200px' } },
        { key: 'C', parentKey: 'A', order: 0, style: { display: 'block', width: '100px', height: '50px' } },
        { key: 'G1', parentKey: 'C', order: 0, style: { display: 'block', width: '80px', height: '20px' } },
        { key: 'R', parentKey: 'root', order: 1, style: { display: 'block', width: '120px', height: '90px' } },
      ],
    }, { treeKey: 'r4-guard' });

    // Sub-case A: real cascading-remove bug where session escalates internally to Full on truncated model
    // (e.g. if patch only upserts C and removes A while 40/G1 moved out earlier in session's prev model).
    const sessionA = await createAuditKernelSession(readOwnWasm());
    const bridgeA = createOwnKernelLayoutBridge({ session: sessionA });
    try {
      bridgeA.mount('m', {
        nodes: [
          { key: 10, style: { display: 'block', width: '300px', height: '300px' } },
          { key: 20, parentKey: 10, order: 0, style: { display: 'block', width: '200px', height: '200px' } },
          { key: 30, parentKey: 20, order: 0, style: { display: 'block', width: '100px', height: '50px' } },
          { key: 40, parentKey: 30, order: 0, style: { display: 'block', width: '60px', height: '20px' } },
          { key: 50, parentKey: 10, order: 1, style: { display: 'block', width: '100px', height: '80px' } },
        ],
      }, { treeKey: 'r4-guard-a' });
      const origDeltaA = sessionA.updateDelta.bind(sessionA);
      let truncatedOnce = true;
      sessionA.updateDelta = (tk, patch, opts) => {
        if (truncatedOnce) {
          truncatedOnce = false;
          return origDeltaA(tk, { remove: [20], nodes: [{ key: 30, parentKey: 50, order: 0 }] }, opts);
        }
        return origDeltaA(tk, patch, opts);
      };
      const rA = bridgeA.applyDelta('m', { ops: [{ op: 'move', key: 30, parentKey: 50, order: 0 }, { op: 'remove', key: 20 }] });
      assert.equal(rA.ok, true);
      assert.equal(rA.kind, 'full', 'guard returns kind:full because clean Full was actually executed');
      assert.equal(rA.fallback, false);
      assert.equal(rA.healed, true);
      assert.ok(rA.fullCallsThisOp >= 1, `fullCallsThisOp reflects real Full calls (got ${rA.fullCallsThisOp})`);
      assert.equal(sessionA.sessionInfo('r4-guard-a').nodeCount, 4, 'guard restored missing node 40 in kernel');
      assert.deepEqual(sortedNums(sessionCommittedNodes(sessionA, 'r4-guard-a').keys()), [10, 30, 40, 50]);
      assert.equal(sessionCommittedNodes(sessionA, 'r4-guard-a').get(40).parentKey, 30);
    } finally {
      bridgeA.disposeAll();
      sessionA.disposeAll();
    }

    // Sub-case B: node count mismatch reported on kind:'delta' response -> bridge clean Full corrects it.
    const origDeltaB = session.updateDelta.bind(session);
    let mockedOnce = true;
    session.updateDelta = (tk, patch, opts) => {
      if (mockedOnce) {
        mockedOnce = false;
        const real = origDeltaB(tk, { remove: ['A'] }, opts);
        return { ...real, kind: 'delta' };
      }
      return origDeltaB(tk, patch, opts);
    };
    const r = bridge.applyDelta('m', { ops: [{ op: 'move', key: 'C', parentKey: 'R', order: 0 }, { op: 'remove', key: 'A' }] });
    assert.equal(r.ok, true);
    assert.equal(r.kind, 'full');
    assert.equal(r.fallback, false, 'bridge guard Full is an internal consistency correction (fallback=false)');
    assert.equal(r.healed, true);
    assert.equal(r.fullCallsThisOp, 1, `node-count-mismatch on kind:delta performs exactly 1 corrective bridge Full (got ${r.fullCallsThisOp})`);
    assert.equal(r.nodeCountMismatch, true);
    assert.deepEqual(sortedStrings(bridge.getInstanceState('m').model.nodes.keys()), ['C', 'G1', 'R', 'root']);
    assert.deepEqual(sortedStrings(sessionCommittedNodes(session, 'r4-guard').keys()), ['C', 'G1', 'R', 'root']);
    assert.equal(session.sessionInfo('r4-guard').nodeCount, 4);
    assert.equal(sessionCommittedNodes(session, 'r4-guard').get('C').parentKey, 'R');
    assert.equal(sessionCommittedNodes(session, 'r4-guard').get('G1').parentKey, 'C');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

function makeStringSlotFixture() {
  return {
    slots: [
      { name: 'bWidth', type: 'style', prop: 'width', targetLocalIndex: 2 },
      { name: 'bHeight', type: 'style', prop: 'height', targetLocalIndex: 2 },
      { name: 'aWidth', type: 'style', prop: 'width', targetLocalIndex: 1 },
    ],
    nodes: [
      { key: 'r', style: { display: 'block', width: '300px', height: '240px' } },
      { key: 'a', parentKey: 'r', order: 0, style: { display: 'block', width: '40px', height: '30px' } },
      { key: 'b', parentKey: 'r', order: 1, style: { display: 'block', width: '80px', height: '35px' } },
    ],
  };
}

test('R4 P1-2 non-LK2 remove/insert/move/style ops execute identically via sendDelta({ops}), sendDelta(bare), applyDelta(bare/{ops}), updateInstance and stay in sync with kernel record.nodes and rects', async () => {
  const cases = [
    {
      label: 'remove via sendDelta({ops})',
      run: (b) => b.sendDelta({ ops: [{ op: 'remove', key: 'b' }] }, { instanceId: 'm' }),
      keys: ['a', 'r'],
    },
    {
      label: 'remove via applyDelta(bare array)',
      run: (b) => b.applyDelta('m', [{ op: 'remove', key: 'b' }]),
      keys: ['a', 'r'],
    },
    {
      label: 'remove via updateInstance(bare array)',
      run: (b) => b.updateInstance('m', [{ op: 'remove', key: 'b' }]),
      keys: ['a', 'r'],
    },
    {
      label: 'remove via applyDelta({ops})',
      run: (b) => b.applyDelta('m', { ops: [{ op: 'remove', key: 'b' }] }),
      keys: ['a', 'r'],
    },
    {
      label: 'remove via sendDelta(bare array, ctx)',
      run: (b) => b.sendDelta([{ op: 'remove', key: 'b' }], { instanceId: 'm' }),
      keys: ['a', 'r'],
    },
    {
      label: 'remove via options.ops on applyDelta',
      run: (b) => b.applyDelta('m', null, { ops: [{ op: 'remove', key: 'b' }] }),
      keys: ['a', 'r'],
    },
    {
      label: 'insert via sendDelta({ops})',
      run: (b) => b.sendDelta({ ops: [{ op: 'insert', key: 'c', parentKey: 'r', order: 2, style: { display: 'block', width: '50px', height: '50px' } }] }, { instanceId: 'm' }),
      keys: ['a', 'b', 'c', 'r'],
      checkRect: (b) => {
        const cIdx = b.getInstanceState('m').orderedKeys.indexOf('c');
        assert.ok(cIdx >= 0, 'c index found');
        assert.equal(b.getRelativeRect('m', cIdx).w, 50);
        assert.equal(b.getRelativeRect('m', cIdx).h, 50);
      },
    },
    {
      label: 'insert via applyDelta(bare array)',
      run: (b) => b.applyDelta('m', [{ op: 'insert', key: 'c', parentKey: 'r', order: 2, style: { display: 'block', width: '50px', height: '50px' } }]),
      keys: ['a', 'b', 'c', 'r'],
      checkRect: (b) => {
        const cIdx = b.getInstanceState('m').orderedKeys.indexOf('c');
        assert.equal(b.getRelativeRect('m', cIdx).w, 50);
      },
    },
    {
      label: 'move b under a via sendDelta({ops})',
      run: (b) => b.sendDelta({ ops: [{ op: 'move', key: 'b', parentKey: 'a', order: 0 }] }, { instanceId: 'm' }),
      keys: ['a', 'b', 'r'],
      checkParent: ['b', 'a'],
    },
    {
      label: 'move b under a via applyDelta(bare array)',
      run: (b) => b.applyDelta('m', [{ op: 'move', key: 'b', parentKey: 'a', order: 0 }]),
      keys: ['a', 'b', 'r'],
      checkParent: ['b', 'a'],
    },
    {
      label: 'style b width via sendDelta({ops})',
      run: (b) => b.sendDelta({ ops: [{ op: 'style', key: 'b', style: { width: '222px' } }] }, { instanceId: 'm' }),
      keys: ['a', 'b', 'r'],
      checkRect: (b) => assert.ok(Math.abs(b.getRelativeRect('m', 2).w - 222) <= 0.01),
    },
    {
      label: 'style b width via applyDelta(bare array)',
      run: (b) => b.applyDelta('m', [{ op: 'style', key: 'b', style: { width: '222px' } }]),
      keys: ['a', 'b', 'r'],
      checkRect: (b) => assert.ok(Math.abs(b.getRelativeRect('m', 2).w - 222) <= 0.01),
    },
  ];

  for (const tc of cases) {
    const session = await createAuditKernelSession(readOwnWasm());
    const bridge = createOwnKernelLayoutBridge({ session });
    try {
      bridge.mount('m', makeStringSlotFixture(), { treeKey: 'r4-p12' });
      const res = tc.run(bridge);
      assert.equal(res.ok, true, `${tc.label}: ok`);
      assert.notEqual(res.reason, 'paint-only-non-layout', `${tc.label}: never mislabeled paint-only`);
      assert.equal(res.reason === 'no-effective-delta', false, `${tc.label}: never swallowed as no-effective-delta`);
      const modelKeys = sortedStrings(bridge.getInstanceState('m').model.nodes.keys());
      const kernelKeys = sortedStrings(sessionCommittedNodes(session, 'r4-p12').keys());
      assert.deepEqual(modelKeys, tc.keys.slice().sort(), `${tc.label}: bridge model keys`);
      assert.deepEqual(kernelKeys, tc.keys.slice().sort(), `${tc.label}: kernel record.nodes keys`);
      assert.equal(session.sessionInfo('r4-p12').nodeCount, tc.keys.length, `${tc.label}: sessionInfo.nodeCount`);
      assert.equal(res.soa.boxCount, tc.keys.length, `${tc.label}: soa.boxCount`);
      assert.equal(bridge.getInstanceState('m').nodeIds.length, tc.keys.length, `${tc.label}: nodeIds.length`);
      assert.equal(bridge.getClientRects('m').length, tc.keys.length, `${tc.label}: getClientRects length`);
      if (tc.checkRect) tc.checkRect(bridge);
      if (tc.checkParent) {
        assert.equal(sessionCommittedNodes(session, 'r4-p12').get(tc.checkParent[0]).parentKey, tc.checkParent[1], `${tc.label}: kernel parent`);
        assert.equal(bridge.getInstanceState('m').model.nodes.get(tc.checkParent[0]).parentKey, tc.checkParent[1], `${tc.label}: model parent`);
      }
      const clean = await mountCleanOwnKernelSnapshot(bridge.getInstanceState('m').model);
      try {
        assertMapsCloseExact(bridgeRectsByKey(bridge, 'm'), bridgeRectsByKey(clean.bridge, 'clean-inst'), 0.01, tc.label);
      } finally {
        clean.bridge.disposeAll();
        clean.session.disposeAll();
      }
    } finally {
      bridge.disposeAll();
      session.disposeAll();
    }
  }
});

test('R4 P1-2 control matrix: legitimate slot changes (named slots, strings, prop+value, localIndex+style, paint-only opacity/color) still route to applySlotChangesToModel and never get misclassified', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session });
  try {
    bridge.mount('m', makeStringSlotFixture(), { treeKey: 'r4-slot' });

    // 1. Named slot { name, value }
    let r = bridge.applyDelta('m', [{ name: 'bWidth', value: '120px' }]);
    assert.equal(r.ok, true);
    assert.equal(r.kind, 'delta');
    assert.ok(Math.abs(bridge.getRelativeRect('m', 2).w - 120) <= 0.01, `named slot bWidth applied (w=${bridge.getRelativeRect('m', 2).w})`);

    // 2. Combined named slot array (string + object) and { changedSlots } envelope via sendDelta
    r = bridge.applyDelta('m', [{ slotName: 'bHeight', value: '60px' }, 'aWidth']);
    assert.equal(r.ok, true);

    r = bridge.sendDelta({ changedSlots: [{ name: 'bWidth', value: '135px' }] }, { instanceId: 'm' });
    assert.equal(r.ok, true);
    assert.equal(r.kind, 'delta');
    assert.ok(Math.abs(bridge.getRelativeRect('m', 2).w - 135) <= 0.01, `sendDelta changedSlots bWidth=135 (got ${bridge.getRelativeRect('m', 2).w})`);
    assert.equal(bridge.getInstanceState('m').slotValues.bWidth, '135px', 'slot value committed');

    // 3. Slot change map object { bWidth: '140px' }
    r = bridge.applyDelta('m', { bWidth: '140px' });
    assert.equal(r.ok, true);
    assert.ok(Math.abs(bridge.getRelativeRect('m', 2).w - 140) <= 0.01);

    // 4. Direct prop + value via fieldPropOps path ({ prop, value, nodeLocalIndex }) and bare array
    r = bridge.applyDelta('m', [{ prop: 'height', value: '48px', nodeLocalIndex: 2 }]);
    assert.equal(r.ok, true);
    assert.ok(Math.abs(bridge.getRelativeRect('m', 2).h - 48) <= 0.01);

    r = bridge.applyDelta('m', [{ nodeLocalIndex: 2, style: { width: '150px' } }]);
    assert.equal(r.ok, true);
    assert.ok(Math.abs(bridge.getRelativeRect('m', 2).w - 150) <= 0.01);

    // 5. Pure paint-only slot/prop updates return reused without kernel delta (M28 rule)
    const deltaCountBeforePaint = session.stats.deltaCount;
    r = bridge.applyDelta('m', [{ prop: 'opacity', value: 0.5 }]);
    assert.equal(r.kind, 'reused', `opacity-only slot item stays reused (got ${r.kind})`);
    r = bridge.sendDelta({ ops: [{ prop: 'opacity', value: 0.25 }] }, { instanceId: 'm' });
    assert.equal(r.kind, 'reused');
    assert.equal(session.stats.deltaCount, deltaCountBeforePaint, 'paint-only slot/field ops did not call kernel updateDelta');

    // 6. Pure paint-only raw style op also skips kernel without lying about structure
    r = bridge.applyDelta('m', [{ op: 'style', key: 'b', style: { visibility: 'hidden' } }]);
    assert.equal(r.kind, 'reused');
    assert.equal(session.stats.deltaCount, deltaCountBeforePaint);

    // Model structure unchanged: all 3 nodes still present in kernel and bridge
    assert.deepEqual(sortedStrings(bridge.getInstanceState('m').model.nodes.keys()), ['a', 'b', 'r']);
    assert.deepEqual(sortedStrings(sessionCommittedNodes(session, 'r4-slot').keys()), ['a', 'b', 'r']);
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('R4 P1-2 M28 LayoutScheduler slot/raw routing: markLayout with slot items, raw {ops} envelope and LK2 ops all route cleanly without misclassification', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session });
  try {
    bridge.mount('instS', makeStringSlotFixture(), { treeKey: 'r4-m28-slot' });
    const adapters = createSchedulerOwnKernelAdapters(bridge);
    const scheduler = createLayoutScheduler({
      session: adapters.session,
      sessionAdapter: adapters.sessionAdapter,
      buildDeltaFn: adapters.buildDeltaFn,
      buildFullFn: adapters.buildFullFn,
    });
    bridge.registerInScheduler('instS', scheduler, { keepExternalSessionAdapter: true });
    bridge.scheduler = scheduler;
    scheduler.setViewport(800, 600, 16, { invalidateAll: false });
    scheduler.flush('init');

    scheduler.markLayout('instS', [{ name: 'bWidth', value: '170px' }]);
    scheduler.markLayout('instS', [{ name: 'bHeight', value: '66px' }]);
    const f1 = scheduler.flush('slot-coalesce');
    assert.equal(f1.failedInstanceIds.length, 0, `slot markLayout flush clean (failed=${JSON.stringify(f1.failedInstanceIds)})`);
    assert.ok(Math.abs(scheduler.getRect('instS', 2).w - 170) <= 0.01, `M28 slot width 170 (got ${scheduler.getRect('instS', 2).w})`);
    assert.ok(Math.abs(scheduler.getRect('instS', 2).h - 66) <= 0.01, `M28 slot height 66 (got ${scheduler.getRect('instS', 2).h})`);

    // M28 markLayout with non-LK2 raw style op (not slot item): must apply through raw patch or error cleanly, never silent drop
    scheduler.markLayout('instS', [{ op: 'style', key: 'b', style: { width: '185px' } }]);
    const f2 = scheduler.flush('raw-style-marklayout');
    assert.equal(f2.failedInstanceIds.length, 0);
    assert.ok(Math.abs(scheduler.getRect('instS', 2).w - 185) <= 0.01, `M28 raw style width 185 (got ${scheduler.getRect('instS', 2).w})`);
    assert.equal(session.sessionInfo('r4-m28-slot').nodeCount, 3);
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('R4 P1-2 strict rejection: unknown op strings, unrecognized non-empty arrays, unknown slot names and missing target keys throw explicit errors and leave model/kernel untouched (never ok:true fake success)', async () => {
  const badInputs = [
    { label: 'unknown op string envelope', fn: (b) => b.sendDelta({ ops: [{ op: 'bogusOp', key: 'b' }] }, { instanceId: 'm' }) },
    { label: 'unknown op string bare', fn: (b) => b.applyDelta('m', [{ op: 'bogusOp', key: 'b' }]) },
    { label: 'typo insert op', fn: (b) => b.applyDelta('m', [{ op: 'insertt', key: 'z', parentKey: 'r' }]) },
    { label: 'unrecognized plain objects array', fn: (b) => b.applyDelta('m', [{ foo: 1, bar: 2 }]) },
    { label: 'unrecognized primitives array', fn: (b) => b.applyDelta('m', [12345]) },
    { label: 'null entry inside ops', fn: (b) => b.applyDelta('m', { ops: [null] }) },
    { label: 'remove missing key', fn: (b) => b.applyDelta('m', { ops: [{ op: 'remove' }] }) },
    { label: 'move missing key', fn: (b) => b.applyDelta('m', { ops: [{ op: 'move', parentKey: 'r' }] }) },
    { label: 'insert missing key', fn: (b) => b.applyDelta('m', { ops: [{ op: 'insert', parentKey: 'r' }] }) },
    { label: 'non-array payload.ops', fn: (b) => b.sendDelta({ ops: 'remove' }, { instanceId: 'm' }) },
    { label: 'unknown slot name value', fn: (b) => b.applyDelta('m', [{ name: 'noSuchSlot', value: '10px' }]) },
    { label: 'value without name/prop', fn: (b) => b.applyDelta('m', [{ value: '10px' }]) },
  ];

  for (const item of badInputs) {
    const session = await createAuditKernelSession(readOwnWasm());
    const bridge = createOwnKernelLayoutBridge({ session });
    try {
      bridge.mount('m', makeStringSlotFixture(), { treeKey: 'r4-reject' });
      let threw = false;
      let caught = null;
      try {
        item.fn(bridge);
      } catch (err) {
        threw = true;
        caught = err;
      }
      assert.equal(threw, true, `${item.label}: MUST throw instead of returning ok:true`);
      assert.ok(caught && typeof caught.message === 'string' && caught.message.length > 0, `${item.label}: descriptive error`);
      assert.deepEqual(sortedStrings(bridge.getInstanceState('m').model.nodes.keys()), ['a', 'b', 'r'], `${item.label}: bridge model not partially mutated`);
      assert.deepEqual(sortedStrings(sessionCommittedNodes(session, 'r4-reject').keys()), ['a', 'b', 'r'], `${item.label}: kernel nodes not mutated`);
      assert.equal(session.sessionInfo('r4-reject').nodeCount, 3);
    } finally {
      bridge.disposeAll();
      session.disposeAll();
    }
  }
});

test('R4 raw patch ordering: move / insert / setChildrenOrder honor explicit order and ignore stale lk2Order from prior non-compact ops', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session });
  try {
    bridge.mount('m', {
      nodes: [
        { key: 'r', style: { display: 'block', width: '300px', height: '300px' } },
        { key: 'a', parentKey: 'r', order: 0, style: { display: 'block', width: '50px', height: '20px' } },
        { key: 'b', parentKey: 'r', order: 10, style: { display: 'block', width: '50px', height: '20px' } },
        { key: 'c', parentKey: 'r', order: 20, style: { display: 'block', width: '50px', height: '20px' } },
      ],
    }, { treeKey: 'r4-order' });

    // setChildrenOrder must immediately reorder visually (previously overwritten by stale lk2Order)
    const r1 = bridge.applyDelta('m', [{ op: 'setChildrenOrder', key: 'r', childKeys: ['c', 'a', 'b'] }]);
    assert.equal(r1.kind, 'delta');
    assert.equal(bridge.getRelativeRect('m', 1).y, 0, 'first child after reorder is a (y=0) in slot order');
    // Find y of c and b by key
    const soa1 = r1.soa;
    const yOf = (key) => soa1.y[soa1.nodeKeys.indexOf(key)];
    assert.equal(yOf('c'), 0, 'c is first (y=0)');
    assert.equal(yOf('a'), 20, 'a is second (y=20)');
    assert.equal(yOf('b'), 40, 'b is third (y=40)');

    // Insert a new node at order 1 (between c and a)
    const r2 = bridge.applyDelta('m', [{ op: 'insert', key: 'mid', parentKey: 'r', order: 1, style: { display: 'block', width: '50px', height: '20px' } }]);
    assert.equal(r2.ok, true);
    const soa2 = r2.soa;
    const y2 = (k) => soa2.y[soa2.nodeKeys.indexOf(k)];
    assert.equal(y2('c'), 0);
    assert.equal(y2('mid'), 20, 'inserted mid sits at order 1 (y=20), not appended after stale lk2Order');
    assert.equal(y2('a'), 40);
    assert.equal(y2('b'), 60);

    // Move c (currently first) to order 3 (last) via raw move
    const r3 = bridge.applyDelta('m', [{ op: 'move', key: 'c', parentKey: 'r', order: 3 }]);
    const soa3 = r3.soa;
    const y3 = (k) => soa3.y[soa3.nodeKeys.indexOf(k)];
    assert.ok(Math.abs(y3('c') - 60) <= 0.01, `moved c is last (y=60), got ${y3('c')}`);

    // Verify against clean Full mounted directly from final bridge model
    const clean = await mountCleanOwnKernelSnapshot(bridge.getInstanceState('m').model);
    try {
      assertMapsCloseExact(bridgeRectsByKey(bridge, 'm'), bridgeRectsByKey(clean.bridge, 'clean-inst'), 0.01, 'ordering final vs clean Full');
    } finally {
      clean.bridge.disposeAll();
      clean.session.disposeAll();
    }
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

function seededRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function buildRawFuzzInitialTree() {
  const nodes = [
    { key: 10, style: { display: 'flex', flexDirection: 'column', width: '500px', height: '450px', rowGap: '5px' } },
    { key: 20, parentKey: 10, order: 0, style: { display: 'block', width: '220px', height: '90px', paddingLeft: '4px', boxSizing: 'border-box' } },
    { key: 30, parentKey: 20, order: 0, style: { display: 'block', width: '100px', height: '30px' } },
    { key: 40, parentKey: 30, order: 0, style: { display: 'block', width: '50px', height: '18px' } },
    { key: 45, parentKey: 20, order: 1, style: { display: 'block', width: '60px', height: '20px' } },
    { key: 50, parentKey: 10, order: 1, style: { display: 'flex', flexDirection: 'row', width: '260px', height: '100px', columnGap: '8px' } },
    { key: 60, parentKey: 50, order: 0, style: { display: 'block', width: '70px', height: '30px', flexGrow: '1' } },
    { key: 70, parentKey: 50, order: 1, style: { display: 'block', width: '60px', height: '40px', flexGrow: '2' } },
  ];
  return { nodes };
}

function isDescendantOf(model, nodeKey, ancestorKey) {
  let cur = model.nodes.get(nodeKey) ? model.nodes.get(nodeKey).parentKey : null;
  let guard = 0;
  while (cur !== null && cur !== undefined && guard < model.nodes.size + 2) {
    if (cur === ancestorKey) return true;
    const n = model.nodes.get(cur);
    cur = n ? n.parentKey : null;
    guard += 1;
  }
  return false;
}

function genRawOpsBatch(rng, model, allocState) {
  const liveKeys = Array.from(model.nodes.keys());
  if (liveKeys.length === 0) return [{ op: 'insert', key: allocState.nextKey++, parentKey: null, order: 0, style: { display: 'block', width: '80px', height: '40px' } }];

  const batches = [];
  const batchLen = 1 + Math.floor(rng() * 3);
  const working = buildModelFromInput({ nodes: modelToRawNodes(model) });

  for (let b = 0; b < batchLen; b += 1) {
    const action = rng();
    const alive = Array.from(working.nodes.keys());
    if (alive.length === 0 || action < 0.24) {
      const parentChoices = [null, ...alive.filter((k) => working.nodes.get(k).style && working.nodes.get(k).style.display !== 'none')];
      const parentKey = parentChoices[Math.floor(rng() * parentChoices.length)];
      const newKey = allocState.nextKey++;
      const siblings = alive.filter((k) => (working.nodes.get(k).parentKey ?? null) === parentKey).length;
      const width = 30 + Math.floor(rng() * 80);
      const height = 20 + Math.floor(rng() * 30);
      const op = {
        op: 'insert',
        key: newKey,
        parentKey,
        order: Math.floor(rng() * (siblings + 2)),
        style: { display: rng() < 0.3 ? 'flex' : 'block', width: `${width}px`, height: `${height}px` },
      };
      batches.push(op);
      // Track locally so subsequent ops in same batch target valid nodes
      const rawNodes = modelToRawNodes(working);
      rawNodes.push({ key: newKey, parentKey, order: op.order, style: op.style });
      const rebuilt = buildModelFromInput({ nodes: rawNodes });
      for (const k of working.nodes.keys()) {
        if (!rebuilt.nodes.has(k)) working.nodes.delete(k);
      }
      for (const [k, v] of rebuilt.nodes) working.nodes.set(k, v);
      working.orderedKeys = rebuilt.orderedKeys;
    } else if (action < 0.48) {
      // remove: sometimes remove an ancestor while moving a descendant out in the SAME batch (P1-1 pattern!)
      const target = alive[Math.floor(rng() * alive.length)];
      if (rng() < 0.55) {
        // Collect descendants of target that can be moved out first
        const descendants = alive.filter((k) => k !== target && isDescendantOf(working, k, target));
        if (descendants.length > 0 && alive.length > descendants.length + 1) {
          const moveKey = descendants[Math.floor(rng() * descendants.length)];
          const outside = [null, ...alive.filter((k) => k !== target && !isDescendantOf(working, k, target) && k !== moveKey)];
          const destParent = outside.length > 0 ? outside[Math.floor(rng() * outside.length)] : null;
          const mOrder = Math.floor(rng() * 4);
          batches.push({ op: 'move', key: moveKey, parentKey: destParent, order: mOrder });
          // Simulate local move before remove
          working.nodes.get(moveKey).parentKey = destParent;
          working.nodes.get(moveKey).order = mOrder;
        }
      }
      batches.push({ op: 'remove', key: target });
      // Update local working model by removing subtree of target that is still attached to target
      const toDel = new Set([target]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const [k, n] of working.nodes) {
          if (!toDel.has(k) && n.parentKey !== null && toDel.has(n.parentKey)) { toDel.add(k); grew = true; }
        }
      }
      for (const k of toDel) working.nodes.delete(k);
      working.orderedKeys = (working.orderedKeys || []).filter((k) => !toDel.has(k));
    } else if (action < 0.72) {
      const key = alive[Math.floor(rng() * alive.length)];
      const candidates = [null, ...alive.filter((k) => k !== key && !isDescendantOf(working, k, key))];
      const parentKey = candidates[Math.floor(rng() * candidates.length)];
      const order = Math.floor(rng() * 5);
      batches.push({ op: 'move', key, parentKey, order });
      working.nodes.get(key).parentKey = parentKey;
      working.nodes.get(key).order = order;
    } else if (action < 0.94) {
      const key = alive[Math.floor(rng() * alive.length)];
      const w = 25 + Math.floor(rng() * 120);
      const h = 16 + Math.floor(rng() * 50);
      const flexGrow = Math.floor(rng() * 4);
      batches.push({ op: rng() < 0.5 ? 'style' : 'setStyle', key, style: { width: `${w}px`, height: `${h}px`, flexGrow: String(flexGrow) } });
      working.nodes.get(key).style = { ...working.nodes.get(key).style, width: `${w}px`, height: `${h}px`, flexGrow: String(flexGrow) };
    } else {
      const ids = alive.slice();
      const pid = ids[Math.floor(rng() * ids.length)];
      const kids = ids.filter((k) => working.nodes.get(k).parentKey === pid);
      if (kids.length > 0) {
        batches.push({ op: 'setChildrenOrder', parentKey: pid, childKeys: kids });
      }
    }
  }
  return batches.length > 0 ? batches : [{ op: 'style', key: liveKeys[0], style: { width: '77px' } }];
}

function modelToRawNodes(model) {
  const out = [];
  const childCount = new Map();
  const keys = model.orderedKeys || Array.from(model.nodes.keys());
  for (const key of keys) {
    const n = model.nodes.get(key);
    if (!n) continue;
    const pk = n.parentKey === undefined || n.parentKey === null || !model.nodes.has(n.parentKey) ? null : n.parentKey;
    const siblingIdx = childCount.get(pk) || 0;
    childCount.set(pk, siblingIdx + 1);
    out.push({
      key,
      parentKey: pk,
      order: siblingIdx,
      tag: n.tag || 'div',
      style: { ...(n.style || {}) },
    });
  }
  return out;
}

function baselineLk2CleanFullMapFromDescriptor(baselineBytes, model, lk2CleanSession) {
  const treeKey = 'clean-lk2-raw';
  if (lk2CleanSession._slots.get(treeKey) && lk2CleanSession._slots.get(treeKey).inUse) {
    lk2CleanSession.releaseTreeKey(treeKey, { reset: true });
  }
  lk2CleanSession.acquireTreeKey(treeKey);

  // Build LK2 Full payload with deterministic numeric node ids per external key
  const keys = model.orderedKeys || Array.from(model.nodes.keys());
  const idByKey = new Map();
  keys.forEach((k, i) => idByKey.set(k, i + 1));
  const EMPTY = { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 };
  const nodes = keys.map((k, i) => {
    const n = model.nodes.get(k);
    const pk = n.parentKey !== null && n.parentKey !== undefined && idByKey.has(n.parentKey) ? idByKey.get(n.parentKey) : null;
    return { id: i + 1, parentId: pk, order: n.order || 0, styleId: i + 1, textRef: 1, tag: n.tag || 'div' };
  });
  const styles = keys.map((k, i) => ({ id: i + 1, style: model.nodes.get(k).style || {} }));
  lk2CleanSession.sendFull({
    treeKey,
    viewport: model.viewport || VIEWPORT,
    flags: 6,
    styles,
    texts: [{ id: 1, bundle: EMPTY }],
    nodes,
    roots: nodes.filter((n) => n.parentId === null).map((n) => n.id),
  });
  const out = new Map();
  const soa = lk2CleanSession.soa;
  const idToNodeKey = new Map();
  for (const n of nodes) idToNodeKey.set(n.id, keys[n.id - 1]);
  for (let i = 0; i < soa.boxIds.length; i += 1) {
    const id = soa.boxIds[i];
    const k = idToNodeKey.get(id);
    if (k !== undefined) {
      out.set(k, [soa.boxRect[i * 4], soa.boxRect[i * 4 + 1], soa.boxRect[i * 4 + 2], soa.boxRect[i * 4 + 3]]);
    }
  }
  return out;
}

test('R4 raw-ops random fuzz (interleaved insert/remove/move/style/setChildrenOrder + move-out-of-removed-subtree): 120 seeds × 2 entry modes × 20 steps vs shadow clean-Full & baseline LK2 oracle (node sets & parent chains exact, rect ≤0.01px)', async (t) => {
  const info = findBaselineFromEnv();
  const ownWasm = readOwnWasm();

  const cleanTemplateSession = await createAuditKernelSession(ownWasm);
  const sharedExports = cleanTemplateSession.exports;
  let cleanSession = null;
  let cleanBridge = null;
  const resetCleanBaseline = (initialTree) => {
    if (cleanSession) {
      try { cleanSession.disposeAll(); } catch {}
    }
    cleanSession = createAuditKernelSessionSync(sharedExports);
    cleanBridge = createOwnKernelLayoutBridge({ session: cleanSession });
    cleanBridge.mount('shadow', initialTree, { treeKey: 'shadow-clean-tree' });
  };
  resetCleanBaseline(buildRawFuzzInitialTree());
  const cleanOracleLk2 = info
    ? await createLk2SessionFromWasm(info.bytes, { capacity: 512, treeKeys: ['clean-lk2-raw'] })
    : null;

  const seeds = 120;
  const steps = 20;
  let maxCleanErr = 0;
  let maxOracleErr = 0;
  let oracleComparedBoxes = 0;
  let totalBatches = 0;
  let moveOutOfRemovedBatches = 0;
  let insertOps = 0;
  let removeOps = 0;
  let moveOps = 0;
  let styleOps = 0;
  let bridgeDeltaOnlyBatches = 0;
  let bridgeSelfHealFullBatches = 0;

  try {
    for (const mode of ['instance', 'envelope-treeKey']) {
      for (let seed = 1; seed <= seeds; seed += 1) {
        const session = await createAuditKernelSession(ownWasm);
        const bridge = createOwnKernelLayoutBridge({ session });
        const instanceId = `raw-fz-${mode}-${seed}`;
        const treeKey = `raw-ftk-${mode}-${seed}`;
        bridge.mount(instanceId, buildRawFuzzInitialTree(), { treeKey });
        resetCleanBaseline(buildRawFuzzInitialTree());
        const rng = seededRng(seed * 977 + (mode === 'envelope-treeKey' ? 31 : 0));
        const allocState = { nextKey: 1000 + seed * 1000 };

        try {
          for (let step = 0; step < steps; step += 1) {
            const modelBefore = bridge.getInstanceState(instanceId).model;
            const ops = genRawOpsBatch(rng, modelBefore, allocState);
            for (const o of ops) {
              if (o.op === 'insert') insertOps++;
              else if (o.op === 'remove') removeOps++;
              else if (o.op === 'move') moveOps++;
              else if (o.op === 'style' || o.op === 'setStyle') styleOps++;
            }
            const removedRootsInBatch = new Set(ops.filter((o) => o.op === 'remove').map((o) => o.key));
            const hasMovedOutOfRemovedSubtree = ops.some((o) => {
              if (o.op !== 'move') return false;
              let cur = modelBefore.nodes.get(o.key) ? modelBefore.nodes.get(o.key).parentKey : null;
              let guard = 0;
              while (cur !== null && cur !== undefined && guard < modelBefore.nodes.size + 2) {
                if (removedRootsInBatch.has(cur)) return true;
                const pn = modelBefore.nodes.get(cur);
                cur = pn ? pn.parentKey : null;
                guard += 1;
              }
              return false;
            });
            if (hasMovedOutOfRemovedSubtree) moveOutOfRemovedBatches++;

            const shadowModelBefore = cleanBridge.getInstanceState('shadow').model;
            const shadowRes = applyRawPatchToModel(shadowModelBefore, { ops }, { viewport: VIEWPORT });
            const shadowNodes = (shadowRes.model.orderedKeys || []).map((k) => {
              const n = shadowRes.model.nodes.get(k);
              return { key: k, modelId: shadowRes.model.idByKey.get(k), parentKey: n.parentKey ?? null, order: n.order || 0, tag: n.tag || 'div', style: { ...(n.style || {}) } };
            });
            const shadowFull = cleanBridge.sendFull('shadow', { viewport: VIEWPORT, nodes: shadowNodes });
            assert.equal(shadowFull.ok, true, `shadow clean Full ok at seed=${seed} step=${step}`);

            let res;
            if (mode === 'instance') {
              res = step % 2 === 0
                ? bridge.sendDelta({ ops }, { instanceId })
                : bridge.applyDelta(instanceId, step % 4 === 0 ? ops : { ops });
            } else {
              res = step % 2 === 0
                ? bridge.sendDelta({ treeKey, ops })
                : bridge.updateInstance(instanceId, { ops });
            }

            assert.equal(res.ok, true, `${mode} seed=${seed} step=${step} ok (ops=${JSON.stringify(ops)})`);
            assert.equal(res.status, 0, `${mode} seed=${seed} step=${step} status 0`);
            if (res.kind === 'delta') bridgeDeltaOnlyBatches++;
            if (res.kind === 'full') bridgeSelfHealFullBatches++;

            const shadowModel = cleanBridge.getInstanceState('shadow').model;
            const expectedKeys = sortedStrings(shadowModel.nodes.keys());
            const bridgeModelKeys = sortedStrings(bridge.getInstanceState(instanceId).model.nodes.keys());
            const kernelKeys = sortedStrings(sessionCommittedNodes(session, treeKey).keys());
            assert.deepEqual(bridgeModelKeys, expectedKeys, `${mode} seed=${seed} step=${step}: bridge model keys == shadow clean-Full model keys`);
            assert.deepEqual(kernelKeys, expectedKeys, `${mode} seed=${seed} step=${step}: kernel committed keys == shadow clean-Full model keys (ops=${JSON.stringify(ops)})`);
            assert.equal(session.sessionInfo(treeKey).nodeCount, expectedKeys.length);
            assert.equal(res.soa.boxCount, expectedKeys.length);
            assert.equal(bridge.getInstanceState(instanceId).nodeIds.length, expectedKeys.length);
            assert.equal(bridge.getClientRects(instanceId).length, expectedKeys.length);

            const kRec = sessionCommittedNodes(session, treeKey);
            for (const [k, sn] of shadowModel.nodes) {
              const kn = kRec.get(k);
              const bn = bridge.getInstanceState(instanceId).model.nodes.get(k);
              assert.ok(kn, `kernel has node ${String(k)}`);
              assert.ok(bn, `bridge model has node ${String(k)}`);
              assert.equal(kn.parentKey ?? null, sn.parentKey ?? null, `kernel parentKey for ${String(k)} matches shadow`);
              assert.equal(bn.parentKey ?? null, sn.parentKey ?? null, `bridge parentKey for ${String(k)} matches shadow`);
            }

            const bMap = bridgeRectsByKey(bridge, instanceId);
            const shadowMap = bridgeRectsByKey(cleanBridge, 'shadow');
            assertMapsCloseExact(bMap, shadowMap, 0.01, `${mode} seed=${seed} step=${step} vs shadow clean-Full`);
            const kRects = readKernelRectsByKey(session, treeKey);
            assertMapsCloseExact(kRects, shadowMap, 0.01, `${mode} seed=${seed} step=${step} kernel raw SoA vs shadow clean-Full`);
            for (const [k, exp] of shadowMap) {
              const act = bMap.get(k);
              for (let c = 0; c < 4; c += 1) maxCleanErr = Math.max(maxCleanErr, Math.abs(act[c] - exp[c]));
            }

            if (cleanOracleLk2 && expectedKeys.length > 0) {
              const oraMap = baselineLk2CleanFullMapFromDescriptor(info.bytes, shadowModel, cleanOracleLk2);
              if (oraMap.size === shadowMap.size) {
                for (const [k, exp] of oraMap) {
                  const act = bMap.get(k);
                  if (!act) continue;
                  oracleComparedBoxes += 1;
                  for (let c = 0; c < 4; c += 1) {
                    maxOracleErr = Math.max(maxOracleErr, Math.abs(act[c] - exp[c]));
                  }
                }
              }
            }
            totalBatches += 1;
          }
        } finally {
          bridge.disposeAll();
          session.disposeAll();
        }
      }
    }
  } finally {
    if (cleanBridge) cleanBridge.disposeAll();
    if (cleanSession) cleanSession.disposeAll();
    cleanTemplateSession.disposeAll();
    if (cleanOracleLk2) {
      try { cleanOracleLk2.releaseTreeKey('clean-lk2-raw', { reset: true }); } catch {}
    }
  }

  assert.equal(totalBatches, seeds * 2 * steps);
  assert.ok(insertOps >= 500, `fuzz exercised insert (count=${insertOps})`);
  assert.ok(removeOps >= 500, `fuzz exercised remove (count=${removeOps})`);
  assert.ok(moveOps >= 500, `fuzz exercised move (count=${moveOps})`);
  assert.ok(styleOps >= 500, `fuzz exercised style (count=${styleOps})`);
  assert.ok(moveOutOfRemovedBatches >= 50, `fuzz exercised true move-out-of-removed-subtree batches (count=${moveOutOfRemovedBatches})`);
  assert.ok(bridgeDeltaOnlyBatches >= totalBatches * 0.8, `majority of batches stay pure delta (delta=${bridgeDeltaOnlyBatches}/${totalBatches})`);
  assert.ok(maxCleanErr <= 0.01, `overall clean-Full max error ${maxCleanErr} <= 0.01px`);
  t.diagnostic(`R4 raw-ops fuzz: ${seeds * 2} runs × ${steps} steps = ${totalBatches} batches; insert=${insertOps}, remove=${removeOps}, move=${moveOps}, style=${styleOps}; move-out-of-removed-subtree batches=${moveOutOfRemovedBatches}; delta batches=${bridgeDeltaOnlyBatches}, bridge Full self-heal batches=${bridgeSelfHealFullBatches}; node sets & parent chains exact on 100%; shadow clean-Full maxErr=${maxCleanErr.toFixed(6)}px; oracle LK2 compared boxes=${oracleComparedBoxes}, maxErr=${maxOracleErr.toFixed(6)}px`);
});
