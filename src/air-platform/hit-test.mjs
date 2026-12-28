/**
 * 虚拟文档命中测试（纯函数、零依赖、不访问 DOM）。
 *
 * 模型：
 * - `layout: Map<node, LayoutBox>`，LayoutBox 为 `{ x, y, width, height, clipRect? }`，
 *   clipRect 可写成对象 `{ x, y, width, height }` 或四元组 `[x, y, width, height]`。
 * - `styleOf(node)` 返回节点样式（契约 style-contract 的数值枚举，或同义字符串）。
 * - 绘制顺序即命中优先级（从上到下）：
 *   1. 后出现的兄弟节点绘制在上层 → 逆序遍历 childNodes；
 *   2. 子节点绘制在父节点之上 → 先子树后节点自身；
 *   3. display: none 跳过整棵子树；visibility: hidden 只跳过节点自身（子节点各自判定）；
 *   4. pointer-events: none 的节点本身不作为 target，继续向下层（已检查过的更上层子树…
 *      即后续的其余子树 / 祖先 / 更早兄弟）穿透；子节点按自身样式独立判定。
 *   5. clipRect 存在时点必须落在裁剪矩形内；祖先裁剪与自身裁剪求交（与绘制裁剪语义一致），
 *      点落在裁剪外则整棵子树不命中。
 * - 矩形包含判定采用半开区间：`x >= rx && x < rx + rw && y >= ry && y < ry + rh`
 *   （左/上闭，右/下开；零宽或零高的矩形永不命中）。
 *
 * 不变量硬化（敌对/病态输入一律降级为「无盒/无样式/不命中」，绝不抛错穿透）：
 * - 所有外部读取（input 字段、styleOf 回调与返回值、layout.get、节点 childNodes/parentNode、
 *   布局盒与矩形字段、proxy/getter）失败时按缺失处理；坐标与矩形分量必须是有限 number
 *   （字符串/BigInt/Symbol/NaN/Infinity 一律拒绝，不做隐式转换）。
 * - 矩形宽高必须非负且右/下边缘有限；`-0` 归一化为 `+0`。
 * - hitTest 对每个节点的 childNodes 取快照后逆序遍历（遍历中外部回调改动 live 数组
 *   不影响本次结果）；childNodes 环沿当前祖先链剪枝；深度与总步数设上限，超限子树
 *   按未命中处理（病态超大/超深树不会无限递归或耗尽调用栈）。
 * - buildEventPath 只接受对象型节点：原始类型 target/parent/rootDocument 不进路径；
 *   parentNode 读取失败按链尾处理。
 */

import { DISPLAY, POINTER_EVENTS, VISIBILITY } from '../air-contracts/style-contract.mjs';

/** 命中搜索递归深度上限（防御病态深树爆栈；正常文档树远不及此）。 */
const MAX_DEPTH = 1000;
/** 命中搜索总步数上限（搜索进入节点数 + 子节点快照拷贝数），超限整次搜索按未命中收尾。 */
const MAX_STEPS = 200000;
/** 单节点 childNodes 快照元素数上限；超长列表只保留末尾（最上层优先）一段。 */
const MAX_CHILDREN_SNAPSHOT = 100000;

function safeGet(obj, key) {
  try {
    return obj === null || obj === undefined ? undefined : obj[key];
  } catch {
    return undefined;
  }
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/** `-0` 归一化为 `+0`，其余值原样返回。 */
function canonZero(value) {
  return value === 0 ? 0 : value;
}

function isChainNode(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

/**
 * 归一化矩形输入（对象或四元组）；非法返回 null。
 * 非法包括：非对象、字段非有限 number、负宽高、右/下边缘溢出为非有限、读取字段抛错
 * （含 revoked proxy / 抛错 getter）。合法结果的 `-0` 分量归一化为 `+0`。
 * @param {{x:number,y:number,width:number,height:number}|number[]|null|undefined} raw
 * @returns {{x:number,y:number,width:number,height:number}|null}
 */
export function normalizeRect(raw) {
  try {
    if (!raw || typeof raw !== 'object') return null;
    let x;
    let y;
    let width;
    let height;
    if (Array.isArray(raw)) {
      if (raw.length < 4) return null;
      x = raw[0];
      y = raw[1];
      width = raw[2];
      height = raw[3];
    } else {
      x = raw.x;
      y = raw.y;
      width = raw.width;
      height = raw.height;
    }
    if (
      !isFiniteNumber(x) || !isFiniteNumber(y)
      || !isFiniteNumber(width) || !isFiniteNumber(height)
    ) {
      return null;
    }
    if (width < 0 || height < 0) return null;
    x = canonZero(x);
    y = canonZero(y);
    width = canonZero(width);
    height = canonZero(height);
    if (!Number.isFinite(x + width) || !Number.isFinite(y + height)) return null;
    return { x, y, width, height };
  } catch {
    return null;
  }
}

/**
 * 半开区间矩形包含判定：左/上闭，右/下开。
 * rect 分量或点坐标非有限 number（含字符串/BigInt/Symbol 混入）、负宽高、边缘溢出、
 * 读取抛错时返回 false（不做隐式数值转换）。
 * @param {{x:number,y:number,width:number,height:number}|null} rect
 * @param {number} px
 * @param {number} py
 * @returns {boolean}
 */
export function rectContainsPoint(rect, px, py) {
  if (!rect || typeof rect !== 'object') return false;
  if (!isFiniteNumber(px) || !isFiniteNumber(py)) return false;
  try {
    const rx = rect.x;
    const ry = rect.y;
    const rw = rect.width;
    const rh = rect.height;
    if (!isFiniteNumber(rx) || !isFiniteNumber(ry) || !isFiniteNumber(rw) || !isFiniteNumber(rh)) {
      return false;
    }
    if (rw < 0 || rh < 0) return false;
    const right = rx + rw;
    const bottom = ry + rh;
    if (!Number.isFinite(right) || !Number.isFinite(bottom)) return false;
    return px >= rx && px < right && py >= ry && py < bottom;
  } catch {
    return false;
  }
}

/**
 * 两个裁剪矩形的交集；任意一个为 null 时返回另一个；交集为空返回 null。
 * 矩形经 normalizeRect 同口径校验（接受对象或四元组）：任一方非法（非有限分量、
 * 负宽高、边缘溢出、读取抛错）返回 null；单方为 null 时合法的另一方按原引用返回
 * （沿用既存契约，调用方不得依赖其身份做相等比较之外的事）。
 * @param {{x:number,y:number,width:number,height:number}|null} a
 * @param {{x:number,y:number,width:number,height:number}|null} b
 * @returns {{x:number,y:number,width:number,height:number}|null}
 */
export function intersectRects(a, b) {
  const aAbsent = a === null || a === undefined;
  const bAbsent = b === null || b === undefined;
  if (aAbsent && bAbsent) return null;
  if (aAbsent) return normalizeRect(b) ? b : null;
  if (bAbsent) return normalizeRect(a) ? a : null;
  const na = normalizeRect(a);
  const nb = normalizeRect(b);
  if (!na || !nb) return null;
  const left = Math.max(na.x, nb.x);
  const top = Math.max(na.y, nb.y);
  const right = Math.min(na.x + na.width, nb.x + nb.width);
  const bottom = Math.min(na.y + na.height, nb.y + nb.height);
  const width = right - left;
  const height = bottom - top;
  if (!(width > 0) || !(height > 0) || !Number.isFinite(width) || !Number.isFinite(height)) return null;
  return { x: canonZero(left), y: canonZero(top), width, height };
}

function isDisplayNone(style) {
  if (!style) return false;
  const d = safeGet(style, 'display');
  return d === DISPLAY.NONE || d === 'none';
}

function isVisibilityHidden(style) {
  if (!style) return false;
  const v = safeGet(style, 'visibility');
  return v === VISIBILITY.HIDDEN || v === VISIBILITY.COLLAPSE || v === 'hidden' || v === 'collapse';
}

function isPointerEventsNone(style) {
  if (!style) return false;
  const camel = safeGet(style, 'pointerEvents');
  const p = camel !== undefined ? camel : safeGet(style, 'pointer-events');
  return p === POINTER_EVENTS.NONE || p === 'none';
}

function getLayoutBox(layout, node) {
  if (!layout) return undefined;
  try {
    const get = safeGet(layout, 'get');
    if (typeof get === 'function') return get.call(layout, node);
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * 命中测试：按绘制顺序从上到下找最上层可接收指针事件的节点。
 * 任意外部读取/回调抛错（styleOf、layout.get、getter、proxy）按缺失降级，不向调用方抛错；
 * childNodes 按节点访问时刻的快照逆序遍历，沿祖先链的环被剪枝，深度/步数超上限的部分
 * 子树按未命中处理。
 * @param {{ root: object, layout?: Map<object, object>, styleOf?: (node) => object|null, x: number, y: number }} input
 * @returns {{ target: object, path: object[] }|null}
 */
export function hitTest(input) {
  if (!input || typeof input !== 'object') return null;
  const root = safeGet(input, 'root');
  const layout = safeGet(input, 'layout');
  const styleOf = safeGet(input, 'styleOf');
  const x = safeGet(input, 'x');
  const y = safeGet(input, 'y');
  if (!root || typeof root !== 'object') return null;
  if (!isFiniteNumber(x) || !isFiniteNumber(y)) return null;

  const path = [];
  const ancestors = new Set();
  const budget = { steps: 0, aborted: false };
  const styleFor = typeof styleOf === 'function'
    ? (node) => {
      try {
        return styleOf(node);
      } catch {
        return null;
      }
    }
    : () => null;

  function spend() {
    if (budget.aborted) return false;
    budget.steps += 1;
    if (budget.steps > MAX_STEPS) {
      budget.aborted = true;
      return false;
    }
    return true;
  }

  function snapshotChildren(node) {
    let raw;
    try {
      raw = node.childNodes;
    } catch {
      return [];
    }
    let arr;
    try {
      if (!Array.isArray(raw)) return [];
      arr = raw;
    } catch {
      return [];
    }
    let len;
    try {
      len = arr.length;
    } catch {
      return [];
    }
    if (!isFiniteNumber(len) || len <= 0) return [];
    len = Math.floor(len);
    const start = len > MAX_CHILDREN_SNAPSHOT ? len - MAX_CHILDREN_SNAPSHOT : 0;
    const out = [];
    for (let i = start; i < len; i += 1) {
      if (!spend()) break;
      let child;
      try {
        child = arr[i];
      } catch {
        child = undefined;
      }
      out.push(child);
    }
    return out;
  }

  function search(node, inheritedClip, depth) {
    if (budget.aborted) return null;
    if (!node || typeof node !== 'object') return null;
    if (depth > MAX_DEPTH) return null;
    if (ancestors.has(node)) return null;
    if (!spend()) return null;
    const style = styleFor(node);
    if (isDisplayNone(style)) return null;

    path.push(node);
    ancestors.add(node);

    const box = getLayoutBox(layout, node);
    let clip = inheritedClip || null;
    const clipRaw = box ? safeGet(box, 'clipRect') : undefined;
    if (clipRaw !== undefined && clipRaw !== null) {
      const ownClip = normalizeRect(clipRaw);
      if (!ownClip) {
        path.pop();
        ancestors.delete(node);
        return null;
      }
      clip = intersectRects(clip, ownClip);
      if (!clip || !rectContainsPoint(clip, x, y)) {
        path.pop();
        ancestors.delete(node);
        return null;
      }
    }

    const children = snapshotChildren(node);
    for (let i = children.length - 1; i >= 0; i -= 1) {
      if (budget.aborted) break;
      const found = search(children[i], clip, depth + 1);
      if (found) return found;
    }

    if (box) {
      const rect = normalizeRect(box);
      if (
        rect
        && rectContainsPoint(rect, x, y)
        && !isVisibilityHidden(style)
        && !isPointerEventsNone(style)
      ) {
        return node;
      }
    }

    path.pop();
    ancestors.delete(node);
    return null;
  }

  const target = search(root, null, 0);
  if (!target) return null;
  return { target, path: path.slice() };
}

/**
 * 构造冒泡事件路径：`[target, ...祖先..., 虚拟根(document)]`。
 * 沿 parentNode 链上溯至空；虚根节点本身父节点为 null，故自然落在末位。
 * 可选 `rootDocument`：若链末端不是它则补到末尾（且避免重复）。
 * 只收集对象型节点：原始类型 target 直接返回空路径，链中遇到原始类型 parent 或
 * parentNode 读取抛错即停，原始类型 rootDocument 不补入。
 * @param {object|null|undefined} target
 * @param {object} [rootDocument]
 * @returns {object[]}
 */
export function buildEventPath(target, rootDocument) {
  const path = [];
  if (!isChainNode(target)) return path;
  const seen = new Set();
  let cur = target;
  while (isChainNode(cur) && !seen.has(cur)) {
    seen.add(cur);
    path.push(cur);
    let parent;
    try {
      parent = cur.parentNode;
    } catch {
      parent = null;
    }
    cur = parent === undefined ? null : parent;
  }
  if (isChainNode(rootDocument) && !seen.has(rootDocument)) {
    path.push(rootDocument);
  }
  return path;
}
