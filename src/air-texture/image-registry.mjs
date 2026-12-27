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
  // M934: M912 sampling hints. A decoded result or the registered entry
  // carrying sampling:'nearest' / imageRendering:'pixelated'|'crisp-edges'
  // (or an explicit filter:'nearest' on the decoded result) forwards the
  // hint so the texture manager selects NEAREST for BOTH filters. Plain
  // entries without hints keep their registered/default LINEAR filtering,
  // which is what every glyph/font atlas path relies on.
  const wantsNearest = (value) => {
    if (typeof value !== 'string') return false;
    const hint = value.trim().toLowerCase();
    return hint === 'nearest' || hint === 'pixelated' || hint === 'crisp-edges' || hint === 'crisp_edges';
  };
  const decodedHint = decoded && isObjectLike(decoded);
  const entryHint = entry.sampling !== undefined
    ? entry.sampling
    : (entry.imageRendering !== undefined ? entry.imageRendering : undefined);
  if (wantsNearest(decodedHint ? decoded.sampling : undefined)
    || wantsNearest(decodedHint ? decoded.imageRendering : undefined)
    || wantsNearest(decodedHint ? decoded.filter : undefined)
    || wantsNearest(entryHint)) {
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

function safeCreateTextureRead(manager) {
  try {
    return manager ? manager.createTexture : undefined;
  } catch (_createReadError) {
    return undefined;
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
    const hasBytes = bytes !== undefined && bytes !== null;
    const hasSource = source !== undefined && source !== null;
    if (!hasBytes && !hasSource) {
      throw new TypeError('registerResource: descriptor must provide bytes or source');
    }

    const prev = resources.get(resourceId);
    const prevTexId = prev && prev.texId !== undefined && prev.texId !== null ? prev.texId : null;
    if (prev) {
      // Bump so an in-flight load of prev cannot settle ready onto the
      // displaced entry after replacement below.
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
      sampling,
      imageRendering,
      state: 'registered',
      error: null,
      texId: null,
      promise: null,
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
        const createTextureFn = safeCreateTextureRead(textureManager);
        if (createTextureFn === undefined) {
          texId = textureManager.createTexture(buildTextureOptions(entry, decoded));
        } else if (typeof createTextureFn !== 'function') {
          throw new TypeError('image-registry.load: textureManager.createTexture is not available');
        } else {
          texId = createTextureFn.call(textureManager, buildTextureOptions(entry, decoded));
        }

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

  function release(resourceId) {
    const entry = resources.get(resourceId);
    if (!entry) return false;
    if (entry.texId !== undefined && entry.texId !== null) {
      // Propagating on purpose: a throwing host release leaves the entry
      // fully intact (still ready, same texId) so the caller can retry —
      // unlike the settle paths above, nothing is in flight here (M750).
      releaseTexturePropagating(entry.texId);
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
      entry.generation += 1;
    }
    resources.clear();
  }

  return {
    registerResource,
    load,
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
      return {
        resources: resources.size,
        states,
        loads: loadCount,
        loadErrors: loadErrorCount,
        releases: releaseCount,
        errorCodes: Object.fromEntries(errorCodeCounts),
      };
    },
  };
}
