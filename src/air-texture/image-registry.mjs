// Image resource registry with decode dedup, promise caching and texture lifetime.
// Pure JS, host-agnostic: all decode and GL work goes through injected dependencies.
//
// Metrics (M692, additive): getStats() reports live entry counts by state plus
// cumulative load attempts, settled load errors with a per-code breakdown, and
// releases. A failed load caches its rejected promise until the resource is
// re-registered or released (see load()); getStats() makes that retention and
// unbounded registry growth observable without changing lifecycle semantics.
// M705: a settled load failure always records a truthy Error on the entry (a
// falsy thrown value is wrapped in a typed ImageRegistryError), so states.error
// and the errorCodes breakdown stay reconciled and getError() never returns a
// falsy error for an error state.
// ADR-037: ZERO fault tolerance and ZERO defensive fallback. Hostile getters,
// GL state capture/restore failures, release failures and missing resources
// never degrade silently: they surface typed ImageRegistryError with code and
// cause through rejection or synchronous throw. A settled load failure is
// sticky (both load() and acquire() reject with the recorded error until
// registerResource() explicitly replaces the descriptor). Texture cleanup
// during settle/teardown runs to completion for every owned handle and then
// surfaces the first release failure as a typed error.
// M774: registerResource replacement unaccounts the previous texture before
// its (propagating) host release, so a throwing release still replaces the
// entry instead of leaving the old ready texture registered under the new
// descriptor.
// M1330 key lifecycle is refcounted via acquire() (ADR-037: acquire on an error
// entry rejects with the recorded error and never implicitly retries decode).
// registerResource() creates the entry with one hold; acquire(key) takes
// an additional shared hold and loads, so release(key) drops exactly one
// hold at a time and ONLY the final release (or releaseAll) evicts the
// entry and frees its texture — a shared entry is never torn down while a
// holder remains (including mid-flight). load() keeps its historical
// no-hold semantics (ready memoization and same-generation cached
// rejection replay). A settled load FAILURE is never returned as stale
// state to a fresh holder: acquire() on an error entry clears the cached
// rejection and retries the decode (loadErrors stays cumulative; a fresh
// registerResource supersedes the failed generation as before). Holds,
// failures and evictions are per-key: distinct resourceIds (URLs) never
// share counts, textures or error state.
// M1054: flipY/premultiply orientation convention mirrors the uploader.
// AIR batch TEXTURE_QUAD applies `toPremul(texel * vColor)` and blends
// (ONE, ONE_MINUS_SRC_ALPHA), and batch packing never sets UV_FLIP_Y, so
// DEFAULT uploads must be unpremultiplied + unflipped (texture-manager pins
// UNPACK_PREMULTIPLY_ALPHA_WEBGL / UNPACK_FLIP_Y_WEBGL off and has no
// flipY/premultiply support). Explicit `premultiplyAlpha: true` / `flipY: true`
// hints are an OPT-OUT of that convention for pixel-data (`data`) loads
// ONLY: the bytes are transformed ONCE in-process before createTexture and
// `premultiplyAlpha: false, flipY: false` are forwarded to createTexture so
// GL never transforms them a second time (same as air-assembly
// texture-pipeline.mjs buildCreateOptions). Callers opting in must pair
// matching blend/UV state themselves. A native source/image hint is never
// applied (always false at upload). Precedence: decoded hint > entry hint >
// registry option `premultiplyAlpha` / `flipY` default (false).
//
// GL context state preservation (M1054): `startLoad` wraps createTexture in
// withUploadStatePreserved so the manager's pinned UNPACK_* states, unit-0
// binding and active texture unit never leak into a game's Three.js
// uploads/draws after load() resolves (or rejects).

import {
  readTrackedActiveTexture,
  readTrackedPixelStorei,
  readTrackedTextureBinding,
} from '../air-composite/gl-state-tracker.mjs';

class ImageRegistryError extends Error {
  constructor(message, code, cause) {
    super(message);
    this.name = 'ImageRegistryError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

function toRegistryError(err, code, prefix) {
  if (err instanceof ImageRegistryError) return err;
  const rawMsg = err !== null && typeof err === 'object' ? err.message : (typeof err === 'string' ? err : undefined);
  const detail = typeof rawMsg === 'string' && rawMsg.length > 0 ? rawMsg : code;
  return new ImageRegistryError(prefix + ': ' + detail, code, err);
}

function formatLabel(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  return typeof value;
}

function releaseIdsDrain(ids, releaseOne, makeError) {
  const box = { firstError: null };
  const runFrom = (startIndex) => {
    let i = startIndex;
    try {
      for (; i < ids.length; i += 1) {
        releaseOne(ids[i]);
      }
      return box.firstError;
    } catch (err) {
      if (box.firstError === null) box.firstError = makeError(err, ids[i]);
      throw runFrom(i + 1);
    }
  };
  runFrom(0);
}


// M450: tracked GL reads through the shared per-context tracker (seeded once,
// kept current by its wrapped mutators) instead of per-call getParameter
// polling. Accessor-backed or post-seed-replaced methods bypass those wrappers,
// so such contexts fall back to the legacy live-query path.
const TRACKED_READ_SIG = new WeakMap();
// HOT3-M793: tracked-read kinds replace per-call reader closures.
const TRACKED_READ_ACTIVE = 1;
const TRACKED_READ_BINDING = 2;
const TRACKED_READ_PIXELSTORE = 3;

function runTrackedRead(kind, gl, arg) {
  if (kind === TRACKED_READ_ACTIVE) return readTrackedActiveTexture(gl);
  if (kind === TRACKED_READ_BINDING) return readTrackedTextureBinding(gl, arg);
  return readTrackedPixelStorei(gl, arg);
}

function trackedRead(gl, kind, arg) {
  if (!gl || (typeof gl !== 'object' && typeof gl !== 'function')) return undefined;
  let sig = TRACKED_READ_SIG.get(gl);
  if (sig === null) return undefined;
  try {
    if (sig === undefined) {
      for (let nameIndex = 0; nameIndex < TRACKED_READ_METHODS.length; nameIndex += 1) {
        const desc = Object.getOwnPropertyDescriptor(gl, TRACKED_READ_METHODS[nameIndex]);
        if (desc && (desc.get || desc.set)) {
          TRACKED_READ_SIG.set(gl, null);
          return undefined;
        }
      }
      if (typeof gl.getParameter !== 'function') {
        TRACKED_READ_SIG.set(gl, null);
        return undefined;
      }
      const value = runTrackedRead(kind, gl, arg);
      TRACKED_READ_SIG.set(gl, {
        gp: gl.getParameter,
        at: gl.activeTexture,
        bt: gl.bindTexture,
        ps: gl.pixelStorei,
      });
      return value;
    }
    if (gl.getParameter !== sig.gp || gl.activeTexture !== sig.at || gl.bindTexture !== sig.bt || gl.pixelStorei !== sig.ps) {
      TRACKED_READ_SIG.set(gl, null);
      return undefined;
    }
    return runTrackedRead(kind, gl, arg);
  } catch (err) {
    throw toRegistryError(err, 'ERR_AIR_TEXTURE_GL_TRACK_FAILED', 'image-registry: tracked GL read failed');
  }
}

function readTrackedActiveEnum(gl) {
  const value = trackedRead(gl, TRACKED_READ_ACTIVE, 0);
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readTrackedBinding(gl, unitEnum) {
  return trackedRead(gl, TRACKED_READ_BINDING, unitEnum);
}

const TRACKED_PIXELSTORE_TRUST = new WeakMap();

function readTrackedPixelStore(gl, pname) {
  const value = trackedRead(gl, TRACKED_READ_PIXELSTORE, pname);
  if (value === undefined) return undefined;
  // Only trust the tracked UNPACK cache when the live query channel actually
  // reports UNPACK values (real WebGL). Minimal mocks whose getParameter
  // returns null keep the legacy live-read semantics, where an unreadable
  // pname contributes no snapshot entry. Probed once per context.
  let trusted = TRACKED_PIXELSTORE_TRUST.get(gl);
  if (trusted === undefined) {
    trusted = false;
    const probeName = typeof gl.UNPACK_ALIGNMENT === 'number' ? gl.UNPACK_ALIGNMENT : 0x0cf5;
    const probe = gl.getParameter(probeName);
    trusted = typeof probe === 'boolean' || (typeof probe === 'number' && Number.isFinite(probe));
    TRACKED_PIXELSTORE_TRUST.set(gl, trusted);
  }
  return trusted ? value : undefined;
}

function isBindingHandle(handle) {
  return handle === null || typeof handle === 'object' || typeof handle === 'function';
}

// HOT3-M793: unknown-binding sentinel. Known handles are stored bare in the
// upload GL state (null or object/function), so a snapshot no longer allocates
// per-binding `{ known, handle }` wrapper objects on every load.
const UNKNOWN_BINDING = Symbol('unknown-binding');

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function safeErrorCode(err) {
  const rawCode = err !== null && err !== undefined && (typeof err === 'object' || typeof err === 'function') ? err.code : undefined;
  return typeof rawCode === 'string' && rawCode ? rawCode : 'UNKNOWN';
}

const STALE_LOAD_CODE = 'ERR_AIR_TEXTURE_STALE_LOAD';

// HOTC11: per-load hot-path names hoisted out of buildTextureOptions /
// captureUploadGLState / trackedRead so a lookup no longer allocates fresh
// name arrays or per-call predicate closures. Contents and order unchanged.
const PREMULTIPLY_HINT_NAMES = Object.freeze(['premultiply', 'premultiplyAlpha', 'premultipliedAlpha']);
const FLIP_Y_HINT_NAMES = Object.freeze(['flipY', 'flipYWebGL']);
const TRACKED_READ_METHODS = Object.freeze(['getParameter', 'activeTexture', 'bindTexture', 'pixelStorei']);
const UNPACK_STATE_NAMES = Object.freeze([
  'UNPACK_SKIP_PIXELS',
  'UNPACK_SKIP_ROWS',
  'UNPACK_FLIP_Y_WEBGL',
  'UNPACK_PREMULTIPLY_ALPHA_WEBGL',
  'UNPACK_ALIGNMENT',
]);

function isNearestHint(value) {
  if (typeof value !== 'string') return false;
  const hint = value.trim().toLowerCase();
  return hint === 'nearest' || hint === 'pixelated' || hint === 'crisp-edges' || hint === 'crisp_edges';
}

function readOption(options, name) {
  return options[name];
}

function buildTextureOptions(entry, decoded) {
  const opts = {};
  let source;
  let data;

  if (decoded !== undefined && decoded !== null) {
    if (!isObjectLike(decoded) && !ArrayBuffer.isView(decoded)) {
      throw new TypeError('image-registry.load: decoder returned an invalid image result');
    }
    if (isObjectLike(decoded) && !ArrayBuffer.isView(decoded) && !(decoded instanceof ArrayBuffer)) {
      if (decoded.image !== undefined && decoded.image !== null) {
        source = decoded.image;
      } else if (decoded.source !== undefined && decoded.source !== null) {
        source = decoded.source;
      } else if (decoded.data !== undefined && decoded.data !== null) {
        data = decoded.data;
      } else if (decoded.width !== undefined && decoded.height !== undefined) {
        source = decoded;
      }
    } else {
      data = decoded;
    }
  }

  if (source === undefined && data === undefined && entry.source !== undefined) {
    source = entry.source;
  }

  const width = (decoded && isObjectLike(decoded) && decoded.width !== undefined)
    ? decoded.width
    : entry.width;
  const height = (decoded && isObjectLike(decoded) && decoded.height !== undefined)
    ? decoded.height
    : entry.height;

  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new RangeError(`image-registry.load: invalid image dimensions ${formatLabel(width)}x${formatLabel(height)}`);
  }

  opts.width = width;
  opts.height = height;
  if (source !== undefined) {
    opts.source = source;
  } else if (data !== undefined) {
    opts.data = data;
  } else {
    throw new Error('image-registry.load: decoded result has neither source/image nor data');
  }

  const format = (decoded && isObjectLike(decoded) && decoded.format !== undefined)
    ? decoded.format
    : entry.format;
  if (format !== undefined) opts.format = format;
  if (entry.filter !== undefined) opts.filter = entry.filter;
  if (entry.wrap !== undefined) opts.wrap = entry.wrap;
  // M1054: forward the uploader-default filter/wrap when the entry carries
  // none, so a registry-level `filter: 'nearest'` / `wrap: 'repeat'`
  // decision is not silently dropped (the manager would otherwise default
  // to linear/clamp). Entry values above already won.
  if (opts.filter === undefined && entry.defaultFilter !== undefined) opts.filter = entry.defaultFilter;
  if (opts.wrap === undefined && entry.defaultWrap !== undefined) opts.wrap = entry.defaultWrap;
  // M1054: flipY/premultiply. Request precedence: decoded hint > entry
  // hint > registry default. Only a pixel-`data` payload applies the
  // transform (in-process, below); GL flags are always forwarded false so
  // createTexture never premultiplies/flips a second time and native
  // sources land unpremultiplied + unflipped under the manager's UNPACK pin.
  const premultiplyRequest = resolveBoolHintOf(decoded, PREMULTIPLY_HINT_NAMES)
    ?? entry.premultiplyHint
    ?? (entry.defaultPremultiplyAlpha === true);
  const flipYRequest = resolveBoolHintOf(decoded, FLIP_Y_HINT_NAMES)
    ?? entry.flipYHint
    ?? (entry.defaultFlipY === true);
  const appliedPremultiply = data !== undefined ? premultiplyRequest : false;
  const appliedFlipY = data !== undefined ? flipYRequest : false;
  opts.premultiplyAlpha = false;
  opts.flipY = false;
  if (data !== undefined) {
    opts.data = transformPixelData(data, width, height, appliedPremultiply, appliedFlipY);
  }
  // M934: M912 sampling hints. A decoded result or the registered entry
  // carrying sampling:'nearest' / imageRendering:'pixelated'|'crisp-edges'
  // (or an explicit filter:'nearest' on the decoded result) forwards the
  // hint so the texture manager selects NEAREST for BOTH filters. Plain
  // entries without hints keep their registered/default LINEAR filtering,
  // which is what every glyph/font atlas path relies on.
  const decodedHint = decoded && isObjectLike(decoded);
  const entryHint = entry.sampling !== undefined
    ? entry.sampling
    : (entry.imageRendering !== undefined ? entry.imageRendering : undefined);
  if (isNearestHint(decodedHint ? decoded.sampling : undefined)
    || isNearestHint(decodedHint ? decoded.imageRendering : undefined)
    || isNearestHint(decodedHint ? decoded.filter : undefined)
    || isNearestHint(entryHint)) {
    opts.sampling = 'nearest';
    const rendering = decodedHint && typeof decoded.imageRendering === 'string'
      ? decoded.imageRendering.trim().toLowerCase()
      : (typeof entry.imageRendering === 'string' ? entry.imageRendering.trim().toLowerCase() : null);
    if (rendering === 'pixelated' || rendering === 'crisp-edges') {
      opts.imageRendering = rendering;
    }
  }
  return opts;
}

// M1054: boolean transform-hint reader mirroring the uploader's
// resolveBoolHint vocabulary — first present field wins, string spellings
// ('true'/'premultiply'/'flip'...) resolve, hostile getters degrade to null.
function resolveBoolHintOf(obj, names) {
  if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return null;
  for (let nameIndex = 0; nameIndex < names.length; nameIndex += 1) {
    const name = names[nameIndex];
    const raw = obj[name];
    if (raw === undefined || raw === null) continue;
    if (typeof raw === 'string') {
      const s = raw.trim().toLowerCase();
      if (s === 'true' || s === '1' || s === 'yes' || s === 'premultiply' || s === 'premultiplied' || s === 'flip' || s === 'flipped') return true;
      if (s === 'false' || s === '0' || s === 'no' || s === 'none' || s === 'unpremultiplied') return false;
      continue;
    }
    return Boolean(raw);
  }
  return null;
}

// HOT3-M793: scalar bool-hint reader for registry defaults (no wrapper object).
function resolveBoolHintScalar(raw) {
  if (raw === undefined || raw === null) return false;
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase();
    if (s === 'true' || s === '1' || s === 'yes' || s === 'premultiply' || s === 'premultiplied' || s === 'flip' || s === 'flipped') return true;
    return false;
  }
  return Boolean(raw);
}

// M1054: in-process premultiply/flipY for raw RGBA byte payloads (the only
// path where the manager's UNPACK pin does not already decide the result).
// Mirrors air-assembly texture-pipeline applyPixelTransforms.
function transformPixelData(data, width, height, premultiply, flipY) {
  if (!premultiply && !flipY) return data;
  let bytes = null;
  if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
  else if (data instanceof Uint8Array || data instanceof Uint8ClampedArray) bytes = data;
  else return data;
  const out = new Uint8Array(bytes.length);
  out.set(bytes);
  if (premultiply) {
    for (let i = 0; i + 3 < out.length; i += 4) {
      const a = out[i + 3];
      if (a === 255) continue;
      out[i] = Math.round((out[i] * a) / 255);
      out[i + 1] = Math.round((out[i + 1] * a) / 255);
      out[i + 2] = Math.round((out[i + 2] * a) / 255);
    }
  }
  if (flipY) {
    const rowBytes = width * 4;
    if (rowBytes > 0 && out.length >= rowBytes * height) {
      const tmp = new Uint8Array(rowBytes);
      for (let y = 0; y < Math.floor(height / 2); y += 1) {
        const top = y * rowBytes;
        const bottom = (height - 1 - y) * rowBytes;
        tmp.set(out.subarray(top, top + rowBytes));
        out.set(out.subarray(bottom, bottom + rowBytes), top);
        out.set(tmp, bottom);
      }
    }
  }
  return out;
}

function safeCreateTextureRead(manager) {
  return manager ? manager.createTexture : undefined;
}

const UPLOAD_GL_ENUM_DEFAULTS = Object.freeze({
  TEXTURE_2D: 0x0de1,
  TEXTURE_BINDING_2D: 0x8069,
  ACTIVE_TEXTURE: 0x84e0,
  TEXTURE0: 0x84c0,
  UNPACK_ALIGNMENT: 0x0cf5,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_SKIP_ROWS: 0x0cf6,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
});

function readPropSafe(obj, name) {
  return obj ? obj[name] : undefined;
}

function glEnumOf(gl, name) {
  const value = readPropSafe(gl, name);
  return typeof value === 'number' ? value : UPLOAD_GL_ENUM_DEFAULTS[name];
}

function readBoundTexture2DSafe(gl, getParameter, bindingEnum) {
  // Mirror texture-manager savePrimaryBinding (M908): minimal mocks that omit
  // the TEXTURE_BINDING_2D constant may return null from getParameter for
  // unknown pnames even while a texture is bound — never unbind unit 0 based
  // on that fake null.
  const constVal = readPropSafe(gl, 'TEXTURE_BINDING_2D');
  if (constVal === undefined || constVal === null) return UNKNOWN_BINDING;
  if (typeof getParameter !== 'function') return UNKNOWN_BINDING;
  const handle = getParameter.call(gl, bindingEnum);
  if (handle === null || typeof handle === 'object' || typeof handle === 'function') {
    return handle;
  }
  return UNKNOWN_BINDING;
}

function captureUploadGLState(manager, fallbackGl) {
  const managerGl = readPropSafe(manager, 'gl');
  const gl = isObjectLike(managerGl) ? managerGl : (isObjectLike(fallbackGl) ? fallbackGl : null);
  if (!gl) {
    const saveForDraw = readPropSafe(manager, 'saveUploadContextForDraw');
    if (typeof saveForDraw === 'function') {
      return { mode: 'manager', manager, saved: saveForDraw.call(manager) };
    }
    return { mode: 'none' };
  }

  const getParameter = readPropSafe(gl, 'getParameter');
  const canQuery = typeof getParameter === 'function';
  const texture0 = glEnumOf(gl, 'TEXTURE0');
  const activeTexEnum = glEnumOf(gl, 'ACTIVE_TEXTURE');
  const binding2dEnum = glEnumOf(gl, 'TEXTURE_BINDING_2D');
  const texture2dEnum = glEnumOf(gl, 'TEXTURE_2D');

  const unpack = [];
  for (let nameIndex = 0; nameIndex < UNPACK_STATE_NAMES.length; nameIndex += 1) {
    const name = UNPACK_STATE_NAMES[nameIndex];
    const pname = glEnumOf(gl, name);
    let value;
    let have = false;
    const trackedValue = readTrackedPixelStore(gl, pname);
    if (trackedValue !== undefined) {
      value = trackedValue;
      have = true;
    } else if (canQuery) {
      value = getParameter.call(gl, pname);
      have = true;
    }
    if (have && (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)))) {
      unpack.push(pname, value);
    }
  }

  let savedActiveUnit = null;
  const trackedActive = readTrackedActiveEnum(gl);
  if (trackedActive !== undefined && trackedActive >= texture0) {
    savedActiveUnit = trackedActive;
  } else if (canQuery) {
    const v = getParameter.call(gl, activeTexEnum);
    if (typeof v === 'number' && Number.isFinite(v)) savedActiveUnit = v;
  }
  // Read the mutators only after the tracked reads above: the tracker seed has
  // installed its wrappers by now, so these are the live wrapped references.
  const activeTexture = readPropSafe(gl, 'activeTexture');
  const pixelStorei = readPropSafe(gl, 'pixelStorei');
  const bindTexture = readPropSafe(gl, 'bindTexture');
  const canSwitch = typeof activeTexture === 'function';

  let activeBinding = UNKNOWN_BINDING;
  let unit0Binding = UNKNOWN_BINDING;
  const bindingConst = readPropSafe(gl, 'TEXTURE_BINDING_2D');
  if (bindingConst !== undefined && bindingConst !== null) {
    const trackedActiveBinding = savedActiveUnit !== null
      ? readTrackedBinding(gl, savedActiveUnit)
      : undefined;
    if (trackedActiveBinding !== undefined) {
      activeBinding = isBindingHandle(trackedActiveBinding) ? trackedActiveBinding : UNKNOWN_BINDING;
    } else {
      activeBinding = readBoundTexture2DSafe(gl, getParameter, binding2dEnum);
    }
    if (savedActiveUnit !== null && canSwitch) {
      if (savedActiveUnit === texture0) {
        unit0Binding = activeBinding;
      } else {
        const trackedUnit0 = readTrackedBinding(gl, texture0);
        if (trackedUnit0 !== undefined) {
          unit0Binding = isBindingHandle(trackedUnit0) ? trackedUnit0 : UNKNOWN_BINDING;
        } else {
          try {
            activeTexture.call(gl, texture0);
            unit0Binding = readBoundTexture2DSafe(gl, getParameter, binding2dEnum);
          } finally {
            activeTexture.call(gl, savedActiveUnit);
          }
        }
      }
    }
  }

  const saveForDraw = readPropSafe(manager, 'saveUploadContextForDraw');
  const managerFallback = typeof saveForDraw === 'function' ? saveForDraw.call(manager) : null;

  return {
    mode: 'gl',
    manager,
    managerFallback,
    gl,
    unpack,
    texture2dEnum,
    texture0,
    activeTexEnum,
    savedActiveUnit,
    activeBinding,
    unit0Binding,
    pixelStorei,
    bindTexture,
    activeTexture: canSwitch ? activeTexture : null,
    getParameter: canQuery ? getParameter : null,
  };
}

function resolveActiveUnitForRestore(gl, getParameter, activeTexEnum) {
  const tracked = readTrackedActiveEnum(gl);
  if (tracked !== undefined) return tracked;
  if (!getParameter) return null;
  const v = getParameter.call(gl, activeTexEnum);
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function restoreUploadGLState(state) {
  if (!state || state.mode === 'none') return;
  if (state.mode === 'manager') {
    const restoreForDraw = readPropSafe(state.manager, 'restoreUploadContextForDraw');
    if (typeof restoreForDraw === 'function') restoreForDraw.call(state.manager, state.saved);
    return;
  }

  const { gl, manager } = state;
  const { getParameter, texture2dEnum, texture0, savedActiveUnit } = state;
  const pixelStorei = readPropSafe(gl, 'pixelStorei');
  const bindTexture = readPropSafe(gl, 'bindTexture');
  const activeTexture = readPropSafe(gl, 'activeTexture');
  if (typeof pixelStorei === 'function') {
    const unpack = state.unpack;
    for (let unpackIndex = 0; unpackIndex < unpack.length; unpackIndex += 2) {
      pixelStorei.call(gl, unpack[unpackIndex], unpack[unpackIndex + 1]);
    }
  }

  if (state.unit0Binding === UNKNOWN_BINDING && state.managerFallback) {
    const restoreForDraw = readPropSafe(manager, 'restoreUploadContextForDraw');
    if (typeof restoreForDraw === 'function') {
      restoreForDraw.call(manager, state.managerFallback);
    }
    if (typeof pixelStorei === 'function') {
      const unpack = state.unpack;
      for (let unpackIndex = 0; unpackIndex < unpack.length; unpackIndex += 2) {
        pixelStorei.call(gl, unpack[unpackIndex], unpack[unpackIndex + 1]);
      }
    }
  }

  let unit0HandledByManager = false;
  if (state.unit0Binding !== UNKNOWN_BINDING) {
    const restorePrimary = readPropSafe(manager, 'restorePrimaryBinding');
    if (typeof restorePrimary === 'function') {
      restorePrimary.call(manager, state.unit0Binding);
      unit0HandledByManager = true;
    }
  }

  if (!unit0HandledByManager && state.unit0Binding !== UNKNOWN_BINDING && typeof bindTexture === 'function') {
    if (activeTexture) {
      activeTexture.call(gl, texture0);
      bindTexture.call(gl, texture2dEnum, state.unit0Binding);
    } else if (savedActiveUnit === null || savedActiveUnit === texture0) {
      bindTexture.call(gl, texture2dEnum, state.unit0Binding);
    }
  }

  const targetActiveUnit = savedActiveUnit !== null
    ? savedActiveUnit
    : resolveActiveUnitForRestore(gl, getParameter, state.activeTexEnum);

  if (typeof bindTexture === 'function' && state.activeBinding !== UNKNOWN_BINDING) {
    if (activeTexture && targetActiveUnit !== null) activeTexture.call(gl, targetActiveUnit);
    if (!activeTexture || targetActiveUnit === null || targetActiveUnit !== texture0 || !unit0HandledByManager) {
      bindTexture.call(gl, texture2dEnum, state.activeBinding);
    }
  }

  if (activeTexture && targetActiveUnit !== null) activeTexture.call(gl, targetActiveUnit);

  if (!unit0HandledByManager) {
    const invalidateUnit0 = readPropSafe(manager, 'invalidateUnitZeroBindingCache');
    if (typeof invalidateUnit0 === 'function') invalidateUnit0.call(manager);
  }
}

function withUploadStatePreserved(manager, fallbackGl, fn) {
  let state;
  try {
    state = captureUploadGLState(manager, fallbackGl);
  } catch (err) {
    throw toRegistryError(err, "ERR_AIR_TEXTURE_GL_CAPTURE_FAILED", "image-registry: GL state capture failed");
  }
  try {
    return fn();
  } finally {
    try {
      restoreUploadGLState(state);
    } catch (restoreErr) {
      throw toRegistryError(restoreErr, "ERR_AIR_TEXTURE_GL_RESTORE_FAILED", "image-registry: GL state restore failed");
    }
  }
}

export function createImageRegistry(options = {}) {
  // Guarded option reads (M861): a throwing options.textureManager getter
  // fails with the documented TypeError instead of leaking the raw throw.
  let managerOption;
  let createTextureFn;
  try {
    managerOption = isObjectLike(options) ? readOption(options, 'textureManager') : undefined;
    createTextureFn = isObjectLike(managerOption) ? safeCreateTextureRead(managerOption) : undefined;
  } catch (err) {
    const typeErr = new TypeError('createImageRegistry: options.textureManager with createTexture is required');
    typeErr.cause = err;
    throw typeErr;
  }
  if (!isObjectLike(options) || !isObjectLike(managerOption) || typeof createTextureFn !== 'function') {
    throw new TypeError('createImageRegistry: options.textureManager with createTexture is required');
  }
  let decodeImageBytes;
  let glOption;
  let defaultFilterOption;
  let defaultWrapOption;
  let premultiplyDefaultOption;
  let flipYDefaultOption;
  try {
    decodeImageBytes = readOption(options, 'decodeImageBytes');
    glOption = readOption(options, 'gl');
    defaultFilterOption = readOption(options, 'filter');
    defaultWrapOption = readOption(options, 'wrap');
    premultiplyDefaultOption = readOption(options, 'premultiplyAlpha');
    flipYDefaultOption = readOption(options, 'flipY');
  } catch (err) {
    throw toRegistryError(err, 'ERR_AIR_TEXTURE_INVALID_OPTION', 'createImageRegistry: option getter failed');
  }
  const textureManager = managerOption;
  const glFallback = glOption !== null && typeof glOption === 'object' ? glOption : null;

  const defaultFilter = defaultFilterOption === undefined || defaultFilterOption === null
    ? undefined
    : (typeof defaultFilterOption === 'string' && (defaultFilterOption.trim().toLowerCase() === 'linear' || defaultFilterOption.trim().toLowerCase() === 'nearest')
      ? defaultFilterOption.trim().toLowerCase()
      : undefined);
  const defaultWrap = defaultWrapOption === undefined || defaultWrapOption === null
    ? undefined
    : (typeof defaultWrapOption === 'string' && (defaultWrapOption.trim().toLowerCase() === 'clamp' || defaultWrapOption.trim().toLowerCase() === 'repeat')
      ? defaultWrapOption.trim().toLowerCase()
      : undefined);
  const defaultPremultiplyAlpha = resolveBoolHintScalar(premultiplyDefaultOption);
  const defaultFlipY = resolveBoolHintScalar(flipYDefaultOption);

  const resources = new Map();
  let generation = 0;
  let loadCount = 0;
  let loadErrorCount = 0;
  let releaseCount = 0;

  function releaseTextureStrict(texId) {
    if (texId === undefined || texId === null) return;
    const releaseFn = textureManager.release;
    if (typeof releaseFn === 'function') releaseFn.call(textureManager, texId);
  }

  function registerResource(resourceId, descriptor) {
    if (resourceId === undefined || resourceId === null || resourceId === '') {
      throw new TypeError('registerResource: resourceId must be a non-empty string or number');
    }
    if (!isObjectLike(descriptor)) {
      throw new TypeError('registerResource: descriptor must be { mime, bytes } or { source, width, height }');
    }
    // Snapshot every descriptor field before touching the existing entry
    // (M800): a hostile descriptor whose getters throw (bytes/source/
    // width/...) must fail the re-registration without displacing or
    // wedging the currently registered entry.
    const mime = descriptor.mime;
    const bytes = descriptor.bytes;
    const source = descriptor.source;
    const width = descriptor.width;
    const height = descriptor.height;
    const format = descriptor.format;
    const filter = descriptor.filter;
    const wrap = descriptor.wrap;
    // M934: snapshot the M912 hint fields with the same no-displace
    // discipline (a throwing hint getter fails the re-registration before
    // the existing entry is touched).
    const sampling = descriptor.sampling;
    const imageRendering = descriptor.imageRendering;
    // M1054: snapshot the flipY/premultiply hints with the same
    // no-displace discipline (a throwing hint getter fails the
    // re-registration before the existing entry is touched).
    const premultiplyHint = resolveBoolHintOf(descriptor, PREMULTIPLY_HINT_NAMES);
    const flipYHint = resolveBoolHintOf(descriptor, FLIP_Y_HINT_NAMES);
    const hasBytes = bytes !== undefined && bytes !== null;
    const hasSource = source !== undefined && source !== null;
    if (!hasBytes && !hasSource) {
      throw new TypeError('registerResource: descriptor must provide bytes or source');
    }

    const prev = resources.get(resourceId);
    const prevTexId = prev && prev.texId !== undefined && prev.texId !== null ? prev.texId : null;
    // M1330: a re-registration supersedes the descriptor in place WITHOUT
    // adding a hold (the registering holder updates its own entry — the
    // historical single-hold register/load/release cycle stays intact):
    // existing holders keep the key and their hold count, while any
    // in-flight load of the old descriptor is invalidated via the
    // generation bump below. Shared holds come from acquire() only.
    const inheritedHolds = prev ? (prev.holds || 1) : 1;
    if (prev) {
      // Bump so an in-flight load of prev cannot settle ready onto the
      // displaced entry under the new descriptor.
      prev.generation += 1;
      prev.texId = null;
    }

    const entry = {
      resourceId,
      mime,
      bytes: hasBytes ? bytes : undefined,
      source: hasSource ? source : undefined,
      width,
      height,
      format,
      filter,
      wrap,
      // M1054: registry-wide defaults (buildTextureOptions forwards them
      // when the entry carries no filter/wrap/hint of its own).
      defaultFilter,
      defaultWrap,
      defaultPremultiplyAlpha,
      defaultFlipY,
      premultiplyHint,
      flipYHint,
      sampling,
      imageRendering,
      state: 'registered',
      error: null,
      texId: null,
      promise: null,
      // M1330: entry refcount. A fresh key starts with the registering
      // hold (1); a superseding re-registration inherits the previous
      // entry's count so shared holders are never evicted early.
      // Registry-side counters (loads/loadErrors/releases) stay distinct
      // from this per-key hold count.
      holds: inheritedHolds,
      generation,
    };
    resources.set(resourceId, entry);
    // Release the displaced texture last (M774): the new entry stays
    // installed even when the host release throws, so the old ready texture
    // never stays registered under the new descriptor. The throw still
    // surfaces to the caller (same contract as release()).
    if (prevTexId !== null) {
      releaseTextureStrict(prevTexId);
    }
    return resourceId;
  }

  function startLoad(entry) {
    const capturedGeneration = entry.generation;
    const resourceId = entry.resourceId;

    const run = async () => {
      let texId = null;
      loadCount += 1;
      try {
        let decoded;
        const useBytes = entry.bytes !== undefined;
        if (useBytes) {
          if (typeof decodeImageBytes !== 'function') {
            throw new TypeError('image-registry.load: decodeImageBytes is required to load byte resources');
          }
          decoded = await decodeImageBytes(entry.bytes, entry.mime);
        }

        const opts = buildTextureOptions(entry, decoded);
        texId = withUploadStatePreserved(textureManager, glFallback, () => {
          const createTextureFn = safeCreateTextureRead(textureManager);
          if (typeof createTextureFn !== 'function') {
            throw new TypeError('image-registry.load: textureManager.createTexture is not available');
          }
          return createTextureFn.call(textureManager, opts);
        });

        if (capturedGeneration !== generation || resources.get(resourceId) !== entry) {
          try {
            releaseTextureStrict(texId);
          } catch (releaseErr) {
            throw toRegistryError(releaseErr, 'ERR_AIR_TEXTURE_RELEASE_FAILED', 'image-registry: stale texture release failed');
          } finally {
            texId = null;
          }
          const staleError = new ImageRegistryError(`image-registry.load: resource "${formatLabel(resourceId)}" was released or replaced while loading`, STALE_LOAD_CODE);
          staleError.stale = true;
          throw staleError;
        }

        entry.texId = texId;
        entry.state = 'ready';
        entry.error = null;
        return texId;
      } catch (err) {
        loadErrorCount += 1;
        const failedTexId = texId;
        texId = null;
        if (failedTexId !== null && failedTexId !== undefined) {
          try {
            releaseTextureStrict(failedTexId);
          } catch (releaseErr) {
            const wrapped = toRegistryError(releaseErr, 'ERR_AIR_TEXTURE_RELEASE_FAILED', 'image-registry: failed-load texture release failed');
            if (resources.get(resourceId) === entry) {
              entry.state = 'error';
              entry.error = wrapped;
            }
            throw wrapped;
          }
        }
        const settled = err ? err : new Error('image-registry.load: decoder or texture creation threw a falsy value');
        if (resources.get(resourceId) === entry) {
          entry.state = 'error';
          entry.error = settled;
        }
        throw settled;
      }
    };

    entry.state = 'loading';
    entry.promise = run();
    return entry.promise;
  }

  function load(resourceId) {
    const entry = resources.get(resourceId);
    if (!entry) {
      return Promise.reject(new ImageRegistryError(`image-registry.load: unregistered resource "${formatLabel(resourceId)}"`, 'ERR_AIR_TEXTURE_UNREGISTERED'));
    }
    if (entry.promise) {
      return entry.promise;
    }
    return startLoad(entry);
  }

  // M1330: take a shared hold on the entry under `resourceId` and load it.
  // The hold is released by exactly one release() call; the entry (and its
  // texture) survive until the LAST hold drains, so a shared key is never
  // evicted from under a live holder. load() stays hold-free (no-hold
  // waiters join the same cached flight/promise). Settled-error entries keep
  // their cached typed rejection (sticky fail-closed, no silent retry decode);
  // loadErrors stays cumulative and a healthy ready entry still memoizes.
  function acquire(resourceId) {
    const entry = resources.get(resourceId);
    if (!entry) {
      return Promise.reject(new ImageRegistryError(`image-registry.acquire: unregistered resource "${formatLabel(resourceId)}"`, 'ERR_AIR_TEXTURE_UNREGISTERED'));
    }
    if (entry.state === 'error') {
      return Promise.reject(entry.error || new ImageRegistryError('image-registry.acquire: resource is in error state', 'ERR_AIR_TEXTURE_LOAD_FAILED'));
    }
    entry.holds += 1;
    if (entry.promise) {
      return entry.promise;
    }
    return startLoad(entry);
  }

  function release(resourceId) {
    const entry = resources.get(resourceId);
    if (!entry) return false;
    entry.holds = Math.max(0, (entry.holds || 1) - 1);
    if (entry.holds > 0) {
      // M1330: other holders still own this key — keep the entry, its
      // texture and any in-flight load intact. Only the FINAL release
      // evicts (below), so a shared entry is never torn down early.
      return true;
    }
    if (entry.texId !== undefined && entry.texId !== null) {
      try {
        releaseTextureStrict(entry.texId);
      } catch (releaseError) {
        throw toRegistryError(releaseError, 'ERR_AIR_TEXTURE_RELEASE_FAILED', 'image-registry.release: texture release failed');
      } finally {
        entry.holds += 1;
      }
      entry.texId = null;
    }
    entry.generation += 1;
    resources.delete(resourceId);
    releaseCount += 1;
    return true;
  }

  function releaseAll() {
    generation += 1;
    releaseCount += resources.size;
    const ids = [];
    for (const entry of resources.values()) {
      if (entry.texId !== undefined && entry.texId !== null) {
        ids.push(entry.texId);
        entry.texId = null;
      }
    }
    try {
      releaseIdsDrain(
        ids,
        (id) => releaseTextureStrict(id),
        (err) => toRegistryError(err, 'ERR_AIR_TEXTURE_RELEASE_FAILED', 'image-registry.releaseAll: texture release failed'),
      );
    } finally {
      for (const entry of resources.values()) {
        entry.holds = 0;
        entry.generation += 1;
      }
      resources.clear();
    }
  }

  return {
    registerResource,
    load,
    acquire,
    release,
    releaseAll,
    has(resourceId) {
      return resources.has(resourceId);
    },
    get(resourceId) {
      const entry = resources.get(resourceId);
      return entry ? entry.texId : undefined;
    },
    getError(resourceId) {
      const entry = resources.get(resourceId);
      return entry ? entry.error : undefined;
    },
    getState(resourceId) {
      const entry = resources.get(resourceId);
      return entry ? entry.state : undefined;
    },
    getStats() {
      const states = { registered: 0, loading: 0, ready: 0, error: 0 };
      const errorCodeCounts = new Map();
      for (const entry of resources.values()) {
        if (Object.prototype.hasOwnProperty.call(states, entry.state)) {
          states[entry.state] += 1;
        }
        // Count every entry settled in the error state (state is the source of
        // truth), reading code defensively since a decoder may throw any value.
        if (entry.state === 'error') {
          const code = safeErrorCode(entry.error);
          errorCodeCounts.set(code, (errorCodeCounts.get(code) || 0) + 1);
        }
      }
      const errorCodes = {};
      for (const [code, count] of errorCodeCounts) {
        Object.defineProperty(errorCodes, code, {
          value: count,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return {
        resources: resources.size,
        states,
        loads: loadCount,
        loadErrors: loadErrorCount,
        releases: releaseCount,
        errorCodes,
      };
    },
  };
}
