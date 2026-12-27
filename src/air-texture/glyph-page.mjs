// Pure buffer glyph atlas page allocator and blitter (row-band shelf packing).
// Pure JS, host-agnostic: manages a CPU Uint8Array mirror with no platform calls.

const CHANNELS_BY_FORMAT = Object.freeze({
  r8: 1,
  rgba: 4,
  rgba8: 4,
});

function requirePositiveInt(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`glyph-page: ${label} must be a positive integer, got ${String(value)}`);
  }
  return value;
}

function requireNonNegInt(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`glyph-page: ${label} must be a non-negative integer, got ${String(value)}`);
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

export function createGlyphPageAllocator(options = {}) {
  if (!options || typeof options !== 'object') {
    throw new TypeError('createGlyphPageAllocator: options must be an object');
  }
  const width = requirePositiveInt(options.width, 'width');
  const height = requirePositiveInt(options.height, 'height');
  const rawFormat = options.format === undefined || options.format === null
    ? 'r8'
    : String(options.format).toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(CHANNELS_BY_FORMAT, rawFormat)) {
    throw new RangeError(`createGlyphPageAllocator: unsupported format "${String(options.format)}" (expected r8 or rgba)`);
  }
  const format = rawFormat === 'r8' ? 'r8' : 'rgba';
  const channels = CHANNELS_BY_FORMAT[rawFormat];

  const padding = options.padding === undefined ? 1 : requireNonNegInt(options.padding, 'padding');
  const gap = options.gap === undefined ? padding : requireNonNegInt(options.gap, 'gap');

  const pixels = new Uint8Array(width * height * channels);
  const maxX = width - padding;
  const maxY = height - padding;

  let penX = padding;
  let penY = padding;
  let rowHeight = 0;
  let allocatedCount = 0;
  let allocatedPixels = 0;
  let failedAllocs = 0;
  let blitCount = 0;
  let blitBytes = 0;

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
      failedAllocs += 1;
      return null;
    }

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

    for (let row = 0; row < h; row += 1) {
      const srcStart = row * srcStrideBytes;
      const dstStart = ((y + row) * width + x) * channels;
      pixels.set(src.subarray(srcStart, srcStart + rowBytes), dstStart);
    }
    blitCount += 1;
    blitBytes += w * h * channels;
    return { x, y, width: w, height: h };
  }

  function getPixels() {
    return pixels;
  }

  function clear() {
    pixels.fill(0);
    penX = padding;
    penY = padding;
    rowHeight = 0;
    allocatedCount = 0;
    allocatedPixels = 0;
    failedAllocs = 0;
    blitCount = 0;
    blitBytes = 0;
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
      blits: blitCount,
      blitBytes,
      penX,
      penY,
      rowHeight,
    };
  }

  const api = { alloc, blit, getPixels, clear, reset: clear, getStats };
  Object.defineProperties(api, {
    width: { value: width, enumerable: false },
    height: { value: height, enumerable: false },
    format: { value: format, enumerable: false },
    channels: { value: channels, enumerable: false },
  });
  return api;
}
