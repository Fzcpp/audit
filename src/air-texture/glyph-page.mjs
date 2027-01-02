// Glyph page allocator facade: row-band shelf packing, compact/strided pixel
// blitting, UV rects and dirty-rect tracking for one CPU page. Pure JS,
// host-agnostic: manages a CPU Uint8Array mirror with no platform calls.
//
// The canonical page surface (shelf allocation, blit, UV rects, dirty-rect
// tracking, format normalization) is owned by atlas-dirty.mjs
// (createGlyphPageSurface) and shared with src/air-font/glyph-atlas.mjs,
// whose atlas pages are backed by the same surface. This module adds the
// strict single-page facade: validated sizes/options, failure classification
// counters and the historical getStats()/alloc()/blit() contract.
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

import {
  GLYPH_PAGE_FORMAT_CHANNELS,
  createGlyphPageSurface,
  glyphPageBytesPerPixel,
  normalizeGlyphPageFormat,
} from './atlas-dirty.mjs';

export {
  GLYPH_PAGE_FORMAT_CHANNELS,
  createGlyphPageSurface,
  glyphPageBytesPerPixel,
  normalizeGlyphPageFormat,
};

// The allocator accepts the historical r8/rgba/rgba8 names only ('alpha' is a
// glyph-atlas alias, kept out of this constructor's validated contract).
const ALLOCATOR_FORMATS = Object.freeze({
  r8: 1,
  rgba: 4,
  rgba8: 4,
});

function describeValue(value) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return String(value);
  return typeof value;
}

function glyphPageTypeError(message, code, cause) {
  const err = new TypeError(message);
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

function glyphPageRangeError(message, code, cause) {
  const err = new RangeError(message);
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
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

function readOption(options, name) {
  try {
    return options[name];
  } catch (cause) {
    throw glyphPageRangeError(`glyph-page: option "${name}" must be readable`, 'GLYPH_PAGE_OPTION_UNREADABLE', cause);
  }
}

export function createGlyphPageAllocator(options = {}) {
  if (!options || typeof options !== 'object') {
    throw glyphPageTypeError('createGlyphPageAllocator: options must be an object', 'GLYPH_PAGE_OPTIONS_INVALID');
  }
  const width = requirePositiveInt(readOption(options, 'width'), 'width');
  const height = requirePositiveInt(readOption(options, 'height'), 'height');
  const formatOption = readOption(options, 'format');
  let rawFormat = 'r8';
  if (formatOption !== undefined && formatOption !== null) {
    try {
      rawFormat = String(formatOption).toLowerCase();
    } catch (cause) {
      throw glyphPageRangeError('createGlyphPageAllocator: unsupported format (value must be coercible to string; expected r8 or rgba)', 'GLYPH_PAGE_FORMAT_INVALID', cause);
    }
  }
  if (typeof rawFormat !== 'string' || !Object.prototype.hasOwnProperty.call(ALLOCATOR_FORMATS, rawFormat)) {
    throw glyphPageRangeError(`createGlyphPageAllocator: unsupported format "${describeValue(formatOption)}" (expected r8 or rgba)`, 'GLYPH_PAGE_FORMAT_UNSUPPORTED');
  }
  const format = rawFormat === 'r8' ? 'r8' : 'rgba';
  const channels = ALLOCATOR_FORMATS[rawFormat];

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

  const surface = createGlyphPageSurface({ width, height, format, padding, gap });
  const pixels = surface.getPixels();
  const maxX = width - padding;
  const maxY = height - padding;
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

  function alloc(size = {}) {
    if (!size || typeof size !== 'object') {
      throw new TypeError('glyph-page.alloc: size must be an object { width, height }');
    }
    const w = requirePositiveInt(size.width, 'width');
    const h = requirePositiveInt(size.height, 'height');

    const spot = surface.alloc(w, h);
    if (spot === null) {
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
    allocatedCount += 1;
    allocatedPixels += w * h;
    return { x: spot.x, y: spot.y };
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

    // M1332/M85 R3: the canonical surface decides identical-ink re-blits
    // (skipped: no counters, no dirty) and copies with word-at-a-time rows.
    const result = surface.blitRect(x, y, w, h, src, srcWidth);
    if (!result.skipped) {
      blitCount += 1;
      blitBytes += result.bytes;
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
    return surface.uvRect(x, y, w, h);
  }

  function getPixels() {
    return pixels;
  }

  function getDirtyRects() {
    return surface.getDirtyRects();
  }

  function consumeDirtyRects() {
    return surface.consumeDirtyRects();
  }

  function clear() {
    surface.reset();
    allocatedCount = 0;
    allocatedPixels = 0;
    failedAllocs = 0;
    oversizedAllocs = 0;
    fullAllocs = 0;
    lastFailureReason = null;
    lastFailureSize = null;
    blitCount = 0;
    blitBytes = 0;
  }

  // Occupancy snapshot for callers deciding when to retire a page. Allocated
  // pixels exclude padding/gap and shelf waste, so occupancy under-reports
  // true shelf usage; pen position and failedAllocs show the waste pressure.
  function getStats() {
    const totalPixels = width * height;
    const shelf = surface.shelf;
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
      penX: shelf.cursorX,
      penY: shelf.cursorY,
      rowHeight: shelf.shelfHeight,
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
