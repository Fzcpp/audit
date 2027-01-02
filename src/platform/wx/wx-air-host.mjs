/**
 * WeChat AirHostPlatform host implementation (pure ESM, wx/browser/Node safe;
 * zero node:* imports, no dynamic code evaluation, no ambient DOM/window globals).
 *
 * `createWxAirHost(options?) -> AirHostPlatform` implementing all 13 methods
 * from air-contracts/platform-contract.mjs for the Phase E wx boot (same Web
 * stack via AirHostPlatform):
 *
 * - getScreenCanvas: options.screenCanvas / options.canvas when injected (real
 *   wx boot passes the already-created main canvas so a second screen canvas is
 *   never created); otherwise lazily calls wx.createCanvas() ONCE and caches
 *   the singleton (WeChat's first wx.createCanvas() is the on-screen canvas).
 * - getWebGL2Context: screenCanvas.getContext('webgl2', options.glAttributes ||
 *   { alpha: false, antialias: true, preserveDrawingBuffer: false }) only —
 *   NEVER falls back to 'webgl' / 'experimental-webgl' / '2d'. Returns null,
 *   a thrown getContext, a lost context, or a context lacking WebGL2-only
 *   methods (texStorage2D + one of drawArraysInstanced / drawElementsInstanced /
 *   createVertexArray) all fail fast with WX_AIR_HOST_WEBGL2_REQUIRED. The
 *   context (or the first error) is cached once.
 * - getViewport: live wx.getWindowInfo() (else wx.getSystemInfoSync()) ->
 *   { width: windowWidth, height: windowHeight, dpr: pixelRatio || 1 }.
 *   ADR-037: missing window info APIs, thrown host errors, or non-finite
 *   windowWidth/windowHeight fail closed with typed WxAirHostError
 *   (WX_AIR_HOST_VIEWPORT_UNAVAILABLE, with cause on host throw); never
 *   substitutes a default { width: 0, height: 0, dpr: 1 } viewport.
 * - now: options.now / host global performance.now (GameGlobal / window / self
 *   / global; ES2018-safe host-global lookup, no ES2019+ global-object
 *   builtin) when available, else Date.now, clamped non-decreasing (monotonic ms).
 *   Clock source is chosen by availability only: a throwing or non-finite
 *   options.now / performance.now fails closed with WX_AIR_HOST_CLOCK_FAILED
 *   (and cause on throw) instead of falling back to another clock.
 * - requestFrame / cancelFrame: prefers screenCanvas.requestAnimationFrame /
 *   cancelAnimationFrame when present (wx main canvas exposes rAF on some
 *   clients), else wx.requestAnimationFrame / wx.cancelAnimationFrame (the
 *   idiom verified in platform/wx/wx-env.mjs), else the host global
 *   requestAnimationFrame. wx.createCanvas() errors propagate fail-closed
 *   (CANVAS_UNAVAILABLE with cause); cancelling on a backend without
 *   cancelAnimationFrame fails closed with RAF_UNAVAILABLE (never a noop).
 * - loadFont(family, bytes): delegates to loadWxFontBytes (file write under
 *   __audit_fonts/ + wx.loadFont + family mapping cache).
 * - rasterizeGlyph(codePoint, font): synchronous, delegates to rasterizeWxGlyph
 *   with a stable per-host canvasFactory (options.glyphCanvasFactory or a
 *   factory that first ensures the screen canvas exists, then uses
 *   wx.createCanvas() — the second+ call is an offscreen canvas). The host's
 *   screen-canvas keys (options.canvas / options.screenCanvas) are stripped
 *   before delegation because rasterizeWxGlyph's options.canvas names the
 *   glyph raster canvas; screen-canvas options never reach glyph drawing.
 * - decodeImage(src): delegates to decodeWxImage (string paths/data URIs or
 *   bytes with PNG/JPEG/GIF/SVG/WebP handling, temp file or base64 data URI).
 * - fetchBytes(url): local/package/subpackage paths via FileSystemManager
 *   readFileSync (else async readFile); http(s):// via wx.request
 *   { responseType: 'arraybuffer' } requiring statusCode 200..299; or
 *   options.fetchImpl injection. Typed/subview results honor byteOffset and
 *   byteLength (fresh Uint8Array copy).
 * - onInput(cb): wx.onTouchStart/Move/End/Cancel; each changed touch (multi-
 *   touch expanded one event per touch) becomes a HostInputEvent with
 *   pointerType 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel',
 *   logical CSS px coordinates (wx clientX/clientY are CSS px — no DPR
 *   scaling), button 0, buttons 1 while pressed / 0 on up/cancel, pointerId =
 *   touch identifier, pointerType 'touch', timeStamp now(). The AIR input
 *   bridge synthesizes click/dblclick from this pointer sequence (no raw
 *   touch* events, no synthetic click here — same shape browser-host emits).
 *   Uses screen-canvas pointerdown/move/up/cancel listeners when no
 *   wx.onTouch* API exists (host capability shape adaptation). Unsubscribe
 *   calls wx.offTouch* / removeEventListener. Input normalization and
 *   unsubscribe exceptions propagate to the caller (never caught and dropped).
 * - onResize(cb): wx.onWindowResize(handler) -> cb({ width, height, dpr })
 *   (payload-derived when numeric windowWidth/windowHeight present, else live
 *   getViewport()); unsubscribe via wx.offWindowResize(handler).
 * - createDocumentShim(factory?): delegates to the supplied factory /
 *   options.createDocumentShim (Phase A single-tree: wx boot supplies its own
 *   VirtualDocument via assembly options.doc); throws a descriptive error when
 *   no factory exists instead of fabricating a fake DOM.
 *
 * Additive (non-contract) `host.dispose()` cancels outstanding frames and
 * unsubscribes every live onInput/onResize subscription; idempotent.
 * Evidence layer: L1-static-host-shim (pure Node mocks; not run on L3/L4).
 */

import { loadWxFontBytes, rasterizeWxGlyph } from './wx-glyph-raster.mjs';
import { decodeWxImage } from './wx-image-decode.mjs';

export const WX_AIR_HOST_EVIDENCE_LAYER = 'L1-static-host-shim';
export const WX_AIR_HOST_WEBGL2_REQUIRED_MESSAGE = 'WebGL2 required: no fallback (wx host never falls back to webgl/experimental-webgl/2d)';
export const WX_AIR_HOST_DEFAULT_GL_ATTRIBUTES = Object.freeze({
  alpha: false,
  antialias: true,
  preserveDrawingBuffer: false,
});

export const WX_AIR_HOST_ERROR_CODES = Object.freeze({
  INVALID_OPTIONS: 'WX_AIR_HOST_INVALID_OPTIONS',
  WX_REQUIRED: 'WX_AIR_HOST_WX_REQUIRED',
  CANVAS_UNAVAILABLE: 'WX_AIR_HOST_CANVAS_UNAVAILABLE',
  WEBGL2_REQUIRED: 'WX_AIR_HOST_WEBGL2_REQUIRED',
  RAF_UNAVAILABLE: 'WX_AIR_HOST_RAF_UNAVAILABLE',
  INPUT_UNAVAILABLE: 'WX_AIR_HOST_INPUT_UNAVAILABLE',
  RESIZE_UNAVAILABLE: 'WX_AIR_HOST_RESIZE_UNAVAILABLE',
  DOCUMENT_SHIM_UNAVAILABLE: 'WX_AIR_HOST_DOCUMENT_SHIM_UNAVAILABLE',
  HTTP_STATUS: 'WX_AIR_HOST_HTTP_STATUS',
  FETCH_FAILED: 'WX_AIR_HOST_FETCH_FAILED',
  INVALID_BYTES: 'WX_AIR_HOST_INVALID_BYTES',
  DISPOSED: 'WX_AIR_HOST_DISPOSED',
});

export class WxAirHostError extends Error {
  constructor(message, code, cause) {
    super(message);
    this.name = 'WxAirHostError';
    this.code = code || 'WX_AIR_HOST_ERROR';
    this.errCode = this.code;
    if (cause !== undefined) this.cause = cause;
  }
}

const TOUCH_SUBSCRIPTIONS = Object.freeze([
  { on: 'onTouchStart', off: 'offTouchStart', pointerType: 'pointerdown' },
  { on: 'onTouchMove', off: 'offTouchMove', pointerType: 'pointermove' },
  { on: 'onTouchEnd', off: 'offTouchEnd', pointerType: 'pointerup' },
  { on: 'onTouchCancel', off: 'offTouchCancel', pointerType: 'pointercancel' },
]);

const CANVAS_POINTER_EVENTS = Object.freeze(['pointerdown', 'pointermove', 'pointerup', 'pointercancel']);

const MAX_TOUCH_LIST_ITEMS = 64;

const VIEWPORT_UNAVAILABLE_CODE = 'WX_AIR_HOST_VIEWPORT_UNAVAILABLE';
const CLOCK_FAILED_CODE = 'WX_AIR_HOST_CLOCK_FAILED';

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function isPlainOptions(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function safeGet(obj, key) {
  if (!isObjectLike(obj)) return undefined;
  return obj[key];
}

// ES2018-safe host global lookup: the WeChat JSVM exposes GameGlobal and
// lacks the ES2019+ global-object builtin; browser hosts expose window/self
// and Node exposes global. Never reference the ES2019+ builtin here.
function resolveHostGlobal() {
  if (typeof GameGlobal !== 'undefined' && GameGlobal) return GameGlobal;
  if (typeof window !== 'undefined' && window) return window;
  if (typeof self !== 'undefined' && self) return self;
  if (typeof global !== 'undefined' && global) return global;
  return null;
}

function resolveDefaultWx() {
  if (typeof wx !== 'undefined' && wx) return wx;
  const hostGlobal = resolveHostGlobal();
  return hostGlobal && hostGlobal.wx !== undefined ? hostGlobal.wx : undefined;
}

function describeError(err) {
  if (err && typeof err === 'object') {
    if (typeof err.message === 'string' && err.message.length > 0) return err.message;
    if (typeof err.errMsg === 'string' && err.errMsg.length > 0) return err.errMsg;
  }
  if (typeof err === 'string' && err.length > 0) return err;
  return String(err);
}

function isArrayBufferLike(value) {
  if (value instanceof ArrayBuffer) return true;
  return value !== null && typeof value === 'object'
    && Object.prototype.toString.call(value) === '[object ArrayBuffer]';
}

function toFreshBytes(value, label) {
  // Copy views out of their backing buffer respecting byteOffset/byteLength so
  // pooled Buffers / subarray reads never leak surrounding bytes.
  if (ArrayBuffer.isView(value)) {
    const view = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    const out = new Uint8Array(view.byteLength);
    out.set(view);
    return out;
  }
  if (isArrayBufferLike(value)) {
    const out = new Uint8Array(value.byteLength);
    out.set(new Uint8Array(value));
    return out;
  }
  throw new WxAirHostError(
    `WxAirHost.fetchBytes: ${label} returned non-byte data (expected ArrayBuffer/Uint8Array)`,
    WX_AIR_HOST_ERROR_CODES.INVALID_BYTES,
  );
}

function isHttpUrl(url) {
  return /^https?:\/\//i.test(url);
}

function readFinite(source, key) {
  const value = safeGet(source, key);
  return finiteOrNull(value);
}

function resolveGlAttributes(raw) {
  if (raw === undefined) return { ...WX_AIR_HOST_DEFAULT_GL_ATTRIBUTES };
  if (!isPlainOptions(raw)) {
    throw new TypeError('createWxAirHost: options.glAttributes must be a plain object');
  }
  return { ...raw };
}

function verifyWebGL2Context(ctx) {
  if (!ctx || typeof ctx !== 'object') return ['webgl2-context-object'];
  const missing = [];
  if (typeof safeGet(ctx, 'texStorage2D') !== 'function') missing.push('texStorage2D');
  const instanced = typeof safeGet(ctx, 'drawArraysInstanced') === 'function'
    || typeof safeGet(ctx, 'drawElementsInstanced') === 'function'
    || typeof safeGet(ctx, 'createVertexArray') === 'function';
  if (!instanced) missing.push('drawArraysInstanced|drawElementsInstanced|createVertexArray');
  return missing;
}

function isLostGl(ctx) {
  return !!ctx && typeof ctx.isContextLost === 'function' && ctx.isContextLost() === true;
}

/**
 * @param {object} options
 * @param {object} [options.wx] WeChat wx host object (defaults to the global wx / host global wx, e.g. GameGlobal.wx).
 * @param {object} [options.screenCanvas] Already-created main screen canvas (preferred injection).
 * @param {object} [options.canvas] Alias for options.screenCanvas.
 * @param {object} [options.glAttributes] WebGL2 getContext attributes override.
 * @param {Function} [options.now] Clock override (finite ms; clamped monotonic).
 * @param {Function} [options.fetchImpl] fetchBytes override (returns bytes or Response-like).
 * @param {Function} [options.glyphCanvasFactory] Offscreen canvas factory for glyph rasterization.
 * @param {Function} [options.createDocumentShim] Virtual document factory (host-createDocumentShim).
 * @returns {object} AirHostPlatform (13 contract methods + additive dispose()).
 */
export function createWxAirHost(options = {}) {
  if (!isPlainOptions(options)) {
    throw new TypeError('createWxAirHost: options must be a plain object');
  }
  const wx = options.wx !== undefined
    ? options.wx
    : resolveDefaultWx();
  if (!isObjectLike(wx)) {
    throw new TypeError('createWxAirHost: options.wx (WeChat wx host object) is required');
  }
  const glAttributes = resolveGlAttributes(options.glAttributes);

  let screenCanvas = null;
  if (options.screenCanvas !== undefined && options.canvas !== undefined && options.screenCanvas !== options.canvas) {
    throw new TypeError('createWxAirHost: options.screenCanvas and options.canvas must reference the same canvas when both are provided');
  }
  const injectedCanvas = options.screenCanvas !== undefined ? options.screenCanvas : options.canvas;
  if (injectedCanvas !== undefined) {
    if (!injectedCanvas || typeof injectedCanvas !== 'object') {
      throw new TypeError('createWxAirHost: options.screenCanvas/options.canvas must be a canvas object');
    }
    screenCanvas = injectedCanvas;
  }

  let glContext = null;
  let glError = null;
  let disposed = false;
  let rafBackend = null;
  let lastNow = -Infinity;
  const liveUnsubscribes = new Set();
  const liveFrameIds = new Set();

  const perfNow = (() => {
    const hostGlobal = resolveHostGlobal();
    if (hostGlobal && hostGlobal.performance && typeof hostGlobal.performance.now === 'function') {
      const perf = hostGlobal.performance;
      return () => perf.now();
    }
    return null;
  })();

  function assertNotDisposed(op) {
    if (disposed) {
      throw new WxAirHostError(`WxAirHost.${op}: host has been disposed`, WX_AIR_HOST_ERROR_CODES.DISPOSED);
    }
  }

  function trackUnsubscribe(unsubscribe) {
    let called = false;
    const tracked = function trackedUnsubscribe() {
      if (called) return;
      called = true;
      liveUnsubscribes.delete(tracked);
      unsubscribe();
    };
    liveUnsubscribes.add(tracked);
    return tracked;
  }

  function getScreenCanvas() {
    if (screenCanvas) return screenCanvas;
    if (typeof wx.createCanvas !== 'function') {
      throw new WxAirHostError(
        'WxAirHost.getScreenCanvas requires options.screenCanvas/options.canvas or wx.createCanvas',
        WX_AIR_HOST_ERROR_CODES.CANVAS_UNAVAILABLE,
      );
    }
    let canvas;
    try {
      canvas = wx.createCanvas();
    } catch (err) {
      throw new WxAirHostError(
        `WxAirHost.getScreenCanvas: wx.createCanvas() threw: ${describeError(err)}`,
        WX_AIR_HOST_ERROR_CODES.CANVAS_UNAVAILABLE,
        err,
      );
    }
    if (!canvas || typeof canvas !== 'object') {
      throw new WxAirHostError(
        'WxAirHost.getScreenCanvas: wx.createCanvas() returned invalid canvas object',
        WX_AIR_HOST_ERROR_CODES.CANVAS_UNAVAILABLE,
      );
    }
    screenCanvas = canvas;
    return screenCanvas;
  }

  function getWebGL2Context() {
    if (glContext) return glContext;
    if (glError) throw glError;
    const canvas = getScreenCanvas();
    if (typeof canvas.getContext !== 'function') {
      glError = new WxAirHostError(
        `${WX_AIR_HOST_WEBGL2_REQUIRED_MESSAGE}: screen canvas has no getContext()`,
        WX_AIR_HOST_ERROR_CODES.WEBGL2_REQUIRED,
      );
      throw glError;
    }
    let ctx;
    try {
      // Only 'webgl2' is ever requested: no webgl / experimental-webgl / 2d fallback.
      ctx = canvas.getContext('webgl2', { ...glAttributes });
    } catch (err) {
      glError = new WxAirHostError(
        `${WX_AIR_HOST_WEBGL2_REQUIRED_MESSAGE}: getContext("webgl2") threw: ${describeError(err)}`,
        WX_AIR_HOST_ERROR_CODES.WEBGL2_REQUIRED,
        err,
      );
      throw glError;
    }
    if (!ctx) {
      glError = new WxAirHostError(
        `${WX_AIR_HOST_WEBGL2_REQUIRED_MESSAGE}: getContext("webgl2") returned null`,
        WX_AIR_HOST_ERROR_CODES.WEBGL2_REQUIRED,
      );
      throw glError;
    }
    let missing;
    let lost = false;
    try {
      missing = verifyWebGL2Context(ctx);
      if (missing.length === 0) lost = isLostGl(ctx);
    } catch (err) {
      glError = new WxAirHostError(
        `${WX_AIR_HOST_WEBGL2_REQUIRED_MESSAGE}: context capability/lost check threw: ${describeError(err)}`,
        WX_AIR_HOST_ERROR_CODES.WEBGL2_REQUIRED,
        err,
      );
      throw glError;
    }
    if (missing.length > 0) {
      glError = new WxAirHostError(
        `${WX_AIR_HOST_WEBGL2_REQUIRED_MESSAGE}: context lacks WebGL2-only methods (${missing.join(', ')})`,
        WX_AIR_HOST_ERROR_CODES.WEBGL2_REQUIRED,
      );
      throw glError;
    }
    if (lost) {
      glError = new WxAirHostError(
        `${WX_AIR_HOST_WEBGL2_REQUIRED_MESSAGE}: context is lost`,
        WX_AIR_HOST_ERROR_CODES.WEBGL2_REQUIRED,
      );
      throw glError;
    }
    glContext = ctx;
    return glContext;
  }

  function getViewport() {
    const hasWindowInfo = typeof wx.getWindowInfo === 'function';
    if (!hasWindowInfo && typeof wx.getSystemInfoSync !== 'function') {
      throw new WxAirHostError(
        'WxAirHost.getViewport: wx.getWindowInfo and wx.getSystemInfoSync are both unavailable',
        VIEWPORT_UNAVAILABLE_CODE,
      );
    }
    let rawWidth;
    let rawHeight;
    let rawDpr;
    try {
      const info = hasWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync();
      if (info && typeof info === 'object') {
        rawWidth = info.windowWidth;
        rawHeight = info.windowHeight;
        rawDpr = info.pixelRatio;
      }
    } catch (err) {
      throw new WxAirHostError(
        `WxAirHost.getViewport: wx window info read failed: ${describeError(err)}`,
        VIEWPORT_UNAVAILABLE_CODE,
        err,
      );
    }
    if (typeof rawWidth !== 'number' || !Number.isFinite(rawWidth)
      || typeof rawHeight !== 'number' || !Number.isFinite(rawHeight)) {
      throw new WxAirHostError(
        'WxAirHost.getViewport: wx window info lacks finite numeric windowWidth/windowHeight',
        VIEWPORT_UNAVAILABLE_CODE,
      );
    }
    const width = rawWidth > 0 ? rawWidth : 0;
    const height = rawHeight > 0 ? rawHeight : 0;
    const dpr = typeof rawDpr === 'number' && Number.isFinite(rawDpr) && rawDpr > 0 ? rawDpr : 1;
    return { width, height, dpr };
  }

  function now() {
    let value;
    if (typeof options.now === 'function') {
      try {
        value = options.now();
      } catch (err) {
        throw new WxAirHostError(
          `WxAirHost.now: options.now() threw: ${describeError(err)}`,
          CLOCK_FAILED_CODE,
          err,
        );
      }
    } else if (perfNow) {
      try {
        value = perfNow();
      } catch (err) {
        throw new WxAirHostError(
          `WxAirHost.now: host performance.now() threw: ${describeError(err)}`,
          CLOCK_FAILED_CODE,
          err,
        );
      }
    } else {
      value = Date.now();
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new WxAirHostError(
        'WxAirHost.now: clock returned a non-finite timestamp',
        CLOCK_FAILED_CODE,
      );
    }
    if (value < lastNow) value = lastNow;
    lastNow = value;
    return value;
  }

  function resolveRafBackend() {
    if (rafBackend) return rafBackend;
    let canvas = screenCanvas;
    if (!canvas && typeof wx.createCanvas === 'function') {
      canvas = getScreenCanvas();
    }
    if (canvas && typeof canvas.requestAnimationFrame === 'function') {
      rafBackend = {
        kind: 'canvas',
        raf: (cb) => canvas.requestAnimationFrame(cb),
        caf: typeof canvas.cancelAnimationFrame === 'function'
          ? (id) => canvas.cancelAnimationFrame(id)
          : null,
      };
      return rafBackend;
    }
    if (typeof wx.requestAnimationFrame === 'function') {
      rafBackend = {
        kind: 'wx',
        raf: (cb) => wx.requestAnimationFrame(cb),
        caf: typeof wx.cancelAnimationFrame === 'function'
          ? (id) => wx.cancelAnimationFrame(id)
          : null,
      };
      return rafBackend;
    }
    const hostGlobal = resolveHostGlobal();
    if (hostGlobal && typeof hostGlobal.requestAnimationFrame === 'function') {
      rafBackend = {
        kind: 'global',
        raf: (cb) => hostGlobal.requestAnimationFrame(cb),
        caf: typeof hostGlobal.cancelAnimationFrame === 'function'
          ? (id) => hostGlobal.cancelAnimationFrame(id)
          : null,
      };
      return rafBackend;
    }
    return null;
  }

  function cancelBackendFrame(backend, id) {
    if (!backend.caf) {
      throw new WxAirHostError(
        'WxAirHost.cancelFrame: cancelAnimationFrame unavailable on active rAF backend',
        WX_AIR_HOST_ERROR_CODES.RAF_UNAVAILABLE,
      );
    }
    backend.caf(id);
  }

  function requestFrame(cb) {
    if (typeof cb !== 'function') {
      throw new TypeError('WxAirHost.requestFrame requires a callback function');
    }
    assertNotDisposed('requestFrame');
    const backend = resolveRafBackend();
    if (!backend) {
      throw new WxAirHostError(
        'WxAirHost.requestFrame: requestAnimationFrame unavailable (no canvas/wx/global rAF)',
        WX_AIR_HOST_ERROR_CODES.RAF_UNAVAILABLE,
      );
    }
    const id = backend.raf(cb);
    liveFrameIds.add(id);
    return id;
  }

  function cancelFrame(id) {
    liveFrameIds.delete(id);
    if (disposed) return;
    if (id === undefined || id === null) return;
    const backend = rafBackend || resolveRafBackend();
    if (!backend) return;
    cancelBackendFrame(backend, id);
  }

  function loadFont(family, bytes) {
    return loadWxFontBytes(wx, family, bytes, options);
  }

  // Stable per-host glyph canvas factory: first ensures the screen canvas
  // singleton exists (WeChat's first wx.createCanvas() call is the on-screen
  // canvas), then returns wx.createCanvas() (offscreen from the 2nd call on).
  const defaultGlyphCanvasFactory = () => {
    if (!screenCanvas) getScreenCanvas();
    if (typeof wx.createCanvas !== 'function') {
      throw new WxAirHostError('WxAirHost.rasterizeGlyph: wx.createCanvas is unavailable', WX_AIR_HOST_ERROR_CODES.CANVAS_UNAVAILABLE);
    }
    return wx.createCanvas();
  };
  const glyphCanvasFactory = typeof options.glyphCanvasFactory === 'function'
    ? options.glyphCanvasFactory
    : defaultGlyphCanvasFactory;

  // Host-canvas options (options.canvas / options.screenCanvas) refer to the
  // SCREEN canvas on this API. rasterizeWxGlyph treats options.canvas as the
  // glyph raster canvas, so strip both keys before delegating: glyph drawing
  // must never bind 2D on or resize the main screen canvas (which would break
  // the WebGL2 boot on WeChat's fixed-context-type canvases). Non-canvas glyph
  // options (padding, color, metrics, includeAlphaData, reuseCanvas,
  // fontRegistry, registeredFamily) keep flowing through.
  const {
    canvas: _hostScreenCanvasAlias,
    screenCanvas: _hostScreenCanvas,
    ...glyphRasterOptions
  } = options;

  function rasterizeGlyph(codePoint, font) {
    return rasterizeWxGlyph(wx, glyphCanvasFactory, codePoint, font, glyphRasterOptions);
  }

  function decodeImage(src) {
    return decodeWxImage(wx, src, options);
  }

  function fetchHttpBytes(url) {
    return new Promise((resolve, reject) => {
      if (typeof wx.request !== 'function') {
        reject(new WxAirHostError(
          `WxAirHost.fetchBytes: wx.request is unavailable for ${url}`,
          WX_AIR_HOST_ERROR_CODES.FETCH_FAILED,
        ));
        return;
      }
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        fn(value);
      };
      try {
        wx.request({
          url,
          method: 'GET',
          responseType: 'arraybuffer',
          success(res) {
            if (!res || typeof res !== 'object') {
              finish(reject, new WxAirHostError(
                `WxAirHost.fetchBytes: wx.request returned invalid response for ${url}`,
                WX_AIR_HOST_ERROR_CODES.FETCH_FAILED,
              ));
              return;
            }
            const statusCode = finiteOrNull(safeGet(res, 'statusCode'));
            if (statusCode === null || statusCode < 200 || statusCode > 299) {
              finish(reject, new WxAirHostError(
                `WxAirHost.fetchBytes: HTTP ${statusCode === null ? 'unknown' : statusCode} for ${url} (statusCode must be 200..299)`,
                WX_AIR_HOST_ERROR_CODES.HTTP_STATUS,
              ));
              return;
            }
            Promise.resolve()
              .then(() => toFreshBytes(safeGet(res, 'data'), `wx.request response for ${url}`))
              .then((bytes) => finish(resolve, bytes), (err) => finish(reject, err));
          },
          fail(err) {
            finish(reject, new WxAirHostError(
              `WxAirHost.fetchBytes: wx.request failed for ${url}: ${describeError(err)}`,
              WX_AIR_HOST_ERROR_CODES.FETCH_FAILED,
              err,
            ));
          },
        });
      } catch (err) {
        throw new WxAirHostError(
          `WxAirHost.fetchBytes: wx.request threw for ${url}: ${describeError(err)}`,
          WX_AIR_HOST_ERROR_CODES.FETCH_FAILED,
          err,
        );
      }
    });
  }

  async function readLocalBytes(url) {
    let manager = null;
    if (typeof wx.getFileSystemManager === 'function') {
      try {
        manager = wx.getFileSystemManager();
      } catch (err) {
        throw new WxAirHostError(
          `WxAirHost.fetchBytes: wx.getFileSystemManager threw for ${url}: ${describeError(err)}`,
          WX_AIR_HOST_ERROR_CODES.FETCH_FAILED,
          err,
        );
      }
    }
    if (!isObjectLike(manager)) {
      throw new WxAirHostError(
        `WxAirHost.fetchBytes: wx.getFileSystemManager is unavailable for ${url}`,
        WX_AIR_HOST_ERROR_CODES.FETCH_FAILED,
      );
    }
    if (typeof manager.readFileSync === 'function') {
      let out;
      try {
        out = manager.readFileSync(url);
      } catch (err) {
        throw new WxAirHostError(
          `WxAirHost.fetchBytes: readFileSync failed for ${url}: ${describeError(err)}`,
          WX_AIR_HOST_ERROR_CODES.FETCH_FAILED,
          err,
        );
      }
      return toFreshBytes(out, `readFileSync(${url})`);
    }
    if (typeof manager.readFile === 'function') {
      return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (fn, value) => {
          if (settled) return;
          settled = true;
          fn(value);
        };
        try {
          manager.readFile({
            filePath: url,
            success(res) {
              Promise.resolve()
                .then(() => toFreshBytes(safeGet(res, 'data'), `readFile(${url})`))
                .then((bytes) => finish(resolve, bytes), (err) => finish(reject, err));
            },
            fail(err) {
              finish(reject, new WxAirHostError(
                `WxAirHost.fetchBytes: readFile failed for ${url}: ${describeError(err)}`,
                WX_AIR_HOST_ERROR_CODES.FETCH_FAILED,
                err,
              ));
            },
          });
        } catch (err) {
          throw new WxAirHostError(
            `WxAirHost.fetchBytes: readFile threw for ${url}: ${describeError(err)}`,
            WX_AIR_HOST_ERROR_CODES.FETCH_FAILED,
            err,
          );
        }
      });
    }
    throw new WxAirHostError(
      `WxAirHost.fetchBytes: FileSystemManager readFileSync/readFile is unavailable for ${url}`,
      WX_AIR_HOST_ERROR_CODES.FETCH_FAILED,
    );
  }

  async function normalizeFetchImplResult(result, url) {
    if (ArrayBuffer.isView(result) || isArrayBufferLike(result)) {
      return toFreshBytes(result, `fetchImpl(${url})`);
    }
    if (result && typeof result === 'object') {
      const status = finiteOrNull(result.status);
      if (result.ok === false || (status !== null && (status < 200 || status > 299))) {
        throw new WxAirHostError(
          `WxAirHost.fetchBytes: fetch failed (${status === null ? 'unknown' : status}) for ${url}`,
          WX_AIR_HOST_ERROR_CODES.HTTP_STATUS,
        );
      }
      if (typeof result.arrayBuffer === 'function') {
        let buffer;
        try {
          buffer = await result.arrayBuffer();
        } catch (err) {
          throw new WxAirHostError(
            `WxAirHost.fetchBytes: fetchImpl arrayBuffer() failed for ${url}: ${describeError(err)}`,
            WX_AIR_HOST_ERROR_CODES.FETCH_FAILED,
            err,
          );
        }
        return toFreshBytes(buffer, `fetchImpl(${url}).arrayBuffer()`);
      }
      if (ArrayBuffer.isView(result.data) || isArrayBufferLike(result.data)) {
        return toFreshBytes(result.data, `fetchImpl(${url}).data`);
      }
    }
    throw new WxAirHostError(
      `WxAirHost.fetchBytes: fetchImpl returned invalid data for ${url}`,
      WX_AIR_HOST_ERROR_CODES.INVALID_BYTES,
    );
  }

  async function fetchBytes(url) {
    if (typeof url !== 'string' || url.length === 0) {
      throw new TypeError('WxAirHost.fetchBytes requires a non-empty url string');
    }
    if (typeof options.fetchImpl === 'function') {
      let result;
      try {
        result = await options.fetchImpl(url);
      } catch (err) {
        throw new WxAirHostError(
          `WxAirHost.fetchBytes: fetchImpl failed for ${url}: ${describeError(err)}`,
          WX_AIR_HOST_ERROR_CODES.FETCH_FAILED,
          err,
        );
      }
      return normalizeFetchImplResult(result, url);
    }
    if (isHttpUrl(url)) return fetchHttpBytes(url);
    return readLocalBytes(url);
  }

  function readTouchList(rawEvent) {
    for (const key of ['changedTouches', 'touches']) {
      const list = safeGet(rawEvent, key);
      if (list && typeof list === 'object') {
        const len = safeGet(list, 'length');
        if (typeof len === 'number' && Number.isSafeInteger(len) && len > 0) {
          const out = [];
          const limit = Math.min(len, MAX_TOUCH_LIST_ITEMS);
          for (let i = 0; i < limit; i += 1) {
            const item = safeGet(list, i);
            if (item && typeof item === 'object') out.push(item);
          }
          if (out.length > 0) return out;
        }
      }
    }
    if (rawEvent && typeof rawEvent === 'object') {
      const hasCoord = readFinite(rawEvent, 'clientX') !== null || readFinite(rawEvent, 'clientY') !== null
        || readFinite(rawEvent, 'pageX') !== null || readFinite(rawEvent, 'pageY') !== null
        || readFinite(rawEvent, 'x') !== null || readFinite(rawEvent, 'y') !== null;
      if (hasCoord) return [rawEvent];
    }
    return [];
  }

  function pickTouchCoord(touch, keys) {
    for (const key of keys) {
      const v = readFinite(touch, key);
      if (v !== null) return v === 0 ? 0 : v;
    }
    return 0;
  }

  function buildTouchPointerEvents(pointerType, rawEvent) {
    const touches = readTouchList(rawEvent);
    const pressed = pointerType === 'pointerdown' || pointerType === 'pointermove';
    const out = [];
    for (let i = 0; i < touches.length; i += 1) {
      const touch = touches[i];
      const x = pickTouchCoord(touch, ['clientX', 'pageX', 'x']);
      const y = pickTouchCoord(touch, ['clientY', 'pageY', 'y']);
      const identifier = readFinite(touch, 'identifier');
      const pointerId = identifier !== null ? (identifier === 0 ? 0 : identifier) : i;
      out.push({
        type: pointerType,
        x,
        y,
        button: 0,
        buttons: pressed ? 1 : 0,
        pointerId,
        pointerType: 'touch',
        timeStamp: now(),
      });
    }
    return out;
  }

  function readCanvasRect(canvas) {
    if (canvas && typeof canvas.getBoundingClientRect === 'function') {
      let raw;
      try {
        raw = canvas.getBoundingClientRect();
      } catch (err) {
        throw new WxAirHostError(
          `WxAirHost.onInput: canvas.getBoundingClientRect() threw: ${describeError(err)}`,
          WX_AIR_HOST_ERROR_CODES.INPUT_UNAVAILABLE,
          err,
        );
      }
      if (raw && typeof raw === 'object') {
        return { left: finiteOr(safeGet(raw, 'left'), 0), top: finiteOr(safeGet(raw, 'top'), 0) };
      }
    }
    return { left: 0, top: 0 };
  }

  function buildCanvasPointerEvent(canvas, type, rawEvent) {
    const rect = readCanvasRect(canvas);
    const rawX = readFinite(rawEvent, 'clientX');
    const rawY = readFinite(rawEvent, 'clientY');
    const xFallback = readFinite(rawEvent, 'x');
    const yFallback = readFinite(rawEvent, 'y');
    const x = rawX !== null ? rawX - rect.left : (xFallback !== null ? xFallback : 0);
    const y = rawY !== null ? rawY - rect.top : (yFallback !== null ? yFallback : 0);
    const button = readFinite(rawEvent, 'button');
    const buttons = readFinite(rawEvent, 'buttons');
    const pointerIdRaw = readFinite(rawEvent, 'pointerId');
    const pointerTypeRaw = safeGet(rawEvent, 'pointerType');
    const pressed = type === 'pointerdown' || type === 'pointermove';
    return {
      type,
      x: x === 0 ? 0 : x,
      y: y === 0 ? 0 : y,
      button: button !== null ? button : 0,
      buttons: buttons !== null ? buttons : (pressed ? 1 : 0),
      pointerId: pointerIdRaw !== null ? pointerIdRaw : 0,
      pointerType: typeof pointerTypeRaw === 'string' && pointerTypeRaw.length > 0 ? pointerTypeRaw : 'touch',
      timeStamp: now(),
    };
  }

  function onInput(cb) {
    if (typeof cb !== 'function') {
      throw new TypeError('WxAirHost.onInput requires a callback function');
    }
    assertNotDisposed('onInput');
    const touchSubs = TOUCH_SUBSCRIPTIONS.filter((sub) => typeof wx[sub.on] === 'function');
    if (touchSubs.length > 0) {
      let active = true;
      const attached = [];
      for (const sub of touchSubs) {
        const handler = (rawEvent) => {
          if (!active) return;
          const events = buildTouchPointerEvents(sub.pointerType, rawEvent);
          for (const ev of events) {
            if (!active) return;
            cb(ev);
          }
        };
        wx[sub.on](handler);
        attached.push([sub, handler]);
      }
      return trackUnsubscribe(() => {
        if (!active) return;
        active = false;
        for (const [sub, handler] of attached) {
          const offFn = wx[sub.off];
          if (typeof offFn === 'function') {
            offFn.call(wx, handler);
          }
        }
        attached.length = 0;
      });
    }
    const canvas = getScreenCanvas();
    if (typeof canvas.addEventListener !== 'function') {
      throw new WxAirHostError(
        'WxAirHost.onInput: wx.onTouchStart* and screen canvas addEventListener are both unavailable',
        WX_AIR_HOST_ERROR_CODES.INPUT_UNAVAILABLE,
      );
    }
    let active = true;
    const attached = [];
    for (const type of CANVAS_POINTER_EVENTS) {
      const handler = (rawEvent) => {
        if (!active) return;
        const ev = buildCanvasPointerEvent(canvas, type, rawEvent);
        if (!active) return;
        cb(ev);
      };
      canvas.addEventListener(type, handler);
      attached.push([type, handler]);
    }
    return trackUnsubscribe(() => {
      if (!active) return;
      active = false;
      for (const [type, handler] of attached) {
        if (typeof canvas.removeEventListener === 'function') {
          canvas.removeEventListener(type, handler);
        }
      }
      attached.length = 0;
    });
  }

  function onResize(cb) {
    if (typeof cb !== 'function') {
      throw new TypeError('WxAirHost.onResize requires a callback function');
    }
    assertNotDisposed('onResize');
    if (typeof wx.onWindowResize !== 'function') {
      throw new WxAirHostError('WxAirHost.onResize requires wx.onWindowResize', WX_AIR_HOST_ERROR_CODES.RESIZE_UNAVAILABLE);
    }
    let active = true;
    const handler = (payload) => {
      if (!active) return;
      let viewport;
      if (payload && typeof payload === 'object'
        && finiteOrNull(payload.windowWidth) !== null
        && finiteOrNull(payload.windowHeight) !== null) {
        const pixelRatio = finiteOrNull(payload.pixelRatio);
        viewport = {
          width: payload.windowWidth,
          height: payload.windowHeight,
          dpr: pixelRatio !== null && pixelRatio > 0 ? pixelRatio : getViewport().dpr,
        };
      } else {
        viewport = getViewport();
      }
      cb(viewport);
    };
    wx.onWindowResize(handler);
    return trackUnsubscribe(() => {
      if (!active) return;
      active = false;
      if (typeof wx.offWindowResize === 'function') {
        wx.offWindowResize(handler);
      }
    });
  }

  function createDocumentShim(createDocumentFn) {
    const factory = typeof createDocumentFn === 'function'
      ? createDocumentFn
      : (typeof options.createDocumentShim === 'function' ? options.createDocumentShim : null);
    if (!factory) {
      throw new WxAirHostError(
        'WxAirHost.createDocumentShim: no virtual document factory supplied — wx AIR boot supplies its VirtualDocument via assembly options.doc (pass createDocumentShim(factory) or options.createDocumentShim); this host never fabricates a fake DOM',
        WX_AIR_HOST_ERROR_CODES.DOCUMENT_SHIM_UNAVAILABLE,
      );
    }
    return factory(host);
  }

  /**
   * Additive teardown (not part of the 13-method contract): cancels frames this
   * host handed out and unsubscribes every live onInput/onResize subscription.
   * Idempotent once completed; cancellation/unsubscribe failures fail closed
   * by throwing to the caller instead of being swallowed.
   */
  function dispose() {
    if (disposed) return { disposed: true, alreadyDisposed: true };
    const frames = Array.from(liveFrameIds);
    liveFrameIds.clear();
    disposed = true;
    if (frames.length > 0) {
      const backend = rafBackend || resolveRafBackend();
      if (backend) {
        for (const id of frames) {
          if (id !== undefined && id !== null) cancelBackendFrame(backend, id);
        }
      }
    }
    const unsubscribes = Array.from(liveUnsubscribes);
    liveUnsubscribes.clear();
    for (const unsubscribe of unsubscribes) {
      unsubscribe();
    }
    return { disposed: true, alreadyDisposed: false };
  }

  const host = {
    getScreenCanvas,
    getWebGL2Context,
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
    dispose,
  };

  return host;
}
