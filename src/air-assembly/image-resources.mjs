/**
 * Image resource integration for the AIR1 runtime assembly.
 *
 * `options.images` descriptors are decoded through `platform.decodeImage` (or an injected
 * `options.decodeImage` / descriptor `decodeImage` hook; `options.env.decodeImage` is the fallback
 * decoder when the platform decoder is unavailable, rejects, or returns an invalid decoded image —
 * explicit descriptor / `options.decodeImage` overrides are not masked by that fallback),
 * uploaded as RGBA8 textures through the assembly texture pipeline (`createImageTexture`), and
 * registered in a merged resource map that air-runtime's render plan uses for `<img src>` and
 * side-table image lookups.
 *
 * Descriptor shapes accepted by `options.images`:
 *   - array of entries; an entry may be a URL string, binary bytes considered encoded image data,
 *     or an object descriptor:
 *       { src, bytes? | image?+width?+height?, aliases?: string[],
 *         filter?: 'linear'|'nearest', wrap?: 'clamp'|'repeat', decodeImage?: function }
 *   - Map / plain object: keys are `src` values, values are descriptor objects, strings (the string
 *     value is the decode source input — URL / resolved against `options.baseUrl` — while the key
 *     stays the published `src` and an alias when different) or binary encoded bytes (the key
 *     supplies `src` when the value has none).
 *   - a single URL string is treated as a one-entry list.
 * Pre-decoded descriptors (`image` + explicit positive width/height) skip decoding and go straight
 * to texture creation. Relative string sources (`src` or keyed string values without a scheme) are
 * resolved against an absolute `options.baseUrl` before being handed to the decoder (sources are
 * otherwise passed trimmed); the declared `src` and alias keys stay verbatim for render-plan
 * lookups.
 *
 * Page id space: decoded image textures are bound under reserved page ids
 * `IMAGE_PAGE_BASE + index` (65536+), clear of the glyph atlas page ids allocated by air-font
 * (0..). Render-plan items carry this id as `textureRef` / `texOrAtlasPage`, and the assembly
 * texture pipeline resolves it to the texture-manager handle.
 *
 * Resource map merge: user-supplied `options.resourceMap` entries always win; decoded image
 * entries are added only for `src` keys (and aliases) the user map does not already resolve.
 * Plain object maps keep their prototype/own keys; Map maps are copied into a new Map.
 *
 * Failure semantics: decoding/upload errors resolve the load result as `{ ok: false, error }`;
 * the assembly keeps frames fail-closed (IMAGE_DECODE_FAILED) instead of drawing with missing
 * image textures. Pending loads hold scheduled frames (images-pending).
 *
 * Pure JS, browser-safe: no Node builtins, no host globals.
 */

import { AIR_ASSEMBLY_ERROR, airAssemblyError, errorMessage } from './errors.mjs';
import { parseUrl, resolveUrl } from '../air-webhost/url.mjs';

/** Reserved page-id base for decoded image textures (glyph atlas pages start at 0). */
export const IMAGE_PAGE_BASE = 0x10000;

/**
 * Resolve a string image source against `baseUrl`. Absolute URLs (any scheme, including
 * `data:`) are returned trimmed as-is; relative sources resolve only when `baseUrl` is an
 * absolute URL, otherwise the trimmed source is used verbatim. Non-strings pass through.
 *
 * @param {*} src
 * @param {string|null|undefined} baseUrl
 * @returns {*}
 */
export function resolveImageSource(src, baseUrl) {
  if (typeof src !== 'string') return src;
  const trimmed = src.trim();
  if (trimmed === '') return src;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed)) return trimmed;
  const base = typeof baseUrl === 'string' ? baseUrl.trim() : '';
  if (base === '' || parseUrl(base) === null) return trimmed;
  try {
    return resolveUrl(trimmed, base);
  } catch (_resolveError) {
    return trimmed;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function binaryBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

function invalid(message, details) {
  return airAssemblyError(AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, `createAir1RuntimeAssembly: ${message}`, details);
}

function normalizeFilter(value, label) {
  if (value === undefined || value === null) return 'linear';
  const text = String(value).trim().toLowerCase();
  if (text === 'linear' || text === 'nearest') return text;
  throw invalid(`${label}.filter must be 'linear' or 'nearest', got ${JSON.stringify(value)}`);
}

function normalizeWrap(value, label) {
  if (value === undefined || value === null) return 'clamp';
  const text = String(value).trim().toLowerCase();
  if (text === 'clamp' || text === 'repeat') return text;
  throw invalid(`${label}.wrap must be 'clamp' or 'repeat', got ${JSON.stringify(value)}`);
}

function normalizePositiveSize(value, label) {
  if (value === undefined || value === null) return null;
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric <= 0) {
    throw invalid(`${label} must be a positive integer, got ${String(value)}`);
  }
  return numeric;
}

function normalizeImageEntry(raw, index, keySrc = null) {
  const label = keySrc !== null ? `options.images[${JSON.stringify(keySrc)}]` : `options.images[${index}]`;
  if (typeof raw === 'string') {
    const src = raw.trim();
    if (!src) throw invalid(`${label} must be a non-empty src string`);
    const published = keySrc !== null ? keySrc : src;
    return Object.freeze({
      index,
      src: published,
      sourceInput: src,
      bytes: null,
      image: null,
      width: null,
      height: null,
      aliases: Object.freeze(keySrc !== null && src !== keySrc ? [src] : []),
      filter: 'linear',
      wrap: 'clamp',
      decodeImage: null,
    });
  }
  const rawBytesDirect = binaryBytes(raw);
  if (rawBytesDirect) {
    if (keySrc === null) {
      throw invalid(`${label} is binary image data without a src; use { src, bytes } or a Map/object keyed by src`);
    }
    if (rawBytesDirect.byteLength === 0) throw invalid(`${label} image bytes must not be empty`);
    return Object.freeze({
      index,
      src: keySrc,
      sourceInput: null,
      bytes: rawBytesDirect,
      image: null,
      width: null,
      height: null,
      aliases: Object.freeze([]),
      filter: 'linear',
      wrap: 'clamp',
      decodeImage: null,
    });
  }
  if (!isPlainObject(raw)) {
    throw invalid(`${label} must be a URL string, image bytes or a descriptor object`);
  }
  const rawSrc = raw.src !== undefined ? raw.src : (raw.url !== undefined ? raw.url : (raw.href !== undefined ? raw.href : keySrc));
  if (typeof rawSrc !== 'string' || rawSrc.trim() === '') {
    throw invalid(`${label}.src must be a non-empty string`);
  }
  const src = rawSrc;
  const aliases = [];
  if (Array.isArray(raw.aliases)) {
    for (let i = 0; i < raw.aliases.length; i += 1) {
      const alias = raw.aliases[i];
      if (typeof alias !== 'string' || alias.trim() === '') {
        throw invalid(`${label}.aliases[${i}] must be a non-empty string`);
      }
      if (alias !== src && !aliases.includes(alias)) aliases.push(alias);
    }
  }
  if (keySrc !== null && keySrc !== src && !aliases.includes(keySrc)) aliases.push(keySrc);
  const rawBytes = raw.bytes !== undefined ? raw.bytes : (raw.sourceBytes !== undefined ? raw.sourceBytes : null);
  const bytes = rawBytes !== null && rawBytes !== undefined ? binaryBytes(rawBytes) : null;
  if (rawBytes !== null && rawBytes !== undefined && !bytes) {
    throw invalid(`${label}.bytes must be binary encoded image data (Uint8Array, ArrayBuffer or view)`);
  }
  if (bytes && bytes.byteLength === 0) throw invalid(`${label}.bytes must not be empty`);
  const predecoded = raw.image !== undefined && raw.image !== null;
  const width = normalizePositiveSize(raw.width, `${label}.width`);
  const height = normalizePositiveSize(raw.height, `${label}.height`);
  if (predecoded && (width === null || height === null)) {
    throw invalid(`${label} with a pre-decoded image requires positive integer width and height`);
  }
  if (raw.decodeImage !== undefined && raw.decodeImage !== null && typeof raw.decodeImage !== 'function') {
    throw invalid(`${label}.decodeImage must be a function`);
  }
  return Object.freeze({
    index,
    src,
    sourceInput: null,
    bytes: predecoded ? null : bytes,
    image: predecoded ? raw.image : null,
    width,
    height,
    aliases: Object.freeze(aliases),
    filter: normalizeFilter(raw.filter, label),
    wrap: normalizeWrap(raw.wrap, label),
    decodeImage: typeof raw.decodeImage === 'function' ? raw.decodeImage : null,
  });
}

/**
 * Normalize `options.images` into a frozen descriptor list. Throws AirAssemblyError(INVALID_OPTIONS)
 * on malformed input; returns [] when no images are configured.
 *
 * @param {*} images
 * @returns {Array<object>}
 */
export function normalizeImageDescriptors(images) {
  if (images === undefined || images === null) return [];
  const out = [];
  if (typeof images === 'string') {
    out.push(normalizeImageEntry(images, 0, null));
    return out;
  }
  if (Array.isArray(images)) {
    for (let i = 0; i < images.length; i += 1) out.push(normalizeImageEntry(images[i], i, null));
    return out;
  }
  if (images instanceof Map) {
    let i = 0;
    for (const [key, value] of images) {
      if (typeof key !== 'string' || key.trim() === '') {
        throw invalid(`options.images Map key at position ${i} must be a non-empty src string`);
      }
      out.push(normalizeImageEntry(value, i, key));
      i += 1;
    }
    return out;
  }
  if (isPlainObject(images)) {
    const keys = Object.keys(images);
    for (let i = 0; i < keys.length; i += 1) {
      out.push(normalizeImageEntry(images[keys[i]], i, keys[i]));
    }
    return out;
  }
  throw invalid('options.images must be an array, Map, plain object or URL string of image descriptors');
}

function createMergedContainer(userResourceMap) {
  if (userResourceMap instanceof Map) {
    return { container: new Map(userResourceMap), isMap: true };
  }
  if (Array.isArray(userResourceMap) || ArrayBuffer.isView(userResourceMap)) {
    const container = {};
    for (let i = 0; i < userResourceMap.length; i += 1) container[String(i)] = userResourceMap[i];
    return { container, isMap: false };
  }
  if (userResourceMap && typeof userResourceMap === 'object') {
    const proto = Object.getPrototypeOf(userResourceMap);
    const container = Object.create(proto && (proto === Object.prototype || typeof proto === 'object') ? proto : Object.prototype);
    Object.assign(container, userResourceMap);
    return { container, isMap: false };
  }
  return { container: {}, isMap: false };
}

function containerHasKey(container, isMap, key) {
  if (isMap) return container.has(key);
  if (Object.prototype.hasOwnProperty.call(container, key)) return true;
  const bySrc = container.bySrc;
  if (bySrc && typeof bySrc === 'object' && Object.prototype.hasOwnProperty.call(bySrc, key)) return true;
  return false;
}

/**
 * Create the image resource loader for the assembly.
 *
 * @param {object} options
 * @param {object} options.platform effective AirHostPlatform
 * @param {object} options.texturePipeline assembly texture pipeline adapter
 * @param {Array<object>} options.descriptors normalized descriptors (from normalizeImageDescriptors)
 * @param {*} [options.resourceMap] user resourceMap to merge with
 * @param {function} [options.decodeImage] assembly-level decode override (input, descriptor?) => Promise<{image,width,height}>
 * @param {string} [options.baseUrl] base URL for resolving relative string image sources
 * @param {object} [options.env] injected host env; `env.decodeImage(input)` is the fallback decoder
 * @param {function} [options.envDecodeImage] direct fallback decoder alias for `env.decodeImage`
 * @returns {object} loader facade
 */
export function createImageResourceLoader(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const descriptors = Array.isArray(opts.descriptors) ? opts.descriptors : [];
  const platform = opts.platform || null;
  const texturePipeline = opts.texturePipeline || null;
  const decodeOverride = typeof opts.decodeImage === 'function' ? opts.decodeImage : null;
  const baseUrl = typeof opts.baseUrl === 'string' && opts.baseUrl.trim() !== '' ? opts.baseUrl.trim() : null;
  const envOption = opts.env && typeof opts.env === 'object' ? opts.env : null;
  const envDecode = envOption && typeof envOption.decodeImage === 'function'
    ? (input) => envOption.decodeImage(input)
    : (typeof opts.envDecodeImage === 'function' ? (input) => opts.envDecodeImage(input) : null);

  if (descriptors.length === 0) {
    return {
      active: false,
      count: 0,
      resourceMap: opts.resourceMap,
      descriptors: Object.freeze([]),
      load: () => Promise.resolve({ ok: true, entries: [] }),
      getEntries: () => [],
      getStats: () => ({ requested: 0, loaded: 0, pages: [] }),
      dispose: () => ({ disposed: true, alreadyDisposed: false }),
    };
  }

  const merged = createMergedContainer(opts.resourceMap);
  // M821: mark the live merged container so the assembly svg loader can
  // reuse it by identity (its descriptor entries publish asynchronously).
  try {
    Object.defineProperty(merged.container, '__airAssemblyImageMap', {
      value: true,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  } catch (_markError) {
    // A frozen container simply keeps the pre-M821 copy behaviour.
  }
  let disposed = false;
  let loadStarted = false;
  let loadedCount = 0;
  const entries = [];

  function publishResourceEntry(descriptor, entry) {
    const keys = [descriptor.src, ...descriptor.aliases];
    for (const key of keys) {
      if (containerHasKey(merged.container, merged.isMap, key)) continue;
      if (merged.isMap) merged.container.set(key, entry);
      else merged.container[key] = entry;
    }
  }

  function primaryDecoderFor(descriptor) {
    if (descriptor.decodeImage) {
      return { decode: (input) => descriptor.decodeImage(input, descriptor), source: 'descriptor' };
    }
    if (decodeOverride) {
      return { decode: (input) => decodeOverride(input, descriptor), source: 'options' };
    }
    if (platform && typeof platform.decodeImage === 'function') {
      return { decode: (input) => platform.decodeImage(input), source: 'platform' };
    }
    return null;
  }

  function decodeInputOf(descriptor) {
    if (descriptor.bytes !== null) return descriptor.bytes;
    if (typeof descriptor.sourceInput === 'string' && descriptor.sourceInput.trim() !== '') {
      return resolveImageSource(descriptor.sourceInput, baseUrl);
    }
    return resolveImageSource(descriptor.src, baseUrl);
  }

  function normalizeDecoded(decoded, descriptor) {
    if (!decoded || typeof decoded !== 'object') {
      throw new Error('decodeImage returned no decoded image object');
    }
    const image = decoded.image !== undefined && decoded.image !== null
      ? decoded.image
      : (decoded.source !== undefined && decoded.source !== null ? decoded.source : null);
    const data = decoded.data !== undefined && decoded.data !== null ? binaryBytes(decoded.data) : null;
    const widthRaw = decoded.width !== undefined && decoded.width !== null ? decoded.width : descriptor.width;
    const heightRaw = decoded.height !== undefined && decoded.height !== null ? decoded.height : descriptor.height;
    const width = Number(widthRaw);
    const height = Number(heightRaw);
    if (!image && !data) throw new Error('decoded image has neither image handle nor pixel data');
    if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
      throw new Error(`decoded image has invalid dimensions ${String(widthRaw)}x${String(heightRaw)}`);
    }
    return { image, data, width: Math.trunc(width), height: Math.trunc(height) };
  }

  async function decodeDescriptor(descriptor) {
    if (descriptor.image !== null) {
      return { image: descriptor.image, data: null, width: descriptor.width, height: descriptor.height };
    }
    const primary = primaryDecoderFor(descriptor);
    const envFallbackAllowed = !primary || primary.source === 'platform';
    const fallback = envDecode && envFallbackAllowed ? envDecode : null;
    if (!primary && !fallback) throw new Error('platform.decodeImage is not available');
    const input = decodeInputOf(descriptor);
    let decoded = null;
    let primaryError = null;
    if (primary) {
      try {
        decoded = normalizeDecoded(await primary.decode(input), descriptor);
      } catch (err) {
        primaryError = err;
      }
    }
    if (decoded === null && fallback) {
      try {
        decoded = normalizeDecoded(await fallback(input), descriptor);
      } catch (fallbackError) {
        if (primaryError) {
          const combined = new Error(`${errorMessage(primaryError)}; env.decodeImage fallback failed: ${errorMessage(fallbackError)}`);
          combined.cause = fallbackError;
          throw combined;
        }
        throw fallbackError;
      }
    }
    if (decoded === null) throw primaryError || new Error('platform.decodeImage is not available');
    return decoded;
  }

  async function run() {
    if (loadStarted) return { ok: false, message: 'image resource load already started' };
    loadStarted = true;
    const created = [];
    for (let i = 0; i < descriptors.length; i += 1) {
      if (disposed) return { ok: false, disposed: true, entries: created };
      const descriptor = descriptors[i];
      const page = IMAGE_PAGE_BASE + i;
      let decoded;
      try {
        decoded = await decodeDescriptor(descriptor);
      } catch (err) {
        return {
          ok: false,
          failedSrc: descriptor.src,
          entries: created,
          message: `image descriptor #${i} (${descriptor.src}) decode failed: ${errorMessage(err)}`,
          cause: err,
        };
      }
      if (disposed) return { ok: false, disposed: true, entries: created };
      try {
        if (!texturePipeline || typeof texturePipeline.createImageTexture !== 'function') {
          throw new Error('texture pipeline cannot create image textures');
        }
        texturePipeline.createImageTexture({
          page,
          width: decoded.width,
          height: decoded.height,
          src: descriptor.src,
          ...(decoded.image !== null ? { source: decoded.image } : {}),
          ...(decoded.image === null && decoded.data !== null ? { data: decoded.data } : {}),
          filter: descriptor.filter,
          wrap: descriptor.wrap,
        });
      } catch (err) {
        return {
          ok: false,
          failedSrc: descriptor.src,
          entries: created,
          message: `image descriptor #${i} (${descriptor.src}) texture upload failed: ${errorMessage(err)}`,
          cause: err,
        };
      }
      if (disposed) return { ok: false, disposed: true, entries: created };
      const entry = Object.freeze({
        resourceId: descriptor.src,
        textureRef: page,
        page,
        src: descriptor.src,
        uvRect: null,
        width: decoded.width,
        height: decoded.height,
        naturalWidth: decoded.width,
        naturalHeight: decoded.height,
      });
      publishResourceEntry(descriptor, entry);
      entries.push({ src: descriptor.src, page, width: decoded.width, height: decoded.height });
      created.push({ src: descriptor.src, page, width: decoded.width, height: decoded.height });
      loadedCount = created.length;
    }
    return { ok: true, entries: created };
  }

  return {
    active: true,
    count: descriptors.length,
    resourceMap: merged.container,
    descriptors: Object.freeze(descriptors.slice()),
    load: () => run(),
    getEntries: () => entries.map((entry) => ({ ...entry })),
    getStats: () => ({
      requested: descriptors.length,
      loaded: loadedCount,
      pages: entries.map((entry) => entry.page),
    }),
    dispose() {
      if (disposed) return { disposed: true, alreadyDisposed: true };
      disposed = true;
      return { disposed: true, alreadyDisposed: false };
    },
  };
}

export default createImageResourceLoader;
