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
  const numericKeys = ['diffPixels', 'diffRatio', 'maxChannelDiff', 'inkMass', 'meanAbsDiff', 'totalPixels'];
  for (const key of numericKeys) {
    if (typeof stats[key] !== 'number' || !Number.isFinite(stats[key]) || stats[key] < 0) {
      reasons.push(`stats.${key} must be a finite number >= 0`);
    }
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
