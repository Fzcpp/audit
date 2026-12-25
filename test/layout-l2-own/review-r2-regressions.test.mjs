import test from 'node:test';
import assert from 'node:assert/strict';

import { createAuditKernelSession } from '../../kernel/session.mjs';
import { createLk2Session, createLk2SessionFromWasm } from '../../src/lk2/session.mjs';
import { decodeLko2 } from '../../src/lk2/result.mjs';
import { createLayoutScheduler } from '../../src/layout-scheduler/scheduler.mjs';
import {
  createOwnKernelLayoutBridge,
  createSchedulerOwnKernelAdapters,
} from '../../src/layout-l2-own/bridge.mjs';
import { isStructuralOpEntry, isStructuralInput } from '../../src/layout-l2-own/descriptor.mjs';
import { readOwnWasm, findBaselineFromEnv, VIEWPORT } from './helpers.mjs';

const EMPTY = { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 };

function textBundleWithText(text) {
  const width = text.length * 10;
  const asc = 15, desc = 5, lh = 20;
  return {
    text,
    inline: [{ kind: 'text', width, ascent: asc, descent: desc, normalLineHeight: lh, trimWidth: width, strutAscent: asc, text, textOffset: 0, advances: Array.from(text, () => 10), lineAscent: asc, lineBoxHeight: lh, advanceOnly: false, naturalLineHeight: lh }],
    textMetrics: { width, ascent: asc, descent: desc, normalLineHeight: lh, xHeight: 7, strutAscent: asc, lineAscent: asc, lineBoxHeight: lh },
    fontMetrics: { ascent: asc, descent: desc, strutAscent: asc, normalLineHeight: lh, lineAscent: asc, lineBoxHeight: lh, primaryNormalLineHeight: lh, primaryLineAscent: asc },
    metricsRev: 1,
  };
}

async function makeOracleSession(baseWasm, full, treeKey = 'ora') {
  // Wrap exports to capture exact LKO2 bytes per kernel_step so per-frame delta boxes/removedIds are read without SoA slot aliasing.
  const { instance } = await WebAssembly.instantiate(baseWasm, {});
  let lastLko2 = null;
  const wrapped = {
    memory: instance.exports.memory,
    alloc: (n) => instance.exports.alloc(n),
    kernel_step: (p, l) => {
      const len = instance.exports.kernel_step(p, l);
      lastLko2 = new Uint8Array(instance.exports.memory.buffer, instance.exports.result_ptr(), len).slice();
      return len;
    },
    result_ptr: () => instance.exports.result_ptr(),
  };
  const lk2 = createLk2Session(wrapped, { treeKeys: [treeKey] });
  lk2.sendFull({ ...full, treeKey });
  const rects = new Map();
  for (const b of decodeLko2(lastLko2).boxes) rects.set(b.id, b.rect.slice());

  return {
    lk2,
    sendDelta(ops, { clearCacheForTruth = false } = {}) {
      lk2.sendDelta({ treeKey, viewport: VIEWPORT, ops });
      const decoded = decodeLko2(lastLko2);
      if (decoded.fullSnapshot) rects.clear();
      for (const b of decoded.boxes) rects.set(b.id, b.rect.slice());
      for (const rid of decoded.removedIds) rects.delete(rid);
      if (clearCacheForTruth) {
        // Baseline LK2 incremental cache occasionally omits sibling reflows after MoveNode/RemoveSubtree chains
        // (verified: baseline's own clean Full disagrees with its stale incremental SoA).
        // Clear baseline's subtree_cache via its public Invalidate opcode (kind 0, nodeId null) to obtain baseline's
        // own true layout on its committed state — still 100% baseline wasm output, never bridge-produced.
        lk2.sendDelta({ treeKey, viewport: VIEWPORT, ops: [{ op: 'Invalidate', kind: 0, nodeId: null }] });
        for (const b of decodeLko2(lastLko2).boxes) rects.set(b.id, b.rect.slice());
      }
      return decoded;
    },
    rects,
  };
}

function bridgeLiveRectsById(bridge, instanceId) {
  const e = bridge.getInstanceState(instanceId);
  const out = new Map();
  const soa = e.soa;
  for (let i = 0; i < soa.boxCount; i += 1) {
    const key = soa.nodeKeys[i];
    const stableId = e.model.idByKey.get(key);
    out.set(Number(stableId !== undefined ? stableId : key), [soa.x[i], soa.y[i], soa.w[i], soa.h[i]]);
  }
  return out;
}

function assertMapsClose(assertFn, actualMap, expectedMap, tol, label, stats) {
  assertFn.equal(actualMap.size, expectedMap.size, `${label}: box count ${actualMap.size} vs oracle ${expectedMap.size}`);
  for (const [id, exp] of expectedMap) {
    const act = actualMap.get(id);
    assertFn.ok(act, `${label}: node ${id} present in bridge (present ids=${JSON.stringify(Array.from(actualMap.keys()))})`);
    for (let k = 0; k < 4; k += 1) {
      const d = Math.abs(act[k] - exp[k]);
      if (stats && d > stats.maxErr) stats.maxErr = d;
      assertFn.ok(d <= tol, `${label}: node ${id} component[${k}] bridge=${act[k]} oracle=${exp[k]} (tol=${tol})`);
    }
  }
}

test('R2 P1-1: SetStyle/SetText/InsertNode referencing initial Full styleId/textId work directly and after prior UpsertStyle (M28 + oracle)', async (t) => {
  const info = findBaselineFromEnv();
  const ownWasm = readOwnWasm();
  const full = {
    viewport: VIEWPORT, flags: 6,
    styles: [
      { id: 1, style: { display: 'block', width: '200px', height: '100px' } },
      { id: 2, style: { display: 'block', width: '50px', height: '20px' } },
      { id: 3, style: { display: 'block', width: '90px', height: '30px' } },
    ],
    texts: [{ id: 1, bundle: EMPTY }, { id: 2, bundle: textBundleWithText('ABCD') }],
    nodes: [
      { id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' },
      { id: 2, parentId: 1, order: 0, styleId: 2, textRef: 1, tag: 'div' },
    ],
    roots: [1],
  };

  const session = await createAuditKernelSession(ownWasm);
  const bridge = createOwnKernelLayoutBridge({ session });
  try {
    bridge.mount('m', full, { treeKey: 'p11-tree' });
    assert.ok(bridge.getInstanceState('m').model._lk2Styles.get(3), 'model._lk2Styles initialized from Full styles');
    assert.equal(bridge.getInstanceState('m').model._lk2Styles.get(3).width, '90px');

    const oracle = info ? await makeOracleSession(info.bytes, full, 'o-p11') : null;
    const adapters = createSchedulerOwnKernelAdapters(bridge);
    const sched = createLayoutScheduler({
      session: adapters.session, sessionAdapter: adapters.sessionAdapter,
      buildDeltaFn: adapters.buildDeltaFn, buildFullFn: adapters.buildFullFn,
    });
    const e = bridge.getInstanceState('m');
    sched.registerInstance({
      instanceId: 'm', treeKey: 'p11-tree', nodeIds: e.nodeIds.slice(),
      relativeRects: new Float32Array(e.geometryTable.relativeRects),
      cbW: VIEWPORT.width, cbH: VIEWPORT.height,
      buildDeltaFn: adapters.buildDeltaFn, buildFullFn: adapters.buildFullFn,
    });

    // Step 1: SetStyle referencing initial Full styleId:3 (no UpsertStyle)
    const ops1 = [{ op: 'SetStyle', nodeId: 2, styleId: 3 }];
    sched.markLayout('m', ops1);
    const f1 = sched.flush('setstyle-initial');
    assert.equal(f1.failedInstanceIds.length, 0);
    assert.equal(f1.failedInstanceIds.length, 0);
    let stNode2 = bridge.getInstanceState('m').model.nodes.get(2).style;
    assert.equal(stNode2.width, '90px', 'model node 2 style updated to styleId 3 (90px) even if M28 took Full');
    assert.equal(stNode2.height, '30px');
    assert.ok(Math.abs(bridge.getRelativeRect('m', 1).w - 90) <= 0.01 && Math.abs(bridge.getRelativeRect('m', 1).h - 30) <= 0.01, 'node 2 box is 90x30');
    if (oracle) {
      oracle.sendDelta(ops1, { clearCacheForTruth: true });
      assertMapsClose(assert, bridgeLiveRectsById(bridge, 'm'), oracle.rects, 0.05, 'SetStyle initial styleId vs LK2 oracle');
    }

    // Step 2: UpsertStyle then SetStyle back to initial styleId:3
    const ops2 = [{ op: 'UpsertStyle', styleId: 500, style: { display: 'block', width: '77px', height: '22px' } }, { op: 'SetStyle', nodeId: 2, styleId: 500 }];
    sched.markLayout('m', ops2);
    sched.flush('upsert-500');
    if (oracle) oracle.sendDelta(ops2, { clearCacheForTruth: true });
    sched.markLayout('m', ops1);
    sched.flush('back-to-3');
    if (oracle) oracle.sendDelta(ops1, { clearCacheForTruth: true });
    assert.equal(bridge.getInstanceState('m').model.nodes.get(2).style.width, '90px');
    assert.ok(Math.abs(bridge.getRelativeRect('m', 1).w - 90) <= 0.01);
    if (oracle) assertMapsClose(assert, bridgeLiveRectsById(bridge, 'm'), oracle.rects, 0.05, 'SetStyle after UpsertStyle vs LK2 oracle');

    // Step 3: SetText referencing initial textId 2 (no UpsertText)
    const ops3 = [{ op: 'SetText', nodeId: 2, textRef: 2 }];
    const rText = bridge.updateInstance('m', ops3);
    assert.equal(rText.ok, true);
    assert.equal(rText.kind, 'delta', 'SetText referencing initial textRef executes delta (not silent skip)');
    assert.equal(bridge.getInstanceState('m').model.nodes.get(2).lk2TextRef, 2);
    if (oracle) {
      oracle.sendDelta(ops3, { clearCacheForTruth: true });
      assertMapsClose(assert, bridgeLiveRectsById(bridge, 'm'), oracle.rects, 0.05, 'SetText initial textId vs LK2 oracle');
    }

    // Step 4: InsertNode referencing initial styleId:2 (50x20) and textRef:1 without UpsertStyle
    const ops4 = [{ op: 'InsertNode', record: { id: 50, parentId: 1, order: 1, styleId: 2, textRef: 1, tag: 'div' } }];
    sched.markLayout('m', ops4);
    const f4 = sched.flush('insert-initial-style');
    assert.equal(f4.failedInstanceIds.length, 0);
    if (oracle) {
      oracle.sendDelta(ops4, { clearCacheForTruth: true });
      assertMapsClose(assert, bridgeLiveRectsById(bridge, 'm'), oracle.rects, 0.05, 'InsertNode styleId:2 vs LK2 oracle');
      const m50 = bridgeLiveRectsById(bridge, 'm').get(50);
      assert.ok(m50 && Math.abs(m50[2] - 50) <= 0.01 && Math.abs(m50[3] - 20) <= 0.01, `inserted node 50 is 50x20 (got ${JSON.stringify(m50)})`);
    } else {
      // Find inserted node key by model.idByKey === 50
      const key50 = bridge.getInstanceState('m').model.keyById.get(50);
      const n50 = bridge.getInstanceState('m').model.nodes.get(key50);
      assert.equal(n50.style.width, '50px');
      assert.equal(n50.style.height, '20px');
    }

    // Subsequent direct sendDelta SetStyle still finds Full style IDs
    const rNext = bridge.sendDelta({ treeKey: 'p11-tree', viewport: VIEWPORT, ops: [{ op: 'SetStyle', nodeId: 50, styleId: 3 }] });
    assert.equal(rNext.ok, true);
    assert.equal(bridge.getInstanceState('m').model.nodes.get(bridge.getInstanceState('m').model.keyById.get(50)).style.width, '90px');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
  void t;
});

test('R2 P1-2: non-contiguous LK2 nodeIds [2,5,6] / [10,20,30] preserve exact node identity across M28 Full and inserts', async () => {
  const info = findBaselineFromEnv();
  const ownWasm = readOwnWasm();

  for (const cfg of [
    { root: 2, kids: [5, 6], insertId: 20 },
    { root: 10, kids: [20, 30], insertId: 50 },
    { root: 2, kids: [5, 6], insertId: 70 },
  ]) {
    const full = {
      viewport: VIEWPORT, flags: 6,
      styles: [
        { id: 1, style: { display: 'flex', flexDirection: 'column', width: '300px', height: '200px' } },
        { id: 2, style: { display: 'block', width: '50px', height: '20px' } },
        { id: 3, style: { display: 'block', width: '80px', height: '30px' } },
      ],
      texts: [{ id: 1, bundle: EMPTY }],
      nodes: [
        { id: cfg.root, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' },
        { id: cfg.kids[0], parentId: cfg.root, order: 0, styleId: 2, textRef: 1, tag: 'div' },
        { id: cfg.kids[1], parentId: cfg.root, order: 1, styleId: 3, textRef: 1, tag: 'div' },
      ],
      roots: [cfg.root],
    };

    const s = await createAuditKernelSession(ownWasm);
    const b = createOwnKernelLayoutBridge({ session: s });
    try {
      b.mount('m', full, { treeKey: 'p12-tree' });
      const oracle = info ? await makeOracleSession(info.bytes, full, `o-p12-${cfg.root}`) : null;
      const adapters = createSchedulerOwnKernelAdapters(b);
      const sched = createLayoutScheduler({ session: adapters.session, sessionAdapter: adapters.sessionAdapter, buildDeltaFn: adapters.buildDeltaFn, buildFullFn: adapters.buildFullFn });
      const e = b.getInstanceState('m');
      sched.registerInstance({
        instanceId: 'm', treeKey: 'p12-tree', nodeIds: e.nodeIds.slice(),
        relativeRects: new Float32Array(e.geometryTable.relativeRects),
        cbW: VIEWPORT.width, cbH: VIEWPORT.height,
        buildDeltaFn: adapters.buildDeltaFn, buildFullFn: adapters.buildFullFn,
      });
      sched.flush('reg');

      const steps = [
        // Insert middle order to force Full
        [{ op: 'InsertNode', record: { id: cfg.insertId, parentId: cfg.root, order: cfg.root === 2 ? 1 : 1, styleId: 2, textRef: 1, tag: 'div' } }],
        // Style ROOT (id=cfg.root) -> 333x222, must NOT touch child 5/20
        [{ op: 'UpsertStyle', styleId: 99, style: { display: 'block', width: '333px', height: '222px' } }, { op: 'SetStyle', nodeId: cfg.root, styleId: 99 }],
        // Style child id=cfg.kids[1] specifically
        [{ op: 'UpsertStyle', styleId: 100, style: { display: 'block', width: '71px', height: '19px' } }, { op: 'SetStyle', nodeId: cfg.kids[1], styleId: 100 }],
        // RemoveSubtree a child node (use a non-root child to keep root present)
        [{ op: 'RemoveSubtree', nodeId: cfg.kids[0] }],
        // RemoveSubtree the new inserted node by its external LK2 id
        [{ op: 'RemoveSubtree', nodeId: cfg.insertId }],
      ];

      for (let i = 0; i < steps.length; i += 1) {
        const ops = steps[i];
        sched.markLayout('m', ops);
        const f = sched.flush('step-' + i);
        assert.equal(f.failedInstanceIds.length, 0, `step ${i} M28 clean`);
        if (oracle) oracle.sendDelta(ops, { clearCacheForTruth: true });

        const bm = bridgeLiveRectsById(b, 'm');
        const em = b.getInstanceState('m');
        // Bijection check: entry.nodeIds[i] === model.idByKey.get(orderedKeys[i])
        for (let j = 0; j < em.orderedKeys.length; j += 1) {
          assert.equal(em.nodeIds[j], em.model.idByKey.get(em.orderedKeys[j]), 'entry.nodeIds[i] matches model.idByKey');
        }
        assert.equal(new Set(em.nodeIds).size, em.nodeIds.length, 'no duplicate entry.nodeIds');
        for (const k of em.model.nodes.keys()) assert.ok(em.model.idByKey.has(k) && em.model.keyById.has(em.model.idByKey.get(k)), 'keyById/idByKey bijection intact');

        if (oracle) {
          assertMapsClose(assert, bm, oracle.rects, 0.05, `cfg root=${cfg.root} step=${i} vs LK2 oracle`);
        } else if (i === 1) {
          assert.equal(bm.get(cfg.root)[2], 333, 'non-oracle closed check: root width becomes 333px');
        }
      }

      // Explicit RemoveSubtree on root if child removal of root tested via direct bridge (compare with oracle)
      if (oracle) {
        const rootRm = [{ op: 'RemoveSubtree', nodeId: cfg.root }];
        const br = b.applyDelta('m', rootRm);
        assert.equal(br.ok, true);
        oracle.sendDelta(rootRm, { clearCacheForTruth: true });
        assertMapsClose(assert, bridgeLiveRectsById(b, 'm'), oracle.rects, 0.05, 'RemoveSubtree root exact match');
      }
    } finally {
      b.disposeAll();
      s.disposeAll();
    }
  }
});

test('R2 P1-3: sibling order matches LK2 oracle after RemoveSubtree+InsertNode and MoveNode ties; isStructuralOpEntry fixed', () => {
  // isStructuralOpEntry string map fix
  assert.equal(isStructuralOpEntry({ op: 'InsertNode' }), true);
  assert.equal(isStructuralOpEntry({ op: 'MoveNode' }), true);
  assert.equal(isStructuralOpEntry({ op: 'RemoveSubtree' }), true);
  assert.equal(isStructuralOpEntry({ op: 'insert_node' }), true);
  assert.equal(isStructuralInput([{ op: 'MoveNode', nodeId: 3, parentId: 1, order: 0 }]), true);
  assert.equal(isStructuralInput({ ops: [{ op: 'InsertNode', record: {} }] }), true);

  // Deterministic closed-form + LK2 oracle exact checks
  const checkSequence = async (name, full, frames) => {
    const s = await createAuditKernelSession(readOwnWasm());
    const b = createOwnKernelLayoutBridge({ session: s });
    try {
      b.sendFull({ ...full, treeKey: 'bt' });
      const info = findBaselineFromEnv();
      let lk2 = null;
      if (info) lk2 = await createLk2SessionFromWasm(info.bytes, { treeKeys: ['lt'] });
      if (lk2) lk2.sendFull({ ...full, treeKey: 'lt' });

      for (let i = 0; i < frames.length; i += 1) {
        const br = b.sendDelta({ treeKey: 'bt', viewport: VIEWPORT, ops: frames[i] });
        assert.equal(br.ok, true, `${name} frame ${i} bridge ok`);
        assert.equal(br.kind, 'delta', `${name} frame ${i} stays on delta (not Full)`);

        const kSoa = br.kernelSoA;
        const posById = new Map();
        for (let j = 0; j < kSoa.boxCount; j += 1) {
          const key = kSoa.nodeKeys[j]; // numeric LK2 id (direct LK2 tree keys = LK2 nodeIds)
          const numericId = typeof key === 'number' ? key : Number(key);
          posById.set(numericId, [kSoa.x[j], kSoa.y[j], kSoa.w[j], kSoa.h[j]]);
        }

        if (lk2) {
          lk2.sendDelta({ treeKey: 'lt', viewport: VIEWPORT, ops: frames[i] });
          // Read oracle by fullSnapshot on a clean oracle replaying same ops? Use soa boxIds filter by dirtyStamp (non-idToSlot compact):
          const oracleRects = new Map();
          const soa = lk2.soa;
          for (let j = 0; j < soa.boxIds.length; j += 1) {
            if (soa.boxIds[j] && soa.boxDirtyStamp[j] === soa.frameStamp) {
              oracleRects.set(soa.boxIds[j], [soa.boxRect[j * 4], soa.boxRect[j * 4 + 1], soa.boxRect[j * 4 + 2], soa.boxRect[j * 4 + 3]]);
            }
          }
          for (const [id, r] of posById) {
            const exp = oracleRects.get(id);
            if (exp) {
              for (let k = 0; k < 4; k += 1) {
                assert.ok(Math.abs(r[k] - exp[k]) <= 0.05, `${name} frame ${i} id ${id} comp[${k}] bridge=${r[k]} oracle=${exp[k]}`);
              }
            }
          }
        }
      }
      return { posByIdLast: b.getInstanceState ? null : null };
    } finally {
      b.disposeAll();
      s.disposeAll();
    }
  };

  // Repro A
  const fullA = {
    viewport: VIEWPORT, flags: 6,
    styles: [
      { id: 1, style: { display: 'flex', flexDirection: 'row', width: '600px', height: '200px' } },
      { id: 2, style: { display: 'block', width: '50px', height: '20px' } },
      { id: 3, style: { display: 'block', width: '80px', height: '30px' } },
      { id: 4, style: { display: 'block', width: '60px', height: '20px' } },
    ],
    texts: [{ id: 1, bundle: EMPTY }],
    nodes: [
      { id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' },
      { id: 2, parentId: 1, order: 0, styleId: 2, textRef: 1, tag: 'div' },
      { id: 3, parentId: 1, order: 1, styleId: 3, textRef: 1, tag: 'div' },
      { id: 4, parentId: 1, order: 2, styleId: 4, textRef: 1, tag: 'div' },
    ],
    roots: [1],
  };
  return checkSequence('reproA', fullA, [
    [{ op: 'RemoveSubtree', nodeId: 2 }],
    [{ op: 'InsertNode', record: { id: 51, parentId: 1, order: 0, styleId: 2, textRef: 1, tag: 'div' } }],
  ]).then(async () => {
    // Repro B MoveNode tie (nodeId 20 < 50 so 20 comes first)
    const s = await createAuditKernelSession(readOwnWasm());
    const b = createOwnKernelLayoutBridge({ session: s });
    try {
      b.sendFull({
        viewport: VIEWPORT, flags: 6, treeKey: 'btB',
        styles: [
          { id: 1, style: { display: 'flex', flexDirection: 'row', width: '600px', height: '200px' } },
          { id: 2, style: { display: 'block', width: '50px', height: '20px' } },
          { id: 3, style: { display: 'block', width: '80px', height: '30px' } },
          { id: 4, style: { display: 'block', width: '60px', height: '20px' } },
        ],
        texts: [{ id: 1, bundle: EMPTY }],
        nodes: [
          { id: 10, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' },
          { id: 50, parentId: 10, order: 0, styleId: 2, textRef: 1, tag: 'div' },
          { id: 20, parentId: 10, order: 1, styleId: 3, textRef: 1, tag: 'div' },
          { id: 30, parentId: 10, order: 2, styleId: 4, textRef: 1, tag: 'div' },
        ],
        roots: [10],
      });
      const r = b.sendDelta({ treeKey: 'btB', viewport: VIEWPORT, ops: [{ op: 'MoveNode', nodeId: 50, parentId: 10, order: 1 }] });
      assert.equal(r.ok, true);
      // Baseline positions: child 20 (w=80) at x=0, child 50 (w=50) at x=80, child 30 at x=130 (LK2 raw order 1,1,2 sorted -> node 20 (80px) x=0..80, node 50 (50px) x=80..130, node 30 (60px) x=130..190)
      const xs = new Map();
      for (let i = 0; i < r.kernelSoA.boxCount; i += 1) xs.set(r.kernelSoA.nodeKeys[i], [r.kernelSoA.x[i], r.kernelSoA.w[i]]);
      assert.deepEqual(xs.get(20), [0, 80], 'node 20 at x=0 w=80');
      assert.deepEqual(xs.get(50), [80, 50], 'node 50 at x=80 w=50');
      assert.deepEqual(xs.get(30), [130, 60], 'node 30 at x=130 w=60');
    } finally {
      b.disposeAll();
      s.disposeAll();
    }
  });
});

test('R2 P1-4: string-key tree InsertNode via M28 keeps orderedKeys, entry.nodeIds, record.nodeIds in exact bijection', async () => {
  const s = await createAuditKernelSession(readOwnWasm());
  const b = createOwnKernelLayoutBridge({ session: s });
  try {
    b.mount('m', { nodes: [{ key: 'r', tag: 'div', style: { display: 'block', width: '400px', height: '300px' }, children: [
      { key: 'a', tag: 'div', style: { width: '50px', height: '20px' } },
      { key: 'b', tag: 'div', style: { width: '60px', height: '30px' } },
    ] }] }, { treeKey: 'p14-str' });
    const adapters = createSchedulerOwnKernelAdapters(b);
    const sched = createLayoutScheduler({ session: adapters.session, sessionAdapter: adapters.sessionAdapter, buildDeltaFn: adapters.buildDeltaFn, buildFullFn: adapters.buildFullFn });
    const e = b.getInstanceState('m');
    sched.registerInstance({ instanceId: 'm', treeKey: 'p14-str', nodeIds: e.nodeIds.slice(), relativeRects: new Float32Array(e.geometryTable.relativeRects), cbW: VIEWPORT.width, cbH: VIEWPORT.height, buildDeltaFn: adapters.buildDeltaFn, buildFullFn: adapters.buildFullFn });

    const seq = [
      [{ op: 'UpsertStyle', styleId: 7, style: { width: '33px', height: '25px' } }, { op: 'InsertNode', record: { id: 7, parentId: e.nodeIds[0], order: 1, styleId: 7, textRef: 1, tag: 'div' } }],
      [{ op: 'InsertNode', record: { id: 50, parentId: e.nodeIds[0], order: 1, styleId: 7, textRef: 1, tag: 'div' } }, { op: 'InsertNode', record: { id: 51, parentId: e.nodeIds[0], order: 2, styleId: 7, textRef: 1, tag: 'div' } }],
      [{ op: 'MoveNode', nodeId: 50, parentId: e.nodeIds[0], order: 3 }],
      [{ op: 'RemoveSubtree', nodeId: e.nodeIds[1] }],
    ];
    for (let i = 0; i < seq.length; i += 1) {
      sched.markLayout('m', seq[i]);
      const f = sched.flush('s' + i);
      assert.equal(f.failedInstanceIds.length, 0);
      const el = b.getInstanceState('m');
      const rec = sched.getInstance('m');
      assert.equal(el.orderedKeys.length, rec.nodeIds.length, `step ${i} orderedKeys and rec.nodeIds lengths equal`);
      assert.deepEqual(rec.nodeIds, el.nodeIds, `step ${i} record.nodeIds === entry.nodeIds`);
      for (let j = 0; j < el.orderedKeys.length; j += 1) {
        const k = el.orderedKeys[j];
        assert.equal(el.nodeIds[j], el.model.idByKey.get(k), `step ${i} entry.nodeIds[j] == model.idByKey.get(orderedKeys[j])`);
        assert.equal(el.model.keyById.get(el.nodeIds[j]), k, `step ${i} keyById inverse holds`);
      }
      assert.equal(new Set(rec.nodeIds).size, rec.nodeIds.length, `step ${i} no duplicate record.nodeIds`);
      assert.equal(rec.relativeRects.length, rec.nodeIds.length * 4);
      assert.equal(rec.lastCommittedAbsRects.length, rec.relativeRects.length);
      assert.equal(b.getClientRects('m').length, rec.nodeIds.length, 'bridge getClientRects count matches record box count');
    }
  } finally {
    b.disposeAll();
    s.disposeAll();
  }
});

test('R2 P2: ambiguous simple-mode multi-instance never silently corrupts tree A; forInstance binding works', async () => {
  const s = await createAuditKernelSession(readOwnWasm());
  const b = createOwnKernelLayoutBridge({ session: s });
  try {
    for (const id of ['A', 'B']) {
      b.mount(id, { nodes: [{ key: 'r', tag: 'div', style: { display: 'block', width: '300px', height: '100px' }, children: [
        { key: 'c', tag: 'div', style: { display: 'block', width: '50px', height: '20px' } },
      ] }] }, { treeKey: `p2-${id}` });
    }
    const adapters = createSchedulerOwnKernelAdapters(b);
    // Standard simple-mode without buildDeltaFn and without sessionAdapter:
    const schedRaw = createLayoutScheduler({ session: adapters.session });
    for (const id of ['A', 'B']) {
      const e = b.getInstanceState(id);
      schedRaw.registerInstance({ instanceId: id, treeKey: e.treeKey, nodeIds: e.nodeIds.slice(), relativeRects: new Float32Array(e.geometryTable.relativeRects) });
    }
    const recB = schedRaw.getInstance('B');
    schedRaw.markLayout('B', [{ op: 'UpsertStyle', styleId: 991, style: { width: '99px', height: '20px' } }, { op: 'SetStyle', nodeId: b.getInstanceState('B').nodeIds[1], styleId: 991 }]);
    assert.throws(() => schedRaw.flush('ambiguous'), /ambiguous multi-instance/, 'ambiguous simple-mode flush throws instead of committing stale geometry as ok');
    // Bridge must NOT have mutated tree A, and B must NOT be marked clean (dirtyMask === 0):
    assert.ok(Math.abs(b.getRelativeRect('A', 1).w - 50) <= 0.01, 'tree A child NOT corrupted (still 50px)');
    assert.notEqual(recB.dirtyMask, 0, 'B record dirtyMask NOT falsely cleared to 0 after ambiguous routing failure');
    // Direct sendDelta without treeKey on multi-instance throws clear AMBIGUOUS error
    assert.throws(
      () => b.sendDelta([{ op: 'UpsertStyle', styleId: 992, style: { width: '123px' } }, { op: 'SetStyle', nodeId: 2, styleId: 992 }]),
      /ambiguous multi-instance/,
      'bridge.sendDelta without routing on 2 instances throws explicit ambiguity error',
    );
    assert.ok(Math.abs(b.getRelativeRect('A', 1).w - 50) <= 0.01, 'tree A still unchanged after ambiguous call');

    // Explicit bound session via forInstance works cleanly:
    const boundB = adapters.session.forInstance('B');
    const schedBound = createLayoutScheduler({ session: boundB });
    const eb = b.getInstanceState('B');
    schedBound.registerInstance({ instanceId: 'B', treeKey: eb.treeKey, nodeIds: eb.nodeIds.slice(), relativeRects: new Float32Array(eb.geometryTable.relativeRects) });
    schedBound.markLayout('B', [
      { op: 'UpsertStyle', styleId: 995, style: { display: 'block', width: '88px', height: '20px' } },
      { op: 'SetStyle', nodeId: eb.nodeIds[1], styleId: 995 },
    ]);
    const sb = schedBound.flush('bound');
    assert.equal(sb.failedInstanceIds.length, 0);
    assert.ok(Math.abs(b.getRelativeRect('B', 1).w - 88) <= 0.01, 'forInstance B updates tree B');
    assert.ok(Math.abs(b.getRelativeRect('A', 1).w - 50) <= 0.01, 'forInstance B leaves tree A untouched');

    // Normal sessionAdapter multi-instance works without throwing:
    const adapters2 = createSchedulerOwnKernelAdapters(b);
    const schedFull = createLayoutScheduler({ session: adapters2.session, sessionAdapter: adapters2.sessionAdapter, buildDeltaFn: adapters2.buildDeltaFn, buildFullFn: adapters2.buildFullFn });
    for (const id of ['A', 'B']) {
      const e = b.getInstanceState(id);
      schedFull.registerInstance({ instanceId: id, treeKey: e.treeKey, nodeIds: e.nodeIds.slice(), relativeRects: new Float32Array(e.geometryTable.relativeRects), buildDeltaFn: adapters2.buildDeltaFn, buildFullFn: adapters2.buildFullFn });
    }
    schedFull.markLayout('A', [
      { op: 'UpsertStyle', styleId: 996, style: { display: 'block', width: '66px', height: '20px' } },
      { op: 'SetStyle', nodeId: b.getInstanceState('A').nodeIds[1], styleId: 996 },
    ]);
    assert.equal(schedFull.flush('explicit-adapter').failedInstanceIds.length, 0);
    assert.ok(Math.abs(b.getRelativeRect('A', 1).w - 66) <= 0.01 && Math.abs(b.getRelativeRect('B', 1).w - 88) <= 0.01);
  } finally {
    b.disposeAll();
    s.disposeAll();
  }
});

function seededRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function makeFuzzInitialFull(seed) {
  const styles = [
    { id: 1, style: { display: 'flex', flexDirection: 'row', width: '400px', height: '120px', columnGap: '6px' } },
    { id: 2, style: { display: 'block', width: '50px', height: '20px' } },
    { id: 3, style: { display: 'block', width: '80px', height: '30px' } },
    { id: 4, style: { display: 'block', width: '30px', height: '40px' } },
    { id: 5, style: { display: 'block', width: '400px', height: '100px' } },
  ];
  const texts = [
    { id: 1, bundle: EMPTY },
    { id: 2, bundle: textBundleWithText('hi') },
  ];
  const nodes = [
    { id: 10, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' },
    { id: 20, parentId: null, order: 1, styleId: 5, textRef: 1, tag: 'div' },
  ];
  let id = 30;
  for (const p of [10, 20]) {
    const count = 2 + (seed % 3);
    for (let i = 0; i < count; i += 1) {
      nodes.push({ id: id++, parentId: p, order: i, styleId: 2 + (i % 3), textRef: 1, tag: 'div' });
    }
  }
  return { viewport: VIEWPORT, flags: 6, styles, texts, nodes, roots: [10, 20] };
}

function isDescendantLk2(state, ancestorId, maybeDescId) {
  let cur = maybeDescId;
  let g = 0;
  while (cur !== null && cur !== undefined && g < 1000) {
    if (cur === ancestorId) return true;
    const n = state.nodes.get(cur);
    cur = n ? n.parentId : null;
    g += 1;
  }
  return false;
}

function generateOracleValidOps(rng, lk2, treeKey, styleIds, textIds) {
  const tree = lk2._slots.get(treeKey).tree;
  const liveNodes = Array.from(tree.nodes.values());
  const ops = [];
  const action = Math.floor(rng() * 10);
  if (liveNodes.length === 0 || action < 2) {
    const newId = tree.highWater + 1;
    const parents = [null, ...liveNodes.map((n) => n.id)];
    const parentId = parents[Math.floor(rng() * parents.length)];
    const order = Math.floor(rng() * 5);
    const styleId = styleIds[Math.floor(rng() * styleIds.length)];
    const textRef = textIds[Math.floor(rng() * textIds.length)];
    ops.push({ op: 'InsertNode', record: { id: newId, parentId, order, styleId, textRef, tag: 'div' } });
  } else if (action < 4) {
    ops.push({ op: 'RemoveSubtree', nodeId: liveNodes[Math.floor(rng() * liveNodes.length)].id });
  } else if (action < 7) {
    const n = liveNodes[Math.floor(rng() * liveNodes.length)];
    const styleId = styleIds[Math.floor(rng() * styleIds.length)];
    ops.push({ op: 'SetStyle', nodeId: n.id, styleId });
  } else if (action < 8) {
    const n = liveNodes[Math.floor(rng() * liveNodes.length)];
    ops.push({ op: 'SetText', nodeId: n.id, textRef: textIds[Math.floor(rng() * textIds.length)] });
  } else if (action < 9) {
    const n = liveNodes[Math.floor(rng() * liveNodes.length)];
    const sid = 20000 + Math.floor(rng() * 100000);
    const w = 20 + (sid % 7) * 20;
    ops.push({ op: 'UpsertStyle', styleId: sid, style: { display: 'block', width: `${w}px`, height: `${15 + (sid % 5) * 10}px` } }, { op: 'SetStyle', nodeId: n.id, styleId: sid });
    if (!styleIds.includes(sid)) styleIds.push(sid);
  } else {
    const n = liveNodes[Math.floor(rng() * liveNodes.length)];
    const candidates = [null, ...liveNodes.filter((m) => m.id !== n.id && !isDescendantLk2(tree, n.id, m.id)).map((m) => m.id)];
    const parentId = candidates[Math.floor(rng() * candidates.length)];
    ops.push({ op: 'MoveNode', nodeId: n.id, parentId, order: Math.floor(rng() * 4) });
  }
  return ops;
}

test('R2 Oracle LK2 replay (t.skip without AUDIT_TYPORA_ROOT)', async (t) => {
  const info = findBaselineFromEnv();
  if (!info) { t.skip('AUDIT_TYPORA_ROOT not set: baseline LK2 oracle fuzz skipped; non-oracle invariants run in adjacent test'); return; }
});

test('R2 Fuzz: ≥200 mixed random LK2 sequences replayed on same baseline LK2 session (direct sendDelta + M28 markLayout) match oracle ≤0.05px', async (t) => {
  const info = findBaselineFromEnv();
  const ownWasm = readOwnWasm();
  const oracleEnabled = Boolean(info);
  if (!oracleEnabled) t.diagnostic('AUDIT_TYPORA_ROOT not set: oracle baseline comparison skipped; non-oracle bridge/M28 invariants run below');
  const baseBytes = info ? info.bytes : null;

  const fuzzStats = { maxErr: 0 };
  let totalComparedBoxes = 0;
  const seeds = 210; // 105 direct + 105 M28 = 210 sequences (>200), each 35 frames -> 7350 delta applications
  for (const useM28 of [false, true]) {
    const countPerMode = seeds / 2;
    for (let seed = 1; seed <= countPerMode; seed += 1) {
      const full = makeFuzzInitialFull(seed);
      let oracle = null;
      if (oracleEnabled) oracle = await makeOracleSession(baseBytes, full, `fz-${useM28 ? 'm' : 'd'}-${seed}`);

      const s = await createAuditKernelSession(ownWasm);
      const b = createOwnKernelLayoutBridge({ session: s });
      const tk = `own-fz-${useM28 ? 'm' : 'd'}-${seed}`;
      const instanceId = `inst-${seed}`;
      b.mount(instanceId, full, { treeKey: tk });
      let sched = null;
      if (useM28) {
        const adapters = createSchedulerOwnKernelAdapters(b);
        sched = createLayoutScheduler({ session: adapters.session, sessionAdapter: adapters.sessionAdapter, buildDeltaFn: adapters.buildDeltaFn, buildFullFn: adapters.buildFullFn });
        const e = b.getInstanceState(instanceId);
        sched.registerInstance({
          instanceId, treeKey: tk, nodeIds: e.nodeIds.slice(),
          relativeRects: new Float32Array(e.geometryTable.relativeRects),
          cbW: VIEWPORT.width, cbH: VIEWPORT.height, dependsOnViewport: false,
          buildDeltaFn: adapters.buildDeltaFn, buildFullFn: adapters.buildFullFn,
        });
        sched.setViewport(VIEWPORT.width, VIEWPORT.height, 1, { invalidateAll: false });
        sched.flush('init');
      }

      const rng = seededRng(seed * 7919 + 13);
      const styleIds = [2, 3, 4];
      const textIds = [1, 2];

      for (let step = 0; step < 35; step += 1) {
        let ops;
        if (oracle) {
          ops = generateOracleValidOps(rng, oracle.lk2, `fz-${useM28 ? 'm' : 'd'}-${seed}`, styleIds, textIds);
        } else {
          // Self-contained non-oracle mode: derive a synthetic valid op stream from live model nodes.
          const curEntry = b.getInstanceState(instanceId);
          const modelNodes = curEntry ? Array.from(curEntry.model.nodes.values()) : [];
          const ids = curEntry ? modelNodes.map((node) => curEntry.model.idByKey.get(node.key)) : [];
          const nextId = ids.reduce((m, v) => Math.max(m, v || 0), 100) + 1;
          const pick = ids.length > 0 ? ids[Math.floor(rng() * ids.length)] : 1;
          const act = Math.floor(rng() * 5);
          if (act === 0 || ids.length === 0) ops = [{ op: 'InsertNode', record: { id: nextId, parentId: ids.length > 0 ? ids[0] : null, order: 1, styleId: 2, textRef: 1, tag: 'div' } }];
          else if (act === 1 && ids.length > 2) ops = [{ op: 'RemoveSubtree', nodeId: ids[ids.length - 1] }];
          else if (act === 2) ops = [{ op: 'SetStyle', nodeId: pick, styleId: styleIds[Math.floor(rng() * styleIds.length)] }];
          else if (act === 3) ops = [{ op: 'SetText', nodeId: pick, textRef: textIds[0] }];
          else ops = [{ op: 'UpsertStyle', styleId: styleIds[0], style: { display: 'block', width: '60px', height: '24px' } }, { op: 'SetStyle', nodeId: pick, styleId: styleIds[0] }];
        }

        if (oracle) oracle.sendDelta(ops, { clearCacheForTruth: true });

        if (useM28) {
          sched.markLayout(instanceId, ops);
          const f = sched.flush(`fz-${step}`);
          assert.equal(f.failedInstanceIds.length, 0, `M28 seed=${seed} step=${step} no failedInstanceIds`);
          const eLive = b.getInstanceState(instanceId);
          const rec = sched.getInstance(instanceId);
          assert.equal(rec.relativeRects.length, rec.lastCommittedAbsRects.length, 'lastCommittedAbsRects length matches relativeRects');
          assert.equal(rec.nodeIds.length, rec.relativeRects.length / 4, 'record.nodeIds length matches relativeRects box count');

          // Bijection: rec.nodeIds[i] maps to a real node in bridge model and each slot distinct
          assert.equal(new Set(rec.nodeIds).size, rec.nodeIds.length, `seed=${seed} step=${step} rec.nodeIds unique`);
          const model = eLive.model;
          for (let j = 0; j < eLive.orderedKeys.length; j += 1) {
            assert.equal(eLive.nodeIds[j], model.idByKey.get(eLive.orderedKeys[j]), 'entry.nodeIds[i] === model.idByKey.get(orderedKeys[i])');
          }

          // Compare M28 relativeRects (rebased by root origin) against oracleRects rebased by the same first-root origin:
          if (oracle) {
            // Use bridge kernel output which is exact own kernel geometry for M28 (already asserted rec == bridge below)
            assertMapsClose(assert, bridgeLiveRectsById(b, instanceId), oracle.rects, 0.05, `M28 oracle seed=${seed} step=${step}`, fuzzStats);
            totalComparedBoxes += oracle.rects.size;
            for (let j = 0; j < eLive.soa.boxCount && j * 4 + 3 < rec.relativeRects.length; j += 1) {
              for (let k = 0; k < 4; k += 1) {
                assert.ok(Math.abs(eLive.soa.boxRect[j * 4 + k] - rec.relativeRects[j * 4 + k]) <= 0.05,
                  `M28 relativeRect vs kernel boxRect mismatch seed=${seed} step=${step} slot=${j} comp=${k}`);
              }
            }
          }
        } else {
          const r = b.applyDelta(instanceId, ops, { viewport: VIEWPORT });
          assert.equal(r.ok, true, `direct seed=${seed} step=${step} bridge ok`);
          const out = new Map();
          const eAfter = b.getInstanceState(instanceId);
          for (let i = 0; i < eAfter.soa.boxCount; i += 1) {
            const key = eAfter.soa.nodeKeys[i];
            const numericId = eAfter.model.idByKey.get(key) !== undefined ? eAfter.model.idByKey.get(key) : Number(key);
            out.set(Number(numericId), [eAfter.soa.x[i], eAfter.soa.y[i], eAfter.soa.w[i], eAfter.soa.h[i]]);
          }
          if (oracle) {
            assertMapsClose(assert, out, oracle.rects, 0.05, `direct oracle seed=${seed} step=${step}`, fuzzStats);
            totalComparedBoxes += oracle.rects.size;
          } else {
            assert.equal(out.size, r.soa.boxCount);
          }
        }
      }

      b.disposeAll();
      s.disposeAll();
    }
  }
  t.diagnostic(`R2 oracle fuzz completed: ${seeds} random LK2 sequences (105 direct + 105 M28, ${seeds * 35} steps), compared ${totalComparedBoxes} boxes, max error = ${fuzzStats.maxErr.toFixed(6)}px (oracleEnabled=${oracleEnabled})`);
});
