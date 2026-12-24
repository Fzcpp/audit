import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createLayoutScheduler } from '../../src/layout-scheduler/scheduler.mjs';
import { coalesceWrites } from '../../src/reconcile/reconcile.mjs';
import {
  createSyncReadGuard,
  GUARDED_GEOMETRY_NAMES,
  GEOMETRY_METHOD_NAMES,
  GEOMETRY_PROP_NAMES,
} from '../../src/event-geometry/sync-read-guard.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const srcDir = resolve(here, '..', '..', 'src', 'event-geometry');

function makeSession(opts = {}) {
  const calls = { delta: [], full: [] };
  let kernelSteps = 0;
  const state = { width: 100, height: 40, x: 0, y: 0 };
  const session = {
    calls,
    state,
    get kernelStepCount() { return kernelSteps; },
    sendDelta(ops) {
      calls.delta.push(ops);
      kernelSteps += 1;
      if (opts.onDelta) {
        const r = opts.onDelta(ops, calls.delta.length, state);
        if (r) return r;
      }
      return { status: 0, boxesSoA: Float32Array.of(state.x, state.y, state.width, state.height) };
    },
    sendFull(desc) {
      calls.full.push(desc);
      kernelSteps += 1;
      if (opts.onFull) {
        const r = opts.onFull(desc, calls.full.length, state);
        if (r) return r;
      }
      return { status: 0, boxesSoA: Float32Array.of(state.x, state.y, state.width, state.height) };
    },
  };
  return session;
}

function makeSchedulerWithInstance(session = makeSession(), extra = {}) {
  const scheduler = createLayoutScheduler({ session, ...extra });
  scheduler.registerInstance({
    instanceId: 'inst-1',
    templateId: 'flash-box',
    relativeRects: [0, 0, 100, 40],
    originX: 10,
    originY: 20,
    width: 100,
    height: 40,
    cbW: 390,
    cbH: 844,
    textAdvancesKey: 'adv-0',
    metricsRev: 1,
    rootPx: 16,
  });
  return { scheduler, session };
}

function makeShell(id = 'inst-1', tagName = 'DIV') {
  return {
    tagName,
    nodeType: 1,
    instanceId: id,
    style: {},
    attrs: {},
    _listeners: new Map(),
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    },
  };
}

function writeLayout(scheduler, styleId, extra = {}) {
  scheduler.markStyleChange('inst-1', Object.assign({
    kind: 'layout',
    ops: [{ op: 0x05, nodeId: 101, styleId }],
  }, extra));
}

test('runtime event-geometry sources are browser-safe pure ESM with LF endings and no forbidden constructs', () => {
  const files = readdirSync(srcDir).filter((f) => f.endsWith('.mjs')).sort();
  assert.deepEqual(files, ['pointer-routing.mjs', 'sync-read-guard.mjs']);
  for (const file of files) {
    const raw = readFileSync(join(srcDir, file), 'utf8');
    assert.equal(raw.includes('\r'), false, `${file} must use LF line endings without CR`);
    const text = raw.replace(/\r\n?/g, '\n');
    assert.doesNotMatch(text, /(?:from|import)\s*['"]node:/, `${file} must not import node builtins`);
    assert.doesNotMatch(text, /(?:from|import)\s*['"][^'"]*dom-bridge/, `${file} must not import src/dom-bridge`);
    assert.doesNotMatch(text, /(?:^|[^\w$])eval\s*\(/, `${file} must not contain eval calls`);
    assert.doesNotMatch(text, /new\s+Function\b/, `${file} must not use Function constructor`);
    assert.doesNotMatch(text, /\brequire\s*\(/, `${file} must not use CommonJS require`);
    assert.doesNotMatch(text, /TextEncoder|TextDecoder/, `${file} must not depend on native text encoders`);
  }
});

test('① 真实 LayoutScheduler + guard 写→读→写→读 两轮 sendDelta 严格为 2，干净读 0 额外 flush', () => {
  const session = makeSession({
    onDelta(ops, count, state) {
      const last = ops[ops.length - 1];
      state.width = last.styleId === 11 ? 120 : 140;
      return { status: 0, boxesSoA: Float32Array.of(state.x, state.y, state.width, state.height) };
    },
  });
  const { scheduler } = makeSchedulerWithInstance(session);
  const guard = createSyncReadGuard({ scheduler });
  const el = makeShell();

  writeLayout(scheduler, 11);
  const w1 = guard.offsetWidth(el);
  assert.equal(w1, 120);
  assert.equal(session.calls.delta.length, 1, '第一次写后读立即 flush 一次 sendDelta');

  writeLayout(scheduler, 22);
  const w2 = guard.offsetWidth(el);
  assert.equal(w2, 140);
  assert.equal(session.calls.delta.length, 2, '第二次写后读再 flush 一次 sendDelta，不与上一次合并成 1 次');
  assert.equal(guard.syncFlushCount, 2);
  assert.equal(scheduler.metrics.syncFlushCount, 2, 'scheduler 侧 syncFlushCount 同步记录，未因 guard 先 flush 而丢失');
  assert.equal(guard.reason, 'geometry-read');
  assert.equal(scheduler.metrics.lastSyncFlushReason, 'geometry-read');
  assert.equal(guard.cleanReadHits, 0);

  const flushCallsBefore = scheduler.flushCalls;
  const rect = guard.getBoundingClientRect(el);
  assert.equal(rect.width, 140);
  assert.equal(rect.w, 140);
  assert.equal(rect.left, 10);
  assert.equal(rect.top, 20);
  assert.equal(rect.right, 150);
  assert.equal(rect.bottom, 60);

  guard.offsetWidth(el);
  guard.offsetHeight(el);
  guard.clientWidth(el);
  guard.clientHeight(el);
  guard.offsetLeft(el);
  guard.offsetTop(el);
  guard.getClientRects(el);
  assert.equal(session.calls.delta.length, 2, '实例干净后重复读 0 次 sendDelta');
  assert.equal(scheduler.flushCalls, flushCallsBefore, '干净读 0 次额外 scheduler.flush');
  assert.equal(guard.syncFlushCount, 2);
  assert.equal(guard.cleanReadHits, 8, '8 次干净读全部记录 cleanReadHits');
});

test('①b 100 次连续脏写→读（含 beginBatch 批处理窗口内）每次读都先 flush，不被批处理吞掉', () => {
  let flushSeq = 0;
  const session = makeSession({
    onDelta(ops, count, state) {
      flushSeq += 1;
      state.width = 100 + flushSeq;
      return { status: 0, boxesSoA: Float32Array.of(0, 0, state.width, 40) };
    },
  });
  const { scheduler } = makeSchedulerWithInstance(session);
  const guard = createSyncReadGuard({ scheduler });
  const el = makeShell();

  scheduler.beginBatch();
  for (let i = 0; i < 100; i += 1) {
    writeLayout(scheduler, 1000 + i);
    const beforeDelta = session.calls.delta.length;
    const w = guard.offsetWidth(el);
    assert.equal(session.calls.delta.length, beforeDelta + 1, `第 ${i + 1} 次读前必须已完成真实 sendDelta`);
    assert.equal(w, 101 + i, '读回的几何反映本次写入后的最新结果');
  }
  assert.equal(session.calls.delta.length, 100);
  assert.equal(guard.syncFlushCount, 100);
  assert.equal(guard.cleanReadHits, 0);
  assert.equal(scheduler.metrics.syncFlushCount, 100);

  scheduler.endBatch({ flush: false });
  assert.equal(session.calls.delta.length, 100, 'endBatch(flush:false) 不再补发已读过的写');

  // 连续交替「写 class/style → 读 offsetWidth → 再写 class/style」（clash-royale void flashEl.offsetWidth）
  const writesAndReads = [];
  scheduler.beginBatch();
  for (let i = 0; i < 5; i += 1) {
    writeLayout(scheduler, 5000 + i);
    writesAndReads.push({ phase: 'write', i });
    const val = guard.offsetWidth(el);
    writesAndReads.push({ phase: 'read', i, val, deltaCount: session.calls.delta.length });
  }
  scheduler.endBatch({ flush: false });
  for (let i = 0; i < 5; i += 1) {
    const entry = writesAndReads.find((e) => e.phase === 'read' && e.i === i);
    assert.equal(entry.deltaCount, 100 + i + 1);
  }
});

test('①c dirtyLevel >= GEOM、未提交 origin、祖先未提交 origin、批处理 pending 都先 flush，FIELD-only 直读缓存', () => {
  const session = makeSession();
  const scheduler = createLayoutScheduler({ session });
  scheduler.registerInstance({ instanceId: 'parent', relativeRects: [0, 0, 200, 200], originX: 10, originY: 10 });
  scheduler.registerInstance({ instanceId: 'child', parentInstanceId: 'parent', relativeRects: [5, 5, 80, 30], originX: 0, originY: 0 });
  const guard = createSyncReadGuard({ scheduler });

  guard.offsetWidth('child');
  assert.equal(guard.cleanReadHits, 1);
  assert.equal(guard.syncFlushCount, 0);

  scheduler.markStyleChange('child', { kind: 'field' });
  assert.equal(guard.clientWidth('child'), 80, 'FIELD 脏只影响绘制字段，几何直读缓存');
  assert.equal(guard.syncFlushCount, 0);

  scheduler.markStyleChange('child', { kind: 'geom' });
  assert.equal(scheduler.getInstance('child').dirtyLevel, 2);
  guard.offsetHeight('child');
  assert.equal(guard.syncFlushCount, 1, 'GEOM 脏也触发一次 geometry-read flush 清理几何队列');
  assert.equal(guard.reason, 'geometry-read');

  scheduler.setOrigin('parent', 50, 60);
  assert.equal(scheduler.getInstance('child').originDirty, false);
  const r = guard.getBoundingClientRect('child');
  assert.equal(r.x, 55, '祖先未提交 origin 在子孙读几何时先同步提交');
  assert.equal(r.y, 65);
  assert.equal(guard.syncFlushCount, 2);

  guard.read('child', 'offsetLeft');
  guard.read('child', 'offsetTop');
  guard.read('child', 'clientLeft');
  guard.read('child', 'clientTop');
  assert.equal(guard.syncFlushCount, 2, 'origin 提交后再读为干净读');
});

test('② 所有几何读取入口属性名均经过 guard（直接方法 / read / install getter / Proxy wrap 四路径一致）', () => {
  const session = makeSession({
    onDelta(ops, count, state) {
      const last = ops[ops.length - 1];
      state.width = last.styleId;
      state.height = last.styleId + 7;
      return { status: 0, boxesSoA: Float32Array.of(0, 0, state.width, state.height) };
    },
  });
  const { scheduler } = makeSchedulerWithInstance(session);
  const guard = createSyncReadGuard({ scheduler });
  const el = makeShell();

  const required = ['getBoundingClientRect', 'offsetWidth', 'offsetHeight', 'clientWidth', 'clientHeight'];
  for (const name of required) assert.ok(GUARDED_GEOMETRY_NAMES.includes(name), `${name} 在受管几何名清单中`);

  function expectFreshProp(objOrFn, name, expectedW, expectedH) {
    const out = name === 'getBoundingClientRect'
      ? (objOrFn ? objOrFn.getBoundingClientRect() : guard.getBoundingClientRect(el))
      : (objOrFn ? objOrFn[name] : guard[name](el));
    const isRect = out !== null && typeof out === 'object';
    if (isRect) {
      assert.equal(out.width, expectedW, `${name} 宽度反映最新写入`);
      assert.equal(out.height, expectedH, `${name} 高度反映最新写入`);
    } else {
      const expected = name === 'offsetWidth' || name === 'clientWidth' ? expectedW : expectedH;
      assert.equal(out, expected, `${name} 反映最新写入（宽 ${expectedW} 或高 ${expectedH}）`);
    }
  }

  for (let idx = 0; idx < required.length; idx += 1) {
    const name = required[idx];
    const styleId = 150 + idx * 10;
    writeLayout(scheduler, styleId);
    const beforeFlush = guard.syncFlushCount;
    const beforeDelta = session.calls.delta.length;
    expectFreshProp(null, name, styleId, styleId + 7);
    assert.equal(guard.syncFlushCount, beforeFlush + 1, `${name} 直接方法经过 guard 计数`);
    assert.equal(session.calls.delta.length, beforeDelta + 1);
  }

  assert.ok(GUARDED_GEOMETRY_NAMES.includes('getClientRects'));
  assert.ok(GEOMETRY_METHOD_NAMES.length === 2);
  assert.ok(GEOMETRY_PROP_NAMES.includes('offsetLeft') && GEOMETRY_PROP_NAMES.includes('offsetTop'));

  // read(target, name) 路径
  let styleSeq = 300;
  for (const name of required) {
    styleSeq += 10;
    writeLayout(scheduler, styleSeq);
    const beforeFlush = guard.syncFlushCount;
    const val = guard.read(el, name);
    const expected = name === 'getBoundingClientRect' ? styleSeq : (name === 'offsetWidth' || name === 'clientWidth' ? styleSeq : styleSeq + 7);
    assert.equal(name === 'getBoundingClientRect' ? val.width : val, expected);
    assert.equal(guard.syncFlushCount, beforeFlush + 1, `guard.read('${name}') 经过 guard`);
  }

  // install(target) 属性 getter / 方法挂载路径：真实通过 el[prop] / el.getBoundingClientRect() 触发 guard
  const cleanEl = makeShell();
  guard.install(cleanEl);
  assert.ok('offsetWidth' in cleanEl);
  const desc = Object.getOwnPropertyDescriptor(cleanEl, 'offsetWidth');
  assert.equal(typeof desc.get, 'function');

  for (const name of required) {
    styleSeq += 10;
    writeLayout(scheduler, styleSeq);
    const fb = guard.syncFlushCount;
    expectFreshProp(cleanEl, name, styleSeq, styleSeq + 7);
    assert.equal(guard.syncFlushCount, fb + 1, `挂载后 ${name} 每次脏读都触发 guard flush`);
  }

  // getClientRects 稳定数组快照 + item() 兼容
  styleSeq += 10;
  writeLayout(scheduler, styleSeq);
  const rects1 = cleanEl.getClientRects();
  assert.ok(Array.isArray(rects1), 'getClientRects 返回真实数组');
  assert.equal(rects1.length, 1);
  assert.equal(rects1.item(0).width, styleSeq);
  assert.equal(rects1.item(99), null);
  styleSeq += 10;
  writeLayout(scheduler, styleSeq);
  const rects2 = cleanEl.getClientRects();
  assert.notEqual(rects1, rects2);
  assert.notEqual(rects1[0], rects2[0]);
  assert.equal(rects1[0].width, styleSeq - 10, '先前返回的数组快照不随后续布局改变');
  assert.equal(rects2[0].width, styleSeq);

  // Proxy wrap 路径
  const rawShell = makeShell('inst-1');
  const proxied = guard.wrap(rawShell);
  styleSeq += 10;
  writeLayout(scheduler, styleSeq);
  const fp = guard.syncFlushCount;
  assert.equal(proxied.offsetWidth, styleSeq);
  assert.equal(guard.syncFlushCount, fp + 1);
  styleSeq += 10;
  writeLayout(scheduler, styleSeq);
  const rectProxy = proxied.getBoundingClientRect();
  assert.equal(rectProxy.width, styleSeq);
  assert.equal(guard.getBoundingClientRect(proxied).width, styleSeq);

  // 原型级 descriptors()
  class FakeUINode {
    constructor() { this.instanceId = 'inst-1'; }
  }
  Object.defineProperties(FakeUINode.prototype, guard.descriptors());
  const protoEl = new FakeUINode();
  styleSeq += 10;
  writeLayout(scheduler, styleSeq);
  const fd = guard.syncFlushCount;
  assert.equal(protoEl.offsetHeight, styleSeq + 7);
  assert.equal(guard.syncFlushCount, fd + 1, '原型 descriptors 上的 getter 也经过 guard');

  // 卸载后恢复原行为
  assert.equal(guard.uninstall(cleanEl), true);
  assert.equal(Object.prototype.hasOwnProperty.call(cleanEl, 'offsetWidth'), false);
});

test('readNativeRect / readNativeOffset / getScrollInfo / metrics 注入钩子按契约在 flush 后调用', () => {
  const calls = [];
  const session = makeSession({
    onDelta() {
      calls.push('delta');
    },
  });
  const { scheduler } = makeSchedulerWithInstance(session);
  const metricsSink = {};
  let nowVal = 100;
  const guard = createSyncReadGuard({
    scheduler,
    clock: () => { nowVal += 3; return nowVal; },
    readNativeRect(target, ctx) {
      calls.push(`rect:${ctx.api}`);
      return { left: 5, top: 6, width: scheduler.getInstance('inst-1').lastResult ? 150 : 150, height: 44 };
    },
    readNativeOffset(target, prop, ctx) {
      calls.push(`offset:${prop}`);
      return prop === 'offsetWidth' ? 152 : 44;
    },
    getScrollInfo(target, prop) {
      calls.push(`scroll:${prop}`);
      return { scrollTop: 77, top: 77 }[prop === 'scrollTop' ? 'scrollTop' : 'top'];
    },
    metrics: metricsSink,
  });

  writeLayout(scheduler, 1);
  const rect = guard.getBoundingClientRect('inst-1');
  assert.deepEqual(calls, ['delta', 'rect:getBoundingClientRect'], 'readNativeRect 必须在 scheduler flush/sendDelta 之后调用');
  assert.equal(rect.left, 5);
  assert.equal(rect.width, 150);
  assert.equal(rect.right, 155);

  writeLayout(scheduler, 2);
  calls.length = 0;
  assert.equal(guard.offsetWidth('inst-1'), 152);
  assert.deepEqual(calls, ['delta', 'offset:offsetWidth'], 'readNativeOffset 也先 flush 再读');

  writeLayout(scheduler, 3);
  calls.length = 0;
  assert.equal(guard.scrollTop('inst-1'), 77);
  assert.deepEqual(calls, ['delta', 'scroll:scrollTop'], 'scrollTop 几何屏障经 getScrollInfo 且先 flush');
  assert.equal(metricsSink.syncFlushCount, 3);
  assert.equal(metricsSink.reason, 'geometry-read');
  assert.equal(guard.lastTrigger, 'dirty-layout');
  assert.equal(guard.flushHistory.length, 3);
  assert.ok(guard.flushHistory[0].durationMs >= 0);
});

test('②b 负对照：合并到帧末一次 flush 的错误策略会吞掉中间重排（coalesceWrites 与 LayoutScheduler 双臂对比）', () => {
  const buildArm = () => {
    const session = makeSession({
      onDelta(ops, count, state) {
        const last = ops[ops.length - 1];
        // 每次 class/style 写改变布局宽度：第一轮 160，第二轮 210
        state.width = last.styleId === 1 ? 160 : (last.styleId === 2 ? 210 : 260);
        return { status: 0, boxesSoA: Float32Array.of(0, 0, state.width, 40) };
      },
    });
    const { scheduler } = makeSchedulerWithInstance(session);
    return { session, scheduler };
  };

  // 正确臂：guard 守护「写 A → 读 offsetWidth → 写 B → 读 offsetWidth」+ 已合入的 coalesceWrites（带 barrier 标记）
  const armGood = buildArm();
  const guardGood = createSyncReadGuard({ scheduler: armGood.scheduler });
  const elGood = makeShell();
  const queueGood = [];
  const observedGood = [];

  writeLayout(armGood.scheduler, 1);
  queueGood.push({ container: elGood, key: 'class', write: { styleId: 1 } });
  queueGood.push(guardGoodBarriers(guardGood, 'geometry-read'));
  observedGood.push(guardGood.offsetWidth(elGood));

  writeLayout(armGood.scheduler, 2);
  queueGood.push({ container: elGood, key: 'class', write: { styleId: 2 } });
  queueGood.push(guardGoodBarriers(guardGood, 'geometry-read'));
  observedGood.push(guardGood.offsetWidth(elGood));

  const coalescedGood = coalesceWrites(queueGood);
  assert.equal(coalescedGood.stats.batchCount, 2, 'barrier 切断合并窗口，形成两个独立提交批次');
  assert.equal(coalescedGood.stats.droppedWrites, 0, '两次中间写都不被丢弃');
  assert.deepEqual(observedGood, [160, 210], 'guard 保护下两次同步读分别读到 160 与 210');
  assert.equal(armGood.session.calls.delta.length, 2);

  // 负对照臂：错误「合并到帧末一次 flush」策略——读只直读未刷新的缓存盒、不向合并队列放 barrier
  const armBad = buildArm();
  const guardBad = createSyncReadGuard({ scheduler: armBad.scheduler });
  const elBad = makeShell();
  const queueBad = [];
  const observedBad = [];

  // 初始干净缓存盒宽度 100
  assert.equal(guardBad.offsetWidth(elBad), 100);

  writeLayout(armBad.scheduler, 1);
  queueBad.push({ container: elBad, key: 'class', write: { styleId: 1 } });
  // 错误策略：读不触发 flush，直读旧缓存盒
  observedBad.push(armBad.scheduler.getInstance('inst-1').absoluteRects[2]);

  writeLayout(armBad.scheduler, 2);
  queueBad.push({ container: elBad, key: 'class', write: { styleId: 2 } });
  observedBad.push(armBad.scheduler.getInstance('inst-1').absoluteRects[2]);

  const coalescedBad = coalesceWrites(queueBad);
  assert.equal(coalescedBad.stats.batchCount, 1, '无 barrier 时同帧写被合并成 1 个批次');
  assert.equal(coalescedBad.stats.droppedWrites, 1, '中间写被丢弃');
  assert.deepEqual(observedBad, [100, 100], '负对照中间读读到陈旧缓存几何，漏掉两次中间重排');
  armBad.scheduler.flush('frame-end');
  assert.equal(armBad.session.calls.delta.length, 1, '错误策略全帧只做了 1 次 sendDelta');
  assert.equal(guardBad.syncFlushCount, 0, '负对照全程未触发同步 geometry-read flush');
  assert.ok(observedGood[0] !== observedBad[0] || observedGood[1] !== observedBad[1]);
});

function guardGoodBarriers(guard, reason) {
  void guard;
  return { type: 'barrier', barrier: reason, reason };
}

test('非 IR 托管节点无 instanceId 时走原生读取直读，不干扰 IR scheduler flush 计数', () => {
  const { scheduler } = makeSchedulerWithInstance();
  const nativeCalls = [];
  const guard = createSyncReadGuard({
    scheduler,
    readNativeRect(target) {
      nativeCalls.push(target.id);
      return { x: 1, y: 2, width: 30, height: 15 };
    },
    readNativeOffset(target, prop) {
      return prop === 'offsetWidth' ? 31 : 16;
    },
  });
  const nativeNode = { id: 'native-btn', tagName: 'BUTTON', offsetWidth: 999 };
  assert.equal(guard.getBoundingClientRect(nativeNode).width, 30);
  assert.equal(guard.offsetWidth(nativeNode), 31);
  assert.equal(guard.cleanReadHits, 2);
  assert.equal(guard.syncFlushCount, 0);
  assert.equal(scheduler.flushCalls, 0);
  assert.deepEqual(nativeCalls, ['native-btn']);
});

test('P1-4 批处理窗口内写子 c 读父 p / 读兄弟 sib 先真实 flush 返回新宽度；纯 FIELD 批内写 0 布局 flush', () => {
  const state = { cWidth: 100 };
  const session = {
    deltas: 0,
    sendDelta(ops) {
      this.deltas += 1;
      for (const op of ops) {
        if (op.nodeId === 102) state.cWidth = op.width;
      }
      return { status: 0, boxesSoA: Float32Array.of(0, 0, state.cWidth, 40) };
    },
    sendFull() {
      return { status: 0, boxesSoA: Float32Array.of(0, 0, state.cWidth, 40) };
    },
  };
  const scheduler = createLayoutScheduler({ session });
  const pRec = scheduler.registerInstance({ instanceId: 'p', relativeRects: [0, 0, 300, 60] });
  const cRec = scheduler.registerInstance({ instanceId: 'c', parentInstanceId: 'p', relativeRects: [0, 0, 100, 40] });
  const sibRec = scheduler.registerInstance({ instanceId: 'sib', parentInstanceId: 'p', relativeRects: [110, 0, 100, 40] });
  session.sendDelta = (ops) => {
    session.deltas += 1;
    let w = state.cWidth;
    for (const op of ops) {
      if (op.nodeId === 102) w = op.width;
    }
    state.cWidth = w;
    cRec.relativeRects = Float32Array.of(0, 0, w, 40);
    sibRec.relativeRects = Float32Array.of(0, 0, w, 40);
    pRec.relativeRects = Float32Array.of(0, 0, w, 60);
    return { status: 0, boxesSoA: Float32Array.of(0, 0, w, 40) };
  };
  const guard = createSyncReadGuard({ scheduler });

  // 初始全部干净：0 次 flush
  assert.equal(guard.offsetWidth('p'), 300);
  assert.equal(guard.offsetWidth('sib'), 100);
  assert.equal(session.deltas, 0);
  assert.equal(guard.syncFlushCount, 0);

  // 1) beginBatch 内改子 c 宽度 180 → 读父 p：父自身未标 dirtyLevel，但批内 layoutQueue pending，必须先 flush
  scheduler.beginBatch();
  scheduler.markStyleChange('c', { kind: 'layout', ops: [{ op: 0x05, nodeId: 102, width: 180 }] });
  assert.equal(session.deltas, 0, '批内尚未读取时合并暂存，未发 sendDelta');
  const parentW = guard.offsetWidth('p');
  assert.equal(parentW, 180, '批内读父实例先 flush 拿到批内最新盒宽');
  assert.ok(session.deltas > 0, '读父实例触发真实 sendDelta');
  assert.ok(guard.syncFlushCount >= 1, '记录 guard syncFlushCount');
  assert.equal(guard.reason, 'geometry-read');
  scheduler.endBatch({ flush: false });
  assert.equal(scheduler.layoutQueue.size, 0, '已提交队列清空，endBatch 无需补 flush');

  // 2) beginBatch 内再改子 c 宽度 240 → 读兄弟 sib：同样先 flush 返回反映最新布局的盒
  state.cWidth = 100; // session 基线重置，模拟下一次不同宽度 op
  const beforeDeltas2 = session.deltas;
  const beforeFlush2 = guard.syncFlushCount;
  scheduler.beginBatch();
  scheduler.markStyleChange('c', { kind: 'layout', ops: [{ op: 0x05, nodeId: 102, width: 240 }] });
  const sibW = guard.offsetWidth('sib');
  assert.ok(session.deltas > beforeDeltas2, '读兄弟节点也因批内 pending 触发了真实 flush/sendDelta');
  assert.ok(guard.syncFlushCount > beforeFlush2);
  assert.equal(sibW, 240);
  scheduler.endBatch({ flush: false });
  assert.equal(scheduler.layoutQueue.size, 0);

  // 3) 纯 FIELD 脏（不涉几何）批内写：0 次 layout flush、0 次 sendDelta、直读缓存
  const beforeDeltas3 = session.deltas;
  const beforeFlush3 = guard.syncFlushCount;
  const beforeClean3 = guard.cleanReadHits;
  scheduler.beginBatch();
  scheduler.markStyleChange('c', { kind: 'field' });
  const pW3 = guard.offsetWidth('p');
  const sibW3 = guard.offsetWidth('sib');
  scheduler.endBatch({ flush: false });
  assert.equal(pW3, 240);
  assert.equal(sibW3, 240);
  assert.equal(session.deltas, beforeDeltas3, '纯 FIELD 批内写 0 sendDelta');
  assert.equal(guard.syncFlushCount, beforeFlush3, '纯 FIELD 批内写 0 次 guard 同步 flush');
  assert.equal(guard.cleanReadHits, beforeClean3 + 2, '两次读均为干净缓存命中');
});

test('P1-4 补充：guard 的 ensureFresh/beforeHitTest 在未传 instanceId 时也能兜底 flush 调度器全局几何 pending', () => {
  let nextW = 50;
  const session = {
    deltas: 0,
    sendDelta() {
      this.deltas += 1;
      return { status: 0, boxesSoA: Float32Array.of(0, 0, nextW, 20) };
    },
    sendFull() { return { status: 0, boxesSoA: Float32Array.of(0, 0, nextW, 20) }; },
  };
  const scheduler = createLayoutScheduler({ session });
  const rec = scheduler.registerInstance({ instanceId: 'item', relativeRects: [0, 0, 50, 20] });
  const guard = createSyncReadGuard({ scheduler });

  nextW = 150;
  scheduler.markStyleChange('item', { kind: 'layout', ops: [{ op: 0x05, nodeId: 1, styleId: 9 }] });
  assert.equal(rec.absoluteRects[2], 50, '未 flush 前缓存仍是旧宽 50');
  guard.beforeHitTest({ target: { tagName: 'BUTTON' }, clientX: 120, clientY: 5 });
  assert.equal(rec.absoluteRects[2], 150, 'beforeHitTest 兜底 flush 了未关联 shell 的调度器 pending 布局脏');
  assert.equal(session.deltas, 1);

  // 已干净后再调 beforeHitTest 0 额外 flush
  guard.beforeHitTest({ target: { tagName: 'BUTTON' }, clientX: 120, clientY: 5 });
  assert.equal(session.deltas, 1, '干净时全局兜底 0 次额外 sendDelta');
});
