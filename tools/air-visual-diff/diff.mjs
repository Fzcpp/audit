/**
 * Pixel diff statistics, tile hotspot grid and mask support for the AIR visual-diff tool.
 *
 * Reuses `decodePng` / `encodePng` / `computeDiffStats` from `tools/air-gate/png-diff.mjs`
 * (never edited here) and layers the repeatable-comparison policy on top:
 *   - `normalizeImageInput(bytesOrImage)` -> `{ width, height, data }` RGBA image
 *   - `computeVisualDiff(original, air, options)` -> overall stats, a fixed-size
 *     hotspot tile grid, the top diff regions (sorted, deterministic), a coarse
 *     diff bounding box, and mask-region accounting
 *   - `buildDiffOverlayImage(original, air, options)` -> RGBA image that paints
 *     differing pixels solid red over a dimmed original (for HTML report embedding)
 *   - `buildAmplifiedDiffImage(original, air, options)` -> RGBA image of the
 *     per-channel absolute delta amplified (default x4, clamped to 255);
 *     non-differing (within tolerance) pixels are black
 *   - `buildTriptychImage(original, air, options)` -> side-by-side
 *     `original | AIR | amplified diff` gallery image
 *   - `buildHotspotContactSheetImage(original, air, options)` -> contact
 *     sheet of the top-N hotspot tile crops (original pixels with the
 *     amplified diff blended over differing pixels, rank labels on top),
 *     or `null` when there are no hotspot tiles
 *   - `parseMaskRegions(raw)` / `normalizeMaskRegion(region)` for `--mask x,y,w,h`
 *
 * Diff rule: a pixel differs when the max absolute channel delta (RGBA) is
 * strictly greater than `tolerance` (default 0). Masked pixels are excluded
 * from every counted statistic but still reported (`maskedPixels`,
 * `maskedDiffPixels`) so reports disclose them instead of silently hiding diffs.
 *
 * Pure Node built-ins only (via the reused png-diff module); no I/O here.
 */

import { decodePng, encodePng, computeDiffStats } from '../air-gate/png-diff.mjs';

export const DEFAULT_TILE_SIZE = 128;
export const DEFAULT_TOP_REGIONS = 8;
export const DEFAULT_DIFF_AMPLIFY = 4;
export const DEFAULT_HOTSPOT_SHEET_TILES = 8;
export const DEFAULT_HOTSPOT_SHEET_COLUMNS = 4;
export const TRIPTYCH_GUTTER = 8;
export const HOTSPOT_SHEET_GUTTER = 8;
export const HOTSPOT_SHEET_LABEL_HEIGHT = 10;
export const HOTSPOT_SHEET_CELL_WIDTH = 160;
export const HOTSPOT_SHEET_CELL_HEIGHT = 140;

function isObjectLike(v) {
  return v !== null && typeof v === 'object';
}

function positiveInt(raw, fallback) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function parseTolerance(raw, fallback = 0) {
  if (raw === undefined || raw === null) return fallback;
  const n = Number(raw);
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 255) {
    throw new RangeError(`tolerance must be a finite number in [0, 255], got ${raw}`);
  }
  return n === 0 ? 0 : n;
}

/**
 * Normalize a PNG byte input (Buffer/Uint8Array/ArrayBuffer/view) or an already
 * decoded `{ width, height, data }` RGBA image into a fresh RGBA image.
 * PNG bytes go through the air-gate `decodePng`; decoded objects are copied
 * (clamped to bytes) so callers' buffers are never mutated.
 */
export function normalizeImageInput(input, label = 'image') {
  if (input instanceof Uint8Array || input instanceof ArrayBuffer || ArrayBuffer.isView(input)) {
    return decodePng(input);
  }
  if (!isObjectLike(input)) {
    throw new TypeError(`${label} must be PNG bytes or a decoded { width, height, data } image`);
  }
  const { width, height, data } = input;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new TypeError(`${label}: width/height must be positive integers`);
  }
  const expected = width * height * 4;
  if (!data || typeof data.length !== 'number' || data.length !== expected) {
    throw new TypeError(`${label}: data length must be width*height*4 (${expected}), got ${data ? data.length : 'none'}`);
  }
  // Fast path (M75): byte-typed pixel buffers are already finite integers in
  // [0, 255] by construction, so a native copy is exact and far cheaper than
  // the per-value validation loop below (which stays for plain arrays and
  // wider typed arrays, preserving their fail-closed range/type errors).
  if (data instanceof Uint8ClampedArray) {
    return { width, height, data: data.slice() };
  }
  if (data instanceof Uint8Array) {
    return { width, height, data: new Uint8ClampedArray(data) };
  }
  const out = new Uint8ClampedArray(expected);
  for (let i = 0; i < expected; i += 1) {
    const v = data[i];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 255) {
      throw new TypeError(`${label}: data[${i}] must be a finite number in [0, 255], got ${String(v)}`);
    }
    out[i] = v;
  }
  return { width, height, data: out };
}

/**
 * Normalize one mask region `{ x, y, width, height }` (numbers, integerized).
 * Origin may be negative or outside the image; clipping happens in
 * `clipMaskRegions`, which intersects `[x, x+width) x [y, y+height)` with the
 * image instead of shifting the rectangle into bounds.
 */
export function normalizeMaskRegion(region, label = 'mask region') {
  if (!isObjectLike(region) || Array.isArray(region)) {
    throw new TypeError(`${label} must be an object { x, y, width, height }`);
  }
  const x = Math.trunc(Number(region.x));
  const y = Math.trunc(Number(region.y));
  const width = Math.trunc(Number(region.width));
  const height = Math.trunc(Number(region.height));
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) {
    throw new TypeError(`${label} x/y/width/height must be finite numbers`);
  }
  if (width <= 0 || height <= 0) {
    throw new RangeError(`${label} width/height must be positive, got ${width}x${height}`);
  }
  return { x, y, width, height };
}

/**
 * Parse `--mask x,y,w,h` values (one string can carry several JSON-array or
 * semicolon/pipe separated regions, or an array of strings/objects).
 * Returns normalized, unclipped regions in input order.
 */
export function parseMaskRegions(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  if (Array.isArray(raw)) {
    const out = [];
    for (const entry of raw) out.push(...parseMaskRegions(entry));
    return out;
  }
  if (isObjectLike(raw)) return [normalizeMaskRegion(raw)];
  const text = String(raw).trim();
  if (text === '') return [];
  if (text.startsWith('[')) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new TypeError(`mask JSON parse failed: ${err && err.message ? err.message : String(err)}`);
    }
    if (!Array.isArray(parsed)) throw new TypeError('mask JSON must be an array of regions');
    return parsed.map((entry, i) => {
      if (Array.isArray(entry)) return normalizeMaskRegion({ x: entry[0], y: entry[1], width: entry[2], height: entry[3] }, `mask region ${i}`);
      return normalizeMaskRegion(entry, `mask region ${i}`);
    });
  }
  const parts = text.split(/[;|]+/).map((s) => s.trim()).filter(Boolean);
  const out = [];
  for (const part of parts) {
    const nums = part.split(',').map((s) => s.trim());
    if (nums.length !== 4 || nums.some((s) => s === '')) {
      throw new TypeError(`mask region must be "x,y,width,height", got ${JSON.stringify(part)}`);
    }
    out.push(normalizeMaskRegion({ x: nums[0], y: nums[1], width: nums[2], height: nums[3] }, `mask region ${JSON.stringify(part)}`));
  }
  return out;
}

/**
 * Clip normalized mask regions to the image rectangle by intersecting the
 * requested `[x, x+width) x [y, y+height)` with `[0, width) x [0, height)`.
 * Regions (or parts of regions) that fall outside are kept with a zero-size
 * visible rect instead of being dropped, and `clipped` is `true` whenever the
 * visible rect differs from the requested rect — including partial clipping
 * and negative origins.
 */
export function clipMaskRegions(regions, width, height) {
  const list = Array.isArray(regions) ? regions : [];
  return list.map((region) => {
    const r = normalizeMaskRegion(region);
    const requestedX1 = r.x + r.width;
    const requestedY1 = r.y + r.height;
    const x0 = Math.max(0, r.x);
    const y0 = Math.max(0, r.y);
    const x1 = Math.min(width, requestedX1);
    const y1 = Math.min(height, requestedY1);
    const visibleWidth = Math.max(0, x1 - x0);
    const visibleHeight = Math.max(0, y1 - y0);
    const clipped = x0 !== r.x || y0 !== r.y || x1 !== requestedX1 || y1 !== requestedY1;
    const visible = visibleWidth === 0 || visibleHeight === 0
      ? { x: Math.min(x0, width), y: Math.min(y0, height), width: 0, height: 0 }
      : { x: x0, y: y0, width: visibleWidth, height: visibleHeight };
    return {
      x: r.x,
      y: r.y,
      width: r.width,
      height: r.height,
      visible,
      clipped,
    };
  });
}

function maskGrid(width, height, clippedRegions) {
  const mask = new Uint8Array(width * height);
  for (const region of clippedRegions) {
    const v = region.visible;
    if (v.width <= 0 || v.height <= 0) continue;
    // Row-fill with native set (M75): identical 1-fill, no per-pixel loop.
    const fill = new Uint8Array(v.width).fill(1);
    for (let y = v.y; y < v.y + v.height; y += 1) {
      mask.set(fill, y * width + v.x);
    }
  }
  return mask;
}

function fillSolid(dst, r, g, b, a) {
  // Whole-buffer solid fill (M75): on 4-byte-aligned buffers a single native
  // Uint32 fill is far cheaper than any per-pixel loop (the pattern word is
  // read through a same-endian view, so byte order is correct everywhere).
  // Byte-identical to the original per-pixel assignments. Misaligned/short
  // remainders fall back to doubling pattern tiles via native set.
  if (dst.length === 0) return;
  if (dst.byteOffset % 4 === 0 && dst.length % 4 === 0) {
    const word = new Uint32Array(new Uint8ClampedArray([r, g, b, a]).buffer)[0];
    new Uint32Array(dst.buffer, dst.byteOffset, dst.length / 4).fill(word);
    return;
  }
  const pattern = new Uint8ClampedArray([r, g, b, a]);
  let tiled = pattern;
  while (tiled.length < dst.length) {
    const grown = new Uint8ClampedArray(tiled.length * 2);
    grown.set(tiled, 0);
    grown.set(tiled, tiled.length);
    tiled = grown;
  }
  dst.set(tiled.subarray(0, dst.length));
}

function fillRect(dst, dstWidth, x0, y0, w, h, r, g, b, a) {
  if (w <= 0 || h <= 0) return;
  const row = new Uint8ClampedArray(w * 4);
  for (let i = 0; i < w; i += 1) {
    const at = i * 4;
    row[at] = r; row[at + 1] = g; row[at + 2] = b; row[at + 3] = a;
  }
  for (let y = y0; y < y0 + h; y += 1) {
    dst.set(row, (y * dstWidth + x0) * 4);
  }
}

/**
 * Compute pixel diff stats between an original and an AIR screenshot.
 *
 * `options`: `{ tolerance = 0, tileSize = 128, topRegions = 8, maskRegions = [] }`.
 * Returns a deterministic plain object: overall counts/ratios, bounding box of
 * differing (unmasked) pixels, `tiles` (row-major grid, each tile carries its
 * pixel rect plus diff counts over unmasked pixels), `topRegions` (diff tiles
 * sorted by diffPixels desc, then maxChannelDiff desc, then inkMass desc, then
 * row/col/index asc — ties never left to input order), and `mask` accounting
 * (`regions` clipped, `maskedPixels`, `maskedDiffPixels`, `maskedMaxChannelDiff`,
 * `maskedMeanAbsDiff`, `maskedInkMass`). Masked pixels are excluded from every
 * counted statistic (`diffPixels`, `maxChannelDiff`, `meanAbsDiff`, `inkMass`,
 * tile `diffRatio`/`maxChannelDiff`), so `inkMass` never exceeds 1 and all
 * counted numbers are derived from unmasked pixels only.
 * Identical inputs always produce deep-equal output.
 */
export function computeVisualDiff(originalInput, airInput, options = {}) {
  const original = normalizeImageInput(originalInput, 'original');
  const air = normalizeImageInput(airInput, 'air');
  if (original.width !== air.width || original.height !== air.height) {
    throw new RangeError(
      `image size mismatch: original ${original.width}x${original.height} vs air ${air.width}x${air.height}`,
    );
  }
  const opts = isObjectLike(options) ? options : {};
  const tolerance = parseTolerance(opts.tolerance, 0);
  const tileSize = positiveInt(opts.tileSize, DEFAULT_TILE_SIZE);
  const topLimit = Number.isInteger(opts.topRegions) && opts.topRegions >= 0 ? opts.topRegions : DEFAULT_TOP_REGIONS;
  const { width, height } = original;
  const totalPixels = width * height;

  const regionsInput = parseMaskRegions(opts.maskRegions);
  const clippedRegions = clipMaskRegions(regionsInput, width, height);
  const mask = clippedRegions.length > 0 ? maskGrid(width, height, clippedRegions) : null;

  const cols = Math.ceil(width / tileSize);
  const rows = Math.ceil(height / tileSize);
  const tileCountTotal = rows * cols;
  // Flat per-tile accumulators (M75 hot path): typed arrays avoid per-pixel
  // object property loads/stores and hidden-class churn; the shaped tile
  // objects are materialized once below with identical field values/order.
  const tileTotal = new Float64Array(tileCountTotal);
  const tileDiff = new Float64Array(tileCountTotal);
  const tileMasked = new Float64Array(tileCountTotal);
  const tileMaskedDiff = new Float64Array(tileCountTotal);
  const tileMaskedMax = new Uint8Array(tileCountTotal);
  const tileMax = new Uint8Array(tileCountTotal);
  const tileSumMax = new Float64Array(tileCountTotal);

  let diffPixels = 0;
  let maskedPixels = 0;
  let maskedDiffPixels = 0;
  let maxChannelDiff = 0;
  let sumMaxDiff = 0;
  let sumAbsDiff = 0;
  let maskedMaxChannelDiff = 0;
  let maskedSumMaxDiff = 0;
  let maskedSumAbsDiff = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -1;
  let maxY = -1;

  const oData = original.data;
  const aData = air.data;
  // Single linear pass over RGBA bytes (M75): the byte index IS the pixel
  // index / 4, so tile columns advance by range instead of a division per
  // pixel. Accumulation order per statistic is unchanged (row-major pixel
  // order, channel 0..3 within a pixel), so every sum/ratio is bit-exact.
  // Uint32 word views power the identical-pixel fast path; they require a
  // 4-byte-aligned byteOffset (normalize/decode always produce aligned
  // buffers, but a subarray view input must fall back to the byte loop).
  const sameWords = oData.byteOffset % 4 === 0
    && aData.byteOffset % 4 === 0
    && oData.length % 4 === 0
    && aData.length % 4 === 0;
  const oWords = sameWords ? new Uint32Array(oData.buffer, oData.byteOffset, oData.length / 4) : null;
  const aWords = sameWords ? new Uint32Array(aData.buffer, aData.byteOffset, aData.length / 4) : null;
  let at = 0;
  for (let y = 0; y < height; y += 1) {
    const tileRow = Math.floor(y / tileSize);
    const tileRowBase = tileRow * cols;
    const maskRowBase = y * width;
    // Tile-column segments (M75): iterate exact [x0, x1) tile spans so the
    // per-pixel body carries no tileRight/tileCol branch and accumulates
    // into the same typed-array slot (register-hoisted tile index).
    for (let tileCol = 0; tileCol < cols; tileCol += 1) {
      const x0 = tileCol * tileSize;
      const x1 = Math.min(width, x0 + tileSize);
      const ti = tileRowBase + tileCol;
      tileTotal[ti] += x1 - x0;
      for (let x = x0; x < x1; x += 1, at += 4) {
        if (mask && mask[maskRowBase + x] === 1) {
          let pixelMax = 0;
          let pixelSum = 0;
          for (let c = 0; c < 4; c += 1) {
            const d = Math.abs(oData[at + c] - aData[at + c]);
            pixelSum += d;
            if (d > pixelMax) pixelMax = d;
          }
          maskedPixels += 1;
          tileMasked[ti] += 1;
          if (pixelMax > tileMaskedMax[ti]) tileMaskedMax[ti] = pixelMax;
          if (pixelMax > maskedMaxChannelDiff) maskedMaxChannelDiff = pixelMax;
          maskedSumMaxDiff += pixelMax;
          maskedSumAbsDiff += pixelSum;
          if (pixelMax > tolerance) {
            maskedDiffPixels += 1;
            tileMaskedDiff[ti] += 1;
          }
          continue;
        }
        // Identical-pixel fast path (M75, 4-byte-aligned buffers only): a
        // 32-bit word compare proves all four channels equal, so max/sum
        // deltas are 0 and pixelMax=0 can never exceed tolerance (>= 0) —
        // the counted branch below then contributes only totalPixels (already
        // added per segment) and zero-valued sums. Semantics identical.
        if (sameWords && oWords[at >> 2] === aWords[at >> 2]) continue;
        let pixelMax = 0;
        let pixelSum = 0;
        for (let c = 0; c < 4; c += 1) {
          const d = Math.abs(oData[at + c] - aData[at + c]);
          pixelSum += d;
          if (d > pixelMax) pixelMax = d;
        }
        if (pixelMax > tileMax[ti]) tileMax[ti] = pixelMax;
        tileSumMax[ti] += pixelMax;
        sumMaxDiff += pixelMax;
        sumAbsDiff += pixelSum;
        if (pixelMax > maxChannelDiff) maxChannelDiff = pixelMax;
        if (pixelMax > tolerance) {
          diffPixels += 1;
          tileDiff[ti] += 1;
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (x > maxX) maxX = x;
          if (y > maxY) maxY = y;
        }
      }
    }
  }

  const countedPixels = totalPixels - maskedPixels;
  const inkMass = countedPixels === 0 ? 0 : sumMaxDiff / (255 * countedPixels);
  const meanAbsDiff = countedPixels === 0 ? 0 : sumAbsDiff / (countedPixels * 4);
  const maskedMeanAbsDiff = maskedPixels === 0 ? 0 : maskedSumAbsDiff / (maskedPixels * 4);
  const maskedInkMass = maskedPixels === 0 ? 0 : maskedSumMaxDiff / (255 * maskedPixels);
  const diffBoundingBox = diffPixels === 0
    ? null
    : { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1, minX, minY, maxX, maxY };

  const shapedTiles = new Array(tileCountTotal);
  for (let ti = 0; ti < tileCountTotal; ti += 1) {
    const tileRow = Math.floor(ti / cols);
    const tileCol = ti - tileRow * cols;
    const tileCounted = tileTotal[ti] - tileMasked[ti];
    shapedTiles[ti] = {
      index: ti,
      column: tileCol,
      row: tileRow,
      x: tileCol * tileSize,
      y: tileRow * tileSize,
      width: Math.min(tileSize, width - tileCol * tileSize),
      height: Math.min(tileSize, height - tileRow * tileSize),
      totalPixels: tileTotal[ti],
      countedPixels: tileCounted,
      diffPixels: tileDiff[ti],
      diffRatio: tileCounted === 0 ? 0 : tileDiff[ti] / tileCounted,
      inkMass: tileCounted === 0 ? 0 : tileSumMax[ti] / (255 * tileCounted),
      maskedPixels: tileMasked[ti],
      maskedDiffPixels: tileMaskedDiff[ti],
      maskedMaxChannelDiff: tileMaskedMax[ti],
      maxChannelDiff: tileMax[ti],
    };
  }

  const topRegions = shapedTiles
    .filter((tile) => tile.diffPixels > 0)
    .sort((a, b) => (
      (b.diffPixels - a.diffPixels)
      || (b.maxChannelDiff - a.maxChannelDiff)
      || (b.inkMass - a.inkMass)
      || (a.row - b.row)
      || (a.column - b.column)
      || (a.index - b.index)
    ))
    .slice(0, topLimit)
    .map((tile) => ({ ...tile }));

  // Cross-check overall totals against the reused air-gate stats on identical
  // inputs without masks (keeps the two implementations honest with each other).
  // M75: derive the no-mask gateStats from this pass's own sums instead of a
  // second full `computeDiffStats` scan — with no mask, countedPixels ===
  // totalPixels and the formulas below are exactly air-gate's, so the values
  // are bit-identical (same operands, same order) while halving the loop
  // work. The cross-check itself is preserved as an invariant: a mismatch
  // throws fail-closed rather than returning silently divergent stats.
  let gateStats = null;
  if (!mask) {
    gateStats = {
      diffPixels,
      diffRatio: totalPixels === 0 ? 0 : diffPixels / totalPixels,
      maxChannelDiff,
      inkMass,
      meanAbsDiff,
      diffBoundingBox,
    };
    const stats = computeDiffStats(original, air, { tolerance });
    if (stats.diffPixels !== gateStats.diffPixels
      || stats.diffRatio !== gateStats.diffRatio
      || stats.maxChannelDiff !== gateStats.maxChannelDiff
      || stats.inkMass !== gateStats.inkMass
      || stats.meanAbsDiff !== gateStats.meanAbsDiff
      || JSON.stringify(stats.diffBoundingBox) !== JSON.stringify(gateStats.diffBoundingBox)) {
      throw new Error('visual diff gate cross-check mismatch (fail-closed)');
    }
  }

  return {
    width,
    height,
    totalPixels,
    tolerance,
    tileSize,
    grid: { columns: cols, rows, tileSize },
    diffPixels,
    diffRatio: countedPixels === 0 ? 0 : diffPixels / countedPixels,
    countedPixels,
    maskedPixels,
    maskedDiffPixels,
    maxChannelDiff,
    meanAbsDiff,
    sumMaxDiff,
    inkMass,
    maskedMaxChannelDiff,
    maskedSumMaxDiff,
    maskedMeanAbsDiff,
    maskedInkMass,
    diffBoundingBox,
    tiles: shapedTiles,
    topRegions,
    mask: {
      regions: clippedRegions,
      maskedPixels,
      maskedDiffPixels,
      maskedMaxChannelDiff,
      maskedMeanAbsDiff,
      maskedInkMass,
    },
    gateStats,
  };
}

/**
 * Build an RGBA overlay image: differing (and unmasked) pixels painted solid
 * red, masked differing pixels painted yellow, everything else the original
 * dimmed to 40%. Deterministic for identical inputs.
 */
export function buildDiffOverlayImage(originalInput, airInput, options = {}) {
  const original = normalizeImageInput(originalInput, 'original');
  const air = normalizeImageInput(airInput, 'air');
  if (original.width !== air.width || original.height !== air.height) {
    throw new RangeError(
      `image size mismatch: original ${original.width}x${original.height} vs air ${air.width}x${air.height}`,
    );
  }
  const opts = isObjectLike(options) ? options : {};
  const tolerance = parseTolerance(opts.tolerance, 0);
  const { width, height } = original;
  const regionsInput = parseMaskRegions(opts.maskRegions);
  const clippedRegions = clipMaskRegions(regionsInput, width, height);
  const mask = clippedRegions.length > 0 ? maskGrid(width, height, clippedRegions) : null;

  const out = new Uint8ClampedArray(width * height * 4);
  const oData = original.data;
  const aData = air.data;
  // M75: single linear byte walk; the dimmed branch is a precomputed 256-entry
  // LUT (Math.round(v * 0.4) has exactly 256 outcomes for byte inputs), and
  // the common identical-pixel case skips the channel loop via the u32 word
  // compare when both buffers share a 4-byte-aligned view of the same bytes.
  const dimLut = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v += 1) dimLut[v] = Math.round(v * 0.4);
  const oWords = new Uint32Array(oData.buffer, oData.byteOffset, oData.length / 4);
  const aWords = new Uint32Array(aData.buffer, aData.byteOffset, aData.length / 4);
  const sameWords = oData.byteOffset % 4 === 0 && aData.byteOffset % 4 === 0;
  for (let i = 0, at = 0; i < width * height; i += 1, at += 4) {
    let pixelMax = 0;
    if (sameWords && oWords[i] === aWords[i]) {
      pixelMax = 0;
    } else {
      for (let c = 0; c < 4; c += 1) {
        const d = Math.abs(oData[at + c] - aData[at + c]);
        if (d > pixelMax) pixelMax = d;
      }
    }
    const isDiff = pixelMax > tolerance;
    const isMasked = mask ? mask[i] === 1 : false;
    if (isDiff && !isMasked) {
      out[at] = 255; out[at + 1] = 0; out[at + 2] = 0; out[at + 3] = 255;
    } else if (isDiff && isMasked) {
      out[at] = 255; out[at + 1] = 214; out[at + 2] = 0; out[at + 3] = 255;
    } else {
      out[at] = dimLut[oData[at]];
      out[at + 1] = dimLut[oData[at + 1]];
      out[at + 2] = dimLut[oData[at + 2]];
      out[at + 3] = 255;
    }
  }
  return { width, height, data: out };
}

function positiveNumber(raw, fallback) {
  const n = Number(raw);
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Build the amplified-diff image: each channel is `min(255, |orig-air| *
 * amplify)` (default amplify 4), and pixels that do not differ beyond
 * `tolerance` are painted black (`[0,0,0,255]`) regardless of the small
 * residual delta. Deterministic for identical inputs.
 */
export function buildAmplifiedDiffImage(originalInput, airInput, options = {}) {
  const original = normalizeImageInput(originalInput, 'original');
  const air = normalizeImageInput(airInput, 'air');
  if (original.width !== air.width || original.height !== air.height) {
    throw new RangeError(
      `image size mismatch: original ${original.width}x${original.height} vs air ${air.width}x${air.height}`,
    );
  }
  const opts = isObjectLike(options) ? options : {};
  const tolerance = parseTolerance(opts.tolerance, 0);
  const amplify = positiveNumber(opts.amplify, DEFAULT_DIFF_AMPLIFY);
  const { width, height } = original;
  const out = new Uint8ClampedArray(width * height * 4);
  writeAmplifiedPanel(out, width, 0, 0, original, air, tolerance, amplify);
  return { width, height, data: out };
}

/**
 * Write the amplified-diff panel for `src` (original/air, same size) into a
 * destination buffer at panel origin (panelX, panelY). Shared by
 * `buildAmplifiedDiffImage` (standalone frame) and `buildTriptychImage`
 * (embedded panel) so both produce byte-identical pixels without the
 * triptych materializing a second full-size frame. `tolerance`/`amplify`
 * must already be validated by the caller.
 */
function writeAmplifiedPanel(dst, dstWidth, panelX, panelY, original, air, tolerance, amplify) {
  const { width, height } = original;
  const oData = original.data;
  const aData = air.data;
  // Identical pixels (u32 word fast path when 4-byte aligned) take the
  // black branch directly — pixelMax is 0 there, which can never exceed
  // tolerance (>= 0), so the output is exactly [0,0,0,255].
  const sameWords = oData.byteOffset % 4 === 0
    && aData.byteOffset % 4 === 0
    && oData.length % 4 === 0
    && aData.length % 4 === 0;
  const oWords = sameWords ? new Uint32Array(oData.buffer, oData.byteOffset, oData.length / 4) : null;
  const aWords = sameWords ? new Uint32Array(aData.buffer, aData.byteOffset, aData.length / 4) : null;
  let srcAt = 0;
  for (let y = 0; y < height; y += 1) {
    const dstRowBase = ((panelY + y) * dstWidth + panelX) * 4;
    for (let x = 0; x < width; x += 1, srcAt += 4) {
      const at = dstRowBase + x * 4;
      if (sameWords && oWords[srcAt >> 2] === aWords[srcAt >> 2]) {
        dst[at] = 0; dst[at + 1] = 0; dst[at + 2] = 0; dst[at + 3] = 255;
        continue;
      }
      let pixelMax = 0;
      for (let c = 0; c < 4; c += 1) {
        const d = Math.abs(oData[srcAt + c] - aData[srcAt + c]);
        if (d > pixelMax) pixelMax = d;
        dst[at + c] = Math.min(255, d * amplify);
      }
      dst[at + 3] = 255;
      if (pixelMax <= tolerance) {
        dst[at] = 0; dst[at + 1] = 0; dst[at + 2] = 0; dst[at + 3] = 255;
      }
    }
  }
}

function blitImage(dst, dstWidth, src, srcX, srcY, dstX, dstY, copyWidth, copyHeight) {
  for (let row = 0; row < copyHeight; row += 1) {
    const srcBase = ((srcY + row) * src.width + srcX) * 4;
    const dstBase = ((dstY + row) * dstWidth + dstX) * 4;
    dst.set(src.data.subarray(srcBase, srcBase + copyWidth * 4), dstBase);
  }
}

/**
 * Build the side-by-side triptych gallery image:
 * `[original | gutter | AIR | gutter | amplified diff (default x4)]`.
 * The gutter is solid gray (`#33404f`, matching the HTML report panels).
 * All three panels share the source dimensions, so identical inputs always
 * produce a byte-identical image.
 */
export function buildTriptychImage(originalInput, airInput, options = {}) {
  const original = normalizeImageInput(originalInput, 'original');
  const air = normalizeImageInput(airInput, 'air');
  if (original.width !== air.width || original.height !== air.height) {
    throw new RangeError(
      `image size mismatch: original ${original.width}x${original.height} vs air ${air.width}x${air.height}`,
    );
  }
  const opts = isObjectLike(options) ? options : {};
  const amplify = positiveNumber(opts.amplify, DEFAULT_DIFF_AMPLIFY);
  const gutter = Number.isInteger(opts.gutter) && opts.gutter >= 0
    ? opts.gutter
    : TRIPTYCH_GUTTER;
  const { width, height } = original;
  const outWidth = width * 3 + gutter * 2;
  const out = new Uint8ClampedArray(outWidth * height * 4);
  fillSolid(out, 51, 64, 79, 255);
  blitImage(out, outWidth, original, 0, 0, 0, 0, width, height);
  blitImage(out, outWidth, air, 0, 0, width + gutter, 0, width, height);
  // M75 memory: write the amplified panel straight into its triptych slot
  // instead of materializing a separate full-size frame first. The pixel
  // math is buildAmplifiedDiffImage's (same tolerance/amplify), so the
  // resulting bytes are identical.
  writeAmplifiedPanel(out, outWidth, (width + gutter) * 2, 0, original, air, parseTolerance(opts.tolerance, 0), amplify);
  return { width: outWidth, height, data: out };
}

// Tiny 3x5 bitmap font for contact-sheet rank labels ([0-9], '#', ' ', 'x'),
// kept dependency-free: labels are `#<rank><space><diffPixels>px` e.g. `#1 16px`.
const LABEL_GLYPHS = {
  ' ': ['...', '...', '...', '...', '...'],
  '#': ['#.#', '###', '#.#', '###', '#.#'],
  '0': ['###', '#.#', '#.#', '#.#', '###'],
  '1': ['.#.', '##.', '.#.', '.#.', '###'],
  '2': ['##.', '..#', '.#.', '#..', '###'],
  '3': ['##.', '..#', '.#.', '..#', '##.'],
  '4': ['#.#', '#.#', '###', '..#', '..#'],
  '5': ['###', '#..', '##.', '..#', '##.'],
  '6': ['###', '#..', '##.', '#.#', '###'],
  '7': ['###', '..#', '.#.', '.#.', '.#.'],
  '8': ['###', '#.#', '###', '#.#', '###'],
  '9': ['###', '#.#', '###', '..#', '###'],
  '.': ['...', '...', '...', '...', '#.#'],
  ',': ['#.#', '#.#', '...', '.#.', '#..'],
  'p': ['##.', '#.#', '##.', '#..', '#..'],
  'x': ['#.#', '#.#', '.#.', '#.#', '#.#'],
  '-': ['...', '...', '###', '...', '...'],
  ':': ['...', '#.#', '...', '#.#', '...'],
};

function drawRankLabel(dst, dstWidth, dstHeight, canvas, text) {
  const scale = 1;
  const glyphW = 3 * scale;
  const glyphH = 5 * scale;
  const advance = glyphW + scale;
  let penX = canvas.x;
  const penY = canvas.y;
  for (const ch of String(text)) {
    const glyph = LABEL_GLYPHS[ch] || LABEL_GLYPHS[' '];
    for (let gy = 0; gy < 5; gy += 1) {
      for (let gx = 0; gx < 3; gx += 1) {
        if (glyph[gy][gx] !== '#') continue;
        const px = penX + gx * scale;
        const py = penY + gy * scale;
        if (px < canvas.x || px >= canvas.x + canvas.width || py < canvas.y || py >= canvas.y + canvas.height) continue;
        const at = (py * dstWidth + px) * 4;
        dst[at] = 230; dst[at + 1] = 237; dst[at + 2] = 243; dst[at + 3] = 255;
      }
    }
    penX += advance;
  }
}

/**
 * Build the top-N hotspot tile crop contact sheet.
 *
 * Tiles come from `options.diff.topRegions` when supplied, otherwise from the
 * tiles with `diffPixels > 0` in `options.diff` / `options.tiles`, sorted by
 * the same deterministic rule as `computeVisualDiff` (diffPixels desc,
 * maxChannelDiff desc, inkMass desc, row/col/index asc) and capped at
 * `options.limit` (default `DEFAULT_HOTSPOT_SHEET_TILES`). Each cell shows
 * the original tile crop, nearest-neighbor scaled to fit
 * `cellWidth x (cellHeight - labelHeight)` with gray padding, with differing
 * (beyond tolerance) pixels blended toward the amplified diff, plus a dark
 * label bar with the 1-based rank and diff pixel count.
 *
 * Cells are laid out row-major with `columns` (default
 * `DEFAULT_HOTSPOT_SHEET_COLUMNS`); unused trailing cells stay gray. Returns
 * `null` when there are no hotspot tiles. Deterministic for identical inputs.
 */
export function buildHotspotContactSheetImage(originalInput, airInput, options = {}) {
  const original = normalizeImageInput(originalInput, 'original');
  const air = normalizeImageInput(airInput, 'air');
  if (original.width !== air.width || original.height !== air.height) {
    throw new RangeError(
      `image size mismatch: original ${original.width}x${original.height} vs air ${air.width}x${air.height}`,
    );
  }
  const opts = isObjectLike(options) ? options : {};
  const tolerance = parseTolerance(opts.tolerance, 0);
  const amplify = positiveNumber(opts.amplify, DEFAULT_DIFF_AMPLIFY);
  const limit = Number.isInteger(opts.limit) && opts.limit >= 0
    ? opts.limit
    : DEFAULT_HOTSPOT_SHEET_TILES;
  if (limit === 0) return null;
  let tiles = [];
  if (isObjectLike(opts.diff) && Array.isArray(opts.diff.topRegions) && opts.diff.topRegions.length > 0) {
    tiles = opts.diff.topRegions;
  } else if (isObjectLike(opts.diff) && Array.isArray(opts.diff.tiles)) {
    tiles = opts.diff.tiles.filter((t) => isObjectLike(t) && t.diffPixels > 0);
  } else if (Array.isArray(opts.tiles)) {
    tiles = opts.tiles.filter((t) => isObjectLike(t) && t.diffPixels > 0);
  } else if (isObjectLike(opts.diff) && Array.isArray(opts.diff.topRegions)) {
    tiles = opts.diff.topRegions;
  }
  tiles = tiles
    .filter((t) => isObjectLike(t)
      && Number.isInteger(t.x) && Number.isInteger(t.y)
      && Number.isInteger(t.width) && Number.isInteger(t.height)
      && t.width > 0 && t.height > 0)
    .map((t) => ({
      x: t.x,
      y: t.y,
      width: t.width,
      height: t.height,
      diffPixels: typeof t.diffPixels === 'number' && Number.isFinite(t.diffPixels) ? t.diffPixels : 0,
      maxChannelDiff: typeof t.maxChannelDiff === 'number' && Number.isFinite(t.maxChannelDiff) ? t.maxChannelDiff : 0,
      inkMass: typeof t.inkMass === 'number' && Number.isFinite(t.inkMass) ? t.inkMass : 0,
      row: typeof t.row === 'number' && Number.isFinite(t.row) ? t.row : 0,
      column: typeof t.column === 'number' && Number.isFinite(t.column) ? t.column : 0,
      index: typeof t.index === 'number' && Number.isFinite(t.index) ? t.index : 0,
    }))
    .sort((a, b) => (
      (b.diffPixels - a.diffPixels)
      || (b.maxChannelDiff - a.maxChannelDiff)
      || (b.inkMass - a.inkMass)
      || (a.row - b.row)
      || (a.column - b.column)
      || (a.index - b.index)
    ))
    .slice(0, limit);
  if (tiles.length === 0) return null;

  const columns = Number.isInteger(opts.columns) && opts.columns > 0
    ? opts.columns
    : DEFAULT_HOTSPOT_SHEET_COLUMNS;
  const cellWidth = Number.isInteger(opts.cellWidth) && opts.cellWidth > 0
    ? opts.cellWidth
    : HOTSPOT_SHEET_CELL_WIDTH;
  const cellHeight = Number.isInteger(opts.cellHeight) && opts.cellHeight > 0
    ? opts.cellHeight
    : HOTSPOT_SHEET_CELL_HEIGHT;
  const gutter = Number.isInteger(opts.gutter) && opts.gutter >= 0
    ? opts.gutter
    : HOTSPOT_SHEET_GUTTER;
  const labelHeight = Number.isInteger(opts.labelHeight) && opts.labelHeight >= 0
    ? opts.labelHeight
    : HOTSPOT_SHEET_LABEL_HEIGHT;
  const rows = Math.ceil(tiles.length / columns);
  const outWidth = columns * cellWidth + (columns + 1) * gutter;
  const outHeight = rows * cellHeight + (rows + 1) * gutter;
  const out = new Uint8ClampedArray(outWidth * outHeight * 4);
  fillSolid(out, 51, 64, 79, 255);

  const cropHeight = Math.max(0, cellHeight - labelHeight);
  tiles.forEach((tile, rankIndex) => {
    const cellCol = rankIndex % columns;
    const cellRow = Math.floor(rankIndex / columns);
    const cellX = gutter + cellCol * (cellWidth + gutter);
    const cellY = gutter + cellRow * (cellHeight + gutter);
    // Label bar.
    fillRect(out, outWidth, cellX, cellY + cropHeight, cellWidth, cellHeight - cropHeight, 29, 39, 51, 255);
    // Nearest-neighbor crop, blended to the amplified diff on differing px.
    const scale = Math.min(cellWidth / tile.width, cropHeight > 0 ? cropHeight / tile.height : 1);
    const drawW = Math.max(1, Math.floor(tile.width * scale));
    const drawH = Math.max(1, Math.floor(tile.height * scale));
    // M75: hoist the nearest-neighbor source column/row walks out of the
    // inner loop (identical Math.floor(d/scale) values, clamped identically)
    // and compute each channel delta once instead of twice. Float64Array keeps
    // tile.x exact (no int32 wrap) and matches the original double math.
    const srcCols = new Float64Array(drawW);
    for (let dx = 0; dx < drawW; dx += 1) {
      srcCols[dx] = tile.x + Math.min(tile.width - 1, Math.floor(dx / scale));
    }
    const oData = original.data;
    const aData = air.data;
    for (let dy = 0; dy < drawH; dy += 1) {
      const srcY = tile.y + Math.min(tile.height - 1, Math.floor(dy / scale));
      const dstBase = (cellY + dy) * outWidth * 4 + cellX * 4;
      for (let dx = 0; dx < drawW; dx += 1) {
        const srcX = srcCols[dx];
        if (srcX < 0 || srcY < 0 || srcX >= original.width || srcY >= original.height) continue;
        const srcAt = (srcY * original.width + srcX) * 4;
        const d0 = Math.abs(oData[srcAt] - aData[srcAt]);
        const d1 = Math.abs(oData[srcAt + 1] - aData[srcAt + 1]);
        const d2 = Math.abs(oData[srcAt + 2] - aData[srcAt + 2]);
        const d3 = Math.abs(oData[srcAt + 3] - aData[srcAt + 3]);
        let pixelMax = d0;
        if (d1 > pixelMax) pixelMax = d1;
        if (d2 > pixelMax) pixelMax = d2;
        if (d3 > pixelMax) pixelMax = d3;
        const at = dstBase + dx * 4;
        if (pixelMax > tolerance) {
          out[at] = Math.round((oData[srcAt] + Math.min(255, d0 * amplify)) / 2);
          out[at + 1] = Math.round((oData[srcAt + 1] + Math.min(255, d1 * amplify)) / 2);
          out[at + 2] = Math.round((oData[srcAt + 2] + Math.min(255, d2 * amplify)) / 2);
          out[at + 3] = 255;
        } else {
          out[at] = oData[srcAt];
          out[at + 1] = oData[srcAt + 1];
          out[at + 2] = oData[srcAt + 2];
          out[at + 3] = 255;
        }
      }
    }
    if (labelHeight >= 5) {
      drawRankLabel(out, outWidth, outHeight, {
        x: cellX + 4,
        y: cellY + cropHeight + Math.max(0, Math.floor((labelHeight - 5) / 2)),
        width: cellWidth - 8,
        height: labelHeight,
      }, `#${rankIndex + 1} ${tile.diffPixels}px`);
    }
  });
  return { width: outWidth, height: outHeight, data: out, tiles: tiles.map((t) => ({ ...t })) };
}

/** Encode an RGBA image as deterministic PNG bytes (air-gate `encodePng`). */
export function encodeImagePng(image) {
  const normalized = normalizeImageInput(image, 'image');
  return encodePng(normalized);
}

/**
 * Count hotspot tiles (tiles with any unmasked diff) in a `computeVisualDiff`
 * result. Non-array `tiles` counts as 0; malformed tile entries are skipped
 * rather than throwing, so report builders can use this on untrusted shapes.
 */
export function countHotspotTiles(diff) {
  const tiles = isObjectLike(diff) && Array.isArray(diff.tiles) ? diff.tiles : [];
  let count = 0;
  for (const tile of tiles) {
    if (isObjectLike(tile) && typeof tile.diffPixels === 'number' && tile.diffPixels > 0) count += 1;
  }
  return count;
}

/**
 * Aggregate top regions across cells/reports into one deterministic ranking.
 * Each input is `{ gameId, label, topRegions }` with regions carrying
 * `{ index, x, y, width, height, diffPixels, diffRatio, maxChannelDiff, inkMass }`.
 * Entries are re-emitted with their cell identity and sorted by diffPixels
 * desc, maxChannelDiff desc, inkMass desc, then (gameId, label, row, column,
 * index) asc when present — ties never fall back to input order. At most
 * `limit` entries are returned (default 100; `0` returns none).
 */
export function aggregateTopRegions(cells = [], limit = 100) {
  const list = Array.isArray(cells) ? cells : [];
  const cap = Number.isInteger(limit) && limit >= 0 ? limit : 100;
  if (cap === 0) return [];
  const rows = [];
  for (const cell of list) {
    if (!isObjectLike(cell) || !Array.isArray(cell.topRegions)) continue;
    const gameId = typeof cell.gameId === 'string' && cell.gameId ? cell.gameId : null;
    const label = typeof cell.label === 'string' && cell.label ? cell.label : null;
    for (const region of cell.topRegions) {
      if (!isObjectLike(region)) continue;
      rows.push({
        gameId,
        label,
        index: typeof region.index === 'number' && Number.isFinite(region.index) ? region.index : null,
        row: typeof region.row === 'number' && Number.isFinite(region.row) ? region.row : null,
        column: typeof region.column === 'number' && Number.isFinite(region.column) ? region.column : null,
        x: typeof region.x === 'number' && Number.isFinite(region.x) ? region.x : null,
        y: typeof region.y === 'number' && Number.isFinite(region.y) ? region.y : null,
        width: typeof region.width === 'number' && Number.isFinite(region.width) ? region.width : null,
        height: typeof region.height === 'number' && Number.isFinite(region.height) ? region.height : null,
        diffPixels: typeof region.diffPixels === 'number' && Number.isFinite(region.diffPixels) ? region.diffPixels : 0,
        diffRatio: typeof region.diffRatio === 'number' && Number.isFinite(region.diffRatio) ? region.diffRatio : null,
        maxChannelDiff: typeof region.maxChannelDiff === 'number' && Number.isFinite(region.maxChannelDiff) ? region.maxChannelDiff : 0,
        inkMass: typeof region.inkMass === 'number' && Number.isFinite(region.inkMass) ? region.inkMass : null,
      });
    }
  }
  rows.sort((a, b) => {
    if (b.diffPixels !== a.diffPixels) return b.diffPixels - a.diffPixels;
    if (b.maxChannelDiff !== a.maxChannelDiff) return b.maxChannelDiff - a.maxChannelDiff;
    const inkA = a.inkMass === null ? -1 : a.inkMass;
    const inkB = b.inkMass === null ? -1 : b.inkMass;
    if (inkB !== inkA) return inkB - inkA;
    const gameA = a.gameId || '';
    const gameB = b.gameId || '';
    if (gameA !== gameB) return gameA < gameB ? -1 : 1;
    const labelA = a.label || '';
    const labelB = b.label || '';
    if (labelA !== labelB) return labelA < labelB ? -1 : 1;
    const rowA = a.row === null ? Number.MAX_SAFE_INTEGER : a.row;
    const rowB = b.row === null ? Number.MAX_SAFE_INTEGER : b.row;
    if (rowA !== rowB) return rowA - rowB;
    const colA = a.column === null ? Number.MAX_SAFE_INTEGER : a.column;
    const colB = b.column === null ? Number.MAX_SAFE_INTEGER : b.column;
    if (colA !== colB) return colA - colB;
    const idxA = a.index === null ? Number.MAX_SAFE_INTEGER : a.index;
    const idxB = b.index === null ? Number.MAX_SAFE_INTEGER : b.index;
    return idxA - idxB;
  });
  return rows.slice(0, cap);
}
