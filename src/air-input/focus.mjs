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
 */

const FOCUSABLE_TAGS = new Set(['BUTTON', 'SELECT', 'TEXTAREA', 'SUMMARY']);
const ACTIVATABLE_INPUT_TYPES = new Set(['button', 'submit', 'reset', 'image', 'checkbox', 'radio']);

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
function isFocusableSummary(el) {
  if (tagNameOf(el) !== 'SUMMARY') return true;
  const parent = el.parentNode;
  if (!parent || typeof parent !== 'object' || parent.nodeType !== 1) return true;
  if (tagNameOf(parent) !== 'DETAILS') return true;
  return firstSummaryChildOf(parent) === el;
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
  if (isDisabledElement(el) || isInsideInert(el)) return true;
  return isDisabledFieldsetDescendant(el);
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
  if (tag === 'SUMMARY') return isFocusableSummary(el);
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
  if (inputTypeOf(el) === 'hidden') return -1;
  if (!isFocusableSummary(el)) return -1;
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
  if (inputTypeOf(el) === 'hidden') return false;
  if (isDisabledElement(el)) return false;
  if (isInsideInert(el)) return false;
  if (isFormControlTag(el) && isDisabledFieldsetDescendant(el)) return false;
  if (isInsideHidden(el)) return false;
  if (!isFocusableSummary(el)) return false;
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
  if (isInsideHidden(el)) return false;
  if (!isFocusableSummary(el)) return false;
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
        // type=hidden 恒不可聚焦（即使带 tabindex）；第二个+ summary 不可聚焦（M662）。
        const barred = inputTypeOf(node) === 'hidden' || !isFocusableSummary(node);
        if (!barred && (attr !== null || natural)) {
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
  // 组键为（表单所有者, name）（M662）：同名 radio 跨表单各保留一个停靠点，
  // 无所有者者归文档级单组（与旧行为一致）。radioGroupKey 每成员仅解析一次（线性）。
  const keyOfEntry = new Map();
  let sharedFormById = null;
  const keyOfNode = (node) => {
    if (sharedFormById === null) {
      // 任一候选带非空 form= 属性才构建一次 id->form 表（无 form= 候选时保持零额外遍历）。
      sharedFormById = buildFormByIdIfNeeded(root, positives, zeros) || false;
    }
    return radioGroupKey(node, sharedFormById || undefined);
  };
  for (let i = 0; i < positives.length; i += 1) {
    const entry = positives[i];
    const key = keyOfNode(entry.node);
    if (key !== null) { keyOfEntry.set(entry, key); radioEntries.push({ key, entry }); }
  }
  for (let i = 0; i < zeros.length; i += 1) {
    const entry = zeros[i];
    const key = keyOfNode(entry.node);
    if (key !== null) { keyOfEntry.set(entry, key); radioEntries.push({ key, entry }); }
  }
  const radioStopByGroup = new Map();
  for (const { key, entry } of radioEntries) {
    const current = radioStopByGroup.get(key);
    if (!current) {
      radioStopByGroup.set(key, entry);
    } else if (isRadioChecked(entry.node) && !isRadioChecked(current.node)) {
      radioStopByGroup.set(key, entry);
    }
  }
  const radioStops = new Set(radioStopByGroup.values());
  const out = [];
  for (let i = 0; i < positives.length; i += 1) {
    const entry = positives[i];
    if (keyOfEntry.has(entry) && !radioStops.has(entry)) continue;
    out.push(entry.node);
  }
  for (let i = 0; i < zeros.length; i += 1) {
    const entry = zeros[i];
    if (keyOfEntry.has(entry) && !radioStops.has(entry)) continue;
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
