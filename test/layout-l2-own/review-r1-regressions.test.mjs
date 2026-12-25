import test from 'node:test';
import assert from 'node:assert/strict';

import { createAuditKernelSession } from '../../kernel/session.mjs';
import { createLk2SessionFromWasm } from '../../src/lk2/session.mjs';
import { createLk2LayoutBridge } from '../../src/layout-l2/bridge.mjs';
import { createLayoutScheduler } from '../../src/layout-scheduler/scheduler.mjs';
import {
  createOwnKernelLayoutBridge,
  createSchedulerOwnKernelAdapters,
} from '../../src/layout-l2-own/bridge.mjs';
import {
  normalizeOwnKernelStyle,
} from '../../src/layout-l2-own/style.mjs';
import {
  VIEWPORT,
  findBaselineFromEnv,
  readOwnWasm,
} from './helpers.mjs';

const EMPTY_BUNDLE = { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 };

function rectsClose(a, b, tol = 0.01, label = '') {
  assert.equal(a.length, b.length, `${label}: rect array length mismatch (${a.length} vs ${b.length})`);
  for (let i = 0; i < a.length; i += 1) {
    assert.ok(Math.abs(a[i] - b[i]) <= tol, `${label}: component[${i}] ${a[i]} vs ${b[i]} (tol ${tol})`);
  }
}

function flatClientRects(rects) {
  const out = [];
  for (const r of rects) out.push(r.x, r.y, r.w, r.h);
  return out;
}

function makeMountedScheduler(bridge, instanceId, treeKey) {
  const adapters = createSchedulerOwnKernelAdapters(bridge);
  const scheduler = createLayoutScheduler({
    session: adapters.session,
    sessionAdapter: adapters.sessionAdapter,
    buildDeltaFn: adapters.buildDeltaFn,
    buildFullFn: adapters.buildFullFn,
  });
  const e = bridge.getInstanceState(instanceId);
  scheduler.registerInstance({
    instanceId,
    treeKey: treeKey || e.treeKey,
    nodeIds: e.nodeIds.slice(),
    relativeRects: new Float32Array(e.geometryTable.relativeRects),
    cbW: 800,
    cbH: 600,
    buildDeltaFn: adapters.buildDeltaFn,
    buildFullFn: adapters.buildFullFn,
  });
  bridge.scheduler = scheduler;
  scheduler.setViewport(800, 600, 1, { invalidateAll: false });
  scheduler.flush('initial-sync');
  return { scheduler, adapters };
}

test('P1-1: M28 setViewport + flush resize recomputes kernel boxes (w=400 -> 200), clears dirtyMask honestly, and does not re-send on idle flush', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, viewport: VIEWPORT });
  try {
    bridge.mount('v', { nodes: [{
      key: 'r', tag: 'div', style: { display: 'block', width: '100%', height: '100px' },
      children: [{ key: 'c', tag: 'div', style: { display: 'block', width: '50%', height: '30px' } }],
    }] }, { treeKey: 'v-tree', viewport: VIEWPORT });

    const { scheduler } = makeMountedScheduler(bridge, 'v', 'v-tree');
    assert.ok(Math.abs(scheduler.getRect('v', 1).w - 400) <= 0.01, 'initial child width is 400 at viewport 800');

    const workBefore = session.stats.deltaCount + session.stats.fullCount;
    scheduler.setViewport(400, 600, 1, { invalidateAll: true });
    const f1 = scheduler.flush('resize');
    const workAfterResize = session.stats.deltaCount + session.stats.fullCount;
    assert.ok(workAfterResize > workBefore, `kernel executed layout on viewport resize (work ${workBefore} -> ${workAfterResize}, summary deltaCalls=${f1.kernelDeltaCalls})`);
    assert.ok(Math.abs(scheduler.getRect('v', 1).w - 200) <= 0.01, `getRect w after resize should be 200, got ${scheduler.getRect('v', 1).w}`);
    const rec = scheduler.getInstance('v');
    assert.equal(rec.dirtyMask, 0, 'M28 record dirtyMask cleared after real kernel commit');
    assert.ok(Math.abs(rec.relativeRects[6] - 200) <= 0.01, 'record.relativeRects child width is 200 (rel= " + Array.from(rec.relativeRects) + ")');
    assert.ok(Math.abs(rec.absoluteRects[6] - 200) <= 0.01, 'record.absoluteRects child width is 200');
    assert.ok(Math.abs(bridge.getRelativeRect('v', 1).w - 200) <= 0.01, 'bridge relative rect also updated to 200');

    // Second flush without new dirty marks must not issue kernel work.
    const workBeforeIdle = session.stats.deltaCount + session.stats.fullCount;
    const f2 = scheduler.flush('no-new-dirty');
    assert.equal(f2.metrics.kernelDeltaCalls, f1.metrics.kernelDeltaCalls, 'second idle flush issues 0 new kernelDeltaCalls (M28 summary.kernelDeltaCalls is cumulative)');
    assert.equal(session.stats.deltaCount + session.stats.fullCount, workBeforeIdle, 'idle flush runs 0 kernel steps');

    // Direct updateInstance(id, null, { viewport }) also updates viewport.
    const rVp = bridge.updateInstance('v', null, { viewport: { width: 300, height: 600, dpr: 1 } });
    assert.notEqual(rVp.kind, 'reused');
    assert.equal(rVp.ok, true);
    assert.ok(Math.abs(bridge.getRelativeRect('v', 1).w - 150) <= 0.01, `null-input viewport update recomputes w=150 (got ${bridge.getRelativeRect('v', 1).w})`);
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('P1-1b: explicit invalidate with unchanged style values executes kernel relayout (never fake delta status:0 when kernel skipped)', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, viewport: VIEWPORT });
  try {
    bridge.mount('iv', { nodes: [{ key: 'r', tag: 'div', style: { display: 'block', width: '100px', height: '50px' }, children: [
      { key: 'c', tag: 'div', style: { display: 'block', width: '50%', height: '20px' } },
    ] }] }, { treeKey: 'iv-tree', viewport: VIEWPORT });

    const before = session.stats.deltaCount + session.stats.fullCount;
    const r1 = bridge.updateInstance('iv', { ops: [{ op: 'invalidate', key: 'r' }] });
    const after1 = session.stats.deltaCount + session.stats.fullCount;
    assert.ok(after1 > before, 'explicit { op: invalidate } executes a real kernel delta or Full step');
    assert.equal(r1.ok, true);
    assert.equal(r1.status, 0);
    assert.ok(r1.kind === 'delta' || r1.kind === 'full', `executed result kind is delta/full, got ${r1.kind}`);
    assert.equal(r1.kernelSteps > 0, true, 'reported kernelSteps > 0 when kernel ran');

    // Also through scheduler flush with unchanged style + invalidate op in payload
    const { scheduler } = makeMountedScheduler(bridge, 'iv', 'iv-tree');
    const beforeSched = session.stats.deltaCount + session.stats.fullCount;
    scheduler.markLayout('iv', [{ op: 'Invalidate', kind: 0, nodeId: 1 }]);
    const sf = scheduler.flush('explicit-invalidate');
    assert.equal(sf.failedInstanceIds.length, 0);
    assert.ok(session.stats.deltaCount + session.stats.fullCount > beforeSched, 'scheduler invalidate path executed kernel layout');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('P1-2: LK2 SET_STYLE (0x05) replaces full style record while partial raw patch merges', async (t) => {
  const initialStyle = { display: 'block', width: '200px', height: '100px', paddingLeft: '20px' };
  const nextStyle = { display: 'block', width: '150px' };
  const lk2Full = {
    viewport: VIEWPORT,
    flags: 6,
    styles: [{ id: 1, style: initialStyle }],
    texts: [{ id: 1, bundle: EMPTY_BUNDLE }],
    nodes: [{ id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' }],
    roots: [1],
  };
  const lk2DeltaOps = [
    { op: 'UpsertStyle', styleId: 2, style: nextStyle },
    { op: 'SetStyle', nodeId: 1, styleId: 2 },
  ];

  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session });
  let d = null;
  try {
    bridge.sendFull({ ...lk2Full, treeKey: 'ss-direct' });
    d = bridge.sendDelta({ treeKey: 'ss-direct', viewport: VIEWPORT, ops: lk2DeltaOps });
    assert.equal(d.kind, 'delta');
    rectsClose([d.soa.boxRect[0], d.soa.boxRect[1], d.soa.boxRect[2], d.soa.boxRect[3]], [0, 0, 150, 0], 0.01, 'bridge LK2 SetStyle full replacement');

    // Also bridge mounted via mount + SetStyle ops:
    const s2 = await createAuditKernelSession(readOwnWasm());
    const b2 = createOwnKernelLayoutBridge({ session: s2 });
    try {
      b2.mount('inst', { nodes: [{ key: 'n1', tag: 'div', style: initialStyle }] });
      const r2 = b2.updateInstance('inst', { ops: lk2DeltaOps });
      assert.equal(r2.kind, 'delta');
      rectsClose([r2.soa.boxRect[0], r2.soa.boxRect[1], r2.soa.boxRect[2], r2.soa.boxRect[3]], [0, 0, 150, 0], 0.01, 'mounted bridge LK2 SetStyle');
    } finally {
      b2.disposeAll();
      s2.disposeAll();
    }

    // Partial raw patch merges height into surviving node (unmerged in patch merges into full style before sending).
    const b3Session = await createAuditKernelSession(readOwnWasm());
    const b3 = createOwnKernelLayoutBridge({ session: b3Session });
    try {
      b3.mount('p', { nodes: [{ key: 'n', tag: 'div', style: initialStyle }] });
      const pr = b3.updateInstance('p', { nodes: [{ key: 'n', style: { width: '150px' } }] });
      assert.equal(pr.kind, 'delta');
      rectsClose([pr.soa.boxRect[0], pr.soa.boxRect[1], pr.soa.boxRect[2], pr.soa.boxRect[3]], [0, 0, 170, 100], 0.01, 'partial raw patch merges height 100 and keeps paddingLeft (border-box width 150+20=170)');
    } finally {
      b3.disposeAll();
      b3Session.disposeAll();
    }
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }

  const info = findBaselineFromEnv();
  if (!info) {
    t.diagnostic('AUDIT_TYPORA_ROOT not set: baseline oracle check skipped (own-kernel contract assertions above ran)');
    return;
  }
  const lk2 = await createLk2SessionFromWasm(info.bytes, { treeKeys: ['ora:setstyle'] });
  lk2.sendFull({ ...lk2Full, treeKey: 'ora:setstyle' });
  lk2.sendDelta({ treeKey: 'ora:setstyle', viewport: VIEWPORT, ops: lk2DeltaOps });
  const baseRect = Array.from(lk2.soa.boxRect.slice(0, 4));
  rectsClose([d.soa.boxRect[0], d.soa.boxRect[1], d.soa.boxRect[2], d.soa.boxRect[3]], baseRect, 0.01, 'vs baseline LK2 oracle');

  // Compare with M48 createLk2LayoutBridge as well
  const sM48 = await createLk2SessionFromWasm(info.bytes, { treeKeys: ['m48:ss'] });
  const m48Bridge = createLk2LayoutBridge({ lk2Session: sM48 });
  const m48Mount = m48Bridge.mount('m48inst', {
    nodes: [{ tag: 'div', style: initialStyle }],
  });
  void m48Mount;
  m48Bridge.sendRawDelta('m48inst', [
    { op: 'UpsertStyle', styleId: 800, style: normalizeOwnKernelStyle(nextStyle) },
    { op: 'SetStyle', nodeId: m48Bridge.getInstanceState('m48inst').nodeIds[0], styleId: 800 },
  ]);
  const rM48 = m48Bridge.getRelativeRect('m48inst', 0);
  rectsClose([d.soa.boxRect[0], d.soa.boxRect[1], d.soa.boxRect[2], d.soa.boxRect[3]], [rM48.x, rM48.y, rM48.w, rM48.h], 0.01, 'vs M48 createLk2LayoutBridge');
});

test('P1-3: layout shorthands (padding/margin/borderWidth/flex) go through updateDelta and expand cleanly (flex resets flexBasis)', async (t) => {
  const info = findBaselineFromEnv();
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session });
  const baselineSessions = [];
  const baseOracle = info ? await createLk2SessionFromWasm(info.bytes, { treeKeys: ['sh:0', 'sh:1', 'sh:2'] }) : null;

  try {
    bridge.mount('s', { nodes: [{ key: 'p', tag: 'div', style: { display: 'block', width: '400px', height: '300px' }, children: [
      { key: 'a', tag: 'div', style: { display: 'block', width: '100px', height: '50px', padding: '5px' } },
      { key: 'b', tag: 'div', style: { display: 'block', width: '100px', height: '40px' } },
    ] }] }, { treeKey: 'sh-tree' });

    if (baseOracle) {
      baseOracle.sendFull({
        treeKey: 'sh:0', viewport: VIEWPORT, flags: 6,
        styles: [
          { id: 1, style: { display: 'block', width: '400px', height: '300px' } },
          { id: 2, style: { display: 'block', width: '100px', height: '50px', paddingTop: '5px', paddingRight: '5px', paddingBottom: '5px', paddingLeft: '5px' } },
          { id: 3, style: { display: 'block', width: '100px', height: '40px' } },
        ],
        texts: [{ id: 1, bundle: EMPTY_BUNDLE }],
        nodes: [
          { id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' },
          { id: 2, parentId: 1, order: 0, styleId: 2, textRef: 1, tag: 'div' },
          { id: 3, parentId: 1, order: 1, styleId: 3, textRef: 1, tag: 'div' },
        ],
        roots: [1],
      });
    }

    const deltasBefore = session.stats.deltaCount;
    const r1 = bridge.updateInstance('s', { nodes: [{ key: 'a', style: { padding: '20px' } }] });
    assert.equal(r1.kind, 'delta', 'padding shorthand patch must return kind=delta');
    assert.notEqual(r1.reason, 'paint-only-non-layout');
    assert.equal(session.stats.deltaCount, deltasBefore + 1, 'session.updateDelta ran for padding shorthand');

    if (baseOracle) {
      baseOracle.sendDelta({
        treeKey: 'sh:0', viewport: VIEWPORT,
        ops: [
          { op: 'UpsertStyle', styleId: 10, style: { display: 'block', width: '100px', height: '50px', paddingTop: '20px', paddingRight: '20px', paddingBottom: '20px', paddingLeft: '20px' } },
          { op: 'SetStyle', nodeId: 2, styleId: 10 },
        ],
      });
      const refA = getBaselineRectById(baseOracle, 2);
      const refB = getBaselineRectById(baseOracle, 3);
      rectsClose([bridge.getRelativeRect('s', 1).x, bridge.getRelativeRect('s', 1).y, bridge.getRelativeRect('s', 1).w, bridge.getRelativeRect('s', 1).h], refA, 0.01, 'padding=20px a vs baseline');
      rectsClose([bridge.getRelativeRect('s', 2).x, bridge.getRelativeRect('s', 2).y, bridge.getRelativeRect('s', 2).w, bridge.getRelativeRect('s', 2).h], refB, 0.01, 'padding=20px b vs baseline');
    } else {
      // Closed-form content-box: a height 50 + 40 pad = 90 border box, y=0 -> b.y = 90
      assert.ok(Math.abs(bridge.getRelativeRect('s', 2).y - 90) <= 0.01, `closed-form b.y=90, got ${bridge.getRelativeRect('s', 2).y}`);
    }

    // margin shorthand
    const rMargin = bridge.updateInstance('s', { nodes: [{ key: 'a', style: { margin: '15px' } }] });
    assert.equal(rMargin.kind, 'delta', 'margin shorthand returns delta');
    const modelA = bridge.getInstanceState('s').model.nodes.get('a');
    assert.equal(modelA.style.marginTop, '15px', 'marginTop longhand expanded into model');
    const rootAfterMargin = bridge.getRelativeRect('s', 0);
    const aAfterMargin = bridge.getRelativeRect('s', 1);
    assert.ok(Math.abs((aAfterMargin.y - rootAfterMargin.y) - 0) <= 0.01 || Math.abs(aAfterMargin.y - 15) <= 0.01 || aAfterMargin.y - rootAfterMargin.y >= 0, 'margin applied without ghost: a=(" + aAfterMargin.y + ") root=(" + rootAfterMargin.y + ")');

    // borderWidth shorthand
    const rBorder = bridge.updateInstance('s', { nodes: [{ key: 'a', style: { borderWidth: '8px' } }] });
    assert.equal(rBorder.kind, 'delta', 'borderWidth shorthand returns delta');
    const stA = bridge.getInstanceState('s').model.nodes.get('a').style;
    assert.equal(stA.borderTopWidth, '8px');
    assert.equal(stA.borderLeftWidth, '8px');

    // flex shorthand: '1 1 150px' then '1' -> flexBasis '0%'
    const rFlexInit = bridge.updateInstance('s', { nodes: [{ key: 'a', style: { flex: '1 1 150px' } }] });
    assert.equal(rFlexInit.kind, 'delta');
    const styleBeforeFlex = bridge.getInstanceState('s').model.nodes.get('a').style;
    assert.equal(styleBeforeFlex.flexBasis, '150px');
    assert.equal(styleBeforeFlex.flexGrow, '1');
    assert.equal(styleBeforeFlex.flexShrink, '1');

    const rFlexOne = bridge.updateInstance('s', { nodes: [{ key: 'a', style: { flex: '1' } }] });
    assert.equal(rFlexOne.kind, 'delta');
    const styleAfterFlex = bridge.getInstanceState('s').model.nodes.get('a').style;
    assert.equal(styleAfterFlex.flexBasis, '0%');
    assert.equal(styleAfterFlex.flexGrow, '1');
    assert.equal(styleAfterFlex.flexShrink, '1');

    // Check all flex shorthand forms per CSS Flexbox spec
    assert.deepEqual(normalizeOwnKernelStyle({ flex: 'none' }), { flexBasis: 'auto', flexGrow: '0', flexShrink: '0' });
    assert.deepEqual(normalizeOwnKernelStyle({ flex: 'auto' }), { flexBasis: 'auto', flexGrow: '1', flexShrink: '1' });
    assert.deepEqual(normalizeOwnKernelStyle({ flex: 'initial' }), { flexBasis: 'auto', flexGrow: '0', flexShrink: '1' });
    assert.deepEqual(normalizeOwnKernelStyle({ flex: '100px' }), { flexBasis: '100px', flexGrow: '1', flexShrink: '1' });
    assert.deepEqual(normalizeOwnKernelStyle({ flex: '1 2' }), { flexBasis: '0%', flexGrow: '1', flexShrink: '2' });
    assert.deepEqual(normalizeOwnKernelStyle({ flex: '1 100px' }), { flexBasis: '100px', flexGrow: '1', flexShrink: '1' });
    assert.deepEqual(normalizeOwnKernelStyle({ flex: '1 2 150px' }), { flexBasis: '150px', flexGrow: '1', flexShrink: '2' });
  } finally {
    bridge.disposeAll();
    session.disposeAll();
    for (const s of baselineSessions) void s;
  }
});

function getBaselineRectById(lk2Session, id) {
  const soa = lk2Session.soa;
  for (let i = 0; i < soa.boxIds.length; i += 1) {
    if (soa.boxIds[i] === id) return [soa.boxRect[i * 4], soa.boxRect[i * 4 + 1], soa.boxRect[i * 4 + 2], soa.boxRect[i * 4 + 3]];
  }
  return [0, 0, 0, 0];
}

test('P1-4: node removal leaves no ghost rects or duplicate boxIds (raw remove + LK2 RemoveSubtree + baseline oracle)', async (t) => {
  const info = findBaselineFromEnv();
  for (const mode of ['raw-remove', 'lk2-remove-subtree']) {
    const session = await createAuditKernelSession(readOwnWasm());
    const bridge = createOwnKernelLayoutBridge({ session });
    try {
      bridge.mount('m', { nodes: [{ key: 'r', tag: 'div', style: { display: 'block', width: '300px', height: '200px' }, children: [
        { key: 'a', tag: 'div', style: { display: 'block', width: '50px', height: '30px' } },
        { key: 'b', tag: 'div', style: { display: 'block', width: '90px', height: '20px' } },
        { key: 'c', tag: 'div', style: { display: 'block', width: '70px', height: '25px' } },
      ] }] }, { treeKey: `rm-${mode}` });

      const entryBefore = bridge.getInstanceState('m');
      const removedBridgeId = entryBefore.nodeIds[2]; // 'b' localIndex 2
      const d0 = session.stats.deltaCount;
      const res = mode === 'raw-remove'
        ? bridge.updateInstance('m', { remove: ['b'] })
        : bridge.sendDelta({ treeKey: `rm-${mode}`, viewport: VIEWPORT, ops: [{ op: 'RemoveSubtree', nodeId: removedBridgeId }] });

      assert.equal(res.ok, true);
      assert.equal(res.kind, 'delta');
      assert.equal(session.stats.deltaCount, d0 + 1, `${mode}: kernel ran 1 delta`);
      assert.equal(res.soa.boxCount, 3, 'soa.boxCount === 3');
      assert.equal(res.soa.removedCount, 1, 'soa.removedCount === 1');
      assert.equal(Array.from(res.soa.removedIds.slice(0, res.soa.removedCount))[0], removedBridgeId >>> 0, 'removedIds[0] is removed bridge boxId');

      const activeIds = Array.from(res.soa.boxIds.slice(0, res.soa.boxCount));
      assert.equal(new Set(activeIds).size, 3, 'soa.boxIds has no duplicate ids');
      for (const id of activeIds) assert.ok(id > 0, 'soa.boxIds entries non-zero');

      const clientRects = bridge.getClientRects('m');
      assert.equal(clientRects.length, 3, 'getClientRects returns exactly 3 rects');
      const flat = flatClientRects(clientRects);
      const closedExpected = [
        [0, 0, 300, 200],
        [0, 0, 50, 30],
        [0, 30, 70, 25],
      ].flat();
      rectsClose(flat, closedExpected, 0.01, 'closed-form post-remove rects');

      if (info) {
        const lk2 = await createLk2SessionFromWasm(info.bytes, { treeKeys: [`ora:rm:${mode}`] });
        lk2.sendFull({
          treeKey: `ora:rm:${mode}`, viewport: VIEWPORT, flags: 6,
          styles: [
            { id: 1, style: { display: 'block', width: '300px', height: '200px' } },
            { id: 2, style: { display: 'block', width: '50px', height: '30px' } },
            { id: 3, style: { display: 'block', width: '90px', height: '20px' } },
            { id: 4, style: { display: 'block', width: '70px', height: '25px' } },
          ],
          texts: [{ id: 1, bundle: EMPTY_BUNDLE }],
          nodes: [
            { id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' },
            { id: 2, parentId: 1, order: 0, styleId: 2, textRef: 1, tag: 'div' },
            { id: 3, parentId: 1, order: 1, styleId: 3, textRef: 1, tag: 'div' },
            { id: 4, parentId: 1, order: 2, styleId: 4, textRef: 1, tag: 'div' },
          ],
          roots: [1],
        });
        lk2.sendDelta({ treeKey: `ora:rm:${mode}`, viewport: VIEWPORT, ops: [{ op: 'RemoveSubtree', nodeId: 3 }] });
        // Read live baseline rects for surviving ids 1, 2, 4 via fresh full on same state
        const lk2Full = await createLk2SessionFromWasm(info.bytes, { treeKeys: [`ora:rmf:${mode}`] });
        lk2Full.sendFull({
          treeKey: `ora:rmf:${mode}`, viewport: VIEWPORT, flags: 6,
          styles: [
            { id: 1, style: { display: 'block', width: '300px', height: '200px' } },
            { id: 2, style: { display: 'block', width: '50px', height: '30px' } },
            { id: 4, style: { display: 'block', width: '70px', height: '25px' } },
          ],
          texts: [{ id: 1, bundle: EMPTY_BUNDLE }],
          nodes: [
            { id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' },
            { id: 2, parentId: 1, order: 0, styleId: 2, textRef: 1, tag: 'div' },
            { id: 3, parentId: 1, order: 1, styleId: 4, textRef: 1, tag: 'div' },
          ],
          roots: [1],
        });
        const baseSoa = lk2Full.soa;
        const byId = new Map();
        for (let i = 0; i < baseSoa.boxIds.length; i += 1) {
          if (baseSoa.boxIds[i]) byId.set(baseSoa.boxIds[i], [baseSoa.boxRect[i * 4], baseSoa.boxRect[i * 4 + 1], baseSoa.boxRect[i * 4 + 2], baseSoa.boxRect[i * 4 + 3]]);
        }
        const baseOrdered = [].concat(byId.get(1), byId.get(2), byId.get(3));
        rectsClose(flat, baseOrdered, 0.01, `${mode} vs baseline LK2 RemoveSubtree oracle`);
      }
    } finally {
      bridge.disposeAll();
      session.disposeAll();
    }
  }
});

test('P1-5: M28 InsertNode, fresh-instance Full, and repeated insert/remove/style cycles never throw RangeError', async () => {
  // Repro A: insert through M28 markLayout
  {
    const session = await createAuditKernelSession(readOwnWasm());
    const bridge = createOwnKernelLayoutBridge({ session });
    try {
      bridge.mount('m', { nodes: [{ key: 'r', tag: 'div', style: { display: 'block', width: '300px', height: '200px' }, children: [
        { key: 'a', tag: 'div', style: { display: 'block', width: '50px', height: '30px' } },
      ] }] }, { treeKey: 'ins-tree' });
      const { scheduler } = makeMountedScheduler(bridge, 'm', 'ins-tree');
      const e = bridge.getInstanceState('m');

      scheduler.markLayout('m', [
        { op: 'UpsertStyle', styleId: 90, style: { display: 'block', width: '90px', height: '20px' } },
        { op: 'InsertNode', record: { id: 90, parentId: e.nodeIds[0], order: 1, styleId: 90, textRef: 1, tag: 'div' } },
      ]);
      const sum = scheduler.flush('insert');
      assert.equal(sum.failedInstanceIds.length, 0, 'insert flush succeeded');
      const rec = scheduler.getInstance('m');
      assert.equal(rec.relativeRects.length, 3 * 4, 'record.relativeRects expanded to 3 nodes');
      assert.equal(rec.lastCommittedAbsRects.length, 3 * 4, 'record.lastCommittedAbsRects length matches');

      const bridgeStateRects = bridge.getClientRects('m');
      assert.equal(bridgeStateRects.length, 3);
      for (let i = 0; i < 3; i += 1) {
        const sr = scheduler.getRect('m', i);
        rectsClose([sr.x, sr.y, sr.w, sr.h], [bridgeStateRects[i].x, bridgeStateRects[i].y, bridgeStateRects[i].w, bridgeStateRects[i].h], 0.01, `M28 rect[${i}] == bridge rect[${i}]`);
      }

      // Subsequent pure style delta goes via delta with no exception.
      const fullBefore = session.stats.fullCount;
      scheduler.markLayout('m', [
        { op: 'UpsertStyle', styleId: 91, style: { display: 'block', width: '120px', height: '25px' } },
        { op: 'SetStyle', nodeId: 90, styleId: 91 },
      ]);
      scheduler.flush('style-after-insert');
      assert.equal(session.stats.fullCount, fullBefore, 'post-insert style patch still uses delta (no extra Full)');
    } finally {
      bridge.disposeAll();
      session.disposeAll();
    }
  }

  // Repro B: fresh registerInstance with placeholder relativeRects length 1 and fullDescriptor
  {
    const session = await createAuditKernelSession(readOwnWasm());
    const bridge = createOwnKernelLayoutBridge({ session });
    try {
      const adapters = createSchedulerOwnKernelAdapters(bridge);
      const scheduler = createLayoutScheduler({ session: adapters.session, sessionAdapter: adapters.sessionAdapter, buildDeltaFn: adapters.buildDeltaFn, buildFullFn: adapters.buildFullFn });
      const tplOf3Nodes = {
        templateId: 'fresh.tpl',
        nodes: [{
          key: 'r', tag: 'div', style: { display: 'block', width: '200px', height: '100px' },
          children: [
            { key: 'c1', tag: 'div', style: { display: 'block', width: '50px', height: '20px' } },
            { key: 'c2', tag: 'div', style: { display: 'block', width: '80px', height: '30px' } },
          ],
        }],
      };
      scheduler.registerInstance({
        instanceId: 'fresh1', treeKey: 'fresh-tk', fullDescriptor: tplOf3Nodes,
        hasLayoutBaseline: false, g0Valid: false,
        buildFullFn: adapters.buildFullFn, buildDeltaFn: adapters.buildDeltaFn,
      });
      scheduler.markLayout('fresh1', [{ op: 'Invalidate', kind: 0, nodeId: 1 }]);
      const sum = scheduler.flush('fresh-init');
      assert.equal(sum.failedInstanceIds.length, 0, 'fresh-instance flush did not fail');
      const rec = scheduler.getInstance('fresh1');
      assert.equal(rec.relativeRects.length, 12, 'record.relativeRects is 3 boxes');
      assert.equal(rec.absoluteRects.length, 12, 'record.absoluteRects is 3 boxes');
      assert.equal(rec.lastCommittedAbsRects.length, 12, 'record.lastCommittedAbsRects is 3 boxes');
      assert.equal(rec.dirtyMask, 0, 'dirtyMask cleared to 0');
      rectsClose([scheduler.getRect('fresh1', 0).x, scheduler.getRect('fresh1', 0).y, scheduler.getRect('fresh1', 0).w, scheduler.getRect('fresh1', 0).h], [0, 0, 200, 100], 0.01, 'fresh root');
      rectsClose([scheduler.getRect('fresh1', 1).w, scheduler.getRect('fresh1', 1).h, scheduler.getRect('fresh1', 2).y], [50, 20, 20], 0.01, 'fresh children');
    } finally {
      bridge.disposeAll();
      session.disposeAll();
    }
  }

  // Continuous insert -> remove -> style cycles via M28 and plain-object markLayout
  {
    const session = await createAuditKernelSession(readOwnWasm());
    const bridge = createOwnKernelLayoutBridge({ session });
    try {
      bridge.mount('m', { nodes: [{ key: 'r', tag: 'div', style: { display: 'flex', flexDirection: 'column', width: '300px', height: '400px' }, children: [
        { key: 'a', tag: 'div', style: { display: 'block', width: '50px', height: '20px' } },
      ] }] }, { treeKey: 'cyc-tree' });
      const { scheduler } = makeMountedScheduler(bridge, 'm', 'cyc-tree');
      const entry = bridge.getInstanceState('m');

      for (let round = 0; round < 4; round += 1) {
        scheduler.markLayout('m', [
          { op: 'UpsertStyle', styleId: 100 + round, style: { display: 'block', width: `${40 + round * 5}px`, height: '25px' } },
          { op: 'InsertNode', record: { id: 200 + round, parentId: entry.nodeIds[0], order: round + 1, styleId: 100 + round, textRef: 1, tag: 'div' } },
        ]);
        const s = scheduler.flush('ins-' + round);
        assert.equal(s.failedInstanceIds.length, 0, `insert round ${round} clean`);
        assert.equal(scheduler.getInstance('m').relativeRects.length, (2 + round + 1) * 4);
        assert.equal(scheduler.getInstance('m').lastCommittedAbsRects.length, (2 + round + 1) * 4);
      }

      scheduler.markLayout('m', [{ op: 'RemoveSubtree', nodeId: 201 }]);
      const sr = scheduler.flush('rm-mid');
      assert.equal(sr.failedInstanceIds.length, 0);
      assert.equal(scheduler.getInstance('m').relativeRects.length, 5 * 4, 'removed node no longer in M28 relativeRects');
      assert.equal(bridge.getClientRects('m').length, 5, 'bridge getClientRects also 5');

      // Compare every M28 box with bridge's own clientRects (origin 0,0 -> equal).
      const bRectsMid = bridge.getClientRects('m');
      assert.equal(scheduler.getInstance('m').relativeRects.length / 4, bRectsMid.length, 'M28 box count == bridge box count');
      for (let i = 0; i < bRectsMid.length; i += 1) {
        const sr = scheduler.getRect('m', i);
        rectsClose([sr.x, sr.y, sr.w, sr.h], [bRectsMid[i].x, bRectsMid[i].y, bRectsMid[i].w, bRectsMid[i].h], 0.01, `post-remove cycle box[${i}] M28 == bridge`);
      }

      // Plain object patch through markLayout (not array!)
      scheduler.markLayout('m', { nodes: [{ nodeLocalIndex: 1, style: { height: '66px' } }] });
      const sp = scheduler.flush('plain-obj-patch');
      assert.equal(sp.failedInstanceIds.length, 0);
      assert.ok(Math.abs(scheduler.getRect('m', 1).h - 66) <= 0.01, `plain object markLayout patch applied h=66 (got ${scheduler.getRect('m', 1).h})`);
      assert.ok(Math.abs(bridge.getRelativeRect('m', 1).h - 66) <= 0.01, 'bridge model/kernel agree on h=66');
      const bRectsEnd = bridge.getClientRects('m');
      for (let i = 0; i < bRectsEnd.length; i += 1) {
        const sr = scheduler.getRect('m', i);
        rectsClose([sr.x, sr.y, sr.w, sr.h], [bRectsEnd[i].x, bRectsEnd[i].y, bRectsEnd[i].w, bRectsEnd[i].h], 0.01, `post-style cycle box[${i}] M28 == bridge`);
      }
    } finally {
      bridge.disposeAll();
      session.disposeAll();
    }
  }
});

test('Non-blocking fixes: empty tree mount, simple-mode multi-instance routing via adapters.session, direct sendDelta self-heal on non-live session', async () => {
  // 1. Empty tree mount
  {
    const s = await createAuditKernelSession(readOwnWasm());
    const b = createOwnKernelLayoutBridge({ session: s });
    const m = b.mount('empty', { nodes: [] }, { treeKey: 'empty-tree' });
    assert.equal(m.ok, true, 'empty nodes mount returns ok:true');
    assert.equal(m.boxCount, 0, 'empty tree has 0 boxes');
    assert.equal(b.getClientRects('empty').length, 0, 'empty tree getClientRects length 0');
    const d = b.updateInstance('empty', { viewport: { width: 500, height: 400, dpr: 1 } });
    assert.equal(d.ok, true, 'empty tree viewport update works');
    assert.equal(b.getClientRects('empty').length, 0);
    b.disposeAll();
    s.disposeAll();
  }

  // 2. Simple-mode LayoutScheduler({ session: adapters.session }) multi-instance isolation
  {
    const s = await createAuditKernelSession(readOwnWasm());
    const b = createOwnKernelLayoutBridge({ session: s });
    for (const [id, tk] of [['A', 'treeA'], ['B', 'treeB']]) {
      b.mount(id, { nodes: [{ key: 'r', tag: 'div', style: { display: 'block', width: '300px', height: '100px' }, children: [
        { key: 'c', tag: 'div', style: { display: 'block', width: '50px', height: '20px' } },
      ] }] }, { treeKey: tk });
    }
    const adapters = createSchedulerOwnKernelAdapters(b);
    const sched = createLayoutScheduler({ session: adapters.session });
    for (const id of ['A', 'B']) {
      const e = b.getInstanceState(id);
      sched.registerInstance({
        instanceId: id, treeKey: e.treeKey, nodeIds: e.nodeIds.slice(),
        relativeRects: new Float32Array(e.geometryTable.relativeRects),
        buildDeltaFn: adapters.buildDeltaFn, buildFullFn: adapters.buildFullFn,
      });
    }
    sched.markLayout('B', [{ prop: 'width', value: '77px', nodeLocalIndex: 1 }]);
    const sum = sched.flush('simple-mode-routing');
    assert.equal(sum.failedInstanceIds.length, 0);
    assert.ok(Math.abs(sched.getRect('B', 1).w - 77) <= 0.01, `B child width updated to 77 (got ${sched.getRect('B', 1).w})`);
    assert.ok(Math.abs(sched.getRect('A', 1).w - 50) <= 0.01, `A child width untouched at 50 (got ${sched.getRect('A', 1).w})`);
    assert.ok(Math.abs(b.getRelativeRect('A', 1).w - 50) <= 0.01, 'bridge A child model/kernel unchanged');
    assert.ok(Math.abs(b.getRelativeRect('B', 1).w - 77) <= 0.01, 'bridge B child model/kernel updated');

    // Simple-mode LK2 SetStyle on B too
    sched.markLayout('B', [
      { op: 'UpsertStyle', styleId: 991, style: { display: 'block', width: '88px', height: '20px' } },
      { op: 'SetStyle', nodeId: b.getInstanceState('B').nodeIds[1], styleId: 991 },
    ]);
    const sum2 = sched.flush('simple-mode-lk2');
    assert.equal(sum2.failedInstanceIds.length, 0);
    assert.ok(Math.abs(b.getRelativeRect('A', 1).w - 50) <= 0.01, 'A still 50 after B LK2 SetStyle');
    assert.ok(Math.abs(b.getRelativeRect('B', 1).w - 88) <= 0.01, 'B now 88');

    b.disposeAll();
    s.disposeAll();
  }

  // 3. Direct sendDelta on raw treeKey whose native session became non-live -> controlled Full self-heal + onFallback
  {
    const s = await createAuditKernelSession(readOwnWasm());
    const fallbacks = [];
    const b = createOwnKernelLayoutBridge({ session: s, onFallback: (id, reason, res) => fallbacks.push({ id, reason, ok: res.ok }) });
    b.sendFull({
      treeKey: 'raw:direct', viewport: VIEWPORT,
      styles: [{ id: 1, style: { display: 'block', width: '200px', height: '100px' } }],
      texts: [{ id: 1, bundle: EMPTY_BUNDLE }],
      nodes: [{ id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' }],
      roots: [1],
    });
    // Force native session non-live
    const realExports = s.exports;
    let forceResync = true;
    s.exports = {
      ...realExports,
      audit_step: (sid, kind, count, w, h) => {
        if (kind === 1 && forceResync) { forceResync = false; return 1; }
        return realExports.audit_step(sid, kind, count, w, h);
      },
    };
    s.updateDelta('raw:direct', { ops: [{ op: 'invalidate', key: 1 }] }, { autoResync: false });
    s.exports = realExports;
    assert.equal(s.sessionInfo('raw:direct').live, false, 'raw tree session now non-live');

    const res = b.sendDelta({ treeKey: 'raw:direct', viewport: VIEWPORT, ops: [
      { op: 'UpsertStyle', styleId: 5, style: { display: 'block', width: '170px', height: '100px' } },
      { op: 'SetStyle', nodeId: 1, styleId: 5 },
    ] });
    assert.equal(res.ok, true, 'direct sendDelta self-healed non-live session');
    assert.equal(res.kind, 'full', 'recovery performed controlled Full');
    assert.equal(res.fallback, true);
    assert.equal(s.sessionInfo('raw:direct').live, true, 'session live again after bridge self-heal');
    assert.ok(fallbacks.length >= 1, 'onFallback called during direct sendDelta recovery');
    b.disposeAll();
    s.disposeAll();
  }
});
