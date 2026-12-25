import zlib from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function channelsForColorType(colorType) {
  if (colorType === 0) return 1;
  if (colorType === 2) return 3;
  if (colorType === 4) return 2;
  if (colorType === 6) return 4;
  throw new Error(`Unsupported PNG color type ${colorType}`);
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function decodePng(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Invalid PNG signature');
  }
  let offset = 8;
  let ihdr = null;
  let sawIend = false;
  const idatParts = [];
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) throw new Error('Truncated PNG chunk');
    const storedCrc = buf.readUInt32BE(dataEnd);
    if (crc32(buf.subarray(offset + 4, dataEnd)) !== storedCrc) {
      throw new Error(`PNG CRC mismatch in chunk ${type}`);
    }
    if (type === 'IHDR') {
      ihdr = {
        width: buf.readUInt32BE(dataStart),
        height: buf.readUInt32BE(dataStart + 4),
        bitDepth: buf[dataStart + 8],
        colorType: buf[dataStart + 9],
        compression: buf[dataStart + 10],
        filter: buf[dataStart + 11],
        interlace: buf[dataStart + 12],
      };
    } else if (type === 'IDAT') {
      idatParts.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    }
    offset = dataEnd + 4;
  }
  if (!sawIend) throw new Error('Missing PNG IEND chunk');
  if (!ihdr || ihdr.width <= 0 || ihdr.height <= 0) throw new Error('Missing or invalid IHDR');
  if (ihdr.bitDepth !== 8) throw new Error(`Unsupported PNG bit depth ${ihdr.bitDepth} (expected 8)`);
  if (ihdr.interlace !== 0) throw new Error('Interlaced PNG is not supported');
  const channels = channelsForColorType(ihdr.colorType);
  const stride = ihdr.width * channels;
  const raw = zlib.inflateSync(Buffer.concat(idatParts));
  const expected = (stride + 1) * ihdr.height;
  if (raw.length < expected) throw new Error(`PNG raw data too short: ${raw.length} < ${expected}`);

  const pixels = new Uint8Array(ihdr.width * ihdr.height * 4);
  const line = new Uint8Array(stride);
  const prev = new Uint8Array(stride);
  for (let y = 0; y < ihdr.height; y += 1) {
    const filterType = raw[y * (stride + 1)];
    const rowStart = y * (stride + 1) + 1;
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? line[x - channels] : 0;
      const up = prev[x];
      const upLeft = x >= channels ? prev[x - channels] : 0;
      const byte = raw[rowStart + x];
      if (filterType === 0) line[x] = byte;
      else if (filterType === 1) line[x] = (byte + left) & 0xff;
      else if (filterType === 2) line[x] = (byte + up) & 0xff;
      else if (filterType === 3) line[x] = (byte + Math.floor((left + up) / 2)) & 0xff;
      else if (filterType === 4) line[x] = (byte + paethPredictor(left, up, upLeft)) & 0xff;
      else throw new Error(`Unsupported PNG filter type ${filterType}`);
    }
    for (let px = 0; px < ihdr.width; px += 1) {
      const src = px * channels;
      const dst = (y * ihdr.width + px) * 4;
      if (channels === 1) {
        pixels[dst] = line[src];
        pixels[dst + 1] = line[src];
        pixels[dst + 2] = line[src];
        pixels[dst + 3] = 255;
      } else if (channels === 2) {
        pixels[dst] = line[src];
        pixels[dst + 1] = line[src];
        pixels[dst + 2] = line[src];
        pixels[dst + 3] = line[src + 1];
      } else if (channels === 3) {
        pixels[dst] = line[src];
        pixels[dst + 1] = line[src + 1];
        pixels[dst + 2] = line[src + 2];
        pixels[dst + 3] = 255;
      } else {
        pixels[dst] = line[src];
        pixels[dst + 1] = line[src + 1];
        pixels[dst + 2] = line[src + 2];
        pixels[dst + 3] = line[src + 3];
      }
    }
    prev.set(line);
  }
  return { width: ihdr.width, height: ihdr.height, pixels };
}

export function samplePngRegion(png, region) {
  if (!png || !png.pixels) throw new Error('samplePngRegion requires a decoded PNG');
  const x0 = Math.max(0, Math.floor(region.x));
  const y0 = Math.max(0, Math.floor(region.y));
  const x1 = Math.min(png.width, Math.ceil(region.x + region.width));
  const y1 = Math.min(png.height, Math.ceil(region.y + region.height));
  if (x1 <= x0 || y1 <= y0) return { pixelCount: 0, meanRgb: [0, 0, 0], minLuma: 255, maxLuma: 0, darkPixelCount: 0, nonWhitePixelCount: 0, transparentPixelCount: 0 };
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  let minLuma = 255;
  let maxLuma = 0;
  let darkPixelCount = 0;
  let nonWhitePixelCount = 0;
  let transparentPixelCount = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const i = (y * png.width + x) * 4;
      const r = png.pixels[i];
      const g = png.pixels[i + 1];
      const b = png.pixels[i + 2];
      const a = png.pixels[i + 3];
      rSum += r;
      gSum += g;
      bSum += b;
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      if (luma < minLuma) minLuma = luma;
      if (luma > maxLuma) maxLuma = luma;
      if (luma < 230) darkPixelCount += 1;
      if (r < 245 || g < 245 || b < 245) nonWhitePixelCount += 1;
      if (a < 250) transparentPixelCount += 1;
    }
  }
  const pixelCount = (x1 - x0) * (y1 - y0);
  return {
    pixelCount,
    meanRgb: [Math.round((rSum / pixelCount) * 100) / 100, Math.round((gSum / pixelCount) * 100) / 100, Math.round((bSum / pixelCount) * 100) / 100],
    minLuma: Math.round(minLuma * 100) / 100,
    maxLuma: Math.round(maxLuma * 100) / 100,
    darkPixelCount,
    nonWhitePixelCount,
    transparentPixelCount,
  };
}

export function makePngRgba(width, height, pixelAt, filterType = 0) {
  const channels = 4;
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  const line = new Uint8Array(stride);
  const prev = new Uint8Array(stride);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const rgba = pixelAt(x, y);
      for (let c = 0; c < channels; c += 1) line[x * channels + c] = rgba[c] & 0xff;
    }
    const rowStart = y * (stride + 1);
    raw[rowStart] = filterType;
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? line[x - channels] : 0;
      const up = prev[x];
      const upLeft = x >= channels ? prev[x - channels] : 0;
      let encoded = line[x];
      if (filterType === 1) encoded = (line[x] - left) & 0xff;
      else if (filterType === 2) encoded = (line[x] - up) & 0xff;
      else if (filterType === 3) encoded = (line[x] - Math.floor((left + up) / 2)) & 0xff;
      else if (filterType === 4) encoded = (line[x] - paethPredictor(left, up, upLeft)) & 0xff;
      raw[rowStart + 1 + x] = encoded;
    }
    prev.set(line);
  }
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([PNG_SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
