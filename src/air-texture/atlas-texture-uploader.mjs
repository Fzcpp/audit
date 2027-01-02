// Glyph atlas texture uploader with dirty-rect coalescing for GPU uploads (M951).
// Pure JS, host-agnostic: GL context and atlas are injected, no node:/DOM usage.
//
// Contract:
// - sync(plan, ctx) -> { textureUploads, textures, texturesFor } mirrors the
//   `air-runtime` textureManager hook (called before renderer.drawPlan) and
//   flushes all coalesced dirty rects so every draw samples current pixels.
// - Glyph additions are tracked per page through the canonical page surface
//   contract (air-texture/atlas-dirty.mjs createGlyphPageSurface): glyph-atlas
//   pages and glyph-page allocators both expose getPixels/consumeDirtyRects/
//   getDirtyRects plus shelf/glyphCount, and glyph-atlas mutators (addGlyph /
//   addGlyphFromPlatform / ensureGlyph / loadPresetPage / clear) are also
//   wrapped so new placements are queued into textureManager's coalesced
//   atlas dirty-rect queue with a live reference to the CPU page pixel buffer.
//   They are NOT uploaded per glyph;
//   they flush together (<= maxRects, default 4 texSubImage2D rects) at:
//     * sync() / flush() / flushBeforeDraw() (frame upload hook before draw);
//     * textureManager.bindTexture(texId) / uploader.bindTexture(pageOrIndex, unit)
//       (page-based like getTexture; use uploader.bindTextureHandle(texId, unit)
//       for raw textureManager texIds);
//     * any GL draw call on the context (drawArrays / drawElements / instanced
//       variants / readPixels) via opt-out draw hooks installed on gl — which
//       save and restore unit 0's live TEXTURE_BINDING_2D around the flush so
//       the draw still samples the texture the caller bound for it.
// - Dirty rects intersect to page bounds, skip zero-area, merge when union
//   area <= 1.5x sum of individual areas (or touching/overlapping), and merge
//   closest rects greedily until <= maxRects (default 4). Each flushed rect is
//   uploaded by a single tightly packed texSubImage2D.
// - Full texture upload, page clear/eviction (shelf reset / cursor rewind /
//   glyphCount drop), page resize, atlas.clear() removal, explicit invalidate(),
//   and context loss replace pending sub-rects with a full-page upload.
// - Steady-state frames with no new glyph pixels issue ZERO texSubImage2D calls
//   and report textureUploads: 0 (M23: the idle probe also skips the
//   UNPACK/active/binding/PBO GL state snapshot+pin+restore bracket in both
//   flush() and the draw hooks; idle flush/draw issue zero getParameter /
//   pixelStorei / activeTexture calls). Glyph atlases always use filter:'linear'
//   (M934 LINEAR preserved) and textureManager's M908 live-bind verification.
// - GL state hygiene (M1080/M1331): flush()/ensurePage()/draw hooks snapshot
//   caller UNPACK_* pixelStorei flags (incl. UNPACK_ROW_LENGTH) and
//   ACTIVE_TEXTURE before uploading, pin the tight-unpack tuple for the upload
//   interval, and restore caller values in a finally (also on texSubImage2D
//   false-return or throw, and on pixelStorei pin throw). Draw hooks also
//   save/restore unit 0's live TEXTURE_BINDING_2D so the draw samples the
//   caller's bound texture. Direct flush/ensurePage leave unit 0 bound to the
//   last uploaded atlas, matching textureManager.updateSubTexture /
//   flushAtlasUploads. Sub-rect uploads are always tightly packed (never a
//   full-stride subarray), so a host ROW_LENGTH/SKIP_* left on the context
//   cannot skew later rows; the pin makes that invariant hold even when the
//   caller pre-configured a full-stride unpack state. M1463: the same
//   snapshot/pin/restore bracket covers UNPACK_IMAGE_HEIGHT and
//   UNPACK_COLORSPACE_CONVERSION_WEBGL when the context reports them, and
//   any ambient PIXEL_UNPACK_BUFFER binding: a PBO left bound by external
//   code is unbound to null for the entire upload bracket (CPU pixel
//   uploads must never run with a PBO bound) and the exact previous binding
//   is restored in the finally — success, false return or throw.
// - Dirty-area escalation (M1463): the fallback coalesced-rect path also
//   collapses to one full-page updateSubTexture when the summed coalesced
//   dirty area exceeds dirtyAreaFullThreshold (default 0.6) of the page
//   area (the manager queue path applies the same threshold in
//   texture-manager).
// - Failure & lifecycle hygiene (M1080): texSubImage2D returning false is a
//   failure (never marks shadow/bookkeeping clean; unsent rects/full-page dirty
//   flags stay pending for exact retry). Failed createTexture on replacement
//   never leaves pagesEntries aliasing a released texId; vanished pages and
//   their dirty keys are always released/cleaned deterministically even when
//   another page fails, and pages flush in ascending pageIndex order.

import { createTextureManager } from './texture-manager.mjs';
import {
  coalesceDirtyRects,
  glyphPageBytesPerPixel,
  normalizeGlyphPageFormat,
} from './atlas-dirty.mjs';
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

function trackedRead(gl, read) {
  if (!gl || (typeof gl !== 'object' && typeof gl !== 'function')) return undefined;
  let sig = TRACKED_READ_SIG.get(gl);
  if (sig === null) return undefined;
  try {
    if (sig === undefined) {
      for (const name of ['getParameter', 'activeTexture', 'bindTexture', 'pixelStorei']) {
        const desc = Object.getOwnPropertyDescriptor(gl, name);
        if (desc && (desc.get || desc.set)) {
          TRACKED_READ_SIG.set(gl, null);
          return undefined;
        }
      }
      if (typeof gl.getParameter !== 'function') {
        TRACKED_READ_SIG.set(gl, null);
        return undefined;
      }
      const value = read();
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
    return read();
  } catch (_err) {
    TRACKED_READ_SIG.set(gl, null);
    return undefined;
  }
}

function readTrackedActiveEnum(gl) {
  const value = trackedRead(gl, () => readTrackedActiveTexture(gl));
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readTrackedBinding(gl, unitEnum) {
  return trackedRead(gl, () => readTrackedTextureBinding(gl, unitEnum));
}

const TRACKED_PIXELSTORE_TRUST = new WeakMap();

function readTrackedPixelStore(gl, pname) {
  const value = trackedRead(gl, () => readTrackedPixelStorei(gl, pname));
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

function normalizeTrackedBinding(handle) {
  if (handle === null || typeof handle === 'object' || typeof handle === 'function') {
    return { known: true, handle };
  }
  return { known: false, handle: null };
}

// Page format/channel normalization is owned by the canonical glyph page
// surface (atlas-dirty.mjs), shared with glyph-atlas pages and glyph-page
// allocators: rgba/rgba8 -> rgba8, r8/alpha/anything else -> r8.
function mapPageFormat(format) {
  const key = normalizeGlyphPageFormat(format === undefined || format === null ? 'r8' : format);
  return key === 'rgba8' ? 'rgba8' : 'r8';
}

function bytesPerPixelFor(format) {
  return glyphPageBytesPerPixel(format);
}

const BYTE_VIEW_CACHE = new WeakMap();
const WHOLE_U32_CACHE = new WeakMap();

function cachedByteView(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) {
    let view = BYTE_VIEW_CACHE.get(data);
    if (view === undefined) {
      view = new Uint8Array(data);
      BYTE_VIEW_CACHE.set(data, view);
    }
    return view;
  }
  if (ArrayBuffer.isView(data)) {
    let view = BYTE_VIEW_CACHE.get(data);
    if (view === undefined || view.byteOffset !== data.byteOffset || view.byteLength !== data.byteLength) {
      view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      BYTE_VIEW_CACHE.set(data, view);
    }
    return view;
  }
  return null;
}

function pageBytes(page) {
  const data = page && typeof page.getPixels === 'function' ? page.getPixels() : (page ? page.data : null);
  if (!data) return null;
  return cachedByteView(data);
}

function wholeU32View(buffer) {
  const words = buffer.byteLength >>> 2;
  if (words === 0) return null;
  let view = WHOLE_U32_CACHE.get(buffer);
  if (view === undefined || view.length !== words) {
    view = new Uint32Array(buffer, 0, words);
    WHOLE_U32_CACHE.set(buffer, view);
  }
  return view;
}

const WHOLE_DV_CACHE = new WeakMap();

function wholeDVView(buffer) {
  let view = WHOLE_DV_CACHE.get(buffer);
  if (view === undefined || view.byteLength !== buffer.byteLength) {
    view = new DataView(buffer);
    WHOLE_DV_CACHE.set(buffer, view);
  }
  return view;
}

function sameBytesInRect(a, strideA, b, strideB, rect, bpp = 1) {
  if (!a || !b) return false;
  const rowBytes = rect.w * bpp;
  const h = rect.h;
  const words = (rowBytes / 4) | 0;
  const headBytes = words * 4;
  const sStep = strideA * bpp;
  const tStep = strideB * bpp;
  const ra0 = rect.y * sStep + rect.x * bpp;
  const rb0 = rect.y * tStep + rect.x * bpp;
  if (words > 0 && a instanceof Uint8Array && b instanceof Uint8Array) {
    const sa0 = a.byteOffset + ra0;
    const sb0 = b.byteOffset + rb0;
    if ((sa0 & 3) === 0 && (sb0 & 3) === 0 && (sStep & 3) === 0 && (tStep & 3) === 0) {
      const wa = wholeU32View(a.buffer);
      const wb = wholeU32View(b.buffer);
      if (wa && wb) {
        const wi0A = sa0 >>> 2;
        const wi0B = sb0 >>> 2;
        const wsA = sStep >>> 2;
        const wsB = tStep >>> 2;
        for (let row = 0; row < h; row += 1) {
          const ra = ra0 + row * sStep;
          const rb = rb0 + row * tStep;
          if (ra + rowBytes > a.length || rb + rowBytes > b.length) return false;
          const offA = wi0A + row * wsA;
          const offB = wi0B + row * wsB;
          for (let wi = 0; wi < words; wi += 1) {
            if (wa[offA + wi] !== wb[offB + wi]) return false;
          }
          for (let col = headBytes; col < rowBytes; col += 1) {
            if (a[ra + col] !== b[rb + col]) return false;
          }
        }
        return true;
      }
    }
    const dva = wholeDVView(a.buffer);
    const dvb = wholeDVView(b.buffer);
    for (let row = 0; row < h; row += 1) {
      const ra = ra0 + row * sStep;
      const rb = rb0 + row * tStep;
      if (ra + rowBytes > a.length || rb + rowBytes > b.length) return false;
      const pa = a.byteOffset + ra;
      const pb = b.byteOffset + rb;
      for (let col = 0; col < headBytes; col += 4) {
        if (dva.getUint32(pa + col, true) !== dvb.getUint32(pb + col, true)) return false;
      }
      for (let col = headBytes; col < rowBytes; col += 1) {
        if (a[ra + col] !== b[rb + col]) return false;
      }
    }
    return true;
  }
  for (let row = 0; row < h; row += 1) {
    const ra = ra0 + row * sStep;
    const rb = rb0 + row * tStep;
    if (ra + rowBytes > a.length || rb + rowBytes > b.length) return false;
    for (let col = 0; col < rowBytes; col += 1) {
      if (a[ra + col] !== b[rb + col]) return false;
    }
  }
  return true;
}

function copyRectInto(dst, dstStride, src, srcStride, rect, bpp = 1) {
  const rowBytes = rect.w * bpp;
  const h = rect.h;
  const sStep = srcStride * bpp;
  const dStep = dstStride * bpp;
  const s0 = rect.y * sStep + rect.x * bpp;
  const d0 = rect.y * dStep + rect.x * bpp;
  if (sStep === rowBytes && dStep === rowBytes && s0 >= 0 && d0 >= 0
    && s0 + rowBytes * h <= src.length && d0 + rowBytes * h <= dst.length) {
    dst.set(src.subarray(s0, s0 + rowBytes * h), d0);
    return;
  }
  if (rowBytes >= 8 && rowBytes <= 48 && dst instanceof Uint8Array && src instanceof Uint8Array) {
    const words = (rowBytes / 4) | 0;
    const headBytes = words * 4;
    if (words > 0 && (((src.byteOffset + s0) | (dst.byteOffset + d0) | sStep | dStep) & 3) === 0) {
      const ws = wholeU32View(src.buffer);
      const wd = wholeU32View(dst.buffer);
      if (ws && wd) {
        const si0 = (src.byteOffset + s0) >>> 2;
        const di0 = (dst.byteOffset + d0) >>> 2;
        const sWS = sStep >>> 2;
        const dWS = dStep >>> 2;
        for (let row = 0; row < h; row += 1) {
          const sOff = s0 + row * sStep;
          const dOff = d0 + row * dStep;
          if (sOff + rowBytes > src.length || dOff + rowBytes > dst.length) return;
          const si = si0 + row * sWS;
          const di = di0 + row * dWS;
          for (let k = 0; k < words; k += 1) wd[di + k] = ws[si + k];
          for (let col = headBytes; col < rowBytes; col += 1) dst[dOff + col] = src[sOff + col];
        }
        return;
      }
    }
    if (words > 0) {
      const dvs = wholeDVView(src.buffer);
      const dvd = wholeDVView(dst.buffer);
      const baseS = src.byteOffset;
      const baseD = dst.byteOffset;
      for (let row = 0; row < h; row += 1) {
        const sOff = s0 + row * sStep;
        const dOff = d0 + row * dStep;
        if (sOff + rowBytes > src.length || dOff + rowBytes > dst.length) return;
        const qs = baseS + sOff;
        const qd = baseD + dOff;
        for (let col = 0; col < headBytes; col += 4) {
          dvd.setUint32(qd + col, dvs.getUint32(qs + col, true), true);
        }
        for (let col = headBytes; col < rowBytes; col += 1) dst[dOff + col] = src[sOff + col];
      }
      return;
    }
  }
  for (let row = 0; row < h; row += 1) {
    const s = s0 + row * sStep;
    const d = d0 + row * dStep;
    if (s + rowBytes > src.length || d + rowBytes > dst.length) return;
    dst.set(src.subarray(s, s + rowBytes), d);
  }
}

function refreshShadow(entry, bytes) {
  if (bytes.length === entry.byteLength) {
    if (entry.shadow && entry.shadow.length === entry.byteLength) {
      entry.shadow.set(bytes);
      return;
    }
    entry.shadow = new Uint8Array(bytes);
    return;
  }
  if (entry.shadow && entry.shadow.length === entry.byteLength
    && bytes.length >= entry.byteLength) {
    entry.shadow.set(bytes.subarray(0, entry.byteLength));
    return;
  }
  const view = bytes.subarray(0, entry.byteLength);
  entry.shadow = new Uint8Array(view);
}

function rectFromGlyphInfo(info) {
  if (!info || typeof info !== 'object') return null;
  if (!Number.isInteger(info.pageIndex) || info.pageIndex < 0) return null;
  const x = Number(info.x);
  const y = Number(info.y);
  const w = info.width !== undefined ? Number(info.width) : Number(info.w);
  const h = info.height !== undefined ? Number(info.height) : Number(info.h);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return null;
  if (w <= 0 || h <= 0) return null;
  return { pageIndex: info.pageIndex, rect: { x, y, w, h } };
}

export function createGlyphAtlasUploader(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('createGlyphAtlasUploader: options object is required');
  }
  const atlas = options.atlas && typeof options.atlas === 'object' ? options.atlas : null;
  const singlePage = options.page && typeof options.page === 'object' ? options.page : null;
  if (!atlas && !singlePage) {
    throw new TypeError('createGlyphAtlasUploader: options.atlas or options.page is required');
  }

  const maxRectsRaw = Number(options.maxRects);
  const maxRects = Number.isInteger(maxRectsRaw) && maxRectsRaw >= 1 ? maxRectsRaw : 4;
  const unionAreaRatioRaw = Number(options.unionAreaRatio);
  const unionAreaRatio = Number.isFinite(unionAreaRatioRaw) && unionAreaRatioRaw > 0 ? unionAreaRatioRaw : 1.5;
  const dirtyAreaFullThresholdRaw = Number(options.dirtyAreaFullThreshold);
  const dirtyAreaFullThreshold = Number.isFinite(dirtyAreaFullThresholdRaw)
    && dirtyAreaFullThresholdRaw > 0 && dirtyAreaFullThresholdRaw <= 1
    ? dirtyAreaFullThresholdRaw
    : 0.6;

  const ownManager = !options.textureManager;
  const manager = options.textureManager || createTextureManager({
    gl: options.gl,
    maxTextureBytes: options.maxTextureBytes,
  });
  if (typeof manager.createTexture !== 'function' || typeof manager.updateSubTexture !== 'function') {
    throw new TypeError('createGlyphAtlasUploader: textureManager must provide createTexture and updateSubTexture');
  }

  const hasManagerQueue = typeof manager.queueAtlasUpdate === 'function'
    && typeof manager.flushAtlasUploads === 'function';

  const singlePageList = singlePage ? [singlePage] : null;

  const pagesEntries = new Map();
  // Pending fallback list when an injected custom manager lacks queueAtlasUpdate.
  const fallbackRectsByPage = new Map();
  const explicitFullPages = new Set();
  let disposed = false;
  let lastFlushUploads = 0;
  let totalTextureUploads = 0;
  let lastFlushBytes = 0;
  let totalUploadBytes = 0;
  let totalRectsUploaded = 0;
  let totalFullUploads = 0;
  let fullPageReplaces = 0;
  let inBeforeDraw = false;

  const wrapMarker = Symbol('m951AtlasUploadWrapped');
  const wrappedMethods = [];
  const drawHooks = [];

  function noteStatUploads(count, bytes) {
    lastFlushUploads += count;
    totalTextureUploads += count;
    lastFlushBytes += bytes || 0;
    totalUploadBytes += bytes || 0;
  }

  function pageWasResetOrEvicted(page, entry) {
    if (!entry) return false;
    if (page.shelf && entry.shelfRef && page.shelf !== entry.shelfRef) return true;
    if (page.shelf && entry.lastShelfCursor) {
      const curY = page.shelf.cursorY;
      const curX = page.shelf.cursorX;
      if (Number.isFinite(curY) && (curY < entry.lastShelfCursor.cursorY
        || (curY === entry.lastShelfCursor.cursorY && Number.isFinite(curX) && curX < entry.lastShelfCursor.cursorX))) {
        return true;
      }
    }
    if (Number.isInteger(page.glyphCount) && page.glyphCount < entry.lastGlyphCount) return true;
    if (page.data && entry.dataRef && page.data !== entry.dataRef) return true;
    return false;
  }

  function updateBookkeeping(entry, page) {
    entry.shelfRef = page.shelf || entry.shelfRef || null;
    if (page.shelf) {
      if (entry.lastShelfCursor) {
        entry.lastShelfCursor.cursorX = page.shelf.cursorX;
        entry.lastShelfCursor.cursorY = page.shelf.cursorY;
      } else {
        entry.lastShelfCursor = {
          cursorX: page.shelf.cursorX,
          cursorY: page.shelf.cursorY,
        };
      }
    }
    if (Number.isInteger(page.glyphCount)) entry.lastGlyphCount = page.glyphCount;
    entry.dataRef = page.data || entry.dataRef || null;
  }

  function pageIndexOfPage(page) {
    if (!page || typeof page !== 'object') return null;
    return Number.isInteger(page.pageIndex) && page.pageIndex >= 0 ? page.pageIndex : 0;
  }

  function queueFullDirtyToManager(entry) {
    if (!entry || !hasManagerQueue) return false;
    let res;
    try {
      res = manager.queueAtlasUpdate(entry.texId, {
        full: true,
        page: pagePixelsSource(entry),
      });
    } catch (_err) {
      return false;
    }
    return res !== false;
  }

  function markPageFullDirty(pageIndex) {
    if (!Number.isInteger(pageIndex) || pageIndex < 0) return;
    const entry = pagesEntries.get(pageIndex);
    if (entry && hasManagerQueue) {
      if (queueFullDirtyToManager(entry)) {
        fallbackRectsByPage.delete(pageIndex);
        explicitFullPages.delete(pageIndex);
        return;
      }
    }
    explicitFullPages.add(pageIndex);
  }

  // Consume canonical page-surface dirty rects (createGlyphPageSurface /
  // glyph-page createGlyphPageAllocator, shared by glyph-atlas pages) so raw
  // blits, glyph writes and dirtyFull (clear/reset) are honored even if a
  // reference to a mutator was captured before wrapping. Returns true when
  // full-page dirty was reported.
  function consumePageAllocatorDirty(entry, pageSrc) {
    if (!pageSrc || typeof pageSrc.consumeDirtyRects !== 'function') return false;
    let rects = [];
    try {
      rects = pageSrc.consumeDirtyRects();
    } catch (_err) {
      return false;
    }
    if (!Array.isArray(rects) || rects.length === 0) return false;
    for (const r of rects) {
      if (!r || typeof r !== 'object') continue;
      const w = Number(r.w !== undefined ? r.w : r.width);
      const h = Number(r.h !== undefined ? r.h : r.height);
      if (Number(r.x) === 0 && Number(r.y) === 0 && w >= entry.width && h >= entry.height) {
        return true;
      }
    }
    if (!explicitFullPages.has(entry.pageIndex)) {
      for (const r of rects) {
        if (!r || typeof r !== 'object') continue;
        const rect = {
          x: Number(r.x),
          y: Number(r.y),
          w: Number(r.w !== undefined ? r.w : r.width),
          h: Number(r.h !== undefined ? r.h : r.height),
        };
        if (Number.isFinite(rect.x) && Number.isFinite(rect.y) && Number.isFinite(rect.w) && Number.isFinite(rect.h)) {
          pushDirtyRect(entry.pageIndex, rect);
        }
      }
    }
    return false;
  }

  function pagePixelsSource(entry) {
    const pages = currentPages();
    for (const p of pages) {
      if (p === entry.sourceRef || (p && p.pageIndex === entry.pageIndex)) return p;
    }
    return entry.sourceRef || entry.pageView;
  }

  function pushDirtyRect(pageIndex, rect) {
    if (!Number.isInteger(pageIndex) || pageIndex < 0 || !rect) return;
    if (explicitFullPages.has(pageIndex)) return;
    const entry = pagesEntries.get(pageIndex);
    if (!entry) return; // New page not created on GPU yet: initial createTexture uploads whole page.
    const x0 = Math.max(0, Math.floor(Number(rect.x) || 0));
    const y0 = Math.max(0, Math.floor(Number(rect.y) || 0));
    const rawW = Number(rect.w !== undefined ? rect.w : rect.width);
    const rawH = Number(rect.h !== undefined ? rect.h : rect.height);
    const x1 = Math.min(entry.width, Math.floor(Number(rect.x) + rawW));
    const y1 = Math.min(entry.height, Math.floor(Number(rect.y) + rawH));
    if (!Number.isFinite(rawW) || !Number.isFinite(rawH) || x1 <= x0 || y1 <= y0) return;
    const clipped = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };

    const list = fallbackRectsByPage.get(pageIndex);
    if (list && list.length > 0) {
      list.push(clipped);
      return;
    }

    if (hasManagerQueue) {
      const pageSrc = pagePixelsSource(entry);
      const bytes = pageBytes(pageSrc);
      const bpp = entry.bytesPerPixel;
      // Skip rects that didn't actually change pixels vs already-uploaded or
      // already-queued shadow (duplicate addGlyph cache hit writes nothing).
      if (bytes && entry.shadow) {
        if (sameBytesInRect(bytes, entry.width, entry.shadow, entry.width, clipped, bpp)) return;
      }
      let queued;
      try {
        queued = manager.queueAtlasUpdate(entry.texId, {
          x: clipped.x,
          y: clipped.y,
          w: clipped.w,
          h: clipped.h,
          page: pageSrc,
        });
      } catch (err) {
        fallbackRectsByPage.set(pageIndex, [clipped]);
        throw err;
      }
      if (queued === false) {
        fallbackRectsByPage.set(pageIndex, [clipped]);
        return;
      }
      // Manager's queue now owns this dirty rect and holds its exact bytes
      // in its staging mirror; keep shadow in lockstep with queued bytes so
      // duplicate notifications don't enqueue twice. Only mutate shadow AFTER
      // the queue accepted the rect (never mark clean before queueing).
      if (bytes && entry.shadow) {
        copyRectInto(entry.shadow, entry.width, bytes, entry.width, clipped, bpp);
      }
      if (pageSrc) updateBookkeeping(entry, pageSrc);
      return;
    }

    let target = fallbackRectsByPage.get(pageIndex);
    if (!target) {
      target = [];
      fallbackRectsByPage.set(pageIndex, target);
    }
    target.push(clipped);
  }

  // Wrap atlas mutating methods so glyph raster/pack placements accumulate
  // dirty rects without issuing per-glyph GL uploads.
  function wrapMethod(target, name, extractor) {
    if (!target || typeof target[name] !== 'function') return;
    const fn = target[name];
    if (fn[wrapMarker]) return;
    const wrapped = function trackedAtlasGlyphAdd(...args) {
      const result = fn.apply(this, args);
      try {
        extractor(result, args);
      } catch (_trackError) {
        if (typeof target.getPages === 'function') {
          const ps = target.getPages();
          for (const p of ps) if (p && Number.isInteger(p.pageIndex)) markPageFullDirty(p.pageIndex);
        }
      }
      return result;
    };
    Object.defineProperty(wrapped, wrapMarker, { value: true, enumerable: false });
    target[name] = wrapped;
    wrappedMethods.push({ target, name, original: fn, wrapped });
  }

  function onGlyphAdded(result) {
    const loc = rectFromGlyphInfo(result);
    if (!loc) return;
    const entry = pagesEntries.get(loc.pageIndex);
    if (entry) {
      const pageSrc = pagePixelsSource(entry);
      if (pageWasResetOrEvicted(pageSrc, entry)) {
        // Eviction replaced the page in-place: full upload replaces pending rects.
        // Mark explicitFullPages until the upload actually succeeds so a failed
        // flush still retries a full replacement on the next flush.
        explicitFullPages.add(loc.pageIndex);
        queueFullDirtyToManager(entry);
        updateBookkeeping(entry, pageSrc);
        return;
      }
    }
    pushDirtyRect(loc.pageIndex, loc.rect);
  }

  if (atlas) {
    wrapMethod(atlas, 'addGlyph', onGlyphAdded);
    wrapMethod(atlas, 'addGlyphFromPlatform', onGlyphAdded);
    wrapMethod(atlas, 'ensureGlyph', onGlyphAdded);
    wrapMethod(atlas, 'loadPresetPage', (result) => {
      if (result && Number.isInteger(result.pageIndex)) markPageFullDirty(result.pageIndex);
    });
    wrapMethod(atlas, 'clear', () => {
      fallbackRectsByPage.clear();
      explicitFullPages.clear();
    });
  }
  if (singlePage && typeof singlePage.blit === 'function') {
    const idx = pageIndexOfPage(singlePage);
    wrapMethod(singlePage, 'blit', (result) => {
      if (result && typeof result === 'object') {
        pushDirtyRect(idx, { x: result.x, y: result.y, w: result.width, h: result.height });
      }
    });
    // P2-1: clear/reset zero the CPU page pixels and reset packing; they must
    // replace pending sub-rects with a full page upload so stale glyph ink is
    // removed from GPU rather than surviving outside the next small blit.
    wrapMethod(singlePage, 'clear', () => {
      markPageFullDirty(idx);
    });
    wrapMethod(singlePage, 'reset', () => {
      markPageFullDirty(idx);
    });
  }

  function currentPages() {
    if (atlas && typeof atlas.getPages === 'function') {
      const list = atlas.getPages();
      return Array.isArray(list) ? list : [];
    }
    if (singlePage) {
      return singlePageList;
    }
    return [];
  }

  function isTextureAlive(entry) {
    if (!entry) return false;
    if (typeof manager.has === 'function') {
      try { return manager.has(entry.texId) === true; } catch (_err) { return false; }
    }
    if (typeof manager.getTextureHandle === 'function') {
      try {
        const h = manager.getTextureHandle(entry.texId);
        return h !== null && h !== undefined;
      } catch (_err) {
        return false;
      }
    }
    return true;
  }

  function releaseEntry(entry) {
    if (!entry) return;
    if (typeof manager.release === 'function') {
      try {
        manager.release(entry.texId);
      } catch (_releaseError) {
        // best-effort release
      }
    }
  }

  function discardEntry(pageIndex, entry) {
    if (pagesEntries.get(pageIndex) === entry) pagesEntries.delete(pageIndex);
    fallbackRectsByPage.delete(pageIndex);
    explicitFullPages.delete(pageIndex);
    releaseEntry(entry);
  }

  function consumeAllocatorDirtyOrEscalate(pageSrc) {
    if (pageSrc && typeof pageSrc.consumeDirtyRects === 'function') {
      try { pageSrc.consumeDirtyRects(); } catch (_err) { /* best-effort */ }
    }
  }

  function uploadFullPageImmediate(entry, pageSrc, reason) {
    const bytes = pageBytes(pageSrc);
    if (!bytes) return 0;
    const res = manager.updateSubTexture(entry.texId, {
      x: 0,
      y: 0,
      width: entry.width,
      height: entry.height,
      data: bytes,
      // Explicit full-page replacement (clear/eviction/invalidate/resize):
      // upload exact full page in one call, replacing pending sub-rects.
      coalesce: false,
    });
    if (res === false) {
      const err = new Error('atlas-texture-uploader: updateSubTexture returned false during full-page upload');
      err.code = 'ERR_AIR_ATLAS_UPLOAD_FAILED';
      throw err;
    }
    // Drain any custom-manager queue entries that updateSubTexture did not
    // supersede; only after both succeed is the page considered clean.
    if (hasManagerQueue && typeof manager.flushAtlasUploads === 'function') {
      manager.flushAtlasUploads(entry.texId);
    }
    consumeAllocatorDirtyOrEscalate(pageSrc);
    // Clear pending uploader bookkeeping ONLY after the full upload succeeded.
    explicitFullPages.delete(entry.pageIndex);
    fallbackRectsByPage.delete(entry.pageIndex);
    totalFullUploads += 1;
    entry.lastReason = reason || 'full';
    refreshShadow(entry, bytes);
    updateBookkeeping(entry, pageSrc);
    noteStatUploads(1, entry.byteLength);
    return 1;
  }

  function syncExistingEntry(entry, pageSrc) {
    const pageIndex = entry.pageIndex;
    if (!isTextureAlive(entry)) {
      throw new Error(`atlas-texture-uploader: texture for page ${pageIndex} is no longer alive`);
    }
    // Also honor allocator dirty rects (e.g. dirtyFull after clear/reset or
    // blits performed via an unwrapped reference captured before uploader).
    let allocatorFullDirty = false;
    if (!explicitFullPages.has(pageIndex) && pageSrc && typeof pageSrc.consumeDirtyRects === 'function') {
      allocatorFullDirty = consumePageAllocatorDirty(entry, pageSrc);
    }
    const fullRequested = explicitFullPages.has(pageIndex) || allocatorFullDirty || pageWasResetOrEvicted(pageSrc, entry);
    if (fullRequested) {
      // Persist full-dirty in explicitFullPages until uploadFullPageImmediate
      // succeeds (allocator consumeDirtyRects already drained its dirtyFull flag).
      explicitFullPages.add(pageIndex);
      fullPageReplaces += 1;
      return uploadFullPageImmediate(entry, pageSrc, 'full-replace');
    }

    if (hasManagerQueue) {
      // Flush queued rects for THIS texture first so failed rects never get
      // silently bypassed by later rects on the same texture.
      let skipFlush = false;
      if (typeof manager.hasPendingAtlasUploads === 'function') {
        try {
          skipFlush = manager.hasPendingAtlasUploads(entry.texId) === false;
        } catch (_pendingError) {
          skipFlush = false;
        }
      }
      const res = skipFlush ? null : manager.flushAtlasUploads(entry.texId);
      const uploaded = res && Number.isInteger(res.uploaded) ? res.uploaded : 0;
      const bytes = res && Number.isFinite(res.bytes) ? res.bytes : 0;
      if (uploaded > 0) {
        const bytesCpu = pageBytes(pageSrc);
        if (bytesCpu) refreshShadow(entry, bytesCpu);
        noteStatUploads(uploaded, bytes);
        totalRectsUploaded += uploaded;
        entry.lastReason = 'dirty-rects';
      }
      flushFallbackRects(entry, pageSrc);
      updateBookkeeping(entry, pageSrc);
      return uploaded;
    }

    return flushFallbackRects(entry, pageSrc);
  }

  function flushFallbackRects(entry, pageSrc) {
    const pageIndex = entry.pageIndex;
    const list = fallbackRectsByPage.get(pageIndex);
    if (!list || list.length === 0) {
      fallbackRectsByPage.delete(pageIndex);
      updateBookkeeping(entry, pageSrc);
      return 0;
    }
    // Keep the full unsent list in fallbackRectsByPage until uploads succeed
    // (and re-add any rects that failed part-way through).
    const coalesced = coalesceDirtyRects(list, { width: entry.width, height: entry.height, maxRects, unionAreaRatio });
    const bpp = entry.bytesPerPixel;
    const bytes = pageBytes(pageSrc);
    if (!bytes) return 0;
    // M1463: dirty area above the full-page threshold becomes one full-page
    // replacement instead of several large sub-rect uploads.
    const pageArea = entry.width * entry.height;
    let dirtyArea = 0;
    for (const r of coalesced) dirtyArea += r.w * r.h;
    if (coalesced.length > 0 && pageArea > 0 && dirtyArea > dirtyAreaFullThreshold * pageArea
      && bytes.length >= entry.byteLength) {
      let res;
      try {
        res = manager.updateSubTexture(entry.texId, {
          x: 0,
          y: 0,
          width: entry.width,
          height: entry.height,
          data: bytes,
          coalesce: false,
        });
      } catch (err) {
        fallbackRectsByPage.set(pageIndex, coalesced.map((r) => ({ ...r })));
        throw err;
      }
      if (res === false) {
        fallbackRectsByPage.set(pageIndex, coalesced.map((r) => ({ ...r })));
        const err = new Error('atlas-texture-uploader: updateSubTexture returned false during full-page escalation');
        err.code = 'ERR_AIR_ATLAS_UPLOAD_FAILED';
        throw err;
      }
      fallbackRectsByPage.delete(pageIndex);
      refreshShadow(entry, bytes);
      totalRectsUploaded += 1;
      updateBookkeeping(entry, pageSrc);
      noteStatUploads(1, entry.byteLength);
      return 1;
    }
    const rectsToSend = coalesced;
    // Retry bookkeeping is built lazily on failure (fresh plain rect copies so
    // the stored list never aliases the coalesced working rects); the success
    // path stores nothing and allocates no per-flush rect/array copies.
    const rememberUnsentRects = (startIndex) => {
      const unsent = [];
      for (let j = startIndex; j < rectsToSend.length; j += 1) {
        const src = rectsToSend[j];
        unsent.push({
          x: src.x, y: src.y, w: src.w, h: src.h, width: src.w, height: src.h,
        });
      }
      fallbackRectsByPage.set(pageIndex, unsent);
    };
    // Reuse one staging buffer per page across flushes (grown on demand) so
    // steady-state dirty frames allocate no large Uint8Array; each rect gets a
    // distinct slice within the flush so same-frame payloads never alias.
    let stagingBytesNeeded = 0;
    for (let i = 0; i < rectsToSend.length; i += 1) {
      const r = rectsToSend[i];
      stagingBytesNeeded += r.w * r.h * bpp;
    }
    if (!entry.staging || entry.staging.byteLength < stagingBytesNeeded) {
      entry.staging = new Uint8Array(stagingBytesNeeded);
    }
    const staging = entry.staging;
    const pageWidth = entry.width;
    const rowStride = pageWidth * bpp;
    const bytesOffset = bytes.byteOffset;
    const stagingOffsetBase = staging.byteOffset;
    const dvs = wholeDVView(bytes.buffer);
    const dvd = wholeDVView(staging.buffer);
    let stagingOffset = 0;
    let count = 0;
    let sentBytes = 0;
    for (let i = 0; i < rectsToSend.length; i += 1) {
      const r = rectsToSend[i];
      const rectW = r.w;
      const rectH = r.h;
      const rectX = r.x;
      const rectY = r.y;
      const tightBytes = rectW * rectH * bpp;
      const tight = staging.subarray(stagingOffset, stagingOffset + tightBytes);
      const curOffset = stagingOffset;
      stagingOffset += tightBytes;
      const rowBytes = rectW * bpp;
      const srcBase = (rectY * pageWidth + rectX) * bpp;
      if (rectW === pageWidth) {
        const len = rowBytes * rectH;
        tight.set(bytes.subarray(srcBase, srcBase + len), 0);
      } else if (rowBytes >= 4 && rowBytes <= 48 && rowBytes % 4 === 0) {
        const words = (rowBytes / 4) | 0;
        const dstByteStart = stagingOffsetBase + curOffset;
        for (let row = 0; row < rectH; row += 1) {
          const srcStart = srcBase + row * rowStride;
          const dstRow = dstByteStart + row * rowBytes;
          for (let col = 0; col < rowBytes; col += 4) {
            dvd.setUint32(dstRow + col, dvs.getUint32(bytesOffset + srcStart + col, true), true);
          }
        }
      } else {
        let srcStart = srcBase;
        for (let row = 0; row < rectH; row += 1) {
          tight.set(bytes.subarray(srcStart, srcStart + rowBytes), row * rowBytes);
          srcStart += rowStride;
        }
      }
      let ok = false;
      try {
        const res = manager.updateSubTexture(entry.texId, { x: rectX, y: rectY, width: rectW, height: rectH, data: tight });
        ok = res !== false;
      } catch (err) {
        rememberUnsentRects(i);
        throw err;
      }
      if (!ok) {
        rememberUnsentRects(i);
        const err = new Error('atlas-texture-uploader: updateSubTexture returned false during dirty-rect upload');
        err.code = 'ERR_AIR_ATLAS_UPLOAD_FAILED';
        throw err;
      }
      count += 1;
      sentBytes += tightBytes;
    }
    // Everything sent: clear fallback list and refresh shadow/bookkeeping.
    fallbackRectsByPage.delete(pageIndex);
    refreshShadow(entry, bytes);
    totalRectsUploaded += count;
    updateBookkeeping(entry, pageSrc);
    noteStatUploads(count, sentBytes);
    return count;
  }

  function ensurePageImpl(page, pageIndex) {
    if (!page || typeof page !== 'object') return null;
    const width = Number(page.width);
    const height = Number(page.height);
    if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) return null;
    const format = mapPageFormat(page.format);
    const bytes = pageBytes(page);
    if (!bytes) return null;
    const idx = Number.isInteger(pageIndex) && pageIndex >= 0 ? pageIndex : pageIndexOfPage(page);

    const existing = pagesEntries.get(idx);
    if (existing) {
      const replaceNeeded = existing.width !== width
        || existing.height !== height
        || existing.format !== format
        || existing.sourceRef !== page
        || !isTextureAlive(existing);
      if (!replaceNeeded) {
        existing.pageView = page;
        syncExistingEntry(existing, page);
        return existing;
      }
      // Page object replaced / resized / texture externally lost: detach and
      // release the old entry FIRST (removing its key before createTexture) so a
      // failing createTexture can never leave pagesEntries aliasing a released
      // texId, and never resurrect old dirty rects on the fresh texture.
      discardEntry(idx, existing);
    }

    // Any dirty marks for a key with no live entry are for page content that
    // will be uploaded in full right now (or belonged to a vanished page).
    fallbackRectsByPage.delete(idx);
    explicitFullPages.delete(idx);

    const texId = manager.createTexture({
      width,
      height,
      format,
      filter: 'linear',
      wrap: 'clamp',
      data: bytes,
    });
    if (texId === undefined || texId === null || texId === false) {
      throw new Error(`atlas-texture-uploader: createTexture returned no texId for page ${idx}`);
    }
    const byteLength = width * height * bytesPerPixelFor(format);
    const entry = {
      pageIndex: idx,
      texId,
      width,
      height,
      format,
      byteLength,
      bytesPerPixel: bytesPerPixelFor(format),
      sourceRef: page,
      pageView: page,
      shelfRef: page.shelf || null,
      lastShelfCursor: page.shelf
        ? { cursorX: page.shelf.cursorX, cursorY: page.shelf.cursorY }
        : null,
      lastGlyphCount: Number.isInteger(page.glyphCount) ? page.glyphCount : 0,
      dataRef: page.data || null,
      shadow: new Uint8Array(bytes.subarray(0, byteLength)),
      lastReason: 'create',
    };
    pagesEntries.set(idx, entry);
    totalFullUploads += 1;
    totalRectsUploaded += 1;
    noteStatUploads(1, byteLength);
    if (page && typeof page.consumeDirtyRects === 'function') {
      consumeAllocatorDirtyOrEscalate(page);
    }
    return entry;
  }

  // M1331: pin the tight-unpack tuple (ROW_LENGTH=0/SKIP_*=0/ALIGNMENT=1/…)
  // for the whole upload bracket so tightly packed sub-rects can never be
  // skewed by a caller left at a full-stride unpack state. The snapshot
  // captured here is the caller tuple to restore in the finally; nested
  // flushes (draw hooks, bindTextureHandle) work because each bracket
  // captures the live tuple and restores exactly what it captured.
  function applyPinnedUnpackState(state) {
    if (!state || typeof state.pixelStorei !== 'function') return;
    const { gl } = state;
    for (const [pname, value] of PINNED_UNPACK_VALUES) {
      state.pixelStorei.call(gl, pname, value);
    }
  }

  function withPinnedUnpack(fn) {
    const state = captureUploadGLState();
    try {
      applyPinnedUnpackState(state);
      return fn();
    } finally {
      restoreUploadGLState(state);
    }
  }

  function ensurePage(page, pageIndex) {
    if (!page || typeof page !== 'object') return null;
    return withPinnedUnpack(() => ensurePageImpl(page, pageIndex));
  }

  // Cheap idle probe: true when flush() has any real work — a page without a
  // matching live texture entry, a pending full/fallback dirty page, an
  // allocator-reported dirty rect, a reset/evicted page, or queued manager
  // rects. Steady-state frames and idle draw hooks resolve false and skip the
  // full UNPACK/active/binding/PBO GL state snapshot+pin+restore bracket.
  // Conservative: any unreadable/hostile probe returns true so the normal
  // flush path runs and surfaces errors exactly as before.
  function computePendingFlushWork() {
    if (explicitFullPages.size > 0 || fallbackRectsByPage.size > 0) return true;
    if (hasManagerQueue) {
      if (typeof manager.hasPendingAtlasUploads === 'function') {
        if (manager.hasPendingAtlasUploads()) return true;
      } else if (typeof manager.getAtlasDirtyStats === 'function') {
        const stats = manager.getAtlasDirtyStats();
        if (stats && stats.pendingTextures > 0) return true;
      } else {
        return true;
      }
    }
    const pages = currentPages();
    const live = new Set();
    for (let i = 0; i < pages.length; i += 1) {
      const page = pages[i];
      if (!page || typeof page !== 'object') continue;
      const idx = Number.isInteger(page.pageIndex) && page.pageIndex >= 0
        ? page.pageIndex
        : (singlePage ? pageIndexOfPage(singlePage) : i);
      live.add(idx);
      const entry = pagesEntries.get(idx);
      if (!entry) return true;
      if (entry.width !== Number(page.width)
        || entry.height !== Number(page.height)
        || entry.format !== mapPageFormat(page.format)
        || entry.sourceRef !== page
        || !isTextureAlive(entry)) {
        return true;
      }
      if (pageWasResetOrEvicted(page, entry)) return true;
      if (typeof page.consumeDirtyRects === 'function') {
        if (typeof page.getDirtyRects !== 'function') return true;
        const rects = page.getDirtyRects();
        if (Array.isArray(rects) && rects.length > 0) return true;
      }
    }
    if (pagesEntries.size !== live.size) return true;
    for (const key of pagesEntries.keys()) {
      if (!live.has(key)) return true;
    }
    return false;
  }

  function hasPendingFlushWork() {
    try {
      return computePendingFlushWork();
    } catch (_probeError) {
      return true;
    }
  }

  function flush() {
    if (disposed) return { textureUploads: 0, uploaded: 0, bytes: 0 };
    lastFlushUploads = 0;
    lastFlushBytes = 0;
    if (!hasPendingFlushWork()) {
      return { textureUploads: 0, uploaded: 0, bytes: 0 };
    }
    const state = captureUploadGLState();
    let pendingError = null;
    let hasPendingError = false;
    try {
      applyPinnedUnpackState(state);
      const pages = currentPages();
      const indexed = [];
      for (let i = 0; i < pages.length; i += 1) {
        const page = pages[i];
        if (!page || typeof page !== 'object') continue;
        const idx = Number.isInteger(page.pageIndex) && page.pageIndex >= 0
          ? page.pageIndex
          : (singlePage ? pageIndexOfPage(singlePage) : i);
        indexed.push({ page, idx });
      }
      // Deterministic ascending pageIndex order regardless of getPages() array order.
      indexed.sort((a, b) => a.idx - b.idx);

      const live = new Set();
      for (const item of indexed) {
        live.add(item.idx);
        try {
          ensurePageImpl(item.page, item.idx);
        } catch (err) {
          // Record first failure, keep syncing remaining live pages and ALWAYS
          // run vanished-page teardown below so a single bad page neither leaks
          // vanished textures nor starves surviving pages of their uploads.
          if (!hasPendingError) {
            hasPendingError = true;
            pendingError = err;
          }
        }
      }

      const staleIndices = [];
      for (const pageIndex of pagesEntries.keys()) {
        if (!live.has(pageIndex)) staleIndices.push(pageIndex);
      }
      staleIndices.sort((a, b) => a - b);
      for (const pageIndex of staleIndices) {
        discardEntry(pageIndex, pagesEntries.get(pageIndex));
      }
      // Never leave dirty keys behind for pages that are no longer present.
      for (const key of Array.from(explicitFullPages)) {
        if (!live.has(key)) explicitFullPages.delete(key);
      }
      for (const key of Array.from(fallbackRectsByPage.keys())) {
        if (!live.has(key)) fallbackRectsByPage.delete(key);
      }

      // Flush any rects queued directly through textureManager.queueAtlasUpdate
      // for atlas textures not tracked by a page entry. Skip the unfiltered
      // catch-all when a page failed above so failed rects (restored into the
      // manager batcher) are not silently retried inside the same failed flush.
      if (hasManagerQueue && !hasPendingError) {
        try {
          const extra = manager.flushAtlasUploads();
          if (extra && extra.uploaded) {
            noteStatUploads(extra.uploaded, extra.bytes || 0);
          }
        } catch (err) {
          if (!hasPendingError) {
            hasPendingError = true;
            pendingError = err;
          }
        }
      }

      if (hasPendingError) throw pendingError;
      return { textureUploads: lastFlushUploads, uploaded: lastFlushUploads, bytes: lastFlushBytes };
    } finally {
      restoreUploadGLState(state);
    }
  }

  function resolvePageIndex(pageOrIndex) {
    if (typeof pageOrIndex === 'number' && Number.isInteger(pageOrIndex)) return pageOrIndex;
    if (pageOrIndex && typeof pageOrIndex === 'object' && Number.isInteger(pageOrIndex.pageIndex)) {
      return pageOrIndex.pageIndex;
    }
    // Single-page allocator objects without pageIndex use page index 0.
    if (singlePage && pageOrIndex === singlePage) return pageIndexOfPage(singlePage);
    return null;
  }

  function getTexture(pageOrIndex) {
    const idx = resolvePageIndex(pageOrIndex);
    if (idx === null) return null;
    const entry = pagesEntries.get(idx);
    if (!entry) return null;
    if (typeof manager.getTextureHandle === 'function') {
      try {
        return manager.getTextureHandle(entry.texId);
      } catch (_handleError) {
        return null;
      }
    }
    return null;
  }

  // Page-based bind-for-draw hook, consistent with getTexture(pageOrIndex):
  // accepts a page index (0, 1, ...) or a page object ({ pageIndex }) — never a
  // manager texId. Flushes coalesced dirty rects BEFORE binding GL texture.
  // Use bindTextureHandle(texId, unit) for raw textureManager texIds.
  function bindTexture(pageOrPageObj, unit) {
    if (disposed) return false;
    const idx = resolvePageIndex(pageOrPageObj);
    if (idx === null) return false;
    flush();
    const entry = pagesEntries.get(idx);
    if (!entry) return false;
    if (typeof manager.bindTexture === 'function') {
      return manager.bindTexture(entry.texId, unit);
    }
    return false;
  }

  function bindTextureHandle(texId, unit) {
    if (disposed || typeof manager.bindTexture !== 'function') return false;
    if (hasManagerQueue && typeof manager.flushAtlasUploads === 'function') {
      withPinnedUnpack(() => {
        try { manager.flushAtlasUploads(texId); } catch (_flushErr) { /* requireRecord throws inside bind below */ }
      });
    }
    return manager.bindTexture(texId, unit);
  }

  const adapter = {
    manager,
    sync() {
      const r = flush();
      return {
        textureUploads: r.textureUploads,
        textures: texturesFor,
        texturesFor,
      };
    },
    upload() {
      return adapter.sync();
    },
    flush,
    flushBeforeDraw: flush,
    flushPendingUploads: flush,
    ensurePage,
    bindTexture,
    bindTextureHandle,
    getTexture,
    textures: texturesFor,
    texturesFor,
    getTextureBinding() {
      return texturesFor;
    },
    getTextureHandle(pageOrIndex) {
      return getTexture(pageOrIndex);
    },
    markDirty(pageIndex, rect) {
      const idx = Number.isInteger(pageIndex) ? pageIndex : 0;
      if (rect && typeof rect === 'object') pushDirtyRect(idx, rect);
      else markPageFullDirty(idx);
    },
    addDirtyRect(pageIndex, rect) {
      adapter.markDirty(pageIndex, rect);
    },
    invalidate(page) {
      if (page === undefined || page === null) {
        for (const entry of pagesEntries.values()) markPageFullDirty(entry.pageIndex);
        return true;
      }
      const idx = Number.isInteger(page) ? page : page.pageIndex;
      if (Number.isInteger(idx)) markPageFullDirty(idx);
      return true;
    },
    onContextLost() {
      if (typeof manager.onContextLost === 'function') manager.onContextLost();
      // Release old GL handles (no longer valid on restore) so next flush
      // recreates textures with full page data rather than sub-rect patches.
      for (const entry of pagesEntries.values()) releaseEntry(entry);
      pagesEntries.clear();
      fallbackRectsByPage.clear();
      explicitFullPages.clear();
      return true;
    },
    onContextRestored() {
      return adapter.onContextLost();
    },
    getStats() {
      const localDirty = new Set(explicitFullPages);
      for (const [k, list] of fallbackRectsByPage) {
        if (list && list.length > 0) localDirty.add(k);
      }

      let pendingDirtyPages = localDirty.size;
      if (hasManagerQueue && typeof manager.getAtlasDirtyStats === 'function') {
        pendingDirtyPages = Math.max(pendingDirtyPages, manager.getAtlasDirtyStats().pendingTextures);
      }
      return {
        glyphPages: pagesEntries.size,
        textureUploads: lastFlushUploads,
        frameGlyphUploads: lastFlushUploads,
        totalGlyphUploads: totalTextureUploads,
        frameUploadBytes: lastFlushBytes,
        totalUploadBytes,
        totalRectsUploaded,
        totalFullUploads,
        fullPageReplaces,
        pendingDirtyPages,
      };
    },
    destroyAll() {
      if (disposed) return { destroyed: true, alreadyDisposed: true };
      for (const { target, name, original, wrapped } of wrappedMethods.splice(0)) {
        if (target[name] === wrapped) target[name] = original;
      }
      for (const { name, original, wrapped } of drawHooks.splice(0)) {
        try {
          if (glRef && glRef[name] === wrapped) glRef[name] = original;
        } catch (_restoreError) {
          // best-effort restore
        }
      }
      for (const entry of pagesEntries.values()) releaseEntry(entry);
      pagesEntries.clear();
      fallbackRectsByPage.clear();
      explicitFullPages.clear();
      if (ownManager && typeof manager.destroyAll === 'function') {
        try {
          manager.destroyAll();
        } catch (_destroyError) {
          // best-effort
        }
      }
      disposed = true;
      return { destroyed: true, alreadyDisposed: false };
    },
    dispose() {
      return adapter.destroyAll();
    },
  };

  function texturesFor(page) {
    const handle = getTexture(page);
    return handle === null || handle === undefined ? undefined : handle;
  }

  // Ensure pending dirty rects reach the GPU before ANY draw/present on the GL
  // context reads atlas textures — even for glyphs added after sync() or pages
  // that need eviction full-upload replacement.
  // CRITICAL: these hooks run AFTER the renderer already bound the texture it
  // wants to sample for this draw. Flushing binds atlas textures on unit 0, so
  // we MUST save unit 0's live TEXTURE_BINDING_2D before flushing and restore
  // it (reconciling manager bind cache) before invoking the real draw.
  const glRef = options.gl && (typeof options.gl === 'object' || typeof options.gl === 'function')
    ? options.gl
    : (manager && manager.gl && (typeof manager.gl === 'object' || typeof manager.gl === 'function') ? manager.gl : null);

  function rawSaveUnitZeroBinding() {
    if (!glRef) return { known: false, handle: null };
    const TEXTURE0 = glRef.TEXTURE0 !== undefined ? glRef.TEXTURE0 : 0x84c0;
    const ACTIVE_TEXTURE = glRef.ACTIVE_TEXTURE !== undefined ? glRef.ACTIVE_TEXTURE : 0x84e0;
    const TEXTURE_BINDING_2D = glRef.TEXTURE_BINDING_2D !== undefined ? glRef.TEXTURE_BINDING_2D : 0x8069;
    let prevActive = null;
    try {
      const trackedActive = readTrackedActiveEnum(glRef);
      if (trackedActive !== undefined) {
        prevActive = trackedActive;
      } else if (typeof glRef.getParameter === 'function') {
        prevActive = glRef.getParameter(ACTIVE_TEXTURE);
      }
      if (prevActive !== null && prevActive !== TEXTURE0 && typeof glRef.activeTexture === 'function') {
        glRef.activeTexture(TEXTURE0);
      }
      if (typeof glRef.getParameter !== 'function') return { known: false, handle: null };
      const handle = glRef.getParameter(TEXTURE_BINDING_2D);
      if (handle === null || typeof handle === 'object' || typeof handle === 'function') {
        return { known: true, handle };
      }
      return { known: false, handle: null };
    } catch (_err) {
      return { known: false, handle: null };
    } finally {
      if (prevActive !== null && prevActive !== TEXTURE0 && typeof glRef.activeTexture === 'function') {
        try { glRef.activeTexture(prevActive); } catch (_err) { /* best-effort */ }
      }
    }
  }

  function rawRestoreUnitZeroBinding(saved) {
    if (!glRef || !saved || !saved.known) return;
    const TEXTURE0 = glRef.TEXTURE0 !== undefined ? glRef.TEXTURE0 : 0x84c0;
    const ACTIVE_TEXTURE = glRef.ACTIVE_TEXTURE !== undefined ? glRef.ACTIVE_TEXTURE : 0x84e0;
    const TEXTURE_2D = glRef.TEXTURE_2D !== undefined ? glRef.TEXTURE_2D : 0x0de1;
    let prevActive = null;
    try {
      const trackedActive = readTrackedActiveEnum(glRef);
      if (trackedActive !== undefined) {
        prevActive = trackedActive;
      } else if (typeof glRef.getParameter === 'function') {
        prevActive = glRef.getParameter(ACTIVE_TEXTURE);
      }
      if (prevActive !== null && prevActive !== TEXTURE0 && typeof glRef.activeTexture === 'function') {
        glRef.activeTexture(TEXTURE0);
      }
      if (typeof glRef.bindTexture === 'function') glRef.bindTexture(TEXTURE_2D, saved.handle);
    } catch (_err) {
      // best-effort restore
    } finally {
      if (prevActive !== null && prevActive !== TEXTURE0 && typeof glRef.activeTexture === 'function') {
        try { glRef.activeTexture(prevActive); } catch (_err) { /* best-effort */ }
      }
    }
  }

  function readPropSafe(obj, name) {
    try { return obj ? obj[name] : undefined; } catch (_err) { return undefined; }
  }

  function glEnumSafe(gl, name, fallback) {
    const v = readPropSafe(gl, name);
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  }

  const UNPACK_STATE_NAMES = Object.freeze([
    ['UNPACK_SKIP_PIXELS', 0x0cf4],
    ['UNPACK_SKIP_ROWS', 0x0cf6],
    ['UNPACK_FLIP_Y_WEBGL', 0x9240],
    ['UNPACK_PREMULTIPLY_ALPHA_WEBGL', 0x9241],
    ['UNPACK_ALIGNMENT', 0x0cf5],
    ['UNPACK_ROW_LENGTH', 0x0cf2],
    ['UNPACK_IMAGE_HEIGHT', 0x806e],
    ['UNPACK_COLORSPACE_CONVERSION_WEBGL', 0x9243],
  ]);

  // M1331: tight-unpack tuple pinned for every atlas upload interval. All
  // uploader/manager uploads are tightly packed sub-rects, so ROW_LENGTH=0
  // (use width), SKIP_*=0 and ALIGNMENT=1 must hold while texSubImage2D runs;
  // a host left at e.g. ROW_LENGTH=atlasWidth (full-stride uploads) would
  // otherwise skew every row after the first. Caller values are restored in
  // restoreUploadGLState's finally path, including on failure.
  // M1463: IMAGE_HEIGHT=0 and COLORSPACE_CONVERSION=Browser default are
  // pinned/restored too when the context exposes those constants.
  const PINNED_UNPACK_VALUES = new Map([
    [0x0cf4, 0],
    [0x0cf6, 0],
    [0x0cf2, 0],
    [0x9240, false],
    [0x9241, false],
    [0x0cf5, 1],
  ]);
  if (readPropSafe(glRef, 'UNPACK_IMAGE_HEIGHT') !== undefined) PINNED_UNPACK_VALUES.set(0x806e, 0);
  if (readPropSafe(glRef, 'UNPACK_COLORSPACE_CONVERSION_WEBGL') !== undefined) {
    const browserDefault = readPropSafe(glRef, 'BROWSER_DEFAULT_WEBGL');
    PINNED_UNPACK_VALUES.set(0x9243, typeof browserDefault === 'number' ? browserDefault : 0x9244);
  }

  function readBindingOnUnitSafe(gl, getParameter, bindingEnum) {
    if (readPropSafe(gl, 'TEXTURE_BINDING_2D') === undefined || !getParameter) {
      return { known: false, handle: null };
    }
    try {
      const h = getParameter.call(gl, bindingEnum);
      if (h === null || typeof h === 'object' || typeof h === 'function') return { known: true, handle: h };
      return { known: false, handle: null };
    } catch (_err) {
      return { known: false, handle: null };
    }
  }

  // Snapshot caller GL state (5 UNPACK_* pixelStorei flags, ACTIVE_TEXTURE,
  // unit 0 and pre-upload active unit TEXTURE_BINDING_2D) before running any
  // uploader/manager GL work, and restore it in `finally`. Direct flush/ensurePage
  // restore UNPACK flags + ACTIVE_TEXTURE (leaving unit 0 bound to the last
  // uploaded atlas, matching textureManager.updateSubTexture / flushAtlasUploads);
  // draw hooks pass restoreUnitZero=true so a draw always samples the texture
  // the caller bound before the draw. Works with both the built-in
  // createTextureManager and minimal injected mock managers.
  function captureUploadGLState() {
    const gl = (glRef && (typeof glRef === 'object' || typeof glRef === 'function')) ? glRef : null;
    if (!gl) return null;
    const getParameter = readPropSafe(gl, 'getParameter');
    const canQuery = typeof getParameter === 'function';
    const texture0 = glEnumSafe(gl, 'TEXTURE0', 0x84c0);
    const activeTexEnum = glEnumSafe(gl, 'ACTIVE_TEXTURE', 0x84e0);
    const binding2dEnum = glEnumSafe(gl, 'TEXTURE_BINDING_2D', 0x8069);
    const texture2dEnum = glEnumSafe(gl, 'TEXTURE_2D', 0x0de1);

    const unpack = [];
    for (const [name, fallback] of UNPACK_STATE_NAMES) {
      const pname = glEnumSafe(gl, name, fallback);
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
        } catch (_err) { /* unreadable flag skipped, never guessed */ }
      }
      if (have && (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)))) {
        unpack.push([pname, value]);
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
      } catch (_err) { /* unknown active unit */ }
    }
    // Read the mutators only after the tracked reads above: the tracker seed has
    // installed its wrappers by now, so these are the live wrapped references.
    const activeTexture = readPropSafe(gl, 'activeTexture');
    const canSwitch = typeof activeTexture === 'function';

    // M1463: unbind an ambient PIXEL_UNPACK_BUFFER for the upload bracket and
    // remember its exact previous binding for restoreUploadGLState. CPU
    // texSubImage2D with an ArrayBufferView must never run with a PBO bound.
    let pbo = null;
    const bindBuffer = readPropSafe(gl, 'bindBuffer');
    const pboEnum = readPropSafe(gl, 'PIXEL_UNPACK_BUFFER');
    const pboBindingEnum = readPropSafe(gl, 'PIXEL_UNPACK_BUFFER_BINDING');
    if (typeof bindBuffer === 'function'
      && typeof pboEnum === 'number' && Number.isFinite(pboEnum)
      && typeof pboBindingEnum === 'number' && Number.isFinite(pboBindingEnum)) {
      let savedPbo;
      let readablePbo = canQuery;
      if (canQuery) {
        try {
          savedPbo = getParameter.call(gl, pboBindingEnum);
        } catch (_err) {
          readablePbo = false;
        }
      }
      if (readablePbo && (savedPbo === null || savedPbo === 0)) {
        pbo = { bindBuffer, pboEnum, unbound: false, handle: null };
      } else {
        const handle = readablePbo
          && (typeof savedPbo === 'object' || typeof savedPbo === 'function' || typeof savedPbo === 'number')
          ? savedPbo
          : null;
        try {
          bindBuffer.call(gl, pboEnum, null);
          pbo = { bindBuffer, pboEnum, unbound: true, handle };
        } catch (_err) {
          pbo = null;
        }
      }
    }

    let activeBinding = { known: false, handle: null };
    let unit0Binding = { known: false, handle: null };
    if (readPropSafe(gl, 'TEXTURE_BINDING_2D') !== undefined) {
      const trackedActiveBinding = savedActiveUnit !== null
        ? readTrackedBinding(gl, savedActiveUnit)
        : undefined;
      activeBinding = trackedActiveBinding !== undefined
        ? normalizeTrackedBinding(trackedActiveBinding)
        : readBindingOnUnitSafe(gl, getParameter, binding2dEnum);
      if (savedActiveUnit !== null && canSwitch) {
        if (savedActiveUnit === texture0) {
          // Active unit already is TEXTURE0: the active-unit binding just read
          // IS unit 0's binding — reuse it instead of querying the same pname twice.
          unit0Binding = activeBinding;
        } else {
          const trackedUnit0 = readTrackedBinding(gl, texture0);
          if (trackedUnit0 !== undefined) {
            unit0Binding = normalizeTrackedBinding(trackedUnit0);
          } else {
            let switched = false;
            try {
              activeTexture.call(gl, texture0);
              switched = true;
              unit0Binding = readBindingOnUnitSafe(gl, getParameter, binding2dEnum);
            } catch (_err) {
              unit0Binding = { known: false, handle: null };
            } finally {
              if (switched) {
                try { activeTexture.call(gl, savedActiveUnit); } catch (_err) { savedActiveUnit = null; }
              }
            }
          }
        }
      }
    }

    return {
      gl,
      unpack,
      texture2dEnum,
      texture0,
      savedActiveUnit,
      activeBinding,
      unit0Binding,
      pbo,
      pixelStorei: readPropSafe(gl, 'pixelStorei'),
      bindTexture: readPropSafe(gl, 'bindTexture'),
      activeTexture: canSwitch ? activeTexture : null,
    };
  }

  function restoreUploadGLState(state, restoreUnitZero = false) {
    if (!state) return;
    const { gl } = state;
    // Re-read the live mutators at restore time: the tracker (or another host
    // wrapper) may have wrapped them after this snapshot was captured, and a
    // stale pre-wrap reference would bypass the tracking bookkeeping.
    const livePixelStorei = readPropSafe(gl, 'pixelStorei');
    const liveBindTexture = readPropSafe(gl, 'bindTexture');
    const liveActiveTexture = readPropSafe(gl, 'activeTexture');
    let unit0HandledByManager = false;
    if (restoreUnitZero && state.unit0Binding.known) {
      const restorePrimary = readPropSafe(manager, 'restorePrimaryBinding');
      if (typeof restorePrimary === 'function') {
        try {
          restorePrimary.call(manager, { known: true, handle: state.unit0Binding.handle });
          unit0HandledByManager = true;
        } catch (_err) {
          unit0HandledByManager = false;
        }
      }
    }

    if (restoreUnitZero && !unit0HandledByManager && state.unit0Binding.known && typeof liveBindTexture === 'function') {
      try {
        if (liveActiveTexture) {
          liveActiveTexture.call(gl, state.texture0);
          liveBindTexture.call(gl, state.texture2dEnum, state.unit0Binding.handle);
        } else if (state.savedActiveUnit === null || state.savedActiveUnit === state.texture0) {
          liveBindTexture.call(gl, state.texture2dEnum, state.unit0Binding.handle);
        }
      } catch (_err) { /* best-effort */ }
    }

    if (restoreUnitZero && !state.unit0Binding.known) {
      const invalidateUnit0 = readPropSafe(manager, 'invalidateUnitZeroBindingCache');
      if (typeof invalidateUnit0 === 'function') {
        try { invalidateUnit0.call(manager); } catch (_err) { /* best-effort */ }
      }
    }

    // Restore pre-upload active unit (and its binding when restoring for draw).
    if (liveActiveTexture && state.savedActiveUnit !== null) {
      try {
        liveActiveTexture.call(gl, state.savedActiveUnit);
        if (restoreUnitZero && state.activeBinding.known && typeof liveBindTexture === 'function'
          && (state.savedActiveUnit !== state.texture0 || !unit0HandledByManager)) {
          liveBindTexture.call(gl, state.texture2dEnum, state.activeBinding.handle);
        }
      } catch (_err) { /* best-effort */ }
    }

    // Restore UNPACK_* flags last so nothing (manager or raw bind) can
    // overwrite caller flags after restore.
    if (typeof livePixelStorei === 'function') {
      for (const [pname, value] of state.unpack) {
        try { livePixelStorei.call(gl, pname, value); } catch (_err) { /* best-effort */ }
      }
    }

    // M1463: restore the exact pre-upload PIXEL_UNPACK_BUFFER binding.
    if (state.pbo && state.pbo.unbound) {
      try { state.pbo.bindBuffer.call(gl, state.pbo.pboEnum, state.pbo.handle); } catch (_err) { /* best-effort */ }
    }
  }

  function saveUnitZeroForDraw() {
    const state = captureUploadGLState();
    if (state) return { mode: 'full', state };
    if (typeof manager.saveUploadContextForDraw === 'function') {
      try { return { mode: 'ctx', saved: manager.saveUploadContextForDraw() }; } catch (_err) { /* fall through */ }
    }
    if (typeof manager.savePrimaryBinding === 'function') {
      try { return { mode: 'mgr', saved: manager.savePrimaryBinding() }; } catch (_err) { /* fall through */ }
    }
    return { mode: 'raw', saved: rawSaveUnitZeroBinding() };
  }

  function restoreUnitZeroForDraw(token) {
    if (!token) return;
    if (token.mode === 'full') {
      restoreUploadGLState(token.state, true);
      return;
    }
    if (token.mode === 'ctx' && typeof manager.restoreUploadContextForDraw === 'function') {
      manager.restoreUploadContextForDraw(token.saved);
      return;
    }
    if (token.mode === 'mgr' && typeof manager.restorePrimaryBinding === 'function') {
      manager.restorePrimaryBinding(token.saved);
      return;
    }
    rawRestoreUnitZeroBinding(token.saved);
    if (typeof manager.invalidateUnitZeroBindingCache === 'function') manager.invalidateUnitZeroBindingCache();
  }

  if (options.drawHook !== false && glRef) {
    const names = ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'drawRangeElements', 'readPixels'];
    for (const name of names) {
      let fn;
      try {
        fn = glRef[name];
      } catch (_err) {
        fn = undefined;
      }
      if (typeof fn !== 'function') continue;
      const wrapped = function atlasBeforeDrawFlush(...args) {
        if (inBeforeDraw) return fn.apply(this, args);
        // Steady-state draw with no pending atlas uploads: skip the full GL
        // state snapshot/flush/restore bracket and go straight to the draw.
        if (!hasPendingFlushWork()) return fn.apply(this, args);
        inBeforeDraw = true;
        let token = null;
        try {
          token = saveUnitZeroForDraw();
          flush();
        } catch (err) {
          try { restoreUnitZeroForDraw(token); } catch (_restoreError) { /* best-effort */ }
          inBeforeDraw = false;
          throw err;
        }
        inBeforeDraw = false;
        // Restore unit 0's bound texture BEFORE the real draw runs so this draw
        // samples the texture the caller bound, not the last flushed atlas page.
        try {
          restoreUnitZeroForDraw(token);
        } catch (_restoreError) {
          // Never prevent draw on best-effort cache restore failure.
        }
        return fn.apply(this, args);
      };
      try {
        glRef[name] = wrapped;
        drawHooks.push({ name, original: fn, wrapped });
      } catch (_assignError) {
        // Non-writable GL method: sync/bindTexture hooks still cover draw.
      }
    }
  }

  return adapter;
}

export const createAtlasTextureUploader = createGlyphAtlasUploader;
export default createGlyphAtlasUploader;
