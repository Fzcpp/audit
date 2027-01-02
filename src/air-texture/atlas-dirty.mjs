// Glyph atlas dirty-region coalescing, canonical glyph page surface (shelf
// allocation, pixel blitting, UV rects, dirty tracking) and batched texture
// upload helpers. Pure JS, host-agnostic: no node: imports, no DOM globals.

export const ATLAS_DIRTY_DEFAULTS = Object.freeze({
  maxRects: 4,
  unionAreaRatio: 1.5,
});

const MAX_TRACKED_RECTS = 64;

function atlasDirtyError(message, code, cause) {
  const err = new Error(`atlas-dirty: ${message}`);
  err.name = 'AtlasDirtyError';
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

function toFiniteNumber(value, code, label) {
  let num;
  try {
    num = Number(value);
  } catch (cause) {
    throw atlasDirtyError(`${label} must be a finite number`, code, cause);
  }
  if (!Number.isFinite(num)) {
    throw atlasDirtyError(`${label} must be a finite number`, code);
  }
  return num;
}

function clampInt(value, lo, hi, label = 'atlas dimension') {
  const num = toFiniteNumber(value, 'ATLAS_DIRTY_INVALID_DIMENSION', label);
  const n = Math.floor(num);
  if (n < lo) return lo;
  if (n > hi) return hi;
  return n;
}

function safeNumberOption(value, defaultValue, label) {
  if (value === undefined || value === null) return defaultValue;
  return toFiniteNumber(value, 'ATLAS_DIRTY_INVALID_OPTION', label);
}

const NORM_SCRATCH = { x: 0, y: 0, w: 0, h: 0 };
const COALESCE_CTX_POOL = [];
const EMPTY_OPTS = Object.freeze({});

// Normalizes `rect` into atlas-clamped integer bounds, writing `{x, y, w, h}`
// into `out` (a caller-reused scratch object) and returning false when the
// rect is unusable. Scratch writes happen only after every rect property has
// been read, so a hostile getter that re-enters this code cannot clobber a
// half-written result.
// Integer bounds must come from the span ends (floor left/top, ceil
// right/bottom), not from ceil-ing the size: a fractional origin loses the
// fractional part of the far edge (e.g. x=1.9,w=10.2 ends at 12.1 and touches
// pixel column 12, but floor(x)+ceil(w) = 1+11 = 12 exclusive leaves column
// 12 dirty-but-never-uploaded).
function writeNormalizedRect(rect, maxW, maxH, out) {
  if (!rect || typeof rect !== 'object') return false;
  let x;
  let y;
  let w;
  let h;
  try {
    x = Number(rect.x);
    y = Number(rect.y);
    w = rect.w !== undefined ? Number(rect.w) : (rect.width !== undefined ? Number(rect.width) : NaN);
    h = rect.h !== undefined ? Number(rect.h) : (rect.height !== undefined ? Number(rect.height) : NaN);
  } catch (cause) {
    throw atlasDirtyError('dirty rect fields must be readable finite numbers', 'ATLAS_DIRTY_RECT_INVALID', cause);
  }
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return false;
  if (x < 0) {
    w += x;
    x = 0;
  }
  if (y < 0) {
    h += y;
    y = 0;
  }
  const left = Math.floor(x);
  const top = Math.floor(y);
  const right = left + (Math.ceil(x + w) - left);
  const bottom = top + (Math.ceil(y + h) - top);
  const clampedLeft = left > maxW ? maxW : left;
  const clampedTop = top > maxH ? maxH : top;
  const clampedRight = right < 0 ? 0 : (right > maxW ? maxW : right);
  const clampedBottom = bottom < 0 ? 0 : (bottom > maxH ? maxH : bottom);
  const rw = clampedRight - clampedLeft;
  const rh = clampedBottom - clampedTop;
  if (rw <= 0 || rh <= 0) return false;
  out.x = clampedLeft;
  out.y = clampedTop;
  out.w = rw;
  out.h = rh;
  return true;
}

export function normalizeDirtyRect(rect, atlasWidth, atlasHeight) {
  const maxW = clampInt(atlasWidth, 0, 0x7fffffff, 'atlasWidth');
  const maxH = clampInt(atlasHeight, 0, 0x7fffffff, 'atlasHeight');
  if (maxW <= 0 || maxH <= 0) return null;
  if (!writeNormalizedRect(rect, maxW, maxH, NORM_SCRATCH)) return null;
  const w = NORM_SCRATCH.w;
  const h = NORM_SCRATCH.h;
  return { x: NORM_SCRATCH.x, y: NORM_SCRATCH.y, w, h, width: w, height: h };
}

function rectArea(r) {
  return r.w * r.h;
}

function unionArea(a, b) {
  const w = Math.max(a.x + a.w, b.x + b.w) - Math.min(a.x, b.x);
  const h = Math.max(a.y + a.h, b.y + b.h) - Math.min(a.y, b.y);
  return w * h;
}

function unionAreaRatioOf(a, b) {
  // M85 R3: inline union area — no bounding-box object allocation per pair
  // in the coalesce fold (the result is identical).
  const sumArea = rectArea(a) + rectArea(b);
  return sumArea > 0 ? unionArea(a, b) / sumArea : Infinity;
}

function rectsTouchOrOverlap(a, b, gap = 0) {
  return a.x <= b.x + b.w + gap
    && b.x <= a.x + a.w + gap
    && a.y <= b.y + b.h + gap
    && b.y <= a.y + a.h + gap;
}

// Waste-free adjacency only: rects that overlap, are edge-adjacent over a
// shared segment, or are contained merge into their bounding box without
// uploading clean pixels. Corner-only contact fails this check (the
// bounding box would be mostly clean quadrant pixels) and falls through
// to the union-area-ratio rule in coalesceDirtyRects.
function rectsOverlapOrShareEdge(a, b) {
  const overlapX = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const overlapY = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return (overlapX > 0 && overlapY >= 0) || (overlapY > 0 && overlapX >= 0);
}

function edgeDistance(a, b) {
  const dx = Math.max(0, Math.max(a.x - (b.x + b.w), b.x - (a.x + a.w)));
  const dy = Math.max(0, Math.max(a.y - (b.y + b.h), b.y - (a.y + a.h)));
  return dx * dx + dy * dy;
}

// Merges dirty rects `{x, y, w|width, h|height}` intersected to atlas bounds:
// - drops zero-area / out-of-bounds rects;
// - merges overlapping / touching rects whose union area <= ratio (default 1.5) x sum of areas;
// - when more than `maxRects` (default 4) remain, greedily merges the pair with the
//   smallest extra-area cost (closest / tightest bounding box) until count <= maxRects.
function readCoalesceOption(opts, key) {
  try {
    return opts[key];
  } catch (cause) {
    throw atlasDirtyError(`options.${key} must be readable`, 'ATLAS_DIRTY_INVALID_OPTION', cause);
  }
}

export function coalesceDirtyRects(rects, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const rawWOpt = readCoalesceOption(opts, 'width');
  const rawW = rawWOpt !== undefined ? rawWOpt : readCoalesceOption(opts, 'atlasWidth');
  const rawHOpt = readCoalesceOption(opts, 'height');
  const rawH = rawHOpt !== undefined ? rawHOpt : readCoalesceOption(opts, 'atlasHeight');
  const rawAtlasWidth = rawW !== undefined ? rawW : 0x7fffffff;
  const rawAtlasHeight = rawH !== undefined ? rawH : 0x7fffffff;
  const atlasWidth = clampInt(rawAtlasWidth, 0, 0x7fffffff, 'width');
  const atlasHeight = clampInt(rawAtlasHeight, 0, 0x7fffffff, 'height');
  const maxRectsNum = safeNumberOption(readCoalesceOption(opts, 'maxRects'), ATLAS_DIRTY_DEFAULTS.maxRects, 'maxRects');
  if (!Number.isInteger(maxRectsNum) || maxRectsNum < 1) {
    throw atlasDirtyError('maxRects must be a positive integer', 'ATLAS_DIRTY_INVALID_OPTION');
  }
  const maxRects = maxRectsNum;
  const ratioNum = safeNumberOption(readCoalesceOption(opts, 'unionAreaRatio'), ATLAS_DIRTY_DEFAULTS.unionAreaRatio, 'unionAreaRatio');
  if (!(ratioNum > 0)) {
    throw atlasDirtyError('unionAreaRatio must be greater than zero', 'ATLAS_DIRTY_INVALID_OPTION');
  }
  const ratio = ratioNum;

  const ctx = COALESCE_CTX_POOL.pop() || {
    active: [],
    scratch: { x: 0, y: 0, w: 0, h: 0 },
  };
  try {
    const active = ctx.active;
    const scratch = ctx.scratch;
    let liveCount = 0;
    try {
      if (Array.isArray(rects)) {
        for (let idx = 0; idx < rects.length; idx += 1) {
        if (!writeNormalizedRect(rects[idx], atlasWidth, atlasHeight, scratch)) continue;
        for (let i = 0; i < liveCount; i += 1) {
          const other = active[i];
          if (!(rectsOverlapOrShareEdge(scratch, other) || unionAreaRatioOf(scratch, other) <= ratio)) continue;
          const left = other.x < scratch.x ? other.x : scratch.x;
          const top = other.y < scratch.y ? other.y : scratch.y;
          const otherRight = other.x + other.w;
          const scratchRight = scratch.x + scratch.w;
          const otherBottom = other.y + other.h;
          const scratchBottom = scratch.y + scratch.h;
          scratch.x = left;
          scratch.y = top;
          scratch.w = (otherRight > scratchRight ? otherRight : scratchRight) - left;
          scratch.h = (otherBottom > scratchBottom ? otherBottom : scratchBottom) - top;
          for (let k = i; k < liveCount - 1; k += 1) active[k] = active[k + 1];
          active[liveCount - 1] = undefined;
          liveCount -= 1;
          i = -1;
        }
        let target = active[liveCount];
        if (target === undefined) {
          target = { x: 0, y: 0, w: 0, h: 0 };
          active[liveCount] = target;
        }
          target.x = scratch.x;
          target.y = scratch.y;
          target.w = scratch.w;
          target.h = scratch.h;
          liveCount += 1;
        }
      }
    } catch (cause) {
      if (cause && cause.code) throw cause;
      throw atlasDirtyError('dirty rect list could not be read', 'ATLAS_DIRTY_LIST_INVALID', cause);
    }

    const merged = new Array(liveCount);
    for (let i = 0; i < liveCount; i += 1) {
      const r = active[i];
      merged[i] = { x: r.x, y: r.y, w: r.w, h: r.h, width: r.w, height: r.h };
    }

    while (merged.length > maxRects) {
      let bestI = 0;
      let bestJ = 1;
      let bestCost = Infinity;
      const count = merged.length;
      for (let i = 0; i < count; i += 1) {
        const a = merged[i];
        const aRight = a.x + a.w;
        const aBottom = a.y + a.h;
        const aArea = a.w * a.h;
        for (let j = i + 1; j < count; j += 1) {
          const b = merged[j];
          const unionW = Math.max(aRight, b.x + b.w) - Math.min(a.x, b.x);
          const unionH = Math.max(aBottom, b.y + b.h) - Math.min(a.y, b.y);
          const uArea = unionW * unionH;
          const extraArea = uArea - aArea - b.w * b.h;
          const cost = extraArea >= 0
            ? extraArea
            : edgeDistance(a, b) + uArea * 1e-3;
          if (cost < bestCost) {
            bestCost = cost;
            bestI = i;
            bestJ = j;
          }
        }
      }
      const a = merged[bestI];
      const b = merged[bestJ];
      const x = Math.min(a.x, b.x);
      const y = Math.min(a.y, b.y);
      const right = Math.max(a.x + a.w, b.x + b.w);
      const bottom = Math.max(a.y + a.h, b.y + b.h);
      const w = right - x;
      const h = bottom - y;
      for (let k = bestJ; k < count - 1; k += 1) merged[k] = merged[k + 1];
      merged.pop();
      a.x = x;
      a.y = y;
      a.w = w;
      a.h = h;
      a.width = w;
      a.height = h;
    }

    return merged;
  } finally {
    ctx.active.length = 0;
    if (COALESCE_CTX_POOL.length < 4) COALESCE_CTX_POOL.push(ctx);
  }
}

export function extractTightlyPackedSubRect(pixels, atlasWidth, rect, bytesPerPixel = 1) {
  const bpp = Number.isInteger(bytesPerPixel) && bytesPerPixel > 0 ? bytesPerPixel : 1;
  const width = Math.floor(atlasWidth);
  if (!pixels || !Number.isInteger(width) || width <= 0 || !rect || typeof rect !== 'object') return null;
  const x = Math.floor(Number(rect.x));
  const y = Math.floor(Number(rect.y));
  const w = Math.floor(Number(rect.w !== undefined ? rect.w : rect.width));
  const h = Math.floor(Number(rect.h !== undefined ? rect.h : rect.height));
  if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(w) || !Number.isInteger(h)) return null;
  if (x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > width) return null;
  const out = new Uint8Array(w * h * bpp);
  const rowBytes = w * bpp;
  const srcStride = width * bpp;
  for (let row = 0; row < h; row += 1) {
    const srcStart = (y + row) * srcStride + x * bpp;
    if (srcStart < 0 || srcStart + rowBytes > pixels.length) return null;
    out.set(pixels.subarray(srcStart, srcStart + rowBytes), row * rowBytes);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Canonical glyph page surface: the single owner for single-page shelf
// allocation, pixel blitting, UV rects and dirty-rect tracking.
//
// Both glyph page consumers build on this one implementation:
//   - src/air-font/glyph-atlas.mjs backs every atlas page with a surface
//     (multi-page shelf packing, glyph records, presets and LRU eviction);
//   - src/air-texture/glyph-page.mjs wraps a surface as the strict
//     createGlyphPageAllocator facade (validated sizes, stats, failure split).
// The implementation lives in this module because it is already part of the
// pinned wx engine bundle closure; adding a separate page module pulled into
// glyph-atlas would change that closure's module count.
// ---------------------------------------------------------------------------

export const GLYPH_PAGE_FORMAT_CHANNELS = Object.freeze({
  r8: 1,
  alpha: 1,
  rgba: 4,
  rgba8: 4,
});

// Lower-case format name with the historical aliases ('rgba' -> 'rgba8',
// 'alpha' -> 'r8'); undefined/null -> 'r8'; empty -> null; uncoercible values
// (symbols or throwing toString) throw a typed fail-closed error.
export function normalizeGlyphPageFormat(format) {
  if (format === undefined || format === null) return 'r8';
  if (typeof format === 'symbol') {
    throw atlasDirtyError('format must be a string, got symbol', 'ATLAS_DIRTY_FORMAT_INVALID');
  }
  let text;
  try {
    text = typeof format === 'string' ? format : String(format);
  } catch (cause) {
    throw atlasDirtyError('format must be coercible to a string', 'ATLAS_DIRTY_FORMAT_INVALID', cause);
  }
  const key = text.toLowerCase();
  if (key === '') return null;
  if (key === 'rgba') return 'rgba8';
  if (key === 'alpha') return 'r8';
  return key;
}

export function glyphPageBytesPerPixel(format) {
  const key = normalizeGlyphPageFormat(format);
  if (key !== null && Object.prototype.hasOwnProperty.call(GLYPH_PAGE_FORMAT_CHANNELS, key)) {
    return GLYPH_PAGE_FORMAT_CHANNELS[key];
  }
  return 1;
}

function describePageValue(value) {
  if (value === null || typeof value !== 'object' && typeof value !== 'function') return String(value);
  return typeof value;
}

function createBlankPageShelf(padding) {
  return { cursorX: padding, cursorY: padding, shelfHeight: 0 };
}

function toPagePixels(data, byteLength) {
  if (data === undefined || data === null) return new Uint8Array(byteLength);
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (Array.isArray(data)) return Uint8Array.from(data);
  throw atlasDirtyError('data must be a Uint8Array, ArrayBuffer, typed array view or number array', 'ATLAS_DIRTY_DATA_INVALID');
}

/**
 * Create a canonical single-page glyph surface.
 *
 * - `padding` is the page border; `gap` is the inter-slot spacing (defaults to
 *   `padding`), both in pixels with no implicit clamping (callers choose).
 * - `shelf` is the live shelf state object `{ cursorX, cursorY, shelfHeight }`
 *   mutated in place by alloc(); callers that expose it (glyph-atlas pages)
 *   keep object identity across placements and get a fresh object from
 *   reset().
 * - `data` is an optional existing pixel buffer (used as-is when it is a
 *   Uint8Array, matching the preset-page identity contract).
 * - Dirty rects are coalesced by coalesceDirtyRects() and handed out as
 *   clones; reset() marks the whole page dirty.
 */
export function createGlyphPageSurface(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const width = opts.width;
  const height = opts.height;
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new RangeError(
      `glyph-page-surface: width and height must be positive integers, got ${describePageValue(width)}x${describePageValue(height)}`,
    );
  }
  const channels = glyphPageBytesPerPixel(opts.format);
  const padding = Number.isInteger(opts.padding) && opts.padding >= 0 ? opts.padding : 0;
  const rawGap = opts.gap;
  const gap = rawGap === undefined || rawGap === null
    ? padding
    : (Number.isInteger(rawGap) && rawGap >= 0 ? rawGap : padding);
  const pixels = toPagePixels(opts.data, width * height * channels);
  let shelf = opts.shelf && typeof opts.shelf === 'object' ? opts.shelf : createBlankPageShelf(padding);

  let dirtyRects = [];
  let dirtyFull = false;
  let dirtyVersion = 0;
  let cachedDirty = null;
  let cachedDirtyFor = null;
  let cachedDirtyVersion = -1;

  function markDirty(x, y, w, h) {
    if (dirtyFull) return;
    if (!(w > 0) || !(h > 0)) return;
    dirtyRects.push({ x, y, w, h });
    dirtyVersion += 1;
    if (dirtyRects.length > 64) {
      dirtyRects = coalesceDirtyRects(dirtyRects, { width, height });
      dirtyVersion += 1;
      // The coalesced replacement is already the canonical snapshot for these
      // rects — prime the getDirtyRects() cache (M85 R3).
      cachedDirty = dirtyRects;
      cachedDirtyFor = dirtyRects;
      cachedDirtyVersion = dirtyVersion;
    }
  }

  function markFullDirty() {
    dirtyRects = [];
    dirtyFull = true;
    dirtyVersion += 1;
    cachedDirty = null;
    cachedDirtyFor = null;
    cachedDirtyVersion = -1;
  }

  // M53 R2: cached coalesced snapshot for the idle probe; callers still
  // receive fresh clones so mutating a returned rect/array cannot corrupt the
  // cache. dirtyFull short-circuits before the cache.
  function getDirtyRects() {
    if (dirtyFull) return [{ x: 0, y: 0, w: width, h: height, width, height }];
    if (dirtyRects.length === 0) return [];
    if (cachedDirty !== null && cachedDirtyFor === dirtyRects && cachedDirtyVersion === dirtyVersion) {
      const out = new Array(cachedDirty.length);
      for (let i = 0; i < cachedDirty.length; i += 1) {
        const r = cachedDirty[i];
        out[i] = { x: r.x, y: r.y, w: r.w, h: r.h, width: r.width, height: r.height };
      }
      return out;
    }
    const coalesced = coalesceDirtyRects(dirtyRects, { width, height });
    cachedDirty = coalesced;
    cachedDirtyFor = dirtyRects;
    cachedDirtyVersion = dirtyVersion;
    const out = new Array(coalesced.length);
    for (let i = 0; i < coalesced.length; i += 1) {
      const r = coalesced[i];
      out[i] = { x: r.x, y: r.y, w: r.w, h: r.h, width: r.width, height: r.height };
    }
    return out;
  }

  function consumeDirtyRects() {
    const out = getDirtyRects();
    dirtyRects = [];
    dirtyFull = false;
    dirtyVersion += 1;
    cachedDirty = null;
    cachedDirtyFor = null;
    cachedDirtyVersion = -1;
    return out;
  }

  const maxShelfX = width - padding;
  const maxShelfY = height - padding;

  // Row-band shelf placement: left-to-right on the current shelf, wrapping to
  // a new shelf (cursorY + shelfHeight + gap) when the width overflows a
  // non-empty shelf. A rect that does not fit returns null and leaves the
  // shelf cursor untouched. This is the single shelf-packing implementation
  // shared by glyph-atlas pages and the glyph-page allocator facade.
  function alloc(rectWidth, rectHeight) {
    const s = shelf;
    const shelfY = s.cursorY;
    const shelfH = s.shelfHeight;
    let nextX = s.cursorX;
    let nextY = shelfY;
    let nextRowHeight = Math.max(shelfH, rectHeight);
    let rightX = nextX + rectWidth;
    if (rightX > maxShelfX && nextX > padding) {
      nextX = padding;
      nextY = shelfY + shelfH + gap;
      nextRowHeight = rectHeight;
      rightX = nextX + rectWidth;
    }
    if (rightX > maxShelfX || nextY + rectHeight > maxShelfY) return null;
    s.cursorX = rightX + gap;
    s.cursorY = nextY;
    s.shelfHeight = nextRowHeight;
    return { x: nextX, y: nextY };
  }

  // Top-origin normalized UV rect (FLIP_Y=false edge convention): u by page
  // width, v by page height, v0 < v1; covers the bitmap only.
  function uvRect(x, y, rectWidth, rectHeight) {
    return {
      u0: x / width,
      v0: y / height,
      u1: (x + rectWidth) / width,
      v1: (y + rectHeight) / height,
      x,
      y,
      width: rectWidth,
      height: rectHeight,
      pageWidth: width,
      pageHeight: height,
    };
  }

  // Shared row-band pixel copier: word-at-a-time compare where both row
  // starts are 4-aligned, bytewise tail/rows otherwise. Reports whether the
  // region already equaled the source (`identical`), whether the destination
  // already held non-zero ink (`regionHasInk`), and skips the copy when an
  // identical inked region is re-blitted (M1332).
  function copyRect(x, y, w, h, src, srcStrideBytes) {
    const rowBytes = w * channels;
    let identical = true;
    let regionHasInk = false;
    const wordsPerRow = Math.floor(rowBytes / 4);
    for (let row = 0; row < h; row += 1) {
      const srcStart = row * srcStrideBytes;
      const dstStart = ((y + row) * width + x) * channels;
      let compared = 0;
      if (wordsPerRow > 0 && src instanceof Uint8Array
        && (pixels.byteOffset + dstStart) % 4 === 0 && (src.byteOffset + srcStart) % 4 === 0) {
        const dstWords = new Uint32Array(pixels.buffer, pixels.byteOffset + dstStart, wordsPerRow);
        const srcWords = new Uint32Array(src.buffer, src.byteOffset + srcStart, wordsPerRow);
        for (let wi = 0; wi < wordsPerRow; wi += 1) {
          const dstWord = dstWords[wi];
          if (dstWord !== 0) regionHasInk = true;
          if (srcWords[wi] !== dstWord) identical = false;
        }
        compared = wordsPerRow * 4;
      }
      for (let i = compared; i < rowBytes; i += 1) {
        const dstByte = pixels[dstStart + i];
        if (dstByte !== 0) regionHasInk = true;
        if (src[srcStart + i] !== dstByte) identical = false;
      }
      if (!identical && regionHasInk) break;
    }
    if (identical && regionHasInk) {
      return { skipped: true, identical: true, regionHasInk: true };
    }
    for (let row = 0; row < h; row += 1) {
      const srcStart = row * srcStrideBytes;
      const dstStart = ((y + row) * width + x) * channels;
      pixels.set(src.subarray(srcStart, srcStart + rowBytes), dstStart);
    }
    return { skipped: false, identical, regionHasInk };
  }

  // Strict blit primitive for the glyph-page allocator facade; the caller
  // validates bounds/stride/data length and converts `src` to a Uint8Array
  // first. A skipped identical-ink re-blit leaves counters and dirty set
  // untouched; every other call dirties the rect (including a first-touch
  // zero-over-zero write, M1332).
  function blitRect(x, y, w, h, src, srcWidthPx) {
    const srcWidth = srcWidthPx === undefined ? w : srcWidthPx;
    const result = copyRect(x, y, w, h, src, srcWidth * channels);
    if (result.skipped) {
      return { x, y, width: w, height: h, skipped: true, changed: false, bytes: 0 };
    }
    markDirty(x, y, w, h);
    return {
      x,
      y,
      width: w,
      height: h,
      skipped: false,
      changed: !result.identical,
      bytes: w * h * channels,
    };
  }

  // Compact-row pixel copy used by glyph-atlas recordGlyph: raw
  // Uint8Array / ArrayBuffer / view / Array sources whose length covers
  // w*h*channels are copied; non-buffer host sources and short buffers return
  // false without copying. Unreadable or detached sources throw a typed
  // fail-closed error with `cause`. Marks dirty only when bytes changed.
  function writeSubRect(x, y, w, h, src) {
    if (w <= 0 || h <= 0) return false;
    try {
      let source = src;
      if (!(source instanceof Uint8Array)) {
        if (source instanceof ArrayBuffer) source = new Uint8Array(source);
        else if (ArrayBuffer.isView(source)) source = new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
        else if (Array.isArray(source)) source = Uint8Array.from(source);
        else return false;
      }
      const rowBytes = w * channels;
      if (source.byteLength < rowBytes * h) return false;
      const result = copyRect(x, y, w, h, source, rowBytes);
      if (!result.skipped && !result.identical) {
        markDirty(x, y, w, h);
        return true;
      }
      return false;
    } catch (cause) {
      throw atlasDirtyError('writeSubRect source could not be read or copied', 'ATLAS_DIRTY_WRITE_SUBRECT_FAILED', cause);
    }
  }

  // Zero the page, replace the shelf with a fresh blank object (so callers
  // tracking shelf identity — uploader eviction detection, atlas-tracker —
  // still observe a reset) and mark the whole page dirty. Returns the new
  // shelf object.
  function reset() {
    pixels.fill(0);
    shelf = createBlankPageShelf(padding);
    markFullDirty();
    return shelf;
  }

  return {
    width,
    height,
    channels,
    padding,
    gap,
    get shelf() { return shelf; },
    get data() { return pixels; },
    getPixels() { return pixels; },
    alloc,
    uvRect,
    blitRect,
    writeSubRect,
    getDirtyRects,
    consumeDirtyRects,
    markFullDirty,
    reset,
  };
}

export function createAtlasUploadBatcher(options = {}) {
  // M23: peek()/consume() share a cached coalesced snapshot per key (rebuilt
  // on the next mark after invalidation) and hasAnyPending() probes without
  // allocating a key list; callers still receive cloned rect objects so a
  // mutated snapshot can never corrupt pending state.
  const opts = options && typeof options === 'object' ? options : {};
  const maxRectsRaw = Number(opts.maxRects);
  const maxRects = Number.isInteger(maxRectsRaw) && maxRectsRaw >= 1 ? maxRectsRaw : ATLAS_DIRTY_DEFAULTS.maxRects;
  const ratioRaw = Number(opts.unionAreaRatio);
  const unionAreaRatio = Number.isFinite(ratioRaw) && ratioRaw > 0 ? ratioRaw : ATLAS_DIRTY_DEFAULTS.unionAreaRatio;

  // state per tracked object (texId or page key): { rects: [], full: boolean, merged: rects|null }
  // `merged` caches the coalesced snapshot for the pending rects; it is
  // invalidated on every markDirty/markFull/restore so repeated peek() calls
  // and the peek()+consume() pair in one flush coalesce only once.
  const states = new Map();
  const owners = new Map();

  function stateFor(key) {
    let s = states.get(key);
    if (!s) {
      s = { rects: [], full: false, merged: null };
      states.set(key, s);
    }
    return s;
  }

  function mergeOwner(key, owner) {
    if (!owner || typeof owner !== 'object') return;
    const keys = Object.keys(owner);
    if (keys.length === 0) return;
    let existing = owners.get(key);
    if (!existing) {
      existing = {};
      owners.set(key, existing);
    }
    for (let i = 0; i < keys.length; i += 1) {
      const name = keys[i];
      if (name === '__proto__') {
        Object.defineProperty(existing, name, {
          value: owner[name], enumerable: true, writable: true, configurable: true,
        });
      } else {
        existing[name] = owner[name];
      }
    }
  }

  const coalesceOpts = { width: undefined, height: undefined, maxRects, unionAreaRatio };

  function mergedRectsFor(key, s) {
    if (s.merged !== null) return s.merged;
    const meta = owners.get(key);
    coalesceOpts.width = meta && meta.width !== undefined ? Number(meta.width) : undefined;
    coalesceOpts.height = meta && meta.height !== undefined ? Number(meta.height) : undefined;
    s.merged = coalesceDirtyRects(s.rects, coalesceOpts);
    return s.merged;
  }

  function cloneRects(rects) {
    const out = new Array(rects.length);
    for (let i = 0; i < rects.length; i += 1) {
      const r = rects[i];
      out[i] = { x: r.x, y: r.y, w: r.w, h: r.h, width: r.width, height: r.height };
    }
    return out;
  }

  function markDirty(key, rect, meta = {}) {
    if (key === undefined || key === null) return false;
    const owner = meta && typeof meta === 'object' ? meta : {};
    mergeOwner(key, owner);
    const width = owner.width !== undefined ? Number(owner.width) : (owner.atlasWidth !== undefined ? Number(owner.atlasWidth) : undefined);
    const height = owner.height !== undefined ? Number(owner.height) : (owner.atlasHeight !== undefined ? Number(owner.atlasHeight) : undefined);
    const s = stateFor(key);
    // P2-1: mergeOwner may have changed this key's width/height even when
    // the rect below fails normalization — peek() re-derives bounds from the
    // owner map, so any cached snapshot coalesced under the old bounds must
    // be dropped here unconditionally (a failed mark then only forces one
    // re-coalesce on the next peek, matching the pre-cache semantics).
    s.merged = null;
    if (s.full) return true;
    if (rect === undefined || rect === null || owner.full === true) {
      s.full = true;
      s.rects.length = 0;
      s.merged = null;
      return true;
    }
    const n = normalizeDirtyRect(rect, width !== undefined ? width : 0x7fffffff, height !== undefined ? height : 0x7fffffff);
    if (!n) return false;
    s.rects.push(n);
    s.merged = null;
    if (s.rects.length > MAX_TRACKED_RECTS) {
      s.rects = coalesceDirtyRects(s.rects, { width, height, maxRects, unionAreaRatio });
    }
    return true;
  }

  function markFull(key, meta = {}) {
    return markDirty(key, null, { ...meta, full: true });
  }

  function clear(key) {
    if (key === undefined) {
      states.clear();
      owners.clear();
      return;
    }
    states.delete(key);
    owners.delete(key);
  }

  function peek(key) {
    const s = states.get(key);
    if (!s) return { full: false, rects: [] };
    return {
      full: s.full,
      rects: s.full ? [] : cloneRects(mergedRectsFor(key, s)),
    };
  }

  function hasPending(key) {
    const s = states.get(key);
    return Boolean(s && (s.full || s.rects.length > 0));
  }

  function hasAnyPending() {
    for (const s of states.values()) {
      if (s.full || s.rects.length > 0) return true;
    }
    return false;
  }

  function pendingKeys() {
    const out = [];
    for (const key of states.keys()) {
      const s = states.get(key);
      if (s.full || s.rects.length > 0) out.push(key);
    }
    return out;
  }

  function consume(key) {
    const s = states.get(key);
    if (!s) return { full: false, rects: [] };
    const snapshot = {
      full: s.full,
      rects: s.full ? [] : cloneRects(mergedRectsFor(key, s)),
    };
    states.delete(key);
    return snapshot;
  }

  // M1037: failure-atomic consume. Callers that upload from a peek snapshot
  // must clear pending state ONLY after every texSubImage2D succeeds; on
  // failure they re-mark the peeked rects (not a blunt full page) so a retry
  // re-uploads exactly the unsent pixels. restore() puts unconsumed snapshot
  // rects back (merged with anything dirtied meanwhile) without dropping
  // entries dirtied during the failed upload attempt.
  function restore(key, snapshot) {
    if (key === undefined || key === null || !snapshot) return false;
    if (snapshot.full === true) {
      markFull(key, {});
      return true;
    }
    const rects = Array.isArray(snapshot.rects) ? snapshot.rects : [];
    let restored = false;
    for (let i = 0; i < rects.length; i += 1) {
      if (markDirty(key, rects[i], EMPTY_OPTS)) restored = true;
    }
    // Empty snapshot: still ensure an (empty) state exists so pendingKeys /
    // hasPending stay consistent for callers that restore after a no-op peek.
    if (!restored) stateFor(key);
    return true;
  }

  return {
    maxRects,
    unionAreaRatio,
    markDirty,
    markFull,
    clear,
    peek,
    consume,
    restore,
    hasPending,
    hasAnyPending,
    pendingKeys,
  };
}
