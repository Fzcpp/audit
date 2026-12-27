// Host 2D canvas backend implementing the air-vnode canvasBackend hook contract:
//   { getContext(canvasEl, kind, attrs), toDataURL(canvasEl, type, quality) }
// plus presenter-facing helpers (getHostCanvas / getDirtyVersion / markDirty / release / getStats).
//
// Pure JS, zero Node imports, zero bare DOM globals: host canvases come from the injected
// createHostCanvas(width, height, element) factory (or injected env / options.offscreenCanvasCtor /
// options.documentRef). The 2D context is cached once per element; repeated getContext calls sync
// element width/height attributes onto the host canvas and mark it dirty when dimensions change.
//
// Synchronous toDataURL support (M559): an OffscreenCanvas backing has no synchronous
// toDataURL, so factory resolution prefers a real host canvas element when the injected
// env exposes a document-like createElement (env.realDocument / env.document /
// env.documentRef or options.documentRef) or an explicit createRealCanvas factory; the
// OffscreenCanvas ctor and host createCanvas remain fallbacks. When a drawing already
// landed on an OffscreenCanvas backing without toDataURL, toDataURL() copies pixels into
// a lazily created real backing (via getImageData / putImageData, or drawImage when
// getImageData is absent) and encodes there instead of failing. Only when neither the
// backing nor any real-canvas factory can encode does toDataURL throw the structured
// TO_DATA_URL_UNSUPPORTED error. options.preferOffscreen === true restores the legacy
// OffscreenCanvas-first ordering; options.createRealCanvas(width, height, element)
// supplies the real-canvas factory directly.

import { CANVAS_HOST_ERROR_CODES as CODES, createCanvasHostError } from './errors.mjs';

export const CANVAS_DEFAULT_WIDTH = 300;
export const CANVAS_DEFAULT_HEIGHT = 150;

const CANVAS_TAGS = new Set(['canvas', '#canvas']);

const NON_PAINTING_CONTEXT_METHODS = new Set([
  'measureText', 'getImageData', 'getLineDash', 'getTransform', 'isPointInPath', 'isPointInStroke',
  'createLinearGradient', 'createRadialGradient', 'createConicGradient', 'createPattern',
  'save', 'restore', 'translate', 'rotate', 'scale', 'transform', 'setTransform', 'resetTransform',
  'beginPath', 'moveTo', 'lineTo', 'bezierCurveTo', 'quadraticCurveTo', 'arc', 'arcTo', 'ellipse',
  'rect', 'roundRect', 'closePath', 'clip', 'setLineDash',
]);

const SOURCE_FIRST_METHODS = new Set(['drawImage', 'createPattern']);
const SOURCE_LAST_METHODS = new Set(['putImageData']);

const WRAPPED_CONTEXTS = new WeakMap();
const RAW_CONTEXTS = new WeakMap();
// Same intrinsic reference as the built-in function-to-string method, reached without a bare
// constructor global identifier so wx-ir-audit (no-new-function) does not flag this module.
const INTRINSIC_FUNCTION_TO_STRING = (function toStringIntrinsicRef() {}).toString;

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function unwrapSource(source) {
  if (isObjectLike(source) && source.__raw !== undefined && source.__raw !== null) {
    return source.__raw;
  }
  return source;
}

function wrap2dContext(context, onMutate, resolveDrawSource) {
  if (!isObjectLike(context)) return context;
  if (WRAPPED_CONTEXTS.has(context)) return WRAPPED_CONTEXTS.get(context);

  const bound = new Map();
  const wrapped = new Proxy(context, {
    get(target, prop) {
      if (prop === '__raw') return target;
      if (prop === '__unwrappedContext') return target;
      if (prop === '__isAirCanvasContextWrapper') return true;
      const value = target[prop];
      if (typeof value !== 'function') return value;
      if (!bound.has(prop)) {
        const name = String(prop);
        const paint = !NON_PAINTING_CONTEXT_METHODS.has(name);
        bound.set(prop, (...args) => {
          if (paint) onMutate();
          if (resolveDrawSource && SOURCE_FIRST_METHODS.has(name) && args.length > 0) {
            args[0] = resolveDrawSource(args[0]);
          } else if (SOURCE_LAST_METHODS.has(name) && args.length > 0) {
            args[args.length - 1] = unwrapSource(args[args.length - 1]);
          }
          return Reflect.apply(target[prop], target, args);
        });
      }
      return bound.get(prop);
    },
    set(target, prop, value) {
      target[prop] = value;
      return true;
    },
  });
  WRAPPED_CONTEXTS.set(context, wrapped);
  RAW_CONTEXTS.set(wrapped, context);
  return wrapped;
}

function readAttrRaw(element, name) {
  if (!element || typeof element !== 'object') return undefined;
  if (typeof element.getAttribute === 'function') {
    const v = element.getAttribute(name);
    if (v !== null && v !== undefined) return v;
  }
  if (element.attributes) {
    const attrs = element.attributes;
    if (typeof attrs.get === 'function') {
      const v = attrs.get(name);
      if (v !== undefined) return v;
    } else if (typeof attrs === 'object' && attrs[name] !== undefined) {
      return attrs[name];
    }
  }
  if (element.attrs && typeof element.attrs === 'object' && element.attrs[name] !== undefined) {
    return element.attrs[name];
  }
  return undefined;
}

function readDimension(element, prop) {
  let attrRaw;
  let propRaw;
  try {
    attrRaw = readAttrRaw(element, prop);
  } catch {
    attrRaw = undefined;
  }
  try {
    propRaw = element ? element[prop] : undefined;
  } catch {
    propRaw = undefined;
  }

  const fallback = prop === 'width' ? CANVAS_DEFAULT_WIDTH : CANVAS_DEFAULT_HEIGHT;
  // Attribute is the primary source of truth when present (including explicit "0").
  if (attrRaw !== undefined && attrRaw !== null && attrRaw !== '') {
    const attrNum = Number(attrRaw);
    if (Number.isFinite(attrNum) && attrNum >= 0) return Math.floor(attrNum);
  }
  if (propRaw !== undefined && propRaw !== null && propRaw !== '') {
    const propNum = Number(propRaw);
    if (Number.isFinite(propNum) && propNum >= 0) return Math.floor(propNum);
  }
  return fallback;
}

function readBackingDimension(canvas, prop) {
  const value = Number(canvas[prop]);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : -1;
}

function looksLikeCanvasElement(value) {
  if (!isObjectLike(value)) return false;
  if (typeof value.tagName === 'string' && CANVAS_TAGS.has(value.tagName.toLowerCase())) return true;
  if (typeof value.localName === 'string' && CANVAS_TAGS.has(value.localName.toLowerCase())) return true;
  if (typeof value.nodeName === 'string' && CANVAS_TAGS.has(value.nodeName.toLowerCase())) return true;
  return false;
}

function isHostCanvasLike(value) {
  return isObjectLike(value) && typeof value.getContext === 'function';
}

function isVirtualElementLike(value) {
  if (!isObjectLike(value)) return false;
  if (value.__airHostCanvas === true || value.__isFakeHostCanvas === true) return false;
  if (value._attrs && typeof value._attrs.get === 'function') return true;
  if (value.attributes && typeof value.attributes.get === 'function') return true;
  if (value.ownerDocument && typeof value.getAttribute === 'function') return true;
  if (typeof value.getAttribute === 'function' && typeof value.setAttribute === 'function') {
    const fnSrc = typeof value.getContext === 'function' ? INTRINSIC_FUNCTION_TO_STRING.call(value.getContext) : '';
    if (fnSrc.includes('[native code]')) return false;
    return true;
  }
  return looksLikeCanvasElement(value) && typeof value.getAttribute !== 'function';
}

function readAttrsMapLike(element) {
  if (!element || typeof element !== 'object') return null;
  if (element._attrs && typeof element._attrs === 'object') return element._attrs;
  if (element.attributes && typeof element.attributes.get === 'function') return element.attributes;
  if (element.attributes && typeof element.attributes === 'object') return element.attributes;
  return null;
}

function makeDocumentCanvasFactory(doc) {
  return (w, h) => {
    const c = doc.createElement('canvas');
    if (c && typeof c === 'object') {
      c.width = w;
      c.height = h;
    }
    return c;
  };
}

function makeCtorFactory(Ctor) {
  return (w, h) => new Ctor(w, h);
}

function resolveFactoryFromEnv(env, opts = {}) {
  const e = env && typeof env === 'object' ? env : null;
  if (typeof opts.createHostCanvas === 'function') {
    return opts.createHostCanvas;
  }
  if (e && typeof e.createHostCanvas === 'function') {
    return (w, h, el) => e.createHostCanvas(w, h, el);
  }

  // Real-canvas factories (synchronous toDataURL): the options and env forms of
  // the same factory kind share one priority tier (options first), followed by
  // env.createCanvas and finally a document-like createElement (env first).
  const realFactory =
    (typeof opts.createRealCanvas === 'function' ? (w, h, el) => opts.createRealCanvas(w, h, el) : null)
    || (e && typeof e.createRealCanvas === 'function' ? (w, h, el) => e.createRealCanvas(w, h, el) : null)
    || (e && typeof e.createCanvas === 'function' ? (w, h, el) => e.createCanvas(w, h, el) : null);
  const doc = (e ? (e.realDocument || e.document || e.documentRef) : null) || opts.documentRef;
  const documentFactory = doc && typeof doc.createElement === 'function'
    ? makeDocumentCanvasFactory(doc)
    : null;

  // Offscreen factories: options and env forms share one tier (options first).
  const OffscreenCtor = (opts.offscreenCanvasCtor && typeof opts.offscreenCanvasCtor === 'function'
      ? opts.offscreenCanvasCtor
      : null)
    || (e ? e.OffscreenCanvas : null)
    || (e && e.globalThis && typeof e.globalThis.OffscreenCanvas === 'function' ? e.globalThis.OffscreenCanvas : null);
  const offscreenFactory =
    (typeof opts.offscreenCanvasCtor === 'function' ? makeCtorFactory(opts.offscreenCanvasCtor) : null)
    || (e && typeof e.offscreenCanvasFactory === 'function' ? (w, h) => e.offscreenCanvasFactory(w, h) : null)
    || (typeof OffscreenCtor === 'function' ? makeCtorFactory(OffscreenCtor) : null);

  const host = e ? (e.host || e.platform || e.wx) : null;
  const hostCanvasFactory = host && typeof host.createCanvas === 'function'
    ? (w, h, el) => host.createCanvas(w, h, el)
    : null;
  const hostOffscreenFactory = host && typeof host === 'object' && host !== null
    && typeof host.createOffscreenCanvas === 'function'
    ? (w, h) => host.createOffscreenCanvas({ type: '2d', width: w, height: h })
    : null;

  if (opts.preferOffscreen === true) {
    // Legacy ordering: Offscreen first when one exists, but preferring it must
    // never disable the other factories — with only a real-canvas factory
    // available, that factory is still used instead of FACTORY_MISSING.
    return offscreenFactory || realFactory || documentFactory || hostCanvasFactory || hostOffscreenFactory;
  }
  return realFactory || documentFactory || offscreenFactory || hostCanvasFactory || hostOffscreenFactory;
}

// Resolve a factory that can mint a real canvas element (synchronous toDataURL) from
// the injected options/env, or null when the host only offers OffscreenCanvas-shaped
// factories. Used as the toDataURL encode fallback when the drawing backing itself
// has no synchronous encoder.
function resolveRealCanvasFactory(opts, env) {
  if (typeof opts.createRealCanvas === 'function') {
    return (w, h, el) => opts.createRealCanvas(w, h, el);
  }
  if (env && typeof env.createRealCanvas === 'function') {
    return (w, h, el) => env.createRealCanvas(w, h, el);
  }
  const doc = (env && (env.realDocument || env.document || env.documentRef))
    || (opts.documentRef && typeof opts.documentRef.createElement === 'function' ? opts.documentRef : null);
  if (doc && typeof doc.createElement === 'function') {
    return makeDocumentCanvasFactory(doc);
  }
  if (env && typeof env.createCanvas === 'function') {
    return (w, h, el) => env.createCanvas(w, h, el);
  }
  return null;
}

function resolveWebGL2Getter(options) {
  if (typeof options.getWebGL2 === 'function') return options.getWebGL2;
  if (typeof options.getWebGL2Context === 'function') return options.getWebGL2Context;
  const host = options.host || options.platform || options.env?.host || options.env?.platform;
  if (host && typeof host.getWebGL2Context === 'function') {
    return () => host.getWebGL2Context();
  }
  if (options.gl && isObjectLike(options.gl)) {
    return () => options.gl;
  }
  return null;
}

function elementLabel(element) {
  if (!element || typeof element !== 'object') return String(element);
  if (typeof element.id === 'string' && element.id) return `#${element.id}`;
  if (typeof element.tagName === 'string') return element.tagName;
  if (typeof element.nodeName === 'string') return element.nodeName;
  return 'object';
}

export function createCanvasBackend(options = {}) {
  const opts = options === undefined ? {} : options;
  if (!isObjectLike(opts)) {
    throw createCanvasHostError(TypeError, CODES.INVALID_OPTIONS, 'createCanvasBackend: options must be an object', { received: typeof options });
  }

  const env = opts.env && typeof opts.env === 'object' ? opts.env : null;
  const injectedFactory = resolveFactoryFromEnv(env, opts);
  const realCanvasFactory = resolveRealCanvasFactory(opts, env);

  const getWebGL2 = resolveWebGL2Getter(opts);
  const wrapContexts = opts.wrapContexts !== false;
  const defaultContextAttributes = isObjectLike(opts.contextAttributes) ? { ...opts.contextAttributes } : {};
  const strictErrors = opts.strictErrors === true;

  const records = new WeakMap();
  const allRecords = new Set();

  let getContextCalls = 0;
  let contextCacheHits = 0;
  let contextsCreated = 0;
  let hostCanvasesCreated = 0;
  let sizeSyncs = 0;
  let resizeClears = 0;
  let webgl2Requests = 0;
  let webgl2Passthroughs = 0;
  let toDataURLCalls = 0;
  let toDataURLFallbackEncodes = 0;
  let unsupportedKindRequests = 0;
  let errors = 0;
  let disposed = false;

  function assertUsable(operation) {
    if (disposed) {
      throw createCanvasHostError(Error, CODES.DISPOSED, `createCanvasBackend.${operation}: backend has been disposed`);
    }
  }

  function getOrCreateRecord(element, operation) {
    if (!isObjectLike(element)) {
      errors += 1;
      throw createCanvasHostError(TypeError, CODES.INVALID_ELEMENT, `createCanvasBackend.${operation}: canvas element must be an object, got ${elementLabel(element)}`, { elementType: typeof element });
    }
    let rec = records.get(element);
    if (!rec) {
      rec = {
        element,
        hostCanvas: null,
        context2d: null,
        rawContext2d: null,
        context2dAttrs: null,
        webgl2Context: null,
        webgl2Attempted: false,
        dirtyVersion: 0,
        width: 0,
        height: 0,
        sizeInitialized: false,
        directHostCanvas: false,
        encodeCanvas: null,
      };
      records.set(element, rec);
      allRecords.add(rec);
    }
    return rec;
  }

  function markRecordDirty(rec) {
    rec.dirtyVersion += 1;
  }

  function ensureHostCanvas(rec, width, height, operation) {
    if (rec.hostCanvas) {
      syncHostCanvasSize(rec, width, height, operation);
      return rec.hostCanvas;
    }
    if (typeof injectedFactory !== 'function') {
      errors += 1;
      throw createCanvasHostError(
        Error,
        CODES.FACTORY_MISSING,
        `createCanvasBackend.${operation}: no host canvas factory available; pass createHostCanvas(width, height, element) or an env with createCanvas / OffscreenCanvas / document.createElement`,
        { operation, kind: '2d', width, height },
      );
    }

    let hostCanvas = null;
    try {
      hostCanvas = injectedFactory(width, height, rec.element);
    } catch (err) {
      errors += 1;
      throw createCanvasHostError(
        Error,
        CODES.FACTORY_FAILED,
        `createCanvasBackend.${operation}: createHostCanvas(${width}, ${height}) threw: ${err && err.message ? err.message : String(err)}`,
        { operation, width, height },
        err,
      );
    }

    if (!isHostCanvasLike(hostCanvas)) {
      errors += 1;
      throw createCanvasHostError(
        Error,
        CODES.FACTORY_FAILED,
        `createCanvasBackend.${operation}: createHostCanvas returned an invalid host canvas (expected object with getContext)`,
        { operation, width, height, received: hostCanvas === null ? 'null' : typeof hostCanvas },
      );
    }

    rec.hostCanvas = hostCanvas;
    rec.directHostCanvas = hostCanvas === rec.element;
    if (hostCanvas !== rec.element) {
      records.set(hostCanvas, rec);
    }
    hostCanvasesCreated += 1;
    try {
      Object.defineProperty(hostCanvas, '__airHostCanvas', { value: true, configurable: true, enumerable: false });
    } catch {
      hostCanvas.__airHostCanvas = true;
    }
    syncHostCanvasSize(rec, width, height, operation);
    return hostCanvas;
  }

  function syncHostCanvasSize(rec, width, height, operation) {
    const hostCanvas = rec.hostCanvas;
    const targetW = Math.max(1, Math.round(width));
    const targetH = Math.max(1, Math.round(height));
    const curW = readBackingDimension(hostCanvas, 'width');
    const curH = readBackingDimension(hostCanvas, 'height');
    const sizeChanged = curW !== targetW || curH !== targetH || !rec.sizeInitialized;

    if (curW !== targetW || curH !== targetH) {
      try {
        if (curW !== targetW) hostCanvas.width = targetW;
        if (curH !== targetH) hostCanvas.height = targetH;
      } catch (err) {
        errors += 1;
        throw createCanvasHostError(
          Error,
          CODES.SIZE_SYNC_FAILED,
          `createCanvasBackend.${operation}: failed to sync host canvas size to ${targetW}x${targetH}: ${err && err.message ? err.message : String(err)}`,
          { operation, width: targetW, height: targetH },
          err,
        );
      }
      sizeSyncs += 1;
      if (rec.sizeInitialized) resizeClears += 1;
    }

    if (sizeChanged) {
      markRecordDirty(rec);
      rec.width = targetW;
      rec.height = targetH;
      rec.sizeInitialized = true;
    }
  }

  function resolveDrawSourceForBackend(source) {
    if (!isObjectLike(source)) return source;
    if (source.__airHostCanvas === true) return source;
    const direct = unwrapSource(source);
    if (direct !== source) return resolveDrawSourceForBackend(direct);
    if (source._source && source._source !== source) return resolveDrawSourceForBackend(source._source);
    const attrsMap = readAttrsMapLike(source);
    if (attrsMap && typeof attrsMap.get === 'function' && attrsMap.get('canvasRef')) {
      return resolveDrawSourceForBackend(attrsMap.get('canvasRef'));
    }
    if (source.attrs && source.attrs.canvasRef) return resolveDrawSourceForBackend(source.attrs.canvasRef);

    const rec = records.get(source);
    if (rec) {
      if (rec.webgl2Context && !rec.context2d) {
        return rec.webgl2Context.canvas && isObjectLike(rec.webgl2Context.canvas) ? rec.webgl2Context.canvas : source;
      }
      const host = ensureHostCanvas(rec, readDimension(rec.element, 'width'), readDimension(rec.element, 'height'), 'drawSource');
      return host || source;
    }

    if (isHostCanvasLike(source) && !isVirtualElementLike(source)) return source;
    if (looksLikeCanvasElement(source) || isVirtualElementLike(source)) {
      const host = getOrCreateHostCanvas(source);
      if (host) return host;
    }
    return source;
  }

  function mergeContextAttrs(attrs) {
    if (!isObjectLike(attrs)) return { ...defaultContextAttributes };
    return { ...defaultContextAttributes, ...attrs };
  }

  function getContext2D(element, attrs) {
    const rec = getOrCreateRecord(element, 'getContext');
    if (rec.webgl2Context) {
      return null;
    }
    const width = readDimension(element, 'width');
    const height = readDimension(element, 'height');
    const hostCanvas = ensureHostCanvas(rec, width, height, 'getContext');

    if (rec.context2d) {
      return rec.context2d;
    }

    const contextAttrs = mergeContextAttrs(attrs);
    let ctx = null;
    try {
      ctx = hostCanvas.getContext('2d', contextAttrs);
    } catch (err) {
      errors += 1;
      throw createCanvasHostError(
        Error,
        CODES.CONTEXT_2D_UNAVAILABLE,
        `createCanvasBackend.getContext: host canvas getContext('2d') threw: ${err && err.message ? err.message : String(err)}`,
        { kind: '2d', element: elementLabel(element) },
        err,
      );
    }
    if (!ctx) {
      errors += 1;
      throw createCanvasHostError(
        Error,
        CODES.CONTEXT_2D_UNAVAILABLE,
        'createCanvasBackend.getContext: host canvas returned null for 2d context',
        { kind: '2d', element: elementLabel(element) },
      );
    }

    rec.rawContext2d = ctx;
    rec.context2dAttrs = contextAttrs;
    rec.context2d = wrapContexts
      ? wrap2dContext(ctx, () => markRecordDirty(rec), (src) => resolveDrawSourceForBackend(src))
      : ctx;
    contextsCreated += 1;
    markRecordDirty(rec);
    return rec.context2d;
  }

  function getContextWebGL2(element, attrs) {
    const rec = getOrCreateRecord(element, 'getContext');
    webgl2Requests += 1;
    if (rec.context2d) {
      return null;
    }
    if (rec.webgl2Attempted) {
      return rec.webgl2Context;
    }
    rec.webgl2Attempted = true;
    if (typeof getWebGL2 !== 'function') {
      rec.webgl2Context = null;
      return null;
    }
    let gl = null;
    try {
      gl = getWebGL2(element, attrs) || null;
    } catch (err) {
      rec.webgl2Context = null;
      errors += 1;
      if (strictErrors) {
        throw createCanvasHostError(
          Error,
          CODES.WEBGL2_UNAVAILABLE,
          `createCanvasBackend.getContext: getWebGL2 threw: ${err && err.message ? err.message : String(err)}`,
          { kind: 'webgl2', element: elementLabel(element) },
          err,
        );
      }
      return null;
    }
    rec.webgl2Context = gl;
    if (gl) {
      webgl2Passthroughs += 1;
      rec.hostCanvas = gl.canvas && isObjectLike(gl.canvas) ? gl.canvas : element;
      rec.directHostCanvas = true;
      if (!records.has(rec.hostCanvas)) records.set(rec.hostCanvas, rec);
      markRecordDirty(rec);
    }
    return gl;
  }

  function getContext(canvasEl, kind, attrs) {
    assertUsable('getContext');
    getContextCalls += 1;
    const type = kind === undefined || kind === null ? '2d' : String(kind).toLowerCase();
    if (type === '2d') {
      const existing = isObjectLike(canvasEl) ? records.get(canvasEl) : null;
      if (existing && existing.context2d) contextCacheHits += 1;
      return getContext2D(canvasEl, attrs);
    }
    if (type === 'webgl2') {
      return getContextWebGL2(canvasEl, attrs);
    }
    unsupportedKindRequests += 1;
    return null;
  }

  function toDataURL(canvasEl, type, quality) {
    assertUsable('toDataURL');
    toDataURLCalls += 1;
    if (!isObjectLike(canvasEl)) {
      errors += 1;
      throw createCanvasHostError(TypeError, CODES.INVALID_ELEMENT, `createCanvasBackend.toDataURL: canvas element must be an object, got ${elementLabel(canvasEl)}`);
    }

    const mime = type === undefined || type === null || type === '' ? 'image/png' : String(type);
    const rec = records.get(canvasEl);

    if (rec && rec.webgl2Context && !rec.context2d) {
      const glHostCanvas = (rec.webgl2Context.canvas && isObjectLike(rec.webgl2Context.canvas))
        ? rec.webgl2Context.canvas
        : (rec.hostCanvas || canvasEl);
      if (typeof glHostCanvas.toDataURL === 'function') {
        try {
          return quality === undefined ? glHostCanvas.toDataURL(mime) : glHostCanvas.toDataURL(mime, quality);
        } catch (err) {
          errors += 1;
          throw createCanvasHostError(
            Error,
            CODES.TO_DATA_URL_FAILED,
            `createCanvasBackend.toDataURL: webgl2 canvas toDataURL failed: ${err && err.message ? err.message : String(err)}`,
            { kind: 'webgl2', mime },
            err,
          );
        }
      }
      errors += 1;
      throw createCanvasHostError(
        Error,
        CODES.TO_DATA_URL_UNSUPPORTED,
        'createCanvasBackend.toDataURL: webgl2 canvas has no toDataURL backing (requires preserveDrawingBuffer or injected host canvas with toDataURL)',
        { kind: 'webgl2', mime },
      );
    }

    if (rec && rec.webgl2Context) {
      if (!rec.context2d) {
        errors += 1;
        throw createCanvasHostError(
          Error,
          CODES.TO_DATA_URL_UNSUPPORTED,
          'createCanvasBackend.toDataURL: canvas is already bound to a webgl2 context',
          { kind: 'webgl2', mime },
        );
      }
    }

    const width = readDimension(canvasEl, 'width');
    const height = readDimension(canvasEl, 'height');
    const targetRec = rec || getOrCreateRecord(canvasEl, 'toDataURL');
    const hostCanvas = ensureHostCanvas(targetRec, width, height, 'toDataURL');

    if (typeof hostCanvas.toDataURL !== 'function') {
      const encoded = tryEncodeViaRealBacking(targetRec, hostCanvas, mime, quality);
      if (encoded !== null && encoded !== undefined) return encoded;
      if (typeof hostCanvas.convertToBlob === 'function' && opts.asyncToDataURL !== true) {
        errors += 1;
        throw createCanvasHostError(
          Error,
          CODES.TO_DATA_URL_UNSUPPORTED,
          'createCanvasBackend.toDataURL: host canvas is an OffscreenCanvas without synchronous toDataURL; provide an HTMLCanvasElement factory for synchronous toDataURL',
          { mime, hint: 'OffscreenCanvas.convertToBlob' },
        );
      }
      errors += 1;
      throw createCanvasHostError(
        Error,
        CODES.TO_DATA_URL_UNSUPPORTED,
        'createCanvasBackend.toDataURL: host canvas does not support toDataURL()',
        { mime },
      );
    }

    try {
      if (quality === undefined) {
        return mime === undefined ? hostCanvas.toDataURL() : hostCanvas.toDataURL(mime);
      }
      return hostCanvas.toDataURL(mime, quality);
    } catch (err) {
      errors += 1;
      throw createCanvasHostError(
        Error,
        CODES.TO_DATA_URL_FAILED,
        `createCanvasBackend.toDataURL: host canvas toDataURL failed: ${err && err.message ? err.message : String(err)}`,
        { mime, quality: quality === undefined ? null : quality },
        err,
      );
    }
  }

  // Copy the (possibly OffscreenCanvas) drawing backing into a lazily created real
  // canvas and encode there. Returns null when no real-canvas factory is available,
  // the minted canvas still lacks toDataURL, or the pixel copy itself fails — the
  // caller then raises the structured TO_DATA_URL_UNSUPPORTED error as before.
  function tryEncodeViaRealBacking(rec, hostCanvas, mime, quality) {
    if (typeof realCanvasFactory !== 'function') return null;
    const width = Math.max(1, Math.round(readBackingDimension(hostCanvas, 'width') > 0
      ? readBackingDimension(hostCanvas, 'width')
      : rec.width));
    const height = Math.max(1, Math.round(readBackingDimension(hostCanvas, 'height') > 0
      ? readBackingDimension(hostCanvas, 'height')
      : rec.height));

    let encodeCanvas = rec.encodeCanvas;
    if (!encodeCanvas || typeof encodeCanvas.toDataURL !== 'function') {
      let minted = null;
      try {
        minted = realCanvasFactory(width, height, rec.element);
      } catch {
        return null;
      }
      if (!isHostCanvasLike(minted) || typeof minted.toDataURL !== 'function') return null;
      encodeCanvas = minted;
      rec.encodeCanvas = minted;
    }

    if (readBackingDimension(encodeCanvas, 'width') !== width
      || readBackingDimension(encodeCanvas, 'height') !== height) {
      try {
        encodeCanvas.width = width;
        encodeCanvas.height = height;
      } catch {
        return null;
      }
    }

    try {
      const sourceCtx = rec.rawContext2d || null;
      let encodeCtx = null;
      if (typeof encodeCanvas.getContext === 'function') {
        encodeCtx = encodeCanvas.getContext('2d');
      }
      if (encodeCtx && sourceCtx && typeof sourceCtx.getImageData === 'function'
        && typeof encodeCtx.putImageData === 'function') {
        const pixels = sourceCtx.getImageData(0, 0, width, height);
        encodeCtx.putImageData(pixels, 0, 0);
      } else if (encodeCtx && typeof encodeCtx.drawImage === 'function') {
        encodeCtx.drawImage(hostCanvas, 0, 0);
      } else {
        return null;
      }
      toDataURLFallbackEncodes += 1;
      return quality === undefined ? encodeCanvas.toDataURL(mime) : encodeCanvas.toDataURL(mime, quality);
    } catch {
      return null;
    }
  }

  function getHostCanvas(canvasElOrInput) {
    assertUsable('getHostCanvas');
    if (!isObjectLike(canvasElOrInput)) return null;
    const rec = records.get(canvasElOrInput);
    if (rec) {
      return rec.hostCanvas || null;
    }
    if (isHostCanvasLike(canvasElOrInput) && (canvasElOrInput.__airHostCanvas || !isVirtualElementLike(canvasElOrInput))) {
      return unwrapSource(canvasElOrInput);
    }
    if (isHostCanvasLike(canvasElOrInput.hostCanvas)) {
      return unwrapSource(canvasElOrInput.hostCanvas);
    }
    return null;
  }

  function getOrCreateHostCanvas(canvasElOrInput) {
    assertUsable('getOrCreateHostCanvas');
    const existing = getHostCanvas(canvasElOrInput);
    if (existing) return existing;
    if (!isObjectLike(canvasElOrInput)) {
      throw createCanvasHostError(TypeError, CODES.INVALID_ELEMENT, 'createCanvasBackend.getOrCreateHostCanvas: canvas element must be an object');
    }
    getContext(canvasElOrInput, '2d');
    return getHostCanvas(canvasElOrInput);
  }

  function getRawContext2D(canvasEl) {
    assertUsable('getRawContext2D');
    if (!isObjectLike(canvasEl)) return null;
    const rec = records.get(canvasEl);
    if (rec && rec.rawContext2d) return rec.rawContext2d;
    return null;
  }

  function getDirtyVersion(canvasElOrInput) {
    assertUsable('getDirtyVersion');
    if (!isObjectLike(canvasElOrInput)) return null;
    const rec = records.get(canvasElOrInput);
    if (rec) return rec.dirtyVersion;
    if (typeof canvasElOrInput.__drawVersion === 'function') {
      try {
        return canvasElOrInput.__drawVersion();
      } catch {
        return null;
      }
    }
    if (typeof canvasElOrInput.drawVersion === 'number' && Number.isFinite(canvasElOrInput.drawVersion)) {
      return canvasElOrInput.drawVersion;
    }
    if (typeof canvasElOrInput.dirtyVersion === 'number' && Number.isFinite(canvasElOrInput.dirtyVersion)) {
      return canvasElOrInput.dirtyVersion;
    }
    if (typeof canvasElOrInput.getDirtyVersion === 'function' && canvasElOrInput !== api) {
      try {
        const v = canvasElOrInput.getDirtyVersion();
        return typeof v === 'number' && Number.isFinite(v) ? v : null;
      } catch {
        return null;
      }
    }
    return null;
  }

  function markDirty(canvasEl) {
    assertUsable('markDirty');
    if (!isObjectLike(canvasEl)) return false;
    const rec = records.get(canvasEl);
    if (!rec) return false;
    markRecordDirty(rec);
    return true;
  }

  function syncElement(canvasEl) {
    assertUsable('syncElement');
    if (!isObjectLike(canvasEl)) {
      throw createCanvasHostError(TypeError, CODES.INVALID_ELEMENT, 'createCanvasBackend.syncElement: canvas element must be an object');
    }
    const rec = records.get(canvasEl);
    if (!rec || !rec.hostCanvas) return false;
    syncHostCanvasSize(rec, readDimension(canvasEl, 'width'), readDimension(canvasEl, 'height'), 'syncElement');
    return true;
  }

  function release(canvasEl) {
    assertUsable('release');
    if (!isObjectLike(canvasEl)) return false;
    const rec = records.get(canvasEl);
    if (!rec) return false;
    allRecords.delete(rec);
    if (records.get(rec.element) === rec) records.delete(rec.element);
    if (rec.hostCanvas && records.get(rec.hostCanvas) === rec) records.delete(rec.hostCanvas);
    return true;
  }

  function getStats() {
    return {
      getContextCalls,
      contextCacheHits,
      contextsCreated,
      hostCanvasesCreated,
      trackedElements: allRecords.size,
      sizeSyncs,
      resizeClears,
      webgl2Requests,
      webgl2Passthroughs,
      unsupportedKindRequests,
      toDataURLCalls,
      toDataURLFallbackEncodes,
      errors,
      disposed,
    };
  }

  function getCanvasElements() {
    assertUsable('getCanvasElements');
    const out = [];
    for (const rec of allRecords) {
      if (rec.context2d) out.push(rec.element);
    }
    return out;
  }

  function getPrimaryElement() {
    assertUsable('getPrimaryElement');
    const list = getCanvasElements();
    return list.length > 0 ? list[0] : null;
  }

  function dispose() {
    allRecords.clear();
    disposed = true;
  }

  const api = {
    getContext,
    toDataURL,
    getHostCanvas,
    getOrCreateHostCanvas,
    getRawContext2D,
    getDirtyVersion,
    markDirty,
    syncElement,
    getCanvasElements,
    getPrimaryElement,
    release,
    getStats,
    dispose,
    isCanvasElement: looksLikeCanvasElement,
  };

  return api;
}

export function getUnwrappedContext2D(context) {
  if (!isObjectLike(context)) return context;
  return RAW_CONTEXTS.get(context) || context.__raw || context;
}
