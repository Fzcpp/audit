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

// ---- 2D transform（与 air-input/transform.mjs 同口径的本地子集）----
function cleanZero(v) { return v === 0 ? 0 : v; }
function mulSix(m1, m2) {
  return [
    cleanZero(m1[0] * m2[0] + m1[2] * m2[1]),
    cleanZero(m1[1] * m2[0] + m1[3] * m2[1]),
    cleanZero(m1[0] * m2[2] + m1[2] * m2[3]),
    cleanZero(m1[1] * m2[2] + m1[3] * m2[3]),
    cleanZero(m1[0] * m2[4] + m1[2] * m2[5] + m1[4]),
    cleanZero(m1[1] * m2[4] + m1[3] * m2[5] + m1[5]),
  ];
}
const ANGLE_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))(deg|rad|grad|turn)?$/i;
const LENGTH_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|em|rem|vw|vh|%)?$/i;
function parseAngleDeg(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string') return null;
  const m = ANGLE_RE.exec(raw.trim());
  if (!m) return null;
  const v = Number(m[1]);
  if (!Number.isFinite(v)) return null;
  const unit = (m[2] || 'deg').toLowerCase();
  if (unit === 'deg') return v;
  if (unit === 'rad') return (v * 180) / Math.PI;
  if (unit === 'grad') return v * 0.9;
  if (unit === 'turn') return v * 360;
  return null;
}
function parseLengthPx(raw, axis, box) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string') return null;
  const m = LENGTH_RE.exec(raw.trim());
  if (!m) return null;
  const v = Number(m[1]);
  if (!Number.isFinite(v)) return null;
  const unit = (m[2] || 'px').toLowerCase();
  if (unit === 'px') return v;
  if (unit === '%') {
    const base = axis === 'y' ? (box ? box.height : 0) : (box ? box.width : 0);
    return (v * (Number.isFinite(base) ? base : 0)) / 100;
  }
  if (unit === 'em' || unit === 'rem') return v * 16;
  return null;
}
function parseScaleFactor(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (s === '') return null;
  if (s.endsWith('%')) {
    const n = Number(s.slice(0, -1));
    return Number.isFinite(n) ? n / 100 : null;
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}
function transformFnMatrix(fn, args, box) {
  if (fn === 'translate' || fn === 'translatex' || fn === 'translatey') {
    if (fn === 'translate' ? (args.length < 1 || args.length > 2) : args.length !== 1) return null;
    const txRaw = fn === 'translatey' ? 0 : args[0];
    const tyRaw = fn === 'translate' ? (args.length > 1 ? args[1] : 0) : (fn === 'translatey' ? args[0] : 0);
    const tx = parseLengthPx(txRaw, 'x', box);
    const ty = parseLengthPx(tyRaw, 'y', box);
    if (tx === null || ty === null) return null;
    return [1, 0, 0, 1, tx, ty];
  }
  if (fn === 'scale' || fn === 'scalex' || fn === 'scaley') {
    if (fn === 'scale' ? (args.length < 1 || args.length > 2) : args.length !== 1) return null;
    const sx = parseScaleFactor(fn === 'scaley' ? 1 : args[0]);
    const sy = parseScaleFactor(fn === 'scalex' ? 1 : (args.length > 1 ? args[1] : args[0]));
    if (sx === null || sy === null) return null;
    return [sx, 0, 0, sy, 0, 0];
  }
  if (fn === 'rotate') {
    if (args.length !== 1) return null;
    const deg = parseAngleDeg(args[0]);
    if (deg === null) return null;
    const rad = (deg * Math.PI) / 180;
    const cos = Math.cos(rad); const sin = Math.sin(rad);
    return [cos, sin, -sin, cos, 0, 0];
  }
  if (fn === 'skew' || fn === 'skewx' || fn === 'skewy') {
    if (fn === 'skew' ? (args.length < 1 || args.length > 2) : args.length !== 1) return null;
    let ax = 0; let ay = 0;
    if (fn === 'skew') {
      ax = parseAngleDeg(args[0]);
      ay = args.length > 1 ? parseAngleDeg(args[1]) : 0;
    } else if (fn === 'skewx') {
      ax = parseAngleDeg(args[0]);
    } else {
      ay = parseAngleDeg(args[0]);
    }
    if (ax === null || ay === null) return null;
    return [1, Math.tan((ay * Math.PI) / 180), Math.tan((ax * Math.PI) / 180), 1, 0, 0];
  }
  if (fn === 'matrix') {
    if (args.length !== 6) return null;
    const nums = args.map((a) => (typeof a === 'number' ? a : Number(String(a).trim())));
    if (nums.some((n) => !Number.isFinite(n))) return null;
    return nums.map(cleanZero);
  }
  return null;
}
function parseTransformString(text, box) {
  const s = String(text).trim();
  if (s === '' || s.toLowerCase() === 'none') return null;
  let combined = IDENTITY.slice();
  let pos = 0;
  let consumed = 0;
  while (pos < s.length) {
    while (pos < s.length && /[\s,]/.test(s[pos])) pos += 1;
    if (pos >= s.length) break;
    const m = /^([a-zA-Z]+)\s*\(/.exec(s.slice(pos));
    if (!m) return null;
    const fn = m[1].toLowerCase();
    const open = pos + m[0].length;
    let depth = 1;
    let i = open;
    while (i < s.length && depth > 0) {
      if (s[i] === '(') depth += 1;
      else if (s[i] === ')') depth -= 1;
      i += 1;
    }
    if (depth !== 0) return null;
    const argsRaw = s.slice(open, i - 1);
    pos = i;
    consumed += 1;
    if (argsRaw.includes('(') || argsRaw.includes(')')) return null;
    const args = argsRaw.split(/[\s,]+/).filter((a) => a !== '');
    const fm = transformFnMatrix(fn, args, box);
    if (!fm) return null;
    combined = mulSix(combined, fm);
  }
  if (consumed === 0) return null;
  return combined.map((v) => (Math.abs(v) < 1e-12 ? 0 : cleanZero(v)));
}
function normalizeMatrix(raw, box) {
  if (raw === null || raw === undefined) return null;
  try {
    if (typeof raw === 'string') return parseTransformString(raw, box);
    if (Array.isArray(raw) || (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(raw))) {
      if (raw.length !== 6) return null;
      const out = [];
      for (let i = 0; i < 6; i += 1) {
        const n = finiteNum(safeGet(raw, i));
        if (n === null) return null;
        out.push(cleanZero(n));
      }
      return out;
    }
    if (typeof raw === 'object') {
      if (safeGet(raw, 'matrix') !== undefined && raw.matrix !== raw) {
        return normalizeMatrix(safeGet(raw, 'matrix'), box);
      }
      const pick = (a, b) => {
        const va = safeGet(raw, a);
        const vb = safeGet(raw, b);
        return va !== undefined ? va : vb;
      };
      const vals = [
        pick('a', 0), pick('b', 1), pick('c', 2), pick('d', 3),
        pick('tx', 'e'), pick('ty', 'f'),
      ];
      // tx/ty 以键名 e/f 索引 4/5 的优先级：对象键优先、索引兜底。
      if (vals[4] === undefined && safeGet(raw, 4) !== undefined) vals[4] = safeGet(raw, 4);
      if (vals[5] === undefined && safeGet(raw, 5) !== undefined) vals[5] = safeGet(raw, 5);
      const out = [];
      for (const v of vals) {
        const n = finiteNum(v);
        if (n === null) return null;
        out.push(cleanZero(n));
      }
      return out;
    }
  } catch {
    return null;
  }
  return null;
}
function isIdentityMatrix(m) {
  return !!m && m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0;
}
function invertMatrix(m) {
  if (!m) return null;
  const [a, b, c, d, tx, ty] = m;
  const det = a * d - b * c;
  if (!Number.isFinite(det) || Math.abs(det) <= DET_EPS) return null;
  const out = [
    d / det, -b / det, -c / det, a / det,
    (c * ty - d * tx) / det, (b * tx - a * ty) / det,
  ];
  if (out.some((v) => !Number.isFinite(v))) return null;
  return out.map(cleanZero);
}
function applyMatrix(m, x, y) {
  return {
    x: cleanZero(m[0] * x + m[2] * y + m[4]),
    y: cleanZero(m[1] * x + m[3] * y + m[5]),
  };
}
function resolveOrigin(raw, box) {
  const width = box ? box.width : 0;
  const height = box ? box.height : 0;
  const center = { x: cleanZero(width / 2), y: cleanZero(height / 2) };
  if (raw === null || raw === undefined) return center;
  let xRaw;
  let yRaw;
  if (Array.isArray(raw) || (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(raw))) {
    if (raw.length === 0) return center;
    xRaw = safeGet(raw, 0);
    yRaw = raw.length > 1 ? safeGet(raw, 1) : undefined;
  } else if (typeof raw === 'string') {
    const tokens = raw.trim().split(/[\s,]+/).filter((t) => t !== '');
    if (tokens.length === 0) return center;
    if (tokens.length === 1) {
      xRaw = tokens[0];
    } else {
      const isH = (t) => t === 'left' || t === 'right';
      const isV = (t) => t === 'top' || t === 'bottom';
      const first = tokens[0].toLowerCase();
      const second = tokens[1].toLowerCase();
      if ((isV(first) && !isV(second)) || (isH(second) && !isH(first))) {
        xRaw = tokens[1]; yRaw = tokens[0];
      } else {
        xRaw = tokens[0]; yRaw = tokens[1];
      }
    }
  } else if (typeof raw === 'object') {
    if (safeGet(raw, 'x') === undefined && safeGet(raw, 'y') === undefined) return center;
    xRaw = safeGet(raw, 'x');
    yRaw = safeGet(raw, 'y');
  } else {
    return center;
  }
  if (yRaw === undefined && typeof xRaw === 'string') {
    const t = xRaw.trim().toLowerCase();
    if (t === 'top' || t === 'bottom') { yRaw = xRaw; xRaw = undefined; }
  }
  const parseToken = (token, axis) => {
    if (typeof token === 'number') return Number.isFinite(token) ? token : null;
    if (typeof token !== 'string') return null;
    const t = token.trim().toLowerCase();
    if (t === 'center') return axis === 'x' ? width / 2 : height / 2;
    if (axis === 'x' && t === 'left') return 0;
    if (axis === 'x' && t === 'right') return width;
    if (axis === 'y' && t === 'top') return 0;
    if (axis === 'y' && t === 'bottom') return height;
    const m = LENGTH_RE.exec(t);
    if (!m) return null;
    const v = Number(m[1]);
    if (!Number.isFinite(v)) return null;
    const unit = (m[2] || 'px').toLowerCase();
    if (unit === 'px') return v;
    if (unit === '%') return axis === 'x' ? (v * width) / 100 : (v * height) / 100;
    return null;
  };
  const rx = xRaw === undefined ? null : parseToken(xRaw, 'x');
  const ry = yRaw === undefined ? null : parseToken(yRaw, 'y');
  return {
    x: cleanZero(rx === null ? width / 2 : rx),
    y: cleanZero(ry === null ? height / 2 : ry),
  };
}
function composeMatrix(matrix, originRaw, box) {
  if (!matrix || !box) return null;
  const o = resolveOrigin(originRaw === undefined ? null : originRaw, box);
  const cx = box.x + o.x;
  const cy = box.y + o.y;
  const [a, b, c, d, tx, ty] = matrix;
  return [
    a, b, c, d,
    cleanZero(tx + cx - a * cx - c * cy),
    cleanZero(ty + cy - b * cx - d * cy),
  ];
}
function rectAabb(rect, matrix) {
  const r = normalizeRect(rect);
  if (!r) return null;
  if (!matrix) return { x: r.x, y: r.y, width: r.width, height: r.height };
  const pts = [
    applyMatrix(matrix, r.x, r.y),
    applyMatrix(matrix, r.x + r.width, r.y),
    applyMatrix(matrix, r.x, r.y + r.height),
    applyMatrix(matrix, r.x + r.width, r.y + r.height),
  ];
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  const minX = Math.min(...xs); const maxX = Math.max(...xs);
  const minY = Math.min(...ys); const maxY = Math.max(...ys);
  return {
    x: cleanZero(minX), y: cleanZero(minY),
    width: cleanZero(maxX - minX), height: cleanZero(maxY - minY),
  };
}
function lookupSideTable(table, ref) {
  if (table === undefined || table === null) return undefined;
  try {
    if (typeof table === 'function') return table(ref);
    if (Array.isArray(table) || (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(table))) {
      return safeGet(table, ref);
    }
    if (typeof safeGet(table, 'get') === 'function') return table.get(ref);
    if (typeof table === 'object' && Object.prototype.hasOwnProperty.call(table, ref)) return table[ref];
  } catch {
    return undefined;
  }
  return undefined;
}
function resolveMatrixRef(sideTables, ref, box) {
  if (ref === null || ref === undefined) return null;
  try {
    let value;
    if (typeof ref === 'object') {
      value = ref;
    } else if (typeof ref === 'number') {
      if (!Number.isFinite(ref) || ref < 0 || ref === AUX_NONE) return null;
      if (!sideTables || typeof sideTables !== 'object') return null;
      value = lookupSideTable(safeGet(sideTables, 'transform'), ref);
      if (value === undefined || value === null) value = lookupSideTable(safeGet(sideTables, 'transforms'), ref);
    } else {
      return null;
    }
    if (value === undefined || value === null) return null;
    return normalizeMatrix(value, box);
  } catch {
    return null;
  }
}
function readOriginField(style) {
  if (!style || typeof style !== 'object') return undefined;
  const usable = (v) => v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '');
  try {
    const direct = safeGet(style, 'transformOrigin');
    if (usable(direct)) return direct;
  } catch { /* hostile getter ignored */ }
  try {
    const kebab = safeGet(style, 'transform-origin');
    if (usable(kebab)) return kebab;
  } catch { /* ignore */ }
  try {
    const extras = safeGet(style, 'boxExtras');
    if (extras && typeof extras === 'object') {
      const eo = safeGet(extras, 'transformOrigin');
      if (usable(eo)) return eo;
    }
  } catch { /* ignore */ }
  return undefined;
}
/** 返回 { matrix(文档坐标), inverse } 或 null（无变换/恒等/非法/奇异）。 */
function readElementTransform(style, sideTables, box) {
  if (!style || typeof style !== 'object' || !box) return null;
  let matrix = null;
  try {
    if (isRecordLike(style)) {
      const ref = readU32(style, STYLE_U32.TRANSFORM_REF);
      if (ref !== null && ref !== 0 && ref !== AUX_NONE) {
        matrix = resolveMatrixRef(sideTables, ref, box);
      }
      if (!matrix) {
        const own = safeGet(style, 'transform');
        if (own !== undefined && own !== null) {
          matrix = typeof own === 'number' ? resolveMatrixRef(sideTables, own, box) : normalizeMatrix(own, box);
        }
      }
      if (!matrix) {
        const ownRef = safeGet(style, 'transformRef');
        if (ownRef !== undefined && ownRef !== null) matrix = resolveMatrixRef(sideTables, ownRef, box);
      }
    } else {
      const own = safeGet(style, 'transform');
      if (own !== undefined && own !== null) {
        matrix = typeof own === 'number' ? resolveMatrixRef(sideTables, own, box) : normalizeMatrix(own, box);
      }
      if (!matrix) {
        const ownRef = safeGet(style, 'transformRef');
        if (ownRef !== undefined && ownRef !== null) matrix = resolveMatrixRef(sideTables, ownRef, box);
      }
    }
  } catch {
    return null;
  }
  if (!matrix || isIdentityMatrix(matrix)) return null;
  try {
    const composed = composeMatrix(matrix, readOriginField(style), box);
    if (!composed) return null;
    // 与桥 safeTransform 同口径：矩阵存在但奇异（如 scale(0)）时仍返回
    // { matrix, inverse: null }——节点自身不可命中，但裁剪等仍走变换分支。
    return { matrix: composed, inverse: invertMatrix(composed) };
  } catch {
    return null;
  }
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
      const local = applyMatrix(transform.inverse, x, y);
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
