/**
 * 浏览器字形栅格化器：只负责「字体注册 + 离屏 canvas 2D 栅格化 + alpha 提取 + 缓存」，
 * 不做文字度量 / 排版（度量归 FontShaper）。零 Node 内置模块导入、零 DOM 全局标识符：
 * 所有浏览器能力（FontFace、document.fonts、离屏 canvas 工厂 / document.createElement）
 * 一律经注入的 env 访问；栅格化 canvas 绝不插入 DOM。真实文档解析回退链：
 * `env.realDocument` → `env.document`（browser-host 用 `env.document`，故二者等价接受；
 * realDocument 优先以保持既有行为逐字节不变）。wx 回退优先
 * `wx.createOffscreenCanvas()`（M619，避免误取 `wx.createCanvas()` 的首次
 * 屏幕画布，见 platform/wx/wx-env.mjs）；其不存在时才退 `wx.createCanvas()`，
 * 此时当前调用方均先经 getWebGL2Context() 取过屏幕画布，隔离栅格化安全；
 * 独立使用本栅格化器且宿主无 createOffscreenCanvas 时须留意此顺序。
 * `env.createCanvas()` 腿（M648）：若其返回的 canvas 自报屏幕身份
 * （`kind === 'screen'` 或 `_isScreen === true`，即 platform/wx ShimCanvas
 * 形态）且 `wx.createOffscreenCanvas` 可用，则丢弃该屏幕画布改走 offscreen
 * 腿——屏幕画布不得被当作字形栅格面改尺寸/绘字。未自报身份的 env 工厂
 * 结果按既有顺序原样采用（浏览器注入工厂不受影响）。
 *
 * 位图约定：
 * - 每个字形位图是正方形 cell + 四周 padding：width = height = ceil(sizePx) + 2 * padding；
 * - 文本绘制原点（字形基线左端）位于位图内 (bearingX, baselineY) = (padding, height - padding)；
 * - 返回 data 为 width*height 的 alpha 通道（Uint8Array，每像素 1 字节，0..255）；
 * - 返回 source 为该离屏 canvas（可上传 WebGL 纹理的位图源，满足 platform-contract）。
 */

export const DEFAULT_GLYPH_PADDING = 2;

function normalizeFontDescriptor(font) {
  if (!font || typeof font !== 'object') {
    throw new TypeError('GlyphRasterizer.rasterizeGlyph: font descriptor object required');
  }
  const family = typeof font.family === 'string' && font.family.length > 0 ? font.family : null;
  if (!family) {
    throw new TypeError('GlyphRasterizer.rasterizeGlyph: font.family must be a non-empty string');
  }
  const weightNum = Number(font.weight);
  const weight = Number.isFinite(weightNum) && weightNum > 0 ? weightNum : 400;
  const style = typeof font.style === 'string' && font.style.length > 0 ? font.style : 'normal';
  const sizePx = font.sizePx;
  if (typeof sizePx !== 'number' || !Number.isFinite(sizePx) || sizePx <= 0) {
    throw new RangeError('GlyphRasterizer.rasterizeGlyph: font.sizePx must be a positive finite number');
  }
  return { family, weight, style, sizePx };
}

function quoteFamily(family) {
  const escaped = String(family).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}"`;
}

export function buildGlyphFontString({ family, weight, style, sizePx }) {
  return `${style} ${weight} ${sizePx}px ${quoteFamily(family)}`;
}

/**
 * @param {{ env: object, padding?: number }} options
 */
export function createGlyphRasterizer(options = {}) {
  if (!options || typeof options !== 'object') {
    throw new TypeError('createGlyphRasterizer requires an options object');
  }
  const env = options.env;
  if (!env || typeof env !== 'object') {
    throw new TypeError('createGlyphRasterizer requires options.env');
  }
  const padding = Number.isInteger(options.padding) && options.padding >= 0
    ? options.padding
    : DEFAULT_GLYPH_PADDING;

  const cache = new Map();
  const families = new Set();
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
    if (typeof family !== 'string' || family.length === 0) {
      throw new TypeError('GlyphRasterizer.loadFont: family must be a non-empty string');
    }
    if (!(bytes instanceof Uint8Array) && !(bytes instanceof ArrayBuffer)) {
      throw new TypeError('GlyphRasterizer.loadFont: bytes must be a Uint8Array or ArrayBuffer');
    }
    const FontFaceCtor = env.FontFace;
    if (typeof FontFaceCtor !== 'function') {
      throw new Error('GlyphRasterizer.loadFont: env.FontFace is required');
    }
    const doc = resolveRealDocument();
    const fonts = doc && doc.fonts;
    if (!fonts || typeof fonts.add !== 'function') {
      throw new Error('GlyphRasterizer.loadFont: env.realDocument.fonts.add is required');
    }
    const face = new FontFaceCtor(family, bytes);
    try {
      if (typeof face.load === 'function') {
        await face.load();
      }
      fonts.add(face);
    } catch (err) {
      stats.failures += 1;
      throw err;
    }
    families.add(family);
    stats.fontsLoaded += 1;
    return { family };
  }

  function rasterizeUncached(codePoint, descriptor, key, fontString) {
    const cell = Math.ceil(descriptor.sizePx);
    const width = cell + padding * 2;
    const height = cell + padding * 2;
    const bearingX = padding;
    const baselineY = height - padding;

    const canvas = createOffscreenCanvas(width, height);
    if (typeof canvas.getContext !== 'function') {
      throw new Error('GlyphRasterizer: offscreen canvas has no getContext()');
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('GlyphRasterizer: 2D context unavailable on offscreen canvas');
    }

    ctx.font = fontString;
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#000000';
    if (typeof ctx.clearRect === 'function') ctx.clearRect(0, 0, width, height);
    const text = String.fromCodePoint(codePoint);
    if (typeof ctx.fillText === 'function') ctx.fillText(text, bearingX, baselineY);

    const imageData = ctx.getImageData(0, 0, width, height);
    if (!imageData || !imageData.data || imageData.data.length < width * height * 4) {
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
    const descriptor = normalizeFontDescriptor(font);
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
