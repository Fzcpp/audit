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
 */

import { DISPLAY, POINTER_EVENTS, VISIBILITY } from '../air-contracts/style-contract.mjs';

/**
 * 归一化矩形输入（对象或四元组）；非法返回 null。
 * @param {{x:number,y:number,width:number,height:number}|number[]|null|undefined} raw
 * @returns {{x:number,y:number,width:number,height:number}|null}
 */
export function normalizeRect(raw) {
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
    typeof x !== 'number' || !Number.isFinite(x)
    || typeof y !== 'number' || !Number.isFinite(y)
    || typeof width !== 'number' || !Number.isFinite(width)
    || typeof height !== 'number' || !Number.isFinite(height)
  ) {
    return null;
  }
  return { x, y, width, height };
}

/**
 * 半开区间矩形包含判定：左/上闭，右/下开。
 * @param {{x:number,y:number,width:number,height:number}|null} rect
 * @param {number} px
 * @param {number} py
 * @returns {boolean}
 */
export function rectContainsPoint(rect, px, py) {
  if (!rect) return false;
  if (!Number.isFinite(px) || !Number.isFinite(py)) return false;
  return px >= rect.x && px < rect.x + rect.width && py >= rect.y && py < rect.y + rect.height;
}

/**
 * 两个裁剪矩形的交集；任意一个为 null 时返回另一个；交集为空返回 null。
 * @param {{x:number,y:number,width:number,height:number}|null} a
 * @param {{x:number,y:number,width:number,height:number}|null} b
 * @returns {{x:number,y:number,width:number,height:number}|null}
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

function isDisplayNone(style) {
  if (!style) return false;
  const d = style.display;
  return d === DISPLAY.NONE || d === 'none';
}

function isVisibilityHidden(style) {
  if (!style) return false;
  const v = style.visibility;
  return v === VISIBILITY.HIDDEN || v === VISIBILITY.COLLAPSE || v === 'hidden' || v === 'collapse';
}

function isPointerEventsNone(style) {
  if (!style) return false;
  const p = style.pointerEvents !== undefined ? style.pointerEvents : style['pointer-events'];
  return p === POINTER_EVENTS.NONE || p === 'none';
}

function getLayoutBox(layout, node) {
  if (!layout) return undefined;
  if (typeof layout.get === 'function') return layout.get(node);
  return undefined;
}

/**
 * 命中测试：按绘制顺序从上到下找最上层可接收指针事件的节点。
 * @param {{ root: object, layout?: Map<object, object>, styleOf?: (node) => object|null, x: number, y: number }} input
 * @returns {{ target: object, path: object[] }|null}
 */
export function hitTest(input) {
  if (!input || typeof input !== 'object') return null;
  const { root, layout, styleOf, x, y } = input;
  if (!root || typeof root !== 'object') return null;
  if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) {
    return null;
  }

  const path = [];
  const styleFor = typeof styleOf === 'function' ? styleOf : () => null;

  function search(node, inheritedClip) {
    if (!node || typeof node !== 'object') return null;
    const style = styleFor(node);
    if (isDisplayNone(style)) return null;

    path.push(node);

    const box = getLayoutBox(layout, node);
    let clip = inheritedClip || null;
    if (box && box.clipRect !== undefined && box.clipRect !== null) {
      const ownClip = normalizeRect(box.clipRect);
      clip = intersectRects(clip, ownClip);
      if (!clip || !rectContainsPoint(clip, x, y)) {
        path.pop();
        return null;
      }
    }

    const children = Array.isArray(node.childNodes) ? node.childNodes : [];
    for (let i = children.length - 1; i >= 0; i -= 1) {
      const found = search(children[i], clip);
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
    return null;
  }

  const target = search(root, null);
  if (!target) return null;
  return { target, path: path.slice() };
}

/**
 * 构造冒泡事件路径：`[target, ...祖先..., 虚拟根(document)]`。
 * 沿 parentNode 链上溯至空；虚根节点本身父节点为 null，故自然落在末位。
 * 可选 `rootDocument`：若链末端不是它则补到末尾（且避免重复）。
 * @param {object|null|undefined} target
 * @param {object} [rootDocument]
 * @returns {object[]}
 */
export function buildEventPath(target, rootDocument) {
  const path = [];
  if (target === null || target === undefined) return path;
  const seen = new Set();
  let cur = target;
  while (cur !== null && cur !== undefined && !seen.has(cur)) {
    seen.add(cur);
    path.push(cur);
    const parent = cur.parentNode;
    cur = parent === undefined ? null : parent;
  }
  if (rootDocument !== undefined && rootDocument !== null && !seen.has(rootDocument)) {
    path.push(rootDocument);
  }
  return path;
}
