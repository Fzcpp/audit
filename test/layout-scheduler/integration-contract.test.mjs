import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LayoutScheduler,
  DIRTY_CLEAN,
  DIRTY_FIELD,
  DIRTY_GEOM,
  DIRTY_LAYOUT,
  canUseG0,
} from '../../src/layout-scheduler/scheduler.mjs';

function makeSession(overrides = {}) {
  const state = {
    fullCalls: [],
    deltaCalls: [],
    kernelStepCount: 0,
    ...overrides,
  };
  return {
    state,
    get kernelStepCount() {
      return state.kernelStepCount;
    },
    sendFull(treeDescriptor) {
      state.fullCalls.push(treeDescriptor);
      state.kernelStepCount += 1;
      if (state.onFull) return state.onFull(treeDescriptor);
      return { status: 0, boxesSoA: [0, 0, 10, 10, 10, 50, 60, 20] };
    },
    sendDelta(ops) {
      state.deltaCalls.push(ops);
      state.kernelStepCount += 1;
      if (state.onDelta) return state.onDelta(ops);
      return { status: 0, boxesSoA: [0, 0, 10, 10, 10, 50, 60, 20] };
    },
  };
}

test('布局链祖先脏时读子孙：同步 flush 并累加 metrics，LAYOUT 祖先重算一次、子孙相对盒经平移得到正确绝对坐标', () => {
  const session = makeSession();
  session.state.onDelta = () => ({ status: 0, relative: true, boxesSoA: [5, 5, 120, 40] });

  const scheduler = new LayoutScheduler({ session });
  scheduler.registerInstance({
    instanceId: 'p',
    templateId: 'panel',
    relativeRects: [0, 0, 200, 100],
    originX: 10,
    originY: 20,
    cbW: 300,
    cbH: 300,
    textAdvancesKey: 'k',
    metricsRev: 1,
    rootPx: 16,
  });
  scheduler.registerInstance({
    instanceId: 'c',
    parentInstanceId: 'p',
    templateId: 'item',
    relativeRects: [4, 8, 50, 20],
    originX: 2,
    originY: 3,
    cbW: 200,
    cbH: 100,
    textAdvancesKey: 'k',
    metricsRev: 1,
    rootPx: 16,
  });

  scheduler.markStyleChange('p', { kind: 'layout', cbW: 180, ops: [{ op: 0x08, kind: 0, nodeId: 1 }] });
  assert.equal(scheduler.getInstance('c').dirtyLevel, 0);

  const r = scheduler.getRect('c');
  assert.equal(session.state.deltaCalls.length, 1, '只重算 LAYOUT 祖先，不为干净子孙额外发 Delta');
  assert.equal(scheduler.metrics.syncFlushCount, 1);
  assert.equal(scheduler.metrics.syncFlushReason, 1);
  assert.equal(scheduler.metrics.lastSyncFlushReason, 'geometry-read');
  assert.ok(scheduler.metrics.syncFlushReasonCounts['ancestor-dirty'] >= 1);

  const pAbs = scheduler.getRect('p');
  assert.deepEqual(pAbs, { x: 15, y: 25, w: 120, h: 40 }, 'origin=(10,20)+新相对盒(5,5,120,40) = (15,25,120,40)');

  const cAbs = scheduler.getRect('c');
  assert.deepEqual(cAbs, { x: 16, y: 31, w: 50, h: 20 }, '子盒绝对位置 = 祖先 origin 链(10,20) + 自身 origin(2,3) + 自身相对盒(4,8) = (16,31)');
});

test('同实例同时有未提交 origin 与 LAYOUT 脏时读 getRect：先同步 flush，不抛 active-flush 错', () => {
  const session = makeSession();
  session.state.onDelta = () => ({ status: 0, relative: true, boxesSoA: [1, 2, 80, 30] });
  const scheduler = new LayoutScheduler({ session });
  scheduler.registerInstance({
    instanceId: 'both',
    relativeRects: [0, 0, 50, 20],
    originX: 0,
    originY: 0,
    cbW: 100,
    cbH: 100,
    textAdvancesKey: 'a',
    metricsRev: 1,
    rootPx: 16,
  });
  scheduler.markLayout('both', [{ op: 0x05, nodeId: 1, styleId: 2 }]);
  scheduler.setOrigin('both', 40, 50);

  const r = scheduler.getRect('both');
  assert.equal(session.state.deltaCalls.length, 1);
  assert.deepEqual(r, { x: 41, y: 52, w: 80, h: 30 });
  assert.equal(scheduler.metrics.syncFlushCount, 1);

  scheduler.setOrigin('both', 44, 56);
  scheduler.flush();
  assert.equal(session.state.deltaCalls.length, 1, '纯 origin 平移直接复用内核刚解出的相对盒，0 次额外 sendDelta');
  assert.deepEqual(scheduler.getRect('both'), { x: 45, y: 58, w: 80, h: 30 });
});

test('局部 Full 失败后进入 L3 待接管态：纯 getRect 不触发 Full 重试风暴，显式新写入重试可恢复', () => {
  let failNext = true;
  const session = makeSession();
  session.state.onFull = () => {
    if (failNext) return { status: 1 };
    return { status: 0, relative: true, boxesSoA: [7, 9, 60, 30] };
  };
  session.state.onDelta = () => ({ status: 1 });
  const l3Events = [];

  const scheduler = new LayoutScheduler({
    session,
    l3Handler: (record, reason) => l3Events.push({ id: record.instanceId, reason }),
  });
  scheduler.registerInstance({
    instanceId: 'f',
    relativeRects: [0, 0, 50, 20],
    originX: 100,
    originY: 100,
    cbW: 200,
    cbH: 200,
    textAdvancesKey: 'a',
    metricsRev: 1,
    rootPx: 16,
    treeDescriptor: { nodes: ['n1'] },
  });

  scheduler.markLayout('f', [{ op: 0x05, nodeId: 1, styleId: 2 }]);
  scheduler.flush('first-attempt');
  assert.equal(session.state.deltaCalls.length, 1);
  assert.equal(session.state.fullCalls.length, 1, '第一次 flush 只做 1 次 Delta + 1 次自愈 Full');
  assert.equal(scheduler.getInstance('f').tier, 'L3');
  assert.equal(l3Events.length, 1, '进入 L3 待接管态通知一次 l3Handler');

  const fullCountAfterFail = session.state.fullCalls.length;
  const deltaCountAfterFail = session.state.deltaCalls.length;
  for (let i = 0; i < 10; i += 1) {
    assert.deepEqual(scheduler.getRect('f'), { x: 100, y: 100, w: 50, h: 20 }, '返回最后已提交成功的盒');
  }
  assert.equal(session.state.fullCalls.length, fullCountAfterFail, '连续 10 次几何读 0 次额外 sendFull');
  assert.equal(session.state.deltaCalls.length, deltaCountAfterFail, '连续 10 次几何读 0 次额外 sendDelta');
  assert.equal(scheduler.getInstance('f').pinnedL3, false, '纯读不会把熔断打爆');

  failNext = false;
  scheduler.markLayout('f', [{ op: 0x05, nodeId: 1, styleId: 3 }]);
  scheduler.flush('explicit-retry');
  assert.equal(session.state.fullCalls.length, fullCountAfterFail + 1);
  assert.deepEqual(scheduler.getRect('f'), { x: 107, y: 109, w: 60, h: 30 });
  assert.equal(scheduler.getInstance('f').dirtyLevel, DIRTY_CLEAN);
  assert.equal(scheduler.getMetricsSnapshot().pendingCounts.layout, 0);
});

test('token/batch/queueTransaction 多种批处理形态与嵌套配对', () => {
  const session = makeSession();
  const scheduler = new LayoutScheduler({ session });
  scheduler.registerInstance({
    instanceId: 'x',
    relativeRects: [0, 0, 10, 10],
    cbW: 100,
    cbH: 100,
    textAdvancesKey: '',
    metricsRev: 0,
    rootPx: 16,
  });

  const t1 = scheduler.flushInhibitToken();
  const t2 = scheduler.queueTransaction();
  assert.equal(scheduler.batchDepth, 2);
  scheduler.markLayout('x', [{ op: 0x08, kind: 0 }]);
  t1.end({ flush: false });
  assert.equal(scheduler.batchDepth, 1);
  assert.equal(session.state.deltaCalls.length, 0);
  t2.end(); // default flush on last token
  assert.equal(scheduler.batchDepth, 0);
  assert.equal(session.state.deltaCalls.length, 1);

  scheduler.queueTransaction(() => {
    scheduler.markLayout('x', [{ op: 0x08, kind: 0 }]);
    scheduler.markLayout('x', [{ op: 0x08, kind: 0 }]);
    assert.equal(session.state.deltaCalls.length, 1);
  });
  assert.equal(session.state.deltaCalls.length, 2);

  assert.throws(() => scheduler.endBatch(), /no matching beginBatch/);
});

test('FIELD 与 layout 混合写入同一实例：只要 layout 位存在就必须走布局/G0 判定', () => {
  const session = makeSession();
  const scheduler = new LayoutScheduler({ session });
  scheduler.registerInstance({
    instanceId: 'mix',
    relativeRects: [0, 0, 10, 10],
    cbW: 100,
    cbH: 100,
    textAdvancesKey: 'a',
    metricsRev: 1,
    rootPx: 16,
  });
  scheduler.markStyleChange('mix', { kind: 'field' });
  scheduler.markStyleChange('mix', { kind: 'layout', cbW: 90, ops: [{ op: 0x05, nodeId: 1, styleId: 2 }] });
  scheduler.markStyleChange('mix', { kind: 'field' });
  assert.equal(scheduler.getInstance('mix').dirtyLevel, DIRTY_LAYOUT);

  scheduler.flush();
  assert.equal(session.state.deltaCalls.length, 1);
  assert.equal(scheduler.getInstance('mix').dirtyLevel, DIRTY_CLEAN);
  assert.equal(scheduler.metrics.fieldOnlySkips, 0);
});

test('自定义 canUseG0 注入与实例级 buildDeltaFn 覆盖构造器级 buildDeltaFn', () => {
  const session = makeSession();
  session.state.onDelta = () => ({ status: 0, relative: true, boxesSoA: [3, 4, 20, 20] });
  let g0GuardCalls = 0;
  const scheduler = new LayoutScheduler({
    session,
    canUseG0: (inst, ctx) => {
      g0GuardCalls += 1;
      return canUseG0(inst, ctx, scheduler.viewport);
    },
    buildDeltaFn: () => [{ op: 0x08, kind: 0 }],
  });
  scheduler.registerInstance({
    instanceId: 'custom',
    relativeRects: [0, 0, 10, 10],
    cbW: 50,
    cbH: 50,
    textAdvancesKey: 'a',
    metricsRev: 1,
    rootPx: 16,
    buildDeltaFn: () => [{ op: 0x08, kind: 7 }],
  });

  scheduler.markStyleChange('custom', { kind: 'layout', geometryUnchanged: true });
  scheduler.flush();
  assert.equal(g0GuardCalls, 1, '显式声明纯平移（geometryUnchanged:true）时调用 canUseG0 守卫');
  assert.equal(session.state.deltaCalls.length, 0, 'canUseG0 命中走 G0 平移不发 Delta');

  scheduler.markStyleChange('custom', { kind: 'layout', cbW: 60, ops: [{ op: 0x08, kind: 0 }] });
  scheduler.flush();
  assert.deepEqual(session.state.deltaCalls[0], [{ op: 0x08, kind: 7 }], 'G0 miss（cbW 变）时实例级 buildDeltaFn 覆盖构造器级');
});

test('DIRTY_LEVEL 常量与任务单约定数值一致（0 干净 / 1 FIELD / 2 GEOM / 3 LAYOUT）', () => {
  assert.equal(DIRTY_CLEAN, 0);
  assert.equal(DIRTY_FIELD, 1);
  assert.equal(DIRTY_GEOM, 2);
  assert.equal(DIRTY_LAYOUT, 3);
});

test('M22 createResultSoA 列式结构（boxRect/boxIds/boxCount）按 nodeIds 映射写回对应局部盒', () => {
  const session = makeSession();
  const boxRect = new Float32Array(8 * 4);
  const boxIds = new Uint32Array(8);
  boxIds[0] = 202;
  boxRect[0] = 50;
  boxRect[1] = 60;
  boxRect[2] = 30;
  boxRect[3] = 12;
  boxIds[1] = 101;
  boxRect[4] = 10;
  boxRect[5] = 20;
  boxRect[6] = 100;
  boxRect[7] = 40;

  session.state.onDelta = () => ({
    status: 0,
    boxesSoA: { boxRect, boxIds, boxCount: 2 },
  });

  const scheduler = new LayoutScheduler({ session });
  scheduler.registerInstance({
    instanceId: 'soa',
    relativeRects: [0, 0, 100, 40, 10, 50, 40, 12],
    originX: 5,
    originY: 7,
    cbW: 200,
    cbH: 200,
    textAdvancesKey: 'a',
    metricsRev: 1,
    rootPx: 16,
    nodeIds: [101, 202],
  });

  scheduler.markLayout('soa', [{ op: 0x05, nodeId: 101, styleId: 2 }]);
  scheduler.flush();

  assert.deepEqual(scheduler.getRect('soa', 0), { x: 15, y: 27, w: 100, h: 40 });
  assert.deepEqual(scheduler.getRect('soa', 1), { x: 55, y: 67, w: 30, h: 12 });
});
