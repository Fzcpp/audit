/**
 * GL texture upload pipeline for the AIR1 runtime assembly.
 *
 * Wraps `createTextureManager` (immutable storage + upload accounting) behind the `sync(plan, ctx)`
 * contract expected by `air-runtime`:
 *   - every glyph atlas page (air-font atlas pages carry `{ pageIndex, width, height, format, data }`)
 *     gets a GL texture lazily and is re-uploaded whenever its real content changes;
 *   - content dirtiness is tracked per page via (a) a cheap structural signature (page/buffer
 *     identity, dimensions, format, byteLength, glyphCount, shelf identity/cursor) compared on
 *     every sync and (b) per-page content tokens from `trackAtlasMutations` (atlas mutating
 *     methods are wrapped when the atlas is created and idempotently here). The atlas does not
 *     append to `page.placements`, and clearing/eviction/repacking refills the same pixel buffer
 *     in place, so structural counters alone would miss new glyphs, `atlas.clear()` repacks and
 *     `overflowPolicy: 'evict-lru'` page evictions;
 *   - full-width row-band pixel hashes (fixed 32px band height) run only when a page's structural
 *     signature or content token changed since the last sync (or when atlas page tracking is
 *     unavailable), so dirty frames that never mutate the atlas perform zero pixel hashing and
 *     zero uploads; changed contiguous band runs upload as zero-copy full-width sub-rect slices;
 *   - raw out-of-band `page.data` edits bypass the atlas API; call
 *     `invalidateAtlasContent(atlas, page)` (or `pipeline.invalidate(page)`) so the next sync
 *     re-hashes those pages and re-uploads only pages whose pixels actually changed;
 *   - unchanged pages (and unchanged frames) are never re-uploaded;
 *   - `sync` returns `{ textureUploads, textures }` where `textures(page)` resolves a texture handle
 *     for the WebGL2 renderer's page bindings (glyph pages first, then decoded image textures
 *     registered through `createImageTexture`, then injected external textures);
 *   - decoded image textures (`createImageTexture({ page, width, height, source|data, filter, wrap, ... })`)
 *     live in a reserved page-id space (air-assembly image resources start at 65536) and are
 *     created eagerly by the assembly image loader rather than on `sync`; they are never mixed
 *     with glyph page entries and are released on `destroyAll()` / `dispose()`. Page aliases bind
 *     to shared canonical image records so identical canonical resource identity (normalized URL
 *     or source handle, plus the upload-affecting options the texture manager actually applies:
 *     effective filter, effective single-mode wrap, atlas identity, format, and — for readable
 *     pixel payloads — flipY/premultiply transforms applied in-process before upload) uploads
 *     one GPU texture. Texture-key identity is dimension-independent (the resource key never
 *     embeds width/height, so a decode-by-URL request that omits dims pre-decode keys identically
 *     to one that specifies them); dimensions are matched against the cached record instead.
 *     Draw-time state (tint/color/opacity/nodeId/frameIndex and UV windows such as `uvRect`)
 *     is never texture identity. `releaseImageTexture(page)` / `releasePage(page)` unbinds one
 *     page alias and frees the GPU texture only once its last live page alias lets go; a version
 *     bump on one page never unbinds or frees a record other pages still bind;
 *   - async image requests (`loadImageTexture` / `uploadImageTexture` / `getOrCreateImageTextureAsync`)
 *     dedupe concurrent loads/uploads per canonical key (identical concurrent calls for the same
 *     page return the identical in-flight promise) and clean in-flight entries on rejection;
 *     completion is guarded by per-page binding generations (bumped on every bind/rebind/release)
 *     plus resource-epoch / URL-epoch / latest-version tokens keyed by the dimension-independent
 *     resource key, so a stale slow resolution never uploads over, binds over, or retires a newer
 *     texture. The texture manager pins UNPACK flip/premultiply off and has no colorSpace support,
 *     so opaque-source requests are keyed by the applied (untransformed, srgb) state rather than
 *     pretending unsupported variants change texture content;
 *   - `plan` is inspected only for accounting; GL textures for gradients are owned by air-render.
 *
 * Pure JS: GL context and optional external handles are injected; no host globals are touched.
 */

import { createTextureManager } from '../air-texture/texture-manager.mjs';
import { parseUrl, resolveUrl } from '../air-webhost/url.mjs';
import { AIR_ASSEMBLY_ERROR, airAssemblyError, errorMessage } from './errors.mjs';
import { trackAtlasMutations } from './atlas-tracker.mjs';

const URL_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const IMAGES_UNREADABLE = Symbol('air-assembly-image-unreadable');

function safeGet(obj, key) {
  try {
    if (obj === null || obj === undefined) return undefined;
    if (typeof obj !== 'object' && typeof obj !== 'function') return undefined;
    return obj[key];
  } catch (_error) {
    return IMAGES_UNREADABLE;
  }
}

function safeString(value) {
  try {
    return typeof value === 'string' ? value : String(value);
  } catch (_error) {
    return '';
  }
}

function safePositiveInt(value) {
  try {
    const n = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(n) || n <= 0) return null;
    return Math.trunc(n);
  } catch (_error) {
    return null;
  }
}

function safeVersionValue(value) {
  if (value === undefined || value === null || value === IMAGES_UNREADABLE) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? `n:${value}` : 'n:0';
  if (typeof value === 'string') return `s:${value}`;
  if (typeof value === 'boolean') return `b:${value ? 1 : 0}`;
  return '';
}

function normalizeCanonicalUrl(raw, baseUrl) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  try {
    const base = typeof baseUrl === 'string' ? baseUrl.trim() : '';
    let resolved = null;
    if (base && parseUrl(base) !== null) {
      resolved = resolveUrl(trimmed, base);
    } else if (URL_SCHEME_RE.test(trimmed)) {
      const parsed = parseUrl(trimmed);
      resolved = parsed ? parsed.href : trimmed;
    } else if (trimmed.startsWith('//')) {
      const parsed = parseUrl(`https:${trimmed}`);
      resolved = parsed ? parsed.href : trimmed;
    }
    if (resolved !== null && URL_SCHEME_RE.test(resolved)) {
      const parsed = parseUrl(resolved);
      if (parsed && parsed.host) {
        const origin = `${parsed.protocol}//${parsed.host}`;
        const folded = resolveUrl(`${parsed.pathname}${parsed.search}`, `${origin}/`);
        return folded;
      }
      return parsed ? parsed.href : resolved;
    }
    const relativeResolved = resolveUrl(trimmed, 'https://air-relative.invalid/');
    const prefix = 'https://air-relative.invalid';
    if (relativeResolved.startsWith(prefix)) return `rel:${relativeResolved.slice(prefix.length)}`;
    return relativeResolved;
  } catch (_error) {
    return trimmed;
  }
}

function canonicalizeSourceHandle(source) {
  let current = source;
  const seen = new Set();
  for (let depth = 0; depth < 6; depth += 1) {
    if (!current || (typeof current !== 'object' && typeof current !== 'function')) break;
    if (seen.has(current)) break;
    seen.add(current);
    const raw = safeGet(current, '__raw');
    if (raw !== undefined && raw !== null && raw !== IMAGES_UNREADABLE) {
      current = raw;
      continue;
    }
    const inner = safeGet(current, 'image') !== IMAGES_UNREADABLE ? safeGet(current, 'image') : undefined;
    const next = inner !== undefined && inner !== null
      ? inner
      : (safeGet(current, 'source') !== IMAGES_UNREADABLE ? safeGet(current, 'source') : undefined);
    if (next && (typeof next === 'object' || typeof next === 'function')) {
      current = next;
      continue;
    }
    break;
  }
  return current;
}

function normalizeFilterOption(spec) {
  const sampling = safeGet(spec, 'sampling');
  const imageRendering = safeGet(spec, 'imageRendering');
  const filter = safeGet(spec, 'filter');
  const samplingStr = sampling === IMAGES_UNREADABLE || sampling === undefined || sampling === null
    ? ''
    : safeString(sampling).trim().toLowerCase().replace(/_/g, '-');
  const renderingStr = imageRendering === IMAGES_UNREADABLE || imageRendering === undefined || imageRendering === null
    ? ''
    : safeString(imageRendering).trim().toLowerCase().replace(/_/g, '-');
  const filterStr = filter === IMAGES_UNREADABLE || filter === undefined || filter === null
    ? ''
    : safeString(filter).trim().toLowerCase().replace(/_/g, '-');
  const hintNearest = (s) => s === 'nearest' || s === 'pixelated' || s === 'crisp-edges';
  if (hintNearest(samplingStr)) return 'nearest';
  if (samplingStr === '') {
    if (hintNearest(renderingStr)) return 'nearest';
  }
  if (filterStr === 'nearest') return 'nearest';
  return 'linear';
}

function normalizeWrapOption(spec) {
  const wrap = safeGet(spec, 'wrap');
  const wrapS = safeGet(spec, 'wrapS');
  const wrapT = safeGet(spec, 'wrapT');
  const norm = (v, fallback) => {
    const s = typeof v === 'string' ? v.trim().toLowerCase().replace(/_/g, '-') : '';
    if (s === 'repeat') return 'repeat';
    if (s === 'mirrored-repeat' || s === 'mirror-repeat') return 'mirrored-repeat';
    if (s === 'clamp' || s === 'clamp-to-edge' || s === 'clamp_to_edge') return 'clamp';
    return fallback;
  };
  const base = norm(wrap, 'clamp');
  return `${norm(wrapS, base)}/${norm(wrapT, base)}`;
}

// The texture manager accepts exactly one wrap mode ('clamp' | 'repeat') and
// applies it to BOTH WRAP_S and WRAP_T. Collapse a requested (wrapS, wrapT)
// pair to that single applied mode so the cache key always reflects the GL
// state actually issued: 'repeat' only when BOTH axes repeat, else 'clamp'
// (the previous "either axis repeat" rule silently uploaded REPEAT on the
// clamp axis). 'mirrored-repeat' has no manager support and maps to the same
// applied 'clamp' state as an explicit clamp, so both share one texture.
function effectiveWrapMode(wrapKey) {
  const parts = typeof wrapKey === 'string' ? wrapKey.split('/') : ['clamp', 'clamp'];
  return parts[0] === 'repeat' && parts[1] === 'repeat' ? 'repeat' : 'clamp';
}

function normalizeBooleanVariant(spec, names, defaultValue = false) {
  for (const name of names) {
    const v = safeGet(spec, name);
    if (v === IMAGES_UNREADABLE || v === undefined || v === null) continue;
    if (typeof v === 'string') {
      const s = v.trim().toLowerCase();
      if (s === 'true' || s === '1' || s === 'yes' || s === 'premultiply' || s === 'premultiplied') return true;
      if (s === 'false' || s === '0' || s === 'no' || s === 'none' || s === 'unpremultiplied') return false;
      continue;
    }
    return Boolean(v);
  }
  return defaultValue;
}

function normalizeColorSpaceOption(spec) {
  const atlasObjRaw = safeGet(spec, 'atlas');
  const atlasObj = atlasObjRaw && typeof atlasObjRaw === 'object' ? atlasObjRaw : null;
  const optionsObjRaw = safeGet(spec, 'options');
  const optionsObj = optionsObjRaw && typeof optionsObjRaw === 'object' ? optionsObjRaw : null;
  for (const candidate of [spec, atlasObj, optionsObj]) {
    const v = safeGet(candidate, 'colorSpace');
    if (v === undefined || v === null || v === IMAGES_UNREADABLE) continue;
    const s = safeString(v).trim().toLowerCase();
    if (s) return s;
  }
  return 'srgb';
}

function normalizeAtlasVariant(spec) {
  const atlas = safeGet(spec, 'atlas');
  const parts = [];
  if (typeof atlas === 'string' || typeof atlas === 'number') {
    parts.push(`id=${safeString(atlas)}`);
  } else if (atlas && typeof atlas === 'object') {
    const aid = safeGet(atlas, 'id');
    if (aid !== undefined && aid !== null && aid !== IMAGES_UNREADABLE) parts.push(`id=${safeString(aid)}`);
  }
  // Only atlas-identity fields are texture identity. Draw-time UV windows
  // (uvRect / atlasRect / subRect / region) select a sub-range of an already
  // uploaded full texture at draw time; keying them multiplied GPU uploads
  // for different crops of the same image. Every read below is guarded so a
  // hostile array (throwing .map) or options Proxy (throwing ownKeys) can
  // never throw synchronously out of key derivation (never-throws contract).
  for (const key of ['atlasKey', 'atlasId', 'atlasPage', 'pageIndex']) {
    const v = safeGet(spec, key);
    if (v === undefined || v === null || v === IMAGES_UNREADABLE) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      parts.push(`${key}=${safeString(v)}`);
    } else if (typeof v === 'object') {
      try {
        if (Array.isArray(v)) {
          parts.push(`${key}=[${v.map((item) => safeString(item)).join(',')}]`);
        } else {
          const keys = ['x', 'y', 'width', 'height', 'w', 'h', 'u0', 'v0', 'u1', 'v1']
            .map((k) => [k, safeGet(v, k)])
            .filter(([, val]) => val !== undefined && val !== IMAGES_UNREADABLE)
            .map(([k, val]) => `${k}:${safeString(val)}`);
          if (keys.length) parts.push(`${key}={${keys.join(',')}}`);
        }
      } catch (_hostileAtlasValue) {
        // Unreadable identity value: skip the field rather than throw.
      }
    }
  }
  const atlasOpts = safeGet(spec, 'atlasOptions');
  if (atlasOpts && typeof atlasOpts === 'object' && !Array.isArray(atlasOpts)) {
    let sortedKeys;
    try {
      sortedKeys = Object.keys(atlasOpts).sort();
    } catch (_hostileOwnKeys) {
      sortedKeys = null;
    }
    if (sortedKeys !== null) {
      for (const k of sortedKeys) {
        const v = safeGet(atlasOpts, k);
        if (v === undefined || v === IMAGES_UNREADABLE) continue;
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
          parts.push(`atlas.${k}=${safeString(v)}`);
        }
      }
    }
  }
  return parts.sort().join('|');
}

function readVersionOf(spec) {
  for (const key of ['version', 'revision', 'rev', 'generation']) {
    const v = safeGet(spec, key);
    const encoded = safeVersionValue(v);
    if (encoded !== '') return encoded;
  }
  return '';
}

// Bounded per-pipeline memo for descriptor key derivation. Per-frame requests
// re-present the same descriptor object; the derived record is a pure function
// of the descriptor's current field values, so a cached record is reused only
// after confirming every key-relevant field (and nested atlas/source image
// identity) still reads back identical. In-place option/version/URL edits
// therefore re-derive instead of serving a stale key. Specs whose identity is
// a content hash of readable pixel bytes are never memoized (the hash must see
// in-place buffer edits), and the cache is bounded so transient descriptors
// cannot leak.
const KEY_MEMO_LIMIT = 512;
const STRING_SPEC_LIMIT = 512;
const stringImageSpecs = new Map();
const KEY_MEMO_FIELDS = Object.freeze([
  'src', 'url', 'href', 'key', 'source', 'data', 'image',
  'sampling', 'imageRendering', 'filter', 'wrap', 'wrapS', 'wrapT',
  'premultiply', 'premultiplyAlpha', 'premultipliedAlpha', 'flipY', 'flipYWebGL',
  'colorSpace', 'atlas', 'atlasKey', 'atlasId', 'atlasPage', 'pageIndex', 'atlasOptions', 'options',
  'version', 'revision', 'rev', 'generation', 'baseUrl',
  'width', 'height', 'naturalWidth', 'naturalHeight', 'page',
]);

function internStringImageSpec(src) {
  let spec = stringImageSpecs.get(src);
  if (spec === undefined) {
    spec = Object.freeze({ src });
    if (stringImageSpecs.size >= STRING_SPEC_LIMIT) {
      const oldest = stringImageSpecs.keys().next().value;
      if (oldest !== undefined) stringImageSpecs.delete(oldest);
    }
    stringImageSpecs.set(src, spec);
  }
  return spec;
}

function memoizableSpec(spec) {
  if (spec === null || typeof spec !== 'object') return false;
  try {
    if (Array.isArray(spec)) return false;
    const proto = Object.getPrototypeOf(spec);
    return proto === Object.prototype || proto === null;
  } catch (_protoError) {
    return false;
  }
}

function sameMemoValue(a, b) {
  if (a === b) return true;
  return typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b);
}

function sameMemoSignature(cur, captured) {
  if (Array.isArray(captured) && Array.isArray(cur)) {
    if (captured.length !== cur.length) return false;
    for (let i = 0; i < captured.length; i += 1) {
      if (!sameMemoValue(cur[i], captured[i])) return false;
    }
    return true;
  }
  return sameMemoValue(cur, captured);
}

function atlasOptionsSnapshot(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  let keys;
  try {
    keys = Object.keys(value).sort();
  } catch (_hostileOwnKeys) {
    return value;
  }
  const parts = [];
  for (const k of keys) {
    const v = safeGet(value, k);
    if (v === undefined || v === IMAGES_UNREADABLE) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      parts.push(`${k}=${safeString(v)}`);
    }
  }
  return parts.join('|');
}

function keyMemoAtlasSignature(atlas) {
  return atlas && typeof atlas === 'object' ? [safeGet(atlas, 'id'), safeGet(atlas, 'colorSpace')] : null;
}

function keyMemoNestedSignature(raw) {
  if (raw === null || raw === undefined || raw === IMAGES_UNREADABLE) return null;
  if (typeof raw !== 'object' && typeof raw !== 'function') return raw;
  return [
    raw,
    safeGet(raw, 'src'),
    safeGet(raw, '__raw'),
    safeGet(raw, 'image'),
    safeGet(raw, 'source'),
    safeGet(raw, 'data'),
    safeGet(raw, 'ok'),
    safeGet(raw, 'failed'),
    safeGet(raw, 'error'),
    safeGet(raw, 'id'),
    safeGet(raw, 'colorSpace'),
    safeGet(raw, 'width'),
    safeGet(raw, 'height'),
    safeGet(raw, 'naturalWidth'),
    safeGet(raw, 'naturalHeight'),
    canonicalizeSourceHandle(raw),
  ];
}

function captureKeyMemoFields(spec) {
  const fields = new Map();
  for (const name of KEY_MEMO_FIELDS) fields.set(name, safeGet(spec, name));
  fields.set('@atlas', keyMemoAtlasSignature(safeGet(spec, 'atlas')));
  const optionsObj = fields.get('options');
  fields.set('@options.colorSpace', optionsObj && typeof optionsObj === 'object' ? safeGet(optionsObj, 'colorSpace') : null);
  fields.set('@atlasOptions', atlasOptionsSnapshot(fields.get('atlasOptions')));
  fields.set('@source', keyMemoNestedSignature(safeGet(spec, 'source')));
  fields.set('@image', keyMemoNestedSignature(safeGet(spec, 'image')));
  return fields;
}

function keyMemoFieldsStillMatch(spec, fields) {
  for (const [name, captured] of fields) {
    if (name === '@atlas') {
      if (!sameMemoSignature(keyMemoAtlasSignature(safeGet(spec, 'atlas')), captured)) return false;
      continue;
    }
    if (name === '@options.colorSpace') {
      const optionsObj = safeGet(spec, 'options');
      const cur = optionsObj && typeof optionsObj === 'object' ? safeGet(optionsObj, 'colorSpace') : null;
      if (!sameMemoValue(cur, captured)) return false;
      continue;
    }
    if (name === '@atlasOptions') {
      if (!sameMemoValue(atlasOptionsSnapshot(safeGet(spec, 'atlasOptions')), captured)) return false;
      continue;
    }
    if (name === '@source') {
      if (!sameMemoSignature(keyMemoNestedSignature(safeGet(spec, 'source')), captured)) return false;
      continue;
    }
    if (name === '@image') {
      if (!sameMemoSignature(keyMemoNestedSignature(safeGet(spec, 'image')), captured)) return false;
      continue;
    }
    if (!sameMemoValue(safeGet(spec, name), captured)) return false;
  }
  return true;
}

function mapAtlasFormat(format) {
  const f = String(format === undefined || format === null ? 'r8' : format).toLowerCase();
  if (f === 'r8' || f === 'alpha') return 'r8';
  if (f === 'rgba8' || f === 'rgba') return 'rgba8';
  return 'rgba8';
}

function normalizeExternalTextures(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'function' || value instanceof Map || Array.isArray(value) || ArrayBuffer.isView(value)) return value;
  if (typeof value === 'object') return value;
  throw airAssemblyError(
    AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
    'createAssemblyTexturePipeline: externalTextures must be a function, Map, array, or page-keyed object',
  );
}

function lookupExternal(external, page) {
  if (external === null) return null;
  let raw;
  if (typeof external === 'function') raw = external(page);
  else if (external instanceof Map) raw = external.get(page);
  else if (Array.isArray(external) || ArrayBuffer.isView(external)) raw = external[page];
  else if (typeof external === 'object' && Object.prototype.hasOwnProperty.call(external, page)) raw = external[page];
  return raw === undefined || raw === null ? null : raw;
}

function makeIdentityTracker() {
  const ids = new WeakMap();
  let nextId = 1;
  return function identityOf(value) {
    if (!value || (typeof value !== 'object' && typeof value !== 'function')) return 0;
    let id = ids.get(value);
    if (id === undefined) {
      id = nextId;
      nextId += 1;
      ids.set(value, id);
    }
    return id;
  };
}

function asByteView(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

// Complete content hash of a page pixel buffer (two independent 32-bit accumulators over 32-bit
// words when aligned, falling back to bytes). ~0.7ms for a 1024x2048 r8 page; the pipeline only
// calls it when a page's structural signature or atlas content token changed since the last sync.
export function hashPagePixels(data) {
  const bytes = asByteView(data);
  if (!bytes) return 'nodata';
  const len = bytes.byteLength;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  let offset = 0;
  if ((bytes.byteOffset & 3) === 0 && len >= 4) {
    const words = len >>> 2;
    const view = new Uint32Array(bytes.buffer, bytes.byteOffset, words);
    for (let i = 0; i < words; i += 1) {
      const word = view[i];
      h1 = Math.imul(h1 ^ word, 0x01000193) >>> 0;
      h2 = Math.imul((h2 + word) | 0, 0x85ebca6b) >>> 0;
      h2 = ((h2 << 13) | (h2 >>> 19)) >>> 0;
    }
    offset = words * 4;
  }
  for (let i = offset; i < len; i += 1) {
    const byte = bytes[i];
    h1 = Math.imul(h1 ^ byte, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (byte + 0x9e37), 0x85ebca6b) >>> 0;
  }
  return `${len}:${h1.toString(16)}:${h2.toString(16)}`;
}

const PAGE_BAND_HEIGHT = 32;

function hashByteRange(bytes, byteStart, byteEnd) {
  const end = byteEnd < bytes.byteLength ? byteEnd : bytes.byteLength;
  let h1 = (0x811c9dc5 ^ (end - byteStart)) >>> 0;
  let h2 = 0x9e3779b9;
  let i = byteStart;
  if (((bytes.byteOffset + byteStart) & 3) === 0 && end - byteStart >= 4) {
    const words = (end - byteStart) >>> 2;
    const view = new Uint32Array(bytes.buffer, bytes.byteOffset + byteStart, words);
    for (let w = 0; w < words; w += 1) {
      const word = view[w];
      h1 = Math.imul(h1 ^ word, 0x01000193) >>> 0;
      h2 = Math.imul((h2 + word) | 0, 0x85ebca6b) >>> 0;
      h2 = ((h2 << 13) | (h2 >>> 19)) >>> 0;
    }
    i = byteStart + words * 4;
  }
  for (; i < end; i += 1) {
    const byte = bytes[i];
    h1 = Math.imul(h1 ^ byte, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (byte + 0x9e37), 0x85ebca6b) >>> 0;
  }
  let out = (h1 ^ Math.imul(h2 ^ (h1 >>> 16), 0x85ebca6b)) >>> 0;
  out ^= out >>> 16;
  out = Math.imul(out, 0x7feb352d) >>> 0;
  out ^= out >>> 15;
  out = Math.imul(out, 0x846ca68b) >>> 0;
  out ^= out >>> 16;
  return out >>> 0;
}

/**
 * @param {object} options
 * @param {object} options.gl WebGL2 context (or compatible mock)
 * @param {object} [options.atlas] air-font glyph atlas
 * @param {object} [options.manager] prebuilt createTextureManager instance
 * @param {number} [options.maxTextureBytes]
 * @param {*} [options.externalTextures]
 */
export function createAssemblyTexturePipeline(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw airAssemblyError(AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, 'createAssemblyTexturePipeline: options object is required');
  }
  const gl = options.gl;
  if (!gl || (typeof gl !== 'object' && typeof gl !== 'function')) {
    throw airAssemblyError(AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, 'createAssemblyTexturePipeline: options.gl is required');
  }
  const atlas = options.atlas && typeof options.atlas === 'object' ? options.atlas : null;
  const externalTextures = normalizeExternalTextures(options.externalTextures);
  const identityOf = makeIdentityTracker();
  const atlasTracker = trackAtlasMutations(atlas);
  const pageTracker = atlasTracker && atlasTracker.tracksPages ? atlasTracker : null;
  let manager;
  if (options.manager && typeof options.manager === 'object' && typeof options.manager.createTexture === 'function') {
    manager = options.manager;
  } else {
    try {
      manager = createTextureManager({
        gl,
        maxTextureBytes: options.maxTextureBytes,
      });
    } catch (err) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.TEXTURE_MANAGER_FAILED,
        `createAssemblyTexturePipeline: createTextureManager failed: ${errorMessage(err)}`,
        { cause: err },
      );
    }
  }

  const entries = new Map();
  const imageRecords = new Map();
  const imageRecordsByKey = new Map();
  const imageSourceIndex = new Map();
  const imagePages = new Map();
  const pageEpochs = new Map();
  const urlEpochs = new Map();
  const contentVersionSeqs = new Map();
  const imageInflight = new Map();
  const imageEpochs = new Map();
  const recordsByContentKey = new Map();
  const keyMemo = new Map();
  const baseUrlOption = safeGet(options, 'baseUrl');
  const baseUrl = typeof baseUrlOption === 'string' ? baseUrlOption : null;
  const optionsDecodeImage = safeGet(options, 'decodeImage');
  const decodeImageOption = typeof optionsDecodeImage === 'function' ? optionsDecodeImage : null;
  const optionsLoadImage = safeGet(options, 'loadImage');
  const loadImageOption = typeof optionsLoadImage === 'function' ? optionsLoadImage : null;
  let frameUploads = 0;
  let totalUploads = 0;
  let hashCalls = 0;
  let imageUploads = 0;
  let imageDedupeHits = 0;
  let imageReleases = 0;
  let imageInFlightDedupeHits = 0;
  let nextImageToken = 1;
  let disposed = false;

  function releaseEntry(entry) {
    if (!entry) return;
    try {
      manager.release(entry.texId);
    } catch (_releaseError) {
      // Best-effort release; destroyAll covers final teardown.
    }
  }

  function destroyOrReleaseImageTexture(texId) {
    if (texId === undefined || texId === null) return;
    try {
      if (typeof manager.release === 'function') {
        manager.release(texId);
        return;
      }
      if (typeof manager.destroyTexture === 'function') {
        manager.destroyTexture(texId);
        return;
      }
      if (typeof manager.deleteTexture === 'function') {
        manager.deleteTexture(texId);
      }
    } catch (_releaseError) {
      // Best-effort release; destroyAll covers final teardown.
    }
  }

  function retireImageRecord(record) {
    if (!record || record.retired) return;
    record.retired = true;
    for (const page of Array.from(record.pages)) {
      const binding = imagePages.get(page);
      if (binding && binding.record === record) imagePages.delete(page);
    }
    record.pages.clear();
    if (imageRecords.get(record.key) === record) {
      imageRecords.delete(record.key);
      unregisterImageRecordKey(record);
    }
    // The records map is keyed by version; remove only THIS record's entry
    // so a same-contentKey sibling version stays findable (and bound pages
    // on it are untouched).
    if (record.key && imageRecordsByKey.get(record.key) === record) imageRecordsByKey.delete(record.key);
    if (record.sourceIndexKey) {
      const srcSet = imageSourceIndex.get(record.sourceIndexKey);
      if (srcSet) {
        srcSet.delete(record);
        if (srcSet.size === 0) imageSourceIndex.delete(record.sourceIndexKey);
      }
    }
    // Bump only this versioned key's epoch: a last-alias release or orphan
    // cleanup must not stale-out unrelated in-flight loads for the same
    // resource. Whole-resource invalidation bumps the contentKey epoch
    // explicitly before retiring.
    imageEpochs.set(record.key, (imageEpochs.get(record.key) || 0) + 1);
    destroyOrReleaseImageTexture(record.texId);
    imageReleases += 1;
  }

  function imageSourceIndexKeyOf(desc) {
    // Source-handle reuse is only valid when BOTH specs identify the same
    // canonical URL (or both omit a URL). Two explicit, different URLs must
    // never merge via a shared mutable source wrapper.
    if (!desc.sourceHandle) return null;
    const urlPart = desc.url !== null && desc.url !== undefined ? `url:${desc.url}` : 'nourl';
    return `${urlPart}|h:${desc.sourceHandleId}|${desc.optionsSuffix}|v=${encodeURIComponent(desc.version)}`;
  }

  function registerImageSourceIndex(record, desc) {
    const idxKey = imageSourceIndexKeyOf(desc);
    if (!idxKey) return;
    record.sourceIndexKey = idxKey;
    let set = imageSourceIndex.get(idxKey);
    if (!set) {
      set = new Set();
      imageSourceIndex.set(idxKey, set);
    }
    set.add(record);
  }

  function recordMatchesDims(record, width, height) {
    if (!record) return false;
    if (width === null || width === undefined || height === null || height === undefined) return true;
    return record.width === width && record.height === height;
  }

  // Indexed by contentKey -> versioned record keys (mirrors imageRecords
  // insertion order) so unchanged-resource lookups never scan every record.
  function findCurrentRecordForContent(contentKey) {
    if (!contentKey) return null;
    const keySet = recordsByContentKey.get(contentKey);
    if (!keySet) return null;
    const latestVersion = latestContentVersionToken(contentKey);
    let fallback = null;
    for (const key of keySet) {
      const record = imageRecords.get(key);
      if (!record || record.retired || record.contentKey !== contentKey) continue;
      if (latestVersion !== '' && record.version === latestVersion) return record;
      if (!fallback) fallback = record;
    }
    return fallback;
  }

  function findReusableRecord(desc, width, height) {
    const exact = imageRecords.get(desc.key);
    if (exact && !exact.retired && recordMatchesDims(exact, width, height)) {
      return exact;
    }
    const idxKey = imageSourceIndexKeyOf(desc);
    if (idxKey) {
      const set = imageSourceIndex.get(idxKey);
      if (set) {
        for (const candidate of set) {
          if (!candidate.retired && recordMatchesDims(candidate, width, height)
            && candidate.version === desc.version) {
            return candidate;
          }
        }
      }
    }
    // Version-agnostic content lookup, used when the request omitted dims
    // (decode-by-URL) or the version: prefer the latest noted version's
    // record so a post-decode upload dedups against the already-live
    // texture instead of uploading a duplicate. An explicit version pins
    // the lookup to that version, never to the newest noted one.
    if (desc.version === '') {
      const contentHit = findCurrentRecordForContent(desc.contentKey);
      if (contentHit && recordMatchesDims(contentHit, width, height)) {
        return contentHit;
      }
    }
    return null;
  }

  function noteSupersededVersion(contentKey, epochKey) {
    const versionedSet = imageRecordsByKey.get(contentKey);
    if (versionedSet) {
      for (const record of Array.from(versionedSet)) {
        if (record.retired) continue;
        if (record.pages.size > 0) {
          // Pages on OTHER pages still bind this record (and a page bound to
          // it necessarily requested this version). Keep it alive until its
          // last alias unbinds via releaseImageTexture/invalidation.
          record.superseded = true;
          continue;
        }
        retireImageRecord(record);
      }
    }
    if (epochKey) imageEpochs.set(epochKey, (imageEpochs.get(epochKey) || 0) + 1);
  }

  function retireSupersededVersions(desc) {
    // Deliberately NOT called from createSharedImageRecord: registering a
    // newer version must not unbind/free records other pages still use.
    // Supersession is recorded via noteSupersededVersion at the points where
    // a version is known-superseded (explicit invalidate / dispose paths).
    void desc;
  }

  function registerImageRecord(record) {
    const prev = imageRecords.get(record.key);
    if (prev && prev !== record) unregisterImageRecordKey(prev);
    imageRecords.set(record.key, record);
    let keySet = recordsByContentKey.get(record.contentKey);
    if (!keySet) {
      keySet = new Set();
      recordsByContentKey.set(record.contentKey, keySet);
    }
    keySet.add(record.key);
  }

  function unregisterImageRecordKey(record) {
    if (!record || !record.contentKey) return;
    const keySet = recordsByContentKey.get(record.contentKey);
    if (!keySet) return;
    keySet.delete(record.key);
    if (keySet.size === 0) recordsByContentKey.delete(record.contentKey);
  }

  function trackRecordByKey(record) {
    let set = imageRecordsByKey.get(record.contentKey);
    if (!set) {
      set = new Set();
      imageRecordsByKey.set(record.contentKey, set);
    }
    set.add(record);
  }

  function currentImageEpoch(key) {
    return imageEpochs.get(key) || 0;
  }

  function resolveSpecDims(spec, fallbackSource) {
    const directW = safePositiveInt(safeGet(spec, 'width'));
    const directH = safePositiveInt(safeGet(spec, 'height'));
    if (directW && directH) return { width: directW, height: directH };
    const nw = safePositiveInt(safeGet(spec, 'naturalWidth'));
    const nh = safePositiveInt(safeGet(spec, 'naturalHeight'));
    if (nw && nh) return { width: nw, height: nh };
    const img = safeGet(spec, 'image');
    if (img && typeof img === 'object') {
      const iw = safePositiveInt(safeGet(img, 'width')) || safePositiveInt(safeGet(img, 'naturalWidth'));
      const ih = safePositiveInt(safeGet(img, 'height')) || safePositiveInt(safeGet(img, 'naturalHeight'));
      if (iw && ih) return { width: iw, height: ih };
    }
    if (fallbackSource && typeof fallbackSource === 'object') {
      const sw = safePositiveInt(safeGet(fallbackSource, 'width')) || safePositiveInt(safeGet(fallbackSource, 'naturalWidth'));
      const sh = safePositiveInt(safeGet(fallbackSource, 'naturalHeight')) || safePositiveInt(safeGet(fallbackSource, 'height'));
      if (sw && sh) return { width: sw, height: sh };
    }
    return { width: null, height: null };
  }

  function extractImagePayload(spec) {
    const directSource = safeGet(spec, 'source');
    if (directSource !== undefined && directSource !== null && directSource !== IMAGES_UNREADABLE) {
      return { source: directSource, data: null };
    }
    const directData = safeGet(spec, 'data');
    if (directData !== undefined && directData !== null && directData !== IMAGES_UNREADABLE) {
      return { source: null, data: directData };
    }
    const imageField = safeGet(spec, 'image');
    if (imageField !== undefined && imageField !== null && imageField !== IMAGES_UNREADABLE) {
      if (typeof imageField === 'object') {
        const innerSource = safeGet(imageField, 'source');
        if (innerSource && innerSource !== IMAGES_UNREADABLE) return { source: innerSource, data: null };
        const innerData = safeGet(imageField, 'data');
        if (innerData && innerData !== IMAGES_UNREADABLE) return { source: null, data: innerData };
        if (safeGet(imageField, 'ok') === false || safeGet(imageField, 'failed') === true || safeGet(imageField, 'error')) {
          return { source: null, data: null };
        }
      }
      return { source: imageField, data: null };
    }
    return { source: null, data: null };
  }

  function extractUrlCandidate(spec) {
    const directSrc = safeGet(spec, 'src');
    if (typeof directSrc === 'string' && directSrc.trim() !== '') return directSrc;
    const urlField = safeGet(spec, 'url');
    if (typeof urlField === 'string' && urlField.trim() !== '') return urlField;
    const href = safeGet(spec, 'href');
    if (typeof href === 'string' && href.trim() !== '') return href;
    const key = safeGet(spec, 'key');
    if (typeof key === 'string' && key.trim() !== '') return key;
    const imageField = safeGet(spec, 'image');
    if (imageField && typeof imageField === 'object') {
      const innerSrc = safeGet(imageField, 'src');
      if (typeof innerSrc === 'string' && innerSrc.trim() !== '') return innerSrc;
    }
    const sourceObj = safeGet(spec, 'source');
    if (sourceObj && typeof sourceObj === 'object') {
      const innerSrc = safeGet(sourceObj, 'src');
      if (typeof innerSrc === 'string' && innerSrc.trim() !== '') return innerSrc;
    }
    return null;
  }

  function dataContentToken(data) {
    if (data instanceof ArrayBuffer) return hashPagePixels(data);
    if (ArrayBuffer.isView(data)) return hashPagePixels(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    if (Array.isArray(data)) return `arr:${data.length}:${hashPagePixels(Uint8Array.from(data))}`;
    return `ref:${identityOf(data)}`;
  }

  function describeImageKey(spec) {
    if (!memoizableSpec(spec)) return describeImageKeyUncached(spec);
    const cached = keyMemo.get(spec);
    if (cached && keyMemoFieldsStillMatch(spec, cached.fields)) return cached.desc;
    const desc = describeImageKeyUncached(spec);
    if (cached) keyMemo.delete(spec);
    const data = desc.payload.data;
    const hashableData = data !== null && data !== undefined
      && (data instanceof ArrayBuffer || ArrayBuffer.isView(data) || Array.isArray(data));
    if (!hashableData) {
      if (keyMemo.size >= KEY_MEMO_LIMIT) {
        const oldest = keyMemo.keys().next().value;
        if (oldest !== undefined) keyMemo.delete(oldest);
      }
      keyMemo.set(spec, { fields: captureKeyMemoFields(spec), desc });
    }
    return desc;
  }

  function describeImageKeyUncached(spec) {
    const url = extractUrlCandidate(spec);
    const rawData = safeGet(spec, 'data');
    const payload = extractImagePayload(spec);
    const filter = normalizeFilterOption(spec);
    const wrapKey = normalizeWrapOption(spec);
    const wrap = effectiveWrapMode(wrapKey);
    const requestedPremultiply = normalizeBooleanVariant(spec, ['premultiply', 'premultiplyAlpha', 'premultipliedAlpha'], false);
    const requestedFlipY = normalizeBooleanVariant(spec, ['flipY', 'flipYWebGL'], false);
    const requestedColorSpace = normalizeColorSpaceOption(spec);
    const atlasVariant = normalizeAtlasVariant(spec);
    const version = readVersionOf(spec);
    const format = 'rgba8';
    // Per-spec base URL (P2-6): scroll-time re-registration callers may
    // carry the loader base URL on each descriptor; the
    // pipeline-construction baseUrl wins when present.
    const specBaseUrlRaw = safeGet(spec, 'baseUrl');
    const specBaseUrl = typeof specBaseUrlRaw === 'string' && specBaseUrlRaw.trim() !== '' ? specBaseUrlRaw : null;
    const effectiveBaseUrl = baseUrl || specBaseUrl;
    const canonicalUrl = url !== null ? normalizeCanonicalUrl(url, effectiveBaseUrl) : null;
    let identityPart;
    if (url !== null) {
      identityPart = `url:${JSON.stringify(canonicalUrl)}`;
    } else if (payload.source !== null) {
      identityPart = `src:${identityOf(canonicalizeSourceHandle(payload.source))}`;
    } else if (payload.data !== null) {
      identityPart = `data:${identityOf(payload.data)}:${dataContentToken(payload.data)}`;
    } else if (rawData !== IMAGES_UNREADABLE && rawData !== undefined) {
      identityPart = `data:${identityOf(rawData)}`;
    } else {
      identityPart = `obj:${identityOf(spec)}`;
    }
    const dims = resolveSpecDims(spec, payload.source);
    // Upload-applied transforms only: flipY/premultiply are applied below
    // for readable pixel payloads; for opaque sources the manager pins the
    // unpack flags off, so they key as the applied (false) state. The
    // manager has no colorSpace support (always sRGB upload), so non-sRGB
    // requests key as the applied srgb state too — keys never claim
    // variants the upload does not produce.
    const readablePixels = payload.data !== null && (payload.data instanceof ArrayBuffer || ArrayBuffer.isView(payload.data) || Array.isArray(payload.data));
    const appliedPremultiply = readablePixels ? requestedPremultiply : false;
    const appliedFlipY = readablePixels ? requestedFlipY : false;
    const appliedColorSpace = 'srgb';
    // Dimension-independent resource key: never embed size=. The record's
    // own width/height are matched in findReusableRecord, so a pre-decode
    // request without dims and a sync request with dims resolve to the
    // same contentKey (and the same epoch/version tracking).
    const baseContent = [
      identityPart,
      `fmt=${format}`,
      `filter=${filter}`,
      `wrap=${wrap}`,
      `premultiply=${appliedPremultiply ? 1 : 0}`,
      `flipY=${appliedFlipY ? 1 : 0}`,
      `colorSpace=${encodeURIComponent(appliedColorSpace)}`,
    ];
    if (atlasVariant !== '') baseContent.push(`atlas=${encodeURIComponent(atlasVariant)}`);
    const contentKey = baseContent.join(';');
    const versionedKey = version !== '' ? `${contentKey};v=${encodeURIComponent(version)}` : contentKey;
    const optionsSuffix = contentKey.slice(identityPart.length);
    const sourceHandle = payload.source !== null ? canonicalizeSourceHandle(payload.source) : null;
    return {
      key: versionedKey,
      contentKey,
      optionsSuffix,
      sourceHandle: sourceHandle && (typeof sourceHandle === 'object' || typeof sourceHandle === 'function') ? sourceHandle : null,
      sourceHandleId: sourceHandle ? identityOf(sourceHandle) : 0,
      version,
      url: canonicalUrl,
      filter,
      wrap,
      wrapKey,
      premultiply: appliedPremultiply,
      flipY: appliedFlipY,
      requestedPremultiply,
      requestedFlipY,
      colorSpace: appliedColorSpace,
      requestedColorSpace,
      atlasVariant,
      format,
      dims,
      payload,
    };
  }

  function publicImageEntry(record, page, spec) {
    if (!record) return null;
    const entryPage = Number.isInteger(page) ? page : record.page;
    // Per-page wrapper cached on the record: every page sharing one record
    // gets its own entry object whose `.page` is that page (the previous
    // worker cached one shared entry, so all pages reported the first
    // caller's page). The underlying texId/record are shared.
    if (!record.pageEntries) record.pageEntries = new Map();
    const cached = record.pageEntries.get(entryPage);
    if (cached) return cached;
    const entry = {
      texId: record.texId,
      page: entryPage,
      width: record.width,
      height: record.height,
      filter: record.filter,
      wrap: record.wrap === 'clamp' ? 'clamp' : record.wrap,
      src: record.src,
      key: record.key,
      resourceKey: record.contentKey,
      premultiply: record.premultiply,
      flipY: record.flipY,
      colorSpace: record.colorSpace,
      version: record.version,
      record,
    };
    try {
      Object.defineProperty(entry, 'handle', {
        get() { return getHandleForRecord(record); },
        enumerable: false,
        configurable: true,
      });
    } catch (_defineError) {
      // Non-fatal convenience field.
    }
    record.pageEntries.set(entryPage, entry);
    if (record.page === null || record.page === undefined) record.page = entryPage;
    return entry;
  }

  function getHandleForRecord(record) {
    if (!record || record.retired) return null;
    try {
      if (typeof manager.getTextureHandle === 'function') {
        return manager.getTextureHandle(record.texId);
      }
      if (typeof manager.getHandle === 'function') {
        return manager.getHandle(record.texId);
      }
    } catch (_handleError) {
      return null;
    }
    return null;
  }

  function applyPixelTransforms(data, width, height, flipY, premultiply) {
    if (!flipY && !premultiply) return data;
    let bytes = null;
    if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
    else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    else if (Array.isArray(data)) bytes = Uint8Array.from(data);
    else return data;
    const out = new Uint8Array(bytes);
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

  function createSharedImageRecord(spec, desc, createOpts, explicitDims) {
    const width = createOpts.width;
    const height = createOpts.height;
    let texId;
    try {
      texId = manager.createTexture(createOpts);
    } catch (err) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.TEXTURE_MANAGER_FAILED,
        `createAssemblyTexturePipeline: image createTexture failed (${width}x${height} rgba8): ${errorMessage(err)}`,
        { cause: err },
      );
    }
    const wrapPublic = createOpts.wrap;
    const originalData = desc.payload.data !== null ? desc.payload.data : (createOpts.data !== undefined ? createOpts.data : null);
    const record = {
      texId,
      key: desc.key,
      contentKey: desc.contentKey,
      page: Number.isInteger(safeGet(spec, 'page')) ? safeGet(spec, 'page') : null,
      pageEntries: new Map(),
      width,
      height,
      filter: desc.filter,
      wrap: wrapPublic,
      wrapKey: desc.wrapKey || desc.wrap,
      src: desc.url || (typeof safeGet(spec, 'src') === 'string' ? safeGet(spec, 'src') : null),
      url: desc.url,
      premultiply: desc.premultiply,
      flipY: desc.flipY,
      colorSpace: desc.colorSpace,
      requestedPremultiply: desc.requestedPremultiply,
      requestedFlipY: desc.requestedFlipY,
      requestedColorSpace: desc.requestedColorSpace,
      format: desc.format,
      version: desc.version,
      versionToken: readVersionOf(spec),
      sourceRef: createOpts.source !== undefined ? createOpts.source : null,
      dataRef: createOpts.data !== undefined ? createOpts.data : originalData,
      dataToken: originalData !== null && originalData !== undefined ? dataContentToken(originalData) : '',
      sourceToken: createOpts.source !== undefined && createOpts.source !== null
        ? identityOf(canonicalizeSourceHandle(createOpts.source))
        : 0,
      atlasVariant: desc.atlasVariant,
      dimsExplicit: explicitDims,
      pages: new Set(),
      retired: false,
      superseded: false,
    };
    // No retireSupersededVersions here (see P1-2): registering this record
    // must never unbind or free same-contentKey records other pages bind.
    registerImageRecord(record);
    trackRecordByKey(record);
    registerImageSourceIndex(record, desc);
    imageUploads += 1;
    return record;
  }

  function buildCreateOptions(spec, desc, dims) {
    const filter = desc.filter;
    const wrap = desc.wrap === 'repeat' ? 'repeat' : 'clamp';
    const createOpts = {
      width: dims.width,
      height: dims.height,
      format: 'rgba8',
      filter: filter === 'nearest' ? 'nearest' : 'linear',
      wrap,
    };
    if (desc.payload.data !== null) {
      createOpts.data = applyPixelTransforms(desc.payload.data, dims.width, dims.height, desc.flipY, desc.premultiply);
    } else if (desc.payload.source !== null) {
      createOpts.source = desc.payload.source;
    }
    return createOpts;
  }

  function bindPageToRecord(page, record) {
    const existing = imagePages.get(page);
    if (existing && existing.record !== record) {
      retirePageBinding(page);
    }
    imagePages.set(page, { record });
    record.pages.add(page);
    bumpPageEpoch(page);
  }

  function retirePageBinding(page, opts = undefined) {
    const binding = imagePages.get(page);
    if (!binding) return false;
    imagePages.delete(page);
    const record = binding.record;
    if (record) {
      record.pages.delete(page);
      if (record.pages.size === 0 && !record.retired && opts?.keepUnbound !== true) {
        retireImageRecord(record);
      }
    }
    return true;
  }

  function latestContentVersionToken(contentKey) {
    return contentVersionSeqs.get(contentKey) || '';
  }

  function noteContentRequest(contentKey, version) {
    if (version !== '') contentVersionSeqs.set(contentKey, version);
    return version;
  }

  // Cheap structural signature (no pixel scan): page/buffer identity, dimensions, format, byte
  // length, glyphCount and shelf identity/cursor.
  function structuralSignature(page) {
    const bytes = asByteView(page.data);
    const byteLength = bytes ? bytes.byteLength : 0;
    const shelf = page.shelf && typeof page.shelf === 'object' ? page.shelf : null;
    const shelfId = shelf ? identityOf(shelf) : 0;
    const shelfCursor = shelf ? `${shelf.cursorX},${shelf.cursorY},${shelf.shelfHeight}` : '-';
    const glyphCount = Number.isInteger(page.glyphCount) ? page.glyphCount : 0;
    return [
      `${page.width}x${page.height}`,
      mapAtlasFormat(page.format),
      byteLength,
      identityOf(page),
      identityOf(page.data),
      glyphCount,
      shelfId,
      shelfCursor,
    ].join(':');
  }

  function tokenOf(page) {
    return pageTracker ? pageTracker.pageToken(page) : null;
  }

  function bandLayoutFor(width, height, format) {
    const rowBytes = width * (format === 'r8' ? 1 : 4);
    const bandBytes = PAGE_BAND_HEIGHT * rowBytes;
    const bandCount = height > 0 ? Math.ceil(height / PAGE_BAND_HEIGHT) : 0;
    return { rowBytes, bandBytes, bandCount };
  }

  function hashBands(bytes, bandCount, bandBytes, target) {
    const out = target && target.length === bandCount ? target : new Uint32Array(bandCount);
    for (let band = 0; band < bandCount; band += 1) {
      const startByte = band * bandBytes;
      out[band] = hashByteRange(bytes, startByte, startByte + bandBytes);
    }
    hashCalls += 1;
    return out;
  }

  function digestBandHashes(bandHashes, byteLength) {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < bandHashes.length; i += 1) {
      const word = bandHashes[i];
      h1 = Math.imul(h1 ^ word, 0x01000193) >>> 0;
      h2 = Math.imul((h2 + word) | 0, 0x85ebca6b) >>> 0;
    }
    return `${byteLength}:${h1.toString(16)}:${h2.toString(16)}`;
  }

  function pushChangedBandSpans(entry, page, bytes, layout, nextHashes, signature, token, reason) {
    const { rowBytes, bandBytes } = layout;
    const bandHeight = PAGE_BAND_HEIGHT;
    const previousHashes = entry.bandHashes;
    const committed = new Uint32Array(previousHashes);
    const bandCount = layout.bandCount;
    try {
      for (let band = 0; band < bandCount;) {
        if (nextHashes[band] === previousHashes[band]) {
          band += 1;
          continue;
        }
        const spanStartBand = band;
        band += 1;
        while (band < bandCount && nextHashes[band] !== previousHashes[band]) {
          band += 1;
        }
        const y = spanStartBand * bandHeight;
        const spanEndRow = Math.min(band * bandHeight, page.height, Math.floor(bytes.byteLength / rowBytes));
        const spanH = spanEndRow - y;
        const startByte = spanStartBand * bandBytes;
        const endByte = startByte + spanH * rowBytes;
        if (spanH <= 0 || endByte <= startByte) continue;
        manager.updateSubTexture(entry.texId, {
          x: 0,
          y,
          width: page.width,
          height: spanH,
          data: bytes.subarray(startByte, endByte),
        });
        frameUploads += 1;
        totalUploads += 1;
        for (let b = spanStartBand; b < band; b += 1) committed[b] = nextHashes[b];
      }
    } catch (err) {
      entry.bandHashes = committed;
      entry.contentHash = digestBandHashes(committed, bytes.byteLength);
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.TEXTURE_MANAGER_FAILED,
        `createAssemblyTexturePipeline: updateSubTexture failed for page ${page.pageIndex} (${reason}): ${errorMessage(err)}`,
        { cause: err },
      );
    }
    entry.bandHashes = nextHashes;
    entry.signature = signature;
    entry.pageRef = page;
    entry.dataRef = page.data;
    entry.contentHash = digestBandHashes(nextHashes, bytes.byteLength);
    entry.contentToken = token;
    return true;
  }

  function ensurePageTexture(page) {
    const pageIndex = page.pageIndex;
    const format = mapAtlasFormat(page.format);
    let entry = entries.get(pageIndex);
    if (entry && (entry.width !== page.width || entry.height !== page.height || entry.format !== format)) {
      releaseEntry(entry);
      entries.delete(pageIndex);
      entry = null;
    }
    const bytes = asByteView(page.data);
    if (!bytes) return null;
    const signature = structuralSignature(page);
    const layout = bandLayoutFor(page.width, page.height, format);
    if (!entry) {
      let texId;
      try {
        texId = manager.createTexture({
          width: page.width,
          height: page.height,
          format,
          filter: 'linear',
          wrap: 'clamp',
          data: bytes,
        });
      } catch (err) {
        throw airAssemblyError(
          AIR_ASSEMBLY_ERROR.TEXTURE_MANAGER_FAILED,
          `createAssemblyTexturePipeline: createTexture failed for page ${pageIndex} (${page.width}x${page.height} ${format}): ${errorMessage(err)}`,
          { cause: err },
        );
      }
      const bandHashes = hashBands(bytes, layout.bandCount, layout.bandBytes, null);
      entry = {
        texId,
        width: page.width,
        height: page.height,
        format,
        signature,
        pageRef: page,
        dataRef: page.data,
        bandHeight: PAGE_BAND_HEIGHT,
        bandHashes,
        contentHash: digestBandHashes(bandHashes, bytes.byteLength),
        contentToken: tokenOf(page),
      };
      entries.set(pageIndex, entry);
      frameUploads += 1;
      totalUploads += 1;
      return entry;
    }
    const token = tokenOf(page);
    if (pageTracker && entry.signature === signature && token === entry.contentToken) {
      return entry;
    }
    const nextHashes = hashBands(bytes, layout.bandCount, layout.bandBytes, new Uint32Array(layout.bandCount));
    pushChangedBandSpans(entry, page, bytes, layout, nextHashes, signature, token, 'content-changed');
    return entry;
  }

  function syncAtlasPages() {
    if (disposed || !atlas || typeof atlas.getPages !== 'function') return;
    const pages = atlas.getPages();
    const live = new Set();
    for (const page of pages) {
      if (!page || !Number.isInteger(page.pageIndex)) continue;
      live.add(page.pageIndex);
      ensurePageTexture(page);
    }
    for (const [pageIndex, entry] of Array.from(entries.entries())) {
      if (live.has(pageIndex)) continue;
      releaseEntry(entry);
      entries.delete(pageIndex);
    }
  }

  function getTexture(page) {
    if (typeof page !== 'number' || !Number.isInteger(page)) {
      const external = lookupExternal(externalTextures, page);
      return external === undefined ? null : external;
    }
    const entry = entries.get(page);
    if (entry) {
      try {
        return manager.getTextureHandle(entry.texId);
      } catch (_handleError) {
        return null;
      }
    }
    const binding = imagePages.get(page);
    if (binding && binding.record && !binding.record.retired) {
      const handle = getHandleForRecord(binding.record);
      if (handle !== null && handle !== undefined) return handle;
    }
    return lookupExternal(externalTextures, page);
  }

  /**
   * Create (or return) the GL texture entry for a decoded image resource in the reserved image
   * page-id space. `source` is an uploadable decoded image handle (ImageBitmap / canvas / image
   * element); `data` is an optional tightly packed RGBA8 pixel buffer. Multiple pages requesting
   * the same canonical image identity (normalized URL or source handle + content-affecting
   * options) share one underlying GL texture.
   */
  function createImageTexture(spec = {}) {
    if (disposed) {
      throw airAssemblyError(AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, 'createAssemblyTexturePipeline: pipeline has been disposed');
    }
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      throw airAssemblyError(AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, 'createAssemblyTexturePipeline: createImageTexture requires a descriptor object');
    }
    const page = safeGet(spec, 'page');
    if (!Number.isInteger(page) || page < 0) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
        `createAssemblyTexturePipeline: image page must be a non-negative integer, got ${safeString(page)}`,
      );
    }
    if (entries.has(page)) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
        `createAssemblyTexturePipeline: image page ${page} collides with a glyph atlas page`,
      );
    }
    const payload = extractImagePayload(spec);
    const widthRaw = safeGet(spec, 'width');
    const heightRaw = safeGet(spec, 'height');
    const inferredDims = (widthRaw === undefined || widthRaw === null || heightRaw === undefined || heightRaw === null)
      ? resolveSpecDims(spec, payload.source)
      : null;
    const widthInput = (widthRaw === undefined || widthRaw === null) && inferredDims ? inferredDims.width : widthRaw;
    const heightInput = (heightRaw === undefined || heightRaw === null) && inferredDims ? inferredDims.height : heightRaw;
    const widthNum = typeof widthInput === 'number' ? widthInput : safeNumberCoerce(widthInput);
    const heightNum = typeof heightInput === 'number' ? heightInput : safeNumberCoerce(heightInput);
    if (!Number.isInteger(widthNum) || widthNum <= 0 || !Number.isInteger(heightNum) || heightNum <= 0) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
        `createAssemblyTexturePipeline: image dimensions must be positive integers, got ${safeString(widthInput)}x${safeString(heightInput)}`,
      );
    }
    if (!payload.source && !payload.data) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
        'createAssemblyTexturePipeline: createImageTexture requires source (decoded image) or data (RGBA8 pixels)',
      );
    }

    const desc = describeImageKey(spec);
    noteContentRequest(desc.contentKey, desc.version);
    // Per-spec baseUrl for the rebind comparison (P2-6); pipeline option wins.
    const specBaseUrlRaw = safeGet(spec, 'baseUrl');
    const effectiveBaseUrl = baseUrl || (typeof specBaseUrlRaw === 'string' && specBaseUrlRaw.trim() !== '' ? specBaseUrlRaw : null);
    const existing = imagePages.get(page);
    if (existing && !existing.record.retired) {
      const forceReload = safeGet(spec, 'reload') === true || safeGet(spec, 'force') === true || safeGet(spec, 'invalidate') === true;
      const explicitVersionBump = desc.version !== '' && desc.version !== existing.record.version;
      // A URL-less repeat on the same page is the established per-page
      // idempotent hit (the base contract returned the existing entry for
      // the page regardless of the repeat's options; pool re-stamps omit
      // src and pass fresh wrapper objects). Only an explicit version
      // bump, reload flag, or a different pixel payload rebinds — the
      // pixel-token check preserves P2-1 for bare-data updates.
      if (!forceReload && !explicitVersionBump && extractUrlCandidate(spec) === null) {
        const differentPixels = desc.payload.data !== null
          && existing.record.dataToken !== ''
          && existing.record.dataToken !== dataContentToken(desc.payload.data);
        const differentSource = desc.payload.source !== null
          && existing.record.sourceToken !== 0
          && desc.sourceHandleId !== 0
          && desc.sourceHandleId !== existing.record.sourceToken
          && existing.record.url === null;
        // Payload-kind switch (pixels over a source-bound page, or a source
        // over a pixels-bound page) is a genuine rebind even without src.
        const kindChanged = (desc.payload.data !== null && existing.record.dataRef === null && existing.record.dataToken === '')
          || (desc.payload.source !== null && existing.record.sourceRef === null && existing.record.dataRef !== null);
        if (!differentPixels && !differentSource && !kindChanged) {
          imageDedupeHits += 1;
          return publicImageEntry(existing.record, page, spec);
        }
      }
      const explicitSrcUrl = desc.url;
      // A URL-less repeat on the same page (same source handle / pixels,
      // e.g. a pool re-stamp that omits src) is the established per-page
      // idempotent hit; a URL-less request changes identity only when it
      // carries a different payload (payloadChanged below) or the bound
      // record's options no longer match (optionsChanged below). Keying
      // srcChanged on "record has a URL" re-uploaded an identical repeat.
      const srcChanged = explicitSrcUrl !== null
        ? (existing.record.url !== null
          ? explicitSrcUrl !== existing.record.url
          : (existing.record.src !== null
            ? explicitSrcUrl !== normalizeCanonicalUrl(existing.record.src, effectiveBaseUrl)
            : true))
        : false;
      // Payload identity matters for bare (URL-less) re-uploads: rebinding a
      // URL-bound page with new pixels/a new source handle must upload, not
      // silently return the old URL entry (P2-1). With an explicit URL the
      // URL is the identity; a fresh decode of it is the same content
      // unless version/reload says otherwise.
      const payloadChanged = explicitSrcUrl === null && desc.payload.data !== null
        ? existing.record.dataToken !== dataContentToken(desc.payload.data)
        : (explicitSrcUrl === null && desc.payload.source !== null
          ? desc.sourceHandleId === 0 || desc.sourceHandleId !== existing.record.sourceToken
          : false);
      const optionsChanged = desc.filter !== existing.record.filter
        || desc.wrap !== existing.record.wrap
        || desc.premultiply !== existing.record.premultiply
        || desc.flipY !== existing.record.flipY
        || desc.colorSpace !== existing.record.colorSpace
        || (explicitSrcUrl !== null && desc.contentKey !== existing.record.contentKey)
        || (widthNum !== existing.record.width || heightNum !== existing.record.height);
      if (!forceReload && !explicitVersionBump && !srcChanged && !payloadChanged && !optionsChanged) {
        imageDedupeHits += 1;
        return publicImageEntry(existing.record, page, spec);
      }
      retirePageBinding(page);
      bumpPageEpoch(page);
    }

    let record = findReusableRecord(desc, widthNum, heightNum);

    if (!record) {
      const createOptions = buildCreateOptions(spec, desc, { width: widthNum, height: heightNum });
      record = createSharedImageRecord(spec, desc, createOptions, true);
    } else {
      imageDedupeHits += 1;
    }
    bindPageToRecord(page, record);
    return publicImageEntry(record, page, spec);
  }

  function safeNumberCoerce(value) {
    try {
      return Number(value);
    } catch (_error) {
      return NaN;
    }
  }

  function safeCallAsync(fn, thisArg, args) {
    try {
      return Promise.resolve(fn.apply(thisArg, args));
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(errorMessage(err)));
    }
  }

  function normalizeDecodedResult(decoded, spec) {
    if (decoded === null || decoded === undefined) {
      throw airAssemblyError(AIR_ASSEMBLY_ERROR.IMAGE_DECODE_FAILED, 'createAssemblyTexturePipeline: image decode returned no image');
    }
    if (typeof decoded !== 'object' && typeof decoded !== 'function') {
      throw airAssemblyError(AIR_ASSEMBLY_ERROR.IMAGE_DECODE_FAILED, 'createAssemblyTexturePipeline: image decode returned a non-object');
    }
    if (safeGet(decoded, 'ok') === false || safeGet(decoded, 'failed') === true) {
      const err = safeGet(decoded, 'error');
      const message = err ? errorMessage(err) : `image load failed for ${describeImageKey(spec).url || '<source>'}`;
      throw airAssemblyError(AIR_ASSEMBLY_ERROR.IMAGE_DECODE_FAILED, `createAssemblyTexturePipeline: ${message}`, { cause: err });
    }
    if (decoded instanceof ArrayBuffer || ArrayBuffer.isView(decoded)) {
      const merged = Object.assign(Object.create(Object.getPrototypeOf(spec) || Object.prototype), spec);
      try {
        merged.data = decoded;
      } catch (_assignError) {
        return { data: decoded };
      }
      return merged;
    }
    const hasDirectPayload = safeGet(decoded, 'source') !== undefined || safeGet(decoded, 'image') !== undefined || safeGet(decoded, 'data') !== undefined;
    if (!hasDirectPayload && (typeof decoded === 'object')) {
      return { ...spec, source: decoded };
    }
    return { ...spec, ...decoded };
  }

  function hasInlineImagePayload(spec) {
    const p = extractImagePayload(spec);
    return Boolean(p.source || p.data);
  }

  function resolveImageLoader(spec, desc) {
    const customLoad = safeGet(spec, 'loadImage');
    if (typeof customLoad === 'function') {
      return (s, d) => safeCallAsync(customLoad, spec, [s, d]);
    }
    const customDecode = safeGet(spec, 'decodeImage');
    if (typeof customDecode === 'function') {
      return (s, d) => safeCallAsync(customDecode, spec, [d.url || s, s, d]);
    }
    if (loadImageOption) {
      return (s, d) => safeCallAsync(loadImageOption, null, [s, d]);
    }
    if (decodeImageOption) {
      return (s, d) => safeCallAsync(decodeImageOption, null, [d.url || s, s, d]);
    }
    const platformOption = safeGet(options, 'platform');
    const platformDecode = platformOption && typeof platformOption === 'object'
      ? safeGet(platformOption, 'decodeImage')
      : undefined;
    if (typeof platformDecode === 'function') {
      return (s, d) => safeCallAsync(platformDecode, platformOption, [d.url || s]);
    }
    const envOption = safeGet(options, 'env');
    const envDecode = envOption && typeof envOption === 'object' ? safeGet(envOption, 'decodeImage') : undefined;
    if (typeof envDecode === 'function') {
      return (s, d) => safeCallAsync(envDecode, envOption, [d.url || s]);
    }
    return null;
  }

  function loadImageTexture(spec = {}, extraOptions = undefined) {
    // Fast path (synchronous, guarded): normalization + key derivation run
    // inside try/catch so a hostile spec rejects cleanly via the returned
    // promise instead of throwing synchronously (P2-5), while concurrent
    // identical same-tick calls can still share the in-flight promise
    // (P2-4). Anything that throws here becomes an immediate rejection
    // with no in-flight entry to leak.
    let normalized;
    let desc;
    let page;
    try {
      const extra = extraOptions && typeof extraOptions === 'object' ? extraOptions : {};
      normalized = typeof spec === 'string'
        ? (Object.keys(extra).length ? { src: spec, ...extra } : internStringImageSpec(spec))
        : (spec && typeof spec === 'object' && !Array.isArray(spec)
          ? (Object.keys(extra).length ? { ...spec, ...extra } : spec)
          : { ...extra });
      if (disposed) {
        return Promise.reject(airAssemblyError(AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, 'createAssemblyTexturePipeline: pipeline has been disposed'));
      }
      desc = describeImageKey(normalized);
      const pageRaw = safeGet(normalized, 'page');
      page = Number.isInteger(pageRaw) && pageRaw >= 0 ? pageRaw : null;
      if (page !== null && entries.has(page)) {
        return Promise.reject(airAssemblyError(
          AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
          `createAssemblyTexturePipeline: image page ${page} collides with a glyph atlas page`,
        ));
      }
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(errorMessage(err)));
    }
    const rawSpecObject = spec && typeof spec === 'object' ? spec : normalized;
      const capturedVersionToken = readVersionOf(rawSpecObject);
      const capturedSrcRef = safeGet(rawSpecObject, 'src');
      const startEpoch = currentImageEpoch(desc.contentKey);
      const startUrlEpoch = desc.url !== null ? (urlEpochs.get(desc.url) || 0) : 0;
      const startPageEpoch = page !== null ? (pageEpochs.get(page) || 0) : 0;
      const versionSeq = noteContentRequest(desc.contentKey, desc.version);
      void versionSeq;

      // The version/epoch check keys on the dimension-independent
      // contentKey captured at request time; decodedDesc.contentKey is
      // identical for the same resource whether or not dims were known.
      const isStillCurrent = () => {
        if (disposed) return false;
        if (currentImageEpoch(desc.contentKey) !== startEpoch) return false;
        if (desc.version !== '' && desc.version !== latestContentVersionToken(desc.contentKey)) return false;
        if (desc.url !== null && (urlEpochs.get(desc.url) || 0) !== startUrlEpoch) return false;
        if (readVersionOf(rawSpecObject) !== capturedVersionToken) return false;
        if (safeGet(rawSpecObject, 'src') !== capturedSrcRef) return false;
        return true;
      };

      // The current record for this resource (latest noted version first).
      const currentRecordForRequest = () => findCurrentRecordForContent(desc.contentKey);

      const bindResolved = (record, targetPage, expectedPageEpoch) => {
        let effective = record && !record.retired ? record : null;
        if (!effective) {
          // Stale resolution: never bind over the caller's page, never
          // retire the live newer record — serve the current record for
          // the resource instead (only if this page's generation is still
          // the one the request started from).
          if (targetPage !== null && (pageEpochs.get(targetPage) || 0) !== expectedPageEpoch) return null;
          effective = currentRecordForRequest();
          if (!effective) return null;
        }
        const tp = Number.isInteger(targetPage) && targetPage >= 0 ? targetPage : null;
        const scheduleUnreferencedCleanup = () => {
          Promise.resolve().then(() => {
            if (!effective.retired && effective.pages.size === 0) retireImageRecord(effective);
          });
        };
        if (tp !== null) {
          if (entries.has(tp)) {
            scheduleUnreferencedCleanup();
            return null;
          }
          if ((pageEpochs.get(tp) || 0) !== expectedPageEpoch) {
            // The page was rebound/released after this request started:
            // the late result must not overwrite the newer binding.
            scheduleUnreferencedCleanup();
            return null;
          }
          bindPageToRecord(tp, effective);
          return publicImageEntry(effective, tp, normalized);
        }
        return publicImageEntry(effective, effective.page, normalized);
      };

      const wReady = desc.dims.width;
      const hReady = desc.dims.height;
      const ready = findReusableRecord(desc, wReady, hReady);
      if (ready && !ready.retired) {
        const bound = page !== null ? imagePages.get(page) : null;
        // An explicit version pins the lookup: only the exact-version
        // record is ready. A versionless request (and the decoded upload
        // path, where dims may be missing) uses the latest noted version.
        const exactVersionHit = desc.version !== '' && ready.version === desc.version;
        const versionlessHit = desc.version === '' && ready === findCurrentRecordForContent(desc.contentKey);
        const pageFreeForReady = page === null || !bound || bound.record === ready || bound.record.retired
          || bound.record.contentKey !== desc.contentKey || bound.record.url !== ready.url;
        if ((exactVersionHit || versionlessHit) && pageFreeForReady) {
          imageDedupeHits += 1;
          return Promise.resolve(bindResolved(ready, page, startPageEpoch));
        }
        if (desc.version !== '' && !exactVersionHit && page !== null && bound && !bound.record.retired
          && bound.record.contentKey === desc.contentKey && bound.record.version === desc.version) {
          // Page was explicitly bound to the requested version synchronously
          // (e.g. createImageTexture v2) while this load was in flight; the
          // ready lookup missed dims/version shape, but the live binding is
          // current — keep it rather than decoding again.
          imageDedupeHits += 1;
          return Promise.resolve(publicImageEntry(bound.record, page, normalized));
        }
      }

      // In-flight registration happens synchronously in this plain
      // (non-async) function before returning, so concurrent same-tick
      // calls share one load and identical same-page calls return the
      // identical promise object (P2-4). Different-page callers share the
      // underlying load but get a per-page binding wrapper.
      const flightKey = `load|${desc.key}@e${startEpoch}:u${startUrlEpoch}`;
      const pageFlightKey = `${flightKey}|p${page}@g${startPageEpoch}`;
      const existingFlight = imageInflight.get(flightKey);
      if (existingFlight) {
        imageInFlightDedupeHits += 1;
        if (page !== null) {
          const samePageFlight = imageInflight.get(pageFlightKey);
          if (samePageFlight && samePageFlight.promise) return samePageFlight.promise;
        }
        const joined = existingFlight.promise.then((record) => bindResolved(record, page, startPageEpoch));
        imageInflight.set(pageFlightKey, { promise: joined, token: existingFlight.token });
        joined.then(
          () => { const cur = imageInflight.get(pageFlightKey); if (cur && cur.promise === joined) imageInflight.delete(pageFlightKey); },
          () => { const cur = imageInflight.get(pageFlightKey); if (cur && cur.promise === joined) imageInflight.delete(pageFlightKey); },
        );
        return joined;
      }

      const token = nextImageToken;
      nextImageToken += 1;

      const runPromise = (async () => {
        if (disposed) {
          throw airAssemblyError(AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, 'createAssemblyTexturePipeline: pipeline has been disposed');
        }
        const failedFlag = safeGet(rawSpecObject, 'failed');
        const statusFlag = safeGet(rawSpecObject, 'status');
        const errorField = safeGet(rawSpecObject, 'error');
        if (failedFlag === true || statusFlag === 'error' || statusFlag === 'failed' || (errorField && errorField !== IMAGES_UNREADABLE)) {
          const cause = errorField && errorField !== IMAGES_UNREADABLE ? errorField : undefined;
          throw airAssemblyError(
            AIR_ASSEMBLY_ERROR.IMAGE_DECODE_FAILED,
            `createAssemblyTexturePipeline: failed image record${desc.url ? ` (${desc.url})` : ''}${cause ? `: ${errorMessage(cause)}` : ''}`,
            cause ? { cause } : undefined,
          );
        }

        let candidateSpec = normalized;
        if (!hasInlineImagePayload(candidateSpec)) {
          const loader = resolveImageLoader(candidateSpec, desc);
          if (!loader) {
            throw airAssemblyError(
              AIR_ASSEMBLY_ERROR.IMAGE_DECODE_FAILED,
              `createAssemblyTexturePipeline: no source or decoder for image (${desc.url || 'unknown'})`,
            );
          }
          const decoded = await loader(candidateSpec, desc);
          const normalizedDecoded = normalizeDecodedResult(decoded, candidateSpec);
          candidateSpec = { ...candidateSpec, ...normalizedDecoded };
          // Content options from the original request (filter/wrap/premultiply/etc.) win when decoder omits them;
          // decoder dims/source/data override.
          for (const optKey of ['filter', 'wrap', 'sampling', 'imageRendering', 'premultiply', 'premultiplyAlpha', 'flipY', 'colorSpace', 'atlas']) {
            if (safeGet(normalized, optKey) !== undefined && safeGet(normalizedDecoded, optKey) === undefined) {
              candidateSpec[optKey] = safeGet(normalized, optKey);
            }
          }
        }

        if (!isStillCurrent()) {
          // Superseded (newer version noted, resource/url invalidated, or
          // dispose): never upload, never touch the newer record. The
          // binding layer resolves to the current record for the resource.
          return null;
        }

        const decodedDesc = describeImageKey(candidateSpec);
        let width = decodedDesc.dims.width;
        let height = decodedDesc.dims.height;
        if (!width || !height) {
          const dims = resolveSpecDims(candidateSpec, extractImagePayload(candidateSpec).source);
          width = width || dims.width;
          height = height || dims.height;
        }
        if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
          throw airAssemblyError(
            AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
            `createAssemblyTexturePipeline: image dimensions must be positive integers, got ${safeString(safeGet(candidateSpec, 'width'))}x${safeString(safeGet(candidateSpec, 'height'))}`,
          );
        }
        const payload = extractImagePayload(candidateSpec);
        if (!payload.source && !payload.data) {
          throw airAssemblyError(AIR_ASSEMBLY_ERROR.IMAGE_DECODE_FAILED, 'createAssemblyTexturePipeline: decoded image has neither source nor pixel data');
        }

        // If decoder resolved to a different URL (redirect) or version,
        // guard that key's epoch too. Re-check currency against the
        // decoded resource identity (same contentKey when dims only
        // differed; a genuinely different URL/version is a new resource
        // whose own epoch/version must still be current).
        const resolvedKeyEpoch = currentImageEpoch(decodedDesc.contentKey);
        const decodedStillCurrent = () => {
          if (disposed) return false;
          if (decodedDesc.contentKey === desc.contentKey) return isStillCurrent();
          if (currentImageEpoch(decodedDesc.contentKey) !== resolvedKeyEpoch) return false;
          if (decodedDesc.version !== '' && decodedDesc.version !== latestContentVersionToken(decodedDesc.contentKey)) return false;
          if (decodedDesc.url !== null && (urlEpochs.get(decodedDesc.url) || 0) !== (urlEpochs.get(decodedDesc.url) || 0)) return false;
          return !disposed;
        };

        const alreadyReady = findReusableRecord(decodedDesc, width, height);
        if (alreadyReady) {
          imageDedupeHits += 1;
          return alreadyReady;
        }

        // Upload-level in-flight dedup (e.g. two aliases resolving to the same underlying resource key).
        const uploadFlightKey = `upload|${decodedDesc.key}@e${resolvedKeyEpoch}:u${decodedDesc.url !== null ? (urlEpochs.get(decodedDesc.url) || 0) : 0}`;
        let uploadFlight = imageInflight.get(uploadFlightKey);
        if (uploadFlight) {
          imageInFlightDedupeHits += 1;
          const record = await uploadFlight.promise;
          if (!decodedStillCurrent()) return null;
          return record;
        }

        const uploadToken = nextImageToken;
        nextImageToken += 1;
        // Allow an async upload backend hook when provided; otherwise synchronous GL upload on microtask.
        const uploadHook = typeof safeGet(candidateSpec, 'uploadTexture') === 'function'
          ? safeGet(candidateSpec, 'uploadTexture')
          : null;
        const uploadBody = (async () => {
          let createOptions = buildCreateOptions(candidateSpec, decodedDesc, { width, height });
          if (uploadHook) {
            const custom = await safeCallAsync(uploadHook, candidateSpec, [createOptions, candidateSpec]);
            if (!decodedStillCurrent()) return null;
            if (custom && typeof custom === 'object' && Number.isInteger(custom.texId)) {
              const rec = {
                texId: custom.texId,
                key: decodedDesc.key,
                contentKey: decodedDesc.contentKey,
                page,
                pageEntries: new Map(),
                width,
                height,
                filter: decodedDesc.filter,
                wrap: decodedDesc.wrap,
                wrapKey: decodedDesc.wrapKey,
                src: decodedDesc.url,
                url: decodedDesc.url,
                premultiply: decodedDesc.premultiply,
                flipY: decodedDesc.flipY,
                colorSpace: decodedDesc.colorSpace,
                requestedPremultiply: decodedDesc.requestedPremultiply,
                requestedFlipY: decodedDesc.requestedFlipY,
                requestedColorSpace: decodedDesc.requestedColorSpace,
                format: decodedDesc.format,
                version: decodedDesc.version,
                versionToken: readVersionOf(candidateSpec),
                sourceRef: payload.source,
                dataRef: payload.data,
                dataToken: payload.data !== null && payload.data !== undefined ? dataContentToken(payload.data) : '',
                sourceToken: payload.source !== null ? identityOf(canonicalizeSourceHandle(payload.source)) : 0,
                atlasVariant: decodedDesc.atlasVariant,
                dimsExplicit: true,
                pages: new Set(),
                retired: false,
                superseded: false,
              };
              registerImageRecord(rec);
              trackRecordByKey(rec);
              registerImageSourceIndex(rec, decodedDesc);
              imageUploads += 1;
              return rec;
            }
            if (custom !== undefined && custom !== null && typeof custom !== 'object') {
              createOptions = { ...createOptions, externalHandle: custom };
            }
          }
          if (!decodedStillCurrent() || disposed) return null;
          return createSharedImageRecord(candidateSpec, decodedDesc, createOptions, true);
        })();

        uploadFlight = { promise: uploadBody, token: uploadToken };
        imageInflight.set(uploadFlightKey, uploadFlight);
        try {
          return await uploadBody;
        } finally {
          const currentUploadFlight = imageInflight.get(uploadFlightKey);
          if (currentUploadFlight && currentUploadFlight.token === uploadToken) {
            imageInflight.delete(uploadFlightKey);
          }
        }
      })();

      imageInflight.set(flightKey, { promise: runPromise, token });
      runPromise.then(
        () => {
          const cur = imageInflight.get(flightKey);
          if (cur && cur.token === token) imageInflight.delete(flightKey);
        },
        () => {
          const cur = imageInflight.get(flightKey);
          if (cur && cur.token === token) imageInflight.delete(flightKey);
        },
      );
      const resultPromise = runPromise.then((record) => bindResolved(record, page, startPageEpoch));
      imageInflight.set(pageFlightKey, { promise: resultPromise, token });
      resultPromise.then(
        () => { const cur = imageInflight.get(pageFlightKey); if (cur && cur.promise === resultPromise) imageInflight.delete(pageFlightKey); },
        () => { const cur = imageInflight.get(pageFlightKey); if (cur && cur.promise === resultPromise) imageInflight.delete(pageFlightKey); },
      );
      return resultPromise;
  }

  function recordPageDataUpdate(record, data) {
    record.dataRef = data;
    record.dataToken = data !== null && data !== undefined ? dataContentToken(data) : '';
  }

  function isForwardDataUpdate(decoded) {
    if (!decoded || typeof decoded !== 'object') return false;
    if (ArrayBuffer.isView(decoded) || decoded instanceof ArrayBuffer) return true;
    const p = extractImagePayload(decoded);
    return Boolean(p.data);
  }

  function updateImageTexture(page, decoded = undefined) {
    if (disposed) {
      throw airAssemblyError(AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, 'createAssemblyTexturePipeline: pipeline has been disposed');
    }
    if (!Number.isInteger(page) || page < 0) {
      throw airAssemblyError(AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, 'createAssemblyTexturePipeline: updateImageTexture requires a non-negative integer page');
    }
    const existingBinding = imagePages.get(page);
    const prevRecord = existingBinding ? existingBinding.record : null;
    const prevSrc = prevRecord ? prevRecord.src : null;
    if (decoded === undefined) {
      if (!prevRecord) {
        throw airAssemblyError(AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, `createAssemblyTexturePipeline: no image texture bound to page ${page}`);
      }
      if (!prevRecord.sourceRef && !prevRecord.dataRef) {
        throw airAssemblyError(AIR_ASSEMBLY_ERROR.IMAGE_DECODE_FAILED, `createAssemblyTexturePipeline: no retained source for page ${page}`);
      }
      if (prevRecord.pages.size === 1 && prevRecord.sourceRef && typeof manager.updateSubTexture === 'function') {
        manager.updateSubTexture(prevRecord.texId, {
          x: 0, y: 0, width: prevRecord.width, height: prevRecord.height, source: prevRecord.sourceRef,
        });
        imageUploads += 1;
        return publicImageEntry(prevRecord, page, {});
      }
      decoded = prevRecord.sourceRef || prevRecord.dataRef;
    }
    if (decoded && typeof decoded === 'object' && typeof manager.updateSubTexture === 'function') {
      const updPayload = extractImagePayload(decoded);
      const w = safePositiveInt(safeGet(decoded, 'width')) || (prevRecord ? prevRecord.width : null);
      const h = safePositiveInt(safeGet(decoded, 'height')) || (prevRecord ? prevRecord.height : null);
      if (prevRecord && !prevRecord.retired && prevRecord.pages.size === 1 && updPayload.data && w === prevRecord.width && h === prevRecord.height
        && prevRecord.filter === normalizeFilterOption(decoded)
        && prevRecord.wrap === effectiveWrapMode(normalizeWrapOption(decoded))
        && readVersionOf(decoded) === prevRecord.version
        && prevRecord.premultiply === normalizeBooleanVariant(decoded, ['premultiply', 'premultiplyAlpha', 'premultipliedAlpha'], false)
        && prevRecord.flipY === normalizeBooleanVariant(decoded, ['flipY', 'flipYWebGL'], false)) {
        try {
          manager.updateSubTexture(prevRecord.texId, {
            x: 0, y: 0, width: w, height: h,
            data: applyPixelTransforms(updPayload.data, w, h, prevRecord.flipY, prevRecord.premultiply),
          });
        } catch (err) {
          throw airAssemblyError(
            AIR_ASSEMBLY_ERROR.TEXTURE_MANAGER_FAILED,
            `createAssemblyTexturePipeline: updateImageTexture failed: ${errorMessage(err)}`,
            { cause: err },
          );
        }
        recordPageDataUpdate(prevRecord, updPayload.data);
        imageUploads += 1;
        return publicImageEntry(prevRecord, page, decoded);
      }
    }
    const spec = decoded && typeof decoded === 'object' && !ArrayBuffer.isView(decoded) && !(decoded instanceof ArrayBuffer)
      ? { ...decoded, page, src: decoded.src !== undefined ? decoded.src : prevSrc }
      : { page, src: prevSrc, ...(decoded instanceof ArrayBuffer || ArrayBuffer.isView(decoded) ? { data: decoded } : { source: decoded }) };
    if (safeGet(spec, 'width') === undefined && prevRecord) spec.width = prevRecord.width;
    if (safeGet(spec, 'height') === undefined && prevRecord) spec.height = prevRecord.height;
    // A forwarded pixel payload is keyed by its own content, not by the
    // inherited previous URL: keeping prevSrc would make the fallback
    // rebind resolve to the previous (possibly shared) URL record and
    // silently drop the new pixels. Drop the inherited src (an explicit
    // src on the update still wins) so only this page rebinds to a fresh
    // upload keyed by the new payload identity (P2-3).
    if (isForwardDataUpdate(decoded) && safeGet(decoded, 'src') === undefined && safeGet(spec, 'src') === prevSrc) {
      delete spec.src;
    }
    return createImageTexture(spec);
  }

  function releaseImageTexture(target) {
    if (!Number.isInteger(target) || target < 0) return false;
    bumpPageEpoch(target);
    return retirePageBinding(target);
  }

  function bumpPageEpoch(page) {
    pageEpochs.set(page, (pageEpochs.get(page) || 0) + 1);
  }

  function bumpUrlEpoch(url) {
    if (typeof url !== 'string' || !url) return;
    const norm = normalizeCanonicalUrl(url, baseUrl);
    urlEpochs.set(norm, (urlEpochs.get(norm) || 0) + 1);
    imageEpochs.set(`url:${norm}`, currentImageEpoch(`url:${norm}`) + 1);
  }

  function invalidateImageTexture(target, options = undefined) {
    try {
      const opts = options && typeof options === 'object' ? options : {};
      if (target && typeof target === 'object' && Number.isInteger(safeGet(target, 'page')) && safeGet(target, 'page') >= 0) {
        target = safeGet(target, 'page');
      }
      if (Number.isInteger(target) && target >= 0) {
        bumpPageEpoch(target);
        const binding = imagePages.get(target);
        if (binding) {
          const rec = binding.record;
          if (rec && opts.allAliases === true && rec.contentKey) {
            imageEpochs.set(rec.contentKey, currentImageEpoch(rec.contentKey) + 1);
            return invalidateImageTexture(rec.url || rec.key, options);
          }
          return retirePageBinding(target);
        }
        return false;
      }
      let keyFilter = null;
      let contentKeysToBump = [];
      if (typeof target === 'string' && target.trim() !== '') {
        const normUrl = normalizeCanonicalUrl(target, baseUrl);
        bumpUrlEpoch(target);
        keyFilter = (record) => record.key === target
          || record.contentKey === target
          || record.url === normUrl
          || record.url === target.trim()
          || record.src === target.trim();
      } else if (target && typeof target === 'object') {
        const desc = describeImageKey(target);
        imageEpochs.set(desc.contentKey, currentImageEpoch(desc.contentKey) + 1);
        imageEpochs.set(desc.key, currentImageEpoch(desc.key) + 1);
        contentKeysToBump = [desc.contentKey];
        const rawUrl = extractUrlCandidate(target);
        const normUrl = rawUrl !== null ? normalizeCanonicalUrl(rawUrl, baseUrl) : null;
        if (rawUrl !== null) bumpUrlEpoch(rawUrl);
        keyFilter = (record) => record.key === desc.key
          || record.contentKey === desc.contentKey
          || (normUrl !== null && record.url === normUrl);
      } else {
        keyFilter = () => true;
      }
      const bumpOnly = opts.bumpOnly === true || opts.drop === false;
      let invalidated = 0;
      for (const record of Array.from(imageRecords.values())) {
        if (!record.retired && keyFilter(record)) {
          if (!contentKeysToBump.includes(record.contentKey)) contentKeysToBump.push(record.contentKey);
          imageEpochs.set(record.key, currentImageEpoch(record.key) + 1);
          if (bumpOnly) {
            continue;
          }
          retireImageRecord(record);
          invalidated += 1;
        }
      }
      // Whole-resource invalidation bumps the contentKey epoch exactly once
      // so every in-flight load for the resource (any version) is stale.
      for (const ck of contentKeysToBump) {
        imageEpochs.set(ck, currentImageEpoch(ck) + 1);
      }
      return invalidated;
    } catch (_invalidateError) {
      // Never-throws contract for malformed/hostile targets.
      return 0;
    }
  }

  function getImageTextureEntry(target) {
    if (Number.isInteger(target) && target >= 0) {
      const binding = imagePages.get(target);
      return binding ? publicImageEntry(binding.record, target, {}) : null;
    }
    if (typeof target === 'string') {
      const normUrl = normalizeCanonicalUrl(target, baseUrl);
      for (const record of imageRecords.values()) {
        if (!record.retired && (record.key === target || record.contentKey === target || record.url === normUrl || record.src === target)) {
          return publicImageEntry(record, record.page, {});
        }
      }
    }
    return null;
  }

  function texturesFor(page) {
    const handle = getTexture(page);
    return handle === null || handle === undefined ? undefined : handle;
  }

  function sync() {
    if (disposed) return { textureUploads: 0, textures: texturesFor };
    frameUploads = 0;
    syncAtlasPages();
    return { textureUploads: frameUploads, textures: texturesFor };
  }

  function isGlyphPageNumber(value) {
    if (typeof value === 'number' && Number.isInteger(value)) {
      if (entries.has(value)) return true;
      if (imagePages.has(value)) return false;
      if (value >= 0 && value < 65536) return true;
      return false;
    }
    if (value && typeof value === 'object') {
      return Number.isInteger(value.pageIndex);
    }
    return false;
  }

  function invalidate(target, options = undefined) {
    if (target === undefined || target === null) {
      if (!atlasTracker) return false;
      atlasTracker.invalidate();
      return true;
    }
    if (isGlyphPageNumber(target)) {
      if (!atlasTracker) return false;
      atlasTracker.invalidate(target);
      return true;
    }
    invalidateImageTexture(target, options);
    return true;
  }

  const adapter = {
    manager,
    getTexture,
    textures: texturesFor,
    sync,
    upload: sync,
    createImageTexture,
    loadImageTexture,
    loadImage: loadImageTexture,
    uploadImageTexture: loadImageTexture,
    getOrCreateImageTexture: loadImageTexture,
    getOrCreateImageTextureAsync: loadImageTexture,
    ensureImageTexture: loadImageTexture,
    updateImageTexture,
    releaseImageTexture,
    releasePage: releaseImageTexture,
    releaseImage: releaseImageTexture,
    invalidateImageTexture,
    invalidateImage: invalidateImageTexture,
    invalidateResource: invalidateImageTexture,
    getImageTextureEntry,
    getCanonicalImageKey(spec) {
      try {
        return describeImageKey(spec || {}).contentKey;
      } catch (_keyError) {
        return '';
      }
    },
    getStats() {
      const managerStats = typeof manager.getStats === 'function' ? manager.getStats() : null;
      let inflightCount = 0;
      for (const key of imageInflight.keys()) {
        if (!key.startsWith('upload|') && !key.includes('|p')) inflightCount += 1;
      }
      return {
        glyphPages: entries.size,
        totalGlyphUploads: totalUploads,
        frameGlyphUploads: frameUploads,
        contentHashes: hashCalls,
        atlasGeneration: atlasTracker ? atlasTracker.generation : 0,
        imageTextures: imageRecords.size,
        imageEntries: imagePages.size,
        imagePagesBound: imagePages.size,
        imagePages: Array.from(imagePages.keys()).sort((a, b) => a - b),
        imageUploads,
        imageDedupeHits,
        imageReleases,
        imageInFlightDedupeHits,
        imageInFlight: inflightCount,
        manager: managerStats,
      };
    },
    /**
     * Mark atlas pixels dirty after raw out-of-band edits (pass a glyph page to invalidate one
     * page, or omit it to re-hash every live glyph page on the next sync), or invalidate decoded
     * image textures by URL / page / descriptor.
     */
    invalidate,
    getTextureBinding() {
      return texturesFor;
    },
    destroyAll() {
      for (const entry of entries.values()) releaseEntry(entry);
      entries.clear();
      for (const record of Array.from(imageRecords.values())) {
        retireImageRecord(record);
      }
      imageRecords.clear();
      imageRecordsByKey.clear();
      recordsByContentKey.clear();
      imageSourceIndex.clear();
      imagePages.clear();
      pageEpochs.clear();
      urlEpochs.clear();
      contentVersionSeqs.clear();
      imageInflight.clear();
      imageEpochs.clear();
      keyMemo.clear();
      if (typeof manager.destroyAll === 'function') {
        try {
          manager.destroyAll();
        } catch (_destroyError) {
          // Best-effort cleanup.
        }
      }
      return { destroyed: true };
    },
    dispose() {
      if (disposed) return { disposed: true, alreadyDisposed: true };
      disposed = true;
      adapter.destroyAll();
      return { disposed: true, alreadyDisposed: false };
    },
  };
  return adapter;
}

export default createAssemblyTexturePipeline;
