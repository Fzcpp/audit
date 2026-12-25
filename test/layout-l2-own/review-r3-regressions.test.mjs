import test from 'node:test';
import assert from 'node:assert/strict';

import { createAuditKernelSession } from '../../kernel/session.mjs';
import { createLk2SessionFromWasm } from '../../src/lk2/session.mjs';
import { createLayoutScheduler } from '../../src/layout-scheduler/scheduler.mjs';
import {
  createOwnKernelLayoutBridge,
  createSchedulerOwnKernelAdapters,
} from '../../src/layout-l2-own/bridge.mjs';
import { buildAuditDeltaPatch, buildModelFromInput } from '../../src/layout-l2-own/descriptor.mjs';
import { readOwnWasm, findBaselineFromEnv, VIEWPORT } from './helpers.mjs';

const EMPTY = { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 };

// Reviewer R3 minimal fixture: Full nodes order [2,5,3,4,9] assigns internal kernelNodeIds
// 2->1, 5->2, 3->3, 4->4, 9->5, so surviving node key 9 has internal kernelNodeId 5 == removed child key 5.
function makeFiveNodeLk2Full() {
  return {
    viewport: VIEWPORT,
    flags: 6,
    styles: [
      { id: 1, style: { display: 'block', width: '100px', height: '50px' } },
      { id: 2, style: { display: 'block', width: '30px', height: '20px' } },
    ],
    texts: [{ id: 1, bundle: EMPTY }],
    nodes: [
      { id: 2, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' },
      { id: 5, parentId: 2, order: 0, styleId: 2, textRef: 1, tag: 'div' },
      { id: 3, parentId: null, order: 1, styleId: 1, textRef: 1, tag: 'div' },
      { id: 4, parentId: 3, order: 0, styleId: 2, textRef: 1, tag: 'div' },
      { id: 9, parentId: 3, order: 1, styleId: 2, textRef: 1, tag: 'div' },
    ],
    roots: [2, 3],
  };
}

// Clean-Full ground truth on baseline layout_kernel.wasm for the oracle LK2 session's current model state.
// Reuses a caller-provided `clean` Lk2Session (sendFull on the same treeKey) to avoid per-step wasm instantiation.
function baselineCleanFullMap(clean, oracleLk2, treeKey) {
  const slot = oracleLk2._slots.get(treeKey);
  const t = slot.tree;
  if (clean._slots.get('clean-map').inUse) clean.releaseTreeKey('clean-map', { reset: true });
  clean.acquireTreeKey('clean-map');
  clean.sendFull({
    treeKey: 'clean-map',
    viewport: VIEWPORT,
    flags: 6,
    styles: Array.from(t.styles, ([id, style]) => ({ id, style })),
    texts: Array.from(t.texts, ([id, bundle]) => ({ id, bundle })),
    nodes: Array.from(t.nodes.values()),
    roots: t.roots,
  });
  const out = new Map();
  const soa = clean.soa;
  for (let i = 0; i < soa.boxIds.length; i += 1) {
    if (soa.boxDirtyStamp[i] !== soa.frameStamp) continue;
    const id = soa.boxIds[i];
    if (!id || !t.nodes.has(id)) continue;
    out.set(id, [soa.boxRect[i * 4], soa.boxRect[i * 4 + 1], soa.boxRect[i * 4 + 2], soa.boxRect[i * 4 + 3]]);
  }
  assert.equal(out.size, soa.boxCount, `clean-Full collected ${out.size} live boxes === soa.boxCount ${soa.boxCount}`);
  return { map: out, state: t };
}

function kernelRecordOfBridge(bridge, instanceId) {
  const e = bridge.getInstanceState(instanceId);
  const sess = bridge.session;
  assert.ok(sess && sess._trees instanceof Map, 'bridge exposes real AuditKernelSession with _trees Map');
  const rec = sess._trees.get(e.treeKey);
  assert.ok(rec && rec.nodes instanceof Map, `kernel session has live committed tree record for ${e.treeKey}`);
  return rec;
}

function sessionNodesOfBridge(bridge, instanceId) {
  return kernelRecordOfBridge(bridge, instanceId).nodes;
}

function bridgeLiveRectsByExternalId(bridge, instanceId) {
  const e = bridge.getInstanceState(instanceId);
  const out = new Map();
  const soa = e.soa;
  for (let i = 0; i < soa.boxCount; i += 1) {
    const k = soa.nodeKeys[i];
    const numericId = e.model.idByKey.get(k);
    assert.notEqual(numericId, undefined, `soa.nodeKeys[${i}] (${String(k)}) maps to an external model ID`);
    out.set(Number(numericId), [soa.x[i], soa.y[i], soa.w[i], soa.h[i]]);
  }
  return out;
}

function assertKernelSessionMatchesModel(bridge, instanceId) {
  const e = bridge.getInstanceState(instanceId);
  const kernelKeys = Array.from(sessionNodesOfBridge(bridge, instanceId).keys());
  const modelKeys = Array.from(e.model.nodes.keys());
  assert.equal(kernelKeys.length, modelKeys.length, `kernel committed node count ${kernelKeys.length} === bridge model node count ${modelKeys.length}`);
  const kSet = new Set(kernelKeys);
  for (const k of modelKeys) assert.ok(kSet.has(k), `kernel committed session contains model key ${String(k)}`);
}

function assertBridgeMatchesOracleCleanFull(bridge, instanceId, oracleMap) {
  const e = bridge.getInstanceState(instanceId);
  assertKernelSessionMatchesModel(bridge, instanceId);
  const bridgeMap = bridgeLiveRectsByExternalId(bridge, instanceId);

  assert.equal(bridgeMap.size, oracleMap.size, `bridge live node count ${bridgeMap.size} === oracle clean-Full ${oracleMap.size}`);
  const soa = e.soa;
  assert.equal(new Set(soa.nodeKeys.slice(0, soa.boxCount)).size, soa.boxCount, 'soa.nodeKeys slots unique');
  for (const k of soa.nodeKeys.slice(0, soa.boxCount)) {
    assert.equal(e.model.nodes.has(k), true, `soa.nodeKeys entry ${String(k)} is a live model key`);
  }

  for (const [id, exp] of oracleMap) {
    assert.ok(bridgeMap.has(id), `oracle node ${id} is alive in bridge`);
    const act = bridgeMap.get(id);
    for (let c = 0; c < 4; c += 1) {
      assert.ok(Math.abs(act[c] - exp[c]) <= 0.05, `node ${id} comp[${c}] bridge=${act[c]} oracle=${exp[c]} (tol 0.05)`);
    }
  }
}

test('R3 P1-1 exact 5-node repro: RemoveSubtree of subtree root (2->5) never deletes sibling subtree node 9 — sendDelta, applyDelta, updateInstance', async () => {
  const info = findBaselineFromEnv();
  const ownWasm = readOwnWasm();
  const cleanOracle = info ? await createLk2SessionFromWasm(info.bytes, { capacity: 512, treeKeys: ['clean-map'] }) : null;

  for (let idx = 0; idx < 4; idx += 1) {
    const method = ['sendDelta', 'applyDelta', 'updateInstance', 'sendDeltaEnvelope'][idx];
    const session = await createAuditKernelSession(ownWasm);
    const bridge = createOwnKernelLayoutBridge({ session });
    const oracleTreeKey = `ora5-${idx}`;
    let oracle2 = null;
    const oracle = info ? await createLk2SessionFromWasm(info.bytes, { capacity: 256, treeKeys: [oracleTreeKey] }) : null;
    try {
      bridge.mount('m', makeFiveNodeLk2Full(), { treeKey: `r3-5node-${method}` });
      assert.equal(bridge.getClientRects('m').length, 5, `${method}: initial 5 boxes`);

      // Prove the exact collision precondition: surviving key 9's internal kernelNodeId equals removed child key 5:
      const recBefore = kernelRecordOfBridge(bridge, 'm');
      const internalIdOf9 = recBefore.nodeIdByKey.get(9);
      assert.equal(internalIdOf9, 5, `collision precondition: surviving key 9 has internal kernelNodeId ${internalIdOf9} === removed child external key 5`);
      assert.equal(recBefore.nodes.has(5), true, 'child key 5 initially present in kernel session');

      if (oracle) {
        oracle.sendFull({ ...makeFiveNodeLk2Full(), treeKey: oracleTreeKey });
        oracle.sendDelta({ treeKey: oracleTreeKey, viewport: VIEWPORT, ops: [{ op: 'RemoveSubtree', nodeId: 2 }] });
      }

      const rmOps = [{ op: 'RemoveSubtree', nodeId: 2 }];
      let res;
      if (method === 'sendDelta') {
        res = bridge.sendDelta(rmOps, { instanceId: 'm' });
      } else if (method === 'sendDeltaEnvelope') {
        res = bridge.sendDelta({ treeKey: `r3-5node-${method}`, ops: rmOps });
      } else if (method === 'applyDelta') {
        res = bridge.applyDelta('m', rmOps);
      } else {
        res = bridge.updateInstance('m', rmOps);
      }

      assert.equal(res.ok, true, `${method}: remove delta ok`);
      assert.equal(res.status, 0, `${method}: status 0`);
      assert.equal(res.kind, 'delta', `${method}: runs delta (not Full)`);

      const e = bridge.getInstanceState('m');
      assert.deepEqual(Array.from(sessionNodesOfBridge(bridge, 'm').keys()).sort((a, b) => a - b), [3, 4, 9], `${method}: kernel session nodes are exactly [3,4,9]`);
      assert.deepEqual(Array.from(e.model.nodes.keys()).sort((a, b) => a - b), [3, 4, 9], `${method}: bridge model nodes also [3,4,9]`);
      const n9Initial = e.model.nodes.get(e.model.keyById.get(9));
      assert.equal(e.model.idByKey.get(n9Initial.parentKey), 3, `${method}: node 9 still child of parent 3`);

      const soa = e.soa;
      assert.equal(soa.boxCount, 3, `${method}: soa.boxCount is 3`);
      assert.deepEqual(soa.nodeKeys.slice(0, soa.boxCount).slice().sort((a, b) => a - b), [3, 4, 9], `${method}: soa.nodeKeys are [3,4,9]`);
      assert.equal(bridge.getClientRects('m').length, 3, `${method}: getClientRects returns 3 surviving rects`);

      if (oracle) {
        const clean = baselineCleanFullMap(cleanOracle, oracle, oracleTreeKey);
        assertBridgeMatchesOracleCleanFull(bridge, 'm', clean.map);
      }

      // Subsequent style patch on node 9 must remain under parent 3 and apply cleanly:
      const patch9 = [{ op: 'UpsertStyle', styleId: 77, style: { display: 'block', width: '123px', height: '44px' } }, { op: 'SetStyle', nodeId: 9, styleId: 77 }];
      const r9 = bridge.applyDelta('m', patch9);
      assert.equal(r9.ok, true);
      const eAfter9 = bridge.getInstanceState('m');
      const n9 = eAfter9.model.nodes.get(eAfter9.model.keyById.get(9));
      assert.equal(eAfter9.model.idByKey.get(n9.parentKey), 3, 'node 9 parent is still node 3 (not an orphan root)');
      assertKernelSessionMatchesModel(bridge, 'm');

      const bridgeMapAfter9 = bridgeLiveRectsByExternalId(bridge, 'm');
      assert.ok(Math.abs(bridgeMapAfter9.get(9)[2] - 123) <= 0.01 && Math.abs(bridgeMapAfter9.get(9)[3] - 44) <= 0.01, `node 9 resized to 123x44 (got ${bridgeMapAfter9.get(9)})`);

      if (oracle) {
        oracle2 = await createLk2SessionFromWasm(info.bytes, { capacity: 256, treeKeys: ['ora5b'] });
        oracle2.sendFull({ ...makeFiveNodeLk2Full(), treeKey: 'ora5b' });
        oracle2.sendDelta({ treeKey: 'ora5b', viewport: VIEWPORT, ops: rmOps });
        oracle2.sendDelta({ treeKey: 'ora5b', viewport: VIEWPORT, ops: patch9 });
        const cm = baselineCleanFullMap(cleanOracle, oracle2, 'ora5b');
        assertBridgeMatchesOracleCleanFull(bridge, 'm', cm.map);
      }
    } finally {
      bridge.disposeAll();
      session.disposeAll();
      if (oracle) {
        try { oracle.releaseTreeKey(oracleTreeKey, { reset: true }); } catch {}
      }
      if (oracle2) {
        try { oracle2.releaseTreeKey('ora5b', { reset: true }); } catch {}
      }
    }
  }

  if (cleanOracle) {
    try { cleanOracle.releaseTreeKey('clean-map'); } catch {}
  }

  // Direct unit check on buildAuditDeltaPatch: patch.remove only contains top-level removed root:
  const prev = buildModelFromInput(makeFiveNodeLk2Full());
  const next = buildModelFromInput({
    viewport: VIEWPORT,
    nodes: [
      { key: 3, parentKey: null, order: 0, style: { display: 'block', width: '100px', height: '50px' } },
      { key: 4, parentKey: 3, order: 0, style: { width: '30px', height: '20px' } },
      { key: 9, parentKey: 3, order: 1, style: { width: '30px', height: '20px' } },
    ],
  });
  const diff = buildAuditDeltaPatch(prev, next);
  assert.deepEqual(diff.patch.remove, [2], `patch.remove only has top removed root [2], got ${JSON.stringify(diff.patch.remove)}`);
});

function seededRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function makeFuzzTreeFull(seed) {
  const styles = [
    { id: 1, style: { display: 'flex', flexDirection: 'column', width: '500px', height: '200px', rowGap: '5px' } },
    { id: 2, style: { display: 'flex', flexDirection: 'row', width: '120px', height: '40px', columnGap: '4px' } },
    { id: 3, style: { display: 'block', width: '40px', height: '20px' } },
    { id: 4, style: { display: 'block', width: '60px', height: '25px' } },
    { id: 5, style: { display: 'block', width: '90px', height: '30px' } },
  ];
  const texts = [{ id: 1, bundle: EMPTY }];
  const nodes = [
    { id: 2, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' },
    { id: 3, parentId: null, order: 1, styleId: 1, textRef: 1, tag: 'div' },
    { id: 5, parentId: 2, order: 0, styleId: 2, textRef: 1, tag: 'div' },
    { id: 4, parentId: 3, order: 0, styleId: 3, textRef: 1, tag: 'div' },
    { id: 9, parentId: 3, order: 1, styleId: 4, textRef: 1, tag: 'div' },
  ];
  const extra = seed % 5;
  let nextId = 11;
  for (let i = 0; i < extra; i += 1) {
    const parent = i % 2 === 0 ? 5 : 9;
    nodes.push({ id: nextId++, parentId: parent, order: i, styleId: 3 + (i % 3), textRef: 1, tag: 'div' });
  }
  void nextId;
  return { viewport: VIEWPORT, flags: 6, styles, texts, nodes, roots: [2, 3] };
}

function isDescendant(state, ancId, maybeDescId) {
  let cur = maybeDescId;
  let guard = 0;
  while (cur !== null && cur !== undefined && guard < 2000) {
    if (cur === ancId) return true;
    const n = state.nodes.get(cur);
    cur = n ? n.parentId : null;
    guard += 1;
  }
  return false;
}

function genMixedOpsWithRemoveAndMove(rng, state, styleIds) {
  const live = Array.from(state.nodes.values());
  if (live.length === 0) {
    return [{ op: 'InsertNode', record: { id: state.highWater + 1, parentId: null, order: 0, styleId: 2, textRef: 1, tag: 'div' } }];
  }
  const action = rng();
  if (action < 0.24) {
    const nonRoots = live.filter((n) => n.parentId !== null);
    const pool = nonRoots.length > 0 && rng() < 0.7 ? nonRoots : live;
    const target = pool[Math.floor(rng() * pool.length)];
    return [{ op: 'RemoveSubtree', nodeId: target.id }];
  }
  if (action < 0.46) {
    const n = live[Math.floor(rng() * live.length)];
    const parents = [null, ...live.filter((m) => m.id !== n.id && !isDescendant(state, n.id, m.id)).map((m) => m.id)];
    const parentId = parents[Math.floor(rng() * parents.length)];
    return [{ op: 'MoveNode', nodeId: n.id, parentId, order: Math.floor(rng() * 5) }];
  }
  if (action < 0.68) {
    const parents = [null, ...live.map((n) => n.id)];
    const parentId = parents[Math.floor(rng() * parents.length)];
    const sid = styleIds[Math.floor(rng() * styleIds.length)];
    return [{ op: 'InsertNode', record: { id: state.highWater + 1, parentId, order: Math.floor(rng() * 5), styleId: sid, textRef: 1, tag: 'div' } }];
  }
  if (action < 0.88) {
    const n = live[Math.floor(rng() * live.length)];
    const sid = styleIds[Math.floor(rng() * styleIds.length)];
    return [{ op: 'SetStyle', nodeId: n.id, styleId: sid }];
  }
  const parentCandidates = [null, ...live.map((n) => n.id)];
  for (let attempt = 0; attempt < parentCandidates.length; attempt += 1) {
    const p = parentCandidates[Math.floor(rng() * parentCandidates.length)];
    const kids = live.filter((n) => n.parentId === p).map((n) => n.id);
    if (kids.length >= 2) {
      for (let i = kids.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rng() * (i + 1));
        const tmp = kids[i]; kids[i] = kids[j]; kids[j] = tmp;
      }
      return [{ op: 'SetChildrenOrder', parentId: p, childIds: kids }];
    }
  }
  const n = live[Math.floor(rng() * live.length)];
  return [{ op: 'SetStyle', nodeId: n.id, styleId: styleIds[0] }];
}

test('R3 Fuzz with interleaved RemoveSubtree + MoveNode: 200 seeds × 2 modes × 25 steps vs clean-Full baseline LK2 oracle (node sets exact, rect ≤0.05px)', async (t) => {
  const info = findBaselineFromEnv();
  if (!info) {
    t.skip('AUDIT_TYPORA_ROOT not set: baseline layout_kernel.wasm clean-Full oracle fuzz skipped');
    return;
  }
  const ownWasm = readOwnWasm();
  const seedsPerMode = 200;
  const stepsPerSeed = 25;
  let comparedNodes = 0;
  let maxErr = 0;
  let removeSteps = 0;
  let moveSteps = 0;

  for (const mode of ['direct', 'm28']) {
    const cleanOracle = await createLk2SessionFromWasm(info.bytes, { capacity: 512, treeKeys: ['clean-map'] });
    try {
      for (let seed = 1; seed <= seedsPerMode; seed += 1) {
        const full = makeFuzzTreeFull(seed);
        const oracleTreeKey = `ora-${mode}-${seed}`;
        const oracleLk2 = await createLk2SessionFromWasm(info.bytes, { capacity: 256, treeKeys: [oracleTreeKey] });
        oracleLk2.sendFull({ ...full, treeKey: oracleTreeKey });

        const session = await createAuditKernelSession(ownWasm);
        const bridge = createOwnKernelLayoutBridge({ session });
        const instanceId = `fz-${mode}-${seed}`;
        const treeKey = `btk-${mode}-${seed}`;
        bridge.mount(instanceId, full, { treeKey });

        let sched = null;
        if (mode === 'm28') {
          const adapters = createSchedulerOwnKernelAdapters(bridge);
          sched = createLayoutScheduler({ session: adapters.session, sessionAdapter: adapters.sessionAdapter, buildDeltaFn: adapters.buildDeltaFn, buildFullFn: adapters.buildFullFn });
          const e = bridge.getInstanceState(instanceId);
          sched.registerInstance({
            instanceId, treeKey, nodeIds: e.nodeIds.slice(),
            relativeRects: new Float32Array(e.geometryTable.relativeRects),
            cbW: VIEWPORT.width, cbH: VIEWPORT.height, dependsOnViewport: false,
            buildDeltaFn: adapters.buildDeltaFn, buildFullFn: adapters.buildFullFn,
          });
          sched.setViewport(VIEWPORT.width, VIEWPORT.height, 1, { invalidateAll: false });
          sched.flush('init');
        }

        const rng = seededRng(seed * 31337 + (mode === 'm28' ? 7 : 0));
        const styleIds = [2, 3, 4, 5];

        try {
          for (let step = 0; step < stepsPerSeed; step += 1) {
            const state = oracleLk2._slots.get(oracleTreeKey).tree;
            const ops = genMixedOpsWithRemoveAndMove(rng, state, styleIds);
            for (const o of ops) {
              if (o.op === 'RemoveSubtree') removeSteps += 1;
              else if (o.op === 'MoveNode') moveSteps += 1;
            }

            oracleLk2.sendDelta({ treeKey: oracleTreeKey, viewport: VIEWPORT, ops });

            if (mode === 'm28') {
              sched.markLayout(instanceId, ops);
              const f = sched.flush(`fuzz-${step}`);
              assert.equal(f.failedInstanceIds.length, 0, `M28 failedInstanceIds empty seed=${seed} step=${step} (ops=${JSON.stringify(ops)})`);
            } else {
              const r = bridge.sendDelta(ops, { instanceId });
              assert.equal(r.ok, true, `bridge sendDelta ok seed=${seed} step=${step} (ops=${JSON.stringify(ops)})`);
            }

            const clean = baselineCleanFullMap(cleanOracle, oracleLk2, oracleTreeKey);
            bridgeMatchesCleanFullExact(step, seed, mode, instanceId, bridge, clean.map);
            comparedNodes += clean.map.size;
            const bMap = bridgeLiveRectsByExternalId(bridge, instanceId);
            for (const [id, r] of clean.map) {
              const br = bMap.get(id);
              for (let c = 0; c < 4; c += 1) maxErr = Math.max(maxErr, Math.abs(r[c] - br[c]));
            }
          }
        } finally {
          bridge.disposeAll();
          session.disposeAll();
          try { oracleLk2.releaseTreeKey(oracleTreeKey); } catch {}
        }
      }
    } finally {
      try { cleanOracle.releaseTreeKey('clean-map'); } catch {}
    }
  }

  assert.ok(removeSteps >= 400, `fuzz actually exercised RemoveSubtree (count=${removeSteps})`);
  assert.ok(moveSteps >= 400, `fuzz actually exercised MoveNode (count=${moveSteps})`);
  assert.ok(maxErr <= 0.05, `overall max error ${maxErr} <= 0.05px`);
  t.diagnostic(`R3 interleaved Remove/Move fuzz: ${seedsPerMode} seeds/mode × 2 modes = ${seedsPerMode * 2} seeds × ${stepsPerSeed} steps, RemoveSubtree ops=${removeSteps}, MoveNode ops=${moveSteps}, compared ${comparedNodes} boxes, max error = ${maxErr.toFixed(6)}px`);
});

function bridgeMatchesCleanFullExact(step, seed, mode, instanceId, bridge, oracleMap) {
  const e = bridge.getInstanceState(instanceId);
  const bridgeMap = bridgeLiveRectsByExternalId(bridge, instanceId);
  assert.equal(bridgeMap.size, oracleMap.size, `${mode} seed=${seed} step=${step}: live node count bridge=${bridgeMap.size} vs oracle=${oracleMap.size}`);
  for (const id of oracleMap.keys()) {
    assert.ok(bridgeMap.has(id), `${mode} seed=${seed} step=${step}: external node ${id} present in bridge (bridge ids=${JSON.stringify(Array.from(bridgeMap.keys()))})`);
  }
  assertKernelSessionMatchesModel(bridge, instanceId);
  assert.equal(e.soa.boxCount, e.model.nodes.size, `${mode} seed=${seed} step=${step}: soa.boxCount === model node count`);
  for (const [id, exp] of oracleMap) {
    const act = bridgeMap.get(id);
    for (let c = 0; c < 4; c += 1) {
      assert.ok(Math.abs(act[c] - exp[c]) <= 0.05, `${mode} seed=${seed} step=${step}: node ${id} comp[${c}] bridge=${act[c]} oracle=${exp[c]}`);
    }
  }
}

test('R3 P2: simple-mode ambiguous multi-instance never commits stale Full geometry as ok; forInstance(B) and sessionAdapter update B cleanly', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const b = createOwnKernelLayoutBridge({ session });
  try {
    // Two LK2 trees on distinct treeKeys with IDENTICAL external node IDs 1,2 so nodeId matching cannot disambiguate.
    const twoNodeFull = () => ({
      viewport: VIEWPORT,
      flags: 6,
      styles: [
        { id: 1, style: { display: 'block', width: '300px', height: '100px' } },
        { id: 2, style: { display: 'block', width: '50px', height: '20px' } },
      ],
      texts: [{ id: 1, bundle: EMPTY }],
      nodes: [
        { id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' },
        { id: 2, parentId: 1, order: 0, styleId: 2, textRef: 1, tag: 'div' },
      ],
      roots: [1],
    });
    for (const id of ['A', 'B']) {
      b.mount(id, twoNodeFull(), { treeKey: `r3-p2-${id}` });
    }
    const eA0 = b.getInstanceState('A');
    const eB0 = b.getInstanceState('B');
    const idxA = eA0.nodeIds.indexOf(2);
    const idxB = eB0.nodeIds.indexOf(2);
    assert.ok(idxA >= 0 && idxB >= 0, 'both A and B contain external node ID 2');
    assert.ok(eA0.nodeIds.includes(2) && eB0.nodeIds.includes(2), 'nodeIds overlap so simple-mode routing is genuinely ambiguous');

    const adapters = createSchedulerOwnKernelAdapters(b);

    // 1. Plain simple-mode: new LayoutScheduler({ session: adapters.session }) with NO sessionAdapter/buildDeltaFn/buildFullFn.
    const schedRaw = createLayoutScheduler({ session: adapters.session });
    for (const id of ['A', 'B']) {
      const e = b.getInstanceState(id);
      schedRaw.registerInstance({ instanceId: id, treeKey: e.treeKey, nodeIds: e.nodeIds.slice(), relativeRects: new Float32Array(e.geometryTable.relativeRects) });
    }
    const recA = schedRaw.getInstance('A');
    const recB = schedRaw.getInstance('B');
    const relBBefore = Float32Array.from(recB.relativeRects);
    const tierBBefore = recB.tier;
    const geomBBefore = recB.geometryVersion;

    const bOps = [
      { op: 'UpsertStyle', styleId: 991, style: { display: 'block', width: '99px', height: '20px' } },
      { op: 'SetStyle', nodeId: 2, styleId: 991 },
    ];
    schedRaw.markLayout('B', bOps);
    let thrown = null;
    try {
      schedRaw.flush('ambiguous-simple');
    } catch (err) {
      thrown = err;
    }
    assert.ok(thrown, 'ambiguous simple-mode flush rejects/throws instead of committing status:0');
    assert.equal(thrown.code, 'AMBIGUOUS_INSTANCE_ROUTING', `thrown error code is AMBIGUOUS_INSTANCE_ROUTING (got ${thrown && thrown.code})`);
    assert.notEqual(recB.dirtyMask, 0, 'B dirtyMask NOT falsely cleared to 0');
    assert.equal(recB.faulted, true, 'M28 recorded B as faulted (not clean L2 commit)');
    assert.equal(recB.faultError && recB.faultError.code, 'AMBIGUOUS_INSTANCE_ROUTING', 'M28 stored ambiguity error on record.faultError');
    assert.equal(recB.tier, tierBBefore, 'B tier not flipped to fake L2');
    assert.equal(recB.geometryVersion, geomBBefore, 'B geometryVersion not bumped by fake Full commit');
    assert.deepEqual(Array.from(recB.relativeRects), Array.from(relBBefore), 'M28 B relativeRects untouched by stale Full commit');
    assert.equal(recA.dirtyMask, 0, 'A remains clean and unmarked');
    assert.ok(Math.abs(b.getRelativeRect('A', idxA).w - 50) <= 0.01, 'bridge tree A child still 50px (not polluted)');
    assert.ok(Math.abs(b.getRelativeRect('B', idxB).w - 50) <= 0.01, 'bridge tree B child still 50px (no silent partial/wrong-tree write)');

    // Direct simple proxy calls without routing also throw explicitly (never status:0):
    assert.throws(() => adapters.session.sendDelta(bOps), (err) => err && err.code === 'AMBIGUOUS_INSTANCE_ROUTING');
    assert.throws(() => adapters.session.sendFull(twoNodeFull()), (err) => err && err.code === 'AMBIGUOUS_INSTANCE_ROUTING');
    assert.ok(Math.abs(b.getRelativeRect('A', idxA).w - 50) <= 0.01, 'tree A still 50px after direct ambiguous proxy calls');

    // 2. adapters.session.forInstance('B') routes B cleanly and leaves A untouched:
    const schedBound = createLayoutScheduler({ session: adapters.session.forInstance('B') });
    const eB = b.getInstanceState('B');
    schedBound.registerInstance({ instanceId: 'B', treeKey: eB.treeKey, nodeIds: eB.nodeIds.slice(), relativeRects: new Float32Array(eB.geometryTable.relativeRects) });
    schedBound.markLayout('B', [
      { op: 'UpsertStyle', styleId: 992, style: { display: 'block', width: '88px', height: '20px' } },
      { op: 'SetStyle', nodeId: 2, styleId: 992 },
    ]);
    const fBound = schedBound.flush('bound-B');
    assert.equal(fBound.failedInstanceIds.length, 0);
    assert.equal(schedBound.getInstance('B').dirtyMask, 0);
    assert.ok(Math.abs(b.getRelativeRect('B', idxB).w - 88) <= 0.01, 'forInstance("B") updated B child width to 88px');
    assert.ok(Math.abs(b.getRelativeRect('A', idxA).w - 50) <= 0.01, 'forInstance("B") left A child width at 50px');

    // 3. sessionAdapter: adapters.sessionAdapter routes multi-instance updates to B (and A) precisely:
    const schedSA = createLayoutScheduler({
      session: adapters.session,
      sessionAdapter: adapters.sessionAdapter,
      buildDeltaFn: adapters.buildDeltaFn,
      buildFullFn: adapters.buildFullFn,
    });
    for (const id of ['A', 'B']) {
      const e = b.getInstanceState(id);
      schedSA.registerInstance({
        instanceId: id, treeKey: e.treeKey, nodeIds: e.nodeIds.slice(),
        relativeRects: new Float32Array(e.geometryTable.relativeRects),
        buildDeltaFn: adapters.buildDeltaFn, buildFullFn: adapters.buildFullFn,
      });
    }
    schedSA.markLayout('B', [
      { op: 'UpsertStyle', styleId: 993, style: { display: 'block', width: '77px', height: '20px' } },
      { op: 'SetStyle', nodeId: 2, styleId: 993 },
    ]);
    const fSA1 = schedSA.flush('adapter-B');
    assert.equal(fSA1.failedInstanceIds.length, 0);
    assert.equal(schedSA.getInstance('B').dirtyMask, 0);
    assert.ok(Math.abs(b.getRelativeRect('B', idxB).w - 77) <= 0.01, 'sessionAdapter updated B child width to 77px');
    assert.ok(Math.abs(b.getRelativeRect('A', idxA).w - 50) <= 0.01, 'sessionAdapter B update left A at 50px');

    schedSA.markLayout('A', [
      { op: 'UpsertStyle', styleId: 994, style: { display: 'block', width: '66px', height: '20px' } },
      { op: 'SetStyle', nodeId: 2, styleId: 994 },
    ]);
    const fSA2 = schedSA.flush('adapter-A');
    assert.equal(fSA2.failedInstanceIds.length, 0);
    assert.ok(Math.abs(b.getRelativeRect('A', idxA).w - 66) <= 0.01, 'sessionAdapter updated A child width to 66px');
    assert.ok(Math.abs(b.getRelativeRect('B', idxB).w - 77) <= 0.01, 'sessionAdapter A update left B at 77px');
  } finally {
    b.disposeAll();
    session.disposeAll();
  }
});
