// WebGL2 immutable texture manager with upload accounting, bind dedup and refcounts.
// Pure JS, host-agnostic: receives WebGL2 context via options.gl and uses no host globals.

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

function requirePositiveInt(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`createTextureManager: ${label} must be a positive integer, got ${String(value)}`);
  }
  return value;
}

function requireNonNegInt(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`createTextureManager: ${label} must be a non-negative integer, got ${String(value)}`);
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
    `createTexture: key "${String(key)}" already exists with ${field}=${String(existing)}; requested ${field}=${String(requested)}`,
    { key, field, requested, existing },
  );
}

export function createTextureManager(options = {}) {
  if (!isObjectLike(options) || !isObjectLike(options.gl)) {
    throw new TypeError('createTextureManager: options.gl must be a WebGL2 context or compatible mock');
  }
  const gl = options.gl;
  for (const method of ['createTexture', 'texStorage2D', 'texSubImage2D', 'texParameteri', 'bindTexture']) {
    if (typeof gl[method] !== 'function') {
      throw new TypeError(`createTextureManager: gl.${method} must be a function`);
    }
  }

  const maxTextureBytes = options.maxTextureBytes === undefined || options.maxTextureBytes === null
    ? Infinity
    : Number(options.maxTextureBytes);
  if (Number.isNaN(maxTextureBytes) || maxTextureBytes < 0) {
    throw new RangeError('createTextureManager: maxTextureBytes must be a non-negative number');
  }

  function constOf(name) {
    const value = gl[name];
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

  // Bind caches are keyed by texture unit; a missing key means the GL binding for
  // that unit is unknown (external code may have bound anything), so the next bind
  // must be issued explicitly.
  const boundHandleByUnit = new Map();
  const boundTexIdByUnit = new Map();
  let primaryBoundTexId = null;
  let lastKnownActiveEnum = null;

  function readActiveTextureEnum() {
    if (typeof gl.getParameter !== 'function') return null;
    if (ACTIVE_TEXTURE === undefined || ACTIVE_TEXTURE === null) return null;
    let value;
    try {
      value = gl.getParameter(ACTIVE_TEXTURE);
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
    if (typeof gl.activeTexture !== 'function') {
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
      gl.activeTexture(targetEnum);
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
        gl.activeTexture(restoreEnum);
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
  function bindOnActiveUnit(texIdOrNull, handle, unit) {
    if (isCachedBound(unit, handle)) {
      suppressBind();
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

  // Pins the unpack state so uploads never inherit external skip/flip/premultiply
  // state (docs/07 §6.1): skip origin 0, no vertical flip, no premultiply, 1-byte alignment.
  function normalizeUnpackState() {
    if (typeof gl.pixelStorei !== 'function') return;
    if (UNPACK_SKIP_PIXELS !== undefined && UNPACK_SKIP_PIXELS !== null) {
      gl.pixelStorei(UNPACK_SKIP_PIXELS, 0);
    }
    if (UNPACK_SKIP_ROWS !== undefined && UNPACK_SKIP_ROWS !== null) {
      gl.pixelStorei(UNPACK_SKIP_ROWS, 0);
    }
    if (UNPACK_FLIP_Y_WEBGL !== undefined && UNPACK_FLIP_Y_WEBGL !== null) {
      gl.pixelStorei(UNPACK_FLIP_Y_WEBGL, false);
    }
    if (UNPACK_PREMULTIPLY_ALPHA_WEBGL !== undefined && UNPACK_PREMULTIPLY_ALPHA_WEBGL !== null) {
      gl.pixelStorei(UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    }
    if (UNPACK_ALIGNMENT !== undefined && UNPACK_ALIGNMENT !== null) {
      gl.pixelStorei(UNPACK_ALIGNMENT, 1);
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
      if (texIdOrKey.texId !== undefined && byId.has(texIdOrKey.texId)) {
        return byId.get(texIdOrKey.texId);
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
      throw new Error(`createTextureManager.${operation}: unknown texture ${String(texIdOrKey)}`);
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
    if (typeof gl.deleteTexture === 'function') {
      gl.deleteTexture(rec.handle);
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
        : String(createOptions.format).toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(FORMAT_SPECS, formatName)) {
        throw new RangeError(`createTexture: unsupported format "${String(createOptions.format)}" (expected rgba8, r8 or rgba32f)`);
      }
      const enums = formatEnumInfo(formatName);

      const filterName = createOptions.filter === undefined || createOptions.filter === null
        ? (formatName === 'rgba32f' ? 'nearest' : 'linear')
        : String(createOptions.filter).toLowerCase();
      if (filterName !== 'linear' && filterName !== 'nearest') {
        throw new RangeError(`createTexture: unsupported filter "${String(createOptions.filter)}" (expected linear or nearest)`);
      }
      const wrapName = createOptions.wrap === undefined || createOptions.wrap === null
        ? 'clamp'
        : String(createOptions.wrap).toLowerCase();
      if (wrapName !== 'clamp' && wrapName !== 'repeat') {
        throw new RangeError(`createTexture: unsupported wrap "${String(createOptions.wrap)}" (expected clamp or repeat)`);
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

      try {
        withActiveUnit(0, () => {
          bindOnActiveUnit(null, handle, 0);
          gl.texStorage2D(TEXTURE_2D, 1, enums.internalFormat, width, height);
          gl.texParameteri(TEXTURE_2D, TEXTURE_MIN_FILTER, minFilter);
          gl.texParameteri(TEXTURE_2D, TEXTURE_MAG_FILTER, magFilter);
          gl.texParameteri(TEXTURE_2D, TEXTURE_WRAP_S, wrapMode);
          gl.texParameteri(TEXTURE_2D, TEXTURE_WRAP_T, wrapMode);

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
        if (typeof gl.deleteTexture === 'function') {
          try {
            gl.deleteTexture(handle);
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
        wrap: wrapName,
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
      if (isObjectLike(texIdOrKeyOrOptions) && texIdOrKeyOrOptions.texId === undefined && texIdOrKeyOrOptions.width !== undefined) {
        return api.createTexture(texIdOrKeyOrOptions);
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
        wrap: rec.wrap,
        refCount: rec.refCount,
        byteLength: rec.byteLength,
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
        bindOnActiveUnit(rec.texId, rec.handle, 0);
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
