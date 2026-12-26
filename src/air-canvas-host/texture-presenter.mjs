// Canvas texture presenter: uploads a host 2D canvas backing into a WebGL2 texture via
// immutable texStorage2D + 7-arg source texSubImage2D when content/size changes.
// Works with direct WebGL2 calls by default (zero sibling runtime imports besides air-contracts),
// or delegates texture lifecycle to an injected options.textureManager implementing the
// air-texture createTextureManager surface (createTexture / getTextureHandle / bindTexture / release).
//
// Orientation convention (documented contract):
// - Upload sets UNPACK_FLIP_Y_WEBGL = false, UNPACK_PREMULTIPLY_ALPHA_WEBGL = false,
//   UNPACK_SKIP_PIXELS = 0, UNPACK_SKIP_ROWS = 0 and UNPACK_ALIGNMENT = 1.
// - With UNPACK_FLIP_Y_WEBGL = false, texel row 0 (GL texture coordinate v = 0) holds the TOP
//   row of the 2D canvas (CSS y-down). Texture memory is top-left origin, y-down.
// - Consumers:
//   * UI quad shaders (`air-render` KIND_TEXTURE_QUAD, `flags` without UV_FLIP_Y=16, uvRect [0,0,1,1]):
//     quad vertex (0,0) is top-left in CSS space and samples uv=(0,0) -> canvas top-left. Use flags=0
//     (this presenter's default in buildQuadInstance). Pass flipY:true or flags UV_FLIP_Y only if you
//     also uploaded with flipY:true.
//   * Fullscreen GL passes whose vertex shader maps clip (+1 top) to vUv.y=1 (e.g. air-render
//     FULLSCREEN_VERTEX_SHADER or air-composite fullscreen passes sampling a framebuffer):
//     sampling raw texture(vUv) would place vUv=0 at screen bottom. For those passes use
//     getUvTransform() -> { uvRect: [0,1,1,0], flipYInShader: true } (i.e. v = 1 - vUv.y),
//     or set presenter option flipY: true (and shader UV_FLIP_Y / v=1-vUv.y accordingly).
//
// Dirty / unchanged-frame detection (first matching signal wins):
// 1. Explicit caller signal: upload(canvasEl, { frameId }) / { version } / { dirty: boolean }
//    (or upload(canvasEl, frameId) shorthand, or { canvasEl, frameId } / { canvasEl, dirty } target object).
// 2. Backend / canvas version: backend.getDirtyVersion(element), canvas.__drawVersion(),
//    canvas.drawVersion, canvas.dirtyVersion. Our createCanvasBackend returns a Proxy 2D context
//    that increments its version on every drawing call (non-mutating reads/paths excluded), so
//    drawing into the context is detected even when the caller passes no frameId.
// 3. Fallback for raw host canvases without any version signal: upload every call (never freeze
//    an uninstrumented canvas on frame 1). Pass frameId or dirty:false to throttle these.
// Size changes always reallocate storage via texStorage2D regardless of frameId/version.

// GL state discipline:
// - All texture mutations happen on a chosen texture unit (default unit 0), never leaving a
//   different active unit selected.
// - Previous ACTIVE_TEXTURE, TEXTURE_2D binding on that unit, and UNPACK_* pixelStorei values are
//   snapshotted via real WebGL2 getParameter before mutating and restored in finally (on both
//   success and failure). When textureManager is used with a non-zero unit, unit 0 TEXTURE_BINDING_2D
//   is also snapshotted and restored because air-texture createTexture binds on unit 0 internally.
//   textureManager's own bind cache is invalidated afterwards so external restoration of bindings
//   never leaves a stale cache hit.
//
// Readiness and resize atomicity:
// - getTextureHandle() returns a live WebGLTexture only when the resolved entry is ready.
// - draw() requires a ready entry (or explicit opts.handle) and throws TEXTURE_NOT_READY otherwise;
//   exceptions from drawFn / drawTextureQuad / compositeLayer are wrapped in DRAW_FAILED.
// - Zero-size uploads release any previously allocated GPU texture and mark the entry not ready.
// - Resize allocates and uploads a NEW texture before releasing the old one: if texStorage2D or
//   texSubImage2D fails, the previous texture, handle, dimensions and ready state stay intact.

import {
  RENDER_KIND,
  INSTANCE_STRIDE_FLOATS,
  writeInstance,
} from '../air-contracts/instance-layout.mjs';
import { CANVAS_HOST_ERROR_CODES as CODES, createCanvasHostError } from './errors.mjs';

const FALLBACK_GL = Object.freeze({
  TEXTURE_2D: 0x0de1,
  TEXTURE0: 0x84c0,
  TEXTURE_BINDING_2D: 0x8069,
  ACTIVE_TEXTURE: 0x84e0,
  MAX_TEXTURE_SIZE: 0x0d33,
  RGBA: 0x1908,
  RGBA8: 0x8058,
  R8: 0x8229,
  RED: 0x1903,
  UNSIGNED_BYTE: 0x1401,
  UNPACK_ALIGNMENT: 0x0cf5,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_SKIP_ROWS: 0x0cf6,
});

export const PRESENTER_ORIENTATION = Object.freeze({
  unpackFlipY: false,
  origin: 'top-left',
  yDirection: 'down',
  uiQuadFlags: 0,
  fullscreenPassUvRect: Object.freeze([0, 1, 1, 0]),
  description: 'UNPACK_FLIP_Y_WEBGL=false stores canvas row 0 (top) at GL texture v=0; top-left y-down texture memory. UI TEXTURE_QUAD with flags=0 samples upright; fullscreen passes mapping clip-top to v=1 use uvRect [0,1,1,0] or v=1-vUv.',
});

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function unwrapSource(source) {
  if (isObjectLike(source)) {
    if (source.__raw !== undefined && source.__raw !== null) return source.__raw;
    if (source.attrs && isObjectLike(source.attrs) && source.attrs.canvasRef) return source.attrs.canvasRef;
    if (source._source) return source._source;
    if (source.canvasRef) return source.canvasRef;
  }
  return source;
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function looksLikeHostCanvas(value) {
  return isObjectLike(value)
    && typeof value.getContext === 'function'
    && typeof value.width === 'number'
    && typeof value.height === 'number';
}

function looksLikeCanvasElement(value) {
  if (!isObjectLike(value)) return false;
  const tag = value.tagName || value.localName || value.nodeName;
  return typeof tag === 'string' && tag.toLowerCase() === 'canvas';
}

function isDrawableCanvas(value) {
  return isObjectLike(value) && typeof value.width === 'number' && typeof value.height === 'number'
    && (typeof value.getContext === 'function' || value.__isHostCanvasLike === true || value.tagName === 'CANVAS' || typeof value.data === 'object');
}

export function createCanvasTexturePresenter(options = {}) {
  if (!isObjectLike(options)) {
    throw createCanvasHostError(TypeError, CODES.INVALID_OPTIONS, 'createCanvasTexturePresenter: options must be an object');
  }
  const gl = options.gl;
  if (!isObjectLike(gl)) {
    throw createCanvasHostError(TypeError, CODES.GL_REQUIRED, 'createCanvasTexturePresenter: options.gl must be a WebGL2 context (or compatible mock)');
  }
  for (const method of ['createTexture', 'deleteTexture', 'texStorage2D', 'texSubImage2D', 'bindTexture', 'activeTexture', 'pixelStorei']) {
    if (typeof gl[method] !== 'function') {
      throw createCanvasHostError(TypeError, CODES.GL_REQUIRED, `createCanvasTexturePresenter: gl.${method} must be a function`, { method });
    }
  }

  function enumOf(name) {
    return gl[name] !== undefined && gl[name] !== null ? gl[name] : FALLBACK_GL[name];
  }

  const TEXTURE_2D = enumOf('TEXTURE_2D');
  const TEXTURE0 = enumOf('TEXTURE0');
  const TEXTURE_BINDING_2D = enumOf('TEXTURE_BINDING_2D');
  const ACTIVE_TEXTURE = enumOf('ACTIVE_TEXTURE');
  const MAX_TEXTURE_SIZE = enumOf('MAX_TEXTURE_SIZE');
  const UNPACK_ALIGNMENT = enumOf('UNPACK_ALIGNMENT');
  const UNPACK_FLIP_Y_WEBGL = enumOf('UNPACK_FLIP_Y_WEBGL');
  const UNPACK_PREMULTIPLY_ALPHA_WEBGL = enumOf('UNPACK_PREMULTIPLY_ALPHA_WEBGL');
  const UNPACK_SKIP_PIXELS = enumOf('UNPACK_SKIP_PIXELS');
  const UNPACK_SKIP_ROWS = enumOf('UNPACK_SKIP_ROWS');

  const defaultBackend = options.backend || null;

  const formatName = options.format === undefined || options.format === null
    ? 'rgba8'
    : String(options.format).toLowerCase();
  if (formatName !== 'rgba8' && formatName !== 'r8') {
    throw createCanvasHostError(RangeError, CODES.INVALID_OPTIONS, `createCanvasTexturePresenter: unsupported format "${String(options.format)}" (expected rgba8 or r8)`, { format: formatName });
  }
  const formatSpec = formatName === 'r8'
    ? { internalFormat: enumOf('R8'), format: enumOf('RED'), bytesPerPixel: 1 }
    : { internalFormat: enumOf('RGBA8'), format: enumOf('RGBA'), bytesPerPixel: 4 };
  const TYPE_UNSIGNED_BYTE = enumOf('UNSIGNED_BYTE');

  const flipY = options.flipY === true;
  const premultiplyAlpha = options.premultiplyAlpha === true;
  const defaultUnit = options.unit === undefined ? 0 : options.unit;
  if (!Number.isInteger(defaultUnit) || defaultUnit < 0) {
    throw createCanvasHostError(RangeError, CODES.INVALID_OPTIONS, `createCanvasTexturePresenter: unit must be a non-negative integer, got ${String(options.unit)}`);
  }

  const explicitMaxSize = options.maxSize !== undefined && options.maxSize !== null
    ? Number(options.maxSize)
    : null;
  if (explicitMaxSize !== null && (!Number.isFinite(explicitMaxSize) || explicitMaxSize <= 0)) {
    throw createCanvasHostError(RangeError, CODES.INVALID_OPTIONS, `createCanvasTexturePresenter: maxSize must be a positive number, got ${String(options.maxSize)}`);
  }

  const filterMode = options.filter === 'nearest' || options.filter === gl.NEAREST ? 'nearest' : 'linear';
  const wrapMode = options.wrap === 'repeat' ? 'repeat' : 'clamp';

  const externalTextureManager = isObjectLike(options.textureManager) ? options.textureManager : null;
  if (externalTextureManager && typeof externalTextureManager.createTexture !== 'function') {
    throw createCanvasHostError(TypeError, CODES.INVALID_OPTIONS, 'createCanvasTexturePresenter: options.textureManager must expose createTexture(options)', {});
  }

  const entries = new Map();
  let nextEntryId = 1;
  let nextPrimaryKey = 1;
  let primaryEntry = null;

  let disposed = false;
  let uploadCalls = 0;
  let uploadedFrames = 0;
  let skippedUnchanged = 0;
  let storageAllocations = 0;
  let resizeReallocations = 0;
  let bytesUploaded = 0;
  let lastError = null;
  const errors = [];

  function recordError(err) {
    lastError = err;
    errors.push(err);
    if (errors.length > 64) errors.shift();
  }

  function assertNotDisposed(operation) {
    if (disposed) {
      throw createCanvasHostError(Error, CODES.DISPOSED, `createCanvasTexturePresenter.${operation}: presenter has been disposed`);
    }
  }

  function queryParam(pname, fallback) {
    if (typeof gl.getParameter !== 'function') return fallback;
    try {
      const value = gl.getParameter(pname);
      return value === undefined ? fallback : value;
    } catch {
      return fallback;
    }
  }

  function captureGlSnapshot(unitEnum) {
    const active = queryParam(ACTIVE_TEXTURE, unitEnum);
    const snapshot = {
      activeTexture: typeof active === 'number' && active >= TEXTURE0 ? active : unitEnum,
      unitEnum,
      bound: null,
      unpack: {
        alignment: queryParam(UNPACK_ALIGNMENT, 4),
        flipY: queryParam(UNPACK_FLIP_Y_WEBGL, false),
        premultiplyAlpha: queryParam(UNPACK_PREMULTIPLY_ALPHA_WEBGL, false),
        skipPixels: queryParam(UNPACK_SKIP_PIXELS, 0),
        skipRows: queryParam(UNPACK_SKIP_ROWS, 0),
      },
      boundReadable: false,
    };
    if (typeof gl.getParameter === 'function') {
      try {
        gl.activeTexture(unitEnum);
        snapshot.bound = gl.getParameter(TEXTURE_BINDING_2D);
        snapshot.boundReadable = true;
      } catch {
        snapshot.boundReadable = false;
      }
    }
    return snapshot;
  }

  function restoreGlSnapshot(snapshot) {
    if (!snapshot) return;
    gl.activeTexture(snapshot.unitEnum);
    if (snapshot.boundReadable) {
      gl.bindTexture(TEXTURE_2D, snapshot.bound || null);
    }
    const u = snapshot.unpack;
    gl.pixelStorei(UNPACK_ALIGNMENT, u.alignment);
    gl.pixelStorei(UNPACK_FLIP_Y_WEBGL, u.flipY);
    gl.pixelStorei(UNPACK_PREMULTIPLY_ALPHA_WEBGL, u.premultiplyAlpha);
    gl.pixelStorei(UNPACK_SKIP_PIXELS, u.skipPixels);
    gl.pixelStorei(UNPACK_SKIP_ROWS, u.skipRows);
    gl.activeTexture(snapshot.activeTexture);
  }

  function invalidateManagerBindCache(manager) {
    if (manager && typeof manager.invalidateBindCache === 'function') {
      manager.invalidateBindCache();
    }
  }

  function captureUnit0Binding() {
    const unit0Enum = TEXTURE0;
    const capture = { unitEnum: unit0Enum, bound: null, readable: false };
    if (typeof gl.getParameter !== 'function') return capture;
    let active = unit0Enum;
    try {
      const a = gl.getParameter(ACTIVE_TEXTURE);
      if (typeof a === 'number' && a >= TEXTURE0) active = a;
    } catch {
      // use default active unit fallback
    }
    try {
      gl.activeTexture(unit0Enum);
      capture.bound = gl.getParameter(TEXTURE_BINDING_2D) || null;
      capture.readable = true;
    } catch {
      capture.readable = false;
    } finally {
      try {
        gl.activeTexture(active);
      } catch {
        // best-effort active unit restore during capture
      }
    }
    return capture;
  }

  function restoreUnit0Binding(unit0Snapshot, finalActiveEnum) {
    if (!unit0Snapshot || !unit0Snapshot.readable) return;
    try {
      gl.activeTexture(unit0Snapshot.unitEnum);
      gl.bindTexture(TEXTURE_2D, unit0Snapshot.bound || null);
    } finally {
      gl.activeTexture(finalActiveEnum);
    }
  }

  function bindOnActiveUnit(entry) {
    const handle = getHandleForEntry(entry, false);
    if (!handle) {
      throw createCanvasHostError(Error, CODES.TEXTURE_NOT_READY, 'createCanvasTexturePresenter.upload: entry texture handle is unavailable');
    }
    gl.activeTexture(TEXTURE0 + defaultUnit);
    gl.bindTexture(TEXTURE_2D, handle);
  }

  function applyUnpackState() {
    gl.pixelStorei(UNPACK_SKIP_PIXELS, 0);
    gl.pixelStorei(UNPACK_SKIP_ROWS, 0);
    gl.pixelStorei(UNPACK_FLIP_Y_WEBGL, flipY);
    gl.pixelStorei(UNPACK_PREMULTIPLY_ALPHA_WEBGL, premultiplyAlpha);
    gl.pixelStorei(UNPACK_ALIGNMENT, 1);
  }

  function allocateStorage(entry, width, height, source, isResize) {
    entry.manager = externalTextureManager;
    const unitEnum = TEXTURE0 + defaultUnit;
    const snapshot = captureGlSnapshot(unitEnum);
    const unit0Snapshot = entry.manager && defaultUnit !== 0 ? captureUnit0Binding() : null;
    const prevTexId = entry.texId;
    const prevHandle = entry.handle;
    let newTexId = null;
    let newHandle = null;
    let createdViaManager = false;
    let succeeded = false;

    try {
      if (entry.manager) {
        // Do not pass `key` to textureManager.createTexture: air-texture keys are immutable
        // in width/height. We own an unkeyed texture and release/recreate on resize.
        invalidateManagerBindCache(entry.manager);
        newTexId = entry.manager.createTexture({
          width,
          height,
          format: formatName,
          filter: filterMode,
          wrap: wrapMode,
        });
        createdViaManager = true;
        newHandle = getManagerHandle(entry.manager, newTexId);
        if (!newHandle) {
          throw new Error('textureManager.getTextureHandle is unavailable');
        }
        gl.activeTexture(unitEnum);
        gl.bindTexture(TEXTURE_2D, newHandle);
        invalidateManagerBindCache(entry.manager);
      } else {
        newHandle = gl.createTexture();
        if (!newHandle) {
          throw new Error('gl.createTexture returned null');
        }
        newTexId = newHandle;
        gl.activeTexture(unitEnum);
        gl.bindTexture(TEXTURE_2D, newHandle);
        gl.texStorage2D(TEXTURE_2D, 1, formatSpec.internalFormat, width, height);
        if (typeof gl.texParameteri === 'function') {
          const linear = gl.LINEAR !== undefined ? gl.LINEAR : 0x2601;
          const nearest = gl.NEAREST !== undefined ? gl.NEAREST : 0x2600;
          const clamp = gl.CLAMP_TO_EDGE !== undefined ? gl.CLAMP_TO_EDGE : 0x812f;
          const repeat = gl.REPEAT !== undefined ? gl.REPEAT : 0x2900;
          gl.texParameteri(TEXTURE_2D, gl.TEXTURE_MIN_FILTER || 0x2801, filterMode === 'nearest' ? nearest : linear);
          gl.texParameteri(TEXTURE_2D, gl.TEXTURE_MAG_FILTER || 0x2800, filterMode === 'nearest' ? nearest : linear);
          gl.texParameteri(TEXTURE_2D, gl.TEXTURE_WRAP_S || 0x2802, wrapMode === 'repeat' ? repeat : clamp);
          gl.texParameteri(TEXTURE_2D, gl.TEXTURE_WRAP_T || 0x2803, wrapMode === 'repeat' ? repeat : clamp);
        }
      }

      // Upload into the NEW texture before touching the previous texture or entry binding.
      applyUnpackState();
      gl.texSubImage2D(TEXTURE_2D, 0, 0, 0, formatSpec.format, TYPE_UNSIGNED_BYTE, source);

      entry.texId = newTexId;
      entry.handle = newHandle;
      entry.width = width;
      entry.height = height;
      storageAllocations += 1;
      if (isResize) resizeReallocations += 1;
      succeeded = true;
    } catch (err) {
      // Clean up only the partially created new texture; entry still points at the old texture.
      if (createdViaManager && entry.manager && newTexId !== null && newTexId !== prevTexId) {
        try {
          entry.manager.release(newTexId);
        } catch (cleanupErr) {
          recordError(cleanupErr);
        }
      } else if (!createdViaManager && newHandle && newHandle !== prevHandle) {
        try {
          gl.deleteTexture(newHandle);
        } catch (cleanupErr) {
          recordError(cleanupErr);
        }
      }
      throw err;
    } finally {
      try {
        restoreGlSnapshot(snapshot);
        restoreUnit0Binding(unit0Snapshot, snapshot.activeTexture);
      } finally {
        invalidateManagerBindCache(entry.manager);
      }
    }

    if (succeeded) {
      if (entry.manager) {
        if (prevTexId !== null && prevTexId !== newTexId && typeof entry.manager.release === 'function') {
          try {
            entry.manager.release(prevTexId);
          } catch (err) {
            recordError(err);
          }
        }
        invalidateManagerBindCache(entry.manager);
      } else if (prevHandle && prevHandle !== newHandle) {
        try {
          if (prevHandle.deleted !== true) gl.deleteTexture(prevHandle);
        } catch (err) {
          recordError(err);
        }
      }
    }
  }

  function uploadSource(entry, source) {
    const unitEnum = TEXTURE0 + defaultUnit;
    const snapshot = captureGlSnapshot(unitEnum);
    try {
      gl.activeTexture(unitEnum);
      bindOnActiveUnit(entry);
      applyUnpackState();
      // 7-argument DOM-source overload: (target, level, xoffset, yoffset, format, type, source).
      gl.texSubImage2D(
        TEXTURE_2D,
        0,
        0,
        0,
        formatSpec.format,
        TYPE_UNSIGNED_BYTE,
        source,
      );
    } finally {
      try {
        restoreGlSnapshot(snapshot);
      } finally {
        invalidateManagerBindCache(entry.manager);
      }
    }
    const uploadedBytes = entry.width > 0 && entry.height > 0
      ? (source && source.width && source.height
        ? Math.min(entry.width, Math.floor(source.width)) * Math.min(entry.height, Math.floor(source.height)) * formatSpec.bytesPerPixel
        : entry.width * entry.height * formatSpec.bytesPerPixel)
      : 0;
    bytesUploaded += uploadedBytes;
    return uploadedBytes;
  }

  function destroyEntryGpu(entry) {
    if (entry.manager) {
      try {
        if (entry.texId !== null && typeof entry.manager.release === 'function') {
          entry.manager.release(entry.texId);
        }
      } catch (err) {
        recordError(err);
      }
      invalidateManagerBindCache(entry.manager);
    } else if (entry.handle && entry.handle.deleted !== true) {
      try {
        gl.deleteTexture(entry.handle);
      } catch (err) {
        recordError(err);
      }
    }
    entry.texId = null;
    entry.handle = null;
    entry.ready = false;
  }

  function lookupEntryByElement(element) {
    if (!isObjectLike(element)) return null;
    for (const entry of entries.values()) {
      if (entry.element === element) return entry;
    }
    return null;
  }

  function lookupEntryByCanvas(canvas) {
    if (!isObjectLike(canvas)) return null;
    for (const entry of entries.values()) {
      if (entry.element === canvas || entry.canvas === canvas) return entry;
    }
    return null;
  }

  function isBackendLike(value) {
    if (!isObjectLike(value) || typeof value.getContext !== 'function') return false;
    if (typeof value.width === 'number' || typeof value.height === 'number') return false;
    return typeof value.getHostCanvas === 'function' || typeof value.toDataURL === 'function';
  }

  function resolveInput(target, opts) {
    let backend = opts.backend || defaultBackend || null;
    let element = null;
    let explicitCanvas = null;
    let explicitVersion;
    let dirtyFlag;

    const isDescriptor = isObjectLike(target)
      && !isBackendLike(target)
      && !looksLikeHostCanvas(target)
      && (target.canvasEl !== undefined || target.element !== undefined || target.canvas !== undefined
        || target.hostCanvas !== undefined || target.source !== undefined || target.backend !== undefined);

    if (isBackendLike(target)) {
      backend = target;
      element = opts.canvasEl || opts.element || opts.elementOrCanvas || null;
      if (!element && Array.isArray(opts.elements) && opts.elements.length > 0) {
        element = opts.elements[0];
      }
    } else if (isDescriptor) {
      if (isObjectLike(target.backend)) backend = target.backend;
      else if (typeof target.backend === 'function') backend = target.backend;
      element = target.canvasEl || target.element || null;
      explicitCanvas = target.canvas || target.hostCanvas || target.source || null;
      if (hasOwn(target, 'frameId')) explicitVersion = target.frameId;
      if (hasOwn(target, 'version')) explicitVersion = target.version;
      if (hasOwn(target, 'dirty')) dirtyFlag = target.dirty;
    } else if (looksLikeHostCanvas(target) && !looksLikeCanvasElement(target) && !opts.canvasEl && !opts.element) {
      explicitCanvas = target;
    } else {
      element = target || null;
    }

    if (!element && opts.canvasEl) element = opts.canvasEl;
    if (!element && opts.element) element = opts.element;
    if (!backend && element && typeof element.getContext !== 'function' && opts.createHostCanvas) {
      backend = opts.createHostCanvas;
    }
    if (!explicitCanvas) {
      explicitCanvas = opts.source || opts.hostCanvas || opts.canvas || null;
    }
    if (hasOwn(opts, 'frameId')) explicitVersion = opts.frameId;
    else if (hasOwn(opts, 'version')) explicitVersion = opts.version;
    if (hasOwn(opts, 'dirty')) dirtyFlag = opts.dirty;

    return { backend, element, explicitCanvas, explicitVersion, dirtyFlag };
  }

  function resolveBacking(resolved) {
    const { backend, element, explicitCanvas } = resolved;

    if (explicitCanvas) {
      const canvas = explicitCanvas.__raw || explicitCanvas;
      if (isObjectLike(canvas) && typeof canvas.width === 'number' && typeof canvas.height === 'number') {
        return { canvas, backend };
      }
    }

    if (typeof backend === 'function') {
      const c = backend(element);
      if (c) return { canvas: c, backend: null };
    }

    if (!element) {
      throw createCanvasHostError(
        Error,
        CODES.BACKING_UNAVAILABLE,
        'createCanvasTexturePresenter.upload: no canvas element or host canvas supplied (pass canvasEl, { canvasEl, backend }, a host canvas with getContext, or options.backend)',
        { field: 'canvasEl' },
      );
    }

    if (backend && typeof backend !== 'function' && (typeof backend !== 'object' || (typeof backend.getOrCreateHostCanvas !== 'function' && typeof backend.getHostCanvas !== 'function' && typeof backend.getContext !== 'function'))) {
      throw createCanvasHostError(
        TypeError,
        CODES.INVALID_BACKEND,
        'createCanvasTexturePresenter.upload: backend must be a function or expose getContext/getHostCanvas',
        { received: typeof backend },
      );
    }

    if (backend) {
      if (typeof backend.getOrCreateHostCanvas === 'function') {
        const c = backend.getOrCreateHostCanvas(element);
        if (c) return { canvas: c, backend };
      }
      if (typeof backend.getHostCanvas === 'function') {
        const c = backend.getHostCanvas(element);
        if (c) return { canvas: c, backend };
      }
      if (typeof backend.getContext === 'function') {
        const ctx = backend.getContext(element, '2d');
        if (ctx && ctx.canvas) return { canvas: unwrapSource(ctx.canvas), backend };
        if (typeof backend.getHostCanvas === 'function') {
          const c = backend.getHostCanvas(element);
          if (c) return { canvas: c, backend };
        }
      }
    }

    if (isObjectLike(element) && element.__raw && typeof element.__raw.getContext === 'function') {
      return { canvas: element.__raw, backend };
    }

    if (isDrawableCanvas(element) && !looksLikeCanvasElement(element)) {
      return { canvas: element, backend };
    }

    if (isObjectLike(element) && typeof element.getContext === 'function') {
      let ctx = null;
      try {
        ctx = element.getContext('2d');
      } catch (err) {
        throw createCanvasHostError(
          Error,
          CODES.CONTEXT_2D_UNAVAILABLE,
          `createCanvasTexturePresenter.upload: element.getContext('2d') threw: ${err && err.message ? err.message : String(err)}`,
          {},
          err,
        );
      }
      if (ctx && ctx.canvas) return { canvas: unwrapSource(ctx.canvas), backend };
      if (element.width > 0 && element.height > 0) return { canvas: element, backend };
      throw createCanvasHostError(
        Error,
        CODES.BACKING_UNAVAILABLE,
        'createCanvasTexturePresenter.upload: element has no 2D context / backing canvas',
        {},
      );
    }

    if (isObjectLike(element) && typeof element.getContext === 'function') {
      return { canvas: element, backend };
    }

    throw createCanvasHostError(
      Error,
      CODES.BACKING_UNAVAILABLE,
      'createCanvasTexturePresenter.upload: unable to resolve a 2D canvas backing; supply backend ({ getHostCanvas }) or a native/host canvas',
      { elementTag: element && element.tagName ? String(element.tagName) : typeof element },
    );
  }

  function syncBackendSize(element, backend) {
    if (backend && typeof backend.syncElement === 'function' && element) {
      backend.syncElement(element);
    }
  }

  function resolveDirtyVersion(resolved, element, canvas) {
    if (resolved.explicitVersion !== undefined) {
      return { mode: 'explicit', token: resolved.explicitVersion };
    }
    if (resolved.dirtyFlag !== undefined) {
      return { mode: 'dirty-flag', token: resolved.dirtyFlag === true };
    }
    if (resolved.backend && typeof resolved.backend.getDirtyVersion === 'function' && element) {
      const v = resolved.backend.getDirtyVersion(element);
      if (typeof v === 'number') return { mode: 'version', token: v };
    }
    if (canvas) {
      if (typeof canvas.__drawVersion === 'function') {
        try {
          return { mode: 'version', token: canvas.__drawVersion() };
        } catch {
          // fall through
        }
      }
      if (typeof canvas.drawVersion === 'number' && Number.isFinite(canvas.drawVersion)) {
        return { mode: 'version', token: canvas.drawVersion };
      }
    }
    return { mode: 'always', token: null };
  }

  function createEntry(key) {
    const entry = {
      id: nextEntryId,
      key,
      element: null,
      canvas: null,
      texId: null,
      handle: null,
      manager: null,
      width: 0,
      height: 0,
      dirtyMode: null,
      lastToken: undefined,
      hasUploaded: false,
      forceNextUpload: false,
      ready: false,
      disposed: false,
      uploads: 0,
      skipped: 0,
      reallocations: 0,
      frameId: null,
      lastResult: null,
    };
    nextEntryId += 1;
    entries.set(key, entry);
    return entry;
  }

  function runUpload(target, optionsOrFrameId, multi) {
    assertNotDisposed('upload');
    uploadCalls += 1;
    const opts = typeof optionsOrFrameId === 'number' || typeof optionsOrFrameId === 'string'
      ? { frameId: optionsOrFrameId }
      : (isObjectLike(optionsOrFrameId) ? optionsOrFrameId : {});

    const resolved = resolveInput(target, opts);
    if (resolved.backend && !resolved.element) {
      resolved.element = (typeof resolved.backend.getPrimaryElement === 'function' && resolved.backend.getPrimaryElement())
        || (typeof resolved.backend.getCanvasElements === 'function' && resolved.backend.getCanvasElements()[0])
        || null;
      if (!resolved.element) {
        throw createCanvasHostError(
          Error,
          CODES.BACKING_UNAVAILABLE,
          'createCanvasTexturePresenter.upload: backend was passed without canvasEl and no 2D canvas context has been created yet',
          { hint: 'Call backend.getContext(canvasEl, "2d") or pass presenter.upload(canvasEl, { backend, frameId })' },
        );
      }
    }
    if (resolved.backend) {
      syncBackendSize(resolved.element, resolved.backend);
    }

    const { canvas } = resolveBacking(resolved);
    if (!canvas) {
      throw createCanvasHostError(Error, CODES.BACKING_UNAVAILABLE, 'createCanvasTexturePresenter.upload: resolved backing canvas is null');
    }

    let width = Number(canvas.width);
    let height = Number(canvas.height);
    if (!Number.isFinite(width) || !Number.isFinite(height)) {
      throw createCanvasHostError(Error, CODES.INVALID_SIZE, `createCanvasTexturePresenter.upload: canvas has non-numeric dimensions ${String(canvas.width)}x${String(canvas.height)}`);
    }
    width = Math.floor(width);
    height = Math.floor(height);

    if (width <= 0 || height <= 0) {
      const zeroEntry = findOrCreateEntry(resolved, canvas, opts);
      zeroEntry.element = resolved.element || zeroEntry.element;
      zeroEntry.canvas = canvas;
      if (zeroEntry.texId !== null || zeroEntry.handle) {
        destroyEntryGpu(zeroEntry);
      }
      zeroEntry.ready = false;
      zeroEntry.hasUploaded = false;
      zeroEntry.width = width;
      zeroEntry.height = height;
      const result = buildUploadResult(zeroEntry, false, 'zero-size', width, height, false, 0);
      zeroEntry.lastResult = result;
      return result;
    }

    const maxSize = resolveEffectiveMaxSize();
    if (width > maxSize || height > maxSize) {
      const err = createCanvasHostError(
        RangeError,
        CODES.SIZE_EXCEEDED,
        `createCanvasTexturePresenter.upload: canvas size ${width}x${height} exceeds maxSize ${maxSize}`,
        { width, height, maxSize },
      );
      recordError(err);
      throw err;
    }

    const entry = findOrCreateEntry(resolved, canvas, opts);
    entry.canvas = canvas;

    const dirtyInfo = resolveDirtyVersion(resolved, resolved.element, canvas);
    const sizeChanged = !entry.hasUploaded || entry.width !== width || entry.height !== height;
    const modeChanged = entry.dirtyMode !== null && entry.dirtyMode !== dirtyInfo.mode;
    let contentDirty = sizeChanged || !entry.hasUploaded || !entry.ready || entry.forceNextUpload;

    if (!contentDirty) {
      if (dirtyInfo.mode === 'always') {
        contentDirty = true;
      } else if (dirtyInfo.mode === 'dirty-flag') {
        contentDirty = dirtyInfo.token === true;
      } else {
        contentDirty = modeChanged || !Object.is(entry.lastToken, dirtyInfo.token);
      }
    }

    if (!contentDirty) {
      entry.skipped += 1;
      skippedUnchanged += 1;
      const result = buildUploadResult(entry, false, 'unchanged', width, height, false, 0);
      entry.lastResult = result;
      return result;
    }

    if (sizeChanged) {
      const hadPreviousGpu = entry.texId !== null || Boolean(entry.handle);
      try {
        allocateStorage(entry, width, height, canvas, hadPreviousGpu);
      } catch (err) {
        // Keep the previous good texture, dimensions and ready flag intact on resize failure.
        const wrapped = createCanvasHostError(
          Error,
          CODES.UPLOAD_FAILED,
          `createCanvasTexturePresenter.upload: texture allocation/upload failed for ${width}x${height}: ${err && err.message ? err.message : String(err)}`,
          { width, height, previousWidth: entry.width, previousHeight: entry.height },
          err,
        );
        recordError(wrapped);
        throw wrapped;
      }
      if (hadPreviousGpu) entry.reallocations += 1;
    } else {
      try {
        uploadSource(entry, canvas);
      } catch (err) {
        entry.ready = false;
        entry.forceNextUpload = true;
        const wrapped = createCanvasHostError(
          Error,
          CODES.UPLOAD_FAILED,
          `createCanvasTexturePresenter.upload: texSubImage2D failed for ${width}x${height}: ${err && err.message ? err.message : String(err)}`,
          { width, height },
          err,
        );
        recordError(wrapped);
        throw wrapped;
      }
    }

    entry.element = resolved.element || entry.element;
    entry.canvas = canvas;
    entry.dirtyMode = dirtyInfo.mode === 'dirty-flag' ? 'dirty-flag' : dirtyInfo.mode;
    entry.lastToken = dirtyInfo.mode === 'dirty-flag' ? false : dirtyInfo.token;
    entry.hasUploaded = true;
    entry.forceNextUpload = false;
    entry.ready = true;
    entry.uploads += 1;
    uploadedFrames += 1;
    if (opts.frameId !== undefined) entry.frameId = opts.frameId;

    const action = sizeChanged
      ? (entry.reallocations === 0 ? 'created' : 'resized')
      : 'uploaded';
    const result = buildUploadResult(entry, true, action, width, height, entry.reallocations > 0 && sizeChanged, width * height * formatSpec.bytesPerPixel);
    entry.lastResult = result;
    return result;
  }

  function resolveEffectiveMaxSize() {
    if (explicitMaxSize !== null) return Math.floor(explicitMaxSize);
    const fromGl = Number(queryParam(MAX_TEXTURE_SIZE, 0));
    return Number.isFinite(fromGl) && fromGl > 0 ? fromGl : 16384;
  }

  function findOrCreateEntry(resolved, canvas, opts) {
    if (opts.key !== undefined && opts.key !== null) {
      const key = `key:${typeof opts.key}:${String(opts.key)}`;
      let entry = entries.get(key);
      if (!entry) {
        entry = createEntry(key);
        entry.element = resolved.element || (looksLikeCanvasElement(resolved.element) ? resolved.element : null);
      }
      return entry;
    }

    if (resolved.element && isObjectLike(resolved.element)) {
      const existing = lookupEntryByElement(resolved.element);
      if (existing) {
        existing.canvas = canvas;
        return existing;
      }
      const key = `el:${nextPrimaryKey}`;
      nextPrimaryKey += 1;
      const entry = createEntry(key);
      entry.element = resolved.element;
      entry.canvas = canvas;
      if (!primaryEntry) primaryEntry = entry;
      return entry;
    }

    if (isObjectLike(canvas)) {
      const existing = lookupEntryByCanvas(canvas);
      if (existing) return existing;
      const key = `canvas:${nextPrimaryKey}`;
      nextPrimaryKey += 1;
      const entry = createEntry(key);
      entry.element = looksLikeCanvasElement(canvas) ? canvas : null;
      entry.canvas = canvas;
      if (!primaryEntry) primaryEntry = entry;
      return entry;
    }

    if (!primaryEntry) {
      primaryEntry = createEntry('primary');
      return primaryEntry;
    }
    return primaryEntry;
  }

  function getManagerHandle(manager, texId) {
    if (!manager || texId === null || texId === undefined) return null;
    if (typeof manager.has === 'function') {
      try {
        if (!manager.has(texId)) return null;
      } catch {
        return null;
      }
    }
    try {
      if (typeof manager.getTextureHandle === 'function') return manager.getTextureHandle(texId);
      if (typeof manager.getHandle === 'function') return manager.getHandle(texId);
    } catch {
      return null;
    }
    return null;
  }

  function buildUploadResult(entry, uploaded, reason, width, height, resized, uploadedBytes) {
    const handle = getHandleForEntry(entry, true);
    return {
      ok: true,
      uploaded,
      skipped: !uploaded,
      reason,
      resized: Boolean(resized),
      texId: handle ? entry.texId : null,
      handle,
      texture: handle,
      width,
      height,
      frameId: entry.frameId,
      dirtyVersion: entry.dirtyMode === 'version' ? entry.lastToken : null,
      bytesUploaded: uploadedBytes,
      entryId: entry.id,
    };
  }

  function resolvePrimaryEntry() {
    if (primaryEntry && entries.has(primaryEntry.key) && !primaryEntry.disposed) {
      return primaryEntry;
    }
    for (const entry of entries.values()) {
      if (!entry.disposed && entry.ready) return entry;
    }
    return null;
  }

  function getHandleForEntry(entry, requireReady = true) {
    if (!entry || entry.disposed) return null;
    if (requireReady && !entry.ready) return null;
    if (entry.texId === null || entry.texId === undefined) return null;
    if (entry.manager) {
      const handle = getManagerHandle(entry.manager, entry.texId);
      if (!handle) {
        entry.texId = null;
        entry.handle = null;
        entry.ready = false;
        entry.hasUploaded = false;
        return null;
      }
      return handle;
    }
    if (!entry.handle || entry.handle.deleted === true) return null;
    return entry.handle;
  }

  function getLiveTexIdForEntry(entry, requireReady = true) {
    const handle = getHandleForEntry(entry, requireReady);
    return handle ? entry.texId : null;
  }

  function resolveEntryFromArg(keyOrEntry) {
    if (isObjectLike(keyOrEntry)) {
      if (entries.get(keyOrEntry.key) === keyOrEntry) return keyOrEntry;
      if (keyOrEntry.key !== undefined && keyOrEntry.key !== null) {
        const strKey = `key:${typeof keyOrEntry.key}:${String(keyOrEntry.key)}`;
        if (entries.has(strKey)) return entries.get(strKey);
      }
      if (keyOrEntry.id !== undefined && keyOrEntry.id !== null) {
        for (const entry of entries.values()) {
          if (entry.id === keyOrEntry.id) return entry;
        }
      }
      return null;
    }
    const strKey = `key:${typeof keyOrEntry}:${String(keyOrEntry)}`;
    if (entries.has(strKey)) return entries.get(strKey);
    return null;
  }

  function getTextureId(keyOrEntry) {
    if (disposed) return null;
    if (keyOrEntry !== undefined && keyOrEntry !== null) {
      const resolved = resolveEntryFromArg(keyOrEntry);
      if (resolved) return getLiveTexIdForEntry(resolved);
      for (const entry of entries.values()) {
        if (entry.texId === keyOrEntry || entry.handle === keyOrEntry) return getLiveTexIdForEntry(entry);
      }
    }
    const entry = resolvePrimaryEntry();
    return entry ? getLiveTexIdForEntry(entry) : null;
  }

  function getTextureHandle(keyOrEntry) {
    if (disposed) return null;
    if (keyOrEntry !== undefined && keyOrEntry !== null) {
      const resolved = resolveEntryFromArg(keyOrEntry);
      if (resolved) return getHandleForEntry(resolved, true);
    }
    const entry = resolvePrimaryEntry();
    return entry ? getHandleForEntry(entry, true) : null;
  }

  function getTextureInfo() {
    const entry = disposed ? null : resolvePrimaryEntry();
    if (!entry) {
      return {
        texId: null,
        handle: null,
        texture: null,
        width: 0,
        height: 0,
        format: formatName,
        flipY,
        premultiplyAlpha,
        origin: flipY ? 'bottom-left' : 'top-left',
        ready: false,
        uploaded: false,
        disposed,
        orientation: PRESENTER_ORIENTATION.origin,
      };
    }
    const handle = getHandleForEntry(entry, true);
    return {
      texId: handle ? entry.texId : null,
      handle,
      texture: handle,
      width: entry.width,
      height: entry.height,
      format: formatName,
      flipY,
      premultiplyAlpha,
      origin: flipY ? 'bottom-left' : 'top-left',
      ready: Boolean(entry.ready && handle),
      uploaded: entry.hasUploaded,
      frameId: entry.frameId,
      uploads: entry.uploads,
      reallocations: entry.reallocations,
      disposed: entry.disposed,
      orientation: PRESENTER_ORIENTATION.origin,
    };
  }

  function drawReady() {
    if (disposed) return false;
    return getTextureInfo().ready;
  }

  function getUvTransform() {
    // With flipY:false texture memory is top-left y-down; passes where v=1 is screen top
    // sample uvRect [0,1,1,0] (v0=1 at top, v1=0 at bottom).
    return flipY
      ? { uvRect: [0, 0, 1, 1], uv: [0, 0, 1, 1], flipYInShader: false, flags: 16 }
      : { uvRect: [0, 1, 1, 0], uv: [0, 1, 1, 0], flipYInShader: true, flags: 0 };
  }

  function buildQuadInstance(targetOrOptions = {}, rectArg, extraOptions) {
    assertNotDisposed('buildQuadInstance');
    let rect = rectArg;
    let opts = isObjectLike(extraOptions) ? extraOptions : {};
    if ((Array.isArray(targetOrOptions) && targetOrOptions.length === 4)
      || (ArrayBuffer.isView(targetOrOptions) && targetOrOptions.length === 4)) {
      rect = Array.from(targetOrOptions);
    }

    const fieldSource = isObjectLike(targetOrOptions) && (targetOrOptions.aPosSize || isObjectLike(targetOrOptions.instance))
      ? targetOrOptions
      : null;

    if (fieldSource) {
      const mergedOpts = { ...targetOrOptions };
      if (isObjectLike(targetOrOptions.instance)) {
        for (const [k, v] of Object.entries(targetOrOptions.instance)) {
          if (mergedOpts[k] === undefined) mergedOpts[k] = v;
        }
      }
      const fields = defaultQuadFields(mergedOpts, mergedOpts.aPosSize || (isObjectLike(targetOrOptions.instance) ? targetOrOptions.instance.aPosSize : null) || rect);
      applyQuadFieldOverrides(fields, targetOrOptions);
      if (isObjectLike(targetOrOptions.instance)) applyQuadFieldOverrides(fields, targetOrOptions.instance);
      const out = new Float32Array(INSTANCE_STRIDE_FLOATS);
      return writeInstanceInto(out, fields);
    }

    if (isObjectLike(targetOrOptions) && (targetOrOptions.rect || targetOrOptions.x !== undefined || targetOrOptions.width !== undefined) && !Array.isArray(targetOrOptions)) {
      opts = targetOrOptions;
      rect = opts.rect || (opts.x !== undefined ? [opts.x, opts.y || 0, opts.width, opts.height] : null);
    } else if (Array.isArray(rectArg)) {
      rect = rectArg;
    } else if (isObjectLike(rectArg) && rectArg.x !== undefined) {
      rect = [rectArg.x, rectArg.y, rectArg.width, rectArg.height];
    }

    const fields = defaultQuadFields(opts, rect);
    applyQuadFieldOverrides(fields, opts);
    const out = isObjectLike(targetOrOptions) && ArrayBuffer.isView(targetOrOptions) && targetOrOptions.length >= INSTANCE_STRIDE_FLOATS
      ? targetOrOptions
      : new Float32Array(INSTANCE_STRIDE_FLOATS);
    return writeInstanceInto(out, fields);
  }

  function defaultQuadFields(opts, rectInput) {
    let rect = rectInput;
    if (!rect || rect.length < 4) {
      const vp = queryParam(gl.VIEWPORT !== undefined ? gl.VIEWPORT : 0x0ba2, null);
      const glWidth = Array.isArray(vp) || ArrayBuffer.isView(vp) ? Number(vp[2]) : Number(gl.drawingBufferWidth);
      const glHeight = Array.isArray(vp) || ArrayBuffer.isView(vp) ? Number(vp[3]) : Number(gl.drawingBufferHeight);
      rect = opts.x !== undefined && opts.width !== undefined
        ? [opts.x, opts.y || 0, opts.width, opts.height]
        : [0, 0, Number.isFinite(glWidth) && glWidth > 0 ? glWidth : 0, Number.isFinite(glHeight) && glHeight > 0 ? glHeight : 0];
    }

    const entry = resolvePrimaryEntry();
    const flags = opts.flags !== undefined ? opts.flags : (flipY ? 16 : 0);
    const uvRect = Array.isArray(opts.uvRect) || ArrayBuffer.isView(opts.uvRect) ? opts.uvRect : [0, 0, 1, 1];
    const color = Array.isArray(opts.color) || ArrayBuffer.isView(opts.color) ? opts.color : [1, 1, 1, opts.opacity !== undefined ? opts.opacity : 1];
    const clipRect = Array.isArray(opts.clipRect) || ArrayBuffer.isView(opts.clipRect) ? opts.clipRect : [-1, -1, -1, -1];
    const radius = Array.isArray(opts.radius) || ArrayBuffer.isView(opts.radius) ? opts.radius : [0, 0, 0, 0];
    const texId = opts.texId !== undefined ? opts.texId : (entry ? getLiveTexIdForEntry(entry, false) : null);

    return {
      aPosSize: [rect[0] || 0, rect[1] || 0, rect[2] || 0, rect[3] || 0],
      aMatLoc1: [1, 0, 0, 1],
      aMatLoc2: [0, 0, 0, 0],
      aRadius: [radius[0] || 0, radius[1] || 0, radius[2] || 0, radius[3] || 0],
      aColor: [color[0], color[1], color[2], color[3]],
      aParams: [
        opts.kind !== undefined ? opts.kind : RENDER_KIND.TEXTURE_QUAD,
        opts.texturePage !== undefined ? opts.texturePage : (typeof texId === 'number' && opts.useTexIdAsPage === true ? texId : 0),
        opts.auxHandle !== undefined ? opts.auxHandle : -1,
        flags,
      ],
      aExtra: [0, 0, 0, 0],
      aBorderColor: [0, 0, 0, 0],
      aClipRect: [clipRect[0], clipRect[1], clipRect[2], clipRect[3]],
      aUVRect: [uvRect[0], uvRect[1], uvRect[2], uvRect[3]],
    };
  }

  function applyQuadFieldOverrides(fields, source) {
    if (!isObjectLike(source)) return;
    for (const name of ['aPosSize', 'aMatLoc1', 'aMatLoc2', 'aRadius', 'aColor', 'aParams', 'aExtra', 'aBorderColor', 'aClipRect', 'aUVRect']) {
      const v = source[name];
      if (Array.isArray(v) || ArrayBuffer.isView(v)) {
        const merged = fields[name].slice();
        for (let i = 0; i < 4; i++) {
          if (v[i] !== undefined) merged[i] = v[i];
        }
        fields[name] = merged;
      }
    }
  }

  function writeInstanceInto(out, fields) {
    const target = out instanceof Float32Array
      ? out
      : (ArrayBuffer.isView(out) && out.length >= INSTANCE_STRIDE_FLOATS ? out : new Float32Array(INSTANCE_STRIDE_FLOATS));
    return writeInstance(target, 0, fields);
  }

  function draw(optionsOrTarget = {}) {
    assertNotDisposed('draw');
    const opts = isObjectLike(optionsOrTarget) ? optionsOrTarget : {};
    const info = getTextureInfo();
    const handle = opts.handle || (info.ready ? info.handle : null);
    if (!handle) {
      const err = createCanvasHostError(
        Error,
        CODES.TEXTURE_NOT_READY,
        'createCanvasTexturePresenter.draw: texture is not ready; call upload() with a non-empty backing first',
        { ready: false },
      );
      recordError(err);
      throw err;
    }

    try {
      if (typeof opts.drawFn === 'function') {
        return opts.drawFn(handle, info, opts);
      }
      if (opts.renderer && typeof opts.renderer.drawTextureQuad === 'function') {
        return opts.renderer.drawTextureQuad(handle, opts.rect || null, opts);
      }
      if (opts.renderer && typeof opts.renderer.compositeLayer === 'function') {
        return opts.renderer.compositeLayer({
          ...opts,
          texture: handle,
          handle,
          source: handle,
          texId: info.texId,
          width: info.width,
          height: info.height,
          rect: opts.rect || null,
          opacity: opts.opacity !== undefined ? opts.opacity : 1,
          uvRect: opts.uvRect || (flipY ? [0, 0, 1, 1] : [0, 1, 1, 0]),
        });
      }
    } catch (err) {
      if (err && err.name === 'AirCanvasHostError' && typeof err.code === 'string') {
        recordError(err);
        throw err;
      }
      const target = typeof opts.drawFn === 'function'
        ? 'drawFn'
        : (opts.renderer && typeof opts.renderer.drawTextureQuad === 'function' ? 'drawTextureQuad' : 'compositeLayer');
      const wrapped = createCanvasHostError(
        Error,
        CODES.DRAW_FAILED,
        `createCanvasTexturePresenter.draw: ${target} failed: ${err && err.message ? err.message : String(err)}`,
        { target },
        err,
      );
      recordError(wrapped);
      throw wrapped;
    }

    throw createCanvasHostError(
      Error,
      CODES.DRAW_TARGET_UNSUPPORTED,
      'createCanvasTexturePresenter.draw: no draw target available; pass { drawFn }, { renderer } (drawTextureQuad/compositeLayer), or use buildQuadInstance() with your renderer',
      {},
    );
  }

  function getStats() {
    let readyCount = 0;
    for (const entry of entries.values()) {
      if (!entry.disposed && entry.ready) readyCount += 1;
    }
    return {
      textures: entries.size,
      readyTextures: readyCount,
      uploadCalls,
      uploadedFrames,
      skippedUnchanged,
      storageAllocations,
      resizeReallocations,
      bytesUploaded,
      format: formatName,
      flipY,
      premultiplyAlpha,
      maxSize: resolveEffectiveMaxSize(),
      lastError: lastError ? { code: lastError.code || null, message: lastError.message } : null,
      errorCount: errors.length,
      disposed,
    };
  }

  function markDirty(target) {
    assertNotDisposed('markDirty');
    if (isObjectLike(target) && entries.get(target.key) === target) {
      target.forceNextUpload = true;
      return true;
    }
    let matched = false;
    for (const entry of entries.values()) {
      if (entry.element === target || entry.canvas === target) {
        entry.forceNextUpload = true;
        matched = true;
      }
    }
    if (matched) return true;
    if (target === undefined && primaryEntry) {
      primaryEntry.forceNextUpload = true;
      return true;
    }
    return false;
  }

  function disposeEntry(entry) {
    if (!entry || entry.disposed) return false;
    entry.disposed = true;
    destroyEntryGpu(entry);
    entries.delete(entry.key);
    if (primaryEntry === entry) primaryEntry = null;
    return true;
  }

  function dispose(target) {
    if (disposed) return false;
    if (target !== undefined && target !== null) {
      for (const entry of Array.from(entries.values())) {
        if (entry.element === target || entry.canvas === target || (isObjectLike(target) && entries.get(target.key) === entry)) {
          return disposeEntry(entry);
        }
      }
      const strKey = `key:${typeof target}:${String(target)}`;
      if (entries.has(strKey)) return disposeEntry(entries.get(strKey));
      return false;
    }

    for (const entry of Array.from(entries.values())) {
      disposeEntry(entry);
    }
    entries.clear();
    primaryEntry = null;
    disposed = true;
    return true;
  }

  return {
    upload(target, optionsOrFrameId) {
      if (Array.isArray(target)) {
        assertNotDisposed('upload');
        const sharedOpts = isObjectLike(optionsOrFrameId) ? optionsOrFrameId : {};
        const results = [];
        for (const item of target) {
          results.push(runUpload(item, sharedOpts, true));
        }
        return results;
      }
      return runUpload(target, optionsOrFrameId, false);
    },
    uploadAll(targets, opts = {}) {
      assertNotDisposed('uploadAll');
      const list = Array.isArray(targets)
        ? targets
        : (targets && typeof targets.getCanvasElements === 'function' ? targets.getCanvasElements() : []);
      const out = [];
      for (const item of list) {
        out.push(runUpload(item, { backend: targets && typeof targets.getContext === 'function' ? targets : opts.backend, ...opts }, true));
      }
      return out;
    },
    getTextureId,
    getTextureHandle,
    getTextureInfo,
    drawReady,
    getUvTransform,
    getOrientation: () => PRESENTER_ORIENTATION,
    buildQuadInstance,
    getQuadInstance: buildQuadInstance,
    draw,
    markDirty,
    getStats,
    getErrors: () => errors.slice(),
    dispose,
  };
}
