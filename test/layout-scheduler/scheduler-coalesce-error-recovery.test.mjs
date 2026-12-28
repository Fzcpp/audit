import test from 'node:test';
import assert from 'node:assert/strict';

import { LayoutScheduler, DIRTY_CLEAN, DIRTY_FIELD, DIRTY_LAYOUT } from '../../src/layout-scheduler/scheduler.mjs';

function makeSession(handlers = {}) {
  const calls = { full: [], delta: [] };
  const session = {
    calls,
    sendFull(d) {
      calls.full.push(d);
      if (handlers.full) return handlers.full(d, calls.full.length - 1, session);
      return { status: 0, boxesSoA: [1, 2, 30, 40] };
    },
    sendDelta(o) {
      calls.delta.push(o);
      if (handlers.delta) return handlers.delta(o, calls.delta.length - 1, session);
      return { status: 0, boxesSoA: [1, 2, 30, 40] };
    },
  };
  return session;
}

function reg(sch, id, extra = {}) {
  return sch.registerInstance(Object.assign({
    instanceId: id,
    relativeRects: [0, 0, 50, 20],
    originX: 0,
    originY: 0,
    nodeIds: [101],
  }, extra));
}

test('M1083 同批 50 次 LAYOUT 标脏只发 1 次 Delta 且 50 个 op 全保留', () => {
  const session = makeSession();
  const sch = new LayoutScheduler({ session });
  reg(sch, 'A');
  sch.beginBatch();
  for (let i = 0; i < 50; i += 1) sch.markLayout('A', [{ tag: `op${i}` }]);
  assert.equal(session.calls.delta.length, 0);
  assert.equal(sch.layoutQueue.size, 1);
  sch.endBatch();
  assert.equal(session.calls.delta.length, 1);
  assert.equal(session.calls.delta[0].length, 50);
  assert.equal(sch.metrics.coalescedWrites, 49);
  assert.equal(sch.metrics.dedupedMarks, 49);
  assert.equal(sch.getInstance('A').dirtyLevel, DIRTY_CLEAN);
  assert.equal(sch.batchDepth, 0);
});

test('M1083 beginBatch/endBatch 嵌套：内层 end 不 flush，归零才 flush 一次', () => {
  const session = makeSession();
  const sch = new LayoutScheduler({ session });
  reg(sch, 'A');
  sch.beginBatch();
  sch.beginBatch();
  sch.markLayout('A', [{ tag: 'A' }]);
  sch.endBatch();
  assert.equal(sch.batchDepth, 1);
  assert.equal(session.calls.delta.length, 0);
  sch.endBatch();
  assert.equal(sch.batchDepth, 0);
  assert.equal(session.calls.delta.length, 1);
});

test('M1083 排队顺序：同深度按插入序、深层后处理；重复标脏不重排', () => {
  const order = [];
  const session = makeSession({
    delta: (ops) => { order.push(ops[0].tag); return { status: 0, boxesSoA: [0, 0, 50, 20] }; },
  });
  const sch = new LayoutScheduler({ session });
  reg(sch, 'root');
  reg(sch, 'child');
  reg(sch, 'gc');
  reg(sch, 'sibling');
  sch.setParent('child', 'root');
  sch.setParent('gc', 'child');
  sch.markLayout('gc', [{ tag: 'gc' }]);
  sch.markLayout('sibling', [{ tag: 'sibling' }]);
  sch.markLayout('child', [{ tag: 'child' }]);
  sch.markLayout('root', [{ tag: 'root' }]);
  sch.markLayout('root', [{ tag: 'root-again' }]);
  sch.flush('order');
  assert.deepEqual(order, ['root', 'sibling', 'child', 'gc']);
  assert.equal(session.calls.delta.length, 4);
  assert.equal(session.calls.delta[0].length, 2, '重复标脏 ops 追加进同批');
});

test('M1083 onBoxesCommitted 抛错：flush 不抛、兄弟实例照常提交、调度器不卡死', () => {
  const storeCommits = [];
  const store = {
    get: () => undefined,
    set: () => {},
    delete: () => {},
    onCommit: (ev) => storeCommits.push(ev.instanceId),
  };
  const session = makeSession();
  const sch = new LayoutScheduler({
    session,
    geometryStore: store,
    onBoxesCommitted: () => { throw new Error('observer boom'); },
  });
  reg(sch, 'A'); reg(sch, 'B'); reg(sch, 'C');
  sch.markLayout('A', [{ tag: 'A' }]);
  sch.markLayout('B', [{ tag: 'B' }]);
  sch.markLayout('C', [{ tag: 'C' }]);
  let threw = null;
  try { sch.flush('observer-throws'); } catch (err) { threw = err; }
  assert.equal(threw, null, '纯观察者异常不得穿透 flush');
  assert.equal(sch.flushing, false);
  assert.equal(session.calls.delta.length, 3);
  assert.deepEqual(storeCommits.slice().sort(), ['A', 'B', 'C'], 'geometryStore.onCommit 不被前一观察者异常饿死');
  for (const id of ['A', 'B', 'C']) {
    const r = sch.getInstance(id);
    assert.equal(r.dirtyLevel, DIRTY_CLEAN, `${id} 已提交清脏`);
    assert.equal(r.faulted, false, `${id} 不进 faulted 隔离`);
  }
  assert.equal(sch.metrics.commitObserverErrors, 3);
  assert.ok(sch.lastCommitObserverError instanceof Error);
  const again = sch.flush('again');
  assert.equal(again.processed, 0);
  assert.equal(session.calls.delta.length, 3);
});

test('M1083 geometryStore.onCommit 抛错：同样隔离，后续观察与提交正常', () => {
  const session = makeSession();
  const observed = [];
  const store = {
    get: () => undefined,
    set: () => {},
    delete: () => {},
    onCommit: () => { throw new Error('store boom'); },
  };
  const sch = new LayoutScheduler({
    session,
    geometryStore: store,
    onBoxesCommitted: (ev) => observed.push(ev.instanceId),
  });
  reg(sch, 'A'); reg(sch, 'B');
  sch.markLayout('A', [{ tag: 'A' }]);
  sch.markLayout('B', [{ tag: 'B' }]);
  sch.markStyleChange('A', { kind: 'field' });
  assert.doesNotThrow(() => sch.flush('store-throws'));
  assert.equal(sch.flushing, false);
  assert.deepEqual(observed.slice().sort(), ['A', 'B']);
  assert.equal(sch.getInstance('B').dirtyLevel, DIRTY_CLEAN);
  assert.equal(sch.metrics.commitObserverErrors, 2);
});

test('M1083 仅 FIELD 批次观察者抛错不清错位 faulted、队列恢复干净', () => {
  const session = makeSession();
  const sch = new LayoutScheduler({
    session,
    onBoxesCommitted: () => { throw new Error('observer boom'); },
  });
  reg(sch, 'f');
  sch.markStyleChange('f', { kind: 'field' });
  assert.doesNotThrow(() => sch.flush());
  const r = sch.getInstance('f');
  assert.equal(r.dirtyLevel, DIRTY_CLEAN);
  assert.equal(r.faulted, false);
  assert.equal(sch.fieldQueue.has('f'), false);
  assert.equal(sch.metrics.fieldOnlySkips, 1);
  assert.equal(sch.metrics.commitObserverErrors, 1);
});

test('M1083 flush 中 mark 其他实例（经观察者）：新工作同轮被处理、不拖到外部触发', () => {
  const session = makeSession();
  let sch;
  let done = false;
  sch = new LayoutScheduler({
    session,
    onBoxesCommitted: (ev) => {
      if (ev.instanceId === 'A' && !done) {
        done = true;
        sch.markLayout('B', [{ tag: 'B-late' }]);
      }
    },
  });
  reg(sch, 'A'); reg(sch, 'B');
  sch.markLayout('A', [{ tag: 'A' }]);
  sch.flush('mark-during');
  assert.equal(session.calls.delta.length, 2);
  assert.equal(session.calls.delta[1][0].tag, 'B-late');
  assert.equal(sch.getInstance('B').dirtyLevel, DIRTY_CLEAN);
  assert.equal(sch.metrics.marksDuringFlush, 1);
});

test('M1083 flush 中 setViewport 失效同实例：新一代 LAYOUT 同轮重跑至干净', () => {
  const session = makeSession();
  let sch;
  let done = false;
  sch = new LayoutScheduler({
    session,
    onBoxesCommitted: (ev) => {
      if (ev.instanceId === 'A' && !done) {
        done = true;
        sch.setViewport(800, 600, 16);
      }
    },
  });
  reg(sch, 'A');
  sch.markLayout('A', [{ tag: 'A' }]);
  sch.flush('viewport-during');
  assert.equal(session.calls.delta.length, 2);
  assert.equal(sch.getInstance('A').dirtyLevel, DIRTY_CLEAN);
  assert.equal(sch.layoutQueue.size, 0);
});

test('M1083 flush 中 unregister 未处理实例：跳过不崩、其余实例照常提交', () => {
  const session = makeSession();
  let sch;
  let done = false;
  sch = new LayoutScheduler({
    session,
    onBoxesCommitted: (ev) => {
      if (ev.instanceId === 'A' && !done) {
        done = true;
        sch.unregisterInstance('B');
      }
    },
  });
  reg(sch, 'A'); reg(sch, 'B'); reg(sch, 'C');
  sch.markLayout('A', [{ tag: 'A' }]);
  sch.markLayout('B', [{ tag: 'B' }]);
  sch.markLayout('C', [{ tag: 'C' }]);
  assert.doesNotThrow(() => sch.flush('unregister-during'));
  assert.equal(sch.flushing, false);
  assert.equal(session.calls.delta.length, 2);
  assert.equal(sch.records.has('B'), false);
  assert.equal(sch.getInstance('C').dirtyLevel, DIRTY_CLEAN);
  assert.equal(sch.layoutQueue.size, 0);
});

test('M1083 buildDeltaFn 抛错：首实例 faulted 隔离待重试、兄弟未丢、可恢复且 flushing 复位', () => {
  let boom = true;
  const session = makeSession();
  const sch = new LayoutScheduler({
    session,
    buildDeltaFn: () => {
      if (boom) throw new Error('builder boom');
      return [{ tag: 'built' }];
    },
  });
  reg(sch, 'A'); reg(sch, 'B');
  sch.markLayout('A', [{ tag: 'A' }]);
  sch.markLayout('B', [{ tag: 'B' }]);
  assert.throws(() => sch.flush('builder-throws'), /builder boom/);
  assert.equal(sch.flushing, false, 'try/finally 复位 flushing');
  const a = sch.getInstance('A');
  assert.equal(a.faulted, true);
  assert.equal(a.dirtyLevel, DIRTY_LAYOUT);
  assert.equal(sch.layoutQueue.has('A'), true);
  assert.equal(sch.getInstance('B').dirtyLevel, DIRTY_LAYOUT, '兄弟工作未丢、留在队列');
  boom = false;
  sch.retryFaulted('A');
  const retryRes = sch.flush('retry-all');
  // A 先恢复；B 的 builder 异常为 deferred（首个错误优先抛出），同轮被隔离为 faulted 待重试。
  assert.equal(retryRes.processed, 1);
  assert.equal(sch.getInstance('A').dirtyLevel, DIRTY_CLEAN);
  const bAfter = sch.getInstance('B');
  assert.equal(bAfter.dirtyLevel, DIRTY_LAYOUT);
  assert.equal(bAfter.faulted, true);
  assert.equal(sch.layoutQueue.has('B'), true);
  sch.retryFaulted('B');
  sch.flush('retry-B');
  assert.equal(sch.getInstance('B').dirtyLevel, DIRTY_CLEAN);
});

test('M1083 batch(fn) 中 fn 抛错：深度复位、原错上抛、批内标脏保留待显式 flush', () => {
  const session = makeSession();
  const sch = new LayoutScheduler({ session });
  reg(sch, 'A');
  assert.throws(() => sch.batch(() => {
    sch.markLayout('A', [{ tag: 'A' }]);
    throw new Error('fn boom');
  }), /fn boom/);
  assert.equal(sch.batchDepth, 0);
  assert.equal(sch.flushing, false);
  assert.equal(session.calls.delta.length, 0, '失败批不自动 flush');
  assert.equal(sch.layoutQueue.has('A'), true, '工作不丢');
  sch.flush('after-failed-batch');
  assert.equal(session.calls.delta.length, 1);
  assert.equal(sch.getInstance('A').dirtyLevel, DIRTY_CLEAN);
});

test('M1083 endBatch 触 flush 时非可恢复 Delta 异常：深度已归零、兄弟已提交、错误实例待重试', () => {
  const session = makeSession({
    delta: (ops) => {
      if (ops[0].tag === 'A') throw new Error('delta boom');
      return { status: 0, boxesSoA: [1, 2, 30, 40] };
    },
  });
  const sch = new LayoutScheduler({ session });
  reg(sch, 'A'); reg(sch, 'B');
  sch.beginBatch();
  sch.markLayout('A', [{ tag: 'A' }]);
  sch.markLayout('B', [{ tag: 'B' }]);
  assert.throws(() => sch.endBatch(), /delta boom/);
  assert.equal(sch.batchDepth, 0);
  assert.equal(sch.flushing, false);
  assert.equal(sch.getInstance('A').faulted, true);
  assert.equal(sch.getInstance('B').dirtyLevel, DIRTY_CLEAN);
  sch.retryFaulted('A');
  sch.markLayout('A', [{ tag: 'A-retry' }]);
  assert.doesNotThrow(() => sch.flush('retry-A'));
  assert.equal(sch.getInstance('A').dirtyLevel, DIRTY_CLEAN);
});

test('M1083 token.end({flush:false}) 保留工作：深度归零但 0 内核调用，显式 flush 才提交', () => {
  const session = makeSession();
  const sch = new LayoutScheduler({ session });
  reg(sch, 'A');
  const tok = sch.beginBatch();
  sch.markLayout('A', [{ tag: 'A' }]);
  tok.end({ flush: false });
  assert.equal(sch.batchDepth, 0);
  assert.equal(session.calls.delta.length, 0);
  assert.equal(sch.layoutQueue.has('A'), true);
  sch.flush();
  assert.equal(session.calls.delta.length, 1);
  assert.equal(sch.getInstance('A').dirtyLevel, DIRTY_CLEAN);
});

test('M1083 同批兄弟在 A 的 sendDelta 中追加标脏 B：B 的原始与新增 ops 同批发出', () => {
  let sch;
  const session = makeSession({
    delta: (ops) => {
      if (ops[0].tag === 'A') sch.markLayout('B', [{ tag: 'B-extra' }]);
      return { status: 0, boxesSoA: [1, 2, 30, 40] };
    },
  });
  sch = new LayoutScheduler({ session });
  reg(sch, 'A'); reg(sch, 'B');
  sch.markLayout('A', [{ tag: 'A' }]);
  sch.markLayout('B', [{ tag: 'B-orig' }]);
  sch.flush('sibling-mark-during-delta');
  assert.equal(session.calls.delta.length, 2);
  assert.deepEqual(session.calls.delta[1].map((o) => o.tag), ['B-orig', 'B-extra']);
  assert.equal(sch.getInstance('B').dirtyLevel, DIRTY_CLEAN);
});

test('M1083 flush 重入：回调内 flush 返回 reentrant 摘要且不递归、外层继续完成', () => {
  const session = makeSession();
  let sch;
  let nested = null;
  sch = new LayoutScheduler({
    session,
    onBoxesCommitted: () => { nested = sch.flush('reentrant-call'); },
  });
  reg(sch, 'A'); reg(sch, 'B');
  sch.markLayout('A', [{ tag: 'A' }]);
  sch.markLayout('B', [{ tag: 'B' }]);
  const outer = sch.flush('outer');
  assert.equal(outer.reentrant, false);
  assert.equal(nested.reentrant, true);
  assert.equal(sch.metrics.reentrantFlushSkips, 2, '每实例提交各触发一次重入跳过');
  assert.equal(sch.flushing, false);
  assert.equal(sch.getInstance('B').dirtyLevel, DIRTY_CLEAN);
});

test('M1083 同实例 FIELD 在自身 field 提交回调中重标脏：新脏同轮重处理、清干净', () => {
  const session = makeSession();
  let sch;
  let remarked = false;
  sch = new LayoutScheduler({
    session,
    onBoxesCommitted: (ev) => {
      if (ev.instanceId === 'f' && ev.kind === 'field' && !remarked) {
        remarked = true;
        sch.markStyleChange('f', { kind: 'field' });
      }
    },
  });
  reg(sch, 'f');
  sch.markStyleChange('f', { kind: 'field' });
  sch.flush();
  assert.equal(remarked, true);
  // 无 epoch 守卫（或先清脏后发提交）时，回调里的重标脏会被清位吞掉，skips 只有 1。
  assert.equal(sch.metrics.fieldOnlySkips, 2);
  const r = sch.getInstance('f');
  assert.equal(r.dirtyLevel, DIRTY_CLEAN);
  assert.equal(r.faulted, false);
  assert.equal(sch.fieldQueue.size, 0);
  assert.equal(sch.layoutQueue.size, 0);
  assert.equal(session.calls.delta.length, 0);
});

test('M1083 同实例 GEOM 在自身 geom 提交回调中重标脏：新脏同轮重处理、清干净', () => {
  const session = makeSession();
  let sch;
  let remarked = false;
  sch = new LayoutScheduler({
    session,
    onBoxesCommitted: (ev) => {
      if (ev.instanceId === 'g' && ev.kind === 'geom' && !remarked) {
        remarked = true;
        sch.markStyleChange('g', { kind: 'geom' });
      }
    },
  });
  reg(sch, 'g');
  sch.markStyleChange('g', { kind: 'geom' });
  sch.flush();
  assert.equal(remarked, true);
  assert.equal(sch.metrics.geomOnlySkips, 2);
  const r = sch.getInstance('g');
  assert.equal(r.dirtyLevel, DIRTY_CLEAN);
  assert.equal(r.faulted, false);
  assert.equal(sch.geomQueue.size, 0);
  assert.equal(sch.layoutQueue.size, 0);
  assert.equal(session.calls.delta.length, 0);
});

test('M1083 lastCommitObserverError：构造即 null、resetMetrics 清调度器与每记录字段、计数归零', () => {
  const session = makeSession();
  const sch = new LayoutScheduler({
    session,
    onBoxesCommitted: () => { throw new Error('obs boom'); },
  });
  assert.equal(sch.lastCommitObserverError, null);
  reg(sch, 'A');
  sch.markLayout('A', [{ tag: 'A' }]);
  sch.flush();
  assert.ok(sch.lastCommitObserverError instanceof Error);
  assert.equal(sch.metrics.commitObserverErrors, 1);
  assert.ok(sch.getInstance('A')._lastCommitObserverError instanceof Error);
  sch.resetMetrics();
  assert.equal(sch.lastCommitObserverError, null);
  assert.equal(sch.getInstance('A')._lastCommitObserverError, null);
  assert.equal(sch.metrics.commitObserverErrors, 0);
});

test('M1083 FIELD+GEOM 同批各消费一次且清干净（§fieldItems/geomItems 分离契约）', () => {
  const session = makeSession();
  const sch = new LayoutScheduler({ session });
  reg(sch, 'x');
  sch.markStyleChange('x', { kind: 'geom' });
  sch.markStyleChange('x', { kind: 'field' });
  sch.flush();
  const r = sch.getInstance('x');
  assert.equal(r.dirtyLevel, DIRTY_CLEAN);
  assert.equal(sch.metrics.fieldOnlySkips, 1);
  assert.equal(sch.metrics.geomOnlySkips, 1);
  assert.equal(sch.fieldQueue.size, 0);
  assert.equal(sch.geomQueue.size, 0);
  assert.equal(session.calls.delta.length, 0);
});
