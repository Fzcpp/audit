/**
 * air-input 焦点工具：可聚焦/可激活元素判定与 Tab 顺序遍历（纯函数，不访问宿主全局能力）。
 *
 * 可聚焦模型（简化但确定）：
 * - 天然可聚焦：`button`、`select`、`textarea`、`summary`、非 hidden 的 `input`、
 *   带 `href` 的 `a`/`area`、`contenteditable`（非 `false`）；
 * - `tabindex` 属性为合法整数时：>= 0 可聚焦并进入 Tab 顺序，< 0（如 -1）可编程聚焦但不进入 Tab 顺序；
 * - `disabled` 属性 / `disabled === true` / `hidden` 属性（含祖先 `hidden`，与 Tab 收集的
 *   整棵子树剪枝一致）/ 调用方注入的样式隐藏回调命中时不可聚焦；
 * - `inert` 属性（含祖先 `inert`）使子树不可聚焦、不可 Tab（HTML inert 语义）；`disabled`
 *   `fieldset` 的后代表单控件同样不可聚焦，第一条 `legend` 元素子树的控件除外（规范例外）；
 *   例外判定统一为「该控件位于被禁用的那条 `fieldset` 本身的第一条 `legend` 子元素子树内」，
 *   内层无禁用 `fieldset` 不影响外层例外，外层 `legend` 亦不为内层遮蔽（嵌套场景两路径一致）；
 * - 同组 radio 的 Tab 顺序只保留 Tab 停靠点：已 `checked` 的成员优先，否则最终 Tab 顺序中
 *   首个成员（含正值段与零值段统一决胜）；正值 `tabindex` 只决定该唯一停靠点的先后，
 *   不为同组多出停靠点（规范 radio-group 语义）。组边界为（表单所有者, name）：同名 radio
 *   跨表单（祖先 `form` 或 `form=` 属性所有者不同）各自成组，无所有者者按文档级单组（M662）；
 * - `input[type=hidden]` 永不可聚焦（即使带 `tabindex`，其 `tabIndexOf` 恒 -1）；
 * - `disabled` 仅对可禁用（disableable）元素生效（button/input/select/textarea/
 *   optgroup/option/fieldset，与 air-vnode 选择器的 DISABLEABLE_TAGS 同口径）：非表单元素
 *   （如 `div[disabled][tabindex="0"]`）的 disabled 属性无语义，仍可聚焦（M662）；
 * - `details` 内的 `summary` 仅第一个可聚焦（其余 summary 子元素按规范不可聚焦，
 *   与 details 是否 open 无关）；非 details 子元素的孤立 summary 保持可聚焦（向后兼容）（M662）；
 * - `input[type=checkbox]`、`input[type=radio]` 可被 Enter/Space 激活（M671；浏览器原生行为），
 *   `isActivatableElement` 覆盖 button/submit/reset/image/checkbox/radio；
 * - radio 的 `form=` 属性按字面值精确匹配 `<form>` 的 id（不 trim）：非空 `form=` 无匹配时
 *   form owner 为 null（不回退祖先 `<form>`，对齐 HTML reset-the-form-owner 规范，M671）；
 *   `collectTabOrder` 内 `form=` 映射表每次调用最多构建一次（O(N) 线性，防 N 个 radio 各全树扫一遍）；
 * - `collectRadioGroupMembers(el)` 返回同组 radio 的 DOM 前序成员（`name` 缺失/空串仅返回 `[el]`）；
 *   `isLabelableElement(el)` 判定 label 可关联元素（button/input 非 hidden/meter/output/progress/select/textarea）；
 *   `isDisabledForInteraction(el)` 判定是否因自身 disabled、inert 或 disabled fieldset（非首 legend 内）被禁交互。
 *
 * Tab 顺序：正值 `tabindex` 升序优先，其后默认（天然 0 或 `tabindex="0"`）按 DOM 前序；负值不参与。
 * 当前焦点为 `tabindex="-1"` 等列表外可聚焦元素时，按 DOM 序（含正值段位置）推出相邻停靠点。
 *
 * 焦点转移事件序列（M977，纯函数层原语，与 bridge.mjs `focusElement` /
 * `blurActiveElement` 同口径）：
 * - `focusSequenceEvents(prev, next)` 返回有序描述符列表：A→B 时依次为
 *   `blur`（A，bubbles:false，relatedTarget:B）→ `focusout`（A，bubbles:true，relatedTarget:B）→
 *   `focus`（B，bubbles:false，relatedTarget:A）→ `focusin`（B，bubbles:true，relatedTarget:A）；
 *   初始聚焦（prev 为 null/body）只有 focus/focusin 对且 relatedTarget 为 null；
 *   失焦（next 为 null）只有 blur/focusout 对且 relatedTarget 为 null；prev 与 next 相同为空列表。
 * - `moveFocus(doc, next)` 按描述符派发并维护 `doc.activeElement`：blur/focusout 派发期间
 *   activeElement 为 body（无 body 时 documentElement），focus/focusin 派发期间为目标元素；
 *   目标已是当前焦点时无事件并返回 false（幂等）；目标不可聚焦或未接入文档时无事件、
 *   activeElement 不变、返回 false；next 为 null 时仅失焦当前元素。全程不抛错：宿主
 *   activeElement getter/setter、dispatchEvent 或判定过程的异常被收敛，后续步骤照常。
 * - 监听器异常按宿主分发器约定不穿透：air-vnode 事件系统把异常路由到
 *   `doc._eventErrorHandler` / 模块级处理器并继续其余监听器；`moveFocus` 自身对
 *   dispatchEvent 抛错同样收敛（与 bridge 的 dispatchEventSafe 一致），保证序列完整。
 * - 本层只负责事件与 activeElement；`:focus` 等伪类对账（_pseudo）仍在调用方
 *   （bridge 的焦点通道 / vnode 节点 focus()），本助手不写伪类。
 * - `focusElementProgrammatic(doc, el, options)`（M1052 程序化聚焦原语）：与节点
 *   `el.focus(options)` 的规范口径对齐——`options` 为可选 FocusOptions 对象，
 *   `undefined`/`null`/非对象安全（不抛 TypeError，未知键忽略）；不可聚焦
 *   （disabled/hidden/display:none 经 `isExcluded` 命中、未接入文档）时不改变
 *   `activeElement`、不派发事件并返回 false；`tabindex<0` 元素可编程聚焦；
 *   `options.preventScroll === true` 时不做 scroll-into-view（且不调用元素
 *   `scrollIntoView`，本层不擅自滚动），否则委托 `moveFocus` 后对文档内元素
 *   调用其 `scrollIntoView`（宿主实现，抛错收敛）。返回是否真正切焦。
 * - `blurActiveProgrammatic(doc)`（M1052）：把当前焦点元素失焦回
 *   body/documentElement（与 `moveFocus(doc, null)` 同口径，含 blur/focusout
 *   顺序）；焦点已在哨兵上时返回 false 不派发。
 */

import { VEvent } from '../air-vnode/events.mjs';

const FOCUSABLE_TAGS = new Set(['BUTTON', 'SELECT', 'TEXTAREA', 'SUMMARY']);
const ACTIVATABLE_INPUT_TYPES = new Set(['button', 'submit', 'reset', 'image', 'checkbox', 'radio']);

function tagNameOf(el) {
  const raw = el && (el.tagName || el.nodeName) ? String(el.tagName || el.nodeName) : '';
  return raw.toUpperCase();
}

// M56 round2: focus predicates recomputed tagNameOf (String+toUpperCase)
// 2-4x per element. The *WithTag helpers below take the caller's
// already-computed tag (tagNameOf(el)) so each element pays it once;
// values are identical by construction.

// 祖先链单次上溯的共享判定：合并 isInsideInert / isInsideHidden /
// isDisabledFieldsetDescendant 三次独立 parentNode 遍历为一次。
// 每项的短路语义与原三次遍历一致（任一命中即对应谓词为真）；
// disabled-fieldset 例外仍逐条 fieldset 独立评估（isInsideFieldsetFirstLegend）。
// inertelf/hiddenelf 仅在需要对应判定时读取（跳过原先无谓的 getAttribute）。
function ancestorBarFlags(el, needInert, needHidden, needFieldset) {
  let inert = false;
  let hidden = false;
  let fieldsetBlocked = false;
  let cur = el;
  let guard = 0;
  while (cur && typeof cur === 'object' && cur.nodeType === 1 && guard < 100000) {
    if (!inert && needInert && isInertElement(cur)) inert = true;
    if (!hidden && needHidden && readAttr(cur, 'hidden') !== null) hidden = true;
    if (needFieldset && cur !== el && !fieldsetBlocked) {
      const curTag = tagNameOf(cur);
      if (curTag === 'FIELDSET' && isDisabledElementWithTag(cur, curTag)
        && !isInsideFieldsetFirstLegend(el, cur)) {
        fieldsetBlocked = true;
      }
    }
    if ((!needInert || inert) && (!needHidden || hidden) && (!needFieldset || fieldsetBlocked)) break;
    cur = cur.parentNode;
    guard += 1;
  }
  return { inert, hidden, fieldsetBlocked };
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

// 可禁用（disableable）元素标签集，与 air-vnode query.mjs 的 DISABLEABLE_TAGS 同口径：
// disabled 只对这些元素有语义；其余元素（如 div）携带 disabled 属性不阻断聚焦（M662）。
const DISABLEABLE_TAGS = new Set(['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'OPTGROUP', 'OPTION', 'FIELDSET']);

function isDisableableElement(el) {
  return DISABLEABLE_TAGS.has(tagNameOf(el));
}

function isDisabledElement(el) {
  if (!el || typeof el !== 'object') return false;
  if (!isDisableableElement(el)) return false;
  if (el.disabled === true) return true;
  return readAttr(el, 'disabled') !== null;
}

// M56 round2: isDisabledElement with the caller's known tag — the tag
// (and its toUpperCase) is computed once per element instead of once per
// predicate. `knownTag` must be tagNameOf(el); DISABLEABLE_TAGS membership
// is the only tag-dependent step, identical to isDisabledElement.
function isDisabledElementWithTag(el, knownTag) {
  if (!el || typeof el !== 'object') return false;
  if (!DISABLEABLE_TAGS.has(knownTag)) return false;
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

// 祖先（含自身）hidden 属性：与 collectTabOrder 的子树剪枝一致，使节点级谓词
// 与 Tab 收集口径统一（M662）。沿 parentNode 上溯，有界防环。
function isInsideHidden(el) {
  let cur = el;
  let guard = 0;
  while (cur && typeof cur === 'object' && cur.nodeType === 1 && guard < 100000) {
    if (readAttr(cur, 'hidden') !== null) return true;
    cur = cur.parentNode;
    guard += 1;
  }
  return false;
}

// details 的第一个元素子 summary（规范：details 内仅首个 summary 可交互/聚焦）。
// M722 导出供 bridge 的 summary 激活行为（仅首个 summary 切换 open）同口径复用。
export function firstSummaryChildOf(parent) {
  if (!parent || !Array.isArray(parent.childNodes)) return null;
  for (let i = 0; i < parent.childNodes.length; i += 1) {
    const kid = parent.childNodes[i];
    if (kid && kid.nodeType === 1 && tagNameOf(kid) === 'SUMMARY') return kid;
  }
  return null;
}

// summary 可聚焦性：非 details 父元素的孤立 summary 保持可聚焦（向后兼容，M662）；
// details 直接子元素中仅第一个 summary 可聚焦，其余不可（open 与否无关）。
function isFocusableSummaryWithTag(el, knownTag) {
  if (knownTag !== 'SUMMARY') return true;
  const parent = el.parentNode;
  if (!parent || typeof parent !== 'object' || parent.nodeType !== 1) return true;
  if (tagNameOf(parent) !== 'DETAILS') return true;
  return firstSummaryChildOf(parent) === el;
}

function isFocusableSummary(el) {
  return isFocusableSummaryWithTag(el, tagNameOf(el));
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
// M56 round2: the tag is read once per ancestor into a local (it was
// recomputed inside both the FIELDSET test and isDisabledElement).
function isDisabledFieldsetDescendant(el) {
  let cur = el && typeof el === 'object' ? el.parentNode : null;
  let guard = 0;
  while (cur && typeof cur === 'object' && cur.nodeType === 1 && guard < 100000) {
    const curTag = tagNameOf(cur);
    if (curTag === 'FIELDSET' && isDisabledElementWithTag(cur, curTag) && !isInsideFieldsetFirstLegend(el, cur)) {
      return true;
    }
    cur = cur.parentNode;
    guard += 1;
  }
  return false;
}

// M56 round2: kept for the exported predicate surface (internal callers
// now pass their already-computed tag inline); semantics unchanged.
function isFormControlTag(el) {
  const tag = tagNameOf(el);
  return tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA';
}

function inputTypeWithTag(el, knownTag) {
  if (knownTag !== 'INPUT') return null;
  return String(readAttr(el, 'type') || el.type || 'text').trim().toLowerCase();
}

function inputTypeOf(el) {
  return inputTypeWithTag(el, tagNameOf(el));
}

function buildFormByIdIfNeeded(root, positives, zeros) {
  const hasFormAttr = (entry) => readAttr(entry.node, 'form') !== null && !entry.node.form;
  for (let i = 0; i < positives.length; i += 1) {
    if (inputTypeOf(positives[i].node) === 'radio' && hasFormAttr(positives[i])) return buildFormById(root);
  }
  for (let i = 0; i < zeros.length; i += 1) {
    if (inputTypeOf(zeros[i].node) === 'radio' && hasFormAttr(zeros[i])) return buildFormById(root);
  }
  return null;
}

function radioGroupName(el) {
  if (inputTypeOf(el) !== 'radio') return null;
  const name = readAttr(el, 'name');
  return name === null || name === '' ? null : name;
}

// radio 表单所有者（组边界，M662 初版，M671 对齐 HTML reset-the-form-owner）：
// ① 宿主节点自有 `form` 属性对象；② 存在 `form=` 内容属性（含空串）时按其字面值精确
// 匹配同树首个 id 相同的 `<form>`，无匹配则为无所有者（null，不回退祖先 form——规范
// source reset the form owner 步骤 3/4）；③ 无 `form` 属性时取最近祖先 `<form>`；④ null。
function radioFormOwner(el, formById, nearestAncestorForm) {
  if (!el || typeof el !== 'object') return null;
  let direct;
  try { direct = el.form; } catch { direct = undefined; }
  if (direct && typeof direct === 'object' && direct.nodeType === 1) return direct;
  const formId = readAttr(el, 'form');
  if (formId !== null) {
    if (formId === '') return null;
    if (formById) return formById.get(formId) || null;
    let root = el;
    let guard = 0;
    while (root && root.parentNode && guard < 100000) { root = root.parentNode; guard += 1; }
    return findFormById(root, formId);
  }
  if (nearestAncestorForm !== undefined) return nearestAncestorForm || null;
  let cur = el.parentNode;
  let guard = 0;
  while (cur && typeof cur === 'object' && cur.nodeType === 1 && guard < 100000) {
    if (tagNameOf(cur) === 'FORM') return cur;
    cur = cur.parentNode;
    guard += 1;
  }
  return null;
}

// 单次前序遍历构建 id -> 首个 <form> 映射（线性 O(N)，首个同名 id 生效与 HTML 树序一致）；
// 避免对每个带 `form=` 属性的 radio 重复全树扫描（M671：6000 个 radio 从 ~3.8s 降为线性）。
function buildFormById(root) {
  const map = new Map();
  if (!root || typeof root !== 'object') return map;
  const stack = [root];
  let guard = 0;
  while (stack.length && guard < 200000) {
    const node = stack.pop();
    guard += 1;
    if (!node || typeof node !== 'object') continue;
    if (node.nodeType === 1 && tagNameOf(node) === 'FORM') {
      const id = readAttr(node, 'id');
      if (id !== null && id !== '' && !map.has(id)) map.set(id, node);
    }
    const kids = Array.isArray(node.childNodes) ? node.childNodes : [];
    for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
  }
  return map;
}

function findFormById(root, id) {
  if (!root || typeof root !== 'object') return null;
  let found = null;
  const stack = [root];
  let guard = 0;
  while (stack.length && guard < 200000) {
    const node = stack.pop();
    guard += 1;
    if (!node || typeof node !== 'object') continue;
    if (node.nodeType === 1 && tagNameOf(node) === 'FORM' && readAttr(node, 'id') === id) {
      found = node;
      break;
    }
    const kids = Array.isArray(node.childNodes) ? node.childNodes : [];
    for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
  }
  return found;
}

// 组键（字符串）：表单所有者以 WeakMap 分配的递增 id 为键（同表单元素同组）、
// name 为次级键；无所有者时 owner id=0（文档级单组）。组内不要求 name 非空的条件
// 只在 name 非 null 时进入（name 缺失/空串不属于任何组——保持旧行为与规范一致）。
const radioOwnerIds = new WeakMap();
let radioOwnerSeq = 0;
function radioGroupKey(el, formById, nearestAncestorForm) {
  const name = radioGroupName(el);
  if (name === null) return null;
  const owner = radioFormOwner(el, formById, nearestAncestorForm);
  if (!owner) return `0|${name}`;
  let id = radioOwnerIds.get(owner);
  if (id === undefined) {
    radioOwnerSeq += 1;
    id = radioOwnerSeq;
    radioOwnerIds.set(owner, id);
  }
  return `${id}|${name}`;
}

/**
 * 收集与 `el` 同一 radio button group 的元素（同树、同 form owner、同名非空 `name`，DOM 前序）。
 * `name` 缺失/为空或非 radio 时：若 `el` 是 radio 返回 `[el]`（单元素组），否则返回 `[]`。
 * 一次 `buildFormById` + 单次前序遍历，per-node O(1)，不随组内成员数平方增长（M671）。
 * @param {object} el
 * @returns {object[]}
 */
export function collectRadioGroupMembers(el) {
  if (!el || typeof el !== 'object' || inputTypeOf(el) !== 'radio') return [];
  const name = radioGroupName(el);
  if (name === null) return [el];
  let root = el;
  let guard = 0;
  let cur = el.parentNode;
  let g2 = 0;
  while (cur && typeof cur === 'object' && cur.nodeType === 1 && g2 < 100000) {
    if (tagNameOf(cur) === 'FORM') break;
    cur = cur.parentNode;
    g2 += 1;
  }
  const nearestFormOfEl = cur && tagNameOf(cur) === 'FORM' ? cur : null;
  while (root && root.parentNode && guard < 100000) { root = root.parentNode; guard += 1; }
  const formById = buildFormById(root);
  const targetKey = radioGroupKey(el, formById, nearestFormOfEl);
  const out = [];
  let seen = 0;
  function walk(node, nearestForm) {
    if (!node || typeof node !== 'object' || seen >= 200000) return;
    let nextNearestForm = nearestForm;
    if (node.nodeType === 1) {
      seen += 1;
      if (tagNameOf(node) === 'FORM') nextNearestForm = node;
      if (node !== el && inputTypeOf(node) === 'radio' && radioGroupName(node) === name
        && radioGroupKey(node, formById, nextNearestForm) === targetKey) {
        out.push(node);
      }
    }
    const kids = Array.isArray(node.childNodes) ? node.childNodes : [];
    for (let i = 0; i < kids.length; i += 1) walk(kids[i], nextNearestForm);
  }
  out.push(el);
  walk(root, null);
  if (out.length <= 1) return out;
  // 保持 DOM 前序（el 若不在最前则重排一次：仅组内成员排序，长度 = 组大小）。
  out.sort((a, b) => (a === b ? 0 : compareDocumentOrder(a, b)));
  return out;
}

function compareDocumentOrder(a, b) {
  if (a === b) return 0;
  const chainA = [];
  const chainB = [];
  let cur = a;
  let guard = 0;
  while (cur && guard < 100000) { chainA.push(cur); cur = cur.parentNode; guard += 1; }
  cur = b;
  guard = 0;
  while (cur && guard < 100000) { chainB.push(cur); cur = cur.parentNode; guard += 1; }
  let i = chainA.length - 1;
  let j = chainB.length - 1;
  while (i >= 0 && j >= 0 && chainA[i] === chainB[j]) { i -= 1; j -= 1; }
  if (i < 0) return -1;
  if (j < 0) return 1;
  const parent = chainA[i + 1];
  const kids = Array.isArray(parent.childNodes) ? parent.childNodes : [];
  return kids.indexOf(chainA[i]) - kids.indexOf(chainB[j]);
}

/**
 * 元素是否可被 `<label>` 关联（HTML labelable elements）：button、非 hidden 的 input、
 * meter、output、progress、select、textarea（自定义表单元素不在简化模型内）。
 * @param {object} el
 * @returns {boolean}
 */
export function isLabelableElement(el) {
  if (!el || typeof el !== 'object' || el.nodeType !== 1) return false;
  const tag = tagNameOf(el);
  if (tag === 'INPUT') return inputTypeOf(el) !== 'hidden';
  return tag === 'BUTTON' || tag === 'METER' || tag === 'OUTPUT'
    || tag === 'PROGRESS' || tag === 'SELECT' || tag === 'TEXTAREA';
}

/**
 * 元素是否因 disabled（自身或 disabled fieldset 非首 legend 子树）或 inert 而不可被用户交互激活。
 * 与 `isFocusableElement` 的区别：不看 `tabindex`/`hidden`/`display:none`（label 激活视觉隐藏
 * 的 checkbox 在浏览器合法；`disabled`/`inert` 才阻断用户激活）。
 * @param {object} el
 * @returns {boolean}
 */
export function isDisabledForInteraction(el) {
  if (!el || typeof el !== 'object' || el.nodeType !== 1) return false;
  if (isDisabledElement(el)) return true;
  const flags = ancestorBarFlags(el, true, false, true);
  return flags.inert || flags.fieldsetBlocked;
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
  if (tag === 'SUMMARY') return isFocusableSummaryWithTag(el, tag);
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
 * `input[type=hidden]` 恒 -1（即使带 tabindex 属性，M662）；`details` 内
 * 第二个及之后的 `summary` 恒 -1（M662）。
 * @param {object} el
 * @returns {number}
 */
export function tabIndexOf(el) {
  const tag = tagNameOf(el);
  if (inputTypeWithTag(el, tag) === 'hidden') return -1;
  if (!isFocusableSummaryWithTag(el, tag)) return -1;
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
  const tag = tagNameOf(el);
  if (inputTypeWithTag(el, tag) === 'hidden') return false;
  if (isDisabledElementWithTag(el, tag)) return false;
  // inert/hidden/disabled-fieldset 三项祖先判定合并为一次上溯（语义与逐项短路一致）。
  const needFieldset = tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA';
  const flags = ancestorBarFlags(el, true, true, needFieldset);
  if (flags.inert) return false;
  if (needFieldset && flags.fieldsetBlocked) return false;
  if (flags.hidden) return false;
  if (!isFocusableSummaryWithTag(el, tag)) return false;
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
  const tag = tagNameOf(el);
  if (isDisabledElementWithTag(el, tag)) return false;
  const needFieldset = tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA';
  const flags = ancestorBarFlags(el, true, true, needFieldset);
  if (flags.inert) return false;
  if (needFieldset && flags.fieldsetBlocked) return false;
  if (flags.hidden) return false;
  if (!isFocusableSummaryWithTag(el, tag)) return false;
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

  // 与 buildDomIndex 同口径：每个元素节点恰递增一次。inert/hidden/display:none 子树
  // 只跳过候选资格，其元素计数不跳过，保证与 nextTabTarget 的邻居比较一致。
  function visit(node, inInert, fieldsetDisabled) {
    if (!node || typeof node !== 'object') return;
    const nt = node.nodeType;
    if (nt === 9 || nt === 11) {
      const kids = node.childNodes;
      if (Array.isArray(kids)) {
        for (let i = 0; i < kids.length; i += 1) visit(kids[i], inInert, fieldsetDisabled);
      }
      return;
    }
    if (nt !== 1) return;
    const myDomIndex = domIndex;
    domIndex += 1;
    // hidden 属性 / isHidden(display:none)：整棵子树无候选资格（与 isFocusableElement 的
    // 节点级 hidden 判定的区别只在子树层面，规范下后代亦不可达）；仍逐个计数后代，
    // 使 domIndex 与 buildDomIndex 对齐。
    let skipSubtree = readAttr(node, 'hidden') !== null;
    if (!skipSubtree && isHidden) {
      try {
        skipSubtree = !!isHidden(node);
      } catch {
        skipSubtree = false;
      }
    }
    if (skipSubtree) {
      const skippedKids = node.childNodes;
      if (Array.isArray(skippedKids)) {
        for (let i = 0; i < skippedKids.length; i += 1) visit(skippedKids[i], true, fieldsetDisabled);
      }
      return;
    }
    const nodeInert = inInert || isInertElement(node);
    if (nodeInert) {
      const inertKids = node.childNodes;
      if (Array.isArray(inertKids)) {
        for (let i = 0; i < inertKids.length; i += 1) visit(inertKids[i], true, fieldsetDisabled);
      }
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
    const nodeDisabled = isDisabledElementWithTag(node, tag);
    const nodeFieldsetDisabled = fieldsetDisabled
      || (tag === 'FIELDSET' && nodeDisabled);

    if (!excluded && !nodeDisabled) {
      const isFormControl = tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA';
      const disabledByFieldset = nodeFieldsetDisabled && isFormControl
        && isDisabledFieldsetDescendant(node);
      if (!disabledByFieldset) {
        const attr = tabIndexAttribute(node);
        // M56 round2: the input type was already resolved in the barred
        // check below for INPUT nodes; reuse it for the natural probe
        // instead of re-reading the `type` attribute.
        const nodeInputType = tag === 'INPUT' ? inputTypeWithTag(node, tag) : null;
        // type=hidden 恒不可聚焦（即使带 tabindex）；第二个+ summary 不可聚焦（M662）。
        const barred = nodeInputType === 'hidden' || !isFocusableSummaryWithTag(node, tag);
        if (!barred) {
          // 天然可聚焦判定只在无 tabindex 时需要（多数候选走此路，省一次判定）；
          // 标签分支与 isNaturallyFocusable 同口径，含 summary/link/contenteditable。
          let natural = false;
          if (attr === null) {
            if (tag === 'SUMMARY') natural = isFocusableSummaryWithTag(node, tag);
            else if (FOCUSABLE_TAGS.has(tag)) natural = true;
            else if (tag === 'INPUT') natural = nodeInputType !== 'hidden';
            else if (tag === 'A' || tag === 'AREA') natural = readAttr(node, 'href') !== null;
            else {
              const editable = readAttr(node, 'contenteditable');
              natural = (editable !== null && editable.trim().toLowerCase() !== 'false')
                || node.isContentEditable === true;
            }
          }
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
    }
    const kids = node.childNodes;
    if (Array.isArray(kids)) {
      for (let i = 0; i < kids.length; i += 1) visit(kids[i], nodeInert, nodeFieldsetDisabled);
    }
  }

  visit(root, false, false);
  if (positives.length > 1) positives.sort((a, b) => (a.order - b.order) || (a.domIndex - b.domIndex));
  // zeros 由前序遍历按 domIndex 严格递增入列，天然有序，无需再排序。
  // 同组停靠点选择：正值段与零值段合并为最终顺序后，首个 checked 成员胜出，否则首个成员。
  // 正值 tabindex 只决定该唯一停靠点的位置，不为同组多出停靠点。
  // 组键为（表单所有者, name）（M662）：同名 radio 跨表单各保留一个停靠点，
  // 无所有者者归文档级单组（与旧行为一致）。radioGroupKey 每成员仅解析一次（线性）。
  // 无 radio 候选时不分配 Map/Set（常见页面零 radio 分配的快速路径）。
  let keyedEntries = null;
  let radioStopByGroup = null;
  if (positives.length > 0 || zeros.length > 0) {
    // 任一候选带非空 form= 属性才构建一次 id->form 表（无 form= 候选时保持零额外遍历）。
    const sharedFormById = buildFormByIdIfNeeded(root, positives, zeros) || undefined;
    for (let pass = 0; pass < 2; pass += 1) {
      const list = pass === 0 ? positives : zeros;
      for (let i = 0; i < list.length; i += 1) {
        const entry = list[i];
        const key = radioGroupKey(entry.node, sharedFormById);
        if (key === null) continue;
        if (keyedEntries === null) {
          keyedEntries = new Set();
          radioStopByGroup = new Map();
        }
        keyedEntries.add(entry);
        const current = radioStopByGroup.get(key);
        if (!current) {
          radioStopByGroup.set(key, entry);
        } else if (isRadioChecked(entry.node) && !isRadioChecked(current.node)) {
          radioStopByGroup.set(key, entry);
        }
      }
    }
  }
  const radioStops = radioStopByGroup === null ? null : new Set(radioStopByGroup.values());
  const out = [];
  for (let i = 0; i < positives.length; i += 1) {
    const entry = positives[i];
    if (keyedEntries !== null && keyedEntries.has(entry) && !radioStops.has(entry)) continue;
    out.push(entry.node);
  }
  for (let i = 0; i < zeros.length; i += 1) {
    const entry = zeros[i];
    if (keyedEntries !== null && keyedEntries.has(entry) && !radioStops.has(entry)) continue;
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

// ---- 焦点转移事件序列与派发（M977） ----

function isElementNode(node) {
  try {
    return !!node && typeof node === 'object' && node.nodeType === 1;
  } catch {
    return false;
  }
}

function readActiveElement(doc) {
  if (!doc || (typeof doc !== 'object' && typeof doc !== 'function')) return null;
  let active = null;
  try { active = doc.activeElement; } catch { return null; }
  return isElementNode(active) ? active : null;
}

function bodyOf(doc) {
  if (!doc || typeof doc !== 'object') return null;
  let body = null;
  try { body = doc.body; } catch { body = null; }
  return isElementNode(body) ? body : null;
}

function documentElementOf(doc) {
  if (!doc || typeof doc !== 'object') return null;
  let el = null;
  try { el = doc.documentElement; } catch { el = null; }
  return isElementNode(el) ? el : null;
}

// 焦点归属哨兵：body/documentElement 视为「无焦点元素」，与 bridge 口径一致
// （activeElementNode 只在 bridge 内部用；此处 prev/target 同样把 body 归哨兵）。
function isFocusSentinel(node, doc) {
  return !node || node === bodyOf(doc) || node === documentElementOf(doc);
}

function isConnectedToDocRoot(el, doc) {
  // 从 el 上溯确认可达 doc/root；无 doc 时仅当上溯到文档节点或 body 链顶判已接入。
  // doc.documentElement/doc.body 经安全助手预读一次（宿主 getter 抛错收敛为
  // null），上溯过程的 nodeType/parentNode 读取同样逐个收敛，保证全程不抛错。
  const rootEl = doc ? documentElementOf(doc) : null;
  const bodyEl = doc ? bodyOf(doc) : null;
  let cur = el;
  let guard = 0;
  while (cur && typeof cur === 'object' && guard < 100000) {
    let nodeType = null;
    try { nodeType = cur.nodeType; } catch { return false; }
    if (nodeType === 9) return true;
    if (doc && cur === doc) return true;
    if (rootEl && cur === rootEl) return true;
    if (bodyEl && cur === bodyEl) return true;
    let parent = null;
    try { parent = cur.parentNode; } catch { return false; }
    cur = parent;
    guard += 1;
  }
  return false;
}

/**
 * 焦点转移的有序事件描述符（纯计算，不派发、不写 activeElement）。
 * prev/next 为元素或 null；body/documentElement 视为无焦点（哨兵）。A→B 依次为
 * blur(A,false,B) → focusout(A,true,B) → focus(B,false,A) → focusin(B,true,A)；
 * 初始聚焦仅 focus/focusin 且 relatedTarget=null；失焦仅 blur/focusout 且 relatedTarget=null；
 * 同元素返回空列表。描述符：{ type, target, bubbles, relatedTarget }（target/relatedTarget 为元素或 null）。
 * @param {object|null} prev
 * @param {object|null} next
 * @param {object} [doc] 用于识别 body 哨兵；缺省时仅按 null 哨兵
 * @returns {Array<{type:string,target:object,bubbles:boolean,relatedTarget:object|null}>}
 */
export function focusSequenceEvents(prev, next, doc = null) {
  const oldEl = isElementNode(prev) && !isFocusSentinel(prev, doc) ? prev : null;
  const newEl = isElementNode(next) && !isFocusSentinel(next, doc) ? next : null;
  if (oldEl && newEl && oldEl === newEl) return [];
  const out = [];
  if (oldEl) {
    out.push({ type: 'blur', target: oldEl, bubbles: false, relatedTarget: newEl });
    out.push({ type: 'focusout', target: oldEl, bubbles: true, relatedTarget: newEl });
  }
  if (newEl) {
    out.push({ type: 'focus', target: newEl, bubbles: false, relatedTarget: oldEl });
    out.push({ type: 'focusin', target: newEl, bubbles: true, relatedTarget: oldEl });
  }
  return out;
}

function writeActiveElement(doc, value) {
  try { doc.activeElement = value; } catch { /* 宿主 setter 异常收敛：序列照常推进 */ }
}

function dispatchFocusStep(step) {
  const target = step.target;
  if (!target || typeof target.dispatchEvent !== 'function') return;
  let ev = null;
  try {
    ev = new VEvent(step.type, { bubbles: step.bubbles === true, cancelable: false, detail: 0 });
  } catch { return; }
  try { ev.relatedTarget = step.relatedTarget || null; } catch { /* 只读事件：放弃补齐 */ }
  try { target.dispatchEvent(ev); } catch {
    // 监听器异常按宿主分发器约定不穿透（air-vnode 路由到错误钩子后继续）；
    // 宿主自有分发抛错时在此收敛，保证后续序列步骤照常执行。
  }
}

/**
 * 按规范顺序移动焦点：旧元素 blur/focusout 后、新元素 focus/focusin，
 * 并维护 `doc.activeElement`（失焦阶段为 body/documentElement/null，聚焦阶段为目标）。
 * 目标已是当前焦点、无可聚焦目标或未接入文档时不派发任何事件并返回 false；
 * `next` 为 null 时只失焦当前元素。判定或派发异常一律收敛（不抛错），返回焦点是否改变。
 * 本助手不写 `_pseudo` 焦点伪类——伪类对账仍在 bridge/vnode 的既有通道。
 *
 * 重入改焦（与 bridge.mjs `dispatchFocusEvent` 同口径）：成对步骤派发前
 * 重读 `doc.activeElement`，处理器已把它改到第三个真实元素时，过期成对
 * 事件（focusout/focusin）被抑制且计划内后续步骤跳过，既成焦点不被
 * 预置写入覆盖；回落 body 哨兵（非接管）不抑制，序列照常推进。
 * @param {object} doc
 * @param {object|null} next 目标元素；null 表示失焦
 * @param {{ isExcluded?: (node: object) => boolean }} [options] 透传 isFocusableElement
 * @returns {boolean} 是否发生焦点切换（派发了序列）
 */
export function moveFocus(doc, next, options = {}) {
  if (!doc || typeof doc !== 'object') return false;
  let prev = null;
  try { prev = readActiveElement(doc); } catch { prev = null; }
  const oldEl = prev && !isFocusSentinel(prev, doc) ? prev : null;
  let target = null;
  if (next !== null && next !== undefined) {
    if (!isElementNode(next)) return false;
    if (isFocusSentinel(next, doc)) {
      target = null;
    } else {
      let focusable = false;
      try { focusable = isFocusableElement(next, options || {}); } catch { focusable = false; }
      if (!focusable) return false;
      if (!isConnectedToDocRoot(next, doc)) return false;
      target = next;
    }
  }
  if (!oldEl && !target) return false;
  if (oldEl && target && oldEl === target) return false;
  const steps = focusSequenceEvents(oldEl, target, doc);
  const fallback = bodyOf(doc) || documentElementOf(doc);
  // 重入守卫（与 bridge.mjs dispatchFocusEvent 同口径）：处理器把焦点改到
  // 第三个真实元素时，过期成对事件（focusout/focusin）抑制且计划内后续
  // 步骤跳过，既成焦点不被预置写入覆盖。回落 body 哨兵、仍留在旧元素
  // （我们自己的写入被宿主 setter 抛错收敛）都不视为接管，序列照常推进。
  let expectedActive = oldEl;
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    const isBlurPair = step.type === 'blur' || step.type === 'focusout';
    if (step.type === 'focusout' || step.type === 'focusin') {
      const ownerNow = readActiveElement(doc);
      const ownerEl = ownerNow && !isFocusSentinel(ownerNow, doc) ? ownerNow : null;
      const expectedOwner = step.type === 'focusout' ? oldEl : target;
      if (ownerEl && ownerEl !== expectedOwner && ownerEl !== fallback) break;
    }
    if (isBlurPair) {
      // 失焦阶段：activeElement 先落回 body（与 bridge/vnode blur() 口径一致）。
      if (expectedActive === oldEl) writeActiveElement(doc, fallback);
      expectedActive = fallback;
    } else {
      // 聚焦阶段：focus/focusin 处理器内 activeElement 已是新目标。
      if (expectedActive !== target) writeActiveElement(doc, target);
      expectedActive = target;
    }
    dispatchFocusStep(step);
  }
  if (!target) {
    // 失焦收尾：焦点仍是我们写入的哨兵时落定；已被处理器改到别处则尊重它。
    if (readActiveElement(doc) === expectedActive) writeActiveElement(doc, fallback);
  }
  return steps.length > 0;
}

/**
 * FocusOptions 规范化（M1052）：`undefined`/`null`/非对象一律安全降级为缺省对象，
 * 未知键忽略，`preventScroll` 仅 `=== true` 时为真（与 bridge 的
 * `preventScrollOnFocus` 同口径）。不抛错：getter 抛错收敛为 false。
 * @param {*} options
 * @returns {{ preventScroll: boolean }}
 */
export function normalizeFocusOptions(options) {
  if (!options || typeof options !== 'object') return { preventScroll: false };
  let preventScroll = false;
  try { preventScroll = options.preventScroll === true; } catch { preventScroll = false; }
  return { preventScroll };
}

/**
 * 程序化聚焦原语（M1052），对齐元素 `focus(options)` 的 FocusOptions 口径：
 * options 可缺省/`null`/含未知键（不抛 TypeError）；`tabindex<0` 可聚焦；
 * disabled/hidden（`isExcluded` 命中，含 display:none）或未接入文档时无副作用
 * 返回 false。聚焦成功后：`preventScroll === true` 时不调用 `scrollIntoView`，
 * 否则若元素有 `scrollIntoView` 方法则以 `{ block: 'nearest', inline: 'nearest' }`
 * 调用（抛错收敛，与 bridge `scrollIntoViewForFocus` 的宿主钩子口径一致）。
 * @param {object} doc
 * @param {object|null} el
 * @param {*} [options] FocusOptions 或缺省；透传给 `isFocusableElement` 的
 *   `isExcluded` 经第三参数 `focusOptions` 同名键：当 options 含函数型
 *   `isExcluded` 时一并透传（与 `moveFocus` 的 options 口径兼容）。
 * @returns {boolean} 是否真正发生焦点切换
 */
export function focusElementProgrammatic(doc, el, options = undefined) {
  if (!doc || typeof doc !== 'object') return false;
  if (!isElementNode(el) || isFocusSentinel(el, doc)) return false;
  const normalized = normalizeFocusOptions(options);
  const passthrough = (options && typeof options === 'object' && typeof options.isExcluded === 'function')
    ? options
    : {};
  let moved = false;
  try { moved = moveFocus(doc, el, passthrough); } catch { moved = false; }
  if (!moved) return false;
  if (!normalized.preventScroll && typeof el.scrollIntoView === 'function') {
    try { el.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch { /* 宿主钩子抛错收敛 */ }
  }
  return true;
}

/**
 * 程序化失焦原语（M1052）：当前真实焦点元素经 `moveFocus(doc, null)` 失焦回
 * body/documentElement（blur/focusout 顺序与 M977 一致）；无真实焦点时
 * 不派发事件并返回 false。焦点元素已被移除（脱离文档）时同样完成失焦收尾，
 * 不把 `activeElement` 留在脱离节点上。
 * @param {object} doc
 * @returns {boolean} 是否发生失焦
 */
export function blurActiveProgrammatic(doc) {
  if (!doc || typeof doc !== 'object') return false;
  let prev = null;
  try { prev = readActiveElement(doc); } catch { prev = null; }
  if (!prev || isFocusSentinel(prev, doc)) return false;
  try { return moveFocus(doc, null); } catch { return false; }
}
