/**
 * Pure-Node PNG decode/encode + pixel-diff metrics for AIR1 gates.
 * Supports 8-bit grayscale (0), RGB (2) and RGBA (6), non-interlaced only.
 * Uses only node:zlib inflate/deflate; decoding rejects unsupported inputs
 * with PngFormatError instead of guessing.
 */
import { inflateSync, deflateSync } from 'node:zlib';

export class PngFormatError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PngFormatError';
  }
}

const PNG_SIGNATURE = Object.freeze([137, 80, 78, 71, 13, 10, 26, 10]);
const CHANNELS_BY_COLOR_TYPE = Object.freeze({ 0: 1, 2: 3, 6: 4 });

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function asUint8(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  throw new PngFormatError('PNG input must be a Uint8Array, ArrayBuffer, or typed-array view');
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function decodePng(input) {
  const bytes = asUint8(input);
  if (bytes.byteLength < PNG_SIGNATURE.length) {
    throw new PngFormatError(`truncated PNG: ${bytes.byteLength} bytes, need at least the 8-byte signature`);
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) throw new PngFormatError('bad PNG signature');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = PNG_SIGNATURE.length;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = 0;
  let sawIhdr = false;
  let sawIend = false;
  const idatParts = [];
  while (offset < bytes.byteLength) {
    if (offset + 8 > bytes.byteLength) throw new PngFormatError(`truncated chunk header at offset ${offset}`);
    const length = view.getUint32(offset, false);
    const typeStart = offset + 4;
    const type = String.fromCharCode(bytes[typeStart], bytes[typeStart + 1], bytes[typeStart + 2], bytes[typeStart + 3]);
    const dataStart = typeStart + 4;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.byteLength) throw new PngFormatError(`truncated ${type} chunk at offset ${offset}`);
    const storedCrc = view.getUint32(dataEnd, false);
    const crcInput = bytes.subarray(typeStart, dataEnd);
    if (crc32(crcInput) !== storedCrc) throw new PngFormatError(`CRC mismatch in ${type} chunk`);
    const data = bytes.subarray(dataStart, dataEnd);
    if (type === 'IHDR') {
      if (sawIhdr) throw new PngFormatError('duplicate IHDR chunk');
      if (length !== 13) throw new PngFormatError(`IHDR length must be 13, got ${length}`);
      sawIhdr = true;
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      bitDepth = data[8];
      colorType = data[9];
      const compression = data[10];
      const filterMethod = data[11];
      interlace = data[12];
      if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
        throw new PngFormatError(`invalid PNG dimensions ${width}x${height}`);
      }
      if (bitDepth !== 8) throw new PngFormatError(`unsupported bit depth ${bitDepth} (only 8-bit is supported)`);
      if (!(colorType in CHANNELS_BY_COLOR_TYPE)) {
        throw new PngFormatError(`unsupported color type ${colorType} (only 0=grayscale, 2=RGB, 6=RGBA are supported)`);
      }
      if (compression !== 0) throw new PngFormatError(`unsupported compression method ${compression}`);
      if (filterMethod !== 0) throw new PngFormatError(`unsupported filter method ${filterMethod}`);
      if (interlace !== 0) throw new PngFormatError('unsupported interlaced PNG (only non-interlaced is supported)');
    } else if (type === 'IDAT') {
      if (!sawIhdr) throw new PngFormatError('IDAT before IHDR');
      idatParts.push(data);
    } else if (type === 'IEND') {
      sawIend = true;
      offset = dataEnd + 4;
      break;
    }
    offset = dataEnd + 4;
  }
  if (!sawIhdr) throw new PngFormatError('missing IHDR chunk');
  if (!sawIend) throw new PngFormatError('missing IEND chunk');
  if (idatParts.length === 0) throw new PngFormatError('missing IDAT chunk');

  const channels = CHANNELS_BY_COLOR_TYPE[colorType];
  const rowBytes = width * channels;
  const expectedRaw = height * (1 + rowBytes);
  let raw;
  try {
    const totalIdat = idatParts.reduce((sum, part) => sum + part.byteLength, 0);
    const joined = new Uint8Array(totalIdat);
    let pos = 0;
    for (const part of idatParts) {
      joined.set(part, pos);
      pos += part.byteLength;
    }
    raw = new Uint8Array(inflateSync(joined));
  } catch (err) {
    throw new PngFormatError(`IDAT inflate failed: ${err.message}`);
  }
  if (raw.byteLength !== expectedRaw) {
    throw new PngFormatError(`inflated data length ${raw.byteLength} !== expected ${expectedRaw} for ${width}x${height} colorType=${colorType}`);
  }

  const out = new Uint8ClampedArray(width * height * 4);
  const prior = new Uint8Array(rowBytes);
  let rawPos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[rawPos++];
    if (filter > 4) throw new PngFormatError(`unsupported scanline filter ${filter} on row ${y}`);
    const rowStart = rawPos;
    const recon = new Uint8Array(rowBytes);
    for (let i = 0; i < rowBytes; i++) {
      const filt = raw[rowStart + i];
      const left = i >= channels ? recon[i - channels] : 0;
      const up = prior[i];
      const upLeft = i >= channels ? prior[i - channels] : 0;
      let value;
      if (filter === 0) value = filt;
      else if (filter === 1) value = filt + left;
      else if (filter === 2) value = filt + up;
      else if (filter === 3) value = filt + Math.floor((left + up) / 2);
      else value = filt + paeth(left, up, upLeft);
      recon[i] = value & 0xff;
    }
    prior.set(recon);
    rawPos += rowBytes;
    for (let x = 0; x < width; x++) {
      const src = x * channels;
      const dst = (y * width + x) * 4;
      if (colorType === 0) {
        const gray = recon[src];
        out[dst] = gray;
        out[dst + 1] = gray;
        out[dst + 2] = gray;
        out[dst + 3] = 255;
      } else if (colorType === 2) {
        out[dst] = recon[src];
        out[dst + 1] = recon[src + 1];
        out[dst + 2] = recon[src + 2];
        out[dst + 3] = 255;
      } else {
        out[dst] = recon[src];
        out[dst + 1] = recon[src + 1];
        out[dst + 2] = recon[src + 2];
        out[dst + 3] = recon[src + 3];
      }
    }
  }
  return { width, height, data: out, colorType, bitDepth };
}

function validatePixelData(data, width, height, label) {
  const expected = width * height * 4;
  if (!data || typeof data !== 'object' || typeof data.length !== 'number' || data.length !== expected) {
    throw new TypeError(`${label}: data length must be width*height*4 (${expected}), got ${data ? data.length : 'none'}`);
  }
  if (data instanceof Uint8Array || data instanceof Uint8ClampedArray) return data;
  for (let i = 0; i < expected; i++) {
    const v = data[i];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 255) {
      throw new TypeError(`${label}: data[${i}] must be a finite number in [0, 255], got ${String(v)}`);
    }
  }
  return data;
}

function normalizeImage(image, label) {
  if (image instanceof Uint8Array || image instanceof ArrayBuffer || ArrayBuffer.isView(image)) {
    return decodePng(image);
  }
  if (!image || typeof image !== 'object') {
    throw new TypeError(`${label} must be a PNG byte input or a decoded { width, height, data } image`);
  }
  const { width, height, data } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new TypeError(`${label}: width/height must be positive integers`);
  }
  validatePixelData(data, width, height, label);
  return image;
}

function assertSameSize(a, b) {
  if (a.width !== b.width || a.height !== b.height) {
    throw new RangeError(`image size mismatch: ${a.width}x${a.height} vs ${b.width}x${b.height}`);
  }
}

function parseTolerance(options) {
  const tolerance = options && options.tolerance !== undefined ? options.tolerance : 0;
  if (typeof tolerance !== 'number' || !Number.isFinite(tolerance) || tolerance < 0 || tolerance > 255) {
    throw new RangeError(`tolerance must be a finite number in [0, 255], got ${tolerance}`);
  }
  return tolerance;
}

function parseRegionGrid(options) {
  if (!options || options.regions === undefined || options.regions === null) return null;
  const { columns, rows } = options.regions;
  if (!Number.isInteger(columns) || columns <= 0 || !Number.isInteger(rows) || rows <= 0) {
    throw new RangeError('regions option must be { columns, rows } positive integers');
  }
  return { columns, rows };
}

export function computeDiffStats(actualInput, expectedInput, options = {}) {
  const actual = normalizeImage(actualInput, 'actual');
  const expected = normalizeImage(expectedInput, 'expected');
  assertSameSize(actual, expected);
  const tolerance = parseTolerance(options);
  const grid = parseRegionGrid(options);
  const { width, height } = actual;
  const totalPixels = width * height;
  let diffCount = 0;
  let maxDiff = 0;
  let sumMaxDiff = 0;
  let sumAbsDiff = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -1;
  let maxY = -1;
  const regionStats = grid
    ? Array.from({ length: grid.columns * grid.rows }, (_, i) => ({
        index: i,
        column: i % grid.columns,
        row: Math.floor(i / grid.columns),
        diffPixels: 0,
        totalPixels: 0,
        maxChannelDiff: 0,
        sumMaxDiff: 0,
      }))
    : null;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4;
      let pixelMax = 0;
      for (let c = 0; c < 4; c++) {
        const a = actual.data[at + c];
        const b = expected.data[at + c];
        // Defensive NaN-proofing: normalizeImage already validated finite
        // [0, 255] values, but a corrupted buffer must never collapse to 0 diff.
        if (!Number.isFinite(a) || !Number.isFinite(b)) {
          throw new TypeError(`non-finite pixel value at pixel (${x}, ${y}) channel ${c}: ${String(a)} vs ${String(b)}`);
        }
        const d = Math.abs(a - b);
        if (!Number.isFinite(d)) {
          throw new TypeError(`non-finite pixel diff at pixel (${x}, ${y}) channel ${c}`);
        }
        sumAbsDiff += d;
        if (d > pixelMax) pixelMax = d;
      }
      sumMaxDiff += pixelMax;
      if (pixelMax > maxDiff) maxDiff = pixelMax;
      let region = null;
      if (regionStats) {
        const col = Math.min(grid.columns - 1, Math.floor((x * grid.columns) / width));
        const row = Math.min(grid.rows - 1, Math.floor((y * grid.rows) / height));
        region = regionStats[row * grid.columns + col];
        region.totalPixels += 1;
        region.sumMaxDiff += pixelMax;
        if (pixelMax > region.maxChannelDiff) region.maxChannelDiff = pixelMax;
      }
      if (pixelMax > tolerance) {
        diffCount += 1;
        if (region) region.diffPixels += 1;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }

  const diffBoundingBox = diffCount === 0
    ? null
    : { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1, minX, minY, maxX, maxY };

  let regions = null;
  if (regionStats) {
    regions = regionStats.map((r) => ({
      ...r,
      diffRatio: r.totalPixels === 0 ? 0 : r.diffPixels / r.totalPixels,
      inkMass: r.totalPixels === 0 ? 0 : r.sumMaxDiff / (255 * r.totalPixels),
    }));
  }

  return {
    width,
    height,
    totalPixels,
    tolerance,
    diffPixels: diffCount,
    diffRatio: totalPixels === 0 ? 0 : diffCount / totalPixels,
    maxChannelDiff: maxDiff,
    meanAbsDiff: totalPixels === 0 ? 0 : sumAbsDiff / (totalPixels * 4),
    sumMaxDiff,
    inkMass: totalPixels === 0 ? 0 : sumMaxDiff / (255 * totalPixels),
    diffBoundingBox,
    regions,
  };
}

export function diffPixels(actual, expected, options = {}) {
  return computeDiffStats(actual, expected, options).diffPixels;
}

export function maxChannelDiff(actual, expected, options = {}) {
  return computeDiffStats(actual, expected, options).maxChannelDiff;
}

export function inkMass(actual, expected, options = {}) {
  return computeDiffStats(actual, expected, options).inkMass;
}

export function diffBoundingBox(actual, expected, options = {}) {
  return computeDiffStats(actual, expected, options).diffBoundingBox;
}

export function perRegionStats(actual, expected, options = {}) {
  const opts = options.regions ? options : { ...options, regions: { columns: 2, rows: 2 } };
  return computeDiffStats(actual, expected, opts).regions;
}

export function evaluatePixelGate(stats, thresholds = {}) {
  const reasons = [];
  if (!stats || typeof stats !== 'object' || Array.isArray(stats)) {
    return { pass: false, reasons: ['missing diff stats'] };
  }
  if (!thresholds || typeof thresholds !== 'object' || Array.isArray(thresholds)) {
    return { pass: false, reasons: [`thresholds must be a plain object, got ${thresholds === null ? 'null' : typeof thresholds}`] };
  }
  // Threshold shape is validated up front (M27): unknown keys or limits
  // outside their physical ranges fail closed instead of being silently
  // ignored by check(). `maxDiffPixels` must be an integer >= 0,
  // `maxDiffRatio`/`maxInkMass` in [0, 1], `maxChannelDiff` in [0, 255].
  const PIXEL_THRESHOLD_LIMITS = Object.freeze({
    maxDiffPixels: { integerOnly: true, min: 0, max: Number.POSITIVE_INFINITY },
    maxDiffRatio: { integerOnly: false, min: 0, max: 1 },
    maxChannelDiff: { integerOnly: false, min: 0, max: 255 },
    maxInkMass: { integerOnly: false, min: 0, max: 1 },
  });
  for (const key of Object.keys(thresholds)) {
    // Own-property check only: `key in PIXEL_THRESHOLD_LIMITS` would also
    // match prototype names (`constructor`, `toString`, `__proto__`), so an
    // unknown prototype-named key from a caller JSON config would silently
    // pass instead of failing closed.
    if (!Object.hasOwn(PIXEL_THRESHOLD_LIMITS, key)) {
      reasons.push(`unknown threshold key: ${key}`);
    }
  }
  for (const [key, limitSpec] of Object.entries(PIXEL_THRESHOLD_LIMITS)) {
    const limit = thresholds[key];
    if (limit === undefined) continue;
    if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < limitSpec.min || limit > limitSpec.max
      || (limitSpec.integerOnly && !Number.isInteger(limit))) {
      reasons.push(`threshold ${key} must be ${limitSpec.integerOnly ? 'an integer ' : 'a number '}in [${limitSpec.min}, ${limitSpec.max === Number.POSITIVE_INFINITY ? 'Infinity' : limitSpec.max}], got ${String(limit)}`);
    }
  }
  if (reasons.length > 0) return { pass: false, reasons };
  const numericKeys = ['diffPixels', 'diffRatio', 'maxChannelDiff', 'inkMass', 'meanAbsDiff', 'totalPixels'];
  for (const key of numericKeys) {
    if (typeof stats[key] !== 'number' || !Number.isFinite(stats[key]) || stats[key] < 0) {
      reasons.push(`stats.${key} must be a finite number >= 0`);
    }
  }
  if (reasons.length > 0) return { pass: false, reasons };

  // Optional `stats.tolerance` (present on computeDiffStats output): when
  // supplied it must be a finite number in [0, 255]; when absent the gate
  // assumes tolerance 0 for the cross-field consistency checks below.
  // Sub-tolerance residue (diffPixels === 0 with positive magnitudes
  // bounded by tolerance) is legitimate ONLY when tolerance > 0.
  const statsTolerance = stats.tolerance === undefined || stats.tolerance === null
    ? 0
    : stats.tolerance;
  if (typeof statsTolerance !== 'number' || !Number.isFinite(statsTolerance) || statsTolerance < 0 || statsTolerance > 255) {
    reasons.push(`stats.tolerance must be a finite number in [0, 255], got ${String(stats.tolerance)}`);
  }
  if (reasons.length > 0) return { pass: false, reasons };

  if (!Number.isInteger(stats.totalPixels) || stats.totalPixels <= 0) {
    reasons.push(`stats.totalPixels must be a positive integer, got ${stats.totalPixels}`);
  }
  if (!Number.isInteger(stats.diffPixels)) {
    reasons.push(`stats.diffPixels must be an integer, got ${stats.diffPixels}`);
  }
  if (stats.diffRatio > 1) {
    reasons.push(`stats.diffRatio must be in [0, 1], got ${stats.diffRatio}`);
  }
  if (stats.maxChannelDiff > 255) {
    reasons.push(`stats.maxChannelDiff must be in [0, 255], got ${stats.maxChannelDiff}`);
  }
  if (stats.inkMass > 1) {
    reasons.push(`stats.inkMass must be in [0, 1], got ${stats.inkMass}`);
  }
  if (stats.meanAbsDiff > 255) {
    reasons.push(`stats.meanAbsDiff must be in [0, 255], got ${stats.meanAbsDiff}`);
  }
  if (Number.isInteger(stats.totalPixels) && stats.totalPixels > 0 && Number.isInteger(stats.diffPixels)) {
    if (stats.diffPixels > stats.totalPixels) {
      reasons.push(`stats.diffPixels ${stats.diffPixels} exceeds totalPixels ${stats.totalPixels}`);
    }
    const expectedRatio = stats.diffPixels / stats.totalPixels;
    if (Math.abs(stats.diffRatio - expectedRatio) > 1e-9) {
      reasons.push(`stats.diffRatio ${stats.diffRatio} is inconsistent with diffPixels/totalPixels (${expectedRatio})`);
    }
  }
  // Cross-field consistency (M27): the magnitude stats come from the same
  // pixel loop as diffPixels, so a forged shape (damage magnitudes with
  // no differing pixels, or differing pixels with no magnitude) must fail
  // closed. These checks only add rejections.
  // Sub-tolerance residue is legitimate: with tolerance T > 0 a pixel with
  // max-delta <= T is not counted in diffPixels but still contributes to
  // maxChannelDiff/inkMass/meanAbsDiff. The residue is bounded by T per
  // pixel: maxChannelDiff <= T, inkMass <= T/255 (when diffPixels === 0,
  // every pixel contributes <= T to sumMaxDiff), meanAbsDiff <= T. When
  // T === 0 (the default when `stats.tolerance` is absent) any positive
  // magnitude with diffPixels === 0 is inconsistent.
  // With diffPixels > 0: every counted pixel has max-delta > T (>= 1 when
  // T is an integer count; >= floor(T)+1 in general, bounded below by
  // T + epsilon — use the safe universal floor of 1 scaled: min per-pixel
  // max-delta > T, so sumMaxDiff > diffPixels * T and also >= diffPixels
  // when T >= 0 with integer pixel deltas: a counted pixel's max-delta is
  // an integer > T, hence >= floor(T)+1 >= 1). Hence:
  //   inkMass    in [diffPixels*floor(T+1)... ] — use [diffPixels/(255*N), diffPixels/N]
  //              widened only by the sub-tolerance residue of uncounted
  //              pixels: upper bound becomes diffPixels/N + T/255.
  //   meanAbsDiff upper bound: (255*diffPixels + T*(N-diffPixels))/N.
  // The lower bounds use only counted pixels (>= 1 each), so sub-tolerance
  // residue can only increase the observed magnitudes above them.
  if (Number.isInteger(stats.diffPixels) && Number.isInteger(stats.totalPixels) && stats.totalPixels > 0) {
    const T = statsTolerance;
    const N = stats.totalPixels;
    if (stats.diffPixels === 0) {
      if (T === 0) {
        if (stats.maxChannelDiff > 0) reasons.push(`stats.maxChannelDiff ${stats.maxChannelDiff} is inconsistent with diffPixels 0 at tolerance 0`);
        if (stats.inkMass > 0) reasons.push(`stats.inkMass ${stats.inkMass} is inconsistent with diffPixels 0 at tolerance 0`);
        if (stats.meanAbsDiff > 0) reasons.push(`stats.meanAbsDiff ${stats.meanAbsDiff} is inconsistent with diffPixels 0 at tolerance 0`);
      } else {
        if (stats.maxChannelDiff > T) reasons.push(`stats.maxChannelDiff ${stats.maxChannelDiff} exceeds tolerance ${T} with diffPixels 0 (sub-tolerance residue bound)`);
        if (stats.inkMass > T / 255 + 1e-12) reasons.push(`stats.inkMass ${stats.inkMass} exceeds tolerance/255 ceiling ${T / 255} with diffPixels 0`);
        if (stats.meanAbsDiff > T + 1e-9) reasons.push(`stats.meanAbsDiff ${stats.meanAbsDiff} exceeds tolerance ${T} with diffPixels 0`);
      }
    } else {
      if (stats.maxChannelDiff <= T) reasons.push(`stats.maxChannelDiff ${stats.maxChannelDiff} is inconsistent with diffPixels ${stats.diffPixels} at tolerance ${T} (a counted pixel exceeds tolerance)`);
      if (stats.inkMass <= 0) reasons.push(`stats.inkMass ${stats.inkMass} is inconsistent with diffPixels ${stats.diffPixels}`);
      if (stats.meanAbsDiff <= 0) reasons.push(`stats.meanAbsDiff ${stats.meanAbsDiff} is inconsistent with diffPixels ${stats.diffPixels}`);
      const maxInkForDiff = stats.diffPixels / N + (T > 0 ? ((N - stats.diffPixels) * T) / (255 * N) : 0);
      if (stats.inkMass > maxInkForDiff + 1e-12) reasons.push(`stats.inkMass ${stats.inkMass} exceeds diffPixels/totalPixels ceiling ${maxInkForDiff} (inconsistent)`);
      const minInkForDiff = stats.diffPixels / (255 * N);
      if (stats.inkMass < minInkForDiff - 1e-12) reasons.push(`stats.inkMass ${stats.inkMass} is below diffPixels/(255*totalPixels) floor ${minInkForDiff} (inconsistent)`);
      const maxMeanForDiff = (255 * stats.diffPixels + (N - stats.diffPixels) * (T > 0 ? T : 0)) / N;
      if (stats.meanAbsDiff > maxMeanForDiff + 1e-9) reasons.push(`stats.meanAbsDiff ${stats.meanAbsDiff} exceeds 255*diffPixels/totalPixels ceiling ${maxMeanForDiff} (inconsistent)`);
      const minMeanForDiff = stats.diffPixels / (4 * N);
      if (stats.meanAbsDiff < minMeanForDiff - 1e-12) reasons.push(`stats.meanAbsDiff ${stats.meanAbsDiff} is below diffPixels/(4*totalPixels) floor ${minMeanForDiff} (inconsistent)`);
      if (stats.maxChannelDiff > 0) {
        const minInkFromMax = stats.maxChannelDiff / (255 * N);
        if (stats.inkMass < minInkFromMax - 1e-12) reasons.push(`stats.inkMass ${stats.inkMass} is below maxChannelDiff/(255*totalPixels) floor ${minInkFromMax} (inconsistent)`);
      }
    }
  }
  if (reasons.length > 0) return { pass: false, reasons };

  const check = (key, statKey, label) => {
    const limit = thresholds[key];
    if (limit === undefined) {
      reasons.push(`missing threshold: ${key}`);
      return;
    }
    if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 0) {
      reasons.push(`threshold ${key} must be a finite number >= 0`);
      return;
    }
    if (stats[statKey] > limit) {
      reasons.push(`${label} ${stats[statKey]} exceeds limit ${limit}`);
    }
  };
  check('maxDiffPixels', 'diffPixels', 'diffPixels');
  check('maxDiffRatio', 'diffRatio', 'diffRatio');
  check('maxChannelDiff', 'maxChannelDiff', 'maxChannelDiff');
  check('maxInkMass', 'inkMass', 'inkMass');
  return { pass: reasons.length === 0, reasons };
}

function writeChunk(out, offset, type, data) {
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(offset, data.length, false);
  for (let i = 0; i < 4; i++) out[offset + 4 + i] = type.charCodeAt(i);
  out.set(data, offset + 8);
  const crc = crc32(out.subarray(offset + 4, offset + 8 + data.length));
  view.setUint32(offset + 8 + data.length, crc, false);
  return offset + 12 + data.length;
}

/**
 * Deterministic PNG encoder: filter 0 on every row, no time/metadata chunks.
 * Accepts either encodePng({ width, height, data }) with RGBA data, or
 * encodePng(width, height, data).
 */
export function encodePng(imageOrWidth, maybeHeight, maybeData) {
  let width;
  let height;
  let data;
  if (typeof imageOrWidth === 'number') {
    width = imageOrWidth;
    height = maybeHeight;
    data = maybeData;
  } else if (imageOrWidth && typeof imageOrWidth === 'object') {
    width = imageOrWidth.width;
    height = imageOrWidth.height;
    data = imageOrWidth.data;
  } else {
    throw new TypeError('encodePng expects { width, height, data } or (width, height, data)');
  }
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new TypeError('encodePng: width/height must be positive integers');
  }
  validatePixelData(data, width, height, 'encodePng');
  const raw = new Uint8Array(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 4);
    raw[rowStart] = 0;
    raw.set(data.subarray ? data.subarray(y * width * 4, (y + 1) * width * 4) : data.slice(y * width * 4, (y + 1) * width * 4), rowStart + 1);
  }
  const idat = new Uint8Array(deflateSync(raw, { level: 9 }));
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const total = 8 + (12 + ihdr.length) + (12 + idat.length) + 12;
  const out = new Uint8Array(total);
  out.set(PNG_SIGNATURE, 0);
  let offset = 8;
  offset = writeChunk(out, offset, 'IHDR', ihdr);
  offset = writeChunk(out, offset, 'IDAT', idat);
  offset = writeChunk(out, offset, 'IEND', new Uint8Array(0));
  return out;
}
