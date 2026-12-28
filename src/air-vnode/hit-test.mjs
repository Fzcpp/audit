/**
 * air-vnode 命中测试（M924）：供文档元素命中查询使用的纯 JS 实现。
 * 几何一律经节点自身的 `_layoutRect()` / `_layoutRects()` 与文档级
 * `_layoutProvider` 读取（与 nodes.mjs 的 getBoundingClientRect 同一坐标
 * 空间：视口 CSS px，即 clientX/clientY 空间），样式经节点 `styleRecord`
 * （优先）或行内 `style` 读取；宿主在 boot 时挂上的布局提供者同样生效。
 * 本文件不访问任何宿主全局标识符，全部读取失败按「无盒/无样式」隔离，
 * 绝不抛错穿透（敌对 getter、抛错 provider、病态矩形均按未命中处理）；
 * 遍历先对每节点 `childNodes` 做全长快照（兄弟广度不封顶：长列表的
 * 第 257 个之后仍是正常命中），环靠祖先链集合（onPath）断环，同一节点经
 * 不同父上下文出现时逐上下文重新判定（继承语义要求如此），最终命中按
 * 元素去重；超过 MAX_CHAIN_DEPTH（256）的深链在该深度停止下行（防御性
 * 上限，真实 UI 嵌套远小于此；不会把上限内的正常命中改成未命中）。
 *
 * 语义与 air-input 的 hitTestDocument 对齐（同一套层叠键、裁剪与变换口径，
 * 使文档命中查询与桥的真实点击命中一致）：
 * - `display: none`（含 `[hidden]` 且无显式 display 时）跳过整棵子树；
 *   `display: contents` 元素自身不参与命中、子节点照常判定；
 * - `pointer-events: none` 按 CSS 继承语义跳过（未声明继承祖先值，
 *   子孙显式 `auto` 可重新接收命中）；
 * - `visibility: hidden/collapse` 按 CSS 继承语义跳过（子孙显式
 *   `visible` 仍可命中）；
 * - 布局盒自带 `clipRect` 时祖先裁剪逐层求交，点在裁剪外整棵子树剪枝；
 * - 祖先 `overflow-x/y` 为 hidden/clip/scroll/auto 时按轴裁剪后代
 *   （`position: fixed` 后代在无变换祖先时逃逸该裁剪）；
 * - 样式 `transform` 与盒中心原点（或 transform-origin）组成精确四边形
 *   判定（逆变换回未变换布局空间做半开区间判定），奇异矩阵自身不命中；
 * - 层叠：负 zIndex 层 < 常规流层 < 正 zIndex 层，同层按前序树序，
 *   形成层叠上下文的后代键在上下文键之后（CSS 隔离简化模型，与桥一致）；
 * - 文本节点命中后上溯到最近父元素（文本不是命中目标）。
 */
import {
  AUX_NONE, DISPLAY, OVERFLOW, POSITION, POINTER_EVENTS, STYLE_STRIDE_U32,
  STYLE_U32, VISIBILITY, readStyleF32, readStyleI32, readStyleU32,
} from '../air-contracts/index.mjs';
import {
  applyCssTransformMatrix,
  composeCssTransformMatrix,
  invertCssTransformMatrix,
  isIdentityCssTransformMatrix,
  normalizeCssTransformMatrix,
  readCssStyleTransform,
  transformCssRectAabb,
} from '../air-contracts/transform-parse.mjs';

const IDENTITY = [1, 0, 0, 1, 0, 0];
const DET_EPS = 1e-12;
const MAX_BOXES = 64;
const MAX_VISITED = 1000000;
const MAX_DEPTH = 10000;
const FLEX_GRID_DISPLAYS = new Set(['flex', 'inline-flex', 'grid', 'inline-grid']);
const CLIP_OVERFLOW_VALUES = new Set(['hidden', 'clip', 'scroll', 'auto']);
const POSITION_NAMES = ['static', 'relative', 'absolute', 'fixed', 'sticky'];
const NEVER_RENDERED_TAGS = new Set(['script', 'style', 'head', 'meta', 'link', 'title', 'base']);
// 深链深度上限：远低于引擎栈深（防御性），但足以覆盖真实 UI 嵌套；
// MAX_VISITED（100 万）对应的最坏按键数组拷贝开销仍受此限制约束。
const MAX_CHAIN_DEPTH = 256;

// ---- 安全读取小工具（敌对对象上一律降级，绝不抛）----
function safeGet(obj, key) {
  try { return obj ? obj[key] : undefined; } catch { return undefined; }
}
function finiteNum(value) {
  try {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'string') {
      const t = value.trim();
      if (t === '') return null;
      const n = Number(t);
      return Number.isFinite(n) ? n : null;
    }
  } catch {
    return null;
  }
  return null;
}
function safeLowerString(value) {
  // 仅接受原生字符串；敌对值（抛错 toString / valueOf / Symbol.toPrimitive）的
  // 强制转换一律降级为 null，绝不穿透。
  if (typeof value !== 'string') return null;
  try {
    return value.trim().toLowerCase();
  } catch {
    return null;
  }
}
function lowerStr(value) {
  return safeLowerString(value);
}
function nodeTypeOf(node) {
  const t = safeGet(node, 'nodeType');
  return typeof t === 'number' ? t : -1;
}
function tagLowerOf(node) {
  const t = safeGet(node, '_tagLower');
  if (typeof t === 'string' && t) return t.toLowerCase();
  const tn = safeGet(node, 'tagName') || safeGet(node, 'nodeName');
  return typeof tn === 'string' ? tn.toLowerCase() : '';
}

// ---- 矩形归一化（与 air-input/geometry.mjs 同口径的本地复刻）----
function normalizeRect(raw) {
  if (!raw || typeof raw !== 'object') return null;
  try {
    if (Array.isArray(raw)) {
      if (raw.length < 4) return null;
      const x = finiteNum(raw[0]); const y = finiteNum(raw[1]);
      const w = finiteNum(raw[2]); const h = finiteNum(raw[3]);
      if (x === null || y === null || w === null || h === null || w < 0 || h < 0) return null;
      return { x, y, width: w, height: h };
    }
    const left = finiteNum(safeGet(raw, 'left'));
    const top = finiteNum(safeGet(raw, 'top'));
    const right = finiteNum(safeGet(raw, 'right'));
    const bottom = finiteNum(safeGet(raw, 'bottom'));
    const rawX = finiteNum(safeGet(raw, 'x'));
    const rawY = finiteNum(safeGet(raw, 'y'));
    const rawW = finiteNum(safeGet(raw, 'width')) ?? finiteNum(safeGet(raw, 'w'));
    const rawH = finiteNum(safeGet(raw, 'height')) ?? finiteNum(safeGet(raw, 'h'));
    const width = rawW !== null ? rawW : (left !== null && right !== null ? right - left : null);
    const height = rawH !== null ? rawH : (top !== null && bottom !== null ? bottom - top : null);
    if (width === null || height === null || width < 0 || height < 0) return null;
    // 派生差值/原点可能溢出为 Infinity（如 left=-1e308、right=1e308）：病态矩形按未命中。
    if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
    const x = left !== null ? left : (rawX !== null ? rawX : (right !== null ? right - width : null));
    const y = top !== null ? top : (rawY !== null ? rawY : (bottom !== null ? bottom - height : null));
    if (x === null || y === null || !Number.isFinite(x) || !Number.isFinite(y)) return null;
    return { x, y, width, height };
  } catch {
    return null;
  }
}
function normalizeBox(raw) {
  const rect = normalizeRect(raw);
  if (!rect) return null;
  let clipRect = null;
  try {
    if (!Array.isArray(raw)) {
      let clipRaw = safeGet(raw, 'clipRect');
      if (clipRaw === undefined || clipRaw === null) clipRaw = safeGet(raw, 'clip');
      if (clipRaw === undefined || clipRaw === null) clipRaw = safeGet(raw, 'overflowClip');
      if (clipRaw !== undefined && clipRaw !== null) clipRect = normalizeRect(clipRaw);
    }
  } catch {
    clipRect = null;
  }
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, clipRect };
}
function rectContains(rect, px, py) {
  if (!rect) return false;
  return px >= rect.x && px < rect.x + rect.width && py >= rect.y && py < rect.y + rect.height;
}
// 裁剪以 {minX,minY,maxX,maxY} 表示（±Infinity 表示该轴无界），null 表示无裁剪。
function clipFromRect(rect) {
  if (!rect) return null;
  return { minX: rect.x, minY: rect.y, maxX: rect.x + rect.width, maxY: rect.y + rect.height };
}
function clipIntersect(a, b) {
  if (!a) return b;
  if (!b) return a;
  return {
    minX: Math.max(a.minX, b.minX),
    minY: Math.max(a.minY, b.minY),
    maxX: Math.min(a.maxX, b.maxX),
    maxY: Math.min(a.maxY, b.maxY),
  };
}
function clipIsEmpty(clip) {
  return !!clip && (!(clip.minX < clip.maxX) || !(clip.minY < clip.maxY));
}
function clipContains(clip, px, py) {
  if (!clip) return true;
  return px >= clip.minX && px < clip.maxX && py >= clip.minY && py < clip.maxY;
}
function axisClipIntersect(clip, rect, clipX, clipY) {
  const base = clip || { minX: -Infinity, minY: -Infinity, maxX: Infinity, maxY: Infinity };
  const out = { ...base };
  if (clipX) {
    out.minX = Math.max(out.minX, rect.x);
    out.maxX = Math.min(out.maxX, rect.x + rect.width);
  }
  if (clipY) {
    out.minY = Math.max(out.minY, rect.y);
    out.maxY = Math.min(out.maxY, rect.y + rect.height);
  }
  return out;
}
function compareStackKeys(a, b) {
  const ka = Array.isArray(a) ? a : [];
  const kb = Array.isArray(b) ? b : [];
  const len = Math.min(ka.length, kb.length);
  for (let i = 0; i < len; i += 1) {
    const va = typeof ka[i] === 'number' && Number.isFinite(ka[i]) ? ka[i] : null;
    const vb = typeof kb[i] === 'number' && Number.isFinite(kb[i]) ? kb[i] : null;
    if (va === null || vb === null) {
      if (va === vb) continue;
      return va === null ? -1 : 1;
    }
    if (va !== vb) return va < vb ? -1 : 1;
  }
  if (ka.length === kb.length) return 0;
  return ka.length < kb.length ? -1 : 1;
}

// ---- 样式读取 ----
function isRecordLike(style) {
  if (!style || typeof style !== 'object') return false;
  try {
    if (typeof ArrayBuffer !== 'undefined') {
      if (style instanceof ArrayBuffer) return true;
      if (ArrayBuffer.isView(style)) {
        return typeof safeGet(style, 'length') === 'number' && style.length >= STYLE_STRIDE_U32;
      }
    }
    const f32 = safeGet(style, 'f32');
    const u32 = safeGet(style, 'u32');
    return !!(f32 && u32 && typeof safeGet(u32, 'length') === 'number' && u32.length >= STYLE_STRIDE_U32);
  } catch {
    return false;
  }
}
function readU32(style, index) {
  try {
    const v = readStyleU32(style, index);
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}
function readI32(style, index) {
  try {
    const v = readStyleI32(style, index);
    return typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : null;
  } catch {
    return null;
  }
}
function readF32(style, index) {
  try {
    const v = readStyleF32(style, index);
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}
/** 依次读 camel / kebab 字段；'' 视同未声明（VStyleDeclaration 未设属性返回 ''）。 */
function styleField(style, camel, kebab) {
  if (!style || typeof style !== 'object') return undefined;
  let v = safeGet(style, camel);
  if (v === undefined && kebab && kebab !== camel) v = safeGet(style, kebab);
  if (v === '') return undefined;
  return v;
}
function parseZIndex(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? Math.trunc(raw) : 0;
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (t !== '' && t.toLowerCase() !== 'auto') {
      const n = Number(t);
      if (Number.isFinite(n)) return Math.trunc(n);
    }
  }
  return 0;
}
function parseOpacity(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw.trim());
    if (Number.isFinite(n)) return n;
  }
  return null;
}

/**
 * 读取命中相关样式字段。返回三态语义：
 * visibilityState: 'hidden' | 'visible' | null（未声明，继承祖先）；
 * pointerState: 'none' | 'auto' | null（未声明，继承祖先）；
 * displayRaw: 原始 display（字符串小写或枚举数字），displaySpecified 区分未声明。
 */
function readStyleInfo(style) {
  const info = {
    displayNone: false,
    displayContents: false,
    displaySpecified: false,
    visibilityState: null,
    pointerState: null,
    zIndex: 0,
    effectiveZ: 0,
    stackingContext: false,
    overflowClipX: false,
    overflowClipY: false,
    positionStr: null,
    isFlexGridContainer: false,
  };
  if (!style || typeof style !== 'object') return info;
  try {
    if (isRecordLike(style)) {
      const display = readU32(style, STYLE_U32.DISPLAY);
      if (display !== null) {
        info.displaySpecified = true;
        info.displayNone = display === DISPLAY.NONE;
        info.displayContents = display === DISPLAY.CONTENTS;
        info.isFlexGridContainer = display === DISPLAY.FLEX || display === DISPLAY.INLINE_FLEX
          || display === DISPLAY.GRID || display === DISPLAY.INLINE_GRID;
      }
      const vis = readU32(style, STYLE_U32.VISIBILITY);
      if (vis !== null) {
        info.visibilityState = (vis === VISIBILITY.HIDDEN || vis === VISIBILITY.COLLAPSE) ? 'hidden' : 'visible';
      }
      const pe = readU32(style, STYLE_U32.POINTER_EVENTS);
      if (pe !== null) info.pointerState = pe === POINTER_EVENTS.NONE ? 'none' : 'auto';
      const z = readI32(style, STYLE_U32.Z_INDEX);
      if (z !== null) info.zIndex = z;
      // 记录语义：zIndex 直接定 rank（与 air-input readStyleInfo 一致）。
      info.effectiveZ = info.zIndex;
      const pos = readU32(style, STYLE_U32.POSITION);
      if (pos !== null && pos < POSITION_NAMES.length) info.positionStr = POSITION_NAMES[pos];
      const ox = readU32(style, STYLE_U32.OVERFLOW_X);
      const oy = readU32(style, STYLE_U32.OVERFLOW_Y);
      const clipAxis = (v) => v === OVERFLOW.HIDDEN || v === OVERFLOW.CLIP
        || v === OVERFLOW.SCROLL || v === OVERFLOW.AUTO;
      info.overflowClipX = ox !== null && clipAxis(ox);
      info.overflowClipY = oy !== null && clipAxis(oy);
      let forms = info.effectiveZ !== 0;
      const opacity = readF32(style, STYLE_U32.OPACITY);
      if (opacity !== null && opacity < 1) forms = true;
      const ref = readU32(style, STYLE_U32.TRANSFORM_REF);
      if (ref !== null && ref !== 0 && ref !== AUX_NONE) forms = true;
      info.stackingContext = forms;
      return info;
    }

    const rawDisplay = styleField(style, 'display', 'display');
    if (rawDisplay !== undefined && rawDisplay !== null) {
      info.displaySpecified = true;
      if (typeof rawDisplay === 'number') {
        info.displayNone = rawDisplay === DISPLAY.NONE;
        info.displayContents = rawDisplay === DISPLAY.CONTENTS;
        info.isFlexGridContainer = rawDisplay === DISPLAY.FLEX || rawDisplay === DISPLAY.INLINE_FLEX
          || rawDisplay === DISPLAY.GRID || rawDisplay === DISPLAY.INLINE_GRID;
      } else if (typeof rawDisplay === 'string') {
        const d = lowerStr(rawDisplay) || '';
        info.displayNone = d === 'none';
        info.displayContents = d === 'contents';
        info.isFlexGridContainer = FLEX_GRID_DISPLAYS.has(d);
      }
      // 敌对非字符串 display（抛错 toString / Symbol）：已声明但无可读值；
      // displayNone/displayContents 保持 false（按可命中处理，见文件头隔离约定）。
    }
    // visibility 三态：未声明为 null（继承）；显式 hidden/collapse/visible 定值。
    const rawVis = styleField(style, 'visibility', 'visibility');
    if (rawVis !== undefined && rawVis !== null) {
      if (typeof rawVis === 'number') {
        info.visibilityState = (rawVis === VISIBILITY.HIDDEN || rawVis === VISIBILITY.COLLAPSE) ? 'hidden' : 'visible';
      } else if (typeof rawVis === 'string') {
        const v = lowerStr(rawVis);
        if (v === 'hidden' || v === 'collapse') info.visibilityState = 'hidden';
        else if (v === 'visible') info.visibilityState = 'visible';
      }
    }
    // pointer-events 三态：'none' 之外的一切合法值（含 auto/visiblePainted 等）为可命中。
    const rawPe = styleField(style, 'pointerEvents', 'pointer-events');
    if (rawPe !== undefined && rawPe !== null) {
      if (typeof rawPe === 'number') {
        info.pointerState = rawPe === POINTER_EVENTS.NONE ? 'none' : 'auto';
      } else if (typeof rawPe === 'string') {
        const v = lowerStr(rawPe);
        if (v === 'none') info.pointerState = 'none';
        else if (v) info.pointerState = 'auto';
      }
      // 敌对非字符串 pointer-events 同理降级为未声明（null，继承祖先）。
    }
    const rawZ = styleField(style, 'zIndex', 'z-index');
    info.zIndex = parseZIndex(rawZ);
    const rawPos = styleField(style, 'position', 'position');
    if (rawPos !== undefined && rawPos !== null) {
      info.positionStr = typeof rawPos === 'number'
        ? (POSITION_NAMES[rawPos] || null)
        : (typeof rawPos === 'string' ? lowerStr(rawPos) : null);
    }
    const ownDisplayStr = typeof rawDisplay === 'string' ? (lowerStr(rawDisplay) || '') : '';
    const isFlexGridItem = safeGet(style, 'isFlexItem') === true
      || safeGet(style, 'isGridItem') === true
      || FLEX_GRID_DISPLAYS.has(ownDisplayStr);
    info.effectiveZ = (info.positionStr === 'static' && !isFlexGridItem) ? 0 : info.zIndex;

    const rawOverflow = styleField(style, 'overflow', 'overflow');
    const axisClips = (camel, kebab) => {
      let v = styleField(style, camel, kebab);
      if (v === undefined) v = rawOverflow;
      if (v === undefined || v === null) return false;
      if (typeof v === 'number') {
        return v === OVERFLOW.HIDDEN || v === OVERFLOW.CLIP || v === OVERFLOW.SCROLL || v === OVERFLOW.AUTO;
      }
      if (typeof v !== 'string') return false;
      return CLIP_OVERFLOW_VALUES.has(lowerStr(v) || '');
    };
    info.overflowClipX = axisClips('overflowX', 'overflow-x');
    info.overflowClipY = axisClips('overflowY', 'overflow-y');

    let forms = info.effectiveZ !== 0;
    const opacity = parseOpacity(styleField(style, 'opacity', 'opacity'));
    if (opacity !== null && opacity < 1) forms = true;
    const rawIsolation = styleField(style, 'isolation', 'isolation');
    if (typeof rawIsolation === 'string' && lowerStr(rawIsolation) === 'isolate') forms = true;
    const rawTransform = styleField(style, 'transform', 'transform');
    if (rawTransform !== undefined && rawTransform !== null) {
      if (typeof rawTransform === 'string') {
        const t = rawTransform.trim().toLowerCase();
        if (t !== '' && t !== 'none') forms = true;
      } else if (typeof rawTransform === 'object' || typeof rawTransform === 'number') {
        forms = true;
      }
    } else {
      const rawRef = styleField(style, 'transformRef', 'transform-ref');
      if (rawRef !== undefined && rawRef !== null && rawRef !== '') forms = true;
    }
    info.stackingContext = forms;
    return info;
  } catch {
    return info;
  }
}

function resolveEffectiveZ(rawStyle, info, parentIsFlexGrid) {
  if (typeof info.effectiveZ === 'number' && info.effectiveZ !== 0) return info.effectiveZ;
  if (!parentIsFlexGrid || !rawStyle || typeof rawStyle !== 'object') return info.effectiveZ || 0;
  if (isRecordLike(rawStyle)) return info.effectiveZ || 0;
  const rawZ = styleField(rawStyle, 'zIndex', 'z-index');
  if (rawZ !== undefined) return parseZIndex(rawZ);
  return info.effectiveZ || 0;
}

function safeStyleOf(node) {
  if (!node || typeof node !== 'object') return null;
  let rec;
  try { rec = node.styleRecord; } catch { rec = undefined; }
  if (rec !== null && rec !== undefined) return rec;
  try {
    const s = node.style;
    return s && typeof s === 'object' ? s : null;
  } catch {
    return null;
  }
}

// ---- 2D transform（唯一语法与矩阵实现在 air-contracts/transform-parse.mjs）----
function boxTransformOptions(box) {
  if (!box || typeof box !== 'object') return {};
  return {
    percentBaseWidth: safeGet(box, 'width'),
    percentBaseHeight: safeGet(box, 'height'),
  };
}

function composeMatrix(matrix, originRaw, box) {
  if (!matrix || !box) return null;
  return composeCssTransformMatrix(matrix, originRaw, box);
}

function rectAabb(rect, matrix) {
  const r = normalizeRect(rect);
  if (!r) return null;
  if (!matrix) return { x: r.x, y: r.y, width: r.width, height: r.height };
  return transformCssRectAabb(r, matrix);
}

/** Returns { matrix (box-space), inverse } or null (no transform / identity / invalid / singular inverse). */
function readElementTransform(style, sideTables, box) {
  if (!style || typeof style !== 'object' || !box) return null;
  let info;
  try {
    info = readCssStyleTransform(style, sideTables, boxTransformOptions(box));
  } catch {
    return null;
  }
  if (!info || !info.matrix || isIdentityCssTransformMatrix(info.matrix)) return null;
  try {
    const composed = composeCssTransformMatrix(info.matrix, info.origin, box);
    if (!composed) return null;
    return { matrix: composed, inverse: invertCssTransformMatrix(composed) };
  } catch {
    return null;
  }
}

/**
 * Parse a CSS transform value (string, matrix array/object, or {matrix,pctW,pctH} record)
 * into the local 6-element matrix used by elementFromPoint hit testing (same canonical
 * parser as air-input). Exposed for parser parity tests.
 */
export function parseHitTestTransformMatrix(raw, box) {
  return normalizeCssTransformMatrix(raw, boxTransformOptions(box));
}

function resolveSideTables(doc) {
  try {
    const attached = safeGet(doc, '_transformSideTables');
    if (typeof attached === 'function') {
      const tables = attached();
      return tables && typeof tables === 'object' ? tables : null;
    }
    if (attached && typeof attached === 'object') return attached;
  } catch {
    return null;
  }
  return null;
}

/**
 * 读取文档视口尺寸（CSS px）：候选依次为 `_viewport` / `viewport` /
 * `defaultView`（含 `{width,height}` 与 `{innerWidth,innerHeight}` 形态）。
 * 任一候选同时给出有限的宽与高时采用；都没有时返回 null（不做视口界限裁剪）。
 */
export function readViewportSize(doc) {
  if (!doc || typeof doc !== 'object') return null;
  const candidates = [];
  try { candidates.push(doc._viewport); } catch { /* ignore */ }
  try { candidates.push(doc.viewport); } catch { /* ignore */ }
  try { candidates.push(doc.defaultView); } catch { /* ignore */ }
  for (const cand of candidates) {
    if (!cand || typeof cand !== 'object') continue;
    let w = finiteNum(safeGet(cand, 'width'));
    if (w === null) w = finiteNum(safeGet(cand, 'innerWidth'));
    let h = finiteNum(safeGet(cand, 'height'));
    if (h === null) h = finiteNum(safeGet(cand, 'innerHeight'));
    if (w !== null && h !== null && w >= 0 && h >= 0) return { width: w, height: h };
  }
  return null;
}

function hasHiddenAttr(node) {
  try {
    if (safeGet(node, '_hidden') === true) return true;
  } catch { /* ignore */ }
  try {
    const attrs = safeGet(node, '_attrs');
    if (attrs && typeof safeGet(attrs, 'has') === 'function') return !!attrs.has('hidden');
  } catch { /* ignore */ }
  try {
    if (typeof safeGet(node, 'hasAttribute') === 'function') return !!node.hasAttribute('hidden');
  } catch { /* ignore */ }
  return false;
}
function isHiddenInput(node) {
  if (tagLowerOf(node) !== 'input') return false;
  try {
    const attrs = safeGet(node, '_attrs');
    const type = attrs && typeof safeGet(attrs, 'get') === 'function' ? attrs.get('type') : undefined;
    return typeof type === 'string' && type.trim().toLowerCase() === 'hidden';
  } catch {
    return false;
  }
}

/**
 * 收集点 (x, y)（视口 CSS px，有限数）处可接收命中的元素，按层叠顺序
 * 从最上层到最下层排序（元素唯一，文本命中归并到父元素）。
 * 文档无布局盒/无根元素/敌对输入时返回 []，绝不抛错。
 */
export function collectHitElementsAtPoint(doc, x, y) {
  try {
    if (!doc || typeof doc !== 'object') return [];
    if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) return [];
    let root = null;
    try { root = doc.documentElement; } catch { root = null; }
    if (!root || typeof root !== 'object') {
      try { root = doc.body; } catch { root = null; }
    }
    if (!root || typeof root !== 'object') return [];

    const sideTables = resolveSideTables(doc);

    function queryProviderDirect(node) {
      let provider;
      try { provider = doc._layoutProvider; } catch { return null; }
      if (!provider || (typeof provider !== 'object' && typeof provider !== 'function')) return null;
      try {
        if (typeof provider === 'function') {
          const hit = provider(node);
          return hit && typeof hit === 'object' ? hit : null;
        }
        const fn = typeof safeGet(provider, 'getRect') === 'function' ? provider.getRect
          : typeof safeGet(provider, 'query') === 'function' ? provider.query
            : typeof safeGet(provider, 'getBoundingClientRect') === 'function' ? provider.getBoundingClientRect
              : null;
        if (fn) {
          const hit = fn.call(provider, node);
          return hit && typeof hit === 'object' ? hit : null;
        }
        for (const name of ['boxes', 'rects', 'layoutBoxes']) {
          const table = safeGet(provider, name);
          if (!table || typeof table !== 'object') continue;
          if (typeof safeGet(table, 'get') === 'function') {
            const hit = table.get(node) ?? (safeGet(node, 'nodeId') !== undefined ? table.get(safeGet(node, 'nodeId')) : undefined);
            if (hit && typeof hit === 'object') return hit;
          } else {
            const nid = safeGet(node, 'nodeId');
            const hit = nid !== undefined ? (table[nid] ?? table[String(nid)]) : undefined;
            if (hit && typeof hit === 'object') return hit;
          }
        }
      } catch {
        return null;
      }
      return null;
    }

    function safeBoxes(node) {
      let rawList = null;
      try {
        if (typeof safeGet(node, '_layoutRects') === 'function') {
          const list = node._layoutRects();
          if (Array.isArray(list) && list.length > 1) rawList = list;
        }
      } catch { rawList = null; }
      let singleRaw = null;
      try {
        if (typeof safeGet(node, '_layoutRect') === 'function') {
          const hit = node._layoutRect();
          if (hit && typeof hit === 'object') singleRaw = hit;
        }
      } catch { singleRaw = null; }
      if (rawList) {
        const boxes = [];
        const limit = Math.min(rawList.length, MAX_BOXES);
        for (let i = 0; i < limit; i += 1) {
          let item = null;
          try { item = rawList[i]; } catch { item = null; }
          const box = normalizeBox(item);
          if (box) boxes.push(box);
        }
        if (boxes.length) {
          if (singleRaw) {
            const sb = normalizeBox(singleRaw);
            if (sb && sb.clipRect && !boxes[0].clipRect) boxes[0].clipRect = sb.clipRect;
          }
          return boxes;
        }
      }
      if (singleRaw) {
        const box = normalizeBox(singleRaw);
        if (box) return [box];
      }
      try {
        if (typeof safeGet(node, 'getBoundingClientRect') === 'function') {
          const hit = node.getBoundingClientRect();
          const box = normalizeBox(hit);
          if (box) return [box];
        }
      } catch { /* fall through to provider */ }
      const provided = queryProviderDirect(node);
      const box = normalizeBox(provided);
      return box ? [box] : null;
    }

    const state = {
      visited: 0, order: 0, candidates: [],
      onPath: new Set(),
    };

    function pointInBoxes(boxes, transform) {
      if (!boxes || !boxes.length) return false;
      if (!transform) {
        for (const b of boxes) if (rectContains(b, x, y)) return true;
        return false;
      }
      if (!transform.inverse) return false;
      const local = applyCssTransformMatrix(transform.inverse, x, y);
      for (const b of boxes) if (rectContains(b, local.x, local.y)) return true;
      return false;
    }

    function visitChildren(node, ctx, depth) {
      let children = null;
      try { children = node.childNodes; } catch { return; }
      if (!Array.isArray(children)) return;
      // 快照：遍历期间的 mutation（自适应布局回写/敌对 getter）不得改变本轮
      // 已开始的子节点迭代。兄弟广度不设深度式封顶——第 257 个之后的兄弟
      // 同样是合法命中；总量由 MAX_VISITED 预算兜底。
      let snapshot;
      try {
        const len = children.length;
        if (typeof len !== 'number' || !Number.isFinite(len) || len < 0) return;
        const n = Math.floor(len);
        if (n === 0) return;
        snapshot = new Array(n);
        let count = 0;
        for (let i = 0; i < n; i += 1) {
          try {
            const child = children[i];
            if (child !== null && child !== undefined && typeof child === 'object') {
              snapshot[count] = child;
              count += 1;
            }
          } catch { /* 稀疏/敌对索引跳过该槽 */ }
        }
        snapshot.length = count;
      } catch {
        return;
      }
      for (let i = 0; i < snapshot.length; i += 1) {
        visit(snapshot[i], ctx, depth + 1);
      }
    }

    function visitText(node, ctx) {
      const ownStyle = safeStyleOf(node);
      const info = ownStyle ? readStyleInfo(ownStyle) : null;
      if (info && info.displayNone) return;
      if (ctx.providerClip && !clipContains(ctx.providerClip, x, y)) return;
      const boxes = safeBoxes(node);
      if (!boxes) return;
      let transform = ctx.parentTransform || null;
      if (ownStyle && ownStyle !== ctx.parentRawStyle) {
        transform = readElementTransform(ownStyle, sideTables, boxes[0]) || transform;
      }
      if (!pointInBoxes(boxes, transform)) return;
      const effVis = info && info.visibilityState ? info.visibilityState : ctx.effVisibility;
      if (effVis === 'hidden') return;
      if (info && info.pointerState === 'none') return;
      if (!info && ctx.effPointerNone) return;
      if (ctx.overflowClip && !clipContains(ctx.overflowClip, x, y)) return;
      if (!ctx.parentEl) return;
      state.candidates.push({ el: ctx.parentEl, key: ctx.parentKey, order: ctx.parentOrder });
    }

    function visit(node, ctx, depth) {
      if (!node || typeof node !== 'object') return;
      if (depth > MAX_DEPTH || depth > MAX_CHAIN_DEPTH) return;
      state.visited += 1;
      if (state.visited > MAX_VISITED) return;
      // 环防护仅用 onPath（祖先链）：自引用/互引在回到祖先时断环，不靠
      // MAX_VISITED 预算空转。共享节点（同一节点挂在多个父下）必须按每个
      // 父上下文重新判定——全局去重会把 auto 父下的合法命中被先访的
      // none/hidden/clip 父上下文吞掉；重复候选在最终收集时按元素去重。
      if (state.onPath.has(node)) return;
      state.onPath.add(node);
      try {
        visitNode(node, ctx, depth, nodeTypeOf(node));
      } finally {
        state.onPath.delete(node);
      }
    }

    function visitNode(node, ctx, depth, nt) {
      if (nt === 9 || nt === 11) {
        visitChildren(node, ctx, depth);
        return;
      }
      if (nt === 3) {
        visitText(node, ctx);
        return;
      }
      if (nt !== 1) return;

      const tag = tagLowerOf(node);
      if (tag === 'template') return;
      if (ctx.providerClip && !clipContains(ctx.providerClip, x, y)) return;

      const rawStyle = safeStyleOf(node);
      const info = readStyleInfo(rawStyle);
      if (info.displayNone) return;
      if (!info.displaySpecified && hasHiddenAttr(node)) return;
      if (!info.displaySpecified && isHiddenInput(node)) return;
      if (info.displayContents) {
        visitChildren(node, ctx, depth);
        return;
      }
      if (NEVER_RENDERED_TAGS.has(tag)) return;

      state.order += 1;
      const myOrder = state.order;
      const effectiveZ = resolveEffectiveZ(rawStyle, info, ctx.parentIsFlexGrid === true);
      const formsContext = info.stackingContext || effectiveZ !== 0;
      let key;
      let childBaseKey;
      if (formsContext) {
        const layer = effectiveZ < 0 ? 0 : effectiveZ > 0 ? 2 : 1;
        key = (ctx.baseKey || []).concat([layer, effectiveZ, myOrder]);
        childBaseKey = key;
      } else {
        key = (ctx.baseKey || []).concat([1, 0, myOrder]);
        childBaseKey = ctx.baseKey || [];
      }

      const boxes = safeBoxes(node);
      const firstBox = boxes && boxes.length ? boxes[0] : null;
      const transform = firstBox ? readElementTransform(rawStyle, sideTables, firstBox) : null;

      let providerClip = ctx.providerClip || null;
      if (firstBox && firstBox.clipRect) {
        const ownClipRect = transform ? rectAabb(firstBox.clipRect, transform.matrix) : firstBox.clipRect;
        if (!ownClipRect) return;
        providerClip = clipIntersect(providerClip, clipFromRect(ownClipRect));
        if (clipIsEmpty(providerClip) || !clipContains(providerClip, x, y)) return;
      }

      // 祖先 overflow 裁剪：fixed 后代在无变换祖先时逃逸（继续下行继承链重置）。
      let inheritedOverflow = ctx.overflowClip || null;
      if (info.positionStr === 'fixed' && !ctx.hasTransformedAncestor) {
        inheritedOverflow = null;
      }
      let childOverflow = inheritedOverflow;
      if ((info.overflowClipX || info.overflowClipY) && firstBox) {
        const ancRect = transform ? rectAabb(firstBox, transform.matrix) : firstBox;
        if (ancRect) {
          childOverflow = axisClipIntersect(inheritedOverflow, ancRect, info.overflowClipX, info.overflowClipY);
        }
      }

      const effVisibility = info.visibilityState || ctx.effVisibility;
      const effPointerNone = info.pointerState === 'none'
        ? true
        : (info.pointerState === 'auto' ? false : ctx.effPointerNone);

      if (boxes && effVisibility !== 'hidden' && !effPointerNone
        && pointInBoxes(boxes, transform)
        && (!inheritedOverflow || clipContains(inheritedOverflow, x, y))
        && (!providerClip || clipContains(providerClip, x, y))) {
        state.candidates.push({ el: node, key, order: myOrder });
      }

      const childCtx = {
        baseKey: childBaseKey,
        parentKey: key,
        parentOrder: myOrder,
        parentEl: node,
        parentRawStyle: rawStyle,
        parentTransform: transform,
        parentIsFlexGrid: info.isFlexGridContainer === true,
        effVisibility,
        effPointerNone,
        providerClip,
        overflowClip: childOverflow,
        hasTransformedAncestor: ctx.hasTransformedAncestor === true || !!transform,
      };
      visitChildren(node, childCtx, depth);
    }

    const rootCtx = {
      baseKey: [],
      parentKey: [],
      parentOrder: 0,
      parentEl: null,
      parentRawStyle: null,
      parentTransform: null,
      parentIsFlexGrid: false,
      effVisibility: 'visible',
      effPointerNone: false,
      providerClip: null,
      overflowClip: null,
      hasTransformedAncestor: false,
    };
    visit(root, rootCtx, 0);

    const sorted = state.candidates.slice().sort((a, b) => {
      const cmp = compareStackKeys(b.key, a.key);
      if (cmp !== 0) return cmp;
      return b.order - a.order;
    });
    const out = [];
    const seen = new Set();
    for (const c of sorted) {
      if (c.el && !seen.has(c.el)) {
        seen.add(c.el);
        out.push(c.el);
      }
    }
    return out;
  } catch {
    return [];
  }
}
