import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  LayoutScheduler,
  createM22SessionAdapter,
  DIRTY_CLEAN,
  DIRTY_LAYOUT,
} from '../../src/layout-scheduler/scheduler.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const auditDir = resolve(here, '..', '..');

function resolveMainRoot() {
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: auditDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (common) return resolve(dirname(common));
  } catch {}
  return null;
}

async function loadM22SessionModule() {
  const mainRoot = resolveMainRoot();
  const candidates = [
    resolve(auditDir, 'src', 'lk2', 'session.mjs'),
    mainRoot ? join(mainRoot, 'audit', 'src', 'lk2', 'session.mjs') : null,
    mainRoot ? join(mainRoot, '.tower', 'worktrees', 'wt-22', 'audit', 'src', 'lk2', 'session.mjs') : null,
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) return { mod: await import(pathToFileURL(p).href), path: p };
  }
  return null;
}

const LKO2_MAGIC = [0x4c, 0x4b, 0x4f, 0x32];

function encodeVarint(value) {
  const out = [];
  let v = value >>> 0;
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return out;
}

function encodeLko2({ status = 0, frameId = 1, full = true, boxes = [] }) {
  const bytes = [
    ...LKO2_MAGIC, 2, 0, status & 0xff,
    frameId & 0xff, (frameId >>> 8) & 0xff, (frameId >>> 16) & 0xff, (frameId >>> 24) & 0xff,
    full ? 1 : 0,
    0, 0, 0, 0, 0, 0, 0, 0,
  ];
  if (status !== 0) {
    bytes.push(0, 0);
    if (!full) bytes.push(0);
    return Uint8Array.from(bytes);
  }
  if (!full) bytes.push(0); // removed_count = 0
  bytes.push(...encodeVarint(boxes.length));
  const buf = new ArrayBuffer(bytes.length + boxes.length * 40 + 16);
  const u8 = new Uint8Array(buf);
  const dv = new DataView(buf);
  u8.set(bytes, 0);
  let pos = bytes.length;
  for (const b of boxes) {
    u8[pos++] = b.id & 0x7f;
    u8[pos++] = b.flags !== undefined ? b.flags : 3;
    for (const v of b.rect) { dv.setFloat32(pos, v, true); pos += 4; }
    for (const v of b.rect) { dv.setFloat32(pos, v, true); pos += 4; }
  }
  u8[pos++] = 0; // line_count = 0
  return u8.slice(0, pos);
}

function createFakeWasmKernel(respond) {
  const buffer = new ArrayBuffer(512 * 1024);
  const resultAddress = 384 * 1024;
  let nextAlloc = 1024;
  let callIndex = 0;
  const stats = { kernelSteps: 0, deltaSteps: 0, fullSteps: 0, lastInputs: [] };
  const api = {
    memory: { buffer },
    alloc(len) {
      const ptr = nextAlloc;
      nextAlloc += len + 16;
      if (nextAlloc >= resultAddress) throw new Error('fake wasm memory exhausted');
      return ptr;
    },
    kernel_step(ptr, len) {
      const input = new Uint8Array(buffer, ptr, len).slice();
      stats.lastInputs.push(input);
      const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
      const kind = input[6];
      const frameId = view.getUint32(8, true);
      const out = respond({ kind, frameId, input, callIndex, stats });
      callIndex += 1;
      stats.kernelSteps += 1;
      if (kind === 0) stats.fullSteps += 1;
      else stats.deltaSteps += 1;
      new Uint8Array(buffer, resultAddress, out.bytes.length).set(out.bytes);
      return out.bytes.length;
    },
    result_ptr() {
      return resultAddress;
    },
  };
  return { api, stats };
}

const VIEWPORT = { width: 800, height: 600, dpr: 1 };
const EMPTY_TEXT = { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 };

function fullPayloadFor(nodeIds, treeKey, rectById = {}) {
  return {
    treeKey,
    viewport: VIEWPORT,
    flags: 0x04,
    styles: [{ id: 1, style: { display: 'block', width: '100px', height: '40px' } }],
    texts: [{ id: 1, bundle: EMPTY_TEXT }],
    nodes: nodeIds.map((id, idx) => ({
      id,
      parentId: null,
      order: idx,
      styleId: 1,
      textRef: 1,
      tag: 'div',
    })),
    ...rectById.extraFields,
  };
}

test('P2-2 自含验证：同一 M22 注册两个未指定 treeKey 的实例，自动分配不同隔离 treeKey，注销后归还池 key', () => {
  const fakeSession = {
    poolKeys: ['ir:l2:0', 'ir:l2:1', 'ir:l2:2'],
    activeTreeKey: 'ir:l2:0',
    _slots: new Map([
      ['ir:l2:0', { inUse: true }],
      ['ir:l2:1', { inUse: false }],
      ['ir:l2:2', { inUse: false }],
    ]),
    soa: { boxRect: new Float32Array(16), boxIds: new Uint32Array(4), boxFlags: new Uint8Array(4) },
    acquired: [],
    released: [],
    acquireTreeKey(preferred) {
      const k = preferred || this.poolKeys.find((key) => !this._slots.get(key).inUse);
      this._slots.get(k).inUse = true;
      this.activeTreeKey = k;
      this.acquired.push(k);
      return k;
    },
    releaseTreeKey(key) {
      this._slots.get(key).inUse = false;
      this.released.push(key);
    },
    sendDelta: () => ({ status: 0, attempts: [] }),
    sendFull: () => ({ status: 0, attempts: [] }),
  };
  const adapter = createM22SessionAdapter(fakeSession);
  const s = new LayoutScheduler({ session: adapter });
  const r1 = s.registerInstance({ instanceId: 'a', relativeRects: [0, 0, 10, 10] });
  const r2 = s.registerInstance({ instanceId: 'b', relativeRects: [0, 0, 10, 10] });
  assert.ok(r1.treeKey && r2.treeKey);
  assert.notEqual(r1.treeKey, r2.treeKey, '两个实例默认绑定到不同的隔离 treeKey');
  assert.notEqual(adapter.resolveTreeKey(r1), adapter.resolveTreeKey(r2));
  assert.equal(adapter.resolveTreeKey(r1), r1.treeKey);
  assert.equal(adapter.resolveTreeKey(r2), r2.treeKey);

  s.unregisterInstance('a');
  assert.ok(fakeSession.released.includes(r1.treeKey), '自动 acquire 的 key 在注销时归还池');
  assert.equal(r2.treeKey, adapter.resolveTreeKey(r2), '另一实例的 treeKey 保持不变');
});

test('自含验证：simple mock status=0 无任何盒数据时 needsLayoutRetry 不被静默忽略（受控重试后触发 L3 而不死循环）', () => {
  let allowBoxes = false;
  const session = {
    calls: 0,
    sendFull() { return allowBoxes ? { status: 0, boxesSoA: [20, 30, 90, 30] } : { status: 0, boxesSoA: [4, 5, 90, 30] }; },
    sendDelta() {
      this.calls += 1;
      if (!allowBoxes) return { status: 0 };
      return { status: 0, boxesSoA: [20, 30, 90, 30] };
    },
  };
  const l3Events = [];
  const s = new LayoutScheduler({ session, l3Handler: (rec, reason, cause) => l3Events.push(cause) });
  s.registerInstance({
    instanceId: 'x',
    relativeRects: [0, 0, 50, 20],
    originX: 10,
    originY: 10,
    cbW: 200,
    cbH: 200,
    textAdvancesKey: 'k',
    metricsRev: 1,
    rootPx: 16,
  });

  s.markLayout('x', [{ op: 0x05, nodeId: 1, styleId: 2 }]);
  s.flush();
  assert.equal(s.getInstance('x').dirtyLevel, DIRTY_LAYOUT, '首次拿不到盒数据保留 LAYOUT 脏');
  assert.equal(s.getInstance('x').needsLayoutRetry, true);

  allowBoxes = true;
  const r = s.getRect('x');
  assert.deepEqual(r, { x: 30, y: 40, w: 90, h: 30 }, '后续 getRect 触发受控重试并拿到正确新盒，不静默返回陈旧几何');
  assert.equal(s.getInstance('x').dirtyLevel, DIRTY_CLEAN);

  allowBoxes = false;
  s.markLayout('x', [{ op: 0x05, nodeId: 1, styleId: 3 }]);
  s.flush();
  const before = s.metrics.syncFlushCount;
  s.getRect('x');
  s.getRect('x');
  assert.ok(s.metrics.syncFlushCount - before <= 1, '后续无新写入的 getRect 不无限重试');
  assert.equal(s.getInstance('x').dirtyLevel, DIRTY_CLEAN, '受控重试仍无盒则转 L3 接管而不停在永久 LAYOUT 脏');
});

test('真实 M22 Lk2Session 回归：Round-2 剩余 3 个 P1 与 2 个 P2 逐项 reviewer 原输入验证', async (t) => {
  const loaded = await loadM22SessionModule();
  if (!loaded || !loaded.mod || !loaded.mod.createLk2Session) {
    t.skip('真实 M22 Lk2Session 源码不在本检出中');
    return;
  }
  const { createLk2Session } = loaded.mod;

  await t.test('P1-1 跨 treeKey 共享 session.soa：compB 残留盒在 compA boxCount=0 时绝不污染 compA', () => {
    let currentOwner = 'B';
    const boxesByKey = {
      'ir:l2:0': [5, 6, 100, 40],
      'ir:l2:1': [80, 90, 333, 77],
    };
    const kernel = createFakeWasmKernel(({ kind, frameId, input }) => {
      // 简易区分 treeKey：读 tree_key 字节串
      const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
      let pos = 24;
      let len = 0, mul = 1;
      for (let i = 0; i < 5; i += 1) {
        const b = input[pos++];
        len += (b & 0x7f) * mul;
        if ((b & 0x80) === 0) break;
        mul *= 128;
      }
      void view;
      const treeKey = String.fromCharCode(...input.slice(pos, pos + len));
      const rect = boxesByKey[treeKey] || boxesByKey['ir:l2:0'];
      const nodeId = treeKey === 'ir:l2:1' ? 101 : 101;
      if (kind === 1 && currentOwner === 'A') {
        return { status: 0, bytes: encodeLko2({ frameId, full: false, boxes: [] }) };
      }
      return { status: 0, bytes: encodeLko2({ frameId, full: kind === 0, boxes: [{ id: nodeId, rect }] }) };
    });
    const m22 = createLk2Session(kernel.api, { capacity: 256 });
    assert.ok(m22.acquireTreeKey('ir:l2:1') || m22._slots.get('ir:l2:1').inUse);

    const scheduler = new LayoutScheduler({ session: m22 });
    scheduler.registerInstance({
      instanceId: 'compA',
      relativeRects: [5, 6, 100, 40],
      originX: 0,
      originY: 0,
      cbW: 300,
      cbH: 300,
      textAdvancesKey: 'a',
      metricsRev: 1,
      rootPx: 16,
      nodeIds: [101],
      treeKey: 'ir:l2:0',
    });
    scheduler.registerInstance({
      instanceId: 'compB',
      relativeRects: [80, 90, 333, 77],
      originX: 0,
      originY: 0,
      cbW: 300,
      cbH: 300,
      textAdvancesKey: 'b',
      metricsRev: 1,
      rootPx: 16,
      nodeIds: [101],
      treeKey: 'ir:l2:1',
      fullDescriptor: fullPayloadFor([101], 'ir:l2:1'),
    });

    // 先用 B Full 使共享 soa 槽位 100 残留为 B 的 [80,90,333,77]
    m22.sendFull(fullPayloadFor([101], 'ir:l2:1'));
    assert.equal(m22.soa.boxRect[400], 80, 'soa slot=100 确实是 B 的残留盒 80');

    currentOwner = 'A';
    scheduler.markLayout('compA', [{ op: 0x08, kind: 0, nodeId: 101 }]);
    scheduler.flush();

    assert.equal(scheduler.getInstance('compA').dirtyLevel, DIRTY_CLEAN, 'A 的 boxCount=0 Delta 成功提交并清脏');
    assert.equal(scheduler.getInstance('compA').needsLayoutRetry, false);
    assert.deepEqual(scheduler.getRect('compA'), { x: 5, y: 6, w: 100, h: 40 }, 'compA 保持自己的盒不被 compB 污染');
  });

  await t.test('P1-3 无 nodeIds 时真实 M22 boxCount=0：正常提交、清脏、getRect 返回正确盒不死循环', () => {
    const kernel = createFakeWasmKernel(({ kind, frameId }) => {
      if (kind === 1) {
        return { status: 0, bytes: encodeLko2({ frameId, full: false, boxes: [] }) };
      }
      return { status: 0, bytes: encodeLko2({ frameId, full: true, boxes: [{ id: 1, rect: [12, 14, 120, 50] }] }) };
    });
    const m22 = createLk2Session(kernel.api, { capacity: 256 });
    const key = m22.activeTreeKey;
    m22.sendFull(fullPayloadFor([1], key));

    const scheduler = new LayoutScheduler({ session: m22 });
    scheduler.registerInstance({
      instanceId: 'noNodeIds',
      relativeRects: [12, 14, 120, 50],
      originX: 100,
      originY: 200,
      cbW: 300,
      cbH: 300,
      textAdvancesKey: 'a',
      metricsRev: 1,
      rootPx: 16,
      treeKey: key,
      fullDescriptor: fullPayloadFor([1], key),
      // 故意不传 nodeIds（任务书标准字段集不含 nodeIds）
    });

    scheduler.markStyleChange('noNodeIds', { kind: 'layout', cbW: 280, ops: [{ op: 0x08, kind: 0, nodeId: 1 }] });
    const flushRes = scheduler.flush('zero-box-delta');

    assert.equal(flushRes.processed, 1);
    const rec = scheduler.getInstance('noNodeIds');
    assert.equal(rec.dirtyLevel, DIRTY_CLEAN, 'boxCount=0 为正常 0 变化，LAYOUT 脏清零');
    assert.equal(rec.needsLayoutRetry, false, '不设 needsLayoutRetry');
    assert.equal(rec.committedCbW, 280, '正常提交 baseline keys');
    assert.deepEqual(scheduler.getRect('noNodeIds'), { x: 112, y: 214, w: 120, h: 50 });
    assert.equal(scheduler.metrics.syncFlushCount, 0);
    scheduler.flush('idempotent');
    assert.equal(m22._frameSeq > 0, true);
  });

  await t.test('P1-2 + P2-1 OUT_OF_RANGE 毒 op 丢弃与干净恢复、本地编码异常 kernelSteps=0、faulted 纯 origin 不空跑 flush', () => {
    const kernel = createFakeWasmKernel(({ kind, frameId }) => ({
      status: 0,
      bytes: encodeLko2({ frameId, full: kind === 0, boxes: [{ id: 101, rect: [0, 0, kind === 0 ? 222 : 150, 50] }] }),
    }));
    const m22 = createLk2Session(kernel.api, { capacity: 256 });
    const key = m22.activeTreeKey;
    m22.sendFull(fullPayloadFor([101], key));

    const scheduler = new LayoutScheduler({ session: m22 });
    scheduler.registerInstance({
      instanceId: 'x',
      relativeRects: [0, 0, 100, 50],
      originX: 10,
      originY: 20,
      cbW: 300,
      cbH: 300,
      textAdvancesKey: 'a',
      metricsRev: 1,
      rootPx: 16,
      treeKey: key,
      fullDescriptor: fullPayloadFor([101], key),
    });

    const stepsBeforeBad = kernel.stats.kernelSteps;
    const metricStepsBeforeBad = scheduler.metrics.kernelSteps;

    // 非法 styleId:0 → M22 本地编码阶段抛 OUT_OF_RANGE
    scheduler.markLayout('x', [{ op: 0x05, nodeId: 101, styleId: 0 }]);
    assert.throws(() => scheduler.flush('bad-style'), (err) => err.code === 'OUT_OF_RANGE');

    assert.equal(kernel.stats.kernelSteps - stepsBeforeBad, 0, '本地编码错误未执行真实 wasm kernel_step');
    assert.equal(scheduler.metrics.kernelSteps - metricStepsBeforeBad, 0, 'metrics.kernelSteps 同步计 0（P2-1）');
    assert.equal(scheduler.getInstance('x').faulted, true);

    // faulted 实例 setOrigin 后连续 getRect：合并纯平移、不反复空跑 flush
    scheduler.setOrigin('x', 30, 40);
    const syncBefore = scheduler.metrics.syncFlushCount;
    assert.deepEqual(scheduler.getRect('x'), { x: 30, y: 40, w: 100, h: 50 }, 'faulted 实例的纯 origin 平移仍正确反映在展示坐标上');
    const afterFirstOriginRead = scheduler.metrics.syncFlushCount;
    scheduler.getRect('x');
    scheduler.getRect('x');
    assert.equal(scheduler.metrics.syncFlushCount, afterFirstOriginRead, '后续读取不再空跑 syncFlush');
    assert.ok(afterFirstOriginRead - syncBefore <= 1);

    // 恢复方式①：显式 markLayout 传正确新 ops（替换而非追加旧毒 op）
    const deltaStepsBeforeRec1 = kernel.stats.deltaSteps;
    scheduler.markLayout('x', [{ op: 0x05, nodeId: 101, styleId: 1 }]);
    scheduler.flush('recover-1');
    assert.equal(kernel.stats.deltaSteps - deltaStepsBeforeRec1, 1, '直接一次成功 Delta，不再抛 styleId:0 的 OUT_OF_RANGE');
    assert.equal(scheduler.getInstance('x').faulted, false);
    assert.equal(scheduler.getInstance('x').dirtyLevel, DIRTY_CLEAN);
    assert.deepEqual(scheduler.getRect('x'), { x: 30, y: 40, w: 150, h: 50 });

    // 再次注入坏 ops 测试恢复方式②：retryFaulted('x') 清旧坏 ops + markLayout('x') 走局部 Full
    scheduler.markLayout('x', [{ op: 0x05, nodeId: 101, styleId: 0 }]);
    assert.throws(() => scheduler.flush('bad-again'), (err) => err.code === 'OUT_OF_RANGE');
    assert.equal(scheduler.getInstance('x').pendingDeltaOps.length, 0, '编码错误的坏 ops 已丢弃不残留在 pendingDeltaOps');

    const fullStepsBefore = kernel.stats.fullSteps;
    scheduler.retryFaulted('x');
    scheduler.markLayout('x'); // 无 ops，期望走局部 Full
    scheduler.flush('recover-2');
    assert.equal(kernel.stats.fullSteps - fullStepsBefore, 1, '无 ops 走局部 Full 恢复成功');
    assert.equal(scheduler.getInstance('x').faulted, false);
    assert.equal(scheduler.getInstance('x').dirtyLevel, DIRTY_CLEAN);
    assert.deepEqual(scheduler.getRect('x'), { x: 30, y: 40, w: 222, h: 50 });
  });

  await t.test('P2-2 真实 M22 多实例不传 treeKey 自动隔离，两实例各自 Full/Delta 互不污染对方树状态', () => {
    const widthByTreeKey = new Map();
    const kernel = createFakeWasmKernel(({ kind, frameId, input }) => {
      let pos = 24, len = 0, mul = 1;
      for (let i = 0; i < 5; i += 1) {
        const b = input[pos++];
        len += (b & 0x7f) * mul;
        if ((b & 0x80) === 0) break;
        mul *= 128;
      }
      const treeKey = String.fromCharCode(...input.slice(pos, pos + len));
      const w = widthByTreeKey.get(treeKey) || 0;
      return {
        status: 0,
        bytes: encodeLko2({ frameId, full: kind === 0, boxes: [{ id: 101, rect: [0, 0, w, 40] }] }),
      };
    });
    const m22 = createLk2Session(kernel.api, { capacity: 256, treeKeys: ['iso:0', 'iso:1', 'iso:2'] });
    const keys = [];
    const scheduler = new LayoutScheduler({ session: m22 });

    const r1 = scheduler.registerInstance({
      instanceId: 'm1', relativeRects: [0, 0, 111, 40], cbW: 300, cbH: 300, nodeIds: [101],
      fullDescriptor: (rec) => fullPayloadFor([101], rec.treeKey),
    });
    const r2 = scheduler.registerInstance({
      instanceId: 'm2', relativeRects: [0, 0, 222, 40], cbW: 300, cbH: 300, nodeIds: [101],
      fullDescriptor: (rec) => fullPayloadFor([101], rec.treeKey),
    });
    keys.push(r1.treeKey, r2.treeKey);
    widthByTreeKey.set(keys[0], 111);
    widthByTreeKey.set(keys[1], 222);
    assert.notEqual(keys[0], keys[1], '两实例默认解析到不同隔离 treeKey');
    assert.ok(m22._slots.get(keys[0]).inUse && m22._slots.get(keys[1]).inUse);

    scheduler.markLayout('m1');
    scheduler.markLayout('m2');
    scheduler.flush();

    assert.equal(scheduler.getInstance('m1').dirtyLevel, DIRTY_CLEAN);
    assert.equal(scheduler.getInstance('m2').dirtyLevel, DIRTY_CLEAN);
    assert.deepEqual(scheduler.getRect('m1'), { x: 0, y: 0, w: 111, h: 40 });
    assert.deepEqual(scheduler.getRect('m2'), { x: 0, y: 0, w: 222, h: 40 });
    assert.ok(m22._slots.get(keys[0]).tree !== m22._slots.get(keys[1]).tree, 'M22 内部维护了两个独立的 tree state');
  });
});
