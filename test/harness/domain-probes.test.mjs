import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import {
  DOMAIN_PROBES_MARKER,
  DOMAIN_PROBES_RING_CAPACITY,
  buildDomainProbesInitScript,
  normalizeDomainProbeCapacity,
} from '../../tools/harness/domain-probes.mjs';

function createSandbox(extra = {}) {
  const sandbox = { console, ...extra };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  return sandbox;
}

function makeFakeKernelExports() {
  const calls = [];
  const exports = {};
  Object.defineProperty(exports, 'kernel_step', {
    value: function (ptr, len) {
      calls.push({ self: this, ptr, len });
      if (ptr === -1) throw new Error('kernel boom');
      return (this && typeof this.base === 'number' ? this.base : 0) + ptr + len;
    },
    writable: false,
    enumerable: true,
    configurable: false,
  });
  exports.memory = { buffer: new ArrayBuffer(16) };
  const instance = { exports, tag: 'fake-instance' };
  return { instance, exports, calls };
}

function makeFakeWA(options = {}) {
  const created = [];
  const factory = () => {
    const made = makeFakeKernelExports();
    created.push(made);
    return made.instance;
  };
  const shared = options.sharedInstance || null;
  const wa = {
    instantiate(...args) {
      wa.instantiateArgs = args;
      const instance = shared || factory();
      return Promise.resolve({ module: { name: 'fake-module' }, instance });
    },
    instantiateStreaming(...args) {
      wa.streamingArgs = args;
      const instance = shared || factory();
      return Promise.resolve({ module: { name: 'fake-module-stream' }, instance });
    },
  };
  return { wa, created };
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function makeFakeCanvasCtor() {
  return class FakeCanvasRenderingContext2D {
    constructor(name) {
      this.name = name;
      this.received = [];
    }
    measureText(text) {
      this.received.push(text);
      return { width: text.length * 7, ctx: this, text };
    }
  };
}

function setupDomainSandbox(options = {}) {
  const { wa, created } = makeFakeWA();
  const CanvasCtor = makeFakeCanvasCtor();
  let wxCreated = null;
  const wxWa = options.withWx
    ? {
      instantiate(...args) {
        wxWa.args = args;
        wxCreated = makeFakeKernelExports();
        return Promise.resolve({ module: { name: 'wx-module' }, instance: wxCreated.instance });
      },
    }
    : undefined;
  const sandbox = createSandbox({
    WebAssembly: wa,
    CanvasRenderingContext2D: CanvasCtor,
    ...(wxWa ? { WXWebAssembly: wxWa } : {}),
  });
  const script = buildDomainProbesInitScript({
    capacity: options.capacity ?? 8,
    autoFlush: options.autoFlush ?? false,
    patchWebAssembly: options.patchWebAssembly !== false,
    patchMeasureText: options.patchMeasureText !== false,
    patchWx: options.patchWx !== false,
  });
  vm.runInContext(script, sandbox, { filename: 'domain-probes-init.js' });
  return { sandbox, wa, created, wxWa, CanvasCtor, getWxCreated: () => wxCreated };
}

test('buildDomainProbesInitScript 校验容量并包含标记/计数器名', () => {
  assert.equal(DOMAIN_PROBES_RING_CAPACITY, 4096);
  assert.equal(normalizeDomainProbeCapacity(undefined), 4096);
  assert.equal(normalizeDomainProbeCapacity(5), 5);
  assert.throws(() => normalizeDomainProbeCapacity(0), /positive integer/);
  assert.throws(() => normalizeDomainProbeCapacity(NaN), /positive integer/);
  const script = buildDomainProbesInitScript();
  assert.ok(script.includes(DOMAIN_PROBES_MARKER));
  assert.ok(script.includes('kernelStepCalls'));
  assert.ok(script.includes('canvasMeasureTextCalls'));
  assert.ok(script.includes('WebAssembly'));
  assert.ok(script.includes('instantiateStreaming'));
  assert.ok(script.includes('WXWebAssembly'));
  assert.ok(script.includes('measureText'));
});

test('WebAssembly.instantiate 包装：精确计数 N 次=N，保留 this/参数/返回值/异常与原始 exports 不变', async () => {
  const { sandbox, wa, created } = setupDomainSandbox({ capacity: 8 });
  const probe = sandbox.__irProbe;
  assert.equal(probe.kernelStepCalls, 0);
  assert.equal(probe.canvasMeasureTextCalls, 0);
  assert.equal(probe.domain.status().webAssemblyPatched, true);
  assert.equal(probe.domain.status().instantiateStreamingPatched, true);
  assert.equal(wa.instantiate.__irDomainWrapped, true);
  assert.equal(wa.instantiateStreaming.__irDomainWrapped, true);

  const result = await wa.instantiate({ bytes: 'x' }, { imports: 'y' });
  assert.deepEqual(wa.instantiateArgs, [{ bytes: 'x' }, { imports: 'y' }]);
  const raw = created[0];
  assert.equal(result.module.name, 'fake-module');
  assert.notEqual(result.instance, raw.instance, '真实 exports 不可写时必须返回实例代理');
  assert.notEqual(result.instance.exports, raw.exports, 'exports 以代理暴露，不修改原对象');
  const originalStep = Object.getOwnPropertyDescriptor(raw.exports, 'kernel_step');
  assert.equal(originalStep.writable, false);
  assert.equal(originalStep.configurable, false);

  const wrappedExports = result.instance.exports;
  // 转发非 kernel_step 属性
  assert.equal(wrappedExports.memory.buffer.byteLength, 16);
  assert.equal(Object.keys(wrappedExports).includes('kernel_step'), true);
  assert.equal(probe.kernelStepCalls, 0, '仅实例化不计数');

  // 通过 api 对象调用：this/args/return 保留
  const api = { base: 100, kernel_step: wrappedExports.kernel_step };
  assert.equal(api.kernel_step(2, 3), 105);
  assert.equal(probe.kernelStepCalls, 1);
  assert.equal(raw.calls.length, 1);
  assert.equal(raw.calls[0].self, api, 'wrapper 必须把调用方 this 传给原 kernel_step');
  assert.deepEqual([raw.calls[0].ptr, raw.calls[0].len], [2, 3]);

  // 连续 N 次：N 次调用 = N 计数
  for (let i = 0; i < 9; i += 1) wrappedExports.kernel_step(i, 1);
  assert.equal(probe.kernelStepCalls, 10);
  assert.equal(raw.calls.length, 10);

  // 异常原样抛出且计数一次
  assert.throws(() => wrappedExports.kernel_step(-1, 0), /kernel boom/);
  assert.equal(probe.kernelStepCalls, 11);

  // 原导出的不可变描述符未被破坏
  const after = Object.getOwnPropertyDescriptor(raw.exports, 'kernel_step');
  assert.equal(after.value, originalStep.value);
  assert.equal(after.writable, false);
  assert.equal(after.configurable, false);
});

test('重复 instantiate / 共享 exports 不重复包装：每次真实调用只计 1 次', async () => {
  const raw = makeFakeKernelExports();
  const { wa } = makeFakeWA({ sharedInstance: raw.instance });
  const sandbox = createSandbox({ WebAssembly: wa, CanvasRenderingContext2D: makeFakeCanvasCtor() });
  vm.runInContext(buildDomainProbesInitScript({ autoFlush: false }), sandbox);
  const probe = sandbox.__irProbe;
  const r1 = await wa.instantiate('a');
  const r2 = await wa.instantiate('b');
  assert.equal(r1.instance, r2.instance, '同一原始 instance 返回同一缓存代理');
  assert.equal(probe.domain.status().instancesWrapped, 1);
  r1.instance.exports.kernel_step(1, 1);
  assert.equal(probe.kernelStepCalls, 1, '两次 instantiate 不得造成双重包装');
  r2.instance.exports.kernel_step(1, 1);
  assert.equal(probe.kernelStepCalls, 2);
  assert.equal(raw.calls.length, 2);

  // 不同 instance 共享同一原始 exports：exports 代理缓存，仍只计一次/调用
  const sharedExports = makeFakeKernelExports();
  const wa2 = {
    instantiate: (tag) => Promise.resolve({
      module: {},
      instance: { tag, exports: sharedExports.exports },
    }),
  };
  const sandbox2 = createSandbox({ WebAssembly: wa2, CanvasRenderingContext2D: makeFakeCanvasCtor() });
  vm.runInContext(buildDomainProbesInitScript({ autoFlush: false }), sandbox2);
  const a = await wa2.instantiate('one');
  const b = await wa2.instantiate('two');
  assert.equal(a.instance.exports, b.instance.exports, '相同原始 exports 复用同一代理');
  a.instance.exports.kernel_step(1, 2);
  b.instance.exports.kernel_step(3, 4);
  assert.equal(sandbox2.__irProbe.kernelStepCalls, 2);
  assert.equal(sharedExports.calls.length, 2);
});

test('instantiateStreaming、直接 instance 返回值与 WXWebAssembly.instantiate 均被包装', async () => {
  const { sandbox, wa, wxWa, getWxCreated } = setupDomainSandbox({ withWx: true, autoFlush: false });
  const probe = sandbox.__irProbe;
  const streamingResult = await wa.instantiateStreaming({ body: 'x' }, {});
  assert.equal(streamingResult.module.name, 'fake-module-stream');
  streamingResult.instance.exports.kernel_step(1, 2);
  assert.equal(probe.kernelStepCalls, 1);
  assert.equal(probe.domain.status().instantiateStreamingPatched, true);

  // 直接返回 instance（无 {instance, module} 包装）
  const directRaw = makeFakeKernelExports();
  const waDirect = {
    instantiate: () => Promise.resolve(directRaw.instance),
  };
  const sandbox2 = createSandbox({ WebAssembly: waDirect, CanvasRenderingContext2D: makeFakeCanvasCtor() });
  vm.runInContext(buildDomainProbesInitScript({ autoFlush: false }), sandbox2);
  const directWrapped = await waDirect.instantiate();
  assert.equal(directWrapped.exports.kernel_step(1, 1), 2);
  assert.equal(sandbox2.__irProbe.kernelStepCalls, 1);

  // WXWebAssembly
  assert.equal(probe.domain.status().wxPatched, true);
  assert.equal(wxWa.instantiate.__irDomainWrapped, true);
  const wxResult = await wxWa.instantiate('layout_kernel.wasm', {});
  assert.equal(wxResult.module.name, 'wx-module');
  const wxRaw = getWxCreated();
  wxResult.instance.exports.kernel_step(2, 2);
  wxResult.instance.exports.kernel_step(2, 2);
  assert.equal(probe.kernelStepCalls, 3);
  assert.equal(wxRaw.calls.length, 2);
});

test('CanvasRenderingContext2D.prototype.measureText 计数精确且保留 this 与返回值', () => {
  const { sandbox, CanvasCtor } = setupDomainSandbox({ autoFlush: false });
  const probe = sandbox.__irProbe;
  assert.equal(probe.domain.status().measureTextPatched, true);
  const wrapped = CanvasCtor.prototype.measureText;
  assert.equal(wrapped.__irDomainWrapped, true);

  const ctxA = new CanvasCtor('A');
  const ctxB = new CanvasCtor('B');
  const r1 = ctxA.measureText('abc');
  assert.deepEqual(r1, { width: 21, ctx: ctxA, text: 'abc' });
  assert.deepEqual(ctxA.received, ['abc']);
  assert.equal(probe.canvasMeasureTextCalls, 1);

  for (let i = 0; i < 7; i += 1) ctxB.measureText('x');
  assert.equal(probe.canvasMeasureTextCalls, 8);
  assert.equal(ctxB.received.length, 7);
  assert.equal(ctxA.received.length, 1);
});

test('per-frame delta 环：N 次调用 = N delta，capacity 溢出与 reset 后包装保持有效', async () => {
  const { sandbox, wa, CanvasCtor } = setupDomainSandbox({ capacity: 2, autoFlush: false });
  const probe = sandbox.__irProbe;
  const domain = probe.domain;
  const result = await wa.instantiate();
  const step = result.instance.exports.kernel_step;
  const ctx = new CanvasCtor('c');

  step(1, 1);
  step(1, 1);
  ctx.measureText('ab');
  assert.equal(probe.kernelStepCalls, 2);
  assert.equal(probe.canvasMeasureTextCalls, 1);
  domain.flushFrame();
  let snap = plain(domain.snapshot());
  assert.equal(snap.frameCount, 1);
  assert.deepEqual(snap.frames[0], { frame: 1, kernelStepCalls: 2, canvasMeasureTextCalls: 1 });

  step(2, 2);
  domain.flushFrame();
  snap = plain(domain.snapshot());
  assert.deepEqual(snap.frames[1], { frame: 2, kernelStepCalls: 1, canvasMeasureTextCalls: 0 });
  assert.equal(snap.kernelStepCalls, 3, '顶层暴露累计 kernelStepCalls');
  assert.equal(snap.canvasMeasureTextCalls, 1);

  step(3, 3);
  domain.flushFrame();
  snap = plain(domain.snapshot());
  assert.equal(snap.totalFrames, 3);
  assert.equal(snap.frameCount, 2);
  assert.equal(snap.droppedFrames, 1);
  assert.deepEqual(snap.frames.map((f) => f.frame), [2, 3]);
  assert.deepEqual(snap.frames.map((f) => f.kernelStepCalls), [1, 1]);
  assert.equal(snap.totals.kernelStepCalls, 2);
  assert.equal(snap.kernelStepCalls, 4);
  assert.match(snap.marker, /IR_DOMAIN_PROBES/);

  domain.reset();
  snap = plain(domain.snapshot());
  assert.equal(probe.kernelStepCalls, 0);
  assert.equal(probe.canvasMeasureTextCalls, 0);
  assert.equal(snap.totalFrames, 0);
  assert.equal(snap.frameCount, 0);
  // reset 后包装依旧生效
  step(4, 4);
  ctx.measureText('z');
  assert.equal(probe.kernelStepCalls, 1);
  assert.equal(probe.canvasMeasureTextCalls, 1);
  domain.flushFrame();
  snap = plain(domain.snapshot());
  assert.deepEqual(snap.frames[0], { frame: 1, kernelStepCalls: 1, canvasMeasureTextCalls: 1 });
});

test('重复注入脚本不重置计数、不双重包装；缺少 WebAssembly/Canvas 时安全空载', async () => {
  const { sandbox, wa, created } = setupDomainSandbox({ autoFlush: false });
  const probe = sandbox.__irProbe;
  const result = await wa.instantiate();
  result.instance.exports.kernel_step(1, 2);
  assert.equal(probe.kernelStepCalls, 1);
  const statusAfterWrap = probe.domain.status();
  assert.equal(statusAfterWrap.instancesWrapped, 1);
  const wrappedInstantiate = wa.instantiate;
  // 第二次运行同一注入脚本：立即 return
  vm.runInContext(buildDomainProbesInitScript({ autoFlush: false }), sandbox);
  assert.equal(wa.instantiate, wrappedInstantiate);
  result.instance.exports.kernel_step(1, 2);
  assert.equal(probe.kernelStepCalls, 2);
  assert.equal(probe.domain.status().wrappersInstalled, statusAfterWrap.wrappersInstalled);
  assert.equal(probe.domain.status().instancesWrapped, statusAfterWrap.instancesWrapped);

  // 无 WebAssembly / Canvas 的环境：脚本不抛错且 status 标 false
  const bare = createSandbox({ WebAssembly: undefined });
  vm.runInContext(buildDomainProbesInitScript({ autoFlush: false }), bare);
  assert.equal(bare.__irProbe.kernelStepCalls, 0);
  assert.equal(bare.__irProbe.domain.status().webAssemblyPatched, false);
  assert.equal(bare.__irProbe.domain.status().measureTextPatched, false);
});

test('rAF 自动 flush 环：帧回调触发 delta 入环', async () => {
  const rafQueue = [];
  const { wa } = makeFakeWA();
  const sandbox = createSandbox({
    WebAssembly: wa,
    CanvasRenderingContext2D: makeFakeCanvasCtor(),
    requestAnimationFrame: (cb) => { rafQueue.push(cb); return rafQueue.length; },
  });
  vm.runInContext(buildDomainProbesInitScript({ autoFlush: true }), sandbox);
  assert.equal(rafQueue.length, 1);
  const result = await wa.instantiate();
  result.instance.exports.kernel_step(1, 1);
  result.instance.exports.kernel_step(1, 1);
  const cb = rafQueue.shift();
  cb();
  assert.equal(rafQueue.length, 1);
  const snap = sandbox.__irProbe.domain.snapshot();
  assert.equal(snap.frameCount, 1);
  assert.equal(snap.frames[0].kernelStepCalls, 2);
});

test('真实 WebAssembly 实例：不可变 exports 也能计数且保留 instanceof/returns', async () => {
  const sandbox = createSandbox({});
  vm.runInContext(buildDomainProbesInitScript({ autoFlush: false }), sandbox);
  // 最小 wasm：() -> i32 返回 42，导出 kernel_step
  const wasmBytes = [
    0, 97, 115, 109, 1, 0, 0, 0,
    1, 5, 1, 96, 0, 1, 127,
    3, 2, 1, 0,
    7, 15, 1, 11, 107, 101, 114, 110, 101, 108, 95, 115, 116, 101, 112, 0, 0,
    10, 6, 1, 4, 0, 65, 42, 11,
  ];
  sandbox.__wasmArray = wasmBytes;
  const result = await vm.runInContext('WebAssembly.instantiate(new Uint8Array(__wasmArray))', sandbox);
  const probe = sandbox.__irProbe;
  const exports = result.instance.exports;
  assert.equal(typeof exports.kernel_step, 'function');
  assert.equal(exports.kernel_step(), 42);
  assert.equal(probe.kernelStepCalls, 1);
  assert.equal(exports.kernel_step(), 42);
  assert.equal(probe.kernelStepCalls, 2);
  assert.equal(Object.keys(exports).includes('kernel_step'), true);
  sandbox.__inst = result.instance;
  assert.equal(vm.runInContext('__inst instanceof WebAssembly.Instance', sandbox), true);
  // 暴露的原实例 exports 属性仍不可写（未被破坏）
  assert.equal(typeof result.instance.exports.kernel_step, 'function');
});
