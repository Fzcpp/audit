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
 *   - the full two-accumulator pixel hash runs only when a page's structural signature or content
 *     token changed since the last sync (or when atlas page tracking is unavailable), so dirty
 *     frames that never mutate the atlas perform zero pixel hashing and zero uploads;
 *   - raw out-of-band `page.data` edits bypass the atlas API; call
 *     `invalidateAtlasContent(atlas, page)` (or `pipeline.invalidate(page)`) so the next sync
 *     re-hashes those pages and re-uploads only pages whose pixels actually changed;
 *   - unchanged pages (and unchanged frames) are never re-uploaded;
 *   - `sync` returns `{ textureUploads, textures }` where `textures(page)` resolves a texture handle
 *     for the WebGL2 renderer's page bindings (glyph pages first, then decoded image textures
 *     registered through `createImageTexture`, then injected external textures);
 *   - decoded image textures (`createImageTexture({ page, width, height, source|data, filter, wrap })`)
 *     live in a reserved page-id space (air-assembly image resources start at 65536) and are
 *     created eagerly by the assembly image loader rather than on `sync`; they are never mixed
 *     with glyph page entries and are released on `destroyAll()` / `dispose()`;
 *   - `plan` is inspected only for accounting; GL textures for gradients are owned by air-render.
 *
 * Pure JS: GL context and optional external handles are injected; no host globals are touched.
 */

import { createTextureManager } from '../air-texture/texture-manager.mjs';
import { AIR_ASSEMBLY_ERROR, airAssemblyError, errorMessage } from './errors.mjs';
import { trackAtlasMutations } from './atlas-tracker.mjs';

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
  const imageEntries = new Map();
  let frameUploads = 0;
  let totalUploads = 0;
  let hashCalls = 0;
  let imageUploads = 0;
  let disposed = false;

  function releaseEntry(entry) {
    if (!entry) return;
    try {
      manager.release(entry.texId);
    } catch (_releaseError) {
      // Best-effort release; destroyAll covers final teardown.
    }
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

  function computeContentHash(bytes) {
    hashCalls += 1;
    return hashPagePixels(bytes);
  }

  function pushFullPageUpload(entry, page, signature, reason, knownHash) {
    const bytes = asByteView(page.data);
    if (!bytes) {
      entry.signature = signature;
      entry.pageRef = page;
      entry.dataRef = page.data;
      entry.contentHash = knownHash;
      entry.contentToken = tokenOf(page);
      return false;
    }
    try {
      manager.updateSubTexture(entry.texId, {
        x: 0,
        y: 0,
        width: page.width,
        height: page.height,
        data: bytes,
      });
    } catch (err) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.TEXTURE_MANAGER_FAILED,
        `createAssemblyTexturePipeline: updateSubTexture failed for page ${page.pageIndex} (${reason}): ${errorMessage(err)}`,
        { cause: err },
      );
    }
    frameUploads += 1;
    totalUploads += 1;
    entry.signature = signature;
    entry.pageRef = page;
    entry.dataRef = page.data;
    entry.contentHash = knownHash !== undefined ? knownHash : computeContentHash(bytes);
    entry.contentToken = tokenOf(page);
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
      entry = {
        texId,
        width: page.width,
        height: page.height,
        format,
        signature,
        pageRef: page,
        dataRef: page.data,
        contentHash: computeContentHash(bytes),
        contentToken: tokenOf(page),
      };
      entries.set(pageIndex, entry);
      frameUploads += 1;
      totalUploads += 1;
      return entry;
    }
    if (entry.signature !== signature) {
      // Page identity, counter, shelf or buffer changed: content definitely changed.
      pushFullPageUpload(entry, page, signature, 'content-changed');
      return entry;
    }
    if (!pageTracker) {
      // No atlas mutation tracking available: fall back to hashing on every sync.
      const hash = computeContentHash(bytes);
      if (hash !== entry.contentHash) {
        pushFullPageUpload(entry, page, signature, 'content-changed', hash);
      } else {
        entry.contentHash = hash;
        entry.pageRef = page;
        entry.dataRef = page.data;
      }
      return entry;
    }
    const token = tokenOf(page);
    if (token !== entry.contentToken) {
      // Atlas generation advanced without a structural change (for example an explicit
      // invalidation after raw out-of-band page edits): re-hash this page to verify content.
      const hash = computeContentHash(bytes);
      if (hash !== entry.contentHash) {
        pushFullPageUpload(entry, page, signature, 'content-changed', hash);
      } else {
        entry.contentHash = hash;
        entry.contentToken = token;
        entry.pageRef = page;
        entry.dataRef = page.data;
      }
    }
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
    const imageEntry = imageEntries.get(page);
    if (imageEntry) {
      try {
        return manager.getTextureHandle(imageEntry.texId);
      } catch (_imageHandleError) {
        return null;
      }
    }
    return lookupExternal(externalTextures, page);
  }

  /**
   * Create (or return) the GL texture for a decoded image resource in the reserved image page-id
   * space. `source` is an uploadable decoded image handle (ImageBitmap / canvas / image element);
   * `data` is an optional tightly packed RGBA8 pixel buffer.
   */
  function createImageTexture(spec = {}) {
    if (disposed) {
      throw airAssemblyError(AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, 'createAssemblyTexturePipeline: pipeline has been disposed');
    }
    if (!spec || typeof spec !== 'object') {
      throw airAssemblyError(AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, 'createAssemblyTexturePipeline: createImageTexture requires a descriptor object');
    }
    const page = spec.page;
    if (!Number.isInteger(page) || page < 0) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
        `createAssemblyTexturePipeline: image page must be a non-negative integer, got ${String(page)}`,
      );
    }
    if (entries.has(page)) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
        `createAssemblyTexturePipeline: image page ${page} collides with a glyph atlas page`,
      );
    }
    const existing = imageEntries.get(page);
    if (existing) return existing;
    const width = Number(spec.width);
    const height = Number(spec.height);
    if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
        `createAssemblyTexturePipeline: image dimensions must be positive integers, got ${String(spec.width)}x${String(spec.height)}`,
      );
    }
    const hasSource = spec.source !== undefined && spec.source !== null;
    const hasData = spec.data !== undefined && spec.data !== null;
    if (!hasSource && !hasData) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
        'createAssemblyTexturePipeline: createImageTexture requires source (decoded image) or data (RGBA8 pixels)',
      );
    }
    const filter = spec.filter === 'nearest' ? 'nearest' : 'linear';
    const wrap = spec.wrap === 'repeat' ? 'repeat' : 'clamp';
    const createOptions = {
      width,
      height,
      format: 'rgba8',
      filter,
      wrap,
      ...(hasData ? { data: spec.data } : { source: spec.source }),
    };
    let texId;
    try {
      texId = manager.createTexture(createOptions);
    } catch (err) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.TEXTURE_MANAGER_FAILED,
        `createAssemblyTexturePipeline: image createTexture failed for page ${page} (${width}x${height} rgba8): ${errorMessage(err)}`,
        { cause: err },
      );
    }
    const entry = {
      texId,
      page,
      width,
      height,
      filter,
      wrap,
      src: typeof spec.src === 'string' ? spec.src : null,
    };
    imageEntries.set(page, entry);
    imageUploads += 1;
    return entry;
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

  const adapter = {
    manager,
    getTexture,
    textures: texturesFor,
    sync,
    upload: sync,
    createImageTexture,
    getStats() {
      const managerStats = typeof manager.getStats === 'function' ? manager.getStats() : null;
      return {
        glyphPages: entries.size,
        totalGlyphUploads: totalUploads,
        frameGlyphUploads: frameUploads,
        contentHashes: hashCalls,
        atlasGeneration: atlasTracker ? atlasTracker.generation : 0,
        imageTextures: imageEntries.size,
        imageUploads,
        imagePages: Array.from(imageEntries.keys()).sort((a, b) => a - b),
        manager: managerStats,
      };
    },
    /**
     * Mark atlas pixels dirty after raw out-of-band edits (pass a page to invalidate one page, or
     * omit it to re-hash every live page on the next sync).
     */
    invalidate(page) {
      if (!atlasTracker) return false;
      atlasTracker.invalidate(page);
      return true;
    },
    getTextureBinding() {
      return texturesFor;
    },
    destroyAll() {
      for (const entry of entries.values()) releaseEntry(entry);
      entries.clear();
      for (const entry of imageEntries.values()) releaseEntry(entry);
      imageEntries.clear();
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
