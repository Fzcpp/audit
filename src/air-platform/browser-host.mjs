/**
 * 浏览器宿主壳：实现 air-contracts/platform-contract.mjs 的 AirHostPlatform 全部 13 个方法，
 * 另含 publishDiagnostics / readDiagnostics（挂载 env.globalThis.__audit）。
 *
 * 边界约定：
 * - 本模块是唯一允许触达浏览器能力的边界，但所有能力（document、window、performance、
 *   requestAnimationFrame、FontFace、ResizeObserver、fetch、createImageBitmap、globalThis）
 *   一律经注入的 `env` 访问；零 Node 内置模块导入、零 DOM 全局标识符、无外部依赖。
 * - 仅创建一张屏幕 canvas（id="air-canvas"，挂入 env.document.body），不创建任何其它 DOM UI 节点；
 *   decodeImage / 字形栅格化均不向 DOM 插入节点。`options.canvas` 注入既有 canvas 时跳过自建与挂载，
 *   `options.gl` 注入既有 WebGL2 context 时跳过二次 `getContext`。
 * - WebGL2 缺失时 fail-fast：抛 Error("WebGL2 required: no fallback")，绝不回退 webgl / 2d。
 * - `options.contextAttributes` 与默认属性合并：只接受已知键且类型/枚举合法，非法一律抛 TypeError。
 */

import { AUDIT_GLOBAL_NAME } from '../air-contracts/diagnostics-contract.mjs';
import { normalizePointerLike } from './input-transform.mjs';
import { createGlyphRasterizer } from './browser-glyph-rasterizer.mjs';

export const SCREEN_CANVAS_ID = 'air-canvas';
export const WEBGL2_REQUIRED_MESSAGE = 'WebGL2 required: no fallback';

export const WEBGL2_CONTEXT_ATTRIBUTES = Object.freeze({
  alpha: true,
  premultipliedAlpha: true,
  antialias: false,
  depth: false,
  stencil: true,
  desynchronized: false,
  powerPreference: 'high-performance',
});

const WEBGL2_BOOLEAN_CONTEXT_KEYS = Object.freeze([
  'alpha',
  'depth',
  'stencil',
  'antialias',
  'premultipliedAlpha',
  'preserveDrawingBuffer',
  'failIfMajorPerformanceCaveat',
  'desynchronized',
]);

const WEBGL2_POWER_PREFERENCES = Object.freeze(['default', 'low-power', 'high-performance']);

const WEBGL2_VALID_CONTEXT_KEYS = new Set([...WEBGL2_BOOLEAN_CONTEXT_KEYS, 'powerPreference']);

const BROWSER_HOST_OPTION_KEYS = Object.freeze(['contextAttributes', 'canvas', 'gl']);

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

function resolveContextAttributes(overrides) {
  if (overrides === undefined) {
    return { ...WEBGL2_CONTEXT_ATTRIBUTES };
  }
  if (!isPlainObject(overrides)) {
    throw new TypeError('createBrowserHost: options.contextAttributes must be a plain object');
  }
  for (const key of Object.keys(overrides)) {
    if (!WEBGL2_VALID_CONTEXT_KEYS.has(key)) {
      throw new TypeError(`createBrowserHost: options.contextAttributes has unknown key "${key}" (allowed: ${[...WEBGL2_VALID_CONTEXT_KEYS].join(', ')})`);
    }
    const value = overrides[key];
    if (key === 'powerPreference') {
      if (!WEBGL2_POWER_PREFERENCES.includes(value)) {
        throw new TypeError(`createBrowserHost: options.contextAttributes.powerPreference must be one of ${WEBGL2_POWER_PREFERENCES.join(', ')}`);
      }
    } else if (typeof value !== 'boolean') {
      throw new TypeError(`createBrowserHost: options.contextAttributes.${key} must be a boolean`);
    }
  }
  return { ...WEBGL2_CONTEXT_ATTRIBUTES, ...overrides };
}

function resolveBrowserHostOptions(options) {
  if (options === undefined) {
    return { canvas: undefined, gl: undefined, contextAttributes: undefined };
  }
  if (!isPlainObject(options)) {
    throw new TypeError('createBrowserHost: options must be a plain object');
  }
  for (const key of Object.keys(options)) {
    if (!BROWSER_HOST_OPTION_KEYS.includes(key)) {
      throw new TypeError(`createBrowserHost: unknown option "${key}" (allowed: ${BROWSER_HOST_OPTION_KEYS.join(', ')})`);
    }
  }
  const canvas = options.canvas;
  const gl = options.gl;
  if (canvas !== undefined && (canvas === null || (typeof canvas !== 'object' && typeof canvas !== 'function'))) {
    throw new TypeError('createBrowserHost: options.canvas must be an object');
  }
  if (gl !== undefined && (gl === null || (typeof gl !== 'object' && typeof gl !== 'function'))) {
    throw new TypeError('createBrowserHost: options.gl must be an object');
  }
  if (gl !== undefined && canvas !== undefined) {
    const glCanvas = gl.canvas;
    if (glCanvas !== undefined && glCanvas !== canvas) {
      throw new TypeError('createBrowserHost: options.gl.canvas does not match options.canvas');
    }
  }
  return { canvas, gl, contextAttributes: options.contextAttributes };
}

/**
 * onInput 在画布上订阅的原生事件集合：Pointer Events 与 wheel。
 * 触摸的唯一规范流是 Pointer Events：真实浏览器对一次物理触摸同时触发
 * pointer*(pointerType='touch') 与 touch*，两者都转发会让下游 air-input 收到双份
 * 手势（重复 pointerdown/pointerup/click detail=2）。浏览器为触摸指针分配不与鼠标/
 * 笔冲突的 pointerId，且 normalizePointerLike 原样转发 pointerType，所以订阅
 * pointer* 已覆盖触摸 tap/drag 并天然逐指对应（多指同时抬起/pointercancel 各指针
 * 一条）。原始 touch* 不在此订阅、也不经 onInput 转发（normalizePointerLike 仍支持
 * 直接调用方归一化 touch*）。
 * 键盘事件单独挂在 window 上（见 WINDOW_KEY_EVENTS）；返回的 unsubscribe 会移除
 * 以下全部监听器。
 */
export const CANVAS_INPUT_EVENTS = Object.freeze([
  'pointerdown',
  'pointermove',
  'pointerup',
  'pointercancel',
  'wheel',
]);

export const WINDOW_KEY_EVENTS = Object.freeze(['keydown', 'keyup']);

function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function isArrayBuffer(value) {
  return value instanceof ArrayBuffer
    || (value !== null && typeof value === 'object' && Object.prototype.toString.call(value) === '[object ArrayBuffer]');
}

/**
 * @param {object} env 注入的浏览器环境
 * @param {object} [options]
 * @param {object} [options.contextAttributes] 与 WEBGL2_CONTEXT_ATTRIBUTES 合并的 WebGL2 上下文属性覆盖（已知键校验，非法抛 TypeError）
 * @param {object} [options.canvas] 注入既有屏幕 canvas，跳过自建与挂载；getWebGL2Context 在其上取上下文
 * @param {object} [options.gl] 注入既有 WebGL2 context，跳过 getContext；与 canvas 同传时校验 gl.canvas 一致
 */
export function createBrowserHost(env, options) {
  if (!env || typeof env !== 'object') {
    throw new TypeError('createBrowserHost requires an injected env object');
  }
  const resolvedOptions = resolveBrowserHostOptions(options);
  const contextAttributes = resolvedOptions.contextAttributes === undefined
    ? { ...WEBGL2_CONTEXT_ATTRIBUTES }
    : resolveContextAttributes(resolvedOptions.contextAttributes);

  let screenCanvas = resolvedOptions.canvas !== undefined ? resolvedOptions.canvas : null;
  let glContext = resolvedOptions.gl !== undefined ? resolvedOptions.gl : null;
  let glError = null;
  const glyphRasterizer = createGlyphRasterizer({ env });

  function getScreenCanvas() {
    if (screenCanvas) return screenCanvas;
    if (glContext && glContext.canvas && typeof glContext.canvas === 'object') {
      screenCanvas = glContext.canvas;
      return screenCanvas;
    }
    const doc = env.document;
    if (!doc || typeof doc.createElement !== 'function') {
      throw new Error('BrowserHost.getScreenCanvas requires env.document.createElement');
    }
    const canvas = doc.createElement('canvas');
    if (!canvas || typeof canvas !== 'object') {
      throw new Error('BrowserHost.getScreenCanvas: env.document.createElement("canvas") returned invalid element');
    }
    if (canvas.id !== SCREEN_CANVAS_ID) canvas.id = SCREEN_CANVAS_ID;
    if (doc.body && typeof doc.body.appendChild === 'function') {
      doc.body.appendChild(canvas);
    }
    screenCanvas = canvas;
    return screenCanvas;
  }

  function getWebGL2Context() {
    if (glContext) return glContext;
    if (glError) throw glError;
    if (resolvedOptions.gl !== undefined) {
      glContext = resolvedOptions.gl;
      return glContext;
    }
    const canvas = getScreenCanvas();
    if (typeof canvas.getContext !== 'function') {
      glError = new Error(WEBGL2_REQUIRED_MESSAGE);
      throw glError;
    }
    const ctx = canvas.getContext('webgl2', { ...contextAttributes });
    if (!ctx) {
      glError = new Error(WEBGL2_REQUIRED_MESSAGE);
      throw glError;
    }
    glContext = ctx;
    return glContext;
  }

  function getContextAttributes() {
    return Object.freeze({ ...contextAttributes });
  }

  function getViewport() {
    const win = env.window && typeof env.window === 'object' ? env.window : {};
    const width = finiteOr(win.innerWidth, finiteOr(env.innerWidth, 0));
    const height = finiteOr(win.innerHeight, finiteOr(env.innerHeight, 0));
    const rawDpr = finiteOr(win.devicePixelRatio, finiteOr(env.devicePixelRatio, 1));
    const dpr = rawDpr > 0 ? rawDpr : 1;
    return { width, height, dpr };
  }

  function now() {
    if (env.performance && typeof env.performance.now === 'function') {
      return env.performance.now();
    }
    return Date.now();
  }

  function requestFrame(cb) {
    if (typeof cb !== 'function') {
      throw new TypeError('BrowserHost.requestFrame requires a callback function');
    }
    if (typeof env.requestAnimationFrame === 'function') {
      return env.requestAnimationFrame(cb);
    }
    if (env.window && typeof env.window.requestAnimationFrame === 'function') {
      return env.window.requestAnimationFrame(cb);
    }
    throw new Error('BrowserHost.requestFrame: requestAnimationFrame unavailable');
  }

  function cancelFrame(id) {
    if (typeof env.cancelAnimationFrame === 'function') {
      env.cancelAnimationFrame(id);
      return;
    }
    if (env.window && typeof env.window.cancelAnimationFrame === 'function') {
      env.window.cancelAnimationFrame(id);
      return;
    }
    throw new Error('BrowserHost.cancelFrame: cancelAnimationFrame unavailable');
  }

  function loadFont(family, bytes) {
    return glyphRasterizer.loadFont(family, bytes);
  }

  function rasterizeGlyph(codePoint, font) {
    return glyphRasterizer.rasterizeGlyph(codePoint, font);
  }

  function normalizeDecoded(out) {
    if (!out || typeof out !== 'object') {
      throw new Error('BrowserHost.decodeImage: image decoder returned null');
    }
    if (
      out.image && typeof out.image === 'object'
      && Number.isFinite(out.width) && Number.isFinite(out.height)
    ) {
      return { image: out.image, width: out.width, height: out.height };
    }
    if (Number.isFinite(out.width) && Number.isFinite(out.height)) {
      return { image: out, width: out.width, height: out.height };
    }
    throw new Error('BrowserHost.decodeImage: decoded image has no numeric width/height');
  }

  function wrapBlob(bytes) {
    if (typeof env.Blob === 'function') return new env.Blob([bytes]);
    return bytes;
  }

  async function decodeImage(srcOrBytes) {
    const isUrl = typeof srcOrBytes === 'string';
    const isBinary = ArrayBuffer.isView(srcOrBytes) || isArrayBuffer(srcOrBytes);
    if (!isUrl && !isBinary) {
      throw new TypeError('BrowserHost.decodeImage requires a URL string or binary bytes');
    }
    if (typeof env.decodeImage === 'function') {
      return normalizeDecoded(await env.decodeImage(srcOrBytes));
    }
    if (typeof env.createImageBitmap !== 'function') {
      throw new Error('BrowserHost.decodeImage requires env.createImageBitmap or env.decodeImage hook');
    }
    let input = srcOrBytes;
    if (typeof srcOrBytes === 'string') {
      if (typeof env.fetch !== 'function') {
        throw new Error('BrowserHost.decodeImage(url) requires env.fetch');
      }
      const res = await env.fetch(srcOrBytes);
      if (!res) throw new Error(`BrowserHost: decodeImage fetch failed for ${srcOrBytes}`);
      if (res.ok === false) {
        throw new Error(`BrowserHost: decodeImage fetch failed (${res.status}) for ${srcOrBytes}`);
      }
      if (typeof res.blob === 'function') input = await res.blob();
      else if (typeof res.arrayBuffer === 'function') input = await res.arrayBuffer();
      else input = res;
    } else if (srcOrBytes instanceof Uint8Array) {
      input = wrapBlob(srcOrBytes);
    } else if (ArrayBuffer.isView(srcOrBytes)) {
      input = wrapBlob(new Uint8Array(srcOrBytes.buffer, srcOrBytes.byteOffset, srcOrBytes.byteLength));
    } else {
      input = wrapBlob(new Uint8Array(srcOrBytes));
    }
    const image = await env.createImageBitmap(input);
    return normalizeDecoded(image);
  }

  async function fetchBytes(url) {
    if (typeof url !== 'string' || url.length === 0) {
      throw new TypeError('BrowserHost.fetchBytes requires a non-empty url string');
    }
    if (typeof env.fetch !== 'function') {
      throw new Error('BrowserHost.fetchBytes requires env.fetch');
    }
    const res = await env.fetch(url);
    if (!res) throw new Error(`BrowserHost: fetch failed for ${url}`);
    if (res.ok === false) throw new Error(`BrowserHost: fetch failed (${res.status}) for ${url}`);
    if (typeof res.arrayBuffer === 'function') {
      const buf = await res.arrayBuffer();
      if (ArrayBuffer.isView(buf)) {
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      }
      if (isArrayBuffer(buf)) return new Uint8Array(buf);
      throw new Error(`BrowserHost: fetch response arrayBuffer() returned invalid data for ${url}`);
    }
    if (ArrayBuffer.isView(res)) {
      return new Uint8Array(res.buffer, res.byteOffset, res.byteLength);
    }
    if (isArrayBuffer(res)) return new Uint8Array(res);
    throw new Error(`BrowserHost: fetch response has no arrayBuffer() for ${url}`);
  }

  function canvasRectOf(canvas) {
    if (canvas && typeof canvas.getBoundingClientRect === 'function') {
      const raw = canvas.getBoundingClientRect();
      if (raw && typeof raw === 'object') {
        return {
          left: finiteOr(raw.left, 0),
          top: finiteOr(raw.top, 0),
          width: finiteOr(raw.width, 0),
          height: finiteOr(raw.height, 0),
        };
      }
    }
    return { left: 0, top: 0, width: finiteOr(canvas && canvas.width, 0), height: finiteOr(canvas && canvas.height, 0) };
  }

  function onInput(cb) {
    if (typeof cb !== 'function') {
      throw new TypeError('BrowserHost.onInput requires a callback function');
    }
    const canvas = getScreenCanvas();
    if (typeof canvas.addEventListener !== 'function') {
      throw new Error('BrowserHost.onInput: screen canvas lacks addEventListener');
    }
    const win = env.window;
    if (!win || typeof win.addEventListener !== 'function') {
      throw new Error('BrowserHost.onInput: env.window.addEventListener is required for keyboard events');
    }

    const attached = [];
    let active = true;

    function attach(target, type) {
      const handler = (rawEv) => {
        if (!active) return;
        const options = target === canvas
          ? { canvasRect: canvasRectOf(canvas), now: () => now() }
          : { canvasRect: { left: 0, top: 0 }, now: () => now() };
        const normalized = normalizePointerLike(rawEv, options);
        if (normalized) cb(normalized);
      };
      target.addEventListener(type, handler);
      attached.push([target, type, handler]);
    }

    for (const type of CANVAS_INPUT_EVENTS) attach(canvas, type);
    for (const type of WINDOW_KEY_EVENTS) attach(win, type);

    return function unsubscribeInput() {
      if (!active) return;
      active = false;
      for (const [target, type, handler] of attached) {
        if (typeof target.removeEventListener === 'function') {
          target.removeEventListener(type, handler);
        }
      }
      attached.length = 0;
    };
  }

  function onResize(cb) {
    if (typeof cb !== 'function') {
      throw new TypeError('BrowserHost.onResize requires a callback function');
    }
    if (typeof env.ResizeObserver === 'function') {
      const target = getScreenCanvas();
      const Observer = env.ResizeObserver;
      let active = true;
      const observer = new Observer(() => {
        if (active) cb(getViewport());
      });
      observer.observe(target);
      return function unobserve() {
        if (!active) return;
        active = false;
        observer.disconnect();
      };
    }
    const win = env.window;
    if (win && typeof win.addEventListener === 'function' && typeof win.removeEventListener === 'function') {
      let active = true;
      const handler = () => {
        if (active) cb(getViewport());
      };
      win.addEventListener('resize', handler);
      return function offResize() {
        if (!active) return;
        active = false;
        win.removeEventListener('resize', handler);
      };
    }
    throw new Error('BrowserHost.onResize requires env.ResizeObserver or env.window resize events');
  }

  function createDocumentShim(createDocumentFn) {
    const factory = createDocumentFn === undefined && typeof env.createDocument === 'function'
      ? env.createDocument
      : createDocumentFn;
    if (typeof factory !== 'function') {
      throw new TypeError('BrowserHost.createDocumentShim requires the injected document factory function');
    }
    return factory(host);
  }

  function diagnosticsTarget() {
    return env.globalThis && typeof env.globalThis === 'object' ? env.globalThis : env;
  }

  function publishDiagnostics(snapshot) {
    if (snapshot === null || typeof snapshot !== 'object') {
      throw new TypeError('BrowserHost.publishDiagnostics requires a snapshot object');
    }
    diagnosticsTarget()[AUDIT_GLOBAL_NAME] = snapshot;
    return snapshot;
  }

  function readDiagnostics() {
    const target = diagnosticsTarget();
    const value = target[AUDIT_GLOBAL_NAME];
    return value === undefined ? null : value;
  }

  const host = {
    getScreenCanvas,
    getWebGL2Context,
    getContextAttributes,
    getViewport,
    now,
    requestFrame,
    cancelFrame,
    loadFont,
    rasterizeGlyph,
    decodeImage,
    fetchBytes,
    onInput,
    onResize,
    createDocumentShim,
    publishDiagnostics,
    readDiagnostics,
  };

  return host;
}
