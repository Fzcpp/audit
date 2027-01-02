/**
 * 浏览器字形栅格化器：只负责「字体注册 + 离屏 canvas 2D 栅格化 + alpha 提取 + 缓存」，
 * 不做文字度量 / 排版（度量归 FontShaper）。零 Node 内置模块导入、零 DOM 全局标识符：
 * 所有浏览器能力（FontFace、document.fonts、离屏 canvas 工厂 / document.createElement）
 * 一律经注入的 env 访问；栅格化 canvas 绝不插入 DOM。真实文档解析顺序：
 * `env.realDocument` → `env.document`（browser-host 用 `env.document`，故二者等价接受；
 * realDocument 优先以保持既有行为逐字节不变）。wx 画布后端顺序为优先
 * `wx.createOffscreenCanvas()`（M619，避免误取 `wx.createCanvas()` 的首次
 * 屏幕画布，见 platform/wx/wx-env.mjs）；其不存在时才用 `wx.createCanvas()`，
 * 此时当前调用方均先经 getWebGL2Context() 取过屏幕画布，隔离栅格化安全；
 * 独立使用本栅格化器且宿主无 createOffscreenCanvas 时须留意此顺序。
 * `env.createCanvas()` 腿（M648）：若其返回的 canvas 自报屏幕身份
 * （`kind === 'screen'` 或 `_isScreen === true`，即 platform/wx ShimCanvas
 * 形态）且 `wx.createOffscreenCanvas` 可用，则丢弃该屏幕画布改走 offscreen
 * 腿——屏幕画布不得被当作字形栅格面改尺寸/绘字。未自报身份的 env 工厂
 * 结果按既有顺序原样采用（浏览器注入工厂不受影响）。
 * ADR-037 零容错：Canvas 2D measureText/绘制/读回或宿主 getter 抛错时绝不吞错、
 * 绝不降级为地板度量或空白字形位图；所有失败一律以带 cause 的 typed error
 * fail-closed 抛出且不写入缓存。
 *
 * 位图约定：
 * - 每个字形位图水平方向为 ceil(sizePx) + 两侧 padding：width = ceil(sizePx) + 2 * padding；
 *   垂直方向按真实字形度量留白：基线上方 ascentRoom，下方 descentRoom（至少
 *   ceil(sizePx * 0.25)，且始终比 measureText 量到的降部多留 >= 1px 安全边），
 *   height = ascentRoom + descentRoom；因而降部字形（拉丁 g/y、CJK 降笔）不会被画布底边硬裁切；
 * - 文本绘制原点（字形基线左端）位于位图内 (bearingX, baselineY) = (padding, ascentRoom)；
 *   fillText 严格画在该锚点，返回的 bearingX/baselineY 即 glyph-atlas addGlyphFromPlatform
 *   的 pen 锚点（quad.x = penX - bearingX，quad.y = baselineScreenY - baselineY），
 *   所以改变垂直留白不移动字形在屏幕上的落点；
 * - 返回 data 为 width*height 的 alpha 通道（Uint8Array，每像素 1 字节，0..255）；
 * - 返回 source 为该离屏 canvas（可上传 WebGL 纹理的位图源，满足 platform-contract）。
 */

export const DEFAULT_GLYPH_PADDING = 2;
// Baseline 下方最小降部留白（相对 sizePx 的比例）：即使字体度量报 0 降部
// （数字、CJK 方框字），也预留安全区避免贴底裁切。
export const MIN_GLYPH_DESCENT_RATIO = 0.25;
// measureText 实测 ascent/descent 的钳制上限（相对 sizePx）：敌意/异常度量
// 不得把画布尺寸放大到多 GB 分配。
export const MAX_GLYPH_METRIC_RATIO = 1.4;

// Canvas backing-store ceiling used as a fail-closed bound on the glyph cell
// (width is ceil(sizePx) + 2*padding; height is the metrics-driven vertical
// cell below). Real fonts never approach this; the bound only stops absurd
// sizePx values from turning into multi-gigabyte allocations.
const MAX_GLYPH_CELL = 4096;
const VERTICAL_METRIC_CACHE_LIMIT = 128;

function normalizeFontDescriptor(font) {
  if (!font || typeof font !== 'object') {
    throw new TypeError('GlyphRasterizer.rasterizeGlyph: font descriptor object required');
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
  } catch (err) {
    throw new TypeError('GlyphRasterizer.rasterizeGlyph: font.family must be a non-empty string', { cause: err });
  }
  if (Array.isArray(font)) {
    throw new TypeError('GlyphRasterizer.rasterizeGlyph: font descriptor object required');
  }
  const family = typeof familyText === 'string' ? familyText.trim() : '';
  if (!family) {
    throw new TypeError('GlyphRasterizer.rasterizeGlyph: font.family must be a non-empty string');
  }
  let weight = 400;
  if (weightRaw !== undefined) {
    if (typeof weightRaw !== 'number' || !Number.isFinite(weightRaw) || weightRaw <= 0) {
      throw new TypeError('GlyphRasterizer.rasterizeGlyph: font.weight must be a positive finite number');
    }
    weight = weightRaw;
  }
  let style = 'normal';
  if (styleRaw !== undefined) {
    if (typeof styleRaw !== 'string') {
      throw new TypeError('GlyphRasterizer.rasterizeGlyph: font.style must be a non-empty string');
    }
    style = styleRaw.trim();
    if (!style) {
      throw new TypeError('GlyphRasterizer.rasterizeGlyph: font.style must be a non-empty string');
    }
  }
  if (typeof sizePx !== 'number' || !Number.isFinite(sizePx) || sizePx <= 0) {
    throw new RangeError('GlyphRasterizer.rasterizeGlyph: font.sizePx must be a positive finite number');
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

export function buildGlyphFontString(font) {
  let descriptor;
  try {
    descriptor = normalizeFontDescriptor(font);
  } catch (err) {
    const message = err && typeof err.message === 'string'
      ? err.message.replace('GlyphRasterizer.rasterizeGlyph', 'GlyphRasterizer.buildGlyphFontString')
      : 'GlyphRasterizer.buildGlyphFontString: font descriptor object required';
    if (err instanceof RangeError) {
      throw new RangeError(message, { cause: err });
    }
    throw new TypeError(message, { cause: err });
  }
  const { family, weight, style, sizePx } = descriptor;
  return `${style} ${weight} ${sizePx}px ${quoteFamily(family)}`;
}

function readBoundedMetric(metrics, keys, limit) {
  for (const key of keys) {
    const raw = metrics[key];
    if (raw === undefined || raw === null) continue;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
      return raw > limit ? limit : raw;
    }
    throw new TypeError('GlyphRasterizer.rasterizeGlyph: measureText metric must be a non-negative finite number');
  }
  return 0;
}

// Metrics-driven vertical cell: reserve at least sizePx above the baseline
// (plus 1px safety beyond measured ink ascent) and at least
// ceil(sizePx * MIN_GLYPH_DESCENT_RATIO) below it (plus 1px safety beyond
// measured ink descent). Contexts without measureText use the floor; a
// throwing measureText or invalid metric values fail closed.
function measureVerticalCell(ctx, text, sizePx, verticalCache = null) {
  const useCache = verticalCache !== null
    && typeof verticalCache === 'object'
    && typeof verticalCache.get === 'function'
    && typeof verticalCache.has === 'function'
    && typeof verticalCache.set === 'function'
    && typeof verticalCache.keys === 'function'
    && typeof verticalCache.delete === 'function'
    && typeof sizePx === 'number'
    && Number.isFinite(sizePx);
  let cacheKey = '';
  if (useCache) {
    const rawFont = ctx.font;
    const currentFont = typeof rawFont === 'string' ? rawFont : String(rawFont ?? '');
    cacheKey = `${currentFont}\u0000${sizePx}\u0000${String(text)}`;
    const hit = verticalCache.get(cacheKey);
    if (hit !== undefined) {
      return { ascentRoom: hit.ascentRoom, descentRoom: hit.descentRoom };
    }
  }
  let metrics = null;
  if (ctx && typeof ctx.measureText === 'function') {
    let measured;
    try {
      measured = ctx.measureText(text);
    } catch (err) {
      throw new Error(`GlyphRasterizer: measureText failed: ${err && err.message ? err.message : String(err)}`, { cause: err });
    }
    if (!measured || typeof measured !== 'object') {
      throw new Error('GlyphRasterizer: measureText returned invalid metrics');
    }
    metrics = measured;
  }
  const limit = sizePx * MAX_GLYPH_METRIC_RATIO;
  const measuredAscent = metrics === null
    ? 0
    : readBoundedMetric(metrics, ['actualBoundingBoxAscent', 'fontBoundingBoxAscent'], limit);
  const measuredDescent = metrics === null
    ? 0
    : readBoundedMetric(metrics, ['actualBoundingBoxDescent', 'fontBoundingBoxDescent'], limit);
  const ascentRoom = Math.ceil(Math.max(sizePx, measuredAscent > 0 ? measuredAscent + 1 : 0));
  const descentRoom = Math.max(
    Math.ceil(sizePx * MIN_GLYPH_DESCENT_RATIO),
    Math.ceil(measuredDescent) + 1,
  );
  if (useCache && metrics !== null
    && Number.isFinite(ascentRoom) && Number.isFinite(descentRoom)) {
    if (!verticalCache.has(cacheKey) && verticalCache.size >= VERTICAL_METRIC_CACHE_LIMIT) {
      const oldestKey = verticalCache.keys().next().value;
      verticalCache.delete(oldestKey);
    }
    verticalCache.set(cacheKey, { ascentRoom, descentRoom });
  }
  return { ascentRoom, descentRoom };
}

function applyContextState(ctx, fontString) {
  if (ctx.font !== fontString) {
    ctx.font = fontString;
  }
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  ctx.fillStyle = '#000000';
}

const ARRAY_BUFFER_DETACHED_GETTER = typeof ArrayBuffer === 'function'
  && Object.prototype.hasOwnProperty.call(ArrayBuffer.prototype, 'detached')
  ? Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached').get
  : null;

function isDetachedBuffer(buffer) {
  if (ARRAY_BUFFER_DETACHED_GETTER !== null && buffer instanceof ArrayBuffer) {
    return Boolean(ARRAY_BUFFER_DETACHED_GETTER.call(buffer));
  }
  return false;
}

function validateFontBytes(bytes) {
  if (bytes instanceof ArrayBuffer) {
    if (isDetachedBuffer(bytes)) {
      throw new TypeError('GlyphRasterizer.loadFont: bytes must be a Uint8Array or ArrayBuffer');
    }
    return;
  }
  if (bytes instanceof Uint8Array) {
    if (isDetachedBuffer(bytes.buffer)) {
      throw new TypeError('GlyphRasterizer.loadFont: bytes must be a Uint8Array or ArrayBuffer');
    }
    return;
  }
  throw new TypeError('GlyphRasterizer.loadFont: bytes must be a Uint8Array or ArrayBuffer');
}

/**
 * @param {{ env: object, padding?: number }} options
 */
export function createGlyphRasterizer(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('createGlyphRasterizer requires an options object');
  }
  let env;
  try {
    env = options.env;
  } catch (err) {
    throw new TypeError('createGlyphRasterizer requires options.env', { cause: err });
  }
  if (!env || typeof env !== 'object' || Array.isArray(env)) {
    throw new TypeError('createGlyphRasterizer requires options.env');
  }
  let paddingRaw;
  try {
    paddingRaw = options.padding;
  } catch (err) {
    throw new TypeError('createGlyphRasterizer: padding must be a non-negative integer', { cause: err });
  }
  let padding = DEFAULT_GLYPH_PADDING;
  if (paddingRaw !== undefined) {
    if (!Number.isInteger(paddingRaw) || paddingRaw < 0) {
      throw new TypeError('createGlyphRasterizer: padding must be a non-negative integer');
    }
    padding = paddingRaw;
  }

  const cache = new Map();
  const verticalMetricCache = new Map();
  const families = new Set();
  let measureOnlyCtx = null;
  let measureInUse = false;
  const stats = {
    fontsLoaded: 0,
    rasterizeCalls: 0,
    cacheHits: 0,
    cacheMisses: 0,
    failures: 0,
  };

  function resolveRealDocument() {
    if (env.realDocument) return env.realDocument;
    if (env.document) return env.document;
    return null;
  }

  function createOffscreenCanvas(width, height) {
    let canvas;
    if (typeof env.offscreenCanvasFactory === 'function') {
      canvas = env.offscreenCanvasFactory(width, height);
    } else {
      const doc = resolveRealDocument();
      if (doc && typeof doc.createElement === 'function') {
        canvas = doc.createElement('canvas');
      } else if (typeof env.createCanvas === 'function') {
        canvas = env.createCanvas();
        // wx 宿主：env.createCanvas 若即 wx.createCanvas，首次调用返回屏幕
        // 画布。canvas 自报屏幕身份（ShimCanvas 的 kind/_isScreen）且有
        // offscreen 工厂时，丢弃该画布改走 offscreen 腿，避免改尺寸污染屏幕。
        const selfReportsScreen = canvas && typeof canvas === 'object'
          && (canvas.kind === 'screen' || canvas._isScreen === true);
        if (selfReportsScreen
          && env.wx && typeof env.wx === 'object' && typeof env.wx.createOffscreenCanvas === 'function') {
          canvas = env.wx.createOffscreenCanvas({ width, height });
        }
      } else if (env.wx && typeof env.wx === 'object' && typeof env.wx.createOffscreenCanvas === 'function') {
        canvas = env.wx.createOffscreenCanvas({ width, height });
      } else if (env.wx && typeof env.wx === 'object' && typeof env.wx.createCanvas === 'function') {
        canvas = env.wx.createCanvas();
      } else {
        throw new Error('GlyphRasterizer: no canvas backend (env.offscreenCanvasFactory or env.realDocument.createElement)');
      }
    }
    if (!canvas || typeof canvas !== 'object') {
      throw new Error('GlyphRasterizer: canvas backend returned null');
    }
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    return canvas;
  }

  async function loadFont(family, bytes) {
    if (typeof family !== 'string' || family.trim().length === 0) {
      stats.failures += 1;
      throw new TypeError('GlyphRasterizer.loadFont: family must be a non-empty string');
    }
    const familyName = family.trim();
    try {
      validateFontBytes(bytes);
    } catch (err) {
      stats.failures += 1;
      throw err;
    }
    let FontFaceCtor;
    try {
      FontFaceCtor = env.FontFace;
    } catch (err) {
      stats.failures += 1;
      throw new Error('GlyphRasterizer.loadFont: env.FontFace is required', { cause: err });
    }
    if (typeof FontFaceCtor !== 'function') {
      stats.failures += 1;
      throw new Error('GlyphRasterizer.loadFont: env.FontFace is required');
    }
    let fonts = null;
    try {
      const doc = resolveRealDocument();
      fonts = doc && doc.fonts;
    } catch (err) {
      stats.failures += 1;
      throw new Error('GlyphRasterizer.loadFont: env.realDocument.fonts.add is required', { cause: err });
    }
    if (!fonts || typeof fonts.add !== 'function') {
      stats.failures += 1;
      throw new Error('GlyphRasterizer.loadFont: env.realDocument.fonts.add is required');
    }
    let face;
    try {
      face = new FontFaceCtor(familyName, bytes);
    } catch (err) {
      stats.failures += 1;
      throw err;
    }
    try {
      if (typeof face.load === 'function') {
        await face.load();
      }
      fonts.add(face);
    } catch (err) {
      stats.failures += 1;
      throw err;
    }
    families.add(familyName);
    verticalMetricCache.clear();
    stats.fontsLoaded += 1;
    return Object.freeze({ family: familyName });
  }

  function rasterizeUncached(codePoint, descriptor, key, fontString) {
    const cell = Math.ceil(descriptor.sizePx);
    const width = cell + padding * 2;
    const baseHeight = cell + Math.max(Math.ceil(descriptor.sizePx * MIN_GLYPH_DESCENT_RATIO), 1);
    if (!Number.isSafeInteger(width) || width > MAX_GLYPH_CELL || !Number.isSafeInteger(baseHeight) || baseHeight > MAX_GLYPH_CELL) {
      throw new RangeError('GlyphRasterizer.rasterizeGlyph: font.sizePx exceeds the maximum glyph canvas size');
    }

    const text = String.fromCodePoint(codePoint);
    let ascentRoom;
    let descentRoom;
    if (!measureInUse) {
      if (measureOnlyCtx === null) {
        const mcanvas = createOffscreenCanvas(32, 32);
        if (typeof mcanvas.getContext !== 'function') {
          throw new Error('GlyphRasterizer: offscreen canvas has no getContext()');
        }
        const mctx = mcanvas.getContext('2d');
        if (!mctx) {
          throw new Error('GlyphRasterizer: 2D context unavailable on offscreen canvas');
        }
        measureOnlyCtx = mctx;
      }
      measureInUse = true;
      try {
        applyContextState(measureOnlyCtx, fontString);
        ({ ascentRoom, descentRoom } = measureVerticalCell(measureOnlyCtx, text, descriptor.sizePx, verticalMetricCache));
      } finally {
        measureInUse = false;
      }
    } else {
      const reentrantCanvas = createOffscreenCanvas(width, baseHeight);
      if (typeof reentrantCanvas.getContext !== 'function') {
        throw new Error('GlyphRasterizer: offscreen canvas has no getContext()');
      }
      const reentrantCtx = reentrantCanvas.getContext('2d');
      if (!reentrantCtx) {
        throw new Error('GlyphRasterizer: 2D context unavailable on offscreen canvas');
      }
      applyContextState(reentrantCtx, fontString);
      ({ ascentRoom, descentRoom } = measureVerticalCell(reentrantCtx, text, descriptor.sizePx, verticalMetricCache));
    }

    const height = ascentRoom + descentRoom;
    if (!Number.isSafeInteger(height) || height > MAX_GLYPH_CELL) {
      throw new RangeError('GlyphRasterizer.rasterizeGlyph: font.sizePx exceeds the maximum glyph canvas size');
    }
    const bearingX = padding;
    const baselineY = ascentRoom;

    const canvas = createOffscreenCanvas(width, height);
    if (typeof canvas.getContext !== 'function') {
      throw new Error('GlyphRasterizer: offscreen canvas has no getContext()');
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('GlyphRasterizer: 2D context unavailable on offscreen canvas');
    }

    applyContextState(ctx, fontString);
    if (typeof ctx.clearRect !== 'function') {
      throw new Error('GlyphRasterizer: clearRect is required on 2D context');
    }
    if (typeof ctx.fillText !== 'function') {
      throw new Error('GlyphRasterizer: fillText is required on 2D context');
    }
    ctx.clearRect(0, 0, width, height);
    ctx.fillText(text, bearingX, baselineY);

    if (typeof ctx.getImageData !== 'function') {
      throw new Error('GlyphRasterizer: getImageData returned invalid pixel buffer');
    }
    const imageData = ctx.getImageData(0, 0, width, height);
    const isByteView = imageData && typeof imageData === 'object'
      && (imageData.data instanceof Uint8Array || imageData.data instanceof Uint8ClampedArray);
    // ImageData.width/height are enforced whenever present; a minimal
    // payload that omits them (and is leniently accepted by the M586
    // canvas mock, return { data }) is accepted only with an exact
    // w*h*4 byte buffer — real canvas/wx readbacks carry correct dims.
    const expectedBytes = width * height * 4;
    const hasWidth = imageData && typeof imageData === 'object' && imageData.width !== undefined;
    const hasHeight = imageData && typeof imageData === 'object' && imageData.height !== undefined;
    const dimsMatch = hasWidth && hasHeight
      ? imageData.width === width && imageData.height === height
      : !hasWidth && !hasHeight && isByteView && imageData.data.length === expectedBytes;
    if (!imageData || typeof imageData !== 'object'
      || !dimsMatch
      || !isByteView
      || (!hasWidth && !hasHeight ? imageData.data.length !== expectedBytes
        : imageData.data.length < expectedBytes)
      || isDetachedBuffer(imageData.data.buffer)) {
      throw new Error('GlyphRasterizer: getImageData returned invalid pixel buffer');
    }
    const data = new Uint8Array(width * height);
    const rgba = imageData.data;
    for (let i = 0, n = width * height; i < n; i += 1) {
      data[i] = rgba[i * 4 + 3];
    }

    return Object.freeze({
      key,
      codePoint,
      family: descriptor.family,
      weight: descriptor.weight,
      style: descriptor.style,
      sizePx: descriptor.sizePx,
      font: fontString,
      width,
      height,
      bearingX,
      baselineY,
      padding,
      data,
      source: canvas,
      canvas,
    });
  }

  function rasterizeGlyph(codePoint, font) {
    stats.rasterizeCalls += 1;
    if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
      stats.failures += 1;
      throw new RangeError(`GlyphRasterizer.rasterizeGlyph: invalid codePoint ${String(codePoint)}`);
    }
    let descriptor;
    try {
      descriptor = normalizeFontDescriptor(font);
    } catch (err) {
      stats.failures += 1;
      throw err;
    }
    const key = `${descriptor.family}|${descriptor.weight}|${descriptor.style}|${descriptor.sizePx}|${codePoint}`;
    const cached = cache.get(key);
    if (cached) {
      stats.cacheHits += 1;
      return cached;
    }
    stats.cacheMisses += 1;
    const fontString = buildGlyphFontString(descriptor);
    try {
      const glyph = rasterizeUncached(codePoint, descriptor, key, fontString);
      cache.set(key, glyph);
      return glyph;
    } catch (err) {
      stats.failures += 1;
      throw err;
    }
  }

  function clearCache() {
    const size = cache.size;
    cache.clear();
    verticalMetricCache.clear();
    return size;
  }

  return {
    loadFont,
    rasterizeGlyph,
    clearCache,
    getCacheSize: () => cache.size,
    getStats: () => ({ ...stats, cacheSize: cache.size, families: [...families] }),
    hasFamily: (family) => families.has(family),
  };
}
