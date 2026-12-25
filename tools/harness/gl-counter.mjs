/**
 * audit 自有真实 GL 调用计数包装器（docs/06 §5）。
 *
 * 用法（浏览器 / Playwright）：
 *   await context.addInitScript({ content: buildGlCounterInitScript() });
 *   // wx 等手动创建的 canvas：
 *   page.evaluate(() => window.__irProbe.gl.wrapContext(gl));
 *
 * 设计约束：
 * - 不包 Proxy：原地 defineProperty 挂到 context 实例上，保留 prototype 与 instanceof。
 * - 热路径只做整数自增 / 引用比较，不拼字符串、不 new 对象、不取时间/调用栈。
 * - 无 pass 记号且未 mark 的调用计入 unknown，绝不归到 ui。
 * - 按 rAF 分帧环（默认容量 4096）在帧边界写入预分配 TypedArray。
 */

export const GL_COUNTER_VERSION = 1;
export const GL_COUNTER_MARKER = '__IR_GL_COUNTER_V1__';
export const GL_COUNTER_RING_CAPACITY = 4096;

export const GL_COUNTER_FIELDS = Object.freeze([
  'glDrawCallsUi',
  'glDrawCallsUiDirect',
  'glDrawCallsUiBuildRun',
  'glDrawCallsOther',
  'glDrawCallsUnknown',
  'fboSwitches',
  'fboBindCalls',
  'fboRedundantBinds',
  'programSwitches',
  'useProgramCalls',
  'uniformCalls',
  'uniformBlockCalls',
  'instanceRangeResubmits',
  'instanceRangeOverflow',
  'texUploads',
  'texImage2DCalls',
  'texSubImage2DCalls',
  'copyTexSubImage2DCalls',
  'bufferSubDataCalls',
  'bufferDataCalls',
  'bindTextureCalls',
  'instanceDrawCalls',
  'instancesDrawnTotal',
]);

export const GL_BUCKETS = Object.freeze({
  unknown: 0,
  ui: 1,
  other: 2,
});

const BUILTIN_UNIFORM_METHODS = [
  'uniform1f', 'uniform1i', 'uniform1ui',
  'uniform2f', 'uniform2i', 'uniform2ui',
  'uniform3f', 'uniform3i', 'uniform3ui',
  'uniform4f', 'uniform4i', 'uniform4ui',
  'uniform1fv', 'uniform1iv', 'uniform1uiv',
  'uniform2fv', 'uniform2iv', 'uniform2uiv',
  'uniform3fv', 'uniform3iv', 'uniform3uiv',
  'uniform4fv', 'uniform4iv', 'uniform4uiv',
  'uniformMatrix2fv', 'uniformMatrix3fv', 'uniformMatrix4fv',
  'uniformMatrix2x3fv', 'uniformMatrix2x4fv',
  'uniformMatrix3x2fv', 'uniformMatrix3x4fv',
  'uniformMatrix4x2fv', 'uniformMatrix4x3fv',
  'uniformBlockBinding',
];

export function normalizeGlCounterCapacity(capacity) {
  const value = capacity === undefined ? GL_COUNTER_RING_CAPACITY : capacity;
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`gl-counter capacity must be a positive integer, got ${capacity}`);
  }
  return value;
}

/**
 * 生成可直接传给 addInitScript / vm 执行的页面注入脚本字符串。
 * @param {{ capacity?: number, autoFlush?: boolean, patchGetContext?: boolean }} [options]
 * @returns {string}
 */
export function buildGlCounterInitScript(options = {}) {
  const capacity = normalizeGlCounterCapacity(options.capacity);
  const autoFlush = options.autoFlush !== false;
  const patchGetContext = options.patchGetContext !== false;

  return `(function () {
  'use strict';
  var MARKER = ${JSON.stringify(GL_COUNTER_MARKER)};
  var g = (typeof window !== 'undefined' && window) || (typeof globalThis !== 'undefined' && globalThis) || this;
  if (!g) return;
  if (g.__irProbe && g.__irProbe.gl && g.__irProbe.gl.__installed) return;

  var CAPACITY = ${capacity};
  var AUTO_FLUSH = ${autoFlush ? 'true' : 'false'};
  var PATCH_GET_CONTEXT = ${patchGetContext ? 'true' : 'false'};
  var FIELD_NAMES = ${JSON.stringify(GL_COUNTER_FIELDS)};
  var UNIFORM_METHODS = ${JSON.stringify(BUILTIN_UNIFORM_METHODS)};
  var MAX_PASS_DEPTH = 256;
  var MAX_INSTANCE_RANGES = 2048;

  var probe = g.__irProbe || (g.__irProbe = {});

  // ---- 当前帧计数器（预分配，热路径只做整数自增） ----
  var counters = {};
  var ring = {};
  var fi;
  for (fi = 0; fi < FIELD_NAMES.length; fi += 1) {
    counters[FIELD_NAMES[fi]] = 0;
    ring[FIELD_NAMES[fi]] = new Float64Array(CAPACITY);
  }

  var ringCount = 0;
  var ringWrite = 0;
  var droppedFrames = 0;
  var totalFrames = 0;

  // ---- 分桶作用域状态 ----
  var currentTag = 0; // 0 unknown, 1 ui, 2 other
  var uiPassDepth = 0;
  var buildRunDepth = 0;
  var passIsBuildRun = new Uint8Array(MAX_PASS_DEPTH);
  var unresolvedPassExits = 0;
  var invalidPassEntries = 0;

  // ---- 状态切换跟踪（仅引用比较 / 整数计数） ----
  var lastProgram = null;
  var lastFboGeneral = null;
  var lastFboDraw = null;
  var lastFboRead = null;
  var rangeStart = new Int32Array(MAX_INSTANCE_RANGES);
  var rangeEnd = new Int32Array(MAX_INSTANCE_RANGES);
  var rangeCount = 0;

  // ---- 包装状态 ----
  var wrappedContexts = typeof WeakSet === 'function' ? new WeakSet() : null;
  var recordsByContext = typeof WeakMap === 'function' ? new WeakMap() : null;
  var contextsWrapped = 0;
  var failedMethods = 0;
  var failedContexts = 0;
  var getContextPatched = false;
  var getContextOriginal = null;
  var errorMessages = [];

  function recordError(err) {
    if (errorMessages.length < 5) {
      var text = '';
      try { text = String(err && err.message ? err.message : err); } catch (e) { text = 'unknown-error'; }
      errorMessages.push(text.slice(0, 200));
    }
  }

  function resetInstanceRanges() {
    rangeCount = 0;
  }

  function resetCurrentFrame() {
    for (var i = 0; i < FIELD_NAMES.length; i += 1) {
      counters[FIELD_NAMES[i]] = 0;
    }
    resetInstanceRanges();
  }

  function flushFrame() {
    totalFrames += 1;
    if (ringCount < CAPACITY) ringCount += 1; else droppedFrames += 1;
    for (var i = 0; i < FIELD_NAMES.length; i += 1) {
      var name = FIELD_NAMES[i];
      ring[name][ringWrite] = counters[name];
      counters[name] = 0;
    }
    ringWrite += 1;
    if (ringWrite >= CAPACITY) ringWrite = 0;
    resetInstanceRanges();
  }

  function copyCounters() {
    var out = {};
    for (var i = 0; i < FIELD_NAMES.length; i += 1) {
      out[FIELD_NAMES[i]] = counters[FIELD_NAMES[i]];
    }
    return out;
  }

  function bucketForCurrentScope() {
    if (uiPassDepth > 0) return buildRunDepth > 0 ? 2 : 1; // 1 direct, 2 buildRun
    if (currentTag === 1) return 1;
    if (currentTag === 2) return 3; // other
    return 0; // unknown
  }

  function countDrawCall() {
    var bucket = bucketForCurrentScope();
    if (bucket === 1) {
      counters.glDrawCallsUi += 1;
      counters.glDrawCallsUiDirect += 1;
    } else if (bucket === 2) {
      counters.glDrawCallsUi += 1;
      counters.glDrawCallsUiBuildRun += 1;
    } else if (bucket === 3) {
      counters.glDrawCallsOther += 1;
    } else {
      counters.glDrawCallsUnknown += 1;
    }
  }

  function recordInstanceRange(startInstance, instanceCount) {
    if (!(instanceCount > 0)) return;
    var s = startInstance >>> 0;
    var e = s + (instanceCount >>> 0);
    if (e <= s) return;
    var overlap = false;
    for (var i = 0; i < rangeCount; i += 1) {
      if (s < rangeEnd[i] && e > rangeStart[i]) {
        overlap = true;
        break;
      }
    }
    if (overlap) counters.instanceRangeResubmits += 1;
    if (rangeCount < MAX_INSTANCE_RANGES) {
      rangeStart[rangeCount] = s;
      rangeEnd[rangeCount] = e;
      rangeCount += 1;
    } else {
      counters.instanceRangeOverflow += 1;
    }
  }

  function countInstancedDraw(instanceCount, baseInstance) {
    if (typeof instanceCount === 'number' && instanceCount > 0) {
      counters.instanceDrawCalls += 1;
      counters.instancesDrawnTotal += instanceCount;
      recordInstanceRange(baseInstance || 0, instanceCount);
    }
  }

  function countBindFramebuffer(target, framebuffer) {
    counters.fboBindCalls += 1;
    var changed = false;
    if (target === 0x8D40) {
      if (framebuffer !== lastFboGeneral) { lastFboGeneral = framebuffer; changed = true; }
    } else if (target === 0x8CA9) {
      if (framebuffer !== lastFboDraw) { lastFboDraw = framebuffer; changed = true; }
    } else if (target === 0x8CAA) {
      if (framebuffer !== lastFboRead) { lastFboRead = framebuffer; changed = true; }
    } else {
      changed = true;
    }
    if (changed) counters.fboSwitches += 1; else counters.fboRedundantBinds += 1;
  }

  function countUseProgram(program) {
    counters.useProgramCalls += 1;
    if (program !== lastProgram) {
      lastProgram = program;
      counters.programSwitches += 1;
    }
  }

  function isBuildRunKind(kind) {
    return kind === 'buildRun' || kind === 'build-run' || kind === 'buildrun' || kind === 'BuildRun';
  }

  // ---- 对外记号 API ----
  function mark(pass) {
    if (pass === 'ui') currentTag = 1;
    else if (pass === 'other') currentTag = 2;
    else currentTag = 0;
    return currentTag;
  }

  function enterUiPass(kind) {
    if (uiPassDepth >= MAX_PASS_DEPTH) {
      invalidPassEntries += 1;
      return uiPassDepth;
    }
    passIsBuildRun[uiPassDepth] = isBuildRunKind(kind) ? 1 : 0;
    uiPassDepth += 1;
    if (passIsBuildRun[uiPassDepth - 1] === 1) buildRunDepth += 1;
    return uiPassDepth;
  }

  function exitUiPass() {
    if (uiPassDepth <= 0) {
      unresolvedPassExits += 1;
      return 0;
    }
    uiPassDepth -= 1;
    if (passIsBuildRun[uiPassDepth] === 1) {
      buildRunDepth -= 1;
      passIsBuildRun[uiPassDepth] = 0;
    }
    return uiPassDepth;
  }

  // ---- 方法包装 ----
  function installMethod(gl, name, makeWrapper) {
    var orig;
    try { orig = gl[name]; } catch (e) { return false; }
    if (typeof orig !== 'function') return false;
    if (orig.__irGlWrapped) return true;

    var wrapped;
    try { wrapped = makeWrapper(orig); } catch (e) { recordError(e); return false; }
    try { Object.defineProperty(wrapped, '__irGlWrapped', { value: true }); } catch (e) { wrapped.__irGlWrapped = true; }
    try { Object.defineProperty(wrapped, '__irGlOrig', { value: orig }); } catch (e) {}

    var ok = false;
    var onProto = false;
    var target = gl;
    try {
      Object.defineProperty(gl, name, { value: wrapped, writable: true, configurable: true, enumerable: false });
      ok = gl[name] === wrapped;
    } catch (e) {}
    if (!ok) {
      try { gl[name] = wrapped; ok = gl[name] === wrapped; } catch (e) {}
    }
    if (!ok) {
      var proto = Object.getPrototypeOf(gl);
      var guard = 0;
      while (proto && proto !== Object.prototype && guard < 8) {
        var desc = null;
        try { desc = Object.getOwnPropertyDescriptor(proto, name); } catch (e) { desc = null; }
        if (desc) {
          if (typeof desc.value !== 'function' || desc.value.__irGlWrapped) break;
          var protoOrig = desc.value;
          var protoWrapped;
          try { protoWrapped = makeWrapper(protoOrig); } catch (e) { break; }
          try { Object.defineProperty(protoWrapped, '__irGlWrapped', { value: true }); } catch (e) { protoWrapped.__irGlWrapped = true; }
          try {
            Object.defineProperty(proto, name, {
              value: protoWrapped,
              writable: desc.writable !== false,
              configurable: desc.configurable !== false,
              enumerable: desc.enumerable,
            });
            if (proto[name] === protoWrapped) {
              ok = true;
              onProto = true;
              target = proto;
              wrapped = protoWrapped;
              orig = protoOrig;
            }
          } catch (e) {}
          break;
        }
        proto = Object.getPrototypeOf(proto);
        guard += 1;
      }
    }
    if (!ok) {
      failedMethods += 1;
      return false;
    }
    if (recordsByContext) {
      var recs = recordsByContext.get(gl);
      if (!recs) {
        recs = [];
        recordsByContext.set(gl, recs);
      }
      recs.push({ target: target, name: name, orig: orig, wrapped: wrapped, onProto: onProto });
    }
    return true;
  }

  function makeDrawWrapper(orig, name) {
    var instIndex = -1;
    var baseIndex = -1;
    if (name === 'drawArraysInstanced') instIndex = 3;
    else if (name === 'drawElementsInstanced') instIndex = 4;
    else if (name === 'drawArraysInstancedBaseInstance') { instIndex = 3; baseIndex = 4; }
    else if (name === 'drawElementsInstancedBaseInstance') { instIndex = 4; baseIndex = 5; }
    if (instIndex < 0) {
      return function () {
        countDrawCall();
        return Reflect.apply(orig, this, arguments);
      };
    }
    return function () {
      countDrawCall();
      var instanceCount = arguments.length > instIndex ? arguments[instIndex] : 0;
      var baseInstance = baseIndex >= 0 && arguments.length > baseIndex ? arguments[baseIndex] : 0;
      countInstancedDraw(instanceCount, baseInstance);
      return Reflect.apply(orig, this, arguments);
    };
  }

  function makeUniformWrapper(orig, name) {
    var isBlock = name === 'uniformBlockBinding';
    return function () {
      counters.uniformCalls += 1;
      if (isBlock) counters.uniformBlockCalls += 1;
      return Reflect.apply(orig, this, arguments);
    };
  }

  function discoverUniformNames(gl) {
    var found = {};
    var i;
    for (i = 0; i < UNIFORM_METHODS.length; i += 1) found[UNIFORM_METHODS[i]] = true;
    var p = gl;
    var guard = 0;
    while (p && guard < 8) {
      var names = null;
      try { names = Object.getOwnPropertyNames(p); } catch (e) { names = null; }
      if (names) {
        for (i = 0; i < names.length; i += 1) {
          var n = names[i];
          if (n.length > 7 && n.slice(0, 7) === 'uniform') found[n] = true;
        }
      }
      p = Object.getPrototypeOf(p);
      guard += 1;
    }
    return found;
  }

  function isWebGLContext(gl) {
    if (!gl || typeof gl !== 'object') return false;
    try {
      if (typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext) return true;
      if (typeof WebGLRenderingContext !== 'undefined' && gl instanceof WebGLRenderingContext) return true;
    } catch (e) {}
    return typeof gl.drawArrays === 'function' || typeof gl.drawElements === 'function';
  }

  function wrapContext(gl) {
    if (!isWebGLContext(gl)) return null;
    if (wrappedContexts && wrappedContexts.has(gl)) return gl;
    try {
      // 绘制
      installMethod(gl, 'drawArrays', function (o) { return makeDrawWrapper(o, 'drawArrays'); });
      installMethod(gl, 'drawElements', function (o) { return makeDrawWrapper(o, 'drawElements'); });
      // WebGL1 可能完全没有实例化方法：只在存在时包装，不伪造
      installMethod(gl, 'drawArraysInstanced', function (o) { return makeDrawWrapper(o, 'drawArraysInstanced'); });
      installMethod(gl, 'drawElementsInstanced', function (o) { return makeDrawWrapper(o, 'drawElementsInstanced'); });
      installMethod(gl, 'drawArraysInstancedBaseInstance', function (o) { return makeDrawWrapper(o, 'drawArraysInstancedBaseInstance'); });
      installMethod(gl, 'drawElementsInstancedBaseInstance', function (o) { return makeDrawWrapper(o, 'drawElementsInstancedBaseInstance'); });

      // 状态切换
      installMethod(gl, 'useProgram', function (o) {
        return function () {
          var program = arguments.length > 0 ? arguments[0] : null;
          countUseProgram(program);
          return Reflect.apply(o, this, arguments);
        };
      });
      installMethod(gl, 'bindFramebuffer', function (o) {
        return function () {
          var target = arguments.length > 0 ? arguments[0] : 0;
          var fbo = arguments.length > 1 ? arguments[1] : null;
          countBindFramebuffer(target, fbo);
          return Reflect.apply(o, this, arguments);
        };
      });
      installMethod(gl, 'bindTexture', function (o) {
        return function () {
          counters.bindTextureCalls += 1;
          return Reflect.apply(o, this, arguments);
        };
      });

      // 缓冲上传
      installMethod(gl, 'bufferSubData', function (o) {
        return function () {
          counters.bufferSubDataCalls += 1;
          return Reflect.apply(o, this, arguments);
        };
      });
      installMethod(gl, 'bufferData', function (o) {
        return function () {
          counters.bufferDataCalls += 1;
          return Reflect.apply(o, this, arguments);
        };
      });

      // 纹理上传
      installMethod(gl, 'texImage2D', function (o) {
        return function () {
          counters.texImage2DCalls += 1;
          counters.texUploads += 1;
          return Reflect.apply(o, this, arguments);
        };
      });
      installMethod(gl, 'texSubImage2D', function (o) {
        return function () {
          counters.texSubImage2DCalls += 1;
          counters.texUploads += 1;
          return Reflect.apply(o, this, arguments);
        };
      });
      installMethod(gl, 'copyTexSubImage2D', function (o) {
        return function () {
          counters.copyTexSubImage2DCalls += 1;
          counters.texUploads += 1;
          return Reflect.apply(o, this, arguments);
        };
      });

      // uniform*
      var uniformNames = discoverUniformNames(gl);
      for (var uname in uniformNames) {
        if (Object.prototype.hasOwnProperty.call(uniformNames, uname)) {
          installMethod(gl, uname, function (o) { return makeUniformWrapper(o, uname); });
        }
      }
    } catch (err) {
      failedContexts += 1;
      recordError(err);
    }

    if (wrappedContexts) wrappedContexts.add(gl);
    contextsWrapped += 1;
    return gl;
  }

  function unwrap(gl) {
    if (!recordsByContext) return false;
    var recs = recordsByContext.get(gl);
    if (!recs) return false;
    for (var i = recs.length - 1; i >= 0; i -= 1) {
      var rec = recs[i];
      try {
        if (rec.onProto) {
          Object.defineProperty(rec.target, rec.name, {
            value: rec.orig,
            writable: true,
            configurable: true,
          });
        } else {
          try {
            Object.defineProperty(rec.target, rec.name, {
              value: rec.orig,
              writable: true,
              configurable: true,
            });
          } catch (e) {
            try { delete rec.target[rec.name]; } catch (e2) {}
          }
        }
      } catch (e) {}
    }
    recordsByContext.delete(gl);
    if (wrappedContexts) wrappedContexts.delete(gl);
    return true;
  }

  function patchGetContext() {
    if (getContextPatched) return true;
    var proto = null;
    if (typeof HTMLCanvasElement !== 'undefined' && HTMLCanvasElement && HTMLCanvasElement.prototype) {
      proto = HTMLCanvasElement.prototype;
    } else if (g.HTMLCanvasElement && g.HTMLCanvasElement.prototype) {
      proto = g.HTMLCanvasElement.prototype;
    }
    if (!proto || typeof proto.getContext !== 'function') return false;
    if (proto.getContext.__irGlGetContextPatched) {
      getContextPatched = true;
      return true;
    }
    getContextOriginal = proto.getContext;
    var patched = function (type) {
      var res = Reflect.apply(getContextOriginal, this, arguments);
      if (res && (type === 'webgl2' || type === 'webgl' || type === 'experimental-webgl')) {
        try { wrapContext(res); } catch (err) { recordError(err); }
      }
      return res;
    };
    try { Object.defineProperty(patched, '__irGlGetContextPatched', { value: true }); } catch (e) { patched.__irGlGetContextPatched = true; }
    try { Object.defineProperty(patched, '__irGlGetContextOrig', { value: getContextOriginal }); } catch (e) {}
    try {
      Object.defineProperty(proto, 'getContext', { value: patched, writable: true, configurable: true });
      if (proto.getContext === patched) {
        getContextPatched = true;
        return true;
      }
    } catch (e) {}
    try {
      proto.getContext = patched;
      if (proto.getContext === patched) {
        getContextPatched = true;
        return true;
      }
    } catch (e) {}
    return false;
  }

  function restoreGetContext() {
    var proto = null;
    if (typeof HTMLCanvasElement !== 'undefined' && HTMLCanvasElement && HTMLCanvasElement.prototype) {
      proto = HTMLCanvasElement.prototype;
    } else if (g.HTMLCanvasElement && g.HTMLCanvasElement.prototype) {
      proto = g.HTMLCanvasElement.prototype;
    }
    if (!proto || !getContextOriginal) return false;
    try {
      Object.defineProperty(proto, 'getContext', { value: getContextOriginal, writable: true, configurable: true });
      if (proto.getContext === getContextOriginal) {
        getContextPatched = false;
        getContextOriginal = null;
        return true;
      }
    } catch (e) {}
    return false;
  }

  function tagNameOf(tag) {
    if (tag === 1) return 'ui';
    if (tag === 2) return 'other';
    return 'unknown';
  }

  function status() {
    return {
      installed: true,
      version: 1,
      marker: MARKER,
      capacity: CAPACITY,
      autoFlush: AUTO_FLUSH,
      contextsWrapped: contextsWrapped,
      failedMethods: failedMethods,
      failedContexts: failedContexts,
      getContextPatched: getContextPatched,
      wrapOk: failedMethods === 0 && failedContexts === 0 && errorMessages.length === 0,
      errors: errorMessages.slice(),
    };
  }

  function snapshot() {
    var frames = [];
    var start = ringCount < CAPACITY ? 0 : ringWrite;
    var k, i, name;
    for (k = 0; k < ringCount; k += 1) {
      var slot = (start + k) % CAPACITY;
      var row = { frame: totalFrames - ringCount + k + 1 };
      for (i = 0; i < FIELD_NAMES.length; i += 1) {
        name = FIELD_NAMES[i];
        row[name] = ring[name][slot];
      }
      frames.push(row);
    }
    var totals = {};
    for (i = 0; i < FIELD_NAMES.length; i += 1) totals[FIELD_NAMES[i]] = 0;
    for (k = 0; k < frames.length; k += 1) {
      for (i = 0; i < FIELD_NAMES.length; i += 1) {
        name = FIELD_NAMES[i];
        totals[name] += frames[k][name];
      }
    }
    return {
      version: 1,
      marker: MARKER,
      capacity: CAPACITY,
      totalFrames: totalFrames,
      frameCount: frames.length,
      droppedFrames: droppedFrames,
      currentTag: tagNameOf(currentTag),
      uiPassDepth: uiPassDepth,
      buildRunDepth: buildRunDepth,
      unresolvedPassExits: unresolvedPassExits,
      invalidPassEntries: invalidPassEntries,
      wrap: status(),
      fields: FIELD_NAMES.slice(),
      totals: totals,
      frames: frames,
      pending: copyCounters(),
    };
  }

  function reset() {
    resetCurrentFrame();
    for (var i = 0; i < FIELD_NAMES.length; i += 1) ring[FIELD_NAMES[i]].fill(0);
    ringCount = 0;
    ringWrite = 0;
    droppedFrames = 0;
    totalFrames = 0;
    currentTag = 0;
    uiPassDepth = 0;
    buildRunDepth = 0;
    for (var j = 0; j < MAX_PASS_DEPTH; j += 1) passIsBuildRun[j] = 0;
    unresolvedPassExits = 0;
    invalidPassEntries = 0;
    lastProgram = null;
    lastFboGeneral = null;
    lastFboDraw = null;
    lastFboRead = null;
    resetInstanceRanges();
  }

  var manager = {
    __installed: true,
    version: 1,
    marker: MARKER,
    mark: mark,
    enterUiPass: enterUiPass,
    exitUiPass: exitUiPass,
    flushFrame: flushFrame,
    snapshot: snapshot,
    reset: reset,
    wrapContext: wrapContext,
    unwrap: unwrap,
    status: status,
    restoreGetContext: restoreGetContext,
  };
  probe.gl = manager;

  if (PATCH_GET_CONTEXT) patchGetContext();

  if (AUTO_FLUSH && typeof g.requestAnimationFrame === 'function') {
    var nativeRaf = g.requestAnimationFrame.bind(g);
    var loop = function () {
      flushFrame();
      nativeRaf(loop);
    };
    nativeRaf(loop);
  }
})();`;
}
