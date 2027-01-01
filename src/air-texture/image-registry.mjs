// Image resource registry with decode dedup, promise caching and texture lifetime.
// Pure JS, host-agnostic: all decode and GL work goes through injected dependencies.
//
// Metrics (M692, additive): getStats() reports live entry counts by state plus
// cumulative load attempts, settled load errors with a per-code breakdown, and
// releases. A failed load caches its rejected promise until the resource is
// re-registered or released (see load()); getStats() makes that retention and
// unbounded registry growth observable without changing lifecycle semantics.
// M705: a settled load failure always records a truthy Error on the entry (a
// falsy thrown value is wrapped), so states.error and the errorCodes breakdown
// stay reconciled and getError() never returns a falsy error for an error state.
// M721: error-code reads are defensive (a throwing .code getter maps to
// UNKNOWN instead of crashing getStats), and loads invalidated by a
// release/re-register settle as their own not-ready error while still
// counting in loadErrors without entering the live error state or errorCodes.
// M750: falsy load failures normalize the caller-visible rejection to the
// same Error getError() records (matching the uploader's M721 contract), and
// a throwing texture-manager release never masks the load outcome — stale and
// failure settles keep their code/identity and the entry lifecycle completes.
// M774: registerResource replacement unaccounts the previous texture before
// its (propagating) host release, so a throwing release still replaces the
// entry instead of leaving the old ready texture registered under the new
// descriptor.
// M1330 (imgreg-wave27-82as): key lifecycle is refcounted via acquire().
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
      });
      return value;
    }
    if (gl.getParameter !== sig.gp || gl.activeTexture !== sig.at || gl.bindTexture !== sig.bt) {
      TRACKED_READ_SIG.set(gl, null);
      return undefined;
    }
    return runTrackedRead(kind, gl, arg);
  } catch (_err) {
    TRACKED_READ_SIG.set(gl, null);
    return undefined;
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
    try {
      const probeName = typeof gl.UNPACK_ALIGNMENT === 'number' ? gl.UNPACK_ALIGNMENT : 0x0cf5;
      const probe = gl.getParameter(probeName);
      trusted = typeof probe === 'boolean' || (typeof probe === 'number' && Number.isFinite(probe));
    } catch (_err) {
      trusted = false;
    }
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
  try {
    const rawCode = err !== null && err !== undefined ? err.code : undefined;
    return typeof rawCode === 'string' && rawCode ? rawCode : 'UNKNOWN';
  } catch (_codeError) {
    return 'UNKNOWN';
  }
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

function describeValue(value) {
  // Error-message formatting must never throw on its own (M861).
  try {
    return String(value);
  } catch (_describeError) {
    return '<unreadable>';
  }
}

const UNREADABLE_OPTION = Symbol('unreadable-option');

function readOption(options, name) {
  try {
    return options[name];
  } catch (_readError) {
    return UNREADABLE_OPTION;
  }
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
    throw new RangeError(`image-registry.load: invalid image dimensions ${describeValue(width)}x${describeValue(height)}`);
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
    let raw;
    try {
      raw = obj[name];
    } catch (_readError) {
      return null;
    }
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
  try {
    return manager ? manager.createTexture : undefined;
  } catch (_createReadError) {
    return undefined;
  }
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
  try {
    return obj ? obj[name] : undefined;
  } catch (_err) {
    return undefined;
  }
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
  try {
    const handle = getParameter.call(gl, bindingEnum);
    if (handle === null || typeof handle === 'object' || typeof handle === 'function') {
      return handle;
    }
    return UNKNOWN_BINDING;
  } catch (_err) {
    return UNKNOWN_BINDING;
  }
}

function captureUploadGLState(manager, fallbackGl) {
  const managerGl = readPropSafe(manager, 'gl');
  const gl = isObjectLike(managerGl) ? managerGl : (isObjectLike(fallbackGl) ? fallbackGl : null);
  if (!gl) {
    const saveForDraw = readPropSafe(manager, 'saveUploadContextForDraw');
    if (typeof saveForDraw === 'function') {
      try {
        return { mode: 'manager', manager, saved: saveForDraw.call(manager) };
      } catch (_err) {
        // Fall through to a no-op token when even the manager snapshot fails.
      }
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
      try {
        value = getParameter.call(gl, pname);
        have = true;
      } catch (_err) {
        // Skip unreadable unpack state rather than guessing a host value.
      }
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
    try {
      const v = getParameter.call(gl, activeTexEnum);
      if (typeof v === 'number' && Number.isFinite(v)) savedActiveUnit = v;
    } catch (_err) {
      // Unknown active unit: never guess a switch target.
    }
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
          let switched = false;
          try {
            activeTexture.call(gl, texture0);
            switched = true;
            unit0Binding = readBoundTexture2DSafe(gl, getParameter, binding2dEnum);
          } catch (_err) {
            unit0Binding = UNKNOWN_BINDING;
          } finally {
            if (switched) {
              try {
                activeTexture.call(gl, savedActiveUnit);
              } catch (_restoreErr) {
                savedActiveUnit = null;
              }
            }
          }
        }
      }
    }
  }

  let managerFallback = null;
  const saveForDraw = readPropSafe(manager, 'saveUploadContextForDraw');
  if (typeof saveForDraw === 'function') {
    try { managerFallback = saveForDraw.call(manager); } catch (_err) { managerFallback = null; }
  }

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
  try {
    const v = getParameter.call(gl, activeTexEnum);
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  } catch (_err) {
    return null;
  }
}

function restoreUploadGLState(state) {
  if (!state || state.mode === 'none') return;
  if (state.mode === 'manager') {
    const restoreForDraw = readPropSafe(state.manager, 'restoreUploadContextForDraw');
    if (typeof restoreForDraw === 'function') {
      try { restoreForDraw.call(state.manager, state.saved); } catch (_err) { /* best-effort */ }
    }
    return;
  }

  const { gl, manager } = state;
  const { getParameter, texture2dEnum, texture0, savedActiveUnit } = state;
  // Re-read the live mutators at restore time: the tracker (or another host
  // wrapper) may have wrapped them after this snapshot was captured, and a
  // stale pre-wrap reference would bypass the tracking bookkeeping.
  const pixelStorei = readPropSafe(gl, 'pixelStorei');
  const bindTexture = readPropSafe(gl, 'bindTexture');
  const activeTexture = readPropSafe(gl, 'activeTexture');
  if (typeof pixelStorei === 'function') {
    const unpack = state.unpack;
    for (let unpackIndex = 0; unpackIndex < unpack.length; unpackIndex += 2) {
      try { pixelStorei.call(gl, unpack[unpackIndex], unpack[unpackIndex + 1]); } catch (_err) { /* best-effort */ }
    }
  }

  if (state.unit0Binding === UNKNOWN_BINDING && state.managerFallback) {
    const restoreForDraw = readPropSafe(manager, 'restoreUploadContextForDraw');
    if (typeof restoreForDraw === 'function') {
      try {
        restoreForDraw.call(manager, state.managerFallback);
      } catch (_err) {
        const invalidateU0 = readPropSafe(manager, 'invalidateUnitZeroBindingCache');
        if (typeof invalidateU0 === 'function') {
          try { invalidateU0.call(manager); } catch (_e) { /* best-effort */ }
        }
      }
    }
    // Re-apply raw-saved unpack values after any manager-context restore so
    // every host unpack flag wins over manager defaults.
    if (typeof pixelStorei === 'function') {
      const unpack = state.unpack;
      for (let unpackIndex = 0; unpackIndex < unpack.length; unpackIndex += 2) {
        try { pixelStorei.call(gl, unpack[unpackIndex], unpack[unpackIndex + 1]); } catch (_err) { /* best-effort */ }
      }
    }
  }

  let unit0HandledByManager = false;
  if (state.unit0Binding !== UNKNOWN_BINDING) {
    const restorePrimary = readPropSafe(manager, 'restorePrimaryBinding');
    if (typeof restorePrimary === 'function') {
      try {
        restorePrimary.call(manager, state.unit0Binding);
        unit0HandledByManager = true;
      } catch (_err) {
        unit0HandledByManager = false;
      }
    }
  }

  if (!unit0HandledByManager && state.unit0Binding !== UNKNOWN_BINDING && typeof bindTexture === 'function') {
    if (activeTexture) {
      try {
        activeTexture.call(gl, texture0);
        bindTexture.call(gl, texture2dEnum, state.unit0Binding);
      } catch (_err) {
        // Fall through to active-unit restoration below.
      }
    } else if (savedActiveUnit === null || savedActiveUnit === texture0) {
      try {
        bindTexture.call(gl, texture2dEnum, state.unit0Binding);
      } catch (_err) { /* best-effort */ }
    }
  }

  const targetActiveUnit = savedActiveUnit !== null
    ? savedActiveUnit
    : resolveActiveUnitForRestore(gl, getParameter, state.activeTexEnum);

  if (typeof bindTexture === 'function' && state.activeBinding !== UNKNOWN_BINDING) {
    try {
      if (activeTexture && targetActiveUnit !== null) {
        activeTexture.call(gl, targetActiveUnit);
      }
      if (!activeTexture || targetActiveUnit === null || targetActiveUnit !== texture0 || !unit0HandledByManager) {
        bindTexture.call(gl, texture2dEnum, state.activeBinding);
      }
    } catch (_err) {
      // best-effort
    }
  }

  if (activeTexture && targetActiveUnit !== null) {
    try { activeTexture.call(gl, targetActiveUnit); } catch (_err) { /* best-effort */ }
  }

  if (!unit0HandledByManager) {
    const invalidateUnit0 = readPropSafe(manager, 'invalidateUnitZeroBindingCache');
    if (typeof invalidateUnit0 === 'function') {
      try { invalidateUnit0.call(manager); } catch (_err) { /* best-effort */ }
    }
  }
}

function withUploadStatePreserved(manager, fallbackGl, fn) {
  const state = captureUploadGLState(manager, fallbackGl);
  try {
    return fn();
  } finally {
    restoreUploadGLState(state);
  }
}

export function createImageRegistry(options = {}) {
  // Guarded option reads (M861): a throwing options.textureManager getter
  // fails with the documented TypeError instead of leaking the raw throw.
  const managerOption = isObjectLike(options) ? readOption(options, 'textureManager') : undefined;
  if (!isObjectLike(options) || !isObjectLike(managerOption)
    || typeof safeCreateTextureRead(managerOption) !== 'function') {
    throw new TypeError('createImageRegistry: options.textureManager with createTexture is required');
  }
  const decodeOption = readOption(options, 'decodeImageBytes');
  const decodeImageBytes = decodeOption === UNREADABLE_OPTION ? undefined : decodeOption;
  const textureManager = managerOption;
  const glOption = readOption(options, 'gl');
  const glFallback = glOption !== UNREADABLE_OPTION && glOption !== null && typeof glOption === 'object' ? glOption : null;

  // M1054: registry-wide defaults forwarded to every load (an entry or
  // decoded hint always wins). Guarded reads (M861 discipline): unreadable
  // options degrade to the documented defaults (linear/clamp/false/false).
  const defaultFilterOption = isObjectLike(options) ? readOption(options, 'filter') : undefined;
  const defaultFilter = defaultFilterOption === UNREADABLE_OPTION || defaultFilterOption === undefined || defaultFilterOption === null
    ? undefined
    : (typeof defaultFilterOption === 'string' && (defaultFilterOption.trim().toLowerCase() === 'linear' || defaultFilterOption.trim().toLowerCase() === 'nearest')
      ? defaultFilterOption.trim().toLowerCase()
      : undefined);
  const defaultWrapOption = isObjectLike(options) ? readOption(options, 'wrap') : undefined;
  const defaultWrap = defaultWrapOption === UNREADABLE_OPTION || defaultWrapOption === undefined || defaultWrapOption === null
    ? undefined
    : (typeof defaultWrapOption === 'string' && (defaultWrapOption.trim().toLowerCase() === 'clamp' || defaultWrapOption.trim().toLowerCase() === 'repeat')
      ? defaultWrapOption.trim().toLowerCase()
      : undefined);
  const premultiplyDefaultOption = isObjectLike(options) ? readOption(options, 'premultiplyAlpha') : undefined;
  const defaultPremultiplyAlpha = premultiplyDefaultOption === UNREADABLE_OPTION
    ? false
    : resolveBoolHintScalar(premultiplyDefaultOption);
  const flipYDefaultOption = isObjectLike(options) ? readOption(options, 'flipY') : undefined;
  const defaultFlipY = flipYDefaultOption === UNREADABLE_OPTION
    ? false
    : resolveBoolHintScalar(flipYDefaultOption);

  const resources = new Map();
  let generation = 0;
  let loadCount = 0;
  let loadErrorCount = 0;
  let releaseCount = 0;

  function releaseTextureBestEffort(texId) {
    if (texId === undefined || texId === null) return;
    try {
      const releaseFn = textureManager.release;
      if (typeof releaseFn === 'function') releaseFn.call(textureManager, texId);
    } catch (_releaseError) {
      // Best-effort: the entry lifecycle completes regardless; a throwing
      // host release must not mask the pending settle or wedge the entry.
    }
  }

  function releaseTexturePropagating(texId) {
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
      releaseTexturePropagating(prevTexId);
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

        // Guarded read (M829): a createTexture getter flipped to throw
        // after construction settles as a normal load error (state
        // 'error', getError/getStats recorded) instead of escaping run().
        // On a failed read, re-read unguarded inside this try so the
        // getter's own error is the recorded settle.
        texId = withUploadStatePreserved(textureManager, glFallback, () => {
          const createTextureFn = safeCreateTextureRead(textureManager);
          if (createTextureFn === undefined) {
            return textureManager.createTexture(buildTextureOptions(entry, decoded));
          }
          if (typeof createTextureFn !== 'function') {
            throw new TypeError('image-registry.load: textureManager.createTexture is not available');
          }
          return createTextureFn.call(textureManager, buildTextureOptions(entry, decoded));
        });

        if (capturedGeneration !== generation || resources.get(resourceId) !== entry) {
          releaseTextureBestEffort(texId);
          texId = null;
          const staleError = new Error(`image-registry.load: resource "${describeValue(resourceId)}" was released or replaced while loading`);
          staleError.code = STALE_LOAD_CODE;
          staleError.stale = true;
          throw staleError;
        }

        entry.texId = texId;
        entry.state = 'ready';
        entry.error = null;
        return texId;
      } catch (err) {
        // Stale (released/replaced mid-flight) settles count as settled load
        // errors (M692) but are not live entry failures: the captured entry
        // is gone or replaced, so keep them out of entry.error/states.error.
        loadErrorCount += 1;
        if (texId !== null && texId !== undefined) {
          releaseTextureBestEffort(texId);
          texId = null;
        }
        // Normalize falsy thrown values (throw null/undefined/'') so the
        // settled failure stays observable via getError()/getStats() and the
        // error state — catalogued by states.error — reconciles with the
        // errorCodes breakdown (M705). M750: the caller-visible rejection is
        // the same normalized Error (never a falsy settle), matching the
        // uploader's M721 contract; truthy values keep their identity.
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
    entry.promise.catch(() => {});
    return entry.promise;
  }

  function load(resourceId) {
    const entry = resources.get(resourceId);
    if (!entry) {
      // describeValue (M861): an unregistered resource whose id cannot be
      // stringified still rejects asynchronously instead of throwing sync.
      return Promise.reject(new Error(`image-registry.load: unregistered resource "${describeValue(resourceId)}"`));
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
  // waiters join the same cached flight/promise). A FRESH holder must never
  // be handed stale failed state: acquiring a settled-error entry clears
  // the cached rejection and retries the decode, while loadErrors stays
  // cumulative and a healthy ready entry still memoizes.
  function acquire(resourceId) {
    const entry = resources.get(resourceId);
    if (!entry) {
      return Promise.reject(new Error(`image-registry.acquire: unregistered resource "${describeValue(resourceId)}"`));
    }
    entry.holds += 1;
    if (entry.promise) {
      if (entry.state === 'error') {
        // Settled failure: never hand a fresh holder the stale cached
        // rejection — clear it and retry the decode (loadErrors stays
        // cumulative; the live error code tracks the newest settle).
        entry.promise = null;
        return startLoad(entry);
      }
      // In-flight or ready: join the cached flight/promise (no re-decode).
      return entry.promise;
    }
    // No cached flight: start a fresh load (registered entry, or a
    // settled entry whose cache was cleared by a retry).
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
      // Propagating on purpose: a throwing host release leaves the entry
      // fully intact (still held at zero, same texId) so the caller can
      // retry the final eviction — unlike the settle paths above, nothing
      // is in flight here (M750). Restore the drained hold on failure.
      try {
        releaseTexturePropagating(entry.texId);
      } catch (releaseError) {
        entry.holds += 1;
        throw releaseError;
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
    for (const entry of resources.values()) {
      if (entry.texId !== undefined && entry.texId !== null) {
        releaseTextureBestEffort(entry.texId);
        entry.texId = null;
      }
      // M1330: global teardown ignores hold counts — every entry is
      // evicted and any in-flight flight is invalidated via generation.
      entry.holds = 0;
      entry.generation += 1;
    }
    resources.clear();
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
