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
    for (let y = v.y; y < v.y + v.height; y += 1) {
      const rowBase = y * width;
      for (let x = v.x; x < v.x + v.width; x += 1) mask[rowBase + x] = 1;
    }
  }
  return mask;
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
  const tiles = [];
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      const x = col * tileSize;
      const y = row * tileSize;
      tiles.push({
        index: row * cols + col,
        column: col,
        row,
        x,
        y,
        width: Math.min(tileSize, width - x),
        height: Math.min(tileSize, height - y),
        totalPixels: 0,
        diffPixels: 0,
        maskedPixels: 0,
        maskedDiffPixels: 0,
        maskedMaxChannelDiff: 0,
        maxChannelDiff: 0,
        sumMaxDiff: 0,
      });
    }
  }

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
  for (let y = 0; y < height; y += 1) {
    const tileRowBase = Math.floor(y / tileSize) * cols;
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 4;
      let pixelMax = 0;
      let pixelSum = 0;
      for (let c = 0; c < 4; c += 1) {
        const d = Math.abs(oData[at + c] - aData[at + c]);
        pixelSum += d;
        if (d > pixelMax) pixelMax = d;
      }
      const isDiff = pixelMax > tolerance;
      const tile = tiles[tileRowBase + Math.floor(x / tileSize)];
      const isMasked = mask ? mask[y * width + x] === 1 : false;
      tile.totalPixels += 1;
      if (isMasked) {
        maskedPixels += 1;
        tile.maskedPixels += 1;
        if (pixelMax > tile.maskedMaxChannelDiff) tile.maskedMaxChannelDiff = pixelMax;
        if (pixelMax > maskedMaxChannelDiff) maskedMaxChannelDiff = pixelMax;
        maskedSumMaxDiff += pixelMax;
        maskedSumAbsDiff += pixelSum;
        if (isDiff) {
          maskedDiffPixels += 1;
          tile.maskedDiffPixels += 1;
        }
        continue;
      }
      if (pixelMax > tile.maxChannelDiff) tile.maxChannelDiff = pixelMax;
      tile.sumMaxDiff += pixelMax;
      sumMaxDiff += pixelMax;
      sumAbsDiff += pixelSum;
      if (pixelMax > maxChannelDiff) maxChannelDiff = pixelMax;
      if (isDiff) {
        diffPixels += 1;
        tile.diffPixels += 1;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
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

  const shapedTiles = tiles.map((tile) => {
    const tileCounted = tile.totalPixels - tile.maskedPixels;
    return {
      index: tile.index,
      column: tile.column,
      row: tile.row,
      x: tile.x,
      y: tile.y,
      width: tile.width,
      height: tile.height,
      totalPixels: tile.totalPixels,
      countedPixels: tileCounted,
      diffPixels: tile.diffPixels,
      diffRatio: tileCounted === 0 ? 0 : tile.diffPixels / tileCounted,
      inkMass: tileCounted === 0 ? 0 : tile.sumMaxDiff / (255 * tileCounted),
      maskedPixels: tile.maskedPixels,
      maskedDiffPixels: tile.maskedDiffPixels,
      maskedMaxChannelDiff: tile.maskedMaxChannelDiff,
      maxChannelDiff: tile.maxChannelDiff,
    };
  });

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
  let gateStats = null;
  if (!mask) {
    const stats = computeDiffStats(original, air, { tolerance });
    gateStats = {
      diffPixels: stats.diffPixels,
      diffRatio: stats.diffRatio,
      maxChannelDiff: stats.maxChannelDiff,
      inkMass: stats.inkMass,
      meanAbsDiff: stats.meanAbsDiff,
      diffBoundingBox: stats.diffBoundingBox,
    };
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
  for (let i = 0; i < width * height; i += 1) {
    const at = i * 4;
    let pixelMax = 0;
    for (let c = 0; c < 4; c += 1) {
      const d = Math.abs(original.data[at + c] - air.data[at + c]);
      if (d > pixelMax) pixelMax = d;
    }
    const isDiff = pixelMax > tolerance;
    const isMasked = mask ? mask[i] === 1 : false;
    if (isDiff && !isMasked) {
      out[at] = 255; out[at + 1] = 0; out[at + 2] = 0; out[at + 3] = 255;
    } else if (isDiff && isMasked) {
      out[at] = 255; out[at + 1] = 214; out[at + 2] = 0; out[at + 3] = 255;
    } else {
      out[at] = Math.round(original.data[at] * 0.4);
      out[at + 1] = Math.round(original.data[at + 1] * 0.4);
      out[at + 2] = Math.round(original.data[at + 2] * 0.4);
      out[at + 3] = 255;
    }
  }
  return { width, height, data: out };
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
