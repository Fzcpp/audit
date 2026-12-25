import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import {
  GL_COUNTER_MARKER,
  GL_COUNTER_FIELDS,
  GL_COUNTER_RING_CAPACITY,
  GL_BUCKETS,
  buildGlCounterInitScript,
  normalizeGlCounterCapacity,
} from '../../tools/harness/gl-counter.mjs';

function createSandbox(extra = {}) {
  const sandbox = { console };
  Object.assign(sandbox, extra);
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  return sandbox;
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function makeFakeGL({ instanced = true } = {}) {
  const calls = {
    drawArrays: 0,
    drawElements: 0,
    drawArraysInstanced: 0,
    drawElementsInstanced: 0,
    useProgram: 0,
    bindFramebuffer: 0,
    bindTexture: 0,
    bufferSubData: 0,
    uniform1f: 0,
    uniform4fv: 0,
    uniformMatrix4fv: 0,
    uniformBlockBinding: 0,
    texImage2D: 0,
    texSubImage2D: 0,
    copyTexSubImage2D: 0,
  };
  const lastThis = {};

  function FakeWebGL2RenderingContext() {
    this.kind = 'gl2';
  }
  FakeWebGL2RenderingContext.prototype.drawArrays = function (...args) {
    calls.drawArrays += 1;
    calls.lastArgs = args;
    lastThis.drawArrays = this;
    return 11;
  };
  FakeWebGL2RenderingContext.prototype.drawElements = function (...args) {
    calls.drawElements += 1;
    lastThis.drawElements = this;
    return 12;
  };
  if (instanced) {
    FakeWebGL2RenderingContext.prototype.drawArraysInstanced = function (...args) {
      calls.drawArraysInstanced += 1;
      calls.lastInstancedArgs = args;
      lastThis.drawArraysInstanced = this;
      return 13;
    };
    FakeWebGL2RenderingContext.prototype.drawElementsInstanced = function (...args) {
      calls.drawElementsInstanced += 1;
      calls.lastInstancedArgs = args;
      lastThis.drawElementsInstanced = this;
      return 14;
    };
  }
  FakeWebGL2RenderingContext.prototype.useProgram = function (program) {
    calls.useProgram += 1;
    lastThis.useProgram = this;
    return program;
  };
  FakeWebGL2RenderingContext.prototype.bindFramebuffer = function (target, fbo) {
    calls.bindFramebuffer += 1;
    return fbo;
  };
  FakeWebGL2RenderingContext.prototype.bindTexture = function (target, tex) {
    calls.bindTexture += 1;
    return tex;
  };
  FakeWebGL2RenderingContext.prototype.bufferSubData = function (target, offset, data) {
    calls.bufferSubData += 1;
    return data;
  };
  FakeWebGL2RenderingContext.prototype.uniform1f = function (loc, v) {
    calls.uniform1f += 1;
    return v;
  };
  FakeWebGL2RenderingContext.prototype.uniform4fv = function (loc, v) {
    calls.uniform4fv += 1;
    return v;
  };
  FakeWebGL2RenderingContext.prototype.uniformMatrix4fv = function (loc, transpose, v) {
    calls.uniformMatrix4fv += 1;
    return v;
  };
  FakeWebGL2RenderingContext.prototype.uniformBlockBinding = function (program, index, binding) {
    calls.uniformBlockBinding += 1;
    return binding;
  };
  FakeWebGL2RenderingContext.prototype.texImage2D = function (...args) {
    calls.texImage2D += 1;
    return args.length;
  };
  FakeWebGL2RenderingContext.prototype.texSubImage2D = function (...args) {
    calls.texSubImage2D += 1;
    return args.length;
  };
  FakeWebGL2RenderingContext.prototype.copyTexSubImage2D = function (...args) {
    calls.copyTexSubImage2D += 1;
    return args.length;
  };
  return { FakeWebGL2RenderingContext, calls, lastThis };
}

function setupGlSandbox({ capacity = 8, autoFlush = false, instanced = true, patchGetContext = true, autoWrap = true } = {}) {
  const { FakeWebGL2RenderingContext, calls, lastThis } = makeFakeGL({ instanced });
  const gl = new FakeWebGL2RenderingContext();
  function FakeHTMLCanvasElement() {}
  FakeHTMLCanvasElement.prototype.getContext = function (type) {
    if (type === 'webgl2' || type === 'webgl' || type === 'experimental-webgl') return gl;
    return null;
  };
  const sandbox = createSandbox({
    HTMLCanvasElement: FakeHTMLCanvasElement,
    WebGL2RenderingContext: FakeWebGL2RenderingContext,
    WebGLRenderingContext: function WebGLRenderingContext() {},
  });
  const script = buildGlCounterInitScript({ capacity, autoFlush, patchGetContext });
  vm.runInContext(script, sandbox, { filename: 'gl-counter-init.js' });
  if (autoWrap && patchGetContext) {
    new FakeHTMLCanvasElement().getContext('webgl2');
  }
  return { sandbox, gl, calls, lastThis, FakeWebGL2RenderingContext, FakeHTMLCanvasElement };
}

test('buildGlCounterInitScript 校验容量并嵌入标记与字段名', () => {
  assert.equal(GL_COUNTER_RING_CAPACITY, 4096);
  assert.equal(normalizeGlCounterCapacity(undefined), 4096);
  assert.equal(normalizeGlCounterCapacity(7), 7);
  assert.throws(() => normalizeGlCounterCapacity(0), /positive integer/);
  assert.throws(() => normalizeGlCounterCapacity(1.5), /positive integer/);
  assert.throws(() => normalizeGlCounterCapacity('4'), /positive integer/);

  const script = buildGlCounterInitScript();
  assert.ok(script.includes(GL_COUNTER_MARKER));
  for (const field of GL_COUNTER_FIELDS) {
    assert.ok(script.includes(field), `脚本应包含字段 ${field}`);
  }
  for (const required of [
    'glDrawCallsUi',
    'glDrawCallsUiDirect',
    'glDrawCallsUiBuildRun',
    'glDrawCallsOther',
    'glDrawCallsUnknown',
    'fboSwitches',
    'programSwitches',
    'uniformCalls',
    'instanceRangeResubmits',
    'texUploads',
  ]) {
    assert.ok(GL_COUNTER_FIELDS.includes(required), `字段表缺少 ${required}`);
  }
  assert.deepEqual(GL_BUCKETS, { unknown: 0, ui: 1, other: 2 });
});

test('getContext 包装与原型链保持：同一 gl 不重复包装，未知归属绝不误算进 ui', () => {
  const { sandbox, gl, calls, lastThis, FakeWebGL2RenderingContext, FakeHTMLCanvasElement } = setupGlSandbox({ capacity: 8, autoFlush: false, autoWrap: false });
  const mgr = sandbox.__irProbe.gl;
  assert.ok(mgr && mgr.__installed);
  assert.equal(mgr.status().wrapOk, true);
  assert.equal(mgr.status().getContextPatched, true);

  const canvas = new FakeHTMLCanvasElement();
  assert.equal(canvas.getContext('2d'), null);
  vm.runInContext('__irProbe.gl.mark("unknown")', sandbox);
  const obtained = canvas.getContext('webgl2');
  assert.equal(obtained, gl);
  assert.ok(gl instanceof FakeWebGL2RenderingContext, '包装不得破坏 instanceof');
  assert.equal(Object.prototype.hasOwnProperty.call(gl, 'drawArrays'), true);
  assert.equal(mgr.status().contextsWrapped, 1);
  // 再次取得同一 context：不重复包装
  canvas.getContext('webgl2');
  assert.equal(mgr.status().contextsWrapped, 1);

  // 未 mark / 未进 pass → unknown，不计入 ui
  assert.equal(gl.drawArrays(4, 0, 3), 11);
  assert.deepEqual(calls.lastArgs, [4, 0, 3]);
  assert.equal(lastThis.drawArrays, gl);
  assert.equal(gl.drawElements(4, 3, 5123, 0), 12);
  let snap = mgr.snapshot();
  assert.equal(snap.pending.glDrawCallsUnknown, 2);
  assert.equal(snap.pending.glDrawCallsUi, 0);
  assert.equal(snap.pending.glDrawCallsOther, 0);

  // mark('ui')：计入 Ui + Direct
  vm.runInContext('__irProbe.gl.mark("ui")', sandbox);
  gl.drawArrays(4, 0, 3);
  gl.drawElements(4, 3, 5123, 0);
  snap = mgr.snapshot();
  assert.equal(snap.pending.glDrawCallsUnknown, 2);
  assert.equal(snap.pending.glDrawCallsUi, 2);
  assert.equal(snap.pending.glDrawCallsUiDirect, 2);
  assert.equal(snap.pending.glDrawCallsUiBuildRun, 0);

  // mark('other')：计入 Other
  vm.runInContext('__irProbe.gl.mark("other")', sandbox);
  gl.drawArrays(4, 0, 3);
  snap = mgr.snapshot();
  assert.equal(snap.pending.glDrawCallsOther, 1);
  assert.equal(snap.pending.glDrawCallsUi, 2);

  // 非法 mark → unknown
  vm.runInContext('__irProbe.gl.mark("bogus")', sandbox);
  gl.drawArrays(4, 0, 3);
  snap = mgr.snapshot();
  assert.equal(snap.pending.glDrawCallsUnknown, 3);
  assert.equal(snap.currentTag, 'unknown');
});

test('enterUiPass / exitUiPass 作用域：direct 与 buildRun 互斥分桶、支持嵌套与未配对退出计数', () => {
  const { sandbox, gl } = setupGlSandbox({ capacity: 8, autoFlush: false });
  const mgr = sandbox.__irProbe.gl;
  vm.runInContext('__irProbe.gl.mark("other")', sandbox);

  vm.runInContext('__irProbe.gl.enterUiPass()', sandbox);
  gl.drawArrays(4, 0, 3); // direct
  vm.runInContext('__irProbe.gl.enterUiPass("buildRun")', sandbox);
  gl.drawArraysInstanced(4, 0, 3, 5); // buildRun + instanced
  gl.drawElementsInstanced(4, 3, 5123, 0, 2); // buildRun + instanced
  vm.runInContext('__irProbe.gl.enterUiPass("direct")', sandbox);
  gl.drawArrays(4, 0, 3); // 嵌套内层 direct（buildRunDepth 仍 >0 → 归 buildRun）
  vm.runInContext('__irProbe.gl.exitUiPass()', sandbox);
  vm.runInContext('__irProbe.gl.exitUiPass()', sandbox);
  gl.drawArrays(4, 0, 3); // 回到外层 ui direct
  vm.runInContext('__irProbe.gl.exitUiPass()', sandbox);
  // 退出后服从当前 mark('other')
  gl.drawArrays(4, 0, 3); // other
  // 未配对 exit
  vm.runInContext('__irProbe.gl.exitUiPass()', sandbox);
  vm.runInContext('__irProbe.gl.exitUiPass()', sandbox);

  const snap = mgr.snapshot();
  assert.equal(snap.uiPassDepth, 0);
  assert.equal(snap.buildRunDepth, 0);
  assert.equal(snap.unresolvedPassExits, 2);
  assert.equal(snap.pending.glDrawCallsUi, 5);
  assert.equal(snap.pending.glDrawCallsUiDirect, 2);
  assert.equal(snap.pending.glDrawCallsUiBuildRun, 3);
  assert.equal(snap.pending.glDrawCallsOther, 1);
  assert.equal(snap.pending.glDrawCallsUnknown, 0);
  assert.equal(snap.pending.glDrawCallsUi, snap.pending.glDrawCallsUiDirect + snap.pending.glDrawCallsUiBuildRun);
  assert.equal(snap.pending.instanceDrawCalls, 2);
  assert.equal(snap.pending.instancesDrawnTotal, 7);
});

test('状态切换与上传计数：useProgram/bindFramebuffer/uniform*/texture/buffer/instance 重提', () => {
  const { sandbox, gl } = setupGlSandbox({ capacity: 8, autoFlush: false });
  const mgr = sandbox.__irProbe.gl;
  vm.runInContext('__irProbe.gl.mark("ui")', sandbox);

  const p1 = { id: 1 };
  const p2 = { id: 2 };
  gl.useProgram(p1);
  gl.useProgram(p1);
  gl.useProgram(p2);
  gl.useProgram(p2);

  const fbo1 = { id: 'f1' };
  const fbo2 = { id: 'f2' };
  gl.bindFramebuffer(0x8D40, fbo1); // FRAMEBUFFER switch
  gl.bindFramebuffer(0x8D40, fbo1); // redundant
  gl.bindFramebuffer(0x8D40, fbo2); // switch
  gl.bindFramebuffer(0x8CA9, fbo1); // DRAW switch
  gl.bindFramebuffer(0x8CAA, fbo2); // READ switch
  gl.bindFramebuffer(0x8D40, fbo2); // redundant on general

  gl.uniform1f(0, 1.5);
  gl.uniform4fv(1, [1, 2, 3, 4]);
  gl.uniformMatrix4fv(2, false, new Float32Array(16));
  gl.uniformBlockBinding(p1, 0, 3);
  gl.uniformBlockBinding(p1, 1, 4);

  gl.texImage2D(0x0DE1, 0, 0x1908, 8, 8, 0, 0x1908, 0x1401, null);
  gl.texSubImage2D(0x0DE1, 0, 0, 0, 4, 4, 0x1908, 0x1401, null);
  gl.copyTexSubImage2D(0x0DE1, 0, 0, 0, 0, 0, 2, 2);
  gl.bindTexture(0x0DE1, { id: 't' });
  gl.bufferSubData(0x8892, 0, new Uint8Array(4));

  // 实例化 draw 同帧同范围重复提交
  gl.drawArraysInstanced(4, 0, 3, 8); // range [0,8)
  gl.drawArraysInstanced(4, 0, 3, 8); // overlap → resubmit 1
  gl.drawArraysInstanced(4, 0, 3, 2); // overlap → resubmit 2

  const snap = mgr.snapshot();
  assert.equal(snap.pending.useProgramCalls, 4);
  assert.equal(snap.pending.programSwitches, 2);
  assert.equal(snap.pending.fboBindCalls, 6);
  assert.equal(snap.pending.fboSwitches, 4);
  assert.equal(snap.pending.fboRedundantBinds, 2);
  assert.equal(snap.pending.uniformCalls, 5);
  assert.equal(snap.pending.uniformBlockCalls, 2);
  assert.equal(snap.pending.texImage2DCalls, 1);
  assert.equal(snap.pending.texSubImage2DCalls, 1);
  assert.equal(snap.pending.copyTexSubImage2DCalls, 1);
  assert.equal(snap.pending.texUploads, 3);
  assert.equal(snap.pending.bindTextureCalls, 1);
  assert.equal(snap.pending.bufferSubDataCalls, 1);
  assert.equal(snap.pending.instanceDrawCalls, 3);
  assert.equal(snap.pending.instancesDrawnTotal, 18);
  assert.equal(snap.pending.instanceRangeResubmits, 2);
  assert.equal(snap.pending.glDrawCallsUi, 3);
  assert.equal(snap.pending.glDrawCallsUiBuildRun, 0);
  assert.equal(snap.pending.glDrawCallsUiDirect, 3);
});

test('WebGL1 无实例化方法：不伪造不抛错，只统计存在的 draw/状态方法', () => {
  const { sandbox, gl, FakeHTMLCanvasElement, calls } = setupGlSandbox({ instanced: false, autoFlush: false });
  const mgr = sandbox.__irProbe.gl;
  assert.equal(gl.drawArraysInstanced, undefined);
  assert.equal(gl.drawElementsInstanced, undefined);
  const canvas = new FakeHTMLCanvasElement();
  assert.equal(canvas.getContext('webgl2'), gl);
  vm.runInContext('__irProbe.gl.enterUiPass()', sandbox);
  gl.drawArrays(4, 0, 3);
  gl.drawElements(4, 3, 5123, 0);
  gl.useProgram({ id: 1 });
  vm.runInContext('__irProbe.gl.exitUiPass()', sandbox);
  const snap = mgr.snapshot();
  assert.equal(snap.wrap.wrapOk, true);
  assert.equal(snap.wrap.failedMethods, 0);
  assert.equal(snap.pending.glDrawCallsUi, 2);
  assert.equal(snap.pending.instanceDrawCalls, 0);
  assert.equal(snap.pending.instancesDrawnTotal, 0);
  assert.equal(snap.pending.instanceRangeResubmits, 0);
  assert.equal(snap.pending.useProgramCalls, 1);
  assert.equal(calls.drawArrays, 1);
  assert.equal(calls.drawElements, 1);
});

test('按 rAF 分帧环：capacity 溢出丢最旧帧、flushFrame 重置当前帧、snapshot/reset 语义', () => {
  const { sandbox, gl } = setupGlSandbox({ capacity: 3, autoFlush: false });
  const mgr = sandbox.__irProbe.gl;
  vm.runInContext('__irProbe.gl.mark("ui")', sandbox);

  gl.drawArrays(4, 0, 3);
  mgr.flushFrame(); // frame 1: 1
  gl.drawArrays(4, 0, 3);
  gl.drawElements(4, 3, 5123, 0);
  mgr.flushFrame(); // frame 2: 2
  mgr.flushFrame(); // frame 3: 0
  gl.drawArrays(4, 0, 3); // frame 4 (will wrap)
  mgr.flushFrame(); // overwrite frame 1
  gl.drawArrays(4, 0, 3);
  gl.drawArrays(4, 0, 3);
  mgr.flushFrame(); // frame 5 overwrite frame 2
  let snap = mgr.snapshot();
  assert.equal(snap.capacity, 3);
  assert.equal(snap.totalFrames, 5);
  assert.equal(snap.frameCount, 3);
  assert.equal(snap.droppedFrames, 2);
  assert.deepEqual(plain(snap).frames.map((f) => f.frame), [3, 4, 5]);
  assert.deepEqual(plain(snap).frames.map((f) => f.glDrawCallsUi), [0, 1, 2]);
  assert.equal(snap.totals.glDrawCallsUi, 3);
  assert.equal(snap.fields.length, GL_COUNTER_FIELDS.length);
  for (const row of snap.frames) {
    for (const field of ['glDrawCallsUi', 'glDrawCallsUiDirect', 'glDrawCallsUiBuildRun', 'glDrawCallsOther', 'glDrawCallsUnknown', 'fboSwitches', 'programSwitches', 'uniformCalls', 'instanceRangeResubmits', 'texUploads']) {
      assert.equal(typeof row[field], 'number');
    }
  }

  mgr.reset();
  snap = mgr.snapshot();
  assert.equal(snap.totalFrames, 0);
  assert.equal(snap.frameCount, 0);
  assert.equal(snap.droppedFrames, 0);
  assert.equal(snap.pending.glDrawCallsUi, 0);
  assert.equal(snap.pending.glDrawCallsUnknown, 0);
  // reset 后包装仍生效
  gl.drawArrays(4, 0, 3);
  assert.equal(mgr.snapshot().pending.glDrawCallsUnknown, 1);
});

test('rAF 自动分帧：注入脚本按 rAF 回调 flush 并继续调度', () => {
  const rafQueue = [];
  function FakeHTMLCanvasElement() {}
  const { FakeWebGL2RenderingContext } = makeFakeGL();
  const gl = new FakeWebGL2RenderingContext();
  FakeHTMLCanvasElement.prototype.getContext = function () { return gl; };
  const sandbox = createSandbox({
    HTMLCanvasElement: FakeHTMLCanvasElement,
    WebGL2RenderingContext: FakeWebGL2RenderingContext,
    requestAnimationFrame: (cb) => { rafQueue.push(cb); return rafQueue.length; },
  });
  vm.runInContext(buildGlCounterInitScript({ capacity: 4, autoFlush: true }), sandbox, { filename: 'gl-counter-raf.js' });
  assert.equal(rafQueue.length, 1, '注入后应调度一个 rAF 循环');
  const mgr = sandbox.__irProbe.gl;
  const canvas = new FakeHTMLCanvasElement();
  canvas.getContext('webgl2');
  vm.runInContext('__irProbe.gl.mark("ui")', sandbox);
  gl.drawArrays(4, 0, 3);
  const cb1 = rafQueue.shift();
  cb1();
  assert.equal(rafQueue.length, 1, 'flush 后应继续调度下一帧');
  assert.equal(mgr.snapshot().frameCount, 1);
  assert.equal(mgr.snapshot().frames[0].glDrawCallsUi, 1);
  gl.drawElements(4, 3, 5123, 0);
  const cb2 = rafQueue.shift();
  cb2();
  assert.equal(mgr.snapshot().frameCount, 2);
  assert.equal(mgr.snapshot().frames[1].glDrawCallsUiDirect, 1);
});

test('重复注入防抖、manual wrapContext、unwrap 恢复原函数、冻结对象失败可见', () => {
  const { sandbox, gl, FakeHTMLCanvasElement, FakeWebGL2RenderingContext } = setupGlSandbox({ capacity: 4, autoFlush: false });
  const mgr = sandbox.__irProbe.gl;
  // 重复注入（同脚本）不重置累计，也不二次包装
  vm.runInContext(buildGlCounterInitScript({ capacity: 4, autoFlush: false }), sandbox);
  const canvas = new FakeHTMLCanvasElement();
  canvas.getContext('webgl2');
  vm.runInContext('__irProbe.gl.mark("ui")', sandbox);
  gl.drawArrays(4, 0, 3);
  assert.equal(mgr.snapshot().pending.glDrawCallsUi, 1);
  // 重复 wrapContext 同一个 gl 幂等
  mgr.wrapContext(gl);
  gl.drawArrays(4, 0, 3);
  assert.equal(mgr.snapshot().pending.glDrawCallsUi, 2);
  // unwrap 后恢复原函数（不再计数）
  assert.equal(mgr.unwrap(gl), true);
  assert.equal(mgr.unwrap(gl), false);
  gl.drawArrays(4, 0, 3);
  assert.equal(mgr.snapshot().pending.glDrawCallsUi, 2);
  // 可再次包装
  mgr.wrapContext(gl);
  gl.drawArrays(4, 0, 3);
  assert.equal(mgr.snapshot().pending.glDrawCallsUi, 3);

  // 冻结自有方法的对象：包装失败必须在 status 中可见（不静默返回未计数结果）
  function FrozenGL() {
    this.drawArrays = function () { return 1; };
  }
  const frozen = new FrozenGL();
  Object.freeze(frozen);
  const beforeFailed = mgr.status().failedMethods;
  mgr.wrapContext(frozen);
  const status = mgr.status();
  assert.ok(status.failedMethods > beforeFailed, '冻结对象不可包装应计入 failedMethods');
  assert.equal(status.wrapOk, false);

  // patchGetContext:false 时不改原型，但手动 wrapContext 可用
  const { FakeHTMLCanvasElement: C2, FakeWebGL2RenderingContext: G2 } = makeFakeGL();
  const origGetContext = FakeHTMLCanvasElement.prototype.getContext;
  assert.equal(typeof origGetContext, 'function');
  const gl2 = new G2();
  const sandbox2 = createSandbox({ HTMLCanvasElement: C2, WebGL2RenderingContext: G2 });
  vm.runInContext(buildGlCounterInitScript({ capacity: 4, autoFlush: false, patchGetContext: false }), sandbox2);
  assert.equal(sandbox2.__irProbe.gl.status().getContextPatched, false);
  sandbox2.__irProbe.gl.wrapContext(gl2);
  vm.runInContext('__irProbe.gl.mark("other")', sandbox2);
  gl2.drawArrays(4, 0, 3);
  assert.equal(sandbox2.__irProbe.gl.snapshot().pending.glDrawCallsOther, 1);
  assert.equal(typeof sandbox2.__irProbe.gl.restoreGetContext, 'function');
});

test('instanceRangeResubmits 按帧重置：跨帧相同范围不重复计', () => {
  const { sandbox, gl } = setupGlSandbox({ capacity: 4, autoFlush: false });
  const mgr = sandbox.__irProbe.gl;
  vm.runInContext('__irProbe.gl.mark("ui")', sandbox);
  gl.drawArraysInstanced(4, 0, 3, 4);
  gl.drawArraysInstanced(4, 0, 3, 4); // 同帧 → 1
  mgr.flushFrame();
  gl.drawArraysInstanced(4, 0, 3, 4); // 新帧首个 → 不计 resubmit
  gl.drawArraysInstanced(4, 0, 3, 4); // 新帧第二个 → 1
  mgr.flushFrame();
  const snap = mgr.snapshot();
  assert.deepEqual(plain(snap).frames.map((f) => f.instanceRangeResubmits), [1, 1]);
  assert.deepEqual(plain(snap).frames.map((f) => f.instanceDrawCalls), [2, 2]);
  assert.deepEqual(plain(snap).frames.map((f) => f.instancesDrawnTotal), [8, 8]);
});


test('M210 drawElementsInstancedBaseInstance / drawArraysInstancedBaseInstance：instanceCount 与 baseInstance 参数位不得互换', () => {
  function BaseInstanceGL() {}
  BaseInstanceGL.prototype.drawArrays = function () { return 1; };
  BaseInstanceGL.prototype.drawArraysInstancedBaseInstance = function () { return 2; };
  BaseInstanceGL.prototype.drawElementsInstancedBaseInstance = function () { return 3; };
  const gl = new BaseInstanceGL();
  const sandbox = createSandbox({ WebGL2RenderingContext: BaseInstanceGL });
  vm.runInContext(buildGlCounterInitScript({ capacity: 4, autoFlush: false, patchGetContext: false }), sandbox);
  const mgr = sandbox.__irProbe.gl;
  mgr.wrapContext(gl);
  vm.runInContext('__irProbe.gl.mark("ui")', sandbox);

  // WebGL2 扩展签名：drawElementsInstancedBaseInstance(mode, count, type, offset, instanceCount, baseInstance)
  assert.equal(gl.drawElementsInstancedBaseInstance(4, 6, 5123, 0, 30, 500), 3);
  let snap = mgr.snapshot();
  assert.equal(snap.pending.instanceDrawCalls, 1);
  assert.equal(snap.pending.instancesDrawnTotal, 30, 'instanceCount 必须取第 5 个参数（index 4），不得误取 baseInstance');
  assert.equal(snap.pending.instanceRangeResubmits, 0);

  // 同 baseInstance=500 / count=30 → [500,530) 重叠重提
  gl.drawElementsInstancedBaseInstance(4, 6, 5123, 0, 30, 500);
  snap = mgr.snapshot();
  assert.equal(snap.pending.instanceDrawCalls, 2);
  assert.equal(snap.pending.instancesDrawnTotal, 60);
  assert.equal(snap.pending.instanceRangeResubmits, 1);

  // 不同 baseInstance=0 / count=5 → [0,5) 与 [500,530) 不重叠，不得计 resubmit
  gl.drawElementsInstancedBaseInstance(4, 6, 5123, 0, 5, 0);
  snap = mgr.snapshot();
  assert.equal(snap.pending.instanceDrawCalls, 3);
  assert.equal(snap.pending.instancesDrawnTotal, 65);
  assert.equal(snap.pending.instanceRangeResubmits, 1, '不重叠实例区间不得计 resubmit');

  // drawArraysInstancedBaseInstance(mode, first, count, instanceCount, baseInstance)
  gl.drawArraysInstancedBaseInstance(4, 0, 3, 7, 900);
  snap = mgr.snapshot();
  assert.equal(snap.pending.instanceDrawCalls, 4);
  assert.equal(snap.pending.instancesDrawnTotal, 72);
  assert.equal(snap.pending.instanceRangeResubmits, 1, '[900,907) 与既有区间不重叠');
  assert.equal(snap.pending.glDrawCallsUi, 4);
});
