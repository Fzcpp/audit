/**
 * air-font 字形图集（纯 JS shelf packing，浏览器 / 微信小游戏 / Node 通用）。
 *
 * 关键约定：
 * - 坐标与 UV：每个页有独立纹理页号 pageIndex，(x, y, width, height) 是页内像素位置与位图尺寸；
 *   (u0, v0, u1, v1) 是相对该页纹理宽高的归一化 UV（0..1），不含 padding（避免线性采样串色）。
 * - shelf 打包：从左到右在当前行（shelf）放置，行高取该行最高字形（含 padding）；当前行放不下则换行；
 *   新行纵向也放不下则新开页（pageIndex = pages.length）。不同页之间互不占用纹理空间。
 * - 页容量耗尽策略（overflowPolicy，默认 'fail'，也可 'evict-lru'）：
 *     'fail'      : 不淘汰已有字形；超出 maxPages 或字形大于页容量时返回 null，并可由 lastError 读取结构化原因
 *                   （code='max-pages' | 'glyph-too-large' | 'invalid-glyph'）。
 *                   注意：超 maxPages 失败返回 null 是与契约一致的「返回失败」形态，不抛未捕获异常。
 *     'evict-lru' : 仅在页数已达 maxPages 时按 lastUsed 淘汰最久未用的非 preset 页（整页清空后重建 shelf，
 *                   保证该页旧 key 一起失效、绝不留下悬空 UV），再把新字形放到清空后的页上。
 *                   preset（离线预烘焙导入）页永不自动淘汰。
 *                   页容量上限（glyph-too-large）校验在淘汰任何页之前完成：放不进空白页的字形直接失败，
 *                   绝不因为一次失败的插入而清空已有缓存字形。
 * - 离线预烘焙页：loadPresetPage({ width, height, format, data, glyphs, source }) 原样保留页尺寸与像素缓冲，
 *   glyphs 可以是数组 [{ key, x, y, width, height, bearingX, baselineY, advancePx, ... }] 或 Map/Object。
 * - 字形度量有两种等价写法（统一折算成 record.penOffsetX 供 emitGlyphQuads 使用）：
 *     1. 常规（addGlyph / 离线烘焙）：bearingX 是左缘偏移（LSB，pen 原点到位图左缘），baselineY 是位图顶部到基线的距离；
 *        quadLeft = penScreenX + bearingX，quadTop = baselineScreenY - baselineY。
 *        等价写法：anchorX = -bearingX（pen 原点在位图内的 x），anchorY = baselineY。
 *     2. 平台栅格化器（AirHostPlatform.rasterizeGlyph，见 M519 browser-glyph-rasterizer）：返回的 bearingX / baselineY 是
 *        pen 原点（基线左端）在位图内的锚点坐标 (padding, height - padding)；
 *        因此位图左上角必须放在 (penX - bearingX, baselineScreenY - baselineY)：
 *        addGlyphFromPlatform 记录 anchorX = raster.bearingX、anchorY = raster.baselineY、penOffsetX = -anchorX。
 *        整合校验：quad.x + raster.bearingX === penScreenX，quad.y + raster.baselineY === baselineScreenY。
 *     record.advancePx：addGlyph 未给 advancePx 时历史回退为位图 width；addGlyphFromPlatform 绝不回退为 width，
 *     而是按 extra.advancePx → raster.advancePx/advance → extra.metricsProvider(或 extra.shaper).getAdvance(font, cp)
 *     依次解析，全部缺失时记为 null（advanceSource='unresolved'），由上层用 FontShaper 度量补全。
 * - 平台图集 key 约定：与 M519 rasterizer 对齐使用竖线格式 `${family}|${weight}|${style}|${sizePx}|${codePoint}`；
 *   若 raster 结果自带 key 且未显式传 extra.key，则以 raster.key 为准并把预算 key 记为别名，
 *   getGlyph/hasGlyph/emitGlyphQuads 同时接受竖线与历史冒号格式。
 * - 查找语义（P1-3）：
 *     getGlyph(key) 先精确命中（含别名），仅当 key 是整数 codePoint 或「恰好单个 code point 的字符串」时才按 codePoint 回查；
 *     多字符任意字符串（如 'missing'）永不回退，未命中返回 null。hasGlyph 与 getGlyph 完全一致。
 *     emitGlyphQuads 在 glyph.key 显式给出时严格按该 key 查找；显式给出 font 时只接受与该 font 精确匹配的 key，
 *     未命中即视为 missing（skipMissing 跳过），绝不按裸 codePoint 回退到其它字号/字体或其它字符的字形。
 * - quad 基线对齐：emitGlyphQuads 中 baselineScreenY = originY + line.baselineY（layoutText 的 baselineY 即相对文本块顶部的基线 y），
 *   quadTop = baselineScreenY - baselineY（record.baselineY 是位图顶部到基线的距离，向下为正），
 *   quadLeft = penScreenX + penOffsetX（常规字形 penOffsetX = bearingX；平台栅格化字形 penOffsetX = -anchorX）。
 * - 采样提示（对接 air-render / air-texture）：format='r8' 时 WebGL2 用 gl.R8 + gl.RED 上传，shader 必须采样 .r（红色通道）
 *   作为 alpha/coverage，而不是 .a（R8 采样得到 (r, 0, 0, 1)）；format='rgba8' 时采样 .a 或预乘 alpha。
 * - emitGlyphQuads 除契约字段 { x, y, w, h, u0, v0, u1, v1, color, clipRect } 外，附带非破坏性的 pageIndex、codePoint、key，
 *   方便批渲染按页分组与去重；clipRect 未传入时默认 null。
 * - 页结构（canonical，与 air-texture/glyph-page.mjs 共用同一实现）：
 *   每个 page 由 air-texture/atlas-dirty.mjs 的 createGlyphPageSurface 支撑，
 *   shelf 分配（alloc）、像素拷贝（writeSubRect）、UV 公式（uvRect）与脏矩形
 *   跟踪（getDirtyRects/consumeDirtyRects）均由该 canonical surface 持有；
 *   page 额外以非枚举方法暴露 getPixels()/getDirtyRects()/consumeDirtyRects()，
 *   atlas-texture-uploader 对 glyph-atlas 页与 glyph-page 分配器因此走同一
 *   份页跟踪契约（shelf 对象在 page 生命周期内保持同一引用，clearDynamicPage
 *   淘汰时换新对象以保留 uploader/atlas-tracker 的 shelf 身份变更检测）。
 * - 内核规划器接线（M404，默认关闭的 Rust `atlas-plan` 特性）：planGlyphAtlas 与
 *   atlas.planGlyphs 在注入源（kernel / adapter / exports / instance 等）携带
 *   fs_atlas_plan / fs_atlas_plan_output_ptr / fs_atlas_plan_output_len 时走 Rust
 *   内核（fresh atlas、overflowPolicy 'fail'、无 preset 页），否则回退到 JS shelf
 *   打包 oracle（createGlyphAtlas / createGlyphPageSurface）；createGlyphAtlas /
 *   addGlyph 的生产默认路径不变。
 * - 默认内核 provider（M536）：模块级 provider（setAtlasPlanKernelProvider /
 *   getAtlasPlanKernelProvider）让统一核心（dist）在未显式传入 kernel 选项时
 *   默认绑定 fs_atlas_plan 内核；显式 options.kernel / atlasPlanKernel / planKernel
 *   仍然优先，显式 null 为本次调用关闭内核（回退 JS）；provider 返回无效源时
 *   fail-closed 抛 TypeError，绝不静默回退 JS shelf 打包。
 */

import {
  createGlyphPageSurface,
  glyphPageBytesPerPixel,
  normalizeGlyphPageFormat,
} from '../air-texture/atlas-dirty.mjs';
import {
  ATLAS_PLAN_ABI as KERNEL_ATLAS_PLAN_ABI,
  ATLAS_PLAN_STATUS as KERNEL_ATLAS_PLAN_STATUS,
  ATLAS_PLAN_STATUS_NAMES as KERNEL_ATLAS_PLAN_STATUS_NAMES,
  createAtlasPlanKernel,
  hasAtlasPlanExports,
} from '../air-texture/atlas-plan-kernel.mjs';

// M404 RES-1: feature-detected Rust atlas-plan kernel wiring. `planGlyphAtlas`
// uses the additive `fs_atlas_plan` / `fs_atlas_plan_output_ptr` /
// `fs_atlas_plan_output_len` exports when an injected binding carries them
// (the default-off `atlas-plan` profile build of crates/audit-font-shaper) and
// falls back to the canonical JS shelf packing oracle otherwise. The JS
// `createGlyphAtlas` path stays the production default.
export const GLYPH_ATLAS_PLAN_BACKEND = Object.freeze({
  KERNEL: 'kernel',
  JS: 'js',
});

export const ATLAS_FORMAT_BYTES_PER_PIXEL = Object.freeze({
  r8: 1,
  alpha: 1,
  rgba8: 4,
  rgba: 4,
});

export const ATLAS_ADD_ERROR = Object.freeze({
  INVALID_GLYPH: 'invalid-glyph',
  INVALID_DIMENSIONS: 'invalid-dimensions',
  GLYPH_TOO_LARGE: 'glyph-too-large',
  MAX_PAGES: 'max-pages',
});

export const ATLAS_DEFAULTS = Object.freeze({
  maxWidth: 1024,
  maxHeight: 2048,
  padding: 2,
  format: 'r8',
  maxPages: 16,
  overflowPolicy: 'fail',
});

// Canonical page surface (air-texture/atlas-dirty.mjs createGlyphPageSurface)
// attached non-enumerably to each atlas page: it owns the shelf cursor,
// shelf allocator, pixel blit, UV rects and dirty-rect tracking.
const PAGE_SURFACE = Symbol('airFontAtlasPageSurface');

// Internal fast-lookup hook attached non-enumerably to atlases created here:
// emitGlyphQuads can resolve a key straight to the internal record without
// allocating a public contract object for every glyph on every frame. Foreign
// atlas mocks keep the getGlyph path.
const ATLAS_FAST = Symbol('airFontAtlasFastLookup');
// Internal record → placement link (recordGlyph / removePlacement only).
const RECORD_PLACEMENT = Symbol('airFontAtlasRecordPlacement');

// Module-private Symbol keys for the hidden metadata record of each contract
// object. Each instance carries one own non-enumerable symbol-keyed slot
// holding a single metadata object (written once in the constructor); the
// prototype accessors read/write through that record. Object.keys /
// JSON.stringify / for-in / spread see only the positional fields, values stay
// writable, and instances stay fully independent.
// Contract note: existing glyph-atlas tests require exactly one own symbol key
// with descriptor { writable: true, enumerable: false, configurable: true } and
// read/write/replace/delete it directly. Private #fields would drop that own
// symbol key (changing Reflect.ownKeys / getOwnPropertySymbols), and `this[SYM] =`
// would create an enumerable symbol key that leaks into spread/Object.assign.
// Keep the single non-enumerable symbol slot with baseline insertion order.
const GLYPH_INFO_META = Symbol('airGlyphInfoMeta');
const QUAD_META = Symbol('airQuadMeta');
const PLACEMENT_META = Symbol('airPlacementMeta');

// Public glyph info: the 9 enumerable location fields stay own data
// properties, while the metadata fields are prototype accessors over one
// module-private symbol-keyed record. Enumerability is unchanged (Object.keys /
// JSON.stringify / for-in / spread see only the 9 location fields) and values
// stay writable, while each instance is built with one stable hidden class and
// a single hidden slot installed inline (no per-instance helper frame).
class GlyphInfo {
  constructor(rec) {
    this.pageIndex = rec.pageIndex;
    this.x = rec.x;
    this.y = rec.y;
    this.u0 = rec.u0;
    this.v0 = rec.v0;
    this.u1 = rec.u1;
    this.v1 = rec.v1;
    this.width = rec.width;
    this.height = rec.height;
    Object.defineProperty(this, GLYPH_INFO_META, {
      value: {
        key: rec.key,
        bearingX: rec.bearingX,
        anchorX: rec.anchorX,
        anchorY: rec.anchorY,
        penOffsetX: rec.penOffsetX,
        baselineY: rec.baselineY,
        advancePx: rec.advancePx,
        advanceSource: rec.advanceSource,
        codePoint: rec.codePoint,
        char: rec.char,
        preset: rec.preset,
      },
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }

  get key() { return this[GLYPH_INFO_META].key; }
  set key(value) { this[GLYPH_INFO_META].key = value; }
  get bearingX() { return this[GLYPH_INFO_META].bearingX; }
  set bearingX(value) { this[GLYPH_INFO_META].bearingX = value; }
  get anchorX() { return this[GLYPH_INFO_META].anchorX; }
  set anchorX(value) { this[GLYPH_INFO_META].anchorX = value; }
  get anchorY() { return this[GLYPH_INFO_META].anchorY; }
  set anchorY(value) { this[GLYPH_INFO_META].anchorY = value; }
  get penOffsetX() { return this[GLYPH_INFO_META].penOffsetX; }
  set penOffsetX(value) { this[GLYPH_INFO_META].penOffsetX = value; }
  get baselineY() { return this[GLYPH_INFO_META].baselineY; }
  set baselineY(value) { this[GLYPH_INFO_META].baselineY = value; }
  get advancePx() { return this[GLYPH_INFO_META].advancePx; }
  set advancePx(value) { this[GLYPH_INFO_META].advancePx = value; }
  get advanceSource() { return this[GLYPH_INFO_META].advanceSource; }
  set advanceSource(value) { this[GLYPH_INFO_META].advanceSource = value; }
  get codePoint() { return this[GLYPH_INFO_META].codePoint; }
  set codePoint(value) { this[GLYPH_INFO_META].codePoint = value; }
  get char() { return this[GLYPH_INFO_META].char; }
  set char(value) { this[GLYPH_INFO_META].char = value; }
  get preset() { return this[GLYPH_INFO_META].preset; }
  set preset(value) { this[GLYPH_INFO_META].preset = value; }
}

// Emitted quad: the 10 enumerable contract fields stay own data properties;
// pageIndex/key/codePoint ride on prototype accessors backed by one
// module-private symbol-keyed record. Stroked quads (rare)
// additionally get own non-enumerable textStroke/strokeVisible descriptors so
// hasOwn(spec, 'textStroke') consumers keep seeing the stroke declaration.
class Quad {
  constructor(x, y, w, h, u0, v0, u1, v1, color, clipRect, pageIndex, key, codePoint) {
    this.x = x;
    this.y = y;
    this.w = w;
    this.h = h;
    this.u0 = u0;
    this.v0 = v0;
    this.u1 = u1;
    this.v1 = v1;
    this.color = color;
    this.clipRect = clipRect;
    Object.defineProperty(this, QUAD_META, {
      value: { pageIndex, key, codePoint },
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }

  get pageIndex() { return this[QUAD_META].pageIndex; }
  set pageIndex(value) { this[QUAD_META].pageIndex = value; }
  get key() { return this[QUAD_META].key; }
  set key(value) { this[QUAD_META].key = value; }
  get codePoint() { return this[QUAD_META].codePoint; }
  set codePoint(value) { this[QUAD_META].codePoint = value; }
}

// Internal placement slot index kept off the enumerable shape (prototype
// accessor over a module-private symbol-keyed slot instead of a per-glyph
// Object.defineProperty per slot).
class Placement {
  constructor(key, pageIndex, x, y, width, height) {
    this.key = key;
    this.pageIndex = pageIndex;
    this.x = x;
    this.y = y;
    this.width = width;
    this.height = height;
    Object.defineProperty(this, PLACEMENT_META, {
      value: { index: -1 },
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }

  get _index() { return this[PLACEMENT_META].index; }
  set _index(value) { this[PLACEMENT_META].index = value; }
}

function safeNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  if (typeof value === 'symbol') return null;
  try {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  } catch (_e) {
    return null;
  }
}

function safeString(value) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return null;
  if (typeof value === 'symbol') return null;
  if (typeof value === 'bigint') return String(value);
  try {
    return String(value);
  } catch (_e) {
    return null;
  }
}

function safeGet(obj, key) {
  if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return undefined;
  try {
    return obj[key];
  } catch (_e) {
    return undefined;
  }
}

function tryGet(obj, key) {
  if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return { ok: true, value: undefined };
  try {
    return { ok: true, value: obj[key] };
  } catch (_e) {
    return { ok: false, value: undefined };
  }
}

// Reads each candidate at most once and returns the first defined value, so a
// stateful getter cannot return one value for validation and another for the
// recorded placement (TOCTOU between packing size and rect size).
function firstDefined(readers) {
  for (let i = 0; i < readers.length; i += 1) {
    const value = readers[i]();
    if (value !== undefined) return value;
  }
  return undefined;
}

function normalizeIndexableCodePoint(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    const len = value.length;
    if (len === 1) {
      const cp = value.charCodeAt(0);
      return cp === 0 ? 0 : cp;
    }
    if (len === 2) {
      const hi = value.charCodeAt(0);
      if (hi >= 0xd800 && hi <= 0xdbff) {
        const lo = value.charCodeAt(1);
        if (lo >= 0xdc00 && lo <= 0xdfff) return ((hi - 0xd800) << 10) + (lo - 0xdc00) + 0x10000;
      }
    }
    return null;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0x10ffff) return null;
  return value === 0 ? 0 : value;
}

function bytesPerPixel(format) {
  return glyphPageBytesPerPixel(format === undefined || format === null ? 'r8' : format);
}

function normalizeFormat(format) {
  return normalizeGlyphPageFormat(format || 'r8');
}

function toNonNegInt(value, fallback) {
  if (value === undefined || value === null) return fallback;
  const n = safeNumber(value);
  if (n === null || n < 0) return fallback;
  const floored = Math.floor(n);
  return floored === 0 ? 0 : floored;
}

// codePoint 回查只接受整数 codePoint 或恰好单个 code point 的字符串；多字符字符串返回 null。
// 单字符字符串走 charCodeAt 算术快路径；双字符（代理对）与非字符串委托通用解析，
// 保持函数体足够小以便 V8 内联进 lookupRecord / recordGlyph 的 miss 分支。
function lookupCodePoint(key) {
  if (typeof key === 'string') {
    const len = key.length;
    if (len === 1) return key.charCodeAt(0);
    if (len !== 2) return null;
  }
  return normalizeIndexableCodePoint(key);
}

function codePointKey(cp) {
  const n = lookupCodePoint(cp);
  return n === null ? null : `cp:${n}`;
}

// Normalizes the optional `-webkit-text-stroke` side-channel for emitGlyphQuads.
// Input is the air-style / air-contracts shape `{ width: px, color: { r, g, b, a } }`
// (width absent -> 0, color absent -> the fill color); array colors
// `[r, g, b, a]` / `[r, g, b]` and `{ r, g, b }` are accepted too. Returns
// `{ width, color: [r,g,b,a], visible }` or null when no stroke is requested
// (null/undefined input, non-finite or non-positive clamped width, fully
// transparent stroke color). Never throws: hostile input is treated as absent.
export function normalizeTextStrokeInput(textStroke, fallbackColor) {
  const normalized = normalizeTextStroke(textStroke, fallbackColor);
  return normalized;
}

function cloneStrokeColor(raw) {
  // Never throws: hostile getters / proxies on color inputs degrade to null so
  // normalizeTextStroke's never-throws contract holds end-to-end (N2).
  try {
    let r = 0;
    let g = 0;
    let b = 0;
    let a = 1;
    let hasAlpha = false;
    if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
      if (raw.length < 3) return null;
      r = Number(raw[0]);
      g = Number(raw[1]);
      b = Number(raw[2]);
      if (raw.length > 3) {
        a = Number(raw[3]);
        hasAlpha = true;
      }
    } else if (raw && typeof raw === 'object') {
      r = Number(raw.r);
      g = Number(raw.g);
      b = Number(raw.b);
      if (raw.a !== undefined) {
        a = Number(raw.a);
        hasAlpha = true;
      }
    } else {
      return null;
    }
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return null;
    if (hasAlpha && !Number.isFinite(a)) return null;
    if (!hasAlpha) a = 1;
    const clamp01 = (v) => (v < 0 ? 0 : (v > 1 ? 1 : v));
    return [clamp01(r), clamp01(g), clamp01(b), clamp01(a)];
  } catch (_e) {
    return null;
  }
}

function normalizeTextStroke(textStroke, fallbackColor) {
  if (!textStroke || typeof textStroke !== 'object') return null;
  if (Array.isArray(textStroke) || ArrayBuffer.isView(textStroke)) return null;
  let width = 0;
  try {
    width = Number(textStroke.width);
  } catch (_e) {
    return null;
  }
  if (!Number.isFinite(width) || width <= 0) return null;
  let rawColor;
  try {
    rawColor = textStroke.color;
  } catch (_e) {
    return null;
  }
  let color = rawColor !== undefined && rawColor !== null ? cloneStrokeColor(rawColor) : null;
  if (!color) {
    color = cloneStrokeColor(fallbackColor);
    if (!color) return null;
  }
  if (color[3] <= 0) return null;
  return { width, color, visible: true };
}

// 与 M519 browser-glyph-rasterizer 的 normalizeFontDescriptor 保持同口径：
// family 必填非空字符串（缺省 'font'，首尾空白裁掉，与 bake 侧 normalizeFamily 同口径）、
// weight 取正数否则 400、style 非空字符串否则 'normal'、sizePx 缺省 16。
function normalizeAtlasWeight(value) {
  if (typeof value === 'string') {
    const w = value.trim().toLowerCase();
    if (w === 'normal') return 400;
    if (w === 'bold') return 700;
    const n = safeNumber(w);
    if (n !== null && n > 0) return n;
    return 400;
  }
  const weightNum = safeNumber(value);
  return weightNum !== null && weightNum > 0 ? weightNum : 400;
}

function fontFields(font) {
  const f = font && typeof font === 'object' ? font : {};
  const rawFamily = safeGet(f, 'family') ?? safeGet(f, 'fontFamily') ?? 'font';
  let familyText = '';
  if (typeof rawFamily === 'string') familyText = rawFamily.trim();
  else if (typeof rawFamily === 'number' || typeof rawFamily === 'boolean' || typeof rawFamily === 'bigint') {
    familyText = String(rawFamily).trim();
  }
  const family = familyText || 'font';
  const weight = normalizeAtlasWeight(safeGet(f, 'weight'));
  const rawStyle = safeGet(f, 'style');
  const style = typeof rawStyle === 'string' && rawStyle.trim()
    ? rawStyle.trim().toLowerCase().split(/\s+/)[0]
    : 'normal';
  const rawSize = safeGet(f, 'sizePx') !== undefined ? safeGet(f, 'sizePx') : safeGet(f, 'fontSizePx');
  const sizeNum = rawSize === undefined ? 16 : safeNumber(rawSize);
  const sizePx = sizeNum !== null && sizeNum > 0 ? sizeNum : 16;
  return { family, weight, style, sizePx };
}

// 传给平台栅格化器的归一化描述：与 fontFields 同口径（weight 关键字 bold→700、style 小写 trim、sizePx 归一），
// 保证栅格化器拿到的描述与预算竖线键一致。不能把原始描述直接透传：M519 normalizeFontDescriptor 对关键字
// `Number('bold')` 得 NaN→400 且保留 style 大小写，会栅格化出 400 字形却挂在 `|700|` 键下（污染缓存）。
function canonicalPlatformFont(font) {
  if (!font || typeof font !== 'object') return font;
  const { family, weight, style, sizePx } = fontFields(font);
  const base = {};
  for (const key of Object.keys(font)) {
    const value = safeGet(font, key);
    if (value !== undefined) base[key] = value;
  }
  const getAdvance = safeGet(font, 'getAdvance');
  if (typeof getAdvance === 'function') base.getAdvance = getAdvance;
  return { ...base, family, weight, style, sizePx };
}

// 与 M519 browser-glyph-rasterizer 的 key 格式一致（竖线分隔）；冒号格式作为历史兼容候选。
function platformKeyFor(font, cp) {
  const { family, weight, style, sizePx } = fontFields(font);
  const keyPrefix = safeGet(font, 'keyPrefix');
  if (keyPrefix !== undefined) {
    const prefix = safeString(keyPrefix);
    if (prefix === null) return null;
    return `${prefix}|${cp}`;
  }
  const cacheKey = safeGet(font, 'cacheKey');
  if (cacheKey !== undefined) {
    const prefix = safeString(cacheKey);
    if (prefix === null) return null;
    return `${prefix}|${cp}`;
  }
  return `${family}|${weight}|${style}|${sizePx}|${cp}`;
}

// Precompiled key prefixes for a fixed font descriptor (emitGlyphQuads resolves
// thousands of glyphs against the same font; re-running fontFields + string
// formatting per glyph dominated the per-quad cost). Candidate order matches
// the historical fontKeyCandidates(): font.keyPrefix (| then :), font.cacheKey
// (| then :), then `${family}|${weight}|${style}|${sizePx}|` and its colon
// variant; four-phase mode appends `|p${phase}` to each candidate.
function compileFontKeyPlan(font) {
  if (!font || typeof font !== 'object') return null;
  const { family, weight, style, sizePx } = fontFields(font);
  const prefixes = [];
  const keyPrefix = safeString(safeGet(font, 'keyPrefix'));
  if (keyPrefix !== null) {
    prefixes.push(`${keyPrefix}|`);
    prefixes.push(`${keyPrefix}:`);
  }
  const cacheKey = safeString(safeGet(font, 'cacheKey'));
  if (cacheKey !== null) {
    prefixes.push(`${cacheKey}|`);
    prefixes.push(`${cacheKey}:`);
  }
  prefixes.push(`${family}|${weight}|${style}|${sizePx}|`);
  prefixes.push(`${family}:${weight}:${style}:${sizePx}:`);
  return prefixes;
}

// Cached compiled key plan per font descriptor. The plan is validated against
// the raw descriptor fields it was built from, so an in-place font mutation
// (sizePx, weight, style, family, keyPrefix/cacheKey) rebuilds the prefixes
// instead of reusing stale ones. `signature` is the candidate-key signature
// string used as the atlas resolve-memo table key (string equality, so it is
// independent of plan object identity).
const FONT_KEY_PLAN_CACHE = new WeakMap();

// GLYPHKEY: emitGlyphQuads callers (runtime.mjs) hand over a fresh font
// descriptor object on every call, so the WeakMap above misses each frame and
// the prefixes/signature would be rebuilt per call. A bounded descriptor-field
// intern table maps equal field tuples to one canonical plan object, so the
// per-atlas (plan, codePoint) resolve tables stay valid across fresh font
// objects and key compilation runs once per distinct descriptor. FIFO-evicts
// the oldest plan past FONT_KEY_PLAN_INTERN_LIMIT (bounded memory).
const FONT_KEY_PLAN_INTERN = new Map();
const FONT_KEY_PLAN_INTERN_LIMIT = 64;

// Single-entry front cache for the intern table: runtime-style callers pass a
// fresh descriptor per emit with the same field tuple, so comparing the 8 raw
// fields against the last resolved plan skips the intern-key string build and
// Map lookup. Only used while the last plan is still resident in the intern
// table (evicted plans fall back to the full intern path so FIFO eviction and
// the planInternHits/planInternMisses counters stay identical).
let FONT_KEY_PLAN_LAST = null;

function fontPlanEvictOldestIntern() {
  const oldestKey = FONT_KEY_PLAN_INTERN.keys().next().value;
  const oldestPlan = FONT_KEY_PLAN_INTERN.get(oldestKey);
  FONT_KEY_PLAN_INTERN.delete(oldestKey);
  if (oldestPlan) oldestPlan.internEvicted = true;
}

function fontPlanFieldPiece(value) {
  if (value === undefined) return 'u';
  if (value === null) return 'l';
  const type = typeof value;
  if (type === 'string') return `s${value.length}:${value}`;
  if (type === 'number') return `n${Object.is(value, -0) ? '-0' : String(value)}`;
  if (type === 'boolean') return value ? 'bt' : 'bf';
  return null;
}

function fontPlanInternKey(rawFamily, rawFontFamily, rawWeight, rawStyle, rawSizePx, rawFontSizePx, rawKeyPrefix, rawCacheKey) {
  const p0 = fontPlanFieldPiece(rawFamily);
  const p1 = fontPlanFieldPiece(rawFontFamily);
  const p2 = fontPlanFieldPiece(rawWeight);
  const p3 = fontPlanFieldPiece(rawStyle);
  const p4 = fontPlanFieldPiece(rawSizePx);
  const p5 = fontPlanFieldPiece(rawFontSizePx);
  const p6 = fontPlanFieldPiece(rawKeyPrefix);
  const p7 = fontPlanFieldPiece(rawCacheKey);
  if (p0 === null || p1 === null || p2 === null || p3 === null
    || p4 === null || p5 === null || p6 === null || p7 === null) return null;
  return `${p0}\u0001${p1}\u0001${p2}\u0001${p3}\u0001${p4}\u0001${p5}\u0001${p6}\u0001${p7}`;
}

function buildFontKeyPlan(font, rawFamily, rawFontFamily, rawWeight, rawStyle, rawSizePx, rawFontSizePx, rawKeyPrefix, rawCacheKey) {
  const prefixes = compileFontKeyPlan(font);
  let signature = '';
  for (let i = 0; i < prefixes.length; i += 1) {
    const prefix = prefixes[i];
    const piece = `${prefix.length}:${prefix}`;
    signature = i === 0 ? piece : `${signature}|${piece}`;
  }
  return {
    prefixes,
    signature,
    internEvicted: false,
    rawFamily,
    rawFontFamily,
    rawWeight,
    rawStyle,
    rawSizePx,
    rawFontSizePx,
    rawKeyPrefix,
    rawCacheKey,
  };
}

function compileFontKeyPlanCached(font, stats) {
  if (!font || typeof font !== 'object') return null;
  const rawFamily = safeGet(font, 'family');
  const rawFontFamily = safeGet(font, 'fontFamily');
  const rawWeight = safeGet(font, 'weight');
  const rawStyle = safeGet(font, 'style');
  const rawSizePx = safeGet(font, 'sizePx');
  const rawFontSizePx = safeGet(font, 'fontSizePx');
  const rawKeyPrefix = safeGet(font, 'keyPrefix');
  const rawCacheKey = safeGet(font, 'cacheKey');
  const cached = FONT_KEY_PLAN_CACHE.get(font);
  if (cached !== undefined
    && Object.is(cached.rawFamily, rawFamily)
    && Object.is(cached.rawFontFamily, rawFontFamily)
    && Object.is(cached.rawWeight, rawWeight)
    && Object.is(cached.rawStyle, rawStyle)
    && Object.is(cached.rawSizePx, rawSizePx)
    && Object.is(cached.rawFontSizePx, rawFontSizePx)
    && Object.is(cached.rawKeyPrefix, rawKeyPrefix)
    && Object.is(cached.rawCacheKey, rawCacheKey)) {
    return cached;
  }
  // Front-cache hit: the same field tuple as the last interned plan that is
  // still resident in the intern table (exact counter parity with the intern
  // Map hit below, without the intern-key string build).
  let plan;
  const last = FONT_KEY_PLAN_LAST;
  if (last !== null
    && last.internEvicted !== true
    && Object.is(last.rawFamily, rawFamily)
    && Object.is(last.rawFontFamily, rawFontFamily)
    && Object.is(last.rawWeight, rawWeight)
    && Object.is(last.rawStyle, rawStyle)
    && Object.is(last.rawSizePx, rawSizePx)
    && Object.is(last.rawFontSizePx, rawFontSizePx)
    && Object.is(last.rawKeyPrefix, rawKeyPrefix)
    && Object.is(last.rawCacheKey, rawCacheKey)) {
    plan = last;
    if (stats) stats.planInternHits += 1;
  } else {
    const internKey = fontPlanInternKey(rawFamily, rawFontFamily, rawWeight, rawStyle, rawSizePx, rawFontSizePx, rawKeyPrefix, rawCacheKey);
    if (internKey !== null) {
      plan = FONT_KEY_PLAN_INTERN.get(internKey);
      if (plan !== undefined) {
        if (stats) stats.planInternHits += 1;
      } else {
        plan = buildFontKeyPlan(font, rawFamily, rawFontFamily, rawWeight, rawStyle, rawSizePx, rawFontSizePx, rawKeyPrefix, rawCacheKey);
        if (stats) stats.planInternMisses += 1;
        if (FONT_KEY_PLAN_INTERN.size >= FONT_KEY_PLAN_INTERN_LIMIT) fontPlanEvictOldestIntern();
        FONT_KEY_PLAN_INTERN.set(internKey, plan);
      }
      FONT_KEY_PLAN_LAST = plan;
    } else {
      plan = buildFontKeyPlan(font, rawFamily, rawFontFamily, rawWeight, rawStyle, rawSizePx, rawFontSizePx, rawKeyPrefix, rawCacheKey);
      FONT_KEY_PLAN_LAST = null;
    }
  }
  FONT_KEY_PLAN_CACHE.set(font, plan);
  return plan;
}

// Four-phase key suffixes indexed by the 0..3 phase quantized in emitGlyphQuads
// (q = round(penX * 4); phase = ((q % 4) + 4) % 4, same as atlas-plan selectPhase).
const PHASE_KEY_SUFFIXES = Object.freeze(['|p0', '|p1', '|p2', '|p3']);

function finiteOrZeroNumber(value) {
  const n = safeNumber(value);
  return n === null || n === 0 ? 0 : n;
}

function resolvePlatformAdvance(raster, font, cp, extra) {
  const advanceFrom = (value, source) => {
    const n = safeNumber(value);
    return n === null ? null : { advancePx: n, advanceSource: source };
  };
  const fromOption = advanceFrom(safeGet(extra, 'advancePx'), 'option');
  if (fromOption) return fromOption;
  const fromRasterPx = advanceFrom(safeGet(raster, 'advancePx'), 'raster');
  if (fromRasterPx) return fromRasterPx;
  const fromRaster = advanceFrom(safeGet(raster, 'advance'), 'raster');
  if (fromRaster) return fromRaster;
  const provider = safeGet(extra, 'metricsProvider') || safeGet(extra, 'fontMetricsProvider') || safeGet(extra, 'shaper')
    || (font && typeof safeGet(font, 'getAdvance') === 'function' ? font : null);
  const providerGetAdvance = provider ? safeGet(provider, 'getAdvance') : undefined;
  if (provider && typeof providerGetAdvance === 'function') {
    try {
      const raw = providerGetAdvance.length >= 2 ? providerGetAdvance.call(provider, font, cp) : providerGetAdvance.call(provider, cp);
      const fromProvider = advanceFrom(raw, 'metrics-provider');
      if (fromProvider) return fromProvider;
    } catch (err) {
      // 度量 provider 失败不阻断栅格化；advancePx 记为 unresolved 由上层补全
    }
  }
  return { advancePx: null, advanceSource: 'unresolved' };
}

// ---------------------------------------------------------------------------
// M404 RES-1: feature-detected Rust atlas-plan kernel wiring + JS fallback
// ---------------------------------------------------------------------------

const ATLAS_PLAN_KERNEL_OPTION_KEYS = Object.freeze([
  'atlasPlanKernel',
  'planKernel',
  'kernel',
]);

const ATLAS_PLAN_KERNEL_SOURCE_KEYS = Object.freeze([
  'adapter',
  'fontCoreAdapter',
  'fontCore',
  'core',
  'exports',
  'fontExports',
  'wasmExports',
  'instance',
]);

// Feature detection for a single injected source. Accepts a `plan(request)`
// facade/function, a font-core adapter carrying `hasAtlasPlan` + `planAtlas`,
// or a wasm binding (exports table, `{ exports, memory }` wrapper or Instance)
// whose exports include the three additive `fs_atlas_plan*` functions. Returns
// null when the source has no atlas-plan surface (e.g. the default 18-export
// dist), which keeps the caller on the JS fallback path. A source that does
// carry the surface but fails kernel construction (e.g. invalid memory) throws
// fail-closed instead of degrading to null.
function atlasPlanKernelFromSource(source) {
  if (source === undefined || source === null) return null;
  if (typeof source === 'function') return { plan: source };
  if (typeof source !== 'object') return null;
  const planFn = safeGet(source, 'plan');
  if (typeof planFn === 'function') return source;
  const planAtlasFn = safeGet(source, 'planAtlas');
  if (typeof planAtlasFn === 'function' && safeGet(source, 'hasAtlasPlan') === true) {
    return { plan: (request) => planAtlasFn.call(source, request) };
  }
  const rawExports = safeGet(source, 'exports');
  const exportsTable = rawExports && typeof rawExports === 'object' ? rawExports : source;
  if (hasAtlasPlanExports(exportsTable)) {
    const memory = safeGet(source, 'memory');
    if (memory && typeof memory === 'object') return createAtlasPlanKernel({ exports: exportsTable, memory });
    return createAtlasPlanKernel(source);
  }
  return null;
}

/**
 * Feature-detect the optional atlas-plan kernel from an injected source.
 * Returns a `{ plan(request) }` facade or `null` when the source has no
 * atlas-plan surface (JS fallback). A source that advertises the surface but
 * fails kernel construction (invalid memory, malformed binding) throws the
 * typed `AtlasPlanKernelError` instead of being swallowed into null.
 */
export function detectAtlasPlanKernel(source) {
  return atlasPlanKernelFromSource(source);
}

// Human-readable reason an explicitly supplied kernel source was rejected:
// names the missing additive exports (e.g. an ABI-5 core without the
// atlas-plan profile surface) instead of a generic type error.
function atlasPlanSourceDefect(source) {
  if (source === undefined || source === null) return 'source is empty';
  if (typeof source !== 'object' && typeof source !== 'function') return `source is a ${typeof source}`;
  const planAtlasFn = safeGet(source, 'planAtlas');
  if (typeof planAtlasFn === 'function' && safeGet(source, 'hasAtlasPlan') !== true) {
    const missing = safeGet(source, 'atlasPlanMissing');
    if (missing && typeof missing.length === 'number') {
      return `font-core adapter lacks atlas-plan exports: ${Array.from(missing).join(', ')}`;
    }
    return 'font-core adapter reports hasAtlasPlan=false';
  }
  const rawExports = safeGet(source, 'exports');
  const exportsTable = rawExports && typeof rawExports === 'object' ? rawExports : source;
  const missing = [];
  for (let i = 0; i < KERNEL_ATLAS_PLAN_ABI.FUNCTIONS.length; i += 1) {
    const name = KERNEL_ATLAS_PLAN_ABI.FUNCTIONS[i];
    if (typeof safeGet(exportsTable, name) !== 'function') missing.push(name);
  }
  if (missing.length > 0 && missing.length < KERNEL_ATLAS_PLAN_ABI.FUNCTIONS.length) {
    return `source is missing atlas-plan exports: ${missing.join(', ')}`;
  }
  return 'source carries no atlas-plan surface (expected plan(request), a font-core adapter with hasAtlasPlan, or wasm exports carrying fs_atlas_plan/fs_atlas_plan_output_ptr/fs_atlas_plan_output_len)';
}

// M536: module-level default atlas-plan kernel provider. `font-engine.mjs`
// binds it for the lifetime of an assembly font engine that carries a core
// with the `fs_atlas_plan*` surface so standalone `planGlyphAtlas` calls (and
// atlases created without an explicit kernel option) use the Rust planner by
// default. Explicit per-call options always win; an explicit null kernel
// option disables the kernel for that call.
let atlasPlanKernelProvider = null;

/**
 * Register the module-level atlas-plan kernel provider: a `{ plan }` facade,
 * a font-core adapter (`hasAtlasPlan` + `planAtlas`), a wasm binding
 * (`{ exports, memory }`, raw exports table or Instance), a zero-arg function
 * returning one of those (or `null`), or `null`/`undefined` to clear.
 * Stores the value verbatim (null/undefined normalize to null) and returns the
 * stored value so callers can LIFO-restore by comparing
 * `getAtlasPlanKernelProvider() === installed`.
 */
export function setAtlasPlanKernelProvider(provider) {
  if (provider === null || provider === undefined) {
    atlasPlanKernelProvider = null;
    return null;
  }
  if (typeof provider !== 'function' && typeof provider !== 'object') {
    throw new TypeError(
      'glyph-atlas: atlas-plan kernel provider must be a function, binding object, adapter or null',
    );
  }
  atlasPlanKernelProvider = provider;
  return provider;
}

/** The exact value currently installed as the module atlas-plan kernel provider (or null). */
export function getAtlasPlanKernelProvider() {
  return atlasPlanKernelProvider;
}

/**
 * Whether `options` explicitly carries an atlas-plan kernel/source option
 * (`kernel` / `atlasPlanKernel` / `planKernel` or `adapter` / `fontCore` /
 * `exports` / `instance` ...) with a defined value, including an explicit
 * `null` disable. `createAssemblyFontEngine` uses this to decide whether it may
 * inject its own kernel into atlas options.
 */
export function hasAtlasPlanKernelOption(options) {
  if (!options || typeof options !== 'object') return false;
  for (let i = 0; i < ATLAS_PLAN_KERNEL_OPTION_KEYS.length; i += 1) {
    if (safeGet(options, ATLAS_PLAN_KERNEL_OPTION_KEYS[i]) !== undefined) return true;
  }
  for (let i = 0; i < ATLAS_PLAN_KERNEL_SOURCE_KEYS.length; i += 1) {
    if (safeGet(options, ATLAS_PLAN_KERNEL_SOURCE_KEYS[i]) !== undefined) return true;
  }
  return false;
}

function resolveProviderAtlasPlanKernel() {
  const provider = atlasPlanKernelProvider;
  if (provider === null || provider === undefined) return null;
  let source = provider;
  if (typeof provider === 'function') {
    try {
      source = provider();
    } catch (error) {
      throw new TypeError(
        `glyph-atlas: atlas-plan kernel provider threw: ${safeString(error && error.message) ?? 'unknown error'}`,
        { cause: error },
      );
    }
  }
  if (source === null || source === undefined) return null;
  const kernel = atlasPlanKernelFromSource(source);
  if (!kernel) {
    throw new TypeError(
      `glyph-atlas: atlas-plan kernel provider returned an invalid source (${atlasPlanSourceDefect(source)})`,
    );
  }
  return kernel;
}

function resolveAtlasPlanKernel(options) {
  if (options && typeof options === 'object') {
    for (let i = 0; i < ATLAS_PLAN_KERNEL_OPTION_KEYS.length; i += 1) {
      const key = ATLAS_PLAN_KERNEL_OPTION_KEYS[i];
      const raw = safeGet(options, key);
      // Explicit null disables the kernel (and the provider) for this call.
      if (raw === null) return null;
      if (raw === undefined) continue;
      const kernel = atlasPlanKernelFromSource(raw);
      if (!kernel) {
        throw new TypeError(
          `glyph-atlas: options.${key} is not an atlas-plan kernel (${atlasPlanSourceDefect(raw)})`,
        );
      }
      return kernel;
    }
    let explicitSource = false;
    for (let i = 0; i < ATLAS_PLAN_KERNEL_SOURCE_KEYS.length; i += 1) {
      const raw = safeGet(options, ATLAS_PLAN_KERNEL_SOURCE_KEYS[i]);
      if (raw === undefined || raw === null) continue;
      explicitSource = true;
      const kernel = atlasPlanKernelFromSource(raw);
      if (kernel) return kernel;
    }
    // An explicit source option wins over the provider even when it lacks the
    // atlas-plan surface (feature-detected JS fallback for that call).
    if (explicitSource) return null;
  }
  return resolveProviderAtlasPlanKernel();
}

function readAtlasPlanInteger(request, key, fallback, min, max, required = false) {
  const raw = safeGet(request, key);
  if (raw === undefined) {
    if (required) throw new RangeError(`planGlyphAtlas request requires ${key}`);
    return fallback;
  }
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new RangeError(`planGlyphAtlas ${key} must be an integer in ${min}..${max}, got ${safeString(raw) ?? typeof raw}`);
  }
  return raw;
}

function normalizeAtlasPlanGlyph(glyph, index) {
  let width;
  let height;
  if (Array.isArray(glyph)) {
    width = glyph[0];
    height = glyph[1];
  } else if (glyph && typeof glyph === 'object') {
    width = safeGet(glyph, 'width');
    height = safeGet(glyph, 'height');
  } else {
    throw new TypeError(`planGlyphAtlas glyphs[${index}] must be { width, height } or [width, height]`);
  }
  if (typeof width !== 'number' || !Number.isInteger(width) || width < 0 || width > 0xffffffff) {
    throw new RangeError(`planGlyphAtlas glyphs[${index}].width must be a u32 integer, got ${safeString(width) ?? typeof width}`);
  }
  if (typeof height !== 'number' || !Number.isInteger(height) || height < 0 || height > 0xffffffff) {
    throw new RangeError(`planGlyphAtlas glyphs[${index}].height must be a u32 integer, got ${safeString(height) ?? typeof height}`);
  }
  return [width, height];
}

function normalizeAtlasPlanRequest(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new TypeError('planGlyphAtlas request must be an object { pageWidth, pageHeight, padding, gap, maxPages, glyphs }');
  }
  const pageWidth = readAtlasPlanInteger(request, 'pageWidth', undefined, 1, KERNEL_ATLAS_PLAN_ABI.MAX_DIM, true);
  const pageHeight = readAtlasPlanInteger(request, 'pageHeight', undefined, 1, KERNEL_ATLAS_PLAN_ABI.MAX_DIM, true);
  const padding = readAtlasPlanInteger(request, 'padding', 0, 0, KERNEL_ATLAS_PLAN_ABI.MAX_DIM);
  const gap = readAtlasPlanInteger(request, 'gap', padding, 0, KERNEL_ATLAS_PLAN_ABI.MAX_DIM);
  const maxPages = readAtlasPlanInteger(request, 'maxPages', 1, 1, 0xffffffff);
  const rawGlyphs = safeGet(request, 'glyphs');
  if (!Array.isArray(rawGlyphs)) {
    throw new TypeError('planGlyphAtlas request requires a glyphs array');
  }
  const count = rawGlyphs.length;
  if (!Number.isInteger(count) || count < 0) {
    throw new RangeError('planGlyphAtlas glyphs length must be a non-negative integer');
  }
  if (count > KERNEL_ATLAS_PLAN_ABI.MAX_GLYPHS) {
    throw new RangeError(`planGlyphAtlas glyph count ${count} exceeds cap ${KERNEL_ATLAS_PLAN_ABI.MAX_GLYPHS}`);
  }
  const glyphs = new Array(count);
  for (let i = 0; i < count; i += 1) glyphs[i] = normalizeAtlasPlanGlyph(rawGlyphs[i], i);
  return { pageWidth, pageHeight, padding, gap, maxPages, glyphs };
}

function canonicalAtlasPlanResult(result, count) {
  if (!result || typeof result !== 'object' || result.ok !== true) {
    throw new RangeError('planGlyphAtlas kernel returned no plan (expected { ok: true, ... })');
  }
  const pageCount = result.pageCount;
  const placedCount = result.placedCount;
  const failedCount = result.failedCount;
  if (!Number.isInteger(pageCount) || pageCount < 0
    || !Number.isInteger(placedCount) || placedCount < 0
    || !Number.isInteger(failedCount) || failedCount < 0
    || placedCount + failedCount !== count) {
    throw new RangeError(
      `planGlyphAtlas kernel returned inconsistent counts (pageCount=${safeString(pageCount)}, placed=${safeString(placedCount)}, failed=${safeString(failedCount)}, expected ${count})`,
    );
  }
  const glyphsRaw = result.glyphs;
  const pagesRaw = result.pages;
  if (!Array.isArray(glyphsRaw) || glyphsRaw.length !== count) {
    throw new RangeError(`planGlyphAtlas kernel returned ${Array.isArray(glyphsRaw) ? glyphsRaw.length : 'no'} glyph records (expected ${count})`);
  }
  if (!Array.isArray(pagesRaw) || pagesRaw.length !== pageCount) {
    throw new RangeError(`planGlyphAtlas kernel returned ${Array.isArray(pagesRaw) ? pagesRaw.length : 'no'} page records (expected ${pageCount})`);
  }
  const glyphs = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const g = glyphsRaw[i];
    const pageIndex = safeGet(g, 'pageIndex');
    const x = safeGet(g, 'x');
    const y = safeGet(g, 'y');
    const status = safeGet(g, 'status');
    if (!Number.isInteger(pageIndex) || pageIndex < 0
      || !Number.isInteger(x) || x < 0
      || !Number.isInteger(y) || y < 0
      || !Number.isInteger(status) || status < 0 || status > 2) {
      throw new RangeError(`planGlyphAtlas kernel returned a malformed glyph record at index ${i}`);
    }
    if (status === KERNEL_ATLAS_PLAN_STATUS.PLACED) {
      if (pageIndex >= pageCount) {
        throw new RangeError(`planGlyphAtlas kernel placed glyph ${i} on page ${pageIndex} of ${pageCount}`);
      }
    } else if (pageIndex !== 0 || x !== 0 || y !== 0) {
      throw new RangeError(`planGlyphAtlas kernel failed glyph ${i} must be recorded at (0, 0) on page 0`);
    }
    glyphs[i] = {
      pageIndex,
      x,
      y,
      status,
      statusName: KERNEL_ATLAS_PLAN_STATUS_NAMES[status],
      placed: status === KERNEL_ATLAS_PLAN_STATUS.PLACED,
    };
  }
  const pages = new Array(pageCount);
  for (let i = 0; i < pageCount; i += 1) {
    const p = pagesRaw[i];
    const cursorX = safeGet(p, 'cursorX');
    const cursorY = safeGet(p, 'cursorY');
    const shelfHeight = safeGet(p, 'shelfHeight');
    if (!Number.isInteger(cursorX) || cursorX < 0
      || !Number.isInteger(cursorY) || cursorY < 0
      || !Number.isInteger(shelfHeight) || shelfHeight < 0) {
      throw new RangeError(`planGlyphAtlas kernel returned a malformed page record at index ${i}`);
    }
    pages[i] = { cursorX, cursorY, shelfHeight };
  }
  return { ok: true, pageCount, placedCount, failedCount, glyphs, pages };
}

function planGlyphAtlasJs(normalized) {
  const { pageWidth, pageHeight, padding, gap, maxPages, glyphs } = normalized;
  const placedGlyph = (pageIndex, x, y) => ({
    pageIndex,
    x,
    y,
    status: KERNEL_ATLAS_PLAN_STATUS.PLACED,
    statusName: KERNEL_ATLAS_PLAN_STATUS_NAMES[KERNEL_ATLAS_PLAN_STATUS.PLACED],
    placed: true,
  });
  const failedGlyph = (status) => ({
    pageIndex: 0,
    x: 0,
    y: 0,
    status,
    statusName: KERNEL_ATLAS_PLAN_STATUS_NAMES[status],
    placed: false,
  });
  if (gap === padding) {
    // Canonical JS oracle for the production glyph-atlas contract
    // (gap === padding): createGlyphAtlas + addGlyph with overflowPolicy 'fail'
    // on a fresh atlas.
    const atlas = createGlyphAtlas({
      maxWidth: pageWidth,
      maxHeight: pageHeight,
      padding,
      format: 'r8',
      maxPages,
      overflowPolicy: 'fail',
      // The JS oracle never binds the module kernel provider: this call is the
      // unbound reference path (M536).
      kernel: null,
    });
    const outGlyphs = new Array(glyphs.length);
    let placedCount = 0;
    for (let i = 0; i < glyphs.length; i += 1) {
      const [width, height] = glyphs[i];
      const info = atlas.addGlyph({ key: `plan-${i}`, width, height });
      if (info) {
        placedCount += 1;
        outGlyphs[i] = placedGlyph(info.pageIndex, info.x, info.y);
      } else {
        const code = atlas.lastError ? atlas.lastError.code : undefined;
        if (code === ATLAS_ADD_ERROR.GLYPH_TOO_LARGE) {
          outGlyphs[i] = failedGlyph(KERNEL_ATLAS_PLAN_STATUS.GLYPH_TOO_LARGE);
        } else if (code === ATLAS_ADD_ERROR.MAX_PAGES) {
          outGlyphs[i] = failedGlyph(KERNEL_ATLAS_PLAN_STATUS.MAX_PAGES);
        } else {
          throw new RangeError(`planGlyphAtlas JS oracle failed with unexpected atlas error ${safeString(code) ?? typeof code}`);
        }
      }
    }
    const pages = atlas.getPages().map((page) => ({
      cursorX: page.shelf.cursorX,
      cursorY: page.shelf.cursorY,
      shelfHeight: page.shelf.shelfHeight,
    }));
    return { ok: true, pageCount: pages.length, placedCount, failedCount: glyphs.length - placedCount, glyphs: outGlyphs, pages };
  }
  // Arbitrary gap (kernel-only parameter): the canonical page-surface shelf
  // allocator with the same fresh-atlas reverse page scan.
  const surfaces = [];
  const fitsBlank = (width, height) => padding + width <= pageWidth - padding && padding + height <= pageHeight - padding;
  const newSurface = () => createGlyphPageSurface({ width: pageWidth, height: pageHeight, format: 'r8', padding, gap });
  const outGlyphs = new Array(glyphs.length);
  let placedCount = 0;
  for (let i = 0; i < glyphs.length; i += 1) {
    const [width, height] = glyphs[i];
    if (width === 0 || height === 0) {
      if (surfaces.length === 0) surfaces.push(newSurface());
      placedCount += 1;
      outGlyphs[i] = placedGlyph(surfaces.length - 1, 0, 0);
      continue;
    }
    if (!fitsBlank(width, height)) {
      outGlyphs[i] = failedGlyph(KERNEL_ATLAS_PLAN_STATUS.GLYPH_TOO_LARGE);
      continue;
    }
    let pageIndex = -1;
    let spot = null;
    for (let p = surfaces.length - 1; p >= 0; p -= 1) {
      const alloc = surfaces[p].alloc(width, height);
      if (alloc) {
        pageIndex = p;
        spot = alloc;
        break;
      }
    }
    if (!spot && surfaces.length < maxPages) {
      surfaces.push(newSurface());
      pageIndex = surfaces.length - 1;
      spot = surfaces[pageIndex].alloc(width, height);
      if (!spot) {
        surfaces.pop();
        pageIndex = -1;
      }
    }
    if (spot) {
      placedCount += 1;
      outGlyphs[i] = placedGlyph(pageIndex, spot.x, spot.y);
    } else {
      outGlyphs[i] = failedGlyph(KERNEL_ATLAS_PLAN_STATUS.MAX_PAGES);
    }
  }
  const pages = surfaces.map((surface) => ({
    cursorX: surface.shelf.cursorX,
    cursorY: surface.shelf.cursorY,
    shelfHeight: surface.shelf.shelfHeight,
  }));
  return { ok: true, pageCount: pages.length, placedCount, failedCount: glyphs.length - placedCount, glyphs: outGlyphs, pages };
}

/**
 * Plan fresh-atlas glyph shelf placements with the feature-detected Rust
 * `atlas-plan` kernel when an injected source carries the three additive
 * `fs_atlas_plan*` exports, and with the canonical JS shelf packing oracle
 * otherwise. The JS `createGlyphAtlas` path stays the production default.
 *
 * Request: `{ pageWidth, pageHeight, padding = 0, gap = padding, maxPages = 1,
 * glyphs: [{ width, height } | [width, height], ...] }`.
 *
 * Returns `{ ok: true, pageCount, placedCount, failedCount, glyphs, pages }`
 * (`glyphs[i] = { pageIndex, x, y, status, statusName, placed }`,
 * `pages[i] = { cursorX, cursorY, shelfHeight }`); the chosen backend is
 * exposed as the non-enumerable `backend` property (`'kernel'` | `'js'`).
 *
 * Options may carry the kernel source as `kernel` / `atlasPlanKernel` /
 * `planKernel`, or as `adapter` / `fontCore` / `exports` / `instance` etc.
 * (feature-detected; a source without the atlas-plan surface falls back to JS
 * for that call). When no kernel/source option is supplied, the module-level
 * provider installed via `setAtlasPlanKernelProvider` supplies the kernel; an
 * explicit `null` kernel option disables the kernel for this call. A provider
 * that returns an invalid source throws a TypeError (fail-closed, never a
 * silent JS fallback).
 */
export function planGlyphAtlas(request, options = {}) {
  const normalized = normalizeAtlasPlanRequest(request);
  const kernel = resolveAtlasPlanKernel(options);
  let result;
  let backend;
  if (kernel) {
    result = kernel.plan({
      pageWidth: normalized.pageWidth,
      pageHeight: normalized.pageHeight,
      padding: normalized.padding,
      gap: normalized.gap,
      maxPages: normalized.maxPages,
      glyphs: normalized.glyphs,
    });
    backend = GLYPH_ATLAS_PLAN_BACKEND.KERNEL;
  } else {
    result = planGlyphAtlasJs(normalized);
    backend = GLYPH_ATLAS_PLAN_BACKEND.JS;
  }
  const plan = canonicalAtlasPlanResult(result, normalized.glyphs.length);
  Object.defineProperty(plan, 'backend', { value: backend, enumerable: false });
  return plan;
}

export function createGlyphAtlas(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const paddingProbe = tryGet(opts, 'padding');
  const rawPadding = paddingProbe.value;
  if (typeof rawPadding === 'symbol') {
    throw new RangeError('atlas padding must be a non-negative finite number');
  }
  const maxWidthProbe = tryGet(opts, 'maxWidth');
  const maxHeightProbe = tryGet(opts, 'maxHeight');
  const formatProbe = tryGet(opts, 'format');
  const maxPagesProbe = tryGet(opts, 'maxPages');
  const overflowProbe = tryGet(opts, 'overflowPolicy');
  const evictProbe = tryGet(opts, 'evict');
  if (!maxWidthProbe.ok || !maxHeightProbe.ok || !formatProbe.ok || !maxPagesProbe.ok || !overflowProbe.ok || !evictProbe.ok || !paddingProbe.ok) {
    throw new RangeError('atlas options must be readable plain values');
  }
  const maxWidth = toNonNegInt(maxWidthProbe.value, ATLAS_DEFAULTS.maxWidth);
  const maxHeight = toNonNegInt(maxHeightProbe.value, ATLAS_DEFAULTS.maxHeight);
  const padding = toNonNegInt(rawPadding, ATLAS_DEFAULTS.padding);
  const rawFormat = formatProbe.value;
  const format = normalizeFormat(
    rawFormat === undefined || rawFormat === null || rawFormat === '' ? ATLAS_DEFAULTS.format : rawFormat,
  );
  const maxPages = toNonNegInt(maxPagesProbe.value, ATLAS_DEFAULTS.maxPages);
  const rawOverflowPolicy = overflowProbe.value;
  const overflowPolicy = rawOverflowPolicy
    || (evictProbe.value === true ? 'evict-lru' : ATLAS_DEFAULTS.overflowPolicy);

  if (format === null) {
    throw new RangeError('atlas format must be a string format name');
  }
  if (maxWidth <= 0 || maxHeight <= 0) {
    throw new RangeError(`atlas maxWidth and maxHeight must be positive integers, got ${maxWidth}x${maxHeight}`);
  }
  if (maxPages <= 0) {
    throw new RangeError(`atlas maxPages must be a positive integer, got ${maxPages}`);
  }
  if (overflowPolicy !== 'fail' && overflowPolicy !== 'evict-lru') {
    throw new RangeError(`unknown overflowPolicy "${safeString(overflowPolicy) ?? typeof overflowPolicy}" (expected 'fail' or 'evict-lru')`);
  }

  // M404 RES-1 / M536: feature-detect an optional atlas-plan kernel injected
  // through options (kernel / atlasPlanKernel / adapter / fontCore / exports
  // ...), or resolved from the module-level provider bound by the font engine.
  // Without an atlas-plan surface the atlas stays on the JS shelf packing path.
  const planKernel = resolveAtlasPlanKernel(opts);

  const pages = [];
  const glyphs = new Map();
  const aliases = new Map();
  // codePoint → Set<key> 与 key 首次入表序号：裸 cp 回查按 glyphs 的插入序取首个匹配记录，
  // 避免每次回查/淘汰全表线性扫描（M630 K4）；键重录且 cp 改变时同步维护，序号保留其 Map 原序位。
  const cpIndex = new Map();
  const cpFirstKey = new Map();
  const cpFirstOrder = new Map();
  const keyOrder = new Map();
  let keyOrderSeq = 0;
  // M503 GLYPHLOOKUP / M1007 ATLASLOOKUPEPOCH: fallback lookup 入参 key → { rec, epoch }。
  // rec 为 glyphs 内部 record 引用（负缓存为 null），与基线 lookupRecord 返回引用身份一致；
  // 任何 glyphs/aliases/cpIndex/keyOrder 变更都经 invalidateLookupMemo() bump lookupCacheEpoch
  // 并清空 memo（只改 rec.lastUsed 不 bump），epoch 相等即保证映射未变，命中直返 entry.rec。
  const fallbackKeyMemo = new Map();
  const FALLBACK_MEMO_LIMIT = 4096;
  let lookupCacheEpoch = 0;
  function invalidateLookupMemo() {
    lookupCacheEpoch += 1;
    fallbackKeyMemo.clear();
    fontKeyRecordBuckets.clear();
    fontKeyBucketList.length = 0;
    lastBucketPlan = null;
    lastBucketTable = null;
  }
  const placements = [];
  // O(1) placement removal (M52 round 2): each placement carries its index in
  // the shared `placements` array as a non-enumerable `_index`, so recordGlyph
  // replacement and LRU page eviction swap-remove instead of indexOf+splice
  // (which is O(n) per removal and O(n^2) for a full page clear). Fallback to
  // a linear scan keeps behaviour correct if an index ever drifts.
  function removePlacement(placement) {
    if (!placement) return;
    let idx = placement._index;
    if (idx === undefined || placements[idx] !== placement) {
      idx = placements.indexOf(placement);
      if (idx < 0) return;
    }
    const lastIdx = placements.length - 1;
    if (idx !== lastIdx) {
      const last = placements[lastIdx];
      placements[idx] = last;
      last._index = idx;
    }
    placements.pop();
  }
  let clock = 0;
  let lastError = null;
  // Monotonic mutation counter exposed to emitGlyphQuads' per-call lookup memo:
  // any table change (add/replace/clear/evict/alias) invalidates cached hits.
  let mutationVersion = 0;
  // GLYPHKEY: bounded two-level (fontKey → Map<codePointSlot, entry>) record cache.
  // - Outer key is the canonical interned font key plan object (or a canonical
  //   fallback-chain plan-key token), never a freshly concatenated string per glyph.
  // - Inner key is the integer codePoint slot (cp*5 + phase slot), never a string.
  // - Positive entries hold internal record references and are verified on hit by
  //   one O(1) authoritative check: glyphs.get(rec.key) === rec (record still owns
  //   its slot in the authoritative glyph Map — not evicted or replaced).
  // - Negative entries (entry.rec === null) are verified by mutationVersion equality:
  //   every glyph insertion, page alloc, eviction (clearDynamicPage), alias insert,
  //   preset load and clear() bumps mutationVersion, invalidating stale misses.
  // - Bounds: at most GLYPH_RECORD_FONT_BUCKET_LIMIT (8) fontKey buckets and
  //   GLYPH_RECORD_BUCKET_ENTRY_LIMIT (8192) entries per bucket; exceeding buckets
  //   evicts the oldest bucket, exceeding per-bucket entries clears that bucket.
  const GLYPH_RECORD_FONT_BUCKET_LIMIT = 8;
  const GLYPH_RECORD_BUCKET_ENTRY_LIMIT = 8192;
  const fontKeyRecordBuckets = new Map();
  const fontKeyBucketList = [];
  // Single-entry cache for the most recently used record bucket (the common
  // emitGlyphQuads hot path resolves thousands of glyphs against one planKey).
  let lastBucketPlan = null;
  let lastBucketTable = null;
  // Per-instance GLYPHKEY cache counters (never shared across atlas instances).
  const glyphKeyCacheStats = {
    planInternHits: 0,
    planInternMisses: 0,
    recordCacheHits: 0,
    recordCacheMisses: 0,
    bucketEvictions: 0,
    entryEvictions: 0,
  };
  function readGlyphKeyCacheStats() {
    return {
      planInternHits: glyphKeyCacheStats.planInternHits,
      planInternMisses: glyphKeyCacheStats.planInternMisses,
      planInternSize: FONT_KEY_PLAN_INTERN.size,
      recordCacheHits: glyphKeyCacheStats.recordCacheHits,
      recordCacheMisses: glyphKeyCacheStats.recordCacheMisses,
      bucketEvictions: glyphKeyCacheStats.bucketEvictions,
      entryEvictions: glyphKeyCacheStats.entryEvictions,
    };
  }
  function resetGlyphKeyCacheStats() {
    glyphKeyCacheStats.planInternHits = 0;
    glyphKeyCacheStats.planInternMisses = 0;
    glyphKeyCacheStats.recordCacheHits = 0;
    glyphKeyCacheStats.recordCacheMisses = 0;
    glyphKeyCacheStats.bucketEvictions = 0;
    glyphKeyCacheStats.entryEvictions = 0;
  }
  function recordCacheBucketFor(planKey) {
    if (planKey === lastBucketPlan) return lastBucketTable;
    let table = fontKeyRecordBuckets.get(planKey);
    if (table === undefined) {
      table = new Map();
      fontKeyRecordBuckets.set(planKey, table);
      if (fontKeyRecordBuckets.size > GLYPH_RECORD_FONT_BUCKET_LIMIT) {
        const oldest = fontKeyBucketList.shift();
        fontKeyRecordBuckets.delete(oldest);
        if (oldest === lastBucketPlan) {
          lastBucketPlan = null;
          lastBucketTable = null;
        }
        glyphKeyCacheStats.bucketEvictions += 1;
      }
      fontKeyBucketList.push(planKey);
    }
    lastBucketPlan = planKey;
    lastBucketTable = table;
    return table;
  }

  // Interns fallback-chain candidate plans into a bounded set of canonical key tokens
  // so (primaryPlan, fallbackChain) combinations reuse one cache bucket per unique
  // candidate signature without per-call string concatenation on cache hits.
  const CHAIN_PLAN_KEY_LIMIT = 32;
  const chainPlanKeys = new Map();
  function chainPlanKey(plan, fallbackPlanList) {
    if (fallbackPlanList.length === 0) return plan;
    const parts = [plan.signature];
    for (let i = 0; i < fallbackPlanList.length; i += 1) parts.push(fallbackPlanList[i].signature);
    const sig = parts.join('\u0002');
    let token = chainPlanKeys.get(sig);
    if (token === undefined) {
      if (chainPlanKeys.size >= CHAIN_PLAN_KEY_LIMIT) chainPlanKeys.clear();
      token = { signature: sig };
      chainPlanKeys.set(sig, token);
    }
    return token;
  }

  function makePage({
    width: pageWidth = maxWidth,
    height: pageHeight = maxHeight,
    format: pageFormat = format,
    data = null,
    preset = false,
    source = undefined,
    shelfState = undefined,
  } = {}) {
    const w = toNonNegInt(pageWidth, maxWidth);
    const h = toNonNegInt(pageHeight, maxHeight);
    const fmt = normalizeFormat(pageFormat);
    const surface = createGlyphPageSurface({
      width: w,
      height: h,
      format: fmt,
      padding,
      gap: padding,
      data,
      shelf: shelfState && typeof shelfState === 'object' ? shelfState : undefined,
    });
    const page = {
      pageIndex: pages.length,
      width: w,
      height: h,
      format: fmt,
      data: surface.getPixels(),
      preset: Boolean(preset),
      source,
      glyphCount: 0,
      shelf: surface.shelf,
      placements: [],
    };
    // Non-enumerable canonical surface hooks: the uploader's page tracking
    // (getPixels/consumeDirtyRects/getDirtyRects) treats glyph-atlas pages and
    // glyph-page allocators identically without changing the enumerable page
    // shape (atlas-tracker/page signatures iterate known fields). Descriptors
    // stay writable+configurable and match the historical defineHidden
    // contract, applied in one Object.defineProperties call per page.
    Object.defineProperties(page, {
      [PAGE_SURFACE]: { value: surface, writable: true, enumerable: false, configurable: true },
      getPixels: { value: () => surface.getPixels(), writable: true, enumerable: false, configurable: true },
      getDirtyRects: { value: () => surface.getDirtyRects(), writable: true, enumerable: false, configurable: true },
      consumeDirtyRects: { value: () => surface.consumeDirtyRects(), writable: true, enumerable: false, configurable: true },
    });
    pages.push(page);
    return page;
  }

  function fail(code, message, extra = {}) {
    lastError = { ok: false, code, reason: code, message, ...extra };
    return null;
  }

  function formatLocation(page, x, y, width, height) {
    const uv = page[PAGE_SURFACE].uvRect(x, y, width, height);
    return {
      pageIndex: page.pageIndex,
      x: uv.x,
      y: uv.y,
      u0: uv.u0,
      v0: uv.v0,
      u1: uv.u1,
      v1: uv.v1,
      width: uv.width,
      height: uv.height,
    };
  }

  function isIndexableCodePoint(cp) {
    return normalizeIndexableCodePoint(cp) === cp;
  }

  function addToCodePointIndex(key, cp) {
    if (!isIndexableCodePoint(cp)) return;
    let keys = cpIndex.get(cp);
    if (!keys) {
      keys = new Set();
      cpIndex.set(cp, keys);
    }
    keys.add(key);
    const order = keyOrder.get(key);
    if (order !== undefined) {
      const curOrder = cpFirstOrder.get(cp);
      if (curOrder === undefined || order < curOrder) {
        cpFirstOrder.set(cp, order);
        cpFirstKey.set(cp, key);
      }
    }
    invalidateLookupMemo();
  }

  function removeFromCodePointIndex(key, cp) {
    if (!isIndexableCodePoint(cp)) return;
    const keys = cpIndex.get(cp);
    if (!keys) return;
    keys.delete(key);
    if (keys.size === 0) {
      cpIndex.delete(cp);
      cpFirstKey.delete(cp);
      cpFirstOrder.delete(cp);
    } else if (cpFirstKey.get(cp) === key) {
      let nextKey;
      let nextOrder = Infinity;
      for (const candidateKey of keys) {
        const order = keyOrder.get(candidateKey);
        if (order !== undefined && order < nextOrder) {
          nextOrder = order;
          nextKey = candidateKey;
        }
      }
      if (nextKey === undefined) {
        cpIndex.delete(cp);
        cpFirstKey.delete(cp);
        cpFirstOrder.delete(cp);
      } else {
        cpFirstKey.set(cp, nextKey);
        cpFirstOrder.set(cp, nextOrder);
      }
    }
    invalidateLookupMemo();
  }

  function recordGlyph(rawEntry, page, x, y, isPreset, resolved) {
    mutationVersion += 1;
    const entry = rawEntry && typeof rawEntry === 'object' ? rawEntry : {};
    // addGlyph hands over the already-validated key/width/height (single read) so
    // the packed slot and the recorded rect always use identical dimensions.
    const key = resolved ? resolved.key : safeGet(entry, 'key');
    const width = resolved ? resolved.width : toNonNegInt(safeGet(entry, 'width'), 0);
    const height = resolved ? resolved.height : toNonNegInt(safeGet(entry, 'height'), 0);
    const loc = formatLocation(page, x, y, width, height);
    const rawCodePoint = safeGet(entry, 'codePoint');
    const inferredCp = rawCodePoint !== undefined
      ? normalizeIndexableCodePoint(rawCodePoint)
      : lookupCodePoint(key);
    const prev = glyphs.get(key);
    if (prev) {
      removePlacement(prev[RECORD_PLACEMENT]);
      if (prev.codePoint !== inferredCp) removeFromCodePointIndex(key, prev.codePoint);
    }
    if (!keyOrder.has(key)) {
      keyOrder.set(key, ++keyOrderSeq);
      invalidateLookupMemo();
    }
    clock += 1;
    const rawBearingX = finiteOrZeroNumber(safeGet(entry, 'bearingX'));
    const rawAnchorX = safeGet(entry, 'anchorX');
    const rawPenOffsetX = safeGet(entry, 'penOffsetX');
    const anchorX = rawAnchorX !== undefined
      ? finiteOrZeroNumber(rawAnchorX)
      : (rawPenOffsetX !== undefined ? -finiteOrZeroNumber(rawPenOffsetX) : -rawBearingX);
    // penOffsetX：pen 原点到字形位图左缘的偏移（quadLeft = penScreenX + penOffsetX）。
    // 常规字形 penOffsetX = bearingX（LSB）；平台栅格化字形由 anchorX（位图内笔位）折算为 -anchorX。
    const penOffsetX = rawPenOffsetX !== undefined
      ? finiteOrZeroNumber(rawPenOffsetX)
      : (rawAnchorX !== undefined ? -finiteOrZeroNumber(rawAnchorX) : rawBearingX);
    const rawBaselineY = safeGet(entry, 'baselineY');
    const rawAnchorY = safeGet(entry, 'anchorY');
    const rawCharField = safeGet(entry, 'char');
    const baselineY = rawBaselineY !== undefined
      ? finiteOrZeroNumber(rawBaselineY)
      : (rawAnchorY !== undefined ? finiteOrZeroNumber(rawAnchorY) : 0);
    const anchorY = rawAnchorY !== undefined ? finiteOrZeroNumber(rawAnchorY) : baselineY;

    let advancePx;
    let advanceSource = safeGet(entry, 'advanceSource');
    const rawAdvancePx = safeGet(entry, 'advancePx');
    if (rawAdvancePx === undefined) {
      advancePx = width;
      if (!advanceSource) advanceSource = 'width-fallback';
    } else if (rawAdvancePx === null) {
      advancePx = null;
      if (!advanceSource) advanceSource = 'unresolved';
    } else {
      const adv = safeNumber(rawAdvancePx);
      advancePx = adv === null ? null : (adv === 0 ? 0 : adv);
      if (!advanceSource) advanceSource = adv !== null ? 'explicit' : 'unresolved';
    }

    const record = {
      key,
      pageIndex: loc.pageIndex,
      x: loc.x,
      y: loc.y,
      u0: loc.u0,
      v0: loc.v0,
      u1: loc.u1,
      v1: loc.v1,
      width: loc.width,
      height: loc.height,
      bearingX: rawBearingX,
      anchorX,
      anchorY,
      penOffsetX,
      baselineY,
      advancePx,
      advanceSource,
      codePoint: inferredCp,
      char: rawCharField !== undefined ? rawCharField : (normalizeIndexableCodePoint(inferredCp) !== null ? String.fromCodePoint(normalizeIndexableCodePoint(inferredCp)) : undefined),
      lastUsed: clock,
      preset: Boolean(isPreset),
    };
    const placement = new Placement(key, page.pageIndex, x, y, width, height);
    // `_index` is internal bookkeeping for O(1) swap-remove; the prototype
    // accessor keeps it off the enumerable shape so page.placements
    // enumeration (shape signatures in atlas-tracker) is unchanged.
    record[RECORD_PLACEMENT] = placement;
    glyphs.set(key, record);
    invalidateLookupMemo();
    addToCodePointIndex(key, inferredCp);
    placements.push(placement);
    placement._index = placements.length - 1;
    // 替换已有 key 时 prev 已摘除旧 placement：跨页替换先扣减旧页计数，新 key 才增加当前页计数，
    // 避免 page.glyphCount 与 getStats().glyphCount 漂移（同页重录或同批重复 key 不重复计数）。
    if (prev && prev.pageIndex !== page.pageIndex) {
      const prevPage = pages[prev.pageIndex];
      if (prevPage && prevPage.glyphCount > 0) prevPage.glyphCount -= 1;
    }
    if (!prev || prev.pageIndex !== page.pageIndex) page.glyphCount += 1;

    // 若调用方给了 R8 alpha 字节数组，经 canonical page surface 拷入页缓冲并记录脏矩形；
    // 其它宿主位图源保留在 source 由上传层处理。
    const rawData = safeGet(entry, 'data');
    if (!isPreset && rawData != null) {
      page[PAGE_SURFACE].writeSubRect(x, y, width, height, rawData);
    }
    return publicGlyphInfo(record);
  }

  function publicGlyphInfo(rec) {
    if (!rec) return null;
    return new GlyphInfo(rec);
  }

  // 页容量上限：字形 + 两侧 padding 是否能放进一张空白页（与当前是否满页 / 是否淘汰无关）。
  function fitsBlankPage(width, height) {
    return padding + width <= maxWidth - padding && padding + height <= maxHeight - padding;
  }

  function ensureSpaceFor(width, height) {
    // preset 页坐标由外部离线烘焙固定，动态字形只放在非 preset 页上（避免覆盖预烘焙字形）。
    for (let i = pages.length - 1; i >= 0; i -= 1) {
      const p = pages[i];
      if (p.preset) continue;
      const spot = p[PAGE_SURFACE].alloc(width, height);
      if (spot) return { page: p, spot };
    }

    // 先校验页容量上限，再做任何新建/淘汰：放不进空白页的字形绝不清空已有页。
    if (!fitsBlankPage(width, height)) return null;

    if (pages.length < maxPages) {
      const page = makePage({});
      const spot = page[PAGE_SURFACE].alloc(width, height);
      if (spot) return { page, spot };
      pages.pop();
      return null;
    }

    if (overflowPolicy === 'evict-lru') {
      // 找最旧的一个非 preset 页清空并重建 shelf（保证该页所有旧 key 一起失效，绝不留下悬空 UV）；
      // 上面已确认该字形放得进空白页，因此清空后的 victim 一定能放下，不会出现「淘汰成功但插入失败」。
      const victim = pickEvictionVictim();
      if (victim) {
        clearDynamicPage(victim);
        const spot = victim[PAGE_SURFACE].alloc(width, height);
        if (spot) return { page: victim, spot };
      }
    }
    return null;
  }

  // 单趟扫 glyphs 求每页最小 lastUsed，再按 pages 序选最旧非 preset 页（平局取页序在前者）；
  // 旧实现对每个候选页各扫全表，淘汰一次 O(pages×glyphs)，现为 O(glyphs+pages)。
  function pickEvictionVictim() {
    const oldestByPage = new Map();
    for (const rec of glyphs.values()) {
      const cur = oldestByPage.get(rec.pageIndex);
      if (cur === undefined || rec.lastUsed < cur) oldestByPage.set(rec.pageIndex, rec.lastUsed);
    }
    let victim = null;
    let victimOldest = Infinity;
    for (const p of pages) {
      if (p.preset) continue;
      const use = oldestByPage.has(p.pageIndex) ? oldestByPage.get(p.pageIndex) : Infinity;
      if (!victim || use < victimOldest) {
        victim = p;
        victimOldest = use;
      }
    }
    return victim;
  }

  function clearDynamicPage(page) {
    mutationVersion += 1;
    const staleKeys = new Set();
    for (const [k, rec] of glyphs.entries()) {
      if (rec.pageIndex === page.pageIndex) staleKeys.add(k);
    }
    for (const k of staleKeys) {
      const rec = glyphs.get(k);
      removeFromCodePointIndex(k, rec.codePoint);
      keyOrder.delete(k);
      glyphs.delete(k);
      invalidateLookupMemo();
      removePlacement(rec[RECORD_PLACEMENT]);
    }
    for (const [alias, target] of aliases.entries()) {
      if (staleKeys.has(target)) {
        aliases.delete(alias);
        invalidateLookupMemo();
      }
    }
    page.glyphCount = 0;
    // Canonical surface reset: zeroes the page pixels, replaces the shelf with
    // a fresh blank object (shelf identity change stays observable to the
    // uploader/atlas-tracker) and marks the whole page dirty.
    page.shelf = page[PAGE_SURFACE].reset();
    page.placements.length = 0;
  }

  function validateGlyphInput(g) {
    if (!g || typeof g !== 'object') {
      return { code: ATLAS_ADD_ERROR.INVALID_GLYPH, message: 'glyph must be an object' };
    }
    const key = safeGet(g, 'key');
    if (key === undefined || key === null || typeof key === 'symbol') {
      return { code: ATLAS_ADD_ERROR.INVALID_GLYPH, message: 'glyph.key is required' };
    }
    const rawW = safeGet(g, 'width');
    const rawH = safeGet(g, 'height');
    const wNum = safeNumber(rawW);
    const hNum = safeNumber(rawH);
    if (wNum === null || hNum === null || wNum < 0 || hNum < 0) {
      return {
        code: ATLAS_ADD_ERROR.INVALID_DIMENSIONS,
        message: `glyph width/height must be non-negative finite numbers, got ${safeString(rawW) ?? typeof rawW}x${safeString(rawH) ?? typeof rawH}`,
      };
    }
    const width = Math.floor(wNum) === 0 ? 0 : Math.floor(wNum);
    const height = Math.floor(hNum) === 0 ? 0 : Math.floor(hNum);
    return { ok: true, width, height, key };
  }

  function addGlyph(glyph) {
    const check = validateGlyphInput(glyph);
    if (!check.ok) return fail(check.code, check.message);
    const { width, height, key } = check;
    lastError = null;

    const existing = glyphs.get(key);
    if (existing) {
      existing.lastUsed = ++clock;
      return publicGlyphInfo(existing);
    }

    // 0x0 空字形（如空格）不占图集像素，放在页首 0,0 大小为 0 的 UV 区间
    if (width === 0 || height === 0) {
      let page = null;
      for (let i = pages.length - 1; i >= 0; i -= 1) {
        if (!pages[i].preset) {
          page = pages[i];
          break;
        }
      }
      if (!page) page = pages.length < maxPages ? makePage({}) : pages[0];
      return recordGlyph(glyph, page, 0, 0, false, { key, width, height });
    }

    // 页容量（glyph-too-large）校验前置：失败路径绝不触发任何页淘汰或像素清空。
    if (!fitsBlankPage(width, height)) {
      return fail(
        ATLAS_ADD_ERROR.GLYPH_TOO_LARGE,
        `glyph ${width}x${height} (+ padding ${padding}) exceeds page size ${maxWidth}x${maxHeight}`,
        { width, height, key },
      );
    }

    const placed = ensureSpaceFor(width, height);
    if (!placed) {
      return fail(
        ATLAS_ADD_ERROR.MAX_PAGES,
        `maxPages (${maxPages}) reached with overflowPolicy '${overflowPolicy}'`,
        { width, height, key },
      );
    }

    return recordGlyph(glyph, placed.page, placed.spot.x, placed.spot.y, false, { key, width, height });
  }

  function lookupRecord(key) {
    if (key === undefined || key === null) return null;
    const keyType = typeof key;
    if (keyType !== 'string' && keyType !== 'number') {
      const directOther = glyphs.get(key);
      return directOther !== undefined ? directOther : null;
    }
    const direct = glyphs.get(key);
    if (direct !== undefined) return direct;
    const cached = fallbackKeyMemo.get(key);
    if (cached !== undefined && cached.epoch === lookupCacheEpoch) {
      return cached.rec;
    }
    let canonicalKey = null;
    let rec = null;
    if (keyType === 'string') {
      const target = aliases.get(key);
      if (target !== undefined) {
        rec = glyphs.get(target) || null;
        if (rec !== null) canonicalKey = target;
      }
    }
    if (canonicalKey === null) {
      const cp = lookupCodePoint(key);
      if (cp !== null) {
        const firstKey = cpFirstKey.get(cp);
        if (firstKey !== undefined) {
          rec = glyphs.get(firstKey) || null;
          if (rec !== null) canonicalKey = firstKey;
        }
      }
    }
    if (fallbackKeyMemo.size >= FALLBACK_MEMO_LIMIT) {
      fallbackKeyMemo.delete(fallbackKeyMemo.keys().next().value);
    }
    fallbackKeyMemo.set(key, { rec, epoch: lookupCacheEpoch });
    return rec;
  }

  function getGlyph(key) {
    const rec = lookupRecord(key);
    if (!rec) return null;
    rec.lastUsed = ++clock;
    return publicGlyphInfo(rec);
  }

  function hasGlyph(key) {
    const rec = lookupRecord(key);
    if (!rec) return false;
    rec.lastUsed = ++clock;
    return true;
  }

  function getPages() {
    return pages.slice();
  }

  function getStats() {
    let usedPixels = 0;
    let totalPixels = 0;
    for (const p of pages) {
      totalPixels += p.width * p.height;
      usedPixels += p.shelf.cursorY * p.width;
    }
    return {
      pageCount: pages.length,
      glyphCount: glyphs.size,
      aliasCount: aliases.size,
      maxPages,
      maxWidth,
      maxHeight,
      padding,
      format,
      bytesPerPixel: bytesPerPixel(format),
      totalPixels,
      usedPixels,
    };
  }

  function loadPresetPage(input = {}) {
    if (!input || typeof input !== 'object') {
      throw new TypeError('loadPresetPage expects an object { width, height, format, data, glyphs }');
    }
    if (pages.length >= maxPages) {
      fail(ATLAS_ADD_ERROR.MAX_PAGES, `cannot load preset page: maxPages (${maxPages}) already reached`);
      return null;
    }
    const rawWidth = safeGet(input, 'width');
    const rawHeight = safeGet(input, 'height');
    const w = toNonNegInt(rawWidth, maxWidth);
    const h = toNonNegInt(rawHeight, maxHeight);
    if (w <= 0 || h <= 0 || safeNumber(rawWidth) === null || safeNumber(rawHeight) === null) {
      throw new RangeError(`loadPresetPage width and height must be positive, got ${w}x${h}`);
    }
    const rawFormat = safeGet(input, 'format');
    const rawShelfState = safeGet(input, 'shelfState');
    let shelfState;
    if (rawShelfState && typeof rawShelfState === 'object') {
      shelfState = {
        cursorX: toNonNegInt(safeGet(rawShelfState, 'cursorX'), padding),
        cursorY: toNonNegInt(safeGet(rawShelfState, 'cursorY'), padding),
        shelfHeight: toNonNegInt(safeGet(rawShelfState, 'shelfHeight'), 0),
      };
    }
    const page = makePage({
      width: w,
      height: h,
      format: rawFormat || format,
      data: safeGet(input, 'data') || null,
      preset: true,
      source: safeGet(input, 'source') !== undefined ? safeGet(input, 'source') : (safeGet(input, 'image') !== undefined ? safeGet(input, 'image') : undefined),
      shelfState,
    });

    const entries = [];
    const raw = safeGet(input, 'glyphs');
    if (Array.isArray(raw)) {
      try {
        const length = safeNumber(safeGet(raw, 'length')) ?? 0;
        for (let i = 0; i < length; i += 1) entries.push(safeGet(raw, i));
      } catch (_e) {
        // Hostile arrays degrade to the entries collected so far.
      }
    } else if (raw instanceof Map) {
      try {
        for (const key of raw.keys()) {
          const value = raw.get(key);
          const copy = value && typeof value === 'object' ? {} : {};
          if (value && typeof value === 'object') {
            for (const field of Object.keys(value)) {
              const fieldValue = safeGet(value, field);
              if (fieldValue !== undefined) copy[field] = fieldValue;
            }
          }
          copy.key = key;
          entries.push(copy);
        }
      } catch (_e) {
        // Hostile maps degrade to the entries collected so far.
      }
    } else if (raw && typeof raw === 'object') {
      let keys = [];
      try {
        keys = Object.keys(raw);
      } catch (_e) {
        keys = [];
      }
      for (const key of keys) {
        const value = safeGet(raw, key);
        const copy = {};
        if (value && typeof value === 'object') {
          for (const field of Object.keys(value)) {
            const fieldValue = safeGet(value, field);
            if (fieldValue !== undefined) copy[field] = fieldValue;
          }
        }
        copy.key = key;
        entries.push(copy);
      }
    }

    const out = [];
    for (const g of entries) {
      if (!g || typeof g !== 'object') continue;
      const glyphKey = safeGet(g, 'key');
      if (glyphKey === undefined || glyphKey === null || typeof glyphKey === 'symbol') continue;
      let x;
      let y;
      let gw;
      let gh;
      const rawX = safeGet(g, 'x');
      const rawU0 = safeGet(g, 'u0');
      if (rawX === undefined && rawU0 !== undefined) {
        const u0 = safeNumber(rawU0);
        const v0 = safeNumber(safeGet(g, 'v0'));
        const u1 = safeNumber(safeGet(g, 'u1'));
        const v1 = safeNumber(safeGet(g, 'v1'));
        if (u0 === null || v0 === null || u1 === null || v1 === null) continue;
        x = Math.round(u0 * page.width);
        y = Math.round(v0 * page.height);
        gw = Math.round((u1 - u0) * page.width);
        gh = Math.round((v1 - v0) * page.height);
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(gw) || !Number.isFinite(gh)) continue;
        if (gw < 0) gw = 0;
        if (gh < 0) gh = 0;
        if (x < 0) x = 0;
        if (y < 0) y = 0;
      } else {
        const rawY = safeGet(g, 'y');
        x = toNonNegInt(rawX !== undefined ? rawX : safeGet(g, 'sx'), 0);
        y = toNonNegInt(rawY !== undefined ? rawY : safeGet(g, 'sy'), 0);
        gw = toNonNegInt(
          safeGet(g, 'width') !== undefined ? safeGet(g, 'width') : (safeGet(g, 'w') !== undefined ? safeGet(g, 'w') : safeGet(g, 'bitmapWidth')),
          0,
        );
        gh = toNonNegInt(
          safeGet(g, 'height') !== undefined ? safeGet(g, 'height') : (safeGet(g, 'h') !== undefined ? safeGet(g, 'h') : safeGet(g, 'bitmapHeight')),
          0,
        );
      }
      if (x + gw > page.width || y + gh > page.height) continue;
      const copy = {};
      for (const field of Object.keys(g)) {
        const value = safeGet(g, field);
        if (value !== undefined) copy[field] = value;
      }
      copy.key = glyphKey;
      copy.width = gw;
      copy.height = gh;
      const rec = recordGlyph(copy, page, x, y, true);
      out.push(rec);
    }
    lastError = null;
    return { pageIndex: page.pageIndex, page, glyphs: out };
  }

  function clear() {
    mutationVersion += 1;
    pages.length = 0;
    glyphs.clear();
    aliases.clear();
    cpIndex.clear();
    cpFirstKey.clear();
    cpFirstOrder.clear();
    keyOrder.clear();
    invalidateLookupMemo();
    keyOrderSeq = 0;
    placements.length = 0;
    lastError = null;
  }

  const atlasApi = {
    maxWidth,
    maxHeight,
    padding,
    format,
    maxPages,
    overflowPolicy,
    get pageCount() { return pages.length; },
    get size() { return glyphs.size; },
    get lastError() { return lastError; },
    addGlyph,
    getGlyph,
    hasGlyph,
    getPages,
    getStats,
    loadPresetPage,
    clear,
    keyForCodePoint: codePointKey,
    ensureGlyph: (key, factoryOrDescriptor) => {
      if (key === undefined || key === null || typeof key === 'symbol') {
        return fail(ATLAS_ADD_ERROR.INVALID_GLYPH, 'ensureGlyph key is required');
      }
      const hit = getGlyph(key);
      if (hit) return hit;
      let desc;
      try {
        desc = typeof factoryOrDescriptor === 'function' ? factoryOrDescriptor(key) : factoryOrDescriptor;
      } catch (_e) {
        return fail(ATLAS_ADD_ERROR.INVALID_GLYPH, 'ensureGlyph factory failed');
      }
      if (!desc || typeof desc !== 'object') return fail(ATLAS_ADD_ERROR.INVALID_GLYPH, 'ensureGlyph descriptor must be an object');
      const descKey = safeGet(desc, 'key');
      const nextKey = descKey !== undefined ? descKey : key;
      if (nextKey === undefined || nextKey === null || typeof nextKey === 'symbol') {
        return fail(ATLAS_ADD_ERROR.INVALID_GLYPH, 'ensureGlyph key is required');
      }
      const copy = {};
      for (const field of Object.keys(desc)) {
        const value = safeGet(desc, field);
        if (value !== undefined) copy[field] = value;
      }
      copy.key = nextKey;
      return addGlyph(copy);
    },
    /**
     * 通过 AirHostPlatform.rasterizeGlyph（或显式 rasterizeGlyph 注入函数）为 codePoint 确保字形已入图集。
     * 引擎核心只消费宿主返回的 source/位图字节与度量，绝不调用 DOM canvas API。
     *
     * 坐标与度量约定（对齐 M519 browser-glyph-rasterizer 的 rasterizeGlyph）：
     * - raster.bearingX / raster.baselineY 是 pen 原点（基线左端）在位图内的锚点坐标（默认 (padding, height - padding)）；
     *   本方法记录 anchorX/anchorY 并折算 penOffsetX = -anchorX、baselineY = anchorY，
     *   使 emitGlyphQuads 的 quad.x = penX - anchorX、quad.y = baselineScreenY - anchorY，
     *   从而 quad.x + raster.bearingX === penX、quad.y + raster.baselineY === baselineScreenY。
     * - advancePx 优先级：extra.advancePx → raster.advancePx/raster.advance → extra.metricsProvider(或 extra.shaper /
     *   extra.fontMetricsProvider).getAdvance(font, cp)；全部缺失时记为 null（绝不回退为位图 width）。
     * - key：extra.key 优先；否则预算竖线键 `${family}|${weight}|${style}|${sizePx}|${cp}`（weight 关键字 bold→700、
     *   style 小写，与 M519 raster key 同格式），raster 结果自带 key 时以 raster.key 为准并把预算键登记为别名。
     * - 栅格化前先把 font 归一化为 canonicalPlatformFont（数值 weight、小写 style），rasterizeGlyph 收到的描述与
     *   预算键一致，避免关键字 `bold` 被栅格化器当 400 却向 `|700|` 键登记别名。
     * - extra.anchorX / extra.anchorY 可显式覆盖栅格结果的锚点。
     */
    addGlyphFromPlatform: (platformOrFn, codePoint, font, extra = {}) => {
      const rasterize = typeof platformOrFn === 'function'
        ? platformOrFn
        : (platformOrFn && typeof safeGet(platformOrFn, 'rasterizeGlyph') === 'function' ? safeGet(platformOrFn, 'rasterizeGlyph').bind(platformOrFn) : null);
      if (!rasterize) throw new TypeError('addGlyphFromPlatform requires platform.rasterizeGlyph or a rasterizeGlyph function');
      const cp = normalizeIndexableCodePoint(codePoint);
      if (cp === null) {
        fail(ATLAS_ADD_ERROR.INVALID_GLYPH, `invalid codePoint ${safeString(codePoint) ?? typeof codePoint}`);
        return null;
      }
      const extraOpts = extra && typeof extra === 'object' ? extra : {};
      const fontFamilyCheck = font && typeof font === 'object' && safeGet(font, 'family') !== undefined && safeGet(font, 'family') !== null && safeGet(font, 'family') !== ''
        ? safeGet(font, 'family')
        : (font && typeof font === 'object' ? safeGet(font, 'fontFamily') : undefined);
      if (fontFamilyCheck !== undefined && fontFamilyCheck !== null && fontFamilyCheck !== ''
        && typeof fontFamilyCheck !== 'string' && typeof fontFamilyCheck !== 'number' && typeof fontFamilyCheck !== 'boolean' && typeof fontFamilyCheck !== 'bigint') {
        return fail(ATLAS_ADD_ERROR.INVALID_GLYPH, 'invalid font family');
      }
      const rawExtraKey = safeGet(extraOpts, 'key');
      if (typeof rawExtraKey === 'symbol') {
        return fail(ATLAS_ADD_ERROR.INVALID_GLYPH, 'invalid glyph key');
      }
      const provisionalKey = rawExtraKey !== undefined ? rawExtraKey : platformKeyFor(font, cp);
      if (provisionalKey === null || provisionalKey === undefined) {
        return fail(ATLAS_ADD_ERROR.INVALID_GLYPH, 'invalid glyph key');
      }
      const hit = getGlyph(provisionalKey);
      if (hit) return hit;

      const rasterFont = canonicalPlatformFont(font);
      let raster;
      try {
        raster = rasterize(cp, rasterFont);
      } catch (_e) {
        return fail(ATLAS_ADD_ERROR.INVALID_GLYPH, `rasterizeGlyph failed for codePoint ${cp}`);
      }
      if (!raster || typeof raster !== 'object') {
        return fail(ATLAS_ADD_ERROR.INVALID_GLYPH, `rasterizeGlyph returned no glyph for codePoint ${cp}`);
      }
      const rasterWidthField = safeGet(raster, 'width');
      const width = rasterWidthField !== undefined ? rasterWidthField : (safeGet(raster, 'bitmapWidth') || 0);
      const rasterHeightField = safeGet(raster, 'height');
      const height = rasterHeightField !== undefined ? rasterHeightField : (safeGet(raster, 'bitmapHeight') || 0);
      const rasterDataField = safeGet(raster, 'data');
      const data = rasterDataField !== undefined ? rasterDataField : safeGet(raster, 'pixels');

      // 平台栅格化器语义：bearingX/baselineY 是位图内 pen 锚点 (anchorX, anchorY)。
      const anchorValue = (value) => {
        const n = safeNumber(value);
        return n === null || n === 0 ? 0 : n;
      };
      const heightForAnchor = safeNumber(height) ?? 0;
      const rawAnchorX = firstDefined([
        () => safeGet(extraOpts, 'anchorX'),
        () => safeGet(raster, 'bearingX'),
        () => safeGet(raster, 'anchorX'),
        () => {
          const left = safeGet(raster, 'left');
          return left !== undefined ? -anchorValue(left) : 0;
        },
      ]);
      const anchorX = anchorValue(rawAnchorX);
      const rawAnchorY = firstDefined([
        () => safeGet(extraOpts, 'anchorY'),
        () => safeGet(raster, 'baselineY'),
        () => safeGet(raster, 'anchorY'),
        () => heightForAnchor + anchorValue(safeGet(raster, 'bearingY')),
      ]);
      const anchorY = anchorValue(rawAnchorY);

      const advance = resolvePlatformAdvance(raster, rasterFont, cp, extraOpts);
      const rasterKey = safeGet(raster, 'key');
      const canonicalKey = rawExtraKey !== undefined
        ? rawExtraKey
        : (typeof rasterKey === 'string' && rasterKey.length > 0 ? rasterKey : provisionalKey);

      const entry = {
        key: canonicalKey,
        width,
        height,
        data,
        bearingX: anchorX,
        anchorX,
        anchorY,
        penOffsetX: -anchorX,
        baselineY: anchorY,
        advancePx: advance.advancePx,
        advanceSource: advance.advanceSource,
        codePoint: cp,
        char: String.fromCodePoint(cp),
      };
      const hadExisting = glyphs.has(canonicalKey);
      const info = addGlyph(entry);
      const stored = glyphs.get(canonicalKey);
      if (!stored) return info;
      if (!hadExisting) {
        stored.source = safeGet(raster, 'source') || safeGet(raster, 'bitmap') || safeGet(raster, 'image') || null;
      }
      if (canonicalKey !== provisionalKey) {
        aliases.set(provisionalKey, canonicalKey);
        invalidateLookupMemo();
        mutationVersion += 1;
      }
      return publicGlyphInfo(stored);
    },
    getSource: (key) => {
      const rec = lookupRecord(key);
      return rec && rec.source ? rec.source : null;
    },
    /** 是否注入了带 atlas-plan 导出的内核规划器（缺省 false，走 JS shelf 打包）。 */
    get hasAtlasPlanKernel() {
      return planKernel !== null;
    },
    /**
     * 用本图集的 maxWidth / maxHeight / padding / maxPages 规划一批新图集字形放置。
     * 注入了 atlas-plan 内核时走 Rust 内核（fs_atlas_plan），否则走 JS shelf 打包回退；
     * 纯规划、不修改本图集状态。返回结构与 planGlyphAtlas 一致。
     */
    planGlyphs: (glyphs) => planGlyphAtlas(
      {
        pageWidth: maxWidth,
        pageHeight: maxHeight,
        padding,
        gap: padding,
        maxPages,
        glyphs,
      },
      { kernel: planKernel },
    ),
    /** 将图集页数据按契约暴露给上传层（page 对象引用保持稳定，便于脏矩形跟踪）。 */
    _pagesRef: pages,
  };
  function fastGetRecord(key) {
    if (typeof key === 'string' || typeof key === 'number') {
      const direct = glyphs.get(key);
      if (direct !== undefined) {
        direct.lastUsed = ++clock;
        return direct;
      }
    }
    const rec = lookupRecord(key);
    if (!rec) return null;
    rec.lastUsed = ++clock;
    return rec;
  }
  const fastLookup = {
    fast: true,
    atlas: null,
    getRecord: fastGetRecord,
    touch(rec) {
      rec.lastUsed = ++clock;
    },
  };
  Object.defineProperty(atlasApi, ATLAS_FAST, {
    value: {
      getRecord: fastGetRecord,
      resolveCodePoint(planKey, memoKey, rawChar, cp, font, primaryPrefixes, fallbackEntries, fallbackCount, glyphPhase, phaseSuffix) {
        const table = recordCacheBucketFor(planKey);
        const entry = table.get(memoKey);
        if (entry !== undefined) {
          const rec = entry.rec;
          if (rec !== null) {
            if (glyphs.get(rec.key) === rec) {
              glyphKeyCacheStats.recordCacheHits += 1;
              rec.lastUsed = ++clock;
              return rec;
            }
          } else if (entry.version === mutationVersion) {
            glyphKeyCacheStats.recordCacheHits += 1;
            return null;
          }
          // Stale slot reference or stale negative entry: recompute and overwrite.
        }
        glyphKeyCacheStats.recordCacheMisses += 1;
        const rec = resolveCodePointGlyph(fastLookup, rawChar, cp, font, primaryPrefixes, fallbackEntries, fallbackCount, glyphPhase, phaseSuffix);
        if (table.size >= GLYPH_RECORD_BUCKET_ENTRY_LIMIT && !table.has(memoKey)) {
          table.clear();
          glyphKeyCacheStats.entryEvictions += 1;
        }
        table.set(memoKey, { rec, version: mutationVersion });
        return rec;
      },
      chainPlanKey(plan, fallbackPlanList) {
        return chainPlanKey(plan, fallbackPlanList);
      },
      cacheStats() {
        return glyphKeyCacheStats;
      },
      touch(rec) {
        rec.lastUsed = ++clock;
      },
      version() {
        return mutationVersion;
      },
    },
    enumerable: false,
  });
  // Non-enumerable per-instance observation hooks for the GLYPHKEY cache
  // (counters live inside this atlas closure; never module-global, never
  // enumerable, never part of the module export surface).
  Object.defineProperty(atlasApi, '_glyphKeyCacheStats', {
    value: readGlyphKeyCacheStats,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(atlasApi, '_resetGlyphKeyCacheStats', {
    value: resetGlyphKeyCacheStats,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  return atlasApi;
}

/**
 * 把 layoutText 输出的 lines 展开为按图集对齐的纹理四边形列表。
 *
 * 参数（除任务书标准字段外，可选 font、fallbackFonts 与 keyResolver 便于直接从 codePoint 查图集）：
 *   lines, atlas, originX=0, originY=0, color=[1,1,1,1], clipRect, font, lineHeightPx, keyResolver, fallbackFonts=[], skipMissing=true
 *
 * 基线定位规则：
 *   baselineScreenY：优先 line.baselineY（layoutText 的 baselineY 本身就是相对排版容器顶部的屏幕 y 坐标，
 *   因此加上 originY 即 baselineScreenY = originY + line.baselineY）；若调用方显式传 line.baselineScreenY 则直接采用；
 *   若 line 给的是行内偏移 baselineInLine，则用 originY + lineIndex * lineHeightPx + baselineInLine。
 *   为消除歧义，支持显式参数 baselineOffsetMode：'lineTopRelative'（默认，originY + line.baselineY）或 'absolute'（直接用 line.baselineY）。
 *
 * 水平 pen：line.glyphs 里 glyph.x 若为相对 line 左缘的 x，则 penX = originX + (line.xOffset || 0) + glyph.x；
 *   若 glyph 自带 penX（如整段排版输出过屏幕 pen）则优先用 penX。
 *   若 glyph 带有 layoutX 且 line 带 leftX，也优先 layoutX。
 *
 * 字形解析规则（严格命中，绝不张冠李戴）：
 *   - glyph.key 显式给出：只按该 key 查图集，未命中即 missing（不回退到 codePoint）。
 *   - 给了 keyResolver：用其返回的 key 查图集。
 *   - 给了 font：只接受与 font 精确匹配的 key（竖线键 `${family}|${weight}|${style}|${sizePx}|${cp}` 优先，
 *     兼容冒号键及 font.keyPrefix / font.cacheKey 前缀），未命中即 missing，不会拿其它字号/字体的同 codePoint 字形顶替。
 *   - 给了 fallbackFonts（仅在没有 glyph.key 且没有 keyResolver 时生效）：主 font 未命中后按序尝试回退项；
 *     字符串项按字体族名归一为 `{ family }`（空串与空对象跳过），每项仍走精确 font key 查找，绝不回退裸 codePoint。
 *     显式 glyph.key 与 keyResolver 优先于 font/fallbackFonts：给出 keyResolver 时解析键未命中即 missing，
 *     不会再尝试 fallbackFonts（需要回退时请勿传 keyResolver，或在解析器内自行包含回退候选）。
 *   - phases:4（默认 1）：按字形笔位（glyph.x，设备像素）以 Skia 1/4 量化选相位，
 *     只查烘焙键 `${fontKey}|${cp}|p${phase}`（无回退到其它相位/无相位键），
 *     供四相位预置图集（tools/air-font-bake/atlas-plan）直接消费；缺相位即 missing。
 *   - 无 font：接受 glyph.char、单字符键、数字 codePoint、`cp:<codePoint>` 约定的 codePoint 键。
 *   - 位图左上角：quadLeft = penScreenX + penOffsetX（常规字形 penOffsetX = bearingX；平台栅格化字形 = -anchorX），
 *     quadTop = baselineScreenY - baselineY。
 *
 * 返回数组元素（契约字段齐全，另附 pageIndex/key/codePoint 便于纹理页分组）：
 *   { x, y, w, h, u0, v0, u1, v1, color, clipRect, pageIndex, key, codePoint }
 *
 * 文本描边（`-webkit-text-stroke`）旁路：options.textStroke 或单字形
 * glyph.textStroke（单字形优先）可携带 air-style 规范形
 * `{ width: CSSpx, color: { r, g, b, a } }`（数组色与缺 alpha 亦可，见
 * normalizeTextStrokeInput）。无描边时返回的 quad 与旧版本逐字段一致；有描边
 * 时每个命中的字形 quad 附非枚举字段 `textStroke: { width, color: [r,g,b,a] }`
 * 与 `strokeVisible: true`（ enumerable 键集不变），并把 quad 矩形按 width
 * 向外扩张（x/y 减 width、w/h 加 2*width），UV 同步按扩张比平移使字形本体
 * 采样位置不变——扩张区采到的是同一栅格字形的页内邻接像素，空气 render 端
 * 的 SDF 分支（FLAG_GLYPH_STROKE）负责把扩张带着色为描边色。缺失字形
 * （missing）绝不生成描边 quad；描边色缺省回退填充色、width 缺省为 0
 * （即无描边）。本函数不做任何颜色到页面的烘焙，普通无描边文本零开销。
 */
export function emitGlyphQuads(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const lines = safeGet(opts, 'lines') ?? [];
  const atlas = safeGet(opts, 'atlas');
  const originX = safeGet(opts, 'originX') ?? 0;
  const originY = safeGet(opts, 'originY') ?? 0;
  const color = safeGet(opts, 'color') ?? DEFAULT_COLOR_INPUT;
  const clipRect = safeGet(opts, 'clipRect') ?? null;
  const font = safeGet(opts, 'font');
  const keyResolver = safeGet(opts, 'keyResolver');
  const skipMissing = safeGet(opts, 'skipMissing') ?? true;
  const advanceMissing = safeGet(opts, 'advanceMissing') ?? false;
  const fallbackFonts = safeGet(opts, 'fallbackFonts') ?? [];
  const textStroke = safeGet(opts, 'textStroke');
  const phases = safeGet(opts, 'phases') ?? 1;
  // Only phases:4 switches to subpixel phase keys (bake `|p{phase}` suffix);
  // every other value keeps the historical phase-less lookup byte-identical.
  const fourPhase = phases === 4;

  const quads = [];
  if (!atlas || typeof safeGet(atlas, 'getGlyph') !== 'function' || !Array.isArray(lines)) return quads;
  const lookup = makeAtlasLookup(atlas, safeGet(atlas, ATLAS_FAST));
  if (!lookup) return quads;
  const lookupGetRecord = lookup.getRecord;
  const lookupFast = lookup.fast === true;
  const hasKeyResolver = typeof keyResolver === 'function';

  let defaultColor = color;
  try {
    defaultColor = Array.isArray(color) || ArrayBuffer.isView(color) ? Array.from(color) : color;
  } catch (_e) {
    defaultColor = color;
  }
  const baseLeft = safeNumber(originX) ?? 0;
  const baseTop = safeNumber(originY) ?? 0;
  const colorIsArray = Array.isArray(defaultColor);
  const trivialClipRect = !clipRect;
  const trivialClipValue = clipRect ?? null;
  const optionBaselineMode = safeGet(opts, 'baselineMode') || '';
  const linesLength = safeNumber(safeGet(lines, 'length'));
  if (linesLength === null) return quads;
  const fallbackCount = Array.isArray(fallbackFonts) ? safeNumber(safeGet(fallbackFonts, 'length')) ?? 0 : 0;
  const fontIsObject = Boolean(font) && typeof font === 'object';
  // Key prefixes and fallback descriptors depend only on the fixed font/fonts
  // of this call, so reuse the cached plan (validated against the raw font
  // descriptor fields) instead of recompiling them per glyph.
  const planStats = lookup.cacheStats || null;
  const primaryPlan = fontIsObject ? compileFontKeyPlanCached(font, planStats) : null;
  const primaryPrefixes = primaryPlan !== null ? primaryPlan.prefixes : null;
  const fallbackEntries = fallbackCount > 0
    ? buildFallbackEntries(fallbackFonts, fallbackCount, font, planStats)
    : EMPTY_FALLBACK_ENTRIES;
  // Bucket key for the atlas-persistent (fontKey, codePoint) record cache: the
  // canonical interned primary plan object when there is no fallback chain (so
  // fresh per-frame font objects share the bucket), or an interned chain token.
  const nonMemoFallbackFont = fallbackCount > fallbackEntries.length;
  const runStroke = textStroke !== undefined && textStroke !== null
    ? normalizeTextStroke(textStroke, defaultColor)
    : null;
  // Own atlases resolve code points through the atlas-persistent (fontKey, codePoint)
  // record cache (dropped on every atlas mutation); foreign atlas mocks keep getGlyph.
  const resolveMemoFn = lookup.resolveCodePoint;
  let resolvePlanKey = primaryPlan || BARE_CP_PLAN_KEY;
  if (nonMemoFallbackFont) {
    resolvePlanKey = null;
  } else if (fallbackEntries.length > 0) {
    resolvePlanKey = lookup.chainPlanKey !== null
      ? lookup.chainPlanKey(resolvePlanKey, fallbackPlanListOf(fallbackEntries))
      : null;
  }

  for (let li = 0; li < linesLength; li += 1) {
    let line;
    try {
      line = lines[li];
    } catch (_e) {
      continue;
    }
    if (!line || typeof line !== 'object') continue;
    const glyphsRaw = safeGet(line, 'glyphs');
    if (!Array.isArray(glyphsRaw)) continue;
    const glyphsLength = safeNumber(safeGet(glyphsRaw, 'length'));
    if (glyphsLength === null) continue;

    // layoutText 的 baselineY 定义为相对整个 text block 顶部的 y（lineTop + halfLeading + ascentPx）。
    // 若调用方给的是「行内 baselineY」可用 line.baselineFromTop / options.baselineMode 指定。
    const mode = optionBaselineMode || safeGet(line, 'baselineMode') || 'block-relative';
    let baselineScreenY;
    const rawBaselineScreenY = safeGet(line, 'baselineScreenY');
    const baselineScreenYNum = safeNumber(rawBaselineScreenY);
    if (rawBaselineScreenY !== undefined && baselineScreenYNum !== null) {
      baselineScreenY = baselineScreenYNum;
    } else if (mode === 'line-relative') {
      const rawTop = safeGet(line, 'top');
      const lineTop = rawTop !== undefined ? finiteOrZeroNumber(rawTop) : li * finiteOrZeroNumber(safeGet(line, 'height'));
      baselineScreenY = baseTop + lineTop + finiteOrZeroNumber(safeGet(line, 'baselineY'));
    } else {
      baselineScreenY = baseTop + finiteOrZeroNumber(safeGet(line, 'baselineY'));
    }

    const rawLineX = safeGet(line, 'x');
    const lineLeft = rawLineX !== undefined ? finiteOrZeroNumber(rawLineX) : 0;
    for (let gi = 0; gi < glyphsLength; gi += 1) {
      let g;
      try {
        g = glyphsRaw[gi];
      } catch (_e) {
        continue;
      }
      if (!g || typeof g !== 'object') continue;
      let rawHidden;
      let rawCollapsed;
      try {
        rawHidden = g.hidden;
      } catch (_e) {
        rawHidden = undefined;
      }
      if (rawHidden === true) continue;
      try {
        rawCollapsed = g.collapsed;
      } catch (_e) {
        rawCollapsed = undefined;
      }
      if (rawCollapsed === true) continue;

      let rawCodePoint;
      let rawChar;
      try {
        rawCodePoint = g.codePoint;
      } catch (_e) {
        rawCodePoint = undefined;
      }
      try {
        rawChar = g.char;
      } catch (_e) {
        rawChar = undefined;
      }
      let cp;
      if (rawCodePoint !== undefined) {
        if (typeof rawCodePoint === 'number') {
          cp = Number.isInteger(rawCodePoint) && rawCodePoint >= 0 && rawCodePoint <= 0x10ffff
            ? (rawCodePoint === 0 ? 0 : rawCodePoint)
            : null;
        } else {
          cp = normalizeIndexableCodePoint(rawCodePoint);
        }
      } else if (rawChar) {
        if (typeof rawChar === 'string' && rawChar.length === 1) {
          const ch = rawChar.charCodeAt(0);
          cp = ch === 0 ? 0 : ch;
        } else {
          const charText = safeString(rawChar);
          cp = charText ? normalizeIndexableCodePoint(charText) : null;
        }
      } else cp = null;
      if (cp === 10 || cp === 13) continue;
      // A throwing x/penX getter makes this glyph unplaceable; skip only it
      // instead of fabricating a pen position from a missing value. Inline
      // reads keep the per-field try/catch isolation without allocating a
      // probe wrapper object per glyph.
      let rawGlyphX;
      let rawPenX;
      let xReadable = true;
      let penXReadable = true;
      try {
        rawGlyphX = g.x;
      } catch (_e) {
        xReadable = false;
      }
      try {
        rawPenX = g.penX;
      } catch (_e) {
        penXReadable = false;
      }
      if (!xReadable || !penXReadable) continue;
      let resolvedKey;
      let info = null;
      let rawGlyphKey;
      try {
        rawGlyphKey = g.key;
      } catch (_e) {
        rawGlyphKey = undefined;
      }
      if (rawGlyphKey !== undefined && rawGlyphKey !== null) {
        // 显式 key：严格命中；未命中即 missing，绝不按 codePoint 回退到其它字形
        resolvedKey = rawGlyphKey;
        info = lookupGetRecord(resolvedKey);
      } else if (hasKeyResolver) {
        try {
          resolvedKey = keyResolver(g, line, font);
        } catch (_e) {
          resolvedKey = undefined;
          info = null;
        }
        info = resolvedKey !== undefined && resolvedKey !== null ? lookupGetRecord(resolvedKey) : null;
      } else {
        // phases:4 selects the subpixel variant by the glyph pen position
        // (glyph.x block-relative, or glyph.penX when present); x is quantized
        // exactly like atlas-plan selectPhase. The quad geometry itself is
        // unchanged: the baked phase cell already carries its pen offset.
        let glyphPhase;
        if (fourPhase) {
          const penNum = safeNumber(rawPenX);
          const penForPhase = penNum !== null ? penNum : finiteOrZeroNumber(rawGlyphX);
          const q = Math.round(penForPhase * 4);
          glyphPhase = ((q % 4) + 4) % 4;
        }
        const phaseSuffix = glyphPhase === undefined ? '' : PHASE_KEY_SUFFIXES[glyphPhase];
        const memoEligible = cp !== null && resolvePlanKey !== null && (fontIsObject
          || rawChar === undefined || rawChar === null
          || charMatchesCodePoint(rawChar, cp));
        if (resolveMemoFn !== null && memoEligible) {
          const memoKey = cp * 5 + (glyphPhase === undefined ? 0 : glyphPhase + 1);
          info = resolveMemoFn(
            resolvePlanKey, memoKey, rawChar, cp, font, primaryPrefixes, fallbackEntries, fallbackCount, glyphPhase, phaseSuffix,
          );
        } else {
          info = resolveCodePointGlyph(lookup, rawChar, cp, font, primaryPrefixes, fallbackEntries, fallbackCount, glyphPhase, phaseSuffix);
        }
        resolvedKey = info ? (lookupFast ? info.key : safeGet(info, 'key')) : undefined;
      }

      if (!info) {
        if (!skipMissing) {
          quads.push({
            x: 0, y: 0, w: 0, h: 0,
            u0: 0, v0: 0, u1: 0, v1: 0,
            color: colorIsArray ? defaultColor.slice() : defaultColor,
            clipRect: trivialClipRect ? trivialClipValue : cloneClipRectValue(clipRect),
            pageIndex: -1,
            key: resolvedKey !== undefined ? resolvedKey : cp,
            codePoint: cp,
            missing: true,
          });
        }
        if (advanceMissing) continue;
        continue;
      }

      // layoutText 的 glyph.x 是文本块内相对 x（已包含行对齐偏移），所以屏幕 x = originX + glyph.x；
      // 若调用方显式给了相对行左缘的 glyph.localX（且未标 blockRelative=false）则退回 lineLeft + localX 分支。
      const localX = rawGlyphX !== undefined ? finiteOrZeroNumber(rawGlyphX) : 0;
      const penXNum = safeNumber(rawPenX);
      let rawBlockRelative;
      if (rawPenX === undefined || penXNum === null) {
        try {
          rawBlockRelative = g.blockRelative;
        } catch (_e) {
          rawBlockRelative = undefined;
        }
      }
      const penScreenX = rawPenX !== undefined && penXNum !== null
        ? baseLeft + penXNum
        : (rawBlockRelative === false ? baseLeft + lineLeft + localX : baseLeft + localX);

      let infoPenOffset;
      let infoBaselineY;
      let emitW;
      let emitH;
      let emitU0;
      let emitV0;
      let emitU1;
      let emitV1;
      let infoPageIndex;
      let infoKey;
      if (lookupFast) {
        infoPenOffset = info.penOffsetX;
        infoBaselineY = info.baselineY;
        emitW = info.width;
        emitH = info.height;
        emitU0 = info.u0;
        emitV0 = info.v0;
        emitU1 = info.u1;
        emitV1 = info.v1;
        infoPageIndex = info.pageIndex;
        infoKey = info.key;
      } else {
        const rawInfoPenOffset = safeGet(info, 'penOffsetX');
        const infoPenOffsetNum = safeNumber(rawInfoPenOffset);
        infoPenOffset = rawInfoPenOffset !== undefined && infoPenOffsetNum !== null
          ? infoPenOffsetNum
          : finiteOrZeroNumber(safeGet(info, 'bearingX'));
        infoBaselineY = finiteOrZeroNumber(safeGet(info, 'baselineY'));
        emitW = safeGet(info, 'width');
        emitH = safeGet(info, 'height');
        emitU0 = safeGet(info, 'u0');
        emitV0 = safeGet(info, 'v0');
        emitU1 = safeGet(info, 'u1');
        emitV1 = safeGet(info, 'v1');
        infoPageIndex = safeGet(info, 'pageIndex');
        infoKey = safeGet(info, 'key');
      }
      const quadLeft = penScreenX + infoPenOffset;
      const quadTop = baselineScreenY - infoBaselineY;

      // Per-glyph textStroke wins over the run-level option; missing glyphs
      // never reach here, so stroke quads always pair with a real glyph cell.
      let stroke = null;
      let rawGlyphStroke;
      try {
        rawGlyphStroke = g.textStroke;
      } catch (_e) {
        rawGlyphStroke = undefined;
      }
      if (rawGlyphStroke !== undefined && rawGlyphStroke !== null) {
        stroke = normalizeTextStroke(rawGlyphStroke, defaultColor);
      } else {
        stroke = runStroke;
      }

      let emitX = quadLeft;
      let emitY = quadTop;
      if (stroke && emitW > 0 && emitH > 0) {
        // Expand the quad by width on every side so the renderer's SDF
        // stroke branch has pixels to color; shift UVs by the same ratio so
        // the glyph body samples identically. The expanded ring samples the
        // page neighborhood (padding/transparent), never the glyph ink.
        const sw = stroke.width;
        const pageW = emitW / Math.max(1e-9, emitU1 - emitU0 || 1);
        const pageH = emitH / Math.max(1e-9, emitV1 - emitV0 || 1);
        emitX = quadLeft - sw;
        emitY = quadTop - sw;
        emitW = emitW + sw * 2;
        emitH = emitH + sw * 2;
        emitU0 = emitU0 - sw / pageW;
        emitV0 = emitV0 - sw / pageH;
        emitU1 = emitU1 + sw / pageW;
        emitV1 = emitV1 + sw / pageH;
      } else {
        stroke = null;
      }
      const out = new Quad(
        emitX, emitY, emitW, emitH, emitU0, emitV0, emitU1, emitV1,
        colorIsArray ? defaultColor.slice() : defaultColor,
        trivialClipRect ? trivialClipValue : cloneClipRectValue(clipRect),
        infoPageIndex,
        infoKey,
        cp,
      );
      if (stroke) {
        Object.defineProperties(out, {
          textStroke: {
            value: { width: stroke.width, color: stroke.color.slice() },
            writable: true,
            enumerable: false,
            configurable: true,
          },
          strokeVisible: { value: true, writable: true, enumerable: false, configurable: true },
        });
      }
      quads.push(out);
    }
  }
  return quads;
}

// Shared empty list / opaque cache-bucket token for code-point resolution with no
// primary font descriptor (`font` absent): bare code point / char / `cp:` lookups
// depend only on (codePoint, phase, fallback candidates), never on a font object.
const BARE_CP_PLAN_KEY = Object.freeze({ bareCodePoint: true });
const EMPTY_FALLBACK_ENTRIES = Object.freeze([]);
const NOOP_LOOKUP_TOUCH = () => {};
const DEFAULT_COLOR_INPUT = [1, 1, 1, 1];

// Reused fast-lookup wrapper per atlas: the wrapper is stateless (its methods
// close over the atlas fast API), so emitGlyphQuads calls share one object
// instead of allocating a wrapper plus closures on every call.
const FAST_LOOKUP_CACHE = new WeakMap();

function makeAtlasLookup(atlas, fastApi) {
  if (fastApi && typeof fastApi.getRecord === 'function') {
    let lookup = FAST_LOOKUP_CACHE.get(fastApi);
    if (lookup === undefined) {
      lookup = {
        fast: true,
        atlas,
        getRecord: fastApi.getRecord.bind(fastApi),
        touch: typeof fastApi.touch === 'function' ? fastApi.touch.bind(fastApi) : NOOP_LOOKUP_TOUCH,
        version: typeof fastApi.version === 'function' ? fastApi.version.bind(fastApi) : NOOP_LOOKUP_TOUCH,
        resolveCodePoint: typeof fastApi.resolveCodePoint === 'function' ? fastApi.resolveCodePoint : null,
        chainPlanKey: typeof fastApi.chainPlanKey === 'function' ? fastApi.chainPlanKey.bind(fastApi) : null,
        cacheStats: typeof fastApi.cacheStats === 'function' ? fastApi.cacheStats() : null,
      };
      FAST_LOOKUP_CACHE.set(fastApi, lookup);
    }
    return lookup;
  }
  const getGlyphFn = safeGet(atlas, 'getGlyph');
  if (typeof getGlyphFn !== 'function') return null;
  const cachedForeign = FOREIGN_LOOKUP_CACHE.get(atlas);
  if (cachedForeign !== undefined && cachedForeign.getGlyphFn === getGlyphFn) return cachedForeign.lookup;
  const lookup = {
    fast: false,
    atlas,
    chainPlanKey: null,
    cacheStats: null,
    getRecord(key) {
      try {
        return getGlyphFn.call(atlas, key);
      } catch (_e) {
        return null;
      }
    },
    touch: NOOP_LOOKUP_TOUCH,
    version: NOOP_LOOKUP_TOUCH,
    resolveCodePoint: null,
  };
  FOREIGN_LOOKUP_CACHE.set(atlas, { getGlyphFn, lookup });
  return lookup;
}

const FOREIGN_LOOKUP_CACHE = new WeakMap();

const FALLBACK_ENTRIES_CACHE = new WeakMap();
const FALLBACK_PLAN_LIST_CACHE = new WeakMap();

function planOfEntry(entry) {
  return entry.plan;
}

function fallbackPlanListOf(entries) {
  let plans = FALLBACK_PLAN_LIST_CACHE.get(entries);
  if (plans === undefined) {
    plans = entries.map(planOfEntry);
    FALLBACK_PLAN_LIST_CACHE.set(entries, plans);
  }
  return plans;
}

function buildFallbackEntries(fallbackFonts, fallbackCount, font, planStats) {
  const cached = FALLBACK_ENTRIES_CACHE.get(fallbackFonts);
  const prev = cached !== undefined && cached.count === fallbackCount && cached.font === font
    ? cached.entries
    : null;
  const next = [];
  for (let fi = 0; fi < fallbackCount; fi += 1) {
    const fbFont = normalizeFallbackFont(fallbackFonts[fi]);
    if (!fbFont || fbFont === font) continue;
    const plan = compileFontKeyPlanCached(fbFont, planStats);
    if (!plan) continue;
    const idx = next.length;
    if (prev !== null && idx < prev.length && prev[idx].plan === plan) {
      next.push(prev[idx]);
    } else {
      next.push({ font: fbFont, plan });
    }
  }
  if (prev !== null && prev.length === next.length) {
    let same = true;
    for (let i = 0; i < next.length; i += 1) {
      if (next[i] !== prev[i]) {
        same = false;
        break;
      }
    }
    if (same) return prev;
  }
  FALLBACK_ENTRIES_CACHE.set(fallbackFonts, { count: fallbackCount, font, entries: next });
  return next;
}

function charMatchesCodePoint(rawChar, cp) {
  if (typeof rawChar !== 'string') return false;
  if (rawChar.length === 1) return rawChar.charCodeAt(0) === cp;
  if (rawChar.length === 2 && cp > 0xffff) {
    const hi = rawChar.charCodeAt(0);
    const lo = rawChar.charCodeAt(1);
    return hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff
      && (((hi - 0xd800) << 10) + (lo - 0xdc00) + 0x10000) === cp;
  }
  return false;
}

function lookupFontCandidates(lookup, prefixes, cp, phaseSuffix) {
  const getRecord = lookup.getRecord;
  const len = prefixes.length;
  if (phaseSuffix.length === 0) {
    for (let i = 0; i < len; i += 1) {
      const info = getRecord(prefixes[i] + cp);
      if (info) return info;
    }
    return null;
  }
  for (let i = 0; i < len; i += 1) {
    const info = getRecord(prefixes[i] + cp + phaseSuffix);
    if (info) return info;
  }
  return null;
}

// Resolution for one glyph with no explicit key / keyResolver: primary font
// (exact key candidates only, never a bare code point) then the normalized
// fallback chain, or the bare code point / char / `cp:` chain when no font.
// Mirrors findGlyphForCodePoint's candidate order byte for byte.
function resolveCodePointGlyph(lookup, rawChar, normalizedCp, font, primaryPrefixes, fallbackEntries, fallbackCount, glyphPhase, phaseSuffix) {
  const fontIsObject = font !== null && typeof font === 'object';
  let info = null;
  const getRecord = lookup.getRecord;
  const skipPrimary = glyphPhase !== undefined && !fontIsObject && fallbackCount > 0;
  if (!skipPrimary) {
    if (fontIsObject) {
      if (normalizedCp !== null) info = lookupFontCandidates(lookup, primaryPrefixes, normalizedCp, phaseSuffix);
    } else if (normalizedCp === null) {
      if (rawChar !== undefined && rawChar !== null) info = getRecord(rawChar);
    } else {
      if (rawChar !== undefined && rawChar !== null) {
        info = getRecord(rawChar);
      }
      if (!info) info = getRecord(String.fromCodePoint(normalizedCp));
      if (!info) info = getRecord(normalizedCp);
      if (!info) info = getRecord(`cp:${normalizedCp}`);
      if (!info && !lookup.fast) {
        const keyForCodePointFn = safeGet(lookup.atlas, 'keyForCodePoint');
        if (typeof keyForCodePointFn === 'function') {
          let cpKey = null;
          try {
            cpKey = keyForCodePointFn.call(lookup.atlas, normalizedCp);
          } catch (_e) {
            cpKey = null;
          }
          if (cpKey !== null && cpKey !== undefined) info = getRecord(cpKey);
        }
      }
    }
  }
  if (!info && normalizedCp !== null && fallbackEntries.length > 0) {
    for (let i = 0; i < fallbackEntries.length; i += 1) {
      const hit = lookupFontCandidates(lookup, fallbackEntries[i].plan.prefixes, normalizedCp, phaseSuffix);
      if (hit) return hit;
    }
  }
  return info;
}

function cloneClipRectValue(clipRect) {
  if (!clipRect) return clipRect ?? null;
  try {
    if (Array.isArray(clipRect)) return clipRect.slice();
    if (typeof clipRect === 'object') {
      const copy = {};
      for (const key of Object.keys(clipRect)) {
        const value = safeGet(clipRect, key);
        if (value !== undefined) copy[key] = value;
      }
      return copy;
    }
    return clipRect;
  } catch (_e) {
    return null;
  }
}

// fallbackFonts 条目归一：字符串族名转 `{ family }`（与空串/空白/非对象/无标识对象一律跳过），对象原样保留。
function normalizeFallbackFont(fb) {
  if (typeof fb === 'string') {
    const family = fb.trim();
    return family ? { family } : null;
  }
  if (!fb || typeof fb !== 'object') return null;
  try {
    const family = safeGet(fb, 'family');
    const fontFamily = safeGet(fb, 'fontFamily');
    const hasFamily = (family !== undefined && family !== null && family !== '')
      || (fontFamily !== undefined && fontFamily !== null && fontFamily !== '');
    if (!hasFamily && safeGet(fb, 'keyPrefix') === undefined && safeGet(fb, 'cacheKey') === undefined) return null;
    return fb;
  } catch (_e) {
    return null;
  }
}

export default createGlyphAtlas;
