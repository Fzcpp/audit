/**
 * WeChat AirHostPlatform font registration + glyph rasterization (pure ESM,
 * wx/browser/Node safe; zero node:* imports, no dynamic code evaluation, no DOM).
 *
 * `loadWxFontBytes(wx, family, bytes, options?) -> Promise<{ family }>`
 * - Validates non-empty family/bytes; writes the font to
 *   `${USER_DATA_PATH || "tmp"}/__audit_fonts/<familySanitized>-<fnv1a>.ttf`
 *   through FileSystemManager (writeFileSync, else async writeFile) and calls
 *   `wx.loadFont(filePath)`.
 * - A non-empty string returned by wx.loadFont becomes the registered family;
 *   when wx.loadFont returns null/empty the fallback is `options.registeredFamily || family`
 *   (per the wx host contract; never throws on wx's documented null failure).
 * - The requested family -> registered family mapping lives in a per-wx state
 *   map (or `options.fontRegistry` Map when injected) so rasterizeWxGlyph uses
 *   the family string wx actually registered.
 * - Repeated loadFont for the same family+bytes is served from cache (no file
 *   rewrite, no second wx.loadFont call). Different bytes for the same family
 *   hash to a new filename so wx.loadFont's path cache cannot serve stale
 *   glyph outlines.
 *
 * `rasterizeWxGlyph(wx, canvasFactory, codePoint, font, options?)`
 * - Synchronous (wx Canvas 2D is synchronous; also await-compatible) so it
 *   satisfies the synchronous AirHostPlatform.rasterizeGlyph contract consumed
 *   by air-input/air-runtime + glyph-atlas `addGlyphFromPlatform`.
 * - Uses `options.canvas` (explicit glyph raster canvas, direct calls only),
 *   else `canvasFactory()`, else `wx.createCanvas()`; never calls
 *   wx.createOffscreenCanvas. Callers holding a host options object must not
 *   forward the host screen canvas under `canvas` (wx-air-host strips its
 *   canvas/screenCanvas keys before delegating). The canvas is cached per factory/wx
 *   (reuseCanvas !== false) and reused across glyphs: `source`/`canvas` pixels
 *   are only valid until the next rasterize call — stable glyph pixels come
 *   from the returned alpha `data` Uint8Array (what glyph-atlas copies into
 *   its page buffer). Pass `reuseCanvas: false` for a stable canvas per glyph.
 * - Font string: `${style} ${weight} ${sizePx}px "${registeredOrRequestedFamily}"`
 *   (same shorthand shape as browser-glyph-rasterizer's buildGlyphFontString).
 * - Measures `String.fromCodePoint(codePoint)` with ctx.measureText; a
 *   non-finite `width` is an explicit error (never silently fabricated).
 *   Bitmap bounds come from the real ink box (`actualBoundingBoxLeft/Right/
 *   Ascent/Descent`, with documented fallbacks: `fontBoundingBoxAscent/Descent`
 *   then `options.metrics.ascent/descent`); missing ascent with no fallback is
 *   an explicit error.
 *
 * Anchor convention (matches `browser-glyph-rasterizer` + `glyph-atlas`
 * `addGlyphFromPlatform` / `emitGlyphQuads`):
 * - `bearingX` = x of the pen origin (baseline left end) INSIDE the returned
 *   bitmap; `baselineY` = y of the baseline INSIDE the bitmap.
 * - `ctx.fillText(text, bearingX, baselineY)` draws the glyph at that anchor,
 *   and `quad.x + raster.bearingX === penScreenX`,
 *   `quad.y + raster.baselineY === baselineScreenY` holds for the atlas.
 * - The ink box is contained in [padding, width-padding] x [padding, height-padding]
 *   with padding on all four sides; `inkLeft = -actualBoundingBoxLeft` is the
 *   LSB relative to the pen origin (positive rightwards) and is exported as an
 *   informational field only.
 * - `advance`/`advancePx` are intentionally NOT returned here: glyph-atlas
 *   prefers raster.advancePx over the shaper metricsProvider, and wx canvas
 *   measureText advances are not the canonical shaper metrics (docs/07 §7.3).
 * - `key` is intentionally not returned either, so glyph-atlas keeps its
 *   provisional key (including font.keyPrefix/cacheKey) instead of being
 *   overridden by a wx-family-derived key.
 *
 * Pixel readback uses ctx.getImageData to extract the alpha channel (and, with
 * `options.includeAlphaData === true`, copies the raw RGBA Uint8ClampedArray to
 * `alphaData`). The canvas is resized (width/height) before drawing, which
 * resets 2D context state, so context/font state is re-applied after resize.
 */

export const WX_GLYPH_RASTER_EVIDENCE_LAYER = 'L1-static-host-shim';
export const DEFAULT_GLYPH_PADDING = 2;
export const MAX_GLYPH_CELL = 4096;
export const WX_GLYPH_FONT_DIR_NAME = '__audit_fonts';

export const WX_GLYPH_ERROR_CODES = Object.freeze({
  INVALID_FAMILY: 'WX_GLYPH_INVALID_FAMILY',
  INVALID_BYTES: 'WX_GLYPH_INVALID_FONT_BYTES',
  EMPTY_BYTES: 'WX_GLYPH_EMPTY_FONT_BYTES',
  FS_UNAVAILABLE: 'WX_GLYPH_FS_UNAVAILABLE',
  WRITE_FAILED: 'WX_GLYPH_FONT_WRITE_FAILED',
  LOADFONT_UNAVAILABLE: 'WX_GLYPH_LOADFONT_UNAVAILABLE',
  LOADFONT_FAILED: 'WX_GLYPH_LOADFONT_FAILED',
  INVALID_CODE_POINT: 'WX_GLYPH_INVALID_CODE_POINT',
  INVALID_FONT: 'WX_GLYPH_INVALID_FONT',
  CANVAS_UNAVAILABLE: 'WX_GLYPH_CANVAS_UNAVAILABLE',
  CONTEXT_UNAVAILABLE: 'WX_GLYPH_CONTEXT_UNAVAILABLE',
  INVALID_MEASURE: 'WX_GLYPH_INVALID_MEASURE',
  INVALID_PIXELS: 'WX_GLYPH_INVALID_PIXELS',
  GLYPH_TOO_LARGE: 'WX_GLYPH_TOO_LARGE',
});

export class WxGlyphRasterError extends Error {
  constructor(message, code, cause) {
    super(message);
    this.name = 'WxGlyphRasterError';
    this.code = code || 'WX_GLYPH_ERROR';
    this.errCode = this.code;
    if (cause !== undefined) this.cause = cause;
  }
}

const wxStates = new WeakMap();
const canvasByFactory = new WeakMap();
const canvasByWx = new WeakMap();

function getWxState(wx) {
  if (!wx || (typeof wx !== 'object' && typeof wx !== 'function')) return null;
  let state = wxStates.get(wx);
  if (!state) {
    state = { fonts: new Map(), inflight: new Map() };
    wxStates.set(wx, state);
  }
  return state;
}

function describeError(err) {
  if (err && typeof err === 'object') {
    if (typeof err.message === 'string' && err.message.length > 0) return err.message;
    if (typeof err.errMsg === 'string' && err.errMsg.length > 0) return err.errMsg;
  }
  if (typeof err === 'string' && err.length > 0) return err;
  return String(err);
}

function isAlreadyExistsError(err) {
  if (!err || typeof err !== 'object') return false;
  const code = err.errCode !== undefined ? err.errCode : err.code;
  if (code === 'WX_SHIM_DIR_EXISTS' || code === 'EEXIST') return true;
  const msg = `${typeof err.message === 'string' ? err.message : ''} ${typeof err.errMsg === 'string' ? err.errMsg : ''}`.toLowerCase();
  return msg.includes('already exists') || msg.includes('file exists');
}

/**
 * Pure-JS FNV-1a 32-bit hash as 8 lowercase hex chars.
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
 * Deterministic filename-safe family segment (`Noto Sans SC` -> `Noto_Sans_SC`).
 * @param {string} family
 * @returns {string}
 */
export function sanitizeFontFamilyForFile(family) {
  let s = String(family).trim().replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  if (s.length > 48) s = s.slice(0, 48);
  return s || 'font';
}

function isDetachedBuffer(buffer) {
  try {
    new DataView(buffer, 0, 0);
    return false;
  } catch {
    return true;
  }
}

function normalizeFontBytes(bytes) {
  if (bytes instanceof Uint8Array) {
    if (isDetachedBuffer(bytes.buffer)) {
      throw new TypeError('loadWxFontBytes: bytes buffer is detached');
    }
    return bytes;
  }
  if (bytes instanceof ArrayBuffer
    || (bytes !== null && typeof bytes === 'object' && Object.prototype.toString.call(bytes) === '[object ArrayBuffer]')) {
    if (isDetachedBuffer(bytes)) {
      throw new TypeError('loadWxFontBytes: bytes buffer is detached');
    }
    return new Uint8Array(bytes);
  }
  if (ArrayBuffer.isView(bytes)) {
    if (isDetachedBuffer(bytes.buffer)) {
      throw new TypeError('loadWxFontBytes: bytes buffer is detached');
    }
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  throw new TypeError('loadWxFontBytes: bytes must be a Uint8Array, ArrayBuffer or ArrayBufferView');
}

function normalizeRegisteredFamilyValue(value) {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  if (value && typeof value === 'object') {
    for (const key of ['registeredFamily', 'wxFamily', 'family']) {
      const v = value[key];
      if (typeof v === 'string' && v.trim().length > 0) return v.trim();
    }
  }
  return null;
}

/**
 * Resolve the wx-registered family string for a requested family (or null when
 * the requested family was not registered through loadWxFontBytes).
 * Lookup order: options.fontRegistry -> per-wx state -> options.registeredFamily.
 * @returns {string|null}
 */
export function resolveWxRegisteredFamily(wx, family, options = {}) {
  if (typeof family !== 'string' || family.trim().length === 0) return null;
  const name = family.trim();
  const opts = options && typeof options === 'object' ? options : {};
  const reg = opts.fontRegistry;
  if (reg && typeof reg.get === 'function') {
    try {
      const hit = normalizeRegisteredFamilyValue(reg.get(name));
      if (hit) return hit;
    } catch {
      // Hostile/injected map getter: fall through to per-wx state.
    }
  }
  const state = getWxState(wx);
  if (state) {
    const entry = state.fonts.get(name);
    if (entry && typeof entry.registeredFamily === 'string' && entry.registeredFamily.length > 0) {
      return entry.registeredFamily;
    }
  }
  if (typeof opts.registeredFamily === 'string' && opts.registeredFamily.trim().length > 0) {
    return opts.registeredFamily.trim();
  }
  return null;
}

function resolveFontBaseDir(wx, options) {
  if (options && typeof options.userDataPath === 'string' && options.userDataPath.length > 0) {
    return options.userDataPath;
  }
  const env = wx && wx.env;
  if (env && typeof env.USER_DATA_PATH === 'string' && env.USER_DATA_PATH.length > 0) {
    return env.USER_DATA_PATH;
  }
  if (wx && typeof wx.USER_DATA_PATH === 'string' && wx.USER_DATA_PATH.length > 0) {
    return wx.USER_DATA_PATH;
  }
  return 'tmp';
}

function ensureDirectory(fs, dir) {
  try {
    if (typeof fs.mkdirSync === 'function') {
      fs.mkdirSync(dir, true);
      return;
    }
    if (typeof fs.mkdir === 'function') {
      try {
        fs.mkdir({ dirPath: dir, recursive: true, success() {}, fail() {} });
      } catch {
        // async mkdir failure surfaces through the write below.
      }
    }
  } catch (err) {
    if (!isAlreadyExistsError(err)) {
      // Non-exists mkdir errors surface through the write call (clean failure).
    }
  }
}

function writeBytesToFs(fs, filePath, bytes) {
  // wx FileSystemManager.writeFile(Sync) accepts string | ArrayBuffer; hand it
  // a fresh exact-size ArrayBuffer so subview byteOffset/byteLength are honored.
  const data = bytes.slice().buffer;
  if (typeof fs.writeFileSync === 'function') {
    fs.writeFileSync(filePath, data);
    return null;
  }
  if (typeof fs.writeFile === 'function') {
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
  throw new Error('FileSystemManager.writeFileSync/writeFile is unavailable');
}

function recordFontRegistration(wx, familyName, entry, options) {
  const state = getWxState(wx);
  if (state) state.fonts.set(familyName, entry);
  const reg = options && options.fontRegistry;
  if (reg && typeof reg.set === 'function') {
    try {
      reg.set(familyName, entry.registeredFamily);
      if (entry.registeredFamily !== familyName) reg.set(entry.registeredFamily, entry.registeredFamily);
    } catch {
      // Injected registry is caller-owned; ignore hostile set failures.
    }
  }
}

/**
 * Materialize font bytes under USER_DATA_PATH and register them through wx.loadFont.
 * @param {object} wx
 * @param {string} family
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} bytes
 * @param {object} [options]
 * @returns {Promise<{ family: string }>}
 */
export async function loadWxFontBytes(wx, family, bytes, options = {}) {
  if (!wx || typeof wx !== 'object') {
    throw new TypeError('loadWxFontBytes: wx host object is required');
  }
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('loadWxFontBytes: options must be a plain object');
  }
  if (typeof family !== 'string' || family.trim().length === 0) {
    throw new TypeError('loadWxFontBytes: family must be a non-empty string');
  }
  const familyName = family.trim();
  const view = normalizeFontBytes(bytes);
  if (view.byteLength === 0) {
    throw new WxGlyphRasterError('loadWxFontBytes: font bytes must be non-empty', WX_GLYPH_ERROR_CODES.EMPTY_BYTES);
  }
  // Copy once: hash and written payload must stay consistent even if the caller
  // mutates its buffer while an async writeFile is in flight.
  const fontBytes = new Uint8Array(view.byteLength);
  fontBytes.set(view);
  const hash = fnv1aHex(fontBytes);
  const baseDir = String(resolveFontBaseDir(wx, options)).replace(/\/+$/, '');
  const dir = `${baseDir}/${WX_GLYPH_FONT_DIR_NAME}`;
  const filePath = `${dir}/${sanitizeFontFamilyForFile(familyName)}-${hash}.ttf`;

  const state = getWxState(wx);
  const existing = state.fonts.get(familyName);
  if (existing && existing.hash === hash && existing.filePath === filePath
    && typeof existing.registeredFamily === 'string' && existing.registeredFamily.length > 0) {
    return Object.freeze({ family: existing.registeredFamily });
  }
  const inflightKey = `${familyName}\u0000${hash}\u0000${filePath}`;
  const pending = state.inflight.get(inflightKey);
  if (pending) return pending;

  const work = (async () => {
    let fs = null;
    if (typeof wx.getFileSystemManager === 'function') {
      try { fs = wx.getFileSystemManager(); } catch { fs = null; }
    }
    if (!fs || (typeof fs.writeFileSync !== 'function' && typeof fs.writeFile !== 'function')) {
      throw new WxGlyphRasterError(
        `loadWxFontBytes: wx.getFileSystemManager() writeFileSync/writeFile is unavailable; cannot materialize font "${familyName}" for wx.loadFont`,
        WX_GLYPH_ERROR_CODES.FS_UNAVAILABLE,
      );
    }
    try {
      ensureDirectory(fs, dir);
      const maybePromise = writeBytesToFs(fs, filePath, fontBytes);
      if (maybePromise && typeof maybePromise.then === 'function') await maybePromise;
    } catch (err) {
      throw new WxGlyphRasterError(
        `loadWxFontBytes: failed to write font file ${filePath}: ${describeError(err)}`,
        WX_GLYPH_ERROR_CODES.WRITE_FAILED,
        err,
      );
    }
    const fallbackFamily = typeof options.registeredFamily === 'string' && options.registeredFamily.trim().length > 0
      ? options.registeredFamily.trim()
      : null;
    if (typeof wx.loadFont !== 'function') {
      if (fallbackFamily) {
        recordFontRegistration(wx, familyName, { hash, filePath, registeredFamily: fallbackFamily }, options);
        return Object.freeze({ family: fallbackFamily });
      }
      throw new WxGlyphRasterError(
        'loadWxFontBytes: wx.loadFont is unavailable on this wx host',
        WX_GLYPH_ERROR_CODES.LOADFONT_UNAVAILABLE,
      );
    }
    let returned;
    try {
      returned = wx.loadFont(filePath);
    } catch (err) {
      throw new WxGlyphRasterError(
        `loadWxFontBytes: wx.loadFont threw for ${filePath}: ${describeError(err)}`,
        WX_GLYPH_ERROR_CODES.LOADFONT_FAILED,
        err,
      );
    }
    let registeredFamily;
    if (typeof returned === 'string' && returned.trim().length > 0) {
      registeredFamily = returned.trim();
    } else if (fallbackFamily) {
      registeredFamily = fallbackFamily;
    } else {
      registeredFamily = familyName;
    }
    recordFontRegistration(wx, familyName, { hash, filePath, registeredFamily }, options);
    return Object.freeze({ family: registeredFamily });
  })();

  state.inflight.set(inflightKey, work);
  try {
    return await work;
  } finally {
    state.inflight.delete(inflightKey);
  }
}

function normalizeFontDescriptor(font) {
  if (!font || typeof font !== 'object' || Array.isArray(font)) {
    throw new TypeError('WxGlyphRaster.rasterizeGlyph: font descriptor object required');
  }
  let familyText;
  let weightRaw;
  let styleRaw;
  let sizePx;
  try {
    familyText = font.family;
    weightRaw = font.weight;
    styleRaw = font.style;
    sizePx = font.sizePx;
  } catch {
    throw new TypeError('WxGlyphRaster.rasterizeGlyph: font.family must be a non-empty string');
  }
  const family = typeof familyText === 'string' ? familyText.trim() : '';
  if (!family) {
    throw new TypeError('WxGlyphRaster.rasterizeGlyph: font.family must be a non-empty string');
  }
  let weight = 400;
  if (weightRaw !== undefined) {
    if (typeof weightRaw !== 'number' || !Number.isFinite(weightRaw) || weightRaw <= 0) {
      throw new TypeError('WxGlyphRaster.rasterizeGlyph: font.weight must be a positive finite number');
    }
    weight = weightRaw;
  }
  let style = 'normal';
  if (styleRaw !== undefined) {
    if (typeof styleRaw !== 'string') {
      throw new TypeError('WxGlyphRaster.rasterizeGlyph: font.style must be a non-empty string');
    }
    style = styleRaw.trim();
    if (!style) {
      throw new TypeError('WxGlyphRaster.rasterizeGlyph: font.style must be a non-empty string');
    }
  }
  if (typeof sizePx !== 'number' || !Number.isFinite(sizePx) || sizePx <= 0) {
    throw new RangeError('WxGlyphRaster.rasterizeGlyph: font.sizePx must be a positive finite number');
  }
  return { family, weight, style, sizePx };
}

function quoteFamily(family) {
  const escaped = String(family)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
  return `"${escaped}"`;
}

/**
 * Build the Canvas 2D font shorthand for a glyph descriptor, substituting the
 * wx-registered family when the requested family was registered via loadWxFontBytes.
 * @param {object} font { family, weight?, style?, sizePx }
 * @param {{ wx?: object, fontRegistry?: object, registeredFamily?: string }} [options]
 * @returns {string}
 */
export function buildWxGlyphFontString(font, options = {}) {
  const descriptor = normalizeFontDescriptor(font);
  const opts = options && typeof options === 'object' ? options : {};
  let mapped = null;
  if (typeof opts.registeredFamily === 'string' && opts.registeredFamily.trim().length > 0) {
    mapped = opts.registeredFamily.trim();
  } else {
    mapped = resolveWxRegisteredFamily(opts.wx, descriptor.family, opts);
  }
  const cssFamily = mapped || descriptor.family;
  return `${descriptor.style} ${descriptor.weight} ${descriptor.sizePx}px ${quoteFamily(cssFamily)}`;
}

function normalizePadding(raw) {
  if (raw === undefined) return DEFAULT_GLYPH_PADDING;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
    throw new TypeError('WxGlyphRaster.rasterizeGlyph: padding must be a non-negative integer');
  }
  return raw;
}

function resolveGlyphCanvas(wx, canvasFactory, options) {
  const reuse = options.reuseCanvas !== false;
  if (options.canvas !== undefined) {
    if (!options.canvas || typeof options.canvas !== 'object') {
      throw new WxGlyphRasterError('WxGlyphRaster.rasterizeGlyph: options.canvas must be a canvas object', WX_GLYPH_ERROR_CODES.CANVAS_UNAVAILABLE);
    }
    return options.canvas;
  }
  if (typeof canvasFactory === 'function') {
    let canvas = reuse ? canvasByFactory.get(canvasFactory) : undefined;
    if (!canvas) {
      try {
        canvas = canvasFactory();
      } catch (err) {
        throw new WxGlyphRasterError(
          `WxGlyphRaster.rasterizeGlyph: canvasFactory() threw: ${describeError(err)}`,
          WX_GLYPH_ERROR_CODES.CANVAS_UNAVAILABLE,
          err,
        );
      }
      if (!canvas || typeof canvas !== 'object') {
        throw new WxGlyphRasterError('WxGlyphRaster.rasterizeGlyph: canvasFactory() returned no canvas object', WX_GLYPH_ERROR_CODES.CANVAS_UNAVAILABLE);
      }
      if (reuse) canvasByFactory.set(canvasFactory, canvas);
    }
    return canvas;
  }
  if (wx && typeof wx.createCanvas === 'function') {
    let canvas = reuse ? canvasByWx.get(wx) : undefined;
    if (!canvas) {
      try {
        canvas = wx.createCanvas();
      } catch (err) {
        throw new WxGlyphRasterError(
          `WxGlyphRaster.rasterizeGlyph: wx.createCanvas() threw: ${describeError(err)}`,
          WX_GLYPH_ERROR_CODES.CANVAS_UNAVAILABLE,
          err,
        );
      }
      if (!canvas || typeof canvas !== 'object') {
        throw new WxGlyphRasterError('WxGlyphRaster.rasterizeGlyph: wx.createCanvas() returned no canvas object', WX_GLYPH_ERROR_CODES.CANVAS_UNAVAILABLE);
      }
      if (reuse) canvasByWx.set(wx, canvas);
    }
    return canvas;
  }
  throw new WxGlyphRasterError(
    'WxGlyphRaster.rasterizeGlyph: canvasFactory or wx.createCanvas is required',
    WX_GLYPH_ERROR_CODES.CANVAS_UNAVAILABLE,
  );
}

function safeNumberFrom(source, key) {
  if (!source || typeof source !== 'object') return null;
  try {
    const value = source[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

function firstFiniteNumber(candidates) {
  for (const [source, key] of candidates) {
    const value = safeNumberFrom(source, key);
    if (value !== null) return value;
  }
  return null;
}

/**
 * Rasterize one glyph for the WeChat AirHostPlatform.
 * @param {object|null} wx wx host object (used for family registry + wx.createCanvas fallback)
 * @param {Function|null} canvasFactory () => canvas-like object
 * @param {number} codePoint
 * @param {{ family: string, weight?: number, style?: string, sizePx: number }} font
 * @param {object} [options]
 * @returns {{ width: number, height: number, bearingX: number, baselineY: number, source: object, data: Uint8Array }}
 */
export function rasterizeWxGlyph(wx, canvasFactory, codePoint, font, options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('WxGlyphRaster.rasterizeGlyph: options must be a plain object');
  }
  if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
    throw new RangeError(`WxGlyphRaster.rasterizeGlyph: invalid codePoint ${String(codePoint)}`);
  }
  const descriptor = normalizeFontDescriptor(font);
  const padding = normalizePadding(options.padding);
  const canvas = resolveGlyphCanvas(wx, canvasFactory, options);
  if (typeof canvas.getContext !== 'function') {
    throw new WxGlyphRasterError('WxGlyphRaster.rasterizeGlyph: glyph canvas has no getContext()', WX_GLYPH_ERROR_CODES.CANVAS_UNAVAILABLE);
  }
  let ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new WxGlyphRasterError('WxGlyphRaster.rasterizeGlyph: 2D context unavailable on wx canvas', WX_GLYPH_ERROR_CODES.CONTEXT_UNAVAILABLE);
  }
  const effectiveFamily = resolveWxRegisteredFamily(wx, descriptor.family, options) || descriptor.family;
  const fontString = `${descriptor.style} ${descriptor.weight} ${descriptor.sizePx}px ${quoteFamily(effectiveFamily)}`;

  ctx.font = fontString;
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  const text = String.fromCodePoint(codePoint);
  let metrics;
  try {
    metrics = ctx.measureText(text);
  } catch (err) {
    throw new WxGlyphRasterError(
      `WxGlyphRaster.rasterizeGlyph: measureText threw for U+${codePoint.toString(16).toUpperCase()}: ${describeError(err)}`,
      WX_GLYPH_ERROR_CODES.INVALID_MEASURE,
      err,
    );
  }
  if (!metrics || typeof metrics !== 'object') {
    throw new WxGlyphRasterError('WxGlyphRaster.rasterizeGlyph: measureText returned no metrics object', WX_GLYPH_ERROR_CODES.INVALID_MEASURE);
  }
  const measureWidth = safeNumberFrom(metrics, 'width');
  if (measureWidth === null || measureWidth < 0) {
    let rawWidth;
    try { rawWidth = metrics.width; } catch { rawWidth = '<throwing getter>'; }
    throw new WxGlyphRasterError(
      `WxGlyphRaster.rasterizeGlyph: measureText returned non-finite width ${String(rawWidth)} for U+${codePoint.toString(16).toUpperCase()} (refusing to fabricate a glyph advance)`,
      WX_GLYPH_ERROR_CODES.INVALID_MEASURE,
    );
  }
  const extraMetrics = options.metrics && typeof options.metrics === 'object' ? options.metrics : {};
  const actualLeft = firstFiniteNumber([
    [metrics, 'actualBoundingBoxLeft'],
    [extraMetrics, 'actualBoundingBoxLeft'],
    [extraMetrics, 'left'],
  ]);
  const actualRight = firstFiniteNumber([
    [metrics, 'actualBoundingBoxRight'],
    [extraMetrics, 'actualBoundingBoxRight'],
    [extraMetrics, 'right'],
  ]);
  const actualAscent = firstFiniteNumber([
    [metrics, 'actualBoundingBoxAscent'],
    [metrics, 'fontBoundingBoxAscent'],
    [extraMetrics, 'ascent'],
    [extraMetrics, 'ascentPx'],
    [extraMetrics, 'actualBoundingBoxAscent'],
  ]);
  const actualDescent = firstFiniteNumber([
    [metrics, 'actualBoundingBoxDescent'],
    [metrics, 'fontBoundingBoxDescent'],
    [extraMetrics, 'descent'],
    [extraMetrics, 'descentPx'],
    [extraMetrics, 'actualBoundingBoxDescent'],
  ]);
  if (actualAscent === null) {
    throw new WxGlyphRasterError(
      'WxGlyphRaster.rasterizeGlyph: measureText returned no actualBoundingBoxAscent/fontBoundingBoxAscent and options.metrics.ascent was not provided (refusing to fabricate glyph ascent)',
      WX_GLYPH_ERROR_CODES.INVALID_MEASURE,
    );
  }
  // Ink box relative to the pen origin: actualBoundingBoxLeft is the distance
  // the ink extends LEFT of the alignment point (pen origin), Right/Ascent/Descent
  // are positive rightwards/upwards/downwards.
  const left = actualLeft === null ? 0 : actualLeft;
  const right = actualRight === null ? Math.max(measureWidth, 0) : actualRight;
  const ascent = actualAscent;
  const descent = actualDescent === null ? 0 : actualDescent;
  const leftExtent = Math.max(0, left);
  const rightExtent = Math.max(0, right);
  const topExtent = Math.max(0, ascent);
  const bottomExtent = Math.max(0, descent);
  // Sub-1e-6 epsilon keeps float representation noise (e.g. 19.2 + 4.8 = 24.000000000000004)
  // from inflating an exact integer cell by a whole pixel; real fractional metrics still round up.
  const width = Math.max(1, Math.ceil(leftExtent + rightExtent + padding * 2 - 1e-6));
  const height = Math.max(1, Math.ceil(topExtent + bottomExtent + padding * 2 - 1e-6));
  if (!Number.isSafeInteger(width) || width > MAX_GLYPH_CELL
    || !Number.isSafeInteger(height) || height > MAX_GLYPH_CELL) {
    throw new RangeError('WxGlyphRaster.rasterizeGlyph: font.sizePx exceeds the maximum glyph canvas size');
  }
  // Pen anchor (baseline left end) inside the bitmap; fillText draws there so
  // ink keeps `padding` px on every side (see header anchor convention).
  const bearingX = padding + leftExtent;
  const baselineY = padding + topExtent;

  // Resizing the canvas resets 2D context state (and platform/wx ShimCanvas
  // gives a fresh context object after a size write): re-acquire the context and
  // re-apply font/text state AFTER setting width/height.
  canvas.width = width;
  canvas.height = height;
  if (typeof canvas.getContext === 'function') {
    const fresh = canvas.getContext('2d');
    if (fresh) ctx = fresh;
  }
  if (!ctx || typeof ctx.fillText !== 'function') {
    throw new WxGlyphRasterError('WxGlyphRaster.rasterizeGlyph: 2D context unavailable on resized wx canvas', WX_GLYPH_ERROR_CODES.CONTEXT_UNAVAILABLE);
  }
  ctx.font = fontString;
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  ctx.fillStyle = typeof options.color === 'string' && options.color.length > 0 ? options.color : '#ffffff';
  if (typeof ctx.clearRect === 'function') ctx.clearRect(0, 0, width, height);
  ctx.fillText(text, bearingX, baselineY);

  if (typeof ctx.getImageData !== 'function') {
    throw new WxGlyphRasterError('WxGlyphRaster.rasterizeGlyph: 2D context lacks getImageData (alpha bitmap required)', WX_GLYPH_ERROR_CODES.INVALID_PIXELS);
  }
  let imageData;
  try {
    imageData = ctx.getImageData(0, 0, width, height);
  } catch (err) {
    throw new WxGlyphRasterError(
      `WxGlyphRaster.rasterizeGlyph: getImageData failed: ${describeError(err)}`,
      WX_GLYPH_ERROR_CODES.INVALID_PIXELS,
      err,
    );
  }
  const isByteView = imageData && typeof imageData === 'object'
    && (imageData.data instanceof Uint8Array || imageData.data instanceof Uint8ClampedArray);
  const expectedBytes = width * height * 4;
  const hasWidth = imageData && typeof imageData === 'object' && imageData.width !== undefined;
  const hasHeight = imageData && typeof imageData === 'object' && imageData.height !== undefined;
  const dimsMatch = hasWidth && hasHeight
    ? imageData.width === width && imageData.height === height
    : !hasWidth && !hasHeight && isByteView && imageData.data.length === expectedBytes;
  if (!imageData || typeof imageData !== 'object'
    || !dimsMatch
    || !isByteView
    || (!hasWidth && !hasHeight ? imageData.data.length !== expectedBytes : imageData.data.length < expectedBytes)) {
    throw new WxGlyphRasterError('WxGlyphRaster.rasterizeGlyph: getImageData returned invalid pixel buffer', WX_GLYPH_ERROR_CODES.INVALID_PIXELS);
  }
  const data = new Uint8Array(width * height);
  const rgba = imageData.data;
  for (let i = 0, n = width * height; i < n; i += 1) {
    data[i] = rgba[i * 4 + 3];
  }
  const glyph = {
    codePoint,
    family: descriptor.family,
    wxFamily: effectiveFamily,
    weight: descriptor.weight,
    style: descriptor.style,
    sizePx: descriptor.sizePx,
    font: fontString,
    width,
    height,
    bearingX,
    baselineY,
    padding,
    measureWidth: measureWidth === 0 ? 0 : measureWidth,
    inkLeft: left === 0 ? 0 : -left,
    inkRight: right === 0 ? 0 : right,
    ascent,
    descent,
    data,
    source: canvas,
    canvas,
  };
  if (options.includeAlphaData === true) {
    const alphaData = new Uint8ClampedArray(expectedBytes);
    alphaData.set(rgba.subarray(0, expectedBytes));
    glyph.alphaData = alphaData;
  }
  return Object.freeze(glyph);
}
