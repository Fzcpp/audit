/**
 * Inline `<svg>` resource integration for the AIR1 runtime assembly (M821).
 *
 * Assembly-only hosts (no `air-web-boot` boot plan path) previously emitted
 * zero SVG quads: `air-runtime`'s render plan consumes inline `<svg>` nodes
 * only through a node -> resource-key bridge plus a `resourceMap` entry
 * (M764), and boot owned both. This module wires the same contract for
 * `createAir1RuntimeAssembly` hosts:
 *
 *   - `createSvgResourceRegistry({ doc, decodeImage, resolveStyle })` scans
 *     the assembly doc (the vnodes themselves — no live-node pairing) and
 *     registers one lazily-decoded entry per `<svg>`; scanning only
 *     registers `pending` entries.
 *   - `ensureSvgResources()` decodes every pending entry (bounded by the
 *     optional `options.svg.decodeTimeoutMs` when configured, via an
 *     injected timer service — this module never touches host globals) and
 *     uploads each decoded bitmap through the assembly texture
 *     pipeline under a reserved page from `SVG_PAGE_BASE` (clear of glyph
 *     atlas pages at 0.. and descriptor-image pages at `IMAGE_PAGE_BASE`).
 *     The uploaded page is stamped onto the registry entry/resource as
 *     `textureRef`/`page`, exactly like the boot `prepareResourceForRuntime`
 *     path.
 *   - the merged render-plan `resourceMap` carries every ready entry under
 *     its registry key, and the map itself carries a non-enumerable
 *     `svgResourceOf(node)` bridge (registry entry key or null) that the
 *     render plan checks before any registry-shaped input. Explicit caller
 *     `options.svgResourceOf` / `getSvgResource` / `svgRegistry` inputs and
 *     caller `resourceMap` entries win over the assembly wiring.
 *
 * Raster size contract (M1374): the registry entry width/height (and the
 * decode request) come from `svgIntrinsicSizeOf` — explicit width/height
 * attributes win, a single authored axis rescales through the viewBox
 * aspect, otherwise the viewBox size — upscaled (never downscaled) to a
 * definite CSS-pixel display width (`svgCssWidthPxOf`, via the style
 * resolver or inline style) when larger. A node with neither size source
 * fails closed with BAD_DIMENSIONS instead of a 0x0 raster. The initial
 * registry dpr is `options.svg.dpr` when configured, else the assembly
 * viewport dpr, else 1.
 *
 * Frames are held (`reason: 'svg-pending'`, like images) while decodes are
 * in flight; a texture upload or registry sync failure throws
 * `AirAssemblyError(SVG_DECODE_FAILED)` with cause, and decode failures
 * fail `load()` closed (`ok: false` and `failure()` reporting
 * `AirAssemblyError(SVG_DECODE_FAILED)` with cause). `options.svg === false` (or an explicit caller bridge without
 * `options.svgResources: true`) keeps the legacy bridge-less behaviour:
 * no registry is created and plans stay byte-identical.
 *
 * The assembly doc's own dirty queue drives invalidation: the registry
 * subscribes to `doc.onDirtyBatch` when present, and `syncSvgResources()`
 * (called on every frame entry) refreshes newly appeared / detached /
 * mutated svg subtrees, re-ensures new pending entries, and re-merges the
 * resource map. Boot hosts never take this path (`air-web-boot` owns its
 * live-document registry); they simply do not pass `options.svg` here.
 *
 * P3SVGRES: per-frame reconciliation is deduplicated. loadSummary() (run on
 * every sync()) serves parsed entry descriptors from a bounded per-loader
 * cache (128 fingerprints, LRU) keyed by the registry entry set — node token,
 * raster size, resolved root color/fill, markup version and live status — so
 * an unchanged frame reuses frozen descriptor records while a changed SVG or
 * currentColor mints a distinct fingerprint. Merge pruning only tracks the
 * svg keys this loader published, and ensureResources() skips allocation
 * when no entry is pending.
 *
 * Pure JS, browser-safe: no Node builtins, no host globals.
 */

import { createSvgResourceRegistry } from '../air-svg/registry.mjs';
import { getConfiguredSvgCore } from '../air-svg/svg-core-adapter.mjs';
import {
  INLINE_CORE_REQUIRED_EXPORTS,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../air-vnode/inline-core-adapter.mjs';
import { AIR_ASSEMBLY_ERROR, airAssemblyError, errorMessage } from './errors.mjs';

function inlineCoreExportsComplete(exportsObj) {
  if (!exportsObj || typeof exportsObj !== 'object') return false;
  for (const name of INLINE_CORE_REQUIRED_EXPORTS) {
    let value;
    try {
      value = exportsObj[name];
    } catch (err) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
        `createAir1RuntimeAssembly: inline core export ${name} read failed: ${errorMessage(err)}`,
        { cause: err },
      );
    }
    if (typeof value !== 'function') return false;
  }
  return true;
}

export { AIR_ASSEMBLY_ERROR };

/** Reserved page-id base for decoded inline-svg textures (glyph pages 0.., descriptor images 65536+). */
export const SVG_PAGE_BASE = 0x20000;

// P3SVGRES: upper bound for the per-loader parsed descriptor cache. Every
// frame entry runs loadSummary(); svg content or currentColor churn that
// mints new registry entries must not grow the cache without bound.
const DESCRIPTOR_CACHE_LIMIT = 128;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Normalize `options.svg` into a frozen config, or `null` when inline-svg
 * wiring is disabled. Accepted shapes:
 *   - `undefined`/`null`: enabled with defaults (assembly-only default).
 *   - `false`: disabled (legacy bridge-less plans).
 *   - `true`: enabled with defaults.
 *   - object `{ maxEntries?, dpr?, decodeTimeoutMs?, timers?, decodeImage? }`.
 * Throws AirAssemblyError(INVALID_OPTIONS) on malformed input.
 */
export function normalizeSvgOptions(value) {
  if (value === false) return null;
  if (value === undefined || value === null || value === true) {
    return Object.freeze({ maxEntries: undefined, dpr: undefined, decodeTimeoutMs: undefined, decodeImage: null, timers: null });
  }
  if (!isPlainObject(value)) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'createAir1RuntimeAssembly: options.svg must be true, false, or a plain object',
    );
  }
  if (value.decodeImage !== undefined && value.decodeImage !== null && typeof value.decodeImage !== 'function') {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'createAir1RuntimeAssembly: options.svg.decodeImage must be a function',
    );
  }
  if (value.maxEntries !== undefined && value.maxEntries !== null
    && (!Number.isInteger(Number(value.maxEntries)) || Number(value.maxEntries) <= 0)) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'createAir1RuntimeAssembly: options.svg.maxEntries must be a positive integer',
    );
  }
  if (value.dpr !== undefined && value.dpr !== null
    && (!(Number(value.dpr) > 0) || !Number.isFinite(Number(value.dpr)))) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'createAir1RuntimeAssembly: options.svg.dpr must be a positive number',
    );
  }
  if (value.decodeTimeoutMs !== undefined && value.decodeTimeoutMs !== null
    && value.decodeTimeoutMs !== Infinity
    && (!(Number(value.decodeTimeoutMs) >= 0) || !Number.isFinite(Number(value.decodeTimeoutMs)))) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'createAir1RuntimeAssembly: options.svg.decodeTimeoutMs must be a non-negative number or Infinity',
    );
  }
  if (value.timers !== undefined && value.timers !== null
    && (typeof value.timers !== 'object' || typeof value.timers.setTimeout !== 'function')) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'createAir1RuntimeAssembly: options.svg.timers.setTimeout must be a function',
    );
  }
  const timeout = value.decodeTimeoutMs === undefined || value.decodeTimeoutMs === null
    ? undefined
    : value.decodeTimeoutMs;
  return Object.freeze({
    maxEntries: value.maxEntries === undefined || value.maxEntries === null ? undefined : Number(value.maxEntries),
    dpr: value.dpr === undefined || value.dpr === null ? undefined : Number(value.dpr),
    decodeTimeoutMs: timeout === Infinity ? undefined : timeout,
    decodeImage: typeof value.decodeImage === 'function' ? value.decodeImage : null,
    timers: value.timers && typeof value.timers === 'object' ? value.timers : null,
  });
}

/** True when the caller supplied an explicit svg bridge input (which always wins). */
export function hasExplicitSvgBridge(options) {
  if (!isPlainObject(options)) return false;
  if (typeof options.svgResourceOf === 'function') return true;
  if (typeof options.getSvgResource === 'function') return true;
  if (options.svgRegistry && typeof options.svgRegistry.get === 'function') return true;
  const map = options.resourceMap;
  if (map && (typeof map === 'object' || typeof map === 'function')
    && typeof map.svgResourceOf === 'function') return true;
  return false;
}

/**
 * Stamp the node -> registry-key bridge onto a resource map. Non-enumerable
 * and configurable/writable so boot's later stamp (or a caller map) can
 * replace it; a non-definable target throws AirAssemblyError with cause
 * instead of silently running bridge-less.
 */
export function stampAssemblySvgBridge(target, svgResourceOf) {
  if (!target || (typeof target !== 'object' && typeof target !== 'function')) return false;
  if (typeof svgResourceOf !== 'function') return false;
  try {
    Object.defineProperty(target, 'svgResourceOf', {
      value: svgResourceOf,
      enumerable: false,
      configurable: true,
      writable: true,
    });
    return true;
  } catch (err) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      `createAir1RuntimeAssembly: svg bridge stamp failed: ${errorMessage(err)}`,
      { cause: err },
    );
  }
}

/**
 * Create the assembly svg resource loader.
 *
 * @param {object} options
 * @param {object} options.doc assembly document root (nodeType 9 or subtree)
 * @param {object} options.styleResolver assembly StyleResolver (resolveStyle source)
 * @param {object} options.texturePipeline assembly texture pipeline (`createImageTexture`)
 * @param {*} [options.resourceMap] user resourceMap to merge with (user entries win)
 * @param {function} [options.decodeImage] `(srcOrBytes, meta?) => Promise<{image,width,height}>`
 * @param {object} [options.svgOptions] normalized `options.svg` config
 * @param {object} [options.viewport] initial viewport `{ width, height, dpr }`
 * @param {object|null} [options.inlineCore] explicit inline core binding to
 *   install for the loader lifetime; `null` opts out of the install entirely
 *   (assembly `inlineCore: null` scope)
 * @returns {object} loader facade `{ active, registry, resourceMap, svgResourceOf, load, sync, getStats, dispose }`
 */
export function createAssemblySvgResources(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const doc = opts.doc && typeof opts.doc === 'object' ? opts.doc : null;
  const resolver = opts.styleResolver && typeof opts.styleResolver === 'object' ? opts.styleResolver : null;
  const texturePipeline = opts.texturePipeline && typeof opts.texturePipeline === 'object' ? opts.texturePipeline : null;
  const cfg = isPlainObject(opts.svgOptions) ? opts.svgOptions : {};
  const baseDecodeImage = typeof cfg.decodeImage === 'function'
    ? cfg.decodeImage
    : (typeof opts.decodeImage === 'function' ? opts.decodeImage : null);
  // `air-svg`'s raster cache calls `decodeImage(dataUrl, { width, height, dpr })`
  // and rejects decoded bitmaps smaller than the requested raster size; a
  // host decoder that reports natural (viewBox) sizes would fail every
  // dpr-scaled request, so pad short reports up to the requested size.
  const decodeImage = baseDecodeImage === null ? null : async (src, meta) => {
    const decoded = await baseDecodeImage(src, meta);
    if (!decoded || typeof decoded !== 'object') return decoded;
    const reqW = meta && Number(meta.width);
    const reqH = meta && Number(meta.height);
    const w = Number(decoded.width);
    const h = Number(decoded.height);
    if (Number.isFinite(reqW) && Number.isFinite(reqH) && reqW > 0 && reqH > 0
      && Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0
      && (w < reqW || h < reqH)) {
      return { ...decoded, width: Math.max(w, reqW), height: Math.max(h, reqH) };
    }
    // M1374: a degenerate (0x0 / missing / non-finite) bitmap report
    // must stay degenerate so the raster cache rejects it as
    // DECODE_FAILED and the entry fails closed. Padding it here would
    // invent pixels that were never decoded and upload a blank
    // texture under a ready/page stamp.
    return decoded;
  };
  const userResourceMap = opts.resourceMap;

  const inactive = {
    active: false,
    registry: null,
    resourceMap: userResourceMap,
    svgResourceOf: null,
    load: () => Promise.resolve({ ok: true, entries: [] }),
    sync: () => ({ ok: true, entries: [] }),
    getStats: () => ({ requested: 0, loaded: 0, pending: 0, failed: 0, pages: [] }),
    dispose: () => ({ disposed: true, alreadyDisposed: false }),
  };
  if (!doc || typeof decodeImage !== 'function' || !texturePipeline
    || typeof texturePipeline.createImageTexture !== 'function') {
    return inactive;
  }

  // The registry's inline style signature reads `VStyleDeclaration.cssText`,
  // which is kernel-only (no JS serializer fallback). An assembly host binds
  // the module inline core provider before constructing this loader; a
  // standalone caller (`configureSvgCore` + `createAssemblySvgResources`)
  // has no provider yet, so the loader installs one from the configured SVG
  // core for its own lifetime and restores the previous provider on
  // dispose()/construction failure. `options.inlineCore === null` (assembly
  // explicit opt-out) leaves the provider untouched so CSSOM stays fail-closed.
  let inlineProviderInstalled = false;
  let inlineProviderInstalledValue = null;
  let inlineProviderPrevious = null;

  function installInlineCoreProvider() {
    if (opts.inlineCore === null) return;
    if (getInlineCoreAdapterProvider() !== null) return;
    let provider = null;
    if (opts.inlineCore !== undefined && opts.inlineCore !== null) {
      provider = opts.inlineCore;
    } else {
      let core;
      try {
        core = getConfiguredSvgCore();
      } catch (err) {
        throw airAssemblyError(
          AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
          `createAir1RuntimeAssembly: configured svg core read failed: ${errorMessage(err)}`,
          { cause: err },
        );
      }
      if (!core || typeof core !== 'object' || !inlineCoreExportsComplete(core.exports)) return;
      provider = { exports: core.exports, memory: core.memory };
    }
    const previous = getInlineCoreAdapterProvider();
    const installed = setInlineCoreAdapterProvider(provider);
    inlineProviderPrevious = previous;
    inlineProviderInstalledValue = installed === undefined ? provider : installed;
    inlineProviderInstalled = true;
  }

  function restoreInlineCoreProvider() {
    if (!inlineProviderInstalled) return;
    inlineProviderInstalled = false;
    const installed = inlineProviderInstalledValue;
    const previous = inlineProviderPrevious;
    inlineProviderInstalledValue = null;
    inlineProviderPrevious = null;
    if (getInlineCoreAdapterProvider() === installed) {
      setInlineCoreAdapterProvider(previous ?? null);
    }
  }

  let registry = null;
  installInlineCoreProvider();
  try {
    registry = createSvgResourceRegistry({
      doc,
      decodeImage,
      resolveStyle: resolver && typeof resolver.resolveNode === 'function' ? resolver : undefined,
      ...(cfg.maxEntries !== undefined ? { maxEntries: cfg.maxEntries } : {}),
      // M1374: fall back to the assembly viewport dpr (the caller in
      // assembly.mjs always passes `viewport`) when options.svg.dpr is
      // not configured, so a hi-dpr host rasterizes at display density
      // instead of silently decoding every icon at dpr 1 and upscaling.
      // An explicit svgOptions.dpr still wins.
      ...(cfg.dpr !== undefined
        ? { dpr: cfg.dpr }
        : (opts.viewport && Number(opts.viewport.dpr) > 0 && Number.isFinite(Number(opts.viewport.dpr))
          ? { dpr: Number(opts.viewport.dpr) }
          : {})),
    });
  } catch (err) {
    restoreInlineCoreProvider();
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      `createAir1RuntimeAssembly: inline svg registry construction failed: ${errorMessage(err)}`,
      { cause: err },
    );
  }

  // Merged render-plan map: caller entries win; ready svg entries are added
  // under their registry key. The map object identity is stable after the
  // initial merge so `runtimeDeps.resourceMap` never needs re-pointing; the
  // bridge member is (re)stamped onto it below.
  // When the incoming map is the assembly image loader's *live* merged
  // container (descriptor entries are published into it asynchronously by
  // the image loader's own run), reuse it by identity instead of copying:
  // copying would snapshot the not-yet-loaded image entries away and the
  // runtime would never see them. The `__airAssemblyImageMap` marker the
  // image loader stamps on active containers identifies that case; plain
  // caller maps are still copied so caller objects never gain publishes.
  const isMap = userResourceMap instanceof Map;
  const reuseLiveImageMap = Boolean(userResourceMap
    && (typeof userResourceMap === 'object' || typeof userResourceMap === 'function')
    && userResourceMap.__airAssemblyImageMap === true);
  let merged;
  if (reuseLiveImageMap) {
    merged = userResourceMap;
  } else if (isMap) {
    merged = new Map(userResourceMap);
  } else if (userResourceMap && typeof userResourceMap === 'object') {
    const proto = Object.getPrototypeOf(userResourceMap);
    merged = Object.create(proto && typeof proto === 'object' ? proto : Object.prototype);
    Object.assign(merged, userResourceMap);
  } else {
    merged = {};
  }
  const mergedHas = (key) => (isMap ? merged.has(key) : Object.prototype.hasOwnProperty.call(merged, key));
  const mergedSet = (key, value) => { if (isMap) merged.set(key, value); else merged[key] = value; };
  const mergedDelete = (key) => { if (isMap) merged.delete(key); else delete merged[key]; };

  let disposed = false;
  let nextPage = SVG_PAGE_BASE;
  let decodedTotal = 0;
  let failedTotal = 0;
  let uploadFailedTotal = 0;
  let lastError = null;
  let lastCause = null;
  const ensurePromises = new Map();
  const ensureRejected = new Set();
  const pageTimers = new Set();
  const publishedSvgKeys = new Set();
  const descriptorCache = new Map();
  let descriptorCacheHits = 0;
  let descriptorCacheMisses = 0;

  function svgResourceOf(node) {
    if (disposed || !registry || registry.disposed === true || !node || typeof node !== 'object') return null;
    let entry;
    try {
      entry = typeof registry.get === 'function' ? registry.get(node) : null;
    } catch (err) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.SVG_DECODE_FAILED,
        `createAir1RuntimeAssembly: svgResourceOf lookup failed: ${errorMessage(err)}`,
        { cause: err },
      );
    }
    return entry && typeof entry.key === 'string' && entry.key !== '' ? entry.key : null;
  }

  function mergeReadyEntries() {
    if (!registry || registry.disposed === true) return;
    for (const [key, resource] of registry.resourceMap) {
      if (typeof key !== 'string' || key === '' || !resource) continue;
      // Caller-supplied entries (and descriptor-image entries published under
      // the same key) always win over the assembly svg entry.
      if (mergedHas(key) && mergedGet(key) !== resource) {
        const existing = mergedGet(key);
        if (existing && existing !== resource) continue;
      }
      // M1374: never merge a pageless assembly svg resource. Upload
      // failures recorded by prepareForRuntime leave textureRef/page
      // unset; publishing it anyway lets the render plan fall back to
      // page 0 (blank/black quad). Fail closed instead: the failure is
      // surfaced via load()/failure() and frames are held/failed by
      // the assembly svg-state gate.
      if (resource.textureRef === undefined || resource.textureRef === null
        || resource.page === undefined || resource.page === null) continue;
      if (!mergedHas(key)) {
        mergedSet(key, resource);
        publishedSvgKeys.add(key);
      } else if (mergedGet(key) === resource) {
        publishedSvgKeys.add(key);
      }
    }
    // Prune keys whose entry left the ready set (invalidated/removed nodes).
    // P3SVGRES hot-path: only keys this loader published are tracked, so a
    // steady frame no longer copies every merged key (descriptor-image
    // entries included); caller entries stay untouched.
    if (publishedSvgKeys.size === 0) return;
    for (const key of publishedSvgKeys) {
      if (registry.resourceMap.has(key)) continue;
      const current = mergedGet(key);
      // Only drop assembly-owned svg resources; caller entries stay.
      if (current && (current.resourceId === key || current.src === key)) mergedDelete(key);
      publishedSvgKeys.delete(key);
    }
  }
  function mergedGet(key) { return isMap ? merged.get(key) : merged[key]; }

  // Upload one decoded svg resource and stamp its page onto both the shared
  // resource object and the registry entry (entry stamping re-resolves the
  // resource through ensureEntry, mirroring boot's syncSvgEntryTexture).
  // Throws AirAssemblyError(SVG_DECODE_FAILED) with cause when the size is
  // undeterminable or the pipeline upload throws — the pageless resource
  // stays OUT of the merged render-plan map so no page-0 quad is emitted.
  function prepareForRuntime(key, resource, entry) {
    if (!resource || typeof resource !== 'object') {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.SVG_DECODE_FAILED,
        `createAir1RuntimeAssembly: svg resource record missing for ${key}`,
      );
    }
    if (resource.textureRef !== undefined && resource.textureRef !== null
      && resource.page !== undefined && resource.page !== null) return true;
    const wRaw = resource.naturalWidth !== undefined && resource.naturalWidth !== null
      ? resource.naturalWidth : resource.width;
    const hRaw = resource.naturalHeight !== undefined && resource.naturalHeight !== null
      ? resource.naturalHeight : resource.height;
    const width = Math.round(Number(wRaw));
    const height = Math.round(Number(hRaw));
    if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
      uploadFailedTotal += 1;
      lastError = `svg texture upload has invalid dimensions ${String(wRaw)}x${String(hRaw)} for ${key}`;
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.SVG_DECODE_FAILED,
        `createAir1RuntimeAssembly: ${lastError}`,
      );
    }
    const page = nextPage;
    try {
      texturePipeline.createImageTexture({
        page,
        width,
        height,
        source: resource.image,
        src: typeof resource.src === 'string' ? resource.src : key,
        filter: 'linear',
        wrap: 'clamp',
      });
    } catch (uploadError) {
      uploadFailedTotal += 1;
      lastError = errorMessage(uploadError);
      lastCause = uploadError;
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.SVG_DECODE_FAILED,
        `createAir1RuntimeAssembly: svg texture upload failed: ${lastError}`,
        { cause: uploadError },
      );
    }
    nextPage += 1;
    resource.textureRef = page;
    resource.page = page;
    if (entry && typeof entry === 'object') {
      entry.textureRef = page;
      entry.page = page;
    }
    return true;
  }

  function syncDecodedEntries() {
    if (!registry || registry.disposed === true) return;
    for (const [key, entry] of registry.entries) {
      if (!entry || entry.status !== 'ready' || !entry.resource) continue;
      prepareForRuntime(key, entry.resource, entry);
    }
    mergeReadyEntries();
  }

  // Live pageless-ready check (vs the cumulative `uploadFailedTotal`
  // attempt counter in stats). A failed upload throws immediately from
  // prepareForRuntime without burning `nextPage`; once a later sync()
  // uploads the page, the entry leaves this state.
  function hasUploadFailure() {
    if (!registry || registry.disposed === true) return false;
    for (const entry of registry.entries.values()) {
      if (!entry || entry.status !== 'ready' || !entry.resource) continue;
      const resource = entry.resource;
      if (resource.textureRef === undefined || resource.textureRef === null
        || resource.page === undefined || resource.page === null) return true;
    }
    return false;
  }

  // Timer service for the optional decode bound. Injected via
  // `options.svg.timers` ({ setTimeout, clearTimeout? }); without one the
  // bound is disabled (the decode promise settles on its own schedule).
  // This module references no host timer globals.
  const timerSet = cfg.timers && typeof cfg.timers.setTimeout === 'function'
    ? (cb, ms) => cfg.timers.setTimeout(cb, ms)
    : null;
  const timerClear = cfg.timers && typeof cfg.timers.clearTimeout === 'function'
    ? (id) => cfg.timers.clearTimeout(id)
    : null;

  function withTimeout(entry, raw) {
    const timeoutMs = cfg.decodeTimeoutMs;
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timerSet === null) return raw;
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const cancelTimer = () => {
        if (timer !== null) {
          pageTimers.delete(timer);
          const id = timer;
          timer = null;
          if (timerClear) timerClear(id);
        }
      };
      timer = timerSet(() => {
        if (settled) return;
        settled = true;
        pageTimers.delete(timer);
        timer = null;
        const err = new Error(`svg decode timed out after ${timeoutMs}ms for ${entry.key}`);
        err.code = 'SVG_DECODE_TIMEOUT';
        reject(err);
      }, timeoutMs);
      pageTimers.add(timer);
      Promise.resolve(raw).then(
        (value) => {
          if (settled) return;
          settled = true;
          cancelTimer();
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          cancelTimer();
          reject(err);
        },
      );
    });
  }

  function ensureResources() {
    if (disposed || !registry || registry.disposed === true) return;
    // P3SVGRES hot-path: collect only pending entries instead of copying the
    // whole entries map every frame; the steady-state frame (nothing
    // pending) allocates nothing.
    let pendingEntries = null;
    for (const entry of registry.entries.values()) {
      if (!entry || entry.status !== 'pending') continue;
      (pendingEntries || (pendingEntries = [])).push(entry);
    }
    if (pendingEntries === null) return;
    for (const entry of pendingEntries) {
      const key = entry.key;
      if (!entry || entry.status !== 'pending') continue;
      if (ensurePromises.has(key) || ensureRejected.has(key)) continue;
      let raw;
      try {
        const isDefault = typeof registry.get === 'function' && registry.get(entry.node) === entry;
        raw = !isDefault && typeof registry.ensureEntry === 'function'
          ? registry.ensureEntry(key)
          : registry.ensure(entry.node);
      } catch (err) {
        throw airAssemblyError(
          AIR_ASSEMBLY_ERROR.SVG_DECODE_FAILED,
          `createAir1RuntimeAssembly: inline svg ensure failed: ${errorMessage(err)}`,
          { cause: err },
        );
      }
      const tracked = withTimeout(entry, raw).then(
        () => {
          ensurePromises.delete(key);
          decodedTotal += 1;
          if (!disposed) ensureResources();
        },
        (err) => {
          ensurePromises.delete(key);
          const code = err && typeof err === 'object' ? err.code : undefined;
          // STALE/CAP_EXCEEDED are registry bookkeeping, not decode failures
          // of the live entry (mirrors boot M717 handling).
          if (code === 'STALE' || code === 'CAP_EXCEEDED') {
            if (!disposed) ensureResources();
            return;
          }
          const still = registry && registry.disposed !== true ? registry.entries.get(key) : null;
          if (code === 'SVG_DECODE_TIMEOUT' || (still && still.status === 'error')) {
            failedTotal += 1;
            if (code === 'SVG_DECODE_TIMEOUT') ensureRejected.add(key);
          } else {
            ensureRejected.add(key);
          }
          lastError = errorMessage(err);
          lastCause = err;
          if (!disposed) ensureResources();
        },
      );
      ensurePromises.set(key, tracked);
    }
  }

  let loadStarted = false;

  // P3SVGRES: parsed svg resource descriptors cached across frames.
  // loadSummary() runs on every frame entry (sync) and on load()/getStats().
  // A descriptor only depends on the registry entry set — entry keys encode
  // node token, raster size, resolved root color/fill and markup version —
  // plus each entry's live status and size, so fingerprint that state and
  // reuse frozen descriptor records while the fingerprint is unchanged.
  // Bounded at DESCRIPTOR_CACHE_LIMIT (LRU): a host whose svg content or
  // currentColor keeps changing mints new entries/fingerprints and the
  // cache evicts the oldest state instead of growing without bound.
  function descriptorFingerprint() {
    let fp = '';
    for (const entry of registry.entries.values()) {
      fp += String(entry.key) + '\u0000' + String(entry.status) + '\u0000'
        + String(entry.width) + '\u0000' + String(entry.height) + '\u0001';
    }
    return fp;
  }

  function buildDescriptorState() {
    const descriptors = [];
    let pending = 0;
    let ready = 0;
    let error = 0;
    for (const entry of registry.entries.values()) {
      if (entry.status === 'ready') ready += 1;
      else if (entry.status === 'error') error += 1;
      else pending += 1;
      descriptors.push(Object.freeze({
        key: entry.key,
        status: entry.status,
        width: entry.width !== undefined ? entry.width : null,
        height: entry.height !== undefined ? entry.height : null,
      }));
    }
    return Object.freeze({
      descriptors: Object.freeze(descriptors),
      pending,
      ready,
      error,
    });
  }

  function loadSummary() {
    // Cumulative upload-failure attempt count is exposed alongside entry counts.
    if (!registry || registry.disposed === true) {
      return { pending: 0, ready: 0, error: 0, uploadFailed: uploadFailedTotal, entries: [] };
    }
    const fingerprint = descriptorFingerprint();
    let state = descriptorCache.get(fingerprint);
    if (state !== undefined) {
      descriptorCacheHits += 1;
      // LRU refresh: re-insert so the oldest unused state evicts first.
      descriptorCache.delete(fingerprint);
      descriptorCache.set(fingerprint, state);
    } else {
      descriptorCacheMisses += 1;
      state = buildDescriptorState();
      descriptorCache.set(fingerprint, state);
      if (descriptorCache.size > DESCRIPTOR_CACHE_LIMIT) {
        descriptorCache.delete(descriptorCache.keys().next().value);
      }
    }
    // P3SVGRES: the returned entries array is a caller-owned shallow copy
    // (mutating it never touches the cached state); the cached descriptor
    // records are frozen so callers cannot rewrite them either.
    return {
      pending: state.pending,
      ready: state.ready,
      error: state.error,
      uploadFailed: uploadFailedTotal,
      entries: state.descriptors.slice(),
    };
  }

  async function load() {
    if (loadStarted) return loadSummary();
    loadStarted = true;
    ensureResources();
    if (ensurePromises.size === 0) {
      syncDecodedEntries();
      const summary = loadSummary();
      return { ok: summary.error === 0 && !hasUploadFailure(), ...summary };
    }
    await Promise.all([...ensurePromises.values()]);
    if (disposed) return { ok: false, disposed: true, ...loadSummary() };
    syncDecodedEntries();
    const summary = loadSummary();
    return { ok: summary.error === 0 && ensureRejected.size === 0 && !hasUploadFailure(), ...summary };
  }

  // Frame-entry reconciliation: refresh scans for new/detached/mutated svg
  // subtrees (the registry signature covers silent mutation), ensures any
  // new pending entries, and re-merges ready resources. Refresh or upload
  // failures throw typed errors with cause. Returns the in-flight tracked
  // promises so callers can hold frames while decoding.
  function sync() {
    if (disposed || !registry || registry.disposed === true) return { ok: true, entries: [] };
    try {
      registry.refresh(doc);
    } catch (err) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.SVG_DECODE_FAILED,
        `createAir1RuntimeAssembly: inline svg refresh failed: ${errorMessage(err)}`,
        { cause: err },
      );
    }
    if (ensureRejected.size > 0) {
      for (const key of ensureRejected) {
        if (!registry.entries.has(key)) ensureRejected.delete(key);
      }
    }
    ensureResources();
    syncDecodedEntries();
    const summary = loadSummary();
    return { ok: summary.error === 0 && !hasUploadFailure(), pendingPromises: [...ensurePromises.values()], ...summary };
  }

  try {
    stampAssemblySvgBridge(merged, svgResourceOf);
    syncDecodedEntries();
  } catch (err) {
    for (const timer of pageTimers) {
      if (timerClear) timerClear(timer);
    }
    pageTimers.clear();
    try {
      if (registry && typeof registry.dispose === 'function') registry.dispose();
    } finally {
      restoreInlineCoreProvider();
    }
    throw err;
  }

  const facade = {
    active: true,
    registry,
    resourceMap: merged,
    svgResourceOf,
    load,
    sync,
    getStats() {
      const summary = loadSummary();
      return {
        requested: summary.entries.length,
        loaded: summary.ready,
        pending: summary.pending + ensurePromises.size,
        // M1374: `failed` counts decode failures; texture-upload
        // failures are reported separately (and folded into failure()).
        failed: failedTotal,
        error: summary.error,
        uploadFailed: uploadFailedTotal,
        decodedTotal,
        lastError,
        pages: [...registry.entries.values()]
          .map((entry) => entry.page)
          .filter((page) => Number.isInteger(page)),
      };
    },
    failure() {
      if (failedTotal > 0 || ensureRejected.size > 0 || hasUploadFailure()) {
        return airAssemblyError(
          AIR_ASSEMBLY_ERROR.SVG_DECODE_FAILED,
          `createAir1RuntimeAssembly: inline svg decode failed: ${lastError || 'unknown error'}`,
          lastCause ? { cause: lastCause } : undefined,
        );
      }
      const summary = loadSummary();
      if (summary.error > 0) {
        const entry = [...registry.entries.values()].find((item) => item.status === 'error');
        return airAssemblyError(
          AIR_ASSEMBLY_ERROR.SVG_DECODE_FAILED,
          `createAir1RuntimeAssembly: inline svg decode failed: ${errorMessage(entry && entry.error)}`,
          entry && entry.error ? { cause: entry.error } : undefined,
        );
      }
      return null;
    },
    pendingCount() {
      return ensurePromises.size;
    },
    dispose() {
      if (disposed) return { disposed: true, alreadyDisposed: true };
      disposed = true;
      try {
        for (const timer of pageTimers) {
          if (timerClear) timerClear(timer);
        }
      } finally {
        pageTimers.clear();
        descriptorCache.clear();
        descriptorCacheHits = 0;
        descriptorCacheMisses = 0;
        publishedSvgKeys.clear();
        try {
          if (registry && typeof registry.dispose === 'function') registry.dispose();
        } finally {
          restoreInlineCoreProvider();
        }
      }
      return { disposed: true, alreadyDisposed: false };
    },
  };
  // P3SVGRES: diagnostics for the per-frame descriptor cache; non-enumerable
  // so existing facade key enumeration stays unchanged.
  Object.defineProperty(facade, 'descriptorCacheStats', {
    value: () => ({
      size: descriptorCache.size,
      maxEntries: DESCRIPTOR_CACHE_LIMIT,
      hits: descriptorCacheHits,
      misses: descriptorCacheMisses,
    }),
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return facade;
}

export default createAssemblySvgResources;
