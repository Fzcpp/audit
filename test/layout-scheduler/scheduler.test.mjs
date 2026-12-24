import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  LayoutScheduler,
  createLayoutScheduler,
  canUseG0,
  compareRects,
  DIRTY_CLEAN,
  DIRTY_FIELD,
  DIRTY_GEOM,
  DIRTY_LAYOUT,
} from '../../src/layout-scheduler/scheduler.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const srcDir = resolve(here, '..', '..', 'src', 'layout-scheduler');

function createMockSession(options = {}) {
  const calls = { full: [], delta: [] };
  const handlers = {
    full: options.fullHandler || null,
    delta: options.deltaHandler || null,
  };
  let kernelSteps = options.initialKernelSteps || 0;
  const session = {
    calls,
    handlers,
    get kernelStepCount() {
      return kernelSteps;
    },
    get sendFullCount() {
      return calls.full.length;
    },
    get sendDeltaCount() {
      return calls.delta.length;
    },
    setKernelSteps(next) {
      kernelSteps = next;
    },
    sendFull(descriptor) {
      const index = calls.full.length;
      calls.full.push(descriptor);
      kernelSteps += 1;
      if (handlers.full) return handlers.full(descriptor, index, session);
      return { status: 0, boxesSoA: null };
    },
    sendDelta(ops) {
      const index = calls.delta.length;
      calls.delta.push(ops);
      kernelSteps += 1;
      if (handlers.delta) return handlers.delta(ops, index, session);
      return { status: 0, boxesSoA: null };
    },
  };
  return session;
}

function baseRects() {
  return Float32Array.of(0, 0, 100, 40, 10, 50, 60, 20);
}

function makeScheduler(session = createMockSession(), extra = {}) {
  return new LayoutScheduler({ session, ...extra });
}

function registerBase(scheduler, id = 'inst-1', overrides = {}) {
  return scheduler.registerInstance(Object.assign({
    instanceId: id,
    templateId: 'card-v1',
    relativeRects: baseRects(),
    originX: 10,
    originY: 20,
    width: 100,
    height: 80,
    cbW: 300,
    cbH: 600,
    textAdvancesKey: 'adv-0',
    metricsRev: 1,
    rootPx: 16,
    nodeIds: [101, 102],
  }, overrides));
}

function shiftBy(ox, oy, wDelta = 0, hDelta = 0) {
  return Float32Array.of(ox, oy, 100 + wDelta, 40 + hDelta, 10 + ox, 50 + oy, 60 + wDelta, 20 + hDelta);
}

test('① 纯平移 setOrigin 后 flush 0 次 session 调用且 absoluteRect 精确偏移', () => {
  const session = createMockSession();
  const scheduler = makeScheduler(session);
  registerBase(scheduler);

  assert.deepEqual(scheduler.getRect('inst-1', 0), { x: 10, y: 20, w: 100, h: 40 });
  assert.deepEqual(scheduler.getRect('inst-1', 1), { x: 20, y: 70, w: 60, h: 20 });
  assert.equal(scheduler.metrics.syncFlushCount, 0);

  assert.equal(scheduler.setOrigin('inst-1', 35.5, -12.25), true);
  assert.equal(scheduler.setOrigin('inst-1', 35.5, -12.25), false);

  const r = scheduler.flush('test-origin');
  assert.equal(session.sendFullCount, 0);
  assert.equal(session.sendDeltaCount, 0);
  assert.equal(session.kernelStepCount, 0);
  assert.equal(r.kernelCalls, 0);
  assert.equal(r.processed, 1);
  assert.equal(scheduler.metrics.originOnlyFlushes, 1);
  assert.equal(scheduler.getInstance('inst-1').dirtyLevel, DIRTY_CLEAN);

  const rect0 = scheduler.getRect('inst-1', 0);
  assert.deepEqual(rect0, { x: 35.5, y: -12.25, w: 100, h: 40 });
  assert.equal(rect0.left, 35.5);
  assert.equal(rect0.top, -12.25);
  assert.equal(rect0.width, 100);
  assert.equal(rect0.height, 40);
  assert.equal(rect0.right, 135.5);
  assert.equal(rect0.bottom, 27.75);
  assert.deepEqual(scheduler.clientRect('inst-1'), { x: 35.5, y: -12.25, w: 100, h: 40 });
  assert.equal(scheduler.metrics.syncFlushCount, 0, 'origin 已提交，读几何不得再同步 flush');

  scheduler.setOrigin('inst-1', 0, 0);
  assert.deepEqual(scheduler.getRect('inst-1', 1), { x: 10, y: 50, w: 60, h: 20 });
  assert.equal(session.kernelStepCount, 0);
});

test('①b 祖先 origin 平移带动子孙绝对盒同步偏移且 0 内核调用，子实例未提交祖先 origin 时几何读触发同步 flush', () => {
  const session = createMockSession();
  const scheduler = makeScheduler(session);
  registerBase(scheduler, 'parent', { originX: 10, originY: 20, relativeRects: [0, 0, 200, 200] });
  registerBase(scheduler, 'child', { parentInstanceId: 'parent', originX: 5, originY: 6, relativeRects: [2, 3, 50, 30] });

  assert.deepEqual(scheduler.getRect('child'), { x: 17, y: 29, w: 50, h: 30 });

  scheduler.setOrigin('parent', 110, 120);
  assert.deepEqual(scheduler.getRect('child'), { x: 117, y: 129, w: 50, h: 30 }, '子实例读时因祖先 origin 未提交而同步提交平移');
  assert.equal(scheduler.metrics.syncFlushCount, 1);
  assert.equal(scheduler.metrics.syncFlushReasonCounts['uncommitted-ancestor-origin'], 1);
  assert.equal(session.kernelStepCount, 0);
  assert.equal(scheduler.getInstance('child').dirtyLevel, DIRTY_CLEAN);
});

test('② opacity/color/zIndex/visibility/transform 等 FIELD 与 GEOM 变更 flush 0 次 session 调用', () => {
  const session = createMockSession();
  const scheduler = makeScheduler(session);
  registerBase(scheduler);

  scheduler.markStyleChange('inst-1', { kind: 'field', ops: [{ prop: 'opacity', value: '0.5' }] });
  assert.equal(scheduler.getInstance('inst-1').dirtyLevel, DIRTY_FIELD);
  scheduler.markStyleChange('inst-1', { kind: 'field' });
  scheduler.markStyleChange('inst-1', { kind: 'layout', ops: [{ prop: 'color', value: 'red' }, { prop: 'zIndex', value: 3 }] });
  assert.equal(scheduler.getInstance('inst-1').dirtyLevel, DIRTY_FIELD, 'paint-only props 自动归 FIELD，不升级 LAYOUT');

  const beforeFlush = scheduler.flush('test-field');
  assert.equal(session.sendFullCount, 0);
  assert.equal(session.sendDeltaCount, 0);
  assert.equal(session.kernelStepCount, 0);
  assert.equal(beforeFlush.kernelCalls, 0);
  assert.ok(scheduler.metrics.fieldOnlySkips >= 1);

  assert.deepEqual(scheduler.getRect('inst-1'), { x: 10, y: 20, w: 100, h: 40 });
  assert.equal(scheduler.metrics.syncFlushCount, 0, '仅 FIELD 脏不触发 layout flush');

  const fieldSkipsBefore = scheduler.metrics.fieldOnlySkips;
  scheduler.markStyleChange('inst-1', { kind: 'field' });
  scheduler.flush();
  assert.equal(scheduler.metrics.fieldOnlySkips, fieldSkipsBefore + 1);

  scheduler.markStyleChange('inst-1', { kind: 'geom', ops: [{ prop: 'transform' }] });
  assert.equal(scheduler.getInstance('inst-1').dirtyLevel, DIRTY_GEOM);
  scheduler.markStyleChange('inst-1', { kind: 'field' });
  assert.equal(scheduler.getInstance('inst-1').dirtyLevel, DIRTY_GEOM, 'FIELD 不得降级已有 GEOM');
  scheduler.flush();
  assert.equal(session.kernelStepCount, 0, 'GEOM 纯绘制几何也不进内核');
});

test('③ cbW/cbH、textAdvancesKey、metricsRev、rootPx、viewport 变化各自触发一次局部 sendDelta 而非全树 Full', async (t) => {
  const dimensions = [
    { name: 'cbW', apply: (s, id) => s.markStyleChange(id, { kind: 'layout', cbW: 240, ops: [{ op: 0x08, kind: 0, nodeId: 101 }] }) },
    { name: 'cbH', apply: (s, id) => s.markStyleChange(id, { kind: 'layout', cbH: 500, ops: [{ op: 0x08, kind: 0, nodeId: 101 }] }) },
    { name: 'textAdvancesKey', apply: (s, id) => s.markStyleChange(id, { kind: 'layout', textAdvancesKey: 'adv-1', ops: [{ op: 0x06, nodeId: 102, textRef: 9 }] }) },
    { name: 'metricsRev', apply: (s, id) => s.markStyleChange(id, { kind: 'layout', metricsRev: 2, ops: [{ op: 0x0a, textId: 9, bundle: { text: '12', metricsRev: 2 } }, { op: 0x06, nodeId: 102, textRef: 9 }] }) },
    { name: 'rootPx', apply: (s, id) => s.markStyleChange(id, { kind: 'layout', rootPx: 20, ops: [{ op: 0x09, styleId: 20, style: { width: '4rem' } }, { op: 0x05, nodeId: 101, styleId: 20 }] }) },
    { name: 'viewport', apply: (s, id) => s.setViewport(390, 844, 16) },
  ];

  for (const dim of dimensions) {
    await t.test(`${dim.name} 失效走局部 sendDelta 而不发 sendFull，且第二实例不受牵连`, () => {
      const session = createMockSession({
        deltaHandler: (ops) => ({ status: 0, boxesSoA: shiftBy(3, 4, 8, 0) }),
      });
      const scheduler = makeScheduler(session);
      registerBase(scheduler, 'target', { dependsOnViewport: dim.name === 'viewport' || dim.name === 'rootPx' });
      registerBase(scheduler, 'bystander', {
        originX: 50,
        originY: 60,
        dependsOnViewport: false,
        dependsOnRootPx: false,
        viewportDependencies: new Set(['none']),
      });

      const baselineBefore = scheduler.getRect('target', 0);
      dim.apply(scheduler, 'target');

      const flushRes = scheduler.flush('dim-test');
      assert.equal(session.sendDeltaCount, 1, `${dim.name} 应触发恰好 1 次 sendDelta`);
      assert.equal(session.sendFullCount, 0, `${dim.name} 不应触发 sendFull`);
      assert.equal(scheduler.metrics.deltaBatches, 1);
      assert.equal(scheduler.metrics.fullFallbacks, 0);
      assert.equal(scheduler.metrics.g0Hits, 0, '通用 kind:layout 未声明纯平移，不命中 G0，直接走 L2');
      assert.equal(scheduler.getInstance('target').dirtyLevel, DIRTY_CLEAN);

      const after = scheduler.getRect('target', 0);
      assert.equal(after.x, 13, 'sendDelta 返回的新相对盒已写回（originX=10 + relX=3）');
      assert.equal(after.y, 24);
      assert.equal(after.w, 108);
      assert.deepEqual(baselineBefore, { x: 10, y: 20, w: 100, h: 40 });
      assert.deepEqual(scheduler.getRect('bystander'), { x: 50, y: 60, w: 100, h: 40 });
      assert.equal(scheduler.getInstance('bystander').dirtyLevel, DIRTY_CLEAN);
      void flushRes;
    });
  }

  await t.test('setViewport 默认按依赖失效局部实例并推进代次，重复同值 setViewport 不重复失效', () => {
    const session = createMockSession({
      deltaHandler: () => ({ status: 0, boxesSoA: shiftBy(1, 2) }),
    });
    const scheduler = makeScheduler(session);
    registerBase(scheduler, 'vp-child', { originX: 7, originY: 9 });
    const first = scheduler.setViewport(390, 844, 16);
    assert.equal(first.changed, true);
    assert.equal(first.generation, 1);
    assert.ok(first.invalidated >= 1);

    const second = scheduler.setViewport(390, 844, 16);
    assert.equal(second.changed, false);

    const res = scheduler.flush('after-resize');
    assert.equal(session.sendDeltaCount, 1);
    assert.equal(session.sendFullCount, 0);
    assert.equal(res.kernelCalls, 1);
    assert.deepEqual(scheduler.getRect('vp-child'), { x: 8, y: 11, w: 100, h: 40 });
  });
});

test('③b G0 命中路径：仅标记 layout 但 cbW/cbH/advances/metricsRev/rootPx/viewport 全同且组件几何未变 → 复用相对盒平移', () => {
  const session = createMockSession();
  const scheduler = makeScheduler(session);
  registerBase(scheduler);

  scheduler.markStyleChange('inst-1', { kind: 'layout', geometryUnchanged: true });
  scheduler.flush('g0-check');
  assert.equal(session.sendDeltaCount, 0);
  assert.equal(session.sendFullCount, 0);
  assert.equal(scheduler.metrics.g0Hits, 1);
  assert.equal(scheduler.metrics.instancesFlushed, 1);
  assert.equal(scheduler.getInstance('inst-1').dirtyLevel, DIRTY_CLEAN);
});

test('③c buildDeltaFn 返回值契约：undefined=沿用已有 ops，null=确认无需内核变更 0 kernel，数组/{ops}=采用该 ops', () => {
  const session = createMockSession({
    deltaHandler: () => ({ status: 0, boxesSoA: shiftBy(5, 0) }),
  });
  const buildCalls = [];
  const scheduler = makeScheduler(session, {
    buildDeltaFn: (record, ctx) => {
      buildCalls.push({ ops: ctx.ops, key: record.textAdvancesKey });
      if (record.textAdvancesKey === 'null-key') return null;
      if (record.textAdvancesKey === 'undef-key') return undefined;
      return ctx.ops;
    },
  });
  registerBase(scheduler);

  scheduler.markStyleChange('inst-1', { kind: 'layout', textAdvancesKey: 'k1', ops: [{ op: 0x08, kind: 0, nodeId: 101 }] });
  scheduler.flush();
  assert.equal(buildCalls.length, 1);
  assert.equal(session.sendDeltaCount, 1);
  assert.equal(scheduler.getInstance('inst-1').dirtyLevel, DIRTY_CLEAN);

  scheduler.markStyleChange('inst-1', { kind: 'layout', textAdvancesKey: 'null-key', ops: [{ op: 0x08, kind: 0, nodeId: 101 }] });
  scheduler.flush();
  assert.equal(session.sendDeltaCount, 1, 'buildDeltaFn 返回 null → 确认无需内核变更，0 次 sendDelta 完成本次 layout');
  assert.equal(scheduler.metrics.buildDeltaSkippedKernel, 1);
  assert.equal(scheduler.getInstance('inst-1').dirtyLevel, DIRTY_CLEAN);
  assert.equal(scheduler.getInstance('inst-1').committedTextAdvancesKey, 'null-key');

  scheduler.markStyleChange('inst-1', { kind: 'layout', textAdvancesKey: 'undef-key', ops: [{ op: 0x08, kind: 0, nodeId: 101 }] });
  scheduler.flush();
  assert.equal(session.sendDeltaCount, 2, 'buildDeltaFn 返回 undefined → 未接管，沿用已有 ops 发 Delta');

  scheduler.markStyleChange('inst-1', { kind: 'layout', textAdvancesKey: 'obj-ops' });
  scheduler.buildDeltaFn = () => ({ ops: [{ op: 0x06, nodeId: 102, textRef: 5 }] });
  scheduler.flush();
  assert.equal(session.sendDeltaCount, 3, 'buildDeltaFn 返回 {ops} → 采用该 ops 发 Delta');
  assert.deepEqual(session.calls.delta[2], [{ op: 0x06, nodeId: 102, textRef: 5 }]);
});

test('③d 默认发送的 Delta ops 与 M22 LK2 Delta 线格式对象兼容（op/nodeId/kind/viewport）', () => {
  const session = createMockSession({
    deltaHandler: () => ({ status: 0, boxesSoA: baseRects() }),
  });
  const scheduler = makeScheduler(session);
  registerBase(scheduler, 'lk2-compatible', { nodeIds: [101, 102] });
  scheduler.setViewport(390, 844, 16);
  scheduler.flush();
  assert.equal(session.sendDeltaCount, 1);
  const sent = session.calls.delta[0];
  assert.ok(Array.isArray(sent));
  assert.equal(sent[0].op, 0x01);
  assert.deepEqual(sent[0].viewport, { width: 390, height: 844, dpr: 1 });
  assert.equal(sent[1].op, 0x08);
  assert.equal(sent[1].nodeId, 101);
});

test('④ sendDelta status=1/2/needsFull 时自动只对该组件做局部 sendFull', async (t) => {
  for (const scenario of [
    { label: 'status=1 resync', resp: { status: 1 } },
    { label: 'status=2 protocol_error', resp: { status: 2 } },
    { label: 'status=0 + needsFull=true', resp: { status: 0, needsFull: true } },
  ]) {
    await t.test(scenario.label, () => {
      const session = createMockSession({
        deltaHandler: () => scenario.resp,
        fullHandler: (desc) => {
          assert.equal(desc.instanceId, 'target');
          assert.equal(desc.scope, 'component');
          return { status: 0, boxesSoA: shiftBy(2, 3, 20, 5), relative: true };
        },
      });
      const scheduler = makeScheduler(session);
      registerBase(scheduler, 'target');
      registerBase(scheduler, 'sibling', { originX: 100, originY: 0, treeDescriptor: { nodes: ['sibling-only'] } });

      scheduler.markStyleChange('target', { kind: 'layout', ops: [{ op: 0x05, nodeId: 101, styleId: 7 }] });
      scheduler.flush('needs-fallback-test');

      assert.equal(session.sendDeltaCount, 1, '只发了 1 次局部 Delta');
      assert.equal(session.sendFullCount, 1, '失败后恰好触发 1 次局部 Full');
      assert.equal(scheduler.metrics.fullFallbacks, 1);
      assert.equal(scheduler.metrics.fullCalls, 1);
      assert.equal(scheduler.metrics.kernelDeltaCalls, 1);
      assert.equal(scheduler.metrics.kernelFullCalls, 1);
      assert.equal(scheduler.metrics.kernelSteps, 2);
      assert.equal(session.kernelStepCount, 2);

      assert.equal(session.calls.full[0].instanceId, 'target', 'Full 只针对该组件');
      assert.notEqual(session.calls.full[0].instanceId, 'sibling');
      assert.equal(scheduler.getInstance('sibling').dirtyLevel, DIRTY_CLEAN);
      assert.deepEqual(scheduler.getRect('target'), { x: 12, y: 23, w: 120, h: 45 });
    });
  }

  await t.test('supportsLocalLayout=false 的实例直接走局部 Full 并计 fullFallbacks=0（非 Delta 失败回退）', () => {
    const session = createMockSession({
      fullHandler: () => ({ status: 0, boxesSoA: shiftBy(1, 1) }),
    });
    const scheduler = makeScheduler(session);
    registerBase(scheduler, 'no-l2', { supportsLocalLayout: false });
    scheduler.markStyleChange('no-l2', { kind: 'layout', ops: [{ op: 0x05, nodeId: 101, styleId: 8 }] });
    scheduler.flush();
    assert.equal(session.sendDeltaCount, 0);
    assert.equal(session.sendFullCount, 1);
    assert.equal(scheduler.metrics.fullFallbacks, 0);
    assert.equal(scheduler.metrics.fullCalls, 1);
  });

  await t.test('隔离 Full 也失败（status!=0）时不假装成功、计入熔断并可触发 L3 钉住', () => {
    let now = 1000;
    const session = createMockSession({
      deltaHandler: () => ({ status: 1 }),
      fullHandler: () => ({ status: 2 }),
    });
    const scheduler = makeScheduler(session, { clock: () => now });
    registerBase(scheduler, 'fragile');

    for (let i = 0; i < 5; i += 1) {
      now += 100;
      scheduler.markStyleChange('fragile', { kind: 'layout', textAdvancesKey: `adv-f${i}`, ops: [{ op: 0x08, kind: 0, nodeId: 101 }] });
      scheduler.flush();
      assert.equal(session.sendFullCount, i + 1, '每次 flush 只尝试一次局部 Full，绝不在同一次 flush 内连发自愈 Full 风暴');
      assert.equal(scheduler.getInstance('fragile').pinnedL3, false, `第 ${i + 1} 次回退不应熔断`);
    }
    now += 100;
    scheduler.markStyleChange('fragile', { kind: 'layout', textAdvancesKey: 'adv-f6', ops: [{ op: 0x08, kind: 0, nodeId: 101 }] });
    scheduler.flush();
    assert.equal(scheduler.getInstance('fragile').pinnedL3, true, '1s 内第 6 次 L3 回退触发熔断');
    assert.equal(scheduler.metrics.circuitOpened, 1);
    assert.equal(scheduler.metrics.fullFailures, 6);
  });
});

test('⑤ getRect 在脏实例上先触发同步 flush 后返回值正确、在干净实例上 0 flush', () => {
  const session = createMockSession({
    deltaHandler: () => ({ status: 0, boxesSoA: shiftBy(20, -10, 15, 5) }),
  });
  const scheduler = makeScheduler(session);
  registerBase(scheduler, 'clean-a');
  registerBase(scheduler, 'dirty-b', { originX: 200, originY: 50, nodeIds: [201, 202] });

  assert.deepEqual(scheduler.getRect('clean-a'), { x: 10, y: 20, w: 100, h: 40 });
  assert.deepEqual(scheduler.clientRect('clean-a'), { x: 10, y: 20, w: 100, h: 40 });
  assert.equal(scheduler.metrics.syncFlushCount, 0, '干净实例 getRect/clientRect 不触发 flush');
  assert.equal(session.sendDeltaCount, 0);

  scheduler.markStyleChange('dirty-b', { kind: 'layout', textAdvancesKey: 'adv-new', ops: [{ op: 0x05, nodeId: 201, styleId: 5 }] });
  assert.equal(scheduler.getInstance('dirty-b').dirtyLevel, DIRTY_LAYOUT);

  const r1 = scheduler.getRect('dirty-b', 0);
  assert.equal(session.sendDeltaCount, 1, '读脏实例前必须同步完成局部 sendDelta');
  assert.equal(scheduler.metrics.syncFlushCount, 1);
  assert.equal(scheduler.metrics.syncFlushReason, 1);
  assert.equal(scheduler.metrics.syncFlushReasonCounts['geometry-read'], 1);
  assert.equal(scheduler.metrics.lastSyncFlushReason, 'geometry-read');
  assert.equal(scheduler.metrics.lastSyncFlushApi, 'getRect');
  assert.equal(r1.x, 220, 'originX=200 + 新相对盒 x=20');
  assert.equal(r1.y, 40, 'originY=50 + 新相对盒 y=-10');
  assert.equal(r1.w, 115);

  assert.deepEqual(scheduler.getRect('dirty-b', 1), { x: 230, y: 90, w: 75, h: 25 });
  assert.deepEqual(scheduler.clientRect('dirty-b'), { x: 220, y: 40, w: 115, h: 45 });
  assert.equal(scheduler.metrics.syncFlushCount, 1, '实例已干净，后续读不再 flush');
  assert.equal(session.sendDeltaCount, 1);

  scheduler.markStyleChange('dirty-b', { kind: 'field' });
  assert.deepEqual(scheduler.clientRect('dirty-b'), { x: 220, y: 40, w: 115, h: 45 });
  assert.equal(scheduler.metrics.syncFlushCount, 1, '仅 FIELD 脏时 clientRect 不强制 layout flush');
});

test('⑥ 同帧 10 次写合并成 1 次 sendDelta；写→读 getRect→写→flush 不被批处理吞掉', () => {
  const session = createMockSession({
    deltaHandler: (ops, index) => ({ status: 0, boxesSoA: shiftBy(10 + index * 10, 5) }),
  });
  const scheduler = makeScheduler(session);
  registerBase(scheduler);

  const token = scheduler.beginBatch();
  assert.ok(token && typeof token.end === 'function');
  for (let i = 0; i < 10; i += 1) {
    scheduler.markStyleChange('inst-1', { kind: 'layout', ops: [{ op: 0x05, nodeId: 101, styleId: 100 + i }] });
  }
  assert.equal(session.sendDeltaCount, 0, '批处理窗口内 10 次写尚未发内核');
  token.end();
  assert.equal(session.sendDeltaCount, 1, '批处理结束合并为 1 次 sendDelta');
  assert.equal(scheduler.metrics.deltaBatches, 1);

  scheduler.batch(() => {
    for (let i = 0; i < 10; i += 1) scheduler.markLayout('inst-1', [{ op: 0x05, nodeId: 101, styleId: 200 + i }]);
  });
  assert.equal(session.sendDeltaCount, 2, 'batch(fn) 结束也只提交一次 Delta');
  assert.equal(session.calls.delta[1].length, 10, '本批 10 个 op 合并进同一批 Delta 一次送入');
  assert.equal(scheduler.getInstance('inst-1').pendingDeltaOps.length, 0, '提交后 pendingDeltaOps 清空');

  const s2Session = createMockSession({
    deltaHandler: (ops, index) => {
      const last = Array.isArray(ops) && ops.length ? ops[ops.length - 1] : { styleId: 0 };
      return { status: 0, boxesSoA: shiftBy(last.styleId || 0, 0) };
    },
  });
  const s2 = makeScheduler(s2Session);
  registerBase(s2, 'rw');

  s2.beginBatch();
  s2.markStyleChange('rw', { kind: 'layout', ops: [{ op: 0x05, nodeId: 101, styleId: 11 }] });
  assert.equal(s2Session.sendDeltaCount, 0, '批内未读前合并');

  const midRead = s2.getRect('rw');
  assert.equal(s2Session.sendDeltaCount, 1, 'getRect 不能被 beginBatch 吞掉：必须在读时立即 flush');
  assert.equal(s2.metrics.syncFlushCount, 1);
  assert.equal(midRead.x, 21);

  s2.markStyleChange('rw', { kind: 'layout', ops: [{ op: 0x05, nodeId: 101, styleId: 22 }] });
  assert.equal(s2Session.sendDeltaCount, 1);
  s2.endBatch({ flush: false });
  assert.equal(s2Session.sendDeltaCount, 1);

  s2.flush('after-second-write');
  assert.equal(s2Session.sendDeltaCount, 2, '第二次写后 flush 再发一次 Delta');

  s2.beginBatch();
  s2.markStyleChange('rw', { kind: 'layout', ops: [{ op: 0x05, nodeId: 101, styleId: 33 }] });
  const secondRead = s2.getRect('rw');
  assert.equal(s2Session.sendDeltaCount, 3, '第二次写后再读又同步 flush 一次');
  assert.equal(s2.metrics.syncFlushCount, 2);
  assert.equal(secondRead.x, 43);
  s2.endBatch({ flush: false });
  s2.flush();
  assert.equal(s2Session.sendDeltaCount, 3, '第二次读已提交，后续 flush 幂等 0 调用');

  assert.throws(() => {
    s2.beginBatch();
    try {
      throw new Error('boom');
    } finally {
      s2.endBatch({ flush: false });
    }
  }, /boom/);
});

test('⑦ 多次脏标去重、队列稳定排序（深度优先再插入序）与 flush 幂等', () => {
  const processedOrder = [];
  const session = createMockSession({
    deltaHandler: (ops) => {
      processedOrder.push(ops[0].tag);
      return { status: 0, boxesSoA: baseRects() };
    },
  });
  const scheduler = makeScheduler(session);

  registerBase(scheduler, 'root');
  registerBase(scheduler, 'grandchild');
  registerBase(scheduler, 'child');
  scheduler.setParent('grandchild', 'child');
  scheduler.setParent('child', 'root');

  registerBase(scheduler, 'c2');

  for (let i = 0; i < 5; i += 1) scheduler.markLayout('c2', [{ tag: 'c2', n: i }]);
  scheduler.markLayout('root', [{ tag: 'root', n: 0 }]);
  scheduler.markLayout('grandchild', [{ tag: 'gc', n: 0 }]);
  scheduler.markLayout('child', [{ tag: 'child', n: 0 }]);
  scheduler.markLayout('c2', [{ tag: 'c2-extra', n: 6 }]);

  assert.equal(scheduler.layoutQueue.size, 4, '重复脏标只占一个队列槽');
  assert.equal(scheduler.metrics.dedupedMarks, 5);

  scheduler.flush('order');
  assert.deepEqual(processedOrder, ['root', 'c2', 'child', 'gc'],
    '按深度升序（root=0, c2=0, child=1, gc=2），同深度按首次注册插入序（root 先于 c2），每个实例恰好一次');
  assert.equal(session.sendDeltaCount, 4);
  assert.equal(session.sendFullCount, 0);

  const beforeMetrics = scheduler.getMetricsSnapshot();
  scheduler.flush('idempotent-1');
  scheduler.flush('idempotent-2');
  const afterMetrics = scheduler.getMetricsSnapshot();
  assert.equal(session.sendDeltaCount, 4);
  assert.equal(session.sendFullCount, 0);
  assert.equal(afterMetrics.kernelSteps, beforeMetrics.kernelSteps);
  assert.equal(afterMetrics.kernelDeltaCalls, beforeMetrics.kernelDeltaCalls);
  assert.equal(afterMetrics.deltaBatches, beforeMetrics.deltaBatches);
  assert.equal(afterMetrics.fullFallbacks, beforeMetrics.fullFallbacks);
  assert.equal(afterMetrics.syncFlushCount, beforeMetrics.syncFlushCount);
  assert.equal(afterMetrics.instancesFlushed, beforeMetrics.instancesFlushed);
});

test('⑦b 循环上限：flush 期间持续标脏达到上限后停止且保留剩余队列，不抛未捕获栈溢出也不丢工作', () => {
  const session = createMockSession({
    deltaHandler: () => ({ status: 0, boxesSoA: baseRects() }),
  });
  const scheduler = makeScheduler(session, { maxFlushIterations: 3 });
  registerBase(scheduler, 'looper');

  const origSendDelta = session.sendDelta.bind(session);
  session.sendDelta = (ops) => {
    const res = origSendDelta(ops);
    scheduler.markStyleChange('looper', { kind: 'layout', ops: [{ op: 0x08, kind: 0 }] });
    return res;
  };

  scheduler.markLayout('looper', [{ op: 0x08, kind: 0 }]);
  const res = scheduler.flush('loop-limit-test');
  assert.equal(res.loopLimitReached, true);
  assert.equal(session.sendDeltaCount, 3, '最多执行 maxFlushIterations 轮');
  assert.equal(res.iterations, 3);
  assert.equal(scheduler.metrics.flushLoopLimitHits, 1);
  assert.equal(scheduler.layoutQueue.size, 1, '未处理完的脏项保留在队列供下一轮 flush');
  assert.equal(scheduler.getInstance('looper').dirtyLevel, DIRTY_LAYOUT);
});

test('⑦c flush 重入保护：回调内再次调用 flush 不递归执行、记录 reentrantFlushSkips', () => {
  let nested = null;
  const session = createMockSession();
  const scheduler = makeScheduler(session, {
    onBoxesCommitted: () => {
      nested = scheduler.flush('reentrant-call');
    },
  });
  registerBase(scheduler, 'reentrant');
  scheduler.setOrigin('reentrant', 50, 60);
  const outer = scheduler.flush('outer');
  assert.equal(outer.reentrant, false);
  assert.equal(nested.reentrant, true);
  assert.equal(scheduler.metrics.reentrantFlushSkips, 1);
});

test('⑧ 统计字段自洽：deltaBatches/fullFallbacks/kernelSteps/fieldOnlySkips/syncFlushCount 与实际调用严格一致', () => {
  const session = createMockSession({
    deltaHandler: (ops, index) => (index === 1 ? { status: 1 } : { status: 0, boxesSoA: baseRects() }),
    fullHandler: () => ({ status: 0, boxesSoA: baseRects() }),
  });
  const scheduler = makeScheduler(session);

  registerBase(scheduler, 'a');
  registerBase(scheduler, 'b', { originX: 300 });
  registerBase(scheduler, 'c', { originX: 500 });
  registerBase(scheduler, 'd', { originX: 700 });

  scheduler.markStyleChange('a', { kind: 'field' });
  scheduler.flush('mixed-1');

  assert.equal(session.sendDeltaCount, 0);
  assert.equal(session.sendFullCount, 0);
  assert.equal(scheduler.metrics.fieldOnlySkips, 1);
  assert.equal(scheduler.metrics.kernelSteps, 0);

  scheduler.markStyleChange('b', { kind: 'layout', textAdvancesKey: 'k1', ops: [{ op: 0x05, nodeId: 1, styleId: 2 }] });
  scheduler.markStyleChange('c', { kind: 'layout', cbW: 350, ops: [{ op: 0x05, nodeId: 1, styleId: 3 }] });
  scheduler.flush('mixed-2');

  assert.equal(session.sendDeltaCount, 2);
  assert.equal(session.sendFullCount, 1, 'index=1 的 sendDelta 返回 status=1 触发 1 次局部 Full');
  assert.equal(scheduler.metrics.deltaBatches, 2);
  assert.equal(scheduler.metrics.kernelDeltaCalls, 2);
  assert.equal(scheduler.metrics.fullFallbacks, 1);
  assert.equal(scheduler.metrics.kernelFullCalls, 1);
  assert.equal(scheduler.metrics.kernelSteps, 3);
  assert.equal(session.kernelStepCount, 3);
  assert.equal(scheduler.kernelStepCount, 3);

  scheduler.markStyleChange('d', { kind: 'layout', metricsRev: 99, ops: [{ op: 0x05, nodeId: 1, styleId: 4 }] });
  scheduler.getRect('d');
  assert.equal(session.sendDeltaCount, 3);
  assert.equal(scheduler.metrics.syncFlushCount, 1);
  assert.equal(scheduler.metrics.kernelSteps, 4);

  const snap = scheduler.getMetricsSnapshot();
  assert.equal(snap.kernelDeltaCalls, session.sendDeltaCount);
  assert.equal(snap.deltaBatches, snap.kernelDeltaCalls);
  assert.equal(snap.kernelFullCalls, session.sendFullCount);
  assert.equal(snap.fullFallbacks, session.sendFullCount);
  assert.equal(snap.kernelSteps, session.kernelStepCount);
  assert.equal(snap.kernelSteps, snap.kernelDeltaCalls + snap.kernelFullCalls);
  assert.equal(snap.tierCounts.kernelSteps, snap.kernelSteps);
  assert.equal(snap.syncFlushCount, 1);
  assert.equal(snap.pendingCounts.layout + snap.pendingCounts.origin + snap.pendingCounts.field, 0);
});

test('⑧a sendDelta 返回 status=0 但无任何新盒数据时不更新 baseline keys、不盲目清 LAYOUT 脏', () => {
  const session = createMockSession({ deltaHandler: () => ({ status: 0 }) });
  const scheduler = makeScheduler(session);
  registerBase(scheduler, 'no-box');
  scheduler.markStyleChange('no-box', { kind: 'layout', cbW: 250, ops: [{ op: 0x05, nodeId: 101, styleId: 2 }] });
  scheduler.flush();
  const rec = scheduler.getInstance('no-box');
  assert.equal(session.sendDeltaCount, 1);
  assert.equal(rec.committedCbW, 300, '未拿到新盒时不更新 committedCbW baseline');
  assert.equal(rec.dirtyLevel, DIRTY_LAYOUT, '未拿到新盒时不盲目清 LAYOUT 脏');
  assert.equal(rec.needsLayoutRetry, true);
  assert.equal(scheduler.layoutQueue.has('no-box'), false, '不盲目在本轮立即重入队列造成死循环');
});

test('⑧b 盒坐标系：默认 boxesSoA 为组件相对盒；boxCoordSpace:absolute/screen-absolute 时扣除有效 origin 后写回相对盒', () => {
  const s1 = createMockSession({
    deltaHandler: () => ({ status: 0, boxesSoA: [0, 0, 120, 50, 10, 60, 40, 20] }),
  });
  const sch1 = makeScheduler(s1);
  registerBase(sch1, 'rel', { originX: 100, originY: 200 });
  sch1.markLayout('rel', [{ op: 0x05, nodeId: 101, styleId: 3 }]);
  sch1.flush();
  assert.deepEqual(sch1.getRect('rel', 0), { x: 100, y: 200, w: 120, h: 50 });
  assert.deepEqual(sch1.getRect('rel', 1), { x: 110, y: 260, w: 40, h: 20 });

  const s2 = createMockSession({
    deltaHandler: () => ({ status: 0, absolute: true, boxesSoA: [130, 240, 120, 50, 140, 300, 40, 20] }),
  });
  const sch2 = makeScheduler(s2);
  registerBase(sch2, 'abs', { originX: 100, originY: 200 });
  sch2.markLayout('abs', [{ op: 0x05, nodeId: 101, styleId: 3 }]);
  sch2.flush();
  assert.deepEqual(sch2.getRect('abs', 0), { x: 130, y: 240, w: 120, h: 50 });
  assert.deepEqual(sch2.getRect('abs', 1), { x: 140, y: 300, w: 40, h: 20 });
  assert.deepEqual(Array.from(sch2.getInstance('abs').relativeRects.slice(0, 4)), [30, 40, 120, 50]);
});

test('⑧c 对接 M22 session 的真实 sendFull/sendDelta 行为：sendFull(treeDescriptor) 与 sendDelta(ops) 透传', () => {
  const session = createMockSession({
    deltaHandler: (ops) => {
      assert.ok(Array.isArray(ops), 'M22 sendDelta 直接接收 ops 数组');
      return { status: 0 };
    },
    fullHandler: (desc) => {
      assert.equal(desc.treeKey, 'audit-ir:lk2-node');
      return { status: 0 };
    },
  });
  const scheduler = makeScheduler(session);
  registerBase(scheduler, 'lk2-node', { treeKey: 'audit-ir:lk2-node', templateId: 'tpl-a' });
  scheduler.markLayout('lk2-node', [{ op: 0x05, nodeId: 101, styleId: 42 }]);
  scheduler.flush();
  assert.equal(session.sendDeltaCount, 1);
  assert.deepEqual(session.calls.delta[0], [{ op: 0x05, nodeId: 101, styleId: 42 }]);
});

test('compareRects 纯函数：f32 差值计数、变化盒下标、unionRect 与无变化 null', () => {
  const a = new Float32Array([0, 0, 10, 20, 50, 50, 10, 10, 100, 100, 10, 10]);
  const b = new Float32Array([2, -1, 10, 20, 50, 50, 10, 10, 90, 95, 12, 15]);
  const prevCopy = new Float32Array(a);

  const res = compareRects(a, b);
  assert.deepEqual(res.changedBoxIndices, [0, 2]);
  assert.equal(res.changedBoxCount, 2);
  assert.equal(res.changedF32Count, 6);
  assert.equal(res.f32DiffCount, 6);
  assert.equal(res.changed, true);
  assert.deepEqual(res.unionRect, { x: 0, y: -1, w: 110, h: 111 });
  assert.deepEqual(a, prevCopy, 'compareRects 不修改输入');

  const same = compareRects(a, new Float32Array(a));
  assert.equal(same.changed, false);
  assert.deepEqual(same.changedBoxIndices, []);
  assert.equal(same.changedF32Count, 0);
  assert.equal(same.unionRect, null);

  assert.throws(() => compareRects(new Float32Array(3), new Float32Array(4)), RangeError);
});

test('compareRects 与 canUseG0 导出契约及外部 geometryStore 适配', () => {
  const backing = new Map();
  const geometryStore = {
    get: (id) => backing.get(id),
    set: (id, rec) => { backing.set(id, rec); return rec; },
    delete: (id) => backing.delete(id),
  };
  const session = createMockSession();
  const scheduler = createLayoutScheduler({ session, geometryStore });
  const rec = registerBase(scheduler, 'gs-1');
  assert.equal(backing.get('gs-1'), rec);
  assert.equal(scheduler.getInstance('gs-1'), geometryStore.get('gs-1'));

  assert.equal(canUseG0(rec, { cbW: 300, cbH: 600, textAdvancesKey: 'adv-0', metricsRev: 1, rootPx: 16 }, scheduler.viewport), true);
  assert.equal(canUseG0(rec, { cbW: 301, cbH: 600 }, scheduler.viewport), false);
  assert.equal(canUseG0(rec, { textAdvancesKey: 'adv-x' }, scheduler.viewport), false);
  assert.equal(canUseG0(rec, { metricsRev: 2 }, scheduler.viewport), false);
  assert.equal(canUseG0(rec, { rootPx: 18 }, scheduler.viewport), false);
  assert.equal(canUseG0(rec, { viewportKey: 'other' }, scheduler.viewport), false);
  assert.equal(canUseG0(rec, { geometryChanged: true }, scheduler.viewport), false);

  scheduler.unregisterInstance('gs-1');
  assert.equal(backing.has('gs-1'), false);
  assert.throws(() => scheduler.getRect('gs-1'), /unknown instanceId/);
});

test('输入校验：未知实例、非法 dirty kind、非法坐标、循环祖先均明确抛错', () => {
  const scheduler = makeScheduler();
  registerBase(scheduler, 'x');
  assert.throws(() => scheduler.markStyleChange('x', { kind: 'bogus' }), TypeError);
  assert.throws(() => scheduler.markStyleChange('missing', { kind: 'layout' }), /unknown instanceId/);
  assert.throws(() => scheduler.setOrigin('x', NaN, 0), TypeError);
  assert.throws(() => scheduler.getRect('x', -1), RangeError);
  assert.throws(() => scheduler.getRect('x', 99), RangeError);
  assert.throws(() => new LayoutScheduler({ session: {} }), TypeError);

  registerBase(scheduler, 'p', { parentInstanceId: 'x' });
  assert.throws(() => scheduler.setParent('x', 'p'), /parent cycle/);
});

test('src/layout-scheduler 源码零 Node 内置依赖、零 TextEncoder/Decoder、零 eval/new Function', () => {
  const files = readdirSync(srcDir).filter((name) => name.endsWith('.mjs')).sort();
  assert.ok(files.includes('scheduler.mjs'));
  for (const name of files) {
    const source = readFileSync(join(srcDir, name), 'utf8');
    assert.equal(/from\s+['"]node:/.test(source), false, `${name} must not import node:*`);
    assert.equal(/\brequire\s*\(/.test(source), false, `${name} must not call require()`);
    assert.equal(source.includes('TextEncoder'), false, `${name} must not reference TextEncoder`);
    assert.equal(source.includes('TextDecoder'), false, `${name} must not reference TextDecoder`);
    assert.equal(source.includes('eval('), false, `${name} must not contain eval(`);
    assert.equal(source.includes('new Function'), false, `${name} must not contain new Function`);
    assert.equal(/\bwindow\b/.test(source), false, `${name} must not reference window global`);
    assert.equal(/\bdocument\b/.test(source), false, `${name} must not reference document global`);
  }
});
