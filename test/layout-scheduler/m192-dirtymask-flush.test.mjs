import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LayoutScheduler,
  DIRTY_CLEAN,
  DIRTY_GEOM,
  DIRTY_LAYOUT,
} from '../../src/layout-scheduler/scheduler.mjs';

function makeSession(deltaHandler, fullHandler) {
  const calls = { delta: [], full: [] };
  return {
    calls,
    get kernelStepCount() { return calls.delta.length + calls.full.length; },
    sendDelta(ops) {
      calls.delta.push(ops);
      return deltaHandler ? deltaHandler(ops) : { status: 0, boxesSoA: [1, 2, 30, 40] };
    },
    sendFull(desc) {
      calls.full.push(desc);
      return fullHandler ? fullHandler(desc) : { status: 0, boxesSoA: [1, 2, 30, 40] };
    },
  };
}

function add(scheduler, id, extra = {}) {
  return scheduler.registerInstance(Object.assign({
    instanceId: id,
    relativeRects: [0, 0, 50, 20],
    originX: 0,
    originY: 0,
    cbW: 200,
    cbH: 200,
    textAdvancesKey: 'a',
    metricsRev: 1,
    rootPx: 16,
    nodeIds: [101],
  }, extra));
}

test('M192-1 late parent registration invalidates existing descendants (0 kernel calls)', () => {
  const session = makeSession();
  const scheduler = new LayoutScheduler({ session });
  add(scheduler, 'child', { parentInstanceId: 'lateParent', originX: 1, originY: 2, relativeRects: [3, 4, 50, 20] });
  add(scheduler, 'grandchild', { parentInstanceId: 'child', originX: 10, originY: 20, relativeRects: [0, 0, 5, 5] });
  assert.deepEqual({ ...scheduler.getRect('child') }, { x: 4, y: 6, w: 50, h: 20 });

  add(scheduler, 'lateParent', { originX: 100, originY: 200, relativeRects: [0, 0, 300, 300] });
  assert.equal(scheduler.getInstance('child').depth, 1);
  assert.equal(scheduler.getInstance('grandchild').depth, 2);
  assert.equal(scheduler.getInstance('child').originDirty, true, '晚注册父实例须使既有子孙 origin 失效');
  assert.equal(scheduler.getInstance('child').dirtyLevel, DIRTY_CLEAN, '纯平移失效不升级 LAYOUT');
  assert.deepEqual({ ...scheduler.getRect('child') }, { x: 104, y: 206, w: 50, h: 20 });
  assert.deepEqual({ ...scheduler.getRect('grandchild') }, { x: 111, y: 222, w: 5, h: 5 });
  assert.equal(session.calls.delta.length, 0);
  assert.equal(session.calls.full.length, 0);
});

test('M192-2 unregistering a parent invalidates descendants instead of leaving stale absolutes', () => {
  const session = makeSession();
  const scheduler = new LayoutScheduler({ session });
  add(scheduler, 'parent', { originX: 100, originY: 200, relativeRects: [0, 0, 300, 300] });
  add(scheduler, 'child', { parentInstanceId: 'parent', originX: 1, originY: 2, relativeRects: [3, 4, 50, 20] });
  add(scheduler, 'grandchild', { parentInstanceId: 'child', originX: 10, originY: 20, relativeRects: [0, 0, 5, 5] });
  assert.deepEqual({ ...scheduler.getRect('grandchild') }, { x: 111, y: 222, w: 5, h: 5 });

  scheduler.unregisterInstance('parent');
  assert.equal(scheduler.getInstance('child').originDirty, true);
  assert.deepEqual({ ...scheduler.getRect('child') }, { x: 4, y: 6, w: 50, h: 20 }, '父注销后子绝对盒按缺失祖先（0 origin）重算，不保留陈旧值');
  assert.deepEqual({ ...scheduler.getRect('grandchild') }, { x: 11, y: 22, w: 5, h: 5 });
  assert.equal(session.calls.delta.length, 0);
  assert.equal(session.calls.full.length, 0);
});

test('M192-3 explicit flush commits origin of an unresolved-layout record without consuming its retry', () => {
  let allowBoxes = false;
  const session = makeSession(
    () => (allowBoxes ? { status: 0, boxesSoA: [10, 10, 30, 40] } : { status: 0 }),
    () => ({ status: 0, boxesSoA: [1, 2, 30, 40] }),
  );
  const scheduler = new LayoutScheduler({ session });
  add(scheduler, 'x');
  scheduler.markLayout('x', [{ op: 1 }]);
  scheduler.flush();
  const rec = scheduler.getInstance('x');
  assert.equal(rec.needsLayoutRetry, true);
  assert.equal(rec.dirtyLevel, DIRTY_LAYOUT);

  scheduler.setOrigin('x', 7, 8);
  const deltaBefore = session.calls.delta.length;
  const fullBefore = session.calls.full.length;
  scheduler.flush('explicit-origin-only');
  assert.equal(session.calls.delta.length, deltaBefore, '显式 flush 不得在本轮重试未解决布局');
  assert.equal(session.calls.full.length, fullBefore);
  assert.equal(rec.originDirty, false, '纯 origin 平移必须在显式 flush 中提交，不得被待重试 LAYOUT 位饿死');
  assert.equal(rec.needsLayoutRetry, true, 'LAYOUT 待重试标记保留');
  assert.equal(rec.dirtyLevel, DIRTY_LAYOUT);
  assert.equal(scheduler.metrics.originOnlyFlushes, 1);

  const r = scheduler.getRect('x');
  assert.deepEqual({ ...r }, { x: 8, y: 10, w: 30, h: 40 }, '几何读经局部 Full 受控重试一次并拿到新盒');
  assert.equal(session.calls.full.length, fullBefore + 1);
  assert.equal(rec.dirtyLevel, DIRTY_CLEAN);
  assert.equal(rec.needsLayoutRetry, false);
});

test('M192-4 non-finite context fields are rejected atomically (record untouched)', () => {
  const scheduler = new LayoutScheduler({ session: makeSession() });
  add(scheduler, 'x');
  const rec = scheduler.getInstance('x');
  const snapshot = {
    cbW: rec.cbW, cbH: rec.cbH, rootPx: rec.rootPx,
    dirtyMask: rec.dirtyMask, dirtyEpoch: rec.dirtyEpoch, generation: rec.generation,
  };

  assert.throws(() => scheduler.markStyleChange('x', { kind: 'layout', cbW: NaN }), TypeError);
  assert.throws(() => scheduler.markStyleChange('x', { kind: 'layout', rootPx: Infinity }), TypeError);
  assert.throws(() => scheduler.markStyleChange('x', { kind: 'layout', context: { cbH: NaN } }), TypeError);
  assert.throws(() => scheduler.markStyleChange('x', { kind: 'layout', patch: { cbW: -Infinity } }), TypeError);
  assert.throws(() => scheduler.setDependencies('x', { cbH: NaN }), TypeError);
  assert.throws(() => scheduler.registerInstance({
    instanceId: 'badRoot', relativeRects: [0, 0, 10, 10], rootPx: NaN,
  }), TypeError);

  assert.equal(rec.cbW, snapshot.cbW);
  assert.equal(rec.cbH, snapshot.cbH);
  assert.equal(rec.rootPx, snapshot.rootPx);
  assert.equal(rec.dirtyMask, snapshot.dirtyMask, '非法输入不得产生任何脏标');
  assert.equal(rec.dirtyEpoch, snapshot.dirtyEpoch);
  assert.equal(rec.generation, snapshot.generation);
  assert.throws(() => scheduler.getInstance('badRoot'), /unknown instanceId/);
});

test('M192-5 registerInstance rejects non-finite rect components and duplicate nodeIds without phantom records', () => {
  const scheduler = new LayoutScheduler({ session: makeSession() });
  assert.throws(() => add(scheduler, 'nanRect', { relativeRects: [0, 0, NaN, 20] }), TypeError);
  assert.throws(() => add(scheduler, 'infRect', { relativeRects: [0, 0, 10, Infinity] }), TypeError);
  assert.throws(() => add(scheduler, 'objRect', { relativeRects: { rect: [[0, 0, NaN, 20]] } }), TypeError);
  assert.throws(() => add(scheduler, 'dupNodes', { nodeIds: [101, 101] }), TypeError);
  assert.throws(() => add(scheduler, 'nullNode', { nodeIds: [101, null] }), TypeError);
  for (const id of ['nanRect', 'infRect', 'objRect', 'dupNodes', 'nullNode']) {
    assert.throws(() => scheduler.getInstance(id), /unknown instanceId/, id);
  }
  add(scheduler, 'okNodes', { nodeIds: [101, 102], relativeRects: [0, 0, 10, 10, 5, 5, 10, 10] });
  assert.deepEqual(scheduler.getInstance('okNodes').nodeIds, [101, 102]);
});

test('M192-6 constructor budgets reject invalid values honestly and keep defaults when omitted', () => {
  const session = makeSession();
  const fallback = new LayoutScheduler({ session });
  assert.equal(fallback.maxFlushIterations, 8);
  assert.equal(fallback.l3WindowMs, 1000);
  assert.equal(fallback.l3MaxFallbacks, 5);

  for (const opts of [
    { maxFlushIterations: 0 },
    { maxFlushIterations: -1 },
    { maxFlushIterations: 1.5 },
    { maxFlushIterations: '3' },
    { l3WindowMs: -5 },
    { l3WindowMs: NaN },
    { l3MaxFallbacks: 0 },
    { l3MaxFallbacks: 2.5 },
  ]) {
    assert.throws(
      () => new LayoutScheduler(Object.assign({ session }, opts)),
      TypeError,
      JSON.stringify(opts),
    );
  }

  const custom = new LayoutScheduler({ session, maxFlushIterations: 3, l3WindowMs: 0, l3MaxFallbacks: 1 });
  assert.equal(custom.maxFlushIterations, 3);
  assert.equal(custom.l3WindowMs, 0);
  assert.equal(custom.l3MaxFallbacks, 1);
});

test('M192-7 markLayout() without ops preserves pending ops on a healthy record, clears poison on a faulted one', () => {
  const session = makeSession(() => ({ status: 0, boxesSoA: [9, 9, 30, 40] }));
  const scheduler = new LayoutScheduler({ session });
  add(scheduler, 'x');
  scheduler.markLayout('x', [{ tag: 'first' }]);
  scheduler.markLayout('x');
  scheduler.flush();
  assert.deepEqual(session.calls.delta[0], [{ tag: 'first' }], '空参 markLayout 不得丢弃已累积的待发 ops');
  assert.equal(scheduler.getInstance('x').dirtyLevel, DIRTY_CLEAN);

  let fail = true;
  const session2 = makeSession(() => {
    if (fail) {
      const err = new Error('custom boom');
      err.code = 'CUSTOM_FAULT';
      throw err;
    }
    return { status: 0, boxesSoA: [3, 3, 30, 40] };
  });
  const s2 = new LayoutScheduler({ session: session2 });
  add(s2, 'y');
  s2.markLayout('y', [{ tag: 'poison' }]);
  assert.throws(() => s2.flush(), /custom boom/);
  assert.equal(s2.getInstance('y').faulted, true);
  s2.markLayout('y');
  assert.equal(s2.getInstance('y').pendingDeltaOps.length, 0, 'faulted 后空参 markLayout 仍清毒 ops（M140/R 恢复语义）');
  fail = false;
  s2.flush();
  assert.equal(session2.calls.full.length, 1, '清毒后走局部 Full 恢复，不重放毒 ops');
  assert.equal(s2.getInstance('y').dirtyLevel, DIRTY_CLEAN);
});

test('M192-8 allowReplace discards the replaced record stale queue entries', () => {
  const session = makeSession(() => ({ status: 0, boxesSoA: [7, 7, 30, 40] }));
  const scheduler = new LayoutScheduler({ session });
  add(scheduler, 'x');
  scheduler.markLayout('x', [{ tag: 'old' }]);
  scheduler.setOrigin('x', 5, 5);

  add(scheduler, 'x', { allowReplace: true, relativeRects: [0, 0, 60, 25] });
  const cur = scheduler.getInstance('x');
  assert.equal(cur.dirtyLevel, DIRTY_CLEAN);
  assert.equal(scheduler.layoutQueue.has('x'), false, '替换后新记录不得继承旧 layout 队列项');
  assert.equal(scheduler.originQueue.has('x'), false, '替换后新记录不得继承旧 origin 队列项');

  scheduler.flush();
  assert.equal(session.calls.delta.length, 0);
  assert.equal(session.calls.full.length, 0);
  assert.equal(scheduler.metrics.originOnlyFlushes, 0);
});

test('M192-10 float32-overflowing finite doubles are rejected on every rect/origin ingress', () => {
  const scheduler = new LayoutScheduler({ session: makeSession() });
  // 1e39 is a finite JS double but overflows float32 to Infinity on conversion.
  assert.throws(() => add(scheduler, 'flatPos', { relativeRects: [0, 0, 1e39, 1] }), TypeError);
  assert.throws(() => add(scheduler, 'flatNeg', { relativeRects: [0, 0, -1e39, 1] }), TypeError);
  assert.throws(() => add(scheduler, 'flatTyped', { relativeRects: Float64Array.from([0, 0, 1e39, 1]) }), TypeError);
  assert.throws(() => add(scheduler, 'objPos', { relativeRects: { rect: [[0, 0, 1e39, 1]] } }), TypeError);
  assert.throws(() => add(scheduler, 'originBig', { originX: 1e39 }), TypeError);
  assert.throws(() => add(scheduler, 'originBigY', { originY: -1e39 }), TypeError);
  for (const id of ['flatPos', 'flatNeg', 'flatTyped', 'objPos', 'originBig', 'originBigY']) {
    assert.throws(() => scheduler.getInstance(id), /unknown instanceId/, id);
  }

  // Largest finite float32 magnitudes remain accepted.
  add(scheduler, 'maxFinite', { relativeRects: [0, 0, 3.4028235e38, 1], originX: 3.4028235e38 });
  assert.equal(Number.isFinite(scheduler.getInstance('maxFinite').relativeRects[2]), true);
  assert.equal(Number.isFinite(scheduler.getInstance('maxFinite').originX), true);

  // setOrigin overflow is rejected atomically: origin and epochs untouched.
  add(scheduler, 'x');
  const rec = scheduler.getInstance('x');
  const before = { x: rec.originX, y: rec.originY, epoch: rec.dirtyEpoch, originDirty: rec.originDirty };
  assert.throws(() => scheduler.setOrigin('x', 1e39, 0), TypeError);
  assert.throws(() => scheduler.setOrigin('x', 0, -1e39), TypeError);
  assert.equal(rec.originX, before.x);
  assert.equal(rec.originY, before.y);
  assert.equal(rec.dirtyEpoch, before.epoch);
  assert.equal(rec.originDirty, before.originDirty);

  // Kernel response carrying an overflowing box must not commit Infinity absolutes.
  const badSession = makeSession(() => ({ status: 0, boxesSoA: [0, 0, 1e39, 1] }));
  const s2 = new LayoutScheduler({ session: badSession });
  add(s2, 'resp');
  s2.markLayout('resp', [{ tag: 'x' }]);
  assert.throws(() => s2.flush(), TypeError);
  const resp = s2.getInstance('resp');
  assert.equal(resp.dirtyLevel, DIRTY_LAYOUT, '溢出响应不得清脏，记录保持待重试');
  assert.equal(Number.isFinite(resp.absoluteRects[2]), true, 'absoluteRects 不得写入 Infinity');
});

test('M192-11 failed allowReplace rolls back to the previous record and its queues', () => {
  const session = makeSession(() => ({ status: 0, boxesSoA: [7, 7, 30, 40] }));
  const scheduler = new LayoutScheduler({ session });
  add(scheduler, 'A', { parentInstanceId: 'B' });
  add(scheduler, 'B');
  scheduler.markLayout('B', [{ tag: 'keepme' }]);
  scheduler.setOrigin('B', 5, 5);
  const prev = scheduler.getInstance('B');
  assert.equal(scheduler.layoutQueue.has('B'), true);
  assert.equal(scheduler.originQueue.has('B'), true);

  assert.throws(
    () => add(scheduler, 'B', { parentInstanceId: 'A', allowReplace: true }),
    /parent cycle/,
  );

  const cur = scheduler.getInstance('B');
  assert.equal(cur, prev, '替换失败须保留旧记录对象本身');
  assert.equal(cur.generation, 1);
  assert.equal(cur.dirtyLevel, DIRTY_LAYOUT, '旧记录脏位不得因失败替换丢失');
  assert.equal(scheduler.layoutQueue.has('B'), true, '失败替换须恢复旧 layout 队列项');
  assert.equal(scheduler.originQueue.has('B'), true, '失败替换须恢复旧 origin 队列项');
  assert.equal(scheduler.getInstance('A').depth, 1, '深度在回滚后仍一致');
  assert.equal(cur.depth, 0);

  // The preserved record still flushes its pending state normally.
  scheduler.flush();
  assert.equal(session.calls.delta.length, 1);
  assert.deepEqual(session.calls.delta[0], [{ tag: 'keepme' }]);
  assert.equal(cur.dirtyLevel, DIRTY_CLEAN);
});

test('M192-12 kernel responses in every box shape are revalidated before any record write', () => {
  const shapes = [
    ['boxesSoA Float32Array overflow', { status: 0, boxesSoA: Float32Array.from([0, 0, 1e39, 1]) }],
    ['object SoA boxRect Float64 overflow', { status: 0, boxesSoA: { boxRect: Float64Array.from([0, 0, 1e39, 1]), boxIds: [101] } }],
    ['object SoA boxRect Float32 Infinity', { status: 0, boxesSoA: { boxRect: Float32Array.from([0, 0, Infinity, 1]), boxIds: [101] } }],
    ['object SoA boxRect Float64 NaN', { status: 0, boxesSoA: { boxRect: Float64Array.from([0, 0, NaN, 1]), boxIds: [101] } }],
    ['object SoA boxRect plain NaN', { status: 0, boxesSoA: { boxRect: [0, 0, NaN, 1], boxIds: [101] } }],
    ['boxes array overflow', { status: 0, boxes: [{ id: 101, rect: [0, 0, 1e39, 1] }] }],
    ['boxes array NaN', { status: 0, boxes: [{ id: 101, rect: [0, 0, NaN, 1] }] }],
  ];
  for (const [name, response] of shapes) {
    const session = makeSession(() => response);
    const scheduler = new LayoutScheduler({ session });
    add(scheduler, 'x');
    const rec = scheduler.getInstance('x');
    const beforeRel = Array.from(rec.relativeRects);
    const beforeAbs = Array.from(rec.absoluteRects);
    scheduler.markLayout('x', [{ tag: 'x' }]);
    assert.throws(() => scheduler.flush(), TypeError, name);
    assert.equal(rec.dirtyLevel, DIRTY_LAYOUT, name);
    assert.deepEqual(Array.from(rec.relativeRects), beforeRel, name);
    assert.deepEqual(Array.from(rec.absoluteRects), beforeAbs, name);
  }
});

test('M192-13 caller Float32Array inputs are copied on register and kernel responses', () => {
  const scheduler = new LayoutScheduler({ session: makeSession() });
  const reg = new Float32Array([0, 0, 50, 20]);
  add(scheduler, 'regAlias', { relativeRects: reg });
  const registered = scheduler.getInstance('regAlias');
  reg[2] = 999;
  assert.equal(registered.relativeRects[2], 50, '注册后修改调用方 Float32Array 不得回流');
  reg[2] = Infinity;
  assert.equal(registered.relativeRects[2], 50);

  const respArr = new Float32Array([1, 2, 30, 40]);
  const session = makeSession(() => ({ status: 0, boxesSoA: respArr }));
  const s2 = new LayoutScheduler({ session });
  add(s2, 'respAlias');
  s2.markLayout('respAlias', [{ tag: 'x' }]);
  s2.flush();
  const respRec = s2.getInstance('respAlias');
  assert.equal(respRec.relativeRects[2], 30);
  respArr[2] = 999;
  assert.equal(respRec.relativeRects[2], 30, '修改内核响应的 Float32Array 不得回流到记录');
});

test('M192-14 register absolute-overflow rejects without ghost and rolls back allowReplace', () => {
  const MAX = Math.fround(3e38);
  const scheduler = new LayoutScheduler({ session: makeSession() });
  add(scheduler, 'p', { originX: MAX, originY: 0 });
  const parentRec = scheduler.getInstance('p');
  assert.throws(
    () => add(scheduler, 'c', { parentInstanceId: 'p', originX: MAX, originY: 0 }),
    TypeError,
    'parent-chain origin sum overflow must reject registration',
  );
  assert.equal(scheduler.getInstance('p'), parentRec, 'parent record untouched');
  assert.throws(() => scheduler.getInstance('c'), /unknown instanceId/, 'overflowed registration must not leave a ghost record');

  const s2 = new LayoutScheduler({ session: makeSession() });
  add(s2, 'x');
  const old = s2.getInstance('x');
  const oldRel = Array.from(old.relativeRects);
  const oldAbs = Array.from(old.absoluteRects);
  assert.throws(
    () => s2.registerInstance({
      instanceId: 'x', allowReplace: true, relativeRects: [3e38, 0, 10, 10],
      originX: 3e38, originY: 0, cbW: 200, cbH: 200,
      textAdvancesKey: 'a', metricsRev: 1, rootPx: 16, nodeIds: [101],
    }),
    TypeError,
    'replacement whose absolutes overflow must reject',
  );
  assert.equal(s2.getInstance('x'), old, 'failed allowReplace keeps the previous record object');
  assert.deepEqual(Array.from(old.relativeRects), oldRel);
  assert.deepEqual(Array.from(old.absoluteRects), oldAbs);
  assert.equal(old.dirtyLevel, DIRTY_CLEAN);
});

test('M192-15 kernel absolute-overflow and origin-overflow flushes keep prior boxes and dirty state', () => {
  // Kernel returns finite components, but relative + origin overflows float32.
  const response = { status: 0, boxesSoA: [3e38, 0, 10, 10] };
  let fail = true;
  const session = makeSession(() => (fail ? response : { status: 0, boxesSoA: [1, 2, 30, 40] }));
  const scheduler = new LayoutScheduler({ session });
  add(scheduler, 'x', { originX: 3e38, originY: 0 });
  const rec = scheduler.getInstance('x');
  const beforeRel = Array.from(rec.relativeRects);
  const beforeAbs = Array.from(rec.absoluteRects);
  scheduler.markLayout('x', [{ tag: 'x' }]);
  assert.throws(() => scheduler.flush(), TypeError, 'kernel box absolute overflow must throw');
  assert.equal(rec.dirtyLevel, DIRTY_LAYOUT, 'LAYOUT bit retained after overflow');
  assert.deepEqual(Array.from(rec.relativeRects), beforeRel, 'relative boxes unchanged after overflow');
  assert.deepEqual(Array.from(rec.absoluteRects), beforeAbs, 'absolute boxes unchanged after overflow');
  fail = false;
  scheduler.retryFaulted('x');
  scheduler.flush();
  assert.equal(rec.dirtyLevel, DIRTY_CLEAN, 'record recovers after a finite response');
  assert.deepEqual(Array.from(rec.relativeRects), [1, 2, 30, 40]);

  // Origin-only commit: setOrigin is fround-finite, but rel + origin overflows.
  const s2 = new LayoutScheduler({ session: makeSession() });
  add(s2, 'y', { relativeRects: [3e38, 0, 10, 10] });
  const y = s2.getInstance('y');
  const yAbs = Array.from(y.absoluteRects);
  assert.equal(s2.setOrigin('y', 3e38, 0), true);
  assert.equal(y.originDirty, true);
  assert.ok(s2.originQueue.has('y'), 'uncommitted origin is queued');
  assert.throws(() => s2.flush('origin-overflow'), TypeError, 'origin absolute overflow must throw');
  assert.equal(y.originDirty, true, 'origin stays uncommitted after overflow throw');
  assert.ok(s2.originQueue.has('y'), 'origin item stays queued for retry');
  assert.deepEqual(Array.from(y.absoluteRects), yAbs, 'absolute boxes unchanged after origin overflow');
});

test('M192-9 raw dirty level 4 without ops still resolves via local Full (R1 non-regression)', () => {
  const session = makeSession();
  const scheduler = new LayoutScheduler({ session });
  add(scheduler, 'x');
  assert.equal(scheduler.markDirty('x', 4), DIRTY_LAYOUT);
  scheduler.flush();
  assert.equal(session.calls.full.length, 1);
  assert.equal(session.calls.delta.length, 0);
  assert.equal(scheduler.getInstance('x').dirtyLevel, DIRTY_CLEAN);
  assert.equal(scheduler.getInstance('x').needsLayoutRetry, false);
});
