// Test-side pixel statistics helpers and synthetic image builders for pixel-gates unit tests.
// Pure Node helpers; no browser startup. Re-exports production metrics from tools/pixel-gates/metrics.mjs.

import path from 'node:path';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export * from '../../tools/pixel-gates/metrics.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const AUDIT_ROOT = path.resolve(__dirname, '..', '..');

export function makePngLike(width, height, fill = [0, 0, 0, 255]) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = fill[0];
    data[i * 4 + 1] = fill[1];
    data[i * 4 + 2] = fill[2];
    data[i * 4 + 3] = fill[3];
  }
  return { width, height, data };
}

export function setPixel(png, x, y, rgba) {
  const at = (y * png.width + x) * 4;
  png.data[at] = rgba[0];
  png.data[at + 1] = rgba[1];
  png.data[at + 2] = rgba[2];
  png.data[at + 3] = rgba[3] === undefined ? 255 : rgba[3];
}

export function fillRect(png, x, y, w, h, rgba) {
  for (let yy = y; yy < y + h; yy += 1) {
    for (let xx = x; xx < x + w; xx += 1) {
      if (xx >= 0 && yy >= 0 && xx < png.width && yy < png.height) setPixel(png, xx, yy, rgba);
    }
  }
}

function tryRequireFrom(pkgJsonPath, name) {
  try {
    const req = createRequire(pkgJsonPath);
    return { mod: req(name), version: req(`${name}/package.json`).version, path: req.resolve(name) };
  } catch {
    return null;
  }
}

export function resolveTestDeps() {
  const roots = [];
  if (process.env.AUDIT_NODE_MODULES_DIR) roots.push(path.join(process.env.AUDIT_NODE_MODULES_DIR, '__resolver__.js'));
  if (process.env.AUDIT_TYPORA_ROOT) roots.push(path.join(process.env.AUDIT_TYPORA_ROOT, 'package.json'));
  roots.push(path.resolve(AUDIT_ROOT, '..', 'typora-wt-audit', 'package.json'));
  roots.push(path.join(path.dirname(path.dirname(AUDIT_ROOT)), 'typora-wt-audit', 'package.json'));
  roots.push('/d/Projects2027/lowpoly-game/typora-wt-audit/package.json');
  roots.push('/opt/audit-runner-tools/node_modules/__resolver__.js');
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: AUDIT_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const mainRoot = path.dirname(common);
    roots.push(path.join(mainRoot, 'typora-wt-audit', 'package.json'));
    roots.push(path.join(mainRoot, 'typora', 'package.json'));
  } catch { /* non-git export */ }
  for (const r of roots) {
    const pngjs = tryRequireFrom(r, 'pngjs');
    const pm = tryRequireFrom(r, 'pixelmatch');
    if (pngjs && pm) {
      return {
        PNG: pngjs.mod.PNG,
        pixelmatch: typeof pm.mod === 'function' ? pm.mod : pm.mod.default,
        versions: { pngjs: pngjs.version, pixelmatch: pm.version },
      };
    }
  }
  return null;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, payload) {
  const out = Buffer.alloc(12 + payload.length);
  out.writeUInt32BE(payload.length, 0);
  out.write(type, 4, 'ascii');
  payload.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), payload])), 8 + payload.length);
  return out;
}

export function encodePngFallback(img) {
  const { width, height, data } = img;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + width * 4);
    raw[rowStart] = 0;
    Buffer.from(data.buffer, data.byteOffset + y * width * 4, width * 4).copy(raw, rowStart + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export function decodePngFallback(buf) {
  let pos = 8;
  let width = 0;
  let height = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const payload = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = payload.readUInt32BE(0);
      height = payload.readUInt32BE(4);
      if (payload[8] !== 8 || payload[9] !== 6) throw new Error('fallback PNG decoder supports 8-bit RGBA only');
    } else if (type === 'IDAT') {
      idat.push(payload);
    } else if (type === 'IEND') break;
    pos += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = 1 + width * 4;
  const out = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(width * 4);
  const cur = new Uint8Array(width * 4);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * stride];
    for (let i = 0; i < width * 4; i += 1) {
      const x = raw[y * stride + 1 + i];
      const a = i >= 4 ? cur[i - 4] : 0;
      const b = prev[i];
      const c = i >= 4 ? prev[i - 4] : 0;
      let v;
      if (filter === 0) v = x;
      else if (filter === 1) v = x + a;
      else if (filter === 2) v = x + b;
      else if (filter === 3) v = x + Math.floor((a + b) / 2);
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      } else throw new Error('bad PNG filter ' + filter);
      cur[i] = v & 0xff;
    }
    out.set(cur, y * width * 4);
    prev.set(cur);
  }
  return { width, height, data: out };
}

export function pixelmatchFallback(img1, img2, output, width, height, options = {}) {
  const opts = { threshold: 0.1, includeAA: false, alpha: 0.1, aaColor: [255, 255, 0], diffColor: [255, 0, 0], diffMask: false, ...options };
  const len = width * height;
  let diff = 0;
  const blend = (c, a) => 255 + (c - 255) * a;
  const rgb2y = (r, g, b) => r * 0.29889531 + g * 0.58662247 + b * 0.11448223;
  const rgb2i = (r, g, b) => r * 0.59597799 - g * 0.27417610 - b * 0.32180189;
  const rgb2q = (r, g, b) => r * 0.21147017 - g * 0.52261711 + b * 0.31114694;
  const colorDelta = (arr1, arr2, k, m, yOnly) => {
    let r1 = arr1[k], g1 = arr1[k + 1], b1 = arr1[k + 2], a1 = arr1[k + 3];
    let r2 = arr2[m], g2 = arr2[m + 1], b2 = arr2[m + 2], a2 = arr2[m + 3];
    if (a1 === a2 && r1 === r2 && g1 === g2 && b1 === b2) return 0;
    if (a1 < 255) { a1 /= 255; r1 = blend(r1, a1); g1 = blend(g1, a1); b1 = blend(b1, a1); }
    if (a2 < 255) { a2 /= 255; r2 = blend(r2, a2); g2 = blend(g2, a2); b2 = blend(b2, a2); }
    const y1 = rgb2y(r1, g1, b1), y2 = rgb2y(r2, g2, b2), y = y1 - y2;
    if (yOnly) return y;
    const i = rgb2i(r1, g1, b1) - rgb2i(r2, g2, b2);
    const q = rgb2q(r1, g1, b1) - rgb2q(r2, g2, b2);
    const delta = 0.5053 * y * y + 0.299 * i * i + 0.1957 * q * q;
    return y1 > y2 ? -delta : delta;
  };
  const hasManySiblings = (img, x1, y1) => {
    const x0 = Math.max(x1 - 1, 0), y0 = Math.max(y1 - 1, 0), x2 = Math.min(x1 + 1, width - 1), y2 = Math.min(y1 + 1, height - 1);
    const pos = (y1 * width + x1) * 4;
    let zeroes = x1 === x0 || x1 === x2 || y1 === y0 || y1 === y2 ? 1 : 0;
    for (let x = x0; x <= x2; x++) for (let y = y0; y <= y2; y++) {
      if (x === x1 && y === y1) continue;
      const p = (y * width + x) * 4;
      if (img[pos] === img[p] && img[pos + 1] === img[p + 1] && img[pos + 2] === img[p + 2] && img[pos + 3] === img[p + 3]) zeroes++;
      if (zeroes > 2) return true;
    }
    return false;
  };
  const antialiased = (img, x1, y1, other) => {
    const x0 = Math.max(x1 - 1, 0), y0 = Math.max(y1 - 1, 0), x2 = Math.min(x1 + 1, width - 1), y2 = Math.min(y1 + 1, height - 1);
    const pos = (y1 * width + x1) * 4;
    let zeroes = x1 === x0 || x1 === x2 || y1 === y0 || y1 === y2 ? 1 : 0;
    let min = 0, max = 0, minX = 0, minY = 0, maxX = 0, maxY = 0;
    for (let x = x0; x <= x2; x++) for (let y = y0; y <= y2; y++) {
      if (x === x1 && y === y1) continue;
      const delta = colorDelta(img, img, pos, (y * width + x) * 4, true);
      if (delta === 0) { zeroes++; if (zeroes > 2) return false; }
      else if (delta < min) { min = delta; minX = x; minY = y; }
      else if (delta > max) { max = delta; maxX = x; maxY = y; }
    }
    if (min === 0 || max === 0) return false;
    return (hasManySiblings(img, minX, minY) && hasManySiblings(other, minX, minY))
      || (hasManySiblings(img, maxX, maxY) && hasManySiblings(other, maxX, maxY));
  };
  const maxDelta = 35215 * opts.threshold * opts.threshold;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const pos = (y * width + x) * 4;
    const delta = colorDelta(img1, img2, pos, pos, false);
    if (Math.abs(delta) > maxDelta) {
      if (!opts.includeAA && (antialiased(img1, x, y, img2) || antialiased(img2, x, y, img1))) {
        if (output && !opts.diffMask) { output[pos] = opts.aaColor[0]; output[pos + 1] = opts.aaColor[1]; output[pos + 2] = opts.aaColor[2]; output[pos + 3] = 255; }
      } else {
        if (output) { output[pos] = opts.diffColor[0]; output[pos + 1] = opts.diffColor[1]; output[pos + 2] = opts.diffColor[2]; output[pos + 3] = 255; }
        diff++;
      }
    } else if (output && !opts.diffMask) {
      const val = blend(rgb2y(img1[pos], img1[pos + 1], img1[pos + 2]), opts.alpha * img1[pos + 3] / 255);
      output[pos] = val; output[pos + 1] = val; output[pos + 2] = val; output[pos + 3] = 255;
    }
  }
  void len;
  return diff;
}

export function toPngBuffer(PNG, img) {
  if (PNG) {
    const png = new PNG({ width: img.width, height: img.height });
    png.data.set(img.data);
    return PNG.sync.write(png);
  }
  return encodePngFallback(img);
}

export function fromPngBuffer(PNG, buf) {
  if (PNG) {
    const png = PNG.sync.read(buf);
    return { width: png.width, height: png.height, data: new Uint8Array(png.data) };
  }
  return decodePngFallback(buf);
}

export function listFilesRecursive(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full));
    else out.push(full);
  }
  return out.sort();
}
