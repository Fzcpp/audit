// WebGL2 immutable texture manager with upload accounting, bind dedup and refcounts.
// Pure JS, host-agnostic: receives WebGL2 context via options.gl and uses no host globals.
//
// M934: sampling + parameter caching.
// - A `sampling: 'nearest'` hint or an M912 `imageRendering:
//   'pixelated'|'crisp-edges'` keyword on createTexture selects NEAREST for
//   BOTH MAG_FILTER and MIN_FILTER on that texture. Absent hints keep the
//   existing filter (linear default; nearest for rgba32f) — glyph/font
//   atlas textures are created with filter:'linear' and no hint by the
//   assembly texture pipeline, so their LINEAR sampling never regresses.
// - Each texture record caches the texParameteri values actually issued
//   for it (appliedParams, pname -> value, per TEXTURE never per unit).
//   applyTextureParams() re-binds the texture on unit 0 first, then issues
//   only params whose cached value differs: a redundant re-bind with
//   unchanged MIN/MAG/WRAP issues zero texParameteri calls. The cache dies
//   with the record (release/destroy/recreate) and is cleared wholesale by
//   invalidateBindCache()/onContextLost() — a restored context holds fresh
//   GL objects at defaults, so the next re-apply re-issues the full set.

const FALLBACK_GL = Object.freeze({
  TEXTURE_2D: 0x0de1,
  TEXTURE_MIN_FILTER: 0x2801,
  TEXTURE_MAG_FILTER: 0x2800,
  TEXTURE_WRAP_S: 0x2802,
  TEXTURE_WRAP_T: 0x2803,
  NEAREST: 0x2600,
  LINEAR: 0x2601,
  CLAMP_TO_EDGE: 0x812f,
  REPEAT: 0x2900,
  ACTIVE_TEXTURE: 0x84e0,
  UNPACK_ALIGNMENT: 0x0cf5,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_SKIP_ROWS: 0x0cf6,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  TEXTURE_BINDING_2D: 0x8069,
  TEXTURE0: 0x84c0,
  RGBA: 0x1908,
  RGBA8: 0x8058,
  R8: 0x8229,
  RED: 0x1903,
  RGBA32F: 0x8814,
  UNSIGNED_BYTE: 0x1401,
  FLOAT: 0x1406,
});

const FORMAT_SPECS = Object.freeze({
  rgba8: Object.freeze({ bytesPerPixel: 4, internalName: 'RGBA8', formatName: 'RGBA', typeName: 'UNSIGNED_BYTE' }),
  r8: Object.freeze({ bytesPerPixel: 1, internalName: 'R8', formatName: 'RED', typeName: 'UNSIGNED_BYTE' }),
  rgba32f: Object.freeze({ bytesPerPixel: 16, internalName: 'RGBA32F', formatName: 'RGBA', typeName: 'FLOAT' }),
});

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function structuredError(Ctor, code, message, details) {
  const err = new Ctor(message);
  err.code = code;
  if (details) Object.assign(err, details);
  return err;
}

function describeValue(value) {
  // Error-message formatting must never throw on its own: a hostile
  // toString/Symbol.toPrimitive getter would otherwise mask the documented
  // validation error with a raw throw (M861).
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

function safeNumber(value) {
  // Number() coercion invokes valueOf/toString/Symbol.toPrimitive on the
  // returned value; a hostile one throws raw. NaN routes to the documented
  // validation error instead (M861 follow-up).
  try {
    return Number(value);
  } catch (_coerceError) {
    return NaN;
  }
}

function safeLowerString(value) {
  try {
    return String(value).toLowerCase();
  } catch (_coerceError) {
    return null;
  }
}

// M934: M912 image-rendering sampling hint vocabulary ('pixelated' /
// 'crisp-edges' -> nearest, everything else -> linear). A hostile value
// whose string coercion throws degrades to the linear default instead of
// escaping creation (safeLowerString already returns null for it).
function normalizeSamplingHint(value) {
  if (value === undefined || value === null) return null;
  const hint = safeLowerString(value);
  if (hint === 'nearest' || hint === 'pixelated' || hint === 'crisp-edges' || hint === 'crisp_edges') return 'nearest';
  if (hint === 'linear' || hint === 'smooth' || hint === 'auto') return hint === 'linear' ? 'linear' : null;
  return null;
}

// M934/M861: read an optional hint field off create options without ever
// letting a throwing getter escape creation raw — an unreadable hint
// degrades to "no hint" (null), exactly like safeLowerString's null path.
function readHintField(options, name) {
  try {
    return options[name];
  } catch (_readError) {
    return undefined;
  }
}

function requirePositiveInt(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`createTextureManager: ${label} must be a positive integer, got ${describeValue(value)}`);
  }
  return value;
}

function requireNonNegInt(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`createTextureManager: ${label} must be a non-negative integer, got ${describeValue(value)}`);
  }
  return value;
}

function unwrapSource(source) {
  if (isObjectLike(source) && source.__raw !== undefined && source.__raw !== null) {
    return source.__raw;
  }
  return source;
}

function describeDataType(data) {
  if (Array.isArray(data)) return 'Array';
  if (ArrayBuffer.isView(data)) {
    if (data.constructor && typeof data.constructor.name === 'string' && data.constructor.name) {
      return data.constructor.name;
    }
    return 'ArrayBufferView';
  }
  if (data instanceof ArrayBuffer) return 'ArrayBuffer';
  return data === null ? 'null' : typeof data;
}

function asPixelView(data, formatName, label) {
  const wantsFloat = formatName === 'rgba32f';
  const expected = wantsFloat ? 'Float32Array' : 'Uint8Array or Uint8ClampedArray';
  const actual = describeDataType(data);

  if (data instanceof ArrayBuffer) {
    if (wantsFloat) {
      if (data.byteLength % 4 !== 0) {
        throw structuredError(
          RangeError,
          'ERR_AIR_TEXTURE_DATA_LENGTH',
          `createTextureManager: ${label} ArrayBuffer byteLength ${data.byteLength} is not a multiple of 4 for format rgba32f`,
          { format: formatName, expected },
        );
      }
      return new Float32Array(data);
    }
    return new Uint8Array(data);
  }

  if (ArrayBuffer.isView(data)) {
    const compatible = wantsFloat
      ? data instanceof Float32Array
      : (data instanceof Uint8Array || data instanceof Uint8ClampedArray);
    if (compatible) {
      return data;
    }
  }

  throw structuredError(
    TypeError,
    'ERR_AIR_TEXTURE_DATA_TYPE',
    `createTextureManager: ${label} for format ${formatName} must be ${expected}, got ${actual}`,
    { format: formatName, expected, actual },
  );
}

function keyMismatchError(key, field, requested, existing) {
  return structuredError(
    Error,
    'ERR_AIR_TEXTURE_KEY_MISMATCH',
    `createTexture: key "${describeValue(key)}" already exists with ${field}=${describeValue(existing)}; requested ${field}=${describeValue(requested)}`,
    { key, field, requested, existing },
  );
}

export function createTextureManager(options = {}) {
  // Guarded option reads (M861): a throwing options/gl getter must fail with
  // the documented TypeError, not leak the raw getter throw.
  const glOption = isObjectLike(options) ? readOption(options, 'gl') : undefined;
  if (!isObjectLike(options) || !isObjectLike(glOption)) {
    throw new TypeError('createTextureManager: options.gl must be a WebGL2 context or compatible mock');
  }
  const gl = glOption;
  for (const method of ['createTexture', 'texStorage2D', 'texSubImage2D', 'texParameteri', 'bindTexture']) {
    let methodFn;
    try {
      methodFn = gl[method];
    } catch (_methodReadError) {
      methodFn = undefined;
    }
    if (typeof methodFn !== 'function') {
      throw new TypeError(`createTextureManager: gl.${method} must be a function`);
    }
  }

  const maxTextureBytesOption = readOption(options, 'maxTextureBytes');
  if (maxTextureBytesOption === UNREADABLE_OPTION) {
    throw new RangeError('createTextureManager: maxTextureBytes must be a non-negative number');
  }
  const maxTextureBytes = maxTextureBytesOption === undefined || maxTextureBytesOption === null
    ? Infinity
    : safeNumber(maxTextureBytesOption);
  if (Number.isNaN(maxTextureBytes) || maxTextureBytes < 0) {
    throw new RangeError('createTextureManager: maxTextureBytes must be a non-negative number');
  }

  function constOf(name) {
    // A throwing GL constant getter degrades to the fallback constant
    // (M861) instead of escaping construction raw.
    let value;
    try {
      value = gl[name];
    } catch (_constReadError) {
      value = undefined;
    }
    return value !== undefined && value !== null ? value : FALLBACK_GL[name];
  }

  const TEXTURE_2D = constOf('TEXTURE_2D');
  const TEXTURE0 = constOf('TEXTURE0');
  const TEXTURE_MIN_FILTER = constOf('TEXTURE_MIN_FILTER');
  const TEXTURE_MAG_FILTER = constOf('TEXTURE_MAG_FILTER');
  const TEXTURE_WRAP_S = constOf('TEXTURE_WRAP_S');
  const TEXTURE_WRAP_T = constOf('TEXTURE_WRAP_T');
  const NEAREST = constOf('NEAREST');
  const LINEAR = constOf('LINEAR');
  const CLAMP_TO_EDGE = constOf('CLAMP_TO_EDGE');
  const REPEAT = constOf('REPEAT');
  const ACTIVE_TEXTURE = constOf('ACTIVE_TEXTURE');
  const UNPACK_ALIGNMENT = constOf('UNPACK_ALIGNMENT');
  const UNPACK_SKIP_PIXELS = constOf('UNPACK_SKIP_PIXELS');
  const UNPACK_SKIP_ROWS = constOf('UNPACK_SKIP_ROWS');
  const UNPACK_FLIP_Y_WEBGL = constOf('UNPACK_FLIP_Y_WEBGL');
  const UNPACK_PREMULTIPLY_ALPHA_WEBGL = constOf('UNPACK_PREMULTIPLY_ALPHA_WEBGL');
  const TEXTURE_BINDING_2D = constOf('TEXTURE_BINDING_2D');

  const byId = new Map();
  const byKey = new Map();
  const byHandle = new Map();
  let nextTexId = 1;

  let totalTextureBytes = 0;
  let uploadBytesFrame = 0;
  let uploadsFrame = 0;
  let uploadBytesTotal = 0;
  let uploadsTotal = 0;
  let lastBindChanges = 0;
  let totalBindChanges = 0;
  let suppressedBindsFrame = 0;
  let suppressedBindsTotal = 0;
  let texturesCreatedTotal = 0;
  let texturesReleasedTotal = 0;
  let budgetRejectionsTotal = 0;
  let peakTextureBytes = 0;
  // M934: texParameteri accounting. texParameteriIssuedTotal counts every
  // gl.texParameteri call this manager issues; texParameteriSuppressedTotal
  // counts params skipped because the per-texture cache already held the
  // same value for the same pname (redundant re-bind/re-apply).
  let texParameteriIssuedTotal = 0;
  let texParameteriSuppressedTotal = 0;

  // Bind caches are keyed by texture unit; a missing key means the GL binding for
  // that unit is unknown (external code may have bound anything), so the next bind
  // must be issued explicitly.
  const boundHandleByUnit = new Map();
  const boundTexIdByUnit = new Map();
  let primaryBoundTexId = null;
  let lastKnownActiveEnum = null;

  function glMethod(name) {
    // A throwing GL method getter degrades like a missing method (M861):
    // getParameter/activeTexture/pixelStorei are optional in this module.
    try {
      return gl[name];
    } catch (_methodReadError) {
      return undefined;
    }
  }

  function readActiveTextureEnum() {
    const getParameterFn = glMethod('getParameter');
    if (typeof getParameterFn !== 'function') return null;
    if (ACTIVE_TEXTURE === undefined || ACTIVE_TEXTURE === null) return null;
    let value;
    try {
      value = getParameterFn.call(gl, ACTIVE_TEXTURE);
    } catch (err) {
      return null;
    }
    if (typeof value === 'number' && Number.isFinite(value) && value >= TEXTURE0) {
      return value;
    }
    return null;
  }

  // Explicitly selects TEXTURE0 + targetUnit, runs fn while that unit is active,
  // and restores the actual previously active unit on success and on exception.
  function withActiveUnit(targetUnit, fn) {
    const activeTextureFn = glMethod('activeTexture');
    if (typeof activeTextureFn !== 'function') {
      if (targetUnit !== 0) {
        throw structuredError(
          Error,
          'ERR_AIR_TEXTURE_NO_ACTIVE_TEXTURE',
          'createTextureManager: gl.activeTexture is required to bind textures on non-zero units',
          { unit: targetUnit },
        );
      }
      return fn();
    }
    const queried = readActiveTextureEnum();
    const restoreEnum = queried !== null ? queried : lastKnownActiveEnum;
    const targetEnum = TEXTURE0 + targetUnit;
    // A throwing switch to the target unit propagates with no state
    // recorded (fn never ran) and known-active tracking dropped, since
    // the active unit is now unknown (M829). Without this the tracking
    // assignment below was unreachable on throw but a stale non-null
    // value survived, letting a later restore target the wrong unit.
    try {
      activeTextureFn.call(gl, targetEnum);
    } catch (switchError) {
      lastKnownActiveEnum = null;
      throw switchError;
    }
    lastKnownActiveEnum = targetEnum;
    let result;
    let fnError;
    let fnFailed = false;
    try {
      result = fn();
    } catch (err) {
      fnFailed = true;
      fnError = err;
    }
    if (restoreEnum !== null && restoreEnum !== targetEnum) {
      try {
        activeTextureFn.call(gl, restoreEnum);
        lastKnownActiveEnum = restoreEnum;
      } catch (restoreError) {
        // The restore switch failed: the active unit is now unknown, so
        // drop the known-active tracking (the next call re-queries GL)
        // instead of asserting a unit GL may not be on (M800). A throwing
        // restore must never mask the operation's own failure; when the
        // operation succeeded, its result is already recorded in the bind
        // caches, so the restore failure surfaces only alongside a fn
        // failure (where the fn error stays caller-visible).
        lastKnownActiveEnum = null;
        if (!fnFailed) return result;
        throw fnError;
      }
    }
    if (fnFailed) throw fnError;
    return result;
  }

  function isCachedBound(unit, handle) {
    return boundHandleByUnit.has(unit) && Object.is(boundHandleByUnit.get(unit), handle);
  }

  function suppressBind() {
    suppressedBindsFrame += 1;
    suppressedBindsTotal += 1;
  }

  function recordBind(unit, texIdOrNull, handle) {
    boundHandleByUnit.set(unit, handle);
    boundTexIdByUnit.set(unit, texIdOrNull);
    if (unit === 0) {
      primaryBoundTexId = texIdOrNull;
    }
    lastBindChanges += 1;
    totalBindChanges += 1;
  }

  // Requires `unit` to already be the active texture unit (see withActiveUnit).
  // Dedup is cache-only under the manager's own accounting assumption that
  // nothing outside this manager rebinds unit 0 between calls. The renderer
  // and canvas host DO rebind unit 0 directly (every frame draws glyphs and
  // images through TEXTURE_UNIT_MAIN=0 after uploads), so an upload path
  // must not trust the cache alone: it verifies the live GL binding first
  // (M908, see forceBindOnActiveUnit).
  function bindOnActiveUnit(texIdOrNull, handle, unit) {
    if (isCachedBound(unit, handle)) {
      suppressBind();
      return false;
    }
    gl.bindTexture(TEXTURE_2D, handle);
    recordBind(unit, texIdOrNull, handle);
    return true;
  }

  // GL query for the texture currently bound on the active unit. Returns
  // undefined when the answer is unknown (no getParameter, throwing getter,
  // non-numeric result) so callers fall back to an explicit bind.
  function readBoundHandleOnActiveUnit() {
    const getParameterFn = glMethod('getParameter');
    if (typeof getParameterFn !== 'function') return undefined;
    let value;
    try {
      value = getParameterFn.call(gl, TEXTURE_BINDING_2D);
    } catch (_queryError) {
      return undefined;
    }
    // WebGL2 getParameter(TEXTURE_BINDING_2D) returns the texture object or
    // null; mocks may return numbers/undefined, which count as unknown.
    if (value === null || (typeof value === 'object' || typeof value === 'function')) return value;
    return undefined;
  }

  // Upload-path bind (M908): texSubImage2D targets whichever texture is
  // bound on unit 0 at call time, so a stale bind cache (external code
  // rebound unit 0 since the last manager call) would silently upload the
  // new pixels into the wrong texture — e.g. modal CJK glyphs rasterized
  // after the menu frame landing in an image/gradient texture while the
  // atlas texture keeps its stale contents. Verify the live binding via
  // getParameter(TEXTURE_BINDING_2D) and bind explicitly on mismatch or
  // unknown; dedup only when GL confirms our handle is bound.
  function forceBindOnActiveUnit(texIdOrNull, handle, unit) {
    const live = readBoundHandleOnActiveUnit();
    if (live !== undefined && Object.is(live, handle)) {
      if (isCachedBound(unit, handle)) {
        suppressBind();
        return false;
      }
      // GL already has our handle bound but the cache did not know:
      // reconcile the cache without a redundant GL bind.
      boundHandleByUnit.set(unit, handle);
      boundTexIdByUnit.set(unit, texIdOrNull);
      if (unit === 0) primaryBoundTexId = texIdOrNull;
      return false;
    }
    gl.bindTexture(TEXTURE_2D, handle);
    recordBind(unit, texIdOrNull, handle);
    return true;
  }

  function bindHandleOnUnit(texIdOrNull, handle, unit) {
    const targetUnit = unit === undefined ? 0 : unit;
    if (isCachedBound(targetUnit, handle)) {
      suppressBind();
      return false;
    }
    let bound = false;
    withActiveUnit(targetUnit, () => {
      bound = bindOnActiveUnit(texIdOrNull, handle, targetUnit);
    });
    return bound;
  }

  // M934: per-texture texParameteri state cache. A texture record carries
  // `appliedParams` (pname enum -> last value issued for that texture) so a
  // redundant re-bind/re-apply of unchanged MIN/MAG_FILTER + WRAP_S/T never
  // re-issues gl.texParameteri. The cache is per TEXTURE (keyed by handle via
  // the record), never per unit, so params can never leak across units: the
  // caller must bind the target handle on the active unit BEFORE calling
  // applyTextureParams. The cache is invalidated with the record on
  // release/destroy (a recreated texture starts with an empty cache, so its
  // initial params always issue) and cleared wholesale by
  // invalidateBindCache()/onContextLost(), because a restored context has
  // fresh GL objects whose parameters hold GL defaults, not our cached
  // values — re-applying after restore must re-issue.
  function applyTextureParams(rec, desired) {
    // `desired` is a Map pname -> value. Only mismatched/missing entries
    // issue; each issued param updates the record cache.
    let issued = 0;
    for (const [pname, value] of desired) {
      if (rec.appliedParams.has(pname) && Object.is(rec.appliedParams.get(pname), value)) {
        texParameteriSuppressedTotal += 1;
        continue;
      }
      gl.texParameteri(TEXTURE_2D, pname, value);
      texParameteriIssuedTotal += 1;
      issued += 1;
      rec.appliedParams.set(pname, value);
    }
    return issued;
  }

  // Pins the unpack state so uploads never inherit external skip/flip/premultiply
  // state (docs/07 §6.1): skip origin 0, no vertical flip, no premultiply, 1-byte alignment.
  function normalizeUnpackState() {
    // Single guarded read (M861 follow-up): re-reading gl.pixelStorei per
    // pin let a flip-flopping getter escape createTexture/updateSubTexture
    // raw; cache the fn and .call(gl, ...) like activeTexture.
    const pixelStoreiFn = glMethod('pixelStorei');
    if (typeof pixelStoreiFn !== 'function') return;
    if (UNPACK_SKIP_PIXELS !== undefined && UNPACK_SKIP_PIXELS !== null) {
      pixelStoreiFn.call(gl, UNPACK_SKIP_PIXELS, 0);
    }
    if (UNPACK_SKIP_ROWS !== undefined && UNPACK_SKIP_ROWS !== null) {
      pixelStoreiFn.call(gl, UNPACK_SKIP_ROWS, 0);
    }
    if (UNPACK_FLIP_Y_WEBGL !== undefined && UNPACK_FLIP_Y_WEBGL !== null) {
      pixelStoreiFn.call(gl, UNPACK_FLIP_Y_WEBGL, false);
    }
    if (UNPACK_PREMULTIPLY_ALPHA_WEBGL !== undefined && UNPACK_PREMULTIPLY_ALPHA_WEBGL !== null) {
      pixelStoreiFn.call(gl, UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    }
    if (UNPACK_ALIGNMENT !== undefined && UNPACK_ALIGNMENT !== null) {
      pixelStoreiFn.call(gl, UNPACK_ALIGNMENT, 1);
    }
  }

  function resolveRecord(texIdOrKey) {
    if (texIdOrKey === null || texIdOrKey === undefined) return null;
    if (typeof texIdOrKey === 'number') {
      return byId.get(texIdOrKey) || null;
    }
    if (byKey.has(texIdOrKey)) {
      return byId.get(byKey.get(texIdOrKey)) || null;
    }
    if (isObjectLike(texIdOrKey)) {
      // Single guarded read (M861): a throwing texId getter resolves as
      // unknown (has() false, release() no-op) instead of escaping every
      // lookup; reading once also pins flip-flopping getters.
      let embeddedTexId;
      try {
        embeddedTexId = texIdOrKey.texId;
      } catch (_texIdReadError) {
        embeddedTexId = undefined;
      }
      if (embeddedTexId !== undefined && byId.has(embeddedTexId)) {
        return byId.get(embeddedTexId);
      }
      if (byHandle.has(texIdOrKey)) {
        return byId.get(byHandle.get(texIdOrKey));
      }
    }
    return null;
  }

  function requireRecord(texIdOrKey, operation) {
    const rec = resolveRecord(texIdOrKey);
    if (!rec) {
      throw new Error(`createTextureManager.${operation}: unknown texture ${describeValue(texIdOrKey)}`);
    }
    return rec;
  }

  function formatEnumInfo(formatName) {
    const spec = FORMAT_SPECS[formatName];
    return {
      internalFormat: constOf(spec.internalName),
      format: constOf(spec.formatName),
      type: constOf(spec.typeName),
      bytesPerPixel: spec.bytesPerPixel,
    };
  }

  function destroyRecord(rec) {
    if (!byId.has(rec.texId)) return false;
    // Unaccount before the host delete so a throwing gl.deleteTexture can
    // neither wedge the record half-live nor lose the accounting (M774;
    // mirrors the create-failure rollback below).
    byId.delete(rec.texId);
    byHandle.delete(rec.handle);
    if (rec.key !== undefined && rec.key !== null && byKey.get(rec.key) === rec.texId) {
      byKey.delete(rec.key);
    }
    texturesReleasedTotal += 1;
    totalTextureBytes -= rec.byteLength;
    for (const [unit, boundHandle] of Array.from(boundHandleByUnit.entries())) {
      if (Object.is(boundHandle, rec.handle)) {
        boundHandleByUnit.delete(unit);
        boundTexIdByUnit.delete(unit);
        if (unit === 0) {
          primaryBoundTexId = null;
        }
      }
    }
    if (primaryBoundTexId === rec.texId) {
      primaryBoundTexId = null;
    }
    // Single guarded read + cached call (M861 follow-up, mirroring
    // pixelStorei): a flip-flopping deleteTexture getter must not escape
    // release()/destroyAll() raw after accounting already completed.
    const deleteTextureFn = glMethod('deleteTexture');
    if (typeof deleteTextureFn === 'function') {
      deleteTextureFn.call(gl, rec.handle);
    }
    return true;
  }

  const api = {
    createTexture(createOptions = {}) {
      if (!isObjectLike(createOptions)) {
        throw new TypeError('createTexture: options must be an object');
      }
      const key = createOptions.key !== undefined && createOptions.key !== null ? createOptions.key : undefined;
      const width = requirePositiveInt(createOptions.width, 'width');
      const height = requirePositiveInt(createOptions.height, 'height');
      const formatName = createOptions.format === undefined || createOptions.format === null
        ? 'rgba8'
        : safeLowerString(createOptions.format);
      if (!Object.prototype.hasOwnProperty.call(FORMAT_SPECS, formatName)) {
        throw new RangeError(`createTexture: unsupported format "${describeValue(createOptions.format)}" (expected rgba8, r8 or rgba32f)`);
      }
      const enums = formatEnumInfo(formatName);

      let filterName = createOptions.filter === undefined || createOptions.filter === null
        ? (formatName === 'rgba32f' ? 'nearest' : 'linear')
        : safeLowerString(createOptions.filter);
      if (filterName !== 'linear' && filterName !== 'nearest') {
        throw new RangeError(`createTexture: unsupported filter "${describeValue(createOptions.filter)}" (expected linear or nearest)`);
      }
      // M934: explicit M912 sampling hints win over the filter field when
      // they ask for nearest filtering: a `sampling: 'nearest'` / `filter`
      // already nearest, or an `imageRendering: 'pixelated'|'crisp-edges'`
      // keyword (the M912 render-plan payload fields), selects NEAREST for
      // BOTH MAG and MIN below. Read sampling first, then imageRendering;
      // neither overrides an explicit non-nearest `filter` unless the hint
      // itself is nearest — i.e. nearest wins, linear hints never downgrade
      // an explicit nearest filter. Direct glyph/font atlas callers build
      // their textures through the assembly texture pipeline with
      // filter:'linear' and no sampling hint, so they keep LINEAR (M934
      // regression guard in getTextureInfo / the sampling test suite).
      const samplingHint = normalizeSamplingHint(readHintField(createOptions, 'sampling'));
      const renderingHint = samplingHint === null
        ? normalizeSamplingHint(readHintField(createOptions, 'imageRendering'))
        : null;
      if (samplingHint === 'nearest' || renderingHint === 'nearest') {
        filterName = 'nearest';
      }
      const wrapName = createOptions.wrap === undefined || createOptions.wrap === null
        ? 'clamp'
        : safeLowerString(createOptions.wrap);
      if (wrapName !== 'clamp' && wrapName !== 'repeat') {
        throw new RangeError(`createTexture: unsupported wrap "${describeValue(createOptions.wrap)}" (expected clamp or repeat)`);
      }

      if (key !== undefined && byKey.has(key)) {
        const existing = byId.get(byKey.get(key));
        if (existing) {
          if (existing.width !== width) {
            throw keyMismatchError(key, 'width', width, existing.width);
          }
          if (existing.height !== height) {
            throw keyMismatchError(key, 'height', height, existing.height);
          }
          if (existing.format !== formatName) {
            throw keyMismatchError(key, 'format', formatName, existing.format);
          }
          if (existing.filter !== filterName) {
            throw keyMismatchError(key, 'filter', filterName, existing.filter);
          }
          // M934: a keyed re-create whose sampling hint resolves to a
          // different effective filter than the stored one is a mismatch
          // too (existing.filter already reflects any hint applied at
          // creation); the same key with the same effective filter is an
          // idempotent refcount hit below.
          if (existing.sampling !== filterName) {
            throw keyMismatchError(key, 'sampling', filterName, existing.sampling);
          }
          if (existing.wrap !== wrapName) {
            throw keyMismatchError(key, 'wrap', wrapName, existing.wrap);
          }
          existing.refCount += 1;
          return existing.texId;
        }
        byKey.delete(key);
      }

      const byteLength = width * height * enums.bytesPerPixel;
      if (totalTextureBytes + byteLength > maxTextureBytes) {
        budgetRejectionsTotal += 1;
        throw new RangeError(
          `createTexture: texture budget exceeded (${totalTextureBytes} + ${byteLength} > ${maxTextureBytes} bytes)`,
        );
      }

      const hasData = createOptions.data !== undefined && createOptions.data !== null;
      const hasSource = !hasData && createOptions.source !== undefined && createOptions.source !== null;
      let pixels = null;
      let nativeSource = null;
      if (hasData) {
        pixels = asPixelView(createOptions.data, formatName, 'data');
        if (pixels.byteLength < byteLength) {
          throw new RangeError(`createTexture: data byteLength ${pixels.byteLength} is smaller than required ${byteLength}`);
        }
      } else if (hasSource) {
        nativeSource = unwrapSource(createOptions.source);
      }

      // A throwing gl.createTexture (M829) propagates as the operation
      // failure with no accounting recorded and none to roll back,
      // mirroring the empty-handle guard below.
      const handle = gl.createTexture();
      if (!handle) {
        throw new Error('createTexture: gl.createTexture returned no texture handle');
      }

      const minFilter = filterName === 'nearest' ? NEAREST : LINEAR;
      const magFilter = filterName === 'nearest' ? NEAREST : LINEAR;
      const wrapMode = wrapName === 'repeat' ? REPEAT : CLAMP_TO_EDGE;
      // M934: per-texture param cache for the fresh handle; starts empty so
      // the initial MIN/MAG + WRAP set always issues exactly once.
      const pendingRec = { appliedParams: new Map() };
      const desiredParams = new Map([
        [TEXTURE_MIN_FILTER, minFilter],
        [TEXTURE_MAG_FILTER, magFilter],
        [TEXTURE_WRAP_S, wrapMode],
        [TEXTURE_WRAP_T, wrapMode],
      ]);

      try {
        withActiveUnit(0, () => {
          // M908: a fresh handle is never the live binding, but verify the
          // same way as updateSubTexture so a hostile/echoing getParameter
          // can never suppress the storage bind this texture needs.
          forceBindOnActiveUnit(null, handle, 0);
          gl.texStorage2D(TEXTURE_2D, 1, enums.internalFormat, width, height);
          // M934: this texture is bound on unit 0 right now (post-bind), so
          // the cached param apply can never leak onto another unit/texture.
          applyTextureParams(pendingRec, desiredParams);

          if (hasData) {
            normalizeUnpackState();
            gl.texSubImage2D(TEXTURE_2D, 0, 0, 0, width, height, enums.format, enums.type, pixels);
            uploadBytesFrame += byteLength;
            uploadBytesTotal += byteLength;
            uploadsFrame += 1;
            uploadsTotal += 1;
          } else if (hasSource) {
            normalizeUnpackState();
            gl.texSubImage2D(TEXTURE_2D, 0, 0, 0, enums.format, enums.type, nativeSource);
            uploadBytesFrame += byteLength;
            uploadBytesTotal += byteLength;
            uploadsFrame += 1;
            uploadsTotal += 1;
          }
        });
      } catch (err) {
        for (const [unit, boundHandle] of Array.from(boundHandleByUnit.entries())) {
          if (Object.is(boundHandle, handle)) {
            boundHandleByUnit.delete(unit);
            boundTexIdByUnit.delete(unit);
            if (unit === 0) {
              primaryBoundTexId = null;
            }
          }
        }
        const rollbackDeleteFn = glMethod('deleteTexture');
        if (typeof rollbackDeleteFn === 'function') {
          try {
            rollbackDeleteFn.call(gl, handle);
          } catch (_deleteError) {
            // Best-effort rollback: the original upload error stays the
            // caller-visible failure (M774).
          }
        }
        throw err;
      }

      const texId = nextTexId;
      nextTexId += 1;
      const rec = {
        texId,
        handle,
        key,
        width,
        height,
        format: formatName,
        filter: filterName,
        // M934: effective sampling after hint resolution (mirrors filter;
        // glyph/font atlases created without a hint stay 'linear').
        sampling: filterName,
        wrap: wrapName,
        // M934: cache of texParameteri values actually issued for THIS
        // texture (pname -> value); transferred from pendingRec.
        appliedParams: pendingRec.appliedParams,
        internalFormat: enums.internalFormat,
        glFormat: enums.format,
        type: enums.type,
        bytesPerPixel: enums.bytesPerPixel,
        byteLength,
        refCount: 1,
      };
      byId.set(texId, rec);
      byHandle.set(handle, texId);
      if (key !== undefined) byKey.set(key, texId);
      if (isCachedBound(0, handle)) {
        boundTexIdByUnit.set(0, texId);
        primaryBoundTexId = texId;
      }
      totalTextureBytes += byteLength;
      texturesCreatedTotal += 1;
      if (totalTextureBytes > peakTextureBytes) peakTextureBytes = totalTextureBytes;
      return texId;
    },

    acquire(texIdOrKeyOrOptions) {
      // Guarded classification read (M861): a throwing texId/width getter
      // routes to the record lookup (unknown texture) instead of escaping.
      if (isObjectLike(texIdOrKeyOrOptions)) {
        const embeddedTexId = readOption(texIdOrKeyOrOptions, 'texId');
        const embeddedWidth = embeddedTexId === UNREADABLE_OPTION
          ? UNREADABLE_OPTION
          : readOption(texIdOrKeyOrOptions, 'width');
        if (embeddedTexId === undefined && embeddedWidth !== undefined && embeddedWidth !== UNREADABLE_OPTION) {
          return api.createTexture(texIdOrKeyOrOptions);
        }
      }
      const rec = requireRecord(texIdOrKeyOrOptions, 'acquire');
      rec.refCount += 1;
      return rec.texId;
    },

    release(texIdOrKey) {
      const rec = resolveRecord(texIdOrKey);
      if (!rec) return false;
      if (rec.refCount > 1) {
        rec.refCount -= 1;
        return false;
      }
      rec.refCount = 0;
      return destroyRecord(rec);
    },

    has(texIdOrKey) {
      return resolveRecord(texIdOrKey) !== null;
    },

    getTextureHandle(texIdOrKey) {
      return requireRecord(texIdOrKey, 'getTextureHandle').handle;
    },

    getHandle(texIdOrKey) {
      return requireRecord(texIdOrKey, 'getHandle').handle;
    },

    getTextureInfo(texIdOrKey) {
      const rec = requireRecord(texIdOrKey, 'getTextureInfo');
      return {
        texId: rec.texId,
        key: rec.key,
        width: rec.width,
        height: rec.height,
        format: rec.format,
        filter: rec.filter,
        // M934: effective sampling ('nearest' for pixelated hint textures,
        // 'linear' for defaults and every glyph/font atlas).
        sampling: rec.sampling,
        wrap: rec.wrap,
        refCount: rec.refCount,
        byteLength: rec.byteLength,
      };
    },

    // M934: re-apply a texture's stored MIN/MAG/Wrap params through the
    // per-texture cache. Binds the texture on unit 0 first (inside
    // withActiveUnit, so params can never leak to another unit's texture),
    // then issues only the params whose cached value differs — a redundant
    // re-bind with unchanged params issues zero texParameteri calls. After
    // a context loss the cache is empty, so the first re-apply re-issues
    // the full set. Returns { issued, suppressed } for this call.
    applyTextureParams(texIdOrKey) {
      const rec = requireRecord(texIdOrKey, 'applyTextureParams');
      const minFilter = rec.filter === 'nearest' ? NEAREST : LINEAR;
      const magFilter = rec.filter === 'nearest' ? NEAREST : LINEAR;
      const wrapMode = rec.wrap === 'repeat' ? REPEAT : CLAMP_TO_EDGE;
      const desired = new Map([
        [TEXTURE_MIN_FILTER, minFilter],
        [TEXTURE_MAG_FILTER, magFilter],
        [TEXTURE_WRAP_S, wrapMode],
        [TEXTURE_WRAP_T, wrapMode],
      ]);
      const issuedBefore = texParameteriIssuedTotal;
      const suppressedBefore = texParameteriSuppressedTotal;
      withActiveUnit(0, () => {
        forceBindOnActiveUnit(rec.texId, rec.handle, 0);
        applyTextureParams(rec, desired);
      });
      return {
        issued: texParameteriIssuedTotal - issuedBefore,
        suppressed: texParameteriSuppressedTotal - suppressedBefore,
      };
    },

    bindTexture(texIdOrNull, unit) {
      const targetUnit = unit === undefined ? 0 : requireNonNegInt(unit, 'unit');
      if (texIdOrNull === null || texIdOrNull === undefined) {
        return bindHandleOnUnit(null, null, targetUnit);
      }
      const rec = requireRecord(texIdOrNull, 'bindTexture');
      return bindHandleOnUnit(rec.texId, rec.handle, targetUnit);
    },

    updateSubTexture(texIdOrKey, update = {}) {
      if (!isObjectLike(update)) {
        throw new TypeError('updateSubTexture: update must be an object');
      }
      const rec = requireRecord(texIdOrKey, 'updateSubTexture');
      const x = requireNonNegInt(update.x === undefined ? 0 : update.x, 'x');
      const y = requireNonNegInt(update.y === undefined ? 0 : update.y, 'y');
      const width = requirePositiveInt(update.width, 'width');
      const height = requirePositiveInt(update.height, 'height');
      if (x + width > rec.width || y + height > rec.height) {
        throw new RangeError(
          `updateSubTexture: region (${x}, ${y}, ${width}, ${height}) exceeds texture size ${rec.width}x${rec.height}`,
        );
      }

      const byteLength = width * height * rec.bytesPerPixel;
      const hasPixels = update.data !== undefined && update.data !== null;
      const hasSource = !hasPixels && update.source !== undefined && update.source !== null;
      if (!hasPixels && !hasSource) {
        throw new TypeError('updateSubTexture: data (tightly packed pixels) or source is required');
      }

      let pixels = null;
      let nativeSource = null;
      if (hasPixels) {
        pixels = asPixelView(update.data, rec.format, 'data');
        if (pixels.byteLength < byteLength) {
          throw new RangeError(`updateSubTexture: data byteLength ${pixels.byteLength} is smaller than required ${byteLength}`);
        }
      } else {
        nativeSource = unwrapSource(update.source);
      }

      withActiveUnit(0, () => {
        // M908: never trust the dedup cache alone here. The renderer rebinds
        // unit 0 directly every frame (TEXTURE_UNIT_MAIN), so after external
        // binds the cache can claim our handle is bound while GL targets a
        // different texture; texSubImage2D would then upload new glyph
        // pixels into the wrong texture and the atlas stays blank.
        forceBindOnActiveUnit(rec.texId, rec.handle, 0);
        normalizeUnpackState();
        if (hasPixels) {
          gl.texSubImage2D(TEXTURE_2D, 0, x, y, width, height, rec.glFormat, rec.type, pixels);
        } else {
          gl.texSubImage2D(TEXTURE_2D, 0, x, y, width, height, rec.glFormat, rec.type, nativeSource);
        }
        uploadBytesFrame += byteLength;
        uploadBytesTotal += byteLength;
        uploadsFrame += 1;
        uploadsTotal += 1;
      });
      return byteLength;
    },

    invalidateBindCache() {
      boundHandleByUnit.clear();
      boundTexIdByUnit.clear();
      primaryBoundTexId = null;
      lastKnownActiveEnum = null;
      // M934: a bind-cache invalidation is also the context-loss /
      // context-restore boundary callers already use (texture-presenter
      // calls it around external binds). A restored context holds fresh GL
      // texture objects at GL defaults, so every per-texture param cache
      // must reset here — otherwise a later re-apply would wrongly
      // suppress params the new context never received.
      for (const rec of byId.values()) {
        rec.appliedParams.clear();
      }
    },

    // M934: explicit context-loss notification. Drops the bind caches and
    // every per-texture param cache (the GL objects are gone); the next
    // applyTextureParams / createTexture re-issues the full param set on
    // the restored context. Safe to call redundantly (idempotent).
    onContextLost() {
      api.invalidateBindCache();
      return api.getStats();
    },

    resetFrameCounters() {
      uploadBytesFrame = 0;
      uploadsFrame = 0;
      lastBindChanges = 0;
      suppressedBindsFrame = 0;
      return api.getStats();
    },

    getStats() {
      return {
        textures: byId.size,
        boundTexId: primaryBoundTexId,
        uploadBytes: uploadBytesFrame,
        totalTextureBytes,
        uploads: uploadsFrame,
        lastBindChanges,
      };
    },

    getCumulativeStats() {
      return {
        uploadBytes: uploadBytesTotal,
        uploads: uploadsTotal,
        bindChanges: totalBindChanges,
        suppressedBinds: suppressedBindsTotal,
        suppressedBindsFrame,
        created: texturesCreatedTotal,
        released: texturesReleasedTotal,
        budgetRejections: budgetRejectionsTotal,
        peakTextureBytes,
        texParameteriIssued: texParameteriIssuedTotal,
        texParameteriSuppressed: texParameteriSuppressedTotal,
      };
    },

    // Live budget/headroom view; separate from getStats() and getCumulativeStats()
    // whose key sets are pinned by existing contract tests.
    getBudgetStats() {
      return {
        textures: byId.size,
        totalTextureBytes,
        maxTextureBytes,
        remainingTextureBytes: Number.isFinite(maxTextureBytes)
          ? Math.max(0, maxTextureBytes - totalTextureBytes)
          : Infinity,
        peakTextureBytes,
        budgetRejections: budgetRejectionsTotal,
      };
    },

    // Additive per-format footprint and refcount histogram of live textures;
    // separate from getStats()/getCumulativeStats()/getBudgetStats() whose key
    // sets are pinned by existing contract tests.
    getFormatStats() {
      const formats = {};
      for (const name of Object.keys(FORMAT_SPECS)) {
        formats[name] = { textures: 0, bytes: 0 };
      }
      const refCounts = {};
      for (const rec of byId.values()) {
        const bucket = formats[rec.format];
        bucket.textures += 1;
        bucket.bytes += rec.byteLength;
        const key = String(rec.refCount);
        refCounts[key] = (refCounts[key] || 0) + 1;
      }
      return {
        textures: byId.size,
        totalTextureBytes,
        formats,
        refCounts,
      };
    },

    destroyAll() {
      // A throwing host delete must not skip the remaining records (M774);
      // every record is unaccounted before its delete, so rethrow the first
      // failure only after the sweep completes.
      let firstError;
      let hasError = false;
      for (const rec of Array.from(byId.values())) {
        try {
          destroyRecord(rec);
        } catch (err) {
          if (!hasError) {
            hasError = true;
            firstError = err;
          }
        }
      }
      boundHandleByUnit.clear();
      boundTexIdByUnit.clear();
      primaryBoundTexId = null;
      lastKnownActiveEnum = null;
      if (hasError) throw firstError;
    },
  };

  return api;
}
