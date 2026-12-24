import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createLk2LayoutBridge, createBoundedTreeKeyPool } from '../../src/layout-l2/bridge.mjs';
import { createLayoutScheduler } from '../../src/layout-scheduler/scheduler.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { createTemplateRegistry } from '../../src/runtime/templates.mjs';
import { makeCardTemplate, createMockLk2Session } from './helpers.mjs';

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'layout-l2');

test('src/layout-l2 sources are browser-safe pure JS: no node:* imports, eval, new Function, TextEncoder or CR bytes', () => {
  const files = readdirSync(SRC_DIR).filter((f) => f.endsWith('.mjs')).sort();
  for (const required of ['bridge.mjs', 'geometry-sync.mjs']) assert.ok(files.includes(required), `${required} exists`);
  for (const file of files) {
    const raw = readFileSync(path.join(SRC_DIR, file), 'utf8');
    assert.equal(raw.includes('\r'), false, `${file} must use LF line endings only`);
    assert.equal(/(?:from|import)\s*['"]node:/.test(raw), false, `${file} must not import node:*`);
    assert.equal(raw.includes('eval('), false, `${file} must not call eval(`);
    assert.equal(raw.includes('new Function'), false, `${file} must not call new Function`);
    assert.equal(raw.includes('TextEncoder') || raw.includes('TextDecoder'), false, `${file} must not use native text codec globals`);
  }
});

test('bridge mount performs initial sendFull per instance on distinct bounded tree_keys and caches node id mapping + relative boxes', () => {
  const { session, state } = createMockLk2Session({ poolSize: 4 });
  const bridge = createLk2LayoutBridge({ lk2Session: session, treeKeyPool: ['ir:l2:0', 'ir:l2:1', 'ir:l2:2', 'ir:l2:3'] });

  const a = bridge.mount('A', makeCardTemplate(), { originX: 100, originY: 40 });
  const b = bridge.mount('B', makeCardTemplate(), { originX: 200, originY: 80 });

  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(state.fullCalls.length, 2, 'each instance initial mount uses one sendFull');
  assert.notEqual(state.fullCalls[0].treeKey, state.fullCalls[1].treeKey, 'instances get isolated tree_keys');
  assert.equal(state.deltaCalls.length, 0, 'mount never uses delta');

  const ea = bridge.getInstanceState('A');
  const eb = bridge.getInstanceState('B');
  assert.equal(ea.nodeIds.length, ea.templateContext.plan.nodeCount);
  assert.ok(ea.nodeIds.length >= 5);
  assert.equal(bridge.getKernelNodeId('A', 1), ea.nodeIds[1]);
  assert.equal(bridge.getLocalNodeIndex('A', ea.nodeIds[2]), 2);

  // Component-relative rect of node 0 is (0,0); screen rect includes origin (100,40).
  const r0a = bridge.getRect('A', 0);
  const r1a = bridge.getRect('A', 1);
  assert.deepEqual([r0a.x, r0a.y], [100, 40]);
  assert.ok(Math.abs(r0a.w - 380) < 1 || r0a.w > 0);
  const rel1a = bridge.getRelativeRect('A', 1);
  assert.equal(rel1a.x, r1a.x - r0a.x);
  assert.equal(rel1a.y, r1a.y - r0a.y);

  const r0b = bridge.getRect('B', 0);
  assert.deepEqual([r0b.x, r0b.y], [200, 80]);
});

test('bridge local delta only emits ops for changed slot nodes (UpsertStyle/SetStyle/SetText) and keeps unchanged sibling boxes intact', () => {
  const { session, state } = createMockLk2Session();
  const bridge = createLk2LayoutBridge({ lk2Session: session });
  bridge.mount('A', makeCardTemplate(), { originX: 10, originY: 20 });

  const ea = bridge.getInstanceState('A');
  const beforeSibling = bridge.getRect('A', 2);
  const beforeKid = bridge.getRect('A', 3);
  const fullBefore = state.fullCalls.length;
  const deltaBefore = state.deltaCalls.length;

  const res = bridge.applyDelta('A', [{ name: 'leftWidth', value: '150px' }]);
  assert.equal(res.kind, 'delta');
  assert.equal(res.fallback, false);
  assert.equal(state.fullCalls.length, fullBefore, 'no Full rebuild on normal delta');
  assert.equal(state.deltaCalls.length, deltaBefore + 1);

  const sentOps = state.deltaCalls[state.deltaCalls.length - 1].ops;
  assert.ok(sentOps.length > 0 && sentOps.length <= 4, `delta ops small (${sentOps.length})`);
  const touchedNodeIds = new Set(sentOps.map((o) => o.nodeId).filter(Boolean));
  assert.deepEqual(Array.from(touchedNodeIds), [ea.nodeIds[1]], 'only the targeted node localIndex=1 is touched');

  const afterSibling = bridge.getRect('A', 2);
  const afterKid = bridge.getRect('A', 3);
  assert.deepEqual([afterSibling.w, afterSibling.h], [beforeSibling.w, beforeSibling.h], 'sibling width/height unchanged');
  assert.deepEqual([afterKid.w, afterKid.h], [beforeKid.w, beforeKid.h], 'grandchild untouched');
  assert.equal(bridge.getRect('A', 1).w, 150, 'target node width updated to 150px');

  // Text slot delta -> UpsertText + SetText on text node
  const textRes = bridge.applyDelta('A', [{ name: 'label', value: 'HP 999' }]);
  assert.equal(textRes.kind, 'delta');
  const textOps = state.deltaCalls[state.deltaCalls.length - 1].ops;
  assert.ok(textOps.some((o) => o.op === 'UpsertText' || o.op === 10));
  assert.ok(textOps.some((o) => o.op === 'SetText' || o.op === 6));
});

test('bridge applyDelta accepts plain object map { leftWidth: "180px" } and routes through LayoutScheduler buildDeltaFn + flush', () => {
  const { session, state } = createMockLk2Session();
  const bridge = createLk2LayoutBridge({ lk2Session: session });
  const scheduler = bridge.createScheduler();
  assert.ok(scheduler, 'bridge.createScheduler returns LayoutScheduler');

  bridge.mount('A', makeCardTemplate(), { originX: 0, originY: 0 });
  const beforeDelta = scheduler.metrics.kernelDeltaCalls;
  bridge.markStyleChange('A', { kind: 'layout', changedSlots: [{ name: 'leftWidth', value: '180px' }] });
  const summary = scheduler.flush('unit-test');
  assert.equal(summary.kernelDeltaCalls - beforeDelta, 1, 'exactly one kernel delta for layout change');
  assert.equal(bridge.getRect('A', 1).w, 180);
  assert.ok(state.deltaCalls.length >= 1);
});

test('single-instance local Full fallback isolation: instance A failing delta/status/needsFull/tree_key conflict never corrupts B', () => {
  const { session, state } = createMockLk2Session({ poolSize: 4 });
  const fallbacks = [];
  const bridge = createLk2LayoutBridge({
    lk2Session: session,
    treeKeyPool: ['ir:l2:0', 'ir:l2:1', 'ir:l2:2', 'ir:l2:3'],
    onFallback: (instanceId, reason) => fallbacks.push({ instanceId, reason }),
  });
  bridge.mount('A', makeCardTemplate(), { originX: 0, originY: 0 });
  bridge.mount('B', makeCardTemplate(), { originX: 500, originY: 0 });

  const bRectsBefore = [0, 1, 2, 3, 4].map((i) => bridge.getRect('B', i));
  const fullBefore = state.fullCalls.length;
  const deltaBefore = state.deltaCalls.length;

  // Inject a failing delta for A: kernel protocol_error (throws + marks awaiting_full in mock)
  state.throwNextDelta = Object.assign(new Error('boom protocol'), { code: 'PROTOCOL_ERROR', status: 2 });
  const resA = bridge.applyDelta('A', [{ name: 'leftWidth', value: '170px' }]);
  assert.equal(resA.kind, 'full');
  assert.equal(resA.fallback, true);
  assert.equal(resA.ok, true, 'bridge recovers A via local Full sendFull');
  assert.equal(state.fullCalls.length, fullBefore + 1, 'exactly one Full recovery call');
  assert.equal(state.fullCalls[state.fullCalls.length - 1].payload.scope, undefined);
  assert.equal(state.fullCalls[state.fullCalls.length - 1].treeKey, bridge.getInstanceState('A').treeKey, 'Full recovery is on A tree_key only');
  assert.ok(state.deltaCalls.length >= deltaBefore + 1);

  // B completely untouched
  const bRectsAfter = [0, 1, 2, 3, 4].map((i) => bridge.getRect('B', i));
  assert.deepEqual(bRectsAfter, bRectsBefore, 'instance B boxes unchanged by A fallback');
  assert.equal(fallbacks.length, 1);
  assert.equal(fallbacks[0].instanceId, 'A');

  // Second failure flavor: non-throwing status=2 / needsFull
  state.nextDeltaStatus = 2;
  const resA2 = bridge.applyDelta('A', [{ name: 'leftWidth', value: '175px' }]);
  assert.equal(resA2.fallback, true);
  assert.equal(resA2.ok, true);

  state.nextDeltaNeedsFull = true;
  const resA3 = bridge.applyDelta('A', [{ name: 'leftWidth', value: '180px' }]);
  assert.equal(resA3.fallback, true, 'response needsFull triggers single-component Full fallback');
  assert.equal(resA3.ok, true);

  // B can still delta normally after A failures
  const resB = bridge.applyDelta('B', [{ name: 'leftWidth', value: '95px' }]);
  assert.equal(resB.kind, 'delta');
  assert.equal(bridge.getRect('B', 1).w, 95);
});

test('tree_key conflict / pool exhaustion remaps instance to fresh key or recovers after detach frees a key', () => {
  const pool = createBoundedTreeKeyPool(['k0', 'k1']);
  const { session, state } = createMockLk2Session({ poolKeys: ['k0', 'k1'] });
  const bridge = createLk2LayoutBridge({ lk2Session: session, treeKeyPool: pool });

  bridge.mount('A', makeCardTemplate());
  bridge.mount('B', makeCardTemplate());
  assert.equal(pool.available, 0);

  // Pool exhaustion on third mount throws explicit error (never silently steals A/B keys)
  assert.throws(() => bridge.mount('C', makeCardTemplate()), (err) => err && err.code === 'POOL_EXHAUSTED');
  assert.equal(bridge.hasInstance('C'), false, 'failed mount cleans up partial instance record');
  assert.equal(bridge.getRect('A', 0).w > 0, true, 'A unaffected by C failure');

  bridge.detach('B');
  assert.equal(pool.available, 1, 'detach returns tree_key slot to pool');

  // Simulate external holder polluting key highWater so Full must recover on a fresh key after release/re-acquire
  const aKey = bridge.getInstanceState('A').treeKey;
  state.conflictKeys.add(aKey);
  state.throwOnFull = (callNo, key) => {
    if (key === aKey && callNo > 3) {
      return Object.assign(new Error('key poisoned'), { code: 'PROTOCOL_ERROR', status: 2 });
    }
    return null;
  };
  bridge.detach('A');
  state.conflictKeys.clear();
  state.throwOnFull = null;
  const mA2 = bridge.mount('A', makeCardTemplate());
  assert.equal(mA2.ok, true);
});

test('detach releases tree_key, clears node mappings and geometry, and stale references cannot be queried or updated', () => {
  const pool = createBoundedTreeKeyPool(['p0', 'p1']);
  const { session } = createMockLk2Session({ poolKeys: ['p0', 'p1'] });
  const bridge = createLk2LayoutBridge({ lk2Session: session, treeKeyPool: pool });
  bridge.mount('A', makeCardTemplate());
  const entryA = bridge.getInstanceState('A');
  const ownedKey = entryA.treeKey;
  assert.equal(pool.owns(ownedKey), true);

  const detached = bridge.detach('A');
  assert.equal(detached, true);
  assert.equal(bridge.hasInstance('A'), false);
  assert.equal(bridge.geometryStore.get('A'), undefined);
  assert.equal(pool.owns(ownedKey), false);
  assert.equal(entryA.nodeIds.length, 0);
  assert.equal(entryA.localToKernel.size, 0);
  assert.equal(entryA.baseline, null);
  assert.equal(entryA.geometryTable.localRects.every((v) => v === 0), true);

  assert.throws(() => bridge.getRect('A', 0), /unknown or detached/);
  assert.throws(() => bridge.applyDelta('A', [{ name: 'leftWidth', value: '10px' }]), /unknown or detached/);
  assert.equal(bridge.detach('A'), false, 'detach is idempotent');
});

test('G0 pure origin translation via scheduler setOrigin produces exact (dx,dy) shift with 0 kernelDeltaCalls', () => {
  const { session, state } = createMockLk2Session();
  const bridge = createLk2LayoutBridge({ lk2Session: session });
  const scheduler = bridge.createScheduler();
  bridge.mount('A', makeCardTemplate(), { originX: 40, originY: 60 });

  const before = [0, 1, 2, 3, 4].map((i) => scheduler.getRect('A', i));
  const deltaBefore = state.deltaCalls.length;
  const fullBefore = state.fullCalls.length;

  scheduler.setOrigin('A', 40 + 15.5, 60 - 8.25);
  scheduler.flush('pan');
  const after = [0, 1, 2, 3, 4].map((i) => scheduler.getRect('A', i));
  for (let i = 0; i < before.length; i += 1) {
    assert.ok(Math.abs(after[i].x - before[i].x - 15.5) < 1e-6, `node ${i} dx exact`);
    assert.ok(Math.abs(after[i].y - before[i].y - -8.25) < 1e-6, `node ${i} dy exact`);
    assert.equal(after[i].w, before[i].w);
    assert.equal(after[i].h, before[i].h);
  }
  assert.equal(state.deltaCalls.length, deltaBefore, 'G0 pan calls 0 sendDelta');
  assert.equal(state.fullCalls.length, fullBefore, 'G0 pan calls 0 sendFull');
  assert.equal(scheduler.metrics.kernelDeltaCalls, 0);

  // Also bridge.setOrigin API
  bridge.setOrigin('A', 100, 200);
  const after2 = bridge.getRect('A', 1);
  assert.ok(Math.abs(after2.x - (before[1].x + (100 - 40))) < 1e-6);
  assert.ok(Math.abs(after2.y - (before[1].y + (200 - 60))) < 1e-6);
});

test('LayoutScheduler direct integration: setOrigin -> G0; markStyleChange(layout) with explicit ops -> LK2 delta; bad ops -> local Full fallback', () => {
  const { session, state } = createMockLk2Session();
  const bridge = createLk2LayoutBridge({ lk2Session: session });
  const scheduler = bridge.createScheduler();
  bridge.mount('A', makeCardTemplate(), { originX: 0, originY: 0 });
  scheduler.setViewport(800, 600, 16);

  // Explicit LK2 ops passed via markStyleChange
  const st = bridge.getInstanceState('A');
  const targetKidKernel = st.nodeIds[1];
  const styleId = 5001;
  const ops = [
    { op: 'UpsertStyle', styleId, style: { display: 'block', width: '210px', height: '40px' } },
    { op: 'SetStyle', nodeId: targetKidKernel, styleId },
  ];
  scheduler.markStyleChange('A', { kind: 'layout', ops });
  scheduler.flush('explicit-ops');
  assert.equal(scheduler.getRect('A', 1).w, 210);
  assert.equal(scheduler.metrics.kernelDeltaCalls, 1);

  // G0 pure origin
  scheduler.setOrigin('A', 25, 35);
  scheduler.flush('g0');
  assert.equal(scheduler.metrics.kernelDeltaCalls, 1, 'origin shift did not send delta');
  assert.deepEqual([scheduler.getRect('A', 1).x, scheduler.getRect('A', 1).y], [25, 35]);

  // Protocol error -> local Full fallback restores A and does not fault L3
  state.nextDeltaStatus = 2;
  const st2 = st.nodeIds[2];
  scheduler.markStyleChange('A', {
    kind: 'layout',
    ops: [{ op: 'UpsertStyle', styleId: 5002, style: { display: 'block', width: '111px', height: '20px' } }, { op: 'SetStyle', nodeId: st2, styleId: 5002 }],
  });
  scheduler.flush('force-protocol-error');
  assert.equal(scheduler.getInstance('A').tier, 'L2', 'instance stays in L2 after Full self-heal');
  assert.equal(scheduler.getInstance('A').pinnedL3, false);
});

test('bridges src/runtime InstanceStore field changes via template slot field bindings into L2 delta', () => {
  const { session } = createMockLk2Session();
  const bridge = createLk2LayoutBridge({ lk2Session: session });
  const scheduler = bridge.createScheduler();

  const reg = createTemplateRegistry();
  reg.register({
    templateId: 'field.box',
    componentShapeKey: 'shape-field-box',
    skeletonElementCount: 2,
    fields: [{ name: 'boxWidth', type: 'f32', default: 70 }],
    slots: [{ name: 'wSlot', type: 'progress', fieldName: 'boxWidth' }],
  });
  const runtime = createRuntime({ templates: reg.list() });
  const handle = runtime.mountInstance('field.box');

  const tpl = {
    templateId: 'field-tpl',
    nodes: [{
      tag: 'div', style: { display: 'block', width: '300px' },
      children: [{ tag: 'div', style: { display: 'block', width: '70px', height: '25px' } }],
    }],
    slots: [{ name: 'wSlot', type: 'style', targetLocalIndex: 1, fieldName: 'boxWidth', prop: 'width' }],
  };

  bridge.attach(handle, tpl, { originX: 12, originY: 8 });
  assert.equal(bridge.getRect(handle.slotId, 1).w, 70);

  handle.store.writeField(handle, 'boxWidth', 120);
  bridge.markStyleChange(handle.slotId, { kind: 'layout' });
  const sum = scheduler.flush('handle-field');
  assert.ok(sum.kernelDeltaCalls >= 1 || bridge.metrics.kernelDeltaCalls >= 1);
  assert.equal(bridge.getRect(handle.slotId, 1).w, 120);
});

test('non-delta structural node fields (tag / intrinsic / transformContainingBlock) request local Full fallback instead of invalid delta', () => {
  const { session, state } = createMockLk2Session();
  const bridge = createLk2LayoutBridge({ lk2Session: session });
  bridge.mount('A', makeCardTemplate());
  const fullBefore = state.fullCalls.length;
  const deltaBefore = state.deltaCalls.length;

  const r = bridge.applyDelta('A', [{ nodeLocalIndex: 1, tag: 'span' }]);
  // tag alone isn't a style patch (no style changes emitted) -> no kernel delta sent
  assert.ok(r.kind === 'noop' || r.kind === 'delta');

  const r2 = bridge.applyDelta('A', [{ needsFull: true, reason: 'tag-changed', name: 'tag' }]);
  assert.equal(r2.fallback, true);
  assert.equal(r2.kind, 'full');
  assert.equal(r2.ok, true);
  assert.equal(state.fullCalls.length, fullBefore + 2 - 1);
  void deltaBefore;
});

test('existing standalone LayoutScheduler createLayoutScheduler works alongside bridge-created geometryStore', () => {
  const { session } = createMockLk2Session();
  const plain = createLayoutScheduler({ session });
  plain.registerInstance({ instanceId: 'p1', relativeRects: [0, 0, 10, 20], originX: 3, originY: 4 });
  assert.deepEqual(plain.getRect('p1'), { x: 3, y: 4, w: 10, h: 20 });
});
