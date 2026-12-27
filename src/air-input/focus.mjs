/**
 * air-input 焦点工具：可聚焦/可激活元素判定与 Tab 顺序遍历（纯函数，不访问宿主全局能力）。
 *
 * 可聚焦模型（简化但确定）：
 * - 天然可聚焦：`button`、`select`、`textarea`、`summary`、非 hidden 的 `input`、
 *   带 `href` 的 `a`/`area`、`contenteditable`（非 `false`）；
 * - `tabindex` 属性为合法整数时：>= 0 可聚焦并进入 Tab 顺序，< 0（如 -1）可编程聚焦但不进入 Tab 顺序；
 * - `disabled` 属性 / `disabled === true` / `hidden` 属性 / 调用方注入的样式隐藏回调命中时不可聚焦；
 * - `inert` 属性（含祖先 `inert`）使子树不可聚焦、不可 Tab（HTML inert 语义）；`disabled`
 *   `fieldset` 的后代表单控件同样不可聚焦，第一条 `legend` 元素子树的控件除外（规范例外）；
 *   例外判定统一为「该控件位于被禁用的那条 `fieldset` 本身的第一条 `legend` 子元素子树内」，
 *   内层无禁用 `fieldset` 不影响外层例外，外层 `legend` 亦不为内层遮蔽（嵌套场景两路径一致）；
 * - 同组 radio 的 Tab 顺序只保留 Tab 停靠点：已 `checked` 的成员优先，否则最终 Tab 顺序中
 *   首个成员（含正值段与零值段统一决胜）；正值 `tabindex` 只决定该唯一停靠点的先后，
 *   不为同组多出停靠点（规范 radio-group 语义）。
 *
 * Tab 顺序：正值 `tabindex` 升序优先，其后默认（天然 0 或 `tabindex="0"`）按 DOM 前序；负值不参与。
 * 当前焦点为 `tabindex="-1"` 等列表外可聚焦元素时，按 DOM 序（含正值段位置）推出相邻停靠点。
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

function isInertElement(el) {
  if (!el || typeof el !== 'object') return false;
  if (el.inert === true) return true;
  return readAttr(el, 'inert') !== null;
}

function isInsideInert(el) {
  let cur = el;
  let guard = 0;
  while (cur && typeof cur === 'object' && cur.nodeType === 1 && guard < 100000) {
    if (isInertElement(cur)) return true;
    cur = cur.parentNode;
    guard += 1;
  }
  return false;
}

function firstLegendChildOf(fieldset) {
  if (!fieldset || !Array.isArray(fieldset.childNodes)) return null;
  for (let i = 0; i < fieldset.childNodes.length; i += 1) {
    const kid = fieldset.childNodes[i];
    if (kid && kid.nodeType === 1 && tagNameOf(kid) === 'LEGEND') return kid;
  }
  return null;
}

// 例外判定（规范）：控件是否位于 `fieldset` 本身第一条 legend 子元素子树内。
function isInsideFieldsetFirstLegend(el, fieldset) {
  const legend = firstLegendChildOf(fieldset);
  if (!legend || !el || typeof el !== 'object') return false;
  let node = el;
  let guard = 0;
  while (node && guard < 100000) {
    if (node === legend) return true;
    if (node === fieldset || node.nodeType === 9) return false;
    node = node.parentNode;
    guard += 1;
  }
  return false;
}

// 共享判定：元素是否被任一 disabled fieldset 阻断（第一条 legend 子树例外，逐条 fieldset 独立评估）。
function isDisabledFieldsetDescendant(el) {
  let cur = el && typeof el === 'object' ? el.parentNode : null;
  let guard = 0;
  while (cur && typeof cur === 'object' && cur.nodeType === 1 && guard < 100000) {
    if (tagNameOf(cur) === 'FIELDSET' && isDisabledElement(cur) && !isInsideFieldsetFirstLegend(el, cur)) {
      return true;
    }
    cur = cur.parentNode;
    guard += 1;
  }
  return false;
}

function isFormControlTag(el) {
  const tag = tagNameOf(el);
  return tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA';
}

function inputTypeOf(el) {
  if (tagNameOf(el) !== 'INPUT') return null;
  return String(readAttr(el, 'type') || el.type || 'text').trim().toLowerCase();
}

function radioGroupName(el) {
  if (inputTypeOf(el) !== 'radio') return null;
  const name = readAttr(el, 'name');
  return name === null || name === '' ? null : name;
}

function isRadioChecked(el) {
  if (el.checked === true) return true;
  return readAttr(el, 'checked') !== null;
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
  if (isInsideInert(el)) return false;
  if (isFormControlTag(el) && isDisabledFieldsetDescendant(el)) return false;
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
  if (isInsideInert(el)) return false;
  if (isFormControlTag(el) && isDisabledFieldsetDescendant(el)) return false;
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
  // 规范 radio-group：同组只留单个 Tab 停靠点（checked 优先，其次最终顺序中的首个成员）。
  // 仅在顺序构建阶段过滤；isFocusableElement 仍认组内每个成员可编程聚焦。
  const radioEntries = [];

  // 与 buildDomIndex 同口径：每个元素节点恰递增一次。inert/hidden/display:none 子树
  // 只跳过候选资格，其元素计数不跳过，保证与 nextTabTarget 的邻居比较一致。
  function visit(node, inInert, fieldsetDisabled) {
    if (!node || typeof node !== 'object') return;
    const nt = node.nodeType;
    if (nt === 9 || nt === 11) {
      const kids = Array.isArray(node.childNodes) ? node.childNodes : [];
      for (let i = 0; i < kids.length; i += 1) visit(kids[i], inInert, fieldsetDisabled);
      return;
    }
    if (nt !== 1) return;
    const myDomIndex = domIndex;
    domIndex += 1;
    // hidden 属性 / isHidden(display:none)：整棵子树无候选资格（与 isFocusableElement 的
    // 节点级 hidden 判定的区别只在子树层面，规范下后代亦不可达）；仍逐个计数后代，
    // 使 domIndex 与 buildDomIndex 对齐。
    const skipSubtree = readAttr(node, 'hidden') !== null || (isHidden ? (() => {
      try {
        return !!isHidden(node);
      } catch {
        return false;
      }
    })() : false);
    if (skipSubtree) {
      const skippedKids = Array.isArray(node.childNodes) ? node.childNodes : [];
      for (let i = 0; i < skippedKids.length; i += 1) visit(skippedKids[i], true, fieldsetDisabled);
      return;
    }
    const nodeInert = inInert || isInertElement(node);
    if (nodeInert) {
      const inertKids = Array.isArray(node.childNodes) ? node.childNodes : [];
      for (let i = 0; i < inertKids.length; i += 1) visit(inertKids[i], true, fieldsetDisabled);
      return;
    }
    let excluded = false;
    if (isExcluded) {
      try {
        excluded = !!isExcluded(node);
      } catch {
        excluded = false;
      }
    }
    const tag = tagNameOf(node);
    const nodeFieldsetDisabled = fieldsetDisabled
      || (tag === 'FIELDSET' && isDisabledElement(node));

    if (!excluded && !isDisabledElement(node)) {
      const disabledByFieldset = nodeFieldsetDisabled && isFormControlTag(node)
        && isDisabledFieldsetDescendant(node);
      if (!disabledByFieldset) {
        const attr = tabIndexAttribute(node);
        const natural = isNaturallyFocusable(node);
        if (attr !== null || natural) {
          const order = attr !== null ? attr : 0;
          if (order > 0) {
            positives.push({ node, order, domIndex: myDomIndex });
          } else if (order === 0) {
            zeros.push({ node, order, domIndex: myDomIndex });
          }
        }
      }
    }
    const kids = Array.isArray(node.childNodes) ? node.childNodes : [];
    for (let i = 0; i < kids.length; i += 1) visit(kids[i], nodeInert, nodeFieldsetDisabled);
  }

  visit(root, false, false);
  positives.sort((a, b) => (a.order - b.order) || (a.domIndex - b.domIndex));
  zeros.sort((a, b) => a.domIndex - b.domIndex);
  // 同组停靠点选择：正值段与零值段合并为最终顺序后，首个 checked 成员胜出，否则首个成员。
  // 正值 tabindex 只决定该唯一停靠点的位置，不为同组多出停靠点。
  for (let i = 0; i < positives.length; i += 1) {
    const entry = positives[i];
    const group = radioGroupName(entry.node);
    if (group !== null) radioEntries.push({ group, entry });
  }
  for (let i = 0; i < zeros.length; i += 1) {
    const entry = zeros[i];
    const group = radioGroupName(entry.node);
    if (group !== null) radioEntries.push({ group, entry });
  }
  const radioStopByGroup = new Map();
  for (const { group, entry } of radioEntries) {
    const current = radioStopByGroup.get(group);
    if (!current) {
      radioStopByGroup.set(group, entry);
    } else if (isRadioChecked(entry.node) && !isRadioChecked(current.node)) {
      radioStopByGroup.set(group, entry);
    }
  }
  const radioStops = new Set(radioStopByGroup.values());
  const out = [];
  for (let i = 0; i < positives.length; i += 1) {
    const entry = positives[i];
    if (radioGroupName(entry.node) !== null && !radioStops.has(entry)) continue;
    out.push(entry.node);
  }
  for (let i = 0; i < zeros.length; i += 1) {
    const entry = zeros[i];
    if (radioGroupName(entry.node) !== null && !radioStops.has(entry)) continue;
    out.push(entry.node);
  }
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
  if (idx < 0) {
    // 列表外可聚焦元素（如 tabindex="-1" 程序化焦点）：按 DOM 序推出有序相邻项，
    // 而非回绕到首/末。正值段整体排在零位段之前：正值 current 的后继是同值之后/
    // 更高正值项、再无则首个零位项；零位 current 的后继是 DOM 次邻居零位项
    // （不存在则回绕首项），前趋是 DOM 前邻居零位项（不存在则末正值项）。
    // 非元素/脱离文档的 current 仍按旧口径取首/末。
    if (current && typeof current === 'object' && current.nodeType === 1) {
      const attr = tabIndexAttribute(current);
      const currentOrder = attr !== null ? attr : (isNaturallyFocusable(current) ? 0 : -1);
      if (currentOrder !== -1 || isFocusableElement(current, options)) {
        const domIndexMap = buildDomIndex(root);
        const currentDomIndex = domIndexMap.get(current);
        if (currentDomIndex !== undefined) {
          const annotated = list.map((n) => {
            const a = tabIndexAttribute(n);
            return { n, o: a !== null ? a : 0, di: domIndexMap.get(n) };
          });
          if (currentOrder > 0) {
            if (dir > 0) {
              const after = annotated.filter((e) => e.o > currentOrder || (e.o === currentOrder && e.di > currentDomIndex));
              if (after.length) {
                after.sort((x, y) => (x.o - y.o) || (x.di - y.di));
                return after[0].n;
              }
              const zeros = annotated.filter((e) => e.o === 0).sort((x, y) => x.di - y.di);
              return zeros.length ? zeros[0].n : list[0];
            }
            const beforePositives = annotated
              .filter((e) => e.o > 0 && (e.o < currentOrder || (e.o === currentOrder && e.di < currentDomIndex)))
              .sort((x, y) => (x.o - y.o) || (x.di - y.di));
            if (beforePositives.length) return beforePositives[beforePositives.length - 1].n;
            // 零位段排在正值段之后，正值段首项的前趋即末项。
            return list[list.length - 1];
          }
          const zeros = annotated.filter((e) => e.o === 0).sort((x, y) => x.di - y.di);
          if (dir > 0) {
            const nxt = zeros.find((e) => e.di > currentDomIndex);
            return nxt ? nxt.n : list[0];
          }
          const beforeZeros = zeros.filter((e) => e.di < currentDomIndex);
          if (beforeZeros.length) return beforeZeros[beforeZeros.length - 1].n;
          const positives = annotated.filter((e) => e.o > 0).sort((x, y) => (x.o - y.o) || (x.di - y.di));
          return positives.length ? positives[positives.length - 1].n : list[list.length - 1];
        }
      }
    }
    return dir < 0 ? list[list.length - 1] : list[0];
  }
  const nextIdx = ((idx + dir) % list.length + list.length) % list.length;
  return list[nextIdx];
}

function buildDomIndex(root) {
  const map = new Map();
  let counter = 0;
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    const nt = node.nodeType;
    if (nt === 9 || nt === 11) {
      const kids = Array.isArray(node.childNodes) ? node.childNodes : [];
      for (let i = 0; i < kids.length; i += 1) walk(kids[i]);
      return;
    }
    if (nt !== 1) return;
    map.set(node, counter);
    counter += 1;
    const kids = Array.isArray(node.childNodes) ? node.childNodes : [];
    for (let i = 0; i < kids.length; i += 1) walk(kids[i]);
  }
  walk(root);
  return map;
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
