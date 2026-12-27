/**
 * air-input 几何基础：布局矩形归一化、裁剪交集、视口归一化、层叠排序键比较与元素祖先链。
 * 纯函数、零外部依赖，不访问任何宿主全局能力。
 *
 * 矩形口径：
 * - 统一输出 `{ x, y, width, height }`（逻辑 CSS px，绝对坐标，左/上为原点）。
 * - 输入兼容四类布局输出：air-layout 的 `{ x, y, w, h, clipRect? }`、air-platform hit-test 的
 *   `{ x, y, width, height, clipRect? }`、DOMRect 风格 `{ left, top, width, height }` 以及 `[x, y, w, h]`。
 * - 半开区间包含判定：`x >= rx && x < rx + width && y >= ry && y < ry + height`；零宽/零高永不命中。
 */

/**
 * 读取有限数字；非 number 或非有限值返回 null（不做字符串转数字）。
 * @param {any} value
 * @returns {number|null}
 */
export function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function firstFinite(...values) {
  for (let i = 0; i < values.length; i += 1) {
    const n = finiteNumber(values[i]);
    if (n !== null) return n;
  }
  return null;
}

/**
 * 把多种矩形输入形态归一化为 `{ x, y, width, height }`；非法或负宽高返回 null。
 * @param {any} raw
 * @returns {{ x: number, y: number, width: number, height: number }|null}
 */
export function normalizeRect(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (Array.isArray(raw)) {
    if (raw.length < 4) return null;
    const x = firstFinite(raw[0]);
    const y = firstFinite(raw[1]);
    const width = firstFinite(raw[2]);
    const height = firstFinite(raw[3]);
    if (x === null || y === null || width === null || height === null) return null;
    if (width < 0 || height < 0) return null;
    return { x, y, width, height };
  }
  const left = firstFinite(raw.left);
  const top = firstFinite(raw.top);
  const right = firstFinite(raw.right);
  const bottom = firstFinite(raw.bottom);
  const rawX = firstFinite(raw.x);
  const rawY = firstFinite(raw.y);
  const rawW = firstFinite(raw.width, raw.w);
  const rawH = firstFinite(raw.height, raw.h);
  const width = rawW !== null ? rawW : (left !== null && right !== null ? right - left : null);
  const height = rawH !== null ? rawH : (top !== null && bottom !== null ? bottom - top : null);
  if (width === null || height === null) return null;
  if (width < 0 || height < 0) return null;
  const x = left !== null ? left : (rawX !== null ? rawX : (right !== null ? right - width : null));
  const y = top !== null ? top : (rawY !== null ? rawY : (bottom !== null ? bottom - height : null));
  if (x === null || y === null) return null;
  return { x, y, width, height };
}

/**
 * 归一化布局盒：保留可选裁剪矩形（`clipRect` / `clip` / `overflowClip`）。
 * 节点自身矩形非法返回 null；裁剪字段非法按「无裁剪」处理。
 * @param {any} raw
 * @returns {{ x: number, y: number, width: number, height: number, clipRect: { x: number, y: number, width: number, height: number }|null }|null}
 */
export function normalizeLayoutBox(raw) {
  const rect = normalizeRect(raw);
  if (!rect) return null;
  let clipRaw = null;
  if (!Array.isArray(raw)) {
    if (raw.clipRect !== undefined && raw.clipRect !== null) clipRaw = raw.clipRect;
    else if (raw.clip !== undefined && raw.clip !== null) clipRaw = raw.clip;
    else if (raw.overflowClip !== undefined && raw.overflowClip !== null) clipRaw = raw.overflowClip;
  }
  const clipRect = clipRaw === null ? null : normalizeRect(clipRaw);
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, clipRect };
}

/**
 * 半开区间矩形包含判定。
 * @param {{ x: number, y: number, width: number, height: number }|null} rect
 * @param {number} px
 * @param {number} py
 * @returns {boolean}
 */
export function rectContainsPoint(rect, px, py) {
  if (!rect) return false;
  if (typeof px !== 'number' || !Number.isFinite(px)) return false;
  if (typeof py !== 'number' || !Number.isFinite(py)) return false;
  return px >= rect.x && px < rect.x + rect.width && py >= rect.y && py < rect.y + rect.height;
}

/**
 * 裁剪矩形交集；任一方为 null 返回另一方；无正面积交集返回 null。
 * @param {{ x: number, y: number, width: number, height: number }|null} a
 * @param {{ x: number, y: number, width: number, height: number }|null} b
 */
export function intersectRects(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  const width = right - left;
  const height = bottom - top;
  if (!(width > 0) || !(height > 0)) return null;
  return { x: left, y: top, width, height };
}

/**
 * 视口归一化：`width/height` 非负有限，`dpr` 正有限（缺省 1）。
 * @param {any} raw
 * @returns {{ width: number, height: number, dpr: number }}
 */
export function normalizeViewport(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const w = firstFinite(src.width, src.innerWidth);
  const h = firstFinite(src.height, src.innerHeight);
  const d = firstFinite(src.dpr, src.devicePixelRatio);
  return {
    width: w !== null && w >= 0 ? w : 0,
    height: h !== null && h >= 0 ? h : 0,
    dpr: d !== null && d > 0 ? d : 1,
  };
}

/**
 * 元素祖先链：`[node, parentElement, ..., 顶层元素]`，遇到文档节点停止；非元素返回 `[]`。
 * 用于 `:hover` / `:active` 伪类沿祖先链同步（不含文档节点本身）。
 * @param {any} node
 * @returns {object[]}
 */
export function elementChainOf(node) {
  const out = [];
  let cur = node;
  let guard = 0;
  while (cur && typeof cur === 'object' && cur.nodeType === 1 && guard < 100000) {
    out.push(cur);
    cur = cur.parentNode;
    guard += 1;
  }
  return out;
}

/**
 * 把 wheel 增量归一化到逻辑 CSS px：`deltaMode` 0=像素原样、1=行（×16）、2=页（×视口尺寸）。
 * 非法增量按 0、未知模式按像素处理；页模式缺视口尺寸时回退行高口径（×16）。
 * @param {number} deltaX
 * @param {number} deltaY
 * @param {number} deltaMode
 * @param {{ width?: number, height?: number }} [viewport]
 * @returns {{ x: number, y: number }}
 */
export function normalizeWheelDeltas(deltaX, deltaY, deltaMode, viewport) {
  const dx = typeof deltaX === 'number' && Number.isFinite(deltaX) ? deltaX : 0;
  const dy = typeof deltaY === 'number' && Number.isFinite(deltaY) ? deltaY : 0;
  const mode = typeof deltaMode === 'number' && Number.isFinite(deltaMode) ? Math.trunc(deltaMode) : 0;
  if (mode === 1) return { x: dx * 16, y: dy * 16 };
  if (mode === 2) {
    const w = viewport && typeof viewport.width === 'number' && Number.isFinite(viewport.width) && viewport.width > 0 ? viewport.width : 16;
    const h = viewport && typeof viewport.height === 'number' && Number.isFinite(viewport.height) && viewport.height > 0 ? viewport.height : 16;
    return { x: dx * w, y: dy * h };
  }
  return { x: dx, y: dy };
}

/**
 * 层叠排序键比较：键为扁平数字数组 `[layer, z, order, ...]`，按字典序比较（越大越在上层）。
 * 任一方不是数组时按空键处理。
 * @param {number[]} a
 * @param {number[]} b
 * @returns {number} -1 | 0 | 1
 */
export function compareStackKeys(a, b) {
  const ka = Array.isArray(a) ? a : [];
  const kb = Array.isArray(b) ? b : [];
  const len = Math.min(ka.length, kb.length);
  for (let i = 0; i < len; i += 1) {
    const va = finiteNumber(ka[i]);
    const vb = finiteNumber(kb[i]);
    if (va === null || vb === null) {
      if (va === vb) continue;
      return va === null ? -1 : 1;
    }
    if (va !== vb) return va < vb ? -1 : 1;
  }
  if (ka.length === kb.length) return 0;
  return ka.length < kb.length ? -1 : 1;
}
