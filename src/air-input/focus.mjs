/**
 * air-input 焦点工具：可聚焦/可激活元素判定与 Tab 顺序遍历（纯函数，不访问宿主全局能力）。
 *
 * 可聚焦模型（简化但确定）：
 * - 天然可聚焦：`button`、`select`、`textarea`、`summary`、非 hidden 的 `input`、
 *   带 `href` 的 `a`/`area`、`contenteditable`（非 `false`）；
 * - `tabindex` 属性为合法整数时：>= 0 可聚焦并进入 Tab 顺序，< 0（如 -1）可编程聚焦但不进入 Tab 顺序；
 * - `disabled` 属性 / `disabled === true` / `hidden` 属性 / 调用方注入的样式隐藏回调命中时不可聚焦。
 *
 * Tab 顺序：正值 `tabindex` 升序优先，其后默认（天然 0 或 `tabindex="0"`）按 DOM 前序；负值不参与。
 */

const FOCUSABLE_TAGS = new Set(['BUTTON', 'SELECT', 'TEXTAREA', 'SUMMARY']);
const ACTIVATABLE_INPUT_TYPES = new Set(['button', 'submit', 'reset', 'image']);

function tagNameOf(el) {
  const raw = el && (el.tagName || el.nodeName) ? String(el.tagName || el.nodeName) : '';
  return raw.toUpperCase();
}

function readAttr(el, name) {
  if (!el || typeof el.getAttribute !== 'function') return null;
  try {
    const value = el.getAttribute(name);
    return value === undefined || value === null ? null : String(value);
  } catch {
    return null;
  }
}

function isDisabledElement(el) {
  if (!el || typeof el !== 'object') return false;
  if (el.disabled === true) return true;
  return readAttr(el, 'disabled') !== null;
}

/**
 * 读取 `tabindex` 属性的整数解析值；缺失或非整数返回 null。
 * @param {object} el
 * @returns {number|null}
 */
export function tabIndexAttribute(el) {
  if (!el || typeof el !== 'object' || el.nodeType !== 1) return null;
  const raw = readAttr(el, 'tabindex');
  if (raw === null) return null;
  const text = raw.trim();
  if (!/^[+-]?\d+$/.test(text)) return null;
  const n = Number.parseInt(text, 10);
  return Number.isFinite(n) ? n : null;
}

/**
 * 元素是否天然可聚焦（不考虑 disabled/hidden/tabindex/样式）。
 * @param {object} el
 * @returns {boolean}
 */
export function isNaturallyFocusable(el) {
  if (!el || typeof el !== 'object' || el.nodeType !== 1) return false;
  const tag = tagNameOf(el);
  if (FOCUSABLE_TAGS.has(tag)) return true;
  if (tag === 'INPUT') {
    const type = String(readAttr(el, 'type') || el.type || 'text').trim().toLowerCase();
    return type !== 'hidden';
  }
  if (tag === 'A' || tag === 'AREA') return readAttr(el, 'href') !== null;
  const editable = readAttr(el, 'contenteditable');
  if (editable !== null && editable.trim().toLowerCase() !== 'false') return true;
  return el.isContentEditable === true;
}

/**
 * 计算元素 tabIndex：属性优先，否则天然可聚焦为 0，其余 -1。
 * @param {object} el
 * @returns {number}
 */
export function tabIndexOf(el) {
  const attr = tabIndexAttribute(el);
  if (attr !== null) return attr;
  return isNaturallyFocusable(el) ? 0 : -1;
}

/**
 * 元素当前是否可聚焦（供指针聚焦、Enter/Space 激活、键盘目标判定复用）。
 * @param {object} el
 * @param {{ isExcluded?: (node: object) => boolean }} [options] `isExcluded` 注入样式层排除（display:none / visibility:hidden）
 * @returns {boolean}
 */
export function isFocusableElement(el, options = {}) {
  if (!el || typeof el !== 'object' || el.nodeType !== 1) return false;
  if (isDisabledElement(el)) return false;
  if (readAttr(el, 'hidden') !== null) return false;
  if (typeof options.isExcluded === 'function') {
    let excluded = false;
    try {
      excluded = !!options.isExcluded(el);
    } catch {
      excluded = false;
    }
    if (excluded) return false;
  }
  if (tabIndexAttribute(el) !== null) return true;
  return isNaturallyFocusable(el);
}

/**
 * 元素是否可被 Enter/Space 键盘激活（聚焦时合成 click）。
 * @param {object} el
 * @returns {boolean}
 */
export function isActivatableElement(el) {
  if (!el || typeof el !== 'object' || el.nodeType !== 1) return false;
  if (isDisabledElement(el)) return false;
  if (readAttr(el, 'hidden') !== null) return false;
  const tag = tagNameOf(el);
  if (tag === 'BUTTON' || tag === 'SUMMARY') return true;
  if (tag === 'INPUT') {
    const type = String(readAttr(el, 'type') || el.type || 'text').trim().toLowerCase();
    return ACTIVATABLE_INPUT_TYPES.has(type);
  }
  if (tag === 'A' || tag === 'AREA') return readAttr(el, 'href') !== null;
  const role = readAttr(el, 'role');
  return role !== null && role.trim().toLowerCase() === 'button';
}

/**
 * 按 Tab 顺序收集可聚焦元素（正值 tabindex 升序在前，其余按 DOM 前序）。
 * - `options.isHidden(node)` 返回 true 时跳过该节点与整棵子树（样式 display:none / 隐藏修剪）；
 * - `options.isExcluded(node)` 返回 true 时只跳过该节点本身、仍继续遍历其后代（如 visibility:hidden
 *   允许子节点用 visibility:visible 重新可见）。
 * @param {object} root
 * @param {{ isHidden?: (node: object) => boolean, isExcluded?: (node: object) => boolean }} [options]
 * @returns {object[]}
 */
export function collectTabOrder(root, options = {}) {
  const positives = [];
  const zeros = [];
  const isHidden = typeof options.isHidden === 'function' ? options.isHidden : null;
  const isExcluded = typeof options.isExcluded === 'function' ? options.isExcluded : null;
  let domIndex = 0;

  function visit(node) {
    if (!node || typeof node !== 'object') return;
    const nt = node.nodeType;
    if (nt === 9 || nt === 11) {
      const kids = Array.isArray(node.childNodes) ? node.childNodes : [];
      for (let i = 0; i < kids.length; i += 1) visit(kids[i]);
      return;
    }
    if (nt !== 1) return;
    if (readAttr(node, 'hidden') !== null) return;
    if (isHidden) {
      let hidden = false;
      try {
        hidden = !!isHidden(node);
      } catch {
        hidden = false;
      }
      if (hidden) return;
    }
    let excluded = false;
    if (isExcluded) {
      try {
        excluded = !!isExcluded(node);
      } catch {
        excluded = false;
      }
    }
    if (!excluded && !isDisabledElement(node)) {
      const attr = tabIndexAttribute(node);
      const natural = isNaturallyFocusable(node);
      if (attr !== null || natural) {
        const order = attr !== null ? attr : 0;
        if (order > 0) positives.push({ node, order, domIndex });
        else if (order === 0) zeros.push({ node, order, domIndex });
      }
    }
    domIndex += 1;
    const kids = Array.isArray(node.childNodes) ? node.childNodes : [];
    for (let i = 0; i < kids.length; i += 1) visit(kids[i]);
  }

  visit(root);
  positives.sort((a, b) => (a.order - b.order) || (a.domIndex - b.domIndex));
  zeros.sort((a, b) => a.domIndex - b.domIndex);
  const out = [];
  for (let i = 0; i < positives.length; i += 1) out.push(positives[i].node);
  for (let i = 0; i < zeros.length; i += 1) out.push(zeros[i].node);
  return out;
}

/**
 * 求下一次 Tab 聚焦目标（首尾循环）；没有可聚焦元素返回 null。
 * 当前焦点不在列表内时：正向取首个，反向取末个。
 * @param {object} doc
 * @param {object|null} current
 * @param {number} direction 正数向前，负数向后
 * @param {{ isHidden?: (node: object) => boolean, isExcluded?: (node: object) => boolean }} [options]
 * @returns {object|null}
 */
export function nextTabTarget(doc, current, direction, options = {}) {
  if (!doc || typeof doc !== 'object') return null;
  const root = doc.documentElement || doc;
  const list = collectTabOrder(root, options);
  if (!list.length) return null;
  const dir = direction < 0 ? -1 : 1;
  const idx = list.indexOf(current);
  if (idx < 0) return dir < 0 ? list[list.length - 1] : list[0];
  const nextIdx = ((idx + dir) % list.length + list.length) % list.length;
  return list[nextIdx];
}

/**
 * 从起始节点沿 parentNode 上溯，返回最近的可聚焦元素（含自身）；无则 null。
 * @param {object|null} start
 * @param {{ isExcluded?: (node: object) => boolean }} [options]
 * @returns {object|null}
 */
export function nearestFocusable(start, options = {}) {
  let cur = start;
  let guard = 0;
  while (cur && typeof cur === 'object' && cur.nodeType !== 9 && guard < 100000) {
    if (cur.nodeType === 1 && isFocusableElement(cur, options)) return cur;
    cur = cur.parentNode;
    guard += 1;
  }
  return null;
}
