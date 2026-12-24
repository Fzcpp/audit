/**
 * audit 自有域探针（docs/06 §6.4）：不改 typora 源码，在页面注入层统计
 * - wasm `instance.exports.kernel_step` 实际调用次数（WebAssembly.instantiate / instantiateStreaming / WXWebAssembly.instantiate）
 * - canvas 2D `measureText` 实际调用次数
 *
 * 暴露 `window.__irProbe.kernelStepCalls`、`window.__irProbe.canvasMeasureTextCalls`
 * 以及 `window.__irProbe.domain.snapshot()/reset()/flushFrame()` 的按帧 delta 环。
 */

export const DOMAIN_PROBES_VERSION = 1;
export const DOMAIN_PROBES_MARKER = '__IR_DOMAIN_PROBES_V1__';
export const DOMAIN_PROBES_RING_CAPACITY = 4096;

export const DOMAIN_PROBE_FIELDS = Object.freeze([
  'kernelStepCalls',
  'canvasMeasureTextCalls',
]);

export function normalizeDomainProbeCapacity(capacity) {
  const value = capacity === undefined ? DOMAIN_PROBES_RING_CAPACITY : capacity;
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`domain-probes capacity must be a positive integer, got ${capacity}`);
  }
  return value;
}

/**
 * 生成可注入页面的脚本字符串（ctx.addInitScript / vm）。
 * @param {{ capacity?: number, autoFlush?: boolean, patchWebAssembly?: boolean, patchMeasureText?: boolean, patchWx?: boolean }} [options]
 * @returns {string}
 */
export function buildDomainProbesInitScript(options = {}) {
  const capacity = normalizeDomainProbeCapacity(options.capacity);
  const autoFlush = options.autoFlush !== false;
  const patchWebAssembly = options.patchWebAssembly !== false;
  const patchMeasureText = options.patchMeasureText !== false;
  const patchWx = options.patchWx !== false;

  return `(function () {
  'use strict';
  var MARKER = ${JSON.stringify(DOMAIN_PROBES_MARKER)};
  var g = (typeof window !== 'undefined' && window) || (typeof globalThis !== 'undefined' && globalThis) || this;
  if (!g) return;
  var probe = g.__irProbe || (g.__irProbe = {});
  if (probe.domain && probe.domain.__installed) return;

  var CAPACITY = ${capacity};
  var AUTO_FLUSH = ${autoFlush ? 'true' : 'false'};
  var PATCH_WASM = ${patchWebAssembly ? 'true' : 'false'};
  var PATCH_MEASURE = ${patchMeasureText ? 'true' : 'false'};
  var PATCH_WX = ${patchWx ? 'true' : 'false'};

  if (typeof probe.kernelStepCalls !== 'number' || !isFinite(probe.kernelStepCalls)) probe.kernelStepCalls = 0;
  if (typeof probe.canvasMeasureTextCalls !== 'number' || !isFinite(probe.canvasMeasureTextCalls)) probe.canvasMeasureTextCalls = 0;

  var ringKernel = new Float64Array(CAPACITY);
  var ringMeasure = new Float64Array(CAPACITY);
  var ringCount = 0;
  var ringWrite = 0;
  var droppedFrames = 0;
  var totalFrames = 0;
  var lastKernel = probe.kernelStepCalls;
  var lastMeasure = probe.canvasMeasureTextCalls;

  var webAssemblyPatched = false;
  var instantiateStreamingPatched = false;
  var wxPatched = false;
  var measureTextPatched = false;
  var instancesWrapped = 0;
  var wrappersInstalled = 0;
  var exportsProxied = 0;
  var instancesWithoutKernelStep = 0;
  var errors = [];

  var wrappedExportsByOriginal = typeof WeakMap === 'function' ? new WeakMap() : null;
  var wrappedInstancesByOriginal = typeof WeakMap === 'function' ? new WeakMap() : null;

  function recordError(err) {
    if (errors.length < 5) {
      var text = '';
      try { text = String(err && err.message ? err.message : err); } catch (e) { text = 'unknown-error'; }
      errors.push(text.slice(0, 200));
    }
  }

  function flushFrame() {
    var k = probe.kernelStepCalls;
    var m = probe.canvasMeasureTextCalls;
    var dk = k - lastKernel;
    var dm = m - lastMeasure;
    lastKernel = k;
    lastMeasure = m;
    totalFrames += 1;
    if (ringCount < CAPACITY) ringCount += 1; else droppedFrames += 1;
    ringKernel[ringWrite] = dk;
    ringMeasure[ringWrite] = dm;
    ringWrite += 1;
    if (ringWrite >= CAPACITY) ringWrite = 0;
  }

  function snapshot() {
    var frames = [];
    var start = ringCount < CAPACITY ? 0 : ringWrite;
    var sumK = 0;
    var sumM = 0;
    for (var k = 0; k < ringCount; k += 1) {
      var slot = (start + k) % CAPACITY;
      var dk = ringKernel[slot];
      var dm = ringMeasure[slot];
      sumK += dk;
      sumM += dm;
      frames.push({
        frame: totalFrames - ringCount + k + 1,
        kernelStepCalls: dk,
        canvasMeasureTextCalls: dm,
      });
    }
    return {
      version: 1,
      marker: MARKER,
      capacity: CAPACITY,
      kernelStepCalls: probe.kernelStepCalls,
      canvasMeasureTextCalls: probe.canvasMeasureTextCalls,
      totalFrames: totalFrames,
      frameCount: frames.length,
      droppedFrames: droppedFrames,
      fields: ['kernelStepCalls', 'canvasMeasureTextCalls'],
      totals: { kernelStepCalls: sumK, canvasMeasureTextCalls: sumM },
      frames: frames,
      wrap: status(),
    };
  }

  function reset() {
    probe.kernelStepCalls = 0;
    probe.canvasMeasureTextCalls = 0;
    lastKernel = 0;
    lastMeasure = 0;
    ringKernel.fill(0);
    ringMeasure.fill(0);
    ringCount = 0;
    ringWrite = 0;
    droppedFrames = 0;
    totalFrames = 0;
  }

  function status() {
    return {
      installed: true,
      version: 1,
      marker: MARKER,
      capacity: CAPACITY,
      autoFlush: AUTO_FLUSH,
      webAssemblyPatched: webAssemblyPatched,
      instantiateStreamingPatched: instantiateStreamingPatched,
      wxPatched: wxPatched,
      measureTextPatched: measureTextPatched,
      wrappersInstalled: wrappersInstalled,
      instancesWrapped: instancesWrapped,
      exportsProxied: exportsProxied,
      instancesWithoutKernelStep: instancesWithoutKernelStep,
      errors: errors.slice(),
    };
  }

  function markFunction(fn, markerProp, value) {
    try {
      Object.defineProperty(fn, markerProp, { value: value === undefined ? true : value });
    } catch (e) {
      try { fn[markerProp] = value === undefined ? true : value; } catch (e2) {}
    }
  }

  // ---- kernel_step 包装 ----
  // 真实 WebAssembly exports 的属性是 non-writable / non-configurable，
  // 直接 Proxy(exports) 的 get 陷阱会触发 Proxy 不变量 TypeError；且实例 exports
  // 不可原地改写。这里用「空 target 的合成 exports Proxy」转发全部真实属性，
  // 只把 kernel_step 换成计数包装（target 可扩展、无自有属性，Proxy 不变量安全）。
  function wrapExports(exports) {
    if (!exports || typeof exports !== 'object') return exports;
    var step;
    try { step = exports.kernel_step; } catch (e) { return exports; }
    if (typeof step !== 'function') return exports;
    if (step.__irKernelStepWrapped) return exports;
    if (wrappedExportsByOriginal) {
      var cached = wrappedExportsByOriginal.get(exports);
      if (cached) return cached;
    }
    var wrappedStep = function () {
      probe.kernelStepCalls += 1;
      return Reflect.apply(step, this, arguments);
    };
    markFunction(wrappedStep, '__irKernelStepWrapped', true);
    wrappersInstalled += 1;

    var exportsProxy = new Proxy({}, {
      get: function (target, prop) {
        if (prop === 'kernel_step') return wrappedStep;
        return Reflect.get(exports, prop, exports);
      },
      has: function (target, prop) {
        if (prop === 'kernel_step') return true;
        return Reflect.has(exports, prop);
      },
      ownKeys: function () {
        return Reflect.ownKeys(exports);
      },
      getOwnPropertyDescriptor: function (target, prop) {
        if (prop === 'kernel_step') {
          return { value: wrappedStep, writable: false, enumerable: true, configurable: true };
        }
        var desc;
        try { desc = Object.getOwnPropertyDescriptor(exports, prop); } catch (e) { desc = null; }
        if (!desc) return undefined;
        return {
          value: desc.value,
          writable: Boolean(desc.writable),
          enumerable: Boolean(desc.enumerable),
          configurable: true,
        };
      },
      getPrototypeOf: function () {
        return Object.getPrototypeOf(exports);
      },
      set: function () { return false; },
      defineProperty: function () { return false; },
      deleteProperty: function () { return false; },
    });
    exportsProxied += 1;
    if (wrappedExportsByOriginal) wrappedExportsByOriginal.set(exports, exportsProxy);
    return exportsProxy;
  }

  function wrapInstance(instance) {
    if (!instance || typeof instance !== 'object') return instance;
    if (wrappedInstancesByOriginal) {
      var cached = wrappedInstancesByOriginal.get(instance);
      if (cached) return cached;
    }
    var exports;
    try { exports = instance.exports; } catch (e) { return instance; }
    if (!exports || typeof exports !== 'object') return instance;
    var wrappedExports;
    try { wrappedExports = wrapExports(exports); } catch (e) { recordError(e); return instance; }
    if (wrappedExports === exports) {
      var step;
      try { step = exports.kernel_step; } catch (e) { step = null; }
      if (typeof step !== 'function') instancesWithoutKernelStep += 1;
      if (wrappedInstancesByOriginal) wrappedInstancesByOriginal.set(instance, instance);
      return instance;
    }
    var proxy = new Proxy(instance, {
      get: function (target, prop, receiver) {
        if (prop === 'exports') return wrappedExports;
        return Reflect.get(target, prop, receiver);
      },
    });
    instancesWrapped += 1;
    if (wrappedInstancesByOriginal) {
      wrappedInstancesByOriginal.set(instance, proxy);
      wrappedInstancesByOriginal.set(proxy, proxy);
    }
    return proxy;
  }

  function wrapInstantiateResult(result) {
    if (!result || typeof result !== 'object') return result;
    if (result.instance && typeof result.instance === 'object') {
      var wrappedInstance;
      try { wrappedInstance = wrapInstance(result.instance); } catch (e) { recordError(e); return result; }
      if (wrappedInstance === result.instance) return result;
      var out = {};
      for (var key in result) {
        if (Object.prototype.hasOwnProperty.call(result, key)) out[key] = result[key];
      }
      out.instance = wrappedInstance;
      return out;
    }
    if (result.exports && typeof result.exports === 'object') {
      try { return wrapInstance(result); } catch (e) { recordError(e); return result; }
    }
    return result;
  }

  function wrapResultMaybePromise(value) {
    if (value && typeof value.then === 'function') {
      return value.then(wrapInstantiateResult);
    }
    return wrapInstantiateResult(value);
  }

  function patchMethod(target, name, makeWrapper) {
    if (!target) return false;
    var orig;
    try { orig = target[name]; } catch (e) { return false; }
    if (typeof orig !== 'function') return false;
    if (orig.__irDomainWrapped) return true;
    var wrapped;
    try { wrapped = makeWrapper(orig); } catch (e) { recordError(e); return false; }
    markFunction(wrapped, '__irDomainWrapped', true);
    markFunction(wrapped, '__irDomainOriginal', orig);
    var ok = false;
    try {
      Object.defineProperty(target, name, { value: wrapped, writable: true, configurable: true });
      ok = target[name] === wrapped;
    } catch (e) {}
    if (!ok) {
      try {
        target[name] = wrapped;
        ok = target[name] === wrapped;
      } catch (e) {}
    }
    return ok;
  }

  if (PATCH_WASM) {
    try {
      var WA = g.WebAssembly || (typeof WebAssembly !== 'undefined' ? WebAssembly : null);
      if (WA) {
        webAssemblyPatched = patchMethod(WA, 'instantiate', function (orig) {
          return function () {
            return wrapResultMaybePromise(Reflect.apply(orig, this, arguments));
          };
        });
        instantiateStreamingPatched = patchMethod(WA, 'instantiateStreaming', function (orig) {
          return function () {
            return wrapResultMaybePromise(Reflect.apply(orig, this, arguments));
          };
        });
      }
    } catch (e) { recordError(e); }
  }

  if (PATCH_WX) {
    try {
      var WXA = g.WXWebAssembly || (typeof WXWebAssembly !== 'undefined' ? WXWebAssembly : null);
      if (WXA) {
        var okWx = patchMethod(WXA, 'instantiate', function (orig) {
          return function () {
            return wrapResultMaybePromise(Reflect.apply(orig, this, arguments));
          };
        });
        wxPatched = okWx;
      }
    } catch (e) { recordError(e); }
  }

  // ---- canvas measureText 包装 ----
  function patchMeasureText(Ctor) {
    if (!Ctor || !Ctor.prototype) return false;
    var proto = Ctor.prototype;
    if (proto.measureText && proto.measureText.__irDomainWrapped) return true;
    var orig;
    try { orig = proto.measureText; } catch (e) { return false; }
    if (typeof orig !== 'function') return false;
    var wrapped = function () {
      probe.canvasMeasureTextCalls += 1;
      return Reflect.apply(orig, this, arguments);
    };
    markFunction(wrapped, '__irDomainWrapped', true);
    markFunction(wrapped, '__irDomainOriginal', orig);
    var ok = false;
    try {
      Object.defineProperty(proto, 'measureText', { value: wrapped, writable: true, configurable: true });
      ok = proto.measureText === wrapped;
    } catch (e) {}
    if (!ok) {
      try {
        proto.measureText = wrapped;
        ok = proto.measureText === wrapped;
      } catch (e) {}
    }
    return ok;
  }

  if (PATCH_MEASURE) {
    try {
      var c2d = g.CanvasRenderingContext2D || (typeof CanvasRenderingContext2D !== 'undefined' ? CanvasRenderingContext2D : null);
      var off2d = g.OffscreenCanvasRenderingContext2D || (typeof OffscreenCanvasRenderingContext2D !== 'undefined' ? OffscreenCanvasRenderingContext2D : null);
      var m1 = patchMeasureText(c2d);
      var m2 = patchMeasureText(off2d);
      measureTextPatched = m1 || m2;
    } catch (e) { recordError(e); }
  }

  probe.domain = {
    __installed: true,
    version: 1,
    marker: MARKER,
    flushFrame: flushFrame,
    snapshot: snapshot,
    reset: reset,
    status: status,
  };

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
