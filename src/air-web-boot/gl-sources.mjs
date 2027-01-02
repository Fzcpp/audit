/**
 * WebGL2 shared-context source unwrapping for air-web-boot (M558, hardened M1180).
 *
 * In the unified shared-context pipeline the game receives the native shared WebGL2 context directly. A game
 * that creates canvases through the virtual document (`document.createElement('canvas')`)
 * and uploads them with `texImage2D` / `texSubImage2D` passes a virtual element (`VElement`)
 * as the WebIDL `TexImageSource`; the native context rejects it with "Overload resolution
 * failed" because the virtual element is not a native canvas/image type. The canvas backend
 * already owns the real host backing canvas for every virtual canvas that obtained a context
 * (`backend.getHostCanvas(element)`); this module installs thin wrappers over the native
 * context's texture-source upload methods that swap a virtual source for its host backing
 * canvas and forward every other source (real canvases, OffscreenCanvas, ImageBitmap,
 * typed arrays) unchanged.
 *
 * Overload dispatch (M1180, boxhead f5y): several upload overloads share one argument
 * index for two different payloads — a `TexImageSource` or raw pixels
 * (`ArrayBufferView`). `glSourceArgIndex` only reports the candidate index; the wrapper
 * then decides at runtime: an `ArrayBuffer.isView(raw)` value (or null / non-object) is
 * pixels, never a source, and is forwarded without consulting the backend at all. Only a
 * plain object at the source index is offered to the backend resolvers. The 10-argument
 * `texSubImage2D` form carries pixels plus `srcOffset` and has no source argument (-1).
 *
 * Source resolution order per registered backend: `getHostCanvas(source)`; when that
 * misses and the source is a genuine virtual canvas, `getOrCreateHostCanvas(source)`
 * mints/returns its host backing (records that exist but were never minted report null
 * from `getHostCanvas`); finally, a wrapper object carrying the virtual canvas under
 * `.image` / `.data` / `.canvas` / `.source` / `.__raw` unwraps through that inner
 * element. A replacement is substituted only when it is non-null and !== the raw value.
 * Per ADR-037 there is no fault tolerance: backend failures, hostile property getters,
 * and wrapper installation failures throw typed errors carrying `code` and `cause`
 * instead of forwarding an unverified source or continuing with a partial wrapper.
 * Minting via `getOrCreateHostCanvas` is gated on a canvas-like shape so typed arrays,
 * ImageBitmaps and other non-canvas payloads can never be turned into a blank host canvas.
 *
 * Callers that vend non-shared (isolated/detached) WebGL2 contexts must install this
 * unwrap on those contexts too — `installGlSourceUnwrap` is idempotent per context, so
 * installing on every acquired context is safe.
 *
 * Pure JS, browser-safe: zero Node imports, no host globals. The context and backend are
 * injected by the boot layer.
 */

export const GL_SOURCE_UPLOAD_METHODS = Object.freeze([
  'texImage2D',
  'texSubImage2D',
  'texImage3D',
  'texSubImage3D',
]);

const STRIDE_SENTINEL = -1;

const CANVAS_TAGS = new Set(['canvas', '#canvas']);

// Wrapper fields probed (one level) when the source object itself does not resolve.
// `image` / `data` cover THREE-style texture wrappers (`texture.image`,
// `source.data`); `canvas` / `source` / `__raw` mirror the canvas backend's own
// alias vocabulary.
const WRAPPER_FIELDS = ['image', 'data', 'canvas', 'source', '__raw'];

/**
 * Return the argument index carrying the candidate `TexImageSource` (or pixel payload)
 * for a texture upload method call, or -1 when the overload carries no source position.
 * Argument counts follow the WebGL2 IDL overloads:
 *   texImage2D(target, level, internalformat, format, type, source)            -> 5
 *   texImage2D(target, level, internalformat, w, h, border, format, type, src) -> 8
 *   texSubImage2D(target, level, x, y, format, type, source)                   -> 6
 *   texSubImage2D(target, level, x, y, w, h, format, type, pixels|source)      -> 8 (ambiguous: runtime type decides)
 *   texSubImage2D(target, level, x, y, w, h, format, type, pixels, srcOffset)  -> -1 (pixel-buffer form, no source)
 *   texImage3D(target, level, internalformat, w, h, d, border, fmt, type, src[, srcOffset]) -> 9 (ambiguous when srcOffset present)
 *   texSubImage3D(target, level, x, y, z, w, h, d, format, type, src[, srcOffset])         -> 10 (ambiguous when srcOffset present)
 * For the ambiguous positions the wrapper forwards `ArrayBufferView` payloads untouched
 * and only offers plain objects to the backend resolvers.
 */
export function glSourceArgIndex(method, argCount) {
  if (typeof method !== 'string' || !Number.isInteger(argCount) || argCount < 0) return STRIDE_SENTINEL;
  switch (method) {
    case 'texImage2D':
      if (argCount === 6) return 5;
      if (argCount >= 9) return 8;
      return STRIDE_SENTINEL;
    case 'texSubImage2D':
      if (argCount === 7) return 6;
      if (argCount === 9) return 8;
      return STRIDE_SENTINEL;
    case 'texImage3D':
      if (argCount === 10 || argCount === 11) return 9;
      return STRIDE_SENTINEL;
    case 'texSubImage3D':
      if (argCount === 11 || argCount === 12) return 10;
      return STRIDE_SENTINEL;
    default:
      return STRIDE_SENTINEL;
  }
}

function isPixelPayload(value) {
  return ArrayBuffer.isView(value);
}

function isSourceCandidate(value) {
  return value !== null && typeof value === 'object' && !isPixelPayload(value);
}

class GlSourceUnwrapError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'GlSourceUnwrapError';
    this.code = code;
  }
}

function canvasTagOf(value) {
  const fields = ['tagName', 'localName', 'nodeName'];
  for (let i = 0; i < fields.length; i += 1) {
    const tag = value[fields[i]];
    if (typeof tag === 'string' && CANVAS_TAGS.has(tag.toLowerCase())) return true;
  }
  return false;
}

/**
 * Virtual-canvas shape test gating `getOrCreateHostCanvas` minting. Mirrors the canvas
 * backend's own draw-source gate (`looksLikeCanvasElement(source) || isVirtualElementLike(source)`):
 * a canvas tag, or a virtual element (attrs map / ownerDocument + getAttribute /
 * attribute accessors) that also exposes `getContext`. Typed arrays and other pixel
 * payloads never reach here (the wrapper filters them first); non-canvas virtual
 * elements such as `<img>` without `getContext` are not minted. Property access errors
 * fail closed with a typed error instead of disabling minting silently.
 */
function looksLikeVirtualCanvasForMint(value) {
  if (!isSourceCandidate(value)) return false;
  try {
    if (canvasTagOf(value)) return true;
    if (typeof value.getContext !== 'function') return false;
    if (value._attrs && typeof value._attrs.get === 'function') return true;
    if (value.attributes && typeof value.attributes.get === 'function') return true;
    if (value.ownerDocument && typeof value.getAttribute === 'function') return true;
    return typeof value.getAttribute === 'function' && typeof value.setAttribute === 'function';
  } catch (err) {
    throw new GlSourceUnwrapError('ERR_GL_SOURCE_SOURCE_ACCESS', 'Failed to inspect upload source properties', { cause: err });
  }
}

function callBackendMethod(backend, method, arg) {
  try {
    return backend[method](arg);
  } catch (err) {
    throw new GlSourceUnwrapError('ERR_GL_SOURCE_BACKEND_FAILED', `Backend ${method} failed`, { cause: err });
  }
}

/**
 * Resolve one source candidate against one backend. Returns the original source
 * unchanged when the backend maps nothing to it; backend errors throw typed errors.
 */
function resolveAgainstBackend(source, backend) {
  if (!backend || typeof backend !== 'object') return source;
  if (typeof backend.getHostCanvas === 'function') {
    const host = callBackendMethod(backend, 'getHostCanvas', source);
    if (host && host !== source) return host;
  }
  if (typeof backend.getOrCreateHostCanvas === 'function' && looksLikeVirtualCanvasForMint(source)) {
    const minted = callBackendMethod(backend, 'getOrCreateHostCanvas', source);
    if (minted && minted !== source) return minted;
  }
  return source;
}

function resolveViaWrapperField(source, backend) {
  if (!backend || typeof backend !== 'object' || typeof backend.getHostCanvas !== 'function') return source;
  for (let i = 0; i < WRAPPER_FIELDS.length; i += 1) {
    let inner;
    try {
      inner = source[WRAPPER_FIELDS[i]];
    } catch (err) {
      throw new GlSourceUnwrapError('ERR_GL_SOURCE_SOURCE_ACCESS', 'Failed to read wrapper source field', { cause: err });
    }
    if (!isSourceCandidate(inner) || inner === source) continue;
    const host = callBackendMethod(backend, 'getHostCanvas', inner);
    if (host && host !== source) return host;
  }
  return source;
}

/**
 * Resolve a texture upload source against the canvas backend host-canvas map. Returns the
 * host backing canvas when the source is a virtual canvas with one (or otherwise mapped by
 * the backend, including canvas-gated minting and wrapper-field unwrapping); every other
 * value — pixels, views, null, primitives — is returned unchanged without consulting the
 * backend. Backend and getter failures throw typed errors (ADR-037).
 */
export function resolveGlUploadSource(source, backend) {
  if (!isSourceCandidate(source)) return source;
  if (!backend || (typeof backend.getHostCanvas !== 'function' && typeof backend.getOrCreateHostCanvas !== 'function')) {
    return source;
  }
  const direct = resolveAgainstBackend(source, backend);
  if (direct !== source) return direct;
  return resolveViaWrapperField(source, backend);
}

/**
 * Install (idempotently) texture-source unwrapping wrappers on a WebGL2 context. Multiple
 * backends may register on the same context; each wrapper consults the backends in
 * registration order. Returns a stable result record `{ installed, methods, stats }` where
 * `stats` is live (`wrappedCalls`, `unwrappedSources`, `backendErrors`). Invalid contexts
 * or backends and any installation failure throw a typed error with `code` (ADR-037).
 */
export function installGlSourceUnwrap(gl, backend) {
  if (!gl || (typeof gl !== 'object' && typeof gl !== 'function')) {
    throw new GlSourceUnwrapError('ERR_GL_SOURCE_INVALID_CONTEXT', 'WebGL2 context must be an object');
  }
  let hasGetHostCanvas = false;
  try {
    hasGetHostCanvas = Boolean(backend) && typeof backend.getHostCanvas === 'function';
  } catch (err) {
    throw new GlSourceUnwrapError('ERR_GL_SOURCE_INSTALL_FAILED', 'Failed to inspect canvas backend', { cause: err });
  }
  if (!hasGetHostCanvas) {
    throw new GlSourceUnwrapError('ERR_GL_SOURCE_INVALID_BACKEND', 'Canvas backend must expose getHostCanvas');
  }
  let existing;
  try {
    existing = gl.__airGlSourceUnwrapState;
  } catch (err) {
    throw new GlSourceUnwrapError('ERR_GL_SOURCE_INSTALL_FAILED', 'Failed to read unwrap state on context', { cause: err });
  }
  if (existing && typeof existing === 'object' && Array.isArray(existing.backends)) {
    if (!existing.backends.includes(backend)) existing.backends.push(backend);
    return existing.result;
  }

  const state = {
    backends: [backend],
    stats: { wrappedCalls: 0, unwrappedSources: 0, backendErrors: 0 },
    result: null,
  };
  const result = {
    installed: false,
    methods: [],
    stats: state.stats,
  };
  state.result = result;

  function resolveHost(source) {
    for (let i = 0; i < state.backends.length; i += 1) {
      const resolved = resolveAgainstBackend(source, state.backends[i]);
      if (resolved !== source) return resolved;
    }
    for (let i = 0; i < state.backends.length; i += 1) {
      const resolved = resolveViaWrapperField(source, state.backends[i]);
      if (resolved !== source) return resolved;
    }
    return source;
  }

  for (const method of GL_SOURCE_UPLOAD_METHODS) {
    let original;
    try {
      original = gl[method];
    } catch (err) {
      throw new GlSourceUnwrapError('ERR_GL_SOURCE_INSTALL_FAILED', `Failed to read ${method} on context`, { cause: err });
    }
    if (typeof original !== 'function') continue;
    if (original.__airGlSourceUnwrap === true) {
      result.methods.push(method);
      continue;
    }
    const wrapped = function airGlUnwrapTextureSource(...args) {
      state.stats.wrappedCalls += 1;
      const index = glSourceArgIndex(method, args.length);
      if (index >= 0 && index < args.length) {
        const raw = args[index];
        // Pixel payloads (typed arrays / DataView), null and primitives are never
        // sources: forward them untouched without consulting any backend.
        if (isSourceCandidate(raw)) {
          const resolved = resolveHost(raw);
          if (resolved !== raw) {
            args[index] = resolved;
            state.stats.unwrappedSources += 1;
          }
        }
      }
      return original.apply(this, args);
    };
    try {
      Object.defineProperty(wrapped, '__airGlSourceUnwrap', { value: true, configurable: true, enumerable: false });
      gl[method] = wrapped;
    } catch (err) {
      throw new GlSourceUnwrapError('ERR_GL_SOURCE_INSTALL_FAILED', `Failed to wrap ${method} on context`, { cause: err });
    }
    result.methods.push(method);
  }
  result.installed = result.methods.length > 0;
  try {
    Object.defineProperty(gl, '__airGlSourceUnwrapState', { value: state, configurable: true, enumerable: false });
  } catch (err) {
    throw new GlSourceUnwrapError('ERR_GL_SOURCE_INSTALL_FAILED', 'Failed to record unwrap state on context', { cause: err });
  }
  return result;
}
