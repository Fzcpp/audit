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

async function loadM22Modules() {
  const mainRoot = resolveMainRoot();
  const candidates = [
    resolve(auditDir, 'src', 'lk2', 'session.mjs'),
    mainRoot ? join(mainRoot, 'audit', 'src', 'lk2', 'session.mjs') : null,
    mainRoot ? join(mainRoot, '.tower', 'worktrees', 'wt-22', 'audit', 'src', 'lk2', 'session.mjs') : null,
    resolve(auditDir, '..', '..', '..', 'wt-22', 'audit', 'src', 'lk2', 'session.mjs'),
  ].filter(Boolean);

  for (const sessionPath of candidates) {
    if (existsSync(sessionPath)) {
      const sessionMod = await import(pathToFileURL(sessionPath).href);
      const resultPath = join(dirname(sessionPath), 'result.mjs');
      const framePath = join(dirname(sessionPath), 'frame.mjs');
      const resultMod = existsSync(resultPath) ? await import(pathToFileURL(resultPath).href) : null;
      const frameMod = existsSync(framePath) ? await import(pathToFileURL(framePath).href) : null;
      return { sessionMod, resultMod, frameMod, sourcePath: sessionPath };
    }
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
    ...LKO2_MAGIC,
    2, 0,
    status & 0xff,
    frameId & 0xff, (frameId >>> 8) & 0xff, (frameId >>> 16) & 0xff, (frameId >>> 24) & 0xff,
    full ? 1 : 0,
    ...new Array(8).fill(0),
  ];
  if (status !== 0) {
    bytes.push(0, 0);
    if (!full) bytes.push(0);
    return Uint8Array.from(bytes);
  }
  if (!full) {
    bytes.push(0);
  }
  bytes.push(...encodeVarint(boxes.length));
  const buf = new ArrayBuffer(bytes.length + boxes.length * 50 + 64);
  const u8 = new Uint8Array(buf);
  const dv = new DataView(buf);
  u8.set(bytes, 0);
  let pos = bytes.length;
  for (const b of boxes) {
    u8[pos++] = b.id & 0x7f;
    u8[pos++] = b.flags !== undefined ? b.flags : 3;
    for (const v of b.rect) { dv.setFloat32(pos, v, true); pos += 4; }
    for (const v of (b.content || b.rect)) { dv.setFloat32(pos, v, true); pos += 4; }
  }
  u8[pos++] = 0; // line_count = 0
  return u8.slice(0, pos);
}

function createFakeWasmKernel(respond) {
  const buffer = new ArrayBuffer(512 * 1024);
  const resultAddress = 384 * 1024;
  let nextAlloc = 1024;
  let callIndex = 0;
  const stats = { kernelSteps: 0, kinds: [], statuses: [] };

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
      const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
      const kind = input[6];
      const frameId = view.getUint32(8, true);
      const out = respond({ kind, frameId, input, callIndex });
      callIndex += 1;
      stats.kernelSteps += 1;
      stats.kinds.push(kind === 0 ? 'full' : 'delta');
      stats.statuses.push(out.status);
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

function makeM22FullPayload(nodeIds, overrides = {}) {
  return {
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
    ...overrides,
  };
}

function createSimulatedM22Session(options = {}) {
  const state = {
    wasmState: 'none',
    kernelSteps: 0,
    fullCalls: 0,
    deltaCalls: 0,
    receivedDeltaArgs: [],
    nextDeltaStatus: 0,
    healedOnResync: false,
    sparseEntries: [{ id: 101, rect: [0, 0, 200, 80] }, { id: 102, rect: [10, 100, 80, 30] }],
    nextSparseChanges: [{ id: 101, rect: [5, 10, 250, 90] }],
  };
  const capacity = 256;
  const idToSlot = new Uint32Array(capacity + 1);
  for (let id = 1; id <= capacity; id += 1) idToSlot[id] = id;

  const soa = {
    capacity,
    idToSlot,
    boxIds: new Uint32Array(capacity),
    boxFlags: new Uint8Array(capacity),
    boxRect: new Float32Array(capacity * 4),
    boxDirtyStamp: new Uint32Array(capacity),
    frameStamp: 0,
    fullSnapshot: false,
    boxCount: 0,
    flags: 0,
  };

  function writeSoa(entries, fullSnapshot) {
    soa.frameStamp += 1;
    soa.fullSnapshot = fullSnapshot;
    soa.flags = fullSnapshot ? 1 : 0;
    soa.boxCount = entries.length;
    for (const e of entries) {
      const slot = idToSlot[e.id] - 1;
      soa.boxIds[slot] = e.id;
      soa.boxFlags[slot] = 3;
      soa.boxRect[slot * 4] = e.rect[0];
      soa.boxRect[slot * 4 + 1] = e.rect[1];
      soa.boxRect[slot * 4 + 2] = e.rect[2];
      soa.boxRect[slot * 4 + 3] = e.rect[3];
      soa.boxDirtyStamp[slot] = soa.frameStamp;
    }
  }

  const session = {
    poolKeys: ['ir:l2:0', 'ir:l2:1'],
    activeTreeKey: 'ir:l2:0',
    soa,
    state,
    sendFull(payload) {
      if (!payload || Array.isArray(payload) || typeof payload !== 'object') {
        throw new TypeError('sendFull: expected payload object');
      }
      state.fullCalls += 1;
      state.kernelSteps += 1;
      state.wasmState = 'live';
      writeSoa(state.sparseEntries, true);
      return { status: 0, flags: 1, fullSnapshot: true, boxCount: state.sparseEntries.length, frameStamp: soa.frameStamp, healed: false, attempts: [{ kind: 'full', status: 0 }] };
    },
    sendDelta(arg1) {
      if (!arg1 || Array.isArray(arg1) || ArrayBuffer.isView(arg1) || typeof arg1 !== 'object') {
        throw new TypeError('sendDelta: expected payload object');
      }
      state.receivedDeltaArgs.push(arg1);
      if (state.wasmState === 'awaiting_full') {
        const err = new Error('awaiting_full');
        err.code = 'AWAITING_FULL';
        throw err;
      }
      state.deltaCalls += 1;
      state.kernelSteps += 1;
      const status = state.nextDeltaStatus;
      state.nextDeltaStatus = 0;
      if (status === 1 && state.healedOnResync) {
        state.kernelSteps += 1;
        writeSoa(state.sparseEntries, true);
        return { status: 0, flags: 1, fullSnapshot: true, boxCount: state.sparseEntries.length, frameStamp: soa.frameStamp, healed: true, attempts: [{ kind: 'delta', status: 1 }, { kind: 'full', status: 0, heal: true }] };
      }
      if (status === 2) {
        state.wasmState = 'awaiting_full';
        const err = new Error('protocol_error');
        err.code = 'PROTOCOL_ERROR';
        err.status = 2;
        err.attempts = [{ kind: 'delta', status: 2 }];
        throw err;
      }
      if (status !== 0) return { status, boxCount: 0, frameStamp: soa.frameStamp, attempts: [{ kind: 'delta', status }] };
      writeSoa(state.nextSparseChanges, false);
      return { status: 0, flags: 0, fullSnapshot: false, boxCount: state.nextSparseChanges.length, frameStamp: soa.frameStamp, healed: false, attempts: [{ kind: 'delta', status: 0 }] };
    },
  };
  void options;
  return session;
}

test('M22 仿真契约（自含不 skip）：sendDelta 对象包装、session.soa 稀疏槽位（id=101→slot=100, boxCount=1）与组件相对坐标基准', () => {
  const m22 = createSimulatedM22Session();
  const scheduler = new LayoutScheduler({ session: m22 });
  assert.equal(scheduler.sessionMode, 'm22', '直接传带 soa/poolKeys/activeTreeKey 的真实形态 M22 session 自动启用 M22 适配');

  scheduler.registerInstance({
    instanceId: 'card',
    templateId: 'card-tpl',
    relativeRects: [0, 0, 200, 80, 10, 100, 80, 30],
    originX: 300,
    originY: 400,
    cbW: 300,
    cbH: 300,
    textAdvancesKey: 'adv-0',
    metricsRev: 1,
    rootPx: 16,
    nodeIds: [101, 102],
    treeDescriptor: { viewport: VIEWPORT, ...makeM22FullPayload([101, 102]) },
  });

  scheduler.markStyleChange('card', { kind: 'layout', cbW: 260, ops: [{ op: 0x05, nodeId: 101, styleId: 2 }] });
  scheduler.flush();

  assert.equal(m22.state.deltaCalls, 1);
  assert.equal(m22.state.fullCalls, 0, 'Delta 成功时不发 Full');
  const arg = m22.state.receivedDeltaArgs[0];
  assert.ok(Array.isArray(arg.ops), 'M22 sendDelta 收到对象参数且 .ops 为数组');
  assert.equal(typeof arg.treeKey, 'string');
  assert.ok(arg.viewport && arg.viewport.dpr === 1);

  assert.deepEqual(scheduler.getRect('card', 0), { x: 305, y: 410, w: 250, h: 90 },
    '从稀疏槽位 slot=100 读出 [5,10,250,90]，作为组件相对盒加 origin(300,400)，不扣 origin');
  assert.deepEqual(scheduler.getRect('card', 1), { x: 310, y: 500, w: 80, h: 30 },
    'Delta 稀疏增量未变化的第二个盒（nodeId 102）保留旧 relativeRects 不丢');
  assert.equal(scheduler.getInstance('card').dirtyLevel, DIRTY_CLEAN);
});

test('M22 仿真契约：sendDelta 抛 PROTOCOL_ERROR 置 awaiting_full 后，调度器自动局部 Full 自愈并正常写回', () => {
  const m22 = createSimulatedM22Session();
  m22.state.nextDeltaStatus = 2;
  m22.state.sparseEntries = [{ id: 101, rect: [20, 30, 180, 70] }, { id: 102, rect: [10, 100, 80, 30] }];

  const scheduler = new LayoutScheduler({ session: m22 });
  scheduler.registerInstance({
    instanceId: 'c',
    relativeRects: [0, 0, 100, 40],
    originX: 50,
    originY: 60,
    cbW: 300,
    cbH: 300,
    textAdvancesKey: 'a',
    metricsRev: 1,
    rootPx: 16,
    nodeIds: [101],
    fullDescriptor: { viewport: VIEWPORT, ...makeM22FullPayload([101]) },
  });

  scheduler.markLayout('c', [{ op: 0x05, nodeId: 101, styleId: 1 }]);
  scheduler.flush();

  assert.equal(m22.state.deltaCalls, 1);
  assert.equal(m22.state.fullCalls, 1, 'PROTOCOL_ERROR 抛错后恰好触发一次局部 sendFull 自愈');
  assert.equal(m22.state.wasmState, 'live', 'M22 wasmState 已从 awaiting_full 恢复为 live');
  assert.equal(scheduler.metrics.fullFallbacks, 1);
  assert.equal(scheduler.metrics.fullFailures, 0);
  assert.equal(scheduler.getInstance('c').dirtyLevel, DIRTY_CLEAN);
  assert.deepEqual(scheduler.getRect('c'), { x: 70, y: 90, w: 180, h: 70 });
});

test('M22 仿真契约：AWAITING_FULL 异常抛错同样走局部 Full 自愈；healed:true（M22 内部已自愈）不重复发 Full 且 kernelSteps 按 attempts.length 计', () => {
  const m22 = createSimulatedM22Session();
  m22.state.wasmState = 'awaiting_full';

  const scheduler = new LayoutScheduler({ session: m22 });
  scheduler.registerInstance({
    instanceId: 'c2',
    relativeRects: [0, 0, 100, 40],
    cbW: 300,
    cbH: 300,
    textAdvancesKey: 'a',
    metricsRev: 1,
    rootPx: 16,
    nodeIds: [101],
    fullDescriptor: { viewport: VIEWPORT, ...makeM22FullPayload([101]) },
  });

  scheduler.markLayout('c2', [{ op: 0x05, nodeId: 101, styleId: 1 }]);
  scheduler.flush();
  assert.equal(m22.state.fullCalls, 1, 'AWAITING_FULL 本地抛错后 Full 自愈成功');
  assert.equal(scheduler.metrics.kernelSteps, 1, 'AWAITING_FULL 未跑 kernel_step，只 Full 计 1 次 kernelSteps');
  assert.equal(scheduler.getInstance('c2').dirtyLevel, DIRTY_CLEAN);

  m22.state.healedOnResync = true;
  m22.state.nextDeltaStatus = 1;
  m22.state.sparseEntries = [{ id: 101, rect: [7, 9, 222, 55] }];
  const stepsBefore = m22.state.kernelSteps;
  scheduler.markLayout('c2', [{ op: 0x05, nodeId: 101, styleId: 1 }]);
  scheduler.flush();

  assert.equal(m22.state.fullCalls, 1, 'M22 内部已 Full 自愈（healed:true），调度器不重复发 Full');
  assert.equal(m22.state.kernelSteps - stepsBefore, 2, '底层真实跑了 2 次 kernel_step（1 次 Delta + 1 次内部自愈 Full）');
  assert.equal(scheduler.metrics.fullFallbacks, 1, 'fullFallbacks 未因 healed:true 增加');
  assert.equal(scheduler.getInstance('c2').dirtyLevel, DIRTY_CLEAN);
  assert.deepEqual(scheduler.getRect('c2'), { x: 7, y: 9, w: 222, h: 55 });
});

test('M22 适配器显式导出 createM22SessionAdapter 与 boxCoordSpace 选项', () => {
  const m22 = createSimulatedM22Session();
  const adapter = createM22SessionAdapter(m22, { preferSharedTreeKey: true, treeKey: 'ir:l2:0' });
  assert.equal(adapter.mode, 'm22');
  const scheduler = new LayoutScheduler({ session: adapter, boxCoordSpace: 'screen-absolute' });
  scheduler.registerInstance({
    instanceId: 'abs',
    relativeRects: [0, 0, 10, 10],
    originX: 100,
    originY: 50,
    cbW: 300,
    cbH: 300,
    nodeIds: [101],
  });

  m22.state.nextSparseChanges = [{ id: 101, rect: [130, 80, 120, 40] }];
  scheduler.markLayout('abs', [{ op: 0x05, nodeId: 101, styleId: 1 }]);
  scheduler.flush();
  assert.deepEqual(scheduler.getRect('abs'), { x: 130, y: 80, w: 120, h: 40 }, 'screen-absolute 坐标下回写相对盒 = 屏幕坐标 - origin');
  assert.deepEqual(Array.from(scheduler.getInstance('abs').relativeRects.slice(0, 4)), [30, 30, 120, 40]);
});

test('真实 M22 Lk2Session + 纯 JS fake wasm ABI 契约验证（找不到 M22 源码时仅本组 t.skip）', async (t) => {
  const mods = await loadM22Modules();
  if (!mods || !mods.sessionMod || !mods.sessionMod.createLk2Session) {
    t.skip('M22 src/lk2/session.mjs 尚未合入当前工作树且同级 wt-22 不存在；已由上方自含仿真测试覆盖相同契约');
    return;
  }

  const { createLk2Session } = mods.sessionMod;

  await t.test('真实 Lk2Session：Delta 收到对象参数、从 session.soa 稀疏槽位读取并按 nodeId 稀疏合并、组件相对盒基准', () => {
    const boxes = {
      101: [0, 0, 200, 80],
      102: [10, 100, 80, 30],
    };
    const kernel = createFakeWasmKernel(({ kind, frameId }) => {
      if (kind === 0) {
        return { status: 0, bytes: encodeLko2({ frameId, full: true, boxes: Object.entries(boxes).map(([id, r]) => ({ id: Number(id), rect: r })) }) };
      }
      return { status: 0, bytes: encodeLko2({ frameId, full: false, boxes: [{ id: 101, rect: boxes[101] }] }) };
    });
    const m22 = createLk2Session(kernel.api, { capacity: 256 });
    const initialTreeKey = m22.activeTreeKey;
    m22.sendFull({ viewport: VIEWPORT, treeKey: initialTreeKey, ...makeM22FullPayload([101, 102]) });

    const tree = m22._slots.get(initialTreeKey).tree;
    tree.nodes.set(102, { ...tree.nodes.get(102), styleId: 1 });
    const extraNode = tree.nodes.get(102);

    // Add a second box for node 102 into the initial baseline so Delta leaves it untouched.
    // 上面 Full 已经包含 101 与 102；用调度器实例记录它们的映射。
    const scheduler = new LayoutScheduler({ session: m22 });
    assert.equal(scheduler.sessionMode, 'm22', '直接传真实 Lk2Session 自动识别 M22 模式');
    scheduler.registerInstance({
      instanceId: 'real1',
      relativeRects: [0, 0, 200, 80, 10, 100, 80, 30],
      originX: 300,
      originY: 400,
      cbW: 300,
      cbH: 300,
      textAdvancesKey: 'a',
      metricsRev: 1,
      rootPx: 16,
      nodeIds: [101, 102],
      treeKey: initialTreeKey,
      treeDescriptor: { viewport: VIEWPORT, ...makeM22FullPayload([101, 102]) },
    });

    boxes[101] = [8, 12, 250, 90];
    // M22 JS 侧 applyDeltaOps 对 SetStyle 要求 styleId 已存在：先用 UpsertStyle(2) + SetStyle(2)
    const ops = [
      { op: 0x09, styleId: 2, style: { display: 'block', width: '250px', height: '90px' } },
      { op: 0x05, nodeId: 101, styleId: 2 },
    ];
    const stepsBefore = kernel.stats.kernelSteps;
    scheduler.markLayout('real1', ops);
    scheduler.flush();

    assert.equal(kernel.stats.kernelSteps - stepsBefore, 1, '恰好一次 wasm kernel_step');
    assert.equal(m22.soa.boxCount, 1, 'fake kernel 本次 Delta 只输出了 1 个变化盒');
    assert.equal(m22.soa.boxIds[100], 101, 'nodeId=101 位于稀疏槽位 slot=100（boxIds[0..3] 为 0）');
    assert.equal(m22.soa.boxIds[0], 0);

    assert.deepEqual(scheduler.getRect('real1', 0), { x: 308, y: 412, w: 250, h: 90 }, 'slot=100 的盒正确写入槽位 0（组件局部 8,12 + origin 300,400）');
    assert.deepEqual(scheduler.getRect('real1', 1), { x: 310, y: 500, w: 80, h: 30 }, '未变化的 nodeId=102 旧相对盒保留，无 RangeError 不丢盒');
    assert.equal(scheduler.getInstance('real1').dirtyLevel, DIRTY_CLEAN);
    assert.equal(scheduler.metrics.kernelSteps, 1, 'kernelSteps 按真实 attempts/step 计数');
    void extraNode;
  });

  await t.test('真实 Lk2Session：Delta status=2 抛 PROTOCOL_ERROR 置 awaiting_full，调度器捕获后局部 sendFull 自愈成功写回；AWAITING_FULL 再抛亦能自愈', () => {
    let deltaFailMode = 'protocol';
    let currentWidth = 100;
    const kernel = createFakeWasmKernel(({ kind, frameId }) => {
      if (kind === 1 && deltaFailMode === 'protocol') {
        return { status: 2, bytes: encodeLko2({ status: 2, frameId, full: false }) };
      }
      return {
        status: 0,
        bytes: encodeLko2({ frameId, full: kind === 0, boxes: [{ id: 101, rect: [0, 0, currentWidth, 60] }] }),
      };
    });
    const m22 = createLk2Session(kernel.api, { capacity: 256 });
    const key = m22.activeTreeKey;
    m22.sendFull({ viewport: VIEWPORT, treeKey: key, ...makeM22FullPayload([101]) });

    const scheduler = new LayoutScheduler({ session: m22 });
    const fullStyles = [{ id: 1, style: { display: 'block', width: '100px', height: '60px' } }];
    scheduler.registerInstance({
      instanceId: 'heal',
      relativeRects: [0, 0, 100, 40],
      originX: 40,
      originY: 50,
      cbW: 300,
      cbH: 300,
      nodeIds: [101],
      treeKey: key,
      fullDescriptor: {
        viewport: VIEWPORT,
        treeKey: key,
        ...makeM22FullPayload([101], {
          styles: fullStyles,
          nodes: [{ id: 101, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' }],
        }),
      },
    });

    const stepsBefore = kernel.stats.kernelSteps;
    scheduler.markLayout('heal', [
      { op: 0x09, styleId: 2, style: { display: 'block', width: '100px', height: '60px' } },
      { op: 0x05, nodeId: 101, styleId: 2 },
    ]);
    currentWidth = 140;
    scheduler.flush();

    assert.equal(kernel.stats.kernelSteps - stepsBefore, 2, '1 次失败 Delta kernel_step + 1 次自愈 Full kernel_step');
    assert.equal(scheduler.metrics.fullFallbacks, 1);
    assert.equal(scheduler.metrics.fullFailures, 0);
    assert.equal(m22._slots.get(key).wasmState, 'live', 'M22 session 的 awaiting_full 已被 sendFull 治愈');
    assert.equal(scheduler.getInstance('heal').dirtyLevel, DIRTY_CLEAN);
    assert.deepEqual(scheduler.getRect('heal'), { x: 40, y: 50, w: 140, h: 60 });

    // 把底层故意打成非 Full 的 reset 状态，使下一次 sendDelta 抛 AWAITING_FULL，再让调度器自愈
    deltaFailMode = 'ok';
    m22.sendReset({ treeKey: key, viewport: VIEWPORT });
    assert.equal(m22._slots.get(key).wasmState, 'reset');
    deltaFailMode = 'ok';
    currentWidth = 180;

    const stepsBeforeSecond = kernel.stats.kernelSteps;
    scheduler.markLayout('heal', [
      { op: 0x05, nodeId: 101, styleId: 1 },
    ]);
    scheduler.flush();

    assert.equal(kernel.stats.kernelSteps - stepsBeforeSecond, 1, 'AWAITING_FULL 在本地拦截未发 wasm step，只发 1 次 Full 即恢复');
    assert.equal(m22._slots.get(key).wasmState, 'live');
    assert.deepEqual(scheduler.getRect('heal'), { x: 40, y: 50, w: 180, h: 60 });
  });

  await t.test('真实 Lk2Session：status=1 resync 内部 Full 自愈返回 healed:true 时，调度器不重复发 Full 且 kernelSteps 计 2', () => {
    let firstDelta = true;
    const kernel = createFakeWasmKernel(({ kind, frameId }) => {
      if (kind === 1 && firstDelta) {
        firstDelta = false;
        return { status: 1, bytes: encodeLko2({ status: 1, frameId, full: false }) };
      }
      return { status: 0, bytes: encodeLko2({ frameId, full: kind === 0, boxes: [{ id: 101, rect: [3, 4, 175, 45] }] }) };
    });
    const m22 = createLk2Session(kernel.api, { capacity: 256 });
    const key = m22.activeTreeKey;
    m22.sendFull({ viewport: VIEWPORT, treeKey: key, ...makeM22FullPayload([101]) });

    const scheduler = new LayoutScheduler({ session: m22 });
    scheduler.registerInstance({
      instanceId: 'h2',
      relativeRects: [0, 0, 100, 40],
      originX: 10,
      originY: 20,
      cbW: 300,
      cbH: 300,
      nodeIds: [101],
      treeKey: key,
      fullDescriptor: { viewport: VIEWPORT, treeKey: key, ...makeM22FullPayload([101]) },
    });

    const stepsBefore = kernel.stats.kernelSteps;
    scheduler.markLayout('h2', [
      { op: 0x09, styleId: 3, style: { display: 'block', width: '175px', height: '45px' } },
      { op: 0x05, nodeId: 101, styleId: 3 },
    ]);
    scheduler.flush();

    assert.equal(kernel.stats.kernelSteps - stepsBefore, 2, '底层只跑 1 次失败 Delta + 1 次 M22 内部 Full = 2 次 kernel_step');
    assert.equal(scheduler.metrics.fullFallbacks, 0, '调度器未额外发 Full');
    assert.equal(scheduler.metrics.kernelSteps, 2, '调度器 metrics.kernelSteps 准确记录 2');
    assert.equal(scheduler.getInstance('h2').dirtyLevel, DIRTY_CLEAN);
    assert.deepEqual(scheduler.getRect('h2'), { x: 13, y: 24, w: 175, h: 45 });
  });

  await t.test('真实 Lk2Session 自定义非 identity idToSlot：稀疏槽位按 boxIds 精确映射不受 idToSlot 排列影响', () => {
    const idToSlot = new Uint32Array(256);
    idToSlot[101] = 50;
    idToSlot[102] = 10;
    const kernel = createFakeWasmKernel(({ kind, frameId }) => ({
      status: 0,
      bytes: encodeLko2({
        frameId,
        full: kind === 0,
        boxes: kind === 0
          ? [{ id: 101, rect: [0, 0, 100, 50] }, { id: 102, rect: [0, 60, 40, 20] }]
          : [{ id: 102, rect: [2, 70, 44, 22] }],
      }),
    }));
    const m22 = createLk2Session(kernel.api, { capacity: 256, idToSlot });
    const key = m22.activeTreeKey;
    m22.sendFull({ viewport: VIEWPORT, treeKey: key, ...makeM22FullPayload([101, 102]) });

    const scheduler = new LayoutScheduler({ session: m22 });
    scheduler.registerInstance({
      instanceId: 'custom-map',
      relativeRects: [0, 0, 100, 50, 0, 60, 40, 20],
      originX: 7,
      originY: 9,
      cbW: 300,
      cbH: 300,
      nodeIds: [101, 102],
      treeKey: key,
    });

    scheduler.markLayout('custom-map', [{ op: 0x05, nodeId: 102, styleId: 1 }]);
    scheduler.flush();

    assert.equal(m22.soa.boxIds[9], 102, 'nodeId=102 映射到 slot=9（idToSlot[102]=10 → slot 9）');
    assert.deepEqual(scheduler.getRect('custom-map', 0), { x: 7, y: 9, w: 100, h: 50 }, 'nodeId 101 的相对盒保留');
    assert.deepEqual(scheduler.getRect('custom-map', 1), { x: 9, y: 79, w: 44, h: 22 }, 'nodeId 102 更新为 (2,70,44,22) + origin(7,9)');
  });
});
