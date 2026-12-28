/**
 * WeChat AirHostPlatform image decode (pure ESM, wx/browser/Node safe).
 *
 * `decodeWxImage(wx, src, options?) -> Promise<{ image, width, height }>`
 *
 * Inputs:
 * - string: package/local path, download temp path or `data:` URI (base64 SVG
 *   `data:image/svg+xml;base64,...` is the proven wx leg — URL-encoded SVG data
 *   URIs are treated as file paths by real wx.createImage and fail with
 *   RET_NOT_EXISTS, see docs/07 §6.3; `options.svgToPng(svgText)` converts SVG
 *   markup to PNG bytes/string before decode).
 * - Uint8Array / ArrayBuffer / ArrayBuffer view: magic-byte sniffing
 *   (PNG / JPEG / GIF / WebP / UTF-8 SVG text):
 *   - PNG/JPEG/GIF: written to `${USER_DATA_PATH}/__audit_img/<fnv1a>.<ext>`
 *     when a FileSystemManager + USER_DATA_PATH are available and
 *     `options.writeTempFile !== false`; any write failure (or missing FS)
 *     falls back to a base64 `data:<mime>;base64,...` URI.
 *   - SVG: `data:image/svg+xml;base64,<base64>` (or `options.svgToPng`).
 *   - WebP: no silent 0x0 image — throws WX_IMAGE_WEBP_UNSUPPORTED unless
 *     `options.webpDecoder(bytes, ctx)` returns image bytes, a src string, or
 *     `{ image, width, height }`.
 *   - unknown bytes: throws WX_IMAGE_UNSUPPORTED_FORMAT.
 *
 * Load semantics: `wx.createImage()`; `onload` resolves only when positive
 * width/height are available (naturalWidth/width; `options.width`/`options.height`
 * or `options.expectedWidth`/`options.expectedHeight` fill 0 dimensions reported
 * by the host — never fabricates a default size). `onerror` rejects with
 * WX_IMAGE_LOAD_FAILED; a timeout (`options.timeoutMs`, default 15000ms; 0 /
 * Infinity / false disables) rejects with WX_IMAGE_DECODE_TIMEOUT. When the
 * host reports `complete === true` or positive dimensions synchronously after
 * `src` assignment, decode resolves on the next microtask (double-resolve
 * guarded). `options.cleanupTempFile === true` best-effort unlinks ONLY the
 * file this call wrote under `__audit_img/` (never package files).
 *
 * Pure JS: zero node:* imports, no dynamic code evaluation, no TextEncoder/TextDecoder
 * dependency (pure-JS UTF-8 decode / base64 encode), no ambient DOM globals.
 * Evidence layer: L1-static-host-shim (pure Node mocks; not run on L3/L4).
 */

export const WX_IMAGE_DECODE_EVIDENCE_LAYER = 'L1-static-host-shim';
export const WX_IMAGE_DECODE_DEFAULT_TIMEOUT_MS = 15000;
export const WX_IMAGE_DECODE_TEMP_DIR_NAME = '__audit_img';

export const WX_IMAGE_DECODE_ERROR_CODES = Object.freeze({
  INVALID_INPUT: 'WX_IMAGE_INVALID_INPUT',
  CREATE_IMAGE_UNAVAILABLE: 'WX_IMAGE_CREATE_IMAGE_UNAVAILABLE',
  UNSUPPORTED_FORMAT: 'WX_IMAGE_UNSUPPORTED_FORMAT',
  WEBP_UNSUPPORTED: 'WX_IMAGE_WEBP_UNSUPPORTED',
  WEBP_DECODER_FAILED: 'WX_IMAGE_WEBP_DECODER_FAILED',
  SVG_DECODE_FAILED: 'WX_IMAGE_SVG_DECODE_FAILED',
  SVG_TO_PNG_FAILED: 'WX_IMAGE_SVG_TO_PNG_FAILED',
  LOAD_FAILED: 'WX_IMAGE_LOAD_FAILED',
  NO_DIMENSIONS: 'WX_IMAGE_NO_DIMENSIONS',
  TIMEOUT: 'WX_IMAGE_DECODE_TIMEOUT',
});

export class WxImageDecodeError extends Error {
  constructor(message, code, cause) {
    super(message);
    this.name = 'WxImageDecodeError';
    this.code = code || 'WX_IMAGE_DECODE_ERROR';
    this.errCode = this.code;
    if (cause !== undefined) this.cause = cause;
  }
}

const MIME_BY_KIND = Object.freeze({
  png: 'image/png',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  webp: 'image/webp',
});

const EXT_BY_KIND = Object.freeze({
  png: 'png',
  jpeg: 'jpg',
  gif: 'gif',
  svg: 'svg',
  webp: 'webp',
});

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function isObjectLike(value) {
  return value !== null && typeof value === 'object';
}

function describeError(err) {
  if (err && typeof err === 'object') {
    if (typeof err.message === 'string' && err.message.length > 0) return err.message;
    if (typeof err.errMsg === 'string' && err.errMsg.length > 0) return err.errMsg;
  }
  if (typeof err === 'string' && err.length > 0) return err;
  return String(err);
}

function describeSrc(src) {
  if (typeof src === 'string') {
    return src.length > 80 ? `${src.slice(0, 77)}...` : src;
  }
  if (ArrayBuffer.isView(src)) return `<bytes len=${src.byteLength}>`;
  if (src instanceof ArrayBuffer) return `<ArrayBuffer len=${src.byteLength}>`;
  return `<${typeof src}>`;
}

function positiveFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Pure-JS FNV-1a 32-bit hash as 8 lowercase hex chars (deterministic temp key).
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function fnv1aHex(bytes) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Pure-JS base64 encoder over bytes (no btoa / Buffer dependency).
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function bytesToBase64(bytes) {
  const len = bytes.length;
  const parts = [];
  let chunk = '';
  for (let i = 0; i < len; i += 3) {
    const a = bytes[i];
    const hasB = i + 1 < len;
    const hasC = i + 2 < len;
    const b = hasB ? bytes[i + 1] : 0;
    const c = hasC ? bytes[i + 2] : 0;
    chunk += B64_ALPHABET[a >> 2];
    chunk += B64_ALPHABET[((a & 3) << 4) | (b >> 4)];
    chunk += hasB ? B64_ALPHABET[((b & 15) << 2) | (c >> 6)] : '=';
    chunk += hasC ? B64_ALPHABET[c & 63] : '=';
    if (chunk.length >= 16384) {
      parts.push(chunk);
      chunk = '';
    }
  }
  if (chunk.length > 0) parts.push(chunk);
  return parts.join('');
}

/**
 * Pure-JS base64 decoder (used for SVG base64 data URIs / svgToPng retry).
 * @param {string} text
 * @returns {Uint8Array}
 */
export function base64ToBytes(text) {
  const clean = String(text).replace(/\s+/g, '');
  const out = [];
  let val = 0;
  let bits = 0;
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (ch === '=') break;
    const idx = B64_ALPHABET.indexOf(ch);
    if (idx < 0) continue;
    val = (val << 6) | idx;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((val >> bits) & 0xff);
    }
  }
  return Uint8Array.from(out);
}

/**
 * Pure-JS UTF-8 decoder (no TextDecoder dependency; invalid sequences become U+FFFD).
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function utf8DecodeBytes(bytes) {
  let out = '';
  let i = 0;
  const len = bytes.length;
  while (i < len) {
    const b = bytes[i];
    if (b < 0x80) {
      out += String.fromCharCode(b);
      i += 1;
    } else if ((b & 0xe0) === 0xc0 && i + 1 < len && (bytes[i + 1] & 0xc0) === 0x80) {
      out += String.fromCharCode(((b & 0x1f) << 6) | (bytes[i + 1] & 0x3f));
      i += 2;
    } else if ((b & 0xf0) === 0xe0 && i + 2 < len
      && (bytes[i + 1] & 0xc0) === 0x80 && (bytes[i + 2] & 0xc0) === 0x80) {
      out += String.fromCharCode(((b & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f));
      i += 3;
    } else if ((b & 0xf8) === 0xf0 && i + 3 < len
      && (bytes[i + 1] & 0xc0) === 0x80 && (bytes[i + 2] & 0xc0) === 0x80 && (bytes[i + 3] & 0xc0) === 0x80) {
      const cp = ((b & 0x07) << 18) | ((bytes[i + 1] & 0x3f) << 12)
        | ((bytes[i + 2] & 0x3f) << 6) | (bytes[i + 3] & 0x3f);
      out += cp <= 0x10ffff ? String.fromCodePoint(cp) : '\uFFFD';
      i += 4;
    } else {
      out += '\uFFFD';
      i += 1;
    }
  }
  return out;
}

function toUint8ArrayCopy(input) {
  if (input instanceof Uint8Array) {
    const out = new Uint8Array(input.byteLength);
    out.set(input);
    return out;
  }
  if (input instanceof ArrayBuffer
    || (isObjectLike(input) && Object.prototype.toString.call(input) === '[object ArrayBuffer]')) {
    return new Uint8Array(input);
  }
  if (ArrayBuffer.isView(input)) {
    const view = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    const out = new Uint8Array(view.byteLength);
    out.set(view);
    return out;
  }
  return null;
}

function toArrayBufferCopy(bytes) {
  // wx FileSystemManager.writeFile(Sync) accepts string | ArrayBuffer; hand it a
  // fresh exact-size ArrayBuffer so subview byteOffset/byteLength are honored.
  return bytes.slice().buffer;
}

function looksLikeSvgTextBytes(bytes) {
  const limit = Math.min(bytes.length, 2048);
  let text = utf8DecodeBytes(bytes.subarray(0, limit));
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  text = text.replace(/^\s+/, '');
  if (text.length === 0) return false;
  const lower = text.toLowerCase();
  if (lower.startsWith('<svg')) return true;
  if (lower.startsWith('<?xml')) return lower.includes('<svg');
  if (lower.startsWith('<!--')) return lower.includes('<svg');
  return false;
}

/**
 * Inspect magic bytes and classify the image kind.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} input
 * @returns {'png'|'jpeg'|'gif'|'webp'|'svg'|'unknown'}
 */
export function detectWxImageKind(input) {
  const bytes = toUint8ArrayCopy(input);
  if (!bytes || bytes.length === 0) return 'unknown';
  if (bytes.length >= 4
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'jpeg';
  }
  if (bytes.length >= 4
    && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return 'gif';
  }
  if (bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return 'webp';
  }
  if (looksLikeSvgTextBytes(bytes)) return 'svg';
  return 'unknown';
}

function resolveUserDataPath(wx, options) {
  if (typeof options.userDataPath === 'string' && options.userDataPath.length > 0) {
    return options.userDataPath;
  }
  const env = wx && wx.env;
  if (env && typeof env.USER_DATA_PATH === 'string' && env.USER_DATA_PATH.length > 0) {
    return env.USER_DATA_PATH;
  }
  if (wx && typeof wx.USER_DATA_PATH === 'string' && wx.USER_DATA_PATH.length > 0) {
    return wx.USER_DATA_PATH;
  }
  return null;
}

function getFsManager(wx) {
  if (!wx || typeof wx.getFileSystemManager !== 'function') return null;
  try {
    const fs = wx.getFileSystemManager();
    return isObjectLike(fs) ? fs : null;
  } catch {
    return null;
  }
}

function isAlreadyExistsError(err) {
  if (!err || typeof err !== 'object') return false;
  const code = err.errCode !== undefined ? err.errCode : err.code;
  if (code === 'WX_SHIM_DIR_EXISTS' || code === 'EEXIST') return true;
  const msg = `${typeof err.message === 'string' ? err.message : ''} ${typeof err.errMsg === 'string' ? err.errMsg : ''}`.toLowerCase();
  return msg.includes('already exists') || msg.includes('file exists');
}

function ensureDirectory(fs, dir) {
  try {
    if (typeof fs.mkdirSync === 'function') {
      fs.mkdirSync(dir, true);
      return;
    }
    if (typeof fs.mkdir === 'function') {
      fs.mkdir({ dirPath: dir, recursive: true, success() {}, fail() {} });
    }
  } catch (err) {
    if (!isAlreadyExistsError(err)) {
      // Directory creation failing is not fatal here: the write below reports
      // the real error and the caller falls back to a base64 data URI.
    }
  }
}

function writeFileAsync(fs, filePath, data) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve();
    };
    try {
      fs.writeFile({
        filePath,
        data,
        success() { finish(null); },
        fail(err) { finish(err || new Error('writeFile failed')); },
      });
    } catch (err) {
      finish(err);
    }
  });
}

async function tryWriteTempFile(wx, bytes, ext, options) {
  const userDataPath = resolveUserDataPath(wx, options);
  const fs = getFsManager(wx);
  if (!userDataPath || !fs) return null;
  if (typeof fs.writeFileSync !== 'function' && typeof fs.writeFile !== 'function') return null;
  const root = userDataPath.replace(/\/+$/, '');
  const dir = `${root}/${WX_IMAGE_DECODE_TEMP_DIR_NAME}`;
  const filePath = `${dir}/${fnv1aHex(bytes)}.${ext}`;
  try {
    ensureDirectory(fs, dir);
    const data = toArrayBufferCopy(bytes);
    if (typeof fs.writeFileSync === 'function') {
      fs.writeFileSync(filePath, data);
      return { filePath, fs };
    }
    await writeFileAsync(fs, filePath, data);
    return { filePath, fs };
  } catch {
    // Write failure falls back to a data URI (never a silent 0x0 image).
    return null;
  }
}

function cleanupTempFile(fs, filePath) {
  if (!fs || !filePath) return;
  try {
    if (typeof fs.unlinkSync === 'function') {
      fs.unlinkSync(filePath);
      return;
    }
    if (typeof fs.unlink === 'function') {
      fs.unlink({ filePath, success() {}, fail() {} });
    }
  } catch {
    // Best-effort cleanup only; a leftover cache file under __audit_img/ is harmless.
  }
}

function resolveTimeoutMs(raw) {
  if (raw === undefined) return WX_IMAGE_DECODE_DEFAULT_TIMEOUT_MS;
  if (raw === null || raw === false) return null;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return null;
  return raw;
}

function pickSetTimeout(options) {
  if (typeof options.setTimeout === 'function') return options.setTimeout;
  if (typeof setTimeout === 'function') return setTimeout;
  return null;
}

function pickClearTimeout(options) {
  if (typeof options.clearTimeout === 'function') return options.clearTimeout;
  if (typeof clearTimeout === 'function') return clearTimeout;
  return null;
}

function readImageDimension(image, key) {
  try {
    const value = image[key];
    return positiveFinite(value);
  } catch {
    return null;
  }
}

function normalizeImageResult(image, src, options) {
  const rawWidth = readImageDimension(image, 'naturalWidth') || readImageDimension(image, 'width');
  const rawHeight = readImageDimension(image, 'naturalHeight') || readImageDimension(image, 'height');
  const fallbackWidth = positiveFinite(options.expectedWidth)
    || positiveFinite(options.width)
    || positiveFinite(options.fallbackWidth);
  const fallbackHeight = positiveFinite(options.expectedHeight)
    || positiveFinite(options.height)
    || positiveFinite(options.fallbackHeight);
  const width = rawWidth || fallbackWidth;
  const height = rawHeight || fallbackHeight;
  if (!width || !height) {
    throw new WxImageDecodeError(
      `decodeWxImage: image for ${describeSrc(src)} reported invalid dimensions (expected positive naturalWidth/width and height; 0x0 is treated as a decode failure — pass options.width/options.height when the host reports 0)`,
      WX_IMAGE_DECODE_ERROR_CODES.NO_DIMENSIONS,
    );
  }
  return { image, width, height };
}

function hasSynchronousDimensions(image) {
  const w = readImageDimension(image, 'naturalWidth') || readImageDimension(image, 'width');
  const h = readImageDimension(image, 'naturalHeight') || readImageDimension(image, 'height');
  return !!(w && h);
}

function describeEventError(ev) {
  if (!ev || typeof ev !== 'object') return '';
  const msg = ev.errMsg || ev.message || (ev.error && (ev.error.message || ev.error.errMsg));
  return typeof msg === 'string' && msg.length > 0 ? `: ${msg}` : '';
}

function loadWxImage(wx, src, options) {
  return new Promise((resolve, reject) => {
    if (!wx || typeof wx.createImage !== 'function') {
      reject(new WxImageDecodeError(
        'decodeWxImage: wx.createImage is unavailable on this wx host',
        WX_IMAGE_DECODE_ERROR_CODES.CREATE_IMAGE_UNAVAILABLE,
      ));
      return;
    }
    let image;
    try {
      image = wx.createImage();
    } catch (err) {
      reject(new WxImageDecodeError(
        `decodeWxImage: wx.createImage() threw for ${describeSrc(src)}: ${describeError(err)}`,
        WX_IMAGE_DECODE_ERROR_CODES.LOAD_FAILED,
        err,
      ));
      return;
    }
    if (!image || typeof image !== 'object') {
      reject(new WxImageDecodeError(
        'decodeWxImage: wx.createImage() returned an invalid image object',
        WX_IMAGE_DECODE_ERROR_CODES.LOAD_FAILED,
      ));
      return;
    }

    let settled = false;
    let timerId = null;
    const clearTimer = () => {
      if (timerId === null) return;
      const clearFn = pickClearTimeout(options);
      if (clearFn) {
        try { clearFn(timerId); } catch { /* ignore */ }
      }
      timerId = null;
    };
    const finishResolve = () => {
      if (settled) return;
      settled = true;
      clearTimer();
      try {
        resolve(normalizeImageResult(image, src, options));
      } catch (err) {
        reject(err);
      }
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      clearTimer();
      reject(err);
    };

    image.onload = () => finishResolve();
    image.onerror = (ev) => {
      finishReject(new WxImageDecodeError(
        `decodeWxImage: wx.createImage failed to load ${describeSrc(src)}${describeEventError(ev)}`,
        WX_IMAGE_DECODE_ERROR_CODES.LOAD_FAILED,
      ));
    };

    const timeoutMs = resolveTimeoutMs(options.timeoutMs);
    if (timeoutMs !== null) {
      const setFn = pickSetTimeout(options);
      if (setFn) {
        try {
          timerId = setFn(() => {
            timerId = null;
            finishReject(new WxImageDecodeError(
              `decodeWxImage: timed out after ${timeoutMs}ms waiting for image load (${describeSrc(src)})`,
              WX_IMAGE_DECODE_ERROR_CODES.TIMEOUT,
            ));
          }, timeoutMs);
          if (timerId && typeof timerId === 'object' && typeof timerId.unref === 'function') {
            try { timerId.unref(); } catch { /* ignore */ }
          }
        } catch {
          timerId = null;
        }
      }
    }

    try {
      image.src = src;
    } catch (err) {
      finishReject(new WxImageDecodeError(
        `decodeWxImage: assigning image.src failed for ${describeSrc(src)}: ${describeError(err)}`,
        WX_IMAGE_DECODE_ERROR_CODES.LOAD_FAILED,
        err,
      ));
      return;
    }

    // Some wx hosts/mocks report completion synchronously (complete flag or
    // dimensions present right after src assignment, with no onload event).
    // Resolve on the next microtask once; finishResolve is double-resolve guarded.
    Promise.resolve().then(() => {
      if (settled) return;
      let complete = false;
      try { complete = image.complete === true; } catch { complete = false; }
      if (complete || hasSynchronousDimensions(image)) finishResolve();
    });
  });
}

function isSvgDataUri(text) {
  return /^data:image\/svg\+xml(?:[;,]|$)/i.test(text);
}

function extractSvgTextFromDataUri(text) {
  const comma = text.indexOf(',');
  if (comma < 0) return '';
  const header = text.slice(0, comma).toLowerCase();
  const payload = text.slice(comma + 1);
  if (header.includes(';base64')) return utf8DecodeBytes(base64ToBytes(payload));
  try {
    return decodeURIComponent(payload);
  } catch {
    return payload;
  }
}

async function decodeSvgWithConverter(wx, svgText, options, sourceLabel) {
  let converted;
  try {
    converted = await options.svgToPng(svgText, { wx, options, source: sourceLabel });
  } catch (err) {
    throw new WxImageDecodeError(
      `decodeWxImage: options.svgToPng failed for ${sourceLabel}: ${describeError(err)}`,
      WX_IMAGE_DECODE_ERROR_CODES.SVG_TO_PNG_FAILED,
      err,
    );
  }
  const nestedOptions = { ...options };
  delete nestedOptions.svgToPng;
  if (typeof converted === 'string') {
    if (converted.startsWith('data:image/svg+xml')) {
      throw new WxImageDecodeError(
        'decodeWxImage: options.svgToPng returned an SVG data URI instead of PNG/JPEG bytes or a raster src string',
        WX_IMAGE_DECODE_ERROR_CODES.SVG_TO_PNG_FAILED,
      );
    }
    return decodeStringSource(wx, converted, nestedOptions);
  }
  const bytes = toUint8ArrayCopy(converted);
  if (!bytes) {
    throw new WxImageDecodeError(
      'decodeWxImage: options.svgToPng must return image bytes (Uint8Array/ArrayBuffer) or a src string',
      WX_IMAGE_DECODE_ERROR_CODES.SVG_TO_PNG_FAILED,
    );
  }
  const kind = detectWxImageKind(bytes);
  if (kind === 'svg' || kind === 'webp' || kind === 'unknown') {
    throw new WxImageDecodeError(
      `decodeWxImage: options.svgToPng returned ${kind} bytes, expected PNG/JPEG/GIF raster bytes`,
      WX_IMAGE_DECODE_ERROR_CODES.SVG_TO_PNG_FAILED,
    );
  }
  return decodeRasterBytes(wx, bytes, kind, nestedOptions);
}

async function decodeStringSource(wx, text, options) {
  if (typeof text !== 'string' || text.length === 0) {
    throw new WxImageDecodeError('decodeWxImage: src string must be non-empty', WX_IMAGE_DECODE_ERROR_CODES.INVALID_INPUT);
  }
  if (isSvgDataUri(text)) {
    const lowerHeader = text.slice(0, text.indexOf(',') < 0 ? text.length : text.indexOf(',')).toLowerCase();
    const isBase64 = lowerHeader.includes(';base64');
    if (!isBase64 && typeof options.svgToPng === 'function') {
      return decodeSvgWithConverter(wx, extractSvgTextFromDataUri(text), options, 'data-uri');
    }
    if (!isBase64) {
      throw new WxImageDecodeError(
        'decodeWxImage: URL-encoded SVG data URI is rejected by wx.createImage (RET_NOT_EXISTS on real clients); encode it as data:image/svg+xml;base64,... or provide options.svgToPng',
        WX_IMAGE_DECODE_ERROR_CODES.SVG_DECODE_FAILED,
      );
    }
    try {
      return await loadWxImage(wx, text, options);
    } catch (err) {
      if (typeof options.svgToPng === 'function' && err && err.code === WX_IMAGE_DECODE_ERROR_CODES.LOAD_FAILED) {
        return decodeSvgWithConverter(wx, extractSvgTextFromDataUri(text), options, 'data-uri');
      }
      if (err instanceof WxImageDecodeError && err.code === WX_IMAGE_DECODE_ERROR_CODES.LOAD_FAILED) {
        throw new WxImageDecodeError(
          `decodeWxImage: wx.createImage rejected SVG data URI (${describeError(err)}); pass options.svgToPng to rasterize SVG markup to PNG`,
          WX_IMAGE_DECODE_ERROR_CODES.SVG_DECODE_FAILED,
          err.cause !== undefined ? err.cause : err,
        );
      }
      throw err;
    }
  }
  return loadWxImage(wx, text, options);
}

async function decodeRasterBytes(wx, bytes, kind, options) {
  const mime = MIME_BY_KIND[kind];
  const ext = EXT_BY_KIND[kind];
  let temp = null;
  let src;
  if (options.writeTempFile !== false) {
    temp = await tryWriteTempFile(wx, bytes, ext, options);
  }
  if (temp) {
    src = temp.filePath;
  } else {
    src = `data:${mime};base64,${bytesToBase64(bytes)}`;
  }
  try {
    return await loadWxImage(wx, src, options);
  } finally {
    if (temp && options.cleanupTempFile === true) {
      cleanupTempFile(temp.fs, temp.filePath);
    }
  }
}

async function decodeFromBytes(wx, bytes, options, state) {
  if (bytes.length === 0) {
    throw new WxImageDecodeError('decodeWxImage: image bytes are empty', WX_IMAGE_DECODE_ERROR_CODES.INVALID_INPUT);
  }
  const kind = detectWxImageKind(bytes);
  if (kind === 'png' || kind === 'jpeg' || kind === 'gif') {
    return decodeRasterBytes(wx, bytes, kind, options);
  }
  if (kind === 'svg') {
    if (state.allowSvgTranscode && typeof options.svgToPng === 'function') {
      return decodeSvgWithConverter(wx, utf8DecodeBytes(bytes), options, 'bytes');
    }
    const dataUri = `data:image/svg+xml;base64,${bytesToBase64(bytes)}`;
    try {
      return await loadWxImage(wx, dataUri, options);
    } catch (err) {
      if (typeof options.svgToPng === 'function' && err && err.code === WX_IMAGE_DECODE_ERROR_CODES.LOAD_FAILED) {
        return decodeSvgWithConverter(wx, utf8DecodeBytes(bytes), options, 'bytes');
      }
      if (err instanceof WxImageDecodeError && err.code === WX_IMAGE_DECODE_ERROR_CODES.LOAD_FAILED) {
        throw new WxImageDecodeError(
          `decodeWxImage: wx.createImage rejected SVG data URI (${describeError(err)}); pass options.svgToPng to rasterize SVG markup to PNG`,
          WX_IMAGE_DECODE_ERROR_CODES.SVG_DECODE_FAILED,
          err.cause !== undefined ? err.cause : err,
        );
      }
      throw err;
    }
  }
  if (kind === 'webp') {
    if (!state.allowWebp || typeof options.webpDecoder !== 'function') {
      throw new WxImageDecodeError(
        'decodeWxImage: WebP bytes are not decoded by wx.createImage on all WeChat clients; convert the asset to PNG/JPEG or inject options.webpDecoder',
        WX_IMAGE_DECODE_ERROR_CODES.WEBP_UNSUPPORTED,
      );
    }
    let decoded;
    try {
      decoded = await options.webpDecoder(bytes, { wx, options, kind: 'webp' });
    } catch (err) {
      throw new WxImageDecodeError(
        `decodeWxImage: options.webpDecoder failed: ${describeError(err)}`,
        WX_IMAGE_DECODE_ERROR_CODES.WEBP_DECODER_FAILED,
        err,
      );
    }
    const nestedState = { allowSvgTranscode: state.allowSvgTranscode, allowWebp: false };
    const nestedOptions = { ...options };
    if (typeof decoded === 'string') {
      return decodeStringSource(wx, decoded, nestedOptions);
    }
    const decodedBytes = toUint8ArrayCopy(decoded);
    if (decodedBytes) {
      const nestedKind = detectWxImageKind(decodedBytes);
      if (nestedKind === 'webp') {
        throw new WxImageDecodeError(
          'decodeWxImage: options.webpDecoder returned WebP bytes again (expected PNG/JPEG/GIF bytes, a src string, or { image, width, height })',
          WX_IMAGE_DECODE_ERROR_CODES.WEBP_DECODER_FAILED,
        );
      }
      return decodeFromBytes(wx, decodedBytes, nestedOptions, nestedState);
    }
    if (isObjectLike(decoded) && isObjectLike(decoded.image)) {
      const width = positiveFinite(decoded.width);
      const height = positiveFinite(decoded.height);
      if (width && height) return { image: decoded.image, width, height };
      throw new WxImageDecodeError(
        'decodeWxImage: options.webpDecoder returned an image without positive width/height',
        WX_IMAGE_DECODE_ERROR_CODES.WEBP_DECODER_FAILED,
      );
    }
    throw new WxImageDecodeError(
      'decodeWxImage: options.webpDecoder must return image bytes, a src string, or { image, width, height }',
      WX_IMAGE_DECODE_ERROR_CODES.WEBP_DECODER_FAILED,
    );
  }
  const head = Array.from(bytes.subarray(0, 8)).map((b) => b.toString(16).padStart(2, '0')).join(' ');
  throw new WxImageDecodeError(
    `decodeWxImage: unsupported or unrecognized image bytes (magic: ${head || '<empty>'}); supported: PNG, JPEG, GIF, SVG text, WebP via options.webpDecoder`,
    WX_IMAGE_DECODE_ERROR_CODES.UNSUPPORTED_FORMAT,
  );
}

/**
 * Decode an image for the WeChat AirHostPlatform `decodeImage` contract.
 * @param {object} wx WeChat mini-game host object (wx.createImage / wx.getFileSystemManager / wx.env).
 * @param {string|Uint8Array|ArrayBuffer|ArrayBufferView} src Image path/URL/data URI or encoded bytes.
 * @param {object} [options]
 * @returns {Promise<{ image: object, width: number, height: number }>}
 */
export async function decodeWxImage(wx, src, options = {}) {
  if (!isObjectLike(wx)) {
    throw new TypeError('decodeWxImage: wx host object is required');
  }
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('decodeWxImage: options must be a plain object');
  }
  if (typeof src === 'string') {
    return decodeStringSource(wx, src, options);
  }
  const bytes = toUint8ArrayCopy(src);
  if (!bytes) {
    throw new TypeError('decodeWxImage: src must be a URL/path string or image bytes (Uint8Array/ArrayBuffer/ArrayBufferView)');
  }
  return decodeFromBytes(wx, bytes, options, { allowSvgTranscode: true, allowWebp: true });
}
