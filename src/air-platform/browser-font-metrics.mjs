/**
 * 浏览器 Canvas 2D `measureText` 字体度量提供器（FontMetricsProvider）。
 *
 * 面向静态托管（GitHub Pages 子路径）的 AIR1 浏览器宿主：没有系统字体文件、没有
 * `/fonts/manifest`、没有 wasm shaper 字节可打开 face 时，文字排版所需 advance /
 * line metrics / pair kern 直接取真实浏览器 canvas 的 `measureText` 结果，字形栅格
 * 仍走 `air-platform/browser-glyph-rasterizer` 的 canvas 栅格器（同一 font string，
 * 同一浏览器字体栈），因此度量与绘制天然一致，中英文、粗体与系统回退字体都不会塌陷。
 *
 * 契约：
 *   - `createBrowserMetricsProvider({ document?, globals?, canvas?, maxCacheEntries? })`
 *     返回 `{ getAdvance(face, codePoint), getKern(face, leftCp, rightCp), getMetrics(face),
 *     hasKerning: true, getStats(), dispose() }`，满足 `air-font/text-layout` 与
 *     `air-assembly/font-engine` 的 `metricsProvider` 形状（`getAdvance.length >= 2`、
 *     `getKern.length >= 3` 以固定 face 形态，`getMetrics` 返回 px 度量的
 *     `{ ascentPx, descentPx, lineGapPx, lineHeightPx }`）。
 *   - 字体描述归一化与 `glyph-atlas` / `browser-glyph-rasterizer` 同口径：
 *     主字体族取 CSS family list 的第一项（与 `resolveRasterFont` 在未打开 face 时
 *     回退到单一 family 的行为一致），weight 关键字 bold/normal 归一为数值，style 取
 *     小写首个 token，font string 用 `buildGlyphFontString` 生成，确保度量与栅格化
 *     落到浏览器同一字体上。
 *   - 零 `node:` 导入、零裸 DOM 全局标识符、无外部依赖；模块加载时不触碰任何宿主对象，
 *     浏览器能力只在 `createBrowserMetricsProvider` 调用时经注入的宿主/文档访问。
 */

import { buildGlyphFontString } from './browser-glyph-rasterizer.mjs';

export const BROWSER_METRICS_VERSION = 'browser-font-metrics/1';

const DEFAULT_FAMILY = 'sans-serif';
const DEFAULT_WEIGHT = 400;
const DEFAULT_STYLE = 'normal';
const DEFAULT_SIZE_PX = 16;
const DEFAULT_MAX_CACHE_ENTRIES = 32768;
const METRIC_SAMPLE_STRINGS = Object.freeze(['Mg', '国']);

function safeGet(obj, key) {
  if (obj === null || obj === undefined) return undefined;
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

function safeFiniteNumber(value) {
  try {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/**
 * 取 CSS font-family 值的第一个族名（支持数组、逗号列表、引号与反斜杠转义）。
 * 与 `air-assembly/font-engine` 的 `firstFontFamilyName` 同口径，但自包含实现。
 */
function stripOuterQuotes(text) {
  const trimmed = String(text).trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

export function resolvePrimaryFamily(value) {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const entry = safeGet(value, i);
      if (typeof entry !== 'string') continue;
      const trimmed = stripOuterQuotes(entry);
      if (trimmed) return trimmed;
    }
    return '';
  }
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!text) return '';
  const first = text[0];
  if (first === '"' || first === "'") {
    // 引号包裹的族名：读到匹配的未转义引号为止（与 CSS font-family 语法一致）。
    let out = '';
    for (let i = 1; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === '\\' && i + 1 < text.length) {
        out += text[i + 1];
        i += 1;
        continue;
      }
      if (ch === first) return out.trim();
      out += ch;
    }
    return out.trim();
  }
  const comma = text.indexOf(',');
  const head = comma === -1 ? text : text.slice(0, comma);
  return stripOuterQuotes(head);
}

function normalizeWeight(value) {
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (text === 'normal') return 400;
    if (text === 'bold' || text === 'bolder') return 700;
    if (text === 'lighter') return 300;
    const n = safeFiniteNumber(text);
    return n !== null && n > 0 ? n : DEFAULT_WEIGHT;
  }
  const n = safeFiniteNumber(value);
  return n !== null && n > 0 ? n : DEFAULT_WEIGHT;
}

function normalizeStyle(value) {
  if (typeof value !== 'string') return DEFAULT_STYLE;
  const text = value.trim().toLowerCase().split(/\s+/)[0];
  if (!text) return DEFAULT_STYLE;
  if (text === 'normal' || text === 'italic' || text === 'oblique') return text;
  return DEFAULT_STYLE;
}

function normalizeSizePx(face) {
  const raw = safeGet(face, 'sizePx') !== undefined ? safeGet(face, 'sizePx') : safeGet(face, 'fontSizePx');
  const n = safeFiniteNumber(raw);
  return n !== null && n > 0 ? n : DEFAULT_SIZE_PX;
}

function familyInputOf(face) {
  if (!face || typeof face !== 'object') return undefined;
  const familyList = safeGet(face, 'familyList');
  if (Array.isArray(familyList) && familyList.length > 0) return familyList;
  const fontFamilyList = safeGet(face, 'fontFamilyList');
  if (Array.isArray(fontFamilyList) && fontFamilyList.length > 0) return fontFamilyList;
  const familyName = safeGet(face, 'familyName');
  if (typeof familyName === 'string' && familyName.trim()) return familyName;
  const family = safeGet(face, 'family');
  if (family !== undefined && family !== null && family !== '') return family;
  const fontFamily = safeGet(face, 'fontFamily');
  if (fontFamily !== undefined && fontFamily !== null && fontFamily !== '') return fontFamily;
  const familyCss = safeGet(face, 'familyCss');
  if (typeof familyCss === 'string' && familyCss.trim()) return familyCss;
  const fontFamilyCss = safeGet(face, 'fontFamilyCss');
  if (typeof fontFamilyCss === 'string' && fontFamilyCss.trim()) return fontFamilyCss;
  return undefined;
}

/**
 * 把任意 face 描述归一为 canvas 字体描述（单主族名 + 数值 weight + 小写 style + sizePx）。
 */
export function normalizeFontFaceForCanvas(face) {
  const family = resolvePrimaryFamily(familyInputOf(face)) || DEFAULT_FAMILY;
  const weight = normalizeWeight(safeGet(face, 'weight') !== undefined ? safeGet(face, 'weight') : safeGet(face, 'fontWeight'));
  const style = normalizeStyle(safeGet(face, 'style') !== undefined ? safeGet(face, 'style') : safeGet(face, 'fontStyle'));
  const sizePx = normalizeSizePx(face);
  return { family, weight, style, sizePx };
}

/**
 * 生成与浏览器字形栅格器完全一致的 canvas `font` 字符串。
 */
export function buildCanvasFontString(face) {
  const descriptor = normalizeFontFaceForCanvas(face);
  try {
    return buildGlyphFontString(descriptor);
  } catch {
    const family = String(descriptor.family).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `${descriptor.style} ${descriptor.weight} ${descriptor.sizePx}px "${family}"`;
  }
}

export function browserFontFaceKey(face) {
  const d = normalizeFontFaceForCanvas(face);
  return `${d.family}|${d.weight}|${d.style}|${d.sizePx}`;
}

function normalizeCodePoint(codePoint) {
  if (typeof codePoint === 'number') {
    return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff ? codePoint : null;
  }
  if (typeof codePoint === 'string') {
    if (codePoint.length === 0) return null;
    let chars;
    try {
      chars = Array.from(codePoint);
    } catch {
      return null;
    }
    if (chars.length !== 1) return null;
    const cp = chars[0].codePointAt(0);
    return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? cp : null;
  }
  return null;
}

function codePointToChar(cp) {
  try {
    return String.fromCodePoint(cp);
  } catch {
    return '';
  }
}

function readNonNegMetric(metrics, keys, limit) {
  for (const key of keys) {
    const raw = safeGet(metrics, key);
    const n = safeFiniteNumber(raw);
    if (n !== null && n > 0) return n > limit ? limit : n;
  }
  return 0;
}

function resolveDocument(options) {
  const explicit = safeGet(options, 'document') || safeGet(options, 'realDocument');
  if (explicit && typeof explicit.createElement === 'function') return explicit;
  const globals = safeGet(options, 'globals');
  const doc = safeGet(globals, 'document');
  if (doc && typeof doc.createElement === 'function') return doc;
  if (typeof globalThis !== 'undefined') {
    const ambient = safeGet(globalThis, 'document');
    if (ambient && typeof ambient.createElement === 'function') return ambient;
  }
  return null;
}

function createMeasureCanvas(options) {
  const injected = safeGet(options, 'context') || safeGet(options, 'ctx');
  if (injected && typeof injected.measureText === 'function') {
    const injectedCanvas = safeGet(options, 'canvas') || null;
    return { canvas: injectedCanvas, ctx: injected, ownedCanvas: false };
  }
  const explicitCanvas = safeGet(options, 'canvas');
  if (explicitCanvas && typeof explicitCanvas.getContext === 'function') {
    const ctx = explicitCanvas.getContext('2d');
    if (ctx && typeof ctx.measureText === 'function') return { canvas: explicitCanvas, ctx, ownedCanvas: false };
    throw new TypeError('createBrowserMetricsProvider: injected canvas has no usable 2D canvas context');
  }
  const doc = resolveDocument(options);
  let canvas = null;
  if (doc && typeof doc.createElement === 'function') {
    canvas = doc.createElement('canvas');
  } else {
    const globals = safeGet(options, 'globals');
    const Offscreen = safeGet(globals, 'OffscreenCanvas');
    if (typeof Offscreen === 'function') {
      try {
        canvas = new Offscreen(1, 1);
      } catch {
        canvas = null;
      }
    }
  }
  if (!canvas || typeof canvas.getContext !== 'function') {
    throw new Error('createBrowserMetricsProvider: no canvas backend (document.createElement or options.canvas/context required)');
  }
  if (typeof canvas.width === 'number') canvas.width = 1;
  if (typeof canvas.height === 'number') canvas.height = 1;
  const ctx = canvas.getContext('2d');
  if (!ctx || typeof ctx.measureText !== 'function') {
    throw new Error('createBrowserMetricsProvider: 2D canvas context with measureText() is required');
  }
  return { canvas, ctx, ownedCanvas: true };
}

/**
 * Create a FontMetricsProvider backed by the browser's Canvas 2D `measureText`.
 *
 * @param {object} [options]
 * @param {object} [options.document] real DOM document used to create an offscreen canvas
 * @param {object} [options.globals] globals object (document / OffscreenCanvas fallback)
 * @param {object} [options.canvas] injected canvas (tests / host reuse)
 * @param {object} [options.context] injected 2D context with measureText (tests)
 * @param {number} [options.maxCacheEntries] per-map cache bound (default 32768)
 */
export function createBrowserMetricsProvider(options = {}) {
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const { canvas, ctx, ownedCanvas } = createMeasureCanvas(opts);
  const maxCacheEntries = (() => {
    const n = safeFiniteNumber(safeGet(opts, 'maxCacheEntries'));
    return n !== null && Number.isInteger(n) && n >= 16 ? n : DEFAULT_MAX_CACHE_ENTRIES;
  })();
  const faceCache = new Map();
  const metricsCache = new Map();
  const advanceCache = new Map();
  const kernCache = new Map();
  const stats = {
    measureCalls: 0,
    faces: 0,
    advances: 0,
    kerns: 0,
    metrics: 0,
    cacheClears: 0,
  };
  let currentFontString = null;
  let disposed = false;

  function resolveFace(face) {
    const key = browserFontFaceKey(face);
    let entry = faceCache.get(key);
    if (!entry) {
      const descriptor = normalizeFontFaceForCanvas(face);
      const fontString = buildCanvasFontString(descriptor);
      entry = { key, descriptor, fontString };
      if (faceCache.size >= maxCacheEntries) {
        faceCache.clear();
        stats.cacheClears += 1;
      }
      faceCache.set(key, entry);
      stats.faces += 1;
    }
    return entry;
  }

  function applyFont(fontString) {
    if (disposed) throw new Error('createBrowserMetricsProvider: provider disposed');
    if (currentFontString === fontString) return;
    currentFontString = fontString;
    ctx.font = fontString;
  }

  function measure(text, fontString) {
    applyFont(fontString);
    const measured = ctx.measureText(text);
    stats.measureCalls += 1;
    return measured;
  }

  function advanceFor(fontString, cp) {
    const ch = codePointToChar(cp);
    if (!ch) return 0;
    const measured = measure(ch, fontString);
    const width = safeFiniteNumber(safeGet(measured, 'width'));
    return width !== null && width > 0 ? width : 0;
  }

  const provider = {
    version: BROWSER_METRICS_VERSION,
    hasKerning: true,
    faceOpened: false,
    metricsSource: 'browser-canvas',

    getAdvance(face, codePoint) {
      const cp = normalizeCodePoint(codePoint);
      if (cp === null || cp === 0) return 0;
      const resolved = resolveFace(face);
      const cacheKey = `${resolved.key}|${cp}`;
      const cached = advanceCache.get(cacheKey);
      if (cached !== undefined) return cached;
      const advance = advanceFor(resolved.fontString, cp);
      if (advanceCache.size >= maxCacheEntries) {
        advanceCache.clear();
        stats.cacheClears += 1;
      }
      advanceCache.set(cacheKey, advance);
      stats.advances += 1;
      return advance;
    },

    getAdvanceForCodePoint(face, codePoint) {
      const cp = normalizeCodePoint(codePoint);
      if (cp === null) return { codePoint, advance: 0, face: resolvePrimaryFamily(familyInputOf(face)) || DEFAULT_FAMILY, fontId: null, covered: false };
      const resolved = resolveFace(face);
      const advance = provider.getAdvance(face, cp);
      return {
        codePoint: cp,
        advance,
        face: resolved.descriptor.family,
        fontId: resolved.key,
        covered: advance > 0,
      };
    },

    getKern(face, leftCodePoint, rightCodePoint) {
      const left = normalizeCodePoint(leftCodePoint);
      const right = normalizeCodePoint(rightCodePoint);
      if (left === null || right === null || left === 0 || right === 0) return 0;
      const resolved = resolveFace(face);
      const cacheKey = `${resolved.key}|${left}|${right}`;
      const cached = kernCache.get(cacheKey);
      if (cached !== undefined) return cached;
      const leftCh = codePointToChar(left);
      const rightCh = codePointToChar(right);
      let kern = 0;
      if (leftCh && rightCh) {
        const pairWidth = safeFiniteNumber(safeGet(measure(leftCh + rightCh, resolved.fontString), 'width'));
        if (pairWidth !== null) {
          const separate = provider.getAdvance(face, left) + provider.getAdvance(face, right);
          const delta = pairWidth - separate;
          if (Number.isFinite(delta) && Math.abs(delta) > 1e-4) {
            const limit = resolved.descriptor.sizePx * 2;
            kern = Math.max(-limit, Math.min(limit, delta));
          }
        }
      }
      if (kernCache.size >= maxCacheEntries) {
        kernCache.clear();
        stats.cacheClears += 1;
      }
      kernCache.set(cacheKey, kern);
      stats.kerns += 1;
      return kern;
    },

    getMetrics(face) {
      const resolved = resolveFace(face);
      const cached = metricsCache.get(resolved.key);
      if (cached) return { ...cached };
      const { descriptor, fontString } = resolved;
      const sizePx = descriptor.sizePx;
      const limit = sizePx * 4;
      let ascentPx = 0;
      let descentPx = 0;
      for (const sample of METRIC_SAMPLE_STRINGS) {
        let measured = null;
        try {
          measured = measure(sample, fontString);
        } catch {
          measured = null;
        }
        if (!measured || typeof measured !== 'object') continue;
        const asc = readNonNegMetric(
          measured,
          ['fontBoundingBoxAscent', 'actualBoundingBoxAscent', 'ascent'],
          limit,
        );
        const desc = readNonNegMetric(
          measured,
          ['fontBoundingBoxDescent', 'actualBoundingBoxDescent', 'descent'],
          limit,
        );
        if (asc > ascentPx) ascentPx = asc;
        if (desc > descentPx) descentPx = desc;
      }
      if (!(ascentPx > 0)) ascentPx = sizePx * 0.8;
      if (!(descentPx > 0)) descentPx = sizePx * 0.2;
      const lineGapPx = 0;
      const metrics = {
        ascentPx,
        descentPx,
        lineGapPx,
        lineHeightPx: ascentPx + descentPx + lineGapPx,
        family: descriptor.family,
        sizePx,
        weight: descriptor.weight,
        style: descriptor.style,
      };
      if (metricsCache.size >= maxCacheEntries) {
        metricsCache.clear();
        stats.cacheClears += 1;
      }
      metricsCache.set(resolved.key, metrics);
      stats.metrics += 1;
      return { ...metrics };
    },

    getStats() {
      return {
        version: BROWSER_METRICS_VERSION,
        disposed,
        faces: stats.faces,
        measureCalls: stats.measureCalls,
        advances: stats.advances,
        kerns: stats.kerns,
        metrics: stats.metrics,
        cacheClears: stats.cacheClears,
        cache: {
          faces: faceCache.size,
          metrics: metricsCache.size,
          advances: advanceCache.size,
          kerns: kernCache.size,
        },
      };
    },

    dispose() {
      if (disposed) return { disposed: true, alreadyDisposed: true };
      disposed = true;
      currentFontString = null;
      faceCache.clear();
      metricsCache.clear();
      advanceCache.clear();
      kernCache.clear();
      if (ownedCanvas && canvas) {
        try {
          if (typeof canvas.width === 'number') canvas.width = 0;
          if (typeof canvas.height === 'number') canvas.height = 0;
        } catch {
          // best-effort canvas release
        }
      }
      return { disposed: true, alreadyDisposed: false };
    },
  };

  return provider;
}
