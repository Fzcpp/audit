import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LayoutScheduler,
  compareRects,
  DIRTY_CLEAN,
  DIRTY_FIELD,
  DIRTY_GEOM,
  DIRTY_LAYOUT,
} from '../../src/layout-scheduler/scheduler.mjs';

function makeMockSession() {
  const calls = { full: [], delta: [] };
  let steps = 0;
  const state = {
    onFull: null,
    onDelta: null,
    calls,
    get steps() { return steps; },
  };
  const session = {
    get kernelStepCount() { return steps; },
    sendFull(desc) {
      calls.full.push(desc);
      steps += 1;
      if (state.onFull) return state.onFull(desc, calls.full.length);
      return { status: 0, boxesSoA: [0, 0, 10, 10] };
    },
    sendDelta(ops) {
      calls.delta.push(ops);
      steps += 1;
      if (state.onDelta) return state.onDelta(ops, calls.delta.length);
      return { status: 0, boxesSoA: [0, 0, 10, 10] };
    },
  };
  return { session, state };
}

function addInstance(scheduler, id, extra = {}) {
  return scheduler.registerInstance(Object.assign({
    instanceId: id,
    templateId: 'tpl',
    relativeRects: [0, 0, 50, 20, 10, 30, 20, 10],
    originX: 0,
    originY: 0,
    cbW: 200,
    cbH: 200,
    textAdvancesKey: 'a0',
    metricsRev: 1,
    rootPx: 16,
    nodeIds: [101, 102],
  }, extra));
}

test('P1-1a A 抛不可恢复异常时，尚未处理的 B/C 及当前 A 完整归还队列，后续 flush/getRect(B) 正常拿到新盒', () => {
  const { session, state } = makeMockSession();
  let throwOnA = true;
  state.onDelta = (ops) => {
    const tag = ops[0].tag;
    if (tag === 'A' && throwOnA) {
      const err = new Error('programmer boom on A');
      err.code = 'CUSTOM_PROGRAMMER_BUG';
      throw err;
    }
    if (tag === 'A') return { status: 0, boxesSoA: [0, 0, 10, 10, 10, 30, 20, 10] };
    if (tag === 'B') return { status: 0, boxesSoA: [50, 0, 50, 20, 60, 30, 20, 10] };
    return { status: 0, boxesSoA: [99, 0, 50, 20, 109, 30, 20, 10] };
  };

  const scheduler = new LayoutScheduler({ session });
  addInstance(scheduler, 'A', { insertionOrder: 0 });
  addInstance(scheduler, 'B', { insertionOrder: 1 });
  addInstance(scheduler, 'C', { insertionOrder: 2 });

  scheduler.markLayout('A', [{ tag: 'A' }]);
  scheduler.markLayout('B', [{ tag: 'B' }]);
  scheduler.markLayout('C', [{ tag: 'C' }]);
  scheduler.markStyleChange('C', { kind: 'field' });
  scheduler.setOrigin('B', 5, 6);

  assert.throws(() => scheduler.flush('first'), /programmer boom on A/);

  assert.equal(scheduler.layoutQueue.has('A'), true, 'A 仍在 layoutQueue 中，绝不丢队列');
  assert.equal(scheduler.getInstance('A').dirtyLevel, DIRTY_LAYOUT);
  assert.equal(scheduler.getInstance('B').dirtyLevel, DIRTY_CLEAN, '同轮兄弟 B 已在异常抛出前处理完毕并清脏');
  assert.equal(scheduler.getInstance('C').dirtyLevel, DIRTY_CLEAN, '同轮兄弟 C 也已处理完毕并清脏');
  assert.deepEqual(scheduler.getRect('B'), { x: 55, y: 6, w: 50, h: 20 }, 'B 的 getRect 直接返回新盒（相对盒 50 + origin 5）');

  throwOnA = false;
  scheduler.flush('second');
  assert.equal(scheduler.getInstance('A').dirtyLevel, DIRTY_LAYOUT, 'faulted 的 A 默认隔离，不被后续 flush 反复重试抛错');
  scheduler.retryFaulted('A');
  scheduler.flush('retry-A');
  assert.equal(scheduler.getInstance('A').dirtyLevel, DIRTY_CLEAN);
  assert.deepEqual(scheduler.getRect('A'), { x: 0, y: 0, w: 10, h: 10 });
});

test('P1-1b 字段/纯 origin 批次中前一项抛不可恢复异常，后一项 fieldQueue/originQueue 项原样保留', () => {
  const { session, state } = makeMockSession();
  state.onDelta = () => { throw new Error('unexpected non-layout exception'); };
  const scheduler = new LayoutScheduler({ session });
  addInstance(scheduler, 'f1');
  addInstance(scheduler, 'f2');
  addInstance(scheduler, 'o1');

  scheduler.markStyleChange('f1', { kind: 'field' });
  scheduler.markStyleChange('f2', { kind: 'field' });
  scheduler.setOrigin('o1', 10, 20);

  const origField = scheduler._processFieldOnly.bind(scheduler);
  let first = true;
  scheduler._processFieldOnly = (record, reason) => {
    if (first) {
      first = false;
      throw new Error('field handler boom');
    }
    return origField(record, reason);
  };

  assert.throws(() => scheduler.flush(), /field handler boom/);
  assert.equal(scheduler.getInstance('f2').dirtyLevel, DIRTY_CLEAN, '同批兄弟 f2 在同轮已被处理清脏');
  assert.equal(scheduler.getInstance('o1').dirtyLevel, DIRTY_CLEAN);
  assert.equal(scheduler.getInstance('f1').dirtyLevel, DIRTY_FIELD, '失败的 f1 保留 FIELD 脏态');
  assert.equal(scheduler.fieldQueue.has('f1'), true, '失败的 f1 保留在 fieldQueue 中');

  scheduler.retryFaulted('f1');
  scheduler.flush();
  assert.equal(scheduler.metrics.fieldOnlySkips, 2);
  assert.equal(scheduler.getInstance('o1').originDirty, false);
  assert.deepEqual(scheduler.getRect('o1'), { x: 10, y: 20, w: 50, h: 20 });
});

test('P1-1c sendDelta 抛 LAYOUT 状态类错误（PROTOCOL_ERROR/AWAITING_FULL/STATE_INVALID/status=2）不中断兄弟，自动局部 Full 自愈', () => {
  const { session, state } = makeMockSession();
  state.onDelta = (ops) => {
    if (ops[0].tag === 'bad') {
      const err = new Error('protocol_error');
      err.code = 'PROTOCOL_ERROR';
      err.status = 2;
      throw err;
    }
    return { status: 0, boxesSoA: [30, 0, 40, 20] };
  };
  state.onFull = (desc) => ({ status: 0, boxesSoA: [15, 5, 60, 30] });

  const scheduler = new LayoutScheduler({ session });
  addInstance(scheduler, 'badInst');
  addInstance(scheduler, 'goodInst', { originX: 100 });

  scheduler.markLayout('badInst', [{ tag: 'bad' }]);
  scheduler.markLayout('goodInst', [{ tag: 'good' }]);
  scheduler.flush();

  assert.equal(state.calls.delta.length, 2);
  assert.equal(state.calls.full.length, 1);
  assert.equal(state.calls.full[0].instanceId, 'badInst');
  assert.deepEqual(scheduler.getRect('badInst'), { x: 15, y: 5, w: 60, h: 30 });
  assert.deepEqual(scheduler.getRect('goodInst'), { x: 130, y: 0, w: 40, h: 20 });
  assert.equal(scheduler.metrics.layoutExceptionsRecovered, 1);
  assert.equal(scheduler.metrics.fullFallbacks, 1);
});

test('P1-3a 无 ops 无 buildDeltaFn 的 kind:layout 不被 G0 吞掉：走局部 sendFull 求解新盒', () => {
  const { session, state } = makeMockSession();
  state.onFull = () => ({ status: 0, boxesSoA: [12, 8, 150, 60, 20, 80, 30, 20] });
  const scheduler = new LayoutScheduler({ session });
  addInstance(scheduler, 'noOps');

  scheduler.markStyleChange('noOps', { kind: 'layout', cbW: 150 });
  assert.equal(scheduler.getInstance('noOps').dirtyLevel, DIRTY_LAYOUT);
  scheduler.flush();

  assert.equal(state.calls.delta.length, 0);
  assert.equal(state.calls.full.length, 1, '无 ops 无 builder 时走该组件局部 Full');
  assert.equal(scheduler.metrics.localFullWithoutOps, 1);
  assert.equal(scheduler.metrics.g0Hits, 0);
  assert.deepEqual(scheduler.getRect('noOps', 0), { x: 12, y: 8, w: 150, h: 60 });
  assert.deepEqual(scheduler.getRect('noOps', 1), { x: 20, y: 80, w: 30, h: 20 });
  assert.equal(scheduler.getInstance('noOps').dirtyLevel, DIRTY_CLEAN);
});

test('P1-3b 无 ops 有 buildDeltaFn 时先调 buildDeltaFn：返回 ops 走 Delta，返回 null 走 0 内核完成', () => {
  const { session, state } = makeMockSession();
  state.onDelta = () => ({ status: 0, boxesSoA: [25, 15, 80, 40] });
  let mode = 'ops';
  let builderCalls = 0;
  const scheduler = new LayoutScheduler({
    session,
    buildDeltaFn: (record, ctx) => {
      builderCalls += 1;
      if (mode === 'null') return null;
      return [{ op: 0x05, nodeId: 101, styleId: ctx.context.cbW }];
    },
  });
  addInstance(scheduler, 'withBuilder');

  scheduler.markStyleChange('withBuilder', { kind: 'layout' });
  scheduler.flush();
  assert.equal(builderCalls, 1, '通用 kind:layout（无预编码 ops）也调用 buildDeltaFn');
  assert.equal(state.calls.delta.length, 1);
  assert.deepEqual(scheduler.getRect('withBuilder'), { x: 25, y: 15, w: 80, h: 40 });

  mode = 'null';
  scheduler.markStyleChange('withBuilder', { kind: 'layout' });
  scheduler.flush();
  assert.equal(builderCalls, 2);
  assert.equal(state.calls.delta.length, 1, 'buildDeltaFn 返回 null 明确表示无需内核变更，不发 Delta');
  assert.equal(state.calls.full.length, 0, '也不发 Full');
  assert.equal(scheduler.getInstance('withBuilder').dirtyLevel, DIRTY_CLEAN);
});

test('P1-4a Full 自愈失败（返回 status=2 或 throw）后连续 getRect 10 次绝不重发 Delta/Full，l3Handler 只按事件受控通知', () => {
  const { session, state } = makeMockSession();
  let failFullByThrow = false;
  state.onDelta = () => ({ status: 1 });
  state.onFull = () => {
    if (failFullByThrow) {
      const e = new Error('full boom');
      e.code = 'PROTOCOL_ERROR';
      e.status = 2;
      throw e;
    }
    return { status: 2 };
  };
  const l3Calls = [];
  const scheduler = new LayoutScheduler({
    session,
    l3Handler: (record, reason, cause) => l3Calls.push({ id: record.instanceId, reason, cause }),
  });
  addInstance(scheduler, 'badFull');

  scheduler.markLayout('badFull', [{ op: 0x05, nodeId: 101, styleId: 2 }]);
  scheduler.flush();

  const fullAfter = state.calls.full.length;
  const deltaAfter = state.calls.delta.length;
  assert.equal(fullAfter, 1);

  for (let i = 0; i < 10; i += 1) {
    const r = scheduler.getRect('badFull');
    assert.deepEqual(r, { x: 0, y: 0, w: 50, h: 20 });
  }
  assert.equal(state.calls.full.length, fullAfter, '10 次 getRect 新增 0 次 sendFull');
  assert.equal(state.calls.delta.length, deltaAfter, '10 次 getRect 新增 0 次 sendDelta');
  assert.equal(scheduler.getInstance('badFull').pinnedL3, false, '纯几何读不打爆熔断');
  assert.equal(l3Calls.length, 1);
  assert.equal(scheduler.getInstance('badFull').tier, 'L3');

  failFullByThrow = true;
  scheduler.markLayout('badFull', [{ op: 0x05, nodeId: 101, styleId: 3 }]);
  scheduler.flush();
  assert.equal(state.calls.full.length, fullAfter + 1, 'Full throw 也被捕获并受控转 L3，不上抛');
  for (let i = 0; i < 10; i += 1) scheduler.getRect('badFull');
  assert.equal(state.calls.full.length, fullAfter + 1);
});

test('P1-4b pinnedL3=true 后 markLayout+flush 3 次零 session.sendFull/sendDelta，l3Handler 正确通知且保持 L3（INV-19）', () => {
  const { session, state } = makeMockSession();
  const l3Calls = [];
  const scheduler = new LayoutScheduler({
    session,
    l3Handler: (record, reason, cause) => l3Calls.push({ id: record.instanceId, reason, cause }),
  });
  addInstance(scheduler, 'pinned');

  scheduler.tripCircuit('pinned', 'manual-test');
  assert.equal(scheduler.getInstance('pinned').pinnedL3, true);

  for (let i = 0; i < 3; i += 1) {
    scheduler.markLayout('pinned', [{ op: 0x05, nodeId: 101, styleId: 100 + i }]);
    scheduler.flush();
    assert.equal(scheduler.getInstance('pinned').tier, 'L3');
    assert.equal(scheduler.getInstance('pinned').pinnedL3, true, '保持钉住，不尝试 L1/L2 回迁');
    assert.deepEqual(scheduler.getRect('pinned'), { x: 0, y: 0, w: 50, h: 20 });
  }

  assert.equal(state.calls.full.length, 0, 'pinnedL3 期间绝不调用 L2 session.sendFull');
  assert.equal(state.calls.delta.length, 0, 'pinnedL3 期间绝不调用 L2 session.sendDelta');
  assert.equal(l3Calls.length, 3, '每次 layout 写都通过 l3Handler 通知上层 L3 通道处理');
  for (const c of l3Calls) assert.equal(c.cause, 'pinned-l3');

  const unhandled = new LayoutScheduler({ session });
  addInstance(unhandled, 'p2');
  unhandled.tripCircuit('p2');
  unhandled.markLayout('p2', [{ op: 0x05, nodeId: 101, styleId: 9 }]);
  unhandled.flush();
  assert.equal(state.calls.full.length, 0, '未提供 l3Handler 时同样 0 次 L2 session.sendFull');
  assert.equal(state.calls.delta.length, 0);
});

test('P2-1a sendDelta 回调内对同一实例写 FIELD/GEOM 不被吞，随后续迭代进入 FIELD/GEOM 通道处理', () => {
  const { session, state } = makeMockSession();
  const scheduler = new LayoutScheduler({ session });
  addInstance(scheduler, 'reentrant');

  let injected = false;
  state.onDelta = () => {
    if (!injected) {
      injected = true;
      scheduler.markStyleChange('reentrant', { kind: 'field', ops: [{ prop: 'opacity', value: 0.5 }] });
      scheduler.markStyleChange('reentrant', { kind: 'geom' });
    }
    return { status: 0, boxesSoA: [1, 2, 30, 40] };
  };

  scheduler.markLayout('reentrant', [{ op: 0x05, nodeId: 101, styleId: 2 }]);
  scheduler.flush('reentrant-field-geom');

  assert.equal(scheduler.getInstance('reentrant').dirtyLevel, DIRTY_CLEAN, 'flush 结束后最终清干净');
  assert.equal(scheduler.metrics.deltaBatches, 1, 'FIELD/GEOM 不再多发一次内核 Delta');
  assert.equal(scheduler.metrics.geomOnlySkips, 1, '回调内新增的 GEOM 位被 geom 通道消费');
  assert.equal(scheduler.metrics.fieldOnlySkips, 1, '回调内新增的 FIELD 位被 field 通道消费');
  assert.deepEqual(scheduler.getRect('reentrant'), { x: 1, y: 2, w: 30, h: 40 });
});

test('P2-1b onBoxesCommitted 回调内写入的 LAYOUT/FIELD 脏不会被清掉', () => {
  const { session } = makeMockSession();
  let phase = 0;
  const scheduler = new LayoutScheduler({
    session,
    onBoxesCommitted: (event) => {
      if (phase === 0 && event.kind === 'origin') {
        phase = 1;
        scheduler.markStyleChange('cb', { kind: 'layout', ops: [{ op: 0x05, nodeId: 101, styleId: 3 }] });
      } else if (phase === 1 && event.kind === 'delta') {
        phase = 2;
        scheduler.markStyleChange('cb', { kind: 'field' });
      }
    },
  });
  addInstance(scheduler, 'cb');
  scheduler.setOrigin('cb', 5, 5);
  scheduler.flush();

  assert.equal(phase, 2);
  assert.equal(scheduler.metrics.originOnlyFlushes, 1);
  assert.equal(scheduler.metrics.deltaBatches, 1, '回调内写入的新 LAYOUT 被下一轮迭代处理');
  assert.equal(scheduler.metrics.fieldOnlySkips, 1, 'onBoxesCommitted 内写入的 FIELD 未被清掉并进入 field 通道');
  assert.equal(scheduler.getInstance('cb').dirtyLevel, DIRTY_CLEAN);
});

test('P2-1c setParent 改父后实例及所有后代立即刷新父链绝对盒（0 内核调用）', () => {
  const { session, state } = makeMockSession();
  const scheduler = new LayoutScheduler({ session });
  addInstance(scheduler, 'pA', { originX: 0, originY: 0, relativeRects: [0, 0, 500, 500] });
  addInstance(scheduler, 'pB', { originX: 1000, originY: 1000, relativeRects: [0, 0, 500, 500] });
  addInstance(scheduler, 'child', { parentInstanceId: 'pA', originX: 10, originY: 20, relativeRects: [2, 3, 50, 30] });
  addInstance(scheduler, 'grand', { parentInstanceId: 'child', originX: 1, originY: 2, relativeRects: [4, 5, 10, 10] });

  assert.deepEqual(scheduler.getRect('grand'), { x: 15, y: 27, w: 10, h: 10 });
  scheduler.setParent('child', 'pB');

  assert.deepEqual(scheduler.getRect('child'), { x: 1012, y: 1023, w: 50, h: 30 });
  assert.deepEqual(scheduler.getRect('grand'), { x: 1015, y: 1027, w: 10, h: 10 }, '孙节点 getRect 立即拿到新父链下的坐标，不返回旧值');
  assert.equal(state.calls.delta.length, 0);
  assert.equal(state.calls.full.length, 0);
  assert.equal(scheduler.getInstance('grand').dirtyLevel, DIRTY_CLEAN);
});

test('P2-2 compareRects 的 unionRect 同时包含 prev 旧包围盒与 next 新包围盒，且使用 === 语义', () => {
  const prev = Float32Array.of(10, 20, 100, 50, 0, 0, 5, 5);
  const next = Float32Array.of(10, 20, 40, 50, 0, 0, 5, 5);
  const res = compareRects(prev, next);
  assert.deepEqual(res.changedBoxIndices, [0]);
  assert.equal(res.unionRect.x, 10);
  assert.equal(res.unionRect.w, 100, '缩小后 unionRect 宽度覆盖旧盒 100 而非仅新盒 40，防残影');
  assert.equal(res.unionRect.h, 50);

  const zeroPrev = Float32Array.of(0, 0, 1, 1);
  const zeroNext = Float32Array.of(-0, 0, 1, 1);
  assert.equal(compareRects(zeroPrev, zeroNext).changed, false, '+0 与 -0 按 === 视为相等');

  const nanPrev = Float32Array.of(NaN, 0, 1, 1);
  assert.equal(compareRects(nanPrev, new Float32Array(nanPrev)).changed, true, 'NaN 与 NaN 按 !== 视为需变化处理');
});

test('P2-3a getRect/clientRect 先校验 localRectIndex 越界再决定是否 flush，非法下标 0 内核调用', () => {
  const { session, state } = makeMockSession();
  const scheduler = new LayoutScheduler({ session });
  addInstance(scheduler, 'idx');
  scheduler.markLayout('idx', [{ op: 0x05, nodeId: 101, styleId: 2 }]);

  assert.throws(() => scheduler.getRect('idx', 99), RangeError);
  assert.throws(() => scheduler.getRect('idx', -1), RangeError);
  assert.throws(() => scheduler.getRect('idx', 1.5), RangeError);
  assert.throws(() => scheduler.clientRect('idx', 99), RangeError);
  assert.equal(state.calls.delta.length, 0, '越界参数直接抛 RangeError，不白白触发 sendDelta');
  assert.equal(state.calls.full.length, 0);
  assert.equal(scheduler.metrics.syncFlushCount, 0);

  scheduler.getRect('idx', 0);
  assert.equal(state.calls.delta.length, 1, '合法下标正常触发同步 flush');
});

test('P1-1d 评审复现场景：A、B 同时脏，A 连续抛错时第 1 次 flush 抛错，第 2 次 flush 与 getRect(B) 仍能处理 B 拿到新盒', () => {
  const { session, state } = makeMockSession();
  state.onDelta = (ops) => {
    const id = ops[0].instance;
    if (id === 'A') {
      const e = new Error('A keeps throwing');
      e.code = 'TYPE_BUG';
      throw e;
    }
    return { status: 0, boxesSoA: [50, 0, 50, 20] };
  };
  const scheduler = new LayoutScheduler({ session });
  addInstance(scheduler, 'A');
  addInstance(scheduler, 'B', { originX: 100, originY: 0 });

  scheduler.markLayout('A', [{ instance: 'A' }]);
  scheduler.markLayout('B', [{ instance: 'B' }]);

  assert.throws(() => scheduler.flush('r1'), /A keeps throwing/);

  const res2 = scheduler.flush('r2');
  assert.equal(scheduler.layoutQueue.has('B'), false, '第 2 次 flush 已把 B 消费出队');
  assert.equal(scheduler.getInstance('B').dirtyLevel, DIRTY_CLEAN);
  assert.equal(scheduler.getInstance('A').dirtyLevel, DIRTY_LAYOUT, 'A 因自身失败仍保留脏');
  assert.equal(res2.processed, 0, '第 2 次 flush 不抛错（B 已在第 1 轮处理，faulted 的 A 被隔离待重试）');

  scheduler.markLayout('B', [{ instance: 'B' }]);
  const rb = scheduler.getRect('B');
  assert.deepEqual(rb, { x: 150, y: 0, w: 50, h: 20 }, 'A 仍在抛错也不妨碍 getRect(B) 触发同步 flush 拿到 B 的新盒 (100+50)');
  assert.equal(scheduler.getInstance('B').dirtyLevel, DIRTY_CLEAN);
});

test('P2-3b resetMetrics 完整清零所有计数器与 tierCounts，快照自洽', () => {
  const { session } = makeMockSession();
  const scheduler = new LayoutScheduler({ session });
  addInstance(scheduler, 'm');
  scheduler.batch(() => {
    scheduler.markLayout('m', [{ op: 0x05, nodeId: 101, styleId: 2 }]);
    scheduler.markStyleChange('m', { kind: 'field' });
  });
  scheduler.getRect('m');
  scheduler.resetMetrics();

  const s = scheduler.getMetricsSnapshot();
  for (const [key, value] of Object.entries(s)) {
    if (typeof value === 'number' && key !== 'kernelStepCount') {
      assert.equal(value, 0, `resetMetrics 后数值字段 metrics.${key} 必须为 0（实际 ${value}）`);
    }
  }
  assert.equal(s.kernelSteps, 0, 'scheduler 自身 kernelSteps 计数已清零（kernelStepCount 是 session 侧透传计数）');
  for (const [key, value] of Object.entries(s.tierCounts)) {
    assert.equal(value, 0, `resetMetrics 后 tierCounts.${key} 必须为 0`);
  }
  assert.equal(s.flushCount, 0);
  assert.equal(s.flushCalls, 0);
  assert.equal(scheduler.flushCount, 0);
  assert.equal(scheduler.flushCalls, 0);
  assert.equal(s.instancesFlushed, 0);
  assert.equal(s.queueBatches, 0);
  assert.equal(s.batchCount, 0);
});
