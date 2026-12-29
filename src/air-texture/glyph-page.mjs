// Pure buffer glyph atlas page allocator and blitter (row-band shelf packing).
// Pure JS, host-agnostic: manages a CPU Uint8Array mirror with no platform calls.
//
// UV / gutter contract (M1036):
// - alloc() returns the BITMAP origin (x, y): the caller blits glyph pixels at
//   exactly that origin (no extra slot+pad offset — the shelf pen already
//   starts at `padding` and advances by width + gap per slot).
// - padding (page border) and gap (between slots) are both clamped to >= 1px.
//   With bilinear filtering a fragment at a glyph quad edge blends the edge
//   texel with the texel just outside the UV rect; a >= 1px zero gutter makes
//   that outside texel transparent padding, so neighbor ink can never bleed
//   in at integer or fractional (scaled/subpixel) sample positions, and
//   clamp-to-edge at the page border samples gutter, never wrapped texels.
// - Texture upload is UNPACK_FLIP_Y_WEBGL=false (pinned by texture-manager),
//   so CPU row 0 (top) is GL v=0. UVs therefore use the edge convention
//   u0 = x / pageW, v0 = y / pageH, u1 = (x + w) / pageW, v1 = (y + h) / pageH
//   (v0 < v1, top-origin) — see uvRect() below. The rect covers the bitmap
//   only, never the padded slot outer rect.

import { coalesceDirtyRects } from './atlas-dirty.mjs';

const CHANNELS_BY_FORMAT = Object.freeze({
  r8: 1,
  rgba: 4,
  rgba8: 4,
});

function describeValue(value) {
  // Error-message formatting must never throw on its own (M861).
  try {
    return String(value);
  } catch (_describeError) {
    return '<unreadable>';
  }
}

function requirePositiveInt(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`glyph-page: ${label} must be a positive integer, got ${describeValue(value)}`);
  }
  return value;
}

function requireNonNegInt(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`glyph-page: ${label} must be a non-negative integer, got ${describeValue(value)}`);
  }
  return value;
}

function toUint8Bytes(data) {
  if (data instanceof Uint8Array) {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  throw new TypeError('glyph-page.blit: data must be a Uint8Array, ArrayBuffer or typed array view');
}

function safeLowerString(value) {
  // String() conversion invokes valueOf/toString/Symbol.toPrimitive on the
  // returned option value; a hostile one throws raw. null routes to the
  // documented unsupported-format error instead (M861 follow-up).
  try {
    return String(value).toLowerCase();
  } catch (_coerceError) {
    return null;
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

export function createGlyphPageAllocator(options = {}) {
  if (!options || typeof options !== 'object') {
    throw new TypeError('createGlyphPageAllocator: options must be an object');
  }
  // Guarded reads (M861): a throwing options getter fails with the
  // documented validation error instead of leaking the raw getter throw.
  const width = requirePositiveInt(readOption(options, 'width'), 'width');
  const height = requirePositiveInt(readOption(options, 'height'), 'height');
  const formatOption = readOption(options, 'format');
  const rawFormat = formatOption === undefined || formatOption === null
    ? 'r8'
    : safeLowerString(formatOption);
  if (!Object.prototype.hasOwnProperty.call(CHANNELS_BY_FORMAT, rawFormat)) {
    throw new RangeError(`createGlyphPageAllocator: unsupported format "${describeValue(formatOption)}" (expected r8 or rgba)`);
  }
  const format = rawFormat === 'r8' ? 'r8' : 'rgba';
  const channels = CHANNELS_BY_FORMAT[rawFormat];

  const paddingOption = readOption(options, 'padding');
  // M1036: the page border and inter-slot gutter are bleeding guards, not
  // optional spacing. padding: 0 / gap: 0 would pack glyphs flush against
  // each other (and the page edge): bilinear sampling at a quad edge then
  // blends in the neighboring glyph's ink (or, with repeat wrap, the texel
  // from the opposite page edge). Clamp both to >= 1px while keeping the
  // explicit-0 value accepted (callers migrated from air-font padding: 0
  // must not suddenly throw); stats() reports the effective (>= 1) values.
  const rawPadding = paddingOption === undefined ? 1 : requireNonNegInt(paddingOption, 'padding');
  const padding = Math.max(1, rawPadding);
  const gapOption = readOption(options, 'gap');
  const rawGap = gapOption === undefined ? padding : requireNonNegInt(gapOption, 'gap');
  const gap = Math.max(1, rawGap);

  const pixels = new Uint8Array(width * height * channels);
  const maxX = width - padding;
  const maxY = height - padding;

  let penX = padding;
  let penY = padding;
  let rowHeight = 0;
  let allocatedCount = 0;
  let allocatedPixels = 0;
  let failedAllocs = 0;
  // M934: bounded failure detail. failedAllocs stays the pinned cumulative
  // counter; the split below distinguishes oversized bitmaps (never fit
  // any page of this size, even empty) from a momentarily full page, and
  // lastFailureReason keeps the most recent cause for frame-path callers
  // that must never throw. Counters are bounded (no per-failure records).
  let oversizedAllocs = 0;
  let fullAllocs = 0;
  let lastFailureReason = null;
  let lastFailureSize = null;
  let blitCount = 0;
  let blitBytes = 0;
  let dirtyRects = [];
  let dirtyFull = false;

  function alloc(size = {}) {
    if (!size || typeof size !== 'object') {
      throw new TypeError('glyph-page.alloc: size must be an object { width, height }');
    }
    const w = requirePositiveInt(size.width, 'width');
    const h = requirePositiveInt(size.height, 'height');

    let nextX = penX;
    let nextY = penY;
    let nextRowHeight = Math.max(rowHeight, h);

    if (nextX + w > maxX && nextX > padding) {
      nextX = padding;
      nextY = penY + rowHeight + gap;
      nextRowHeight = h;
    }

    if (nextX + w > maxX || nextY + h > maxY) {
      // M934: graceful bounded failure — return null (never throw in the
      // frame path for ordinary sizes), record the reason counter, and
      // leave the shelf cursor + pixel buffer exactly as they were so
      // neighboring packed glyph slots are never corrupted or partially
      // overwritten. A rect larger than the usable page area is
      // 'oversized' (can never fit, even on an empty page); anything else
      // is a 'full' page failure. Invalid sizes (non-positive integers)
      // still throw above via requirePositiveInt — that is a caller bug,
      // not an allocation outcome.
      failedAllocs += 1;
      if (padding + w > maxX || padding + h > maxY) {
        oversizedAllocs += 1;
        lastFailureReason = 'oversized';
      } else {
        fullAllocs += 1;
        lastFailureReason = 'full';
      }
      lastFailureSize = { width: w, height: h };
      return null;
    }
    // M934: success clears the sticky last-failure detail (the counters
    // stay cumulative) so stats readers see the freshest outcome.
    lastFailureReason = null;
    lastFailureSize = null;

    penX = nextX + w + gap;
    penY = nextY;
    rowHeight = nextRowHeight;
    allocatedCount += 1;
    allocatedPixels += w * h;
    return { x: nextX, y: nextY };
  }

  function blit(rect = {}) {
    if (!rect || typeof rect !== 'object') {
      throw new TypeError('glyph-page.blit: rect must be an object');
    }
    const x = requireNonNegInt(rect.x, 'x');
    const y = requireNonNegInt(rect.y, 'y');
    const w = requirePositiveInt(rect.width, 'width');
    const h = requirePositiveInt(rect.height, 'height');
    if (x + w > width || y + h > height) {
      throw new RangeError(
        `glyph-page.blit: destination (${x}, ${y}, ${w}, ${h}) out of page bounds ${width}x${height}`,
      );
    }

    const srcWidth = rect.srcWidth === undefined ? w : requirePositiveInt(rect.srcWidth, 'srcWidth');
    if (srcWidth < w) {
      throw new RangeError(`glyph-page.blit: srcWidth ${srcWidth} is smaller than blit width ${w} (row stride too small)`);
    }
    if (rect.srcHeight !== undefined) {
      const srcHeight = requirePositiveInt(rect.srcHeight, 'srcHeight');
      if (srcHeight < h) {
        throw new RangeError(`glyph-page.blit: srcHeight ${srcHeight} is smaller than blit height ${h}`);
      }
    }

    const srcStrideBytes = srcWidth * channels;
    const rowBytes = w * channels;
    const requiredBytes = (h - 1) * srcStrideBytes + rowBytes;
    const src = toUint8Bytes(rect.data);
    if (src.byteLength < requiredBytes) {
      throw new RangeError(
        `glyph-page.blit: data byteLength ${src.byteLength} smaller than required ${requiredBytes} for srcWidth ${srcWidth}`,
      );
    }

    // M1332: re-blitting existing ink with byte-identical compact rows
    // writes no new glyph: leave the blit counters and the dirty set
    // untouched (the uploader's shadow dedupe relies on dirty staying
    // exact). A zero destination (fresh page / gutter) keeps the normal
    // counted path even for zero source bytes, so first-touch blits are
    // still accounted and dirtied exactly as before.
    let identical = true;
    let regionHasInk = false;
    // M85 R3: word-at-a-time rows where both row starts are 4-aligned
    // (rgba rows always are; r8 rows depend on x/stride), bytewise tail
    // for the remainder and bytewise rows otherwise. The outcomes
    // (identical / regionHasInk) are exactly the byte loop's: a word
    // differs iff some byte in it differs, and a word is non-zero iff
    // some byte in it is non-zero. The early break is preserved.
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
      return { x, y, width: w, height: h };
    }

    for (let row = 0; row < h; row += 1) {
      const srcStart = row * srcStrideBytes;
      const dstStart = ((y + row) * width + x) * channels;
      pixels.set(src.subarray(srcStart, srcStart + rowBytes), dstStart);
    }
    blitCount += 1;
    blitBytes += w * h * channels;
    if (!dirtyFull) {
      dirtyRects.push({ x, y, w, h });
      dirtyVersion += 1;
      if (dirtyRects.length > 64) {
        dirtyRects = coalesceDirtyRects(dirtyRects, { width, height });
        dirtyVersion += 1;
        // M85 R3: the coalesced replacement is already the canonical
        // snapshot for these rects — prime the getDirtyRects() cache so an
        // immediately following probe does not re-coalesce byte-identical
        // input (same identity+version keying as the M53 cache).
        cachedDirty = dirtyRects;
        cachedDirtyFor = dirtyRects;
        cachedDirtyVersion = dirtyVersion;
      }
    }
    return { x, y, width: w, height: h };
  }

  // Normalized UV rect for a bitmap at pixel rect (x, y, w, h) — top-origin,
  // FLIP_Y=false edge convention (see header): u0 = x / width, v0 = y / height,
  // u1 = (x + w) / width, v1 = (y + h) / height, with u1 > u0 and v1 > v0
  // always (never swapped). The rect is the bitmap only; callers must pass
  // an alloc() origin + glyph size, not the padded slot outer rect, so the
  // gutter texels stay outside the sampled rect.
  function uvRect(rect = {}) {
    if (!rect || typeof rect !== 'object') {
      throw new TypeError('glyph-page.uvRect: rect must be an object { x, y, width, height }');
    }
    const x = requireNonNegInt(rect.x, 'x');
    const y = requireNonNegInt(rect.y, 'y');
    const w = requirePositiveInt(rect.width, 'width');
    const h = requirePositiveInt(rect.height, 'height');
    if (x + w > width || y + h > height) {
      throw new RangeError(
        `glyph-page.uvRect: rect (${x}, ${y}, ${w}, ${h}) out of page bounds ${width}x${height}`,
      );
    }
    return {
      u0: x / width,
      v0: y / height,
      u1: (x + w) / width,
      v1: (y + h) / height,
      x,
      y,
      width: w,
      height: h,
      pageWidth: width,
      pageHeight: height,
    };
  }

  function getPixels() {
    return pixels;
  }

  // M53 R2: cached coalesced snapshot for the idle probe. The glyph
  // uploader's computePendingFlushWork() calls getDirtyRects() on every
  // frame/draw while rects are pending (it only consumes on flush), and
  // coalesceDirtyRects is O(n^2) in the fold — re-coalescing identical
  // pending rects each frame is pure churn. Cache the coalesced result
  // keyed by the dirtyRects array identity + a mutation counter bumped
  // on every append/replace/clear; callers still receive fresh clones
  // (same isolation as before: mutating a returned rect/array cannot
  // corrupt the cache). dirtyFull short-circuits before the cache.
  let cachedDirty = null;
  let cachedDirtyFor = null;
  let dirtyVersion = 0;
  let cachedDirtyVersion = -1;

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

  function clear() {
    pixels.fill(0);
    penX = padding;
    penY = padding;
    rowHeight = 0;
    allocatedCount = 0;
    allocatedPixels = 0;
    failedAllocs = 0;
    oversizedAllocs = 0;
    fullAllocs = 0;
    lastFailureReason = null;
    lastFailureSize = null;
    blitCount = 0;
    blitBytes = 0;
    dirtyRects = [];
    dirtyFull = true;
    dirtyVersion += 1;
    cachedDirty = null;
    cachedDirtyFor = null;
    cachedDirtyVersion = -1;
  }

  // Occupancy snapshot for callers deciding when to retire a page. Allocated
  // pixels exclude padding/gap and shelf waste, so occupancy under-reports
  // true shelf usage; pen position and failedAllocs show the waste pressure.
  function getStats() {
    const totalPixels = width * height;
    return {
      width,
      height,
      format,
      channels,
      padding,
      gap,
      allocated: allocatedCount,
      allocatedPixels,
      totalPixels,
      occupancy: totalPixels > 0 ? allocatedPixels / totalPixels : 0,
      failedAllocs,
      // M934 additive failure split + sticky detail (see alloc());
      // failedAllocs === oversizedAllocs + fullAllocs always holds.
      oversizedAllocs,
      fullAllocs,
      skippedAllocs: failedAllocs,
      lastFailureReason,
      // M1332: hand out a copy so a caller mutating the snapshot cannot
      // rewrite the allocator's sticky failure record.
      lastFailureSize: lastFailureSize ? { width: lastFailureSize.width, height: lastFailureSize.height } : null,
      blits: blitCount,
      blitBytes,
      penX,
      penY,
      rowHeight,
    };
  }

  const api = { alloc, blit, uvRect, getPixels, clear, reset: clear, getStats, getDirtyRects, consumeDirtyRects };
  Object.defineProperties(api, {
    width: { value: width, enumerable: false },
    height: { value: height, enumerable: false },
    format: { value: format, enumerable: false },
    channels: { value: channels, enumerable: false },
  });
  return api;
}
