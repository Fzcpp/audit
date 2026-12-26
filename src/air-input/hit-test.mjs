/**
 * air-input 命中测试：按 air-vnode 树 + 布局矩形 + 计算样式求最上层可接收指针事件的元素。
 * 纯函数、零外部依赖；布局与样式一律经注入回调读取，不访问任何宿主全局能力。
 *
 * 命中排除规则（与绘制/浏览器语义对齐）：
 * - `display: none`：跳过节点本身与整棵子树；
 * - `pointer-events: none`：跳过节点自身的矩形判定，继续判定其后代与下层兄弟（可穿透）；
 * - `visibility: hidden | collapse`：只跳过节点自身，子节点按各自样式独立判定；
 * - `clipRect`：节点及其后代的可用区域与祖先裁剪逐层求交，点落在裁剪外则整棵子树不参与命中；
 * - 文本节点命中后上溯到最近父元素作为事件目标（文本不是事件目标）。
 *
 * 层叠（z-index）模型（有意的简化、确定性）：
 * - 节点 `zIndex` 为非零有限数时开启一个层叠上下文；`zIndex` 为 0 / auto 的节点留在当前上下文的常规流层。
 * - 同一层叠上下文内的绘制/命中优先级由扁平键 `[layer, zIndex, preorder]` 决定：
 *   - layer 0：负 zIndex 上下文（z 升序，越接近 0 越在上）；
 *   - layer 1：常规流元素（按前序树序，后者在上，后代在后代之上）；
 *   - layer 2：正 zIndex 上下文（z 升序，越大越在上）。
 * - 上下文节点内部的后代键在其键之后继续追加；键按字典序比较，越大越在上；
 *   同 z 同层按前序树序决胜（DOM 中靠后的在上）。
 * - 未设置 zIndex 的普通重叠场景退化为「后者在上、子在上、可穿透」的常规命中顺序。
 */

import {
  DISPLAY, POINTER_EVENTS, STYLE_STRIDE_U32, STYLE_U32, VISIBILITY,
  readStyleI32, readStyleU32,
} from '../air-contracts/style-contract.mjs';
import {
  compareStackKeys, intersectRects, normalizeLayoutBox, rectContainsPoint,
} from './geometry.mjs';

const EMPTY_STYLE_INFO = Object.freeze({
  displayNone: false,
  visibilityHidden: false,
  pointerEventsNone: false,
  zIndex: 0,
});

function isStyleRecordLike(style) {
  if (!style || typeof style !== 'object') return false;
  if (typeof ArrayBuffer !== 'undefined') {
    if (style instanceof ArrayBuffer) return true;
    if (ArrayBuffer.isView(style)) {
      return typeof style.length === 'number' && style.length >= STYLE_STRIDE_U32;
    }
  }
  return !!(style.f32 && style.u32 && typeof style.u32.length === 'number' && style.u32.length >= STYLE_STRIDE_U32);
}

function readRecordStyleInfo(style) {
  const display = readStyleU32(style, STYLE_U32.DISPLAY);
  const visibility = readStyleU32(style, STYLE_U32.VISIBILITY);
  const pointerEvents = readStyleU32(style, STYLE_U32.POINTER_EVENTS);
  const zIndex = readStyleI32(style, STYLE_U32.Z_INDEX);
  return {
    displayNone: display === DISPLAY.NONE,
    visibilityHidden: visibility === VISIBILITY.HIDDEN || visibility === VISIBILITY.COLLAPSE,
    pointerEventsNone: pointerEvents === POINTER_EVENTS.NONE,
    zIndex: typeof zIndex === 'number' && Number.isFinite(zIndex) ? Math.trunc(zIndex) : 0,
  };
}

function lowerString(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : null;
}

function readObjectStyleInfo(style) {
  const display = style.display;
  const displayNone = display === DISPLAY.NONE || lowerString(display) === 'none';

  const visibility = style.visibility;
  const visStr = lowerString(visibility);
  const visibilityHidden = visibility === VISIBILITY.HIDDEN || visibility === VISIBILITY.COLLAPSE
    || visStr === 'hidden' || visStr === 'collapse';

  let pointerEvents = style.pointerEvents;
  if (pointerEvents === undefined) pointerEvents = style['pointer-events'];
  const pointerEventsNone = pointerEvents === POINTER_EVENTS.NONE || lowerString(pointerEvents) === 'none';

  let rawZ = style.zIndex;
  if (rawZ === undefined) rawZ = style['z-index'];
  let zIndex = 0;
  if (typeof rawZ === 'number') {
    if (Number.isFinite(rawZ)) zIndex = Math.trunc(rawZ);
  } else if (typeof rawZ === 'string') {
    const text = rawZ.trim();
    if (text !== '' && text.toLowerCase() !== 'auto') {
      const parsed = Number(text);
      if (Number.isFinite(parsed)) zIndex = Math.trunc(parsed);
    }
  }
  return { displayNone, visibilityHidden, pointerEventsNone, zIndex };
}

/**
 * 从样式源读取命中相关字段：兼容 air-contracts 80-word StyleRecord（含 ArrayBuffer/TypedArray 视图）
 * 与 CSS 风格对象（camelCase / kebab-case 键；数值枚举与字符串值均可）。空样式返回可见默认值。
 * @param {any} style
 * @returns {{ displayNone: boolean, visibilityHidden: boolean, pointerEventsNone: boolean, zIndex: number }}
 */
export function readStyleInfo(style) {
  if (!style || typeof style !== 'object') return EMPTY_STYLE_INFO;
  try {
    if (isStyleRecordLike(style)) return readRecordStyleInfo(style);
    return readObjectStyleInfo(style);
  } catch {
    return EMPTY_STYLE_INFO;
  }
}

/**
 * 默认样式源：优先节点 `styleRecord`（StyleRecord），其次行内 `style`（含 VStyleDeclaration）。
 * 文本节点无样式时返回 null，由命中测试回退到父元素样式（继承语义）。
 * @param {any} node
 */
export function defaultStyleOfNode(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.styleRecord !== undefined && node.styleRecord !== null) return node.styleRecord;
  if (node.style && typeof node.style === 'object') return node.style;
  return null;
}

/**
 * 向布局提供者（函数 / {getRect} / {query} / {getBoundingClientRect} 对象）查询节点原始矩形。
 * 异常与空结果一律返回 null。
 * @param {any} provider
 * @param {object} node
 */
export function queryLayoutProvider(provider, node) {
  if (!provider) return null;
  try {
    if (typeof provider === 'function') {
      const hit = provider(node);
      return hit && typeof hit === 'object' ? hit : null;
    }
    if (typeof provider === 'object') {
      const fn = typeof provider.getRect === 'function' ? provider.getRect
        : typeof provider.query === 'function' ? provider.query
          : typeof provider.getBoundingClientRect === 'function' ? provider.getBoundingClientRect
            : null;
      if (fn) {
        const hit = fn.call(provider, node);
        return hit && typeof hit === 'object' ? hit : null;
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * 默认布局读取：先节点自身的 `_layoutRect()`（保留 clipRect / w / h），其次 `getBoundingClientRect()`，
 * 最后回退到 `doc._layoutProvider`（函数或对象）。
 * @param {object} doc
 * @param {object} node
 */
export function defaultGetLayoutOf(doc, node) {
  if (!node || typeof node !== 'object') return null;
  if (typeof node._layoutRect === 'function') {
    try {
      const raw = node._layoutRect();
      if (raw && typeof raw === 'object') return raw;
    } catch { /* 布局提供者异常按无矩形处理 */ }
  }
  if (typeof node.getBoundingClientRect === 'function') {
    try {
      const raw = node.getBoundingClientRect();
      if (raw && typeof raw === 'object') return raw;
    } catch { /* 忽略 */ }
  }
  if (doc && doc._layoutProvider) return queryLayoutProvider(doc._layoutProvider, node);
  return null;
}

function isTextNode(node) {
  return !!node && typeof node === 'object' && node.nodeType === 3;
}

function isElementNode(node) {
  return !!node && typeof node === 'object' && node.nodeType === 1;
}

/**
 * 对虚拟文档执行命中测试。
 * @param {{
 *   doc: object,
 *   x: number,
 *   y: number,
 *   getLayoutOf?: (node: object) => any,
 *   styleOf?: (node: object) => any,
 * }} input
 * @returns {{ target: object, path: object[] }|null} `path` 为 `[documentElement..., target]` 元素链
 */
export function hitTestDocument(input) {
  if (!input || typeof input !== 'object') return null;
  const doc = input.doc || input.rootDocument || input.root || null;
  if (!doc || typeof doc !== 'object') return null;
  const x = input.x;
  const y = input.y;
  if (typeof x !== 'number' || !Number.isFinite(x)) return null;
  if (typeof y !== 'number' || !Number.isFinite(y)) return null;

  const layoutFn = typeof input.getLayoutOf === 'function'
    ? input.getLayoutOf
    : (node) => defaultGetLayoutOf(doc, node);
  const styleFn = typeof input.styleOf === 'function' ? input.styleOf : defaultStyleOfNode;

  function safeStyle(node) {
    try {
      return styleFn(node);
    } catch {
      return null;
    }
  }

  function safeBox(node) {
    let raw;
    try {
      raw = layoutFn(node);
    } catch {
      return null;
    }
    if (!raw || typeof raw !== 'object') return null;
    return normalizeLayoutBox(raw);
  }

  const state = { best: null };
  function consider(target, key, order) {
    if (!target || typeof target !== 'object') return;
    if (!state.best) {
      state.best = { target, key, order };
      return;
    }
    const cmp = compareStackKeys(key, state.best.key);
    if (cmp > 0 || (cmp === 0 && order > state.best.order)) {
      state.best = { target, key, order };
    }
  }

  const orderRef = { value: 0 };

  function visitChildren(node, ctx, inheritedClip) {
    const children = Array.isArray(node.childNodes) ? node.childNodes : [];
    for (let i = 0; i < children.length; i += 1) {
      visit(children[i], ctx, inheritedClip);
    }
  }

  function visit(node, ctx, inheritedClip) {
    if (!node || typeof node !== 'object') return;
    const nt = node.nodeType;
    if (nt === 9 || nt === 11) {
      visitChildren(node, ctx, inheritedClip);
      return;
    }
    if (nt === 8) return;
    if (isElementNode(node)) {
      const info = readStyleInfo(safeStyle(node));
      if (info.displayNone) return;
      orderRef.value += 1;
      const myOrder = orderRef.value;
      let key;
      let childBaseKey;
      if (info.zIndex !== 0) {
        const layer = info.zIndex < 0 ? 0 : 2;
        key = ctx.baseKey.concat([layer, info.zIndex, myOrder]);
        childBaseKey = key;
      } else {
        key = ctx.baseKey.concat([1, 0, myOrder]);
        childBaseKey = ctx.baseKey;
      }
      const box = safeBox(node);
      let clip = inheritedClip;
      if (box && box.clipRect) {
        clip = clip ? intersectRects(clip, box.clipRect) : box.clipRect;
        if (!clip || !rectContainsPoint(clip, x, y)) return;
      }
      if (box && !info.visibilityHidden && !info.pointerEventsNone && rectContainsPoint(box, x, y)) {
        consider(node, key, myOrder);
      }
      const childCtx = {
        baseKey: childBaseKey,
        parentKey: key,
        parentOrder: myOrder,
        info,
        parentElement: node,
      };
      visitChildren(node, childCtx, clip);
      return;
    }
    if (isTextNode(node)) {
      const ownStyle = safeStyle(node);
      const info = ownStyle ? readStyleInfo(ownStyle) : ctx.info;
      if (info.displayNone) return;
      const box = safeBox(node);
      if (!box) return;
      if (box.clipRect) {
        const clip = inheritedClip ? intersectRects(inheritedClip, box.clipRect) : box.clipRect;
        if (!clip || !rectContainsPoint(clip, x, y)) return;
      }
      if (!rectContainsPoint(box, x, y)) return;
      if (info.visibilityHidden || info.pointerEventsNone) return;
      if (ctx.info && ctx.info.pointerEventsNone) return;
      if (!ctx.parentElement) return;
      consider(ctx.parentElement, ctx.parentKey, ctx.parentOrder);
    }
  }

  const rootCtx = {
    baseKey: [],
    parentKey: [],
    parentOrder: 0,
    info: EMPTY_STYLE_INFO,
    parentElement: null,
  };
  if (isElementNode(doc)) {
    visit(doc, rootCtx, null);
  } else {
    const children = Array.isArray(doc.childNodes) && doc.childNodes.length
      ? doc.childNodes
      : (doc.documentElement ? [doc.documentElement] : []);
    for (let i = 0; i < children.length; i += 1) visit(children[i], rootCtx, null);
  }

  if (!state.best) return null;
  const target = state.best.target;
  const path = [];
  let cur = target;
  let guard = 0;
  while (cur && typeof cur === 'object' && cur.nodeType === 1 && guard < 100000) {
    path.push(cur);
    cur = cur.parentNode;
    guard += 1;
  }
  path.reverse();
  return { target, path };
}
