/**
 * air-input 几何基础：布局矩形归一化、裁剪交集、视口归一化、层叠排序键比较与元素祖先链。
 * 纯函数、零外部依赖，不访问任何宿主全局能力。
 *
 * 矩形口径：
 * - 统一输出 `{ x, y, width, height }`（逻辑 CSS px，绝对坐标，左/上为原点）。
 * - 输入兼容四类布局输出：air-layout 的 `{ x, y, w, h, clipRect? }`、air-platform hit-test 的
 *   `{ x, y, width, height, clipRect? }`、DOMRect 风格 `{ left, top, width, height }` 以及 `[x, y, w, h]`。
 * - 半开区间包含判定：`x >= rx && x < rx + width && y >= ry && y < ry + height`；零宽/零高永不命中。
 * - 合法输入的 `-0` 分量归一化为 `+0`；右/下边缘溢出为非有限值的矩形视为非法
 *   （`normalizeRect` 返回 null、`rectContainsPoint` 返回 false、`intersectRects` 返回 null）。
 */

/**
 * 读取有限数字；非 number 或非有限值返回 null（不做字符串转数字）。
 * @param {any} value
 * @returns {number|null}
 */
export function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function firstFinite(first, second) {
  if (typeof first === 'number' && Number.isFinite(first)) return first;
  if (typeof second === 'number' && Number.isFinite(second)) return second;
  return null;
}

function canonZero(n) {
  return n === 0 ? 0 : n;
}

/**
 * 把多种矩形输入形态归一化为 `{ x, y, width, height }`；非法或负宽高返回 null。
 * 右/下边缘（`x + width` / `y + height`，edge-only 形态即 `right` / `bottom`）
 * 溢出为非有限值时同样返回 null；合法结果的 `-0` 分量归一化为 `+0`。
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
    if (!Number.isFinite(x + width) || !Number.isFinite(y + height)) return null;
    return { x: canonZero(x), y: canonZero(y), width: canonZero(width), height: canonZero(height) };
  }
  // 常见形态（{x,y,width,height} / {x,y,w,h}）先行快路径：x/y 与宽高齐备、
  // 且无 left/top/right/bottom 干扰时直接判定，免 8 次 firstFinite 变参调用；
  // 其余形态（edge-only、缺分量、混写）落回下方通用口径（语义不变）。
  const fx = finiteNumber(raw.x);
  const fy = finiteNumber(raw.y);
  if (fx !== null && fy !== null
    && finiteNumber(raw.left) === null && finiteNumber(raw.top) === null
    && finiteNumber(raw.right) === null && finiteNumber(raw.bottom) === null) {
    const fw = finiteNumber(raw.width) ?? finiteNumber(raw.w);
    const fh = finiteNumber(raw.height) ?? finiteNumber(raw.h);
    if (fw !== null && fh !== null) {
      if (fw < 0 || fh < 0) return null;
      if (!Number.isFinite(fx + fw) || !Number.isFinite(fy + fh)) return null;
      return { x: canonZero(fx), y: canonZero(fy), width: canonZero(fw), height: canonZero(fh) };
    }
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
  if (!Number.isFinite(x + width) || !Number.isFinite(y + height)) return null;
  return { x: canonZero(x), y: canonZero(y), width: canonZero(width), height: canonZero(height) };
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
 * 半开区间矩形包含判定：左/上闭，右/下开（`left <= x < right`、`top <= y < bottom`）。
 * 零宽/零高矩形永不命中；矩形分量或点坐标非有限 number、负宽高、右/下边缘
 * 溢出为非有限值时返回 false。宽高与点坐标均按原始浮点值比较、不做取整。
 * @param {{ x: number, y: number, width: number, height: number }|null} rect
 * @param {number} px
 * @param {number} py
 * @returns {boolean}
 */
export function rectContainsPoint(rect, px, py) {
  if (!rect || typeof rect !== 'object') return false;
  if (typeof px !== 'number' || !Number.isFinite(px)) return false;
  if (typeof py !== 'number' || !Number.isFinite(py)) return false;
  const rx = rect.x;
  const ry = rect.y;
  const rw = rect.width;
  const rh = rect.height;
  if (typeof rx !== 'number' || typeof ry !== 'number'
    || typeof rw !== 'number' || typeof rh !== 'number') return false;
  if (!Number.isFinite(rx) || !Number.isFinite(ry)
    || !Number.isFinite(rw) || !Number.isFinite(rh)) return false;
  if (rw < 0 || rh < 0) return false;
  const right = rx + rw;
  const bottom = ry + rh;
  if (!Number.isFinite(right) || !Number.isFinite(bottom)) return false;
  return px >= rx && px < right && py >= ry && py < bottom;
}

/**
 * 滚动偏移归一化：接受 `{scrollX, scrollY}`（window 别名）或 `{scrollLeft, scrollTop}`
 * （元素别名），返回有限 `{scrollX, scrollY}`；缺失/非有限分量按 0 回退（不抛错、不产生 NaN）。
 * @param {any} scroll
 * @returns {{ scrollX: number, scrollY: number }}
 */
export function normalizeScrollOffsets(scroll) {
  const src = scroll && typeof scroll === 'object' ? scroll : {};
  const sx = firstFinite(src.scrollX, src.scrollLeft);
  const sy = firstFinite(src.scrollY, src.scrollTop);
  return { scrollX: sx === null ? 0 : sx, scrollY: sy === null ? 0 : sy };
}

/**
 * 字段归一化到文档（页）坐标：优先 `clientX/clientY` 加滚动偏移（`page = client + scroll`），
 * 缺失时回退 `pageX/pageY` 原样，再回退 `x/y`（文档坐标原样）。返回有限 `{x, y}` 或 null
 * （全部字段缺失/非有限）。布局矩形以文档（页）坐标表达，与之比较前须统一到该口径；
 * 纯 `{x, y}` 点不加滚动，避免与数值坐标调用点重复加偏移。
 *
 * 注意（M1043 P2-2，桥接缝已知缺口）：`bridge.mjs` 的 `readNormalized` 目前只读
 * `x/clientX`（且按文档坐标原样使用，不读 `pageX/pageY`、不加滚动），其坐标系与本
 * 函数的文档口径不同。本函数供 `screenToLocalPoint`/`offsetPointOf` 与未来桥接改造
 * 共用；在桥采用本归一化（另立 bridge 作用域任务）之前，不要把桥的 `x/y` 直接当作
 * 本函数的返回值相互替换。
 * @param {any} point
 * @param {any} [scroll] 滚动偏移 `{scrollX, scrollY}` / `{scrollLeft, scrollTop}`
 * @returns {{ x: number, y: number }|null}
 */
export function normalizeClientPoint(point, scroll) {
  if (!point || typeof point !== 'object') return null;
  const offsets = normalizeScrollOffsets(scroll);
  const clientX = firstFinite(point.clientX);
  const clientY = firstFinite(point.clientY);
  const pageX = firstFinite(point.pageX);
  const pageY = firstFinite(point.pageY);
  const x = clientX !== null
    ? clientX + offsets.scrollX
    : (pageX !== null ? pageX : firstFinite(point.x));
  const y = clientY !== null
    ? clientY + offsets.scrollY
    : (pageY !== null ? pageY : firstFinite(point.y));
  if (x === null || y === null || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

/**
 * 文档（页）点 → 「屏幕」点 `{x, y}`：减滚动偏移后同时以 `clientX/clientY` 别名呈现，
 * 供数值坐标与对象坐标两种调用点共用同一往返口径。
 * @param {number|{x:number,y:number}} x
 * @param {number|any} [y]
 * @param {any} [scroll]
 * @returns {{x:number,y:number,clientX:number,clientY:number}|null}
 */
export function documentToScreenPoint(x, y, scroll) {
  const client = documentToClientPoint(x, y, scroll);
  if (!client) return null;
  return { x: client.x, y: client.y, clientX: client.x, clientY: client.y };
}

/**
 * 文档（页）坐标 → 客户端（视口）坐标：减滚动偏移。口径与 `normalizeClientPoint` 互为逆：
 * `clientToDocumentPoint(documentToClientPoint(p))` 在有限输入时回到 p 本身。
 * @param {number|{x:number,y:number}} x
 * @param {number} [y]
 * @param {any} [scroll]
 * @returns {{ x: number, y: number }|null}
 */
export function documentToClientPoint(x, y, scroll) {
  const isPointObj = !!(x && typeof x === 'object');
  const px = isPointObj ? finiteNumber(x.x) : finiteNumber(x);
  const py = isPointObj && (y === undefined || (y && typeof y === 'object'))
    ? finiteNumber(x.y)
    : finiteNumber(y);
  if (px === null || py === null) return null;
  const offsets = normalizeScrollOffsets(isPointObj && y && typeof y === 'object' ? y : scroll);
  const cx = px - offsets.scrollX;
  const cy = py - offsets.scrollY;
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) return null;
  return { x: cx, y: cy };
}

/**
 * 客户端（视口）坐标 → 文档（页）坐标：加滚动偏移。与 `documentToClientPoint` 互为逆。
 * @param {number|{x:number,y:number}} x
 * @param {number} [y]
 * @param {any} [scroll]
 * @returns {{ x: number, y: number }|null}
 */
export function clientToDocumentPoint(x, y, scroll) {
  const isPointObj = !!(x && typeof x === 'object');
  const px = isPointObj ? finiteNumber(x.x) : finiteNumber(x);
  const py = isPointObj && (y === undefined || (y && typeof y === 'object'))
    ? finiteNumber(x.y)
    : finiteNumber(y);
  if (px === null || py === null) return null;
  const offsets = normalizeScrollOffsets(isPointObj && y && typeof y === 'object' ? y : scroll);
  const dx = px + offsets.scrollX;
  const dy = py + offsets.scrollY;
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return null;
  return { x: dx, y: dy };
}

/**
 * 裁剪矩形交集；任一方为 null 返回另一方；无正面积交集返回 null。
 * 双方先经 `normalizeRect` 同口径校验：接收对象或 `[x, y, w, h]` 四元组；
 * 任一方非法（非有限分量、负宽高、边缘溢出）返回 null。单方为 null 时，
 * 合法的另一方按原引用返回（沿用既存契约，调用方不得依赖其身份做相等
 * 比较之外的事）；另一方非法则返回 null。边缘相接（交集宽或高为 0）无
 * 正面积，返回 null。
 * @param {{ x: number, y: number, width: number, height: number }|number[]|null} a
 * @param {{ x: number, y: number, width: number, height: number }|number[]|null} b
 */
export function intersectRects(a, b) {
  const aAbsent = a === null || a === undefined;
  const bAbsent = b === null || b === undefined;
  if (aAbsent && bAbsent) return null;
  if (aAbsent) return normalizeRect(b) ? b : null;
  if (bAbsent) return normalizeRect(a) ? a : null;
  // 双方均为已归一化对象形态时走零分配数值快路径（与 normalizeRect 同口径校验：
  // 四分量有限、非负宽高、右/下边缘有限），直接比较字段、不产生中间对象；
  // 其余形态落回 normalizeRect 通用口径（语义不变）。
  const fast = intersectFastPath(a, b);
  if (fast !== undefined) return fast;
  const fa = normalizeRect(a);
  const fb = normalizeRect(b);
  if (!fa || !fb) return null;
  return intersectNormalized(fa, fb);
}

function intersectFastPath(a, b) {
  if (!a || typeof a !== 'object' || Array.isArray(a)) return undefined;
  if (!b || typeof b !== 'object' || Array.isArray(b)) return undefined;
  if (finiteNumber(a.left) !== null || finiteNumber(a.top) !== null
    || finiteNumber(a.right) !== null || finiteNumber(a.bottom) !== null) return undefined;
  if (finiteNumber(b.left) !== null || finiteNumber(b.top) !== null
    || finiteNumber(b.right) !== null || finiteNumber(b.bottom) !== null) return undefined;
  const ax = finiteNumber(a.x);
  const ay = finiteNumber(a.y);
  const bx = finiteNumber(b.x);
  const by = finiteNumber(b.y);
  if (ax === null || ay === null || bx === null || by === null) return undefined;
  const aw = finiteNumber(a.width) ?? finiteNumber(a.w);
  const ah = finiteNumber(a.height) ?? finiteNumber(a.h);
  const bw = finiteNumber(b.width) ?? finiteNumber(b.w);
  const bh = finiteNumber(b.height) ?? finiteNumber(b.h);
  if (aw === null || ah === null || bw === null || bh === null) return undefined;
  if (aw < 0 || ah < 0 || bw < 0 || bh < 0) return undefined;
  const aright = ax + aw;
  const abottom = ay + ah;
  const bright = bx + bw;
  const bbottom = by + bh;
  if (!Number.isFinite(aright) || !Number.isFinite(abottom)
    || !Number.isFinite(bright) || !Number.isFinite(bbottom)) return undefined;
  const left = ax > bx ? ax : bx;
  const top = ay > by ? ay : by;
  const right = aright < bright ? aright : bright;
  const bottom = abottom < bbottom ? abottom : bbottom;
  const width = right - left;
  const height = bottom - top;
  if (!(width > 0) || !(height > 0) || !Number.isFinite(width) || !Number.isFinite(height)) return null;
  return { x: canonZero(left), y: canonZero(top), width, height };
}

function intersectNormalized(na, nb) {
  const left = Math.max(na.x, nb.x);
  const top = Math.max(na.y, nb.y);
  const right = Math.min(na.x + na.width, nb.x + nb.width);
  const bottom = Math.min(na.y + na.height, nb.y + nb.height);
  const width = right - left;
  const height = bottom - top;
  if (!(width > 0) || !(height > 0) || !Number.isFinite(width) || !Number.isFinite(height)) return null;
  return { x: canonZero(left), y: canonZero(top), width, height };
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

const TOUCH_ACTION_TOKENS = new Set([
  'auto', 'none', 'pan-x', 'pan-y', 'pan-left', 'pan-right', 'pan-up', 'pan-down',
  'manipulation', 'pinch-zoom',
]);

/**
 * 解析 CSS `touch-action` 值：返回允许浏览器接管的手势轴
 * `{ panX, panY, pinchZoom }`。缺省/空/非法值按初始值 `auto`（三者全允许，
 * 与「非法声明被丢弃、computed 回到初始值」一致）。`none` 全关；
 * `manipulation` 等价 `pan-x pan-y pinch-zoom`（启用平移与缩放手势，
 * 仅额外禁用双击缩放等非标准手势，故三轴皆开、与 `auto` 一致）；
 * `pan-x`/`pan-left`/`pan-right` 开 x 轴、`pan-y`/`pan-up`/`pan-down` 开 y 轴、
 * `pinch-zoom` 开捏合。方向性 pan（left/right/up/down）按其所属轴计入
 * （门控粒度为轴，与桥的滚动链消费一致）。
 * @param {any} value 样式中的 touch-action 原始值（字符串形态）
 * @returns {{ panX: boolean, panY: boolean, pinchZoom: boolean }}
 */
export function parseTouchAction(value) {
  const auto = { panX: true, panY: true, pinchZoom: true };
  if (typeof value !== 'string') return { ...auto };
  const tokens = value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return { ...auto };
  if (tokens.some((t) => !TOUCH_ACTION_TOKENS.has(t))) return { ...auto };
  if (tokens.includes('none')) {
    return { panX: false, panY: false, pinchZoom: false };
  }
  if (tokens.includes('auto') || tokens.includes('manipulation')) return { ...auto };
  const out = { panX: false, panY: false, pinchZoom: false };
  for (const t of tokens) {
    if (t === 'pan-x' || t === 'pan-left' || t === 'pan-right') out.panX = true;
    else if (t === 'pan-y' || t === 'pan-up' || t === 'pan-down') out.panY = true;
    else if (t === 'pinch-zoom') out.pinchZoom = true;
  }
  return out;
}

const OVERSCROLL_BEHAVIOR_VALUES = new Set(['auto', 'contain', 'none']);

/**
 * 解析 CSS `overscroll-behavior` 简写：单值同时作用于两轴，双值依次为
 * x/y 轴。缺省/空/非法 token 回退 `auto`（初始值）。
 * @param {any} value 样式中的 overscroll-behavior 原始值（字符串形态）
 * @returns {{ x: string, y: string }}
 */
export function parseOverscrollBehavior(value) {
  if (typeof value !== 'string') return { x: 'auto', y: 'auto' };
  const tokens = value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const norm = (t) => (OVERSCROLL_BEHAVIOR_VALUES.has(t) ? t : 'auto');
  if (!tokens.length) return { x: 'auto', y: 'auto' };
  if (tokens.length === 1) {
    const v = norm(tokens[0]);
    return { x: v, y: v };
  }
  return { x: norm(tokens[0]), y: norm(tokens[1]) };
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
