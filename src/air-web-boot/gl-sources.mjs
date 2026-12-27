/**
 * WebGL2 shared-context source unwrapping for air-web-boot (M558).
 *
 * In `webgl2-3d` mode the game receives the native shared WebGL2 context directly. A game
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

/**
 * Return the argument index carrying the WebIDL `TexImageSource` for a texture upload
 * method call, or -1 when the overload carries raw pixel data instead (typed array /
 * buffer view / offset forms). Argument counts follow the WebGL2 IDL overloads:
 *   texImage2D(target, level, internalformat, format, type, source)            -> 5
 *   texImage2D(target, level, internalformat, w, h, border, format, type, src) -> 8
 *   texSubImage2D(target, level, x, y, format, type, source)                   -> 6
 *   texSubImage2D(target, level, x, y, w, h, format, type, source)             -> 8
 *   texImage3D(target, level, internalformat, w, h, d, border, fmt, type, src[, srcOffset]) -> 9
 *   texSubImage3D(target, level, x, y, z, w, h, d, format, type, src[, srcOffset])         -> 10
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
      if (argCount >= 9) return 8;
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

/**
 * Resolve a texture upload source against the canvas backend host-canvas map. Returns the
 * host backing canvas when the source is a virtual canvas with one (or otherwise mapped by
 * the backend); every other value is returned unchanged.
 */
export function resolveGlUploadSource(source, backend) {
  if (!source || typeof source !== 'object') return source;
  if (!backend || typeof backend.getHostCanvas !== 'function') return source;
  let host = null;
  try {
    host = backend.getHostCanvas(source);
  } catch {
    host = null;
  }
  if (host && host !== source) return host;
  return source;
}

/**
 * Install (idempotently) texture-source unwrapping wrappers on a shared WebGL2 context.
 * Multiple backends may register on the same context; each wrapper consults the backends in
 * registration order. Returns a stable result record `{ installed, methods, stats }` where
 * `stats` is live (`wrappedCalls`, `unwrappedSources`, `backendErrors`).
 */
export function installGlSourceUnwrap(gl, backend) {
  if (!gl || (typeof gl !== 'object' && typeof gl !== 'function')) {
    return { installed: false, methods: [], stats: { wrappedCalls: 0, unwrappedSources: 0, backendErrors: 0 } };
  }
  if (!backend || typeof backend.getHostCanvas !== 'function') {
    return { installed: false, methods: [], stats: { wrappedCalls: 0, unwrappedSources: 0, backendErrors: 0 } };
  }
  const existing = gl.__airGlSourceUnwrapState;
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
    if (!source || typeof source !== 'object') return source;
    for (let i = 0; i < state.backends.length; i += 1) {
      const candidate = state.backends[i];
      if (!candidate || typeof candidate.getHostCanvas !== 'function') continue;
      let host = null;
      try {
        host = candidate.getHostCanvas(source);
      } catch {
        state.stats.backendErrors += 1;
        host = null;
      }
      if (host && host !== source) return host;
    }
    return source;
  }

  for (const method of GL_SOURCE_UPLOAD_METHODS) {
    let original = null;
    try {
      original = gl[method];
    } catch {
      original = null;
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
        const resolved = resolveHost(raw);
        if (resolved !== raw) {
          args[index] = resolved;
          state.stats.unwrappedSources += 1;
        }
      }
      return original.apply(this, args);
    };
    try {
      Object.defineProperty(wrapped, '__airGlSourceUnwrap', { value: true, configurable: true, enumerable: false });
      gl[method] = wrapped;
      result.methods.push(method);
    } catch {
      state.stats.backendErrors += 1;
    }
  }
  result.installed = result.methods.length > 0;
  try {
    Object.defineProperty(gl, '__airGlSourceUnwrapState', { value: state, configurable: true, enumerable: false });
  } catch {
    try { gl.__airGlSourceUnwrapState = state; } catch { /* non-extensible context object */ }
  }
  return result;
}
